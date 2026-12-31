import './style.css';
import {
  parse,
  preprocess,
  SyntaxError as ParseError,
  type Design as AstDesign,
} from '@owaveform/grammar';
import { elaborate, simulate, type Change } from '@owaveform/kernel';
import {
  createProjectBundle,
  parseManifest,
  ProjectError,
  simulateProject,
  type ProjectBundle,
  type ProjectManifest,
} from '@owaveform/project';
import {
  analyzeTiming,
  emitMappedJson,
  emitMappedVerilog,
  emitVerilog,
  extractTestbenchDut,
  MAPPED_PRIMITIVES,
  optimize,
  simulateExtractedDutTimed,
  simulateTimedMapped,
  synthesize,
  SynthError,
  techmap,
  type ExtractedTestbenchDut,
  type MappedNetlist,
  type Netlist,
  type TimedSimResult,
  type TimingReport,
} from '@owaveform/synth';
import { fmtPs, WaveView, type WaveSession, type WaveSignal } from '@owaveform/wave-view';
import { VcdParser, type VcdDoc } from '@owaveform/vcd';
import {
  captureOwlaTraceToVcd,
  CmsisDapJtag,
  generateJtagLaVerilog,
  pollEr1RegisterToVcd,
  probeFpgaBoard,
  programEcp5Sram,
  programIcelinkSpiFlash,
  WebHidTransport,
  type FpgaBoardInfo,
  type HidTransport,
  type LaSignalSpec,
} from '@owaveform/fpga';
import { compressToEncodedURIComponent, decompressFromEncodedURIComponent } from 'lz-string';
import { createEditor } from './editor.js';
import { EXAMPLES } from './examples.js';
import {
  buildLoadedProject,
  loadProjectFromBundle,
  loadProjectFromDataTransfer,
  loadProjectFromDirectoryHandle,
  loadProjectFromFileList,
  loadProjectFromZip,
  type LoadedProject,
} from './project-loader.js';

const DEMO = `// WAVE/FORM demo — counter, gray encoder, tiny FSM, PWM.
// clk & rst are driven automatically (rst high for 2 cycles).
// Other inputs count cycles unless you drive them from logic.
module top(input clk, input rst, input [3:0] duty);
  reg  [7:0] count;
  reg  [1:0] state;
  reg        pwm;
  wire       tick = (count[3:0] == 4'hF);
  wire [7:0] gray = count ^ (count >> 1);
  wire [1:0] next = tick ? state + 2'd1 : state;

  always @(posedge clk or posedge rst) begin
    if (rst) count <= 8'h00;
    else     count <= count + 8'd1;
  end

  always @(posedge clk or posedge rst) begin
    if (rst) state <= 2'b00;
    else     state <= next;
  end

  always @(posedge clk) begin
    pwm <= (count[3:0] < duty);
  end
endmodule
`;

const SESSION_KEY = 'owaveform:session';
const MAX_SHARE_URL_CHARS = 8_192;

const waveView = new WaveView(document.getElementById('wavePane')!);

const errEl = document.getElementById('parseErr')!,
  consoleEl = document.getElementById('console')!,
  statusEl = document.getElementById('status')!;

const projectBarEl = document.getElementById('projectBar')!,
  projectNameEl = document.getElementById('projectName')!,
  projectRootEl = document.getElementById('projectRoot') as HTMLSelectElement,
  projectTreeEl = document.getElementById('projectTree')!,
  closeProjectBtn = document.getElementById('closeProject')!;

const timingBarEl = document.getElementById('timingBar')!,
  staResourcesEl = document.getElementById('staResources')!,
  staFmaxEl = document.getElementById('staFmax')!,
  staCritEl = document.getElementById('staCrit')!,
  staSlackEl = document.getElementById('staSlack')!,
  gateStatsEl = document.getElementById('gateStats')!,
  timingMhzEl = document.getElementById('timingMhz') as HTMLInputElement,
  clockMhzEl = document.getElementById('clockMhz') as HTMLInputElement,
  gateModeBtn = document.getElementById('gateModeBtn') as HTMLButtonElement;

interface LastSimSnapshot {
  changes: Map<string, Change[]>;
  steps: number;
  output: string[];
  endTime: number;
  finished: boolean;
}

interface LastTimingSnapshot {
  gateTimingOn: boolean;
  targetMhz: number;
  periodPs: number;
  sta: TimingReport | null;
  timed: TimedSimResult | null;
  synthError: string | null;
  extractedDut: { instName: string; moduleName: string } | null;
}

interface LastSynthSnapshot {
  targetName: string;
  extractedFromTestbench: boolean;
  optimized: Netlist;
  mapped: MappedNetlist;
  sta: TimingReport;
}

let activeProject: LoadedProject | null = null;
let lastSim: LastSimSnapshot | null = null;
let lastCatalogSignals: WaveSignal[] = [];
let gateTimingOn = false;
let lastTiming: LastTimingSnapshot | null = null;
let lastSynth: LastSynthSnapshot | null = null;
let resetDisplayedOnNextRun = false;

function syncTargetClockMhz(raw?: number | string): number {
  const parsed = typeof raw === 'number' ? raw : parseFloat(raw ?? timingMhzEl.value);
  const mhz = Math.max(1, Math.min(2000, Number.isFinite(parsed) && parsed > 0 ? parsed : 100));
  const str = String(Math.round(mhz * 10) / 10);
  timingMhzEl.value = str;
  clockMhzEl.value = str;
  return mhz;
}

function setGateModeUi(on: boolean): void {
  gateTimingOn = on;
  gateModeBtn.setAttribute('aria-pressed', String(on));
  gateModeBtn.classList.toggle('on', on);
}

function fmtDelay(ps: number, signed = false): string {
  const prefix = signed && ps >= 0 ? '+' : '';
  const abs = Math.abs(ps);
  if (abs >= 1_000) return `${prefix}${(ps / 1_000).toFixed(2)} ns`;
  return `${prefix}${Math.round(ps)} ps`;
}

