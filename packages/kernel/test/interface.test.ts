// Interfaces, first slice (IEEE 1800-2017 25): an interface is a module
// that other modules take as a port. Inside the module, the port is another
// name for the instance connected to it, so `b.data` is a hierarchical
// reference into that instance. Signals, parameters, processes, functions
// and tasks of the interface all work through it. (`modport`: see
// interface-modport.test.ts.)
//
// Icarus 13.0 runs interfaces but not interface ports ("Errors in port
// declarations"), so the oracle is the same design with the ports replaced
// by hand with absolute hierarchical names (`top.b.data`), which Icarus
// runs: both must print the lines below.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const WITH_PORTS = `interface bus_if #(parameter int W = 8) (input logic clk);
  logic [W-1:0] data;
  logic valid;
  logic [W-1:0] count = '0;
  always @(negedge clk) if (valid) count <= count + 1'b1;
  function automatic logic [W-1:0] twice(input logic [W-1:0] v);
    return v << 1;
  endfunction
  task send(input logic [W-1:0] d);
    data = d;
    valid = 1'b1;
  endtask
endinterface : bus_if

module src (bus_if b, input logic go);
  always @(posedge b.clk) if (go) b.send(b.twice(b.data) + 1'b1);
endmodule

module mid (bus_if link, output logic [3:0] seen);
  leaf u (.inner(link), .seen(seen));
endmodule

module leaf (bus_if inner, output logic [3:0] seen);
  assign seen = inner.data[3:0];
endmodule

module top;
  logic clk = 0;
  logic go = 0;
  logic [3:0] seen, seen2;
  bus_if #(.W(12)) b (clk);
  bus_if c (.clk(clk));
  src s (b, go);
  mid m (.link(b), .seen(seen));
  mid m2 (.*, .link(c), .seen(seen2));
  always #5 clk = ~clk;
  initial begin
    b.data = 12'd3; b.valid = 1'b0; c.data = 8'h5a; c.valid = 1'b0;
    #1 c.valid = 1'b1;
    #11 go = 1;
    #20 go = 0;
    #20;
    $display("b.data=%0d bits=%0d valid=%b count=%0d", b.data, $bits(b.data), b.valid, b.count);
    $display("c.data=%h bits=%0d count=%0d", c.data, $bits(c.data), c.count);
    $display("seen=%h seen2=%h", seen, seen2);
    $finish;
  end
endmodule`;

const FLAT = `interface bus_if #(parameter int W = 8) (input logic clk);
  logic [W-1:0] data;
  logic valid;
  logic [W-1:0] count = '0;
  always @(negedge clk) if (valid) count <= count + 1'b1;
  function automatic logic [W-1:0] twice(input logic [W-1:0] v);
    return v << 1;
  endfunction
  task send(input logic [W-1:0] d);
    data = d;
    valid = 1'b1;
  endtask
endinterface : bus_if

module src (input logic go);
  always @(posedge top.b.clk) if (go) top.b.send(top.b.twice(top.b.data) + 1'b1);
endmodule

module leaf_b (output logic [3:0] seen);
  assign seen = top.b.data[3:0];
endmodule

module leaf_c (output logic [3:0] seen);
  assign seen = top.c.data[3:0];
endmodule

module top;
  logic clk = 0;
  logic go = 0;
  logic [3:0] seen, seen2;
  bus_if #(.W(12)) b (clk);
  bus_if c (.clk(clk));
  src s (go);
  leaf_b m (.seen(seen));
  leaf_c m2 (.seen(seen2));
  always #5 clk = ~clk;
  initial begin
    b.data = 12'd3; b.valid = 1'b0; c.data = 8'h5a; c.valid = 1'b0;
    #1 c.valid = 1'b1;
    #11 go = 1;
    #20 go = 0;
    #20;
    $display("b.data=%0d bits=%0d valid=%b count=%0d", b.data, $bits(b.data), b.valid, b.count);
    $display("c.data=%h bits=%0d count=%0d", c.data, $bits(c.data), c.count);
    $display("seen=%h seen2=%h", seen, seen2);
    $finish;
  end
endmodule`;

const WANT = [
  // 3 -> 7 -> 15 on the two clocks with go high; valid from the first of
  // them, so four falling edges count it
  'b.data=15 bits=12 valid=1 count=4',
  'c.data=5a bits=8 count=5', // valid from t=1: five falling edges by t=52
  'seen=f seen2=a', // through mid into leaf: the low 4 bits of each bus
];

function refusal(body: string): string {
  try {
    elaborate(
      parse(`interface bus_if; logic [7:0] data; endinterface
interface other_if; logic x; endinterface
module leaf (bus_if b); endmodule
module plain; endmodule
${body}`),
      'top',
    );
  } catch (e) {
    return (e as Error).message;
  }
  return 'accepted';
}

describe('interfaces as ports', () => {
  it('runs a design with interface ports, compiled and interpreted', () => {
    expect(runOurs(WITH_PORTS, false)).toEqual(WANT);
    expect(runOurs(WITH_PORTS, true)).toEqual(WANT);
  });

  it('prints what the hand-flattened design prints, here and in Icarus', () => {
    expect(runOurs(FLAT, false)).toEqual(WANT);
    if (hasIcarus()) {
      expect(runIcarus(FLAT, '-g2012')).toEqual(WANT);
    }
  });

  it('runs a task of an interface from outside it, as Icarus does', () => {
    const src = `interface bus_if; logic [7:0] data;
  task send(input logic [7:0] d); data = d; endtask
endinterface
module top; bus_if b();
  initial begin b.send(3); #1 $display("%0d", b.data); $finish; end
endmodule`;
    expect(runOurs(src, false)).toEqual(['3']);
    if (hasIcarus()) expect(runIcarus(src, '-g2012')).toEqual(['3']);
  });

  it('matches an interface port by its position among all the ports', () => {
    const src = `interface bus_if; logic [7:0] data; endinterface
module late (input logic [7:0] v, bus_if x, input logic [7:0] w, bus_if y);
  assign x.data = v;
  assign y.data = w;
endmodule
module top; bus_if p(); bus_if q();
  late u (8'd11, p, 8'd22, q);
  initial begin #1 $display("%0d %0d", p.data, q.data); $finish; end
endmodule`;
    expect(runOurs(src, false)).toEqual(['11 22']);
    expect(runOurs(src, true)).toEqual(['11 22']);
  });

  it('refuses connections that are not an instance of the interface, by name', () => {
    expect(refusal('module top; leaf u (); endmodule')).toMatch(
      /interface port 'b' of leaf 'u' must be connected to an instance of interface bus_if/,
    );
    expect(refusal('module top; logic w; leaf u (w); endmodule')).toMatch(
      /interface port 'b' of leaf 'u': no interface instance 'w' is declared before this instance/,
    );
    expect(refusal('module top; other_if o(); leaf u (o); endmodule')).toMatch(
      /'o' is an instance of interface other_if, not of interface bus_if/,
    );
    expect(refusal('module top; plain p(); leaf u (.b(p)); endmodule')).toMatch(
      /'p' is not an interface instance, not of interface bus_if/,
    );
    expect(refusal('module top; leaf u (b); bus_if b(); endmodule')).toMatch(
      /no interface instance 'b' is declared before this instance/,
    );
  });

  it('refuses an interface or a module with an interface port as the top', () => {
    const src = 'interface bus_if; logic d; endinterface\nmodule leaf (bus_if b); endmodule';
    expect(() => elaborate(parse(src), 'bus_if')).toThrow(/'bus_if' is an interface/);
    expect(() => elaborate(parse(src), 'leaf')).toThrow(
      /interface port 'b' of module leaf is not connected/,
    );
  });
});
