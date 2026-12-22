// Review fixes F271–F273, F278:
// - F271: procedural block scopes (`begin : lbl` / `for (int i ...)`) are per-instance
//   and per-generate-iteration rather than shared across instances via a bare AST Block key.
// - F272: function inner-block locals (`for (int i ...)` or `begin int x; ... end`)
//   use distinct slot names so module variables of the same name are not shadowed
//   outside the inner block.
// - F273: void and side-effecting functions execute in 4-state so unknown arguments
//   do not skip the call and unknown values written to module signals keep their x plane.
// - F278: compound assignments (`+=`, etc.) and `++`/`--` evaluate side-effecting
//   LHS index expressions once rather than twice.
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string }[] = [
  {
    name: 'F271: multiple module instances and generate iterations have isolated procedural block locals',
    src: `module leaf #(parameter int INIT = 0) (
  input logic clk,
  input logic [7:0] d,
  output logic [7:0] q_named,
  output logic [7:0] q_for
);
  always @(posedge clk) begin : blk
    int acc = INIT;
    acc = acc + int'(d);
    q_named <= acc[7:0];
  end

  always_comb begin
    logic [7:0] s;
    s = 8'd0;
    for (int i = 0; i < 4; i++) begin
      if (d[i]) s = s + 8'(i + 1 + INIT);
    end
    q_for = s;
  end
endmodule

module top;
  logic clk = 0;
  logic [7:0] d0 = 8'b0101, d1 = 8'b1010;
  logic [7:0] qn0, qf0, qn1, qf1;
  leaf #(10) u0 (.clk(clk), .d(d0), .q_named(qn0), .q_for(qf0));
  leaf #(20) u1 (.clk(clk), .d(d1), .q_named(qn1), .q_for(qf1));

  logic [7:0] gen_acc [0:1];
  generate
    for (genvar g = 0; g < 2; g = g + 1) begin : gloop
      always @(posedge clk) begin : gblk
        int cnt = 0;
        cnt = cnt + (g + 1) * 3;
        gen_acc[g] <= cnt[7:0];
      end
    end
  endgenerate

  initial begin
    #1 clk = 1;
    #1 clk = 0;
    d0 = 8'b0011;
    d1 = 8'b1100;
    #1 clk = 1;
    #1;
    $display("u0: qn=%0d qf=%0d h=%0d", qn0, qf0, u0.blk.acc);
    $display("u1: qn=%0d qf=%0d h=%0d", qn1, qf1, u1.blk.acc);
    $display("gen: g0=%0d g1=%0d", gen_acc[0], gen_acc[1]);
    $finish;
  end
endmodule`,
  },
  {
    name: 'F272: function inner-block and for-loop local variables do not hide top-module variables outside the block',
    src: `module top;
  int i = 100;
  int x = 50;

  function automatic int f(int n);
    int total;
    total = i + x;
    for (int i = 0; i < n; i++) begin
      int x = i * 2;
      total = total + x;
    end
    i = i + 7;
    x = x + 3;
    return total + i + x;
  endfunction

  function automatic void bump_mod();
    i = i + 1;
    begin : inner
      int i = 999;
      x = x + i;
    end
    i = i + 2;
  endfunction

  initial begin
    int r;
    r = f(4);
    $display("after f: r=%0d i=%0d x=%0d", r, i, x);
    bump_mod();
    $display("after bump: i=%0d x=%0d", i, x);
    $finish;
  end
endmodule`,
  },
  {
    name: 'F273: void and side-effecting functions run with unknown arguments and preserve x planes on module writes',
    src: `module top;
  logic [7:0] r1 = 8'd5, r2 = 8'hff, r3 = 8'haa, u;
  logic [47:0] rw = 48'h1234_5678_9abc, uw;
  int r2s = 99;

  function automatic void fv_known(logic [7:0] v, logic [7:0] k);
    r1 = k;
  endfunction

  function automatic void fv_copy_x(logic [7:0] k);
    r2 = u;
    r3[3:0] = u[3:0];
    r2s = u;
  endfunction

  function automatic void fv_partial(logic [7:0] v);
    r3 = v ^ 8'h0f;
    rw[39:8] = {uw[23:0], v};
  endfunction

  function automatic logic [7:0] fn_mux(logic sel, logic [7:0] a, logic [7:0] b);
    r1 = a;
    if (sel) return a;
    else return b;
  endfunction

  initial begin
    fv_known(u, 8'd9);
    $display("r1=%0d (%b)", r1, r1);
    fv_copy_x(8'd9);
    $display("r2=%b r3=%b r2s=%0d", r2, r3, r2s);
    fv_partial(8'b1010_xxxx);
    $display("partial r3=%b rw=%b", r3, rw);
    $display("mux1=%b r1=%0d", fn_mux(1'b1, 8'd42, u), r1);
    void'(fn_mux(1'b0, 8'd77, u));
    $display("void_mux r1=%0d", r1);
    $finish;
  end
endmodule`,
  },
  {
    name: 'F278: compound assignments and ++/-- evaluate side-effecting LHS indices once across scopes',
    src: `module top;
  int m [0:3];
  int m2 [0:1][0:1];
  logic [7:0] vec;
  int k = 0;

  function automatic int nx(int a);
    k = k + 1;
    return a;
  endfunction

  function automatic int fn_local_compound();
    logic [7:0] lv = 8'b0010_0100;
    lv[nx(3)] ^= 1'b1;
    return int'(lv);
  endfunction

  initial begin
    m = '{10, 20, 30, 40};
    m[nx(1)] += 5;
    $display("mem +=: m1=%0d k=%0d", m[1], k);

    m[nx(2)]++;
    ++m[nx(3)];
    $display("mem ++: m2=%0d m3=%0d k=%0d", m[2], m[3], k);

    m2 = '{'{1, 2}, '{3, 4}};
    m2[nx(1)][nx(0)] += 10;
    $display("mem2d +=: v=%0d k=%0d", m2[1][0], k);

    vec = 8'b0001_0000;
    vec[nx(2)] |= 1'b1;
    $display("vec |=: v=%b k=%0d", vec, k);

    begin : for_blk
      int iter;
      for (iter = 0; iter < 2; m[nx(0)]++) begin
        iter = iter + 1;
      end
    end
    $display("for step: m0=%0d k=%0d", m[0], k);

    $display("fn local: v=%0d k=%0d", fn_local_compound(), k);
    $finish;
  end
endmodule`,
  },
];

