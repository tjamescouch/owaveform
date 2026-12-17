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
