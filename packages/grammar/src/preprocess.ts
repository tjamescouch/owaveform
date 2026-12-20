/*
 * Verilog preprocessor: `define / `undef / `include / `ifdef / `ifndef /
 * `else / `endif, object-like macro substitution (no function-like macros),
 * `timescale and other known no-op directives stripped.
 *
 * Comment- and string-aware: macros are not substituted inside comments or
 * string literals. `include resolves through a caller-provided callback; the
 * app resolves everything to '' (paste all files into one buffer — their
 * `defines still apply), the node harnesses and @owaveform/project resolve
 * includes relative to the including file and includeDirs.
 */

export interface SourceLine {
  file: string;
  /** 1-based line number in `file` */
  line: number;
}

export interface ResolvedInclude {
  /** logical / project-relative path of the resolved include file */
  path: string;
  /** UTF-8 source text of the included file */
  content: string;
}

export interface PreprocessOptions {
  /**
   * Resolve an `include path to source text (or `{ path, content }` for
   * accurate file/line mapping); return null to skip with a warning, or throw
   * to abort on missing/cyclic includes.
   */
  include?: (
    path: string,
    fromFile: string,
    fromLine: number,
    includeStack: readonly string[],
    currentDefines?: ReadonlyMap<string, string>,
    entryDefinesStack?: readonly ReadonlyMap<string, string>[],
  ) => string | ResolvedInclude | null;
  /** predefined macros */
  defines?: Record<string, string>;
  /** logical filename of `source` for lineMap entries (default: '<input>') */
  file?: string;
}

export interface PreprocessResult {
  source: string;
  warnings: string[];
  defines: Map<string, string>;
  /** 1-to-1 with lines of `source`: lineMap[i] is the original { file, line } of line i+1 */
  lineMap: SourceLine[];
}

const STRIP = new Set(['timescale', 'default_nettype', 'celldefine', 'endcelldefine', 'resetall']);
const MAX_INCLUDE_DEPTH = 64;

function stripLineComment(s: string): string {
  return s.replace(/\s*\/\/.*$/, '').trim();
}

export function preprocess(source: string, opts: PreprocessOptions = {}): PreprocessResult {
  return preprocessInternal(source, opts, [], []);
}

