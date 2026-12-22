// `unique if`, `unique0 if` and `priority if` (IEEE 1800-2017 12.4.2): accepted
// and simulated as a plain `if`, as `unique case` is. The first true branch
// runs; no violation is reported.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const SRC = `module t;
  logic [3:0] a;
  int r, q, p;
  always_comb begin
    unique if (a < 3) r = 1;
    else if (a < 9) r = 2;
    else r = 3;
  end
  always_comb begin
    priority if (a[0]) q = 1;
    else if (a[1]) q = 2;
    else q = 0;
  end
  initial begin
    a = 1; #1 $display("%0d %0d", r, q);
    a = 6; #1 $display("%0d %0d", r, q);
    a = 12; #1 $display("%0d %0d", r, q);
    p = 0;
    unique0 if (a == 12) p = 5;
    unique case (a) 4'd12: p = p + 1; default: p = 0; endcase
    $display("%0d", p);
    $finish;
  end
endmodule`;
const EXPECT = ['1 1', '2 2', '3 0', '6'];

describe('unique if, unique0 if, priority if', () => {
  it('run the first true branch', () => {
    expect(runOurs(SRC)).toEqual(EXPECT);
    expect(runOurs(SRC, true)).toEqual(EXPECT);
  });

  it('are the plain if', () => {
    const strip = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(v, (k, x) => (k === 'loc' ? undefined : x)));
    const body = (stmt: string) => `module t; reg a, b; initial begin ${stmt} end endmodule`;
    const plain = strip(parse(body('if (a) b = 1; else if (b) b = 0; else b = a;')));
    for (const q of ['unique', 'unique0', 'priority']) {
      expect(strip(parse(body(`${q} if (a) b = 1; else if (b) b = 0; else b = a;`)))).toEqual(
        plain,
      );
    }
  });

  it('do not take a qualifier in front of anything else', () => {
    expect(() => parse('module t; reg a; initial unique a = 1; endmodule')).toThrow();
  });
});

// Icarus 13.0 does not read the qualifiers on an `if`, so it is given the same
// program with them taken off.
const PLAIN = SRC.replace(/\b(unique0|unique|priority) if\b/g, 'if');

describe.skipIf(!hasIcarus())('the plain if in Icarus', () => {
  it('prints the same', () => {
    expect(PLAIN).not.toMatch(/(unique0|unique|priority) if/);
    expect(PLAIN).toMatch(/unique case/);
    expect(runOurs(PLAIN)).toEqual(EXPECT);
    expect(runIcarus(PLAIN, '-g2012')).toEqual(EXPECT);
  });
});
