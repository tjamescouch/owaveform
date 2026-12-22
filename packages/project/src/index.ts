/*
 * @owaveform/project — DOM-free, Node-free public API for multi-file Verilog
 * projects (compile, simulate, synthesize, and bundle).
 */
import { simulate, type Design, type SimOptions, type SimResult } from '@owaveform/kernel';
import {
  analyzeTiming,
  emitMappedJson,
  emitMappedVerilog,
  emitVerilog,
  extractTestbenchDut,
  MAPPED_PRIMITIVES,
  optimize,
  synthesize,
  SynthError,
  techmap,
  type MappedNetlist,
  type Netlist,
  type TechmapOptions,
  type TimingModel,
  type TimingReport,
} from '@owaveform/synth';
import {
  compileProject,
  orderFilesByPackages,
  scanPackageInfo,
  type CompiledProject,
  type CompileOptions,
  type ModuleLocation,
  type ProjectInput,
} from './compile.js';
import { ProjectError } from './manifest.js';

export {
  dirnamePosix,
  normalizeProjectPath,
  OWAVEFORM_VERSION,
  parseManifest,
  PROJECT_FORMAT_VERSION,
  ProjectError,
  resolveIncludePath,
} from './manifest.js';
export type { ProjectErrorCode, ProjectErrorInfo, ProjectManifest } from './manifest.js';
export { compileProject, orderFilesByPackages, scanPackageInfo };
export type { CompiledProject, CompileOptions, ModuleLocation, ProjectInput };
export {
  computeBundleHash,
  createProjectBundle,
  parseProjectBundle,
  PROJECT_BUNDLE_VERSION,
  sha256Hex,
} from './bundle.js';
export type {
  CreateBundleOptions,
  CreatedProjectBundle,
  ParsedProjectBundle,
  ProjectBundle,
} from './bundle.js';

export interface SimulateProjectOptions extends CompileOptions {
  sim?: SimOptions;
}

export interface ProjectSimResult {
  compiled: CompiledProject;
  sim: SimResult;
}

export function simulateProject(
  input: ProjectInput,
  opts: SimulateProjectOptions = {},
): ProjectSimResult {
  const compiled = compileProject(input, { top: opts.top });
  const sim = simulate(compiled.design, opts.sim);
  return { compiled, sim };
}

export interface SynthesizeProjectOptions extends CompileOptions {
  /** Target clock frequency in MHz for STA (default 100 MHz -> 10,000 ps). */
  targetMhz?: number;
  /** Explicit clock period in picoseconds (overrides `targetMhz` when set). */
  periodPs?: number;
  /** Specific DUT instance name when `top` is a behavioral testbench. */
  dutInst?: string;
  /** Automatically extract synthesizable DUT(s) when `top` is a behavioral testbench (default true). */
  extractDut?: boolean;
  /** Technology mapping options (e.g. `{ dsp: false }`). */
  techmap?: TechmapOptions;
  /** Optional STA timing model overrides. */
  model?: Partial<TimingModel>;
  /** Simulation options used if a testbench root is run to extract DUT stimulus/hierarchy. */
  sim?: SimOptions;
}

export interface ProjectSynthResult {
  compiled: CompiledProject;
  /** Elaborated synthesizable design (either `compiled.design` or extracted testbench DUT assembly). */
  design: Design;
  /** Module or connected instance assembly name synthesized. */
  targetName: string;
  /** True when `compiled.rootModule` was a behavioral testbench and DUT module(s) were extracted. */
  extractedFromTestbench: boolean;
  /** Instance names synthesized when extracted from a testbench (`['dut']` or `['u_rx', 'u_mac']`). */
  extractedInstances: string[];
  /** Word-level netlist before optimization passes. */
  netlist: Netlist;
  /** Word-level netlist after constant-fold / CSE / DCE optimization. */
  optimized: Netlist;
  /** ECP5 technology-mapped primitive netlist (`LUT4`, `TRELLIS_FF`, `MULT18X18D`, `DP16KD`). */
  mapped: MappedNetlist;
  /** Static timing analysis report at `periodPs`. */
  sta: TimingReport;
  /** Emit optimized word-level structural Verilog. */
  toVerilog: () => string;
  /** Emit ECP5 technology-mapped structural Verilog (optionally appending `MAPPED_PRIMITIVES`). */
  toMappedVerilog: (emitOpts?: { includePrimitives?: boolean }) => string;
  /** Emit Yosys / nextpnr-ecp5 compatible JSON netlist. */
  toMappedJson: () => string;
}

/**
 * Compile and synthesize a multi-file, multi-module Verilog/SystemVerilog project.
 *
 * When `top` is a synthesizable top module instantiating arbitrary connected
 * submodule hierarchies, synthesizes `top` directly across module boundaries.
 * When `top` is a behavioral testbench (`initial`, `#n`, `$display`), extracts
 * either its primary DUT hierarchy or its connected multi-module DUT assembly.
 */
export function synthesizeProject(
  input: ProjectInput,
  opts: SynthesizeProjectOptions = {},
): ProjectSynthResult {
  const compiled = compileProject(input, { top: opts.top });
  const mhz = opts.targetMhz !== undefined && opts.targetMhz > 0 ? opts.targetMhz : 100;
  const periodPs = Math.max(10, Math.round(opts.periodPs ?? 1_000_000 / mhz));

  let targetDesign: Design = compiled.design;
  let targetName = compiled.rootModule;
  let extractedFromTestbench = false;
  let extractedInstances: string[] = [];
  let netlist: Netlist | null = null;

  try {
    netlist = synthesize(compiled.design);
  } catch (err) {
    if (opts.extractDut === false) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProjectError(`synthesis failed on "${compiled.rootModule}": ${msg}`, {
        code: 'ELABORATION_ERROR',
      });
    }
    const sim = simulate(compiled.design, opts.sim ?? { cycles: 16, resetCycles: 2, maxTime: 64 });
    const extracted = extractTestbenchDut(compiled.ast, compiled.design, sim, {
      periodPs,
      instName: opts.dutInst,
      techmap: opts.techmap,
      model: opts.model,
    });
    if (!extracted) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProjectError(
        `synthesis failed on "${compiled.rootModule}" and no synthesizable DUT instance was found: ${msg}`,
        { code: 'ELABORATION_ERROR' },
      );
    }
    targetDesign = extracted.dutDesign;
    targetName = extracted.instName || extracted.moduleName;
    extractedFromTestbench = true;
    extractedInstances = extracted.instNames ?? (extracted.instName ? [extracted.instName] : []);
    netlist = synthesize(targetDesign);
  }

  const optimized = optimize(netlist);
  const mapped = techmap(optimized, opts.techmap);
  const sta = analyzeTiming(mapped, { periodPs, model: opts.model });

  return {
    compiled,
    design: targetDesign,
    targetName,
    extractedFromTestbench,
    extractedInstances,
    netlist,
    optimized,
    mapped,
    sta,
    toVerilog: () => emitVerilog(optimized),
    toMappedVerilog: (emitOpts) =>
      emitOpts?.includePrimitives
        ? emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES
        : emitMappedVerilog(mapped),
    toMappedJson: () => emitMappedJson(mapped),
  };
}
