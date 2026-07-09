// Four-state x-propagation (D13, Stage A): x-init, LRM operator rules with
// bitwise dominance, unknown-condition semantics, and 4-state edge detection.
// Where no x is present, eval4 must agree with the 2-state reference — the
// existing corpus enforces that; these tests pin the x-carrying behavior.
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import type { SimResult } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

function run(src: string): SimResult {
  return simulate(elaborate(parse(src)), { maxTime: 1000 });
}

/** final [time, value, xmask] entry for a signal */
function last(sim: SimResult, name: string): [number, number, number?] {
  const list = sim.changes.get(name);
  expect(list, `no changes for ${name}`).toBeTruthy();
  return list![list!.length - 1];
}

describe('x-init and propagation', () => {
  it('uninitialized regs read x; writes define them and the trace shows both', () => {
    const sim = run(`
      module tb;
        reg [3:0] a;
        wire [3:0] w = a;
        initial begin
          #2 a = 4'd5;
          #2 $finish;
        end
      endmodule
    `);
    const list = sim.changes.get('w')!;
    expect(list[0]).toEqual([0, 0, 0xf]); // all-x at t=0
    expect(last(sim, 'w')).toEqual([2, 5, 0]); // defined after the write
  });

  it('applies bitwise dominance: 0 kills x through &, 1 through |', () => {
    const sim = run(`
      module tb;
        reg u;
        wire and0 = u & 1'b0;
        wire or1  = u | 1'b1;
        wire andx = u & 1'b1;
        initial #1 $finish;
      endmodule
    `);
    expect(last(sim, 'and0')).toEqual([0, 0, 0]); // definite 0
    expect(last(sim, 'or1')).toEqual([0, 1, 0]); // definite 1
    expect(last(sim, 'andx')).toEqual([0, 0, 1]); // still x
  });

  it('poisons arithmetic and equality; case equality stays definite', () => {
    const sim = run(`
      module tb;
        reg [3:0] u;
        wire [3:0] sum = u + 4'd1;
        wire eq  = (u == 4'd0);
        wire ceq = (u === 4'bxxxx);
        initial #1 $finish;
      endmodule
    `);
    expect(last(sim, 'sum')[2]).toBe(0xf); // all-x
    expect(last(sim, 'eq')).toEqual([0, 0, 1]); // unknown
    expect(last(sim, 'ceq')).toEqual([0, 1, 0]); // definitely equal
  });

  it('proves ==/!= from definite bits despite x elsewhere (LRM 5.1.8 ambiguity)', () => {
    // found by diffuzz seed 1038: {1'b1, all-x} != {1'b0, all-x} is provable
    // from bit 4 alone — x only when the relation is genuinely ambiguous
    const sim = run(`
      module tb;
        reg [3:0] u;
        wire neq = ({1'b1, u} != {1'b0, u});
        wire eq  = ({1'b1, u} == {1'b0, u});
        wire amb = ({1'b1, u} == {1'b1, u});
        initial #1 $finish;
      endmodule
    `);
    expect(last(sim, 'neq')).toEqual([0, 1, 0]); // definitely unequal
    expect(last(sim, 'eq')).toEqual([0, 0, 0]); // definitely not equal
    expect(last(sim, 'amb')[2]).toBe(1); // still ambiguous
  });

  it('merges ternary branches bitwise under an unknown condition (LRM)', () => {
    const sim = run(`
      module tb;
        reg c;
        wire [3:0] m = c ? 4'b1010 : 4'b1000;
        initial #1 $finish;
      endmodule
    `);
    // bit3 agrees (1), bit1 differs (x), rest agree (0)
    expect(last(sim, 'm')).toEqual([0, 0b1000, 0b0010]);
  });

  it('reduces with dominance: &x with a 0 bit is 0, |x with a 1 bit is 1', () => {
    const sim = run(`
      module tb;
        reg [3:0] u;
        reg [3:0] h;
        wire randx = &u;
        wire rand0 = &{u, 1'b0};
        wire ror1  = |{u, 1'b1};
        initial #1 $finish;
      endmodule
    `);
    expect(last(sim, 'randx')).toEqual([0, 0, 1]);
    expect(last(sim, 'rand0')).toEqual([0, 0, 0]);
    expect(last(sim, 'ror1')).toEqual([0, 1, 0]);
  });

  it('treats unknown conditions as false in if statements', () => {
    const sim = run(`
      module tb;
        reg c;
        reg r;
        initial begin
          if (c) r = 1'b1; else r = 1'b0;
          #1 $finish;
        end
      endmodule
    `);
    expect(last(sim, 'r')).toEqual([0, 0, 0]); // else branch, definite 0
  });

  it('fires posedge on x->1 and negedge on x->0, but not posedge on x->0', () => {
    const sim = run(`
      module tb;
        reg c1, c2;
        reg p, n, wrong;
        always @(posedge c1) p <= 1'b1;
        always @(negedge c2) n <= 1'b1;
        always @(posedge c2) wrong <= 1'b1;
        initial begin
          #1 c1 = 1'b1; c2 = 1'b0;
          #1 $finish;
        end
      endmodule
    `);
    expect(last(sim, 'p')).toEqual([1, 1, 0]); // x->1 posedge fired
    expect(last(sim, 'n')).toEqual([1, 1, 0]); // x->0 negedge fired
    expect(last(sim, 'wrong')[2]).toBe(1); // never written, still x
  });

  it('takes no case arm on an x subject except default (case equality)', () => {
    const sim = run(`
      module tb;
        reg [1:0] s;
        reg [1:0] o;
        initial begin
          case (s)
            2'b00: o = 2'd1;
            default: o = 2'd2;
          endcase
          #1 $finish;
        end
      endmodule
    `);
    expect(last(sim, 'o')).toEqual([0, 2, 0]);
  });
});

