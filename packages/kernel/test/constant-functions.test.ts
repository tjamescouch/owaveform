// Constant functions (IEEE 1800-2017 13.4.3): a function called in a parameter,
// a range or a generate bound is run at elaboration, on constants.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const SRC = `module sub #(parameter W = dbl(3)) (output [W-1:0] o);
  function integer dbl(input integer v); dbl = v * 2; endfunction
  assign o = '1;
endmodule
module tb;
  function integer lg(input integer v); begin lg = 0; while ((1 << lg) < v) lg = lg + 1; end endfunction
  function automatic int fact(int n); if (n <= 1) return 1; return n * fact(n - 1); endfunction
  function [7:0] rev(input [7:0] a); integer i; begin for (i = 0; i < 8; i = i + 1) rev[i] = a[7 - i]; end endfunction
  function automatic int pick(int k);
    int r;
    case (k) 0: r = 10; 1, 2: r = 20; default: r = 30; endcase
    return r;
  endfunction
  function automatic int sum(int n);
    int t = 0;
    for (int i = 0; i < 100; i++) begin if (i == n) break; if (i[0]) continue; t += i; end
    return t;
  endfunction
  function signed [3:0] neg(input signed [3:0] a); neg = -a; endfunction
  function [3:0] part(input [7:0] a); begin part = 4'b0; part[2:1] = a[5:4]; end endfunction
  localparam BASE = 3;
  function integer plus(input integer v); plus = v + BASE; endfunction
  localparam L = lg(16);
  localparam int F = fact(5);
  localparam [7:0] R = rev(8'b1100_1010);
  localparam int P = pick(0) + pick(2) + pick(7);
  localparam int S = sum(7);
  localparam signed [7:0] N = neg(4'sd3);
  localparam [3:0] Q = part(8'b0010_0000);
  localparam int LATE = late(4);
  function automatic int late(int v); return v * v; endfunction
  localparam int NEST = lg(fact(4)) + plus(1);
  logic [L-1:0] x; logic [lg(200)-1:0] y;
  wire [5:0] o; sub u (o);
  genvar g;
  for (g = 0; g < lg(4); g = g + 1) begin : blk localparam int V = fact(g + 1); end
  initial begin
    #1 $display("%0d %0d %b %0d %0d %0d %b", L, F, R, P, S, N, Q);
    $display("%0d %0d %0d %0d %b %0d %0d", LATE, NEST, $bits(x), $bits(y), o, blk[0].V, blk[1].V);
    $finish;
  end
endmodule`;
const EXPECT = ['4 120 01010011 60 12 -3 0100', '16 9 4 8 111111 1 2'];

const one = (decls: string, show: string) =>
  `module t; ${decls} initial begin $display(${show}); $finish; end endmodule`;

describe('constant functions', () => {
  it('give parameters, ranges and generate bounds their values', () => {
    expect(runOurs(SRC)).toEqual(EXPECT);
    expect(runOurs(SRC, true)).toEqual(EXPECT);
  });

  it('are found in a package, by its name and by import', () => {
    expect(
      runOurs(`package pk; localparam int K = 5;
        function automatic int h(int v); return v + K; endfunction endpackage
        module t; import pk::*; localparam int A = pk::h(2); localparam int B = h(3);
        initial begin $display("%0d %0d", A, B); $finish; end endmodule`),
    ).toEqual(['7 8']);
  });

  it('take a default argument, and start a 4-state variable as x', () => {
    expect(
      runOurs(
        one(
          `function automatic int f(int v, int w = 7); return v + w; endfunction
           function integer g(input integer v); integer u; begin g = u; end endfunction
           localparam int L = f(1); localparam [3:0] M = g(1);`,
          '"%0d %b", L, M',
        ),
      ),
    ).toEqual(['8 xxxx']);
  });

  it('are still ordinary functions when called at run time', () => {
    expect(
      runOurs(
        one(
          `function automatic int f(int v); return v + 1; endfunction
           localparam int L = f(1); int q; initial q = 4;`,
          '"%0d %0d %0d", L, f(q), f(2)',
        ),
      ),
    ).toEqual(['2 5 3']);
  });

  it('refuse, by name, a function that cannot be run on constants', () => {
    const bad = (decls: string) => () => runOurs(one(decls + ' localparam L = f(1);', '"%0d", L'));
    expect(
      bad('reg [3:0] sig; function integer f(input integer v); f = v + sig; endfunction'),
    ).toThrow('constant function f cannot be run at elaboration: unknown constant identifier: sig');
    expect(
      bad(
        'reg [3:0] sig; function integer f(input integer v); begin sig = 1; f = v; end endfunction',
      ),
    ).toThrow("an assignment to sig, which is not the function's own");
    expect(
      bad('function integer f(input integer v); begin f = 0; while (1) f = f + 1; end endfunction'),
    ).toThrow('did not finish in 1000000 steps');
    expect(bad('function automatic int f(int v); return f(v + 1); endfunction')).toThrow(
      'constant function f calls itself more than 64 deep',
    );
    expect(bad('function automatic void f(int v); endfunction')).toThrow(
      'a void function has no value in a constant: f',
    );
    expect(
      bad(
        'function integer f(input integer v); begin casez (v) 1: f = 1; default: f = 0; endcase end endfunction',
      ),
    ).toThrow('a casez statement');
    expect(() =>
      runOurs(
        one(
          'function automatic int f(int v); return v; endfunction localparam int L = f(1, 2);',
          '"%0d", L',
        ),
      ),
    ).toThrow('f takes 1 arguments, not 2');
  });
});

describe.skipIf(!hasIcarus())('constant functions match Icarus', () => {
  it('prints the same', () => {
    expect(runIcarus(SRC, '-g2012')).toEqual(EXPECT);
  });
});
