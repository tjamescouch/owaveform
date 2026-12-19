import type { Case, Num } from '@owaveform/grammar';
import type {
  Design,
  KernelApi,
  MemoryTable,
  RtExpr,
  RtFunction,
  RtStmt,
  SignalTable,
} from './types.js';
import {
  caseIsWide,
  caseMatchBig,
  evalBig,
  hasWide,
  indexOf,
  insertPlanes,
  isTrue,
  low32,
  maskB,
  narrow,
  signalPlanes,
  slicePlanes,
  wordsToBig,
} from './wide.js';

export function maskOf(w: number): number {
  return w >= 32 ? 0xffffffff : ((1 << w) - 1) >>> 0;
}

/** Reduction-XOR helper shared by interpreter and compiled code. */
export function parity(v: number): number {
  let x = v >>> 0,
    p = 0;
  while (x) {
    p ^= x & 1;
    x >>>= 1;
  }
  return p;
}

/** read bits [lo, lo+w) from a wide signal's word array (w <= 32) */
export function readWideBits(words: Uint32Array, lo: number, w: number): number {
  if (lo < 0 || lo >= words.length * 32) return 0;
  const wi = lo >>> 5,
    off = lo & 31;
  let v = (words[wi] ?? 0) >>> off;
  if (off > 0 && wi + 1 < words.length + 1) v |= ((words[wi + 1] ?? 0) << (32 - off)) >>> 0;
  return (v & maskOf(w)) >>> 0;
}

/** write bits [lo, lo+w) into a wide signal's word array; returns true if changed */
export function writeWideBits(words: Uint32Array, lo: number, w: number, value: number): boolean {
  if (lo < 0) return false;
  let changed = false;
  const v = (value & maskOf(w)) >>> 0;
  for (let i = 0; i < w; i++) {
    const bit = (v >>> i) & 1;
    const pos = lo + i;
    const wi = pos >>> 5;
    if (wi >= words.length) break;
    const m = 1 << (pos & 31);
    const cur = (words[wi] & m) !== 0 ? 1 : 0;
    if (cur !== bit) {
      words[wi] = bit ? words[wi] | m : words[wi] & ~m;
      changed = true;
    }
  }
  return changed;
}

/** the low 32 bits of v << w, for any w (JS shift counts wrap at 32) */
const shl = (v: number, w: number): number => (w >= 32 ? 0 : (v << w) >>> 0);

/** sign-extend a width-masked value to a JS signed 32-bit number */
export function signExtend(v: number, w: number): number {
  if (w >= 32) return v | 0;
  const sh = 32 - w;
  return (v << sh) >> sh;
}

/** bits [lo, lo+w) of a masked value of at most 32 bits; bits outside read 0 */
export function readBits(v: number, lo: number, w: number): number {
  if (lo >= 32 || lo <= -32) return 0;
  return ((lo >= 0 ? v >>> lo : v << -lo) & maskOf(w)) >>> 0;
}

/** `cur`, `width` bits wide, with bits [lo, lo+w) replaced; bits outside drop */
export function writeBits(cur: number, width: number, lo: number, w: number, v: number): number {
  if (lo >= width || lo <= -32) return cur;
  const m = maskOf(w);
  const place = (p: number): number => (lo >= 0 ? p << lo : p >>> -lo) & maskOf(width);
  return ((cur & ~place(m)) | place((v & m) >>> 0)) >>> 0;
}

/** a constant index as a signed position, like indexOf in wide.ts */
export function constPos(e: RtExpr): number {
  if (e.type === 'num' && !(e as { wideWords?: unknown }).wideWords && e.width <= 32) {
    const v = (e.value & maskOf(e.width)) >>> 0;
    return e.signed || e.width === 32 ? signExtend(v, e.width) : v;
  }
  const v = evalConst(e, NO_PARAMS);
  const ctx = { design: NO_DESIGN };
  const w = exprWidth(e, ctx);
  return w >= 32 || exprSigned(e, ctx) ? signExtend(v, w) : v;
}

/** a part-select's low position and width */
export function partOf(sel: { msb: RtExpr; lsb: RtExpr }): [number, number] {
  const lo = constPos(sel.lsb);
  return [lo, constPos(sel.msb) - lo + 1];
}

/** static signedness of an expression (LRM-lite: signed only if all operands signed) */
export function exprSigned(
  e: RtExpr,
  ctx: { design: Design; LW?: Record<string, number>; LS?: Record<string, boolean> },
): boolean {
  switch (e.type) {
    case 'num':
      return !!e.signed;
    case 'id': {
      if (ctx.LW && e.name in ctx.LW) return !!ctx.LS?.[e.name];
      return ctx.design.signals.get(e.name)?.signed ?? false;
    }
    case 'memread':
      return ctx.design.memories.get(e.name)?.signed ?? false;
    case 'un':
      return (e.op === '-' || e.op === '~') && exprSigned(e.e, ctx);
    case 'bin':
      if (['+', '-', '*', '/', '%', '&', '|', '^', '^~', '~^'].includes(e.op))
        return exprSigned(e.l, ctx) && exprSigned(e.r, ctx);
      if (e.op === '<<' || e.op === '>>' || e.op === '>>>' || e.op === '<<<')
        return exprSigned(e.l, ctx);
      return false;
    case 'cond':
      return exprSigned(e.t, ctx) && exprSigned(e.f, ctx);
    case 'call':
      return !!ctx.design.functions.get(e.name)?.signed;
    case 'sys':
      if (e.name === 'signed') return true;
      if (e.name === 'unsigned') return false;
      return false;
    default:
      return false;
  }
}

/*
 * Context-determined width calculus (IEEE 1364-2005 §5.4/5.5). Every operand
 * group — an assignment RHS together with its LHS width, both sides of a
 * comparison, a case subject with its items — evaluates at the group's width
 * W (the max of the self-determined widths involved) and the group's
 * signedness S (true only when every operand is signed). Leaves
 * extend from their declared width to W: sign-extended when S, zero-extended
 * otherwise. Self-determined boundaries (shift counts, concat parts, reduction
 * and logical operands, indices, conditions) start fresh groups. A group wider
 * than 32 bits evaluates with BigInt planes in wide.ts.
 */

