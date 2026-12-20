/*
 * Minimal, zero-dependency ZIP archive reader for browser & Node (ES2022).
 *
 * Supports Store (method 0) and Deflate (method 8 via standard Web
 * DecompressionStream('deflate-raw')). Rejects path traversal / absolute paths
 * and enforces per-file, total uncompressed size, and file count limits before
 * and during decompression.
 */
import { normalizeProjectPath, ProjectError } from '@owaveform/project';

export const MAX_ZIP_FILES = 500;
export const MAX_ZIP_FILE_BYTES = 4 * 1024 * 1024; // 4 MiB per file
export const MAX_ZIP_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB total uncompressed

export interface ZipReadLimits {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface UnzippedProject {
  /** Inferred project name (from common wrapper folder if present). */
  name?: string;
  /** Normalized project-relative POSIX path -> UTF-8 text content. */
  files: Map<string, string>;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function findEocd(view: DataView): number {
  const len = view.byteLength;
  const minOffset = Math.max(0, len - 65557);
  for (let pos = len - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen === len) return pos;
    }
  }
  throw new ProjectError('invalid zip archive: end-of-central-directory record not found', {
    code: 'INVALID_MANIFEST',
  });
}

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface HuffmanTable {
  maxBits: number;
  /** Map from `(len << 16) | code` -> symbol */
  codes: Map<number, number>;
}

function buildHuffman(lengths: number[]): HuffmanTable {
  let maxBits = 0;
  const blCount = new Int32Array(16);
  for (const len of lengths) {
    if (len > 0) {
      blCount[len]++;
      if (len > maxBits) maxBits = len;
    }
  }
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Map<number, number>();
  for (let sym = 0; sym < lengths.length; sym++) {
    const len = lengths[sym];
    if (len > 0) {
      codes.set((len << 16) | nextCode[len]++, sym);
    }
  }
  return { maxBits, codes };
}

const FIXED_LIT = (() => {
  const lens = new Array<number>(288);
  for (let i = 0; i <= 143; i++) lens[i] = 8;
  for (let i = 144; i <= 255; i++) lens[i] = 9;
  for (let i = 256; i <= 279; i++) lens[i] = 7;
  for (let i = 280; i <= 287; i++) lens[i] = 8;
  return buildHuffman(lens);
})();

const FIXED_DIST = buildHuffman(new Array<number>(32).fill(5));

/**
 * Pure-TS RFC 1951 raw DEFLATE decompressor with strict output bound.
 * Used when `DecompressionStream('deflate-raw')` is unavailable (e.g. Node 20).
 */
