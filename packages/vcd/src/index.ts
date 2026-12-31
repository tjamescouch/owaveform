export { VcdParser, parseVcd, MAX_VCD_WIDTH } from './reader.js';
export type { VcdDoc, VcdVar, VcdTimescale, VcdChange, Vcd4StateChange } from './reader.js';
export { writeVcd } from './writer.js';
export type { WriteVcdInput } from './writer.js';

export {
  bit4At,
  extractClockEdges,
  format4StateBits,
  format4StateHex,
  getVcdVarMap,
  parse4StatePattern,
  resolveVcdSignalPath,
  sampleVcd4State,
  slice4State,
  timescaleToFemtoseconds,
  widthMask,
} from './four-state.js';
export type {
  Bit4,
  ClockEdgeKind,
  ClockEdgeOptions,
  FourStatePattern,
  FourStateVec,
  Sample4StateOptions,
} from './four-state.js';

export { diffVcd, formatVcdDiffReport } from './diff.js';
export type {
  VcdBitDiff,
  VcdClockSpec,
  VcdDiffOptions,
  VcdDiffReport,
  VcdDiffSemantics,
  VcdPairedSignal,
  VcdSamplePhase,
  VcdSignalMismatch,
  VcdWidthMismatch,
} from './diff.js';

export { analyzeVcdTiming, formatVcdTimingReport } from './timing.js';
export type {
  VcdGlitchEvent,
  VcdSetupHoldViolation,
  VcdSignalActivity,
  VcdTimingOptions,
  VcdTimingReport,
} from './timing.js';

export { checkVcdAssertions, formatVcdAssertionReport, parseTemporalRule } from './assertions.js';
export type {
  AssertionKind,
  VcdAssertionFailure,
  VcdAssertionOptions,
  VcdAssertionReport,
  VcdAssertionResult,
  VcdAssertionRuleInput,
} from './assertions.js';

export {
  assembleInt32Words,
  decodeHandshake,
  decodeUart,
  decodeUlpi,
  formatHandshakeReport,
  formatUartReport,
  formatUlpiReport,
} from './protocols.js';
export type {
  HandshakeDecodeOptions,
  HandshakeDecodeReport,
  HandshakeTransfer,
  HandshakeViolation,
  UartDecodeOptions,
  UartDecodeReport,
  UartFrame,
  UlpiDecodeOptions,
  UlpiDecodeReport,
  UlpiEvent,
  UlpiViolation,
} from './protocols.js';
