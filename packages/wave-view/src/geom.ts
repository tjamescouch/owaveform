/*
 * Pure lane-geometry builders (no THREE, no DOM) — unit-testable and
 * benchmarkable. All output is windowed to [t0, t1] and LOD-binned: when a
 * signal transitions more than once per pixel column, the column is emitted
 * as a full-height "band" instead of individual edges, so dense activity
 * reads as a solid block like a real logic analyzer.
 *
 * Coordinates: x in time units, y lane-local (level band ±amp/2 around 0).
 * The caller translates each lane into place.
 */
import { hasWideUnknown, type WideTracePlane } from './format.js';

export type ChangeList = [number, number, number?, WideTracePlane?, WideTracePlane?][];

export type BusLabelRun = [
  tStart: number,
  tEnd: number,
  value: number,
  xmask: number,
  wideVal?: WideTracePlane,
  wideX?: WideTracePlane,
];

export interface BitLaneGeom {
  /** horizontal level segments + transition edges: [x1,y1,x2,y2] quads */
  line: number[];
  /** dense-activity spans: [tStart, tEnd] pairs */
  band: number[];
  /** segments for unknown (x) runs — rendered in the x color (D13 stage B) */
  xline: number[];
}

export interface BusLaneGeom {
  line: number[];
  band: number[];
  xline: number[];
  /** stable value runs wide enough to matter: [tStart, tEnd, value, xmask, wideVal?, wideX?] */
  labels: BusLabelRun[];
}

/** index of the last change with time <= t, or -1 */
function idxAt(list: ChangeList, t: number): number {
  let lo = 0,
    hi = list.length - 1,
    ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid][0] <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/**
 * Walk a change list over [t0, t1], yielding stable runs and dense bands.
 * `colW` is the LOD threshold in time units (one pixel column).
 */
function walk(
  list: ChangeList,
  t0: number,
  t1: number,
  colW: number,
  onRun: (
    a: number,
    b: number,
    v: number,
    x: number,
    edgeAtB: boolean,
    wv: WideTracePlane | undefined,
    wx: WideTracePlane | undefined,
  ) => void,
  onBand: (a: number, b: number, vEnd: number) => void,
): void {
  let i = idxAt(list, t0);
  let v = i >= 0 ? list[i][1] : 0;
  let x = i >= 0 ? (list[i][2] ?? 0) : 0;
  let wv = i >= 0 ? list[i][3] : undefined;
  let wx = i >= 0 ? list[i][4] : undefined;
  let t = t0;
  i++;
  while (t < t1) {
    const next = i < list.length ? Math.min(list[i][0], t1) : t1;
    if (i >= list.length || list[i][0] >= t1) {
      onRun(t, t1, v, x, false, wv, wx);
      return;
    }
    if (next - t >= colW || i + 1 >= list.length || list[i + 1][0] - list[i][0] >= colW) {
      // resolvable transition
      onRun(t, next, v, x, true, wv, wx);
      v = list[i][1];
      x = list[i][2] ?? 0;
      wv = list[i][3];
      wx = list[i][4];
      t = next;
      i++;
    } else {
      // dense: swallow every change inside one column, extend while dense
      // (bands keep the signal color even when x is inside — activity blur)
      const bandStart = t;
      let bandEnd = t + colW;
      while (i < list.length && list[i][0] <= bandEnd && list[i][0] < t1) {
        v = list[i][1];
        x = list[i][2] ?? 0;
        wv = list[i][3];
        wx = list[i][4];
        bandEnd = Math.max(bandEnd, list[i][0] + colW);
        i++;
      }
      bandEnd = Math.min(bandEnd, t1);
      onBand(bandStart, bandEnd, v);
      t = bandEnd;
    }
  }
}

export function bitLaneGeom(
  list: ChangeList,
  t0: number,
  t1: number,
  colW: number,
  amp: number,
): BitLaneGeom {
  const yHi = amp / 2,
    yLo = -amp / 2;
  const line: number[] = [];
  const band: number[] = [];
  const xline: number[] = [];
  walk(
    list,
    t0,
    t1,
    colW,
    (a, b, v, x, edge) => {
      if (x & 1) {
        // unknown: red rails at both levels read as "could be either"
        xline.push(a, yHi, b, yHi, a, yLo, b, yLo);
        if (edge) xline.push(b, yLo, b, yHi);
        return;
      }
      const y = v ? yHi : yLo;
      line.push(a, y, b, y);
      if (edge) line.push(b, yLo, b, yHi);
    },
    (a, b) => band.push(a, b),
  );
  return { line, band, xline };
}

export function busLaneGeom(
  list: ChangeList,
  t0: number,
  t1: number,
  colW: number,
  amp: number,
  labelMinW: number,
): BusLaneGeom {
  const yHi = amp / 2,
    yLo = -amp / 2;
  const line: number[] = [];
  const band: number[] = [];
  const xline: number[] = [];
  const labels: BusLabelRun[] = [];
  const XW = colW * 2; // X-crossing width scales with zoom
  walk(
    list,
    t0,
    t1,
    colW,
    (a, b, v, x, edge, wv, wx) => {
      const hasX = x !== 0 || hasWideUnknown(wx);
      const rails = hasX ? xline : line;
      const a2 = a + (a === t0 ? 0 : XW / 2);
      const b2 = b - (edge ? XW / 2 : 0);
      if (b2 > a2) rails.push(a2, yHi, b2, yHi, a2, yLo, b2, yLo);
      if (edge) rails.push(b - XW / 2, yHi, b + XW / 2, yLo, b - XW / 2, yLo, b + XW / 2, yHi);
      if (b - a >= labelMinW) {
        if (wv === undefined && wx === undefined) labels.push([a, b, v, x]);
        else if (wx === undefined) labels.push([a, b, v, x, wv]);
        else labels.push([a, b, v, x, wv, wx]);
      }
    },
    (a, b) => band.push(a, b),
  );
  return { line, band, xline, labels };
}

/** Next change strictly after t, or null. */
export function nextChange(list: ChangeList, t: number): number | null {
  const i = idxAt(list, t);
  return i + 1 < list.length ? list[i + 1][0] : null;
}

/** Previous change strictly before t, or null. */
export function prevChange(list: ChangeList, t: number): number | null {
  const i = idxAt(list, t);
  if (i < 0) return null;
  if (list[i][0] < t) return list[i][0];
  return i > 0 ? list[i - 1][0] : null;
}
