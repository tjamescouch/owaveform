// Data that arrives after the capturing edge altogether (D34). The judge is the
// zero-delay simulation, itself held to Icarus: a register bit may be X, but a
// definite bit must be the one the RTL has.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import {
  analyzeTiming,
  ECP5_TIMING_MODEL,
  optimize,
  simulateTimedMapped,
  synthesize,
  techmap,
  type StimulusPoint,
  type TechmapOptions,
  type TimedSimResult,
} from '../src/index.js';

type Changes = [number, number, number?, ...unknown[]][];

function at(changes: Changes, t: number): { v: number; x: number } {
  let r = { v: 0, x: 0 };
  for (const [time, v, x] of changes) {
    if (time > t) break;
    r = { v, x: x ?? 0 };
  }
  return r;
}

const map = (src: string, opts?: TechmapOptions) =>
  techmap(optimize(synthesize(elaborate(parse(src)))), opts);

const levels = (first: 0 | 1, times: number[]): StimulusPoint[] => [
  { timePs: 0, value: first },
  ...times.map((timePs, i) => ({ timePs, value: (first + i + 1) % 2 })),
];

const setups = (r: TimedSimResult) =>
  r.violations.map((v) => [v.kind, v.timePs, v.target, v.observedSkewPs]);

// the counter the app opens with
const DEMO = `
  module top(input clk, input rst, input [3:0] duty);
    reg  [7:0] count;
    reg  [1:0] state;
    reg        pwm;
    wire       tick = (count[3:0] == 4'hF);
    wire [7:0] gray = count ^ (count >> 1);
    wire [1:0] next = tick ? state + 2'd1 : state;
    always @(posedge clk or posedge rst)
      if (rst) count <= 8'h00; else count <= count + 8'd1;
    always @(posedge clk or posedge rst)
      if (rst) state <= 2'b00; else state <= next;
    always @(posedge clk) pwm <= (count[3:0] < duty);
  endmodule`;

const MEMORY = `
  module top(input clk, input rst, output reg [7:0] q);
    reg [7:0] dout;
    reg [7:0] mem [0:255];
    reg [7:0] n;
    always @(posedge clk) begin
      if (rst) n <= 8'd0; else n <= n + 8'd1;
      mem[n ^ (n >> 1)] <= n + 8'd29;
      dout <= mem[(n - 8'd3) ^ ((n - 8'd3) >> 1)];
      q <= dout;
    end
  endmodule`;

const HALF_CYCLE = `
  module top(input clk, input rst, output reg [7:0] q);
    reg [7:0] s;
    always @(posedge clk) if (rst) s <= 8'd0; else s <= s + 8'd37;
    always @(negedge clk) q <= s + (s >> 1);
  endmodule`;

function sweep(src: string, regs: string[], opts?: TechmapOptions, halfCycle = false) {
  const cycles = 140;
  const rtl = simulate(elaborate(parse(src)), { cycles, resetCycles: 2 });
  const m = map(src, opts);
  const min = analyzeTiming(m).minPeriodPs!;
  const run = (periodPs: number) => {
    const r = simulateTimedMapped(m, { periodPs, cycles, resetCycles: 2 });
    let wrong = 0;
    // read each register just before the edge that follows its own
    for (let c = 4; c < cycles - 4; c++) {
      for (const name of regs) {
        const want = at(rtl.changes.get(name)! as Changes, 2 * c + 2);
        const got = at(
          r.changes.get(name)! as Changes,
          (c + 1) * periodPs + Math.floor(periodPs / 2) - 1,
        );
        if (((want.v ^ got.v) & ~got.x & ~want.x) !== 0) wrong++;
      }
    }
    return { violations: r.violations, wrong };
  };
  // Whether any data moves too late for this period, asked of a slow clock:
  // there nothing is late, and a setup window longer by the difference in
  // period catches the same arrivals with the check that needs no D34.
  const tooSlow = (periodPs: number): boolean => {
    const slow = 4 * min;
    const extra = Math.floor((slow - periodPs) / (halfCycle ? 2 : 1));
    const model = {
      ffSetupPs: ECP5_TIMING_MODEL.ffSetupPs + extra,
      bramSetupPs: ECP5_TIMING_MODEL.bramSetupPs + extra,
    };
    const r = simulateTimedMapped(m, { periodPs: slow, cycles, resetCycles: 2, model });
    return r.violations.length > 0;
  };
  return { min, run, tooSlow };
}

