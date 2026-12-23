import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { renderMarkdownReport } from '../src/report.js';
import type { BaselineMap, CorpusManifest } from '../src/types.js';

const CORPUS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(
  readFileSync(join(CORPUS_DIR, 'manifest.json'), 'utf8'),
) as CorpusManifest;
const baseline = JSON.parse(readFileSync(join(CORPUS_DIR, 'baseline.json'), 'utf8')) as BaselineMap;

describe('MIT Verilog corpus manifest & baseline integrity', () => {
  const allKeys: string[] = [];
  for (const repo of manifest.repos) {
    for (const target of repo.targets) {
      allKeys.push(`${repo.id}/${target.id}`);
    }
  }

  it('uses only MIT-licensed repos pinned to 40-char commit SHAs', () => {
    expect(manifest.repos.length).toBeGreaterThan(0);
    const seenRepos = new Set<string>();
    for (const repo of manifest.repos) {
      expect(repo.license).toBe('MIT');
      expect(repo.repo).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
      expect(repo.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(seenRepos.has(repo.id)).toBe(false);
      seenRepos.add(repo.id);
    }
  });

  it('has unique target keys and existing harness files', () => {
    expect(new Set(allKeys).size).toBe(allKeys.length);
    for (const repo of manifest.repos) {
      for (const target of repo.targets) {
        expect(target.files.length).toBeGreaterThan(0);
        if (target.harness) {
          const harnessPath = join(CORPUS_DIR, 'harnesses', target.harness);
          expect(existsSync(harnessPath), `missing harness ${target.harness}`).toBe(true);
        }
      }
    }
  });

  it('has a recorded baseline status for every target and no stale entries', () => {
    expect(Object.keys(baseline).sort()).toEqual([...allKeys].sort());
    for (const [k, status] of Object.entries(baseline)) {
      expect(status, `baseline entry ${k}`).not.toBe('icarus_error');
    }
  });

  it('renders markdown report cleanly', () => {
    const md = renderMarkdownReport({
      generatedAt: '2026-01-01T00:00:00.000Z',
      icarusVersion: '13.0',
      total: 1,
      counts: { ok: 1, no_output: 0, wrong: 0, refused: 0, crash: 0, timeout: 0, icarus_error: 0 },
      regressions: [],
      improvements: [],
      untracked: [],
      results: [
        {
          key: 'demo/t1',
          repoId: 'demo',
          repo: 'org/demo',
          category: 'GPU',
          targetId: 't1',
          description: 'demo',
          status: 'ok',
          synthStatus: 'ok',
          durationMs: 42,
          comparedSignals: 10,
          icarusOutputLines: 3,
        },
      ],
    });
    expect(md).toContain('# Nightly MIT Verilog Corpus Integration Report');
    expect(md).toContain('`demo/t1`');
  });
});
