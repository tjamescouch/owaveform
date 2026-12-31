/*
 * Differential VCD Equivalence Oracle.
 *
 * Compares two VCD traces signal-by-signal either at active clock edges /
 * cycle boundaries (aligning traces across different timescales or clock
 * periods, e.g. owaveform vs Icarus Verilog `vvp` vs Yosys `sim -vcd` vs
 * picosecond gate-timed netlists) or across continuous timestamps, reporting
 * exact per-bit `0`/`1`/`x`/`z` bitvector diagnostics.
 */
import {
  bit4At,
  extractClockEdges,
  format4StateBits,
  format4StateHex,
  getVcdVarMap,
  resolveVcdSignalPath,
  sampleVcd4State,
  timescaleToFemtoseconds,
  type Bit4,
  type ClockEdgeKind,
  type FourStateVec,
} from './four-state.js';
import { parseVcd, type VcdDoc, type VcdVar } from './reader.js';

export type VcdDiffSemantics = 'exact-4state' | 'xz-equivalent' | 'refinement';
export type VcdSamplePhase = 'post-edge' | 'pre-edge' | 'before-next-edge';

export interface VcdClockSpec {
  lhs: string;
  rhs?: string;
  edge?: ClockEdgeKind;
}

export interface VcdDiffOptions {
  /** Clock signal name (or `{ lhs, rhs, edge }`) for cycle-accurate comparison. */
  clock?: string | VcdClockSpec;
  /** Active clock edge when `clock` is a string (default `'posedge'`). */
  edge?: ClockEdgeKind;
  /**
   * Where within each clock cycle to sample signals (default `'post-edge'`):
   * - `'post-edge'`: settled post-NBA value at `t_edge + sampleOffset`
   * - `'pre-edge'`: Preponed setup value strictly before `t_edge`
   * - `'before-next-edge'`: settled value strictly before `t_edge[c + 1]`
   *   (ideal for comparing zero-delay RTL against gate-delayed VCDs)
   */
  samplePhase?: VcdSamplePhase;
  lhsSampleOffset?: number;
  rhsSampleOffset?: number;
  /**
   * Bitwise equivalence relation (default `'exact-4state'`):
   * - `'exact-4state'`: `'0'`, `'1'`, `'x'`, and `'z'` must match identically
   * - `'xz-equivalent'`: `'0'` and `'1'` match identically; `'x'` and `'z'` both match unknown
   * - `'refinement'`: defined `'0'`/`'1'` bits in LHS must match RHS; LHS `'x'`/`'z'` allow any RHS bit
   */
  semantics?: VcdDiffSemantics;
  /** Optional scope prefix to strip from LHS signal paths (e.g. `'top'`). */
  lhsPrefix?: string;
  /** Optional scope prefix to strip from RHS signal paths (e.g. `'tb.dut'`). */
  rhsPrefix?: string;
  /** Explicit signal path mapping (`lhsSignal -> rhsSignal`). */
  signalMap?: Record<string, string>;
  /** Optional allowlist of signal names or `*` wildcard patterns. */
  signals?: string[];
  /** Optional blocklist of signal names or `*` wildcard patterns (e.g. `['_*']`). */
  ignoreSignals?: string[];
  /** Require exact relative scope hierarchy match without unique-suffix fallback. */
  strictHierarchy?: boolean;
  /** First clock cycle index to compare (default `0`; set e.g. `2` to skip pre-reset cycles). */
  startCycle?: number;
  /** Maximum number of clock cycles to compare from `startCycle`. */
  maxCycles?: number;
  /** Allow LHS and RHS to have different total clock cycle counts without failing. */
  allowCycleCountMismatch?: boolean;
  /** Start timestamp in continuous timestamp mode (default `0`). */
  startTime?: number;
  /** End timestamp in continuous timestamp mode. */
  endTime?: number;
  /** Normalize timestamps using each VCD's `$timescale` in timestamp mode. */
  alignTimescale?: boolean;
  /** Value assumed before a signal's first VCD entry (default `'x'`). */
  uninitialized?: 'x' | '0';
  /** Maximum detailed mismatch records stored in `mismatches` (default `64`). */
  maxMismatches?: number;
}