describe('data that arrives after the edge is a setup violation', () => {
  for (const [name, src, regs, opts, halfCycle] of [
    ['the demo counter', DEMO, ['count', 'state'], {}, false],
    ['the demo counter in LUTs', DEMO, ['count', 'state'], { carry: false }, false],
    ['block RAM pins', MEMORY, ['n', 'q'], {}, false],
    ['opposite edges', HALF_CYCLE, ['s'], {}, true],
  ] as [string, string, string[], TechmapOptions, boolean][]) {
    it(`${name}: reported at every clock too fast for a path in use, and at no other`, () => {
      const { min, run, tooSlow } = sweep(src, regs, opts, halfCycle);
      const targets = new Set<string>();
      let reported = 0;
      for (let pct = 110; pct >= 40; pct -= 2) {
        const periodPs = Math.ceil((min * pct) / 100);
        const r = run(periodPs);
        expect(r.violations.length > 0, `at ${pct}% of the minimum period`).toBe(tooSlow(periodPs));
        expect(r.wrong, `silent errors at ${pct}%`).toBe(0);
        if (pct >= 100) expect(r.violations).toEqual([]);
        if (r.violations.length > 0) reported++;
        for (const v of r.violations) targets.add(v.target.replace(/\[.*/, ''));
      }
      expect(reported).toBeGreaterThan(10);
      if (src === MEMORY) expect([...targets].some((t) => t.startsWith('ram0.'))).toBe(true);
    });
  }
});

describe('what a late arrival is not', () => {
  const XOR = `
    module top(input ca, input cb, input rst, input d, output reg q, output reg p);
      reg a;
      always @(posedge ca) a <= d;
      always @(posedge cb or posedge rst) if (rst) q <= 1'b0; else q <= ~a;
      always @(posedge cb) p <= ~q;
    endmodule`;
  const low = [{ timePs: 0, value: 0 }];

  it('measures how late the data was, and does not call it a hold violation too', () => {
    const m = map(`
      module top(input clk, input d, output reg q);
        always @(posedge clk) q <= ~d;
      endmodule`);
    // one LUT and its wire: d reaches the flop 400 ps after it moves
    const late = (dPs: number) =>
      simulateTimedMapped(m, {
        maxTimePs: 9_000,
        stimulus: { clk: levels(0, [2_000, 4_000, 6_000]), d: levels(0, [dPs]) },
      });
    const r = late(1_800);
    expect(setups(r)).toEqual([['setup', 2_000, 'q', -200]]);
    expect(r.violations[0].slackPs).toBe(-390);
    expect(at(r.changes.get('q')! as Changes, 3_000).x).toBe(1);
    expect(at(r.changes.get('q')! as Changes, 7_000)).toEqual({ v: 0, x: 0 });
    // inside the hold window, but launched before the edge
    expect(setups(late(1_650))).toEqual([['setup', 2_000, 'q', -50]]);
    // launched with the edge or after it: due at the next one
    expect(late(2_000).violations).toEqual([]);
    expect(late(2_010).violations).toEqual([]);
  });

  it('accepts data crossing from another clock just before the edge', () => {
    const r = simulateTimedMapped(map(XOR), {
      maxTimePs: 12_000,
      stimulus: {
        ca: levels(0, [4_700, 5_700]),
        cb: levels(0, [2_000, 3_000, 5_000, 6_000, 10_000]),
        rst: low,
        d: levels(1, []),
      },
    });
    expect(r.violations).toEqual([]);
    // but not when a whole clock later it is still not there
    const slow = simulateTimedMapped(map(XOR), {
      model: { lutDelayPs: 6_000 },
      maxTimePs: 14_000,
      stimulus: {
        ca: levels(0, [4_700, 5_700]),
        cb: levels(0, [5_000, 6_000, 9_000]),
        rst: low,
        d: levels(1, []),
      },
    });
    expect(slow.violations.some((v) => v.target === 'q' && v.timePs === 9_000)).toBe(true);
  });

  it('accepts an asynchronous reset at any moment', () => {
    for (let t = 4_000; t <= 6_200; t += 50) {
      const r = simulateTimedMapped(map(XOR), {
        maxTimePs: 12_000,
        stimulus: {
          ca: low,
          cb: levels(0, [2_000, 3_000, 5_000, 6_000, 9_000]),
          rst: levels(0, [t]),
          d: low,
        },
      });
      // p's D moving inside its own setup or hold window was always reported
      const windowed = r.violations.filter((v) => v.observedSkewPs < 0);
      expect(windowed, `reset at ${t}`).toEqual([]);
    }
  });

  it('does not count data launched by the same edge as a divided clock', () => {
    const m = map(`
      module top(input clk, input rst, output reg [3:0] q);
        reg div;
        reg [3:0] n;
        always @(posedge clk) if (rst) div <= 1'b0; else div <= ~div;
        always @(posedge clk) if (rst) n <= 4'd0; else n <= n + 4'd3;
        always @(posedge div) q <= n ^ (n >> 1) ^ (n << 1);
      endmodule`);
    const r = simulateTimedMapped(m, { periodPs: 10_000, cycles: 40 });
    expect(r.violations).toEqual([]);
  });
});
