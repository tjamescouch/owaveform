import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import type { SimResult } from '../src/index.js';

function run(src: string, cycles = 64): SimResult {
  const design = elaborate(parse(src));
  return simulate(design, { cycles, resetCycles: 2 });
}

// The prototype demo design: counter, gray encoder, tiny FSM, PWM.
const DEMO = `
module top(input clk, input rst, input [3:0] duty);
  reg  [7:0] count;
  reg  [1:0] state;
  reg        pwm;
  wire       tick = (count[3:0] == 4'hF);
  wire [7:0] gray = count ^ (count >> 1);
  wire [1:0] next = tick ? state + 2'd1 : state;

  always @(posedge clk or posedge rst) begin
    if (rst) count <= 8'h00;
    else     count <= count + 8'd1;
  end

  always @(posedge clk or posedge rst) begin
    if (rst) state <= 2'b00;
    else     state <= next;
  end

  always @(posedge clk) begin
    pwm <= (count[3:0] < duty);
  end
endmodule
`;

describe('simulate: clocking and reset', () => {
  it('produces 1 + 2*cycles half-cycle samples with a toggling clk', () => {
    const sim = run(DEMO, 16);
    expect(sim.steps).toBe(33);
    const clk = sim.trace.get('clk')!;
    expect(clk).toHaveLength(33);
    for (let c = 0; c < 16; c++) {
      expect(clk[2 * c + 1]).toBe(1);
      expect(clk[2 * c + 2]).toBe(0);
    }
  });

  it('holds rst for resetCycles then counts every cycle', () => {
    const sim = run(DEMO, 40);
    const rst = sim.trace.get('rst')!;
    const count = sim.trace.get('count')!;
    expect(rst[0]).toBe(1);
    expect(count[0]).toBe(0);
    const release = rst.findIndex((v) => v === 0);
    expect(release).toBeGreaterThan(0);
    // after release, count increments by 1 at each posedge step
    for (let s = release; s + 2 < sim.steps; s += 2) {
      expect(count[s + 1]).toBe((count[s] + 1) & 0xff);
    }
  });

  it('supports active-low async reset (rst_n)', () => {
    const sim = run(
      `
      module m(input clk, input rst_n);
        reg [3:0] q;
        always @(posedge clk or negedge rst_n)
          if (!rst_n) q <= 4'd0;
          else        q <= q + 4'd1;
      endmodule
    `,
      20,
    );
    const q = sim.trace.get('q')!;
    const rstN = sim.trace.get('rst_n')!;
    expect(rstN[0]).toBe(0);
    expect(q[0]).toBe(0);
    // while rst_n is low, q stays 0; once high, q increments per posedge
    for (let s = 0; s + 2 < sim.steps; s += 2) {
      if (rstN[s] === 0) expect(q[s + 1]).toBe(0);
      else expect(q[s + 1]).toBe((q[s] + 1) & 0xf);
    }
  });
});

describe('semantic invariants (demo design)', () => {
  const sim = run(DEMO, 64);
  const count = sim.trace.get('count')!;
  const gray = sim.trace.get('gray')!;
  const tick = sim.trace.get('tick')!;
  const state = sim.trace.get('state')!;
  const rst = sim.trace.get('rst')!;

  it('gray encoder is combinationally correct at every step', () => {
    for (let t = 0; t < sim.steps; t++) {
      expect(gray[t]).toBe((count[t] ^ (count[t] >>> 1)) & 0xff);
    }
  });

  it('tick is high exactly when count[3:0] == 15', () => {
    for (let t = 0; t < sim.steps; t++) {
      expect(tick[t]).toBe((count[t] & 0xf) === 15 ? 1 : 0);
    }
    expect(tick.some((v) => v === 1)).toBe(true);
  });

  it('state advances on the edge AFTER tick (NBA ordering)', () => {
    for (let c = 0; c < 64; c++) {
      const pre = 2 * c,
        post = 2 * c + 1;
      if (rst[pre] === 1) continue;
      const expected = tick[pre] === 1 ? (state[pre] + 1) & 3 : state[pre];
      expect(state[post]).toBe(expected);
    }
  });
});

