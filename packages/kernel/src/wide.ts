/*
 * Four-state evaluation past 32 bits (D22, Phase 4).
 *
 * eval.ts keeps both planes of a value in JS numbers, which is fast and stops
 * at 32 bits. Any expression whose context, or any operand group inside it,
 * is wider than that evaluates here instead, with BigInt planes. Operator
 * semantics come from the single BigInt table in `ops.ts`; a subtree that is
 * narrow throughout goes straight back to eval4, so the two cannot drift on it.
 */
import type { MemoryTable, RtExpr, Signal } from './types.js';
import { clog2BigInt, strToNum } from './constant.js';
import {
  caseCtx,
  CMP_OPS,
  cmpCtx,
  eval4,
  exprSysCastSize,
  constPos,
  maskOf,
  numSignExtends,
  resolvedCastInfo,
  selBounds,
  selfSigned,
  selfWidth,
  type EvalCtx,
} from './eval.js';
import {
  evalArithBit4,
  evalCmp4,
  evalLogical4,
  evalPow4,
  evalShift4,
  evalUnary4,
  isArithBitBinOp,
  isCmpBinOp,
  isLogicalBinOp,
  isPowerBinOp,
  isReductionUnaryOp,
  isShiftBinOp,
  isUnaryOp,
  maskB,
  truthB,
  type VXB,
} from './ops.js';

export { maskB, type VXB };

const LOW = 0xffffffffn;
const ZERO: VXB = { v: 0n, x: 0n };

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

const CHILDREN = ['l', 'r', 'e', 'c', 't', 'f', 'idx', 'expr'] as const;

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
  if (!wide && e.type === 'sys' && e.name === 'sformatf') wide = true;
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

/** is a condition definitely true, at its own full width? */
export function isTrue(e: RtExpr, ctx: EvalCtx): boolean {
  return hasWide(e, ctx) ? evalBig(e, ctx).v !== 0n : eval4(e, ctx).v !== 0;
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
    case 'str':
      return evalBig(strToNum(e.value), ctx, W, S);
    case 'cast': {
      const c = resolvedCastInfo(e, ctx);
      const aw = Math.max(c.tw, selfWidth(e.expr, ctx));
      const as_ = selfSigned(e.expr, ctx);
      const r = evalBig(e.expr, ctx, aw, as_);
      const tm = maskB(c.tw);
      const x = c.twoState ? 0n : r.x & tm;
      const v = r.v & tm & ~x;
      return extB({ v, x }, c.tw, W, c.outS && sx);
    }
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
      const r = extB({ v: v & maskB(w) & ~x, x }, w, W, numSignExtends(e, sx));
      // IEEE 1364-2005 §3.5.1: an unsized based literal whose leading digit is
      // x or z pads with x or z across wider contexts regardless of signedness (F170).
      if (
        e.unsized &&
        !e.fromConst &&
        e.based &&
        e.based !== 10 &&
        W > w &&
        (x & (1n << BigInt(w - 1))) !== 0n
      ) {
        return { v: r.v, x: r.x | (maskB(W) ^ maskB(w)) };
      }
      return r;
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
      if (!isUnaryOp(e.op)) throw new Error('cannot evaluate unary operator: ' + e.op);
      if (isReductionUnaryOp(e.op)) {
        return evalUnary4(e.op, evalBig(e.e, ctx), selfWidth(e.e, ctx));
      }
      return evalUnary4(e.op, evalBig(e.e, ctx, W, S), W);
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
      const args = e.args.map((a, i) => {
        const inp = fd?.inputs[i];
        const r = evalBig(
          a,
          ctx,
          Math.max(inp?.width ?? 32, selfWidth(a, ctx)),
          selfSigned(a, ctx),
        );
        return inp?.twoState ? { v: r.v & ~r.x, x: 0n } : r;
      });
      if (ctx.K.fnNeeds4?.[e.name] || args.some((a) => a.x !== 0n)) {
        const f4 = ctx.K.fn4?.[e.name];
        if (!f4) return { v: 0n, x: maskB(W) };
        return extB(f4(...args), fw, W, sx);
      }
      const big = ctx.K.fnBig?.[e.name];
      if (big) return extB({ v: big(...args.map((a) => a.v)), x: 0n }, fw, W, sx);
      const f = ctx.K.fn[e.name];
      if (!f) throw new Error('unknown function: ' + e.name);
      return extB({ v: BigInt(f(...args.map((a) => low32(a.v))) >>> 0), x: 0n }, fw, W, sx);
    }
    case 'sys': {
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const c = exprSysCastSize(e.name, e.args[0], ctx);
        const r = evalBig(e.args[0], ctx, c.castW, c.innerS);
        return extB(r, c.castW, W, c.outS && sx);
      }
      if (e.name === 'clog2' && e.args?.length === 1) {
        const r = evalBig(e.args[0], ctx);
        if (r.x !== 0n) return extB({ v: 0n, x: 0xffffffffn }, 32, W, sx);
        return extB({ v: BigInt(clog2BigInt(r.v)), x: 0n }, 32, W, sx);
      }
      if (e.name === 'sformatf' && ctx.K.sformatf) {
        const r = ctx.K.sformatf((e.args ?? []) as never);
        return extB({ v: r.v, x: 0n }, r.w, W, false);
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
          val = ctx.K.random(undefined, low32(evalBig(arg, ctx, 32, true).v));
        }
        return extB({ v: BigInt(val >>> 0), x: 0n }, 32, W, sx);
      }
      // Only `$time` is left for the narrow evaluator. Anything else it does
      // not know either, and with an operand wider than 32 bits (a string
      // literal, as in `$fopen("out.txt")`) it would hand the call straight
      // back here: say so instead of recursing until the stack runs out.
      if (e.name !== 'time') throw new Error('unsupported system function: $' + e.name);
      const r = eval4(e, ctx);
      return { v: BigInt(r.v >>> 0), x: BigInt(r.x >>> 0) };
    }
  }
  throw new Error('cannot evaluate: ' + (e as { type?: string })?.type);
}

