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
import {
  caseMatches,
  evalConst,
  evalExpr,
  evalZ,
  makeInterpretedFn,
  maskOf,
  parity,
  readWideBits,
  writeWideBits,
  type EvalCtx,
} from './eval.js';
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
      // compile lazily; expressions the compiler can't handle (wide signals,
      // case equality) fall back to the interpreted reference permanently
      const cache = new Map<object, ReturnType<typeof compileExpr> | null>();
      this.evalE = (e) => {
        let c = cache.get(e);
        if (c === undefined) {
          try {
            c = compileExpr(e, design);
          } catch {
            c = null;
          }
          cache.set(e, c);
        }
        return c ? c(this.S, this.M, this.K) : evalExpr(e, this.ctx);
      };
    }

    // continuous assigns. Whole-signal drivers that use z literals — or that
    // share a net with other whole-signal drivers — go through tristate
    // resolution; everything else is a plain level-sensitive pseudo-process.
    const wholeBySig = new Map<Signal, typeof design.assigns>();
    const selective: typeof design.assigns = [];
    for (const a of design.assigns) {
      const sig = !a.lv.mem && !a.lv.sel ? this.S[a.lv.name] : undefined;
      if (sig) {
        let list = wholeBySig.get(sig);
        if (!list) wholeBySig.set(sig, (list = []));
        list.push(a);
      } else selective.push(a);
    }
    const listenAssign = (a: (typeof design.assigns)[number], proc: Wakeable) => {
      const reads = collectReads(a.expr, design, new Set());
      if (a.lv.sel) {
        const sel = a.lv.sel as {
          type: string;
          idx?: RtExpr;
          msb?: RtExpr;
          lsb?: RtExpr;
          base?: RtExpr;
        };
        if (sel.type === 'bit') collectReads(sel.idx!, design, reads);
        else if (sel.type === 'part') {
          collectReads(sel.msb!, design, reads);
          collectReads(sel.lsb!, design, reads);
        } else collectReads(sel.base!, design, reads);
      }
      this.listen(reads, { edge: null, wake: proc });
      this.enqueue(proc); // initial evaluation at t=0
    };
    for (const [sig, drivers] of wholeBySig) {
      // every whole-signal assign resolves through the z-aware path so high
      // impedance propagates through plain copies (e.g. port connections)
      if (sig.wide) {
        if (drivers.length > 1 || drivers.some((a) => hasZLiteral(a.expr)))
          throw new Error(`tristate drivers on wide signal ${sig.name} are not supported`);
        const a = drivers[0];
        const proc = new ContAssignProc(this, a.lv, a.expr);
        listenAssign(a, proc);
        continue;
      }
      const net = new TristateNet(this, sig, drivers.length);
      drivers.forEach((a, i) => {
        const proc = new TristateDriverProc(this, net, i, a.expr);
        listenAssign(a, proc);
      });
      // publish the initial all-z state so === z watchers see it before t=0
      net.resolve();
    }
    for (const a of selective) {
      const proc = new ContAssignProc(this, a.lv, a.expr);
      listenAssign(a, proc);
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

  /** dual (value, zmask) evaluation — tristate drivers are always interpreted */
  evalWithZ(e: RtExpr): { v: number; z: number } {
    return evalZ(e, this.ctx);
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
    if (sig.wide) {
      this.writeWide(sig, 0, sig.width, value, true);
      return;
    }
    const v = (value & maskOf(sig.width)) >>> 0;
    const first = !sig.written;
    sig.written = true;
    if (sig.value === v) {
      // x -> v on the first write: no value change, but edges fire (LRM)
      if (first) this.wake(sig, v & 1 ? 0 : 1, v & 1);
      return;
    }
    const old = sig.value;
    sig.value = v;
    this.recordChange(sig.name, v);
    this.wake(sig, first ? (v & 1 ? 0 : 1) : old & 1, v & 1);
  }

  /** tristate resolution result: value (z bits already 0) + zmask */
  writeResolved(sig: Signal, value: number, zmask: number): void {
    const m = maskOf(sig.width);
    const z = (zmask & m) >>> 0;
    const v = (value & ~z & m) >>> 0;
    const driven = z !== m;
    const first = driven && !sig.written;
    if (driven) sig.written = true;
    if (sig.value === v && sig.zmask === z) {
      if (first) this.wake(sig, v & 1 ? 0 : 1, v & 1);
      return;
    }
    const old = sig.value;
    const valueChanged = sig.value !== v;
    sig.value = v;
    sig.zmask = z;
    if (valueChanged) this.recordChange(sig.name, v);
    this.wake(sig, first ? (v & 1 ? 0 : 1) : old & 1, v & 1);
  }

  /** write bits [lo, lo+w) of a wide signal (whole=true zeroes the rest) */
  private writeWide(sig: Signal, lo: number, w: number, value: number, whole = false): void {
    const words = sig.wide!;
    const oldLsb = words[0] & 1;
    let changed = false;
    if (whole) {
      for (let i = 1; i < words.length; i++) {
        if (words[i] !== 0) {
          words[i] = 0;
          changed = true;
        }
      }
      changed = writeWideBits(words, 0, Math.min(32, sig.width), value) || changed;
    } else {
      changed = writeWideBits(words, lo, w, value);
    }
    if (!changed) return;
    sig.value = words[0] >>> 0; // low word mirrors for traces/plain reads
    this.recordChange(sig.name, words[0] >>> 0);
    this.wake(sig, oldLsb, words[0] & 1);
  }

  private wake(sig: Signal, oldLsb: number, newLsb: number): void {
    for (const l of sig.listeners) {
      if (
        l.edge === null ||
        (l.edge === 'posedge' && oldLsb === 0 && newLsb === 1) ||
        (l.edge === 'negedge' && oldLsb === 1 && newLsb === 0)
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
    const [lo, w] = this.selRange(lv.sel as never);
    if (sig.wide) {
      this.writeWide(sig, lo, w, value);
      return;
    }
    const m = maskOf(w);
    this.writeSignal(sig, ((sig.value & ~(m << lo)) | ((value & m) << lo)) >>> 0);
  }

  /** resolve a select to [low bit, width] with runtime index evaluation */
  private selRange(sel: {
    type: string;
    idx?: RtExpr;
    msb?: RtExpr;
    lsb?: RtExpr;
    base?: RtExpr;
    width?: RtExpr;
  }): [number, number] {
    if (sel.type === 'bit') return [this.eval(sel.idx!), 1];
    if (sel.type === 'part') {
      const msb = this.eval(sel.msb!),
        lsb = this.eval(sel.lsb!);
      return [lsb, msb - lsb + 1];
    }
    return [this.eval(sel.base!), evalConst(sel.width!, new Map())];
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
      return;
    }
    const [lo, w] = this.selRange(lv.sel as never);
    this.nba.push(() => {
      if (sig.wide) {
        this.writeWide(sig, lo, w, value);
        return;
      }
      const m = maskOf(w);
      this.writeSignal(sig, ((sig.value & ~(m << lo)) | ((value & m) << lo)) >>> 0);
    });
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
      case 'for': {
        this.writeLValue(s.init.lv as RtLValue, this.eval(s.init.expr) >>> 0);
        let guard = 0;
        while (this.eval(s.cond) !== 0) {
          yield* this.exec(s.body);
          this.writeLValue(s.step.lv as RtLValue, this.eval(s.step.expr) >>> 0);
          if (++guard > 1_000_000) throw new Error('for loop exceeded 1M iterations');
        }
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

/** does this expression contain an x/z literal anywhere? */
function hasZLiteral(e: RtExpr): boolean {
  if (!e || typeof e !== 'object') return false;
  if (e.type === 'num') return !!(e.zmask || e.xmask);
  for (const k of ['l', 'r', 'e', 'c', 't', 'f', 'idx'] as const) {
    const sub = (e as unknown as Record<string, RtExpr>)[k];
    if (sub && hasZLiteral(sub)) return true;
  }
  if ('parts' in e && Array.isArray(e.parts)) return e.parts.some(hasZLiteral);
  if ('args' in e && Array.isArray((e as { args?: RtExpr[] }).args))
    return (e as { args: RtExpr[] }).args.some(hasZLiteral);
  if ('sel' in e && e.sel) {
    const sel = e.sel as unknown as Record<string, RtExpr>;
    for (const k of ['idx', 'msb', 'lsb', 'base', 'width'])
      if (sel[k] && hasZLiteral(sel[k])) return true;
  }
  return false;
}

/** resolution state for a net with tristate / multiple whole-signal drivers */
class TristateNet {
  slots: { v: number; z: number }[];

  constructor(
    private kernel: Kernel,
    private sig: Signal,
    nDrivers: number,
  ) {
    const full = maskOf(sig.width);
    this.slots = Array.from({ length: nDrivers }, () => ({ v: 0, z: full }));
  }

  resolve(): void {
    const full = maskOf(this.sig.width);
    let value = 0;
    let z = full;
    for (const s of this.slots) {
      const drive = (~s.z & full) >>> 0;
      value = ((value & ~drive) | (s.v & drive)) >>> 0;
      z = (z & s.z) >>> 0;
    }
    this.kernel.writeResolved(this.sig, value, z);
  }
}

class TristateDriverProc implements Wakeable {
  queued = false;

  constructor(
    private kernel: Kernel,
    private net: TristateNet,
    private index: number,
    private expr: RtExpr,
  ) {}

  run(): void {
    const { v, z } = this.kernel.evalWithZ(this.expr);
    const slot = this.net.slots[this.index];
    if (slot.v === v && slot.z === z) return;
    slot.v = v;
    slot.z = z;
    this.net.resolve();
  }
}
