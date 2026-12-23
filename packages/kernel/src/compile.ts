/*
 * Compiled evaluators (D5): expressions and function bodies are compiled to
 * JS source and instantiated with new Function. The interpreted evaluator in
 * eval.ts is the reference; tests assert both produce identical traces. The
 * context-determined width calculus (see eval.ts) is resolved statically
 * here: W/S thread through exprSrc at compile time.
 */
import type { Case, Expr, Num } from '@owaveform/grammar';
import type { CompiledExpr, Design, RtExpr, RtFunction, RtLValue, RtStmt } from './types.js';
import { evalConstPlanesInContext, isPureConstAllowXZ, strToNum } from './constant.js';
import {
  FN_PRINT_TASKS,
  caseCtx,
  cmpCtx,
  constPos,
  evalConst,
  exprSigned,
  exprSysCastSize,
  exprWidth,
  maskOf,
  numSignExtends,
  partOf,
  resolvedCastInfo,
  selfSigned,
  selfWidth,
} from './eval.js';

interface CompileScope {
  design: Design;
  /** function-local names (compiled to L[...]) and widths */
  locals?: Record<string, number>;
  localSigned?: Record<string, boolean>;
}

function lit(n: number): string {
  return String(n >>> 0);
}

function widthOf(e: RtExpr, sc: CompileScope): number {
  const ctx = { design: sc.design, LW: sc.locals, LS: sc.localSigned };
  return sc.locals ? exprWidth(e, ctx) : selfWidth(e, ctx);
}

