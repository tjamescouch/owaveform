// Backends for the mapped (stage-4) netlist. One MappedNetlist, two
// spellings:
//
//   emitMappedVerilog -- structural Verilog over the OWF_LUT4 / OWF_FF
//   simulation primitives below, with the module's original word-level
//   ports, so the original testbench drives the mapped network unchanged
//   in our kernel and in Icarus. This is the stage-4 differential check.
//
//   emitMappedJson -- the same network as Yosys-format JSON over the
//   ECP5 primitives nextpnr-ecp5 places (LUT4, TRELLIS_FF). The two
//   backends are generated from one data structure, so what simulates is
//   what gets placed; the primitive names and parameter spellings differ
//   because the simulators and nextpnr each have their own (D18).
import type { MappedFf, MappedNetlist } from './techmap.js';

/** Simulation models for the mapped primitives, appended to the emitted
 * structural Verilog. OWF_LUT4 ignores unused high inputs (they are tied
 * low and the INIT rows agree); OWF_FF covers exactly the configurations
 * the mapper emits: posedge/negedge clock, optional async set/reset to a
 * constant bit. */
export const MAPPED_PRIMITIVES = `
module OWF_LUT4 (input A, input B, input C, input D, output Z);
  parameter [15:0] INIT = 16'h0000;
  wire [15:0] tt = INIT;
  wire [3:0] idx = {D, C, B, A};
  assign Z = tt[idx];
endmodule

module OWF_FF (input CLK, input LSR, input DI, output reg Q);
  parameter CLKINV = 0;   // 1: negedge clock
  parameter HASLSR = 0;   // 1: async load while LSR active
  parameter LSRINV = 0;   // 1: LSR is active low
  parameter SET = 0;      // async load value
  // ECP5's GSR drives every flop to its REGSET value at configuration,
  // so the model powers up there too (the JSON backend's REGSET mirrors
  // SET). Without this, pre-reset x cycles through the LUT network
  // forever, which no configured FPGA exhibits (D18).
  initial Q = (SET != 0);
  wire ck = CLKINV ? ~CLK : CLK;
  wire sr = HASLSR ? (LSRINV ? ~LSR : LSR) : 1'b0;
  always @(posedge ck or posedge sr)
    if (sr) Q <= (SET != 0);
    else Q <= DI;
endmodule
`;

function freePrefix(base: string, names: Set<string>): string {
  // a prefix is free when no port spells prefix + digits (F28)
  let p = base;
  for (;;) {
    const re = new RegExp(`^${p}\\d+$`);
    let clash = false;
    for (const n of names) if (re.test(n)) clash = true;
    if (!clash) return p;
    p = '_' + p;
  }
}

export function emitMappedVerilog(m: MappedNetlist): string {
  const portNames = new Set(m.ports.map((p) => p.name));
  const bp = freePrefix('b', portNames);
  const lutp = freePrefix('lut', portNames);
  const ffp = freePrefix('ff', portNames);
  const bitName = (id: number): string => {
    if (id === 0) return "1'b0";
    if (id === 1) return "1'b1";
    return `${bp}${id}`;
  };
  const lines: string[] = [];
  lines.push(`module ${m.name}(${m.ports.map((p) => p.name).join(', ')});`);
  for (const p of m.ports) {
    const r = p.width > 1 ? `[${p.width - 1}:0] ` : '';
    lines.push(`  ${p.dir} ${p.signed ? 'signed ' : ''}${r}${p.name};`);
  }
  // every non-constant bit is a scalar wire
  const used = new Set<number>();
  const mark = (id: number): void => {
    if (id > 1) used.add(id);
  };
  for (const l of m.luts) {
    mark(l.out);
    l.ins.forEach(mark);
  }
  for (const f of m.ffs) {
    mark(f.q);
    mark(f.d);
    mark(f.clk);
    if (f.arst) mark(f.arst.lsr);
  }
  for (const bits of m.portBits.values()) bits.forEach(mark);
  for (const id of [...used].sort((x, y) => x - y)) lines.push(`  wire ${bp}${id};`);

  for (const p of m.ports) {
    const bits = m.portBits.get(p.name) ?? [];
    bits.forEach((id, i) => {
      const sel = p.width > 1 ? `${p.name}[${i}]` : p.name;
      if (p.dir === 'input') lines.push(`  assign ${bitName(id)} = ${sel};`);
      else lines.push(`  assign ${sel} = ${bitName(id)};`);
    });
  }

  m.luts.forEach((l, k) => {
    const ins = [0, 1, 2, 3].map((i) => (i < l.ins.length ? bitName(l.ins[i]) : "1'b0"));
    // expand the truth table to 4 address bits; tied-low unused inputs
    // make the high rows unreachable, but keep them consistent anyway
    let init = 0;
    for (let row = 0; row < 16; row++) {
      const base = row & ((1 << l.ins.length) - 1);
      if ((l.init >> base) & 1) init |= 1 << row;
    }
    const hex = init.toString(16).padStart(4, '0');
    lines.push(
      `  OWF_LUT4 #(.INIT(16'h${hex})) ${lutp}${k} (.A(${ins[0]}), .B(${ins[1]}), ` +
        `.C(${ins[2]}), .D(${ins[3]}), .Z(${bitName(l.out)}));`,
    );
  });

  m.ffs.forEach((f, k) => {
    const ps: string[] = [];
    if (f.edge === 'negedge') ps.push('.CLKINV(1)');
    if (f.arst) {
      ps.push('.HASLSR(1)');
      if (f.arst.inv) ps.push('.LSRINV(1)');
      if (f.arst.value) ps.push('.SET(1)');
    }
    const params = ps.length ? ` #(${ps.join(', ')})` : '';
    const lsr = f.arst ? bitName(f.arst.lsr) : "1'b0";
    lines.push(
      `  OWF_FF${params} ${ffp}${k} (.CLK(${bitName(f.clk)}), .LSR(${lsr}), ` +
        `.DI(${bitName(f.d)}), .Q(${bitName(f.q)}));`,
    );
  });

  lines.push('endmodule');
  return lines.join('\n') + '\n';
}

