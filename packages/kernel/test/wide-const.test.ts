// Whole-signal constant assigns to targets wider than 32 bits keep their
// full precision (review finding F47): the parser stores the wide words of
// a sized literal and the kernel evaluates constant expressions for wide
// targets at the target's width. Expected values verified against Icarus;
// with Icarus installed each case is cross-checked live.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string; expect: string[] }[] = [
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
