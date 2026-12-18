/*
 * Compiled evaluators (D5): expressions and function bodies are compiled to
 * JS source and instantiated with new Function. The interpreted evaluator in
 * eval.ts is the reference; tests assert both produce identical traces. The
 * context-determined width calculus (see eval.ts) is resolved statically
 * here: W/S thread through exprSrc at compile time.
 */
import type { Case, Num } from '@owaveform/grammar';
import type { CompiledExpr, Design, RtExpr, RtFunction, RtStmt } from './types.js';
import { evalConst, exprSigned, exprWidth, maskOf } from './eval.js';

interface CompileScope {
  design: Design;
  /** function-local names (compiled to L[...]) and widths */
  locals?: Record<string, number>;
}

function lit(n: number): string {
  return String(n >>> 0);
}

function widthOf(e: RtExpr, sc: CompileScope): number {
  return exprWidth(e, { design: sc.design, LW: sc.locals });
}

function signedOf(e: RtExpr, sc: CompileScope): boolean {
  return exprSigned(e, { design: sc.design, LW: sc.locals });
}

/** source that extends a masked leaf value from its width into context (W, S) */
function extSrc(src: string, fromW: number, W: number, S: boolean): string {
  if (!S || fromW >= W || fromW >= 32) return src;
  const sh = 32 - fromW;
  return `((((${src}) << ${sh}) >> ${sh}) & ${lit(maskOf(W))}) >>> 0`;
}

/** source for the numeric (sign-interpreted) value of a W-bit pattern */
function numSrc(src: string, W: number, S: boolean): string {
  if (!S) return src;
  if (W >= 32) return `((${src}) | 0)`;
  const sh = 32 - W;
  return `(((${src}) << ${sh}) >> ${sh})`;
}

