/*
 * Lattice ECP5 `.bit` header & configuration-frame parser.
 *
 * Matches openFPGALoader's `LatticeBitParser` (`0xFF 0x00 ... 0xFF` comment area,
 * `0xFF 0xFF 0xFF 0xBD 0xB3` preamble, `VERIFY_ID = 0xE2` target IDCODE extraction,
 * and MSB->LSB byte bit-reversal for JTAG `LSC_BITSTREAM_BURST`).
 */

export interface ParsedLatticeBitstream {
  headers: Record<string, string>;
  preambleOffset: number;
  preamble: number;
  idcode: number | null;
  /** Slices from `_endHeader` (3 dummy 0xFF bytes + preamble + frames) for JTAG burst. */
  cfgPayload: Uint8Array;
  /** Full raw `.bit` file bytes for SPI NOR flash sector writes. */
  rawBytes: Uint8Array;
}

const BIT_REV_TABLE = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let v = i;
    let r = 0;
    for (let b = 0; b < 8; b++) {
      r = (r << 1) | (v & 1);
      v >>= 1;
    }
    t[i] = r;
  }
  return t;
})();

export function reverseByte(b: number): number {
  return BIT_REV_TABLE[b & 0xff];
}

export function reverseBytesCopy(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    out[i] = BIT_REV_TABLE[src[i]];
  }
  return out;
}

export function parseLatticeBitstream(raw: Uint8Array): ParsedLatticeBitstream {
  if (raw.length < 16) {
    throw new Error('Bitstream too small (< 16 bytes)');
  }
  let pos = 0;
  // Optional Radiant 'LSCC' 4-byte magic
  if (raw[0] === 0x4c && raw[1] === 0x53 && raw[2] === 0x43 && raw[3] === 0x43) {
    pos += 4;
  }
  const headers: Record<string, string> = {};
  let endHeader = pos;

  if (raw[pos] === 0xff && raw[pos + 1] === 0x00) {
    const commentStart = pos + 2;
    let commentEnd = -1;
    for (let i = commentStart; i < raw.length; i++) {
      if (raw[i] === 0xff) {
        commentEnd = i;
        break;
      }
    }
    if (commentEnd < 0) {
      throw new Error('Invalid Lattice bitstream: unterminated 0xFF00 comment header');
    }
    const dec = new TextDecoder('utf-8', { fatal: false });
    const commentStr = dec.decode(raw.subarray(commentStart, commentEnd));
    for (const entry of commentStr.split('\0')) {
      const colon = entry.indexOf(':');
      if (colon > 0) {
        const k = entry.slice(0, colon).trim();
        const v = entry.slice(colon + 1).trim();
        if (k) headers[k] = v;
      }
    }
    endHeader = commentEnd;
  }

  // Locate 0xB3 preamble key preceded by 0xFF 0xFF 0xFF (0xBD | 0xBF | 0xBE)
  let b3Pos = -1;
  for (let i = Math.max(endHeader + 4, 4); i < Math.min(raw.length, endHeader + 4096); i++) {
    if (
      raw[i] === 0xb3 &&
      (raw[i - 1] === 0xbd || raw[i - 1] === 0xbf || raw[i - 1] === 0xbe) &&
      raw[i - 2] === 0xff &&
      raw[i - 3] === 0xff
    ) {
      b3Pos = i;
      break;
    }
  }
  if (b3Pos < 4) {
    throw new Error('Invalid Lattice bitstream: 0xFFFFBDB3 preamble not found');
  }
  const alignedStart = b3Pos - 4;
  const dv = new DataView(raw.buffer, raw.byteOffset + alignedStart + 1, 4);
  const preamble = dv.getUint32(0, true);

  let idcode: number | null = null;
  if (raw[b3Pos - 1] === 0xbd) {
    idcode = extractVerifyId(raw, b3Pos + 1);
  }

  return {
    headers,
    preambleOffset: alignedStart,
    preamble,
    idcode,
    cfgPayload: raw.subarray(alignedStart),
    rawBytes: raw,
  };
}

function extractVerifyId(raw: Uint8Array, startPos: number): number | null {
  let p = startPos;
  const limit = Math.min(raw.length, startPos + 512);
  while (p < limit) {
    const cmd = raw[p++];
    switch (cmd) {
      case 0xff: // BYPASS
        break;
      case 0x3b: // LSC_RESET_CRC (3 operand bytes)
      case 0x46: // LSC_INIT_ADDRESS (3 operand bytes)
      case 0x79: // LSC_SPI_MODE (3 operand bytes)
        p += 3;
        break;
      case 0x22: // LSC_PROG_CNTRL0 (7 operand bytes)
        p += 7;
        break;
      case 0x02: // LSC_WRITE_COMP_DIC (11 operand bytes)
        p += 11;
        break;
      case 0xe2: // VERIFY_ID: 3 flags bytes + 4-byte big-endian IDCODE
        if (p + 7 <= raw.length) {
          return ((raw[p + 3] << 24) | (raw[p + 4] << 16) | (raw[p + 5] << 8) | raw[p + 6]) >>> 0;
        }
        return null;
      case 0xb8: // LSC_PROG_INCR_CMP
      case 0x82: // LSC_PROG_INCR_RTI
        return null;
      default:
        return null;
    }
  }
  return null;
}
