/*
 * Waveform viewer: batched three.js line geometry + HTML overlay labels,
 * logic-analyzer ergonomics (wheel zoom, drag pan, hover cursor, click
 * marker, radix cycle).
 *
 * Data model is per-signal change lists (D4): [time, value][] — geometry is
 * one segment per stable run. Two time axes: 'cycles' (simulator output, one
 * time unit per half-cycle, legacy cycle grid) and 'time' (VCD imports, raw
 * ticks, dynamic 1-2-5 grid rebuilt as zoom crosses spacing buckets).
 *
 * The component builds its own DOM inside the container. Element ids match
 * the prototype so its stylesheet applies unchanged; they become classes when
 * the viewer is productionized in Phase 3.
 */
import * as THREE from 'three';
import {
  fmtDelta,
  fmtT,
  fmtVal,
  gridSpacing,
  valueAt,
  type Radix,
  type TimeAxis,
} from './format.js';

export interface WaveSignal {
  name: string;
  width: number;
  isClk: boolean;
}

export interface WaveData {
  /** per-signal change lists: ascending [time, value] pairs */
  changes: Map<string, [number, number][]>;
  /** total time span; the axis runs 0..steps-1 */
  steps: number;
  timeAxis?: TimeAxis;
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
};
const LANE_PX = 28,
  AMP = 0.62;

export class WaveView {
  private data: WaveData | null = null;
  private sigs: WaveSignal[] = [];
  private view = { x0: 0, pps: 24, yOff: 0 }; // pps = px per time unit
  private cursorStep: number | null = null;
  private markerStep: number | null = null;
  private radix: Record<string, Radix> = {};
  private axis: TimeAxis = 'cycles';

  private wrap: HTMLElement;
  private labelsEl: HTMLElement;
  private gutterEl: HTMLElement;
  private gutterScroll: HTMLElement;
  private emptyMsg: HTMLElement;
  private tCursorEl: HTMLElement;
  private tMarkerEl: HTMLElement;
  private tDeltaEl: HTMLElement;

  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.OrthographicCamera(0, 1, 0, -1, -10, 10);
  private traceGroup: THREE.Group | null = null;
  private gridGroup: THREE.Group | null = null;
  private cursorLine: THREE.LineSegments | null = null;
  private markerLine: THREE.LineSegments | null = null;
  private gridMinorSpacing = 0;

  private lblPool: HTMLElement[] = [];

