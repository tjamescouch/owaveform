/*
 * Single constant value representation and elaboration-time evaluator (D24,
 * Phase 1).
 *
 * Every constant carries `{ bits, width, signed, sized }` on BigInt throughout.
 * Sizing follows the five-level monotonic mode rule observed in Icarus Verilog
 * default mode (`-g2005-sv`):
 *
 *   SIZED (0) < UNSIZED (1) < EXPAND (2) < LOSSLESS (3) < UPSIZE (4)
 *
 * No operator returns null or silently falls back to 32-bit JS numbers:
 * expression types are switched exhaustively (`never`), and unsupported nodes
 * or operators throw by name.
 */
import type { Expr, Num, Select } from '@owaveform/grammar';
import {
  evalArithBit2,
  evalCmp2,
  evalLogical2,
  evalPow2,
  evalShift2,
  evalUnary2,
  isArithBitBinOp,
  isCmpBinOp,
  isLogicalBinOp,
  isPowerBinOp,
  isReductionUnaryOp,
  isShiftBinOp,
  isUnaryOp,
} from './ops.js';

export const SIZED = 0;
export const UNSIZED = 1;
export const EXPAND = 2;
export const LOSSLESS = 3;
export const UPSIZE = 4;

export type ConstMode =
  typeof SIZED | typeof UNSIZED | typeof EXPAND | typeof LOSSLESS | typeof UPSIZE;

export interface Constant {
  /** Unsigned two's-complement bit pattern masked to `width` bits (`0 <= bits < 2^width`). */
  bits: bigint;
  width: number;
  signed: boolean;
  sized: boolean;
}

export interface ParamEntry {
  c: Constant;
  /** Lowest index of a ranged parameter; `null` when declared with an ascending range (`[0:7]`). */
  lsb: number | null;
}

export type ConstEnv = ReadonlyMap<string, Constant | ParamEntry>;

const MAX_CONST_WIDTH = 65_536;

export function maskConst(w: number): bigint {
  return w <= 0 ? 0n : (1n << BigInt(w)) - 1n;
}

export function constSignedValue(c: Pick<Constant, 'bits' | 'width' | 'signed'>): bigint {
  if (!c.signed || c.width <= 0) return c.bits & maskConst(c.width);
  return BigInt.asIntN(c.width, c.bits);
}

export function constDecimalString(c: Pick<Constant, 'bits' | 'width' | 'signed'>): string {
  return (c.signed ? constSignedValue(c) : c.bits & maskConst(c.width)).toString(10);
}

export function constBitString(c: Pick<Constant, 'bits' | 'width'>): string {
  if (c.width <= 0) return '';
  return (c.bits & maskConst(c.width)).toString(2).padStart(c.width, '0');
}

function extendConst(bits: bigint, fromW: number, toW: number, signExt: boolean): bigint {
  const masked = bits & maskConst(fromW);
  if (toW <= fromW) return masked & maskConst(toW);
  if (!signExt || fromW <= 0) return masked;
  return BigInt.asUintN(toW, BigInt.asIntN(fromW, masked));
}

/** Fewest bits needed to represent signed integer `v` in two's complement (at least 1). */
export function minSignedBits(v: bigint): number {
  if (v === 0n || v === -1n) return 1;
  return (v > 0n ? v : ~v).toString(2).length + 1;
}

/** Fewest bits needed to hold non-negative integer `v` together with a zero sign bit. */
function minZeroSignBits(v: bigint): number {
  return v === 0n ? 1 : v.toString(2).length + 1;
}

function wordsToBigInt(words: readonly number[]): bigint {
  let out = 0n;
  for (let i = words.length - 1; i >= 0; i--) {
    out = (out << 32n) | BigInt(words[i] >>> 0);
  }
  return out;
}

export function bigIntToWords(bits: bigint, width: number): number[] {
  const n = Math.ceil(width / 32);
  const out: number[] = [];
  let cur = bits & maskConst(width);
  for (let i = 0; i < n; i++) {
    out.push(Number(cur & 0xffffffffn) >>> 0);
    cur >>= 32n;
  }
  return out;
}

/** Extract the raw value bits of a `Num` AST node (x/z digit value positions are already 0). */
export function numValueBits(n: Num): bigint {
  if (n.wideWords) return wordsToBigInt(n.wideWords);
  return BigInt(n.value >>> 0);
}

/** Extract the combined x|z unknown mask of a `Num` AST node (for `===`/`!==`). */
function numUnknownBits(n: Num, contextW: number): bigint {
  if (n.fill === 'x' || n.fill === 'z') return maskConst(contextW);
  if (n.fill === '0' || n.fill === '1') return 0n;
  const x = n.wideX ? wordsToBigInt(n.wideX) : BigInt((n.xmask ?? 0) >>> 0);
  const z = n.wideZ ? wordsToBigInt(n.wideZ) : BigInt((n.zmask ?? 0) >>> 0);
  return (x | z) & maskConst(Math.min(contextW, n.uwidth ?? n.width));
}

