import './style.css';
import { parse, preprocess, SyntaxError as ParseError } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { WaveView, type WaveSession, type WaveSignal } from '@owaveform/wave-view';
import { VcdParser, type VcdDoc } from '@owaveform/vcd';
import { compressToEncodedURIComponent, decompressFromEncodedURIComponent } from 'lz-string';
import { createEditor } from './editor.js';
import { EXAMPLES } from './examples.js';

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

const waveView = new WaveView(document.getElementById('wavePane')!);

const errEl = document.getElementById('parseErr')!,
  consoleEl = document.getElementById('console')!,
  statusEl = document.getElementById('status')!;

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
  const m = location.hash.match(/^#src=(.+)$/);
  if (!m) return;
  const src = decompressFromEncodedURIComponent(m[1]);
  if (!src) return;
  editor.setValue(src);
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
  menuBtn = document.getElementById('menuBtn')!;

function setMenu(open: boolean): void {
  moreEl.classList.toggle('open', open);
  menuBtn.setAttribute('aria-expanded', String(open));
}

/** Which pane fills a phone's screen. Wide screens show both regardless. */
function setView(view: 'wave' | 'code'): void {
  document.body.dataset.view = view;
  document
    .querySelectorAll('#tabs button')
    .forEach((b) =>
      b.setAttribute('aria-pressed', String((b as HTMLElement).dataset.view === view)),
    );
  if (view === 'code') setFocus(false);
  waveView.resize();
}

/** Nothing on the screen but the waveform. */
function setFocus(on: boolean): void {
  if (on === document.body.classList.contains('focus')) return;
  document.body.classList.toggle('focus', on);
  setMenu(false);
  waveView.setFocus(on);
  // hides the browser's own bars where that is allowed (not on an iPhone)
  if (on) document.documentElement.requestFullscreen?.().catch(() => {});
  else if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

document
  .querySelectorAll('#tabs button')
  .forEach((b) =>
    b.addEventListener('click', () => setView((b as HTMLElement).dataset.view as 'wave' | 'code')),
  );
menuBtn.addEventListener('click', () => setMenu(!moreEl.classList.contains('open')));
// a menu that did its job, or was tapped away from, closes
moreEl.addEventListener('click', (e) => {
  if ((e.target as HTMLElement).closest('button')) setMenu(false);
});
moreEl.addEventListener('change', () => setMenu(false));
document.addEventListener('pointerdown', (e) => {
  if (!(e.target as HTMLElement).closest('header')) setMenu(false);
});
waveView.onFocusToggle = () => setFocus(!document.body.classList.contains('focus'));
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) setFocus(false); // left with the system's back gesture
});

