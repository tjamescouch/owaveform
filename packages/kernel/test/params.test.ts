// Parameters carry signedness (review finding F9) and literal nodes are
// cloned per instance so evaluator caches cannot leak between instances
// with different contexts (F10). Hardcoded expectations verified against
// Icarus; with Icarus installed each case is cross-checked live.
import { describe, expect, it } from 'vitest';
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
    name: 'a ranged header parameter is unsigned too (F13)',
    src: `module m(y, i); parameter [7:0] N = 4; input signed [7:0] i; output y;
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
