/*
 * Elaboration: flatten a parsed design into a single scope. Instance signals
 * get dotted hierarchical names (u0.q), parameters fold to literals, memory
 * accesses become explicit memread nodes / mem lvalues, and port connections
 * become continuous assigns.
 */
import type {
  Conn,
  Decl,
  Design as AstDesign,
  EnumTypeSpec,
  Expr,
  GenBody,
  GenItem,
  Item,
  Module,
  Range,
  SensItem,
  Stmt,
  Str,
  TypeSpec,
} from '@owaveform/grammar';
import type {
  ContAssign,
  Design,
  ProcDef,
  RtExpr,
  RtFunction,
  RtLValue,
  RtStmt,
  Signal,
} from './types.js';
import {
  constPos,
  containsBigLit,
  evalBigLitWide,
  evalConst,
  evalConstParamValue,
  evalWideConst,
  isUnsized,
  exprSigned,
  exprWidth,
  carriesArith,
  signExtend,
  maskOf,
} from './eval.js';

interface Scope {
  path: string;
  params: Map<string, number>;
  /** a parameter without a range takes the signedness of its declared value */
  psigned: Map<string, boolean>;
  /** a ranged parameter's width (32 otherwise) */
  pwidth: Map<string, number>;
  /** full-width words of a ranged parameter wider than 32 bits (F47) */
  pwide: Map<string, { words: number[]; width: number }>;
  /** unsized parameters whose value holds a 2^31+ decimal (F113) */
  pbig: Set<string>;
  /** parameters without a size of their own: unsized decimals throughout */
  punsized: Set<string>;
  /** lowest index of a ranged parameter; null when its range ascends */
  plsb: Map<string, number | null>;
  /** declared lowest index of a vector, where it is not 0 (F154) */
  lsb: Map<string, number>;
  /** local name -> kind + flat name */
  names: Map<
    string,
    | { kind: 'sig' | 'mem' | 'fn'; flat: string }
    | { kind: 'mem2d'; flat: string; base0: number; size0: number; base1: number; size1: number }
  >;
}

/** an instantiation override: the expression (parent parameters already
 * inlined as literals), its value for an unranged target, and ITS OWN
 * signedness (F14). The expression is kept because a ranged target
 * re-evaluates it at the declared width (F37). */
interface Override {
  e?: RtExpr;
  v: number;
  s: boolean;
}

/** the names local to a function body: its arguments and its result */
type Locals = Map<string, { width: number; lsb: number; signed?: boolean }>;

const EMPTY_DESIGN: Design = {
  name: '',
  aliases: new Map(),
  signals: new Map(),
  memories: new Map(),
  order: [],
  assigns: [],
  inits: [],
  processes: [],
  functions: new Map(),
};

/** spread clones must not carry the evaluator's per-node width/sign caches,
 * which evalConst may have stashed on the AST during elaboration (F10) */
function scrub<T extends object>(c: T): T {
  const r = c as Record<string, unknown>;
  delete r._sw;
  delete r._ss;
  delete r._cc;
  delete r._ac;
  delete r._wd;
  return c;
}

interface PortInfo {
  name: string;
  dir: 'input' | 'output' | 'inout';
  flat: string;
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
  };
  instantiate(top, '', new Map(), modules, out, new Set());
  return out;
}

function flatName(path: string, name: string): string {
  return path ? path + '.' + name : name;
}

/** does the expression name a parameter held at more than 32 bits
 * (scope.pwide)? Such a derived value must go the wide path too:
 * localparam DIV = FREQ / BAUD with FREQ = 3000000000 (F125) */
function refsBigParam(e: Expr, pbig: { size: number; has(n: string): boolean }): boolean {
  if (pbig.size === 0) return false;
  const node = e as unknown as Record<string, unknown>;
  if (node.type === 'id') return pbig.has(node.name as string);
  for (const k of ['l', 'r', 'e', 'c', 't', 'f', 'count']) {
    const sub = node[k] as Expr | undefined;
    if (sub && typeof sub === 'object' && 'type' in sub && refsBigParam(sub, pbig)) return true;
  }
  const parts = node.parts as Expr[] | undefined;
  if (Array.isArray(parts)) return parts.some((x) => refsBigParam(x, pbig));
  return false;
}

function paramRangeWidth(
  range: { msb: RtExpr; lsb: RtExpr },
  params: Map<string, number>,
  psigned: Map<string, boolean>,
  pwidth: Map<string, number>,
  pwide?: Map<string, { words: number[]; width: number }>,
): number {
  // parameters accept ascending ranges: [0:7] is 8 bits (F22)
  const a = evalConst(range.msb, params, psigned, undefined, undefined, pwidth, pwide);
  const b = evalConst(range.lsb, params, psigned, undefined, undefined, pwidth, pwide);
  return Math.abs(a - b) + 1;
}

const numNode = (value: number): Expr => ({
  type: 'num',
  width: 32,
  value: value >>> 0,
  signed: true,
});

/** is this an elaborated expression without names, so a constant? */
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

/** Selects of a ranged parameter inside a constant expression, rebased to
 * its declared range (F154). Returns the node itself when nothing applies. */
