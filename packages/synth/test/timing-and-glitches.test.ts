import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import {
  analyzeTiming,
  ECP5_TIMING_MODEL,
  optimize,
  simulateTimedMapped,
  synthesize,
  SynthError,
  techmap,
  type MappedNetlist,
} from '../src/index.js';

function mapSource(src: string, top?: string): MappedNetlist {
  const design = elaborate(parse(src), top);
  return techmap(optimize(synthesize(design)));
}

function sampleAt(changes: [number, number, number?][], timePs: number): { v: number; x: number } {
  let v = 0;
  let x = 0;
  for (const [t, val, xm] of changes) {
    if (t > timePs) break;
    v = val;
    x = xm ?? 0;
  }
  return { v, x };
}

describe('Static Timing Analysis (ROADMAP stage 5)', () => {
  it('computes ECP5 resource counts, critical path hops, fmax, and setup/hold slack', () => {
    const m4 = mapSource(`
      module cnt4(input clk, input rst, output reg [3:0] q);
        always @(posedge clk) begin
          if (rst) q <= 4'd0;
          else q <= q + 4'd1;
        end
      endmodule
    `);
    const m16 = mapSource(`
      module cnt16(input clk, input rst, output reg [15:0] q);
        always @(posedge clk) begin
          if (rst) q <= 16'd0;
          else q <= q + 16'd1;
        end
      endmodule
    `);

    const r4 = analyzeTiming(m4, { periodPs: 10_000 });
    const r16 = analyzeTiming(m16, { periodPs: 10_000 });

    expect(r4.resources.ffs).toBe(4);
    expect(r16.resources.ffs).toBe(16);
    expect(r16.resources.luts).toBeGreaterThan(r4.resources.luts);
    expect(r16.resources.maxLogicLevels).toBeGreaterThan(r4.resources.maxLogicLevels);

    expect(r4.fmaxMhz).not.toBeNull();
    expect(r16.fmaxMhz).not.toBeNull();
    expect(r16.minPeriodPs!).toBeGreaterThan(r4.minPeriodPs!);
    expect(r16.fmaxMhz!).toBeLessThan(r4.fmaxMhz!);

    // Critical path names real RTL register startpoint & endpoint
    expect(r16.criticalClockedPath).not.toBeNull();
    expect(r16.criticalClockedPath!.category).toBe('reg2reg');
    expect(r16.criticalClockedPath!.startpoint).toMatch(/^q\[\d+\]$/);
    expect(r16.criticalClockedPath!.endpoint).toMatch(/^q\[\d+\]$/);
    expect(r16.criticalClockedPath!.hops.length).toBeGreaterThan(3);

    // Tightening target period below minPeriodPs yields negative setup slack
    const tight = analyzeTiming(m16, { periodPs: r16.minPeriodPs! - 500 });
    expect(tight.criticalClockedPath!.slackPs).toBe(-500);

    // Synchronous hold margin is positive under standard ECP5 model, negative if hold > clk-to-q + wire
    expect(r4.worstHold).not.toBeNull();
    expect(r4.worstHold!.slackPs).toBeGreaterThan(0);
    const badHold = analyzeTiming(m4, { model: { ffHoldPs: 2_000 } });
    expect(badHold.worstHold!.slackPs).toBeLessThan(0);
  });

  it('accounts for MULT18X18D and DP16KD delays and detects combinational loops', () => {
    const dsp = mapSource(`
      module mac(input clk, input [15:0] a, input [15:0] b, output reg [31:0] acc);
        always @(posedge clk) acc <= acc + a * b;
      endmodule
    `);
    const rep = analyzeTiming(dsp);
    expect(rep.resources.muls).toBeGreaterThanOrEqual(1);
    expect(rep.criticalPath!.requiredPeriodPs).toBeGreaterThan(ECP5_TIMING_MODEL.mulDelayPs);

    // Hand-built 2-LUT combinational cycle must be caught loudly
    const cyclic: MappedNetlist = {
      name: 'ring',
      ports: [{ name: 'y', dir: 'output', width: 1, signed: false }],
      portBits: new Map([['y', [2]]]),
      luts: [
        { init: 0b01, ins: [3], out: 2 },
        { init: 0b01, ins: [2], out: 3 },
      ],
      ffs: [],
      muls: [],
      brams: [],
      nBits: 4,
    };
    expect(() => analyzeTiming(cyclic)).toThrow(SynthError);
    expect(() => analyzeTiming(cyclic)).toThrow(/combinational loop/i);
  });
});