function signedOf(e: RtExpr, sc: CompileScope): boolean {
  const ctx = { design: sc.design, LW: sc.locals, LS: sc.localSigned };
  return sc.locals ? exprSigned(e, ctx) : selfSigned(e, ctx);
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

/** source for an index as a signed position, as `position` in eval.ts */
function positionSrc(e: RtExpr, sc: CompileScope): string {
  const w = widthOf(e, sc);
  return `(${numSrc(`(${exprSrc(e, sc)})`, w, w === 32 || signedOf(e, sc))})`;
}

type SelLike = { type: string; idx: RtExpr; msb: RtExpr; lsb: RtExpr; base: RtExpr; width: RtExpr };

/** a select's low position (a number when constant) and width */
function boundsSrc(sel: SelLike, sc: CompileScope): [number | string, number] {
  if (sel.type === 'part') return partOf(sel);
  const idx = sel.type === 'bit' ? sel.idx : sel.base;
  const w = sel.type === 'bit' ? 1 : evalConst(sel.width, new Map());
  return [idx.type === 'num' && !idx.xmask && !idx.zmask ? constPos(idx) : positionSrc(idx, sc), w];
}

function exprSrc(e: RtExpr, sc: CompileScope, W?: number, S?: boolean): string {
  if (W === undefined) {
    W = widthOf(e, sc);
    S = signedOf(e, sc);
  }
  // JS numbers carry 32 bits: anything wider runs interpreted (wide.ts)
  if (W > 32 || widthOf(e, sc) > 32) throw new Error('not compilable: wider than 32 bits');
  const sx = S === true;
  const m = lit(maskOf(W));
  switch (e.type) {
    case 'str':
      return exprSrc(strToNum(e.value), sc, W, S);
    case 'cast': {
      const c = resolvedCastInfo(e, { design: sc.design, LW: sc.locals, LS: sc.localSigned });
      const aw = Math.max(c.tw, widthOf(e.expr, sc));
      if (c.tw > 32 || aw > 32) throw new Error('not compilable: wider than 32 bits');
      const as_ = signedOf(e.expr, sc);
      const inner = `(((${exprSrc(e.expr, sc, aw, as_)}) & ${lit(maskOf(c.tw))}) >>> 0)`;
      return `(${extSrc(inner, c.tw, W, c.outS && sx)})`;
    }
    case 'num': {
      const f = (e as { fill?: string }).fill;
      if (f === 'x' || f === 'z') throw new Error('not compilable: x/z fill literal');
      if (f) return lit(f === '1' ? maskOf(W) : 0);
      // literals extend statically
      let v = (e.value & maskOf(e.width)) >>> 0;
      if (numSignExtends(e, sx) && e.width < W && e.width < 32) {
        const sh = 32 - e.width;
        v = (((v << sh) >> sh) & maskOf(W)) >>> 0;
      }
      return lit(v);
    }
    case 'id': {
      if (sc.locals && e.name in sc.locals)
        return `(${extSrc(`L[${JSON.stringify(e.name)}]`, sc.locals[e.name], W, sx)})`;
      const sig = sc.design.signals.get(e.name);
      return `(${extSrc(`S[${JSON.stringify(e.name)}].value`, sig?.width ?? 32, W, sx)})`;
    }
    case 'sel': {
      if (!sc.locals?.[e.name] && sc.design.signals.get(e.name)?.wide)
        throw new Error('not compilable: wide signal select');
      const base = exprSrc({ type: 'id', name: e.name }, sc);
      const [at, w] = boundsSrc(e.sel as SelLike, sc);
      if (typeof at === 'string') return `K.rd(${base}, ${at}, ${w})`;
      if (at >= 32 || at <= -32) return '0';
      return `((((${base}) ${at < 0 ? '<<' : '>>>'} ${Math.abs(at)}) & ${lit(maskOf(w))}) >>> 0)`;
    }
    case 'memread': {
      const mm = sc.design.memories.get(e.name);
      const mw = mm?.width ?? 32;
      const msrc = `M[${JSON.stringify(e.name)}]`;
      const raw = `(((${msrc}.data[${positionSrc(e.idx, sc)} - ${msrc}.base]) ?? 0) & ${lit(maskOf(mw))}) >>> 0`;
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
          const [cw, cs] = cmpCtx(e, { design: sc.design, LW: sc.locals, LS: sc.localSigned });
          const l = `(${exprSrc(e.l, sc, cw, cs)})`,
            r = `(${exprSrc(e.r, sc, cw, cs)})`;
          if (e.op === '==') return `(${l} === ${r} ? 1 : 0)`;
          if (e.op === '!=') return `(${l} !== ${r} ? 1 : 0)`;
          return `(${numSrc(l, cw, cs)} ${e.op} ${numSrc(r, cw, cs)} ? 1 : 0)`;
        }
        case '===':
        case '!==':
          throw new Error('not compilable: case equality needs z masks');
        case '==?':
        case '!=?': {
          const [cw, cs] = cmpCtx(e, { design: sc.design, LW: sc.locals, LS: sc.localSigned });
          const l = `(${exprSrc(e.l, sc, cw, cs)})`;
          if (isPureConstAllowXZ(e.r as Expr)) {
            const { v: rv, x: rx } = evalConstPlanesInContext(e.r as Expr, cw, cs);
            const care = Number(~rx & BigInt(maskOf(cw))) >>> 0;
            const pat = Number(rv & ~rx & BigInt(maskOf(cw))) >>> 0;
            const maskedL = `((${l} & ${lit(care)}) >>> 0)`;
            return e.op === '==?'
              ? `(${maskedL} === ${lit(pat)} ? 1 : 0)`
              : `(${maskedL} !== ${lit(pat)} ? 1 : 0)`;
          }
          if (exprHasXZOr4State(e.r, sc)) {
            throw new Error('not compilable: wildcard equality with 4-state rhs');
          }
          const r = `(${exprSrc(e.r, sc, cw, cs)})`;
          return e.op === '==?' ? `(${l} === ${r} ? 1 : 0)` : `(${l} !== ${r} ? 1 : 0)`;
        }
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
        case '**': {
          const l = `(${exprSrc(e.l, sc, W, S)})`;
          const rw = widthOf(e.r, sc);
          const rs = signedOf(e.r, sc);
          const r = `(${exprSrc(e.r, sc, rw, rs)})`;
          return `((_b,_e)=>{const _m=(1n<<${W}n)-1n;const _em=(1n<<${rw}n)-1n;const _bv=BigInt(_b>>>0)&_m;const _ev=BigInt(_e>>>0)&_em;const _bs=${sx ? `BigInt.asIntN(${W},_bv)` : '_bv'};const _es=${rs ? `BigInt.asIntN(${rw},_ev)` : '_ev'};if(_es===0n)return Number(1n&_m);if(_es<0n){if(_bs===0n)return 0;if(_bs===1n)return Number(1n&_m);if(_bs===-1n)return Number(((_es&1n)!==0n?-1n:1n)&_m);return 0;}let _res=1n&_m,_c=_bv,_k=_es;while(_k>0n){if(_k&1n)_res=(_res*_c)&_m;_k>>=1n;if(_k>0n)_c=(_c*_c)&_m;}return Number(_res);})(${l},${r})`;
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
      const fw = fd?.width ?? 32;
      const args = e.args.map((a, i) => {
        const iw = fd?.inputs[i]?.width ?? 32;
        return exprSrc(a, sc, Math.max(iw, widthOf(a, sc)), signedOf(a, sc));
      });
      return `(${extSrc(`K.fn[${JSON.stringify(e.name)}](${args.join(', ')})`, fw, W, sx)})`;
    }
    case 'sys':
      if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
        const c = exprSysCastSize(e.name, e.args[0], {
          design: sc.design,
          LW: sc.locals,
          LS: sc.localSigned,
        });
        const inner = `(${exprSrc(e.args[0], sc, c.castW, c.innerS)})`;
        return `(${extSrc(inner, c.castW, W, c.outS && sx)})`;
      }
      if (e.name === 'clog2' && e.args?.length === 1) {
        if (widthOf(e.args[0], sc) > 32) throw new Error('not compilable: wide clog2');
        const inner = `(((_v)=>{_v>>>=0;return _v<=1?0:32-Math.clz32((_v-1)>>>0);})(${exprSrc(e.args[0], sc)}))`;
        return `(${extSrc(inner, 32, W, sx)})`;
      }
      if (e.name === 'random') {
        const arg = e.args?.[0];
        let call: string;
        if (!arg) {
          call = '(K.random() >>> 0)';
        } else if (arg.type === 'id' && sc.locals && arg.name in sc.locals) {
          call = `((${arg.name} = K.random(undefined, ${arg.name}) >>> 0))`;
        } else if (arg.type === 'id' && sc.design.signals.has(arg.name)) {
          call = `(K.random(${JSON.stringify(arg.name)}) >>> 0)`;
        } else {
          call = `(K.random(undefined, ${exprSrc(arg, sc, 32, true)}) >>> 0)`;
        }
        return `(${extSrc(call, 32, W, sx)})`;
      }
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
  return caseCtx(s, { design: sc.design, LW: sc.locals, LS: sc.localSigned });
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

function exprHasXZOr4State(e: RtExpr, sc: CompileScope): boolean {
  switch (e.type) {
    case 'num':
      return !!(e.fill === 'x' || e.fill === 'z' || e.xmask || e.zmask || e.wideX || e.wideZ);
    case 'id':
      if (!sc.locals || e.name in sc.locals) return false;
      return !(sc.design.signals.get(e.name)?.twoState ?? false);
    case 'sel':
      if (!sc.locals || e.name in sc.locals) return false;
      return !(sc.design.signals.get(e.name)?.twoState ?? false);
    case 'cast':
      if (e.target.kind === 'resolved' && e.target.twoState) return false;
      return exprHasXZOr4State(e.expr, sc);
    case 'un':
      return exprHasXZOr4State(e.e, sc);
    case 'bin':
      return exprHasXZOr4State(e.l, sc) || exprHasXZOr4State(e.r, sc);
    case 'cond':
      return exprHasXZOr4State(e.c, sc) || exprHasXZOr4State(e.t, sc) || exprHasXZOr4State(e.f, sc);
    case 'concat':
      return e.parts.some((p) => exprHasXZOr4State(p, sc));
    default:
      return false;
  }
}

let genSym = 0;

function fnAssignSrc(lv: RtLValue, expr: RtExpr, sc: CompileScope): string {
  if (lv.parts) throw new Error('not compilable: lhs concat in function');
  const name = lv.name;
  if (!(sc.locals && name in sc.locals)) {
    if (lv.mem) {
      if (lv.memSlice) throw new Error('not compilable: memory slice write in function');
      const mw = sc.design.memories.get(name)?.width ?? 32;
      if (mw > 32) throw new Error('not compilable: wide memory write in function');
      const idxExpr = (lv.sel as SelLike).idx;
      const aw = Math.max(widthOf(expr, sc), mw);
      const v = `(${exprSrc(expr, sc, aw, signedOf(expr, sc))})`;
      return `K.writeMem(${JSON.stringify(name)}, ${positionSrc(idxExpr, sc)}, BigInt(((${v}) & ${lit(maskOf(mw))}) >>> 0));`;
    }
    const sig = sc.design.signals.get(name);
    const sw = sig?.width ?? 32;
    if (sw > 32) throw new Error('not compilable: wide signal write in function');
    const [at, tw] = lv.sel ? boundsSrc(lv.sel as SelLike, sc) : [0, sw];
    const aw = Math.max(widthOf(expr, sc), tw);
    const v = `(${exprSrc(expr, sc, aw, signedOf(expr, sc))})`;
    if (!lv.sel) {
      return `K.writeSig(${JSON.stringify(name)}, BigInt(((${v}) & ${lit(maskOf(sw))}) >>> 0));`;
    }
    return `K.writeSigSlice(${JSON.stringify(name)}, BigInt(${at}), ${tw}, BigInt(((${v}) & ${lit(maskOf(tw))}) >>> 0));`;
  }
  const w = sc.locals[name];
  const tgt = `L[${JSON.stringify(name)}]`;
  const [at, tw] = lv.sel ? boundsSrc(lv.sel as SelLike, sc) : [0, w];
  const aw = Math.max(widthOf(expr, sc), tw);
  const v = `(${exprSrc(expr, sc, aw, signedOf(expr, sc))})`;
  if (!lv.sel) return `${tgt} = ((${v}) & ${lit(maskOf(w))}) >>> 0;`;
  if (typeof at === 'string' || at < 0 || at + tw > w)
    return `${tgt} = K.wr(${tgt}, ${w}, ${at}, ${tw}, ${v});`;
  const m = lit(maskOf(tw));
  return `${tgt} = ((${tgt} & ~(${m} << ${at})) | (((${v}) & ${m}) << ${at})) >>> 0;`;
}

function fnStmtSrc(s: RtStmt, sc: CompileScope, fname: string, fwidth: number): string {
  switch (s.type) {
    case 'block':
      return s.stmts.map((st) => fnStmtSrc(st, sc, fname, fwidth)).join('\n');
    case 'if': {
      const t = fnStmtSrc(s.then, sc, fname, fwidth);
      const f = s.else ? fnStmtSrc(s.else, sc, fname, fwidth) : '';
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
          dflt = fnStmtSrc(item.body, sc, fname, fwidth);
          continue;
        }
        const cond = item.exprs
          .map((e) => `(${caseCondSrc(s.kind, subj, e, sc, cw, cs)})`)
          .join(' || ');
        src += `${first ? 'if' : 'else if'} (${cond}) {\n${fnStmtSrc(item.body, sc, fname, fwidth)}\n}\n`;
        first = false;
      }
      if (dflt) src += first ? `{\n${dflt}\n}\n` : `else {\n${dflt}\n}\n`;
      return src + '}';
    }
    case 'ba':
      return fnAssignSrc(s.lv as RtLValue, s.expr, sc);
    case 'for': {
      const g = `_g${genSym++}`;
      const initSrc = fnAssignSrc(s.init.lv as RtLValue, s.init.expr, sc);
      const stepPreSrc = s.stepPre
        ? s.stepPre.map((sp) => fnStmtSrc(sp, sc, fname, fwidth)).join(' ') + ' '
        : '';
      const stepSrc = stepPreSrc + fnAssignSrc(s.step.lv as RtLValue, s.step.expr, sc);
      const bodySrc = fnStmtSrc(s.body, sc, fname, fwidth);
      return `{ ${initSrc}\nfor (let ${g} = 0; (${exprSrc(s.cond, sc)}) !== 0; (() => { ${stepSrc} })()) {\nif (++${g} > 1000000) throw new Error("for loop exceeded 1M iterations");\n${bodySrc}\n} }`;
    }
    case 'while': {
      const g = `_g${genSym++}`;
      const bodySrc = fnStmtSrc(s.body, sc, fname, fwidth);
      return `{ let ${g} = 0; while ((${exprSrc(s.cond, sc)}) !== 0) {\nif (++${g} > 1000000) throw new Error("while loop exceeded 1M iterations");\n${bodySrc}\n} }`;
    }
    case 'dowhile': {
      const g = `_g${genSym++}`;
      const bodySrc = fnStmtSrc(s.body, sc, fname, fwidth);
      return `{ let ${g} = 0; do {\nif (++${g} > 1000000) throw new Error("do-while loop exceeded 1M iterations");\n${bodySrc}\n} while ((${exprSrc(s.cond, sc)}) !== 0); }`;
    }
    case 'repeat': {
      const nVar = `_n${genSym++}`;
      const iVar = `_i${genSym++}`;
      const cw = widthOf(s.count, sc);
      const cs = signedOf(s.count, sc);
      const raw = `(${exprSrc(s.count, sc, cw, cs)})`;
      const cntSrc = cs ? numSrc(raw, cw, true) : raw;
      const bodySrc = fnStmtSrc(s.body, sc, fname, fwidth);
      return `{ const ${nVar} = ${cntSrc}; if (${nVar} > 1000000) throw new Error("repeat loop exceeded 1M iterations"); for (let ${iVar} = 0; ${iVar} < ${nVar}; ${iVar}++) {\n${bodySrc}\n} }`;
    }
    case 'forever': {
      const g = `_g${genSym++}`;
      const bodySrc = fnStmtSrc(s.body, sc, fname, fwidth);
      return `{ let ${g} = 0; for (;;) {\nif (++${g} > 1000000) throw new Error("forever loop exceeded 1M iterations");\n${bodySrc}\n} }`;
    }
    case 'break':
      return 'break;';
    case 'continue':
      return 'continue;';
    case 'return': {
      if (s.expr === null) return 'return 0;';
      const assignRet = fnAssignSrc({ name: fname, sel: null }, s.expr, sc);
      return `{ ${assignRet} return L[${JSON.stringify(fname)}]; }`;
    }
    case 'taskcall': {
      if (s.isFnCall) {
        const fd = sc.design.functions.get(s.name);
        if (fd && (fd.width > 32 || fd.inputs.some((i) => i.width > 32))) {
          throw new Error('not compilable: wide statement function call');
        }
        const args = s.args.map((a, i) => {
          const iw = fd?.inputs[i]?.width ?? 32;
          return exprSrc(a, sc, Math.max(iw, widthOf(a, sc)), signedOf(a, sc));
        });
        return `K.fn[${JSON.stringify(s.name)}](${args.join(', ')});`;
      }
      throw new Error('task call inside function');
    }
    case 'syscall':
      // a printing task needs the interpreter, which has the function's
      // locals to format; the others are ignored inside a function
      if (FN_PRINT_TASKS.has(s.name)) throw new Error('not compilable: printing task in function');
      return '/* $-task in function: ignored */';
    case 'nba':
      throw new Error('non-blocking assignment inside function');
    case 'delay':
      throw new Error('delay inside function');
    case 'event':
      throw new Error('event control inside function');
    case 'wait':
      throw new Error('wait statement inside function');
    default:
      throw new Error('unsupported statement in function: ' + (s as { type?: string }).type);
  }
}

