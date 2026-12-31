/*
 * VCD Timing, Glitch/Bounce, Setup/Hold & Bit-Toggle Activity Analyzer.
 *
 * Inspects any VCD trace (from owaveform, Icarus `vvp`, Yosys, `@owaveform/synth`
 * picosecond gate-timing, or a Cynthion / iCESugar-Pro hardware logic analyzer)
 * for per-signal switching activity, narrow combinational hazard pulses,
 * multi-bounce intra-cycle glitches, setup/hold window violations, and
 * unknown (`x`/`z`) values sampled on active clock edges.
 */
import {
  bit4At,
  extractClockEdges,
  format4StateBits,
  getVcdVarMap,
  resolveVcdSignalPath,
  sampleVcd4State,
  type ClockEdgeKind,
  type FourStateVec,
} from './four-state.js';
import { parseVcd, type Vcd4StateChange, type VcdDoc } from './reader.js';

export interface VcdTimingOptions {
  /** Optional clock signal for synchronous setup/hold, X-capture, and intra-cycle bounce checks. */
  clock?: string;
  /** Active clock edge (default `'posedge'`). */
  edge?: ClockEdgeKind;
  /** Optional reset signal; cycles where reset is active (`== resetActiveLevel`) skip setup/hold/X checks. */
  reset?: string;
  /** Active logic level of `reset` (`0` for `rst_n`, `1` for `rst`; auto-inferred from `*n` suffix when omitted). */
  resetActiveLevel?: 0 | 1;
  /** Required setup window before active clock edge in VCD ticks (`[t_clk - setupTicks, t_clk)`). */
  setupTicks?: number;
  /** Required hold window after active clock edge in VCD ticks (`(t_clk, t_clk + holdTicks)`). */
  holdTicks?: number;
  /** Also flag transitions occurring at `t === t_clk` as zero-skew setup/hold violations (default `false`). */
  includeZeroSkew?: boolean;
  /** Minimum legal pulse duration in VCD ticks; shorter pulses are flagged as `'narrow-pulse'` glitches. */
  minPulseTicks?: number;
  /** Flag signals that transition `> 1` time strictly between consecutive active clock edges (default `false`). */
  detectCycleBounces?: boolean;
  /** Flag unknown (`x`/`z`) values sampled strictly before active clock edges (default `true` when `clock` is set). */
  checkUnknownAtEdge?: boolean;
  /** Optional scope prefix for resolving signal names. */
  scopePrefix?: string;
  /** Optional allowlist of signal names or `*` patterns to analyze. */
  signals?: string[];
  /** Optional blocklist of signal names or `*` patterns to skip. */
  ignoreSignals?: string[];
  /** Treat any detected glitch pulse/bounce as a failure (`ok = false`, default `false`). */
  failOnGlitch?: boolean;
  /** Maximum recorded glitch and violation diagnostics (default `128`). */
  maxDiagnostics?: number;
}

export interface VcdSignalActivity {
  path: string;
  width: number;
  /** Total recorded state transitions after the initial sample. */
  transitions: number;
  /** Sum of `0 -> 1` and `1 -> 0` bit flips across all bit lanes. */
  bitToggles: number;
  /** Clean `0 -> 1` transitions on bit 0. */
  risingEdges: number;
  /** Clean `1 -> 0` transitions on bit 0. */
  fallingEdges: number;
  /** Transitions into a state containing one or more `'x'` bits. */
  xTransitions: number;
  /** Transitions into a state containing one or more `'z'` bits. */
  zTransitions: number;
  /** Detected narrow-pulse or intra-cycle multi-bounce glitches on this signal. */
  glitches: number;
}

export interface VcdGlitchEvent {
  kind: 'narrow-pulse' | 'multi-bounce';
  signal: string;
  startTime: number;
  endTime: number;
  durationTicks: number;
  cycle?: number;
  transitionCount?: number;
}

export interface VcdSetupHoldViolation {
  kind: 'setup' | 'hold' | 'unknown-at-edge';
  signal: string;
  clock: string;
  cycle: number;
  edgeTime: number;
  dataChangeTime?: number;
  observedSkewTicks?: number;
  requiredTicks?: number;
  slackTicks?: number;
  sampledBits: string;
}

