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

const TIER2_DIFF_CASES: { name: string; src: string }[] = [
  {
    name: 'wildcard equality (==? and !=?) across narrow, wide >32-bit, signed, 4-state, and constant contexts',
    src: `module top;
  localparam bit C1 = (8'hA5 ==? 8'b101?_??01);
  localparam bit C2 = (8'hA4 !=? 8'b101?_??01);
  logic [7:0] a;
  logic [7:0] pat;
  logic [39:0] wa;

  initial begin
    $display("const: %0d %0d", C1, C2);
    a = 8'b1011_0101;
    $display("known_hit: %b %b", a ==? 8'b101?_??01, a !=? 8'b101?_??01);
    a = 8'b1011_0100;
    $display("known_miss: %b %b", a ==? 8'b101?_??01, a !=? 8'b101?_??01);
    // X on LHS at wildcard bit is ignored; X on LHS at care bit yields X unless another care bit mismatches
    a = 8'b101x_z101;
    $display("lhs_x_masked: %b %b", a ==? 8'b101?_??01, a !=? 8'b101?_??01);
    a = 8'b1x11_0101;
    $display("lhs_x_care: %b %b", a ==? 8'b101?_??01, a !=? 8'b101?_??01);
    a = 8'b1x11_0100;
    $display("lhs_x_but_miss: %b %b", a ==? 8'b101?_??01, a !=? 8'b101?_??01);
    // Dynamic 4-state RHS wildcard
    pat = 8'b10zz_xx01;
    a = 8'hA9;
    $display("dyn_rhs: %b %b", a ==? pat, a !=? pat);
    // Wide >32-bit wildcard equality
    wa = 40'h12_3456_789A;
    $display("wide: %b %b", wa ==? 40'h12_34??_789?, wa !=? 40'h12_34??_780?);
    $finish;
  end
endmodule`,
  },
  {
    name: 'compound assignments (+= .. >>>=), ++/--, and lexical inline for-loop variable declarations',
    src: `module top;
  int arr [0:3];
  logic signed [7:0] s;
  logic [15:0] packed_v;

  function automatic int loop_sum(int n);
    int total = 0;
    for (int i = 0; i < n; i++) begin
      total += i * 2;
    end
    for (int i = 1; i <= n; ++i) begin
      total += i;
    end
    return total;
  endfunction

  initial begin
    s = 8'sd10;
    s += 8'sd5;
    s -= 8'sd3;
    s *= -8'sd2;
    s >>>= 1;
    $display("s=%0d", s);

    packed_v = 16'h1234;
    packed_v[7:0] += 8'h0c;
    packed_v[15:8] ^= 8'h03;
    $display("pv=%04x", packed_v);

    for (int i = 0; i < 4; i++) begin
      arr[i] = i + 1;
      arr[i] *= 3;
      arr[i]++;
    end
    $display("arr=%0d,%0d,%0d,%0d fn=%0d", arr[0], arr[1], arr[2], arr[3], loop_sum(5));
    $finish;
  end
endmodule`,
  },
  {
    name: 'do-while, forever, break, continue, and early return in functions and tasks',
    src: `module top;
  int trace_acc = 0;

  function int static_early(int x);
    int st = 100;
    st += x;
    if (x < 0) return st;
    st += 1;
    return st;
  endfunction

  function automatic int find_score(int limit);
    int acc = 0;
    int k = 0;
    do begin
      k++;
      if (k == 2) continue;
      acc += k * 10;
      if (acc > limit) break;
    end while (k < 8);
    return acc;
  endfunction

  task compute_step(input int x, output int y, inout int io);
    io += x;
    if (x < 0) begin
      y = -1;
      return;
    end
    y = x * 4;
    io += 100;
  endtask

  initial begin
    int y1, y2, io;
    int fcnt = 0;
    forever begin
      fcnt++;
      if ((fcnt & 1) == 0) begin
        if (fcnt >= 6) break;
        continue;
      end
      trace_acc += fcnt;
    end
    io = 5;
    compute_step(-2, y1, io);
    $display("t1: y1=%0d io=%0d", y1, io);
    compute_step(3, y2, io);
    $display("t2: y2=%0d io=%0d", y2, io);
    $display("fn: sc1=%0d sc0=%0d st1=%0d st2=%0d f=%0d/%0d",
      find_score(35), find_score(1000), static_early(-5), static_early(10), fcnt, trace_acc);
    $finish;
  end
endmodule`,
  },
  {
    name: 'function void, implicit multi-statement bodies, top-level function locals, void casts, and ANSI default arguments',
    src: `module helper #(parameter int BASE = 100);
  function automatic int calc(input int a = 1, input int b = BASE, input int c = 7);
    int tmp;
    tmp = a + b;
    return tmp * c;
  endfunction
endmodule

module top;
  helper #(.BASE(50)) u0();
  int global_acc = 0;
  logic [15:0] reg_vec = 16'h0000;
  int mem [0:3];

  function void push_val(input int idx = 0, input int val = 11);
    int adjusted = val + idx;
    if (idx < 0) return;
    mem[idx] = adjusted;
    global_acc += adjusted;
    reg_vec[idx*4 +: 4] = adjusted[3:0];
  endfunction

  task apply_bias(input int a = 4, input int b = 9, output int out);
    out = a * 10 + b;
  endtask

  initial begin
    int t_out1, t_out2;
    push_val();
    push_val(1, 5);
    push_val(2);
    void'(u0.calc());
    apply_bias(, , t_out1);
    apply_bias(3, , t_out2);
    $display("void_fn: acc=%0d vec=%04x m=%0d,%0d,%0d", global_acc, reg_vec, mem[0], mem[1], mem[2]);
    $display("defaults: c0=%0d c1=%0d c2=%0d t1=%0d t2=%0d",
      u0.calc(), u0.calc(5), u0.calc(, 20, 3), t_out1, t_out2);
    $finish;
  end
endmodule`,
  },
  {
    name: 'inline @(posedge/negedge/level) and wait(cond) timing controls in testbenches and tasks',
    src: `module top;
  logic clk = 0;
  logic [3:0] cnt = 0;
  logic ready = 0;
  logic [7:0] a = 8'd1, b = 8'd2, sum = 8'd0;

  always #5 clk = ~clk;

  always_ff @(posedge clk) begin
    cnt <= cnt + 4'd1;
    if (cnt == 4'd3) ready <= 1'b1;
  end

  task wait_n_clocks(input int n = 1);
    for (int i = 0; i < n; i++) @(posedge clk);
  endtask

  always begin
    @(a or b) sum = a + b;
  end

  initial begin
    @(posedge clk);
    $display("t1=%0t cnt=%0d", $time, cnt);
    a = 8'd10;
    #1;
    b = 8'd25;
    #1;
    $display("sum=%0d", sum);
    wait (ready && cnt >= 4'd4);
    $display("ready_at=%0t cnt=%0d", $time, cnt);
    // wait on already-true condition does not suspend
    wait (ready);
    $display("still_at=%0t", $time);
    wait_n_clocks(2);
    @(negedge clk);
    $display("done_at=%0t cnt=%0d", $time, cnt);
    $finish;
  end
endmodule`,
  },
  {
    name: 'implicit .port and wildcard .* module instantiation port connections',
    src: `module alu_leaf(
  input  logic [7:0] a,
  input  logic [7:0] b,
  input  logic       sub,
  output logic [7:0] y,
  output logic       zero
);
  assign y = sub ? (a - b) : (a + b);
  assign zero = (y == 8'd0);
endmodule

module top;
  logic [7:0] a, b, y, y_sub;
  logic sub = 1'b0;
  logic zero;

  alu_leaf u_add (.a, .b, .sub, .y, .zero());
  alu_leaf u_sub (.*, .sub(1'b1), .y(y_sub));

  initial begin
    a = 8'd25;
    b = 8'd25;
    #1;
    $display("add=%0d sub=%0d zero=%0d", y, y_sub, zero);
    b = 8'd10;
    #1;
    $display("add2=%0d sub2=%0d zero2=%0d", y, y_sub, zero);
    $finish;
  end
endmodule`,
  },
];

