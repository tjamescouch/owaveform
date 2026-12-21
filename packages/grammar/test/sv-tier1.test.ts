import { describe, expect, it } from 'vitest';
import { parse, preprocess } from '../src/index.js';

describe('SystemVerilog Tier 1: preprocessor & grammar', () => {
  it('expands function-like macros with default arguments, token pasting, stringification, and multi-line continuations', () => {
    const src = [
      '`define PASTE(a, b) a``_``b',
      '`define STR(x) `"tag=x`"',
      '`define ADD3(a, b = 10, c = 20) \\',
      '  ((a) + (b) + (c))',
      'module m;',
      '  int `PASTE(sig, val) = `ADD3(5) + `ADD3(1, 2) + `ADD3(1, 2, 3);',
      '  initial $display("%0d %s", sig_val, `STR(ok));',
      'endmodule : m',
    ].join('\n');
    const pp = preprocess(src, { file: 'test.sv' });
    expect(pp.warnings).toEqual([]);
    expect(pp.lineMap.length).toBe(pp.source.split('\n').length);
    expect(pp.source).toContain(
      'int sig_val = ((5) + (10) + (20)) + ((1) + (2) + (20)) + ((1) + (2) + (3));',
    );
    expect(pp.source).toContain('"tag=ok"');
    const ast = parse(pp.source);
    expect(ast.modules[0].name).toBe('m');
    expect(ast.modules[0].endLabel).toBe('m');
  });

  it('handles `ifdef / `elsif / `else / `endif chains cleanly', () => {
    const src = [
      '`define MODE_B',
      '`ifdef MODE_A',
      '  localparam int M = 1;',
      '`elsif MODE_B',
      '  localparam int M = 2;',
      '`elsif MODE_C',
      '  localparam int M = 3;',
      '`else',
      '  localparam int M = 4;',
      '`endif',
    ].join('\n');
    const pp = preprocess(src);
    expect(pp.source).toContain('localparam int M = 2;');
    expect(pp.source).not.toContain('M = 1');
    expect(pp.source).not.toContain('M = 3');
    expect(pp.source).not.toContain('M = 4');
  });

  it('rejects mismatched endmodule, endfunction, endtask, and block end-labels', () => {
    expect(() => parse('module a; endmodule : b')).toThrow(/does not match/);
    expect(() =>
      parse('module a; function int f(input int x); f = x; endfunction : g endmodule'),
    ).toThrow(/does not match/);
    expect(() => parse('module a; task tk; endtask : other endmodule')).toThrow(/does not match/);
    expect(() => parse('module a; initial begin : b1 end : b2 endmodule')).toThrow(
      /does not match/,
    );
  });

  it('parses 2-state types, signed/unsigned modifiers, typed parameters, type parameters, and static casts', () => {
    const src = `
      module sub #(
        parameter int W = 8,
        parameter byte unsigned BIAS = 250,
        parameter type T = shortint
      ) (
        input logic [W-1:0] a,
        output T y
      );
        assign y = T'(signed'(a)) + T'(BIAS) + T'((W + 2)'(4'hf));
      endmodule : sub
    `;
    const ast = parse(src);
    expect(ast.modules[0].params).toHaveLength(3);
    expect(ast.modules[0].params[2].isType).toBe(true);
    expect(ast.modules[0].ports[1]).toMatchObject({
      type: 'ansi',
      dir: 'output',
      tname: 'T',
      name: 'y',
    });
  });

  it('preserves Verilog-2001 contextual identifiers for byte, shortint, int, longint, bit, logic, type (F121/F128)', () => {
    const src = `
      module v2001(input byte, input shortint, input int, input longint, input bit, output reg logic);
        wire [3:0] type = {byte, shortint, int, longint};
        always @(*) logic = bit ^ (^type);
      endmodule
    `;
    const ast = parse(src);
    expect(ast.modules[0].ports.map((p) => p.name)).toEqual([
      'byte',
      'shortint',
      'int',
      'longint',
      'bit',
      'logic',
    ]);
  });
});
