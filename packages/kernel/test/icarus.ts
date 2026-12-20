// Differential-test helper: run a self-contained testbench under Icarus
// Verilog 13.0 (the pinned oracle, working agreement 2) and under our kernel,
// and return both $display/$monitor output streams for comparison.
//
// Ground rules for diff testbenches:
// - initialize every reg at t=0, or test x-propagation deliberately
//   (the kernel is 4-state across all widths; memories remain 2-state)
// - display padding is Icarus-matched since display-format.test.ts;
//   bare %d is fine now, %0d keeps transcripts compact
// - end with $finish
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';

export const PINNED_ICARUS_VERSION = '13.0';

export function parseIcarusVersion(output: string): string | null {
  const m = /Icarus Verilog version\s+(\d+\.\d+)/.exec(output);
  return m ? m[1] : null;
}

export function assertIcarusVersion(output: string): string {
  const version = parseIcarusVersion(output);
  if (version !== PINNED_ICARUS_VERSION) {
    throw new Error(
      `iverilog version ${version ?? 'unknown'} found, but this suite requires Icarus Verilog ${PINNED_ICARUS_VERSION} (v13_0)`,
    );
  }
  return version;
}

export function hasIcarus(): boolean {
  let out: string;
  try {
    out = execFileSync('iverilog', ['-V'], { stdio: 'pipe', encoding: 'utf8' });
  } catch {
    // in CI an absent oracle is a broken build, not a shorter test run
    if (process.env.CI) {
      throw new Error(
        `iverilog ${PINNED_ICARUS_VERSION} is required in CI: no differential test can run`,
      );
    }
    return false;
  }
  assertIcarusVersion(out);
  return true;
}

export function runIcarus(src: string, gen = '-g2001'): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'owaveform-diff-'));
  try {
    const vPath = join(dir, 'tb.v');
    const outPath = join(dir, 'tb.vvp');
    writeFileSync(vPath, src);
    execFileSync('iverilog', [gen, '-o', outPath, vPath], { stdio: 'pipe' });
    const stdout = execFileSync('vvp', [outPath], { stdio: 'pipe' }).toString();
    return stdout
      .split('\n')
      .filter(
        (l) => l.length > 0 && !/^(VCD info|WARNING)/.test(l) && !l.includes('$finish called'),
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runOurs(src: string, interpret = false): string[] {
  const sim = simulate(elaborate(parse(src)), { maxTime: 1_000_000, interpret });
  if (!sim.finished) throw new Error('our kernel: testbench did not $finish');
  return sim.output.flatMap((l) => l.split('\n')).filter((l) => l.length > 0);
}
