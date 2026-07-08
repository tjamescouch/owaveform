import type { Expr } from '@owaveform/grammar';
import type { LValue } from '@owaveform/grammar';
import type { Design, Env } from './types.js';

export function maskOf(w: number): number {
  return w >= 32 ? 0xffffffff : ((1 << w) - 1) >>> 0;
}

export function evalExpr(e: Expr, design: Design | null, env: Env): number {
  switch (e.type) {
    case 'num':
      return (e.value & maskOf(e.width)) >>> 0;
    case 'id':
      if (env && e.name in env) return env[e.name];
      throw new Error('unknown identifier: ' + e.name);
    case 'sel': {
      const v = evalExpr({ type: 'id', name: e.name }, design, env);
      if (e.sel.type === 'bit') {
        const i = evalExpr(e.sel.idx, design, env);
        return (v >>> i) & 1;
      }
      const msb = evalExpr(e.sel.msb, design, env),
        lsb = evalExpr(e.sel.lsb, design, env);
      return (v >>> lsb) & maskOf(msb - lsb + 1);
    }
    case 'un': {
      const v = evalExpr(e.e, design, env);
      switch (e.op) {
        case '~':
          return ~v >>> 0;
        case '!':
          return v === 0 ? 1 : 0;
        case '-':
          return -v >>> 0;
        case '&': {
          const w = exprWidth(e.e, design);
          return v === maskOf(w) ? 1 : 0;
        }
        case '|':
          return v !== 0 ? 1 : 0;
        case '^': {
          let x = v,
            p = 0;
          while (x) {
            p ^= x & 1;
            x >>>= 1;
          }
          return p;
        }
      }
      break;
    }
    case 'bin': {
      const l = evalExpr(e.l, design, env) >>> 0,
        r = evalExpr(e.r, design, env) >>> 0;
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
      return evalExpr(e.c, design, env) !== 0
        ? evalExpr(e.t, design, env)
        : evalExpr(e.f, design, env);
    case 'concat': {
      let v = 0;
      for (const p of e.parts) {
        const w = exprWidth(p, design);
        v = (((v << w) >>> 0) | (evalExpr(p, design, env) & maskOf(w))) >>> 0;
      }
      return v;
    }
  }
  throw new Error('cannot evaluate: ' + (e as { type?: string })?.type);
}

export function exprWidth(e: Expr, design: Design | null): number {
  switch (e.type) {
    case 'num':
      return e.width;
    case 'id': {
      const s = design && design.signals.get(e.name);
      return s ? s.width : 32;
    }
    case 'sel':
      if (e.sel.type === 'bit') return 1;
      return evalExpr(e.sel.msb, design, {}) - evalExpr(e.sel.lsb, design, {}) + 1;
    case 'un':
      return e.op === '!' || '&|^'.includes(e.op) ? 1 : exprWidth(e.e, design);
    case 'bin':
      if (['||', '&&', '==', '!=', '<', '>', '<=', '>='].includes(e.op)) return 1;
      if (e.op === '<<' || e.op === '>>') return exprWidth(e.l, design);
      return Math.max(exprWidth(e.l, design), exprWidth(e.r, design));
    case 'cond':
      return Math.max(exprWidth(e.t, design), exprWidth(e.f, design));
    case 'concat':
      return e.parts.reduce((a, p) => a + exprWidth(p, design), 0);
  }
  return 32;
}

export function makeEnv(design: Design): Env {
  const env: Env = {};
  for (const [n, s] of design.signals) env[n] = s.value;
  return env;
}

export function writeLValue(design: Design, lv: LValue, value: number): void {
  const sig = design.signals.get(lv.name);
  if (!sig) throw new Error('assignment to undeclared signal: ' + lv.name);
  if (!lv.sel) {
    sig.value = (value & maskOf(sig.width)) >>> 0;
    return;
  }
  const env = makeEnv(design);
  if (lv.sel.type === 'bit') {
    const i = evalExpr(lv.sel.idx, design, env);
    sig.value = ((sig.value & ~(1 << i)) | ((value & 1) << i)) >>> 0;
  } else {
    const msb = evalExpr(lv.sel.msb, design, env),
      lsb = evalExpr(lv.sel.lsb, design, env);
    const m = maskOf(msb - lsb + 1);
    sig.value = ((sig.value & ~(m << lsb)) | ((value & m) << lsb)) >>> 0;
  }
}
