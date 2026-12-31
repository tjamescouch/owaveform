/*
 * Hardware Protocol Decoders & Checkers over 4-State VCD Traces.
 *
 * Built for Thoughtscape hardware verification (`sel2rtl`, `iCESugar-Pro`
 * 115200-baud / testbench `DIV=4` 8N1 UART inference packets, AXI-Stream /
 * FIFO valid-ready handshakes, and `Cynthion` 60 MHz USB 2.0 High-Speed ULPI
 * bidirectional bus turnarounds).
 */
import {
  bit4At,
  extractClockEdges,
  format4StateBits,
  format4StateHex,
  resolveVcdSignalPath,
  sampleVcd4State,
  timescaleToFemtoseconds,
  type Bit4,
  type ClockEdgeKind,
} from './four-state.js';
import { parseVcd, type VcdDoc } from './reader.js';

/* ==================== 1. UART Serial Decoder ==================== */

export interface UartDecodeOptions {
  /** 1-bit UART TX or RX line signal name. */
  line: string;
  /** Optional clock signal for synchronous divider (`DIV = clk / baud`) sampling. */
  clock?: string;
  /** Clock cycles per UART bit (`DIV`, e.g. `217` for 25 MHz / 115200, or `4` in testbenches). */
  clocksPerBit?: number;
  /** Explicit bit duration in raw VCD ticks (used when `clock` is omitted). */
  bitPeriodTicks?: number;
  /** Baud rate (e.g. `115200`); converted to VCD ticks via `$timescale` when `bitPeriodTicks` is omitted. */
  baudRate?: number;
  /** Number of data bits per frame (5..9, default `8`). */
  dataBits?: number;
  /** Parity bit mode (default `'none'`). */
  parity?: 'none' | 'even' | 'odd';
  /** Number of stop bits (`1` or `2`, default `1`). */
  stopBits?: 1 | 2;
  /** Bit transmission order (default `false` = standard UART LSB-first). */
  msbFirst?: boolean;
  /** Idle logic level (`1` for standard RS-232/CMOS UART, `0` for inverted). */
  idleLevel?: 0 | 1;
  /** Optional scope prefix for resolving signal names. */
  scopePrefix?: string;
}

export interface UartFrame {
  index: number;
  value: number;
  ascii: string;
  startTime: number;
  endTime: number;
  dataBits: string;
  parityError: boolean;
  framingError: boolean;
  hasUnknownBits: boolean;
}

export interface UartDecodeReport {
  ok: boolean;
  line: string;
  frames: UartFrame[];
  bytes: number[];
  text: string;
  /** Little-endian signed 32-bit words assembled from complete 4-byte groups (for `sel2rtl` Q7.13 packets). */
  words32Signed: number[];
  framingErrors: number;
  parityErrors: number;
  unknownFrames: number;
  falseStarts: number;
}

/** Reassemble a byte stream into 32-bit integers (default little-endian signed int32, matching `sel2rtl`). */
export function assembleInt32Words(
  bytes: readonly number[],
  opts: { signed?: boolean; bigEndian?: boolean } = {},
): number[] {
  const signed = opts.signed ?? true;
  const bigEndian = opts.bigEndian ?? false;
  const words: number[] = [];
  for (let i = 0; i + 3 < bytes.length; i += 4) {
    const u32 = bigEndian
      ? (((bytes[i] & 0xff) << 24) |
          ((bytes[i + 1] & 0xff) << 16) |
          ((bytes[i + 2] & 0xff) << 8) |
          (bytes[i + 3] & 0xff)) >>>
        0
      : ((bytes[i] & 0xff) |
          ((bytes[i + 1] & 0xff) << 8) |
          ((bytes[i + 2] & 0xff) << 16) |
          ((bytes[i + 3] & 0xff) << 24)) >>>
        0;
    words.push(signed ? u32 | 0 : u32);
  }
  return words;
}

