// Context-determined widths (IEEE 1364-2005 §5.4/5.5) — the directed cases
// that motivated the repair recorded in SEMANTICS.md (2026-12-16): narrow
// signed operands must widen into their context by sign-extension, narrow
// unsigned contexts must wrap before width-sensitive operators, and the
// signedness of a group is decided by all its operands together.
//
// Every case carries hardcoded expected output (verified against Icarus), so
// the suite is meaningful without Icarus installed; with it installed each
// case is also cross-checked against the oracle live.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'narrow signed operands sign-extend into a wider context',
    src: `module t;
  reg signed [15:0] a, b;
  wire signed [31:0] s = a + b;
  wire signed [31:0] p = a * b;
  initial begin
    a = -200; b = -200;
    #1 $display("SUM %0d", s);
    $display("PROD %0d", p);
    $finish;
  end
endmodule`,
    expect: ['SUM -400', 'PROD 40000'],
  },
  {
    name: 'product widens before an arithmetic right shift',
    src: `module t;
  reg signed [15:0] r;
  reg signed [31:0] acc;
  wire signed [31:0] y = acc + ((r * r) >>> 1);
  initial begin
    r = 251; acc = 0;
    #1 $display("Y %0d", y);
    $finish;
  end
endmodule`,
    expect: ['Y 31500'],
  },
  {
    name: 'one unsigned operand makes the whole context zero-extend',
    src: `module t;
  reg signed [15:0] a;
  reg [15:0] u;
  wire signed [31:0] y = a + u;
  initial begin
    a = -200; u = 0;
    #1 $display("Y %0d", y);
    $finish;
  end
endmodule`,
    expect: ['Y 65336'],
  },
  {
    name: 'a narrow unsigned context wraps before a right shift',
    src: `module t;
  reg [7:0] a, b, c;
  initial begin
    a = 200; b = 200; c = 0;
    #1 c = (a + b) >> 1;
    #1 $display("C %0d", c);
    $finish;
  end
endmodule`,
    expect: ['C 72'],
  },
  {
    name: 'signed division truncates toward zero; remainder keeps the dividend sign',
    src: `module t;
  reg signed [15:0] a, b;
  wire signed [31:0] q = a / b;
  wire signed [31:0] m = a % b;
  initial begin
    a = -7; b = 2;
    #1 $display("Q %0d", q);
    $display("M %0d", m);
    $finish;
  end
endmodule`,
    expect: ['Q -3', 'M -1'],
  },
  {
    name: 'a signed memory element extends by its context, not unconditionally',
    src: `module t;
  reg signed [7:0] mem [0:3];
  reg [31:0] u;
  reg signed [31:0] s;
  wire signed [31:0] zext = mem[0] + u;
  wire signed [31:0] sext = mem[0] + s;
  initial begin
    mem[0] = -1; u = 0; s = 0;
    #1 $display("ZEXT %0d", zext);
    $display("SEXT %0d", sext);
    $finish;
  end
endmodule`,
    expect: ['ZEXT 255', 'SEXT -1'],
  },
  {
    name: 'comparisons size both operands to their common context',
    src: `module t;
  reg signed [15:0] a;
  reg signed [31:0] big;
  reg [15:0] u;
  initial begin
    a = -1; big = 1; u = 1;
    #1 $display("SLT %0d", a < big);
    $display("ULT %0d", a < u);
    $finish;
  end
endmodule`,
    expect: ['SLT 1', 'ULT 0'],
  },
  {
    name: 'case subject and items share one context',
    src: `module t;
  reg signed [7:0] st;
  reg [7:0] y;
  always @(*) begin
    case (st)
      16'shFFFF: y = 1;
      default: y = 0;
    endcase
  end
  initial begin
    st = -1; y = 0;
    #1 $display("Y %0d", y);
    $finish;
  end
endmodule`,
    expect: ['Y 1'],
  },
  {
    name: 'conditional branches extend into the assignment context',
    src: `module t;
  reg c;
  reg signed [15:0] a;
  wire signed [31:0] y = c ? a : 32'sd5;
  initial begin
    c = 1; a = -2;
    #1 $display("Y %0d", y);
    $finish;
  end
endmodule`,
    expect: ['Y -2'],
  },
  {
    name: 'a left shift keeps carry bits when the context is wider',
    src: `module t;
  reg [7:0] a;
  wire [31:0] y = a << 4;
  initial begin
    a = 255;
    #1 $display("Y %0d", y);
    $finish;
  end
endmodule`,
    expect: ['Y 4080'],
  },
];

describe('context-determined widths', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      // the compiled evaluators must agree with the interpreted reference
      expect(runOurs(c.src, true)).toEqual(c.expect);
    });
  }
});

describe.skipIf(!hasIcarus())('context-determined widths match Icarus', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runIcarus(c.src)).toEqual(c.expect);
    });
  }
});

describe('memory words', () => {
  it('a 48-bit word keeps all 48 bits (refused until D22)', () => {
    const src = `
module t;
  reg [47:0] code [0:1];
  initial begin code[1] = 48'h100200000000; #1 $display("%h %h", code[1], code[1] >> 32); $finish; end
endmodule`;
    expect(runOurs(src)).toEqual(['100200000000 000000001002']);
  });

  it('32-bit memory words stay supported', () => {
    const src = `
module t;
  reg [31:0] m [0:1];
  initial begin m[0] = 32'hdeadbeef; #1 $display("%h", m[0]); $finish; end
endmodule`;
    expect(runOurs(src)).toEqual(['deadbeef']);
  });
});
