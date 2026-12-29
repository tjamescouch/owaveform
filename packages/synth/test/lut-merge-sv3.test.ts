// D32 with names given up, over the SystemVerilog corpus. sv-tier5-synth.test.ts
// runs it with names kept.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { generateSv3 } from '../../../tools/diffuzz/src/gen-sv3.js';
import {
  emitMappedVerilog,
  MAPPED_PRIMITIVES,
  optimize,
  synthesize,
  techmap,
} from '../src/index.js';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';

describe('merging across names refines the fuzz designs', () => {
  it('SystemVerilog corpus, every netlist also run in Icarus', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const { sv3seeds } = JSON.parse(
      readFileSync(join(here, '..', '..', '..', 'tools', 'diffuzz', 'corpus.json'), 'utf8'),
    ) as { sv3seeds: number[] };
    for (const seed of sv3seeds) {
      const c = generateSv3(seed);
      const tb = c.tb.replace(/^.*\$dump(file|vars).*$/gm, '');
      const ref = simulate(elaborate(parse(`${c.pkgAndDut}\n${tb}`), 'tb')).output;
      expect(ref.length).toBe(20);
      const m = techmap(optimize(synthesize(elaborate(parse(c.pkgAndDut), 'dut'))), {
        keepNames: false,
      });
      const src = `${emitMappedVerilog(m)}\n${MAPPED_PRIMITIVES}\n${tb}`;
      expect(simulate(elaborate(parse(src), 'tb')).output, `sv3 seed ${seed}`).toEqual(ref);
      if (hasIcarus()) expect(runIcarus(src, '-g2001'), `sv3 seed ${seed} Icarus`).toEqual(ref);
    }
  });
});
