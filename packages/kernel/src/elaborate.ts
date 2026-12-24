/*
 * Elaboration: flatten a parsed design into a single runtime Design while
 * preserving full lexical generate/procedural-block scoping (F160) and
 * two-pass hierarchical name resolution (F162).
 *
 * Pass 1 builds the lexical/hierarchical scope tree (`LexScope`): evaluates
 * module parameters (including typed parameters and `parameter type`), enum
 * constants, packed structs/unions/arrays, and generate constructs (`genif` /
 * `genfor`, numbered per IEEE 1364-2005 §12.4.3), instantiates child modules,
 * creates lexical scopes for named/declaration-bearing procedural blocks, and
 * declares all ports, signals, memories, tasks, and function headers.
 *
 * Pass 2 elaborates function bodies, declaration initializers, continuous
 * assignments, processes, casts, assignment patterns, packed projections,
 * array/bit query system functions, and port connections across the completed
 * scope tree.
 */
import type {
  Always,
  AssignPattern,
  Block,
  BlockDeclItem,
  Conn,
  Decl,
  Design as AstDesign,
  EnumTypeSpec,
  Expr,
  FunctionDecl,
  GateInst,
  GenBody,
  GenIf,
  GenItem,
  HierSeg,
  HierStep,
  ImportDecl,
  Initial,
  IntKind,
  Loc,
  LValue,
  Module,
  NetKind,
  Range,
  Select,
  SensItem,
  Stmt,
  Str,
  TaskCall,
  TopItem,
  TypeSpec,
} from '@owaveform/grammar';
import type {
  ContAssign,
  Design,
  RtExpr,
  RtFunction,
  RtLValue,
  RtStmt,
  RtTask,
  Signal,
} from './types.js';
import {
  BIT_VECTOR_FNS,
  builtinTypeInfo,
  constPosition,
  constToNum,
  evalArrayQueryFromDims,
  evalConstant,
  intKindProps,
  isPure2StateConst,
  keyedArrayItems,
  lowerConstPackedPattern,
  lowerPackedPatternAST,
  maskConst,
  orderCallArgs,
  resolveCastTargetInEnv,
  resolveKindAndRange,
  resolveTypeSpecInEnv,
  SIZED,
  sliceParamPlanes,
  storeParam,
  strToNum,
  substConstExpr,
  substConstTypeSpec,
  type Constant,
  type ConstEnv,
  type DimBounds,
  type ParamEntry,
  type ResolvedDimsInfo,
  type ResolvedTypeInfo,
} from './constant.js';
import { constPos, exprSigned, exprWidth, maskOf } from './eval.js';

function errWithLoc(msg: string, loc?: Loc): Error {
  const err = new Error(msg) as Error & { loc?: Loc };
  if (loc) err.loc = loc;
  return err;
}

type ScopeEntry =
  | { kind: 'sig'; flat: string }
  | { kind: 'mem'; flat: string; left: number; right: number }
  | { kind: 'fn'; flat: string }
  | { kind: 'task'; flat: string }
  | {
      kind: 'mem2d';
      flat: string;
      base0: number;
      size0: number;
      base1: number;
      size1: number;
      left0: number;
      right0: number;
      left1: number;
      right1: number;
    };

/** The names local to a function body: its arguments, block locals, and return variable. */
type Locals = Map<
  string,
  {
    slot?: string;
    width: number;
    lsb: number;
    signed?: boolean;
    twoState?: boolean;
    typeInfo?: ResolvedTypeInfo;
  }
>;

interface PortInfo {
  name: string;
  dir: 'input' | 'output' | 'inout';
  flat: string;
  hasDefault?: boolean;
  typeInfo?: ResolvedTypeInfo;
}

type Pass2Action =
  | { kind: 'fnBody'; fn: RtFunction; body: Stmt; locals: Locals }
  | { kind: 'taskDefaults'; task: RtTask }
  | { kind: 'taskBody'; task: RtTask; body: Stmt }
  | { kind: 'gate'; item: GateInst }
  | { kind: 'declInit'; name: string; isWire: boolean; expr: Expr }
  | { kind: 'assign'; lv: LValue; expr: Expr }
  | { kind: 'always'; item: Always }
  | { kind: 'initial'; item: Initial }
  | { kind: 'conn'; conns: Conn[]; ports: PortInfo[]; instName: string }
  | { kind: 'child'; scope: LexScope };

interface LexScope {
  kind: 'module' | 'gen' | 'package' | 'unit';
  modName?: string;
  path: string;
  /** Enclosing lexical scope (`unit` scope at module/package root). */
  lexicalParent: LexScope | null;
  /** Shared map of elaborated package scopes in the design. */
  packages: Map<string, LexScope>;
  /** Explicit `import pkg::sym;` bindings (`sym -> pkg`). */
  explicitImports: Map<string, string>;
  /** Wildcard `import pkg::*;` package names in declaration order. */
  wildcardImports: string[];
  /** Child module instances, generate blocks, tasks, and named procedural blocks. */
  children: Map<string, LexScope>;
  params: Map<string, ParamEntry>;
  paramEnv: ConstEnv;
  /** Functions declared here, by name, for calls in constant expressions. */
  constFns: Map<string, FunctionDecl>;
  typedefs: Map<string, TypeSpec>;
  /** Resolved packed type metadata per declared signal, memory element, or parameter. */
  types: Map<string, ResolvedTypeInfo>;
  dims: Map<string, ResolvedDimsInfo>;
  genvars: Set<string>;
  /** Declared lowest index of a vector in this scope, where it is not 0 (F154). */
  lsb: Map<string, number>;
  ranged: Map<string, number>;
  names: Map<string, ScopeEntry>;
  actions: Pass2Action[];
  /** Per-scope generate construct counter (`genblk1`, `genblk2`, ...). */
  genblkCount: number;
  /** Per-scope synthetic procedural block counter (`__blk1`, `__blk2`, ...). */
  procBlkCount: number;
  /** An interface instance's modports: member name -> direction, by modport. */
  modports?: Map<string, Map<string, string>>;
  /**
   * Set on the copy of an interface instance's scope that a port taking one
   * of its modports is bound to: only the members listed are reachable.
   */
  view?: ModportView;
}

interface ModportView {
  name: string;
  iface: string;
  dirs: Map<string, string>;
}

/** What a reference that went through a modport found: the member's direction there. */
interface ModportHit {
  dir: string;
  member: string;
  view: ModportView;
}

/** A module may not drive what its modport gives it as an input. */
function refuseModportInputWrite(target: string, hit: ModportHit | undefined): void {
  if (hit?.dir !== 'input') return;
  throw new Error(
    `assignment to ${target}: '${hit.member}' is an input of modport '${hit.view.name}' of interface ${hit.view.iface}`,
  );
}

/**
 * The direction `name` has in the modport `scope` is seen through, if it is
 * seen through one. A member the modport does not list is not reachable; the
 * interface's parameters always are.
 */
function modportHit(scope: LexScope, name: string): ModportHit | undefined {
  const view = scope.view;
  if (!view || scope.params.has(name)) return undefined;
  const dir = view.dirs.get(name);
  if (dir === undefined) {
    throw new Error(`'${name}' is not in modport '${view.name}' of interface ${view.iface}`);
  }
  return { dir, member: name, view };
}

const ARRAY_QUERY_FNS = new Set([
  'left',
  'right',
  'low',
  'high',
  'increment',
  'size',
  'dimensions',
  'unpacked_dimensions',
]);

/**
 * Dynamic `ConstEnv` view walking `scope -> scope.lexicalParent -> ...`
 * without copying maps on every generate loop iteration.
 */
function splitQualName(name: string): { pkg: string; sym: string } | null {
  const idx = name.indexOf('::');
  if (idx === -1) return null;
  return { pkg: name.slice(0, idx), sym: name.slice(idx + 2) };
}

function getPackageScope(scope: LexScope, pkgName: string, loc?: Loc): LexScope {
  const pkg = scope.packages.get(pkgName);
  if (!pkg) throw errWithLoc(`unknown package '${pkgName}'`, loc);
  return pkg;
}

function pkgHasSymbol(pkg: LexScope, sym: string): boolean {
  return pkg.params.has(sym) || pkg.typedefs.has(sym) || pkg.names.has(sym);
}

function applyImportDecl(scope: LexScope, imp: ImportDecl): void {
  for (const it of imp.items) {
    const pkg = getPackageScope(scope, it.pkg, imp.loc);
    if (it.name === '*') {
      if (!scope.wildcardImports.includes(it.pkg)) {
        scope.wildcardImports.push(it.pkg);
      }
    } else {
      if (!pkgHasSymbol(pkg, it.name)) {
        throw errWithLoc(`symbol '${it.name}' not found in package '${it.pkg}'`, imp.loc);
      }
      const prev = scope.explicitImports.get(it.name);
      if (prev !== undefined && prev !== it.pkg) {
        throw errWithLoc(
          `conflicting explicit import of '${it.name}' from packages '${prev}' and '${it.pkg}'`,
          imp.loc,
        );
      }
      scope.explicitImports.set(it.name, it.pkg);
    }
  }
}

function findImportedPackageInScope(s: LexScope, sym: string): LexScope | undefined {
  const expPkgName = s.explicitImports.get(sym);
  if (expPkgName !== undefined) {
    return getPackageScope(s, expPkgName);
  }
  let hit: LexScope | undefined;
  let hitName: string | undefined;
  for (const wPkgName of s.wildcardImports) {
    const wPkg = getPackageScope(s, wPkgName);
    if (pkgHasSymbol(wPkg, sym)) {
      if (hit && hitName !== wPkgName) {
        throw new Error(
          `ambiguous wildcard import of '${sym}' from packages '${hitName}' and '${wPkgName}'`,
        );
      }
      hit = wPkg;
      hitName = wPkgName;
    }
  }
  return hit;
}

class LexicalParamEnv {
  constructor(private readonly scope: LexScope) {}

  get(key: string): ParamEntry | undefined {
    const q = splitQualName(key);
    if (q) {
      const pkg = getPackageScope(this.scope, q.pkg);
      return pkg.params.get(q.sym);
    }
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      const p = s.params.get(key);
      if (p !== undefined) return p;
      if (s.names.has(key) || s.typedefs.has(key)) return undefined;
      const impPkg = findImportedPackageInScope(s, key);
      if (impPkg) return impPkg.params.get(key);
    }
    return undefined;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  resolveType = (name: string): ResolvedTypeInfo | undefined => {
    const q = splitQualName(name);
    if (q) {
      const pkg = getPackageScope(this.scope, q.pkg);
      const ts = pkg.typedefs.get(q.sym);
      return ts !== undefined ? resolveTypeSpecInEnv(ts, pkg.paramEnv) : undefined;
    }
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      const ts = s.typedefs.get(name);
      if (ts !== undefined) {
        return resolveTypeSpecInEnv(ts, s.paramEnv);
      }
      if (s.params.has(name) || s.names.has(name)) return undefined;
      const impPkg = findImportedPackageInScope(s, name);
      if (impPkg) {
        const pts = impPkg.typedefs.get(name);
        return pts !== undefined ? resolveTypeSpecInEnv(pts, impPkg.paramEnv) : undefined;
      }
    }
    return undefined;
  };

  resolveFunction = (name: string): { decl: FunctionDecl; env: ConstEnv } | undefined => {
    const found = (s: LexScope, sym: string) => {
      const decl = s.constFns.get(sym);
      return decl ? { decl, env: s.paramEnv } : undefined;
    };
    const q = splitQualName(name);
    if (q) return found(getPackageScope(this.scope, q.pkg), q.sym);
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      const f = found(s, name);
      if (f) return f;
      if (s.params.has(name)) return undefined;
      const impPkg = findImportedPackageInScope(s, name);
      if (impPkg) return found(impPkg, name);
    }
    return undefined;
  };

  resolveDims = (name: string): ResolvedDimsInfo | undefined => {
    const q = splitQualName(name);
    if (q) {
      const pkg = getPackageScope(this.scope, q.pkg);
      return pkg.dims.get(q.sym);
    }
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      const d = s.dims.get(name);
      if (d !== undefined) return d;
      const impPkg = findImportedPackageInScope(s, name);
      if (impPkg) return impPkg.dims.get(name);
    }
    return undefined;
  };

  get size(): number {
    let total = this.scope.packages.size;
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      total += s.params.size + s.typedefs.size + s.explicitImports.size + s.wildcardImports.length;
    }
    return total;
  }
}

function overlayEnv(base: ConstEnv, key: string, entry: ParamEntry): ConstEnv {
  return {
    get: (k: string) => (k === key ? entry : base.get(k)),
    has: (k: string) => k === key || base.has(k),
    resolveType: base.resolveType,
    resolveDims: base.resolveDims,
    resolveFunction: base.resolveFunction,
    get size() {
      return base.size + 1;
    },
  } as unknown as ConstEnv;
}

function createScope(
  kind: 'module' | 'gen' | 'package' | 'unit',
  path: string,
  lexicalParent: LexScope | null,
  modName?: string,
  packages?: Map<string, LexScope>,
): LexScope {
  const scope: LexScope = {
    kind,
    ...(modName ? { modName } : {}),
    path,
    lexicalParent,
    packages: packages ?? lexicalParent?.packages ?? new Map(),
    explicitImports: new Map(),
    wildcardImports: [],
    children: new Map(),
    params: new Map(),
    paramEnv: new Map(),
    constFns: new Map(),
    typedefs: new Map(),
    types: new Map(),
    dims: new Map(),
    genvars: new Set(),
    lsb: new Map(),
    ranged: new Map(),
    names: new Map(),
    actions: [],
    genblkCount: 0,
    procBlkCount: 0,
  };
  scope.paramEnv = new LexicalParamEnv(scope) as unknown as ConstEnv;
  return scope;
}

function snapshotUnitScope(unit: LexScope): LexScope | null {
  if (
    unit.explicitImports.size === 0 &&
    unit.wildcardImports.length === 0 &&
    unit.params.size === 0 &&
    unit.typedefs.size === 0 &&
    unit.names.size === 0 &&
    unit.constFns.size === 0
  ) {
    return null;
  }
  const snap = createScope('unit', unit.path, null, undefined, unit.packages);
  for (const [k, v] of unit.explicitImports) snap.explicitImports.set(k, v);
  snap.wildcardImports.push(...unit.wildcardImports);
  for (const [k, v] of unit.params) snap.params.set(k, v);
  for (const [k, v] of unit.constFns) snap.constFns.set(k, v);
  for (const [k, v] of unit.typedefs) snap.typedefs.set(k, v);
  for (const [k, v] of unit.types) snap.types.set(k, v);
  for (const [k, v] of unit.dims) snap.dims.set(k, v);
  for (const [k, v] of unit.lsb) snap.lsb.set(k, v);
  for (const [k, v] of unit.ranged) snap.ranged.set(k, v);
  for (const [k, v] of unit.names) snap.names.set(k, v);
  return snap;
}

function enclosingModuleScope(scope: LexScope): LexScope {
  let cur = scope;
  while (cur.lexicalParent !== null && cur.kind !== 'module' && cur.kind !== 'package') {
    cur = cur.lexicalParent;
  }
  return cur;
}

function hasGenvar(scope: LexScope, name: string): boolean {
  for (let s: LexScope | null = scope; s !== null; s = s.lexicalParent) {
    if (s.genvars.has(name)) return true;
  }
  return false;
}

function findTypedef(
  scope: LexScope,
  name: string,
): { spec: TypeSpec; owner: LexScope } | undefined {
  const q = splitQualName(name);
  if (q) {
    const pkg = getPackageScope(scope, q.pkg);
    const t = pkg.typedefs.get(q.sym);
    return t !== undefined ? { spec: t, owner: pkg } : undefined;
  }
  for (let s: LexScope | null = scope; s !== null; s = s.lexicalParent) {
    const t = s.typedefs.get(name);
    if (t !== undefined) return { spec: t, owner: s };
    if (s.params.has(name) || s.names.has(name)) return undefined;
    const impPkg = findImportedPackageInScope(s, name);
    if (impPkg) {
      const pt = impPkg.typedefs.get(name);
      return pt !== undefined ? { spec: pt, owner: impPkg } : undefined;
    }
  }
  return undefined;
}

function isIntKind(k: string | null | undefined): k is IntKind {
  return k === 'integer' || k === 'byte' || k === 'shortint' || k === 'int' || k === 'longint';
}

/** Spread clones must not carry the evaluator's per-node width/sign caches (F10). */
function scrub<T extends object>(c: T): T {
  const r = c as Record<string, unknown>;
  delete r._sw;
  delete r._ss;
  delete r._cc;
  delete r._ac;
  delete r._wd;
  delete r._bl;
  delete r._cl;
  delete r._cls;
  delete r._sz;
  delete r._sc;
  return c;
}

/** The tasks a statement calls, by flat name. */
function taskCallsIn(st: RtStmt | null, into: Set<string>): void {
  if (!st) return;
  switch (st.type) {
    case 'delay':
    case 'event':
    case 'wait':
      return taskCallsIn(st.stmt, into);
    case 'block':
      for (const x of st.stmts) taskCallsIn(x, into);
      return;
    case 'if':
      taskCallsIn(st.then, into);
      return taskCallsIn(st.else, into);
    case 'case':
      for (const it of st.items) taskCallsIn(it.body, into);
      return;
    case 'for':
    case 'while':
    case 'dowhile':
    case 'repeat':
    case 'forever':
      return taskCallsIn(st.body, into);
    case 'taskcall':
      if (!st.isFnCall) into.add(st.name);
      return;
    default:
      return;
  }
}

/**
 * An automatic function with an output argument is run as a static task
 * (see outputFunction in the grammar), which is only the same thing while
 * it never calls itself, directly or through another task.
 */
function refuseRecursiveOutputFunctions(out: Design): void {
  for (const [flat, task] of out.tasks ?? []) {
    if (!task.automatic) continue;
    const seen = new Set<string>();
    const todo = [flat];
    while (todo.length) {
      const calls = new Set<string>();
      taskCallsIn(out.tasks!.get(todo.pop()!)?.body ?? null, calls);
      for (const c of calls) {
        if (c === flat) {
          throw new Error(
            `automatic function '${task.name}' has an output argument and calls itself: not supported`,
          );
        }
        if (!seen.has(c)) {
          seen.add(c);
          todo.push(c);
        }
      }
    }
  }
}

export function elaborate(ast: AstDesign, topName?: string): Design {
  const modules = new Map<string, Module>();
  for (const m of ast.modules) modules.set(m.name, m);

  const instantiated = new Set<string>();
  const scanInst = (items: GenItem[]): void => {
    for (const item of items) {
      if (item.type === 'inst') instantiated.add(item.mod);
      else if (item.type === 'generate') scanInst(item.items);
      else if (item.type === 'genfor') scanInst(item.body.items);
      else if (item.type === 'genif') {
        scanInst(item.then.items);
        if (item.else) scanInst(item.else.items);
      }
    }
  };
  for (const m of ast.modules) scanInst(m.items);
  let top: Module | undefined;
  if (topName) top = modules.get(topName);
  else
    top =
      modules.get('top') ??
      ast.modules.filter((m) => !instantiated.has(m.name) && !m.isInterface).at(-1) ??
      ast.modules.at(-1);
  if (!top) throw new Error('no module to elaborate' + (topName ? `: ${topName}` : ''));
  if (top.isInterface) throw new Error(`'${top.name}' is an interface: the top must be a module`);

  const out: Design = {
    name: top.name,
    aliases: new Map(),
    signals: new Map(),
    memories: new Map(),
    order: [],
    assigns: [],
    inits: [],
    processes: [],
    functions: new Map(),
    tasks: new Map(),
  };

  const procBlockScopes: ProcBlockScopes = new WeakMap();
  const packages = new Map<string, LexScope>();
  const modUnitScopes = new Map<Module, LexScope | null>();
  const runningUnit = createScope('unit', '$unit', null, undefined, packages);
  const topItems: TopItem[] = ast.topItems ?? ast.modules;

  for (const ti of topItems) {
    if (ti.type === 'import') {
      applyImportDecl(runningUnit, ti);
    } else if (ti.type === 'package') {
      if (packages.has(ti.name)) {
        throw errWithLoc('duplicate package: ' + ti.name, ti.loc);
      }
      const pkgScope = createScope(
        'package',
        ti.name,
        snapshotUnitScope(runningUnit),
        ti.name,
        packages,
      );
      packages.set(ti.name, pkgScope);
      elaborateItemsPass1(
        ti.items,
        pkgScope,
        modules,
        out,
        new Set(),
        procBlockScopes,
        false,
        packages,
        modUnitScopes,
      );
    } else if (ti.type === 'module') {
      modUnitScopes.set(ti, snapshotUnitScope(runningUnit));
    } else {
      elaborateItemsPass1(
        [ti],
        runningUnit,
        modules,
        out,
        new Set(),
        procBlockScopes,
        false,
        packages,
        modUnitScopes,
      );
    }
  }

  // Pass 1: build the full module/generate/block scope hierarchy and all declarations.
  const { scope: rootScope } = instantiatePass1(
    top,
    '',
    new Map(),
    new Map(),
    modules,
    out,
    new Set(),
    procBlockScopes,
    packages,
    modUnitScopes,
  );
  // Pass 2a: elaborate default subroutine argument expressions in their declaring scopes.
  elaboratePass2(runningUnit, rootScope, out, procBlockScopes, true);
  for (const pkgScope of packages.values()) {
    elaboratePass2(pkgScope, rootScope, out, procBlockScopes, true);
  }
  elaboratePass2(rootScope, rootScope, out, procBlockScopes, true);
  // Pass 2b: elaborate function bodies, initializers, assigns, processes, and connections.
  elaboratePass2(runningUnit, rootScope, out, procBlockScopes, false);
  for (const pkgScope of packages.values()) {
    elaboratePass2(pkgScope, rootScope, out, procBlockScopes, false);
  }
  elaboratePass2(rootScope, rootScope, out, procBlockScopes, false);
  refuseRecursiveOutputFunctions(out);
  return out;
}

function flatName(path: string, name: string): string {
  return path ? path + '.' + name : name;
}

const numNode = (value: number): Expr => ({
  type: 'num',
  width: 32,
  value: value >>> 0,
  signed: true,
});

const SCALAR = { width: 1, lsb: 0 };

const SCALAR_TYPE: ResolvedTypeInfo = {
  width: 1,
  lsb: 0,
  signed: false,
  twoState: false,
  dims: [{ left: 0, right: 0 }],
};

/** Is this an elaborated expression without names, so a constant? */
function isConstNode(e: RtExpr): boolean {
  switch (e.type) {
    case 'num':
      return !e.xmask && !e.zmask && !(e as { fill?: string }).fill;
    case 'un':
      return isConstNode(e.e);
    case 'bin':
      return isConstNode(e.l) && isConstNode(e.r);
    case 'cond':
      return isConstNode(e.c) && isConstNode(e.t) && isConstNode(e.f);
    case 'concat':
      return e.parts.every(isConstNode);
    case 'cast':
      return e.target.kind === 'resolved' && isConstNode(e.expr);
    default:
      return false;
  }
}

/**
 * The position of index `i` in a vector whose lowest index is `off`: i - off,
 * as an expression the evaluators read as a signed position (F154).
 */
function rebase(i: RtExpr, off: number, width: () => number, signed: () => boolean): Expr {
  const e = i as Expr;
  if (off === 0) return e;
  if (isConstNode(i)) return numNode(constPos(i) - off);
  const minus = (l: Expr, r: number): Expr => ({ type: 'bin', op: '-', l, r: numNode(r) });
  const leaf = i.type !== 'un' && i.type !== 'bin' && i.type !== 'cond';
  const w = width();
  if (leaf || w >= 32) return minus(e, off);
  const cut: Expr = { type: 'concat', parts: [e] };
  if (!signed()) return minus(cut, off);
  const s = 2 ** (w - 1);
  return minus({ type: 'bin', op: '^', l: cut, r: numNode(s) }, s + off);
}

/** Honest x-init (D13) at the signal's width; SystemVerilog's 2-state types
 * (`bit`, `byte`, `shortint`, `int`, `longint`, 2-state structs) start at 0 instead. */
function initPlanes(s: Signal): void {
  const n = Math.ceil(s.width / 32);
  s.wide = s.width > 32 ? new Uint32Array(n) : null;
  s.wideX = null;
  s.xmask = s.twoState ? 0 : maskOf(s.width);
  if (s.wide) {
    s.wideX = new Uint32Array(n).fill(s.xmask);
    if (s.xmask && s.width % 32) s.wideX[n - 1] = maskOf(s.width % 32);
  }
}