export interface VcdPairedSignal {
  name: string;
  lhsPath: string;
  rhsPath: string;
  width: number;
}

export interface VcdWidthMismatch {
  name: string;
  lhsPath: string;
  rhsPath: string;
  lhsWidth: number;
  rhsWidth: number;
}

export interface VcdBitDiff {
  bit: number;
  lhs: Bit4;
  rhs: Bit4;
}

export interface VcdSignalMismatch {
  signal: string;
  lhsPath: string;
  rhsPath: string;
  width: number;
  cycle: number | null;
  lhsTime: number;
  rhsTime: number;
  lhsBits: string;
  rhsBits: string;
  lhsHex: string;
  rhsHex: string;
  /** ASCII caret mask (`^` on differing bit lanes, `.` on matching lanes, MSB-first). */
  diffCaret: string;
  differingBits: VcdBitDiff[];
}

export interface VcdDiffReport {
  ok: boolean;
  mode: 'clocked' | 'timestamps';
  semantics: VcdDiffSemantics;
  samplePhase?: VcdSamplePhase;
  lhsClock?: string;
  rhsClock?: string;
  lhsCycles?: number;
  rhsCycles?: number;
  cycleCountMismatch: boolean;
  pointsCompared: number;
  pairedSignals: VcdPairedSignal[];
  unmatchedLhs: string[];
  unmatchedRhs: string[];
  widthMismatches: VcdWidthMismatch[];
  totalMismatches: number;
  mismatches: VcdSignalMismatch[];
  warnings: string[];
}

function unescapePath(path: string): string {
  return path
    .split('.')
    .map((s) => s.replace(/^\\/, ''))
    .join('.');
}

function compileGlob(pattern: string): (name: string) => boolean {
  const trimmed = pattern.trim();
  if (!trimmed.includes('*')) {
    return (name: string) => name === trimmed || unescapePath(name) === trimmed;
  }
  const escaped = trimmed
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  const re = new RegExp(`^${escaped}$`);
  return (name: string) => re.test(name) || re.test(unescapePath(name));
}

function detectCommonRoot(vars: VcdVar[]): string | null {
  if (vars.length === 0) return null;
  const firstScope = vars[0].scope[0];
  if (!firstScope) return null;
  for (const v of vars) {
    if (v.scope[0] !== firstScope) return null;
  }
  return firstScope;
}

function stripPrefix(path: string, prefix: string | null): string {
  if (!prefix) return unescapePath(path);
  if (path.startsWith(`${prefix}.`)) return unescapePath(path.slice(prefix.length + 1));
  const normP = unescapePath(path);
  const normPre = unescapePath(prefix);
  if (normP.startsWith(`${normPre}.`)) return normP.slice(normPre.length + 1);
  return normP;
}

function uniqueNonRealVars(doc: VcdDoc, prefix?: string): VcdVar[] {
  const seen = new Set<string>();
  const out: VcdVar[] = [];
  for (const v of doc.vars) {
    if (v.type === 'real' || seen.has(v.path)) continue;
    if (prefix) {
      const normP = unescapePath(v.path);
      const normPre = unescapePath(prefix);
      if (
        v.path !== prefix &&
        !v.path.startsWith(`${prefix}.`) &&
        normP !== normPre &&
        !normP.startsWith(`${normPre}.`)
      ) {
        continue;
      }
    }
    seen.add(v.path);
    out.push(v);
  }
  return out;
}

function bitsMatch(a: Bit4, b: Bit4, semantics: VcdDiffSemantics): boolean {
  if (a === b) return true;
  if (semantics === 'xz-equivalent') {
    return (a === 'x' || a === 'z') && (b === 'x' || b === 'z');
  }
  if (semantics === 'refinement') {
    return a === 'x' || a === 'z';
  }
  return false;
}

