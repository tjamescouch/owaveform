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
  if (lo < 0) return 0;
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

/** sign-extend a width-masked value to a JS signed 32-bit number */
export function signExtend(v: number, w: number): number {
  if (w >= 32) return v | 0;
  const sh = 32 - w;
  return (v << sh) >> sh;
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
    default:
      return false;
  }
}

/*
 * Context-determined width calculus (IEEE 1364-2005 §5.4/5.5). Every operand
 * group — an assignment RHS together with its LHS width, both sides of a
 * comparison, a case subject with its items — evaluates at the group's width
 * W (the max of the self-determined widths involved, capped at 32) and the
 * group's signedness S (true only when every operand is signed). Leaves
 * extend from their declared width to W: sign-extended when S, zero-extended
 * otherwise. Self-determined boundaries (shift counts, concat parts, reduction
 * and logical operands, indices, conditions) start fresh groups.
 */

type WidthCtx = { design: Design; LW?: Record<string, number> };

/** per-node caches live as non-enumerable properties: invisible to spread
 * clones and JSON, and much faster than WeakMaps on the hot path */
interface Cached {
  _sw?: number;
  _ss?: boolean;
  _cc?: [number, boolean];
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
function cmpCtx(e: { l: RtExpr; r: RtExpr }, ctx: WidthCtx): [number, boolean] {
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
    const c = new Map<string, number>();
    if (sel.type === 'part') return evalConst(sel.msb!, c) - evalConst(sel.lsb!, c) + 1;
    return evalConst(sel.width!, c);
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
    case 'num':
      return (((e.zmask ?? 0) | (e.xmask ?? 0)) & maskOf(e.width)) >>> 0;
    case 'id': {
      if (ctx.L && e.name in ctx.L) return 0;
      return ctx.S[e.name]?.zmask ?? 0;
    }
    case 'sel': {
      const sig = ctx.S[e.name];
      if (!sig) return 0;
      const z = sig.zmask >>> 0;
      if (e.sel.type === 'bit') return (z >>> evalExpr(e.sel.idx, ctx)) & 1;
      if (e.sel.type === 'part') {
        const msb = evalExpr(e.sel.msb, ctx),
          lsb = evalExpr(e.sel.lsb, ctx);
        return (z >>> lsb) & maskOf(msb - lsb + 1);
      }
      const base = evalExpr(e.sel.base, ctx);
      const w = evalConst(e.sel.width, new Map());
      return (z >>> base) & maskOf(w);
    }
    case 'cond':
      return evalExpr(e.c, ctx) !== 0 ? zmaskOf(e.t, ctx) : zmaskOf(e.f, ctx);
    case 'concat': {
      let z = 0;
      for (const p of e.parts) {
        const w = exprWidth(p, ctx);
        z = (((z << w) >>> 0) | zmaskOf(p, ctx)) >>> 0;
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
): number {
  const ctx: EvalCtx = {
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
      processes: [],
      functions: new Map(),
    },
    L: Object.fromEntries(params),
    LW: Object.fromEntries([...params.keys()].map((k) => [k, widths?.get(k) ?? 32])),
    LS: signed ? Object.fromEntries(signed) : {},
  };
  return evalExpr(e, ctx, W, S);
}

/**
 * Does a +, - or * reach the top of the expression through operators
 * that keep their operands' carry: ?: branches, the bitwise ops, / and
 * %? Shifts, ~ and everything else cut the walk off (F38).
 */
function carriesArith(e: RtExpr): boolean {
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
): number {
  const ctx = paramCtx(params, signed, widths);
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
): EvalCtx {
  return {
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
      processes: [],
      functions: new Map(),
    },
    L: Object.fromEntries(params),
    LW: Object.fromEntries([...params.keys()].map((k) => [k, widths?.get(k) ?? 32])),
    LS: signed ? Object.fromEntries(signed) : {},
  };
}

/**
 * Interpreted expression evaluator — the reference implementation (D5).
 * W/S name the context the expression evaluates in (see the width calculus
 * above); omitted they default to the expression's own self-determined
 * context. The result is the W-bit pattern of the value, as unsigned bits.
 */
export function evalExpr(e: RtExpr, ctx: EvalCtx, W?: number, S?: boolean): number {
  if (W === undefined) {
    W = selfWidth(e, ctx);
    S = selfSigned(e, ctx);
  }
  const sx = S === true;
  const m = maskOf(W);
  switch (e.type) {
    case 'num':
      return ext((e.value & maskOf(e.width)) >>> 0, e.width, W, sx);
    case 'id': {
      if (ctx.L && e.name in ctx.L) return ext(ctx.L[e.name], ctx.LW?.[e.name] ?? 32, W, sx);
      const s = ctx.S[e.name];
      if (s) {
        if (s.wide)
          throw new Error(
            `signal ${e.name} is wider than 32 bits — only bit/part selects are supported (SEMANTICS.md)`,
          );
        return ext(s.value, s.width, W, sx);
      }
      throw new Error('unknown identifier: ' + e.name);
    }
    case 'sel': {
      const sig = !(ctx.L && e.name in ctx.L) ? ctx.S[e.name] : undefined;
      const wide = sig?.wide ?? null;
      const v = wide ? 0 : evalExpr({ type: 'id', name: e.name }, ctx);
      if (e.sel.type === 'bit') {
        const i = evalExpr(e.sel.idx, ctx);
        return wide ? readWideBits(wide, i, 1) : (v >>> i) & 1;
      }
      if (e.sel.type === 'part') {
        const msb = evalExpr(e.sel.msb, ctx),
          lsb = evalExpr(e.sel.lsb, ctx);
        const w = msb - lsb + 1;
        return wide ? readWideBits(wide, lsb, w) : (v >>> lsb) & maskOf(w);
      }
      // indexed part-select [base +: w] (minus-form normalized at elaboration)
      const base = evalExpr(e.sel.base, ctx);
      const w = evalConst(e.sel.width, new Map());
      return wide ? readWideBits(wide, base, w) : base >= 32 ? 0 : (v >>> base) & maskOf(w);
    }
    case 'memread': {
      const mm = ctx.M[e.name];
      const i = evalExpr(e.idx, ctx) - mm.base;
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
          const l = evalExpr(e.l, ctx),
            r = evalExpr(e.r, ctx);
          const zl = zmaskOf(e.l, ctx),
            zr = zmaskOf(e.r, ctx);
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
      return f(
        ...e.args.map((a, i) => {
          const fw = fd?.inputs[i]?.width ?? 32;
          return evalExpr(a, ctx, Math.max(fw, selfWidth(a, ctx)), selfSigned(a, ctx));
        }),
      );
    }
    case 'sys':
      if (e.name === 'time') return ctx.K.time >>> 0;
      throw new Error('unsupported system function: $' + e.name);
  }
  throw new Error('cannot evaluate: ' + (e as { type?: string })?.type);
}

/** Static width of an expression. Part-select bounds must be constant. */
export function exprWidth(e: RtExpr, ctx: { design: Design; LW?: Record<string, number> }): number {
  switch (e.type) {
    case 'num':
      return e.width;
    case 'id': {
      if (ctx.LW && e.name in ctx.LW) return ctx.LW[e.name];
      const s = ctx.design.signals.get(e.name);
      return s ? s.width : 32;
    }
    case 'sel': {
      if (e.sel.type === 'bit') return 1;
      const c = new Map<string, number>();
      if (e.sel.type === 'part') return evalConst(e.sel.msb, c) - evalConst(e.sel.lsb, c) + 1;
      return evalConst(e.sel.width, c);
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
  return (...args: number[]) => {
    const L: Record<string, number> = Object.create(null);
    const LW: Record<string, number> = Object.create(null);
    fn.inputs.forEach((inp, i) => {
      L[inp.name] = ((args[i] ?? 0) & maskOf(inp.width)) >>> 0;
      LW[inp.name] = inp.width;
    });
    L[fn.name] = 0;
    LW[fn.name] = fn.width;
    const fctx: EvalCtx = { ...ctx, L, LW };
    execFnStmt(fn.body, fctx);
    return L[fn.name];
  };
}

function execFnStmt(s: RtStmt, ctx: EvalCtx): void {
  switch (s.type) {
    case 'block':
      for (const st of s.stmts) execFnStmt(st, ctx);
      break;
    case 'if':
      if (evalExpr(s.cond, ctx) !== 0) execFnStmt(s.then, ctx);
      else if (s.else) execFnStmt(s.else, ctx);
      break;
    case 'case': {
      const [cw, cs] = caseCtx(s, ctx);
      const subj = evalExpr(s.subject, ctx, cw, cs);
      let dflt: RtStmt | null = null;
      for (const item of s.items) {
        if (item.exprs === null) {
          dflt = item.body;
          continue;
        }
        if (item.exprs.some((e) => caseMatches(s.kind, subj, e, ctx, cw, cs))) {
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
      while (evalExpr(s.cond, ctx) !== 0) {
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

function execFnAssign(lv: { name: string; sel: unknown }, expr: RtExpr, ctx: EvalCtx): void {
  const L = ctx.L!,
    LW = ctx.LW!;
  const name = lv.name;
  if (!(name in L)) throw new Error(`function assigns to non-local: ${name}`);
  const w = LW[name];
  const [aw, as_] = assignCtx(lv as { name: string; sel: unknown }, expr, ctx);
  const v = evalExpr(expr, ctx, aw, as_) >>> 0;
  const sel = lv.sel as {
    type: string;
    idx?: RtExpr;
    msb?: RtExpr;
    lsb?: RtExpr;
    base?: RtExpr;
    width?: RtExpr;
  } | null;
  if (!sel) {
    L[name] = (v & maskOf(w)) >>> 0;
  } else if (sel.type === 'bit') {
    const i = evalExpr(sel.idx!, ctx);
    L[name] = ((L[name] & ~(1 << i)) | ((v & 1) << i)) >>> 0;
  } else if (sel.type === 'part') {
    const msb = evalExpr(sel.msb!, ctx),
      lsb = evalExpr(sel.lsb!, ctx);
    const m = maskOf(msb - lsb + 1);
    L[name] = ((L[name] & ~(m << lsb)) | ((v & m) << lsb)) >>> 0;
  } else {
    const base = evalExpr(sel.base!, ctx);
    const wd = evalConst(sel.width!, new Map());
    const m = maskOf(wd);
    L[name] = ((L[name] & ~(m << base)) | ((v & m) << base)) >>> 0;
  }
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
  const sx = S === true;
  const m = maskOf(W);
  switch (e.type) {
    case 'num': {
      const mw = maskOf(e.width);
      const x = (((e.xmask ?? 0) | (e.zmask ?? 0)) & mw) >>> 0;
      return ext4({ v: (e.value & mw & ~x) >>> 0, x }, e.width, W, sx);
    }
    case 'id': {
      if (ctx.L && e.name in ctx.L)
        return ext4({ v: ctx.L[e.name], x: 0 }, ctx.LW?.[e.name] ?? 32, W, sx);
      const s = ctx.S[e.name];
      if (!s) throw new Error('unknown identifier: ' + e.name);
      if (s.wide) return { v: evalExpr(e, ctx), x: 0 };
      return ext4({ v: s.value, x: ((s.xmask | s.zmask) & maskOf(s.width)) >>> 0 }, s.width, W, sx);
    }
    case 'sel': {
      const sig = !(ctx.L && e.name in ctx.L) ? ctx.S[e.name] : undefined;
      const wide = sig?.wide ?? null;
      const base4 = wide ? { v: 0, x: 0 } : eval4({ type: 'id', name: e.name }, ctx);
      const slice = (lo: VX, w: number): VX => {
        if (lo.x) return { v: 0, x: maskOf(w) }; // x index reads x (LRM)
        if (wide) return { v: readWideBits(wide, lo.v, w), x: 0 };
        return { v: (base4.v >>> lo.v) & maskOf(w), x: (base4.x >>> lo.v) & maskOf(w) };
      };
      if (e.sel.type === 'bit') return slice(eval4(e.sel.idx, ctx), 1);
      if (e.sel.type === 'part') {
        const msb = eval4(e.sel.msb, ctx),
          lsb = eval4(e.sel.lsb, ctx);
        if (msb.x || lsb.x) return { v: 0, x: 1 };
        return slice(lsb, msb.v - lsb.v + 1);
      }
      const w = evalConst(e.sel.width, new Map());
      const base = eval4(e.sel.base, ctx);
      if (!wide && !base.x && base.v >= 32) return { v: 0, x: 0 }; // match evalExpr
      return slice(base, w);
    }
    case 'memread': {
      const idx = eval4(e.idx, ctx);
      const mm = ctx.M[e.name];
      if (idx.x) return ext4({ v: 0, x: maskOf(mm.width) }, mm.width, W, sx);
      const raw = ((mm.data[idx.v - mm.base] ?? 0) & maskOf(mm.width)) >>> 0; // memories 2-state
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
          const l = eval4(e.l, ctx),
            r = eval4(e.r, ctx);
          return { v: l.v === r.v && l.x === r.x ? 1 : 0, x: 0 };
        }
        case '!==': {
          const l = eval4(e.l, ctx),
            r = eval4(e.r, ctx);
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
          if (l.x) return { v: 0, x: m }; // unknown sign bit
          return { v: ((signExtend(l.v, W) >> Math.min(31, r.v)) & m) >>> 0, x: 0 };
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
      const args = e.args.map((a, i) => {
        const fw = fd?.inputs[i]?.width ?? 32;
        return eval4(a, ctx, Math.max(fw, selfWidth(a, ctx)), selfSigned(a, ctx));
      });
      if (args.some((a) => a.x !== 0)) return ALLX;
      const f = ctx.K.fn[e.name];
      if (!f) throw new Error('unknown function: ' + e.name);
      return { v: f(...args.map((a) => a.v)), x: 0 };
    }
    case 'sys':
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
    case 'num':
      return extz(
        {
          v: (e.value & maskOf(e.width)) >>> 0,
          z: (((e.zmask ?? 0) | (e.xmask ?? 0)) & maskOf(e.width)) >>> 0,
        },
        e.width,
      );
    case 'id': {
      if (ctx.L && e.name in ctx.L) return extz({ v: ctx.L[e.name], z: 0 }, ctx.LW?.[e.name] ?? 32);
      const s = ctx.S[e.name];
      if (s && !s.wide) return extz({ v: s.value, z: s.zmask >>> 0 }, s.width);
      return { v: evalExpr(e, ctx), z: 0 };
    }
    case 'sel':
      return { v: evalExpr(e, ctx), z: zmaskOf(e, ctx) };
    case 'cond': {
      const c = evalExpr(e.c, ctx);
      return evalZ(c !== 0 ? e.t : e.f, ctx, W, S);
    }
    case 'concat': {
      let v = 0,
        z = 0;
      for (const p of e.parts) {
        const w = selfWidth(p, ctx);
        const r = evalZ(p, ctx);
        v = (((v << w) >>> 0) | (r.v & maskOf(w))) >>> 0;
        z = (((z << w) >>> 0) | (r.z & maskOf(w))) >>> 0;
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
 * caller then falls back to the 32-bit path. Covers the constant surface
 * SEMANTICS.md supports for wide signals: sized literals (full precision
 * via the parser's wideWords), ~, unary -, + - * & | ^, shifts by
 * constants, concatenation and replication of sized literals.
 */
export function evalWideConst(e: RtExpr, width: number): Uint32Array | null {
  const big = wideBig(e, BigInt(width));
  if (big === null) return null;
  const mask = (1n << BigInt(width)) - 1n;
  const v = ((big % (mask + 1n)) + mask + 1n) & mask;
  const words = new Uint32Array(Math.ceil(width / 32));
  for (let i = 0; i < words.length; i++) words[i] = Number((v >> BigInt(32 * i)) & 0xffffffffn);
  return words;
}

function wideBig(e: RtExpr, width: bigint): bigint | null {
  const node = e as {
    type: string;
    value?: number;
    width?: number;
    signed?: boolean;
    wideWords?: number[];
    op?: string;
    e?: RtExpr;
    l?: RtExpr;
    r?: RtExpr;
    parts?: RtExpr[];
    count?: RtExpr;
    xmask?: number;
    zmask?: number;
  };
  switch (node.type) {
    case 'num': {
      if (node.xmask || node.zmask) return null;
      if (node.wideWords) {
        let v = 0n;
        for (let i = node.wideWords.length - 1; i >= 0; i--)
          v = (v << 32n) | BigInt(node.wideWords[i] >>> 0);
        return v;
      }
      const raw = BigInt(node.value! >>> 0);
      // a signed 32-bit literal extends by its sign into the wide target
      return node.signed && node.value! >>> 31 ? raw - (1n << 32n) : raw;
    }
    case 'un': {
      const v = wideBig(node.e!, width);
      if (v === null) return null;
      if (node.op === '~') return ~v;
      if (node.op === '-') return -v;
      if (node.op === '+') return v;
      return null;
    }
    case 'bin': {
      const l = wideBig(node.l!, width);
      const r = wideBig(node.r!, width);
      if (l === null || r === null) return null;
      switch (node.op) {
        case '+':
          return l + r;
        case '-':
          return l - r;
        case '*':
          return l * r;
        case '&':
          return l & r;
        case '|':
          return l | r;
        case '^':
          return l ^ r;
        case '<<':
          return r >= 0n && r < 2048n ? l << r : null;
        case '>>':
          return r >= 0n && r < 2048n ? l >> r : null;
        default:
          return null;
      }
    }
    case 'concat': {
      let v = 0n;
      for (const p of node.parts!) {
        const w = litWidth(p);
        if (w === null) return null;
        const pv = wideBig(p, BigInt(w));
        if (pv === null) return null;
        const m = (1n << BigInt(w)) - 1n;
        v = (v << BigInt(w)) | (((pv % (m + 1n)) + m + 1n) & m);
      }
      return v;
    }
    case 'repl': {
      const c = node.count as { type: string; value?: number };
      if (c.type !== 'num' || !node.parts) return null;
      let w = 0;
      let unit = 0n;
      for (const p of node.parts) {
        const pw = litWidth(p);
        if (pw === null) return null;
        const pv = wideBig(p, BigInt(pw));
        if (pv === null) return null;
        const m = (1n << BigInt(pw)) - 1n;
        unit = (unit << BigInt(pw)) | (((pv % (m + 1n)) + m + 1n) & m);
        w += pw;
      }
      let v = 0n;
      for (let i = 0; i < c.value!; i++) v = (v << BigInt(w)) | unit;
      return v;
    }
    default:
      return null;
  }
}

/** the declared width of a sized literal (or a replication of ones) */
function litWidth(e: RtExpr): number | null {
  const node = e as { type: string; width?: number; count?: { value?: number }; parts?: RtExpr[] };
  if (node.type === 'num') return node.width ?? null;
  if (node.type === 'repl' && node.parts && node.count?.value != null) {
    let w = 0;
    for (const p of node.parts) {
      const pw = litWidth(p);
      if (pw === null) return null;
      w += pw;
    }
    return w * node.count.value;
  }
  return null;
}