function readId(name: string, ctx: EvalCtx): VXB {
  if (ctx.LVX && name in ctx.LVX) return ctx.LVX[name];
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
  if (isLogicalBinOp(e.op)) {
    return evalLogical4(e.op, evalBig(e.l, ctx), () => evalBig(e.r, ctx));
  }
  if (isCmpBinOp(e.op)) {
    const [cw, cs] = cmpCtx(e, ctx);
    return evalCmp4(e.op, evalBig(e.l, ctx, cw, cs), evalBig(e.r, ctx, cw, cs), cw, cs);
  }
  if (isShiftBinOp(e.op)) {
    return evalShift4(e.op, evalBig(e.l, ctx, W, sx), evalBig(e.r, ctx), W, sx);
  }
  if (isPowerBinOp(e.op)) {
    return evalPow4(
      evalBig(e.l, ctx, W, sx),
      evalBig(e.r, ctx),
      W,
      sx,
      selfSigned(e.r, ctx),
      selfWidth(e.r, ctx),
    );
  }
  if (isArithBitBinOp(e.op)) {
    return evalArithBit4(e.op, evalBig(e.l, ctx, W, sx), evalBig(e.r, ctx, W, sx), W, sx);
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
    if (n.fill === 'z' || (kind === 'casex' && n.fill === 'x')) {
      dc = maskB(cw);
    } else {
      let zPlane = plane(n.wideZ, n.zmask);
      let xPlane = plane(n.wideX, n.xmask);
      if (n.unsized && !n.fromConst && n.based && n.based !== 10) {
        const ownW = Math.max(32, n.basedWidth ?? n.uwidth ?? 32);
        if (cw > ownW) {
          const top = 1n << BigInt(ownW - 1);
          const pad = maskB(cw) ^ maskB(ownW);
          if (zPlane & top) zPlane |= pad;
          if (xPlane & top) xPlane |= pad;
        }
      }
      dc = (zPlane | (kind === 'casex' ? xPlane : 0n)) & maskB(cw);
    }
  }
  return (subj.v & ~dc) === (it.v & ~dc) && (subj.x & ~dc) === (it.x & ~dc);
}

