export { synthesize } from './build.js';
export { constFold, cse, dce, optimize } from './passes.js';
export { emitVerilog } from './emit.js';
export { SynthError } from './ir.js';
export type { Netlist, Net, Cell, Dff, MemWrite, PortDecl, RegDecl, MemDecl } from './ir.js';
export { techmap } from './techmap.js';
export { carryCells, type CarryBit, type MappedCarry } from './carry.js';
export { emitMappedVerilog, emitMappedJson, bramInit, MAPPED_PRIMITIVES } from './mapped.js';
export type {
  MappedNetlist,
  Lut,
  MappedFf,
  MappedMul,
  MappedBram,
  TechmapOptions,
  BitId,
} from './techmap.js';
export {
  analyzeTiming,
  buildBitLabels,
  ECP5_TIMING_MODEL,
  wireDelayPs,
  type HoldCheck,
  type PathCategory,
  type ResourceCounts,
  type TimingHop,
  type TimingModel,
  type TimingNodeKind,
  type TimingOptions,
  type TimingPath,
  type TimingReport,
} from './timing.js';
export {
  evalLut4State,
  simulateTimedMapped,
  type BitVal,
  type StimulusPoint,
  type TimedSimOptions,
  type TimedSimResult,
  type TimingViolation,
} from './timed-sim.js';
export {
  extractTestbenchDut,
  simulateExtractedDutTimed,
  type ExtractDutOptions,
  type ExtractedTestbenchDut,
} from './tb-extract.js';
