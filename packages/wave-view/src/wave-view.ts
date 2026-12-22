/*
 * Waveform viewer — Phase 3 "viewer as a product".
 *
 * Scale: geometry is built only for the visible time window and lane range
 * (plus one screen of margin), LOD-binned per pixel column (geom.ts), and
 * batched per color — rebuild cost is bounded by pixels, not transitions.
 *
 * Navigation: hierarchy tree from dotted names (tree.ts) with collapse and
 * search, drag-reorder, per-signal radix/color, selection, named markers with
 * a Δ table, and keyboard: ←/→ pan, +/- zoom, n/p transition jump on the
 * selected signal, m marker, f fit, h hide the selected signal.
 *
 * Touch: a tap reads the values there and selects the lane, the cursor drags,
 * one finger pans and two zoom; the buttons in #measure stand in for the keys.
 * setFocus() floats the signal names over the traces so these get the width.
 *
 * The component builds its own DOM inside the container; ids/classes are
 * styled by the app stylesheet.
 */
import * as THREE from 'three';
import {
  fmtDelta,
  fmtPs,
  fmtT,
  fmtVal,
  gridSpacing,
  hasWideUnknown,
  valueAt,
  wideValueAt,
  wideXmaskAt,
  xmaskAt,
  RADIXES,
  type Radix,
  type TimeAxis,
  type TraceChange,
  type WideTracePlane,
} from './format.js';
import { bitLaneGeom, busLaneGeom, nextChange, prevChange } from './geom.js';
import { rows as buildRows, visibleSignals, type Row, type SignalDef } from './tree.js';

export type WaveSignal = SignalDef;

export interface WaveData {
  /** per-signal change lists: ascending [time, value, xmask?, wideVal?, wideX?] entries */
  changes: Map<string, TraceChange[]>;
  /** total time span; the axis runs 0..steps-1 */
  steps: number;
  timeAxis?: TimeAxis;
}

export interface WaveSession {
  collapsed: string[];
  radix: Record<string, Radix>;
  colors: Record<string, number>;
  order: Record<string, number>;
  markers: { name: string; t: number }[];
  /** fit: the view shows the whole run, and keeps doing so when resized */
  view: { x0: number; pps: number; yOff: number; fit?: boolean };
  selected: string | null;
  /** signals hidden from the list, by full name (absent in older sessions) */
  hidden?: string[];
}

const COLORS = {
  bit: 0x4fe3a3,
  bus: 0xe6ae52,
  clk: 0x86aeff,
  grid: 0x1a2130,
  gridMajor: 0x27324a,
  cursor: 0x86aeff,
  marker: 0xff5d7e,
  sep: 0x161d29,
  x: 0xff4444, // unknown values, like every real tool
};
const X_CSS = '#ff6b6b';
/** per-signal color override palette (index stored per signal) */
export const PALETTE = [0x4fe3a3, 0x86aeff, 0xff5d7e, 0xc792ea, 0xffd166, 0x4dd0e1, 0xf78c6c];
const MARKER_NAMES = 'ABCDEFGH';
const LANE_PX = 28,
  LANE_MAX_PX = 60,
  AMP = 0.62;
/** header band above the lanes: matches #gutterHead height so gutter rows and
 * traces stay aligned; the time ruler renders in this strip */
const HEADER_PX = 33;

export class WaveView {
  private data: WaveData | null = null;
  private allSigs: SignalDef[] = [];
  private axis: TimeAxis = 'cycles';

  // display model
  private collapsed = new Set<string>();
  private filter = '';
  private hidden = new Set<string>();
  private showHidden = false;
  private orderMap = new Map<string, number>();
  private rows: Row[] = [];
  private radix: Record<string, Radix> = {};
  private colorIdx: Record<string, number> = {};
  private selected: string | null = null;
  private markers: { name: string; t: number }[] = [];

  private view: WaveSession['view'] = { x0: 0, pps: 24, yOff: 0, fit: true };
  private focused = false;
  private lanePx = LANE_PX;
  /** let a few signals grow to fill a tall screen (phones) */
  stretchLanes = false;
  private cursorStep: number | null = null;

  // DOM
  private wrap!: HTMLElement;
  private labelsEl!: HTMLElement;
  private gutterEl!: HTMLElement;
  private gutterScroll!: HTMLElement;
  private emptyMsg!: HTMLElement;
  private tCursorEl!: HTMLElement;
  private tMarkerEl!: HTMLElement;
  private tDeltaEl!: HTMLElement;
  private filterEl!: HTMLInputElement;
  private hiddenChip!: HTMLButtonElement;
  private markerPanel!: HTMLElement;
  private dragSel!: HTMLElement;
  private dragMode: 'pan' | 'zoom' = 'zoom';
  /** notified after any user change to session state (markers, radix, …) */
  onSessionChange: (() => void) | null = null;
  /** the focus button was pressed; the host hides its own chrome and calls setFocus */
  onFocusToggle: (() => void) | null = null;

  // GL
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(0, 1, 0, -1, -10, 10);
  private traceGroup: THREE.Group | null = null;
  private gridGroup: THREE.Group | null = null;
  private markerGroup: THREE.Group | null = null;
  private cursorLine: THREE.LineSegments | null = null;

  // built-window bookkeeping
  private built = { ppsBucket: NaN, tA: 0, tB: -1, laneA: 0, laneB: -1, rev: -1 };
  private rev = 0;
  private gridMinorSpacing = 0;
  private gridRange: [number, number] = [0, -1];
  private builtLabels: {
    lane: number;
    a: number;
    b: number;
    v: number;
    x: number;
    wv?: WideTracePlane;
    wx?: WideTracePlane;
    sig: SignalDef;
  }[] = [];
  private lblPool: HTMLElement[] = [];

