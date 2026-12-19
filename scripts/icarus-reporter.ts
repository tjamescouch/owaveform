// Says, at the end of a run without Icarus Verilog, what that run left out.
// (In CI a missing Icarus is an error instead: see packages/kernel/test/icarus.ts.)
import type { Reporter } from 'vitest/reporters';
import { spawnSync } from 'node:child_process';

type Task = { type: string; mode: string; tasks?: Task[] };

const skipped = (tasks: Task[]): number =>
  tasks.reduce((n, t) => n + (t.tasks ? skipped(t.tasks) : t.mode === 'skip' ? 1 : 0), 0);

export default class IcarusReporter implements Reporter {
  onFinished(files: unknown[] = []) {
    if (process.env.CI) return; // the run has already failed, and said why
    const probe = spawnSync('iverilog', ['-V']);
    if (!probe.error && probe.status === 0) return;
    console.warn(
      `\nWARNING: Icarus Verilog is not installed. ${skipped(files as Task[])} tests were skipped, ` +
        'and others ran without\ntheir cross-check: nothing here was compared with the oracle. ' +
        'To run those checks:\n  brew install icarus-verilog   (or: sudo apt install iverilog)\n',
    );
  }
}
