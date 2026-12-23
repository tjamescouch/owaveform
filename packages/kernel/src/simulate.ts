/*
 * Top-level simulation wrapper over the event kernel.
 *
 * Two modes:
 * - auto (no initial/free-running blocks): clk toggles every time unit
 *   (posedge at odd times), rst/rst_n asserts for `resetCycles` cycles, other
 *   top-level inputs count cycles — the Phase 0 implicit testbench, one time
 *   unit per half-cycle.
 * - testbench (any initial / `always #n` block): the design drives itself;
 *   clk/rst are still auto-driven when present and never written anywhere in
 *   the design or testbench (processes, tasks, continuous assigns, instances).
 *   Ends at $finish or maxTime.
 */
import type { Design, SimOptions, SimResult, SimSignal } from './types.js';
import { Kernel } from './kernel.js';
import { collectLValueWrites, collectWrites } from './elaborate.js';

export function simulate(design: Design, opts: SimOptions = {}): SimResult {
  const cycles = opts.cycles || 64;
  const resetCycles = opts.resetCycles == null ? 2 : opts.resetCycles;

  const kernel = new Kernel(design, { interpret: opts.interpret });

  const clkName = ['clk', 'clock'].find((n) => design.signals.has(n));
  const rstName = ['rst', 'reset', 'rst_n', 'resetn'].find((n) => design.signals.has(n));
  const activeLow = rstName === 'rst_n' || rstName === 'resetn';
  const inputs = [...design.signals.entries()]
    .filter(([n, s]) => s.dir === 'input' && !n.includes('.') && n !== clkName && n !== rstName)
    .map(([n]) => n);

  const tbWrites = new Set<string>();
  let hasTB = false;
  for (const p of design.processes) {
    if (p.kind === 'initial' || p.kind === 'freerun') {
      hasTB = true;
    }
    collectWrites(p.body, tbWrites, design);
  }
  for (const a of design.assigns) {
    collectLValueWrites(a.lv, tbWrites);
  }

  const S = kernel.S;
  if (rstName && !tbWrites.has(rstName)) {
    kernel.addNativeProcess(function* () {
      kernel.writeSignal(S[rstName], activeLow ? 0 : 1);
      yield 2 * resetCycles;
      kernel.writeSignal(S[rstName], activeLow ? 1 : 0);
    });
  }
  if (!hasTB) {
    kernel.addNativeProcess(function* () {
      for (const n of inputs) kernel.writeSignal(S[n], 0);
      for (;;) {
        yield 2;
        for (const n of inputs) kernel.writeSignal(S[n], kernel.time / 2);
      }
    });
  }
  if (clkName && !tbWrites.has(clkName)) {
    kernel.addNativeProcess(function* () {
      kernel.writeSignal(S[clkName], 0);
      for (;;) {
        yield 1;
        kernel.writeSignal(S[clkName], S[clkName].value ^ 1);
      }
    });
  }

  const maxTime = opts.maxTime ?? (hasTB ? 10_000 : 2 * cycles);
  const endTime = kernel.run(maxTime);
  const steps = endTime + 1;

  if (hasTB && !kernel.finished && endTime === maxTime && opts.maxTime == null) {
    kernel.warnings.push(`testbench still running at t=${maxTime} — stopped (no $finish?)`);
  }

  // a testbench-driven clock that ends x has almost certainly never been
  // initialized — the whole design silently freezes (D13); say so
  if (clkName && tbWrites.has(clkName) && (S[clkName].xmask & 1) !== 0) {
    kernel.warnings.push(
      `clock '${clkName}' is x at the end of simulation — initialize it in your testbench (initial ${clkName} = 0;)`,
    );
  }

  // dense per-time-unit trace (viewer compat) from the change lists
  const trace = new Map<string, number[]>();
  for (const name of design.order) {
    const arr = new Array<number>(steps);
    const ch = kernel.changes.get(name) ?? [];
    let v = 0,
      ci = 0;
    for (let t = 0; t < steps; t++) {
      while (ci < ch.length && ch[ci][0] <= t) v = ch[ci++][1];
      arr[t] = v;
    }
    trace.set(name, arr);
  }

  const signals: SimSignal[] = design.order.map((name) => {
    const sig = design.signals.get(name)!;
    return {
      name,
      width: sig.width,
      ...(sig.lsb ? { lsb: sig.lsb } : {}),
      signed: sig.signed,
    };
  });

  const result: SimResult = {
    signals,
    trace,
    changes: kernel.changes,
    clkName,
    rstName,
    inputs,
    warnings: kernel.warnings,
    output: kernel.output,
    steps,
    endTime,
    finished: kernel.finished,
    toJSON() {
      return {
        ...result,
        trace: Object.fromEntries(result.trace),
        changes: Object.fromEntries(result.changes),
      };
    },
  };
  // not a field of the data: spreading or listing the result leaves it out
  Object.defineProperty(result, 'toJSON', { enumerable: false });
  return result;
}
