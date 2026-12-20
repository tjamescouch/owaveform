import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compileProject,
  normalizeProjectPath,
  OWAVEFORM_VERSION,
  parseManifest,
  ProjectError,
  simulateProject,
  type ProjectManifest,
} from '../src/index.js';
import { loadProjectFromDisk } from '../src/node.js';

function baseManifest(overrides: Partial<ProjectManifest> = {}): ProjectManifest {
  return {
    version: 1,
    owaveform: OWAVEFORM_VERSION,
    files: ['rtl/top.v'],
    top: 'top',
    ...overrides,
  };
}

describe('manifest & path safety', () => {
  it('parses a valid v1 manifest and normalizes POSIX paths', () => {
    const m = parseManifest(
      JSON.stringify({
        version: 1,
        owaveform: '0.2.0',
        files: ['./defs.vh', 'rtl//sub/../top.v'],
        includeDirs: ['.', './inc/'],
        defines: { WIDTH: '8', DEBUG: '' },
        top: 'top',
        testbenches: ['tb_top'],
      }),
    );
    expect(m.files).toEqual(['defs.vh', 'rtl/top.v']);
    expect(m.includeDirs).toEqual(['', 'inc']);
    expect(m.defines).toEqual({ WIDTH: '8', DEBUG: '' });
    expect(m.testbenches).toEqual(['tb_top']);
  });

  it('rejects unsupported format version and malformed fields', () => {
    expect(() => parseManifest({ ...baseManifest(), version: 2 })).toThrow(/version/);
    expect(() => parseManifest({ ...baseManifest(), owaveform: 'not-semver' })).toThrow(/semver/);
    expect(() => parseManifest({ ...baseManifest(), files: [] })).toThrow(/non-empty/);
    expect(() => parseManifest({ ...baseManifest(), defines: { A: 123 } })).toThrow(/string/);
  });

  it('rejects absolute paths, backslashes, and root-escaping .. segments', () => {
    expect(() => normalizeProjectPath('/etc/passwd')).toThrow(/absolute/);
    expect(() => normalizeProjectPath('C:/windows/win.ini')).toThrow(/absolute/);
    expect(() => normalizeProjectPath('rtl\\top.v')).toThrow(/backslash/);
    expect(() => normalizeProjectPath('../secret.v')).toThrow(/escapes project root/);
    expect(() => normalizeProjectPath('rtl/../../secret.v')).toThrow(/escapes project root/);
    expect(() => parseManifest(baseManifest({ files: ['../outside.v'] }))).toThrow(
      /escapes project root/,
    );
    expect(() => parseManifest(baseManifest({ includeDirs: ['../../inc'] }))).toThrow(
      /escapes project root/,
    );
  });
});

