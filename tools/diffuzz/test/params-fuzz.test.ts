import { describe, expect, it } from 'vitest';
import {
  WRONG_TODAY_TABLE,
  generateParamSpec,
  minimizeParamCase,
  runIcarusLines,
  runOursLines,
  runParamSpec,
} from '../src/gen-params.js';
import { hasIcarus } from '../src/run.js';

describe.skipIf(!hasIcarus())('parameter fuzzer blocking gate (D24, Phase 2)', () => {
  it('matches Icarus on all 7 rows of the "wrong today" table (closing F157 and F159)', () => {
    for (const row of WRONG_TODAY_TABLE) {
      const want = runIcarusLines(row.source);
      expect(runOursLines(row.source, false), `${row.id} (compiled)`).toEqual(want);
      expect(runOursLines(row.source, true), `${row.id} (interpreted)`).toEqual(want);
    }
  });

  it('matches Icarus across 100 fuzzed parameter-chain designs (params, generate, ranges, overrides, 64-bit wires)', () => {
    for (let i = 0; i < 100; i++) {
      const seed = (50_001 + i * 2654435761) >>> 0;
      const diff = runParamSpec(seed);
      if (diff) {
        const shrunk = minimizeParamCase(generateParamSpec(seed));
        const shrunkDiff = runParamSpec(shrunk) ?? diff;
        throw new Error(
          `parameter fuzzer mismatch on seed ${seed} (${shrunkDiff.label}):\n  ours  : ${shrunkDiff.ours}\n  icarus: ${shrunkDiff.icarus}\n${shrunkDiff.source}`,
        );
      }
    }
  });

  it('minimizer shrinks a synthetic multi-parameter failure to the minimal prefix and consumer', () => {
    const spec = generateParamSpec(50_007, { chainLen: 5 });
    const shrunk = minimizeParamCase(spec, (cand) => cand.params.length >= 2 && cand.useOverride);
    expect(shrunk.params).toHaveLength(2);
    expect(shrunk.useOverride).toBe(true);
    expect(shrunk.useWire64).toBe(false);
    expect(shrunk.useRange).toBe(false);
    expect(shrunk.useGen).toBe(false);
  });
});
