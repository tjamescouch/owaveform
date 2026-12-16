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
  /** declared signed: element reads are signed operands (LRM) */
  signed: boolean;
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

/** One $display argument: value, xmask, static width (for x digits), and
 * static signedness (%d prints signed operands as signed, like Icarus). */
export interface DisplayArg {
  v: number;
  x: number;
  w: number;
  s?: boolean;
}

/**
 * Format a $display value (subset: %d %h %x %b %0d %t, \n \t escapes).
 * Unknown bits print like Icarus: all-x decimal is `x`, partial is `X`; hex
 * digits are `x` when the whole nibble is unknown, `X` when part of it is.
 */
export function formatDisplay(fmt: string, args: (DisplayArg | number)[]): string {
  let i = 0;
  return fmt
    .replace(/%(0?)([dhxbt])/gi, (_m, _zero, conv) => {
      const raw = args[i++] ?? 0;
      const a: DisplayArg = typeof raw === 'number' ? { v: raw, x: 0, w: 32 } : raw;
      switch (conv.toLowerCase()) {
        case 'h':
        case 'x': {
          if (!a.x) return a.v.toString(16);
          let s = '';
          for (let n = Math.ceil(a.w / 4) - 1; n >= 0; n--) {
            const nib = Math.min(4, a.w - n * 4);
            const xm = (a.x >>> (n * 4)) & ((1 << nib) - 1);
            if (!xm) s += ((a.v >>> (n * 4)) & 0xf).toString(16);
            else s += xm === ((1 << nib) - 1) ? 'x' : 'X';
          }
          return s.replace(/^0+(?=.)/, '');
        }
        case 'b': {
          if (!a.x) return a.v.toString(2);
          let s = '';
          for (let n = a.w - 1; n >= 0; n--)
            s += (a.x >>> n) & 1 ? 'x' : String((a.v >>> n) & 1);
          return s.replace(/^0+(?=.)/, '');
        }
        case 't':
        case 'd':
        default: {
          if (!a.x) {
            // %d of a signed operand prints signed decimal (IEEE 1364,
            // matching Icarus); %t and unsigned operands stay unsigned.
            if (a.s && conv.toLowerCase() === 'd') {
              const sh = 32 - Math.min(a.w, 32);
              return String(((a.v << sh) >> sh) | 0);
            }
            return String(a.v);
          }
          const full = a.w >= 32 ? 0xffffffff : ((1 << a.w) - 1) >>> 0;
          return (a.x & full) === full ? 'x' : 'X';
        }
      }
    })
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t');
}

/** Value type used by Str arguments in syscalls. */
export type SysArg = RtExpr | Str;