/* ---------- boot source: #src= fragment > saved session > demo ---------- */
function initialSource(): string {
  const m = location.hash.match(/^#src=(.+)$/);
  if (m) {
    const src = decompressFromEncodedURIComponent(m[1]);
    if (src) return src;
  }
  try {
    const saved = localStorage.getItem(SESSION_KEY);
    if (saved) return (JSON.parse(saved) as { source: string }).source || DEMO;
  } catch {
    /* ignore */
  }
  return DEMO;
}

const editor = createEditor(document.getElementById('editor')!, initialSource(), () => run());

// A click on a share link that lands in an ALREADY-OPEN tab changes only
// the fragment, and a fragment-only navigation never reloads the page --
// without this listener the previous design stays on screen no matter
// what the new URL carries.
window.addEventListener('hashchange', () => {
  const hashVcd = parseVcdUrlParams(location.search, location.hash);
  if (hashVcd && location.hash.replace(/^#/, '').match(/(?:^|&)vcd=/)) {
    void loadRemoteVcd(hashVcd);
    return;
  }
  const projMatch = location.hash.match(/^#proj=(.+)$/);
  if (projMatch) {
    const raw = decompressFromEncodedURIComponent(projMatch[1]);
    if (!raw) {
      showLoadError(new Error('invalid or corrupted #proj= share link'));
      return;
    }
    openBundlePayload(raw);
    return;
  }
  const m = location.hash.match(/^#src=(.+)$/);
  if (!m) return;
  const src = decompressFromEncodedURIComponent(m[1]);
  if (!src) return;
  closeProject(false);
  editor.setValue(src);
  resetDisplayedOnNextRun = true;
  run();
});

let statusTimer: ReturnType<typeof setTimeout> | undefined;
function setStatus(msg: string, cls?: string): void {
  statusEl.textContent = msg;
  statusEl.className = cls || '';
  // phones show the status as a note over the page: good news goes by itself
  statusEl.dataset.fresh = '';
  clearTimeout(statusTimer);
  if (cls !== 'err') statusTimer = setTimeout(() => delete statusEl.dataset.fresh, 2200);
}
statusEl.addEventListener('click', () => delete statusEl.dataset.fresh);

/* ---------- phones: one thing at a time (style.css has the same query) ---------- */
// jsdom (boot.test) has no matchMedia; a stub that never matches is fine there
const phone =
  typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 760px), (max-height: 500px)')
    : ({ matches: false } as MediaQueryList);
waveView.stretchLanes = phone.matches;
const moreEl = document.getElementById('more')!,
  menuBtn = document.getElementById('menuBtn')!,
  importMenuEl = document.getElementById('importMenu')!,
  importBtn = document.getElementById('importBtn')!,
  boardMenuEl = document.getElementById('boardMenu')!,
  boardBtn = document.getElementById('boardBtn')!;

function setImportMenu(open: boolean): void {
  if (open) {
    setMenu(false);
    setBoardMenu(false);
  }
  importMenuEl.classList.toggle('open', open);
  importBtn.setAttribute('aria-expanded', String(open));
}

function setBoardMenu(open: boolean): void {
  if (open) {
    setMenu(false);
    setImportMenu(false);
  }
  boardMenuEl.classList.toggle('open', open);
  boardBtn.setAttribute('aria-expanded', String(open));
}

function setMenu(open: boolean): void {
  if (open) {
    setImportMenu(false);
    setBoardMenu(false);
  }
  moreEl.classList.toggle('open', open);
  menuBtn.setAttribute('aria-expanded', String(open));
}

type ViewMode = 'wave' | 'code' | 'split';

/** Which pane(s) fill the screen: WAVE (default), CODE, or desktop SPLIT. */
function setView(view: ViewMode): void {
  const next: ViewMode = view === 'split' && phone.matches ? 'wave' : view;
  document.body.dataset.view = next;
  document
    .querySelectorAll('#tabs button')
    .forEach((b) =>
      b.setAttribute('aria-pressed', String((b as HTMLElement).dataset.view === next)),
    );
  if (next === 'code') setFocus(false);
  waveView.resize();
}

/** Nothing on the screen but the waveform. */
function setFocus(on: boolean): void {
  if (on === document.body.classList.contains('focus')) return;
  document.body.classList.toggle('focus', on);
  setMenu(false);
  setImportMenu(false);
  setBoardMenu(false);
  waveView.setFocus(on);
  // hides the browser's own bars where that is allowed (not on an iPhone)
  if (on) document.documentElement.requestFullscreen?.().catch(() => {});
  else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

document
  .querySelectorAll('#tabs button')
  .forEach((b) =>
    b.addEventListener('click', () => setView((b as HTMLElement).dataset.view as ViewMode)),
  );
importBtn.addEventListener('click', () => setImportMenu(!importMenuEl.classList.contains('open')));
importMenuEl.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).closest('button')) setImportMenu(false);
});
menuBtn.addEventListener('click', () => setMenu(!moreEl.classList.contains('open')));
// a menu that did its job, or was tapped away from, closes
moreEl.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).closest('button')) setMenu(false);
});
boardBtn.addEventListener('click', () => setBoardMenu(!boardMenuEl.classList.contains('open')));
boardMenuEl.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).closest('button')) setBoardMenu(false);
});
document.addEventListener('pointerdown', (e) => {
  const t = e.target as HTMLElement;
  if (!t.closest('.menuWrap')) {
    setMenu(false);
    setImportMenu(false);
    setBoardMenu(false);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    setMenu(false);
    setImportMenu(false);
    setBoardMenu(false);
  }
});
waveView.onFocusToggle = () => setFocus(!document.body.classList.contains('focus'));
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) setFocus(false); // left with the system's back gesture
});

/* ---------- multi-file project panel ---------- */
function syncActiveProjectFile(): void {
  if (activeProject && activeProject.activeFile) {
    activeProject.files.set(activeProject.activeFile, editor.getValue());
  }
}

function selectProjectFile(path: string): void {
  if (!activeProject || !activeProject.files.has(path)) return;
  syncActiveProjectFile();
  activeProject.activeFile = path;
  editor.setValue(activeProject.files.get(path) ?? '');
  editor.setDiagnostics([]);
  renderProjectTree();
}

function renderProjectTree(): void {
  if (!activeProject) {
    projectTreeEl.innerHTML = '';
    return;
  }
  projectTreeEl.innerHTML = '';
  for (const entry of activeProject.tree) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'projFile' + (entry.path === activeProject.activeFile ? ' active' : '');
    btn.setAttribute('role', 'treeitem');
    btn.dataset.path = entry.path;

    const pathSpan = document.createElement('span');
    pathSpan.className = 'pfPath';
    pathSpan.textContent = entry.path;
    btn.appendChild(pathSpan);

    if (entry.kind === 'include') {
      const tag = document.createElement('span');
      tag.className = 'pfTag inc';
      tag.textContent = 'inc';
      btn.appendChild(tag);
    } else if (entry.kind === 'manifest') {
      const tag = document.createElement('span');
      tag.className = 'pfTag';
      tag.textContent = 'json';
      btn.appendChild(tag);
    }

    if (entry.modules.length) {
      const mods = document.createElement('span');
      mods.className = 'pfMods';
      mods.textContent = entry.modules.join(', ');
      btn.appendChild(mods);
    }

    btn.addEventListener('click', () => selectProjectFile(entry.path));
    projectTreeEl.appendChild(btn);
  }
}

function renderProjectBar(): void {
  if (!activeProject) {
    projectBarEl.hidden = true;
    projectTreeEl.innerHTML = '';
    return;
  }
  projectBarEl.hidden = false;
  projectNameEl.textContent = activeProject.name;

  const tbSet = new Set(activeProject.testbenches);
  const ordered = [
    ...activeProject.testbenches,
    ...activeProject.modules.filter((m) => !tbSet.has(m)),
  ];
  if (!ordered.includes(activeProject.manifest.top)) {
    ordered.push(activeProject.manifest.top);
  }

  projectRootEl.innerHTML = '';
  for (const m of ordered) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = tbSet.has(m) ? `${m} (tb)` : m;
    projectRootEl.appendChild(opt);
  }
  projectRootEl.value = activeProject.selectedRoot;
  renderProjectTree();
}

function openLoadedProject(proj: LoadedProject, extraWarnings: string[] = []): void {
  activeProject = proj;
  editor.setValue(proj.files.get(proj.activeFile) ?? '');
  renderProjectBar();
  resetDisplayedOnNextRun = true;
  run();
  if (extraWarnings.length) {
    const warnText = 'bundle warning: ' + extraWarnings.join('; ');
    setStatus(`${statusEl.textContent} — ${warnText}`, 'err');
    if (!errEl.classList.contains('show')) {
      errEl.textContent = warnText;
      errEl.className = 'show';
    }
  }
}

function openBundlePayload(raw: string | unknown): string[] {
  try {
    const { project, warnings } = loadProjectFromBundle(raw);
    openLoadedProject(project, warnings);
    return warnings;
  } catch (err) {
    showLoadError(err);
    return [];
  }
}

function closeProject(rerun = true): void {
  if (!activeProject) return;
  activeProject = null;
  renderProjectBar();
  if (rerun) {
    resetDisplayedOnNextRun = true;
    run();
  }
}

projectRootEl.addEventListener('change', () => {
  if (!activeProject) return;
  activeProject.selectedRoot = projectRootEl.value;
  run();
});
closeProjectBtn.addEventListener('click', () => closeProject(true));

