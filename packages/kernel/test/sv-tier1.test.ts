import { describe, expect, it } from 'vitest';
import { parse, preprocess } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

function runPreprocessed(src: string, interpret = false): string[] {
  const pp = preprocess(src);
  const sim = simulate(elaborate(parse(pp.source)), { maxTime: 1_000_000, interpret });
  if (!sim.finished) throw new Error('our kernel: testbench did not $finish');
  return sim.output.flatMap((l) => l.split('\n')).filter((l) => l.length > 0);
}

const TIER1_DIFF_CASES: { name: string; src: string; expect?: string[] }[] = [
  {
    name: '2-state integer types (byte, shortint, int, longint) + signed/unsigned modifiers',
    src: `module top;
  byte b = -5;
  byte unsigned bu = -5;
  shortint si = -1000;
  shortint unsigned siu = -1000;
  int i = -10;
  int unsigned iu = -10;
  longint li = -5000000000;
  longint unsigned liu = -2;
  bit signed [3:0] bs = -3;
  logic unsigned [3:0] lu = 4'hf;
  logic [7:0] xsrc;

  initial begin
    // 2-state initialization is 0, and writing X folds to 0
    byte bx;
    longint lix;
    $display("init: %0d %0d", bx, lix);
    bx = xsrc;
    $display("xfold: %0d", bx);
    $display("vals: %0d %0d %0d %0d %0d %0d %0d %0d %0d %0d",
      b, bu, si, siu, i, iu, li, liu, bs, lu);
    $display("cmp: %0d %0d %0d %0d", b < 0, bu < 0, li < 0, liu > 64'd1000000000000);
    $finish;
  end
endmodule : top`,
  },
  {
    name: 'typed parameters, localparams, and parameter type T overrides (positional and named)',
    src: `module sub #(
  parameter int W = 8,
  parameter byte unsigned BIAS = 250,
  parameter type T = shortint
) (
  input  logic [W-1:0] a,
  output T             y,
  output int unsigned  zu
);
  localparam int CL0 = $clog2(0);
  localparam int CL1 = $clog2(1);
  localparam int CL5 = $clog2(5);
  localparam int CL8 = $clog2(8);
  localparam int BT  = $bits(T);
  localparam logic [5:0] C6 = 6'(-1);
  assign y = T'(signed'(a)) + T'(CL0 + CL1 + CL5 + CL8 + BT);
  assign zu = int'(BIAS) + int'(C6);
endmodule : sub

module top;
  typedef logic signed [11:0] s12_t;
  s12_t y1;
  int unsigned z1;
  byte unsigned y2;
  int unsigned z2;

  sub #(.W(4), .T(s12_t)) u1 (.a(4'he), .y(y1), .zu(z1));
  sub #(4, 8'd100, byte unsigned) u2 (.a(4'd3), .y(y2), .zu(z2));

  initial begin
    #1;
    $display("u1: y=%0d z=%0d", y1, z1);
    $display("u2: y=%0d z=%0d", y2, z2);
    $finish;
  end
endmodule : top`,
  },
  {
    name: 'static type casts, width casts, sign casts, and 2-state X-folding casts',
    src: `module top;
  typedef logic signed [11:0] s12_t;
  typedef bit [5:0] u6_2s_t;
  logic [7:0] mixed = 8'b1010_x1x0;
  logic [7:0] v = 8'hfe;
  localparam int W = 4;

  initial begin
    $display("num: %0d %0d %0d %0d %0d",
      byte'(16'h00fe), int'(4'shf), s12_t'(4'hf), (W+2)'(8'hff), W'(8'h5a));
    $display("sgn_wcast: %0d %0d", 6'(-4'sd3) < 0, $bits(6'(-4'sd3)));
    $display("xz_cast: %b %b %b", byte'(mixed), u6_2s_t'(mixed), signed'(mixed));
    $display("rt_cast: %0d %0d", byte'(v), int'(signed'(v)));
    $finish;
  end
endmodule`,
  },
  {
    name: '$clog2 (constant, runtime, wide >64-bit, and X propagation), $bits, and array query functions',
    src: `module top;
  typedef logic [11:0] w12_t;
  logic [7:2] vec = 6'b101100;
  logic [3:0] mem [5:2];
  logic [7:0] m2 [1:3][4:0];
  logic [7:0] dyn;
  logic [3:0] unk;

  initial begin
    $display("clog2_c: %0d %0d %0d %0d %0d %0d",
      $clog2(0), $clog2(1), $clog2(2), $clog2(5), $clog2(-1), $clog2(65'h1_0000_0000_0000_0001));
    dyn = 8'd0; #1 $display("c0=%0d", $clog2(dyn));
    dyn = 8'd1; #1 $display("c1=%0d", $clog2(dyn));
    dyn = 8'd17; #1 $display("c17=%0d", $clog2(dyn));
    dyn = 8'd128; #1 $display("c128=%0d", $clog2(dyn));
    $display("cx=%b", $clog2(unk));
    $display("bits: %0d %0d %0d %0d %0d %0d",
      $bits(byte), $bits(longint), $bits(w12_t), $bits(vec), $bits(mem), $bits(m2));
    $display("vec_q: %0d %0d %0d %0d %0d %0d %0d",
      $left(vec), $right(vec), $low(vec), $high(vec), $increment(vec), $size(vec), $dimensions(vec));
    $display("mem_q: %0d %0d %0d %0d %0d %0d",
      $dimensions(mem), $left(mem, 1), $right(mem, 1), $left(mem, 2), $right(mem, 2), $size(mem, 1));
    $display("m2_q: %0d %0d %0d %0d %0d",
      $dimensions(m2), $left(m2, 1), $left(m2, 2), $left(m2, 3), $size(m2, 2));
    $finish;
  end
endmodule`,
  },
  {
    name: 'named procedural blocks, block-local declarations, static vs automatic function locals, $sformatf, and string args',
    src: `module top;
  function int accum_static(input int a);
    begin : fn_sblk
      int acc = 10;
      acc = acc + a;
      accum_static = acc;
    end : fn_sblk
  endfunction : accum_static

  function automatic int compute_auto(input int a, byte b);
    begin : fn_blk
      int tmp = a * 3;
      compute_auto = tmp + int'(b);
    end : fn_blk
  endfunction : compute_auto

  logic [7:0] x = 8'd10, y;
  always_comb begin : comb_blk
    int acc;
    acc = int'(x) + 7;
    y = acc[7:0];
  end : comb_blk

  initial begin : main_blk
    int k = 42;
    #1;
    $display("comb: y=%0d hier=%0d fn=%0d st1=%0d st2=%0d", y, comb_blk.acc, compute_auto(k, -8'sd2), accum_static(5), accum_static(7));
    x = 8'd25;
    #1;
    $display("comb2: y=%0d hier=%0d", y, comb_blk.acc);
    $display("str: %s | %s", "hello", $sformatf("k=%0d hex=%02x", k, y));
    $finish;
  end : main_blk
endmodule : top`,
  },
  {
    name: 'function-like macros with default args, token pasting, stringification, and `elsif',
    src: [
      '`define PASTE(a, b) a``_``b',
      '`define TAG(name) `"sig=name`"',
      '`define MAC_ADD(x, y=10) ((x) + (y))',
      '`define USE_FAST',
      'module top;',
      '`ifdef USE_SLOW',
      '  localparam int SCALE = 2;',
      '`elsif USE_FAST',
      '  localparam int SCALE = 5;',
      '`else',
      '  localparam int SCALE = 1;',
      '`endif',
      '  int `PASTE(my, total) = SCALE * (`MAC_ADD(3) + `MAC_ADD(4, 6));',
      '  initial begin',
      '    $display("%0d %s", my_total, `TAG(my_total));',
      '    $finish;',
      '  end',
      'endmodule',
    ].join('\n'),
  },
];

