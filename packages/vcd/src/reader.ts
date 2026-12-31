/*
 * Streaming VCD reader. Feed chunks with push(); call end() for the document.
 * Tolerant of real-world output (Icarus, Yosys, Verilator, GTKWave re-saves):
 * arbitrary whitespace/CRLF, multi-char id codes, id aliases, `name [7:0]`
 * (and negative `[5:-2]`) var-name suffixes, values before the first #time,
 * non-monotonic timestamps, $dumpall/$dumpon/$dumpoff blocks, real-valued vars.
 *
 * 4-state mapping (D13 & D30):
 * - `changes` keeps `[time, value, xmask?, wideVal?, wideX?]` for full viewer
 *   and kernel trace compatibility (where `xmask` marks `x | z`).
 * - `fourState` preserves exact 4-state bitvectors (`value`, `xmask` for `x`
 *   only, `zmask` for `z` only) across all widths up to MAX_VCD_WIDTH = 4096,
 *   and `sawZ` records signals that ever carried high-impedance `z` bits.
 */

export type VcdChange = [
  time: number,
  value: number,
  xmask?: number,
  wideVal?: string | bigint,
  wideX?: string | bigint,
];

export interface Vcd4StateChange {
  time: number;
  /** Bit-1 plane (0 where bit is 0, x, or z). */
  value: bigint;
  /** Unknown `x` plane (1 only where bit is `x`/`X`). */
  xmask: bigint;
  /** High-impedance `z` plane (1 only where bit is `z`/`Z`). */
  zmask: bigint;
}

export const MAX_VCD_WIDTH = 4096;

export interface VcdVar {
  id: string;
  name: string;
  /** full dotted name including scopes */
  path: string;
  width: number;
  type: string;
  scope: string[];
  /** declared MSB index when `$var` included `[msb:lsb]` or `[bit]` */
  msb?: number;
  /** declared LSB index when `$var` included `[msb:lsb]` or `[bit]` */
  lsb?: number;
}

export interface VcdTimescale {
  value: number;
  unit: string;
}

export interface VcdDoc {
  date: string | null;
  version: string | null;
  timescale: VcdTimescale | null;
  vars: VcdVar[];
  /** change lists keyed by var path (aliases each get a copy by reference);
   *  entries are [time, value, xmask?, wideVal?, wideX?] */
  changes: Map<string, VcdChange[]>;
  /** exact 4-state (`0`/`1`/`x`/`z`) change lists keyed by var path */
  fourState: Map<string, Vcd4StateChange[]>;
  sawXZ: Set<string>;
  sawZ: Set<string>;
  truncated: Set<string>;
  endTime: number;
  warnings: string[];
}

const SECTION_TEXT = new Set(['date', 'version', 'comment', 'timescale']);

export class VcdParser {
  private buf = '';
  private inHeader = true;
  private section: string | null = null;
  private sectionTokens: string[] = [];
  private scopeStack: string[] = [];
  private pendingVector: { kind: 'b' | 'r'; digits: string } | null = null;
  private time = 0;
  private idChanges = new Map<string, VcdChange[]>();
  private idFourState = new Map<string, Vcd4StateChange[]>();
  private idInfo = new Map<string, { width: number; paths: string[] }>();
  private idSawXZ = new Set<string>();
  private idSawZ = new Set<string>();

  readonly doc: VcdDoc = {
    date: null,
    version: null,
    timescale: null,
    vars: [],
    changes: new Map(),
    fourState: new Map(),
    sawXZ: new Set(),
    sawZ: new Set(),
    truncated: new Set(),
    endTime: 0,
    warnings: [],
  };

  push(chunk: string): void {
    this.buf += chunk;
    // keep a trailing partial token in the buffer
    let end = this.buf.length;
    while (end > 0 && !/\s/.test(this.buf[end - 1])) end--;
    const usable = this.buf.slice(0, end);
    this.buf = this.buf.slice(end);
    if (usable.length === 0) return;
    for (const tok of usable.split(/\s+/)) if (tok) this.token(tok);
  }

  end(): VcdDoc {
    if (this.buf.trim()) this.token(this.buf.trim());
    this.buf = '';
    // fan changes out to all alias paths
    for (const [id, list] of this.idChanges) {
      const info = this.idInfo.get(id);
      if (!info) continue;
      for (const p of info.paths) this.doc.changes.set(p, list);
      if (this.idSawXZ.has(id)) for (const p of info.paths) this.doc.sawXZ.add(p);
      if (this.idSawZ.has(id)) for (const p of info.paths) this.doc.sawZ.add(p);
    }
    for (const [id, list4] of this.idFourState) {
      const info = this.idInfo.get(id);
      if (!info) continue;
      for (const p of info.paths) this.doc.fourState.set(p, list4);
    }
    return this.doc;
  }

