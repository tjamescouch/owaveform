/*
 * Elaboration: flatten a parsed design into a single runtime Design while
 * preserving full lexical generate scoping (F160) and two-pass hierarchical
 * name resolution (F162).
 *
 * Pass 1 builds the lexical/hierarchical scope tree (`LexScope`): evaluates
 * module parameters, enum constants, and generate constructs (`genif` /
 * `genfor`, numbered per IEEE 1364-2005 §12.4.3), instantiates child modules,
 * and declares all ports, signals, memories, and function headers.
 *
 * Pass 2 elaborates function bodies, declaration initializers, continuous
 * assignments, processes, and port connections across the completed scope tree,
 * so forward and cross-branch hierarchical paths (`u_fwd.y`, `u_fwd.K`,
 * `loop[2].tap`, `blk.fn(x)`, `top.blk.s`) resolve regardless of source order.
 */
import type {
  Always,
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
  Loc,
  LValue,
  Module,
  Range,
  Select,
  SensItem,
  Stmt,
  Str,
  TaskCall,
  TypeSpec,
} from '@owaveform/grammar';
import type { Design, RtExpr, RtFunction, RtLValue, RtStmt, RtTask, Signal } from './types.js';

function errWithLoc(msg: string, loc?: Loc): Error {
  const err = new Error(msg) as Error & { loc?: Loc };
  if (loc) err.loc = loc;
  return err;
}
import {
  constPosition,
  constToNum,
  evalConstant,
  storeParam,
  substConstExpr,
  type ConstEnv,
  type Constant,
  type ParamEntry,
} from './constant.js';
import { constPos, exprSigned, exprWidth, maskOf } from './eval.js';

type ScopeEntry =
  | { kind: 'sig'; flat: string }
  | { kind: 'mem'; flat: string }
  | { kind: 'fn'; flat: string }
  | { kind: 'task'; flat: string }
  | { kind: 'mem2d'; flat: string; base0: number; size0: number; base1: number; size1: number };

/** The names local to a function body: its arguments and its return variable. */
type Locals = Map<string, { width: number; lsb: number; signed?: boolean }>;

interface PortInfo {
  name: string;
  dir: 'input' | 'output' | 'inout';
  flat: string;
}

type Pass2Action =
  | { kind: 'fnBody'; fn: RtFunction; body: Stmt; locals: Locals }
  | { kind: 'taskBody'; task: RtTask; body: Stmt }
  | { kind: 'gate'; item: GateInst }
  | { kind: 'declInit'; name: string; declKind: Decl['kind']; expr: Expr }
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
  /** Child module instances and generate blocks/iterations (`u0`, `blk`, `genblk1`, `loop[0]`). */
  children: Map<string, LexScope>;
  params: Map<string, ParamEntry>;
  paramEnv: ConstEnv;
  typedefs: Map<string, TypeSpec>;
  genvars: Set<string>;
  /** Declared lowest index of a vector in this scope, where it is not 0 (F154). */
  lsb: Map<string, number>;
  ranged: Map<string, number>;
  names: Map<string, ScopeEntry>;
  actions: Pass2Action[];
  /** Per-scope generate construct counter (`genblk1`, `genblk2`, ...). */
  genblkCount: number;
}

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

  get size(): number {
    let total = 0;
    for (let s: LexScope | null = this.scope; s !== null; s = s.lexicalParent) {
      total += s.params.size;
    }
    return total;
  }
}

