/*
 * Event-driven simulation kernel (D2): time wheel + delta cycles with a
 * simplified stratified event queue — active region → NBA region → next delta.
 * Processes are generators; `#n` yields a resume scheduled n time units out.
 */
import type { Str } from '@owaveform/grammar';
import {
  formatDisplay,
  type Design,
  type KernelApi,
  type Listener,
  type Memory,
  type MemoryTable,
  type ProcDef,
  type RtExpr,
  type RtLValue,
  type RtStmt,
  type Signal,
  type SignalTable,
  type Wakeable,
} from './types.js';
import { caseMatches, evalExpr, makeInterpretedFn, maskOf, parity, type EvalCtx } from './eval.js';
import { compileExpr, compileFunction } from './compile.js';
import { collectReads } from './elaborate.js';

const FINISH = Symbol('finish');
/** Active-region thunk budget per time step (combinational loop guard). */
const ACTIVE_BUDGET = 100_000;
/** Delta cycle budget per time step. */
const DELTA_BUDGET = 10_000;

export class Kernel {
  time = 0;
  readonly S: SignalTable = Object.create(null);
  readonly M: MemoryTable = Object.create(null);
  readonly K: KernelApi & { par: typeof parity } = {
    time: 0,
    fn: Object.create(null),
    par: parity,
  };
  readonly changes = new Map<string, [number, number][]>();
  readonly output: string[] = [];
  readonly warnings: string[] = [];
  finished = false;

  private active: Wakeable[] = [];
  private nba: (() => void)[] = [];
  private future = new Map<number, Wakeable[]>();
  private futureTimes: number[] = []; // sorted ascending
  private monitors: { fmt: string; args: RtExpr[]; lastVals: number[] | null }[] = [];
  private combLoopWarned = false;
  private unknownTasks = new Set<string>();
  private readonly ctx: EvalCtx;
  private readonly evalE: (e: RtExpr) => number;

  constructor(
    readonly design: Design,
    opts: { interpret?: boolean } = {},
  ) {
    for (const [n, s] of design.signals) this.S[n] = s;
    for (const [n, m] of design.memories) this.M[n] = m;
    this.ctx = { S: this.S, M: this.M, K: this.K, design };
    for (const [n, fn] of design.functions) {
      this.K.fn[n] = opts.interpret
        ? makeInterpretedFn(fn, this.ctx)
        : compileFunction(fn, design)(this.S, this.M, this.K);
    }
    if (opts.interpret) {
      this.evalE = (e) => evalExpr(e, this.ctx);
    } else {
      const cache = new WeakMap<object, ReturnType<typeof compileExpr>>();
      this.evalE = (e) => {
        let c = cache.get(e);
        if (!c) {
          c = compileExpr(e, design);
          cache.set(e, c);
        }
        return c(this.S, this.M, this.K);
      };
    }

    // continuous assigns: level-sensitive pseudo-processes
    for (const a of design.assigns) {
      const proc = new ContAssignProc(this, a.lv, a.expr);
      const reads = collectReads(a.expr, design, new Set());
      if (a.lv.sel) {
        if (a.lv.sel.type === 'bit') collectReads(a.lv.sel.idx, design, reads);
        else {
          collectReads(a.lv.sel.msb, design, reads);
          collectReads(a.lv.sel.lsb, design, reads);
        }
      }
      this.listen(reads, { edge: null, wake: proc });
      this.enqueue(proc); // initial evaluation at t=0
    }

    // behavioral processes
    for (const def of design.processes) {
      const proc = new Process(this, def);
      switch (def.kind) {
        case 'edge':
          for (const s of def.sens)
            this.sigOrThrow(s.sig).listeners.push({ edge: s.edge, wake: proc });
          break;
        case 'comb': {
          const reads =
            def.sens.length > 0
              ? new Set(def.sens.map((s) => s.sig))
              : collectReads(def.body, design, new Set());
          this.listen(reads, { edge: null, wake: proc });
          this.enqueue(proc); // initial evaluation at t=0
          break;
        }
        case 'initial':
        case 'freerun':
          this.enqueue(proc);
          break;
      }
    }
  }

