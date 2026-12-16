/*
 * Compiled evaluators (D5): expressions and function bodies are compiled to
 * JS source and instantiated with new Function. The interpreted evaluator in
 * eval.ts is the reference; tests assert both produce identical traces.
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

function exprSrc(e: RtExpr, sc: CompileScope): string {
  switch (e.type) {
    case 'num':
      return lit(e.value & maskOf(e.width));
    case 'id':
      if (sc.locals && e.name in sc.locals) return `L[${JSON.stringify(e.name)}]`;
      if (sc.design.signals.get(e.name)?.wide) throw new Error('not compilable: wide signal read');
      return `S[${JSON.stringify(e.name)}].value`;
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
      const m = `M[${JSON.stringify(e.name)}]`;
      const raw = `(((${m}.data[(${exprSrc(e.idx, sc)}) - ${m}.base]) ?? 0) >>> 0)`;
      if (mm?.signed && mm.width < 32) {
        const sh = 32 - mm.width;
        return `((((${raw}) << ${sh}) >> ${sh}) >>> 0)`;
      }
      return raw;
    }
    case 'un': {
      const v = exprSrc(e.e, sc);
      switch (e.op) {
        case '~':
          return `((~(${v})) >>> 0)`;
        case '!':
          return `((${v}) === 0 ? 1 : 0)`;
        case '-':
          return `((-(${v})) >>> 0)`;
        case '&':
          return `((${v}) === ${lit(maskOf(widthOf(e.e, sc)))} ? 1 : 0)`;
        case '|':
          return `((${v}) !== 0 ? 1 : 0)`;
        case '^':
          return `K.par(${v})`;
      }
      break;
    }
    case 'bin': {
      const l = `(${exprSrc(e.l, sc)})`,
        r = `(${exprSrc(e.r, sc)})`;
      switch (e.op) {
        case '||':
          return `((${l} !== 0 || ${r} !== 0) ? 1 : 0)`;
        case '&&':
          return `((${l} !== 0 && ${r} !== 0) ? 1 : 0)`;
        case '|':
          return `((${l} | ${r}) >>> 0)`;
        case '^':
          return `((${l} ^ ${r}) >>> 0)`;
        case '^~':
        case '~^':
          return `((~(${l} ^ ${r})) >>> 0)`;
        case '&':
          return `((${l} & ${r}) >>> 0)`;
        case '==':
          return `(${l} === ${r} ? 1 : 0)`;
        case '!=':
          return `(${l} !== ${r} ? 1 : 0)`;
        case '<':
        case '>':
        case '<=':
        case '>=': {
          const jsOp = e.op;
          if (
            exprSigned(e.l, { design: sc.design, LW: sc.locals }) &&
            exprSigned(e.r, { design: sc.design, LW: sc.locals })
          ) {
            const wl = widthOf(e.l, sc),
              wr = widthOf(e.r, sc);
            const sxl = wl >= 32 ? `(${l} | 0)` : `((${l} << ${32 - wl}) >> ${32 - wl})`;
            const sxr = wr >= 32 ? `(${r} | 0)` : `((${r} << ${32 - wr}) >> ${32 - wr})`;
            return `(${sxl} ${jsOp} ${sxr} ? 1 : 0)`;
          }
          return `(${l} ${jsOp} ${r} ? 1 : 0)`;
        }
        case '===':
        case '!==':
          throw new Error('not compilable: case equality needs z masks');
        case '<<':
        case '<<<':
          return `((${r}) >= 32 ? 0 : ((${l} << ${r}) >>> 0))`;
        case '>>':
          return `((${r}) >= 32 ? 0 : (${l} >>> ${r}))`;
        case '>>>': {
          if (!exprSigned(e.l, { design: sc.design, LW: sc.locals }))
            return `((${r}) >= 32 ? 0 : (${l} >>> ${r}))`;
          const wl = widthOf(e.l, sc);
          const sxl = wl >= 32 ? `(${l} | 0)` : `((${l} << ${32 - wl}) >> ${32 - wl})`;
          return `((${sxl} >> Math.min(31, ${r})) >>> 0)`;
        }
        case '+':
          return `((${l} + ${r}) >>> 0)`;
        case '-':
          return `((${l} - ${r}) >>> 0)`;
        case '*':
          return `(Math.imul(${l}, ${r}) >>> 0)`;
        case '/':
          return `((${r}) === 0 ? 0 : (Math.floor(${l} / ${r}) >>> 0))`;
        case '%':
          return `((${r}) === 0 ? 0 : ((${l} % ${r}) >>> 0))`;
      }
      throw new Error('cannot compile operator: ' + e.op);
    }
    case 'cond':
      return `((${exprSrc(e.c, sc)}) !== 0 ? (${exprSrc(e.t, sc)}) : (${exprSrc(e.f, sc)}))`;
    case 'concat': {
      let src = '0';
      for (const p of e.parts) {
        const w = widthOf(p, sc);
        src = `(((((${src}) << ${w}) >>> 0) | ((${exprSrc(p, sc)}) & ${lit(maskOf(w))})) >>> 0)`;
      }
      return src;
    }
    case 'call':
      return `K.fn[${JSON.stringify(e.name)}](${e.args.map((a) => exprSrc(a, sc)).join(', ')})`;
    case 'sys':
      if (e.name === 'time') return `(K.time >>> 0)`;
      throw new Error('unsupported system function: $' + e.name);
  }
  throw new Error('cannot compile: ' + (e as { type?: string })?.type);
}

function widthOf(e: RtExpr, sc: CompileScope): number {
  return exprWidth(e, { design: sc.design, LW: sc.locals });
}

export function compileExpr(e: RtExpr, design: Design): CompiledExpr {
  const src = exprSrc(e, { design });
  // eslint-disable-next-line no-new-func
  return new Function('S', 'M', 'K', `"use strict"; return (${src});`) as CompiledExpr;
}

function caseCondSrc(kind: Case['kind'], subjVar: string, item: RtExpr, sc: CompileScope): string {
  const v = exprSrc(item, sc);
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
      let src = `{ const ${subj} = (${exprSrc(s.subject, sc)});\n`;
      let first = true;
      let dflt = '';
      for (const item of s.items) {
        if (item.exprs === null) {
          dflt = fnStmtSrc(item.body, sc, fname);
          continue;
        }
        const cond = item.exprs.map((e) => `(${caseCondSrc(s.kind, subj, e, sc)})`).join(' || ');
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
      const v = `(${exprSrc(s.expr, sc)})`;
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
