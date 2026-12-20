import { describe, it, expect } from 'vitest';
import { fmtVal, fmtT, valueAt, xmaskAt, gridSpacing } from '../src/format.js';

describe('fmtVal', () => {
  it('renders single bits as plain digits regardless of radix', () => {
    expect(fmtVal(1, 1, 'hex')).toBe('1');
    expect(fmtVal(0, 1, 'bin')).toBe('0');
  });
  it('pads hex to the signal width in nibbles', () => {
    expect(fmtVal(0xf, 8, 'hex')).toBe('0f');
    expect(fmtVal(0x1a2, 10, 'hex')).toBe('1a2');
  });
  it('pads binary to the signal width in bits', () => {
    expect(fmtVal(5, 4, 'bin')).toBe('0101');
  });
  it('renders decimal without padding', () => {
    expect(fmtVal(42, 8, 'dec')).toBe('42');
  });
  it('renders unknown bits as x per digit', () => {
    expect(fmtVal(0, 1, 'hex', 1)).toBe('x');
    expect(fmtVal(0b1000, 4, 'bin', 0b0010)).toBe('10x0');
    expect(fmtVal(0x50, 8, 'hex', 0x0f)).toBe('5x'); // any x bit poisons the nibble
    expect(fmtVal(0, 8, 'dec', 1)).toBe('x'); // decimal can't show partial x
    expect(fmtVal(0x50, 8, 'hex', 0)).toBe('50'); // defined values unchanged
  });
  it('formats >32-bit buses across hex, dec, signed, bin, and ascii with upper-bit x support', () => {
    const w64 = 0xdeadbeef_cafebaben;
    const low = Number(w64 & 0xffffffffn) >>> 0;
    expect(fmtVal(low, 64, 'hex', 0, w64)).toBe('deadbeefcafebabe');
    expect(fmtVal(low, 64, 'dec', 0, w64)).toBe(w64.toString(10));
    expect(fmtVal(low, 64, 'signed', 0, w64)).toBe(BigInt.asIntN(64, w64).toString(10));
    expect(fmtVal(low, 64, 'hex', 0, w64 & 0x0fffffff_ffffffffn, 0x80000000_00000000n)).toBe(
      'xeadbeefcafebabe',
    );
    expect(fmtVal(low, 64, 'dec', 0, 0n, 0x1_0000_0000n)).toBe('x');
    const ascii48 = 0x574156452121n;
    expect(fmtVal(Number(ascii48 & 0xffffffffn) >>> 0, 48, 'ascii', 0, ascii48)).toBe('WAVE!!');
    expect(fmtVal(1, 36, 'bin', 0, (1n << 35n) | 1n)).toBe('1' + '0'.repeat(34) + '1');
  });
});

describe('xmaskAt', () => {
  it('tracks the xmask plane alongside valueAt', () => {
    const list: [number, number, number?][] = [
      [0, 0, 0xf],
      [5, 9, 0],
    ];
    expect(xmaskAt(list, 0)).toBe(0xf);
    expect(xmaskAt(list, 4)).toBe(0xf);
    expect(xmaskAt(list, 5)).toBe(0);
    expect(xmaskAt(undefined, 3)).toBe(0);
  });
});

describe('fmtT', () => {
  it('converts half-cycle steps to cycles', () => {
    expect(fmtT(0)).toBe('0.0 cyc');
    expect(fmtT(3)).toBe('1.5 cyc');
  });
  it('shows raw ticks on the time axis', () => {
    expect(fmtT(1234, 'time')).toBe('t=1234');
  });
  it('formats picoseconds with ps/ns/us units on the ps axis', () => {
    expect(fmtT(0, 'ps')).toBe('0 ps');
    expect(fmtT(580, 'ps')).toBe('580 ps');
    expect(fmtT(10_580, 'ps')).toBe('10.58 ns');
    expect(fmtT(1_250_000, 'ps')).toBe('1.25 us');
  });
});

describe('valueAt', () => {
  const list: [number, number][] = [
    [2, 5],
    [7, 9],
    [7, 9],
    [30, 1],
  ];
  it('returns 0 before the first change and steps through values', () => {
    expect(valueAt(list, 0)).toBe(0);
    expect(valueAt(list, 2)).toBe(5);
    expect(valueAt(list, 6)).toBe(5);
    expect(valueAt(list, 7)).toBe(9);
    expect(valueAt(list, 100)).toBe(1);
    expect(valueAt(undefined, 5)).toBe(0);
    expect(valueAt([], 5)).toBe(0);
  });
});

describe('gridSpacing', () => {
  it('picks 1-2-5 spacings that keep lines at least minPx apart', () => {
    for (const pps of [0.001, 0.037, 0.4, 3, 55, 400]) {
      const s = gridSpacing(pps, 10);
      expect(s * pps).toBeGreaterThanOrEqual(10 - 1e-9);
      const mant = s / Math.pow(10, Math.floor(Math.log10(s)));
      expect([1, 2, 5]).toContainEqual(Math.round(mant));
    }
  });
});
