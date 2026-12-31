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

  it('opens the demo with its waves drawn, and Clear leaves the opt-in empty display', () => {
    expect(document.querySelector('#wavePane #canvasWrap canvas')).toBeTruthy();
    expect(document.getElementById('sigBrowser')!.hidden).toBe(false);
    expect(document.getElementById('gutter')!.hidden).toBe(false);
    expect((document.getElementById('emptyMsg') as HTMLElement).style.display).toBe('none');
    expect(document.getElementById('sigCountBadge')!.textContent).toBe('9/9');

    (document.getElementById('sigClearAll') as HTMLButtonElement).click();
    expect(document.querySelectorAll('#gutterScroll .sigRow')).toHaveLength(0);
    expect(document.getElementById('gutter')!.hidden).toBe(true);
    expect((document.getElementById('emptyMsg') as HTMLElement).style.display).toBe('flex');
    expect(document.getElementById('sigCountBadge')!.textContent).toBe('0/9');
  });

  it('lists demo signals in the signal browser with clk/rst first and adds selected signals to the display', () => {
    const catalogNames = [...document.querySelectorAll('#sigCatalogRows .catRow .catNm')].map(
      (e) => e.textContent,
    );
    expect(catalogNames.slice(0, 2)).toEqual(['clk', 'rst']);
    expect(catalogNames).toContain('count');
    expect(catalogNames).toContain('gray');
    expect(catalogNames).toContain('pwm');

    // Select individual signals to include in display
    (document.querySelector('#sigCatalogRows .catRow[data-sig="clk"]') as HTMLElement).click();
    (document.querySelector('#sigCatalogRows .catRow[data-sig="gray"]') as HTMLElement).click();
    expect(
      [...document.querySelectorAll('#gutterScroll .sigRow .nm')].map((e) => e.textContent),
    ).toEqual(['clk', 'gray']);
    expect(document.getElementById('gutter')!.hidden).toBe(false);
    expect((document.getElementById('emptyMsg') as HTMLElement).style.display).toBe('none');
    expect(document.getElementById('sigCountBadge')!.textContent).toBe('2/9');

    // Clear and "+ Add" includes all catalog signals in clk/rst-first order; Clear empties back to 0
    (document.getElementById('sigClearAll') as HTMLButtonElement).click();
    (document.getElementById('sigAddShown') as HTMLButtonElement).click();
    const rows = [...document.querySelectorAll('#gutterScroll .sigRow .nm')].map(
      (e) => e.textContent,
    );
    expect(rows.slice(0, 2)).toEqual(['clk', 'rst']);
    expect(rows).toContain('count');
    expect(rows).toContain('gray');
    expect(rows).toContain('pwm');

    (document.getElementById('sigClearAll') as HTMLButtonElement).click();
    expect(document.querySelectorAll('#gutterScroll .sigRow')).toHaveLength(0);
    expect(document.getElementById('sigCountBadge')!.textContent).toBe('0/9');
  });

  it('opens a built-in example with its waves drawn', () => {
    const pick = document.getElementById('examples') as HTMLSelectElement;
    for (let i = 0; i < pick.options.length - 1; i++) {
      pick.value = String(i);
      pick.dispatchEvent(new Event('change'));
      expect(document.getElementById('status')!.className).not.toBe('');
      expect(document.querySelectorAll('#gutterScroll .sigRow').length).toBeGreaterThan(0);
    }
    (document.getElementById('sigClearAll') as HTMLButtonElement).click();
  });

  it('re-runs when RUN is clicked after editing the source while keeping selected signals', () => {
    (document.querySelector('#sigCatalogRows .catRow[data-sig="clk"]') as HTMLElement).click();
    const src = document.getElementById('src') as HTMLTextAreaElement;
    src.value = 'module tiny(input clk); reg q; always @(posedge clk) q <= ~q; endmodule';
    (document.getElementById('run') as HTMLButtonElement).click();
    const status = document.getElementById('status')!;
    expect(status.textContent).toMatch(/^tiny:/);
    expect(
      [...document.querySelectorAll('#gutterScroll .sigRow .nm')].map((e) => e.textContent),
    ).toEqual(['clk']);
    (document.querySelector('#sigCatalogRows .catRow[data-sig="q"]') as HTMLElement).click();
    const rows = [...document.querySelectorAll('#gutterScroll .sigRow .nm')].map(
      (e) => e.textContent,
    );
    expect(rows).toEqual(['clk', 'q']);
  });

  it('shows $display output from a testbench in the console pane', () => {
    const src = document.getElementById('src') as HTMLTextAreaElement;
    src.value = `module tb;
      reg [7:0] x;
      initial begin
        x = 8'd5;
        $display("x=%0d", x);
        #3 $finish;
      end
    endmodule`;
    (document.getElementById('run') as HTMLButtonElement).click();
    const consoleEl = document.getElementById('console')!;
    expect(consoleEl.className).toBe('show');
    expect(consoleEl.textContent).toContain('x=5');
  });

  it('simulates a hierarchical parameterized design and lets users add a submodule scope from the hierarchy tree', () => {
    const src = document.getElementById('src') as HTMLTextAreaElement;
    src.value = `module stage #(parameter W = 4) (input clk, input [W-1:0] d, output reg [W-1:0] q);
        always @(posedge clk) q <= d;
      endmodule
      module top(input clk, input rst);
        reg [3:0] x;
        wire [3:0] y;
        stage u0 (.clk(clk), .d(x), .q(y));
        always @(posedge clk or posedge rst)
          if (rst) x <= 0; else x <= x + 1;
      endmodule`;
    (document.getElementById('run') as HTMLButtonElement).click();
    expect(document.getElementById('status')!.className).toBe('ok');
    (document.getElementById('sigClearAll') as HTMLButtonElement).click();
    expect(document.querySelectorAll('#gutterScroll .sigRow')).toHaveLength(0);
    const u0Add = document.querySelector(
      '#scopeTree .scopeItem[data-scope="u0"] .scAdd',
    ) as HTMLButtonElement;
    expect(u0Add).toBeTruthy();
    u0Add.click();

    const scopes = [...document.querySelectorAll('#gutterScroll .scopeRow .nm')].map(
      (e) => e.textContent,
    );
    expect(scopes).toContain('u0');
    const leaves = [...document.querySelectorAll('#gutterScroll .sigRow[data-sig] .nm')].map(
      (e) => e.textContent,
    );
    expect(leaves).toContain('q');
    const full = [...document.querySelectorAll('#gutterScroll .sigRow[data-sig]')].map(
      (e) => (e as HTMLElement).dataset.sig,
    );
    expect(full).toEqual(['u0.clk', 'u0.d', 'u0.q']);
  });

  it('opens a VCD document with an initially empty display and adds chosen VCD signals', () => {
    const vcd = `$timescale 1ns $end
$scope module tb $end
$var wire 1 ! clk $end
$var wire 8 " count [7:0] $end
$upscope $end
$enddefinitions $end
#0
0!
b0 "
#5
1!
b101 "
#9
`;
    (window as any).__owaveformOpenVcdText('test.vcd', vcd);
    const status = document.getElementById('status')!;
    expect(status.textContent).toContain('test.vcd: 2 sigs, 9 ticks @ 1ns');
    expect(status.className).toBe('ok');
    expect(document.querySelectorAll('#gutterScroll .sigRow')).toHaveLength(0);
    expect(document.getElementById('sigCountBadge')!.textContent).toBe('0/2');

    (document.getElementById('sigAddShown') as HTMLButtonElement).click();
    const rows = [...document.querySelectorAll('#gutterScroll .sigRow[data-sig]')].map(
      (e) => (e as HTMLElement).dataset.sig,
    );
    expect(rows).toEqual(['tb.clk', 'tb.count']);
    const scopes = [...document.querySelectorAll('#gutterScroll .scopeRow .nm')].map(
      (e) => e.textContent,
    );
    expect(scopes).toEqual(['tb']);
    expect(document.getElementById('tCursor')!.textContent).toBe('—');
  });

  it('reports parse errors with a location instead of crashing', () => {
    const src = document.getElementById('src') as HTMLTextAreaElement;
    src.value = 'module broken(input clk);\n  !!!\nendmodule';
    (document.getElementById('run') as HTMLButtonElement).click();
    expect(document.getElementById('status')!.textContent).toBe('PARSE ERROR');
    expect(document.getElementById('parseErr')!.textContent).toMatch(/line 2/);
  });
  it('shows the code pane on an error and the waveform on a good run (phones)', () => {
    const src = document.getElementById('src') as HTMLTextAreaElement;
    const run = document.getElementById('run') as HTMLButtonElement;
    src.value = 'module broken(';
    run.click();
    expect(document.body.dataset.view).toBe('code');
    src.value = 'module tiny(input clk); reg q; always @(posedge clk) q <= ~q; endmodule';
    run.click();
    expect(document.body.dataset.view).toBe('wave');
    (document.querySelector('#tabs [data-view=code]') as HTMLElement).click();
    expect(document.body.dataset.view).toBe('code');
    (document.querySelector('#tabs [data-view=wave]') as HTMLElement).click();
  });

  it('defaults to zoom selection drag mode and WAVE tab, with CODE and SPLIT tabs', () => {
    expect(
      document.querySelector('#dragMode button[data-mode=zoom]')!.classList.contains('on'),
    ).toBe(true);
    expect(
      document.querySelector('#dragMode button[data-mode=pan]')!.classList.contains('on'),
    ).toBe(false);
    (document.querySelector('#tabs [data-view=split]') as HTMLElement).click();
    expect(document.body.dataset.view).toBe('split');
    (document.querySelector('#tabs [data-view=wave]') as HTMLElement).click();
    expect(document.body.dataset.view).toBe('wave');
  });

  it('focus hides everything but the waveform, and the code tab ends it', () => {
    const button = document.querySelector('[data-do=focus]') as HTMLElement;
    const overlay = () => document.getElementById('waveBody')!.classList.contains('overlay');
    button.click();
    expect(document.body.classList.contains('focus')).toBe(true);
    expect(overlay()).toBe(true);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    button.click();
    expect(document.body.classList.contains('focus') || overlay()).toBe(false);
    button.click();
    (document.querySelector('#tabs [data-view=code]') as HTMLElement).click();
    expect(document.body.classList.contains('focus') || overlay()).toBe(false);
  });

  it('closes the menu once something in it was used', () => {
    const more = document.getElementById('more')!;
    const menu = document.getElementById('menuBtn')!;
    menu.click();
    expect(more.classList.contains('open')).toBe(true);
    document.getElementById('fit')!.click();
    expect(more.classList.contains('open')).toBe(false);
    expect(menu.getAttribute('aria-expanded')).toBe('false');
  });

  it('groups import and secondary actions under mutually exclusive IMPORT and More menus', () => {
    const importBtn = document.getElementById('importBtn')!;
    const importMenu = document.getElementById('importMenu')!;
    const menuBtn = document.getElementById('menuBtn')!;
    const more = document.getElementById('more')!;

    // Top-level header keeps only view tabs, IMPORT, RUN, and More
    expect(importMenu.querySelector('#openFolder')).toBeTruthy();
    expect(importMenu.querySelector('#openVcd')).toBeTruthy();
    expect(importMenu.querySelector('#examples')).toBeTruthy();
    expect(more.querySelector('#share')).toBeTruthy();
    expect(more.querySelector('#saveSession')).toBeTruthy();
    expect(more.querySelector('#exportVerilog')).toBeTruthy();
    expect(more.querySelector('#exportJson')).toBeTruthy();
    expect(more.querySelector('#fit')).toBeTruthy();
    expect(more.querySelector('#cycles')).toBeTruthy();

    // Opening IMPORT opens #importMenu; opening More closes #importMenu
    importBtn.click();
    expect(importMenu.classList.contains('open')).toBe(true);
    expect(importBtn.getAttribute('aria-expanded')).toBe('true');

    menuBtn.click();
    expect(importMenu.classList.contains('open')).toBe(false);
    expect(importBtn.getAttribute('aria-expanded')).toBe('false');
    expect(more.classList.contains('open')).toBe(true);

    // Escape dismisses open menus
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(more.classList.contains('open')).toBe(false);
    expect(menuBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('selects signals from the Signal Browser, removes one from the display, and brings it back', () => {
    const rowNames = () =>
      [...document.querySelectorAll<HTMLElement>('#gutterScroll .sigRow[data-sig]')].map(
        (r) => r.dataset.sig,
      );
    (document.getElementById('sigClearAll') as HTMLButtonElement).click();
    expect(rowNames()).toEqual([]);

    // Pick signals from the Signal Browser to display
    (document.getElementById('sigAddShown') as HTMLButtonElement).click();
    const all = rowNames();
    expect(all.length).toBeGreaterThan(1);

    const victim = all[1]!;
    document
      .querySelector<HTMLElement>(`#gutterScroll .sigRow[data-sig="${victim}"] .sigRm`)!
      .click();
    expect(rowNames()).toEqual(all.filter((n) => n !== victim));

    // A new run of the same design preserves the selected display set
    document.getElementById('run')!.click();
    expect(rowNames()).toEqual(all.filter((n) => n !== victim));

    // Re-selecting from the Signal Browser brings it back
    document.querySelector<HTMLElement>(`#sigCatalogRows .catRow[data-sig="${victim}"]`)!.click();
    expect(rowNames()).toContain(victim);
  });

  it('runs past the old 4,000-cycle limit, and clamps at the new one', () => {
    const cycles = document.getElementById('cycles') as HTMLInputElement;
    const status = document.getElementById('status')!;
    const before = cycles.value;
    expect(cycles.max).toBe('100000');

    cycles.value = '20000';
    cycles.dispatchEvent(new Event('change'));
    expect(status.textContent).toContain('20000 cyc');

    // asking for more than the limit runs the limit, and says so
    cycles.value = '5000000';
    cycles.dispatchEvent(new Event('change'));
    expect(status.textContent).toContain('100000 cyc');
    expect(cycles.value).toBe('100000');

    cycles.value = before;
    cycles.dispatchEvent(new Event('change'));
  });

  it('lists the examples as menu items, and a click loads one and closes the menu', () => {
    const importBtn = document.getElementById('importBtn')!;
    const importMenu = document.getElementById('importMenu')!;
    const items = importMenu.querySelectorAll<HTMLElement>('#exampleList [role=menuitem]');
    const options = importMenu.querySelectorAll('#examples option[value]:not([value=""])');
    expect(items.length).toBeGreaterThan(0);
    expect(items.length).toBe(options.length);
    // the select is the loader, not something to look at
    expect((document.getElementById('examples') as HTMLSelectElement).hidden).toBe(true);

    importBtn.click();
    expect(importMenu.classList.contains('open')).toBe(true);
    const status = document.getElementById('status')!;
    status.textContent = '';
    items[items.length - 1].click();
    expect(importMenu.classList.contains('open')).toBe(false);
    expect(status.textContent).not.toBe(''); // it ran
  });

  // LAST: this one replaces the loaded design, so it runs after
  // every demo-inspecting test
  it('follows a share link into the open tab (hashchange reloads #src=)', async () => {
    const { compressToEncodedURIComponent } = await import('lz-string');
    const other = 'module other_top; initial begin $display("hi"); $finish; end endmodule';
    location.hash = '#src=' + compressToEncodedURIComponent(other);
    window.dispatchEvent(new window.Event('hashchange'));
    await new Promise((r) => setTimeout(r, 0));
    const status = document.getElementById('status')!;
    expect(status.textContent).toMatch(/^other_top/);
  });
});
