/*
 * Multi-file Verilog project compiler (DOM-free, Node-free).
 *
 * Preprocesses files in explicit manifest order with shared macro state,
 * resolves `include directives relative to the including file's directory then
 * `includeDirs` (matching Icarus), remaps parse and elaboration diagnostics to
 * original `<file>:<line>:<col>`, enforces unique module names across files,
 * and computes reachable files for the chosen root module.
 */
import {
  parse,
  preprocess,
  SyntaxError as GrammarSyntaxError,
  type Design as AstDesign,
  type GenItem,
  type ImportDecl,
  type Inst,
  type Loc,
  type Module,
  type PackageDecl,
  type SourceLine,
} from '@owaveform/grammar';
import { elaborate, type Design } from '@owaveform/kernel';
import {
  dirnamePosix,
  normalizeProjectPath,
  parseManifest,
  ProjectError,
  resolveIncludePath,
  type ProjectManifest,
} from './manifest.js';

export interface ProjectInput {
  manifest: ProjectManifest;
  /** Map or Record from project-relative POSIX path -> UTF-8 source text. */
  files: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

export interface CompileOptions {
  /** Override root module to elaborate (e.g., a testbench name instead of manifest.top). */
  top?: string;
}

export interface ModuleLocation {
  name: string;
  file: string;
  /** 1-based line number in `file`. */
  line: number;
}

export interface CompiledProject {
  manifest: ProjectManifest;
  /** Root module actually elaborated (`opts.top ?? manifest.top`). */
  rootModule: string;
  /** Elaborated kernel Design ready for `simulate()`. */
  design: Design;
  /** Combined parsed AST across all project files. */
  ast: AstDesign;
  /** All modules declared across the project with their source file and line. */
  modules: Map<string, ModuleLocation>;
  /** All SystemVerilog packages declared across the project with their source file and line. */
  packages: Map<string, ModuleLocation>;
  /** All project-relative paths read during compilation (listed files + resolved includes). */
  loadedFiles: string[];
  /** Project-relative paths needed to compile and simulate `rootModule`. */
  reachableFiles: string[];
  /** Non-fatal preprocessor warnings. */
  warnings: string[];
  /** Combined preprocessed Verilog source. */
  source: string;
  /** 1-to-1 line map for `source` back to original `{ file, line }`. */
  lineMap: SourceLine[];
}

function toFileMap(
  files: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): Map<string, string> {
  const out = new Map<string, string>();
  const entries = files instanceof Map ? files.entries() : Object.entries(files);
  for (const [rawPath, content] of entries) {
    const norm = normalizeProjectPath(rawPath, { label: `project file "${rawPath}"` });
    out.set(norm, content);
  }
  return out;
}

function definesEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (!b.has(k) || b.get(k) !== v) return false;
  }
  return true;
}

function collectInsts(items: GenItem[], into: Inst[]): void {
  for (const item of items) {
    if (item.type === 'inst') into.push(item);
    else if (item.type === 'generate') collectInsts(item.items, into);
    else if (item.type === 'genfor') collectInsts(item.body.items, into);
    else if (item.type === 'genif') {
      collectInsts(item.then.items, into);
      if (item.else) collectInsts(item.else.items, into);
    }
  }
}

function overridableParamsOf(mod: Module): string[] {
  const names: string[] = [];
  for (const p of mod.params) names.push(p.name);
  for (const item of mod.items) {
    if (item.type === 'paramdecl' && item.kind === 'parameter') {
      for (const p of item.params) names.push(p.name);
    }
  }
  return names;
}

function stripCommentsAndStrings(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"/g, ' ');
}

/**
 * Lightweight lexical scan of SystemVerilog `package` declarations and
 * `pkg::` / `import pkg::` references in a source file (used to order
 * auto-discovered project files before full preprocessing and parsing).
 */
