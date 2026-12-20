import { describe, expect, it } from 'vitest';
import {
  WRONG_TODAY_TABLE,
  generateParamSpec,
  minimizeParamCase,
  renderParamCase,
  runIcarusLines,
  runOursLines,
  runParamSpec,
} from '../src/gen-params.js';
import { hasIcarus } from '../src/run.js';

describe.skipIf(!hasIcarus())('parameter fuzzer harness (Phase 0)', () => {
  it('generates legal -g2005-sv Verilog across 40 seeds and minimizes failures', () => {
    let mismatches = 0;
    let minimized = false;
    for (let i = 0; i < 40; i++) {
      const spec = generateParamSpec(50_001 + i);
      const ivl = runIcarusLines(renderParamCase(spec));
      expect(ivl.length).toBeGreaterThanOrEqual(spec.params.length);
      const diff = runParamSpec(spec);
      if (diff) {
        mismatches++;
        if (!minimized && spec.params.length >= 4) {
          const shrunk = minimizeParamCase(spec);
          expect(shrunk.params.length).toBeLessThanOrEqual(spec.params.length);
          expect(runParamSpec(shrunk)).not.toBeNull();
          minimized = true;
        }
      }
    }
    // Phase 0 measurement: before Phase 2 lands, adversarial chains uncover mismatches
    expect(mismatches).toBeGreaterThan(0);
    expect(minimized).toBe(true);
  });

  it('catches all 7 rows of the "wrong today" table before Phase 2', () => {
    for (const row of WRONG_TODAY_TABLE) {
      const want = runIcarusLines(row.source);
      const got = runOursLines(row.source);
      expect(got, `expected ${row.id} to differ on pre-Phase-2 elaborator`).not.toEqual(want);
    }
  });
});
