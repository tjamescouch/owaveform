/*
 * Differential runner: one generated case under Icarus (VCD dump) and under
 * our kernel (both evaluator modes), compared value-for-value — including the
 * xmask plane (D13 stage C) — at every change time from t=1 on all dut-scope
 * signals. Icarus is the oracle (working agreement 2). z and x compare as
 * equal (the VCD reader folds z into the xmask; see SEMANTICS.md).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { parseVcd } from '@owaveform/vcd';
import { generate, type GenCase } from './gen.js';
import { generateMixed } from './gen-mixed.js';
import { generateSv3 } from './gen-sv3.js';
import { generateWide } from './gen-wide.js';

export interface Mismatch {
  seed: number;
  signal: string;
  time: number;
  ours: number;
  icarus: number;
  /** xmask planes at the diverging time (0 = fully defined) */
  oursX: number;
  icarusX: number;
  mode: 'compiled' | 'interpreted';
  source: string;
}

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

function pairAt(list: [number, number, number?][] | undefined, t: number): [number, number] {
  if (!list) return [0, 0];
  let v = 0,
    x = 0;
  for (const e of list) {
    if (e[0] > t) break;
    v = e[1];
    x = e[2] ?? 0;
  }
  return [v, x];
}

export function runIcarusVcd(source: string, sv = false): ReturnType<typeof parseVcd> {
  const dir = mkdtempSync(join(tmpdir(), 'owaveform-diffuzz-'));
  try {
    writeFileSync(join(dir, 'tb.v'), source);
    execFileSync(
      'iverilog',
      [sv ? '-g2005-sv' : '-g2001', '-o', join(dir, 'tb.vvp'), join(dir, 'tb.v')],
      {
        stdio: 'pipe',
      },
    );
    execFileSync('vvp', [join(dir, 'tb.vvp')], { stdio: 'pipe', cwd: dir });
    return parseVcd(readFileSync(join(dir, 'dump.vcd'), 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run one seed; returns mismatches (empty = agreement). */
export function runCase(seedOrCase: number | GenCase): Mismatch[] {
  const c = typeof seedOrCase === 'number' ? generate(seedOrCase) : seedOrCase;
  const doc = runIcarusVcd(c.source, !!c.sv);
  const out: Mismatch[] = [];
  for (const mode of ['compiled', 'interpreted'] as const) {
    const sim = simulate(elaborate(parse(c.source)), {
      maxTime: 1_000_000,
      interpret: mode === 'interpreted',
    });
    if (!sim.finished) {
      out.push({
        seed: c.seed,
        signal: '(no $finish)',
        time: -1,
        ours: -1,
        icarus: -1,
        oursX: 0,
        icarusX: 0,
        mode,
        source: c.source,
      });
      continue;
    }
    const endTime = Math.min(sim.endTime, doc.endTime);
    for (const sig of c.signals) {
      const ours = sim.changes.get(sig) ?? [];
      const icarus = doc.changes.get('tb.' + sig) ?? [];
      const times = new Set<number>();
      for (const [t] of ours) if (t >= 1 && t <= endTime) times.add(t);
      for (const [t] of icarus) if (t >= 1 && t <= endTime) times.add(t);
      times.add(endTime);
      for (const t of [...times].sort((a, b) => a - b)) {
        const [av, ax] = pairAt(ours, t);
        const [bv, bx] = pairAt(icarus, t);
        if (av !== bv || ax !== bx) {
          out.push({
            seed: c.seed,
            signal: sig,
            time: t,
            ours: av,
            icarus: bv,
            oursX: ax,
            icarusX: bx,
            mode,
            source: c.source,
          });
          break; // first divergence per signal is enough
        }
      }
    }
    if (out.length) break; // report compiled-mode mismatches without double noise
  }
  return out;
}

/** Run one wide program (gen-wide.ts) under Icarus and both evaluator modes,
 * comparing the printed lines. null = agreement, else the first difference. */
export function runWideCase(seed: number): string | null {
  const source = generateWide(seed);
  const dir = mkdtempSync(join(tmpdir(), 'owaveform-diffuzz-'));
  let want: string[];
  try {
    writeFileSync(join(dir, 'tb.v'), source);
    execFileSync('iverilog', ['-g2001', '-o', join(dir, 'tb.vvp'), join(dir, 'tb.v')], {
      stdio: 'pipe',
    });
    want = execFileSync('vvp', [join(dir, 'tb.vvp')], { stdio: 'pipe' })
      .toString()
      .split('\n')
      .filter((l) => l && !l.includes('$finish called'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (want.length !== 20) return `Icarus printed ${want.length} lines, expected 20`;
  for (const interpret of [false, true]) {
    const sim = simulate(elaborate(parse(source)), { interpret });
    const mode = interpret ? 'interpreted' : 'compiled';
    if (sim.output.length !== want.length) return `${mode}: ${sim.output.length} lines`;
    for (let i = 0; i < want.length; i++) {
      if (sim.output[i] === want[i]) continue;
      const a = sim.output[i].split(' '),
        b = want[i].split(' ');
      const k = b.findIndex((t, j) => t !== a[j]);
      return `${mode} line ${i}: ours ${a[k]}, Icarus ${b[k]}`;
    }
  }
  return null;
}

/** Run one mixed signal + large-constant program (gen-mixed.ts) under
 * Icarus (-g2005-sv) and both evaluator modes, comparing all printed lines. */
export function runMixedCase(seed: number): string | null {
  const source = generateMixed(seed);
  const dir = mkdtempSync(join(tmpdir(), 'owaveform-diffuzz-'));
  let want: string[];
  try {
    writeFileSync(join(dir, 'tb.v'), source);
    execFileSync('iverilog', ['-g2005-sv', '-o', join(dir, 'tb.vvp'), join(dir, 'tb.v')], {
      stdio: 'pipe',
    });
    want = execFileSync('vvp', [join(dir, 'tb.vvp')], { stdio: 'pipe' })
      .toString()
      .split('\n')
      .filter((l) => l && !l.includes('$finish called'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (want.length !== 24) return `Icarus printed ${want.length} lines, expected 24`;
  for (const interpret of [false, true]) {
    const sim = simulate(elaborate(parse(source)), { interpret });
    const mode = interpret ? 'interpreted' : 'compiled';
    if (sim.output.length !== want.length) return `${mode}: ${sim.output.length} lines`;
    for (let i = 0; i < want.length; i++) {
      if (sim.output[i] === want[i]) continue;
      return `${mode} line ${i}:\n  ours  : ${sim.output[i]}\n  Icarus: ${want[i]}`;
    }
  }
  return null;
}

/** Run one SystemVerilog-2012 program (gen-sv3.ts) under Icarus (-g2012) and
 * both evaluator modes, comparing both $display output and VCD port traces. */
export function runSv3Case(seed: number): string | null {
  const c = generateSv3(seed);
  const dir = mkdtempSync(join(tmpdir(), 'owaveform-diffuzz-'));
  let wantLines: string[];
  let doc: ReturnType<typeof parseVcd>;
  try {
    writeFileSync(join(dir, 'tb.sv'), c.source);
    execFileSync('iverilog', ['-g2012', '-o', join(dir, 'tb.vvp'), join(dir, 'tb.sv')], {
      stdio: 'pipe',
    });
    wantLines = execFileSync('vvp', [join(dir, 'tb.vvp')], { stdio: 'pipe', cwd: dir })
      .toString()
      .split('\n')
      .filter((l) => l && !l.includes('$finish called') && !l.startsWith('VCD info:'));
    doc = parseVcd(readFileSync(join(dir, 'dump.vcd'), 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (wantLines.length !== 20) return `Icarus printed ${wantLines.length} lines, expected 20`;

  for (const interpret of [false, true]) {
    const mode = interpret ? 'interpreted' : 'compiled';
    const sim = simulate(elaborate(parse(c.source), 'tb'), {
      maxTime: 1_000_000,
      interpret,
    });
    if (!sim.finished) return `${mode}: simulation did not $finish`;
    if (sim.output.length !== wantLines.length) {
      return `${mode}: ${sim.output.length} lines, expected ${wantLines.length}`;
    }
    for (let i = 0; i < wantLines.length; i++) {
      if (sim.output[i] !== wantLines[i]) {
        return `${mode} line ${i}: ours '${sim.output[i]}', Icarus '${wantLines[i]}'`;
      }
    }
    const endTime = Math.min(sim.endTime, doc.endTime);
    for (const sig of c.ports) {
      const ours = sim.changes.get(sig) ?? [];
      const icarus = doc.changes.get('tb.' + sig) ?? [];
      const times = new Set<number>();
      for (const [t] of ours) if (t >= 1 && t <= endTime) times.add(t);
      for (const [t] of icarus) if (t >= 1 && t <= endTime) times.add(t);
      times.add(endTime);
      for (const t of [...times].sort((a, b) => a - b)) {
        const [av, ax] = pairAt(ours, t);
        const [bv, bx] = pairAt(icarus, t);
        if (av !== bv || ax !== bx) {
          return `${mode} VCD ${sig} @t=${t}: ours=${av}/x${ax}, Icarus=${bv}/x${bx}`;
        }
      }
    }
  }
  return null;
}