/** the 32-bit view of a wide result, for the number-typed evaluators */
export function narrow(r: VXB, W: number): { v: number; x: number } {
  return { v: (low32(r.v) & maskOf(W)) >>> 0, x: (low32(r.x) & maskOf(W)) >>> 0 };
}

/**
 * BigInt z-plane evaluation for wide (>32-bit) tristate drivers and procedural z writes.
 * Mirrors `evalZ` in `eval.ts` for z-transparent shapes (literals, signals, selects,
 * ternaries, concats/replications, casts, and $signed/$unsigned).
 */
export function evalZBig(e: RtExpr, ctx: EvalCtx, W?: number, S?: boolean): bigint {
  if (W === undefined) {
    W = selfWidth(e, ctx);
    S = selfSigned(e, ctx);
  }
  const sx = S === true;
  const extZ = (z: bigint, fromW: number, signExt = sx): bigint => {
    const m = maskB(W!);
    if (fromW >= W!) return z & m;
    const masked = z & maskB(fromW);
    if (!signExt || fromW <= 0) return masked;
    const sb = 1n << BigInt(fromW - 1);
    return masked & sb ? masked | (m ^ maskB(fromW)) : masked;
  };
  switch (e.type) {
    case 'num': {
      const f = e.fill;
      if (f) return f === 'z' ? maskB(W) : 0n;
      const zw = e.wideZ ? wordsToBig(e.wideZ) : BigInt((e.zmask ?? 0) >>> 0);
      return extZ(zw, e.width, numSignExtends(e, sx));
    }
    case 'id': {
      if (ctx.L && e.name in ctx.L) return 0n;
      const s = ctx.S[e.name];
      if (!s) return 0n;
      const zs = s.wide ? (s.wideZ ? wordsToBig(s.wideZ) : 0n) : BigInt(s.zmask >>> 0);
      return extZ(zs, s.width);
    }
    case 'sel': {
      const s = ctx.S[e.name];
      if (!s) return 0n;
      const zs = s.wide ? (s.wideZ ? wordsToBig(s.wideZ) : 0n) : BigInt(s.zmask >>> 0);
      if (zs === 0n) return 0n;
      const at = selBounds(e.sel as never, ctx);
      if (!at) return 0n;
      const [lo, sw] = at;
      if (lo >= BigInt(s.width) || lo + BigInt(sw) <= 0n) return 0n;
      const shifted = lo >= 0n ? zs >> lo : zs << -lo;
      return extZ(shifted & maskB(sw), sw);
    }
    case 'cond': {
      const c = evalBig(e.c, ctx);
      const t = truthB(c);
      if (t === true) return evalZBig(e.t, ctx, W, S);
      if (t === false) return evalZBig(e.f, ctx, W, S);
      return evalZBig(e.t, ctx, W, S) & evalZBig(e.f, ctx, W, S);
    }
    case 'concat': {
      let z = 0n;
      for (const p of e.parts) {
        const pw = selfWidth(p, ctx);
        const pz = evalZBig(p, ctx, pw, false) & maskB(pw);
        z = (z << BigInt(pw)) | pz;
      }
      return z & maskB(W);
    }
    case 'repl': {
      const count = constPos(e.count);
      let unit = 0n;
      let unitW = 0;
      for (const p of e.parts) {
        const pw = selfWidth(p, ctx);
        const pz = evalZBig(p, ctx, pw, false) & maskB(pw);
        unit = (unit << BigInt(pw)) | pz;
        unitW += pw;
      }
      let z = 0n;
      for (let i = 0; i < count; i++) z = (z << BigInt(unitW)) | unit;
      return z & maskB(W);
    }
    case 'cast': {
      const info = resolvedCastInfo(e, ctx);
      if (info.twoState) return 0n;
      const inner = evalZBig(e.expr, ctx, info.tw, info.outS);
      return extZ(inner, info.tw, info.outS && sx);
    }
    case 'sys':
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const c = exprSysCastSize(e.name, e.args[0], ctx);
        const inner = evalZBig(e.args[0], ctx, c.castW, c.innerS);
        return extZ(inner, c.castW, c.outS && sx);
      }
      return 0n;
    default:
      return 0n;
  }
}