const NO_PARAMS = new Map<string, number>();
const NO_DESIGN: Design = {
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

type WidthCtx = { design: Design; LW?: Record<string, number>; LS?: Record<string, boolean> };

/** per-node caches live as non-enumerable properties: invisible to spread
 * clones and JSON, and much faster than WeakMaps on the hot path */
interface Cached {
  _sw?: number;
  _ss?: boolean;
  _cc?: [number, boolean];
  _bl?: boolean;
}

function stash<K extends keyof Cached>(o: object, key: K, value: Cached[K]): void {
  // plain assignment: caches are pure functions of the node, so a spread
  // clone copying them stays correct, and shape transitions stay cheap
  (o as Cached)[key] = value;
}

/** cached self-determined width (constant per node: trees are per-design) */
export function selfWidth(e: RtExpr, ctx: WidthCtx): number {
  let w = (e as Cached)._sw;
  if (w === undefined) stash(e, '_sw', (w = exprWidth(e, ctx)));
  return w;
}

/** cached self-determined signedness */
export function selfSigned(e: RtExpr, ctx: WidthCtx): boolean {
  let s = (e as Cached)._ss;
  if (s === undefined) stash(e, '_ss', (s = exprSigned(e, ctx)));
  return s;
}

/** comparison operands form their own context: common width, common signedness */
export function cmpCtx(e: { l: RtExpr; r: RtExpr }, ctx: WidthCtx): [number, boolean] {
  let c = (e as Cached)._cc;
  if (!c) {
    c = [
      Math.max(selfWidth(e.l, ctx), selfWidth(e.r, ctx)),
      selfSigned(e.l, ctx) && selfSigned(e.r, ctx),
    ];
    stash(e, '_cc', c);
  }
  return c;
}

/** case subject and items form one context (LRM 9.5) */
export function caseCtx(
  s: { subject: RtExpr; items: { exprs: RtExpr[] | null }[] },
  ctx: WidthCtx,
): [number, boolean] {
  let c = (s as Cached)._cc;
  if (!c) {
    let w = selfWidth(s.subject, ctx);
    let sg = selfSigned(s.subject, ctx);
    for (const item of s.items) {
      for (const it of item.exprs ?? []) {
        w = Math.max(w, selfWidth(it, ctx));
        sg = sg && selfSigned(it, ctx);
      }
    }
    stash(s, '_cc', (c = [w, sg]));
  }
  return c;
}

/** width of an assignment target (the select width when the LHS is a select) */
export function lvalueWidth(
  lv: { name: string; sel: unknown; mem?: boolean },
  ctx: WidthCtx,
): number {
  if (lv.mem) return ctx.design.memories.get(lv.name)?.width ?? 32;
  const full =
    ctx.LW && lv.name in ctx.LW ? ctx.LW[lv.name] : (ctx.design.signals.get(lv.name)?.width ?? 32);
  const sel = lv.sel as { type: string; msb?: RtExpr; lsb?: RtExpr; width?: RtExpr } | null;
  if (!sel) return full;
  try {
    if (sel.type === 'bit') return 1;
    if (sel.type === 'part') return partOf({ msb: sel.msb!, lsb: sel.lsb! })[1];
    return evalConst(sel.width!, NO_PARAMS);
  } catch {
    return full; // variable part bounds: over-approximate with the full width
  }
}

/** context of an assignment: max(RHS self width, target width); sign from the RHS */
export function assignCtx(
  lv: { name: string; sel: unknown; mem?: boolean },
  expr: RtExpr,
  ctx: WidthCtx,
): [number, boolean] {
  let c = (expr as { _ac?: [number, boolean] })._ac;
  if (c === undefined) {
    c = [Math.max(selfWidth(expr, ctx), lvalueWidth(lv, ctx)), selfSigned(expr, ctx)];
    (expr as { _ac?: [number, boolean] })._ac = c;
  }
  return c;
}

/** extend a leaf's masked value from its declared width into its context */
function ext(v: number, fromW: number, W: number, S: boolean): number {
  if (!S || fromW >= W || fromW >= 32) return v;
  return (signExtend(v, fromW) & maskOf(W)) >>> 0;
}

/** four-state leaf extension: an x sign bit extends as x, a 1 sign bit as 1 */
function ext4(r: VX, fromW: number, W: number, S: boolean): VX {
  if (!S || fromW >= W || fromW >= 32) return r;
  const add = (maskOf(W) & ~maskOf(fromW)) >>> 0;
  const sb = (1 << (fromW - 1)) >>> 0;
  if (r.x & sb) return { v: r.v, x: (r.x | add) >>> 0 };
  if (r.v & sb) return { v: (r.v | add) >>> 0, x: r.x };
  return r;
}

/** limited z/x-mask of an expression: only z-transparent shapes carry masks */
export function zmaskOf(e: RtExpr, ctx: EvalCtx): number {
  switch (e.type) {
    case 'num': {
      const f = (e as { fill?: string }).fill;
      if (f === 'x' || f === 'z') return 0xffffffff;
      return (((e.zmask ?? 0) | (e.xmask ?? 0)) & maskOf(e.width)) >>> 0;
    }
    case 'id': {
      if (ctx.L && e.name in ctx.L) return 0;
      return ctx.S[e.name]?.zmask ?? 0;
    }
    case 'sel': {
      const sig = ctx.L && e.name in ctx.L ? undefined : ctx.S[e.name];
      if (!sig || sig.wide) return 0;
      return readBits(sig.zmask >>> 0, ...narrowBounds(e.sel as FnSel, ctx));
    }
    case 'cond':
      return isTrue(e.c, ctx) ? zmaskOf(e.t, ctx) : zmaskOf(e.f, ctx);
    case 'concat': {
      let z = 0;
      for (const p of e.parts) {
        const w = exprWidth(p, ctx);
        z = (shl(z, w) | zmaskOf(p, ctx)) >>> 0;
      }
      return z;
    }
    default:
      return 0;
  }
}

export interface EvalCtx {
  S: SignalTable;
  M: MemoryTable;
  K: KernelApi;
  design: Design;
  /** function-local values (shadow signals) and their widths */
  L?: Record<string, number>;
  LW?: Record<string, number>;
  /** local signedness: parameters are signed unless declared otherwise */
  LS?: Record<string, boolean>;
  /** full values of function locals wider than 32 bits (L holds the low word) */
  LBIG?: Record<string, bigint>;
  /** elaboration-time constant evaluation: no design, names are parameters */
  konst?: boolean;
  /** full words of locals wider than 32 bits (2^31+ parameters, F125) */
  LWIDE?: Record<string, number[]>;
}

/** Constant expression evaluation during elaboration: ids resolve via
 * `params` only, with `signed` carrying each parameter's signedness (F9).
 * W/S evaluate in an assignment context instead of self-determined. */
export function evalConst(
  e: RtExpr,
  params: Map<string, number>,
  signed?: Map<string, boolean>,
  W?: number,
  S?: boolean,
  widths?: Map<string, number>,
  wides?: Map<string, { words: number[]; width: number }>,
): number {
  const ctx: EvalCtx = {
    konst: true,
    S: Object.create(null),
    M: Object.create(null),
    K: { time: 0, fn: {} },
    design: {
      name: '',
      aliases: new Map(),
      signals: new Map(),
      memories: new Map(),
      order: [],
      assigns: [],
      inits: [],
      processes: [],
      functions: new Map(),
    },
    L: Object.fromEntries(params),
    LW: paramWidths(params, widths, wides),
    LS: signed ? Object.fromEntries(signed) : {},
    LWIDE: wides ? Object.fromEntries([...wides].map(([k, v]) => [k, v.words])) : undefined,
  };
  return evalExpr(e, ctx, W, S);
}

/** a parameter held at more than 32 bits has its full width here, so that a
 * condition on it tests all of it (F127) */
function paramWidths(
  params: Map<string, number>,
  widths?: Map<string, number>,
  wides?: Map<string, { width: number }>,
): Record<string, number> {
  return Object.fromEntries(
    [...params.keys()].map((k) => [k, wides?.get(k)?.width ?? widths?.get(k) ?? 32]),
  );
}

/**
 * Does a +, - or * reach the top of the expression through operators
 * that keep their operands' carry: ?: branches, the bitwise ops, / and
 * %? Shifts, ~ and everything else cut the walk off (F38).
 */
export function carriesArith(e: RtExpr): boolean {
  if (e.type === 'bin') {
    if (['+', '-', '*'].includes(e.op)) return true;
    if (['|', '&', '^', '~^', '^~', '/', '%'].includes(e.op))
      return carriesArith(e.l) || carriesArith(e.r);
    return false;
  }
  if (e.type === 'cond') return carriesArith(e.t) || carriesArith(e.f);
  return false;
}

/**
 * A parameter value or instance override evaluates in a 32-bit context
 * when a +, - or * carries to its top (through ?:, bitwise ops, / and
 * %, per carriesArith); any other expression runs at the larger of its
 * own width and the parameter's declared width, then extends by its
 * own sign. That is how Icarus sizes ~8'h0F (240), -8'd1 (255) and
 * 4'd15 << 1 (14) on an unranged parameter, keeps the carry in A + B
 * and A ? A+B : B (F18, F35, F38), and widens ~A to a [15:0] target
 * (65335, F37).
 */
export function evalConstParamValue(
  e: RtExpr,
  params: Map<string, number>,
  signed?: Map<string, boolean>,
  widths?: Map<string, number>,
  declWidth?: number,
  wides?: Map<string, { words: number[]; width: number }>,
): number {
  const ctx = paramCtx(params, signed, widths, wides);
  // The 32-bit carry context applies only to a parameter without a range
  // (F42): Icarus evaluates a ranged parameter at the larger of the
  // declared width and the expression's own width, so a / or % after a
  // sum must not see carry bits the declared width has dropped.
  if (declWidth === undefined && carriesArith(e)) {
    return evalExpr(e, ctx, 32, selfSigned(e, ctx));
  }
  const w = Math.min(Math.max(declWidth ?? 0, selfWidth(e, ctx)), 32);
  const s = selfSigned(e, ctx);
  return ext(evalExpr(e, ctx, w, s), w, 32, s) >>> 0;
}

function paramCtx(
  params: Map<string, number>,
  signed?: Map<string, boolean>,
  widths?: Map<string, number>,
  wides?: Map<string, { words: number[]; width: number }>,
): EvalCtx {
  return {
    konst: true,
    S: Object.create(null),
    M: Object.create(null),
    K: { time: 0, fn: {} },
    design: {
      name: '',
      aliases: new Map(),
      signals: new Map(),
      memories: new Map(),
      order: [],
      assigns: [],
      inits: [],
      processes: [],
      functions: new Map(),
    },
    L: Object.fromEntries(params),
    LW: paramWidths(params, widths, wides),
    LS: signed ? Object.fromEntries(signed) : {},
    LWIDE: wides ? Object.fromEntries([...wides].map(([k, v]) => [k, v.words])) : undefined,
  };
}

/**
 * Interpreted expression evaluator — the reference implementation (D5).
 * W/S name the context the expression evaluates in (see the width calculus
 * above); omitted they default to the expression's own self-determined
 * context. The result is the W-bit pattern of the value, as unsigned bits.
 */
/** does the expression hold an unsized decimal of 2^31 or more (uwidth)? */
function containsBigLit(e: RtExpr): boolean {
  const c = (e as Cached)._bl;
  if (c !== undefined) return c;
  let found = false;
  if (e.type === 'num') {
    found = ((e as { uwidth?: number }).uwidth ?? 0) > 32;
  } else {
    for (const k of ['l', 'r', 'e', 'c', 't', 'f'] as const) {
      const sub = (e as unknown as Record<string, RtExpr>)[k];
      if (sub && containsBigLit(sub)) {
        found = true;
        break;
      }
    }
    if (!found && 'parts' in e && Array.isArray(e.parts)) found = e.parts.some(containsBigLit);
  }
  stash(e, '_bl', found);
  return found;
}

/** does the expression read a LOCAL wider than 32 bits (a 2^31+ parameter
 * carried into this context, F125)? ctx-dependent, so never cached */
function refsBigLocal(e: RtExpr, ctx: EvalCtx): boolean {
  if (e.type === 'id') {
    const n = (e as { name: string }).name;
    return !!ctx.L && n in ctx.L && (ctx.LW?.[n] ?? 32) > 32;
  }
  for (const k of ['l', 'r', 'e', 'c', 't', 'f'] as const) {
    const sub = (e as unknown as Record<string, RtExpr | undefined>)[k];
    if (sub && typeof sub === 'object' && 'type' in sub && refsBigLocal(sub, ctx)) return true;
  }
  if ('parts' in e && Array.isArray((e as { parts?: RtExpr[] }).parts))
    return (e as { parts: RtExpr[] }).parts.some((x) => refsBigLocal(x, ctx));
  return false;
}

/** the node types the wide calculus can walk; anything else -- a part
 * select, a memory read, a function call -- is resolved in place to a
 * literal of its self width and sign, so (a[7:0] * 3000000000) and
 * m[1] < 3000000000 take the wide path too (F125, F127). null = an x or
 * z appeared, so the caller falls back to the 32-bit evaluators. */
const WIDE_TYPES = new Set(['num', 'id', 'un', 'bin', 'cond', 'concat', 'repl']);
function resolveOpaque(e: RtExpr, ctx: EvalCtx): RtExpr | null {
  if (!WIDE_TYPES.has(e.type)) {
    const r = eval4(e, ctx);
    if (r.x) return null;
    return {
      type: 'num',
      value: r.v >>> 0,
      width: selfWidth(e, ctx),
      signed: selfSigned(e, ctx),
    } as unknown as RtExpr;
  }
  let changed = false;
  const copy: Record<string, unknown> = { ...(e as unknown as object) };
  for (const k of ['l', 'r', 'e', 'c', 't', 'f'] as const) {
    const sub = (e as unknown as Record<string, RtExpr | undefined>)[k];
    if (sub && typeof sub === 'object' && 'type' in sub) {
      const rs = resolveOpaque(sub, ctx);
      if (rs === null) return null;
      if (rs !== sub) {
        copy[k] = rs;
        changed = true;
      }
    }
  }
  const parts = (e as { parts?: RtExpr[] }).parts;
  if (Array.isArray(parts)) {
    const np: RtExpr[] = [];
    for (const x of parts) {
      const rx = resolveOpaque(x, ctx);
      if (rx === null) return null;
      np.push(rx);
    }
    if (np.some((x, i) => x !== parts[i])) {
      copy.parts = np;
      changed = true;
    }
  }
  // the per-node caches are non-enumerable, so the spread copy above
  // carries none of them over to the rebuilt node
  return changed ? (copy as unknown as RtExpr) : e;
}

/** a WideLookup over live signals and locals, for the F113 runtime path;
 * x or z anywhere makes it refuse, so the caller falls back */
function rtWideLookup(ctx: EvalCtx): WideLookup {
  return (n) => {
    if (ctx.L && n in ctx.L) {
      const lw = ctx.LW?.[n] ?? 32;
      const words = ctx.LWIDE?.[n];
      if (words) return { words, width: lw, signed: !!ctx.LS?.[n] };
      // a wide local without its words cannot be read truncated (F125)
      if (lw > 32) return null;
      return { words: [ctx.L[n] >>> 0], width: lw, signed: !!ctx.LS?.[n] };
    }
    const s = ctx.S[n];
    if (!s || s.xmask || s.zmask) return null;
    if (s.wide) return { words: Array.from(s.wide), width: s.width, signed: s.signed };
    return { words: [s.value >>> 0], width: s.width, signed: s.signed };
  };
}

/**
 * Evaluate a CONSTANT expression that holds a >32-bit decimal literal or
 * parameter at elaboration through the wide path, at the larger of the context and the expression's own width,
 * as Icarus does (F113): the 33-bit literal widens the whole expression,
 * so 3000000000 > 5 is true and 3000000000 / 2 is 1500000000 even in a
 * 32-bit context. Returns null when the wide path cannot evaluate it.
 */
function tryBigLitWide(e: RtExpr, W: number, ctx: EvalCtx): number | null {
  const re = resolveOpaque(e, ctx);
  if (re === null) return null;
  const lk = rtWideLookup(ctx);
  const sgn = wideSigned(re, lk);
  if (sgn === null) return null;
  const self = wideSelfWidth(re, lk);
  if (self === null) return null;
  const v = wideVal(re, BigInt(Math.max(W, self)), sgn, lk);
  if (v === null) return null;
  return Number(v & ((1n << BigInt(W)) - 1n)) >>> 0;
}

/**
 * A width that holds the full magnitude of the expression — Icarus does
 * not wrap a display argument's 2^31+ decimals into a sign bit: it prints
 * 3000000000 * 5 as 15000000000 and 4294967295 + 5 as 4294967300, so the
 * display path sizes by value, not by the self-determined width (F113).
 */
function wideValueWidth(e: RtExpr, lookup?: WideLookup): number | null {
  const node = e as WideNode;
  const cap = (n: number) => Math.min(n, 128);
  switch (node.type) {
    case 'num':
    case 'id':
    case 'concat':
    case 'repl':
      return wideSelfWidth(e, lookup);
    case 'un': {
      if (['!', '&', '|', '^', '~&', '~|', '~^', '^~'].includes(node.op!)) return 1;
      // negation wraps at the operand's self width, as Icarus prints it:
      // %h of -3000000000 is the 33-bit pattern 14d2fa200 (F127)
      const c = wideValueWidth(node.e!, lookup);
      return c;
    }
    case 'bin': {
      if (CMP_OPS.has(node.op!) || node.op === '&&' || node.op === '||') return 1;
      const l = wideValueWidth(node.l!, lookup);
      if (l === null) return null;
      // a logical right shift works on the operand's self-width pattern:
      // Icarus gives -2147483648 >> 2 the 33-bit pattern, not a wider one
      if (node.op === '>>' || node.op === '>>>') return wideSelfWidth(node.l!, lookup);
      if (node.op === '<<') {
        const rw = wideSelfWidth(node.r!, lookup) ?? 32;
        const c = wideVal(node.r!, BigInt(rw), false, lookup);
        return cap(l + (c === null || c > 64n ? 64 : Number(c)));
      }
      const r = wideValueWidth(node.r!, lookup);
      if (r === null) return null;
      if (node.op === '*') return cap(l + r);
      if (node.op === '+' || node.op === '-') return cap(Math.max(l, r) + 1);
      return Math.max(l, r); // / % & | ^ ^~ do not grow past the operands
    }
    case 'cond': {
      const t = wideValueWidth(node.t!, lookup);
      const f = wideValueWidth(node.f!, lookup);
      return t === null || f === null ? null : Math.max(t, f);
    }
    default:
      return null;
  }
}

/**
 * A $display argument is self-determined: an expression holding a 2^31+
 * decimal is wider than 32 bits there, and Icarus prints the full value
 * (3000000000 + 5 prints 3000000005). Returns the full-width pattern, its
 * width and signedness, or null when the wide path cannot evaluate it or
 * the self width stays within 32 bits (F113).
 */
export function evalBigLitSelf(
  e: RtExpr,
  ctx: EvalCtx,
): { big: bigint; w: number; s: boolean } | null {
  if (!containsBigLit(e) && !refsBigLocal(e, ctx)) return null;
  const re = resolveOpaque(e, ctx);
  if (re === null) return null;
  return evalBigLitWide(re, rtWideLookup(ctx), true);
}

/** the same, over an explicit lookup — for parameter values at elaboration.
 * force skips the literal scan, for an expression whose bigness comes from
 * a name (a 2^31+ parameter, F125) rather than a literal of its own */
export function evalBigLitWide(
  e: RtExpr,
  lk?: WideLookup,
  force = false,
): { big: bigint; w: number; s: boolean } | null {
  if (!force && !containsBigLit(e)) return null;
  const sgn = wideSigned(e, lk);
  if (sgn === null) return null;
  const self = wideSelfWidth(e, lk);
  if (self === null || self <= 32) return null;
  const vw = wideValueWidth(e, lk);
  if (vw === null) return null;
  const w = Math.max(self, vw);
  const v = wideVal(e, BigInt(w), sgn, lk);
  if (v === null) return null;
  if (sgn && isUnsized(e, lk)) {
    // Icarus folds a constant with no size anywhere in it to its value and
    // holds that in as few bits as it needs: -4294967296 in 33 (F127)
    const n = BigInt.asIntN(w, v);
    const fit = (n < 0n ? ~n : n).toString(2).length + (n === 0n || n === -1n ? 0 : 1);
    return { big: BigInt.asUintN(fit, n), w: fit, s: true };
  }
  return { big: v, w, s: sgn };
}

/** is the expression built from unsized decimals only? */
export function isUnsized(e: RtExpr, lk?: WideLookup): boolean {
  switch (e.type) {
    case 'num':
      return !!(e as { unsized?: boolean }).unsized;
    case 'id':
      return !!lk?.(e.name)?.unsized;
    case 'un':
      return (e.op === '-' || e.op === '~') && isUnsized(e.e, lk);
    case 'bin':
      if (['<<', '<<<', '>>', '>>>'].includes(e.op)) return isUnsized(e.l, lk);
      return (
        ['+', '-', '*', '/', '%', '&', '|', '^', '^~', '~^'].includes(e.op) &&
        isUnsized(e.l, lk) &&
        isUnsized(e.r, lk)
      );
    case 'cond':
      return isUnsized(e.t, lk) && isUnsized(e.f, lk);
    default:
      return false;
  }
}

/** is there an unsized decimal of 2^31+ in the expression? (exported for
 * the elaborator's parameter pass, F113) */
export { containsBigLit };

export function evalExpr(e: RtExpr, ctx: EvalCtx, W?: number, S?: boolean): number {
  if (W === undefined) {
    W = selfWidth(e, ctx);
    S = selfSigned(e, ctx);
  }
  if (ctx.konst) {
    if (
      (e.type === 'bin' || e.type === 'un' || e.type === 'cond' || e.type === 'concat') &&
      (containsBigLit(e) || refsBigLocal(e, ctx))
    ) {
      const r = tryBigLitWide(e, W, ctx);
      if (r !== null) return r;
    }
  } else if (W > 32 || hasWide(e, ctx)) return low32(evalBig(e, ctx, W, S).v);
  const sx = S === true;
  const m = maskOf(W);
  switch (e.type) {
    case 'num': {
      // a fill literal ('0 '1 'x 'z) replicates across its context
      // (LRM 5.7.1); x and z read as 0 in the 2-state value path
      const f = (e as { fill?: string }).fill;
      if (f) return f === '1' ? m : 0;
      return ext((e.value & maskOf(e.width)) >>> 0, e.width, W, sx);
    }
    case 'id': {
      if (ctx.L && e.name in ctx.L) return ext(ctx.L[e.name], ctx.LW?.[e.name] ?? 32, W, sx);
      const s = ctx.S[e.name];
      if (s) return ext(s.value, s.width, W, sx);
      throw new Error('unknown identifier: ' + e.name);
    }
    case 'sel': {
      const sig = !(ctx.L && e.name in ctx.L) ? ctx.S[e.name] : undefined;
      const wide = sig?.wide ?? ctx.LWIDE?.[e.name];
      const [lo, w] = narrowBounds(e.sel as FnSel, ctx);
      if (!wide) return readBits(evalExpr({ type: 'id', name: e.name }, ctx), lo, w);
      return narrow(slicePlanes({ v: wordsToBig(wide), x: 0n }, wide.length * 32, BigInt(lo), w), w)
        .v;
    }
    case 'memread': {
      const mm = ctx.M[e.name];
      const i = position(e.idx, evalExpr(e.idx, ctx), ctx) - mm.base;
      const raw = ((mm.data[i] ?? 0) & maskOf(mm.width)) >>> 0;
      return ext(raw, mm.width, W, sx);
    }
    case 'un': {
      switch (e.op) {
        case '~':
          return (~evalExpr(e.e, ctx, W, S) & m) >>> 0;
        case '-':
          return (-evalExpr(e.e, ctx, W, S) & m) >>> 0;
        case '!':
          return evalExpr(e.e, ctx) === 0 ? 1 : 0;
        case '&':
          return evalExpr(e.e, ctx) === maskOf(selfWidth(e.e, ctx)) ? 1 : 0;
        case '~&':
          return evalExpr(e.e, ctx) === maskOf(selfWidth(e.e, ctx)) ? 0 : 1;
        case '|':
          return evalExpr(e.e, ctx) !== 0 ? 1 : 0;
        case '~|':
          return evalExpr(e.e, ctx) !== 0 ? 0 : 1;
        case '^':
          return parity(evalExpr(e.e, ctx));
        case '~^':
        case '^~':
          return parity(evalExpr(e.e, ctx)) ^ 1;
      }
      break;
    }
    case 'bin': {
      switch (e.op) {
        case '||':
          return evalExpr(e.l, ctx) !== 0 || evalExpr(e.r, ctx) !== 0 ? 1 : 0;
        case '&&':
          return evalExpr(e.l, ctx) !== 0 && evalExpr(e.r, ctx) !== 0 ? 1 : 0;
        case '==':
        case '!=':
        case '<':
        case '>':
        case '<=':
        case '>=': {
          const [cw, cs] = cmpCtx(e, ctx);
          const l = evalExpr(e.l, ctx, cw, cs),
            r = evalExpr(e.r, ctx, cw, cs);
          if (e.op === '==') return l === r ? 1 : 0;
          if (e.op === '!=') return l !== r ? 1 : 0;
          const a = cs ? signExtend(l, cw) : l,
            b = cs ? signExtend(r, cw) : r;
          if (e.op === '<') return a < b ? 1 : 0;
          if (e.op === '>') return a > b ? 1 : 0;
          if (e.op === '<=') return a <= b ? 1 : 0;
          return a >= b ? 1 : 0;
        }
        case '===':
        case '!==': {
          // both sides evaluate in the comparison context (F119)
          const [cw, cs] = cmpCtx(e, ctx);
          const cm = maskOf(cw);
          const l = evalExpr(e.l, ctx, cw, cs),
            r = evalExpr(e.r, ctx, cw, cs);
          const zl = (zmaskOf(e.l, ctx) & cm) >>> 0,
            zr = (zmaskOf(e.r, ctx) & cm) >>> 0;
          const same = zl === zr && (l & ~zl) >>> 0 === (r & ~zr) >>> 0;
          return (e.op === '===') === same ? 1 : 0;
        }
        case '<<':
        case '<<<': {
          const l = evalExpr(e.l, ctx, W, S),
            r = evalExpr(e.r, ctx);
          return r >= 32 ? 0 : ((l << r) & m) >>> 0;
        }
        case '>>': {
          const l = evalExpr(e.l, ctx, W, S),
            r = evalExpr(e.r, ctx);
          return r >= 32 ? 0 : l >>> r;
        }
        case '>>>': {
          const l = evalExpr(e.l, ctx, W, S),
            r = evalExpr(e.r, ctx);
          if (!sx) return r >= 32 ? 0 : l >>> r;
          return ((signExtend(l, W) >> Math.min(31, r)) & m) >>> 0;
        }
        default: {
          const l = evalExpr(e.l, ctx, W, S),
            r = evalExpr(e.r, ctx, W, S);
          switch (e.op) {
            case '|':
              return (l | r) >>> 0;
            case '^':
              return (l ^ r) >>> 0;
            case '^~':
            case '~^':
              return (~(l ^ r) & m) >>> 0;
            case '&':
              return (l & r) >>> 0;
            case '+':
              return ((l + r) & m) >>> 0;
            case '-':
              return ((l - r) & m) >>> 0;
            case '*':
              return (Math.imul(l, r) & m) >>> 0;
            case '/': {
              if (r === 0) return 0;
              const a = sx ? signExtend(l, W) : l,
                b = sx ? signExtend(r, W) : r;
              return (Math.trunc(a / b) & m) >>> 0;
            }
            case '%': {
              if (r === 0) return 0;
              const a = sx ? signExtend(l, W) : l,
                b = sx ? signExtend(r, W) : r;
              return ((a % b) & m) >>> 0;
            }
          }
        }
      }
      break;
    }
    case 'cond':
      return evalExpr(e.c, ctx) !== 0 ? evalExpr(e.t, ctx, W, S) : evalExpr(e.f, ctx, W, S);
    case 'concat': {
      let v = 0;
      for (const p of e.parts) {
        const w = selfWidth(p, ctx);
        v = (((v << w) >>> 0) | (evalExpr(p, ctx) & maskOf(w))) >>> 0;
      }
      return v;
    }
    case 'call': {
      const f = ctx.K.fn[e.name];
      if (!f) throw new Error('unknown function: ' + e.name);
      const fd = ctx.design.functions.get(e.name);
      const fw = fd?.width ?? 32;
      const res = f(
        ...e.args.map((a, i) => {
          const iw = fd?.inputs[i]?.width ?? 32;
          return evalExpr(a, ctx, Math.max(iw, selfWidth(a, ctx)), selfSigned(a, ctx));
        }),
      );
      return ext(res, fw, W, sx);
    }
    case 'sys':
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const aw = selfWidth(e.args[0], ctx);
        return ext(evalExpr(e.args[0], ctx), aw, W, sx);
      }
      if (e.name === 'time') return ctx.K.time >>> 0;
      throw new Error('unsupported system function: $' + e.name);
  }
  throw new Error('cannot evaluate: ' + (e as { type?: string })?.type);
}

