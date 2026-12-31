/*
 * CLI entry point for multi-file owaveform projects:
 *   pnpm project <owaveform.json|dir> [--top <mod>] [--tb <mod>] [--max-time <n>]
 *                                     [--dump-vcd <file|->] [--diff-vcd <ref.vcd>] [--clock <sig>] [--diff-icarus]
 *   pnpm project <owaveform.json|dir> --synth [--top <mod>] [--dut <inst>] [--mhz <n>]
 *                                     [--emit-verilog <file|->] [--emit-mapped <file|->] [--emit-json <file|->]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { diffVcd, formatVcdDiffReport, parseVcd, writeVcd } from '@owaveform/vcd';
import { loadProjectFromDisk } from './fs.js';
import { diffProjectWithIcarus } from './icarus.js';
import { simulateProject, synthesizeProject } from './index.js';

function usage(): never {
  console.error(
    'Usage: pnpm project <owaveform.json|dir> [--top <module>] [--tb <module>] [--max-time <n>]\n' +
      '                                         [--dump-vcd <file|->] [--diff-vcd <ref.vcd>] [--clock <sig>] [--diff-icarus]\n' +
      '       pnpm project <owaveform.json|dir> --synth [--top <module>] [--dut <inst>] [--mhz <n>]\n' +
      '                                         [--emit-verilog <file|->] [--emit-mapped <file|->] [--emit-json <file|->]',
  );
  process.exit(2);
}

function writeOut(dest: string, content: string, baseDir: string): void {
  if (dest === '-') {
    process.stdout.write(content.endsWith('\n') ? content : content + '\n');
    return;
  }
  const full = resolve(baseDir, dest);
  writeFileSync(full, content.endsWith('\n') ? content : content + '\n', 'utf8');
}

function main(): void {
  const args = process.argv.slice(2);
  let target: string | undefined;
  let top: string | undefined;
  let dutInst: string | undefined;
  let maxTime = 1_000_000;
  let targetMhz = 100;
  let diffIcarus = false;
  let doSynth = false;
  let dumpVcdPath: string | undefined;
  let diffVcdPath: string | undefined;
  let clockSig: string | undefined;
  let emitVerilogPath: string | undefined;
  let emitMappedPath: string | undefined;
  let emitJsonPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') usage();
    else if (a === '--top' || a === '--tb') {
      top = args[++i];
      if (!top) usage();
    } else if (a === '--dut') {
      dutInst = args[++i];
      if (!dutInst) usage();
      doSynth = true;
    } else if (a === '--max-time') {
      const n = Number(args[++i]);
      if (!Number.isFinite(n) || n <= 0) usage();
      maxTime = n;
    } else if (a === '--mhz') {
      const n = Number(args[++i]);
      if (!Number.isFinite(n) || n <= 0) usage();
      targetMhz = n;
    } else if (a === '--diff-icarus') {
      diffIcarus = true;
    } else if (a === '--dump-vcd') {
      dumpVcdPath = args[++i];
      if (!dumpVcdPath) usage();
    } else if (a === '--diff-vcd') {
      diffVcdPath = args[++i];
      if (!diffVcdPath) usage();
    } else if (a === '--clock') {
      clockSig = args[++i];
      if (!clockSig) usage();
    } else if (a === '--synth') {
      doSynth = true;
    } else if (a === '--emit-verilog') {
      emitVerilogPath = args[++i];
      if (!emitVerilogPath) usage();
      doSynth = true;
    } else if (a === '--emit-mapped') {
      emitMappedPath = args[++i];
      if (!emitMappedPath) usage();
      doSynth = true;
    } else if (a === '--emit-json') {
      emitJsonPath = args[++i];
      if (!emitJsonPath) usage();
      doSynth = true;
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

  const baseCwd = process.env.INIT_CWD || process.cwd();
  const resolvedTarget = resolve(baseCwd, target);
  const disk = loadProjectFromDisk(resolvedTarget);

  if (doSynth) {
    const res = synthesizeProject(disk, { top, dutInst, targetMhz });
    const r = res.sta.resources;
    const stdoutBusy = emitVerilogPath === '-' || emitMappedPath === '-' || emitJsonPath === '-';
    const log = stdoutBusy ? console.error : console.log;
    const parts = [`${r.luts} LUT4`, `${r.ffs} FF`];
    if (r.muls > 0) parts.push(`${r.muls} DSP`);
    if (r.brams > 0) parts.push(`${r.brams} BRAM`);
    const fmaxStr =
      res.sta.fmaxMhz !== null
        ? `fmax ${res.sta.fmaxMhz.toFixed(1)} MHz`
        : `${r.maxLogicLevels} LUT lvl`;
    const fromTb = res.extractedFromTestbench ? ` (extracted from ${res.compiled.rootModule})` : '';
    log(
      `SYNTH ${res.targetName}${fromTb} [${res.compiled.reachableFiles.length} files]: ${parts.join(' · ')} · ${fmaxStr}`,
    );
    if (emitVerilogPath) writeOut(emitVerilogPath, res.toVerilog(), baseCwd);
    if (emitMappedPath) writeOut(emitMappedPath, res.toMappedVerilog(), baseCwd);
    if (emitJsonPath) writeOut(emitJsonPath, res.toMappedJson(), baseCwd);
    return;
  }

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
  const vcdText =
    dumpVcdPath || diffVcdPath
      ? writeVcd({
          signals: sim.signals,
          changes: sim.changes,
          endTime: sim.endTime,
          topScope: compiled.rootModule,
        })
      : null;

  if (dumpVcdPath && vcdText !== null) {
    writeOut(dumpVcdPath, vcdText, baseCwd);
    if (dumpVcdPath === '-') return;
  }

  if (diffVcdPath && vcdText !== null) {
    const refDoc = parseVcd(readFileSync(resolve(baseCwd, diffVcdPath), 'utf8'));
    const report = diffVcd(parseVcd(vcdText), refDoc, {
      clock: clockSig ?? sim.clkName,
      semantics: 'xz-equivalent',
    });
    console.log(formatVcdDiffReport(report));
    if (!report.ok) process.exit(1);
    return;
  }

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
