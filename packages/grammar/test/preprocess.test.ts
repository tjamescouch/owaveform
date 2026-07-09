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
});