function lookupParam(name: string, env: ConstEnv): ParamEntry {
  const raw = env.get(name);
  if (!raw) throw new Error(`unknown constant identifier: ${name}`);
  if ('c' in raw) return raw;
  return { c: raw, lsb: 0 };
}

/** Convert a `Constant` back into a standalone `Num` AST literal preserving width, sign, and sizedness. */
export function constToNum(c: Constant): Num {
  const bits = c.bits & maskConst(c.width);
  return {
    type: 'num',
    width: c.width,
    value: Number(bits & 0xffffffffn) >>> 0,
    fromConst: true,
    ...(c.signed ? { signed: true } : {}),
    ...(!c.sized ? { unsized: true } : {}),
    ...(!c.sized && c.width > 32 ? { uwidth: c.width } : {}),
    ...(c.width > 32 ? { wideWords: bigIntToWords(bits, c.width) } : {}),
  };
}

const REDUCTION_OR_NOT = new Set(['!', '&', '|', '^', '~&', '~|', '~^', '^~']);
const CMP_OPS = new Set(['==', '!=', '===', '!==', '<', '>', '<=', '>=']);

export interface ConstSize {
  width: number;
  signed: boolean;
  mode: ConstMode;
}

function checkWidth(w: number, desc: string): number {
  if (!Number.isFinite(w) || w < 1 || w > MAX_CONST_WIDTH) {
    throw new Error(`constant width out of range (${w}) in ${desc}`);
  }
  return w;
}

/** Trim an indefinite-width (`LOSSLESS`) result to its minimal signed/zero-sign width, padded to >= 32. */
function trimLosslessValue(
  bits: bigint,
  width: number,
  exprSigned: boolean,
  outSigned: boolean,
): { bits: bigint; width: number } {
  let fit: number;
  let trimmed: bigint;
  if (exprSigned) {
    const val = BigInt.asIntN(width, bits);
    fit = Math.min(width, minSignedBits(val));
    trimmed = BigInt.asUintN(fit, val);
  } else {
    fit = Math.min(width, minZeroSignBits(bits));
    trimmed = bits & maskConst(fit);
  }
  const outW = Math.max(fit, 32);
  return {
    bits: extendConst(trimmed, fit, outW, outSigned),
    width: outW,
  };
}

/** Whether `e`'s primary value path carries an unsized `LOSSLESS` leaf (even through shifts). */
function carriesLosslessValue(e: Expr, env: ConstEnv): boolean {
  switch (e.type) {
    case 'num': {
      if (e.fill) return false;
      if (e.fromConst) return !!e.unsized;
      if (!e.unsized) return false;
      const v = numValueBits(e);
      if (!e.based || e.based === 10) return minZeroSignBits(v) >= 32;
      return (e.basedWidth ?? e.uwidth ?? 32) >= 32;
    }
    case 'id':
      return !lookupParam(e.name, env).c.sized;
    case 'sel':
    case 'concat':
    case 'repl':
      return false;
    case 'un':
      return carriesLosslessValue(e.e, env);
    case 'bin':
      if (e.op === '&&' || e.op === '||' || CMP_OPS.has(e.op)) return false;
      if (e.op === '<<' || e.op === '<<<' || e.op === '>>' || e.op === '>>>' || e.op === '**') {
        return carriesLosslessValue(e.l, env);
      }
      return carriesLosslessValue(e.l, env) || carriesLosslessValue(e.r, env);
    case 'cond':
      return carriesLosslessValue(e.t, env) || carriesLosslessValue(e.f, env);
    case 'sys':
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        return carriesLosslessValue(e.args[0], env);
      }
      return false;
    case 'call':
      return false;
    default: {
      const _exhaustive: never = e;
      return _exhaustive;
    }
  }
}

function evalSysCast(
  name: 'signed' | 'unsigned',
  arg: Expr,
  env: ConstEnv,
): { bits: bigint; width: number; signed: boolean; lossless: boolean } {
  const hasLossless = carriesLosslessValue(arg, env);
  const inner = evalConstant(arg, env, hasLossless ? EXPAND : SIZED);
  const outSigned = name === 'signed';
  const lossless = inner.mode >= LOSSLESS || hasLossless;
  if (lossless && inner.width < 32) {
    return {
      bits: extendConst(inner.bits, inner.width, 32, inner.signed),
      width: 32,
      signed: outSigned,
      lossless: true,
    };
  }
  return { bits: inner.bits, width: inner.width, signed: outSigned, lossless };
}