export function decodeUart(docInput: VcdDoc | string, opts: UartDecodeOptions): UartDecodeReport {
  const doc = typeof docInput === 'string' ? parseVcd(docInput) : docInput;
  const linePath = resolveVcdSignalPath(doc, opts.line, opts.scopePrefix);
  if (!linePath) {
    throw new Error(`decodeUart: UART line signal "${opts.line}" not found`);
  }

  const dataBits = opts.dataBits ?? 8;
  const parityMode = opts.parity ?? 'none';
  const stopBits = opts.stopBits ?? 1;
  const msbFirst = opts.msbFirst ?? false;
  const idleBit: Bit4 = (opts.idleLevel ?? 1) === 1 ? '1' : '0';
  const startBit: Bit4 = idleBit === '1' ? '0' : '1';
  const hasParity = parityMode !== 'none';

  const frames: UartFrame[] = [];
  let framingErrors = 0;
  let parityErrors = 0;
  let unknownFrames = 0;
  let falseStarts = 0;

  const sampleLineAt = (t: number, strictlyBefore = false): Bit4 =>
    bit4At(sampleVcd4State(doc, linePath, t, { strictlyBefore }), 0);

  const recordDecodedFrame = (
    startTime: number,
    endTime: number,
    sampledData: Bit4[],
    sampledParity: Bit4 | null,
    sampledStops: Bit4[],
  ): void => {
    let val = 0;
    let hasUnknown = false;
    let ones = 0;
    for (let j = 0; j < sampledData.length; j++) {
      const b = sampledData[j];
      const bitPos = msbFirst ? sampledData.length - 1 - j : j;
      if (b === '1') {
        val |= 1 << bitPos;
        ones++;
      } else if (b !== '0') {
        hasUnknown = true;
      }
    }
    let parityError = false;
    if (hasParity && sampledParity !== null) {
      if (sampledParity !== '0' && sampledParity !== '1') {
        hasUnknown = true;
        parityError = true;
      } else {
        const pOne = sampledParity === '1' ? 1 : 0;
        const totalOnes = ones + pOne;
        parityError = parityMode === 'even' ? totalOnes % 2 !== 0 : totalOnes % 2 !== 1;
      }
    }
    let framingError = false;
    for (const sb of sampledStops) {
      if (sb !== idleBit) {
        framingError = true;
        if (sb !== '0' && sb !== '1') hasUnknown = true;
      }
    }
    if (framingError) framingErrors++;
    if (parityError) parityErrors++;
    if (hasUnknown) unknownFrames++;

    const ascii = !hasUnknown && val >= 32 && val < 127 ? String.fromCharCode(val) : '.';
    // MSB-first display string of the data word
    const orderedBits = msbFirst ? sampledData.join('') : [...sampledData].reverse().join('');
    frames.push({
      index: frames.length,
      value: val,
      ascii,
      startTime,
      endTime,
      dataBits: orderedBits,
      parityError,
      framingError,
      hasUnknownBits: hasUnknown,
    });
  };

  if (opts.clock && opts.clocksPerBit) {
    const clkPath = resolveVcdSignalPath(doc, opts.clock, opts.scopePrefix);
    if (!clkPath) {
      throw new Error(`decodeUart: clock signal "${opts.clock}" not found`);
    }
    const div = Math.max(1, Math.round(opts.clocksPerBit));
    const edges = extractClockEdges(doc, clkPath, 'posedge');
    const mid = Math.floor(div / 2);
    const stopMid = Math.max(0, Math.floor((div - 1) / 2));

    let k = 0;
    let seenIdle = false;
    while (k < edges.length) {
      const b = sampleLineAt(edges[k], false);
      if (b === idleBit) {
        seenIdle = true;
        k++;
        continue;
      }
      if (!seenIdle || b !== startBit) {
        k++;
        continue;
      }
      // Candidate start bit begins at clock index `k`
      if (k + mid >= edges.length) break;
      if (sampleLineAt(edges[k + mid], false) !== startBit) {
        falseStarts++;
        seenIdle = false;
        k++;
        continue;
      }

      const totalFrameBits = 1 + dataBits + (hasParity ? 1 : 0) + stopBits;
      const lastStopSampleIdx = k + (totalFrameBits - 1) * div + stopMid;
      if (lastStopSampleIdx >= edges.length) break;

      const dBits: Bit4[] = [];
      for (let j = 0; j < dataBits; j++) {
        dBits.push(sampleLineAt(edges[k + (1 + j) * div + mid], false));
      }
      const pBit = hasParity ? sampleLineAt(edges[k + (1 + dataBits) * div + mid], false) : null;
      const sBits: Bit4[] = [];
      const stopBase = 1 + dataBits + (hasParity ? 1 : 0);
      for (let s = 0; s < stopBits; s++) {
        const idx = k + (stopBase + s) * div + stopMid;
        sBits.push(sampleLineAt(edges[idx], false));
      }

      const endIdx = Math.min(edges.length - 1, k + totalFrameBits * div - 1);
      recordDecodedFrame(edges[k], edges[endIdx], dBits, pBit, sBits);
      // Advance to the end of the stop bit; if stop bit was valid (`idleBit`), the next
      // clock edge is immediately eligible to start a back-to-back frame.
      seenIdle = sBits[sBits.length - 1] === idleBit;
      k = k + totalFrameBits * div;
    }
  } else {
    let bitTicks = opts.bitPeriodTicks;
    if (!bitTicks && opts.baudRate) {
      const fsPerTick = Number(timescaleToFemtoseconds(doc.timescale));
      bitTicks = 1e15 / (opts.baudRate * fsPerTick);
    }
    if (!bitTicks || bitTicks <= 0) {
      throw new Error(
        'decodeUart: specify either (clock + clocksPerBit), bitPeriodTicks, or baudRate',
      );
    }

    const list = doc.fourState?.get(linePath) ?? [];
    let resumeAfter = -1;
    let seenIdle = false;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      const curBit: Bit4 =
        (entry.zmask & 1n) !== 0n
          ? 'z'
          : (entry.xmask & 1n) !== 0n
            ? 'x'
            : (entry.value & 1n) !== 0n
              ? '1'
              : '0';
      if (entry.time < resumeAfter) {
        if (curBit === idleBit) seenIdle = true;
        continue;
      }
      if (curBit === idleBit) {
        seenIdle = true;
        continue;
      }
      if (!seenIdle || curBit !== startBit) continue;

      const t0 = entry.time;
      const tStartMid = Math.round(t0 + 0.5 * bitTicks);
      if (tStartMid > doc.endTime) break;
      if (sampleLineAt(tStartMid) !== startBit) {
        falseStarts++;
        seenIdle = false;
        continue;
      }

      const totalFrameBits = 1 + dataBits + (hasParity ? 1 : 0) + stopBits;
      const lastStopMid = Math.round(t0 + (totalFrameBits - 0.5) * bitTicks);
      if (lastStopMid > doc.endTime) break;

      const dBits: Bit4[] = [];
      for (let j = 0; j < dataBits; j++) {
        dBits.push(sampleLineAt(Math.round(t0 + (1.5 + j) * bitTicks)));
      }
      const pBit = hasParity ? sampleLineAt(Math.round(t0 + (1.5 + dataBits) * bitTicks)) : null;
      const sBits: Bit4[] = [];
      const stopBase = 1 + dataBits + (hasParity ? 1 : 0);
      for (let s = 0; s < stopBits; s++) {
        sBits.push(sampleLineAt(Math.round(t0 + (stopBase + 0.5 + s) * bitTicks)));
      }

      const endTime = Math.round(t0 + totalFrameBits * bitTicks);
      recordDecodedFrame(t0, endTime, dBits, pBit, sBits);
      seenIdle = sBits[sBits.length - 1] === idleBit;
      resumeAfter = Math.round(t0 + (totalFrameBits - 0.25) * bitTicks);
    }
  }

  const bytes = frames.map((f) => f.value);
  const text = frames.map((f) => String.fromCharCode(f.value & 0xff)).join('');
  return {
    ok: framingErrors === 0 && parityErrors === 0 && unknownFrames === 0,
    line: linePath,
    frames,
    bytes,
    text,
    words32Signed: assembleInt32Words(bytes),
    framingErrors,
    parityErrors,
    unknownFrames,
    falseStarts,
  };
}