describe('Timed gate-level simulation: glitches ("bouncing"), inertial filtering, and setup/hold', () => {
  it('exhibits multi-stage carry-ripple bouncing on waveforms and filters sub-LUT inertial spikes', () => {
    const adder = mapSource(`
      module add8(input [7:0] a, input [7:0] b, output [8:0] sum);
        assign sum = a + b;
      endmodule
    `);

    // 0x7F + 0x00 = 0x07F; at t=2000ps b flips 0x00 -> 0x01, rippling carry across all 8 bits to 0x100/0x080!
    const res = simulateTimedMapped(adder, {
      maxTimePs: 10_000,
      stimulus: {
        a: [{ timePs: 0, value: 0x7f }],
        b: [
          { timePs: 0, value: 0x00 },
          { timePs: 2_000, value: 0x01 },
          // Sub-gate-delay 50ps glitch on b at t=7000..7050ps (< 240ps LUT inertial delay): must be filtered!
          { timePs: 7_000, value: 0x00 },
          { timePs: 7_050, value: 0x01 },
        ],
      },
    });

    const sumChanges = res.changes.get('sum')!;
    // Before t=2000ps: settled at 0x7f
    expect(sampleAt(sumChanges, 1_500)).toEqual({ v: 0x7f, x: 0 });
    // After carry chain settles (t=6000ps): 0x80
    expect(sampleAt(sumChanges, 6_000)).toEqual({ v: 0x80, x: 0 });
    // Between t=2000ps and t=6000ps, sum bounces through multiple transient ripple states!
    const rippleWindow = sumChanges.filter(([t]) => t > 2_000 && t < 6_000);
    expect(rippleWindow.length).toBeGreaterThanOrEqual(4);

    // Sub-LUT-delay 50ps spike at t=7000..7050ps was filtered by inertial delay: sum never left 0x80
    const afterSpike = sumChanges.filter(([t]) => t >= 7_000);
    expect(afterSpike).toEqual([]);
  });

  it('flags setup and hold violations and drives violating flops to X with Kleene LUT dominance', () => {
    const sync = mapSource(`
      module sync_gate(
        input clk,
        input d,
        input mask_and,
        input mask_or,
        output reg q,
        output y_and,
        output y_or,
        output y_xor
      );
        always @(posedge clk) q <= d;
        assign y_and = q & mask_and;
        assign y_or  = q | mask_or;
        assign y_xor = q ^ 1'b1;
      endmodule
    `);

    // Default ffSetupPs = 190ps, ffHoldPs = 80ps (plus input wireBasePs = 160ps -> arrives at d at t_in)
    // Wait: primary input `d` connects directly to `ff.d` without a LUT, so `d` bit transitions right at stimulus timePs!
    const res = simulateTimedMapped(sync, {
      maxTimePs: 16_000,
      stimulus: {
        mask_and: [{ timePs: 0, value: 0 }],
        mask_or: [{ timePs: 0, value: 1 }],
        clk: [
          { timePs: 0, value: 0 },
          { timePs: 2_000, value: 1 }, // clean sample of d=1
          { timePs: 4_000, value: 0 },
          { timePs: 6_000, value: 1 }, // setup violation: d changes at 5900ps (100ps < 190ps setup)
          { timePs: 8_000, value: 0 },
          { timePs: 10_000, value: 1 }, // clean sample of d=0 (changed at 7000ps)
          { timePs: 12_000, value: 0 },
          { timePs: 14_000, value: 1 }, // hold violation: d changes at 14040ps (40ps < 80ps hold)
        ],
        d: [
          { timePs: 0, value: 1 },
          { timePs: 5_900, value: 0 }, // 100ps before 6000ps posedge -> SETUP VIOLATION
          { timePs: 7_000, value: 0 },
          { timePs: 14_040, value: 1 }, // 40ps after 14000ps posedge -> HOLD VIOLATION
        ],
      },
    });

    expect(res.violations.map((v) => v.kind)).toEqual(['setup', 'hold']);
    expect(res.violations[0]).toMatchObject({
      kind: 'setup',
      timePs: 6_000,
      target: 'q',
      slackPs: -90,
    });
    expect(res.violations[1]).toMatchObject({
      kind: 'hold',
      timePs: 14_040,
      target: 'q',
      slackPs: -40,
    });

    const qChanges = res.changes.get('q')!;
    // After clean edge at 2000ps: q === 1, definite
    expect(sampleAt(qChanges, 3_000)).toEqual({ v: 1, x: 0 });
    // After setup violation at 6000ps: q === X (xmask = 1)
    expect(sampleAt(qChanges, 7_500)).toEqual({ v: 0, x: 1 });
    // Kleene LUT dominance while q === X: y_and (X & 0) === 0, y_or (X | 1) === 1, y_xor (X ^ 1) === X!
    expect(sampleAt(res.changes.get('y_and')!, 7_500)).toEqual({ v: 0, x: 0 });
    expect(sampleAt(res.changes.get('y_or')!, 7_500)).toEqual({ v: 1, x: 0 });
    expect(sampleAt(res.changes.get('y_xor')!, 7_500)).toEqual({ v: 0, x: 1 });

    // Recovery after clean edge at 10000ps: q === 0, definite
    expect(sampleAt(qChanges, 11_500)).toEqual({ v: 0, x: 0 });
    // After hold violation at 14040ps: q === X again
    expect(sampleAt(qChanges, 15_500)).toEqual({ v: 0, x: 1 });
  });

  it('matches zero-delay RTL simulation cycle-for-cycle at safe clock speeds and fails setup when overclocked', () => {
    const src = `
      module demo(input clk, input rst, input [3:0] duty, output reg [7:0] count, output [7:0] gray, output reg pwm);
        assign gray = count ^ (count >> 1);
        always @(posedge clk) begin
          if (rst) begin
            count <= 8'd0;
            pwm <= 1'b0;
          end else begin
            count <= count + 8'd1;
            pwm <= (count[3:0] < duty);
          end
        end
      endmodule
    `;
    const design = elaborate(parse(src));
    const rtl = simulate(design, { cycles: 16, resetCycles: 2 });
    const mapped = techmap(optimize(synthesize(design)));
    const sta = analyzeTiming(mapped);

    // 1. Safe clock period (well above STA minPeriodPs): zero violations & steady-state values match RTL!
    const safePeriodPs = Math.max(10_000, (sta.minPeriodPs ?? 4_000) * 2);
    const safeSim = simulateTimedMapped(mapped, {
      periodPs: safePeriodPs,
      cycles: 16,
      resetCycles: 2,
    });
    expect(safeSim.violations).toEqual([]);

    // Sample both RTL (posedge at odd ticks 1, 3, ..., 2*c+1; settled at 2*c+2)
    // and TimedMapped (posedge at (c + 0.5)*P; settled right before next posedge at (c + 1.4)*P)
    for (let c = 2; c < 14; c++) {
      const rtlTick = 2 * c + 2;
      const timedSamplePs = Math.floor((c + 1.4) * safePeriodPs);
      for (const sig of ['count', 'gray', 'pwm']) {
        const exp = sampleAt(rtl.changes.get(sig)!, rtlTick);
        const got = sampleAt(safeSim.changes.get(sig)!, timedSamplePs);
        expect(got).toEqual(exp);
      }
    }

    // 2. Overclocked period right inside the 8-bit critical-path setup window
    // triggers a real setup violation when the full carry chain ripples (7'h7f -> 8'h80 at cycle ~130)!
    const critArrival = sta.criticalClockedPath!.dataArrivalPs;
    const overclockPeriodPs = critArrival + Math.floor(sta.model.ffSetupPs / 2);
    const overSim = simulateTimedMapped(mapped, {
      periodPs: overclockPeriodPs,
      cycles: 140,
      resetCycles: 2,
    });
    expect(overSim.violations.some((v) => v.kind === 'setup')).toBe(true);
  });
});
