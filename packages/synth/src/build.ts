// Elaborated Design -> Netlist (ROADMAP stage 1). The width/signedness
// calculus is the kernel's own exprWidth/exprSigned (D14: single-sourced).
// Arithmetic cells are 32-bit; truncation happens at named-signal
// boundaries, matching how the kernel itself evaluates.
import type { Design, ProcDef, RtExpr, RtLValue, RtStmt } from '@owaveform/kernel';
import { evalConst, exprSigned, exprWidth, maskOf } from '@owaveform/kernel';
import type { Cell, Dff, Edge, MemWrite, Net, Netlist } from './ir.js';
import { SynthError } from './ir.js';

const NO_PARAMS = new Map<string, number>();

class Builder {
  nets: Net[] = [];
  cells: Cell[] = [];
  dffs: Dff[] = [];
  memWrites: MemWrite[] = [];
  /** named signal -> net carrying its (pre-edge) value */
  private sigNets = new Map<string, number>();
  private constNets = new Map<number, number>();

  constructor(readonly design: Design) {}

  net(width: number, signed: boolean): number {
    const id = this.nets.length;
    this.nets.push({ id, width, signed });
    return id;
  }

  sig(name: string): number {
    let n = this.sigNets.get(name);
    if (n === undefined) {
      const s = this.design.signals.get(name);
      if (!s) throw new SynthError(`unknown signal '${name}'`);
      if (s.width > 32) throw new SynthError(`signal '${name}' is wider than 32 bits`);
      if (s.signed && s.width < 32)
        throw new SynthError(
          `signed signal '${name}' is narrower than 32 bits (the kernel reads it ` +
            `zero-extended in arithmetic, deviating from Icarus; see SEMANTICS.md)`,
        );
      n = this.net(s.width, s.signed);
      this.cells.push({ kind: 'sig', name, out: n });
      this.sigNets.set(name, n);
    }
    return n;
  }

  /** Literals carry their raw masked bits on a 32-bit net, exactly as the
   * kernel evaluates them; signedness acts only through cast cells. */
  const32(value: number, width: number): number {
    const v = (value & maskOf(width)) >>> 0;
    let n = this.constNets.get(v);
    if (n === undefined) {
      n = this.net(32, false);
      this.cells.push({ kind: 'const', out: n, value: v, width: 32, signed: false });
      this.constNets.set(v, n);
    }
    return n;
  }

  /** Reinterpret a value at (width, signed): the kernel's signExtend(v, w). */
  cast(net: number, width: number): number {
    const src = this.nets[net];
    if (src.width === width && src.signed) return net;
    const out = this.net(width, true);
    this.cells.push({ kind: 'cast', a: net, out });
    return out;
  }

  /** Build cells for an expression; returns the net holding its value. */
  expr(e: RtExpr): number {
    const ctx = { design: this.design };
    switch (e.type) {
      case 'num':
        return this.const32(e.value, e.width);
      case 'id':
        return this.sig(e.name);
      case 'sel': {
        if (e.sel.type === 'bit') {
          const out = this.net(1, false);
          this.cells.push({ kind: 'bitsel', name: e.name, idx: this.expr(e.sel.idx), out });
          return out;
        }
        if (e.sel.type === 'part') {
          const msb = evalConst(e.sel.msb, NO_PARAMS);
          const lsb = evalConst(e.sel.lsb, NO_PARAMS);
          const out = this.net(msb - lsb + 1, false);
          this.cells.push({ kind: 'slice', name: e.name, msb, lsb, out });
          return out;
        }
        throw new SynthError(`indexed part-select on '${e.name}' (stage 2)`);
      }
      case 'memread': {
        const m = this.design.memories.get(e.name);
        if (!m) throw new SynthError(`unknown memory '${e.name}'`);
        const out = this.net(m.width, m.signed);
        this.cells.push({ kind: 'memrd', mem: e.name, addr: this.expr(e.idx), out });
        return out;
      }
      case 'un': {
        if ('&|^'.includes(e.op)) throw new SynthError(`reduction '${e.op}' (stage 2)`);
        const out = this.net(e.op === '!' ? 1 : 32, false);
        this.cells.push({ kind: 'un', op: e.op, a: this.expr(e.e), out });
        return out;
      }
      case 'bin': {
        if (e.op === '===' || e.op === '!==')
          throw new SynthError(`4-state comparison '${e.op}' is not synthesizable`);
        const one = ['||', '&&', '==', '!=', '<', '>', '<=', '>='].includes(e.op);
        let a = this.expr(e.l);
        let b = this.expr(e.r);
        // the kernel's two signed reinterpretation points (see SEMANTICS.md)
        if (['<', '>', '<=', '>='].includes(e.op) && exprSigned(e.l, ctx) && exprSigned(e.r, ctx)) {
          a = this.cast(a, exprWidth(e.l, ctx));
          b = this.cast(b, exprWidth(e.r, ctx));
        } else if (e.op === '>>>' && exprSigned(e.l, ctx)) {
          a = this.cast(a, exprWidth(e.l, ctx));
        }
        const out = this.net(one ? 1 : 32, false);
        this.cells.push({ kind: 'bin', op: e.op, a, b, out });
        return out;
      }
      case 'cond':
        return this.mux(this.expr(e.c), this.expr(e.t), this.expr(e.f));
      case 'concat': {
        const parts = e.parts.map((p) => ({ net: this.expr(p), width: exprWidth(p, ctx) }));
        const out = this.net(
          parts.reduce((a, p) => a + p.width, 0),
          false,
        );
        this.cells.push({ kind: 'concat', parts, out });
        return out;
      }
      case 'repl': {
        const count = evalConst(e.count, NO_PARAMS);
        const part: RtExpr = e.parts.length === 1 ? e.parts[0] : { type: 'concat', parts: e.parts };
        const pw = exprWidth(part, ctx);
        const out = this.net(count * pw, false);
        this.cells.push({ kind: 'repl', count, part: this.expr(part), partWidth: pw, out });
        return out;
      }
      case 'call':
        throw new SynthError(`function call '${e.name}' (stage 2)`);
      case 'sys':
        throw new SynthError(`system function '$${e.name}' is not synthesizable`);
    }
    throw new SynthError(`unsupported expression '${(e as { type: string }).type}'`);
  }

