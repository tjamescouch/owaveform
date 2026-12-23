/*
 * Multi-file project loader for the browser app.
 *
 * Accepts raw project files from a folder picker (File System Access API or
 * webkitdirectory), folder drag-and-drop, or ZIP archive. Honors
 * `owaveform.json` when present; otherwise auto-discovers Verilog/SystemVerilog
 * source and include files and identifies modules and testbenches.
 */
import {
  dirnamePosix,
  normalizeProjectPath,
  orderFilesByPackages,
  OWAVEFORM_VERSION,
  parseManifest,
  parseProjectBundle,
  ProjectError,
  type ProjectBundle,
  type ProjectManifest,
} from '@owaveform/project';
import { readZipArchive } from './zip.js';

export const MAX_PROJECT_FILES = 500;
export const MAX_PROJECT_TOTAL_BYTES = 16 * 1024 * 1024;

export interface ProjectFileInfo {
  path: string;
  kind: 'source' | 'include' | 'manifest';
  modules: string[];
}

export interface LoadedProject {
  name: string;
  hasManifest: boolean;
  manifest: ProjectManifest;
  /** Mutable map of project-relative POSIX path -> UTF-8 source text. */
  files: Map<string, string>;
  /** All discovered module names across the project. */
  modules: string[];
  /** Subset of modules classified as testbenches (from manifest or heuristic). */
  testbenches: string[];
  /** Currently selected root module to elaborate and simulate. */
  selectedRoot: string;
  /** Currently open file in the editor. */
  activeFile: string;
  /** Ordered file entries for rendering the project file tree. */
  tree: ProjectFileInfo[];
}

const SOURCE_EXT = /\.(v|sv)$/i;
const INCLUDE_EXT = /\.(vh|svh)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '__MACOSX']);

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

export function scanModuleNames(src: string): { name: string; zeroPorts: boolean }[] {
  const clean = stripComments(src);
  const out: { name: string; zeroPorts: boolean }[] = [];
  const re =
    /\bmodule\s+([a-zA-Z_][a-zA-Z0-9_$]*)\s*(?:import\s+[^;]+;\s*)*(?:#\s*\([^)]*\)\s*)?(\([^;]*\))?\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const portList = m[2]?.replace(/\s+/g, '') ?? '';
    out.push({ name: m[1], zeroPorts: portList === '' || portList === '()' });
  }
  return out;
}

function isTestbenchName(name: string): boolean {
  return /(^|_)(tb|test|testbench)($|_)/i.test(name) || /_tb$/i.test(name) || /^tb_/i.test(name);
}

