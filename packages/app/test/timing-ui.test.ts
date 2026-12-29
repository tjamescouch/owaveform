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

    // Combinational `gray` moves once a clock (one LUT per bit, D32), a gate delay after the edge
    const sim = (window as any).__owaveformGetLastSim();
    const grayChanges = sim.changes.get('gray') as [number, number, number?][];
    expect(grayChanges.length).toBeGreaterThan(90);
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
    // just past fmax, so the longest path lands inside the setup window: the
    // simulator does not report data that arrives after the edge altogether
    const overclockMhz = Math.ceil(fmaxMhz + 10);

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
    const hit = timingAfter.timed.violations[0].target.replace(/\[.*/, '');
    const hitChanges = (timingAfter.timed.changes.get(hit) ?? []) as [number, number, number?][];
    expect(hitChanges.some(([, , x]) => (x ?? 0) !== 0)).toBe(true);

    expect(document.getElementById('gateStats')!.classList.contains('bad')).toBe(true);
    expect(document.getElementById('console')!.textContent).toContain('[SETUP @');
    expect(document.getElementById('status')!.className).toBe('err');
  });

  it('extracts a synthesizable DUT from a multi-file project testbench for STA and Gate Timing', () => {
    const w = window as any;
    w.__owaveformSetGateTiming(false, 100);
    w.__owaveformOpenProjectFiles(
      {
        'adder.v': `module adder4(input [3:0] a, input [3:0] b, output [3:0] y);
          assign y = a + b;
        endmodule`,
        'adder_tb.v': `module adder_tb;
          reg [3:0] a, b;
          wire [3:0] y;
          adder4 uut (.a(a), .b(b), .y(y));
          initial begin
            a = 4'd0; b = 4'd0;
            #10 a = 4'd7; b = 4'd1;
            #10 a = 4'd15; b = 4'd1;
            #10 $finish;
          end
        endmodule`,
      },
      'adder-proj',
    );

    // Selected root defaults to adder_tb, yet STA strip automatically shows uut's resources!
    expect(document.getElementById('timingBar')!.hidden).toBe(false);
    expect(document.getElementById('staResources')!.textContent).toMatch(/^uut: \d+ LUT4 · 0 FF$/);

    // Toggling Gate Timing runs picosecond gate simulation driven by adder_tb's stimulus
    w.__owaveformSetGateTiming(true, 100);
    const timing = w.__owaveformGetLastTiming();
    expect(timing.extractedDut).toEqual({ instName: 'uut', moduleName: 'adder4' });
    expect(timing.timed).toBeTruthy();
    expect(timing.timed.changes.has('uut.y')).toBe(true);
    expect(document.getElementById('status')!.textContent).toContain('adder_tb (uut): gate @');

    w.__owaveformSetGateTiming(false, 100);
    (document.getElementById('closeProject') as HTMLButtonElement).click();
  });

  it('falls back cleanly to behavioral RTL simulation on unsynthesizable testbenches and restores RTL mode when toggled off', () => {
    const w = window as any;
    w.__owaveformSetGateTiming(true, 100);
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

  it('renders full 64-bit [63:0] bus widths and 16-nibble hex values in WaveView across RTL and Gate Timing modes', () => {
    const w = window as any;
    w.__owaveformSetGateTiming(false, 100);
    w.__owaveformOpenProjectFiles(
      {
        'add64.v': `module add64(input [63:0] a, input [63:0] b, output [63:0] sum);
          assign sum = a + b;
        endmodule`,
        'add64_tb.v': `module add64_tb;
          reg [63:0] a, b;
          wire [63:0] sum;
          add64 uut (.a(a), .b(b), .sum(sum));
          initial begin
            a = 64'hdeadbeef_00000000;
            b = 64'h00000000_cafebabe;
            #10 $finish;
          end
        endmodule`,
      },
      'add64-proj',
    );

    // Newly opened project starts with 0 displayed signals until user selects uut.sum
    expect(document.querySelector('.sigRow[data-sig="uut.sum"]')).toBeNull();
    w.__owaveformAddSignals(['uut.sum']);

    const sumRowRtl = document.querySelector('.sigRow[data-sig="uut.sum"]')!;
    expect(sumRowRtl).toBeTruthy();
    expect(sumRowRtl.querySelector('.w')!.textContent).toBe('[63:0]');
    expect(sumRowRtl.querySelector('.val')!.textContent).toBe('deadbeefcafebabe');

    // Switch to picosecond Gate Timing: selected uut.sum stays displayed and settles to deadbeefcafebabe
    w.__owaveformSetGateTiming(true, 100);
    const sumRowGate = document.querySelector('.sigRow[data-sig="uut.sum"]')!;
    expect(sumRowGate).toBeTruthy();
    expect(sumRowGate.querySelector('.w')!.textContent).toBe('[63:0]');
    expect(sumRowGate.querySelector('.val')!.textContent).toBe('deadbeefcafebabe');

    w.__owaveformSetGateTiming(false, 100);
    (document.getElementById('closeProject') as HTMLButtonElement).click();
  });

  it('synthesizes and runs Gate Timing across multiple connected modules in a multi-file testbench project', () => {
    const w = window as any;
    w.__owaveformSetGateTiming(false, 100);
    w.__owaveformOpenProjectFiles(
      {
        'src/inc_stage.v': `module inc_stage(input clk, input rst, input [7:0] d, output reg [7:0] q);
          always @(posedge clk) if (rst) q <= 8'd0; else q <= d + 8'd3;
        endmodule`,
        'src/xor_stage.v': `module xor_stage(input clk, input rst, input [7:0] a, output reg [7:0] y);
          always @(posedge clk) if (rst) y <= 8'd0; else y <= a ^ 8'h5A;
        endmodule`,
        'tb/tb_chain.v': `module tb_chain;
          reg clk = 0, rst = 1;
          reg [7:0] x = 8'd10;
          wire [7:0] mid_w, out_w;
          inc_stage u_inc (.clk(clk), .rst(rst), .d(x), .q(mid_w));
          xor_stage u_xor (.clk(clk), .rst(rst), .a(mid_w), .y(out_w));
          always #5 clk = ~clk;
          initial begin
            #12 rst = 0;
            #30 $finish;
          end
        endmodule`,
      },
      'chain-proj',
    );

    expect(document.getElementById('timingBar')!.hidden).toBe(false);
    expect(document.getElementById('staResources')!.textContent).toMatch(
      /^u_inc\+u_xor: \d+ LUT4 · 16 FF · 4 CCU2C$/,
    );

    const synthSnap = w.__owaveformGetLastSynth();
    expect(synthSnap).toBeTruthy();
    expect(synthSnap.targetName).toBe('u_inc+u_xor');
    expect(JSON.parse(synthSnap.mappedJson).modules['u_inc+u_xor']).toBeTruthy();

    w.__owaveformAddSignals(['u_inc.q', 'u_xor.y']);
    w.__owaveformSetGateTiming(true, 100);
    const timing = w.__owaveformGetLastTiming();
    expect(timing.timed.changes.has('u_inc.q')).toBe(true);
    expect(timing.timed.changes.has('u_xor.y')).toBe(true);
    expect(document.querySelector('.sigRow[data-sig="u_xor.y"]')).toBeTruthy();

    w.__owaveformSetGateTiming(false, 100);
    (document.getElementById('closeProject') as HTMLButtonElement).click();
  });
});