  constructor(container: HTMLElement) {
    container.insertAdjacentHTML(
      'beforeend',
      `<div id="measure">
        <span id="dragMode" role="group" aria-label="Drag mode">
          <button type="button" data-mode="zoom" class="on" title="drag selects a range to zoom into (shift-drag: pan)">Zoom</button>
          <button type="button" data-mode="pan" title="drag moves the view (shift-drag: zoom)">Pan</button>
        </span>
        <span id="readout">
          <span><span class="lbl">Cursor </span><span id="tCursor">—</span></span>
          <span><span class="lbl">Marker </span><span id="tMarker">—</span></span>
          <span><span class="lbl">&Delta; </span><span id="tDelta">—</span></span>
        </span>
        <span id="touchBar">
          <button type="button" data-do="prev" aria-label="Previous edge of the selected signal">&#8249;</button>
          <button type="button" data-do="next" aria-label="Next edge of the selected signal">&#8250;</button>
          <button type="button" data-do="mark" aria-label="Set or remove a marker at the cursor">Mark</button>
          <button type="button" data-do="fit" aria-label="Fit the whole run">Fit</button>
          <button type="button" data-do="focus" aria-label="Only the waveform" aria-pressed="false"><span class="enter">Focus</span><span class="leave">&#10005;</span></button>
        </span>
        <span class="hint">Scroll to zoom &middot; drag to zoom in (Shift: pan) &middot; click sets the cursor &middot; <kbd>N</kbd>/<kbd>P</kbd> next/previous edge &middot; <kbd>M</kbd> mark &middot; <kbd>F</kbd> fit &middot; <kbd>H</kbd> hide</span>
      </div>
      <div id="waveBody">
        <div id="gutter">
          <div id="gutterHead"><input id="sigFilter" type="search" placeholder="filter signals" aria-label="Filter signals" /><button id="hiddenChip" type="button" aria-pressed="false" hidden></button></div>
          <div id="gutterScroll"></div>
        </div>
        <div id="canvasWrap" tabindex="0" role="application" aria-label="Waveform. Arrow keys pan, plus and minus zoom, n and p jump transitions.">
          <div id="labels"></div>
          <div id="dragSel" hidden></div>
          <div id="markerPanel" hidden></div>
          <div id="emptyMsg">RUN to simulate</div>
        </div>
      </div>`,
    );
    const q = (sel: string) => container.querySelector(sel) as HTMLElement;
    this.wrap = q('#canvasWrap');
    this.labelsEl = q('#labels');
    this.gutterEl = q('#gutter');
    this.gutterScroll = q('#gutterScroll');
    this.emptyMsg = q('#emptyMsg');
    this.tCursorEl = q('#tCursor');
    this.tMarkerEl = q('#tMarker');
    this.tDeltaEl = q('#tDelta');
    this.filterEl = q('#sigFilter') as HTMLInputElement;
    this.hiddenChip = q('#hiddenChip') as HTMLButtonElement;
    this.markerPanel = q('#markerPanel');
    this.dragSel = q('#dragSel');
    container.querySelectorAll('#dragMode button').forEach((btn) =>
      btn.addEventListener('click', () => {
        this.dragMode = (btn as HTMLElement).dataset.mode as 'pan' | 'zoom';
        container
          .querySelectorAll('#dragMode button')
          .forEach((b) => b.classList.toggle('on', b === btn));
      }),
    );

    const acts: Record<string, () => void> = {
      prev: () => this.jumpEdge(-1),
      next: () => this.jumpEdge(1),
      mark: () => {
        if (this.cursorStep != null) this.addMarkerAt(this.cursorStep);
      },
      fit: () => this.fit(),
      focus: () => this.onFocusToggle?.(),
    };
    container
      .querySelectorAll('#touchBar button')
      .forEach((b) => b.addEventListener('click', acts[(b as HTMLElement).dataset.do!]));

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setClearColor(0x0b0e13, 1);
    this.wrap.insertBefore(this.renderer.domElement, this.labelsEl);

    this.filterEl.addEventListener('input', () => {
      this.filter = this.filterEl.value;
      this.refreshRows();
    });
    this.hiddenChip.addEventListener('click', () => {
      this.showHidden = !this.showHidden;
      this.refreshRows();
    });
    this.bindMouse();
    this.bindKeys();
  }

  /** Load new data; per-signal settings persist across loads, markers do not. */
  setData(data: WaveData, sigs: WaveSignal[]): void {
    this.data = data;
    this.allSigs = sigs;
    this.axis = data.timeAxis ?? 'cycles';
    this.markers = [];
    this.cursorStep = null;
    if (this.selected && !sigs.some((s) => s.name === this.selected)) this.selected = null;
    this.refreshRows(false);
    this.fit();
    this.refreshMeasure();
    this.refreshMarkerPanel();
    this.emptyMsg.style.display = 'none';
  }

  fit(): void {
    if (!this.data) return;
    const { w } = this.canvasSize();
    const left = this.namesWidth();
    this.view.pps = Math.max(1e-6, (w - left - 10) / this.data.steps);
    this.view.x0 = -left / this.view.pps;
    this.view.yOff = 0;
    this.view.fit = true;
    this.applyView();
  }

  /** The container changed size. A fitted view is fitted again. */
  resize(): void {
    if (this.view.fit) {
      const y = this.view.yOff;
      this.fit();
      this.view.yOff = y;
    }
    this.clampX();
    this.view.yOff = this.clampY(this.view.yOff);
    this.applyView();
  }