export function scanPackageInfo(src: string): { declared: string[]; referenced: string[] } {
  const clean = stripCommentsAndStrings(src);
  const declared: string[] = [];
  const declSet = new Set<string>();
  const pkgRe = /\bpackage\s+([a-zA-Z_][a-zA-Z0-9_$]*)\s*;/g;
  let m: RegExpExecArray | null;
  while ((m = pkgRe.exec(clean)) !== null) {
    if (!declSet.has(m[1])) {
      declSet.add(m[1]);
      declared.push(m[1]);
    }
  }
  const referenced: string[] = [];
  const refSet = new Set<string>();
  const refRe = /\b([a-zA-Z_][a-zA-Z0-9_$]*)\s*::/g;
  while ((m = refRe.exec(clean)) !== null) {
    const pkg = m[1];
    if (!declSet.has(pkg) && !refSet.has(pkg)) {
      refSet.add(pkg);
      referenced.push(pkg);
    }
  }
  return { declared, referenced };
}

/**
 * Topologically order `paths` so files declaring SystemVerilog packages appear
 * ahead of files that import or reference those packages, while preserving the
 * original relative order of independent files.
 */
export function orderFilesByPackages(
  paths: readonly string[],
  files: ReadonlyMap<string, string>,
): string[] {
  const declFileByPkg = new Map<string, string>();
  const refsByFile = new Map<string, string[]>();
  for (const p of paths) {
    const info = scanPackageInfo(files.get(p) ?? '');
    for (const pkg of info.declared) {
      if (!declFileByPkg.has(pkg)) declFileByPkg.set(pkg, p);
    }
    refsByFile.set(p, info.referenced);
  }
  if (declFileByPkg.size === 0) return [...paths];

  const pathSet = new Set(paths);
  const state = new Map<string, 1 | 2>();
  const ordered: string[] = [];
  const visit = (file: string): void => {
    const st = state.get(file);
    if (st === 2 || st === 1) return;
    state.set(file, 1);
    for (const pkg of refsByFile.get(file) ?? []) {
      const dep = declFileByPkg.get(pkg);
      if (dep && dep !== file && pathSet.has(dep)) visit(dep);
    }
    state.set(file, 2);
    ordered.push(file);
  };
  for (const p of paths) visit(p);
  return ordered;
}

function collectAstPkgRefs(node: unknown, into: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const el of node) collectAstPkgRefs(el, into);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.type === 'str') return;
  if (rec.type === 'import' && Array.isArray((rec as unknown as ImportDecl).items)) {
    for (const it of (rec as unknown as ImportDecl).items) into.add(it.pkg);
  }
  for (const key of ['name', 'tname', 'sig'] as const) {
    const val = rec[key];
    if (typeof val === 'string') {
      const idx = val.indexOf('::');
      if (idx > 0) into.add(val.slice(0, idx));
    }
  }
  for (const [k, v] of Object.entries(rec)) {
    if (k === 'loc') continue;
    if (v && typeof v === 'object') collectAstPkgRefs(v, into);
  }
}

function mapLine(lineMap: SourceLine[], line: number): SourceLine {
  if (lineMap.length === 0) return { file: '<project>', line: 1 };
  const idx = Math.max(0, Math.min(line - 1, lineMap.length - 1));
  return lineMap[idx];
}

