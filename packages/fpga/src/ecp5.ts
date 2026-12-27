/*
 * Lattice ECP5 JTAG programmer (SRAM live configuration + status diagnostics)
 * and Muse Lab iCELink SPI NOR flash sector programmer (`ID_DAP_Vendor13 = 0x8D`).
 */

import { parseLatticeBitstream, type ParsedLatticeBitstream } from './bitstream.js';
import { CmsisDapJtag } from './cmsis-dap.js';
import type { HidTransport } from './transport.js';

export const ECP5_IR_IDCODE = 0xe0;
export const ECP5_IR_PRELOAD = 0x1c;
export const ECP5_IR_ER1 = 0x32;
export const ECP5_IR_ER2 = 0x38;
export const ECP5_IR_READ_STATUS = 0x3c;
export const ECP5_IR_INIT_ADDRESS = 0x46;
export const ECP5_IR_BITSTREAM_BURST = 0x7a;
export const ECP5_IR_REFRESH = 0x79;
export const ECP5_IR_ISC_ENABLE = 0xc6;
export const ECP5_IR_ISC_ERASE = 0x0e;
export const ECP5_IR_ISC_DISABLE = 0x26;
export const ECP5_IR_CHECK_BUSY = 0xf0;
export const ECP5_IR_BYPASS = 0xff;

export const ECP5_DEVICES: Readonly<Record<number, string>> = {
  0x21111043: 'LFE5U-12F',
  0x41111043: 'LFE5U-25F',
  0x41112043: 'LFE5U-45F',
  0x41113043: 'LFE5U-85F',
  0x01111043: 'LFE5UM-25F',
  0x01112043: 'LFE5UM-45F',
  0x01113043: 'LFE5UM-85F',
  0x81111043: 'LFE5UM5G-25F',
  0x81112043: 'LFE5UM5G-45F',
  0x81113043: 'LFE5UM5G-85F',
};

export const SPI_FLASH_NAMES: Readonly<Record<number, { name: string; sizeBytes: number }>> = {
  0xef4015: { name: 'W25Q16 (2 MB)', sizeBytes: 2 * 1024 * 1024 },
  0xef4016: { name: 'W25Q32 (4 MB)', sizeBytes: 4 * 1024 * 1024 },
  0xef4017: { name: 'W25Q64 (8 MB)', sizeBytes: 8 * 1024 * 1024 },
  0xef4018: { name: 'W25Q128 (16 MB)', sizeBytes: 16 * 1024 * 1024 },
  0xef4019: { name: 'W25Q256 (32 MB)', sizeBytes: 32 * 1024 * 1024 },
};

// iCELink Vendor HID extension (`icesprog.c`)
const ID_DAP_VENDOR13 = 0x8d;
const CMD_FLASH_GET_INFO = 0x00;
const CMD_FLASH_TRANSACTION_START = 0x01;
const CMD_FLASH_TRANSACTION_END = 0x02;
const CMD_RAM_WRITE = 0x03;
const CMD_FLASH_WRITE_SECTOR = 0x05;
const CMD_SYS_JTAG_SEL = 0x84;
const SPI_SECTOR_SIZE = 4096;
const ICELINK_RAM_CHUNK = 58;

export interface Ecp5StatusFlags {
  raw: number;
  done: boolean;
  iscEnabled: boolean;
  busy: boolean;
  fail: boolean;
  cfgCheckError: number;
}

export interface FpgaBoardInfo {
  serialNumber: string;
  boardName: string;
  isIcelink: boolean;
  flashId: number | null;
  flashName: string | null;
  flashSizeBytes: number | null;
  idcode: number;
  deviceName: string;
  status: Ecp5StatusFlags;
}

export function decodeEcp5Status(raw32: number): Ecp5StatusFlags {
  const u = raw32 >>> 0;
  return {
    raw: u,
    done: Boolean(u & (1 << 8)),
    iscEnabled: Boolean(u & (1 << 9)),
    busy: Boolean(u & (1 << 12)),
    fail: Boolean(u & (1 << 13)),
    cfgCheckError: (u >>> 23) & 0x0f,
  };
}

export async function readEcp5Idcode(jtag: CmsisDapJtag): Promise<number> {
  await jtag.shiftIr(ECP5_IR_IDCODE);
  const rx = await jtag.shiftDr(null, 32, true);
  return new DataView(rx.buffer, rx.byteOffset, 4).getUint32(0, true);
}

export async function readEcp5Status(jtag: CmsisDapJtag): Promise<Ecp5StatusFlags> {
  await jtag.shiftIr(ECP5_IR_READ_STATUS);
  const rx = await jtag.shiftDr(new Uint8Array(4), 32, true);
  await jtag.idleClocks(64);
  const raw = new DataView(rx.buffer, rx.byteOffset, 4).getUint32(0, true);
  return decodeEcp5Status(raw);
}