function rebaseParams<T extends Expr | null>(
  e: T,
  scope: Pick<Scope, 'plsb' | 'psigned' | 'pwidth'>,
): T {
  if (!e || scope.plsb.size === 0) return e;
  const ctx = {
    design: EMPTY_DESIGN,
    LW: Object.fromEntries(scope.pwidth),
    LS: Object.fromEntries(scope.psigned),
  };
  const at = (x: Expr, off: number): Expr =>
    rebase(
      x,
      off,
      () => exprWidth(x, ctx),
      () => exprSigned(x, ctx),
    );
  const walk = (x: Expr): Expr => {
    const node = x as unknown as Record<string, unknown>;
    const copy: Record<string, unknown> = { ...node };
    for (const k of ['l', 'r', 'e', 'c', 't', 'f', 'count'])
      if (node[k] && typeof node[k] === 'object') copy[k] = walk(node[k] as Expr);
    if (Array.isArray(node.parts)) copy.parts = (node.parts as Expr[]).map(walk);
    if (x.type === 'sel' && scope.plsb.has(x.name)) {
      const off = scope.plsb.get(x.name)!;
      if (off === null) throw new Error(`select on a parameter with an ascending range: ${x.name}`);
      const sel = x.sel;
      if (sel.type === 'bit') copy.sel = { type: 'bit', idx: at(walk(sel.idx), off) };
      else if (sel.type === 'part')
        copy.sel = { type: 'part', msb: at(walk(sel.msb), off), lsb: at(walk(sel.lsb), off) };
      else throw new Error(`indexed part-select on a parameter: ${x.name}`);
    }
    return scrub(copy) as unknown as Expr;
  };
  return walk(e) as T;
}

/** honest x-init (D13) at the signal's width; SystemVerilog's 2-state types
 * (bit, int) start at 0 instead */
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