function declareSignal(
  out: Design,
  flat: string,
  dir: 'input' | 'output' | 'inout' | null,
  kind: 'wire' | 'reg' | null,
  width: number,
  signed = false,
  twoState = false,
): void {
  const prev = out.signals.get(flat);
  if (prev) {
    if (dir) prev.dir = dir;
    if (kind) prev.kind = kind;
    if (signed) prev.signed = true;
    if (twoState) {
      prev.twoState = true;
      initPlanes(prev);
    }
    if (width > 1 || !prev.widthSet) {
      prev.width = width;
      prev.widthSet = width > 1 || prev.widthSet;
      initPlanes(prev);
    }
    return;
  }
  const sig: Signal = {
    name: flat,
    width,
    widthSet: width > 1,
    dir: dir || null,
    kind: kind || null,
    signed,
    value: 0,
    zmask: 0,
    xmask: 0,
    twoState,
    wide: null,
    wideX: null,
    listeners: [],
  };
  initPlanes(sig);
  out.signals.set(flat, sig);
  out.order.push(flat);
}

function declareInScope(
  scope: LexScope,
  out: Design,
  name: string,
  dir: 'input' | 'output' | 'inout' | null,
  kind: 'wire' | 'reg' | 'logic' | 'bit' | null,
  hasExplicitRange: boolean,
  { width, lsb }: { width: number; lsb: number },
  signed = false,
  twoState = false,
  packedDims?: DimBounds[],
  typeInfo?: ResolvedTypeInfo,
): void {
  const flat = flatName(scope.path, name);
  const k = kind === 'logic' || kind === 'bit' ? 'reg' : kind;
  declareSignal(out, flat, dir, k, width, signed, twoState || kind === 'bit');
  if (!scope.names.has(name)) scope.names.set(name, { kind: 'sig', flat });
  if (typeInfo) {
    if (hasExplicitRange || !scope.types.has(name)) {
      scope.types.set(name, typeInfo);
    } else {
      const prevT = scope.types.get(name)!;
      if (signed && !prevT.signed) scope.types.set(name, { ...prevT, signed: true });
      if ((twoState || kind === 'bit') && !prevT.twoState) {
        scope.types.set(name, { ...scope.types.get(name)!, twoState: true });
      }
    }
  } else if (!scope.types.has(name)) {
    scope.types.set(name, {
      width,
      lsb,
      signed,
      twoState: twoState || kind === 'bit',
      dims: packedDims ?? [{ left: lsb + width - 1, right: lsb }],
    });
  }
  if (packedDims) {
    if (hasExplicitRange || !scope.dims.has(name)) {
      scope.dims.set(name, { dims: packedDims, unpacked: 0 });
    }
  } else if (!scope.dims.has(name)) {
    scope.dims.set(name, {
      dims: [{ left: lsb + width - 1, right: lsb }],
      unpacked: 0,
    });
  }
  if (hasExplicitRange) {
    const had = scope.ranged.get(name);
    if (had !== undefined && had !== lsb)
      throw new Error(`${name} is declared with lowest index ${had} and again with ${lsb}`);
    scope.ranged.set(name, lsb);
    if (lsb !== 0) {
      scope.lsb.set(name, lsb);
      out.signals.get(flat)!.lsb = lsb;
    }
  }
}

function constAt(scope: LexScope, e: Expr): number {
  return constPosition(evalConstant(e, scope.paramEnv));
}

/** Width and lowest index of a vector in `scope` (F154). */
function vectorInScope(scope: LexScope, range: Range | null): { width: number; lsb: number } {
  if (!range) return { width: 1, lsb: 0 };
  const lsb = constAt(scope, range.lsb);
  const width = constAt(scope, range.msb) - lsb + 1;
  if (width < 1) throw new Error('invalid range width: ' + width);
  if (width > 1024) throw new Error('signal widths > 1024 are not supported');
  return { width, lsb };
}

interface ParamDef {
  name: string;
  value: Expr;
  overridable: boolean;
  range: Range | null;
  packedDims?: Range[];
  signed?: boolean;
  dataType?: TypeSpec;
  enum?: { width: number | null; signed: boolean; twoState: boolean };
}

function collectEnumDefs(espec: EnumTypeSpec, into: ParamDef[]): void {
  const base = espec.base;
  let en: { width: number | null; signed: boolean; twoState: boolean };
  if (!base) {
    en = { width: 32, signed: true, twoState: true };
  } else if (isIntKind(base.kind)) {
    const p = intKindProps(base.kind);
    en = { width: p.width, signed: !!base.signed, twoState: p.twoState };
  } else {
    const twoState = base.kind === 'bit';
    en = base.range
      ? { width: null, signed: !!base.signed, twoState }
      : { width: 1, signed: !!base.signed, twoState };
  }
  let prev: string | null = null;
  for (const m of espec.members) {
    const one: Expr = { type: 'num', width: 32, value: 1, signed: true, unsized: true };
    const zero: Expr = { type: 'num', width: 32, value: 0, signed: true, unsized: true };
    const value: Expr =
      m.value ??
      (prev === null ? zero : { type: 'bin', op: '+', l: { type: 'id', name: prev }, r: one });
    into.push({
      name: m.name,
      value,
      overridable: false,
      range: base?.range ?? null,
      packedDims: base?.packedDims,
      enum: en,
    });
    prev = m.name;
  }
}

function collectEnumsFromTypeSpec(spec: TypeSpec | undefined, into: ParamDef[]): void {
  if (!spec) return;
  if (spec.t === 'enum') {
    collectEnumDefs(spec, into);
  } else if (spec.t === 'struct' || spec.t === 'union') {
    for (const m of spec.members) collectEnumsFromTypeSpec(m.spec, into);
  }
}

function evalEnumsFromTypeSpecInScope(scope: LexScope, spec: TypeSpec | undefined): void {
  if (!spec) return;
  const defs: ParamDef[] = [];
  collectEnumsFromTypeSpec(spec, defs);
  for (const d of defs) evalParamDefInScope(scope, d);
}

function evalParamDefInScope(scope: LexScope, def: ParamDef, ovExpr?: Expr): void {
  const emptyEnv = new Map() as unknown as ConstEnv;
  if (def.dataType || (def.packedDims && def.packedDims.length > 1)) {
    const info = def.dataType
      ? resolveTypeSpecInEnv(def.dataType, scope.paramEnv)
      : resolveKindAndRange('logic', !!def.signed, def.range, scope.paramEnv, def.packedDims);
    const rawExpr = ovExpr !== undefined ? ovExpr : def.value;
    const evalEnv = ovExpr !== undefined ? emptyEnv : scope.paramEnv;
    const expr = lowerConstPackedPattern(rawExpr, info, evalEnv);
    const c: Constant = storeParam(expr, evalEnv, {
      rangeWidth: info.width,
      declSigned: info.signed,
      twoState: info.twoState,
    });
    scope.params.set(def.name, { c, lsb: info.lsb, typeInfo: info });
    scope.types.set(def.name, info);
    scope.dims.set(def.name, { dims: info.dims, unpacked: 0 });
    return;
  }

  let rangeWidth: number | null = null;
  let paramLsb: number | null = 0;
  let dims: DimBounds[] | undefined;
  let rangeInfo: ResolvedTypeInfo | undefined;
  if (def.range != null) {
    // Parameters accept ascending ranges: `[0:7]` is 8 bits with `lsb = null` (F22, F154)
    const msb = constPosition(evalConstant(def.range.msb, scope.paramEnv));
    const lsb = constPosition(evalConstant(def.range.lsb, scope.paramEnv));
    rangeWidth = Math.abs(msb - lsb) + 1;
    paramLsb = lsb <= msb ? lsb : null;
    dims = [{ left: msb, right: lsb }];
    rangeInfo = {
      width: rangeWidth,
      lsb: paramLsb ?? 0,
      signed: def.enum ? def.enum.signed : !!def.signed,
      twoState: def.enum ? def.enum.twoState : false,
      dims,
    };
  } else if (def.enum != null) {
    rangeWidth = def.enum.width;
    if (rangeWidth != null) dims = [{ left: rangeWidth - 1, right: 0 }];
  }
  const declSigned = def.enum ? def.enum.signed : !!def.signed;
  const twoState = def.enum ? def.enum.twoState : false;
  const rawExpr = ovExpr !== undefined ? ovExpr : def.value;
  const evalEnv = ovExpr !== undefined ? emptyEnv : scope.paramEnv;
  const expr =
    rangeInfo && rawExpr.type === 'pattern'
      ? lowerConstPackedPattern(rawExpr, rangeInfo, evalEnv)
      : rawExpr;
  const c: Constant = storeParam(expr, evalEnv, { rangeWidth, declSigned, twoState });
  const finalDims = dims ?? [{ left: c.width - 1, right: 0 }];
  const finalInfo: ResolvedTypeInfo = rangeInfo ?? {
    width: c.width,
    lsb: paramLsb ?? 0,
    signed: c.signed,
    twoState,
    dims: finalDims,
  };
  scope.params.set(def.name, { c, lsb: paramLsb, typeInfo: finalInfo });
  scope.types.set(def.name, finalInfo);
  scope.dims.set(def.name, {
    dims: finalDims,
    unpacked: 0,
  });
}

function genvarEntry(v: number): ParamEntry {
  return {
    c: {
      bits: BigInt.asUintN(32, BigInt(v | 0)),
      width: 32,
      signed: true,
      sized: true,
    },
    lsb: 0,
  };
}

function registerChildScope(parent: LexScope, seg: string, child: LexScope): void {
  if (parent.children.has(seg)) {
    throw new Error('duplicate scope name: ' + flatName(parent.path, seg));
  }
  parent.children.set(seg, child);
  parent.actions.push({ kind: 'child', scope: child });
}

interface OverridableSlot {
  name: string;
  isType: boolean;
}

function collectOverridableSlots(mod: Module): OverridableSlot[] {
  const slots: OverridableSlot[] = [];
  for (const p of mod.params) {
    slots.push({ name: p.name, isType: !!p.isType });
  }
  for (const item of mod.items) {
    if (item.type === 'paramdecl' && item.kind === 'parameter') {
      if (item.isType && item.typeParams) {
        for (const tp of item.typeParams) slots.push({ name: tp.name, isType: true });
      } else {
        for (const p of item.params) slots.push({ name: p.name, isType: false });
      }
    }
  }
  return slots;
}

function resolveBaseInfoForDecl(
  scope: LexScope,
  opts: {
    kind: NetKind | IntKind | 'enum' | null;
    tname?: string;
    dataType?: TypeSpec;
    signed?: boolean;
    range: Range | null;
    packedDims?: Range[];
    enumSpec?: EnumTypeSpec;
  },
  declNames?: string[],
): {
  width: number;
  lsb: number;
  signed: boolean;
  twoState: boolean;
  netOrRegKind: 'wire' | 'reg' | 'logic' | 'bit' | null;
  hasExplicitRange: boolean;
  dims: DimBounds[];
  typeInfo: ResolvedTypeInfo;
} {
  if (opts.dataType) {
    const resolved = resolveTypeSpecInEnv(opts.dataType, scope.paramEnv);
    if (resolved.width > 1024) throw new Error('signal widths > 1024 are not supported');
    return {
      width: resolved.width,
      lsb: resolved.lsb,
      signed: resolved.signed,
      twoState: resolved.twoState,
      netOrRegKind: resolved.twoState ? 'bit' : 'reg',
      hasExplicitRange: resolved.width > 1 || resolved.lsb !== 0,
      dims: resolved.dims,
      typeInfo: resolved,
    };
  }
  if (opts.tname) {
    const found = findTypedef(scope, opts.tname);
    const builtin = !found ? builtinTypeInfo(opts.tname) : undefined;
    if (!found && !builtin) {
      throw new Error(
        `unknown type '${opts.tname}'${declNames ? ` in the declaration of ${declNames.join(', ')}` : ''}`,
      );
    }
    const resolved = resolveTypeSpecInEnv(
      {
        t: 'ref',
        name: opts.tname,
        ...(opts.range ? { range: opts.range } : {}),
        ...(opts.packedDims ? { packedDims: opts.packedDims } : {}),
      },
      scope.paramEnv,
    );
    if (resolved.width > 1024) throw new Error('signal widths > 1024 are not supported');
    return {
      width: resolved.width,
      lsb: resolved.lsb,
      signed: resolved.signed,
      twoState: resolved.twoState,
      netOrRegKind: resolved.twoState ? 'bit' : 'reg',
      hasExplicitRange:
        resolved.width > 1 || resolved.lsb !== 0 || !!opts.range || !!opts.packedDims,
      dims: resolved.dims,
      typeInfo: resolved,
    };
  }
  if (opts.kind === 'enum' && opts.enumSpec) {
    const resolved = resolveTypeSpecInEnv(opts.enumSpec, scope.paramEnv);
    if (resolved.width > 1024) throw new Error('signal widths > 1024 are not supported');
    return {
      width: resolved.width,
      lsb: resolved.lsb,
      signed: resolved.signed,
      twoState: resolved.twoState,
      netOrRegKind: resolved.twoState ? 'bit' : 'reg',
      hasExplicitRange: !!opts.enumSpec.base?.range || !!opts.enumSpec.base?.packedDims,
      dims: resolved.dims,
      typeInfo: resolved,
    };
  }
  if (isIntKind(opts.kind)) {
    const p = intKindProps(opts.kind);
    const signed = opts.signed ?? true;
    const dims = [{ left: p.width - 1, right: 0 }];
    return {
      width: p.width,
      lsb: 0,
      signed,
      twoState: p.twoState,
      netOrRegKind: 'reg',
      hasExplicitRange: false,
      dims,
      typeInfo: {
        width: p.width,
        lsb: 0,
        signed,
        twoState: p.twoState,
        dims,
      },
    };
  }
  if (opts.packedDims && opts.packedDims.length > 1) {
    const effKind = (opts.kind ?? 'wire') as NetKind;
    const resolved = resolveKindAndRange(
      effKind,
      !!opts.signed,
      opts.range,
      scope.paramEnv,
      opts.packedDims,
    );
    if (resolved.width > 1024) throw new Error('signal widths > 1024 are not supported');
    return {
      width: resolved.width,
      lsb: resolved.lsb,
      signed: resolved.signed,
      twoState: resolved.twoState,
      netOrRegKind: opts.kind as 'wire' | 'reg' | 'logic' | 'bit' | null,
      hasExplicitRange: true,
      dims: resolved.dims,
      typeInfo: resolved,
    };
  }
  const vec = vectorInScope(scope, opts.range);
  const twoState = opts.kind === 'bit';
  const signed = !!opts.signed;
  const dims = opts.range
    ? [{ left: vec.lsb + vec.width - 1, right: vec.lsb }]
    : [{ left: 0, right: 0 }];
  return {
    width: vec.width,
    lsb: vec.lsb,
    signed,
    twoState,
    netOrRegKind: opts.kind as 'wire' | 'reg' | 'logic' | 'bit' | null,
    hasExplicitRange: !!opts.range,
    dims,
    typeInfo: {
      width: vec.width,
      lsb: vec.lsb,
      signed,
      twoState,
      dims,
    },
  };
}

function instantiatePass1(
  mod: Module,
  path: string,
  valueOverrides: Map<string, Expr>,
  typeOverrides: Map<string, TypeSpec>,
  modules: Map<string, Module>,
  out: Design,
  stack: Set<string>,
  procBlockScopes: ProcBlockScopes,
  packages: Map<string, LexScope>,
  modUnitScopes: Map<Module, LexScope | null>,
  instLoc?: Loc,
  ifaceBinds?: Map<string, LexScope>,
): { scope: LexScope; ports: PortInfo[] } {
  if (stack.has(mod.name)) {
    throw errWithLoc('recursive instantiation of module ' + mod.name, instLoc);
  }
  const nextStack = new Set(stack).add(mod.name);
  const modScope = createScope('module', path, modUnitScopes.get(mod) ?? null, mod.name, packages);
  // An interface port is another name for the interface instance connected
  // to it: `b.data` in this module is then an ordinary hierarchical
  // reference into that instance. Bound first, so instances inside this
  // module can pass the port on.
  for (const p of mod.ports) {
    if (p.type !== 'iface') continue;
    const target = ifaceBinds?.get(p.name);
    if (!target) {
      throw errWithLoc(
        `interface port '${p.name}' of module ${mod.name} is not connected to an instance of interface ${p.iface}`,
        instLoc,
      );
    }
    modScope.children.set(p.name, target);
  }
  // before the header's parameters, which may call a function of the body
  registerConstFns(modScope, mod.items);

  for (const imp of mod.imports ?? []) {
    applyImportDecl(modScope, imp);
  }

  // Evaluate header parameters, top-level module parameters/localparams, type
  // parameters, and top-level enum constants in exact declaration order.
  for (const p of mod.params) {
    if (p.isType) {
      const spec = typeOverrides.get(p.name) ?? p.defaultType!;
      modScope.typedefs.set(p.name, spec);
      evalEnumsFromTypeSpecInScope(modScope, spec);
    } else {
      evalEnumsFromTypeSpecInScope(modScope, p.dataType);
      evalParamDefInScope(
        modScope,
        {
          name: p.name,
          value: p.value,
          overridable: true,
          range: p.range ?? null,
          packedDims: p.packedDims,
          signed: p.signed,
          dataType: p.dataType,
        },
        valueOverrides.get(p.name),
      );
    }
  }

  for (const item of mod.items) {
    if (item.type === 'import') {
      applyImportDecl(modScope, item);
    } else if (item.type === 'paramdecl') {
      if (item.isType && item.typeParams) {
        for (const tp of item.typeParams) {
          const spec =
            item.kind === 'parameter' && typeOverrides.has(tp.name)
              ? typeOverrides.get(tp.name)!
              : tp.spec;
          modScope.typedefs.set(tp.name, spec);
          evalEnumsFromTypeSpecInScope(modScope, spec);
        }
      } else {
        evalEnumsFromTypeSpecInScope(modScope, item.dataType);
        for (const p of item.params) {
          evalParamDefInScope(
            modScope,
            {
              name: p.name,
              value: p.value,
              overridable: item.kind === 'parameter',
              range: item.range,
              packedDims: item.packedDims,
              signed: item.signed,
              dataType: item.dataType,
            },
            item.kind === 'parameter' ? valueOverrides.get(p.name) : undefined,
          );
        }
      }
    } else if (item.type === 'typedef') {
      modScope.typedefs.set(item.name, item.base);
      evalEnumsFromTypeSpecInScope(modScope, item.base);
    } else if (item.type === 'decl') {
      if (item.kind === 'enum' && item.enum) {
        evalEnumsFromTypeSpecInScope(modScope, item.enum);
      } else if (item.dataType) {
        evalEnumsFromTypeSpecInScope(modScope, item.dataType);
      }
    }
  }

  // Declare module ports in declaration order.
  let prevAnsi: (typeof mod.ports)[number] | null = null;
  for (const p of mod.ports) {
    if (p.type === 'iface') {
      prevAnsi = null;
      continue;
    }
    const eff = p.type === 'ansi' ? p : prevAnsi;
    if (p.type === 'ansi') {
      prevAnsi = p;
      evalEnumsFromTypeSpecInScope(modScope, p.dataType);
    }
    if (eff && eff.type === 'ansi') {
      const info = resolveBaseInfoForDecl(modScope, {
        kind: eff.kind,
        tname: eff.tname,
        dataType: eff.dataType,
        signed: eff.signed,
        range: eff.range,
        packedDims: eff.packedDims,
      });
      declareInScope(
        modScope,
        out,
        p.name,
        eff.dir,
        info.netOrRegKind,
        info.hasExplicitRange,
        { width: info.width, lsb: info.lsb },
        info.signed,
        info.twoState,
        info.dims,
        info.typeInfo,
      );
    } else {
      declareInScope(modScope, out, p.name, null, null, false, SCALAR);
    }
    if (p.type === 'ansi' && p.init) {
      modScope.actions.push({
        kind: 'declInit',
        name: p.name,
        isWire: p.kind === 'wire',
        expr: p.init,
      });
    }
  }

  // Walk module items (top-level paramdecls/typedefs/enums were already evaluated above).
  elaborateItemsPass1(
    mod.items,
    modScope,
    modules,
    out,
    nextStack,
    procBlockScopes,
    true,
    packages,
    modUnitScopes,
  );

  if (mod.modports) {
    const table = new Map<string, Map<string, string>>();
    for (const mp of mod.modports) {
      const dirs = new Map<string, string>();
      for (const m of mp.ports) {
        const ent = modScope.names.get(m.name);
        const routine = ent?.kind === 'fn' || ent?.kind === 'task';
        if (!ent || routine !== (m.dir === 'import')) {
          throw errWithLoc(
            `modport '${mp.name}' of interface ${mod.name}: '${m.name}' is not a ${m.dir === 'import' ? 'task or function' : 'signal'} of the interface`,
            mp.loc,
          );
        }
        dirs.set(m.name, m.dir);
      }
      table.set(mp.name, dirs);
    }
    modScope.modports = table;
  }

  const ports: PortInfo[] = mod.ports
    .filter((p) => p.type !== 'iface')
    .map((p) => {
      const name = p.name;
      const flat = modScope.names.get(name)?.flat ?? flatName(path, name);
      const sig = out.signals.get(flat);
      const dir = sig?.dir;
      if (!dir) throw new Error(`port ${name} of ${mod.name} has no direction`);
      const hasDefault = !!(p.type === 'ansi' && p.init);
      const typeInfo = modScope.types.get(name);
      return {
        name,
        dir,
        flat,
        ...(hasDefault ? { hasDefault: true } : {}),
        ...(typeInfo ? { typeInfo } : {}),
      };
    });

  return { scope: modScope, ports };
}

function elaborateDeclPass1(item: Decl, scope: LexScope, out: Design): void {
  const info = resolveBaseInfoForDecl(
    scope,
    {
      kind: item.kind,
      tname: item.tname,
      dataType: item.dataType,
      signed: item.signed,
      range: item.range,
      packedDims: item.packedDims,
      enumSpec: item.enum,
    },
    item.names,
  );
  const w = info.width;

  item.names.forEach((n, i) => {
    const mdim = item.mdims?.[i] ?? null;
    const dim = item.dims?.[i] ?? null;
    if (mdim && mdim.length > 1) {
      if (mdim.length > 2)
        throw new Error('arrays with more than 2 dimensions are not supported: ' + n);
      if (w > 32)
        throw new Error(
          `memory '${n}' has ${w}-bit words (> 32 bits; split into <= 32-bit memories)`,
        );
      const a0 = constAt(scope, mdim[0].msb),
        b0 = constAt(scope, mdim[0].lsb);
      const a1 = constAt(scope, mdim[1].msb),
        b1 = constAt(scope, mdim[1].lsb);
      const base0 = Math.min(a0, b0),
        size0 = Math.abs(a0 - b0) + 1;
      const base1 = Math.min(a1, b1),
        size1 = Math.abs(a1 - b1) + 1;
      const flat = flatName(scope.path, n);
      if (out.memories.has(flat)) throw new Error('duplicate memory: ' + flat);
      out.memories.set(flat, {
        name: flat,
        width: w,
        size: size0 * size1,
        base: 0,
        signed: info.signed,
        stride: Math.ceil(w / 32),
        data: new Uint32Array(size0 * size1 * Math.ceil(w / 32)),
        listeners: [],
      });
      scope.names.set(n, {
        kind: 'mem2d',
        flat,
        base0,
        size0,
        base1,
        size1,
        left0: a0,
        right0: b0,
        left1: a1,
        right1: b1,
      });
      scope.types.set(n, info.typeInfo);
      scope.dims.set(n, {
        dims: [{ left: a0, right: b0 }, { left: a1, right: b1 }, ...info.dims],
        unpacked: 2,
      });
    } else if (dim) {
      const a = constAt(scope, dim.msb),
        b = constAt(scope, dim.lsb);
      const base = Math.min(a, b),
        size = Math.abs(a - b) + 1;
      const flat = flatName(scope.path, n);
      if (out.memories.has(flat)) throw new Error('duplicate memory: ' + flat);
      out.memories.set(flat, {
        name: flat,
        width: w,
        size,
        base,
        signed: info.signed,
        stride: Math.ceil(w / 32),
        data: new Uint32Array(size * Math.ceil(w / 32)),
        listeners: [],
      });
      scope.names.set(n, { kind: 'mem', flat, left: a, right: b });
      scope.types.set(n, info.typeInfo);
      scope.dims.set(n, {
        dims: [{ left: a, right: b }, ...info.dims],
        unpacked: 1,
      });
    } else {
      declareInScope(
        scope,
        out,
        n,
        item.dir,
        info.netOrRegKind,
        info.hasExplicitRange,
        { width: w, lsb: info.lsb },
        info.signed,
        info.twoState,
        info.dims,
        info.typeInfo,
      );
    }
  });

  for (const di of item.inits ?? []) {
    if (di.init) {
      const isWire =
        item.kind === 'wire' ||
        (item.kind === null && !item.tname && !item.dataType && item.dir !== 'output');
      scope.actions.push({ kind: 'declInit', name: di.name, isWire, expr: di.init });
    }
  }
}

