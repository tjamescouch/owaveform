/*
 * Event-driven simulation kernel (D2): time wheel + delta cycles with a
 * simplified stratified event queue — active region → NBA region → next delta.
 * Processes are generators; `#n` yields a resume scheduled n time units out.
 */
import type { Str } from '@owaveform/grammar';
import {
  formatDisplay,
  type Design,
  type DisplayArg,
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
  assignCtx,
  bigLitCaseItemEq,
  bigLitTruthy,
  caseCtx,
  containsBigLit,
  eval4,
  evalConst,
  evalBigLitSelf,
  evalExpr,
  evalZ,
  exprSigned,
  exprWidth,
  makeInterpretedFn,
  maskOf,
  parity,
  readWideBits,
  writeWideBits,
  evalWideConst,
  type EvalCtx,
  type VX,
} from './eval.js';
import { compileExpr, compileFunction } from './compile.js';
import { collectReads } from './elaborate.js';

const FINISH = Symbol('finish');
/** Active-region thunk budget per time step (combinational loop guard):
 * this floor, or this many evaluations per continuous assign if that is
 * more. A loop-free design settles in at most as many evaluations per
 * assign as there are paths to it, and deep gate networks glitch
 * hundreds of times, so a fixed budget stops legal designs early (D21). */
const ACTIVE_BUDGET = 100_000;
const ACTIVE_BUDGET_PER_ASSIGN = 1_000;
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
  readonly changes = new Map<string, [number, number, number][]>();
  readonly output: string[] = [];
  readonly warnings: string[] = [];
  private readonly activeBudget: number;
  finished = false;

  private active: Wakeable[] = [];
  private nba: (() => void)[] = [];
  private future = new Map<number, Wakeable[]>();
  private futureTimes: number[] = []; // sorted ascending
  private monitors: { fmt: string; args: RtExpr[]; lastVals: DisplayArg[] | null }[] = [];
  private combLoopWarned = false;
  private unknownTasks = new Set<string>();
  private readonly ctx: EvalCtx;
  private readonly evalE: (e: RtExpr) => number;

  constructor(
    readonly design: Design,
    opts: { interpret?: boolean } = {},
  ) {
    this.activeBudget = Math.max(ACTIVE_BUDGET, ACTIVE_BUDGET_PER_ASSIGN * design.assigns.length);
    for (const [n, s] of design.signals) this.S[n] = s;
    for (const [n, m] of design.memories) this.M[n] = m;
    // seed t=0 entries so traces and VCD dumps are honest about initial x (D13)
    for (const s of design.signals.values()) this.recordChange(s.name, s.value, s.xmask);
    this.ctx = { S: this.S, M: this.M, K: this.K, design };
    for (const [n, fn] of design.functions) {
      if (opts.interpret) {
        this.K.fn[n] = makeInterpretedFn(fn, this.ctx);
      } else {
        // a function the compiler refuses (an unsized decimal of 2^31 or
        // more, F124) falls back to the interpreted reference instead of
        // stopping the whole simulation in the constructor
        try {
          this.K.fn[n] = compileFunction(fn, design)(this.S, this.M, this.K);
        } catch {
          this.K.fn[n] = makeInterpretedFn(fn, this.ctx);
        }
      }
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

  /** four-state dual-plane evaluation — the datapath evaluator, always interpreted (D13) */
  eval4(e: RtExpr, W?: number, S?: boolean): VX {
    return eval4(e, this.ctx, W, S);
  }

  /** dual (value, zmask) evaluation — tristate drivers are always interpreted */
  evalWithZ(e: RtExpr, W?: number, S?: boolean): { v: number; z: number } {
    return evalZ(e, this.ctx, W, S);
  }

  /** context of an assignment to `lv` (see the width calculus in eval.ts) */
  assignCtx(lv: RtLValue, expr: RtExpr): [number, boolean] {
    return assignCtx(lv, expr, this.ctx);
  }

  /**
   * The combinational block currently executing, if any. A comb block's own
   * blocking writes must not wake it: the block is not waiting at its @(*)
   * while it runs, so in Verilog it never sees its own changes (F117).
   * Everything else — other blocks, continuous assigns — wakes as usual.
   */
  runningProc: Wakeable | null = null;

  enqueue(w: Wakeable): void {
    if (w.queued || w === this.runningProc) return;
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

  writeSignal(sig: Signal, value: number, xmask = 0): void {
    if (sig.wide) {
      this.writeWide(sig, 0, sig.width, value, true); // wide signals stay 2-state
      return;
    }
    const m = maskOf(sig.width);
    const rawX = (xmask & m) >>> 0;
    // a 2-state signal (bit, int) folds x to 0 on every write, as Icarus
    // does, not only at initialization (F118)
    const x = sig.twoState ? 0 : rawX;
    const v = (value & m & ~rawX) >>> 0;
    if (sig.value === v && sig.xmask === x) return;
    const oldV = sig.value,
      oldU = sig.xmask | sig.zmask;
    sig.value = v;
    sig.xmask = x;
    this.recordChange(sig.name, v, x | sig.zmask);
    this.wake(sig, oldV & 1, oldU & 1, v & 1, (x | sig.zmask) & 1);
  }

  /** tristate resolution result: value (x/z bits already 0) + xmask + zmask */
  writeResolved(sig: Signal, value: number, xmask: number, zmask: number): void {
    const m = maskOf(sig.width);
    const rawZ = (zmask & m) >>> 0;
    const rawX = (xmask & m & ~rawZ) >>> 0;
    // 2-state signals fold x and z to 0 (F118)
    const z = sig.twoState ? 0 : rawZ;
    const x = sig.twoState ? 0 : rawX;
    const v = (value & ~rawZ & ~rawX & m) >>> 0;
    if (sig.value === v && sig.zmask === z && sig.xmask === x) return;
    const oldV = sig.value,
      oldU = sig.xmask | sig.zmask;
    sig.value = v;
    sig.zmask = z;
    sig.xmask = x;
    this.recordChange(sig.name, v, x | z);
    this.wake(sig, oldV & 1, oldU & 1, v & 1, (x | z) & 1);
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
    this.recordChange(sig.name, words[0] >>> 0, 0);
    this.wake(sig, oldLsb, 0, words[0] & 1, 0);
  }

  /** whole write of a wide signal from full-width words (F47) */
  private writeWideWords(sig: Signal, src: Uint32Array): void {
    const words = sig.wide!;
    const oldLsb = words[0] & 1;
    let changed = false;
    for (let i = 0; i < words.length; i++) {
      const v = (src[i] ?? 0) >>> 0;
      if (words[i] !== v) {
        words[i] = v;
        changed = true;
      }
    }
    const top = sig.width % 32;
    if (top) {
      const last = words.length - 1;
      const m = maskOf(top);
      if ((words[last] & ~m) >>> 0) {
        words[last] = (words[last] & m) >>> 0;
      }
    }
    if (!changed) return;
    sig.value = words[0] >>> 0;
    this.recordChange(sig.name, words[0] >>> 0, 0);
    this.wake(sig, oldLsb, 0, words[0] & 1, 0);
  }

  /** a whole assign to a wide target: full precision for constants (F47) */
  wideWholeWrite(lv: RtLValue, expr: RtExpr, value: number): boolean {
    if (lv.sel || lv.mem) return false;
    const sig = this.S[lv.name];
    if (!sig || !sig.wide) return false;
    const words = evalWideConst(expr, sig.width);
    if (words) {
      this.writeWideWords(sig, words);
      return true;
    }
    this.writeSignal(sig, value);
    return true;
  }

  /**
   * LSB edge detection over the 4-state {0, 1, X} lattice (z counts as X):
   * posedge is any transition toward 1 (0→1, 0→X, X→1), negedge toward 0.
   */
  private wake(sig: Signal, oldV: number, oldU: number, newV: number, newU: number): void {
    const o = oldU ? 2 : oldV;
    const n = newU ? 2 : newV;
    for (const l of sig.listeners) {
      if (
        l.edge === null ||
        (l.edge === 'posedge' && o !== n && o !== 1 && n !== 0) ||
        (l.edge === 'negedge' && o !== n && o !== 0 && n !== 1)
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

  writeLValue(lv: RtLValue, value: number, xmask = 0): void {
    if (lv.mem) {
      const mem = this.M[lv.name];
      const idx = this.eval((lv.sel as { idx: RtExpr }).idx);
      this.writeMemory(mem, idx, value); // memories stay 2-state: x folds to 0
      return;
    }
    const sig = this.sigOrThrow(lv.name);
    if (!lv.sel) {
      this.writeSignal(sig, value, xmask);
      return;
    }
    const [lo, w] = this.selRange(lv.sel as never);
    if (sig.wide) {
      this.writeWide(sig, lo, w, value);
      return;
    }
    const m = maskOf(w);
    this.writeSignal(
      sig,
      ((sig.value & ~(m << lo)) | ((value & m) << lo)) >>> 0,
      ((sig.xmask & ~(m << lo)) | ((xmask & m) << lo)) >>> 0,
    );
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
  scheduleNBA(lv: RtLValue, value: number, xmask = 0): void {
    if (lv.mem) {
      const mem = this.M[lv.name];
      const idx = this.eval((lv.sel as { idx: RtExpr }).idx);
      this.nba.push(() => this.writeMemory(mem, idx, value));
      return;
    }
    const sig = this.sigOrThrow(lv.name);
    if (!lv.sel) {
      this.nba.push(() => this.writeSignal(sig, value, xmask));
      return;
    }
    const [lo, w] = this.selRange(lv.sel as never);
    this.nba.push(() => {
      if (sig.wide) {
        this.writeWide(sig, lo, w, value);
        return;
      }
      const m = maskOf(w);
      this.writeSignal(
        sig,
        ((sig.value & ~(m << lo)) | ((value & m) << lo)) >>> 0,
        ((sig.xmask & ~(m << lo)) | ((xmask & m) << lo)) >>> 0,
      );
    });
  }

  private recordChange(name: string, value: number, xmask: number): void {
    xmask >>>= 0; // OR-ing planes can go negative in JS when bit 31 is set
    let arr = this.changes.get(name);
    if (!arr) {
      arr = [];
      this.changes.set(name, arr);
    }
    const last = arr[arr.length - 1];
    if (last && last[0] === this.time) {
      last[1] = value;
      last[2] = xmask;
      // collapse glitches that return to the previous value within one time step
      const prev = arr[arr.length - 2];
      if (prev && prev[1] === value && prev[2] === xmask) arr.pop();
    } else if (!last || last[1] !== value || last[2] !== xmask) {
      arr.push([this.time, value, xmask]);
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

  /** evaluate a $display/$monitor argument with x plane and static width */
  private dispArg(e: RtExpr): DisplayArg {
    // a display argument is self-determined: an expression holding a 2^31+
    // decimal is wider than 32 bits there, and Icarus prints the full value
    // (3000000000 + 5 prints 3000000005), so it goes the wide path (F113)
    const wide = evalBigLitSelf(e, this.ctx);
    if (wide) {
      return {
        v: Number(wide.big & 0xffffffffn) >>> 0,
        x: 0,
        w: wide.w,
        s: wide.s,
        big: wide.big,
      };
    }
    const r = this.eval4(e);
    return { v: r.v, x: r.x, w: exprWidth(e, this.ctx), s: exprSigned(e, this.ctx) };
  }

  private formatArgs(args: (RtExpr | Str)[]): string {
    if (args.length === 0) return '';
    const first = args[0];
    if ((first as Str).type === 'str') {
      const vals = args.slice(1).map((a) => this.dispArg(a as RtExpr));
      return formatDisplay((first as Str).value, vals);
    }
    return args.map((a) => formatDisplay('%0d', [this.dispArg(a as RtExpr)])).join(' ');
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
          this.drainActive();
          this.nba.length = 0;
          break;
        }
        if (++ticks > this.activeBudget) {
          this.warnCombLoop();
          this.drainActive();
          break;
        }
      }
      if (this.finished) break;
      if (this.nba.length && ticks <= this.activeBudget) {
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
      const vals = mon.args.map((a) => this.dispArg(a));
      // $time does not trigger $monitor (LRM 1364-2005 §17.1.4); it only
      // formats. Compare the non-$time argument values (and x planes) against
      // the last print — an x→0 transition must retrigger.
      const trig = vals.filter((_, i) => {
        const a = mon.args[i];
        return !(a.type === 'sys' && a.name === 'time');
      });
      const changed =
        mon.lastVals === null ||
        trig.length !== mon.lastVals.length ||
        trig.some((p, i) => p.v !== mon.lastVals![i].v || p.x !== mon.lastVals![i].x);
      if (changed) {
        mon.lastVals = trig;
        this.output.push(
          mon.fmt
            ? formatDisplay(mon.fmt, vals)
            : vals.map((p) => formatDisplay('%0d', [p])).join(' '),
        );
      }
    }
  }

  /**
   * Empty the active queue, resetting queued flags — a wakeable abandoned
   * with queued=true could never be enqueued again (F117's freeze).
   */
  private drainActive(): void {
    for (const w of this.active) w.queued = false;
    this.active.length = 0;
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
      case 'if': {
        // an unknown condition executes the else branch (LRM: x/z is not true);
        // a condition holding a 2^31+ decimal tests at its full width (F127)
        const bt = bigLitTruthy(s.cond, this.ctx);
        if (bt !== null ? bt : this.eval4(s.cond).v !== 0) yield* this.exec(s.then);
        else if (s.else) yield* this.exec(s.else);
        break;
      }
      case 'case': {
        const [cw, cs] = caseCtx(s, this.ctx);
        const subj = this.eval4(s.subject, cw, cs);
        let dflt: RtStmt | null = null;
        let matched = false;
        for (const item of s.items) {
          if (item.exprs === null) {
            dflt = item.body;
            continue;
          }
          if (item.exprs.some((e) => this.caseMatch(s.kind, subj, e, cw, cs))) {
            matched = true;
            yield* this.exec(item.body);
            break;
          }
        }
        if (!matched && dflt) yield* this.exec(dflt);
        break;
      }
      case 'for': {
        const init = this.eval4(s.init.expr, ...this.assignCtx(s.init.lv as RtLValue, s.init.expr));
        this.writeLValue(s.init.lv as RtLValue, init.v, init.x);
        let guard = 0;
        const loops = (): boolean => {
          const bt = bigLitTruthy(s.cond, this.ctx);
          return bt !== null ? bt : this.eval4(s.cond).v !== 0;
        };
        while (loops()) {
          yield* this.exec(s.body);
          const step = this.eval4(
            s.step.expr,
            ...this.assignCtx(s.step.lv as RtLValue, s.step.expr),
          );
          this.writeLValue(s.step.lv as RtLValue, step.v, step.x);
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
      case 'nba': {
        const r = this.eval4(s.expr, ...this.assignCtx(s.lv as RtLValue, s.expr));
        const lv = s.lv as RtLValue;
        const sig = !lv.sel && !lv.mem ? this.S[lv.name] : undefined;
        if (sig && sig.wide) {
          this.nba.push(() => this.wideWholeWrite(lv, s.expr, r.v));
        } else {
          this.scheduleNBA(lv, r.v, r.x);
        }
        break;
      }
      case 'ba': {
        const r = this.eval4(s.expr, ...this.assignCtx(s.lv as RtLValue, s.expr));
        if (!this.wideWholeWrite(s.lv as RtLValue, s.expr, r.v)) {
          this.writeLValue(s.lv as RtLValue, r.v, r.x);
        }
        break;
      }
      default:
        throw new Error('unsupported statement: ' + (s as { type?: string }).type);
    }
  }

  private caseMatch(
    kind: 'case' | 'casez' | 'casex',
    subj: VX,
    item: RtExpr,
    cw?: number,
    cs?: boolean,
  ): boolean {
    if (containsBigLit(item)) {
      // a 2^31+ decimal item compares at its own width, so a 32-bit
      // subject never aliases it; it has no x bits, so a subject with
      // any x or z cannot case-equal it (F127)
      if (subj.x) return false;
      const r = bigLitCaseItemEq(subj.v, cw ?? 32, cs ?? false, item, this.ctx);
      if (r !== null) return r;
    }
    const it = this.eval4(item, cw, cs);
    // plain case is case equality (x must match x); casez/casex widen the
    // item's literal z (and x) bits into don't-cares
    let dc = 0;
    if (kind !== 'case' && item.type === 'num') {
      const f = (item as { fill?: string }).fill;
      if (f === 'z' || (kind === 'casex' && f === 'x')) {
        // a fill literal replicates across the subject's width (F119)
        dc = maskOf(cw ?? 32);
      } else {
        dc = ((item.zmask ?? 0) | (kind === 'casex' ? (item.xmask ?? 0) : 0)) >>> 0;
      }
    }
    return (
      (subj.v & ~dc) >>> 0 === (it.v & ~dc) >>> 0 && (subj.x & ~dc) >>> 0 === (it.x & ~dc) >>> 0
    );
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
    // while a process executes it is not waiting at its sensitivity list,
    // so events made by its own blocking writes must not re-wake it:
    // F117 for combinational blocks, F129 for clocked ones. The marker
    // also covers a continuation after a # delay, which enters here
    // directly without run().
    const prev = this.kernel.runningProc;
    this.kernel.runningProc = this;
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
    } finally {
      this.kernel.runningProc = prev;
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
  private readonly cw: number;
  private readonly cs: boolean;

  constructor(
    private kernel: Kernel,
    private lv: RtLValue,
    private expr: RtExpr,
  ) {
    [this.cw, this.cs] = kernel.assignCtx(lv, expr);
  }

  run(): void {
    const r = this.kernel.eval4(this.expr, this.cw, this.cs);
    if (!this.kernel.wideWholeWrite(this.lv, this.expr, r.v)) {
      this.kernel.writeLValue(this.lv, r.v, r.x);
    }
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
  slots: { v: number; x: number; z: number }[];

  get sigName(): string {
    return this.sig.name;
  }

  constructor(
    private kernel: Kernel,
    private sig: Signal,
    nDrivers: number,
  ) {
    const full = maskOf(sig.width);
    this.slots = Array.from({ length: nDrivers }, () => ({ v: 0, x: 0, z: full }));
  }

  resolve(): void {
    const full = maskOf(this.sig.width);
    let value = 0;
    let x = 0;
    let z = full;
    for (const s of this.slots) {
      const drive = (~s.z & full) >>> 0;
      value = ((value & ~drive) | (s.v & drive)) >>> 0;
      x = ((x & ~drive) | (s.x & drive)) >>> 0;
      z = (z & s.z) >>> 0;
    }
    this.kernel.writeResolved(this.sig, value, x, z);
  }
}

class TristateDriverProc implements Wakeable {
  queued = false;
  private readonly cw: number;
  private readonly cs: boolean;

  constructor(
    private kernel: Kernel,
    private net: TristateNet,
    private index: number,
    private expr: RtExpr,
  ) {
    [this.cw, this.cs] = kernel.assignCtx({ name: net.sigName, sel: null }, expr);
  }

  run(): void {
    // value and x planes come from the datapath evaluator; the z-lite plane
    // (z-transparent shapes only) splits eval4's unknowns into true z vs x
    const r = this.kernel.eval4(this.expr, this.cw, this.cs);
    const z = this.kernel.evalWithZ(this.expr, this.cw, this.cs).z;
    const x = (r.x & ~z) >>> 0;
    const slot = this.net.slots[this.index];
    if (slot.v === r.v && slot.x === x && slot.z === z) return;
    slot.v = r.v;
    slot.x = x;
    slot.z = z;
    this.net.resolve();
  }
}
