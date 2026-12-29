// ROADMAP stage 4: technology mapping. The word-level netlist is lowered
// to a bit-level network of 4-input LUTs and per-bit flops -- the cell set
// nextpnr-ecp5 places and routes. Lowering re-implements the kernel's
// context-determined width calculus (IEEE 1364-2005 5.4/5.5) at the bit
// level: context size is max of operand and assignment-target widths, an
// expression is signed iff all its operands are, and operands extend by
// the expression's signedness. The check is the stage discipline: the
// mapped network, emitted as structural Verilog over simulation
// primitives, must reproduce the original design's output bit-for-bit in
// our kernel and in Icarus.
//
// Multiplies worth a hard block map to MULT18X18D (D20); small ones and
// sparse constants stay shift-and-add.
//
// Memories map to DP16KD block RAM (D21) when every read lands directly in
// a register, which is the only read the block has. An asynchronous read
// is refused by name: mapping it would silently add a cycle.
//
// Out of the subset, loudly: asynchronous memory reads, division and
// modulo. A design using them raises SynthError.
import {
  SynthError,
  type Cell,
  type Dff,
  type MemDecl,
  type Netlist,
  type PortDecl,
} from './ir.js';
import type { CarryBit, MappedCarry } from './carry.js';
import { mergeLuts } from './lut-merge.js';
import { cellIns } from './passes.js';

/** Bit node ids: 0 and 1 are the constants; ids >= 2 are ports bits, flop
 * outputs, or LUT outputs. */
export type BitId = number;

export interface Lut {
  /** truth table over the used inputs, LSB = all-zero row */
  init: number;
  /** 1..4 input bit ids; input i selects truth-table address bit i */
  ins: BitId[];
  out: BitId;
}

export interface MappedFf {
  q: BitId;
  d: BitId;
  clk: BitId;
  /** clock edge; negedge becomes an inverted-clock flop */
  edge: 'posedge' | 'negedge';
  /** async load of `value` while `lsr` is active (active-high after the
   * `inv` normalization below) */
  arst?: { lsr: BitId; inv: boolean; value: 0 | 1 };
}

/** one 18x18 multiplier block, every register bypassed */
export interface MappedMul {
  /** 18 bits each, LSB first, already extended by the operand's own sign */
  a: BitId[];
  b: BitId[];
  signedA: boolean;
  signedB: boolean;
  /** 36 product bits; two's complement when either input is signed */
  p: BitId[];
}

/** one DP16KD with port A writing and port B reading, output register
 * bypassed: 1024 words of 18 bits or 2048 of 9 */
export interface MappedBram {
  unit: 18 | 9;
  clk: BitId;
  edge: 'posedge' | 'negedge';
  we: BitId;
  wa: BitId[];
  di: BitId[];
  re: BitId;
  ra: BitId[];
  do: BitId[];
  /** contents at configuration, one entry per word; unwritten words are 0 */
  init: number[];
}

/** The D input of a register that reads memory: nested muxes over leaves.
 * A leaf is the register itself (hold) or a memory read. */
type ReadTree =
  | { kind: 'mux'; sel: BitId; t: ReadTree; f: ReadTree }
  | { kind: 'leaf'; bits: BitId[]; read?: { mem: string; addr: number; raw: BitId[] } };

/** input width of a MULT18X18D */
const MUL_W = 18;
/** partial-product bits below which LUTs are the better home for a product */
const MUL_MIN_BITS = 64;
/** adder bits below which LUTs are the better home, as in Yosys */
const CARRY_MIN_BITS = 5;

export interface TechmapOptions {
  /** map multiplies to MULT18X18D blocks (default true); false keeps every
   * product in LUTs, for a part or a budget without blocks to spare */
  dsp?: boolean;
  /** map adders and comparators to CCU2C carry chains (default true) */
  carry?: boolean;
  /** keep a LUT output for every bit of every named signal (default true),
   * so the gate-timing view can show it; false merges across names, which
   * is smaller, and drops the signals that lose a bit */
  keepNames?: boolean;
}

export interface MappedNetlist {
  name: string;
  ports: PortDecl[];
  /** per port, LSB-first bit ids (input ports: leaf ids; outputs: drivers) */
  portBits: Map<string, BitId[]>;
  /** per named RTL signal (ports, regs, wires), LSB-first bit ids */
  sigBits?: Map<string, BitId[]>;
  luts: Lut[];
  carries: MappedCarry[];
  ffs: MappedFf[];
  muls: MappedMul[];
  brams: MappedBram[];
  /** total bit ids allocated (ids 0 and 1 are constants) */
  nBits: number;
}

const ZERO: BitId = 0;
const ONE: BitId = 1;

/** a multiplicand trimmed to the bits that carry information */
interface Operand {
  bits: BitId[];
  signed: boolean;
}

class Mapper {
  nBits = 2;
  luts: Lut[] = [];
  carries: MappedCarry[] = [];
  ffs: MappedFf[] = [];
  muls: MappedMul[] = [];
  brams: MappedBram[] = [];
  /** nets and wires whose value is an unregistered memory read -> memory */
  private memNet = new Map<number, string>();
  private memSig = new Map<string, string>();
  private driver = new Map<number, Cell>();
  private pending = new Map<string, { we: BitId; addr: BitId[]; data: BitId[] }>();
  /** structural CSE: one LUT per (init, inputs) */
  private cache = new Map<string, BitId>();
  private netBits = new Map<number, BitId[]>();
  private sigBits = new Map<string, BitId[]>();

  private mulCache = new Map<string, BitId[]>();

  constructor(
    private nl: Netlist,
    private opts: TechmapOptions = {},
    /** register -> its bits proven constant, null where not */
    private stuck: Map<string, (BitId | null)[]> = new Map(),
  ) {}

  fresh(): BitId {
    return this.nBits++;
  }

