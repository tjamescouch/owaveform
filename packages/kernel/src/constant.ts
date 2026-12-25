/*
 * Single constant value representation and elaboration-time evaluator (D24,
 * Phase 1 + SystemVerilog extensions).
 *
 * Every constant carries `{ bits, width, signed, sized }` on BigInt throughout.
 * Sizing follows the five-level monotonic mode rule observed in Icarus Verilog
 * default mode (`-g2005-sv` / `-g2012`):
 *
 *   SIZED (0) < UNSIZED (1) < EXPAND (2) < LOSSLESS (3) < UPSIZE (4)
 *
 * No operator returns null or silently falls back to 32-bit JS numbers:
 * expression types are switched exhaustively (`never`), and unsupported nodes
 * or operators throw by name.
 */
import type {
  AssignPattern,
  Cast,
  CastTarget,
  Expr,
  FunctionDecl,
  IntKind,
  LValue,
  NetKind,
  Num,
  Range,
  Select,
  Stmt,
  TypeSpec,
} from '@owaveform/grammar';
import {
  evalArithBit2,
  evalCmp2,
  evalCmp4,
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
  /** Optional 4-state unknown mask (1 where a bit is x/z, e.g. out-of-range parameter select). */
  xbits?: bigint;
  width: number;
  signed: boolean;
  sized: boolean;
}

export interface ParamEntry {
  c: Constant;
  /** Lowest index of a ranged parameter; `null` when declared with an ascending range (`[0:7]`). */
  lsb: number | null;
  /** Optional full packed layout for struct/union/packed-array parameters. */
  typeInfo?: ResolvedTypeInfo;
}

export interface DimBounds {
  left: number;
  right: number;
}

export interface ResolvedFieldInfo {
  name: string;
  lsbOffset: number;
  type: ResolvedTypeInfo;
}

export interface ResolvedTypeInfo {
  width: number;
  lsb: number;
  signed: boolean;
  twoState: boolean;
  dims: DimBounds[];
  elem?: ResolvedTypeInfo;
  aggregate?: 'struct' | 'union';
  fields?: ResolvedFieldInfo[];
}

export interface ResolvedDimsInfo {
  dims: DimBounds[];
  unpacked: number;
}

export interface ConstEnvHooks {
  resolveType?: (name: string) => ResolvedTypeInfo | undefined;
  resolveDims?: (name: string) => ResolvedDimsInfo | undefined;
  /** A function a constant expression may call, with the environment it was declared in. */
  resolveFunction?: (name: string) => { decl: FunctionDecl; env: ConstEnv } | undefined;
}

export type ConstEnv = ReadonlyMap<string, Constant | ParamEntry> & ConstEnvHooks;

const MAX_CONST_WIDTH = 65_536;

export function maskConst(w: number): bigint {
  return w <= 0 ? 0n : (1n << BigInt(w)) - 1n;
}

/** `$countones`, `$onehot`, `$onehot0`, `$isunknown` (IEEE 1800-2017 20.9). */
export const BIT_VECTOR_FNS = new Set(['countones', 'onehot', 'onehot0', 'isunknown']);

/** Their value for a constant: x and z bits are never counted as ones. */
export function bitVectorFn(name: string, bits: bigint, xbits: bigint, width: number): bigint {
  const m = (1n << BigInt(width)) - 1n;
  const x = xbits & m;
  if (name === 'isunknown') return x !== 0n ? 1n : 0n;
  let ones = 0n;
  for (let v = bits & m & ~x; v !== 0n; v &= v - 1n) ones++;
  if (name === 'countones') return ones;
  return (name === 'onehot' ? ones === 1n : ones <= 1n) ? 1n : 0n;
}

export function clog2BigInt(v: bigint): number {
  if (v <= 1n) return 0;
  return (v - 1n).toString(2).length;
}

export function intKindProps(kind: IntKind): { width: number; twoState: boolean } {
  switch (kind) {
    case 'byte':
      return { width: 8, twoState: true };
    case 'shortint':
      return { width: 16, twoState: true };
    case 'int':
      return { width: 32, twoState: true };
    case 'longint':
      return { width: 64, twoState: true };
    case 'integer':
      return { width: 32, twoState: false };
  }
}

export function builtinTypeInfo(name: string): ResolvedTypeInfo | undefined {
  switch (name) {
    case 'byte':
      return { width: 8, lsb: 0, signed: true, twoState: true, dims: [{ left: 7, right: 0 }] };
    case 'shortint':
      return { width: 16, lsb: 0, signed: true, twoState: true, dims: [{ left: 15, right: 0 }] };
    case 'int':
      return { width: 32, lsb: 0, signed: true, twoState: true, dims: [{ left: 31, right: 0 }] };
    case 'longint':
      return { width: 64, lsb: 0, signed: true, twoState: true, dims: [{ left: 63, right: 0 }] };
    case 'integer':
      return { width: 32, lsb: 0, signed: true, twoState: false, dims: [{ left: 31, right: 0 }] };
    case 'bit':
      return { width: 1, lsb: 0, signed: false, twoState: true, dims: [{ left: 0, right: 0 }] };
    case 'logic':
    case 'reg':
    case 'wire':
      return { width: 1, lsb: 0, signed: false, twoState: false, dims: [{ left: 0, right: 0 }] };
    default:
      return undefined;
  }
}

