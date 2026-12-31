/*
 * Exact 4-state (`0`, `1`, `x`, `z`) bitvector representation, VCD sampling,
 * clock-edge extraction, and Verilog literal / wildcard pattern parsing.
 *
 * Pure TypeScript (no DOM, no Node built-ins) so it runs identically in
 * browser tabs, single-file HTML builds, and Node CLI / CI test runners.
 */
import type { Vcd4StateChange, VcdChange, VcdDoc, VcdTimescale, VcdVar } from './reader.js';

export type Bit4 = '0' | '1' | 'x' | 'z';

export interface FourStateVec {
  width: number;
  /** Bit-1 plane (`0` where bit is `0`, `x`, or `z`). */
  value: bigint;
  /** Unknown `x` plane (`1` only where bit is `x`/`X`). */
  xmask: bigint;
  /** High-impedance `z` plane (`1` only where bit is `z`/`Z`). */
  zmask: bigint;
}

export interface FourStatePattern extends FourStateVec {
  /** Wildcard `?` don't-care bitmask (`1` where bit is `?`). */
  qmask: bigint;
}

export function widthMask(width: number): bigint {
  if (width <= 0) return 0n;
  return (1n << BigInt(width)) - 1n;
}

export function bit4At(vec: FourStateVec, bitIndex: number): Bit4 {
  if (bitIndex < 0 || bitIndex >= vec.width) return 'x';
  const mask = 1n << BigInt(bitIndex);
  if ((vec.zmask & mask) !== 0n) return 'z';
  if ((vec.xmask & mask) !== 0n) return 'x';
  return (vec.value & mask) !== 0n ? '1' : '0';
}

/** Format a 4-state vector as an exact MSB-to-LSB `'0' | '1' | 'x' | 'z'` string. */
export function format4StateBits(vec: FourStateVec): string {
  const w = Math.max(1, vec.width);
  let out = '';
  for (let i = w - 1; i >= 0; i--) {
    out += bit4At(vec, i);
  }
  return out;
}

/**
 * Format a 4-state vector as `0x...` hex with per-nibble `x`/`X`/`z`/`Z` markers:
 * - all 4 bits `x` -> `x`; mixed `x` -> `X`
 * - all 4 bits `z` -> `z`; mixed `z` (with no `x`) -> `Z`
 */
export function format4StateHex(vec: FourStateVec): string {
  const w = Math.max(1, vec.width);
  const nibbles = Math.ceil(w / 4);
  let out = '0x';
  for (let n = nibbles - 1; n >= 0; n--) {
    const lo = n * 4;
    const take = Math.min(4, w - lo);
    const mask = (1n << BigInt(take)) - 1n;
    const sh = BigInt(lo);
    const v = (vec.value >> sh) & mask;
    const x = (vec.xmask >> sh) & mask;
    const z = (vec.zmask >> sh) & mask;
    if (x === 0n && z === 0n) {
      out += v.toString(16);
    } else if (x === mask) {
      out += 'x';
    } else if (z === mask) {
      out += 'z';
    } else if (x !== 0n) {
      out += 'X';
    } else {
      out += 'Z';
    }
  }
  return out;
}

export function slice4State(vec: FourStateVec, msb: number, lsb: number): FourStateVec {
  const hi = Math.max(msb, lsb);
  const lo = Math.min(msb, lsb);
  const w = hi - lo + 1;
  let value = 0n;
  let xmask = 0n;
  let zmask = 0n;
  for (let i = 0; i < w; i++) {
    const b = bit4At(vec, lo + i);
    const bit = 1n << BigInt(i);
    if (b === '1') value |= bit;
    else if (b === 'x') xmask |= bit;
    else if (b === 'z') zmask |= bit;
  }
  return { width: w, value, xmask, zmask };
}

const varIndexCache = new WeakMap<VcdDoc, Map<string, VcdVar>>();

export function getVcdVarMap(doc: VcdDoc): Map<string, VcdVar> {
  let map = varIndexCache.get(doc);
  if (!map) {
    map = new Map<string, VcdVar>();
    for (const v of doc.vars) {
      if (!map.has(v.path)) map.set(v.path, v);
    }
    varIndexCache.set(doc, map);
  }
  return map;
}

/**
 * Resolve a user-supplied signal name against `doc.vars`.
 * Accepts an exact `path` (`top.u0.q`), a scoped path under `scopePrefix`,
 * or a unique suffix (`u0.q` or `q` when unambiguous).
 */
