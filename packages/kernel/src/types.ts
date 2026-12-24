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
  /** optional bit/part slice within the selected memory word (merged at commit time) */
  memSlice?: { lsb: RtExpr; width: number };
  /** present for left-hand concatenation targets `{a, b[3:0], c}` (G1.4) */
  parts?: RtLValue[];
}

export type RtStmt = Stmt;

export type CompiledExpr = (S: SignalTable, M: MemoryTable, K: KernelApi) => number;

export interface Signal {
  name: string;
  width: number;
  widthSet: boolean;
  /** declared lowest index, absent when 0. For display only: elaboration
   * rebases every select, so bit 0 is the lowest bit everywhere else (F154) */
  lsb?: number;
  dir: 'input' | 'output' | 'inout' | null;
  kind: 'wire' | 'reg' | null;
  signed: boolean;
  value: number;
  /** bits currently at high-impedance (tristate nets only; value bits are 0 there) */
  zmask: number;
  /** bits currently unknown (value bits are 0 there); every 4-state signal x-inits */
  xmask: number;
  /** SystemVerilog 2-state type (bit, int): writes fold x and z to 0 (F118) */
  twoState: boolean;
  /** value and unknown planes for widths > 32, low word first; value and
   * xmask mirror word 0 */
  wide: Uint32Array | null;
  wideX: Uint32Array | null;
  /** high-impedance plane for wide tristate nets/regs (allocated lazily) */
  wideZ?: Uint32Array | null;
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
  /** 32-bit words per element (1 up to 32 bits); element i is data[i * stride ...] */
  stride: number;
  data: Uint32Array;
  listeners: Listener[];
}

export type SignalTable = Record<string, Signal>;
export type MemoryTable = Record<string, Memory>;

export interface Listener {
  edge: 'posedge' | 'negedge' | null; // null = level (any change)
  /** optional bit offset for edge sensitivity on a bit-select (defaults to 0) */
  bit?: number;
  wake: Wakeable;
}

export interface Wakeable {
  queued: boolean;
  run(): void;
}

export interface RtFunction {
  name: string;
  automatic?: boolean;
  isVoid?: boolean;
  width: number;
  signed?: boolean;
  twoState?: boolean;
  retTypeInfo?: unknown;
  inputs: {
    name: string;
    width: number;
    signed?: boolean;
    twoState?: boolean;
    typeInfo?: unknown;
    rawDefault?: Expr;
    defaultExpr?: RtExpr;
  }[];
  locals?: {
    name: string;
    width: number;
    signed?: boolean;
    twoState?: boolean;
    static?: boolean;
    init?: RtExpr;
  }[];
  /** module-table flat memory names allocated for function-local unpacked arrays */
  localMems?: string[];
  body: RtStmt;
}

export interface RtTask {
  name: string;
  ports: {
    name?: string;
    dir: 'input' | 'output' | 'inout';
    flat: string;
    width: number;
    signed?: boolean;
    typeInfo?: unknown;
    rawDefault?: Expr;
    defaultExpr?: RtExpr;
  }[];
  body: RtStmt;
  /** A function with output arguments, kept as a task. */
  fromFunction?: boolean;
  /** Such a function declared `automatic`: it may not call itself. */
  automatic?: boolean;
  /** Its output port that carries the value it returns, if it returns one. */
  result?: string;
}

export interface ContAssign {
  lv: RtLValue;
  expr: RtExpr;
}

export type ProcKind = 'edge' | 'comb' | 'initial' | 'freerun';

export interface ProcDef {
  kind: ProcKind;
  /** edge processes: sensitivity items; comb: inferred level read set */
  sens: { edge: 'posedge' | 'negedge' | null; sig: string; bit?: number }[];
  /** SystemVerilog flavour when written as always_ff / always_comb / always_latch */
  sv?: 'ff' | 'comb' | 'latch';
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
  /** variable declaration initializers (reg x = 0;), run once before t=0 */
  inits: ContAssign[];
  processes: ProcDef[];
  functions: Map<string, RtFunction>;
  tasks?: Map<string, RtTask>;
}