/** Materialize a Verilog string literal into an unsigned packed ASCII `Num` literal. */
export function strToNum(value: string): Num {
  const width = Math.max(8, value.length * 8);
  let bits = 0n;
  for (let i = 0; i < value.length; i++) {
    bits = (bits << 8n) | BigInt(value.charCodeAt(i) & 0xff);
  }
  return {
    type: 'num',
    width,
    value: Number(bits & 0xffffffffn) >>> 0,
    ...(width > 32 ? { wideWords: bigIntToWords(bits, width) } : {}),
  };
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

function extendPlanesConst(
  v: bigint,
  x: bigint,
  fromW: number,
  toW: number,
  signExt: boolean,
): { v: bigint; x: bigint } {
  const mFrom = maskConst(fromW);
  const mv = v & mFrom & ~x;
  const mx = x & mFrom;
  if (toW <= fromW) {
    const mTo = maskConst(toW);
    return { v: mv & mTo, x: mx & mTo };
  }
  if (!signExt || fromW <= 0) return { v: mv, x: mx };
  const sb = 1n << BigInt(fromW - 1);
  const pad = maskConst(toW) ^ mFrom;
  if (mx & sb) return { v: mv, x: mx | pad };
  if (mv & sb) return { v: mv | pad, x: mx };
  return { v: mv, x: mx };
}

export function sliceParamPlanes(c: Constant, lo: bigint, width: number): { v: bigint; x: bigint } {
  const m = maskConst(width);
  if (lo >= BigInt(c.width) || lo <= BigInt(-width)) {
    return { v: 0n, x: m };
  }
  const inside = maskConst(c.width);
  const cx = (c.xbits ?? 0n) & inside;
  const cv = c.bits & inside & ~cx;
  if (lo >= 0n) {
    const have = (inside >> lo) & m;
    const x = ((cx >> lo) & m) | (m ^ have);
    return { v: (cv >> lo) & m & ~x, x };
  }
  const sh = -lo;
  const have = (inside << sh) & m;
  const x = ((cx << sh) & m) | (m ^ have);
  return { v: (cv << sh) & m & ~x, x };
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

/** Convert a `Constant` back into a standalone `Num` AST literal preserving width, sign, xbits, and sizedness. */
export function constToNum(c: Constant): Num {
  const xbits = (c.xbits ?? 0n) & maskConst(c.width);
  const bits = c.bits & maskConst(c.width) & ~xbits;
  const xmask = Number(xbits & 0xffffffffn) >>> 0;
  return {
    type: 'num',
    width: c.width,
    value: Number(bits & 0xffffffffn) >>> 0,
    fromConst: true,
    ...(c.signed ? { signed: true } : {}),
    ...(!c.sized ? { unsized: true } : {}),
    ...(!c.sized && c.width > 32 ? { uwidth: c.width } : {}),
    ...(xmask ? { xmask } : {}),
    ...(c.width > 32 ? { wideWords: bigIntToWords(bits, c.width) } : {}),
    ...(c.width > 32 && xbits ? { wideX: bigIntToWords(xbits, c.width) } : {}),
  };
}

const REDUCTION_OR_NOT = new Set(['!', '&', '|', '^', '~&', '~|', '~^', '^~']);
const CMP_OPS = new Set(['==', '!=', '===', '!==', '==?', '!=?', '<', '>', '<=', '>=']);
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

export function wrapPackedDims(
  inner: ResolvedTypeInfo,
  packedRanges: readonly Range[] | undefined,
  env: ConstEnv,
  outerSigned?: boolean,
): ResolvedTypeInfo {
  if (!packedRanges || packedRanges.length === 0) {
    return outerSigned !== undefined ? { ...inner, signed: outerSigned } : inner;
  }
  let cur = inner;
  for (let i = packedRanges.length - 1; i >= 0; i--) {
    const r = packedRanges[i];
    const left = constPosition(evalConstant(r.msb, env));
    const right = constPosition(evalConstant(r.lsb, env));
    const count = checkWidth(Math.abs(left - right) + 1, 'packed array dimension');
    cur = {
      width: checkWidth(cur.width * count, 'packed array'),
      lsb: 0,
      signed: false,
      twoState: cur.twoState,
      dims: [{ left, right }, ...cur.dims],
      elem: cur,
    };
  }
  return outerSigned !== undefined ? { ...cur, signed: outerSigned } : cur;
}

export function resolveTypeSpecInEnv(spec: TypeSpec, env: ConstEnv): ResolvedTypeInfo {
  const preResolved = (spec as { _resolved?: ResolvedTypeInfo })._resolved;
  if (preResolved) {
    const extraDims =
      spec.t === 'ref' ? (spec.packedDims ?? (spec.range ? [spec.range] : undefined)) : undefined;
    return wrapPackedDims(preResolved, extraDims, env);
  }
  if (spec.t === 'struct' || spec.t === 'union') {
    const rawFields: { name: string; type: ResolvedTypeInfo }[] = [];
    const seen = new Set<string>();
    for (const m of spec.members) {
      const mType = resolveTypeSpecInEnv(m.spec, env);
      for (const fname of m.names) {
        if (seen.has(fname)) {
          throw new Error(`duplicate member '${fname}' in packed ${spec.t}`);
        }
        seen.add(fname);
        rawFields.push({ name: fname, type: mType });
      }
    }
    let baseAgg: ResolvedTypeInfo;
    if (spec.t === 'struct') {
      const totalW = checkWidth(
        rawFields.reduce((acc, f) => acc + f.type.width, 0),
        'packed struct',
      );
      let cursor = totalW;
      const fields: ResolvedFieldInfo[] = rawFields.map((f) => {
        cursor -= f.type.width;
        return { name: f.name, lsbOffset: cursor, type: f.type };
      });
      baseAgg = {
        width: totalW,
        lsb: 0,
        signed: spec.signed,
        twoState: rawFields.every((f) => f.type.twoState),
        dims: [{ left: totalW - 1, right: 0 }],
        aggregate: 'struct',
        fields,
      };
    } else {
      const w0 = checkWidth(rawFields[0].type.width, 'packed union');
      for (const f of rawFields) {
        if (f.type.width !== w0) {
          throw new Error(
            `packed union member '${f.name}' width (${f.type.width}) does not match union width (${w0})`,
          );
        }
      }
      const fields: ResolvedFieldInfo[] = rawFields.map((f) => ({
        name: f.name,
        lsbOffset: 0,
        type: f.type,
      }));
      baseAgg = {
        width: w0,
        lsb: 0,
        signed: spec.signed,
        twoState: rawFields.every((f) => f.type.twoState),
        dims: [{ left: w0 - 1, right: 0 }],
        aggregate: 'union',
        fields,
      };
    }
    return wrapPackedDims(baseAgg, spec.packedDims, env);
  }
  if (spec.t === 'enum') {
    if (!spec.base) {
      return { width: 32, lsb: 0, signed: true, twoState: true, dims: [{ left: 31, right: 0 }] };
    }
    return resolveKindAndRange(
      spec.base.kind,
      spec.base.signed,
      spec.base.range,
      env,
      spec.base.packedDims,
    );
  }
  if (spec.t === 'net') {
    return resolveKindAndRange(spec.kind, spec.signed, spec.range, env, spec.packedDims);
  }
  if (spec.t === 'ref') {
    const base = env.resolveType?.(spec.name) ?? builtinTypeInfo(spec.name);
    if (!base) throw new Error(`unknown type '${spec.name}'`);
    const extraDims = spec.packedDims ?? (spec.range ? [spec.range] : undefined);
    return wrapPackedDims(base, extraDims, env);
  }
  throw new Error('unsupported TypeSpec');
}

export function resolveKindAndRange(
  kind: NetKind | IntKind,
  signed: boolean,
  range: { msb: Expr; lsb: Expr } | null,
  env: ConstEnv,
  packedDims?: readonly Range[],
): ResolvedTypeInfo {
  if (
    kind === 'byte' ||
    kind === 'shortint' ||
    kind === 'int' ||
    kind === 'longint' ||
    kind === 'integer'
  ) {
    const p = intKindProps(kind);
    return {
      width: p.width,
      lsb: 0,
      signed,
      twoState: p.twoState,
      dims: [{ left: p.width - 1, right: 0 }],
    };
  }
  const twoState = kind === 'bit';
  if (packedDims && packedDims.length > 1) {
    const last = packedDims[packedDims.length - 1];
    const leftLast = constPosition(evalConstant(last.msb, env));
    const rightLast = constPosition(evalConstant(last.lsb, env));
    const innerW = checkWidth(Math.abs(leftLast - rightLast) + 1, `type ${kind}`);
    const inner1D: ResolvedTypeInfo = {
      width: innerW,
      lsb: leftLast >= rightLast ? rightLast : 0,
      signed: false,
      twoState,
      dims: [{ left: leftLast, right: rightLast }],
    };
    return wrapPackedDims(inner1D, packedDims.slice(0, -1), env, signed);
  }
  if (!range) {
    return { width: 1, lsb: 0, signed, twoState, dims: [{ left: 0, right: 0 }] };
  }
  const msb = constPosition(evalConstant(range.msb, env));
  const lsb = constPosition(evalConstant(range.lsb, env));
  const width = checkWidth(msb - lsb + 1, `type ${kind}`);
  return {
    width,
    lsb,
    signed,
    twoState,
    dims: [{ left: msb, right: lsb }],
  };
}

/** `'{default: e}`: what a default becomes for a member that is itself an aggregate. */
function defaultPattern(e: Expr): Expr {
  return e.type === 'pattern' ? e : { type: 'pattern', keys: [null], items: [e] };
}

/**
 * The items of a keyed pattern over an array, in the array's own order (its
 * left bound first): `'{default: e}`, `'{2: a, default: e}`. `inner` says
 * whether an element is itself an aggregate, so that a default is handed down
 * as a default and not as one value (IEEE 1800-2017 10.9.1).
 */
export function keyedArrayItems(
  pat: AssignPattern,
  left: number,
  right: number,
  evalIndex: (e: Expr) => number,
  inner: boolean,
  what: string,
): Expr[] {
  const count = Math.abs(left - right) + 1;
  const step = left <= right ? 1 : -1;
  const slots: (Expr | undefined)[] = new Array(count).fill(undefined);
  let dflt: Expr | undefined;
  pat.keys!.forEach((key, k) => {
    const item = pat.items[k];
    if (key === null) {
      if (dflt) throw new Error(`${what} assignment pattern has more than one default`);
      dflt = item;
      return;
    }
    const idx = evalIndex(key);
    const pos = (idx - left) * step;
    if (!Number.isInteger(pos) || pos < 0 || pos >= count) {
      throw new Error(`${what} assignment pattern index ${idx} is outside [${left}:${right}]`);
    }
    if (slots[pos]) throw new Error(`${what} assignment pattern gives index ${idx} twice`);
    slots[pos] = item;
  });
  return slots.map((it, pos) => {
    if (it) return it;
    if (!dflt) {
      throw new Error(
        `${what} assignment pattern has no value for index ${left + pos * step} and no default`,
      );
    }
    return inner ? defaultPattern(dflt) : dflt;
  });
}

function isAggregate(t: ResolvedTypeInfo): boolean {
  return !!t.fields || !!t.elem;
}

/** The items of a keyed pattern over a packed struct, in member order. */
function keyedStructItems(pat: AssignPattern, fields: ResolvedFieldInfo[]): Expr[] {
  const given = new Map<string, Expr>();
  let dflt: Expr | undefined;
  pat.keys!.forEach((key, k) => {
    const item = pat.items[k];
    if (key === null) {
      if (dflt) throw new Error('packed struct assignment pattern has more than one default');
      dflt = item;
      return;
    }
    if (key.type !== 'id') {
      throw new Error('a packed struct assignment pattern is keyed by member name or default');
    }
    if (!fields.some((f) => f.name === key.name)) {
      throw new Error(
        `packed struct assignment pattern names '${key.name}', which is not a member`,
      );
    }
    if (given.has(key.name)) {
      throw new Error(`packed struct assignment pattern gives member '${key.name}' twice`);
    }
    given.set(key.name, item);
  });
  return fields.map((f) => {
    const it = given.get(f.name);
    if (it) return it;
    if (!dflt) {
      throw new Error(
        `packed struct assignment pattern has no value for member '${f.name}' and no default`,
      );
    }
    return isAggregate(f.type) ? defaultPattern(dflt) : dflt;
  });
}

export function lowerPackedPatternAST(
  pat: AssignPattern,
  target: ResolvedTypeInfo,
  evalCount: (e: Expr) => number,
  mapLeaf: (e: Expr, leafTarget: ResolvedTypeInfo) => Expr,
): Expr {
  let expanded: Expr[];
  if (pat.keys) {
    if (target.aggregate === 'union') {
      throw new Error('a packed union assignment pattern cannot be keyed');
    }
    if (target.aggregate === 'struct' && target.fields) {
      expanded = keyedStructItems(pat, target.fields);
    } else {
      const d = target.dims[0] ?? { left: target.lsb + target.width - 1, right: target.lsb };
      expanded = keyedArrayItems(
        pat,
        d.left,
        d.right,
        evalCount,
        !!target.elem && isAggregate(target.elem),
        target.elem ? 'packed array' : 'packed vector',
      );
    }
  } else if (pat.repeat) {
    const n = evalCount(pat.repeat);
    if (!Number.isInteger(n) || n < 1 || n > 1024) {
      throw new Error(`invalid assignment pattern replication count: ${n}`);
    }
    expanded = [];
    for (let i = 0; i < n; i++) expanded.push(...pat.items);
  } else {
    expanded = pat.items;
  }

  const coerceItem = (item: Expr, subTarget: ResolvedTypeInfo): Expr => {
    if (item.type === 'pattern') {
      const inner = lowerPackedPatternAST(item, subTarget, evalCount, mapLeaf);
      return {
        type: 'cast',
        target: {
          kind: 'resolved',
          width: subTarget.width,
          signed: false,
          twoState: subTarget.twoState,
        },
        expr: inner,
      };
    }
    return mapLeaf(item, subTarget);
  };

  let parts: Expr[];
  if (target.aggregate === 'union' && target.fields) {
    if (expanded.length !== 1) {
      throw new Error(`packed union assignment pattern expects 1 element, got ${expanded.length}`);
    }
    parts = [coerceItem(expanded[0], target.fields[0].type)];
  } else if (target.aggregate === 'struct' && target.fields) {
    if (expanded.length !== target.fields.length) {
      throw new Error(
        `packed struct assignment pattern expects ${target.fields.length} elements, got ${expanded.length}`,
      );
    }
    parts = target.fields.map((f, i) => coerceItem(expanded[i], f.type));
  } else if (target.elem) {
    const d = target.dims[0];
    const count = Math.abs(d.left - d.right) + 1;
    if (expanded.length !== count) {
      throw new Error(
        `packed array assignment pattern expects ${count} elements, got ${expanded.length}`,
      );
    }
    parts = expanded.map((it) => coerceItem(it, target.elem!));
  } else {
    if (expanded.length !== target.width) {
      throw new Error(
        `packed vector assignment pattern expects ${target.width} elements, got ${expanded.length}`,
      );
    }
    const bitTarget: ResolvedTypeInfo = {
      width: 1,
      lsb: 0,
      signed: false,
      twoState: target.twoState,
      dims: [{ left: 0, right: 0 }],
    };
    parts = expanded.map((it) => coerceItem(it, bitTarget));
  }
  const cat: Expr = parts.length === 1 ? parts[0] : { type: 'concat', parts };
  return target.signed ? { type: 'sys', name: 'signed', args: [cat] } : cat;
}

export function lowerConstPackedPattern(e: Expr, target: ResolvedTypeInfo, env: ConstEnv): Expr {
  if (e.type !== 'pattern') return e;
  return lowerPackedPatternAST(
    e,
    target,
    (cnt) => constPosition(evalConstant(cnt, env)),
    (leaf, subTarget) => ({
      type: 'cast',
      target: {
        kind: 'resolved',
        width: subTarget.width,
        signed: false,
        twoState: subTarget.twoState,
      },
      expr: leaf,
    }),
  );
}

export function resolveCastTargetInEnv(
  target: CastTarget,
  env: ConstEnv,
): { width: number; signed: boolean; twoState: boolean; widthCast: boolean } {
  switch (target.kind) {
    case 'resolved':
      return {
        width: checkWidth(target.width, 'cast'),
        signed: target.signed,
        twoState: target.twoState,
        widthCast: !!target.widthCast,
      };
    case 'type': {
      const info = resolveTypeSpecInEnv(target.spec, env);
      return { width: info.width, signed: info.signed, twoState: info.twoState, widthCast: false };
    }
    case 'id': {
      const byScope = env.resolveType?.(target.name);
      if (byScope) {
        return {
          width: byScope.width,
          signed: byScope.signed,
          twoState: byScope.twoState,
          widthCast: false,
        };
      }
      if (!env.has(target.name)) {
        const builtin = builtinTypeInfo(target.name);
        if (builtin) {
          return {
            width: builtin.width,
            signed: builtin.signed,
            twoState: builtin.twoState,
            widthCast: false,
          };
        }
      }
      const w = constPosition(evalConstant({ type: 'id', name: target.name }, env));
      return {
        width: checkWidth(w, `width cast ${target.name}'`),
        signed: false,
        twoState: false,
        widthCast: true,
      };
    }
    case 'expr': {
      const w = constPosition(evalConstant(target.expr, env));
      return {
        width: checkWidth(w, 'width cast'),
        signed: false,
        twoState: false,
        widthCast: true,
      };
    }
  }
}

function evalBitsSysInEnv(e: Extract<Expr, { type: 'sys' }>, env: ConstEnv): number {
  if (e.typeArg) {
    return resolveTypeSpecInEnv(e.typeArg, env).width;
  }
  if (!e.args || e.args.length !== 1) {
    throw new Error('$bits expects exactly 1 argument');
  }
  const arg = e.args[0];
  if (arg.type === 'id' && !arg.path && !arg.name.includes('.')) {
    const dimsInfo = env.resolveDims?.(arg.name);
    if (dimsInfo) {
      return dimsInfo.dims.reduce((acc, d) => acc * (Math.abs(d.left - d.right) + 1), 1);
    }
    const tInfo = env.resolveType?.(arg.name);
    if (tInfo) return tInfo.width;
    if (!env.has(arg.name)) {
      const bInfo = builtinTypeInfo(arg.name);
      if (bInfo) return bInfo.width;
    }
  }
  const sz = sizeConst(arg, SIZED, env);
  return sz.mode === UPSIZE && !isOneBitBooleanConst(arg) ? Math.max(sz.width, 32) : sz.width;
}

export function evalArrayQueryFromDims(
  fnName: string,
  info: ResolvedDimsInfo,
  dim1Based: number,
): number {
  if (fnName === 'dimensions') return info.dims.length;
  if (fnName === 'unpacked_dimensions') return info.unpacked;
  if (dim1Based < 1 || dim1Based > info.dims.length) {
    throw new Error(`$${fnName} dimension ${dim1Based} out of range (1..${info.dims.length})`);
  }
  const d = info.dims[dim1Based - 1];
  switch (fnName) {
    case 'left':
      return d.left;
    case 'right':
      return d.right;
    case 'low':
      return Math.min(d.left, d.right);
    case 'high':
      return Math.max(d.left, d.right);
    case 'increment':
      return d.left >= d.right ? 1 : -1;
    case 'size':
      return Math.abs(d.left - d.right) + 1;
    default:
      throw new Error(`unsupported array query function: $${fnName}`);
  }
}

function evalArrayQueryInEnv(e: Extract<Expr, { type: 'sys' }>, env: ConstEnv): number {
  if (!e.args || e.args.length < 1 || e.args.length > 2) {
    throw new Error(`$${e.name} expects 1 or 2 arguments`);
  }
  const arg = e.args[0];
  const dim = e.args.length === 2 ? constPosition(evalConstant(e.args[1], env)) : 1;
  let info: ResolvedDimsInfo | undefined;
  if (arg.type === 'id' && !arg.path && !arg.name.includes('.')) {
    info = env.resolveDims?.(arg.name);
    if (!info) {
      const tInfo = env.resolveType?.(arg.name);
      if (tInfo) info = { dims: tInfo.dims, unpacked: 0 };
    }
    if (!info && env.has(arg.name)) {
      const p = lookupParam(arg.name, env);
      const lsb = p.lsb ?? 0;
      info = { dims: [{ left: lsb + p.c.width - 1, right: lsb }], unpacked: 0 };
    }
    if (!info) {
      const bInfo = builtinTypeInfo(arg.name);
      if (bInfo) info = { dims: bInfo.dims, unpacked: 0 };
    }
  }
  if (!info) {
    const sz = sizeConst(arg, SIZED, env);
    const w = sz.mode === UPSIZE && !isOneBitBooleanConst(arg) ? Math.max(sz.width, 32) : sz.width;
    info = { dims: [{ left: w - 1, right: 0 }], unpacked: 0 };
  }
  return evalArrayQueryFromDims(e.name, info, dim);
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

interface EnvSizeCache {
  size: number;
  lossless: WeakMap<Expr, boolean>;
  sizes: WeakMap<Expr, (ConstSize | undefined)[]>;
}

const envCaches = new WeakMap<object, EnvSizeCache>();

function getEnvCache(env: ConstEnv): EnvSizeCache {
  const key = env as unknown as object;
  let c = envCaches.get(key);
  const sz = env.size;
  if (!c || c.size !== sz) {
    c = { size: sz, lossless: new WeakMap(), sizes: new WeakMap() };
    envCaches.set(key, c);
  }
  return c;
}

/** Whether `e`'s primary value path carries an unsized `LOSSLESS` leaf (even through shifts). */
function carriesLosslessValue(e: Expr, env: ConstEnv): boolean {
  const cache = getEnvCache(env).lossless;
  const hit = cache.get(e);
  if (hit !== undefined) return hit;
  let res: boolean;
  switch (e.type) {
    case 'str':
      res = false;
      break;
    case 'cast':
      res = false;
      break;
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
      const v = numValueBits(e);
      if (!e.based || e.based === 10) {
        res = minZeroSignBits(v) >= 32;
        break;
      }
      res = (e.basedWidth ?? e.uwidth ?? 32) >= 32;
      break;
    }
    case 'id':
      res = !lookupParam(e.name, env).c.sized;
      break;
    case 'sel':
    case 'concat':
    case 'repl':
      res = false;
      break;
    case 'un':
      res = carriesLosslessValue(e.e, env);
      break;
    case 'bin':
      if (e.op === '&&' || e.op === '||' || CMP_OPS.has(e.op)) {
        res = false;
      } else if (
        e.op === '<<' ||
        e.op === '<<<' ||
        e.op === '>>' ||
        e.op === '>>>' ||
        e.op === '**'
      ) {
        res = carriesLosslessValue(e.l, env);
      } else {
        res = carriesLosslessValue(e.l, env) || carriesLosslessValue(e.r, env);
      }
      break;
    case 'cond':
      res = carriesLosslessValue(e.t, env) || carriesLosslessValue(e.f, env);
      break;
    case 'sys':
      res =
        (e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1
          ? carriesLosslessValue(e.args[0], env)
          : false;
      break;
    case 'pattern':
    case 'call':
      res = false;
      break;
    default: {
      const _exhaustive: never = e;
      res = _exhaustive;
    }
  }
  cache.set(e, res);
  return res;
}

function sizeSysCast(
  name: 'signed' | 'unsigned',
  arg: Expr,
  env: ConstEnv,
): { innerW: number; innerS: boolean; castW: number; outSigned: boolean; lossless: boolean } {
  const hasLossless = carriesLosslessValue(arg, env);
  const sz = sizeConst(arg, hasLossless ? EXPAND : SIZED, env);
  const innerW =
    sz.mode === UPSIZE && !isOneBitBooleanConst(arg) ? Math.max(sz.width, 32) : sz.width;
  const lossless = sz.mode >= LOSSLESS || hasLossless;
  const castW = lossless ? Math.max(innerW, 32) : innerW;
  return { innerW, innerS: sz.signed, castW, outSigned: name === 'signed', lossless };
}

function evalSysCast(
  name: 'signed' | 'unsigned',
  arg: Expr,
  env: ConstEnv,
): { bits: bigint; width: number; signed: boolean; lossless: boolean } {
  const c = sizeSysCast(name, arg, env);
  // Evaluate `arg` directly in `(castW, innerS)` so unary `~`/`-` over 1-bit
  // lossless reductions invert/negate all `castW` (32) bits (F191).
  const bits = evalInContext(arg, c.castW, c.innerS, env);
  return { bits, width: c.castW, signed: c.outSigned, lossless: c.lossless };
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
    if (c.xbits) throw new Error(`unknown (x/z) select index on ${name}`);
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
  const sizesMap = getEnvCache(env).sizes;
  let slots = sizesMap.get(e);
  if (slots) {
    const hit = slots[mode];
    if (hit !== undefined) return hit;
  } else {
    slots = [undefined, undefined, undefined, undefined, undefined];
    sizesMap.set(e, slots);
  }
  const res = sizeConstUncached(e, mode, env);
  slots[mode] = res;
  return res;
}

function sizeConstUncached(e: Expr, mode: ConstMode, env: ConstEnv): ConstSize {
  switch (e.type) {
    case 'str':
      return {
        width: checkWidth(Math.max(8, e.value.length * 8), 'string literal'),
        signed: false,
        mode,
      };
    case 'cast': {
      const ct = resolveCastTargetInEnv(e.target, env);
      const inner = sizeConst(e.expr, SIZED, env);
      const outSigned = ct.widthCast ? inner.signed : ct.signed;
      return { width: ct.width, signed: outSigned, mode };
    }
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
      if (e.op === '<<' || e.op === '<<<' || e.op === '>>' || e.op === '>>>') {
        // Icarus 13.0, PEBLeftWidth::test_width: see exprSize in eval.ts.
        const ls = sizeConst(e.l, SIZED, env);
        let m: ConstMode = mode === SIZED ? ls.mode : mode;
        let w = ls.width;
        if (e.op === '<<' || e.op === '<<<') {
          const rc = evalConstant(e.r, env);
          if (m >= EXPAND && ls.mode !== SIZED) {
            // IEEE 1364 §5.1.12: shift counts are unsigned self-determined values
            const count = rc.bits;
            if (count > BigInt(MAX_CONST_WIDTH)) {
              throw new Error(`constant left-shift count too large: ${count}`);
            }
            w = checkWidth(w + Number(count), 'left shift');
          }
        } else {
          sizeConst(e.r, SIZED, env);
          if (m === LOSSLESS && ls.signed) m = UPSIZE;
        }
        return { width: w, signed: ls.signed, mode: m };
      }
      if (e.op === '**') {
        const subMode =
          (mode >= EXPAND || mode === SIZED) &&
          e.l.type === 'bin' &&
          ['<<', '<<<', '>>', '>>>', '**'].includes(e.l.op) &&
          carriesLosslessValue(e.l, env)
            ? EXPAND
            : SIZED;
        const ls = sizeConst(e.l, subMode, env);
        const rc = evalConstant(e.r, env);
        const isSizedNumLiteral = e.l.type === 'num' && !e.l.unsized && !e.l.fromConst && !e.l.fill;
        const expandPow =
          (mode >= EXPAND && !isSizedNumLiteral) || (mode === SIZED && ls.mode >= LOSSLESS);
        if (!expandPow) {
          const nextMode = (
            ls.mode === UPSIZE && ls.width < 32 ? UPSIZE : Math.max(mode, Math.min(ls.mode, EXPAND))
          ) as ConstMode;
          return { width: ls.width, signed: ls.signed, mode: nextMode };
        }
        const expVal = rc.signed ? constSignedValue(rc) : rc.bits;
        if (expVal <= 0n || rc.xbits) {
          const nextMode = (
            ls.mode >= LOSSLESS
              ? Math.max(mode, ls.mode)
              : Math.max(mode, Math.min(ls.mode, EXPAND))
          ) as ConstMode;
          return { width: ls.width, signed: ls.signed, mode: nextMode };
        }
        if (expVal > BigInt(MAX_CONST_WIDTH)) {
          throw new Error(`constant power exponent too large: ${expVal}`);
        }
        const expNum = Number(expVal);
        const maxW = checkWidth(ls.width * expNum, 'power **');
        if (
          ls.mode >= UNSIZED &&
          !(e.l.type === 'bin' && ls.mode < LOSSLESS) &&
          !mayHaveUnknownConst(e.l, env)
        ) {
          const lv = evalInContext(e.l, ls.width, ls.signed, env);
          const baseVal = ls.signed ? BigInt.asIntN(ls.width, lv) : lv;
          const powVal = baseVal ** expVal;
          const fitSign = powVal >= 0n ? minZeroSignBits(powVal) : minSignedBits(powVal);
          const fit = ls.signed ? fitSign : powVal === 0n ? 1 : powVal.toString(2).length;
          if (fitSign < 32 && ls.mode < LOSSLESS) {
            return { width: 32, signed: ls.signed, mode: Math.max(mode, UNSIZED) as ConstMode };
          }
          return {
            width: checkWidth(Math.max(32, fit), 'power **'),
            signed: ls.signed,
            mode: ls.mode === UPSIZE ? UPSIZE : LOSSLESS,
          };
        }
        const nextMode = (
          ls.mode >= LOSSLESS ? Math.max(mode, ls.mode) : Math.max(mode, EXPAND)
        ) as ConstMode;
        return { width: maxW, signed: ls.signed, mode: nextMode };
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
        if ((beforeL < EXPAND && m >= EXPAND) || (beforeL < LOSSLESS && m >= LOSSLESS)) {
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
      if ((beforeF < EXPAND && m >= EXPAND) || (beforeF < LOSSLESS && m >= LOSSLESS)) {
        t = sizeConst(e.t, m, env);
        m = Math.max(m, t.mode) as ConstMode;
      }
      if (t.signed !== f.signed && m === LOSSLESS) m = UPSIZE;
      const w = Math.max(t.width, f.width);
      return { width: checkWidth(w, 'conditional ?:'), signed: t.signed && f.signed, mode: m };
    }
    case 'concat': {
      let w = 0;
      for (const p of e.parts) {
        if (p.type === 'repl') {
          const countC = evalConstant(p.count, env);
          const n = countC.signed ? Number(constSignedValue(countC)) : Number(countC.bits);
          if (n === 0) continue;
        }
        w += sizeConst(p, SIZED, env).width;
      }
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
        const cast = sizeSysCast(e.name, e.args[0], env);
        const nextMode = cast.lossless ? (Math.max(mode, LOSSLESS) as ConstMode) : mode;
        return { width: cast.castW, signed: cast.outSigned, mode: nextMode };
      }
      if (e.name === 'clog2' && e.args?.length === 1) {
        sizeConst(e.args[0], SIZED, env);
        return { width: 32, signed: true, mode };
      }
      if (e.name === 'bits') {
        evalBitsSysInEnv(e, env);
        return { width: 32, signed: true, mode };
      }
      if (e.name === 'time') {
        return { width: 64, signed: false, mode };
      }
      if (ARRAY_QUERY_FNS.has(e.name)) {
        evalArrayQueryInEnv(e, env);
        return { width: 32, signed: true, mode };
      }
      if (BIT_VECTOR_FNS.has(e.name) && e.args?.length === 1) {
        sizeConst(e.args[0], SIZED, env);
        return e.name === 'countones'
          ? { width: 32, signed: true, mode }
          : { width: 1, signed: false, mode };
      }
      throw new Error(`unsupported constant system function: $${e.name}`);
    }
    case 'pattern':
      throw new Error("assignment pattern '{...}' requires a target data type context");
    case 'call': {
      const t = constFnReturnType(e.name, env);
      return { width: t.width, signed: t.signed, mode };
    }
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
  if ((beforeL < EXPAND && cm >= EXPAND) || (beforeL < LOSSLESS && cm >= LOSSLESS)) {
    r = sizeConst(right, cm, env);
    cm = Math.max(cm, r.mode) as ConstMode;
  }
  if (l.signed !== r.signed && cm === LOSSLESS) cm = UPSIZE;
  let cw = Math.max(l.width, r.width);
  if (cm === UPSIZE) cw = Math.max(cw, 32);
  if (cm >= EXPAND && cw < 32) cw += 1;
  return { width: cw, signed: l.signed && r.signed };
}

function mayHaveUnknownConst(e: Expr, env: ConstEnv): boolean {
  switch (e.type) {
    case 'str':
      return false;
    case 'cast': {
      const ct = resolveCastTargetInEnv(e.target, env);
      return ct.twoState ? false : mayHaveUnknownConst(e.expr, env);
    }
    case 'num':
      return !!(e.fill === 'x' || e.fill === 'z' || e.xmask || e.zmask || e.wideX || e.wideZ);
    case 'id':
      return !!(env.has(e.name) && lookupParam(e.name, env).c.xbits);
    case 'sel':
      return true;
    case 'un':
      return mayHaveUnknownConst(e.e, env);
    case 'bin':
      if (e.op === '===' || e.op === '!==') return false;
      if (e.op === '==?' || e.op === '!=?') return mayHaveUnknownConst(e.l, env);
      return mayHaveUnknownConst(e.l, env) || mayHaveUnknownConst(e.r, env);
    case 'cond':
      return (
        mayHaveUnknownConst(e.c, env) ||
        mayHaveUnknownConst(e.t, env) ||
        mayHaveUnknownConst(e.f, env)
      );
    case 'concat':
      return e.parts.some((p) => mayHaveUnknownConst(p, env));
    case 'repl':
      return mayHaveUnknownConst(e.count, env) || e.parts.some((p) => mayHaveUnknownConst(p, env));
    case 'sys':
      if (e.name === 'bits' || ARRAY_QUERY_FNS.has(e.name)) return false;
      return !!e.args?.some((a) => mayHaveUnknownConst(a, env));
    case 'call':
      return !!callConstFn(e, env).xbits;
    default:
      return false;
  }
}

function sizeCastEval(
  e: Cast,
  env: ConstEnv,
): {
  tw: number;
  innerW: number;
  innerS: boolean;
  outSigned: boolean;
  twoState: boolean;
} {
  const ct = resolveCastTargetInEnv(e.target, env);
  const innerSz = sizeConst(e.expr, SIZED, env);
  const exprW =
    innerSz.mode === UPSIZE && !isOneBitBooleanConst(e.expr)
      ? Math.max(innerSz.width, 32)
      : innerSz.width;
  return {
    tw: ct.width,
    innerW: Math.max(ct.width, exprW),
    innerS: innerSz.signed,
    outSigned: ct.widthCast ? innerSz.signed : ct.signed,
    twoState: ct.twoState,
  };
}

/** Combined x|z mask of an expression in context `(W, S)` for 4-state `===`/`!==` and parameter selects. */
function evalUnknownMask(e: Expr, W: number, S: boolean, env: ConstEnv): bigint {
  const m = maskConst(W);
  switch (e.type) {
    case 'str':
      return 0n;
    case 'call': {
      const c = callConstFn(e, env);
      return c.xbits ? extendConst(c.xbits, c.width, W, c.signed && S) : 0n;
    }
    case 'cast': {
      const c = sizeCastEval(e, env);
      if (c.twoState) return 0n;
      const ux = evalUnknownMask(e.expr, c.innerW, c.innerS, env) & maskConst(c.tw);
      return extendConst(ux, c.tw, W, c.outSigned && S);
    }
    case 'num': {
      const u = numUnknownBits(e, Math.max(W, e.uwidth ?? e.width));
      if (u === 0n) return 0n;
      const ownW = e.fill ? W : e.unsized ? Math.max(32, e.basedWidth ?? e.uwidth ?? 32) : e.width;
      // IEEE 1364-2005 §3.5.1: an unsized based literal whose leading digit is
      // x or z pads with x or z across wider contexts regardless of signedness (F170).
      const leadXZExtend = !!e.unsized && !e.fromConst && !!e.based && e.based !== 10;
      return extendConst(u, ownW, W, leadXZExtend || (!!e.signed && (S || !!e.unsized)));
    }
    case 'id': {
      const { c } = lookupParam(e.name, env);
      if (!c.xbits) return 0n;
      return extendConst(c.xbits, c.width, W, c.signed && (S || !c.sized));
    }
    case 'sel': {
      const entry = lookupParam(e.name, env);
      const { lo, width } = selectBounds(e.name, e.sel, entry.lsb, env);
      const { x } = sliceParamPlanes(entry.c, lo, width);
      return extendConst(x, width, W, false);
    }
    case 'un': {
      if (isReductionUnaryOp(e.op)) {
        const sub = evalConstant(e.e, env);
        return sub.xbits ? 1n : 0n;
      }
      if (e.op === '~') return evalUnknownMask(e.e, W, S, env) & m;
      if (e.op === '-') return evalUnknownMask(e.e, W, S, env) ? m : 0n;
      return 0n;
    }
    case 'bin': {
      if (e.op === '===' || e.op === '!==') return 0n;
      if (isCmpBinOp(e.op)) {
        const { width: cw, signed: cs } = sizeComparison(e.l, e.r, env);
        const lv = evalInContext(e.l, cw, cs, env);
        const rv = evalInContext(e.r, cw, cs, env);
        const lu = evalUnknownMask(e.l, cw, cs, env);
        const ru = evalUnknownMask(e.r, cw, cs, env);
        return evalCmp4(e.op, { v: lv & ~lu, x: lu }, { v: rv & ~ru, x: ru }, cw, cs).x;
      }
      if (isLogicalBinOp(e.op)) {
        const lc = evalConstant(e.l, env);
        const rc = evalConstant(e.r, env);
        if (e.op === '&&') {
          if (lc.bits === 0n && !lc.xbits) return 0n;
          if (rc.bits === 0n && !rc.xbits) return 0n;
          return lc.xbits || rc.xbits ? 1n : 0n;
        }
        if (lc.bits !== 0n || rc.bits !== 0n) return 0n;
        return lc.xbits || rc.xbits ? 1n : 0n;
      }
      return evalUnknownMask(e.l, W, S, env) || evalUnknownMask(e.r, W, S, env) ? m : 0n;
    }
    case 'cond': {
      const c = evalConstant(e.c, env);
      if (c.bits !== 0n) return evalUnknownMask(e.t, W, S, env);
      if (!c.xbits) return evalUnknownMask(e.f, W, S, env);
      const tu = evalUnknownMask(e.t, W, S, env);
      const fu = evalUnknownMask(e.f, W, S, env);
      const tv = evalInContext(e.t, W, S, env);
      const fv = evalInContext(e.f, W, S, env);
      return (tu | fu | (tv ^ fv)) & m;
    }
    case 'concat': {
      let u = 0n;
      for (const p of e.parts) {
        const ps = sizeConst(p, SIZED, env);
        const pw = ps.mode === UPSIZE ? Math.max(ps.width, 32) : ps.width;
        u = (u << BigInt(pw)) | (evalUnknownMask(p, pw, ps.signed, env) & maskConst(pw));
      }
      return u & m;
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
      return out & m;
    }
    case 'sys': {
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const c = sizeSysCast(e.name, e.args[0], env);
        const ux = evalUnknownMask(e.args[0], c.castW, c.innerS, env);
        return extendConst(ux, c.castW, W, c.outSigned && S);
      }
      if (e.name === 'clog2' && e.args?.length === 1) {
        const sub = evalConstant(e.args[0], env, SIZED);
        return sub.xbits ? m : 0n;
      }
      return 0n;
    }
    default:
      return 0n;
  }
}

export function evalInContext(e: Expr, W: number, S: boolean, env: ConstEnv): bigint {
  const m = maskConst(W);
  switch (e.type) {
    case 'str':
      return evalInContext(strToNum(e.value), W, S, env);
    case 'cast': {
      const c = sizeCastEval(e, env);
      const raw = evalInContext(e.expr, c.innerW, c.innerS, env) & maskConst(c.tw);
      const ux =
        !c.twoState && mayHaveUnknownConst(e.expr, env)
          ? evalUnknownMask(e.expr, c.innerW, c.innerS, env) & maskConst(c.tw)
          : 0n;
      return extendConst(raw & ~ux, c.tw, W, c.outSigned && S);
    }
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
      const { v } = sliceParamPlanes(entry.c, lo, width);
      return extendConst(v, width, W, false);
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
        const needU =
          e.op === '===' ||
          e.op === '!==' ||
          e.op === '==?' ||
          e.op === '!=?' ||
          mayHaveUnknownConst(e.l, env) ||
          mayHaveUnknownConst(e.r, env);
        const lu = needU ? evalUnknownMask(e.l, cw, cs, env) : 0n;
        const ru = needU ? evalUnknownMask(e.r, cw, cs, env) : 0n;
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
        if (p.type === 'repl') {
          const countC = evalConstant(p.count, env);
          const n = countC.signed ? Number(constSignedValue(countC)) : Number(countC.bits);
          if (n === 0) continue;
        }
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
      if (e.name === 'clog2' && e.args?.length === 1) {
        const sub = evalConstant(e.args[0], env, SIZED);
        if (sub.xbits) return 0n;
        const n = BigInt.asUintN(32, BigInt(clog2BigInt(sub.bits & maskConst(sub.width))));
        return extendConst(n, 32, W, S);
      }
      if (e.name === 'bits') {
        const n = BigInt.asUintN(32, BigInt(evalBitsSysInEnv(e, env)));
        return extendConst(n, 32, W, S);
      }
      if (ARRAY_QUERY_FNS.has(e.name)) {
        const n = BigInt.asUintN(32, BigInt(evalArrayQueryInEnv(e, env)));
        return extendConst(n, 32, W, S);
      }
      if (BIT_VECTOR_FNS.has(e.name) && e.args?.length === 1) {
        const sub = evalConstant(e.args[0], env, SIZED);
        const n = bitVectorFn(e.name, sub.bits, sub.xbits ?? 0n, sub.width);
        return e.name === 'countones' ? extendConst(n, 32, W, S) : extendConst(n, 1, W, false);
      }
      throw new Error(`unsupported constant system function: $${e.name}`);
    }
    case 'pattern':
      throw new Error("assignment pattern '{...}' requires a target data type context");
    case 'call': {
      const c = callConstFn(e, env);
      return extendConst(c.bits, c.width, W, c.signed && S);
    }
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
// ---- constant functions (IEEE 1800-2017 13.4.3) ----
//
// A function called in a constant expression is run here, at elaboration, on
// constants: its arguments, its locals and its result are `Constant`s, and each
// expression in it is an ordinary constant expression over them. A function
// that reads or writes anything but its own variables and the parameters in
// scope where it is declared is refused, as is one that does not finish.

const MAX_CONST_FN_STEPS = 1_000_000;
const MAX_CONST_FN_DEPTH = 64;

interface ConstFnVar {
  c: Constant;
  lsb: number;
  twoState: boolean;
}

interface ConstFnRun {
  name: string;
  base: ConstEnv;
  vars: Map<string, ConstFnVar>;
  steps: { n: number };
}

type ConstFnFlow = 'next' | 'break' | 'continue' | 'return';

let constFnDepth = 0;
const constFnResults = new WeakMap<Expr, WeakMap<object, Constant>>();

function lookupConstFn(name: string, env: ConstEnv): { decl: FunctionDecl; env: ConstEnv } {
  const fn = env.resolveFunction?.(name);
  if (!fn) throw new Error(`constant function call is not supported: ${name}`);
  if (fn.decl.isVoid) throw new Error(`a void function has no value in a constant: ${name}`);
  return fn;
}

function constFnPortType(
  p: { dataType?: TypeSpec; range: Range | null; packedDims?: Range[]; signed?: boolean },
  env: ConstEnv,
): ResolvedTypeInfo {
  return p.dataType
    ? resolveTypeSpecInEnv(p.dataType, env)
    : resolveKindAndRange('reg', !!p.signed, p.range, env, p.packedDims);
}

function constFnReturnType(name: string, env: ConstEnv): ResolvedTypeInfo {
  const fn = lookupConstFn(name, env);
  return constFnPortType(
    {
      dataType: fn.decl.retType,
      range: fn.decl.range,
      packedDims: fn.decl.packedDims,
      signed: fn.decl.signed,
    },
    fn.env,
  );
}

function constFnVar(t: ResolvedTypeInfo): ConstFnVar {
  if (t.aggregate) throw new Error('a struct or union variable');
  return {
    // a 4-state variable starts as x, a 2-state one as 0
    c: {
      bits: 0n,
      ...(t.twoState ? {} : { xbits: maskConst(t.width) }),
      width: t.width,
      signed: t.signed,
      sized: true,
    },
    lsb: t.lsb,
    twoState: t.twoState,
  };
}

/** The environment a function's expressions see: its variables over where it was declared. */
function constFnEnv(run: ConstFnRun): ConstEnv {
  const { base, vars } = run;
  // a new object each time: sizes are cached by environment, and the variables change
  return {
    get: (k: string) => {
      const v = vars.get(k);
      return v ? { c: v.c, lsb: v.lsb } : base.get(k);
    },
    has: (k: string) => vars.has(k) || base.has(k),
    resolveType: base.resolveType,
    resolveDims: base.resolveDims,
    resolveFunction: base.resolveFunction,
    get size() {
      return base.size + vars.size;
    },
  } as unknown as ConstEnv;
}

function constFnAssign(run: ConstFnRun, l: LValue, expr: Expr): void {
  if (l.path || l.steps || l.parts || (l.sels && l.sels.length > 0)) {
    throw new Error(`an assignment to anything but a variable, a bit or a part of one`);
  }
  const v = run.vars.get(l.name);
  if (!v) throw new Error(`an assignment to ${l.name}, which is not the function's own`);
  const env = constFnEnv(run);
  const W = v.c.width;
  if (l.sel === null) {
    v.c = storeParam(expr, env, { rangeWidth: W, declSigned: v.c.signed, twoState: v.twoState });
    return;
  }
  if (l.sel.type !== 'bit' && l.sel.type !== 'part') {
    throw new Error('an assignment to an indexed part select');
  }
  const { lo, width } = selectBounds(l.name, l.sel, v.lsb, env);
  const rhs = storeParam(expr, env, { rangeWidth: width, twoState: v.twoState });
  // bits of the select that fall outside the variable are not written
  const lo0 = lo < 0n ? 0n : lo;
  const hi = lo + BigInt(width) < BigInt(W) ? lo + BigInt(width) : BigInt(W);
  if (hi <= lo0) return;
  const hole = ((1n << (hi - lo0)) - 1n) << lo0;
  const place = (x: bigint): bigint => (lo >= 0n ? x << lo : x >> -lo) & hole;
  const xbits = ((v.c.xbits ?? 0n) & ~hole) | place(rhs.xbits ?? 0n);
  const bits = (v.c.bits & ~hole) | place(rhs.bits);
  v.c = { bits, ...(xbits ? { xbits } : {}), width: W, signed: v.c.signed, sized: true };
}

function constFnTrue(run: ConstFnRun, e: Expr): boolean {
  // an x or z bit is not a 1: a condition that is all x and 0 is not taken
  return evalConstant(e, constFnEnv(run)).bits !== 0n;
}

function constFnExec(run: ConstFnRun, s: Stmt | null): ConstFnFlow {
  if (s === null) return 'next';
  if (++run.steps.n > MAX_CONST_FN_STEPS) {
    throw new Error(`did not finish in ${MAX_CONST_FN_STEPS} steps`);
  }
  switch (s.type) {
    case 'block': {
      const shadowed: [string, ConstFnVar | undefined][] = [];
      try {
        for (const d of s.decls ?? []) {
          if (d.type !== 'decl' || d.kind === null || d.kind === 'enum' || d.enum) {
            throw new Error('a declaration that is not a plain variable');
          }
          const env = constFnEnv(run);
          const t = d.dataType
            ? resolveTypeSpecInEnv(d.dataType, env)
            : resolveKindAndRange(d.kind, !!d.signed, d.range, env, d.packedDims);
          d.names.forEach((name, i) => {
            if (d.dims?.[i] || d.mdims?.[i]) throw new Error(`an array (${name})`);
            shadowed.push([name, run.vars.get(name)]);
            run.vars.set(name, constFnVar(t));
            const init = d.inits?.find((x) => x.name === name)?.init;
            if (init) constFnAssign(run, { name, sel: null }, init);
          });
        }
        for (const st of s.stmts) {
          const flow = constFnExec(run, st);
          if (flow !== 'next') return flow;
        }
        return 'next';
      } finally {
        for (const [name, was] of shadowed.reverse()) {
          if (was) run.vars.set(name, was);
          else run.vars.delete(name);
        }
      }
    }
    case 'ba':
      constFnAssign(run, s.lv, s.expr);
      return 'next';
    case 'if':
      return constFnExec(run, constFnTrue(run, s.cond) ? s.then : s.else);
    case 'case': {
      if (s.kind !== 'case') throw new Error(`a ${s.kind} statement`);
      let dflt: Stmt | null = null;
      for (const item of s.items) {
        if (item.exprs === null) {
          dflt = item.body;
          continue;
        }
        for (const ex of item.exprs) {
          if (constFnTrue(run, { type: 'bin', op: '===', l: s.subject, r: ex })) {
            return constFnExec(run, item.body);
          }
        }
      }
      return constFnExec(run, dflt);
    }
    case 'for': {
      constFnAssign(run, s.init.lv, s.init.expr);
      while (constFnTrue(run, s.cond)) {
        const flow = constFnExec(run, s.body);
        if (flow === 'return') return flow;
        if (flow === 'break') break;
        for (const pre of s.stepPre ?? []) constFnExec(run, pre);
        constFnAssign(run, s.step.lv, s.step.expr);
      }
      return 'next';
    }
    case 'while': {
      while (constFnTrue(run, s.cond)) {
        const flow = constFnExec(run, s.body);
        if (flow === 'return') return flow;
        if (flow === 'break') break;
      }
      return 'next';
    }
    case 'dowhile': {
      do {
        const flow = constFnExec(run, s.body);
        if (flow === 'return') return flow;
        if (flow === 'break') break;
      } while (constFnTrue(run, s.cond));
      return 'next';
    }
    case 'repeat': {
      const n = evalConstant(s.count, constFnEnv(run));
      // an unknown or negative count runs the body no times
      const times = n.xbits ? 0n : constSignedValue(n);
      for (let i = 0n; i < times; i++) {
        const flow = constFnExec(run, s.body);
        if (flow === 'return') return flow;
        if (flow === 'break') break;
      }
      return 'next';
    }
    case 'break':
      return 'break';
    case 'continue':
      return 'continue';
    case 'return':
      if (s.expr) constFnAssign(run, { name: run.name, sel: null }, s.expr);
      return 'return';
    case 'syscall':
      // system tasks in a constant function are ignored (13.4.3)
      return 'next';
    default:
      throw new Error(`a ${s.type === 'nba' ? 'nonblocking assignment' : s.type + ' statement'}`);
  }
}

/**
 * A call's arguments in the order the routine declares them. Arguments passed by
 * name (`f(.b(20), .a(5))`, IEEE 1800-2017 13.5.4) are moved to their formal's
 * position; a formal that is given none is marked omitted, so its default applies.
 * Positional arguments come first. A call with no named argument is returned as is.
 */
export function orderCallArgs(
  what: string,
  formals: readonly string[],
  call: { args: Expr[]; omitted?: boolean[]; argNames?: (string | null)[] },
): { args: Expr[]; omitted?: boolean[] } {
  const names = call.argNames;
  if (!names || !names.some((n) => n !== null)) return call;
  const blank: Expr = { type: 'num', width: 1, value: 0 };
  const args: Expr[] = formals.map(() => blank);
  const omitted: boolean[] = formals.map(() => true);
  const given = new Set<number>();
  let named = false;
  call.args.forEach((arg, i) => {
    const name = names[i];
    let slot = i;
    if (name === null) {
      if (named) {
        throw new Error(`${what}: a positional argument follows a named one`);
      }
      if (i >= formals.length) {
        throw new Error(`${what} takes ${formals.length} arguments, not ${call.args.length}`);
      }
    } else {
      named = true;
      slot = formals.indexOf(name);
      if (slot < 0) throw new Error(`${what} has no argument named '${name}'`);
    }
    if (given.has(slot)) {
      throw new Error(`${what}: argument '${formals[slot]}' is given twice`);
    }
    given.add(slot);
    if (!call.omitted?.[i]) {
      args[slot] = arg;
      omitted[slot] = false;
    }
  });
  return { args, omitted };
}

function runConstFn(e: Extract<Expr, { type: 'call' }>, env: ConstEnv): Constant {
  const fn = lookupConstFn(e.name, env);
  const { decl } = fn;
  const call = orderCallArgs(
    `function ${e.name}`,
    decl.inputs.map((inp) => inp.name),
    e,
  );
  if (call.args.length > decl.inputs.length) {
    throw new Error(`${e.name} takes ${decl.inputs.length} arguments, not ${e.args.length}`);
  }
  if (constFnDepth >= MAX_CONST_FN_DEPTH) {
    throw new Error(
      `constant function ${e.name} calls itself more than ${MAX_CONST_FN_DEPTH} deep`,
    );
  }
  const vars = new Map<string, ConstFnVar>();
  decl.inputs.forEach((inp, i) => {
    const v = constFnVar(constFnPortType(inp, fn.env));
    const arg = call.omitted?.[i] ? undefined : (call.args[i] as Expr | undefined | null);
    const from = arg ?? inp.defaultExpr;
    if (!from) throw new Error(`${e.name}: no value for argument ${inp.name}`);
    // an argument is read where the call is written, a default where the function is
    v.c = storeParam(from, arg ? env : fn.env, {
      rangeWidth: v.c.width,
      declSigned: v.c.signed,
      twoState: v.twoState,
    });
    vars.set(inp.name, v);
  });
  const ret = constFnVar(constFnReturnType(e.name, env));
  vars.set(decl.name, ret);
  const run: ConstFnRun = { name: decl.name, base: fn.env, vars, steps: { n: 0 } };
  constFnDepth++;
  try {
    constFnExec(run, decl.body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith('constant function ')) throw err;
    throw new Error(`constant function ${e.name} cannot be run at elaboration: ${msg}`);
  } finally {
    constFnDepth--;
  }
  return vars.get(decl.name)!.c;
}

/** The value of a constant function call, run once for each expression and environment. */
function callConstFn(e: Extract<Expr, { type: 'call' }>, env: ConstEnv): Constant {
  const key = env as unknown as object;
  let byEnv = constFnResults.get(e);
  if (!byEnv) constFnResults.set(e, (byEnv = new WeakMap()));
  let c = byEnv.get(key);
  if (!c) byEnv.set(key, (c = runConstFn(e, env)));
  return c;
}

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
  const xbits = mayHaveUnknownConst(e, env) ? evalUnknownMask(e, width, sz.signed, env) : 0n;
  const bits = evalInContext(e, width, sz.signed, env) & ~xbits;
  return {
    bits,
    ...(xbits ? { xbits } : {}),
    width,
    signed: sz.signed,
    sized: sz.mode < LOSSLESS,
    mode: sz.mode,
  };
}

/**
 * Evaluate and store a parameter (or enum constant) according to its declaration:
 *
 * - Ranged or explicitly typed (`rangeWidth !== null`): start at `SIZED`, evaluate
 *   at `max(rangeWidth, expr.width)` using the expression's own signedness, cut
 *   to `rangeWidth`, take `signed` from the declaration, mark `sized = true`.
 *   If `twoState` is true, unknown `x`/`z` bits fold to 0.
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
  opts: { rangeWidth?: number | null; declSigned?: boolean; twoState?: boolean } = {},
): Constant {
  const rangeWidth = opts.rangeWidth ?? null;
  const declSigned = !!opts.declSigned;
  const twoState = !!opts.twoState;
  if (rangeWidth !== null) {
    checkWidth(rangeWidth, 'parameter range');
    const sz = sizeConst(e, SIZED, env);
    const exprW = sz.mode === UPSIZE ? Math.max(sz.width, 32) : sz.width;
    const evalW = Math.max(rangeWidth, exprW);
    const m = maskConst(rangeWidth);
    const rawX = mayHaveUnknownConst(e, env) ? evalUnknownMask(e, evalW, sz.signed, env) & m : 0n;
    const xbits = twoState ? 0n : rawX;
    const bits = evalInContext(e, evalW, sz.signed, env) & m & ~rawX;
    return {
      bits,
      ...(xbits ? { xbits } : {}),
      width: rangeWidth,
      signed: declSigned,
      sized: true,
    };
  }
  const r = evalConstant(e, env, EXPAND);
  let width = r.width;
  let bits = r.bits;
  let xbits = twoState ? 0n : (r.xbits ?? 0n);
  let sized = true;
  const finalSigned = declSigned ? true : r.signed;
  if (r.mode >= LOSSLESS) {
    if (xbits === 0n) {
      const t = trimLosslessValue(bits, width, r.signed, finalSigned);
      bits = t.bits;
      width = t.width;
    } else {
      const ext = extendPlanesConst(bits, xbits, width, Math.max(width, 32), finalSigned);
      bits = ext.v;
      xbits = ext.x;
      width = Math.max(width, 32);
    }
    sized = false;
  }
  return {
    bits,
    ...(xbits ? { xbits } : {}),
    width,
    signed: finalSigned,
    sized,
  };
}

function substRangeList(ranges: Range[] | undefined, env: ConstEnv): Range[] | undefined {
  if (!ranges) return undefined;
  return ranges.map((r) => ({
    msb: substConstExpr(r.msb, env),
    lsb: substConstExpr(r.lsb, env),
  }));
}

export function substConstTypeSpec(spec: TypeSpec, env: ConstEnv): TypeSpec {
  if (env.size === 0 && !env.resolveType) return spec;
  if (spec.t === 'struct' || spec.t === 'union') {
    const packedDims = substRangeList(spec.packedDims, env);
    return {
      t: spec.t,
      signed: spec.signed,
      members: spec.members.map((m) => ({
        spec: substConstTypeSpec(m.spec, env),
        names: [...m.names],
      })),
      ...(packedDims ? { packedDims } : {}),
    };
  }
  if (spec.t === 'net') {
    const packedDims = substRangeList(spec.packedDims, env);
    return {
      ...spec,
      range: spec.range
        ? {
            msb: substConstExpr(spec.range.msb, env),
            lsb: substConstExpr(spec.range.lsb, env),
          }
        : null,
      ...(packedDims ? { packedDims } : {}),
    };
  }
  if (spec.t === 'enum') {
    return {
      t: 'enum',
      base: spec.base
        ? {
            ...spec.base,
            range: spec.base.range
              ? {
                  msb: substConstExpr(spec.base.range.msb, env),
                  lsb: substConstExpr(spec.base.range.lsb, env),
                }
              : null,
            ...(spec.base.packedDims
              ? { packedDims: substRangeList(spec.base.packedDims, env) }
              : {}),
          }
        : null,
      members: spec.members.map((m) => ({
        name: m.name,
        value: m.value ? substConstExpr(m.value, env) : null,
      })),
    };
  }
  if (spec.t === 'ref') {
    const resolved = env.resolveType?.(spec.name);
    const range = spec.range
      ? {
          msb: substConstExpr(spec.range.msb, env),
          lsb: substConstExpr(spec.range.lsb, env),
        }
      : undefined;
    const packedDims = substRangeList(spec.packedDims, env);
    if (resolved) {
      const out: TypeSpec & { _resolved?: ResolvedTypeInfo } = {
        t: 'ref',
        name: spec.name,
        ...(range ? { range } : {}),
        ...(packedDims ? { packedDims } : {}),
      };
      out._resolved = resolved;
      return out;
    }
    return {
      ...spec,
      ...(range ? { range } : {}),
      ...(packedDims ? { packedDims } : {}),
    };
  }
  return spec;
}

/**
 * Substitute known constant parameters from `env` into an expression AST as
 * typed `Num` nodes preserving `{ bits, width, signed, sized }` (used when
 * preparing an override expression in a parent scope for evaluation in a child
 * module's declaration context).
 */
export function substConstExpr(e: Expr, env: ConstEnv): Expr {
  if (env.size === 0 && !env.resolveType && !env.resolveDims) return e;
  switch (e.type) {
    case 'str':
      return strToNum(e.value);
    case 'cast': {
      const ct = resolveCastTargetInEnv(e.target, env);
      return {
        type: 'cast',
        target: {
          kind: 'resolved',
          width: ct.width,
          signed: ct.signed,
          twoState: ct.twoState,
          ...(ct.widthCast ? { widthCast: true } : {}),
        },
        expr: substConstExpr(e.expr, env),
      };
    }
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
    case 'sys': {
      if (e.name === 'bits' || ARRAY_QUERY_FNS.has(e.name)) {
        return constToNum(evalConstant(e, env, SIZED));
      }
      return e.args ? { ...e, args: e.args.map((a) => substConstExpr(a, env)) } : e;
    }
    case 'pattern':
      return {
        type: 'pattern',
        ...(e.repeat ? { repeat: substConstExpr(e.repeat, env) } : {}),
        // a key is a member name or an index, read where the target is known
        ...(e.keys ? { keys: e.keys } : {}),
        items: e.items.map((it) => substConstExpr(it, env)),
      };
    case 'call':
      return { ...e, args: e.args.map((a) => substConstExpr(a, env)) };
    default: {
      const _exhaustive: never = e;
      return _exhaustive;
    }
  }
}

/** Interpret a constant as a signed vector/array/genvar integer position (F154). */
export function constPosition(c: Pick<Constant, 'bits' | 'xbits' | 'width' | 'signed'>): number {
  if (c.xbits) throw new Error('constant index or bound is unknown (x/z)');
  const v =
    c.signed || c.width >= 32 ? BigInt.asIntN(c.width, c.bits) : c.bits & maskConst(c.width);
  return Number(v);
}

export function isPure2StateConst(e: Expr): boolean {
  switch (e.type) {
    case 'str':
      return true;
    case 'cast':
      return e.target.kind === 'resolved' && isPure2StateConst(e.expr);
    case 'num':
      if (e.fill === 'x' || e.fill === 'z') return false;
      return !e.xmask && !e.zmask && !e.wideX && !e.wideZ;
    case 'un':
      return isPure2StateConst(e.e);
    case 'bin':
      if (e.op === '===' || e.op === '!==') {
        return isPureConstAllowXZ(e.l) && isPureConstAllowXZ(e.r);
      }
      if (e.op === '==?' || e.op === '!=?') {
        return isPure2StateConst(e.l) && isPureConstAllowXZ(e.r);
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
        (e.name === 'signed' || e.name === 'unsigned' || e.name === 'clog2') &&
        e.args?.length === 1 &&
        isPure2StateConst(e.args[0])
      );
    default:
      return false;
  }
}

export function isPureConstAllowXZ(e: Expr): boolean {
  switch (e.type) {
    case 'str':
      return true;
    case 'cast':
      return e.target.kind === 'resolved' && isPureConstAllowXZ(e.expr);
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
        (e.name === 'signed' || e.name === 'unsigned' || e.name === 'clog2') &&
        e.args?.length === 1 &&
        isPureConstAllowXZ(e.args[0])
      );
    default:
      return false;
  }
}

/** Evaluate both value and unknown planes of a constant expression (allowing x/z/?) in `(W, S)`. */
export function evalConstPlanesInContext(
  e: Expr,
  W: number,
  S: boolean,
  env: ConstEnv = new Map(),
): { v: bigint; x: bigint } {
  const m = maskConst(W);
  const x = evalUnknownMask(e, W, S, env) & m;
  const v = evalInContext(e, W, S, env) & m & ~x;
  return { v, x };
}

/**
 * Evaluate an already-elaborated pure 2-state constant expression for
 * `$display` / `$monitor`, or return `null` if it reads any runtime signal,
 * function, or x/z value.
 */
function foldConstConds(e: Expr): Expr {
  switch (e.type) {
    case 'cast': {
      const sub = foldConstConds(e.expr);
      return sub === e.expr ? e : { ...e, expr: sub };
    }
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
      if (
        (e.name === 'signed' || e.name === 'unsigned' || e.name === 'clog2') &&
        e.args?.length === 1
      ) {
        const arg = foldConstConds(e.args[0]);
        return arg === e.args[0] ? e : { ...e, args: [arg] };
      }
      return e;
    default:
      return e;
  }
}

const SHIFT_SPINE_OPS = new Set(['+', '-', '*', '/', '%', '&', '|', '^', '^~', '~^']);

/**
 * Replace, along the operands that share the expression's width, each shift
 * whose constant count is at least that width by a zero. Icarus 13.0
 * (PEBShift::elaborate_expr_leaf) elaborates such a shift as a constant 0,
 * whatever its left operand, except an arithmetic right shift of a signed
 * value, which copies the sign bit. What is left may then be a constant.
 */
function foldWholeShifts(e: Expr, w: number, signed: boolean): Expr {
  switch (e.type) {
    case 'un': {
      if (e.op !== '-' && e.op !== '~') return e;
      const sub = foldWholeShifts(e.e, w, signed);
      return sub === e.e ? e : { ...e, e: sub };
    }
    case 'bin': {
      if (e.op === '<<' || e.op === '<<<' || e.op === '>>' || e.op === '>>>') {
        if (isPure2StateConst(e.r) && !(e.op === '>>>' && signed)) {
          const count = evalConstant(e.r, new Map());
          if (!count.xbits && count.bits >= BigInt(w)) {
            return { type: 'num', width: 1, value: 0 };
          }
        }
        const l = foldWholeShifts(e.l, w, signed);
        return l === e.l ? e : { ...e, l };
      }
      if (!SHIFT_SPINE_OPS.has(e.op)) return e;
      const l = foldWholeShifts(e.l, w, signed);
      const r = foldWholeShifts(e.r, w, signed);
      return l === e.l && r === e.r ? e : { ...e, l, r };
    }
    case 'cond': {
      const t = foldWholeShifts(e.t, w, signed);
      const f = foldWholeShifts(e.f, w, signed);
      return t === e.t && f === e.f ? e : { ...e, t, f };
    }
    default:
      return e;
  }
}

/**
 * Fold constant-condition ternaries inside a `$display` expression.
 * - If folding reduces to a bare substituted parameter (`fromConst`), format it
 *   using the parameter's own width and signedness even when the dead branch
 *   was a runtime signal (F177).
 * - If `lossless` is true (the expression sized to LOSSLESS or above) and `w`
 *   is over 32, a shift by at least `w` bits is a constant zero; if that
 *   leaves a constant, it is trimmed like any other.
 * - If `hasLossless` is true and folding eliminates all runtime signals leaving
 *   a pure 2-state constant, evaluate it in `(w, signed)` and trim to its
 *   minimal signed / zero-sign width (matching Icarus 13.0).
 */
export function evalFoldedLosslessDisplay(
  e: Expr,
  w: number,
  signed: boolean,
  hasLossless = true,
  lossless = false,
): Constant | null {
  const folded = foldConstConds(e);
  if (lossless && w > 32) {
    // Icarus trims a constant only in a lossless context and above 32 bits;
    // elsewhere this fold changes nothing that is printed
    const whole = foldWholeShifts(folded, w, signed);
    if (whole !== folded && isPure2StateConst(whole)) {
      return trimToFit(evalInContext(whole, w, signed, new Map()), w, signed);
    }
  }
  if (folded === e || !isPure2StateConst(folded)) return null;
  if (folded.type === 'num' && folded.fromConst) {
    return evalDisplayConstant(folded);
  }
  if (!hasLossless && !carriesLosslessValue(folded, new Map())) return null;
  // Icarus trims a constant only above 32 bits (elab_sys_task_arg)
  if (w <= 32) return null;
  return trimToFit(evalInContext(folded, w, signed, new Map()), w, signed);
}

/** `raw`, a `w`-bit value, in the fewest bits that hold it with its sign. */
function trimToFit(raw: bigint, w: number, signed: boolean): Constant {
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
  const r = evalConstant(e, new Map(), SIZED);
  if (r.mode >= LOSSLESS && r.width > 32 && e.type !== 'num') {
    // Compound >32-bit LOSSLESS constant expressions in $display trim to their
    // minimal signed / zero-sign representation without the 32-bit floor.
    const fit = r.signed
      ? Math.min(r.width, minSignedBits(BigInt.asIntN(r.width, r.bits)))
      : Math.min(r.width, minZeroSignBits(r.bits));
    const bits = r.signed
      ? BigInt.asUintN(fit, BigInt.asIntN(r.width, r.bits))
      : r.bits & maskConst(fit);
    return { bits: r.bits === bits ? bits : bits, width: fit, signed: r.signed, sized: r.sized };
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
