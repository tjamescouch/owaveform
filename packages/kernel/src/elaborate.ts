import type { Expr, Module, Range, Stmt } from '@owaveform/grammar';
import type { Design, Signal } from './types.js';
import { evalExpr } from './eval.js';

export function elaborate(ast: Module): Design {
  const signals = new Map<string, Signal>();
  const order: string[] = [];
  function rangeWidth(range: Range | null): number {
    if (!range) return 1;
    return evalExpr(range.msb, null, {}) - evalExpr(range.lsb, null, {}) + 1;
  }
  function declare(name: string, dir: Signal['dir'], kind: Signal['kind'], width: number): void {
    const prev = signals.get(name);
    if (prev) {
      if (dir) prev.dir = dir;
      if (kind) prev.kind = kind;
      if (width > 1 || !prev.widthSet) {
        prev.width = width;
        prev.widthSet = width > 1 || prev.widthSet;
      }
      return;
    }
    signals.set(name, {
      width,
      widthSet: width > 1,
      dir: dir || null,
      kind: kind || null,
      value: 0,
    });
    order.push(name);
  }
  for (const p of ast.ports) {
    if (p.type === 'ansi') declare(p.name, p.dir, p.kind, rangeWidth(p.range));
    else declare(p.name, null, null, 1);
  }
  const assigns: Design['assigns'] = [];
  const alwaysBlocks: Design['alwaysBlocks'] = [];
  for (const item of ast.items) {
    if (item.type === 'decl') {
      const w = rangeWidth(item.range);
      for (const n of item.names) declare(n, item.dir, item.kind, w);
      if (item.inits)
        for (const di of item.inits)
          if (di.init) assigns.push({ lv: { name: di.name, sel: null }, expr: di.init });
    } else if (item.type === 'assign') assigns.push(item);
    else if (item.type === 'always') alwaysBlocks.push(item);
  }
  const seen = new Set<string>();
  function walkExpr(e: Expr | null | undefined): void {
    if (!e || typeof e !== 'object') return;
    if (e.type === 'id') seen.add(e.name);
    if (e.type === 'sel') {
      seen.add(e.name);
      const sel = e.sel as { idx?: Expr; msb?: Expr; lsb?: Expr };
      walkExpr(sel.idx);
      walkExpr(sel.msb);
      walkExpr(sel.lsb);
    }
    const any = e as unknown as Record<string, Expr>;
    for (const k of ['l', 'r', 'e', 'c', 't', 'f', 'cond', 'expr']) walkExpr(any[k]);
    if ('parts' in e && e.parts) e.parts.forEach(walkExpr);
  }
  function walkStmt(s: Stmt | null): void {
    if (!s) return;
    if (s.type === 'block') s.stmts.forEach(walkStmt);
    else if (s.type === 'if') {
      walkExpr(s.cond);
      walkStmt(s.then);
      walkStmt(s.else);
    } else if (s.type === 'nba' || s.type === 'ba') {
      seen.add(s.lv.name);
      walkExpr(s.expr);
      if (s.lv.sel) {
        const sel = s.lv.sel as { idx?: Expr; msb?: Expr; lsb?: Expr };
        walkExpr(sel.idx);
        walkExpr(sel.msb);
        walkExpr(sel.lsb);
      }
    }
  }
  assigns.forEach((a) => {
    seen.add(a.lv.name);
    walkExpr(a.expr);
  });
  alwaysBlocks.forEach((b) => {
    b.sens.forEach((s) => seen.add(s.sig));
    walkStmt(b.body);
  });
  for (const n of seen) if (!signals.has(n)) declare(n, null, 'wire', 1);
  return { name: ast.name, signals, order, assigns, alwaysBlocks };
}
