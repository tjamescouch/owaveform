/*
 * Four-state evaluation past 32 bits (D22).
 *
 * eval.ts keeps both planes of a value in JS numbers, which is fast and stops
 * at 32 bits. Any expression whose context, or any operand group inside it,
 * is wider than that evaluates here instead, with BigInt planes. The rules
 * are the same IEEE 1364 rules eval4 follows, over the same width calculus
 * (selfWidth/selfSigned/cmpCtx); a subtree that is narrow throughout goes
 * straight back to eval4, so the two cannot drift on it.
 */
import type { MemoryTable, RtExpr, Signal } from './types.js';
import {
  caseCtx,
  CMP_OPS,
  cmpCtx,
  eval4,
  exprSysCastSize,
  constPos,
  maskOf,
  numSignExtends,
  selfSigned,
  selfWidth,
  type EvalCtx,
} from './eval.js';

/** value and unknown planes; value bits are 0 wherever x is 1 */
export interface VXB {
  v: bigint;
  x: bigint;
}

const LOW = 0xffffffffn;

export const maskB = (w: number): bigint => (1n << BigInt(w)) - 1n;
export const low32 = (v: bigint): number => Number(v & LOW);

export function wordsToBig(words: ArrayLike<number>, at = 0, n = words.length): bigint {
  let v = 0n;
  for (let i = at + n - 1; i >= at; i--) v = (v << 32n) | BigInt(words[i] >>> 0);
  return v;
}

/** both planes of a whole signal */
export function signalPlanes(s: Signal): VXB {
  if (s.wide) return { v: wordsToBig(s.wide), x: wordsToBig(s.wideX!) };
  return { v: BigInt(s.value >>> 0), x: BigInt((s.xmask | s.zmask) >>> 0) };
}

const toSigned = (v: bigint, w: number): bigint => BigInt.asIntN(w, v);

/** extend a leaf from its own width into its context: an x sign bit as x */
function extB(r: VXB, from: number, W: number, S: boolean): VXB {
  if (from >= W) return from > W ? { v: r.v & maskB(W), x: r.x & maskB(W) } : r;
  if (!S) return r;
  const sb = 1n << BigInt(from - 1);
  if (r.x & sb) return { v: r.v, x: r.x | (maskB(W) ^ maskB(from)) };
  if (r.v & sb) return { v: r.v | (maskB(W) ^ maskB(from)), x: r.x };
  return r;
}

const CHILDREN = ['l', 'r', 'e', 'c', 't', 'f', 'idx'] as const;

/**
 * Does any operand group inside the expression run wider than 32 bits?
 * Cached per node: runtime trees belong to one design, and a function body's
 * locals have fixed widths. Elaboration-time constants never come here.
 */
export function hasWide(e: RtExpr, ctx: EvalCtx): boolean {
  const c = (e as { _wd?: boolean })._wd;
  if (c !== undefined) return c;
  const n = e as unknown as Record<string, RtExpr | undefined>;
  let wide = selfWidth(e, ctx) > 32;
  if (!wide && e.type === 'bin' && CMP_OPS.has(e.op)) wide = cmpCtx(e, ctx)[0] > 32;
  for (const k of CHILDREN) {
    const sub = n[k];
    if (!wide && sub && typeof sub === 'object') wide = hasWide(sub, ctx);
  }
  if (!wide && 'parts' in e && Array.isArray(e.parts))
    wide = e.parts.some((p: RtExpr) => hasWide(p, ctx));
  if (!wide && e.type === 'sys' && e.args) wide = e.args.some((a) => hasWide(a, ctx));
  if (!wide && e.type === 'sel') {
    // a select of a function local wider than 32 bits is itself narrow, but
    // eval4 would read it from the local's low word (F153)
    const s = e.sel as { idx?: RtExpr; base?: RtExpr };
    wide = (ctx.LW?.[e.name] ?? 0) > 32;
    wide ||= !!(s.idx && hasWide(s.idx, ctx)) || !!(s.base && hasWide(s.base, ctx));
  }
  if (!wide && e.type === 'call')
    wide =
      e.args.some((a) => hasWide(a, ctx)) ||
      !!ctx.design.functions.get(e.name)?.inputs.some((i) => i.width > 32);
  (e as { _wd?: boolean })._wd = wide;
  return wide;
}

/**
 * A select or memory index as a number line position, or null when unknown.
 * A signed index keeps its sign, so a[-1] is outside the vector; an unsigned
 * one of 32 bits or more with its top bit set is a wrapped negative offset (the base of a[2 -: 4]).
 */
export function indexOf(e: RtExpr, ctx: EvalCtx): bigint | null {
  const r = evalBig(e, ctx);
  if (r.x) return null;
  const w = selfWidth(e, ctx);
  return w >= 32 || selfSigned(e, ctx) ? toSigned(r.v, w) : r.v;
}

