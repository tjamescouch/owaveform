/*
 * Single-target isolated worker executed as a child process by runner.ts.
 * Reads a JSON WorkRequest from stdin and writes a single JSON TargetRunResult
 * line to stdout. Isolating each target prevents runaway simulations or OOMs
 * from terminating the rest of the nightly corpus suite.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, posix } from 'node:path';
import {
  diffProjectWithIcarus,
  OWAVEFORM_VERSION,
  ProjectError,
  synthesizeProject,
  type ProjectInput,
} from '@owaveform/project/node';
import type {
  CorpusRepo,
  CorpusStatus,
  CorpusTarget,
  SynthStatus,
  TargetRunResult,
} from './types.js';

export interface WorkRequest {
  repo: CorpusRepo;
  target: CorpusTarget;
  repoDir: string;
  harnessesDir: string;
  skipSynth: boolean;
}

const HDL_EXTS = new Set(['.v', '.sv']);
const INCLUDE_EXTS = new Set(['.v', '.sv', '.vh', '.svh', '.rom', '.hex', '.mem', '.txt']);

function listSortedFiles(
  baseDir: string,
  relDir: string,
  exts: Set<string>,
  exclude: Set<string>,
): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    const abs = join(baseDir, rel);
    if (!existsSync(abs)) return;
    const entries = readdirSync(abs).sort();
    for (const name of entries) {
      const childRel = rel ? posix.join(rel, name) : name;
      if (exclude.has(childRel) || exclude.has(name)) continue;
      const childAbs = join(baseDir, childRel);
      const st = statSync(childAbs);
      if (st.isDirectory()) {
        walk(childRel);
      } else if (exts.has(extname(name).toLowerCase())) {
        out.push(childRel);
      }
    }
  };
  walk(relDir.replace(/\/+$/, ''));
  return out;
}

function buildProjectInput(req: WorkRequest): ProjectInput {
  const { repoDir, target, harnessesDir } = req;
  const exclude = new Set(target.exclude ?? []);
  const orderedFiles: string[] = [];
  const files: Record<string, string> = {};

  const mountFile = (relPath: string, absPath: string, addToCompileOrder: boolean): void => {
    if (!existsSync(absPath)) {
      throw new Error(`Missing corpus source file: ${relPath} (${absPath})`);
    }
    if (!(relPath in files)) {
      files[relPath] = readFileSync(absPath, 'utf8');
    }
    if (addToCompileOrder && !orderedFiles.includes(relPath)) {
      orderedFiles.push(relPath);
    }
  };

  for (const spec of target.files) {
    if (spec.endsWith('/')) {
      const expanded = listSortedFiles(repoDir, spec, HDL_EXTS, exclude);
      if (expanded.length === 0) {
        throw new Error(`Directory "${spec}" in ${req.repo.id} matched 0 HDL files`);
      }
      for (const rel of expanded) {
        mountFile(rel, join(repoDir, rel), true);
      }
    } else {
      mountFile(spec, join(repoDir, spec), true);
    }
  }

  for (const incDir of target.includeDirs ?? []) {
    const incFiles = listSortedFiles(repoDir, incDir, INCLUDE_EXTS, exclude);
    for (const rel of incFiles) {
      mountFile(rel, join(repoDir, rel), false);
    }
  }

  if (target.harness) {
    const harnessAbs = join(harnessesDir, target.harness);
    const harnessRel = posix.join('__harness__', target.harness);
    mountFile(harnessRel, harnessAbs, true);
  }

  return {
    manifest: {
      version: 1,
      owaveform: OWAVEFORM_VERSION,
      top: target.top,
      files: orderedFiles,
      includeDirs: target.includeDirs,
      defines: target.defines,
    },
    files,
  };
}

function classifyError(err: unknown): { status: CorpusStatus; detail: string } {
  const msg = err instanceof Error ? err.message : String(err);
  if (err && typeof err === 'object' && 'cmd' in err) {
    // execFileSync error from iverilog or vvp
    const stderr = 'stderr' in err && err.stderr ? String(err.stderr).trim() : '';
    const firstLine = (stderr || msg).split(/\r?\n/)[0] ?? msg;
    return { status: 'icarus_error', detail: firstLine.slice(0, 240) };
  }
  if (
    msg.includes('Command failed: iverilog') ||
    msg.includes('Command failed: vvp') ||
    msg.includes('spawnSync iverilog') ||
    msg.includes('spawnSync vvp')
  ) {
    return { status: 'icarus_error', detail: msg.split(/\r?\n/)[0]?.slice(0, 240) ?? msg };
  }
  const isRefusal =
    err instanceof ProjectError ||
    (err instanceof Error &&
      /^(unsupported |syntax error|parse error|Expected |elaboration|not supported)/i.test(
        err.message,
      ));
  return {
    status: isRefusal ? 'refused' : 'crash',
    detail: msg.split(/\r?\n/)[0]?.slice(0, 240) ?? msg,
  };
}

function formatMismatch(
  outputMismatches: ReturnType<typeof diffProjectWithIcarus>['outputMismatches'],
  signalMismatches: ReturnType<typeof diffProjectWithIcarus>['signalMismatches'],
): string {
  if (outputMismatches.length > 0) {
    const m = outputMismatches[0];
    return `[${m.mode}] output line ${m.line}: ours=${JSON.stringify(m.ours)} vs icarus=${JSON.stringify(m.icarus)}`;
  }
  if (signalMismatches.length > 0) {
    const m = signalMismatches[0];
    return `[${m.mode}] signal ${m.signal}@t=${m.time}: ours=${m.ours}(x=${m.oursX}) vs icarus=${m.icarus}(x=${m.icarusX})`;
  }
  return 'unknown mismatch';
}

function runSynthCheck(input: ProjectInput, synthTop: string): SynthStatus {
  try {
    synthesizeProject(input, { top: synthTop, extractDut: false });
    return 'ok';
  } catch (err) {
    const isRefusal =
      err instanceof ProjectError ||
      (err instanceof Error && /unsupported|not synthesizable|synthesis failed/i.test(err.message));
    return isRefusal ? 'refused' : 'crash';
  }
}

function main(): void {
  const raw = readFileSync(0, 'utf8');
  const req = JSON.parse(raw) as WorkRequest;
  const key = `${req.repo.id}/${req.target.id}`;
  const t0 = performance.now();

  let status: CorpusStatus = 'ok';
  let synthStatus: SynthStatus = 'skipped';
  let comparedSignals = 0;
  let icarusOutputLines = 0;
  let detail: string | undefined;

  try {
    const input = buildProjectInput(req);
    const diff = diffProjectWithIcarus(input, {
      top: req.target.top,
      maxTime: req.target.maxTime ?? 1_000_000,
      generation: req.target.generation,
    });
    comparedSignals = diff.comparedSignals;
    icarusOutputLines = diff.icarusOutput.length;
    if (!diff.ok) {
      status = 'wrong';
      detail = formatMismatch(diff.outputMismatches, diff.signalMismatches);
    } else if (comparedSignals + icarusOutputLines === 0) {
      status = 'no_output';
      detail = 'neither $display output nor VCD signals were compared';
    }
    if (!req.skipSynth && req.target.synthTop) {
      synthStatus = runSynthCheck(input, req.target.synthTop);
    }
  } catch (err) {
    const classified = classifyError(err);
    status = classified.status;
    detail = classified.detail;
  }

  const result: TargetRunResult = {
    key,
    repoId: req.repo.id,
    repo: req.repo.repo,
    category: req.repo.category,
    targetId: req.target.id,
    description: req.target.description,
    status,
    synthStatus,
    durationMs: Math.round(performance.now() - t0),
    comparedSignals,
    icarusOutputLines,
    detail,
  };
  process.stdout.write(JSON.stringify(result) + '\n');
}

main();
