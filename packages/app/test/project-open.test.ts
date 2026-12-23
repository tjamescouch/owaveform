// G1.2 tests: opening multi-file Verilog projects from folders and ZIPs,
// verifying identical waveforms across folder, ZIP, and @owaveform/project CLI,
// plus ZIP path-escape and size-limit enforcement.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { simulateProject } from '@owaveform/project';
import { inflateRawFallback, readZipArchive } from '../src/zip.js';
import { loadProjectFromFileList, loadProjectFromZip } from '../src/project-loader.js';

interface ZipEntrySpec {
  name: string;
  content: string | Uint8Array;
  deflate?: boolean;
  /** Override declared uncompressed size in headers (for bomb/limit testing). */
  overrideUncompressedSize?: number;
}

/** Minimal valid ZIP writer (Store or Deflate) for deterministic tests. */
function makeZip(entries: ZipEntrySpec[]): Uint8Array {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const raw = typeof e.content === 'string' ? enc.encode(e.content) : e.content;
    const method = e.deflate ? 8 : 0;
    const data = e.deflate ? new Uint8Array(deflateRawSync(raw)) : raw;
    const uncompSize = e.overrideUncompressedSize ?? raw.length;

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, uncompSize, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    localParts.push(lfh, data);
    centralParts.push(cdh);
    offset += lfh.length + data.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const c of centralParts) cdSize += c.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const total = offset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of [...localParts, ...centralParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

function serializeChanges(changes: Map<string, unknown[]>): Record<string, unknown[]> {
  const obj: Record<string, unknown[]> = {};
  for (const k of [...changes.keys()].sort()) {
    obj[k] = changes.get(k)!;
  }
  return obj;
}

const MULTI_FILE_PROJECT: Record<string, string> = {
  'owaveform.json': JSON.stringify({
    version: 1,
    owaveform: '0.1.0',
    files: ['src/adder.v', 'tb/tb.v'],
    includeDirs: ['inc'],
    defines: { WIDTH: '4' },
    top: 'tb',
    testbenches: ['tb'],
  }),
  'inc/defs.vh': "`define ADD_BIAS 4'd1\n",
  'src/adder.v': `\`include "defs.vh"
module adder #(parameter W = \`WIDTH) (
  input [W-1:0] a,
  input [W-1:0] b,
  output [W-1:0] y
);
  assign y = a + b + \`ADD_BIAS;
endmodule
`,
  'tb/tb.v': `module tb;
  reg [3:0] a;
  reg [3:0] b;
  wire [3:0] y;
  adder dut(.a(a), .b(b), .y(y));
  initial begin
    a = 4'd2; b = 4'd3; #5;
    $display("y1=%0d", y);
    a = 4'd7; b = 4'd4; #5;
    $display("y2=%0d", y);
    #5 $finish;
  end
endmodule
`,
};

const PLAIN_DEC_PROJECT: Record<string, string> = {
  'dec_4_to_16.v': `module dec_4_to_16(input [3:0] in, output reg [15:0] out);
  always @(*) begin
    out = 16'b0;
    out[in] = 1'b1;
  end
endmodule
`,
  'dec_4_to_16_test.v': `module dec_4_to_16_test;
  reg [3:0] in;
  wire [15:0] out;
  dec_4_to_16 uut(.in(in), .out(out));
  initial begin
    in = 4'd0; #10;
    in = 4'd3; #10;
    in = 4'd15; #10;
    $finish;
  end
endmodule
`,
};

beforeAll(async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, '..', 'index.html'), 'utf8');
  const body = html.match(/<body>([\s\S]*)<\/body>/)![1].replace(/<script[\s\S]*?<\/script>/, '');
  document.body.innerHTML = body;
  await import('../src/main.js');
});

