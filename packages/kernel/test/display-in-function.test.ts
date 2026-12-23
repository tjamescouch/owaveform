// A function may print (IEEE 1800-2017 13.4 forbids only what takes time):
// $display, $write, $info, $warning and $error run inside a function and
// format its arguments and locals. Each program is held to Icarus, compiled
// and interpreted.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const PROCEDURAL = `module t;
  reg [7:0] g;
  reg [7:0] r;
  function [7:0] dbl(input [7:0] a);
    reg [7:0] t;
    begin
      t = a + 8'd1;
      $display("dbl a=%0d t=%0d g=%0d", a, t, g);
      dbl = t * 2;
    end
  endfunction
  function [7:0] twice(input [7:0] a);
    begin
      $display("twice %0d", a);
      twice = dbl(dbl(a));
    end
  endfunction
  initial begin
    g = 8'd3;
    r = dbl(8'd5);
    $display("r=%0d", r);
    r = twice(8'd1);
    $display("r=%0d", r);
    $finish;
  end
endmodule`;
const PROCEDURAL_OUT = [
  'dbl a=5 t=6 g=3',
  'r=12',
  'twice 1',
  'dbl a=1 t=2 g=3',
  'dbl a=4 t=5 g=3',
  'r=10',
];

const WIDE = `module t;
  reg [39:0] q;
  function [39:0] wide(input [39:0] a);
    begin
      $display("wide %h", a);
      wide = a + 40'd1;
    end
  endfunction
  initial begin
    q = wide(40'hAB_0000_0001);
    $display("q=%h", q);
    $finish;
  end
endmodule`;
const WIDE_OUT = ['wide ab00000001', 'q=ab00000002'];

const UNKNOWN = `module t;
  reg [7:0] r;
  function [7:0] inc(input [7:0] a);
    begin
      $display("inc a=%b", a);
      inc = a + 8'd1;
    end
  endfunction
  initial begin
    r = inc(8'b0000_1x1x);
    $display("r=%b", r);
    $finish;
  end
endmodule`;
const UNKNOWN_OUT = ['inc a=00001x1x', 'r=xxxxxxxx'];

// g is first written at time 1, so the time-0 evaluation of the continuous
// assignment does not depend on which of it and the initial block runs first
const CONTINUOUS = `module t;
  reg [7:0] g;
  function [7:0] dbl(input [7:0] a);
    begin
      $display("dbl a=%0d", a);
      dbl = a * 2;
    end
  endfunction
  wire [7:0] y = dbl(g);
  initial begin
    #1 g = 8'd3;
    #1 g = 8'd7;
    #1 $display("y=%0d", y);
    $finish;
  end
endmodule`;
const CONTINUOUS_OUT = ['dbl a=x', 'dbl a=3', 'dbl a=7', 'y=14'];

const CLOCKED = `module t;
  reg clk = 0;
  reg [3:0] n = 0;
  function [3:0] next(input [3:0] a);
    begin
      if (a[0]) $display("odd %0d", a);
      next = a + 4'd1;
    end
  endfunction
  always #1 clk = ~clk;
  always @(posedge clk) n <= next(n);
  initial begin
    #10 $display("n=%0d", n);
    $finish;
  end
endmodule`;
const CLOCKED_OUT = ['odd 1', 'odd 3', 'n=5'];

const CASES: [string, string, string[]][] = [
  [
    'a procedural call prints its arguments, locals and module variables',
    PROCEDURAL,
    PROCEDURAL_OUT,
  ],
  ['a function wider than 32 bits', WIDE, WIDE_OUT],
  ['an argument with x bits', UNKNOWN, UNKNOWN_OUT],
  ['a continuous assignment prints once for each change', CONTINUOUS, CONTINUOUS_OUT],
  ['a call from a clocked block', CLOCKED, CLOCKED_OUT],
];

describe('system tasks inside a function', () => {
  for (const [name, src, out] of CASES) {
    it(name, () => {
      expect(runOurs(src)).toEqual(out);
      expect(runOurs(src, true)).toEqual(out);
    });
    it.skipIf(!hasIcarus())(name + ', as Icarus does', () => {
      expect(runIcarus(src, '-g2012')).toEqual(out);
    });
  }

  it('$warning and $error in a function are reported', () => {
    const src = `module t;
      reg [7:0] r;
      function [7:0] chk(input [7:0] a);
        begin
          if (a > 8'd4) $error("too big: %0d", a);
          else $warning("fine: %0d", a);
          chk = a;
        end
      endfunction
      initial begin r = chk(8'd9); r = chk(8'd2); $finish; end
    endmodule`;
    for (const interpret of [false, true]) {
      const sim = simulate(elaborate(parse(src)), { maxTime: 100, interpret });
      expect(sim.warnings).toEqual(['$error: too big: 9', '$warning: fine: 2']);
    }
  });

  it('$finish in a function is still ignored: it would end the run mid-expression', () => {
    const src = `module t;
      reg [7:0] r;
      function [7:0] f(input [7:0] a);
        begin
          $finish;
          f = a;
        end
      endfunction
      initial begin r = f(8'd1); $display("after %0d", r); $finish; end
    endmodule`;
    expect(runOurs(src)).toEqual(['after 1']);
    expect(runOurs(src, true)).toEqual(['after 1']);
  });
});
