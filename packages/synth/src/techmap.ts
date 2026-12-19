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
// Out of the subset, loudly: memories (DP16KD mapping is stage 4.5),
// division and modulo. A design using them raises SynthError.
import { SynthError, type Cell, type Dff, type Netlist, type PortDecl } from './ir.js';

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

/** input width of a MULT18X18D */
const MUL_W = 18;
/** partial-product bits below which LUTs are the better home for a product */
const MUL_MIN_BITS = 64;

export interface TechmapOptions {
  /** map multiplies to MULT18X18D blocks (default true); false keeps every
   * product in LUTs, for a part or a budget without blocks to spare */
  dsp?: boolean;
}

export interface MappedNetlist {
  name: string;
  ports: PortDecl[];
  /** per port, LSB-first bit ids (input ports: leaf ids; outputs: drivers) */
  portBits: Map<string, BitId[]>;
  luts: Lut[];
  ffs: MappedFf[];
  muls: MappedMul[];
  /** total bit ids allocated (ids 0 and 1 are constants) */
  nBits: number;
}

const ZERO: BitId = 0;
const ONE: BitId = 1;

class Mapper {
  nBits = 2;
  luts: Lut[] = [];
  ffs: MappedFf[] = [];
  muls: MappedMul[] = [];
  /** structural CSE: one LUT per (init, inputs) */
  private cache = new Map<string, BitId>();
  private netBits = new Map<number, BitId[]>();
  private sigBits = new Map<string, BitId[]>();

  private mulCache = new Map<string, BitId[]>();

  constructor(
    private nl: Netlist,
    private opts: TechmapOptions = {},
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

  /** a + b + cin as [sum bits..., carryOut] on equal-width vectors */
  addVec(a: BitId[], b: BitId[], cin: BitId): { sum: BitId[]; cout: BitId } {
    const sum: BitId[] = [];
    let c = cin;
    for (let i = 0; i < a.length; i++) {
      sum.push(this.xor3(a[i], b[i], c));
      c = this.maj3(a[i], b[i], c);
    }
    return { sum, cout: c };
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

  constVec(value: number, width: number): BitId[] {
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
    return this.mulLuts(a, b);
  }

  /** The narrowest vector that extends back to `v`. A vector at the full
   * context width reads as unsigned, which is right mod 2^W either way. */
  private trim(v: BitId[]): { bits: BitId[]; signed: boolean } {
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
    const rows = (v: BitId[]): number =>
      v.every((x) => x === ZERO || x === ONE) ? v.filter((x) => x === ONE).length : v.length;
    return Math.min(rows(a) * b.length, rows(b) * a.length);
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
        acc = this.addVec(acc, Array<BitId>(at).fill(ZERO).concat(p), ZERO).sum;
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

  /** shift-and-add array */
  private mulLuts(a: BitId[], b: BitId[]): BitId[] {
    const W = a.length;
    let acc: BitId[] = Array(W).fill(ZERO);
    for (let i = 0; i < W; i++) {
      if (b[i] === ZERO) continue;
      const row: BitId[] = Array(W).fill(ZERO);
      for (let j = 0; i + j < W; j++) row[i + j] = b[i] === ONE ? a[j] : this.and2(a[j], b[i]);
      acc = this.addVec(acc, row, ZERO).sum;
    }
    return acc;
  }

  /** unsigned a < b on equal widths: borrow out of a - b */
  ltu(a: BitId[], b: BitId[]): BitId {
    const { cout } = this.addVec(a, this.notVec(b), ONE);
    return this.not(cout);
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
      const by = 1 << i;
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

  private signal(name: string): BitId[] {
    const bits = this.sigBits.get(name);
    if (!bits) throw new SynthError(`signal '${name}' has no mapped bits`);
    return bits;
  }

  map(): MappedNetlist {
    const nl = this.nl;
    if (nl.memories.length > 0 || nl.memWrites.length > 0)
      throw new SynthError(
        `techmap v1 does not map memories (design has ${nl.memories.length}); ` +
          `block-RAM mapping is ROADMAP stage 4.5`,
      );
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
      const bits = Array.from({ length: reg.width }, () => this.fresh());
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
      const bits = this.cell(c);
      this.netBits.set(c.out, bits);
      for (const w of wiresByDrive.get(c.out) ?? []) {
        const src = this.netW(c.out);
        this.sigBits.set(w.name, this.extend(bits, w.width, src.signed));
      }
    }

    for (const d of nl.dffs) this.dff(d, ffQ.get(d.q)!);

    for (const p of nl.ports)
      if (p.dir === 'output') portBits.set(p.name, this.signal(p.name).slice(0, p.width));

    return {
      name: nl.name,
      ports: nl.ports,
      portBits,
      luts: this.luts,
      ffs: this.ffs,
      muls: this.muls,
      nBits: this.nBits,
    };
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
      if (d.arst && rst) {
        const v = i < 32 ? (((d.arst.value >>> i) & 1) as 0 | 1) : 0;
        arst = { lsr: rst[0], inv: d.arst.edge === 'negedge', value: v };
      }
      this.ffs.push({ q: q[i], d: bits[i], clk: clkBits[0], edge: d.edge, arst });
    }
  }

  private cell(c: Cell): BitId[] {
    const out = this.netW(c.out);
    switch (c.kind) {
      case 'const':
        return this.constVec(c.value, out.width);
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
        throw new SynthError('techmap v1 does not map memory read ports');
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
        return this.addVec(this.notVec(bits), this.constVec(0, W), ONE).sum.slice(0, out.width);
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
        return this.addVec(A, B, ZERO).sum.slice(0, out.width);
      }
      case '-': {
        const { A, B } = arith();
        return this.addVec(A, this.notVec(B), ONE).sum.slice(0, out.width);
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
      case '<<': {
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

export function techmap(nl: Netlist, opts: TechmapOptions = {}): MappedNetlist {
  return new Mapper(nl, opts).map();
}
