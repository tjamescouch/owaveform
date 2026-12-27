// Headless e2e tests for the standalone WebHID Board menu (@owaveform/fpga integration) in @owaveform/app.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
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
  ECP5_IR_READ_STATUS,
  OWLA_MAGIC,
  type HidTransport,
} from '@owaveform/fpga';

class AppMockEcp5Hid implements HidTransport {
  readonly packetSize = 64;
  readonly vendorId = 0x1d50;
  readonly productId = 0x602b;
  readonly productName = 'iCELink CMSIS-DAP';

  private tap = 'RESET';
  private curIr = 0xff;
  private irShift = 0;
  private irPos = 0;
  private dr = new Uint8Array(64);
  private drPos = 0;
  private isc = false;
  done = true;
  sramBytes = 0;
  spiSectors = 0;
  er1 = new Uint8Array(32);

  async close(): Promise<void> {}

  async xfer(tx: Uint8Array): Promise<Uint8Array> {
    const res = new Uint8Array(64);
    const cmd = tx[0];
    if (cmd === 0x8d) {
      res[0] = 0x8d;
      if (tx[1] === 0x00) {
        res[1] = 0x19;
        res[2] = 0x40;
        res[3] = 0xef;
      } else if (tx[1] === 0x05) {
        this.spiSectors++;
      }
      return res;
    }
    if (cmd === DAP_CMD_INFO) {
      res[0] = DAP_CMD_INFO;
      if (tx[1] === 0xf0) {
        res[1] = 1;
        res[2] = 0x03;
      } else if (tx[1] === 0x03) {
        const s = new TextEncoder().encode('0710CAFE');
        res[1] = s.length;
        res.set(s, 2);
      }
      return res;
    }
    if (cmd === DAP_CMD_CONNECT) {
      res[0] = DAP_CMD_CONNECT;
      res[1] = DAP_PORT_JTAG;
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
        this.step(((tx[2 + (i >> 3)] ?? 0) >>> (i & 7)) & 1, 0);
      }
      res[0] = cmd;
      res[1] = DAP_OK;
      return res;
    }
    if (cmd === DAP_CMD_JTAG_SEQUENCE) {
      res[0] = cmd;
      res[1] = DAP_OK;
      const cnt = tx[1];
      let p = 2;
      let op = 2;
      for (let s = 0; s < cnt; s++) {
        const info = tx[p++];
        const nb = (info & 0x3f) === 0 ? 64 : info & 0x3f;
        const tms = (info >>> 6) & 1;
        const cap = Boolean(info & 0x80);
        const bytes = (nb + 7) >> 3;
        for (let b = 0; b < nb; b++) {
          const tdi = ((tx[p + (b >> 3)] ?? 0) >>> (b & 7)) & 1;
          const tdo = this.step(tms, tdi);
          if (cap && tdo) res[op + (b >> 3)] |= 1 << (b & 7);
        }
        p += bytes;
        if (cap) op += bytes;
      }
      return res;
    }
    return res;
  }

  private step(tms: number, tdi: number): number {
    let tdo = 0;
    switch (this.tap) {
      case 'RESET':
        this.tap = tms ? 'RESET' : 'IDLE';
        break;
      case 'IDLE':
        this.tap = tms ? 'SELECT_DR' : 'IDLE';
        break;
      case 'SELECT_DR':
        this.tap = tms ? 'SELECT_IR' : 'CAPTURE_DR';
        break;
      case 'SELECT_IR':
        this.tap = tms ? 'RESET' : 'CAPTURE_IR';
        break;
      case 'CAPTURE_IR':
        this.irShift = 1;
        this.irPos = 0;
        this.tap = tms ? 'EXIT1_IR' : 'SHIFT_IR';
        break;
      case 'SHIFT_IR':
        tdo = this.irShift & 1;
        if (this.irPos < 8)
          this.irShift = (this.irShift & ~(1 << this.irPos)) | (tdi << this.irPos);
        this.irPos++;
        if (tms) this.tap = 'EXIT1_IR';
        break;
      case 'EXIT1_IR':
        this.tap = tms ? 'UPDATE_IR' : 'PAUSE_IR';
        break;
      case 'UPDATE_IR':
        this.curIr = this.irShift & 0xff;
        if (this.curIr === ECP5_IR_ISC_DISABLE) {
          this.isc = false;
          this.done = true;
        } else if (this.curIr === ECP5_IR_BITSTREAM_BURST) {
          this.sramBytes = 0;
        }
        this.tap = tms ? 'SELECT_DR' : 'IDLE';
        break;
      case 'CAPTURE_DR':
        this.dr = new Uint8Array(64);
        if (this.curIr === ECP5_IR_IDCODE) {
          new DataView(this.dr.buffer).setUint32(0, 0x41111043, true);
        } else if (this.curIr === ECP5_IR_READ_STATUS) {
          new DataView(this.dr.buffer).setUint32(
            0,
            ((this.done ? 1 << 8 : 0) | (this.isc ? 1 << 9 : 0)) >>> 0,
            true,
          );
        } else if (this.curIr === ECP5_IR_CHECK_BUSY) {
          this.dr[0] = 0;
        } else if (this.curIr === ECP5_IR_ER1) {
          this.dr.set(this.er1);
        }
        this.drPos = 0;
        this.tap = tms ? 'EXIT1_DR' : 'SHIFT_DR';
        break;
      case 'SHIFT_DR':
        tdo = ((this.dr[this.drPos >> 3] ?? 0) >>> (this.drPos & 7)) & 1;
        if (this.curIr === ECP5_IR_BITSTREAM_BURST && (this.drPos & 7) === 0) this.sramBytes++;
        this.drPos++;
        if (tms) this.tap = 'EXIT1_DR';
        break;
      case 'EXIT1_DR':
        this.tap = tms ? 'UPDATE_DR' : 'PAUSE_DR';
        break;
      case 'UPDATE_DR':
        if (this.curIr === ECP5_IR_ISC_ENABLE) {
          this.isc = true;
          this.done = false;
        }
        this.tap = tms ? 'SELECT_DR' : 'IDLE';
        break;
      default:
        this.tap = 'IDLE';
        break;
    }
    return tdo;
  }
}

