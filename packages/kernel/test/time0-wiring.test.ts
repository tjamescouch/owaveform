// A declaration initialiser is not an event (`reg clk = 1;` is no posedge),
// and neither is its arrival on a net that only renames, selects from or
// inverts that variable: a port connection, `assign w = clk`, `.clk_n(~clk)`.
// Such wiring is settled before any process starts, so a module sees its
// clock input at the initial value from the start, as the module that
// declares it does. Before this, every child module saw x -> value at time
// 0 and ran its `always @(posedge clk)` once more than Icarus.
//
// Any other continuous assignment is still first evaluated at time 0, and
// its change from x is an event; Icarus 13.0 agrees for the operators
// below. (The parent's variable is not called clk: the simulator drives a
// top-level clk nobody writes.) Each case prints how many times its block ran by time 1, and is
// held to Icarus.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const tb = (decls: string, sens = 'q') => `module tb; int k = 0; ${decls}
  always @(${sens}) k = k + 1;
  initial begin #1 $display("%0d", k); $finish; end
endmodule`;

const child = (sens: string, parent: string, path = 'c.n') => `module ch (input logic ck);
  int n = 0;
  always @(${sens}) n = n + 1;
endmodule
module mid (input logic ck); ch c (ck); endmodule
module tb; ${parent}
  initial begin #1 $display("%0d", ${path}); $finish; end
endmodule`;

const QUIET: [string, string][] = [
  ['a port connection, falling', child('negedge ck', 'logic ck = 0; ch c (ck);')],
  ['a port connection, rising', child('posedge ck', 'logic ck = 1; ch c (ck);')],
  ['a port connection, any change', child('ck', 'reg ck = 1; ch c (.ck(ck));')],
  ['two levels of ports', child('negedge ck', 'logic ck = 0; mid m (ck);', 'm.c.n')],
  ['an inverted port connection', child('posedge ck', 'logic ck = 0; ch c (~ck);')],
  ['inverted twice on the way', child('negedge ck', 'logic ck = 0; wire w = ~ck; ch c (~w);')],
  ['assign w = r', tb('reg r = 0; wire q; assign q = r;', 'negedge q')],
  [
    'a chain of copies, written last first',
    tb('wire q, p, o; reg r = 1; assign q = p; assign p = o; assign o = r;'),
  ],
  ['~', tb('reg [3:0] r = 1; wire [3:0] q = ~r;')],
  ['!', tb('reg r = 1; wire q = !r;')],
  ['a reduction', tb('reg [3:0] r = 1; wire q = &r;')],
  ['a bit select', tb('reg [3:0] r = 1; wire q = r[0];')],
  ['a part select', tb('reg [3:0] r = 1; wire [1:0] q = r[1:0];')],
  ['a truncation', tb('reg [3:0] r = 1; wire q = r;')],
  ['a sign extension', tb('reg signed [3:0] r = 1; wire [7:0] q = r;')],
  ['a concatenation of one', tb('reg r = 1; wire q = {r};')],
  ['a buf gate', tb('reg r = 1; wire q; buf b (q, r);')],
  ['a not gate', tb('reg r = 1; wire q; not b (q, r);')],
];

const EVENT: [string, string][] = [
  ['an initial block', child('negedge ck', 'logic ck; initial ck = 0; ch c (ck);')],
  ['a binary operator', tb('reg r = 1; reg s = 1; wire q = r & s;')],
  ['an addition', tb("reg [3:0] r = 3; wire [3:0] q = r + 4'd1;")],
  ['a conditional', tb("reg r = 1; wire q = r ? 1'b0 : 1'b1;")],
  ['a concatenation of two', tb("reg r = 1; wire [1:0] q = {r, 1'b0};")],
  ['a unary minus', tb('reg [3:0] r = 1; wire [3:0] q = -r;')],
];

describe('wiring is settled before time 0', () => {
  for (const [name, src] of QUIET) {
    it(`no event through ${name}`, () => {
      expect(runOurs(src, false)).toEqual(['0']);
      expect(runOurs(src, true)).toEqual(['0']);
      if (hasIcarus()) expect(runIcarus(src, '-g2012')).toEqual(['0']);
    });
  }

  for (const [name, src] of EVENT) {
    it(`still an event at time 0: ${name}`, () => {
      expect(runOurs(src, false)).toEqual(['1']);
      expect(runOurs(src, true)).toEqual(['1']);
      if (hasIcarus()) expect(runIcarus(src, '-g2012')).toEqual(['1']);
    });
  }

  it('leaves the clock running as before', () => {
    const src = `module ch (input logic clk, output logic [3:0] n);
  initial n = 0;
  always @(posedge clk) n <= n + 1'b1;
endmodule
module tb; logic clk = 1; logic [3:0] n; ch c (clk, n);
  always #5 clk = ~clk;
  initial begin #31 $display("%0d", n); $finish; end
endmodule`;
    // rising at 10, 20 and 30; not at 0, where clk only starts high
    expect(runOurs(src, false)).toEqual(['3']);
    expect(runOurs(src, true)).toEqual(['3']);
    if (hasIcarus()) expect(runIcarus(src, '-g2012')).toEqual(['3']);
  });
});
