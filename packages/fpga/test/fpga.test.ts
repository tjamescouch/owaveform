import { describe, expect, it } from 'vitest';
import { VcdParser } from '@owaveform/vcd';
import {
  captureOwlaTraceToVcd,
  CmsisDapJtag,
  DAP_CMD_CONNECT,
  DAP_CMD_DISCONNECT,
  DAP_CMD_INFO,
  DAP_CMD_JTAG_SEQUENCE,
  DAP_CMD_SWJ_CLK,
  DAP_CMD_SWJ_SEQUENCE,
  DAP_OK,
  DAP_PORT_JTAG,
  ECP5_IR_BITSTREAM_BURST,
  ECP5_IR_CHECK_BUSY,
  ECP5_IR_ER1,
  ECP5_IR_IDCODE,
  ECP5_IR_ISC_DISABLE,
  ECP5_IR_ISC_ENABLE,
  ECP5_IR_ISC_ERASE,
  ECP5_IR_READ_STATUS,
  generateJtagLaVerilog,
  OWLA_MAGIC,
  parseLatticeBitstream,
  pollEr1RegisterToVcd,
  probeFpgaBoard,
  programEcp5Sram,
  programIcelinkSpiFlash,
  reverseByte,
  type HidTransport,
} from '../src/index.js';

function makeFakeLatticeBitstream(idcode = 0x41111043, frameBytes = 128): Uint8Array {
  const comment = 'Part: LFE5U-25F-6BG256C\0Date: 2026-12-26\0';
  const commentBytes = new TextEncoder().encode(comment);
  const header = new Uint8Array(2 + commentBytes.length + 1);
  header[0] = 0xff;
  header[1] = 0x00;
  header.set(commentBytes, 2);
  header[header.length - 1] = 0xff;

  // 3 dummy 0xFF bytes + 0xBD + 0xB3 + VERIFY_ID (0xE2 + 3 zero bytes + 4-byte BE idcode) + payload
  const body = new Uint8Array(5 + 8 + frameBytes);
  body[0] = 0xff;
  body[1] = 0xff;
  body[2] = 0xff;
  body[3] = 0xbd;
  body[4] = 0xb3;
  body[5] = 0xe2;
  body[9] = (idcode >>> 24) & 0xff;
  body[10] = (idcode >>> 16) & 0xff;
  body[11] = (idcode >>> 8) & 0xff;
  body[12] = idcode & 0xff;
  for (let i = 0; i < frameBytes; i++) {
    body[13 + i] = (i * 37 + 0xa5) & 0xff;
  }

  const full = new Uint8Array(header.length + body.length);
  full.set(header, 0);
  full.set(body, header.length);
  return full;
}

/**
 * Full IEEE 1149.1 TAP + CMSIS-DAP + iCELink + ECP5 silicon mock so the entire
 * WebHID stack is verified bit-for-bit without needing a physical USB board in CI.
 */
class MockIcelinkEcp5Transport implements HidTransport {
  readonly packetSize = 64;
  readonly vendorId = 0x1d50;
  readonly productId = 0x602b;
  readonly productName = 'iCELink CMSIS-DAP';

  idcode = 0x41111043;
  iscEnabled = false;
  sramErased = false;
  done = true;
  burstReceived: number[] = [];
  flashMemory = new Uint8Array(16384).fill(0xff);
  private sectorRam = new Uint8Array(4096);
  er1ShiftReg = new Uint8Array(64);

  private tapState = 'RESET';
  private curIr = 0xff;
  private irShift = 0;
  private irBitPos = 0;
  private drShift = new Uint8Array(64);
  private drBitPos = 0;

  async close(): Promise<void> {}