function compareSamples(
  pair: VcdPairedSignal,
  lhsVec: FourStateVec,
  rhsVec: FourStateVec,
  semantics: VcdDiffSemantics,
  cycle: number | null,
  lhsTime: number,
  rhsTime: number,
): VcdSignalMismatch | null {
  // Fast BigInt bitwise path before per-bit diagnostic formatting
  if (semantics === 'exact-4state') {
    if (
      lhsVec.value === rhsVec.value &&
      lhsVec.xmask === rhsVec.xmask &&
      lhsVec.zmask === rhsVec.zmask
    ) {
      return null;
    }
  } else if (semantics === 'xz-equivalent') {
    const lx = lhsVec.xmask | lhsVec.zmask;
    const rx = rhsVec.xmask | rhsVec.zmask;
    if (lx === rx && (lhsVec.value & ~lx) === (rhsVec.value & ~rx)) {
      return null;
    }
  } else {
    const defMask = ~(lhsVec.xmask | lhsVec.zmask);
    const rhsUnknown = rhsVec.xmask | rhsVec.zmask;
    if ((rhsUnknown & defMask) === 0n && (lhsVec.value & defMask) === (rhsVec.value & defMask)) {
      return null;
    }
  }

  const differingBits: VcdBitDiff[] = [];
  let caret = '';
  for (let i = pair.width - 1; i >= 0; i--) {
    const a = bit4At(lhsVec, i);
    const b = bit4At(rhsVec, i);
    if (bitsMatch(a, b, semantics)) {
      caret += '.';
    } else {
      caret += '^';
      differingBits.push({ bit: i, lhs: a, rhs: b });
    }
  }
  if (differingBits.length === 0) return null;

  return {
    signal: pair.name,
    lhsPath: pair.lhsPath,
    rhsPath: pair.rhsPath,
    width: pair.width,
    cycle,
    lhsTime,
    rhsTime,
    lhsBits: format4StateBits(lhsVec),
    rhsBits: format4StateBits(rhsVec),
    lhsHex: format4StateHex(lhsVec),
    rhsHex: format4StateHex(rhsVec),
    diffCaret: caret,
    differingBits,
  };
}