async function pollEcp5NotBusy(jtag: CmsisDapJtag, maxTries = 60): Promise<void> {
  for (let i = 0; i < maxTries; i++) {
    await jtag.shiftIr(ECP5_IR_CHECK_BUSY);
    const rx = await jtag.shiftDr(new Uint8Array(1), 8, true);
    if ((rx[0] & 0x81) === 0) return;
    await jtag.idleClocks(1000);
  }
  throw new Error('ECP5 busy flag did not clear within timeout');
}

export async function selectIcelinkJtagChannel(
  transport: HidTransport,
  channel: 1 | 2 = 1,
): Promise<void> {
  const pkt = new Uint8Array([ID_DAP_VENDOR13, CMD_SYS_JTAG_SEL, channel]);
  await transport.xfer(pkt);
}

export async function probeFpgaBoard(jtag: CmsisDapJtag): Promise<FpgaBoardInfo> {
  const serial = await jtag.readInfoString(0x03).catch(() => '');
  const prefix = serial.slice(0, 4);
  const isIcelink =
    jtag.transport.vendorId === 0x1d50 ||
    prefix === '0700' ||
    prefix === '0710' ||
    prefix === '0720';

  let boardName = jtag.transport.productName || 'CMSIS-DAP ECP5 Board';
  if (prefix === '0710') boardName = 'Muse Lab iCESugar-Pro';
  else if (prefix === '0700') boardName = 'Muse Lab iCESugar';
  else if (prefix === '0720') boardName = 'Muse Lab iCESugar-Nano';

  let flashId: number | null = null;
  let flashName: string | null = null;
  let flashSizeBytes: number | null = null;

  if (isIcelink) {
    try {
      await selectIcelinkJtagChannel(jtag.transport, 1);
      const fres = await jtag.transport.xfer(new Uint8Array([ID_DAP_VENDOR13, CMD_FLASH_GET_INFO]));
      const fid = ((fres[1] ?? 0) | ((fres[2] ?? 0) << 8) | ((fres[3] ?? 0) << 16)) >>> 0;
      if (fid && fid !== 0xffffff) {
        flashId = fid;
        const meta = SPI_FLASH_NAMES[fid];
        flashName = meta ? meta.name : `SPI Flash 0x${fid.toString(16)}`;
        flashSizeBytes = meta ? meta.sizeBytes : 16 * 1024 * 1024;
      }
    } catch {
      // Standard CMSIS-DAP probe without iCELink Vendor13 extension
    }
  }

  await jtag.connect(5_000_000);
  const idcode = await readEcp5Idcode(jtag);
  const deviceName =
    ECP5_DEVICES[idcode] ?? `Unknown JTAG ID 0x${idcode.toString(16).padStart(8, '0')}`;
  const status = await readEcp5Status(jtag);

  return {
    serialNumber: serial,
    boardName,
    isIcelink,
    flashId,
    flashName,
    flashSizeBytes,
    idcode,
    deviceName,
    status,
  };
}

/**
 * Load a `.bit` file directly into volatile ECP5 SRAM over JTAG (`LSC_BITSTREAM_BURST`).
 * Safe & non-destructive: touches zero SPI NOR flash sectors.
 */