function selectBounds(
  name: string,
  sel: Select,
  lsb0: number | null,
  env: ConstEnv,
): { lo: bigint; width: number } {
  if (lsb0 === null) throw new Error(`select on a parameter with an ascending range: ${name}`);
  const off = BigInt(lsb0);
  const idxVal = (x: Expr): bigint => {
    const c = evalConstant(x, env);
    // An index of 32+ bits or declared signed is interpreted as a signed position (F154)
    return c.signed || c.width >= 32 ? BigInt.asIntN(c.width, c.bits) : c.bits;
  };
  switch (sel.type) {
    case 'bit':
      return { lo: idxVal(sel.idx) - off, width: 1 };
    case 'part': {
      const msb = idxVal(sel.msb) - off;
      const lsb = idxVal(sel.lsb) - off;
      if (msb < lsb) throw new Error('part-select bounds are reversed');
      const w = Number(msb - lsb + 1n);
      return { lo: lsb, width: checkWidth(w, `part-select on ${name}`) };
    }
    case 'plus':
    case 'minus': {
      const wRaw = Number(idxVal(sel.width));
      if (!Number.isInteger(wRaw) || wRaw < 1) {
        throw new Error(`invalid part-select width: ${wRaw}`);
      }
      const base = idxVal(sel.base);
      const lo = sel.type === 'plus' ? base - off : base - (off + BigInt(wRaw - 1));
      return { lo, width: checkWidth(wRaw, `indexed part-select on ${name}`) };
    }
    default: {
      const _exhaustive: never = sel;
      throw new Error(`unknown select kind: ${(_exhaustive as { type?: string })?.type}`);
    }
  }
}

