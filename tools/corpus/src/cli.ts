import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureRepoDownloaded } from './fetch.js';
import { renderMarkdownReport } from './report.js';
import { runCorpus } from './runner.js';
import type { BaselineMap, CorpusManifest } from './types.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const CORPUS_DIR = join(THIS_DIR, '..');
const REPO_ROOT = resolve(CORPUS_DIR, '..', '..');
const MANIFEST_PATH = join(CORPUS_DIR, 'manifest.json');
const BASELINE_PATH = join(CORPUS_DIR, 'baseline.json');

interface CliArgs {
  cacheDir: string;
  filter?: string;
  offline: boolean;
  fetchOnly: boolean;
  updateBaseline: boolean;
  strict: boolean;
  skipSynth: boolean;
  reportJson?: string;
  reportMd?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    cacheDir: process.env.OWAVEFORM_CORPUS_CACHE || join(REPO_ROOT, '.cache', 'corpus'),
    offline: false,
    fetchOnly: false,
    updateBaseline: false,
    strict: false,
    skipSynth: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') continue;
    if (a === '--cache-dir' && argv[i + 1]) args.cacheDir = resolve(argv[++i]);
    else if (a === '--filter' && argv[i + 1]) args.filter = argv[++i];
    else if (a === '--offline') args.offline = true;
    else if (a === '--fetch-only') args.fetchOnly = true;
    else if (a === '--update-baseline') args.updateBaseline = true;
    else if (a === '--strict') args.strict = true;
    else if (a === '--skip-synth') args.skipSynth = true;
    else if (a === '--report-json' && argv[i + 1]) args.reportJson = resolve(argv[++i]);
    else if (a === '--report-md' && argv[i + 1]) args.reportMd = resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: pnpm corpus [options]
  --filter <substr>      Run only targets matching repo/target id or category
  --cache-dir <dir>      Cache directory for downloaded repos (default: .cache/corpus)
  --offline              Use cached repos only; fail if any repo is missing
  --fetch-only           Download all repos into cache and exit
  --update-baseline      Update tools/corpus/baseline.json with measured statuses
  --strict               Exit non-zero on improvements or untracked targets too
  --skip-synth           Skip optional synthesizeProject checks
  --report-json <path>   Write full JSON report to path
  --report-md <path>     Write Markdown report to path`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return args;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as CorpusManifest;

  if (args.fetchOnly) {
    for (const repo of manifest.repos) {
      if (
        !args.filter ||
        repo.id.toLowerCase().includes(args.filter.toLowerCase()) ||
        repo.category.toLowerCase().includes(args.filter.toLowerCase())
      ) {
        ensureRepoDownloaded(args.cacheDir, repo, { offline: args.offline });
      }
    }
    console.log(`Fetched corpus into ${args.cacheDir}`);
    return;
  }

  const baseline: BaselineMap = existsSync(BASELINE_PATH)
    ? (JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as BaselineMap)
    : {};

  console.log(`owaveform MIT Verilog corpus suite (cache: ${args.cacheDir})`);
  const report = runCorpus({
    manifest,
    baseline,
    cacheDir: args.cacheDir,
    filter: args.filter,
    offline: args.offline,
    skipSynth: args.skipSynth,
  });

  console.log(
    `\nSummary (${report.total} targets): ok=${report.counts.ok} refused=${report.counts.refused} wrong=${report.counts.wrong} crash=${report.counts.crash} timeout=${report.counts.timeout} icarus_error=${report.counts.icarus_error}`,
  );

  if (args.updateBaseline) {
    const next: BaselineMap = { ...baseline };
    for (const r of report.results) {
      if (r.status === 'icarus_error') {
        throw new Error(`Refusing to record icarus_error in baseline for ${r.key}: ${r.detail}`);
      }
      next[r.key] = r.status;
    }
    const sorted = Object.fromEntries(Object.entries(next).sort(([a], [b]) => a.localeCompare(b)));
    writeFileSync(BASELINE_PATH, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
    console.log(`Updated baseline: ${BASELINE_PATH}`);
  }

  const md = renderMarkdownReport(report);
  if (args.reportJson) {
    writeFileSync(args.reportJson, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (args.reportMd) {
    writeFileSync(args.reportMd, md, 'utf8');
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n', 'utf8');
  }

  if (report.regressions.length > 0) {
    console.error(`\nFAILED: ${report.regressions.length} regression(s) detected:`);
    for (const r of report.regressions) {
      console.error(`  - ${r.key}: expected ${r.expected}, got ${r.actual} (${r.detail ?? ''})`);
    }
    process.exit(1);
  }
  if (report.counts.icarus_error > 0) {
    console.error(`\nFAILED: ${report.counts.icarus_error} target(s) failed under Icarus oracle`);
    process.exit(1);
  }
  if (args.strict && (report.improvements.length > 0 || report.untracked.length > 0)) {
    console.error(
      `\nFAILED (--strict): ${report.improvements.length} improvement(s), ${report.untracked.length} untracked target(s). Run with --update-baseline.`,
    );
    process.exit(1);
  }
}

main();