  private token(tok: string): void {
    if (this.section !== null) {
      if (tok === '$end') this.endSection();
      else this.sectionTokens.push(tok);
      return;
    }
    // a pending vector's id code may be ANY printable chars — including '$'
    // (Icarus hands out '$' as an id) — so consume it before directive checks
    if (this.pendingVector) {
      this.valueToken(tok);
      return;
    }
    if (tok[0] === '$') {
      const kw = tok.slice(1);
      if (kw === 'enddefinitions') {
        this.section = 'enddefinitions';
        this.sectionTokens = [];
      } else if (kw === 'end') {
        // stray $end (e.g. after $dumpvars) — ignore
      } else if (SECTION_TEXT.has(kw) || kw === 'scope' || kw === 'var' || kw === 'upscope') {
        this.section = kw;
        this.sectionTokens = [];
      } else if (['dumpvars', 'dumpall', 'dumpon', 'dumpoff'].includes(kw)) {
        // value-change block markers: values follow until a stray $end
      } else {
        this.doc.warnings.push(`unknown directive ${tok} (ignored)`);
      }
      return;
    }
    if (this.inHeader) {
      this.doc.warnings.push(`value token before $enddefinitions: ${tok}`);
      return;
    }
    this.valueToken(tok);
  }

  private endSection(): void {
    const kw = this.section!;
    const toks = this.sectionTokens;
    this.section = null;
    switch (kw) {
      case 'date':
        this.doc.date = toks.join(' ');
        break;
      case 'version':
        this.doc.version = toks.join(' ');
        break;
      case 'comment':
        break;
      case 'timescale': {
        const text = toks.join(' ');
        const m = text.match(/([0-9]+)\s*([munpf]?s)/);
        if (m) this.doc.timescale = { value: parseInt(m[1], 10), unit: m[2] };
        else this.doc.warnings.push(`unparseable $timescale: ${text}`);
        break;
      }
      case 'scope':
        // "$scope module top $end" — push the name (2nd token)
        this.scopeStack.push(toks[1] ?? toks[0] ?? '?');
        break;
      case 'upscope':
        this.scopeStack.pop();
        break;
      case 'var': {
        // $var <type> <width> <id> <name...> $end  (name may include "[7:0]" or "[5:-2]")
        const [type, widthStr, id, ...nameToks] = toks;
        if (!id || !nameToks.length) {
          this.doc.warnings.push(`malformed $var: ${toks.join(' ')}`);
          break;
        }
        const rawName = nameToks.join(' ');
        const rangeMatch = /\s*\[(-?\d+)(?::(-?\d+))?\]$/.exec(rawName);
        const name = rangeMatch ? rawName.slice(0, rangeMatch.index) : rawName;
        const width = parseInt(widthStr, 10) || 1;
        const path = [...this.scopeStack, name].join('.');
        const v: VcdVar = { id, name, path, width, type, scope: [...this.scopeStack] };
        if (rangeMatch) {
          const left = parseInt(rangeMatch[1], 10);
          const right = rangeMatch[2] !== undefined ? parseInt(rangeMatch[2], 10) : left;
          v.msb = left;
          v.lsb = right;
        }
        this.doc.vars.push(v);
        if (width > MAX_VCD_WIDTH) this.doc.truncated.add(path);
        const info = this.idInfo.get(id);
        if (info) info.paths.push(path);
        else this.idInfo.set(id, { width, paths: [path] });
        break;
      }
      case 'enddefinitions':
        this.inHeader = false;
        break;
    }
  }

  private valueToken(tok: string): void {
    if (this.pendingVector) {
      const { kind, digits } = this.pendingVector;
      this.pendingVector = null;
      if (kind === 'r') return; // real values: skipped (id consumed)
      const parsed = this.parseBits(tok, digits);
      this.record(tok, parsed.v, parsed.xz, parsed.wv, parsed.wxz);
      this.record4State(tok, parsed.bv, parsed.bxOnly, parsed.bzOnly);
      return;
    }
    const c = tok[0];
    if (c === '#') {
      const t = parseInt(tok.slice(1), 10);
      if (Number.isFinite(t)) {
        if (t < this.time)
          this.doc.warnings.push(`non-monotonic timestamp #${t} (clamped to ${this.time})`);
        else this.time = t;
        this.doc.endTime = Math.max(this.doc.endTime, this.time);
      }
      return;
    }
    if (c === 'b' || c === 'B' || c === 'r' || c === 'R') {
      const digits = tok.slice(1);
      const kind = c === 'r' || c === 'R' ? 'r' : 'b';
      this.pendingVector = { kind, digits };
      return;
    }
    if ('01xXzZ'.includes(c)) {
      const id = tok.slice(1);
      if (!id) {
        this.doc.warnings.push(`scalar change without id: ${tok}`);
        return;
      }
      const low = c.toLowerCase();
      const isZ = low === 'z';
      const isX = low === 'x';
      const isXZ = isX || isZ;
      if (isXZ) this.idSawXZ.add(id);
      if (isZ) this.idSawZ.add(id);
      const bitVal = c === '1' ? 1 : 0;
      this.record(id, bitVal, isXZ ? 1 : 0);
      this.record4State(id, BigInt(bitVal), isX ? 1n : 0n, isZ ? 1n : 0n);
      return;
    }
    this.doc.warnings.push(`unrecognized token: ${tok.slice(0, 20)}`);
  }

