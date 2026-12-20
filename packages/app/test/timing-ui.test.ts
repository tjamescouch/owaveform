// Headless e2e tests for Static Timing Analysis (STA) strip + picosecond
// Gate Timing (LUT4/FF propagation glitches & setup/hold X-injection) in @owaveform/app.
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

describe('app static timing & gate-delay simulation UI', () => {
  it('shows ECP5 LUT4/FF counts, fmax, critical path, and positive slack on boot without changing default RTL mode', () => {
    const timingBar = document.getElementById('timingBar')!;
    expect(timingBar.hidden).toBe(false);

    const resText = document.getElementById('staResources')!.textContent ?? '';
    expect(resText).toMatch(/\d+ LUT4 · 11 FF/);

    const fmaxEl = document.getElementById('staFmax')!;
    expect(fmaxEl.textContent).toMatch(/^fmax \d+\.\d MHz$/);
    expect(fmaxEl.classList.contains('ok')).toBe(true);

    const critText = document.getElementById('staCrit')!.textContent ?? '';
    expect(critText).toMatch(/^crit \d+\.\d+ ns \(.+ → .+\)$/);

    const slackEl = document.getElementById('staSlack')!;
    expect(slackEl.textContent).toMatch(/^slack \+\d+\.\d+ ns$/);
    expect(slackEl.classList.contains('ok')).toBe(true);

    // Default simulation stays in zero-delay RTL cycle mode
    expect(document.getElementById('gateModeBtn')!.getAttribute('aria-pressed')).toBe('false');
    expect(document.getElementById('gateStats')!.hidden).toBe(true);
    expect(document.getElementById('status')!.textContent).toMatch(/^top: \d+ sigs, 96 cyc/);
  });

  it('switches to picosecond gate-timing mode when GATE TIMING is clicked, surfacing combinational bounces with zero violations at 100 MHz', () => {
    const gateBtn = document.getElementById('gateModeBtn') as HTMLButtonElement;
    gateBtn.click();

    expect(gateBtn.getAttribute('aria-pressed')).toBe('true');
    const timing = (window as any).__owaveformGetLastTiming();
    expect(timing.gateTimingOn).toBe(true);
    expect(timing.timed).toBeTruthy();
    expect(timing.timed.violations).toHaveLength(0);
    expect(timing.timed.glitchTransitions).toBeGreaterThan(0);

    // Combinational `gray` bus exhibits staggered picosecond transitions between clock edges
    const sim = (window as any).__owaveformGetLastSim();
    const grayChanges = sim.changes.get('gray') as [number, number, number?][];
    expect(grayChanges.length).toBeGreaterThan(100);
    const nonEdgeSteps = grayChanges.filter(([t]) => t > 0 && t % 5000 !== 0);
    expect(nonEdgeSteps.length).toBeGreaterThan(0);

    const gateStats = document.getElementById('gateStats')!;
    expect(gateStats.hidden).toBe(false);
    expect(gateStats.textContent).toMatch(/\d+ bounces · setup\/hold OK/);
    expect(document.getElementById('status')!.className).toBe('ok');
  });

  it('flags negative setup slack, logs setup violations, and injects X onto violating registers when overclocked past fmax', () => {
    // Increase cycles to 140 so the 8-bit counter crosses 0x7F -> 0x80 (full 8-bit carry chain)
    const cyclesEl = document.getElementById('cycles') as HTMLInputElement;
    cyclesEl.value = '140';

    const timingBefore = (window as any).__owaveformGetLastTiming();
    const fmaxMhz: number = timingBefore.sta.fmaxMhz;
    const overclockMhz = Math.ceil(fmaxMhz + 80);

    const mhzInput = document.getElementById('timingMhz') as HTMLInputElement;
    mhzInput.value = String(overclockMhz);
    mhzInput.dispatchEvent(new window.Event('change'));

    // Both clock inputs (#timingMhz in bar and #clockMhz in More menu) stay synchronized
    expect((document.getElementById('clockMhz') as HTMLInputElement).value).toBe(
      String(overclockMhz),
    );

    const slackEl = document.getElementById('staSlack')!;
    expect(slackEl.classList.contains('bad')).toBe(true);
    expect(slackEl.textContent).toMatch(/^slack -/);

    const timingAfter = (window as any).__owaveformGetLastTiming();
    expect(timingAfter.timed.violations.length).toBeGreaterThan(0);
    expect(timingAfter.timed.violations[0].kind).toBe('setup');

    // Violating register receives non-zero xmask (`X` metastability rendered red in viewer)
    const countChanges = (timingAfter.timed.changes.get('count') ?? []) as [
      number,
      number,
      number?,
    ][];
    expect(countChanges.some(([, , x]) => (x ?? 0) !== 0)).toBe(true);

    expect(document.getElementById('gateStats')!.classList.contains('bad')).toBe(true);
    expect(document.getElementById('console')!.textContent).toContain('[SETUP @');
    expect(document.getElementById('status')!.className).toBe('err');
  });

  it('falls back cleanly to behavioral RTL simulation on unsynthesizable testbenches and restores RTL mode when toggled off', () => {
    const w = window as any;
    w.__owaveformSetSource(`module tb;
      reg a;
      initial begin
        a = 0;
        #5 a = 1;
        $display("tb ok");
        #5 $finish;
      end
    endmodule`);
    (document.getElementById('run') as HTMLButtonElement).click();

    // Gate Timing is still toggled on, so timingBar explains why behavioral sim ran
    expect(document.getElementById('timingBar')!.hidden).toBe(false);
    expect(document.getElementById('staResources')!.textContent).toContain(
      'Behavioral / testbench',
    );
    expect(document.getElementById('console')!.textContent).toContain('tb ok');
    expect(document.getElementById('status')!.className).toBe('ok');

    // Turning Gate Timing off on a behavioral testbench hides the timing bar completely
    w.__owaveformSetGateTiming(false, 100);
    expect(document.getElementById('timingBar')!.hidden).toBe(true);
  });
});
