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
import { expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import {
  emitMappedVerilog,
  MAPPED_PRIMITIVES,
  optimize,
  SynthError,
  synthesize,
  techmap,
  type TechmapOptions,
} from '../src/index.js';
import { hasIcarus } from '../../kernel/test/icarus.js';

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

export function checkMappedCorpus(opts: TechmapOptions = {}): void {
  const cases = [
    ...corpus.seeds.map((s) => ({ seed: s, signed: false })),
    ...corpus.sseeds.map((s) => ({ seed: s, signed: true })),
  ];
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
      const nl = optimize(synthesize(elaborate(parse(dut))));
      ports = nl.ports.map((p) => p.name);
      m = techmap(nl, opts);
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
    const sim = simulate(elaborate(parse(emitMappedVerilog(m) + '\n' + MAPPED_PRIMITIVES + tb)), o);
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
}
