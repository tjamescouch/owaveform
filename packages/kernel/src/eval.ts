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
      if (s) return s.value;
      throw new Error('unknown identifier: ' + e.name);
    }
    case 'sel': {
      const v = evalExpr({ type: 'id', name: e.name }, ctx);
      if (e.sel.type === 'bit') {
        const i = evalExpr(e.sel.idx, ctx);
        return (v >>> i) & 1;
      }
      const msb = evalExpr(e.sel.msb, ctx),
        lsb = evalExpr(e.sel.lsb, ctx);
      return (v >>> lsb) & maskOf(msb - lsb + 1);
    }
    case 'memread': {
      const m = ctx.M[e.name];
      const i = evalExpr(e.idx, ctx) - m.base;
      return (m.data[i] ?? 0) >>> 0;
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
          return l < r ? 1 : 0;
        case '>':
          return l > r ? 1 : 0;
        case '<=':
          return l <= r ? 1 : 0;
        case '>=':
          return l >= r ? 1 : 0;
        case '<<':
          return r >= 32 ? 0 : (l << r) >>> 0;
        case '>>':
          return r >= 32 ? 0 : l >>> r;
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
      return evalConst(e.sel.msb, c) - evalConst(e.sel.lsb, c) + 1;
    }
    case 'memread':
      return ctx.design.memories.get(e.name)?.width ?? 32;
    case 'un':
      return e.op === '!' || '&|^'.includes(e.op) ? 1 : exprWidth(e.e, ctx);
    case 'bin':
      if (['||', '&&', '==', '!=', '<', '>', '<=', '>='].includes(e.op)) return 1;
      if (e.op === '<<' || e.op === '>>') return exprWidth(e.l, ctx);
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
    case 'ba': {
      const L = ctx.L!,
        LW = ctx.LW!;
      const name = s.lv.name;
      if (!(name in L)) throw new Error(`function assigns to non-local: ${name}`);
      const w = LW[name];
      const v = evalExpr(s.expr, ctx) >>> 0;
      if (!s.lv.sel) {
        L[name] = (v & maskOf(w)) >>> 0;
      } else if (s.lv.sel.type === 'bit') {
        const i = evalExpr(s.lv.sel.idx, ctx);
        L[name] = ((L[name] & ~(1 << i)) | ((v & 1) << i)) >>> 0;
      } else {
        const msb = evalExpr(s.lv.sel.msb, ctx),
          lsb = evalExpr(s.lv.sel.lsb, ctx);
        const m = maskOf(msb - lsb + 1);
        L[name] = ((L[name] & ~(m << lsb)) | ((v & m) << lsb)) >>> 0;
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
