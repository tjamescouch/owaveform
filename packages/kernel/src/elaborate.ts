/*
 * Elaboration: flatten a parsed design into a single runtime Design while
 * preserving full lexical generate/procedural-block scoping (F160) and
 * two-pass hierarchical name resolution (F162).
 *
 * Pass 1 builds the lexical/hierarchical scope tree (`LexScope`): evaluates
 * module parameters (including typed parameters and `parameter type`), enum
 * constants, and generate constructs (`genif` / `genfor`, numbered per
 * IEEE 1364-2005 §12.4.3), instantiates child modules, creates lexical scopes
 * for named/declaration-bearing procedural blocks, and declares all ports,
 * signals, memories, tasks, and function headers.
 *
 * Pass 2 elaborates function bodies, declaration initializers, continuous
 * assignments, processes, casts, array/bit query system functions, and port
 * connections across the completed scope tree.
 */
import type {
  Always,
  Block,
  BlockDeclItem,
  Conn,
  Decl,
  Design as AstDesign,
  EnumTypeSpec,
  Expr,
  GateInst,
  GenBody,
  GenIf,
  GenItem,
  HierSeg,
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
  TypeSpec,
} from '@owaveform/grammar';
import type { Design, RtExpr, RtFunction, RtLValue, RtStmt, RtTask, Signal } from './types.js';
import {
  builtinTypeInfo,
  constPosition,
  constToNum,
  evalArrayQueryFromDims,
  evalConstant,
  intKindProps,
  isPure2StateConst,
  resolveCastTargetInEnv,
  resolveTypeSpecInEnv,
  SIZED,
  storeParam,
  strToNum,
  substConstExpr,
  substConstTypeSpec,
  type ConstEnv,
  type Constant,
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
  | { kind: 'mem'; flat: string }
  | { kind: 'fn'; flat: string }
  | { kind: 'task'; flat: string }
  | { kind: 'mem2d'; flat: string; base0: number; size0: number; base1: number; size1: number };

/** The names local to a function body: its arguments, block locals, and return variable. */
type Locals = Map<
  string,
  { slot?: string; width: number; lsb: number; signed?: boolean; twoState?: boolean }
>;

interface PortInfo {
  name: string;
  dir: 'input' | 'output' | 'inout';
  flat: string;
  hasDefault?: boolean;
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
  kind: 'module' | 'gen';
  modName?: string;
  path: string;
  /** Enclosing lexical scope within the same module (`null` across module boundaries). */
  lexicalParent: LexScope | null;
  /** Child module instances, generate blocks, tasks, and named procedural blocks. */
  children: Map<string, LexScope>;
  params: Map<string, ParamEntry>;
  paramEnv: ConstEnv;
  typedefs: Map<string, TypeSpec>;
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
class LexicalParamEnv {
  constructor(private readonly scope: LexScope) {}

  get(key: string): ParamEntry | undefined {
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      const p = s.params.get(key);
      if (p !== undefined) return p;
      if (s.names.has(key)) return undefined;
    }
    return undefined;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  resolveType = (name: string): ResolvedTypeInfo | undefined => {
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      const ts = s.typedefs.get(name);
      if (ts !== undefined) {
        return resolveTypeSpecInEnv(ts, s.paramEnv);
      }
    }
    return undefined;
  };

  resolveDims = (name: string): ResolvedDimsInfo | undefined => {
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      const d = s.dims.get(name);
      if (d !== undefined) return d;
    }
    return undefined;
  };

  get size(): number {
    let total = 0;
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      total += s.params.size + s.typedefs.size;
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
    get size() {
      return base.size + 1;
    },
  } as unknown as ConstEnv;
}

function createScope(
  kind: 'module' | 'gen',
  path: string,
  lexicalParent: LexScope | null,
  modName?: string,
): LexScope {
  const scope: LexScope = {
    kind,
    ...(modName ? { modName } : {}),
    path,
    lexicalParent,
    children: new Map(),
    params: new Map(),
    paramEnv: new Map(),
    typedefs: new Map(),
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

function enclosingModuleScope(scope: LexScope): LexScope {
  let cur = scope;
  while (cur.lexicalParent !== null) cur = cur.lexicalParent;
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
  for (let s: LexScope | null = scope; s !== null; s = s.lexicalParent) {
    const t = s.typedefs.get(name);
    if (t !== undefined) return { spec: t, owner: s };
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
      ast.modules.filter((m) => !instantiated.has(m.name)).at(-1) ??
      ast.modules.at(-1);
  if (!top) throw new Error('no module to elaborate' + (topName ? `: ${topName}` : ''));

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

  const procBlockScopes = new WeakMap<Block, LexScope>();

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
  );
  // Pass 2a: elaborate default subroutine argument expressions in their declaring scopes.
  elaboratePass2(rootScope, rootScope, out, procBlockScopes, true);
  // Pass 2b: elaborate function bodies, initializers, assigns, processes, and connections.
  elaboratePass2(rootScope, rootScope, out, procBlockScopes, false);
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
 * (`bit`, `byte`, `shortint`, `int`, `longint`) start at 0 instead. */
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
): void {
  const flat = flatName(scope.path, name);
  const k = kind === 'logic' || kind === 'bit' ? 'reg' : kind;
  declareSignal(out, flat, dir, k, width, signed, twoState || kind === 'bit');
  if (!scope.names.has(name)) scope.names.set(name, { kind: 'sig', flat });
  if (packedDims) {
    scope.dims.set(name, { dims: packedDims, unpacked: 0 });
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
      enum: en,
    });
    prev = m.name;
  }
}