/** bits [lo, lo+w) of a vector; bits outside it read x (LRM 4.2.1) */
export function slicePlanes(r: VXB, width: number, lo: bigint, w: number): VXB {
  const m = maskB(w);
  if (lo >= BigInt(width) || lo <= BigInt(-w)) return { v: 0n, x: m };
  const inside = maskB(width);
  const x = r.x | 0n;
  if (lo >= 0n) {
    const have = (inside >> lo) & m;
    return { v: (r.v >> lo) & m, x: ((x >> lo) & m) | (m ^ have) };
  }
  const have = (inside << -lo) & m;
  return { v: (r.v << -lo) & m, x: ((x << -lo) & m) | (m ^ have) };
}

/** `cur` with bits [lo, lo+w) replaced; bits outside the vector are dropped */
export function insertPlanes(cur: VXB, width: number, lo: bigint, w: number, r: VXB): VXB {
  if (lo >= BigInt(width) || lo <= BigInt(-w)) return cur;
  const place = (p: bigint): bigint => (lo >= 0n ? p << lo : p >> -lo) & maskB(width);
  const hole = place(maskB(w));
  return {
    v: (cur.v & ~hole) | place(r.v & maskB(w)),
    x: (cur.x & ~hole) | place(r.x & maskB(w)),
  };
}

export function readMem(m: MemoryTable[string], idx: bigint): bigint {
  const i = idx - BigInt(m.base);
  if (i < 0n || i >= BigInt(m.size)) return 0n; // out of range reads 0, as in eval4
  return wordsToBig(m.data, Number(i) * m.stride, m.stride) & maskB(m.width);
}

const bool = (b: boolean): VXB => ({ v: b ? 1n : 0n, x: 0n });
const X1: VXB = { v: 0n, x: 1n };
const ZERO: VXB = { v: 0n, x: 0n };
const not1 = (r: VXB): VXB => (r.x ? r : bool(r.v === 0n));

function parityB(v: bigint): boolean {
  let p = false;
  for (; v; v &= v - 1n) p = !p;
  return p;
}

/** three-valued truth: true, false, or null when it is unknown */
function truthB(r: VXB): boolean | null {
  return r.v !== 0n ? true : r.x !== 0n ? null : false;
}

/** is a condition definitely true, at its own full width? */
export function isTrue(e: RtExpr, ctx: EvalCtx): boolean {
  return hasWide(e, ctx) ? evalBig(e, ctx).v !== 0n : eval4(e, ctx).v !== 0;
}

/** equality of two planes: null when only unknown bits could differ (5.1.8) */
function equalB(l: VXB, r: VXB): boolean | null {
  if ((l.v ^ r.v) & ~l.x & ~r.x) return false;
  return l.x | r.x ? null : true;
}

