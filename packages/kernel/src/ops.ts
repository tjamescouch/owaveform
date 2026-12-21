/*
 * Single operator semantics table on BigInt 4-state dual planes (D24, Phase 4).
 *
 * Every unary and binary Verilog/SystemVerilog operator accepted by
 * `@owaveform/grammar` is defined in one place here over `VXB = { v, x }`
 * (with `v` masked to `W` bits and `0` wherever `x` is `1`). Two-state BigInt
 * evaluation (`constant.ts`, `packages/synth` `constFold`) delegates directly
 * to the same functions with `x = 0n`.
 *
 * The fast 32-bit number paths (`eval.ts` `evalExpr`/`eval4` and `compile.ts`
 * `exprSrc`) are retained for simulation throughput and verified against this
 * table exhaustively at 1–4 bits and randomly at 31, 32, and 33 bits in
 * `packages/kernel/test/ops.test.ts`.
 */

/** Four-state BigInt planes: value bits are 0 wherever x is 1. */
export interface VXB {
  v: bigint;
  x: bigint;
}

export const CONTEXT_UNARY_OPS = ['~', '-'] as const;
export const REDUCTION_UNARY_OPS = ['!', '&', '~&', '|', '~|', '^', '~^', '^~'] as const;
export const ALL_UNARY_OPS = [...CONTEXT_UNARY_OPS, ...REDUCTION_UNARY_OPS] as const;

export const LOGICAL_BIN_OPS = ['&&', '||'] as const;
export const CMP_BIN_OPS = ['==', '!=', '===', '!==', '==?', '!=?', '<', '>', '<=', '>='] as const;
export const SHIFT_BIN_OPS = ['<<', '<<<', '>>', '>>>'] as const;
export const POWER_BIN_OPS = ['**'] as const;
export const ARITH_BIT_BIN_OPS = ['&', '|', '^', '^~', '~^', '+', '-', '*', '/', '%'] as const;
export const ALL_BINARY_OPS = [
  ...LOGICAL_BIN_OPS,
  ...CMP_BIN_OPS,
  ...SHIFT_BIN_OPS,
  ...POWER_BIN_OPS,
  ...ARITH_BIT_BIN_OPS,
] as const;

export type ContextUnaryOp = (typeof CONTEXT_UNARY_OPS)[number];
export type ReductionUnaryOp = (typeof REDUCTION_UNARY_OPS)[number];
export type UnaryOp = (typeof ALL_UNARY_OPS)[number];

export type LogicalBinOp = (typeof LOGICAL_BIN_OPS)[number];
export type CmpBinOp = (typeof CMP_BIN_OPS)[number];
export type ShiftBinOp = (typeof SHIFT_BIN_OPS)[number];
export type PowerBinOp = (typeof POWER_BIN_OPS)[number];
export type ArithBitBinOp = (typeof ARITH_BIT_BIN_OPS)[number];
export type BinaryOp = (typeof ALL_BINARY_OPS)[number];

export const maskB = (w: number): bigint => (w <= 0 ? 0n : (1n << BigInt(w)) - 1n);

const toSignedB = (v: bigint, w: number): bigint => BigInt.asIntN(w, v);
const bool4 = (b: boolean): VXB => ({ v: b ? 1n : 0n, x: 0n });
const X1: VXB = { v: 0n, x: 1n };
const ZERO4: VXB = { v: 0n, x: 0n };
const not1 = (r: VXB): VXB => (r.x ? r : bool4(r.v === 0n));

export function parityB(v: bigint): boolean {
  let p = false;
  for (let t = v; t > 0n; t &= t - 1n) p = !p;
  return p;
}

/** Three-valued truth of a self-determined operand: true, false, or null (unknown). */
export function truthB(r: VXB): boolean | null {
  return r.v !== 0n ? true : r.x !== 0n ? null : false;
}

/** Four-state logical equality (IEEE 1364 §5.1.8): null when only unknown bits could differ. */
function equalB(l: VXB, r: VXB): boolean | null {
  if ((l.v ^ r.v) & ~l.x & ~r.x) return false;
  return l.x | r.x ? null : true;
}

/** SystemVerilog 4-state wildcard equality (IEEE 1800 §11.4.6): RHS x/z/? bits are don't-cares. */
function wildEqualB(l: VXB, r: VXB): boolean | null {
  const care = ~r.x;
  if ((l.v ^ r.v) & ~l.x & care) return false;
  return l.x & care ? null : true;
}

export function isReductionUnaryOp(op: string): op is ReductionUnaryOp {
  return (REDUCTION_UNARY_OPS as readonly string[]).includes(op);
}

export function isUnaryOp(op: string): op is UnaryOp {
  return (ALL_UNARY_OPS as readonly string[]).includes(op);
}

export function isLogicalBinOp(op: string): op is LogicalBinOp {
  return (LOGICAL_BIN_OPS as readonly string[]).includes(op);
}

export function isCmpBinOp(op: string): op is CmpBinOp {
  return (CMP_BIN_OPS as readonly string[]).includes(op);
}

