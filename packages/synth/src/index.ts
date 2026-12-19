export { synthesize } from './build.js';
export { constFold, cse, dce, optimize } from './passes.js';
export { emitVerilog } from './emit.js';
export { SynthError } from './ir.js';
export type { Netlist, Net, Cell, Dff, MemWrite, PortDecl, RegDecl, MemDecl } from './ir.js';
export { techmap } from './techmap.js';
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