  mux(sel: number, t: number, f: number): number {
    if (t === f) return t;
    const out = this.net(32, false);
    this.cells.push({ kind: 'mux', sel, t, f, out });
    return out;
  }

  and(a: number | null, b: number): number {
    if (a === null) return b;
    const out = this.net(1, false);
    this.cells.push({ kind: 'bin', op: '&&', a, b, out });
    return out;
  }

  not(a: number): number {
    const out = this.net(1, false);
    this.cells.push({ kind: 'un', op: '!', a, out });
    return out;
  }
}

/** Symbolic execution of one @(edge clk) body. NBA right-hand sides read
 * pre-edge values, so expressions always build against base signal nets;
 * `env` only accumulates what each register will load at the edge. */
function execEdge(b: Builder, proc: ProcDef): void {
  if (proc.sens.length !== 1 || proc.sens[0].edge === null)
    throw new SynthError(
      `edge process with sensitivity '${proc.sens.map((s) => `${s.edge ?? ''} ${s.sig}`).join(', ')}' (one clock, stage 1)`,
    );
  const clk = proc.sens[0].sig;
  const edge = proc.sens[0].edge as Edge;
  const env = new Map<string, number>();

  const hold = (base: Map<string, number>, name: string): number => base.get(name) ?? b.sig(name);

  const walk = (s: RtStmt | null, env: Map<string, number>, pc: number | null): void => {
    if (!s) return;
    switch (s.type) {
      case 'block':
        for (const st of s.stmts) walk(st, env, pc);
        return;
      case 'if': {
        const c = b.expr(s.cond);
        const envT = new Map(env);
        const envF = new Map(env);
        walk(s.then, envT, b.and(pc, c));
        walk(s.else, envF, b.and(pc, b.not(c)));
        for (const k of new Set([...envT.keys(), ...envF.keys()])) {
          const t = envT.has(k) ? envT.get(k)! : hold(env, k);
          const f = envF.has(k) ? envF.get(k)! : hold(env, k);
          env.set(k, b.mux(c, t, f));
        }
        return;
      }
      case 'case': {
        if (s.kind !== 'case') throw new SynthError(`${s.kind} (stage 2)`);
        const subj = b.expr(s.subject);
        const items = s.items.filter((i) => i.exprs !== null);
        const dflt = s.items.find((i) => i.exprs === null);
        // first match wins; default only when nothing matched
        const desugar = (i: number, env: Map<string, number>, pc: number | null): void => {
          if (i === items.length) {
            if (dflt) walk(dflt.body, env, pc);
            return;
          }
          let c: number | null = null;
          for (const label of items[i].exprs!) {
            const eq = b.net(1, false);
            b.cells.push({ kind: 'bin', op: '==', a: subj, b: b.expr(label), out: eq });
            c = c === null ? eq : orNet(b, c, eq);
          }
          const envT = new Map(env);
          const envF = new Map(env);
          walk(items[i].body, envT, b.and(pc, c!));
          desugar(i + 1, envF, b.and(pc, b.not(c!)));
          for (const k of new Set([...envT.keys(), ...envF.keys()])) {
            const t = envT.has(k) ? envT.get(k)! : hold(env, k);
            const f = envF.has(k) ? envF.get(k)! : hold(env, k);
            env.set(k, b.mux(c!, t, f));
          }
        };
        desugar(0, env, pc);
        return;
      }
      case 'nba': {
        const rhs = b.expr(s.expr);
        const lv = s.lv as RtLValue;
        if (lv.mem) {
          if (!s.lv.sel || s.lv.sel.type !== 'bit')
            throw new SynthError(`memory write to '${s.lv.name}' without a word index`);
          b.memWrites.push({
            mem: lv.name,
            addr: b.expr(s.lv.sel.idx),
            data: rhs,
            en: pc,
            clk,
            edge,
          });
          return;
        }
        if (s.lv.sel)
          throw new SynthError(`part/bit-select assignment to '${s.lv.name}' (stage 2)`);
        env.set(s.lv.name, rhs);
        return;
      }
      case 'ba':
        throw new SynthError(`blocking assignment to '${s.lv.name}' in an edge process (stage 2)`);
      case 'for':
        throw new SynthError('for loop in an edge process (stage 2)');
      case 'delay':
        throw new SynthError('delay in an edge process (testbench construct)');
      case 'syscall':
        throw new SynthError(`$${s.name} in an edge process (testbench construct)`);
    }
  };

  walk(proc.body, env, null);
  for (const [q, d] of env) {
    if (b.dffs.some((f) => f.q === q))
      throw new SynthError(`register '${q}' is written from two edge processes`);
    b.dffs.push({ q, d, clk, edge });
  }
}

