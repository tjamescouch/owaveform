// ROADMAP stage 1: synthesize -> emit -> simulate must reproduce the
// original design's $display output bit-for-bit, original testbench
// unchanged. The fixtures are shaped like sel2rtl's emitted RTL (assign
// datapaths, single-assign @(*), posedge FSMs with case/if, memories with
// ROM init) because that subset is the stage-1 contract; all seven real
// sel2rtl artifacts round-trip under this same harness (checked out of
// tree -- they live in the sel2rtl repo).
//
// Testbench ground rules follow kernel/test/icarus.ts: init every reg at
// t=0, %0d only, end with $finish, sample only after reset settles.
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { synthesize, emitVerilog, optimize, SynthError } from '../src/index.js';
// the kernel's differential helper is the single source for oracle runs
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';
import { fixtures, type Fixture } from './fixtures.js';

function emitted(f: Fixture): string {
  return emitVerilog(synthesize(elaborate(parse(f.dut))));
}

describe('stage 1 round-trip: original and synthesized designs agree', () => {
  for (const f of fixtures) {
    it(f.name, () => {
      const o = { cycles: 400, ...f.opts };
      const ref = simulate(elaborate(parse(f.dut + '\n' + f.tb)), o);
      const syn = emitted(f);
      const sim = simulate(elaborate(parse(syn + '\n' + f.tb)), o);
      expect(ref.output.length).toBeGreaterThan(0);
      expect(sim.output).toEqual(ref.output);
    });
  }

  it('the FSM keeps its ROM as a constant init and its always block', () => {
    const syn = emitted(fixtures[3]);
    expect(syn).toContain('always @(posedge clk)');
    expect(syn).toContain('initial begin');
    expect(syn).toContain('rom[2] =');
  });
});

// The netlist must mean the same thing to both simulators: the emitted
// Verilog carries explicit widths and signedness on every cell, so our
// kernel and the oracle have no room to disagree about it.
describe.skipIf(!hasIcarus())('emitted netlists are simulator-independent', () => {
  for (const f of fixtures) {
    it(f.name, () => {
      const syn = emitted(f);
      const src = syn + '\n' + f.tb;
      const ours = simulate(elaborate(parse(src)), { cycles: 9000, ...f.opts }).output;
      expect(runIcarus(src)).toEqual(ours);
      expect(ours.length).toBeGreaterThan(0);
    });
  }
});

// optimize() folded constants on nets past 32 bits in 32-bit arithmetic,
// dropping the carries; these two came from the sweep that found it
describe('a wide intermediate survives optimization', () => {
  for (const e of [
    "((~32'd4294967294) ? (~16'd9822) : {a, c, a}) - {d, c, d}",
    "((c >= 8'sd103) ? {c, d, a} : (16'd36002 << 32)) & (~(d ^ c))",
  ])
    it(e, () => {
      const dut = `module t(a, c, d, y); input signed [15:0] a; input signed [11:0] c;
        input [23:0] d; output [15:0] y; assign y = (${e}) >> 20; endmodule\n`;
      const tb = `module tb; reg signed [15:0] a; reg signed [11:0] c; reg [23:0] d;
        wire [15:0] y; t u(.a(a), .c(c), .d(d), .y(y)); initial begin
        a = 12345; c = -77; d = 24'hc6983; #1 $display("%h", y);
        a = -9; c = 999; d = 24'h00ffff; #1 $display("%h", y); $finish; end endmodule`;
      const run = (src: string) => simulate(elaborate(parse(src + tb))).output;
      const nl = synthesize(elaborate(parse(dut)));
      expect(run(emitVerilog(optimize(nl)))).toEqual(run(dut));
      if (hasIcarus()) expect(runIcarus(dut + tb)).toEqual(run(dut));
    });
});

