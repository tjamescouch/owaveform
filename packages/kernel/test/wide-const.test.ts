// Whole-signal constant assigns to targets wider than 32 bits keep their
// full precision (review finding F47): the parser stores the wide words of
// a sized literal and the kernel evaluates constant expressions for wide
// targets at the target's width. Expected values verified against Icarus;
// with Icarus installed each case is cross-checked live.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'a sized literal of 33-63 bits keeps its declared width (F52)',
    src: `module t;
  reg [63:0] b, c, d;
  initial begin
    b = {24'h5, 40'h0};
    c = {2{33'h1}};
    d = 40'shff00000000;
    #1 $display("B %0h %0h C %0h %0h D %0h %0h", b[63:32], b[31:0], c[63:32], c[31:0], d[63:32], d[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 500 0 C 2 1 D ffffffff 0'],
  },
  {
    name: 'a wider operand keeps its high bits until the final cut (F52)',
    src: `module t;
  reg [39:0] b, c;
  initial begin
    b = 64'hff00000000000000 >> 32;
    c = 64'hff00000000000000 / 64'h100000000;
    #1 $display("B %0h %0h C %0h %0h", b[39:32], b[31:0], c[39:32], c[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 0 ff000000 C 0 ff000000'],
  },
  {
    name: 'conditions and shift counts are self-determined (F52)',
    src: `module t;
  reg [63:0] b, c, d;
  initial begin
    b = (4'd15 + 4'd1) ? 64'd1 : 64'd2;
    c = (~32'hffffffff) ? 64'd1 : 64'd2;
    d = 64'd1 << (4'd15 + 4'd1);
    #1 $display("B %0d C %0d D %0d", b[31:0], c[31:0], d[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 2 C 2 D 1'],
  },
  {
    name: 'an unsized decimal past 2^31 is a positive value (F52)',
    src: `module t;
  reg [63:0] b, c;
  localparam [63:0] P = 4294967295;
  initial begin
    b = 4294967295;
    c = P;
    #1 $display("B %0h %0h C %0h %0h", b[63:32], b[31:0], c[63:32], c[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 0 ffffffff C 0 ffffffff'],
  },
  {
    name: 'a narrow signed literal sign-extends into the wide target (F49)',
    src: `module t;
  reg [63:0] b, c;
  initial begin
    b = 8'shff;
    c = 4'sb1000;
    #1 $display("B %0h %0h C %0h %0h", b[63:32], b[31:0], c[63:32], c[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B ffffffff ffffffff C ffffffff fffffff8'],
  },
  {
    name: 'a carry is cut at the context width before a shift (F49)',
    src: `module t;
  reg [63:0] b;
  initial begin
    b = (64'hffffffffffffffff + 64'd1) >> 1;
    #1 $display("B %0h %0h", b[63:32], b[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 0 0'],
  },
  {
    name: 'a mixed signed/unsigned sum zero-extends the signed operand (F49)',
    src: `module t;
  reg [63:0] b;
  initial begin
    b = 32'shffffffff + 64'h0;
    #1 $display("B %0h %0h", b[63:32], b[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 0 ffffffff'],
  },
  {
    name: 'right shifts are logical on the masked bits (F49)',
    src: `module t;
  reg [63:0] b, c, d;
  initial begin
    b = ~64'h0 >> 4;
    c = -1 >> 1;
    d = (64'd1 - 64'd2) >> 8;
    #1 $display("B %0h %0h C %0h %0h D %0h %0h", b[63:32], b[31:0], c[63:32], c[31:0], d[63:32], d[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B fffffff ffffffff C 7fffffff ffffffff D ffffff ffffffff'],
  },
  {
    name: 'arithmetic >>> follows the expression signedness (F49)',
    src: `module t;
  reg [63:0] b, c;
  initial begin
    b = -64'sd1 >>> 4;
    c = ~64'h0 >>> 4;
    #1 $display("B %0h %0h C %0h %0h", b[63:32], b[31:0], c[63:32], c[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B ffffffff ffffffff C fffffff ffffffff'],
  },
  {
    name: 'nested concatenations and operator elements keep their width (F47)',
    src: `module t;
  reg [63:0] b, c;
  initial begin
    b = {{4'h1, 28'h0}, 32'h5};
    c = {2{{16'h1, 16'h2}}};
    #1 $display("B %0h %0h C %0h %0h", b[63:32], b[31:0], c[63:32], c[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 10000000 5 C 10002 10002'],
  },
  {
    name: 'a wide ranged localparam carries its upper word (F47)',
    src: `module t;
  localparam [63:0] P = 64'h0000000100000002;
  reg [63:0] b;
  initial begin
    b = P;
    #1 $display("B %0h %0h", b[63:32], b[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 1 2'],
  },
  {
    name: '?:, /, %, ^~ and unsized decimals evaluate at full width (F47)',
    src: `module t;
  reg [63:0] b, c, d, e, f;
  initial begin
    b = 1 ? {32'h1, 32'h0} : 64'h2;
    c = 64'h123456789abcdef0 / 64'h10;
    d = 64'h100000007 % 64'h100000000;
    e = 64'hff ^~ 64'h0f;
    f = 5000000000;
    #1 $display("B %0h %0h C %0h %0h D %0h %0h E %0h %0h F %0h %0h",
      b[63:32], b[31:0], c[63:32], c[31:0], d[63:32], d[31:0],
      e[63:32], e[31:0], f[63:32], f[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 1 0 C 1234567 89abcdef D 0 7 E ffffffff ffffff0f F 1 2a05f200'],
  },
  {
    name: 'a 64-bit literal keeps its upper word (F47)',
    src: `module t;
  reg [63:0] b;
  initial begin
    b = 64'h0000000100000002;
    #1 $display("HI %0h LO %0h", b[63:32], b[31:0]);
    $finish;
  end
endmodule`,
    expect: ['HI 1 LO 2'],
  },
  {
    name: 'all-ones patterns fill every word (F47)',
    src: `module t;
  reg [63:0] b, c, d;
  initial begin
    b = -1;
    c = ~64'h0;
    d = {64{1'b1}};
    #1 $display("B %0h C %0h D %0h", b[63:32], c[63:32], d[63:32]);
    $finish;
  end
endmodule`,
    expect: ['B ffffffff C ffffffff D ffffffff'],
  },
  {
    name: 'a concatenation lands both words (F47)',
    src: `module t;
  reg [63:0] b;
  wire [63:0] w = {32'hdead0000, 32'h0000beef};
  initial begin
    b = {32'h1, 32'h2};
    #1 $display("HI %0h LO %0h WH %0h WL %0h", b[63:32], b[31:0], w[63:32], w[31:0]);
    $finish;
  end
endmodule`,
    expect: ['HI 1 LO 2 WH dead0000 WL beef'],
  },
  {
    name: 'nonblocking wide constant assigns too (F47)',
    src: `module t;
  reg clk;
  reg [95:0] b;
  always @(posedge clk) b <= 96'h000000030000000200000001;
  initial begin
    clk = 0;
    #1 clk = 1;
    #1 $display("W2 %0h W1 %0h W0 %0h", b[95:64], b[63:32], b[31:0]);
    $finish;
  end
endmodule`,
    expect: ['W2 3 W1 2 W0 1'],
  },
  {
    name: 'arithmetic on wide literals carries past 32 bits (F47)',
    src: `module t;
  reg [63:0] b;
  initial begin
    b = 64'hffffffff + 64'h1;
    #1 $display("HI %0h LO %0h", b[63:32], b[31:0]);
    $finish;
  end
endmodule`,
    expect: ['HI 1 LO 0'],
  },
  {
    name: 'an unsized decimal of 2^63 or more zero-extends (F66)',
    src: `module t;
  reg [95:0] b;
  reg [63:0] c;
  initial begin
    b = 9223372036854775808;
    c = 9223372036854775808 / 2;
    #1 $display("B %0h %0h %0h C %0h %0h", b[95:64], b[63:32], b[31:0], c[63:32], c[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 0 80000000 0 C 40000000 0'],
  },
  {
    name: 'an unsized decimal past 2^31 stays positive in a condition (F66)',
    src: `module t;
  reg [63:0] b, c;
  initial begin
    b = (3000000000 >>> 32) ? 64'd1 : 64'd2;
    c = (3000000000 / 4000000000) ? 64'd1 : 64'd2;
    #1 $display("B %0d C %0d", b[31:0], c[31:0]);
    $finish;
  end
endmodule`,
    expect: ['B 2 C 2'],
  },
  {
    name: 'an unsized decimal past 2^31 stays SIGNED: negatives beside it survive (F75)',
    src: `module t;
  parameter MIN = -2147483648;
  reg signed [31:0] s;
  reg signed [31:0] d;
  reg [63:0] c;
  initial begin
    s = 5;
    #1 $display("%0d %0d %0d", s > -2147483648, MIN < 0, -5 % 3000000000);
    d = -2147483648 / 2;
    $display("%0d", d);
    d = MIN >>> 4;
    $display("%0h", d);
    c = -8 / 2147483648;
    $display("%0h %0h", c[63:32], c[31:0]);
    c = 8'shff | 2147483648;
    $display("%0h %0h", c[63:32], c[31:0]);
    $finish;
  end
endmodule`,
    expect: ['1 1 -5', '-1073741824', 'f8000000', '0 0', 'ffffffff ffffffff'],
  },
];

describe('wide constant assigns (F47)', () => {
  for (const c of CASES) {
    it(c.name, async () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      if (hasIcarus()) {
        expect(await runIcarus(c.src)).toEqual(c.expect);
      }
    });
  }
});
