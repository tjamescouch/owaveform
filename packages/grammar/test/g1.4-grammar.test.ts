import { describe, expect, it } from 'vitest';
import { parse } from '../src/index.js';
import type { Assign, GateInst, Initial, TaskDecl, While, Repeat, TaskCall } from '../src/ast.js';

describe('G1.4 grammar constructs', () => {
  it('parses left-hand concatenation in assign, blocking, and non-blocking statements', () => {
    const ast = parse(`
      module m(input [3:0] a, b, output cout, output [3:0] sum);
        reg x, y;
        reg [1:0] z;
        assign {cout, sum} = a + b;
        initial begin
          {x, y, z} = 4'b1011;
          {{x, y}, z[1:0]} <= 4'b0101;
        end
      endmodule
    `);
    const items = ast.modules[0].items;
    const asgn = items.find((i): i is Assign => i.type === 'assign')!;
    expect(asgn.lv.parts?.map((p) => p.name)).toEqual(['cout', 'sum']);
    const init = items.find((i): i is Initial => i.type === 'initial')!;
    expect(init.body.type).toBe('block');
    if (init.body.type === 'block') {
      const s0 = init.body.stmts[0];
      const s1 = init.body.stmts[1];
      expect(s0.type).toBe('ba');
      expect(s1.type).toBe('nba');
      if (s0.type === 'ba') expect(s0.lv.parts?.map((p) => p.name)).toEqual(['x', 'y', 'z']);
      if (s1.type === 'nba') {
        expect(s1.lv.parts?.length).toBe(2);
        expect(s1.lv.parts?.[0].parts?.map((p) => p.name)).toEqual(['x', 'y']);
        expect(s1.lv.parts?.[1].name).toBe('z');
      }
    }
  });

  it('parses built-in gate primitives including multi-input and multi-output not/buf', () => {
    const ast = parse(`
      module m(input a, b, c, output y1, y2, y3, y4, y5, y6, y7, y8, y9);
        and g1(y1, a, b, c);
        nand (y2, a, b);
        or g3(y3, a, b);
        nor (y4, a, b);
        xor g5(y5, a, b);
        xnor (y6, a, b);
        not (y7, y8, a);
        buf g8(y9, a);
      endmodule
    `);
    const gates = ast.modules[0].items.filter((i): i is GateInst => i.type === 'gate');
    expect(gates.map((g) => g.gate)).toEqual([
      'and',
      'nand',
      'or',
      'nor',
      'xor',
      'xnor',
      'not',
      'buf',
    ]);
    expect(gates[0].inst).toBe('g1');
    expect(gates[0].outs.map((o) => o.name)).toEqual(['y1']);
    expect(gates[0].ins.length).toBe(3);
    expect(gates[6].outs.map((o) => o.name)).toEqual(['y7', 'y8']);
    expect(gates[6].ins.length).toBe(1);
  });

  it('parses ** with higher precedence than * and lower than unary -, left-associative', () => {
    const ast = parse(`
      module m;
        localparam A = -2 ** 2;
        localparam B = 2 ** 3 ** 2;
        localparam C = 3 * 2 ** 4;
      endmodule
    `);
    const params = ast.modules[0].items.filter((i) => i.type === 'paramdecl');
    // -2 ** 2 => (-2) ** 2
    const aExpr = params[0].params[0].value;
    expect(aExpr.type).toBe('bin');
    if (aExpr.type === 'bin') {
      expect(aExpr.op).toBe('**');
      expect(aExpr.l.type).toBe('un');
    }
    // 2 ** 3 ** 2 => (2 ** 3) ** 2
    const bExpr = params[1].params[0].value;
    expect(bExpr.type).toBe('bin');
    if (bExpr.type === 'bin') {
      expect(bExpr.op).toBe('**');
      expect(bExpr.l.type).toBe('bin');
    }
    // 3 * 2 ** 4 => 3 * (2 ** 4)
    const cExpr = params[2].params[0].value;
    expect(cExpr.type).toBe('bin');
    if (cExpr.type === 'bin') {
      expect(cExpr.op).toBe('*');
      expect(cExpr.r.type).toBe('bin');
      if (cExpr.r.type === 'bin') expect(cExpr.r.op).toBe('**');
    }
  });

  it('parses while, repeat, ANSI and non-ANSI tasks, and task calls', () => {
    const ast = parse(`
      module m;
        reg [7:0] x, y;
        task t_ansi(input [7:0] a, output [7:0] b, inout [7:0] c);
          reg [7:0] tmp;
          begin
            tmp = a + c;
            b = tmp;
            c = c + 1;
          end
        endtask

        task t_old;
          input [7:0] a;
          output [7:0] b;
          begin
            #5 b = a;
          end
        endtask

        task t_noargs;
          #1 x = x + 1;
        endtask

        initial begin
          while (x < 4) x = x + 1;
          repeat (3) #1 y = y + 1;
          t_ansi(8'd1, y, x);
          t_noargs;
          t_noargs();
        end
      endmodule
    `);
    const tasks = ast.modules[0].items.filter((i): i is TaskDecl => i.type === 'task');
    expect(tasks.map((t) => t.name)).toEqual(['t_ansi', 't_old', 't_noargs']);
    expect(tasks[0].ports.map((p) => `${p.dir}:${p.name}`)).toEqual([
      'input:a',
      'output:b',
      'inout:c',
    ]);
    expect(tasks[0].decls.length).toBe(1);
    expect(tasks[1].ports.map((p) => `${p.dir}:${p.name}`)).toEqual(['input:a', 'output:b']);

    const init = ast.modules[0].items.find((i): i is Initial => i.type === 'initial')!;
    if (init.body.type === 'block') {
      expect((init.body.stmts[0] as While).type).toBe('while');
      expect((init.body.stmts[1] as Repeat).type).toBe('repeat');
      const calls = init.body.stmts.slice(2) as TaskCall[];
      expect(calls.map((c) => `${c.type}:${c.name}:${c.args.length}`)).toEqual([
        'taskcall:t_ansi:3',
        'taskcall:t_noargs:0',
        'taskcall:t_noargs:0',
      ]);
    }
  });
});
