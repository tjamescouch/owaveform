/*
 * Picosecond gate-level timing simulator over MappedNetlist.
 *
 * Models:
 *   - 4-state (`0`, `1`, `X`) Kleene truth-table evaluation on every LUT4
 *     and combinational MULT18X18D
 *   - Inertial gate + fanout wire delays on LUT4 and MULT18X18D so real
 *     combinational hazards, MUX glitches, and carry-chain ripples ("signal
 *     bouncing") appear as intermediate transitions on waveforms
 *   - Setup (`[t_clk - t_su, t_clk]`) and Hold (`[t_clk, t_clk + t_h)`)
 *     timing checks on every TRELLIS_FF and DP16KD: violations log structured
 *     diagnostics and inject `X` (metastability) onto the violating register.
 *     Data launched before the edge that arrives after it is a setup violation
 *     too, however late (D34)
 */
import type { Change } from '@owaveform/kernel';
import { carryPins, carryTables } from './carry.js';
import { CombOrder, SettledView, type Cause, type CombFn } from './settled.js';
import type { BitId, Lut, MappedBram, MappedFf, MappedMul, MappedNetlist } from './techmap.js';
import { buildBitLabels, ECP5_TIMING_MODEL, wireDelayPs, type TimingModel } from './timing.js';

/** 4-state bit values: 0, 1, or 2 (unknown / metastable X). */
export type BitVal = 0 | 1 | 2;
const BIT_X: BitVal = 2;

export interface TimingViolation {
  kind: 'setup' | 'hold';
  timePs: number;
  /** Violating register or BRAM pin (`count[7]`, `ram0.di[0]`). */
  target: string;
  /** Data/control input bit that transitioned inside the forbidden window. */
  dataBit: string;
  /** Clock signal name (`clk`). */
  clockBit: string;
  /**
   * Observed time between data transition and clock edge (ps). Negative for a
   * setup violation whose data came after the edge; if it had not come by the
   * next edge or the end of the run, it was at least this late.
   */
  observedSkewPs: number;
  /** Required setup or hold window (ps). */
  requiredPs: number;
  /** Negative margin (`observedSkewPs - requiredPs`, < 0) (ps). */
  slackPs: number;
}

export interface StimulusPoint {
  timePs: number;
  value: number;
  xmask?: number;
  wideVal?: string | bigint;
  wideX?: string | bigint;
  /** Optional unshifted clock-edge base time (ps) when testbench input launched on an active clock edge (F216). */
  clkEdgeBasePs?: number;
}

export interface TimedSimOptions {
  /** Clock period in picoseconds for auto-driven clock/stimulus (default 10,000 ps = 100 MHz). */
  periodPs?: number;
  /** Number of clock cycles to run in auto-stimulus mode (default 32). */
  cycles?: number;
  /** Number of initial reset cycles in auto-stimulus mode (default 2). */
  resetCycles?: number;
  /** Hard simulation end time in picoseconds (defaults to `cycles * periodPs`). */
  maxTimePs?: number;
  /** Optional explicit per-input port transitions (overrides auto-stimulus for listed ports). */
  stimulus?: Record<string, StimulusPoint[]>;
  /** Override ECP5 cell/wire delays or setup/hold windows. */
  model?: Partial<TimingModel>;
  /** Maximumrecorded Violations before capping diagnostic list (default 256). */
  maxViolations?: number;
}

export interface TimedSimResult {
  /** Per-RTL-signal `[timePs, value, xmask]` change lists (viewer-compatible). */
  changes: Map<string, Change[]>;
  /** Ordered signal names (clk, rst, inputs, internal regs/wires, outputs). */
  signals: { name: string; width: number; isClk: boolean }[];
  clkName: string | undefined;
  rstName: string | undefined;
  /** Setup and hold violations detected during the run, in chronological order. */
  violations: TimingViolation[];
  /** Count of intermediate combinational glitch transitions observed between clock edges. */
  glitchTransitions: number;
  endTimePs: number;
  periodPs: number;
  model: TimingModel;
}

interface SimEvent {
  timePs: number;
  seq: number;
  kind: 'bit' | 'mul' | 'bramOut';
  bit: BitId;
  val: BitVal;
  /** Generation token for inertial cancellation on LUTs / MULs. */
  token: number;
  cause: Cause;
}

class EventHeap {
  private data: SimEvent[] = [];

  get length(): number {
    return this.data.length;
  }

  private less(a: SimEvent, b: SimEvent): boolean {
    return a.timePs !== b.timePs ? a.timePs < b.timePs : a.seq < b.seq;
  }

  push(ev: SimEvent): void {
    const d = this.data;
    d.push(ev);
    let i = d.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.less(d[i], d[p])) break;
      [d[i], d[p]] = [d[p], d[i]];
      i = p;
    }
  }

  peek(): SimEvent | undefined {
    return this.data[0];
  }

  pop(): SimEvent | undefined {
    const d = this.data;
    if (d.length === 0) return undefined;
    const top = d[0];
    const last = d.pop()!;
    if (d.length > 0) {
      d[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let s = i;
        if (l < d.length && this.less(d[l], d[s])) s = l;
        if (r < d.length && this.less(d[r], d[s])) s = r;
        if (s === i) break;
        [d[i], d[s]] = [d[s], d[i]];
        i = s;
      }
    }
    return top;
  }
}

