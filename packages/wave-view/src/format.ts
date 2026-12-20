export type Radix = 'hex' | 'dec' | 'bin' | 'signed' | 'ascii';
export type TimeAxis = 'cycles' | 'time' | 'ps';
export type WideTracePlane = string | bigint;
export type TraceChange = [
  time: number,
  value: number,
  xmask?: number,
  wideVal?: WideTracePlane,
  wideX?: WideTracePlane,
];

export function toWideBigInt(v: WideTracePlane | undefined): bigint | undefined {
  if (v === undefined) return undefined;
  return typeof v === 'bigint' ? v : BigInt(v);
}

export function hasWideUnknown(v: WideTracePlane | undefined): boolean {
  if (v === undefined) return false;
  if (typeof v === 'bigint') return v !== 0n;
  return v !== '0x0' && BigInt(v) !== 0n;
}

export const RADIXES: Radix[] = ['hex', 'dec', 'bin', 'signed', 'ascii'];

/** Format picoseconds into compact engineering units (`ps`, `ns`, `us`). */
export function fmtPs(ps: number): string {
  if (ps === 0) return '0 ps';
  const sign = ps < 0 ? '-' : '';
  const a = Math.abs(ps);
  if (a < 1_000) return `${sign}${Math.round(a)} ps`;
  if (a < 1_000_000) return `${sign}${parseFloat((a / 1_000).toFixed(3))} ns`;
  return `${sign}${parseFloat((a / 1_000_000).toFixed(3))} us`;
}

export function fmtVal(
  v: number,
  w: number,
  radix: Radix,
  x = 0,
  wideVal?: WideTracePlane,
  wideX?: WideTracePlane,
): string {
  if (w === 1) return x & 1 ? 'x' : String(v);
  if (w > 32) {
    const mask = (1n << BigInt(w)) - 1n;
    const bv = (toWideBigInt(wideVal) ?? BigInt(v >>> 0)) & mask;
    const bx = (toWideBigInt(wideX) ?? BigInt(x >>> 0)) & mask;
    if (bx !== 0n && (radix === 'dec' || radix === 'signed')) return 'x';
    if (radix === 'dec') return bv.toString(10);
    if (radix === 'signed') return BigInt.asIntN(w, bv).toString(10);
    if (radix === 'bin') {
      let s = '';
      for (let i = w - 1; i >= 0; i--) {
        const bi = BigInt(i);
        s += (bx >> bi) & 1n ? 'x' : String((bv >> bi) & 1n);
      }
      return s;
    }
    if (radix === 'ascii') {
      let s = '';
      for (let i = Math.ceil(w / 8) - 1; i >= 0; i--) {
        const sh = BigInt(i * 8);
        if ((bx >> sh) & 0xffn) {
          s += 'x';
          continue;
        }
        const c = Number((bv >> sh) & 0xffn);
        s += c >= 32 && c < 127 ? String.fromCharCode(c) : '·';
      }
      return s;
    }
    let s = '';
    for (let i = Math.ceil(w / 4) - 1; i >= 0; i--) {
      const sh = BigInt(i * 4);
      const xn = (bx >> sh) & 0xfn;
      s += xn !== 0n ? 'x' : ((bv >> sh) & 0xfn).toString(16);
    }
    return s;
  }

  if (x !== 0 && (radix === 'dec' || radix === 'signed')) return 'x';
  if (radix === 'dec') return String(v >>> 0);
  if (radix === 'bin') {
    let s = '';
    for (let i = w - 1; i >= 0; i--) s += (x >>> i) & 1 ? 'x' : String((v >>> i) & 1);
    return s;
  }
  if (radix === 'signed') {
    const sh = 32 - w;
    return String(w >= 32 ? v | 0 : (v << sh) >> sh);
  }
  if (radix === 'ascii') {
    let s = '';
    for (let i = Math.ceil(w / 8) - 1; i >= 0; i--) {
      if ((x >>> (i * 8)) & 0xff) {
        s += 'x';
        continue;
      }
      const c = (v >>> (i * 8)) & 0xff;
      s += c >= 32 && c < 127 ? String.fromCharCode(c) : '·';
    }
    return s;
  }
  // hex: any x bit in a nibble makes the whole digit x
  let s = '';
  for (let i = Math.ceil(w / 4) - 1; i >= 0; i--) {
    const xn = (x >>> (i * 4)) & 0xf;
    s += xn ? 'x' : ((v >>> (i * 4)) & 0xf).toString(16);
  }
  return s;
}

export function fmtT(step: number, axis: TimeAxis = 'cycles'): string {
  if (axis === 'ps') return fmtPs(step);
  if (axis === 'time') return 't=' + step;
  return (step / 2).toFixed(1) + ' cyc';
}

export function fmtDelta(delta: number, axis: TimeAxis = 'cycles'): string {
  if (axis === 'ps') return 'Δ' + fmtPs(delta);
  if (axis === 'time') return 'Δ' + delta;
  return (delta / 2).toFixed(1) + ' cyc';
}

/** Value of a change list at time t (0 before the first change). */
export function valueAt(list: TraceChange[] | undefined, t: number): number {
  const e = entryAt(list, t);
  return e ? e[1] : 0;
}

/** xmask of a change list at time t (0 = fully defined). */
export function xmaskAt(list: TraceChange[] | undefined, t: number): number {
  const e = entryAt(list, t);
  return e ? (e[2] ?? 0) : 0;
}

/** Full BigInt value of a >32-bit change list at time t, if recorded. */
export function wideValueAt(list: TraceChange[] | undefined, t: number): bigint | undefined {
  const e = entryAt(list, t);
  return e ? toWideBigInt(e[3]) : undefined;
}

/** Full BigInt xmask of a >32-bit change list at time t, if recorded. */
export function wideXmaskAt(list: TraceChange[] | undefined, t: number): bigint | undefined {
  const e = entryAt(list, t);
  return e ? toWideBigInt(e[4]) : undefined;
}

export function entryAt(list: TraceChange[] | undefined, t: number): TraceChange | null {
  if (!list || list.length === 0 || t < list[0][0]) return null;
  let lo = 0,
    hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid][0] <= t) lo = mid;
    else hi = mid - 1;
  }
  return list[lo];
}

/** Pick a 1-2-5 grid spacing so lines are at least minPx apart. */
export function gridSpacing(pps: number, minPx: number): number {
  const minSteps = minPx / pps;
  let mag = Math.pow(10, Math.floor(Math.log10(Math.max(minSteps, 1e-9))));
  for (;;) {
    for (const m of [1, 2, 5]) {
      if (m * mag >= minSteps) return m * mag;
    }
    mag *= 10;
  }
}
