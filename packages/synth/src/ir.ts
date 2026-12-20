// The stage-1 netlist IR (ROADMAP stage 1, D14): a word-level netlist of
// single-operation cells, produced from the kernel's elaborated Design and
// re-emittable as Verilog. Semantics follow the kernel's context-determined
// width calculus (IEEE 1364-2005 §5.4/5.5): each context group's cells live
// on nets declared at the group's width and signedness, so one assign per
// cell makes both our kernel and Icarus evaluate the netlist identically.

/** A single-bit-exact value carrier. Generated nets are named n<id> on emit. */
export interface Net {
  id: number;
  /** declared width of the emitted wire carrying this net */
  width: number;
  signed: boolean;
}

export type Edge = 'posedge' | 'negedge';

export type Cell =
  | {
      kind: 'const';
      out: number;
      value: number;
      width: number;
      signed: boolean;
      bigValue?: bigint;
    }
  | { kind: 'un'; op: string; a: number; out: number }
  | { kind: 'bin'; op: string; a: number; b: number; out: number }
  | { kind: 'mux'; sel: number; t: number; f: number; out: number }
  /** read of a named signal (port or register output) */
  | { kind: 'sig'; name: string; out: number }
  /** constant part-select name[msb:lsb] of a named signal */
  | { kind: 'slice'; name: string; msb: number; lsb: number; out: number }
  /** dynamic bit-select name[idx] of a named signal */
  | { kind: 'bitsel'; name: string; idx: number; out: number }
  /** concatenation; each part is truncated to its stated width on emit */
  | { kind: 'concat'; parts: { net: number; width: number }[]; out: number }
  | { kind: 'repl'; count: number; part: number; partWidth: number; out: number }
  /** asynchronous memory read port */
  | { kind: 'memrd'; mem: string; addr: number; out: number }
  /** width extension by plain copy: an assign onto a wire declared at the
   * out net's width and signedness. Sign-extends when the source is signed
   * (signed contexts), zero-extends when it is unsigned; a signed source
   * entering an unsigned context goes through a concat cell instead. */
  | { kind: 'cast'; a: number; out: number };

export interface Dff {
  /** named register this flop drives */
  q: string;
  d: number;
  clk: string;
  edge: Edge;
  /** asynchronous reset, from the canonical two-edge shape: on `edge` of
   * `sig` the register loads the constant `value` / `bigValue` (masked to its width) */
  arst?: { sig: string; edge: Edge; value: number; bigValue?: bigint };
}

export interface MemWrite {
  mem: string;
  addr: number;
  data: number;
  /** null = unconditional */
  en: number | null;
  clk: string;
  edge: Edge;
  /** when the write sits in an async-reset process it fires only in the
   * non-reset branch of that process's always block */
  arst?: { sig: string; edge: Edge };
}

export interface PortDecl {
  name: string;
  dir: 'input' | 'output';
  width: number;
  signed: boolean;
}

export interface RegDecl {
  name: string;
  width: number;
  signed: boolean;
}

export interface ExternDecl {
  name: string;
  width: number;
  signed: boolean;
  reg: boolean;
}

export interface MemDecl {
  name: string;
  width: number;
  size: number;
  base: number;
  signed: boolean;
  /** ROM contents from a constant-only initial block, in source order */
  init: { idx: number; value: number }[];
}

export interface Netlist {
  name: string;
  ports: PortDecl[];
  /** named signals driven combinationally (assign / single-assign @(*)) */
  wires: { name: string; width: number; signed: boolean; drive: number }[];
  regs: RegDecl[];
  /** signals read by cells but never driven or flopped: declared so the
   * emitted module is legal, with the original wire/reg kind (F5) */
  externs: ExternDecl[];
  memories: MemDecl[];
  nets: Net[];
  cells: Cell[];
  dffs: Dff[];
  /** in source order: relative order among writes to one memory is meaningful */
  memWrites: MemWrite[];
}

/** A construct outside the synthesizable subset. Always loud, never silent. */
export class SynthError extends Error {
  constructor(message: string) {
    super(`synth: ${message}`);
    this.name = 'SynthError';
  }
}
