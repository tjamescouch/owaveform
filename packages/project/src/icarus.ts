/*
 * Differential check of a multi-file project against pinned Icarus Verilog 13.0.
 *
 * Runs Icarus with the exact same ordered file list, `-I` include directories,
 * `-D` defines, and `-s` top module, then compares both `$display` output lines
 * and (when the testbench dumps `dump.vcd`) 4-state signal waveforms including
 * the `xmask` plane across both compiled and interpreted kernel modes.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseVcd } from '@owaveform/vcd';
import { simulateProject } from './index.js';
import type { ProjectInput } from './compile.js';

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

export interface SignalMismatch {
  mode: 'compiled' | 'interpreted';
  signal: string;
  time: number;
  ours: number | string;
  icarus: number | string;
  oursX: number | string;
  icarusX: number | string;
}

function fmtMismatchPlane(v: bigint): number | string {
  return v <= 0xffffffffn ? Number(v) : v.toString(10);
}

export interface OutputMismatch {
  mode: 'compiled' | 'interpreted';
  line: number;
  ours: string | undefined;
  icarus: string | undefined;
}

export interface IcarusDiffResult {
  ok: boolean;
  rootModule: string;
  icarusVersion: string;
  icarusOutput: string[];
  oursOutput: string[];
  outputMismatches: OutputMismatch[];
  signalMismatches: SignalMismatch[];
  comparedSignals: number;
}

export interface IcarusDiffOptions {
  /** Override root module (e.g. a testbench). */
  top?: string;
  /** Maximum simulation time for owaveform kernel (default: 1_000_000). */
  maxTime?: number;
  /**
   * Optional Icarus language generation flag. Defaults to `'-g2012'` when any
   * project file uses `.sv`/`.svh` or SystemVerilog-2012 constructs, and
   * `'-g2005-sv'` otherwise.
   */
  generation?: '-g2005-sv' | '-g2012';
  /**
   * Optional list of flat signal names (without root prefix) to compare against
   * dump.vcd when produced. If omitted, compares every signal (up to 4096 bits)
   * present in both owaveform and dump.vcd.
   */
  signals?: string[];
}

type AnyChange = [number, number, number?, (string | bigint)?, (string | bigint)?];

function pairAt(list: AnyChange[] | undefined, t: number): [bigint, bigint] {
  if (!list) return [0n, 0n];
  let v = 0n;
  let x = 0n;
  for (const e of list) {
    if (e[0] > t) break;
    v = e[3] !== undefined ? BigInt(e[3]) : BigInt(e[1] >>> 0);
    x = e[4] !== undefined ? BigInt(e[4]) : BigInt((e[2] ?? 0) >>> 0);
  }
  return [v, x];
}

function filterVvpOutput(raw: string): string[] {
  const lines = raw.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.filter((l) => !l.includes('$finish called') && !l.startsWith('VCD info:'));
}

/**
 * Materialize `input` to a temporary directory, compile and run it with pinned
 * Icarus Verilog 13.0 using identical file order, `-I` dirs, `-D` defines, and
 * `-s` root module, and compare against owaveform (both compiled and
 * interpreted modes).
 */
