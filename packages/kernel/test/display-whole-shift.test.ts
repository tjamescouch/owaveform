import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

/*
 * A shift by at least the width of the whole expression. Icarus 13.0
 * (PEBShift::elaborate_expr_leaf) elaborates it as a constant 0 whatever is
 * shifted, except an arithmetic right shift of a signed value. If that leaves
 * a `$display` argument constant, in a lossless context and above 32 bits,
 * the constant is trimmed to the bits it needs: `(('sh8000_0000 - u5) >> 33)`
 * prints as one bit, not 33. The nightly fuzzer's seed 2071002687 is the
 * first case.
 *
 * Each expected string is what Icarus 13.0 prints, with u5 = 3, r40 = 5,
 * r0 = 1, s8 = -3. The cases that must not fold are here too: a count one
 * short, an arithmetic shift of a signed value, a comparison's operand.
 */
const CASES: [string, string, string][] = [
  ['%b', "(('sh8000_0000 - u5) >> 33)", '0'],
  ['%b', "(('h8000_0000 - u5) >> 33)", '0'],
  ['%b', "(('sh7fff_ffff - u5) >> 33)", '0'],
  ['%b', '((r0 <<< 34) - 2147483648)', '10000000000000000000000000000000'],
  ['%b', '((2147483648 - u5) >> 33)', '0000000000000000000000000000000000'],
  ['%b', "(('sh8000_0000 - u5) >> 32)", '000000000000000000000000000000001'],
  ['%b', "(('sh8000_0000 + s8) >>> 33)", '111111111111111111111111111111111'],
  ['%b', "(('sh8000_0000 - u5) >>> 33)", '0'],
  ['%b', "((('sh8000_0000 - u5) >> 33) + 5000000000)", '00100101010000001011111001000000011'],
  ['%b', "(u5 ? (('sh8000_0000 - u5) >> 33) : 0)", '000000000000000000000000000000000'],
  ['%b', "((('sh8000_0000 - u5) >> 33) < u5)", '1'],
  [
    '%b',
    "(('sh8000_0000 - u5) << 33)",
    '101111111111111111111111111111101000000000000000000000000000000000',
  ],
  [
    '%b',
    "(('sh8000_0000 - u5) << 40)",
    '1011111111111111111111111111111010000000000000000000000000000000000000000',
  ],
  ['%b', '((u5 << 40) + 5000000000)', '0100101010000001011111001000000000'],
  ['%b', '((u5 << 40) + r40)', '0000000000000000000000000000000000000101'],
  ['%d', "(('sh8000_0000 - u5) >> 33)", '0'],
  ['%b', "(-(('sh8000_0000 - u5) >> 33))", '0'],
  [
    '%b',
    "((('sh8000_0000 - u5) >> 33) * 5000000000)",
    '1001010100000010111110001111111111011010101111110100000111000000000',
  ],
];

const SRC = `module top;
  reg [4:0] u5; reg [39:0] r40; reg signed [0:0] r0; reg signed [7:0] s8;
  initial begin
    u5 = 3; r40 = 5; r0 = 1; s8 = -3; #1;
${CASES.map(([f, e]) => `    $display("${f}", ${e});`).join('\n')}
    $finish;
  end
endmodule`;

describe('display: a shift by the whole width is a constant', () => {
  it('prints every case as Icarus 13.0 does, compiled and interpreted', () => {
    const want = CASES.map(([, , text]) => text);
    expect(runOurs(SRC, false)).toEqual(want);
    expect(runOurs(SRC, true)).toEqual(want);
  });

  it.runIf(hasIcarus())('agrees with the installed Icarus', () => {
    expect(runIcarus(SRC)).toEqual(CASES.map(([, , text]) => text));
  });
});
