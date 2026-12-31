import type { Case, Cast, Expr, Num, Str } from '@owaveform/grammar';
import type {
  Design,
  KernelApi,
  MemoryTable,
  RtExpr,
  RtFunction,
  RtLValue,
  RtStmt,
  SignalTable,
} from './types.js';
import { evalPow2, evalPow4, truthB } from './ops.js';
import {
  clog2BigInt,
  constSignedValue,
  evalConstant,
  EXPAND,
  isPure2StateConst,
  LOSSLESS,
  resolveCastTargetInEnv,
  SIZED,
  sizeConst,
  strToNum,
  UNSIZED,
  UPSIZE,
  type ConstMode,
  type ConstSize,
} from './constant.js';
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
  type VXB,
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

/** Whether a `Num` leaf sign-extends into context `(W, sx)`. Unsized signed
 * parameters and unsized signed based literals carry indefinite sign precision
 * even in unsigned expressions, whereas sized signed literals only sign-extend
 * when the whole expression context is signed (`sx`). */
export function numSignExtends(n: Num, sx: boolean): boolean {
  if (!n.signed) return false;
  if (sx) return true;
  if (n.fromConst) return !!n.unsized;
  return !!n.unsized && !!n.based && n.based !== 10;
}

/** a constant index as a signed position, like indexOf in wide.ts */
export function constPos(e: RtExpr): number {
  if (e.type === 'num' && !e.wideWords && e.width <= 32) {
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

const REDUCTION_OR_NOT = new Set(['!', '&', '|', '^', '~&', '~|', '~^', '^~']);
export const CMP_OPS = new Set(['<', '>', '<=', '>=', '==', '!=', '===', '!==', '==?', '!=?']);

export function resolvedCastInfo(
  e: Cast,
  ctx: { design: Design; LW?: Record<string, number>; LS?: Record<string, boolean> },
): { tw: number; outS: boolean; twoState: boolean } {
  if (e.target.kind === 'resolved') {
    return {
      tw: e.target.width,
      outS: e.target.widthCast ? exprSigned(e.expr, ctx) : e.target.signed,
      twoState: e.target.twoState,
    };
  }
  const ct = resolveCastTargetInEnv(e.target, new Map());
  return {
    tw: ct.width,
    outS: ct.widthCast ? exprSigned(e.expr, ctx) : ct.signed,
    twoState: ct.twoState,
  };
}

/** static signedness of an expression (LRM-lite: signed only if all operands signed) */
export function exprSigned(
  e: RtExpr,
  ctx: { design: Design; LW?: Record<string, number>; LS?: Record<string, boolean> },
): boolean {
  switch (e.type) {
    case 'str':
      return false;
    case 'cast':
      return resolvedCastInfo(e, ctx).outS;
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
      if (e.op === '<<' || e.op === '>>' || e.op === '>>>' || e.op === '<<<' || e.op === '**')
        return exprSigned(e.l, ctx);
      return false;
    case 'cond':
      return exprSigned(e.t, ctx) && exprSigned(e.f, ctx);
    case 'call':
      return !!ctx.design.functions.get(e.name)?.signed;
    case 'sys':
      if (e.name === 'signed' || e.name === 'clog2' || e.name === 'random') return true;
      if (e.name === 'unsigned') return false;
      return false;
    default:
      return false;
  }
}

/*
 * Context-determined width calculus (IEEE 1364-2005 §5.4/5.5) extended with
 * the five-level mode lattice (`SIZED < UNSIZED < EXPAND < LOSSLESS < UPSIZE`,
 * D24, Phase 3). Starting at `SIZED`, ordinary signals and `< 2^30` literals
 * follow standard context-determined widths, while `>= 2^30` unsized literals
 * and unsized parameters enter `LOSSLESS` / `UPSIZE`, widening sums, products,
 * and comparisons past 32 bits so `hasWide` routes them automatically to
 * `evalBig` in `wide.ts`.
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

export type WidthCtx = {
  design: Design;
  LW?: Record<string, number>;
  LS?: Record<string, boolean>;
};

interface SysCastBase {
  innerW: number;
  innerS: boolean;
  castW: number;
  lossless: boolean;
}

interface Cached {
  _sw?: number;
  _ss?: boolean;
  _cc?: [number, boolean];
  _cl?: boolean;
  _cls?: boolean;
  _sz?: (ConstSize | undefined)[];
  _sc?: SysCastBase;
}

function stash<K extends keyof Cached>(o: object, key: K, value: Cached[K]): void {
  (o as Cached)[key] = value;
}

export function exprCarriesLossless(e: RtExpr, throughRightShift = false): boolean {
  const cacheKey = throughRightShift ? '_cls' : '_cl';
  const hit = (e as Cached)[cacheKey];
  if (hit !== undefined) return hit;
  let res: boolean;
  switch (e.type) {
    case 'num': {
      if (e.fill) {
        res = false;
        break;
      }
      if (e.fromConst) {
        res = !!e.unsized;
        break;
      }
      if (!e.unsized) {
        res = false;
        break;
      }
      if (!e.based || e.based === 10) {
        res = !!e.wideWords || e.value >>> 0 >= 0x40000000;
        break;
      }
      res = (e.basedWidth ?? e.uwidth ?? 32) >= 32;
      break;
    }
    case 'un':
      res = exprCarriesLossless(e.e, throughRightShift);
      break;
    case 'bin':
      if (
        e.op === '&&' ||
        e.op === '||' ||
        CMP_OPS.has(e.op) ||
        (!throughRightShift && (e.op === '>>' || e.op === '>>>'))
      ) {
        res = false;
      } else if (
        e.op === '<<' ||
        e.op === '<<<' ||
        e.op === '>>' ||
        e.op === '>>>' ||
        e.op === '**'
      ) {
        res = exprCarriesLossless(e.l, throughRightShift);
      } else {
        res =
          exprCarriesLossless(e.l, throughRightShift) ||
          exprCarriesLossless(e.r, throughRightShift);
      }
      break;
    case 'cond':
      res =
        exprCarriesLossless(e.t, throughRightShift) || exprCarriesLossless(e.f, throughRightShift);
      break;
    case 'sys':
      res =
        (e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1
          ? exprCarriesLossless(e.args[0], throughRightShift)
          : false;
      break;
    default:
      res = false;
  }
  stash(e, cacheKey, res);
  return res;
}

function tryConstShiftCount(e: RtExpr): number | null {
  if (e.type === 'num' && !e.fill && !e.xmask && !e.zmask && !e.wideWords && !e.wideX && !e.wideZ) {
    return e.value >>> 0;
  }
  try {
    const c = evalConstant(e as Expr);
    if (!c.xbits && c.bits <= 65_536n) return Number(c.bits);
  } catch {
    // runtime shift count: no static width expansion
  }
  return null;
}

/**
 * Width of an unsized left operand after a left shift, where the context
 * widens (Icarus 13.0, PEBLeftWidth::test_width). A constant count adds itself.
 * A count known only at run time adds the most it can hold, and then, since
 * that is a gross overestimate, the result is held to 32 bits.
 */
function leftShiftWidth(w: number, count: RtExpr, ctx: WidthCtx): number {
  const sh = tryConstShiftCount(count);
  if (sh !== null) return Math.min(w + Math.min(sh, 65_536), 65_536);
  const rw = exprWidth(count, ctx);
  const most = rw < 31 ? 2 ** rw - 1 : 65_536;
  const use = w + Math.min(most, 65_536);
  return use > w && use > 32 ? 32 : use;
}

function tryConstPowerExp(e: RtExpr): number | null {
  try {
    const c = evalConstant(e as Expr);
    if (c.xbits) return null;
    const v = c.signed ? constSignedValue(c) : c.bits;
    if (v <= 0n) return 0;
    if (v <= 65_536n) return Number(v);
  } catch {
    // runtime exponent: no static width expansion
  }
  return null;
}

export function exprSize(e: RtExpr, mode: ConstMode, ctx: WidthCtx): ConstSize {
  if (!ctx.LW) {
    const slots = (e as Cached)._sz;
    if (slots) {
      const hit = slots[mode];
      if (hit !== undefined) return hit;
    }
    const res = exprSizeUncached(e, mode, ctx);
    let target = (e as Cached)._sz;
    if (!target) {
      target = [undefined, undefined, undefined, undefined, undefined];
      stash(e, '_sz', target);
    }
    target[mode] = res;
    return res;
  }
  return exprSizeUncached(e, mode, ctx);
}

function exprSizeUncached(e: RtExpr, mode: ConstMode, ctx: WidthCtx): ConstSize {
  switch (e.type) {
    case 'str':
      return { width: Math.max(8, e.value.length * 8), signed: false, mode };
    case 'cast': {
      const c = resolvedCastInfo(e, ctx);
      return { width: c.tw, signed: c.outS, mode };
    }
    case 'num': {
      // Fast paths for sized literals and small unsized plain decimals (< 2^30)
      if (!e.unsized && !e.fill) {
        return { width: e.width, signed: !!e.signed, mode };
      }
      if (
        mode < LOSSLESS &&
        e.unsized &&
        !e.fromConst &&
        !e.fill &&
        (!e.based || e.based === 10) &&
        !e.wideWords &&
        e.value >>> 0 < 0x40000000
      ) {
        return { width: 32, signed: !!e.signed, mode: Math.max(mode, UNSIZED) as ConstMode };
      }
      return sizeConst(e as Expr, mode);
    }
    case 'id': {
      if (ctx.LW && e.name in ctx.LW) {
        return { width: ctx.LW[e.name], signed: !!ctx.LS?.[e.name], mode };
      }
      const s = ctx.design.signals.get(e.name);
      return { width: s ? s.width : 32, signed: s?.signed ?? false, mode };
    }
    case 'sel': {
      const w =
        e.sel.type === 'bit'
          ? 1
          : e.sel.type === 'part'
            ? partOf(e.sel)[1]
            : evalConst(e.sel.width, NO_PARAMS);
      return { width: w, signed: false, mode };
    }
    case 'memread': {
      const mm = ctx.design.memories.get(e.name);
      return { width: mm?.width ?? 32, signed: mm?.signed ?? false, mode };
    }
    case 'call': {
      const fn = ctx.design.functions.get(e.name);
      return { width: fn?.width ?? 32, signed: !!fn?.signed, mode };
    }
    case 'sys': {
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const c = exprSysCastSize(e.name, e.args[0], ctx);
        const nextMode = c.lossless ? (Math.max(mode, LOSSLESS) as ConstMode) : mode;
        return { width: c.castW, signed: c.outS, mode: nextMode };
      }
      if (e.name === 'clog2' || e.name === 'random') {
        return { width: 32, signed: true, mode };
      }
      if (e.name === 'sformatf') {
        const fmt = e.args?.[0]?.type === 'str' ? e.args[0].value : '';
        return { width: Math.max(64, fmt.length * 16), signed: false, mode };
      }
      if (e.name === 'time') {
        return { width: 64, signed: false, mode };
      }
      return { width: 32, signed: false, mode };
    }
    case 'un': {
      if (REDUCTION_OR_NOT.has(e.op)) {
        const sub = exprSize(e.e, mode >= LOSSLESS ? mode : SIZED, ctx);
        const nextMode = Math.max(mode, sub.mode) as ConstMode;
        return { width: 1, signed: false, mode: nextMode };
      }
      return exprSize(e.e, mode, ctx);
    }
    case 'bin': {
      if (e.op === '&&' || e.op === '||' || CMP_OPS.has(e.op)) {
        return { width: 1, signed: false, mode };
      }
      if (e.op === '<<' || e.op === '<<<' || e.op === '>>' || e.op === '>>>') {
        // Icarus 13.0, PEBLeftWidth::test_width: the left operand is sized on
        // its own, from SIZED. Its mode becomes the expression's only when the
        // context is still SIZED; a context that is already unsized keeps its
        // mode. Only from EXPAND up does a shift change the width or the mode.
        const ls = exprSize(e.l, SIZED, ctx);
        let m: ConstMode = mode === SIZED ? ls.mode : mode;
        let w = ls.width;
        if (m >= EXPAND) {
          if (e.op === '<<' || e.op === '<<<') {
            if (ls.mode !== SIZED) w = leftShiftWidth(w, e.r, ctx);
          } else if (m === LOSSLESS && ls.signed) {
            m = UPSIZE;
          }
        }
        return { width: w, signed: ls.signed, mode: m };
      }
      if (e.op === '**') {
        if (isPure2StateConst(e as Expr)) {
          return sizeConst(e as Expr, mode);
        }
        const subMode =
          (mode >= EXPAND || mode === SIZED) &&
          e.l.type === 'bin' &&
          ['<<', '<<<', '>>', '>>>', '**'].includes(e.l.op) &&
          exprCarriesLossless(e.l, true)
            ? EXPAND
            : SIZED;
        const ls = exprSize(e.l, subMode, ctx);
        const isSizedNumLiteral = e.l.type === 'num' && !e.l.unsized && !e.l.fromConst && !e.l.fill;
        const expandPow =
          (mode >= EXPAND && !isSizedNumLiteral) || (mode === SIZED && ls.mode >= LOSSLESS);
        if (!expandPow) {
          const nextMode = (
            ls.mode === UPSIZE && ls.width < 32 ? UPSIZE : Math.max(mode, Math.min(ls.mode, EXPAND))
          ) as ConstMode;
          return { width: ls.width, signed: ls.signed, mode: nextMode };
        }
        const exp = tryConstPowerExp(e.r);
        if (exp === null || exp <= 0) {
          const nextMode = (
            ls.mode >= LOSSLESS
              ? Math.max(mode, ls.mode)
              : Math.max(mode, Math.min(ls.mode, EXPAND))
          ) as ConstMode;
          return { width: ls.width, signed: ls.signed, mode: nextMode };
        }
        const w = Math.min(ls.width * exp, 65_536);
        const nextMode = (
          ls.mode >= LOSSLESS ? Math.max(mode, ls.mode) : Math.max(mode, EXPAND)
        ) as ConstMode;
        return { width: w, signed: ls.signed, mode: nextMode };
      }
      const r1 = exprSize(e.r, mode, ctx);
      const beforeL = r1.mode;
      const l = exprSize(e.l, r1.mode, ctx);
      let r = r1;
      let m = l.mode;
      if ((beforeL < EXPAND && m >= EXPAND) || (beforeL < LOSSLESS && m >= LOSSLESS)) {
        r = exprSize(e.r, m, ctx);
        m = Math.max(m, r.mode) as ConstMode;
      }
      if (l.signed !== r.signed && m === LOSSLESS) m = UPSIZE;
      const signed = l.signed && r.signed;
      let w: number;
      if (e.op === '+' || e.op === '-') {
        w = Math.max(l.width, r.width) + (m >= EXPAND ? 1 : 0);
      } else if (e.op === '*') {
        w = m >= EXPAND ? l.width + r.width : Math.max(l.width, r.width);
      } else {
        w = Math.max(l.width, r.width);
      }
      return { width: w, signed, mode: m };
    }
    case 'cond': {
      const t1 = exprSize(e.t, mode, ctx);
      const beforeF = t1.mode;
      const f = exprSize(e.f, t1.mode, ctx);
      let t = t1;
      let m = f.mode;
      if ((beforeF < EXPAND && m >= EXPAND) || (beforeF < LOSSLESS && m >= LOSSLESS)) {
        t = exprSize(e.t, m, ctx);
        m = Math.max(m, t.mode) as ConstMode;
      }
      if (t.signed !== f.signed && m === LOSSLESS) m = UPSIZE;
      return { width: Math.max(t.width, f.width), signed: t.signed && f.signed, mode: m };
    }
    case 'concat': {
      let w = 0;
      for (const p of e.parts) {
        const ps = exprSize(p, SIZED, ctx);
        w += finalExprWidth(p, ps);
      }
      return { width: w, signed: false, mode };
    }
    default:
      return { width: 32, signed: false, mode };
  }
}

function isOneBitBooleanExpr(e: RtExpr): boolean {
  return (
    (e.type === 'un' && REDUCTION_OR_NOT.has(e.op)) ||
    (e.type === 'bin' && (e.op === '&&' || e.op === '||' || CMP_OPS.has(e.op)))
  );
}

function finalExprWidth(e: RtExpr, sz: ConstSize): number {
  return sz.mode === UPSIZE && !isOneBitBooleanExpr(e) ? Math.max(sz.width, 32) : sz.width;
}

/** Inner and outer sizing of a `$signed(arg)` / `$unsigned(arg)` cast (memoized for F178). */
export function exprSysCastSize(
  name: 'signed' | 'unsigned',
  arg: RtExpr,
  ctx: WidthCtx,
): { innerW: number; innerS: boolean; castW: number; outS: boolean; lossless: boolean } {
  let base = !ctx.LW ? (arg as Cached)._sc : undefined;
  if (!base) {
    const hasLossless = exprCarriesLossless(arg, true);
    const sz = exprSize(arg, hasLossless ? EXPAND : SIZED, ctx);
    const innerW = finalExprWidth(arg, sz);
    const lossless = sz.mode >= LOSSLESS || hasLossless;
    const castW = lossless ? Math.max(innerW, 32) : innerW;
    base = { innerW, innerS: sz.signed, castW, lossless };
    if (!ctx.LW) stash(arg, '_sc', base);
  }
  return { ...base, outS: name === 'signed' };
}

/** Width and signedness of a runtime `$display` / `$monitor` argument. */
export function exprDisplaySize(
  e: RtExpr,
  ctx: WidthCtx,
): { width: number; signed: boolean; lossless: boolean } {
  const sz = exprSize(e, SIZED, ctx);
  const width = finalExprWidth(e, sz);
  return { width, signed: sz.signed, lossless: sz.mode >= LOSSLESS };
}

function sizeOperandGroup(exprs: readonly RtExpr[], ctx: WidthCtx): [number, boolean] {
  let cm = SIZED as ConstMode;
  let sizes = exprs.map((x) => {
    const s = exprSize(x, cm, ctx);
    cm = Math.max(cm, s.mode) as ConstMode;
    return s;
  });
  if (cm >= EXPAND) {
    sizes = exprs.map((x) => {
      const s = exprSize(x, cm, ctx);
      cm = Math.max(cm, s.mode) as ConstMode;
      return s;
    });
  }
  const allSigned = sizes.every((s) => s.signed);
  const anySigned = sizes.some((s) => s.signed);
  if (anySigned && !allSigned && cm === LOSSLESS) cm = UPSIZE;
  let cw = 0;
  for (const s of sizes) if (s.width > cw) cw = s.width;
  if (cm === UPSIZE) cw = Math.max(cw, 32);
  if (cm >= EXPAND && cw < 32) cw += 1;
  return [cw, allSigned];
}

/** Static width of an expression under the mode rule starting at `SIZED`. */
export function exprWidth(e: RtExpr, ctx: WidthCtx): number {
  const sz = exprSize(e, SIZED, ctx);
  return finalExprWidth(e, sz);
}

/** cached self-determined width (constant per node: trees are per-design) */
export function selfWidth(e: RtExpr, ctx: WidthCtx): number {
  if (ctx.LW) return exprWidth(e, ctx);
  let w = (e as Cached)._sw;
  if (w === undefined) stash(e, '_sw', (w = exprWidth(e, ctx)));
  return w;
}

/** cached self-determined signedness */
export function selfSigned(e: RtExpr, ctx: WidthCtx): boolean {
  if (ctx.LW) return exprSigned(e, ctx);
  let s = (e as Cached)._ss;
  if (s === undefined) stash(e, '_ss', (s = exprSigned(e, ctx)));
  return s;
}

/** comparison operands form their own context: common width, common signedness */
export function cmpCtx(e: { l: RtExpr; r: RtExpr }, ctx: WidthCtx): [number, boolean] {
  if (ctx.LW) return sizeOperandGroup([e.r, e.l], ctx);
  let c = (e as Cached)._cc;
  if (!c) {
    c = sizeOperandGroup([e.r, e.l], ctx);
    stash(e, '_cc', c);
  }
  return c;
}

/** case subject and items form one context (LRM 9.5) */
export function caseCtx(
  s: { subject: RtExpr; items: { exprs: RtExpr[] | null }[] },
  ctx: WidthCtx,
): [number, boolean] {
  if (ctx.LW) {
    const group: RtExpr[] = [s.subject];
    for (const item of s.items) {
      if (item.exprs) group.push(...item.exprs);
    }
    return sizeOperandGroup(group, ctx);
  }
  let c = (s as Cached)._cc;
  if (!c) {
    const group: RtExpr[] = [s.subject];
    for (const item of s.items) {
      if (item.exprs) group.push(...item.exprs);
    }
    stash(s, '_cc', (c = sizeOperandGroup(group, ctx)));
  }
  return c;
}

/** width of an assignment target (the select width when the LHS is a select) */
export function lvalueWidth(
  lv: {
    name: string;
    sel: unknown;
    mem?: boolean;
    memSlice?: { lsb: RtExpr; width: number };
    parts?: RtLValue[];
  },
  ctx: WidthCtx,
): number {
  if (lv.parts) {
    let total = 0;
    for (const p of lv.parts) total += lvalueWidth(p, ctx);
    return total;
  }
  if (lv.mem)
    return lv.memSlice ? lv.memSlice.width : (ctx.design.memories.get(lv.name)?.width ?? 32);
  const full =
    ctx.LW && lv.name in ctx.LW ? ctx.LW[lv.name] : (ctx.design.signals.get(lv.name)?.width ?? 32);
  const sel = lv.sel as { type: string; msb?: RtExpr; lsb?: RtExpr; width?: RtExpr } | null;
  if (!sel) return full;
  try {
    if (sel.type === 'bit') return 1;
    if (sel.type === 'part') return partOf({ msb: sel.msb!, lsb: sel.lsb! })[1];
    return evalConst(sel.width!, NO_PARAMS);
  } catch {
    return full;
  }
}

/**
 * The narrowest width an expression can be evaluated at and still give the
 * same low bits (Icarus 13.0, `PExpr::min_width`). `Infinity` where the high
 * bits reach the low ones, so the expression must keep its full width: a right
 * shift, a division, a remainder, a power.
 */
export function exprMinWidth(e: RtExpr, ctx: WidthCtx): number {
  switch (e.type) {
    case 'num':
      if (e.fill) return Infinity;
      // an unsized literal counts for the bits it needs, not the 32 it is given
      return exprSize(e, e.unsized && !e.fromConst ? LOSSLESS : SIZED, ctx).width;
    case 'id':
    case 'sel':
    case 'memread':
    case 'concat':
    case 'call':
    case 'cast':
      return exprSize(e, SIZED, ctx).width;
    case 'sys':
      return (e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1
        ? exprMinWidth(e.args[0], ctx)
        : Infinity;
    case 'un':
      return REDUCTION_OR_NOT.has(e.op) ? 1 : exprMinWidth(e.e, ctx);
    case 'bin':
      if (e.op === '&&' || e.op === '||' || CMP_OPS.has(e.op)) return 1;
      if (e.op === '<<' || e.op === '<<<') return exprMinWidth(e.l, ctx);
      if (e.op === '>>' || e.op === '>>>' || e.op === '**' || e.op === '/' || e.op === '%') {
        return Infinity;
      }
      return Math.max(exprMinWidth(e.l, ctx), exprMinWidth(e.r, ctx));
    case 'cond':
      return Math.max(exprMinWidth(e.t, ctx), exprMinWidth(e.f, ctx));
    default:
      return Infinity;
  }
}

/**
 * Width an assignment's right-hand side is evaluated at. It is the wider of
 * the expression and the target, except that Icarus prunes an expression wider
 * than its target down to the target (or to `exprMinWidth`, if that is wider)
 * when doing so cannot change the bits kept. The difference shows with unknown
 * bits: `(r <<< 34) - k` into 33 bits, with `r` unknown, is known at 33 bits
 * and all x at 35.
 */
function assignWidth(lv: Parameters<typeof lvalueWidth>[0], expr: RtExpr, ctx: WidthCtx): number {
  const lw = lvalueWidth(lv, ctx);
  const sw = selfWidth(expr, ctx);
  if (sw <= lw) return lw;
  const mw = exprMinWidth(expr, ctx);
  return mw === Infinity ? sw : Math.max(mw, lw);
}

/** context of an assignment: see assignWidth; sign from the RHS */
export function assignCtx(
  lv: {
    name: string;
    sel: unknown;
    mem?: boolean;
    memSlice?: { lsb: RtExpr; width: number };
    parts?: RtLValue[];
  },
  expr: RtExpr,
  ctx: WidthCtx,
): [number, boolean] {
  if (ctx.LW) {
    return [assignWidth(lv, expr, ctx), selfSigned(expr, ctx)];
  }
  let c = (expr as { _ac?: [number, boolean] })._ac;
  if (c === undefined) {
    c = [assignWidth(lv, expr, ctx), selfSigned(expr, ctx)];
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
    case 'cast': {
      const c = resolvedCastInfo(e, ctx);
      return c.twoState ? 0 : (zmaskOf(e.expr, ctx) & maskOf(c.tw)) >>> 0;
    }
    case 'num': {
      const f = e.fill;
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
        const w = selfWidth(p, ctx);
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
  /** local signedness */
  LS?: Record<string, boolean>;
  /** full values of function locals wider than 32 bits (L holds the low word) */
  LBIG?: Record<string, bigint>;
  /** 4-state function-local planes and 2-state flags (F273) */
  LVX?: Record<string, VXB>;
  L2S?: Record<string, boolean>;
}

/** Post-elaboration constant evaluation for parameter-free expressions
 * (used by select width helpers and `packages/synth`). */
export function evalConst(
  e: RtExpr,
  _params?: Map<string, number>,
  _signed?: Map<string, boolean>,
  W?: number,
  S?: boolean,
): number {
  const ctx: EvalCtx = {
    S: Object.create(null),
    M: Object.create(null),
    K: { time: 0, fn: {} },
    design: NO_DESIGN,
  };
  return evalExpr(e, ctx, W, S);
}

/**
 * Interpreted 2-state expression evaluator — the reference implementation (D5).
 * Expressions wider than 32 bits (or containing any >32-bit group) delegate
 * directly to `evalBig` in `wide.ts`.
 */
export function evalExpr(e: RtExpr, ctx: EvalCtx, W?: number, S?: boolean): number {
  if (W === undefined) {
    W = selfWidth(e, ctx);
    S = selfSigned(e, ctx);
  }
  if (W > 32 || hasWide(e, ctx)) return low32(evalBig(e, ctx, W, S).v);
  const sx = S === true;
  const m = maskOf(W);
  switch (e.type) {
    case 'str':
      return evalExpr(strToNum(e.value), ctx, W, S);
    case 'cast': {
      const c = resolvedCastInfo(e, ctx);
      const aw = Math.max(c.tw, selfWidth(e.expr, ctx));
      const as_ = selfSigned(e.expr, ctx);
      const raw = aw > 32 ? low32(evalBig(e.expr, ctx, aw, as_).v) : evalExpr(e.expr, ctx, aw, as_);
      return ext((raw & maskOf(c.tw)) >>> 0, c.tw, W, c.outS && sx);
    }
    case 'num': {
      const f = e.fill;
      if (f) return f === '1' ? m : 0;
      return ext((e.value & maskOf(e.width)) >>> 0, e.width, W, numSignExtends(e, sx));
    }
    case 'id': {
      if (ctx.L && e.name in ctx.L) return ext(ctx.L[e.name], ctx.LW?.[e.name] ?? 32, W, sx);
      const s = ctx.S[e.name];
      if (s) return ext(s.value, s.width, W, sx);
      throw new Error('unknown identifier: ' + e.name);
    }
    case 'sel': {
      const sig = !(ctx.L && e.name in ctx.L) ? ctx.S[e.name] : undefined;
      const wide = sig?.wide;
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
          const [cw, cs] = cmpCtx(e, ctx);
          const cm = maskOf(cw);
          const l = evalExpr(e.l, ctx, cw, cs),
            r = evalExpr(e.r, ctx, cw, cs);
          const zl = (zmaskOf(e.l, ctx) & cm) >>> 0,
            zr = (zmaskOf(e.r, ctx) & cm) >>> 0;
          const same = zl === zr && (l & ~zl) >>> 0 === (r & ~zr) >>> 0;
          return (e.op === '===') === same ? 1 : 0;
        }
        case '==?':
        case '!=?': {
          const [cw, cs] = cmpCtx(e, ctx);
          const l = evalExpr(e.l, ctx, cw, cs);
          const r4 = eval4(e.r, ctx, cw, cs);
          const care = (~r4.x & maskOf(cw)) >>> 0;
          const eq = ((l ^ r4.v) & care) >>> 0 === 0;
          return (e.op === '==?') === eq ? 1 : 0;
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
        case '**': {
          const l = evalExpr(e.l, ctx, W, S);
          const rw = selfWidth(e.r, ctx);
          const rs = selfSigned(e.r, ctx);
          const r = evalExpr(e.r, ctx, rw, rs);
          return low32(evalPow2(BigInt(l >>> 0), BigInt(r >>> 0), W, sx, rs, rw));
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
        const c = exprSysCastSize(e.name, e.args[0], ctx);
        const v = evalExpr(e.args[0], ctx, c.castW, c.innerS);
        return ext(v, c.castW, W, c.outS && sx);
      }
      if (e.name === 'clog2' && e.args?.length === 1) {
        const r = evalBig(e.args[0], ctx);
        return ext(clog2BigInt(r.v) >>> 0, 32, W, sx);
      }
      if (e.name === 'sformatf' && ctx.K.sformatf) {
        const r = ctx.K.sformatf((e.args ?? []) as never);
        return ext(low32(r.v), Math.min(r.w, 32), W, false);
      }
      if (e.name === 'random' && ctx.K.random) {
        const arg = e.args?.[0];
        let val: number;
        if (!arg) {
          val = ctx.K.random();
        } else if (arg.type === 'id' && ctx.L && arg.name in ctx.L) {
          val = ctx.K.random(undefined, ctx.L[arg.name]);
          ctx.L[arg.name] = val >>> 0;
          if (ctx.LBIG && arg.name in ctx.LBIG) ctx.LBIG[arg.name] = BigInt(val >>> 0);
        } else if (arg.type === 'id' && ctx.S[arg.name]) {
          val = ctx.K.random(arg.name);
        } else {
          val = ctx.K.random(undefined, evalExpr(arg, ctx, 32, true));
        }
        return ext(val >>> 0, 32, W, sx);
      }
      if (e.name === 'time') return ctx.K.time >>> 0;
      throw new Error('unsupported system function: $' + e.name);
  }
  throw new Error('cannot evaluate: ' + (e as { type?: string })?.type);
}

/** Sign- or zero-extend a don't-care mask from `fromW` into case width `cw`. */
function extendDc(dc: bigint, fromW: number, cw: number, signExt: boolean): bigint {
  const m = maskB(cw);
  if (fromW <= 0) return 0n;
  dc &= maskB(fromW);
  if (fromW >= cw) return dc & m;
  if (signExt && (dc & (1n << BigInt(fromW - 1))) !== 0n) dc |= m ^ maskB(fromW);
  return dc & m;
}

function numPlanes(n: Num): { z: bigint; x: bigint } {
  const wide = n as Num & { wideX?: number[]; wideZ?: number[] };
  return {
    z: wide.wideZ ? wordsToBig(wide.wideZ) : BigInt((n.zmask ?? 0) >>> 0),
    x: wide.wideX ? wordsToBig(wide.wideX) : BigInt((n.xmask ?? 0) >>> 0),
  };
}

/** Don't-care bits from a literal case item (`z`/`?`, and `x` under casex). */
export function caseItemDontCare(
  kind: Case['kind'],
  item: RtExpr,
  ctx: EvalCtx,
  cw: number,
  cs: boolean,
): bigint {
  if (kind === 'case' || item.type !== 'num') return 0n;
  const n = item as Num & { fill?: string };
  if (n.fill === 'z' || (kind === 'casex' && n.fill === 'x')) return maskB(cw);
  const { z, x } = numPlanes(n);
  let dc = z | (kind === 'casex' ? x : 0n);
  dc = extendDc(dc, selfWidth(item, ctx), cw, numSignExtends(n, cs));
  // IEEE 1364-2005 §3.5.1: an unsized based literal whose leading digit is
  // x/z/? pads those don't-cares across a wider case context (F170).
  if (n.unsized && !n.fromConst && n.based && n.based !== 10) {
    const ownW = Math.max(32, n.basedWidth ?? n.uwidth ?? 32);
    if (cw > ownW) {
      const top = 1n << BigInt(ownW - 1);
      const pad = maskB(cw) ^ maskB(ownW);
      if (dc & top) dc |= pad;
    }
  }
  return dc & maskB(cw);
}

function signalZBits(s: {
  wide: Uint32Array | null;
  wideZ?: Uint32Array | null;
  zmask: number;
}): bigint {
  if (s.wide) return s.wideZ ? wordsToBig(s.wideZ) : 0n;
  return BigInt(s.zmask >>> 0);
}

/** Raw z plane of a z-transparent subject, at the subject's own width. */
function subjectZRaw(e: RtExpr, ctx: EvalCtx): { z: bigint; w: number } {
  switch (e.type) {
    case 'num': {
      const f = (e as Num & { fill?: string }).fill;
      const w = selfWidth(e, ctx);
      if (f === 'z') return { z: maskB(w), w };
      if (f) return { z: 0n, w };
      return { z: numPlanes(e).z & maskB(e.width), w: e.width };
    }
    case 'id': {
      if ((ctx.LVX && e.name in ctx.LVX) || (ctx.L && e.name in ctx.L)) {
        return { z: 0n, w: ctx.LW?.[e.name] ?? 32 };
      }
      const s = ctx.S[e.name];
      if (!s) return { z: 0n, w: 32 };
      return { z: signalZBits(s), w: s.width };
    }
    case 'sel': {
      const local = (ctx.LVX && e.name in ctx.LVX) || (ctx.L && e.name in ctx.L);
      const s = local ? undefined : ctx.S[e.name];
      const w = selfWidth(e, ctx);
      if (!s) return { z: 0n, w };
      const at = selBounds(e.sel as FnSel, ctx);
      if (!at) return { z: 0n, w };
      const [lo, sw] = at;
      const zs = signalZBits(s);
      if (lo >= BigInt(s.width) || lo + BigInt(sw) <= 0n) return { z: 0n, w };
      const shifted = lo >= 0n ? zs >> lo : zs << -lo;
      return { z: shifted & maskB(sw), w: sw };
    }
    case 'concat': {
      let z = 0n;
      let w = 0;
      for (const p of e.parts) {
        const pw = selfWidth(p, ctx);
        z = (z << BigInt(pw)) | (subjectZRaw(p, ctx).z & maskB(pw));
        w += pw;
      }
      return { z, w };
    }
    case 'cast': {
      const c = resolvedCastInfo(e, ctx);
      if (c.twoState) return { z: 0n, w: c.tw };
      const inner = subjectZRaw(e.expr, ctx);
      return { z: inner.z & maskB(c.tw), w: c.tw };
    }
    case 'cond': {
      const c = evalBig(e.c, ctx);
      const t = truthB(c);
      if (t === true) return subjectZRaw(e.t, ctx);
      if (t === false) return subjectZRaw(e.f, ctx);
      const a = subjectZRaw(e.t, ctx);
      const b = subjectZRaw(e.f, ctx);
      const w = Math.max(a.w, b.w);
      return { z: a.z & b.z, w };
    }
    case 'sys':
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        return subjectZRaw(e.args[0], ctx);
      }
      return { z: 0n, w: selfWidth(e, ctx) };
    default:
      return { z: 0n, w: selfWidth(e, ctx) };
  }
}

/** Z bits of a casez subject, extended into the case context. */
export function caseSubjectZ(e: RtExpr, ctx: EvalCtx, cw: number, cs: boolean): bigint {
  const raw = subjectZRaw(e, ctx);
  const signExt = e.type === 'num' ? numSignExtends(e, cs) : cs && selfSigned(e, ctx);
  return extendDc(raw.z, raw.w, cw, signExt);
}

/** Combined don't-care mask for one casez/casex arm. */
export function caseArmDontCare(
  kind: Case['kind'],
  subjectExpr: RtExpr,
  subjectX: bigint,
  item: RtExpr,
  ctx: EvalCtx,
  cw: number,
  cs: boolean,
): bigint {
  let dc = caseItemDontCare(kind, item, ctx, cw, cs);
  if (kind === 'casex') dc |= subjectX & maskB(cw);
  else if (kind === 'casez') dc |= caseSubjectZ(subjectExpr, ctx, cw, cs);
  return dc & maskB(cw);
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
  const W = cw ?? 32;
  const S = cs === true;
  const v = evalExpr(item, ctx, W, S);
  if (kind === 'case' || item.type !== 'num') return subject === v;
  const dc = Number(caseItemDontCare(kind, item, ctx, W, S) & 0xffffffffn) >>> 0;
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
  const staticLocals = (fn.locals ?? []).filter((l) => l.static);
  let SL: Record<string, bigint> | null = null;
  const initStatic = (): Record<string, bigint> => {
    const sl: Record<string, bigint> = Object.create(null);
    const ictx: EvalCtx = {
      ...ctx,
      L: Object.create(null),
      LW: Object.create(null),
      LS: Object.create(null),
      LBIG: Object.create(null),
    };
    for (const inp of fn.inputs) {
      ictx.LW![inp.name] = inp.width;
      ictx.LS![inp.name] = !!inp.signed;
      setLocal(ictx, inp.name, 0n);
    }
    for (const loc of fn.locals ?? []) {
      ictx.LW![loc.name] = loc.width;
      ictx.LS![loc.name] = !!loc.signed;
      setLocal(ictx, loc.name, 0n);
    }
    ictx.LW![fn.name] = fn.width;
    ictx.LS![fn.name] = !!fn.signed;
    setLocal(ictx, fn.name, 0n);
    for (const loc of staticLocals) {
      if (loc.init) execFnAssign({ name: loc.name, sel: null }, loc.init, ictx);
      sl[loc.name] = ictx.LBIG![loc.name] ?? BigInt(ictx.L![loc.name]);
    }
    SL = sl;
    return sl;
  };
  return (...args) => {
    const sl = SL ?? (staticLocals.length > 0 ? initStatic() : null);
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
    for (const loc of fn.locals ?? []) {
      fctx.LW![loc.name] = loc.width;
      fctx.LS![loc.name] = !!loc.signed;
      setLocal(fctx, loc.name, sl && loc.static ? sl[loc.name] : 0n);
    }
    fctx.LW![fn.name] = fn.width;
    fctx.LS![fn.name] = !!fn.signed;
    setLocal(fctx, fn.name, 0n);
    try {
      execFnStmt(fn.body, fctx, fn.name);
    } finally {
      if (sl) {
        for (const loc of staticLocals) {
          sl[loc.name] = fctx.LBIG![loc.name] ?? BigInt(fctx.L![loc.name]);
        }
      }
    }
    return fn.isVoid ? 0n : (fctx.LBIG![fn.name] ?? BigInt(fctx.L![fn.name]));
  };
}

/** The system tasks that print, which a function may run (LRM 1800-2017
 * §13.4 forbids only what takes time). The rest are ignored inside a
 * function: $finish, $stop and $fatal would end the run from the middle of
 * an expression, and $monitor and $strobe schedule work for later. */
export const FN_PRINT_TASKS: ReadonlySet<string> = new Set([
  'display',
  'write',
  'info',
  'warning',
  'error',
]);

function fnSyscall(name: string, args: (RtExpr | Str)[], ctx: EvalCtx): void {
  if (FN_PRINT_TASKS.has(name)) ctx.K.syscall?.(name, args, ctx);
}

function setLocal(ctx: EvalCtx, name: string, v: bigint): void {
  const w = ctx.LW![name];
  v &= maskB(w);
  ctx.L![name] = low32(v);
  if (w > 32) ctx.LBIG![name] = v;
}

type FnFlow = 'normal' | 'break' | 'continue' | 'return';

function execFnStmt(s: RtStmt, ctx: EvalCtx, fnName: string): FnFlow {
  switch (s.type) {
    case 'block':
      for (const st of s.stmts) {
        const flow = execFnStmt(st, ctx, fnName);
        if (flow !== 'normal') return flow;
      }
      return 'normal';
    case 'if':
      if (isTrue(s.cond, ctx)) return execFnStmt(s.then, ctx, fnName);
      if (s.else) return execFnStmt(s.else, ctx, fnName);
      return 'normal';
    case 'case': {
      const [cw, cs] = caseCtx(s, ctx);
      const wide = caseIsWide(s, ctx);
      const big = wide ? evalBig(s.subject, ctx, cw, cs) : null;
      const subj = wide ? 0 : evalExpr(s.subject, ctx, cw, cs);
      const hit = (e: RtExpr): boolean =>
        big
          ? caseMatchBig(s.kind, big, e, ctx, cw, cs, s.subject)
          : caseMatches(s.kind, subj, e, ctx, cw, cs);
      let dflt: RtStmt | null = null;
      for (const item of s.items) {
        if (item.exprs === null) {
          dflt = item.body;
          continue;
        }
        if (item.exprs.some(hit)) {
          return execFnStmt(item.body, ctx, fnName);
        }
      }
      if (dflt) return execFnStmt(dflt, ctx, fnName);
      return 'normal';
    }
    case 'ba':
      execFnAssign(s.lv, s.expr, ctx);
      return 'normal';
    case 'for': {
      execFnAssign(s.init.lv, s.init.expr, ctx);
      let guard = 0;
      while (isTrue(s.cond, ctx)) {
        const flow = execFnStmt(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
        if (s.stepPre) {
          for (const sp of s.stepPre) execFnStmt(sp, ctx, fnName);
        }
        execFnAssign(s.step.lv, s.step.expr, ctx);
        if (++guard > 1_000_000) throw new Error('for loop exceeded 1M iterations');
      }
      return 'normal';
    }
    case 'while': {
      let guard = 0;
      while (isTrue(s.cond, ctx)) {
        const flow = execFnStmt(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
        if (++guard > 1_000_000) throw new Error('while loop exceeded 1M iterations');
      }
      return 'normal';
    }
    case 'dowhile': {
      let guard = 0;
      do {
        const flow = execFnStmt(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
        if (++guard > 1_000_000) throw new Error('do-while loop exceeded 1M iterations');
      } while (isTrue(s.cond, ctx));
      return 'normal';
    }
    case 'repeat': {
      const n = evalRepeatCount(s.count, ctx);
      if (n > 1_000_000) throw new Error('repeat loop exceeded 1M iterations');
      for (let i = 0; i < n; i++) {
        const flow = execFnStmt(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
      }
      return 'normal';
    }
    case 'forever': {
      let guard = 0;
      for (;;) {
        const flow = execFnStmt(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
        if (++guard > 1_000_000) throw new Error('forever loop exceeded 1M iterations');
      }
      return 'normal';
    }
    case 'break':
      return 'break';
    case 'continue':
      return 'continue';
    case 'return':
      if (s.expr !== null) {
        execFnAssign({ name: fnName, sel: null }, s.expr, ctx);
      }
      return 'return';
    case 'taskcall': {
      if (s.isFnCall) {
        const fd = ctx.design.functions.get(s.name);
        const args = s.args.map((a, i) => {
          const inp = fd?.inputs[i];
          const r = evalBig(
            a,
            ctx,
            Math.max(inp?.width ?? 32, selfWidth(a, ctx)),
            selfSigned(a, ctx),
          );
          return inp?.twoState ? { v: r.v & ~r.x, x: 0n } : r;
        });
        if (ctx.K.fnNeeds4?.[s.name] || args.some((a) => a.x !== 0n)) {
          ctx.K.fn4?.[s.name]?.(...args);
        } else {
          const big = ctx.K.fnBig?.[s.name];
          if (big) big(...args.map((a) => a.v));
          else {
            const f = ctx.K.fn[s.name];
            if (!f) throw new Error('unknown function: ' + s.name);
            f(...args.map((a) => low32(a.v)));
          }
        }
        return 'normal';
      }
      throw new Error('task call inside function');
    }
    case 'nba':
      throw new Error('non-blocking assignment inside function');
    case 'delay':
      throw new Error('delay inside function');
    case 'event':
      throw new Error('event control inside function');
    case 'wait':
      throw new Error('wait statement inside function');
    case 'syscall':
      fnSyscall(s.name, s.args as (RtExpr | Str)[], ctx);
      return 'normal';
    default:
      throw new Error('unsupported statement in function: ' + (s as { type?: string }).type);
  }
}

/**
 * Evaluate a `repeat (expr)` iteration count (IEEE 1364-2005 §9.6).
 * X/Z or signed negative counts execute 0 times.
 */
export function evalRepeatCount(e: RtExpr, ctx: EvalCtx): number {
  const w = selfWidth(e, ctx);
  const s = selfSigned(e, ctx);
  const r = evalBig(e, ctx, w, s);
  if (r.x !== 0n) return 0;
  const n = s ? BigInt.asIntN(w, r.v) : r.v;
  if (n <= 0n) return 0;
  if (n > 1_000_000n) return 1_000_001;
  return Number(n);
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

function writeFnLValueBig(lv: RtLValue, val: bigint, ctx: EvalCtx): void {
  if (lv.parts) {
    let shift = 0n;
    for (let i = lv.parts.length - 1; i >= 0; i--) {
      const part = lv.parts[i];
      const pw = lvalueWidth(part, ctx);
      writeFnLValueBig(part, (val >> shift) & maskB(pw), ctx);
      shift += BigInt(pw);
    }
    return;
  }
  const L = ctx.L!,
    LW = ctx.LW!;
  const name = lv.name;
  if (!(name in L)) {
    if ((lv as RtLValue).mem) {
      const idx = indexOf((lv.sel as { idx: RtExpr }).idx, ctx);
      if (idx === null) return;
      if ((lv as RtLValue).memSlice) {
        const ms = (lv as RtLValue).memSlice!;
        const lsb = indexOf(ms.lsb, ctx);
        if (lsb !== null) ctx.K.writeMemSlice?.(name, Number(idx), lsb, ms.width, val);
      } else {
        ctx.K.writeMem?.(name, Number(idx), val);
      }
      return;
    }
    if (lv.sel) {
      const at = selBounds(lv.sel as FnSel, ctx);
      if (at) ctx.K.writeSigSlice?.(name, at[0], at[1], val);
      return;
    }
    ctx.K.writeSig?.(name, val);
    return;
  }
  const w = LW[name];
  const sel = lv.sel as FnSel | null;
  const at: [bigint, number] | null = sel ? selBounds(sel, ctx) : [0n, w];
  if (!at) return;
  const [lo, sw] = at;
  const cur = { v: ctx.LBIG?.[name] ?? BigInt(L[name]), x: 0n };
  setLocal(ctx, name, insertPlanes(cur, w, lo, sw, { v: val, x: 0n }).v);
}

function execFnAssign(lv: RtLValue, expr: RtExpr, ctx: EvalCtx): void {
  const [aw, as_] = assignCtx(lv, expr, ctx);
  const L = ctx.L!,
    LW = ctx.LW!;
  const name = lv.name;
  if (lv.parts || !(name in L)) {
    const r = evalBig(expr, ctx, aw, as_).v;
    writeFnLValueBig(lv, r, ctx);
    return;
  }
  const w = LW[name];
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

function initVXB(w: number, twoState?: boolean): VXB {
  return { v: 0n, x: twoState ? 0n : maskB(w) };
}

function setLocal4(ctx: EvalCtx, name: string, r: VXB): void {
  const w = ctx.LW![name];
  const m = maskB(w);
  const x = ctx.L2S?.[name] ? 0n : r.x & m;
  const v = r.v & m & ~x;
  ctx.LVX![name] = { v, x };
  ctx.L![name] = low32(v);
  if (w > 32) ctx.LBIG![name] = v;
}

function writeFnLValue4(lv: RtLValue, r: VXB, ctx: EvalCtx): void {
  if (lv.parts) {
    let shift = 0n;
    for (let i = lv.parts.length - 1; i >= 0; i--) {
      const part = lv.parts[i];
      const pw = lvalueWidth(part, ctx);
      const pm = maskB(pw);
      writeFnLValue4(part, { v: (r.v >> shift) & pm, x: (r.x >> shift) & pm }, ctx);
      shift += BigInt(pw);
    }
    return;
  }
  const LVX = ctx.LVX!,
    LW = ctx.LW!;
  const name = lv.name;
  if (!(name in LVX)) {
    if (lv.mem) {
      const idx = indexOf((lv.sel as { idx: RtExpr }).idx, ctx);
      if (idx === null) return;
      if (lv.memSlice) {
        const lsb = indexOf(lv.memSlice.lsb, ctx);
        if (lsb !== null)
          ctx.K.writeMemSlice?.(name, Number(idx), lsb, lv.memSlice.width, r.v & ~r.x);
      } else {
        ctx.K.writeMem?.(name, Number(idx), r.v & ~r.x);
      }
      return;
    }
    if (lv.sel) {
      const at = selBounds(lv.sel as FnSel, ctx);
      if (at) ctx.K.writeSigSlice?.(name, at[0], at[1], r.v, r.x);
      return;
    }
    ctx.K.writeSig?.(name, r.v, r.x);
    return;
  }
  const w = LW[name];
  const sel = lv.sel as FnSel | null;
  const at: [bigint, number] | null = sel ? selBounds(sel, ctx) : [0n, w];
  if (!at) return;
  setLocal4(ctx, name, insertPlanes(LVX[name], w, at[0], at[1], r));
}

function execFnAssign4(lv: RtLValue, expr: RtExpr, ctx: EvalCtx): void {
  const [aw, as_] = assignCtx(lv, expr, ctx);
  const r = evalBig(expr, ctx, aw, as_);
  writeFnLValue4(lv, r, ctx);
}

function execFnStmt4(s: RtStmt, ctx: EvalCtx, fnName: string): FnFlow {
  switch (s.type) {
    case 'block':
      for (const st of s.stmts) {
        const flow = execFnStmt4(st, ctx, fnName);
        if (flow !== 'normal') return flow;
      }
      return 'normal';
    case 'if':
      if (isTrue(s.cond, ctx)) return execFnStmt4(s.then, ctx, fnName);
      if (s.else) return execFnStmt4(s.else, ctx, fnName);
      return 'normal';
    case 'case': {
      const [cw, cs] = caseCtx(s, ctx);
      const subj = evalBig(s.subject, ctx, cw, cs);
      const hit = (e: RtExpr): boolean => caseMatchBig(s.kind, subj, e, ctx, cw, cs, s.subject);
      let dflt: RtStmt | null = null;
      for (const item of s.items) {
        if (item.exprs === null) {
          dflt = item.body;
          continue;
        }
        if (item.exprs.some(hit)) {
          return execFnStmt4(item.body, ctx, fnName);
        }
      }
      if (dflt) return execFnStmt4(dflt, ctx, fnName);
      return 'normal';
    }
    case 'ba':
      execFnAssign4(s.lv, s.expr, ctx);
      return 'normal';
    case 'for': {
      execFnAssign4(s.init.lv, s.init.expr, ctx);
      let guard = 0;
      while (isTrue(s.cond, ctx)) {
        const flow = execFnStmt4(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
        if (s.stepPre) {
          for (const sp of s.stepPre) execFnStmt4(sp, ctx, fnName);
        }
        execFnAssign4(s.step.lv, s.step.expr, ctx);
        if (++guard > 1_000_000) throw new Error('for loop exceeded 1M iterations');
      }
      return 'normal';
    }
    case 'while': {
      let guard = 0;
      while (isTrue(s.cond, ctx)) {
        const flow = execFnStmt4(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
        if (++guard > 1_000_000) throw new Error('while loop exceeded 1M iterations');
      }
      return 'normal';
    }
    case 'dowhile': {
      let guard = 0;
      do {
        const flow = execFnStmt4(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
        if (++guard > 1_000_000) throw new Error('do-while loop exceeded 1M iterations');
      } while (isTrue(s.cond, ctx));
      return 'normal';
    }
    case 'repeat': {
      const n = evalRepeatCount(s.count, ctx);
      if (n > 1_000_000) throw new Error('repeat loop exceeded 1M iterations');
      for (let i = 0; i < n; i++) {
        const flow = execFnStmt4(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
      }
      return 'normal';
    }
    case 'forever': {
      let guard = 0;
      for (;;) {
        const flow = execFnStmt4(s.body, ctx, fnName);
        if (flow === 'break') break;
        if (flow === 'return') return 'return';
        if (++guard > 1_000_000) throw new Error('forever loop exceeded 1M iterations');
      }
      return 'normal';
    }
    case 'break':
      return 'break';
    case 'continue':
      return 'continue';
    case 'return':
      if (s.expr !== null) {
        execFnAssign4({ name: fnName, sel: null }, s.expr, ctx);
      }
      return 'return';
    case 'taskcall': {
      if (s.isFnCall) {
        const fd = ctx.design.functions.get(s.name);
        const args = s.args.map((a, i) => {
          const inp = fd?.inputs[i];
          const r = evalBig(
            a,
            ctx,
            Math.max(inp?.width ?? 32, selfWidth(a, ctx)),
            selfSigned(a, ctx),
          );
          return inp?.twoState ? { v: r.v & ~r.x, x: 0n } : r;
        });
        ctx.K.fn4?.[s.name]?.(...args);
        return 'normal';
      }
      throw new Error('task call inside function');
    }
    case 'nba':
      throw new Error('non-blocking assignment inside function');
    case 'delay':
      throw new Error('delay inside function');
    case 'event':
      throw new Error('event control inside function');
    case 'wait':
      throw new Error('wait statement inside function');
    case 'syscall':
      fnSyscall(s.name, s.args as (RtExpr | Str)[], ctx);
      return 'normal';
    default:
      throw new Error('unsupported statement in function: ' + (s as { type?: string }).type);
  }
}

/** 4-state function evaluator supporting unknown arguments and module-variable x writes (F273). */
export function make4StateFn(fn: RtFunction, ctx: EvalCtx): (...args: VXB[]) => VXB {
  const staticLocals = (fn.locals ?? []).filter((l) => l.static);
  const retIsStatic = !fn.automatic && !fn.isVoid;
  let SL4: Record<string, VXB> | null = null;
  const initStatic4 = (): Record<string, VXB> => {
    const sl: Record<string, VXB> = Object.create(null);
    const ictx: EvalCtx = {
      ...ctx,
      L: Object.create(null),
      LW: Object.create(null),
      LS: Object.create(null),
      LBIG: Object.create(null),
      LVX: Object.create(null),
      L2S: Object.create(null),
    };
    for (const inp of fn.inputs) {
      ictx.LW![inp.name] = inp.width;
      ictx.LS![inp.name] = !!inp.signed;
      ictx.L2S![inp.name] = !!inp.twoState;
      setLocal4(ictx, inp.name, initVXB(inp.width, inp.twoState));
    }
    for (const loc of fn.locals ?? []) {
      ictx.LW![loc.name] = loc.width;
      ictx.LS![loc.name] = !!loc.signed;
      ictx.L2S![loc.name] = !!loc.twoState;
      setLocal4(ictx, loc.name, initVXB(loc.width, loc.twoState));
    }
    if (!fn.isVoid) {
      ictx.LW![fn.name] = fn.width;
      ictx.LS![fn.name] = !!fn.signed;
      ictx.L2S![fn.name] = !!fn.twoState;
      setLocal4(ictx, fn.name, initVXB(fn.width, fn.twoState));
    }
    for (const loc of staticLocals) {
      if (loc.init) execFnAssign4({ name: loc.name, sel: null }, loc.init, ictx);
      sl[loc.name] = ictx.LVX![loc.name];
    }
    if (retIsStatic) {
      sl[fn.name] = ictx.LVX![fn.name];
    }
    SL4 = sl;
    return sl;
  };
  return (...args) => {
    const sl = SL4 ?? (staticLocals.length > 0 || retIsStatic ? initStatic4() : null);
    const fctx: EvalCtx = {
      ...ctx,
      L: Object.create(null),
      LW: Object.create(null),
      LS: Object.create(null),
      LBIG: Object.create(null),
      LVX: Object.create(null),
      L2S: Object.create(null),
    };
    fn.inputs.forEach((inp, i) => {
      fctx.LW![inp.name] = inp.width;
      fctx.LS![inp.name] = !!inp.signed;
      fctx.L2S![inp.name] = !!inp.twoState;
      setLocal4(fctx, inp.name, args[i] ?? { v: 0n, x: 0n });
    });
    for (const loc of fn.locals ?? []) {
      fctx.LW![loc.name] = loc.width;
      fctx.LS![loc.name] = !!loc.signed;
      fctx.L2S![loc.name] = !!loc.twoState;
      setLocal4(fctx, loc.name, sl && loc.static ? sl[loc.name] : initVXB(loc.width, loc.twoState));
    }
    if (!fn.isVoid) {
      fctx.LW![fn.name] = fn.width;
      fctx.LS![fn.name] = !!fn.signed;
      fctx.L2S![fn.name] = !!fn.twoState;
      setLocal4(fctx, fn.name, sl && retIsStatic ? sl[fn.name] : initVXB(fn.width, fn.twoState));
    }
    try {
      execFnStmt4(fn.body, fctx, fn.name);
    } finally {
      if (sl) {
        for (const loc of staticLocals) {
          sl[loc.name] = fctx.LVX![loc.name];
        }
        if (retIsStatic) {
          sl[fn.name] = fctx.LVX![fn.name];
        }
      }
    }
    return fn.isVoid ? { v: 0n, x: 0n } : fctx.LVX![fn.name];
  };
}

function definitelyAssignsVar(s: RtStmt | null, target: string, fnName: string): boolean {
  if (!s) return false;
  switch (s.type) {
    case 'ba':
      return !s.lv.parts && !(s.lv as RtLValue).mem && !s.lv.sel && s.lv.name === target;
    case 'return':
      return s.expr !== null && target === fnName;
    case 'block': {
      for (const st of s.stmts) {
        if (definitelyAssignsVar(st, target, fnName)) return true;
        if (st.type === 'return' || st.type === 'break' || st.type === 'continue') break;
      }
      return false;
    }
    case 'if':
      return (
        s.else !== null &&
        definitelyAssignsVar(s.then, target, fnName) &&
        definitelyAssignsVar(s.else, target, fnName)
      );
    case 'case':
      return (
        s.items.some((it) => it.exprs === null) &&
        s.items.every((it) => definitelyAssignsVar(it.body, target, fnName))
      );
    default:
      return false;
  }
}

/** Determine which functions require 4-state execution even when called with 2-state arguments. */
export function computeFnNeeds4(design: Design): Record<string, boolean> {
  const needs: Record<string, boolean> = Object.create(null);
  const callees = new Map<string, Set<string>>();

  for (const [flat, fn] of design.functions) {
    const fnLocals = new Set<string>([
      ...(fn.isVoid ? [] : [fn.name]),
      ...fn.inputs.map((i) => i.name),
      ...(fn.locals?.map((l) => l.name) ?? []),
    ]);
    const calls = new Set<string>();
    callees.set(flat, calls);
    let direct = !!fn.isVoid;
    if (!direct && !fn.isVoid && !fn.twoState && !definitelyAssignsVar(fn.body, fn.name, fn.name)) {
      direct = true;
    }
    if (!direct && (fn.locals ?? []).some((l) => !l.twoState)) {
      direct = true;
    }

    const scanLv = (lv: RtLValue): void => {
      if (lv.parts) {
        for (const p of lv.parts) scanLv(p);
        return;
      }
      if (!fnLocals.has(lv.name)) direct = true;
      if (lv.sel) {
        const sel = lv.sel as FnSel;
        if (sel.idx) scanExpr(sel.idx);
        if (sel.msb) scanExpr(sel.msb);
        if (sel.lsb) scanExpr(sel.lsb);
        if (sel.base) scanExpr(sel.base);
      }
    };
    const scanExpr = (e: RtExpr | null | undefined): void => {
      if (!e || typeof e !== 'object') return;
      switch (e.type) {
        case 'num':
          if (e.fill === 'x' || e.fill === 'z' || e.xmask || e.zmask || e.wideX || e.wideZ) {
            direct = true;
          }
          return;
        case 'id':
          if (!fnLocals.has(e.name)) direct = true;
          return;
        case 'sel': {
          if (!fnLocals.has(e.name)) direct = true;
          const sel = e.sel as FnSel;
          if (sel.idx) scanExpr(sel.idx);
          if (sel.msb) scanExpr(sel.msb);
          if (sel.lsb) scanExpr(sel.lsb);
          if (sel.base) scanExpr(sel.base);
          return;
        }
        case 'memread':
          direct = true;
          scanExpr(e.idx);
          return;
        case 'cast':
          scanExpr(e.expr);
          return;
        case 'un':
          scanExpr(e.e);
          return;
        case 'bin':
          if (e.op === '===' || e.op === '!==' || e.op === '==?' || e.op === '!=?') direct = true;
          scanExpr(e.l);
          scanExpr(e.r);
          return;
        case 'cond':
          scanExpr(e.c);
          scanExpr(e.t);
          scanExpr(e.f);
          return;
        case 'concat':
        case 'repl':
          e.parts.forEach(scanExpr);
          return;
        case 'call':
          calls.add(e.name);
          e.args.forEach(scanExpr);
          return;
        case 'sys':
          if (e.name === 'clog2') direct = true;
          e.args?.forEach(scanExpr);
          return;
      }
    };
    const scanStmt = (s: RtStmt | null): void => {
      if (!s) return;
      switch (s.type) {
        case 'block':
          s.stmts.forEach(scanStmt);
          return;
        case 'if':
          scanExpr(s.cond);
          scanStmt(s.then);
          scanStmt(s.else);
          return;
        case 'case':
          if (s.kind !== 'case') direct = true;
          scanExpr(s.subject);
          s.items.forEach((it) => {
            it.exprs?.forEach(scanExpr);
            scanStmt(it.body);
          });
          return;
        case 'ba':
        case 'nba':
          scanLv(s.lv as RtLValue);
          scanExpr(s.expr);
          return;
        case 'for':
          scanLv(s.init.lv as RtLValue);
          scanExpr(s.init.expr);
          scanExpr(s.cond);
          s.stepPre?.forEach(scanStmt);
          scanLv(s.step.lv as RtLValue);
          scanExpr(s.step.expr);
          scanStmt(s.body);
          return;
        case 'while':
        case 'dowhile':
          scanExpr(s.cond);
          scanStmt(s.body);
          return;
        case 'repeat':
          scanExpr(s.count);
          scanStmt(s.body);
          return;
        case 'forever':
          scanStmt(s.body);
          return;
        case 'return':
          if (s.expr) scanExpr(s.expr);
          return;
        case 'taskcall':
          s.args.forEach(scanExpr);
          if (s.isFnCall) calls.add(s.name);
          return;
      }
    };

    for (const l of fn.locals ?? []) {
      if (l.init) scanExpr(l.init);
    }
    scanStmt(fn.body);
    needs[flat] = direct;
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [flat, calls] of callees) {
      if (needs[flat]) continue;
      for (const c of calls) {
        if (needs[c]) {
          needs[flat] = true;
          changed = true;
          break;
        }
      }
    }
  }
  return needs;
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
 * Four-state dual-plane evaluation — the datapath evaluator (D13).
 */
export function eval4(e: RtExpr, ctx: EvalCtx, W?: number, S?: boolean): VX {
  if (W === undefined) {
    W = selfWidth(e, ctx);
    S = selfSigned(e, ctx);
  }
  if (W > 32 || hasWide(e, ctx)) return narrow(evalBig(e, ctx, W, S), W);
  const sx = S === true;
  const m = maskOf(W);
  switch (e.type) {
    case 'str':
      return eval4(strToNum(e.value), ctx, W, S);
    case 'cast': {
      const c = resolvedCastInfo(e, ctx);
      const aw = Math.max(c.tw, selfWidth(e.expr, ctx));
      const as_ = selfSigned(e.expr, ctx);
      if (aw > 32) {
        const rb = evalBig(e.expr, ctx, aw, as_);
        const tm = maskB(c.tw);
        const xb = c.twoState ? 0n : rb.x & tm;
        const vb = rb.v & tm & ~xb;
        return ext4({ v: low32(vb), x: low32(xb) }, c.tw, W, c.outS && sx);
      }
      const r = eval4(e.expr, ctx, aw, as_);
      const tm = maskOf(c.tw);
      const x = c.twoState ? 0 : (r.x & tm) >>> 0;
      const v = (r.v & tm & ~x) >>> 0;
      return ext4({ v, x }, c.tw, W, c.outS && sx);
    }
    case 'num': {
      const mw = maskOf(e.width);
      const f = e.fill;
      if (f) return f === '1' ? { v: m, x: 0 } : f === '0' ? { v: 0, x: 0 } : { v: 0, x: m };
      const x = (((e.xmask ?? 0) | (e.zmask ?? 0)) & mw) >>> 0;
      return ext4({ v: (e.value & mw & ~x) >>> 0, x }, e.width, W, numSignExtends(e, sx));
    }
    case 'id': {
      if (ctx.LVX && e.name in ctx.LVX) {
        const r = ctx.LVX[e.name];
        return ext4({ v: low32(r.v), x: low32(r.x) }, ctx.LW?.[e.name] ?? 32, W, sx);
      }
      if (ctx.L && e.name in ctx.L)
        return ext4({ v: ctx.L[e.name], x: 0 }, ctx.LW?.[e.name] ?? 32, W, sx);
      const s = ctx.S[e.name];
      if (!s) throw new Error('unknown identifier: ' + e.name);
      return ext4({ v: s.value, x: ((s.xmask | s.zmask) & maskOf(s.width)) >>> 0 }, s.width, W, sx);
    }
    case 'sel': {
      const isLocal = !!((ctx.LVX && e.name in ctx.LVX) || (ctx.L && e.name in ctx.L));
      const sig = !isLocal ? ctx.S[e.name] : undefined;
      const wide = sig?.wide ?? null;
      const base4 = wide ? { v: 0, x: 0 } : eval4({ type: 'id', name: e.name }, ctx);
      const slice = (lo: VX, w: number): VX => {
        if (lo.x) return { v: 0, x: maskOf(w) };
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
      const raw = ((mm.data[position(e.idx, idx.v, ctx) - mm.base] ?? 0) & maskOf(mm.width)) >>> 0;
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
          if ((~a.v & ~a.x & w) >>> 0) return { v: 0, x: 0 };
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
        case '==?':
        case '!=?': {
          const [cw, cs] = cmpCtx(e, ctx);
          const l = eval4(e.l, ctx, cw, cs),
            r = eval4(e.r, ctx, cw, cs);
          const care = (~r.x & maskOf(cw)) >>> 0;
          const neq = ((l.v ^ r.v) & ~l.x & care) >>> 0;
          const eq = e.op === '==?';
          if (neq) return { v: eq ? 0 : 1, x: 0 };
          if ((l.x & care) >>> 0) return { v: 0, x: 1 };
          return { v: eq ? 1 : 0, x: 0 };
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
          const n = Math.min(31, r.v);
          return {
            v: ((signExtend(l.v, W) >> n) & m) >>> 0,
            x: ((signExtend(l.x, W) >> n) & m) >>> 0,
          };
        }
        case '**': {
          const l = eval4(e.l, ctx, W, S);
          const rw = selfWidth(e.r, ctx);
          const rs = selfSigned(e.r, ctx);
          const r = eval4(e.r, ctx, rw, rs);
          return narrow(
            evalPow4(
              { v: BigInt(l.v >>> 0), x: BigInt(l.x >>> 0) },
              { v: BigInt(r.v >>> 0), x: BigInt(r.x >>> 0) },
              W,
              sx,
              rs,
              rw,
            ),
            W,
          );
        }
      }
      const l = eval4(e.l, ctx, W, S),
        r = eval4(e.r, ctx, W, S);
      switch (e.op) {
        case '&': {
          const def0 = ((~l.v & ~l.x) | (~r.v & ~r.x)) >>> 0;
          const x = ((l.x | r.x) & ~def0) >>> 0;
          return { v: (l.v & r.v) >>> 0, x };
        }
        case '|': {
          const def1 = (l.v | r.v) >>> 0;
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
      const fd = ctx.design.functions.get(e.name);
      const fw = fd?.width ?? 32;
      const args = e.args.map((a, i) => {
        const inp = fd?.inputs[i];
        const iw = inp?.width ?? 32;
        const r = eval4(a, ctx, Math.max(iw, selfWidth(a, ctx)), selfSigned(a, ctx));
        return inp?.twoState ? { v: (r.v & ~r.x) >>> 0, x: 0 } : r;
      });
      if (ctx.K.fnNeeds4?.[e.name] || args.some((a) => a.x !== 0)) {
        const f4 = ctx.K.fn4?.[e.name];
        if (!f4) return ALLX;
        const r = f4(...args.map((a) => ({ v: BigInt(a.v >>> 0), x: BigInt(a.x >>> 0) })));
        return ext4({ v: low32(r.v), x: low32(r.x) }, fw, W, sx);
      }
      const f = ctx.K.fn[e.name];
      if (!f) throw new Error('unknown function: ' + e.name);
      return ext4({ v: f(...args.map((a) => a.v)), x: 0 }, fw, W, sx);
    }
    case 'sys':
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const c = exprSysCastSize(e.name, e.args[0], ctx);
        const r = eval4(e.args[0], ctx, c.castW, c.innerS);
        return ext4(r, c.castW, W, c.outS && sx);
      }
      if (e.name === 'clog2' && e.args?.length === 1) {
        const r = evalBig(e.args[0], ctx);
        if (r.x !== 0n) return { v: 0, x: m };
        return ext4({ v: clog2BigInt(r.v) >>> 0, x: 0 }, 32, W, sx);
      }
      if (e.name === 'sformatf' && ctx.K.sformatf) {
        const r = ctx.K.sformatf((e.args ?? []) as never);
        return ext4({ v: low32(r.v), x: 0 }, Math.min(r.w, 32), W, false);
      }
      if (e.name === 'random' && ctx.K.random) {
        const arg = e.args?.[0];
        let val: number;
        if (!arg) {
          val = ctx.K.random();
        } else if (arg.type === 'id' && ctx.L && arg.name in ctx.L) {
          val = ctx.K.random(undefined, ctx.L[arg.name]);
          ctx.L[arg.name] = val >>> 0;
          if (ctx.LBIG && arg.name in ctx.LBIG) ctx.LBIG[arg.name] = BigInt(val >>> 0);
          if (ctx.LVX && arg.name in ctx.LVX) ctx.LVX[arg.name] = { v: BigInt(val >>> 0), x: 0n };
        } else if (arg.type === 'id' && ctx.S[arg.name]) {
          val = ctx.K.random(arg.name);
        } else {
          val = ctx.K.random(undefined, eval4(arg, ctx, 32, true).v);
        }
        return ext4({ v: val >>> 0, x: 0 }, 32, W, sx);
      }
      return { v: evalExpr(e, ctx), x: 0 };
  }
  throw new Error('cannot evaluate: ' + (e as { type?: string })?.type);
}

/**
 * Dual (value, zmask) evaluation for continuous assigns (tristate drivers).
 */
export function evalZ(e: RtExpr, ctx: EvalCtx, W?: number, S?: boolean): { v: number; z: number } {
  if (W === undefined) {
    W = selfWidth(e, ctx);
    S = selfSigned(e, ctx);
  }
  const sx = S === true;
  const extz = (
    r: { v: number; z: number },
    fromW: number,
    signExt = sx,
  ): { v: number; z: number } => {
    if (!signExt || fromW >= W! || fromW >= 32) return r;
    const add = (maskOf(W!) & ~maskOf(fromW)) >>> 0;
    const sb = (1 << (fromW - 1)) >>> 0;
    if (r.z & sb) return { v: r.v, z: (r.z | add) >>> 0 };
    if (r.v & sb) return { v: (r.v | add) >>> 0, z: r.z };
    return r;
  };
  switch (e.type) {
    case 'num': {
      const f = e.fill;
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
        numSignExtends(e, sx),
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
    case 'cond':
      return evalZ(isTrue(e.c, ctx) ? e.t : e.f, ctx, W, S);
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
