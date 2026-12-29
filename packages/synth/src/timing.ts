/*
 * ROADMAP stage 5: Static Timing Analysis (STA) and resource reporting on the
 * techmapped ECP5 network (LUT4, CCU2C, TRELLIS_FF, MULT18X18D, DP16KD).
 *
 * Computes:
 *   - Cell & logic-level resource counts
 *   - Fanout-aware net & cell delays (configurable Lattice ECP5-6 defaults)
 *   - Combinational cycle checks
 *   - Worst-case max-delay paths (setup slack, critical path hops, fmax),
 *     including half-cycle opposite-edge (`posedge <-> negedge`) paths (F211)
 *   - Best-case min-delay synchronous paths (hold slack)
 */
import { carryCells, carryPins, carryTables } from './carry.js';
import { SynthError } from './ir.js';
import type { BitId, MappedNetlist } from './techmap.js';

export interface TimingModel {
  /** LUT4 A/B/C/D -> Z propagation delay (ps) */
  lutDelayPs: number;
  /** Base routing delay for a driven net with fanout >= 1 (ps) */
  wireBasePs: number;
  /** Additional routing delay per extra fanout load beyond 1 (ps) */
  wireFanoutPs: number;
  /** CCU2C A/B/C -> S of the same bit (ps) */
  carrySumPs: number;
  /** CCU2C A/B/C -> carry out of the same bit (ps) */
  carryStartPs: number;
  /** CCU2C carry in -> carry out of one bit (ps) */
  carryBitPs: number;
  /** CCU2C carry in -> S (ps) */
  carryEndPs: number;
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
  // Yosys's cells_sim.v for the CCU2C, rounded up to a bit from a pair
  carrySumPs: 379,
  carryStartPs: 516,
  carryBitPs: 22,
  carryEndPs: 273,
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
  /** CCU2C blocks; each takes the place of two LUT4s in a slice */
  carries: number;
  ffs: number;
  muls: number;
  brams: number;
  maxLogicLevels: number;
}

export type TimingNodeKind = 'input' | 'ff' | 'bram' | 'lut' | 'carry' | 'mul' | 'output';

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
  /** Minimum clock period required by this path (`dataArrivalPs + setupPs`, doubled for opposite-edge half-cycle paths) (ps). */
  requiredPeriodPs: number;
  /** Setup slack against the path's available clock budget (`targetPeriodPs - requiredPeriodPs` for full-cycle, `targetPeriodPs / 2 - (dataArrivalPs + setupPs)` for half-cycle) (ps). */
  slackPs: number;
  /** Number of combinational cells (LUT4 / MULT18X18D) along the path. */
  logicLevels: number;
  hops: TimingHop[];
  /** True when launch and capture sequential elements use opposite edges of the same clock. */
  halfCycle?: boolean;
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

  m.carries.forEach((c, k) => {
    c.bits.forEach((b, i) => {
      if (!labels.has(b.s)) labels.set(b.s, `carry${k}.s[${i}]`);
      labels.set(b.co, `carry${k}.c[${i}]`);
    });
  });

  return labels;
}

export function wireDelayPs(fanout: number, model: TimingModel): number {
  if (fanout <= 0) return 0;
  return model.wireBasePs + Math.max(0, fanout - 1) * model.wireFanoutPs;
}

interface CombDriver {
  kind: 'lut' | 'carry' | 'mul';
  idx: number;
  ins: BitId[];
  cellDelayPs: number;
  /** the carry input and its own, shorter delay */
  fast?: { bit: BitId; delayPs: number };
  /** logic levels it adds (default 1): a carry chain is one, at its sum */
  levels?: number;
}

