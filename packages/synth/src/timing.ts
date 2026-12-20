/*
 * ROADMAP stage 5: Static Timing Analysis (STA) and resource reporting on the
 * techmapped ECP5 network (LUT4, TRELLIS_FF, MULT18X18D, DP16KD).
 *
 * Computes:
 *   - Cell & logic-level resource counts
 *   - Fanout-aware net & cell delays (configurable Lattice ECP5-6 defaults)
 *   - Combinational cycle checks
 *   - Worst-case max-delay paths (setup slack, critical path hops, fmax)
 *   - Best-case min-delay synchronous paths (hold slack)
 */
import { SynthError } from './ir.js';
import type { BitId, MappedNetlist } from './techmap.js';

export interface TimingModel {
  /** LUT4 A/B/C/D -> Z propagation delay (ps) */
  lutDelayPs: number;
  /** Base routing delay for a driven net with fanout >= 1 (ps) */
  wireBasePs: number;
  /** Additional routing delay per extra fanout load beyond 1 (ps) */
  wireFanoutPs: number;
  /** TRELLIS_FF CLK -> Q propagation delay (ps) */
  ffClkToQPs: number;
  /** TRELLIS_FF DI setup time before active CLK edge (ps) */
  ffSetupPs: number;
  /** TRELLIS_FF DI hold time after active CLK edge (ps) */
  ffHoldPs: number;
  /** Combinational MULT18X18D A/B -> P propagation delay (ps) */
  mulDelayPs: number;
  /** DP16KD CLK -> DO propagation delay (ps) */
  bramClkToOutPs: number;
  /** DP16KD synchronous address/data/enable setup time before CLK (ps) */
  bramSetupPs: number;
  /** DP16KD synchronous address/data/enable hold time after CLK (ps) */
  bramHoldPs: number;
}

/** Representative Lattice ECP5 speed-grade 6 cell + local fanout timing (ps). */
export const ECP5_TIMING_MODEL: Readonly<TimingModel> = {
  lutDelayPs: 240,
  wireBasePs: 160,
  wireFanoutPs: 35,
  ffClkToQPs: 340,
  ffSetupPs: 190,
  ffHoldPs: 80,
  mulDelayPs: 2600,
  bramClkToOutPs: 1850,
  bramSetupPs: 320,
  bramHoldPs: 100,
};

export interface TimingOptions {
  /** Target clock period in picoseconds (default 10,000 ps = 100 MHz). */
  periodPs?: number;
  /** Override any cell or routing delay parameter. */
  model?: Partial<TimingModel>;
}

export interface ResourceCounts {
  luts: number;
  ffs: number;
  muls: number;
  brams: number;
  maxLogicLevels: number;
}

export type TimingNodeKind = 'input' | 'ff' | 'bram' | 'lut' | 'mul' | 'output';

export interface TimingHop {
  bit: BitId;
  label: string;
  kind: TimingNodeKind;
  cellDelayPs: number;
  wireDelayPs: number;
  fanout: number;
  arrivalPs: number;
}

export type PathCategory = 'reg2reg' | 'in2reg' | 'reg2out' | 'in2out';

export interface TimingPath {
  category: PathCategory;
  startpoint: string;
  endpoint: string;
  /** Total data arrival time at endpoint pin (ps). */
  dataArrivalPs: number;
  /** Endpoint setup time (0 for primary output endpoints) (ps). */
  setupPs: number;
  /** Minimum clock period required by this path (`dataArrivalPs + setupPs`) (ps). */
  requiredPeriodPs: number;
  /** Setup slack against `targetPeriodPs` (`targetPeriodPs - requiredPeriodPs`) (ps). */
  slackPs: number;
  /** Number of combinational cells (LUT4 / MULT18X18D) along the path. */
  logicLevels: number;
  hops: TimingHop[];
}

export interface HoldCheck {
  startpoint: string;
  endpoint: string;
  minArrivalPs: number;
  holdPs: number;
  slackPs: number;
}

