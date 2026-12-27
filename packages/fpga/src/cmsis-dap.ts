/*
 * CMSIS-DAP v1 JTAG engine over 64-byte HID frames.
 *
 * Implements the exact command framing of ARM CMSIS-DAP (`DAP_INFO 0x00`,
 * `DAP_CONNECT 0x02`, `DAP_DISCONNECT 0x03`, `DAP_SWJ_CLK 0x11`,
 * `DAP_SWJ_SEQUENCE 0x12`, and `DAP_JTAG_SEQUENCE 0x14`) as verified against
 * openFPGALoader's `cmsisDAP.cpp`.
 */

import { reverseByte } from './bitstream.js';
import type { HidTransport } from './transport.js';

export const DAP_CMD_INFO = 0x00;
export const DAP_CMD_CONNECT = 0x02;
export const DAP_CMD_DISCONNECT = 0x03;
export const DAP_CMD_SWJ_CLK = 0x11;
export const DAP_CMD_SWJ_SEQUENCE = 0x12;
export const DAP_CMD_JTAG_SEQUENCE = 0x14;

export const DAP_PORT_JTAG = 0x02;
export const DAP_INFO_SERNUM = 0x03;
export const DAP_INFO_FWVERS = 0x04;
export const DAP_INFO_CAPABILITIES = 0xf0;
export const DAP_OK = 0x00;

const SEQ_TDO_CAPTURE = 0x80;
const SEQ_TMS_HIGH = 0x40;

export class CmsisDapJtag {
  private connected = false;

  constructor(readonly transport: HidTransport) {}

  async readInfoString(infoId: number): Promise<string> {
    const req = new Uint8Array([DAP_CMD_INFO, infoId]);
    const res = await this.transport.xfer(req);
    if (res[0] !== DAP_CMD_INFO) {
      throw new Error(`CMSIS-DAP INFO mismatch: expected 0x00, got 0x${res[0]?.toString(16)}`);
    }
    const len = res[1] ?? 0;
    if (len === 0) return '';
    const slice = res.subarray(2, 2 + len);
    const nul = slice.indexOf(0);
    return new TextDecoder().decode(nul >= 0 ? slice.subarray(0, nul) : slice);
  }

  async readCapabilities(): Promise<number> {
    const res = await this.transport.xfer(new Uint8Array([DAP_CMD_INFO, DAP_INFO_CAPABILITIES]));
    if (res[0] !== DAP_CMD_INFO || (res[1] ?? 0) < 1) {
      throw new Error('Failed to query CMSIS-DAP capabilities');
    }
    return res[2];
  }

  async connect(clockHz = 5_000_000): Promise<void> {
    const cap = await this.readCapabilities();
    if ((cap & 0x02) === 0) {
      throw new Error(
        `CMSIS-DAP probe does not advertise JTAG support (cap=0x${cap.toString(16)})`,
      );
    }
    const conn = await this.transport.xfer(new Uint8Array([DAP_CMD_CONNECT, DAP_PORT_JTAG]));
    if (conn[0] !== DAP_CMD_CONNECT || conn[1] !== DAP_PORT_JTAG) {
      throw new Error('CMSIS-DAP refused JTAG mode connection');
    }
    this.connected = true;
    await this.setClockHz(clockHz);
    await this.resetToIdle();
  }

  async setClockHz(clockHz: number): Promise<void> {
    const pkt = new Uint8Array(6);
    pkt[0] = DAP_CMD_SWJ_CLK;
    new DataView(pkt.buffer).setUint32(1, clockHz >>> 0, true);
    const res = await this.transport.xfer(pkt);
    if (res[0] !== DAP_CMD_SWJ_CLK || res[1] !== DAP_OK) {
      throw new Error('CMSIS-DAP SWJ_Clock command failed');
    }
  }

  async disconnect(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    await this.transport.xfer(new Uint8Array([DAP_CMD_DISCONNECT]));
  }