  async xfer(tx: Uint8Array): Promise<Uint8Array> {
    const res = new Uint8Array(64);
    const cmd = tx[0];

    // iCELink Vendor13 extension (0x8D)
    if (cmd === 0x8d) {
      const sub = tx[1];
      res[0] = 0x8d;
      if (sub === 0x00) {
        // CMD_FLASH_GET_INFO -> W25Q256 (0xEF4019)
        res[1] = 0x19;
        res[2] = 0x40;
        res[3] = 0xef;
      } else if (sub === 0x03) {
        // CMD_RAM_WRITE
        const dv = new DataView(tx.buffer, tx.byteOffset);
        const raddr = dv.getUint16(2, true);
        const count = dv.getUint16(4, true);
        this.sectorRam.set(tx.subarray(6, 6 + count), raddr);
      } else if (sub === 0x05) {
        // CMD_FLASH_WRITE_SECTOR
        const faddr = new DataView(tx.buffer, tx.byteOffset).getUint32(2, true);
        if (faddr + 4096 <= this.flashMemory.length) {
          this.flashMemory.set(this.sectorRam, faddr);
        }
      }
      return res;
    }

    if (cmd === DAP_CMD_INFO) {
      res[0] = DAP_CMD_INFO;
      if (tx[1] === 0xf0) {
        res[1] = 1;
        res[2] = 0x03; // SWD + JTAG
      } else if (tx[1] === 0x03) {
        const s = new TextEncoder().encode('0710ABCD'); // 0710 = iCESugar-Pro
        res[1] = s.length;
        res.set(s, 2);
      }
      return res;
    }

    if (cmd === DAP_CMD_CONNECT) {
      res[0] = DAP_CMD_CONNECT;
      res[1] = tx[1] === DAP_PORT_JTAG ? DAP_PORT_JTAG : 0;
      return res;
    }

    if (cmd === DAP_CMD_DISCONNECT || cmd === DAP_CMD_SWJ_CLK) {
      res[0] = cmd;
      res[1] = DAP_OK;
      return res;
    }

    if (cmd === DAP_CMD_SWJ_SEQUENCE) {
      const n = tx[1] === 0 ? 256 : tx[1];
      for (let i = 0; i < n; i++) {
        const tms = ((tx[2 + (i >> 3)] ?? 0) >>> (i & 7)) & 1;
        this.stepTap(tms, 0);
      }
      res[0] = DAP_CMD_SWJ_SEQUENCE;
      res[1] = DAP_OK;
      return res;
    }

    if (cmd === DAP_CMD_JTAG_SEQUENCE) {
      res[0] = DAP_CMD_JTAG_SEQUENCE;
      res[1] = DAP_OK;
      const seqCount = tx[1];
      let p = 2;
      let outP = 2;
      for (let s = 0; s < seqCount; s++) {
        const info = tx[p++];
        const nBits = (info & 0x3f) === 0 ? 64 : info & 0x3f;
        const tms = (info >>> 6) & 1;
        const cap = Boolean(info & 0x80);
        const nBytes = (nBits + 7) >> 3;
        for (let b = 0; b < nBits; b++) {
          const tdi = ((tx[p + (b >> 3)] ?? 0) >>> (b & 7)) & 1;
          const tdo = this.stepTap(tms, tdi);
          if (cap && tdo) {
            res[outP + (b >> 3)] |= 1 << (b & 7);
          }
        }
        p += nBytes;
        if (cap) outP += nBytes;
      }
      return res;
    }

    throw new Error(`Unhandled mock HID command 0x${cmd.toString(16)}`);
  }

  private stepTap(tms: number, tdi: number): number {
    let tdo = 0;
    switch (this.tapState) {
      case 'RESET':
        this.tapState = tms ? 'RESET' : 'IDLE';
        break;
      case 'IDLE':
        this.tapState = tms ? 'SELECT_DR' : 'IDLE';
        break;
      case 'SELECT_DR':
        this.tapState = tms ? 'SELECT_IR' : 'CAPTURE_DR';
        break;
      case 'SELECT_IR':
        this.tapState = tms ? 'RESET' : 'CAPTURE_IR';
        break;
      case 'CAPTURE_IR':
        this.irShift = 0x01;
        this.irBitPos = 0;
        this.tapState = tms ? 'EXIT1_IR' : 'SHIFT_IR';
        break;
      case 'SHIFT_IR':
        tdo = this.irShift & 1;
        if (this.irBitPos < 8) {
          this.irShift = (this.irShift & ~(1 << this.irBitPos)) | (tdi << this.irBitPos);
        }
        this.irBitPos++;
        if (tms) this.tapState = 'EXIT1_IR';
        break;
      case 'EXIT1_IR':
        this.tapState = tms ? 'UPDATE_IR' : 'PAUSE_IR';
        break;
      case 'UPDATE_IR':
        this.curIr = this.irShift & 0xff;
        if (this.curIr === ECP5_IR_ISC_DISABLE) {
          this.iscEnabled = false;
          this.done = this.burstReceived.length > 0;
        } else if (this.curIr === ECP5_IR_BITSTREAM_BURST) {
          this.burstReceived = [];
        }
        this.tapState = tms ? 'SELECT_DR' : 'IDLE';
        break;
      case 'CAPTURE_DR':
        this.loadDrForCapture();
        this.drBitPos = 0;
        this.tapState = tms ? 'EXIT1_DR' : 'SHIFT_DR';
        break;
      case 'SHIFT_DR':
        tdo = ((this.drShift[this.drBitPos >> 3] ?? 0) >>> (this.drBitPos & 7)) & 1;
        if (this.curIr === ECP5_IR_BITSTREAM_BURST) {
          const byteIdx = this.drBitPos >> 3;
          if ((this.drBitPos & 7) === 0) this.burstReceived.push(0);
          if (tdi) this.burstReceived[byteIdx] |= 1 << (this.drBitPos & 7);
        } else if (this.drBitPos < this.drShift.length * 8) {
          if (tdi) this.drShift[this.drBitPos >> 3] |= 1 << (this.drBitPos & 7);
          else this.drShift[this.drBitPos >> 3] &= ~(1 << (this.drBitPos & 7));
        }
        this.drBitPos++;
        if (tms) this.tapState = 'EXIT1_DR';
        break;
      case 'EXIT1_DR':
        this.tapState = tms ? 'UPDATE_DR' : 'PAUSE_DR';
        break;
      case 'UPDATE_DR':
        if (this.curIr === ECP5_IR_ISC_ENABLE) {
          this.iscEnabled = true;
          this.done = false;
        } else if (this.curIr === ECP5_IR_ISC_ERASE) {
          this.sramErased = true;
        }
        this.tapState = tms ? 'SELECT_DR' : 'IDLE';
        break;
      default:
        this.tapState = tms ? 'RESET' : 'IDLE';
        break;
    }
    return tdo;
  }

