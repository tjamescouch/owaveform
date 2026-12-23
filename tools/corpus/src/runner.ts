import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { assertIcarusVersion } from '@owaveform/project/node';
import { ensureRepoDownloaded } from './fetch.js';
import type {
  BaselineMap,
  CorpusManifest,
  CorpusReport,
  CorpusRepo,
  CorpusStatus,
  CorpusTarget,
  TargetRunResult,
} from './types.js';
import type { WorkRequest } from './worker.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = join(THIS_DIR, 'worker.ts');
const HARNESSES_DIR = join(THIS_DIR, '..', 'harnesses');

const STATUS_RANK: Record<CorpusStatus, number> = {
  ok: 5,
  no_output: 4,
  refused: 3,
  wrong: 2,
  timeout: 1,
  crash: 0,
  icarus_error: -1,
};

export interface RunCorpusOptions {
  manifest: CorpusManifest;
  baseline: BaselineMap;
  cacheDir: string;
  filter?: string;
  offline?: boolean;
  skipSynth?: boolean;
  log?: (msg: string) => void;
}

function runTargetInSubprocess(
  repo: CorpusRepo,
  target: CorpusTarget,
  repoDir: string,
  skipSynth: boolean,
): TargetRunResult {
  const key = `${repo.id}/${target.id}`;
  const timeoutMs = target.timeoutMs ?? 60_000;
  const req: WorkRequest = {
    repo,
    target,
    repoDir,
    harnessesDir: HARNESSES_DIR,
    skipSynth,
  };

  const t0 = performance.now();
  const proc = spawnSync(process.execPath, ['--import', 'tsx', WORKER_PATH], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  const durationMs = Math.round(performance.now() - t0);

  if (proc.error && (proc.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    return {
      key,
      repoId: repo.id,
      repo: repo.repo,
      category: repo.category,
      targetId: target.id,
      description: target.description,
      status: 'timeout',
      synthStatus: 'skipped',
      durationMs,
      comparedSignals: 0,
      icarusOutputLines: 0,
      detail: `Exceeded ${timeoutMs}ms timeout`,
    };
  }

  const stdout = (proc.stdout ?? '').trim();
  const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop();
  if (lastLine) {
    try {
      return JSON.parse(lastLine) as TargetRunResult;
    } catch {
      // fall through to crash report
    }
  }

  const stderr = (proc.stderr ?? '').trim().split(/\r?\n/).slice(-3).join(' | ');
  return {
    key,
    repoId: repo.id,
    repo: repo.repo,
    category: repo.category,
    targetId: target.id,
    description: target.description,
    status: 'crash',
    synthStatus: 'skipped',
    durationMs,
    comparedSignals: 0,
    icarusOutputLines: 0,
    detail:
      `worker exit=${proc.status ?? 'signal:' + proc.signal}: ${stderr || proc.error?.message || 'no output'}`.slice(
        0,
        240,
      ),
  };
}

export function runCorpus(opts: RunCorpusOptions): CorpusReport {
  const log = opts.log ?? ((m) => console.log(m));
  const iverilogOut = execFileSync('iverilog', ['-V'], { stdio: 'pipe', encoding: 'utf8' });
  const icarusVersion = assertIcarusVersion(iverilogOut);

  const filterLower = opts.filter?.toLowerCase();
  const selected: { repo: CorpusRepo; target: CorpusTarget }[] = [];
  for (const repo of opts.manifest.repos) {
    for (const target of repo.targets) {
      const key = `${repo.id}/${target.id}`;
      if (
        !filterLower ||
        key.toLowerCase().includes(filterLower) ||
        repo.category.toLowerCase().includes(filterLower)
      ) {
        selected.push({ repo, target });
      }
    }
  }

  const repoDirs = new Map<string, string>();
  for (const { repo } of selected) {
    if (!repoDirs.has(repo.id)) {
      const dir = ensureRepoDownloaded(opts.cacheDir, repo, { offline: opts.offline, log });
      repoDirs.set(repo.id, dir);
    }
  }

  const counts: Record<CorpusStatus, number> = {
    ok: 0,
    no_output: 0,
    wrong: 0,
    refused: 0,
    crash: 0,
    timeout: 0,
    icarus_error: 0,
  };
  const results: TargetRunResult[] = [];
  const regressions: CorpusReport['regressions'] = [];
  const improvements: CorpusReport['improvements'] = [];
  const untracked: CorpusReport['untracked'] = [];

  for (const { repo, target } of selected) {
    const repoDir = repoDirs.get(repo.id)!;
    const res = runTargetInSubprocess(repo, target, repoDir, Boolean(opts.skipSynth));
    results.push(res);
    counts[res.status]++;

    const expected = opts.baseline[res.key];
    let marker = '';
    if (!expected) {
      untracked.push({ key: res.key, actual: res.status });
      marker = ' [NEW]';
    } else if (res.status === 'icarus_error' && expected !== 'icarus_error') {
      regressions.push({ key: res.key, expected, actual: res.status, detail: res.detail });
      marker = ` [REGRESSION: expected ${expected}]`;
    } else if (STATUS_RANK[res.status] < STATUS_RANK[expected]) {
      regressions.push({ key: res.key, expected, actual: res.status, detail: res.detail });
      marker = ` [REGRESSION: expected ${expected}]`;
    } else if (STATUS_RANK[res.status] > STATUS_RANK[expected]) {
      improvements.push({ key: res.key, expected, actual: res.status });
      marker = ` [IMPROVED from ${expected}]`;
    }

    const synthTag = res.synthStatus === 'skipped' ? '' : ` synth=${res.synthStatus}`;
    const sigTag = res.comparedSignals > 0 ? ` sigs=${res.comparedSignals}` : '';
    log(
      `  [${res.status.padEnd(7)}] ${res.key.padEnd(42)} ${String(res.durationMs).padStart(5)}ms${sigTag}${synthTag}${marker}` +
        (res.detail && res.status !== 'ok' ? `\n            ${res.detail}` : ''),
    );
  }

  return {
    generatedAt: new Date().toISOString(),
    icarusVersion,
    total: results.length,
    counts,
    regressions,
    improvements,
    untracked,
    results,
  };
}
