import { describe, it, expect } from 'vitest';
import { preprocess, parse } from '../src/index.js';

describe('preprocessor', () => {
  it('substitutes object-like macros, including in literal widths', () => {
    const r = preprocess(
      "`define WORD_SIZE 16\nassign x = `WORD_SIZE'bz;\nwire [`WORD_SIZE-1:0] w;",
    );
    expect(r.source).toContain("assign x = 16'bz;");
    expect(r.source).toContain('wire [16-1:0] w;');
  });

  it('expands macros recursively and respects `undef', () => {
    const r = preprocess('`define A `B + 1\n`define B 2\nx = `A;\n`undef B\ny = `B;');
    expect(r.source).toContain('x = 2 + 1;');
    expect(r.warnings.some((w) => w.includes('`B'))).toBe(true);
  });

  it('does not substitute inside comments or strings', () => {
    const r = preprocess('`define N 5\na = `N; // use `N here\nb = "`N"; /* `N */');
    expect(r.source).toContain('a = 5; // use `N here');
    expect(r.source).toContain('b = "`N"; /* `N */');
  });

  it('handles ifdef/ifndef/else/endif', () => {
    const r = preprocess(
      '`define GO\n`ifdef GO\nyes\n`else\nno\n`endif\n`ifndef GO\nalso_no\n`endif',
    );
    expect(r.source).toContain('yes');
    expect(r.source).not.toContain('no\n');
    expect(r.source).not.toContain('also_no');
  });

  it('resolves `include through the callback and shares defines', () => {
    const files: Record<string, string> = { 'opcodes.v': '`define OP_ADD 4\n' };
    const r = preprocess('`include "opcodes.v"\nassign op = `OP_ADD;', {
      include: (p) => files[p] ?? null,
    });
    expect(r.source).toContain('assign op = 4;');
  });

  it('warns and continues when includes are unresolved (paste-everything flow)', () => {
    const r = preprocess('`define X 1\n`include "missing.v"\na = `X;');
    expect(r.warnings.some((w) => w.includes('missing.v'))).toBe(true);
    expect(r.source).toContain('a = 1;');
  });

  it('strips `timescale and keeps line numbers stable', () => {
    const src = '`timescale 1ns/100ps\nmodule t(); endmodule';
    const r = preprocess(src);
    expect(r.source.split('\n').length).toBe(src.split('\n').length);
    expect(() => parse(r.source)).not.toThrow();
  });

  it('tracks lineMap through nested includes and propagates `undef out of includes', () => {
    const files: Record<string, string> = {
      'inc/a.vh': '`include "b.vh"\nwire a_line = `VAL;\n`undef VAL',
      'inc/b.vh': '`define VAL 7\nwire b_line = 1;',
    };
    const r = preprocess('`include "a.vh"\nwire top_line = `VAL;', {
      file: 'src/top.v',
      include: (p, fromFile) => {
        const key = p.startsWith('inc/') ? p : `inc/${p}`;
        const content = files[key];
        if (!content) return null;
        expect(fromFile === 'src/top.v' || fromFile === 'inc/a.vh').toBe(true);
        return { path: key, content };
      },
    });
    const lines = r.source.split('\n');
    expect(r.lineMap.length).toBe(lines.length);
    const bIdx = lines.findIndex((l) => l.includes('wire b_line'));
    const aIdx = lines.findIndex((l) => l.includes('wire a_line = 7;'));
    const tIdx = lines.findIndex((l) => l.includes('wire top_line'));
    expect(r.lineMap[bIdx]).toEqual({ file: 'inc/b.vh', line: 2 });
    expect(r.lineMap[aIdx]).toEqual({ file: 'inc/a.vh', line: 2 });
    expect(r.lineMap[tIdx]).toEqual({ file: 'src/top.v', line: 2 });
    // `undef VAL inside inc/a.vh took effect in src/top.v
    expect(r.warnings.some((w) => w.includes('`VAL'))).toBe(true);
  });

  it('records start location on parsed modules', () => {
    const ast = parse('\n\nmodule m; endmodule\n');
    expect(ast.modules[0].loc?.start.line).toBe(3);
  });

  it('expands multi-line function-like macro calls, allows comments in formal/actual args, and preserves line counts (F276)', () => {
    const src = [
      '`define F(a /* first */, /* second */ b = 10 /* dflt */) ((a) + (b))',
      '`define STMT(lhs, rhs) lhs = (rhs)',
      'module m;',
      '  int x;',
      '  int y = `F(4,',
      '    9);',
      '  initial begin',
      '    `STMT(',
      '      x,',
      '      `F(',
      '        10, // comment with ), inside call',
      '        /* multi-line',
      '           comment */ 20',
      '      )',
      '    );',
      '  end',
      'endmodule',
      'module after_m; endmodule',
    ].join('\n');
    const r = preprocess(src, { file: 'multi.sv' });
    expect(r.warnings).toEqual([]);
    const outLines = r.source.split('\n');
    expect(outLines.length).toBe(src.split('\n').length);
    expect(r.lineMap.length).toBe(outLines.length);
    for (let i = 0; i < r.lineMap.length; i++) {
      expect(r.lineMap[i]).toEqual({ file: 'multi.sv', line: i + 1 });
    }
    const ast = parse(r.source);
    expect(ast.modules[0].loc?.start.line).toBe(3);
    expect(ast.modules[1].name).toBe('after_m');
    expect(ast.modules[1].loc?.start.line).toBe(18);
  });

  it('expands predefined `__FILE__ and `__LINE__ macros including inside macro bodies', () => {
    const src = [
      '`define LOC(tag) $display("%s:%s:%0d", tag, `__FILE__, `__LINE__)',
      'module m;',
      '  initial begin',
      '    `LOC("hi");',
      '  end',
      'endmodule',
    ].join('\n');
    const r = preprocess(src, { file: 'gpu/assert.sv' });
    expect(r.warnings).toEqual([]);
    expect(r.source).toContain('$display("%s:%s:%0d", "hi", "gpu/assert.sv", 4)');
  });
});
