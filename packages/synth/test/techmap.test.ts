// ROADMAP stage 4: synthesize -> optimize -> techmap -> emit structural
// LUT4/FF Verilog must reproduce the original design's output bit-for-bit,
// original testbench unchanged -- in our kernel, and in Icarus when it is
// installed. Designs outside the subset (asynchronous memory reads, division) must
// refuse loudly, never map silently wrong.
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import {
  synthesize,
  optimize,
  techmap,
  emitMappedVerilog,
  emitMappedJson,
  MAPPED_PRIMITIVES,
  SynthError,
} from '../src/index.js';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';
import { fixtures, type Fixture } from './fixtures.js';

function mappedSource(f: Fixture): { src: string; luts: number; ffs: number } {
  const nl = optimize(synthesize(elaborate(parse(f.dut))));
  const m = techmap(nl);
  return {
    src: emitMappedVerilog(m) + '\n' + MAPPED_PRIMITIVES,
    luts: m.luts.length,
    ffs: m.ffs.length,
  };
}

function inSubset(f: Fixture): boolean {
  try {
    techmap(optimize(synthesize(elaborate(parse(f.dut)))));
    return true;
  } catch (e) {
    if (e instanceof SynthError) return false;
    throw e;
  }
}

const subset = fixtures.filter(inSubset);
const outside = fixtures.filter((f) => !inSubset(f));

describe('techmap: mapped network simulates bit-identically (kernel)', () => {
  it('covers a meaningful share of the fixture corpus', () => {
    // asynchronous reads and division sit outside; everything else must map
    expect(subset.length).toBeGreaterThanOrEqual(Math.floor(fixtures.length / 2));
  });

  for (const f of subset) {
    it(f.name, () => {
      const o = { cycles: 9000, ...f.opts };
      const ref = simulate(elaborate(parse(f.dut + '\n' + f.tb)), o).output;
      const { src } = mappedSource(f);
      const sim = simulate(elaborate(parse(src + '\n' + f.tb)), o).output;
      expect(sim).toEqual(ref);
      expect(ref.length).toBeGreaterThan(0);
    });
  }

  for (const f of outside) {
    it(`${f.name} refuses loudly`, () => {
      expect(() => techmap(optimize(synthesize(elaborate(parse(f.dut)))))).toThrow(SynthError);
    });
  }
});