/* ==================== 2. Valid/Ready Handshake Decoder ==================== */

export interface HandshakeDecodeOptions {
  clock: string;
  edge?: ClockEdgeKind;
  /** Valid / request strobe (`tvalid`, `valid`, `wr`, `send`). */
  valid: string;
  /** Optional ready / grant signal (`tready`, `ready`, `busy` with `readyInverted: true`). */
  ready?: string;
  /** Invert `ready` polarity (e.g. `true` when passing `busy` or `full`). */
  readyInverted?: boolean;
  /** Optional payload bus (`tdata`, `data`, `wdata`). */
  data?: string;
  /** Optional packet-end strobe (`tlast`, `last`). */
  last?: string;
  /** Optional reset signal to mask reset cycles. */
  reset?: string;
  resetActiveLevel?: 0 | 1;
  /** Check AXI-Stream backpressure stability (`valid` & `data` held until `ready`, default `true` when `ready` is set and `!readyInverted`). */
  checkStability?: boolean;
  scopePrefix?: string;
}

export interface HandshakeTransfer {
  index: number;
  cycle: number;
  time: number;
  data: bigint | null;
  dataHex: string | null;
  dataBits: string | null;
  last?: boolean;
  /** Number of stalled backpressure cycles (`valid && !ready`) preceding this transfer. */
  stallCycles: number;
}

