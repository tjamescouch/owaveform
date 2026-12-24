// `interface ... endinterface` parses to a module marked as an interface,
// and `module m (bus_if b)` to a port of kind 'iface'.
import { describe, expect, it } from 'vitest';
import { parse } from '../src/index.js';

const mods = (src: string) =>
  (parse(src) as unknown as { modules: Record<string, unknown>[] }).modules;

describe('interfaces (grammar)', () => {
  it('parses an interface as a marked module, with parameters and ports', () => {
    const [m] = mods(`interface bus_if #(parameter int W = 8) (input logic clk);
      logic [W-1:0] data;
      task send(input logic [W-1:0] d); data = d; endtask
    endinterface : bus_if`);
    expect(m.type).toBe('module');
    expect(m.isInterface).toBe(true);
    expect(m.name).toBe('bus_if');
    expect((m.params as unknown[]).length).toBe(1);
    expect((m.ports as { name: string }[]).map((p) => p.name)).toEqual(['clk']);
    expect((m.items as { type: string }[]).map((i) => i.type)).toEqual(['decl', 'task']);
  });

  it('leaves a module unmarked and checks the end label', () => {
    expect(mods('module m; endmodule')[0].isInterface).toBeUndefined();
    expect(() => mods('interface a; endinterface : b')).toThrow(
      /endinterface label 'b' does not match interface 'a'/,
    );
  });

  it('parses interface ports beside ordinary ones', () => {
    const [m] = mods('module m (bus_if b, input logic go, other_if o, output logic y); endmodule');
    expect(m.ports).toMatchObject([
      { type: 'iface', iface: 'bus_if', name: 'b' },
      { type: 'ansi', dir: 'input', name: 'go' },
      { type: 'iface', iface: 'other_if', name: 'o' },
      { type: 'ansi', dir: 'output', name: 'y' },
    ]);
  });

  it('still reads `interface` as a plain name inside a module', () => {
    const [m] = mods("module m; wire interface; assign interface = 1'b1; endmodule");
    expect(JSON.stringify(m.items)).toContain('"interface"');
  });
});