describe('techmap: JSON backend', () => {
  it('emits well-formed yosys JSON mirroring the mapped network', () => {
    const f = subset[0];
    const nl = optimize(synthesize(elaborate(parse(f.dut))));
    const m = techmap(nl);
    const doc = JSON.parse(emitMappedJson(m));
    const mod = doc.modules[m.name];
    expect(mod.attributes.top).toBe(1);
    type JCell = {
      type: string;
      parameters: Record<string, unknown>;
      connections: Record<string, (number | string)[]>;
    };
    const cells = Object.values(mod.cells) as JCell[];
    const jluts = cells.filter((c) => c.type === 'LUT4');
    const jffs = cells.filter((c) => c.type === 'TRELLIS_FF');
    expect(jluts.length).toBe(m.luts.length);
    expect(jffs.length).toBe(m.ffs.length);
    // each LUT carries its truth table and its exact input nets (F31)
    const jbit = (id: number): number | string => (id === 0 ? '0' : id === 1 ? '1' : id);
    const expand = (l: { init: number; ins: number[] }): number => {
      // the emitters expand the table to 4 address bits (unused tied 0)
      let init = 0;
      for (let row = 0; row < 16; row++) {
        const base = row & ((1 << l.ins.length) - 1);
        if ((l.init >> base) & 1) init |= 1 << row;
      }
      return init;
    };
    m.luts.forEach((l, k) => {
      const c = (mod.cells as Record<string, JCell>)['lut' + k];
      expect(c.parameters.INIT).toBe(expand(l));
      const ins = [0, 1, 2, 3].map((i) => (i < l.ins.length ? jbit(l.ins[i]) : '0'));
      expect(c.connections.A).toEqual([ins[0]]);
      expect(c.connections.B).toEqual([ins[1]]);
      expect(c.connections.C).toEqual([ins[2]]);
      expect(c.connections.D).toEqual([ins[3]]);
      expect(c.connections.Z).toEqual([jbit(l.out)]);
    });
    m.ffs.forEach((f, k) => {
      const c = (mod.cells as Record<string, JCell>)['ff' + k];
      expect(c.connections.DI).toEqual([jbit(f.d)]);
      expect(c.connections.Q).toEqual([jbit(f.q)]);
      expect(c.connections.CLK).toEqual([jbit(f.clk)]);
      expect(c.connections.LSR).toEqual([f.arst ? jbit(f.arst.lsr) : '0']);
      expect(c.parameters.REGSET).toBe(f.arst?.value ? 'SET' : 'RESET');
      expect(c.parameters.CEMUX).toBe('1 ');
      expect(c.parameters.CLKMUX).toBe(f.edge === 'negedge' ? 'INV' : 'CLK');
      expect(c.parameters.LSRMUX).toBe(f.arst?.inv ? 'INV' : 'LSR');
      expect(c.parameters.SRMODE).toBe(f.arst ? 'ASYNC' : 'LSR_OVER_CE');
    });
    for (const p of m.ports)
      expect(mod.ports[p.name].bits.length).toBe(m.portBits.get(p.name)!.length);
  });

  it('wires flop clock and async reset through to the JSON (F31)', () => {
    const dut = `module m(input clk, input rst, input [3:0] d, output reg [3:0] q);
  always @(posedge clk or posedge rst) if (rst) q <= 4'd9; else q <= q + d;
endmodule`;
    const m = techmap(optimize(synthesize(elaborate(parse(dut)))));
    const doc = JSON.parse(emitMappedJson(m));
    const mod = doc.modules[m.name];
    type JCell = {
      type: string;
      parameters: Record<string, unknown>;
      connections: Record<string, (number | string)[]>;
    };
    const ffs = Object.values(mod.cells as Record<string, JCell>).filter(
      (c) => c.type === 'TRELLIS_FF',
    );
    expect(ffs.length).toBe(4);
    const clkBit = mod.ports.clk.bits[0];
    const rstBit = mod.ports.rst.bits[0];
    const regset: string[] = [];
    for (const c of ffs) {
      expect(c.connections.CLK).toEqual([clkBit]);
      expect(c.connections.LSR).toEqual([rstBit]);
      expect(c.parameters.SRMODE).toBe('ASYNC');
      expect(c.parameters.CLKMUX).toBe('CLK');
      expect(c.parameters.LSRMUX).toBe('LSR');
      regset.push(c.parameters.REGSET as string);
    }
    // the reset value 4'd9 = 1001: two SET bits, two RESET bits
    expect(regset.filter((r) => r === 'SET').length).toBe(2);
    expect(regset.filter((r) => r === 'RESET').length).toBe(2);
  });

  it('a negative-edge clock and active-low reset set the MUX fields (F31)', () => {
    // every other JSON test design clocks posedge with an active-high
    // reset, so a backend that always wrote CLKMUX=CLK and LSRMUX=LSR
    // still passed; this one fails it
    const dut = `module m(input clk, input rst_n, input [1:0] d, output reg [1:0] q);
  always @(negedge clk or negedge rst_n) if (!rst_n) q <= 2'd0; else q <= d;
endmodule`;
    const m = techmap(optimize(synthesize(elaborate(parse(dut)))));
    const doc = JSON.parse(emitMappedJson(m));
    const mod = doc.modules[m.name];
    type JCell = {
      type: string;
      parameters: Record<string, unknown>;
      connections: Record<string, (number | string)[]>;
    };
    const ffs = Object.values(mod.cells as Record<string, JCell>).filter(
      (c) => c.type === 'TRELLIS_FF',
    );
    expect(ffs.length).toBe(2);
    for (const c of ffs) {
      expect(c.parameters.CLKMUX).toBe('INV');
      expect(c.parameters.LSRMUX).toBe('INV');
      expect(c.parameters.SRMODE).toBe('ASYNC');
    }
  });
});

describe.runIf(hasIcarus())('techmap: Icarus referees the mapped network', () => {
  for (const f of subset) {
    it(f.name, async () => {
      const { src } = mappedSource(f);
      const ours = simulate(elaborate(parse(src + '\n' + f.tb)), {
        cycles: 9000,
        ...f.opts,
      }).output;
      const icarus = await runIcarus(src + '\n' + f.tb);
      expect(ours).toEqual(icarus);
    });
  }
});

