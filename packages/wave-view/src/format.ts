export type Radix = 'hex' | 'dec' | 'bin' | 'signed' | 'ascii';
export type TimeAxis = 'cycles' | 'time';

export const RADIXES: Radix[] = ['hex', 'dec', 'bin', 'signed', 'ascii'];

export function fmtVal(v: number, w: number, radix: Radix): string {
  if (w === 1) return String(v);
  if (radix === 'dec') return String(v);
  if (radix === 'bin') return v.toString(2).padStart(w, '0');
  if (radix === 'signed') {
    const sh = 32 - w;
    return String(w >= 32 ? v | 0 : (v << sh) >> sh);
  }
  if (radix === 'ascii') {
    let s = '';
    for (let i = Math.ceil(w / 8) - 1; i >= 0; i--) {
      const c = (v >>> (i * 8)) & 0xff;
      s += c >= 32 && c < 127 ? String.fromCharCode(c) : '·';
    }
    return s;
  }
  return v.toString(16).padStart(Math.ceil(w / 4), '0');
}

export function fmtT(step: number, axis: TimeAxis = 'cycles'): string {
  if (axis === 'time') return 't=' + step;
  return (step / 2).toFixed(1) + ' cyc';
}

export function fmtDelta(delta: number, axis: TimeAxis = 'cycles'): string {
  if (axis === 'time') return 'Δ' + delta;
  return (delta / 2).toFixed(1) + ' cyc';
}

/** Value of a change list at time t (0 before the first change). */
export function valueAt(list: [number, number, number?][] | undefined, t: number): number {
  if (!list || list.length === 0 || t < list[0][0]) return 0;
  let lo = 0,
    hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (list[mid][0] <= t) lo = mid;
    else hi = mid - 1;
  }
  return list[lo][1];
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
