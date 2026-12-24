// Interfaces, second slice (IEEE 1800-2017 25.5): `modport` names a view
// of an interface. A port written `bus_if.m b` reaches only the members
// modport m lists, and may not drive the ones it lists as `input`; tasks
// and functions are reached when listed with `import`. The modport can be
// named at the port, at the connection (`.b(bus.m)`), or both.
//
// Icarus 13.0 does not take interface ports, so the oracle is the same
// design with the ports replaced by hand with absolute hierarchical names,
// which Icarus runs: both must print the lines below. A modport adds no
// behaviour to a legal design, only refusals, and those are checked here
// against the standard's rules, not against Icarus.
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const IFACE = (modports: string) => `interface bus_if #(parameter int W = 8) (input logic clk);
  logic [W-1:0] data;
  logic valid;
  logic [W-1:0] mem [0:1];
  task send(input logic [W-1:0] d);
    data = d;
    valid = 1'b1;
  endtask
  function automatic logic [W-1:0] twice(input logic [W-1:0] v);
    return v << 1;
  endfunction
${modports}endinterface
`;

const TB = (insts: string) => `module tb;
  logic clk = 0;
  logic [7:0] y, y2;
  bus_if b (clk);
${insts}
  initial begin
    #1 $display("%h %h", y, y2);
    clk = 1;
    #1 $display("%0d %0d %0d %0d", y, y2, b.mem[0], b.mem[1]);
    $finish;
  end
endmodule`;

const WITH_MODPORTS =
  IFACE(`  modport m (output data, valid, input clk, import send, twice),
          s (input data, valid, clk, output mem);
`) +
  `module src (bus_if.m b);
  always @(posedge b.clk) b.send(b.twice(8'd4) + b.W);
endmodule
module leaf (bus_if.s x, output logic [7:0] y);
  assign y = x.valid ? x.data : 8'hff;
  initial begin x.mem[0] = 8'd1; x.mem[1] = 8'd2; end
endmodule
module mid (bus_if x, output logic [7:0] y);
  leaf l (x, y);
endmodule
` +
  TB(`  src u (.b(b.m));
  mid v (b.s, y);
  leaf w (.x(b), .y(y2));`);

const FLAT =
  IFACE('') +
  `module src;
  always @(posedge tb.b.clk) tb.b.send(tb.b.twice(8'd4) + tb.b.W);
endmodule
module leaf (output logic [7:0] y);
  assign y = tb.b.valid ? tb.b.data : 8'hff;
  initial begin tb.b.mem[0] = 8'd1; tb.b.mem[1] = 8'd2; end
endmodule
` +
  TB(`  src u ();
  leaf v (y);
  leaf w (.y(y2));`);

const WANT = [
  'xx xx', // valid is still x: the two arms of ?: merge to x
  '16 16 1 2', // twice(4) + W = 8 + 8, sent on the clock edge
];

function refusal(leaf: string, top = 'leaf w (b);'): string {
  try {
    elaborate(
      parse(`interface bus_if; logic [7:0] data; logic v; logic [7:0] mem [0:1];
  task send(input logic [7:0] d); data = d; endtask
  modport s (input data, mem);
  modport m (output data);
endinterface
module drv (output logic [7:0] o); assign o = 8'd3; endmodule
module inner (bus_if.m x); endmodule
${leaf}
module tb; bus_if b(); ${top} endmodule`),
      'tb',
    );
  } catch (e) {
    return (e as Error).message;
  }
  return 'accepted';
}

const leafS = (body: string) => `module leaf (bus_if.s x); logic q; ${body} endmodule`;

describe('modports', () => {
  it('runs a design that reaches an interface through its modports', () => {
    expect(runOurs(WITH_MODPORTS, false)).toEqual(WANT);
    expect(runOurs(WITH_MODPORTS, true)).toEqual(WANT);
  });

  it('prints what the hand-flattened design prints, here and in Icarus', () => {
    expect(runOurs(FLAT, false)).toEqual(WANT);
    if (hasIcarus()) {
      expect(runIcarus(FLAT, '-g2012')).toEqual(WANT);
    }
  });

  it('refuses a member the modport does not list', () => {
    expect(refusal(leafS('initial $display("%b", x.v);'))).toMatch(
      /'v' is not in modport 's' of interface bus_if/,
    );
    expect(refusal(leafS('initial x.send(1);'))).toMatch(
      /'send' is not in modport 's' of interface bus_if/,
    );
    expect(refusal(leafS('initial q = x.data[0];'))).toBe('accepted');
  });

  it('refuses every way of driving an input of the modport', () => {
    const msg = /assignment to x\.data: 'data' is an input of modport 's' of interface bus_if/;
    for (const body of [
      'assign x.data = 1;',
      'initial x.data = 1;',
      'initial x.data <= 1;',
      'initial x.data[3:0] = 1;',
      'initial {x.data, q} = 9;',
      'initial x.data++;',
      'initial x.data += 1;',
      'always_ff @(posedge q) x.data <= 2;',
      'task t(output logic [7:0] o); o = 1; endtask initial t(x.data);',
      'drv d (.o(x.data));',
    ]) {
      expect(refusal(leafS(body)), body).toMatch(msg);
    }
    expect(refusal(leafS("initial x.mem = '{8'd1, 8'd2};"))).toMatch(
      /assignment to x\.mem: 'mem' is an input of modport 's'/,
    );
  });

  it('keeps the modport when the port is passed on, and refuses a different one', () => {
    expect(refusal('module leaf (bus_if x); initial x.v = 1; endmodule', 'leaf w (b);')).toBe(
      'accepted',
    );
    expect(refusal('module leaf (bus_if x); initial x.v = 1; endmodule', 'leaf w (b.s);')).toMatch(
      /'v' is not in modport 's'/,
    );
    expect(refusal('module leaf (bus_if.s x); inner i (x); endmodule')).toMatch(
      /interface port 'x' of inner 'i': 'x' is connected through modport 's', the port takes modport 'm'/,
    );
    expect(refusal(leafS(''), 'leaf w (b.m);')).toMatch(
      /'b' is connected through modport 'm', the port takes modport 's'/,
    );
    expect(refusal(leafS(''), 'leaf w (.x(b.s));')).toBe('accepted');
  });

  it('refuses a modport that is not there, or lists what the interface does not have', () => {
    expect(refusal('module leaf (bus_if.q x); endmodule')).toMatch(
      /interface port 'x' of leaf 'w': interface bus_if has no modport 'q'/,
    );
    const decl = (mp: string) => () =>
      elaborate(
        parse(`interface i; logic d; task t; endtask modport p (${mp}); endinterface
module tb; i u(); endmodule`),
        'tb',
      );
    expect(decl('input nope')).toThrow(/modport 'p' of interface i: 'nope' is not a signal/);
    expect(decl('input t')).toThrow(/'t' is not a signal of the interface/);
    expect(decl('import d')).toThrow(/'d' is not a task or function of the interface/);
    expect(decl('input d, import t')).not.toThrow();
  });
});