function elaborateBlockLocalItemPass1(item: BlockDeclItem, scope: LexScope, out: Design): void {
  switch (item.type) {
    case 'import':
      applyImportDecl(scope, item);
      break;
    case 'paramdecl':
      if (item.isType && item.typeParams) {
        for (const tp of item.typeParams) {
          scope.typedefs.set(tp.name, tp.spec);
          evalEnumsFromTypeSpecInScope(scope, tp.spec);
        }
      } else {
        evalEnumsFromTypeSpecInScope(scope, item.dataType);
        for (const p of item.params) {
          evalParamDefInScope(scope, {
            name: p.name,
            value: p.value,
            overridable: false,
            range: item.range,
            packedDims: item.packedDims,
            signed: item.signed,
            dataType: item.dataType,
          });
        }
      }
      break;
    case 'typedef':
      scope.typedefs.set(item.name, item.base);
      evalEnumsFromTypeSpecInScope(scope, item.base);
      break;
    case 'typeddecl':
      elaborateDeclPass1(
        {
          type: 'decl',
          dir: null,
          kind: null,
          tname: item.tname,
          range: item.range ?? null,
          packedDims: item.packedDims,
          names: item.names,
          inits: item.inits,
          dims: item.dims,
          mdims: item.mdims,
        },
        scope,
        out,
      );
      break;
    case 'decl':
      if (item.kind === 'enum' && item.enum) {
        evalEnumsFromTypeSpecInScope(scope, item.enum);
      } else if (item.dataType) {
        evalEnumsFromTypeSpecInScope(scope, item.dataType);
      }
      elaborateDeclPass1(item, scope, out);
      break;
  }
}

type ProcBlockScopes = WeakMap<LexScope, WeakMap<Block, LexScope>>;

function setProcBlockScope(
  map: ProcBlockScopes,
  parent: LexScope,
  blk: Block,
  child: LexScope,
): void {
  let sub = map.get(parent);
  if (!sub) map.set(parent, (sub = new WeakMap()));
  sub.set(blk, child);
}

function getProcBlockScope(
  map: ProcBlockScopes,
  parent: LexScope,
  blk: Block,
): LexScope | undefined {
  return map.get(parent)?.get(blk);
}

function astExprHasCall(e: Expr | null | undefined): boolean {
  if (!e || typeof e !== 'object') return false;
  switch (e.type) {
    case 'call':
      return true;
    case 'sel':
      if (e.steps && e.steps.some((st) => st.sels.some(astSelectHasCall))) return true;
      if (e.path && e.path.some((seg) => astExprHasCall(seg.idx))) return true;
      if (e.sels && e.sels.some(astSelectHasCall)) return true;
      return astSelectHasCall(e.sel);
    case 'id':
      if (e.steps && e.steps.some((st) => st.sels.some(astSelectHasCall))) return true;
      if (e.path && e.path.some((seg) => astExprHasCall(seg.idx))) return true;
      return false;
    case 'cast':
      return astExprHasCall(e.expr);
    case 'un':
      return astExprHasCall(e.e);
    case 'bin':
      return astExprHasCall(e.l) || astExprHasCall(e.r);
    case 'cond':
      return astExprHasCall(e.c) || astExprHasCall(e.t) || astExprHasCall(e.f);
    case 'concat':
      return e.parts.some(astExprHasCall);
    case 'repl':
      return astExprHasCall(e.count) || e.parts.some(astExprHasCall);
    case 'pattern':
      return astExprHasCall(e.repeat) || e.items.some(astExprHasCall);
    case 'sys':
      return (e.args ?? []).some(astExprHasCall);
    default:
      return false;
  }
}

function astSelectHasCall(sel: Select): boolean {
  if (sel.type === 'bit') return astExprHasCall(sel.idx);
  if (sel.type === 'part') return astExprHasCall(sel.msb) || astExprHasCall(sel.lsb);
  return astExprHasCall(sel.base);
}

function astLValueHasCall(lv: LValue): boolean {
  if (lv.parts) return lv.parts.some(astLValueHasCall);
  if (lv.steps && lv.steps.length > 0) return lv.steps.some((st) => st.sels.some(astSelectHasCall));
  if (lv.sels) return lv.sels.some(astSelectHasCall);
  if (lv.sel) return astSelectHasCall(lv.sel);
  return false;
}

function astLValueToExpr(lv: LValue): Expr {
  if (lv.parts) {
    return { type: 'concat', parts: lv.parts.map(astLValueToExpr) };
  }
  const p = {
    ...(lv.path ? { path: lv.path } : {}),
    ...(lv.steps ? { steps: lv.steps } : {}),
  };
  if (lv.sels) return { type: 'sel', name: lv.name, ...p, sel: lv.sels[0], sels: lv.sels };
  if (lv.sel) return { type: 'sel', name: lv.name, ...p, sel: lv.sel };
  return { type: 'id', name: lv.name, ...p };
}

function scanProcStmtPass1(
  stmt: Stmt | null,
  scope: LexScope,
  out: Design,
  procBlockScopes: ProcBlockScopes,
): void {
  if (!stmt) return;
  switch (stmt.type) {
    case 'block': {
      let bodyScope = scope;
      if (stmt.label || (stmt.decls && stmt.decls.length > 0)) {
        const seg = stmt.label ?? `__blk${++scope.procBlkCount}`;
        const blkScope = createScope('gen', flatName(scope.path, seg), scope);
        if (stmt.label) {
          if (scope.children.has(seg)) {
            throw new Error('duplicate scope name: ' + flatName(scope.path, seg));
          }
          scope.children.set(seg, blkScope);
        }
        scope.actions.push({ kind: 'child', scope: blkScope });
        setProcBlockScope(procBlockScopes, scope, stmt, blkScope);
        for (const d of stmt.decls ?? []) {
          elaborateBlockLocalItemPass1(d, blkScope, out);
        }
        bodyScope = blkScope;
      }
      for (const st of stmt.stmts) {
        scanProcStmtPass1(st, bodyScope, out, procBlockScopes);
      }
      break;
    }
    case 'if':
      scanProcStmtPass1(stmt.then, scope, out, procBlockScopes);
      scanProcStmtPass1(stmt.else, scope, out, procBlockScopes);
      break;
    case 'case':
      for (const it of stmt.items) scanProcStmtPass1(it.body, scope, out, procBlockScopes);
      break;
    case 'for':
    case 'while':
    case 'dowhile':
    case 'repeat':
    case 'forever':
      scanProcStmtPass1(stmt.body, scope, out, procBlockScopes);
      break;
    case 'delay':
    case 'event':
    case 'wait':
      scanProcStmtPass1(stmt.stmt, scope, out, procBlockScopes);
      break;
    default:
      break;
  }
}

function resolveTypeOverrideInCaller(c: Conn, callerScope: LexScope, instLoc?: Loc): TypeSpec {
  if (c.typeArg) {
    return substConstTypeSpec(c.typeArg, callerScope.paramEnv);
  }
  if (c.expr && c.expr.type === 'id' && !c.expr.path && !c.expr.name.includes('.')) {
    return substConstTypeSpec({ t: 'ref', name: c.expr.name }, callerScope.paramEnv);
  }
  throw errWithLoc(`type parameter override requires a type specification`, instLoc);
}

function resolveSubroutinePortType(
  scope: LexScope,
  opts: {
    dataType?: TypeSpec;
    range: Range | null;
    packedDims?: Range[];
    signed?: boolean;
  },
): ResolvedTypeInfo {
  if (opts.dataType) {
    return resolveTypeSpecInEnv(opts.dataType, scope.paramEnv);
  }
  if (opts.packedDims && opts.packedDims.length > 1) {
    return resolveKindAndRange('reg', !!opts.signed, opts.range, scope.paramEnv, opts.packedDims);
  }
  const vec = vectorInScope(scope, opts.range);
  return {
    width: vec.width,
    lsb: vec.lsb,
    signed: !!opts.signed,
    twoState: false,
    dims: opts.range
      ? [{ left: vec.lsb + vec.width - 1, right: vec.lsb }]
      : [{ left: 0, right: 0 }],
  };
}

function registerConstFns(scope: LexScope, items: readonly GenItem[]): void {
  for (const item of items) {
    if (item.type === 'function') scope.constFns.set(item.name, item);
  }
}

function elaborateItemsPass1(
  items: GenItem[],
  scope: LexScope,
  modules: Map<string, Module>,
  out: Design,
  stack: Set<string>,
  procBlockScopes: ProcBlockScopes,
  skipModuleTopParams: boolean,
  packages: Map<string, LexScope>,
  modUnitScopes: Map<Module, LexScope | null>,
): void {
  const enterGenBlock = (body: GenBody, seg: string): void => {
    const childScope = createScope('gen', flatName(scope.path, seg), scope);
    registerChildScope(scope, seg, childScope);
    elaborateItemsPass1(
      body.items,
      childScope,
      modules,
      out,
      stack,
      procBlockScopes,
      false,
      packages,
      modUnitScopes,
    );
  };

  const elaborateGenIf = (gif: GenIf, idx: number): void => {
    // Truth at the condition's full width: 40'h100000000 and 4294967296 are true (F127)
    if (evalConstant(gif.cond, scope.paramEnv).bits !== 0n) {
      enterGenBlock(gif.then, gif.then.label ?? `genblk${idx}`);
    } else if (gif.else) {
      if (
        !gif.else.block &&
        gif.else.label === null &&
        gif.else.items.length === 1 &&
        gif.else.items[0].type === 'genif'
      ) {
        elaborateGenIf(gif.else.items[0], idx);
      } else {
        enterGenBlock(gif.else, gif.else.label ?? `genblk${idx}`);
      }
    }
  };

  // a function may be called in a constant before the line that declares it
  registerConstFns(scope, items);

  for (const item of items) {
    switch (item.type) {
      case 'import':
        if (!skipModuleTopParams) applyImportDecl(scope, item);
        break;

      case 'genvar':
        for (const n of item.names) scope.genvars.add(n);
        break;

      case 'generate':
        elaborateItemsPass1(
          item.items,
          scope,
          modules,
          out,
          stack,
          procBlockScopes,
          false,
          packages,
          modUnitScopes,
        );
        break;

      case 'genif': {
        const idx = ++scope.genblkCount;
        elaborateGenIf(item, idx);
        break;
      }

      case 'genfor': {
        const idx = ++scope.genblkCount;
        const gname = item.init.lv.name;
        if (!item.genvar && !hasGenvar(scope, gname)) {
          throw new Error(`undeclared genvar: ${gname}`);
        }
        const baseLabel = item.body.label ?? `genblk${idx}`;
        let v = constPosition(evalConstant(item.init.expr, scope.paramEnv)) | 0;
        let done = false;
        for (let iter = 0; iter <= 1024; iter++) {
          const iterEnv = overlayEnv(scope.paramEnv, gname, genvarEntry(v));
          if (evalConstant(item.cond, iterEnv).bits === 0n) {
            done = true;
            break;
          }
          if (iter === 1024) break;
          const seg = `${baseLabel}[${v}]`;
          const iterScope = createScope('gen', flatName(scope.path, seg), scope);
          iterScope.params.set(gname, genvarEntry(v));
          registerChildScope(scope, seg, iterScope);
          elaborateItemsPass1(
            item.body.items,
            iterScope,
            modules,
            out,
            stack,
            procBlockScopes,
            false,
            packages,
            modUnitScopes,
          );
          v = constPosition(evalConstant(item.step.expr, iterEnv)) | 0;
        }
        if (!done) throw new Error('generate for exceeds 1024 iterations');
        break;
      }

      case 'paramdecl': {
        if (!skipModuleTopParams) {
          if (item.isType && item.typeParams) {
            for (const tp of item.typeParams) {
              scope.typedefs.set(tp.name, tp.spec);
              evalEnumsFromTypeSpecInScope(scope, tp.spec);
            }
          } else {
            evalEnumsFromTypeSpecInScope(scope, item.dataType);
            for (const p of item.params) {
              evalParamDefInScope(scope, {
                name: p.name,
                value: p.value,
                overridable: false,
                range: item.range,
                packedDims: item.packedDims,
                signed: item.signed,
                dataType: item.dataType,
              });
            }
          }
        }
        break;
      }

      case 'typedef': {
        if (!skipModuleTopParams) {
          scope.typedefs.set(item.name, item.base);
          evalEnumsFromTypeSpecInScope(scope, item.base);
        }
        break;
      }

      case 'typeddecl': {
        elaborateDeclPass1(
          {
            type: 'decl',
            dir: null,
            kind: null,
            tname: item.tname,
            range: item.range ?? null,
            packedDims: item.packedDims,
            names: item.names,
            inits: item.inits,
            dims: item.dims,
            mdims: item.mdims,
          },
          scope,
          out,
        );
        break;
      }

      case 'decl': {
        if (!skipModuleTopParams) {
          if (item.kind === 'enum' && item.enum) {
            evalEnumsFromTypeSpecInScope(scope, item.enum);
          } else if (item.dataType) {
            evalEnumsFromTypeSpecInScope(scope, item.dataType);
          }
        }
        elaborateDeclPass1(item, scope, out);
        break;
      }

      case 'function': {
        const flat = flatName(scope.path, item.name);
        scope.names.set(item.name, { kind: 'fn', flat });
        evalEnumsFromTypeSpecInScope(scope, item.retType);
        for (const inp of item.inputs) evalEnumsFromTypeSpecInScope(scope, inp.dataType);
        const retInfo: ResolvedTypeInfo = item.isVoid
          ? { width: 1, lsb: 0, signed: false, twoState: true, dims: [] }
          : resolveSubroutinePortType(scope, {
              dataType: item.retType,
              range: item.range,
              packedDims: item.packedDims,
              signed: item.signed,
            });
        if (retInfo.width > 1024) throw new Error('signal widths > 1024 are not supported');
        const result = {
          width: retInfo.width,
          lsb: retInfo.lsb,
          ...(retInfo.signed ? { signed: true } : {}),
          ...(retInfo.twoState ? { twoState: true } : {}),
          typeInfo: retInfo,
        };
        const inputEntries = item.inputs.map((inp) => {
          const inpInfo = resolveSubroutinePortType(scope, {
            dataType: inp.dataType,
            range: inp.range,
            packedDims: inp.packedDims,
            signed: inp.signed,
          });
          if (inpInfo.width > 1024) throw new Error('signal widths > 1024 are not supported');
          return {
            name: inp.name,
            width: inpInfo.width,
            lsb: inpInfo.lsb,
            ...(inpInfo.signed ? { signed: true } : {}),
            ...(inpInfo.twoState ? { twoState: true } : {}),
            typeInfo: inpInfo,
            ...(inp.defaultExpr ? { rawDefault: inp.defaultExpr } : {}),
          };
        });
        const locals: Locals = new Map(
          inputEntries.map((e) => [
            e.name,
            {
              width: e.width,
              lsb: e.lsb,
              ...(e.signed ? { signed: true } : {}),
              ...(e.twoState ? { twoState: true } : {}),
              typeInfo: e.typeInfo,
            },
          ]),
        );
        const fn: RtFunction = {
          name: item.name,
          ...(item.automatic ? { automatic: true } : {}),
          ...(item.isVoid ? { isVoid: true } : {}),
          width: result.width,
          ...(result.signed ? { signed: true } : {}),
          ...(result.twoState ? { twoState: true } : {}),
          ...(!item.isVoid ? { retTypeInfo: retInfo } : {}),
          inputs: inputEntries.map((e) => ({
            name: e.name,
            width: e.width,
            ...(e.signed ? { signed: true } : {}),
            ...(e.twoState ? { twoState: true } : {}),
            typeInfo: e.typeInfo,
            ...(e.rawDefault ? { rawDefault: e.rawDefault } : {}),
          })),
          body: { type: 'block', stmts: [] },
        };
        if (!item.isVoid) locals.set(item.name, result);
        out.functions.set(flat, fn);
        scope.actions.push({ kind: 'fnBody', fn, body: item.body, locals });
        break;
      }

      case 'task': {
        if (item.automatic && !item.fromFunction) {
          throw new Error('automatic task is not supported: ' + item.name);
        }
        const flat = flatName(scope.path, item.name);
        scope.names.set(item.name, { kind: 'task', flat });
        const taskScope = createScope('gen', flat, scope);
        if (!scope.children.has(item.name)) {
          scope.children.set(item.name, taskScope);
        }
        const ports: RtTask['ports'] = [];
        for (const p of item.ports) {
          if (p.defaultExpr && p.dir !== 'input') {
            throw new Error(
              `default argument value is only supported on input task ports: ${p.name}`,
            );
          }
          evalEnumsFromTypeSpecInScope(taskScope, p.dataType);
          const pInfo = resolveSubroutinePortType(taskScope, {
            dataType: p.dataType,
            range: p.range,
            packedDims: p.packedDims,
            signed: p.signed,
          });
          if (pInfo.width > 1024) throw new Error('signal widths > 1024 are not supported');
          declareInScope(
            taskScope,
            out,
            p.name,
            null,
            'reg',
            !!p.range || !!p.packedDims || pInfo.width > 1 || pInfo.lsb !== 0,
            { width: pInfo.width, lsb: pInfo.lsb },
            pInfo.signed,
            pInfo.twoState,
            pInfo.dims,
            pInfo,
          );
          ports.push({
            name: p.name,
            dir: p.dir,
            flat: flatName(flat, p.name),
            width: pInfo.width,
            ...(pInfo.signed ? { signed: true } : {}),
            typeInfo: pInfo,
            ...(p.defaultExpr ? { rawDefault: p.defaultExpr } : {}),
          });
        }
        for (const d of item.decls) {
          elaborateBlockLocalItemPass1(d, taskScope, out);
        }
        scanProcStmtPass1(item.body, taskScope, out, procBlockScopes);
        const task: RtTask = {
          name: item.name,
          ports,
          body: { type: 'block', stmts: [] },
          ...(item.fromFunction ? { fromFunction: true } : {}),
          ...(item.automatic ? { automatic: true } : {}),
          ...(item.result ? { result: item.result } : {}),
        };
        out.tasks!.set(flat, task);
        scope.actions.push({ kind: 'taskDefaults', task });
        taskScope.actions.push({ kind: 'taskBody', task, body: item.body });
        scope.actions.push({ kind: 'child', scope: taskScope });
        break;
      }

      case 'gate':
        scope.actions.push({ kind: 'gate', item });
        break;

      case 'assign':
        scope.actions.push({ kind: 'assign', lv: item.lv, expr: item.expr });
        break;

      case 'always':
        scanProcStmtPass1(item.body, scope, out, procBlockScopes);
        scope.actions.push({ kind: 'always', item });
        break;

      case 'initial':
        scanProcStmtPass1(item.body, scope, out, procBlockScopes);
        scope.actions.push({ kind: 'initial', item });
        break;

      case 'inst': {
        const childMod = modules.get(item.mod);
        if (!childMod) throw errWithLoc('unknown module: ' + item.mod, item.loc);
        const childPath = flatName(scope.path, item.inst);
        const slots = collectOverridableSlots(childMod);
        const childValOverrides = new Map<string, Expr>();
        const childTypeOverrides = new Map<string, TypeSpec>();
        item.params.forEach((c: Conn, i: number) => {
          const slot = c.name ? slots.find((s) => s.name === c.name) : slots[i];
          if (!slot) {
            throw errWithLoc(
              `invalid parameter override ${c.name ? '.' + c.name : '#' + i} on module ${childMod.name}`,
              item.loc,
            );
          }
          if (slot.isType) {
            if (!c.typeArg && !c.expr) return;
            childTypeOverrides.set(slot.name, resolveTypeOverrideInCaller(c, scope, item.loc));
          } else {
            if (c.typeArg) {
              throw errWithLoc(
                `invalid parameter override ${c.name ? '.' + c.name : '#' + i} on module ${childMod.name}`,
                item.loc,
              );
            }
            if (!c.expr) return;
            childValOverrides.set(slot.name, substConstExpr(c.expr, scope.paramEnv));
          }
        });
        // interface ports: find the instance each is connected to, and take
        // those connections out of the list the signal ports are matched to
        const ifaceBinds = new Map<string, LexScope>();
        let conns: Conn[] = item.conns;
        if (childMod.ports.some((p) => p.type === 'iface')) {
          const named = conns.some((c) => c.name !== null || c.wildcard);
          const used = new Set<Conn>();
          childMod.ports.forEach((p, i) => {
            if (p.type !== 'iface') return;
            const conn = named
              ? (conns.find((c) => c.name === p.name) ?? conns.find((c) => c.wildcard))
              : conns[i];
            const given = conn?.wildcard || conn?.implicit ? p.name : null;
            const e = conn?.expr;
            // `b`, or `b.m` to choose the modport where the instance is connected
            const esteps = e && e.type === 'id' ? e.steps : undefined;
            const viaConn =
              esteps?.length === 2 && esteps.every((st) => st.sels.length === 0)
                ? esteps[1].name
                : undefined;
            const actual =
              given ??
              (viaConn !== undefined
                ? esteps![0].name
                : e && e.type === 'id' && !e.path?.length && !e.steps
                  ? e.name
                  : null);
            const what = `interface port '${p.name}' of ${childMod.name} '${item.inst}'`;
            if (!conn || actual === null) {
              throw errWithLoc(
                `${what} must be connected to an instance of interface ${p.iface}, by name`,
                item.loc,
              );
            }
            let target: LexScope | undefined;
            for (let s: LexScope | null = scope; s !== null && !target; s = s.lexicalParent) {
              target = s.children.get(actual);
            }
            if (!target) {
              throw errWithLoc(
                `${what}: no interface instance '${actual}' is declared before this instance`,
                item.loc,
              );
            }
            const targetMod = target.modName ? modules.get(target.modName) : undefined;
            if (!targetMod?.isInterface || targetMod.name !== p.iface) {
              throw errWithLoc(
                `${what}: '${actual}' is ${targetMod?.isInterface ? 'an instance of interface ' + targetMod.name : 'not an interface instance'}, not of interface ${p.iface}`,
                item.loc,
              );
            }
            // the modport: named by the port, by the connection, or already
            // chosen further up when `actual` is itself a port of this module
            const wanted = [p.modport, viaConn, target.view?.name].filter(
              (n): n is string => n !== undefined,
            );
            if (wanted.some((n) => n !== wanted[0])) {
              throw errWithLoc(
                `${what}: '${actual}' is connected through modport '${viaConn ?? target.view!.name}', the port ${p.modport ? "takes modport '" + p.modport + "'" : "is seen through modport '" + target.view!.name + "'"}`,
                item.loc,
              );
            }
            if (wanted.length > 0 && !target.view) {
              const dirs = target.modports?.get(wanted[0]);
              if (!dirs) {
                throw errWithLoc(
                  `${what}: interface ${p.iface} has no modport '${wanted[0]}'`,
                  item.loc,
                );
              }
              target = { ...target, view: { name: wanted[0], iface: p.iface, dirs } };
            }
            ifaceBinds.set(p.name, target);
            if (!conn.wildcard) used.add(conn);
          });
          conns = conns.filter((c) => !used.has(c));
        }
        const { scope: childScope, ports } = instantiatePass1(
          childMod,
          childPath,
          childValOverrides,
          childTypeOverrides,
          modules,
          out,
          stack,
          procBlockScopes,
          packages,
          modUnitScopes,
          item.loc,
          ifaceBinds,
        );
        if (scope.children.has(item.inst)) {
          throw errWithLoc('duplicate scope name: ' + childPath, item.loc);
        }
        scope.children.set(item.inst, childScope);
        scope.actions.push({ kind: 'conn', conns, ports, instName: item.inst });
        scope.actions.push({ kind: 'child', scope: childScope });
        break;
      }
    }
  }
}

type ResolvedRef =
  | { kind: 'local'; flat: string; lsb: number; typeInfo?: ResolvedTypeInfo }
  | { kind: 'param'; entry: ParamEntry; flatHint: string }
  | { kind: 'sig'; flat: string; lsb: number; dims?: ResolvedDimsInfo; typeInfo?: ResolvedTypeInfo }
  | {
      kind: 'mem';
      flat: string;
      left: number;
      right: number;
      dims?: ResolvedDimsInfo;
      typeInfo?: ResolvedTypeInfo;
    }
  | { kind: 'fn'; flat: string }
  | { kind: 'task'; flat: string }
  | {
      kind: 'mem2d';
      flat: string;
      base0: number;
      size0: number;
      base1: number;
      size1: number;
      left0: number;
      right0: number;
      left1: number;
      right1: number;
      dims?: ResolvedDimsInfo;
      typeInfo?: ResolvedTypeInfo;
    };

