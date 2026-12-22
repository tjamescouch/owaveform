// `foreach` (IEEE 1800-2017 12.7.3), read as the nest of `for` loops that says
// the same: each index runs from its dimension's left bound to its right
// bound, over unpacked and packed dimensions alike.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const SRC = `module t;
  logic [7:0] a [0:3];
  logic [7:0] d [3:1];
  logic [7:0] m [2][3];
  logic [3:0] v;
  int n, s, c;
  function automatic int total();
    int t;
    t = 0;
    foreach (a[k]) t += a[k];
    return t;
  endfunction
  initial begin
    foreach (a[i]) a[i] = i * 3;
    foreach (d[i]) begin d[i] = i; $display("d %0d", i); end
    n = 0;
    foreach (m[i, j]) begin m[i][j] = i * 10 + j; n++; end
    s = 0;
    foreach (m[, j]) s += j;
    c = 0;
    foreach (v[b]) c += b;
    foreach (a[i]) begin
      if (i == 1) continue;
      if (i == 3) break;
      $display("a %0d %0d", i, a[i]);
    end
    v = 4'b0110;
    foreach (v[b]) if (v[b]) $display("bit %0d", b);
    $display("%0d %0d %0d %0d %0d %0d", total(), n, m[1][2], m[0][1], s, c);
    $finish;
  end
endmodule`;
const EXPECT = ['d 3', 'd 2', 'd 1', 'a 0 0', 'a 2 6', 'bit 2', 'bit 1', '18 6 12 1 3 6'];

describe('foreach', () => {
  it('runs each index from its left bound to its right bound', () => {
    expect(runOurs(SRC)).toEqual(EXPECT);
    expect(runOurs(SRC, true)).toEqual(EXPECT);
  });

  it('indexes a two-dimensional packed array, which Icarus 13.0 will not', () => {
    expect(
      runOurs(`module t; logic [1:0][3:0] pk; initial begin
        foreach (pk[i, j]) pk[i][j] = (i == j);
        $display("%b", pk); $finish; end endmodule`),
    ).toEqual(['00100001']);
  });

  it('is the for loop that says the same', () => {
    const strip = (v: unknown): unknown =>
      JSON.parse(
        // locations aside, and `sels: null`, which a written lvalue carries
        // and a loop header's does not
        JSON.stringify(v, (k, x) => (k === 'loc' || (k === 'sels' && x === null) ? undefined : x)),
      );
    const body = (stmt: string) =>
      `module t; logic [7:0] a [0:3]; initial begin ${stmt} end endmodule`;
    expect(strip(parse(body('foreach (a[i]) a[i] = 0;')))).toEqual(
      strip(
        parse(
          body(`begin int i;
            for (i = $left(a, 1); i >= $low(a, 1) && i <= $high(a, 1); i = i - $increment(a, 1))
              a[i] = 0;
          end`),
        ),
      ),
    );
  });

  it('keeps its loop variable to itself', () => {
    expect(
      runOurs(`module t; logic [7:0] a [0:1]; int i; initial begin
        i = 7; foreach (a[i]) a[i] = i; $display("%0d %0d", i, a[1]); $finish; end endmodule`),
    ).toEqual(['7 1']);
  });

  it('refuses a loop with no variable, one named twice, or one named like the array', () => {
    const body = (stmt: string) =>
      `module t; logic [7:0] m [2][3]; initial begin ${stmt} end endmodule`;
    expect(() => parse(body('foreach (m[,]) ;'))).toThrow('at least one loop variable');
    expect(() => parse(body('foreach (m[i, i]) ;'))).toThrow('names a loop variable twice');
    expect(() => parse(body('foreach (m[m]) ;'))).toThrow("cannot have the array's name");
  });
});

describe.skipIf(!hasIcarus())('foreach matches Icarus', () => {
  it('prints the same', () => {
    expect(runIcarus(SRC, '-g2012')).toEqual(EXPECT);
  });
});
