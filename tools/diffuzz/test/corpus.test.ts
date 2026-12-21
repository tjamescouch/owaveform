// Frozen-seed differential corpus vs Icarus (plan Phase 2). Each seed runs the
// generated design under Icarus (VCD) and under our kernel in both evaluator
// modes; values must agree at every change time on every dut signal.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from '../src/gen.js';
import { hasIcarus, runCase, runSv3Case, runWideCase } from '../src/run.js';

const here = dirname(fileURLToPath(import.meta.url));
const { seeds, xseeds, sseeds, svseeds, sv2seeds, sv3seeds, wseeds } = JSON.parse(
  readFileSync(join(here, '..', 'corpus.json'), 'utf8'),
) as {
  seeds: number[];
  xseeds: number[];
  sseeds: number[];
  svseeds: number[];
  sv2seeds: number[];
  sv3seeds: number[];
  wseeds: number[];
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

describe.skipIf(!hasIcarus())('diffuzz x-mode corpus vs Icarus (D13 stage C)', () => {
  for (let i = 0; i < xseeds.length; i += CHUNK) {
    const chunk = xseeds.slice(i, i + CHUNK);
    it(`x-seeds ${chunk[0]}\u2013${chunk[chunk.length - 1]}`, () => {
      for (const seed of chunk) {
        const mismatches = runCase(generate(seed, { x: true }));
        expect(
          mismatches,
          mismatches[0] &&
            `x-seed ${seed}: ${mismatches[0].signal} @t=${mismatches[0].time} ` +
              `ours=${mismatches[0].ours}/x${mismatches[0].oursX} ` +
              `icarus=${mismatches[0].icarus}/x${mismatches[0].icarusX} (${mismatches[0].mode})`,
        ).toEqual([]);
      }
    });
  }
});

describe.skipIf(!hasIcarus())('diffuzz SystemVerilog-mode corpus vs Icarus (SV stage 1)', () => {
  for (let i = 0; i < svseeds.length; i += CHUNK) {
    const chunk = svseeds.slice(i, i + CHUNK);
    it(`sv-seeds ${chunk[0]}\u2013${chunk[chunk.length - 1]}`, () => {
      for (const seed of chunk) {
        const mismatches = runCase(generate(seed, { sv: true }));
        expect(
          mismatches,
          mismatches[0] &&
            `sv-seed ${seed}: ${mismatches[0].signal} @t=${mismatches[0].time} ` +
              `ours=${mismatches[0].ours} icarus=${mismatches[0].icarus} (${mismatches[0].mode})`,
        ).toEqual([]);
      }
    });
  }
});

describe.skipIf(!hasIcarus())('diffuzz SystemVerilog-mode corpus vs Icarus (SV stage 2)', () => {
  for (let i = 0; i < sv2seeds.length; i += CHUNK) {
    const chunk = sv2seeds.slice(i, i + CHUNK);
    it(`sv2-seeds ${chunk[0]}\u2013${chunk[chunk.length - 1]}`, () => {
      for (const seed of chunk) {
        const mismatches = runCase(generate(seed, { sv: true }));
        expect(
          mismatches,
          mismatches[0] &&
            `sv2-seed ${seed}: ${mismatches[0].signal} @t=${mismatches[0].time} ` +
              `ours=${mismatches[0].ours} icarus=${mismatches[0].icarus} (${mismatches[0].mode})`,
        ).toEqual([]);
      }
    });
  }
});

describe.skipIf(!hasIcarus())(
  'diffuzz SystemVerilog-2012 corpus vs Icarus (SV Tiers 1-5, -g2012)',
  () => {
    for (let i = 0; i < sv3seeds.length; i += CHUNK) {
      const chunk = sv3seeds.slice(i, i + CHUNK);
      it(`sv3-seeds ${chunk[0]}\u2013${chunk[chunk.length - 1]}`, () => {
        for (const seed of chunk) {
          expect(runSv3Case(seed), `sv3-seed ${seed}`).toBeNull();
        }
      });
    }
  },
);

describe.skipIf(!hasIcarus())('diffuzz signed-mode corpus vs Icarus (ROADMAP stage 2)', () => {
  for (let i = 0; i < sseeds.length; i += CHUNK) {
    const chunk = sseeds.slice(i, i + CHUNK);
    it(`s-seeds ${chunk[0]}\u2013${chunk[chunk.length - 1]}`, () => {
      for (const seed of chunk) {
        const mismatches = runCase(generate(seed, { signed: true }));
        expect(
          mismatches,
          mismatches[0] &&
            `s-seed ${seed}: ${mismatches[0].signal} @t=${mismatches[0].time} ` +
              `ours=${mismatches[0].ours} icarus=${mismatches[0].icarus} (${mismatches[0].mode})`,
        ).toEqual([]);
      }
    });
  }
});

describe.skipIf(!hasIcarus())('diffuzz wide corpus vs Icarus, every bit (D22)', () => {
  for (let i = 0; i < wseeds.length; i += CHUNK) {
    const chunk = wseeds.slice(i, i + CHUNK);
    it(`w-seeds ${chunk[0]}\u2013${chunk[chunk.length - 1]}`, () => {
      for (const seed of chunk) expect(runWideCase(seed), `w-seed ${seed}`).toBeNull();
    });
  }
});