type ProjOp = { kind: 'member'; field: string } | { kind: 'sel'; sel: Select };

interface RefLike {
  name: string;
  path?: HierSeg[];
  steps?: HierStep[];
  sel?: Select | null;
  sels?: Select[] | null;
}

function toChainSteps(ref: RefLike): HierStep[] {
  if (ref.steps && ref.steps.length > 0) return ref.steps;
  const leafSels = ref.sels ? [...ref.sels] : ref.sel ? [ref.sel] : [];
  if (ref.path && ref.path.length >= 2) {
    return ref.path.map((seg, i) => ({
      name: seg.name,
      sels:
        i === ref.path!.length - 1
          ? leafSels
          : seg.idx !== null
            ? [{ type: 'bit' as const, idx: seg.idx }]
            : [],
    }));
  }
  if (ref.name.includes('.')) {
    const parts = ref.name.split('.');
    return parts.map((p, i) => ({
      name: p,
      sels: i === parts.length - 1 ? leafSels : [],
    }));
  }
  return [{ name: ref.name, sels: leafSels }];
}

function stepsToOps(firstSels: Select[], restSteps: HierStep[]): ProjOp[] {
  const ops: ProjOp[] = firstSels.map((sel) => ({ kind: 'sel', sel }));
  for (const st of restSteps) {
    ops.push({ kind: 'member', field: st.name });
    for (const sel of st.sels) ops.push({ kind: 'sel', sel });
  }
  return ops;
}

function scopeEntryToRef(owner: LexScope, leaf: string): ResolvedRef | null {
  const p = owner.params.get(leaf);
  if (p) return { kind: 'param', entry: p, flatHint: flatName(owner.path, leaf) };
  const ent = owner.names.get(leaf);
  if (!ent) return null;
  const dims = owner.dims.get(leaf);
  const typeInfo = owner.types.get(leaf);
  if (ent.kind === 'sig') return { ...ent, lsb: owner.lsb.get(leaf) ?? 0, dims, typeInfo };
  if (ent.kind === 'mem' || ent.kind === 'mem2d') return { ...ent, dims, typeInfo };
  return ent;
}

function stepToScopeKey(
  evalScope: LexScope,
  step: HierStep,
  rawLabel: string,
): { key: string; formatted: string } {
  if (step.sels.length === 0) return { key: step.name, formatted: step.name };
  if (step.sels.length === 1 && step.sels[0].type === 'bit') {
    let idx: number;
    try {
      idx = constPosition(evalConstant(step.sels[0].idx, evalScope.paramEnv));
    } catch {
      throw new Error('non-constant hierarchical scope index in ' + rawLabel);
    }
    const seg = `${step.name}[${idx}]`;
    return { key: seg, formatted: seg };
  }
  throw new Error('unknown hierarchical reference: ' + rawLabel);
}

function formatHierLabel(evalScope: LexScope, steps: HierStep[], rawLabel: string): string {
  const parts: string[] = [];
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (i < steps.length - 1 && st.sels.length === 1 && st.sels[0].type === 'bit') {
      const { formatted } = stepToScopeKey(evalScope, st, rawLabel);
      parts.push(formatted);
    } else {
      parts.push(st.name);
    }
  }
  return parts.join('.');
}

function resolveHierarchicalChain(
  curScope: LexScope,
  rootScope: LexScope,
  steps: HierStep[],
  rawLabel: string,
): { base: ResolvedRef; ops: ProjOp[]; modport?: ModportHit } {
  const firstStep = steps[0];
  const { key: key0 } = stepToScopeKey(curScope, firstStep, rawLabel);
  let target: LexScope | undefined;

  for (let s: LexScope | null = curScope; s !== null; s = s.lexicalParent) {
    const found = s.children.get(key0);
    if (found) {
      target = found;
      break;
    }
  }

  if (!target && firstStep.sels.length === 0) {
    const encMod = enclosingModuleScope(curScope);
    if (encMod.modName === firstStep.name) target = encMod;
    else if (rootScope.modName === firstStep.name) target = rootScope;
  }

  if (!target) {
    throw new Error(
      'unknown hierarchical reference: ' + formatHierLabel(curScope, steps, rawLabel),
    );
  }

  let cur: LexScope = target;
  for (let i = 1; i < steps.length; i++) {
    const step = steps[i];
    if (i < steps.length - 1) {
      // Check if `step` names a child scope inside `cur` before checking member fields.
      if (step.sels.length === 0) {
        const nextChild = cur.children.get(step.name);
        if (nextChild) {
          modportHit(cur, step.name);
          cur = nextChild;
          continue;
        }
      } else if (step.sels.length === 1 && step.sels[0].type === 'bit') {
        if (!cur.params.has(step.name) && !cur.names.has(step.name)) {
          const { key } = stepToScopeKey(curScope, step, rawLabel);
          const nextChild = cur.children.get(key);
          if (!nextChild) {
            throw new Error(
              'unknown hierarchical reference: ' + formatHierLabel(curScope, steps, rawLabel),
            );
          }
          modportHit(cur, step.name);
          cur = nextChild;
          continue;
        }
      }
    }
    const found = scopeEntryToRef(cur, step.name);
    if (found) {
      const hit = modportHit(cur, step.name);
      return {
        base: found,
        ops: stepsToOps(step.sels, steps.slice(i + 1)),
        ...(hit ? { modport: hit } : {}),
      };
    }
    throw new Error(
      'unknown hierarchical reference: ' + formatHierLabel(curScope, steps, rawLabel),
    );
  }

  throw new Error('unknown hierarchical reference: ' + formatHierLabel(curScope, steps, rawLabel));
}

function splitHierRef(
  scope: LexScope,
  ref: { name: string; path?: HierSeg[] },
): { prefix: string[]; leaf: string; label: string } | null {
  if (ref.path && ref.path.length >= 2) {
    const prefix: string[] = [];
    for (let i = 0; i < ref.path.length - 1; i++) {
      const seg = ref.path[i];
      if (seg.idx !== null) {
        let idx: number;
        try {
          idx = constPosition(evalConstant(seg.idx, scope.paramEnv));
        } catch {
          throw new Error('non-constant hierarchical scope index in ' + ref.name);
        }
        prefix.push(`${seg.name}[${idx}]`);
      } else {
        prefix.push(seg.name);
      }
    }
    const leaf = ref.path[ref.path.length - 1].name;
    return { prefix, leaf, label: [...prefix, leaf].join('.') };
  }
  if (ref.name.includes('.')) {
    const parts = ref.name.split('.');
    return {
      prefix: parts.slice(0, -1),
      leaf: parts[parts.length - 1],
      label: ref.name,
    };
  }
  return null;
}

function resolveHierarchical(
  curScope: LexScope,
  rootScope: LexScope,
  prefix: string[],
  leaf: string,
  label: string,
): ResolvedRef {
  const first = prefix[0];
  let target: LexScope | undefined;

  for (let s: LexScope | null = curScope; s !== null; s = s.lexicalParent) {
    const found = s.children.get(first);
    if (found) {
      target = found;
      break;
    }
  }

  if (!target) {
    const encMod = enclosingModuleScope(curScope);
    if (encMod.modName === first) target = encMod;
    else if (rootScope.modName === first) target = rootScope;
  }

  if (!target) throw new Error('unknown hierarchical reference: ' + label);

  let cur: LexScope = target;
  for (let i = 1; i < prefix.length; i++) {
    const next: LexScope | undefined = cur.children.get(prefix[i]);
    if (!next) throw new Error('unknown hierarchical reference: ' + label);
    modportHit(cur, prefix[i]);
    cur = next;
  }

  const found = scopeEntryToRef(cur, leaf);
  if (found) {
    modportHit(cur, leaf);
    return found;
  }
  throw new Error('unknown hierarchical reference: ' + label);
}

function cloneRtSel(sel: Select): Select {
  if (sel.type === 'bit') return { type: 'bit', idx: cloneRtExpr(sel.idx) as Expr };
  if (sel.type === 'part') {
    return { type: 'part', msb: cloneRtExpr(sel.msb) as Expr, lsb: cloneRtExpr(sel.lsb) as Expr };
  }
  return {
    type: sel.type,
    base: cloneRtExpr(sel.base) as Expr,
    width: cloneRtExpr(sel.width) as Expr,
  };
}

function cloneRtExpr(e: RtExpr): RtExpr {
  switch (e.type) {
    case 'num':
      return {
        ...e,
        ...(e.wideWords ? { wideWords: [...e.wideWords] } : {}),
        ...(e.wideX ? { wideX: [...e.wideX] } : {}),
        ...(e.wideZ ? { wideZ: [...e.wideZ] } : {}),
      };
    case 'id':
      return { type: 'id', name: e.name };
    case 'str':
      return { type: 'str', value: e.value };
    case 'memread':
      return scrub({ type: 'memread', name: e.name, idx: cloneRtExpr(e.idx) });
    case 'sel':
      return scrub({ type: 'sel', name: e.name, sel: cloneRtSel(e.sel) });
    case 'cast':
      return scrub({
        type: 'cast',
        target: { ...e.target },
        expr: cloneRtExpr(e.expr) as Expr,
      });
    case 'un':
      return scrub({ ...e, e: cloneRtExpr(e.e) as Expr });
    case 'bin':
      return scrub({ ...e, l: cloneRtExpr(e.l) as Expr, r: cloneRtExpr(e.r) as Expr });
    case 'cond':
      return scrub({
        ...e,
        c: cloneRtExpr(e.c) as Expr,
        t: cloneRtExpr(e.t) as Expr,
        f: cloneRtExpr(e.f) as Expr,
      });
    case 'concat':
      return scrub({ ...e, parts: e.parts.map((p) => cloneRtExpr(p) as Expr) });
    case 'repl':
      return scrub({
        ...e,
        count: cloneRtExpr(e.count) as Expr,
        parts: e.parts.map((p) => cloneRtExpr(p) as Expr),
      });
    case 'pattern':
      return scrub({
        type: 'pattern',
        ...(e.repeat ? { repeat: cloneRtExpr(e.repeat) as Expr } : {}),
        ...(e.keys ? { keys: e.keys } : {}),
        items: e.items.map((it) => cloneRtExpr(it) as Expr),
      });
    case 'call':
      return scrub({
        type: 'call',
        name: e.name,
        args: e.args.map((a) => cloneRtExpr(a) as Expr),
      });
    case 'sys':
      return scrub({
        ...e,
        ...(e.args ? { args: e.args.map((a) => cloneRtExpr(a) as Expr) } : {}),
      });
  }
}

function isPlain1DType(info: ResolvedTypeInfo | undefined): boolean {
  return !info || (!info.aggregate && !info.elem);
}