export function resolveVcdSignalPath(
  doc: VcdDoc,
  query: string,
  scopePrefix?: string,
): string | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const varMap = getVcdVarMap(doc);
  if (varMap.has(trimmed)) return trimmed;
  if (scopePrefix) {
    const scoped = `${scopePrefix}.${trimmed}`;
    if (varMap.has(scoped)) return scoped;
  }
  const unescaped = trimmed.replace(/^\\/, '');
  const suffixMatches: string[] = [];
  const seen = new Set<string>();
  for (const v of doc.vars) {
    if (seen.has(v.path)) continue;
    seen.add(v.path);
    const normPath = v.path
      .split('.')
      .map((s) => s.replace(/^\\/, ''))
      .join('.');
    if (normPath === unescaped || normPath.endsWith(`.${unescaped}`)) {
      suffixMatches.push(v.path);
    }
  }
  if (suffixMatches.length === 1) return suffixMatches[0];
  // If multiple matches exist:
  // 1) if they share one VCD alias `id`, pick the shortest canonical path;
  // 2) otherwise if there is a unique shallowest-hierarchy match (e.g. top-level `tb.clk`
  //    at depth 1 vs child port `tb.u0.clk` at depth 2, while keeping same-depth `tb.u0.q`
  //    vs `tb.u1.q` ambiguous), return the unique shallowest signal.
  if (suffixMatches.length > 1) {
    const ids = new Set(suffixMatches.map((p) => varMap.get(p)?.id));
    if (ids.size === 1) {
      suffixMatches.sort((a, b) => a.length - b.length || a.localeCompare(b));
      return suffixMatches[0];
    }
    const depths = suffixMatches.map((p) => p.split('.').length);
    const minDepth = Math.min(...depths);
    const shallowest = suffixMatches.filter((p) => p.split('.').length === minDepth);
    if (shallowest.length === 1) return shallowest[0];
  }
  return null;
}

function entryFromLegacyChange(e: VcdChange, mask: bigint): Vcd4StateChange {
  const value = (e[3] !== undefined ? BigInt(e[3]) : BigInt(e[1] >>> 0)) & mask;
  const xmask = (e[4] !== undefined ? BigInt(e[4]) : BigInt((e[2] ?? 0) >>> 0)) & mask;
  return { time: e[0], value: value & ~xmask, xmask, zmask: 0n };
}

export interface Sample4StateOptions {
  /** Sample strictly before `time` (`entry.time < time`, IEEE 1800 Preponed region). */
  strictlyBefore?: boolean;
  /** Value returned when `time` precedes the first recorded VCD entry (default `'x'`). */
  uninitialized?: 'x' | '0';
}

/**
 * Sample a VCD signal's exact 4-state (`0`/`1`/`x`/`z`) vector at `time` in O(log N).
 */
export function sampleVcd4State(
  doc: VcdDoc,
  path: string,
  time: number,
  opts: Sample4StateOptions = {},
): FourStateVec {
  const v = getVcdVarMap(doc).get(path);
  const width = v?.width ?? 1;
  const mask = widthMask(width);
  const strictlyBefore = opts.strictlyBefore ?? false;
  const uninit = opts.uninitialized ?? 'x';

  const list4 = doc.fourState?.get(path);
  if (list4 && list4.length > 0) {
    let lo = 0;
    let hi = list4.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cmp = strictlyBefore ? list4[mid].time < time : list4[mid].time <= time;
      if (cmp) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (ans < 0) {
      return {
        width,
        value: 0n,
        xmask: uninit === 'x' ? mask : 0n,
        zmask: 0n,
      };
    }
    const hit = list4[ans];
    return {
      width,
      value: hit.value & mask,
      xmask: hit.xmask & mask,
      zmask: hit.zmask & mask,
    };
  }

  const legacy = doc.changes.get(path);
  if (legacy && legacy.length > 0) {
    let lo = 0;
    let hi = legacy.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cmp = strictlyBefore ? legacy[mid][0] < time : legacy[mid][0] <= time;
      if (cmp) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (ans < 0) {
      return {
        width,
        value: 0n,
        xmask: uninit === 'x' ? mask : 0n,
        zmask: 0n,
      };
    }
    const c = entryFromLegacyChange(legacy[ans], mask);
    return { width, value: c.value, xmask: c.xmask, zmask: 0n };
  }

  return {
    width,
    value: 0n,
    xmask: uninit === 'x' ? mask : 0n,
    zmask: 0n,
  };
}