/* ---------- live lint ---------- */
let lintTimer: ReturnType<typeof setTimeout> | undefined;
editor.onChange(() => {
  syncActiveProjectFile();
  clearTimeout(lintTimer);
  lintTimer = setTimeout(() => {
    if (
      activeProject &&
      (/\.(vh|svh)$/i.test(activeProject.activeFile) ||
        activeProject.activeFile === 'owaveform.json')
    ) {
      editor.setDiagnostics([]);
      return;
    }
    try {
      parse(preprocess(editor.getValue()).source);
      editor.setDiagnostics([]);
    } catch (err) {
      if (err instanceof ParseError && err.location) {
        editor.setDiagnostics([
          {
            line: err.location.start.line,
            column: err.location.start.column,
            endLine: err.location.end.line,
            endColumn: err.location.end.column,
            message: err.message,
          },
        ]);
      }
    }
  }, 300);
});

/* ---------- run ---------- */
function displaySimResult(
  design: ReturnType<typeof elaborate>,
  sim: ReturnType<typeof simulate>,
  cycles: number,
  saveSingleSession: boolean,
  ast?: AstDesign,
  resetDisplayed = false,
): void {
  const targetMhz = syncTargetClockMhz();
  const periodPs = Math.max(100, Math.round(1_000_000 / targetMhz));
  const wasTimingHidden = timingBarEl.hidden;

  let optNetlist: Netlist | null = null;
  let mapped: MappedNetlist | null = null;
  let sta: TimingReport | null = null;
  let extracted: ExtractedTestbenchDut | null = null;
  let synthError: string | null = null;
  try {
    optNetlist = optimize(synthesize(design));
    mapped = techmap(optNetlist);
    sta = analyzeTiming(mapped, { periodPs });
  } catch (e: unknown) {
    synthError = e instanceof SynthError || e instanceof Error ? e.message : String(e);
    if (ast) {
      extracted = extractTestbenchDut(ast, design, sim, { periodPs });
      if (extracted) {
        optNetlist = optimize(synthesize(extracted.dutDesign));
        mapped = extracted.mapped;
        sta = extracted.sta;
      }
    }
  }

  const dutLabel = extracted ? extracted.instName || extracted.moduleName : '';
  const extractedMeta = extracted
    ? { instName: extracted.instName, moduleName: extracted.moduleName }
    : null;
  lastSynth =
    optNetlist && mapped && sta
      ? {
          targetName: dutLabel || design.name,
          extractedFromTestbench: Boolean(extracted),
          optimized: optNetlist,
          mapped,
          sta,
        }
      : null;

  if (sta && mapped) {
    timingBarEl.hidden = false;
    const resParts = [`${sta.resources.luts} LUT4`, `${sta.resources.ffs} FF`];
    if (sta.resources.carries > 0) resParts.push(`${sta.resources.carries} CCU2C`);
    if (sta.resources.muls > 0) resParts.push(`${sta.resources.muls} DSP`);
    if (sta.resources.brams > 0) resParts.push(`${sta.resources.brams} BRAM`);
    const prefix = dutLabel ? `${dutLabel}: ` : '';
    staResourcesEl.className = 'tbChip';
    staResourcesEl.textContent = prefix + resParts.join(' · ');
    staResourcesEl.title =
      (extracted ? `Testbench DUT ${dutLabel} (${extracted.moduleName}) — ` : '') +
      `ECP5 techmap: ${resParts.join(', ')} (${sta.resources.maxLogicLevels} max logic levels)`;

    staFmaxEl.hidden = false;
    if (sta.fmaxMhz !== null) {
      staFmaxEl.textContent = `fmax ${sta.fmaxMhz.toFixed(1)} MHz`;
      staFmaxEl.className = 'tbChip ' + (targetMhz <= sta.fmaxMhz ? 'ok' : 'bad');
    } else {
      staFmaxEl.textContent = `${sta.resources.maxLogicLevels} LUT lvl`;
      staFmaxEl.className = 'tbChip';
    }

    const crit = sta.criticalClockedPath ?? sta.criticalPath;
    if (crit) {
      staCritEl.hidden = false;
      staCritEl.textContent = `crit ${fmtDelay(crit.requiredPeriodPs)} (${crit.startpoint} → ${crit.endpoint})`;
      staCritEl.title = crit.hops
        .map((h) => `${h.label} [${h.kind} @ ${fmtDelay(h.arrivalPs)}]`)
        .join(' → ');
    } else {
      staCritEl.hidden = true;
      staCritEl.textContent = '';
    }

    if (sta.criticalClockedPath) {
      const suSlack = sta.criticalClockedPath.slackPs;
      const hoSlack = sta.worstHold?.slackPs ?? Infinity;
      staSlackEl.hidden = false;
      if (hoSlack < 0) {
        staSlackEl.textContent = `hold ${fmtDelay(hoSlack, true)}`;
        staSlackEl.className = 'tbChip bad';
      } else {
        staSlackEl.textContent = `slack ${fmtDelay(suSlack, true)}`;
        staSlackEl.className = 'tbChip ' + (suSlack >= 0 ? 'ok' : 'bad');
      }
      staSlackEl.title =
        `Setup slack: ${fmtDelay(suSlack, true)} @ ${targetMhz} MHz` +
        (sta.worstHold ? ` · Hold slack: ${fmtDelay(sta.worstHold.slackPs, true)}` : '');
    } else {
      staSlackEl.hidden = true;
      staSlackEl.textContent = '';
    }
  } else if (gateTimingOn) {
    timingBarEl.hidden = false;
    staResourcesEl.className = 'tbChip warn';
    staResourcesEl.textContent =
      'Behavioral / testbench top — select a synthesizable DUT for gate timing';
    staResourcesEl.title = synthError ?? '';
    staFmaxEl.hidden = true;
    staCritEl.hidden = true;
    staSlackEl.hidden = true;
    gateStatsEl.hidden = true;
  } else {
    timingBarEl.hidden = true;
  }

  if (gateTimingOn && mapped && sta) {
    const timed = extracted
      ? simulateExtractedDutTimed(extracted, { periodPs })
      : simulateTimedMapped(mapped, { periodPs, cycles, resetCycles: 2 });
    const sigLookup = extracted ? extracted.dutDesign : design;
    const instPrefix = extracted?.instName ? `${extracted.instName}.` : '';
    const timedSigs: WaveSignal[] = timed.signals.map((s) => {
      const localName =
        instPrefix && s.name.startsWith(instPrefix) ? s.name.slice(instPrefix.length) : s.name;
      return {
        name: s.name,
        width: sigLookup.signals.get(localName)?.width ?? s.width,
        lsb: sigLookup.signals.get(localName)?.lsb,
        isClk: s.isClk,
      };
    });
    lastSim = {
      changes: timed.changes,
      steps: timed.endTimePs + 1,
      output: sim.output,
      endTime: timed.endTimePs,
      finished: false,
    };
    lastTiming = {
      gateTimingOn: true,
      targetMhz,
      periodPs,
      sta,
      timed,
      synthError: null,
      extractedDut: extractedMeta,
    };
    lastCatalogSignals = timedSigs;
    setView(document.body.dataset.view === 'split' ? 'split' : 'wave');
    waveView.setData(
      { changes: timed.changes, steps: timed.endTimePs + 1, timeAxis: 'ps' },
      timedSigs,
      { resetDisplayed },
    );
    if (wasTimingHidden !== timingBarEl.hidden) waveView.resize();

    gateStatsEl.hidden = false;
    const vCount = timed.violations.length;
    if (vCount > 0) {
      const su = timed.violations.filter((v) => v.kind === 'setup').length;
      const ho = vCount - su;
      const parts = [su ? `${su} setup` : '', ho ? `${ho} hold` : ''].filter(Boolean);
      gateStatsEl.textContent = `${timed.glitchTransitions} bounces · ${parts.join(' + ')} viol (X)`;
      gateStatsEl.className = 'tbChip bad';
    } else {
      gateStatsEl.textContent = `${timed.glitchTransitions} bounces · setup/hold OK`;
      gateStatsEl.className = 'tbChip ' + (timed.glitchTransitions > 0 ? 'warn' : 'ok');
    }

    const violLines = timed.violations
      .slice(0, 16)
      .map(
        (v) =>
          `[${v.kind.toUpperCase()} @ ${fmtPs(v.timePs)}] ${v.target} <- ${v.dataBit} (${Math.round(v.observedSkewPs)} ps vs ${v.requiredPs} ps req, slack ${Math.round(v.slackPs)} ps) -> X`,
      );
    if (timed.violations.length > 16) {
      violLines.push(`... and ${timed.violations.length - 16} more timing violations`);
    }
    const lines = [...sim.output, ...violLines];
    if (lines.length) {
      consoleEl.textContent = lines.join('\n');
      consoleEl.insertAdjacentHTML('afterbegin', '<span class="consoleHead">Console</span>');
      consoleEl.className = 'show';
    } else {
      consoleEl.className = '';
      consoleEl.textContent = '';
    }
    const label = dutLabel ? `${design.name} (${dutLabel})` : design.name;
    setStatus(
      vCount > 0
        ? `${label}: gate @ ${targetMhz} MHz — ${vCount} timing violation${vCount === 1 ? '' : 's'} (X injected)`
        : `${label}: gate @ ${targetMhz} MHz, ${timed.glitchTransitions} bounces, setup/hold OK`,
      vCount > 0 ? 'err' : 'ok',
    );
    if (saveSingleSession) autosave();
    return;
  }

  gateStatsEl.hidden = true;
  gateStatsEl.textContent = '';
  lastTiming = {
    gateTimingOn,
    targetMhz,
    periodPs,
    sta,
    timed: null,
    synthError,
    extractedDut: extractedMeta,
  };

  const rest = design.order.filter(
    (n) => n !== sim.clkName && n !== sim.rstName && !sim.inputs.includes(n),
  );
  const names = [sim.clkName, sim.rstName, ...sim.inputs, ...rest].filter((n): n is string =>
    Boolean(n),
  );
  const sigs: WaveSignal[] = names.map((n) => ({
    name: n,
    width: design.signals.get(n)!.width,
    lsb: design.signals.get(n)!.lsb,
    isClk: n === sim.clkName,
  }));
  lastSim = {
    changes: sim.changes,
    steps: sim.steps,
    output: sim.output,
    endTime: sim.endTime,
    finished: sim.finished,
  };
  lastCatalogSignals = sigs;
  setView(document.body.dataset.view === 'split' ? 'split' : 'wave');
  waveView.setData({ changes: sim.changes, steps: sim.steps, timeAxis: 'cycles' }, sigs, {
    resetDisplayed,
  });
  if (wasTimingHidden !== timingBarEl.hidden) waveView.resize();
  if (sim.output.length) {
    consoleEl.textContent = sim.output.join('\n');
    consoleEl.insertAdjacentHTML('afterbegin', '<span class="consoleHead">Console</span>');
    consoleEl.className = 'show';
  } else {
    consoleEl.className = '';
    consoleEl.textContent = '';
  }
  const w = sim.warnings.length ? ' — ' + sim.warnings[0] : '';
  // when $finish ends the run before the CYCLES bound, say so — otherwise a
  // large CYCLES value looks broken when the window stays short
  const span =
    sim.finished && sim.endTime < 2 * cycles ? `$finish @ t=${sim.endTime}` : `${cycles} cyc`;
  setStatus(
    `${design.name}: ${names.length} sigs, ${span}${w}`,
    sim.warnings.length ? 'err' : 'ok',
  );
  if (saveSingleSession) autosave();
}

