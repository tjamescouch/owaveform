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

export function hasIcarus(): boolean {
  try {
    execFileSync('iverilog', ['-V'], { stdio: 'pipe' });
    return true;
  } catch {
    // in CI an absent oracle is a broken build, not a shorter test run
    if (process.env.CI) throw new Error('iverilog is required in CI: no differential test can run');
    return false;
  }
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