describe('SystemVerilog Tier 2: kernel & Icarus 13.0 (-g2012) differential suite', () => {
  for (const c of TIER2_DIFF_CASES) {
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

  it('rejects illegal jump statements, void function misuse, and unresolved .port / .* connections', () => {
    expect(() => elaborate(parse('module m; initial begin break; end endmodule'))).toThrow(
      /break statement outside of loop/i,
    );
    expect(() => elaborate(parse('module m; initial begin continue; end endmodule'))).toThrow(
      /continue statement outside of loop/i,
    );
    expect(() => elaborate(parse('module m; initial begin return; end endmodule'))).toThrow(
      /return statement outside of function or task/i,
    );
    expect(() =>
      elaborate(
        parse('module m; function int f(int x); if (x) return; return 1; endfunction endmodule'),
      ),
    ).toThrow(/must return a value/i);
    expect(() =>
      elaborate(parse('module m; function void f(int x); return x; endfunction endmodule')),
    ).toThrow(/void function cannot return a value/i);
    expect(() => elaborate(parse('module m; task t; return 1; endtask endmodule'))).toThrow(
      /task cannot return a value/i,
    );
    expect(() =>
      elaborate(parse('module m; function void f(); endfunction int x = f(); endmodule')),
    ).toThrow(/void function 'f' cannot be used in an expression/i);
    expect(() =>
      elaborate(parse('module c(input logic a); endmodule module m; c u0(.a); endmodule')),
    ).toThrow(/implicit port connection \.a on u0 has no matching declaration/i);
    expect(() =>
      elaborate(
        parse(
          'module c(input logic a, output logic y); assign y = a; endmodule module m; logic a = 0; c u0(.*); endmodule',
        ),
      ),
    ).toThrow(/wildcard port connection \.\* on u0: no matching declaration 'y'/i);
  });

  it('preserves Verilog-2001 contextual identifiers for do, void, return, break, continue under -g2001', () => {
    const src = `module top;
  reg [3:0] do, void, break, continue;
  wire [3:0] return = (do + void) ^ (break - continue);
  initial begin
    do = 4'd5;
    void = 4'd3;
    break = 4'd9;
    continue = 4'd2;
    #1 $display("%0d", return);
    $finish;
  end
endmodule`;
    const out = runOurs(src);
    expect(runOurs(src, true)).toEqual(out);
    if (hasIcarus()) expect(runIcarus(src, '-g2001')).toEqual(out);
  });
});