/** Static width of an expression. Part-select bounds must be constant. */
export function exprWidth(e: RtExpr, ctx: { design: Design; LW?: Record<string, number> }): number {
  switch (e.type) {
    case 'num':
      // an unsized decimal of 2^31 or more is as wide as its value needs,
      // plus a zero sign bit (F75); parameters apply their own rule
      return (ctx as EvalCtx).konst ? e.width : ((e as { uwidth?: number }).uwidth ?? e.width);
    case 'id': {
      if (ctx.LW && e.name in ctx.LW) return ctx.LW[e.name];
      const s = ctx.design.signals.get(e.name);
      return s ? s.width : 32;
    }
    case 'sel': {
      if (e.sel.type === 'bit') return 1;
      if (e.sel.type === 'part') return partOf(e.sel)[1];
      return evalConst(e.sel.width, NO_PARAMS);
    }
    case 'memread':
      return ctx.design.memories.get(e.name)?.width ?? 32;
    case 'un':
      return ['!', '&', '|', '^', '~&', '~|', '~^', '^~'].includes(e.op) ? 1 : exprWidth(e.e, ctx);
    case 'bin':
      if (['||', '&&', '==', '!=', '===', '!==', '<', '>', '<=', '>='].includes(e.op)) return 1;
      if (['<<', '>>', '>>>', '<<<'].includes(e.op)) return exprWidth(e.l, ctx);
      return Math.max(exprWidth(e.l, ctx), exprWidth(e.r, ctx));
    case 'cond':
      return Math.max(exprWidth(e.t, ctx), exprWidth(e.f, ctx));
    case 'concat':
      return e.parts.reduce((a, p) => a + exprWidth(p, ctx), 0);
    case 'call':
      return ctx.design.functions.get(e.name)?.width ?? 32;
    case 'sys':
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1)
        return exprWidth(e.args[0], ctx);
      return 32;
  }
  return 32;
}

