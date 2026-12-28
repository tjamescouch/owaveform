/*
 * Waveform viewer — Phase 3 "viewer as a product" + production opt-in Signal Browser.
 *
 * Scale: signals do NOT load into the waveform display by default. Available
 * signals live in a virtualized hierarchy/signal catalog (#sigBrowser), and
 * geometry is built only for user-selected displayed signals within the visible
 * time window and lane range (plus one screen of margin), LOD-binned per pixel
 * column (geom.ts), and batched per color.
 *
 * Navigation: module scope tree + virtualized signal selector, active lane
 * hierarchy tree (tree.ts) with collapse and filter, drag-reorder, per-signal
 * radix/color, selection, named markers with a Δ table, and keyboard: ←/→ pan,
 * +/- zoom, n/p transition jump on the selected signal, m marker, f fit,
 * Delete/Backspace remove selected signal from display.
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

export interface SetDataOptions {
  /**
   * When true, clears previously selected signals so a newly opened project,
   * file, example, or VCD starts with 0 signals in the waveform display.
   */
  resetDisplayed?: boolean;
}

export interface WaveSession {
  /** Explicit opt-in list of signal names included in the waveform display. */
  displayed?: string[];
  collapsed: string[];
  radix: Record<string, Radix>;
  colors: Record<string, number>;
  order: Record<string, number>;
  markers: { name: string; t: number }[];
  /** fit: the view shows the whole run, and keeps doing so when resized */
  view: { x0: number; pps: number; yOff: number; fit?: boolean };
  selected: string | null;
}

interface CatalogScopeNode {
  path: string;
  name: string;
  depth: number;
  children: Map<string, CatalogScopeNode>;
  directSignals: SignalDef[];
  allSignals: SignalDef[];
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
  CATALOG_ROW_PX = 26,
  AMP = 0.62;
/** header band above the lanes: matches #gutterHead height so gutter rows and
 * traces stay aligned; the time ruler renders in this strip */
const HEADER_PX = 33;

function scopeOfSignal(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx < 0 ? '' : name.slice(0, idx);
}

function compileCatalogMatcher(rawQuery: string): ((name: string) => boolean) | null {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return null;
  if (q.includes('*')) {
    const escaped = q
      .split('*')
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    const re = new RegExp(escaped, 'i');
    return (name: string) => re.test(name);
  }
  return (name: string) => name.toLowerCase().includes(q);
}

export class WaveView {
  private data: WaveData | null = null;
  /** Full catalog of available signals in the design or VCD (not auto-rendered). */
  private catalogSigs: SignalDef[] = [];
  private catalogByName = new Map<string, SignalDef>();
  private axis: TimeAxis = 'cycles';

  // catalog hierarchy & picker model
  private scopeRoot: CatalogScopeNode = {
    path: '',
    name: '',
    depth: -1,
    children: new Map(),
    directSignals: [],
    allSignals: [],
  };
  private scopeByPath = new Map<string, CatalogScopeNode>();
  private pickerOpen = true;
  private pickerFilter = '';
  /** '*' = all signals, '' = top-level root signals, otherwise dotted scope path */
  private selectedScope = '*';
  private pickerCollapsedScopes = new Set<string>();
  private filteredCatalog: SignalDef[] = [];

