/*
 * Node filesystem loader for owaveform.json projects.
 */
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseManifest, ProjectError, type ProjectManifest } from './manifest.js';
import type { ProjectInput } from './compile.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist']);

export interface DiskProject extends ProjectInput {
  /** Absolute path to the project root directory (directory containing owaveform.json). */
  rootDir: string;
  /** Absolute path to the manifest file. */
  manifestPath: string;
}

function collectFiles(rootDir: string, relDir: string, out: Map<string, string>): void {
  const absDir = relDir ? join(rootDir, relDir) : rootDir;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name)) continue;
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    const abs = join(absDir, entry.name);
    // Do not follow symlinks that might escape the project root.
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      collectFiles(rootDir, rel, out);
    } else if (st.isFile()) {
      out.set(rel, readFileSync(abs, 'utf8'));
    }
  }
}

/**
 * Load an `owaveform.json` manifest and all non-symlink files inside its
 * directory tree into a `ProjectInput`.
 */
export function loadProjectFromDisk(manifestOrDirPath: string): DiskProject {
  const resolved = resolve(manifestOrDirPath);
  let manifestPath = resolved;
  try {
    if (lstatSync(resolved).isDirectory()) {
      manifestPath = join(resolved, 'owaveform.json');
    }
  } catch {
    throw new ProjectError(`project path not found: ${manifestOrDirPath}`, {
      code: 'MISSING_FILE',
      tried: [resolved],
    });
  }

  let rawJson: string;
  try {
    rawJson = readFileSync(manifestPath, 'utf8');
  } catch {
    throw new ProjectError(`manifest not found: ${manifestPath}`, {
      code: 'MISSING_FILE',
      tried: [manifestPath],
    });
  }

  const manifest: ProjectManifest = parseManifest(rawJson);
  const rootDir = dirname(manifestPath);
  const files = new Map<string, string>();
  collectFiles(rootDir, '', files);

  return { rootDir, manifestPath, manifest, files };
}