export async function programEcp5Sram(
  jtag: CmsisDapJtag,
  bitBytes: Uint8Array,
  onProgress?: (sentBytes: number, totalBytes: number) => void,
): Promise<{ parsed: ParsedLatticeBitstream; status: Ecp5StatusFlags }> {
  const parsed = parseLatticeBitstream(bitBytes);
  const chipId = await readEcp5Idcode(jtag);
  if (parsed.idcode !== null && chipId !== parsed.idcode) {
    throw new Error(
      `IDCODE mismatch: bitstream targets 0x${parsed.idcode.toString(16).padStart(8, '0')}, ` +
        `connected silicon is 0x${chipId.toString(16).padStart(8, '0')}`,
    );
  }

  // 1. PRELOAD (26 bytes of 0xFF)
  const preloadBuf = new Uint8Array(26).fill(0xff);
  await jtag.shiftIr(ECP5_IR_PRELOAD);
  await jtag.shiftDr(preloadBuf, 26 * 8, false);

  // 2. ISC_ENABLE (0xC6, operand 0x00 = SRAM offline mode)
  await jtag.shiftIr(ECP5_IR_ISC_ENABLE);
  await jtag.shiftDr(new Uint8Array([0x00]), 8, false);
  await jtag.idleClocks(1000);
  await pollEcp5NotBusy(jtag);

  // 3. ISC_ERASE (0x0E, operand 0x01 = SRAM erase)
  await jtag.shiftIr(ECP5_IR_ISC_ERASE);
  await jtag.shiftDr(new Uint8Array([0x01]), 8, false);
  await jtag.idleClocks(1000);
  await pollEcp5NotBusy(jtag);

  // 4. LSC_INIT_ADDRESS (0x46)
  await jtag.shiftIr(ECP5_IR_INIT_ADDRESS);
  await jtag.idleClocks(1000);

  // 5. LSC_BITSTREAM_BURST (0x7A) + bit-reversed configuration payload
  await jtag.shiftIr(ECP5_IR_BITSTREAM_BURST);
  await jtag.idleClocks(2);
  await jtag.shiftDrBitReversedStream(parsed.cfgPayload, onProgress);
  await jtag.idleClocks(1000);

  const midStatus = await readEcp5Status(jtag);
  if (midStatus.cfgCheckError !== 0 || midStatus.fail) {
    await jtag.shiftIr(ECP5_IR_ISC_DISABLE);
    await jtag.idleClocks(1000);
    throw new Error(
      `ECP5 rejected SRAM bitstream (CRC/cfgCheck=${midStatus.cfgCheckError}, status=0x${midStatus.raw.toString(16)})`,
    );
  }

  // 6. BYPASS + ISC_DISABLE (0x26) -> wake user fabric
  await jtag.shiftIr(ECP5_IR_BYPASS);
  await jtag.shiftIr(ECP5_IR_ISC_DISABLE);
  await jtag.idleClocks(1000);
  await pollEcp5NotBusy(jtag);
  await jtag.shiftIr(ECP5_IR_BYPASS);
  const finalStatus = await readEcp5Status(jtag);
  await jtag.resetToIdle();

  if (!finalStatus.done) {
    throw new Error(
      `ECP5 DONE flag stayed low after SRAM load (status=0x${finalStatus.raw.toString(16)})`,
    );
  }
  return { parsed, status: finalStatus };
}

/**
 * Write a `.bit` file persistently into iCELink SPI NOR flash using 4 KB sector
 * writes (`CMD_FLASH_WRITE_SECTOR`), avoiding slow 32 MB full-chip erases.
 */
export async function programIcelinkSpiFlash(
  transport: HidTransport,
  bitBytes: Uint8Array,
  flashOffset = 0,
  onProgress?: (writtenBytes: number, totalBytes: number) => void,
): Promise<{ sectorsWritten: number; parsed: ParsedLatticeBitstream }> {
  if ((flashOffset & (SPI_SECTOR_SIZE - 1)) !== 0) {
    throw new Error(`SPI flash offset 0x${flashOffset.toString(16)} must be 4096-byte aligned`);
  }
  const parsed = parseLatticeBitstream(bitBytes);
  const alignedLen = (bitBytes.length + SPI_SECTOR_SIZE - 1) & ~(SPI_SECTOR_SIZE - 1);
  const padded = new Uint8Array(alignedLen);
  padded.fill(0xff);
  padded.set(bitBytes);
  const sectorCount = alignedLen / SPI_SECTOR_SIZE;

  await transport.xfer(new Uint8Array([ID_DAP_VENDOR13, CMD_FLASH_TRANSACTION_START]));
  try {
    for (let s = 0; s < sectorCount; s++) {
      const secBase = s * SPI_SECTOR_SIZE;
      let raddr = 0;
      while (raddr < SPI_SECTOR_SIZE) {
        const count = Math.min(ICELINK_RAM_CHUNK, SPI_SECTOR_SIZE - raddr);
        const pkt = new Uint8Array(6 + count);
        pkt[0] = ID_DAP_VENDOR13;
        pkt[1] = CMD_RAM_WRITE;
        const dv = new DataView(pkt.buffer);
        dv.setUint16(2, raddr, true);
        dv.setUint16(4, count, true);
        pkt.set(padded.subarray(secBase + raddr, secBase + raddr + count), 6);
        await transport.xfer(pkt);
        raddr += count;
      }

      const wrPkt = new Uint8Array(6);
      wrPkt[0] = ID_DAP_VENDOR13;
      wrPkt[1] = CMD_FLASH_WRITE_SECTOR;
      new DataView(wrPkt.buffer).setUint32(2, (flashOffset + secBase) >>> 0, true);
      await transport.xfer(wrPkt, 10_000);
      onProgress?.(Math.min(bitBytes.length, secBase + SPI_SECTOR_SIZE), bitBytes.length);
    }
  } finally {
    await transport.xfer(new Uint8Array([ID_DAP_VENDOR13, CMD_FLASH_TRANSACTION_END]));
  }

  return { sectorsWritten: sectorCount, parsed };
}