export function sizeConst(e: Expr, mode: ConstMode = SIZED, env: ConstEnv = new Map()): ConstSize {
  switch (e.type) {
    case 'num': {
      if (e.fill) return { width: 1, signed: false, mode };
      const signed = !!e.signed;
      if (e.fromConst) {
        const nextMode = e.unsized ? (Math.max(mode, LOSSLESS) as ConstMode) : mode;
        return { width: checkWidth(e.width, 'substituted constant'), signed, mode: nextMode };
      }
      if (!e.unsized) {
        return { width: checkWidth(e.width, 'sized literal'), signed, mode };
      }
      const v = numValueBits(e);
      if (!e.based || e.based === 10) {
        // Plain decimal (`signed = true`) or unsized `'d`/`'sd` literal:
        // LOSSLESS threshold is whether the value with a zero sign bit fits in < 32 bits (< 2^30).
        const mwSign = minZeroSignBits(v);
        const mw = signed ? mwSign : v === 0n ? 1 : v.toString(2).length;
        if (mode < LOSSLESS) {
          if (mwSign < 32) {
            return { width: 32, signed, mode: Math.max(mode, UNSIZED) as ConstMode };
          }
          return { width: Math.max(32, mw), signed, mode: LOSSLESS };
        }
        return { width: mw, signed, mode };
      }
      // Unsized based binary / octal / hex literal (`'h...`, `'sh...`, `'b...`, `'o...`):
      // Each digit carries fixed 1/3/4-bit width (`rawBasedW`); >= 32 bits enters LOSSLESS.
      const rawBasedW = e.basedWidth ?? e.uwidth ?? 32;
      if (mode < LOSSLESS) {
        if (rawBasedW < 32) {
          return { width: 32, signed, mode: Math.max(mode, UNSIZED) as ConstMode };
        }
        return { width: rawBasedW, signed, mode: LOSSLESS };
      }
      // Small signed based literals like `'shff` mean +255 in >=32 bits, so preserve the zero sign bit
      const losslessW =
        signed && rawBasedW < 32 ? Math.max(rawBasedW, minZeroSignBits(v)) : Math.max(1, rawBasedW);
      return { width: losslessW, signed, mode };
    }
    case 'id': {
      const { c } = lookupParam(e.name, env);
      const nextMode = !c.sized ? (Math.max(mode, LOSSLESS) as ConstMode) : mode;
      return { width: c.width, signed: c.signed, mode: nextMode };
    }
    case 'sel': {
      if ((e as { sels?: unknown }).sels) {
        throw new Error(`too many selects on ${e.name}`);
      }
      const entry = lookupParam(e.name, env);
      const { width } = selectBounds(e.name, e.sel, entry.lsb, env);
      return { width, signed: false, mode };
    }
    case 'un': {
      if (REDUCTION_OR_NOT.has(e.op)) {
        const sub = sizeConst(e.e, mode >= LOSSLESS ? mode : SIZED, env);
        const nextMode = Math.max(mode, sub.mode) as ConstMode;
        return { width: 1, signed: false, mode: nextMode };
      }
      if (e.op === '~' || e.op === '-') {
        return sizeConst(e.e, mode, env);
      }
      throw new Error(`unknown unary operator: ${(e as { op: string }).op}`);
    }
    case 'bin': {
      if (e.op === '&&' || e.op === '||') {
        sizeConst(e.l, SIZED, env);
        sizeConst(e.r, SIZED, env);
        return { width: 1, signed: false, mode };
      }
      if (CMP_OPS.has(e.op)) {
        sizeComparison(e.l, e.r, env);
        return { width: 1, signed: false, mode };
      }
      if (e.op === '<<' || e.op === '<<<') {
        const subMode =
          (mode >= EXPAND || mode === SIZED) &&
          e.l.type === 'bin' &&
          ['<<', '<<<', '>>', '>>>'].includes(e.l.op) &&
          carriesLosslessValue(e.l, env)
            ? EXPAND
            : SIZED;
        const ls = sizeConst(e.l, subMode, env);
        const rc = evalConstant(e.r, env);
        const expandShift =
          (mode >= EXPAND && ls.mode >= UNSIZED) || (mode === SIZED && ls.mode >= LOSSLESS);
        const nextMode: ConstMode =
          ls.mode === UPSIZE && ls.width < 32
            ? UPSIZE
            : mode === SIZED && ls.mode >= LOSSLESS
              ? EXPAND
              : ls.mode >= UNSIZED
                ? (Math.max(mode, UNSIZED) as ConstMode)
                : mode;
        let w = ls.width;
        if (expandShift) {
          // IEEE 1364 §5.1.12: shift counts are unsigned self-determined values
          const count = rc.bits;
          if (count > BigInt(MAX_CONST_WIDTH)) {
            throw new Error(`constant left-shift count too large: ${count}`);
          }
          w = checkWidth(w + Number(count), 'left shift');
        }
        return { width: w, signed: ls.signed, mode: nextMode };
      }
      if (e.op === '>>' || e.op === '>>>') {
        const subMode =
          e.l.type === 'bin' &&
          ['<<', '<<<', '>>', '>>>'].includes(e.l.op) &&
          carriesLosslessValue(e.l, env)
            ? EXPAND
            : SIZED;
        const ls = sizeConst(e.l, subMode, env);
        sizeConst(e.r, SIZED, env);
        let nextMode: ConstMode =
          ls.mode === UPSIZE && ls.width < 32
            ? UPSIZE
            : mode === SIZED && ls.mode >= LOSSLESS
              ? EXPAND
              : ls.mode >= UNSIZED
                ? (Math.max(mode, UNSIZED) as ConstMode)
                : mode;
        if (nextMode === LOSSLESS && ls.signed) nextMode = UPSIZE;
        return { width: ls.width, signed: ls.signed, mode: nextMode };
      }
      if (e.op === '**') {
        const ls = sizeConst(e.l, mode, env);
        sizeConst(e.r, SIZED, env);
        return { width: ls.width, signed: ls.signed, mode: ls.mode };
      }
      if (
        e.op === '+' ||
        e.op === '-' ||
        e.op === '*' ||
        e.op === '/' ||
        e.op === '%' ||
        e.op === '&' ||
        e.op === '|' ||
        e.op === '^' ||
        e.op === '^~' ||
        e.op === '~^'
      ) {
        // Size right operand first, then left; if left raises mode to LOSSLESS, resize right
        const r1 = sizeConst(e.r, mode, env);
        const beforeL = r1.mode;
        const l = sizeConst(e.l, r1.mode, env);
        let r = r1;
        let m = l.mode;
        if (beforeL < LOSSLESS && m >= LOSSLESS) {
          r = sizeConst(e.r, m, env);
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
        return { width: checkWidth(w, `binary ${e.op}`), signed, mode: m };
      }
      throw new Error(`unknown binary operator: ${e.op}`);
    }
    case 'cond': {
      sizeConst(e.c, SIZED, env);
      // Size true branch first, then false; if false raises mode to LOSSLESS, resize true
      const t1 = sizeConst(e.t, mode, env);
      const beforeF = t1.mode;
      const f = sizeConst(e.f, t1.mode, env);
      let t = t1;
      let m = f.mode;
      if (beforeF < LOSSLESS && m >= LOSSLESS) {
        t = sizeConst(e.t, m, env);
        m = Math.max(m, t.mode) as ConstMode;
      }
      if (t.signed !== f.signed && m === LOSSLESS) m = UPSIZE;
      const w = Math.max(t.width, f.width);
      return { width: checkWidth(w, 'conditional ?:'), signed: t.signed && f.signed, mode: m };
    }
    case 'concat': {
      let w = 0;
      for (const p of e.parts) w += sizeConst(p, SIZED, env).width;
      return { width: checkWidth(w, 'concatenation'), signed: false, mode };
    }
    case 'repl': {
      const countC = evalConstant(e.count, env);
      const n = countC.signed ? Number(constSignedValue(countC)) : Number(countC.bits);
      if (!Number.isInteger(n) || n < 1 || n > 1024) {
        throw new Error(`invalid replication count: ${n}`);
      }
      let unitW = 0;
      for (const p of e.parts) unitW += sizeConst(p, SIZED, env).width;
      return { width: checkWidth(unitW * n, 'replication'), signed: false, mode };
    }
    case 'sys': {
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const cast = evalSysCast(e.name, e.args[0], env);
        const nextMode = cast.lossless ? (Math.max(mode, LOSSLESS) as ConstMode) : mode;
        return { width: cast.width, signed: cast.signed, mode: nextMode };
      }
      throw new Error(`unsupported constant system function: $${e.name}`);
    }
    case 'call':
      throw new Error(`constant function call is not supported: ${e.name}`);
    default: {
      const _exhaustive: never = e;
      throw new Error(
        `unknown constant expression node: ${(_exhaustive as { type?: string })?.type}`,
      );
    }
  }
}