export function isShiftBinOp(op: string): op is ShiftBinOp {
  return (SHIFT_BIN_OPS as readonly string[]).includes(op);
}

export function isPowerBinOp(op: string): op is PowerBinOp {
  return (POWER_BIN_OPS as readonly string[]).includes(op);
}

export function isArithBitBinOp(op: string): op is ArithBitBinOp {
  return (ARITH_BIT_BIN_OPS as readonly string[]).includes(op);
}

export function isBinaryOp(op: string): op is BinaryOp {
  return (ALL_BINARY_OPS as readonly string[]).includes(op);
}

/**
 * Evaluate a unary operator in 4-state BigInt planes.
 * For `~` and `-`, `W` is the context width; for `!` and reductions, `W` is
 * the operand's self-determined width and the returned plane is 1 bit wide.
 */
export function evalUnary4(op: UnaryOp, a0: VXB, W: number): VXB {
  const m = maskB(W);
  const a: VXB = { v: a0.v & m & ~a0.x, x: a0.x & m };
  switch (op) {
    case '~':
      return { v: ~a.v & ~a.x & m, x: a.x };
    case '-':
      return a.x ? { v: 0n, x: m } : { v: -a.v & m, x: 0n };
    case '!':
    case '~|':
      return not1(a.v ? bool4(true) : a.x ? X1 : ZERO4);
    case '|':
      return a.v ? bool4(true) : a.x ? X1 : ZERO4;
    case '&':
      return ~a.v & ~a.x & m ? ZERO4 : a.x ? X1 : bool4(true);
    case '~&':
      return not1(~a.v & ~a.x & m ? ZERO4 : a.x ? X1 : bool4(true));
    case '^':
      return a.x ? X1 : bool4(parityB(a.v));
    case '~^':
    case '^~':
      return not1(a.x ? X1 : bool4(parityB(a.v)));
    default: {
      const _exhaustive: never = op;
      throw new Error(`unknown unary operator: ${String(_exhaustive)}`);
    }
  }
}

/** Short-circuiting 4-state logical `&&` / `||` (1-bit result). */
export function evalLogical4(op: LogicalBinOp, l: VXB, evalR: () => VXB): VXB {
  switch (op) {
    case '&&':
    case '||': {
      const stop = op === '||';
      const lt = truthB(l);
      if (lt === stop) return bool4(stop);
      const rt = truthB(evalR());
      if (rt === stop) return bool4(stop);
      return lt === null || rt === null ? X1 : bool4(!stop);
    }
    default: {
      const _exhaustive: never = op;
      throw new Error(`unknown logical operator: ${String(_exhaustive)}`);
    }
  }
}

/** Four-state comparison / equality at common operand context `(cw, cs)` (1-bit result). */
export function evalCmp4(op: CmpBinOp, l0: VXB, r0: VXB, cw: number, cs: boolean): VXB {
  const m = maskB(cw);
  const l: VXB = { v: l0.v & m & ~l0.x, x: l0.x & m };
  const r: VXB = { v: r0.v & m & ~r0.x, x: r0.x & m };
  switch (op) {
    case '===':
      return bool4(l.v === r.v && l.x === r.x);
    case '!==':
      return bool4(l.v !== r.v || l.x !== r.x);
    case '==':
    case '!=': {
      const q = equalB(l, r);
      return q === null ? X1 : bool4(q === (op === '=='));
    }
    case '==?':
    case '!=?': {
      const q = wildEqualB(l, r);
      return q === null ? X1 : bool4(q === (op === '==?'));
    }
    case '<':
    case '>':
    case '<=':
    case '>=': {
      if (l.x | r.x) return X1;
      const a = cs ? toSignedB(l.v, cw) : l.v;
      const b = cs ? toSignedB(r.v, cw) : r.v;
      const ok = op === '<' ? a < b : op === '>' ? a > b : op === '<=' ? a <= b : a >= b;
      return bool4(ok);
    }
    default: {
      const _exhaustive: never = op;
      throw new Error(`unknown comparison operator: ${String(_exhaustive)}`);
    }
  }
}

/** Four-state shift at context `(W, sx)`; `count` is self-determined and unsigned. */
export function evalShift4(op: ShiftBinOp, l0: VXB, count: VXB, W: number, sx: boolean): VXB {
  const m = maskB(W);
  if (count.x) return { v: 0n, x: m };
  const l: VXB = { v: l0.v & m & ~l0.x, x: l0.x & m };
  const n = count.v >= BigInt(W) ? BigInt(W) : count.v;
  switch (op) {
    case '<<':
    case '<<<':
      return { v: (l.v << n) & m, x: (l.x << n) & m };
    case '>>':
      return { v: l.v >> n, x: l.x >> n };
    case '>>>':
      if (sx) {
        return { v: (toSignedB(l.v, W) >> n) & m, x: (toSignedB(l.x, W) >> n) & m };
      }
      return { v: l.v >> n, x: l.x >> n };
    default: {
      const _exhaustive: never = op;
      throw new Error(`unknown shift operator: ${String(_exhaustive)}`);
    }
  }
}