  lut(init: number, ins: BitId[]): BitId {
    if (ins.length === 0 || ins.length > 4) throw new SynthError(`lut arity ${ins.length}`);
    // constant-input folding: drop known inputs from the table
    for (let i = 0; i < ins.length; i++) {
      if (ins[i] === ZERO || ins[i] === ONE) {
        const bit = ins[i] === ONE ? 1 : 0;
        let folded = 0;
        const rest = ins.length - 1;
        for (let row = 0; row < 1 << rest; row++) {
          const full = ((row >> i) << (i + 1)) | (bit << i) | (row & ((1 << i) - 1));
          folded |= ((init >> full) & 1) << row;
        }
        if (rest === 0) return folded & 1 ? ONE : ZERO;
        const rem = ins.slice(0, i).concat(ins.slice(i + 1));
        return this.lut(folded, rem);
      }
    }
    const all = (1 << (1 << ins.length)) - 1;
    if ((init & all) === 0) return ZERO;
    if ((init & all) === all) return ONE;
    // single-input identity
    if (ins.length === 1 && (init & 3) === 2) return ins[0];
    const key = `${init}:${ins.join(',')}`;
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;
    const out = this.fresh();
    this.luts.push({ init, ins: [...ins], out });
    this.cache.set(key, out);
    return out;
  }

  not(a: BitId): BitId {
    return this.lut(0b01, [a]);
  }
  and2(a: BitId, b: BitId): BitId {
    return this.lut(0b1000, [a, b]);
  }
  or2(a: BitId, b: BitId): BitId {
    return this.lut(0b1110, [a, b]);
  }
  xor2(a: BitId, b: BitId): BitId {
    return this.lut(0b0110, [a, b]);
  }
  xnor2(a: BitId, b: BitId): BitId {
    return this.lut(0b1001, [a, b]);
  }
  /** sel ? t : f  (address bits: [sel, t, f]) */
  mux2(sel: BitId, t: BitId, f: BitId): BitId {
    // rows {f,t,sel}: sel=0 -> f, sel=1 -> t
    let init = 0;
    for (let row = 0; row < 8; row++) {
      const s = row & 1,
        tt = (row >> 1) & 1,
        ff = (row >> 2) & 1;
      if (s ? tt : ff) init |= 1 << row;
    }
    return this.lut(init, [sel, t, f]);
  }
  xor3(a: BitId, b: BitId, c: BitId): BitId {
    let init = 0;
    for (let row = 0; row < 8; row++)
      if (((row & 1) ^ ((row >> 1) & 1) ^ ((row >> 2) & 1)) === 1) init |= 1 << row;
    return this.lut(init, [a, b, c]);
  }
  maj3(a: BitId, b: BitId, c: BitId): BitId {
    let init = 0;
    for (let row = 0; row < 8; row++)
      if ((row & 1) + ((row >> 1) & 1) + ((row >> 2) & 1) >= 2) init |= 1 << row;
    return this.lut(init, [a, b, c]);
  }

  /** one adder per distinct sum, as `cache` keeps one LUT */
  private sums = new Map<string, BitId[]>();

  /** a + b + cin, modulo 2^width. A long enough run of bits goes on a carry
   * chain; the rest is one sum and one majority LUT per bit. */
  addVec(a: BitId[], b: BitId[], cin: BitId, chains = this.opts.carry !== false): BitId[] {
    const key = `${a}+${b}+${cin}:${chains}`;
    const hit = this.sums.get(key);
    if (hit) return hit;
    const known = (x: BitId): boolean => x === ZERO || x === ONE;
    const same = (i: number, j: number): boolean => a[i] === a[j] && b[i] === b[j];
    const sum: BitId[] = [];
    let c = cin;
    for (let i = 0; i < a.length;) {
      // a run ends after a bit whose carry out is known whatever comes in
      let end = i;
      while (end < a.length && !(known(a[end]) && a[end] === b[end])) end++;
      end = Math.min(end + 1, a.length);
      // two known bits that agree settle this carry too: nothing to ripple
      if (known(c) && (a[i] === c || b[i] === c)) {
        sum.push(a[i] === c ? b[i] : a[i]);
        i++;
        continue;
      }
      // sign extension: a third equal pair repeats the sum and the carry
      const at: number[] = [];
      for (let k = i; k < end; k++) if (k < i + 2 || !same(k, k - 1) || !same(k, k - 2)) at.push(k);
      const chain =
        chains && at.length >= CARRY_MIN_BITS ? { cin: c, bits: [] as CarryBit[] } : null;
      if (chain) this.carries.push(chain);
      for (let k = i, n = 0; k < end; k++) {
        if (at[n] !== k) {
          sum.push(sum[k - 1]);
          continue;
        }
        n++;
        if (chain) {
          const [x, y] = known(a[k]) ? [b[k], a[k]] : [a[k], b[k]];
          const g = known(y) ? { init: y, ins: [] } : { init: 0b10, ins: [y] };
          const bit = { a: x, g, s: this.fresh(), co: this.fresh() };
          chain.bits.push(bit);
          sum.push(bit.s);
        } else {
          sum.push(this.xor3(a[k], b[k], c));
          c = this.maj3(a[k], b[k], c);
        }
      }
      if (chain) c = a[end - 1]; // the run ended on a known carry, or the sum did
      i = end;
    }
    this.sums.set(key, sum);
    return sum;
  }

  notVec(a: BitId[]): BitId[] {
    return a.map((x) => this.not(x));
  }

  /** zero- or sign-extend (and truncate) to `width` */
  extend(a: BitId[], width: number, signed: boolean): BitId[] {
    if (a.length >= width) return a.slice(0, width);
    const fill = signed ? a[a.length - 1] : ZERO;
    return a.concat(Array(width - a.length).fill(fill));
  }

  orTree(bits: BitId[]): BitId {
    if (bits.length === 0) return ZERO;
    let layer = bits;
    while (layer.length > 1) {
      const next: BitId[] = [];
      for (let i = 0; i < layer.length; i += 4) {
        const chunk = layer.slice(i, i + 4);
        if (chunk.length === 1) next.push(chunk[0]);
        else next.push(this.lut((1 << (1 << chunk.length)) - 2, chunk)); // OR
      }
      layer = next;
    }
    return layer[0];
  }

