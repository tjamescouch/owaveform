/*
 * Cycle-based simulator ported unchanged from the prototype (Phase 0).
 * Semantics notes (deliberate simplifications, see SEMANTICS.md):
 * - 2-state simulation, no X/Z. Expressions evaluate in 32 bits and are
 *   masked to the LHS width on assignment and at sized literals / selects.
 * - Sequential blocks fire on posedge/negedge of listed signals; NBAs are
 *   shadow-committed after all blocks run. Blocking assigns are in-order.
 * - Continuous assigns settle to fixpoint each half-cycle (loop guard: 64).
 * - clk/rst are driven automatically; other inputs count cycles.
 * Replaced by the event-driven kernel in Phase 1 (D2).
 */
import type { Design, SimOptions, SimResult } from './types.js';
import { maskOf } from './eval.js';
import { runSeqBlocks, settleComb } from './exec.js';

export function simulate(design: Design, opts: SimOptions): SimResult {
  const cycles = opts.cycles || 64,
    resetCycles = opts.resetCycles == null ? 2 : opts.resetCycles;
  const clkName = ['clk', 'clock'].find((n) => design.signals.has(n));
  const rstName = ['rst', 'reset', 'rst_n', 'resetn'].find((n) => design.signals.has(n));
  const activeLow = rstName === 'rst_n' || rstName === 'resetn';
  const inputs = [...design.signals.entries()]
    .filter(([n, s]) => s.dir === 'input' && n !== clkName && n !== rstName)
    .map(([n]) => n);

  const trace = new Map<string, number[]>();
  for (const n of design.signals.keys()) trace.set(n, []);
  const sample = () => {
    for (const [n, s] of design.signals) trace.get(n)!.push(s.value);
  };
  const setSig = (n: string | undefined, v: number) => {
    if (n) design.signals.get(n)!.value = v >>> 0;
  };
  const warnings: string[] = [];

  for (const s of design.signals.values()) s.value = 0;
  setSig(clkName, 0);
  if (rstName) setSig(rstName, activeLow ? 0 : 1);
  for (const n of inputs) setSig(n, 0);
  if (rstName) runSeqBlocks(design, new Set([(activeLow ? 'negedge' : 'posedge') + ':' + rstName]));
  if (!settleComb(design)) warnings.push('combinational loop did not settle at t=0');
  sample();

  let oscillated = false;
  for (let cyc = 0; cyc < cycles; cyc++) {
    setSig(clkName, 1);
    runSeqBlocks(design, new Set(['posedge:' + (clkName || '')]));
    if (!settleComb(design)) oscillated = true;
    sample();
    setSig(clkName, 0);
    if (rstName && cyc + 1 >= resetCycles) setSig(rstName, activeLow ? 1 : 0);
    for (const n of inputs) {
      const s = design.signals.get(n)!;
      s.value = ((cyc + 1) & maskOf(s.width)) >>> 0;
    }
    runSeqBlocks(design, new Set(['negedge:' + (clkName || '')]));
    if (!settleComb(design)) oscillated = true;
    sample();
  }
  if (oscillated) warnings.push('combinational loop did not settle — values may be wrong');
  return { trace, clkName, rstName, inputs, warnings, steps: 1 + cycles * 2 };
}
