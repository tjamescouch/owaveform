// Conditional directives that share a line with other text (IEEE 1800-2017
// 22.6): the directive and the branches not taken become spaces, so every
// surviving character keeps its line and column.
import { describe, expect, it } from 'vitest';
import { preprocess } from '../src/index.js';

const one = (src: string, defines: Record<string, string> = {}) => preprocess(src, { defines });

describe('preprocessor: conditionals inside a line', () => {
  it('keeps the taken branch where it stood and blanks the rest', () => {
    const line = 'module m; `ifdef W localparam A = 1; `else localparam A = 0; `endif endmodule';
    const on = one(line, { W: '8' }).source;
    const off = one(line).source;
    expect(on.length).toBe(line.length);
    expect(off.length).toBe(line.length);
    expect(on.replace(/ +/g, ' ')).toBe('module m; localparam A = 1; endmodule');
    expect(off.replace(/ +/g, ' ')).toBe('module m; localparam A = 0; endmodule');
    expect(on.indexOf('localparam')).toBe(line.indexOf('localparam'));
    expect(off.indexOf('localparam')).toBe(line.lastIndexOf('localparam'));
    expect(on.indexOf('endmodule')).toBe(line.indexOf('endmodule'));
  });

  it('nests, and takes the first true of `ifdef / `elsif / `else', () => {
    const line = 'x = `ifdef A 1 `elsif B 2 `elsif C 3 `else 4 `endif ;';
    const got = (d: Record<string, string>) => one(line, d).source.replace(/ +/g, ' ');
    expect(got({ A: '' })).toBe('x = 1 ;');
    expect(got({ B: '', C: '' })).toBe('x = 2 ;');
    expect(got({ C: '' })).toBe('x = 3 ;');
    expect(got({})).toBe('x = 4 ;');
    const nested = 'y = `ifdef A `ifndef B 10 `else 20 `endif `else 30 `endif ;';
    const n = (d: Record<string, string>) => one(nested, d).source.replace(/ +/g, ' ');
    expect(n({ A: '' })).toBe('y = 10 ;');
    expect(n({ A: '', B: '' })).toBe('y = 20 ;');
    expect(n({ B: '' })).toBe('y = 30 ;');
  });

  it('carries an open conditional over the following lines', () => {
    const src = ['a; `ifdef NOPE b;', 'c;', '`else d;', 'e; `endif f;'].join('\n');
    const tidy = (s: string) => s.split('\n').map((l) => l.replace(/ +/g, ' ').trim());
    expect(tidy(one(src).source)).toEqual(['a;', '', 'd;', 'e; f;']);
    expect(
      one(src, { NOPE: '' })
        .source.split('\n')
        .map((l) => l.replace(/ +/g, ' ').trim()),
    ).toEqual(['a; b;', 'c;', '', 'f;']);
  });

  it('leaves directives in strings and comments alone', () => {
    const src = '$display("`ifdef X"); // `ifdef X\n/* `ifdef X */ a; `ifdef X b; `endif c;';
    const r = one(src);
    expect(r.warnings).toEqual([]);
    const lines = r.source.split('\n');
    expect(lines[0]).toBe('$display("`ifdef X"); // `ifdef X');
    expect(lines[1].replace(/ +/g, ' ')).toBe('/* `ifdef X */ a; c;');
  });

  it('expands macros in the text it keeps, and defines one in a taken branch', () => {
    const src =
      '`define W 8\n`ifdef W wire [`W-1:0] v; `endif\n`ifdef W `define DEPTH 4\n`endif\nx = `DEPTH;';
    const r = one(src);
    expect(r.source).toContain('wire [8-1:0] v;');
    expect(r.source).toContain('x = 4;');
    expect(r.warnings).toEqual([]);
  });

  it('still reports a conditional left open', () => {
    expect(one('a; `ifdef W b;', { W: '' }).warnings).toContain('unterminated `ifdef');
  });
});