export function diffVcd(
  lhsInput: VcdDoc | string,
  rhsInput: VcdDoc | string,
  opts: VcdDiffOptions = {},
): VcdDiffReport {
  const lhsDoc = typeof lhsInput === 'string' ? parseVcd(lhsInput) : lhsInput;
  const rhsDoc = typeof rhsInput === 'string' ? parseVcd(rhsInput) : rhsInput;
  const semantics: VcdDiffSemantics = opts.semantics ?? 'exact-4state';
  const maxMismatches = opts.maxMismatches ?? 64;
  const uninitialized = opts.uninitialized ?? 'x';
  const warnings: string[] = [];

  const allowMatchers = opts.signals?.length ? opts.signals.map(compileGlob) : null;
  const ignoreMatchers = opts.ignoreSignals?.length ? opts.ignoreSignals.map(compileGlob) : null;
  const keepSignal = (canonical: string, lhsPath: string, rhsPath: string): boolean => {
    if (ignoreMatchers && ignoreMatchers.some((m) => m(canonical) || m(lhsPath) || m(rhsPath))) {
      return false;
    }
    if (allowMatchers) {
      return allowMatchers.some((m) => m(canonical) || m(lhsPath) || m(rhsPath));
    }
    return true;
  };

  const lhsVarMap = getVcdVarMap(lhsDoc);
  const rhsVarMap = getVcdVarMap(rhsDoc);
  const pairedSignals: VcdPairedSignal[] = [];
  const widthMismatches: VcdWidthMismatch[] = [];
  const matchedLhs = new Set<string>();
  const matchedRhs = new Set<string>();

  if (opts.signalMap) {
    for (const [rawL, rawR] of Object.entries(opts.signalMap)) {
      const lp = resolveVcdSignalPath(lhsDoc, rawL, opts.lhsPrefix);
      const rp = resolveVcdSignalPath(rhsDoc, rawR, opts.rhsPrefix);
      if (!lp) {
        warnings.push(`LHS signal "${rawL}" not found`);
        continue;
      }
      if (!rp) {
        warnings.push(`RHS signal "${rawR}" not found`);
        continue;
      }
      matchedLhs.add(lp);
      matchedRhs.add(rp);
      const lv = lhsVarMap.get(lp)!;
      const rv = rhsVarMap.get(rp)!;
      const canonical = rawL;
      if (!keepSignal(canonical, lp, rp)) continue;
      if (lv.width !== rv.width) {
        widthMismatches.push({
          name: canonical,
          lhsPath: lp,
          rhsPath: rp,
          lhsWidth: lv.width,
          rhsWidth: rv.width,
        });
      } else {
        pairedSignals.push({ name: canonical, lhsPath: lp, rhsPath: rp, width: lv.width });
      }
    }
  } else {
    const lhsVars = uniqueNonRealVars(lhsDoc, opts.lhsPrefix);
    const rhsVars = uniqueNonRealVars(rhsDoc, opts.rhsPrefix);
    const effLhsPre = opts.lhsPrefix ?? detectCommonRoot(lhsVars);
    const effRhsPre = opts.rhsPrefix ?? detectCommonRoot(rhsVars);

    const rhsByRel = new Map<string, VcdVar>();
    for (const rv of rhsVars) {
      const rel = stripPrefix(rv.path, effRhsPre);
      if (!rhsByRel.has(rel)) rhsByRel.set(rel, rv);
    }

    for (const lv of lhsVars) {
      const rel = stripPrefix(lv.path, effLhsPre);
      let rv = rhsByRel.get(rel);
      if (!rv && !opts.strictHierarchy) {
        const candPath = resolveVcdSignalPath(rhsDoc, rel, opts.rhsPrefix);
        if (candPath && !matchedRhs.has(candPath)) {
          rv = rhsVarMap.get(candPath);
        }
      }
      if (!rv) continue;
      matchedLhs.add(lv.path);
      matchedRhs.add(rv.path);
      if (!keepSignal(rel, lv.path, rv.path)) continue;
      if (lv.width !== rv.width) {
        widthMismatches.push({
          name: rel,
          lhsPath: lv.path,
          rhsPath: rv.path,
          lhsWidth: lv.width,
          rhsWidth: rv.width,
        });
      } else {
        pairedSignals.push({ name: rel, lhsPath: lv.path, rhsPath: rv.path, width: lv.width });
      }
    }
  }

  const allLhsVars = uniqueNonRealVars(lhsDoc, opts.lhsPrefix);
  const allRhsVars = uniqueNonRealVars(rhsDoc, opts.rhsPrefix);
  const unmatchedLhs = allLhsVars.filter((v) => !matchedLhs.has(v.path)).map((v) => v.path);
  const unmatchedRhs = allRhsVars.filter((v) => !matchedRhs.has(v.path)).map((v) => v.path);

  if (pairedSignals.length === 0 && widthMismatches.length === 0) {
    warnings.push('no matching signals found between LHS and RHS VCDs');
  }

  const mismatches: VcdSignalMismatch[] = [];
  let totalMismatches = 0;

  if (opts.clock) {
    const clkSpec: VcdClockSpec =
      typeof opts.clock === 'string'
        ? { lhs: opts.clock, rhs: opts.clock, edge: opts.edge }
        : opts.clock;
    const edge: ClockEdgeKind = clkSpec.edge ?? opts.edge ?? 'posedge';
    const samplePhase: VcdSamplePhase = opts.samplePhase ?? 'post-edge';
    const lhsClk = resolveVcdSignalPath(lhsDoc, clkSpec.lhs, opts.lhsPrefix);
    const rhsClk = resolveVcdSignalPath(rhsDoc, clkSpec.rhs ?? clkSpec.lhs, opts.rhsPrefix);
    if (!lhsClk) {
      throw new Error(`diffVcd: LHS clock signal "${clkSpec.lhs}" not found`);
    }
    if (!rhsClk) {
      throw new Error(`diffVcd: RHS clock signal "${clkSpec.rhs ?? clkSpec.lhs}" not found`);
    }

    const lhsEdges = extractClockEdges(lhsDoc, lhsClk, edge);
    const rhsEdges = extractClockEdges(rhsDoc, rhsClk, edge);
    const startCycle = Math.max(0, opts.startCycle ?? 0);
    const availCommon = Math.max(0, Math.min(lhsEdges.length, rhsEdges.length) - startCycle);
    const count =
      opts.maxCycles !== undefined
        ? Math.min(availCommon, Math.max(0, opts.maxCycles))
        : availCommon;
    const cycleCountMismatch =
      opts.maxCycles === undefined
        ? lhsEdges.length !== rhsEdges.length
        : lhsEdges.length < startCycle + opts.maxCycles ||
            rhsEdges.length < startCycle + opts.maxCycles
          ? lhsEdges.length !== rhsEdges.length
          : false;

    if (cycleCountMismatch && !opts.allowCycleCountMismatch) {
      warnings.push(
        `clock cycle count mismatch: LHS has ${lhsEdges.length} ${edge}s on ${lhsClk}, RHS has ${rhsEdges.length} on ${rhsClk}`,
      );
    }

    const lhsOff = opts.lhsSampleOffset ?? 0;
    const rhsOff = opts.rhsSampleOffset ?? 0;

    for (let k = 0; k < count; k++) {
      const c = startCycle + k;
      let lhsT = lhsEdges[c] + lhsOff;
      let rhsT = rhsEdges[c] + rhsOff;
      let lhsStrict = false;
      let rhsStrict = false;

      if (samplePhase === 'pre-edge') {
        lhsStrict = lhsOff === 0;
        rhsStrict = rhsOff === 0;
      } else if (samplePhase === 'before-next-edge') {
        if (c + 1 < lhsEdges.length) {
          lhsT = lhsEdges[c + 1];
          lhsStrict = true;
        } else {
          lhsT = lhsDoc.endTime;
          lhsStrict = false;
        }
        if (c + 1 < rhsEdges.length) {
          rhsT = rhsEdges[c + 1];
          rhsStrict = true;
        } else {
          rhsT = rhsDoc.endTime;
          rhsStrict = false;
        }
      }

      for (const pair of pairedSignals) {
        const lv = sampleVcd4State(lhsDoc, pair.lhsPath, lhsT, {
          strictlyBefore: lhsStrict,
          uninitialized,
        });
        const rv = sampleVcd4State(rhsDoc, pair.rhsPath, rhsT, {
          strictlyBefore: rhsStrict,
          uninitialized,
        });
        const diff = compareSamples(pair, lv, rv, semantics, c, lhsEdges[c], rhsEdges[c]);
        if (diff) {
          totalMismatches++;
          if (mismatches.length < maxMismatches) mismatches.push(diff);
        }
      }
    }

    const ok =
      pairedSignals.length > 0 &&
      widthMismatches.length === 0 &&
      totalMismatches === 0 &&
      (!cycleCountMismatch || Boolean(opts.allowCycleCountMismatch)) &&
      count > 0;

    if (count === 0) {
      warnings.push(`0 active ${edge} clock cycles found to compare`);
    }

    return {
      ok,
      mode: 'clocked',
      semantics,
      samplePhase,
      lhsClock: lhsClk,
      rhsClock: rhsClk,
      lhsCycles: lhsEdges.length,
      rhsCycles: rhsEdges.length,
      cycleCountMismatch,
      pointsCompared: count,
      pairedSignals,
      unmatchedLhs,
      unmatchedRhs,
      widthMismatches,
      totalMismatches,
      mismatches,
      warnings,
    };
  }

  // Continuous timestamp union mode
  const startTime = opts.startTime ?? 0;
  const lhsScale = opts.alignTimescale ? timescaleToFemtoseconds(lhsDoc.timescale) : 1n;
  const rhsScale = opts.alignTimescale ? timescaleToFemtoseconds(rhsDoc.timescale) : 1n;
  const maxScaledEnd =
    opts.endTime !== undefined
      ? BigInt(opts.endTime) * lhsScale
      : BigInt(lhsDoc.endTime) * lhsScale > BigInt(rhsDoc.endTime) * rhsScale
        ? BigInt(lhsDoc.endTime) * lhsScale
        : BigInt(rhsDoc.endTime) * rhsScale;
  const minScaledStart = BigInt(startTime) * lhsScale;

  const scaledSet = new Set<bigint>([minScaledStart]);
  for (const pair of pairedSignals) {
    for (const e of lhsDoc.fourState?.get(pair.lhsPath) ?? []) {
      const st = BigInt(e.time) * lhsScale;
      if (st >= minScaledStart && st <= maxScaledEnd) scaledSet.add(st);
    }
    for (const e of rhsDoc.fourState?.get(pair.rhsPath) ?? []) {
      const st = BigInt(e.time) * rhsScale;
      if (st >= minScaledStart && st <= maxScaledEnd) scaledSet.add(st);
    }
  }
  const points = [...scaledSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const st of points) {
    const lt = Number(st / lhsScale);
    const rt = Number(st / rhsScale);
    for (const pair of pairedSignals) {
      const lv = sampleVcd4State(lhsDoc, pair.lhsPath, lt, { uninitialized });
      const rv = sampleVcd4State(rhsDoc, pair.rhsPath, rt, { uninitialized });
      const diff = compareSamples(pair, lv, rv, semantics, null, lt, rt);
      if (diff) {
        totalMismatches++;
        if (mismatches.length < maxMismatches) mismatches.push(diff);
      }
    }
  }

  const ok =
    pairedSignals.length > 0 &&
    widthMismatches.length === 0 &&
    totalMismatches === 0 &&
    points.length > 0;

  return {
    ok,
    mode: 'timestamps',
    semantics,
    cycleCountMismatch: false,
    pointsCompared: points.length,
    pairedSignals,
    unmatchedLhs,
    unmatchedRhs,
    widthMismatches,
    totalMismatches,
    mismatches,
    warnings,
  };
}