export interface HandshakeViolation {
  kind:
    | 'valid-dropped'
    | 'data-changed-under-stall'
    | 'last-changed-under-stall'
    | 'unknown-control'
    | 'unknown-payload';
  cycle: number;
  time: number;
  detail: string;
}

export interface HandshakeDecodeReport {
  ok: boolean;
  clock: string;
  transfers: HandshakeTransfer[];
  /** Packets grouped by `last == 1` boundaries (when `last` is provided). */
  packets: HandshakeTransfer[][];
  totalStallCycles: number;
  violations: HandshakeViolation[];
}

export function decodeHandshake(
  docInput: VcdDoc | string,
  opts: HandshakeDecodeOptions,
): HandshakeDecodeReport {
  const doc = typeof docInput === 'string' ? parseVcd(docInput) : docInput;
  const clkPath = resolveVcdSignalPath(doc, opts.clock, opts.scopePrefix);
  const validPath = resolveVcdSignalPath(doc, opts.valid, opts.scopePrefix);
  if (!clkPath) throw new Error(`decodeHandshake: clock "${opts.clock}" not found`);
  if (!validPath) throw new Error(`decodeHandshake: valid "${opts.valid}" not found`);

  const readyPath = opts.ready ? resolveVcdSignalPath(doc, opts.ready, opts.scopePrefix) : null;
  if (opts.ready && !readyPath) {
    throw new Error(`decodeHandshake: ready "${opts.ready}" not found`);
  }
  const dataPath = opts.data ? resolveVcdSignalPath(doc, opts.data, opts.scopePrefix) : null;
  if (opts.data && !dataPath) {
    throw new Error(`decodeHandshake: data "${opts.data}" not found`);
  }
  const lastPath = opts.last ? resolveVcdSignalPath(doc, opts.last, opts.scopePrefix) : null;
  if (opts.last && !lastPath) {
    throw new Error(`decodeHandshake: last "${opts.last}" not found`);
  }
  const rstPath = opts.reset ? resolveVcdSignalPath(doc, opts.reset, opts.scopePrefix) : null;
  if (opts.reset && !rstPath) {
    throw new Error(`decodeHandshake: reset "${opts.reset}" not found`);
  }
  const rstLevel: 0 | 1 = opts.resetActiveLevel ?? (rstPath && /(_n|n)$/i.test(rstPath) ? 0 : 1);

  const checkStability = opts.checkStability ?? (Boolean(readyPath) && !opts.readyInverted);

  const edges = extractClockEdges(doc, clkPath, opts.edge ?? 'posedge');
  const transfers: HandshakeTransfer[] = [];
  const packets: HandshakeTransfer[][] = [];
  let curPacket: HandshakeTransfer[] = [];
  const violations: HandshakeViolation[] = [];
  let totalStallCycles = 0;

  let stalled = false;
  let stallCount = 0;
  let heldDataBits: string | null = null;
  let heldLastBit: Bit4 | null = null;

  for (let c = 0; c < edges.length; c++) {
    const t = edges[c];
    if (rstPath) {
      const rb = bit4At(sampleVcd4State(doc, rstPath, t, { strictlyBefore: true }), 0);
      if ((rstLevel === 1 && rb === '1') || (rstLevel === 0 && rb === '0')) {
        stalled = false;
        stallCount = 0;
        heldDataBits = null;
        heldLastBit = null;
        continue;
      }
    }

    const vBit = bit4At(sampleVcd4State(doc, validPath, t, { strictlyBefore: true }), 0);
    let rBit: Bit4 = '1';
    if (readyPath) {
      const rawR = bit4At(sampleVcd4State(doc, readyPath, t, { strictlyBefore: true }), 0);
      rBit = opts.readyInverted ? (rawR === '1' ? '0' : rawR === '0' ? '1' : rawR) : rawR;
    }

    if (vBit === 'x' || vBit === 'z' || rBit === 'x' || rBit === 'z') {
      violations.push({
        kind: 'unknown-control',
        cycle: c,
        time: t,
        detail: `valid=${vBit}, ready=${rBit} at cycle ${c} (#${t})`,
      });
      continue;
    }

    const dataSample = dataPath
      ? sampleVcd4State(doc, dataPath, t, { strictlyBefore: true })
      : null;
    const dataBits = dataSample ? format4StateBits(dataSample) : null;
    const lastBit = lastPath
      ? bit4At(sampleVcd4State(doc, lastPath, t, { strictlyBefore: true }), 0)
      : null;

    if (stalled && checkStability) {
      if (vBit !== '1') {
        violations.push({
          kind: 'valid-dropped',
          cycle: c,
          time: t,
          detail: `${validPath} dropped to 0 before ready asserted`,
        });
        stalled = false;
        stallCount = 0;
      } else {
        if (heldDataBits !== null && dataBits !== heldDataBits) {
          violations.push({
            kind: 'data-changed-under-stall',
            cycle: c,
            time: t,
            detail: `${dataPath} changed from ${heldDataBits} to ${dataBits} while stalled`,
          });
        }
        if (heldLastBit !== null && lastBit !== heldLastBit) {
          violations.push({
            kind: 'last-changed-under-stall',
            cycle: c,
            time: t,
            detail: `${lastPath} changed from ${heldLastBit} to ${lastBit} while stalled`,
          });
        }
      }
    }

    if (vBit === '1' && rBit === '1') {
      if (dataSample && (dataSample.xmask !== 0n || dataSample.zmask !== 0n)) {
        violations.push({
          kind: 'unknown-payload',
          cycle: c,
          time: t,
          detail: `${dataPath} carried unknown/high-Z bits ${dataBits} on active transfer`,
        });
      }
      const xfer: HandshakeTransfer = {
        index: transfers.length,
        cycle: c,
        time: t,
        data: dataSample ? dataSample.value : null,
        dataHex: dataSample ? format4StateHex(dataSample) : null,
        dataBits,
        ...(lastBit !== null ? { last: lastBit === '1' } : {}),
        stallCycles: stallCount,
      };
      transfers.push(xfer);
      if (lastPath) {
        curPacket.push(xfer);
        if (lastBit === '1') {
          packets.push(curPacket);
          curPacket = [];
        }
      }
      stalled = false;
      stallCount = 0;
      heldDataBits = null;
      heldLastBit = null;
    } else if (vBit === '1' && rBit === '0') {
      stalled = true;
      stallCount++;
      totalStallCycles++;
      heldDataBits = dataBits;
      heldLastBit = lastBit;
    }
  }
  if (lastPath && curPacket.length > 0) packets.push(curPacket);

  return {
    ok: violations.length === 0,
    clock: clkPath,
    transfers,
    packets,
    totalStallCycles,
    violations,
  };
}