  /** Send <= 64 TMS transitions via `DAP_SWJ_SEQUENCE (0x12)`. */
  async swjTmsSequence(tmsBitsLsbFirst: number, bitCount: number): Promise<void> {
    if (bitCount <= 0 || bitCount > 32) {
      throw new Error(`swjTmsSequence bitCount out of range: ${bitCount}`);
    }
    const byteCount = (bitCount + 7) >> 3;
    const pkt = new Uint8Array(2 + byteCount);
    pkt[0] = DAP_CMD_SWJ_SEQUENCE;
    pkt[1] = bitCount & 0xff;
    for (let i = 0; i < byteCount; i++) {
      pkt[2 + i] = (tmsBitsLsbFirst >>> (i * 8)) & 0xff;
    }
    const res = await this.transport.xfer(pkt);
    if (res[0] !== DAP_CMD_SWJ_SEQUENCE || res[1] !== DAP_OK) {
      throw new Error('CMSIS-DAP SWJ_Sequence failed');
    }
  }

  /** 6 clocks TMS=1 (TEST_LOGIC_RESET) -> 1 clock TMS=0 (RUN_TEST_IDLE). */
  async resetToIdle(): Promise<void> {
    // Bits LSB-first: 1,1,1,1,1,1,0 = 0b0111111 = 0x3F (7 bits)
    await this.swjTmsSequence(0x3f, 7);
  }

  /** Toggle `count` clocks in `RUN_TEST_IDLE` (`TMS=0`, `TDI=0`). */
  async idleClocks(count: number): Promise<void> {
    let rem = count;
    const pktSize = this.transport.packetSize;
    while (rem > 0) {
      const pkt = new Uint8Array(pktSize);
      pkt[0] = DAP_CMD_JTAG_SEQUENCE;
      let seqCount = 0;
      let pos = 2;
      while (rem > 0 && seqCount < 6 && pos + 9 <= pktSize) {
        const n = Math.min(64, rem);
        const nBytes = (n + 7) >> 3;
        pkt[pos++] = n === 64 ? 0 : n; // TMS=0, no capture
        pos += nBytes; // zeroed TDI
        rem -= n;
        seqCount++;
      }
      pkt[1] = seqCount;
      const res = await this.transport.xfer(pkt);
      if (res[0] !== DAP_CMD_JTAG_SEQUENCE || res[1] !== DAP_OK) {
        throw new Error('CMSIS-DAP idleClocks failed');
      }
    }
  }

  /**
   * Shift an 8-bit JTAG instruction from `RUN_TEST_IDLE` and return to `RUN_TEST_IDLE`.
   * Path: IDLE -> SELECT_DR(1) -> SELECT_IR(1) -> CAPTURE_IR(0) -> SHIFT_IR(0),
   *       7 bits TMS=0 + 1 bit TMS=1 (EXIT1_IR) -> UPDATE_IR(1) -> IDLE(0).
   */
  async shiftIr(ir8: number): Promise<void> {
    const pkt = new Uint8Array(12);
    pkt[0] = DAP_CMD_JTAG_SEQUENCE;
    pkt[1] = 4; // 4 sub-sequences in one USB HID round-trip!
    // Seq 1: TMS = 1,1 (2 clocks: SELECT_DR -> SELECT_IR)
    pkt[2] = SEQ_TMS_HIGH | 2;
    pkt[3] = 0x00;
    // Seq 2: TMS = 0,0 (2 clocks: CAPTURE_IR -> SHIFT_IR) + first 7 IR bits with TMS=0 => 9 bits?
    // Keep TAP entry separate from SHIFT_IR bits so TDI bit 0 aligns cleanly!
    pkt[4] = 2; // TMS=0, 2 clocks into SHIFT_IR
    pkt[5] = 0x00;
    // Seq 3: 7 LSBs of ir8 with TMS=0
    pkt[6] = 7;
    pkt[7] = ir8 & 0x7f;
    // Seq 4: MSB (bit 7) of ir8 with TMS=1 (-> EXIT1_IR)
    pkt[8] = SEQ_TMS_HIGH | 1;
    pkt[9] = (ir8 >>> 7) & 0x01;
    const res = await this.transport.xfer(pkt);
    if (res[0] !== DAP_CMD_JTAG_SEQUENCE || res[1] !== DAP_OK) {
      throw new Error(`CMSIS-DAP shiftIr(0x${ir8.toString(16)}) failed`);
    }
    // EXIT1_IR -> UPDATE_IR(1) -> RUN_TEST_IDLE(0): 2 bits LSB-first = 0b01 = 0x01
    await this.swjTmsSequence(0x01, 2);
  }