describe('stuck-x clock diagnosis', () => {
  it('warns when a testbench-driven clock never leaves x', () => {
    const sim = run(`
      module tb;
        reg clk;
        reg [3:0] q;
        initial q = 0;
        always #1 clk = ~clk;
        always @(posedge clk) q <= q + 1;
      endmodule
    `);
    expect(sim.warnings.join(' ')).toMatch(/clock 'clk' is x/);
    expect(last(sim, 'q')).toEqual([0, 0, 0]); // never counted
  });

  it('does not warn when the testbench initializes the clock', () => {
    const sim = run(`
      module tb;
        reg clk;
        reg [3:0] q;
        initial begin clk = 0; q = 0; #10 $finish; end
        always #1 clk = ~clk;
        always @(posedge clk) q <= q + 1;
      endmodule
    `);
    expect(sim.warnings).toEqual([]);
    expect(last(sim, 'q')[1]).toBeGreaterThan(0);
  });
});

describe('$display/$monitor x-awareness vs Icarus', () => {
  it.skipIf(!hasIcarus())('formats x like Icarus and retriggers $monitor on x->defined', () => {
    const src = `
      module tb;
        reg a;
        reg [3:0] v;
        reg [7:0] w;
        initial begin
          $monitor("mon v=%0d", v);
          $display("d=%0d h=%0h b=%0b", a, v, w);
          #1 v[1:0] = 2'b01;
          $display("h=%0h d=%0d b=%0b", v, v, v);
          #1 v = 4'd0;
          #1 v = 4'd7;
          #1 $finish;
        end
      endmodule
    `;
    const oracle = runIcarus(src);
    expect(runOurs(src, false)).toEqual(oracle);
    expect(runOurs(src, true)).toEqual(oracle);
  });
});

describe('x-propagation vs Icarus (control-flow visible)', () => {
  it.skipIf(!hasIcarus())('agrees with Icarus where x steers control flow', () => {
    const src = `
      module tb;
        reg a;
        reg [3:0] v;
        reg [3:0] m;
        reg c;
        initial begin
          if (a) $display("T"); else $display("F");
          if (a === 1'bx) $display("isx"); else $display("notx");
          if ((v & 4'h0) == 4'h0) $display("zero"); else $display("nz");
          if ((a | 1'b1) === 1'b1) $display("one"); else $display("no");
          m = c ? 4'b1010 : 4'b1000;
          if (m === 4'b10x0) $display("merged"); else $display("nomerge");
          case (v)
            4'h0: $display("arm0");
            default: $display("armd");
          endcase
          v = 4'd3;
          if (v + 4'd1 == 4'd4) $display("four"); else $display("notfour");
          $finish;
        end
      endmodule
    `;
    const oracle = runIcarus(src);
    expect(runOurs(src, false)).toEqual(oracle);
    expect(runOurs(src, true)).toEqual(oracle);
  });
});