/** Does `subject` match this case item expression under case/casez/casex rules? */
export function caseMatches(
  kind: Case['kind'],
  subject: number,
  item: RtExpr,
  ctx: EvalCtx,
  cw?: number,
  cs?: boolean,
): boolean {
  const v = evalExpr(item, ctx, cw, cs);
  if (kind === 'case' || item.type !== 'num') return subject === v;
  const n = item as Num;
  let dc = (n.zmask ?? 0) >>> 0;
  if (kind === 'casex') dc = (dc | (n.xmask ?? 0)) >>> 0;
  return (subject & ~dc) >>> 0 === (v & ~dc) >>> 0;
}

/**
 * Interpreted function-call execution. Function bodies are combinational:
 * blocking assigns to locals, if/case/begin-end only.
 */
export function makeInterpretedFn(fn: RtFunction, ctx: EvalCtx): (...args: number[]) => number {
  const big = makeWideFn(fn, ctx);
  return (...args) => low32(big(...args.map((a) => BigInt((a ?? 0) >>> 0))));
}

/** the same, with arguments and result at their full widths */
export function makeWideFn(fn: RtFunction, ctx: EvalCtx): (...args: bigint[]) => bigint {
  return (...args) => {
    const fctx: EvalCtx = {
      ...ctx,
      L: Object.create(null),
      LW: Object.create(null),
      LS: Object.create(null),
      LBIG: Object.create(null),
    };
    fn.inputs.forEach((inp, i) => {
      fctx.LW![inp.name] = inp.width;
      fctx.LS![inp.name] = !!inp.signed;
      setLocal(fctx, inp.name, args[i] ?? 0n);
    });
    fctx.LW![fn.name] = fn.width;
    fctx.LS![fn.name] = !!fn.signed;
    setLocal(fctx, fn.name, 0n);
    execFnStmt(fn.body, fctx);
    return fctx.LBIG![fn.name] ?? BigInt(fctx.L![fn.name]);
  };
}

