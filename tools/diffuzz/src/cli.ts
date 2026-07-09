// pnpm diffuzz -n 100 [--seed 12345]
// Runs n random cases against Icarus; writes failing sources to
// diffuzz-fail-<seed>.v and exits nonzero on any mismatch.
import { writeFileSync } from 'node:fs';
import { generate } from './gen.js';
import { hasIcarus, runCase } from './run.js';

const args = process.argv.slice(2);
const opt = (name: string, dflt: number): number => {
  const i = args.indexOf(name);
  return i >= 0 ? parseInt(args[i + 1], 10) : dflt;
};
const n = opt('-n', 100);
const base = opt('--seed', (Date.now() ^ (Math.random() * 0xffffffff)) >>> 0);

if (!hasIcarus()) {
  console.error('diffuzz: iverilog not found on PATH — install Icarus Verilog first');
  process.exit(2);
}

console.log(`diffuzz: ${n} cases from base seed ${base} (odd cases run in x-mode)`);
let failures = 0;
for (let i = 0; i < n; i++) {
  const seed = (base + i * 2654435761) >>> 0;
  const xMode = i % 2 === 1;
  const mismatches = runCase(generate(seed, { x: xMode }));
  if (mismatches.length) {
    failures++;
    const m = mismatches[0];
    const file = `diffuzz-fail-${seed}${xMode ? '-x' : ''}.v`;
    writeFileSync(file, m.source);
    console.error(
      `FAIL seed=${seed}${xMode ? ' (x-mode)' : ''} ${m.signal} @t=${m.time}: ` +
        `ours=${m.ours}/x${m.oursX} icarus=${m.icarus}/x${m.icarusX} (${m.mode}) -> ${file}`,
    );
  } else if ((i + 1) % 25 === 0) {
    console.log(`  ${i + 1}/${n} ok`);
  }
}
if (failures) {
  console.error(`diffuzz: ${failures}/${n} mismatches — minimize and commit as regression tests`);
  process.exit(1);
}
console.log(`diffuzz: ${n}/${n} agree with Icarus`);