describe('ZIP security and archive limits', () => {
  it('reads both Store and Deflate ZIPs and strips a single wrapper directory', async () => {
    const zip = makeZip([
      { name: 'wrapper/inc/defs.vh', content: MULTI_FILE_PROJECT['inc/defs.vh'], deflate: true },
      { name: 'wrapper/src/adder.v', content: MULTI_FILE_PROJECT['src/adder.v'], deflate: false },
      { name: '__MACOSX/wrapper/._adder.v', content: 'junk', deflate: false },
      { name: 'wrapper/.DS_Store', content: 'junk', deflate: false },
    ]);
    const unpacked = await readZipArchive(zip);
    expect(unpacked.name).toBe('wrapper');
    expect([...unpacked.files.keys()].sort()).toEqual(['inc/defs.vh', 'src/adder.v']);
    expect(unpacked.files.get('inc/defs.vh')).toBe(MULTI_FILE_PROJECT['inc/defs.vh']);
  });

  it('inflates raw deflate via pure-TS RFC 1951 fallback and enforces maxBytes', () => {
    const text = 'module m(input clk);\n'.repeat(40) + 'endmodule\n';
    const raw = new TextEncoder().encode(text);
    const deflated = new Uint8Array(deflateRawSync(raw));
    const out = inflateRawFallback(deflated, raw.length + 16, 'm.v');
    expect(new TextDecoder().decode(out)).toBe(text);
    expect(() => inflateRawFallback(deflated, 16, 'm.v')).toThrow(/uncompressed size limit/i);
  });

  it('rejects ZIP paths that escape the project directory', async () => {
    const escapeZip = makeZip([{ name: '../evil.v', content: 'module evil; endmodule' }]);
    await expect(readZipArchive(escapeZip)).rejects.toThrow(/escapes/i);

    const nestedEscape = makeZip([{ name: 'a/../../evil.v', content: 'module evil; endmodule' }]);
    await expect(readZipArchive(nestedEscape)).rejects.toThrow(/escapes/i);

    const absPath = makeZip([{ name: '/etc/passwd', content: 'root' }]);
    await expect(readZipArchive(absPath)).rejects.toThrow(/absolute|escapes/i);

    const backslashPath = makeZip([{ name: 'src\\top.v', content: 'module top; endmodule' }]);
    await expect(readZipArchive(backslashPath)).rejects.toThrow(/backslash/i);
  });

  it('enforces file-count and uncompressed size limits', async () => {
    const tooMany = makeZip(
      Array.from({ length: 501 }, (_, i) => ({ name: `f${i}.v`, content: '' })),
    );
    await expect(readZipArchive(tooMany)).rejects.toThrow(/maximum file count/i);

    const tooBig = makeZip([
      { name: 'huge.v', content: 'x', overrideUncompressedSize: 5 * 1024 * 1024 },
    ]);
    await expect(readZipArchive(tooBig)).rejects.toThrow(/exceeds maximum/i);
  });
});