/* ---------- live lint ---------- */
let lintTimer: ReturnType<typeof setTimeout> | undefined;
editor.onChange(() => {
  clearTimeout(lintTimer);
  lintTimer = setTimeout(() => {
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
function run(): void {
  errEl.className = '';
  errEl.textContent = '';
  let ast;
  try {
    // \`include resolves to nothing in the browser: paste all files into the
    // buffer — their \`defines apply globally (preprocess keeps line numbers)
    const pre = preprocess(editor.getValue());
    ast = parse(pre.source);
    editor.setDiagnostics([]);
  } catch (err: any) {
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
    const cycles = Math.max(
      1,
      Math.min(
        4000,
        parseInt((document.getElementById('cycles') as HTMLInputElement).value, 10) || 96,
      ),
    );
    // maxTime makes CYCLES bound testbench-mode runs too (one cycle = two time
    // units, matching auto mode); $finish still ends the run earlier
    const sim = simulate(design, { cycles, resetCycles: 2, maxTime: 2 * cycles });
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
    setView('wave');
    waveView.setData({ changes: sim.changes, steps: sim.steps, timeAxis: 'cycles' }, sigs);
    if (sim.output.length) {
      consoleEl.textContent = sim.output.join('\n');
      consoleEl.insertAdjacentHTML('afterbegin', '<span class="consoleHead">CONSOLE</span>');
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
    autosave();
  } catch (err: any) {
    errEl.textContent = 'elaboration/simulation error:\n' + err.message;
    errEl.className = 'show';
    setView('code');
    setStatus('SIM ERROR', 'err');
  }
}

document.getElementById('run')!.addEventListener('click', run);
document.getElementById('fit')!.addEventListener('click', () => waveView.fit());

/* ---------- examples gallery ---------- */
const examplesEl = document.getElementById('examples') as HTMLSelectElement;
examplesEl.innerHTML =
  '<option value="">load…</option>' +
  EXAMPLES.map((e, i) => `<option value="${i}">${e.name}</option>`).join('');
examplesEl.addEventListener('change', () => {
  const ex = EXAMPLES[Number(examplesEl.value)];
  if (!ex) return;
  editor.setValue(ex.source);
  run();
  examplesEl.value = '';
});

/* ---------- sessions (sidecar JSON + localStorage autosave) ---------- */
interface SessionFile {
  owaveform: 1;
  source: string;
  session: WaveSession;
}

function sessionSnapshot(): SessionFile {
  return { owaveform: 1, source: editor.getValue(), session: waveView.getSession() };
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
  editor.setValue(s.source);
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

/* ---------- share URL ---------- */
document.getElementById('share')!.addEventListener('click', () => {
  const src = editor.getValue();
  if (src.length > 30_000) {
    setStatus('source too large to share via URL (~30 KB max)', 'err');
    return;
  }
  const url = `${location.origin}${location.pathname}#src=${compressToEncodedURIComponent(src)}`;
  const done = () => setStatus('share URL copied to clipboard', 'ok');
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(done, done);
  else {
    history.replaceState(null, '', url);
    done();
  }
});

/* ---------- open VCD or session ---------- */
function displayVcd(name: string, doc: VcdDoc): void {
  errEl.className = '';
  errEl.textContent = '';
  consoleEl.className = '';
  consoleEl.textContent = '';
  if (doc.vars.length === 0) {
    errEl.textContent = `no $var declarations found in ${name}`;
    errEl.className = 'show';
    setView('code');
    setStatus('VCD ERROR', 'err');
    return;
  }
  const sigs: WaveSignal[] = doc.vars.map((v) => ({
    name: v.path,
    width: Math.min(v.width, 32),
    isClk: /(^|[._])(clk|clock)$/i.test(v.name),
  }));
  setView('wave');
  waveView.setData({ changes: doc.changes, steps: doc.endTime + 1, timeAxis: 'time' }, sigs);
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
  if (file.name.endsWith('.json')) {
    try {
      const s = JSON.parse(await file.text()) as SessionFile;
      if (s.owaveform !== 1 || typeof s.source !== 'string') throw new Error('not a session file');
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

const vcdInput = document.getElementById('vcdFile') as HTMLInputElement;
document.getElementById('openVcd')!.addEventListener('click', () => vcdInput.click());
vcdInput.addEventListener('change', () => {
  if (vcdInput.files?.[0]) void openFile(vcdInput.files[0]);
  vcdInput.value = '';
});
const wavePaneEl = document.getElementById('wavePane')!;
wavePaneEl.addEventListener('dragover', (e) => e.preventDefault());
wavePaneEl.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  if (f) void openFile(f);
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
  waveView.stretchLanes = phone.matches;
  waveView.resize();
});
window.addEventListener('resize', () => waveView.resize());

/* ---------- PWA (offline shell) ---------- */
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

/* ---------- boot ---------- */
// capture the saved session BEFORE run() — run()'s autosave overwrites it
let bootSession: SessionFile | null = null;
try {
  const saved = localStorage.getItem(SESSION_KEY);
  if (saved && !location.hash.startsWith('#src=')) bootSession = JSON.parse(saved) as SessionFile;
} catch {
  /* ignore */
}
run();
// restore viewer session state (order, radices, markers, zoom) after first run
if (bootSession?.session && bootSession.source === editor.getValue()) {
  waveView.setSession(bootSession.session);
  autosave();
}
