// Frozen-seed differential corpus vs Icarus (plan Phase 2). Each seed runs the
// generated design under Icarus (VCD) and under our kernel in both evaluator
// modes; values must agree at every change time on every dut signal.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasIcarus, runCase } from '../src/run.js';

const here = dirname(fileURLToPath(import.meta.url));
const { seeds } = JSON.parse(readFileSync(join(here, '..', 'corpus.json'), 'utf8')) as {
  seeds: number[];
};

const CHUNK = 25;

describe.skipIf(!hasIcarus())('diffuzz corpus vs Icarus', () => {
  for (let i = 0; i < seeds.length; i += CHUNK) {
    const chunk = seeds.slice(i, i + CHUNK);
    it(`seeds ${chunk[0]}–${chunk[chunk.length - 1]}`, () => {
      for (const seed of chunk) {
        const mismatches = runCase(seed);
        expect(
          mismatches,
          mismatches[0] &&
            `seed ${seed}: ${mismatches[0].signal} @t=${mismatches[0].time} ` +
              `ours=${mismatches[0].ours} icarus=${mismatches[0].icarus} (${mismatches[0].mode})`,
        ).toEqual([]);
      }
    });
  }
});
