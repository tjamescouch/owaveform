// Unpacked arrays as wholes (IEEE 1800-2017 7.6): `b = a`, `b = a[1:2]`,
// `b <= a`, `a == b`, `a != b`, and `sel ? a : b`. Each is expanded into its
// elements when the design is elaborated.
//
// Icarus 13.0 refuses all of these ("the type of the variable 'a' doesn't
// match the context type"), so it cannot be asked directly. The oracle is the
// same program with every array operation written out element by element,
// which Icarus does run: both must print the lines below, which are also
// worked out by hand. Memories are two-state here (docs/SEMANTICS.md), so no
// element is x.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const AS_ARRAYS = `module t;
  int a [3]; int b [3]; int c [4]; int d [2];
  logic [7:0] m [3:0]; logic [7:0] n [3:0]; logic [7:0] h [1:0];
  logic [3:0] p [0:1]; logic [3:0] q [0:1];
  logic clk;
  always @(posedge clk) begin
    p <= q;
    q <= p;
  end
  initial begin
    clk = 0;
    a = '{7, 8, 9}; b = a;
    $display("copy %0d %0d %0d eq %b ne %b", b[0], b[1], b[2], a == b, a != b);
    b[1] = 80;
    $display("changed eq %b ne %b ceq %b", a == b, a != b, a === b);
    c = '{7, 8, 9, 10}; d = c[1:2];
    $display("slice %0d %0d", d[0], d[1]);
    d = c[3:3] == c[3:3] ? c[2:3] : c[0:1];
    m = '{8'h11, 8'h22, 8'h33, 8'h44}; n = m;
    $display("down %h %h %h %h", n[3], n[2], n[1], n[0]);
    h = m[2:1];
    $display("down slice %h %h", h[1], h[0]);
    n[0] = 8'h00;
    $display("mismatch eq %b ne %b", m == n, m != n);
    if (a == a) $display("self equal");
    p = '{4'h1, 4'h2}; q = '{4'h3, 4'h4};
    #1 clk = 1; #1;
    $display("swap %h %h %h %h", p[0], p[1], q[0], q[1]);
    $finish;
  end
endmodule`;

const WRITTEN_OUT = `module t;
  int a [3]; int b [3]; int c [4]; int d [2];
  logic [7:0] m [3:0]; logic [7:0] n [3:0]; logic [7:0] h [1:0];
  logic [3:0] p [0:1]; logic [3:0] q [0:1];
  logic clk;
  always @(posedge clk) begin
    p[0] <= q[0]; p[1] <= q[1];
    q[0] <= p[0]; q[1] <= p[1];
  end
  initial begin
    clk = 0;
    a[0] = 7; a[1] = 8; a[2] = 9; b[0] = a[0]; b[1] = a[1]; b[2] = a[2];
    $display("copy %0d %0d %0d eq %b ne %b", b[0], b[1], b[2],
      (a[0] == b[0]) & (a[1] == b[1]) & (a[2] == b[2]), (a[0] != b[0]) | (a[1] != b[1]) | (a[2] != b[2]));
    b[1] = 80;
    $display("changed eq %b ne %b ceq %b",
      (a[0] == b[0]) & (a[1] == b[1]) & (a[2] == b[2]), (a[0] != b[0]) | (a[1] != b[1]) | (a[2] != b[2]),
      (a[0] === b[0]) & (a[1] === b[1]) & (a[2] === b[2]));
    c[0] = 7; c[1] = 8; c[2] = 9; c[3] = 10; d[0] = c[1]; d[1] = c[2];
    $display("slice %0d %0d", d[0], d[1]);
    d[0] = (c[3] == c[3]) ? c[2] : c[0]; d[1] = (c[3] == c[3]) ? c[3] : c[1];
    m[3] = 8'h11; m[2] = 8'h22; m[1] = 8'h33; m[0] = 8'h44;
    n[3] = m[3]; n[2] = m[2]; n[1] = m[1]; n[0] = m[0];
    $display("down %h %h %h %h", n[3], n[2], n[1], n[0]);
    h[1] = m[2]; h[0] = m[1];
    $display("down slice %h %h", h[1], h[0]);
    n[0] = 8'h00;
    $display("mismatch eq %b ne %b",
      (m[3] == n[3]) & (m[2] == n[2]) & (m[1] == n[1]) & (m[0] == n[0]),
      (m[3] != n[3]) | (m[2] != n[2]) | (m[1] != n[1]) | (m[0] != n[0]));
    if ((a[0] == a[0]) & (a[1] == a[1]) & (a[2] == a[2])) $display("self equal");
    p[0] = 4'h1; p[1] = 4'h2; q[0] = 4'h3; q[1] = 4'h4;
    #1 clk = 1; #1;
    $display("swap %h %h %h %h", p[0], p[1], q[0], q[1]);
    $finish;
  end
endmodule`;

const WANT = [
  'copy 7 8 9 eq 1 ne 0',
  'changed eq 0 ne 1 ceq 0', // b[1] is 80, not 8
  'slice 8 9', // c[1], c[2]
  'down 11 22 33 44', // [3:0]: the first pattern item is word 3
  'down slice 22 33', // m[2], m[1]
  'mismatch eq 0 ne 1', // n[0] is 00, not 44
  'self equal',
  'swap 3 4 1 2', // both non-blocking copies read the old arrays
];

function refusal(body: string): string {
  try {
    elaborate(
      parse(`module t; int a [3]; int b [3]; int c [4]; int d [2]; int s;\n${body}\nendmodule`),
    );
  } catch (e) {
    return (e as Error).message;
  }
  return 'accepted';
}

describe('whole unpacked arrays: copy, slice, compare', () => {
  it('runs the array form, compiled and interpreted', () => {
    expect(runOurs(AS_ARRAYS, false)).toEqual(WANT);
    expect(runOurs(AS_ARRAYS, true)).toEqual(WANT);
  });

  it('prints what the written-out form prints, here and in Icarus', () => {
    expect(runOurs(WRITTEN_OUT, false)).toEqual(WANT);
    if (hasIcarus()) {
      expect(runIcarus(WRITTEN_OUT, '-g2012')).toEqual(WANT);
    }
  });

  it('lets a conditional choose between two arrays or slices', () => {
    const src = `module t; int c [4]; int d [2]; logic s;
  initial begin
    c = '{7, 8, 9, 10};
    s = 1; d = s ? c[2:3] : c[0:1]; $display("%0d %0d", d[0], d[1]);
    s = 0; d = s ? c[2:3] : c[0:1]; $display("%0d %0d", d[0], d[1]);
    $finish;
  end
endmodule`;
    expect(runOurs(src, false)).toEqual(['9 10', '7 8']);
    expect(runOurs(src, true)).toEqual(['9 10', '7 8']);
  });

  it('refuses sizes and slices that do not fit, by name', () => {
    expect(refusal('initial b = c;')).toMatch(
      /unpacked array 'b' has 3 elements, the array assigned to it has 4/,
    );
    expect(refusal('initial d = c[1:3];')).toMatch(
      /'d' has 2 elements, the array assigned to it has 3/,
    );
    expect(refusal('initial d = c[3:4];')).toMatch(
      /slice \[3:4\] is outside unpacked array 'c' \[0:3\]/,
    );
    expect(refusal('initial d = c[2:1];')).toMatch(/runs against the declared direction/);
    expect(refusal('initial s = (a == c);')).toMatch(
      /unpacked arrays of 3 and 4 elements cannot be compared/,
    );
    expect(refusal('initial b = s;')).toMatch(
      /memory writes need a word index: b \(a whole unpacked array takes/,
    );
  });
});
