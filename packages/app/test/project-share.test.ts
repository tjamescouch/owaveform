// G1.3 tests: sharing a multi-file project via compressed #proj= link or
// downloadable bundle, reachable-only pruning, version/hash mismatch warnings,
// exact waveform reproduction in a clean state, and #src= compatibility.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

function serializeChanges(changes: Map<string, unknown[]>): Record<string, unknown[]> {
  const obj: Record<string, unknown[]> = {};
  for (const k of [...changes.keys()].sort()) {
    obj[k] = changes.get(k)!;
  }
  return obj;
}

const SMALL_PROJECT: Record<string, string> = {
  'owaveform.json': JSON.stringify({
    version: 1,
    owaveform: '0.1.0',
    files: ['src/unused.v', 'src/core.v', 'tb/tb.v'],
    includeDirs: ['inc'],
    top: 'tb',
    testbenches: ['tb'],
  }),
  'inc/used.vh': "`define STEP 4'd3\n",
  'inc/unused.vh': "`define DEAD 4'd9\n",
  'src/unused.v': 'module dead_mod(input x, output y); assign y = ~x; endmodule\n',
  'src/core.v': `\`include "used.vh"
module core(input [3:0] a, output [3:0] y);
  assign y = a + \`STEP;
endmodule
`,
  'tb/tb.v': `module tb;
  reg [3:0] a;
  wire [3:0] y;
  core dut(.a(a), .y(y));
  initial begin
    a = 4'd1; #5;
    $display("t1=%0d", y);
    a = 4'd6; #5;
    $display("t2=%0d", y);
    #5 $finish;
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

describe('G1.3 share a project', () => {
  it('shares a small project via #proj= with only reachable files and reproduces value changes exactly', async () => {
    const hooks = window as any;
    hooks.__owaveformOpenProjectFiles(SMALL_PROJECT, 'small-proj');
    const authorSim = hooks.__owaveformGetLastSim();
    expect(authorSim.output).toEqual(['t1=4', 't2=9']);

    const shared = hooks.__owaveformShareProject();
    expect(shared.mode).toBe('url');
    expect(shared.url).toContain('#proj=');
    expect(shared.urlLength).toBeLessThanOrEqual(shared.limit);

    // Reachable-only pruning: unused.v and unused.vh are excluded
    expect(Object.keys(shared.bundle.files).sort()).toEqual([
      'inc/used.vh',
      'src/core.v',
      'tb/tb.v',
    ]);
    expect(shared.bundle.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Simulate a clean reviewer state by closing the project and replacing editor source
    (document.getElementById('closeProject') as HTMLButtonElement).click();
    hooks.__owaveformSetSource('module empty; initial #1 $finish; endmodule');
    (document.getElementById('run') as HTMLButtonElement).click();

    // Open the shared #proj= link via hashchange
    const hash = shared.url.slice(shared.url.indexOf('#'));
    location.hash = hash;
    window.dispatchEvent(new window.Event('hashchange'));
    await new Promise((r) => setTimeout(r, 0));

    const reviewerSim = hooks.__owaveformGetLastSim();
    expect(document.getElementById('status')!.className).toBe('ok');
    expect(serializeChanges(reviewerSim.changes)).toEqual(serializeChanges(authorSim.changes));
    expect(reviewerSim.output).toEqual(authorSim.output);
  });

  it('falls back to a downloadable bundle (never truncating) when exceeding the URL limit and reproduces value changes', () => {
    const hooks = window as any;
    // Generate incompressible comments so compressed #proj= exceeds 8,192 chars
    const bigLines: string[] = [];
    let seed = 0x12345678;
    for (let i = 0; i < 450; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const a = seed.toString(36).padStart(7, '0');
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const b = seed.toString(36).padStart(7, '0');
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const c = seed.toString(36).padStart(7, '0');
      bigLines.push(`// ${i}:${a}-${b}-${c}`);
    }
    const largeProject: Record<string, string> = {
      'src/big.v': `${bigLines.join('\n')}\nmodule big(input [3:0] x, output [3:0] y); assign y = x ^ 4'hA; endmodule\n`,
      'tb/tb_big.v': `module tb_big;
  reg [3:0] x;
  wire [3:0] y;
  big dut(.x(x), .y(y));
  initial begin
    x = 4'h3; #5;
    $display("y=%0h", y);
    x = 4'hF; #5;
    $display("y=%0h", y);
    #5 $finish;
  end
endmodule
`,
    };

    hooks.__owaveformOpenProjectFiles(largeProject, 'big-proj');
    const authorSim = hooks.__owaveformGetLastSim();
    expect(authorSim.output).toEqual(['y=9', 'y=5']);

    const shared = hooks.__owaveformShareProject();
    expect(shared.mode).toBe('bundle');
    expect(shared.urlLength).toBeGreaterThan(shared.limit);
    expect(shared.fileName).toBe('big-proj.owave-project.json');
    expect(shared.json).toBeTruthy();

    // Verify zero truncation: full file content preserved in bundle
    expect(shared.bundle.files['src/big.v']).toBe(largeProject['src/big.v']);

    // Open the bundle in a clean state
    (document.getElementById('closeProject') as HTMLButtonElement).click();
    const warnings = hooks.__owaveformOpenBundleJson(shared.json);
    expect(warnings).toEqual([]);

    const reviewerSim = hooks.__owaveformGetLastSim();
    expect(serializeChanges(reviewerSim.changes)).toEqual(serializeChanges(authorSim.changes));
    expect(reviewerSim.output).toEqual(authorSim.output);
  });

  it('warns on content hash or owaveform version mismatch when opening a bundle', () => {
    const hooks = window as any;
    hooks.__owaveformOpenProjectFiles(SMALL_PROJECT, 'small-proj');
    const shared = hooks.__owaveformShareProject();

    const tampered = {
      ...shared.bundle,
      owaveformVersion: '0.0.1-mismatch',
      files: {
        ...shared.bundle.files,
        'inc/used.vh': "`define STEP 4'd4\n",
      },
    };
    const warnings: string[] = hooks.__owaveformOpenBundleJson(JSON.stringify(tampered));
    expect(warnings.length).toBe(2);
    expect(warnings.some((w) => /version mismatch/i.test(w))).toBe(true);
    expect(warnings.some((w) => /content hash mismatch/i.test(w))).toBe(true);
    expect(document.getElementById('status')!.className).toBe('err');
    expect(document.getElementById('status')!.textContent).toContain('bundle warning:');
  });
});
