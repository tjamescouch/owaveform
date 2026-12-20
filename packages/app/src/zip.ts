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

async function inflateRawBounded(
  compressed: Uint8Array,
  maxBytes: number,
  entryName: string,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new ProjectError(
      `cannot decompress deflate zip entry "${entryName}": DecompressionStream is unavailable in this browser`,
      { code: 'INVALID_MANIFEST' },
    );
  }
  const ds = new DecompressionStream('deflate-raw');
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