export function inflateRawFallback(
  compressed: Uint8Array,
  maxBytes: number,
  entryName: string,
): Uint8Array {
  let bytePos = 0;
  let bitBuf = 0;
  let bitCnt = 0;

  const readBits = (n: number): number => {
    while (bitCnt < n) {
      if (bytePos >= compressed.byteLength) {
        throw new ProjectError(`zip entry "${entryName}": unexpected end of deflate stream`, {
          code: 'INVALID_MANIFEST',
        });
      }
      bitBuf |= compressed[bytePos++] << bitCnt;
      bitCnt += 8;
    }
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return val;
  };

  const alignByte = (): void => {
    bitBuf = 0;
    bitCnt = 0;
  };

  const decodeSym = (table: HuffmanTable): number => {
    let code = 0;
    for (let len = 1; len <= table.maxBits; len++) {
      code = (code << 1) | readBits(1);
      const sym = table.codes.get((len << 16) | code);
      if (sym !== undefined) return sym;
    }
    throw new ProjectError(`zip entry "${entryName}": invalid Huffman code in deflate stream`, {
      code: 'INVALID_MANIFEST',
    });
  };

  const out: number[] = [];
  const checkBound = (add: number): void => {
    if (out.length + add > maxBytes) {
      throw new ProjectError(
        `zip entry "${entryName}" exceeds uncompressed size limit (${maxBytes} bytes)`,
        { code: 'INVALID_MANIFEST' },
      );
    }
  };

  let bfinal = 0;
  while (!bfinal) {
    bfinal = readBits(1);
    const btype = readBits(2);
    if (btype === 0) {
      alignByte();
      if (bytePos + 4 > compressed.byteLength) {
        throw new ProjectError(`zip entry "${entryName}": truncated stored deflate block`, {
          code: 'INVALID_MANIFEST',
        });
      }
      const len = compressed[bytePos] | (compressed[bytePos + 1] << 8);
      const nlen = compressed[bytePos + 2] | (compressed[bytePos + 3] << 8);
      bytePos += 4;
      if ((len ^ 0xffff) !== nlen || bytePos + len > compressed.byteLength) {
        throw new ProjectError(`zip entry "${entryName}": corrupt stored deflate block`, {
          code: 'INVALID_MANIFEST',
        });
      }
      checkBound(len);
      for (let i = 0; i < len; i++) out.push(compressed[bytePos++]);
    } else if (btype === 1 || btype === 2) {
      let litTable = FIXED_LIT;
      let distTable = FIXED_DIST;
      if (btype === 2) {
        const hlit = readBits(5) + 257;
        const hdist = readBits(5) + 1;
        const hclen = readBits(4) + 4;
        const clLens = new Array<number>(19).fill(0);
        for (let i = 0; i < hclen; i++) clLens[CL_ORDER[i]] = readBits(3);
        const clTable = buildHuffman(clLens);

        const total = hlit + hdist;
        const allLens: number[] = [];
        while (allLens.length < total) {
          const sym = decodeSym(clTable);
          if (sym < 16) {
            allLens.push(sym);
          } else if (sym === 16) {
            if (allLens.length === 0) {
              throw new ProjectError(`zip entry "${entryName}": invalid repeat in deflate header`, {
                code: 'INVALID_MANIFEST',
              });
            }
            const rep = readBits(2) + 3;
            const prev = allLens[allLens.length - 1];
            for (let k = 0; k < rep; k++) allLens.push(prev);
          } else if (sym === 17) {
            const rep = readBits(3) + 3;
            for (let k = 0; k < rep; k++) allLens.push(0);
          } else {
            const rep = readBits(7) + 11;
            for (let k = 0; k < rep; k++) allLens.push(0);
          }
        }
        litTable = buildHuffman(allLens.slice(0, hlit));
        distTable = buildHuffman(allLens.slice(hlit, total));
      }

      for (;;) {
        const sym = decodeSym(litTable);
        if (sym < 256) {
          checkBound(1);
          out.push(sym);
        } else if (sym === 256) {
          break;
        } else {
          const li = sym - 257;
          if (li >= LEN_BASE.length) {
            throw new ProjectError(`zip entry "${entryName}": invalid deflate length symbol`, {
              code: 'INVALID_MANIFEST',
            });
          }
          const length = LEN_BASE[li] + (LEN_EXTRA[li] ? readBits(LEN_EXTRA[li]) : 0);
          const di = decodeSym(distTable);
          if (di >= DIST_BASE.length) {
            throw new ProjectError(`zip entry "${entryName}": invalid deflate distance symbol`, {
              code: 'INVALID_MANIFEST',
            });
          }
          const dist = DIST_BASE[di] + (DIST_EXTRA[di] ? readBits(DIST_EXTRA[di]) : 0);
          if (dist > out.length) {
            throw new ProjectError(`zip entry "${entryName}": invalid deflate back-reference`, {
              code: 'INVALID_MANIFEST',
            });
          }
          checkBound(length);
          for (let k = 0; k < length; k++) {
            out.push(out[out.length - dist]);
          }
        }
      }
    } else {
      throw new ProjectError(`zip entry "${entryName}": invalid deflate block type 3`, {
        code: 'INVALID_MANIFEST',
      });
    }
  }

  return new Uint8Array(out);
}