function setLocal(ctx: EvalCtx, name: string, v: bigint): void {
  const w = ctx.LW![name];
  v &= maskB(w);
  ctx.L![name] = low32(v);
  if (w > 32) ctx.LBIG![name] = v;
}

function execFnStmt(s: RtStmt, ctx: EvalCtx): void {
  switch (s.type) {
    case 'block':
      for (const st of s.stmts) execFnStmt(st, ctx);
      break;
    case 'if':
      if (isTrue(s.cond, ctx)) execFnStmt(s.then, ctx);
      else if (s.else) execFnStmt(s.else, ctx);
      break;
    case 'case': {
      const [cw, cs] = caseCtx(s, ctx);
      const wide = caseIsWide(s, ctx);
      const big = wide ? evalBig(s.subject, ctx, cw, cs) : null;
      const subj = wide ? 0 : evalExpr(s.subject, ctx, cw, cs);
      const hit = (e: RtExpr): boolean =>
        big ? caseMatchBig(s.kind, big, e, ctx, cw, cs) : caseMatches(s.kind, subj, e, ctx, cw, cs);
      let dflt: RtStmt | null = null;
      for (const item of s.items) {
        if (item.exprs === null) {
          dflt = item.body;
          continue;
        }
        if (item.exprs.some(hit)) {
          execFnStmt(item.body, ctx);
          return;
        }
      }
      if (dflt) execFnStmt(dflt, ctx);
      break;
    }
    case 'ba':
      execFnAssign(s.lv, s.expr, ctx);
      break;
    case 'for': {
      execFnAssign(s.init.lv, s.init.expr, ctx);
      let guard = 0;
      while (isTrue(s.cond, ctx)) {
        execFnStmt(s.body, ctx);
        execFnAssign(s.step.lv, s.step.expr, ctx);
        if (++guard > 1_000_000) throw new Error('for loop exceeded 1M iterations');
      }
      break;
    }
    case 'nba':
      throw new Error('non-blocking assignment inside function');
    case 'delay':
      throw new Error('delay inside function');
    case 'syscall':
      break; // $display in functions: ignored (document)
    default:
      throw new Error('unsupported statement in function: ' + (s as { type?: string }).type);
  }
}

type FnSel = {
  type: string;
  idx?: RtExpr;
  msb?: RtExpr;
  lsb?: RtExpr;
  base?: RtExpr;
  width?: RtExpr;
};

/** a select's [low bit, width], the index at its full width; null when the
 * index is unknown, and a write through it does nothing (LRM 4.2.1) */
export function selBounds(sel: FnSel, ctx: EvalCtx): [bigint, number] | null {
  const lo = indexOf(
    sel.type === 'bit' ? sel.idx! : sel.type === 'part' ? sel.lsb! : sel.base!,
    ctx,
  );
  if (lo === null) return null;
  if (sel.type === 'bit') return [lo, 1];
  if (sel.type === 'part') return [lo, partOf({ msb: sel.msb!, lsb: sel.lsb! })[1]];
  return [lo, evalConst(sel.width!, NO_PARAMS)];
}

/** the same for the 2-state evaluators */
function narrowBounds(sel: FnSel, ctx: EvalCtx): [number, number] {
  const at = (e: RtExpr): number => position(e, evalExpr(e, ctx), ctx);
  if (sel.type === 'bit') return [at(sel.idx!), 1];
  if (sel.type === 'part') {
    const lo = at(sel.lsb!);
    return [lo, at(sel.msb!) - lo + 1];
  }
  return [at(sel.base!), evalConst(sel.width!, NO_PARAMS)];
}

function execFnAssign(lv: { name: string; sel: unknown }, expr: RtExpr, ctx: EvalCtx): void {
  const L = ctx.L!,
    LW = ctx.LW!;
  const name = lv.name;
  if (!(name in L)) throw new Error(`function assigns to non-local: ${name}`);
  const w = LW[name];
  const [aw, as_] = assignCtx(lv as { name: string; sel: unknown }, expr, ctx);
  const sel = lv.sel as FnSel | null;
  const idx = sel?.idx ?? sel?.base;
  if (w > 32 || aw > 32 || hasWide(expr, ctx) || (idx && hasWide(idx, ctx))) {
    const r = evalBig(expr, ctx, aw, as_).v;
    const at: [bigint, number] | null = sel ? selBounds(sel, ctx) : [0n, w];
    if (!at) return;
    const [lo, sw] = at;
    const cur = { v: ctx.LBIG?.[name] ?? BigInt(L[name]), x: 0n };
    setLocal(ctx, name, insertPlanes(cur, w, lo, sw, { v: r, x: 0n }).v);
    return;
  }
  const v = evalExpr(expr, ctx, aw, as_) >>> 0;
  const [lo, sw] = sel ? narrowBounds(sel, ctx) : [0, w];
  L[name] = writeBits(L[name], w, lo, sw, v);
}

/** an evaluated index as a signed position, as indexOf in wide.ts */
function position(e: RtExpr, v: number, ctx: EvalCtx): number {
  const w = selfWidth(e, ctx);
  return w === 32 || selfSigned(e, ctx) ? signExtend(v, w) : v;
}

/** Four-state evaluation result: value bits at x positions are 0. */
export interface VX {
  v: number;
  x: number;
}

const ALLX: VX = { v: 0, x: 0xffffffff };

/**
 * Four-state dual-plane evaluation — the datapath evaluator (D13). z folds
 * into x here; tristate resolution keeps true z via evalZ. Operator rules are
 * IEEE 1364 with the pessimisms documented in SEMANTICS.md (function locals,
 * memories and wide signals stay 2-state; write-side indices use the value
 * plane). Where no x is present this must agree exactly with evalExpr — the
 * tests enforce it.
 */
