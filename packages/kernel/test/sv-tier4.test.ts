import { describe, expect, it } from 'vitest';
import { parse, preprocess } from '@owaveform/grammar';
import { elaborate, simulate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

function runPreprocessed(src: string, interpret = false): string[] {
  const pp = preprocess(src);
  const sim = simulate(elaborate(parse(pp.source)), { maxTime: 1_000_000, interpret });
  if (!sim.finished) throw new Error('our kernel: testbench did not $finish');
  return sim.output.flatMap((l) => l.split('\n')).filter((l) => l.length > 0);
}

const TIER4_DIFF_CASES: { name: string; src: string }[] = [
  {
    name: 'package parameters, enums, packed structs/unions, functions, tasks, variables, and explicit pkg:: resolution',
    src: `package types_pkg;
  parameter int W = 8;
  typedef logic [W-1:0] byte_u_t;
  typedef byte signed sbyte_t;
  typedef enum logic [1:0] {
    OP_ADD = 2'd0,
    OP_SUB = 2'd1,
    OP_XOR = 2'd2
  } op_t;

  typedef struct packed {
    op_t op;
    byte_u_t a;
    byte_u_t b;
  } instr_t;
endpackage : types_pkg

package math_pkg;
  import types_pkg::*;
  localparam byte_u_t BIAS = 8'h05;
  int calls = 10;

  function automatic byte_u_t exec_instr(input instr_t req);
    case (req.op)
      OP_ADD: return req.a + req.b + BIAS;
      OP_SUB: return req.a - req.b;
      default: return req.a ^ req.b;
    endcase
  endfunction : exec_instr

  task record_call(input int delta, output int snap);
    calls = calls + delta;
    snap = calls;
  endtask
endpackage : math_pkg

module alu
  import types_pkg::*;
(
  input  types_pkg::instr_t req,
  output types_pkg::byte_u_t res
);
  assign res = math_pkg::exec_instr(req);
endmodule

module top;
  import math_pkg::record_call;
  types_pkg::instr_t req;
  types_pkg::byte_u_t res;
  alu u_alu (.req, .res);

  initial begin
    int snap;
    req = '{types_pkg::OP_ADD, 8'd20, 8'd7};
    #1;
    record_call(2, snap);
    $display("add: res=%0d calls=%0d snap=%0d bits=%0d",
      res, math_pkg::calls, snap, $bits(types_pkg::instr_t));

    req = '{types_pkg::OP_SUB, 8'd50, 8'd18};
    #1;
    record_call(3, snap);
    $display("sub: res=%0d calls=%0d cast=%0d",
      res, math_pkg::calls, types_pkg::sbyte_t'(8'hfb));

    req = '{types_pkg::OP_XOR, 8'hA5, 8'h3C};
    #1;
    $display("xor: res=%02x", res);
    $finish;
  end
endmodule`,
  },
  {
    name: '$unit, module-header, module-body, and block-local imports with lexical shadowing and parameter type overrides',
    src: `package p_global;
  localparam int K = 11;
  localparam int SHARED = 100;
  typedef logic [11:0] wide_t;
endpackage

package p_mod;
  localparam int K = 22;
  localparam int M = 33;
  typedef struct packed {
    logic [3:0] hi;
    byte signed lo;
  } pair_t;

  function automatic int score(input pair_t p);
    return int'(p.hi) * 10 + int'(p.lo);
  endfunction
endpackage

package p_blk;
  localparam int M = 77;
endpackage

import p_global::*;

module box #(
  parameter int SCALE = K,
  parameter type T = wide_t
) (
  input  T   d,
  output int out_bits
);
  assign out_bits = $bits(T) + SCALE;
endmodule

module top;
  import p_mod::*;
  localparam int SHARED = 999;

  p_mod::pair_t sample = '{4'd3, -8'sd4};
  int b_default, b_override;

  box u_def (.d(12'h123), .out_bits(b_default));
  box #(.SCALE(p_global::K + M), .T(p_mod::pair_t)) u_ovr (.d(sample), .out_bits(b_override));

  initial begin
    #1;
    $display("mod: K=%0d M=%0d SHARED=%0d score=%0d", K, M, SHARED, score(sample));
    $display("box: def=%0d ovr=%0d", b_default, b_override);
    begin : inner
      import p_blk::M;
      $display("blk: K=%0d M=%0d p_mod_M=%0d", K, M, p_mod::M);
    end
    $finish;
  end
endmodule`,
  },
];

describe('SystemVerilog Tier 4: packages, imports & :: scope resolution (Icarus 13.0 -g2012)', () => {
  it('supports explicit pkg::task_name(...) calls and void-cast pkg::fn(...) calls in dual mode', () => {
    const src = `package util_pkg;
  int acc = 5;
  function automatic int add_acc(input int d);
    acc += d;
    return acc;
  endfunction
  task scale_acc(input int f, output int out_v);
    acc = acc * f;
    out_v = acc;
  endtask
endpackage
module top;
  initial begin
    int snap;
    void'(util_pkg::add_acc(3));
    util_pkg::scale_acc(4, snap);
    $display("acc=%0d snap=%0d", util_pkg::acc, snap);
    $finish;
  end
endmodule`;
    const compiled = runPreprocessed(src, false);
    expect(runPreprocessed(src, true)).toEqual(compiled);
    expect(compiled).toEqual(['acc=32 snap=32']);
  });

  for (const c of TIER4_DIFF_CASES) {
    it(c.name, () => {
      const compiledOut = runPreprocessed(c.src, false);
      const interpOut = runPreprocessed(c.src, true);
      expect(interpOut).toEqual(compiledOut);
      if (hasIcarus()) {
        const icarusOut = runIcarus(c.src, '-g2012');
        expect(compiledOut).toEqual(icarusOut);
      }
    });
  }

  it('diagnoses unknown packages, missing package symbols, conflicting explicit imports, and ambiguous wildcard imports', () => {
    expect(() => elaborate(parse('module m; import missing_pkg::*; endmodule'))).toThrow(
      /unknown package 'missing_pkg'/i,
    );

    expect(() =>
      elaborate(
        parse('package p; localparam int A = 1; endpackage module m; import p::NOPE; endmodule'),
      ),
    ).toThrow(/symbol 'NOPE' not found in package 'p'/i);

    expect(() =>
      elaborate(
        parse(`
          package p1; localparam int X = 1; endpackage
          package p2; localparam int X = 2; endpackage
          module m;
            import p1::X;
            import p2::X;
          endmodule
        `),
      ),
    ).toThrow(/conflicting explicit import of 'X'/i);

    expect(() =>
      elaborate(
        parse(`
          package p1; localparam int X = 1; endpackage
          package p2; localparam int X = 2; endpackage
          module m;
            import p1::*;
            import p2::*;
            wire [7:0] y = X;
          endmodule
        `),
      ),
    ).toThrow(/ambiguous wildcard import of 'X'/i);

    // Unreferenced colliding wildcard symbols do NOT throw (IEEE 1800-2012 §26.3),
    // and an explicit import disambiguates them cleanly.
    const okDesign = elaborate(
      parse(`
        package p1; localparam int X = 1; localparam int ONLY1 = 7; endpackage
        package p2; localparam int X = 2; endpackage
        module m(output logic [7:0] y, output logic [7:0] z);
          import p1::*;
          import p2::*;
          import p2::X;
          assign y = ONLY1;
          assign z = X;
        endmodule
      `),
    );
    const sim = simulate(okDesign, { maxTime: 5 });
    expect(sim.changes.get('y')?.at(-1)?.[1]).toBe(7);
    expect(sim.changes.get('z')?.at(-1)?.[1]).toBe(2);
  });

  it('preserves Verilog-2001 contextual identifiers for package, endpackage, and import under -g2001', () => {
    const src = `module top;
  reg [3:0] package, import;
  wire [3:0] endpackage = package + import;
  initial begin
    package = 4'd9;
    import = 4'd4;
    #1 $display("%0d", endpackage);
    $finish;
  end
endmodule`;
    const out = runOurs(src);
    expect(runOurs(src, true)).toEqual(out);
    if (hasIcarus()) expect(runIcarus(src, '-g2001')).toEqual(out);
  });
});