function hasInstantiation(body: string, cand: string): boolean {
  const re = new RegExp(`\\b${cand.replace(/\$/g, '\\$')}\\b`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    let i = m.index + m[0].length;
    if (i >= body.length || !/\s/.test(body[i])) continue;
    while (i < body.length && /\s/.test(body[i])) i++;
    if (body[i] === '#') {
      i++;
      while (i < body.length && /\s/.test(body[i])) i++;
      if (body[i] !== '(') continue;
      let depth = 1;
      i++;
      while (i < body.length && depth > 0) {
        if (body[i] === '(') depth++;
        else if (body[i] === ')') depth--;
        i++;
      }
      if (depth !== 0) continue;
      while (i < body.length && /\s/.test(body[i])) i++;
    }
    if (/^[a-zA-Z_][a-zA-Z0-9_$]*\s*\(/.test(body.slice(i))) {
      return true;
    }
  }
  return false;
}

/**
 * Build a `LoadedProject` from a map of project-relative POSIX paths.
 * Uses `owaveform.json` if present, otherwise auto-discovers `.v`/`.sv` sources
 * and `.vh`/`.svh` headers.
 */
export function buildLoadedProject(
  rawFiles: ReadonlyMap<string, string>,
  projectName = 'project',
): LoadedProject {
  const files = new Map<string, string>();
  let totalBytes = 0;
  for (const [rawPath, content] of rawFiles) {
    const safe = normalizeProjectPath(rawPath, { label: `project file "${rawPath}"` });
    const parts = safe.split('/');
    if (parts.some((seg) => SKIP_DIRS.has(seg))) continue;
    totalBytes += content.length;
    if (files.size >= MAX_PROJECT_FILES || totalBytes > MAX_PROJECT_TOTAL_BYTES) {
      throw new ProjectError(
        `project exceeds size limits (${MAX_PROJECT_FILES} files / ${Math.round(MAX_PROJECT_TOTAL_BYTES / (1024 * 1024))} MiB)`,
        { code: 'INVALID_MANIFEST' },
      );
    }
    files.set(safe, content);
  }

  const manifestRaw = files.get('owaveform.json');
  const hasManifest = manifestRaw !== undefined;
  let manifest: ProjectManifest;

  const allModules: string[] = [];
  const modSet = new Set<string>();
  const detectedTbs = new Set<string>();
  const fileModules = new Map<string, string[]>();

  const verilogPaths = [...files.keys()]
    .filter((p) => SOURCE_EXT.test(p) || INCLUDE_EXT.test(p))
    .sort((a, b) => a.localeCompare(b));

  for (const p of verilogPaths) {
    const scanned = scanModuleNames(files.get(p)!);
    fileModules.set(
      p,
      scanned.map((s) => s.name),
    );
    for (const s of scanned) {
      if (!modSet.has(s.name)) {
        modSet.add(s.name);
        allModules.push(s.name);
      }
      if (s.zeroPorts || isTestbenchName(s.name)) {
        detectedTbs.add(s.name);
      }
    }
  }

  if (hasManifest) {
    manifest = parseManifest(manifestRaw);
  } else {
    const allSourceFiles = verilogPaths.filter((p) => SOURCE_EXT.test(p));
    if (allSourceFiles.length === 0) {
      throw new ProjectError('no .v or .sv files found in folder or archive', {
        code: 'MISSING_FILE',
      });
    }
    // Plain folder auto-discovery: if multiple sibling testbench files define
    // the exact same module name (e.g. Traffic_Test_A..H.v all defining
    // `module Traffic_Test`), include only the first one in `manifest.files`
    // so the folder compiles out of the box (other files remain in the tree).
    const seenMods = new Set<string>();
    const sourceFiles: string[] = [];
    for (const f of allSourceFiles) {
      const mods = fileModules.get(f) ?? [];
      const isDupTbOnly =
        mods.length > 0 && mods.every((m) => seenMods.has(m) && detectedTbs.has(m));
      if (isDupTbOnly) continue;
      for (const m of mods) seenMods.add(m);
      sourceFiles.push(f);
    }
    const incDirs = new Set<string>();
    for (const p of verilogPaths) {
      if (INCLUDE_EXT.test(p)) incDirs.add(dirnamePosix(p));
    }
    const orderedSourceFiles = orderFilesByPackages(sourceFiles, files);
    const tbs = allModules.filter((m) => detectedTbs.has(m));
    const nonTbs = allModules.filter((m) => !detectedTbs.has(m));
    // Prefer an uninstantiated top-level module over alphabetical leaf modules
    // (e.g. pick `cpu` over `ALU`), breaking ties by number of instantiated
    // submodules so the richest hierarchy root wins (e.g. `cpu` over standalone
    // peripherals like `DMA` / `external_device`).
    const instantiated = new Set<string>();
    const childCount = new Map<string, number>();
    if (nonTbs.length > 1) {
      const modBodyRe = /\bmodule\s+([a-zA-Z_][a-zA-Z0-9_$]*)\b[\s\S]*?\bendmodule\b/g;
      for (const f of orderedSourceFiles) {
        const clean = stripComments(files.get(f) ?? '');
        let mm: RegExpExecArray | null;
        while ((mm = modBodyRe.exec(clean)) !== null) {
          const owner = mm[1];
          const body = mm[0];
          let count = childCount.get(owner) ?? 0;
          for (const cand of nonTbs) {
            if (cand === owner) continue;
            if (hasInstantiation(body, cand)) {
              instantiated.add(cand);
              count++;
            }
          }
          childCount.set(owner, count);
        }
      }
    }
    const uninstantiatedNonTbs = nonTbs.filter((m) => !instantiated.has(m));
    const topCandidates = uninstantiatedNonTbs.length ? uninstantiatedNonTbs : nonTbs;
    topCandidates.sort((a, b) => (childCount.get(b) ?? 0) - (childCount.get(a) ?? 0));
    const top = topCandidates[0] ?? tbs[0] ?? 'top';
    manifest = {
      version: 1,
      owaveform: OWAVEFORM_VERSION,
      files: orderedSourceFiles,
      ...(incDirs.size ? { includeDirs: [...incDirs].sort() } : {}),
      top,
      ...(tbs.length ? { testbenches: tbs } : {}),
    };
  }

  const testbenches = manifest.testbenches?.length
    ? [...manifest.testbenches]
    : allModules.filter((m) => detectedTbs.has(m));

  // If a manifest explicitly specifies `top`, start on `top` unless `top` is a
  // design module and no manifest was provided (for plain folders like
  // dec_4_to_16/, running the testbench directly shows the intended waveform).
  const selectedRoot = hasManifest ? manifest.top : (testbenches[0] ?? manifest.top);

  const tree: ProjectFileInfo[] = [];
  const listedSet = new Set(manifest.files);
  for (const f of manifest.files) {
    tree.push({ path: f, kind: 'source', modules: fileModules.get(f) ?? [] });
  }
  for (const p of verilogPaths) {
    if (listedSet.has(p)) continue;
    tree.push({
      path: p,
      kind: INCLUDE_EXT.test(p) ? 'include' : 'source',
      modules: fileModules.get(p) ?? [],
    });
  }
  if (hasManifest) {
    tree.push({ path: 'owaveform.json', kind: 'manifest', modules: [] });
  }

  const activeFile = manifest.files[0] ?? tree[0]?.path ?? '';

  return {
    name: projectName,
    hasManifest,
    manifest,
    files,
    modules: allModules.length ? allModules : [manifest.top],
    testbenches,
    selectedRoot,
    activeFile,
    tree,
  };
}

/** Load a project from a ZIP archive File or ArrayBuffer. */
export async function loadProjectFromZip(
  data: ArrayBuffer | Uint8Array,
  zipFileName = 'project.zip',
): Promise<LoadedProject> {
  const { name, files } = await readZipArchive(data);
  const baseName = name || zipFileName.replace(/\.zip$/i, '') || 'project';
  return buildLoadedProject(files, baseName);
}

function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error(`failed to read ${file.name}`));
    reader.readAsText(file);
  });
}

