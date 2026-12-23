// Arguments passed by name (IEEE 1800-2017 13.5.4): `f(.b(20), .a(5))`. They
// are moved to the position the routine declares them at; a formal given none
// takes its default; positional arguments come first. Functions, void
// functions, tasks and constant functions, held to Icarus, compiled and
// interpreted. The expected numbers are worked out by hand from the bodies.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const PROGRAM = `module t;
  localparam int K = f(.b(3), .a(4));
  function automatic int f(input int a, input int b = 10);
    return a * 100 + b;
  endfunction
  function automatic int g(int a, int b = 7, int c = 9);
    return a * 10000 + b * 100 + c;
  endfunction
  function void say(input int a, input int b = 6);
    $display("say %0d %0d", a, b);
  endfunction
  task show(input int a, input int b = 5);
    $display("show %0d %0d", a, b);
  endtask
  task half(input int a, output int o);
    o = a / 2;
  endtask
  int r;
  initial begin
    $display("%0d %0d %0d", f(.b(20), .a(5)), f(.a(2)), f(1, .b(3)));
    $display("%0d %0d %0d", g(.c(1), .a(2)), g(3, .c(4)), g(.a(5), .b(), .c(6)));
    show(.b(2), .a(1));
    show(.a(3));
    show(4, .b(8));
    say(.b(9), .a(7));
    say(.a(8));
    half(.o(r), .a(84));
    $display("half %0d", r);
    r = f(.a(K), .b(K));
    $display("K=%0d r=%0d", K, r);
    $finish;
  end
endmodule`;

const EXPECTED = [
  '520 210 103',
  '20701 30704 50706',
  'show 1 2',
  'show 3 5',
  'show 4 8',
  'say 7 9',
  'say 8 6',
  'half 42',
  'K=403 r=40703',
];

const refusal = (call: string): string => {
  const src = `module t;
  function automatic int f(input int a, input int b = 10);
    return a * 100 + b;
  endfunction
  task show(input int a, input int b = 5);
    $display("%0d %0d", a, b);
  endtask
  int r;
  initial begin
    ${call};
  end
endmodule`;
  try {
    elaborate(parse(src), 't');
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return 'accepted';
};

describe('arguments passed by name', () => {
  it('reach the formal they name, compiled and interpreted', () => {
    expect(runOurs(PROGRAM, false)).toEqual(EXPECTED);
    expect(runOurs(PROGRAM, true)).toEqual(EXPECTED);
  });

  it.skipIf(!hasIcarus())('agree with Icarus', () => {
    expect(runIcarus(PROGRAM, '-g2012')).toEqual(EXPECTED);
  });

  it('refuses a name the routine does not declare', () => {
    expect(refusal('r = f(.a(1), .c(2))')).toContain("function f has no argument named 'c'");
    expect(refusal('show(.z(1))')).toContain("task show has no argument named 'z'");
  });

  it('refuses an argument given twice, by name or by position and name', () => {
    expect(refusal('r = f(.a(1), .a(2))')).toContain("argument 'a' is given twice");
    expect(refusal('r = f(1, .a(2))')).toContain("argument 'a' is given twice");
    expect(refusal('show(1, 2, .b(3))')).toContain("argument 'b' is given twice");
  });

  it('refuses a positional argument after a named one', () => {
    expect(refusal('r = f(.a(1), 2)')).toContain('a positional argument follows a named one');
  });

  it('refuses a formal with no value and no default', () => {
    expect(refusal('r = f(.b(2))')).toContain('missing argument #1 (a)');
    expect(refusal('show(.b(2))')).toContain('task show expects 2 arguments');
  });
});
