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

  it('simulates a hierarchical parameterized design from the UI', () => {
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
    // hierarchical names render as a tree: scope header + leaf name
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
    expect(full).toContain('u0.q');
  });

  it('opens a VCD document into the viewer (time axis)', () => {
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

  it('hides a signal, counts it, lists it again on request, and brings it back', () => {
    const rowNames = () =>
      [...document.querySelectorAll<HTMLElement>('.sigRow[data-sig]')].map((r) => r.dataset.sig);
    const chip = document.getElementById('hiddenChip') as HTMLButtonElement;
    const all = rowNames();
    expect(all.length).toBeGreaterThan(1);
    expect(chip.hidden).toBe(true);

    const victim = all[1]!;
    document.querySelector<HTMLElement>(`.sigRow[data-sig="${victim}"] .hide`)!.click();
    expect(rowNames()).toEqual(all.filter((n) => n !== victim));
    expect(chip.hidden).toBe(false);
    expect(chip.textContent).toBe('1 hidden');

    // a new run of the same design keeps it hidden
    document.getElementById('run')!.click();
    expect(rowNames()).toEqual(all.filter((n) => n !== victim));

    chip.click(); // list hidden ones, marked
    expect(rowNames()).toEqual(all);
    const row = document.querySelector<HTMLElement>(`.sigRow[data-sig="${victim}"]`)!;
    expect(row.classList.contains('isHidden')).toBe(true);
    row.querySelector<HTMLElement>('.hide')!.click(); // show it again
    expect(rowNames()).toEqual(all);
    expect(document.querySelector('.sigRow.isHidden')).toBeNull();
    expect(chip.hidden).toBe(true);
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