function exprSrc(e: RtExpr, sc: CompileScope, W?: number, S?: boolean): string {
  if (W === undefined) {
    W = widthOf(e, sc);
    S = signedOf(e, sc);
  }
  const sx = S === true;
  const m = lit(maskOf(W));
  switch (e.type) {
    case 'num': {
      const f = (e as { fill?: string }).fill;
      if (f === 'x' || f === 'z') throw new Error('not compilable: x/z fill literal');
      if (((e as { uwidth?: number }).uwidth ?? 0) > 32)
        // an unsized decimal of 2^31+ widens its whole expression past 32
        // bits (F113); the interpreter's wide path handles that
        throw new Error('not compilable: unsized decimal of 2^31 or more');
      if (f) return lit(f === '1' ? maskOf(W) : 0);
      // literals extend statically
      let v = (e.value & maskOf(e.width)) >>> 0;
      if (sx && e.width < W && e.width < 32) {
        const sh = 32 - e.width;
        v = (((v << sh) >> sh) & maskOf(W)) >>> 0;
      }
      return lit(v);
    }
    case 'id': {
      if (sc.locals && e.name in sc.locals)
        return `(${extSrc(`L[${JSON.stringify(e.name)}]`, sc.locals[e.name], W, sx)})`;
      const sig = sc.design.signals.get(e.name);
      if (sig?.wide) throw new Error('not compilable: wide signal read');
      return `(${extSrc(`S[${JSON.stringify(e.name)}].value`, sig?.width ?? 32, W, sx)})`;
    }
    case 'sel': {
      if (!sc.locals?.[e.name] && sc.design.signals.get(e.name)?.wide)
        throw new Error('not compilable: wide signal select');
      const base = exprSrc({ type: 'id', name: e.name }, sc);
      if (e.sel.type === 'bit') return `(((${base}) >>> (${exprSrc(e.sel.idx, sc)})) & 1)`;
      if (e.sel.type === 'part') {
        const c = new Map<string, number>();
        const msb = evalConst(e.sel.msb, c),
          lsb = evalConst(e.sel.lsb, c);
        return `(((${base}) >>> ${lit(lsb)}) & ${lit(maskOf(msb - lsb + 1))})`;
      }
      if (e.sel.type === 'minus') throw new Error('not compilable: unnormalized -: select');
      const w = evalConst(e.sel.width, new Map());
      const b = exprSrc(e.sel.base, sc);
      return `(((${b}) >= 32) ? 0 : (((${base}) >>> (${b})) & ${lit(maskOf(w))}))`;
    }
    case 'memread': {
      const mm = sc.design.memories.get(e.name);
      const mw = mm?.width ?? 32;
      const msrc = `M[${JSON.stringify(e.name)}]`;
      const raw = `(((${msrc}.data[(${exprSrc(e.idx, sc)}) - ${msrc}.base]) ?? 0) & ${lit(maskOf(mw))}) >>> 0`;
      return `(${extSrc(raw, mw, W, sx)})`;
    }
    case 'un': {
      switch (e.op) {
        case '~':
          return `((~(${exprSrc(e.e, sc, W, S)}) & ${m}) >>> 0)`;
        case '-':
          return `(((-(${exprSrc(e.e, sc, W, S)})) & ${m}) >>> 0)`;
        case '!':
          return `((${exprSrc(e.e, sc)}) === 0 ? 1 : 0)`;
        case '&':
          return `((${exprSrc(e.e, sc)}) === ${lit(maskOf(widthOf(e.e, sc)))} ? 1 : 0)`;
        case '~&':
          return `((${exprSrc(e.e, sc)}) === ${lit(maskOf(widthOf(e.e, sc)))} ? 0 : 1)`;
        case '|':
          return `((${exprSrc(e.e, sc)}) !== 0 ? 1 : 0)`;
        case '~|':
          return `((${exprSrc(e.e, sc)}) !== 0 ? 0 : 1)`;
        case '^':
          return `K.par(${exprSrc(e.e, sc)})`;
        case '~^':
        case '^~':
          return `(K.par(${exprSrc(e.e, sc)}) ^ 1)`;
      }
      break;
    }
    case 'bin': {
      switch (e.op) {
        case '||':
          return `(((${exprSrc(e.l, sc)}) !== 0 || (${exprSrc(e.r, sc)}) !== 0) ? 1 : 0)`;
        case '&&':
          return `(((${exprSrc(e.l, sc)}) !== 0 && (${exprSrc(e.r, sc)}) !== 0) ? 1 : 0)`;
        case '==':
        case '!=':
        case '<':
        case '>':
        case '<=':
        case '>=': {
          // comparison operands form their own context
          const cw = Math.max(widthOf(e.l, sc), widthOf(e.r, sc));
          const cs = signedOf(e.l, sc) && signedOf(e.r, sc);
          const l = `(${exprSrc(e.l, sc, cw, cs)})`,
            r = `(${exprSrc(e.r, sc, cw, cs)})`;
          if (e.op === '==') return `(${l} === ${r} ? 1 : 0)`;
          if (e.op === '!=') return `(${l} !== ${r} ? 1 : 0)`;
          return `(${numSrc(l, cw, cs)} ${e.op} ${numSrc(r, cw, cs)} ? 1 : 0)`;
        }
        case '===':
        case '!==':
          throw new Error('not compilable: case equality needs z masks');
        case '<<':
        case '<<<': {
          const l = `(${exprSrc(e.l, sc, W, S)})`,
            r = `(${exprSrc(e.r, sc)})`;
          return `((${r}) >= 32 ? 0 : (((${l} << ${r}) & ${m}) >>> 0))`;
        }
        case '>>': {
          const l = `(${exprSrc(e.l, sc, W, S)})`,
            r = `(${exprSrc(e.r, sc)})`;
          return `((${r}) >= 32 ? 0 : (${l} >>> ${r}))`;
        }
        case '>>>': {
          const l = `(${exprSrc(e.l, sc, W, S)})`,
            r = `(${exprSrc(e.r, sc)})`;
          if (!sx) return `((${r}) >= 32 ? 0 : (${l} >>> ${r}))`;
          return `(((${numSrc(l, W, true)} >> Math.min(31, ${r})) & ${m}) >>> 0)`;
        }
        default: {
          const l = `(${exprSrc(e.l, sc, W, S)})`,
            r = `(${exprSrc(e.r, sc, W, S)})`;
          switch (e.op) {
            case '|':
              return `((${l} | ${r}) >>> 0)`;
            case '^':
              return `((${l} ^ ${r}) >>> 0)`;
            case '^~':
            case '~^':
              return `((~(${l} ^ ${r}) & ${m}) >>> 0)`;
            case '&':
              return `((${l} & ${r}) >>> 0)`;
            case '+':
              return `(((${l} + ${r}) & ${m}) >>> 0)`;
            case '-':
              return `(((${l} - ${r}) & ${m}) >>> 0)`;
            case '*':
              return `((Math.imul(${l}, ${r}) & ${m}) >>> 0)`;
            case '/':
              return `((${r}) === 0 ? 0 : ((Math.trunc(${numSrc(l, W, sx)} / ${numSrc(r, W, sx)}) & ${m}) >>> 0))`;
            case '%':
              return `((${r}) === 0 ? 0 : (((${numSrc(l, W, sx)} % ${numSrc(r, W, sx)}) & ${m}) >>> 0))`;
          }
          throw new Error('cannot compile operator: ' + e.op);
        }
      }
      break;
    }
    case 'cond':
      return `((${exprSrc(e.c, sc)}) !== 0 ? (${exprSrc(e.t, sc, W, S)}) : (${exprSrc(e.f, sc, W, S)}))`;
    case 'concat': {
      let src = '0';
      for (const p of e.parts) {
        const w = widthOf(p, sc);
        src = `(((((${src}) << ${w}) >>> 0) | ((${exprSrc(p, sc)}) & ${lit(maskOf(w))})) >>> 0)`;
      }
      return src;
    }
    case 'call': {
      const fd = sc.design.functions.get(e.name);
      const args = e.args.map((a, i) => {
        const fw = fd?.inputs[i]?.width ?? 32;
        return exprSrc(a, sc, Math.max(fw, widthOf(a, sc)), signedOf(a, sc));
      });
      return `K.fn[${JSON.stringify(e.name)}](${args.join(', ')})`;
    }
    case 'sys':
      if (e.name === 'time') return `(K.time >>> 0)`;
      throw new Error('unsupported system function: $' + e.name);
  }
  throw new Error('cannot compile: ' + (e as { type?: string })?.type);
}

