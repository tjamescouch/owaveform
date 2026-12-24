/*
 * Verilog / SystemVerilog preprocessor: `define (object-like and function-like
 * with default arguments, comments in formal/actual argument lists, multi-line
 * macro invocations, `` token pasting, `" stringification, and `\`" escaped
 * quotes, plus multi-line \ continuations) / `undef / `include /
 * `ifdef / `ifndef / `elsif / `else / `endif, `timescale and other known
 * no-op directives stripped.
 *
 * Comment- and string-aware: macros are not substituted inside comments or
 * ordinary string literals. `include resolves through a caller-provided
 * callback; the app resolves everything to '' (paste all files into one buffer
 * — their `defines still apply), the node harnesses and @owaveform/project
 * resolve includes relative to the including file and includeDirs.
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

interface MacroParam {
  name: string;
  defaultValue: string | null;
}

interface ParsedFnMacro {
  params: MacroParam[];
  body: string;
}

const FN_MACRO_PREFIX = '\0FN';
const STRIP = new Set([
  'timescale',
  'default_nettype',
  'celldefine',
  'endcelldefine',
  'resetall',
  'begin_keywords',
  'end_keywords',
  'pragma',
]);
const MAX_INCLUDE_DEPTH = 64;
const MAX_MACRO_DEPTH = 64;

/** Strip a trailing `//` comment and any `/* ... *\/` comments outside string literals. */
function stripTrailingComments(s: string): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '/') break;
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end === -1) break;
      out += ' ';
      i = end + 2;
      continue;
    }
    if (ch === '"') {
      out += ch;
      i++;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          out += s.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += s[i];
        if (s[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

/** Strip both `/* ... *\/` and `// ...` comments (preserving string literals). */
function stripAllComments(s: string): string {
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '/') {
      const nl = s.indexOf('\n', i + 2);
      if (nl === -1) break;
      out += '\n';
      i = nl + 1;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end === -1) break;
      out += ' ';
      i = end + 2;
      continue;
    }
    if (ch === '"') {
      out += ch;
      i++;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          out += s.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += s[i];
        if (s[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Skip whitespace and comments starting at `start` in `text`.
 * If a comment begins before `text.length` and does not close within `text`,
 * `incompleteComment` is `true` (and `inBlockAtEnd` indicates an unclosed `/*`).
 */
function skipWsAndComments(
  text: string,
  start: number,
): { idx: number; incompleteComment: boolean; inBlockAtEnd: boolean } {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) {
        return { idx: text.length, incompleteComment: true, inBlockAtEnd: true };
      }
      i = end + 2;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      if (nl === -1) {
        return { idx: text.length, incompleteComment: true, inBlockAtEnd: false };
      }
      i = nl + 1;
      continue;
    }
    break;
  }
  return { idx: i, incompleteComment: false, inBlockAtEnd: false };
}

/**
 * Peek across subsequent `rawLines` starting at `startLineIdx` (with initial
 * block-comment state `startInBlock`) and return the first non-whitespace,
 * non-comment character, or `null` if none exists before EOF.
 */
function peekNextNonWsChar(
  rawLines: readonly string[],
  startLineIdx: number,
  startInBlock: boolean,
): string | null {
  let inBlock = startInBlock;
  for (let lineIdx = startLineIdx; lineIdx < rawLines.length; lineIdx++) {
    const line = rawLines[lineIdx];
    let i = 0;
    while (i < line.length) {
      if (inBlock) {
        const end = line.indexOf('*/', i);
        if (end === -1) break;
        i = end + 2;
        inBlock = false;
        continue;
      }
      const ch = line[i];
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        i++;
        continue;
      }
      if (ch === '/' && line[i + 1] === '/') break;
      if (ch === '/' && line[i + 1] === '*') {
        inBlock = true;
        i += 2;
        continue;
      }
      return ch;
    }
  }
  return null;
}

/** Advance block-comment state across `text`, ignoring `/*` inside strings or `//` comments. */
function scanBlockCommentState(text: string, startInBlock: boolean): boolean {
  let inBlock = startInBlock;
  let i = 0;
  while (i < text.length) {
    if (inBlock) {
      const end = text.indexOf('*/', i);
      if (end === -1) return true;
      i = end + 2;
      inBlock = false;
      continue;
    }
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      if (nl === -1) return false;
      i = nl + 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      inBlock = true;
      i += 2;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    i++;
  }
  return inBlock;
}

function encodeFnMacro(params: MacroParam[], body: string): string {
  return `${FN_MACRO_PREFIX}${JSON.stringify({ params, body })}`;
}

function decodeFnMacro(raw: string): ParsedFnMacro | null {
  if (!raw.startsWith(FN_MACRO_PREFIX)) return null;
  try {
    return JSON.parse(raw.slice(FN_MACRO_PREFIX.length)) as ParsedFnMacro;
  } catch {
    return null;
  }
}

/**
 * Split balanced comma-separated arguments inside `(...)` starting at `openIdx`
 * (where `text[openIdx] === '('`). Strips comments and normalizes unquoted
 * newlines inside arguments to spaces so multi-line arguments expand cleanly.
 * Returns `{ args, endIdx }` where `endIdx` is the index right after matching
 * `')'`, or `null` if unbalanced / inside an unclosed comment.
 */
function parseBalancedArgs(
  text: string,
  openIdx: number,
): { args: string[]; endIdx: number } | null {
  let i = openIdx + 1;
  let parenDepth = 1;
  let bracketDepth = 0;
  let braceDepth = 0;
  let cur = '';
  const args: string[] = [];
  let sawAny = false;

  while (i < text.length) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return null;
      cur += ' ';
      i = end + 2;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      if (nl === -1) return null;
      cur += ' ';
      i = nl + 1;
      continue;
    }
    if (ch === '"') {
      sawAny = true;
      cur += ch;
      i++;
      while (i < text.length) {
        if (text[i] === '\\' && i + 1 < text.length) {
          cur += text.slice(i, i + 2);
          i += 2;
          continue;
        }
        cur += text[i];
        if (text[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      sawAny = true;
      cur += ch;
      i++;
      continue;
    }
    if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        if (args.length > 0 || sawAny || cur.trim().length > 0) {
          args.push(cur.trim());
        }
        return { args, endIdx: i + 1 };
      }
      cur += ch;
      i++;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === '{') braceDepth++;
    else if (ch === '}' && braceDepth > 0) braceDepth--;
    else if (ch === ',' && parenDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
      args.push(cur.trim());
      cur = '';
      sawAny = true;
      i++;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      cur += ' ';
      i++;
      continue;
    }
    if (!/\s/.test(ch)) sawAny = true;
    cur += ch;
    i++;
  }
  return null;
}

