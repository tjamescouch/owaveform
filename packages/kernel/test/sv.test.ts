// SystemVerilog stage 1: logic/bit/int declarations, always_ff /
// always_comb / always_latch, and the unbased fill literals '0 '1 'x 'z
// (self-width 1, replicated across their context, LRM 5.7.1 — so
// `s == '1` compares against s's width, not 32 ones). Expected values
// verified against Icarus (-g2005-sv); with Icarus installed each case
// is cross-checked live.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'logic + always_ff + always_comb: a counter and its decode',
    src: `module t1;
  logic clk = 0;
  logic [7:0] q = 0;
  logic [7:0] n;
  always #5 clk = ~clk;
  always_ff @(posedge clk) q <= n;
  always_comb n = q + 8'd3;
  initial begin
    #42 $display("%0d %0d", q, n);
    $finish;
  end
endmodule`,
    expect: ['12 15'],
  },
  {
    name: "a fill literal takes its context's width: s == '1 is 8 ones here",
    src: `module t2;
  logic [7:0] s;
  initial begin
    s = 8'hFF;
    $display("%0d %0d %0d", s == '1, s == 8'hFF, 16'hFFFF == '1);
    s = '1; $display("%0d", s);
    s = '0; $display("%0d", s);
    s = 8'h0F;
    $display("%0d", s == '1);
    $finish;
  end
endmodule`,
    expect: ['1 1 1', '255', '0', '0'],
  },
  {
    name: "bit and int read 0 before any write; logic reads x; 'x fills",
    src: `module t3;
  bit [3:0] b;
  int i;
  logic [3:0] l;
  initial begin
    $display("%b %0d %b", b, i, l);
    l = 'x; $display("%b", l);
    l = '1; $display("%b", l);
    i = -3; $display("%0d %0d", i, i / 2);
    $finish;
  end
endmodule`,
    expect: ['0000 0 xxxx', 'xxxx', '1111', '-3 -1'],
  },
  {
    // wide signals are read through selects here (docs/SEMANTICS.md)
    name: "'1 paints every bit of a 40-bit target (wide constant path)",
    src: `module t4;
  logic [39:0] w;
  assign w = '1;
  logic [39:0] w0;
  assign w0 = '0;
  initial begin
    #1 $display("%h %h %h %h %b", w[39:32], w[31:0], w0[39:32], w0[31:0], w[39]);
    $finish;
  end
endmodule`,
    expect: ['ff ffffffff 00 00000000 1'],
  },
  {
    name: 'input logic / output logic ports across an instance boundary',
    src: `module add8(input logic [7:0] a, b, output logic [7:0] y);
  always_comb y = a + b;
endmodule
module t5;
  logic [7:0] y;
  add8 u(.a(8'd7), .b(8'd8), .y(y));
  initial begin
    #1 $display("%0d", y);
    $finish;
  end
endmodule`,
    expect: ['15'],
  },
  {
    name: 'always_latch holds its value when the enable drops',
    src: `module t6;
  logic en = 0, d = 0, q;
  always_latch if (en) q = d;
  initial begin
    #1 d = 1; en = 1;
    #1 en = 0;
    #1 d = 0;
    #1 $display("%b %b", q, d);
    $finish;
  end
endmodule`,
    expect: ['1 0'],
  },
];

