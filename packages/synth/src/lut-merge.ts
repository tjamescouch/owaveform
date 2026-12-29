// LUT merging (D32): a LUT whose only reader is another LUT moves into it
// when the two together read at most four bits. The mapper emits one small
// LUT per operator, so most of them are far from full.
//
// The wire between the two disappears. A wire that carries a bit of a named
// signal is kept unless the caller gives names up, because the gate-timing
// view and the timing reports show signals by name.
import { carryPins, type CarryBit } from './carry.js';
import type { BitId, Lut, MappedNetlist } from './techmap.js';

/** `reader` with `source` substituted for the bit it drives, or null when
 * the result reads more than four bits. */
export function mergeInto(reader: Lut, source: Lut): Lut | null {
  const ins = reader.ins.filter((b) => b !== source.out);
  for (const b of source.ins) if (!ins.includes(b)) ins.push(b);
  if (ins.length > 4) return null;
  const look = (l: Lut, bit: (b: BitId) => number): number => {
    let row = 0;
    l.ins.forEach((b, i) => (row |= bit(b) << i));
    return (l.init >> row) & 1;
  };
  let init = 0;
  for (let row = 0; row < 1 << ins.length; row++) {
    const bit = (b: BitId): number => (row >> ins.indexOf(b)) & 1;
    const inner = look(source, bit);
    init |= look(reader, (b) => (b === source.out ? inner : bit(b))) << row;
  }
  return dropUnused({ init, ins, out: reader.out });
}

/** Remove inputs the table does not depend on; one input always stays. */
function dropUnused(l: Lut): Lut {
  let { init, ins } = l;
  for (let i = ins.length - 1; i >= 0 && ins.length > 1; i--) {
    let low = 0;
    let high = 0;
    for (let row = 0; row < 1 << (ins.length - 1); row++) {
      const at = ((row >> i) << (i + 1)) | (row & ((1 << i) - 1));
      low |= ((init >> at) & 1) << row;
      high |= ((init >> (at | (1 << i))) & 1) << row;
    }
    if (low !== high) continue;
    init = low;
    ins = ins.filter((_, k) => k !== i);
  }
  return { init, ins, out: l.out };
}

/** The mapped netlist with single-reader LUTs merged into their readers and
 * LUTs nothing reads removed. `keepNames` holds every bit of every named
 * signal in place; without it, a signal that loses a bit leaves `sigBits`,
 * so that nothing downstream shows a wire that is no longer there. */
export function mergeLuts(m: MappedNetlist, keepNames: boolean): MappedNetlist {
  // bits something other than a LUT reads
  const pinned = new Set<BitId>();
  const pin = (bits: BitId[]): void => bits.forEach((b) => pinned.add(b));
  for (const f of m.ffs) pin(f.arst ? [f.d, f.clk, f.arst.lsr] : [f.d, f.clk]);
  for (const u of m.muls) pin([...u.a, ...u.b]);
  for (const r of m.brams) pin([r.clk, r.we, r.re, ...r.wa, ...r.di, ...r.ra]);
  for (const bits of m.portBits.values()) pin(bits);
  if (keepNames) for (const bits of m.sigBits?.values() ?? []) pin(bits);

  const luts = new Map<BitId, Lut>(m.luts.map((l) => [l.out, l]));
  const readers = new Map<BitId, number>();
  const count = (l: { ins: BitId[] }, by: 1 | -1): void => {
    for (const b of new Set(l.ins)) readers.set(b, (readers.get(b) ?? 0) + by);
  };
  for (const l of m.luts) count(l, 1);
  const chains = m.carries.map((c) => ({ ...c, bits: c.bits.map((b) => ({ ...b })) }));
  const pins = (b: CarryBit): { ins: BitId[] } => ({ ins: carryPins(b) });
  for (const c of chains) for (const b of c.bits) count(pins(b), 1);

  let changed = true;
  const absorb = (start: Lut): Lut => {
    let l = start;
    for (let k = 0; k < l.ins.length; k++) {
      const source = luts.get(l.ins[k]);
      if (!source || pinned.has(source.out) || readers.get(source.out) !== 1) continue;
      // a combinational loop is left as it was
      if (source.out === l.out || source.ins.includes(source.out) || source.ins.includes(l.out))
        continue;
      const merged = mergeInto(l, source);
      if (!merged) continue;
      count(l, -1);
      count(source, -1);
      count(merged, 1);
      luts.delete(source.out);
      luts.set(l.out, merged);
      l = merged;
      k = -1; // the inputs moved: look again from the first
    }
    return l;
  };

  /** Move the LUTs behind a chain bit into its table. An inverter goes in
   * however many others read it: it brings no input of its own. */
  const absorbBit = (b: CarryBit): void => {
    const source = (x: BitId): Lut | undefined => {
      const l = luts.get(x);
      return l && (l.ins.length === 1 || (readers.get(x) === 1 && !pinned.has(x))) ? l : undefined;
    };
    const change = (to: Pick<CarryBit, 'a' | 'g'>): boolean => {
      if (to.g.ins.filter((x) => x !== to.a).length > 2) return false;
      count(pins(b), -1);
      Object.assign(b, to);
      changed = true;
      count(pins(b), 1);
      return true;
    };
    for (let again = true; again;) {
      again = false;
      for (const x of b.g.ins) {
        const l = x === b.a ? undefined : source(x);
        const g = l && mergeInto({ ...b.g, out: -1 }, l);
        if (g && change({ a: b.a, g: { init: g.init, ins: g.ins } })) {
          again = true;
          break;
        }
      }
      // the operands trade places when only the plain one has a LUT to give
      const l = source(b.a);
      const [y] = b.g.ins;
      if (!again && l && b.g.ins.length === 1 && b.g.init === 0b10 && y !== b.a)
        again = change({ a: y, g: { init: l.init, ins: l.ins } });
    }
  };

  // a removed LUT or a dropped input can leave another with one reader or none
  while (changed) {
    changed = false;
    for (const c of chains)
      while (c.bits.length) {
        const top = c.bits[c.bits.length - 1];
        if (readers.get(top.s) || pinned.has(top.s)) break;
        count(pins(top), -1);
        c.bits.pop();
        changed = true;
      }
    for (const l of [...luts.values()].reverse())
      if (!readers.get(l.out) && !pinned.has(l.out)) {
        luts.delete(l.out);
        count(l, -1);
        changed = true;
      }
    for (const out of [...luts.keys()]) {
      const l = luts.get(out);
      if (l && absorb(l) !== l) changed = true;
    }
    for (const c of chains) c.bits.forEach(absorbBit);
  }

  const carries = chains.filter((c) => c.bits.length > 0);
  const kept = new Set(carries.flatMap((c) => c.bits.map((b) => b.s)));
  const gone = new Set(m.luts.map((l) => l.out).filter((b) => !luts.has(b)));
  for (const c of m.carries) for (const b of c.bits) if (!kept.has(b.s)) gone.add(b.s);
  const sigBits =
    m.sigBits && new Map([...m.sigBits].filter(([, bits]) => !bits.some((b) => gone.has(b))));
  return { ...m, luts: [...luts.values()], carries, sigBits };
}
