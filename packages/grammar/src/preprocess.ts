/*
 * Verilog preprocessor: `define / `undef / `include / `ifdef / `ifndef /
 * `else / `endif, object-like macro substitution (no function-like macros),
 * `timescale and other known no-op directives stripped.
 *
 * Comment- and string-aware: macros are not substituted inside comments or
 * string literals. `include resolves through a caller-provided callback; the
 * app resolves everything to '' (paste all files into one buffer — their
 * `defines still apply), the node harnesses read from disk.
 */

export interface PreprocessOptions {
  /** resolve an `include path to source text; return null to skip with a warning */
  include?: (path: string) => string | null;
  /** predefined macros */
  defines?: Record<string, string>;
}

export interface PreprocessResult {
  source: string;
  warnings: string[];
  defines: Map<string, string>;
}

const STRIP = new Set(['timescale', 'default_nettype', 'celldefine', 'endcelldefine', 'resetall']);

export function preprocess(source: string, opts: PreprocessOptions = {}): PreprocessResult {
  const defines = new Map<string, string>(Object.entries(opts.defines ?? {}));
  const warnings: string[] = [];
  const out: string[] = [];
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
  for (const rawLine of source.split(/\r\n|\n|\r/)) {
    // directive lines are recognized only outside block comments
    const dir = blockComment ? null : /^\s*`(\w+)\s*(.*)$/.exec(rawLine);
    if (dir) {
      const [, name, rest] = dir;
      switch (name) {
        case 'define': {
          if (!emitting()) break;
          const m = /^([a-zA-Z_][a-zA-Z0-9_$]*)\s*(.*)$/.exec(rest);
          if (m) defines.set(m[1], m[2].replace(/\s*\/\/.*$/, '').trim());
          else warnings.push(`malformed \`define: ${rest}`);
          break;
        }
        case 'undef':
          if (emitting()) defines.delete(rest.trim());
          break;
        case 'include': {
          if (!emitting()) break;
          const m = /^"([^"]+)"/.exec(rest);
          const path = m?.[1];
          const text = path != null ? (opts.include?.(path) ?? null) : null;
          if (text != null) {
            const sub = preprocess(text, { ...opts, defines: Object.fromEntries(defines) });
            sub.defines.forEach((v, k) => defines.set(k, v));
            warnings.push(...sub.warnings);
            out.push(sub.source);
          } else {
            warnings.push(`\`include ${rest.trim()} skipped (paste its contents into the buffer)`);
          }
          break;
        }
        case 'ifdef':
          cond.push(defines.has(rest.trim()));
          break;
        case 'ifndef':
          cond.push(!defines.has(rest.trim()));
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
          if (emitting()) out.push(substitute(rawLine));
          else out.push('');
          continue;
      }
      out.push(''); // keep line numbers stable
      continue;
    }
    // track block comments across lines (so directives inside them are ignored)
    const opens = (rawLine.match(/\/\*/g) ?? []).length;
    const closes = (rawLine.match(/\*\//g) ?? []).length;
    if (opens > closes) blockComment = true;
    else if (closes > 0) blockComment = false;
    out.push(emitting() ? substitute(rawLine) : '');
  }
  if (cond.length) warnings.push('unterminated `ifdef');
  return { source: out.join('\n'), warnings, defines };
}
