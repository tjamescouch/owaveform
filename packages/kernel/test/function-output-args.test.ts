// Function output and inout arguments (IEEE 1800-2017 13.4): a function with
// one is kept as a task, and a value it returns leaves through one more
// output, so `d = f(a, r)` is the task call `f(a, r, d)`.
//
// Icarus 13.0 refuses these ("Function arguments must be input ports"), so
// it cannot be asked directly. The oracle is the same program with each
// function written as a task by hand, which Icarus does run: both must print
// the lines below, which are also worked out by hand from the bodies.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const AS_FUNCTIONS = `module t;
  int r, d, q, rem, acc;
  logic [7:0] mem [0:3];
  logic [15:0] word;
  logic clk;
  function void sq(input int a, output int o);
    o = a * a;
  endfunction
  function int divmod(input int a, input int b, output int remainder);
    remainder = a % b;
    return a / b;
  endfunction
  function void bump(inout int x, input int by = 1);
    x = x + by;
  endfunction
  function logic [7:0] clamp(input int v, output logic over);
    over = 1'b0;
    if (v > 255) begin
      over = 1'b1;
      return 8'hff;
    end
    clamp = v[7:0];
  endfunction
  logic ov;
  int n;
  always @(posedge clk) begin
    acc = divmod(acc + 7, 3, n);
  end
  initial begin
    clk = 0; acc = 0;
    sq(3, r);
    $display("sq %0d", r);
    d = divmod(17, 5, rem);
    $display("divmod %0d %0d", d, rem);
    q = divmod(.b(4), .remainder(rem), .a(23));
    $display("named %0d %0d", q, rem);
    bump(r);
    bump(r, 10);
    bump(.by(100), .x(r));
    $display("bump %0d", r);
    mem[2] = clamp(300, ov);
    $display("clamp %h %b", mem[2], ov);
    word = 16'h0000;
    word[11:4] = clamp(77, ov);
    $display("clamp %h %b", word, ov);
    d = 40;
    d = divmod(d, 6, d);
    $display("alias %0d", d);
    #1 clk = 1; #1 clk = 0; #1 clk = 1; #1;
    $display("clocked %0d %0d", acc, n);
    $finish;
  end
endmodule`;

const AS_TASKS = `module t;
  int r, d, q, rem, acc;
  logic [7:0] mem [0:3];
  logic [15:0] word;
  logic clk;
  task sq(input int a, output int o);
    o = a * a;
  endtask
  task divmod(input int a, input int b, output int remainder, output int result);
    remainder = a % b;
    result = a / b;
  endtask
  task bump(inout int x, input int by = 1);
    x = x + by;
  endtask
  task clamp(input int v, output logic over, output logic [7:0] result);
    over = 1'b0;
    if (v > 255) begin
      over = 1'b1;
      result = 8'hff;
    end else result = v[7:0];
  endtask
  logic ov;
  int n;
  always @(posedge clk) begin
    divmod(acc + 7, 3, n, acc);
  end
  initial begin
    clk = 0; acc = 0;
    sq(3, r);
    $display("sq %0d", r);
    divmod(17, 5, rem, d);
    $display("divmod %0d %0d", d, rem);
    divmod(.b(4), .remainder(rem), .a(23), .result(q));
    $display("named %0d %0d", q, rem);
    bump(r);
    bump(r, 10);
    bump(.by(100), .x(r));
    $display("bump %0d", r);
    clamp(300, ov, mem[2]);
    $display("clamp %h %b", mem[2], ov);
    word = 16'h0000;
    clamp(77, ov, word[11:4]);
    $display("clamp %h %b", word, ov);
    d = 40;
    divmod(d, 6, d, d);
    $display("alias %0d", d);
    #1 clk = 1; #1 clk = 0; #1 clk = 1; #1;
    $display("clocked %0d %0d", acc, n);
    $finish;
  end
endmodule`;

const WANT = [
  'sq 9', // 3 * 3
  'divmod 3 2', // 17 = 3 * 5 + 2
  'named 5 3', // 23 = 5 * 4 + 3
  'bump 120', // 9 + 1 + 10 + 100
  'clamp ff 1', // 300 is over 255
  'clamp 04d0 0', // 77 = 8'h4d into bits 11:4
  'alias 6', // the returned value is written last
  'clocked 3 0', // (0 + 7) / 3 = 2 r 1, then (2 + 7) / 3 = 3 r 0
];

function refusal(body: string): string {
  try {
    elaborate(parse(`module t; int r, d;\n${body}\nendmodule`));
  } catch (e) {
    return (e as Error).message;
  }
  return 'accepted';
}

const DIVMOD = `function int divmod(input int a, input int b, output int remainder);
  remainder = a % b; return a / b; endfunction`;

describe('function output arguments', () => {
  it('writes outputs back, compiled and interpreted', () => {
    expect(runOurs(AS_FUNCTIONS, false)).toEqual(WANT);
    expect(runOurs(AS_FUNCTIONS, true)).toEqual(WANT);
  });

  it('prints what the hand-written task form prints, here and in Icarus', () => {
    expect(runOurs(AS_TASKS, false)).toEqual(WANT);
    if (hasIcarus()) {
      expect(runIcarus(AS_TASKS, '-g2012')).toEqual(WANT);
    }
  });

  it('refuses, by name, the forms it does not run', () => {
    expect(refusal(`${DIVMOD}\ninitial d = 1 + divmod(7, 2, r);`)).toMatch(
      /function 'divmod' has an output argument: it may be called only as the whole right-hand side/,
    );
    expect(refusal(`${DIVMOD}\ninitial if (divmod(7, 2, r) == 3) d = 1;`)).toMatch(
      /whole right-hand side/,
    );
    expect(refusal(`${DIVMOD}\ninitial divmod(7, 2, r);`)).toMatch(/returns a value: assign it/);
    expect(
      refusal(`function automatic void sq(input int a, output int o); o = a * a; endfunction
initial sq(3, r);`),
    ).toMatch(/an automatic function with an output argument is not supported: sq/);
    expect(refusal(`${DIVMOD}\ninitial d = divmod(7, 2);`)).toMatch(
      /function divmod expects 3 arguments, got 2/,
    );
  });
});
