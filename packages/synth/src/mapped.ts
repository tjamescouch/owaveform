// Backends for the mapped (stage-4) netlist. One MappedNetlist, two
// spellings:
//
//   emitMappedVerilog -- structural Verilog over the OWF_LUT4 / OWF_FF /
//   OWF_MULT18 simulation primitives below, with the module's original word-level
//   ports, so the original testbench drives the mapped network unchanged
//   in our kernel and in Icarus. This is the stage-4 differential check.
//
//   emitMappedJson -- the same network as Yosys-format JSON over the
//   ECP5 primitives nextpnr-ecp5 places (LUT4, CCU2C, TRELLIS_FF,
//   MULT18X18D, DP16KD). The two
//   backends are generated from one data structure, so what simulates is
//   what gets placed; the primitive names and parameter spellings differ
//   because the simulators and nextpnr each have their own (D18).
import { carryInit, carryPins, type CarryBit } from './carry.js';
import type { MappedBram, MappedFf, MappedNetlist } from './techmap.js';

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

// CCU2C with INJECT1_x = "NO": rows 0..3 of each table double as the LUT2
// that supplies the carry when the bit does not propagate.
module OWF_CCU2 (input CIN, input A0, input B0, input C0, input D0,
  input A1, input B1, input C1, input D1, output S0, output S1, output COUT);
  parameter [15:0] INIT0 = 16'h0000;
  parameter [15:0] INIT1 = 16'h0000;
  wire [15:0] t0 = INIT0;
  wire [15:0] t1 = INIT1;
  wire [3:0] i0 = {D0, C0, B0, A0};
  wire [3:0] i1 = {D1, C1, B1, A1};
  wire [3:0] g0 = {2'b00, B0, A0};
  wire [3:0] g1 = {2'b00, B1, A1};
  wire p0 = t0[i0];
  wire p1 = t1[i1];
  wire mid = p0 ? CIN : t0[g0];
  assign S0 = p0 ^ CIN;
  assign S1 = p1 ^ mid;
  assign COUT = p1 ? mid : t1[g1];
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

// MULT18X18D with every register bypassed. The product is split into
// halves so the kernel stays on its fast 32-bit path: a 19-bit operand
// times 9 bits fits, a 36-bit product would evaluate with BigInt.
module OWF_MULT18 (input [17:0] A, input [17:0] B, output [17:0] PL, output [17:0] PH);
  parameter SIGNEDA = 0;
  parameter SIGNEDB = 0;
  wire signed [18:0] sa = {SIGNEDA ? A[17] : 1'b0, A};
  wire signed [9:0] blo = {1'b0, B[8:0]};
  wire signed [9:0] bhi = {SIGNEDB ? B[17] : 1'b0, B[17:9]};
  wire signed [28:0] lo = sa * blo;
  wire signed [28:0] hi = sa * bhi;
  wire signed [19:0] carry = lo >>> 9;
  wire signed [29:0] up = hi + carry;
  assign PL = {up[8:0], lo[8:0]};
  assign PH = up[26:9];
endmodule
`;

/** a chain cut into blocks of two bits; the carry runs from block to block */
function carryBlocks(m: MappedNetlist): { cin: number; bits: CarryBit[] }[] {
  return m.carries.flatMap((c) =>
    Array.from({ length: Math.ceil(c.bits.length / 2) }, (_, i) => ({
      cin: i === 0 ? c.cin : c.bits[2 * i - 1].co,
      bits: c.bits.slice(2 * i, 2 * i + 2),
    })),
  );
}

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

/** One block RAM as its own module, contents included. A read that meets a
 * write is undefined in the block, so the model returns every bit wrong:
 * a mapping that relied on it would fail its simulation (D21). */
function bramModule(name: string, b: MappedBram): string {
  const aw = b.ra.length;
  const words = 1 << aw;
  const lines = [
    `module ${name} (input CLK, input WE, input [${aw - 1}:0] WA, input [${b.unit - 1}:0] DI,`,
    `  input RE, input [${aw - 1}:0] RA, output reg [${b.unit - 1}:0] DO);`,
    `  parameter CLKINV = ${b.edge === 'negedge' ? 1 : 0};`,
    `  reg [${b.unit - 1}:0] mem [0:${words - 1}];`,
    `  wire ck = CLKINV ? ~CLK : CLK;`,
    `  integer i;`,
    `  initial begin`,
    `    DO = 0;`,
    `    for (i = 0; i < ${words}; i = i + 1) mem[i] = 0;`,
  ];
  b.init.forEach((v, i) => {
    if (v) lines.push(`    mem[${i}] = ${b.unit}'d${v};`);
  });
  lines.push(
    `  end`,
    `  always @(posedge ck) begin`,
    `    if (RE) DO <= (WE && WA == RA) ? ~mem[RA] : mem[RA];`,
    `    if (WE) mem[WA] <= DI;`,
    `  end`,
    `endmodule`,
  );
  return lines.join('\n') + '\n';
}

export function emitMappedVerilog(m: MappedNetlist): string {
  const portNames = new Set(m.ports.map((p) => p.name));
  const bp = freePrefix('b', portNames);
  const lutp = freePrefix('lut', portNames);
  const cyp = freePrefix('cy', portNames);
  const ffp = freePrefix('ff', portNames);
  const mulp = freePrefix('mul', portNames);
  const lowp = freePrefix('mlo', portNames);
  const highp = freePrefix('mhi', portNames);
  const ramp = freePrefix('ram', portNames);
  const rdp = freePrefix('rdo', portNames);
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
  const blocks = carryBlocks(m);
  for (const { cin, bits } of blocks) {
    mark(cin);
    for (const b of bits) [...carryPins(b), b.s].forEach(mark);
    if (bits.length === 2) mark(bits[1].co);
  }
  for (const f of m.ffs) {
    mark(f.q);
    mark(f.d);
    mark(f.clk);
    if (f.arst) mark(f.arst.lsr);
  }
  for (const u of m.muls) [...u.a, ...u.b, ...u.p].forEach(mark);
  for (const r of m.brams) {
    [r.clk, r.we, r.re, ...r.wa, ...r.di, ...r.ra, ...r.do].forEach(mark);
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

  blocks.forEach(({ cin, bits }, k) => {
    const conn = [`.CIN(${bitName(cin)})`];
    const inits: string[] = [];
    for (let i = 0; i < 2; i++) {
      const b = bits.at(i);
      const pins = b ? carryPins(b) : [];
      ['A', 'B', 'C'].forEach((p, j) => conn.push(`.${p}${i}(${bitName(pins[j] ?? 0)})`));
      conn.push(`.D${i}(1'b1)`);
      if (b) conn.push(`.S${i}(${bitName(b.s)})`);
      inits.push(`.INIT${i}(16'h${(b ? carryInit(b) : 0).toString(16).padStart(4, '0')})`);
    }
    if (bits.length === 2) conn.push(`.COUT(${bitName(bits[1].co)})`);
    lines.push(`  OWF_CCU2 #(${inits.join(', ')}) ${cyp}${k} (${conn.join(', ')});`);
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

  m.muls.forEach((_, k) => lines.push(`  wire [17:0] ${lowp}${k}, ${highp}${k};`));
  const vec = (bits: number[]): string => `{${[...bits].reverse().map(bitName).join(', ')}}`;
  m.muls.forEach((u, k) => {
    const ps = `.SIGNEDA(${u.signedA ? 1 : 0}), .SIGNEDB(${u.signedB ? 1 : 0})`;
    lines.push(
      `  OWF_MULT18 #(${ps}) ${mulp}${k} (.A(${vec(u.a)}), .B(${vec(u.b)}), ` +
        `.PL(${lowp}${k}), .PH(${highp}${k}));`,
    );
    // an output port connects to one signal, so the bits fan out here
    u.p.forEach((id, i) =>
      lines.push(`  assign ${bitName(id)} = ${i < 18 ? lowp : highp}${k}[${i % 18}];`),
    );
  });

  m.brams.forEach((r, k) => {
    lines.push(`  wire [${r.unit - 1}:0] ${rdp}${k};`);
    lines.push(
      `  ${m.name}_bram${k} ${ramp}${k} (.CLK(${bitName(r.clk)}), .WE(${bitName(r.we)}), ` +
        `.WA(${vec(r.wa)}), .DI(${vec(r.di)}), .RE(${bitName(r.re)}), .RA(${vec(r.ra)}), ` +
        `.DO(${rdp}${k}));`,
    );
    r.do.forEach((id, i) => lines.push(`  assign ${bitName(id)} = ${rdp}${k}[${i}];`));
  });

  lines.push('endmodule');
  const rams = m.brams.map((r, k) => '\n' + bramModule(`${m.name}_bram${k}`, r));
  return lines.join('\n') + '\n' + rams.join('');
}

/** INITVAL_00..3F of a DP16KD: each 320-bit string (MSB first) holds
 * sixteen 18-bit cells, every cell in the low bits of a 20-bit field. A
 * 9-bit-wide port sees two words per cell, the even one low. */
export function bramInit(r: MappedBram): Record<string, string> {
  const out: Record<string, string> = {};
  const cell = (i: number): number =>
    r.unit === 18 ? (r.init[i] ?? 0) : (r.init[2 * i] ?? 0) + (r.init[2 * i + 1] ?? 0) * 512;
  for (let row = 0; row < 64; row++) {
    let bits = '';
    for (let i = 15; i >= 0; i--)
      bits += cell(row * 16 + i)
        .toString(2)
        .padStart(20, '0');
    out[`INITVAL_${row.toString(16).toUpperCase().padStart(2, '0')}`] = bits;
  }
  return out;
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

  carryBlocks(m).forEach(({ cin, bits }, k) => {
    const parameters: Record<string, string | number> = { INJECT1_0: 'NO', INJECT1_1: 'NO' };
    const connections: Record<string, JsonBit[]> = { CIN: [jb(cin)] };
    const dirs: Record<string, string> = { CIN: 'input' };
    const pin = (name: string, dir: string, bit: JsonBit): void => {
      connections[name] = [bit];
      dirs[name] = dir;
    };
    for (let i = 0; i < 2; i++) {
      const b = bits.at(i);
      const pins = b ? carryPins(b) : [];
      ['A', 'B', 'C'].forEach((p, j) => pin(`${p}${i}`, 'input', jb(pins[j] ?? 0)));
      pin(`D${i}`, 'input', '1');
      if (b) pin(`S${i}`, 'output', jb(b.s));
      parameters[`INIT${i}`] = b ? carryInit(b) : 0;
    }
    if (bits.length === 2) pin('COUT', 'output', jb(bits[1].co));
    cells[`cy${k}`] = {
      hide_name: 1,
      type: 'CCU2C',
      parameters,
      port_directions: dirs,
      connections,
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

  m.muls.forEach((u, k) => {
    // SOURCEA/B = 0 takes the parallel inputs rather than the shift chain
    const conn: Record<string, JsonBit[]> = {
      SIGNEDA: [u.signedA ? '1' : '0'],
      SIGNEDB: [u.signedB ? '1' : '0'],
      SOURCEA: ['0'],
      SOURCEB: ['0'],
    };
    u.a.forEach((id, i) => (conn[`A${i}`] = [jb(id)]));
    u.b.forEach((id, i) => (conn[`B${i}`] = [jb(id)]));
    for (let i = 0; i < 18; i++) conn[`C${i}`] = ['0'];
    const dirs: Record<string, string> = {};
    for (const n of Object.keys(conn)) dirs[n] = 'input';
    u.p.forEach((id, i) => {
      conn[`P${i}`] = [jb(id)];
      dirs[`P${i}`] = 'output';
    });
    cells[`mul${k}`] = {
      hide_name: 1,
      type: 'MULT18X18D',
      // the defaults, spelled out: no input, pipeline or output register
      parameters: {
        REG_INPUTA_CLK: 'NONE',
        REG_INPUTB_CLK: 'NONE',
        REG_INPUTC_CLK: 'NONE',
        REG_PIPELINE_CLK: 'NONE',
        REG_OUTPUT_CLK: 'NONE',
      },
      port_directions: dirs,
      connections: conn,
    };
  });

  m.brams.forEach((r, k) => {
    const conn: Record<string, JsonBit[]> = {
      CLKA: [jb(r.clk)],
      CLKB: [jb(r.clk)],
      CEA: ['1'],
      CEB: [jb(r.re)],
      OCEA: ['1'],
      OCEB: ['1'],
      WEA: [jb(r.we)],
      WEB: ['0'],
      RSTA: ['0'],
      RSTB: ['0'],
    };
    for (const p of ['A', 'B']) for (let i = 0; i < 3; i++) conn[`CS${p}${i}`] = ['0'];
    // the address is left-justified in 14 bits; at 18 bits wide the two
    // lowest pins of the write port are byte enables
    const pins = (a: number[], low: JsonBit): JsonBit[] =>
      r.unit === 18 ? [low, low, '0', '0', ...a.map(jb)] : ['0', '0', '0', ...a.map(jb)];
    pins(r.wa, '1').forEach((b, i) => (conn[`ADA${i}`] = [b]));
    pins(r.ra, '0').forEach((b, i) => (conn[`ADB${i}`] = [b]));
    for (let i = 0; i < 18; i++) {
      conn[`DIA${i}`] = [i < r.unit ? jb(r.di[i]) : '0'];
      conn[`DIB${i}`] = ['0'];
    }
    const dirs: Record<string, string> = {};
    for (const n of Object.keys(conn)) dirs[n] = 'input';
    r.do.forEach((id, i) => {
      conn[`DOB${i}`] = [jb(id)];
      dirs[`DOB${i}`] = 'output';
    });
    const mux = r.edge === 'negedge';
    cells[`ram${k}`] = {
      hide_name: 1,
      type: 'DP16KD',
      parameters: {
        DATA_WIDTH_A: r.unit,
        DATA_WIDTH_B: r.unit,
        REGMODE_A: 'NOREG',
        REGMODE_B: 'NOREG',
        RESETMODE: 'ASYNC',
        ASYNC_RESET_RELEASE: 'ASYNC',
        CSDECODE_A: '0b000',
        CSDECODE_B: '0b000',
        CLKAMUX: mux ? 'INV' : 'CLKA',
        CLKBMUX: mux ? 'INV' : 'CLKB',
        WRITEMODE_A: 'NORMAL',
        WRITEMODE_B: 'NORMAL',
        GSR: 'DISABLED',
        ...bramInit(r),
      },
      port_directions: dirs,
      connections: conn,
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
