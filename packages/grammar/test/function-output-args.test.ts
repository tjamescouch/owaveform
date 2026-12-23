// A function with an output or inout argument parses to a task (see
// outputFunction in verilog.pegjs); one with inputs only is unchanged.
import { describe, expect, it } from 'vitest';
import { parse } from '../src/index.js';

function item(src: string): Record<string, unknown> {
  const ast = parse(`module t;\n${src}\nendmodule`) as unknown as {
    modules: { items: Record<string, unknown>[] }[];
  };
  return ast.modules[0].items[0];
}

describe('function output arguments (grammar)', () => {
  it('keeps an input-only function a function', () => {
    const f = item('function int f(input int a, int b); return a + b; endfunction');
    expect(f.type).toBe('function');
  });

  it('makes a void function with an output a task with the same ports', () => {
    const f = item('function void sq(input int a, output int o); o = a * a; endfunction');
    expect(f.type).toBe('task');
    expect(f.fromFunction).toBe(true);
    expect(f.result).toBeUndefined();
    expect((f.ports as { dir: string; name: string }[]).map((p) => [p.dir, p.name])).toEqual([
      ['input', 'a'],
      ['output', 'o'],
    ]);
  });

  it('adds an output named after a function that returns a value', () => {
    const f = item(`function logic [7:0] cl(input int v, inout logic over);
      if (v > 255) return 8'hff;
      cl = v[7:0];
    endfunction`);
    expect(f.type).toBe('task');
    expect(f.result).toBe('cl');
    const ports = f.ports as { dir: string; name: string; range: unknown }[];
    expect(ports.map((p) => [p.dir, p.name])).toEqual([
      ['input', 'v'],
      ['inout', 'over'],
      ['output', 'cl'],
    ]);
    expect(ports[2].range).not.toBeNull();
    // `return e` became `cl = e; return`
    const text = JSON.stringify(f.body);
    expect(text).toContain('"type":"return","expr":null');
    expect(text).not.toMatch(/"type":"return","expr":\{/);
  });

  it('checks the end label', () => {
    expect(() =>
      item('function void sq(input int a, output int o); o = a; endfunction : other'),
    ).toThrow(/does not match function 'sq'/);
  });
});
