/*
 * Node-only exports for @owaveform/project (disk loader and Icarus 13.0 diff).
 */
export * from './index.js';
export { loadProjectFromDisk } from './fs.js';
export type { DiskProject } from './fs.js';
export {
  assertIcarusVersion,
  diffProjectWithIcarus,
  hasIcarus,
  parseIcarusVersion,
  PINNED_ICARUS_VERSION,
} from './icarus.js';
export type {
  IcarusDiffOptions,
  IcarusDiffResult,
  OutputMismatch,
  SignalMismatch,
} from './icarus.js';
