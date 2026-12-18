import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import type { SimOptions, SimResult } from '../src/index.js';

function run(src: string, opts: SimOptions = {}): SimResult {
  return simulate(elaborate(parse(src)), { cycles: 64, resetCycles: 2, ...opts });
}

describe('parameters and hierarchy', () => {
  it('flattens instances with dotted names and folds parameters', () => {
    const sim = run(`
      module stage #(parameter W = 8) (input clk, input [W-1:0] d, output reg [W-1:0] q);
        always @(posedge clk) q <= d;
      endmodule
      module top(input clk, input rst);
        reg [7:0] x;
        wire [7:0] s1, s2;
        stage u1 (.clk(clk), .d(x), .q(s1));
        stage #(.W(8)) u2 (.clk(clk), .d(s1), .q(s2));
        always @(posedge clk or posedge rst)
          if (rst) x <= 0; else x <= x + 1;
      endmodule
    `);
    expect(sim.trace.has('u1.q')).toBe(true);
    expect(sim.trace.has('u2.q')).toBe(true);
    const x = sim.trace.get('x')!;
    const s2 = sim.trace.get('s2')!;
    const rst = sim.trace.get('rst')!;
    // two-stage pipeline: s2 lags x by 2 posedges
    for (let c = 2; c < 60; c++) {
      const t = 2 * c + 1;
      if (rst[t] === 1 || rst[t - 2] === 1 || rst[t - 4] === 1) continue;
      expect(s2[t]).toBe(x[t - 4]);
    }
  });

  it('applies positional parameter overrides', () => {
    const sim = run(`
      module cnt #(parameter W = 2) (input clk, input rst, output reg [W-1:0] q);
        always @(posedge clk or posedge rst)
          if (rst) q <= 0; else q <= q + 1;
      endmodule
      module top(input clk, input rst);
        wire [4:0] q5;
        cnt #(5) u (.clk(clk), .rst(rst), .q(q5));
      endmodule
    `);
    const q = sim.trace.get('u.q')!;
    // width 5: counts past 3 without wrapping at 4
    expect(Math.max(...q)).toBeGreaterThan(4);
    expect(Math.max(...q)).toBeLessThan(32);
  });

  it('supports parameter expressions and localparam', () => {
    const sim = run(`
      module top(input clk, input rst);
        parameter N = 3;
        localparam MAX = (1 << N) - 1;
        reg [7:0] q;
        always @(posedge clk or posedge rst)
          if (rst) q <= 0;
          else if (q == MAX) q <= 0;
          else q <= q + 1;
      endmodule
    `);
    const q = sim.trace.get('q')!;
    expect(Math.max(...q)).toBe(7);
  });
});

describe('case / casez / casex', () => {
  it('drives an FSM through case', () => {
    const sim = run(`
      module fsm(input clk, input rst, output reg [1:0] state);
        always @(posedge clk or posedge rst) begin
          if (rst) state <= 0;
          else case (state)
            2'd0: state <= 2'd1;
            2'd1: state <= 2'd2;
            2'd2: state <= 2'd0;
            default: state <= 2'd0;
          endcase
        end
      endmodule
    `);
    const state = sim.trace.get('state')!;
    const rst = sim.trace.get('rst')!;
    for (let c = 0; c < 63; c++) {
      const pre = 2 * c + 1,
        post = 2 * c + 3;
      if (rst[pre] === 1 || rst[post] === 1) continue;
      expect(state[post]).toBe((state[pre] + 1) % 3);
    }
  });

  it('implements a priority encoder with casez don-t-cares', () => {
    const sim = run(`
      module przen(input clk, input [3:0] req, output reg [2:0] gnt);
        always @(*) begin
          casez (req)
            4'b???1: gnt = 3'd0;
            4'b??10: gnt = 3'd1;
            4'b?100: gnt = 3'd2;
            4'b1000: gnt = 3'd3;
            default: gnt = 3'd7;
          endcase
        end
      endmodule
    `);
    const req = sim.trace.get('req')!;
    const gnt = sim.trace.get('gnt')!;
    const model = (r: number) => (r & 1 ? 0 : r & 2 ? 1 : r & 4 ? 2 : r & 8 ? 3 : 7);
    for (let t = 0; t < sim.steps; t++) expect(gnt[t]).toBe(model(req[t]));
  });

  it('treats x and z bits as don-t-care under casex', () => {
    const sim = run(`
      module cx(input clk, input [3:0] v, output reg hit);
        always @(*) begin
          casex (v)
            4'b1xz?: hit = 1;
            default: hit = 0;
          endcase
        end
      endmodule
    `);
    const v = sim.trace.get('v')!;
    const hit = sim.trace.get('hit')!;
    for (let t = 0; t < sim.steps; t++) expect(hit[t]).toBe(v[t] >= 8 ? 1 : 0);
  });
});