describe('review fixes F271–F273, F278', () => {
  for (const c of CASES) {
    it(c.name, () => {
      const compiled = runOurs(c.src, false);
      const interpreted = runOurs(c.src, true);
      expect(interpreted).toEqual(compiled);
      if (hasIcarus()) {
        const oracle = runIcarus(c.src, '-g2012');
        expect(compiled).toEqual(oracle);
      }
    });
  }

  it('F278: indexed part-select (+:), packed struct/array, and memory-subfield compound assigns evaluate LHS index once', () => {
    const src = `module top;
  typedef struct packed {
    logic [7:0] hi;
    logic [7:0] lo;
  } pair_t;

  logic [31:0] vec = 32'h0000_0500;
  pair_t [0:3] parr = '0;
  pair_t pm [0:3];
  int k = 0;

  function automatic int nx(int a);
    k = k + 1;
    return a;
  endfunction

  initial begin
    vec[nx(8) +: 8] += 8'd7;
    parr[nx(2)].lo += 8'd11;
    pm = '{16'h0102, 16'h0304, 16'h0506, 16'h0708};
    pm[nx(1)].hi += 8'd10;
    $display("%h %0d %0d %0d k=%0d", vec, parr[2].lo, pm[1].hi, pm[1].lo, k);
    $finish;
  end
endmodule`;
    const expected = ['00000c00 11 13 4 k=3'];
    expect(runOurs(src, false)).toEqual(expected);
    expect(runOurs(src, true)).toEqual(expected);
  });
});