function parseFormalParams(rawList: string[]): MacroParam[] | null {
  const params: MacroParam[] = [];
  for (const item of rawList) {
    const cleaned = stripAllComments(item).trim();
    if (!cleaned) return null;
    const m = /^([a-zA-Z_][a-zA-Z0-9_$]*)(?:\s*=\s*([\s\S]*))?$/.exec(cleaned);
    if (!m) return null;
    params.push({
      name: m[1],
      defaultValue: m[2] !== undefined ? m[2].trim() : null,
    });
  }
  return params;
}

/**
 * Check whether `chunk` (outside comments and strings) contains a function-like
 * macro invocation whose argument list has not yet closed, requiring the next
 * source line from `rawLines[nextIdx]` to be joined (F276).
 */
function needsMoreLinesForFnMacro(
  chunk: string,
  startInBlock: boolean,
  rawLines: readonly string[],
  nextIdx: number,
  defines: ReadonlyMap<string, string>,
): boolean {
  if (nextIdx >= rawLines.length) return false;
  let inBlock = startInBlock;
  let i = 0;
  while (i < chunk.length) {
    if (inBlock) {
      const end = chunk.indexOf('*/', i);
      if (end === -1) return false;
      i = end + 2;
      inBlock = false;
      continue;
    }
    const ch = chunk[i];
    if (ch === '/' && chunk[i + 1] === '/') {
      const nl = chunk.indexOf('\n', i + 2);
      if (nl === -1) return false;
      i = nl + 1;
      continue;
    }
    if (ch === '/' && chunk[i + 1] === '*') {
      inBlock = true;
      i += 2;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < chunk.length) {
        if (chunk[i] === '\\' && i + 1 < chunk.length) {
          i += 2;
          continue;
        }
        if (chunk[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '`') {
      const m = /^`([a-zA-Z_][a-zA-Z0-9_$]*)/.exec(chunk.slice(i));
      if (m && defines.has(m[1]) && decodeFnMacro(defines.get(m[1])!) !== null) {
        const ws = skipWsAndComments(chunk, i + m[0].length);
        if (ws.incompleteComment || ws.idx >= chunk.length) {
          return peekNextNonWsChar(rawLines, nextIdx, ws.inBlockAtEnd) === '(';
        }
        if (chunk[ws.idx] === '(') {
          const parsed = parseBalancedArgs(chunk, ws.idx);
          if (!parsed) return true;
          i = parsed.endIdx;
          continue;
        }
        i += m[0].length;
        continue;
      }
      if (m) {
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
  return false;
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentChar(ch: string): boolean {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9') || ch === '$';
}

/**
 * Expand a function-like macro body with bound parameter map, handling:
 * - formal identifier substitution (outside regular `"..."` strings, and inside
 *   `` `" ... `" `` macro stringification regions)
 * - `` `\`" `` -> `\"` and `` `" `` -> `"`
 * - `` `` `` token pasting delimiter removal
 */
function instantiateFnBody(body: string, bindings: ReadonlyMap<string, string>): string {
  let out = '';
  let i = 0;
  let inMacroStr = false;

  while (i < body.length) {
    // Handle `\`" (escaped quote inside macro stringification)
    if (body.startsWith('`\\`"', i)) {
      out += '\\"';
      i += 4;
      continue;
    }
    // Handle `" (macro stringification quote)
    if (body.startsWith('`"', i)) {
      inMacroStr = !inMacroStr;
      out += '"';
      i += 2;
      continue;
    }
    // Handle `` (token pasting delimiter)
    if (body.startsWith('``', i)) {
      i += 2;
      continue;
    }
    const ch = body[i];
    // Regular string literal (only when not inside `" ... `")
    if (!inMacroStr && ch === '"') {
      out += ch;
      i++;
      while (i < body.length) {
        if (body[i] === '\\' && i + 1 < body.length) {
          out += body.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += body[i];
        if (body[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    // Skip `IDENT so macro references like `FOO don't match formal parameter FOO
    if (ch === '`' && i + 1 < body.length && isIdentStart(body[i + 1])) {
      let j = i + 2;
      while (j < body.length && isIdentChar(body[j])) j++;
      out += body.slice(i, j);
      i = j;
      continue;
    }
    // Identifier token -> substitute if it matches a formal parameter
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < body.length && isIdentChar(body[j])) j++;
      const ident = body.slice(i, j);
      if (bindings.has(ident)) {
        out += bindings.get(ident)!;
      } else {
        out += ident;
      }
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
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
  // condition stack: { active: currently emitting this branch, taken: some branch already matched }
  const cond: { active: boolean; taken: boolean }[] = [];
  // set for a line whose inactive parts inlineConditionals has already blanked
  let lineIsActive = false;
  const emitting = () => lineIsActive || cond.every((c) => c.active);
  const applyCond = (name: string, operand: string): void => {
    switch (name) {
      case 'ifdef':
      case 'ifndef': {
        const hit = defines.has(operand) === (name === 'ifdef');
        cond.push({ active: hit, taken: hit });
        return;
      }
      case 'elsif': {
        if (cond.length) {
          const top = cond[cond.length - 1];
          if (top.taken) {
            top.active = false;
          } else {
            const hit = defines.has(operand);
            top.active = hit;
            top.taken = hit;
          }
        } else {
          warnings.push('`elsif without matching `ifdef');
        }
        return;
      }
      case 'else': {
        if (cond.length) {
          const top = cond[cond.length - 1];
          top.active = !top.taken;
          top.taken = true;
        }
        return;
      }
      case 'endif':
        cond.pop();
        return;
    }
  };

  /**
   * Conditional directives that share a line with other text (IEEE 1800-2017
   * 22.6 lets a directive stand anywhere), as in
   *   module m; `ifdef W localparam A = 1; `else localparam A = 0; `endif
   * Returns the line with each such directive, and the text of the branches
   * not taken, replaced by spaces, so columns stay where they were; null when
   * the line has no conditional directive or is one directive alone, which
   * the line loop handles. Comments are copied, strings are not scanned, and
   * a `define ends the scan: its text runs to the end of the line.
   */
  const inlineConditionals = (line: string, startInBlock: boolean): string | null => {
    if (!/`(ifdef|ifndef|elsif|else|endif)\b/.test(line)) return null;
    if (
      !startInBlock &&
      (/^\s*`(ifdef|ifndef|elsif)\s+[A-Za-z_][\w$]*\s*(\/\/.*)?$/.test(line) ||
        /^\s*`(else|endif)\s*(\/\/.*)?$/.test(line))
    ) {
      return null;
    }
    const live = () => cond.every((c) => c.active);
    const keep = (text: string) => (live() ? text : ' '.repeat(text.length));
    let res = '';
    let i = 0;
    let inBlock = startInBlock;
    let found = false;
    while (i < line.length) {
      if (inBlock) {
        const end = line.indexOf('*/', i);
        const stop = end === -1 ? line.length : end + 2;
        res += line.slice(i, stop);
        i = stop;
        inBlock = end === -1;
        continue;
      }
      const ch = line[i];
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
        let j = i + 1;
        while (j < line.length && line[j] !== '"') j += line[j] === '\\' ? 2 : 1;
        j = Math.min(j + 1, line.length);
        res += keep(line.slice(i, j));
        i = j;
        continue;
      }
      if (ch === '`') {
        const m = /^`(ifdef|ifndef|elsif|else|endif|define)\b/.exec(line.slice(i));
        if (m && m[1] === 'define') {
          res += keep(line.slice(i));
          break;
        }
        if (m) {
          let j = i + m[0].length;
          let operand = '';
          if (m[1] === 'ifdef' || m[1] === 'ifndef' || m[1] === 'elsif') {
            const o = /^\s*([A-Za-z_][\w$]*)/.exec(line.slice(j));
            if (o) {
              operand = o[1];
              j += o[0].length;
            }
          }
          applyCond(m[1], operand);
          found = true;
          res += ' '.repeat(j - i);
          i = j;
          continue;
        }
      }
      res += keep(ch);
      i++;
    }
    return found ? res : null;
  };

  const substitute = (line: string, depth = 0, startInBlock = false, lineNum = 1): string => {
    if (depth > MAX_MACRO_DEPTH) {
      warnings.push('maximum macro expansion depth exceeded');
      return line;
    }
    let res = '';
    let i = 0;
    let inBlock = depth === 0 ? startInBlock : false;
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
        const nl = line.indexOf('\n', i + 2);
        if (nl === -1) {
          res += line.slice(i);
          break;
        }
        res += line.slice(i, nl + 1);
        i = nl + 1;
        continue;
      }
      if (ch === '/' && line[i + 1] === '*') {
        inBlock = true;
        res += '/*';
        i += 2;
        continue;
      }
      if (ch === '"') {
        res += ch;
        i++;
        while (i < line.length) {
          if (line[i] === '\\' && i + 1 < line.length) {
            res += line.slice(i, i + 2);
            i += 2;
            continue;
          }
          res += line[i];
          if (line[i] === '"') {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === '`') {
        const m = /^`([a-zA-Z_][a-zA-Z0-9_$]*)/.exec(line.slice(i));
        if (m && m[1] === '__FILE__') {
          res += JSON.stringify(file);
          i += m[0].length;
          continue;
        }
        if (m && m[1] === '__LINE__') {
          res += String(lineNum);
          i += m[0].length;
          continue;
        }
        if (m && defines.has(m[1])) {
          const macroName = m[1];
          const rawDef = defines.get(macroName)!;
          const fnDef = decodeFnMacro(rawDef);
          if (fnDef) {
            const ws = skipWsAndComments(line, i + m[0].length);
            const wsEnd = ws.idx;
            if (ws.incompleteComment || line[wsEnd] !== '(') {
              warnings.push(`function-like macro \`${macroName} invoked without arguments`);
              i += m[0].length;
              continue;
            }
            const parsed = parseBalancedArgs(line, wsEnd);
            if (!parsed) {
              warnings.push(`unterminated arguments in macro \`${macroName}`);
              i += m[0].length;
              continue;
            }
            const bindings = new Map<string, string>();
            if (parsed.args.length > fnDef.params.length) {
              warnings.push(
                `too many arguments to macro \`${macroName} (expected ${fnDef.params.length}, got ${parsed.args.length})`,
              );
            }
            for (let pIdx = 0; pIdx < fnDef.params.length; pIdx++) {
              const param = fnDef.params[pIdx];
              const given = pIdx < parsed.args.length ? parsed.args[pIdx] : '';
              if (pIdx < parsed.args.length && given !== '') {
                bindings.set(param.name, given);
              } else if (param.defaultValue !== null) {
                bindings.set(param.name, param.defaultValue);
              } else if (pIdx < parsed.args.length) {
                bindings.set(param.name, '');
              } else {
                warnings.push(`missing argument '${param.name}' in macro \`${macroName}`);
                bindings.set(param.name, '');
              }
            }
            const instantiated = instantiateFnBody(fnDef.body, bindings);
            res += substitute(instantiated, depth + 1, false, lineNum);
            i = parsed.endIdx;
            continue;
          }
          // Object-like macro: rescan substituted text
          res += substitute(rawDef, depth + 1, false, lineNum);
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
    let rawLine = rawLines[idx];
    const lineNum = idx + 1;
    lineIsActive = false;
    const inlined = inlineConditionals(rawLine, blockComment);
    if (inlined !== null) {
      rawLine = inlined;
      // what is left of the line is text of the branches taken
      lineIsActive = scanBlockCommentState(inlined, blockComment)
        ? /\S/.test(inlined)
        : /\S/.test(stripTrailingComments(inlined));
    }
    // directive lines are recognized only outside block comments
    const dir = blockComment ? null : /^\s*`(\w+)(.*)$/.exec(rawLine);
    if (dir) {
      const [, name, rawRest] = dir;
      // Only treat `name as a directive if followed by whitespace, quote, `(`, `/`, or EOL
      if (rawRest === '' || /^[\s"(/]/.test(rawRest)) {
        const rest = rawRest.trim();
        let handledDirective = true;
        switch (name) {
          case 'define': {
            // Collect any trailing `\` line continuations
            let combined = rest;
            let extraLines = 0;
            while (/\\\s*$/.test(combined) && idx + 1 < rawLines.length) {
              combined = combined.replace(/\\\s*$/, '') + ' ' + rawLines[++idx];
              extraLines++;
            }
            combined = combined.replace(/\\\s*$/, '');
            if (emitting()) {
              const mName = /^([a-zA-Z_][a-zA-Z0-9_$]*)/.exec(combined);
              if (!mName) {
                warnings.push(`malformed \`define: ${rest}`);
              } else {
                const macroName = mName[1];
                const afterName = combined.slice(macroName.length);
                // Function-like macro iff `(` immediately follows macroName with no whitespace
                if (afterName.startsWith('(')) {
                  const parsed = parseBalancedArgs(afterName, 0);
                  const params = parsed ? parseFormalParams(parsed.args) : null;
                  if (!parsed || (!params && parsed.args.length > 0)) {
                    warnings.push(`malformed function-like \`define: ${macroName}`);
                  } else {
                    const body = stripTrailingComments(afterName.slice(parsed.endIdx));
                    defines.set(macroName, encodeFnMacro(params ?? [], body));
                  }
                } else {
                  defines.set(macroName, stripTrailingComments(afterName));
                }
              }
            }
            for (let k = 0; k <= extraLines; k++) {
              out.push('');
              lineMap.push({ file, line: lineNum + k });
            }
            continue;
          }
          case 'undef':
            if (emitting()) defines.delete(stripTrailingComments(rest));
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
              const subFile =
                typeof resolved === 'string' ? (incPath ?? '<include>') : resolved.path;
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
              warnings.push(
                `\`include ${rest.trim()} skipped (paste its contents into the buffer)`,
              );
            }
            break;
          }
          case 'ifdef':
          case 'ifndef':
          case 'elsif':
          case 'else':
          case 'endif':
            applyCond(name, stripTrailingComments(rest));
            break;
          default:
            if (STRIP.has(name)) break;
            // Not a known directive: fall through to normal line / macro-call handling
            handledDirective = false;
            break;
        }
        if (handledDirective) {
          out.push(''); // keep line numbers stable
          lineMap.push({ file, line: lineNum });
          continue;
        }
      }
    }

    if (!emitting()) {
      blockComment = scanBlockCommentState(rawLine, blockComment);
      out.push('');
      lineMap.push({ file, line: lineNum });
      continue;
    }

    // Collect continuation lines if an active function-like macro call spans multiple lines (F276)
    let combinedLine = rawLine;
    let extraLines = 0;
    while (needsMoreLinesForFnMacro(combinedLine, blockComment, rawLines, idx + 1, defines)) {
      combinedLine += '\n' + rawLines[++idx];
      extraLines++;
    }

    const startInBlock = blockComment;
    blockComment = scanBlockCommentState(combinedLine, startInBlock);
    const expanded = substitute(combinedLine, 0, startInBlock, lineNum);
    const totalLines = extraLines + 1;
    if (extraLines === 0 && !expanded.includes('\n')) {
      out.push(expanded);
      lineMap.push({ file, line: lineNum });
    } else {
      const expLines = expanded.split('\n');
      const limit = Math.min(expLines.length, totalLines);
      for (let k = 0; k < limit; k++) {
        out.push(expLines[k]);
        lineMap.push({ file, line: lineNum + k });
      }
      for (let k = expLines.length; k < totalLines; k++) {
        out.push('');
        lineMap.push({ file, line: lineNum + k });
      }
      for (let k = totalLines; k < expLines.length; k++) {
        out.push(expLines[k]);
        lineMap.push({ file, line: lineNum + totalLines - 1 });
      }
    }
  }
  if (cond.length) warnings.push('unterminated `ifdef');
  return { source: out.join('\n'), warnings, defines, lineMap };
}