describe('G1.2 project opening in the app', () => {
  it('produces identical waveforms from folder, Store/Deflate ZIP, and @owaveform/project CLI', async () => {
    const cycles = 96;
    const cli = simulateProject(
      {
        manifest: JSON.parse(MULTI_FILE_PROJECT['owaveform.json']),
        files: new Map(Object.entries(MULTI_FILE_PROJECT)),
      },
      { sim: { cycles, resetCycles: 2, maxTime: 2 * cycles } },
    );

    const hooks = window as any;

    // 1. Folder open
    hooks.__owaveformOpenProjectFiles(MULTI_FILE_PROJECT, 'adder-proj');
    const folderSim = hooks.__owaveformGetLastSim();
    expect(document.getElementById('status')!.className).toBe('ok');
    expect(serializeChanges(folderSim.changes)).toEqual(serializeChanges(cli.sim.changes));
    expect(folderSim.output).toEqual(cli.sim.output);
    expect(folderSim.output).toEqual(['y1=6', 'y2=12']);

    // 2. ZIP open (Deflate + wrapper folder)
    const zipBytes = makeZip(
      Object.entries(MULTI_FILE_PROJECT).map(([k, v]) => ({
        name: `adder-proj/${k}`,
        content: v,
        deflate: true,
      })),
    );
    await hooks.__owaveformOpenZip(zipBytes, 'adder-proj.zip');
    const zipSim = hooks.__owaveformGetLastSim();
    expect(document.getElementById('status')!.className).toBe('ok');
    expect(serializeChanges(zipSim.changes)).toEqual(serializeChanges(cli.sim.changes));
    expect(zipSim.output).toEqual(cli.sim.output);

    // 3. webkitdirectory FileList loader
    const fakeFiles = Object.entries(MULTI_FILE_PROJECT).map(([rel, text]) => {
      const f = new File([text], rel.split('/').pop()!, { type: 'text/plain' });
      Object.defineProperty(f, 'webkitRelativePath', { value: `adder-proj/${rel}` });
      return f;
    });
    const fromList = await loadProjectFromFileList(fakeFiles);
    expect(fromList.name).toBe('adder-proj');
    expect(fromList.hasManifest).toBe(true);
    const listCli = simulateProject(
      { manifest: fromList.manifest, files: fromList.files },
      { sim: { cycles, resetCycles: 2, maxTime: 2 * cycles } },
    );
    expect(serializeChanges(listCli.sim.changes)).toEqual(serializeChanges(cli.sim.changes));
  });

  it('shows file tree with module and include badges and switches top module', () => {
    const hooks = window as any;
    hooks.__owaveformOpenProjectFiles(MULTI_FILE_PROJECT, 'adder-proj');

    const bar = document.getElementById('projectBar')!;
    expect(bar.hidden).toBe(false);
    expect(document.getElementById('projectName')!.textContent).toBe('adder-proj');

    const treeItems = [...document.querySelectorAll('#projectTree .projFile')];
    const paths = treeItems.map((el) => (el as HTMLElement).dataset.path);
    expect(paths).toContain('src/adder.v');
    expect(paths).toContain('tb/tb.v');
    expect(paths).toContain('inc/defs.vh');

    const incItem = treeItems.find((el) => (el as HTMLElement).dataset.path === 'inc/defs.vh')!;
    expect(incItem.querySelector('.pfTag.inc')?.textContent).toBe('inc');

    const adderItem = treeItems.find((el) => (el as HTMLElement).dataset.path === 'src/adder.v')!;
    expect(adderItem.querySelector('.pfMods')?.textContent).toContain('adder');

    // Switch top module from tb -> adder
    const rootSel = document.getElementById('projectRoot') as HTMLSelectElement;
    expect(rootSel.value).toBe('tb');
    rootSel.value = 'adder';
    rootSel.dispatchEvent(new window.Event('change'));
    expect(document.getElementById('status')!.className).toBe('ok');
    expect(document.getElementById('status')!.textContent).toMatch(/^adder:/);
  });

  it('opens plain Verilog folders without owaveform.json (e.g. dec_4_to_16) identically from folder and ZIP', async () => {
    const hooks = window as any;
    hooks.__owaveformOpenProjectFiles(PLAIN_DEC_PROJECT, 'dec_4_to_16');

    const rootSel = document.getElementById('projectRoot') as HTMLSelectElement;
    expect(rootSel.value).toBe('dec_4_to_16_test');
    expect(document.getElementById('status')!.className).toBe('ok');
    const folderSim = hooks.__owaveformGetLastSim();

    const zipBytes = makeZip(
      Object.entries(PLAIN_DEC_PROJECT).map(([k, v]) => ({ name: `dec_4_to_16/${k}`, content: v })),
    );
    const zipProj = await loadProjectFromZip(zipBytes, 'dec_4_to_16.zip');
    expect(zipProj.hasManifest).toBe(false);
    expect(zipProj.selectedRoot).toBe('dec_4_to_16_test');

    await hooks.__owaveformOpenZip(zipBytes, 'dec_4_to_16.zip');
    const zipSim = hooks.__owaveformGetLastSim();
    expect(serializeChanges(zipSim.changes)).toEqual(serializeChanges(folderSim.changes));
  });

  it('re-simulates when editing a project file and jumps to offending file on parse error', () => {
    const hooks = window as any;
    hooks.__owaveformOpenProjectFiles(MULTI_FILE_PROJECT, 'adder-proj');

    // Click inc/defs.vh, change ADD_BIAS from 1 to 2, and re-run
    const incBtn = document.querySelector(
      '#projectTree .projFile[data-path="inc/defs.vh"]',
    ) as HTMLButtonElement;
    incBtn.click();
    const src = document.getElementById('src') as HTMLTextAreaElement;
    expect(src.value).toContain("4'd1");
    src.value = "`define ADD_BIAS 4'd2\n";
    (document.getElementById('run') as HTMLButtonElement).click();
    expect(hooks.__owaveformGetLastSim().output).toEqual(['y1=7', 'y2=13']);

    // Break src/adder.v while viewing inc/defs.vh -> error points to src/adder.v and click switches file
    const broken = {
      ...MULTI_FILE_PROJECT,
      'src/adder.v': '`include "defs.vh"\nmodule adder;\n  !!!\nendmodule\n',
    };
    hooks.__owaveformOpenProjectFiles(broken, 'broken-proj');
    const errEl = document.getElementById('parseErr')!;
    expect(errEl.className).toContain('show');
    expect(errEl.textContent).toContain('src/adder.v:3');

    // Close project returns to single-file mode
    (document.getElementById('closeProject') as HTMLButtonElement).click();
    expect(document.getElementById('projectBar')!.hidden).toBe(true);
  });

  it('auto-orders SystemVerilog package files ahead of modules with header imports in plain folders', () => {
    const hooks = window as any;
    const svPlainFolder: Record<string, string> = {
      'alu.sv': `module alu import z_pkg::*; (input word_t a, input word_t b, output word_t y);
  assign y = a + b + BIAS;
endmodule
`,
      'alu_tb.sv': `module alu_tb;
  import z_pkg::*;
  word_t a, b, y;
  alu dut (.*);
  initial begin
    a = 8'd10; b = 8'd15; #5;
    $display("sv_y=%0d", y);
    $finish;
  end
endmodule
`,
      'z_pkg.sv': `package z_pkg;
  typedef logic [7:0] word_t;
  localparam word_t BIAS = 8'd4;
endpackage : z_pkg
`,
    };
    hooks.__owaveformOpenProjectFiles(svPlainFolder, 'sv-plain');
    expect(document.getElementById('status')!.className).toBe('ok');
    expect(hooks.__owaveformGetLastSim().output).toEqual(['sv_y=29']);
  });

  it('picks the uninstantiated top-level module over alphabetical leaf modules in plain folders', () => {
    const hooks = window as any;
    const cpuPlainFolder: Record<string, string> = {
      'ALU.v': `module ALU(input [7:0] a, input [7:0] b, output [7:0] y);
  assign y = a + b;
endmodule
`,
      'DMA.v': `module DMA(input clk, output reg br);
  always @(posedge clk) br <= 0;
endmodule
`,
      'RF.v': `module RF(input clk, output [7:0] q);
  assign q = 8'd5;
endmodule
`,
      'cpu.v': `module cpu(input clk, output [7:0] out);
  wire [7:0] r;
  RF rf(.clk(clk), .q(r));
  ALU alu(.a(r), .b(8'd3), .y(out));
endmodule
`,
    };
    hooks.__owaveformOpenProjectFiles(cpuPlainFolder, 'cpu-plain');
    expect(document.getElementById('status')!.className).toBe('ok');
    const rootSel = document.getElementById('projectRoot') as HTMLSelectElement;
    expect(rootSel.value).toBe('cpu');
  });

  it('F301: picks uninstantiated top module when instances use named parameters', () => {
    const hooks = window as any;
    const files: Record<string, string> = {
      'adder.v': `module adder #(parameter W = 4)(input [W-1:0] a, input [W-1:0] b, output [W-1:0] y);
  assign y = a + b;
endmodule
`,
      'top.v': `module top(input [7:0] a, input [7:0] b, output [7:0] y);
  adder #(.W(8)) u (.a(a), .b(b), .y(y));
endmodule
`,
    };
    hooks.__owaveformOpenProjectFiles(files, 'named-param-top');
    expect(document.getElementById('status')!.className).toBe('ok');
    const rootSel = document.getElementById('projectRoot') as HTMLSelectElement;
    expect(rootSel.value).toBe('top');
  });
});
