// Parameters carry signedness (review finding F9) and literal nodes are
// cloned per instance so evaluator caches cannot leak between instances
// with different contexts (F10). Hardcoded expectations verified against
// Icarus; with Icarus installed each case is cross-checked live.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/elaborate.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'a plain decimal parameter is signed in comparisons (F9)',
    src: `module t;
  parameter N = 4;
  reg signed [7:0] i;
  initial begin
    i = -1;
    #1 $display("LT %0d", i < N);
    $finish;
  end
endmodule`,
    expect: ['LT 1'],
  },
  {
    name: 'a parameter keeps arithmetic signed (F9)',
    src: `module t;
  parameter N = 4;
  reg signed [7:0] i;
  wire signed [31:0] y = i + N;
  initial begin
    i = -1;
    #1 $display("SUM %0d", y);
    $finish;
  end
endmodule`,
    expect: ['SUM 3'],
  },
  {
    name: 'localparam arithmetic on a negative parameter is signed (F9)',
    src: `module t;
  parameter A = -7;
  localparam B = A / 2;
  wire signed [31:0] y = B;
  initial begin
    #1 $display("B %0d", y);
    $finish;
  end
endmodule`,
    expect: ['B -3'],
  },
  {
    name: 'two instances with different widths do not share literal caches (F10)',
    src: `module m(y);
  parameter W = 4;
  output [W-1:0] y;
  assign y = 4'shF;
endmodule
module t;
  wire [3:0] a;
  wire [15:0] b;
  m #(.W(4)) u0(.y(a));
  m #(.W(16)) u1(.y(b));
  initial begin
    #1 $display("A %0d B %0d", a, b);
    $finish;
  end
endmodule`,
    expect: ['A 15 B 65535'],
  },
];