function overlayEnv(base: ConstEnv, key: string, entry: ParamEntry): ConstEnv {
  return {
    get: (k: string) => (k === key ? entry : base.get(k)),
    has: (k: string) => k === key || base.has(k),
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
    genvars: new Set(),
    lsb: new Map(),
    ranged: new Map(),
    names: new Map(),
    actions: [],
    genblkCount: 0,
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

function findTypedef(scope: LexScope, name: string): TypeSpec | undefined {
  for (let s: LexScope | null = scope; s !== null; s = s.lexicalParent) {
    const t = s.typedefs.get(name);
    if (t !== undefined) return t;
  }
  return undefined;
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

  // Pass 1: build the full module/generate scope hierarchy and all declarations.
  const { scope: rootScope } = instantiatePass1(top, '', new Map(), modules, out, new Set());
  // Pass 2: elaborate function bodies, initializers, assigns, processes, and connections.
  elaboratePass2(rootScope, rootScope, out);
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
    default:
      return false;
  }
}

/**
 * The position of index `i` in a vector whose lowest index is `off`: i - off,
 * as an expression the evaluators read as a signed position (F154).
 *
 * An index is self-determined, so `a[i + j]` with 4-bit i and j wraps at 4
 * bits. Subtracting must not widen it: a compound index goes through a
 * concatenation, which cuts it at its own width, and a signed one has its
 * sign put back by the (x ^ s) - s identity.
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
 * (`bit`, `int`) start at 0 instead. */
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
  range: Range | null,
  { width, lsb }: { width: number; lsb: number },
  signed = false,
  twoState = false,
): void {
  const flat = flatName(scope.path, name);
  const k = kind === 'logic' || kind === 'bit' ? 'reg' : kind;
  declareSignal(out, flat, dir, k, width, signed, twoState || kind === 'bit');
  if (!scope.names.has(name)) scope.names.set(name, { kind: 'sig', flat });
  if (range) {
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

function typeToDecl(ts: TypeSpec, names: string[], inits?: Decl['inits']): Decl {
  if (ts.t === 'enum') {
    const b = ts.base;
    if (!b)
      return { type: 'decl', dir: null, kind: 'int', signed: true, range: null, names, inits };
    return {
      type: 'decl',
      dir: null,
      kind: b.kind,
      signed: b.signed,
      range: b.range,
      names,
      inits,
    };
  }
  return {
    type: 'decl',
    dir: null,
    kind: ts.kind,
    signed: ts.signed,
    range: ts.range,
    names,
    inits,
  };
}

interface ParamDef {
  name: string;
  value: Expr;
  overridable: boolean;
  range: Range | null;
  signed?: boolean;
  enum?: { width: number | null; signed: boolean };
}

function collectEnumDefs(espec: EnumTypeSpec, into: ParamDef[]): void {
  const base = espec.base;
  const en =
    !base || base.kind === 'int'
      ? { width: 32, signed: true }
      : base.range
        ? { width: null, signed: !!base.signed }
        : { width: 1, signed: !!base.signed };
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
  let rangeWidth: number | null = null;
  let paramLsb: number | null = 0;
  if (def.range != null) {
    // Parameters accept ascending ranges: `[0:7]` is 8 bits with `lsb = null` (F22, F154)
    const msb = constPosition(evalConstant(def.range.msb, scope.paramEnv));
    const lsb = constPosition(evalConstant(def.range.lsb, scope.paramEnv));
    rangeWidth = Math.abs(msb - lsb) + 1;
    paramLsb = lsb <= msb ? lsb : null;
  } else if (def.enum != null) {
    rangeWidth = def.enum.width;
  }
  const declSigned = def.enum ? def.enum.signed : !!def.signed;
  const c: Constant =
    ovExpr !== undefined
      ? storeParam(ovExpr, new Map(), { rangeWidth, declSigned })
      : storeParam(def.value, scope.paramEnv, { rangeWidth, declSigned });
  scope.params.set(def.name, { c, lsb: paramLsb });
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

function instantiatePass1(
  mod: Module,
  path: string,
  overrides: Map<string, Expr>,
  modules: Map<string, Module>,
  out: Design,
  stack: Set<string>,
  instLoc?: Loc,
): { scope: LexScope; ports: PortInfo[] } {
  if (stack.has(mod.name)) {
    throw errWithLoc('recursive instantiation of module ' + mod.name, instLoc);
  }
  const nextStack = new Set(stack).add(mod.name);

  const modScope = createScope('module', path, null, mod.name);

  // Evaluate module-level parameters and top-level enum constants first so
  // positional/named parameter overrides and ANSI/non-ANSI ports resolve cleanly.
  const defs: ParamDef[] = [];
  for (const p of mod.params) {
    defs.push({
      name: p.name,
      value: p.value,
      overridable: true,
      range: p.range ?? null,
      signed: p.signed,
    });
  }
  for (const item of mod.items) {
    if (item.type === 'paramdecl') {
      for (const p of item.params) {
        defs.push({
          name: p.name,
          value: p.value,
          overridable: item.kind === 'parameter',
          range: item.range,
          signed: item.signed,
        });
      }
    } else if (item.type === 'typedef' && item.base.t === 'enum') {
      collectEnumDefs(item.base, defs);
    } else if (item.type === 'decl' && item.kind === 'enum' && item.enum) {
      collectEnumDefs(item.enum, defs);
    }
  }

  const resolvedOverrides = new Map<string, Expr>();
  const overridable = defs.filter((d) => d.overridable);
  for (const [k, v] of overrides) {
    const name = k.startsWith('#') ? overridable[Number(k.slice(1))]?.name : k;
    if (name == null || !defs.some((d) => d.name === name && d.overridable)) {
      throw errWithLoc(
        `invalid parameter override ${k.startsWith('#') ? '#' + k.slice(1) : '.' + k} on module ${mod.name}`,
        instLoc,
      );
    }
    resolvedOverrides.set(name, v);
  }

  for (const def of defs) {
    evalParamDefInScope(modScope, def, resolvedOverrides.get(def.name));
  }

  // Declare module ports in declaration order.
  let prevAnsi: (typeof mod.ports)[number] | null = null;
  for (const p of mod.ports) {
    const eff = p.type === 'ansi' ? p : prevAnsi;
    if (p.type === 'ansi') prevAnsi = p;
    if (eff && eff.type === 'ansi') {
      declareInScope(
        modScope,
        out,
        p.name,
        eff.dir,
        eff.kind,
        eff.range,
        vectorInScope(modScope, eff.range),
        !!eff.signed,
      );
    } else {
      declareInScope(modScope, out, p.name, null, null, null, SCALAR);
    }
    if (p.type === 'ansi' && p.init) {
      modScope.actions.push({ kind: 'declInit', name: p.name, declKind: p.kind, expr: p.init });
    }
  }

  // Walk module items (top-level paramdecls/enums were already evaluated above).
  elaborateItemsPass1(mod.items, modScope, modules, out, nextStack, true);

  const ports: PortInfo[] = mod.ports.map((p) => {
    const name = p.name;
    const flat = modScope.names.get(name)?.flat ?? flatName(path, name);
    const sig = out.signals.get(flat);
    const dir = sig?.dir;
    if (!dir) throw new Error(`port ${name} of ${mod.name} has no direction`);
    return { name, dir, flat };
  });

  return { scope: modScope, ports };
}

function elaborateDeclPass1(item: Decl, scope: LexScope, out: Design): void {
  const isInteger = item.kind === 'integer' || item.kind === 'int';
  const vec = isInteger ? { width: 32, lsb: 0 } : vectorInScope(scope, item.range);
  const w = vec.width;
  const kind = isInteger ? 'reg' : (item.kind as 'wire' | 'reg' | 'logic' | 'bit' | null);
  const twoState = item.kind === 'int';

  item.names.forEach((n, i) => {
    const mdim = item.mdims?.[i] ?? null;
    const dim = item.dims?.[i] ?? null;
    if (mdim && mdim.length > 1) {
      if (mdim.length > 2)
        throw new Error('arrays with more than 2 dimensions are not supported: ' + n);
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
        signed: !!item.signed || isInteger,
        stride: Math.ceil(w / 32),
        data: new Uint32Array(size0 * size1 * Math.ceil(w / 32)),
        listeners: [],
      });
      scope.names.set(n, { kind: 'mem2d', flat, base0, size0, base1, size1 });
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
        signed: !!item.signed || isInteger,
        stride: Math.ceil(w / 32),
        data: new Uint32Array(size * Math.ceil(w / 32)),
        listeners: [],
      });
      scope.names.set(n, { kind: 'mem', flat });
    } else {
      declareInScope(
        scope,
        out,
        n,
        item.dir,
        kind,
        item.range,
        vec,
        !!item.signed || isInteger,
        twoState,
      );
    }
  });

  for (const di of item.inits ?? []) {
    if (di.init) {
      scope.actions.push({ kind: 'declInit', name: di.name, declKind: item.kind, expr: di.init });
    }
  }
}