  private parseBits(
    id: string,
    digits: string,
  ): {
    v: number;
    xz: number;
    wv?: bigint;
    wxz?: bigint;
    bv: bigint;
    bxOnly: bigint;
    bzOnly: bigint;
  } {
    const declW = this.idInfo.get(id)?.width ?? digits.length;
    const effW = Math.min(MAX_VCD_WIDTH, declW);
    const lead = digits[0]?.toLowerCase();
    // VCD left-extension: short vectors extend with 0, or with the leftmost
    // digit when it is x/z (so `bZ` on an 8-bit or 64-bit var is all-z)
    if (digits.length < effW && (lead === 'x' || lead === 'z')) {
      digits = digits[0].repeat(effW - digits.length) + digits;
    }

    let sawXZ = false;
    let sawZ = false;
    let bv = 0n;
    let bxOnly = 0n;
    let bzOnly = 0n;
    const start = Math.max(0, digits.length - effW);
    for (let i = start; i < digits.length; i++) {
      const ch = digits[i];
      bv <<= 1n;
      bxOnly <<= 1n;
      bzOnly <<= 1n;
      if (ch === '1') {
        bv |= 1n;
      } else if (ch === 'z' || ch === 'Z') {
        bzOnly |= 1n;
        sawXZ = true;
        sawZ = true;
      } else if (ch !== '0') {
        bxOnly |= 1n;
        sawXZ = true;
      }
    }
    for (let i = 0; i < start; i++) {
      const ch = digits[i];
      if (ch === 'z' || ch === 'Z') {
        sawXZ = true;
        sawZ = true;
      } else if (ch !== '0' && ch !== '1') {
        sawXZ = true;
      }
    }
    if (sawXZ) this.idSawXZ.add(id);
    if (sawZ) this.idSawZ.add(id);

    const bxz = bxOnly | bzOnly;
    const lowV = Number(bv & 0xffffffffn) >>> 0;
    const lowXZ = Number(bxz & 0xffffffffn) >>> 0;
    if (effW <= 32) {
      return { v: lowV, xz: lowXZ, bv, bxOnly, bzOnly };
    }
    return { v: lowV, xz: lowXZ, wv: bv, wxz: bxz, bv, bxOnly, bzOnly };
  }

  private record4State(id: string, value: bigint, xmask: bigint, zmask: bigint): void {
    let list = this.idFourState.get(id);
    if (!list) {
      list = [];
      this.idFourState.set(id, list);
    }
    const same = (e: Vcd4StateChange): boolean =>
      e.value === value && e.xmask === xmask && e.zmask === zmask;
    const last = list[list.length - 1];
    if (last && last.time === this.time) {
      list[list.length - 1] = { time: this.time, value, xmask, zmask };
      const prev = list[list.length - 2];
      if (prev && same(prev)) list.pop();
    } else if (!last || !same(last)) {
      list.push({ time: this.time, value, xmask, zmask });
    }
  }

  private record(id: string, value: number, xmask = 0, wideVal?: bigint, wideX?: bigint): void {
    let list = this.idChanges.get(id);
    if (!list) {
      list = [];
      this.idChanges.set(id, list);
    }
    const last = list[list.length - 1];
    if (wideVal === undefined) {
      if (last && last[0] === this.time) {
        last[1] = value;
        if (xmask) last[2] = xmask;
        else if (last.length > 2) last.length = 2;
        const prev = list[list.length - 2];
        if (prev && prev[1] === value && (prev[2] ?? 0) === xmask) list.pop();
      } else if (!last || last[1] !== value || (last[2] ?? 0) !== xmask) {
        list.push(xmask ? [this.time, value, xmask] : [this.time, value]);
      }
      return;
    }

    const wvHex = `0x${wideVal.toString(16)}`;
    const wx = wideX ?? 0n;
    const wxHex = wx !== 0n ? `0x${wx.toString(16)}` : undefined;
    const buildEntry = (): VcdChange =>
      wxHex !== undefined
        ? [this.time, value, xmask, wvHex, wxHex]
        : [this.time, value, xmask, wvHex];
    const sameAs = (e: VcdChange): boolean =>
      e[1] === value && (e[2] ?? 0) === xmask && e[3] === wvHex && e[4] === wxHex;

    if (last && last[0] === this.time) {
      list[list.length - 1] = buildEntry();
      const prev = list[list.length - 2];
      if (prev && sameAs(prev)) list.pop();
    } else if (!last || !sameAs(last)) {
      list.push(buildEntry());
    }
  }
}

/** One-shot convenience over VcdParser. */
export function parseVcd(text: string): VcdDoc {
  const p = new VcdParser();
  p.push(text);
  return p.end();
}