export function eval4(e: RtExpr, ctx: EvalCtx, W?: number, S?: boolean): VX {
  if (W === undefined) {
    W = selfWidth(e, ctx);
    S = selfSigned(e, ctx);
  }
  if (ctx.konst) {
    if (containsBigLit(e) || refsBigLocal(e, ctx)) return { v: evalExpr(e, ctx, W, S), x: 0 };
  } else if (W > 32 || hasWide(e, ctx)) return narrow(evalBig(e, ctx, W, S), W);
  const sx = S === true;
  const m = maskOf(W);
  switch (e.type) {
    case 'num': {
      const mw = maskOf(e.width);
      const f = (e as { fill?: string }).fill;
      if (f) return f === '1' ? { v: m, x: 0 } : f === '0' ? { v: 0, x: 0 } : { v: 0, x: m };
      const x = (((e.xmask ?? 0) | (e.zmask ?? 0)) & mw) >>> 0;
      return ext4({ v: (e.value & mw & ~x) >>> 0, x }, e.width, W, sx);
    }
    case 'id': {
      if (ctx.L && e.name in ctx.L)
        return ext4({ v: ctx.L[e.name], x: 0 }, ctx.LW?.[e.name] ?? 32, W, sx);
      const s = ctx.S[e.name];
      if (!s) throw new Error('unknown identifier: ' + e.name);
      return ext4({ v: s.value, x: ((s.xmask | s.zmask) & maskOf(s.width)) >>> 0 }, s.width, W, sx);
    }
    case 'sel': {
      const sig = !(ctx.L && e.name in ctx.L) ? ctx.S[e.name] : undefined;
      const wide = sig?.wide ?? null;
      const base4 = wide ? { v: 0, x: 0 } : eval4({ type: 'id', name: e.name }, ctx);
      const slice = (lo: VX, w: number): VX => {
        if (lo.x) return { v: 0, x: maskOf(w) }; // x index reads x (LRM)
        // bits outside the vector read x (LRM 4.2.1)
        const width = sig ? sig.width : (ctx.LW?.[e.name] ?? 32);
        if (lo.v < 0 || lo.v + w > width) {
          const r = wide ? signalPlanes(sig!) : { v: BigInt(base4.v), x: BigInt(base4.x) };
          return narrow(slicePlanes(r, width, BigInt(lo.v), w), w);
        }
        if (wide) return { v: readWideBits(wide, lo.v, w), x: readWideBits(sig!.wideX!, lo.v, w) };
        return { v: (base4.v >>> lo.v) & maskOf(w), x: (base4.x >>> lo.v) & maskOf(w) };
      };
      const at = (i: RtExpr): VX => {
        if (i.type === 'num' && i.width === 32 && !i.xmask && !i.zmask)
          return { v: i.value | 0, x: 0 };
        const r = eval4(i, ctx);
        return { v: position(i, r.v, ctx), x: r.x };
      };
      if (e.sel.type === 'bit') return slice(at(e.sel.idx), 1);
      if (e.sel.type === 'part') {
        const msb = at(e.sel.msb),
          lsb = at(e.sel.lsb);
        if (msb.x || lsb.x) return { v: 0, x: 1 };
        return slice(lsb, msb.v - lsb.v + 1);
      }
      const w = evalConst(e.sel.width, new Map());
      return slice(at(e.sel.base), w);
    }
    case 'memread': {
      const idx = eval4(e.idx, ctx);
      const mm = ctx.M[e.name];
      if (idx.x) return ext4({ v: 0, x: maskOf(mm.width) }, mm.width, W, sx);
      const raw = ((mm.data[position(e.idx, idx.v, ctx) - mm.base] ?? 0) & maskOf(mm.width)) >>> 0; // memories 2-state
      return ext4({ v: raw, x: 0 }, mm.width, W, sx);
    }
    case 'un': {
      switch (e.op) {
        case '~': {
          const a = eval4(e.e, ctx, W, S);
          return { v: (~a.v & ~a.x & m) >>> 0, x: a.x };
        }
        case '-': {
          const a = eval4(e.e, ctx, W, S);
          return a.x ? { v: 0, x: m } : { v: (-a.v & m) >>> 0, x: 0 };
        }
        case '!': {
          const a = eval4(e.e, ctx);
          if (a.v !== 0) return { v: 0, x: 0 };
          return a.x !== 0 ? { v: 0, x: 1 } : { v: 1, x: 0 };
        }
        case '&': {
          const a = eval4(e.e, ctx);
          const w = maskOf(selfWidth(e.e, ctx));
          if ((~a.v & ~a.x & w) >>> 0) return { v: 0, x: 0 }; // a definite 0 bit
          return a.x !== 0 ? { v: 0, x: 1 } : { v: 1, x: 0 };
        }
        case '~&': {
          const a = eval4(e.e, ctx);
          const w = maskOf(selfWidth(e.e, ctx));
          if ((~a.v & ~a.x & w) >>> 0) return { v: 1, x: 0 };
          return a.x !== 0 ? { v: 0, x: 1 } : { v: 0, x: 0 };
        }
        case '|': {
          const a = eval4(e.e, ctx);
          if (a.v !== 0) return { v: 1, x: 0 };
          return a.x !== 0 ? { v: 0, x: 1 } : { v: 0, x: 0 };
        }
        case '~|': {
          const a = eval4(e.e, ctx);
          if (a.v !== 0) return { v: 0, x: 0 };
          return a.x !== 0 ? { v: 0, x: 1 } : { v: 1, x: 0 };
        }
        case '^': {
          const a = eval4(e.e, ctx);
          return a.x !== 0 ? { v: 0, x: 1 } : { v: parity(a.v), x: 0 };
        }
        case '~^':
        case '^~': {
          const a = eval4(e.e, ctx);
          return a.x !== 0 ? { v: 0, x: 1 } : { v: parity(a.v) ^ 1, x: 0 };
        }
      }
      break;
    }
    case 'bin': {
      // logical ops: self-determined operands, short-circuit on dominant left
      if (e.op === '&&' || e.op === '||') {
        const l = eval4(e.l, ctx);
        if (e.op === '&&' && l.v === 0 && l.x === 0) return { v: 0, x: 0 };
        if (e.op === '||' && l.v !== 0) return { v: 1, x: 0 };
        const r = eval4(e.r, ctx);
        if (e.op === '&&') {
          if (r.v === 0 && r.x === 0) return { v: 0, x: 0 };
          if (l.v !== 0 && r.v !== 0) return { v: 1, x: 0 };
          return { v: 0, x: 1 };
        }
        if (r.v !== 0) return { v: 1, x: 0 };
        return l.x === 0 && r.x === 0 ? { v: 0, x: 0 } : { v: 0, x: 1 };
      }
      switch (e.op) {
        case '==':
        case '!=':
        case '<':
        case '>':
        case '<=':
        case '>=': {
          const [cw, cs] = cmpCtx(e, ctx);
          const l = eval4(e.l, ctx, cw, cs),
            r = eval4(e.r, ctx, cw, cs);
          if (e.op === '==' || e.op === '!=') {
            // LRM 5.1.8: x only when AMBIGUOUS — a bit pair that is definite on
            // both sides and differs proves inequality regardless of x bits
            const neq = ((l.v ^ r.v) & ~l.x & ~r.x) >>> 0;
            const eq = e.op === '==';
            if (neq) return { v: eq ? 0 : 1, x: 0 };
            if (l.x | r.x) return { v: 0, x: 1 };
            return { v: (l.v === r.v) === eq ? 1 : 0, x: 0 };
          }
          if (l.x | r.x) return { v: 0, x: 1 };
          const a = cs ? signExtend(l.v, cw) : l.v,
            b = cs ? signExtend(r.v, cw) : r.v;
          if (e.op === '<') return { v: a < b ? 1 : 0, x: 0 };
          if (e.op === '>') return { v: a > b ? 1 : 0, x: 0 };
          if (e.op === '<=') return { v: a <= b ? 1 : 0, x: 0 };
          return { v: a >= b ? 1 : 0, x: 0 };
        }
        case '===': {
          // like ==, both sides evaluate in the comparison context, so a
          // fill literal ('1, 'x) replicates to the other operand's width
          // and a narrower operand is extended (F119)
          const [cw, cs] = cmpCtx(e, ctx);
          const l = eval4(e.l, ctx, cw, cs),
            r = eval4(e.r, ctx, cw, cs);
          return { v: l.v === r.v && l.x === r.x ? 1 : 0, x: 0 };
        }
        case '!==': {
          const [cw, cs] = cmpCtx(e, ctx);
          const l = eval4(e.l, ctx, cw, cs),
            r = eval4(e.r, ctx, cw, cs);
          return { v: l.v !== r.v || l.x !== r.x ? 1 : 0, x: 0 };
        }
        case '<<':
        case '<<<': {
          const l = eval4(e.l, ctx, W, S),
            r = eval4(e.r, ctx);
          if (r.x) return { v: 0, x: m };
          if (r.v >= 32) return { v: 0, x: 0 };
          return { v: ((l.v << r.v) & m) >>> 0, x: ((l.x << r.v) & m) >>> 0 };
        }
        case '>>': {
          const l = eval4(e.l, ctx, W, S),
            r = eval4(e.r, ctx);
          if (r.x) return { v: 0, x: m };
          if (r.v >= 32) return { v: 0, x: 0 };
          return { v: l.v >>> r.v, x: l.x >>> r.v };
        }
        case '>>>': {
          const l = eval4(e.l, ctx, W, S),
            r = eval4(e.r, ctx);
          if (r.x) return { v: 0, x: m };
          if (!sx) {
            if (r.v >= 32) return { v: 0, x: 0 };
            return { v: l.v >>> r.v, x: l.x >>> r.v };
          }
          // an unknown sign bit shifts in as x, a known one as itself
          const n = Math.min(31, r.v);
          return {
            v: ((signExtend(l.v, W) >> n) & m) >>> 0,
            x: ((signExtend(l.x, W) >> n) & m) >>> 0,
          };
        }
      }
      const l = eval4(e.l, ctx, W, S),
        r = eval4(e.r, ctx, W, S);
      switch (e.op) {
        case '&': {
          // a bit is definite 0 if either side is definite 0 there
          const def0 = ((~l.v & ~l.x) | (~r.v & ~r.x)) >>> 0;
          const x = ((l.x | r.x) & ~def0) >>> 0;
          return { v: (l.v & r.v) >>> 0, x };
        }
        case '|': {
          const def1 = (l.v | r.v) >>> 0; // v bits are 0 at x positions
          const x = ((l.x | r.x) & ~def1) >>> 0;
          return { v: def1, x };
        }
        case '^': {
          const x = (l.x | r.x) >>> 0;
          return { v: ((l.v ^ r.v) & ~x) >>> 0, x };
        }
        case '^~':
        case '~^': {
          const x = (l.x | r.x) >>> 0;
          return { v: (~(l.v ^ r.v) & ~x & m) >>> 0, x };
        }
        case '+':
          if (l.x | r.x) return { v: 0, x: m };
          return { v: ((l.v + r.v) & m) >>> 0, x: 0 };
        case '-':
          if (l.x | r.x) return { v: 0, x: m };
          return { v: ((l.v - r.v) & m) >>> 0, x: 0 };
        case '*':
          if (l.x | r.x) return { v: 0, x: m };
          return { v: (Math.imul(l.v, r.v) & m) >>> 0, x: 0 };
        case '/': {
          if (l.x | r.x) return { v: 0, x: m };
          if (r.v === 0) return { v: 0, x: 0 };
          const a = sx ? signExtend(l.v, W) : l.v,
            b = sx ? signExtend(r.v, W) : r.v;
          return { v: (Math.trunc(a / b) & m) >>> 0, x: 0 };
        }
        case '%': {
          if (l.x | r.x) return { v: 0, x: m };
          if (r.v === 0) return { v: 0, x: 0 };
          const a = sx ? signExtend(l.v, W) : l.v,
            b = sx ? signExtend(r.v, W) : r.v;
          return { v: ((a % b) & m) >>> 0, x: 0 };
        }
      }
      break;
    }
    case 'cond': {
      const c = eval4(e.c, ctx);
      if (c.v !== 0) return eval4(e.t, ctx, W, S);
      if (c.x === 0) return eval4(e.f, ctx, W, S);
      // unknown condition: LRM bitwise branch merge (equal definite bits survive)
      const t = eval4(e.t, ctx, W, S),
        f = eval4(e.f, ctx, W, S);
      const x = (t.x | f.x | (t.v ^ f.v)) >>> 0;
      return { v: (t.v & f.v) >>> 0, x };
    }
    case 'concat': {
      let v = 0,
        x = 0;
      for (const p of e.parts) {
        const w = selfWidth(p, ctx);
        const r = eval4(p, ctx);
        v = (((v << w) >>> 0) | (r.v & maskOf(w))) >>> 0;
        x = (((x << w) >>> 0) | (r.x & maskOf(w))) >>> 0;
      }
      return { v, x };
    }
    case 'call': {
      // function bodies are 2-state: any x argument pessimistically yields all-x
      const fd = ctx.design.functions.get(e.name);
      const fw = fd?.width ?? 32;
      const args = e.args.map((a, i) => {
        const iw = fd?.inputs[i]?.width ?? 32;
        return eval4(a, ctx, Math.max(iw, selfWidth(a, ctx)), selfSigned(a, ctx));
      });
      if (args.some((a) => a.x !== 0)) return ALLX;
      const f = ctx.K.fn[e.name];
      if (!f) throw new Error('unknown function: ' + e.name);
      return ext4({ v: f(...args.map((a) => a.v)), x: 0 }, fw, W, sx);
    }
    case 'sys':
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const aw = selfWidth(e.args[0], ctx);
        return ext4(eval4(e.args[0], ctx), aw, W, sx);
      }
      return { v: evalExpr(e, ctx), x: 0 };
  }
  throw new Error('cannot evaluate: ' + (e as { type?: string })?.type);
}