  andTree(bits: BitId[]): BitId {
    return this.not(this.orTree(bits.map((x) => this.not(x))));
  }

  xorTree(bits: BitId[]): BitId {
    let layer = bits;
    while (layer.length > 1) {
      const next: BitId[] = [];
      for (let i = 0; i < layer.length; i += 2)
        next.push(i + 1 < layer.length ? this.xor2(layer[i], layer[i + 1]) : layer[i]);
      layer = next;
    }
    return layer[0] ?? ZERO;
  }

  nonzero(a: BitId[]): BitId {
    return this.orTree(a);
  }

  constVec(value: number, width: number, bigValue?: bigint): BitId[] {
    if (bigValue !== undefined) {
      const bits: BitId[] = [];
      for (let i = 0; i < width; i++) {
        bits.push(((bigValue >> BigInt(i)) & 1n) === 1n ? ONE : ZERO);
      }
      return bits;
    }
    const bits: BitId[] = [];
    for (let i = 0; i < width; i++) bits.push(i < 32 && ((value >>> i) & 1) === 1 ? ONE : ZERO);
    // widths beyond 32: replicate the sign for negative JS values
    if (width > 32 && value < 0) for (let i = 32; i < width; i++) bits[i] = ONE;
    return bits;
  }

  /** a * b mod 2^W, operands already at width W */
  mulVec(a: BitId[], b: BitId[]): BitId[] {
    const x = this.trim(a);
    const y = this.trim(b);
    if (this.opts.dsp !== false && this.mulBits(x.bits, y.bits) >= MUL_MIN_BITS)
      return this.mulBlocks(x, y, a.length);
    return this.mulLuts(x, y, a.length);
  }

  /** The narrowest vector that extends back to `v`. A vector at the full
   * context width reads as unsigned, which is right mod 2^W either way. */
  private trim(v: BitId[]): Operand {
    const top = v[v.length - 1];
    let n = v.length;
    if (top === ZERO) {
      while (n > 1 && v[n - 1] === ZERO) n--;
      return { bits: v.slice(0, n), signed: false };
    }
    while (n > 1 && v[n - 2] === top) n--;
    return { bits: v.slice(0, n), signed: n < v.length };
  }

  /** partial-product bits a shift-and-add array would need */
  private mulBits(a: BitId[], b: BitId[]): number {
    return Math.min(this.rows(a) * b.length, this.rows(b) * a.length);
  }

  private rows(v: BitId[]): number {
    const constant = v.every((x) => x === ZERO || x === ONE);
    return constant ? v.filter((x) => x === ONE).length : v.length;
  }

  /** Split each operand into 18-bit limbs: the lower ones unsigned, the top
   * one carrying the operand's sign. One block per limb pair that reaches
   * below 2^W, and the shifted partial products summed in LUTs. */
  private mulBlocks(
    x: { bits: BitId[]; signed: boolean },
    y: { bits: BitId[]; signed: boolean },
    W: number,
  ): BitId[] {
    const limbs = (v: { bits: BitId[]; signed: boolean }) => {
      const out: { bits: BitId[]; signed: boolean; at: number }[] = [];
      for (let at = 0; at < v.bits.length; at += MUL_W) {
        const signed = v.signed && at + MUL_W >= v.bits.length;
        out.push({ bits: this.extend(v.bits.slice(at, at + MUL_W), MUL_W, signed), signed, at });
      }
      return out;
    };
    let acc: BitId[] = Array(W).fill(ZERO);
    for (const l of limbs(x))
      for (const r of limbs(y)) {
        const at = l.at + r.at;
        if (at >= W) continue;
        const p = this.extend(this.mulBlock(l, r), W - at, l.signed || r.signed);
        acc = this.addVec(acc, Array<BitId>(at).fill(ZERO).concat(p), ZERO);
      }
    return acc;
  }

  private mulBlock(
    l: { bits: BitId[]; signed: boolean },
    r: { bits: BitId[]; signed: boolean },
  ): BitId[] {
    const key = [l.signed, r.signed, ...l.bits, ...r.bits].join(',');
    let p = this.mulCache.get(key);
    if (!p) {
      p = Array.from({ length: 2 * MUL_W }, () => this.fresh());
      this.muls.push({ a: l.bits, b: r.bits, signedA: l.signed, signedB: r.signed, p });
      this.mulCache.set(key, p);
    }
    return p;
  }

  /**
   * Shift-and-add over the trimmed operands, the rows mulBits counts: one
   * per bit of the operand that gives fewer partial-product bits, the zero
   * bits of a constant left out. The top bit of a signed operand weighs
   * -2^i, so its row is subtracted. After row i the sum needs one bit more
   * than that row, which keeps the adders short and the carries with them.
   */
  private mulLuts(x: Operand, y: Operand, W: number): BitId[] {
    const [rx, ry] = [this.rows(x.bits), this.rows(y.bits)];
    // on a tie, the fewer rows: fewer adders
    const less = rx * y.bits.length - ry * x.bits.length || rx - ry;
    const [m, by] = less < 0 ? [y, x] : [x, y];
    let acc: BitId[] = [ZERO];
    let signed = m.signed;
    by.bits.forEach((bit, i) => {
      if (bit === ZERO) return;
      const n = Math.min(W, m.bits.length + i + 1);
      const part = m.bits.slice(0, W - i).map((b) => (bit === ONE ? b : this.and2(b, bit)));
      const row = this.extend(Array<BitId>(i).fill(ZERO).concat(part), n, m.signed);
      const sum = this.extend(acc, n, signed);
      const minus = by.signed && i === by.bits.length - 1;
      acc = minus ? this.addVec(sum, this.notVec(row), ONE) : this.addVec(sum, row, ZERO);
      signed ||= minus;
    });
    return this.extend(acc, W, signed);
  }