function instantiate(
  mod: Module,
  path: string,
  overrides: Map<string, Override>,
  modules: Map<string, Module>,
  out: Design,
  stack: Set<string>,
): PortInfo[] {
  if (stack.has(mod.name)) throw new Error('recursive instantiation of module ' + mod.name);
  stack = new Set(stack).add(mod.name);

  const scope: Scope = {
    path,
    params: new Map(),
    psigned: new Map(),
    pwide: new Map(),
    pwidth: new Map(),
    pbig: new Set(),
    punsized: new Set(),
    plsb: new Map(),
    lsb: new Map(),
    names: new Map(),
  };
  const orderedParams: string[] = [];

  // --- pass A: parameters ---
  // Declaration-ordered defs; overridable = `parameter` (header or item), not localparam.
  // An enum def carries its base type's width and signedness explicitly:
  // the members are constants OF the base type, not plain parameters (F120).
  const defs: {
    name: string;
    value: Expr;
    overridable: boolean;
    range: Range | null;
    signed?: boolean;
    enum?: { width: number | null; signed: boolean };
  }[] = [];
  for (const p of mod.params)
    defs.push({
      name: p.name,
      value: p.value,
      overridable: true,
      range: p.range ?? null,
      signed: p.signed,
    });
  // SystemVerilog enums (stage 2): every member is a module constant --
  // localparam-like, never overridable. Members and parameters share one
  // declaration-ordered list, so a localparam may use a member declared
  // above it (F120). An unvalued member counts up from its predecessor
  // (the first from 0) in the base type's width and signedness.
  const pushEnum = (espec: EnumTypeSpec) => {
    const base = espec.base;
    // default base is int (32-bit signed 2-state); a kwd base without a
    // range is 1 bit (logic, bit) or 32 (int, integer); a ranged base
    // takes its range's width. Sign comes from the base (F120).
    const en =
      !base || base.kind === 'int'
        ? { width: 32, signed: true }
        : base.range
          ? { width: null, signed: !!base.signed }
          : { width: 1, signed: !!base.signed };
    let prev: string | null = null;
    for (const m of espec.members) {
      const one = { type: 'num', width: 32, value: 1, signed: true } as unknown as Expr;
      const zero = { type: 'num', width: 32, value: 0, signed: true } as unknown as Expr;
      const value: Expr =
        m.value ??
        (prev === null
          ? zero
          : ({ type: 'bin', op: '+', l: { type: 'id', name: prev }, r: one } as unknown as Expr));
      defs.push({
        name: m.name,
        value,
        overridable: false,
        range: base?.range ?? null,
        enum: en,
      });
      prev = m.name;
    }
  };
  for (const item of mod.items) {
    if (item.type === 'paramdecl') {
      for (const p of item.params)
        defs.push({
          name: p.name,
          value: p.value,
          overridable: item.kind === 'parameter',
          range: item.range,
          signed: item.signed,
        });
    } else if (item.type === 'typedef' && item.base.t === 'enum') {
      pushEnum(item.base);
    } else if (item.type === 'decl' && item.kind === 'enum' && item.enum) {
      pushEnum(item.enum);
    }
  }

  const resolvedOverrides = new Map<string, Override>();
  const overridable = defs.filter((d) => d.overridable);
  for (const [k, v] of overrides) {
    const name = k.startsWith('#') ? overridable[Number(k.slice(1))]?.name : k;
    if (name == null || !defs.some((d) => d.name === name && d.overridable))
      throw new Error(
        `invalid parameter override ${k.startsWith('#') ? '#' + k.slice(1) : '.' + k} on module ${mod.name}`,
      );
    resolvedOverrides.set(name, v);
  }
  const psLW: Record<string, number> = {};
  const psLS: Record<string, boolean> = {};
  for (const def of defs) {
    const d = {
      ...def,
      value: rebaseParams(def.value, scope),
      range: def.range && {
        msb: rebaseParams(def.range.msb, scope),
        lsb: rebaseParams(def.range.lsb, scope),
      },
    };
    orderedParams.push(d.name);
    const ov = resolvedOverrides.get(d.name);
    // a ranged parameter is unsigned unless declared signed, and masked to
    // its range (F13); an
    // unranged one takes the signedness of its value -- the override's
    // own, when overridden (F14), else the declared default's (F9).
    // An enum member instead takes the width and sign of its BASE type:
    // a signed base makes signed members, and a base without a range is
    // 1 bit (logic) or 32 (int), never 32-bit-by-default (F120)
    const ranged = d.range != null || (d.enum != null && d.enum.width != null);
    const w =
      d.range != null
        ? Math.min(
            paramRangeWidth(d.range, scope.params, scope.psigned, scope.pwidth, scope.pwide),
            32,
          )
        : (d.enum?.width ?? 32);
    const wFull =
      d.range != null
        ? paramRangeWidth(d.range, scope.params, scope.psigned, scope.pwidth, scope.pwide)
        : (d.enum?.width ?? 32);
    const sgn = d.enum
      ? d.enum.signed
      : ranged || d.signed
        ? !!d.signed
        : ov != null
          ? ov.s
          : exprSigned(d.value as RtExpr, { design: EMPTY_DESIGN, LW: psLW, LS: psLS });
    // the value runs at the larger of its own and the declared width
    // unless an arithmetic op carries to its top (then 32 bits), and
    // extends by its own sign, matching Icarus for ~8'h0F, -8'sd1,
    // narrow sums, and ~A into a wider range alike (F18/F20/F35/F37/F38)
    const dw = ranged ? w : undefined;
    let val =
      ov != null
        ? (ov.e ? evalConstParamValue(ov.e, new Map(), undefined, undefined, dw) : ov.v) >>> 0
        : evalConstParamValue(
            d.value,
            scope.params,
            scope.psigned,
            scope.pwidth,
            dw,
            scope.pwide,
          ) >>> 0;
    if (ranged) val = (val & maskOf(w)) >>> 0;
    const lk = (n: string) => {
      const wide = scope.pwide.get(n);
      const signed = scope.psigned.get(n) ?? false; // an unranged value has a sign too (F132)
      const unsized = scope.punsized.has(n);
      if (wide) return { words: wide.words, width: wide.width, signed, unsized };
      if (scope.params.has(n))
        return {
          words: [scope.params.get(n)! >>> 0],
          width: scope.pwidth.get(n) ?? 32,
          signed,
          unsized,
        };
      return null;
    };
    let pw = w;
    let psgn = sgn;
    const from = ov != null ? (ov.e ?? null) : d.value;
    if (d.signed && !ranged && from && !carriesArith(from as RtExpr)) {
      // `signed` with no range keeps the value's own width, so
      // `localparam signed S = 8'hff` is -1 (LRM 12.2)
      const design = EMPTY_DESIGN;
      pw = Math.min(exprWidth(from as RtExpr, { design, LW: psLW }), 32);
      val = signExtend((val & maskOf(pw)) >>> 0, pw) >>> 0;
    }
    if (!ranged) {
      // an unsized parameter whose value holds a 2^31+ decimal keeps the
      // value's own width and sign, as Icarus does (F113): localparam
      // P = 3000000000 + 5 is the positive 3000000005, not a negative
      // 32-bit pattern, and P = 3000000000 * 5 keeps all 34 bits
      const src = ov != null ? (ov.e ?? null) : d.value;
      if (src && isUnsized(src as RtExpr, lk)) scope.punsized.add(d.name);
      if (src && (containsBigLit(src as RtExpr) || refsBigParam(src as Expr, scope.pwide))) {
        const r = evalBigLitWide(src as RtExpr, lk, true);
        if (r) {
          // a parameter is at least an integer wide, and no wider than it
          // has to be when its value has no size: FREQ - FREQ - 1 is -1
          const width = Math.max(r.w, 32);
          const words: number[] = [];
          let b = r.s ? BigInt.asUintN(width, BigInt.asIntN(r.w, r.big)) : r.big;
          for (let i = 0; i < Math.ceil(width / 32); i++) {
            words.push(Number(b & 0xffffffffn) >>> 0);
            b >>= 32n;
          }
          if (width > 32) {
            scope.pwide.set(d.name, { words, width });
            scope.pbig.add(d.name);
          }
          val = words[0];
          pw = width;
          psgn = r.s;
        }
      }
    }
    if (wFull > 32) {
      // a ranged parameter wider than 32 bits keeps its full value for
      // wide-constant contexts (F47); the capped 32-bit value stays for
      // every other use
      const src = ov != null && ov.e ? ov.e : ov != null && !ov.e ? null : d.value;
      const words = src ? evalWideConst(src as RtExpr, wFull, lk) : null;
      if (words) scope.pwide.set(d.name, { words: Array.from(words), width: wFull });
    }
    if (d.range) {
      const at = (e: Expr): number =>
        evalConst(e, scope.params, scope.psigned, undefined, undefined, scope.pwidth, scope.pwide) |
        0;
      const [msb, lsb] = [at(d.range.msb), at(d.range.lsb)];
      if (lsb !== 0) scope.plsb.set(d.name, lsb <= msb ? lsb : null);
      else if (msb < 0) scope.plsb.set(d.name, null);
    }
    scope.params.set(d.name, val);
    scope.psigned.set(d.name, psgn);
    scope.pwidth.set(d.name, pw);
    psLW[d.name] = pw;
    psLS[d.name] = psgn;
  }

  // --- expand generate blocks ---
  const genvars = new Set<string>();
  for (const item of mod.items) {
    if (item.type === 'genvar') for (const n of item.names) genvars.add(n);
  }
  let items = expandGenerate(
    mod.items,
    scope.params,
    genvars,
    scope.psigned,
    scope.pwidth,
    scope.pwide,
    (e) => rebaseParams(e, scope),
  );
  const constAt = (e: Expr): number =>
    evalConst(
      rebaseParams(e, scope),
      scope.params,
      scope.psigned,
      undefined,
      undefined,
      scope.pwidth,
      scope.pwide,
    );
  /** width and lowest index of a vector (F154) */
  const vector = (range: Range | null): { width: number; lsb: number } => {
    if (!range) return { width: 1, lsb: 0 };
    const lsb = constAt(range.lsb) | 0;
    const width = (constAt(range.msb) | 0) - lsb + 1;
    if (width < 1) throw new Error('invalid range width: ' + width);
    if (width > 1024) throw new Error('signal widths > 1024 are not supported');
    return { width, lsb };
  };

  // SystemVerilog typedefs (stage 2): resolve `name_t x, y;` and inline
  // enum variables into plain declarations before the declaration pass.
  // An enum with no stated base is SV's default: int (32-bit signed,
  // 2-state).
  const typedefs = new Map<string, TypeSpec>();
  for (const it of items) if (it.type === 'typedef') typedefs.set(it.name, it.base);
  const typeToDecl = (ts: TypeSpec, names: string[], inits?: Decl['inits']): Decl => {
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
  };
  items = items.map((it) => {
    if (it.type === 'typeddecl') {
      const ts = typedefs.get(it.tname);
      if (!ts)
        throw new Error(`unknown type '${it.tname}' in the declaration of ${it.names.join(', ')}`);
      return typeToDecl(ts, it.names, it.inits);
    }
    if (it.type === 'decl' && it.kind === 'enum') return typeToDecl(it.enum!, it.names, it.inits);
    return it;
  });

  // --- pass B: declarations (ports, nets, memories, functions) ---
  const ranged = new Map<string, number>();
  const SCALAR = { width: 1, lsb: 0 };
  const declare = (
    name: string,
    dir: 'input' | 'output' | 'inout' | null,
    kind: 'wire' | 'reg' | 'logic' | 'bit' | null,
    range: Range | null,
    { width, lsb }: { width: number; lsb: number },
    signed = false,
    twoState = false,
  ) => {
    const flat = flatName(path, name);
    // SystemVerilog logic/bit are procedurally and continuously
    // assignable alike; the kernel's reg already is, so they lower to
    // it (bit is 2-state: it reads 0, never x, before any write)
    const k = kind === 'logic' || kind === 'bit' ? 'reg' : kind;
    declareSignal(out, flat, dir, k, width, signed, twoState || kind === 'bit');
    if (!scope.names.has(name)) scope.names.set(name, { kind: 'sig', flat });
    if (range) {
      const had = ranged.get(name);
      if (had !== undefined && had !== lsb)
        throw new Error(`${name} is declared with lowest index ${had} and again with ${lsb}`);
      ranged.set(name, lsb);
      if (lsb !== 0) {
        scope.lsb.set(name, lsb);
        out.signals.get(flat)!.lsb = lsb;
      }
    }
  };

  // Verilog-2001: in an ANSI port list, a bare identifier after a
  // directed port inherits that port's direction, kind, range and sign
  // (`input [7:0] a, b` makes b an 8-bit input). A bare name with no
  // preceding directed port is an old-style port, resolved by the
  // body's decl items as before.
  let prevAnsi: (typeof mod.ports)[number] | null = null;
  for (const p of mod.ports) {
    const eff = p.type === 'ansi' ? p : prevAnsi;
    if (p.type === 'ansi') prevAnsi = p;
    if (eff && eff.type === 'ansi')
      declare(p.name, eff.dir, eff.kind, eff.range, vector(eff.range), !!eff.signed);
    else declare(p.name, null, null, null, SCALAR);
  }
  for (const item of items) {
    if (item.type !== 'decl') continue;
    const isInteger = item.kind === 'integer' || item.kind === 'int';
    const vec = isInteger ? { width: 32, lsb: 0 } : vector(item.range);
    const w = vec.width;
    const kind = isInteger ? 'reg' : (item.kind as 'wire' | 'reg' | 'logic' | 'bit' | null);
    const twoState = item.kind === 'int';
    item.names.forEach((n, i) => {
      const mdim = item.mdims?.[i] ?? null;
      const dim = item.dims?.[i] ?? null;
      if (mdim && mdim.length > 1) {
        if (mdim.length > 2)
          throw new Error('arrays with more than 2 dimensions are not supported: ' + n);
        const a0 = constAt(mdim[0].msb) | 0,
          b0 = constAt(mdim[0].lsb) | 0;
        const a1 = constAt(mdim[1].msb) | 0,
          b1 = constAt(mdim[1].lsb) | 0;
        const base0 = Math.min(a0, b0),
          size0 = Math.abs(a0 - b0) + 1;
        const base1 = Math.min(a1, b1),
          size1 = Math.abs(a1 - b1) + 1;
        const flat = flatName(path, n);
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
        const a = constAt(dim.msb) | 0,
          b = constAt(dim.lsb) | 0;
        const base = Math.min(a, b),
          size = Math.abs(a - b) + 1;
        const flat = flatName(path, n);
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
        declare(n, item.dir, kind, item.range, vec, !!item.signed || isInteger, twoState);
      }
    });
  }
  for (const item of items) {
    if (item.type !== 'function') continue;
    const flat = flatName(path, item.name);
    scope.names.set(item.name, { kind: 'fn', flat });
  }

  // --- pass C: behavior (assigns, always, initial, functions) ---
  const implicitDeclare = (name: string): string => {
    declare(name, null, 'wire', null, SCALAR);
    return scope.names.get(name)!.flat;
  };

  /** index `i` of a vector or array dimension whose lowest index is `off` */
  const indexAt = (i: Expr, off: number, locals?: Locals, cut = false): Expr => {
    const idx = cloneExpr(i, locals);
    const ctx = {
      design: out,
      LW: locals && Object.fromEntries([...locals].map(([n, l]) => [n, l.width])),
    };
    const width = () => exprWidth(idx, ctx);
    const signed = () => exprSigned(idx, ctx);
    // an index that joins other arithmetic needs the cut even at offset 0
    if (off === 0 && cut && !isConstNode(idx) && (signed() || width() < 32)) {
      const at = rebase(idx, 1, width, signed) as Extract<Expr, { type: 'bin' }>;
      return { ...at, r: numNode((at.r as { value: number }).value - 1) };
    }
    return rebase(idx, off, width, signed);
  };

  const mem2dIndex = (
    r: { base0: number; size1: number; base1: number },
    sels: any[] | null | undefined,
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

  const resolve = (name: string, locals?: Locals) => {
    const local = locals?.get(name);
    if (local) return { kind: 'local' as const, flat: name, lsb: local.lsb };
    if (name.includes('.')) {
      const flat = flatName(path, name);
      if (out.memories.has(flat)) return { kind: 'mem' as const, flat };
      const sig = out.signals.get(flat);
      if (sig) return { kind: 'sig' as const, flat, lsb: sig.lsb ?? 0 };
      throw new Error('unknown hierarchical reference: ' + name);
    }
    if (scope.params.has(name))
      return {
        kind: 'param' as const,
        value: scope.params.get(name)!,
        signed: scope.psigned.get(name) ?? false,
        width: scope.pwidth.get(name) ?? 32,
        wide: scope.pwide.get(name),
        big: scope.pbig.has(name),
        unsized: scope.punsized.has(name),
      };
    const ent = scope.names.get(name);
    if (ent) return ent.kind === 'sig' ? { ...ent, lsb: scope.lsb.get(name) ?? 0 } : ent;
    return { kind: 'sig' as const, flat: implicitDeclare(name), lsb: 0 };
  };

  function cloneExpr(e: Expr, locals?: Locals): RtExpr {
    switch (e.type) {
      case 'num':
        // a fresh node per use: instances evaluate literals in their own
        // contexts, and the evaluator caches context on the node (F10)
        return {
          type: 'num',
          width: e.width,
          value: e.value,
          ...(e.signed ? { signed: true } : {}),
          ...(e.xmask ? { xmask: e.xmask } : {}),
          ...(e.zmask ? { zmask: e.zmask } : {}),
          ...((e as { wideWords?: number[] }).wideWords
            ? { wideWords: (e as { wideWords?: number[] }).wideWords }
            : {}),
          ...((e as { wideX?: number[] }).wideX
            ? { wideX: (e as { wideX?: number[] }).wideX }
            : {}),
          ...((e as { wideZ?: number[] }).wideZ
            ? { wideZ: (e as { wideZ?: number[] }).wideZ }
            : {}),
          ...((e as { unsized?: boolean }).unsized ? { unsized: true } : {}),
          ...((e as { fill?: string }).fill ? { fill: (e as { fill?: string }).fill } : {}),
          ...((e as { uwidth?: number }).uwidth
            ? { uwidth: (e as { uwidth?: number }).uwidth }
            : {}),
        };
      case 'id': {
        const r = resolve(e.name, locals);
        if (r.kind === 'param')
          return {
            type: 'num',
            width: r.width,
            value: r.value,
            ...(r.signed ? { signed: true } : {}),
            ...(r.wide ? { wideWords: r.wide.words, width: r.wide.width } : {}),
            // the substituted literal behaves like the unsized decimal it
            // came from: runtime expressions take the wide path (F113)
            ...(r.unsized ? { unsized: true } : {}),
            ...(r.big ? { uwidth: r.wide ? r.wide.width : r.width } : {}),
          };
        if (r.kind === 'mem' || r.kind === 'mem2d')
          throw new Error('memory used without an index: ' + e.name);
        return { type: 'id', name: r.flat };
      }
      case 'sel': {
        const r = resolve(e.name, locals);
        if (r.kind === 'param') throw new Error('select on parameter: ' + e.name);
        if (r.kind === 'mem2d') {
          return {
            type: 'memread',
            name: r.flat,
            idx: mem2dIndex(r, (e as any).sels, locals, e.name),
          };
        }
        if ((e as any).sels)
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
        const count = evalConst(cloneExpr(e.count, locals), new Map());
        if (count < 1 || count > 1024) throw new Error('invalid replication count: ' + count);
        const inner = e.parts.map((p) => cloneExpr(p, locals) as Expr);
        const parts: Expr[] = [];
        for (let i = 0; i < count; i++) parts.push(...inner);
        return { type: 'concat', parts };
      }
      case 'call': {
        const ent = scope.names.get(e.name);
        if (!ent || ent.kind !== 'fn') throw new Error('unknown function: ' + e.name);
        return scrub({
          ...e,
          name: ent.flat,
          args: e.args.map((a) => cloneExpr(a, locals) as Expr),
        });
      }
      case 'sys':
        return e.args ? scrub({ ...e, args: e.args.map((a) => cloneExpr(a, locals) as Expr) }) : e;
    }
    throw new Error('cannot elaborate expression: ' + (e as { type?: string })?.type);
  }

  function lsbOf(r: object): number {
    return (r as { lsb?: number }).lsb ?? 0;
  }

  /** a select, rebased so that the vector's lowest bit is bit 0 (F154) */
  function cloneSel(sel: any, lsb0: number, locals?: Locals): any {
    if (sel.type === 'bit') return { type: 'bit', idx: indexAt(sel.idx, lsb0, locals) };
    if (sel.type === 'part') {
      const msb = indexAt(sel.msb, lsb0, locals);
      const lsb = indexAt(sel.lsb, lsb0, locals);
      if (isConstNode(msb) && isConstNode(lsb) && constPos(msb) < constPos(lsb))
        throw new Error('part-select bounds are reversed');
      return { type: 'part', msb, lsb };
    }
    // [base +: w] / [base -: w] both become plus-form with a constant width
    const w = evalConst(cloneExpr(sel.width, locals), new Map()) | 0;
    if (w < 1) throw new Error('invalid part-select width: ' + w);
    const off = sel.type === 'plus' ? lsb0 : lsb0 + w - 1;
    return { type: 'plus', base: indexAt(sel.base, off, locals), width: numNode(w) };
  }

  function cloneLValue(
    lv: { name: string; sel: Expr | null } | RtLValue,
    locals?: Locals,
  ): RtLValue {
    const l = lv as {
      name: string;
      sel: { type: string; idx?: Expr; msb?: Expr; lsb?: Expr } | null;
    };
    const r = resolve(l.name, locals);
    if (r.kind === 'param') throw new Error('assignment to parameter: ' + l.name);
    if (r.kind === 'mem2d') {
      return {
        name: r.flat,
        sel: { type: 'bit', idx: mem2dIndex(r, (l as any).sels, locals, l.name) },
        mem: true,
      };
    }
    if ((l as any).sels)
      throw new Error(
        r.kind === 'mem'
          ? `writing part of a memory word is not supported: ${l.name}`
          : `too many selects on ${l.name}`,
      );
    if (r.kind === 'mem') {
      if (!l.sel || l.sel.type !== 'bit')
        throw new Error('memory writes need a word index: ' + l.name);
      return {
        name: r.flat,
        sel: { type: 'bit', idx: cloneExpr(l.sel.idx!, locals) as Expr },
        mem: true,
      };
    }
    if (!l.sel) return { name: r.flat, sel: null };
    return { name: r.flat, sel: cloneSel(l.sel, lsbOf(r), locals) };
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
            lv: cloneLValue(s.init.lv as never, locals) as never,
            expr: cloneExpr(s.init.expr, locals) as Expr,
          },
          cond: cloneExpr(s.cond, locals) as Expr,
          step: {
            lv: cloneLValue(s.step.lv as never, locals) as never,
            expr: cloneExpr(s.step.expr, locals) as Expr,
          },
          body: cloneStmt(s.body, locals),
        };
      case 'delay':
        return { ...s, stmt: s.stmt ? cloneStmt(s.stmt, locals) : null };
      case 'syscall':
        return {
          ...s,
          args: s.args.map((a) => {
            if ((a as Str).type === 'str') return a;
            if ((s.name === 'readmemh' || s.name === 'readmemb') && (a as Expr).type === 'id') {
              const r = resolve((a as { name: string }).name, locals);
              if (r.kind === 'mem' || r.kind === 'mem2d') return { type: 'id', name: r.flat };
            }
            return cloneExpr(a as Expr, locals) as Expr;
          }),
        };
      case 'nba':
      case 'ba':
        return {
          ...s,
          lv: cloneLValue(s.lv as never, locals) as never,
          expr: cloneExpr(s.expr, locals) as Expr,
        };
    }
    throw new Error('cannot elaborate statement: ' + (s as { type?: string })?.type);
  }

  // functions first so bodies referencing them clone cleanly, and their
  // headers before any body, which may call a later one
  const bodies: (() => void)[] = [];
  for (const item of items) {
    if (item.type !== 'function') continue;
    const result = { ...vector(item.range), ...(item.signed ? { signed: true } : {}) };
    const locals: Locals = new Map(
      item.inputs.map((inp) => [
        inp.name,
        { ...vector(inp.range), ...(inp.signed ? { signed: true } : {}) },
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
    out.functions.set(scope.names.get(item.name)!.flat, fn);
    bodies.push(() => (fn.body = cloneStmt(item.body, locals)));
  }
  for (const body of bodies) body();

  // a net declared with a value is a continuous assign; a VARIABLE's value
  // is an initializer, evaluated once before time 0 (LRM 6.2.1)
  const declInit = (name: string, kind: Decl['kind'], e: Expr): void => {
    const ent = scope.names.get(name)!;
    const a = { lv: { name: ent.flat, sel: null }, expr: cloneExpr(e) };
    (kind === null || kind === 'wire' ? out.assigns : out.inits).push(a);
  };
  for (const p of mod.ports) if (p.type === 'ansi' && p.init) declInit(p.name, p.kind, p.init);

  for (const item of items) {
    switch (item.type) {
      case 'decl':
        for (const di of item.inits ?? []) if (di.init) declInit(di.name, item.kind, di.init);
        break;
      case 'assign':
        out.assigns.push({ lv: cloneLValue(item.lv as never), expr: cloneExpr(item.expr) });
        break;
      case 'always': {
        const body = cloneStmt(item.body);
        if (item.sens === null) {
          if (body.type !== 'delay' || body.n === 0)
            throw new Error('free-running always must start with a nonzero # delay');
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
          const sens = item.sens.map((s: SensItem) => ({
            edge: s.edge,
            sig: resolveSig(s.sig),
          }));
          out.processes.push({ kind: hasEdge ? 'edge' : 'comb', sens, body });
        }
        break;
      }
      case 'initial':
        out.processes.push({ kind: 'initial', sens: [], body: cloneStmt(item.body) });
        break;
      case 'inst': {
        const child = modules.get(item.mod);
        if (!child) throw new Error('unknown module: ' + item.mod);
        const childPath = flatName(path, item.inst);
        const childOverrides = new Map<string, Override>();
        item.params.forEach((c: Conn, i: number) => {
          if (!c.expr) return;
          const oe = cloneExpr(c.expr);
          const os = exprSigned(oe, { design: EMPTY_DESIGN, LW: {}, LS: {} });
          childOverrides.set(c.name ?? '#' + i, {
            // same width rule as a declared value (F18, F35, F37)
            e: oe,
            v: evalConstParamValue(oe, new Map()),
            // the override brings its own signedness (F14)
            s: os,
          });
        });
        const ports = instantiate(child, childPath, childOverrides, modules, out, stack);
        connect(item.conns, ports, item.inst);
        break;
      }
    }
  }

  function resolveSig(name: string): string {
    const r = resolve(name);
    if (r.kind === 'param' || r.kind === 'mem' || r.kind === 'mem2d')
      throw new Error('invalid sensitivity target: ' + name);
    return r.flat;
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
      if (!expr) continue; // unconnected: inputs stay 0, outputs float
      if (port.dir === 'inout') {
        const cloned = cloneExpr(expr);
        if (cloned.type !== 'id')
          throw new Error(`inout port .${port.name} must connect to a plain signal`);
        // alias both names to one net (bidirectional bus)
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

  // --- port info for the parent ---
  return mod.ports.map((p) => {
    const name = p.type === 'ansi' ? p.name : p.name;
    const flat = scope.names.get(name)?.flat ?? flatName(path, name);
    const sig = out.signals.get(flat);
    const dir = sig?.dir;
    if (!dir) throw new Error(`port ${name} of ${mod.name} has no direction`);
    return { name, dir, flat };
  });
}

/** Collect flat signal/memory names read by an elaborated expression/statement. */
export function collectReads(
  node: RtExpr | RtStmt | null,
  design: Design,
  into: Set<string>,
  skip?: Set<string>,
): Set<string> {
  const seenFns = new Set<string>();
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
        const sel = (s.lv as RtLValue).sel;
        if (sel) {
          if (sel.type === 'bit') walkExpr(sel.idx, locals);
          else if (sel.type === 'part') {
            walkExpr(sel.msb, locals);
            walkExpr(sel.lsb, locals);
          } else {
            walkExpr((sel as { base: RtExpr }).base, locals);
          }
        }
        return;
      }
    }
  };
  if (node && 'type' in (node as object)) {
    const t = (node as { type: string }).type;
    if (['block', 'if', 'case', 'delay', 'syscall', 'nba', 'ba'].includes(t))
      walkStmt(node as RtStmt);
    else walkExpr(node as RtExpr);
  }
  return into;
}

/** Collect flat signal names written (BA or NBA) by an elaborated statement. */
export function collectWrites(s: RtStmt | null, into: Set<string>): Set<string> {
  if (!s) return into;
  switch (s.type) {
    case 'block':
      s.stmts.forEach((st) => collectWrites(st, into));
      break;
    case 'if':
      collectWrites(s.then, into);
      collectWrites(s.else, into);
      break;
    case 'case':
      s.items.forEach((it) => collectWrites(it.body, into));
      break;
    case 'for':
      into.add((s.init.lv as RtLValue).name);
      into.add((s.step.lv as RtLValue).name);
      collectWrites(s.body, into);
      break;
    case 'delay':
      collectWrites(s.stmt, into);
      break;
    case 'nba':
    case 'ba':
      into.add((s.lv as RtLValue).name);
      break;
  }
  return into;
}

function substExpr(e: Expr, env: Map<string, number>): Expr {
  if (env.size === 0) return e;
  switch (e.type) {
    case 'id':
      if (env.has(e.name))
        return { type: 'num', width: 32, value: env.get(e.name)! >>> 0, signed: true };
      return e;
    case 'sel': {
      const sels = (e as any).sels ? (e as any).sels.map((s: any) => substSel(s, env)) : undefined;
      return { ...e, sel: substSel(e.sel, env), ...(sels ? { sels } : {}) };
    }
    case 'un':
      return { ...e, e: substExpr(e.e, env) };
    case 'bin':
      return { ...e, l: substExpr(e.l, env), r: substExpr(e.r, env) };
    case 'cond':
      return { ...e, c: substExpr(e.c, env), t: substExpr(e.t, env), f: substExpr(e.f, env) };
    case 'concat':
      return { ...e, parts: e.parts.map((p) => substExpr(p, env)) };
    case 'repl':
      return { ...e, count: substExpr(e.count, env), parts: e.parts.map((p) => substExpr(p, env)) };
    case 'call':
      return { ...e, args: e.args.map((a) => substExpr(a, env)) };
    case 'sys':
      return e.args ? { ...e, args: e.args.map((a) => substExpr(a, env)) } : e;
    default:
      return e;
  }
}

function substSel(sel: any, env: Map<string, number>): any {
  if (!sel) return sel;
  if (sel.type === 'bit') return { type: 'bit', idx: substExpr(sel.idx, env) };
  if (sel.type === 'part')
    return { type: 'part', msb: substExpr(sel.msb, env), lsb: substExpr(sel.lsb, env) };
  return { ...sel, base: substExpr(sel.base, env), width: substExpr(sel.width, env) };
}

function substStmt(s: Stmt, env: Map<string, number>): Stmt {
  if (env.size === 0) return s;
  switch (s.type) {
    case 'block':
      return { ...s, stmts: s.stmts.map((st) => substStmt(st, env)) };
    case 'if':
      return {
        ...s,
        cond: substExpr(s.cond, env),
        then: substStmt(s.then, env),
        else: s.else ? substStmt(s.else, env) : null,
      };
    case 'case':
      return {
        ...s,
        subject: substExpr(s.subject, env),
        items: s.items.map((it) => ({
          exprs: it.exprs ? it.exprs.map((e) => substExpr(e, env)) : null,
          body: substStmt(it.body, env),
        })),
      };
    case 'for':
      return {
        ...s,
        init: {
          lv: { ...s.init.lv, sel: substSel(s.init.lv.sel, env) },
          expr: substExpr(s.init.expr, env),
        },
        cond: substExpr(s.cond, env),
        step: {
          lv: { ...s.step.lv, sel: substSel(s.step.lv.sel, env) },
          expr: substExpr(s.step.expr, env),
        },
        body: substStmt(s.body, env),
      };
    case 'delay':
      return { ...s, stmt: s.stmt ? substStmt(s.stmt, env) : null };
    case 'syscall':
      return { ...s, args: s.args.map((a) => (a.type === 'str' ? a : substExpr(a, env))) };
    case 'nba':
    case 'ba': {
      const lvSels = (s.lv as any).sels
        ? (s.lv as any).sels.map((sl: any) => substSel(sl, env))
        : undefined;
      return {
        ...s,
        lv: { ...s.lv, sel: substSel(s.lv.sel, env), ...(lvSels ? { sels: lvSels } : {}) },
        expr: substExpr(s.expr, env),
      };
    }
    default:
      return s;
  }
}

function substRange(r: Range | null, env: Map<string, number>): Range | null {
  if (!r || env.size === 0) return r;
  return { msb: substExpr(r.msb, env), lsb: substExpr(r.lsb, env) };
}

function substItem(item: Item, env: Map<string, number>, prefix: string): Item {
  switch (item.type) {
    case 'inst':
      return {
        ...item,
        inst: prefix ? `${prefix}.${item.inst}` : item.inst,
        params: item.params.map((c) => ({ ...c, expr: c.expr ? substExpr(c.expr, env) : null })),
        conns: item.conns.map((c) => ({ ...c, expr: c.expr ? substExpr(c.expr, env) : null })),
      };
    case 'assign':
      return {
        ...item,
        lv: { ...item.lv, sel: substSel(item.lv.sel, env) },
        expr: substExpr(item.expr, env),
      };
    case 'always':
      return { ...item, body: substStmt(item.body, env) };
    case 'initial':
      return { ...item, body: substStmt(item.body, env) };
    case 'decl':
      return {
        ...item,
        range: substRange(item.range, env),
        dims: item.dims ? item.dims.map((d) => substRange(d, env)) : undefined,
        mdims: item.mdims
          ? item.mdims.map((rs) => (rs ? rs.map((d) => substRange(d, env)!) : null))
          : undefined,
        inits: item.inits
          ? item.inits.map((di) => ({
              ...di,
              init: di.init ? substExpr(di.init, env) : null,
              dim: substRange(di.dim ?? null, env),
            }))
          : undefined,
      };
    default:
      return item;
  }
}

function expandGenerate(
  rawItems: Item[],
  params: Map<string, number>,
  genvars: Set<string>,
  psigned: Map<string, boolean>,
  pwidth?: Map<string, number>,
  pwide?: Map<string, { words: number[]; width: number }>,
  rebased: (e: Expr) => Expr = (e) => e,
): Item[] {
  const out: Item[] = [];
  const evalGenExpr = (e: Expr, env: Map<string, number>): number => {
    const merged = new Map(params);
    const sgn = new Map(psigned);
    for (const [k, v] of env) {
      merged.set(k, v);
      sgn.set(k, true); // genvars are integers: signed (F15)
    }
    return evalConst(rebased(e), merged, sgn, undefined, undefined, pwidth, pwide);
  };
  // truth at the condition's own width: 4294967296 is true, though its low
  // 32 bits are 0 (F127)
  const holds = (e: Expr, env: Map<string, number>): boolean =>
    evalGenExpr({ type: 'un', op: '!', e }, env) === 0;
  const expandBody = (body: GenBody, env: Map<string, number>, prefix: string): void => {
    const nextPrefix = body.label ? (prefix ? `${prefix}.${body.label}` : body.label) : prefix;
    expandList(body.items, env, nextPrefix);
  };
  const expandList = (list: GenItem[], env: Map<string, number>, prefix: string): void => {
    for (const item of list) {
      if (item.type === 'genvar') continue;
      if (item.type === 'generate') {
        expandList(item.items, env, prefix);
      } else if (item.type === 'genif') {
        if (holds(item.cond, env)) expandBody(item.then, env, prefix);
        else if (item.else) expandBody(item.else, env, prefix);
      } else if (item.type === 'genfor') {
        const gname = item.init.lv.name;
        if (!genvars.has(gname)) throw new Error(`undeclared genvar: ${gname}`);
        let v = evalGenExpr(item.init.expr, env) | 0;
        let done = false;
        for (let iter = 0; iter <= 1024; iter++) {
          const nextEnv = new Map(env);
          nextEnv.set(gname, v);
          if (!holds(item.cond, nextEnv)) {
            done = true;
            break;
          }
          if (iter === 1024) break; // the condition still holds past the cap
          const iterLabel = item.body.label ? `${item.body.label}[${v}]` : `g[${v}]`;
          const iterPrefix = prefix ? `${prefix}.${iterLabel}` : iterLabel;
          expandList(item.body.items, nextEnv, iterPrefix);
          v = evalGenExpr(item.step.expr, nextEnv) | 0;
        }
        // a silent cap would drop iterations without a trace (F23, F36)
        if (!done) throw new Error('generate for exceeds 1024 iterations');
      } else {
        out.push(substItem(item, env, prefix));
      }
    }
  };
  expandList(rawItems, new Map(), '');
  return out;
}