// Stage 2: typedef, enum (typedef'd and inline; members are module
// constants, counting up from 0 unless valued), user-typed declarations,
// and unique/priority case qualifiers (accepted, simulated as plain
// case -- the violation checks are a stated boundary).
const CASES2: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'typedef of a packed logic vector, used in decls and arithmetic',
    src: `module s1;
  typedef logic [7:0] byte_t;
  byte_t a, b;
  initial begin
    a = 8'd200; b = a + 8'd100;
    $display("%0d %0d", a, b);
    $finish;
  end
endmodule`,
    expect: ['200 44'],
  },
  {
    name: 'typedef enum with a logic base: an FSM whose states are constants',
    src: `module s2;
  typedef enum logic [1:0] {IDLE, RUN = 2, DONE} state_t;
  state_t st;
  logic clk = 0;
  always #5 clk = ~clk;
  always_ff @(posedge clk)
    case (st)
      IDLE: st <= RUN;
      RUN: st <= DONE;
      default: st <= IDLE;
    endcase
  initial begin
    st = IDLE;
    $display("%0d %0d %0d", IDLE, RUN, DONE);
    #12 $display("%0d", st);
    #10 $display("%0d", st);
    #10 $display("%0d", st);
    $finish;
  end
endmodule`,
    expect: ['0 2 3', '2', '3', '0'],
  },
  {
    name: 'an inline enum variable; members count up from a valued one',
    src: `module s3;
  enum { A0, B5 = 5, C6 } e;
  int x;
  initial begin
    e = C6; x = B5;
    $display("%0d %0d %0d %0d %0d", A0, B5, C6, e, x);
    $finish;
  end
endmodule`,
    expect: ['0 5 6 6 5'],
  },
  {
    name: 'unique case and priority case run as plain case',
    src: `module s4;
  logic [1:0] k;
  logic [3:0] u, pr;
  always_comb
    unique case (k)
      2'd0: u = 4'd1;
      2'd1: u = 4'd2;
      default: u = 4'd9;
    endcase
  always_comb
    priority case (k)
      2'd2: pr = 4'd7;
      default: pr = 4'd8;
    endcase
  initial begin
    k = 2'd1; #1 $display("%0d %0d", u, pr);
    k = 2'd2; #1 $display("%0d %0d", u, pr);
    $finish;
  end
endmodule`,
    expect: ['2 8', '9 7'],
  },
  {
    name: 'an enum member drives a parameterized width expression',
    src: `module s5;
  typedef enum { W8 = 8, W16 = 16 } width_t;
  logic [W16-1:0] bus;
  initial begin
    bus = '1;
    $display("%0d %h", W8, bus);
    $finish;
  end
endmodule`,
    expect: ['8 ffff'],
  },
];

// Review fixes F117–F120: comb read-back, 2-state writes, fill literals in
// === and casez, enum member width and sign. Expected values verified
// against Icarus 12 (-g2005-sv).
const CASES3: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'a comb block that reads back its own blocking write settles (F117)',
    src: `module t;
  reg [3:0] a, z;
  always @(*) begin z = 0; z = z | a; end
  initial begin a = 1; #1 a = 5; #1 $display("%0d", z); $finish; end
endmodule`,
    expect: ['5'],
  },
  {
    name: 'a comb bit count over its own result settles (F117)',
    src: `module t;
  reg [3:0] a, z;
  integer i;
  always @(*) begin z = 0; for (i = 0; i < 4; i = i + 1) z = z + a[i]; end
  initial begin a = 0; #1 a = 7; #1 $display("%0d", z); $finish; end
endmodule`,
    expect: ['3'],
  },
  {
    name: 'always_comb accumulating into its own output tracks every change (F117)',
    src: `module t;
  logic [3:0] a, z;
  always_comb begin z = 0; if (a > 2) z = z + a; end
  initial begin
    a = 1; #1 $display("%0d", z);
    a = 5; #1 $display("%0d", z);
    a = 7; #1 $display("%0d", z);
    $finish;
  end
endmodule`,
    expect: ['0', '5', '7'],
  },
  {
    name: 'writing x into int folds to 0, as Icarus does (F118)',
    src: `module t;
  int n;
  integer u;
  initial begin n = u; n = n + 1; $display("%0d", n); $finish; end
endmodule`,
    expect: ['1'],
  },
  {
    name: 'writing x into bit folds to 0, so conditions stay definite (F118)',
    src: `module t;
  bit b;
  logic u;
  initial begin
    b = u;
    if (b == 0) $display("zero %0d", b); else $display("nonzero %0d", b);
    $finish;
  end
endmodule`,
    expect: ['zero 0'],
  },
  {
    name: "'x and '1 widen to the other operand of === and !== (F119)",
    src: `module t;
  logic [7:0] s;
  initial begin
    $display("%0d", s === 'x);
    s = 8'hff;
    $display("%0d %0d", s === '1, s !== '1);
    $finish;
  end
endmodule`,
    expect: ['1', '1 0'],
  },
  {
    name: "a bare 'z item in casez matches any subject (F119)",
    src: `module t;
  logic [7:0] s;
  initial begin
    s = 5;
    casez (s) 'z: $display("first"); default: $display("default"); endcase
    $finish;
  end
endmodule`,
    expect: ['first'],
  },
  {
    name: 'enum members keep a signed base: compare, order and print (F120)',
    src: `module t;
  typedef enum logic signed [2:0] {N = -2, M} e;
  logic signed [7:0] a;
  initial begin
    a = -2;
    $display("%0d %0d %0d %0d", a == N, N < 0, N, M);
    $finish;
  end
endmodule`,
    expect: ['1 1 -2 -1'],
  },
  {
    name: 'a default enum base is int: 32-bit signed members (F120)',
    src: `module t;
  enum {N = -2, M} s;
  initial begin $display("%0d %0d %0d", M < 0, M, N); $finish; end
endmodule`,
    expect: ['1 -1 -2'],
  },
  {
    name: 'an unranged logic base makes 1-bit members (F120)',
    src: `module t;
  enum logic {A, B} s;
  reg [7:0] y;
  initial begin y = {B, B}; $display("%0d", y); $finish; end
endmodule`,
    expect: ['3'],
  },
  {
    name: 'a localparam can use an enum member declared above it (F120)',
    src: `module t;
  typedef enum logic [1:0] {IDLE, RUN, DONE} st;
  localparam LAST = DONE;
  initial begin $display("%0d", LAST); $finish; end
endmodule`,
    expect: ['2'],
  },
];

