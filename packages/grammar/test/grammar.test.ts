import { describe, it, expect } from 'vitest';
import { parse } from '../src/index.js';
import type { Always, Assign, Block, Decl, If, Nba, Ba } from '../src/ast.js';

const wrap = (body: string) => `module t(input clk);\n${body}\nendmodule`;

describe('grammar acceptance', () => {
  it('parses a minimal module', () => {
    const m = parse('module m(); endmodule');
    expect(m.type).toBe('module');
    expect(m.name).toBe('m');
    expect(m.ports).toEqual([]);
  });

  it('disambiguates NBA <= from relational <=', () => {
    const m = parse(wrap(`always @(posedge clk) q <= a <= b;`));
    const always = m.items[0] as Always;
    const nba = always.body as Nba;
    expect(nba.type).toBe('nba');
    expect(nba.expr).toMatchObject({ type: 'bin', op: '<=' });
  });

  it('parses else-if chains', () => {
    const m = parse(
      wrap(`always @(posedge clk) begin
        if (a) q <= 1; else if (b) q <= 2; else q <= 3;
      end`),
    );
    const blk = (m.items[0] as Always).body as Block;
    const ifStmt = blk.stmts[0] as If;
    expect(ifStmt.type).toBe('if');
    const elseIf = ifStmt.else as If;
    expect(elseIf.type).toBe('if');
    expect(elseIf.else).not.toBeNull();
  });

  it('parses part-select on the LHS', () => {
    const m = parse(wrap(`always @(posedge clk) q[3:0] <= 4'd9;`));
    const nba = (m.items[0] as Always).body as Nba;
    expect(nba.lv.name).toBe('q');
    expect(nba.lv.sel).toMatchObject({ type: 'part' });
  });

  it('parses async reset sensitivity with rst_n', () => {
    const m = parse(wrap(`always @(posedge clk or negedge rst_n) q <= 0;`));
    const always = m.items[0] as Always;
    expect(always.sens).toEqual([
      { edge: 'posedge', sig: 'clk' },
      { edge: 'negedge', sig: 'rst_n' },
    ]);
  });

  it('parses comma-separated sensitivity lists', () => {
    const m = parse(wrap(`always @(posedge clk, negedge rst_n) q <= 0;`));
    expect((m.items[0] as Always).sens).toHaveLength(2);
  });

  it('rejects replication (outside the subset, see SEMANTICS.md)', () => {
    expect(() => parse(wrap(`assign y = {4{1'b1}};`))).toThrow();
  });

  it('parses concat and reduction (supported subset)', () => {
    const m = parse(wrap(`assign y = {a, b[1:0], 2'b01};\nassign z = &c ^ |d;`));
    const cat = (m.items[0] as Assign).expr;
    expect(cat).toMatchObject({ type: 'concat' });
    const red = (m.items[1] as Assign).expr;
    expect(red).toMatchObject({ type: 'bin', op: '^' });
  });

  it('parses non-ANSI port declarations', () => {
    const m = parse(`module t(clk, q);
      input clk;
      output reg [3:0] q;
    endmodule`);
    expect(m.ports).toEqual([
      { type: 'plain', name: 'clk' },
      { type: 'plain', name: 'q' },
    ]);
    const decl = m.items[1] as Decl;
    expect(decl).toMatchObject({ type: 'decl', dir: 'output', kind: 'reg' });
  });

  it('handles line and block comments', () => {
    const m = parse(`// header comment
    module t(input clk /* inline */, input d);
      /* block
         comment */
      assign y = d; // trailing
    endmodule`);
    expect(m.ports).toHaveLength(2);
    expect(m.items).toHaveLength(1);
  });

  it('parses sized literals in all bases', () => {
    const m = parse(
      wrap(`assign a = 8'hFF;\nassign b = 4'b1010;\nassign c = 10'd512;\nassign d = 6'o77;`),
    );
    const vals = m.items.map((i) => (i as Assign).expr);
    expect(vals).toMatchObject([
      { type: 'num', width: 8, value: 0xff },
      { type: 'num', width: 4, value: 0b1010 },
      { type: 'num', width: 10, value: 512 },
      { type: 'num', width: 6, value: 0o77 },
    ]);
  });

  it('keeps keywords out of identifiers', () => {
    expect(() => parse('module module(); endmodule')).toThrow();
    const m = parse('module modul_e(); endmodule');
    expect(m.name).toBe('modul_e');
  });

  it('parses blocking vs non-blocking assignment distinctly', () => {
    const m = parse(
      wrap(`always @(posedge clk) begin
        x = a + 1;
        y <= x;
      end`),
    );
    const blk = (m.items[0] as Always).body as Block;
    expect((blk.stmts[0] as Ba).type).toBe('ba');
    expect((blk.stmts[1] as Nba).type).toBe('nba');
  });

  it('reports a location for parse errors', () => {
    try {
      parse('module t(input clk);\n  garbage !!!\nendmodule');
      expect.unreachable('should have thrown');
    } catch (err: any) {
      expect(err.location.start.line).toBeGreaterThanOrEqual(2);
    }
  });
});