function evalParamDefInScope(scope: LexScope, def: ParamDef, ovExpr?: Expr): void {
  if (def.dataType) {
    const info = resolveTypeSpecInEnv(def.dataType, scope.paramEnv);
    const c: Constant =
      ovExpr !== undefined
        ? storeParam(ovExpr, new Map(), {
            rangeWidth: info.width,
            declSigned: info.signed,
            twoState: info.twoState,
          })
        : storeParam(def.value, scope.paramEnv, {
            rangeWidth: info.width,
            declSigned: info.signed,
            twoState: info.twoState,
          });
    scope.params.set(def.name, { c, lsb: info.lsb });
    scope.dims.set(def.name, { dims: info.dims, unpacked: 0 });
    return;
  }

  let rangeWidth: number | null = null;
  let paramLsb: number | null = 0;
  let dims: DimBounds[] | undefined;
  if (def.range != null) {
    // Parameters accept ascending ranges: `[0:7]` is 8 bits with `lsb = null` (F22, F154)
    const msb = constPosition(evalConstant(def.range.msb, scope.paramEnv));
    const lsb = constPosition(evalConstant(def.range.lsb, scope.paramEnv));
    rangeWidth = Math.abs(msb - lsb) + 1;
    paramLsb = lsb <= msb ? lsb : null;
    dims = [{ left: msb, right: lsb }];
  } else if (def.enum != null) {
    rangeWidth = def.enum.width;
    if (rangeWidth != null) dims = [{ left: rangeWidth - 1, right: 0 }];
  }
  const declSigned = def.enum ? def.enum.signed : !!def.signed;
  const twoState = def.enum ? def.enum.twoState : false;
  const c: Constant =
    ovExpr !== undefined
      ? storeParam(ovExpr, new Map(), { rangeWidth, declSigned, twoState })
      : storeParam(def.value, scope.paramEnv, { rangeWidth, declSigned, twoState });
  scope.params.set(def.name, { c, lsb: paramLsb });
  scope.dims.set(def.name, {
    dims: dims ?? [{ left: c.width - 1, right: 0 }],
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
    signed?: boolean;
    range: Range | null;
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
} {
  if (opts.tname) {
    const found = findTypedef(scope, opts.tname);
    const builtin = !found ? builtinTypeInfo(opts.tname) : undefined;
    if (!found && !builtin) {
      throw new Error(
        `unknown type '${opts.tname}'${declNames ? ` in the declaration of ${declNames.join(', ')}` : ''}`,
      );
    }
    const resolved = resolveTypeSpecInEnv(
      { t: 'ref', name: opts.tname, ...(opts.range ? { range: opts.range } : {}) },
      scope.paramEnv,
    );
    if (resolved.width > 1024) throw new Error('signal widths > 1024 are not supported');
    return {
      width: resolved.width,
      lsb: resolved.lsb,
      signed: resolved.signed,
      twoState: resolved.twoState,
      netOrRegKind: resolved.twoState ? 'bit' : 'reg',
      hasExplicitRange: resolved.width > 1 || resolved.lsb !== 0 || !!opts.range,
      dims: resolved.dims,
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
      hasExplicitRange: !!opts.enumSpec.base?.range,
      dims: resolved.dims,
    };
  }
  if (isIntKind(opts.kind)) {
    const p = intKindProps(opts.kind);
    return {
      width: p.width,
      lsb: 0,
      signed: opts.signed ?? true,
      twoState: p.twoState,
      netOrRegKind: 'reg',
      hasExplicitRange: false,
      dims: [{ left: p.width - 1, right: 0 }],
    };
  }
  const vec = vectorInScope(scope, opts.range);
  const twoState = opts.kind === 'bit';
  return {
    width: vec.width,
    lsb: vec.lsb,
    signed: !!opts.signed,
    twoState,
    netOrRegKind: opts.kind as 'wire' | 'reg' | 'logic' | 'bit' | null,
    hasExplicitRange: !!opts.range,
    dims: opts.range
      ? [{ left: vec.lsb + vec.width - 1, right: vec.lsb }]
      : [{ left: 0, right: 0 }],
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
  procBlockScopes: WeakMap<Block, LexScope>,
  instLoc?: Loc,
): { scope: LexScope; ports: PortInfo[] } {
  if (stack.has(mod.name)) {
    throw errWithLoc('recursive instantiation of module ' + mod.name, instLoc);
  }
  const nextStack = new Set(stack).add(mod.name);
  const modScope = createScope('module', path, null, mod.name);

  // Evaluate header parameters, top-level module parameters/localparams, type
  // parameters, and top-level enum constants in exact declaration order.
  for (const p of mod.params) {
    if (p.isType) {
      const spec = typeOverrides.get(p.name) ?? p.defaultType!;
      modScope.typedefs.set(p.name, spec);
      if (spec.t === 'enum') {
        const enumDefs: ParamDef[] = [];
        collectEnumDefs(spec, enumDefs);
        for (const d of enumDefs) evalParamDefInScope(modScope, d);
      }
    } else {
      evalParamDefInScope(
        modScope,
        {
          name: p.name,
          value: p.value,
          overridable: true,
          range: p.range ?? null,
          signed: p.signed,
          dataType: p.dataType,
        },
        valueOverrides.get(p.name),
      );
    }
  }

  for (const item of mod.items) {
    if (item.type === 'paramdecl') {
      if (item.isType && item.typeParams) {
        for (const tp of item.typeParams) {
          const spec =
            item.kind === 'parameter' && typeOverrides.has(tp.name)
              ? typeOverrides.get(tp.name)!
              : tp.spec;
          modScope.typedefs.set(tp.name, spec);
        }
      } else {
        for (const p of item.params) {
          evalParamDefInScope(
            modScope,
            {
              name: p.name,
              value: p.value,
              overridable: item.kind === 'parameter',
              range: item.range,
              signed: item.signed,
              dataType: item.dataType,
            },
            item.kind === 'parameter' ? valueOverrides.get(p.name) : undefined,
          );
        }
      }
    } else if (item.type === 'typedef') {
      modScope.typedefs.set(item.name, item.base);
      if (item.base.t === 'enum') {
        const enumDefs: ParamDef[] = [];
        collectEnumDefs(item.base, enumDefs);
        for (const d of enumDefs) evalParamDefInScope(modScope, d);
      }
    } else if (item.type === 'decl' && item.kind === 'enum' && item.enum) {
      const enumDefs: ParamDef[] = [];
      collectEnumDefs(item.enum, enumDefs);
      for (const d of enumDefs) evalParamDefInScope(modScope, d);
    }
  }

  // Declare module ports in declaration order.
  let prevAnsi: (typeof mod.ports)[number] | null = null;
  for (const p of mod.ports) {
    const eff = p.type === 'ansi' ? p : prevAnsi;
    if (p.type === 'ansi') prevAnsi = p;
    if (eff && eff.type === 'ansi') {
      const info = resolveBaseInfoForDecl(modScope, {
        kind: eff.kind,
        tname: eff.tname,
        signed: eff.signed,
        range: eff.range,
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
  elaborateItemsPass1(mod.items, modScope, modules, out, nextStack, procBlockScopes, true);

  const ports: PortInfo[] = mod.ports.map((p) => {
    const name = p.name;
    const flat = modScope.names.get(name)?.flat ?? flatName(path, name);
    const sig = out.signals.get(flat);
    const dir = sig?.dir;
    if (!dir) throw new Error(`port ${name} of ${mod.name} has no direction`);
    const hasDefault = !!(p.type === 'ansi' && p.init);
    return { name, dir, flat, ...(hasDefault ? { hasDefault: true } : {}) };
  });

  return { scope: modScope, ports };
}

function elaborateDeclPass1(item: Decl, scope: LexScope, out: Design): void {
  const info = resolveBaseInfoForDecl(
    scope,
    {
      kind: item.kind,
      tname: item.tname,
      signed: item.signed,
      range: item.range,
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
      scope.names.set(n, { kind: 'mem2d', flat, base0, size0, base1, size1 });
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
      scope.names.set(n, { kind: 'mem', flat });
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
      );
    }
  });

  for (const di of item.inits ?? []) {
    if (di.init) {
      const isWire =
        item.kind === 'wire' || (item.kind === null && !item.tname && item.dir !== 'output');
      scope.actions.push({ kind: 'declInit', name: di.name, isWire, expr: di.init });
    }
  }
}

function elaborateBlockLocalItemPass1(item: BlockDeclItem, scope: LexScope, out: Design): void {
  switch (item.type) {
    case 'paramdecl':
      if (item.isType && item.typeParams) {
        for (const tp of item.typeParams) scope.typedefs.set(tp.name, tp.spec);
      } else {
        for (const p of item.params) {
          evalParamDefInScope(scope, {
            name: p.name,
            value: p.value,
            overridable: false,
            range: item.range,
            signed: item.signed,
            dataType: item.dataType,
          });
        }
      }
      break;
    case 'typedef':
      scope.typedefs.set(item.name, item.base);
      if (item.base.t === 'enum') {
        const enumDefs: ParamDef[] = [];
        collectEnumDefs(item.base, enumDefs);
        for (const d of enumDefs) evalParamDefInScope(scope, d);
      }
      break;
    case 'typeddecl':
      elaborateDeclPass1(
        {
          type: 'decl',
          dir: null,
          kind: null,
          tname: item.tname,
          range: null,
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
        const enumDefs: ParamDef[] = [];
        collectEnumDefs(item.enum, enumDefs);
        for (const d of enumDefs) evalParamDefInScope(scope, d);
      }
      elaborateDeclPass1(item, scope, out);
      break;
  }
}

function scanProcStmtPass1(
  stmt: Stmt | null,
  scope: LexScope,
  out: Design,
  procBlockScopes: WeakMap<Block, LexScope>,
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
        procBlockScopes.set(stmt, blkScope);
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

function elaborateItemsPass1(
  items: GenItem[],
  scope: LexScope,
  modules: Map<string, Module>,
  out: Design,
  stack: Set<string>,
  procBlockScopes: WeakMap<Block, LexScope>,
  skipModuleTopParams: boolean,
): void {
  const enterGenBlock = (body: GenBody, seg: string): void => {
    const childScope = createScope('gen', flatName(scope.path, seg), scope);
    registerChildScope(scope, seg, childScope);
    elaborateItemsPass1(body.items, childScope, modules, out, stack, procBlockScopes, false);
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

  for (const item of items) {
    switch (item.type) {
      case 'genvar':
        for (const n of item.names) scope.genvars.add(n);
        break;

      case 'generate':
        elaborateItemsPass1(item.items, scope, modules, out, stack, procBlockScopes, false);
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
          );
          v = constPosition(evalConstant(item.step.expr, iterEnv)) | 0;
        }
        if (!done) throw new Error('generate for exceeds 1024 iterations');
        break;
      }

      case 'paramdecl': {
        if (!skipModuleTopParams) {
          if (item.isType && item.typeParams) {
            for (const tp of item.typeParams) scope.typedefs.set(tp.name, tp.spec);
          } else {
            for (const p of item.params) {
              evalParamDefInScope(scope, {
                name: p.name,
                value: p.value,
                overridable: false,
                range: item.range,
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
          if (item.base.t === 'enum') {
            const enumDefs: ParamDef[] = [];
            collectEnumDefs(item.base, enumDefs);
            for (const d of enumDefs) evalParamDefInScope(scope, d);
          }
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
            range: null,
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
        if (item.kind === 'enum' && item.enum && !skipModuleTopParams) {
          const enumDefs: ParamDef[] = [];
          collectEnumDefs(item.enum, enumDefs);
          for (const d of enumDefs) evalParamDefInScope(scope, d);
        }
        elaborateDeclPass1(item, scope, out);
        break;
      }

      case 'function': {
        const flat = flatName(scope.path, item.name);
        scope.names.set(item.name, { kind: 'fn', flat });
        const retInfo = item.isVoid
          ? { width: 1, lsb: 0, signed: false, twoState: true, dims: [] }
          : item.retType
            ? resolveTypeSpecInEnv(item.retType, scope.paramEnv)
            : {
                ...vectorInScope(scope, item.range),
                signed: !!item.signed,
                twoState: false,
                dims: [],
              };
        if (retInfo.width > 1024) throw new Error('signal widths > 1024 are not supported');
        const result = {
          width: retInfo.width,
          lsb: retInfo.lsb,
          ...(retInfo.signed ? { signed: true } : {}),
          ...(retInfo.twoState ? { twoState: true } : {}),
        };
        const inputEntries = item.inputs.map((inp) => {
          const inpInfo = inp.dataType
            ? resolveTypeSpecInEnv(inp.dataType, scope.paramEnv)
            : {
                ...vectorInScope(scope, inp.range),
                signed: !!inp.signed,
                twoState: false,
              };
          return {
            name: inp.name,
            width: inpInfo.width,
            lsb: inpInfo.lsb,
            ...(inpInfo.signed ? { signed: true } : {}),
            ...(inpInfo.twoState ? { twoState: true } : {}),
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
          inputs: inputEntries.map((e) => ({
            name: e.name,
            width: e.width,
            ...(e.signed ? { signed: true } : {}),
            ...(e.twoState ? { twoState: true } : {}),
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
        if (item.automatic) {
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
          const pInfo = p.dataType
            ? resolveTypeSpecInEnv(p.dataType, scope.paramEnv)
            : {
                ...vectorInScope(scope, p.range),
                signed: !!p.signed,
                twoState: false,
                dims: p.range
                  ? [
                      {
                        left:
                          vectorInScope(scope, p.range).lsb +
                          vectorInScope(scope, p.range).width -
                          1,
                        right: vectorInScope(scope, p.range).lsb,
                      },
                    ]
                  : [{ left: 0, right: 0 }],
              };
          declareInScope(
            taskScope,
            out,
            p.name,
            null,
            'reg',
            !!p.range || pInfo.width > 1 || pInfo.lsb !== 0,
            { width: pInfo.width, lsb: pInfo.lsb },
            pInfo.signed,
            pInfo.twoState,
            pInfo.dims,
          );
          ports.push({
            name: p.name,
            dir: p.dir,
            flat: flatName(flat, p.name),
            width: pInfo.width,
            ...(pInfo.signed ? { signed: true } : {}),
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
        const { scope: childScope, ports } = instantiatePass1(
          childMod,
          childPath,
          childValOverrides,
          childTypeOverrides,
          modules,
          out,
          stack,
          procBlockScopes,
          item.loc,
        );
        if (scope.children.has(item.inst)) {
          throw errWithLoc('duplicate scope name: ' + childPath, item.loc);
        }
        scope.children.set(item.inst, childScope);
        scope.actions.push({ kind: 'conn', conns: item.conns, ports, instName: item.inst });
        scope.actions.push({ kind: 'child', scope: childScope });
        break;
      }
    }
  }
}

type ResolvedRef =
  | { kind: 'local'; flat: string; lsb: number }
  | { kind: 'param'; entry: ParamEntry }
  | { kind: 'sig'; flat: string; lsb: number; dims?: ResolvedDimsInfo }
  | { kind: 'mem'; flat: string; dims?: ResolvedDimsInfo }
  | { kind: 'fn'; flat: string }
  | { kind: 'task'; flat: string }
  | {
      kind: 'mem2d';
      flat: string;
      base0: number;
      size0: number;
      base1: number;
      size1: number;
      dims?: ResolvedDimsInfo;
    };

interface RefLike {
  name: string;
  path?: HierSeg[];
}

function splitHierRef(
  scope: LexScope,
  ref: RefLike,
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
    cur = next;
  }

  const p = cur.params.get(leaf);
  if (p) return { kind: 'param', entry: p };
  const ent = cur.names.get(leaf);
  if (ent) {
    const dims = cur.dims.get(leaf);
    if (ent.kind === 'sig') return { ...ent, lsb: cur.lsb.get(leaf) ?? 0, dims };
    if (ent.kind === 'mem' || ent.kind === 'mem2d') return { ...ent, dims };
    return ent;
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

function elaboratePass2(
  scope: LexScope,
  rootScope: LexScope,
  out: Design,
  procBlockScopes: WeakMap<Block, LexScope>,
  defaultsOnly = false,
): void {
  const implicitDeclare = (curScope: LexScope, name: string): string => {
    declareInScope(curScope, out, name, null, 'wire', false, SCALAR);
    return curScope.names.get(name)!.flat;
  };

  const resolveIn = (curScope: LexScope, ref: RefLike, locals?: Locals): ResolvedRef => {
    if (!ref.path && !ref.name.includes('.')) {
      const local = locals?.get(ref.name);
      if (local) return { kind: 'local', flat: local.slot ?? ref.name, lsb: local.lsb };
      for (let s: LexScope | null = curScope; s !== null; s = s.lexicalParent) {
        const p = s.params.get(ref.name);
        if (p) return { kind: 'param', entry: p };
        const ent = s.names.get(ref.name);
        if (ent) {
          const dims = s.dims.get(ref.name);
          if (ent.kind === 'sig') return { ...ent, lsb: s.lsb.get(ref.name) ?? 0, dims };
          if (ent.kind === 'mem' || ent.kind === 'mem2d') return { ...ent, dims };
          return ent;
        }
      }
      return { kind: 'sig', flat: implicitDeclare(curScope, ref.name), lsb: 0 };
    }
    const hier = splitHierRef(curScope, ref)!;
    return resolveHierarchical(curScope, rootScope, hier.prefix, hier.leaf, hier.label);
  };

  const tryResolveExistingIn = (
    curScope: LexScope,
    ref: RefLike,
    locals?: Locals,
  ): ResolvedRef | null => {
    if (!ref.path && !ref.name.includes('.')) {
      const local = locals?.get(ref.name);
      if (local) return { kind: 'local', flat: local.slot ?? ref.name, lsb: local.lsb };
      for (let s: LexScope | null = curScope; s !== null; s = s.lexicalParent) {
        const p = s.params.get(ref.name);
        if (p) return { kind: 'param', entry: p };
        const ent = s.names.get(ref.name);
        if (ent) {
          const dims = s.dims.get(ref.name);
          if (ent.kind === 'sig') return { ...ent, lsb: s.lsb.get(ref.name) ?? 0, dims };
          if (ent.kind === 'mem' || ent.kind === 'mem2d') return { ...ent, dims };
          return ent;
        }
      }
      return null;
    }
    const hier = splitHierRef(curScope, ref)!;
    return resolveHierarchical(curScope, rootScope, hier.prefix, hier.leaf, hier.label);
  };

  const resolveFn = (curScope: LexScope, ref: RefLike): { kind: 'fn'; flat: string } => {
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
      if (s.params.has(ref.name)) break;
    }
    throw new Error('unknown function: ' + ref.name);
  };

  const resolveRoutine = (
    curScope: LexScope,
    ref: RefLike,
    voidCast?: boolean,
  ): { kind: 'fn' | 'task'; flat: string } => {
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
      if (s.params.has(ref.name)) break;
    }
    throw new Error(`unknown ${voidCast ? 'function' : 'task'}: ${ref.name}`);
  };

  const exprToLValue = (e: Expr): LValue | null => {
    if (e.type === 'id') return { name: e.name, path: e.path, sel: null };
    if (e.type === 'sel') return { name: e.name, path: e.path, sel: e.sel, sels: e.sels };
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

  function cloneSelIn(curScope: LexScope, sel: Select, lsb0: number, locals?: Locals): any {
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

  function makeSigned32Num(val: number): Expr {
    return constToNum({
      bits: BigInt.asUintN(32, BigInt(val)),
      width: 32,
      signed: true,
      sized: true,
    });
  }

  function resolveDimsForTarget(curScope: LexScope, arg: Expr, locals?: Locals): ResolvedDimsInfo {
    if (arg.type === 'id') {
      const r = tryResolveExistingIn(curScope, arg, locals);
      if (r) {
        if (r.kind === 'local') {
          const loc = locals!.get(arg.name)!;
          return { dims: [{ left: loc.lsb + loc.width - 1, right: loc.lsb }], unpacked: 0 };
        }
        if (r.kind === 'param') {
          const lsb = r.entry.lsb ?? 0;
          return { dims: [{ left: lsb + r.entry.c.width - 1, right: lsb }], unpacked: 0 };
        }
        if ((r.kind === 'sig' || r.kind === 'mem' || r.kind === 'mem2d') && r.dims) {
          return r.dims;
        }
        if (r.kind === 'sig') {
          const sig = out.signals.get(r.flat)!;
          const lsb = sig.lsb ?? 0;
          return { dims: [{ left: lsb + sig.width - 1, right: lsb }], unpacked: 0 };
        }
      }
      if (!arg.path && !arg.name.includes('.')) {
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

  function cloneExprIn(curScope: LexScope, e: Expr, locals?: Locals): RtExpr {
    switch (e.type) {
      case 'str':
        return strToNum(e.value);
      case 'cast': {
        const ct = resolveCastTargetInEnv(e.target, curScope.paramEnv);
        if (ct.width > 1024) throw new Error('signal widths > 1024 are not supported');
        return scrub({
          type: 'cast',
          target: {
            kind: 'resolved',
            width: ct.width,
            signed: ct.signed,
            twoState: ct.twoState,
            ...(ct.widthCast ? { widthCast: true } : {}),
          },
          expr: cloneExprIn(curScope, e.expr, locals) as Expr,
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
      case 'id': {
        const r = resolveIn(curScope, e, locals);
        if (r.kind === 'param') return constToNum(r.entry.c);
        if (r.kind === 'mem' || r.kind === 'mem2d')
          throw new Error('memory used without an index: ' + e.name);
        return { type: 'id', name: r.flat };
      }
      case 'sel': {
        const r = resolveIn(curScope, e, locals);
        if (r.kind === 'param') {
          if (e.sels) throw new Error(`too many selects on ${e.name}`);
          try {
            const env = overlayEnv(curScope.paramEnv, '__hier_param__', r.entry);
            return constToNum(
              evalConstant({ type: 'sel', name: '__hier_param__', sel: e.sel }, env),
            );
          } catch (err) {
            if (err instanceof Error && err.message.startsWith('unknown constant identifier:')) {
              throw new Error('select on parameter: ' + e.name);
            }
            if (err instanceof Error && err.message.includes('__hier_param__')) {
              throw new Error(err.message.replace('__hier_param__', e.name));
            }
            throw err;
          }
        }
        if (r.kind === 'mem2d') {
          return {
            type: 'memread',
            name: r.flat,
            idx: mem2dIndex(curScope, r, e.sels, locals, e.name),
          };
        }
        if (e.sels)
          throw new Error(
            r.kind === 'mem'
              ? `select of a memory word is not supported: ${e.name} (read the word into a signal first)`
              : `too many selects on ${e.name}`,
          );
        if (r.kind === 'mem') {
          if (e.sel.type !== 'bit')
            throw new Error('part-select on memory is not supported: ' + e.name);
          return { type: 'memread', name: r.flat, idx: cloneExprIn(curScope, e.sel.idx, locals) };
        }
        return { type: 'sel', name: r.flat, sel: cloneSelIn(curScope, e.sel, lsbOf(r), locals) };
      }
      case 'un':
        return scrub({ ...e, e: cloneExprIn(curScope, e.e, locals) as Expr });
      case 'bin':
        return scrub({
          ...e,
          l: cloneExprIn(curScope, e.l, locals) as Expr,
          r: cloneExprIn(curScope, e.r, locals) as Expr,
        });
      case 'cond':
        return scrub({
          ...e,
          c: cloneExprIn(curScope, e.c, locals) as Expr,
          t: cloneExprIn(curScope, e.t, locals) as Expr,
          f: cloneExprIn(curScope, e.f, locals) as Expr,
        });
      case 'concat':
        return scrub({ ...e, parts: e.parts.map((p) => cloneExprIn(curScope, p, locals) as Expr) });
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
        const fnEnt = resolveFn(curScope, e);
        const fn = out.functions.get(fnEnt.flat);
        if (!fn) throw new Error('unknown function: ' + e.name);
        if (fn.isVoid) {
          throw new Error(`void function '${e.name}' cannot be used in an expression`);
        }
        if (e.args.length > fn.inputs.length) {
          throw new Error(
            `function ${e.name} expects at most ${fn.inputs.length} arguments, got ${e.args.length}`,
          );
        }
        const filledArgs: Expr[] = [];
        for (let i = 0; i < fn.inputs.length; i++) {
          const inp = fn.inputs[i];
          const omitted = i >= e.args.length || !!e.omitted?.[i];
          if (omitted) {
            if (!inp.defaultExpr) {
              throw new Error(
                `missing argument #${i + 1} (${inp.name}) in call to function ${e.name}`,
              );
            }
            filledArgs.push(cloneRtExpr(inp.defaultExpr) as Expr);
          } else {
            filledArgs.push(cloneExprIn(curScope, e.args[i], locals) as Expr);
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

  function cloneLValueIn(curScope: LexScope, lv: LValue, locals?: Locals): RtLValue {
    if (lv.parts) {
      return {
        name: '',
        sel: null,
        parts: lv.parts.map((p) => cloneLValueIn(curScope, p, locals)),
      };
    }
    const r = resolveIn(curScope, lv, locals);
    if (r.kind === 'param') throw new Error('assignment to parameter: ' + lv.name);
    if (r.kind === 'fn' || r.kind === 'task') {
      throw new Error(`assignment to ${r.kind}: ${lv.name}`);
    }
    if (r.kind === 'mem2d') {
      return {
        name: r.flat,
        sel: { type: 'bit', idx: mem2dIndex(curScope, r, lv.sels, locals, lv.name) },
        mem: true,
      };
    }
    if (lv.sels)
      throw new Error(
        r.kind === 'mem'
          ? `writing part of a memory word is not supported: ${lv.name}`
          : `too many selects on ${lv.name}`,
      );
    if (r.kind === 'mem') {
      if (!lv.sel || lv.sel.type !== 'bit')
        throw new Error('memory writes need a word index: ' + lv.name);
      return {
        name: r.flat,
        sel: { type: 'bit', idx: cloneExprIn(curScope, lv.sel.idx, locals) as Expr },
        mem: true,
      };
    }
    if (!lv.sel) return { name: r.flat, sel: null };
    return { name: r.flat, sel: cloneSelIn(curScope, lv.sel, lsbOf(r), locals) };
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
        const enumDefs: ParamDef[] = [];
        collectEnumDefs(d.enum, enumDefs);
        for (const ed of enumDefs) evalParamDefInScope(fnBlkScope, ed);
      }
      const info = resolveBaseInfoForDecl(
        fnBlkScope,
        {
          kind: d.kind,
          tname: d.tname,
          signed: d.signed,
          range: d.range,
          enumSpec: d.enum,
        },
        d.names,
      );
      d.names.forEach((n, idx) => {
        if (d.dims?.[idx] || d.mdims?.[idx]) {
          throw new Error(`unpacked array '${n}' inside function is not supported`);
        }
        const taken = new Set<string>([
          fn.name,
          ...fn.inputs.map((i) => i.name),
          ...(fn.locals?.map((l) => l.name) ?? []),
        ]);
        const slotName = taken.has(n) ? `${n}$${++counter}` : n;
        nextLocals.set(n, {
          ...(slotName !== n ? { slot: slotName } : {}),
          width: info.width,
          lsb: info.lsb,
          ...(info.signed ? { signed: true } : {}),
          ...(info.twoState ? { twoState: true } : {}),
        });
        if (!fn.locals) fn.locals = [];
        fn.locals.push({
          name: slotName,
          width: info.width,
          ...(info.signed ? { signed: true } : {}),
          ...(info.twoState ? { twoState: true } : {}),
          ...(!fn.automatic ? { static: true } : {}),
        });
        fnBlkScope.dims.set(n, { dims: info.dims, unpacked: 0 });
      });
      for (const di of d.inits ?? []) {
        if (di.init) {
          const initExpr = cloneExprIn(fnBlkScope, di.init, nextLocals) as Expr;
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
        case 'paramdecl':
          if (item.isType && item.typeParams) {
            for (const tp of item.typeParams) fnBlkScope.typedefs.set(tp.name, tp.spec);
          } else {
            for (const p of item.params) {
              evalParamDefInScope(fnBlkScope, {
                name: p.name,
                value: p.value,
                overridable: false,
                range: item.range,
                signed: item.signed,
                dataType: item.dataType,
              });
            }
          }
          break;
        case 'typedef':
          fnBlkScope.typedefs.set(item.name, item.base);
          if (item.base.t === 'enum') {
            const enumDefs: ParamDef[] = [];
            collectEnumDefs(item.base, enumDefs);
            for (const ed of enumDefs) evalParamDefInScope(fnBlkScope, ed);
          }
          break;
        case 'typeddecl':
          addLocalDecl({
            type: 'decl',
            dir: null,
            kind: null,
            tname: item.tname,
            range: null,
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
    const r = resolveIn(curScope, { name: s.sig, path: s.path });
    if (
      r.kind === 'param' ||
      r.kind === 'mem' ||
      r.kind === 'mem2d' ||
      r.kind === 'fn' ||
      r.kind === 'task'
    )
      throw new Error('invalid sensitivity target: ' + s.sig);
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
        const blkScope = !locals ? (procBlockScopes.get(s) ?? curScope) : curScope;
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
      case 'case':
        return {
          ...s,
          subject: cloneExprIn(curScope, s.subject, locals) as Expr,
          items: s.items.map((it) => ({
            exprs: it.exprs ? it.exprs.map((e) => cloneExprIn(curScope, e, locals) as Expr) : null,
            body: cloneStmtIn(curScope, it.body, locals, activeFn, loopDepth, routineKind),
          })),
        };
      case 'for':
        return {
          ...s,
          init: {
            lv: cloneLValueIn(curScope, s.init.lv, locals) as never,
            expr: cloneExprIn(curScope, s.init.expr, locals) as Expr,
          },
          cond: cloneExprIn(curScope, s.cond, locals) as Expr,
          step: {
            lv: cloneLValueIn(curScope, s.step.lv, locals) as never,
            expr: cloneExprIn(curScope, s.step.expr, locals) as Expr,
          },
          body: cloneStmtIn(curScope, s.body, locals, activeFn, loopDepth + 1, routineKind),
        };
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
          return { ...s, expr: cloneExprIn(curScope, s.expr, locals) as Expr };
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
          if (s.args.length > fn.inputs.length) {
            throw new Error(
              `function ${s.name} expects at most ${fn.inputs.length} arguments, got ${s.args.length}`,
            );
          }
          const filledArgs: Expr[] = [];
          for (let i = 0; i < fn.inputs.length; i++) {
            const inp = fn.inputs[i];
            const omitted = i >= s.args.length || !!s.omitted?.[i];
            if (omitted) {
              if (!inp.defaultExpr) {
                throw new Error(
                  `missing argument #${i + 1} (${inp.name}) in call to function ${s.name}`,
                );
              }
              filledArgs.push(cloneRtExpr(inp.defaultExpr) as Expr);
            } else {
              filledArgs.push(cloneExprIn(curScope, s.args[i], locals) as Expr);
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
        if (s.args.length > task.ports.length) {
          throw new Error(
            `task ${s.name} expects ${task.ports.length} arguments, got ${s.args.length}`,
          );
        }
        const args: Expr[] = [];
        const outLvs: (RtLValue | null)[] = [];
        for (let i = 0; i < task.ports.length; i++) {
          const p = task.ports[i];
          const omitted = i >= s.args.length || !!s.omitted?.[i];
          if (omitted) {
            if (p.dir === 'input' && p.defaultExpr) {
              args.push(cloneRtExpr(p.defaultExpr) as Expr);
              outLvs.push(null);
              continue;
            }
            throw new Error(
              `task ${s.name} expects ${task.ports.length} arguments, got ${s.args.length}`,
            );
          }
          const a = s.args[i];
          if (p.dir === 'input') {
            args.push(cloneExprIn(curScope, a, locals) as Expr);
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
      case 'delay':
        return {
          ...s,
          stmt: s.stmt
            ? cloneStmtIn(curScope, s.stmt, locals, activeFn, loopDepth, routineKind)
            : null,
        };
      case 'syscall':
        return {
          ...s,
          args: s.args.map((a) => {
            if ((a as Str).type === 'str') {
              return a;
            }
            if ((s.name === 'readmemh' || s.name === 'readmemb') && (a as Expr).type === 'id') {
              const r = resolveIn(curScope, a as Extract<Expr, { type: 'id' }>, locals);
              if (r.kind === 'mem' || r.kind === 'mem2d') return { type: 'id', name: r.flat };
            }
            return cloneExprIn(curScope, a as Expr, locals) as Expr;
          }),
        };
      case 'nba':
      case 'ba':
        return {
          ...s,
          lv: cloneLValueIn(curScope, s.lv, locals) as never,
          expr: cloneExprIn(curScope, s.expr, locals) as Expr,
        };
    }
    throw new Error('cannot elaborate statement: ' + (s as { type?: string })?.type);
  }

  function hasNonzeroDelay(st: RtStmt | null, seenTasks = new Set<string>()): boolean {
    if (!st) return false;
    switch (st.type) {
      case 'delay':
        return st.n > 0 || hasNonzeroDelay(st.stmt, seenTasks);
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
    for (const { port, expr } of pairs) {
      if (!expr) continue;
      if (port.dir === 'inout') {
        const cloned = cloneExprIn(scope, expr);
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
      const cloned = cloneExprIn(scope, expr);
      if (port.dir === 'input') {
        out.assigns.push({ lv: { name: port.flat, sel: null }, expr: cloned });
      } else {
        if (cloned.type === 'id') {
          out.assigns.push({
            lv: { name: cloned.name, sel: null },
            expr: { type: 'id', name: port.flat },
          });
        } else if (cloned.type === 'sel') {
          out.assigns.push({
            lv: { name: cloned.name, sel: cloned.sel },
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
          if (inp.rawDefault) inp.defaultExpr = cloneExprIn(scope, inp.rawDefault);
        }
      } else if (act.kind === 'taskDefaults') {
        for (const p of act.task.ports) {
          if (p.rawDefault) p.defaultExpr = cloneExprIn(scope, p.rawDefault);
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
      case 'declInit': {
        const ent = scope.names.get(act.name)!;
        const a = { lv: { name: ent.flat, sel: null }, expr: cloneExprIn(scope, act.expr) };
        (act.isWire ? out.assigns : out.inits).push(a);
        break;
      }
      case 'assign':
        out.assigns.push({ lv: cloneLValueIn(scope, act.lv), expr: cloneExprIn(scope, act.expr) });
        break;
      case 'always': {
        const item = act.item;
        const body = cloneStmtIn(scope, item.body);
        if (item.sens === null) {
          if (!hasNonzeroDelay(body))
            throw new Error('free-running always must contain a nonzero # delay');
          out.processes.push({ kind: 'freerun', sens: [], body });
        } else if (item.sens === '*') {
          if ((item as { sv?: string }).sv === 'ff')
            throw new Error('always_ff needs an edge (posedge/negedge) in its sensitivity list');
          out.processes.push({ kind: 'comb', sens: [], body });
        } else {
          const hasEdge = item.sens.some((s: SensItem) => s.edge !== null);
          const allEdge = item.sens.every((s: SensItem) => s.edge !== null);
          if (hasEdge && !allEdge)
            throw new Error('mixed edge and level sensitivity is not supported');
          if ((item as { sv?: string }).sv === 'ff' && !hasEdge)
            throw new Error('always_ff needs an edge (posedge/negedge) in its sensitivity list');
          const sens = item.sens.map((s: SensItem) => resolveSensIn(scope, s));
          out.processes.push({ kind: hasEdge ? 'edge' : 'comb', sens, body });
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
        into.add(e.name);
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
  const walkStmt = (s: RtStmt | null, locals?: Set<string>): void => {
    if (!s) return;
    switch (s.type) {
      case 'block':
        s.stmts.forEach((st) => walkStmt(st, locals));
        return;
      case 'if':
        walkExpr(s.cond, locals);
        walkStmt(s.then, locals);
        walkStmt(s.else, locals);
        return;
      case 'case':
        walkExpr(s.subject, locals);
        s.items.forEach((it) => {
          it.exprs?.forEach((e) => walkExpr(e, locals));
          walkStmt(it.body, locals);
        });
        return;
      case 'for':
        walkExpr(s.init.expr, locals);
        walkExpr(s.cond, locals);
        walkExpr(s.step.expr, locals);
        walkStmt(s.body, locals);
        return;
      case 'while':
        walkExpr(s.cond, locals);
        walkStmt(s.body, locals);
        return;
      case 'dowhile':
        walkStmt(s.body, locals);
        walkExpr(s.cond, locals);
        return;
      case 'repeat':
        walkExpr(s.count, locals);
        walkStmt(s.body, locals);
        return;
      case 'forever':
        walkStmt(s.body, locals);
        return;
      case 'return':
        if (s.expr) walkExpr(s.expr, locals);
        return;
      case 'event':
        if (s.sens !== '*') {
          for (const si of s.sens) {
            if (!locals?.has(si.sig) && !skip?.has(si.sig)) into.add(si.sig);
          }
        }
        walkStmt(s.stmt, locals);
        return;
      case 'wait':
        walkExpr(s.cond, locals);
        walkStmt(s.stmt, locals);
        return;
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
              ]);
              for (const l of fn.locals ?? []) {
                if (l.init) walkExpr(l.init, fnLocals);
              }
              walkStmt(fn.body, fnLocals);
            }
          }
          return;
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
        return;
      }
      case 'delay':
        walkStmt(s.stmt, locals);
        return;
      case 'syscall':
        s.args.forEach((a) => {
          if ((a as Str).type !== 'str') walkExpr(a as Expr, locals);
        });
        return;
      case 'nba':
      case 'ba': {
        walkExpr(s.expr, locals);
        walkLValueReads(s.lv as RtLValue, locals);
        return;
      }
    }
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