describe('part-select LHS (BCD counter)', () => {
  it('caps each digit at 9 and carries into the high digit', () => {
    const sim = run(
      `
      module bcd(input clk, input rst);
        reg [7:0] d;
        always @(posedge clk or posedge rst) begin
          if (rst) d <= 8'h00;
          else if (d[3:0] == 4'd9) begin
            d[3:0] <= 4'd0;
            d[7:4] <= d[7:4] + 4'd1;
          end else begin
            d[3:0] <= d[3:0] + 4'd1;
          end
        end
      endmodule
    `,
      60,
    );
    const d = sim.trace.get('d')!;
    let sawRollover = false;
    for (let t = 0; t < sim.steps; t++) {
      expect(d[t] & 0xf).toBeLessThanOrEqual(9);
    }
    for (let t = 1; t < sim.steps; t++) {
      if ((d[t - 1] & 0xf) === 9 && (d[t] & 0xf) === 0 && d[t] !== 0) {
        expect(d[t] >>> 4).toBe(((d[t - 1] >>> 4) + 1) & 0xf);
        sawRollover = true;
      }
    }
    expect(sawRollover).toBe(true);
  });
});

describe('NBA shadow commit', () => {
  it('swaps two regs assigned to each other in one edge', () => {
    const sim = run(
      `
      module swap(input clk, input rst);
        reg a, b;
        always @(posedge clk or posedge rst) begin
          if (rst) begin a <= 1'b0; b <= 1'b1; end
          else begin a <= b; b <= a; end
        end
      endmodule
    `,
      10,
    );
    const a = sim.trace.get('a')!;
    const b = sim.trace.get('b')!;
    const rst = sim.trace.get('rst')!;
    for (let c = 0; c + 1 < 10; c++) {
      const pre = 2 * c,
        post = 2 * c + 1;
      if (rst[pre] === 1) continue;
      expect(a[post]).toBe(b[pre]);
      expect(b[post]).toBe(a[pre]);
    }
  });
});

describe('combinational loop guard', () => {
  it('settles a = ~b; b = a at x without warning (4-state fixed point)', () => {
    // pre-D13 this oscillated 0/1 and tripped the guard; with x-init the loop
    // has a stable all-x solution, matching what real 4-state simulators do
    const sim = run(
      `
      module osc(input clk);
        wire a, b;
        assign a = ~b;
        assign b = a;
      endmodule
    `,
      4,
    );
    expect(sim.warnings).toEqual([]);
    const la = sim.changes.get('a')!;
    expect(la[la.length - 1][2]).toBe(1); // still x at the end
  });

  it('a deep loop-free network settles, however often it glitches', () => {
    // the `x` ripple reaches the front of the `s` chain last, so each new
    // bit reruns a longer tail of it: about N^2/2 evaluations, past the
    // fixed 100,000
    const N = 600;
    const stages = Array.from(
      { length: N },
      (_, i) => `assign x[${i + 1}] = ~x[${i}]; assign s[${i + 1}] = s[${i}] ^ x[${N - i}];`,
    ).map((t) => t.replace(/([xs])\[(\d+)\]/g, '$1$2'));
    const decl = Array.from({ length: N + 1 }, (_, i) => `x${i}, s${i}`).join(', ');
    const sim = run(
      `module deep(input clk);
        reg a; wire ${decl};
        assign x0 = a; assign s0 = a; ${stages.join('\n')}
        initial begin a = 0; #1 a = 1; #1 $display("%0d %0d", x${N}, s${N}); $finish; end
      endmodule`,
      4,
    );
    expect(sim.warnings).toEqual([]);
    // N inversions of 1, N even; s = 1 ^ (N/2 ones)
    expect(sim.output).toEqual(['1 1']);
  });

  it('warns instead of hanging on a definite-valued oscillation', () => {
    const sim = run(
      `
      module osc(input clk);
        reg en;
        wire a, b;
        assign a = en ? b : 1'b0;
        assign b = ~a;
        initial begin en = 0; #1 en = 1; end
      endmodule
    `,
      4,
    );
    expect(sim.warnings.length).toBeGreaterThan(0);
    expect(sim.warnings[0]).toMatch(/did not settle/);
  });
});
