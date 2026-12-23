import { describe, it, expect } from 'vitest';
import { parse } from '../src/index.js';
import type {
  Always,
  Assign,
  Block,
  Case,
  Decl,
  Delay,
  FunctionDecl,
  If,
  Initial,
  Inst,
  Module,
  Nba,
  Ba,
  ParamDecl,
  SysCall,
} from '../src/ast.js';

const first = (src: string): Module => parse(src).modules[0];
const wrap = (body: string) => first(`module t(input clk);\n${body}\nendmodule`);

describe('grammar acceptance (Phase 0 subset)', () => {
  it('parses a minimal module', () => {
    const m = first('module m(); endmodule');
    expect(m.type).toBe('module');
    expect(m.name).toBe('m');
    expect(m.ports).toEqual([]);
  });

  it('disambiguates NBA <= from relational <=', () => {
    const m = wrap(`always @(posedge clk) q <= a <= b;`);
    const always = m.items[0] as Always;
    const nba = always.body as Nba;
    expect(nba.type).toBe('nba');
    expect(nba.expr).toMatchObject({ type: 'bin', op: '<=' });
  });

  it('parses else-if chains', () => {
    const m = wrap(`always @(posedge clk) begin
        if (a) q <= 1; else if (b) q <= 2; else q <= 3;
      end`);
    const blk = (m.items[0] as Always).body as Block;
    const ifStmt = blk.stmts[0] as If;
    expect(ifStmt.type).toBe('if');
    const elseIf = ifStmt.else as If;
    expect(elseIf.type).toBe('if');
    expect(elseIf.else).not.toBeNull();
  });

  it('parses part-select on the LHS', () => {
    const m = wrap(`always @(posedge clk) q[3:0] <= 4'd9;`);
    const nba = (m.items[0] as Always).body as Nba;
    expect(nba.lv.name).toBe('q');
    expect(nba.lv.sel).toMatchObject({ type: 'part' });
  });

  it('parses async reset sensitivity with rst_n', () => {
    const m = wrap(`always @(posedge clk or negedge rst_n) q <= 0;`);
    const always = m.items[0] as Always;
    expect(always.sens).toEqual([
      { edge: 'posedge', sig: 'clk' },
      { edge: 'negedge', sig: 'rst_n' },
    ]);
  });

  it('parses replication (sign-extension idiom)', () => {
    const m = wrap(`assign y = {{8{instr[7]}}, instr[7:0]};`);
    const cat = (m.items[0] as Assign).expr as { type: string; parts: unknown[] };
    expect(cat.type).toBe('concat');
    expect(cat.parts[0]).toMatchObject({ type: 'repl', count: { type: 'num', value: 8 } });
  });

  it('parses concat and reduction (supported subset)', () => {
    const m = wrap(`assign y = {a, b[1:0], 2'b01};\nassign z = &c ^ |d;`);
    expect((m.items[0] as Assign).expr).toMatchObject({ type: 'concat' });
    expect((m.items[1] as Assign).expr).toMatchObject({ type: 'bin', op: '^' });
  });

  it('parses non-ANSI port declarations', () => {
    const m = first(`module t(clk, q);
      input clk;
      output reg [3:0] q;
    endmodule`);
    expect(m.ports).toEqual([
      { type: 'plain', name: 'clk' },
      { type: 'plain', name: 'q' },
    ]);
    expect(m.items[1] as Decl).toMatchObject({ type: 'decl', dir: 'output', kind: 'reg' });
  });

  it('handles line and block comments', () => {
    const m = first(`// header comment
    module t(input clk /* inline */, input d);
      /* block
         comment */
      assign y = d; // trailing
    endmodule`);
    expect(m.ports).toHaveLength(2);
    expect(m.items).toHaveLength(1);
  });

  it('parses sized literals in all bases', () => {
    const m = wrap(
      `assign a = 8'hFF;\nassign b = 4'b1010;\nassign c = 10'd512;\nassign d = 6'o77;`,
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
    expect(first('module modul_e(); endmodule').name).toBe('modul_e');
    // prefix keywords must not swallow longer identifiers
    const m = wrap('assign endx = casex_v + default_1;');
    expect((m.items[0] as Assign).lv.name).toBe('endx');
  });

  it('parses blocking vs non-blocking assignment distinctly', () => {
    const m = wrap(`always @(posedge clk) begin
        x = a + 1;
        y <= x;
      end`);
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

describe('grammar Phase 1: parameters', () => {
  it('parses an ANSI parameter header', () => {
    const m = first(`module m #(parameter N = 4, W = 8) (input clk); endmodule`);
    expect(m.params).toMatchObject([
      { name: 'N', value: { type: 'num', value: 4 } },
      { name: 'W', value: { type: 'num', value: 8 } },
    ]);
  });

  it('parses parameter and localparam items', () => {
    const m = wrap(`parameter N = 4;\nlocalparam [3:0] MAX = N - 1, MIN = 0;`);
    const p0 = m.items[0] as ParamDecl;
    const p1 = m.items[1] as ParamDecl;
    expect(p0).toMatchObject({ type: 'paramdecl', kind: 'parameter' });
    expect(p1.kind).toBe('localparam');
    expect(p1.params.map((p) => p.name)).toEqual(['MAX', 'MIN']);
  });
});

describe('grammar Phase 1: case', () => {
  it('parses case with multi-expr items and default', () => {
    const m = wrap(`always @(posedge clk) begin
      case (s)
        2'd0, 2'd1: q <= 1;
        2'd2: q <= 2;
        default: q <= 0;
      endcase
    end`);
    const cs = ((m.items[0] as Always).body as Block).stmts[0] as Case;
    expect(cs.kind).toBe('case');
    expect(cs.items).toHaveLength(3);
    expect(cs.items[0].exprs).toHaveLength(2);
    expect(cs.items[2].exprs).toBeNull();
  });

  it('parses casez/casex and records don-t-care masks', () => {
    const m = wrap(`always @(posedge clk) begin
      casez (s)
        4'b1???: q <= 1;
        default: q <= 0;
      endcase
      casex (s)
        4'b1xx0: q <= 2;
        default: q <= 0;
      endcase
    end`);
    const blk = (m.items[0] as Always).body as Block;
    const cz = blk.stmts[0] as Case;
    const cx = blk.stmts[1] as Case;
    expect(cz.kind).toBe('casez');
    expect(cz.items[0].exprs![0]).toMatchObject({ type: 'num', value: 0b1000, zmask: 0b0111 });
    expect(cx.kind).toBe('casex');
    expect(cx.items[0].exprs![0]).toMatchObject({ type: 'num', value: 0b1000, xmask: 0b0110 });
  });
});

describe('grammar Phase 1: hierarchy', () => {
  it('parses multiple modules per source', () => {
    const d = parse(`module a(); endmodule\nmodule b(); endmodule`);
    expect(d.modules.map((m) => m.name)).toEqual(['a', 'b']);
  });

  it('parses named and positional instantiation with parameter override', () => {
    const m = wrap(`stage #(.W(8)) u0 (.clk(clk), .d(x), .q(y));
      stage u1 (clk, y, z);
      stage #(4) u2 (clk, z, w);`);
    const u0 = m.items[0] as Inst;
    expect(u0).toMatchObject({ type: 'inst', mod: 'stage', inst: 'u0' });
    expect(u0.params).toMatchObject([{ name: 'W', expr: { type: 'num', value: 8 } }]);
    expect(u0.conns.map((c) => c.name)).toEqual(['clk', 'd', 'q']);
    const u1 = m.items[1] as Inst;
    expect(u1.conns.map((c) => c.name)).toEqual([null, null, null]);
    const u2 = m.items[2] as Inst;
    expect(u2.params).toMatchObject([{ name: null, expr: { type: 'num', value: 4 } }]);
  });

  it('parses unconnected ports', () => {
    const m = wrap(`stage u0 (.clk(clk), .q());`);
    expect((m.items[0] as Inst).conns[1]).toEqual({ name: 'q', expr: null });
  });
});

describe('grammar Phase 1: initial, delays, system tasks', () => {
  it('parses initial blocks with # delays', () => {
    const m = wrap(`initial begin
      clk = 0;
      #5 clk = 1;
      #5;
      $finish;
    end`);
    const init = m.items[0] as Initial;
    expect(init.type).toBe('initial');
    const blk = init.body as Block;
    expect(blk.stmts[1] as Delay).toMatchObject({ type: 'delay', n: 5 });
    expect((blk.stmts[1] as Delay).stmt).toMatchObject({ type: 'ba' });
    expect((blk.stmts[2] as Delay).stmt).toBeNull();
    expect(blk.stmts[3] as SysCall).toMatchObject({ type: 'syscall', name: 'finish' });
  });

  it('parses parenthesized and parameter delay expressions', () => {
    const m = wrap(`localparam D = 10;
      initial begin
        #(10);
        #(2 * D) clk = 1;
        #D clk = 0;
        $finish;
      end`);
    const init = m.items[1] as Initial;
    const blk = init.body as Block;
    expect(blk.stmts[0] as Delay).toMatchObject({
      type: 'delay',
      expr: { type: 'num', value: 10 },
      stmt: null,
    });
    expect(blk.stmts[1] as Delay).toMatchObject({
      type: 'delay',
      expr: { type: 'bin', op: '*' },
      stmt: { type: 'ba' },
    });
    expect(blk.stmts[2] as Delay).toMatchObject({
      type: 'delay',
      expr: { type: 'id', name: 'D' },
      stmt: { type: 'ba' },
    });
  });

  it('parses $display with strings and $time/$random in expressions', () => {
    const m = wrap(`initial begin
      x = $random;
      y = $random(seed);
      $display("count=%d at %t", count, $time);
    end`);
    const blk = (m.items[0] as Initial).body as Block;
    expect((blk.stmts[0] as { expr: unknown }).expr).toMatchObject({ type: 'sys', name: 'random' });
    expect((blk.stmts[1] as { expr: unknown }).expr).toMatchObject({
      type: 'sys',
      name: 'random',
      args: [{ type: 'id', name: 'seed' }],
    });
    const call = blk.stmts[2] as SysCall;
    expect(call.name).toBe('display');
    expect(call.args[0]).toMatchObject({ type: 'str', value: 'count=%d at %t' });
    expect(call.args[2]).toMatchObject({ type: 'sys', name: 'time' });
  });
});

describe('grammar Phase 1: sensitivity, memories, functions', () => {
  it('parses always @(*) and @* and level sensitivity', () => {
    const m = wrap(`always @(*) y = a + b;
      always @* z = a;
      always @(a or b) w = a & b;`);
    expect((m.items[0] as Always).sens).toBe('*');
    expect((m.items[1] as Always).sens).toBe('*');
    expect((m.items[2] as Always).sens).toEqual([
      { edge: null, sig: 'a' },
      { edge: null, sig: 'b' },
    ]);
  });

  it('parses memory declarations', () => {
    const m = wrap(`reg [7:0] mem [0:255];\nreg [7:0] plain = 1;`);
    const d = m.items[0] as Decl;
    expect(d.dims![0]).toMatchObject({
      msb: { type: 'num', value: 0 },
      lsb: { type: 'num', value: 255 },
    });
    expect((m.items[1] as Decl).dims![0]).toBeNull();
  });

  it('parses a function returning an integer kind, with its signedness', () => {
    const fn = (decl: string) => wrap(decl).items.find((i) => i.type === 'function');
    // `function integer f` was a syntax error: the rule asked for white space twice
    expect(fn('function integer f(input integer a); f = a; endfunction')).toMatchObject({
      name: 'f',
      signed: true,
      retType: { t: 'net', kind: 'integer', signed: true },
    });
    expect(fn('function integer f; input integer a; f = a; endfunction')).toMatchObject({
      name: 'f',
      retType: { t: 'net', kind: 'integer', signed: true },
    });
    expect(fn('function int unsigned g(input int a); return a; endfunction')).toMatchObject({
      name: 'g',
      retType: { t: 'net', kind: 'int', signed: false },
    });
    expect(fn('function automatic longint h(input int a); return a; endfunction')).toMatchObject({
      name: 'h',
      automatic: true,
      retType: { t: 'net', kind: 'longint', signed: true },
    });
    // a name that merely starts with a kind is still a name
    expect(
      fn('function [3:0] integerish(input [3:0] a); integerish = a; endfunction'),
    ).toMatchObject({ name: 'integerish' });
  });

  it('parses function declarations and calls', () => {
    const m = wrap(`function [7:0] gray;
      input [7:0] v;
      gray = v ^ (v >> 1);
    endfunction
    assign g = gray(count);`);
    const f = m.items[0] as FunctionDecl;
    expect(f).toMatchObject({ type: 'function', name: 'gray' });
    expect(f.inputs).toMatchObject([{ name: 'v' }]);
    expect((m.items[1] as Assign).expr).toMatchObject({ type: 'call', name: 'gray' });
  });
});

describe('grammar CPU milestone: signed, selects, loops, case equality', () => {
  it('parses signed ports and >>> arithmetic shift', () => {
    const m = first(`module alu(input signed [15:0] A, output reg [15:0] C);
      always @(*) C = A >>> 1;
    endmodule`);
    expect(m.ports[0]).toMatchObject({ type: 'ansi', signed: true });
    const always = m.items[0] as Always;
    expect((always.body as Ba).expr).toMatchObject({ type: 'bin', op: '>>>' });
  });

  it('parses indexed part-selects on both sides', () => {
    const m = wrap(`always @(posedge clk) register[16*addr +: 16] <= data;
      assign d1 = register[16*a1 +: 16];
      assign d2 = w[15 -: 8];`);
    const nba = (m.items[0] as Always).body as Nba;
    expect(nba.lv.sel).toMatchObject({ type: 'plus', width: { type: 'num', value: 16 } });
    expect((m.items[1] as Assign).expr).toMatchObject({ type: 'sel', sel: { type: 'plus' } });
    expect((m.items[2] as Assign).expr).toMatchObject({ type: 'sel', sel: { type: 'minus' } });
  });

  it('parses integer declarations and for loops', () => {
    const m = wrap(`integer i;
      initial begin
        for (i = 0; i < 256; i = i + 1) mem[i] = 0;
      end`);
    expect(m.items[0]).toMatchObject({ type: 'decl', kind: 'integer', signed: true });
    const blk = (m.items[1] as Initial).body as Block;
    expect(blk.stmts[0]).toMatchObject({
      type: 'for',
      init: { lv: { name: 'i' } },
      cond: { type: 'bin', op: '<' },
    });
  });

  it('parses case equality with z literals', () => {
    const m = wrap(`assign driven = data !== 16'bz;\nassign same = a === b;`);
    expect((m.items[0] as Assign).expr).toMatchObject({ type: 'bin', op: '!==' });
    expect((m.items[1] as Assign).expr).toMatchObject({ type: 'bin', op: '===' });
  });

  it('keeps signed/integer/for out of identifiers', () => {
    const m = wrap('assign signed_x = for_now + integer_ish;');
    expect((m.items[0] as Assign).lv.name).toBe('signed_x');
  });
});

describe('grammar performance (F48)', () => {
  it('parses a 64-deep nested parenthesized ternary in linear time', () => {
    // the shape sel2rtl's priority encoder emits; the unfactored Ternary
    // rule reparsed the left side per level, exponential in depth
    let e = `7'd64`;
    for (let i = 63; i >= 0; i--) e = `b${i} ? 7'd${i} : (` + e + ')';
    const t = Date.now();
    const d = parse(`module m;\n  assign pred = ${e};\nendmodule\n`);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(d).toBeTruthy();
  });
});

describe('$unit top-level declarations and implicit-direction task/function ports', () => {
  it('parses file-scope parameter, typedef, and function before modules', () => {
    const d = parse(`
      parameter W = 16;
      typedef logic [W-1:0] word_t;
      function automatic word_t inc(word_t x);
        return x + 1;
      endfunction
      module m(input word_t a, output word_t y);
        assign y = inc(a);
      endmodule
    `);
    expect(d.topItems?.length).toBe(4);
    expect(d.modules.map((m) => m.name)).toEqual(['m']);
  });

  it('parses implicit-direction ranged ports in tasks and functions', () => {
    const m = wrap(`
      task check([7:0] a, signed [7:0] b);
        $display("%0d %0d", a, b);
      endtask
      function [7:0] add8([7:0] x, [7:0] y);
        add8 = x + y;
      endfunction
    `);
    expect(m.items.length).toBe(2);
  });
});