export interface VcdTimingReport {
  ok: boolean;
  clock?: string;
  clockCycles: number;
  signals: VcdSignalActivity[];
  glitches: VcdGlitchEvent[];
  violations: VcdSetupHoldViolation[];
  summary: {
    totalSignals: number;
    totalTransitions: number;
    totalBitToggles: number;
    totalGlitches: number;
    setupViolations: number;
    holdViolations: number;
    unknownCaptures: number;
  };
}

function compileMatcher(pattern: string): (path: string) => boolean {
  const p = pattern.trim();
  if (!p.includes('*')) {
    return (path: string) => path === p || path.endsWith(`.${p}`);
  }
  const escaped = p
    .split('*')
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  const re = new RegExp(`^${escaped}$`);
  return (path: string) => re.test(path);
}

function countDefinedBitFlips(width: number, a: Vcd4StateChange, b: Vcd4StateChange): number {
  const defBoth = ~(a.xmask | a.zmask | b.xmask | b.zmask);
  let diff = (a.value ^ b.value) & defBoth;
  let flips = 0;
  for (let i = 0; i < width && diff !== 0n; i++) {
    if ((diff & 1n) !== 0n) flips++;
    diff >>= 1n;
  }
  return flips;
}

export function analyzeVcdTiming(
  docInput: VcdDoc | string,
  opts: VcdTimingOptions = {},
): VcdTimingReport {
  const doc = typeof docInput === 'string' ? parseVcd(docInput) : docInput;
  const maxDiagnostics = opts.maxDiagnostics ?? 128;
  const varMap = getVcdVarMap(doc);

  const clkPath = opts.clock ? resolveVcdSignalPath(doc, opts.clock, opts.scopePrefix) : null;
  if (opts.clock && !clkPath) {
    throw new Error(`analyzeVcdTiming: clock signal "${opts.clock}" not found`);
  }
  const rstPath = opts.reset ? resolveVcdSignalPath(doc, opts.reset, opts.scopePrefix) : null;
  if (opts.reset && !rstPath) {
    throw new Error(`analyzeVcdTiming: reset signal "${opts.reset}" not found`);
  }
  const rstActiveLevel: 0 | 1 =
    opts.resetActiveLevel ?? (rstPath && /(_n|n)$/i.test(rstPath) ? 0 : 1);

  const edge: ClockEdgeKind = opts.edge ?? 'posedge';
  const edges = clkPath ? extractClockEdges(doc, clkPath, edge) : [];

  const allow = opts.signals?.length ? opts.signals.map(compileMatcher) : null;
  const ignore = opts.ignoreSignals?.length ? opts.ignoreSignals.map(compileMatcher) : null;

  // Deduplicate vars that share the same VCD id (aliases) unless explicitly filtered by name
  const seenIds = new Set<string>();
  const targetPaths: string[] = [];
  for (const v of doc.vars) {
    if (v.type === 'real') continue;
    if (ignore && ignore.some((m) => m(v.path))) continue;
    if (allow) {
      if (!allow.some((m) => m(v.path))) continue;
    } else {
      if (seenIds.has(v.id)) continue;
    }
    seenIds.add(v.id);
    targetPaths.push(v.path);
  }

  const clkId = clkPath ? varMap.get(clkPath)?.id : undefined;
  const rstId = rstPath ? varMap.get(rstPath)?.id : undefined;

  const isResetActiveAt = (t: number): boolean => {
    if (!rstPath) return false;
    const s = sampleVcd4State(doc, rstPath, t, { strictlyBefore: true });
    const b = bit4At(s, 0);
    return (rstActiveLevel === 1 && b === '1') || (rstActiveLevel === 0 && b === '0');
  };

  const signals: VcdSignalActivity[] = [];
  const glitches: VcdGlitchEvent[] = [];
  const violations: VcdSetupHoldViolation[] = [];

  let totalTransitions = 0;
  let totalBitToggles = 0;
  let totalGlitches = 0;
  let setupViolations = 0;
  let holdViolations = 0;
  let unknownCaptures = 0;

  const setupTicks = opts.setupTicks ?? 0;
  const holdTicks = opts.holdTicks ?? 0;
  const minPulseTicks = opts.minPulseTicks ?? 0;
  const checkUnknown = opts.checkUnknownAtEdge ?? Boolean(clkPath);

  for (const path of targetPaths) {
    const v = varMap.get(path)!;
    const list = doc.fourState?.get(path) ?? [];
    let transitions = 0;
    let bitToggles = 0;
    let risingEdges = 0;
    let fallingEdges = 0;
    let xTransitions = 0;
    let zTransitions = 0;
    let sigGlitches = 0;

    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      if (i > 0) {
        const prev = list[i - 1];
        transitions++;
        bitToggles += countDefinedBitFlips(v.width, prev, cur);

        const prevVec: FourStateVec = {
          width: v.width,
          value: prev.value,
          xmask: prev.xmask,
          zmask: prev.zmask,
        };
        const curVec: FourStateVec = {
          width: v.width,
          value: cur.value,
          xmask: cur.xmask,
          zmask: cur.zmask,
        };
        const b0Prev = bit4At(prevVec, 0);
        const b0Cur = bit4At(curVec, 0);
        if (b0Prev === '0' && b0Cur === '1') risingEdges++;
        if (b0Prev === '1' && b0Cur === '0') fallingEdges++;

        if (cur.xmask !== 0n) xTransitions++;
        if (cur.zmask !== 0n) zTransitions++;

        if (minPulseTicks > 0 && i + 1 < list.length && v.id !== clkId) {
          const next = list[i + 1];
          const dur = next.time - cur.time;
          if (dur > 0 && dur < minPulseTicks) {
            sigGlitches++;
            totalGlitches++;
            if (glitches.length < maxDiagnostics) {
              glitches.push({
                kind: 'narrow-pulse',
                signal: path,
                startTime: cur.time,
                endTime: next.time,
                durationTicks: dur,
              });
            }
          }
        }
      } else {
        if (cur.xmask !== 0n) xTransitions++;
        if (cur.zmask !== 0n) zTransitions++;
      }
    }

    // Intra-cycle combinational multi-bounce check (>1 transition strictly inside (edge[c], edge[c+1]))
    if (clkPath && opts.detectCycleBounces && v.id !== clkId && list.length > 1) {
      let ptr = 1;
      for (let c = 0; c + 1 < edges.length; c++) {
        const tA = edges[c];
        const tB = edges[c + 1];
        while (ptr < list.length && list[ptr].time <= tA) ptr++;
        let count = 0;
        let firstT = tA;
        let lastT = tA;
        let j = ptr;
        while (j < list.length && list[j].time < tB) {
          if (count === 0) firstT = list[j].time;
          lastT = list[j].time;
          count++;
          j++;
        }
        if (count > 1) {
          sigGlitches++;
          totalGlitches++;
          if (glitches.length < maxDiagnostics) {
            glitches.push({
              kind: 'multi-bounce',
              signal: path,
              startTime: firstT,
              endTime: lastT,
              durationTicks: lastT - firstT,
              cycle: c,
              transitionCount: count,
            });
          }
        }
      }
    }

    // Synchronous setup, hold, and X/Z-at-capture checks on non-clock, non-reset signals
    if (clkPath && v.id !== clkId && v.id !== rstId && edges.length > 0) {
      let ptr = 1;
      for (let c = 0; c < edges.length; c++) {
        const tEdge = edges[c];
        if (isResetActiveAt(tEdge)) continue;
        const preSample = sampleVcd4State(doc, path, tEdge, { strictlyBefore: true });
        const bitsStr = format4StateBits(preSample);

        if (checkUnknown && (preSample.xmask !== 0n || preSample.zmask !== 0n)) {
          unknownCaptures++;
          if (violations.length < maxDiagnostics) {
            violations.push({
              kind: 'unknown-at-edge',
              signal: path,
              clock: clkPath,
              cycle: c,
              edgeTime: tEdge,
              sampledBits: bitsStr,
            });
          }
        }

        if (setupTicks > 0 || holdTicks > 0) {
          const winLo = tEdge - setupTicks;
          const winHi = tEdge + holdTicks;
          while (ptr < list.length && list[ptr].time < winLo) ptr++;
          for (let j = ptr; j < list.length && list[j].time <= winHi; j++) {
            const ct = list[j].time;
            if (
              setupTicks > 0 &&
              ct >= winLo &&
              (opts.includeZeroSkew ? ct <= tEdge : ct < tEdge)
            ) {
              const skew = tEdge - ct;
              if (skew < setupTicks) {
                setupViolations++;
                if (violations.length < maxDiagnostics) {
                  violations.push({
                    kind: 'setup',
                    signal: path,
                    clock: clkPath,
                    cycle: c,
                    edgeTime: tEdge,
                    dataChangeTime: ct,
                    observedSkewTicks: skew,
                    requiredTicks: setupTicks,
                    slackTicks: skew - setupTicks,
                    sampledBits: bitsStr,
                  });
                }
              }
            }
            if (holdTicks > 0 && ct <= winHi && (opts.includeZeroSkew ? ct >= tEdge : ct > tEdge)) {
              const skew = ct - tEdge;
              if (skew < holdTicks) {
                holdViolations++;
                if (violations.length < maxDiagnostics) {
                  violations.push({
                    kind: 'hold',
                    signal: path,
                    clock: clkPath,
                    cycle: c,
                    edgeTime: tEdge,
                    dataChangeTime: ct,
                    observedSkewTicks: skew,
                    requiredTicks: holdTicks,
                    slackTicks: skew - holdTicks,
                    sampledBits: bitsStr,
                  });
                }
              }
            }
          }
        }
      }
    }

    totalTransitions += transitions;
    totalBitToggles += bitToggles;
    signals.push({
      path,
      width: v.width,
      transitions,
      bitToggles,
      risingEdges,
      fallingEdges,
      xTransitions,
      zTransitions,
      glitches: sigGlitches,
    });
  }

  const ok =
    setupViolations === 0 &&
    holdViolations === 0 &&
    unknownCaptures === 0 &&
    (!opts.failOnGlitch || totalGlitches === 0);

  return {
    ok,
    clock: clkPath ?? undefined,
    clockCycles: edges.length,
    signals,
    glitches,
    violations,
    summary: {
      totalSignals: signals.length,
      totalTransitions,
      totalBitToggles,
      totalGlitches,
      setupViolations,
      holdViolations,
      unknownCaptures,
    },
  };
}