export function formatVcdDiffReport(report: VcdDiffReport): string {
  const lines: string[] = [];
  const head = report.ok ? 'PASS' : 'FAIL';
  const modeDesc =
    report.mode === 'clocked'
      ? `${report.pointsCompared} clock cycles (${report.samplePhase}, ${report.semantics})`
      : `${report.pointsCompared} timestamps (${report.semantics})`;
  lines.push(
    `VCD DIFF ${head}: ${report.pairedSignals.length} signals across ${modeDesc}, ${report.totalMismatches} mismatches`,
  );
  for (const w of report.warnings) {
    lines.push(`  WARN: ${w}`);
  }
  for (const wm of report.widthMismatches) {
    lines.push(
      `  WIDTH MISMATCH ${wm.name}: LHS ${wm.lhsPath}[${wm.lhsWidth}b] != RHS ${wm.rhsPath}[${wm.rhsWidth}b]`,
    );
  }
  for (const m of report.mismatches) {
    const loc =
      m.cycle !== null
        ? `cycle ${m.cycle} (lhs #${m.lhsTime}, rhs #${m.rhsTime})`
        : `lhs #${m.lhsTime}, rhs #${m.rhsTime}`;
    const bitList = m.differingBits
      .slice(0, 8)
      .map((b) => `[${b.bit}]:${b.lhs}!=${b.rhs}`)
      .join(', ');
    lines.push(`  MISMATCH ${m.signal} (${m.width}b) @ ${loc}:`);
    lines.push(`    LHS (${m.lhsPath}): ${m.lhsBits} (${m.lhsHex})`);
    lines.push(`    RHS (${m.rhsPath}): ${m.rhsBits} (${m.rhsHex})`);
    lines.push(
      `    DIFF${' '.repeat(Math.max(1, m.lhsPath.length + 3))}: ${m.diffCaret}  ${bitList}`,
    );
  }
  if (report.totalMismatches > report.mismatches.length) {
    lines.push(`  ... and ${report.totalMismatches - report.mismatches.length} more mismatches`);
  }
  return lines.join('\n');
}
