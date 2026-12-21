/*
 * @owaveform/project — DOM-free, Node-free public API for multi-file Verilog
 * projects.
 */
import { simulate, type SimOptions, type SimResult } from '@owaveform/kernel';
import {
  compileProject,
  orderFilesByPackages,
  scanPackageInfo,
  type CompiledProject,
  type CompileOptions,
  type ModuleLocation,
  type ProjectInput,
} from './compile.js';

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