  /**
   * Shift `bitLen` bits through `DR` starting from `RUN_TEST_IDLE` and returning to `RUN_TEST_IDLE`.
   * Captures and returns `TDO` bytes (LSB-first) when `captureTdo` is true.
   */
  async shiftDr(tx: Uint8Array | null, bitLen: number, captureTdo = true): Promise<Uint8Array> {
    if (bitLen <= 0) return new Uint8Array(0);
    // IDLE -> SELECT_DR(1) -> CAPTURE_DR(0) -> SHIFT_DR(0): 3 bits LSB-first = 0b001 = 0x01
    await this.swjTmsSequence(0x01, 3);

    const outBytes = captureTdo ? new Uint8Array((bitLen + 7) >> 3) : new Uint8Array(0);
    const bodyBits = bitLen - 1; // last bit shifts with TMS=1 (-> EXIT1_DR)
    let bitCursor = 0;

    while (bitCursor < bodyBits) {
      const pkt = new Uint8Array(this.transport.packetSize);
      pkt[0] = DAP_CMD_JTAG_SEQUENCE;
      let seqCount = 0;
      let pos = 2;
      const chunkPlans: { startBit: number; nBits: number; nBytes: number }[] = [];

      while (bitCursor < bodyBits && seqCount < 6) {
        const rem = bodyBits - bitCursor;
        const maxFreeBytes = this.transport.packetSize - pos - 2;
        if (maxFreeBytes <= 0) break;
        const maxBitsThisSeq = Math.min(64, maxFreeBytes * 8, rem);
        // Prefer byte-multiple chunks except on the final partial body chunk so TDO bytes align cleanly
        const nBits = maxBitsThisSeq >= 8 && rem >= 8 ? maxBitsThisSeq & ~7 : maxBitsThisSeq;
        if (nBits <= 0) break;
        const nBytes = (nBits + 7) >> 3;
        pkt[pos++] = (captureTdo ? SEQ_TDO_CAPTURE : 0) | (nBits === 64 ? 0 : nBits);
        for (let b = 0; b < nBytes; b++) {
          pkt[pos + b] = tx
            ? extractBitSliceByte(tx, bitCursor + b * 8, Math.min(8, nBits - b * 8))
            : 0;
        }
        pos += nBytes;
        chunkPlans.push({ startBit: bitCursor, nBits, nBytes });
        bitCursor += nBits;
        seqCount++;
      }

      pkt[1] = seqCount;
      const res = await this.transport.xfer(pkt);
      if (res[0] !== DAP_CMD_JTAG_SEQUENCE || res[1] !== DAP_OK) {
        throw new Error('CMSIS-DAP shiftDr body sequence failed');
      }
      if (captureTdo) {
        let rPos = 2;
        for (const plan of chunkPlans) {
          writeCapturedBits(
            outBytes,
            plan.startBit,
            res.subarray(rPos, rPos + plan.nBytes),
            plan.nBits,
          );
          rPos += plan.nBytes;
        }
      }
    }

    // Final bit (`bitLen - 1`) with TMS=1 (-> EXIT1_DR), then UPDATE_DR(1) -> IDLE(0)
    const lastBitVal = tx ? ((tx[bodyBits >> 3] ?? 0) >>> (bodyBits & 7)) & 1 : 0;
    const endPkt = new Uint8Array(9);
    endPkt[0] = DAP_CMD_JTAG_SEQUENCE;
    endPkt[1] = 3;
    endPkt[2] = (captureTdo ? SEQ_TDO_CAPTURE : 0) | SEQ_TMS_HIGH | 1;
    endPkt[3] = lastBitVal;
    // UPDATE_DR (TMS=1, 1 clock)
    endPkt[4] = SEQ_TMS_HIGH | 1;
    endPkt[5] = 0;
    // RUN_TEST_IDLE (TMS=0, 1 clock)
    endPkt[6] = 1;
    endPkt[7] = 0;
    const endRes = await this.transport.xfer(endPkt);
    if (endRes[0] !== DAP_CMD_JTAG_SEQUENCE || endRes[1] !== DAP_OK) {
      throw new Error('CMSIS-DAP shiftDr exit sequence failed');
    }
    if (captureTdo && endRes[2] & 1) {
      outBytes[bodyBits >> 3] |= 1 << (bodyBits & 7);
    }
    return outBytes;
  }

