// Review fixes F124–F129: a function the compiler refuses falls back to
// the interpreter instead of stopping simulate(); values derived from
// 2^31+ parameters stay wide (derived localparams, generate conditions,
// signal ranges, overrides, memory reads); conditions, logical ops,
// reductions, case equality, case items, part selects and negated %h
// all see the full width of a 2^31+ decimal; a port may be NAMED bit or
// logic; a clocked process's own blocking write to its clock does not
// re-wake it. Expected values verified against Icarus 12 (-g2001).
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'a function dividing by a 2^31+ decimal simulates (F124)',
    src: `module t;
  function [31:0] f; input [31:0] a; begin f = a / 3000000000; end endfunction
  initial begin $display("%0d", f(32'd4000000000)); $finish; end
endmodule`,
    expect: ['1'],
  },
  {
    name: 'a clocked block clearing and re-raising its own clock runs once (F129)',
    src: `module t;
  reg a; integer n;
  always @(posedge a) begin n = n + 1; a = 0; if (n < 3) a = 1; end
  initial begin n = 0; a = 0; #1 a = 1; #5 $display("n=%0d", n); $finish; end
endmodule`,
    expect: ['n=1'],
  },
  {
    name: 'localparams derived from a 2^31+ parameter stay wide (F125)',
    src: `module t;
  localparam FREQ = 3000000000;
  localparam BAUD = 1000000;
  localparam DIV = FREQ / BAUD;
  localparam Q = FREQ;
  localparam H = FREQ + 5;
  initial begin $display("%0d %0d %0d", DIV, Q, H); $finish; end
endmodule`,
    expect: ['3000 3000000000 3000000005'],
  },
  {
    name: 'a generate condition on a 2^31+ parameter branches right (F125)',
    src: `module t;
  localparam P = 3000000000;
  generate if (P > 5) begin : g
    initial begin $display("big"); $finish; end
  end else begin : h
    initial begin $display("small"); $finish; end
  end endgenerate
endmodule`,
    expect: ['big'],
  },
  {
    name: 'a signal range derived from a 2^31+ parameter is right (F125)',
    src: `module t;
  localparam P = 3000000000;
  reg [P/1000000000:0] r;
  initial begin r = 7; $display("%0d", r); $finish; end
endmodule`,
    expect: ['7'],
  },
  {
    name: 'a 2^31+ override reaches params the child derives from it (F125)',
    src: `module c #(parameter P = 1);
  localparam H = P / 2;
  initial begin $display("%0d %0d", P, H); $finish; end
endmodule
module t; c #(.P(3000000000)) i(); endmodule`,
    expect: ['3000000000 1500000000'],
  },
  {
    name: 'a signed memory word compares wide against a 2^31+ decimal (F125)',
    src: `module t;
  reg signed [31:0] m [0:3];
  initial begin
    m[1] = -1294967296;
    if (m[1] < 3000000000) $display("lt"); else $display("ge");
    $finish;
  end
endmodule`,
    expect: ['lt'],
  },
  {
    name: 'if conditions and && see the full width of 2^31+ decimals (F127)',
    src: `module t;
  initial begin
    if (4294967296) $display("t1"); else $display("f1");
    if (4294967296 && 1) $display("t2"); else $display("f2");
    $finish;
  end
endmodule`,
    expect: ['t1', 't2'],
  },
  {
    name: 'reductions run over all bits of a 2^31+ decimal (F127)',
    src: `module t;
  initial begin $display("%0d %0d %0d", &4294967295, |4294967296, ^4294967296); $finish; end
endmodule`,
    expect: ['0 1 1'],
  },
  {
    name: '=== and case items never alias a 2^31+ decimal to 32 bits (F127)',
    src: `module t;
  reg signed [31:0] n;
  initial begin
    n = -1294967296;
    if (n === 3000000000) $display("eq"); else $display("ne");
    case (n) 3000000000: $display("hit"); default: $display("miss"); endcase
    $finish;
  end
endmodule`,
    expect: ['ne', 'miss'],
  },
  {
    name: 'a part select beside a 2^31+ decimal keeps the wide path (F127)',
    src: `module t;
  reg [31:0] a;
  initial begin a = 32'd100; $display("%0d", (a[7:0] * 3000000000) / 3000000000); $finish; end
endmodule`,
    expect: ['100'],
  },
  {
    name: '%h of a negated 2^31+ decimal wraps at its own width (F127)',
    src: `module t;
  initial begin $display("%h", -3000000000); $finish; end
endmodule`,
    expect: ['14d2fa200'],
  },
  {
    name: 'a port may be named bit, and bit stays a type elsewhere (F128)',
    src: `module m(input bit, output y); assign y = bit; endmodule
module t; reg b; wire y; m i(.bit(b), .y(y));
initial begin b = 1; #1 $display("y=%0d", y); $finish; end endmodule`,
    expect: ['y=1'],
  },
  {
    name: 'an old-style port may be named bit too (F128)',
    src: `module m(bit, y); input bit; output y; assign y = bit; endmodule
module n(bit, a); output bit; input a; assign bit = ~a; endmodule
module t; reg b; wire y, z; m i(.bit(b), .y(y)); n j(.bit(z), .a(b));
initial begin b = 1; #1 $display("%b %b", y, z); $finish; end endmodule`,
    expect: ['1 0'],
  },
  {
    name: 'a generate condition is the truth of its full width (F127)',
    src: `module t;
  localparam P = 4294967296;
  localparam [39:0] R = 40'h100000000;
  genvar g;
  generate
    if (P) begin : a initial $display("P"); end else begin : b initial $display("not P"); end
    if (R) begin : c initial #1 $display("R"); end else begin : d initial #1 $display("not R"); end
    if (!P) begin : e initial #2 $display("!P"); end else begin : f initial #2 $display("not !P"); end
    for (g = 0; (g < 2) ? P : 0; g = g + 1) begin : h initial #3 $display("loop"); end
  endgenerate
  initial #4 $finish;
endmodule`,
    expect: ['P', 'R', 'not !P', 'loop', 'loop'],
  },
  {
    name: '%h of a constant without a size takes the bits its value needs (F127)',
    src: `module t;
  localparam P = 4294967296;
  initial begin
    $display("%h %h %h", -4294967296, -4294967297, -2147483648);
    $display("%h %h %h", 0 - 4294967296, -P, 3000000000 - 5);
    $display("%h %h", ~4294967296, -4294967296 >> 1);
    $finish;
  end
endmodule`,
    expect: [
      '100000000 2ffffffff 80000000',
      '100000000 100000000 0b2d05dfb',
      '2ffffffff 180000000',
    ],
  },
  {
    name: 'a negative value derived from a 2^31+ parameter keeps its sign (F132)',
    src: `module m #(parameter X = 0)(output signed [39:0] y); localparam H = X / 2; assign y = H; endmodule
module t;
  localparam FREQ = 3000000000;
  localparam OFF = 1000000000 - FREQ;
  localparam Y = FREQ - FREQ - 1;
  localparam LO = -(FREQ / 1000000);
  localparam N = -FREQ;
  localparam signed [39:0] S = -FREQ;
  localparam SD = S + 1;
  localparam [39:0] U = 40'hff00000000;
  localparam UD = U + 1;
  integer i; wire signed [39:0] y;
  m #(.X(OFF)) u(.y(y));
  initial begin
    i = -5;
    #1 $display("%0d %0d %0d %0d %0d %0d %0d", OFF, Y, LO, N, SD, UD, y);
    $display("%b %b %b %0d", i > OFF, i < Y, i > LO, OFF / 3);
    $finish;
  end
endmodule`,
    expect: [
      '-2000000000 -1 -3000 -3000000000 -2999999999 1095216660481 -1000000000',
      '1 1 1 -666666666',
    ],
  },
];

describe('review fixes F124–F129', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect); // interpreter too
      if (hasIcarus()) expect(runIcarus(c.src)).toEqual(c.expect);
    });
  }

  it('a port may be named logic (F128; Icarus reserves logic even at -g2001)', () => {
    const src = `module m(input logic, output y); assign y = ~logic; endmodule
module t; reg l; wire y; m i(.logic(l), .y(y));
initial begin l = 0; #1 $display("y=%0d", y); $finish; end endmodule`;
    expect(runOurs(src)).toEqual(['y=1']);
    expect(runOurs(src, true)).toEqual(['y=1']);
  });
});
