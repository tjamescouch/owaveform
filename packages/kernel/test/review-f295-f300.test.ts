// Review fixes F295, F298, F299, F300
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

describe('review fixes F295, F298, F299, F300', () => {
  it('F295: $time has 64-bit self-determined width', () => {
    const src = `module top;
  reg [63:0] r;
  initial begin
    #5 r = {32'd1, $time};
    $display("%0d %0d", r, $bits($time));
    $finish;
  end
endmodule`;
    const compiled = runOurs(src, false);
    const interpreted = runOurs(src, true);
    expect(compiled).toEqual(['5 64']);
    expect(interpreted).toEqual(compiled);
    if (hasIcarus()) {
      expect(compiled).toEqual(runIcarus(src, '-g2012'));
    }
  });

  it('F298: partial write on a reg holding z turns z bits into x instead of 0', () => {
    const src = `module top;
  reg [7:0] s1, s2;
  initial begin
    s1 = 8'bz;
    s1[0] = 1'b1;
    s2 = {4'bz, 4'b0011};
    s2[7] = 1'b1;
    $display("%b %b", s1, s2);
    $finish;
  end
endmodule`;
    const compiled = runOurs(src, false);
    const interpreted = runOurs(src, true);
    // no Icarus comparison: Icarus keeps the bits z (zzzzzzz1 1zzz0011). x is the
    // documented deviation of a 2-plane variable (docs/SEMANTICS.md, z-lite)
    expect(compiled).toEqual(['xxxxxxx1 1xxx0011']);
    expect(interpreted).toEqual(compiled);
  });

  it('F299: dynamic bit/part select of a memory word outside bounds reads x', () => {
    const src = `module top;
  reg [7:0] m [0:3];
  integer i;
  initial begin
    m[1] = 8'ha6;
    i = 9;
    $display("%b", m[1][i]);
    i = 6;
    $display("%b", m[1][i +: 4]);
    i = -1;
    $display("%b", m[1][i +: 2]);
    $finish;
  end
endmodule`;
    const compiled = runOurs(src, false);
    const interpreted = runOurs(src, true);
    expect(compiled).toEqual(['x', 'xx10', '0x']);
    expect(interpreted).toEqual(compiled);
    if (hasIcarus()) {
      expect(compiled).toEqual(runIcarus(src, '-g2005-sv'));
    }
  });

  it('F300: negative constant delay folds to unsigned 32-bit ticks like runtime delay', () => {
    const src = `module top;
  parameter N = -2;
  initial begin
    #N $display("%0t f", $time);
    $finish;
  end
  initial begin
    #200 $display("%0t timeout", $time);
    $finish;
  end
endmodule`;
    const compiled = runOurs(src, false);
    const interpreted = runOurs(src, true);
    expect(compiled).toEqual(['200 timeout']);
    expect(interpreted).toEqual(compiled);
    if (hasIcarus()) {
      expect(compiled).toEqual(runIcarus(src, '-g2005-sv'));
    }
  });

  it('F300: a delay is its value at its own width, up to 64 bits, constant or not', () => {
    // 2^32 + 10 must not wrap to 10; a 64-bit register and a 64-bit parameter
    // alike. A negative delay never comes within the run. Small ones still fire.
    const src = `module top;
  parameter [63:0] BIG = 64'd4294967306;
  parameter integer NEG = -2;
  parameter P = 7;
  reg [63:0] n, m;
  reg [7:0] a, b;
  integer i, j;
  initial begin
    a = 8'd200; b = 8'd100; i = -2; j = 3; n = 64'd4294967306; m = 64'd5;
  end
  initial #(a + b) $display("sum8 %0t", $time);
  initial #P $display("param %0t", $time);
  initial #j $display("integer %0t", $time);
  initial #m $display("reg64 %0t", $time);
  initial #n $display("big reg64 %0t", $time);
  initial #BIG $display("big param %0t", $time);
  initial #i $display("negative integer %0t", $time);
  initial #NEG $display("negative param %0t", $time);
  initial begin
    #2000 $display("end %0t", $time);
    $finish;
  end
endmodule`;
    const want = ['integer 3', 'reg64 5', 'param 7', 'sum8 44', 'end 2000'];
    expect(runOurs(src, false)).toEqual(want);
    expect(runOurs(src, true)).toEqual(want);
    if (hasIcarus()) {
      expect(runIcarus(src, '-g2005-sv')).toEqual(want);
    }
  });
});
