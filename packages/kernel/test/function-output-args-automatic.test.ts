// `function automatic` with an output argument. Such a function is run as a
// static task (see function-output-args.test.ts). A function takes no time,
// so unless it calls itself only one call is ever live, and `automatic` then
// means that every call starts with its outputs and locals fresh: the
// grammar sets them at the top of the body. A function that calls itself is
// refused.
//
// Icarus 13.0 refuses output arguments on functions, so the oracle is the
// same program written with `task automatic`, which Icarus runs (and
// owaveform refuses): both must print the lines below.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const AS_FUNCTIONS = `module t;
  typedef enum logic [1:0] {IDLE, RUN, DONE} st_t;
  int r, t, n, cnt;
  logic [3:0] k;
  logic clk;
  function automatic void acc(input int a, output int o);
    int s = 5;
    s = s + a;
    o = s;
  endfunction
  function automatic int scan(input logic [7:0] v, output logic [3:0] first);
    logic [3:0] i;
    st_t st;
    int found = 0;
    $display("fresh %b %b %0d %b", i, first, found, st);
    st = RUN;
    for (i = 0; i < 8; i = i + 1)
      if (v[i]) begin
        if (found == 0) first = i;
        found = found + 1;
      end
    return found;
  endfunction
  function automatic void twice(input int a, output int o);
    int h;
    acc(a, h);
    acc(h, o);
  endfunction
  always @(posedge clk) cnt = scan(8'b0000_0110, k);
  initial begin
    clk = 0;
    acc(1, r); acc(1, t);
    $display("acc %0d %0d", r, t);
    n = scan(8'b0101_1000, k);
    $display("scan %0d %0d", n, k);
    n = scan(8'b0000_0000, k);
    $display("scan %0d %b", n, k);
    twice(1, r);
    $display("twice %0d", r);
    #1 clk = 1; #1;
    $display("clocked %0d %0d", cnt, k);
    $finish;
  end
endmodule`;

const AS_AUTOMATIC_TASKS = `module t;
  typedef enum logic [1:0] {IDLE, RUN, DONE} st_t;
  int r, t, n, cnt;
  logic [3:0] k;
  logic clk;
  task automatic acc(input int a, output int o);
    int s = 5;
    s = s + a;
    o = s;
  endtask
  task automatic scan(input logic [7:0] v, output logic [3:0] first, output int result);
    logic [3:0] i;
    st_t st;
    int found = 0;
    $display("fresh %b %b %0d %b", i, first, found, st);
    st = RUN;
    for (i = 0; i < 8; i = i + 1)
      if (v[i]) begin
        if (found == 0) first = i;
        found = found + 1;
      end
    result = found;
  endtask
  task automatic twice(input int a, output int o);
    int h;
    acc(a, h);
    acc(h, o);
  endtask
  always @(posedge clk) scan(8'b0000_0110, k, cnt);
  initial begin
    clk = 0;
    acc(1, r); acc(1, t);
    $display("acc %0d %0d", r, t);
    scan(8'b0101_1000, k, n);
    $display("scan %0d %0d", n, k);
    scan(8'b0000_0000, k, n);
    $display("scan %0d %b", n, k);
    twice(1, r);
    $display("twice %0d", r);
    #1 clk = 1; #1;
    $display("clocked %0d %0d", cnt, k);
    $finish;
  end
endmodule`;

const WANT = [
  'acc 6 6', // s starts at 5 on both calls; a static s would give 6 7
  'fresh xxxx xxxx 0 xx',
  'scan 3 3', // bits 3, 4 and 6 are set; the first is 3
  'fresh xxxx xxxx 0 xx', // i, first and st do not keep the last call's values
  'scan 0 xxxx', // nothing set, so `first` is never written
  'twice 11', // (1 + 5) + 5
  'fresh xxxx xxxx 0 xx',
  'clocked 2 1',
];

function refusal(body: string): string {
  try {
    elaborate(parse(`module t; int r;\n${body}\nendmodule`));
  } catch (e) {
    return (e as Error).message;
  }
  return 'accepted';
}

describe('automatic functions with output arguments', () => {
  it('start every call fresh, compiled and interpreted', () => {
    expect(runOurs(AS_FUNCTIONS, false)).toEqual(WANT);
    expect(runOurs(AS_FUNCTIONS, true)).toEqual(WANT);
  });

  it.runIf(hasIcarus())('print what Icarus prints for automatic tasks', () => {
    expect(runIcarus(AS_AUTOMATIC_TASKS, '-g2012')).toEqual(WANT);
  });

  it('are refused when they call themselves, directly or through another', () => {
    expect(
      refusal(`function automatic void down(input int n, output int o);
  o = n; if (n > 0) down(n - 1, o); endfunction
initial down(3, r);`),
    ).toMatch(/automatic function 'down' has an output argument and calls itself/);
    expect(
      refusal(`function automatic void ping(input int n, output int o);
  o = n; if (n > 0) pong(n - 1, o); endfunction
function void pong(input int n, output int o); ping(n, o); endfunction
initial ping(3, r);`),
    ).toMatch(/automatic function 'ping' has an output argument and calls itself/);
  });

  it('are refused with an unpacked array local, and automatic tasks still are', () => {
    expect(
      refusal(`function automatic void f(input int n, output int o);
  int w [2]; w[0] = n; o = w[0]; endfunction
initial f(3, r);`),
    ).toMatch(/automatic function 'f' has an output argument and an unpacked array 'w'/);
    expect(
      refusal(`task automatic tk(input int n, output int o); o = n; endtask
initial tk(3, r);`),
    ).toMatch(/automatic task is not supported: tk/);
  });
});