  /** unsigned a < b on equal widths: borrow out of a - b */
  ltu(a: BitId[], b: BitId[]): BitId {
    // against a constant only the carry is wanted, and a LUT takes about three
    // bits of it where a chain takes one
    const constant = [a, b].some((v) => v.every((x) => x === ZERO || x === ONE));
    const chains = this.opts.carry !== false && !constant;
    // one bit past the top the sum is the carry
    const sum = this.addVec(a.concat(ZERO), this.notVec(b).concat(ZERO), ONE, chains);
    return this.not(sum[a.length]);
  }

  lt(a: BitId[], b: BitId[], signed: boolean): BitId {
    if (!signed) return this.ltu(a, b);
    const n = a.length - 1;
    const af = a.slice(0, n).concat([this.not(a[n])]);
    const bf = b.slice(0, n).concat([this.not(b[n])]);
    return this.ltu(af, bf);
  }

  eq(a: BitId[], b: BitId[]): BitId {
    return this.andTree(a.map((x, i) => this.xnor2(x, b[i])));
  }

  /** logical shift network over the full shift-amount vector; `fill` pads */
  shift(a: BitId[], amt: BitId[], left: boolean, fill: BitId): BitId[] {
    const W = a.length;
    let cur = a;
    for (let i = 0; i < amt.length; i++) {
      const by = 2 ** i;
      if (by >= W) {
        // a set bit at or beyond the width clears everything to fill
        const any = this.orTree(amt.slice(i));
        return cur.map((x) => this.mux2(any, fill, x));
      }
      const shifted: BitId[] = [];
      for (let j = 0; j < W; j++) {
        const src = left ? j - by : j + by;
        shifted.push(src >= 0 && src < W ? cur[src] : fill);
      }
      cur = cur.map((x, j) => this.mux2(amt[i], shifted[j], x));
    }
    return cur;
  }

  // ---- word-level lowering ----------------------------------------------

  private netW(id: number): { width: number; signed: boolean } {
    const n = this.nl.nets[id];
    return { width: n.width, signed: n.signed };
  }

  /** operand bits extended to a context (width, signed) */
  private ctxOperand(id: number, width: number, signed: boolean): BitId[] {
    const own = this.netW(id);
    const bits = this.netBits.get(id);
    if (!bits) throw new SynthError(`net n${id} used before it is driven`);
    // extension by the expression's signedness; a signed operand in an
    // unsigned expression is used at its own size then zero-extended
    return this.extend(bits, width, signed && own.signed);
  }

  private asyncRead(mem: string): SynthError {
    return new SynthError(
      `techmap: memory '${mem}' is read asynchronously (a read feeds logic or a port, not a ` +
        `register); DP16KD reads are synchronous, and mapping this would add a cycle. ` +
        `Register the read: q <= ${mem}[addr]`,
    );
  }

  /** a net's bits, refusing one that carries an unregistered memory read */
  private value(id: number): BitId[] {
    const mem = this.memNet.get(id);
    if (mem !== undefined) throw this.asyncRead(mem);
    const bits = this.netBits.get(id);
    if (!bits) throw new SynthError(`net n${id} used before it is driven`);
    return bits;
  }

  private signal(name: string): BitId[] {
    const mem = this.memSig.get(name);
    if (mem !== undefined) throw this.asyncRead(mem);
    const bits = this.sigBits.get(name);
    if (!bits) throw new SynthError(`signal '${name}' has no mapped bits`);
    return bits;
  }

  map(): MappedNetlist {
    const nl = this.nl;
    if (nl.externs.length > 0)
      throw new SynthError(`techmap: undriven signals ${nl.externs.map((x) => x.name).join(', ')}`);

    const portBits = new Map<string, BitId[]>();
    for (const p of nl.ports) {
      if (p.dir === 'input') {
        const bits = Array.from({ length: p.width }, () => this.fresh());
        portBits.set(p.name, bits);
        this.sigBits.set(p.name, bits);
      }
    }
    // flop outputs exist before any cell runs
    const ffQ = new Map<string, BitId[]>();
    for (const d of nl.dffs) {
      const reg = nl.regs.find((r) => r.name === d.q);
      if (!reg) throw new SynthError(`dff drives unknown reg '${d.q}'`);
      const stuck = this.stuck.get(d.q);
      const bits = Array.from({ length: reg.width }, (_, i) => stuck?.[i] ?? this.fresh());
      ffQ.set(d.q, bits);
      this.sigBits.set(d.q, bits);
    }

    // several signals may share one driving net (F30)
    const wiresByDrive = new Map<number, { name: string; width: number; signed: boolean }[]>();
    for (const w of nl.wires) {
      const l = wiresByDrive.get(w.drive);
      if (l) l.push(w);
      else wiresByDrive.set(w.drive, [w]);
    }

    for (const c of nl.cells) {
      this.driver.set(c.out, c);
      const mem = this.readsMemory(c);
      if (mem !== undefined) {
        // resolved at the registers: dff() maps it or refuses
        this.memNet.set(c.out, mem);
        for (const w of wiresByDrive.get(c.out) ?? []) this.memSig.set(w.name, mem);
        continue;
      }
      const bits = this.cell(c);
      this.netBits.set(c.out, bits);
      for (const w of wiresByDrive.get(c.out) ?? []) {
        const src = this.netW(c.out);
        this.sigBits.set(w.name, this.extend(bits, w.width, src.signed));
      }
    }

    for (const w of nl.memWrites) this.memWrite(w.mem);
    for (const d of nl.dffs)
      if (this.memNet.has(d.d)) this.memDff(d, ffQ.get(d.q)!);
      else this.dff(d, ffQ.get(d.q)!);

    for (const p of nl.ports)
      if (p.dir === 'output') portBits.set(p.name, this.signal(p.name).slice(0, p.width));

    const sigBits = new Map(this.sigBits);
    for (const [pName, pBits] of portBits) {
      if (!sigBits.has(pName)) sigBits.set(pName, pBits);
    }

    return {
      name: nl.name,
      ports: nl.ports,
      portBits,
      sigBits,
      luts: this.luts,
      carries: this.carries,
      ffs: this.ffs,
      muls: this.muls,
      brams: this.brams,
      nBits: this.nBits,
    };
  }