export function compileExpr(e: RtExpr, design: Design, W?: number, S?: boolean): CompiledExpr {
  const src = exprSrc(e, { design }, W, S);
  // eslint-disable-next-line no-new-func
  return new Function('S', 'M', 'K', `"use strict"; return (${src});`) as CompiledExpr;
}

/** static context of a case statement: subject and items share width and sign */
function caseCtxOf(
  s: { subject: RtExpr; items: { exprs: RtExpr[] | null }[] },
  sc: CompileScope,
): [number, boolean] {
  let w = widthOf(s.subject, sc);
  let sg = signedOf(s.subject, sc);
  for (const item of s.items) {
    for (const it of item.exprs ?? []) {
      w = Math.max(w, widthOf(it, sc));
      sg = sg && signedOf(it, sc);
    }
  }
  return [w, sg];
}

function caseCondSrc(
  kind: Case['kind'],
  subjVar: string,
  item: RtExpr,
  sc: CompileScope,
  cw: number,
  cs: boolean,
): string {
  const v = exprSrc(item, sc, cw, cs);
  if (kind === 'case' || item.type !== 'num') return `${subjVar} === (${v})`;
  const n = item as Num;
  let dc = (n.zmask ?? 0) >>> 0;
  if (kind === 'casex') dc = (dc | (n.xmask ?? 0)) >>> 0;
  if (dc === 0) return `${subjVar} === (${v})`;
  const keep = lit(~dc);
  return `((${subjVar} & ${keep}) >>> 0) === (((${v}) & ${keep}) >>> 0)`;
}

let genSym = 0;