/**
 * Dual (value, zmask) evaluation for continuous assigns (tristate drivers).
 * z propagates only through z-transparent shapes — literals, ids, selects,
 * ternary branches, concat; every other operator folds z bits to 0 (2-state,
 * see SEMANTICS.md).
 */
export function evalZ(e: RtExpr, ctx: EvalCtx, W?: number, S?: boolean): { v: number; z: number } {
  if (W === undefined) {
    W = selfWidth(e, ctx);
    S = selfSigned(e, ctx);
  }
  const sx = S === true;
  // a z/x sign bit extends as z here (the x plane is not represented)
  const extz = (r: { v: number; z: number }, fromW: number): { v: number; z: number } => {
    if (!sx || fromW >= W! || fromW >= 32) return r;
    const add = (maskOf(W!) & ~maskOf(fromW)) >>> 0;
    const sb = (1 << (fromW - 1)) >>> 0;
    if (r.z & sb) return { v: r.v, z: (r.z | add) >>> 0 };
    if (r.v & sb) return { v: (r.v | add) >>> 0, z: r.z };
    return r;
  };
  switch (e.type) {
    case 'num': {
      const f = (e as { fill?: string }).fill;
      if (f) {
        const m = maskOf(W);
        return f === '1' ? { v: m, z: 0 } : f === '0' ? { v: 0, z: 0 } : { v: 0, z: m };
      }
      return extz(
        {
          v: (e.value & maskOf(e.width)) >>> 0,
          z: (((e.zmask ?? 0) | (e.xmask ?? 0)) & maskOf(e.width)) >>> 0,
        },
        e.width,
      );
    }
    case 'id': {
      if (ctx.L && e.name in ctx.L) return extz({ v: ctx.L[e.name], z: 0 }, ctx.LW?.[e.name] ?? 32);
      const s = ctx.S[e.name];
      if (s && !s.wide) return extz({ v: s.value, z: s.zmask >>> 0 }, s.width);
      return { v: evalExpr(e, ctx), z: 0 };
    }
    case 'sel':
      return { v: evalExpr(e, ctx), z: zmaskOf(e, ctx) };
    case 'cond': {
      return evalZ(isTrue(e.c, ctx) ? e.t : e.f, ctx, W, S);
    }
    case 'concat': {
      let v = 0,
        z = 0;
      for (const p of e.parts) {
        const w = selfWidth(p, ctx);
        const r = evalZ(p, ctx);
        v = (shl(v, w) | (r.v & maskOf(w))) >>> 0;
        z = (shl(z, w) | (r.z & maskOf(w))) >>> 0;
      }
      return { v, z };
    }
    default:
      return { v: evalExpr(e, ctx, W, S), z: 0 };
  }
}

/**
 * Full-width constant evaluation for a target wider than 32 bits (F47).
 * Returns the value as 32-bit words (two's complement at `width`), or null
 * when the expression is not a constant this evaluator understands; the
 * caller then falls back to the 32-bit path. Evaluation is fixed-width,
 * as Icarus does it (F49): every intermediate result is cut to the
 * context width, so a carry does not survive into a shift; >> is always
 * logical on the masked bits; >>> is arithmetic only when the whole
 * expression is signed; and a literal extends from its own width by its
 * sign only when the whole expression is signed. Covers sized and wide
 * unsized literals, ~ and unary -, + - * / % & | ^ ^~, shifts by
 * constants, ?:, concatenation and replication (nested elements
 * included), and identifiers the optional `lookup` resolves (wide
 * ranged parameters at elaboration time).
 */
export type WideLookup = (
  name: string,
) => { words: number[]; width: number; signed: boolean; unsized?: boolean } | null;

export function evalWideConst(e: RtExpr, width: number, lookup?: WideLookup): Uint32Array | null {
  const sgn = wideSigned(e, lookup);
  if (sgn === null) return null;
  // Icarus sizes the expression at the LARGER of the target and the
  // expression's own width, then cuts (F52): a 64-bit operand shifted
  // into a 40-bit target keeps its high bits until the final cut
  const self = wideSelfWidth(e, lookup);
  const EW = BigInt(Math.max(width, self ?? 0));
  const v = wideVal(e, EW, sgn, lookup);
  if (v === null) return null;
  const vv = v & ((1n << BigInt(width)) - 1n);
  const words = new Uint32Array(Math.ceil(width / 32));
  for (let i = 0; i < words.length; i++) words[i] = Number((vv >> BigInt(32 * i)) & 0xffffffffn);
  return words;
}

type WideNode = {
  type: string;
  value?: number;
  width?: number;
  signed?: boolean;
  unsized?: boolean;
  uwidth?: number;
  wideWords?: number[];
  wideX?: number[];
  wideZ?: number[];
  name?: string;
  op?: string;
  e?: RtExpr;
  l?: RtExpr;
  r?: RtExpr;
  c?: RtExpr;
  t?: RtExpr;
  f?: RtExpr;
  parts?: RtExpr[];
  count?: RtExpr;
  xmask?: number;
  zmask?: number;
};

/** the signedness of a constant expression, Verilog-style: any unsigned
 * operand makes the whole expression unsigned; concatenation is always
 * unsigned; a shift takes the signedness of its left operand. */
function wideSigned(e: RtExpr, lookup?: WideLookup): boolean | null {
  const node = e as WideNode;
  switch (node.type) {
    case 'num':
      return !!node.signed;
    case 'id': {
      const r = lookup?.(node.name!);
      return r ? r.signed : null;
    }
    case 'un':
      if (['!', '&', '|', '^', '~&', '~|', '~^', '^~'].includes(node.op!)) return false; // 1 unsigned bit
      return node.op === '~' || node.op === '-' || node.op === '+'
        ? wideSigned(node.e!, lookup)
        : null;
    case 'bin': {
      if (node.op === '<<' || node.op === '>>' || node.op === '>>>')
        return wideSigned(node.l!, lookup);
      if (CMP_OPS.has(node.op!) || node.op === '&&' || node.op === '||') return false;
      const l = wideSigned(node.l!, lookup);
      const r = wideSigned(node.r!, lookup);
      return l === null || r === null ? null : l && r;
    }
    case 'cond': {
      const t = wideSigned(node.t!, lookup);
      const f = wideSigned(node.f!, lookup);
      return t === null || f === null ? null : t && f;
    }
    case 'concat':
    case 'repl':
      return false;
    default:
      return null;
  }
}

const CMP_OPS = new Set(['<', '>', '<=', '>=', '==', '!=', '===', '!==']);

/** the self-determined width of a constant expression (for concatenation
 * elements, which do not take the outer context's width) */
function wideSelfWidth(e: RtExpr, lookup?: WideLookup): number | null {
  const node = e as WideNode;
  switch (node.type) {
    case 'num':
      // the declared width wins: 40'h0 is 40 bits, not two words (F52);
      // an unsized decimal past 2^31 is a signed literal just wide
      // enough for its value plus a zero sign bit (F66, F75)
      if (node.uwidth) return node.uwidth;
      if (node.wideWords)
        return node.width != null && node.width > 32 ? node.width : node.wideWords.length * 32;
      return node.width ?? null;
    case 'id': {
      const r = lookup?.(node.name!);
      return r ? r.width : null;
    }
    case 'un':
      if (['!', '&', '|', '^', '~&', '~|', '~^', '^~'].includes(node.op!)) return 1; // reductions and ! are 1 bit
      return node.op === '~' || node.op === '-' || node.op === '+'
        ? wideSelfWidth(node.e!, lookup)
        : null;
    case 'bin': {
      if (node.op === '<<' || node.op === '>>' || node.op === '>>>')
        return wideSelfWidth(node.l!, lookup);
      if (CMP_OPS.has(node.op!) || node.op === '&&' || node.op === '||') return 1;
      const l = wideSelfWidth(node.l!, lookup);
      const r = wideSelfWidth(node.r!, lookup);
      return l === null || r === null ? null : Math.max(l, r);
    }
    case 'cond': {
      const t = wideSelfWidth(node.t!, lookup);
      const f = wideSelfWidth(node.f!, lookup);
      return t === null || f === null ? null : Math.max(t, f);
    }
    case 'concat': {
      let w = 0;
      for (const p of node.parts!) {
        const pw = wideSelfWidth(p, lookup);
        if (pw === null) return null;
        w += pw;
      }
      return w;
    }
    case 'repl': {
      const c = node.count as { type: string; value?: number };
      if (c.type !== 'num' || c.value == null || !node.parts) return null;
      let w = 0;
      for (const p of node.parts) {
        const pw = wideSelfWidth(p, lookup);
        if (pw === null) return null;
        w += pw;
      }
      return w * c.value;
    }
    default:
      return null;
  }
}

