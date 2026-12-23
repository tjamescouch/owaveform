// Vectors whose lowest index is not 0 (F154): [8:1], [5:-2], [63:32]. Every
// select, read and written, constant and dynamic, through ports, functions
// and parameters, lands on the bit the declaration names. Elaboration
// rebases the index, so each form is checked here in both evaluators and
// against Icarus; the diffuzz wide mode declares such ranges at random.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const oracle = hasIcarus();
function agree(src: string, want: string[]): void {
  expect(runOurs(src)).toEqual(want);
  expect(runOurs(src, true)).toEqual(want);
  if (oracle) expect(runIcarus(src, '-g2012')).toEqual(want);
}

const SRC = String.raw`
module c(input [4:1] a, input signed [5:-2] n, output [8:1] y, output reg [4:1] z, output o);
  assign y = {a, n[3:0]}; assign o = a[4]; always @(*) begin z = 0; z[4:3] = a[2:1]; z[1] = n[-2]; end
endmodule
module old(p, q); input [8:1] p; output [8:1] q; reg [8:1] q; always @(*) begin q = 0; q[8] = p[1]; q[7:5] = p[4:2]; end endmodule
module tb;
  localparam LO = 5; localparam [12:LO] PP = 8'hA5; localparam [3:0] PN = PP[12:9]; localparam P1 = PP[5]; localparam [2:0] PI = PP[7:5];
  reg [8:1] x; reg signed [5:-2] n; reg [40:1] w; reg [3:0] i, j; reg signed [3:0] s, t; integer k; reg [8:1] m [1:2]; reg [63:32] hi;
  wire [8:1] y; wire [4:1] z; wire o; wire [8:1] q; wire [16:9] parts;
  c u(.a(x[8:5]), .n(n), .y(y), .z(z), .o(o)); old v(x, q);
  c u2(.a(x[4:1]), .n(n), .y(parts), .z(), .o());
  function [8:1] f; input [8:1] a; input [4:1] b; begin f = 0; f[8:5] = a[4:1]; f[b] = a[b]; f[2 +: 2] = a[8 -: 2]; if (a[8]) f[1] = a[1]; end endfunction
  function [40:1] g; input [40:1] a; begin g = 0; g[40:33] = a[8:1]; g[a[4:1]] = a[40]; end endfunction
  function [7:0] oor; input [7:0] a; input [3:0] d; begin a[31] = 1; a[a] = 1; a[9:6] = 4'hf; oor = a; end endfunction
  reg [3:0] nq [8:1];
  initial begin
    x = 8'b1011_0010; n = 8'b0110_1101; w = 40'hab12345678; i = 15; j = 3; s = -2; t = 7; hi = 32'hdeadbeef; m[1] = 8'h5a;
    #1 $display("%b %b %b %b %b %b %b", x[8:1], x[8], x[1], x[4:1], x[0], x[9], x[9:7]);
    $display("%b %b %b", x[0 +: 3], x[9 -: 3], x[2 -: 4]);
    $display("%b %b %b %b", n[-2], n[5:3], n[s], n[0 -: 4]);
    $display("%h %h %b %h", w[40:33], w[8:1], w[40], w[36:29]);
    $display("%b %b %b", x[i+j], x[j], x[i+j -: 2]);
    $display("%b %b %b", n[t+s], n[s+s], n[s-1 +: 4]);
    $display("%h %h %h %h", hi[63:56], hi[39:32], hi[32 +: 4], hi[63 -: 4]);
    $display("%h %h %b %b %b %b", y, parts, z, o, q, x[m[1] % 8 + 1]);
    $display("%h %h %h %0d %h", f(8'hb7, 4'd6), g(40'h8000000a5), PN, P1, PI);
    x[8] = 0; x[1] <= 1; x[0] = 1; x[9:8] = 2'b01; #1 $display("%b", x);
    x[i+j] = 1; x[i+j +: 2] <= 2'b01; x[0 +: 3] = 3'b110; #1 $display("%b", x);
    n[s] = 0; n[t+s] = 1; n[-1:-2] <= 2'b10; #1 $display("%b", n);
    for (k = 1; k <= 8; k = k + 1) x[k] = k[0]; #1 $display("%b %b", x, q);
    w[40:33] <= 8'h5c; w[k -: 4] = 4'h0; #1 $display("%h", w);
    $display("%h", oor(8'h05, 4'd1)); $finish;
  end
endmodule
`;

