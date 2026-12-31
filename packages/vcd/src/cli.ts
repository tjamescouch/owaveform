#!/usr/bin/env node
/*
 * CLI entry point for @owaveform/vcd — Differential VCD Equivalence,
 * SVA-style Temporal Assertions, Setup/Hold/Glitch/Toggle Timing Analysis,
 * and UART / Valid-Ready Handshake / USB-HS ULPI Protocol Decoding.
 *
 * Usage:
 *   pnpm vcd diff <lhs.vcd> <rhs.vcd> [options]
 *   pnpm vcd assert <trace.vcd> --clock <sig> --rule "<name>: <formula>" [options]
 *   pnpm vcd timing <trace.vcd> [--clock <sig>] [--setup <n>] [--hold <n>] [options]
 *   pnpm vcd uart <trace.vcd> --line <sig> [--clock <sig> --div <n> | --bit-ticks <n>]
 *   pnpm vcd handshake <trace.vcd> --clock <sig> --valid <sig> [--ready <sig>] [--data <sig>]
 *   pnpm vcd ulpi <trace.vcd> --clock <sig> --data <sig> --dir <sig> --nxt <sig> --stp <sig>
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  checkVcdAssertions,
  formatVcdAssertionReport,
  type VcdAssertionRuleInput,
} from './assertions.js';
import {
  diffVcd,
  formatVcdDiffReport,
  type VcdDiffSemantics,
  type VcdSamplePhase,
} from './diff.js';
import type { ClockEdgeKind } from './four-state.js';
import {
  decodeHandshake,
  decodeUart,
  decodeUlpi,
  formatHandshakeReport,
  formatUartReport,
  formatUlpiReport,
} from './protocols.js';
import { parseVcd } from './reader.js';
import { analyzeVcdTiming, formatVcdTimingReport } from './timing.js';

export interface CliIo {
  cwd?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

const USAGE_TEXT = `Usage:
  pnpm vcd diff <lhs.vcd> <rhs.vcd> [--clock <sig>] [--lhs-clock <sig>] [--rhs-clock <sig>]
                [--edge posedge|negedge|both] [--phase post-edge|pre-edge|before-next-edge]
                [--semantics exact-4state|xz-equivalent|refinement]
                [--lhs-prefix <scope>] [--rhs-prefix <scope>] [--signal <pat>] [--ignore <pat>]
                [--start-cycle <n>] [--max-cycles <n>] [--align-timescale] [--json]
  pnpm vcd assert <trace.vcd> --clock <sig> [--edge posedge|negedge] [--phase pre-edge|post-edge]
                  [--reset <expr>] [--prefix <scope>] [--rule "<name>: <formula>"]...
                  [--rules <rules.json>] [--fail-vacuous] [--weak-end] [--json]
  pnpm vcd timing <trace.vcd> [--clock <sig>] [--edge posedge|negedge] [--reset <sig>]
                  [--setup <ticks>] [--hold <ticks>] [--min-pulse <ticks>]
                  [--cycle-bounces] [--fail-on-glitch] [--signal <pat>] [--ignore <pat>] [--json]
  pnpm vcd uart <trace.vcd> --line <sig> [--clock <sig> --div <n> | --bit-ticks <n> | --baud <n>]
                [--bits <5..9>] [--parity none|even|odd] [--stop <1|2>] [--json]
  pnpm vcd handshake <trace.vcd> --clock <sig> --valid <sig> [--ready <sig>] [--ready-inverted]
                     [--data <sig>] [--last <sig>] [--reset <sig>] [--json]
  pnpm vcd ulpi <trace.vcd> --clock <sig> --data <sig> --dir <sig> --nxt <sig> --stp <sig>
                [--reset <sig>] [--json]`;

function stringifyJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `0x${v.toString(16)}` : v), 2);
}

function readVcdFile(baseCwd: string, filePath: string) {
  const full = resolve(baseCwd, filePath);
  return parseVcd(readFileSync(full, 'utf8'));
}

export function runVcdCli(argv: readonly string[], io: CliIo = {}): number {
  const baseCwd = io.cwd ?? process.env.INIT_CWD ?? process.cwd();
  const out = io.out ?? ((s: string) => process.stdout.write(s + '\n'));
  const err = io.err ?? ((s: string) => process.stderr.write(s + '\n'));

  const args = argv[0] === '--' ? argv.slice(1) : [...argv];
  const cmd = args[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    out(USAGE_TEXT);
    return cmd ? 0 : 2;
  }

  try {
    if (cmd === 'diff') {
      let lhsFile: string | undefined;
      let rhsFile: string | undefined;
      let clock: string | undefined;
      let lhsClock: string | undefined;
      let rhsClock: string | undefined;
      let edge: ClockEdgeKind = 'posedge';
      let samplePhase: VcdSamplePhase = 'post-edge';
      let semantics: VcdDiffSemantics = 'exact-4state';
      let lhsPrefix: string | undefined;
      let rhsPrefix: string | undefined;
      const signals: string[] = [];
      const ignoreSignals: string[] = [];
      let startCycle: number | undefined;
      let maxCycles: number | undefined;
      let alignTimescale = false;
      let allowCycleCountMismatch = false;
      let asJson = false;

      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a === '--clock' && args[i + 1]) clock = args[++i];
        else if (a === '--lhs-clock' && args[i + 1]) lhsClock = args[++i];
        else if (a === '--rhs-clock' && args[i + 1]) rhsClock = args[++i];
        else if (a === '--edge' && args[i + 1]) edge = args[++i] as ClockEdgeKind;
        else if (a === '--phase' && args[i + 1]) samplePhase = args[++i] as VcdSamplePhase;
        else if (a === '--semantics' && args[i + 1]) semantics = args[++i] as VcdDiffSemantics;
        else if (a === '--lhs-prefix' && args[i + 1]) lhsPrefix = args[++i];
        else if (a === '--rhs-prefix' && args[i + 1]) rhsPrefix = args[++i];
        else if (a === '--signal' && args[i + 1]) signals.push(args[++i]);
        else if (a === '--ignore' && args[i + 1]) ignoreSignals.push(args[++i]);
        else if (a === '--start-cycle' && args[i + 1]) startCycle = Number(args[++i]);
        else if (a === '--max-cycles' && args[i + 1]) maxCycles = Number(args[++i]);
        else if (a === '--align-timescale') alignTimescale = true;
        else if (a === '--allow-cycle-mismatch') allowCycleCountMismatch = true;
        else if (a === '--json') asJson = true;
        else if (a.startsWith('-')) {
          err(`Unknown diff option: ${a}`);
          return 2;
        } else if (!lhsFile) lhsFile = a;
        else if (!rhsFile) rhsFile = a;
        else {
          err(`Unexpected argument: ${a}`);
          return 2;
        }
      }

      if (!lhsFile || !rhsFile) {
        err('Usage: pnpm vcd diff <lhs.vcd> <rhs.vcd> [options]');
        return 2;
      }

      const clockOpt =
        lhsClock || rhsClock
          ? { lhs: lhsClock ?? clock ?? 'clk', rhs: rhsClock ?? lhsClock ?? clock, edge }
          : clock;

      const report = diffVcd(readVcdFile(baseCwd, lhsFile), readVcdFile(baseCwd, rhsFile), {
        clock: clockOpt,
        edge,
        samplePhase,
        semantics,
        lhsPrefix,
        rhsPrefix,
        ...(signals.length ? { signals } : {}),
        ...(ignoreSignals.length ? { ignoreSignals } : {}),
        startCycle,
        maxCycles,
        alignTimescale,
        allowCycleCountMismatch,
      });

      out(asJson ? stringifyJson(report) : formatVcdDiffReport(report));
      return report.ok ? 0 : 1;
    }

    if (cmd === 'assert') {
      let traceFile: string | undefined;
      let clock: string | undefined;
      let edge: ClockEdgeKind = 'posedge';
      let samplePhase: 'pre-edge' | 'post-edge' = 'pre-edge';
      let reset: string | undefined;
      let scopePrefix: string | undefined;
      const rules: (string | VcdAssertionRuleInput)[] = [];
      let failOnVacuous = false;
      let weakEnd = false;
      let asJson = false;

      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a === '--clock' && args[i + 1]) clock = args[++i];
        else if (a === '--edge' && args[i + 1]) edge = args[++i] as ClockEdgeKind;
        else if (a === '--phase' && args[i + 1])
          samplePhase = args[++i] as 'pre-edge' | 'post-edge';
        else if (a === '--reset' && args[i + 1]) reset = args[++i];
        else if (a === '--prefix' && args[i + 1]) scopePrefix = args[++i];
        else if (a === '--rule' && args[i + 1]) rules.push(args[++i]);
        else if (a === '--rules' && args[i + 1]) {
          const rawJson = JSON.parse(readFileSync(resolve(baseCwd, args[++i]), 'utf8')) as unknown;
          const arr = Array.isArray(rawJson) ? rawJson : (rawJson as { rules?: unknown[] }).rules;
          if (!Array.isArray(arr)) {
            err('--rules JSON must be an array of rules or an object with a "rules" array');
            return 2;
          }
          for (const item of arr) rules.push(item as string | VcdAssertionRuleInput);
        } else if (a === '--fail-vacuous') failOnVacuous = true;
        else if (a === '--weak-end') weakEnd = true;
        else if (a === '--json') asJson = true;
        else if (a.startsWith('-')) {
          err(`Unknown assert option: ${a}`);
          return 2;
        } else if (!traceFile) traceFile = a;
        else {
          err(`Unexpected argument: ${a}`);
          return 2;
        }
      }

      if (!traceFile || !clock || rules.length === 0) {
        err('Usage: pnpm vcd assert <trace.vcd> --clock <sig> --rule "<formula>" [options]');
        return 2;
      }

      const report = checkVcdAssertions(readVcdFile(baseCwd, traceFile), rules, {
        clock,
        edge,
        samplePhase,
        reset,
        scopePrefix,
        failOnVacuous,
        weakEnd,
      });

      out(asJson ? stringifyJson(report) : formatVcdAssertionReport(report));
      return report.ok ? 0 : 1;
    }

    if (cmd === 'timing') {
      let traceFile: string | undefined;
      let clock: string | undefined;
      let edge: ClockEdgeKind = 'posedge';
      let reset: string | undefined;
      let scopePrefix: string | undefined;
      let setupTicks: number | undefined;
      let holdTicks: number | undefined;
      let minPulseTicks: number | undefined;
      let detectCycleBounces = false;
      let failOnGlitch = false;
      let checkUnknownAtEdge: boolean | undefined;
      const signals: string[] = [];
      const ignoreSignals: string[] = [];
      let asJson = false;

      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a === '--clock' && args[i + 1]) clock = args[++i];
        else if (a === '--edge' && args[i + 1]) edge = args[++i] as ClockEdgeKind;
        else if (a === '--reset' && args[i + 1]) reset = args[++i];
        else if (a === '--prefix' && args[i + 1]) scopePrefix = args[++i];
        else if (a === '--setup' && args[i + 1]) setupTicks = Number(args[++i]);
        else if (a === '--hold' && args[i + 1]) holdTicks = Number(args[++i]);
        else if (a === '--min-pulse' && args[i + 1]) minPulseTicks = Number(args[++i]);
        else if (a === '--cycle-bounces') detectCycleBounces = true;
        else if (a === '--fail-on-glitch') failOnGlitch = true;
        else if (a === '--no-unknown-check') checkUnknownAtEdge = false;
        else if (a === '--signal' && args[i + 1]) signals.push(args[++i]);
        else if (a === '--ignore' && args[i + 1]) ignoreSignals.push(args[++i]);
        else if (a === '--json') asJson = true;
        else if (a.startsWith('-')) {
          err(`Unknown timing option: ${a}`);
          return 2;
        } else if (!traceFile) traceFile = a;
        else {
          err(`Unexpected argument: ${a}`);
          return 2;
        }
      }

      if (!traceFile) {
        err('Usage: pnpm vcd timing <trace.vcd> [options]');
        return 2;
      }

      const report = analyzeVcdTiming(readVcdFile(baseCwd, traceFile), {
        clock,
        edge,
        reset,
        scopePrefix,
        setupTicks,
        holdTicks,
        minPulseTicks,
        detectCycleBounces,
        failOnGlitch,
        checkUnknownAtEdge,
        ...(signals.length ? { signals } : {}),
        ...(ignoreSignals.length ? { ignoreSignals } : {}),
      });

      out(asJson ? stringifyJson(report) : formatVcdTimingReport(report));
      return report.ok ? 0 : 1;
    }

    if (cmd === 'uart') {
      let traceFile: string | undefined;
      let line: string | undefined;
      let clock: string | undefined;
      let clocksPerBit: number | undefined;
      let bitPeriodTicks: number | undefined;
      let baudRate: number | undefined;
      let dataBits = 8;
      let parity: 'none' | 'even' | 'odd' = 'none';
      let stopBits: 1 | 2 = 1;
      let scopePrefix: string | undefined;
      let asJson = false;

      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a === '--line' && args[i + 1]) line = args[++i];
        else if (a === '--clock' && args[i + 1]) clock = args[++i];
        else if (a === '--div' && args[i + 1]) clocksPerBit = Number(args[++i]);
        else if (a === '--bit-ticks' && args[i + 1]) bitPeriodTicks = Number(args[++i]);
        else if (a === '--baud' && args[i + 1]) baudRate = Number(args[++i]);
        else if (a === '--bits' && args[i + 1]) dataBits = Number(args[++i]);
        else if (a === '--parity' && args[i + 1]) parity = args[++i] as 'none' | 'even' | 'odd';
        else if (a === '--stop' && args[i + 1]) stopBits = Number(args[++i]) as 1 | 2;
        else if (a === '--prefix' && args[i + 1]) scopePrefix = args[++i];
        else if (a === '--json') asJson = true;
        else if (a.startsWith('-')) {
          err(`Unknown uart option: ${a}`);
          return 2;
        } else if (!traceFile) traceFile = a;
        else {
          err(`Unexpected argument: ${a}`);
          return 2;
        }
      }

      if (!traceFile || !line) {
        err(
          'Usage: pnpm vcd uart <trace.vcd> --line <sig> [--clock <sig> --div <n> | --bit-ticks <n>]',
        );
        return 2;
      }

      const report = decodeUart(readVcdFile(baseCwd, traceFile), {
        line,
        clock,
        clocksPerBit,
        bitPeriodTicks,
        baudRate,
        dataBits,
        parity,
        stopBits,
        scopePrefix,
      });

      out(asJson ? stringifyJson(report) : formatUartReport(report));
      return report.ok ? 0 : 1;
    }

    if (cmd === 'handshake') {
      let traceFile: string | undefined;
      let clock: string | undefined;
      let edge: ClockEdgeKind = 'posedge';
      let valid: string | undefined;
      let ready: string | undefined;
      let readyInverted = false;
      let data: string | undefined;
      let last: string | undefined;
      let reset: string | undefined;
      let scopePrefix: string | undefined;
      let asJson = false;

      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a === '--clock' && args[i + 1]) clock = args[++i];
        else if (a === '--edge' && args[i + 1]) edge = args[++i] as ClockEdgeKind;
        else if (a === '--valid' && args[i + 1]) valid = args[++i];
        else if (a === '--ready' && args[i + 1]) ready = args[++i];
        else if (a === '--ready-inverted') readyInverted = true;
        else if (a === '--data' && args[i + 1]) data = args[++i];
        else if (a === '--last' && args[i + 1]) last = args[++i];
        else if (a === '--reset' && args[i + 1]) reset = args[++i];
        else if (a === '--prefix' && args[i + 1]) scopePrefix = args[++i];
        else if (a === '--json') asJson = true;
        else if (a.startsWith('-')) {
          err(`Unknown handshake option: ${a}`);
          return 2;
        } else if (!traceFile) traceFile = a;
        else {
          err(`Unexpected argument: ${a}`);
          return 2;
        }
      }

      if (!traceFile || !clock || !valid) {
        err('Usage: pnpm vcd handshake <trace.vcd> --clock <sig> --valid <sig> [options]');
        return 2;
      }

      const report = decodeHandshake(readVcdFile(baseCwd, traceFile), {
        clock,
        edge,
        valid,
        ready,
        readyInverted,
        data,
        last,
        reset,
        scopePrefix,
      });

      out(asJson ? stringifyJson(report) : formatHandshakeReport(report));
      return report.ok ? 0 : 1;
    }

    if (cmd === 'ulpi') {
      let traceFile: string | undefined;
      let clock: string | undefined;
      let data: string | undefined;
      let dir: string | undefined;
      let nxt: string | undefined;
      let stp: string | undefined;
      let reset: string | undefined;
      let scopePrefix: string | undefined;
      let asJson = false;

      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a === '--clock' && args[i + 1]) clock = args[++i];
        else if (a === '--data' && args[i + 1]) data = args[++i];
        else if (a === '--dir' && args[i + 1]) dir = args[++i];
        else if (a === '--nxt' && args[i + 1]) nxt = args[++i];
        else if (a === '--stp' && args[i + 1]) stp = args[++i];
        else if (a === '--reset' && args[i + 1]) reset = args[++i];
        else if (a === '--prefix' && args[i + 1]) scopePrefix = args[++i];
        else if (a === '--json') asJson = true;
        else if (a.startsWith('-')) {
          err(`Unknown ulpi option: ${a}`);
          return 2;
        } else if (!traceFile) traceFile = a;
        else {
          err(`Unexpected argument: ${a}`);
          return 2;
        }
      }

      if (!traceFile || !clock || !data || !dir || !nxt || !stp) {
        err(
          'Usage: pnpm vcd ulpi <trace.vcd> --clock <sig> --data <sig> --dir <sig> --nxt <sig> --stp <sig>',
        );
        return 2;
      }

      const report = decodeUlpi(readVcdFile(baseCwd, traceFile), {
        clock,
        data,
        dir,
        nxt,
        stp,
        reset,
        scopePrefix,
      });

      out(asJson ? stringifyJson(report) : formatUlpiReport(report));
      return report.ok ? 0 : 1;
    }

    err(`Unknown subcommand "${cmd}".\n${USAGE_TEXT}`);
    return 2;
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

// Execute when invoked directly as a CLI entry script
const entryArg = process.argv[1] ?? '';
if (/(?:^|[\\/])cli\.[tj]s$/.test(entryArg)) {
  const code = runVcdCli(process.argv.slice(2));
  if (code !== 0) process.exit(code);
}
