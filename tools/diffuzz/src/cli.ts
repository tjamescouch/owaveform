// pnpm diffuzz -n 100 [--seed 12345]
// Runs n random cases against Icarus; writes failing sources to
// diffuzz-fail-<seed>.v and exits nonzero on any mismatch.
import { writeFileSync } from 'node:fs';
import { generate } from './gen.js';
import { generateMixed } from './gen-mixed.js';
import { generateSv3 } from './gen-sv3.js';
import { generateWide } from './gen-wide.js';
import { hasIcarus, runCase, runMixedCase, runSv3Case, runWideCase } from './run.js';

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

console.log(
  `diffuzz: ${n} cases from base seed ${base} (cycling plain/x/signed/sv/wide/mixed/sv3 modes)`,
);
let failures = 0;
for (let i = 0; i < n; i++) {
  const seed = (base + i * 2654435761) >>> 0;
  const mode = i % 7; // 0 plain, 1 x, 2 signed, 3 sv, 4 wide, 5 mixed, 6 sv3
  if (mode === 4) {
    const diff = runWideCase(seed);
    if (diff) {
      failures++;
      const file = `diffuzz-fail-${seed}-w.v`;
      writeFileSync(file, generateWide(seed));
      console.error(`FAIL seed=${seed}-w ${diff} -> ${file}`);
    }
    continue;
  }
  if (mode === 5) {
    const diff = runMixedCase(seed);
    if (diff) {
      failures++;
      const file = `diffuzz-fail-${seed}-m.v`;
      writeFileSync(file, generateMixed(seed));
      console.error(`FAIL seed=${seed}-m ${diff} -> ${file}`);
    }
    continue;
  }
  if (mode === 6) {
    const diff = runSv3Case(seed);
    if (diff) {
      failures++;
      const file = `diffuzz-fail-${seed}-sv3.sv`;
      writeFileSync(file, generateSv3(seed).source);
      console.error(`FAIL seed=${seed}-sv3 ${diff} -> ${file}`);
    }
    continue;
  }
  const mismatches = runCase(generate(seed, { x: mode === 1, signed: mode === 2, sv: mode === 3 }));
  if (mismatches.length) {
    failures++;
    const m = mismatches[0];
    const tag = mode === 1 ? '-x' : mode === 2 ? '-s' : mode === 3 ? '-sv' : '';
    const file = `diffuzz-fail-${seed}${tag}.v`;
    writeFileSync(file, m.source);
    console.error(
      `FAIL seed=${seed}${tag} ${m.signal} @t=${m.time}: ` +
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
