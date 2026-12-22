// Generate constructs without `generate ... endgenerate` (optional since
// Verilog-2005 and usually left out in SystemVerilog), and `case` among
// generate items. Both used to be syntax errors.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const strip = (v: unknown): unknown =>
  JSON.parse(JSON.stringify(v, (k, x) => (k === 'loc' ? undefined : x)));

const CASES: { name: string; src: string; expect: string[] }[] = [
  {
    name: 'a bare for with an inline genvar, and a bare if inside it',
    src: `module t;
  logic [7:0] a = 8'h07;
  wire [7:0] y;
  for (genvar i = 0; i < 8; i++) begin : g
    if (i == 0) assign y[i] = 1'b0;
    else assign y[i] = a[i-1];
  end
  initial begin #1 $display("%h", y); $finish; end
endmodule`,
    expect: ['0e'],
  },
  {
    name: 'a bare if / else if / else on a parameter, with instances',
    src: `module leaf #(parameter int K = 0) (output logic [7:0] y);
  assign y = K;
endmodule
module pick #(parameter int M = 0) (output logic [7:0] y);
  if (M == 0) begin : zero
    leaf #(.K(10)) u(.y(y));
  end else if (M == 1) begin : one
    leaf #(.K(20)) u(.y(y));
  end else begin : other
    leaf #(.K(30)) u(.y(y));
  end
endmodule
module t;
  wire [7:0] a, b, c;
  pick #(.M(0)) p0(.y(a));
  pick #(.M(1)) p1(.y(b));
  pick #(.M(7)) p2(.y(c));
  initial begin #1 $display("%0d %0d %0d", a, b, c); $finish; end
endmodule`,
    expect: ['10 20 30'],
  },
  {
    name: 'generate case: several values on an arm, default first, no arm taken',
    src: `module t;
  localparam int M = 3;
  int r, q, d = 5;
  generate
    case (M)
      0: initial r = 1;
      1, 3: begin : x initial r = 2; end
      default: initial r = 3;
    endcase
  endgenerate
  case (M)
    default: initial q = 9;
    3: initial q = 4;
  endcase
  case (M)
    0: initial d = 1;
  endcase
  initial begin #1 $display("%0d %0d %0d", r, q, d); $finish; end
endmodule`,
    expect: ['2 4 5'],
  },
  {
    name: 'a generate case inside a generate for picks per iteration',
    src: `module t;
  wire [3:0] y;
  for (genvar i = 0; i < 4; i++) begin : g
    case (i % 3)
      0: assign y[i] = 1'b1;
      1: assign y[i] = 1'b0;
      default: assign y[i] = 1'b1;
    endcase
  end
  initial begin #1 $display("%b", y); $finish; end
endmodule`,
    expect: ['1101'],
  },
];

describe('generate constructs without the keyword, and generate case', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runOurs(c.src)).toEqual(c.expect);
      expect(runOurs(c.src, true)).toEqual(c.expect);
    });
  }

  it('a bare construct is the tree of the bracketed one', () => {
    const body = `for (genvar i = 0; i < 2; i++) begin : g if (i == 0) assign y[i] = 1'b0; end`;
    const bare = parse(`module t; wire [1:0] y; ${body} endmodule`);
    const bracketed = parse(`module t; wire [1:0] y; generate ${body} endgenerate endmodule`);
    expect(strip(bare)).toEqual(strip(bracketed));
  });

  it('a generate case is the chain of ifs that says the same', () => {
    const asCase = parse(`module t; localparam K = 1; wire y;
      case (K) 0, 2: assign y = 1'b0; 1: assign y = 1'b1; default: assign y = 1'bx; endcase endmodule`);
    const asIfs = parse(`module t; localparam K = 1; wire y;
      if (K === 0 || K === 2) assign y = 1'b0; else if (K === 1) assign y = 1'b1; else assign y = 1'bx; endmodule`);
    expect(strip(asCase)).toEqual(strip(asIfs));
  });

  it('refuses two defaults, and still reads a procedural case as a statement', () => {
    expect(() =>
      parse(`module t; case (1) default: wire a; default: wire b; endcase endmodule`),
    ).toThrow('more than one default');
    expect(
      runOurs(`module t; reg [1:0] s; initial begin s = 2;
        case (s) 2: $display("two"); default: $display("other"); endcase $finish; end endmodule`),
    ).toEqual(['two']);
  });
});

describe.skipIf(!hasIcarus())('generate without the keyword matches Icarus', () => {
  for (const c of CASES) {
    it(c.name, () => {
      expect(runIcarus(c.src, '-g2012')).toEqual(c.expect);
    });
  }
});