  private sigOrThrow(name: string): Signal {
    const s = this.S[name];
    if (!s) throw new Error('unknown signal: ' + name);
    return s;
  }

  private listen(names: Iterable<string>, listener: Listener): void {
    for (const n of names) {
      const s = this.S[n];
      if (s) s.listeners.push(listener);
      else this.M[n]?.listeners.push(listener);
    }
  }

  eval(e: RtExpr): number {
    return this.evalE(e);
  }

  enqueue(w: Wakeable): void {
    if (w.queued) return;
    w.queued = true;
    this.active.push(w);
  }

  scheduleAt(time: number, w: Wakeable): void {
    let q = this.future.get(time);
    if (!q) {
      q = [];
      this.future.set(time, q);
      // binary insert into sorted times
      let lo = 0,
        hi = this.futureTimes.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (this.futureTimes[mid] < time) lo = mid + 1;
        else hi = mid;
      }
      this.futureTimes.splice(lo, 0, time);
    }
    q.push(w);
  }

  /** Register a native (JS generator) process, e.g. the auto clk/rst drivers. */
  addNativeProcess(gen: () => Generator<number, void>): void {
    this.enqueue(new NativeProcess(this, gen));
  }

  writeSignal(sig: Signal, value: number): void {
    const v = (value & maskOf(sig.width)) >>> 0;
    if (sig.value === v) return;
    const old = sig.value;
    sig.value = v;
    this.recordChange(sig.name, v);
    for (const l of sig.listeners) {
      if (
        l.edge === null ||
        (l.edge === 'posedge' && (old & 1) === 0 && (v & 1) === 1) ||
        (l.edge === 'negedge' && (old & 1) === 1 && (v & 1) === 0)
      )
        this.enqueue(l.wake);
    }
  }

  writeMemory(mem: Memory, idx: number, value: number): void {
    const i = idx - mem.base;
    if (i < 0 || i >= mem.size) return; // out-of-range writes ignored (see SEMANTICS.md)
    const v = (value & maskOf(mem.width)) >>> 0;
    if (mem.data[i] === v) return;
    mem.data[i] = v;
    for (const l of mem.listeners) if (l.edge === null) this.enqueue(l.wake);
  }

  writeLValue(lv: RtLValue, value: number): void {
    if (lv.mem) {
      const mem = this.M[lv.name];
      const idx = this.eval((lv.sel as { idx: RtExpr }).idx);
      this.writeMemory(mem, idx, value);
      return;
    }
    const sig = this.sigOrThrow(lv.name);
    if (!lv.sel) {
      this.writeSignal(sig, value);
      return;
    }
    if (lv.sel.type === 'bit') {
      const i = this.eval(lv.sel.idx);
      this.writeSignal(sig, ((sig.value & ~(1 << i)) | ((value & 1) << i)) >>> 0);
    } else {
      const msb = this.eval(lv.sel.msb),
        lsb = this.eval(lv.sel.lsb);
      const m = maskOf(msb - lsb + 1);
      this.writeSignal(sig, ((sig.value & ~(m << lsb)) | ((value & m) << lsb)) >>> 0);
    }
  }

  /** NBA: RHS and target indices evaluate now, the write commits in the NBA region. */
  scheduleNBA(lv: RtLValue, value: number): void {
    if (lv.mem) {
      const mem = this.M[lv.name];
      const idx = this.eval((lv.sel as { idx: RtExpr }).idx);
      this.nba.push(() => this.writeMemory(mem, idx, value));
      return;
    }
    const sig = this.sigOrThrow(lv.name);
    if (!lv.sel) {
      this.nba.push(() => this.writeSignal(sig, value));
    } else if (lv.sel.type === 'bit') {
      const i = this.eval(lv.sel.idx);
      this.nba.push(() =>
        this.writeSignal(sig, ((sig.value & ~(1 << i)) | ((value & 1) << i)) >>> 0),
      );
    } else {
      const msb = this.eval(lv.sel.msb),
        lsb = this.eval(lv.sel.lsb);
      const m = maskOf(msb - lsb + 1);
      this.nba.push(() =>
        this.writeSignal(sig, ((sig.value & ~(m << lsb)) | ((value & m) << lsb)) >>> 0),
      );
    }
  }

  private recordChange(name: string, value: number): void {
    let arr = this.changes.get(name);
    if (!arr) {
      arr = [];
      this.changes.set(name, arr);
    }
    const last = arr[arr.length - 1];
    if (last && last[0] === this.time) {
      last[1] = value;
      // collapse glitches that return to the previous value within one time step
      const prev = arr[arr.length - 2];
      if ((prev ? prev[1] : 0) === value) arr.pop();
    } else if (!last || last[1] !== value) {
      arr.push([this.time, value]);
    }
  }

  handleSyscall(name: string, args: (RtExpr | Str)[]): void {
    switch (name) {
      case 'display':
      case 'write': {
        this.output.push(this.formatArgs(args));
        break;
      }
      case 'monitor': {
        const fmt = args[0] && (args[0] as Str).type === 'str' ? (args[0] as Str).value : '';
        const exprs = (fmt ? args.slice(1) : args) as RtExpr[];
        this.monitors.push({ fmt, args: exprs, lastVals: null });
        break;
      }
      case 'finish':
      case 'stop':
        this.finished = true;
        throw FINISH;
      case 'time':
      case 'dumpfile':
      case 'dumpvars':
      case 'timeformat':
        break; // accepted, no effect
      default:
        if (!this.unknownTasks.has(name)) {
          this.unknownTasks.add(name);
          this.warnings.push(`$${name} is not supported (ignored)`);
        }
    }
  }

  private formatArgs(args: (RtExpr | Str)[]): string {
    if (args.length === 0) return '';
    const first = args[0];
    if ((first as Str).type === 'str') {
      const vals = args.slice(1).map((a) => this.eval(a as RtExpr));
      return formatDisplay((first as Str).value, vals);
    }
    return args.map((a) => String(this.eval(a as RtExpr))).join(' ');
  }

  /** Run one full time step: active/NBA delta loop, then $monitor checks. */
  runTimeStep(): void {
    this.K.time = this.time;
    let deltas = 0;
    let ticks = 0;
    for (;;) {
      while (this.active.length) {
        const w = this.active.shift()!;
        w.queued = false;
        w.run();
        if (this.finished) {
          this.active.length = 0;
          this.nba.length = 0;
          break;
        }
        if (++ticks > ACTIVE_BUDGET) {
          this.warnCombLoop();
          this.active.length = 0;
          break;
        }
      }
      if (this.finished) break;
      if (this.nba.length && ticks <= ACTIVE_BUDGET) {
        const commits = this.nba;
        this.nba = [];
        for (const c of commits) c();
        if (++deltas > DELTA_BUDGET) {
          this.warnCombLoop();
          break;
        }
      } else break;
    }
    for (const mon of this.monitors) {
      const vals = mon.args.map((a) => this.eval(a));
      // $time does not trigger $monitor (LRM 1364-2005 §17.1.4); it only
      // formats. Compare the non-$time argument values against last print.
      const trig = vals.filter((_, i) => {
        const a = mon.args[i];
        return !(a.type === 'sys' && a.name === 'time');
      });
      const changed =
        mon.lastVals === null ||
        trig.length !== mon.lastVals.length ||
        trig.some((v, i) => v !== mon.lastVals![i]);
      if (changed) {
        mon.lastVals = trig;
        this.output.push(
          mon.fmt ? formatDisplay(mon.fmt, vals) : vals.map((v) => String(v)).join(' '),
        );
      }
    }
  }

  private warnCombLoop(): void {
    if (this.combLoopWarned) return;
    this.combLoopWarned = true;
    this.warnings.push(
      this.time === 0
        ? 'combinational loop did not settle at t=0'
        : 'combinational loop did not settle — values may be wrong',
    );
  }

  /** Run until no events remain, $finish, or maxTime is reached. Returns end time. */
  run(maxTime: number): number {
    for (;;) {
      this.runTimeStep();
      if (this.finished) return Math.min(this.time, maxTime);
      const nt = this.futureTimes[0];
      if (nt === undefined || nt > maxTime) return maxTime;
      this.futureTimes.shift();
      const q = this.future.get(nt)!;
      this.future.delete(nt);
      this.time = nt;
      for (const w of q) this.enqueue(w);
    }
  }

  /** Interpreter for process bodies; yields are `#n` delay amounts. */
  *exec(s: RtStmt): Generator<number, void> {
    switch (s.type) {
      case 'block':
        for (const st of s.stmts) yield* this.exec(st);
        break;
      case 'if':
        if (this.eval(s.cond) !== 0) yield* this.exec(s.then);
        else if (s.else) yield* this.exec(s.else);
        break;
      case 'case': {
        const subj = this.eval(s.subject);
        let dflt: RtStmt | null = null;
        let matched = false;
        for (const item of s.items) {
          if (item.exprs === null) {
            dflt = item.body;
            continue;
          }
          if (item.exprs.some((e) => this.caseMatch(s.kind, subj, e))) {
            matched = true;
            yield* this.exec(item.body);
            break;
          }
        }
        if (!matched && dflt) yield* this.exec(dflt);
        break;
      }
      case 'delay':
        yield s.n;
        if (s.stmt) yield* this.exec(s.stmt);
        break;
      case 'syscall':
        this.handleSyscall(s.name, s.args as (RtExpr | Str)[]);
        break;
      case 'nba':
        this.scheduleNBA(s.lv as RtLValue, this.eval(s.expr) >>> 0);
        break;
      case 'ba':
        this.writeLValue(s.lv as RtLValue, this.eval(s.expr) >>> 0);
        break;
      default:
        throw new Error('unsupported statement: ' + (s as { type?: string }).type);
    }
  }

  private caseMatch(kind: 'case' | 'casez' | 'casex', subj: number, item: RtExpr): boolean {
    // mirror eval.caseMatches but through this.eval so compiled mode stays compiled
    if (kind === 'case' || item.type !== 'num') return subj === this.eval(item);
    return caseMatches(kind, subj, item, this.ctx);
  }
}