describe('SystemVerilog Tier 1: kernel & Icarus 13.0 (-g2012) differential suite', () => {
  for (const c of TIER1_DIFF_CASES) {
    it(c.name, () => {
      const compiledOut = runPreprocessed(c.src, false);
      const interpOut = runPreprocessed(c.src, true);
      expect(interpOut).toEqual(compiledOut);
      if (c.expect) expect(compiledOut).toEqual(c.expect);
      if (hasIcarus()) {
        const icarusOut = runIcarus(c.src, '-g2012');
        expect(compiledOut).toEqual(icarusOut);
      }
    });
  }

  it('supports $info, $warning, $error, and $fatal assertion termination cleanly', () => {
    const src = `module top;
  initial begin
    $info("boot %0d", 1);
    $warning("careful");
    $display("before_fatal");
    $fatal(1, "boom %0d", 99);
    $display("after_fatal");
  end
endmodule`;
    const sim = simulate(elaborate(parse(src)), { maxTime: 100 });
    expect(sim.finished).toBe(true);
    expect(sim.output).toEqual(['before_fatal']);
    expect(sim.warnings).toEqual(['$info: boot 1', '$warning: careful', '$fatal: boom 99']);
  });

  it('preserves Verilog-2001 contextual identifiers under -g2001', () => {
    const src = `module top;
  reg [7:0] byte;
  reg [3:0] shortint;
  wire [7:0] longint = byte + {4'd0, shortint};
  initial begin
    byte = 8'd20;
    shortint = 4'd7;
    #1 $display("%0d", longint);
    $finish;
  end
endmodule`;
    const out = runOurs(src);
    expect(out).toEqual(['27']);
    expect(runOurs(src, true)).toEqual(['27']);
    if (hasIcarus()) expect(runIcarus(src, '-g2001')).toEqual(['27']);
  });
});