function runProject(cycles: number, resetDisplayed: boolean): void {
  if (!activeProject) return;
  syncActiveProjectFile();
  errEl.className = '';
  errEl.textContent = '';
  errEl.onclick = null;

  try {
    let manifest: ProjectManifest = activeProject.manifest;
    if (activeProject.hasManifest) {
      const raw = activeProject.files.get('owaveform.json');
      if (raw !== undefined) {
        manifest = parseManifest(raw);
        activeProject.manifest = manifest;
      }
    }
    const effectiveManifest: ProjectManifest = {
      ...manifest,
      top: activeProject.selectedRoot || manifest.top,
    };
    const res = simulateProject(
      { manifest: effectiveManifest, files: activeProject.files },
      { top: effectiveManifest.top, sim: { cycles, resetCycles: 2, maxTime: 2 * cycles } },
    );
    editor.setDiagnostics([]);
    displaySimResult(res.compiled.design, res.sim, cycles, false, res.compiled.ast, resetDisplayed);
  } catch (err: any) {
    lastSim = null;
    lastTiming = null;
    lastSynth = null;
    if (err instanceof ProjectError) {
      const loc = err.file
        ? `${err.file}${err.line ? `:${err.line}${err.column ? `:${err.column}` : ''}` : ''}\n`
        : '';
      errEl.textContent = loc + err.message;
      errEl.className = 'show';
      setView('code');
      setStatus(err.code === 'PARSE_ERROR' ? 'PARSE ERROR' : 'PROJECT ERROR', 'err');
      if (err.file) {
        const targetFile = err.file;
        const targetLine = err.line ?? 1;
        const targetCol = err.column ?? 1;
        if (targetFile === activeProject.activeFile && err.line) {
          editor.setDiagnostics([
            {
              line: targetLine,
              column: targetCol,
              endLine: targetLine,
              endColumn: targetCol + 1,
              message: err.message,
            },
          ]);
        }
        errEl.onclick = () => {
          if (activeProject?.files.has(targetFile) && activeProject.activeFile !== targetFile) {
            selectProjectFile(targetFile);
          }
          editor.focusLine(targetLine, targetCol);
        };
      }
      return;
    }
    errEl.textContent = 'elaboration/simulation error:\n' + err.message;
    errEl.className = 'show';
    setView('code');
    setStatus('SIM ERROR', 'err');
  }
}

/**
 * The longest run the app will start. The kernel does 100,000 cycles of the
 * counter example in under a second and holds about 125 MB of signal changes
 * for it; a million takes 12 s and 1.9 GB, which a browser tab should not be
 * asked for. Raising this needs a more compact change store and a worker.
 */
const MAX_CYCLES = 100_000;

/**
 * What the app itself brought (the demo, a built-in example) opens with its
 * waves drawn, so that a first visitor sees some. A design the user opens still
 * starts empty: it can have thousands of signals, and which to show is theirs.
 */
function showTopSignals(): void {
  if (!lastSim || waveView.getDisplayedSignals().length > 0) return;
  waveView.addTopSignals();
  // on a phone the signal list covers the waves
  if (phone.matches) waveView.setPickerOpen(false);
}

function run(): void {
  const resetDisplayed = resetDisplayedOnNextRun;
  resetDisplayedOnNextRun = false;
  const field = document.getElementById('cycles') as HTMLInputElement;
  const cycles = Math.max(1, Math.min(MAX_CYCLES, parseInt(field.value, 10) || 96));
  // the field shows what will run, not what was typed past the limit
  if (field.value !== '' && Number(field.value) !== cycles) field.value = String(cycles);
  if (activeProject) {
    runProject(cycles, resetDisplayed);
    return;
  }

  errEl.className = '';
  errEl.textContent = '';
  errEl.onclick = null;
  let ast;
  try {
    // single-file mode: `include resolves to nothing unless opened as a project
    const pre = preprocess(editor.getValue());
    ast = parse(pre.source);
    editor.setDiagnostics([]);
  } catch (err: any) {
    lastSim = null;
    lastTiming = null;
    lastSynth = null;
    const loc = err.location
      ? ` (line ${err.location.start.line}, col ${err.location.start.column})`
      : '';
    errEl.textContent = 'parse error' + loc + '\n' + err.message;
    errEl.className = 'show';
    setView('code'); // where the error is
    setStatus('PARSE ERROR', 'err');
    if (err.location) {
      editor.setDiagnostics([
        {
          line: err.location.start.line,
          column: err.location.start.column,
          endLine: err.location.end.line,
          endColumn: err.location.end.column,
          message: err.message,
        },
      ]);
      errEl.onclick = () => editor.focusLine(err.location.start.line, err.location.start.column);
    }
    return;
  }
  try {
    const design = elaborate(ast);
    // maxTime makes CYCLES bound testbench-mode runs too (one cycle = two time
    // units, matching auto mode); $finish still ends the run earlier
    const sim = simulate(design, { cycles, resetCycles: 2, maxTime: 2 * cycles });
    displaySimResult(design, sim, cycles, true, ast, resetDisplayed);
  } catch (err: any) {
    lastSim = null;
    lastTiming = null;
    lastSynth = null;
    errEl.textContent = 'elaboration/simulation error:\n' + err.message;
    errEl.className = 'show';
    setView('code');
    setStatus('SIM ERROR', 'err');
  }
}