describe('outside the subset fails loudly, never silently', () => {
  const synth = (src: string) => () => synthesize(elaborate(parse(src)));

  it('rejects testbench constructs', () => {
    expect(synth(`module tb; reg clk; always #1 clk = ~clk; endmodule`)).toThrowError(SynthError);
    expect(synth(`module t; initial begin $display("hi"); end endmodule`)).toThrowError(
      /initial block is not a constant memory init/,
    );
  });

  it('rejects an unsized decimal of 2^31 or more (F126)', () => {
    // cut to 32 bits it would synthesize wrong logic for signed compares:
    // s < 3000000000 must be true for every 32-bit signed s
    expect(
      synth(`module t(s, y); input signed [31:0] s; output y;
        assign y = s < 3000000000; endmodule`),
    ).toThrowError(/unsized decimal of 2\^31 or more is not synthesizable/);
  });

  it('rejects blocking assignment in an edge process', () => {
    expect(
      synth(`module t(clk, y); input clk; output [7:0] y; reg [7:0] y;
        always @(posedge clk) y = y + 1; endmodule`),
    ).toThrowError(/blocking assignment/);
  });

  it('rejects casez', () => {
    expect(
      synth(`module t(clk, s, y); input clk; input [1:0] s; output y; reg y;
        always @(posedge clk) casez (s) 2'b1?: y <= 1; default: y <= 0; endcase
        endmodule`),
    ).toThrowError(/casez/);
  });

  it('rejects x/z literals (a masked constant would be silently wrong)', () => {
    expect(
      synth(`module t(a, y); input [3:0] a; output [3:0] y;
        assign y = a & 4'b10x1; endmodule`),
    ).toThrowError(/x\/z digits/);
  });

  it('rejects x/z digits hiding inside a reset concatenation (F11)', () => {
    expect(
      synth(`module t(clk, rst, y); input clk, rst; output [7:0] y; reg [7:0] y;
        always @(posedge clk or posedge rst) begin
          if (rst) y <= {4'bxxxx, 4'd3};
          else y <= y + 8'd1;
        end endmodule`),
    ).toThrowError(/not constant register resets|x\/z/);
  });

  it('rejects a two-edge process that is not the canonical reset shape', () => {
    expect(
      synth(`module t(clk, rst, y); input clk, rst; output [3:0] y; reg [3:0] y;
        always @(posedge clk or posedge rst) y <= y + 1; endmodule`),
    ).toThrowError(/canonical async-reset shape/);
  });

  it('rejects a register written under async reset but never reset', () => {
    expect(
      synth(`module t(clk, rst, y, z); input clk, rst; output [3:0] y, z; reg [3:0] y, z;
        always @(posedge clk or posedge rst) begin
          if (rst) y <= 4'd0;
          else begin y <= y + 1; z <= z + 1; end
        end endmodule`),
    ).toThrowError(/never reset/);
  });

  it('synthesizes signals wider than 32 bits (up to 1024 bits) and rejects >1024-bit signals', () => {
    const nl = synthesize(
      elaborate(
        parse(`module t(a, y); input [39:0] a; output [39:0] y;
          assign y = a; endmodule`),
      ),
    );
    expect(nl.ports.map((p) => p.width)).toEqual([40, 40]);

    expect(
      synth(`module t(a, y); input [1024:0] a; output [1024:0] y;
        assign y = a; endmodule`),
    ).toThrowError(/signal widths > 1024/);
  });

  it('rejects wide memory words and initialized registers', () => {
    expect(
      synth(`module t(clk, a, y); input clk; input a; output reg [7:0] y;
        reg [39:0] m [0:1]; always @(posedge clk) y <= m[a]; endmodule`),
    ).toThrowError(/words wider than 32 bits/);
    expect(
      synth(`module t(clk, y); input clk; output reg [7:0] y = 3;
        always @(posedge clk) y <= y + 1; endmodule`),
    ).toThrowError(/declaration initializer/);
  });

  it('rejects double drivers', () => {
    expect(
      synth(`module t(a, y); input a; output y;
        assign y = a; assign y = ~a; endmodule`),
    ).toThrowError(/two combinational drivers/);
  });
});