/* ==================== 3. USB-HS ULPI Bus Decoder (Cynthion) ==================== */

export interface UlpiDecodeOptions {
  /** 60 MHz ULPI PHY clock (`ulpi_clk`). */
  clock: string;
  /** 8-bit bidirectional ULPI `DATA[7:0]` bus. */
  data: string;
  /** PHY direction (`0` = Link->PHY, `1` = PHY->Link). */
  dir: string;
  /** PHY throttle / RX-data-active flag (`nxt`). */
  nxt: string;
  /** Link end-of-packet strobe (`stp`). */
  stp: string;
  reset?: string;
  resetActiveLevel?: 0 | 1;
  scopePrefix?: string;
}

export type UlpiEvent =
  | {
      kind: 'turnaround';
      cycle: number;
      time: number;
      newDir: 0 | 1;
      dataBits: string;
      highZ: boolean;
    }
  | { kind: 'tx-packet'; startCycle: number; endCycle: number; pid: number; payload: number[] }
  | { kind: 'rx-packet'; startCycle: number; endCycle: number; payload: number[] }
  | { kind: 'rxcmd'; cycle: number; time: number; byte: number; linestate: number; rxEvent: number }
  | { kind: 'reg-write'; cycle: number; time: number; addr: number; value: number }
  | { kind: 'reg-read'; cycle: number; time: number; addr: number; value: number };

