// `inside` and `case ... inside` (IEEE 1800-2017 11.4.13, 12.5.4). Icarus 13.0
// reads neither, so each program is held to its written-out spelling (`==?`,
// `>=`, `<=`, `||`, an `if` chain): the two must print the same here, and the
// written-out one must print the same in Icarus.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const DECLS = `
  int a;
  logic [3:0] v;
  logic [3:0] u;`;
const SET = `
    a = 5; v = 4'b1010; u = 4'b10x1;`;

const INSIDE = `module t;${DECLS}
  wire hit = v inside {4'd1, [4'd8:4'd11]};
  initial begin${SET}
    #1 $display("%b %b %b", a inside {1, 5, 9}, a inside {[6:9]}, a inside {[1:3], [5:5]});
    $display("%b %b %b", v inside {4'b1?1?}, v inside {4'b0???}, v inside {4'b00xx, 4'b101z});
    $display("%b %b %b", u inside {4'b1011}, u inside {4'b1001, 4'b1011}, u inside {4'b0000});
    $display("%b %b", hit, (a + 1) inside {6} && !(a inside {6}));
    $display("%b", a inside {[v:20]} ? 1'b1 : 1'b0);
    case (a) inside
      [0:3]: $display("low");
      4, [5:6]: $display("mid");
      default: $display("hi");
    endcase
    case (v) inside
      default: $display("none");
      4'b00??: $display("zero");
      4'b1?1?: $display("ten-ish");
    endcase
    unique case (u) inside
      4'b0000: $display("zero");
      default: $display("x matched nothing");
    endcase
    v = 4'd1;
    #1 $display("%b", hit);
    $finish;
  end
endmodule`;

const WRITTEN_OUT = `module t;${DECLS}
  wire hit = (v ==? 4'd1) || (v >= 4'd8 && v <= 4'd11);
  initial begin${SET}
    #1 $display("%b %b %b", (a ==? 1) || (a ==? 5) || (a ==? 9), (a >= 6 && a <= 9), (a >= 1 && a <= 3) || (a >= 5 && a <= 5));
    $display("%b %b %b", (v ==? 4'b1?1?), (v ==? 4'b0???), (v ==? 4'b00xx) || (v ==? 4'b101z));
    $display("%b %b %b", (u ==? 4'b1011), (u ==? 4'b1001) || (u ==? 4'b1011), (u ==? 4'b0000));
    $display("%b %b", hit, ((a + 1) ==? 6) && !(a ==? 6));
    $display("%b", (a >= v && a <= 20) ? 1'b1 : 1'b0);
    if (a >= 0 && a <= 3) $display("low");
    else if ((a ==? 4) || (a >= 5 && a <= 6)) $display("mid");
    else $display("hi");
    if (v ==? 4'b00??) $display("zero");
    else if (v ==? 4'b1?1?) $display("ten-ish");
    else $display("none");
    if (u ==? 4'b0000) $display("zero");
    else $display("x matched nothing");
    v = 4'd1;
    #1 $display("%b", hit);
    $finish;
  end
endmodule`;

const EXPECT = ['1 0 1', '1 0 1', 'x x 0', '1 1', '0', 'mid', 'ten-ish', 'x matched nothing', '1'];

describe('inside and case inside', () => {
  it('print what their written-out spelling prints', () => {
    expect(runOurs(WRITTEN_OUT)).toEqual(EXPECT);
    expect(runOurs(INSIDE)).toEqual(EXPECT);
    expect(runOurs(INSIDE, true)).toEqual(EXPECT);
  });

  it('parse to the tree of the written-out spelling', () => {
    const strip = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(v, (k, x) => (k === 'loc' ? undefined : x)));
    const expr = (e: string) => `module t; reg [3:0] a, y; initial y = ${e}; endmodule`;
    expect(strip(parse(expr("a + 1 inside {4'd3, [4'd5:4'd7]} == 1'b1")))).toEqual(
      strip(parse(expr("((a + 1 ==? 4'd3) || (a + 1 >= 4'd5 && a + 1 <= 4'd7)) == 1'b1"))),
    );
    const stmt = (s: string) => `module t; reg [3:0] a, y; initial begin ${s} end endmodule`;
    expect(
      strip(parse(stmt("case (a) inside default: y = 0; 4'd1, [4'd2:4'd3]: y = 1; endcase"))),
    ).toEqual(
      strip(parse(stmt("if ((a ==? 4'd1) || (a >= 4'd2 && a <= 4'd3)) y = 1; else y = 0;"))),
    );
  });

  it('refuses two defaults, and leaves a signal named inside alone', () => {
    expect(() =>
      parse('module t; reg a; initial case (a) inside default: ; default: ; endcase endmodule'),
    ).toThrow('more than one default');
    expect(
      runOurs(`module t; reg [3:0] inside; initial begin inside = 3;
        $display("%0d %b", inside, inside < 4); $finish; end endmodule`),
    ).toEqual(['3 1']);
  });
});

describe.skipIf(!hasIcarus())('inside: the written-out spelling in Icarus', () => {
  it('prints the same', () => {
    expect(runIcarus(WRITTEN_OUT, '-g2012')).toEqual(EXPECT);
  });
});
