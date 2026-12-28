// A session reopens as it was saved: the same run length, and a view that was
// fitted to the whole run still shows the whole run.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = `module tb;
  reg clk = 0;
  always #5 clk = ~clk;
  initial #600 $finish;
endmodule
`;
const view = { x0: 0, pps: 1, yOff: 0, fit: true };
const session = {
  displayed: ['clk'],
  collapsed: [],
  radix: {},
  colors: {},
  order: {},
  markers: [],
  view,
  selected: null,
};

beforeAll(async () => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
  });
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, '..', 'index.html'), 'utf8');
  document.body.innerHTML = html
    .match(/<body>([\s\S]*)<\/body>/)![1]
    .replace(/<script[\s\S]*?<\/script>/, '');
  localStorage.setItem(
    'owaveform:session',
    JSON.stringify({ owaveform: 1, source, cycles: 400, session }),
  );
  await import('../src/main.js');
});

describe('a restored session', () => {
  it('runs for the cycles it was saved with, so this one reaches $finish', () => {
    expect((document.getElementById('cycles') as HTMLInputElement).value).toBe('400');
    expect(document.getElementById('status')!.textContent).toContain('$finish @ t=600');
  });

  it('fits a fitted view to this run, and saves the cycles again', () => {
    const saved = JSON.parse(localStorage.getItem('owaveform:session')!);
    expect(saved.cycles).toBe(400);
    expect(saved.session.view.fit).toBe(true);
    expect(saved.session.view.pps).not.toBe(1);
  });
});