// Fuzzed refinement: mapped networks against the frozen diffuzz corpora.
// Mapped flops power up at REGSET (as a configured ECP5 does), while RTL
// regs start x, so the relation is refinement, not identity: wherever the
// original RTL's trace is defined (no x bits), the mapped trace must carry
// exactly the same bits at the same times; x bits constrain nothing.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from '../../../tools/diffuzz/src/gen.js';
import { runCase } from '../../../tools/diffuzz/src/run.js';
import { optimize as optimizePass, synthesize as synthFn } from '../src/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(
  readFileSync(join(here, '..', '..', '..', 'tools', 'diffuzz', 'corpus.json'), 'utf8'),
) as { seeds: number[]; sseeds: number[] };

type Change = [number, number, number?];

function valueAt(changes: Change[], t: number): { v: number; x: number } | null {
  let last: { v: number; x: number } | null = null;
  for (const [time, v, x] of changes) {
    if (time > t) break;
    last = { v, x: x ?? 0 };
  }
  return last;
}

function dutAndTb(source: string): [string, string] {
  const cut = source.indexOf('endmodule') + 'endmodule'.length;
  return [source.slice(0, cut), source.slice(cut)];
}

describe('techmap refines diffuzz designs (defined bits identical)', () => {
  const cases = [
    ...corpus.seeds.map((s) => ({ seed: s, signed: false })),
    ...corpus.sseeds.map((s) => ({ seed: s, signed: true })),
  ];
  it('plain and signed corpora', () => {
    let mapped = 0;
    let skipped = 0;
    let comparedBits = 0;
    let blocks = 0;
    const withIcarus = hasIcarus();
    for (const { seed, signed } of cases) {
      const g = generate(seed, { signed });
      const [dut, tb] = dutAndTb(g.source);
      let m;
      let ports: string[];
      try {
        const nl = optimizePass(synthFn(elaborate(parse(dut))));
        ports = nl.ports.map((p) => p.name);
        m = techmap(nl);
      } catch (e) {
        if (e instanceof SynthError) {
          skipped++;
          continue;
        }
        throw e;
      }
      mapped++;
      blocks += m.muls.length;
      // the kernel's run of the mapped network, refereed by Icarus
      if (withIcarus) {
        const source = emitMappedVerilog(m) + '\n' + MAPPED_PRIMITIVES + tb;
        const signals = g.signals.filter((n) => ports.includes(n.split('.').pop() ?? n));
        expect(runCase({ ...g, source, signals }), `seed ${seed} in Icarus`).toEqual([]);
      }
      const o = { maxTime: g.endTime + 4 };
      const orig = simulate(elaborate(parse(g.source)), o);
      const sim = simulate(
        elaborate(parse(emitMappedVerilog(m) + '\n' + MAPPED_PRIMITIVES + tb)),
        o,
      );
      for (const sig of g.signals) {
        const leaf = sig.split('.').pop() ?? sig;
        if (!ports.includes(leaf)) continue; // internal names do not survive mapping
        const a = orig.changes.get(sig) ?? [];
        const b = sim.changes.get(sig) ?? [];
        const times = [...new Set([...a, ...b].map((c) => c[0]))].sort((x, y) => x - y);
        for (const t of times) {
          const va = valueAt(a, t);
          const vb = valueAt(b, t);
          if (!va) continue;
          const defined = ~va.x;
          if (defined === 0) continue;
          // the corpus drives every input, so a mapped x where the
          // original is defined is a violation, not a skip (F31)
          const violation =
            vb === undefined
              ? defined
              : ((((vb.v ^ va.v) & defined) | (vb.x & defined)) & 0xffffffff) >>> 0;
          expect(violation, `seed ${seed} ${signed ? 'signed' : 'plain'} ${sig} @${t}`).toBe(0);
          comparedBits++;
        }
      }
    }
    expect(mapped).toBeGreaterThan(cases.length / 2);
    expect(comparedBits).toBeGreaterThan(500);
    expect(blocks).toBeGreaterThan(10); // the corpus exercises MULT18X18D too
  });
});