export function formatVcdTimingReport(report: VcdTimingReport): string {
  const s = report.summary;
  const lines: string[] = [
    `VCD TIMING ${report.ok ? 'PASS' : 'FAIL'}: ${s.totalSignals} signals, ${s.totalTransitions} transitions, ${s.totalBitToggles} bit toggles, ${s.totalGlitches} glitches, ${s.setupViolations} setup + ${s.holdViolations} hold + ${s.unknownCaptures} X/Z-capture violations`,
  ];
  for (const g of report.glitches) {
    const cyc = g.cycle !== undefined ? ` (cycle ${g.cycle}, ${g.transitionCount} bounces)` : '';
    lines.push(
      `  GLITCH [${g.kind}] ${g.signal}: #${g.startTime}..#${g.endTime} (${g.durationTicks} ticks)${cyc}`,
    );
  }
  for (const v of report.violations) {
    if (v.kind === 'unknown-at-edge') {
      lines.push(
        `  VIOLATION [X/Z @ edge] ${v.signal} = ${v.sampledBits} on ${v.clock} cycle ${v.cycle} (#${v.edgeTime})`,
      );
    } else {
      lines.push(
        `  VIOLATION [${v.kind.toUpperCase()}] ${v.signal} changed @ #${v.dataChangeTime} vs ${v.clock} cycle ${v.cycle} (#${v.edgeTime}): skew ${v.observedSkewTicks} < ${v.requiredTicks} ticks (slack ${v.slackTicks})`,
      );
    }
  }
  return lines.join('\n');
}