document.getElementById('run')!.addEventListener('click', run);
document.getElementById('fit')!.addEventListener('click', () => waveView.fit());
const cyclesEl = document.getElementById('cycles') as HTMLInputElement;
cyclesEl.max = String(MAX_CYCLES);
cyclesEl.addEventListener('change', () => run());
cyclesEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    setMenu(false);
    run();
  }
});
gateModeBtn.addEventListener('click', () => {
  setGateModeUi(!gateTimingOn);
  run();
});
timingMhzEl.addEventListener('change', () => {
  syncTargetClockMhz(timingMhzEl.value);
  run();
});
timingMhzEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    syncTargetClockMhz(timingMhzEl.value);
    run();
  }
});
clockMhzEl.addEventListener('change', () => {
  syncTargetClockMhz(clockMhzEl.value);
  run();
});
clockMhzEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    syncTargetClockMhz(clockMhzEl.value);
    setMenu(false);
    run();
  }
});

/* ---------- examples gallery ---------- */
const examplesEl = document.getElementById('examples') as HTMLSelectElement;
examplesEl.innerHTML =
  '<option value="">Choose an example…</option>' +
  EXAMPLES.map((e, i) => `<option value="${i}">${e.name}</option>`).join('');
// The menu lists the examples as items; the select stays as the one place
// that loads one, so a click here goes through its change handler.
const exampleListEl = document.getElementById('exampleList')!;
EXAMPLES.forEach((e, i) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'menuItem';
  b.setAttribute('role', 'menuitem');
  const title = document.createElement('span');
  title.className = 'miTitle';
  title.textContent = e.name;
  b.append(title);
  b.addEventListener('click', () => {
    examplesEl.value = String(i);
    examplesEl.dispatchEvent(new Event('change'));
  });
  exampleListEl.append(b);
});
examplesEl.addEventListener('change', () => {
  const ex = EXAMPLES[Number(examplesEl.value)];
  if (!ex) return;
  setImportMenu(false);
  closeProject(false);
  editor.setValue(ex.source);
  resetDisplayedOnNextRun = true;
  run();
  showTopSignals();
  examplesEl.value = '';
});

/* ---------- sessions (sidecar JSON + localStorage autosave) ---------- */
interface SessionFile {
  owaveform: 1;
  source: string;
  /** the Max cycles the run was made with; absent in sessions saved before it was kept */
  cycles?: number;
  session: WaveSession;
}

function sessionSnapshot(): SessionFile {
  return {
    owaveform: 1,
    source: editor.getValue(),
    cycles: Number(cyclesEl.value),
    session: waveView.getSession(),
  };
}

function restoreCycles(s: SessionFile): void {
  if (Number.isInteger(s.cycles)) cyclesEl.value = String(s.cycles); // run() clamps it
}

function autosave(): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(sessionSnapshot()));
  } catch {
    /* storage full/blocked: fine */
  }
}

// persist marker/radix/color/collapse changes, debounced
let sessionTimer: ReturnType<typeof setTimeout> | undefined;
waveView.onSessionChange = () => {
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(autosave, 400);
};

function restoreSession(s: SessionFile): void {
  closeProject(false);
  editor.setValue(s.source);
  resetDisplayedOnNextRun = true;
  restoreCycles(s);
  run();
  waveView.setSession(s.session);
}

document.getElementById('saveSession')!.addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(sessionSnapshot(), null, 2)], {
    type: 'application/json',
  });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'design.owave.json';
  a.click();
  URL.revokeObjectURL(a.href);
  setStatus('session saved', 'ok');
});

function exportSynthesized(kind: 'verilog' | 'json'): void {
  if (!lastSynth) {
    setStatus('current top module is not synthesizable', 'err');
    return;
  }
  const safe = (lastSynth.targetName || 'design').replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (kind === 'verilog') {
    downloadTextFile(`${safe}.synth.v`, emitVerilog(lastSynth.optimized), 'text/plain');
    setStatus(`exported ${safe}.synth.v`, 'ok');
  } else {
    downloadTextFile(`${safe}.ecp5.json`, emitMappedJson(lastSynth.mapped), 'application/json');
    setStatus(`exported ${safe}.ecp5.json`, 'ok');
  }
}

document
  .getElementById('exportVerilog')
  ?.addEventListener('click', () => exportSynthesized('verilog'));
document.getElementById('exportJson')?.addEventListener('click', () => exportSynthesized('json'));

/* ---------- share URL or downloadable project bundle ---------- */
interface ShareProjectResult {
  mode: 'url' | 'bundle';
  bundle: ProjectBundle;
  urlLength: number;
  limit: number;
  url?: string;
  fileName?: string;
  json?: string;
}

function buildProjectShare(): ShareProjectResult {
  if (!activeProject) {
    throw new Error('no active project to share');
  }
  syncActiveProjectFile();
  const effectiveManifest: ProjectManifest = {
    ...activeProject.manifest,
    top: activeProject.selectedRoot || activeProject.manifest.top,
  };
  const { bundle } = createProjectBundle(
    { manifest: effectiveManifest, files: activeProject.files },
    { top: effectiveManifest.top, name: activeProject.name },
  );
  const json = JSON.stringify(bundle, null, 2);
  const compactJson = JSON.stringify(bundle);
  const base = `${location.origin}${location.pathname}`;
  const url = `${base}#proj=${compressToEncodedURIComponent(compactJson)}`;
  const safeName = (activeProject.name || effectiveManifest.top || 'project').replace(
    /[^a-zA-Z0-9._-]+/g,
    '-',
  );
  const fileName = `${safeName}.owave-project.json`;
  if (url.length <= MAX_SHARE_URL_CHARS) {
    return { mode: 'url', bundle, url, urlLength: url.length, limit: MAX_SHARE_URL_CHARS };
  }
  return {
    mode: 'bundle',
    bundle,
    fileName,
    json,
    urlLength: url.length,
    limit: MAX_SHARE_URL_CHARS,
  };
}

function downloadTextFile(fileName: string, content: string, mime = 'application/json'): void {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(a.href);
}

document.getElementById('share')!.addEventListener('click', () => {
  if (activeProject) {
    try {
      const res = buildProjectShare();
      const fileCount = Object.keys(res.bundle.files).length;
      if (res.mode === 'url' && res.url) {
        const done = () =>
          setStatus(
            `project link copied (${fileCount} files, ${res.urlLength}/${res.limit} chars)`,
            'ok',
          );
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(res.url).then(done, done);
        else {
          history.replaceState(null, '', res.url);
          done();
        }
      } else if (res.fileName && res.json) {
        downloadTextFile(res.fileName, res.json);
        setStatus(
          `exceeds ${res.limit}-char URL limit (${res.urlLength} chars) — downloaded ${res.fileName} (${fileCount} files)`,
          'ok',
        );
      }
    } catch (err) {
      showLoadError(err);
    }
    return;
  }
  const src = editor.getValue();
  const url = `${location.origin}${location.pathname}#src=${compressToEncodedURIComponent(src)}`;
  if (url.length > MAX_SHARE_URL_CHARS) {
    setStatus(
      `source exceeds ${MAX_SHARE_URL_CHARS}-char URL limit (${url.length} chars) — use SAVE instead`,
      'err',
    );
    return;
  }
  const done = () => setStatus('share URL copied to clipboard', 'ok');
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(done, done);
  else {
    history.replaceState(null, '', url);
    done();
  }
});