describe('combinational always', () => {
  it('infers the read set for always @(*)', () => {
    const sim = run(`
      module comb(input clk, input [3:0] a, output reg [4:0] s);
        always @(*) s = a + a;
      endmodule
    `);
    const a = sim.trace.get('a')!;
    const s = sim.trace.get('s')!;
    for (let t = 0; t < sim.steps; t++) expect(s[t]).toBe((a[t] + a[t]) & 0x1f);
  });

  it('supports explicit level sensitivity @(a or b)', () => {
    const sim = run(`
      module comb(input clk, input [3:0] a, input [3:0] b, output reg [3:0] y);
        always @(a or b) y = a & b;
      endmodule
    `);
    const a = sim.trace.get('a')!;
    const b = sim.trace.get('b')!;
    const y = sim.trace.get('y')!;
    for (let t = 0; t < sim.steps; t++) expect(y[t]).toBe(a[t] & b[t]);
  });
});

describe('memories', () => {
  it('writes and reads reg arrays; NBA reads see pre-write contents', () => {
    const sim = run(
      `
      module memtest(input clk, input rst);
        reg [7:0] mem [0:15];
        reg [3:0] wptr;
        reg [7:0] snoop;
        wire [7:0] rd2 = mem[2];
        always @(posedge clk or posedge rst) begin
          if (rst) wptr <= 0;
          else begin
            snoop <= mem[wptr];
            mem[wptr] <= wptr * 3;
            wptr <= wptr + 1;
          end
        end
      endmodule
    `,
      { cycles: 40 },
    );
    const rd2 = sim.trace.get('rd2')!;
    // mem[2] = 6 once wptr has passed 2, and the comb read tracks the write
    expect(rd2[sim.steps - 1]).toBe(6);
    // snoop reads the pre-write word (NBA ordering): first pass reads 0s
    const snoop = sim.trace.get('snoop')!;
    const wptr = sim.trace.get('wptr')!;
    for (let c = 2; c < 17; c++) {
      const pre = 2 * c,
        post = 2 * c + 1;
      if (wptr[pre] < 16 && wptr[pre] === c - 2) expect(snoop[post]).toBe(0);
    }
  });
});

describe('functions', () => {
  it('evaluates combinational functions in expressions', () => {
    const sim = run(`
      module fntest(input clk, input [7:0] v, output [7:0] g);
        function [7:0] gray;
          input [7:0] x;
          gray = x ^ (x >> 1);
        endfunction
        assign g = gray(v);
      endmodule
    `);
    const v = sim.trace.get('v')!;
    const g = sim.trace.get('g')!;
    for (let t = 0; t < sim.steps; t++) expect(g[t]).toBe((v[t] ^ (v[t] >>> 1)) & 0xff);
  });

  it('supports case and if inside function bodies', () => {
    const sim = run(`
      module fnc(input clk, input [3:0] r, output [2:0] g);
        function [2:0] pri;
          input [3:0] x;
          begin
            casez (x)
              4'b???1: pri = 3'd0;
              4'b??10: pri = 3'd1;
              4'b?100: pri = 3'd2;
              4'b1000: pri = 3'd3;
              default: pri = 3'd7;
            endcase
          end
        endfunction
        assign g = pri(r);
      endmodule
    `);
    const r = sim.trace.get('r')!;
    const g = sim.trace.get('g')!;
    const model = (x: number) => (x & 1 ? 0 : x & 2 ? 1 : x & 4 ? 2 : x & 8 ? 3 : 7);
    for (let t = 0; t < sim.steps; t++) expect(g[t]).toBe(model(r[t]));
  });
});

describe('initial blocks, delays, system tasks', () => {
  it('runs an initial testbench with # delays, $display, $time, $finish', () => {
    const sim = run(`
      module tb;
        reg [7:0] x;
        initial begin
          x = 8'd5;
          $display("x=%d t=%t", x, $time);
          #10 x = 8'd7;
          $display("x=%d t=%t", x, $time);
          #5 $finish;
        end
      endmodule
    `);
    expect(sim.output).toEqual([
      // bare %d space-pads to the operand's decimal width (Icarus-matched)
      'x=  5 t=0',
      'x=  7 t=10',
    ]);
    expect(sim.finished).toBe(true);
    expect(sim.endTime).toBe(15);
    const x = sim.trace.get('x')!;
    expect(x[0]).toBe(5);
    expect(x[9]).toBe(5);
    expect(x[10]).toBe(7);
  });

  it('prints $monitor lines when values change', () => {
    const sim = run(`
      module tbm;
        reg a;
        initial begin
          $monitor("a=%b", a);
          a = 0;
          #2 a = 1;
          #2 $finish;
        end
      endmodule
    `);
    expect(sim.output).toEqual(['a=0', 'a=1']);
  });

  it('warns and stops when a testbench never finishes', () => {
    const sim = run(
      `
      module tb;
        reg clk;
        initial clk = 0;
        always #1 clk = ~clk;
      endmodule
    `,
      { maxTime: undefined },
    );
    expect(sim.finished).toBe(false);
    expect(sim.warnings.some((w) => w.includes('no $finish'))).toBe(true);
  });

  it('auto-drives clk when the testbench does not', () => {
    const sim = run(`
      module tb(input clk);
        reg [3:0] q;
        initial q = 0;
        always @(posedge clk) q <= q + 1;
        initial #20 $finish;
      endmodule
    `);
    expect(sim.finished).toBe(true);
    const q = sim.trace.get('q')!;
    expect(q[sim.endTime]).toBe(10 & 0xf);
  });
});

