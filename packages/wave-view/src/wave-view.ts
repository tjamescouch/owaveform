/*
 * Waveform viewer — faithful port of the prototype renderer (Phase 0).
 * Batched three.js line geometry + HTML overlay labels, logic-analyzer
 * ergonomics: wheel zoom, drag pan, hover cursor, click marker, radix cycle.
 *
 * The component builds its own DOM inside the container. Element ids match
 * the prototype so its stylesheet applies unchanged; they become classes when
 * the viewer is productionized in Phase 3.
 */
import * as THREE from 'three';
import { fmtT, fmtVal, type Radix } from './format.js';

export interface WaveSignal {
  name: string;
  width: number;
  isClk: boolean;
}

export interface WaveData {
  /** Per-signal dense sample arrays, one value per half-cycle step. */
  trace: Map<string, number[]>;
  steps: number;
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
  private sim: WaveData | null = null;
  private sigs: WaveSignal[] = [];
  private view = { x0: 0, pps: 24, yOff: 0 }; // pps = px per half-cycle step
  private cursorStep: number | null = null;
  private markerStep: number | null = null;
  private radix: Record<string, Radix> = {};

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

  /** Load a new simulation result and rebuild the scene, fitted to width. */
  setData(sim: WaveData, sigs: WaveSignal[]): void {
    this.sim = sim;
    this.sigs = sigs;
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
    if (!this.sim) return;
    const { w } = this.canvasSize();
    this.view.x0 = 0;
    this.view.pps = Math.max(0.4, (w - 10) / this.sim.steps);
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

  private buildScene(): void {
    this.disposeGroup(this.traceGroup);
    this.disposeGroup(this.gridGroup);
    this.traceGroup = new THREE.Group();
    this.gridGroup = new THREE.Group();
    const sim = this.sim;
    if (!sim) return;
    const steps = sim.steps,
      N = this.sigs.length;

    // grid: vertical line each cycle (2 steps), brighter each 8 cycles; lane separators
    const minor: number[] = [],
      major: number[] = [],
      seps: number[] = [];
    for (let s = 0; s <= steps; s += 2) {
      const arr = s % 16 === 0 ? major : minor;
      arr.push(s, 0, 0, s, -N, 0);
    }
    for (let i = 0; i <= N; i++) seps.push(0, -i, 0, steps, -i, 0);
    this.gridGroup.add(this.lineSegs(seps, COLORS.sep));
    this.gridGroup.add(this.lineSegs(minor, COLORS.grid));
    this.gridGroup.add(this.lineSegs(major, COLORS.gridMajor));
    this.scene.add(this.gridGroup);

    // traces
    this.sigs.forEach((sig, lane) => {
      const tr = sim.trace.get(sig.name)!;
      const yc = -(lane + 0.5),
        yLo = yc - AMP / 2,
        yHi = yc + AMP / 2;
      const pts: number[] = [];
      if (sig.width === 1) {
        const y = (v: number) => (v ? yHi : yLo);
        for (let t = 0; t < steps; t++) {
          const v = tr[t];
          pts.push(t, y(v), 0, t + 1, y(v), 0);
          if (t + 1 < steps && tr[t + 1] !== v) pts.push(t + 1, yLo, 0, t + 1, yHi, 0);
        }
        this.traceGroup!.add(this.lineSegs(pts, sig.isClk ? COLORS.clk : COLORS.bit));
      } else {
        // bus: rails with X crossings at value changes
        const XW = 0.22;
        let segStart = 0;
        for (let t = 1; t <= steps; t++) {
          if (t === steps || tr[t] !== tr[segStart]) {
            const a = segStart === 0 ? 0 : segStart + XW / 2;
            const b = t === steps ? steps : t - XW / 2;
            if (b > a) {
              pts.push(a, yHi, 0, b, yHi, 0, a, yLo, 0, b, yLo, 0);
            }
            if (t < steps) {
              // X crossing centered at t
              pts.push(
                t - XW / 2,
                yHi,
                0,
                t + XW / 2,
                yLo,
                0,
                t - XW / 2,
                yLo,
                0,
                t + XW / 2,
                yHi,
                0,
              );
            }
            segStart = t;
          }
        }
        this.traceGroup!.add(this.lineSegs(pts, COLORS.bus));
      }
    });
    this.scene.add(this.traceGroup);

    // cursor + marker
    this.disposeGroup(this.cursorLine);
    this.disposeGroup(this.markerLine);
    this.cursorLine = this.lineSegs([0, 0, 1, 0, -N, 1], COLORS.cursor, 0.9);
    this.cursorLine.visible = false;
    this.scene.add(this.cursorLine);
    this.markerLine = this.lineSegs([0, 0, 1, 0, -N, 1], COLORS.marker, 0.9);
    this.markerLine.visible = false;
    this.scene.add(this.markerLine);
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
    const sim = this.sim;
    this.labelsEl.querySelectorAll('.ruleLbl').forEach((e) => e.remove());
    let used = 0;
    const { w, h } = this.canvasSize();
    if (sim) {
      // cycle ruler numbers on major grid
      for (let s = 0; s <= sim.steps; s += 16) {
        const x = this.stepToPx(s);
        if (x < -40 || x > w + 40) continue;
        const d = document.createElement('div');
        d.className = 'ruleLbl';
        d.style.left = x + 3 + 'px';
        d.textContent = String((s / 2) | 0);
        this.labelsEl.appendChild(d);
      }
      // bus value labels
      this.sigs.forEach((sig, lane) => {
        if (sig.width === 1) return;
        const yPix = this.laneToPx(lane + 0.5);
        if (yPix < -LANE_PX || yPix > h + LANE_PX) return;
        const tr = sim.trace.get(sig.name)!;
        let segStart = 0;
        for (let t = 1; t <= sim.steps; t++) {
          if (t === sim.steps || tr[t] !== tr[segStart]) {
            const x0 = Math.max(this.stepToPx(segStart), 0),
              x1 = Math.min(this.stepToPx(t), w);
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
              d.textContent = fmtVal(tr[segStart], sig.width, this.radix[sig.name] || 'hex');
              used++;
            }
            segStart = t;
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
      row.innerHTML = `<span class="nm">${sig.name}</span><span class="w">${
        sig.width > 1 ? `[${sig.width - 1}:0]` : ''
      }</span><span class="val" title="click: hex/dec/bin">—</span>`;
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
    const sim = this.sim;
    if (!sim) return;
    const t = this.cursorStep != null ? this.cursorStep : sim.steps - 1;
    const rows = this.gutterScroll.children;
    this.sigs.forEach((sig, i) => {
      const v = sim.trace.get(sig.name)![Math.min(t, sim.steps - 1)];
      rows[i].querySelector('.val')!.textContent = fmtVal(
        v,
        sig.width,
        this.radix[sig.name] || 'hex',
      );
    });
  }

  private refreshMeasure(): void {
    this.tCursorEl.textContent = this.cursorStep != null ? fmtT(this.cursorStep) : '—';
    this.tMarkerEl.textContent = this.markerStep != null ? fmtT(this.markerStep) : '—';
    this.tDeltaEl.textContent =
      this.cursorStep != null && this.markerStep != null
        ? ((this.cursorStep - this.markerStep) / 2).toFixed(1) + ' cyc'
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
      if (dragging && !moved && this.sim) {
        const r = this.wrap.getBoundingClientRect();
        const step = Math.round(this.view.x0 + (e.clientX - r.left) / this.view.pps);
        this.markerStep = Math.max(0, Math.min(this.sim.steps - 1, step));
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
      if (!this.sim) return;
      const r = this.wrap.getBoundingClientRect();
      const step = Math.round(this.view.x0 + (e.clientX - r.left) / this.view.pps);
      this.cursorStep = Math.max(0, Math.min(this.sim.steps - 1, step));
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
        if (!this.sim) return;
        e.preventDefault();
        const r = this.wrap.getBoundingClientRect();
        const mx = e.clientX - r.left;
        const worldX = this.view.x0 + mx / this.view.pps;
        const f = Math.exp(-e.deltaY * 0.0016);
        this.view.pps = Math.max(0.4, Math.min(400, this.view.pps * f));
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