/* ---------- open VCD, session, Verilog, folder, or ZIP ---------- */
function showLoadError(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  errEl.textContent = msg;
  errEl.className = 'show';
  setView('code');
  setStatus('LOAD ERROR', 'err');
}

function displayVcd(name: string, doc: VcdDoc): void {
  errEl.className = '';
  errEl.textContent = '';
  consoleEl.className = '';
  consoleEl.textContent = '';
  timingBarEl.hidden = true;
  lastTiming = null;
  lastSynth = null;
  if (doc.vars.length === 0) {
    errEl.textContent = `no $var declarations found in ${name}`;
    errEl.className = 'show';
    setView('code');
    setStatus('VCD ERROR', 'err');
    return;
  }
  const sigs: WaveSignal[] = doc.vars.map((v) => ({
    name: v.path,
    width: v.width,
    isClk: /(^|[._])(clk|clock)$/i.test(v.name),
  }));
  lastCatalogSignals = sigs;
  setView('wave');
  waveView.setData({ changes: doc.changes, steps: doc.endTime + 1, timeAxis: 'time' }, sigs, {
    resetDisplayed: true,
  });
  const ts = doc.timescale ? ` @ ${doc.timescale.value}${doc.timescale.unit}` : '';
  const notes: string[] = [];
  if (doc.sawXZ.size) notes.push(`${doc.sawXZ.size} sigs had x/z (read as 0)`);
  if (doc.truncated.size) notes.push(`${doc.truncated.size} sigs wider than 32 bits (truncated)`);
  if (doc.warnings.length) notes.push(doc.warnings[0]);
  setStatus(
    `${name}: ${sigs.length} sigs, ${doc.endTime} ticks${ts}${notes.length ? ' — ' + notes.join('; ') : ''}`,
    notes.length ? 'err' : 'ok',
  );
}

async function openFile(file: File): Promise<void> {
  if (/\.zip$/i.test(file.name)) {
    try {
      setStatus(`opening ${file.name}…`);
      openLoadedProject(await loadProjectFromZip(await file.arrayBuffer(), file.name));
    } catch (err) {
      showLoadError(err);
    }
    return;
  }
  if (/\.(v|sv|vh|svh)$/i.test(file.name)) {
    try {
      closeProject(false);
      editor.setValue(await file.text());
      resetDisplayedOnNextRun = true;
      run();
    } catch (err) {
      showLoadError(err);
    }
    return;
  }
  if (file.name.endsWith('.json')) {
    try {
      const parsed = JSON.parse(await file.text()) as Record<string, unknown>;
      if (parsed && parsed.owaveformBundle === 1) {
        openBundlePayload(parsed);
        return;
      }
      const s = parsed as unknown as SessionFile;
      if (s.owaveform !== 1 || typeof s.source !== 'string') {
        throw new Error('not an owaveform session or project bundle');
      }
      restoreSession(s);
      setStatus(`session ${file.name} restored`, 'ok');
    } catch (err: any) {
      setStatus(`could not load ${file.name}: ${err.message}`, 'err');
    }
    return;
  }
  setStatus(`reading ${file.name}…`);
  const parser = new VcdParser();
  const stream = (file as { stream?: () => ReadableStream<Uint8Array> }).stream?.();
  if (stream) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
  } else {
    parser.push(await file.text());
  }
  displayVcd(file.name, parser.end());
}

async function openFiles(files: FileList | File[]): Promise<void> {
  const arr = Array.from(files);
  if (arr.length === 0) return;
  if (arr.length === 1) {
    await openFile(arr[0]);
    return;
  }
  try {
    openLoadedProject(await loadProjectFromFileList(arr));
  } catch (err) {
    showLoadError(err);
  }
}

const vcdInput = document.getElementById('vcdFile') as HTMLInputElement;
document.getElementById('openVcd')!.addEventListener('click', () => vcdInput.click());
vcdInput.addEventListener('change', () => {
  if (vcdInput.files?.length) void openFiles(vcdInput.files);
  vcdInput.value = '';
});

const openFolderBtn = document.getElementById('openFolder')!;
const folderInput = document.getElementById('folderInput') as HTMLInputElement;
openFolderBtn.addEventListener('click', () => {
  const picker = (window as unknown as { showDirectoryPicker?: () => Promise<any> })
    .showDirectoryPicker;
  if (typeof picker === 'function' && window.isSecureContext) {
    picker()
      .then((dirHandle) => loadProjectFromDirectoryHandle(dirHandle))
      .then((proj) => openLoadedProject(proj))
      .catch((err: any) => {
        if (err?.name === 'AbortError') return;
        if (err?.name === 'SecurityError' || err?.name === 'NotAllowedError') {
          folderInput.click();
          return;
        }
        showLoadError(err);
      });
    return;
  }
  folderInput.click();
});
folderInput.addEventListener('change', () => {
  if (!folderInput.files?.length) return;
  loadProjectFromFileList(folderInput.files)
    .then((proj) => openLoadedProject(proj))
    .catch((err) => showLoadError(err));
  folderInput.value = '';
});

const mainEl = document.querySelector('main')!;
mainEl.addEventListener('dragover', (e) => e.preventDefault());
mainEl.addEventListener('drop', (e) => {
  e.preventDefault();
  const dt = e.dataTransfer;
  if (!dt) return;
  void (async () => {
    try {
      const folderProj = await loadProjectFromDataTransfer(dt);
      if (folderProj) {
        openLoadedProject(folderProj);
        return;
      }
      if (dt.files?.length) {
        await openFiles(dt.files);
      }
    } catch (err) {
      showLoadError(err);
    }
  })();
});

/* ---------- test hooks (jsdom cannot drive file inputs or CM) ---------- */
const hooks = window as unknown as Record<string, unknown>;
hooks.__owaveformOpenVcdText = (name: string, text: string) => {
  const p = new VcdParser();
  p.push(text);
  displayVcd(name, p.end());
};
hooks.__owaveformSetSource = (text: string) => editor.setValue(text);
hooks.__owaveformGetSource = () => editor.getValue();
hooks.__owaveformOpenProjectFiles = (files: Record<string, string>, name?: string) => {
  openLoadedProject(buildLoadedProject(new Map(Object.entries(files)), name));
};
hooks.__owaveformOpenZip = async (data: ArrayBuffer | Uint8Array, name?: string) => {
  openLoadedProject(await loadProjectFromZip(data, name));
};
hooks.__owaveformGetLastSim = () => lastSim;
hooks.__owaveformGetLastTiming = () => lastTiming;
hooks.__owaveformGetLastSynth = () =>
  lastSynth
    ? {
        ...lastSynth,
        verilog: emitVerilog(lastSynth.optimized),
        mappedVerilog: emitMappedVerilog(lastSynth.mapped) + '\n' + MAPPED_PRIMITIVES,
        mappedJson: emitMappedJson(lastSynth.mapped),
      }
    : null;
hooks.__owaveformWaveView = waveView;
hooks.__owaveformAddSignals = (names: string[]) => waveView.addSignals(names);
hooks.__owaveformRemoveSignals = (names: string[]) => waveView.removeSignals(names);
hooks.__owaveformClearSignals = () => waveView.clearSignals();
hooks.__owaveformSetGateTiming = (on: boolean, mhz?: number) => {
  if (mhz !== undefined) syncTargetClockMhz(mhz);
  setGateModeUi(on);
  run();
};
hooks.__owaveformShareProject = () => buildProjectShare();
hooks.__owaveformOpenBundleJson = (text: string) => openBundlePayload(text);