describe('acceptance: N-stage pipelined multiplier + FSM (plan Phase 1 done-when)', () => {
  const SRC = `
    module mstage #(parameter I = 0) (
      input clk,
      input [7:0] a, input [7:0] b,
      input [15:0] acc_in,
      output reg [15:0] acc_out
    );
      always @(posedge clk)
        acc_out <= acc_in + (b[I] ? (a << I) : 16'd0);
    endmodule

    module pipemul(input clk, input [7:0] a, input [7:0] b, output [15:0] p);
      wire [15:0] c0, c1, c2;
      mstage #(.I(0)) s0 (.clk(clk), .a(a), .b(b), .acc_in(16'd0), .acc_out(c0));
      mstage #(.I(1)) s1 (.clk(clk), .a(a), .b(b), .acc_in(c0), .acc_out(c1));
      mstage #(.I(2)) s2 (.clk(clk), .a(a), .b(b), .acc_in(c1), .acc_out(c2));
      mstage #(.I(3)) s3 (.clk(clk), .a(a), .b(b), .acc_in(c2), .acc_out(p));
    endmodule

    module top;
      reg clk, rst;
      reg [7:0] a, b;
      reg [1:0] state;
      wire [15:0] p;
      pipemul dut (.clk(clk), .a(a), .b(b), .p(p));
      always @(posedge clk or posedge rst) begin
        if (rst) state <= 0;
        else case (state)
          2'd0: state <= 2'd1;
          2'd1: state <= 2'd2;
          default: state <= 2'd0;
        endcase
      end
      always #1 clk = ~clk;
      initial begin
        clk = 0; rst = 1;
        a = 8'd12; b = 8'd11;
        #4 rst = 0;
        #20 $display("p=%d state=%d", p, state);
        $finish;
      end
    endmodule
  `;

  it('simulates with an initial testbench and gets 12*11 through the pipeline', () => {
    const sim = run(SRC);
    expect(sim.finished).toBe(true);
    // posedges after reset release: t=5,7,...,23 — ten edges, state = 10 % 3 = 1
    expect(sim.output).toEqual(['p=  132 state=1']);
    expect(sim.trace.get('dut.s0.acc_out')).toBeDefined();
    expect(sim.trace.get('p')![sim.endTime]).toBe(132);
  });

  it('produces identical traces compiled and interpreted (D5)', () => {
    const a = run(SRC);
    const b = run(SRC, { interpret: true });
    expect(a.output).toEqual(b.output);
    expect(a.endTime).toBe(b.endTime);
    for (const [name, tr] of a.trace) expect(b.trace.get(name)).toEqual(tr);
  });
});

describe('compiled vs interpreted agreement (D5)', () => {
  const DESIGNS: [string, string][] = [
    [
      'demo',
      `module top(input clk, input rst, input [3:0] duty);
        reg [7:0] count; reg [1:0] state; reg pwm;
        wire tick = (count[3:0] == 4'hF);
        wire [7:0] gray = count ^ (count >> 1);
        wire [1:0] next = tick ? state + 2'd1 : state;
        always @(posedge clk or posedge rst) begin
          if (rst) count <= 8'h00; else count <= count + 8'd1;
        end
        always @(posedge clk or posedge rst) begin
          if (rst) state <= 2'b00; else state <= next;
        end
        always @(posedge clk) pwm <= (count[3:0] < duty);
      endmodule`,
    ],
    [
      'ops',
      `module ops(input clk, input [7:0] a, input [7:0] b, output [7:0] y);
        wire [7:0] q = (a * b) ^ (a / (b + 1)) ^ (a % 7) ^ {a[3:0], b[3:0]};
        wire r = &a[2:0] | ^b | !a || a >= b && a != 8'hAA;
        assign y = r ? q : ~q - 8'd3;
      endmodule`,
    ],
    [
      'mem-fn',
      `module m(input clk, input rst, input [3:0] i);
        function [3:0] inc; input [3:0] x; inc = x + 1; endfunction
        reg [7:0] mem [0:15];
        reg [7:0] o;
        always @(posedge clk or posedge rst) begin
          if (rst) o <= 0;
          else begin
            mem[i] <= {4'd0, inc(i)};
            o <= mem[i[3:0]];
          end
        end
      endmodule`,
    ],
  ];

  for (const [name, src] of DESIGNS) {
    it(`agrees on ${name}`, () => {
      const a = run(src, { cycles: 48 });
      const b = run(src, { cycles: 48, interpret: true });
      expect(a.warnings).toEqual(b.warnings);
      expect(a.output).toEqual(b.output);
      for (const [sig, tr] of a.trace) expect(b.trace.get(sig), sig).toEqual(tr);
    });
  }
});
