// $countones, $onehot, $onehot0 and $isunknown (IEEE 1800-2017 20.9), at run
// time and in constants. They are written out in operators at elaboration, so
// the compiled and the interpreted evaluator agree by construction; Icarus is
// the oracle for the values, x and z included.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const SRC = `module t;
  logic [7:0] a;
  logic [63:0] w;
  logic [99:0] big;
  logic signed [3:0] s;
  logic [3:0] u;
  logic one;
  localparam int C = $countones(8'b0010_1100);
  localparam bit H = $onehot(8'h10);
  localparam bit Z = $onehot0(4'b0000);
  localparam bit U = $isunknown(4'b1x00);
  localparam int CX = $countones(4'b1x1z);
  logic [$countones(4'b0111):0] sized;
  function automatic int ones_plus(input logic [7:0] v, input int k);
    return $countones(v) + k;
  endfunction
  wire [3:0] live = $countones(a);
  initial begin
    a = 8'b0010_1100; w = 64'hF000_0000_0000_000F; big = {100{1'b1}};
    s = -1; u = 4'b1x0z; one = 1'b1;
    #1 $display("%0d %0d %0d %0d %0d %0d", $countones(a), $countones(w), $countones(big), $countones(s), $countones(u), $countones(one));
    $display("%b %b %b %b %b", $onehot(a), $onehot(8'h10), $onehot(8'h00), $onehot(u), $onehot(w));
    $display("%b %b %b %b", $onehot0(a), $onehot0(8'h10), $onehot0(8'h00), $onehot0(u));
    $display("%b %b %b %b", $isunknown(a), $isunknown(u), $isunknown(w), $isunknown(4'bzzzz));
    $display("%0d %b %b %b %0d %0d", C, H, Z, U, CX, $bits(sized));
    $display("%0d %0d %0d", $bits($countones(a)), $countones(a) - 5, $countones(a) + $countones(a + 8'd1));
    $display("%0d %0d", ones_plus(8'hff, 2), live);
    a = 8'h01;
    #1 $display("%0d %b", live, $onehot(a) && !$isunknown(a));
    $finish;
  end
endmodule`;
const EXPECT = [
  '3 8 100 4 1 1',
  '0 1 0 1 0',
  '0 1 1 1',
  '0 1 0 1',
  '3 1 1 1 2 4',
  '32 -2 7',
  '10 3',
  '1 1',
];

describe('$countones, $onehot, $onehot0, $isunknown', () => {
  it('count ones, never an x or a z, at any width and in constants', () => {
    expect(runOurs(SRC)).toEqual(EXPECT);
    expect(runOurs(SRC, true)).toEqual(EXPECT);
  });

  it('take one argument', () => {
    const tb = (stmt: string) =>
      `module t; logic [7:0] a; integer r; initial begin ${stmt} $finish; end endmodule`;
    expect(() => runOurs(tb('r = $countones(a, a);'))).toThrow('$countones takes one argument');
    expect(() => runOurs(tb('r = $onehot();'))).toThrow('$onehot takes one argument');
    expect(() => runOurs(tb('r = $isunknown("text");'))).toThrow('$isunknown takes one argument');
  });
});

describe.skipIf(!hasIcarus())('$countones, $onehot, $onehot0, $isunknown match Icarus', () => {
  it('prints the same', () => {
    expect(runIcarus(SRC, '-g2012')).toEqual(EXPECT);
  });
});