function sizeComparison(
  left: Expr,
  right: Expr,
  env: ConstEnv,
): { width: number; signed: boolean } {
  const r1 = sizeConst(right, SIZED, env);
  const beforeL = r1.mode;
  const l = sizeConst(left, r1.mode, env);
  let r = r1;
  let cm = l.mode;
  if (beforeL < LOSSLESS && cm >= LOSSLESS) {
    r = sizeConst(right, cm, env);
    cm = Math.max(cm, r.mode) as ConstMode;
  }
  if (l.signed !== r.signed && cm === LOSSLESS) cm = UPSIZE;
  let cw = Math.max(l.width, r.width);
  if (cm === UPSIZE) cw = Math.max(cw, 32);
  if (cm >= EXPAND && cw < 32) cw += 1;
  return { width: cw, signed: l.signed && r.signed };
}

/** Combined x|z mask of an expression in context `(W, S)` for 4-state `===`/`!==` on constants. */
function evalUnknownMask(e: Expr, W: number, S: boolean, env: ConstEnv): bigint {
  switch (e.type) {
    case 'num': {
      const u = numUnknownBits(e, Math.max(W, e.uwidth ?? e.width));
      if (u === 0n) return 0n;
      const ownW = e.fill ? W : e.unsized ? Math.max(32, e.basedWidth ?? e.uwidth ?? 32) : e.width;
      return extendConst(u, ownW, W, !!e.signed && (S || !!e.unsized));
    }
    case 'cond': {
      const c = evalConstant(e.c, env);
      return evalUnknownMask(c.bits !== 0n ? e.t : e.f, W, S, env);
    }
    case 'concat': {
      let u = 0n;
      for (const p of e.parts) {
        const ps = sizeConst(p, SIZED, env);
        const pw = ps.mode === UPSIZE ? Math.max(ps.width, 32) : ps.width;
        u = (u << BigInt(pw)) | (evalUnknownMask(p, pw, ps.signed, env) & maskConst(pw));
      }
      return u & maskConst(W);
    }
    case 'repl': {
      const countC = evalConstant(e.count, env);
      const n = countC.signed ? Number(constSignedValue(countC)) : Number(countC.bits);
      let unitW = 0;
      let unitU = 0n;
      for (const p of e.parts) {
        const ps = sizeConst(p, SIZED, env);
        const pw = ps.mode === UPSIZE ? Math.max(ps.width, 32) : ps.width;
        unitU = (unitU << BigInt(pw)) | (evalUnknownMask(p, pw, ps.signed, env) & maskConst(pw));
        unitW += pw;
      }
      let out = 0n;
      for (let i = 0; i < n; i++) out = (out << BigInt(unitW)) | unitU;
      return out & maskConst(W);
    }
    default:
      return 0n;
  }
}