/** Load a project from a `<input type="file" webkitdirectory>` FileList. */
export async function loadProjectFromFileList(fileList: FileList | File[]): Promise<LoadedProject> {
  const arr = Array.from(fileList);
  if (arr.length === 0) {
    throw new ProjectError('no files selected', { code: 'MISSING_FILE' });
  }
  const files = new Map<string, string>();
  let rootName = 'project';
  for (const f of arr) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    const parts = rel.split('/');
    if (parts.length > 1) {
      rootName = parts[0];
      const sub = parts.slice(1).join('/');
      if (parts.some((seg: string) => SKIP_DIRS.has(seg))) continue;
      if (!isProjectTextFile(sub)) continue;
      files.set(sub, await readFileText(f));
    } else if (isProjectTextFile(f.name)) {
      files.set(f.name, await readFileText(f));
    }
  }
  return buildLoadedProject(files, rootName);
}

function isProjectTextFile(path: string): boolean {
  return (
    path === 'owaveform.json' ||
    SOURCE_EXT.test(path) ||
    INCLUDE_EXT.test(path) ||
    /\.mem$/i.test(path) ||
    /\.hex$/i.test(path)
  );
}

/** Load a project from a File System Access API `FileSystemDirectoryHandle`. */
export async function loadProjectFromDirectoryHandle(dirHandle: any): Promise<LoadedProject> {
  const files = new Map<string, string>();
  async function walk(handle: any, prefix: string): Promise<void> {
    for await (const [name, entry] of handle.entries()) {
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (entry.kind === 'directory') {
        await walk(entry, rel);
      } else if (entry.kind === 'file' && isProjectTextFile(rel)) {
        const f: File = await entry.getFile();
        files.set(rel, await f.text());
      }
    }
  }
  await walk(dirHandle, '');
  return buildLoadedProject(files, dirHandle.name || 'project');
}

/** Load a project from a drag-and-drop `DataTransfer` containing a folder entry. */
export async function loadProjectFromDataTransfer(dt: DataTransfer): Promise<LoadedProject | null> {
  const items = dt.items ? Array.from(dt.items) : [];
  const entries: any[] = items
    .map((it) => (it as DataTransferItem & { webkitGetAsEntry?: () => any }).webkitGetAsEntry?.())
    .filter(Boolean);

  const dirEntry: any = entries.find((e) => e && e.isDirectory);
  if (!dirEntry) return null;

  const files = new Map<string, string>();
  async function readEntry(entry: any, prefix: string): Promise<void> {
    if (entry.isFile) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!isProjectTextFile(rel)) return;
      const f = await new Promise<File>((res, rej) => entry.file(res, rej));
      files.set(rel, await f.text());
    } else if (entry.isDirectory) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) return;
      const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise<any[]>((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await readEntry(child, nextPrefix);
      }
    }
  }

  const reader = dirEntry.createReader();
  for (;;) {
    const batch = await new Promise<any[]>((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) break;
    for (const child of batch) await readEntry(child, '');
  }
  return buildLoadedProject(files, dirEntry.name || 'project');
}

/**
 * Load a shareable `ProjectBundle` (from `#proj=` or a downloaded `.json`
 * bundle) into a `LoadedProject`, returning any version or content-hash
 * mismatch warnings.
 */
export function loadProjectFromBundle(raw: string | unknown): {
  project: LoadedProject;
  bundle: ProjectBundle;
  warnings: string[];
} {
  const { bundle, warnings } = parseProjectBundle(raw);
  const files = new Map<string, string>(Object.entries(bundle.files));
  files.set('owaveform.json', JSON.stringify(bundle.manifest, null, 2));
  const project = buildLoadedProject(files, bundle.name || bundle.manifest.top || 'shared-project');
  project.selectedRoot = bundle.manifest.top;
  return { project, bundle, warnings };
}