export function diffProjectWithIcarus(
  input: ProjectInput,
  opts: IcarusDiffOptions = {},
): IcarusDiffResult {
  const versionOut = execFileSync('iverilog', ['-V'], { stdio: 'pipe', encoding: 'utf8' });
  const icarusVersion = assertIcarusVersion(versionOut);

  const rootModule = opts.top?.trim() || input.manifest.top;
  const maxTime = opts.maxTime ?? 1_000_000;

  const workDir = mkdtempSync(join(tmpdir(), 'owaveform-project-'));
  try {
    const entries = [
      ...(input.files instanceof Map ? input.files.entries() : Object.entries(input.files)),
    ];
    for (const [relPath, content] of entries) {
      const dst = join(workDir, relPath);
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, content, 'utf8');
    }

    const sv2012Re =
      /\bpackage\s+[a-zA-Z_]|\bimport\s+[a-zA-Z_][a-zA-Z0-9_$]*\s*::|\b(?:struct|union)\s+packed\b|\balways_(?:comb|ff|latch)\b|\btypedef\b|'\{/;
    const needsSv2012 = entries.some(
      ([relPath, content]) => /\.(sv|svh)$/i.test(relPath) || sv2012Re.test(content),
    );
    const genFlag = opts.generation ?? (needsSv2012 ? '-g2012' : '-g2005-sv');
    const args: string[] = [genFlag, '-grelative-include', '-s', rootModule];
    for (const dir of input.manifest.includeDirs ?? []) {
      args.push('-I', dir ? join(workDir, dir) : workDir);
    }
    for (const [k, v] of Object.entries(input.manifest.defines ?? {})) {
      args.push(`-D${k}=${v}`);
    }
    const vvpPath = join(workDir, 'sim.vvp');
    args.push('-o', vvpPath);
    for (const f of input.manifest.files) {
      args.push(join(workDir, f));
    }

    execFileSync('iverilog', args, { stdio: 'pipe', cwd: workDir });
    const vvpRaw = execFileSync('vvp', [vvpPath], {
      stdio: 'pipe',
      cwd: workDir,
      encoding: 'utf8',
    });
    const icarusOutput = filterVvpOutput(vvpRaw);

    const vcdPath = join(workDir, 'dump.vcd');
    const vcdDoc = existsSync(vcdPath) ? parseVcd(readFileSync(vcdPath, 'utf8')) : null;

    const outputMismatches: OutputMismatch[] = [];
    const signalMismatches: SignalMismatch[] = [];
    let oursOutput: string[] = [];
    let comparedSignals = 0;

    for (const mode of ['compiled', 'interpreted'] as const) {
      const { compiled, sim } = simulateProject(input, {
        top: rootModule,
        sim: { maxTime, interpret: mode === 'interpreted' },
      });
      const oursLines = sim.output.flatMap((l) => l.split(/\r?\n/));
      if (mode === 'compiled') oursOutput = oursLines;

      const maxLen = Math.max(oursLines.length, icarusOutput.length);
      for (let i = 0; i < maxLen; i++) {
        if (oursLines[i] !== icarusOutput[i]) {
          outputMismatches.push({
            mode,
            line: i,
            ours: oursLines[i],
            icarus: icarusOutput[i],
          });
          break;
        }
      }

      if (vcdDoc) {
        const endTime = Math.min(sim.endTime, vcdDoc.endTime);
        const targetSignals =
          opts.signals ??
          [...sim.changes.keys()].filter((name) => {
            const sig = compiled.design.signals.get(name);
            return sig && sig.width <= 4096 && vcdDoc.changes.has(`${rootModule}.${name}`);
          });
        if (mode === 'compiled') comparedSignals = targetSignals.length;

        for (const sig of targetSignals) {
          const ours = sim.changes.get(sig) ?? [];
          const icarus = vcdDoc.changes.get(`${rootModule}.${sig}`) ?? [];
          const times = new Set<number>();
          for (const [t] of ours) if (t >= 1 && t <= endTime) times.add(t);
          for (const [t] of icarus) if (t >= 1 && t <= endTime) times.add(t);
          times.add(endTime);
          for (const t of [...times].sort((a, b) => a - b)) {
            const [av, ax] = pairAt(ours, t);
            const [bv, bx] = pairAt(icarus, t);
            if (av !== bv || ax !== bx) {
              signalMismatches.push({
                mode,
                signal: sig,
                time: t,
                ours: fmtMismatchPlane(av),
                icarus: fmtMismatchPlane(bv),
                oursX: fmtMismatchPlane(ax),
                icarusX: fmtMismatchPlane(bx),
              });
              break;
            }
          }
        }
      }
    }

    return {
      ok: outputMismatches.length === 0 && signalMismatches.length === 0,
      rootModule,
      icarusVersion,
      icarusOutput,
      oursOutput,
      outputMismatches,
      signalMismatches,
      comparedSignals,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