async function inflateRawBounded(
  compressed: Uint8Array,
  maxBytes: number,
  entryName: string,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    return inflateRawFallback(compressed, maxBytes, entryName);
  }
  let ds: DecompressionStream;
  try {
    ds = new DecompressionStream('deflate-raw');
  } catch {
    return inflateRawFallback(compressed, maxBytes, entryName);
  }
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(compressed as BufferSource)
    .then(() => writer.close())
    .catch(() => {});

  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new ProjectError(
          `zip entry "${entryName}" exceeds uncompressed size limit (${maxBytes} bytes)`,
          { code: 'INVALID_MANIFEST' },
        );
      }
      chunks.push(value);
    }
  } finally {
    await writePromise;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function isIgnorableMetaPath(p: string): boolean {
  const parts = p.split('/');
  if (parts[0] === '__MACOSX') return true;
  const leaf = parts[parts.length - 1];
  return leaf === '.DS_Store' || leaf.startsWith('._');
}

function isLikelyBinary(bytes: Uint8Array): boolean {
  const sample = Math.min(bytes.byteLength, 512);
  for (let i = 0; i < sample; i++) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

/**
 * Unpack a ZIP archive safely into a map of project-relative POSIX text files.
 * Rejects any entry path that is absolute or escapes the project root (`..`),
 * and enforces file-count and uncompressed byte limits.
 */
export async function readZipArchive(
  data: ArrayBuffer | Uint8Array,
  limits: ZipReadLimits = {},
): Promise<UnzippedProject> {
  const maxFiles = limits.maxFiles ?? MAX_ZIP_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_ZIP_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;

  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 22) {
    throw new ProjectError('invalid zip archive: file is too small', {
      code: 'INVALID_MANIFEST',
    });
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocd(view);

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (cdOffset + cdSize > bytes.byteLength) {
    throw new ProjectError('invalid zip archive: central directory exceeds file bounds', {
      code: 'INVALID_MANIFEST',
    });
  }

  const rawEntries: { path: string; text: string }[] = [];
  let totalBytes = 0;
  let fileCount = 0;
  let pos = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > bytes.byteLength || view.getUint32(pos, true) !== CD_SIG) {
      throw new ProjectError('invalid zip archive: corrupt central directory header', {
        code: 'INVALID_MANIFEST',
      });
    }
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    const rawName = utf8Decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    const isDir = rawName.endsWith('/');
    const trimmedName = isDir ? rawName.slice(0, -1) : rawName;
    if (!trimmedName) continue;

    // Validate path safety BEFORE ignoring or decompressing anything.
    const safePath = normalizeProjectPath(trimmedName, {
      label: `zip entry "${rawName}"`,
    });
    if (isDir || isIgnorableMetaPath(safePath)) continue;

    fileCount++;
    if (fileCount > maxFiles) {
      throw new ProjectError(`zip archive exceeds maximum file count (${maxFiles})`, {
        code: 'INVALID_MANIFEST',
      });
    }
    if (uncompSize > maxFileBytes) {
      throw new ProjectError(
        `zip entry "${safePath}" exceeds maximum file size (${maxFileBytes} bytes)`,
        { code: 'INVALID_MANIFEST' },
      );
    }
    if (totalBytes + uncompSize > maxTotalBytes) {
      throw new ProjectError(
        `zip archive exceeds maximum total uncompressed size (${maxTotalBytes} bytes)`,
        { code: 'INVALID_MANIFEST' },
      );
    }

    if (
      localHeaderOffset + 30 > bytes.byteLength ||
      view.getUint32(localHeaderOffset, true) !== LFH_SIG
    ) {
      throw new ProjectError(`invalid zip archive: corrupt local header for "${safePath}"`, {
        code: 'INVALID_MANIFEST',
      });
    }
    const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.byteLength) {
      throw new ProjectError(`invalid zip archive: truncated data for "${safePath}"`, {
        code: 'INVALID_MANIFEST',
      });
    }
    const slice = bytes.subarray(dataStart, dataEnd);

    let payload: Uint8Array;
    if (method === 0) {
      if (slice.byteLength > maxFileBytes || totalBytes + slice.byteLength > maxTotalBytes) {
        throw new ProjectError(
          `zip entry "${safePath}" exceeds uncompressed size limit (${maxTotalBytes} bytes)`,
          { code: 'INVALID_MANIFEST' },
        );
      }
      payload = slice;
    } else if (method === 8) {
      const remaining = Math.min(maxFileBytes, maxTotalBytes - totalBytes);
      payload = await inflateRawBounded(slice, remaining, safePath);
    } else {
      throw new ProjectError(
        `unsupported zip compression method ${method} for "${safePath}" (supported: store, deflate)`,
        { code: 'INVALID_MANIFEST' },
      );
    }

    totalBytes += payload.byteLength;
    if (isLikelyBinary(payload)) continue;
    rawEntries.push({ path: safePath, text: utf8Decoder.decode(payload) });
  }

  // Strip a single common wrapper directory (e.g. `my_proj/rtl/top.v` -> `rtl/top.v`).
  let commonRoot: string | undefined;
  if (rawEntries.length > 0 && rawEntries.every((e) => e.path.includes('/'))) {
    const firstSeg = rawEntries[0].path.split('/')[0];
    if (rawEntries.every((e) => e.path.startsWith(firstSeg + '/'))) {
      commonRoot = firstSeg;
    }
  }

  const files = new Map<string, string>();
  for (const e of rawEntries) {
    const key = commonRoot ? e.path.slice(commonRoot.length + 1) : e.path;
    files.set(key, e.text);
  }
  return { name: commonRoot, files };
}