  /** Let the names float over the traces instead of taking width from them.
   * Nothing on screen moves: the canvas grows to the left, under the names. */
  setFocus(on: boolean): void {
    if (on === this.focused) return;
    const before = this.wrap.getBoundingClientRect().left;
    this.focused = on;
    this.wrap.parentElement!.classList.toggle('overlay', on);
    const btn = this.wrap.closest('#waveBody')!.parentElement!.querySelector('[data-do=focus]')!;
    btn.setAttribute('aria-pressed', String(on));
    this.view.x0 += (this.wrap.getBoundingClientRect().left - before) / this.view.pps;
    this.resize();
  }

  private sizeLanes(h: number): void {
    const room = (h - HEADER_PX - this.stripHeight()) / Math.max(1, this.rows.length);
    const px = this.stretchLanes
      ? Math.max(LANE_PX, Math.min(LANE_MAX_PX, Math.floor(room)))
      : LANE_PX;
    if (px === this.lanePx) return;
    this.lanePx = px;
    this.gutterScroll.style.setProperty('--lane', px + 'px');
    this.view.yOff = this.clampY(this.view.yOff);
  }

  /** px at the bottom of the canvas that the floating controls cover */
  private stripHeight(): number {
    return this.focused ? 72 : 0;
  }

  /** px of the canvas that floating names cover */
  private namesWidth(): number {
    return this.focused ? this.gutterEl.offsetWidth : 0;
  }

  getSession(): WaveSession {
    return {
      collapsed: [...this.collapsed],
      radix: { ...this.radix },
      colors: { ...this.colorIdx },
      order: Object.fromEntries(this.orderMap),
      markers: this.markers.map((m) => ({ ...m })),
      view: { ...this.view },
      selected: this.selected,
      hidden: [...this.hidden],
    };
  }

  setSession(s: Partial<WaveSession>): void {
    if (s.collapsed) this.collapsed = new Set(s.collapsed);
    if (s.radix) this.radix = { ...s.radix };
    if (s.colors) this.colorIdx = { ...s.colors };
    if (s.order) this.orderMap = new Map(Object.entries(s.order));
    if (s.markers) this.markers = s.markers.map((m) => ({ ...m }));
    if (s.selected !== undefined) this.selected = s.selected;
    if (s.hidden) this.hidden = new Set(s.hidden);
    if (s.view) this.view = { ...s.view };
    this.refreshRows(false);
    this.applyView();
    this.refreshMarkerPanel();
    this.refreshMeasure();
  }

  // ---------- display model ----------

  private refreshRows(keepView = true): void {
    this.rows = buildRows(this.allSigs, {
      collapsed: this.collapsed,
      filter: this.filter,
      order: this.orderMap.size ? this.orderMap : undefined,
      hidden: this.hidden,
      showHidden: this.showHidden,
    });
    this.rev++;
    this.refreshHiddenChip();
    this.buildGutter();
    if (keepView) this.applyView();
  }

  /** How many of this design's signals are hidden, and the way back to them. */
  private refreshHiddenChip(): void {
    const n = this.allSigs.filter((sg) => this.hidden.has(sg.name)).length;
    if (n === 0) this.showHidden = false;
    this.hiddenChip.hidden = n === 0;
    this.hiddenChip.textContent = this.showHidden ? 'done' : `${n} hidden`;
    this.hiddenChip.setAttribute('aria-pressed', String(this.showHidden));
    this.hiddenChip.title = this.showHidden
      ? 'Stop listing hidden signals'
      : `List the ${n} hidden signal${n === 1 ? '' : 's'}, to show ${n === 1 ? 'it' : 'them'} again`;
  }

  /** Hide a signal from the list, or bring a hidden one back. */
  private setHidden(name: string, hide: boolean): void {
    if (hide) this.hidden.add(name);
    else this.hidden.delete(name);
    if (hide && this.selected === name) this.selected = null;
    this.refreshRows();
    this.notify();
  }

  private laneSignals(): (SignalDef | null)[] {
    return this.rows.map((r) => (r.kind === 'signal' ? r.sig : null));
  }

  private sigColor(sig: SignalDef): number {
    const idx = this.colorIdx[sig.name];
    if (idx != null) return PALETTE[idx % PALETTE.length];
    return sig.isClk ? COLORS.clk : sig.width > 1 ? COLORS.bus : COLORS.bit;
  }

  // ---------- geometry ----------

  private canvasSize() {
    return { w: this.wrap.clientWidth, h: this.wrap.clientHeight };
  }