export interface TimingReport {
  design: string;
  model: TimingModel;
  targetPeriodPs: number;
  targetFreqMhz: number;
  resources: ResourceCounts;
  /** Maximum achievable clock frequency (MHz) for clocked designs, null if purely combinational. */
  fmaxMhz: number | null;
  /** Minimum safe clock period (ps) for clocked designs, null if purely combinational. */
  minPeriodPs: number | null;
  /** Worst synchronous reg-to-reg (or clocked) setup path, if any. */
  criticalClockedPath: TimingPath | null;
  /** Overall longest delay path across all categories (including in2out). */
  criticalPath: TimingPath | null;
  /** Worst synchronous hold check (min-delay reg/bram -> reg/bram), if any. */
  worstHold: HoldCheck | null;
  /** Top worst timing paths sorted by ascending slack (most critical first). */
  topPaths: TimingPath[];
}

/** Build a human-readable bit label map (`BitId -> "count[3]"`). */
export function buildBitLabels(m: MappedNetlist): Map<BitId, string> {
  const labels = new Map<BitId, string>();
  labels.set(0, "1'b0");
  labels.set(1, "1'b1");

  const assignSig = (name: string, bits: BitId[], overwrite = false): void => {
    const scalar = bits.length === 1;
    for (let i = 0; i < bits.length; i++) {
      const b = bits[i];
      if (b <= 1) continue;
      const lbl = scalar ? name : `${name}[${i}]`;
      const cur = labels.get(b);
      if (cur === undefined || overwrite || lbl.length < cur.length) {
        labels.set(b, lbl);
      }
    }
  };

  if (m.sigBits) {
    // Sort names so shorter canonical RTL identifiers win ties deterministically.
    const entries = [...m.sigBits.entries()].sort(
      ([a], [b]) => a.length - b.length || a.localeCompare(b),
    );
    for (const [name, bits] of entries) assignSig(name, bits, false);
  }

  // Port names always take top display priority on port bits.
  for (const p of m.ports) {
    const bits = m.portBits.get(p.name);
    if (bits) assignSig(p.name, bits, true);
  }

  m.ffs.forEach((f, k) => {
    if (!labels.has(f.q)) labels.set(f.q, `ff${k}.q`);
  });
  m.brams.forEach((r, k) => {
    r.do.forEach((b, i) => {
      if (b > 1 && !labels.has(b)) labels.set(b, `ram${k}.do[${i}]`);
    });
  });
  m.muls.forEach((u, k) => {
    u.p.forEach((b, i) => {
      if (b > 1 && !labels.has(b)) labels.set(b, `mul${k}.p[${i}]`);
    });
  });
  m.luts.forEach((l, k) => {
    if (!labels.has(l.out)) labels.set(l.out, `lut${k}`);
  });

  return labels;
}

export function wireDelayPs(fanout: number, model: TimingModel): number {
  if (fanout <= 0) return 0;
  return model.wireBasePs + Math.max(0, fanout - 1) * model.wireFanoutPs;
}

interface CombDriver {
  kind: 'lut' | 'mul';
  idx: number;
  ins: BitId[];
  cellDelayPs: number;
}

interface StartDriver {
  kind: 'input' | 'ff' | 'bram';
  cellDelayPs: number;
  isReg: boolean;
}