/* ---------- WebHID FPGA board programmer & JTAGG logic analyzer ---------- */
let activeJtag: CmsisDapJtag | null = null;
let activeBoardInfo: FpgaBoardInfo | null = null;
let lastGeneratedLaSignals: LaSignalSpec[] | null = null;

const boardSummaryEl = document.getElementById('boardSummary')!;
const boardConnectTitleEl = document.getElementById('boardConnectTitle')!;
const sramBitFileEl = document.getElementById('sramBitFile') as HTMLInputElement;
const spiBitFileEl = document.getElementById('spiBitFile') as HTMLInputElement;
const laDepthEl = document.getElementById('laDepth') as HTMLInputElement;

function getSelectedLaDepth(): number {
  const n = parseInt(laDepthEl?.value ?? '64', 10);
  const clamped = Math.max(4, Math.min(1024, Number.isFinite(n) && n > 0 ? n : 64));
  if (laDepthEl) laDepthEl.value = String(clamped);
  return clamped;
}

function activeLaSignalsFromView(): LaSignalSpec[] {
  if (lastGeneratedLaSignals && lastGeneratedLaSignals.length > 0) {
    return lastGeneratedLaSignals;
  }
  const displayed = waveView.getSession().displayed ?? [];
  const byName = new Map(lastCatalogSignals.map((s) => [s.name, s]));
  const picked: LaSignalSpec[] = [];
  for (const nm of displayed) {
    const meta = byName.get(nm);
    if (meta && !meta.isClk) {
      picked.push({ name: meta.name, width: meta.width, lsb: meta.lsb });
    }
  }
  if (picked.length > 0) return picked;
  return lastCatalogSignals
    .filter((s) => !s.isClk)
    .slice(0, 12)
    .map((s) => ({ name: s.name, width: s.width, lsb: s.lsb }));
}

function renderBoardSummary(): void {
  if (!activeBoardInfo) {
    boardSummaryEl.textContent = 'Not connected — plug in iCESugar-Pro USB-C';
    boardConnectTitleEl.textContent = 'Connect FPGA (WebHID)…';
    return;
  }
  const st = activeBoardInfo.status;
  const flags = [
    `DONE=${st.done ? 1 : 0}`,
    st.fail ? 'FAIL=1' : '',
    st.cfgCheckError ? `CRC_ERR=${st.cfgCheckError}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const flashNote = activeBoardInfo.flashName ? ` · ${activeBoardInfo.flashName}` : '';
  boardSummaryEl.textContent = `${activeBoardInfo.boardName} · ${activeBoardInfo.deviceName}${flashNote} · ${flags}`;
  boardConnectTitleEl.textContent = 'Reconnect / Refresh Status…';
}

async function connectFpgaWithTransport(transport?: HidTransport): Promise<FpgaBoardInfo> {
  if (activeJtag) {
    await activeJtag.disconnect().catch(() => {});
    await activeJtag.transport.close().catch(() => {});
    activeJtag = null;
    activeBoardInfo = null;
  }
  const tr = transport ?? (await WebHidTransport.request());
  const jtag = new CmsisDapJtag(tr);
  const info = await probeFpgaBoard(jtag);
  activeJtag = jtag;
  activeBoardInfo = info;
  renderBoardSummary();
  setStatus(
    `${info.boardName}: ${info.deviceName} (0x${info.idcode.toString(16).padStart(8, '0')}) — DONE=${info.status.done ? 1 : 0}`,
    info.status.fail || info.status.cfgCheckError !== 0 ? 'err' : 'ok',
  );
  return info;
}

async function ensureBoardConnected(): Promise<CmsisDapJtag> {
  if (!activeJtag) {
    await connectFpgaWithTransport();
  }
  return activeJtag!;
}

async function loadBitstreamToSram(bytes: Uint8Array, label: string): Promise<void> {
  const jtag = await ensureBoardConnected();
  setStatus(`loading ${label} (${(bytes.length / 1024).toFixed(1)} KB) into ECP5 SRAM…`);
  const { status } = await programEcp5Sram(jtag, bytes, (sent, tot) => {
    const pct = Math.round((100 * sent) / Math.max(1, tot));
    setStatus(`loading ${label} into ECP5 SRAM (${pct}%)…`);
  });
  if (activeBoardInfo) {
    activeBoardInfo = { ...activeBoardInfo, status };
    renderBoardSummary();
  }
  setStatus(`${label} loaded into ECP5 SRAM (DONE=${status.done ? 1 : 0})`, 'ok');
}

async function flashBitstreamToSpi(
  bytes: Uint8Array,
  label: string,
  skipConfirm = false,
): Promise<boolean> {
  const jtag = await ensureBoardConnected();
  if (!activeBoardInfo?.isIcelink) {
    throw new Error('Persistent 4 KB sector SPI flash requires an iCELink probe (0x1d50:0x602b)');
  }
  if (!skipConfirm) {
    const kb = (bytes.length / 1024).toFixed(1);
    const ok = window.confirm(
      `Write ${label} (${kb} KB) persistently to ${activeBoardInfo.flashName ?? 'SPI NOR flash'} at 0x00000000?`,
    );
    if (!ok) {
      setStatus('SPI flash cancelled', '');
      return false;
    }
  }
  setStatus(`flashing ${label} to SPI NOR flash…`);
  const { sectorsWritten } = await programIcelinkSpiFlash(
    jtag.transport,
    bytes,
    0,
    (written, tot) => {
      const pct = Math.round((100 * written) / Math.max(1, tot));
      setStatus(`flashing ${label} to SPI NOR (${pct}%)…`);
    },
  );
  setStatus(`${label} flashed (${sectorsWritten} x 4 KB sectors written to SPI NOR)`, 'ok');
  return true;
}

function openHardwareVcdAndSelectAll(label: string, vcdText: string): VcdDoc {
  const parser = new VcdParser();
  parser.push(vcdText);
  const doc = parser.end();
  displayVcd(label, doc);
  waveView.addSignals(doc.vars.map((v) => v.path));
  return doc;
}

interface VcdUrlSpec {
  url: string;
  signed: string[];
}

function parseVcdUrlParams(search: string, hash: string): VcdUrlSpec | null {
  const hashBody = hash.startsWith('#') ? hash.slice(1) : hash;
  const hashParams =
    hashBody.startsWith('vcd=') || hashBody.includes('&vcd=')
      ? new URLSearchParams(hashBody)
      : null;
  const searchParams = search ? new URLSearchParams(search) : null;
  const rawUrl = hashParams?.get('vcd') ?? searchParams?.get('vcd');
  if (rawUrl === null || rawUrl === undefined) return null;
  const signedRaw = [
    ...(searchParams?.getAll('signed') ?? []),
    ...(hashParams?.getAll('signed') ?? []),
  ];
  const signed = signedRaw
    .flatMap((s) => s.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  return { url: rawUrl.trim(), signed };
}

function validateRemoteVcdUrl(rawUrl: string): URL {
  if (!rawUrl) {
    throw new Error('empty ?vcd= URL parameter');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`invalid ?vcd= URL: ${rawUrl}`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]');
  if (!isHttps && !isLocalHttp) {
    throw new Error(
      `blocked ?vcd= URL scheme "${parsed.protocol}" (only https:// or http://localhost allowed)`,
    );
  }
  return parsed;
}

function deriveVcdLabelFromUrl(parsed: URL): string {
  const segs = parsed.pathname.split('/').filter(Boolean);
  const last = segs.length > 0 ? decodeURIComponent(segs[segs.length - 1]) : '';
  const clean = last.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return clean || 'remote.vcd';
}