  // ---- memories ----------------------------------------------------------

  private readsMemory(c: Cell): string | undefined {
    if (c.kind === 'memrd') return c.mem;
    if (c.kind === 'sig' || c.kind === 'slice' || c.kind === 'bitsel') {
      const mem = this.memSig.get(c.name);
      if (mem !== undefined) return mem;
    }
    for (const n of cellIns(c)) {
      const mem = this.memNet.get(n);
      if (mem !== undefined) return mem;
    }
    return undefined;
  }

  private memory(name: string): { m: MemDecl; unit: 18 | 9; aw: number } {
    const m = this.nl.memories.find((x) => x.name === name);
    if (!m) throw new SynthError(`unknown memory '${name}'`);
    if (m.size > 2048)
      throw new SynthError(
        `techmap: memory '${name}' has ${m.size} words; one DP16KD holds at most 2048 here, ` +
          `and cascading blocks in depth is not supported`,
      );
    return m.size > 1024 ? { m, unit: 9, aw: 11 } : { m, unit: 18, aw: 10 };
  }

  /** word address of a memory access, and whether it misses the array */
  private wordAddr(m: MemDecl, aw: number, net: number): { addr: BitId[]; miss: BitId } {
    const bits = this.value(net);
    const W = Math.max(bits.length, 32 - Math.clz32(m.base + m.size), aw) + 2;
    const at = this.addVec(
      this.extend(bits, W, this.netW(net).signed),
      this.notVec(this.constVec(m.base, W)),
      ONE,
    );
    return { addr: at.slice(0, aw), miss: this.not(this.ltu(at, this.constVec(m.size, W))) };
  }

  private flop(d: BitId, clk: BitId, edge: 'posedge' | 'negedge'): BitId {
    const q = this.fresh();
    this.ffs.push({ q, d, clk, edge });
    return q;
  }

  private clockBit(name: string): BitId {
    const c = this.signal(name);
    if (c.length !== 1) throw new SynthError(`clock '${name}' is not 1 bit`);
    return c[0];
  }

  /** The write port, held one cycle. A block's output is undefined when
   * its two ports meet on one address, while the RTL read returns the old
   * word. Writing a cycle late and forwarding the waiting write to a read
   * that wants it gives exactly the RTL's contents. */
  private memWrite(name: string): void {
    if (this.pending.has(name)) return;
    const writes = this.nl.memWrites.filter((w) => w.mem === name);
    if (writes.length > 1)
      throw new SynthError(
        `techmap: memory '${name}' has ${writes.length} write statements, so ` +
          `${writes.length} write ports; a DP16KD with a read port has one. Choose the ` +
          `address and data in logic and write once`,
      );
    const w = writes[0];
    const { m, aw } = this.memory(name);
    const clk = this.clockBit(w.clk);
    const { addr, miss } = this.wordAddr(m, aw, w.addr);
    let we = this.and2(w.en === null ? ONE : this.nonzero(this.value(w.en)), this.not(miss));
    if (w.arst) {
      const r = this.nonzero(this.signal(w.arst.sig));
      we = this.and2(we, w.arst.edge === 'negedge' ? r : this.not(r));
    }
    const data = this.extend(this.value(w.data), m.width, this.netW(w.data).signed);
    const hold = (v: BitId[]): BitId[] => v.map((x) => this.flop(x, clk, w.edge));
    this.pending.set(name, { we: hold([we])[0], addr: hold(addr), data: hold(data) });
  }

  private mapLeaves(t: ReadTree, f: (bits: BitId[]) => BitId[]): ReadTree {
    return t.kind === 'leaf'
      ? { ...t, bits: f(t.bits) }
      : { ...t, t: this.mapLeaves(t.t, f), f: this.mapLeaves(t.f, f) };
  }

  /** the value of a net that depends on a memory read, as a ReadTree */
  private readTree(net: number, q: string): ReadTree {
    const mem = this.memNet.get(net);
    if (mem === undefined) return { kind: 'leaf', bits: this.value(net) };
    const c = this.driver.get(net)!;
    const out = this.netW(net);
    const ext = (n: number, width: number, signed: boolean): ReadTree =>
      this.mapLeaves(this.readTree(n, q), (b) =>
        this.extend(b, width, signed && this.netW(n).signed),
      );
    switch (c.kind) {
      case 'memrd': {
        // stand-ins for the block's outputs, to see where each one lands
        const raw = Array.from({ length: this.memory(mem).m.width }, () => this.fresh());
        const bits = this.extend(raw, out.width, out.signed);
        return { kind: 'leaf', bits, read: { mem, addr: c.addr, raw } };
      }
      case 'cast':
        return ext(c.a, out.width, true);
      case 'sig':
      case 'slice': {
        const w = this.nl.wires.find((x) => x.name === c.name)!;
        const whole = ext(w.drive, w.width, true);
        return this.mapLeaves(whole, (b) =>
          c.kind === 'sig'
            ? this.extend(b, out.width, w.signed)
            : this.extend(b.slice(c.lsb, c.msb + 1), out.width, false),
        );
      }
      case 'mux': {
        const t = this.netW(c.t);
        const f = this.netW(c.f);
        const W = Math.max(t.width, f.width, out.width);
        const S = t.signed && f.signed;
        const cut = (x: ReadTree): ReadTree => this.mapLeaves(x, (b) => b.slice(0, out.width));
        const sel = this.nonzero(this.value(c.sel));
        return { kind: 'mux', sel, t: cut(ext(c.t, W, S)), f: cut(ext(c.f, W, S)) };
      }
      default:
        throw this.asyncRead(mem);
    }
  }