/** Yosys-JSON over ECP5 primitives, for nextpnr-ecp5. Net numbering is the
 * mapper's own bit ids; constants are the JSON constant bits "0"/"1". */
export function emitMappedJson(m: MappedNetlist): string {
  type JsonBit = number | '0' | '1';
  const jb = (id: number): JsonBit => (id === 0 ? '0' : id === 1 ? '1' : id);

  const ports: Record<string, { direction: string; bits: JsonBit[] }> = {};
  for (const p of m.ports) {
    const bits = (m.portBits.get(p.name) ?? []).map(jb);
    ports[p.name] = { direction: p.dir === 'input' ? 'input' : 'output', bits };
  }

  const cells: Record<string, object> = {};
  m.luts.forEach((l, k) => {
    let init = 0;
    for (let row = 0; row < 16; row++) {
      const base = row & ((1 << l.ins.length) - 1);
      if ((l.init >> base) & 1) init |= 1 << row;
    }
    const conn: Record<string, JsonBit[]> = { Z: [jb(l.out)] };
    const names = ['A', 'B', 'C', 'D'];
    names.forEach((n, i) => {
      conn[n] = [i < l.ins.length ? jb(l.ins[i]) : '0'];
    });
    cells[`lut${k}`] = {
      hide_name: 1,
      type: 'LUT4',
      parameters: { INIT: init },
      port_directions: { A: 'input', B: 'input', C: 'input', D: 'input', Z: 'output' },
      connections: conn,
    };
  });

  m.ffs.forEach((f, k) => {
    const params: Record<string, string> = {
      GSR: 'DISABLED',
      CEMUX: '1 ', // trailing space: Yosys JSON strings of 0/1 digits read as numbers (F27)
      CLKMUX: f.edge === 'negedge' ? 'INV' : 'CLK',
      LSRMUX: f.arst?.inv ? 'INV' : 'LSR',
      SRMODE: f.arst ? 'ASYNC' : 'LSR_OVER_CE',
      REGSET: f.arst?.value ? 'SET' : 'RESET',
    };
    cells[`ff${k}`] = {
      hide_name: 1,
      type: 'TRELLIS_FF',
      parameters: params,
      port_directions: { CLK: 'input', LSR: 'input', CE: 'input', DI: 'input', Q: 'output' },
      connections: {
        CLK: [jb(f.clk)],
        LSR: [f.arst ? jb(f.arst.lsr) : '0'],
        CE: ['1'],
        DI: [jb(f.d)],
        Q: [jb(f.q)],
      },
    };
  });

  const netnames: Record<string, { bits: JsonBit[]; hide_name: number }> = {};
  for (const p of m.ports)
    netnames[p.name] = { bits: (m.portBits.get(p.name) ?? []).map(jb), hide_name: 0 };

  const doc = {
    creator: 'owaveform synth (stage 4 techmap)',
    modules: {
      [m.name]: {
        attributes: { top: 1 },
        ports,
        cells,
        netnames,
      },
    },
  };
  return JSON.stringify(doc, null, 1) + '\n';
}
