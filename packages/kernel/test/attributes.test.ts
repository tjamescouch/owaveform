// Attribute instances, `(* keep *)`, are notes for other tools (IEEE 1364-2005
// 3.8, 1800-2017 5.12). They are read as white space, so a design carrying them
// simulates exactly as it does without them, and `@(*)` is still `@(*)`.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const WITH = `(* top *) module t;
  (* keep = "true", mark_debug *) reg [3:0] a;
  (* ram_style = "bl*)ock" *) reg [7:0] m [0:3];
  reg [3:0] y;
  (* some_note *)
  always @(*) y = a + 1;
  always @( * )
    (* full_case, parallel_case *) case (a)
      4'd1: m[0] = 8'd7;
      4'd2: m[0] = 8'd9;
    endcase
  function [3:0] twice(input [3:0] v);
    twice = v * 2;
  endfunction
  initial begin
    a = 1;
    #1 (* note *) $display("%0d %0d %0d", y, m[0], a * (y));
    a = 2;
    #1 $display("%0d %0d %0d", y, m[0], twice(a));
    $finish;
  end
endmodule`;
// the same design with every attribute taken out
const WITHOUT = WITH.replace(/\(\*\s*[a-z](?:"[^"]*"|(?!\*\)).)*\*\)/gs, ' ');
const EXPECT = ['2 7 2', '3 9 4'];

describe('attribute instances', () => {
  it('are ignored: the design runs as it does without them', () => {
    expect(WITHOUT).not.toMatch(/keep|full_case|pure/);
    expect(WITHOUT).toMatch(/always @\(\*\)/);
    expect(runOurs(WITHOUT)).toEqual(EXPECT);
    expect(runOurs(WITH)).toEqual(EXPECT);
    expect(runOurs(WITH, true)).toEqual(EXPECT);
  });

  it('leave the syntax tree as it is without them, locations aside', () => {
    const strip = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(v, (k, x) => (k === 'loc' ? undefined : x)));
    expect(strip(parse(WITH))).toEqual(strip(parse(WITHOUT)));
  });

  it('are accepted before a function and after an operator, where Icarus 13.0 gives up', () => {
    const src = WITH.replace('  function [3:0] twice', '  (* pure *) function [3:0] twice').replace(
      'twice = v * 2;',
      'twice = v * (* a note on the operator *) 2;',
    );
    expect(src).toMatch(/pure/);
    expect(src).toMatch(/a note on the operator/);
    expect(runOurs(src)).toEqual(EXPECT);
  });

  it('must open with a name: (*) is a sensitivity list, not an attribute', () => {
    expect(
      runOurs(
        'module t; reg a, y; always @(*) y = a; initial begin a = 1; #1 $display("%b", y); $finish; end endmodule',
      ),
    ).toEqual(['1']);
    expect(() => parse('module t; (* *) reg a; endmodule')).toThrow();
    expect(() => parse('module t; (* keep reg a; endmodule')).toThrow();
  });
});

describe.skipIf(!hasIcarus())('attribute instances match Icarus', () => {
  it('prints the same with and without them', () => {
    expect(runIcarus(WITH)).toEqual(EXPECT);
    expect(runIcarus(WITHOUT)).toEqual(EXPECT);
  });
});
