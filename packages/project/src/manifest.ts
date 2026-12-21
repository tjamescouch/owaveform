/*
 * owaveform.json v1 project manifest schema, validation, and safe POSIX path
 * normalization (DOM-free, Node-free).
 */

export const PROJECT_FORMAT_VERSION = 1 as const;
export const OWAVEFORM_VERSION = '0.2.0';

export interface ProjectManifest {
  version: 1;
  owaveform: string;
  /** Ordered project-relative POSIX file paths. Order is significant for `define/`undef. */
  files: string[];
  /** Optional ordered project-relative POSIX directories searched for `include. */
  includeDirs?: string[];
  /** Optional predefined preprocessor macros (applied before files[0]). */
  defines?: Record<string, string>;
  /** Default top-level module name to elaborate and simulate. */
  top: string;
  /** Optional list of testbench module names selectable as alternate roots. */
  testbenches?: string[];
}

export type ProjectErrorCode =
  | 'INVALID_MANIFEST'
  | 'INVALID_PATH'
  | 'MISSING_FILE'
  | 'MISSING_INCLUDE'
  | 'INCLUDE_CYCLE'
  | 'PARSE_ERROR'
  | 'DUPLICATE_MODULE'
  | 'DUPLICATE_PACKAGE'
  | 'MISSING_MODULE'
  | 'MISSING_PARAMETER'
  | 'ELABORATION_ERROR';

export interface ProjectErrorInfo {
  code: ProjectErrorCode;
  file?: string;
  line?: number;
  column?: number;
  tried?: string[];
}

export class ProjectError extends Error {
  readonly code: ProjectErrorCode;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly tried?: string[];

  constructor(message: string, info: ProjectErrorInfo) {
    super(message);
    this.name = 'ProjectError';
    this.code = info.code;
    this.file = info.file;
    this.line = info.line;
    this.column = info.column;
    this.tried = info.tried;
  }
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Validate and normalize a project-relative POSIX path.
 * Rejects absolute paths, backslashes, null bytes, Windows drive prefixes,
 * and `..` segments that escape the project root.
 */
export function normalizeProjectPath(
  raw: string,
  opts: { allowRoot?: boolean; label?: string } = {},
): string {
  const label = opts.label ?? `path "${raw}"`;
  if (typeof raw !== 'string') {
    throw new ProjectError(`invalid ${label}: expected a string`, { code: 'INVALID_PATH' });
  }
  if (raw.includes('\0')) {
    throw new ProjectError(`invalid ${label}: contains null byte`, { code: 'INVALID_PATH' });
  }
  if (raw.includes('\\')) {
    throw new ProjectError(`invalid ${label}: backslashes are not allowed (use POSIX '/')`, {
      code: 'INVALID_PATH',
    });
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new ProjectError(`invalid ${label}: absolute paths are not allowed`, {
      code: 'INVALID_PATH',
    });
  }

  const stack: string[] = [];
  for (const seg of raw.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) {
        throw new ProjectError(`invalid ${label}: path escapes project root`, {
          code: 'INVALID_PATH',
        });
      }
      stack.pop();
    } else {
      stack.push(seg);
    }
  }

  if (stack.length === 0) {
    if (opts.allowRoot) return '';
    throw new ProjectError(`invalid ${label}: empty path is not allowed`, {
      code: 'INVALID_PATH',
    });
  }
  return stack.join('/');
}

/** Directory portion of a normalized project-relative POSIX path ('' for root). */
export function dirnamePosix(p: string): string {
  const idx = p.lastIndexOf('/');
  return idx === -1 ? '' : p.slice(0, idx);
}

/**
 * Resolve an `include target relative to a normalized base directory within the
 * project root, rejecting absolute paths and root escapes.
 */
