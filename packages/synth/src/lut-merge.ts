// LUT merging (D32): a LUT whose only reader is another LUT moves into it
// when the two together read at most four bits. The mapper emits one small
// LUT per operator, so most of them are far from full.
//
// The wire between the two disappears. A wire that carries a bit of a named
// signal is kept unless the caller gives names up, because the gate-timing
// view and the timing reports show signals by name.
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
  const count = (l: Lut, by: 1 | -1): void => {
    for (const b of new Set(l.ins)) readers.set(b, (readers.get(b) ?? 0) + by);
  };
  for (const l of m.luts) count(l, 1);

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

  // a removed LUT or a dropped input can leave another with one reader or none
  for (let before = -1; before !== luts.size;) {
    before = luts.size;
    for (const l of [...luts.values()].reverse())
      if (!readers.get(l.out) && !pinned.has(l.out)) {
        luts.delete(l.out);
        count(l, -1);
      }
    for (const out of [...luts.keys()]) {
      const l = luts.get(out);
      if (l) absorb(l);
    }
  }

  const gone = new Set(m.luts.map((l) => l.out).filter((b) => !luts.has(b)));
  const sigBits =
    m.sigBits && new Map([...m.sigBits].filter(([, bits]) => !bits.some((b) => gone.has(b))));
  return { ...m, luts: [...luts.values()], sigBits };
}