function elaboratePass2(
  scope: LexScope,
  rootScope: LexScope,
  out: Design,
  procBlockScopes: ProcBlockScopes,
  defaultsOnly = false,
): void {
  let synthSeq = 0;
  const paramConstWireCache = new Map<string, string>();

  const implicitDeclare = (curScope: LexScope, name: string): string => {
    declareInScope(curScope, out, name, null, 'wire', false, SCALAR);
    return curScope.names.get(name)!.flat;
  };

  const tryResolveChain = (
    curScope: LexScope,
    ref: RefLike,
    locals?: Locals,
    allowImplicit = false,
  ): { base: ResolvedRef; ops: ProjOp[]; modport?: ModportHit } | null => {
    const steps = toChainSteps(ref);
    const first = steps[0];

    const q = splitQualName(first.name);
    if (q) {
      const pkg = getPackageScope(curScope, q.pkg);
      const found = scopeEntryToRef(pkg, q.sym);
      if (found) {
        return { base: found, ops: stepsToOps(first.sels, steps.slice(1)) };
      }
      if (!allowImplicit && pkg.typedefs.has(q.sym)) return null;
      throw new Error(`symbol '${q.sym}' not found in package '${q.pkg}'`);
    }

    const local = locals?.get(first.name);
    if (local) {
      return {
        base: {
          kind: 'local',
          flat: local.slot ?? first.name,
          lsb: local.lsb,
          typeInfo: local.typeInfo,
        },
        ops: stepsToOps(first.sels, steps.slice(1)),
      };
    }

    if (steps.length === 1) {
      for (let s: LexScope | null = curScope; s !== null; s = s.lexicalParent) {
        const found = scopeEntryToRef(s, first.name);
        if (found) {
          return { base: found, ops: stepsToOps(first.sels, []) };
        }
        if (s.typedefs.has(first.name)) {
          if (!allowImplicit) return null;
          throw new Error(`type '${first.name}' cannot be used as a value`);
        }
        const impPkg = findImportedPackageInScope(s, first.name);
        if (impPkg) {
          const impFound = scopeEntryToRef(impPkg, first.name);
          if (impFound) {
            return { base: impFound, ops: stepsToOps(first.sels, []) };
          }
          if (impPkg.typedefs.has(first.name)) {
            if (!allowImplicit) return null;
            throw new Error(`type '${first.name}' cannot be used as a value`);
          }
        }
      }
      if (!allowImplicit) return null;
      const flat = implicitDeclare(curScope, first.name);
      return {
        base: { kind: 'sig', flat, lsb: 0, typeInfo: SCALAR_TYPE },
        ops: stepsToOps(first.sels, []),
      };
    }

    // Multi-step chain: check whether `first.name` resolves to a lexical variable/param
    // (before any child scope of the same name) or to a hierarchical scope path.
    for (let s: LexScope | null = curScope; s !== null; s = s.lexicalParent) {
      if (first.sels.length === 0 && s.children.has(first.name)) {
        return resolveHierarchicalChain(curScope, rootScope, steps, ref.name);
      }
      const found = scopeEntryToRef(s, first.name);
      if (found) {
        return { base: found, ops: stepsToOps(first.sels, steps.slice(1)) };
      }
      const impPkg = findImportedPackageInScope(s, first.name);
      if (impPkg) {
        const impFound = scopeEntryToRef(impPkg, first.name);
        if (impFound) {
          return { base: impFound, ops: stepsToOps(first.sels, steps.slice(1)) };
        }
      }
    }

    return resolveHierarchicalChain(curScope, rootScope, steps, ref.name);
  };

  const resolveChain = (
    curScope: LexScope,
    ref: RefLike,
    locals?: Locals,
  ): { base: ResolvedRef; ops: ProjOp[]; modport?: ModportHit } => {
    return tryResolveChain(curScope, ref, locals, true)!;
  };

  const tryResolveExistingIn = (
    curScope: LexScope,
    ref: RefLike,
    locals?: Locals,
  ): ResolvedRef | null => {
    const res = tryResolveChain(curScope, ref, locals, false);
    if (!res || res.ops.length > 0) return null;
    return res.base;
  };

  const resolveFn = (
    curScope: LexScope,
    ref: { name: string; path?: HierSeg[] },
  ): { kind: 'fn'; flat: string } => {
    const q = splitQualName(ref.name);
    if (q) {
      const pkg = getPackageScope(curScope, q.pkg);
      const ent = pkg.names.get(q.sym);
      if (!ent || ent.kind !== 'fn') {
        throw new Error(`unknown function '${q.sym}' in package '${q.pkg}'`);
      }
      return ent;
    }
    const hier = splitHierRef(curScope, ref);
    if (hier) {
      const r = resolveHierarchical(curScope, rootScope, hier.prefix, hier.leaf, hier.label);
      if (r.kind !== 'fn') throw new Error('unknown function: ' + hier.label);
      return r;
    }
    for (let s: LexScope | null = curScope; s !== null; s = s.lexicalParent) {
      const ent = s.names.get(ref.name);
      if (ent) {
        if (ent.kind !== 'fn') break;
        return ent;
      }
      if (s.params.has(ref.name) || s.typedefs.has(ref.name)) break;
      const impPkg = findImportedPackageInScope(s, ref.name);
      if (impPkg) {
        const impEnt = impPkg.names.get(ref.name);
        if (impEnt && impEnt.kind === 'fn') return impEnt;
        break;
      }
    }
    throw new Error('unknown function: ' + ref.name);
  };

  const resolveRoutine = (
    curScope: LexScope,
    ref: { name: string; path?: HierSeg[] },
    voidCast?: boolean,
  ): { kind: 'fn' | 'task'; flat: string } => {
    const q = splitQualName(ref.name);
    if (q) {
      const pkg = getPackageScope(curScope, q.pkg);
      const ent = pkg.names.get(q.sym);
      if (!ent || (ent.kind !== 'fn' && ent.kind !== 'task')) {
        throw new Error(
          `unknown ${voidCast ? 'function' : 'task'} '${q.sym}' in package '${q.pkg}'`,
        );
      }
      return ent;
    }
    const hier = splitHierRef(curScope, ref);
    if (hier) {
      const r = resolveHierarchical(curScope, rootScope, hier.prefix, hier.leaf, hier.label);
      if (r.kind === 'fn' || r.kind === 'task') return r;
      throw new Error(`unknown ${voidCast ? 'function' : 'task'}: ${hier.label}`);
    }
    for (let s: LexScope | null = curScope; s !== null; s = s.lexicalParent) {
      const ent = s.names.get(ref.name);
      if (ent) {
        if (ent.kind === 'fn' || ent.kind === 'task') return ent;
        break;
      }
      if (s.params.has(ref.name) || s.typedefs.has(ref.name)) break;
      const impPkg = findImportedPackageInScope(s, ref.name);
      if (impPkg) {
        const impEnt = impPkg.names.get(ref.name);
        if (impEnt && (impEnt.kind === 'fn' || impEnt.kind === 'task')) return impEnt;
        break;
      }
    }
    throw new Error(`unknown ${voidCast ? 'function' : 'task'}: ${ref.name}`);
  };

  const exprToLValue = (e: Expr): LValue | null => {
    if (e.type === 'id') return { name: e.name, path: e.path, steps: e.steps, sel: null };
    if (e.type === 'sel') {
      return { name: e.name, path: e.path, steps: e.steps, sel: e.sel, sels: e.sels };
    }
    if (e.type === 'concat') {
      const parts: LValue[] = [];
      for (const p of e.parts) {
        const lv = exprToLValue(p);
        if (!lv) return null;
        parts.push(lv);
      }
      return { name: '', sel: null, parts };
    }
    return null;
  };

  /** The inverse of exprToLValue, for a target handed to a task as an output. */
  const lvalueToExpr = (lv: LValue): Expr => {
    if (lv.parts) return { type: 'concat', parts: lv.parts.map(lvalueToExpr) };
    const at = {
      name: lv.name,
      ...(lv.path ? { path: lv.path } : {}),
      ...(lv.steps ? { steps: lv.steps } : {}),
    };
    if (!lv.sel && !lv.sels?.length) return { type: 'id', ...at } as Expr;
    return {
      type: 'sel',
      ...at,
      sel: lv.sel,
      ...(lv.sels ? { sels: lv.sels } : {}),
    } as Expr;
  };

  /**
   * The task a call names, when that task is a function with output arguments
   * that returns a value (kept as a task: see outputFunction in the grammar).
   */
  const valueTaskOf = (
    curScope: LexScope,
    ref: { name: string; path?: HierSeg[] },
  ): RtTask | null => {
    try {
      const r = resolveRoutine(curScope, ref);
      const task = r.kind === 'task' ? out.tasks?.get(r.flat) : undefined;
      return task?.result ? task : null;
    } catch {
      return null;
    }
  };

  const widthCtxFor = (locals?: Locals) => ({
    design: out,
    LW: locals && Object.fromEntries([...locals].map(([n, l]) => [l.slot ?? n, l.width])),
    LS: locals && Object.fromEntries([...locals].map(([n, l]) => [l.slot ?? n, !!l.signed])),
  });

  /** Index `i` of a vector or array dimension whose lowest index is `off`. */
  const indexAt = (
    curScope: LexScope,
    i: Expr,
    off: number,
    locals?: Locals,
    cut = false,
  ): Expr => {
    const idx = cloneExprIn(curScope, i, locals);
    const ctx = widthCtxFor(locals);
    const width = () => exprWidth(idx, ctx);
    const signed = () => exprSigned(idx, ctx);
    if (off === 0 && cut && !isConstNode(idx) && (signed() || width() < 32)) {
      const at = rebase(idx, 1, width, signed) as Extract<Expr, { type: 'bin' }>;
      return { ...at, r: numNode((at.r as { value: number }).value - 1) };
    }
    return rebase(idx, off, width, signed);
  };

  const mem2dIndex = (
    curScope: LexScope,
    r: { base0: number; size1: number; base1: number },
    sels: Select[] | null | undefined,
    locals?: Locals,
    name?: string,
  ): Expr => {
    if (!sels || sels.length !== 2 || sels[0].type !== 'bit' || sels[1].type !== 'bit')
      throw new Error('2D array access requires two scalar indices: ' + name);
    const off0 = indexAt(curScope, sels[0].idx, r.base0, locals, true);
    const off1 = indexAt(curScope, sels[1].idx, r.base1, locals, true);
    const row: Expr = {
      type: 'bin',
      op: '*',
      l: off0,
      r: numNode(r.size1),
    };
    return { type: 'bin', op: '+', l: row, r: off1 };
  };

  function lsbOf(r: ResolvedRef): number {
    return 'lsb' in r ? r.lsb : 0;
  }

  function cloneSelIn(curScope: LexScope, sel: Select, lsb0: number, locals?: Locals): Select {
    if (sel.type === 'bit') return { type: 'bit', idx: indexAt(curScope, sel.idx, lsb0, locals) };
    if (sel.type === 'part') {
      const msb = indexAt(curScope, sel.msb, lsb0, locals);
      const lsb = indexAt(curScope, sel.lsb, lsb0, locals);
      if (isConstNode(msb) && isConstNode(lsb) && constPos(msb) < constPos(lsb))
        throw new Error('part-select bounds are reversed');
      return { type: 'part', msb, lsb };
    }
    const w = constAt(curScope, sel.width);
    if (!Number.isInteger(w) || w < 1) throw new Error('invalid part-select width: ' + w);
    const off = sel.type === 'plus' ? lsb0 : lsb0 + w - 1;
    return { type: 'plus', base: indexAt(curScope, sel.base, off, locals), width: numNode(w) };
  }

  /**
   * `$countones(v)`, `$onehot(v)`, `$onehot0(v)` and `$isunknown(v)` (IEEE
   * 1800-2017 20.9) written out in operators the evaluators and synthesis
   * already have, so that none of them needs a case of its own:
   *
   *   $countones(v)  the sum over v's bits of (((v >> i) & 1) === 1 ? 1 : 0),
   *                  an int; an x or z bit is not `=== 1`, so it is not counted
   *   $onehot(v)     $countones(v) == 1
   *   $onehot0(v)    $countones(v) <= 1
   *   $isunknown(v)  (^v) === 1'bx: a reduction is x exactly when a bit is
   */
  function lowerBitVectorFn(
    curScope: LexScope,
    e: Extract<Expr, { type: 'sys' }>,
    locals?: Locals,
  ): Expr {
    if (e.args?.length !== 1 || e.args[0].type === 'str') {
      throw new Error(`$${e.name} takes one argument, a vector`);
    }
    const v = e.args[0];
    if (e.name === 'isunknown') {
      const x1 = constToNum({ bits: 0n, xbits: 1n, width: 1, signed: false, sized: true });
      return { type: 'bin', op: '===', l: { type: 'un', op: '^', e: v }, r: x1 };
    }
    const width = evalBitsInScope(curScope, { type: 'sys', name: 'bits', args: [v] }, locals);
    if (width > 1024) {
      throw new Error(`$${e.name} of a ${width}-bit value is not supported (limit 1024 bits)`);
    }
    const int = (n: number): Expr => ({
      type: 'num',
      width: 32,
      value: n,
      signed: true,
      unsized: true,
    });
    let ones: Expr = int(0);
    for (let i = 0; i < width; i++) {
      const bit: Expr = {
        type: 'bin',
        op: '&',
        l: { type: 'bin', op: '>>', l: v, r: int(i) },
        r: int(1),
      };
      const term: Expr = {
        type: 'cond',
        c: { type: 'bin', op: '===', l: bit, r: int(1) },
        t: int(1),
        f: int(0),
      };
      ones = i === 0 ? term : { type: 'bin', op: '+', l: ones, r: term };
    }
    if (e.name === 'countones') return ones;
    return { type: 'bin', op: e.name === 'onehot' ? '==' : '<=', l: ones, r: int(1) };
  }

  function makeSigned32Num(val: number): Expr {
    return constToNum({
      bits: BigInt.asUintN(32, BigInt(val)),
      width: 32,
      signed: true,
      sized: true,
    });
  }

  interface PackedProjection {
    constOffset: number;
    dynOffsets: Expr[];
    resultType: ResolvedTypeInfo;
  }

  function projectPackedOps(
    curScope: LexScope,
    baseType: ResolvedTypeInfo,
    ops: ProjOp[],
    rawName: string,
    locals?: Locals,
  ): PackedProjection {
    let curType = baseType;
    let constOffset = 0;
    let invalidConst = false;
    const dynOffsets: Expr[] = [];

    for (let k = 0; k < ops.length; k++) {
      const op = ops[k];
      if (op.kind === 'member') {
        if (!curType.aggregate || !curType.fields) {
          throw new Error(`member select '.${op.field}' on non-struct/union in '${rawName}'`);
        }
        const f = curType.fields.find((x) => x.name === op.field);
        if (!f) {
          throw new Error(`unknown member '${op.field}' on '${rawName}'`);
        }
        constOffset += f.lsbOffset;
        curType = f.type;
        continue;
      }

      const sel = op.sel;
      if (curType.elem) {
        const d = curType.dims[0];
        const elem = curType.elem;
        const elemW = elem.width;
        const minB = Math.min(d.left, d.right);
        const maxB = Math.max(d.left, d.right);
        if (sel.type === 'bit') {
          if (d.left >= d.right) {
            const reb = indexAt(curScope, sel.idx, d.right, locals);
            if (isConstNode(reb)) {
              const eIdx = constPos(reb);
              const rawIdx = eIdx + d.right;
              if (rawIdx < minB || rawIdx > maxB) invalidConst = true;
              else constOffset += eIdx * elemW;
            } else {
              dynOffsets.push(
                elemW === 1 ? reb : { type: 'bin', op: '*', l: reb, r: numNode(elemW) },
              );
            }
          } else {
            const idxCloned = cloneExprIn(curScope, sel.idx, locals) as Expr;
            if (isConstNode(idxCloned)) {
              const rawIdx = constPos(idxCloned);
              if (rawIdx < minB || rawIdx > maxB) invalidConst = true;
              else constOffset += (d.right - rawIdx) * elemW;
            } else {
              const reb: Expr = { type: 'bin', op: '-', l: numNode(d.right), r: idxCloned };
              dynOffsets.push(
                elemW === 1 ? reb : { type: 'bin', op: '*', l: reb, r: numNode(elemW) },
              );
            }
          }
          curType = elem;
          continue;
        }

        if (k < ops.length - 1) throw new Error(`too many selects on ${rawName}`);
        if (sel.type === 'part') {
          const msb = constAt(curScope, sel.msb);
          const lsb = constAt(curScope, sel.lsb);
          let count: number;
          let loElem: number;
          if (d.left >= d.right) {
            if (msb < lsb) throw new Error('part-select bounds are reversed');
            count = msb - lsb + 1;
            loElem = lsb - d.right;
            if (lsb < minB || msb > maxB) invalidConst = true;
          } else {
            if (msb > lsb) throw new Error('part-select bounds are reversed');
            count = lsb - msb + 1;
            loElem = d.right - lsb;
            if (msb < minB || lsb > maxB) invalidConst = true;
          }
          constOffset += loElem * elemW;
          curType = {
            width: count * elemW,
            lsb: 0,
            signed: false,
            twoState: curType.twoState,
            dims: [{ left: msb, right: lsb }, ...elem.dims],
            elem,
          };
          continue;
        }

        const count = constAt(curScope, sel.width);
        if (!Number.isInteger(count) || count < 1) {
          throw new Error('invalid part-select width: ' + count);
        }
        let elemIdxExpr: Expr;
        if (d.left >= d.right) {
          const off = sel.type === 'plus' ? d.right : d.right + count - 1;
          elemIdxExpr = indexAt(curScope, sel.base, off, locals);
        } else {
          const hiOff = sel.type === 'plus' ? d.right - count + 1 : d.right;
          const baseCloned = cloneExprIn(curScope, sel.base, locals) as Expr;
          elemIdxExpr = isConstNode(baseCloned)
            ? numNode(hiOff - constPos(baseCloned))
            : { type: 'bin', op: '-', l: numNode(hiOff), r: baseCloned };
        }
        if (isConstNode(elemIdxExpr)) {
          const eIdx = constPos(elemIdxExpr);
          if (eIdx < 0 || eIdx + count > maxB - minB + 1) invalidConst = true;
          else constOffset += eIdx * elemW;
        } else {
          dynOffsets.push(
            elemW === 1 ? elemIdxExpr : { type: 'bin', op: '*', l: elemIdxExpr, r: numNode(elemW) },
          );
        }
        curType = {
          width: count * elemW,
          lsb: 0,
          signed: false,
          twoState: curType.twoState,
          dims: [{ left: count - 1, right: 0 }, ...elem.dims],
          elem,
        };
        continue;
      }

      // Leaf 1D vector or whole struct/union bit/part-select
      if (k < ops.length - 1) throw new Error(`too many selects on ${rawName}`);
      const cSel = cloneSelIn(curScope, sel, curType.lsb, locals);
      let sliceW: number;
      if (cSel.type === 'bit') {
        sliceW = 1;
        if (isConstNode(cSel.idx)) {
          const bitOff = constPos(cSel.idx);
          if (bitOff < 0 || bitOff >= curType.width) invalidConst = true;
          else constOffset += bitOff;
        } else {
          dynOffsets.push(cSel.idx);
        }
      } else if (cSel.type === 'part') {
        const msb = constPos(cSel.msb);
        const lsb = constPos(cSel.lsb);
        sliceW = msb - lsb + 1;
        if (lsb < 0 || msb >= curType.width) invalidConst = true;
        else constOffset += lsb;
      } else {
        sliceW = constPos(cSel.width);
        if (isConstNode(cSel.base)) {
          const lo = constPos(cSel.base);
          if (lo < 0 || lo + sliceW > curType.width) invalidConst = true;
          else constOffset += lo;
        } else {
          dynOffsets.push(cSel.base);
        }
      }
      curType = {
        width: sliceW,
        lsb: 0,
        signed: false,
        twoState: curType.twoState,
        dims: [{ left: sliceW - 1, right: 0 }],
      };
    }

    if (invalidConst && dynOffsets.length === 0) {
      return { constOffset: -65536, dynOffsets: [], resultType: curType };
    }
    return { constOffset, dynOffsets, resultType: curType };
  }

  function buildOffsetExpr(constOffset: number, dynOffsets: Expr[]): Expr {
    if (dynOffsets.length === 0) return numNode(constOffset);
    let acc = dynOffsets[0];
    for (let i = 1; i < dynOffsets.length; i++) {
      acc = { type: 'bin', op: '+', l: acc, r: dynOffsets[i] };
    }
    if (constOffset > 0) {
      acc = { type: 'bin', op: '+', l: acc, r: numNode(constOffset) };
    } else if (constOffset < 0) {
      acc = { type: 'bin', op: '-', l: acc, r: numNode(-constOffset) };
    }
    return acc;
  }

  function projectionToSelect(proj: PackedProjection): Select {
    const sliceW = proj.resultType.width;
    if (proj.dynOffsets.length === 0) {
      if (sliceW === 1) return { type: 'bit', idx: numNode(proj.constOffset) };
      if (proj.constOffset >= 0) {
        return {
          type: 'part',
          msb: numNode(proj.constOffset + sliceW - 1),
          lsb: numNode(proj.constOffset),
        };
      }
      return { type: 'plus', base: numNode(proj.constOffset), width: numNode(sliceW) };
    }
    const baseExpr = buildOffsetExpr(proj.constOffset, proj.dynOffsets);
    if (sliceW === 1) return { type: 'bit', idx: baseExpr };
    return { type: 'plus', base: baseExpr, width: numNode(sliceW) };
  }

  function materializeParamConstWire(entry: ParamEntry, hint: string): string {
    const key = `${hint}:${entry.c.width}:${entry.c.bits.toString(16)}:${(entry.c.xbits ?? 0n).toString(16)}`;
    let wireName = paramConstWireCache.get(key);
    if (!wireName) {
      do {
        wireName = `__owf_pconst_${synthSeq++}`;
      } while (out.signals.has(wireName));
      declareSignal(out, wireName, null, 'wire', entry.c.width, entry.c.signed, false);
      out.assigns.push({
        lv: { name: wireName, sel: null },
        expr: constToNum(entry.c),
      });
      paramConstWireCache.set(key, wireName);
    }
    return wireName;
  }

  function resolveDimsForTarget(curScope: LexScope, arg: Expr, locals?: Locals): ResolvedDimsInfo {
    if (arg.type === 'id' || arg.type === 'sel') {
      const resolved = tryResolveChain(curScope, arg, locals, false);
      if (resolved) {
        const { base, ops } = resolved;
        if (ops.length === 0) {
          if (base.kind === 'local') {
            if (base.typeInfo) return { dims: base.typeInfo.dims, unpacked: 0 };
            return { dims: [{ left: base.lsb + 31, right: base.lsb }], unpacked: 0 };
          }
          if (base.kind === 'param') {
            if (base.entry.typeInfo) return { dims: base.entry.typeInfo.dims, unpacked: 0 };
            const lsb = base.entry.lsb ?? 0;
            return { dims: [{ left: lsb + base.entry.c.width - 1, right: lsb }], unpacked: 0 };
          }
          if ((base.kind === 'sig' || base.kind === 'mem' || base.kind === 'mem2d') && base.dims) {
            return base.dims;
          }
          if (base.kind === 'sig') {
            const sig = out.signals.get(base.flat)!;
            const lsb = sig.lsb ?? 0;
            return { dims: [{ left: lsb + sig.width - 1, right: lsb }], unpacked: 0 };
          }
        } else {
          if (base.kind === 'mem' && ops[0].kind === 'sel' && ops[0].sel.type === 'bit') {
            const elemInfo = base.typeInfo;
            if (elemInfo) {
              if (ops.length === 1) return { dims: elemInfo.dims, unpacked: 0 };
              const proj = projectPackedOps(curScope, elemInfo, ops.slice(1), arg.name, locals);
              return { dims: proj.resultType.dims, unpacked: 0 };
            }
          } else if (base.kind === 'mem2d') {
            if (ops.length === 1 && ops[0].kind === 'sel' && ops[0].sel.type === 'bit') {
              return {
                dims: [{ left: base.left1, right: base.right1 }, ...(base.typeInfo?.dims ?? [])],
                unpacked: 1,
              };
            }
            if (
              ops.length >= 2 &&
              ops[0].kind === 'sel' &&
              ops[0].sel.type === 'bit' &&
              ops[1].kind === 'sel' &&
              ops[1].sel.type === 'bit' &&
              base.typeInfo
            ) {
              if (ops.length === 2) return { dims: base.typeInfo.dims, unpacked: 0 };
              const proj = projectPackedOps(
                curScope,
                base.typeInfo,
                ops.slice(2),
                arg.name,
                locals,
              );
              return { dims: proj.resultType.dims, unpacked: 0 };
            }
          } else {
            const baseType =
              base.kind === 'sig' || base.kind === 'local'
                ? base.typeInfo
                : base.kind === 'param'
                  ? base.entry.typeInfo
                  : undefined;
            if (baseType) {
              const proj = projectPackedOps(curScope, baseType, ops, arg.name, locals);
              return { dims: proj.resultType.dims, unpacked: 0 };
            }
          }
        }
      }
      if (arg.type === 'id' && !arg.path && !arg.steps && !arg.name.includes('.')) {
        const tInfo = curScope.paramEnv.resolveType?.(arg.name) ?? builtinTypeInfo(arg.name);
        if (tInfo) return { dims: tInfo.dims, unpacked: 0 };
      }
    }
    const cloned = cloneExprIn(curScope, arg, locals);
    const w = exprWidth(cloned, widthCtxFor(locals));
    return { dims: [{ left: w - 1, right: 0 }], unpacked: 0 };
  }

  function evalBitsInScope(
    curScope: LexScope,
    e: Extract<Expr, { type: 'sys' }>,
    locals?: Locals,
  ): number {
    if (e.typeArg) {
      return resolveTypeSpecInEnv(e.typeArg, curScope.paramEnv).width;
    }
    if (!e.args || e.args.length !== 1) throw new Error('$bits expects 1 argument');
    const info = resolveDimsForTarget(curScope, e.args[0], locals);
    return info.dims.reduce((acc, d) => acc * (Math.abs(d.left - d.right) + 1), 1);
  }

  function evalArrayQueryInScope(
    curScope: LexScope,
    e: Extract<Expr, { type: 'sys' }>,
    locals?: Locals,
  ): number {
    if (!e.args || e.args.length < 1 || e.args.length > 2) {
      throw new Error(`$${e.name} expects 1 or 2 arguments`);
    }
    const dim = e.args.length === 2 ? constAt(curScope, e.args[1]) : 1;
    const info = resolveDimsForTarget(curScope, e.args[0], locals);
    return evalArrayQueryFromDims(e.name, info, dim);
  }

  function inferPackedExprType(
    curScope: LexScope,
    e: Expr,
    locals?: Locals,
  ): ResolvedTypeInfo | undefined {
    if (e.type === 'id' || e.type === 'sel') {
      const resolved = tryResolveChain(curScope, e, locals, false);
      if (!resolved) return undefined;
      const { base, ops } = resolved;
      if (ops.length === 0) {
        if (base.kind === 'sig' || base.kind === 'local') return base.typeInfo;
        if (base.kind === 'param') return base.entry.typeInfo;
        return undefined;
      }
      if (base.kind === 'mem' && ops[0].kind === 'sel' && ops[0].sel.type === 'bit') {
        if (!base.typeInfo) return undefined;
        if (ops.length === 1) return base.typeInfo;
        return projectPackedOps(curScope, base.typeInfo, ops.slice(1), e.name, locals).resultType;
      }
      if (
        base.kind === 'mem2d' &&
        ops.length >= 2 &&
        ops[0].kind === 'sel' &&
        ops[0].sel.type === 'bit' &&
        ops[1].kind === 'sel' &&
        ops[1].sel.type === 'bit'
      ) {
        if (!base.typeInfo) return undefined;
        if (ops.length === 2) return base.typeInfo;
        return projectPackedOps(curScope, base.typeInfo, ops.slice(2), e.name, locals).resultType;
      }
      const bt =
        base.kind === 'sig' || base.kind === 'local'
          ? base.typeInfo
          : base.kind === 'param'
            ? base.entry.typeInfo
            : undefined;
      if (bt && !isPlain1DType(bt)) {
        return projectPackedOps(curScope, bt, ops, e.name, locals).resultType;
      }
    }
    if (e.type === 'call') {
      try {
        const fnEnt = resolveFn(curScope, e);
        return out.functions.get(fnEnt.flat)?.retTypeInfo as ResolvedTypeInfo | undefined;
      } catch {
        return undefined;
      }
    }
    if (e.type === 'cast') {
      if (e.target.kind === 'type') return resolveTypeSpecInEnv(e.target.spec, curScope.paramEnv);
      if (e.target.kind === 'id') {
        return curScope.paramEnv.resolveType?.(e.target.name) ?? builtinTypeInfo(e.target.name);
      }
    }
    return undefined;
  }

  /**
   * The items of a pattern over an unpacked array, in the array's own order.
   * `shape` is the dimension it fills: a keyed pattern (`'{default: e}`,
   * `'{2: a, default: e}`) is laid out over it. `rows` says the elements are
   * themselves rows, so a default is handed down as a default.
   */
  function expandPatternItems(
    curScope: LexScope,
    pat: AssignPattern,
    shape: { left: number; right: number },
    rows = false,
  ): Expr[] {
    if (pat.keys) {
      return keyedArrayItems(
        pat,
        shape.left,
        shape.right,
        (e) => constAt(curScope, e),
        rows,
        'unpacked array',
      );
    }
    if (!pat.repeat) return pat.items;
    const n = constAt(curScope, pat.repeat);
    if (!Number.isInteger(n) || n < 1 || n > 1024) {
      throw new Error(`invalid assignment pattern replication count: ${n}`);
    }
    const items: Expr[] = [];
    for (let i = 0; i < n; i++) items.push(...pat.items);
    return items;
  }

  function memWordTypeInfo(flat: string, typeInfo?: ResolvedTypeInfo): ResolvedTypeInfo {
    if (typeInfo) return typeInfo;
    const mem = out.memories.get(flat);
    const width = mem?.width ?? 32;
    return {
      width,
      lsb: 0,
      signed: mem?.signed ?? false,
      twoState: false,
      dims: [{ left: width - 1, right: 0 }],
    };
  }

  function extractMemWordSubfield(wordExpr: RtExpr, wordW: number, proj: PackedProjection): RtExpr {
    const sliceW = proj.resultType.width;
    let base: Expr = { type: 'sys', name: 'unsigned', args: [wordExpr as Expr] };
    if (proj.dynOffsets.length === 0) {
      if (proj.constOffset < 0 || proj.constOffset >= wordW) {
        return constToNum({
          bits: 0n,
          ...(proj.resultType.twoState ? {} : { xbits: maskConst(sliceW) }),
          width: sliceW,
          signed: proj.resultType.signed,
          sized: true,
        });
      }
      if (proj.constOffset > 0) {
        base = { type: 'bin', op: '>>', l: base, r: numNode(proj.constOffset) };
      }
    } else {
      const offExpr = buildOffsetExpr(proj.constOffset, proj.dynOffsets);
      if (proj.resultType.twoState) {
        base = { type: 'bin', op: '>>', l: base, r: offExpr };
      } else {
        const allX = constToNum({
          bits: 0n,
          xbits: maskConst(sliceW),
          width: sliceW,
          signed: false,
          sized: true,
        });
        const zeroSlice = constToNum({
          bits: 0n,
          width: sliceW,
          signed: false,
          sized: true,
        });
        const castSlice = (expr: Expr): Expr => ({
          type: 'cast',
          target: {
            kind: 'resolved',
            width: sliceW,
            signed: false,
            twoState: false,
          },
          expr,
        });
        const condKnown: Expr = {
          type: 'bin',
          op: '===',
          l: { type: 'bin', op: '^', l: offExpr, r: offExpr },
          r: numNode(0),
        };
        const condGeW: Expr = { type: 'bin', op: '>=', l: offExpr, r: numNode(wordW) };
        const condNeg: Expr = { type: 'bin', op: '<', l: offExpr, r: numNode(0) };
        const negOff: Expr = { type: 'un', op: '-', e: offExpr };
        const condNegOob: Expr = { type: 'bin', op: '>=', l: negOff, r: numNode(sliceW) };
        const remUpper: Expr = { type: 'bin', op: '-', l: numNode(wordW), r: offExpr };
        const upperX: Expr = {
          type: 'cond',
          c: { type: 'bin', op: '<', l: remUpper, r: numNode(sliceW) },
          t: { type: 'bin', op: '<<', l: allX, r: remUpper },
          f: zeroSlice,
        };
        const posVal: Expr = {
          type: 'bin',
          op: '|',
          l: castSlice({ type: 'bin', op: '>>', l: base, r: offExpr }),
          r: upperX,
        };
        const negVal: Expr = {
          type: 'cond',
          c: condNegOob,
          t: allX,
          f: {
            type: 'bin',
            op: '|',
            l: {
              type: 'bin',
              op: '|',
              l: castSlice({ type: 'bin', op: '<<', l: base, r: negOff }),
              r: {
                type: 'bin',
                op: '>>',
                l: allX,
                r: { type: 'bin', op: '+', l: numNode(sliceW), r: offExpr },
              },
            },
            r: upperX,
          },
        };
        base = {
          type: 'cond',
          c: condKnown,
          t: {
            type: 'cond',
            c: condGeW,
            t: allX,
            f: { type: 'cond', c: condNeg, t: negVal, f: posVal },
          },
          f: allX,
        };
      }
    }
    return scrub({
      type: 'cast',
      target: {
        kind: 'resolved',
        width: sliceW,
        signed: proj.resultType.signed,
        twoState: proj.resultType.twoState,
      },
      expr: base,
    });
  }

  function buildMemSubfieldRmwExpr(
    memFlat: string,
    idxExpr: RtExpr,
    wordW: number,
    proj: PackedProjection,
    rhsExpr: RtExpr,
  ): RtExpr {
    const sliceW = proj.resultType.width;
    const oldUnsigned: Expr = {
      type: 'sys',
      name: 'unsigned',
      args: [{ type: 'memread', name: memFlat, idx: cloneRtExpr(idxExpr) } as unknown as Expr],
    };
    if (proj.dynOffsets.length === 0 && (proj.constOffset < 0 || proj.constOffset >= wordW)) {
      return scrub(oldUnsigned);
    }
    const offExpr = buildOffsetExpr(proj.constOffset, proj.dynOffsets);
    const maskOnes = constToNum({
      bits: maskConst(sliceW),
      width: wordW,
      signed: false,
      sized: true,
    });
    const shiftedMask: Expr =
      isConstNode(offExpr) && constPos(offExpr) === 0
        ? maskOnes
        : { type: 'bin', op: '<<', l: maskOnes, r: offExpr };
    const cleared: Expr = {
      type: 'bin',
      op: '&',
      l: oldUnsigned,
      r: { type: 'un', op: '~', e: shiftedMask },
    };
    const truncVal: Expr = {
      type: 'cast',
      target: {
        kind: 'resolved',
        width: sliceW,
        signed: false,
        twoState: proj.resultType.twoState,
      },
      expr: rhsExpr as Expr,
    };
    const widenedVal: Expr =
      sliceW === wordW
        ? truncVal
        : {
            type: 'cast',
            target: {
              kind: 'resolved',
              width: wordW,
              signed: false,
              twoState: proj.resultType.twoState,
            },
            expr: truncVal,
          };
    const shiftedVal: Expr =
      isConstNode(offExpr) && constPos(offExpr) === 0
        ? widenedVal
        : { type: 'bin', op: '<<', l: widenedVal, r: cloneRtExpr(offExpr) as Expr };
    const merged: Expr = {
      type: 'bin',
      op: '|',
      l: cleared,
      r: shiftedVal,
    };
    if (proj.dynOffsets.length > 0) {
      const x1 = constToNum({ bits: 0n, xbits: 1n, width: 1, signed: false, sized: true });
      const offUnknown: Expr = {
        type: 'bin',
        op: '===',
        l: { type: 'un', op: '^', e: cloneRtExpr(offExpr) as Expr },
        r: x1,
      };
      return scrub({
        type: 'cond',
        c: offUnknown,
        t: cloneRtExpr(oldUnsigned) as Expr,
        f: merged,
      });
    }
    return scrub(merged);
  }

  function cloneRefReadIn(curScope: LexScope, ref: RefLike, locals?: Locals): RtExpr {
    const { base, ops } = resolveChain(curScope, ref, locals);

    if (base.kind === 'fn' || base.kind === 'task') {
      throw new Error(`${base.kind} '${ref.name}' used without a call`);
    }

    if (base.kind === 'param') {
      if (ops.length === 0) return constToNum(base.entry.c);
      if (isPlain1DType(base.entry.typeInfo)) {
        if (ops[0].kind === 'member') {
          throw new Error(`member select '.${ops[0].field}' on non-struct/union in '${ref.name}'`);
        }
        if (ops.length > 1) throw new Error(`too many selects on ${ref.name}`);
        if (base.entry.lsb === null) {
          throw new Error(`select on a parameter with an ascending range: ${ref.name}`);
        }
        try {
          const env = overlayEnv(curScope.paramEnv, '__hier_param__', base.entry);
          return constToNum(
            evalConstant({ type: 'sel', name: '__hier_param__', sel: ops[0].sel }, env),
          );
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('unknown constant identifier:')) {
            const pWire = materializeParamConstWire(base.entry, base.flatHint);
            return {
              type: 'sel',
              name: pWire,
              sel: cloneSelIn(curScope, ops[0].sel, base.entry.lsb ?? 0, locals),
            };
          }
          if (err instanceof Error && err.message.includes('__hier_param__')) {
            throw new Error(err.message.replace('__hier_param__', ref.name));
          }
          throw err;
        }
      }
      const proj = projectPackedOps(curScope, base.entry.typeInfo!, ops, ref.name, locals);
      if (proj.dynOffsets.length === 0) {
        const { v, x } = sliceParamPlanes(
          base.entry.c,
          BigInt(proj.constOffset),
          proj.resultType.width,
        );
        return constToNum({
          bits: v,
          ...(x ? { xbits: x } : {}),
          width: proj.resultType.width,
          signed: proj.resultType.signed,
          sized: true,
        });
      }
      const pWire = materializeParamConstWire(base.entry, base.flatHint);
      const selNode: RtExpr = { type: 'sel', name: pWire, sel: projectionToSelect(proj) };
      return proj.resultType.signed
        ? scrub({ type: 'sys', name: 'signed', args: [selNode as Expr] })
        : selNode;
    }

    if (base.kind === 'mem2d') {
      if (
        ops.length < 2 ||
        ops[0].kind !== 'sel' ||
        ops[1].kind !== 'sel' ||
        ops[0].sel.type !== 'bit' ||
        ops[1].sel.type !== 'bit'
      ) {
        if (ops.length === 0) throw new Error('memory used without an index: ' + ref.name);
        throw new Error('2D array access requires two scalar indices: ' + ref.name);
      }
      const idx2d = mem2dIndex(curScope, base, [ops[0].sel, ops[1].sel], locals, ref.name);
      const wordRead: RtExpr = { type: 'memread', name: base.flat, idx: idx2d };
      if (ops.length === 2) return wordRead;
      const wordType = memWordTypeInfo(base.flat, base.typeInfo);
      const proj = projectPackedOps(curScope, wordType, ops.slice(2), ref.name, locals);
      const wordW = out.memories.get(base.flat)?.width ?? wordType.width;
      return extractMemWordSubfield(wordRead, wordW, proj);
    }

    if (base.kind === 'mem') {
      if (ops.length === 0 || ops[0].kind !== 'sel') {
        throw new Error('memory used without an index: ' + ref.name);
      }
      if (ops[0].sel.type !== 'bit') {
        throw new Error('part-select on memory is not supported: ' + ref.name);
      }
      const wordRead: RtExpr = {
        type: 'memread',
        name: base.flat,
        idx: cloneExprIn(curScope, ops[0].sel.idx, locals),
      };
      if (ops.length === 1) return wordRead;
      const wordType = memWordTypeInfo(base.flat, base.typeInfo);
      const proj = projectPackedOps(curScope, wordType, ops.slice(1), ref.name, locals);
      const wordW = out.memories.get(base.flat)?.width ?? wordType.width;
      return extractMemWordSubfield(wordRead, wordW, proj);
    }

    // `sig` or `local`
    if (ops.length === 0) return { type: 'id', name: base.flat };
    if (isPlain1DType(base.typeInfo)) {
      if (ops[0].kind === 'member') {
        throw new Error(`member select '.${ops[0].field}' on non-struct/union in '${ref.name}'`);
      }
      if (ops.length > 1) throw new Error(`too many selects on ${ref.name}`);
      return {
        type: 'sel',
        name: base.flat,
        sel: cloneSelIn(curScope, ops[0].sel, lsbOf(base), locals),
      };
    }
    const proj = projectPackedOps(curScope, base.typeInfo!, ops, ref.name, locals);
    const selNode: RtExpr = { type: 'sel', name: base.flat, sel: projectionToSelect(proj) };
    return proj.resultType.signed
      ? scrub({ type: 'sys', name: 'signed', args: [selNode as Expr] })
      : selNode;
  }

  function cloneExprIn(
    curScope: LexScope,
    e: Expr,
    locals?: Locals,
    expectedType?: ResolvedTypeInfo,
  ): RtExpr {
    switch (e.type) {
      case 'str':
        return strToNum(e.value);
      case 'pattern': {
        if (!expectedType) {
          throw new Error("assignment pattern '{...}' requires a target data type context");
        }
        const lowered = lowerPackedPatternAST(
          e,
          expectedType,
          (cnt) => constAt(curScope, cnt),
          (leaf, subTarget) => ({
            type: 'cast',
            target: {
              kind: 'resolved',
              width: subTarget.width,
              signed: false,
              twoState: subTarget.twoState,
            },
            expr: cloneExprIn(curScope, leaf, locals, subTarget) as Expr,
          }),
        );
        return scrub(lowered);
      }
      case 'cast': {
        const ct = resolveCastTargetInEnv(e.target, curScope.paramEnv);
        if (ct.width > 1024) throw new Error('signal widths > 1024 are not supported');
        let castTypeInfo: ResolvedTypeInfo | undefined;
        if (e.target.kind === 'type') {
          castTypeInfo = resolveTypeSpecInEnv(e.target.spec, curScope.paramEnv);
        } else if (e.target.kind === 'id') {
          castTypeInfo =
            curScope.paramEnv.resolveType?.(e.target.name) ?? builtinTypeInfo(e.target.name);
        }
        return scrub({
          type: 'cast',
          target: {
            kind: 'resolved',
            width: ct.width,
            signed: ct.signed,
            twoState: ct.twoState,
            ...(ct.widthCast ? { widthCast: true } : {}),
          },
          expr: cloneExprIn(curScope, e.expr, locals, castTypeInfo) as Expr,
        });
      }
      case 'num':
        return {
          type: 'num',
          width: e.width,
          value: e.value,
          ...(e.signed ? { signed: true } : {}),
          ...(e.unsized ? { unsized: true } : {}),
          ...(e.fromConst ? { fromConst: true } : {}),
          ...(e.based ? { based: e.based } : {}),
          ...(e.basedWidth ? { basedWidth: e.basedWidth } : {}),
          ...(e.uwidth ? { uwidth: e.uwidth } : {}),
          ...(e.fill ? { fill: e.fill } : {}),
          ...(e.xmask ? { xmask: e.xmask } : {}),
          ...(e.zmask ? { zmask: e.zmask } : {}),
          ...(e.wideWords ? { wideWords: e.wideWords } : {}),
          ...(e.wideX ? { wideX: e.wideX } : {}),
          ...(e.wideZ ? { wideZ: e.wideZ } : {}),
        };
      case 'id':
      case 'sel':
        return cloneRefReadIn(curScope, e, locals);
      case 'un':
        return scrub({ ...e, e: cloneExprIn(curScope, e.e, locals) as Expr });
      case 'bin': {
        if (e.op === '==' || e.op === '!=' || e.op === '===' || e.op === '!==') {
          // unpacked arrays compare element by element (IEEE 1800-2017 7.6)
          const l = arrayElements(curScope, e.l, locals);
          const r = l && arrayElements(curScope, e.r, locals);
          if (l && r) {
            if (l.length !== r.length) {
              throw new Error(
                `unpacked arrays of ${l.length} and ${r.length} elements cannot be compared`,
              );
            }
            const equal = e.op === '==' || e.op === '===';
            const each = l.map((x, i): Expr => ({ type: 'bin', op: e.op, l: x, r: r[i] }));
            const all = each.reduce((acc, x): Expr => ({
              type: 'bin',
              op: equal ? '&' : '|',
              l: acc,
              r: x,
            }));
            return cloneExprIn(curScope, all, locals);
          }
        }
        if (
          ['==', '!=', '===', '!==', '==?', '!=?'].includes(e.op) &&
          (e.l.type === 'pattern' || e.r.type === 'pattern')
        ) {
          const lType =
            e.l.type !== 'pattern' ? inferPackedExprType(curScope, e.l, locals) : undefined;
          const rType =
            e.r.type !== 'pattern' ? inferPackedExprType(curScope, e.r, locals) : undefined;
          return scrub({
            ...e,
            l: cloneExprIn(curScope, e.l, locals, rType) as Expr,
            r: cloneExprIn(curScope, e.r, locals, lType) as Expr,
          });
        }
        return scrub({
          ...e,
          l: cloneExprIn(curScope, e.l, locals) as Expr,
          r: cloneExprIn(curScope, e.r, locals) as Expr,
        });
      }
      case 'cond':
        return scrub({
          ...e,
          c: cloneExprIn(curScope, e.c, locals) as Expr,
          t: cloneExprIn(curScope, e.t, locals, expectedType) as Expr,
          f: cloneExprIn(curScope, e.f, locals, expectedType) as Expr,
        });
      case 'concat': {
        const parts: Expr[] = [];
        for (const p of e.parts) {
          if (p.type === 'repl') {
            const count = constAt(curScope, p.count);
            if (count === 0) continue;
          }
          parts.push(cloneExprIn(curScope, p, locals) as Expr);
        }
        if (parts.length === 0) throw new Error('concatenation has zero width');
        return scrub({ ...e, parts });
      }
      case 'repl': {
        const count = constAt(curScope, e.count);
        if (!Number.isInteger(count) || count < 1 || count > 1024)
          throw new Error('invalid replication count: ' + count);
        const inner = e.parts.map((p) => cloneExprIn(curScope, p, locals) as Expr);
        const parts: Expr[] = [];
        for (let i = 0; i < count; i++) parts.push(...inner);
        return { type: 'concat', parts };
      }
      case 'call': {
        if (valueTaskOf(curScope, e)) {
          throw new Error(
            `function '${e.name}' has an output argument: it may be called only as ` +
              `the whole right-hand side of a blocking assignment, \`x = ${e.name}(...);\``,
          );
        }
        const fnEnt = resolveFn(curScope, e);
        const fn = out.functions.get(fnEnt.flat);
        if (!fn) throw new Error('unknown function: ' + e.name);
        if (fn.isVoid) {
          throw new Error(`void function '${e.name}' cannot be used in an expression`);
        }
        const call = orderCallArgs(
          `function ${e.name}`,
          fn.inputs.map((inp) => inp.name),
          e,
        );
        if (call.args.length > fn.inputs.length) {
          throw new Error(
            `function ${e.name} expects at most ${fn.inputs.length} arguments, got ${call.args.length}`,
          );
        }
        const filledArgs: Expr[] = [];
        for (let i = 0; i < fn.inputs.length; i++) {
          const inp = fn.inputs[i];
          const omitted = i >= call.args.length || !!call.omitted?.[i];
          if (omitted) {
            if (!inp.defaultExpr) {
              throw new Error(
                `missing argument #${i + 1} (${inp.name}) in call to function ${e.name}`,
              );
            }
            filledArgs.push(cloneRtExpr(inp.defaultExpr) as Expr);
          } else {
            filledArgs.push(
              cloneExprIn(
                curScope,
                call.args[i],
                locals,
                inp.typeInfo as ResolvedTypeInfo | undefined,
              ) as Expr,
            );
          }
        }
        return scrub({
          type: 'call',
          name: fnEnt.flat,
          args: filledArgs,
        });
      }
      case 'sys': {
        if (e.name === 'bits') {
          return makeSigned32Num(evalBitsInScope(curScope, e, locals));
        }
        if (ARRAY_QUERY_FNS.has(e.name)) {
          return makeSigned32Num(evalArrayQueryInScope(curScope, e, locals));
        }
        if (e.name === 'sformatf') {
          return scrub({
            type: 'sys',
            name: 'sformatf',
            args: (e.args ?? []).map((a, idx) =>
              idx === 0 && a.type === 'str' ? a : (cloneExprIn(curScope, a, locals) as Expr),
            ),
          });
        }
        if (BIT_VECTOR_FNS.has(e.name)) {
          return cloneExprIn(curScope, lowerBitVectorFn(curScope, e, locals), locals, expectedType);
        }
        const clonedArgs = e.args?.map((a) => cloneExprIn(curScope, a, locals) as Expr);
        if (e.name === 'clog2' && clonedArgs?.length === 1 && isPure2StateConst(clonedArgs[0])) {
          return constToNum(
            evalConstant({ type: 'sys', name: 'clog2', args: clonedArgs }, new Map(), SIZED),
          );
        }
        return clonedArgs ? scrub({ ...e, args: clonedArgs }) : e;
      }
    }
    throw new Error('cannot elaborate expression: ' + (e as { type?: string })?.type);
  }

  interface ElaboratedLValue {
    lv: RtLValue;
    targetType?: ResolvedTypeInfo;
    memSubfield?: {
      memFlat: string;
      idxExpr: RtExpr;
      wordW: number;
      proj: PackedProjection;
    };
  }

  function cloneLValueDetailed(
    curScope: LexScope,
    lv: LValue,
    locals?: Locals,
    allowMemSubfield = false,
  ): ElaboratedLValue {
    if (lv.parts) {
      return {
        lv: {
          name: '',
          sel: null,
          parts: lv.parts.map((p) => cloneLValueDetailed(curScope, p, locals, false).lv),
        },
      };
    }
    const { base, ops, modport } = resolveChain(curScope, lv, locals);
    refuseModportInputWrite(lv.name, modport);
    if (base.kind === 'param') throw new Error('assignment to parameter: ' + lv.name);
    if (base.kind === 'fn' || base.kind === 'task') {
      throw new Error(`assignment to ${base.kind}: ${lv.name}`);
    }

    if (base.kind === 'mem2d') {
      if (
        ops.length < 2 ||
        ops[0].kind !== 'sel' ||
        ops[1].kind !== 'sel' ||
        ops[0].sel.type !== 'bit' ||
        ops[1].sel.type !== 'bit'
      ) {
        throw new Error('2D array access requires two scalar indices: ' + lv.name);
      }
      const idx2d = mem2dIndex(curScope, base, [ops[0].sel, ops[1].sel], locals, lv.name);
      const wordLv: RtLValue = {
        name: base.flat,
        sel: { type: 'bit', idx: idx2d },
        mem: true,
      };
      if (ops.length === 2) {
        return { lv: wordLv, targetType: base.typeInfo };
      }
      if (!allowMemSubfield) {
        throw new Error(`writing part of a memory word is not supported: ${lv.name}`);
      }
      const wordType = memWordTypeInfo(base.flat, base.typeInfo);
      const proj = projectPackedOps(curScope, wordType, ops.slice(2), lv.name, locals);
      const wordW = out.memories.get(base.flat)?.width ?? wordType.width;
      return {
        lv: wordLv,
        targetType: proj.resultType,
        memSubfield: { memFlat: base.flat, idxExpr: idx2d, wordW, proj },
      };
    }

    if (base.kind === 'mem') {
      if (ops.length === 0 || ops[0].kind !== 'sel' || ops[0].sel.type !== 'bit') {
        throw new Error(
          `memory writes need a word index: ${lv.name} (a whole unpacked array takes ` +
            `an assignment pattern, an array of the same size, or a slice of one)`,
        );
      }
      const idxExpr = cloneExprIn(curScope, ops[0].sel.idx, locals) as Expr;
      const wordLv: RtLValue = {
        name: base.flat,
        sel: { type: 'bit', idx: idxExpr },
        mem: true,
      };
      if (ops.length === 1) {
        return { lv: wordLv, targetType: base.typeInfo };
      }
      if (!allowMemSubfield) {
        throw new Error(`writing part of a memory word is not supported: ${lv.name}`);
      }
      const wordType = memWordTypeInfo(base.flat, base.typeInfo);
      const proj = projectPackedOps(curScope, wordType, ops.slice(1), lv.name, locals);
      const wordW = out.memories.get(base.flat)?.width ?? wordType.width;
      return {
        lv: wordLv,
        targetType: proj.resultType,
        memSubfield: { memFlat: base.flat, idxExpr, wordW, proj },
      };
    }

    // `sig` or `local`
    if (ops.length === 0) {
      return { lv: { name: base.flat, sel: null }, targetType: base.typeInfo };
    }
    if (isPlain1DType(base.typeInfo)) {
      if (ops[0].kind === 'member') {
        throw new Error(`member select '.${ops[0].field}' on non-struct/union in '${lv.name}'`);
      }
      if (ops.length > 1) throw new Error(`too many selects on ${lv.name}`);
      const cSel = cloneSelIn(curScope, ops[0].sel, lsbOf(base), locals);
      const sliceW =
        cSel.type === 'bit'
          ? 1
          : cSel.type === 'part'
            ? constPos(cSel.msb) - constPos(cSel.lsb) + 1
            : constPos(cSel.width);
      return {
        lv: { name: base.flat, sel: cSel },
        targetType: {
          width: sliceW,
          lsb: 0,
          signed: false,
          twoState: base.typeInfo?.twoState ?? false,
          dims: [{ left: sliceW - 1, right: 0 }],
        },
      };
    }
    const proj = projectPackedOps(curScope, base.typeInfo!, ops, lv.name, locals);
    return {
      lv: { name: base.flat, sel: projectionToSelect(proj) },
      targetType: proj.resultType,
    };
  }

  function cloneLValueIn(curScope: LexScope, lv: LValue, locals?: Locals): RtLValue {
    return cloneLValueDetailed(curScope, lv, locals, false).lv;
  }

  /**
   * The elements of a whole one-dimensional unpacked array `a`, or of a
   * constant slice of one `a[1:2]`, as the reads `a[i]`, left to right as
   * written. Null for anything else.
   */
  function arrayElements(curScope: LexScope, e: Expr, locals?: Locals): Expr[] | null {
    if (e.type === 'cond') {
      // `sel ? a : b` of two arrays chooses element by element
      const t = arrayElements(curScope, e.t, locals);
      const f = t && arrayElements(curScope, e.f, locals);
      if (!t || !f) return null;
      if (t.length !== f.length) {
        throw new Error(
          `the two arrays of a conditional have ${t.length} and ${f.length} elements`,
        );
      }
      return t.map((x, i): Expr => ({ type: 'cond', c: e.c, t: x, f: f[i] }));
    }
    if (e.type !== 'id' && e.type !== 'sel') return null;
    const at = { name: e.name, path: e.path, steps: e.steps };
    if (e.type === 'sel' && (e.sels?.length || e.sel?.type !== 'part')) return null;
    let resolved: ReturnType<typeof tryResolveChain>;
    try {
      resolved = tryResolveChain(curScope, { ...at, sel: null }, locals, false);
    } catch {
      return null;
    }
    if (!resolved || resolved.base.kind !== 'mem' || resolved.ops.length !== 0) return null;
    const base = resolved.base;
    let from = base.left;
    let to = base.right;
    if (e.type === 'sel' && e.sel?.type === 'part') {
      from = constAt(curScope, e.sel.msb);
      to = constAt(curScope, e.sel.lsb);
      const lo = Math.min(base.left, base.right);
      const hi = Math.max(base.left, base.right);
      if (from < lo || from > hi || to < lo || to > hi) {
        throw new Error(
          `slice [${from}:${to}] is outside unpacked array '${e.name}' [${base.left}:${base.right}]`,
        );
      }
      if (from !== to && from < to !== base.left < base.right) {
        throw new Error(
          `slice [${from}:${to}] runs against the declared direction of unpacked array '${e.name}' [${base.left}:${base.right}]`,
        );
      }
    }
    const step = from <= to ? 1 : -1;
    const out_: Expr[] = [];
    for (let i = from; i !== to + step; i += step) {
      out_.push({ type: 'sel', ...at, sel: { type: 'bit', idx: numNode(i) } } as Expr);
    }
    return out_;
  }

  function tryExpandUnpackedPatternAssign(
    curScope: LexScope,
    kind: 'ba' | 'nba',
    lv: LValue,
    rhs: Expr,
    loc: Loc,
    locals?: Locals,
  ): RtStmt | null {
    if (lv.parts) return null;
    if (rhs.type !== 'pattern') {
      // `b = a` and `b = a[1:2]` between unpacked arrays (IEEE 1800-2017
      // 7.6): the pattern of the source's elements, so a source that is also
      // the target is read whole before any element is written
      const target = arrayElements(curScope, { type: 'id', ...lv } as Expr, locals);
      if (!target) return null;
      const source = arrayElements(curScope, rhs, locals);
      if (!source) return null;
      if (source.length !== target.length) {
        throw errWithLoc(
          `unpacked array '${lv.name}' has ${target.length} elements, the array assigned to it has ${source.length}`,
          loc,
        );
      }
      rhs = { type: 'pattern', items: source };
    }
    const resolved = tryResolveChain(curScope, lv, locals, false);
    if (!resolved) return null;
    const { base, ops } = resolved;
    refuseModportInputWrite(lv.name, resolved.modport);

    if (base.kind === 'mem' && ops.length === 0) {
      const items = expandPatternItems(curScope, rhs, base);
      const count = Math.abs(base.left - base.right) + 1;
      if (items.length !== count) {
        throw errWithLoc(
          `unpacked array '${lv.name}' assignment pattern expects ${count} elements, got ${items.length}`,
          loc,
        );
      }
      const step = base.left <= base.right ? 1 : -1;
      const elemExprs = items.map((it) => cloneExprIn(curScope, it, locals, base.typeInfo) as Expr);
      const needsTemp =
        kind === 'ba' &&
        !locals &&
        elemExprs.some((ex) => collectReads(ex, out, new Set()).has(base.flat));
      if (needsTemp) {
        const w = out.memories.get(base.flat)!.width;
        const signed = out.memories.get(base.flat)!.signed;
        const temps: string[] = [];
        const stmts: RtStmt[] = [];
        for (let k = 0; k < count; k++) {
          const tName = `__owf_apat_${synthSeq++}`;
          declareSignal(out, tName, null, 'reg', w, signed, true);
          temps.push(tName);
          stmts.push({
            type: 'ba',
            lv: { name: tName, sel: null },
            expr: elemExprs[k],
            loc,
          });
        }
        for (let k = 0; k < count; k++) {
          stmts.push({
            type: 'ba',
            lv: {
              name: base.flat,
              sel: { type: 'bit', idx: numNode(base.left + k * step) },
              mem: true,
            } as never,
            expr: { type: 'id', name: temps[k] },
            loc,
          });
        }
        return { type: 'block', stmts };
      }
      return {
        type: 'block',
        stmts: elemExprs.map((ex, k) => ({
          type: kind,
          lv: {
            name: base.flat,
            sel: { type: 'bit', idx: numNode(base.left + k * step) },
            mem: true,
          } as never,
          expr: ex,
          loc,
        })),
      };
    }

    if (base.kind === 'mem2d' && ops.length === 0) {
      const rows = expandPatternItems(
        curScope,
        rhs,
        { left: base.left0, right: base.right0 },
        true,
      );
      const count0 = Math.abs(base.left0 - base.right0) + 1;
      const count1 = Math.abs(base.left1 - base.right1) + 1;
      if (rows.length !== count0) {
        throw errWithLoc(
          `2D unpacked array '${lv.name}' assignment pattern expects ${count0} rows, got ${rows.length}`,
          loc,
        );
      }
      const step0 = base.left0 <= base.right0 ? 1 : -1;
      const step1 = base.left1 <= base.right1 ? 1 : -1;
      const writes: { flatIdx: number; expr: Expr }[] = [];
      for (let r = 0; r < count0; r++) {
        const rowExpr = rows[r];
        if (rowExpr.type !== 'pattern') {
          throw errWithLoc(
            `2D unpacked array '${lv.name}' row #${r + 1} must be an assignment pattern`,
            loc,
          );
        }
        const cols = expandPatternItems(curScope, rowExpr, {
          left: base.left1,
          right: base.right1,
        });
        if (cols.length !== count1) {
          throw errWithLoc(
            `2D unpacked array '${lv.name}' row assignment pattern expects ${count1} elements, got ${cols.length}`,
            loc,
          );
        }
        const idx0 = base.left0 + r * step0;
        for (let c = 0; c < count1; c++) {
          const idx1 = base.left1 + c * step1;
          const flatIdx = (idx0 - base.base0) * base.size1 + (idx1 - base.base1);
          writes.push({
            flatIdx,
            expr: cloneExprIn(curScope, cols[c], locals, base.typeInfo) as Expr,
          });
        }
      }
      return {
        type: 'block',
        stmts: writes.map((w) => ({
          type: kind,
          lv: {
            name: base.flat,
            sel: { type: 'bit', idx: numNode(w.flatIdx) },
            mem: true,
          } as never,
          expr: w.expr,
          loc,
        })),
      };
    }

    if (
      base.kind === 'mem2d' &&
      ops.length === 1 &&
      ops[0].kind === 'sel' &&
      ops[0].sel.type === 'bit'
    ) {
      const cols = expandPatternItems(curScope, rhs, { left: base.left1, right: base.right1 });
      const count1 = Math.abs(base.left1 - base.right1) + 1;
      if (cols.length !== count1) {
        throw errWithLoc(
          `2D unpacked array '${lv.name}' row assignment pattern expects ${count1} elements, got ${cols.length}`,
          loc,
        );
      }
      const step1 = base.left1 <= base.right1 ? 1 : -1;
      const off0 = indexAt(curScope, ops[0].sel.idx, base.base0, locals, true);
      return {
        type: 'block',
        stmts: cols.map((col, c) => {
          const idx1 = base.left1 + c * step1;
          const off1 = idx1 - base.base1;
          const rowBase: Expr = {
            type: 'bin',
            op: '*',
            l: cloneRtExpr(off0) as Expr,
            r: numNode(base.size1),
          };
          const flatIdxExpr: Expr =
            off1 === 0 ? rowBase : { type: 'bin', op: '+', l: rowBase, r: numNode(off1) };
          return {
            type: kind,
            lv: {
              name: base.flat,
              sel: { type: 'bit', idx: flatIdxExpr },
              mem: true,
            } as never,
            expr: cloneExprIn(curScope, col, locals, base.typeInfo) as Expr,
            loc,
          };
        }),
      };
    }

    return null;
  }

  function elaborateDeclInitInScope(
    curScope: LexScope,
    act: Extract<Pass2Action, { kind: 'declInit' }>,
  ): void {
    const ent = curScope.names.get(act.name)!;
    const typeInfo = curScope.types.get(act.name);

    if (ent.kind === 'mem') {
      if (act.expr.type !== 'pattern') {
        throw new Error(
          `unpacked array '${act.name}' initializer must be an assignment pattern '{...}'`,
        );
      }
      const items = expandPatternItems(curScope, act.expr, ent);
      const count = Math.abs(ent.left - ent.right) + 1;
      if (items.length !== count) {
        throw new Error(
          `unpacked array '${act.name}' initializer expects ${count} elements, got ${items.length}`,
        );
      }
      const step = ent.left <= ent.right ? 1 : -1;
      for (let k = 0; k < count; k++) {
        const ca: ContAssign = {
          lv: {
            name: ent.flat,
            sel: { type: 'bit', idx: numNode(ent.left + k * step) },
            mem: true,
          },
          expr: cloneExprIn(curScope, items[k], undefined, typeInfo),
        };
        out.inits.push(ca);
      }
      return;
    }

    if (ent.kind === 'mem2d') {
      if (act.expr.type !== 'pattern') {
        throw new Error(
          `2D unpacked array '${act.name}' initializer must be an assignment pattern '{...}'`,
        );
      }
      const rows = expandPatternItems(
        curScope,
        act.expr,
        { left: ent.left0, right: ent.right0 },
        true,
      );
      const count0 = Math.abs(ent.left0 - ent.right0) + 1;
      const count1 = Math.abs(ent.left1 - ent.right1) + 1;
      if (rows.length !== count0) {
        throw new Error(
          `2D unpacked array '${act.name}' initializer expects ${count0} rows, got ${rows.length}`,
        );
      }
      const step0 = ent.left0 <= ent.right0 ? 1 : -1;
      const step1 = ent.left1 <= ent.right1 ? 1 : -1;
      for (let r = 0; r < count0; r++) {
        const rowExpr = rows[r];
        if (rowExpr.type !== 'pattern') {
          throw new Error(
            `2D unpacked array '${act.name}' row #${r + 1} must be an assignment pattern`,
          );
        }
        const cols = expandPatternItems(curScope, rowExpr, {
          left: ent.left1,
          right: ent.right1,
        });
        if (cols.length !== count1) {
          throw new Error(
            `2D unpacked array '${act.name}' row initializer expects ${count1} elements, got ${cols.length}`,
          );
        }
        const idx0 = ent.left0 + r * step0;
        for (let c = 0; c < count1; c++) {
          const idx1 = ent.left1 + c * step1;
          const flatIdx = (idx0 - ent.base0) * ent.size1 + (idx1 - ent.base1);
          out.inits.push({
            lv: {
              name: ent.flat,
              sel: { type: 'bit', idx: numNode(flatIdx) },
              mem: true,
            },
            expr: cloneExprIn(curScope, cols[c], undefined, typeInfo),
          });
        }
      }
      return;
    }

    const a: ContAssign = {
      lv: { name: ent.flat, sel: null },
      expr: cloneExprIn(curScope, act.expr, undefined, typeInfo),
    };
    (act.isWire ? out.assigns : out.inits).push(a);
  }

  function elaborateFnBlockDecls(
    curScope: LexScope,
    decls: BlockDeclItem[],
    baseLocals: Locals,
    fn: RtFunction,
  ): { scope: LexScope; locals: Locals; initStmts: RtStmt[] } {
    const fnBlkScope = createScope('gen', curScope.path, curScope);
    const nextLocals: Locals = new Map(baseLocals);
    const initStmts: RtStmt[] = [];
    let counter = fn.locals?.length ?? 0;

    const addLocalDecl = (d: Decl): void => {
      if (d.kind === 'enum' && d.enum) {
        evalEnumsFromTypeSpecInScope(fnBlkScope, d.enum);
      } else if (d.dataType) {
        evalEnumsFromTypeSpecInScope(fnBlkScope, d.dataType);
      }
      const info = resolveBaseInfoForDecl(
        fnBlkScope,
        {
          kind: d.kind,
          tname: d.tname,
          dataType: d.dataType,
          signed: d.signed,
          range: d.range,
          packedDims: d.packedDims,
          enumSpec: d.enum,
        },
        d.names,
      );
      d.names.forEach((n, idx) => {
        const mdim = d.mdims?.[idx];
        if (mdim && mdim.length > 1) {
          throw new Error(`unpacked array '${n}' inside function is not supported`);
        }
        const dim = d.dims?.[idx] ?? mdim?.[0];
        if (dim) {
          if (fn.automatic) {
            throw new Error(`unpacked array '${n}' inside automatic function is not supported`);
          }
          const a = constAt(fnBlkScope, dim.msb);
          const b = constAt(fnBlkScope, dim.lsb);
          const base = Math.min(a, b);
          const size = Math.abs(a - b) + 1;
          let memFlat = `${fn.name}.${n}$${++counter}`;
          while (out.memories.has(memFlat) || out.signals.has(memFlat)) {
            memFlat = `${fn.name}.${n}$${++counter}`;
          }
          const stride = Math.ceil(info.width / 32);
          out.memories.set(memFlat, {
            name: memFlat,
            width: info.width,
            size,
            base,
            signed: info.signed,
            stride,
            data: new Uint32Array(size * stride),
            listeners: [],
          });
          fnBlkScope.names.set(n, { kind: 'mem', flat: memFlat, left: a, right: b });
          fnBlkScope.types.set(n, info.typeInfo);
          fnBlkScope.dims.set(n, { dims: [{ left: a, right: b }, ...info.dims], unpacked: 1 });
          if (!fn.localMems) fn.localMems = [];
          fn.localMems.push(memFlat);
          return;
        }
        const taken = new Set<string>([
          fn.name,
          ...fn.inputs.map((i) => i.name),
          ...(fn.locals?.map((l) => l.name) ?? []),
        ]);
        // Always allocate a distinct $-qualified slot name so block-scoped locals
        // cannot collide in `L` with top-module signals read/written outside the block (F272).
        let slotName = `${n}$${++counter}`;
        while (taken.has(slotName) || out.signals.has(slotName) || out.memories.has(slotName)) {
          slotName = `${n}$${++counter}`;
        }
        nextLocals.set(n, {
          slot: slotName,
          width: info.width,
          lsb: info.lsb,
          ...(info.signed ? { signed: true } : {}),
          ...(info.twoState ? { twoState: true } : {}),
          typeInfo: info.typeInfo,
        });
        if (!fn.locals) fn.locals = [];
        fn.locals.push({
          name: slotName,
          width: info.width,
          ...(info.signed ? { signed: true } : {}),
          ...(info.twoState ? { twoState: true } : {}),
          ...(!fn.automatic ? { static: true } : {}),
        });
        fnBlkScope.types.set(n, info.typeInfo);
        fnBlkScope.dims.set(n, { dims: info.dims, unpacked: 0 });
      });
      for (const di of d.inits ?? []) {
        if (di.init) {
          const initExpr = cloneExprIn(fnBlkScope, di.init, nextLocals, info.typeInfo) as Expr;
          const slot = nextLocals.get(di.name)?.slot ?? di.name;
          if (fn.automatic) {
            initStmts.push({
              type: 'ba',
              lv: { name: slot, sel: null },
              expr: initExpr,
              loc: {
                start: { offset: 0, line: 1, column: 1 },
                end: { offset: 0, line: 1, column: 1 },
              },
            });
          } else {
            const targetMeta = fn.locals?.find((l) => l.name === slot);
            if (targetMeta) targetMeta.init = initExpr;
          }
        }
      }
    };

    for (const item of decls) {
      switch (item.type) {
        case 'import':
          applyImportDecl(fnBlkScope, item);
          break;
        case 'paramdecl':
          if (item.isType && item.typeParams) {
            for (const tp of item.typeParams) {
              fnBlkScope.typedefs.set(tp.name, tp.spec);
              evalEnumsFromTypeSpecInScope(fnBlkScope, tp.spec);
            }
          } else {
            evalEnumsFromTypeSpecInScope(fnBlkScope, item.dataType);
            for (const p of item.params) {
              evalParamDefInScope(fnBlkScope, {
                name: p.name,
                value: p.value,
                overridable: false,
                range: item.range,
                packedDims: item.packedDims,
                signed: item.signed,
                dataType: item.dataType,
              });
            }
          }
          break;
        case 'typedef':
          fnBlkScope.typedefs.set(item.name, item.base);
          evalEnumsFromTypeSpecInScope(fnBlkScope, item.base);
          break;
        case 'typeddecl':
          addLocalDecl({
            type: 'decl',
            dir: null,
            kind: null,
            tname: item.tname,
            range: item.range ?? null,
            packedDims: item.packedDims,
            names: item.names,
            inits: item.inits,
            dims: item.dims,
            mdims: item.mdims,
          });
          break;
        case 'decl':
          addLocalDecl(item);
          break;
      }
    }
    return { scope: fnBlkScope, locals: nextLocals, initStmts };
  }

  function resolveSensIn(
    curScope: LexScope,
    s: SensItem,
  ): {
    edge: 'posedge' | 'negedge' | null;
    sig: string;
    bit?: number;
  } {
    const { base: r, ops } = resolveChain(curScope, { name: s.sig, path: s.path });
    if (
      r.kind === 'param' ||
      r.kind === 'mem' ||
      r.kind === 'mem2d' ||
      r.kind === 'fn' ||
      r.kind === 'task'
    )
      throw new Error('invalid sensitivity target: ' + s.sig);
    if (ops.length > 0 && r.typeInfo && !isPlain1DType(r.typeInfo)) {
      const allOps: ProjOp[] =
        s.bit !== undefined ? [...ops, { kind: 'sel', sel: { type: 'bit', idx: s.bit } }] : ops;
      const proj = projectPackedOps(curScope, r.typeInfo, allOps, s.sig);
      if (proj.dynOffsets.length > 0 || proj.resultType.width !== 1) {
        throw new Error('part or multi select in sensitivity list is not supported');
      }
      const sig = out.signals.get(r.flat);
      if (proj.constOffset < 0 || (sig && proj.constOffset >= sig.width)) {
        throw new Error(`sensitivity bit-select ${s.sig} out of range`);
      }
      return { edge: s.edge, sig: r.flat, bit: proj.constOffset };
    }
    if (s.bit !== undefined) {
      const rawIdx = constAt(curScope, s.bit);
      const bit = rawIdx - lsbOf(r);
      const sig = out.signals.get(r.flat);
      if (bit < 0 || (sig && bit >= sig.width)) {
        throw new Error(`sensitivity bit-select ${s.sig}[${rawIdx}] out of range`);
      }
      return { edge: s.edge, sig: r.flat, bit };
    }
    return { edge: s.edge, sig: r.flat };
  }

  function lowerAssignPair(
    curScope: LexScope,
    lv: LValue,
    expr: Expr,
    locals?: Locals,
  ): { lv: RtLValue; expr: Expr } {
    const elv = cloneLValueDetailed(curScope, lv, locals, true);
    const clonedRhs = cloneExprIn(curScope, expr, locals, elv.targetType) as Expr;
    if (elv.memSubfield) {
      const m = elv.memSubfield;
      const offExpr = buildOffsetExpr(m.proj.constOffset, m.proj.dynOffsets);
      return {
        lv: {
          ...elv.lv,
          memSlice: { lsb: offExpr, width: m.proj.resultType.width },
        },
        expr: clonedRhs,
      };
    }
    return { lv: elv.lv, expr: clonedRhs };
  }

  /** Lower an assignment, hoisting call-bearing LHS indices on compound assignments and ++/--
   * into single-evaluation temporaries (F278). */
  function lowerAssignWithHoist(
    curScope: LexScope,
    item: { lv: LValue; expr: Expr; compoundOp?: string; compoundRhs?: Expr },
    loc: Loc,
    locals?: Locals,
    activeFn?: RtFunction,
  ): { pre: RtStmt[]; lv: RtLValue; expr: Expr } {
    if (!item.compoundOp || !item.compoundRhs || !astLValueHasCall(item.lv)) {
      const pair = lowerAssignPair(curScope, item.lv, item.expr, locals);
      return { pre: [], lv: pair.lv, expr: pair.expr };
    }
    const pre: RtStmt[] = [];
    const hoistLocals: Locals | undefined = locals ? new Map(locals) : undefined;
    const hoistScope = !locals ? createScope('gen', curScope.path, curScope) : curScope;

    const hoistExpr = (idxExpr: Expr): Expr => {
      if (!astExprHasCall(idxExpr)) return idxExpr;
      const clonedIdx = cloneExprIn(curScope, idxExpr, locals) as Expr;
      const wctx = widthCtxFor(locals);
      const iw = exprWidth(clonedIdx, wctx);
      const is_ = exprSigned(clonedIdx, wctx);
      if (hoistLocals && activeFn) {
        let slot = `__owf_cidx$${++synthSeq}`;
        while (out.signals.has(slot) || out.memories.has(slot)) {
          slot = `__owf_cidx$${++synthSeq}`;
        }
        if (!activeFn.locals) activeFn.locals = [];
        activeFn.locals.push({ name: slot, width: iw, ...(is_ ? { signed: true } : {}) });
        hoistLocals.set(slot, { slot, width: iw, lsb: 0, ...(is_ ? { signed: true } : {}) });
        pre.push({ type: 'ba', lv: { name: slot, sel: null }, expr: clonedIdx, loc });
        return { type: 'id', name: slot };
      }
      let tmpFlat: string;
      do {
        tmpFlat = `__owf_cidx_${synthSeq++}`;
      } while (out.signals.has(tmpFlat));
      const refName = `__owf_cref_${synthSeq}`;
      declareSignal(out, tmpFlat, null, 'reg', iw, is_, false);
      hoistScope.names.set(refName, { kind: 'sig', flat: tmpFlat });
      hoistScope.types.set(refName, {
        width: iw,
        lsb: 0,
        signed: is_,
        twoState: false,
        dims: [{ left: iw - 1, right: 0 }],
      });
      pre.push({ type: 'ba', lv: { name: tmpFlat, sel: null }, expr: clonedIdx, loc });
      return { type: 'id', name: refName };
    };

    const hoistSel = (sel: Select): Select => {
      if (sel.type === 'bit') return { type: 'bit', idx: hoistExpr(sel.idx) };
      if (sel.type === 'part') {
        return { type: 'part', msb: hoistExpr(sel.msb), lsb: hoistExpr(sel.lsb) };
      }
      return { type: sel.type, base: hoistExpr(sel.base), width: sel.width };
    };

    const hoistLv = (lv: LValue): LValue => {
      if (lv.parts) return { ...lv, parts: lv.parts.map(hoistLv) };
      if (lv.steps && lv.steps.length > 0) {
        const steps = lv.steps.map((st) => ({ name: st.name, sels: st.sels.map(hoistSel) }));
        const leafSels = steps[steps.length - 1].sels;
        return {
          ...lv,
          steps,
          sel: leafSels.length === 1 ? leafSels[0] : null,
          sels: leafSels.length > 1 ? leafSels : null,
        };
      }
      if (lv.sels) {
        const sels = lv.sels.map(hoistSel);
        return { ...lv, sel: sels[0], sels };
      }
      if (lv.sel) return { ...lv, sel: hoistSel(lv.sel) };
      return lv;
    };

    const cleanLv = hoistLv(item.lv);
    const cleanExpr: Expr = {
      type: 'bin',
      op: item.compoundOp,
      l: astLValueToExpr(cleanLv),
      r: item.compoundRhs,
    };
    const pair = lowerAssignPair(hoistScope, cleanLv, cleanExpr, hoistLocals);
    return { pre, lv: pair.lv, expr: pair.expr };
  }

  type RoutineKind = 'none' | 'fn' | 'voidFn' | 'task';

  function cloneStmtIn(
    curScope: LexScope,
    s: Stmt,
    locals?: Locals,
    activeFn?: RtFunction,
    loopDepth = 0,
    routineKind: RoutineKind = 'none',
  ): RtStmt {
    switch (s.type) {
      case 'block': {
        if (locals && activeFn && s.decls && s.decls.length > 0) {
          const sub = elaborateFnBlockDecls(curScope, s.decls, locals, activeFn);
          return {
            type: 'block',
            stmts: [
              ...sub.initStmts,
              ...s.stmts.map((st) =>
                cloneStmtIn(sub.scope, st, sub.locals, activeFn, loopDepth, routineKind),
              ),
            ],
          };
        }
        const blkScope = !locals
          ? (getProcBlockScope(procBlockScopes, curScope, s) ?? curScope)
          : curScope;
        return {
          type: 'block',
          stmts: s.stmts.map((st) =>
            cloneStmtIn(blkScope, st, locals, activeFn, loopDepth, routineKind),
          ),
        };
      }
      case 'if':
        return {
          ...s,
          cond: cloneExprIn(curScope, s.cond, locals) as Expr,
          then: cloneStmtIn(curScope, s.then, locals, activeFn, loopDepth, routineKind),
          else: s.else
            ? cloneStmtIn(curScope, s.else, locals, activeFn, loopDepth, routineKind)
            : null,
        };
      case 'case': {
        const subjType = inferPackedExprType(curScope, s.subject, locals);
        return {
          ...s,
          subject: cloneExprIn(curScope, s.subject, locals) as Expr,
          items: s.items.map((it) => ({
            exprs: it.exprs
              ? it.exprs.map((e) => cloneExprIn(curScope, e, locals, subjType) as Expr)
              : null,
            body: cloneStmtIn(curScope, it.body, locals, activeFn, loopDepth, routineKind),
          })),
        };
      }
      case 'for': {
        const initRes = lowerAssignWithHoist(curScope, s.init, s.loc, locals, activeFn);
        const stepRes = lowerAssignWithHoist(curScope, s.step, s.loc, locals, activeFn);
        const forNode: RtStmt = {
          type: 'for',
          init: {
            lv: initRes.lv as never,
            expr: initRes.expr,
          },
          cond: cloneExprIn(curScope, s.cond, locals) as Expr,
          step: {
            lv: stepRes.lv as never,
            expr: stepRes.expr,
          },
          ...(stepRes.pre.length > 0 ? { stepPre: stepRes.pre } : {}),
          body: cloneStmtIn(curScope, s.body, locals, activeFn, loopDepth + 1, routineKind),
          loc: s.loc,
        };
        return initRes.pre.length > 0
          ? { type: 'block', stmts: [...initRes.pre, forNode] }
          : forNode;
      }
      case 'while':
        return {
          ...s,
          cond: cloneExprIn(curScope, s.cond, locals) as Expr,
          body: cloneStmtIn(curScope, s.body, locals, activeFn, loopDepth + 1, routineKind),
        };
      case 'dowhile':
        return {
          ...s,
          body: cloneStmtIn(curScope, s.body, locals, activeFn, loopDepth + 1, routineKind),
          cond: cloneExprIn(curScope, s.cond, locals) as Expr,
        };
      case 'repeat':
        return {
          ...s,
          count: cloneExprIn(curScope, s.count, locals) as Expr,
          body: cloneStmtIn(curScope, s.body, locals, activeFn, loopDepth + 1, routineKind),
        };
      case 'forever':
        return {
          ...s,
          body: cloneStmtIn(curScope, s.body, locals, activeFn, loopDepth + 1, routineKind),
        };
      case 'break':
        if (loopDepth <= 0) throw errWithLoc('break statement outside of loop', s.loc);
        return { ...s };
      case 'continue':
        if (loopDepth <= 0) throw errWithLoc('continue statement outside of loop', s.loc);
        return { ...s };
      case 'return': {
        if (routineKind === 'none') {
          throw errWithLoc('return statement outside of function or task', s.loc);
        }
        if (routineKind === 'fn') {
          if (s.expr === null) {
            throw errWithLoc(
              `non-void function '${activeFn?.name ?? ''}' must return a value`,
              s.loc,
            );
          }
          return {
            ...s,
            expr: cloneExprIn(
              curScope,
              s.expr,
              locals,
              activeFn?.retTypeInfo as ResolvedTypeInfo | undefined,
            ) as Expr,
          };
        }
        if (s.expr !== null) {
          throw errWithLoc(
            `${routineKind === 'voidFn' ? 'void function' : 'task'} cannot return a value`,
            s.loc,
          );
        }
        return { ...s, expr: null };
      }
      case 'event': {
        if (activeFn) throw errWithLoc('event control inside function', s.loc);
        const sens =
          s.sens === '*'
            ? ('*' as const)
            : s.sens.map((si) => {
                const r = resolveSensIn(curScope, si);
                return {
                  edge: r.edge,
                  sig: r.sig,
                  ...(r.bit !== undefined ? { bit: numNode(r.bit) } : {}),
                };
              });
        return {
          ...s,
          sens,
          stmt: s.stmt
            ? cloneStmtIn(curScope, s.stmt, locals, activeFn, loopDepth, routineKind)
            : null,
        };
      }
      case 'wait': {
        if (activeFn) throw errWithLoc('wait statement inside function', s.loc);
        return {
          ...s,
          cond: cloneExprIn(curScope, s.cond, locals) as Expr,
          stmt: s.stmt
            ? cloneStmtIn(curScope, s.stmt, locals, activeFn, loopDepth, routineKind)
            : null,
        };
      }
      case 'taskcall': {
        const routine = resolveRoutine(curScope, { name: s.name, path: s.path }, s.voidCast);
        if (routine.kind === 'fn') {
          const fn = out.functions.get(routine.flat);
          if (!fn) throw new Error('unknown function: ' + s.name);
          const call = orderCallArgs(
            `function ${s.name}`,
            fn.inputs.map((inp) => inp.name),
            s,
          );
          if (call.args.length > fn.inputs.length) {
            throw new Error(
              `function ${s.name} expects at most ${fn.inputs.length} arguments, got ${call.args.length}`,
            );
          }
          const filledArgs: Expr[] = [];
          for (let i = 0; i < fn.inputs.length; i++) {
            const inp = fn.inputs[i];
            const omitted = i >= call.args.length || !!call.omitted?.[i];
            if (omitted) {
              if (!inp.defaultExpr) {
                throw new Error(
                  `missing argument #${i + 1} (${inp.name}) in call to function ${s.name}`,
                );
              }
              filledArgs.push(cloneRtExpr(inp.defaultExpr) as Expr);
            } else {
              filledArgs.push(
                cloneExprIn(
                  curScope,
                  call.args[i],
                  locals,
                  inp.typeInfo as ResolvedTypeInfo | undefined,
                ) as Expr,
              );
            }
          }
          return {
            ...s,
            name: routine.flat,
            path: undefined,
            args: filledArgs,
            omitted: undefined,
            isFnCall: true,
          };
        }
        if (s.voidCast) {
          throw errWithLoc(`cannot cast task '${s.name}' to void`, s.loc);
        }
        if (activeFn) {
          throw errWithLoc(`task call inside function: ${s.name}`, s.loc);
        }
        const task = out.tasks?.get(routine.flat);
        if (!task) throw new Error('unknown task: ' + s.name);
        const taskWord = task.fromFunction ? 'function' : 'task';
        const call = orderCallArgs(
          `${taskWord} ${s.name}`,
          task.ports.map((p) => p.name ?? ''),
          s,
        );
        if (task.result) {
          const at = task.ports.findIndex((p) => p.name === task.result);
          if (at >= call.args.length || call.omitted?.[at]) {
            throw errWithLoc(
              `function '${s.name}' has an output argument and returns a value: ` +
                `assign it, \`x = ${s.name}(...);\`. A call that drops the value is not supported`,
              s.loc,
            );
          }
        }
        // a function's own count leaves out the output that carries its value
        const shown = task.result ? 1 : 0;
        if (call.args.length > task.ports.length) {
          throw new Error(
            `${taskWord} ${s.name} expects ${task.ports.length - shown} arguments, got ${call.args.length - shown}`,
          );
        }
        const args: Expr[] = [];
        const outLvs: (RtLValue | null)[] = [];
        for (let i = 0; i < task.ports.length; i++) {
          const p = task.ports[i];
          const omitted = i >= call.args.length || !!call.omitted?.[i];
          if (omitted) {
            if (p.dir === 'input' && p.defaultExpr) {
              args.push(cloneRtExpr(p.defaultExpr) as Expr);
              outLvs.push(null);
              continue;
            }
            throw new Error(
              `${taskWord} ${s.name} expects ${task.ports.length - shown} arguments, got ${s.args.length - shown}`,
            );
          }
          const a = call.args[i];
          if (p.dir === 'input') {
            args.push(
              cloneExprIn(curScope, a, locals, p.typeInfo as ResolvedTypeInfo | undefined) as Expr,
            );
            outLvs.push(null);
          } else {
            const lv = exprToLValue(a);
            if (!lv) {
              throw new Error(`task ${s.name} ${p.dir} argument #${i + 1} must be an lvalue`);
            }
            args.push(p.dir === 'inout' ? (cloneExprIn(curScope, a, locals) as Expr) : numNode(0));
            outLvs.push(cloneLValueIn(curScope, lv, locals));
          }
        }
        return {
          ...s,
          name: routine.flat,
          path: undefined,
          args,
          omitted: undefined,
          outLvs,
        } as TaskCall & {
          outLvs: (RtLValue | null)[];
        };
      }
      case 'delay': {
        const stmt = s.stmt
          ? cloneStmtIn(curScope, s.stmt, locals, activeFn, loopDepth, routineKind)
          : null;
        if (s.expr) {
          let folded: number | null = null;
          try {
            // a delay is its expression's value read unsigned at the
            // expression's own width: a 32-bit -2 waits 4294967294 ticks,
            // a 64-bit value is kept whole (Icarus 13.0); x or z waits none
            const c = evalConstant(s.expr, curScope.paramEnv);
            folded = c.xbits ? 0 : Number(BigInt.asUintN(c.width, c.bits));
          } catch {
            folded = null;
          }
          if (folded !== null) {
            return { type: 'delay', n: folded, stmt };
          }
          return {
            type: 'delay',
            n: 0,
            expr: cloneExprIn(curScope, s.expr, locals) as Expr,
            stmt,
          };
        }
        return { ...s, stmt };
      }
      case 'syscall':
        return {
          ...s,
          args: s.args.map((a) => {
            if ((a as Str).type === 'str') {
              return a;
            }
            if ((s.name === 'readmemh' || s.name === 'readmemb') && (a as Expr).type === 'id') {
              const res = resolveChain(curScope, a as Extract<Expr, { type: 'id' }>, locals);
              if (res.ops.length === 0 && (res.base.kind === 'mem' || res.base.kind === 'mem2d')) {
                return { type: 'id', name: res.base.flat };
              }
            }
            return cloneExprIn(curScope, a as Expr, locals) as Expr;
          }),
        };
      case 'nba':
      case 'ba': {
        if (s.type === 'ba' && s.expr.type === 'call' && !s.compoundOp) {
          // `x = f(a, y)` where f has an output argument: f is kept as a
          // task, and x is handed to the output that carries its value
          const call = s.expr;
          const vt = valueTaskOf(curScope, call);
          if (vt) {
            const names = call.argNames ?? call.args.map(() => null);
            return cloneStmtIn(
              curScope,
              {
                type: 'taskcall',
                name: call.name,
                ...(call.path ? { path: call.path } : {}),
                args: [...call.args, lvalueToExpr(s.lv)],
                ...(call.omitted ? { omitted: [...call.omitted, false] } : {}),
                argNames: [...names, vt.result!],
                loc: s.loc,
              },
              locals,
              activeFn,
              loopDepth,
              routineKind,
            );
          }
        }
        const unpackedStmt = tryExpandUnpackedPatternAssign(
          curScope,
          s.type,
          s.lv,
          s.expr,
          s.loc,
          locals,
        );
        if (unpackedStmt) return unpackedStmt;
        if (s.type === 'ba') {
          const lowered = lowerAssignWithHoist(curScope, s, s.loc, locals, activeFn);
          const baNode: RtStmt = {
            type: 'ba',
            lv: lowered.lv as never,
            expr: lowered.expr,
            loc: s.loc,
          };
          return lowered.pre.length > 0
            ? { type: 'block', stmts: [...lowered.pre, baNode] }
            : baNode;
        }
        const pair = lowerAssignPair(curScope, s.lv, s.expr, locals);
        return {
          ...s,
          lv: pair.lv as never,
          expr: pair.expr,
        };
      }
    }
    throw new Error('cannot elaborate statement: ' + (s as { type?: string })?.type);
  }

  function hasNonzeroDelay(st: RtStmt | null, seenTasks = new Set<string>()): boolean {
    if (!st) return false;
    switch (st.type) {
      case 'delay':
        return st.n > 0 || !!st.expr || hasNonzeroDelay(st.stmt, seenTasks);
      case 'event':
      case 'wait':
        return true;
      case 'block':
        return st.stmts.some((x) => hasNonzeroDelay(x, seenTasks));
      case 'if':
        return hasNonzeroDelay(st.then, seenTasks) || hasNonzeroDelay(st.else, seenTasks);
      case 'case':
        return st.items.some((it) => hasNonzeroDelay(it.body, seenTasks));
      case 'for':
      case 'while':
      case 'dowhile':
      case 'repeat':
      case 'forever':
        return hasNonzeroDelay(st.body, seenTasks);
      case 'taskcall': {
        if (st.isFnCall || seenTasks.has(st.name)) return false;
        seenTasks.add(st.name);
        const task = out.tasks?.get(st.name);
        return task ? hasNonzeroDelay(task.body, seenTasks) : false;
      }
      default:
        return false;
    }
  }

  function unwrapSignedSysRead(e: RtExpr): RtExpr {
    if (e.type === 'sys' && e.name === 'signed' && e.args?.length === 1) {
      return e.args[0];
    }
    return e;
  }

  function connect(conns: Conn[], ports: PortInfo[], instName: string): void {
    const named = conns.some((c) => c.name !== null || c.wildcard);
    if (named && conns.some((c) => c.name === null && !c.wildcard))
      throw new Error(`mixed named and positional connections on ${instName}`);
    const pairs: { port: PortInfo; expr: Expr | null }[] = [];
    if (named) {
      const seen = new Set<string>();
      let hasWildcard = false;
      for (const c of conns) {
        if (c.wildcard) {
          if (hasWildcard) throw new Error(`duplicate .* connection on ${instName}`);
          hasWildcard = true;
          continue;
        }
        const port = ports.find((p) => p.name === c.name);
        if (!port) throw new Error(`no port .${c.name} on ${instName}`);
        if (seen.has(port.name)) {
          throw new Error(`duplicate connection to port .${port.name} on ${instName}`);
        }
        seen.add(port.name);
        if (c.implicit) {
          const existing = tryResolveExistingIn(scope, { name: port.name });
          if (!existing || (existing.kind !== 'sig' && existing.kind !== 'param')) {
            throw new Error(
              `implicit port connection .${port.name} on ${instName} has no matching declaration in parent scope`,
            );
          }
          pairs.push({ port, expr: { type: 'id', name: port.name } });
        } else {
          pairs.push({ port, expr: c.expr });
        }
      }
      if (hasWildcard) {
        for (const port of ports) {
          if (seen.has(port.name)) continue;
          const existing = tryResolveExistingIn(scope, { name: port.name });
          if (!existing || (existing.kind !== 'sig' && existing.kind !== 'param')) {
            if (port.dir === 'input' && port.hasDefault) continue;
            throw new Error(
              `wildcard port connection .* on ${instName}: no matching declaration '${port.name}' in parent scope`,
            );
          }
          pairs.push({ port, expr: { type: 'id', name: port.name } });
        }
      }
    } else {
      if (conns.length > ports.length) throw new Error(`too many connections on ${instName}`);
      conns.forEach((c, i) => pairs.push({ port: ports[i], expr: c.expr }));
    }
    // an output or inout port drives what it is connected to
    const refuseDrivenInputs = (lv: LValue | null): void => {
      if (!lv) return;
      if (lv.parts) return lv.parts.forEach(refuseDrivenInputs);
      refuseModportInputWrite(lv.name, tryResolveChain(scope, lv, undefined, false)?.modport);
    };
    for (const { port, expr } of pairs) {
      if (!expr) continue;
      if (port.dir !== 'input') refuseDrivenInputs(exprToLValue(expr));
      if (port.dir === 'inout') {
        const cloned = cloneExprIn(scope, expr, undefined, port.typeInfo);
        if (cloned.type !== 'id')
          throw new Error(`inout port .${port.name} must connect to a plain signal`);
        const parent = out.signals.get(cloned.name)!;
        const child = out.signals.get(port.flat)!;
        parent.width = Math.max(parent.width, child.width);
        initPlanes(parent);
        parent.signed = parent.signed || child.signed;
        out.signals.set(port.flat, parent);
        out.aliases.set(port.flat, parent.name);
        continue;
      }
      const cloned = cloneExprIn(scope, expr, undefined, port.typeInfo);
      if (port.dir === 'input') {
        out.assigns.push({ lv: { name: port.flat, sel: null }, expr: cloned });
      } else {
        const target = unwrapSignedSysRead(cloned);
        if (target.type === 'id') {
          out.assigns.push({
            lv: { name: target.name, sel: null },
            expr: { type: 'id', name: port.flat },
          });
        } else if (target.type === 'sel') {
          out.assigns.push({
            lv: { name: target.name, sel: target.sel },
            expr: { type: 'id', name: port.flat },
          });
        } else if (target.type === 'memread') {
          out.assigns.push({
            lv: { name: target.name, sel: { type: 'bit', idx: target.idx as Expr }, mem: true },
            expr: { type: 'id', name: port.flat },
          });
        } else {
          throw new Error(`output port .${port.name} must connect to a signal`);
        }
      }
    }
  }

  if (defaultsOnly) {
    for (const act of scope.actions) {
      if (act.kind === 'fnBody') {
        for (const inp of act.fn.inputs) {
          if (inp.rawDefault) {
            inp.defaultExpr = cloneExprIn(
              scope,
              inp.rawDefault,
              undefined,
              inp.typeInfo as ResolvedTypeInfo | undefined,
            );
          }
        }
      } else if (act.kind === 'taskDefaults') {
        for (const p of act.task.ports) {
          if (p.rawDefault) {
            p.defaultExpr = cloneExprIn(
              scope,
              p.rawDefault,
              undefined,
              p.typeInfo as ResolvedTypeInfo | undefined,
            );
          }
        }
      } else if (act.kind === 'child') {
        elaboratePass2(act.scope, rootScope, out, procBlockScopes, true);
      }
    }
    return;
  }

  // Elaborate function and task bodies in this scope first, then remaining items and child scopes.
  for (const act of scope.actions) {
    if (act.kind === 'fnBody') {
      act.fn.body = cloneStmtIn(
        scope,
        act.body,
        act.locals,
        act.fn,
        0,
        act.fn.isVoid ? 'voidFn' : 'fn',
      );
    } else if (act.kind === 'taskBody') {
      act.task.body = cloneStmtIn(scope, act.body, undefined, undefined, 0, 'task');
    }
  }

  for (const act of scope.actions) {
    switch (act.kind) {
      case 'fnBody':
      case 'taskDefaults':
      case 'taskBody':
        break;
      case 'gate': {
        const g = act.item;
        const ins = g.ins.map((e) => cloneExprIn(scope, e));
        if (g.gate === 'buf' || g.gate === 'not') {
          const expr: RtExpr =
            g.gate === 'buf' ? ins[0] : ({ type: 'un', op: '~', e: ins[0] } as RtExpr);
          for (const outLv of g.outs) {
            out.assigns.push({ lv: cloneLValueIn(scope, outLv), expr });
          }
        } else {
          const op =
            g.gate === 'and' || g.gate === 'nand'
              ? '&'
              : g.gate === 'or' || g.gate === 'nor'
                ? '|'
                : '^';
          let expr: RtExpr = ins[0];
          for (let i = 1; i < ins.length; i++) {
            expr = { type: 'bin', op, l: expr, r: ins[i] } as RtExpr;
          }
          if (g.gate === 'nand' || g.gate === 'nor' || g.gate === 'xnor') {
            expr = { type: 'un', op: '~', e: expr } as RtExpr;
          }
          out.assigns.push({ lv: cloneLValueIn(scope, g.outs[0]), expr });
        }
        break;
      }
      case 'declInit':
        elaborateDeclInitInScope(scope, act);
        break;
      case 'assign': {
        out.assigns.push(lowerAssignPair(scope, act.lv, act.expr));
        break;
      }
      case 'always': {
        const item = act.item;
        const body = cloneStmtIn(scope, item.body);
        if (item.sens === null) {
          if (!hasNonzeroDelay(body))
            throw new Error('free-running always must contain a nonzero # delay');
          out.processes.push({ kind: 'freerun', sens: [], body });
        } else if (item.sens === '*') {
          if (item.sv === 'ff')
            throw new Error('always_ff needs an edge (posedge/negedge) in its sensitivity list');
          out.processes.push({
            kind: 'comb',
            sens: [],
            ...(item.sv ? { sv: item.sv } : {}),
            body,
          });
        } else {
          const hasEdge = item.sens.some((s: SensItem) => s.edge !== null);
          const allEdge = item.sens.every((s: SensItem) => s.edge !== null);
          if (hasEdge && !allEdge)
            throw new Error('mixed edge and level sensitivity is not supported');
          if (item.sv === 'ff' && !hasEdge)
            throw new Error('always_ff needs an edge (posedge/negedge) in its sensitivity list');
          const sens = item.sens.map((s: SensItem) => resolveSensIn(scope, s));
          out.processes.push({
            kind: hasEdge ? 'edge' : 'comb',
            sens,
            ...(item.sv ? { sv: item.sv } : {}),
            body,
          });
        }
        break;
      }
      case 'initial':
        out.processes.push({ kind: 'initial', sens: [], body: cloneStmtIn(scope, act.item.body) });
        break;
      case 'conn':
        connect(act.conns, act.ports, act.instName);
        break;
      case 'child':
        elaboratePass2(act.scope, rootScope, out, procBlockScopes, false);
        break;
    }
  }
}