export function evalInContext(e: Expr, W: number, S: boolean, env: ConstEnv): bigint {
  const m = maskConst(W);
  switch (e.type) {
    case 'num': {
      if (e.fill) return e.fill === '1' ? m : 0n; // '0, 'x, 'z value bits are 0 in 2-state constants
      const raw = numValueBits(e);
      if (e.fromConst) {
        // An unsized (LOSSLESS) signed constant carries indefinite sign precision
        return extendConst(raw, e.width, W, !!e.signed && (S || !!e.unsized));
      }
      if (!e.unsized) {
        return extendConst(raw, e.width, W, !!e.signed && S);
      }
      if (!e.based || e.based === 10) {
        // Unsized decimal magnitudes are non-negative integers
        return raw & m;
      }
      const parsedW = Math.max(32, e.basedWidth ?? e.uwidth ?? 32);
      return extendConst(raw, parsedW, W, !!e.signed && (S || !!e.unsized));
    }
    case 'id': {
      const { c } = lookupParam(e.name, env);
      return extendConst(c.bits, c.width, W, c.signed && (S || !c.sized));
    }
    case 'sel': {
      const entry = lookupParam(e.name, env);
      const { lo, width } = selectBounds(e.name, e.sel, entry.lsb, env);
      let slice = 0n;
      if (lo < BigInt(entry.c.width) && lo + BigInt(width) > 0n) {
        slice =
          lo >= 0n
            ? (entry.c.bits >> lo) & maskConst(width)
            : (entry.c.bits << -lo) & maskConst(width);
      }
      return extendConst(slice, width, W, false);
    }
    case 'un': {
      if (!isUnaryOp(e.op)) throw new Error(`unknown unary operator: ${(e as { op: string }).op}`);
      if (isReductionUnaryOp(e.op)) {
        const sub = evalConstant(e.e, env);
        return evalUnary2(e.op, sub.bits, sub.width);
      }
      return evalUnary2(e.op, evalInContext(e.e, W, S, env), W);
    }
    case 'bin': {
      if (isLogicalBinOp(e.op)) {
        const lv = evalConstant(e.l, env).bits;
        const rv = evalConstant(e.r, env).bits;
        return evalLogical2(e.op, lv, rv);
      }
      if (isCmpBinOp(e.op)) {
        const { width: cw, signed: cs } = sizeComparison(e.l, e.r, env);
        const lv = evalInContext(e.l, cw, cs, env);
        const rv = evalInContext(e.r, cw, cs, env);
        const lu = e.op === '===' || e.op === '!==' ? evalUnknownMask(e.l, cw, cs, env) : 0n;
        const ru = e.op === '===' || e.op === '!==' ? evalUnknownMask(e.r, cw, cs, env) : 0n;
        return evalCmp2(e.op, lv, rv, cw, cs, lu, ru);
      }
      if (isShiftBinOp(e.op)) {
        const lv = evalInContext(e.l, W, S, env);
        // IEEE 1364 §5.1.12: shift counts are always treated as unsigned
        const sh = evalConstant(e.r, env).bits;
        return evalShift2(e.op, lv, sh, W, S);
      }
      if (isPowerBinOp(e.op)) {
        const lv = evalInContext(e.l, W, S, env);
        const rc = evalConstant(e.r, env);
        return evalPow2(lv, rc.bits, W, S, rc.signed, rc.width);
      }
      if (isArithBitBinOp(e.op)) {
        const lv = evalInContext(e.l, W, S, env);
        const rv = evalInContext(e.r, W, S, env);
        return evalArithBit2(e.op, lv, rv, W, S);
      }
      throw new Error(`unknown binary operator: ${e.op}`);
    }
    case 'cond': {
      const c = evalConstant(e.c, env);
      return evalInContext(c.bits !== 0n ? e.t : e.f, W, S, env);
    }
    case 'concat': {
      let out = 0n;
      for (const p of e.parts) {
        const sub = evalConstant(p, env);
        out = (out << BigInt(sub.width)) | (sub.bits & maskConst(sub.width));
      }
      return out & m;
    }
    case 'repl': {
      const countC = evalConstant(e.count, env);
      const n = countC.signed ? Number(constSignedValue(countC)) : Number(countC.bits);
      if (!Number.isInteger(n) || n < 1 || n > 1024) {
        throw new Error(`invalid replication count: ${n}`);
      }
      let unitW = 0;
      let unit = 0n;
      for (const p of e.parts) {
        const sub = evalConstant(p, env);
        unit = (unit << BigInt(sub.width)) | (sub.bits & maskConst(sub.width));
        unitW += sub.width;
      }
      let out = 0n;
      for (let i = 0; i < n; i++) out = (out << BigInt(unitW)) | unit;
      return out & m;
    }
    case 'sys': {
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const cast = evalSysCast(e.name, e.args[0], env);
        return extendConst(cast.bits, cast.width, W, cast.signed && S);
      }
      throw new Error(`unsupported constant system function: $${e.name}`);
    }
    case 'call':
      throw new Error(`constant function call is not supported: ${e.name}`);
    default: {
      const _exhaustive: never = e;
      throw new Error(
        `unknown constant expression node: ${(_exhaustive as { type?: string })?.type}`,
      );
    }
  }
}

/**
 * Evaluate a standalone constant expression starting at `mode` (default `SIZED`,
 * as used for ranges, generate conditions/steps, replication counts, and
 * self-determined subtrees).
 */
function isOneBitBooleanConst(e: Expr): boolean {
  return (
    (e.type === 'un' && REDUCTION_OR_NOT.has(e.op)) ||
    (e.type === 'bin' && (e.op === '&&' || e.op === '||' || CMP_OPS.has(e.op)))
  );
}

export function evalConstant(
  e: Expr,
  env: ConstEnv = new Map(),
  mode: ConstMode = SIZED,
): Constant & { mode: ConstMode } {
  const sz = sizeConst(e, mode, env);
  const width = sz.mode === UPSIZE && !isOneBitBooleanConst(e) ? Math.max(sz.width, 32) : sz.width;
  const bits = evalInContext(e, width, sz.signed, env);
  return {
    bits,
    width,
    signed: sz.signed,
    sized: sz.mode < LOSSLESS,
    mode: sz.mode,
  };
}

/**
 * Evaluate and store a parameter (or enum constant) according to its declaration:
 *
 * - Ranged (`rangeWidth !== null`): start at `SIZED`, evaluate at
 *   `max(rangeWidth, expr.width)` using the expression's own signedness, cut
 *   to `rangeWidth`, take `signed` from the declaration, mark `sized = true`.
 * - Unranged (`rangeWidth === null`): start at `EXPAND`. If the final mode is
 *   `LOSSLESS` or `UPSIZE`, trim to the fewest bits that hold the value with a
 *   sign bit (never exceeding the computed width), pad to at least 32 bits,
 *   and mark `sized = false`; otherwise keep the computed width and mark
 *   `sized = true`. If declared `parameter signed` / `localparam signed`, mark
 *   the stored constant `signed = true`.
 */