export interface UlpiViolation {
  kind: 'stp-during-turnaround' | 'turnaround-contention' | 'unknown-control' | 'unknown-data';
  cycle: number;
  time: number;
  detail: string;
}

export interface UlpiDecodeReport {
  ok: boolean;
  clock: string;
  turnaroundCycles: number;
  highZTurnarounds: number;
  events: UlpiEvent[];
  violations: UlpiViolation[];
}

export function decodeUlpi(docInput: VcdDoc | string, opts: UlpiDecodeOptions): UlpiDecodeReport {
  const doc = typeof docInput === 'string' ? parseVcd(docInput) : docInput;
  const clkPath = resolveVcdSignalPath(doc, opts.clock, opts.scopePrefix);
  const dataPath = resolveVcdSignalPath(doc, opts.data, opts.scopePrefix);
  const dirPath = resolveVcdSignalPath(doc, opts.dir, opts.scopePrefix);
  const nxtPath = resolveVcdSignalPath(doc, opts.nxt, opts.scopePrefix);
  const stpPath = resolveVcdSignalPath(doc, opts.stp, opts.scopePrefix);
  if (!clkPath || !dataPath || !dirPath || !nxtPath || !stpPath) {
    throw new Error('decodeUlpi: required ULPI signal (clock/data/dir/nxt/stp) not found in VCD');
  }
  const rstPath = opts.reset ? resolveVcdSignalPath(doc, opts.reset, opts.scopePrefix) : null;
  const rstLevel: 0 | 1 = opts.resetActiveLevel ?? (rstPath && /(_n|n)$/i.test(rstPath) ? 0 : 1);

  const edges = extractClockEdges(doc, clkPath, 'posedge');
  const events: UlpiEvent[] = [];
  const violations: UlpiViolation[] = [];
  let turnaroundCycles = 0;
  let highZTurnarounds = 0;

  let prevDir: 0 | 1 | null = null;
  let activeTx: { startCycle: number; pid: number; payload: number[] } | null = null;
  let activeRx: { startCycle: number; payload: number[] } | null = null;
  let pendingRegWriteAddr: number | null = null;
  let pendingRegReadAddr: number | null = null;

  for (let c = 0; c < edges.length; c++) {
    const t = edges[c];
    if (rstPath) {
      const rb = bit4At(sampleVcd4State(doc, rstPath, t, { strictlyBefore: true }), 0);
      if ((rstLevel === 1 && rb === '1') || (rstLevel === 0 && rb === '0')) {
        prevDir = null;
        activeTx = null;
        activeRx = null;
        pendingRegWriteAddr = null;
        pendingRegReadAddr = null;
        continue;
      }
    }

    const dirB = bit4At(sampleVcd4State(doc, dirPath, t, { strictlyBefore: true }), 0);
    const nxtB = bit4At(sampleVcd4State(doc, nxtPath, t, { strictlyBefore: true }), 0);
    const stpB = bit4At(sampleVcd4State(doc, stpPath, t, { strictlyBefore: true }), 0);
    const dataVec = sampleVcd4State(doc, dataPath, t, { strictlyBefore: true });
    const dataBits = format4StateBits(dataVec);

    if (
      (dirB !== '0' && dirB !== '1') ||
      (nxtB !== '0' && nxtB !== '1') ||
      (stpB !== '0' && stpB !== '1')
    ) {
      violations.push({
        kind: 'unknown-control',
        cycle: c,
        time: t,
        detail: `dir=${dirB}, nxt=${nxtB}, stp=${stpB}`,
      });
      continue;
    }

    const dir: 0 | 1 = dirB === '1' ? 1 : 0;
    const nxt = nxtB === '1';
    const stp = stpB === '1';

    // ULPI 1-cycle bus turnaround whenever DIR changes state
    if (prevDir !== null && dir !== prevDir) {
      if (activeRx) {
        events.push({
          kind: 'rx-packet',
          startCycle: activeRx.startCycle,
          endCycle: c - 1,
          payload: activeRx.payload,
        });
        activeRx = null;
      }
      turnaroundCycles++;
      const isHighZ = dataVec.zmask === 0xffn;
      if (isHighZ) highZTurnarounds++;
      if (stp) {
        violations.push({
          kind: 'stp-during-turnaround',
          cycle: c,
          time: t,
          detail: 'Link asserted STP=1 during ULPI DIR turnaround cycle',
        });
      }
      if (dataVec.xmask !== 0n) {
        violations.push({
          kind: 'turnaround-contention',
          cycle: c,
          time: t,
          detail: `ULPI DATA[7:0] exhibited X contention (${dataBits}) during turnaround`,
        });
      }
      events.push({ kind: 'turnaround', cycle: c, time: t, newDir: dir, dataBits, highZ: isHighZ });
      prevDir = dir;
      continue;
    }
    prevDir = dir;

    const hasUnknownData = dataVec.xmask !== 0n || dataVec.zmask !== 0n;
    const byte = Number(dataVec.value & 0xffn);

    if (dir === 0) {
      if (activeTx) {
        if (stp) {
          events.push({
            kind: 'tx-packet',
            startCycle: activeTx.startCycle,
            endCycle: c,
            pid: activeTx.pid,
            payload: activeTx.payload,
          });
          activeTx = null;
        } else if (nxt) {
          if (hasUnknownData) {
            violations.push({
              kind: 'unknown-data',
              cycle: c,
              time: t,
              detail: `TX payload byte had X/Z (${dataBits})`,
            });
          }
          activeTx.payload.push(byte);
        }
        continue;
      }

      if (pendingRegWriteAddr !== null) {
        if (stp) {
          pendingRegWriteAddr = null;
        } else if (nxt) {
          if (hasUnknownData) {
            violations.push({
              kind: 'unknown-data',
              cycle: c,
              time: t,
              detail: `Register write data had X/Z (${dataBits})`,
            });
          }
          events.push({
            kind: 'reg-write',
            cycle: c,
            time: t,
            addr: pendingRegWriteAddr,
            value: byte,
          });
        }
        continue;
      }

      // Idle or TXCMD on Link->PHY bus
      if (!stp && !hasUnknownData && byte !== 0x00) {
        const cmdType = byte & 0xc0;
        if (cmdType === 0x40 && nxt) {
          activeTx = { startCycle: c, pid: byte & 0x0f, payload: [] };
        } else if (cmdType === 0x80 && nxt) {
          pendingRegWriteAddr = byte & 0x3f;
        } else if (cmdType === 0xc0 && nxt) {
          pendingRegReadAddr = byte & 0x3f;
        }
      } else if (hasUnknownData && nxt) {
        violations.push({
          kind: 'unknown-data',
          cycle: c,
          time: t,
          detail: `TXCMD had X/Z (${dataBits}) while NXT=1`,
        });
      }
    } else {
      // DIR == 1: PHY -> Link
      if (pendingRegReadAddr !== null) {
        if (hasUnknownData) {
          violations.push({
            kind: 'unknown-data',
            cycle: c,
            time: t,
            detail: `Register read return byte had X/Z (${dataBits})`,
          });
        }
        events.push({
          kind: 'reg-read',
          cycle: c,
          time: t,
          addr: pendingRegReadAddr,
          value: byte,
        });
        pendingRegReadAddr = null;
        continue;
      }
      if (hasUnknownData) {
        violations.push({
          kind: 'unknown-data',
          cycle: c,
          time: t,
          detail: `PHY drove X/Z (${dataBits}) while DIR=1`,
        });
        continue;
      }
      if (nxt) {
        if (!activeRx) activeRx = { startCycle: c, payload: [] };
        activeRx.payload.push(byte);
      } else {
        const rxEvent = (byte >> 4) & 0x03;
        const rxActive = (rxEvent & 0x01) !== 0;
        if (!rxActive && activeRx) {
          events.push({
            kind: 'rx-packet',
            startCycle: activeRx.startCycle,
            endCycle: c,
            payload: activeRx.payload,
          });
          activeRx = null;
        }
        events.push({
          kind: 'rxcmd',
          cycle: c,
          time: t,
          byte,
          linestate: byte & 0x03,
          rxEvent,
        });
      }
    }
  }
  if (activeRx) {
    events.push({
      kind: 'rx-packet',
      startCycle: activeRx.startCycle,
      endCycle: edges.length - 1,
      payload: activeRx.payload,
    });
  }

  return {
    ok: violations.length === 0,
    clock: clkPath,
    turnaroundCycles,
    highZTurnarounds,
    events,
    violations,
  };
}