/** Exact 4-state Kleene evaluation of a 1..4-input LUT truth table. */
export function evalLut4State(lut: Lut, vals: Uint8Array): BitVal {
  const k = lut.ins.length;
  const rows = 1 << k;
  let saw0 = false;
  let saw1 = false;
  for (let row = 0; row < rows; row++) {
    let reachable = true;
    for (let i = 0; i < k; i++) {
      const v = vals[lut.ins[i]];
      if (v !== BIT_X && ((row >> i) & 1) !== v) {
        reachable = false;
        break;
      }
    }
    if (!reachable) continue;
    if ((lut.init >> row) & 1) saw1 = true;
    else saw0 = true;
    if (saw0 && saw1) return BIT_X;
  }
  return saw1 ? 1 : 0;
}

function evalMul4State(mul: MappedMul, vals: Uint8Array): BitVal[] {
  const out = new Array<BitVal>(36).fill(0);
  for (const b of mul.a) if (vals[b] === BIT_X) return out.fill(BIT_X);
  for (const b of mul.b) if (vals[b] === BIT_X) return out.fill(BIT_X);

  let va = 0;
  for (let i = 0; i < 18; i++) if (vals[mul.a[i]] === 1) va |= 1 << i;
  if (mul.signedA && va & (1 << 17)) va -= 1 << 18;

  let vb = 0;
  for (let i = 0; i < 18; i++) if (vals[mul.b[i]] === 1) vb |= 1 << i;
  if (mul.signedB && vb & (1 << 17)) vb -= 1 << 18;

  const prod = BigInt.asUintN(36, BigInt(va) * BigInt(vb));
  for (let i = 0; i < 36; i++) {
    out[i] = Number((prod >> BigInt(i)) & 1n) as 0 | 1;
  }
  return out;
}

function isResetActive(ff: MappedFf, vals: Uint8Array): BitVal {
  if (!ff.arst) return 0;
  const raw = vals[ff.arst.lsr];
  if (raw === BIT_X) return BIT_X;
  const active = ff.arst.inv ? (raw === 0 ? 1 : 0) : raw;
  return active as 0 | 1;
}

