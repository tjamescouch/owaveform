import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CorpusRepo } from './types.js';

const READY_MARKER = '.owaveform-corpus-ready';

export function repoCacheDir(cacheRoot: string, repo: CorpusRepo): string {
  return join(cacheRoot, `${repo.id}-${repo.commit.slice(0, 12)}`);
}

export function isRepoCached(cacheRoot: string, repo: CorpusRepo): boolean {
  const dir = repoCacheDir(cacheRoot, repo);
  return existsSync(join(dir, READY_MARKER));
}

/**
 * Download and extract a pinned GitHub repository tarball into `cacheRoot`.
 * Uses `codeload.github.com` tarballs (no `.git` history) keyed by commit SHA
 * so repeated local runs and GitHub Actions `actions/cache` reuse downloads.
 */
export function ensureRepoDownloaded(
  cacheRoot: string,
  repo: CorpusRepo,
  opts: { offline?: boolean; log?: (msg: string) => void } = {},
): string {
  const log = opts.log ?? ((m) => console.log(m));
  if (repo.license !== 'MIT') {
    throw new Error(`Refusing non-MIT corpus repo "${repo.repo}" (license=${repo.license})`);
  }

  const dst = repoCacheDir(cacheRoot, repo);
  if (existsSync(join(dst, READY_MARKER))) {
    return dst;
  }
  if (opts.offline) {
    throw new Error(
      `Repo "${repo.id}" (${repo.repo}@${repo.commit.slice(0, 8)}) is not cached in ${dst} (running in --offline mode)`,
    );
  }

  mkdirSync(cacheRoot, { recursive: true });
  const tmpDir = `${dst}.tmp-${process.pid}`;
  const tgz = `${dst}.tar.gz`;
  rmSync(tmpDir, { recursive: true, force: true });
  rmSync(tgz, { force: true });

  const url = `https://codeload.github.com/${repo.repo}/tar.gz/${repo.commit}`;
  log(`  [fetch] ${repo.id} (${repo.repo}@${repo.commit.slice(0, 8)})`);
  try {
    execFileSync('curl', ['-fsSL', '--retry', '3', '--retry-delay', '2', url, '-o', tgz], {
      stdio: 'pipe',
    });
    mkdirSync(tmpDir, { recursive: true });
    try {
      execFileSync('tar', ['-xzf', tgz, '-C', tmpDir, '--strip-components=1'], { stdio: 'pipe' });
    } catch (err) {
      // Some repos contain case-colliding non-HDL tool files (e.g. pnr/ metadata)
      // that trigger a non-zero tar metadata warning on case-insensitive macOS
      // filesystems even after all HDL sources are extracted. Verify that the
      // extraction actually populated files before proceeding.
      const msg = err instanceof Error ? err.message : String(err);
      if (
        !existsSync(join(tmpDir, 'LICENSE')) &&
        !existsSync(join(tmpDir, 'COPYING')) &&
        !existsSync(join(tmpDir, 'README.md'))
      ) {
        throw new Error(`tar extraction failed for ${repo.id}: ${msg}`);
      }
    }
    writeFileSync(join(tmpDir, READY_MARKER), `${repo.repo}@${repo.commit}\n`, 'utf8');
    rmSync(dst, { recursive: true, force: true });
    execFileSync('mv', [tmpDir, dst]);
  } finally {
    rmSync(tgz, { force: true });
    rmSync(tmpDir, { recursive: true, force: true });
  }
  return dst;
}
