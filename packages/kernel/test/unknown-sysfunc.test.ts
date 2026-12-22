// An unknown system function is refused by name, whatever the width of its
// arguments. With an argument wider than 32 bits (a string literal is one) the
// wide and narrow evaluators used to hand the call to each other until the
// stack ran out: `fd = $fopen("out.txt")` ended in a RangeError.
import { describe, expect, it } from 'vitest';
import { runOurs } from './icarus.js';

const tb = (stmt: string) =>
  `module tb; integer fd; reg [63:0] w; initial begin w = 64'd1; ${stmt} $finish; end endmodule`;

describe('unknown system functions', () => {
  for (const interpret of [false, true]) {
    const how = interpret ? 'interpreted' : 'compiled';
    it(`refuses $fopen with a string argument by name (${how})`, () => {
      expect(() => runOurs(tb('fd = $fopen("out.txt");'), interpret)).toThrow(
        'unsupported system function: $fopen',
      );
      expect(() => runOurs(tb('fd = $fopen("out.txt", "w");'), interpret)).toThrow(
        'unsupported system function: $fopen',
      );
    });
    it(`refuses an unknown function of a wide vector by name (${how})`, () => {
      expect(() => runOurs(tb('fd = $countones(w);'), interpret)).toThrow(
        'unsupported system function: $countones',
      );
    });
    it(`refuses an unknown function of a narrow value as before (${how})`, () => {
      expect(() => runOurs(tb("fd = $countones(8'd3);"), interpret)).toThrow(
        'unsupported system function: $countones',
      );
    });
    it(`still reads $time into a wide variable (${how})`, () => {
      expect(runOurs(tb('#5 w = $time; $display("%0d", w);'), interpret)).toEqual(['5']);
    });
  }
});
