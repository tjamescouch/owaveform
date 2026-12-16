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
  ctx: { design: Design; LW?: Record<string, number> },
): boolean {
  switch (e.type) {
    case 'num':
      return !!e.signed;
    case 'id': {
      if (ctx.LW && e.name in ctx.LW) return false;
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
}

/** Constant expression evaluation during elaboration: ids resolve via `params` only. */
export function evalConst(e: RtExpr, params: Map<string, number>): number {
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
    LW: {},
  };
  return evalExpr(e, ctx);
}

/** Interpreted expression evaluator — the reference implementation (D5). */
export function evalExpr(e: RtExpr, ctx: EvalCtx): number {
  switch (e.type) {
    case 'num':
      return (e.value & maskOf(e.width)) >>> 0;
    case 'id': {
      if (ctx.L && e.name in ctx.L) return ctx.L[e.name];
      const s = ctx.S[e.name];
      if (s) {
        if (s.wide)
          throw new Error(
            `signal ${e.name} is wider than 32 bits — only bit/part selects are supported (SEMANTICS.md)`,
          );
        return s.value;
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
      const m = ctx.M[e.name];
      const i = evalExpr(e.idx, ctx) - m.base;
      const raw = (m.data[i] ?? 0) >>> 0;
      // a signed memory element is a signed operand: extend from its
      // declared width (idempotent if the stored word is already extended)
      return m.signed && m.width < 32 ? signExtend(raw, m.width) >>> 0 : raw;
    }
    case 'un': {
      const v = evalExpr(e.e, ctx);
      switch (e.op) {
        case '~':
          return ~v >>> 0;
        case '!':
          return v === 0 ? 1 : 0;
        case '-':
          return -v >>> 0;
        case '&': {
          const w = exprWidth(e.e, ctx);
          return v === maskOf(w) ? 1 : 0;
        }
        case '|':
          return v !== 0 ? 1 : 0;
        case '^':
          return parity(v);
      }
      break;
    }
    case 'bin': {
      const l = evalExpr(e.l, ctx) >>> 0,
        r = evalExpr(e.r, ctx) >>> 0;
      switch (e.op) {
        case '||':
          return l !== 0 || r !== 0 ? 1 : 0;
        case '&&':
          return l !== 0 && r !== 0 ? 1 : 0;
        case '|':
          return (l | r) >>> 0;
        case '^':
          return (l ^ r) >>> 0;
        case '^~':
        case '~^':
          return ~(l ^ r) >>> 0;
        case '&':
          return (l & r) >>> 0;
        case '==':
          return l === r ? 1 : 0;
        case '!=':
          return l !== r ? 1 : 0;
        case '<':
        case '>':
        case '<=':
        case '>=': {
          let a = l,
            b = r;
          if (exprSigned(e.l, ctx) && exprSigned(e.r, ctx)) {
            a = signExtend(l, exprWidth(e.l, ctx));
            b = signExtend(r, exprWidth(e.r, ctx));
          }
          if (e.op === '<') return a < b ? 1 : 0;
          if (e.op === '>') return a > b ? 1 : 0;
          if (e.op === '<=') return a <= b ? 1 : 0;
          return a >= b ? 1 : 0;
        }
        case '===':
        case '!==': {
          const zl = zmaskOf(e.l, ctx),
            zr = zmaskOf(e.r, ctx);
          const same = zl === zr && (l & ~zl) >>> 0 === (r & ~zr) >>> 0;
          return (e.op === '===') === same ? 1 : 0;
        }
        case '<<':
        case '<<<':
          return r >= 32 ? 0 : (l << r) >>> 0;
        case '>>':
          return r >= 32 ? 0 : l >>> r;
        case '>>>': {
          if (!exprSigned(e.l, ctx)) return r >= 32 ? 0 : l >>> r;
          const sx = signExtend(l, exprWidth(e.l, ctx));
          return (sx >> Math.min(31, r)) >>> 0;
        }
        case '+':
          return (l + r) >>> 0;
        case '-':
          return (l - r) >>> 0;
        case '*':
          return Math.imul(l, r) >>> 0;
        case '/':
          return r === 0 ? 0 : Math.floor(l / r) >>> 0;
        case '%':
          return r === 0 ? 0 : (l % r) >>> 0;
      }
      break;
    }
    case 'cond':
      return evalExpr(e.c, ctx) !== 0 ? evalExpr(e.t, ctx) : evalExpr(e.f, ctx);
    case 'concat': {
      let v = 0;
      for (const p of e.parts) {
        const w = exprWidth(p, ctx);
        v = (((v << w) >>> 0) | (evalExpr(p, ctx) & maskOf(w))) >>> 0;
      }
      return v;
    }
    case 'call': {
      const f = ctx.K.fn[e.name];
      if (!f) throw new Error('unknown function: ' + e.name);
      return f(...e.args.map((a) => evalExpr(a, ctx)));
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
      return e.op === '!' || '&|^'.includes(e.op) ? 1 : exprWidth(e.e, ctx);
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
): boolean {
  const v = evalExpr(item, ctx);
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
      const subj = evalExpr(s.subject, ctx);
      let dflt: RtStmt | null = null;
      for (const item of s.items) {
        if (item.exprs === null) {
          dflt = item.body;
          continue;
        }
        if (item.exprs.some((e) => caseMatches(s.kind, subj, e, ctx))) {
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
  const v = evalExpr(expr, ctx) >>> 0;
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
export function eval4(e: RtExpr, ctx: EvalCtx): VX {
  switch (e.type) {
    case 'num': {
      const m = maskOf(e.width);
      const x = (((e.xmask ?? 0) | (e.zmask ?? 0)) & m) >>> 0;
      return { v: (e.value & m & ~x) >>> 0, x };
    }
    case 'id': {
      if (ctx.L && e.name in ctx.L) return { v: ctx.L[e.name], x: 0 };
      const s = ctx.S[e.name];
      if (!s) throw new Error('unknown identifier: ' + e.name);
      if (s.wide) return { v: evalExpr(e, ctx), x: 0 };
      return { v: s.value, x: ((s.xmask | s.zmask) & maskOf(s.width)) >>> 0 };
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
      const m = ctx.M[e.name];
      if (idx.x) return { v: 0, x: maskOf(m.width) };
      const raw = (m.data[idx.v - m.base] ?? 0) >>> 0; // memories 2-state
      // signed memory element: extend from its declared width (idempotent)
      return {
        v: m.signed && m.width < 32 ? signExtend(raw, m.width) >>> 0 : raw,
        x: 0,
      };
    }
    case 'un': {
      const a = eval4(e.e, ctx);
      switch (e.op) {
        case '~':
          return { v: (~a.v & ~a.x) >>> 0, x: a.x };
        case '-':
          return a.x ? ALLX : { v: -a.v >>> 0, x: 0 };
        case '!':
          if (a.v !== 0) return { v: 0, x: 0 };
          return a.x !== 0 ? { v: 0, x: 1 } : { v: 1, x: 0 };
        case '&': {
          const w = maskOf(exprWidth(e.e, ctx));
          if ((~a.v & ~a.x & w) >>> 0) return { v: 0, x: 0 }; // a definite 0 bit
          return a.x !== 0 ? { v: 0, x: 1 } : { v: 1, x: 0 };
        }
        case '|':
          if (a.v !== 0) return { v: 1, x: 0 };
          return a.x !== 0 ? { v: 0, x: 1 } : { v: 0, x: 0 };
        case '^':
          return a.x !== 0 ? { v: 0, x: 1 } : { v: parity(a.v), x: 0 };
      }
      break;
    }
    case 'bin': {
      const l = eval4(e.l, ctx);
      // && / || short-circuit on a definite dominant left operand
      if (e.op === '&&' && l.v === 0 && l.x === 0) return { v: 0, x: 0 };
      if (e.op === '||' && l.v !== 0) return { v: 1, x: 0 };
      const r = eval4(e.r, ctx);
      switch (e.op) {
        case '&&':
          if (r.v === 0 && r.x === 0) return { v: 0, x: 0 };
          if (l.v !== 0 && r.v !== 0) return { v: 1, x: 0 };
          return { v: 0, x: 1 };
        case '||':
          if (r.v !== 0) return { v: 1, x: 0 };
          return l.x === 0 && r.x === 0 ? { v: 0, x: 0 } : { v: 0, x: 1 };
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
          return { v: (~(l.v ^ r.v) & ~x) >>> 0, x };
        }
        case '==':
        case '!=': {
          // LRM 5.1.8: x only when AMBIGUOUS — a bit pair that is definite on
          // both sides and differs proves inequality regardless of x bits
          const neq = ((l.v ^ r.v) & ~l.x & ~r.x) >>> 0;
          const eq = e.op === '==';
          if (neq) return { v: eq ? 0 : 1, x: 0 };
          if (l.x | r.x) return { v: 0, x: 1 };
          return { v: (l.v === r.v) === eq ? 1 : 0, x: 0 };
        }
        case '===':
          return { v: l.v === r.v && l.x === r.x ? 1 : 0, x: 0 };
        case '!==':
          return { v: l.v !== r.v || l.x !== r.x ? 1 : 0, x: 0 };
        case '<':
        case '>':
        case '<=':
        case '>=': {
          if (l.x | r.x) return { v: 0, x: 1 };
          let a = l.v,
            b = r.v;
          if (exprSigned(e.l, ctx) && exprSigned(e.r, ctx)) {
            a = signExtend(l.v, exprWidth(e.l, ctx));
            b = signExtend(r.v, exprWidth(e.r, ctx));
          }
          if (e.op === '<') return { v: a < b ? 1 : 0, x: 0 };
          if (e.op === '>') return { v: a > b ? 1 : 0, x: 0 };
          if (e.op === '<=') return { v: a <= b ? 1 : 0, x: 0 };
          return { v: a >= b ? 1 : 0, x: 0 };
        }
        case '<<':
        case '<<<':
          if (r.x) return ALLX;
          if (r.v >= 32) return { v: 0, x: 0 };
          return { v: (l.v << r.v) >>> 0, x: (l.x << r.v) >>> 0 };
        case '>>':
          if (r.x) return ALLX;
          if (r.v >= 32) return { v: 0, x: 0 };
          return { v: l.v >>> r.v, x: l.x >>> r.v };
        case '>>>': {
          if (r.x) return ALLX;
          if (!exprSigned(e.l, ctx)) {
            if (r.v >= 32) return { v: 0, x: 0 };
            return { v: l.v >>> r.v, x: l.x >>> r.v };
          }
          if (l.x) return ALLX; // unknown sign bit
          const sx = signExtend(l.v, exprWidth(e.l, ctx));
          return { v: (sx >> Math.min(31, r.v)) >>> 0, x: 0 };
        }
        case '+':
          if (l.x | r.x) return ALLX;
          return { v: (l.v + r.v) >>> 0, x: 0 };
        case '-':
          if (l.x | r.x) return ALLX;
          return { v: (l.v - r.v) >>> 0, x: 0 };
        case '*':
          if (l.x | r.x) return ALLX;
          return { v: Math.imul(l.v, r.v) >>> 0, x: 0 };
        case '/':
          if (l.x | r.x) return ALLX;
          return { v: r.v === 0 ? 0 : Math.floor(l.v / r.v) >>> 0, x: 0 };
        case '%':
          if (l.x | r.x) return ALLX;
          return { v: r.v === 0 ? 0 : (l.v % r.v) >>> 0, x: 0 };
      }
      break;
    }
    case 'cond': {
      const c = eval4(e.c, ctx);
      if (c.v !== 0) return eval4(e.t, ctx);
      if (c.x === 0) return eval4(e.f, ctx);
      // unknown condition: LRM bitwise branch merge (equal definite bits survive)
      const t = eval4(e.t, ctx),
        f = eval4(e.f, ctx);
      const x = (t.x | f.x | (t.v ^ f.v)) >>> 0;
      return { v: (t.v & f.v) >>> 0, x };
    }
    case 'concat': {
      let v = 0,
        x = 0;
      for (const p of e.parts) {
        const w = exprWidth(p, ctx);
        const r = eval4(p, ctx);
        v = (((v << w) >>> 0) | (r.v & maskOf(w))) >>> 0;
        x = (((x << w) >>> 0) | (r.x & maskOf(w))) >>> 0;
      }
      return { v, x };
    }
    case 'call': {
      // function bodies are 2-state: any x argument pessimistically yields all-x
      const args = e.args.map((a) => eval4(a, ctx));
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
export function evalZ(e: RtExpr, ctx: EvalCtx): { v: number; z: number } {
  switch (e.type) {
    case 'num':
      return {
        v: (e.value & maskOf(e.width)) >>> 0,
        z: (((e.zmask ?? 0) | (e.xmask ?? 0)) & maskOf(e.width)) >>> 0,
      };
    case 'id': {
      if (ctx.L && e.name in ctx.L) return { v: ctx.L[e.name], z: 0 };
      const s = ctx.S[e.name];
      if (s && !s.wide) return { v: s.value, z: s.zmask >>> 0 };
      return { v: evalExpr(e, ctx), z: 0 };
    }
    case 'sel':
      return { v: evalExpr(e, ctx), z: zmaskOf(e, ctx) };
    case 'cond': {
      const c = evalExpr(e.c, ctx);
      return evalZ(c !== 0 ? e.t : e.f, ctx);
    }
    case 'concat': {
      let v = 0,
        z = 0;
      for (const p of e.parts) {
        const w = exprWidth(p, ctx);
        const r = evalZ(p, ctx);
        v = (((v << w) >>> 0) | (r.v & maskOf(w))) >>> 0;
        z = (((z << w) >>> 0) | (r.z & maskOf(w))) >>> 0;
      }
      return { v, z };
    }
    default:
      return { v: evalExpr(e, ctx), z: 0 };
  }
}
