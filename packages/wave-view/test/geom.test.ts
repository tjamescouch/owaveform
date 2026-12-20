import { describe, it, expect } from 'vitest';
import { bitLaneGeom, busLaneGeom, nextChange, prevChange, type ChangeList } from '../src/geom.js';

const AMP = 0.62;
const HI = AMP / 2,
  LO = -AMP / 2;

describe('bitLaneGeom', () => {
  const list: ChangeList = [
    [0, 0],
    [10, 1],
    [20, 0],
  ];

  it('renders unknown bit runs as double rails in xline', () => {
    const xlist: ChangeList = [
      [0, 0, 1], // x
      [10, 1, 0], // defined 1
    ];
    const g = bitLaneGeom(xlist, 0, 30, 1, AMP);
    // x run: rails at both levels + the edge at t=10
    expect(g.xline).toEqual([0, HI, 10, HI, 0, LO, 10, LO, 10, LO, 10, HI]);
    expect(g.line).toEqual([10, HI, 30, HI]); // defined run keeps the signal color
  });

  it('emits level runs with transition edges at sparse zoom', () => {
    const g = bitLaneGeom(list, 0, 30, 1, AMP);
    expect(g.band).toEqual([]);
    expect(g.line).toEqual([
      0,
      LO,
      10,
      LO, // low run
      10,
      LO,
      10,
      HI, // edge
      10,
      HI,
      20,
      HI, // high run
      20,
      LO,
      20,
      HI, // edge
      20,
      LO,
      30,
      LO, // final run to window end
    ]);
  });

  it('windows to [t0,t1] with the correct baseline value', () => {
    const g = bitLaneGeom(list, 12, 18, 1, AMP);
    expect(g.line).toEqual([12, HI, 18, HI]);
  });

  it('bins dense activity into bands when zoomed out', () => {
    const dense: ChangeList = [];
    for (let t = 0; t < 100; t++) dense.push([t, t & 1]);
    // one pixel column = 50 time units -> everything is one band
    const g = bitLaneGeom(dense, 0, 100, 50, AMP);
    expect(g.line).toEqual([]);
    expect(g.band.length).toBe(2);
    expect(g.band[0]).toBe(0);
    expect(g.band[1]).toBe(100);
  });

  it('mixes bands and runs for burst-then-idle signals', () => {
    const burst: ChangeList = [];
    for (let t = 0; t < 20; t++) burst.push([t, t & 1]);
    burst.push([500, 1]);
    const g = bitLaneGeom(burst, 0, 1000, 10, AMP);
    expect(g.band.length).toBe(2);
    expect(g.band[1]).toBeLessThan(60);
    // idle run afterwards resolves normally
    expect(g.line.length).toBeGreaterThan(0);
  });

  it('handles empty change lists as constant zero', () => {
    const g = bitLaneGeom([], 5, 25, 1, AMP);
    expect(g.line).toEqual([5, LO, 25, LO]);
  });
});

describe('busLaneGeom', () => {
  const list: ChangeList = [
    [0, 3],
    [40, 9],
  ];

  it('emits rails, crossings, and labels for stable runs', () => {
    const g = busLaneGeom(list, 0, 100, 1, AMP, 10);
    expect(g.band).toEqual([]);
    expect(g.labels).toEqual([
      [0, 40, 3, 0],
      [40, 100, 9, 0],
    ]);
    // rails: two horizontal pairs per run; one X crossing at t=40
    expect(g.line.length).toBe(8 + 8 + 8);
    expect(g.xline).toEqual([]);
  });

  it('suppresses labels for narrow runs', () => {
    // [0,40] is 40 wide (< 50, suppressed); [40,100] is 60 wide (kept)
    const g = busLaneGeom(list, 0, 100, 1, AMP, 50);
    expect(g.labels).toEqual([[40, 100, 9, 0]]);
  });

  it('routes unknown runs into xline and labels carry the xmask', () => {
    const xlist: ChangeList = [
      [0, 0, 0xf], // all-x
      [40, 9, 0], // defined
    ];
    const g = busLaneGeom(xlist, 0, 100, 1, AMP, 10);
    expect(g.labels).toEqual([
      [0, 40, 0, 0xf],
      [40, 100, 9, 0],
    ]);
    expect(g.xline.length).toBeGreaterThan(0); // red rails for the x run
    expect(g.line.length).toBeGreaterThan(0); // normal rails for the rest
  });

  it('bins dense bus activity', () => {
    const dense: ChangeList = [];
    for (let t = 0; t < 100; t += 2) dense.push([t, t * 7]);
    const g = busLaneGeom(dense, 0, 100, 40, AMP, 10);
    expect(g.band.length).toBeGreaterThan(0);
    expect(g.labels).toEqual([]);
  });

  it('routes upper-word (>32-bit) unknown runs into xline and carries wideVal/wideX in labels', () => {
    const wideList: ChangeList = [
      [0, 0xcafebabe, 0, 0x00000000_cafebaben, 0xffff0000_00000000n],
      [40, 0xcafebabe, 0, 0xdeadbeef_cafebaben],
    ];
    const g = busLaneGeom(wideList, 0, 100, 1, AMP, 10);
    expect(g.xline.length).toBeGreaterThan(0);
    expect(g.line.length).toBeGreaterThan(0);
    expect(g.labels).toEqual([
      [0, 40, 0xcafebabe, 0, 0x00000000_cafebaben, 0xffff0000_00000000n],
      [40, 100, 0xcafebabe, 0, 0xdeadbeef_cafebaben],
    ]);
  });
});

describe('transition navigation', () => {
  const list: ChangeList = [
    [5, 1],
    [10, 0],
    [20, 1],
  ];
  it('finds next/prev transitions around a time', () => {
    expect(nextChange(list, 0)).toBe(5);
    expect(nextChange(list, 5)).toBe(10);
    expect(nextChange(list, 20)).toBeNull();
    expect(prevChange(list, 20)).toBe(10);
    expect(prevChange(list, 21)).toBe(20);
    expect(prevChange(list, 5)).toBeNull();
    expect(prevChange([], 5)).toBeNull();
  });
});