/** Runtime services expressions may need ($time, functions). */
export interface KernelApi {
  time: number;
  fn: Record<string, (...args: number[]) => number>;
  /** functions with an argument or result wider than 32 bits */
  fnBig?: Record<string, (...args: bigint[]) => bigint>;
  /** 4-state function evaluator for void, side-effecting, or x-carrying calls (F273) */
  fn4?: Record<string, (...args: { v: bigint; x: bigint }[]) => { v: bigint; x: bigint }>;
  /** functions that must run in 4-state even when all arguments are 2-state (F273) */
  fnNeeds4?: Record<string, boolean>;
  /** selects of 32-bit values in compiled code, with positions outside the
   * vector handled as in the interpreter */
  rd?: (v: number, lo: number, w: number) => number;
  wr?: (cur: number, width: number, lo: number, w: number, v: number) => number;
  /** runtime $sformatf helper returning packed ASCII bytes and bit width */
  sformatf?: (args: (RtExpr | Str)[]) => { v: bigint; w: number };
  /** runtime $random / $random(seed) helper returning a signed 32-bit integer */
  random?: (seedSig?: string, seedVal?: number) => number;
  /** module-level variable/memory writes performed inside void/side-effecting functions */
  writeSig?: (name: string, val: bigint, x?: bigint) => void;
  writeSigSlice?: (name: string, lo: bigint, w: number, val: bigint, x?: bigint) => void;
  writeMem?: (name: string, idx: number, val: bigint) => void;
  writeMemSlice?: (name: string, idx: number, lsb: bigint, w: number, val: bigint) => void;
  /** a printing system task ($display, $write, $info, $warning, $error) run
   * inside a function; `ctx` carries the function's locals */
  syscall?: (name: string, args: (RtExpr | Str)[], ctx: unknown) => void;
}

export interface SimOptions {
  cycles?: number;
  resetCycles?: number;
  /** hard cap on simulated time for initial-block testbenches */
  maxTime?: number;
  /** use the interpreted (reference) evaluator instead of compiled */
  interpret?: boolean;
}

/** Full >32-bit value or xmask plane: emitted as a JSON-safe `'0x...'` hex string (`bigint` also accepted by readers). */
export type WidePlane = string | bigint;

/** One trace entry: xmask is absent/0 when defined; signals >32 bits carry JSON-safe `'0x...'` wideVal/wideX. */
export type Change = [
  time: number,
  value: number,
  xmask?: number,
  wideVal?: WidePlane,
  wideX?: WidePlane,
];

/** A signal of a simulated design, as a waveform writer needs it. */
export interface SimSignal {
  name: string;
  width: number;
  /** declared lowest index of a vector, absent when 0 */
  lsb?: number;
  signed: boolean;
}

export interface SimResult {
  /** Every signal in declaration order, with its width: the `signals` that `writeVcd` takes. */
  signals: SimSignal[];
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
  /**
   * What `JSON.stringify` writes: the same fields, with `trace` and `changes`
   * as plain objects keyed by signal name. (A `Map` stringifies as `{}`.)
   */
  toJSON(): Record<string, unknown>;
}

/** One $display argument: value, xmask, static width (for x digits), and
 * static signedness (%d prints signed operands as signed, like Icarus). */
export interface DisplayArg {
  v: number;
  x: number;
  w: number;
  s?: boolean;
  /** full value when the self-determined width exceeds 32 bits (F113) */
  big?: bigint;
  /** unknown bits of `big` */
  bigX?: bigint;
}

/**
 * Format a $display value (Icarus-matched subset: %d %h %x %b %o %c %s %t,
 * optional field width, %0 for minimal width, \n \t escapes).
 * Unknown bits print like Icarus: all-x decimal is `x`, partial is `X`; hex
 * digits are `x` when the whole group of bits is unknown, `X` when part is.
 * Default widths match Icarus: %d space-pads to the operand's maximal
 * decimal width, %h/%b/%o zero-pad to the operand width; %0 strips to
 * minimal; an explicit count (%3d) right-justifies with spaces. %t stays
 * minimal -- a documented deviation (raw ticks, no $timeformat).
 */
