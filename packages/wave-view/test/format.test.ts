import { describe, it, expect } from 'vitest';
import { fmtVal, fmtT } from '../src/format.js';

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
});

describe('fmtT', () => {
  it('converts half-cycle steps to cycles', () => {
    expect(fmtT(0)).toBe('0.0 cyc');
    expect(fmtT(3)).toBe('1.5 cyc');
  });
});
