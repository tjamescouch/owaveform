/*
 * CLI entry point for multi-file owaveform projects:
 *   pnpm project <owaveform.json|dir> [--top <mod>] [--tb <mod>] [--max-time <n>] [--diff-icarus]
 */
import { resolve } from 'node:path';
import { loadProjectFromDisk } from './fs.js';
import { diffProjectWithIcarus } from './icarus.js';
import { simulateProject } from './index.js';

function usage(): never {
  console.error(
    'Usage: pnpm project <owaveform.json|dir> [--top <module>] [--tb <module>] [--max-time <n>] [--diff-icarus]',
  );
  process.exit(2);
}

function main(): void {
  const args = process.argv.slice(2);
  let target: string | undefined;
  let top: string | undefined;
  let maxTime = 1_000_000;
  let diffIcarus = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') usage();
    else if (a === '--top' || a === '--tb') {
      top = args[++i];
      if (!top) usage();
    } else if (a === '--max-time') {
      const n = Number(args[++i]);
      if (!Number.isFinite(n) || n <= 0) usage();
      maxTime = n;
    } else if (a === '--diff-icarus') {
      diffIcarus = true;
    } else if (a.startsWith('-')) {
      console.error(`unknown option: ${a}`);
      usage();
    } else if (!target) {
      target = a;
    } else {
      usage();
    }
  }

  if (!target) usage();

  const resolvedTarget = resolve(process.env.INIT_CWD || process.cwd(), target);
  const disk = loadProjectFromDisk(resolvedTarget);

  if (diffIcarus) {
    const res = diffProjectWithIcarus(disk, { top, maxTime });
    if (!res.ok) {
      console.error(
        `FAIL: ${res.rootModule} diverged from Icarus ${res.icarusVersion} (${res.outputMismatches.length} output, ${res.signalMismatches.length} signal mismatches)`,
      );
      for (const m of res.outputMismatches) {
        console.error(
          `  [${m.mode}] line ${m.line}: ours=${JSON.stringify(m.ours)} icarus=${JSON.stringify(m.icarus)}`,
        );
      }
      for (const m of res.signalMismatches) {
        console.error(
          `  [${m.mode}] ${m.signal}@${m.time}: ours=(${m.ours}, x=${m.oursX}) icarus=(${m.icarus}, x=${m.icarusX})`,
        );
      }
      process.exit(1);
    }
    console.log(
      `PASS: ${res.rootModule} matches Icarus ${res.icarusVersion} (${res.oursOutput.length} output lines, ${res.comparedSignals} signals compared)`,
    );
    return;
  }

  const { compiled, sim } = simulateProject(disk, { top, sim: { maxTime } });
  for (const line of sim.output) console.log(line);
  if (!sim.output.length) {
    console.log(
      `simulated ${compiled.rootModule}: ${sim.steps} steps, endTime=${sim.endTime}, finished=${sim.finished}, signals=${compiled.design.signals.size}`,
    );
  }
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
