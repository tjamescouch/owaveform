// Whole-signal constant assigns to targets wider than 32 bits keep their
// full precision (review finding F47): the parser stores the wide words of
// a sized literal and the kernel evaluates constant expressions for wide
// targets at the target's width. Expected values verified against Icarus;
// with Icarus installed each case is cross-checked live.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string; expect: string[] }[] = [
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