export type ClockEdgeKind = 'posedge' | 'negedge' | 'both';

export interface ClockEdgeOptions {
  startTime?: number;
  endTime?: number;
  /**
   * When true, counts `x/z -> 1` and `0 -> x/z` as posedges per IEEE 1364 Table 44.
   * Defaults to `false` (strict `0 -> 1` and `1 -> 0`) so power-up `x -> 0` initialization
   * in Yosys `sim -vcd` and gate sims is not miscounted as a clock edge.
   */
  includeUnknownEdges?: boolean;
}

/**
 * Extract active clock-edge timestamps from bit 0 of `clockPath`.
 */
export function extractClockEdges(
  doc: VcdDoc,
  clockPath: string,
  edge: ClockEdgeKind = 'posedge',
  opts: ClockEdgeOptions = {},
): number[] {
  const startTime = opts.startTime ?? 0;
  const endTime = opts.endTime ?? doc.endTime;
  const includeXZ = opts.includeUnknownEdges ?? false;

  const list4 = doc.fourState?.get(clockPath);
  const entries: { time: number; bit: Bit4 }[] = [];
  if (list4) {
    for (const e of list4) {
      const b: Bit4 =
        (e.zmask & 1n) !== 0n
          ? 'z'
          : (e.xmask & 1n) !== 0n
            ? 'x'
            : (e.value & 1n) !== 0n
              ? '1'
              : '0';
      entries.push({ time: e.time, bit: b });
    }
  } else {
    for (const e of doc.changes.get(clockPath) ?? []) {
      const b: Bit4 = ((e[2] ?? 0) & 1) !== 0 ? 'x' : (e[1] & 1) !== 0 ? '1' : '0';
      entries.push({ time: e[0], bit: b });
    }
  }

  const edges: number[] = [];
  let prev: Bit4 | null = null;
  for (const { time, bit } of entries) {
    if (prev !== null && prev !== bit && time >= startTime && time <= endTime) {
      const prevUnknown = prev === 'x' || prev === 'z';
      const curUnknown = bit === 'x' || bit === 'z';
      const isPos =
        (prev === '0' && bit === '1') ||
        (includeXZ && ((prev === '0' && curUnknown) || (prevUnknown && bit === '1')));
      const isNeg =
        (prev === '1' && bit === '0') ||
        (includeXZ && ((prev === '1' && curUnknown) || (prevUnknown && bit === '0')));
      if (
        (edge === 'posedge' && isPos) ||
        (edge === 'negedge' && isNeg) ||
        (edge === 'both' && (isPos || isNeg))
      ) {
        edges.push(time);
      }
    }
    prev = bit;
  }
  return edges;
}

/** Convert a `VcdTimescale` (e.g. `10 ps`, `1 ns`) to femtoseconds per tick. */
export function timescaleToFemtoseconds(ts: VcdTimescale | null): bigint {
  if (!ts) return 1_000_000n; // default 1 ns = 10^6 fs
  const unitMap: Record<string, bigint> = {
    fs: 1n,
    ps: 1_000n,
    ns: 1_000_000n,
    us: 1_000_000_000n,
    ms: 1_000_000_000_000n,
    s: 1_000_000_000_000_000n,
  };
  return BigInt(Math.max(1, ts.value)) * (unitMap[ts.unit] ?? 1_000_000n);
}

/**
 * Parse a 4-state integer, hex, binary, or Verilog literal (`8'h48`, `4'b10xz`,
 * `8'b1010_????`, `'0`, `'1`, `'x`, `'z`, `0xff`, `42`) into bit planes.
 */
