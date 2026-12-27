/*
 * Event-driven simulation kernel (D2): time wheel + delta cycles with a
 * simplified stratified event queue — active region → NBA region → next delta.
 * Processes are generators; `#n` yields a resume scheduled n time units out.
 */
import type { Expr, Str, TaskCall } from '@owaveform/grammar';
import { evalDisplayConstant, evalFoldedLosslessDisplay } from './constant.js';
import {
  formatDisplay,
  type Change,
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
  caseCtx,
  computeFnNeeds4,
  eval4,
  evalConst,
  evalExpr,
  evalRepeatCount,
  evalZ,
  exprCarriesLossless,
  exprDisplaySize,
  lvalueWidth,
  make4StateFn,
  makeInterpretedFn,
  maskOf,
  parity,
  readWideBits,
  writeWideBits,
  makeWideFn,
  partOf,
  readBits,
  selBounds,
  writeBits,
  type EvalCtx,
  type VX,
  selfSigned,
  selfWidth,
} from './eval.js';
import {
  caseIsWide,
  caseMatchBig,
  evalBig,
  evalZBig,
  hasWide,
  indexOf,
  insertPlanes,
  isTrue,
  low32,
  maskB,
  readMem,
  signalPlanes,
  type VXB,
} from './wide.js';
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
    fnBig: Object.create(null),
    fn4: Object.create(null),
    fnNeeds4: Object.create(null),
    par: parity,
    rd: readBits,
    wr: writeBits,
  };
  readonly changes = new Map<string, Change[]>();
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
  private rngSeed = 0;
  private ctx: EvalCtx;
  /** above zero while an expression is evaluated a second time (see evalWithZ) */
  private mutedFnTasks = 0;
  private readonly evalE: (e: RtExpr) => number;
  private readonly traceEnabled: boolean;
  private readonly traceFilter: ReadonlySet<string> | null;

  constructor(
    readonly design: Design,
    opts: { interpret?: boolean; trace?: boolean | ReadonlySet<string> } = {},
  ) {
    this.traceEnabled = opts.trace !== false;
    this.traceFilter = opts.trace && typeof opts.trace === 'object' ? opts.trace : null;
    this.activeBudget = Math.max(ACTIVE_BUDGET, ACTIVE_BUDGET_PER_ASSIGN * design.assigns.length);
    for (const [n, s] of design.signals) this.S[n] = s;
    for (const [n, m] of design.memories) this.M[n] = m;
    // seed t=0 entries so traces and VCD dumps are honest about initial x (D13)
    for (const s of design.signals.values()) {
      if (s.wide) {
        const p = signalPlanes(s);
        this.recordChange(s.name, s.value, s.xmask, p.v, p.x);
      } else {
        this.recordChange(s.name, s.value, s.xmask);
      }
    }
    this.K.sformatf = (args) => this.strToPlanes(this.formatArgs(args));
    this.K.random = (seedSig?: string, seedVal?: number) => {
      if (this.mutedFnTasks) return 0;
      const step = (s: number): number => {
        const s0 = (s | 0) === 0 ? 259341593 : s | 0;
        return (Math.imul(69069, s0) + 1) | 0;
      };
      if (seedSig !== undefined) {
        const sig = this.S[seedSig];
        if (sig) {
          const next = step(sig.value);
          this.writeSignal(sig, next >>> 0, 0);
          return next;
        }
      }
      if (seedVal !== undefined) {
        return step(seedVal);
      }
      this.rngSeed = step(this.rngSeed);
      return this.rngSeed;
    };
    this.K.syscall = (name, args, fnCtx) => {
      // format with the function's own context, so its arguments and locals
      // are what the task prints
      if (this.mutedFnTasks) return;
      const outer = this.ctx;
      this.ctx = fnCtx as EvalCtx;
      try {
        this.handleSyscall(name, args);
      } finally {
        this.ctx = outer;
      }
    };
    this.K.writeSig = (name, val, x = 0n) => {
      const sig = this.sigOrThrow(name);
      if (sig.wide) this.writePlanes(sig, { v: val & ~x, x });
      else this.writeSignal(sig, low32(val), low32(x));
    };
    this.K.writeSigSlice = (name, lo, w, val, x = 0n) => {
      const sig = this.sigOrThrow(name);
      this.writeSlice(sig, lo, w, { v: val & ~x, x });
    };
    this.K.writeMem = (name, idx, val) => {
      const mem = this.M[name];
      if (mem) this.writeMemory(mem, idx, val);
    };
    this.K.writeMemSlice = (name, idx, lsb, w, val) => {
      const mem = this.M[name];
      if (mem) this.writeMemorySlice(mem, idx, lsb, w, val);
    };
    this.ctx = { S: this.S, M: this.M, K: this.K, design };
    this.K.fnNeeds4 = computeFnNeeds4(design);
    for (const [n, fn] of design.functions) {
      this.K.fn4![n] = make4StateFn(fn, this.ctx);
      if (fn.width > 32 || fn.inputs.some((i) => i.width > 32))
        this.K.fnBig![n] = makeWideFn(fn, this.ctx);
      if (opts.interpret) {
        this.K.fn[n] = makeInterpretedFn(fn, this.ctx);
      } else {
        // a function the compiler refuses (anything past 32 bits, F124)
        // falls back to the interpreted reference instead of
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

    // variable initializers run before any process exists to see them, so
    // `reg clk = 1;` is not an edge (Icarus-matched)
    for (const a of design.inits) this.assign(a.lv, a.expr);

    // continuous assigns. Whole-signal drivers that use z literals — or that
    // share a net with other whole-signal drivers — go through tristate
    // resolution; everything else is a plain level-sensitive pseudo-process.
    const wholeBySig = new Map<Signal, typeof design.assigns>();
    const selective: typeof design.assigns = [];
    for (const a of design.assigns) {
      const sig = !a.lv.parts && !a.lv.mem && !a.lv.sel ? this.S[a.lv.name] : undefined;
      if (sig) {
        let list = wholeBySig.get(sig);
        if (!list) wholeBySig.set(sig, (list = []));
        list.push(a);
      } else selective.push(a);
    }
    const collectLvSelReads = (lv: RtLValue, reads: Set<string>): void => {
      if (lv.parts) {
        for (const p of lv.parts) collectLvSelReads(p, reads);
        return;
      }
      if (lv.sel) {
        const sel = lv.sel as {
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
      if (lv.memSlice) collectReads(lv.memSlice.lsb, design, reads);
    };
    // Wiring: an assign that only renames, selects from or inverts one
    // signal (a port connection, `assign w = clk`, `.clk_n(~clk)`). Such a
    // net has its value from the start, as the signal it follows has, so it
    // is settled below before any process waits on it: `logic clk = 1;` is
    // then no more an edge inside the module it is connected to than where
    // it is declared (Icarus-matched).
    const wiring: { proc: Wakeable; src: string; dst: string; done: boolean }[] = [];
    const wiringInto = new Map<string, typeof wiring>();
    const listenAssign = (a: (typeof design.assigns)[number], proc: Wakeable) => {
      const reads = collectReads(a.expr, design, new Set());
      const src = reads.size === 1 && isWiringExpr(a.expr) ? [...reads][0] : undefined;
      collectLvSelReads(a.lv, reads);
      this.listen(reads, { edge: null, wake: proc });
      this.enqueue(proc); // initial evaluation at t=0
      if (src !== undefined && reads.size === 1 && !a.lv.parts && !a.lv.mem && this.S[src]) {
        const w = { proc, src, dst: a.lv.name, done: false };
        wiring.push(w);
        let list = wiringInto.get(w.dst);
        if (!list) wiringInto.set(w.dst, (list = []));
        list.push(w);
      }
    };
    for (const [sig, drivers] of wholeBySig) {
      // every whole-signal assign resolves through the z-aware path so high
      // impedance propagates through plain copies (e.g. port connections)
      if (sig.wide) {
        if (
          drivers.length > 1 ||
          sig.dir === 'inout' ||
          drivers.some((a) => hasZLiteral(a.expr, true))
        ) {
          const net = new WideTristateNet(this, sig, drivers.length);
          drivers.forEach((a, i) => {
            const proc = new WideTristateDriverProc(this, net, i, a.expr);
            listenAssign(a, proc);
          });
          net.resolve();
          continue;
        }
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

    // settle the wiring, each net after the one it follows; no process is
    // listening yet, so nothing here is an event
    const settle = (w: (typeof wiring)[number]): void => {
      if (w.done) return;
      w.done = true;
      for (const up of wiringInto.get(w.src) ?? []) settle(up);
      w.proc.run();
    };
    for (const w of wiring) settle(w);

    // behavioral processes
    for (const def of design.processes) {
      const proc = new Process(this, def);
      switch (def.kind) {
        case 'edge':
          for (const s of def.sens)
            this.sigOrThrow(s.sig).listeners.push({
              edge: s.edge,
              ...(s.bit !== undefined ? { bit: s.bit } : {}),
              wake: proc,
            });
          break;
        case 'comb': {
          if (def.sens.length > 0) {
            // Explicit sensitivity list @(a or b) / @(a[0]): preserve bit-selects (F206)
            // and wait for an event instead of auto-running at t=0 (F207).
            for (const s of def.sens) {
              const listener: Listener = {
                edge: null,
                ...(s.bit !== undefined ? { bit: s.bit } : {}),
                wake: proc,
              };
              const sig = this.S[s.sig];
              if (sig) sig.listeners.push(listener);
              else this.M[s.sig]?.listeners.push(listener);
            }
          } else {
            const reads = collectReads(def.body, design, new Set());
            this.listen(reads, { edge: null, wake: proc });
            this.enqueue(proc); // initial evaluation at t=0 for @(*) / always_comb / always_latch
          }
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

  listenersOf(name: string): Listener[] | undefined {
    return this.S[name]?.listeners ?? this.M[name]?.listeners;
  }

  private listen(names: Iterable<string>, listener: Listener): void {
    for (const n of names) {
      const list = this.listenersOf(n);
      if (list) list.push(listener);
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
    // a second pass over an expression eval4 has already run: a function in
    // it must not print twice
    this.mutedFnTasks++;
    try {
      return evalZ(e, this.ctx, W, S);
    } finally {
      this.mutedFnTasks--;
    }
  }

  /** BigInt z-plane evaluation for wide (>32-bit) tristate drivers */
  evalWithZBig(e: RtExpr, W?: number, S?: boolean): bigint {
    this.mutedFnTasks++;
    try {
      return evalZBig(e, this.ctx, W, S);
    } finally {
      this.mutedFnTasks--;
    }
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
      const x = BigInt(xmask >>> 0);
      this.writePlanes(sig, { v: BigInt(value >>> 0) & ~x, x });
      return;
    }
    const m = maskOf(sig.width);
    const rawX = (xmask & m) >>> 0;
    // a 2-state signal (bit, int) folds x to 0 on every write, as Icarus
    // does, not only at initialization (F118)
    const x = sig.twoState ? 0 : rawX;
    const v = (value & m & ~rawX) >>> 0;
    if (sig.value === v && sig.xmask === x && sig.zmask === 0) return;
    const oldV = sig.value,
      oldU = sig.xmask | sig.zmask;
    sig.value = v;
    sig.xmask = x;
    sig.zmask = 0;
    this.recordChange(sig.name, v, x);
    this.wake(sig, oldV, oldU, v, x);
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
    this.wake(sig, oldV, oldU, v, x | z);
  }

  /** write bits [lo, lo+w) of a wide signal, w <= 32 and in range */
  private writeWide(sig: Signal, lo: number, w: number, value: number, xmask: number): void {
    const oldV = sig.wide![0] >>> 0,
      oldU = sig.wideX![0] >>> 0;
    const needWide = sig.listeners.some(
      (l) => (l.edge !== null || l.bit !== undefined) && (l.bit ?? 0) >= 32,
    );
    const oldWide = needWide ? sig.wide!.slice() : null;
    const oldWideX = needWide ? sig.wideX!.slice() : null;
    const x = sig.twoState ? 0 : xmask;
    const dv = writeWideBits(sig.wide!, lo, w, value & ~xmask);
    const dx = writeWideBits(sig.wideX!, lo, w, x);
    if (dv || dx) this.wideChanged(sig, oldV, oldU, oldWide, oldWideX);
  }

  /** whole write of a wide signal */
  private writePlanes(sig: Signal, r: VXB): void {
    const words = sig.wide!,
      xs = sig.wideX!,
      zs = sig.wideZ ?? null;
    const oldV = words[0] >>> 0,
      oldU = xs[0] >>> 0;
    const needWide = sig.listeners.some(
      (l) => (l.edge !== null || l.bit !== undefined) && (l.bit ?? 0) >= 32,
    );
    const oldWide = needWide ? words.slice() : null;
    const oldWideX = needWide ? xs.slice() : null;
    const m = maskB(sig.width);
    let v = r.v & m,
      x = sig.twoState ? 0n : r.x & m;
    let changed = false;
    for (let i = 0; i < words.length; i++) {
      const nv = low32(v),
        nx = low32(x);
      if (words[i] !== nv || xs[i] !== nx || (zs && zs[i] !== 0)) {
        words[i] = nv;
        xs[i] = nx;
        if (zs) zs[i] = 0;
        changed = true;
      }
      v >>= 32n;
      x >>= 32n;
    }
    sig.zmask = 0;
    if (changed) this.wideChanged(sig, oldV, oldU, oldWide, oldWideX);
  }

  /** wide tristate resolution result: value (x/z bits already 0) + xmask + zmask */
  writeWideResolved(sig: Signal, value: bigint, xmask: bigint, zmask: bigint): void {
    const words = sig.wide!,
      xs = sig.wideX!;
    const zs = sig.wideZ ?? (sig.wideZ = new Uint32Array(words.length));
    const oldV = words[0] >>> 0,
      oldU = xs[0] >>> 0;
    const needWide = sig.listeners.some(
      (l) => (l.edge !== null || l.bit !== undefined) && (l.bit ?? 0) >= 32,
    );
    const oldWide = needWide ? words.slice() : null;
    const oldWideX = needWide ? xs.slice() : null;
    const m = maskB(sig.width);
    const rawZ = zmask & m;
    const rawX = xmask & m & ~rawZ;
    const z = sig.twoState ? 0n : rawZ;
    const x = sig.twoState ? 0n : rawX;
    let v = value & ~rawZ & ~rawX & m;
    let u = x | z;
    let zp = z;
    let changed = false;
    for (let i = 0; i < words.length; i++) {
      const nv = low32(v),
        nu = low32(u),
        nz = low32(zp);
      if (words[i] !== nv || xs[i] !== nu || zs[i] !== nz) {
        words[i] = nv;
        xs[i] = nu;
        zs[i] = nz;
        changed = true;
      }
      v >>= 32n;
      u >>= 32n;
      zp >>= 32n;
    }
    sig.zmask = zs[0] >>> 0;
    if (changed) this.wideChanged(sig, oldV, oldU, oldWide, oldWideX);
  }

  /** a wide signal changed: mirror word 0 + full wide planes for traces, then wake readers */
  private wideChanged(
    sig: Signal,
    oldV: number,
    oldU: number,
    oldWide?: Uint32Array | null,
    oldWideX?: Uint32Array | null,
  ): void {
    sig.value = sig.wide![0] >>> 0;
    sig.xmask = sig.wideX![0] >>> 0;
    const p = signalPlanes(sig);
    this.recordChange(sig.name, sig.value, sig.xmask, p.v, p.x);
    this.wake(sig, oldV, oldU, sig.value, sig.xmask, oldWide, oldWideX);
  }

  /** does this assignment need more than 32 bits anywhere? */
  private isWide(expr: RtExpr, W: number): boolean {
    return W > 32 || hasWide(expr, this.ctx);
  }

  /** evaluate an assignment's right side now and return the write */
  private prepare(lv: RtLValue, expr: RtExpr): (nba: boolean) => void {
    const [W, S] = this.assignCtx(lv, expr);
    const wholeSig = !lv.parts && !lv.mem && !lv.sel ? this.S[lv.name] : undefined;
    if (wholeSig && hasZLiteral(expr, true)) {
      if (!wholeSig.wide && !this.isWide(expr, W)) {
        const r = this.eval4(expr, W, S);
        const z = this.evalWithZ(expr, W, S).z;
        const x = (r.x & ~z) >>> 0;
        return (nba) => {
          const commit = () => this.writeResolved(wholeSig, r.v, x, z);
          if (nba) this.nba.push(commit);
          else commit();
        };
      }
      const r = evalBig(expr, this.ctx, W, S);
      const z = this.evalWithZBig(expr, W, S);
      const x = r.x & ~z;
      return (nba) => {
        const commit = () =>
          wholeSig.wide
            ? this.writeWideResolved(wholeSig, r.v, x, z)
            : this.writeResolved(wholeSig, low32(r.v), low32(x), low32(z));
        if (nba) this.nba.push(commit);
        else commit();
      };
    }
    if (!lv.parts && !this.isWide(expr, W)) {
      const r = this.eval4(expr, W, S);
      return (nba) => (nba ? this.scheduleNBA(lv, r.v, r.x) : this.writeLValue(lv, r.v, r.x));
    }
    const r = evalBig(expr, this.ctx, W, S);
    return (nba) => this.writeBig(lv, r, nba);
  }

  /** blocking assignment */
  assign(lv: RtLValue, expr: RtExpr): void {
    this.prepare(lv, expr)(false);
  }

  /** write a value of any width; target indices evaluate now, and a
   * non-blocking write commits in the NBA region */
  private writeBig(lv: RtLValue, r: VXB, nba: boolean): void {
    if (lv.parts) {
      let shift = 0n;
      for (let i = lv.parts.length - 1; i >= 0; i--) {
        const part = lv.parts[i];
        const pw = lvalueWidth(part, this.ctx);
        const pm = maskB(pw);
        this.writeBig(part, { v: (r.v >> shift) & pm, x: (r.x >> shift) & pm }, nba);
        shift += BigInt(pw);
      }
      return;
    }
    const commit = (f: () => void): void => {
      if (nba) this.nba.push(f);
      else f();
    };
    if (lv.mem) {
      const mem = this.M[lv.name];
      const idx = this.index((lv.sel as { idx: RtExpr }).idx);
      if (idx === null) return;
      if (lv.memSlice) {
        const lsb = indexOf(lv.memSlice.lsb, this.ctx);
        if (lsb === null) return;
        const w = lv.memSlice.width;
        const val = r.v & ~r.x;
        commit(() => this.writeMemorySlice(mem, idx, lsb, w, val));
        return;
      }
      commit(() => this.writeMemory(mem, idx, r.v & ~r.x)); // memories stay 2-state
      return;
    }
    const sig = this.sigOrThrow(lv.name);
    if (!lv.sel) {
      commit(() =>
        sig.wide ? this.writePlanes(sig, r) : this.writeSignal(sig, low32(r.v), low32(r.x)),
      );
      return;
    }
    const at = selBounds(lv.sel as never, this.ctx);
    if (!at) return;
    const [lo, w] = at;
    commit(() => this.writeSlice(sig, lo, w, r));
  }

  private writeSlice(sig: Signal, lo: bigint, w: number, r: VXB): void {
    const n = insertPlanes(signalPlanes(sig), sig.width, lo, w, r);
    if (sig.wide) this.writePlanes(sig, n);
    else this.writeSignal(sig, low32(n.v), low32(n.x));
  }

  /** a write index as a signed position, or null when it is unknown: such a
   * write does nothing (LRM 4.2.1). Far out of range stays out of range. */
  private index(e: RtExpr): number | null {
    const i = indexOf(e, this.ctx);
    return i === null ? null : Number(i);
  }

  /**
   * Edge detection over the 4-state {0, 1, X} lattice (z counts as X) on bit
   * `l.bit ?? 0`: posedge is any transition toward 1 (0→1, 0→X, X→1), negedge toward 0.
   */
  private wake(
    sig: Signal,
    oldV: number,
    oldU: number,
    newV: number,
    newU: number,
    oldWide?: Uint32Array | null,
    oldWideX?: Uint32Array | null,
  ): void {
    for (const l of sig.listeners) {
      if (l.edge === null && l.bit === undefined) {
        this.enqueue(l.wake);
        continue;
      }
      const bit = l.bit ?? 0;
      let ov: number, ou: number, nv: number, nu: number;
      if (bit >= 32 && sig.wide && oldWide && oldWideX) {
        const w = bit >>> 5;
        const b = bit & 31;
        ov = (oldWide[w] >>> b) & 1;
        ou = (oldWideX[w] >>> b) & 1;
        nv = (sig.wide[w] >>> b) & 1;
        nu = (sig.wideX![w] >>> b) & 1;
      } else {
        ov = (oldV >>> bit) & 1;
        ou = (oldU >>> bit) & 1;
        nv = (newV >>> bit) & 1;
        nu = (newU >>> bit) & 1;
      }
      const o = ou ? 2 : ov;
      const n = nu ? 2 : nv;
      if (l.edge === null) {
        if (o !== n) this.enqueue(l.wake);
      } else if (
        (l.edge === 'posedge' && o !== n && o !== 1 && n !== 0) ||
        (l.edge === 'negedge' && o !== n && o !== 0 && n !== 1)
      ) {
        this.enqueue(l.wake);
      }
    }
  }

  writeMemory(mem: Memory, idx: number, value: number | bigint): void {
    const i = idx - mem.base;
    if (i < 0 || i >= mem.size) return; // out-of-range writes ignored (see SEMANTICS.md)
    if (mem.stride > 1) {
      let v = BigInt(value) & maskB(mem.width);
      let changed = false;
      for (let k = i * mem.stride; k < (i + 1) * mem.stride; k++, v >>= 32n) {
        const nv = low32(v);
        if (mem.data[k] !== nv) changed = true;
        mem.data[k] = nv;
      }
      if (!changed) return;
    } else {
      const v = ((typeof value === 'bigint' ? low32(value) : value) & maskOf(mem.width)) >>> 0;
      if (mem.data[i] === v) return;
      mem.data[i] = v;
    }
    for (const l of mem.listeners) if (l.edge === null) this.enqueue(l.wake);
  }

  writeMemorySlice(mem: Memory, idx: number, lsb: bigint, width: number, value: bigint): void {
    const i = idx - mem.base;
    if (i < 0 || i >= mem.size) return;
    const cur = readMem(mem, BigInt(idx));
    const next = insertPlanes({ v: cur, x: 0n }, mem.width, lsb, width, { v: value, x: 0n }).v;
    this.writeMemory(mem, idx, next);
  }

  writeLValue(lv: RtLValue, value: number, xmask = 0): void {
    if (lv.parts) {
      this.writeBig(lv, { v: BigInt(value >>> 0), x: BigInt(xmask >>> 0) }, false);
      return;
    }
    if (lv.mem) {
      const mem = this.M[lv.name];
      const idx = this.index((lv.sel as { idx: RtExpr }).idx);
      if (idx === null) return;
      if (lv.memSlice) {
        const lsb = indexOf(lv.memSlice.lsb, this.ctx);
        if (lsb === null) return;
        this.writeMemorySlice(mem, idx, lsb, lv.memSlice.width, BigInt((value & ~xmask) >>> 0));
        return;
      }
      this.writeMemory(mem, idx, value); // memories stay 2-state: x folds to 0
      return;
    }
    const sig = this.sigOrThrow(lv.name);
    if (!lv.sel) {
      this.writeSignal(sig, value, xmask);
      return;
    }
    const range = this.selRange(lv.sel as never);
    if (!range) return;
    const [lo, w] = range;
    this.writeSel(sig, lo, w, value, xmask);
  }

  /** write bits [lo, lo+w) of a signal, w <= 32 */
  private writeSel(sig: Signal, lo: number, w: number, value: number, xmask: number): void {
    if (lo < 0 || lo + w > sig.width) {
      // partly or wholly outside the vector: only the bits inside are written
      const x = BigInt(xmask >>> 0);
      this.writeSlice(sig, BigInt(lo), w, { v: BigInt(value >>> 0) & ~x, x });
      return;
    }
    if (sig.wide) {
      this.writeWide(sig, lo, w, value, xmask);
      return;
    }
    const m = maskOf(w);
    this.writeSignal(
      sig,
      ((sig.value & ~(m << lo)) | ((value & m) << lo)) >>> 0,
      (((sig.xmask | sig.zmask) & ~(m << lo)) | ((xmask & m) << lo)) >>> 0,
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
  }): [number, number] | null {
    if (sel.type === 'bit') {
      const i = this.index(sel.idx!);
      return i === null ? null : [i, 1];
    }
    if (sel.type === 'part') {
      return partOf({ msb: sel.msb!, lsb: sel.lsb! });
    }
    const lo = this.index(sel.base!);
    return lo === null ? null : [lo, evalConst(sel.width!, new Map())];
  }

  /** NBA: RHS and target indices evaluate now, the write commits in the NBA region. */
  scheduleNBA(lv: RtLValue, value: number, xmask = 0): void {
    if (lv.parts) {
      this.writeBig(lv, { v: BigInt(value >>> 0), x: BigInt(xmask >>> 0) }, true);
      return;
    }
    if (lv.mem) {
      const mem = this.M[lv.name];
      const idx = this.index((lv.sel as { idx: RtExpr }).idx);
      if (idx === null) return;
      if (lv.memSlice) {
        const lsb = indexOf(lv.memSlice.lsb, this.ctx);
        if (lsb === null) return;
        const w = lv.memSlice.width;
        const val = BigInt((value & ~xmask) >>> 0);
        this.nba.push(() => this.writeMemorySlice(mem, idx, lsb, w, val));
        return;
      }
      this.nba.push(() => this.writeMemory(mem, idx, value));
      return;
    }
    const sig = this.sigOrThrow(lv.name);
    if (!lv.sel) {
      this.nba.push(() => this.writeSignal(sig, value, xmask));
      return;
    }
    const range = this.selRange(lv.sel as never);
    if (!range) return;
    const [lo, w] = range;
    this.nba.push(() => this.writeSel(sig, lo, w, value, xmask));
  }

  private recordChange(
    name: string,
    value: number,
    xmask: number,
    wideVal?: bigint,
    wideX?: bigint,
  ): void {
    if (!this.traceEnabled || (this.traceFilter && !this.traceFilter.has(name))) return;
    xmask >>>= 0; // OR-ing planes can go negative in JS when bit 31 is set
    let arr = this.changes.get(name);
    if (!arr) {
      arr = [];
      this.changes.set(name, arr);
    }
    const last = arr[arr.length - 1];
    if (wideVal === undefined) {
      if (last && last[0] === this.time) {
        last[1] = value;
        last[2] = xmask;
        // collapse glitches that return to the previous value within one time step
        const prev = arr[arr.length - 2];
        if (prev && prev[1] === value && prev[2] === xmask) arr.pop();
      } else if (!last || last[1] !== value || last[2] !== xmask) {
        arr.push([this.time, value, xmask]);
      }
      return;
    }
    const wvHex = `0x${wideVal.toString(16)}`;
    const wx = wideX ?? 0n;
    const wxHex = wx !== 0n ? `0x${wx.toString(16)}` : undefined;
    const sameAs = (e: Change): boolean =>
      e[1] === value && (e[2] ?? 0) === xmask && e[3] === wvHex && e[4] === wxHex;
    if (last && last[0] === this.time) {
      last[1] = value;
      last[2] = xmask;
      last[3] = wvHex;
      if (wxHex !== undefined) last[4] = wxHex;
      else if (last.length > 4) last.length = 4;
      const prev = arr[arr.length - 2];
      if (prev && sameAs(prev)) arr.pop();
    } else if (!last || !sameAs(last)) {
      arr.push(
        wxHex !== undefined
          ? [this.time, value, xmask, wvHex, wxHex]
          : [this.time, value, xmask, wvHex],
      );
    }
  }

  private strToPlanes(str: string): { v: bigint; w: number } {
    const w = Math.max(8, str.length * 8);
    let v = 0n;
    for (let i = 0; i < str.length; i++) {
      v = (v << 8n) | BigInt(str.charCodeAt(i) & 0xff);
    }
    return { v, w };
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
      case 'info':
      case 'warning':
      case 'error': {
        const msg = args.length ? this.formatArgs(args) : '';
        this.warnings.push(`$${name}: ${msg}`);
        break;
      }
      case 'fatal': {
        let msgArgs = args;
        if (args.length > 0 && (args[0] as Str).type !== 'str') {
          msgArgs = args.slice(1);
        }
        if (msgArgs.length) this.warnings.push(`$fatal: ${this.formatArgs(msgArgs)}`);
        this.finished = true;
        throw FINISH;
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
  private dispArg(e: RtExpr | Str): DisplayArg {
    if (e.type === 'str') {
      const p = this.strToPlanes(e.value);
      return {
        v: low32(p.v),
        x: 0,
        w: p.w,
        s: false,
        ...(p.w > 32 ? { big: p.v } : {}),
      };
    }
    if (e.type === 'sys' && e.name === 'sformatf') {
      const p = this.strToPlanes(this.formatArgs((e.args ?? []) as (RtExpr | Str)[]));
      return {
        v: low32(p.v),
        x: 0,
        w: p.w,
        s: false,
        ...(p.w > 32 ? { big: p.v } : {}),
      };
    }
    const folded = evalDisplayConstant(e as Expr);
    if (folded) {
      return {
        v: Number(folded.bits & 0xffffffffn) >>> 0,
        x: 0,
        w: folded.width,
        s: folded.signed,
        ...(folded.width > 32 ? { big: folded.bits } : {}),
      };
    }
    const { width: w, signed: s, lossless } = exprDisplaySize(e, this.ctx);
    const trimmed = evalFoldedLosslessDisplay(e as Expr, w, s, exprCarriesLossless(e), lossless);
    if (trimmed) {
      return {
        v: Number(trimmed.bits & 0xffffffffn) >>> 0,
        x: 0,
        w: trimmed.width,
        s: trimmed.signed,
        ...(trimmed.width > 32 ? { big: trimmed.bits } : {}),
      };
    }
    if (w > 32 || hasWide(e, this.ctx)) {
      const r = evalBig(e, this.ctx, w, s);
      return { v: low32(r.v), x: low32(r.x), w, s, big: r.v, ...(r.x ? { bigX: r.x } : {}) };
    }
    const r = this.eval4(e, w, s);
    return { v: r.v, x: r.x, w, s };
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
        trig.some((p, i) => {
          const q = mon.lastVals![i];
          return p.v !== q.v || p.x !== q.x || p.big !== q.big || p.bigX !== q.bigX;
        });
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

  /** Interpreter for process bodies; yields delay or event/wait suspensions. */
  *exec(s: RtStmt): Generator<YieldSpec, ProcFlow> {
    switch (s.type) {
      case 'block':
        for (const st of s.stmts) {
          const flow = yield* this.exec(st);
          if (flow !== 'normal') return flow;
        }
        return 'normal';
      case 'if': {
        // an unknown condition executes the else branch (LRM: x/z is not true)
        if (isTrue(s.cond, this.ctx)) return yield* this.exec(s.then);
        if (s.else) return yield* this.exec(s.else);
        return 'normal';
      }
      case 'case': {
        const [cw, cs] = caseCtx(s, this.ctx);
        const big = caseIsWide(s, this.ctx) ? evalBig(s.subject, this.ctx, cw, cs) : null;
        const subj = big ? null : this.eval4(s.subject, cw, cs);
        const hit = (e: RtExpr): boolean =>
          big
            ? caseMatchBig(s.kind, big, e, this.ctx, cw, cs)
            : this.caseMatch(s.kind, subj!, e, cw, cs);
        let dflt: RtStmt | null = null;
        for (const item of s.items) {
          if (item.exprs === null) {
            dflt = item.body;
            continue;
          }
          if (item.exprs.some(hit)) {
            return yield* this.exec(item.body);
          }
        }
        if (dflt) return yield* this.exec(dflt);
        return 'normal';
      }
      case 'for': {
        this.assign(s.init.lv as RtLValue, s.init.expr);
        let guard = 0;
        while (isTrue(s.cond, this.ctx)) {
          const flow = yield* this.exec(s.body);
          if (flow === 'break') break;
          if (flow === 'return') return 'return';
          if (s.stepPre) {
            for (const sp of s.stepPre) yield* this.exec(sp);
          }
          this.assign(s.step.lv as RtLValue, s.step.expr);
          if (++guard > 1_000_000) throw new Error('for loop exceeded 1M iterations');
        }
        return 'normal';
      }
      case 'while': {
        let guard = 0;
        while (isTrue(s.cond, this.ctx)) {
          const flow = yield* this.exec(s.body);
          if (flow === 'break') break;
          if (flow === 'return') return 'return';
          if (++guard > 1_000_000) throw new Error('while loop exceeded 1M iterations');
        }
        return 'normal';
      }
      case 'dowhile': {
        let guard = 0;
        do {
          const flow = yield* this.exec(s.body);
          if (flow === 'break') break;
          if (flow === 'return') return 'return';
          if (++guard > 1_000_000) throw new Error('do-while loop exceeded 1M iterations');
        } while (isTrue(s.cond, this.ctx));
        return 'normal';
      }
      case 'repeat': {
        const n = evalRepeatCount(s.count, this.ctx);
        if (n > 1_000_000) throw new Error('repeat loop exceeded 1M iterations');
        for (let i = 0; i < n; i++) {
          const flow = yield* this.exec(s.body);
          if (flow === 'break') break;
          if (flow === 'return') return 'return';
        }
        return 'normal';
      }
      case 'forever': {
        let guard = 0;
        for (;;) {
          const t0 = this.time;
          const flow = yield* this.exec(s.body);
          if (flow === 'break') break;
          if (flow === 'return') return 'return';
          if (this.time === t0) {
            if (++guard > 1_000_000) throw new Error('forever loop exceeded 1M iterations');
          } else {
            guard = 0;
          }
        }
        return 'normal';
      }
      case 'break':
        return 'break';
      case 'continue':
        return 'continue';
      case 'return':
        return 'return';
      case 'taskcall': {
        if (s.isFnCall) {
          const callExpr: RtExpr = { type: 'call', name: s.name, args: s.args };
          if (hasWide(callExpr, this.ctx)) {
            evalBig(callExpr, this.ctx);
          } else {
            this.eval4(callExpr);
          }
          return 'normal';
        }
        const task = this.design.tasks?.get(s.name);
        if (!task) throw new Error('unknown task: ' + s.name);
        const outLvs = (s as TaskCall & { outLvs?: (RtLValue | null)[] }).outLvs ?? [];
        for (let i = 0; i < task.ports.length; i++) {
          const p = task.ports[i];
          if (p.dir === 'input' || p.dir === 'inout') {
            this.assign({ name: p.flat, sel: null }, s.args[i]);
          }
        }
        yield* this.exec(task.body);
        for (let i = 0; i < task.ports.length; i++) {
          const p = task.ports[i];
          const outLv = outLvs[i];
          if ((p.dir === 'output' || p.dir === 'inout') && outLv) {
            this.assign(outLv, { type: 'id', name: p.flat });
          }
        }
        return 'normal';
      }
      case 'delay': {
        let ticks = s.n;
        if (s.expr) {
          // the value at the expression's own width, up to 64 bits; a
          // signed one is sign-extended to 64 and read unsigned, so a
          // negative delay is one that never comes (Icarus 13.0)
          const w = Math.min(64, selfWidth(s.expr, this.ctx));
          const r = evalBig(s.expr, this.ctx);
          if (r.x !== 0n) ticks = 0;
          else if (selfSigned(s.expr, this.ctx)) {
            ticks = Number(BigInt.asUintN(64, BigInt.asIntN(w, r.v)));
          } else ticks = Number(BigInt.asUintN(w, r.v));
        }
        yield { kind: 'delay', ticks };
        if (s.stmt) return yield* this.exec(s.stmt);
        return 'normal';
      }
      case 'event': {
        if (s.sens === '*') {
          const reads = s.stmt ? collectReads(s.stmt, this.design, new Set()) : new Set<string>();
          if (reads.size > 0) {
            yield { kind: 'event', items: [...reads].map((sig) => ({ edge: null, sig })) };
          }
        } else {
          const items = s.sens.map((si) => ({
            edge: si.edge,
            sig: si.sig,
            ...(si.bit !== undefined ? { bit: (si.bit as { value: number }).value | 0 } : {}),
          }));
          yield { kind: 'event', items };
        }
        if (s.stmt) return yield* this.exec(s.stmt);
        return 'normal';
      }
      case 'wait': {
        while (!isTrue(s.cond, this.ctx)) {
          const reads = collectReads(s.cond, this.design, new Set());
          yield { kind: 'event', items: [...reads].map((sig) => ({ edge: null, sig })) };
        }
        if (s.stmt) return yield* this.exec(s.stmt);
        return 'normal';
      }
      case 'syscall':
        this.handleSyscall(s.name, s.args as (RtExpr | Str)[]);
        return 'normal';
      case 'nba':
        this.prepare(s.lv as RtLValue, s.expr)(true);
        return 'normal';
      case 'ba':
        this.assign(s.lv as RtLValue, s.expr);
        return 'normal';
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

type YieldSpec =
  | { kind: 'delay'; ticks: number }
  | {
      kind: 'event';
      items: { edge: 'posedge' | 'negedge' | null; sig: string; bit?: number }[];
    };

type ProcFlow = 'normal' | 'break' | 'continue' | 'return';

/** Behavioral process (always/initial). Suspended at delays or inline @/wait; wakes on sensitivity. */
class Process implements Wakeable {
  queued = false;
  private gen: Generator<YieldSpec, unknown> | null = null;

  constructor(
    private kernel: Kernel,
    private def: ProcDef,
  ) {}

  run(): void {
    if (this.gen) return; // suspended at a delay/event: top-level triggers are ignored (LRM)
    this.gen = this.makeGen();
    this.resume();
  }

  private makeGen(): Generator<YieldSpec, unknown> {
    const { kernel, def } = this;
    if (def.kind === 'freerun') {
      return (function* () {
        for (;;) {
          const t0 = kernel.time;
          let suspended = false;
          for (const spec of kernel.exec(def.body)) {
            suspended = true;
            yield spec;
          }
          if (!suspended && kernel.time === t0) {
            throw new Error('free-running always must advance time with a nonzero # delay');
          }
        }
      })();
    }
    return kernel.exec(def.body);
  }

  private resume(): void {
    // while a process executes it is not waiting at its sensitivity list,
    // so events made by its own blocking writes must not re-wake it:
    // F117 for combinational blocks, F129 for clocked ones. The marker
    // also covers a continuation after a # delay or @ event, which enters here
    // directly without run().
    const prev = this.kernel.runningProc;
    this.kernel.runningProc = this;
    try {
      const r = this.gen!.next();
      if (r.done) {
        this.gen = null;
        return;
      }
      const spec = r.value;
      if (spec.kind === 'delay') {
        this.kernel.scheduleAt(this.kernel.time + Math.max(1, spec.ticks), {
          queued: false,
          run: () => this.resume(),
        });
      } else {
        const attached: { list: Listener[]; listener: Listener }[] = [];
        let fired = false;
        const detach = (): void => {
          for (const { list, listener } of attached) {
            const idx = list.indexOf(listener);
            if (idx >= 0) list.splice(idx, 1);
          }
          attached.length = 0;
        };
        const waiter: Wakeable = {
          queued: false,
          run: () => {
            if (fired || this.kernel.finished) return;
            fired = true;
            detach();
            this.resume();
          },
        };
        for (const it of spec.items) {
          const list = this.kernel.listenersOf(it.sig);
          if (!list) continue;
          const listener: Listener = {
            edge: it.edge,
            ...(it.bit !== undefined ? { bit: it.bit } : {}),
            wake: waiter,
          };
          list.push(listener);
          attached.push({ list, listener });
        }
      }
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

  constructor(
    private kernel: Kernel,
    private lv: RtLValue,
    private expr: RtExpr,
  ) {}

  run(): void {
    this.kernel.assign(this.lv, this.expr);
  }
}

/** one signal, renamed, selected from or inverted: see the wiring note in the constructor */
function isWiringExpr(e: RtExpr): boolean {
  switch (e.type) {
    case 'id':
    case 'sel':
      return true;
    case 'un':
      return e.op !== '-' && isWiringExpr(e.e);
    case 'concat':
      return e.parts.length === 1 && isWiringExpr(e.parts[0]);
    default:
      return false;
  }
}

/** does this expression contain an x/z literal (or, with zOnly, can it drive z)? */
function hasZLiteral(e: RtExpr, zOnly = false): boolean {
  if (!e || typeof e !== 'object') return false;
  if (e.type === 'num') {
    return (
      !!(e.zmask || e.wideZ || e.fill === 'z') ||
      (!zOnly && !!(e.xmask || e.wideX || e.fill === 'x'))
    );
  }
  if (zOnly) {
    // Only z-transparent value paths can drive z onto a wide net; comparison
    // operands (`==? 4'b1??1`, `=== 4'bzzzz`), conditions, indices, and
    // arithmetic/bitwise operators never produce z (F275).
    switch (e.type) {
      case 'cond':
        return hasZLiteral(e.t, true) || hasZLiteral(e.f, true);
      case 'concat':
      case 'repl':
        return e.parts.some((p) => hasZLiteral(p, true));
      case 'cast':
        return !(e.target.kind === 'resolved' && e.target.twoState) && hasZLiteral(e.expr, true);
      case 'sys':
        return (
          (e.name === 'signed' || e.name === 'unsigned') &&
          !!e.args?.some((a) => hasZLiteral(a, true))
        );
      default:
        return false;
    }
  }
  for (const k of ['l', 'r', 'e', 'c', 't', 'f', 'idx', 'expr'] as const) {
    const sub = (e as unknown as Record<string, RtExpr>)[k];
    if (sub && hasZLiteral(sub, zOnly)) return true;
  }
  if ('parts' in e && Array.isArray(e.parts)) return e.parts.some((p) => hasZLiteral(p, zOnly));
  if ('args' in e && Array.isArray((e as { args?: RtExpr[] }).args))
    return (e as { args: RtExpr[] }).args.some((a) => hasZLiteral(a, zOnly));
  if ('sel' in e && e.sel) {
    const sel = e.sel as unknown as Record<string, RtExpr>;
    for (const k of ['idx', 'msb', 'lsb', 'base', 'width'])
      if (sel[k] && hasZLiteral(sel[k], zOnly)) return true;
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
      const driven = (~z & full) >>> 0;
      const both = (driven & drive) >>> 0;
      const conflict = (both & ((value ^ s.v) | x | s.x)) >>> 0;
      x = ((x & ~drive) | (s.x & drive) | conflict) >>> 0;
      value = (((value & ~drive) | (s.v & drive)) & ~x) >>> 0;
      z = (z & s.z) >>> 0;
    }
    this.kernel.writeResolved(this.sig, value, x, z);
  }
}

/** resolution state for a wide (>32-bit) net with tristate / multiple whole-signal drivers */
class WideTristateNet {
  slots: { v: bigint; x: bigint; z: bigint }[];

  get sigName(): string {
    return this.sig.name;
  }

  constructor(
    private kernel: Kernel,
    private sig: Signal,
    nDrivers: number,
  ) {
    const full = maskB(sig.width);
    this.slots = Array.from({ length: nDrivers }, () => ({ v: 0n, x: 0n, z: full }));
  }

  resolve(): void {
    const full = maskB(this.sig.width);
    let value = 0n;
    let x = 0n;
    let z = full;
    for (const s of this.slots) {
      const drive = ~s.z & full;
      const driven = ~z & full;
      const both = driven & drive;
      const conflict = both & ((value ^ s.v) | x | s.x);
      x = ((x & ~drive) | (s.x & drive) | conflict) & full;
      value = ((value & ~drive) | (s.v & drive)) & ~x & full;
      z = z & s.z & full;
    }
    this.kernel.writeWideResolved(this.sig, value, x, z);
  }
}

class WideTristateDriverProc implements Wakeable {
  queued = false;
  private readonly cw: number;
  private readonly cs: boolean;

  constructor(
    private kernel: Kernel,
    private net: WideTristateNet,
    private index: number,
    private expr: RtExpr,
  ) {
    [this.cw, this.cs] = kernel.assignCtx({ name: net.sigName, sel: null }, expr);
  }

  run(): void {
    const r = evalBig(
      this.expr,
      (this.kernel as unknown as { ctx: EvalCtx }).ctx,
      this.cw,
      this.cs,
    );
    const z = this.kernel.evalWithZBig(this.expr, this.cw, this.cs);
    const x = r.x & ~z;
    const slot = this.net.slots[this.index];
    if (slot.v === r.v && slot.x === x && slot.z === z) return;
    slot.v = r.v;
    slot.x = x;
    slot.z = z;
    this.net.resolve();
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