export function simulateTimedMapped(m: MappedNetlist, opts: TimedSimOptions = {}): TimedSimResult {
  const model: TimingModel = { ...ECP5_TIMING_MODEL, ...(opts.model ?? {}) };
  const periodPs = Math.max(10, Math.round(opts.periodPs ?? 10_000));
  const halfPeriodPs = Math.max(5, Math.floor(periodPs / 2));
  const cycles = Math.max(1, opts.cycles ?? 32);
  const resetCycles = Math.max(0, opts.resetCycles ?? 2);
  const maxTimePs = opts.maxTimePs ?? cycles * periodPs;
  const maxViolations = opts.maxViolations ?? 256;

  const labels = buildBitLabels(m);
  const labelOf = (b: BitId): string => labels.get(b) ?? `b${b}`;

  // Identify clock and reset input ports (matching kernel auto-bench conventions).
  const inputPorts = m.ports.filter((p) => p.dir === 'input');
  const clockBits = new Set<BitId>();
  for (const f of m.ffs) clockBits.add(f.clk);
  for (const r of m.brams) clockBits.add(r.clk);

  const clkPort =
    inputPorts.find((p) => p.width === 1 && clockBits.has((m.portBits.get(p.name) ?? [])[0])) ??
    inputPorts.find((p) => p.width === 1 && /^(clk|clock)$/i.test(p.name));
  const rstPort = inputPorts.find(
    (p) => p.name !== clkPort?.name && p.width === 1 && /^(rst|reset|rst_n|resetn)$/i.test(p.name),
  );
  const rstActiveLow = rstPort ? /n$/i.test(rstPort.name) : false;

  // LUTs, and each carry-chain bit as its two tables (sum, carry out). The
  // carry input is faster than the other pins, which `slowUntil` keeps honest:
  // a carry cannot reveal the effect of a slower pin that is still on its way.
  interface CombCell {
    lut: Lut;
    delayPs: number;
    fast?: { bit: BitId; delayPs: number };
    slowUntil: number;
  }
  const comb: CombCell[] = m.luts.map((lut) => ({
    lut,
    delayPs: model.lutDelayPs,
    slowUntil: 0,
  }));
  for (const c of m.carries) {
    let bit = c.cin;
    for (const b of c.bits) {
      const { sum, carry } = carryTables(b, bit);
      comb.push(
        {
          lut: sum,
          delayPs: model.carrySumPs,
          fast: { bit, delayPs: model.carryEndPs },
          slowUntil: 0,
        },
        {
          lut: carry,
          delayPs: model.carryStartPs,
          fast: { bit, delayPs: model.carryBitPs },
          slowUntil: 0,
        },
      );
      bit = b.co;
    }
  }

  // Compute fanout per bit for wire-delay calculation.
  const fanout = new Int32Array(m.nBits);
  const addLoad = (b: BitId): void => {
    if (b > 1 && b < m.nBits) fanout[b]++;
  };
  for (const l of m.luts) l.ins.forEach(addLoad);
  for (const c of m.carries) for (const b of c.bits) carryPins(b).forEach(addLoad);
  for (const u of m.muls) {
    u.a.forEach(addLoad);
    u.b.forEach(addLoad);
  }
  for (const f of m.ffs) {
    addLoad(f.d);
    if (f.arst) addLoad(f.arst.lsr);
  }
  for (const r of m.brams) {
    addLoad(r.we);
    addLoad(r.re);
    r.wa.forEach(addLoad);
    r.di.forEach(addLoad);
    r.ra.forEach(addLoad);
  }
  for (const p of m.ports) {
    if (p.dir !== 'input') (m.portBits.get(p.name) ?? []).forEach(addLoad);
  }

  // Adjacency lists: which cells watch each bit?
  const lutsByIn: number[][] = Array.from({ length: m.nBits }, () => []);
  const mulsByIn: number[][] = Array.from({ length: m.nBits }, () => []);
  const ffsByClk: number[][] = Array.from({ length: m.nBits }, () => []);
  const ffsByD: number[][] = Array.from({ length: m.nBits }, () => []);
  const ffsByArst: number[][] = Array.from({ length: m.nBits }, () => []);
  const bramsByClk: number[][] = Array.from({ length: m.nBits }, () => []);
  const bramsByPin: { bramIdx: number; pinLabel: string }[][] = Array.from(
    { length: m.nBits },
    () => [],
  );

  const bramPins: string[][] = m.brams.map(() => []);

  comb.forEach(({ lut: l }, idx) => {
    for (const b of new Set(l.ins)) if (b > 1) lutsByIn[b].push(idx);
  });
  m.muls.forEach((u, idx) => {
    for (const b of new Set([...u.a, ...u.b])) if (b > 1) mulsByIn[b].push(idx);
  });
  m.ffs.forEach((f, idx) => {
    if (f.clk > 1) ffsByClk[f.clk].push(idx);
    if (f.d > 1) ffsByD[f.d].push(idx);
    if (f.arst && f.arst.lsr > 1) ffsByArst[f.arst.lsr].push(idx);
  });
  m.brams.forEach((r, idx) => {
    if (r.clk > 1) bramsByClk[r.clk].push(idx);
    const base = `ram${idx}`;
    const regPin = (b: BitId, lbl: string) => {
      if (b <= 1) return;
      bramsByPin[b].push({ bramIdx: idx, pinLabel: `${base}.${lbl}` });
      bramPins[idx].push(`${base}.${lbl}`);
    };
    regPin(r.we, 'we');
    regPin(r.re, 're');
    r.wa.forEach((b, i) => regPin(b, `wa[${i}]`));
    r.di.forEach((b, i) => regPin(b, `di[${i}]`));
    r.ra.forEach((b, i) => regPin(b, `ra[${i}]`));
  });

  // Tracked RTL signals -> bit slices (capped to 32 low bits for viewer Change lists).
  const sigMap = new Map<string, BitId[]>();
  const orderedNames: string[] = [];
  const addTracked = (name: string, bits: BitId[] | undefined): void => {
    if (!bits || bits.length === 0 || sigMap.has(name)) return;
    sigMap.set(name, bits);
    orderedNames.push(name);
  };
  if (clkPort) addTracked(clkPort.name, m.portBits.get(clkPort.name));
  if (rstPort) addTracked(rstPort.name, m.portBits.get(rstPort.name));
  for (const p of inputPorts) addTracked(p.name, m.portBits.get(p.name));
  if (m.sigBits) {
    for (const [name, bits] of m.sigBits) addTracked(name, bits);
  }
  for (const p of m.ports) {
    if (p.dir !== 'input') addTracked(p.name, m.portBits.get(p.name));
  }

  const sigsByBit: string[][] = Array.from({ length: m.nBits }, () => []);
  for (const [name, bits] of sigMap) {
    for (let i = 0; i < bits.length; i++) {
      const b = bits[i];
      if (b > 1 && !sigsByBit[b].includes(name)) sigsByBit[b].push(name);
    }
  }

  // State arrays
  const vals = new Uint8Array(m.nBits);
  vals[0] = 0;
  vals[1] = 1;

  // Inertial scheduling tokens per bit: bumping bitToken[b] cancels any older queued event on b.
  const bitToken = new Int32Array(m.nBits);
  const pendingBitVal = new Int8Array(m.nBits).fill(-1);
  const pendingBitDue = new Float64Array(m.nBits).fill(-1);

  const lastChangePs = new Float64Array(m.nBits).fill(-Infinity);
  const ffLastClkEdgePs = new Float64Array(m.ffs.length).fill(-Infinity);
  const ffLastCause: Cause[] = [];
  const bramLastCause: Cause[] = [];
  const bramLastClkEdgePs = new Float64Array(m.brams.length).fill(-Infinity);
  const bramMem: Uint32Array[] = m.brams.map((r) => {
    const words = 1 << r.ra.length;
    const arr = new Uint32Array(words);
    r.init.forEach((v, i) => {
      if (i < words) arr[i] = v >>> 0;
    });
    return arr;
  });
  const bramMemX: Uint32Array[] = m.brams.map((r) => new Uint32Array(1 << r.ra.length));

  // Build input stimulus events
  const heap = new EventHeap();
  let seq = 0;

  const bitFromStim = (
    i: number,
    value: number,
    xmask: number,
    wideVal?: string | bigint,
    wideX?: string | bigint,
  ): BitVal => {
    if (wideVal !== undefined || wideX !== undefined) {
      const bi = BigInt(i);
      const wx = wideX !== undefined ? BigInt(wideX) : 0n;
      if (((wx >> bi) & 1n) !== 0n) return BIT_X;
      const wv = wideVal !== undefined ? BigInt(wideVal) : BigInt(value >>> 0);
      return Number((wv >> bi) & 1n) as 0 | 1;
    }
    const isX = i < 32 && ((xmask >>> i) & 1) !== 0;
    return isX ? BIT_X : i < 32 ? (((value >>> i) & 1) as 0 | 1) : 0;
  };

  const setPortAtZero = (
    portName: string,
    value: number,
    xmask = 0,
    wideVal?: string | bigint,
    wideX?: string | bigint,
  ): void => {
    const bits = m.portBits.get(portName) ?? [];
    for (let i = 0; i < bits.length; i++) {
      const b = bits[i];
      if (b <= 1) continue;
      vals[b] = bitFromStim(i, value, xmask, wideVal, wideX);
    }
  };

  const schedulePortTransition = (
    portName: string,
    timePs: number,
    value: number,
    xmask = 0,
    wideVal?: string | bigint,
    wideX?: string | bigint,
  ): void => {
    const bits = m.portBits.get(portName) ?? [];
    for (let i = 0; i < bits.length; i++) {
      const b = bits[i];
      if (b <= 1) continue;
      const bv = bitFromStim(i, value, xmask, wideVal, wideX);
      if (timePs <= 0) {
        vals[b] = bv;
      } else if (timePs <= maxTimePs) {
        const cause = { timePs, input: b };
        heap.push({ timePs, seq: seq++, kind: 'bit', bit: b, val: bv, token: 0, cause });
      }
    }
  };

  // Determine active clock polarity and flop clk->Q launch offset for auto-stimulus (F212):
  const hasPosSeq =
    m.ffs.some((f) => f.edge === 'posedge') || m.brams.some((r) => r.edge === 'posedge');
  const hasNegSeq =
    m.ffs.some((f) => f.edge === 'negedge') || m.brams.some((r) => r.edge === 'negedge');
  const negOnlyAuto = !hasPosSeq && hasNegSeq;
  const rstLaunchDelayPs = Math.min(model.ffClkToQPs + model.wireBasePs, Math.floor(periodPs / 2));
  const dataLaunchDelayPs = Math.min(
    Math.max(model.wireBasePs, Math.max(model.ffHoldPs, model.bramHoldPs) + 20),
    Math.floor(periodPs / 2),
  );
  const primaryInputBits = new Set<BitId>();
  const inputBits = new Set(inputPorts.flatMap((p) => m.portBits.get(p.name) ?? []));
  for (const p of inputPorts) {
    if (p.name === clkPort?.name) continue;
    for (const b of m.portBits.get(p.name) ?? []) if (b > 1) primaryInputBits.add(b);
  }

  const customStim = opts.stimulus ?? {};
  for (const p of inputPorts) {
    if (Object.prototype.hasOwnProperty.call(customStim, p.name)) {
      const pts = [...customStim[p.name]].sort((a, b) => a.timePs - b.timePs);
      for (const pt of pts) {
        schedulePortTransition(p.name, pt.timePs, pt.value, pt.xmask ?? 0, pt.wideVal, pt.wideX);
      }
      continue;
    }

    // Default auto-bench stimulus (drift-free clock anchored to c * periodPs, inputs launched
    // after the active clock edge so both posedge and negedge designs get a full period, F212):
    if (clkPort && p.name === clkPort.name) {
      setPortAtZero(p.name, 0);
      for (let c = 0; ; c++) {
        const tRise = c * periodPs + halfPeriodPs;
        if (tRise > maxTimePs) break;
        schedulePortTransition(p.name, tRise, 1);
        const tFall = (c + 1) * periodPs;
        if (tFall > maxTimePs) break;
        schedulePortTransition(p.name, tFall, 0);
      }
    } else if (rstPort && p.name === rstPort.name) {
      const activeVal = rstActiveLow ? 0 : 1;
      const inactiveVal = rstActiveLow ? 1 : 0;
      if (resetCycles > 0) {
        setPortAtZero(p.name, activeVal);
        const lastResetEdgePs = negOnlyAuto
          ? resetCycles * periodPs
          : (resetCycles - 1) * periodPs + halfPeriodPs;
        schedulePortTransition(p.name, lastResetEdgePs + rstLaunchDelayPs, inactiveVal);
      } else {
        setPortAtZero(p.name, inactiveVal);
      }
    } else {
      setPortAtZero(p.name, 0);
      for (let c = 1; c <= cycles; c++) {
        const launchPs = !clkPort
          ? c * periodPs
          : negOnlyAuto
            ? (c - 1) * periodPs + dataLaunchDelayPs
            : (c - 1) * periodPs + halfPeriodPs + dataLaunchDelayPs;
        schedulePortTransition(p.name, launchPs, c);
      }
    }
  }

  // Initialize sequential elements to power-up state (ECP5 GSR REGSET, matching mapped.ts)
  for (const f of m.ffs) {
    const rstState = isResetActive(f, vals);
    if (rstState === 1 && f.arst) vals[f.q] = f.arst.value;
    else vals[f.q] = f.arst?.value ?? 0;
  }

  // Settle initial t=0 DC combinational state (bounded topological/relaxation sweep)
  for (let pass = 0; pass < comb.length + m.muls.length + 2; pass++) {
    let changed = false;
    for (const { lut: l } of comb) {
      const nv = evalLut4State(l, vals);
      if (vals[l.out] !== nv) {
        vals[l.out] = nv;
        changed = true;
      }
    }
    for (const u of m.muls) {
      const pVals = evalMul4State(u, vals);
      for (let i = 0; i < 36; i++) {
        const pb = u.p[i];
        if (pb > 1 && vals[pb] !== pVals[i]) {
          vals[pb] = pVals[i];
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // What D should be at each edge, per clock net (D34).
  const order = new CombOrder(
    [
      ...comb.map(({ lut }): CombFn => ({
        ins: lut.ins,
        outs: [lut.out],
        eval: (v) => [evalLut4State(lut, v)],
      })),
      ...m.muls.map((u): CombFn => ({
        ins: [...u.a, ...u.b],
        outs: u.p,
        eval: (v) => evalMul4State(u, v),
      })),
    ],
    m.nBits,
  );
  const oneClock = [...clockBits].filter((b) => inputBits.has(b)).length <= 1;
  const settled = new Map([...clockBits].map((b) => [b, new SettledView(order, vals, oneClock)]));
  const launch = (bit: BitId, val: BitVal, cause: Cause, by: 'clock' | 'reset' | 'input'): void => {
    for (const view of settled.values()) view.launch({ bit, val, cause, by });
  };

  // Seed t=0 waveform change entries for every tracked RTL signal
  const changes = new Map<string, Change[]>();
  const readChange = (timePs: number, bits: BitId[]): Change => {
    let v = 0;
    let x = 0;
    const lim = Math.min(bits.length, 32);
    for (let i = 0; i < lim; i++) {
      const bv = vals[bits[i]];
      if (bv === 1) v = (v | (1 << i)) >>> 0;
      else if (bv === BIT_X) x = (x | (1 << i)) >>> 0;
    }
    if (bits.length <= 32) return [timePs, v >>> 0, x >>> 0];
    let wv = 0n;
    let wx = 0n;
    for (let i = 0; i < bits.length; i++) {
      const bv = vals[bits[i]];
      if (bv === 1) wv |= 1n << BigInt(i);
      else if (bv === BIT_X) wx |= 1n << BigInt(i);
    }
    const wvHex = `0x${wv.toString(16)}`;
    return wx !== 0n
      ? [timePs, v >>> 0, x >>> 0, wvHex, `0x${wx.toString(16)}`]
      : [timePs, v >>> 0, x >>> 0, wvHex];
  };
  const sameChangeVal = (a: Change, b: Change): boolean =>
    a[1] === b[1] && (a[2] ?? 0) === (b[2] ?? 0) && a[3] === b[3] && a[4] === b[4];

  for (const [name, bits] of sigMap) {
    changes.set(name, [readChange(0, bits)]);
  }

  const combDrivenBits = new Set<BitId>();
  for (const l of m.luts) combDrivenBits.add(l.out);
  for (const c of m.carries) for (const b of c.bits) combDrivenBits.add(b.s);
  for (const u of m.muls) for (const b of u.p) if (b > 1) combDrivenBits.add(b);

  const combTransitionCount = new Int32Array(m.nBits);
  let glitchTransitions = 0;
  const violations: TimingViolation[] = [];

  const recordViolation = (v: TimingViolation): void => {
    if (violations.length < maxViolations) violations.push(v);
  };

  // Setup violations whose data has yet to arrive, by flop index or RAM pin.
  const late = new Map<number | string, { v: TimingViolation; want: BitVal; arrived: boolean }>();
  const setLateness = (v: TimingViolation, arrivalPs: number): void => {
    v.observedSkewPs = v.timePs - arrivalPs;
    v.slackPs = v.observedSkewPs - v.requiredPs;
  };
  const dropLate = (key: number | string, nowPs: number): void => {
    const l = late.get(key);
    if (l && !l.arrived) setLateness(l.v, nowPs);
    late.delete(key);
  };
  /** Whether `key` missed its data at the edge before; notes when the data turns up. */
  const wasLate = (key: number | string, val: BitVal, nowPs: number): boolean => {
    const l = late.get(key);
    if (l && !l.arrived && l.want === val) {
      setLateness(l.v, nowPs);
      l.arrived = true;
    }
    return l !== undefined;
  };

  const scheduleInertialBit = (bit: BitId, nextVal: BitVal, duePs: number, cause: Cause): void => {
    if (bit <= 1 || duePs > maxTimePs) return;
    if (nextVal === vals[bit]) {
      // Pulse narrower than gate inertial delay reverted back to current output: cancel pending!
      if (pendingBitVal[bit] !== -1) {
        bitToken[bit]++;
        pendingBitVal[bit] = -1;
        pendingBitDue[bit] = -1;
      }
      return;
    }
    if (pendingBitVal[bit] === nextVal && pendingBitDue[bit] >= 0) {
      // Already transitioning toward `nextVal` from an earlier cause: preserve arrival time.
      return;
    }
    const tok = ++bitToken[bit];
    pendingBitVal[bit] = nextVal;
    pendingBitDue[bit] = duePs;
    heap.push({ timePs: duePs, seq: seq++, kind: 'bit', bit, val: nextVal, token: tok, cause });
  };

  // F210: register/BRAM clock-to-output propagation is pure transport delay (token: 0),
  // so a new clock edge never cancels an in-flight output transition whose delay exceeds periodPs.
  const scheduleTransportBit = (
    bit: BitId,
    nextVal: BitVal,
    duePs: number,
    cause: Cause,
    by: 'clock' | 'reset' = 'clock',
  ): void => {
    launch(bit, nextVal, cause, by);
    if (bit <= 1 || duePs > maxTimePs) return;
    heap.push({ timePs: duePs, seq: seq++, kind: 'bit', bit, val: nextVal, token: 0, cause });
  };

  const readAddrOrX = (bits: BitId[]): number | null => {
    let addr = 0;
    for (let i = 0; i < bits.length; i++) {
      const bv = vals[bits[i]];
      if (bv === BIT_X) return null;
      if (bv === 1) addr |= 1 << i;
    }
    return addr;
  };

  const onClockEdge = (
    clkBit: BitId,
    oldVal: BitVal,
    newVal: BitVal,
    nowPs: number,
    cause: Cause,
  ): void => {
    const isPos = oldVal === 0 && newVal === 1;
    const isNeg = oldVal === 1 && newVal === 0;
    const isUnknownEdge = oldVal === BIT_X || newVal === BIT_X;

    // Reset per-cycle combinational transition counters on active primary clock edges
    // so `glitchTransitions` counts extra bounces (>1 transition on a combinational net within a half-cycle).
    if (isPos || isNeg) {
      combTransitionCount.fill(0);
    }
    const due = settled.get(clkBit)!;
    due.advance(cause);

    for (const ffIdx of ffsByClk[clkBit]) {
      const ff = m.ffs[ffIdx];
      const match =
        (ff.edge === 'posedge' && isPos) ||
        (ff.edge === 'negedge' && isNeg) ||
        (isUnknownEdge &&
          ((ff.edge === 'posedge' && oldVal !== 1 && newVal !== 0) ||
            (ff.edge === 'negedge' && oldVal !== 0 && newVal !== 1)));
      if (!match) continue;

      const rstState = isResetActive(ff, vals);
      if (rstState === 1) continue; // held in async reset/set

      ffLastClkEdgePs[ffIdx] = nowPs;
      ffLastCause[ffIdx] = cause;
      dropLate(ffIdx, nowPs);
      const outDelay = model.ffClkToQPs + wireDelayPs(fanout[ff.q], model);

      if (isUnknownEdge || rstState === BIT_X) {
        scheduleTransportBit(ff.q, BIT_X, nowPs + outDelay, cause);
        continue;
      }

      const elapsed = nowPs - lastChangePs[ff.d];
      const inWindow = elapsed < model.ffSetupPs;
      const want = due.missing(ff.d, vals[ff.d] as BitVal);
      if (inWindow || want !== null) {
        const v: TimingViolation = {
          kind: 'setup',
          timePs: nowPs,
          target: labelOf(ff.q),
          dataBit: labelOf(ff.d),
          clockBit: labelOf(ff.clk),
          observedSkewPs: elapsed,
          requiredPs: model.ffSetupPs,
          slackPs: elapsed - model.ffSetupPs,
        };
        recordViolation(v);
        if (want !== null) late.set(ffIdx, { v, want, arrived: false });
        scheduleTransportBit(ff.q, BIT_X, nowPs + outDelay, cause);
      } else {
        scheduleTransportBit(ff.q, vals[ff.d] as BitVal, nowPs + outDelay, cause);
      }
    }

    for (const bramIdx of bramsByClk[clkBit]) {
      const r = m.brams[bramIdx];
      const match = (r.edge === 'posedge' && isPos) || (r.edge === 'negedge' && isNeg);
      if (!match) continue;

      bramLastClkEdgePs[bramIdx] = nowPs;
      bramLastCause[bramIdx] = cause;
      for (const pin of bramPins[bramIdx]) dropLate(pin, nowPs);
      const outDelay = model.bramClkToOutPs;

      // Check setup on active BRAM pins
      const checkPin = (b: BitId, pinLbl: string): boolean => {
        if (b <= 1) return false;
        const elapsed = nowPs - lastChangePs[b];
        const want = due.missing(b, vals[b] as BitVal);
        if (elapsed < model.bramSetupPs || want !== null) {
          const v: TimingViolation = {
            kind: 'setup',
            timePs: nowPs,
            target: `ram${bramIdx}.${pinLbl}`,
            dataBit: labelOf(b),
            clockBit: labelOf(r.clk),
            observedSkewPs: elapsed,
            requiredPs: model.bramSetupPs,
            slackPs: elapsed - model.bramSetupPs,
          };
          recordViolation(v);
          if (want !== null) late.set(v.target, { v, want, arrived: false });
          return true;
        }
        return false;
      };

      const weViol = checkPin(r.we, 'we');
      const reViol = checkPin(r.re, 're');
      let waViol = false;
      let diViol = false;
      let raViol = false;
      if (vals[r.we] !== 0 || weViol) {
        r.wa.forEach((b, i) => {
          if (checkPin(b, `wa[${i}]`)) waViol = true;
        });
        r.di.forEach((b, i) => {
          if (checkPin(b, `di[${i}]`)) diViol = true;
        });
      }
      if (vals[r.re] !== 0 || reViol) {
        r.ra.forEach((b, i) => {
          if (checkPin(b, `ra[${i}]`)) raViol = true;
        });
      }
      const readViolated = reViol || raViol;

      const mem = bramMem[bramIdx];
      const memX = bramMemX[bramIdx];
      const wordMask = r.di.length >= 32 ? 0xffffffff : ((1 << r.di.length) - 1) >>> 0;
      const weVal = vals[r.we];
      const reVal = vals[r.re];
      const wa = readAddrOrX(r.wa);
      const ra = readAddrOrX(r.ra);

      // Read-first semantics (before this edge's write mutates mem/memX):
      if (reVal === 1 && !reViol) {
        const writeCollision = (weVal !== 0 || weViol) && (wa === null || waViol || wa === ra);
        if (readViolated || ra === null || writeCollision) {
          for (const b of r.do) {
            scheduleTransportBit(b, BIT_X, nowPs + outDelay + wireDelayPs(fanout[b], model), cause);
          }
        } else {
          const word = mem[ra] ?? 0;
          const wx = memX[ra] ?? 0;
          r.do.forEach((b, i) => {
            const bitVal: BitVal = (wx >>> i) & 1 ? BIT_X : (((word >>> i) & 1) as 0 | 1);
            scheduleTransportBit(
              b,
              bitVal,
              nowPs + outDelay + wireDelayPs(fanout[b], model),
              cause,
            );
          });
        }
      } else if (reVal === BIT_X || reViol) {
        for (const b of r.do) {
          scheduleTransportBit(b, BIT_X, nowPs + outDelay + wireDelayPs(fanout[b], model), cause);
        }
      }

      // F214: BRAM writes with X data, X address, or setup violations poison stored word(s) to X
      if (weViol || weVal === BIT_X) {
        if (wa !== null && !waViol) {
          mem[wa] = 0;
          memX[wa] = wordMask;
        } else {
          mem.fill(0);
          memX.fill(wordMask);
        }
      } else if (weVal === 1) {
        if (wa === null || waViol) {
          mem.fill(0);
          memX.fill(wordMask);
        } else if (diViol) {
          mem[wa] = 0;
          memX[wa] = wordMask;
        } else {
          let diWord = 0;
          let diXMask = 0;
          for (let i = 0; i < r.di.length; i++) {
            const bv = vals[r.di[i]];
            if (bv === BIT_X) diXMask |= 1 << i;
            else if (bv === 1) diWord |= 1 << i;
          }
          mem[wa] = diWord >>> 0;
          memX[wa] = diXMask >>> 0;
        }
      }
    }
  };

  // Main event loop: process all events sharing timestamp `nowPs` together before
  // flushing signal trace changes for `nowPs`, so multi-bit simultaneous bus updates
  // at the exact same picosecond coalesce cleanly while staggered picosecond arrivals
  // appear as distinct waveform transitions!
  let nowPs = 0;
  let lastCombResetPs = -1;
  while (heap.length > 0) {
    const first = heap.peek()!;
    if (first.timePs > maxTimePs) break;
    nowPs = first.timePs;
    const dirtySignals = new Set<string>();

    while (heap.length > 0 && heap.peek()!.timePs === nowPs) {
      const ev = heap.pop()!;
      const b = ev.bit;
      if (b <= 1) continue;
      // If `ev.token > 0`, verify it wasn't superseded/cancelled by inertial filtering.
      if (ev.token > 0 && ev.token !== bitToken[b]) continue;
      if (ev.token > 0) {
        pendingBitVal[b] = -1;
        pendingBitDue[b] = -1;
      }

      const oldVal = vals[b];
      if (oldVal === ev.val) continue;
      vals[b] = ev.val;
      lastChangePs[b] = nowPs;
      const cause = ev.cause;
      if (inputBits.has(b)) launch(b, ev.val, cause, 'input');

      // F213: purely combinational designs have no clock edges, so reset per-vector
      // combinational bounce counters whenever a primary input port transitions.
      if (clockBits.size === 0 && primaryInputBits.has(b) && lastCombResetPs !== nowPs) {
        combTransitionCount.fill(0);
        lastCombResetPs = nowPs;
      }

      if (combDrivenBits.has(b)) {
        combTransitionCount[b]++;
        if (combTransitionCount[b] > 1) glitchTransitions++;
      }

      for (const sName of sigsByBit[b]) dirtySignals.add(sName);

      // 1. Hold checks on flops whose D input is `b`
      for (const ffIdx of ffsByD[b]) {
        const ff = m.ffs[ffIdx];
        // data the last edge missed is late, not early
        if (wasLate(ffIdx, ev.val, nowPs) || isResetActive(ff, vals) !== 0) continue;
        const sinceClk = nowPs - ffLastClkEdgePs[ffIdx];
        if (sinceClk >= 0 && sinceClk < model.ffHoldPs) {
          recordViolation({
            kind: 'hold',
            timePs: nowPs,
            target: labelOf(ff.q),
            dataBit: labelOf(ff.d),
            clockBit: labelOf(ff.clk),
            observedSkewPs: sinceClk,
            requiredPs: model.ffHoldPs,
            slackPs: sinceClk - model.ffHoldPs,
          });
          const outDelay = model.ffClkToQPs + wireDelayPs(fanout[ff.q], model);
          const due = Math.max(nowPs + 1, ffLastClkEdgePs[ffIdx] + outDelay);
          scheduleTransportBit(ff.q, BIT_X, due, ffLastCause[ffIdx]);
        }
      }

      // 2. Hold checks on BRAM synchronous inputs
      for (const { bramIdx, pinLabel } of bramsByPin[b]) {
        if (wasLate(pinLabel, ev.val, nowPs)) continue;
        const r = m.brams[bramIdx];
        const sinceClk = nowPs - bramLastClkEdgePs[bramIdx];
        if (sinceClk >= 0 && sinceClk < model.bramHoldPs) {
          const pinLeaf = pinLabel.slice(pinLabel.indexOf('.') + 1);
          const isWritePin =
            pinLeaf === 'we' || pinLeaf.startsWith('wa[') || pinLeaf.startsWith('di[');
          const isReadPin = pinLeaf === 're' || pinLeaf.startsWith('ra[');
          const writeActive = pinLeaf === 'we' || vals[r.we] !== 0;
          const readActive = pinLeaf === 're' || vals[r.re] !== 0;
          if ((isWritePin && writeActive) || (isReadPin && readActive)) {
            recordViolation({
              kind: 'hold',
              timePs: nowPs,
              target: pinLabel,
              dataBit: labelOf(b),
              clockBit: labelOf(r.clk),
              observedSkewPs: sinceClk,
              requiredPs: model.bramHoldPs,
              slackPs: sinceClk - model.bramHoldPs,
            });
            if (isWritePin && writeActive) {
              const wordMask = r.di.length >= 32 ? 0xffffffff : ((1 << r.di.length) - 1) >>> 0;
              const wa = pinLeaf.startsWith('wa[') ? null : readAddrOrX(r.wa);
              if (wa !== null) {
                bramMem[bramIdx][wa] = 0;
                bramMemX[bramIdx][wa] = wordMask;
              } else {
                bramMem[bramIdx].fill(0);
                bramMemX[bramIdx].fill(wordMask);
              }
            }
            if (isReadPin && readActive) {
              for (const outB of r.do) {
                const due = Math.max(
                  nowPs + 1,
                  bramLastClkEdgePs[bramIdx] +
                    model.bramClkToOutPs +
                    wireDelayPs(fanout[outB], model),
                );
                scheduleTransportBit(outB, BIT_X, due, bramLastCause[bramIdx]);
              }
            }
          }
        }
      }

      // 3. Async reset/set level changes on flops
      for (const ffIdx of ffsByArst[b]) {
        const ff = m.ffs[ffIdx];
        const rstState = isResetActive(ff, vals);
        const outDelay = model.ffClkToQPs + wireDelayPs(fanout[ff.q], model);
        if (rstState === 1 && ff.arst) {
          scheduleTransportBit(ff.q, ff.arst.value, nowPs + outDelay, cause, 'reset');
        } else if (rstState === BIT_X) {
          scheduleTransportBit(ff.q, BIT_X, nowPs + outDelay, cause, 'reset');
        }
      }

      // 4. Clock edges on flops and BRAMs
      if (ffsByClk[b].length > 0 || bramsByClk[b].length > 0) {
        onClockEdge(b, oldVal as BitVal, ev.val, nowPs, cause);
      }

      // 5. Re-evaluate downstream LUT4s and carry bits with inertial delay
      for (const lutIdx of lutsByIn[b]) {
        const cell = comb[lutIdx];
        const { lut, fast } = cell;
        const nv = evalLut4State(lut, vals);
        const isFast = fast?.bit === b;
        const ready = nowPs + (isFast ? fast!.delayPs : cell.delayPs);
        if (fast && !isFast) cell.slowUntil = ready;
        const wire = wireDelayPs(fanout[lut.out], model);
        scheduleInertialBit(lut.out, nv, Math.max(ready, cell.slowUntil) + wire, cause);
      }

      // 6. Re-evaluate downstream combinational MULT18X18Ds with inertial delay
      for (const mulIdx of mulsByIn[b]) {
        const mul = m.muls[mulIdx];
        const pVals = evalMul4State(mul, vals);
        for (let i = 0; i < 36; i++) {
          const pb = mul.p[i];
          if (pb <= 1) continue;
          const delay = model.mulDelayPs + wireDelayPs(fanout[pb], model);
          scheduleInertialBit(pb, pVals[i], nowPs + delay, cause);
        }
      }
    }

    for (const sName of dirtySignals) {
      const bits = sigMap.get(sName)!;
      const entry = readChange(nowPs, bits);
      const list = changes.get(sName)!;
      const last = list[list.length - 1];
      if (!last || !sameChangeVal(last, entry)) {
        list.push(entry);
      }
    }
  }

  for (const key of [...late.keys()]) dropLate(key, maxTimePs);

  return {
    changes,
    signals: orderedNames.map((name) => ({
      name,
      width: (sigMap.get(name) ?? []).length,
      isClk: name === clkPort?.name,
    })),
    clkName: clkPort?.name,
    rstName: rstPort?.name,
    violations,
    glitchTransitions,
    endTimePs: maxTimePs,
    periodPs,
    model,
  };
}