function elaborateItemsPass1(
  items: GenItem[],
  scope: LexScope,
  modules: Map<string, Module>,
  out: Design,
  stack: Set<string>,
  skipModuleTopParams: boolean,
): void {
  const enterGenBlock = (body: GenBody, seg: string): void => {
    const childScope = createScope('gen', flatName(scope.path, seg), scope);
    registerChildScope(scope, seg, childScope);
    elaborateItemsPass1(body.items, childScope, modules, out, stack, false);
  };

  const elaborateGenIf = (gif: GenIf, idx: number): void => {
    // Truth at the condition's full width: 40'h100000000 and 4294967296 are true (F127)
    if (evalConstant(gif.cond, scope.paramEnv).bits !== 0n) {
      enterGenBlock(gif.then, gif.then.label ?? `genblk${idx}`);
    } else if (gif.else) {
      // IEEE 1364-2005 §12.4.2 / §12.4.3: a bare `else if (...)` (no `begin...end`)
      // belongs to the same conditional generate construct and reuses `idx`.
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
        // `generate ... endgenerate` is a syntactic region, not a scope level.
        elaborateItemsPass1(item.items, scope, modules, out, stack, false);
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
          elaborateItemsPass1(item.body.items, iterScope, modules, out, stack, false);
          v = constPosition(evalConstant(item.step.expr, iterEnv)) | 0;
        }
        if (!done) throw new Error('generate for exceeds 1024 iterations');
        break;
      }

      case 'paramdecl': {
        if (!skipModuleTopParams) {
          for (const p of item.params) {
            evalParamDefInScope(scope, {
              name: p.name,
              value: p.value,
              overridable: false,
              range: item.range,
              signed: item.signed,
            });
          }
        }
        break;
      }

      case 'typedef': {
        scope.typedefs.set(item.name, item.base);
        if (!skipModuleTopParams && item.base.t === 'enum') {
          const enumDefs: ParamDef[] = [];
          collectEnumDefs(item.base, enumDefs);
          for (const d of enumDefs) evalParamDefInScope(scope, d);
        }
        break;
      }

      case 'typeddecl': {
        const ts = findTypedef(scope, item.tname);
        if (!ts) {
          throw new Error(
            `unknown type '${item.tname}' in the declaration of ${item.names.join(', ')}`,
          );
        }
        elaborateDeclPass1(typeToDecl(ts, item.names, item.inits), scope, out);
        break;
      }

      case 'decl': {
        if (item.kind === 'enum' && item.enum) {
          if (!skipModuleTopParams) {
            const enumDefs: ParamDef[] = [];
            collectEnumDefs(item.enum, enumDefs);
            for (const d of enumDefs) evalParamDefInScope(scope, d);
          }
          elaborateDeclPass1(typeToDecl(item.enum, item.names, item.inits), scope, out);
        } else {
          elaborateDeclPass1(item, scope, out);
        }
        break;
      }

      case 'function': {
        const flat = flatName(scope.path, item.name);
        scope.names.set(item.name, { kind: 'fn', flat });
        const result = {
          ...vectorInScope(scope, item.range),
          ...(item.signed ? { signed: true } : {}),
        };
        const locals: Locals = new Map(
          item.inputs.map((inp) => [
            inp.name,
            { ...vectorInScope(scope, inp.range), ...(inp.signed ? { signed: true } : {}) },
          ]),
        );
        const fn: RtFunction = {
          name: item.name,
          width: result.width,
          ...(item.signed ? { signed: true } : {}),
          inputs: [...locals].map(([name, l]) => ({
            name,
            width: l.width,
            ...(l.signed ? { signed: true } : {}),
          })),
          body: { type: 'block', stmts: [] },
        };
        locals.set(item.name, result);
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
          const v = vectorInScope(scope, p.range);
          declareInScope(taskScope, out, p.name, null, 'reg', p.range, v, !!p.signed);
          ports.push({
            dir: p.dir,
            flat: flatName(flat, p.name),
            width: v.width,
            ...(p.signed ? { signed: true } : {}),
          });
        }
        for (const d of item.decls) {
          elaborateDeclPass1(d, taskScope, out);
        }
        const task: RtTask = {
          name: item.name,
          ports,
          body: { type: 'block', stmts: [] },
        };
        out.tasks!.set(flat, task);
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
        scope.actions.push({ kind: 'always', item });
        break;

      case 'initial':
        scope.actions.push({ kind: 'initial', item });
        break;

      case 'inst': {
        const childMod = modules.get(item.mod);
        if (!childMod) throw errWithLoc('unknown module: ' + item.mod, item.loc);
        const childPath = flatName(scope.path, item.inst);
        const childOverrides = new Map<string, Expr>();
        item.params.forEach((c: Conn, i: number) => {
          if (!c.expr) return;
          childOverrides.set(c.name ?? '#' + i, substConstExpr(c.expr, scope.paramEnv));
        });
        const { scope: childScope, ports } = instantiatePass1(
          childMod,
          childPath,
          childOverrides,
          modules,
          out,
          stack,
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
  | { kind: 'sig'; flat: string; lsb: number }
  | { kind: 'mem'; flat: string }
  | { kind: 'fn'; flat: string }
  | { kind: 'task'; flat: string }
  | { kind: 'mem2d'; flat: string; base0: number; size0: number; base1: number; size1: number };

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

  // 1. Walk upward from the referencing lexical scope looking for child scope `first`.
  for (let s: LexScope | null = curScope; s !== null; s = s.lexicalParent) {
    const found = s.children.get(first);
    if (found) {
      target = found;
      break;
    }
  }

  // 2. Otherwise allow module-rooted paths (`enclosingMod.x` or `top.blk.x`).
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
    return ent.kind === 'sig' ? { ...ent, lsb: cur.lsb.get(leaf) ?? 0 } : ent;
  }
  throw new Error('unknown hierarchical reference: ' + label);
}

function elaboratePass2(scope: LexScope, rootScope: LexScope, out: Design): void {
  const implicitDeclare = (name: string): string => {
    declareInScope(scope, out, name, null, 'wire', null, SCALAR);
    return scope.names.get(name)!.flat;
  };

  const resolve = (ref: RefLike, locals?: Locals): ResolvedRef => {
    if (!ref.path && !ref.name.includes('.')) {
      const local = locals?.get(ref.name);
      if (local) return { kind: 'local', flat: ref.name, lsb: local.lsb };
      for (let s: LexScope | null = scope; s !== null; s = s.lexicalParent) {
        const p = s.params.get(ref.name);
        if (p) return { kind: 'param', entry: p };
        const ent = s.names.get(ref.name);
        if (ent) return ent.kind === 'sig' ? { ...ent, lsb: s.lsb.get(ref.name) ?? 0 } : ent;
      }
      return { kind: 'sig', flat: implicitDeclare(ref.name), lsb: 0 };
    }
    const hier = splitHierRef(scope, ref)!;
    return resolveHierarchical(scope, rootScope, hier.prefix, hier.leaf, hier.label);
  };

  const resolveFn = (ref: RefLike): { kind: 'fn'; flat: string } => {
    const hier = splitHierRef(scope, ref);
    if (hier) {
      const r = resolveHierarchical(scope, rootScope, hier.prefix, hier.leaf, hier.label);
      if (r.kind !== 'fn') throw new Error('unknown function: ' + hier.label);
      return r;
    }
    for (let s: LexScope | null = scope; s !== null; s = s.lexicalParent) {
      const ent = s.names.get(ref.name);
      if (ent) {
        if (ent.kind !== 'fn') break;
        return ent;
      }
      if (s.params.has(ref.name)) break;
    }
    throw new Error('unknown function: ' + ref.name);
  };

  const resolveTask = (ref: RefLike): { kind: 'task'; flat: string } => {
    const hier = splitHierRef(scope, ref);
    if (hier) {
      const r = resolveHierarchical(scope, rootScope, hier.prefix, hier.leaf, hier.label);
      if (r.kind !== 'task') throw new Error('unknown task: ' + hier.label);
      return r;
    }
    for (let s: LexScope | null = scope; s !== null; s = s.lexicalParent) {
      const ent = s.names.get(ref.name);
      if (ent) {
        if (ent.kind !== 'task') break;
        return ent;
      }
      if (s.params.has(ref.name)) break;
    }
    throw new Error('unknown task: ' + ref.name);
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

  /** Index `i` of a vector or array dimension whose lowest index is `off`. */
  const indexAt = (i: Expr, off: number, locals?: Locals, cut = false): Expr => {
    const idx = cloneExpr(i, locals);
    const ctx = {
      design: out,
      LW: locals && Object.fromEntries([...locals].map(([n, l]) => [n, l.width])),
    };
    const width = () => exprWidth(idx, ctx);
    const signed = () => exprSigned(idx, ctx);
    if (off === 0 && cut && !isConstNode(idx) && (signed() || width() < 32)) {
      const at = rebase(idx, 1, width, signed) as Extract<Expr, { type: 'bin' }>;
      return { ...at, r: numNode((at.r as { value: number }).value - 1) };
    }
    return rebase(idx, off, width, signed);
  };

  const mem2dIndex = (
    r: { base0: number; size1: number; base1: number },
    sels: Select[] | null | undefined,
    locals?: Locals,
    name?: string,
  ): Expr => {
    if (!sels || sels.length !== 2 || sels[0].type !== 'bit' || sels[1].type !== 'bit')
      throw new Error('2D array access requires two scalar indices: ' + name);
    const off0 = indexAt(sels[0].idx, r.base0, locals, true);
    const off1 = indexAt(sels[1].idx, r.base1, locals, true);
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

  /** A select, rebased so that the vector's lowest bit is bit 0 (F154). */
  function cloneSel(sel: Select, lsb0: number, locals?: Locals): any {
    if (sel.type === 'bit') return { type: 'bit', idx: indexAt(sel.idx, lsb0, locals) };
    if (sel.type === 'part') {
      const msb = indexAt(sel.msb, lsb0, locals);
      const lsb = indexAt(sel.lsb, lsb0, locals);
      if (isConstNode(msb) && isConstNode(lsb) && constPos(msb) < constPos(lsb))
        throw new Error('part-select bounds are reversed');
      return { type: 'part', msb, lsb };
    }
    // [base +: w] / [base -: w] both become plus-form with a constant width
    const w = constAt(scope, sel.width);
    if (!Number.isInteger(w) || w < 1) throw new Error('invalid part-select width: ' + w);
    const off = sel.type === 'plus' ? lsb0 : lsb0 + w - 1;
    return { type: 'plus', base: indexAt(sel.base, off, locals), width: numNode(w) };
  }

  function cloneExpr(e: Expr, locals?: Locals): RtExpr {
    switch (e.type) {
      case 'num':
        // Fresh node per use: instances evaluate literals in their own
        // contexts, and the evaluator caches context on the node (F10).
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
        const r = resolve(e, locals);
        if (r.kind === 'param') return constToNum(r.entry.c);
        if (r.kind === 'mem' || r.kind === 'mem2d')
          throw new Error('memory used without an index: ' + e.name);
        return { type: 'id', name: r.flat };
      }
      case 'sel': {
        const r = resolve(e, locals);
        if (r.kind === 'param') {
          if (e.sels) throw new Error(`too many selects on ${e.name}`);
          try {
            const env = overlayEnv(scope.paramEnv, '__hier_param__', r.entry);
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
            idx: mem2dIndex(r, e.sels, locals, e.name),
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
          return { type: 'memread', name: r.flat, idx: cloneExpr(e.sel.idx, locals) };
        }
        return { type: 'sel', name: r.flat, sel: cloneSel(e.sel, lsbOf(r), locals) };
      }
      case 'un':
        return scrub({ ...e, e: cloneExpr(e.e, locals) as Expr });
      case 'bin':
        return scrub({
          ...e,
          l: cloneExpr(e.l, locals) as Expr,
          r: cloneExpr(e.r, locals) as Expr,
        });
      case 'cond':
        return scrub({
          ...e,
          c: cloneExpr(e.c, locals) as Expr,
          t: cloneExpr(e.t, locals) as Expr,
          f: cloneExpr(e.f, locals) as Expr,
        });
      case 'concat':
        return scrub({ ...e, parts: e.parts.map((p) => cloneExpr(p, locals) as Expr) });
      case 'repl': {
        const count = constAt(scope, e.count);
        if (!Number.isInteger(count) || count < 1 || count > 1024)
          throw new Error('invalid replication count: ' + count);
        const inner = e.parts.map((p) => cloneExpr(p, locals) as Expr);
        const parts: Expr[] = [];
        for (let i = 0; i < count; i++) parts.push(...inner);
        return { type: 'concat', parts };
      }
      case 'call': {
        const fnEnt = resolveFn(e);
        return scrub({
          type: 'call',
          name: fnEnt.flat,
          args: e.args.map((a) => cloneExpr(a, locals) as Expr),
        });
      }
      case 'sys':
        return e.args ? scrub({ ...e, args: e.args.map((a) => cloneExpr(a, locals) as Expr) }) : e;
    }
    throw new Error('cannot elaborate expression: ' + (e as { type?: string })?.type);
  }

  function cloneLValue(lv: LValue, locals?: Locals): RtLValue {
    if (lv.parts) {
      return { name: '', sel: null, parts: lv.parts.map((p) => cloneLValue(p, locals)) };
    }
    const r = resolve(lv, locals);
    if (r.kind === 'param') throw new Error('assignment to parameter: ' + lv.name);
    if (r.kind === 'fn' || r.kind === 'task') {
      throw new Error(`assignment to ${r.kind}: ${lv.name}`);
    }
    if (r.kind === 'mem2d') {
      return {
        name: r.flat,
        sel: { type: 'bit', idx: mem2dIndex(r, lv.sels, locals, lv.name) },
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
        sel: { type: 'bit', idx: cloneExpr(lv.sel.idx, locals) as Expr },
        mem: true,
      };
    }
    if (!lv.sel) return { name: r.flat, sel: null };
    return { name: r.flat, sel: cloneSel(lv.sel, lsbOf(r), locals) };
  }

  function cloneStmt(s: Stmt, locals?: Locals): RtStmt {
    switch (s.type) {
      case 'block':
        return { ...s, stmts: s.stmts.map((st) => cloneStmt(st, locals)) };
      case 'if':
        return {
          ...s,
          cond: cloneExpr(s.cond, locals) as Expr,
          then: cloneStmt(s.then, locals),
          else: s.else ? cloneStmt(s.else, locals) : null,
        };
      case 'case':
        return {
          ...s,
          subject: cloneExpr(s.subject, locals) as Expr,
          items: s.items.map((it) => ({
            exprs: it.exprs ? it.exprs.map((e) => cloneExpr(e, locals) as Expr) : null,
            body: cloneStmt(it.body, locals),
          })),
        };
      case 'for':
        return {
          ...s,
          init: {
            lv: cloneLValue(s.init.lv, locals) as never,
            expr: cloneExpr(s.init.expr, locals) as Expr,
          },
          cond: cloneExpr(s.cond, locals) as Expr,
          step: {
            lv: cloneLValue(s.step.lv, locals) as never,
            expr: cloneExpr(s.step.expr, locals) as Expr,
          },
          body: cloneStmt(s.body, locals),
        };
      case 'while':
        return {
          ...s,
          cond: cloneExpr(s.cond, locals) as Expr,
          body: cloneStmt(s.body, locals),
        };
      case 'repeat':
        return {
          ...s,
          count: cloneExpr(s.count, locals) as Expr,
          body: cloneStmt(s.body, locals),
        };
      case 'taskcall': {
        const t = resolveTask({ name: s.name, path: s.path });
        const task = out.tasks?.get(t.flat);
        if (!task) throw new Error('unknown task: ' + s.name);
        if (s.args.length !== task.ports.length) {
          throw new Error(
            `task ${s.name} expects ${task.ports.length} arguments, got ${s.args.length}`,
          );
        }
        const args: Expr[] = [];
        const outLvs: (RtLValue | null)[] = [];
        for (let i = 0; i < task.ports.length; i++) {
          const p = task.ports[i];
          const a = s.args[i];
          if (p.dir === 'input') {
            args.push(cloneExpr(a, locals) as Expr);
            outLvs.push(null);
          } else {
            const lv = exprToLValue(a);
            if (!lv) {
              throw new Error(`task ${s.name} ${p.dir} argument #${i + 1} must be an lvalue`);
            }
            args.push(p.dir === 'inout' ? (cloneExpr(a, locals) as Expr) : numNode(0));
            outLvs.push(cloneLValue(lv, locals));
          }
        }
        return { ...s, name: t.flat, path: undefined, args, outLvs } as TaskCall & {
          outLvs: (RtLValue | null)[];
        };
      }
      case 'delay':
        return { ...s, stmt: s.stmt ? cloneStmt(s.stmt, locals) : null };
      case 'syscall':
        return {
          ...s,
          args: s.args.map((a) => {
            if ((a as Str).type === 'str') return a;
            if ((s.name === 'readmemh' || s.name === 'readmemb') && (a as Expr).type === 'id') {
              const r = resolve(a as Extract<Expr, { type: 'id' }>, locals);
              if (r.kind === 'mem' || r.kind === 'mem2d') return { type: 'id', name: r.flat };
            }
            return cloneExpr(a as Expr, locals) as Expr;
          }),
        };
      case 'nba':
      case 'ba':
        return {
          ...s,
          lv: cloneLValue(s.lv, locals) as never,
          expr: cloneExpr(s.expr, locals) as Expr,
        };
    }
    throw new Error('cannot elaborate statement: ' + (s as { type?: string })?.type);
  }

  function resolveSens(s: SensItem): {
    edge: 'posedge' | 'negedge' | null;
    sig: string;
    bit?: number;
  } {
    const r = resolve({ name: s.sig, path: s.path });
    if (
      r.kind === 'param' ||
      r.kind === 'mem' ||
      r.kind === 'mem2d' ||
      r.kind === 'fn' ||
      r.kind === 'task'
    )
      throw new Error('invalid sensitivity target: ' + s.sig);
    if (s.bit !== undefined) {
      const rawIdx = constAt(scope, s.bit);
      const bit = rawIdx - lsbOf(r);
      const sig = out.signals.get(r.flat);
      if (bit < 0 || (sig && bit >= sig.width)) {
        throw new Error(`sensitivity bit-select ${s.sig}[${rawIdx}] out of range`);
      }
      return { edge: s.edge, sig: r.flat, bit };
    }
    return { edge: s.edge, sig: r.flat };
  }

  function hasNonzeroDelay(st: RtStmt | null, seenTasks = new Set<string>()): boolean {
    if (!st) return false;
    switch (st.type) {
      case 'delay':
        return st.n > 0 || hasNonzeroDelay(st.stmt, seenTasks);
      case 'block':
        return st.stmts.some((x) => hasNonzeroDelay(x, seenTasks));
      case 'if':
        return hasNonzeroDelay(st.then, seenTasks) || hasNonzeroDelay(st.else, seenTasks);
      case 'case':
        return st.items.some((it) => hasNonzeroDelay(it.body, seenTasks));
      case 'for':
      case 'while':
      case 'repeat':
        return hasNonzeroDelay(st.body, seenTasks);
      case 'taskcall': {
        if (seenTasks.has(st.name)) return false;
        seenTasks.add(st.name);
        const task = out.tasks?.get(st.name);
        return task ? hasNonzeroDelay(task.body, seenTasks) : false;
      }
      default:
        return false;
    }
  }

  function connect(conns: Conn[], ports: PortInfo[], instName: string): void {
    const named = conns.some((c) => c.name !== null);
    if (named && conns.some((c) => c.name === null))
      throw new Error(`mixed named and positional connections on ${instName}`);
    const pairs: { port: PortInfo; expr: Expr | null }[] = [];
    if (named) {
      for (const c of conns) {
        const port = ports.find((p) => p.name === c.name);
        if (!port) throw new Error(`no port .${c.name} on ${instName}`);
        pairs.push({ port, expr: c.expr });
      }
    } else {
      if (conns.length > ports.length) throw new Error(`too many connections on ${instName}`);
      conns.forEach((c, i) => pairs.push({ port: ports[i], expr: c.expr }));
    }
    for (const { port, expr } of pairs) {
      if (!expr) continue;
      if (port.dir === 'inout') {
        const cloned = cloneExpr(expr);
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
      const cloned = cloneExpr(expr);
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

  // Elaborate function and task bodies in this scope first, then remaining items and child scopes.
  for (const act of scope.actions) {
    if (act.kind === 'fnBody') {
      act.fn.body = cloneStmt(act.body, act.locals);
    } else if (act.kind === 'taskBody') {
      act.task.body = cloneStmt(act.body);
    }
  }

  for (const act of scope.actions) {
    switch (act.kind) {
      case 'fnBody':
      case 'taskBody':
        break;
      case 'gate': {
        const g = act.item;
        const ins = g.ins.map((e) => cloneExpr(e));
        if (g.gate === 'buf' || g.gate === 'not') {
          const expr: RtExpr =
            g.gate === 'buf' ? ins[0] : ({ type: 'un', op: '~', e: ins[0] } as RtExpr);
          for (const outLv of g.outs) {
            out.assigns.push({ lv: cloneLValue(outLv), expr });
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
          out.assigns.push({ lv: cloneLValue(g.outs[0]), expr });
        }
        break;
      }
      case 'declInit': {
        const ent = scope.names.get(act.name)!;
        const a = { lv: { name: ent.flat, sel: null }, expr: cloneExpr(act.expr) };
        (act.declKind === null || act.declKind === 'wire' ? out.assigns : out.inits).push(a);
        break;
      }
      case 'assign':
        out.assigns.push({ lv: cloneLValue(act.lv), expr: cloneExpr(act.expr) });
        break;
      case 'always': {
        const item = act.item;
        const body = cloneStmt(item.body);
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
          const sens = item.sens.map((s: SensItem) => resolveSens(s));
          out.processes.push({ kind: hasEdge ? 'edge' : 'comb', sens, body });
        }
        break;
      }
      case 'initial':
        out.processes.push({ kind: 'initial', sens: [], body: cloneStmt(act.item.body) });
        break;
      case 'conn':
        connect(act.conns, act.ports, act.instName);
        break;
      case 'child':
        elaboratePass2(act.scope, rootScope, out);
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
            const fnLocals = new Set([fn.name, ...fn.inputs.map((i) => i.name)]);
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
      case 'repeat':
        walkExpr(s.count, locals);
        walkStmt(s.body, locals);
        return;
      case 'taskcall': {
        s.args.forEach((a) => walkExpr(a, locals));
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
        'repeat',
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

export function collectLValueWrites(lv: RtLValue, into: Set<string>): void {
  if (lv.parts) {
    for (const p of lv.parts) collectLValueWrites(p, into);
    return;
  }
  if (lv.name) into.add(lv.name);
}

/** Collect flat signal names written (BA or NBA, including inside called tasks) by an elaborated statement. */
export function collectWrites(
  s: RtStmt | null,
  into: Set<string>,
  design?: Design,
  seenTasks = new Set<string>(),
): Set<string> {
  if (!s) return into;
  switch (s.type) {
    case 'block':
      s.stmts.forEach((st) => collectWrites(st, into, design, seenTasks));
      break;
    case 'if':
      collectWrites(s.then, into, design, seenTasks);
      collectWrites(s.else, into, design, seenTasks);
      break;
    case 'case':
      s.items.forEach((it) => collectWrites(it.body, into, design, seenTasks));
      break;
    case 'for':
      collectLValueWrites(s.init.lv as RtLValue, into);
      collectLValueWrites(s.step.lv as RtLValue, into);
      collectWrites(s.body, into, design, seenTasks);
      break;
    case 'while':
    case 'repeat':
      collectWrites(s.body, into, design, seenTasks);
      break;
    case 'taskcall': {
      const outLvs = (s as TaskCall & { outLvs?: (RtLValue | null)[] }).outLvs;
      outLvs?.forEach((lv) => {
        if (lv) collectLValueWrites(lv, into);
      });
      if (design && !seenTasks.has(s.name)) {
        seenTasks.add(s.name);
        const task = design.tasks?.get(s.name);
        if (task) collectWrites(task.body, into, design, seenTasks);
      }
      break;
    }
    case 'delay':
      collectWrites(s.stmt, into, design, seenTasks);
      break;
    case 'nba':
    case 'ba':
      collectLValueWrites(s.lv as RtLValue, into);
      break;
  }
  return into;
}