  private disposeGroup(g: THREE.Object3D | null): void {
    if (!g) return;
    g.traverse((o: any) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) o.material.dispose();
    });
    this.scene.remove(g);
  }

  private lineSegs(pts: number[], color: number, opacity?: number): THREE.LineSegments {
    const geo = new THREE.BufferGeometry();
    const arr = new Float32Array((pts.length / 2) * 3);
    for (let i = 0, j = 0; i < pts.length; i += 2, j += 3) {
      arr[j] = pts[i];
      arr[j + 1] = pts[i + 1];
    }
    geo.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    const mat = new THREE.LineBasicMaterial({
      color,
      transparent: opacity !== undefined,
      opacity: opacity === undefined ? 1 : opacity,
    });
    return new THREE.LineSegments(geo, mat);
  }

  /** Rebuild trace geometry when the view escapes the built window. */
  private rebuildTraces(): void {
    const data = this.data;
    if (!data) return;
    const { w, h } = this.canvasSize();
    const viewW = w > 0 ? w / this.view.pps : data.steps;
    const ppsBucket = Math.round(Math.log2(this.view.pps) * 3);
    const laneFirst = Math.max(0, Math.floor(this.view.yOff / this.lanePx));
    const laneLast = Math.min(this.rows.length - 1, Math.ceil((this.view.yOff + h) / this.lanePx));
    const b = this.built;
    const inside =
      b.rev === this.rev &&
      b.ppsBucket === ppsBucket &&
      this.view.x0 - viewW / 2 >= b.tA &&
      this.view.x0 + viewW * 1.5 <= b.tB &&
      laneFirst >= b.laneA &&
      laneLast <= b.laneB;
    if (inside) return;

    const tA = Math.max(0, this.view.x0 - viewW);
    const tB = Math.min(data.steps, this.view.x0 + 2 * viewW);
    const laneA = Math.max(0, laneFirst - 10);
    const laneB = Math.min(this.rows.length - 1, laneLast + 10);
    this.built = { ppsBucket, tA, tB, laneA, laneB, rev: this.rev };

    this.disposeGroup(this.traceGroup);
    this.traceGroup = new THREE.Group();
    this.builtLabels = [];

    const colW = 1 / this.view.pps; // one pixel column in time units
    const labelMinW = 34 * colW;
    const linesByColor = new Map<number, number[]>();
    const bandsByColor = new Map<number, number[]>();
    const push = (map: Map<number, number[]>, color: number) => {
      let arr = map.get(color);
      if (!arr) {
        arr = [];
        map.set(color, arr);
      }
      return arr;
    };

    const lanes = this.laneSignals();
    const xPts: number[] = []; // one red batch for all unknown-value runs
    for (let lane = laneA; lane <= laneB; lane++) {
      const sig = lanes[lane];
      if (!sig) continue;
      const list = data.changes.get(sig.name) ?? [];
      const yc = -(lane + 0.5);
      const color = this.sigColor(sig);
      const linePts = push(linesByColor, color);
      const bandPts = push(bandsByColor, color);
      const emitLine = (pts: number[], into = linePts) => {
        for (let i = 0; i < pts.length; i += 4)
          into.push(pts[i], pts[i + 1] + yc, pts[i + 2], pts[i + 3] + yc);
      };
      const emitBand = (spans: number[]) => {
        const yHi = yc + AMP / 2,
          yLo = yc - AMP / 2;
        for (let i = 0; i < spans.length; i += 2) {
          for (let x = spans[i]; x <= spans[i + 1]; x += colW) bandPts.push(x, yLo, x, yHi);
          bandPts.push(spans[i], yHi, spans[i + 1], yHi, spans[i], yLo, spans[i + 1], yLo);
        }
      };
      if (sig.width === 1) {
        const g = bitLaneGeom(list, tA, tB, colW, AMP);
        emitLine(g.line);
        emitLine(g.xline, xPts);
        emitBand(g.band);
      } else {
        const g = busLaneGeom(list, tA, tB, colW, AMP, labelMinW);
        emitLine(g.line);
        emitLine(g.xline, xPts);
        emitBand(g.band);
        for (const [a, bb, v, x, wv, wx] of g.labels)
          this.builtLabels.push({ lane, a, b: bb, v, x, wv, wx, sig });
      }
    }
    for (const [color, pts] of linesByColor)
      if (pts.length) this.traceGroup.add(this.lineSegs(pts, color));
    for (const [color, pts] of bandsByColor)
      if (pts.length) this.traceGroup.add(this.lineSegs(pts, color, 0.8));
    if (xPts.length) this.traceGroup.add(this.lineSegs(xPts, COLORS.x));
    this.scene.add(this.traceGroup);
  }

  private gridSpacings(): { minor: number; major: number } {
    if (this.axis === 'cycles') {
      // legacy cycle grid, decimated when zoomed far out
      let minor = 2;
      while (minor * this.view.pps < 6) minor *= 8;
      return { minor, major: minor * 8 };
    }
    const minor = gridSpacing(this.view.pps, 10);
    return { minor, major: minor * 10 };
  }

  private rebuildGrid(force = false): void {
    const data = this.data;
    if (!data) return;
    const { w } = this.canvasSize();
    const { minor, major } = this.gridSpacings();
    const viewW = w > 0 ? w / this.view.pps : data.steps;
    const seen: [number, number] = [
      Math.max(0, this.view.x0 - viewW),
      Math.min(data.steps, this.view.x0 + 2 * viewW),
    ];
    if (
      !force &&
      minor === this.gridMinorSpacing &&
      seen[0] >= this.gridRange[0] &&
      seen[1] <= this.gridRange[1]
    )
      return;
    this.gridMinorSpacing = minor;
    this.gridRange = [Math.max(0, seen[0] - viewW), Math.min(data.steps, seen[1] + viewW)];
    this.disposeGroup(this.gridGroup);
    this.gridGroup = new THREE.Group();
    const steps = data.steps,
      N = this.rows.length;
    const minorPts: number[] = [],
      majorPts: number[] = [],
      seps: number[] = [];
    const first = Math.ceil(this.gridRange[0] / minor) * minor;
    for (let s = first; s <= this.gridRange[1]; s += minor) {
      const arr = s % major === 0 ? majorPts : minorPts;
      arr.push(s, 0, s, -N);
    }
    for (let i = 0; i <= N; i++) seps.push(0, -i, steps, -i);
    this.gridGroup.add(this.lineSegs(seps, COLORS.sep));
    this.gridGroup.add(this.lineSegs(minorPts, COLORS.grid));
    this.gridGroup.add(this.lineSegs(majorPts, COLORS.gridMajor));
    this.scene.add(this.gridGroup);
  }

  private rebuildMarkers(): void {
    this.disposeGroup(this.markerGroup);
    this.markerGroup = new THREE.Group();
    const N = this.rows.length;
    for (const m of this.markers) {
      const line = this.lineSegs([m.t, 0, m.t, -N], COLORS.marker, 0.9);
      this.markerGroup.add(line);
    }
    this.scene.add(this.markerGroup);
  }

  private applyView(): void {
    const { w, h } = this.canvasSize();
    this.sizeLanes(h);
    if (w === 0 || h === 0) {
      // headless / zero-size: keep model state consistent, skip GL work
      this.updateLabels();
      return;
    }
    this.renderer.setPixelRatio(window.devicePixelRatio || 1);
    // updateStyle must stay true (Retina fix — see git history)
    this.renderer.setSize(w, h);
    this.rebuildGrid();
    this.rebuildTraces();
    const v = this.view;
    this.camera.left = v.x0;
    this.camera.right = v.x0 + w / v.pps;
    this.camera.top = (HEADER_PX - v.yOff) / this.lanePx;
    this.camera.bottom = this.camera.top - h / this.lanePx;
    this.camera.updateProjectionMatrix();
    this.gutterScroll.style.transform = `translateY(${-v.yOff}px)`;
    this.renderer.render(this.scene, this.camera);
    this.updateLabels();
  }

  private stepToPx(s: number): number {
    return (s - this.view.x0) * this.view.pps;
  }
  private laneToPx(l: number): number {
    return l * this.lanePx - this.view.yOff + HEADER_PX;
  }

  private updateLabels(): void {
    const data = this.data;
    this.labelsEl.querySelectorAll('.ruleLbl').forEach((e) => e.remove());
    let used = 0;
    const { w, h } = this.canvasSize();
    if (data && w > 0) {
      const { major } = this.gridSpacings();
      const sFirst = Math.max(0, Math.ceil((this.view.x0 - 40 / this.view.pps) / major) * major);
      const sLast = Math.min(data.steps, this.view.x0 + (w + 40) / this.view.pps);
      for (let s = sFirst; s <= sLast; s += major) {
        const x = this.stepToPx(s);
        const d = document.createElement('div');
        d.className = 'ruleLbl';
        d.style.left = x + 3 + 'px';
        d.textContent =
          this.axis === 'cycles' ? String((s / 2) | 0) : this.axis === 'ps' ? fmtPs(s) : String(s);
        this.labelsEl.appendChild(d);
      }
      for (const m of this.markers) {
        const d = document.createElement('div');
        d.className = 'ruleLbl mkLbl';
        d.style.left = this.stepToPx(m.t) + 3 + 'px';
        d.textContent = m.name;
        this.labelsEl.appendChild(d);
      }
      for (const lbl of this.builtLabels) {
        const yPix = this.laneToPx(lbl.lane + 0.5);
        if (yPix < -this.lanePx || yPix > h + this.lanePx) continue;
        const x0 = Math.max(this.stepToPx(lbl.a), 0),
          x1 = Math.min(this.stepToPx(lbl.b), w);
        if (x1 - x0 > 34 && used < 400) {
          let d = this.lblPool[used];
          if (!d) {
            d = document.createElement('div');
            d.className = 'busLbl';
            this.lblPool.push(d);
            this.labelsEl.appendChild(d);
          }
          d.style.display = 'block';
          d.style.left = (x0 + x1) / 2 + 'px';
          d.style.top = yPix + 'px';
          d.textContent = fmtVal(
            lbl.v,
            lbl.sig.width,
            this.radix[lbl.sig.name] || 'hex',
            lbl.x,
            lbl.wv,
            lbl.wx,
          );
          d.style.color = lbl.x || hasWideUnknown(lbl.wx) ? X_CSS : '';
          used++;
        }
      }
    }
    for (let i = used; i < this.lblPool.length; i++) this.lblPool[i].style.display = 'none';
  }

  // ---------- gutter ----------

  private buildGutter(): void {
    this.gutterScroll.innerHTML = '';
    this.rows.forEach((row, lane) => {
      if (row.kind === 'scope') {
        const el = document.createElement('div');
        el.className = 'sigRow scopeRow';
        el.style.paddingLeft = 10 + row.depth * 14 + 'px';
        el.innerHTML = `<span class="tw">${row.collapsed ? '▸' : '▾'}</span><span class="nm"></span>`;
        el.querySelector('.nm')!.textContent = row.name;
        el.title = row.path;
        el.addEventListener('click', () => {
          if (this.collapsed.has(row.path)) this.collapsed.delete(row.path);
          else this.collapsed.add(row.path);
          this.refreshRows();
          this.notify();
        });
        this.gutterScroll.appendChild(el);
        return;
      }
      const sig = row.sig;
      const el = document.createElement('div');
      el.className =
        'sigRow ' +
        (sig.width === 1 ? 'bit' : 'bus') +
        (this.selected === sig.name ? ' sel' : '') +
        (row.hidden ? ' isHidden' : '');
      el.style.paddingLeft = 10 + row.depth * 14 + 'px';
      el.draggable = true;
      el.dataset.sig = sig.name;
      const leaf = sig.name.split('.').pop()!;
      el.innerHTML =
        `<span class="dot" title="click: color"></span><span class="nm"></span>` +
        `<span class="w">${sig.width > 1 ? `[${(sig.lsb ?? 0) + sig.width - 1}:${sig.lsb ?? 0}]` : ''}</span>` +
        `<span class="val" title="click: radix (hex/dec/bin/signed/ascii)">—</span>` +
        (row.hidden
          ? `<button type="button" class="hide" title="show this signal again" aria-label="Show signal">show</button>`
          : `<button type="button" class="hide" title="hide this signal (h)" aria-label="Hide signal">&times;</button>`);
      el.querySelector('.nm')!.textContent = leaf;
      el.title = sig.name;
      (el.querySelector('.dot') as HTMLElement).style.background =
        '#' + this.sigColor(sig).toString(16).padStart(6, '0');
      el.addEventListener('click', () => {
        this.select(sig.name);
        this.wrap.focus();
      });
      el.querySelector('.dot')!.addEventListener('click', (e) => {
        e.stopPropagation();
        this.colorIdx[sig.name] = ((this.colorIdx[sig.name] ?? -1) + 1) % PALETTE.length;
        this.rev++;
        (el.querySelector('.dot') as HTMLElement).style.background =
          '#' + this.sigColor(sig).toString(16).padStart(6, '0');
        this.applyView();
        this.notify();
      });
      el.querySelector('.hide')!.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setHidden(sig.name, !row.hidden);
      });
      el.querySelector('.val')!.addEventListener('click', (e) => {
        e.stopPropagation();
        const cur = this.radix[sig.name] || 'hex';
        this.radix[sig.name] = RADIXES[(RADIXES.indexOf(cur) + 1) % RADIXES.length];
        this.refreshGutterValues();
        this.updateLabels();
        this.notify();
      });
      // drag-reorder within the same scope
      el.addEventListener('dragstart', (e) => {
        e.dataTransfer?.setData('text/owaveform-sig', sig.name);
      });
      el.addEventListener('dragover', (e) => e.preventDefault());
      el.addEventListener('drop', (e) => {
        e.preventDefault();
        const from = e.dataTransfer?.getData('text/owaveform-sig');
        if (from && from !== sig.name) this.reorder(from, sig.name);
      });
      this.gutterScroll.appendChild(el);
    });
    this.refreshGutterValues();
  }

  private select(name: string): void {
    this.selected = name;
    this.gutterScroll
      .querySelectorAll('.sigRow')
      .forEach((e) => e.classList.toggle('sel', (e as HTMLElement).dataset.sig === name));
  }

  private reorder(from: string, before: string): void {
    const scopeOf = (n: string) => n.slice(0, n.lastIndexOf('.'));
    if (scopeOf(from) !== scopeOf(before)) return; // same-scope reorder only
    const sigs = visibleSignals(this.rows)
      .map((s) => s.name)
      .filter((n) => scopeOf(n) === scopeOf(from));
    const list = sigs.filter((n) => n !== from);
    list.splice(list.indexOf(before), 0, from);
    list.forEach((n, i) => this.orderMap.set(n, i));
    this.refreshRows();
    this.notify();
  }

  private refreshGutterValues(): void {
    const data = this.data;
    if (!data) return;
    const t = this.cursorStep != null ? this.cursorStep : data.steps - 1;
    const rowEls = this.gutterScroll.children;
    this.rows.forEach((row, i) => {
      if (row.kind !== 'signal') return;
      const list = data.changes.get(row.sig.name);
      const tc = Math.min(t, data.steps - 1);
      const v = valueAt(list, tc);
      const x = xmaskAt(list, tc);
      const wv = row.sig.width > 32 ? wideValueAt(list, tc) : undefined;
      const wx = row.sig.width > 32 ? wideXmaskAt(list, tc) : undefined;
      const el = rowEls[i]?.querySelector('.val') as HTMLElement | null;
      if (el) {
        el.textContent = fmtVal(v, row.sig.width, this.radix[row.sig.name] || 'hex', x, wv, wx);
        el.style.color = x || (wx !== undefined && wx !== 0n) ? X_CSS : '';
      }
    });
  }

  // ---------- markers / measure ----------

  private refreshMeasure(): void {
    const last = this.markers[this.markers.length - 1];
    const show = (el: HTMLElement, text: string | null) => {
      el.textContent = text ?? '—';
      el.classList.toggle('none', text === null);
    };
    const t = this.cursorStep;
    show(this.tCursorEl, t != null ? fmtT(t, this.axis) : null);
    show(this.tMarkerEl, last ? `${last.name}: ${fmtT(last.t, this.axis)}` : null);
    show(this.tDeltaEl, t != null && last ? fmtDelta(t - last.t, this.axis) : null);
  }

  private refreshMarkerPanel(): void {
    if (this.markers.length === 0) {
      this.markerPanel.hidden = true;
      this.markerPanel.innerHTML = '';
      return;
    }
    this.markerPanel.hidden = false;
    const rows = this.markers
      .map((m, i) => {
        const dPrev = i > 0 ? fmtDelta(m.t - this.markers[i - 1].t, this.axis) : '—';
        const dCur = this.cursorStep != null ? fmtDelta(this.cursorStep - m.t, this.axis) : '—';
        return `<tr data-m="${m.name}"><td>${m.name}</td><td>${fmtT(m.t, this.axis)}</td><td>${dPrev}</td><td>${dCur}</td></tr>`;
      })
      .join('');
    this.markerPanel.innerHTML =
      `<table><thead><tr><th></th><th>t</th><th>Δprev</th><th>Δcursor</th></tr></thead>` +
      `<tbody>${rows}</tbody></table><button type="button" class="mkClear">clear</button>`;
    this.markerPanel.querySelector('.mkClear')!.addEventListener('click', () => {
      this.markers = [];
      this.rebuildMarkers();
      this.refreshMarkerPanel();
      this.refreshMeasure();
      this.applyView();
    });
    this.markerPanel.querySelectorAll('tr[data-m]').forEach((tr) =>
      tr.addEventListener('click', () => {
        this.markers = this.markers.filter((m) => m.name !== (tr as HTMLElement).dataset.m);
        this.rebuildMarkers();
        this.refreshMarkerPanel();
        this.refreshMeasure();
        this.applyView();
      }),
    );
  }

  private addMarkerAt(t: number): void {
    // clicking near an existing marker removes it
    const near = this.markers.find((m) => Math.abs(m.t - t) * this.view.pps < 4);
    if (near) {
      this.markers = this.markers.filter((m) => m !== near);
    } else if (this.markers.length < MARKER_NAMES.length) {
      const used = new Set(this.markers.map((m) => m.name));
      const name = [...MARKER_NAMES].find((n) => !used.has(n))!;
      this.markers.push({ name, t });
      this.markers.sort((a, b) => a.t - b.t);
    }
    this.rebuildMarkers();
    this.refreshMarkerPanel();
    this.refreshMeasure();
    this.applyView();
    this.notify();
  }

  // ---------- input ----------

  private snapStep(clientX: number): number {
    const r = this.wrap.getBoundingClientRect();
    const step = Math.round(this.view.x0 + (clientX - r.left) / this.view.pps);
    return Math.max(0, Math.min((this.data?.steps ?? 1) - 1, step));
  }

  private bindMouse(): void {
    let dragging = false,
      dragX = 0,
      dragY = 0,
      startX = 0,
      moved = false,
      zoomDrag = false;
    // pointer events so phones work too: one finger drags (pan or zoom
    // select, same as the mouse), two fingers pinch-zoom about their
    // midpoint; touch-action: none on the wrap keeps the browser from
    // claiming the gesture
    this.wrap.style.touchAction = 'none';
    const pointers = new Map<number, { x: number; y: number }>();
    let pinchDist = 0,
      pinchX = 0,
      scrub = false; // a finger that came down on the cursor moves it
    const GRAB = 22, // px either side of the cursor a finger can take hold of
      SLOP = 8; // px a tapping finger may wander
    const moving = (on: boolean) => this.wrap.parentElement!.classList.toggle('moving', on);
    this.wrap.addEventListener('pointerdown', (e) => {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) {
        // the second finger ends the drag and starts the pinch
        dragging = scrub = false;
        this.dragSel.hidden = true;
        const [a, b] = [...pointers.values()];
        pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
        pinchX = (a.x + b.x) / 2;
        return;
      }
      dragging = true;
      moved = false;
      dragX = startX = e.clientX;
      dragY = e.clientY;
      // shift-drag temporarily uses the other mode
      zoomDrag = (this.dragMode === 'zoom') !== e.shiftKey;
      const r = this.wrap.getBoundingClientRect();
      scrub =
        e.pointerType === 'touch' &&
        this.cursorStep != null &&
        Math.abs(this.stepToPx(this.cursorStep) - (e.clientX - r.left)) < GRAB;
      this.wrap.focus();
    });
    const release = (e: PointerEvent) => {
      pointers.delete(e.pointerId);
      if (pointers.size > 0) return; // a pinch finger lifted
      moving(false);
      if (dragging && this.data && e.type !== 'pointercancel') {
        if (!moved) {
          if (e.pointerType === 'touch') this.tapAt(e.clientX, e.clientY);
          else this.addMarkerAt(this.snapStep(e.clientX));
        } else if (zoomDrag && !scrub) {
          this.dragSel.hidden = true;
          const a = this.snapStep(Math.min(startX, e.clientX));
          const b = this.snapStep(Math.max(startX, e.clientX));
          if (b - a >= 1 && Math.abs(e.clientX - startX) > 5) {
            const { w } = this.canvasSize();
            this.view.pps = Math.min(400, (w - this.namesWidth() - 10) / (b - a));
            this.view.x0 = a - this.namesWidth() / this.view.pps;
            this.view.fit = false;
            this.applyView();
          }
        }
      }
      this.dragSel.hidden = true;
      dragging = scrub = false;
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('pointermove', (e) => {
      const pt = pointers.get(e.pointerId);
      if (pt) {
        pt.x = e.clientX;
        pt.y = e.clientY;
      }
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (this.data && pinchDist > 0 && d > 0) {
          const r = this.wrap.getBoundingClientRect();
          const mid = (a.x + b.x) / 2;
          // what was under the fingers stays under them, so a pinch pans too
          this.zoomAt(
            this.view.x0 + (pinchX - r.left) / this.view.pps,
            d / pinchDist,
            mid - r.left,
          );
          pinchX = mid;
          moving(true);
        }
        pinchDist = d;
        return;
      }
      if (dragging) {
        const dx = e.clientX - dragX,
          dy = e.clientY - dragY;
        if (!moved && Math.abs(dx) + Math.abs(dy) <= (e.pointerType === 'touch' ? SLOP : 3)) return;
        moved = true;
        if (scrub) {
          this.setCursor(this.snapStep(e.clientX));
        } else if (zoomDrag) {
          if (moved) {
            const r = this.wrap.getBoundingClientRect();
            const left = Math.min(startX, e.clientX) - r.left;
            const width = Math.abs(e.clientX - startX);
            this.dragSel.hidden = false;
            this.dragSel.style.left = left + 'px';
            this.dragSel.style.width = width + 'px';
          }
        } else {
          this.panX(-dx / this.view.pps);
          this.view.yOff = this.clampY(this.view.yOff - dy);
          this.applyView();
          if (e.pointerType === 'touch') moving(true);
        }
        dragX = e.clientX;
        dragY = e.clientY;
      }
    });
    this.wrap.addEventListener('pointermove', (e) => {
      // a mouse carries the cursor with it; a finger puts it somewhere
      if (!this.data || e.pointerType === 'touch') return;
      this.setCursor(this.snapStep(e.clientX));
    });
    this.wrap.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'touch') return; // a lifted finger leaves the values up
      if (this.cursorLine) this.cursorLine.visible = false;
      this.cursorStep = null;
      this.refreshMeasure();
      this.refreshGutterValues();
      this.renderer.render(this.scene, this.camera);
    });
    this.wrap.addEventListener(
      'wheel',
      (e) => {
        if (!this.data) return;
        e.preventDefault();
        const r = this.wrap.getBoundingClientRect();
        const mx = e.clientX - r.left;
        this.zoomAt(this.view.x0 + mx / this.view.pps, Math.exp(-e.deltaY * 0.0016), mx);
      },
      { passive: false },
    );
    this.gutterEl.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.view.yOff = this.clampY(this.view.yOff + e.deltaY);
        this.applyView();
      },
      { passive: false },
    );
    // a finger drag scrolls the signal list (mouse keeps click/drag-reorder)
    this.gutterEl.style.touchAction = 'none';
    let gutterY: number | null = null;
    this.gutterEl.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse') gutterY = e.clientY;
    });
    this.gutterEl.addEventListener('pointermove', (e) => {
      if (gutterY === null || e.pointerType === 'mouse') return;
      this.view.yOff = this.clampY(this.view.yOff + (gutterY - e.clientY));
      gutterY = e.clientY;
      this.applyView();
    });
    const gutterEnd = () => {
      gutterY = null;
    };
    this.gutterEl.addEventListener('pointerup', gutterEnd);
    this.gutterEl.addEventListener('pointercancel', gutterEnd);
  }

  private setCursor(t: number): void {
    this.cursorStep = t;
    this.positionCursor();
    this.refreshMeasure();
    this.refreshGutterValues();
    this.refreshMarkerPanel();
    this.renderer.render(this.scene, this.camera);
  }

  /** A finger tap: read every value there, and select the lane under it. */
  private tapAt(clientX: number, clientY: number): void {
    const r = this.wrap.getBoundingClientRect();
    const px = clientX - r.left;
    const mark = this.markers.find((m) => Math.abs(this.stepToPx(m.t) - px) < 12);
    const row = this.rows[Math.floor((clientY - r.top - HEADER_PX + this.view.yOff) / this.lanePx)];
    if (row?.kind === 'signal') this.select(row.sig.name);
    this.setCursor(mark ? mark.t : this.snapStep(clientX));
  }

  /** Put the cursor on the selected signal's next (1) or previous (-1) change. */
  private jumpEdge(dir: 1 | -1): void {
    if (!this.data) return;
    const viewW = this.canvasSize().w / this.view.pps;
    const left = this.view.x0 + this.namesWidth() / this.view.pps;
    const sel = this.selected ?? visibleSignals(this.rows)[0]?.name;
    if (!sel) return;
    const list = this.data.changes.get(sel) ?? [];
    const from = this.cursorStep ?? this.view.x0 + viewW / 2;
    const t = dir > 0 ? nextChange(list, from) : prevChange(list, from);
    if (t == null) return;
    // keep the cursor on screen, and out from under the names
    if (t < left || t > this.view.x0 + viewW) {
      this.panX(t - viewW / 2 - this.view.x0);
    }
    this.applyView();
    this.setCursor(t);
  }

  private panX(by: number): void {
    this.view.x0 += by;
    this.view.fit = false;
    this.clampX();
  }

  /** Keep the run on screen: no panning, or rotating a phone, into nothing. */
  private clampX(): void {
    const { w } = this.canvasSize();
    if (!this.data || w === 0) return;
    const lo = -this.namesWidth() / this.view.pps;
    const hi = this.data.steps - (w - 10) / this.view.pps;
    this.view.x0 = Math.max(lo, Math.min(Math.max(lo, hi), this.view.x0));
  }

  private zoomAt(worldX: number, f: number, anchorPx?: number): void {
    if (!this.data) return;
    const { w } = this.canvasSize();
    const mx = anchorPx ?? w / 2;
    const minPps = Math.min(0.4, (w / this.data.steps) * 0.9);
    this.view.pps = Math.max(minPps, Math.min(400, this.view.pps * f));
    this.view.x0 = worldX - mx / this.view.pps;
    this.view.fit = false;
    this.panX(0);
    this.applyView();
  }

  private bindKeys(): void {
    this.wrap.addEventListener('keydown', (e) => {
      if (!this.data) return;
      const { w } = this.canvasSize();
      const viewW = w / this.view.pps;
      const pan = viewW * (e.shiftKey ? 0.5 : 0.1);
      switch (e.key) {
        case 'ArrowLeft':
          this.panX(-pan);
          this.applyView();
          break;
        case 'ArrowRight':
          this.panX(pan);
          this.applyView();
          break;
        case 'ArrowUp':
          this.view.yOff = this.clampY(this.view.yOff - this.lanePx);
          this.applyView();
          break;
        case 'ArrowDown':
          this.view.yOff = this.clampY(this.view.yOff + this.lanePx);
          this.applyView();
          break;
        case '+':
        case '=':
          this.zoomAt(this.view.x0 + viewW / 2, 1.4);
          break;
        case '-':
        case '_':
          this.zoomAt(this.view.x0 + viewW / 2, 1 / 1.4);
          break;
        case 'f':
          this.fit();
          break;
        case 'm':
          if (this.cursorStep != null) this.addMarkerAt(this.cursorStep);
          break;
        case 'h':
          if (this.selected) this.setHidden(this.selected, true);
          break;
        case 'n':
        case 'p':
          this.jumpEdge(e.key === 'n' ? 1 : -1);
          break;
        case 'Escape':
          this.selected = null;
          this.gutterScroll
            .querySelectorAll('.sigRow.sel')
            .forEach((el) => el.classList.remove('sel'));
          break;
        default:
          return;
      }
      e.preventDefault();
    });
  }

  private positionCursor(): void {
    if (!this.cursorLine) {
      this.cursorLine = this.lineSegs([0, 0, 0, -1], COLORS.cursor, 0.9);
      this.scene.add(this.cursorLine);
    }
    const N = this.rows.length;
    this.cursorLine.visible = this.cursorStep != null;
    if (this.cursorStep != null) {
      this.cursorLine.position.x = this.cursorStep;
      this.cursorLine.scale.y = N;
    }
  }

  private notify(): void {
    this.onSessionChange?.();
  }

  private clampY(y: number): number {
    const { h } = this.canvasSize();
    return Math.max(
      0,
      Math.min(Math.max(0, this.rows.length * this.lanePx + HEADER_PX + this.stripHeight() - h), y),
    );
  }
}