function applySignedRadixes(doc: VcdDoc, signedTargets: readonly string[]): void {
  const radix: Record<string, 'signed'> = {};
  for (const v of doc.vars) {
    if (v.width <= 1) continue;
    const leaf = v.name;
    const matchesExplicit = signedTargets.some(
      (t) => t === v.path || t === leaf || v.path.endsWith(`.${t}`),
    );
    const matchesHeuristic = signedTargets.length === 0 && /(^|_)(energy|err|delta)$/i.test(leaf);
    if (matchesExplicit || matchesHeuristic) {
      radix[v.path] = 'signed';
    }
  }
  if (Object.keys(radix).length > 0) {
    const cur = waveView.getSession();
    waveView.setSession({ radix: { ...cur.radix, ...radix } });
  }
}

async function loadRemoteVcd(spec: VcdUrlSpec): Promise<void> {
  try {
    const parsed = validateRemoteVcdUrl(spec.url);
    const label = deriveVcdLabelFromUrl(parsed);
    setStatus(`loading ${label}…`);
    const res = await fetch(parsed.toString());
    if (!res.ok) {
      throw new Error(`failed to fetch ${label} (HTTP ${res.status})`);
    }
    const vcdText = await res.text();
    closeProject(false);
    const doc = openHardwareVcdAndSelectAll(label, vcdText);
    if (doc.vars.length > 0) {
      applySignedRadixes(doc, spec.signed);
      waveView.fit();
      setStatus(`loaded ${label} (${doc.vars.length} sigs, ${doc.endTime} ticks)`, 'ok');
    }
  } catch (err) {
    showLoadError(err);
  }
}

document.getElementById('boardConnect')?.addEventListener('click', () => {
  void connectFpgaWithTransport().catch(showLoadError);
});

document.getElementById('boardLoadSram')?.addEventListener('click', () => {
  sramBitFileEl.value = '';
  sramBitFileEl.click();
});

sramBitFileEl?.addEventListener('change', () => {
  const f = sramBitFileEl.files?.[0];
  if (!f) return;
  void (async () => {
    try {
      await loadBitstreamToSram(new Uint8Array(await f.arrayBuffer()), f.name);
    } catch (err) {
      showLoadError(err);
    }
  })();
});

document.getElementById('boardFlashSpi')?.addEventListener('click', () => {
  spiBitFileEl.value = '';
  spiBitFileEl.click();
});

spiBitFileEl?.addEventListener('change', () => {
  const f = spiBitFileEl.files?.[0];
  if (!f) return;
  void (async () => {
    try {
      await flashBitstreamToSpi(new Uint8Array(await f.arrayBuffer()), f.name, false);
    } catch (err) {
      showLoadError(err);
    }
  })();
});

document.getElementById('boardGenLa')?.addEventListener('click', () => {
  try {
    const sigs = activeLaSignalsFromView();
    const depth = getSelectedLaDepth();
    const gen = generateJtagLaVerilog({ signals: sigs, depth });
    lastGeneratedLaSignals = gen.signals;
    downloadTextFile('owave_jtag_la.v', gen.verilog, 'text/plain');
    consoleEl.textContent =
      `// Instantiate inside your top module to probe ${gen.signals.length} signals (${gen.depth} cycles) over JTAG ER1:\n` +
      gen.instantiationTemplate;
    consoleEl.insertAdjacentHTML('afterbegin', '<span class="consoleHead">JTAGG Probe</span>');
    consoleEl.className = 'show';
    setStatus(
      `exported owave_jtag_la.v (${gen.signals.length} sigs x ${gen.depth} cyc = ${gen.totalShiftBits} JTAG bits)`,
      'ok',
    );
  } catch (err) {
    showLoadError(err);
  }
});

document.getElementById('boardCaptureLa')?.addEventListener('click', () => {
  void (async () => {
    try {
      const jtag = await ensureBoardConnected();
      const sigs = activeLaSignalsFromView();
      const depth = getSelectedLaDepth();
      setStatus(`capturing ${depth}-cycle OWLA JTAGG trace…`);
      const res = await captureOwlaTraceToVcd(jtag, sigs, depth, { prefix: 'silicon' });
      openHardwareVcdAndSelectAll('owla-jtag.vcd', res.vcd);
      setStatus(
        `silicon OWLA capture: ${sigs.length} sigs, ${res.depth} cycles (triggered=${res.capturedDone ? 'yes' : 'armed'})`,
        'ok',
      );
    } catch (err) {
      showLoadError(err);
    }
  })();
});

document.getElementById('boardPollEr1')?.addEventListener('click', () => {
  void (async () => {
    try {
      const jtag = await ensureBoardConnected();
      setStatus('polling 32 live JTAG ER1 snapshots…');
      const res = await pollEr1RegisterToVcd(jtag, undefined, { samples: 32, intervalMs: 12 });
      openHardwareVcdAndSelectAll('er1-live.vcd', res.vcd);
      setStatus(`live ER1 poll: 32 snapshots (latest=${res.lastSnapshotHex.slice(0, 18)}…)`, 'ok');
    } catch (err) {
      showLoadError(err);
    }
  })();
});

hooks.__owaveformConnectMockHid = (transport: HidTransport) => connectFpgaWithTransport(transport);
hooks.__owaveformLoadSramBytes = (bytes: Uint8Array, label = 'test.bit') =>
  loadBitstreamToSram(bytes, label);
hooks.__owaveformFlashSpiBytes = (bytes: Uint8Array, label = 'test.bit', skipConfirm = false) =>
  flashBitstreamToSpi(bytes, label, skipConfirm);
hooks.__owaveformGetBoardInfo = () => activeBoardInfo;
hooks.__owaveformLoadRemoteVcd = (url: string, signed: string[] = []) =>
  loadRemoteVcd({ url, signed });

/* ---------- pane resize ---------- */
const dragbar = document.getElementById('dragbar')!,
  editorPane = document.getElementById('editorPane')!;
let resizing = false;
dragbar.addEventListener('pointerdown', (e) => {
  resizing = true;
  dragbar.classList.add('dragging');
  dragbar.setPointerCapture(e.pointerId);
  document.body.style.userSelect = 'none';
  e.preventDefault();
});
dragbar.addEventListener('pointerup', (e) => {
  resizing = false;
  dragbar.classList.remove('dragging');
  dragbar.releasePointerCapture(e.pointerId);
  document.body.style.userSelect = '';
});
dragbar.addEventListener('pointermove', (e) => {
  if (!resizing) return;
  editorPane.style.width = Math.max(260, Math.min(window.innerWidth * 0.6, e.clientX)) + 'px';
  waveView.resize();
});
phone.addEventListener?.('change', () => {
  if (!phone.matches) setFocus(false);
  if (phone.matches && document.body.dataset.view === 'split') setView('wave');
  waveView.stretchLanes = phone.matches;
  waveView.resize();
});
window.addEventListener('resize', () => waveView.resize());

/* ---------- PWA (offline shell) ---------- */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

/* ---------- boot ---------- */
const bootVcdSpec = parseVcdUrlParams(location.search, location.hash);
const bootProjMatch = location.hash.match(/^#proj=(.+)$/);
if (bootVcdSpec) {
  void loadRemoteVcd(bootVcdSpec);
} else if (bootProjMatch) {
  const raw = decompressFromEncodedURIComponent(bootProjMatch[1]);
  if (raw) {
    openBundlePayload(raw);
  } else {
    showLoadError(new Error('invalid or corrupted #proj= share link'));
  }
} else {
  // capture the saved session BEFORE run() — run()'s autosave overwrites it
  let bootSession: SessionFile | null = null;
  try {
    const saved = localStorage.getItem(SESSION_KEY);
    if (saved && !location.hash.startsWith('#src=')) bootSession = JSON.parse(saved) as SessionFile;
  } catch {
    /* ignore */
  }
  if (bootSession && bootSession.source === editor.getValue()) restoreCycles(bootSession);
  run();
  // restore viewer session state (order, radices, markers, zoom) after first run
  if (bootSession?.session && bootSession.source === editor.getValue()) {
    waveView.setSession(bootSession.session);
    autosave();
  }
  if (editor.getValue() === DEMO) showTopSignals();
}