export function parse4StatePattern(
  raw: string | number | bigint,
  contextWidth = 32,
): FourStatePattern {
  if (typeof raw === 'number') {
    const w = Math.max(1, contextWidth);
    const mask = widthMask(w);
    return { width: w, value: BigInt(Math.trunc(raw)) & mask, xmask: 0n, zmask: 0n, qmask: 0n };
  }
  if (typeof raw === 'bigint') {
    const w = Math.max(1, contextWidth);
    const mask = widthMask(w);
    return { width: w, value: raw & mask, xmask: 0n, zmask: 0n, qmask: 0n };
  }

  const s = raw.trim().replace(/_/g, '');
  if (s === "'0") {
    return { width: contextWidth, value: 0n, xmask: 0n, zmask: 0n, qmask: 0n };
  }
  if (s === "'1") {
    return {
      width: contextWidth,
      value: widthMask(contextWidth),
      xmask: 0n,
      zmask: 0n,
      qmask: 0n,
    };
  }
  if (s === "'x" || s === "'X") {
    return {
      width: contextWidth,
      value: 0n,
      xmask: widthMask(contextWidth),
      zmask: 0n,
      qmask: 0n,
    };
  }
  if (s === "'z" || s === "'Z") {
    return {
      width: contextWidth,
      value: 0n,
      xmask: 0n,
      zmask: widthMask(contextWidth),
      qmask: 0n,
    };
  }
  if (s === "'?") {
    return {
      width: contextWidth,
      value: 0n,
      xmask: 0n,
      zmask: 0n,
      qmask: widthMask(contextWidth),
    };
  }

  const verilogBased = /^(\d+)?'s?([bBhHoOdD])([0-9a-fA-FxXzZ?]+)$/.exec(s);
  if (verilogBased) {
    const explicitW = verilogBased[1] ? parseInt(verilogBased[1], 10) : undefined;
    const base = verilogBased[2].toLowerCase();
    const digits = verilogBased[3];
    if (base === 'd') {
      const w = explicitW ?? Math.max(1, contextWidth);
      const mask = widthMask(w);
      if (/^[xX]$/.test(digits)) {
        return { width: w, value: 0n, xmask: mask, zmask: 0n, qmask: 0n };
      }
      if (/^[zZ]$/.test(digits)) {
        return { width: w, value: 0n, xmask: 0n, zmask: mask, qmask: 0n };
      }
      if (digits === '?') {
        return { width: w, value: 0n, xmask: 0n, zmask: 0n, qmask: mask };
      }
      return { width: w, value: BigInt(digits) & mask, xmask: 0n, zmask: 0n, qmask: 0n };
    }
    const groupBits = base === 'h' ? 4 : base === 'o' ? 3 : 1;
    let bitChars = '';
    for (const ch of digits) {
      const low = ch.toLowerCase();
      if (low === 'x' || low === 'z' || low === '?') {
        bitChars += low.repeat(groupBits);
      } else {
        const num = parseInt(low, 1 << groupBits);
        if (Number.isNaN(num)) {
          throw new Error(`invalid digit "${ch}" in literal "${raw}"`);
        }
        bitChars += num.toString(2).padStart(groupBits, '0');
      }
    }
    const w = explicitW ?? Math.max(bitChars.length, 1);
    const lead = bitChars[0];
    const padChar = lead === 'x' || lead === 'z' || lead === '?' ? lead : '0';
    if (bitChars.length < w) {
      bitChars = padChar.repeat(w - bitChars.length) + bitChars;
    } else if (bitChars.length > w) {
      bitChars = bitChars.slice(bitChars.length - w);
    }
    return bitsToPattern(bitChars);
  }

  if (/^0[xX][0-9a-fA-FxXzZ?]+$/.test(s)) {
    return parse4StatePattern(`'h${s.slice(2)}`, contextWidth);
  }
  if (/^0[bB][01xXzZ?]+$/.test(s)) {
    return parse4StatePattern(`'b${s.slice(2)}`, contextWidth);
  }
  if (/^[+-]?\d+$/.test(s)) {
    const w = Math.max(1, contextWidth);
    const mask = widthMask(w);
    return { width: w, value: BigInt(s) & mask, xmask: 0n, zmask: 0n, qmask: 0n };
  }
  if (/^[01xXzZ?]+$/.test(s)) {
    return bitsToPattern(s.toLowerCase());
  }

  throw new Error(`unparseable 4-state literal: "${raw}"`);
}

function bitsToPattern(bitChars: string): FourStatePattern {
  const width = Math.max(1, bitChars.length);
  let value = 0n;
  let xmask = 0n;
  let zmask = 0n;
  let qmask = 0n;
  for (let i = 0; i < bitChars.length; i++) {
    value <<= 1n;
    xmask <<= 1n;
    zmask <<= 1n;
    qmask <<= 1n;
    const c = bitChars[i];
    if (c === '1') value |= 1n;
    else if (c === 'x') xmask |= 1n;
    else if (c === 'z') zmask |= 1n;
    else if (c === '?') qmask |= 1n;
  }
  return { width, value, xmask, zmask, qmask };
}
