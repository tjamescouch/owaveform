// D32: a LUT moves into its only reader. The merged network must compute the
// same bits, and by default every named signal must still be there to look at.
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '@owaveform/kernel';
import { optimize, simulateTimedMapped, synthesize, techmap, type Lut } from '../src/index.js';
import { mergeInto } from '../src/lut-merge.js';

const map = (dut: string, keepNames?: boolean) =>
  techmap(optimize(synthesize(elaborate(parse(dut)))), { keepNames });

const value = (l: Lut, bits: Map<number, number>): number =>
  (l.init >> l.ins.reduce((row, b, i) => row | (bits.get(b)! << i), 0)) & 1;

describe('mergeInto', () => {
  it('computes the two tables composed, for random tables and shared inputs', () => {
    let seed = 1;
    const rnd = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 12) % n;
    };
    let merged = 0;
    let refused = 0;
    for (let k = 0; k < 5000; k++) {
      const pick = (n: number, from: number[]): number[] => {
        const left = [...from];
        return Array.from({ length: n }, () => left.splice(rnd(left.length), 1)[0]);
      };
      const free = [2, 3, 4, 5, 6];
      const source: Lut = { init: rnd(65536), ins: pick(1 + rnd(4), free), out: 9 };
      const others = pick(rnd(4), free);
      const at = rnd(others.length + 1);
      const ins = [...others.slice(0, at), 9, ...others.slice(at)];
      const reader: Lut = { init: rnd(65536), ins, out: 10 };
      const m = mergeInto(reader, source);
      if (!m) {
        expect(new Set([...others, ...source.ins]).size).toBeGreaterThan(4);
        refused++;
        continue;
      }
      merged++;
      expect(m.out).toBe(10);
      expect(m.ins).not.toContain(9);
      for (let v = 0; v < 32; v++) {
        const bits = new Map(free.map((b, i) => [b, (v >> i) & 1]));
        bits.set(9, value(source, bits));
        expect(value(m, bits)).toBe(value(reader, bits));
      }
    }
    expect(merged).toBeGreaterThan(1000);
    expect(refused).toBeGreaterThan(100);
  });
});

describe('techmap: merged LUTs', () => {
  const dut = `module m(input clk, input [3:0] a, input [3:0] b, output reg [3:0] q, output any);
  wire [3:0] both = a & b;
  wire [3:0] odd = both ^ {4{a[0]}};
  assign any = |both;
  always @(posedge clk) q <= odd;
endmodule`;

  it('keeps every bit of every named signal by default, and the timed view shows it', () => {
    const m = map(dut);
    const driven = new Set([...m.luts.map((l) => l.out), ...m.ffs.map((f) => f.q)]);
    for (const p of m.ports)
      if (p.dir === 'input') m.portBits.get(p.name)!.forEach((b) => driven.add(b));
    for (const name of ['both', 'odd'])
      for (const b of m.sigBits!.get(name)!) expect(b < 2 || driven.has(b), name).toBe(true);
    expect(simulateTimedMapped(m).changes.get('both')!.length).toBeGreaterThan(1);
  });

  it('merges across names when asked, and forgets the signals that lost a bit', () => {
    const chain = `module m(input clk, input a, input b, input c, output reg q);
      wire t = a & b; wire u = t ^ c; always @(posedge clk) q <= u; endmodule`;
    expect(map(chain).luts.length).toBe(2);
    const m = map(chain, false);
    expect(m.luts.length).toBe(1);
    expect(m.sigBits!.has('t')).toBe(false);
    expect(m.sigBits!.get('u')).toEqual([m.luts[0].out]); // the flop reads it
  });

  it('leaves a LUT with two readers alone, and removes one with none', () => {
    const two = map(
      `module m(input a, input b, input c, input d, input e, input f, output y, output z);
      assign y = ((a & b) ^ c) | d; assign z = ((a & b) ^ e) & f; endmodule`,
      false,
    );
    // a & b has two readers, so it stays; what follows it merges on each side
    expect(two.luts.length).toBe(3);
    // the carry out of the top bit of a sum has no reader
    const sum = map(
      `module m(input [1:0] a, input [1:0] b, output [1:0] y); assign y = a + b; endmodule`,
    );
    expect(sum.luts.length).toBe(2);
  });
});