const maskW = (v: bigint, W: bigint): bigint => v & ((1n << W) - 1n);
const toSigned = (v: bigint, W: bigint): bigint => ((v >> (W - 1n)) & 1n ? v - (1n << W) : v);

/** the value of a constant expression as the unsigned bit pattern of its
 * two's-complement representation at W bits; every step is masked. */
function wideVal(e: RtExpr, W: bigint, sgn: boolean, lookup?: WideLookup): bigint | null {
  const node = e as WideNode;
  switch (node.type) {
    case 'num': {
      const f = (node as { fill?: string }).fill;
      if (f === '0') return 0n;
      if (f === '1') return (1n << W) - 1n;
      if (node.xmask || node.zmask || node.wideX || node.wideZ) return null;
      const ow = BigInt(wideSelfWidth(e, lookup) ?? 32);
      let raw: bigint;
      if (node.wideWords) {
        raw = 0n;
        for (let i = node.wideWords.length - 1; i >= 0; i--)
          raw = (raw << 32n) | BigInt(node.wideWords[i] >>> 0);
      } else {
        raw = BigInt(node.value! >>> 0);
      }
      raw = maskW(raw, ow < W ? ow : W);
      // an unsized decimal past 2^31 needs no special case here: its
      // self-width includes a zero sign bit, so the extension below
      // never fires on it and the value stays positive (F52, F66, F75)
      if (node.signed && sgn && ow < W && (raw >> (ow - 1n)) & 1n) raw = maskW(raw - (1n << ow), W);
      return raw;
    }
    case 'id': {
      const r = lookup?.(node.name!);
      if (!r) return null;
      let raw = 0n;
      for (let i = r.words.length - 1; i >= 0; i--) raw = (raw << 32n) | BigInt(r.words[i] >>> 0);
      const ow = BigInt(r.width);
      raw = maskW(raw, ow < W ? ow : W);
      if (r.signed && sgn && ow < W && (raw >> (ow - 1n)) & 1n) raw = maskW(raw - (1n << ow), W);
      return raw;
    }
    case 'un': {
      if (['!', '&', '|', '^', '~&', '~|', '~^', '^~'].includes(node.op!)) {
        // reductions and ! take their operand self-determined (F127)
        const ow = wideSelfWidth(node.e!, lookup);
        const os = wideSigned(node.e!, lookup);
        if (ow === null || os === null) return null;
        const v = wideVal(node.e!, BigInt(ow), os, lookup);
        if (v === null) return null;
        const full = (1n << BigInt(ow)) - 1n;
        let b: boolean;
        if (node.op === '!') b = v === 0n;
        else if (node.op === '&') b = v === full;
        else if (node.op === '~&') b = v !== full;
        else if (node.op === '|') b = v !== 0n;
        else if (node.op === '~|') b = v === 0n;
        else {
          let parity = 0n;
          for (let t = v; t > 0n; t >>= 1n) parity ^= t & 1n;
          b = node.op === '^' ? parity === 1n : parity === 0n;
        }
        return b ? 1n : 0n;
      }
      const v = wideVal(node.e!, W, sgn, lookup);
      if (v === null) return null;
      if (node.op === '~') return maskW(~v, W);
      if (node.op === '-') return maskW(-v, W);
      if (node.op === '+') return v;
      return null;
    }
    case 'bin': {
      if (node.op === '&&' || node.op === '||') {
        // logical operands are self-determined truth values (F127)
        const truth = (x: RtExpr): boolean | null => {
          const xw = wideSelfWidth(x, lookup);
          const xs = wideSigned(x, lookup);
          if (xw === null || xs === null) return null;
          const xv = wideVal(x, BigInt(xw), xs, lookup);
          return xv === null ? null : xv !== 0n;
        };
        const a = truth(node.l!);
        if (a === null) return null;
        const b = truth(node.r!);
        if (b === null) return null;
        return (node.op === '&&' ? a && b : a || b) ? 1n : 0n;
      }
      if (node.op === '<<' || node.op === '>>' || node.op === '>>>') {
        const l = wideVal(node.l!, W, sgn, lookup);
        // the count is self-determined (F52): 4-bit 15+1 shifts by 0
        const rw = wideSelfWidth(node.r!, lookup) ?? 32;
        const c = wideVal(node.r!, BigInt(rw), false, lookup);
        if (l === null || c === null || c > 2048n) return null;
        if (node.op === '<<') return maskW(l << c, W);
        if (node.op === '>>') return l >> c;
        return sgn ? maskW(toSigned(l, W) >> c, W) : l >> c;
      }
      if (CMP_OPS.has(node.op!)) {
        // comparison operands form their own context: the larger of the
        // two self-widths, signed only when both sides are (F113 — this
        // is how Icarus keeps 3000000000 > 5 true: the 33-bit literal
        // widens the comparison instead of wrapping to a sign bit)
        const lw = wideSelfWidth(node.l!, lookup);
        const rw = wideSelfWidth(node.r!, lookup);
        const ls = wideSigned(node.l!, lookup);
        const rs = wideSigned(node.r!, lookup);
        if (lw === null || rw === null || ls === null || rs === null) return null;
        const cw = BigInt(Math.max(lw, rw));
        const cs = ls && rs;
        let a = wideVal(node.l!, cw, cs, lookup);
        let b = wideVal(node.r!, cw, cs, lookup);
        if (a === null || b === null) return null;
        if (cs) {
          a = toSigned(a, cw);
          b = toSigned(b, cw);
        }
        switch (node.op) {
          case '<':
            return a < b ? 1n : 0n;
          case '>':
            return a > b ? 1n : 0n;
          case '<=':
            return a <= b ? 1n : 0n;
          case '>=':
            return a >= b ? 1n : 0n;
          case '==':
          case '===': // the wide path never sees x/z, where === is ==
            return a === b ? 1n : 0n;
          default:
            return a !== b ? 1n : 0n;
        }
      }
      const l = wideVal(node.l!, W, sgn, lookup);
      const r = wideVal(node.r!, W, sgn, lookup);
      if (l === null || r === null) return null;
      switch (node.op) {
        case '+':
          return maskW(l + r, W);
        case '-':
          return maskW(l - r, W);
        case '*':
          // cut at the context width, like + and - (the standard's rule).
          // Icarus's folding of a multiply whose UNSIZED-decimal operand
          // overflows the context is context-dependent in ways that defy
          // a single rule (probed: three answers for one subexpression in
          // three contexts) -- SEMANTICS.md lists the deviation; sized
          // multiplies agree everywhere tested.
          return maskW(l * r, W);
        case '/': {
          if (r === 0n) return null;
          return sgn ? maskW(toSigned(l, W) / toSigned(r, W), W) : l / r;
        }
        case '%': {
          if (r === 0n) return null;
          return sgn ? maskW(toSigned(l, W) % toSigned(r, W), W) : l % r;
        }
        case '&':
          return l & r;
        case '|':
          return l | r;
        case '^':
          return l ^ r;
        case '^~':
        case '~^':
          return maskW(~(l ^ r), W);
        default:
          return null;
      }
    }
    case 'cond': {
      const cs = wideSigned(node.c!, lookup);
      if (cs === null) return null;
      // the condition is self-determined (F52): (4'd15+4'd1) tests 0
      const cw = wideSelfWidth(node.c!, lookup) ?? 32;
      const c = wideVal(node.c!, BigInt(cw), cs, lookup);
      if (c === null) return null;
      return wideVal(c !== 0n ? node.t! : node.f!, W, sgn, lookup);
    }
    case 'concat': {
      let v = 0n;
      for (const p of node.parts!) {
        const pw = wideSelfWidth(p, lookup);
        if (pw === null) return null;
        const ps = wideSigned(p, lookup);
        if (ps === null) return null;
        const pv = wideVal(p, BigInt(pw), ps, lookup);
        if (pv === null) return null;
        v = (v << BigInt(pw)) | maskW(pv, BigInt(pw));
      }
      return maskW(v, W);
    }
    case 'repl': {
      const c = node.count as { type: string; value?: number };
      if (c.type !== 'num' || c.value == null || !node.parts) return null;
      let w = 0n;
      let unit = 0n;
      for (const p of node.parts) {
        const pw = wideSelfWidth(p, lookup);
        if (pw === null) return null;
        const ps = wideSigned(p, lookup);
        if (ps === null) return null;
        const pv = wideVal(p, BigInt(pw), ps, lookup);
        if (pv === null) return null;
        unit = (unit << BigInt(pw)) | maskW(pv, BigInt(pw));
        w += BigInt(pw);
      }
      let v = 0n;
      for (let i = 0; i < c.value; i++) v = (v << w) | unit;
      return maskW(v, W);
    }
    default:
      return null;
  }
}
