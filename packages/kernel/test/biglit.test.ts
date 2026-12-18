// F113: an unsized decimal of 2^31 or more widens its whole expression,
// as Icarus does — comparisons, division, modulo and shifts see the
// positive 33-bit value, not a wrapped 32-bit sign bit; $display prints
// the full magnitude; an unsized parameter keeps the value's own width
// and sign. The F75 cases (-2147483648 beside signed values) are pinned
// here too, so the two fixes hold together. Expected values verified
// against Icarus 12; with Icarus installed each case is cross-checked.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'comparisons, division and signal compares see the positive value (F113)',
    src: `module t;
  reg signed [31:0] s;
  initial begin
    s = 5;
    #1 $display("%0d %0d %0d", 3000000000 > 5, 3000000000 / 2, s < 3000000000);
    $finish;
  end
endmodule`,
    expect: ['1 1500000000 1'],
  },
  {
    name: 'localparams divide and branch at the full width (F113)',
    src: `module t;
  localparam P = 3000000000 / 2;
  localparam G = (3000000000 > 5) ? 1 : 2;
  initial begin $display("%0d %0d", P, G); $finish; end
endmodule`,
    expect: ['1500000000 1'],
  },
  {
    name: 'a generate condition on a big decimal takes the right branch (F113)',
    src: `module t;
  wire [7:0] y;
  generate if (3000000000 > 5) assign y = 1; else assign y = 2; endgenerate
  initial begin #1 $display("%0d", y); $finish; end
endmodule`,
    expect: ['1'],
  },
  {
    name: '-2147483648 stays signed beside signed values (F75 pins)',
    src: `module t;
  parameter MIN = -2147483648;
  reg signed [31:0] s;
  initial begin
    s = 5;
    #1 $display("%0d %0d %0d", s > -2147483648, MIN < 0, -5 % 3000000000);
    s = -2147483648 / 2; $display("%0d", s);
    s = MIN >>> 4; $display("%0d", s);
    $finish;
  end
endmodule`,
    expect: ['1 1 -5', '-1073741824', '-134217728'],
  },
  {
    name: 'wide constants built from big decimals still match (F75 pins)',
    src: `module t;
  reg [63:0] c;
  initial begin
    c = -8 / 2147483648; $display("%h %h", c[63:32], c[31:0]);
    c = 8'shff | 2147483648; $display("%h %h", c[63:32], c[31:0]);
    $finish;
  end
endmodule`,
    expect: ['00000000 00000000', 'ffffffff ffffffff'],
  },
  {
    name: '$display prints the full magnitude of a big-decimal expression (F113)',
    src: `module t;
  reg signed [31:0] s;
  initial begin
    s = 5;
    #1 $display("%0d %0d %0d", 3000000000 + s, 3000000000 * 5, 3000000000 << 2);
    $display("%0d %0d", 5 - 3000000000, 4294967295 + 5);
    $finish;
  end
endmodule`,
    expect: ['3000000005 15000000000 12000000000', '-2999999995 4294967300'],
  },
  {
    name: "an unsized parameter keeps its value's width and sign (F113)",
    src: `module t;
  localparam P = 3000000000 + 5;
  localparam M = 3000000000 * 5;
  initial begin $display("%0d %0d %0d", P, M, P > 5); $finish; end
endmodule`,
    expect: ['3000000005 15000000000 1'],
  },
  {
    name: 'a 32-bit assignment still truncates, as Icarus does (F113)',
    src: `module t;
  reg signed [31:0] s;
  initial begin
    s = 3000000000 + 5; $display("%0d", s);
    s = 3000000000 * 2; $display("%0d", s);
    $finish;
  end
endmodule`,
    expect: ['-1294967291', '1705032704'],
  },
];

describe('unsized decimals of 2^31 or more (F113)', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect); // interpreter too
      if (hasIcarus()) expect(runIcarus(c.src)).toEqual(c.expect);
    });
  }
});
