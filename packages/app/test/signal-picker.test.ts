// Unit & DOM integration tests for WaveView's opt-in Signal Browser on large
// multi-module hierarchies (3,000+ signals): verifies zero signals are loaded
// into the waveform display by default, virtualized catalog DOM windowing,
// scope tree selection, wildcard search, individual/bulk add & remove, and
// WaveSession persistence.
import { describe, it, expect } from 'vitest';
import { WaveView, type WaveData, type WaveSignal } from '@owaveform/wave-view';

function makeLargeSignalCatalog(
  moduleCount = 50,
  sigsPerModule = 64,
): {
  data: WaveData;
  sigs: WaveSignal[];
} {
  const sigs: WaveSignal[] = [
    { name: 'clk', width: 1, isClk: true },
    { name: 'rst', width: 1, isClk: false },
    { name: 'top_status', width: 8, isClk: false },
  ];
  const changes = new Map<string, [number, number][]>();
  changes.set('clk', [
    [0, 0],
    [1, 1],
    [2, 0],
    [3, 1],
  ]);
  changes.set('rst', [
    [0, 1],
    [2, 0],
  ]);
  changes.set('top_status', [
    [0, 0],
    [2, 0x42],
  ]);

  for (let m = 0; m < moduleCount; m++) {
    for (let s = 0; s < sigsPerModule; s++) {
      const name = `u_mod${m}.r_${s}`;
      const width = s % 4 === 0 ? 16 : 1;
      sigs.push({ name, width, isClk: false });
      changes.set(name, [
        [0, 0],
        [2, (m * 100 + s) & (width === 1 ? 1 : 0xffff)],
      ]);
    }
  }
  return { data: { changes, steps: 16, timeAxis: 'cycles' }, sigs };
}

describe('WaveView opt-in Signal Browser for large multi-module projects', () => {
  it('loads 0 signals into the display by default on a 3,200+ signal hierarchy and virtualizes the signal catalog DOM', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    try {
      const view = new WaveView(host);
      const { data, sigs } = makeLargeSignalCatalog(50, 64);
      expect(sigs.length).toBe(3203);

      view.setData(data, sigs, { resetDisplayed: true });

      // 1. Display starts completely empty (opt-in, not hide-after-loading)
      expect(view.getDisplayedSignals()).toEqual([]);
      expect(view.getCatalogSignals()).toHaveLength(3203);
      expect(host.querySelectorAll('#gutterScroll .sigRow')).toHaveLength(0);
      expect((host.querySelector('#gutter') as HTMLElement).hidden).toBe(true);
      expect(host.querySelector('#sigCountBadge')!.textContent).toBe('0/3203');

      // 2. Large hierarchy defaults catalog view to top-level scope (3 signals),
      //    and even switching to "All scopes" (3,203 signals) virtualizes DOM rows!
      expect(host.querySelectorAll('#sigCatalogRows .catRow')).toHaveLength(3);
      const allScopeRow = host.querySelector(
        '#scopeTree .scopeItem[data-scope="*"]',
      ) as HTMLElement;
      expect(allScopeRow).toBeTruthy();
      allScopeRow.click();

      const renderedCatalogRows = host.querySelectorAll('#sigCatalogRows .catRow').length;
      expect(renderedCatalogRows).toBeGreaterThan(10);
      expect(renderedCatalogRows).toBeLessThan(60); // Virtualized window, NOT 3,203 DOM nodes!

      // 3. Wildcard search across all 3,203 signals finds exact matches across modules
      const searchInput = host.querySelector('#sigCatalogFilter') as HTMLInputElement;
      searchInput.value = 'u_mod42.*_8';
      searchInput.dispatchEvent(new window.Event('input'));
      const matched = [...host.querySelectorAll('#sigCatalogRows .catRow')].map(
        (el) => (el as HTMLElement).dataset.sig,
      );
      expect(matched).toEqual(['u_mod42.r_8']);

      // 4. Clicking matched row adds ONLY that signal to the waveform display
      (
        host.querySelector('#sigCatalogRows .catRow[data-sig="u_mod42.r_8"]') as HTMLElement
      ).click();
      expect(view.getDisplayedSignals().map((s) => s.name)).toEqual(['u_mod42.r_8']);
      expect((host.querySelector('#gutter') as HTMLElement).hidden).toBe(false);
      expect(host.querySelector('#sigCountBadge')!.textContent).toBe('1/3203');
      const dispVal = host.querySelector(
        '#gutterScroll .sigRow[data-sig="u_mod42.r_8"] .val',
      )!.textContent;
      expect(dispVal).toBe((4208).toString(16).padStart(4, '0'));

      // 5. Empty-state "+ Add top signals" or addTopSignals adds only the 3 root signals
      view.addTopSignals();
      expect(view.getDisplayedSignals().map((s) => s.name)).toEqual([
        'u_mod42.r_8',
        'clk',
        'rst',
        'top_status',
      ]);

      // 6. Removing via gutter × button drops just that signal
      const rmBtn = host.querySelector(
        '#gutterScroll .sigRow[data-sig="rst"] .sigRm',
      ) as HTMLButtonElement;
      rmBtn.click();
      expect(view.getDisplayedSignals().map((s) => s.name)).toEqual([
        'u_mod42.r_8',
        'clk',
        'top_status',
      ]);

      // 7. WaveSession round-trips the opt-in displayed signal list
      const saved = view.getSession();
      expect(saved.displayed).toEqual(['u_mod42.r_8', 'clk', 'top_status']);

      view.clearSignals();
      expect(view.getDisplayedSignals()).toEqual([]);

      view.setSession(saved);
      expect(view.getDisplayedSignals().map((s) => s.name)).toEqual([
        'u_mod42.r_8',
        'clk',
        'top_status',
      ]);
    } finally {
      host.remove();
    }
  });
});