/**
 * Four-state integer power `base ** exp` (IEEE 1364-2005 §5.1.5 / Table 5-6).
 * Context width `W` and `baseSigned` apply to the left operand; `exp` is
 * self-determined at `(expW, expSigned)`.
 */
export function evalPow4(
  base0: VXB,
  exp0: VXB,
  W: number,
  baseSigned: boolean,
  expSigned: boolean,
  expW: number,
): VXB {
  const m = maskB(W);
  const em = maskB(expW);
  const bx = base0.x & m;
  const ex = exp0.x & em;
  if (bx !== 0n || ex !== 0n) return { v: 0n, x: m };
  const bv = base0.v & m;
  const ev = exp0.v & em;
  const b = baseSigned ? toSignedB(bv, W) : bv;
  const e = expSigned ? toSignedB(ev, expW) : ev;
  if (e === 0n) return { v: 1n & m, x: 0n };
  if (e < 0n) {
    if (b === 0n) return { v: 0n, x: m };
    if (b === 1n) return { v: 1n & m, x: 0n };
    if (b === -1n) return { v: ((e & 1n) !== 0n ? -1n : 1n) & m, x: 0n };
    return ZERO4;
  }
  // Modular binary exponentiation mod 2^W handles arbitrarily large exponents in O(log e)
  let res = 1n & m;
  let cur = bv;
  let k = e;
  while (k > 0n) {
    if (k & 1n) res = (res * cur) & m;
    k >>= 1n;
    if (k > 0n) cur = (cur * cur) & m;
  }
  return { v: res, x: 0n };
}

/** Four-state context-width bitwise and arithmetic binary operators at `(W, sx)`. */
export function evalArithBit4(op: ArithBitBinOp, l0: VXB, r0: VXB, W: number, sx: boolean): VXB {
  const m = maskB(W);
  const l: VXB = { v: l0.v & m & ~l0.x, x: l0.x & m };
  const r: VXB = { v: r0.v & m & ~r0.x, x: r0.x & m };
  const x = l.x | r.x;
  switch (op) {
    case '&':
      return { v: l.v & r.v, x: x & (l.v | l.x) & (r.v | r.x) };
    case '|':
      return { v: l.v | r.v, x: x & ~(l.v | r.v) };
    case '^':
      return { v: (l.v ^ r.v) & ~x, x };
    case '^~':
    case '~^':
      return { v: ~(l.v ^ r.v) & ~x & m, x };
    case '+':
      return x ? { v: 0n, x: m } : { v: (l.v + r.v) & m, x: 0n };
    case '-':
      return x ? { v: 0n, x: m } : { v: (l.v - r.v) & m, x: 0n };
    case '*':
      return x ? { v: 0n, x: m } : { v: (l.v * r.v) & m, x: 0n };
    case '/':
    case '%': {
      if (x) return { v: 0n, x: m };
      // Documented SEMANTICS.md deviation: division/modulo by zero yields 0
      if (r.v === 0n) return ZERO4;
      const a = sx ? toSignedB(l.v, W) : l.v;
      const b = sx ? toSignedB(r.v, W) : r.v;
      return { v: (op === '/' ? a / b : a % b) & m, x: 0n };
    }
    default: {
      const _exhaustive: never = op;
      throw new Error(`unknown binary operator: ${String(_exhaustive)}`);
    }
  }
}

// ---- Two-state projections (delegating directly to the 4-state table) ----

export function evalUnary2(op: UnaryOp, v: bigint, W: number): bigint {
  return evalUnary4(op, { v, x: 0n }, W).v;
}

export function evalLogical2(op: LogicalBinOp, lv: bigint, rv: bigint): bigint {
  return evalLogical4(op, { v: lv, x: 0n }, () => ({ v: rv, x: 0n })).v;
}

export function evalCmp2(
  op: CmpBinOp,
  lv: bigint,
  rv: bigint,
  cw: number,
  cs: boolean,
  lx = 0n,
  rx = 0n,
): bigint {
  return evalCmp4(op, { v: lv & ~lx, x: lx }, { v: rv & ~rx, x: rx }, cw, cs).v;
}

export function evalShift2(
  op: ShiftBinOp,
  lv: bigint,
  count: bigint,
  W: number,
  sx: boolean,
): bigint {
  return evalShift4(op, { v: lv, x: 0n }, { v: count, x: 0n }, W, sx).v;
}

export function evalPow2(
  base: bigint,
  exp: bigint,
  W: number,
  baseSigned: boolean,
  expSigned: boolean,
  expW: number,
): bigint {
  return evalPow4({ v: base, x: 0n }, { v: exp, x: 0n }, W, baseSigned, expSigned, expW).v;
}

export function evalArithBit2(
  op: ArithBitBinOp,
  lv: bigint,
  rv: bigint,
  W: number,
  sx: boolean,
): bigint {
  return evalArithBit4(op, { v: lv, x: 0n }, { v: rv, x: 0n }, W, sx).v;
}