function preprocessInternal(
  source: string,
  opts: PreprocessOptions,
  parentStack: readonly string[],
  parentDefinesStack: readonly ReadonlyMap<string, string>[],
): PreprocessResult {
  const file = opts.file ?? '<input>';
  const stack = [...parentStack, file];
  if (stack.length > MAX_INCLUDE_DEPTH) {
    throw new Error(`${file}: maximum include depth (${MAX_INCLUDE_DEPTH}) exceeded`);
  }
  const entryDefines = new Map<string, string>(Object.entries(opts.defines ?? {}));
  const definesStack = [...parentDefinesStack, entryDefines];
  const defines = new Map<string, string>(entryDefines);
  const warnings: string[] = [];
  const out: string[] = [];
  const lineMap: SourceLine[] = [];
  // condition stack: are we emitting at this depth?
  const cond: boolean[] = [];
  const emitting = () => cond.every(Boolean);

  const substitute = (line: string): string => {
    // walk the line, skipping strings and comments
    let res = '';
    let i = 0;
    let inBlock = false;
    while (i < line.length) {
      const ch = line[i];
      if (inBlock) {
        const end = line.indexOf('*/', i);
        if (end === -1) {
          res += line.slice(i);
          i = line.length;
        } else {
          res += line.slice(i, end + 2);
          i = end + 2;
          inBlock = false;
        }
        continue;
      }
      if (ch === '/' && line[i + 1] === '/') {
        res += line.slice(i);
        break;
      }
      if (ch === '/' && line[i + 1] === '*') {
        inBlock = true;
        res += '/*';
        i += 2;
        continue;
      }
      if (ch === '"') {
        const end = line.indexOf('"', i + 1);
        const stop = end === -1 ? line.length : end + 1;
        res += line.slice(i, stop);
        i = stop;
        continue;
      }
      if (ch === '`') {
        const m = /^`([a-zA-Z_][a-zA-Z0-9_$]*)/.exec(line.slice(i));
        if (m && defines.has(m[1])) {
          // substituted text may itself contain macros: rescan it
          res += substitute(defines.get(m[1])!);
          i += m[0].length;
          continue;
        }
        if (m) {
          warnings.push(`undefined macro \`${m[1]}`);
          i += m[0].length;
          continue;
        }
      }
      res += ch;
      i++;
    }
    return res;
  };

  let blockComment = false;
  // normalize CRLF: `.` does not match \r, which would break directive parsing
  const rawLines = source.split(/\r\n|\n|\r/);
  for (let idx = 0; idx < rawLines.length; idx++) {
    const rawLine = rawLines[idx];
    const lineNum = idx + 1;
    // directive lines are recognized only outside block comments
    const dir = blockComment ? null : /^\s*`(\w+)\s*(.*)$/.exec(rawLine);
    if (dir) {
      const [, name, rest] = dir;
      switch (name) {
        case 'define': {
          if (!emitting()) break;
          const m = /^([a-zA-Z_][a-zA-Z0-9_$]*)\s*(.*)$/.exec(rest);
          if (m) defines.set(m[1], stripLineComment(m[2]));
          else warnings.push(`malformed \`define: ${rest}`);
          break;
        }
        case 'undef':
          if (emitting()) defines.delete(stripLineComment(rest));
          break;
        case 'include': {
          if (!emitting()) break;
          const m = /^"([^"]+)"/.exec(rest);
          const incPath = m?.[1];
          const resolved =
            incPath != null
              ? (opts.include?.(incPath, file, lineNum, stack, defines, definesStack) ?? null)
              : null;
          if (resolved != null) {
            const subFile = typeof resolved === 'string' ? (incPath ?? '<include>') : resolved.path;
            const subText = typeof resolved === 'string' ? resolved : resolved.content;
            const sub = preprocessInternal(
              subText,
              {
                ...opts,
                file: subFile,
                defines: Object.fromEntries(defines),
              },
              stack,
              definesStack,
            );
            defines.clear();
            sub.defines.forEach((v, k) => defines.set(k, v));
            warnings.push(...sub.warnings);
            const subLines = sub.source.split('\n');
            for (let j = 0; j < subLines.length; j++) {
              out.push(subLines[j]);
              lineMap.push(sub.lineMap[j] ?? { file: subFile, line: j + 1 });
            }
          } else {
            warnings.push(`\`include ${rest.trim()} skipped (paste its contents into the buffer)`);
          }
          break;
        }
        case 'ifdef':
          cond.push(defines.has(stripLineComment(rest)));
          break;
        case 'ifndef':
          cond.push(!defines.has(stripLineComment(rest)));
          break;
        case 'else':
          if (cond.length) cond[cond.length - 1] = !cond[cond.length - 1];
          break;
        case 'endif':
          cond.pop();
          break;
        default:
          if (STRIP.has(name)) break;
          // not a known directive: treat as macro use inside a normal line
          out.push(emitting() ? substitute(rawLine) : '');
          lineMap.push({ file, line: lineNum });
          continue;
      }
      out.push(''); // keep line numbers stable
      lineMap.push({ file, line: lineNum });
      continue;
    }
    // track block comments across lines (so directives inside them are ignored)
    const opens = (rawLine.match(/\/\*/g) ?? []).length;
    const closes = (rawLine.match(/\*\//g) ?? []).length;
    if (opens > closes) blockComment = true;
    else if (closes > 0) blockComment = false;
    out.push(emitting() ? substitute(rawLine) : '');
    lineMap.push({ file, line: lineNum });
  }
  if (cond.length) warnings.push('unterminated `ifdef');
  return { source: out.join('\n'), warnings, defines, lineMap };
}
