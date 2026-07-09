// Kernel features for the Harvard-CPU milestone: signed ops, wide registers
// with indexed part-selects, replication, for/integer, tristate buses, inout.
import { describe, it, expect } from 'vitest';
import { parse, preprocess } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import type { SimOptions, SimResult } from '../src/index.js';

function run(src: string, opts: SimOptions = {}): SimResult {
  return simulate(elaborate(parse(src)), { cycles: 32, resetCycles: 2, ...opts });
}

describe('signed arithmetic', () => {
  it('compares signed operands and shifts arithmetically', () => {
    const sim = run(`
      module tb;
        reg signed [15:0] a;
        reg [15:0] gz, lz, sr;
        initial begin
          a = 16'h8000;            // -32768
          #1 gz = (a > 0);         // signed: 0
          lz = (a < 0);            // signed: 1
          sr = a >>> 1;            // arithmetic: 0xC000
          #1 a = 16'd5;
          #1 gz = (a > 0);
          sr = a >>> 1;
          #1 $finish;
        end
      endmodule
    `);
    const at = (n: string, t: number) => {
      const list = sim.changes.get(n) ?? [];
      let v = 0;
      for (const [ct, cv] of list) if (ct <= t) v = cv;
      return v;
    };
    expect(at('gz', 1)).toBe(0);
    expect(at('lz', 1)).toBe(1);
    expect(at('sr', 1)).toBe(0xc000);
    expect(at('gz', 3)).toBe(1);
    expect(at('sr', 3)).toBe(2);
  });

  it('keeps unsigned semantics when either side is unsigned (his ALU bcond)', () => {
    // C is unsigned, so C<0 is constant false — Verilog semantics, kept faithfully
    const sim = run(`
      module tb;
        reg [15:0] c;
        wire blz = c < 0;
        wire bgz = c > 0;
        initial begin
          c = 16'hFFFF;
          #2 $finish;
        end
      endmodule
    `);
    // blz never leaves definite 0 (the seeded t=0 entry is its only change)
    expect(sim.changes.get('blz')).toEqual([[0, 0, 0]]);
    expect((sim.changes.get('bgz') ?? []).pop()?.[1]).toBe(1);
  });
});

describe('wide registers with indexed part-selects (RF pattern)', () => {
  it('reads and writes 16-bit slices of a 64-bit register', () => {
    const sim = run(`
      module rf(input clk, input rst, input [1:0] a1, input [1:0] a3, input [15:0] d3, output [15:0] data1);
        reg [63:0] register;
        assign data1 = register[16*a1 +: 16];
        always @(posedge clk or negedge rst) begin
          if (!rst) register <= 64'b0;
          else register[16*a3 +: 16] <= d3;
        end
      endmodule
      module tb;
        reg clk, rst;
        reg [1:0] a1, a3;
        reg [15:0] d3;
        wire [15:0] data1;
        rf u (.clk(clk), .rst(rst), .a1(a1), .a3(a3), .d3(d3), .data1(data1));
        always #1 clk = ~clk;
        initial begin
          clk = 0; rst = 0; a1 = 0; a3 = 0; d3 = 0;
          #2 rst = 1;
          a3 = 2'd3; d3 = 16'hBEEF;
          #2 a3 = 2'd1; d3 = 16'h1234;
          #2 a1 = 2'd3;
          #2 a1 = 2'd1;
          #2 $finish;
        end
      endmodule
    `);
    const d = sim.changes.get('data1')!;
    const at = (t: number) => {
      let v = 0;
      for (const [ct, cv] of d) if (ct <= t) v = cv;
      return v;
    };
    expect(at(5)).toBe(0); // a1=0 -> slice 0 never written
    expect(at(7)).toBe(0xbeef); // a1=3
    expect(at(9)).toBe(0x1234); // a1=1
  });
});

describe('replication and for/integer', () => {
  it('sign-extends via replication concat', () => {
    const sim = run(`
      module tb;
        reg [7:0] imm;
        wire [15:0] sx = {{8{imm[7]}}, imm[7:0]};
        initial begin
          imm = 8'h7F;
          #1 imm = 8'h80;
          #1 $finish;
        end
      endmodule
    `);
    const sx = sim.changes.get('sx')!;
    expect(sx[0][1]).toBe(0x007f);
    expect(sx[sx.length - 1][1]).toBe(0xff80);
  });

  it('runs for loops with integer indices over memories', () => {
    const sim = run(`
      module tb;
        reg [15:0] imem [0:63];
        integer i;
        reg [15:0] sum;
        initial begin
          for (i = 0; i < 64; i = i + 1) imem[i] = i * 3;
          sum = 0;
          for (i = 0; i < 64; i = i + 1) sum = sum + imem[i];
          #1 $finish;
        end
      endmodule
    `);
    expect((sim.changes.get('sum') ?? []).pop()?.[1]).toBe((63 * 64 * 3) / 2);
  });
});

describe('tristate buses and inout (memory handshake pattern)', () => {
  const BUS = `
    module cpu(inout [15:0] data, input drive_it, output [15:0] seen);
      assign seen = data;
      assign data = drive_it ? 16'hCAFE : 16'bz;
    endmodule
    module tb;
      reg drive_tb, drive_cpu;
      reg [15:0] dbus;
      wire [15:0] data, seen;
      wire idle = data === 16'bz;
      cpu u (.data(data), .drive_it(drive_cpu), .seen(seen));
      assign data = drive_tb ? dbus : 16'bz;
      initial begin
        drive_tb = 0; drive_cpu = 0; dbus = 16'h9006;
        #2 drive_tb = 1;
        #2 drive_tb = 0;
        #2 drive_cpu = 1;
        #2 drive_cpu = 0;
        #2 $finish;
      end
    endmodule
  `;

  it('resolves tristate drivers across an inout port', () => {
    const sim = run(BUS);
    const at = (n: string, t: number) => {
      let v = 0;
      for (const [ct, cv] of sim.changes.get(n) ?? []) if (ct <= t) v = cv;
      return v;
    };
    expect(at('idle', 1)).toBe(1); // nobody driving
    expect(at('data', 3)).toBe(0x9006); // tb drives
    expect(at('idle', 3)).toBe(0);
    expect(at('idle', 5)).toBe(1); // released
    expect(at('data', 7)).toBe(0xcafe); // cpu drives through the inout
    expect(at('seen', 7)).toBe(0xcafe);
    expect(at('idle', 9)).toBe(1);
  });

  it('agrees between compiled and interpreted modes', () => {
    const a = run(BUS);
    const b = run(BUS, { interpret: true });
    expect(a.output).toEqual(b.output);
    for (const [sig, tr] of a.trace) expect(b.trace.get(sig), sig).toEqual(tr);
  });
});

describe('preprocessor integration', () => {
  it('simulates a design that uses \`define through \`include', () => {
    const files: Record<string, string> = {
      'opcodes.v': "`define OP_ADD 4'd4\n`define WORD 16\n",
    };
    const pre = preprocess(
      '`include "opcodes.v"\n' +
        'module tb;\n' +
        '  reg [`WORD-1:0] x;\n' +
        '  initial begin\n' +
        "    x = {12'd0, `OP_ADD};\n" +
        '    #1 $display("x=%0d", x);\n' +
        '    $finish;\n' +
        '  end\n' +
        'endmodule\n',
      { include: (p) => files[p] ?? null },
    );
    const sim = run(pre.source);
    expect(sim.output).toEqual(['x=4']);
  });
});
