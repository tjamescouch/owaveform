/*
 * pnpm bench — performance budgets (working agreement 5 & G1.5).
 *
 * project (G1.5): 50 modules and >=3,000 signals load, preprocess, parse,
 *                 elaborate, and initialize in under 1,000ms locally
 *                 (2,500ms on shared CI virtual machines).
 * sim:            demo design cycles/second, compiled and interpreted.
 * geom:           visible-window LOD geometry rebuild over 1M transitions /
 *                 500 signals (Phase 3 budget) at three zoom levels; worst-case
 *                 full rebuild under one 16ms 60fps frame locally (40ms on CI).
 */
import { parse } from '@owaveform/grammar';
import { elaborate, Kernel, simulate } from '@owaveform/kernel';
import { compileProject } from '../../../packages/project/src/index.js';
import { bitLaneGeom, busLaneGeom, type ChangeList } from '@owaveform/wave-view';
import { makeLargeProject } from './project-fixture.js';

const IS_CI = Boolean(process.env.CI);
const CI_FACTOR = IS_CI ? 2.5 : 1;

const PROJECT_BUDGET_MS = Math.round(1000 * CI_FACTOR);
const GEOM_BUDGET_MS = Math.round(16 * CI_FACTOR);

function time(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// ---- G1.5: 50-module / >=3,000-signal project load & elaborate budget ----
// Measure cold first (before any grammar/kernel warmup!) so cold-start
// regressions cannot hide behind V8 JIT warmup, then measure warm median.
const largeProject = makeLargeProject();
let compiledProj!: ReturnType<typeof compileProject>;
const coldLoadElabMs = time(() => {
  compiledProj = compileProject(largeProject);
  const k = new Kernel(compiledProj.design);
  k.runTimeStep();
});

if (compiledProj.modules.size < 50 || compiledProj.design.signals.size < 3000) {
  console.error(
    `INVALID FIXTURE: expected >=50 modules and >=3000 signals, got ${compiledProj.modules.size} modules and ${compiledProj.design.signals.size} signals`,
  );
  process.exitCode = 1;
}

const warmSamples: number[] = [];
for (let i = 0; i < 5; i++) {
  warmSamples.push(
    time(() => {
      const c = compileProject(largeProject);
      const k = new Kernel(c.design);
      k.runTimeStep();
    }),
  );
}
const warmLoadElabMs = median(warmSamples);

console.log(
  `project 50m/3k-sigs (${compiledProj.modules.size} mods, ${compiledProj.design.signals.size.toLocaleString()} sigs): cold ${coldLoadElabMs.toFixed(1)}ms, warm ${warmLoadElabMs.toFixed(1)}ms  [budget ${PROJECT_BUDGET_MS}ms${IS_CI ? ' CI' : ''}]`,
);
if (coldLoadElabMs > PROJECT_BUDGET_MS || warmLoadElabMs > PROJECT_BUDGET_MS) {
  console.error(
    `BUDGET EXCEEDED: 50-module / 3,000-signal load+elaborate (cold ${coldLoadElabMs.toFixed(1)}ms, warm ${warmLoadElabMs.toFixed(1)}ms) > ${PROJECT_BUDGET_MS}ms budget`,
  );
  process.exitCode = 1;
}

// ---- sim throughput ----
const DEMO = `
module top(input clk, input rst, input [3:0] duty);
  reg  [7:0] count;
  reg  [1:0] state;
  reg        pwm;
  wire       tick = (count[3:0] == 4'hF);
  wire [7:0] gray = count ^ (count >> 1);
  wire [1:0] next = tick ? state + 2'd1 : state;
  always @(posedge clk or posedge rst) begin
    if (rst) count <= 8'h00; else count <= count + 8'd1;
  end
  always @(posedge clk or posedge rst) begin
    if (rst) state <= 2'b00; else state <= next;
  end
  always @(posedge clk) pwm <= (count[3:0] < duty);
endmodule`;

const CYCLES = 20_000;
for (const mode of ['compiled', 'interpreted'] as const) {
  const design = elaborate(parse(DEMO));
  // warmup
  simulate(elaborate(parse(DEMO)), { cycles: 1000, interpret: mode === 'interpreted' });
  const ms = time(() => simulate(design, { cycles: CYCLES, interpret: mode === 'interpreted' }));
  const cps = Math.round((CYCLES / ms) * 1000);
  console.log(
    `sim ${mode.padEnd(11)} ${CYCLES} cycles in ${ms.toFixed(1)}ms  = ${cps.toLocaleString()} cycles/s`,
  );
}

// ---- viewer geometry ----
const SIGNALS = 500;
const TRANSITIONS = 2000; // 1M total
const STEPS = 1_000_000;
const lists: ChangeList[] = [];
let rngState = 12345;
const rng = () => {
  rngState = (rngState * 1664525 + 1013904223) >>> 0;
  return rngState / 4294967296;
};
for (let s = 0; s < SIGNALS; s++) {
  const list: ChangeList = [];
  let t = 0;
  for (let i = 0; i < TRANSITIONS; i++) {
    t += 1 + Math.floor(rng() * ((2 * STEPS) / TRANSITIONS));
    if (t >= STEPS) break;
    list.push([t, Math.floor(rng() * 0xffff)]);
  }
  lists.push(list);
}
const totalTransitions = lists.reduce((a, l) => a + l.length, 0);

const AMP = 0.62;
const W = 1400; // px

// Warm up V8 on both geometry builders once so the first zoom tier measures
// steady-state frame rebuild cost rather than one-shot JIT compilation.
bitLaneGeom(lists[1], 0, 1000, 1, AMP);
busLaneGeom(lists[0], 0, 1000, 1, AMP, 34);

for (const [label, viewW] of [
  ['fit (1M steps)', STEPS],
  ['mid zoom (10k steps)', 10_000],
  ['deep zoom (200 steps)', 200],
] as const) {
  const colW = viewW / W;
  // worst case: every lane rebuilt (500 lanes, no virtualization credit)
  const t0 = STEPS / 3;
  const samples = [0, 1, 2].map(() =>
    time(() => {
      for (let s = 0; s < SIGNALS; s++) {
        if (s % 2) bitLaneGeom(lists[s], t0, t0 + viewW, colW, AMP);
        else busLaneGeom(lists[s], t0, t0 + viewW, colW, AMP, 34 * colW);
      }
    }),
  );
  const ms = median(samples);
  console.log(
    `geom ${label.padEnd(22)} ${SIGNALS} lanes over ${totalTransitions.toLocaleString()} transitions: ${ms.toFixed(1)}ms  [budget ${GEOM_BUDGET_MS}ms${IS_CI ? ' CI' : ''}]`,
  );
  if (ms > GEOM_BUDGET_MS) {
    console.error(
      `BUDGET EXCEEDED: ${label} rebuild ${ms.toFixed(1)}ms > ${GEOM_BUDGET_MS}ms frame budget`,
    );
    process.exitCode = 1;
  }
}
console.log('bench done' + (process.exitCode ? ' — OVER BUDGET' : ' — within budget'));
