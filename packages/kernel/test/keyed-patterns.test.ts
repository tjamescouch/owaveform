// Keyed assignment patterns (IEEE 1800-2017 10.9): `'{default: e}`,
// `'{name: e}`, `'{index: e}`. Icarus 13.0 does not read them, so each keyed
// program is held to its own positional spelling: the two must print the same
// here, and the positional one must print the same in Icarus.
// (The array read on the right-hand side is its last word: Icarus writes the
// words one at a time, so a pattern that reads a word it has already written
// sees the new value there, where the standard and owaveform read them all
// first.)
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const DECLS = `
  typedef struct packed { logic [3:0] hi; logic [3:0] lo; } p_t;
  typedef struct packed { p_t a; logic [1:0][3:0] v; logic f; } q_t;
  localparam int K = 2;
  p_t p, d; q_t q;
  logic [7:0] n [3:0];
  logic [7:0] g [2][3];
  logic [3:0][3:0] pk;
  logic [3:0] bits;
  int x;`;
const SHOW = `
    #1 $display("%h %h %h", p, d, q);
    $display("%0d %0d %0d %0d %0d %0d", m[0], m[3], n[0], n[2], n[3], g[1][2]);
    $display("%h %b", pk, bits);`;
const SHOW2 = `
    #1 $display("%h %0d %0d %0d", p, m[0], m[1], m[2]);
    $finish;`;

const KEYED = `module t;${DECLS}
  logic [7:0] m [0:3] = '{default: 8'd9};
  initial begin
    x = 1;
    p = '{hi: 4'd3, lo: 4'd4};
    d = '{default: '1};
    q = '{f: 1'b1, default: 4'd5};
    n = '{0: 8'd1, K: 8'd7, default: 8'd2};
    g = '{default: 8'd6};
    pk = '{3: 4'ha, default: 4'h1};
    bits = '{0: 1'b1, default: 1'b0};${SHOW}
    p = '{lo: x ? 4'd8 : 4'd9, hi: p.lo};
    m = '{1: 8'd5, default: m[3] + 8'd1};${SHOW2}
  end
endmodule`;

const POSITIONAL = `module t;${DECLS}
  logic [7:0] m [0:3] = '{8'd9, 8'd9, 8'd9, 8'd9};
  initial begin
    x = 1;
    p = '{4'd3, 4'd4};
    d = '{4'hf, 4'hf};
    q = '{'{4'd5, 4'd5}, '{4'd5, 4'd5}, 1'b1};
    n = '{8'd2, 8'd7, 8'd2, 8'd1};
    g = '{'{8'd6, 8'd6, 8'd6}, '{8'd6, 8'd6, 8'd6}};
    pk = '{4'ha, 4'h1, 4'h1, 4'h1};
    bits = '{1'b0, 1'b0, 1'b0, 1'b1};${SHOW}
    p = '{p.lo, x ? 4'd8 : 4'd9};
    m = '{m[3] + 8'd1, 8'd5, m[3] + 8'd1, m[3] + 8'd1};${SHOW2}
  end
endmodule`;

const EXPECT = ['34 ff 0aaab', '9 9 1 7 2 6', 'a111 0001', '48 10 5 10'];

const refuses = (body: string, message: string) =>
  expect(() =>
    runOurs(`module t;${DECLS}
  typedef union packed { logic [7:0] w; p_t s; } u_t; u_t u;
  logic [7:0] m [0:3];
  initial begin ${body} $finish; end endmodule`),
  ).toThrow(message);

describe('keyed assignment patterns', () => {
  it('print what their positional spelling prints', () => {
    expect(runOurs(POSITIONAL)).toEqual(EXPECT);
    expect(runOurs(KEYED)).toEqual(EXPECT);
    expect(runOurs(KEYED, true)).toEqual(EXPECT);
  });

  it('parse to one key for each item, null for default', () => {
    const src = `module t; logic [7:0] m [0:3]; initial m = '{1: 8'd5, default: a ? b : c}; endmodule`;
    const found: { keys?: unknown[]; items: unknown[] }[] = [];
    JSON.stringify(parse(src), (_k, v) => {
      if (v && typeof v === 'object' && v.type === 'pattern') found.push(v);
      return v;
    });
    expect(found[0].keys).toMatchObject([{ type: 'num', value: 1 }, null]);
    expect(found[0].items).toMatchObject([{ type: 'num' }, { type: 'cond' }]);
    // a conditional alone is still one positional item
    const pos: { keys?: unknown[] }[] = [];
    JSON.stringify(
      parse(`module t; logic [0:0] v; initial v = '{a ? b : c}; endmodule`),
      (_k, v) => {
        if (v && typeof v === 'object' && v.type === 'pattern') pos.push(v);
        return v;
      },
    );
    expect(pos[0].keys).toBeUndefined();
  });

  it('refuses a pattern that is not well formed, by name', () => {
    refuses(`p = '{hi: 4'd1, top: 4'd2};`, "names 'top', which is not a member");
    refuses(`p = '{hi: 4'd1, hi: 4'd2};`, "gives member 'hi' twice");
    refuses(`p = '{hi: 4'd1};`, "no value for member 'lo' and no default");
    refuses(`p = '{default: 4'd1, default: 4'd2};`, 'more than one default');
    refuses(`p = '{0: 4'd1, default: 4'd2};`, 'keyed by member name or default');
    refuses(`u = '{default: 8'd1};`, 'packed union assignment pattern cannot be keyed');
    refuses(`m = '{4: 8'd1, default: 8'd0};`, 'index 4 is outside [0:3]');
    refuses(`m = '{1: 8'd1, 1: 8'd2, default: 8'd0};`, 'gives index 1 twice');
    refuses(`m = '{1: 8'd1};`, 'no value for index 0 and no default');
    // keyed throughout or not at all
    expect(() =>
      parse(`module t; logic [7:0] m [0:1]; initial m = '{8'd1, default: 8'd0}; endmodule`),
    ).toThrow();
  });
});

describe.skipIf(!hasIcarus())(
  'keyed assignment patterns: the positional spelling in Icarus',
  () => {
    it('prints the same', () => {
      expect(runIcarus(POSITIONAL, '-g2012')).toEqual(EXPECT);
    });
  },
);
