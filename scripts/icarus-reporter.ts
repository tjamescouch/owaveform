// Says, at the end of a run without Icarus Verilog 13.0, what that run left out.
// (In CI a missing or wrong-version Icarus is an error instead: see packages/kernel/test/icarus.ts.)
import type { Reporter } from 'vitest/reporters';
import { spawnSync } from 'node:child_process';

type Task = { type: string; mode: string; tasks?: Task[] };

const skipped = (tasks: Task[]): number =>
  tasks.reduce((n, t) => n + (t.tasks ? skipped(t.tasks) : t.mode === 'skip' ? 1 : 0), 0);

export default class IcarusReporter implements Reporter {
  onFinished(files: unknown[] = []) {
    if (process.env.CI) return; // the run has already failed, and said why
    const probe = spawnSync('iverilog', ['-V'], { encoding: 'utf8' });
    const out = `${probe.stdout ?? ''}${probe.stderr ?? ''}`;
    if (!probe.error && probe.status === 0 && /Icarus Verilog version\s+13\.0/.test(out)) return;
    console.warn(
      `\nWARNING: Icarus Verilog 13.0 (v13_0) is not installed. ${skipped(files as Task[])} tests were skipped, ` +
        'and others ran without\ntheir cross-check: nothing here was compared with the oracle.\n' +
        'To install Icarus Verilog 13.0:\n' +
        '  macOS:  brew install icarus-verilog\n' +
        '  Linux:  build tag v13_0 from source (Ubuntu apt packages 12.0, which is rejected):\n' +
        '          sudo apt-get install -y autoconf gperf bison flex build-essential\n' +
        '          git clone --depth 1 --branch v13_0 https://github.com/steveicarus/iverilog.git /tmp/iverilog\n' +
        '          (cd /tmp/iverilog && sh autoconf.sh && ./configure && make -j"$(nproc)" && sudo make install)\n',
    );
  }
}