  // opt-in displayed signal model
  private displayedNames: string[] = [];
  private displayedSet = new Set<string>();
  private collapsed = new Set<string>();
  private filter = '';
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
  private markerPanel!: HTMLElement;
  private dragSel!: HTMLElement;
  private sigPickerBtn!: HTMLButtonElement;
  private sigCountBadge!: HTMLElement;
  private sigBrowserEl!: HTMLElement;
  private catalogFilterEl!: HTMLInputElement;
  private scopeTreeEl!: HTMLElement;
  private catalogScopeLblEl!: HTMLElement;
  private sigAddShownBtn!: HTMLButtonElement;
  private sigClearAllBtn!: HTMLButtonElement;
  private catalogListEl!: HTMLElement;
  private catalogSpacerEl!: HTMLElement;
  private catalogRowsEl!: HTMLElement;
  private dragMode: 'pan' | 'zoom' = 'zoom';
  /** notified after any user change to session state (displayed signals, markers, radix, …) */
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
  private gridRows = -1;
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
        <button type="button" id="sigPickerBtn" class="on" aria-expanded="true" aria-controls="sigBrowser" title="Browse hierarchy and select signals to include in waveform display">
          Signals <span id="sigCountBadge">0/0</span>
        </button>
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
        <span class="hint">Scroll to zoom &middot; drag to zoom in (Shift: pan) &middot; click sets a marker &middot; <kbd>N</kbd>/<kbd>P</kbd> next/previous edge &middot; <kbd>M</kbd> mark &middot; <kbd>F</kbd> fit &middot; <kbd>Del</kbd> remove</span>
      </div>
      <div id="waveBody">
        <aside id="sigBrowser" aria-label="Signal selector">
          <div id="sigBrowserHead">
            <input id="sigCatalogFilter" type="search" placeholder="search signals…" aria-label="Search available signals" />
            <button type="button" id="sigBrowserClose" title="Close signal panel" aria-label="Close signal panel">&times;</button>
          </div>
          <div id="scopeTree" role="tree" aria-label="Module hierarchy" hidden></div>
          <div id="sigCatalogBar">
            <span id="sigCatalogScopeLbl">All signals</span>
            <span class="sigCatalogActs">
              <button type="button" id="sigAddShown" title="Add listed signals to waveform display">+ Add</button>
              <button type="button" id="sigClearAll" title="Remove all signals from waveform display">Clear</button>
            </span>
          </div>
          <div id="sigCatalogList" role="listbox" aria-multiselectable="true" aria-label="Available signals">
            <div id="sigCatalogSpacer"></div>
            <div id="sigCatalogRows"></div>
          </div>
        </aside>
        <div id="gutter" hidden>
          <div id="gutterHead"><input id="sigFilter" type="search" placeholder="filter displayed" aria-label="Filter displayed signals" /></div>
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
    this.markerPanel = q('#markerPanel');
    this.dragSel = q('#dragSel');
    this.sigPickerBtn = q('#sigPickerBtn') as HTMLButtonElement;
    this.sigCountBadge = q('#sigCountBadge');
    this.sigBrowserEl = q('#sigBrowser');
    this.catalogFilterEl = q('#sigCatalogFilter') as HTMLInputElement;
    this.scopeTreeEl = q('#scopeTree');
    this.catalogScopeLblEl = q('#sigCatalogScopeLbl');
    this.sigAddShownBtn = q('#sigAddShown') as HTMLButtonElement;
    this.sigClearAllBtn = q('#sigClearAll') as HTMLButtonElement;
    this.catalogListEl = q('#sigCatalogList');
    this.catalogSpacerEl = q('#sigCatalogSpacer');
    this.catalogRowsEl = q('#sigCatalogRows');

