// `ifdef in the middle of a line, held to Icarus: one program with nested,
// chained and line-spanning conditionals, directives inside strings and
// comments, and a macro inside a taken branch.
import { describe, expect, it } from 'vitest';
import { preprocess } from '@owaveform/grammar';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const PROGRAM = `\`define W 8
\`define SQ(x) ((x) * (x))
module t; \`ifdef W localparam int HAS = 1; \`else localparam int HAS = 0; \`endif
  \`ifndef W localparam int NOT = 1; \`else localparam int NOT = 0; \`endif // trailing \`ifdef NOPE
  localparam int E = \`ifdef NOPE 1 \`elsif W 2 \`else 3 \`endif ;
  localparam int N = \`ifdef W \`ifdef NOPE 10 \`else 20 \`endif \`else 30 \`endif ;
  /* \`ifdef NOPE */ localparam int C = 5; /* \`endif */
  logic [\`ifdef W \`W \`else 4 \`endif -1:0] v;
  initial begin
    $display("%0d %0d %0d %0d %0d %0d", HAS, NOT, E, N, C, $bits(v));
    $display("\`ifdef in a string %0d", \`SQ(3)); \`ifdef NOPE $display("never");
    $display("never either"); \`endif $display("after");
    \`ifdef W $display("open"); \`else
    $display("skipped");
    \`endif
    $finish;
  end
endmodule`;

const WANT = [
  '1 0 2 20 5 8', // W is defined, NOPE is not
  '\`ifdef in a string 9',
  'after',
  'open',
];

describe('conditional directives inside a line', () => {
  it('agrees with Icarus, compiled and interpreted', () => {
    const text = preprocess(PROGRAM).source;
    expect(runOurs(text, false)).toEqual(WANT);
    expect(runOurs(text, true)).toEqual(WANT);
    if (hasIcarus()) {
      expect(runIcarus(PROGRAM, '-g2012')).toEqual(WANT);
    }
  });
});
