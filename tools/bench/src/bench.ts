/*
 * pnpm bench — performance budgets (working agreement 5).
 *
 * sim: demo design cycles/second, compiled and interpreted.
 * geom: visible-window LOD geometry rebuild over 1M transitions / 500 signals
 *       (the plan's Phase 3 budget) at three zoom levels; the budget is a
 *       worst-case full rebuild well under one 60fps frame.
 */
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { bitLaneGeom, busLaneGeom, type ChangeList } from '@owaveform/wave-view';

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

function time(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

// ---- sim throughput ----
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
for (const [label, viewW] of [
  ['fit (1M steps)', STEPS],
  ['mid zoom (10k steps)', 10_000],
  ['deep zoom (200 steps)', 200],
] as const) {
  const colW = viewW / W;
  // worst case: every lane rebuilt (500 lanes, no virtualization credit)
  const t0 = STEPS / 3;
  const ms = time(() => {
    for (let s = 0; s < SIGNALS; s++) {
      if (s % 2) bitLaneGeom(lists[s], t0, t0 + viewW, colW, AMP);
      else busLaneGeom(lists[s], t0, t0 + viewW, colW, AMP, 34 * colW);
    }
  });
  console.log(
    `geom ${label.padEnd(22)} ${SIGNALS} lanes over ${totalTransitions.toLocaleString()} transitions: ${ms.toFixed(1)}ms`,
  );
  if (ms > 16) {
    console.error(`BUDGET EXCEEDED: ${label} rebuild ${ms.toFixed(1)}ms > 16ms frame budget`);
    process.exitCode = 1;
  }
}
console.log('bench done' + (process.exitCode ? ' — OVER BUDGET' : ' — within budget'));