interface StartDriver {
  kind: 'input' | 'ff' | 'bram';
  cellDelayPs: number;
  isReg: boolean;
  edge?: 'posedge' | 'negedge';
  clk?: BitId;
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
  // a carry is a wire inside the chain: no load, so no routing delay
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
    startDrivers.set(f.q, {
      kind: 'ff',
      cellDelayPs: model.ffClkToQPs,
      isReg: true,
      edge: f.edge,
      clk: f.clk,
    });
  }
  for (const r of m.brams) {
    for (const b of r.do) {
      if (b > 1) {
        startDrivers.set(b, {
          kind: 'bram',
          cellDelayPs: model.bramClkToOutPs,
          isReg: true,
          edge: r.edge,
          clk: r.clk,
        });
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
  m.carries.forEach((c, idx) => {
    let cin = c.cin;
    for (const b of c.bits) {
      const { sum, carry } = carryTables(b, cin);
      const ins = sum.ins.filter((x) => x > 1);
      combDrivers.set(sum.out, {
        kind: 'carry',
        idx,
        ins,
        cellDelayPs: model.carrySumPs,
        fast: { bit: cin, delayPs: model.carryEndPs },
      });
      combDrivers.set(carry.out, {
        kind: 'carry',
        idx,
        ins,
        cellDelayPs: model.carryStartPs,
        fast: { bit: cin, delayPs: model.carryBitPs },
        levels: 0,
      });
      cin = b.co;
    }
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

  const delayFrom = (cd: CombDriver, inp: BitId): number =>
    cd.fast?.bit === inp ? cd.fast.delayPs : cd.cellDelayPs;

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

  const propagate = (filter: 'all' | 'reg' | 'posedge' | 'negedge'): PropTable => {
    const active = new Uint8Array(m.nBits);
    const maxPinArr = new Float64Array(m.nBits);
    const maxLoadArr = new Float64Array(m.nBits);
    const maxPred = new Int32Array(m.nBits).fill(-1);
    const maxLevels = new Int32Array(m.nBits);
    const startBit = new Int32Array(m.nBits).fill(-1);
    const minLoadArr = new Float64Array(m.nBits).fill(Infinity);
    const minStartBit = new Int32Array(m.nBits).fill(-1);

    for (const [b, sd] of startDrivers) {
      if (filter === 'reg' && !sd.isReg) continue;
      if (filter === 'posedge' && (!sd.isReg || sd.edge !== 'posedge')) continue;
      if (filter === 'negedge' && (!sd.isReg || sd.edge !== 'negedge')) continue;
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
        const delay = delayFrom(cd, inp);
        const arr = maxLoadArr[inp] + delay;
        if (arr > bestArr || (arr === bestArr && maxLevels[inp] > bestLvl)) {
          bestArr = arr;
          bestIn = inp;
          bestLvl = maxLevels[inp];
        }
        if (minLoadArr[inp] + delay < bestMin) {
          bestMin = minLoadArr[inp] + delay;
          bestMinStart = minStartBit[inp];
        }
      }

      if (bestIn === -1) continue;
      active[b] = 1;
      const w = wireDelayPs(fanout[b], model);
      maxPinArr[b] = bestArr;
      maxLoadArr[b] = maxPinArr[b] + w;
      maxPred[b] = bestIn;
      maxLevels[b] = bestLvl + (cd.levels ?? 1);
      startBit[b] = startBit[bestIn];
      minLoadArr[b] = bestMin + w;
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

  const allTab = propagate('all');
  const regTab = propagate('reg');
  const posRegTab = propagate('posedge');
  const negRegTab = propagate('negedge');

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
    const hops: TimingHop[] = chain.map((b, i) => {
      const sd = startDrivers.get(b);
      const cd = combDrivers.get(b);
      const kind: TimingNodeKind = sd ? sd.kind : cd ? cd.kind : 'lut';
      const cellDelayPs = sd ? sd.cellDelayPs : cd ? delayFrom(cd, chain[i - 1]) : 0;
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
    captureEdge: 'posedge' | 'negedge',
    captureClk: BitId,
    setupPs: number,
    holdPs: number,
  ): void => {
    if (dBit <= 1) return;
    // 1. Register-to-register paths: evaluate same-edge (full-cycle) and opposite-edge (half-cycle, F211)
    const candidates: { tab: PropTable; halfCycle: boolean }[] = [
      { tab: captureEdge === 'posedge' ? posRegTab : negRegTab, halfCycle: false },
      { tab: captureEdge === 'posedge' ? negRegTab : posRegTab, halfCycle: true },
    ];
    let bestPath: TimingPath | null = null;
    for (const { tab, halfCycle: oppEdge } of candidates) {
      if (!tab.active[dBit]) continue;
      const sb = tab.startBit[dBit];
      const sd = startDrivers.get(sb);
      const isHalfCycle = oppEdge && sd?.clk === captureClk;
      const arr = tab.maxLoadArr[dBit];
      const rawReq = arr + setupPs;
      const req = isHalfCycle ? 2 * rawReq : rawReq;
      const budget = isHalfCycle ? Math.floor(targetPeriodPs / 2) : targetPeriodPs;
      const slackPs = budget - rawReq;
      const cand: TimingPath = {
        category: 'reg2reg',
        startpoint: labelOf(sb),
        endpoint: endpointLabel,
        dataArrivalPs: arr,
        setupPs,
        requiredPeriodPs: req,
        slackPs,
        logicLevels: tab.maxLevels[dBit],
        hops: buildHops(tab, dBit, endpointLabel, false),
        ...(isHalfCycle ? { halfCycle: true } : {}),
      };
      if (
        !bestPath ||
        cand.slackPs < bestPath.slackPs ||
        (cand.slackPs === bestPath.slackPs && cand.requiredPeriodPs > bestPath.requiredPeriodPs)
      ) {
        bestPath = cand;
      }

      const minSb = tab.minStartBit[dBit];
      const minSd = startDrivers.get(minSb);
      const minHalf = oppEdge && minSd?.clk === captureClk;
      const minArr = tab.minLoadArr[dBit] + (minHalf ? Math.floor(targetPeriodPs / 2) : 0);
      const holdSlack = minArr - holdPs;
      if (!worstHold || holdSlack < worstHold.slackPs) {
        worstHold = {
          startpoint: labelOf(minSb),
          endpoint: endpointLabel,
          minArrivalPs: tab.minLoadArr[dBit],
          holdPs,
          slackPs: holdSlack,
        };
      }
    }
    if (bestPath) allPaths.push(bestPath);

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
    recordSyncEndpoint(f.d, labelOf(f.q), f.edge, f.clk, model.ffSetupPs, model.ffHoldPs);
  });

  m.brams.forEach((r, k) => {
    const base = `ram${k}`;
    recordSyncEndpoint(r.we, `${base}.we`, r.edge, r.clk, model.bramSetupPs, model.bramHoldPs);
    recordSyncEndpoint(r.re, `${base}.re`, r.edge, r.clk, model.bramSetupPs, model.bramHoldPs);
    r.wa.forEach((b, i) =>
      recordSyncEndpoint(b, `${base}.wa[${i}]`, r.edge, r.clk, model.bramSetupPs, model.bramHoldPs),
    );
    r.di.forEach((b, i) =>
      recordSyncEndpoint(b, `${base}.di[${i}]`, r.edge, r.clk, model.bramSetupPs, model.bramHoldPs),
    );
    r.ra.forEach((b, i) =>
      recordSyncEndpoint(b, `${base}.ra[${i}]`, r.edge, r.clk, model.bramSetupPs, model.bramHoldPs),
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
      carries: carryCells(m.carries),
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