export function formatUartReport(report: UartDecodeReport): string {
  const hexBytes = report.bytes.map((b) => `0x${b.toString(16).padStart(2, '0')}`).join(' ');
  const words = report.words32Signed.length ? ` | int32=[${report.words32Signed.join(', ')}]` : '';
  return (
    `UART DECODE ${report.ok ? 'PASS' : 'FAIL'} (${report.line}): ${report.frames.length} bytes [${hexBytes}] ascii=${JSON.stringify(report.text)}${words}` +
    (report.framingErrors || report.parityErrors || report.unknownFrames
      ? ` (framingErr=${report.framingErrors}, parityErr=${report.parityErrors}, unknown=${report.unknownFrames})`
      : '')
  );
}

export function formatHandshakeReport(report: HandshakeDecodeReport): string {
  const beats = report.transfers
    .slice(0, 16)
    .map((x) => `${x.dataHex ?? 'pulse'}@${x.cycle}`)
    .join(', ');
  const lines = [
    `HANDSHAKE ${report.ok ? 'PASS' : 'FAIL'} (${report.clock}): ${report.transfers.length} transfers, ${report.totalStallCycles} stall cycles, ${report.violations.length} violations [${beats}]`,
  ];
  for (const v of report.violations) {
    lines.push(`  VIOLATION [${v.kind}] cycle ${v.cycle} (#${v.time}): ${v.detail}`);
  }
  return lines.join('\n');
}

export function formatUlpiReport(report: UlpiDecodeReport): string {
  const txPkts = report.events.filter((e) => e.kind === 'tx-packet').length;
  const rxPkts = report.events.filter((e) => e.kind === 'rx-packet').length;
  const lines = [
    `ULPI ${report.ok ? 'PASS' : 'FAIL'} (${report.clock}): ${txPkts} TX pkts, ${rxPkts} RX pkts, ${report.turnaroundCycles} turnarounds (${report.highZTurnarounds} high-Z), ${report.violations.length} violations`,
  ];
  for (const v of report.violations) {
    lines.push(`  VIOLATION [${v.kind}] cycle ${v.cycle} (#${v.time}): ${v.detail}`);
  }
  return lines.join('\n');
}