/** Collect flat signal/memory names read by an elaborated expression/statement. */
export function collectReads(
  node: RtExpr | RtStmt | null,
  design: Design,
  into: Set<string>,
  skip?: Set<string>,
): Set<string> {
  const seenFns = new Set<string>();
  const seenTasks = new Set<string>();
  const walkLValueReads = (lv: RtLValue, locals?: Set<string>): void => {
    if (lv.parts) {
      for (const p of lv.parts) walkLValueReads(p, locals);
      return;
    }
    const sel = lv.sel;
    if (sel) {
      if (sel.type === 'bit') walkExpr(sel.idx, locals);
      else if (sel.type === 'part') {
        walkExpr(sel.msb, locals);
        walkExpr(sel.lsb, locals);
      } else {
        walkExpr((sel as { base: RtExpr }).base, locals);
      }
    }
    if (lv.memSlice) {
      walkExpr(lv.memSlice.lsb, locals);
    }
  };
  const walkExpr = (e: RtExpr | Expr | null | undefined, locals?: Set<string>): void => {
    if (!e || typeof e !== 'object') return;
    switch (e.type) {
      case 'id':
        if (!locals?.has(e.name) && !skip?.has(e.name)) into.add(e.name);
        return;
      case 'sel':
        if (!locals?.has(e.name) && !skip?.has(e.name)) into.add(e.name);
        if (e.sel.type === 'bit') walkExpr(e.sel.idx, locals);
        else if (e.sel.type === 'part') {
          walkExpr(e.sel.msb, locals);
          walkExpr(e.sel.lsb, locals);
        } else {
          walkExpr((e.sel as { base: RtExpr }).base, locals);
        }
        return;
      case 'memread':
        if (!locals?.has(e.name) && !skip?.has(e.name)) into.add(e.name);
        walkExpr((e as { idx: RtExpr }).idx, locals);
        return;
      case 'cast':
        walkExpr(e.expr, locals);
        return;
      case 'un':
        walkExpr(e.e, locals);
        return;
      case 'bin':
        walkExpr(e.l, locals);
        walkExpr(e.r, locals);
        return;
      case 'cond':
        walkExpr(e.c, locals);
        walkExpr(e.t, locals);
        walkExpr(e.f, locals);
        return;
      case 'concat':
        e.parts.forEach((p) => walkExpr(p, locals));
        return;
      case 'call': {
        e.args.forEach((a) => walkExpr(a, locals));
        if (!seenFns.has(e.name)) {
          seenFns.add(e.name);
          const fn = design.functions.get(e.name);
          if (fn) {
            const fnLocals = new Set([
              fn.name,
              ...fn.inputs.map((i) => i.name),
              ...(fn.locals?.map((l) => l.name) ?? []),
              ...(fn.localMems ?? []),
            ]);
            for (const l of fn.locals ?? []) {
              if (l.init) walkExpr(l.init, fnLocals);
            }
            walkStmt(fn.body, fnLocals);
          }
        }
        return;
      }
      case 'sys':
        e.args?.forEach((a) => walkExpr(a, locals));
        return;
    }
  };
  const walkStmt = (s: RtStmt | null, locals?: Set<string>): Set<string> => {
    const empty = new Set<string>();
    if (!s) return empty;
    switch (s.type) {
      case 'block': {
        const cur = new Set(locals);
        const def = new Set<string>();
        for (const st of s.stmts) {
          const w = walkStmt(st, cur);
          for (const name of w) {
            cur.add(name);
            def.add(name);
          }
        }
        return def;
      }
      case 'if': {
        walkExpr(s.cond, locals);
        const wt = walkStmt(s.then, locals);
        const we = s.else ? walkStmt(s.else, locals) : empty;
        const both = new Set<string>();
        if (s.else) {
          for (const name of wt) if (we.has(name)) both.add(name);
        }
        return both;
      }
      case 'case': {
        walkExpr(s.subject, locals);
        let hasDefault = false;
        let common: Set<string> | null = null;
        for (const it of s.items) {
          it.exprs?.forEach((e) => walkExpr(e, locals));
          if (!it.exprs || it.exprs.length === 0) hasDefault = true;
          const wi = walkStmt(it.body, locals);
          if (common === null) {
            common = new Set(wi);
          } else {
            for (const name of [...common]) if (!wi.has(name)) common.delete(name);
          }
        }
        return hasDefault && common ? common : empty;
      }
      case 'for': {
        const initLv = s.init.lv as RtLValue;
        walkLValueReads(initLv, locals);
        walkExpr(s.init.expr, locals);
        const cur = new Set(locals);
        const def = new Set<string>();
        if (!initLv.parts && !initLv.mem && !initLv.sel) {
          cur.add(initLv.name);
          def.add(initLv.name);
        }
        walkExpr(s.cond, cur);
        s.stepPre?.forEach((sp) => walkStmt(sp, cur));
        walkLValueReads(s.step.lv as RtLValue, cur);
        walkExpr(s.step.expr, cur);
        walkStmt(s.body, cur);
        return def;
      }
      case 'while':
        walkExpr(s.cond, locals);
        walkStmt(s.body, locals);
        return empty;
      case 'dowhile': {
        const wb = walkStmt(s.body, locals);
        const cur = new Set(locals);
        for (const name of wb) cur.add(name);
        walkExpr(s.cond, cur);
        return wb;
      }
      case 'repeat':
        walkExpr(s.count, locals);
        walkStmt(s.body, locals);
        return empty;
      case 'forever':
        walkStmt(s.body, locals);
        return empty;
      case 'return':
        if (s.expr) walkExpr(s.expr, locals);
        return empty;
      case 'event':
        if (s.sens !== '*') {
          for (const si of s.sens) {
            if (!locals?.has(si.sig) && !skip?.has(si.sig)) into.add(si.sig);
          }
        }
        walkStmt(s.stmt, locals);
        return empty;
      case 'wait':
        walkExpr(s.cond, locals);
        walkStmt(s.stmt, locals);
        return empty;
      case 'taskcall': {
        s.args.forEach((a) => walkExpr(a, locals));
        if (s.isFnCall) {
          if (!seenFns.has(s.name)) {
            seenFns.add(s.name);
            const fn = design.functions.get(s.name);
            if (fn) {
              const fnLocals = new Set([
                fn.name,
                ...fn.inputs.map((i) => i.name),
                ...(fn.locals?.map((l) => l.name) ?? []),
                ...(fn.localMems ?? []),
              ]);
              for (const l of fn.locals ?? []) {
                if (l.init) walkExpr(l.init, fnLocals);
              }
              walkStmt(fn.body, fnLocals);
            }
          }
          return empty;
        }
        const outLvs = (s as TaskCall & { outLvs?: (RtLValue | null)[] }).outLvs;
        outLvs?.forEach((lv) => {
          if (lv) walkLValueReads(lv, locals);
        });
        if (!seenTasks.has(s.name)) {
          seenTasks.add(s.name);
          const task = design.tasks?.get(s.name);
          if (task) walkStmt(task.body);
        }
        return empty;
      }
      case 'delay':
        if (s.expr) walkExpr(s.expr, locals);
        walkStmt(s.stmt, locals);
        return empty;
      case 'syscall':
        s.args.forEach((a) => {
          if ((a as Str).type !== 'str') walkExpr(a as Expr, locals);
        });
        return empty;
      case 'nba': {
        walkExpr(s.expr, locals);
        walkLValueReads(s.lv as RtLValue, locals);
        return empty;
      }
      case 'ba': {
        walkExpr(s.expr, locals);
        const lv = s.lv as RtLValue;
        walkLValueReads(lv, locals);
        if (!lv.parts && !lv.mem && !lv.sel) return new Set([lv.name]);
        return empty;
      }
    }
    return empty;
  };
  if (node && 'type' in (node as object)) {
    const t = (node as { type: string }).type;
    if (
      [
        'block',
        'if',
        'case',
        'for',
        'while',
        'dowhile',
        'repeat',
        'forever',
        'break',
        'continue',
        'return',
        'event',
        'wait',
        'taskcall',
        'delay',
        'syscall',
        'nba',
        'ba',
      ].includes(t)
    )
      walkStmt(node as RtStmt);
    else walkExpr(node as RtExpr);
  }
  return into;
}