const MORE: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'a ranged parameter is unsigned (F13)',
    src: `module t;
  parameter [7:0] N = 4;
  localparam [31:0] SEED = -1;
  reg signed [7:0] i;
  initial begin
    i = -1;
    #1 $display("LT %0d MOD %0d", i < N, SEED % 10);
    $finish;
  end
endmodule`,
    expect: ['LT 0 MOD 5'],
  },
  {
    name: 'a ranged header parameter is unsigned too (F13/F24)',
    src: `module m #(parameter [7:0] N = 4)(y, i); input signed [7:0] i; output y;
  assign y = i < N;
endmodule
module t;
  reg signed [7:0] i;
  wire y;
  m u(.y(y), .i(i));
  initial begin
    i = -1;
    #1 $display("LT %0d", y);
    $finish;
  end
endmodule`,
    expect: ['LT 0'],
  },
  {
    name: 'an override brings its own signedness (F14)',
    src: `module m(y, i); parameter N = 4; input signed [7:0] i; output y;
  assign y = i < N;
endmodule
module m2(y, i); parameter N = 8'd4; input signed [7:0] i; output y;
  assign y = i < N;
endmodule
module t;
  reg signed [7:0] i;
  wire yu, ys;
  m  #(.N(8'd4)) u0(.y(yu), .i(i));   // unsigned override wins
  m2 #(.N(4))    u1(.y(ys), .i(i));   // signed override wins
  initial begin
    i = -1;
    #1 $display("U %0d S %0d", yu, ys);
    $finish;
  end
endmodule`,
    expect: ['U 0 S 1'],
  },
  {
    name: 'generate sees signed parameters and counts a genvar down (F15)',
    src: `module t;
  parameter A = -1;
  parameter B = -6;
  wire [B/-2:0] w;
  reg [7:0] n;
  wire [3:0] hits;                   // one bit per genvar iteration
  genvar k;
  generate
    if (A < 0) initial n = 8'd1;
    else       initial n = 8'd2;
    for (k = 3; k >= 0; k = k - 1) begin : cnt
      assign hits[k] = 1'b1;
    end
  endgenerate
  assign w = -1;
  initial begin
    #1 $display("N %0d W %0d H %0d", n, w, hits);
    $finish;
  end
endmodule`,
    expect: ['N 1 W 15 H 15'],
  },
  {
    name: 'override arithmetic on narrow ranged parameters keeps its high bits (F18)',
    src: `module c(o); parameter N = 4; output [31:0] o; assign o = N; endmodule
module m #(parameter [7:0] A = 200, parameter [7:0] B = 100)(o);
  output [31:0] o;
  c #(.N(A + B)) u(.o(o));
endmodule
module t;
  wire [31:0] o;
  m u(.o(o));
  initial begin
    #1 $display("SUM %0d", o);
    $finish;
  end
endmodule`,
    expect: ['SUM 300'],
  },
  {
    name: 'an overridden product sizes a range at full width (F18)',
    src: `module c(y); parameter W = 4; output [31:0] y;
  wire [W-1:0] v = ~0;
  assign y = v;
endmodule
module m #(parameter [3:0] A = 4, parameter [3:0] B = 5)(y);
  output [31:0] y;
  c #(.W(A * B)) u(.y(y));
endmodule
module t;
  wire [31:0] y;
  m u(.y(y));
  initial begin
    #1 $display("WIDE %0d", y);
    $finish;
  end
endmodule`,
    expect: ['WIDE 1048575'],
  },
  {
    name: 'a shared header range covers every entry in the list (F19)',
    src: `module m #(parameter [7:0] A = 1, B = 300)(y, i, b);
  input signed [7:0] i; output y; output [31:0] b;
  assign y = i < B;
  assign b = B;
endmodule
module t;
  reg signed [7:0] i;
  wire y;
  wire [31:0] b;
  m u(.y(y), .i(i), .b(b));
  initial begin
    i = -1;
    #1 $display("LT %0d B %0d", y, b);
    $finish;
  end
endmodule`,
    expect: ['LT 0 B 44'],
  },
  {
    name: 'a narrow signed constant keeps its sign as a parameter value (F20)',
    src: `module t;
  parameter N = -8'sd1;
  parameter [7:0] R = -4'sd3;
  wire [31:0] r = R;
  reg g;
  generate if (N < 0) initial g = 1; else initial g = 0; endgenerate
  initial begin
    #1 $display("NEG %0d R %0d", g, r);
    $finish;
  end
endmodule`,
    expect: ['NEG 1 R 253'],
  },
  {
    name: 'a parameter range width reaches constant expressions (F21)',
    src: `module t;
  parameter [7:0] N = 5;
  parameter [3:0] F = 15;
  localparam [15:0] M = {N, N};
  reg g;
  generate if (&F) initial g = 1; else initial g = 0; endgenerate
  initial begin
    #1 $display("CAT %0d AND %0d", M, g);
    $finish;
  end
endmodule`,
    expect: ['CAT 1285 AND 1'],
  },
  {
    name: 'an ascending parameter range is a width, not an error (F22)',
    src: `module t;
  parameter [0:7] N = 4;
  wire [31:0] y = N;
  initial begin
    #1 $display("ASC %0d", y);
    $finish;
  end
endmodule`,
    expect: ['ASC 4'],
  },
  {
    name: 'sized constants with ~, unary - and shifts size like Icarus (F35)',
    src: `module t;
  localparam MASK = ~8'h0F;
  localparam K = -8'd1;
  localparam W = 4'd15 << 1;
  reg [7:0] x;
  initial begin
    x = 8'hF0;
    #1 $display("EQ %0d K %0d W %0d", x == MASK, K, W);
    $finish;
  end
endmodule`,
    expect: ['EQ 1 K 255 W 14'],
  },
  {
    name: 'an override with ~ on a sized constant sizes the same way (F35)',
    src: `module c(o); parameter M = 0; output [31:0] o; assign o = M; endmodule
module t;
  wire [31:0] o;
  c #(.M(~8'h0F)) u(.o(o));
  initial begin
    #1 $display("OV %0d", o);
    $finish;
  end
endmodule`,
    expect: ['OV 240'],
  },
  {
    name: 'reduction nand, nor and xnor are one bit wide (F29)',
    src: `module t;
  reg [3:0] a, b;
  wire [7:0] w = ~|a;
  integer i;
  reg g;
  initial begin
    a = 0; b = 15;
    #1 i = ~^a;
    if ((~&b) == 0) g = 1; else g = 0;
    #1 $display("NOR %0d G %0d XNOR %0d", w, g, i);
    $finish;
  end
endmodule`,
    expect: ['NOR 1 G 1 XNOR 1'],
  },
  {
    name: 'a reduction in a parameter value stays one bit (F29)',
    src: `module t;
  localparam [7:0] X = ~&4'd5;
  wire [31:0] y = X;
  initial begin
    #1 $display("X %0d", y);
    $finish;
  end
endmodule`,
    expect: ['X 1'],
  },
  {
    name: 'a generate loop of exactly 1024 iterations is legal (F36)',
    src: `module t;
  genvar k;
  wire [1023:0] w;
  generate for (k = 0; k < 1024; k = k + 1) begin : g
    assign w[k] = 1;
  end endgenerate
  initial begin
    #1 $display("TOP %0d", w[1023]);
    $finish;
  end
endmodule`,
    expect: ['TOP 1'],
  },
  {
    name: 'a ranged parameter widens ~, unary - and shifts to its range (F37)',
    src: `module t;
  parameter [7:0] A = 200;
  localparam [11:0] M = A << 3;
  localparam [15:0] INV = ~A;
  localparam [11:0] K = -8'd1;
  initial begin
    #1 $display("M %0d INV %0d K %0d", M, INV, K);
    $finish;
  end
endmodule`,
    expect: ['M 1600 INV 65335 K 4095'],
  },
  {
    name: 'an override of a ranged parameter widens the same way (F37)',
    src: `module c;
  parameter [11:0] M = 0;
  parameter [15:0] INV = 0;
  initial begin
    #1 $display("M %0d INV %0d", M, INV);
    $finish;
  end
endmodule
module t;
  parameter [7:0] A = 200;
  c #(.M(A << 3), .INV(~A)) u();
endmodule`,
    expect: ['M 1600 INV 65335'],
  },
  {
    name: 'a sum keeps its carry below ?:, bitwise ops, / and % (F38)',
    src: `module t;
  parameter [7:0] A = 200;
  parameter [7:0] B = 100;
  localparam C = A ? A+B : B;
  localparam D = (A+B) | A;
  localparam E = (4'd15+4'd1) / 4'd2;
  localparam F = (A+B) >> 1;
  initial begin
    #1 $display("C %0d D %0d E %0d F %0d", C, D, E, F);
    $finish;
  end
endmodule`,
    expect: ['C 300 D 492 E 8 F 22'],
  },
  {
    name: 'a ranged parameter drops its carry before / and % (F42)',
    src: `module t;
  parameter [7:0] A = 200;
  parameter [7:0] B = 100;
  localparam [7:0] P = (A + B) / 8'd2;
  localparam [3:0] Q = (4'd15 + 4'd1) / 4'd2;
  initial begin
    #1 $display("P %0d Q %0d", P, Q);
    $finish;
  end
endmodule`,
    expect: ['P 22 Q 0'],
  },
];
CASES.push(...MORE);

describe('parameter signedness and per-instance literals', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect);
    });
  }
});

describe.skipIf(!hasIcarus())('parameter signedness matches Icarus', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runIcarus(c.src)).toEqual(c.expect);
    });
  }
});

describe('generate limits', () => {
  it('a generate for past 1024 iterations refuses loudly (F23)', () => {
    const src = `module t;
  genvar k;
  reg n;
  generate for (k = 0; k < 1500; k = k + 1) begin : g
    if (k == 1400) initial n = 1;
  end endgenerate
endmodule`;
    expect(() => elaborate(parse(src))).toThrow(/1024/);
  });
});
