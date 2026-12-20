// G1.3 unit tests for shareable project bundles: SHA-256 vectors, reachable-only
// file pruning, deterministic hashing, and version/content-hash mismatch warnings.
import { describe, it, expect } from 'vitest';
import {
  computeBundleHash,
  createProjectBundle,
  OWAVEFORM_VERSION,
  parseProjectBundle,
  ProjectError,
  sha256Hex,
  type ProjectManifest,
} from '../src/index.js';

describe('sha256Hex (FIPS 180-4 vectors)', () => {
  it('matches standard SHA-256 test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });
});

describe('createProjectBundle & parseProjectBundle', () => {
  const manifest: ProjectManifest = {
    version: 1,
    owaveform: OWAVEFORM_VERSION,
    files: ['src/defs.v', 'src/unused.v', 'src/adder.v', 'tb/tb.v'],
    includeDirs: ['inc'],
    top: 'tb',
    testbenches: ['tb'],
  };

  const files: Record<string, string> = {
    'src/defs.v': "`define BIAS 4'd2\n",
    'src/unused.v': 'module unused(input a, output y); assign y = ~a; endmodule\n',
    'inc/unused.vh': '`define NEVER_USED 1\n',
    'inc/used.vh': '`define WIDTH 4\n',
    'src/adder.v': `\`include "used.vh"
module adder(input [\`WIDTH-1:0] a, input [\`WIDTH-1:0] b, output [\`WIDTH-1:0] y);
  assign y = a + b + \`BIAS;
endmodule
`,
    'tb/tb.v': `module tb;
  reg [3:0] a, b;
  wire [3:0] y;
  adder dut(.a(a), .b(b), .y(y));
  initial begin
    a = 4'd1; b = 4'd2; #5 $finish;
  end
endmodule
`,
  };

  it('includes only reachable files (keeping macro-defining predecessors and used includes)', () => {
    const { bundle } = createProjectBundle({ manifest, files }, { name: 'adder-demo' });
    expect(bundle.owaveformBundle).toBe(1);
    expect(bundle.owaveformVersion).toBe(OWAVEFORM_VERSION);
    expect(bundle.name).toBe('adder-demo');
    expect(Object.keys(bundle.files).sort()).toEqual([
      'inc/used.vh',
      'src/adder.v',
      'src/defs.v',
      'tb/tb.v',
    ]);
    expect(bundle.files['src/unused.v']).toBeUndefined();
    expect(bundle.files['inc/unused.vh']).toBeUndefined();
    expect(bundle.manifest.files).toEqual(['src/defs.v', 'src/adder.v', 'tb/tb.v']);
    expect(bundle.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('produces a deterministic content hash independent of file key order', () => {
    const { bundle: b1 } = createProjectBundle({ manifest, files });
    const reversedFiles = Object.fromEntries(Object.entries(files).reverse());
    const { bundle: b2 } = createProjectBundle({ manifest, files: reversedFiles });
    expect(b1.contentHash).toBe(b2.contentHash);
    expect(computeBundleHash(b1.manifest, b1.files)).toBe(b1.contentHash);
  });

  it('round-trips cleanly with zero warnings when unmodified', () => {
    const { bundle } = createProjectBundle({ manifest, files });
    const parsed = parseProjectBundle(JSON.stringify(bundle));
    expect(parsed.warnings).toEqual([]);
    expect(parsed.bundle).toEqual(bundle);
  });

  it('warns on content hash mismatch when a file is modified', () => {
    const { bundle } = createProjectBundle({ manifest, files });
    const tampered = {
      ...bundle,
      files: {
        ...bundle.files,
        'src/defs.v': "`define BIAS 4'd9\n",
      },
    };
    const parsed = parseProjectBundle(JSON.stringify(tampered));
    expect(parsed.warnings.length).toBe(1);
    expect(parsed.warnings[0]).toMatch(/content hash mismatch/i);
  });

  it('warns on owaveform version mismatch', () => {
    const { bundle } = createProjectBundle({ manifest, files });
    const older = { ...bundle, owaveformVersion: '0.0.1-old' };
    const parsed = parseProjectBundle(JSON.stringify(older));
    expect(parsed.warnings.length).toBe(1);
    expect(parsed.warnings[0]).toMatch(/version mismatch/i);
  });

  it('rejects malformed or path-escaping bundles', () => {
    expect(() => parseProjectBundle('{not json')).toThrow(ProjectError);
    expect(() => parseProjectBundle({ owaveformBundle: 99 })).toThrow(ProjectError);
    const { bundle } = createProjectBundle({ manifest, files });
    const escaped = { ...bundle, files: { '../evil.v': 'module evil; endmodule' } };
    expect(() => parseProjectBundle(escaped)).toThrow(ProjectError);
  });
});