  /**
   * High-throughput write-only `LSC_BITSTREAM_BURST` streamer: bit-reverses each payload byte
   * on the fly and packs maximal 54-byte (`6 x 64-bit` + `1 x 48-bit` = 432-bit) JTAG frames
   * per 64-byte USB HID report.
   */
  async shiftDrBitReversedStream(
    msbPayload: Uint8Array,
    onProgress?: (sentBytes: number, totalBytes: number) => void,
  ): Promise<void> {
    if (msbPayload.length === 0) return;
    // Enter SHIFT_DR from IDLE: SELECT_DR(1) -> CAPTURE_DR(0) -> SHIFT_DR(0)
    await this.swjTmsSequence(0x01, 3);

    const pktSize = this.transport.packetSize;
    const totalBytes = msbPayload.length;
    let byteOffset = 0;
    let lastReported = 0;

    // Stream all full bytes except the very last byte (whose MSB needs TMS=1 -> EXIT1_DR)
    const streamLimit = totalBytes - 1;
    const pkt = new Uint8Array(pktSize);
    while (byteOffset < streamLimit) {
      pkt.fill(0);
      pkt[0] = DAP_CMD_JTAG_SEQUENCE;
      let seqCount = 0;
      let pos = 2;
      while (byteOffset < streamLimit && seqCount < 7 && pos + 2 <= pktSize) {
        const free = pktSize - pos - 1;
        const take = Math.min(8, free, streamLimit - byteOffset);
        if (take <= 0) break;
        const bits = take * 8;
        pkt[pos++] = bits === 64 ? 0 : bits;
        for (let i = 0; i < take; i++) {
          pkt[pos++] = reverseByte(msbPayload[byteOffset++]);
        }
        seqCount++;
      }
      pkt[1] = seqCount;
      const res = await this.transport.xfer(pkt);
      if (res[0] !== DAP_CMD_JTAG_SEQUENCE || res[1] !== DAP_OK) {
        throw new Error(`CMSIS-DAP bitstream burst failed at byte ${byteOffset}`);
      }
      if (onProgress && byteOffset - lastReported >= 16384) {
        lastReported = byteOffset;
        onProgress(byteOffset, totalBytes);
      }
    }

    // Final byte: 7 LSBs with TMS=0, final bit 7 with TMS=1 (-> EXIT1_DR), UPDATE_DR(1), IDLE(0)
    const finalRev = reverseByte(msbPayload[totalBytes - 1]);
    const tail = new Uint8Array(11);
    tail[0] = DAP_CMD_JTAG_SEQUENCE;
    tail[1] = 4;
    tail[2] = 7;
    tail[3] = finalRev & 0x7f;
    tail[4] = SEQ_TMS_HIGH | 1;
    tail[5] = (finalRev >>> 7) & 1;
    tail[6] = SEQ_TMS_HIGH | 1;
    tail[7] = 0;
    tail[8] = 1;
    tail[9] = 0;
    const tailRes = await this.transport.xfer(tail);
    if (tailRes[0] !== DAP_CMD_JTAG_SEQUENCE || tailRes[1] !== DAP_OK) {
      throw new Error('CMSIS-DAP final bitstream byte failed');
    }
    onProgress?.(totalBytes, totalBytes);
  }
}

function extractBitSliceByte(src: Uint8Array, startBit: number, nBits: number): number {
  let out = 0;
  for (let i = 0; i < nBits; i++) {
    const bitIdx = startBit + i;
    const b = ((src[bitIdx >> 3] ?? 0) >>> (bitIdx & 7)) & 1;
    out |= b << i;
  }
  return out;
}

function writeCapturedBits(
  dst: Uint8Array,
  startBit: number,
  rxBytes: Uint8Array,
  nBits: number,
): void {
  for (let i = 0; i < nBits; i++) {
    const b = ((rxBytes[i >> 3] ?? 0) >>> (i & 7)) & 1;
    if (b) {
      const idx = startBit + i;
      dst[idx >> 3] |= 1 << (idx & 7);
    }
  }
}