    this.sigPickerBtn.addEventListener('click', () => this.setPickerOpen(!this.pickerOpen));
    q('#sigBrowserClose').addEventListener('click', () => this.setPickerOpen(false));
    this.catalogFilterEl.addEventListener('input', () => {
      this.pickerFilter = this.catalogFilterEl.value;
      this.catalogListEl.scrollTop = 0;
      this.refreshCatalogView();
    });
    this.catalogListEl.addEventListener('scroll', () => this.renderCatalogRows());
    this.sigAddShownBtn.addEventListener('click', () => {
      this.addSignals(this.filteredCatalog.map((s) => s.name));
    });
    this.sigClearAllBtn.addEventListener('click', () => {
      this.clearSignals();
    });
    this.emptyMsg.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('[data-empty-act]') as HTMLElement | null;
      if (!btn) return;
      const act = btn.dataset.emptyAct;
      if (act === 'top') {
        this.addTopSignals();
      } else if (act === 'open') {
        this.setPickerOpen(true);
      }
    });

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
    this.bindMouse();
    this.bindKeys();
  }

  /** Full catalog of signals available in the loaded simulation or VCD. */
  getCatalogSignals(): WaveSignal[] {
    return [...this.catalogSigs];
  }

  /** Signals currently included in the waveform display, in selection order. */
  getDisplayedSignals(): WaveSignal[] {
    const out: SignalDef[] = [];
    for (const name of this.displayedNames) {
      const sig = this.catalogByName.get(name);
      if (sig) out.push(sig);
    }
    return out;
  }

  /** Show or hide the Signal Browser sidebar. */
  setPickerOpen(open: boolean): void {
    if (this.pickerOpen === open) return;
    this.pickerOpen = open;
    this.sigBrowserEl.hidden = !open;
    this.sigPickerBtn.classList.toggle('on', open);
    this.sigPickerBtn.setAttribute('aria-expanded', String(open));
    if (open) this.renderCatalogRows();
    this.resize();
  }

  /** Add one or more signals from the catalog to the waveform display. */
  addSignals(names: readonly string[]): void {
    const wasEmpty = this.getDisplayedSignals().length === 0;
    let changed = false;
    for (const name of names) {
      if (!this.catalogByName.has(name) || this.displayedSet.has(name)) continue;
      this.displayedSet.add(name);
      this.displayedNames.push(name);
      changed = true;
    }
    if (!changed) return;
    this.refreshRows(false);
    this.refreshCatalogStateOnly();
    if (wasEmpty) this.fit();
    else this.resize();
    this.notify();
  }

  /** Remove one or more signals from the waveform display. */
  removeSignals(names: readonly string[]): void {
    if (names.length === 0) return;
    const drop = new Set(names);
    const prevLen = this.displayedNames.length;
    this.displayedNames = this.displayedNames.filter((n) => !drop.has(n));
    if (this.displayedNames.length === prevLen) return;
    for (const n of drop) this.displayedSet.delete(n);
    if (this.selected && drop.has(this.selected)) this.selected = null;
    this.refreshRows(false);
    this.refreshCatalogStateOnly();
    this.resize();
    this.notify();
  }

  /** Toggle a single signal in or out of the waveform display. */
  toggleSignal(name: string): void {
    if (this.displayedSet.has(name)) this.removeSignals([name]);
    else this.addSignals([name]);
  }

  /** Add signals belonging to `scopePath` (`''` = root, `'*'` = all, or dotted module path). */
  addScope(scopePath: string, recursive = false): void {
    if (scopePath === '*') {
      this.addSignals(this.catalogSigs.map((s) => s.name));
      return;
    }
    if (scopePath === '') {
      const target = recursive ? this.catalogSigs : this.scopeRoot.directSignals;
      this.addSignals(target.map((s) => s.name));
      return;
    }
    const node = this.scopeByPath.get(scopePath);
    if (!node) return;
    const target =
      recursive || node.directSignals.length === 0 ? node.allSignals : node.directSignals;
    this.addSignals(target.map((s) => s.name));
  }

  /** Convenience action: add the top-level module's direct signals (or first top scope's direct signals). */
  addTopSignals(): void {
    if (this.scopeRoot.directSignals.length > 0) {
      this.addSignals(this.scopeRoot.directSignals.map((s) => s.name));
      return;
    }
    const firstChild = this.scopeRoot.children.values().next().value as
      CatalogScopeNode | undefined;
    if (firstChild) {
      const sigs =
        firstChild.directSignals.length > 0 ? firstChild.directSignals : firstChild.allSignals;
      this.addSignals(sigs.map((s) => s.name));
      return;
    }
    this.addSignals(this.catalogSigs.map((s) => s.name));
  }

  /** Remove all signals from the waveform display (catalog remains intact). */
  clearSignals(): void {
    if (this.displayedNames.length === 0) return;
    this.displayedNames = [];
    this.displayedSet.clear();
    this.selected = null;
    if (!this.pickerOpen) {
      this.pickerOpen = true;
      this.sigBrowserEl.hidden = false;
      this.sigPickerBtn.classList.add('on');
      this.sigPickerBtn.setAttribute('aria-expanded', 'true');
    }
    this.refreshRows(false);
    this.refreshCatalogStateOnly();
    this.resize();
    this.notify();
  }

  /** Load new data; per-signal settings and active displayed list persist across re-runs unless `resetDisplayed` is set. */
  setData(data: WaveData, sigs: WaveSignal[], opts?: SetDataOptions): void {
    this.data = data;
    this.catalogSigs = sigs;
    this.catalogByName.clear();
    for (const s of sigs) this.catalogByName.set(s.name, s);
    this.axis = data.timeAxis ?? 'cycles';
    this.markers = [];
    this.cursorStep = null;

    if (opts?.resetDisplayed) {
      this.displayedNames = [];
      this.displayedSet.clear();
      this.orderMap.clear();
      this.collapsed.clear();
      this.selected = null;
      this.pickerFilter = '';
      this.catalogFilterEl.value = '';
    }

    this.buildScopeIndex(sigs);
    this.chooseDefaultScope(Boolean(opts?.resetDisplayed));

    const active = this.getDisplayedSignals();
    if (this.selected && !active.some((s) => s.name === this.selected)) {
      this.selected = null;
    }

    // Whenever 0 signals are displayed, make sure the Signal Browser is open so
    // the user can immediately pick signals to view.
    if (active.length === 0 && !this.pickerOpen) {
      this.pickerOpen = true;
      this.sigBrowserEl.hidden = false;
      this.sigPickerBtn.classList.add('on');
      this.sigPickerBtn.setAttribute('aria-expanded', 'true');
    }

    this.refreshCatalogView();
    this.refreshRows(false);
    this.fit();
    this.refreshMeasure();
    this.refreshMarkerPanel();
  }

  private buildScopeIndex(sigs: SignalDef[]): void {
    const root: CatalogScopeNode = {
      path: '',
      name: '',
      depth: -1,
      children: new Map(),
      directSignals: [],
      allSignals: sigs,
    };
    const byPath = new Map<string, CatalogScopeNode>();

    for (const sig of sigs) {
      const segs = sig.name.split('.');
      segs.pop();
      if (segs.length === 0) {
        root.directSignals.push(sig);
        continue;
      }
      let node = root;
      let path = '';
      for (let d = 0; d < segs.length; d++) {
        const seg = segs[d];
        path = path ? `${path}.${seg}` : seg;
        let child = node.children.get(seg);
        if (!child) {
          child = {
            path,
            name: seg,
            depth: d,
            children: new Map(),
            directSignals: [],
            allSignals: [],
          };
          node.children.set(seg, child);
          byPath.set(path, child);
        }
        child.allSignals.push(sig);
        node = child;
      }
      node.directSignals.push(sig);
    }

    this.scopeRoot = root;
    this.scopeByPath = byPath;

    // Auto-collapse deep hierarchy levels on very large multi-module designs
    this.pickerCollapsedScopes.clear();
    if (byPath.size > 20) {
      for (const node of byPath.values()) {
        if (node.depth >= 1 && node.children.size > 0) {
          this.pickerCollapsedScopes.add(node.path);
        }
      }
    }
  }

  private chooseDefaultScope(forceReset: boolean): void {
    const validCurrent =
      this.selectedScope === '*' ||
      (this.selectedScope === '' && this.scopeRoot.directSignals.length > 0) ||
      this.scopeByPath.has(this.selectedScope);

    if (!forceReset && validCurrent) return;

    if (this.catalogSigs.length <= 32 || this.scopeRoot.children.size === 0) {
      this.selectedScope = '*';
    } else if (this.scopeRoot.directSignals.length > 0) {
      this.selectedScope = '';
    } else {
      const firstTop = this.scopeRoot.children.values().next().value as
        CatalogScopeNode | undefined;
      this.selectedScope = firstTop ? firstTop.path : '*';
    }
  }

  private refreshCatalogView(): void {
    this.buildScopeTreeDom();
    const matcher = compileCatalogMatcher(this.pickerFilter);
    if (matcher) {
      this.filteredCatalog = this.catalogSigs.filter((s) => matcher(s.name));
      this.catalogScopeLblEl.textContent = `Match (${this.filteredCatalog.length})`;
    } else if (this.selectedScope === '*') {
      this.filteredCatalog = this.catalogSigs;
      this.catalogScopeLblEl.textContent = `All (${this.catalogSigs.length})`;
    } else if (this.selectedScope === '') {
      this.filteredCatalog = this.scopeRoot.directSignals;
      this.catalogScopeLblEl.textContent = `top (${this.filteredCatalog.length})`;
    } else {
      const node = this.scopeByPath.get(this.selectedScope);
      if (node) {
        this.filteredCatalog = node.directSignals.length > 0 ? node.directSignals : node.allSignals;
        this.catalogScopeLblEl.textContent = `${node.path} (${this.filteredCatalog.length})`;
      } else {
        this.filteredCatalog = this.catalogSigs;
        this.catalogScopeLblEl.textContent = `All (${this.catalogSigs.length})`;
      }
    }
    this.catalogSpacerEl.style.height = `${this.filteredCatalog.length * CATALOG_ROW_PX}px`;
    this.renderCatalogRows();
    this.updateSignalBadge();
  }

  private refreshCatalogStateOnly(): void {
    this.buildScopeTreeDom();
    this.renderCatalogRows();
    this.updateSignalBadge();
  }

  private updateSignalBadge(): void {
    const shown = this.getDisplayedSignals().length;
    const total = this.catalogSigs.length;
    this.sigCountBadge.textContent = `${shown}/${total}`;
    this.sigClearAllBtn.disabled = shown === 0;
    this.sigAddShownBtn.disabled = this.filteredCatalog.length === 0;
  }

  private buildScopeTreeDom(): void {
    const hasSubScopes = this.scopeRoot.children.size > 0;
    this.scopeTreeEl.hidden = !hasSubScopes;
    if (!hasSubScopes) {
      this.scopeTreeEl.innerHTML = '';
      return;
    }

    const frag = document.createDocumentFragment();
    const isSearching = this.pickerFilter.trim().length > 0;

    const appendScopeItem = (
      scopeKey: string,
      label: string,
      count: number,
      depth: number,
      hasChildren: boolean,
      isCollapsed: boolean,
      addRecursive = false,
    ): void => {
      const row = document.createElement('div');
      row.className =
        'scopeItem' + (!isSearching && this.selectedScope === scopeKey ? ' active' : '');
      row.style.paddingLeft = `${8 + depth * 12}px`;
      row.setAttribute('role', 'treeitem');
      row.dataset.scope = scopeKey;

      const tw = document.createElement('span');
      tw.className = 'scTw';
      tw.textContent = hasChildren ? (isCollapsed ? '▸' : '▾') : '';
      if (hasChildren) {
        tw.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.pickerCollapsedScopes.has(scopeKey)) {
            this.pickerCollapsedScopes.delete(scopeKey);
          } else {
            this.pickerCollapsedScopes.add(scopeKey);
          }
          this.buildScopeTreeDom();
        });
      }
      row.appendChild(tw);

      const nm = document.createElement('span');
      nm.className = 'scNm';
      nm.textContent = label;
      nm.title = scopeKey === '*' ? 'All scopes' : scopeKey === '' ? 'Top-level signals' : scopeKey;
      row.appendChild(nm);

      const cnt = document.createElement('span');
      cnt.className = 'scCnt';
      cnt.textContent = String(count);
      row.appendChild(cnt);

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'scAdd';
      addBtn.textContent = '+';
      addBtn.title = `Add ${label} signals to display`;
      addBtn.setAttribute('aria-label', `Add ${label} signals`);
      addBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.addScope(scopeKey, addRecursive);
      });
      row.appendChild(addBtn);

      row.addEventListener('click', () => {
        this.selectedScope = scopeKey;
        if (this.pickerFilter) {
          this.pickerFilter = '';
          this.catalogFilterEl.value = '';
        }
        this.catalogListEl.scrollTop = 0;
        this.refreshCatalogView();
      });

      frag.appendChild(row);
    };

    appendScopeItem('*', 'All scopes', this.catalogSigs.length, 0, false, false, true);
    if (this.scopeRoot.directSignals.length > 0) {
      appendScopeItem('', '<top>', this.scopeRoot.directSignals.length, 0, false, false, false);
    }

    const walk = (node: CatalogScopeNode): void => {
      const hasKids = node.children.size > 0;
      const collapsed = this.pickerCollapsedScopes.has(node.path);
      const count =
        node.directSignals.length > 0 ? node.directSignals.length : node.allSignals.length;
      appendScopeItem(node.path, node.name, count, node.depth, hasKids, collapsed, false);
      if (!collapsed) {
        for (const child of node.children.values()) walk(child);
      }
    };
    for (const topChild of this.scopeRoot.children.values()) walk(topChild);

    this.scopeTreeEl.innerHTML = '';
    this.scopeTreeEl.appendChild(frag);
  }

  private renderCatalogRows(): void {
    const total = this.filteredCatalog.length;
    if (total === 0) {
      this.catalogRowsEl.style.transform = 'translateY(0px)';
      this.catalogRowsEl.innerHTML = `<div class="catEmpty">${
        this.catalogSigs.length === 0 ? 'Run simulation to list signals' : 'No matching signals'
      }</div>`;
      return;
    }

    const scrollTop = this.catalogListEl.scrollTop;
    // Fallback viewport height for headless / zero-layout environments (e.g. jsdom tests)
    const viewportH = this.catalogListEl.clientHeight || 650;
    const first = Math.max(0, Math.floor(scrollTop / CATALOG_ROW_PX) - 4);
    const last = Math.min(total - 1, Math.ceil((scrollTop + viewportH) / CATALOG_ROW_PX) + 4);

    this.catalogRowsEl.style.transform = `translateY(${first * CATALOG_ROW_PX}px)`;
    const showRelative =
      this.pickerFilter.trim().length === 0 &&
      this.selectedScope !== '*' &&
      this.selectedScope !== '';
    const scopePrefix = showRelative ? `${this.selectedScope}.` : '';

    const frag = document.createDocumentFragment();
    for (let i = first; i <= last; i++) {
      const sig = this.filteredCatalog[i];
      const on = this.displayedSet.has(sig.name);
      const row = document.createElement('div');
      row.className = 'catRow ' + (sig.width === 1 ? 'bit' : 'bus') + (on ? ' on' : '');
      row.style.height = `${CATALOG_ROW_PX}px`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(on));
      row.dataset.sig = sig.name;
      row.title = sig.name;

      const chk = document.createElement('span');
      chk.className = 'catChk';
      chk.textContent = on ? '✓' : '+';
      row.appendChild(chk);

      const nm = document.createElement('span');
      nm.className = 'catNm';
      nm.textContent =
        scopePrefix && sig.name.startsWith(scopePrefix)
          ? sig.name.slice(scopePrefix.length)
          : sig.name;
      row.appendChild(nm);

      const w = document.createElement('span');
      w.className = 'catW';
      w.textContent = sig.isClk
        ? 'clk'
        : sig.width > 1
          ? `[${(sig.lsb ?? 0) + sig.width - 1}:${sig.lsb ?? 0}]`
          : '';
      row.appendChild(w);

      row.addEventListener('click', () => this.toggleSignal(sig.name));
      frag.appendChild(row);
    }

    this.catalogRowsEl.innerHTML = '';
    this.catalogRowsEl.appendChild(frag);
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
    return this.focused && !this.gutterEl.hidden ? this.gutterEl.offsetWidth : 0;
  }

  getSession(): WaveSession {
    return {
      displayed: [...this.displayedNames],
      collapsed: [...this.collapsed],
      radix: { ...this.radix },
      colors: { ...this.colorIdx },
      order: Object.fromEntries(this.orderMap),
      markers: this.markers.map((m) => ({ ...m })),
      view: { ...this.view },
      selected: this.selected,
    };
  }

  setSession(s: Partial<WaveSession>): void {
    if (s.displayed !== undefined) {
      this.displayedNames = [...s.displayed];
      this.displayedSet = new Set(s.displayed);
    }
    if (s.collapsed) this.collapsed = new Set(s.collapsed);
    if (s.radix) this.radix = { ...s.radix };
    if (s.colors) this.colorIdx = { ...s.colors };
    if (s.order) this.orderMap = new Map(Object.entries(s.order));
    if (s.markers) this.markers = s.markers.map((m) => ({ ...m }));
    if (s.selected !== undefined) this.selected = s.selected;
    if (s.view) this.view = { ...s.view };
    this.refreshRows(false);
    // a fitted view is fitted to this window and run, not to the ones it was saved with
    if (this.view.fit) this.resize();
    this.refreshCatalogStateOnly();
    this.rebuildMarkers();
    this.applyView();
    this.refreshMarkerPanel();
    this.refreshMeasure();
  }

  // ---------- display model ----------

  private syncEmptyOverlay(activeCount: number): void {
    if (!this.data) {
      this.gutterEl.hidden = true;
      this.emptyMsg.style.display = 'flex';
      this.emptyMsg.innerHTML = '<span>Run to simulate</span>';
      return;
    }
    if (activeCount === 0) {
      this.gutterEl.hidden = true;
      this.emptyMsg.style.display = 'flex';
      const openBtn = this.pickerOpen
        ? ''
        : `<button type="button" class="emptyAct ghost" data-empty-act="open">Open Signals</button>`;
      this.emptyMsg.innerHTML =
        `<div class="emptyBox">` +
        `<div class="emptyTitle">No signals in waveform display</div>` +
        `<div class="emptySub">${this.catalogSigs.length.toLocaleString()} signal${this.catalogSigs.length === 1 ? '' : 's'} available — select signals from Signals to show</div>` +
        `<div class="emptyActs"><button type="button" class="emptyAct" data-empty-act="top">+ Add top signals</button>${openBtn}</div>` +
        `</div>`;
      return;
    }
    this.gutterEl.hidden = false;
    this.emptyMsg.style.display = 'none';
  }

  private refreshRows(keepView = true): void {
    const active = this.getDisplayedSignals();
    this.syncEmptyOverlay(active.length);
    this.rows = buildRows(active, {
      collapsed: this.collapsed,
      filter: this.filter,
      order: this.orderMap.size ? this.orderMap : undefined,
    });
    this.rev++;
    this.buildGutter();
    this.rebuildMarkers();
    this.positionCursor();
    if (keepView) this.applyView();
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
    if (this.rows.length === 0) {
      if (this.traceGroup) {
        this.disposeGroup(this.traceGroup);
        this.traceGroup = null;
      }
      this.builtLabels = [];
      this.built = { ppsBucket: NaN, tA: 0, tB: -1, laneA: 0, laneB: -1, rev: this.rev };
      return;
    }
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
    const N = this.rows.length;
    if (N === 0) {
      if (this.gridGroup) {
        this.disposeGroup(this.gridGroup);
        this.gridGroup = null;
      }
      this.gridRows = 0;
      return;
    }
    const { w } = this.canvasSize();
    const { minor, major } = this.gridSpacings();
    const viewW = w > 0 ? w / this.view.pps : data.steps;
    const seen: [number, number] = [
      Math.max(0, this.view.x0 - viewW),
      Math.min(data.steps, this.view.x0 + 2 * viewW),
    ];
    if (
      !force &&
      N === this.gridRows &&
      minor === this.gridMinorSpacing &&
      seen[0] >= this.gridRange[0] &&
      seen[1] <= this.gridRange[1]
    )
      return;
    this.gridRows = N;
    this.gridMinorSpacing = minor;
    this.gridRange = [Math.max(0, seen[0] - viewW), Math.min(data.steps, seen[1] + viewW)];
    this.disposeGroup(this.gridGroup);
    this.gridGroup = new THREE.Group();
    const steps = data.steps;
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
    if (N > 0) {
      for (const m of this.markers) {
        const line = this.lineSegs([m.t, 0, m.t, -N], COLORS.marker, 0.9);
        this.markerGroup.add(line);
      }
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
    if (data && w > 0 && this.rows.length > 0) {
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

  // ---------- gutter (displayed signals only) ----------

  private buildGutter(): void {
    this.gutterScroll.innerHTML = '';
    this.rows.forEach((row) => {
      if (row.kind === 'scope') {
        const el = document.createElement('div');
        el.className = 'sigRow scopeRow';
        el.style.paddingLeft = 10 + row.depth * 14 + 'px';
        el.innerHTML =
          `<span class="tw">${row.collapsed ? '▸' : '▾'}</span><span class="nm"></span>` +
          `<button type="button" class="sigRm" title="Remove scope from display" aria-label="Remove scope">&times;</button>`;
        el.querySelector('.nm')!.textContent = row.name;
        el.title = row.path;
        el.addEventListener('click', () => {
          if (this.collapsed.has(row.path)) this.collapsed.delete(row.path);
          else this.collapsed.add(row.path);
          this.refreshRows();
          this.notify();
        });
        el.querySelector('.sigRm')!.addEventListener('click', (e) => {
          e.stopPropagation();
          const prefix = row.path + '.';
          const toDrop = this.displayedNames.filter((n) => n.startsWith(prefix));
          this.removeSignals(toDrop);
        });
        this.gutterScroll.appendChild(el);
        return;
      }
      const sig = row.sig;
      const el = document.createElement('div');
      el.className =
        'sigRow ' + (sig.width === 1 ? 'bit' : 'bus') + (this.selected === sig.name ? ' sel' : '');
      el.style.paddingLeft = 10 + row.depth * 14 + 'px';
      el.draggable = true;
      el.dataset.sig = sig.name;
      const leaf = sig.name.split('.').pop()!;
      el.innerHTML =
        `<span class="dot" title="click: color"></span><span class="nm"></span>` +
        `<span class="w">${sig.width > 1 ? `[${(sig.lsb ?? 0) + sig.width - 1}:${sig.lsb ?? 0}]` : ''}</span>` +
        `<span class="val" title="click: radix (hex/dec/bin/signed/ascii)">—</span>` +
        `<button type="button" class="sigRm" title="Remove signal from display" aria-label="Remove ${leaf}">&times;</button>`;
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
      el.querySelector('.val')!.addEventListener('click', (e) => {
        e.stopPropagation();
        const cur = this.radix[sig.name] || 'hex';
        this.radix[sig.name] = RADIXES[(RADIXES.indexOf(cur) + 1) % RADIXES.length];
        this.refreshGutterValues();
        this.updateLabels();
        this.notify();
      });
      el.querySelector('.sigRm')!.addEventListener('click', (e) => {
        e.stopPropagation();
        this.removeSignals([sig.name]);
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
    if (scopeOfSignal(from) !== scopeOfSignal(before)) return; // same-scope reorder only
    const sigs = visibleSignals(this.rows)
      .map((s) => s.name)
      .filter((n) => scopeOfSignal(n) === scopeOfSignal(from));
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
    if (this.rows.length === 0) return;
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
      if ((e.target as HTMLElement).closest('[data-empty-act]')) return;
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
      if (dragging && this.data && this.rows.length > 0 && e.type !== 'pointercancel') {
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
        if (this.data && this.rows.length > 0 && pinchDist > 0 && d > 0) {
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
      if (dragging && this.rows.length > 0) {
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
      if (!this.data || this.rows.length === 0 || e.pointerType === 'touch') return;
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
        if (!this.data || this.rows.length === 0) return;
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
        case 'n':
        case 'p':
          this.jumpEdge(e.key === 'n' ? 1 : -1);
          break;
        case 'Delete':
        case 'Backspace':
          if (this.selected) this.removeSignals([this.selected]);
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
    this.cursorLine.visible = this.cursorStep != null && N > 0;
    if (this.cursorStep != null && N > 0) {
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
