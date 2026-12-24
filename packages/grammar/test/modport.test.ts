// `modport` inside an interface parses to the interface's `modports`, and
// `bus_if.m b` to an interface port that names one.
import { describe, expect, it } from 'vitest';
import { parse } from '../src/index.js';

const mods = (src: string) =>
  (parse(src) as unknown as { modules: Record<string, unknown>[] }).modules;

describe('modports (grammar)', () => {
  it('carries a direction on to the names after it, and reads several modports', () => {
    const [m] = mods(`interface bus_if; logic a, b, c; task t; endtask
      modport m (input a, b, output c, import t), s (inout a);
      modport r (ref c);
    endinterface`);
    expect(m.modports).toMatchObject([
      {
        name: 'm',
        ports: [
          { dir: 'input', name: 'a' },
          { dir: 'input', name: 'b' },
          { dir: 'output', name: 'c' },
          { dir: 'import', name: 't' },
        ],
      },
      { name: 's', ports: [{ dir: 'inout', name: 'a' }] },
      { name: 'r', ports: [{ dir: 'ref', name: 'c' }] },
    ]);
    expect((m.items as { type: string }[]).map((i) => i.type)).toEqual(['decl', 'task']);
  });

  it('reads the modport of an interface port', () => {
    const [m] = mods('module m (bus_if.s b, bus_if c, input logic go); endmodule');
    expect(m.ports).toMatchObject([
      { type: 'iface', iface: 'bus_if', modport: 's', name: 'b' },
      { type: 'iface', iface: 'bus_if', name: 'c' },
      { type: 'ansi', dir: 'input', name: 'go' },
    ]);
    expect((m.ports as { modport?: string }[])[1].modport).toBeUndefined();
  });

  it('refuses a name with no direction, a repeated name and a repeated modport', () => {
    const iface = (body: string) => () => mods(`interface i; logic a; ${body} endinterface`);
    expect(iface('modport m (a);')).toThrow(/modport 'm': 'a' has no direction/);
    expect(iface('modport m (input a, output a);')).toThrow(/modport 'm' lists 'a' twice/);
    expect(iface('modport m (input a); modport m (output a);')).toThrow(
      /modport 'm' is declared twice in interface 'i'/,
    );
  });

  it('does not read modport as a keyword in a module', () => {
    expect(() => mods('module m; logic modport; assign modport = 1; endmodule')).not.toThrow();
  });
});
