import './style.css';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { WaveView, type WaveSignal } from '@owaveform/wave-view';
import { VcdParser, type VcdDoc } from '@owaveform/vcd';

const waveView = new WaveView(document.getElementById('wavePane')!);

/* ---------- editor / run ---------- */
const srcEl = document.getElementById('src') as HTMLTextAreaElement,
  errEl = document.getElementById('parseErr')!,
  consoleEl = document.getElementById('console')!,
  statusEl = document.getElementById('status')!;

srcEl.value = `// WAVE/FORM demo — counter, gray encoder, tiny FSM, PWM.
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

srcEl.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const s = srcEl.selectionStart,
      en = srcEl.selectionEnd;
    srcEl.value = srcEl.value.slice(0, s) + '  ' + srcEl.value.slice(en);
    srcEl.selectionStart = srcEl.selectionEnd = s + 2;
  }
  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
    e.preventDefault();
    run();
  }
});

function setStatus(msg: string, cls?: string): void {
  statusEl.textContent = msg;
  statusEl.className = cls || '';
}

function run(): void {
  errEl.className = '';
  errEl.textContent = '';
  let ast;
  try {
    ast = parse(srcEl.value);
  } catch (err: any) {
    const loc = err.location
      ? ` (line ${err.location.start.line}, col ${err.location.start.column})`
      : '';
    errEl.textContent = 'parse error' + loc + '\n' + err.message;
    errEl.className = 'show';
    setStatus('PARSE ERROR', 'err');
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
    const sim = simulate(design, { cycles, resetCycles: 2 });
    // display order: clk, rst, other inputs, everything else in declaration order
    const rest = design.order.filter(
      (n) => n !== sim.clkName && n !== sim.rstName && !sim.inputs.includes(n),
    );
    const names = [sim.clkName, sim.rstName, ...sim.inputs, ...rest].filter((n): n is string =>
      Boolean(n),
    );
    const sigs: WaveSignal[] = names.map((n) => ({
      name: n,
      width: design.signals.get(n)!.width,
      isClk: n === sim.clkName,
    }));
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
    setStatus(
      `${design.name}: ${names.length} sigs, ${cycles} cyc${w}`,
      sim.warnings.length ? 'err' : 'ok',
    );
  } catch (err: any) {
    errEl.textContent = 'elaboration/simulation error:\n' + err.message;
    errEl.className = 'show';
    setStatus('SIM ERROR', 'err');
  }
}

document.getElementById('run')!.addEventListener('click', run);
document.getElementById('fit')!.addEventListener('click', () => waveView.fit());

/* ---------- open VCD ---------- */
function displayVcd(name: string, doc: VcdDoc): void {
  errEl.className = '';
  errEl.textContent = '';
  consoleEl.className = '';
  consoleEl.textContent = '';
  if (doc.vars.length === 0) {
    errEl.textContent = `no $var declarations found in ${name}`;
    errEl.className = 'show';
    setStatus('VCD ERROR', 'err');
    return;
  }
  const sigs: WaveSignal[] = doc.vars.map((v) => ({
    name: v.path,
    width: Math.min(v.width, 32),
    isClk: /(^|[._])(clk|clock)$/i.test(v.name),
  }));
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

async function openVcdFile(file: File): Promise<void> {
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
  if (vcdInput.files?.[0]) void openVcdFile(vcdInput.files[0]);
  vcdInput.value = '';
});
const wavePaneEl = document.getElementById('wavePane')!;
wavePaneEl.addEventListener('dragover', (e) => e.preventDefault());
wavePaneEl.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer?.files?.[0];
  if (f) void openVcdFile(f);
});

// test hook for the headless boot suite (jsdom cannot drive file inputs)
(window as unknown as Record<string, unknown>).__owaveformOpenVcdText = (
  name: string,
  text: string,
) => {
  const p = new VcdParser();
  p.push(text);
  displayVcd(name, p.end());
};

/* ---------- pane resize ---------- */
const dragbar = document.getElementById('dragbar')!,
  editorPane = document.getElementById('editorPane')!;
let resizing = false;
dragbar.addEventListener('mousedown', () => {
  resizing = true;
  document.body.style.userSelect = 'none';
});
window.addEventListener('mouseup', () => {
  resizing = false;
  document.body.style.userSelect = '';
});
window.addEventListener('mousemove', (e) => {
  if (!resizing) return;
  editorPane.style.width = Math.max(260, Math.min(window.innerWidth * 0.6, e.clientX)) + 'px';
  waveView.resize();
});
window.addEventListener('resize', () => waveView.resize());

/* ---------- boot ---------- */
run();