  private loadDrForCapture(): void {
    this.drShift = new Uint8Array(Math.max(64, this.er1ShiftReg.length));
    const dv = new DataView(this.drShift.buffer);
    if (this.curIr === ECP5_IR_IDCODE) {
      dv.setUint32(0, this.idcode, true);
    } else if (this.curIr === ECP5_IR_READ_STATUS) {
      let st = 0;
      if (this.done) st |= 1 << 8;
      if (this.iscEnabled) st |= 1 << 9;
      dv.setUint32(0, st >>> 0, true);
    } else if (this.curIr === ECP5_IR_CHECK_BUSY) {
      this.drShift[0] = 0x00;
    } else if (this.curIr === ECP5_IR_ER1) {
      this.drShift.set(this.er1ShiftReg);
    }
  }
}

describe('@owaveform/fpga', () => {
  it('parses Lattice ECP5 .bit headers, VERIFY_ID, and bit-reverses bytes accurately', () => {
    expect(reverseByte(0b10110001)).toBe(0b10001101);
    const bit = makeFakeLatticeBitstream(0x41111043, 96);
    const parsed = parseLatticeBitstream(bit);
    expect(parsed.headers.Part).toBe('LFE5U-25F-6BG256C');
    expect(parsed.idcode).toBe(0x41111043);
    expect(parsed.preamble).toBe(0xb3bdffff);
    expect(parsed.cfgPayload[0]).toBe(0xff);
    expect(parsed.cfgPayload[3]).toBe(0xbd);
    expect(parsed.cfgPayload[4]).toBe(0xb3);
  });

  it('probes iCESugar-Pro board, loads SRAM over CMSIS-DAP JTAG, and writes 4 KB SPI sectors', async () => {
    const mock = new MockIcelinkEcp5Transport();
    const jtag = new CmsisDapJtag(mock);

    const info = await probeFpgaBoard(jtag);
    expect(info.boardName).toBe('Muse Lab iCESugar-Pro');
    expect(info.flashName).toBe('W25Q256 (32 MB)');
    expect(info.idcode).toBe(0x41111043);
    expect(info.deviceName).toBe('LFE5U-25F');
    expect(info.status.done).toBe(true);

    const bit = makeFakeLatticeBitstream(0x41111043, 140);
    const { parsed, status } = await programEcp5Sram(jtag, bit);
    expect(mock.sramErased).toBe(true);
    expect(status.done).toBe(true);
    expect(mock.burstReceived.length).toBe(parsed.cfgPayload.length);
    // Every byte shifted over JTAG LSC_BITSTREAM_BURST must equal reverseByte(cfgPayload[i])
    for (let i = 0; i < parsed.cfgPayload.length; i++) {
      expect(mock.burstReceived[i]).toBe(reverseByte(parsed.cfgPayload[i]));
    }

    // Wrong target IDCODE must be refused before erasing SRAM
    const wrongBit = makeFakeLatticeBitstream(0x41113043, 32);
    await expect(programEcp5Sram(jtag, wrongBit)).rejects.toThrow(/IDCODE mismatch/);

    // Persistent SPI flash 4 KB sector write
    const smallFlashImg = makeFakeLatticeBitstream(0x41111043, 4200);
    const flashRes = await programIcelinkSpiFlash(mock, smallFlashImg, 0);
    expect(flashRes.sectorsWritten).toBe(2);
    expect(mock.flashMemory.subarray(0, smallFlashImg.length)).toEqual(smallFlashImg);
    await jtag.disconnect();
  });

  it('generates JTAGG logic analyzer Verilog and decodes both OWLA ring captures and dtop2 ER1 polls to VCD', async () => {
    const signals = [
      { name: 'rst', width: 1 },
      { name: 'state', width: 3 },
      { name: 'rxd', width: 8 },
    ];
    const gen = generateJtagLaVerilog({ signals, depth: 4, triggerExpr: 'rxv' });
    expect(gen.sampleWidth).toBe(12);
    expect(gen.totalShiftBits).toBe(64 + 4 * 12);
    expect(gen.verilog).toContain('JTAGG u_jtagg');
    expect(gen.verilog).toContain("32'h4F574C41");

    // Pack a 4-cycle OWLA frame into mock.er1ShiftReg:
    // cycle 0: rst=1, state=0, rxd=0x00
    // cycle 1: rst=0, state=1, rxd=0x41
    // cycle 2: rst=0, state=2, rxd=0x42
    // cycle 3: rst=0, state=4, rxd=0x7F
    const mock = new MockIcelinkEcp5Transport();
    const frame = new Uint8Array(16);
    const dv = new DataView(frame.buffer);
    dv.setUint32(0, OWLA_MAGIC, true);
    dv.setUint16(4, 4, true); // depth = 4
    dv.setUint16(6, (12 << 1) | 1, true); // sampleWidth=12, capturedDone=1

    const samples = [
      (0x00 << 4) | (0 << 1) | 1,
      (0x41 << 4) | (1 << 1) | 0,
      (0x42 << 4) | (2 << 1) | 0,
      (0x7f << 4) | (4 << 1) | 0,
    ];
    let bitPos = 64;
    for (const s of samples) {
      for (let b = 0; b < 12; b++) {
        if ((s >>> b) & 1) frame[bitPos >> 3] |= 1 << (bitPos & 7);
        bitPos++;
      }
    }
    mock.er1ShiftReg = frame;

    const jtag = new CmsisDapJtag(mock);
    await jtag.connect();
    const cap = await captureOwlaTraceToVcd(jtag, signals, 4, { prefix: 'la' });
    expect(cap.capturedDone).toBe(true);

    const parser = new VcdParser();
    parser.push(cap.vcd);
    const vcdDoc = parser.end();
    const stateSig = vcdDoc.vars.find((s) => s.path.endsWith('la.state'));
    const rxdSig = vcdDoc.vars.find((s) => s.path.endsWith('la.rxd'));
    expect(stateSig).toBeDefined();
    expect(rxdSig).toBeDefined();
    expect(vcdDoc.changes.get(stateSig!.path)?.map((c) => c[1])).toEqual([0, 1, 2, 4]);
    expect(vcdDoc.changes.get(rxdSig!.path)?.map((c) => c[1])).toEqual([0x00, 0x41, 0x42, 0x7f]);

    // Also test dtop2.v 128-bit live ER1 poll mode
    const dtopReg = new Uint8Array(17);
    new DataView(dtopReg.buffer).setUint32(0, 0x12345678, true); // dbg
    dtopReg[4] = 0x5a;
    dtopReg[5] = 0x99; // rxd
    dtopReg[8] = 1; // ndone = 1
    dtopReg[14] = 4; // state = 4
    dtopReg[15] = 0xa5;
    mock.er1ShiftReg = dtopReg;

    const livePoll = await pollEr1RegisterToVcd(jtag, undefined, { samples: 3, intervalMs: 0 });
    const p2 = new VcdParser();
    p2.push(livePoll.vcd);
    const doc2 = p2.end();
    const ndoneSig = doc2.vars.find((s) => s.path.endsWith('hw.ndone'));
    expect(doc2.changes.get(ndoneSig!.path)?.[0]?.[1]).toBe(1);
  });
});