export function storeParam(
  e: Expr,
  env: ConstEnv = new Map(),
  opts: { rangeWidth?: number | null; declSigned?: boolean } = {},
): Constant {
  const rangeWidth = opts.rangeWidth ?? null;
  const declSigned = !!opts.declSigned;
  if (rangeWidth !== null) {
    checkWidth(rangeWidth, 'parameter range');
    const sz = sizeConst(e, SIZED, env);
    const exprW = sz.mode === UPSIZE ? Math.max(sz.width, 32) : sz.width;
    const evalW = Math.max(rangeWidth, exprW);
    const bits = evalInContext(e, evalW, sz.signed, env) & maskConst(rangeWidth);
    return {
      bits,
      width: rangeWidth,
      signed: declSigned,
      sized: true,
    };
  }
  const r = evalConstant(e, env, EXPAND);
  let width = r.width;
  let bits = r.bits;
  let sized = true;
  const finalSigned = declSigned ? true : r.signed;
  if (r.mode >= LOSSLESS) {
    const t = trimLosslessValue(bits, width, r.signed, finalSigned);
    bits = t.bits;
    width = t.width;
    sized = false;
  }
  return {
    bits,
    width,
    signed: finalSigned,
    sized,
  };
}

/**
 * Substitute known constant parameters from `env` into an expression AST as
 * typed `Num` nodes preserving `{ bits, width, signed, sized }` (used when
 * preparing an override expression in a parent scope for evaluation in a child
 * module's declaration context).
 */
export function substConstExpr(e: Expr, env: ConstEnv): Expr {
  if (env.size === 0) return e;
  switch (e.type) {
    case 'num':
      return { ...e };
    case 'id':
      if (env.has(e.name)) return constToNum(lookupParam(e.name, env).c);
      return e;
    case 'sel':
      if (env.has(e.name)) {
        // Fold a constant parameter select immediately in the parent scope
        const folded = evalConstant(
          {
            ...e,
            sel: substConstSel(e.sel, env),
          },
          env,
          SIZED,
        );
        return constToNum(folded);
      }
      return { ...e, sel: substConstSel(e.sel, env) };
    case 'un':
      return { ...e, e: substConstExpr(e.e, env) };
    case 'bin':
      return { ...e, l: substConstExpr(e.l, env), r: substConstExpr(e.r, env) };
    case 'cond':
      return {
        ...e,
        c: substConstExpr(e.c, env),
        t: substConstExpr(e.t, env),
        f: substConstExpr(e.f, env),
      };
    case 'concat':
      return { ...e, parts: e.parts.map((p) => substConstExpr(p, env)) };
    case 'repl':
      return {
        ...e,
        count: substConstExpr(e.count, env),
        parts: e.parts.map((p) => substConstExpr(p, env)),
      };
    case 'sys':
      return e.args ? { ...e, args: e.args.map((a) => substConstExpr(a, env)) } : e;
    case 'call':
      return { ...e, args: e.args.map((a) => substConstExpr(a, env)) };
    default: {
      const _exhaustive: never = e;
      return _exhaustive;
    }
  }
}

/** Interpret a constant as a signed vector/array/genvar integer position (F154). */
export function constPosition(c: Pick<Constant, 'bits' | 'width' | 'signed'>): number {
  const v =
    c.signed || c.width >= 32 ? BigInt.asIntN(c.width, c.bits) : c.bits & maskConst(c.width);
  return Number(v);
}

function isPure2StateConst(e: Expr): boolean {
  switch (e.type) {
    case 'num':
      if (e.fill === 'x' || e.fill === 'z') return false;
      return !e.xmask && !e.zmask && !e.wideX && !e.wideZ;
    case 'un':
      return isPure2StateConst(e.e);
    case 'bin':
      if (e.op === '===' || e.op === '!==') {
        return isPureConstAllowXZ(e.l) && isPureConstAllowXZ(e.r);
      }
      return isPure2StateConst(e.l) && isPure2StateConst(e.r);
    case 'cond':
      return isPure2StateConst(e.c) && isPure2StateConst(e.t) && isPure2StateConst(e.f);
    case 'concat':
      return e.parts.every(isPure2StateConst);
    case 'repl':
      return isPure2StateConst(e.count) && e.parts.every(isPure2StateConst);
    case 'sys':
      return (
        (e.name === 'signed' || e.name === 'unsigned') &&
        e.args?.length === 1 &&
        isPure2StateConst(e.args[0])
      );
    default:
      return false;
  }
}