function fnStmtSrc(s: RtStmt, sc: CompileScope, fname: string): string {
  switch (s.type) {
    case 'block':
      return s.stmts.map((st) => fnStmtSrc(st, sc, fname)).join('\n');
    case 'if': {
      const t = fnStmtSrc(s.then, sc, fname);
      const f = s.else ? fnStmtSrc(s.else, sc, fname) : '';
      return `if ((${exprSrc(s.cond, sc)}) !== 0) {\n${t}\n}${f ? ` else {\n${f}\n}` : ''}`;
    }
    case 'case': {
      const subj = `_s${genSym++}`;
      const [cw, cs] = caseCtxOf(s, sc);
      let src = `{ const ${subj} = (${exprSrc(s.subject, sc, cw, cs)});\n`;
      let first = true;
      let dflt = '';
      for (const item of s.items) {
        if (item.exprs === null) {
          dflt = fnStmtSrc(item.body, sc, fname);
          continue;
        }
        const cond = item.exprs
          .map((e) => `(${caseCondSrc(s.kind, subj, e, sc, cw, cs)})`)
          .join(' || ');
        src += `${first ? 'if' : 'else if'} (${cond}) {\n${fnStmtSrc(item.body, sc, fname)}\n}\n`;
        first = false;
      }
      if (dflt) src += first ? `{\n${dflt}\n}\n` : `else {\n${dflt}\n}\n`;
      return src + '}';
    }
    case 'ba': {
      const name = s.lv.name;
      if (!(sc.locals && name in sc.locals))
        throw new Error(`function assigns to non-local: ${name}`);
      const w = sc.locals[name];
      const tgt = `L[${JSON.stringify(name)}]`;
      // assignment context: max(RHS self width, target width), sign from the RHS
      let tw = w;
      if (s.lv.sel) {
        try {
          if (s.lv.sel.type === 'bit') tw = 1;
          else if (s.lv.sel.type === 'part') {
            const c = new Map<string, number>();
            tw = evalConst(s.lv.sel.msb, c) - evalConst(s.lv.sel.lsb, c) + 1;
          } else if (s.lv.sel.type === 'plus') tw = evalConst(s.lv.sel.width, new Map());
        } catch {
          tw = w;
        }
      }
      const aw = Math.max(widthOf(s.expr, sc), tw);
      const v = `(${exprSrc(s.expr, sc, aw, signedOf(s.expr, sc))})`;
      if (!s.lv.sel) return `${tgt} = ((${v}) & ${lit(maskOf(w))}) >>> 0;`;
      if (s.lv.sel.type === 'bit') {
        const i = `(${exprSrc(s.lv.sel.idx, sc)})`;
        return `${tgt} = ((${tgt} & ~(1 << ${i})) | (((${v}) & 1) << ${i})) >>> 0;`;
      }
      if (s.lv.sel.type === 'part') {
        const c = new Map<string, number>();
        const msb = evalConst(s.lv.sel.msb, c),
          lsb = evalConst(s.lv.sel.lsb, c);
        const m = lit(maskOf(msb - lsb + 1));
        return `${tgt} = ((${tgt} & ~(${m} << ${lit(lsb)})) | (((${v}) & ${m}) << ${lit(lsb)})) >>> 0;`;
      }
      if (s.lv.sel.type !== 'plus') throw new Error('not compilable: select form');
      const bw = evalConst(s.lv.sel.width, new Map());
      const bsrc = `(${exprSrc(s.lv.sel.base, sc)})`;
      const bm = lit(maskOf(bw));
      return `${tgt} = ((${tgt} & ~(${bm} << ${bsrc})) | (((${v}) & ${bm}) << ${bsrc})) >>> 0;`;
    }
    case 'syscall':
      return '/* $-task in function: ignored */';
    case 'nba':
      throw new Error('non-blocking assignment inside function');
    case 'delay':
      throw new Error('delay inside function');
    default:
      throw new Error('unsupported statement in function: ' + (s as { type?: string }).type);
  }
}

export function compileFunction(
  fn: RtFunction,
  design: Design,
): (S: unknown, M: unknown, K: unknown) => (...args: number[]) => number {
  const locals: Record<string, number> = Object.create(null);
  for (const inp of fn.inputs) locals[inp.name] = inp.width;
  locals[fn.name] = fn.width;
  const sc: CompileScope = { design, locals };
  const bindArgs = fn.inputs
    .map(
      (inp, i) =>
        `L[${JSON.stringify(inp.name)}] = ((A[${i}] ?? 0) & ${lit(maskOf(inp.width))}) >>> 0;`,
    )
    .join('\n');
  const body = fnStmtSrc(fn.body, sc, fn.name);
  const src = `"use strict";
return function (...A) {
  const L = Object.create(null);
${bindArgs}
  L[${JSON.stringify(fn.name)}] = 0;
${body}
  return L[${JSON.stringify(fn.name)}];
};`;
  // eslint-disable-next-line no-new-func
  return new Function('S', 'M', 'K', src) as never;
}