function makeBit(idcode = 0x41111043): Uint8Array {
  const hdr = new Uint8Array([0xff, 0x00, 0x50, 0x3a, 0x45, 0x00, 0xff]);
  const body = new Uint8Array(64);
  body.set([0xff, 0xff, 0xff, 0xbd, 0xb3, 0xe2, 0, 0, 0], 0);
  body[9] = (idcode >>> 24) & 0xff;
  body[10] = (idcode >>> 16) & 0xff;
  body[11] = (idcode >>> 8) & 0xff;
  body[12] = idcode & 0xff;
  const out = new Uint8Array(hdr.length + body.length);
  out.set(hdr, 0);
  out.set(body, hdr.length);
  return out;
}

beforeAll(async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, '..', 'index.html'), 'utf8');
  const body = html.match(/<body>([\s\S]*)<\/body>/)![1].replace(/<script[\s\S]*?<\/script>/, '');
  document.body.innerHTML = body;
  if (!URL.createObjectURL) URL.createObjectURL = () => 'blob:mock';
  if (!URL.revokeObjectURL) URL.revokeObjectURL = () => {};
  await import('../src/main.js');
});

describe('app WebHID Board menu integration', () => {
  it('connects to mock iCESugar-Pro over WebHID, loads SRAM, gates SPI flash on confirm, and captures OWLA trace into viewer', async () => {
    const boardBtn = document.getElementById('boardBtn')!;
    const boardMenu = document.getElementById('boardMenu')!;
    boardBtn.click();
    expect(boardMenu.classList.contains('open')).toBe(true);

    const mock = new AppMockEcp5Hid();
    const info = await (window as any).__owaveformConnectMockHid(mock);
    expect(info.deviceName).toBe('LFE5U-25F');
    expect(document.getElementById('boardSummary')!.textContent).toContain('Muse Lab iCESugar-Pro');

    const bit = makeBit();
    await (window as any).__owaveformLoadSramBytes(bit, 'transformer.bit');
    expect(mock.sramBytes).toBeGreaterThan(50);
    expect(document.getElementById('status')!.textContent).toContain(
      'transformer.bit loaded into ECP5 SRAM (DONE=1)',
    );

    // SPI flash respects confirmation cancellation
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false);
    const cancelled = await (window as any).__owaveformFlashSpiBytes(bit, 'transformer.bit', false);
    expect(cancelled).toBe(false);
    expect(mock.spiSectors).toBe(0);

    confirmSpy.mockReturnValueOnce(true);
    const confirmed = await (window as any).__owaveformFlashSpiBytes(bit, 'transformer.bit', false);
    expect(confirmed).toBe(true);
    expect(mock.spiSectors).toBe(1);
    confirmSpy.mockRestore();

    // Select `rst` and `state` in the demo waveform, generate JTAGG probe, and capture OWLA trace!
    (window as any).__owaveformClearSignals();
    (window as any).__owaveformAddSignals(['rst', 'state']);
    (document.getElementById('laDepth') as HTMLInputElement).value = '4';
    (document.getElementById('boardGenLa') as HTMLButtonElement).click();
    expect(document.getElementById('console')!.textContent).toContain('owave_jtag_la u_owave_la');

    // Populate mock ER1 with a 4-cycle OWLA frame for rst (1b) + state (2b) = 3 bits/sample
    const frame = new Uint8Array(16);
    const dv = new DataView(frame.buffer);
    dv.setUint32(0, OWLA_MAGIC, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, (3 << 1) | 1, true);
    // cycles: (rst=1,state=0)=1, (0,1)=2, (0,2)=4, (0,3)=6
    frame[8] = 1 | (2 << 3) | ((4 & 3) << 6);
    frame[9] = (4 >> 2) | (6 << 1);
    mock.er1.set(frame);

    (document.getElementById('boardCaptureLa') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 20));
    expect(document.getElementById('status')!.textContent).toContain(
      'silicon OWLA capture: 2 sigs, 4 cycles (triggered=yes)',
    );
    const displayedRows = [
      ...document.querySelectorAll<HTMLElement>('#gutterScroll .sigRow[data-sig]'),
    ].map((r) => r.dataset.sig);
    expect(displayedRows).toEqual(['top.silicon.rst', 'top.silicon.state']);
  });
});