export function formatDisplay(fmt: string, args: (DisplayArg | number)[]): string {
  let i = 0;
  const out = fmt
    .replace(/%(?:%|(\d*)([dhxbocst]))/gi, (_m, width: string | undefined, conv?: string) => {
      if (conv === undefined) return '%'; // %% is one token (F112)
      width = width ?? '';
      const raw = args[i++] ?? 0;
      const a: DisplayArg = typeof raw === 'number' ? { v: raw, x: 0, w: 32 } : raw;
      const c = conv.toLowerCase();
      const minimal = width === '0';

      // h/b/o print by bit-group; the group digit is x/X when unknown
      const grouped = (bits: number): string => {
        if (a.big != null) {
          const digits = Math.ceil(a.w / bits);
          let s = '';
          for (let g = digits - 1; g >= 0; g--) {
            const mask = (1 << Math.min(bits, a.w - g * bits)) - 1;
            const at = (p: bigint): number => Number((p >> BigInt(g * bits)) & BigInt(mask));
            const xm = at(a.bigX ?? 0n);
            s += !xm ? at(a.big).toString(1 << bits) : xm === mask ? 'x' : 'X';
          }
          return minimal ? s.replace(/^0+(?=.)/, '') : s;
        }
        const digits = Math.ceil(a.w / bits);
        let s = '';
        for (let g = digits - 1; g >= 0; g--) {
          const take = Math.min(bits, a.w - g * bits);
          const mask = (1 << take) - 1;
          const xm = (a.x >>> (g * bits)) & mask;
          if (!xm) s += ((a.v >>> (g * bits)) & mask).toString(1 << bits);
          else s += xm === mask ? 'x' : 'X';
        }
        return minimal ? s.replace(/^0+(?=.)/, '') : s;
      };

      let s: string;
      switch (c) {
        case 'h':
        case 'x':
          s = grouped(4);
          break;
        case 'b':
          s = grouped(1);
          break;
        case 'o':
          s = grouped(3);
          break;
        case 'c':
          s = String.fromCharCode(a.v & 0xff);
          break;
        case 's': {
          // one character per byte, high to low; a zero byte prints as a
          // space, and %0s drops the leading ones (Icarus-matched)
          s = '';
          for (let b = Math.ceil(a.w / 8) - 1; b >= 0; b--) {
            const byte = Number(((a.big ?? BigInt(a.v)) >> BigInt(b * 8)) & 0xffn);
            if (byte) s += String.fromCharCode(byte);
            else if (s || !minimal) s += ' ';
          }
          break;
        }
        case 't':
        case 'd':
        default: {
          if (a.big != null) {
            // full-width value past 32 bits
            const neg = a.s && c === 'd' && (a.big >> BigInt(a.w - 1)) & 1n;
            if (a.bigX) s = a.bigX === (1n << BigInt(a.w)) - 1n ? 'x' : 'X';
            else s = String(neg ? a.big - (1n << BigInt(a.w)) : a.big);
            if (c === 'd' && !minimal && !width) {
              const max = a.s ? -(1n << BigInt(a.w - 1)) : (1n << BigInt(a.w)) - 1n;
              const padTo = a.w === 1 ? 1 : String(max).length;
              if (s.length < padTo) s = ' '.repeat(padTo - s.length) + s;
            }
            break;
          }
          if (!a.x) {
            // %d of a signed operand prints signed decimal (IEEE 1364,
            // matching Icarus); %t and unsigned operands stay unsigned.
            if (a.s && c === 'd') {
              const sh = 32 - Math.min(a.w, 32);
              s = String(((a.v << sh) >> sh) | 0);
            } else s = String(a.v);
          } else {
            const full = a.w >= 32 ? 0xffffffff : ((1 << a.w) - 1) >>> 0;
            s = (a.x & full) >>> 0 === full ? 'x' : 'X';
          }
          // bare %d space-pads to the operand's maximal decimal width
          // (Icarus-matched); %t stays minimal
          if (c === 'd' && !minimal && !width) {
            const max = a.s ? -(2 ** (Math.min(a.w, 32) - 1)) : 2 ** a.w - 1;
            // one bit is one column, signed or not, though -1 needs two
            const padTo = a.w === 1 ? 1 : String(max).length;
            if (s.length < padTo) s = ' '.repeat(padTo - s.length) + s;
          }
        }
      }
      const n = Number(width);
      if (width && !minimal && n > s.length) {
        // a width with a leading zero pads with zeros, after the sign of
        // a negative decimal: %05d of -7 is -0007 (F112, Icarus-matched)
        if (width.length > 1 && width[0] === '0') {
          if (s[0] === '-') s = '-' + '0'.repeat(n - s.length) + s.slice(1);
          else s = '0'.repeat(n - s.length) + s;
        } else s = ' '.repeat(n - s.length) + s;
      }
      return s;
    })
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t');
  // arguments the format string does not use print after it, each as a
  // bare %d: $display("v=", a) is "v= 7" (F112, Icarus-matched)
  let extra = '';
  for (; i < args.length; i++) extra += formatDisplay('%d', [args[i]]);
  return out + extra;
}

/** Value type used by Str arguments in syscalls. */
export type SysArg = RtExpr | Str;
