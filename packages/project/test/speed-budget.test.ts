import { describe, expect, it } from 'vitest';
import { Kernel } from '@owaveform/kernel';
import { compileProject, simulateProject } from '../src/index.js';
import { makeLargeProject } from '../../../tools/bench/src/project-fixture.js';

describe('G1.5 speed budget: 50 modules and >=3,000 signals', () => {
  it('loads, preprocesses, parses, elaborates, and initializes t=0 within budget', () => {
    const budgetMs = process.env.CI ? 2500 : 1000;
    const proj = makeLargeProject();

    const t0 = performance.now();
    const compiled = compileProject(proj);
    const kernel = new Kernel(compiled.design);
    kernel.runTimeStep();
    const elapsedMs = performance.now() - t0;

    expect(compiled.modules.size).toBe(50);
    expect(compiled.loadedFiles.length).toBe(51); // 50 .v files + 1 .vh header
    expect(compiled.design.signals.size).toBeGreaterThanOrEqual(3000);
    expect(kernel.warnings).toEqual([]);
    expect(elapsedMs).toBeLessThanOrEqual(budgetMs);

    const simRes = simulateProject(proj, { sim: { cycles: 8, resetCycles: 2 } });
    expect(simRes.sim.warnings).toEqual([]);
    expect(simRes.sim.changes.get('out_bus')?.length).toBeGreaterThan(1);
  });
});