function isPureConstAllowXZ(e: Expr): boolean {
  switch (e.type) {
    case 'num':
      return true;
    case 'un':
      return isPureConstAllowXZ(e.e);
    case 'bin':
      return isPureConstAllowXZ(e.l) && isPureConstAllowXZ(e.r);
    case 'cond':
      return isPure2StateConst(e.c) && isPureConstAllowXZ(e.t) && isPureConstAllowXZ(e.f);
    case 'concat':
      return e.parts.every(isPureConstAllowXZ);
    case 'repl':
      return isPure2StateConst(e.count) && e.parts.every(isPureConstAllowXZ);
    case 'sys':
      return (
        (e.name === 'signed' || e.name === 'unsigned') &&
        e.args?.length === 1 &&
        isPureConstAllowXZ(e.args[0])
      );
    default:
      return false;
  }
}

/**
 * Evaluate an already-elaborated pure 2-state constant expression for
 * `$display` / `$monitor`, or return `null` if it reads any runtime signal,
 * function, or x/z value.
 */
function foldConstConds(e: Expr): Expr {
  switch (e.type) {
    case 'un': {
      const sub = foldConstConds(e.e);
      return sub === e.e ? e : { ...e, e: sub };
    }
    case 'bin': {
      const l = foldConstConds(e.l);
      const r = foldConstConds(e.r);
      return l === e.l && r === e.r ? e : { ...e, l, r };
    }
    case 'cond': {
      const c = foldConstConds(e.c);
      if (isPure2StateConst(c)) {
        const cc = evalConstant(c, new Map());
        return foldConstConds(cc.bits !== 0n ? e.t : e.f);
      }
      const t = foldConstConds(e.t);
      const f = foldConstConds(e.f);
      return c === e.c && t === e.t && f === e.f ? e : { ...e, c, t, f };
    }
    case 'concat': {
      const parts = e.parts.map(foldConstConds);
      return parts.every((p, i) => p === e.parts[i]) ? e : { ...e, parts };
    }
    case 'repl': {
      const count = foldConstConds(e.count);
      const parts = e.parts.map(foldConstConds);
      return count === e.count && parts.every((p, i) => p === e.parts[i])
        ? e
        : { ...e, count, parts };
    }
    case 'sys':
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const arg = foldConstConds(e.args[0]);
        return arg === e.args[0] ? e : { ...e, args: [arg] };
      }
      return e;
    default:
      return e;
  }
}

/**
 * Fold constant-condition ternaries inside a LOSSLESS `$display` expression.
 * If folding eliminates all runtime signals and leaves a pure 2-state constant,
 * evaluate it in the full expression's `(w, signed)` context and trim to its
 * minimal signed / zero-sign width (matching Icarus 13.0).
 */
export function evalFoldedLosslessDisplay(e: Expr, w: number, signed: boolean): Constant | null {
  const folded = foldConstConds(e);
  if (folded === e || !isPure2StateConst(folded)) return null;
  if (folded.type === 'num' && folded.fromConst) {
    return evalDisplayConstant(folded);
  }
  const raw = evalInContext(folded, w, signed, new Map());
  const fit = signed
    ? Math.min(w, minSignedBits(BigInt.asIntN(w, raw)))
    : Math.min(w, minZeroSignBits(raw));
  const bits = signed ? BigInt.asUintN(fit, BigInt.asIntN(w, raw)) : raw & maskConst(fit);
  return { bits, width: fit, signed, sized: false };
}

export function evalDisplayConstant(e: Expr): Constant | null {
  if (!isPure2StateConst(e)) return null;
  if (e.type === 'num' && e.fromConst) {
    return {
      bits: numValueBits(e) & maskConst(e.width),
      width: e.width,
      signed: !!e.signed,
      sized: !e.unsized,
    };
  }
  const hasLossless = carriesLosslessValue(e, new Map());
  const r = evalConstant(e, new Map(), hasLossless ? EXPAND : SIZED);
  if ((r.mode >= LOSSLESS || hasLossless) && r.width > 32 && e.type !== 'num') {
    // Compound >32-bit LOSSLESS constant expressions in $display trim to their
    // minimal signed / zero-sign representation without the 32-bit floor.
    const fit = r.signed
      ? Math.min(r.width, minSignedBits(BigInt.asIntN(r.width, r.bits)))
      : Math.min(r.width, minZeroSignBits(r.bits));
    const bits = r.signed
      ? BigInt.asUintN(fit, BigInt.asIntN(r.width, r.bits))
      : r.bits & maskConst(fit);
    return { bits, width: fit, signed: r.signed, sized: false };
  }
  return { bits: r.bits, width: r.width, signed: r.signed, sized: r.sized };
}

function substConstSel(sel: Select, env: ConstEnv): Select {
  switch (sel.type) {
    case 'bit':
      return { type: 'bit', idx: substConstExpr(sel.idx, env) };
    case 'part':
      return {
        type: 'part',
        msb: substConstExpr(sel.msb, env),
        lsb: substConstExpr(sel.lsb, env),
      };
    case 'plus':
    case 'minus':
      return {
        type: sel.type,
        base: substConstExpr(sel.base, env),
        width: substConstExpr(sel.width, env),
      };
    default: {
      const _exhaustive: never = sel;
      return _exhaustive;
    }
  }
}