function orNet(b: Builder, a: number, c: number): number {
  const out = b.net(1, false);
  b.cells.push({ kind: 'bin', op: '||', a, b: c, out });
  return out;
}

/** A comb process is synthesizable at stage 1 only as a single full-signal
 * blocking assign (the `always @(*) y = expr;` shape sel2rtl emits). */
function combTarget(proc: ProcDef): { name: string; expr: RtExpr } {
  let s: RtStmt = proc.body;
  while (s.type === 'block' && s.stmts.length === 1) s = s.stmts[0];
  if (s.type === 'ba' && !s.lv.sel && !(s.lv as RtLValue).mem)
    return { name: s.lv.name, expr: s.expr };
  throw new SynthError('comb process with control flow (stage 2)');
}

/** An initial block is synthesizable only as a constant memory init (ROM). */
function romInit(
  design: Design,
  body: RtStmt,
  into: Map<string, { idx: number; value: number }[]>,
): void {
  const stmts = body.type === 'block' ? body.stmts : [body];
  for (const s of stmts) {
    if (s.type !== 'ba' || !(s.lv as RtLValue).mem || !s.lv.sel || s.lv.sel.type !== 'bit')
      throw new SynthError('initial block is not a constant memory init (testbench construct)');
    let idx: number, value: number;
    try {
      idx = evalConst(s.lv.sel.idx, NO_PARAMS);
      value = evalConst(s.expr, NO_PARAMS);
    } catch {
      throw new SynthError(`non-constant initial write to '${s.lv.name}'`);
    }
    const m = design.memories.get(s.lv.name);
    if (!m) throw new SynthError(`initial write to unknown memory '${s.lv.name}'`);
    let list = into.get(s.lv.name);
    if (!list) into.set(s.lv.name, (list = []));
    list.push({ idx, value: (value & maskOf(m.width)) >>> 0 });
  }
}

export function synthesize(design: Design): Netlist {
  const b = new Builder(design);
  const roms = new Map<string, { idx: number; value: number }[]>();
  const wires = new Map<string, number>();

  const drive = (name: string, net: number): void => {
    const s = design.signals.get(name);
    if (!s) throw new SynthError(`assignment to unknown signal '${name}'`);
    if (s.dir === 'input') throw new SynthError(`assignment to input port '${name}'`);
    if (wires.has(name)) throw new SynthError(`'${name}' has two combinational drivers`);
    wires.set(name, net);
  };

  for (const a of design.assigns) {
    if (a.lv.mem || a.lv.sel)
      throw new SynthError(`continuous assign to a select of '${a.lv.name}' (stage 2)`);
    drive(a.lv.name, b.expr(a.expr));
  }
  for (const p of design.processes) {
    if (p.kind === 'edge') execEdge(b, p);
    else if (p.kind === 'comb') {
      const { name, expr } = combTarget(p);
      drive(name, b.expr(expr));
    } else if (p.kind === 'initial') romInit(design, p.body, roms);
    else throw new SynthError('free-running process (testbench construct)');
  }

  for (const f of b.dffs)
    if (wires.has(f.q)) throw new SynthError(`'${f.q}' has both a comb driver and a flop`);

  const ports = [];
  for (const name of design.order) {
    const s = design.signals.get(name)!;
    if (s.dir === 'inout') throw new SynthError(`inout port '${name}' (tristate, stage 2+)`);
    if (s.dir) ports.push({ name, dir: s.dir, width: s.width, signed: s.signed });
  }

  return {
    name: design.name,
    ports,
    wires: [...wires].map(([name, net]) => {
      const s = design.signals.get(name)!;
      return { name, width: s.width, signed: s.signed, drive: net };
    }),
    regs: b.dffs.map((f) => {
      const s = design.signals.get(f.q)!;
      return { name: f.q, width: s.width, signed: s.signed };
    }),
    memories: [...design.memories.values()].map((m) => ({
      name: m.name,
      width: m.width,
      size: m.size,
      base: m.base,
      signed: m.signed,
      init: roms.get(m.name) ?? [],
    })),
    nets: b.nets,
    cells: b.cells,
    dffs: b.dffs,
    memWrites: b.memWrites,
  };
}
