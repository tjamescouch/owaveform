// Headless e2e tests for ?vcd=<url> and #vcd=<url> zero-friction remote VCD loading.
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SAMPLE_SILICON_VCD = `$date today $end
$version iCESugar-Pro ECP5 annealer4 UART capture $end
$timescale 40ns $end
$scope module silicon_annealer4 $end
$var wire 1 ! clk $end
$var wire 9 " step [8:0] $end
$var wire 16 # chance [15:0] $end
$var wire 8 $ energy [7:0] $end
$var wire 16 % spins [15:0] $end
$var wire 1 & spin_00 $end
$upscope $end
$enddefinitions $end
#0
1!
b000000000 "
b0000000000000000 #
b00000010 $
b1000011000110111 %
1&
#1
0!
#2
1!
b000000001 "
b0110011010111100 #
b11101010 $
b1000011010010010 %
0&
#3
0!
`;

const SILICON_URL =
  'https://raw.githubusercontent.com/tjamescouch/sel2rtl/main/boards/icesugar-pro/annealer/silicon_capture.vcd';

beforeAll(async () => {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === SILICON_URL || url.startsWith('http://localhost:8080/')) {
      return new Response(SAMPLE_SILICON_VCD, { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);

  window.history.replaceState(null, '', `/?vcd=${encodeURIComponent(SILICON_URL)}`);

  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, '..', 'index.html'), 'utf8');
  const body = html.match(/<body>([\s\S]*)<\/body>/)![1].replace(/<script[\s\S]*?<\/script>/, '');
  document.body.innerHTML = body;
  await import('../src/main.js');
  await new Promise((r) => setTimeout(r, 20));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('one-click ?vcd=<url> and #vcd=<url> remote VCD loading', () => {
  it('fetches ?vcd=<https-url> on boot, selects and fits all signals in Wave view, and sets signed energy radix', () => {
    const status = document.getElementById('status')!;
    expect(status.className).toBe('ok');
    expect(status.textContent).toContain('loaded silicon_capture.vcd');
    expect(document.body.dataset.view).toBe('wave');

    const displayed = [
      ...document.querySelectorAll<HTMLElement>('#gutterScroll .sigRow[data-sig]'),
    ].map((r) => r.dataset.sig);
    expect(displayed).toEqual([
      'silicon_annealer4.clk',
      'silicon_annealer4.step',
      'silicon_annealer4.chance',
      'silicon_annealer4.energy',
      'silicon_annealer4.spins',
      'silicon_annealer4.spin_00',
    ]);

    const waveView = (window as any).__owaveformWaveView;
    const session = waveView.getSession();
    expect(session.view.fit).toBe(true);
    expect(session.radix['silicon_annealer4.energy']).toBe('signed');
  });

  it('hot-loads #vcd=<url>&signed=step on hashchange and allows localhost HTTP in dev', async () => {
    location.hash = `#vcd=${encodeURIComponent('http://localhost:8080/local_trace.vcd')}&signed=step`;
    window.dispatchEvent(new window.Event('hashchange'));
    await new Promise((r) => setTimeout(r, 20));

    const status = document.getElementById('status')!;
    expect(status.className).toBe('ok');
    expect(status.textContent).toContain('loaded local_trace.vcd');
    const session = (window as any).__owaveformWaveView.getSession();
    expect(session.radix['silicon_annealer4.step']).toBe('signed');
  });

  it('rejects non-https / non-localhost URL schemes cleanly with LOAD ERROR', async () => {
    await (window as any).__owaveformLoadRemoteVcd('javascript:alert(1)');
    expect(document.getElementById('status')!.textContent).toBe('LOAD ERROR');
    expect(document.getElementById('parseErr')!.textContent).toMatch(/blocked \?vcd= URL scheme/i);

    await (window as any).__owaveformLoadRemoteVcd('http://evil.example.com/trace.vcd');
    expect(document.getElementById('status')!.textContent).toBe('LOAD ERROR');
    expect(document.getElementById('parseErr')!.textContent).toMatch(
      /only https:\/\/ or http:\/\/localhost allowed/i,
    );
  });

  it('reports HTTP 404 fetch failures cleanly with LOAD ERROR', async () => {
    await (window as any).__owaveformLoadRemoteVcd('https://example.com/missing.vcd');
    expect(document.getElementById('status')!.textContent).toBe('LOAD ERROR');
    expect(document.getElementById('parseErr')!.textContent).toMatch(/HTTP 404/);
  });
});