  constructor(container: HTMLElement) {
    container.insertAdjacentHTML(
      'beforeend',
      `<div id="measure">
        <span><span class="lbl">CURSOR </span><span id="tCursor">—</span></span>
        <span><span class="lbl">MARKER </span><span id="tMarker">—</span></span>
        <span><span class="lbl">&Delta; </span><span id="tDelta">—</span></span>
        <span class="hint">wheel: zoom &middot; drag: pan &middot; click: drop marker &middot; click value: radix</span>
      </div>
      <div id="waveBody">
        <div id="gutter"><div id="gutterScroll"></div></div>
        <div id="canvasWrap">
          <div id="labels"></div>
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

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setClearColor(0x0b0e13, 1);
    this.wrap.insertBefore(this.renderer.domElement, this.labelsEl);

    this.bindEvents();
  }

  /** Load new data and rebuild the scene, fitted to width. */
  setData(data: WaveData, sigs: WaveSignal[]): void {
    this.data = data;
    this.sigs = sigs;
    this.axis = data.timeAxis ?? 'cycles';
    this.markerStep = null;
    this.cursorStep = null;
    this.buildGutter();
    this.buildScene();
    this.fit();
    this.refreshGutterValues();
    this.refreshMeasure();
    this.emptyMsg.style.display = 'none';
  }

  fit(): void {
    if (!this.data) return;
    const { w } = this.canvasSize();
    this.view.x0 = 0;
    this.view.pps = Math.max(1e-6, (w - 10) / this.data.steps);
    this.view.yOff = 0;
    this.applyView();
  }

  /** Re-apply the view after external layout changes (window resize etc.). */
  resize(): void {
    this.applyView();
  }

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
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const mat = new THREE.LineBasicMaterial({
      color,
      transparent: opacity !== undefined,
      opacity: opacity === undefined ? 1 : opacity,
    });
    return new THREE.LineSegments(geo, mat);
  }

  /** Runs of stable value: [start, end, value] covering 0..steps. */
  private runs(list: [number, number][] | undefined, steps: number): [number, number, number][] {
    const out: [number, number, number][] = [];
    let start = 0,
      v = 0;
    if (list)
      for (const [t, cv] of list) {
        if (t >= steps) break;
        if (t <= 0) {
          v = cv; // baseline at (or before) t=0
          continue;
        }
        if (cv === v) continue;
        out.push([start, t, v]);
        start = t;
        v = cv;
      }
    out.push([start, steps, v]);
    return out;
  }

  private buildScene(): void {
    this.disposeGroup(this.traceGroup);
    this.traceGroup = new THREE.Group();
    const data = this.data;
    if (!data) return;
    const steps = data.steps;

    this.rebuildGrid(true);

    // traces
    this.sigs.forEach((sig, lane) => {
      const runs = this.runs(data.changes.get(sig.name), steps);
      const yc = -(lane + 0.5),
        yLo = yc - AMP / 2,
        yHi = yc + AMP / 2;
      const pts: number[] = [];
      if (sig.width === 1) {
        const y = (v: number) => (v ? yHi : yLo);
        for (let i = 0; i < runs.length; i++) {
          const [a, b, v] = runs[i];
          pts.push(a, y(v), 0, b, y(v), 0);
          if (i + 1 < runs.length) pts.push(b, yLo, 0, b, yHi, 0);
        }
        this.traceGroup!.add(this.lineSegs(pts, sig.isClk ? COLORS.clk : COLORS.bit));
      } else {
        // bus: rails with X crossings at value changes
        const XW = Math.min(0.22, steps / 500);
        for (let i = 0; i < runs.length; i++) {
          const [ra, rb] = [runs[i][0], runs[i][1]];
          const a = ra === 0 ? 0 : ra + XW / 2;
          const b = rb === steps ? steps : rb - XW / 2;
          if (b > a) pts.push(a, yHi, 0, b, yHi, 0, a, yLo, 0, b, yLo, 0);
          if (rb < steps)
            pts.push(
              rb - XW / 2,
              yHi,
              0,
              rb + XW / 2,
              yLo,
              0,
              rb - XW / 2,
              yLo,
              0,
              rb + XW / 2,
              yHi,
              0,
            );
        }
        this.traceGroup!.add(this.lineSegs(pts, COLORS.bus));
      }
    });
    this.scene.add(this.traceGroup);

    // cursor + marker
    this.disposeGroup(this.cursorLine);
    this.disposeGroup(this.markerLine);
    const N = this.sigs.length;
    this.cursorLine = this.lineSegs([0, 0, 1, 0, -N, 1], COLORS.cursor, 0.9);
    this.cursorLine.visible = false;
    this.scene.add(this.cursorLine);
    this.markerLine = this.lineSegs([0, 0, 1, 0, -N, 1], COLORS.marker, 0.9);
    this.markerLine.visible = false;
    this.scene.add(this.markerLine);
  }

  /** Minor/major grid spacing in time units for the current axis and zoom. */
  private gridSpacings(): { minor: number; major: number } {
    if (this.axis === 'cycles') return { minor: 2, major: 16 };
    const minor = gridSpacing(this.view.pps, 10);
    return { minor, major: minor * 10 };
  }

  private gridRange: [number, number] = [0, -1];

  /**
   * (Re)build vertical grid lines covering the visible range plus one screen
   * of margin each side; skipped when the current build still covers the view
   * at the same spacing. Bounds geometry size independent of trace length.
   */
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
      N = this.sigs.length;
    const minorPts: number[] = [],
      majorPts: number[] = [],
      seps: number[] = [];
    const first = Math.ceil(this.gridRange[0] / minor) * minor;
    for (let s = first; s <= this.gridRange[1]; s += minor) {
      const arr = s % major === 0 ? majorPts : minorPts;
      arr.push(s, 0, 0, s, -N, 0);
    }
    for (let i = 0; i <= N; i++) seps.push(0, -i, 0, steps, -i, 0);
    this.gridGroup.add(this.lineSegs(seps, COLORS.sep));
    this.gridGroup.add(this.lineSegs(minorPts, COLORS.grid));
    this.gridGroup.add(this.lineSegs(majorPts, COLORS.gridMajor));
    this.scene.add(this.gridGroup);
  }

  private applyView(): void {
    const { w, h } = this.canvasSize();
    if (w === 0 || h === 0) return;
    this.renderer.setPixelRatio(window.devicePixelRatio || 1);
    // updateStyle must stay true: the canvas is an absolutely-positioned
    // replaced element, so `inset: 0` does NOT stretch it — without an
    // explicit CSS size it displays at its intrinsic (dpr-scaled) size and
    // everything renders dpr× too large on Retina.
    this.renderer.setSize(w, h);
    this.rebuildGrid();
    const v = this.view;
    this.camera.left = v.x0;
    this.camera.right = v.x0 + w / v.pps;
    this.camera.top = -(v.yOff / LANE_PX);
    this.camera.bottom = this.camera.top - h / LANE_PX;
    this.camera.updateProjectionMatrix();
    this.gutterScroll.style.transform = `translateY(${-v.yOff}px)`;
    this.renderer.render(this.scene, this.camera);
    this.updateLabels();
  }

  private stepToPx(s: number): number {
    return (s - this.view.x0) * this.view.pps;
  }
  private laneToPx(l: number): number {
    return l * LANE_PX - this.view.yOff;
  }

  private updateLabels(): void {
    const data = this.data;
    this.labelsEl.querySelectorAll('.ruleLbl').forEach((e) => e.remove());
    let used = 0;
    const { w, h } = this.canvasSize();
    if (data) {
      // ruler numbers on major grid (visible range only)
      const { major } = this.gridSpacings();
      const sFirst = Math.max(0, Math.ceil((this.view.x0 - 40 / this.view.pps) / major) * major);
      const sLast = Math.min(data.steps, this.view.x0 + (w + 40) / this.view.pps);
      for (let s = sFirst; s <= sLast; s += major) {
        const x = this.stepToPx(s);
        if (x < -40 || x > w + 40) continue;
        const d = document.createElement('div');
        d.className = 'ruleLbl';
        d.style.left = x + 3 + 'px';
        d.textContent = this.axis === 'cycles' ? String((s / 2) | 0) : String(s);
        this.labelsEl.appendChild(d);
      }
      // bus value labels
      this.sigs.forEach((sig, lane) => {
        if (sig.width === 1) return;
        const yPix = this.laneToPx(lane + 0.5);
        if (yPix < -LANE_PX || yPix > h + LANE_PX) return;
        for (const [a, b, v] of this.runs(data.changes.get(sig.name), data.steps)) {
          const x0 = Math.max(this.stepToPx(a), 0),
            x1 = Math.min(this.stepToPx(b), w);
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
            d.textContent = fmtVal(v, sig.width, this.radix[sig.name] || 'hex');
            used++;
          }
        }
      });
    }
    for (let i = used; i < this.lblPool.length; i++) this.lblPool[i].style.display = 'none';
  }

  private buildGutter(): void {
    this.gutterScroll.innerHTML = '';
    this.sigs.forEach((sig) => {
      const row = document.createElement('div');
      row.className = 'sigRow ' + (sig.width === 1 ? 'bit' : 'bus');
      row.innerHTML = `<span class="nm"></span><span class="w">${
        sig.width > 1 ? `[${sig.width - 1}:0]` : ''
      }</span><span class="val" title="click: hex/dec/bin">—</span>`;
      row.querySelector('.nm')!.textContent = sig.name;
      row.querySelector('.val')!.addEventListener('click', () => {
        const order: Radix[] = ['hex', 'dec', 'bin'];
        const cur = this.radix[sig.name] || 'hex';
        this.radix[sig.name] = order[(order.indexOf(cur) + 1) % order.length];
        this.refreshGutterValues();
        this.updateLabels();
      });
      this.gutterScroll.appendChild(row);
    });
  }

  private refreshGutterValues(): void {
    const data = this.data;
    if (!data) return;
    const t = this.cursorStep != null ? this.cursorStep : data.steps - 1;
    const rows = this.gutterScroll.children;
    this.sigs.forEach((sig, i) => {
      const v = valueAt(data.changes.get(sig.name), Math.min(t, data.steps - 1));
      rows[i].querySelector('.val')!.textContent = fmtVal(
        v,
        sig.width,
        this.radix[sig.name] || 'hex',
      );
    });
  }

  private refreshMeasure(): void {
    this.tCursorEl.textContent = this.cursorStep != null ? fmtT(this.cursorStep, this.axis) : '—';
    this.tMarkerEl.textContent = this.markerStep != null ? fmtT(this.markerStep, this.axis) : '—';
    this.tDeltaEl.textContent =
      this.cursorStep != null && this.markerStep != null
        ? fmtDelta(this.cursorStep - this.markerStep, this.axis)
        : '—';
  }

  private positionRule(line: THREE.LineSegments | null, step: number): void {
    if (!line) return;
    line.visible = true;
    line.position.x = step;
  }

  private clampY(y: number): number {
    const { h } = this.canvasSize();
    return Math.max(0, Math.min(Math.max(0, this.sigs.length * LANE_PX - h), y));
  }

  private bindEvents(): void {
    let dragging = false,
      dragX = 0,
      dragY = 0,
      moved = false;
    this.wrap.addEventListener('mousedown', (e) => {
      dragging = true;
      moved = false;
      dragX = e.clientX;
      dragY = e.clientY;
    });
    window.addEventListener('mouseup', (e) => {
      if (dragging && !moved && this.data) {
        const r = this.wrap.getBoundingClientRect();
        const step = Math.round(this.view.x0 + (e.clientX - r.left) / this.view.pps);
        this.markerStep = Math.max(0, Math.min(this.data.steps - 1, step));
        this.positionRule(this.markerLine, this.markerStep);
        this.refreshMeasure();
        this.applyView();
      }
      dragging = false;
    });
    window.addEventListener('mousemove', (e) => {
      if (dragging) {
        const dx = e.clientX - dragX,
          dy = e.clientY - dragY;
        if (Math.abs(dx) + Math.abs(dy) > 3) moved = true;
        this.view.x0 -= dx / this.view.pps;
        this.view.yOff = this.clampY(this.view.yOff - dy);
        dragX = e.clientX;
        dragY = e.clientY;
        this.applyView();
      }
    });
    this.wrap.addEventListener('mousemove', (e) => {
      if (!this.data) return;
      const r = this.wrap.getBoundingClientRect();
      const step = Math.round(this.view.x0 + (e.clientX - r.left) / this.view.pps);
      this.cursorStep = Math.max(0, Math.min(this.data.steps - 1, step));
      this.positionRule(this.cursorLine, this.cursorStep);
      this.refreshMeasure();
      this.refreshGutterValues();
      this.renderer.render(this.scene, this.camera);
    });
    this.wrap.addEventListener('mouseleave', () => {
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
        const worldX = this.view.x0 + mx / this.view.pps;
        const f = Math.exp(-e.deltaY * 0.0016);
        const minPps = Math.min(0.4, (this.canvasSize().w / this.data.steps) * 0.9);
        this.view.pps = Math.max(minPps, Math.min(400, this.view.pps * f));
        this.view.x0 = worldX - mx / this.view.pps;
        this.applyView();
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
  }
}
