import { describe, it, expect } from 'vitest';
import { rows, visibleSignals, type SignalDef } from '../src/tree.js';

const sig = (name: string): SignalDef => ({ name, width: 1, isClk: false });
const SIGS = [sig('clk'), sig('rst'), sig('dut.a'), sig('dut.b'), sig('dut.s0.q'), sig('dut.s1.q')];

const names = (r: ReturnType<typeof rows>) =>
  r.map((x) => (x.kind === 'scope' ? `[${x.path}]` : x.sig.name));

describe('tree rows', () => {
  it('gives a hidden signal no row, and a scope with nothing left no header', () => {
    const hidden = new Set(['rst', 'dut.s0.q']);
    const r = rows(SIGS, { collapsed: new Set(), filter: '', hidden });
    expect(names(r)).toEqual(['clk', '[dut]', 'dut.a', 'dut.b', '[dut.s1]', 'dut.s1.q']);
    expect(visibleSignals(r).map((x) => x.name)).not.toContain('rst');
    // a filter does not bring it back
    expect(names(rows(SIGS, { collapsed: new Set(), filter: 'rst', hidden }))).toEqual([]);
  });

  it('lists hidden signals, marked, when asked to show them', () => {
    const hidden = new Set(['rst', 'dut.s0.q']);
    const r = rows(SIGS, { collapsed: new Set(), filter: '', hidden, showHidden: true });
    expect(names(r)).toEqual(names(rows(SIGS, { collapsed: new Set(), filter: '' })));
    const marked = r.filter((x) => x.kind === 'signal' && x.hidden).map((x) => names([x])[0]);
    expect(marked).toEqual(['rst', 'dut.s0.q']);
  });

  it('builds scope headers from dotted names in order', () => {
    const r = rows(SIGS, { collapsed: new Set(), filter: '' });
    expect(names(r)).toEqual([
      'clk',
      'rst',
      '[dut]',
      'dut.a',
      'dut.b',
      '[dut.s0]',
      'dut.s0.q',
      '[dut.s1]',
      'dut.s1.q',
    ]);
    expect(r.find((x) => x.kind === 'scope' && x.path === 'dut.s0')!.depth).toBe(1);
  });

  it('collapses scopes to a single header row', () => {
    const r = rows(SIGS, { collapsed: new Set(['dut']), filter: '' });
    expect(names(r)).toEqual(['clk', 'rst', '[dut]']);
    const r2 = rows(SIGS, { collapsed: new Set(['dut.s0']), filter: '' });
    expect(names(r2)).toEqual([
      'clk',
      'rst',
      '[dut]',
      'dut.a',
      'dut.b',
      '[dut.s0]',
      '[dut.s1]',
      'dut.s1.q',
    ]);
  });

  it('filters by substring, pruning empty scopes and ignoring collapse', () => {
    const r = rows(SIGS, { collapsed: new Set(['dut']), filter: 'q' });
    expect(names(r)).toEqual(['[dut]', '[dut.s0]', 'dut.s0.q', '[dut.s1]', 'dut.s1.q']);
    expect(rows(SIGS, { collapsed: new Set(), filter: 'zzz' })).toEqual([]);
  });

  it('applies manual ordering within a scope', () => {
    const order = new Map([
      ['dut.b', 0],
      ['dut.a', 1],
    ]);
    const r = rows(SIGS, { collapsed: new Set(), filter: '', order });
    const idx = (n: string) => names(r).indexOf(n);
    expect(idx('dut.b')).toBeLessThan(idx('dut.a'));
  });

  it('lists visible signals in lane order', () => {
    const r = rows(SIGS, { collapsed: new Set(['dut.s1']), filter: '' });
    expect(visibleSignals(r).map((s) => s.name)).toEqual([
      'clk',
      'rst',
      'dut.a',
      'dut.b',
      'dut.s0.q',
    ]);
  });
});