/** Behavioral process (always/initial). Suspended at delays; wakes on sensitivity. */
class Process implements Wakeable {
  queued = false;
  private gen: Generator<number, void> | null = null;

  constructor(
    private kernel: Kernel,
    private def: ProcDef,
  ) {}

  run(): void {
    if (this.gen) return; // suspended at a # delay: triggers are ignored (LRM)
    this.gen = this.makeGen();
    this.resume();
  }

  private makeGen(): Generator<number, void> {
    const { kernel, def } = this;
    if (def.kind === 'freerun') {
      return (function* () {
        for (;;) yield* kernel.exec(def.body);
      })();
    }
    return kernel.exec(def.body);
  }

  private resume(): void {
    try {
      const r = this.gen!.next();
      if (r.done) {
        this.gen = null;
        return;
      }
      const delay = r.value;
      if (this.def.kind === 'comb') throw new Error('# delay inside combinational always');
      this.kernel.scheduleAt(this.kernel.time + Math.max(1, delay), {
        queued: false,
        run: () => this.resume(),
      });
    } catch (err) {
      this.gen = null;
      if (err !== FINISH) throw err;
    }
  }
}

/** Native JS generator process (auto clk/rst/input drivers). */
class NativeProcess implements Wakeable {
  queued = false;
  private gen: Generator<number, void> | null = null;

  constructor(
    private kernel: Kernel,
    private make: () => Generator<number, void>,
  ) {}

  run(): void {
    if (!this.gen) this.gen = this.make();
    this.resume();
  }

  private resume(): void {
    const r = this.gen!.next();
    if (r.done) {
      this.gen = null;
      return;
    }
    this.kernel.scheduleAt(this.kernel.time + Math.max(1, r.value), {
      queued: false,
      run: () => this.resume(),
    });
  }
}

/** Continuous assign: re-evaluate and drive on any read-set change. */
class ContAssignProc implements Wakeable {
  queued = false;

  constructor(
    private kernel: Kernel,
    private lv: RtLValue,
    private expr: RtExpr,
  ) {}

  run(): void {
    this.kernel.writeLValue(this.lv, this.kernel.eval(this.expr) >>> 0);
  }
}