  /** a register whose next value comes from a memory: the block's output */
  private memDff(d: Dff, q: BitId[]): void {
    const name = this.memNet.get(d.d)!;
    const refuse = (why: string): SynthError =>
      new SynthError(`techmap: register '${d.q}' reads memory '${name}' ${why}`);
    if (d.arst)
      throw refuse('and has an asynchronous reset, which the block output does not implement');
    const { m, unit, aw } = this.memory(name);
    const src = this.netW(d.d);
    const tree = this.mapLeaves(this.readTree(d.d, d.q), (b) =>
      this.extend(b, q.length, src.signed),
    );

    // q[i] takes read bit at[i], or 0 where it is null
    let at: (number | null)[] | undefined;
    const walk = (t: ReadTree): { en: BitId; miss: BitId; addr?: BitId[] } => {
      if (t.kind === 'mux') {
        const x = walk(t.t);
        const y = walk(t.f);
        return {
          en: this.mux2(t.sel, x.en, y.en),
          miss: !x.addr ? y.miss : !y.addr ? x.miss : this.mux2(t.sel, x.miss, y.miss),
          addr:
            x.addr && y.addr
              ? x.addr.map((b, i) => this.mux2(t.sel, b, y.addr![i]))
              : (x.addr ?? y.addr),
        };
      }
      if (!t.read) {
        if (t.bits.some((b, i) => b !== q[i]))
          throw refuse(
            'on some clocks and loads another value on others (a reset counts); the block ' +
              'output can only load or hold',
          );
        return { en: ZERO, miss: ZERO };
      }
      const { mem, addr, raw } = t.read;
      if (mem !== name) throw refuse(`and also memory '${mem}'; one register, one memory`);
      const here = t.bits.map((b) => (b === ZERO ? null : raw.indexOf(b)));
      if (at && at.some((x, i) => x !== here[i]))
        throw refuse('with different bit alignments on different clocks');
      at = here;
      return { en: ONE, ...this.wordAddr(m, aw, addr) };
    };
    const { en, miss, addr } = walk(tree);

    const clk = this.clockBit(d.clk);
    const write = this.nl.memWrites.find((w) => w.mem === name);
    if (write && (this.clockBit(write.clk) !== clk || write.edge !== d.edge))
      throw refuse(`on ${d.edge} ${d.clk} but it is written on ${write.edge} ${write.clk}`);
    const latch = (x: BitId): BitId => {
      if (x === ZERO) return ZERO;
      const held = this.fresh();
      this.ffs.push({ q: held, d: this.mux2(en, x, held), clk, edge: d.edge });
      return held;
    };
    // an access outside the array reads 0, as it does in the kernel
    const missed = latch(miss);
    const wait = this.pending.get(name);
    const hit = wait ? latch(this.and2(wait.we, this.eq(wait.addr, addr!))) : ZERO;

    const word: BitId[] = Array.from({ length: m.width }, () => this.fresh());
    const direct = missed === ZERO && hit === ZERO;
    const taken = new Set<number>();
    q.forEach((out, i) => {
      const k = at![i];
      if (direct && k !== null && !taken.has(k)) {
        word[k] = out; // the block drives the register's net itself
        taken.add(k);
        return;
      }
      // {miss, hit, forwarded, read} -> value
      const ins = k === null ? [] : [word[k], hit === ZERO ? ZERO : latch(wait!.data[k]), hit];
      let init = 0;
      for (let row = 0; row < 16; row++) {
        const pick = row & 4 ? (row >> 1) & 1 : row & 1;
        if (!(row & 8) && k !== null && pick) init |= 1 << row;
      }
      this.luts.push({ init, ins: [...ins, ...Array(3 - ins.length).fill(ZERO), missed], out });
    });

    const contents = Array<number>(m.size).fill(0);
    for (const w of m.init) {
      const i = w.idx - m.base;
      if (i >= 0 && i < m.size) contents[i] = w.value >>> 0;
    }
    const pad = (v: BitId[], n: number): BitId[] => v.concat(Array(n - v.length).fill(ZERO));
    for (let lo = 0; lo < m.width; lo += unit) {
      const bits = word.slice(lo, lo + unit);
      while (bits.length < unit) bits.push(this.fresh());
      this.brams.push({
        unit,
        clk,
        edge: d.edge,
        we: wait ? wait.we : ZERO,
        wa: wait ? wait.addr : Array<BitId>(aw).fill(ZERO),
        di: wait ? pad(wait.data.slice(lo, lo + unit), unit) : Array<BitId>(unit).fill(ZERO),
        re: en,
        ra: addr!,
        do: bits,
        init: contents.map((v) => Math.floor(v / 2 ** lo) % 2 ** unit),
      });
    }
  }

  private dff(d: Dff, q: BitId[]): void {
    const src = this.netW(d.d);
    const bits = this.extend(
      this.netBits.get(d.d) ??
        (() => {
          throw new SynthError(`dff '${d.q}' d-net undriven`);
        })(),
      q.length,
      src.signed,
    );
    const clkBits = this.signal(d.clk);
    if (clkBits.length !== 1) throw new SynthError(`clock '${d.clk}' is not 1 bit`);
    let arst: { lsr: BitId; inv: boolean; value: 0 | 1 } | undefined;
    let rst: BitId[] | undefined;
    if (d.arst) {
      const r = this.signal(d.arst.sig);
      if (r.length !== 1) throw new SynthError(`reset '${d.arst.sig}' is not 1 bit`);
      rst = r;
    }
    for (let i = 0; i < q.length; i++) {
      if (q[i] === ZERO || q[i] === ONE) continue; // proven constant: no flop
      if (d.arst && rst) {
        const v =
          d.arst.bigValue !== undefined
            ? (Number((d.arst.bigValue >> BigInt(i)) & 1n) as 0 | 1)
            : i < 32
              ? (((d.arst.value >>> i) & 1) as 0 | 1)
              : 0;
        arst = { lsr: rst[0], inv: d.arst.edge === 'negedge', value: v };
      }
      this.ffs.push({ q: q[i], d: bits[i], clk: clkBits[0], edge: d.edge, arst });
    }
  }