export function analyzeTiming(m: MappedNetlist, opts: TimingOptions = {}): TimingReport {
  const model: TimingModel = { ...ECP5_TIMING_MODEL, ...(opts.model ?? {}) };
  const targetPeriodPs = Math.max(1, opts.periodPs ?? 10_000);
  const labels = buildBitLabels(m);
  const labelOf = (b: BitId): string => labels.get(b) ?? `b${b}`;

  // Count fanout loads for every bit id across combinational cells, sequential
  // data inputs, and primary output ports.
  const fanout = new Int32Array(m.nBits);
  const addLoad = (b: BitId): void => {
    if (b > 1 && b < m.nBits) fanout[b]++;
  };

  for (const l of m.luts) l.ins.forEach(addLoad);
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
    if (p.dir !== 'input') {
      for (const b of m.portBits.get(p.name) ?? []) addLoad(b);
    }
  }

  const startDrivers = new Map<BitId, StartDriver>();
  const combDrivers = new Map<BitId, CombDriver>();

  for (const p of m.ports) {
    if (p.dir === 'input') {
      for (const b of m.portBits.get(p.name) ?? []) {
        if (b > 1) startDrivers.set(b, { kind: 'input', cellDelayPs: 0, isReg: false });
      }
    }
  }
  for (const f of m.ffs) {
    startDrivers.set(f.q, { kind: 'ff', cellDelayPs: model.ffClkToQPs, isReg: true });
  }
  for (const r of m.brams) {
    for (const b of r.do) {
      if (b > 1) {
        startDrivers.set(b, { kind: 'bram', cellDelayPs: model.bramClkToOutPs, isReg: true });
      }
    }
  }
  m.luts.forEach((l, idx) => {
    combDrivers.set(l.out, {
      kind: 'lut',
      idx,
      ins: l.ins.filter((b) => b > 1),
      cellDelayPs: model.lutDelayPs,
    });
  });
  m.muls.forEach((u, idx) => {
    const ins = [...u.a, ...u.b].filter((b) => b > 1);
    for (const pBit of u.p) {
      if (pBit > 1) {
        combDrivers.set(pBit, {
          kind: 'mul',
          idx,
          ins,
          cellDelayPs: model.mulDelayPs,
        });
      }
    }
  });

  // Topological sort + combinational loop detection across combDrivers.
  // state: 0 = unvisited, 1 = visiting, 2 = done
  const visitState = new Uint8Array(m.nBits);
  const topoComb: BitId[] = [];
  const dfs = (b: BitId): void => {
    if (b <= 1 || visitState[b] === 2) return;
    if (visitState[b] === 1) {
      throw new SynthError(`timing: combinational loop detected through ${labelOf(b)}`);
    }
    const cd = combDrivers.get(b);
    if (!cd) {
      visitState[b] = 2;
      return;
    }
    visitState[b] = 1;
    for (const inp of cd.ins) {
      if (combDrivers.has(inp) || visitState[inp] === 1) dfs(inp);
    }
    visitState[b] = 2;
    topoComb.push(b);
  };
  for (const b of combDrivers.keys()) dfs(b);

  // Run DAG propagation twice:
  //   Pass A (`allStarts`): all startpoints (primary inputs + FFs + BRAMs)
  //   Pass B (`regOnly`):   synchronous register/BRAM startpoints only (for exact reg2reg fmax & hold)
  interface PropTable {
    active: Uint8Array;
    maxLoadArr: Float64Array;
    maxPinArr: Float64Array;
    maxPred: Int32Array;
    maxLevels: Int32Array;
    startBit: Int32Array;
    minLoadArr: Float64Array;
    minStartBit: Int32Array;
  }

  const propagate = (regOnly: boolean): PropTable => {
    const active = new Uint8Array(m.nBits);
    const maxPinArr = new Float64Array(m.nBits);
    const maxLoadArr = new Float64Array(m.nBits);
    const maxPred = new Int32Array(m.nBits).fill(-1);
    const maxLevels = new Int32Array(m.nBits);
    const startBit = new Int32Array(m.nBits).fill(-1);
    const minLoadArr = new Float64Array(m.nBits).fill(Infinity);
    const minStartBit = new Int32Array(m.nBits).fill(-1);

    for (const [b, sd] of startDrivers) {
      if (regOnly && !sd.isReg) continue;
      active[b] = 1;
      const w = wireDelayPs(fanout[b], model);
      maxPinArr[b] = sd.cellDelayPs;
      maxLoadArr[b] = sd.cellDelayPs + w;
      startBit[b] = b;
      minLoadArr[b] = sd.cellDelayPs + w;
      minStartBit[b] = b;
    }

    for (const b of topoComb) {
      const cd = combDrivers.get(b)!;
      let bestArr = -1;
      let bestIn = -1;
      let bestLvl = 0;
      let bestMin = Infinity;
      let bestMinStart = -1;

      for (const inp of cd.ins) {
        if (!active[inp]) continue;
        if (
          maxLoadArr[inp] > bestArr ||
          (maxLoadArr[inp] === bestArr && maxLevels[inp] > bestLvl)
        ) {
          bestArr = maxLoadArr[inp];
          bestIn = inp;
          bestLvl = maxLevels[inp];
        }
        if (minLoadArr[inp] < bestMin) {
          bestMin = minLoadArr[inp];
          bestMinStart = minStartBit[inp];
        }
      }

      if (bestIn === -1) continue;
      active[b] = 1;
      const w = wireDelayPs(fanout[b], model);
      maxPinArr[b] = bestArr + cd.cellDelayPs;
      maxLoadArr[b] = maxPinArr[b] + w;
      maxPred[b] = bestIn;
      maxLevels[b] = bestLvl + 1;
      startBit[b] = startBit[bestIn];
      minLoadArr[b] = bestMin + cd.cellDelayPs + w;
      minStartBit[b] = bestMinStart;
    }

    return {
      active,
      maxLoadArr,
      maxPinArr,
      maxPred,
      maxLevels,
      startBit,
      minLoadArr,
      minStartBit,
    };
  };

  const allTab = propagate(false);
  const regTab = propagate(true);

  let maxLogicLevels = 0;
  for (let b = 2; b < m.nBits; b++) {
    if (allTab.active[b] && allTab.maxLevels[b] > maxLogicLevels) {
      maxLogicLevels = allTab.maxLevels[b];
    }
  }

  const buildHops = (
    tab: PropTable,
    endBit: BitId,
    endpointLabel: string,
    isOutputPort: boolean,
  ): TimingHop[] => {
    const chain: BitId[] = [];
    for (let cur = endBit; cur !== -1; cur = tab.maxPred[cur]) {
      chain.push(cur);
    }
    chain.reverse();
    const hops: TimingHop[] = chain.map((b) => {
      const sd = startDrivers.get(b);
      const cd = combDrivers.get(b);
      const kind: TimingNodeKind = sd ? sd.kind : cd ? cd.kind : 'lut';
      const cellDelayPs = sd ? sd.cellDelayPs : cd ? cd.cellDelayPs : 0;
      const w = wireDelayPs(fanout[b], model);
      return {
        bit: b,
        label: labelOf(b),
        kind,
        cellDelayPs,
        wireDelayPs: w,
        fanout: fanout[b],
        arrivalPs: tab.maxLoadArr[b],
      };
    });
    if (isOutputPort) {
      hops.push({
        bit: endBit,
        label: endpointLabel,
        kind: 'output',
        cellDelayPs: 0,
        wireDelayPs: 0,
        fanout: 0,
        arrivalPs: tab.maxLoadArr[endBit],
      });
    }
    return hops;
  };

  const allPaths: TimingPath[] = [];
  let worstHold: HoldCheck | null = null;

  const recordSyncEndpoint = (
    dBit: BitId,
    endpointLabel: string,
    setupPs: number,
    holdPs: number,
  ): void => {
    if (dBit <= 1) return;
    // 1. Register-to-register path (if reachable from a register/BRAM)
    if (regTab.active[dBit]) {
      const arr = regTab.maxLoadArr[dBit];
      const req = arr + setupPs;
      const sb = regTab.startBit[dBit];
      allPaths.push({
        category: 'reg2reg',
        startpoint: labelOf(sb),
        endpoint: endpointLabel,
        dataArrivalPs: arr,
        setupPs,
        requiredPeriodPs: req,
        slackPs: targetPeriodPs - req,
        logicLevels: regTab.maxLevels[dBit],
        hops: buildHops(regTab, dBit, endpointLabel, false),
      });

      const minArr = regTab.minLoadArr[dBit];
      const holdSlack = minArr - holdPs;
      if (!worstHold || holdSlack < worstHold.slackPs) {
        worstHold = {
          startpoint: labelOf(regTab.minStartBit[dBit]),
          endpoint: endpointLabel,
          minArrivalPs: minArr,
          holdPs,
          slackPs: holdSlack,
        };
      }
    }

    // 2. Overall worst path into this endpoint if it originates at a primary input
    if (allTab.active[dBit]) {
      const sb = allTab.startBit[dBit];
      const sd = startDrivers.get(sb);
      if (sd && !sd.isReg) {
        const arr = allTab.maxLoadArr[dBit];
        const req = arr + setupPs;
        allPaths.push({
          category: 'in2reg',
          startpoint: labelOf(sb),
          endpoint: endpointLabel,
          dataArrivalPs: arr,
          setupPs,
          requiredPeriodPs: req,
          slackPs: targetPeriodPs - req,
          logicLevels: allTab.maxLevels[dBit],
          hops: buildHops(allTab, dBit, endpointLabel, false),
        });
      }
    }
  };

  m.ffs.forEach((f) => {
    recordSyncEndpoint(f.d, labelOf(f.q), model.ffSetupPs, model.ffHoldPs);
  });

  m.brams.forEach((r, k) => {
    const base = `ram${k}`;
    recordSyncEndpoint(r.we, `${base}.we`, model.bramSetupPs, model.bramHoldPs);
    recordSyncEndpoint(r.re, `${base}.re`, model.bramSetupPs, model.bramHoldPs);
    r.wa.forEach((b, i) =>
      recordSyncEndpoint(b, `${base}.wa[${i}]`, model.bramSetupPs, model.bramHoldPs),
    );
    r.di.forEach((b, i) =>
      recordSyncEndpoint(b, `${base}.di[${i}]`, model.bramSetupPs, model.bramHoldPs),
    );
    r.ra.forEach((b, i) =>
      recordSyncEndpoint(b, `${base}.ra[${i}]`, model.bramSetupPs, model.bramHoldPs),
    );
  });

  for (const p of m.ports) {
    if (p.dir === 'input') continue;
    const bits = m.portBits.get(p.name) ?? [];
    bits.forEach((b, i) => {
      if (b <= 1 || !allTab.active[b]) return;
      const outLbl = bits.length === 1 ? p.name : `${p.name}[${i}]`;
      // If driven by a register path, record reg2out; also record overall if in2out.
      if (regTab.active[b]) {
        const arr = regTab.maxLoadArr[b];
        allPaths.push({
          category: 'reg2out',
          startpoint: labelOf(regTab.startBit[b]),
          endpoint: outLbl,
          dataArrivalPs: arr,
          setupPs: 0,
          requiredPeriodPs: arr,
          slackPs: targetPeriodPs - arr,
          logicLevels: regTab.maxLevels[b],
          hops: buildHops(regTab, b, outLbl, true),
        });
      }
      const sb = allTab.startBit[b];
      const sd = startDrivers.get(sb);
      if (sd && !sd.isReg) {
        const arr = allTab.maxLoadArr[b];
        allPaths.push({
          category: 'in2out',
          startpoint: labelOf(sb),
          endpoint: outLbl,
          dataArrivalPs: arr,
          setupPs: 0,
          requiredPeriodPs: arr,
          slackPs: targetPeriodPs - arr,
          logicLevels: allTab.maxLevels[b],
          hops: buildHops(allTab, b, outLbl, true),
        });
      }
    });
  }

  allPaths.sort((a, b) => a.slackPs - b.slackPs || b.requiredPeriodPs - a.requiredPeriodPs);

  const hasSeq = m.ffs.length > 0 || m.brams.length > 0;
  const reg2regWorst = allPaths.find((p) => p.category === 'reg2reg') ?? null;
  const clockedWorst =
    reg2regWorst ??
    allPaths.find((p) => p.category === 'in2reg' || p.category === 'reg2out') ??
    null;

  const minPeriodPs = hasSeq && clockedWorst ? clockedWorst.requiredPeriodPs : null;
  const fmaxMhz =
    minPeriodPs !== null && minPeriodPs > 0
      ? Math.round((1_000_000 / minPeriodPs) * 10) / 10
      : null;

  return {
    design: m.name,
    model,
    targetPeriodPs,
    targetFreqMhz: Math.round((1_000_000 / targetPeriodPs) * 10) / 10,
    resources: {
      luts: m.luts.length,
      ffs: m.ffs.length,
      muls: m.muls.length,
      brams: m.brams.length,
      maxLogicLevels,
    },
    fmaxMhz,
    minPeriodPs,
    criticalClockedPath: clockedWorst,
    criticalPath: allPaths[0] ?? null,
    worstHold,
    topPaths: allPaths.slice(0, 10),
  };
}
