// ECP5 carry chains (D33). A CCU2C holds two bits of a ripple adder: each bit
// has a LUT4 for "propagate", an XOR with the carry for the sum, and a fast
// wire to the next bit. Where a bit does not propagate, its carry out is a
// LUT2 of pins A and B, which is rows 0..3 of the same table; tying pin D
// high keeps those rows out of the LUT4's way.
//
// So one bit computes a + g(...) for any g of two more inputs, because when
// a ^ g is 0 the carry out is a itself. A subtraction's inverter and a
// partial product's AND fit inside.
import type { BitId, Lut } from './techmap.js';

export interface CarryBit {
  /** the plain operand, on pin A; also the carry out when a equals g */
  a: BitId;
  /** the other operand as a table over at most two inputs besides `a` */
  g: { init: number; ins: BitId[] };
  s: BitId;
  /** the carry into the next bit: a wire inside the chain, for timing only */
  co: BitId;
}

export interface MappedCarry {
  cin: BitId;
  bits: CarryBit[];
}

/** pins A, B, C of one bit */
export function carryPins(b: CarryBit): BitId[] {
  return [b.a, ...b.g.ins.filter((x) => x !== b.a)];
}

/** propagate, a ^ g, for one assignment of the pins (bit i is pin i) */
function propagate(b: CarryBit, pins: BitId[], row: number): number {
  let at = 0;
  b.g.ins.forEach((x, i) => (at |= ((row >> pins.indexOf(x)) & 1) << i));
  return (row & 1) ^ ((b.g.init >> at) & 1);
}

/** INIT of one half of a CCU2C: rows with D high are propagate, the rest A */
export function carryInit(b: CarryBit): number {
  const pins = carryPins(b);
  let init = 0;
  for (let row = 0; row < 16; row++) {
    const used = row & ((1 << pins.length) - 1);
    if (row & 8 ? propagate(b, pins, used) : row & 1) init |= 1 << row;
  }
  return init;
}

/** One bit as two tables over its pins and the carry in, which comes last:
 * what the static and the simulated timing evaluate. */
export function carryTables(b: CarryBit, cin: BitId): { sum: Lut; carry: Lut } {
  const pins = carryPins(b);
  let sum = 0;
  let carry = 0;
  for (let row = 0; row < 1 << (pins.length + 1); row++) {
    const c = row >> pins.length;
    const p = propagate(b, pins, row & ((1 << pins.length) - 1));
    sum |= (p ^ c) << row;
    carry |= (p ? c : row & 1) << row;
  }
  const ins = [...pins, cin];
  return { sum: { init: sum, ins, out: b.s }, carry: { init: carry, ins, out: b.co } };
}

/** CCU2C blocks a set of chains takes */
export function carryCells(chains: MappedCarry[]): number {
  return chains.reduce((n, c) => n + Math.ceil(c.bits.length / 2), 0);
}
