// `f(.b(20), .a(5))`: an argument may be passed by name (IEEE 1800-2017 13.5.4).
import { describe, expect, it } from 'vitest';
import { parse } from '../src/index.js';

const callsIn = (body: string) => {
  const ast = parse(`module t;
  function int f(input int a, input int b = 1); return a + b; endfunction
  task show(input int a, input int b = 1); endtask
  int r;
  initial begin
    ${body}
  end
endmodule`);
  const found: unknown[] = [];
  const walk = (n: unknown): void => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) return n.forEach(walk);
    const node = n as { type?: string };
    if (node.type === 'call' || node.type === 'taskcall') found.push(n);
    Object.values(n).forEach(walk);
  };
  walk(ast);
  return found as {
    type: string;
    name: string;
    args: unknown[];
    omitted?: boolean[];
    argNames?: (string | null)[];
  }[];
};

describe('named call arguments', () => {
  it('records the name of each argument of a function call', () => {
    const [c] = callsIn('r = f(.b(20), .a(5));');
    expect(c.type).toBe('call');
    expect(c.argNames).toEqual(['b', 'a']);
    expect(c.args).toHaveLength(2);
    expect(c.args[0]).toMatchObject({ type: 'num', value: 20 });
    expect(c.omitted).toBeUndefined();
  });

  it('records positional arguments as null beside named ones', () => {
    const [c] = callsIn('r = f(5, .b(20));');
    expect(c.argNames).toEqual([null, 'b']);
  });

  it('marks `.b()` as omitted', () => {
    const [c] = callsIn('r = f(.a(5), .b());');
    expect(c.argNames).toEqual(['a', 'b']);
    expect(c.omitted).toEqual([false, true]);
  });

  it('records names on a task call and a void cast', () => {
    const [t, v] = callsIn("show(.b(2), .a(1)); void'(f(.a(1)));");
    expect(t).toMatchObject({ type: 'taskcall', name: 'show', argNames: ['b', 'a'] });
    expect(v).toMatchObject({ type: 'taskcall', name: 'f', argNames: ['a'] });
  });

  it('leaves a positional call as it was: no argNames', () => {
    const [c] = callsIn('r = f(5, 20);');
    expect(c.argNames).toBeUndefined();
    const [d] = callsIn('r = f(5, );');
    expect(d.argNames).toBeUndefined();
    expect(d.omitted).toEqual([false, true]);
  });
});
