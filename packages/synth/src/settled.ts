/*
 * What each net would hold if everything launched before a clock edge had
 * already arrived (D34). The timed simulator compares a flop's D with it at the
 * edge: a D that still differs belongs to a path too slow for the clock.
 */
import type { BitId } from './techmap.js';
import type { BitVal } from './timed-sim.js';

/** What set a change off: the input transition it goes back to, and when. */
export interface Cause {
  timePs: number;
  input: BitId;
}

interface Launch {
  bit: BitId;
  val: BitVal;
  cause: Cause;
  /** Launched by a register's clock, an asynchronous reset, or an input port. */
  by: 'clock' | 'reset' | 'input';
}

/** A combinational cell without its delay. */
export interface CombFn {
  ins: BitId[];
  outs: BitId[];
  eval(vals: Uint8Array): BitVal[];
}

/** The combinational network in evaluation order; cells in or behind a loop have none. */
export class CombOrder {
  readonly readers: number[][];
  readonly level: Int32Array;
  readonly levels: number;
  readonly unordered: Uint8Array;

  constructor(
    readonly cells: CombFn[],
    readonly nBits: number,
  ) {
    this.readers = Array.from({ length: nBits }, () => []);
    this.level = new Int32Array(cells.length);
    this.unordered = new Uint8Array(nBits);
    const driven = new Uint8Array(nBits);
    for (const c of cells) for (const b of c.outs) driven[b] = 1;
    const waiting = cells.map((c, i) => {
      const ins = new Set(c.ins.filter((b) => b > 1));
      for (const b of ins) this.readers[b].push(i);
      return [...ins].filter((b) => driven[b]).length;
    });
    const ready = cells.map((_, i) => i).filter((i) => waiting[i] === 0);
    let top = 0;
    for (let k = 0; k < ready.length; k++) {
      const i = ready[k];
      top = Math.max(top, this.level[i]);
      for (const b of cells[i].outs) {
        if (b <= 1) continue;
        for (const r of this.readers[b]) {
          this.level[r] = Math.max(this.level[r], this.level[i] + 1);
          if (--waiting[r] === 0) ready.push(r);
        }
      }
    }
    this.levels = top + 1;
    waiting.forEach((n, i) => {
      if (n > 0) for (const b of cells[i].outs) this.unordered[b] = 1;
    });
  }
}

/** The settled network as one clock net sees it: each has its own idea of "before the edge". */
export class SettledView {
  private readonly vals: Uint8Array;
  private pending: Launch[] = [];
  private readonly queued: Uint8Array;
  private readonly buckets: number[][];
  private excused: Uint8Array | null = null;

  constructor(
    private readonly net: CombOrder,
    initial: Uint8Array,
    /** Inputs belong to this clock (it is the only one). */
    private readonly ownsInputs: boolean,
  ) {
    this.vals = initial.slice();
    this.queued = new Uint8Array(net.cells.length);
    this.buckets = Array.from({ length: net.levels }, () => []);
  }

  launch(l: Launch): void {
    this.pending.push(l);
  }

  /** Bring the view up to an edge: everything whose cause is older than the edge's own. */
  advance(edge: Cause): void {
    const due = this.pending.filter((l) => l.cause.timePs < edge.timePs);
    this.excused = null;
    if (due.length === 0) return;
    this.pending = this.pending.filter((l) => l.cause.timePs >= edge.timePs);

    const { cells, readers, level } = this.net;
    const set = (b: BitId, v: BitVal): void => {
      if (b <= 1 || this.vals[b] === v) return;
      this.vals[b] = v;
      for (const r of readers[b]) {
        if (this.queued[r]) continue;
        this.queued[r] = 1;
        this.buckets[level[r]].push(r);
      }
    };
    const strangers: BitId[] = [];
    for (const l of due) {
      set(l.bit, l.val);
      const timed =
        l.by === 'clock' ? l.cause.input === edge.input : l.by === 'input' && this.ownsInputs;
      if (!timed) strangers.push(l.bit);
    }
    for (const bucket of this.buckets) {
      for (const i of bucket) {
        this.queued[i] = 0;
        const out = cells[i].eval(this.vals);
        cells[i].outs.forEach((b, k) => {
          if (!this.net.unordered[b]) set(b, out[k]);
        });
      }
      bucket.length = 0;
    }
    if (strangers.length > 0) this.excuse(strangers);
  }

  /** No timing relation to this clock, so not due yet: one edge of grace for what they reach. */
  private excuse(from: BitId[]): void {
    const { cells, readers, nBits } = this.net;
    const seen = new Uint8Array(nBits);
    const stack = [...from];
    for (const b of from) seen[b] = 1;
    while (stack.length > 0) {
      for (const r of readers[stack.pop()!]) {
        for (const b of cells[r].outs) {
          if (seen[b]) continue;
          seen[b] = 1;
          stack.push(b);
        }
      }
    }
    this.excused = seen;
  }

  /** The value `b` should have had by the edge, or null when `now` is right or not due. */
  missing(b: BitId, now: BitVal): BitVal | null {
    if (this.net.unordered[b] || this.excused?.[b]) return null;
    const want = this.vals[b] as BitVal;
    return want === now ? null : want;
  }
}