export function evalBig(e: RtExpr, ctx: EvalCtx, W?: number, S?: boolean): VXB {
  if (W === undefined) {
    W = selfWidth(e, ctx);
    S = selfSigned(e, ctx);
  }
  if (W <= 32 && !hasWide(e, ctx)) {
    const r = eval4(e, ctx, W, S);
    return { v: BigInt(r.v >>> 0), x: BigInt(r.x >>> 0) };
  }
  const sx = S === true;
  const m = maskB(W);
  const allX: VXB = { v: 0n, x: m };
  switch (e.type) {
    case 'num': {
      if (e.fill) return e.fill === '1' ? { v: m, x: 0n } : e.fill === '0' ? ZERO : allX;
      const w =
        e.fromConst || !e.unsized
          ? e.width
          : !e.based || e.based === 10
            ? Math.max(selfWidth(e, ctx), W)
            : Math.max(32, e.basedWidth ?? e.uwidth ?? 32);
      const x =
        ((e.wideX ? wordsToBig(e.wideX) : BigInt((e.xmask ?? 0) >>> 0)) |
          (e.wideZ ? wordsToBig(e.wideZ) : BigInt((e.zmask ?? 0) >>> 0))) &
        maskB(w);
      const v = e.wideWords ? wordsToBig(e.wideWords) : BigInt(e.value >>> 0);
      return extB({ v: v & maskB(w) & ~x, x }, w, W, numSignExtends(e, sx));
    }
    case 'id':
      return extB(readId(e.name, ctx), selfWidth(e, ctx), W, sx);
    case 'sel': {
      const local = ctx.LW && e.name in ctx.LW;
      const width = local ? ctx.LW![e.name] : (ctx.design.signals.get(e.name)?.width ?? 32);
      const w = selfWidth(e, ctx);
      const sel = e.sel as { type: string; idx?: RtExpr; lsb?: RtExpr; base?: RtExpr };
      const lo =
        sel.type === 'part'
          ? BigInt(constPos(sel.lsb!))
          : indexOf(sel.type === 'bit' ? sel.idx! : sel.base!, ctx);
      if (lo === null) return { v: 0n, x: maskB(w) };
      return slicePlanes(readId(e.name, ctx), width, lo, w);
    }
    case 'memread': {
      const idx = indexOf(e.idx, ctx);
      const mm = ctx.M[e.name];
      const r = idx === null ? { v: 0n, x: maskB(mm.width) } : { v: readMem(mm, idx), x: 0n };
      return extB(r, mm.width, W, sx);
    }
    case 'un': {
      if (e.op === '~') {
        const a = evalBig(e.e, ctx, W, S);
        return { v: ~a.v & ~a.x & m, x: a.x };
      }
      if (e.op === '-') {
        const a = evalBig(e.e, ctx, W, S);
        return a.x ? allX : { v: -a.v & m, x: 0n };
      }
      const a = evalBig(e.e, ctx);
      const full = maskB(selfWidth(e.e, ctx));
      const or = (): VXB => (a.v ? bool(true) : a.x ? X1 : ZERO);
      const and = (): VXB => (~a.v & ~a.x & full ? ZERO : a.x ? X1 : bool(true));
      const xor = (): VXB => (a.x ? X1 : bool(parityB(a.v)));
      switch (e.op) {
        case '!':
        case '~|':
          return not1(or());
        case '|':
          return or();
        case '&':
          return and();
        case '~&':
          return not1(and());
        case '^':
          return xor();
        case '~^':
        case '^~':
          return not1(xor());
      }
      break;
    }
    case 'bin':
      return evalBigBin(e, ctx, W, sx);
    case 'cond': {
      const c = truthB(evalBig(e.c, ctx));
      if (c !== null) return evalBig(c ? e.t : e.f, ctx, W, S);
      const t = evalBig(e.t, ctx, W, S),
        f = evalBig(e.f, ctx, W, S);
      return { v: t.v & f.v, x: t.x | f.x | (t.v ^ f.v) };
    }
    case 'concat': {
      let v = 0n,
        x = 0n;
      for (const p of e.parts) {
        const w = BigInt(selfWidth(p, ctx));
        const r = evalBig(p, ctx);
        v = (v << w) | r.v;
        x = (x << w) | r.x;
      }
      return { v: v & m, x: x & m };
    }
    case 'call': {
      const fd = ctx.design.functions.get(e.name);
      const fw = fd?.width ?? 32;
      const args = e.args.map((a, i) =>
        evalBig(
          a,
          ctx,
          Math.max(fd?.inputs[i]?.width ?? 32, selfWidth(a, ctx)),
          selfSigned(a, ctx),
        ),
      );
      // function bodies are 2-state: any x argument yields all-x
      if (args.some((a) => a.x)) return { v: 0n, x: maskB(W) };
      const big = ctx.K.fnBig?.[e.name];
      if (big) return extB({ v: big(...args.map((a) => a.v)), x: 0n }, fw, W, sx);
      const f = ctx.K.fn[e.name];
      if (!f) throw new Error('unknown function: ' + e.name);
      return extB({ v: BigInt(f(...args.map((a) => low32(a.v))) >>> 0), x: 0n }, fw, W, sx);
    }
    case 'sys': {
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const c = exprSysCastSize(e.name, e.args[0], ctx);
        let r = evalBig(e.args[0], ctx, c.innerW, c.innerS);
        if (c.lossless && c.innerW < 32) r = extB(r, c.innerW, 32, c.innerS);
        return extB(r, c.castW, W, c.outS && sx);
      }
      const r = eval4(e, ctx);
      return { v: BigInt(r.v >>> 0), x: BigInt(r.x >>> 0) };
    }
  }
  throw new Error('cannot evaluate: ' + (e as { type?: string })?.type);
}

function readId(name: string, ctx: EvalCtx): VXB {
  if (ctx.L && name in ctx.L) return { v: ctx.LBIG?.[name] ?? BigInt(ctx.L[name] >>> 0), x: 0n };
  const s = ctx.S[name];
  if (!s) throw new Error('unknown identifier: ' + name);
  return signalPlanes(s);
}

