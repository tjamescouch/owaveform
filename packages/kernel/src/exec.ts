import type { LValue, Stmt } from '@owaveform/grammar';
import type { Design, Env } from './types.js';
import { evalExpr, makeEnv, writeLValue } from './eval.js';

/**
 * Settle continuous assigns to a fixpoint. Returns false if the loop guard
 * (64 iterations) fired, i.e. a combinational loop did not converge.
 */
export function settleComb(design: Design): boolean {
  for (let iter = 0; iter < 64; iter++) {
    let changed = false;
    const env = makeEnv(design);
    for (const a of design.assigns) {
      const v = evalExpr(a.expr, design, env) >>> 0;
      const sig = design.signals.get(a.lv.name)!;
      const before = sig.value;
      writeLValue(design, a.lv, v);
      if (sig.value !== before) {
        changed = true;
        env[a.lv.name] = sig.value;
      }
    }
    if (!changed) return true;
  }
  return false;
}

export function runSeqBlocks(design: Design, edges: Set<string>): void {
  const nbaQueue: { lv: LValue; value: number }[] = [];
  for (const blk of design.alwaysBlocks) {
    if (!blk.sens.some((s) => edges.has(s.edge + ':' + s.sig))) continue;
    const env = makeEnv(design);
    execStmt(blk.body, design, env, nbaQueue);
  }
  for (const q of nbaQueue) writeLValue(design, q.lv, q.value);
}

export function execStmt(
  s: Stmt,
  design: Design,
  env: Env,
  nbaQueue: { lv: LValue; value: number }[],
): void {
  switch (s.type) {
    case 'block':
      for (const st of s.stmts) execStmt(st, design, env, nbaQueue);
      break;
    case 'if':
      if (evalExpr(s.cond, design, env) !== 0) execStmt(s.then, design, env, nbaQueue);
      else if (s.else) execStmt(s.else, design, env, nbaQueue);
      break;
    case 'nba':
      nbaQueue.push({ lv: s.lv, value: evalExpr(s.expr, design, env) >>> 0 });
      break;
    case 'ba': {
      const v = evalExpr(s.expr, design, env) >>> 0;
      writeLValue(design, s.lv, v);
      env[s.lv.name] = design.signals.get(s.lv.name)!.value;
      break;
    }
  }
}
