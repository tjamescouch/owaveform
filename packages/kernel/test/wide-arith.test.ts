// Arithmetic past 32 bits (D22), x-propagation through it, and variable
// initializers. Every program here is also run through Icarus when it is
// present; the expected values are written out so the suite still says
// something without it. The broad sweep is the diffuzz wide corpus.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const oracle = hasIcarus();

function check(name: string, decls: string, body: string, want: string[]): void {
  it(name, () => {
    const src = `module tb; ${decls} initial begin ${body} $finish; end endmodule`;
    expect(runOurs(src)).toEqual(want);
    expect(runOurs(src, true)).toEqual(want);
    if (oracle) expect(runIcarus(src, '-g2012')).toEqual(want);
  });
}

describe('arithmetic past 32 bits', () => {
  // the datapath sel2rtl emits: a full product, rounded, shifted, cut
  check(
    'a 24x24 signed fixed-point multiply keeps its 48-bit product',
    `reg signed [23:0] a, b; wire signed [47:0] p = a * b;
     wire signed [47:0] r = p + 48'sd32768; wire signed [23:0] s = r >>> 16;`,
    `a = -5000000; b = 3000000; #1 $display("%0d %0d %0d %h", p, r, s, p);`,
    ['-15000000000000 -14999999967232 5999188 f25b8a541000'],
  );
  check(
    'a narrow target does not narrow the expression',
    `reg [31:0] a, b; wire [7:0] hi = {a, b} >> 40;`,
    `a = 32'hdeadbeef; b = 0; #1 $display("%h", hi);`,
    ['be'],
  );
  check(
    'signed compare, divide and modulus at 64 bits',
    `reg signed [63:0] a, b;`,
    `a = -64'sd5000000000000; b = 64'sd7000000001; $display("%b %0d %0d", a < b, a / b, a % b);`,
    ['1 -714 -1999999286'],
  );
  check(
    'shift counts past 32 and past the width',
    `reg signed [99:0] a;`,
    `a = -(100'sd1 << 80); $display("%h %0d %0d", a >> 64, a >>> 79, a >>> 200);`,
    ['0000000000000000fffff0000 -2 -1'],
  );
});

describe('unknown bits past 32', () => {
  check(
    'a wide signal starts x, and arithmetic on one x bit is all x',
    `reg [47:0] a; wire [47:0] b = a + 1;`,
    `#1 $display("%h", a); a = 5; #1 $display("%0d", b); a[40] = 1'bx;
     #1 $display("%h %h %b", a, b, a == 0);`,
    ['xxxxxxxxxxxx', '6', '0X0000000005 xxxxxxxxxxxx 0'],
  );
  check(
    'selects outside the vector read x and write nothing',
    `reg [47:0] a; reg [7:0] i;`,
    `a = 48'hffffffffffff; i = 50; #1 $display("%b %b %b", a[i], a[i +: 4], a[46 +: 4]);
     i = 2; $display("%b", a[i -: 4]); a[46 +: 4] = 0; a[i -: 4] = 0; $display("%h", a);`,
    ['x xxxx xx11', '111x', '3ffffffffff8'],
  );
});

describe('signed and unknown indices, at any width', () => {
  check(
    'a negative index is outside the vector, not its top bit',
    `reg [7:0] v; reg signed [2:0] i;`,
    `v = 8'hff; i = -1; $display("%b %b", v[i], v[i -: 2]); v[i] = 0; $display("%b", v);`,
    ['x xx', '11111111'],
  );
  check(
    'a write through an unknown index does nothing',
    `reg [7:0] v; reg [2:0] i; reg [7:0] m [0:3];`,
    `v = 8'hff; m[0] = 7; v[i] = 0; v[i +: 2] = 0; m[i] = 1; $display("%b %0d", v, m[0]);`,
    ['11111111 7'],
  );
});

describe('functions and cases past 32 bits', () => {
  check(
    'wide arguments, locals and result',
    `reg [39:0] a;
     function [63:0] sq; input [39:0] v; begin sq = v * v; sq[63:60] = 4'hf; end endfunction`,
    `a = 40'd3000000000; #1 $display("%h", sq(a));`,
    ['fce66c50e2840000'],
  );
  check(
    "a casez pattern with don't-cares above bit 32",
    `reg [47:0] a;`,
    `a = 48'h8000_0000_0001;
     casez (a) 48'h0???????????: $display("low"); 48'h8???????????: $display("high"); endcase`,
    ['high'],
  );
});

describe('variable initializers', () => {
  check(
    'run once: the variable does not track its initializer',
    `reg [7:0] y = 3; reg [7:0] x = y; integer n = -4, k; int q = 9;`,
    `#1 y = 9; k = n; #1 $display("%0d %0d %0d", x, k, q);`,
    ['3 -4 9'],
  );
  check(
    'and before any process, so they are not edges',
    `reg c = 1; integer n = 0; always @(posedge c) n = n + 1;`,
    `#1 $display("%0d", n); c = 0; #1 c = 1; #1 $display("%0d", n);`,
    ['0', '1'],
  );
  it('output reg ports take one; input ports do not', () => {
    const src = (dir: string) => `\`timescale 1ns/1ps
module m(input clk, ${dir} [3:0] q = 7); always @(posedge clk) q <= q + 1; endmodule
module tb; reg c = 0; wire [3:0] q; m u(.clk(c), .q(q));
initial begin #1 c = 1; #1 $display("%0d", q); $finish; end endmodule`;
    expect(runOurs(src('output reg'))).toEqual(['8']);
    if (oracle) expect(runIcarus(src('output reg'), '-g2012')).toEqual(['8']);
    expect(() => runOurs(src('input'))).toThrow(/only an output port/);
  });
});