  private cell(c: Cell): BitId[] {
    const out = this.netW(c.out);
    switch (c.kind) {
      case 'const':
        return this.constVec(c.value, out.width, c.bigValue);
      case 'sig': {
        const s = this.signal(c.name);
        const signed = this.sigSigned(c.name);
        return this.extend(s, out.width, signed);
      }
      case 'slice': {
        const s = this.signal(c.name);
        const bits = s.slice(c.lsb, c.msb + 1);
        return this.extend(bits, out.width, false);
      }
      case 'bitsel': {
        const s = this.signal(c.name);
        const idx = this.netBits.get(c.idx)!;
        // mux tree over the signal's bits; out-of-range selects read 0
        let bit: BitId = ZERO;
        for (let i = s.length - 1; i >= 0; i--) {
          const hit = this.eq(
            this.extend(
              idx,
              Math.max(idx.length, 32 - Math.clz32(Math.max(s.length - 1, 1))),
              false,
            ),
            this.constVec(i, Math.max(idx.length, 32 - Math.clz32(Math.max(s.length - 1, 1)))),
          );
          bit = this.mux2(hit, s[i], bit);
        }
        return this.extend([bit], out.width, false);
      }
      case 'concat': {
        // parts are MSB-first in source order; LSB-first here
        const bits: BitId[] = [];
        for (let i = c.parts.length - 1; i >= 0; i--) {
          const p = c.parts[i];
          const src = this.netBits.get(p.net)!;
          bits.push(...this.extend(src, p.width, false));
        }
        return this.extend(bits, out.width, false);
      }
      case 'repl': {
        const part = this.extend(this.netBits.get(c.part)!, c.partWidth, false);
        const bits: BitId[] = [];
        for (let i = 0; i < c.count; i++) bits.push(...part);
        return this.extend(bits, out.width, false);
      }
      case 'cast': {
        const src = this.netW(c.a);
        return this.extend(this.netBits.get(c.a)!, out.width, src.signed);
      }
      case 'mux': {
        const t = this.netW(c.t),
          f = this.netW(c.f);
        const W = Math.max(t.width, f.width, out.width);
        const S = t.signed && f.signed;
        const tb = this.ctxOperand(c.t, W, S);
        const fb = this.ctxOperand(c.f, W, S);
        const sel = this.nonzero(this.netBits.get(c.sel)!);
        return tb.map((x, i) => this.mux2(sel, x, fb[i])).slice(0, out.width);
      }
      case 'un':
        return this.unary(c, out);
      case 'bin':
        return this.binary(c, out);
      case 'memrd':
        throw this.asyncRead(c.mem); // unreachable: map() sets these aside
    }
  }

  private sigSigned(name: string): boolean {
    const p = this.nl.ports.find((x) => x.name === name);
    if (p) return p.signed;
    const r = this.nl.regs.find((x) => x.name === name);
    if (r) return r.signed;
    const w = this.nl.wires.find((x) => x.name === name);
    if (w) return w.signed;
    return false;
  }

  private unary(
    c: Extract<Cell, { kind: 'un' }>,
    out: { width: number; signed: boolean },
  ): BitId[] {
    const a = this.netW(c.a);
    switch (c.op) {
      case '~': {
        const W = Math.max(a.width, out.width);
        return this.notVec(this.ctxOperand(c.a, W, a.signed)).slice(0, out.width);
      }
      case '-': {
        const W = Math.max(a.width, out.width);
        const bits = this.ctxOperand(c.a, W, a.signed);
        return this.addVec(this.notVec(bits), this.constVec(0, W), ONE).slice(0, out.width);
      }
      case '!':
        return this.extend([this.not(this.nonzero(this.netBits.get(c.a)!))], out.width, false);
      case '&':
        return this.extend([this.andTree(this.netBits.get(c.a)!)], out.width, false);
      case '~&':
        return this.extend([this.not(this.andTree(this.netBits.get(c.a)!))], out.width, false);
      case '|':
        return this.extend([this.orTree(this.netBits.get(c.a)!)], out.width, false);
      case '~|':
        return this.extend([this.not(this.orTree(this.netBits.get(c.a)!))], out.width, false);
      case '^':
        return this.extend([this.xorTree(this.netBits.get(c.a)!)], out.width, false);
      case '~^':
      case '^~':
        return this.extend([this.not(this.xorTree(this.netBits.get(c.a)!))], out.width, false);
      default:
        throw new SynthError(`techmap: unary '${c.op}' is outside the v1 subset`);
    }
  }