function evalBigBin(
  e: Extract<RtExpr, { type: 'bin' }>,
  ctx: EvalCtx,
  W: number,
  sx: boolean,
): VXB {
  const m = maskB(W);
  const allX: VXB = { v: 0n, x: m };
  switch (e.op) {
    case '&&':
    case '||': {
      const stop = e.op === '||'; // the operand value that decides the result
      const l = truthB(evalBig(e.l, ctx));
      if (l === stop) return bool(stop);
      const r = truthB(evalBig(e.r, ctx));
      if (r === stop) return bool(stop);
      return l === null || r === null ? X1 : bool(!stop);
    }
    case '==':
    case '!=':
    case '===':
    case '!==':
    case '<':
    case '>':
    case '<=':
    case '>=': {
      const [cw, cs] = cmpCtx(e, ctx);
      const l = evalBig(e.l, ctx, cw, cs),
        r = evalBig(e.r, ctx, cw, cs);
      if (e.op === '===') return bool(l.v === r.v && l.x === r.x);
      if (e.op === '!==') return bool(l.v !== r.v || l.x !== r.x);
      if (e.op === '==' || e.op === '!=') {
        const q = equalB(l, r);
        return q === null ? X1 : bool(q === (e.op === '=='));
      }
      if (l.x | r.x) return X1;
      const a = cs ? toSigned(l.v, cw) : l.v,
        b = cs ? toSigned(r.v, cw) : r.v;
      return bool(e.op === '<' ? a < b : e.op === '>' ? a > b : e.op === '<=' ? a <= b : a >= b);
    }
    case '<<':
    case '<<<':
    case '>>':
    case '>>>': {
      const l = evalBig(e.l, ctx, W, sx);
      const c = evalBig(e.r, ctx); // the count is self-determined
      if (c.x) return allX;
      const arith = e.op === '>>>' && sx;
      const n = c.v >= BigInt(W) ? BigInt(W) : c.v;
      if (e.op === '<<' || e.op === '<<<') return { v: (l.v << n) & m, x: (l.x << n) & m };
      if (arith) {
        // an unknown sign bit shifts in as x, a known one as itself
        return { v: (toSigned(l.v, W) >> n) & m, x: (toSigned(l.x, W) >> n) & m };
      }
      return { v: l.v >> n, x: l.x >> n };
    }
  }
  const l = evalBig(e.l, ctx, W, sx),
    r = evalBig(e.r, ctx, W, sx);
  const x = l.x | r.x;
  switch (e.op) {
    case '&':
      // a bit is a definite 0 if either side is a definite 0 there
      return { v: l.v & r.v, x: x & (l.v | l.x) & (r.v | r.x) };
    case '|':
      return { v: l.v | r.v, x: x & ~(l.v | r.v) };
    case '^':
      return { v: (l.v ^ r.v) & ~x, x };
    case '^~':
    case '~^':
      return { v: ~(l.v ^ r.v) & ~x & m, x };
  }
  if (x) return allX;
  switch (e.op) {
    case '+':
      return { v: (l.v + r.v) & m, x: 0n };
    case '-':
      return { v: (l.v - r.v) & m, x: 0n };
    case '*':
      return { v: (l.v * r.v) & m, x: 0n };
    case '/':
    case '%': {
      if (r.v === 0n) return ZERO; // as eval4: documented deviation, Icarus gives x
      const a = sx ? toSigned(l.v, W) : l.v,
        b = sx ? toSigned(r.v, W) : r.v;
      return { v: (e.op === '/' ? a / b : a % b) & m, x: 0n };
    }
  }
  throw new Error('cannot evaluate operator: ' + e.op);
}

type CaseLike = { subject: RtExpr; items: { exprs: RtExpr[] | null }[] };

/** does a case statement compare anything wider than 32 bits? */
export function caseIsWide(s: CaseLike, ctx: EvalCtx): boolean {
  const c = (s as { _wd?: boolean })._wd;
  if (c !== undefined) return c;
  const wide =
    caseCtx(s, ctx)[0] > 32 ||
    hasWide(s.subject, ctx) ||
    s.items.some((it) => !!it.exprs?.some((e) => hasWide(e, ctx)));
  (s as { _wd?: boolean })._wd = wide;
  return wide;
}

/** case equality against one item, with casez/casex don't-care bits */
export function caseMatchBig(
  kind: 'case' | 'casez' | 'casex',
  subj: VXB,
  item: RtExpr,
  ctx: EvalCtx,
  cw: number,
  cs: boolean,
): boolean {
  const it = evalBig(item, ctx, cw, cs);
  let dc = 0n;
  if (kind !== 'case' && item.type === 'num') {
    const n = item as typeof item & { fill?: string; wideX?: number[]; wideZ?: number[] };
    const plane = (words: number[] | undefined, mask: number | undefined): bigint =>
      words ? wordsToBig(words) : BigInt((mask ?? 0) >>> 0);
    if (n.fill === 'z' || (kind === 'casex' && n.fill === 'x')) dc = maskB(cw);
    else dc = plane(n.wideZ, n.zmask) | (kind === 'casex' ? plane(n.wideX, n.xmask) : 0n);
  }
  return (subj.v & ~dc) === (it.v & ~dc) && (subj.x & ~dc) === (it.x & ~dc);
}

/** the 32-bit view of a wide result, for the number-typed evaluators */
export function narrow(r: VXB, W: number): { v: number; x: number } {
  return { v: (low32(r.v) & maskOf(W)) >>> 0, x: (low32(r.x) & maskOf(W)) >>> 0 };
}