export function resolveIncludePath(
  baseDir: string,
  includeTarget: string,
  fromFile: string,
  fromLine: number,
): string {
  if (
    includeTarget.includes('\0') ||
    includeTarget.includes('\\') ||
    includeTarget.startsWith('/') ||
    /^[A-Za-z]:/.test(includeTarget)
  ) {
    throw new ProjectError(
      `${fromFile}:${fromLine}: include path "${includeTarget}" is invalid or absolute`,
      { code: 'INVALID_PATH', file: fromFile, line: fromLine },
    );
  }
  const combined = baseDir ? `${baseDir}/${includeTarget}` : includeTarget;
  try {
    return normalizeProjectPath(combined, {
      allowRoot: false,
      label: `include "${includeTarget}"`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ProjectError(`${fromFile}:${fromLine}: ${msg}`, {
      code: 'INVALID_PATH',
      file: fromFile,
      line: fromLine,
    });
  }
}

/** Parse and validate an owaveform.json v1 manifest from JSON text or an object. */
export function parseManifest(input: string | unknown): ProjectManifest {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ProjectError(`invalid owaveform.json: ${msg}`, { code: 'INVALID_MANIFEST' });
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectError('invalid owaveform.json: expected a JSON object', {
      code: 'INVALID_MANIFEST',
    });
  }
  const obj = raw as Record<string, unknown>;

  if (obj.version !== PROJECT_FORMAT_VERSION) {
    throw new ProjectError(
      `unsupported owaveform.json version: ${JSON.stringify(obj.version)} (expected ${PROJECT_FORMAT_VERSION})`,
      { code: 'INVALID_MANIFEST' },
    );
  }

  if (typeof obj.owaveform !== 'string' || !SEMVER_RE.test(obj.owaveform)) {
    throw new ProjectError(
      `invalid owaveform.json "owaveform" version: ${JSON.stringify(obj.owaveform)} (expected semver string)`,
      { code: 'INVALID_MANIFEST' },
    );
  }

  if (!Array.isArray(obj.files) || obj.files.length === 0) {
    throw new ProjectError('invalid owaveform.json: "files" must be a non-empty array of paths', {
      code: 'INVALID_MANIFEST',
    });
  }
  const files: string[] = obj.files.map((f, i) => {
    if (typeof f !== 'string') {
      throw new ProjectError(`invalid owaveform.json: files[${i}] must be a string`, {
        code: 'INVALID_MANIFEST',
      });
    }
    return normalizeProjectPath(f, { label: `files[${i}] "${f}"` });
  });

  let includeDirs: string[] | undefined;
  if (obj.includeDirs !== undefined) {
    if (!Array.isArray(obj.includeDirs)) {
      throw new ProjectError('invalid owaveform.json: "includeDirs" must be an array of paths', {
        code: 'INVALID_MANIFEST',
      });
    }
    includeDirs = obj.includeDirs.map((d, i) => {
      if (typeof d !== 'string') {
        throw new ProjectError(`invalid owaveform.json: includeDirs[${i}] must be a string`, {
          code: 'INVALID_MANIFEST',
        });
      }
      return normalizeProjectPath(d, { allowRoot: true, label: `includeDirs[${i}] "${d}"` });
    });
  }

  let defines: Record<string, string> | undefined;
  if (obj.defines !== undefined) {
    if (!obj.defines || typeof obj.defines !== 'object' || Array.isArray(obj.defines)) {
      throw new ProjectError(
        'invalid owaveform.json: "defines" must be an object mapping macro names to strings',
        { code: 'INVALID_MANIFEST' },
      );
    }
    defines = {};
    for (const [k, v] of Object.entries(obj.defines as Record<string, unknown>)) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(k)) {
        throw new ProjectError(`invalid owaveform.json: invalid macro name "${k}"`, {
          code: 'INVALID_MANIFEST',
        });
      }
      if (typeof v !== 'string') {
        throw new ProjectError(`invalid owaveform.json: define "${k}" value must be a string`, {
          code: 'INVALID_MANIFEST',
        });
      }
      defines[k] = v;
    }
  }

  if (typeof obj.top !== 'string' || !obj.top.trim()) {
    throw new ProjectError('invalid owaveform.json: "top" must be a non-empty module name', {
      code: 'INVALID_MANIFEST',
    });
  }

  let testbenches: string[] | undefined;
  if (obj.testbenches !== undefined) {
    if (!Array.isArray(obj.testbenches)) {
      throw new ProjectError(
        'invalid owaveform.json: "testbenches" must be an array of module names',
        { code: 'INVALID_MANIFEST' },
      );
    }
    testbenches = obj.testbenches.map((tb, i) => {
      if (typeof tb !== 'string' || !tb.trim()) {
        throw new ProjectError(
          `invalid owaveform.json: testbenches[${i}] must be a non-empty module name`,
          { code: 'INVALID_MANIFEST' },
        );
      }
      return tb.trim();
    });
  }

  const out: ProjectManifest = {
    version: PROJECT_FORMAT_VERSION,
    owaveform: obj.owaveform,
    files,
    top: obj.top.trim(),
  };
  if (includeDirs !== undefined) out.includeDirs = includeDirs;
  if (defines !== undefined) out.defines = defines;
  if (testbenches !== undefined) out.testbenches = testbenches;
  return out;
}
