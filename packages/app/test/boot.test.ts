// Headless e2e boot test: runs the full app entry against jsdom + a THREE
// stub (aliased in vitest.config.ts). Catches integration breaks between
// grammar, kernel, wave-view and the shell without a browser.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

beforeAll(async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, '..', 'index.html'), 'utf8');
  const body = html.match(/<body>([\s\S]*)<\/body>/)![1].replace(/<script[\s\S]*?<\/script>/, '');
  document.body.innerHTML = body;
  await import('../src/main.js');
});

describe('app boot', () => {
  it('parses and simulates the demo design on load', () => {
    const status = document.getElementById('status')!;
    expect(status.className).toBe('ok');
    expect(status.textContent).toMatch(/^top: \d+ sigs, 96 cyc/);
  });

  it('shows no parse error', () => {
    expect(document.getElementById('parseErr')!.className).not.toContain('show');
  });

  it('builds the viewer DOM inside the wave pane', () => {
    expect(document.querySelector('#wavePane #canvasWrap canvas')).toBeTruthy();
    expect((document.getElementById('emptyMsg') as HTMLElement).style.display).toBe('none');
  });

  it('lists demo signals in the gutter with clk/rst first', () => {
    const rows = [...document.querySelectorAll('#gutterScroll .sigRow .nm')].map(
      (e) => e.textContent,
    );
    expect(rows.slice(0, 2)).toEqual(['clk', 'rst']);
    expect(rows).toContain('count');
    expect(rows).toContain('gray');
    expect(rows).toContain('pwm');
  });

  it('re-runs when RUN is clicked after editing the source', () => {
    const src = document.getElementById('src') as HTMLTextAreaElement;
    src.value = 'module tiny(input clk); reg q; always @(posedge clk) q <= ~q; endmodule';
    (document.getElementById('run') as HTMLButtonElement).click();
    const status = document.getElementById('status')!;
    expect(status.textContent).toMatch(/^tiny:/);
    const rows = [...document.querySelectorAll('#gutterScroll .sigRow .nm')].map(
      (e) => e.textContent,
    );
    expect(rows).toEqual(['clk', 'q']);
  });

  it('reports parse errors with a location instead of crashing', () => {
    const src = document.getElementById('src') as HTMLTextAreaElement;
    src.value = 'module broken(input clk);\n  !!!\nendmodule';
    (document.getElementById('run') as HTMLButtonElement).click();
    expect(document.getElementById('status')!.textContent).toBe('PARSE ERROR');
    expect(document.getElementById('parseErr')!.textContent).toMatch(/line 2/);
  });
});
