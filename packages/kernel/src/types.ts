import type { Expr, Select, Stmt, Str } from '@owaveform/grammar';

/**
 * Elaborated (flattened) runtime AST. Identifiers are hierarchical flat names
 * (`u0.q`), parameters are folded to literals, and memory accesses are
 * rewritten to explicit memread nodes / mem lvalues during elaboration.
 */
export type RtExpr = Expr | MemRead;

export interface MemRead {
  type: 'memread';
  name: string;
  idx: RtExpr;
}

export interface RtLValue {
  name: string;
  sel: Select | null;
  /** true when name refers to a memory (sel is the word index) */
  mem?: boolean;
}

export type RtStmt = Stmt;

export type CompiledExpr = (S: SignalTable, M: MemoryTable, K: KernelApi) => number;

export interface Signal {
  name: string;
  width: number;
  widthSet: boolean;
  dir: 'input' | 'output' | 'inout' | null;
  kind: 'wire' | 'reg' | null;
  signed: boolean;
  value: number;
  /** bits currently at high-impedance (tristate nets only; value bits are 0 there) */
  zmask: number;
  /** bits currently unknown (value bits are 0 there); all non-wide signals x-init */
  xmask: number;
  /** word storage for widths > 32 (select-only access, see SEMANTICS.md) */
  wide: Uint32Array | null;
  /** wakeups registered by processes and continuous assigns */
  listeners: Listener[];
}

export interface Memory {
  name: string;
  width: number;
  size: number;
  /** lowest declared index (data[i] holds word base+i) */
  base: number;
  data: Uint32Array;
  listeners: Listener[];
}

export type SignalTable = Record<string, Signal>;
export type MemoryTable = Record<string, Memory>;

export interface Listener {
  edge: 'posedge' | 'negedge' | null; // null = level (any change)
  wake: Wakeable;
}

export interface Wakeable {
  queued: boolean;
  run(): void;
}

export interface RtFunction {
  name: string;
  width: number;
  inputs: { name: string; width: number }[];
  body: RtStmt;
}

export interface ContAssign {
  lv: RtLValue;
  expr: RtExpr;
}

export type ProcKind = 'edge' | 'comb' | 'initial' | 'freerun';

export interface ProcDef {
  kind: ProcKind;
  /** edge processes: sensitivity items; comb: inferred level read set */
  sens: { edge: 'posedge' | 'negedge' | null; sig: string }[];
  body: RtStmt;
}

export interface Design {
  name: string;
  /** alias -> canonical signal name (inout port connections) */
  aliases: Map<string, string>;
  signals: Map<string, Signal>;
  memories: Map<string, Memory>;
  order: string[];
  assigns: ContAssign[];
  processes: ProcDef[];
  functions: Map<string, RtFunction>;
}

/** Runtime services expressions may need ($time, functions). */
export interface KernelApi {
  time: number;
  fn: Record<string, (...args: number[]) => number>;
}

export interface SimOptions {
  cycles?: number;
  resetCycles?: number;
  /** hard cap on simulated time for initial-block testbenches */
  maxTime?: number;
  /** use the interpreted (reference) evaluator instead of compiled */
  interpret?: boolean;
}

/** One trace entry: xmask is absent/0 when the value is fully defined. */
export type Change = [time: number, value: number, xmask?: number];

export interface SimResult {
  /** Dense per-time-unit value arrays (viewer compat; D4 change lists below). */
  trace: Map<string, number[]>;
  /** Change lists: per-signal [time, value, xmask] entries. */
  changes: Map<string, Change[]>;
  clkName: string | undefined;
  rstName: string | undefined;
  inputs: string[];
  warnings: string[];
  /** $display/$monitor output lines. */
  output: string[];
  steps: number;
  endTime: number;
  finished: boolean;
}

/** Format a $display value (subset: %d %h %x %b %0d %t, \n \t escapes). */
export function formatDisplay(fmt: string, args: number[]): string {
  let i = 0;
  return fmt
    .replace(/%(0?)([dhxbt])/gi, (_m, zero, conv) => {
      const v = args[i++] ?? 0;
      switch (conv.toLowerCase()) {
        case 'h':
        case 'x':
          return v.toString(16);
        case 'b':
          return v.toString(2);
        case 't':
        case 'd':
        default:
          return String(v);
      }
    })
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t');
}

/** Value type used by Str arguments in syscalls. */
export type SysArg = RtExpr | Str;
