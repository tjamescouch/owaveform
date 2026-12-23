// Kernel features for the Harvard-CPU milestone: signed ops, wide registers
// with indexed part-selects, replication, for/integer, tristate buses, inout.
import { describe, it, expect } from 'vitest';
import { parse, preprocess } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import type { SimOptions, SimResult } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const oracle = hasIcarus();
function agreeIcarus(src: string, want: string[]): void {
  expect(runOurs(src)).toEqual(want);
  expect(runOurs(src, true)).toEqual(want);
  if (oracle) expect(runIcarus(src)).toEqual(want);
}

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

describe('Harvard-CPU extended features (06–10: caches, tournament BP, DMA)', () => {
  it('supports 64-bit wide tristate buses and procedural reg z-drivers vs Icarus', () => {
    agreeIcarus(
      `module cache_drv(input en, input [63:0] line, inout [63:0] bus, output [63:0] seen);
        assign seen = bus;
        assign bus = en ? line : 64'hz;
      endmodule
      module dma_drv(input clk, input en, input [63:0] edata, output reg [63:0] data);
        always @(posedge clk) begin
          if (en) data <= edata;
          else data <= 64'bz;
        end
      endmodule
      module tb;
        reg clk, c_en, d_en;
        reg [63:0] cline, edata;
        wire [63:0] bus, seen;
        cache_drv uc(.en(c_en), .line(cline), .bus(bus), .seen(seen));
        dma_drv ud(.clk(clk), .en(d_en), .edata(edata), .data(bus));
        initial clk = 0;
        always #5 clk = ~clk;
        initial begin
          c_en = 0; d_en = 0;
          cline = 64'hDEADBEEF_CAFEBABE;
          edata = 64'h11223344_55667788;
          @(posedge clk); #1;
          c_en = 1; #1 $display("cache=%h seen=%h", bus, seen);
          c_en = 0; d_en = 1; @(posedge clk); #1 $display("dma=%h seen=%h", bus, seen);
          d_en = 0; @(posedge clk); #1;
          c_en = 1; #1 $display("cache2=%h", bus);
          $finish;
        end
      endmodule`,
      [
        'cache=deadbeefcafebabe seen=deadbeefcafebabe',
        'dma=1122334455667788 seen=1122334455667788',
        'cache2=deadbeefcafebabe',
      ],
    );
  });

  it('supports parenthesized, parameter, and runtime delay expressions vs Icarus', () => {
    agreeIcarus(
      `module tb;
        localparam P = 5;
        integer d;
        initial begin
          #(P);
          $display("t1=%0t", $time);
          #(2 * P) $display("t2=%0t", $time);
          #P $display("t3=%0t", $time);
          d = 7;
          #(d);
          $display("t4=%0t", $time);
          $finish;
        end
      endmodule`,
      ['t1=5', 't2=15', 't3=20', 't4=27'],
    );
  });

  it('supports $random and $random(seed) deterministically across compiled and interpreted modes', () => {
    const src = `module tb;
      reg [63:0] wide0, wide1;
      integer s, r0, r1;
      initial begin
        wide0 = $random;
        wide1 = $random;
        s = 42;
        r0 = $random(s);
        r1 = $random(s);
        $display("%h %h %0d %0d %0d", wide0, wide1, r0, r1, s);
        $finish;
      end
    endmodule`;
    const compiled = runOurs(src);
    const interpreted = runOurs(src, true);
    expect(compiled).toEqual(interpreted);
    expect(compiled).toHaveLength(1);
    const [w0, w1, r0, r1, sAfter] = compiled[0].split(' ');
    expect(w0).toMatch(/^[0-9a-f]{16}$/);
    expect(w1).toMatch(/^[0-9a-f]{16}$/);
    expect(w0).not.toBe(w1);
    expect(r0).not.toBe(r1);
    expect(sAfter).toBe(r1);
  });
});