export function collectLValueWrites(
  lv: RtLValue,
  into: Set<string>,
  skipLocals?: Set<string>,
): void {
  if (lv.parts) {
    for (const p of lv.parts) collectLValueWrites(p, into, skipLocals);
    return;
  }
  if (lv.name && !skipLocals?.has(lv.name)) into.add(lv.name);
}

/** Collect flat signal names written (BA or NBA, including inside called tasks/functions) by an elaborated statement. */
export function collectWrites(
  s: RtStmt | null,
  into: Set<string>,
  design?: Design,
  seenTasks = new Set<string>(),
  skipLocals?: Set<string>,
): Set<string> {
  if (!s) return into;
  switch (s.type) {
    case 'block':
      s.stmts.forEach((st) => collectWrites(st, into, design, seenTasks, skipLocals));
      break;
    case 'if':
      collectWrites(s.then, into, design, seenTasks, skipLocals);
      collectWrites(s.else, into, design, seenTasks, skipLocals);
      break;
    case 'case':
      s.items.forEach((it) => collectWrites(it.body, into, design, seenTasks, skipLocals));
      break;
    case 'for':
      collectLValueWrites(s.init.lv as RtLValue, into, skipLocals);
      s.stepPre?.forEach((sp) => collectWrites(sp, into, design, seenTasks, skipLocals));
      collectLValueWrites(s.step.lv as RtLValue, into, skipLocals);
      collectWrites(s.body, into, design, seenTasks, skipLocals);
      break;
    case 'while':
    case 'dowhile':
    case 'repeat':
    case 'forever':
      collectWrites(s.body, into, design, seenTasks, skipLocals);
      break;
    case 'taskcall': {
      if (s.isFnCall) {
        const fnKey = `fn:${s.name}`;
        if (design && !seenTasks.has(fnKey)) {
          seenTasks.add(fnKey);
          const fn = design.functions.get(s.name);
          if (fn) {
            const fnLocals = new Set([
              fn.name,
              ...fn.inputs.map((i) => i.name),
              ...(fn.locals?.map((l) => l.name) ?? []),
              ...(fn.localMems ?? []),
            ]);
            collectWrites(fn.body, into, design, seenTasks, fnLocals);
          }
        }
        break;
      }
      const outLvs = (s as TaskCall & { outLvs?: (RtLValue | null)[] }).outLvs;
      outLvs?.forEach((lv) => {
        if (lv) collectLValueWrites(lv, into, skipLocals);
      });
      if (design && !seenTasks.has(s.name)) {
        seenTasks.add(s.name);
        const task = design.tasks?.get(s.name);
        if (task) collectWrites(task.body, into, design, seenTasks);
      }
      break;
    }
    case 'delay':
    case 'event':
    case 'wait':
      collectWrites(s.stmt, into, design, seenTasks, skipLocals);
      break;
    case 'nba':
    case 'ba':
      collectLValueWrites(s.lv as RtLValue, into, skipLocals);
      break;
  }
  return into;
}