export function compileProject(input: ProjectInput, opts: CompileOptions = {}): CompiledProject {
  const manifest = parseManifest(input.manifest);
  const fileMap = toFileMap(input.files);

  const combinedLines: string[] = [];
  const lineMap: SourceLine[] = [];
  const warnings: string[] = [];
  const loadedFilesSet = new Set<string>();
  const includeGraph = new Map<string, Set<string>>();
  const includedByRoot = new Map<string, Set<string>>();
  const macroModifyingFiles = new Set<string>();

  let defines = new Map<string, string>(Object.entries(manifest.defines ?? {}));
  const includeDirs = manifest.includeDirs ?? [];

  for (const file of manifest.files) {
    const content = fileMap.get(file);
    if (content === undefined) {
      throw new ProjectError(`missing project file "${file}" (tried: ${file})`, {
        code: 'MISSING_FILE',
        file,
        tried: [file],
      });
    }
    loadedFilesSet.add(file);
    const prevDefines = new Map(defines);

    const res = preprocess(content, {
      file,
      defines: Object.fromEntries(defines),
      include: (incPath, fromFile, fromLine, includeStack, currentDefines, entryDefinesStack) => {
        const fromDir = dirnamePosix(fromFile);
        const searchDirs = [fromDir, ...includeDirs];
        const tried: string[] = [];
        const triedSet = new Set<string>();

        for (const dir of searchDirs) {
          const candidate = resolveIncludePath(dir, incPath, fromFile, fromLine);
          if (triedSet.has(candidate)) continue;
          triedSet.add(candidate);
          tried.push(candidate);

          const incContent = fileMap.get(candidate);
          if (incContent !== undefined) {
            const isCycle =
              includeStack.length >= 64 ||
              includeStack.some(
                (anc, idx) =>
                  anc === candidate &&
                  (!currentDefines ||
                    !entryDefinesStack ||
                    definesEqual(entryDefinesStack[idx], currentDefines)),
              );
            if (isCycle) {
              const chain = [...includeStack, candidate].join(' -> ');
              throw new ProjectError(`${fromFile}:${fromLine}: include cycle detected: ${chain}`, {
                code: 'INCLUDE_CYCLE',
                file: fromFile,
                line: fromLine,
              });
            }
            loadedFilesSet.add(candidate);
            let edges = includeGraph.get(fromFile);
            if (!edges) {
              edges = new Set();
              includeGraph.set(fromFile, edges);
            }
            edges.add(candidate);
            let owners = includedByRoot.get(candidate);
            if (!owners) {
              owners = new Set();
              includedByRoot.set(candidate, owners);
            }
            owners.add(file);
            return { path: candidate, content: incContent };
          }
        }

        throw new ProjectError(
          `${fromFile}:${fromLine}: missing include "${incPath}" (tried: ${tried.join(', ')})`,
          {
            code: 'MISSING_INCLUDE',
            file: fromFile,
            line: fromLine,
            tried,
          },
        );
      },
    });

    if (!definesEqual(prevDefines, res.defines)) {
      macroModifyingFiles.add(file);
    }
    defines = res.defines;
    warnings.push(...res.warnings);

    const fileLines = res.source.split('\n');
    for (let i = 0; i < fileLines.length; i++) {
      combinedLines.push(fileLines[i]);
      lineMap.push(res.lineMap[i] ?? { file, line: i + 1 });
    }
  }

  const source = combinedLines.join('\n');
  const loadedFiles = [...loadedFilesSet];

  if (!source.trim()) {
    throw new ProjectError(
      `no Verilog modules found in project (searched files: ${loadedFiles.join(', ')})`,
      { code: 'MISSING_MODULE', tried: loadedFiles },
    );
  }

  let ast: AstDesign;
  try {
    ast = parse(source);
  } catch (err) {
    if (err instanceof GrammarSyntaxError && err.location) {
      const orig = mapLine(lineMap, err.location.start.line);
      const col = err.location.start.column;
      throw new ProjectError(`${orig.file}:${orig.line}:${col}: ${err.message}`, {
        code: 'PARSE_ERROR',
        file: orig.file,
        line: orig.line,
        column: col,
      });
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new ProjectError(msg, { code: 'PARSE_ERROR' });
  }

  // Build cross-file package and module indices and reject duplicates naming both files and lines.
  const packages = new Map<string, ModuleLocation>();
  const astPackages = new Map<string, PackageDecl>();
  for (const pkg of ast.packages ?? []) {
    const orig = pkg.loc ? mapLine(lineMap, pkg.loc.start.line) : { file: '<project>', line: 1 };
    const existing = packages.get(pkg.name);
    if (existing) {
      throw new ProjectError(
        `duplicate package "${pkg.name}": defined in ${existing.file}:${existing.line} and ${orig.file}:${orig.line}`,
        {
          code: 'DUPLICATE_PACKAGE',
          file: orig.file,
          line: orig.line,
        },
      );
    }
    packages.set(pkg.name, { name: pkg.name, file: orig.file, line: orig.line });
    astPackages.set(pkg.name, pkg);
  }

  const modules = new Map<string, ModuleLocation>();
  const astModules = new Map<string, Module>();
  for (const mod of ast.modules) {
    const orig = mod.loc ? mapLine(lineMap, mod.loc.start.line) : { file: '<project>', line: 1 };
    const existing = modules.get(mod.name);
    if (existing) {
      throw new ProjectError(
        `duplicate module "${mod.name}": defined in ${existing.file}:${existing.line} and ${orig.file}:${orig.line}`,
        {
          code: 'DUPLICATE_MODULE',
          file: orig.file,
          line: orig.line,
        },
      );
    }
    modules.set(mod.name, { name: mod.name, file: orig.file, line: orig.line });
    astModules.set(mod.name, mod);
  }

  const rootModule = opts.top?.trim() || manifest.top;
  if (!modules.has(rootModule)) {
    throw new ProjectError(
      `missing module "${rootModule}" (searched files: ${loadedFiles.join(', ')})`,
      {
        code: 'MISSING_MODULE',
        tried: loadedFiles,
      },
    );
  }

  // Elaborate and translate module/parameter errors into file:line diagnostics.
  let design: Design;
  try {
    design = elaborate(ast, rootModule);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const errLoc = (err as { loc?: Loc })?.loc;
    const missingModMatch = /^unknown module: (.+)$/.exec(msg);
    if (missingModMatch) {
      const missingName = missingModMatch[1];
      const site = errLoc
        ? undefined
        : findInstSite(astModules, rootModule, (inst) => inst.mod === missingName);
      const orig = errLoc
        ? mapLine(lineMap, errLoc.start.line)
        : site?.loc
          ? mapLine(lineMap, site.loc.start.line)
          : undefined;
      const prefix = orig ? `${orig.file}:${orig.line}: ` : '';
      throw new ProjectError(
        `${prefix}missing module "${missingName}" (searched files: ${loadedFiles.join(', ')})`,
        {
          code: 'MISSING_MODULE',
          file: orig?.file,
          line: orig?.line,
          tried: loadedFiles,
        },
      );
    }

    const badParamMatch = /^invalid parameter override (.+) on module (.+)$/.exec(msg);
    if (badParamMatch) {
      const paramLabel = badParamMatch[1];
      const modName = badParamMatch[2];
      const targetMod = astModules.get(modName);
      const targetLoc = modules.get(modName);
      const avail = targetMod ? overridableParamsOf(targetMod) : [];
      const site = errLoc
        ? undefined
        : findInstSite(astModules, rootModule, (inst) => inst.mod === modName);
      const orig = errLoc
        ? mapLine(lineMap, errLoc.start.line)
        : site?.loc
          ? mapLine(lineMap, site.loc.start.line)
          : undefined;
      const prefix = orig ? `${orig.file}:${orig.line}: ` : '';
      const defInfo = targetLoc ? `defined in ${targetLoc.file}:${targetLoc.line}; ` : '';
      const availInfo = avail.length ? avail.join(', ') : 'none';
      throw new ProjectError(
        `${prefix}missing parameter ${paramLabel} on module "${modName}" (${defInfo}available parameters: ${availInfo})`,
        {
          code: 'MISSING_PARAMETER',
          file: orig?.file,
          line: orig?.line,
          tried: avail,
        },
      );
    }

    if (errLoc) {
      const orig = mapLine(lineMap, errLoc.start.line);
      throw new ProjectError(`${orig.file}:${orig.line}: ${msg}`, {
        code: 'ELABORATION_ERROR',
        file: orig.file,
        line: orig.line,
      });
    }
    throw new ProjectError(msg, { code: 'ELABORATION_ERROR' });
  }

  // Compute reachable files for `rootModule` (for G1.3 sharing & minimal bundles).
  const reachableModules = new Set<string>();
  const modQueue: string[] = [rootModule];
  while (modQueue.length > 0) {
    const cur = modQueue.shift()!;
    if (reachableModules.has(cur)) continue;
    reachableModules.add(cur);
    const mod = astModules.get(cur);
    if (!mod) continue;
    const insts: Inst[] = [];
    collectInsts(mod.items, insts);
    for (const inst of insts) {
      if (astModules.has(inst.mod) && !reachableModules.has(inst.mod)) {
        modQueue.push(inst.mod);
      }
    }
  }

  const reachableSet = new Set<string>();
  const addWithIncludes = (file: string): void => {
    if (reachableSet.has(file)) return;
    reachableSet.add(file);
    const incs = includeGraph.get(file);
    if (incs) {
      for (const inc of incs) addWithIncludes(inc);
    }
  };

  const addFileAndOwners = (file: string): void => {
    addWithIncludes(file);
    const owners = includedByRoot.get(file);
    if (owners) {
      for (const owner of owners) addWithIncludes(owner);
    }
  };

  for (const modName of reachableModules) {
    const loc = modules.get(modName);
    if (loc) addFileAndOwners(loc.file);
  }

  if (astPackages.size > 0) {
    const seedPkgRefs = new Set<string>();
    for (const modName of reachableModules) {
      const mod = astModules.get(modName);
      if (mod) collectAstPkgRefs(mod, seedPkgRefs);
    }
    for (const uImp of ast.imports ?? []) {
      const orig = uImp.loc ? mapLine(lineMap, uImp.loc.start.line) : undefined;
      if (!orig || reachableSet.has(orig.file)) {
        for (const it of uImp.items) seedPkgRefs.add(it.pkg);
      }
    }
    const reachablePackages = new Set<string>();
    const pkgQueue = [...seedPkgRefs];
    while (pkgQueue.length > 0) {
      const curPkg = pkgQueue.shift()!;
      if (reachablePackages.has(curPkg)) continue;
      const pkgAst = astPackages.get(curPkg);
      if (!pkgAst) continue;
      reachablePackages.add(curPkg);
      const nestedRefs = new Set<string>();
      collectAstPkgRefs(pkgAst, nestedRefs);
      for (const r of nestedRefs) {
        if (!reachablePackages.has(r)) pkgQueue.push(r);
      }
    }
    for (const pkgName of reachablePackages) {
      const loc = packages.get(pkgName);
      if (loc) addFileAndOwners(loc.file);
    }
  }

  // Preserve any earlier listed file that modifies preprocessor defines before
  // the last reachable manifest file, so macro expansion remains identical.
  let lastReachableIdx = -1;
  for (let i = 0; i < manifest.files.length; i++) {
    if (reachableSet.has(manifest.files[i])) lastReachableIdx = i;
  }
  for (let i = 0; i < lastReachableIdx; i++) {
    const f = manifest.files[i];
    if (macroModifyingFiles.has(f)) addWithIncludes(f);
  }

  const reachableFiles = loadedFiles.filter((f) => reachableSet.has(f));

  return {
    manifest,
    rootModule,
    design,
    ast,
    modules,
    packages,
    loadedFiles,
    reachableFiles,
    warnings,
    source,
    lineMap,
  };
}

function findInstSite(
  astModules: Map<string, Module>,
  rootModule: string,
  pred: (inst: Inst) => boolean,
): Inst | undefined {
  const visited = new Set<string>();
  const queue: string[] = [rootModule];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (visited.has(name)) continue;
    visited.add(name);
    const mod = astModules.get(name);
    if (!mod) continue;
    const insts: Inst[] = [];
    collectInsts(mod.items, insts);
    for (const inst of insts) {
      if (pred(inst)) return inst;
      if (astModules.has(inst.mod)) queue.push(inst.mod);
    }
  }
  return undefined;
}