describe('multi-file compilation & diagnostics', () => {
  it('enforces explicit file order for `define and `undef across files', () => {
    const files = {
      'a.vh': "`define VAL 4'd5\n",
      'b.v':
        'module top; reg [3:0] x; initial begin x = `VAL; #1 $display("%0d", x); $finish; end endmodule\n',
      'c.vh': "`define VAL 4'd9\n",
    };
    const r1 = simulateProject({
      manifest: baseManifest({ files: ['a.vh', 'b.v', 'c.vh'] }),
      files,
    });
    expect(r1.sim.output).toEqual(['5']);

    const r2 = simulateProject({
      manifest: baseManifest({ files: ['a.vh', 'c.vh', 'b.v'] }),
      files,
    });
    expect(r2.sim.output).toEqual(['9']);
  });

  it('errors on duplicate module names, naming both files and lines', () => {
    const files = {
      'rtl/a.v': '// header\nmodule dup(input x); endmodule\n',
      'rtl/b.v': '\n\nmodule dup(input y); endmodule\n',
    };
    let caught: unknown;
    try {
      compileProject({
        manifest: baseManifest({ files: ['rtl/a.v', 'rtl/b.v'], top: 'dup' }),
        files,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ProjectError);
    const err = caught as ProjectError;
    expect(err.code).toBe('DUPLICATE_MODULE');
    expect(err.message).toContain('dup');
    expect(err.message).toContain('rtl/a.v:2');
    expect(err.message).toContain('rtl/b.v:3');
  });

  it('reports missing include with every path tried', () => {
    const files = {
      'rtl/top.v': 'module top;\n`include "missing.vh"\nendmodule\n',
    };
    let caught: unknown;
    try {
      compileProject({
        manifest: baseManifest({
          files: ['rtl/top.v'],
          includeDirs: ['inc', 'common/inc'],
        }),
        files,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ProjectError);
    const err = caught as ProjectError;
    expect(err.code).toBe('MISSING_INCLUDE');
    expect(err.message).toContain('rtl/top.v:2');
    expect(err.message).toContain('missing.vh');
    expect(err.tried).toEqual(['rtl/missing.vh', 'inc/missing.vh', 'common/inc/missing.vh']);
    expect(err.message).toContain('rtl/missing.vh');
    expect(err.message).toContain('inc/missing.vh');
    expect(err.message).toContain('common/inc/missing.vh');
  });

  it('rejects include path escapes and include cycles by name, while allowing diamond includes', () => {
    expect(() =>
      compileProject({
        manifest: baseManifest({ files: ['rtl/top.v'] }),
        files: { 'rtl/top.v': '`include "../../etc/passwd"\nmodule top; endmodule\n' },
      }),
    ).toThrow(/escapes project root/);

    expect(() =>
      compileProject({
        manifest: baseManifest({ files: ['rtl/top.v'], includeDirs: ['inc'] }),
        files: {
          'rtl/top.v': '`include "a.vh"\nmodule top; endmodule\n',
          'inc/a.vh': '`include "b.vh"\n',
          'inc/b.vh': '`include "a.vh"\n',
        },
      }),
    ).toThrow(/include cycle detected: rtl\/top\.v -> inc\/a\.vh -> inc\/b\.vh -> inc\/a\.vh/);

    // Diamond include (not a cycle) succeeds
    const compiled = compileProject({
      manifest: baseManifest({ files: ['rtl/top.v'], includeDirs: ['inc'] }),
      files: {
        'rtl/top.v': '`include "a.vh"\n`include "b.vh"\nmodule top; wire [3:0] w = `K; endmodule\n',
        'inc/a.vh': '`include "c.vh"\n',
        'inc/b.vh': '`include "c.vh"\n',
        'inc/c.vh': "`define K 4'd3\n",
      },
    });
    expect(compiled.rootModule).toBe('top');
  });

  it('maps parse errors to original file and line, including inside nested includes', () => {
    const files = {
      'rtl/top.v': '// top line 1\n`include "outer.vh"\nmodule top; endmodule\n',
      'inc/outer.vh': '// outer 1\n// outer 2\n`include "inner.vh"\n',
      'inc/inner.vh':
        'module bad;\n  wire a = 1;\n  assign = ; // syntax error on line 3\nendmodule\n',
    };
    let caught: unknown;
    try {
      compileProject({
        manifest: baseManifest({ files: ['rtl/top.v'], includeDirs: ['inc'] }),
        files,
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ProjectError);
    const err = caught as ProjectError;
    expect(err.code).toBe('PARSE_ERROR');
    expect(err.file).toBe('inc/inner.vh');
    expect(err.line).toBe(3);
    expect(err.message).toMatch(/^inc\/inner\.vh:3:\d+:/);
  });

  it('reports missing submodule and missing parameter override with file, line, and candidates', () => {
    let modErr: unknown;
    try {
      compileProject({
        manifest: baseManifest({ files: ['rtl/top.v'] }),
        files: {
          'rtl/top.v': 'module top;\n  wire a;\n  ghost u0(.x(a));\nendmodule\n',
        },
      });
    } catch (e) {
      modErr = e;
    }
    expect(modErr).toBeInstanceOf(ProjectError);
    expect((modErr as ProjectError).code).toBe('MISSING_MODULE');
    expect((modErr as ProjectError).message).toContain('rtl/top.v:3');
    expect((modErr as ProjectError).message).toContain('ghost');
    expect((modErr as ProjectError).message).toContain('rtl/top.v');

    let paramErr: unknown;
    try {
      compileProject({
        manifest: baseManifest({ files: ['rtl/sub.v', 'rtl/top.v'] }),
        files: {
          'rtl/sub.v': 'module sub #(parameter WIDTH = 8)(input [WIDTH-1:0] a); endmodule\n',
          'rtl/top.v': 'module top;\n  wire [7:0] a;\n  sub #(.NOPE(4)) u0(.a(a));\nendmodule\n',
        },
      });
    } catch (e) {
      paramErr = e;
    }
    expect(paramErr).toBeInstanceOf(ProjectError);
    expect((paramErr as ProjectError).code).toBe('MISSING_PARAMETER');
    expect((paramErr as ProjectError).message).toContain('rtl/top.v:3');
    expect((paramErr as ProjectError).message).toContain('.NOPE');
    expect((paramErr as ProjectError).message).toContain('rtl/sub.v:1');
    expect((paramErr as ProjectError).message).toContain('WIDTH');
  });

  it('tracks reachableFiles for the chosen root and excludes unused modules', () => {
    const compiled = compileProject({
      manifest: baseManifest({
        files: ['defs.vh', 'rtl/used.v', 'rtl/unused.v', 'rtl/top.v'],
        includeDirs: ['inc'],
      }),
      files: {
        'defs.vh': '`define W 8\n',
        'inc/helper.vh': '`define OFFSET 1\n',
        'rtl/used.v':
          '`include "helper.vh"\nmodule used(input [`W-1:0] a, output [`W-1:0] y); assign y = a + `OFFSET; endmodule\n',
        'rtl/unused.v': 'module unused(input a, output y); assign y = ~a; endmodule\n',
        'rtl/top.v':
          'module top(input [`W-1:0] a, output [`W-1:0] y); used u0(.a(a), .y(y)); endmodule\n',
      },
    });
    expect(compiled.reachableFiles).toEqual([
      'defs.vh',
      'rtl/used.v',
      'inc/helper.vh',
      'rtl/top.v',
    ]);
    expect(compiled.reachableFiles).not.toContain('rtl/unused.v');
  });

  it('loads a project from disk with loadProjectFromDisk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'owaveform-proj-disk-'));
    try {
      mkdirSync(join(dir, 'rtl'), { recursive: true });
      mkdirSync(join(dir, 'inc'), { recursive: true });
      writeFileSync(
        join(dir, 'owaveform.json'),
        JSON.stringify({
          version: 1,
          owaveform: '0.2.0',
          files: ['rtl/top.v'],
          includeDirs: ['inc'],
          top: 'top',
        }),
      );
      writeFileSync(join(dir, 'inc/val.vh'), "`define ANS 8'd42\n");
      writeFileSync(
        join(dir, 'rtl/top.v'),
        '`include "val.vh"\nmodule top; initial begin #1 $display("%0d", `ANS); $finish; end endmodule\n',
      );
      const disk = loadProjectFromDisk(dir);
      const { sim } = simulateProject(disk);
      expect(sim.output).toEqual(['42']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