export function compileFunction(
  fn: RtFunction,
  design: Design,
): (S: unknown, M: unknown, K: unknown) => (...args: number[]) => number {
  if (fn.width > 32 || fn.inputs.some((i) => i.width > 32) || fn.locals?.some((l) => l.width > 32))
    throw new Error('not compilable: wider than 32 bits');
  const locals: Record<string, number> = Object.create(null);
  const localSigned: Record<string, boolean> = Object.create(null);
  for (const inp of fn.inputs) {
    locals[inp.name] = inp.width;
    localSigned[inp.name] = !!inp.signed;
  }
  for (const loc of fn.locals ?? []) {
    locals[loc.name] = loc.width;
    localSigned[loc.name] = !!loc.signed;
  }
  locals[fn.name] = fn.width;
  localSigned[fn.name] = !!fn.signed;
  const sc: CompileScope = { design, locals, localSigned };
  const bindArgs = fn.inputs
    .map(
      (inp, i) =>
        `  L[${JSON.stringify(inp.name)}] = ((A[${i}] ?? 0) & ${lit(maskOf(inp.width))}) >>> 0;`,
    )
    .join('\n');
  const staticLocals = (fn.locals ?? []).filter((l) => l.static);
  let staticDecl = '';
  let staticInitGuard = '';
  let staticSave = '';
  if (staticLocals.length > 0) {
    const slZero = staticLocals.map((loc) => `SL[${JSON.stringify(loc.name)}] = 0;`).join('\n');
    const slInits: string[] = [];
    for (const loc of staticLocals) {
      if (loc.init) {
        const aw = Math.max(widthOf(loc.init, sc), loc.width);
        const v = `(${exprSrc(loc.init, sc, aw, signedOf(loc.init, sc))})`;
        slInits.push(
          `    L[${JSON.stringify(loc.name)}] = ((${v}) & ${lit(maskOf(loc.width))}) >>> 0;`,
          `    SL[${JSON.stringify(loc.name)}] = L[${JSON.stringify(loc.name)}];`,
        );
      }
    }
    const zeroFrame = [
      ...fn.inputs.map((inp) => `    L[${JSON.stringify(inp.name)}] = 0;`),
      ...(fn.locals ?? []).map((loc) => `    L[${JSON.stringify(loc.name)}] = 0;`),
      `    L[${JSON.stringify(fn.name)}] = 0;`,
    ].join('\n');
    staticDecl = `let _slInit = false;\nconst SL = Object.create(null);\n${slZero}\n`;
    if (slInits.length > 0) {
      staticInitGuard = `  if (!_slInit) {\n    _slInit = true;\n    const L = Object.create(null);\n${zeroFrame}\n${slInits.join('\n')}\n  }\n`;
    }
    staticSave =
      '\n' +
      staticLocals
        .map((loc) => `    SL[${JSON.stringify(loc.name)}] = L[${JSON.stringify(loc.name)}];`)
        .join('\n');
  }
  const initLocals = (fn.locals ?? [])
    .map((loc) =>
      loc.static
        ? `  L[${JSON.stringify(loc.name)}] = SL[${JSON.stringify(loc.name)}];`
        : `  L[${JSON.stringify(loc.name)}] = 0;`,
    )
    .join('\n');
  const body = fnStmtSrc(fn.body, sc, fn.name, fn.width);
  const bodyWrapped = staticSave ? `  try {\n${body}\n  } finally {${staticSave}\n  }` : body;
  const retExpr = fn.isVoid ? '0' : `L[${JSON.stringify(fn.name)}]`;
  const src = `"use strict";
${staticDecl}return function (...A) {
${staticInitGuard}  const L = Object.create(null);
${bindArgs}
${initLocals ? initLocals + '\n' : ''}  L[${JSON.stringify(fn.name)}] = 0;
${bodyWrapped}
  return ${retExpr};
};`;
  // eslint-disable-next-line no-new-func
  return new Function('S', 'M', 'K', src) as never;
}