// F121: the SystemVerilog words are contextual, so plain Verilog designs
// that use them as names still parse. Cross-checked against Icarus -g2001.
const CASES2001: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'priority as a register name (F121)',
    src: `module t;
  reg [1:0] priority;
  initial begin priority = 2; $display("%0d", priority); $finish; end
endmodule`,
    expect: ['2'],
  },
  {
    name: 'bit, enum and int as signal names (F121)',
    src: `module t;
  reg bit;
  wire enum;
  reg [3:0] int;
  assign enum = bit;
  initial begin bit = 1; int = 9; #1 $display("%0d %0d %0d", bit, enum, int); $finish; end
endmodule`,
    expect: ['1 1 9'],
  },
];

describe('SystemVerilog stage 1', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect); // interpreter too
      if (hasIcarus()) expect(runIcarus(c.src, '-g2005-sv')).toEqual(c.expect);
    });
  }

  for (const c of CASES2) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect); // interpreter too
      if (hasIcarus()) expect(runIcarus(c.src, '-g2005-sv')).toEqual(c.expect);
    });
  }

  for (const c of CASES3) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect); // interpreter too
      if (hasIcarus()) expect(runIcarus(c.src, '-g2005-sv')).toEqual(c.expect);
    });
  }

  for (const c of CASES2001) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect); // interpreter too
      if (hasIcarus()) expect(runIcarus(c.src, '-g2001')).toEqual(c.expect);
    });
  }

  it('a case qualifier still parses on a subject named unique (F121)', () => {
    // Icarus itself reserves `unique` in SV mode, so this is ours-only:
    // the contextual reading accepts a superset of both standards.
    const src = `module t;
  reg [1:0] unique;
  initial begin
    unique = 1;
    unique case (unique) 1: $display("one"); default: $display("other"); endcase
    $finish;
  end
endmodule`;
    expect(runOurs(src)).toEqual(['one']);
  });

  it('an unknown type name is an elaboration error that names it', () => {
    const src = `module t;
  foo_t x;
endmodule`;
    expect(() => elaborate(parse(src))).toThrow(/unknown type 'foo_t'/);
  });

  it('always_ff without an edge is refused by name', () => {
    const src = `module t;
  logic a = 0, b;
  always_ff @(a) b = a;
endmodule`;
    expect(() => elaborate(parse(src))).toThrow(/always_ff needs an edge/);
  });
});
