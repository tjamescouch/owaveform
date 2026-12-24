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

  it('sets the outputs and locals of an automatic one at the top of its body', () => {
    const f = item(`function automatic int g(input int a, output int o);
      int s = 5;
      logic [3:0] k;
      o = a + s;
      return k;
    endfunction`);
    expect(f.type).toBe('task');
    expect(f.automatic).toBe(true);
    const stmts = (
      f.body as { stmts: { lv?: { name: string }; expr?: { fill?: string; value?: number } }[] }
    ).stmts;
    // o and g (the outputs) to x, s to its initialiser, k to x, then the body
    expect(stmts.slice(0, 4).map((s) => [s.lv?.name, s.expr?.fill ?? s.expr?.value])).toEqual([
      ['o', 'x'],
      ['g', 'x'],
      ['s', 5],
      ['k', 'x'],
    ]);
    // the initialiser moved: the declaration no longer carries it
    expect(JSON.stringify(f.decls)).not.toContain('"value":5');
    const st = item(
      'function void h(input int a, output int o); int s = 5; o = a + s; endfunction',
    );
    expect(JSON.stringify(st.decls)).toContain('"value":5');
  });

  it('checks the end label', () => {
    expect(() =>
      item('function void sq(input int a, output int o); o = a; endfunction : other'),
    ).toThrow(/does not match function 'sq'/);
  });
});
