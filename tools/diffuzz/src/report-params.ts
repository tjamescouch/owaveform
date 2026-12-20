/*
 * Parameter fuzzer runner & CI report (D24, Phase 0 -> Phase 2).
 *
 * Usage:
 *   pnpm diffuzz:params -- --report          # non-blocking measurement report (Phase 0)
 *   pnpm diffuzz:params -- -n 500            # blocking check (exits 1 on any mismatch)
 */
import {
  WRONG_TODAY_TABLE,
  generateParamSpec,
  minimizeParamCase,
  renderParamCase,
  runIcarusLines,
  runOursLines,
  runParamSpec,
  type ParamDiff,
} from './gen-params.js';
import { hasIcarus } from './run.js';

const args = process.argv.slice(2).filter((a) => a !== '--');
const reportOnly = args.includes('--report');
const opt = (name: string, dflt: number): number => {
  const i = args.indexOf(name);
  return i >= 0 ? parseInt(args[i + 1], 10) : dflt;
};
const count = opt('-n', 200);
const baseSeed = opt('--seed', 10_001);

if (!hasIcarus()) {
  console.error('diffuzz:params: iverilog not found on PATH');
  process.exit(2);
}

console.log('=== Parameter benchmark table vs Icarus (-g2005-sv) ===');
let tableDiffs = 0;
for (const row of WRONG_TODAY_TABLE) {
  const want = runIcarusLines(row.source).join(' | ');
  const got = runOursLines(row.source).join(' | ');
  const ok = got === want;
  if (!ok) tableDiffs++;
  console.log(`  [${ok ? 'PASS' : 'DIFF'}] ${row.id.padEnd(26)} ours="${got}"  icarus="${want}"`);
}

console.log(`\n=== Random parameter chains: ${count} programs from seed ${baseSeed} ===`);
const failures: ParamDiff[] = [];
const firstSpecs: number[] = [];
for (let i = 0; i < count; i++) {
  const seed = (baseSeed + i * 2654435761) >>> 0;
  const diff = runParamSpec(seed);
  if (diff) {
    failures.push(diff);
    if (firstSpecs.length < 3) firstSpecs.push(seed);
  }
}

const pct = ((failures.length / count) * 100).toFixed(1);
console.log(
  `Result: ${failures.length}/${count} programs mismatched (${pct}%), benchmark table diffs: ${tableDiffs}/${WRONG_TODAY_TABLE.length}`,
);

if (firstSpecs.length > 0) {
  console.log(`\n=== Sample minimized failures (${firstSpecs.length}) ===`);
  for (const seed of firstSpecs) {
    const orig = generateParamSpec(seed);
    const min = minimizeParamCase(orig);
    const diff = runParamSpec(min);
    console.log(
      `--- seed ${seed}: shrunk ${orig.params.length} -> ${min.params.length} param(s) ` +
        `[gen=${min.useGen}, range=${min.useRange}, ov=${min.useOverride}, w64=${min.useWire64}] ---`,
    );
    if (diff) {
      console.log(`  ours  : ${diff.ours}`);
      console.log(`  icarus: ${diff.icarus}`);
    }
    console.log(
      renderParamCase(min)
        .split('\n')
        .map((l) => '  ' + l)
        .join('\n'),
    );
  }
}

if (!reportOnly && (failures.length > 0 || tableDiffs > 0)) {
  process.exit(1);
}
