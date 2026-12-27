import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

/*
 * An assignment's right-hand side is wider than its target when an unsized
 * literal or a lossless context widens it. Icarus 13.0 (elab_and_eval) then
 * evaluates it at the target's width, or at the expression's min_width if that
 * is wider, whenever the bits kept cannot depend on the bits dropped: not
 * through a right shift, a division, a remainder or a power. The difference
 * shows with unknown bits. `(n4 << 6) + 1` into 8 bits, with bit 3 of n4
 * unknown, puts the unknown at bit 9: at 8 bits it is gone and the sum is
 * known; at 32 bits it makes the whole sum x.
 *
 * The nightly fuzzer found w1 (seed 2535012149). Each expected string is what
 * Icarus 13.0 prints.
 */
const SRC = `module top;
  localparam signed [15:0] P0 = (100000 ^ 1);
  reg signed [0:0] r0; reg [3:0] n4; reg [7:0] a8, b8; reg [11:0] c12;
  wire signed [32:0] w1 = ((r0 <<< 34) - (P0 + 2147483648));
  wire [7:0] w2 = ((n4 << 6) + 1);
  wire [7:0] w3 = ((n4 << 6) * 3);
  wire [7:0] w4 = (((n4 << 6) + 1) >> 1);
  wire [7:0] w5 = (((n4 << 6) + 1) / 3);
  wire [7:0] w6 = (a8 ? ((n4 << 6) | 1) : b8);
  wire [7:0] w7 = ((n4 << 6) + c12);
  wire [7:0] w8 = (-(n4 << 6) - 1);
  wire [7:0] w9 = ((n4 << 6) + \$signed(1));
  wire [11:0] wa = ((n4 << 6) + 1);
  wire [7:0] wb = ({n4, 6'd0} + 1);
  reg [7:0] q1, q2;
  initial begin
    n4 = 4'bx001; a8 = 1; b8 = 2; c12 = 7;
    #1;
    q1 = ((n4 << 6) + 1);
    q2 <= ((n4 << 7) - 1);
    #1;
    \$display("%b", w1); \$display("%b", w2); \$display("%b", w3); \$display("%b", w4);
    \$display("%b", w5); \$display("%b", w6); \$display("%b", w7); \$display("%b", w8); \$display("%b", w9);
    \$display("%b", wa); \$display("%b", wb); \$display("%b", q1); \$display("%b", q2);
    \$finish;
  end
endmodule`;

const WANT: [string, string][] = [
  [
    'w1: the case the fuzzer found; the unknown bit is shifted past bit 32',
    '110000000000000000111100101011111',
  ],
  ['w2: the unknown bit is shifted past bit 7', '01000001'],
  ['w3: a product', '11000000'],
  ['w4: a right shift keeps the full width', 'xxxxxxxx'],
  ['w5: a division keeps the full width', 'xxxxxxxx'],
  ['w6: both arms of a conditional', '01000001'],
  ['w7: a 12-bit operand keeps 12 bits', 'xxxxxxxx'],
  ['w8: negation', '10111111'],
  ['w9: through $signed', '01000001'],
  ['wa: a 12-bit target keeps bit 9', 'xxxxxxxxxxxx'],
  ['wb: a concatenation keeps its width', 'xxxxxxxx'],
  ['q1: a blocking assignment', '01000001'],
  ['q2: a nonblocking assignment', '01111111'],
];

describe('assignment: the right-hand side is pruned to the target width', () => {
  it('gives what Icarus 13.0 gives, compiled and interpreted', () => {
    const want = WANT.map(([, bits]) => bits);
    expect(runOurs(SRC, false)).toEqual(want);
    expect(runOurs(SRC, true)).toEqual(want);
  });

  it.runIf(hasIcarus())('agrees with the installed Icarus', () => {
    expect(runIcarus(SRC)).toEqual(WANT.map(([, bits]) => bits));
  });
});