const WANT = [
  '10110010 1 0 0010 x x x10',
  '10x x10 10xx',
  '1 011 1 101x',
  'ab 78 1 b1',
  '1 0 10',
  '0 x 101x',
  'de ef f d',
  'bb 2b 1101 1 00010000 0',
  '75 a500000000 a 1 5',
  '10110011',
  '10110011',
  '11101110',
  '01010101 10100000',
  '5c12345618',
  'e5',
];

describe('vectors with a lowest index other than 0 (F154)', () => {
  it('selects through every construct', () => agree(SRC, WANT));

  it('an index keeps its own width when the offset is subtracted', () => {
    agree(
      `module tb; reg [7:0] v; reg [8:1] u; reg [3:0] i, j; reg signed [3:0] s; reg [3:0] m [1:2][1:2];
      initial begin v = 8'b01000110; u = 8'b01000110; i = 12; j = 7; s = 7; m[1][2] = 9;
        $display("%b %b", v[i + j -: 3], u[i + j -: 2]);
        $display("%b %b", u[s + s], u[s + s + 4'sd4]);
        $display("%d", m[i + 4'd5][j + 4'd11]);
        $finish; end endmodule`,
      ['011 11', 'x 1', ' 9'],
    );
  });

  it('the range shows in Signal.lsb, and redeclaring it differently is refused', () => {
    const tb = (d: string): string =>
      `module m(q); output [8:1] q; ${d} endmodule module tb; wire [7:0] w; m u(.q(w)); initial $finish; endmodule`;
    expect(runOurs(tb('reg [8:1] q;'))).toEqual([]);
    expect(runOurs(tb('reg q;'))).toEqual([]);
    expect(() => runOurs(tb('reg [7:0] q;'))).toThrow(
      /declared with lowest index 1 and again with 0/,
    );
    const d = elaborate(parse(tb('')));
    expect(d.signals.get('u.q')!.lsb).toBe(1);
    expect(d.signals.get('w')!.lsb).toBeUndefined();
  });

  it('bit-select and part-select on 1D and 2D memory words (read and write)', () => {
    agree(
      `module tb;
        reg [7:0] m [0:3];
        reg [8:1] m1 [1:2];
        reg [63:0] wide [0:3];
        reg [7:0] m2 [0:1][0:1];
        reg [1:0] blk;
        reg [15:0] out16;
        initial begin
          m[1] = 8'hA5;
          m1[1] = 8'b1011_0010;
          wide[2] = 64'h1122_3344_5566_7788;
          m2[1][0] = 8'h5C;
          blk = 2'd1;
          $display("%h %b %h %h", m[1][3:0], m[1][7], m1[1][8:5], m2[1][0][7:4]);
          $display("%h", wide[2][16*blk +: 16]);
          m[1][0] = 1'b0;
          m[1][7:4] <= 4'h3;
          m1[1][8:5] <= 4'hC;
          wide[2][16*blk +: 16] <= 16'hCAFE;
          m2[1][0][3:0] <= 4'h9;
          #1 $display("%h %b %h %h", m[1], m1[1], wide[2], m2[1][0]);
          blk = 2'bxx;
          wide[2][16*blk +: 16] <= 16'h0000;
          #1 $display("%h", wide[2]);
          $finish;
        end
      endmodule`,
      ['5 1 b 5', '5566', '34 11000010 11223344cafe7788 59', '11223344cafe7788'],
    );
  });

  it('what is not supported is refused by name', () => {
    const run = (decl: string, stmt: string) => () =>
      runOurs(`module tb; ${decl} reg [7:0] r; initial begin ${stmt} $finish; end endmodule`);
    expect(run('reg [7:0] m [0:3];', "{r, m[1][0]} = 9'd0;")).toThrow(/part of a memory word.*m/);
    expect(run('reg [7:0] v;', 'r = v[7:4][1];')).toThrow(/too many selects on v/);
    expect(run('reg [7:0] v;', 'v[7:4][1] = 1;')).toThrow(/too many selects on v/);
    expect(run('reg [8:1] v;', 'r = v[1:4];')).toThrow(/reversed/);
    expect(run('localparam [0:7] P = 1; localparam Q = P[0];', 'r = Q;')).toThrow(
      /ascending range: P/,
    );
  });
});