describe('function locals past 32 bits', () => {
  // a select is at most 32 bits wide itself, and used to read the local's
  // low word wherever nothing else in the expression was wide (F153)
  check(
    'every select reads the whole local',
    `reg [39:0] a; reg [5:0] i;
     function [7:0] hi; input [39:0] x; hi = x[39:32]; endfunction
     function [7:0] mid; input [39:0] x; mid = x[35:28]; endfunction
     function [3:0] plus; input [39:0] x; input [5:0] i; plus = x[i +: 4]; endfunction
     function top; input [39:0] x; input [5:0] i; top = x[i]; endfunction
     function [1:0] branch; input [39:0] x; begin
       branch = 0; if (x[39]) branch[0] = 1; case (x[39:38]) 2'b10: branch[1] = 1; endcase end endfunction
     function [39:0] glue; input [39:0] x; glue = {x[39:32], x[31:0]}; endfunction
     function [39:0] self; input [7:0] x; begin
       self = 0; self[39:32] = x; self[7:0] = self[39:32]; end endfunction
     function [7:0] at; input [39:0] x; input [7:0] t; at = t[x[39:37]]; endfunction
     function [7:0] put; input [39:0] x; begin put = 0; put[x[34:32]] = 1; end endfunction`,
    `a = 40'hab12345678; i = 36;
     #1 $display("%h %h %h %b %b", hi(a), mid(a), plus(a, i), top(a, 6'd33), branch(a));
     $display("%h %h %h %h", glue(a), self(8'hab), at(a, 8'h20), put(a));`,
    ['ab b1 a 1 11', 'ab12345678 ab000000ab 01 08'],
  );
});

describe('selects outside a vector in a function body', () => {
  // bodies are 2-state: what Icarus reads as x reads 0 here; writes agree
  check(
    'write nothing',
    `function [7:0] f; input [7:0] a; input [5:0] i;
       begin a[31] = 1; a[i] = 1; a[9:6] = 4'h1; a[i +: 2] = 3; f = a; end endfunction`,
    `$display("%h %h", f(8'h05, 6'd32), f(8'h05, 6'd7));`,
    ['45 c5'],
  );
  // the same on the function's own name, where Icarus 12 aborts
  // (of_RET_VEC4: a write partly outside the return value)
  it('write nothing to the return value either', () => {
    const src = `module tb; function [7:0] f; input [7:0] a; input [5:0] i;
       begin f = a; f[31] = 1; f[i] = 1; f[9:6] = 4'h1; f[i +: 2] = 3; end endfunction
      initial begin $display("%h %h", f(8'h05, 6'd32), f(8'h05, 6'd7)); $finish; end endmodule`;
    expect(runOurs(src)).toEqual(['45 c5']);
    expect(runOurs(src, true)).toEqual(['45 c5']);
  });
  it('and read 0', () => {
    const src = `module tb; function [7:0] f; input [7:0] a; input [5:0] i; f = {a[i], a[9:6], a[i +: 2]}; endfunction
      initial begin $display("%b", f(8'hff, 6'd32)); $finish; end endmodule`;
    expect(runOurs(src)).toEqual(['00001100']);
    expect(runOurs(src, true)).toEqual(['00001100']);
  });
});

describe('signed parameters', () => {
  check(
    'a ranged one sign-extends, at any width',
    `localparam signed [7:0] P = 8'hf0; localparam [7:0] U = 8'hf0;
     parameter signed [39:0] W = -5; localparam signed [63:0] H = 2147483648;
     localparam signed S = 8'hff; localparam signed [47:0] D = W * 3; reg signed [15:0] a;`,
    `a = 1; #1 $display("%0d %0d %0d %0d %0d %0d", a + P, a + U, a + W, H + a, S, D);`,
    ['-15 241 -4 2147483649 -1 -15'],
  );
  it('in a module header, with an override', () => {
    const src = `module m #(parameter signed [7:0] A = -1, B = -2)(output signed [15:0] y);
assign y = A + B; endmodule
module tb; wire signed [15:0] y, z; m u(.y(y)); m #(.B(-100)) v(.y(z));
initial begin #1 $display("%0d %0d", y, z); $finish; end endmodule`;
    expect(runOurs(src)).toEqual(['-3 -101']);
    if (oracle) expect(runIcarus(src, '-g2012')).toEqual(['-3 -101']);
  });
});

describe('case comparison signedness', () => {
  // LRM 9.5: one unsigned item makes the whole comparison unsigned, so the
  // selector is zero-extended. Icarus 13 agrees; 12 sign-extends it, so this
  // is held to the standard and not to whichever Icarus is installed.
  for (const width of [8, 37])
    it(`a signed selector against unsigned items ${width} bits wide`, () => {
      const out =
        runOurs(`module tb; reg signed [0:0] r; reg signed [3:0] s; initial begin r = 1; s = -1;
        casez (r) ${width}'b10: $display("ten"); 1'b1: $display("one"); default: $display("none"); endcase
        case (s) ${width}'d15: $display("fifteen"); default: $display("none"); endcase
        case (s) -${width}'sd1: $display("minus one"); default: $display("none"); endcase
        $finish; end endmodule`);
      expect(out).toEqual(['one', 'fifteen', 'minus one']);
    });
});