  private binary(
    c: Extract<Cell, { kind: 'bin' }>,
    out: { width: number; signed: boolean },
  ): BitId[] {
    const a = this.netW(c.a),
      b = this.netW(c.b);
    const arith = (): { A: BitId[]; B: BitId[]; W: number; S: boolean } => {
      const W = Math.max(a.width, b.width, out.width);
      const S = a.signed && b.signed;
      return { A: this.ctxOperand(c.a, W, S), B: this.ctxOperand(c.b, W, S), W, S };
    };
    const cmp = (): { A: BitId[]; B: BitId[]; S: boolean } => {
      const W = Math.max(a.width, b.width);
      const S = a.signed && b.signed;
      return { A: this.ctxOperand(c.a, W, S), B: this.ctxOperand(c.b, W, S), S };
    };
    const bool1 = (bit: BitId): BitId[] => this.extend([bit], out.width, false);
    switch (c.op) {
      case '+': {
        const { A, B } = arith();
        return this.addVec(A, B, ZERO).slice(0, out.width);
      }
      case '-': {
        const { A, B } = arith();
        return this.addVec(A, this.notVec(B), ONE).slice(0, out.width);
      }
      case '*': {
        const { A, B } = arith();
        return this.mulVec(A, B).slice(0, out.width);
      }
      case '&': {
        const { A, B } = arith();
        return A.map((x, i) => this.and2(x, B[i])).slice(0, out.width);
      }
      case '|': {
        const { A, B } = arith();
        return A.map((x, i) => this.or2(x, B[i])).slice(0, out.width);
      }
      case '^': {
        const { A, B } = arith();
        return A.map((x, i) => this.xor2(x, B[i])).slice(0, out.width);
      }
      case '~^':
      case '^~': {
        const { A, B } = arith();
        return A.map((x, i) => this.xnor2(x, B[i])).slice(0, out.width);
      }
      case '<<':
      case '<<<': {
        const W = Math.max(a.width, out.width);
        const A = this.ctxOperand(c.a, W, a.signed);
        return this.shift(A, this.netBits.get(c.b)!, true, ZERO).slice(0, out.width);
      }
      case '>>': {
        const W = Math.max(a.width, out.width);
        const A = this.ctxOperand(c.a, W, a.signed);
        return this.shift(A, this.netBits.get(c.b)!, false, ZERO).slice(0, out.width);
      }
      case '>>>': {
        const W = Math.max(a.width, out.width);
        const A = this.ctxOperand(c.a, W, a.signed);
        const fill = a.signed ? A[A.length - 1] : ZERO;
        return this.shift(A, this.netBits.get(c.b)!, false, fill).slice(0, out.width);
      }
      case '==':
      case '===': {
        const { A, B } = cmp();
        return bool1(this.eq(A, B));
      }
      case '!=':
      case '!==': {
        const { A, B } = cmp();
        return bool1(this.not(this.eq(A, B)));
      }
      case '<': {
        const { A, B, S } = cmp();
        return bool1(this.lt(A, B, S));
      }
      case '>': {
        const { A, B, S } = cmp();
        return bool1(this.lt(B, A, S));
      }
      case '<=': {
        const { A, B, S } = cmp();
        return bool1(this.not(this.lt(B, A, S)));
      }
      case '>=': {
        const { A, B, S } = cmp();
        return bool1(this.not(this.lt(A, B, S)));
      }
      case '&&':
        return bool1(
          this.and2(this.nonzero(this.netBits.get(c.a)!), this.nonzero(this.netBits.get(c.b)!)),
        );
      case '||':
        return bool1(
          this.or2(this.nonzero(this.netBits.get(c.a)!), this.nonzero(this.netBits.get(c.b)!)),
        );
      default:
        throw new SynthError(`techmap: binary '${c.op}' is outside the v1 subset`);
    }
  }
}

/**
 * Flops that never leave the value they are configured to (D31): every flop
 * powers up at its reset value (D18), so one whose D can only be that same
 * value, given the same of the others, is a constant. Three-valued evaluation
 * of the mapped network, starting from "every flop holds" and giving a flop
 * up, for good, the first time its D could be anything else.
 */
function constantFlops(m: MappedNetlist): Map<BitId, BitId> {
  const ANY = 2;
  const val = new Uint8Array(m.nBits).fill(ANY);
  val[ZERO] = 0;
  val[ONE] = 1;
  const readers = new Map<BitId, number[]>();
  m.luts.forEach((l, k) => {
    for (const i of l.ins) {
      const at = readers.get(i);
      if (at) at.push(k);
      else readers.set(i, [k]);
    }
  });
  const flopsOn = new Map<BitId, MappedFf[]>();
  for (const f of m.ffs) {
    val[f.q] = f.arst?.value ?? 0;
    const at = flopsOn.get(f.d);
    if (at) at.push(f);
    else flopsOn.set(f.d, [f]);
  }
  const evaluate = (l: Lut): number => {
    let free = 0;
    let row = 0;
    l.ins.forEach((b, i) => {
      if (val[b] === ANY) free |= 1 << i;
      else row |= val[b] << i;
    });
    const first = (l.init >> row) & 1;
    // every row the free inputs can reach
    for (let s = free; s; s = (s - 1) & free) if (((l.init >> (row | s)) & 1) !== first) return ANY;
    return first;
  };

  // each LUT once its inputs are known, from the flops outwards
  const work: BitId[] = [];
  const release = (d: BitId): void => {
    for (const f of flopsOn.get(d) ?? [])
      if (val[f.q] !== ANY && val[d] !== val[f.q]) {
        val[f.q] = ANY;
        work.push(f.q);
      }
  };
  const waiting = m.luts.map((l) => l.ins.length);
  const lutOut = new Set(m.luts.map((l) => l.out));
  const ready: BitId[] = [...readers.keys()].filter((b) => !lutOut.has(b));
  let placed = 0;
  while (ready.length) {
    for (const k of readers.get(ready.pop()!) ?? [])
      if (--waiting[k] === 0) {
        placed++;
        val[m.luts[k].out] = evaluate(m.luts[k]);
        ready.push(m.luts[k].out);
      }
  }
  if (placed !== m.luts.length) return new Map(); // a combinational loop: claim nothing

  for (const d of [...flopsOn.keys()]) release(d);
  while (work.length) {
    const b = work.pop()!;
    release(b); // a flop may feed a flop directly
    for (const k of readers.get(b) ?? []) {
      const { out } = m.luts[k];
      if (val[out] === ANY || evaluate(m.luts[k]) === val[out]) continue;
      val[out] = ANY; // values only ever loosen, so this ends
      work.push(out);
    }
  }
  const held = m.ffs.filter((f) => val[f.q] !== ANY);
  return new Map(held.map((f) => [f.q, val[f.q] ? ONE : ZERO]));
}

export function techmap(nl: Netlist, opts: TechmapOptions = {}): MappedNetlist {
  // the search for constant flops reads LUTs only, so it gets no chains
  const first = new Mapper(nl, { ...opts, carry: false }).map();
  const held = constantFlops(first);
  const stuck = new Map<string, (BitId | null)[]>();
  for (const d of nl.dffs) {
    const bits = first.sigBits!.get(d.q)!.map((b) => held.get(b) ?? null);
    if (bits.some((b) => b !== null)) stuck.set(d.q, bits);
  }
  const done = stuck.size === 0 && opts.carry === false;
  const mapped = done ? first : new Mapper(nl, opts, stuck).map();
  return mergeLuts(mapped, opts.keepNames !== false);
}
