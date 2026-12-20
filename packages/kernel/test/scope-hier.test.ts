import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate } from '../src/index.js';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const CASES: { name: string; src: string }[] = [
  {
    name: 'F160: per-iteration wires, regs, localparams, and memories in generate for',
    src: `module top;
  reg clk;
  reg [7:0] x;
  genvar i;
  generate
    for (i = 0; i < 3; i = i + 1) begin : lane
      localparam [7:0] BIAS = (i + 1) * 8'd10;
      localparam [7:0] STEP = i * 8'd3 + 8'd1;
      reg [7:0] acc;
      reg [7:0] mem [0:1];
      wire [7:0] comb = x + BIAS + mem[0] + STEP;
      always @(posedge clk) begin
        acc <= comb + mem[1];
      end
    end
  endgenerate

  initial begin
    clk = 0;
    x = 8'd5;
    lane[0].mem[0] = 8'd1; lane[0].mem[1] = 8'd2;
    lane[1].mem[0] = 8'd3; lane[1].mem[1] = 8'd4;
    lane[2].mem[0] = 8'd5; lane[2].mem[1] = 8'd6;
    #1 clk = 1;
    #1;
    $display("L0 %0d %0d %0d", lane[0].BIAS, lane[0].comb, lane[0].acc);
    $display("L1 %0d %0d %0d", lane[1].BIAS, lane[1].comb, lane[1].acc);
    $display("L2 %0d %0d %0d", lane[2].BIAS, lane[2].comb, lane[2].acc);
    $finish;
  end
endmodule`,
  },
  {
    name: 'F160: implicit interconnect wires inside generate for stay per-iteration',
    src: `module stage1 #(parameter ADD = 1) (input [7:0] a, output [7:0] y);
  assign y = a + ADD;
endmodule

module stage2 #(parameter MUL = 2) (input [7:0] a, output [7:0] y);
  assign y = a * MUL;
endmodule

module top;
  reg [7:0] x;
  wire [23:0] packed_y;
  genvar k;
  generate
    for (k = 0; k < 3; k = k + 1) begin : pipe
      stage1 #(.ADD(k + 1)) u1 (.a(x), .y(mid));
      stage2 #(.MUL(k + 2)) u2 (.a(mid), .y(packed_y[8*k +: 8]));
    end
  endgenerate
  initial begin
    x = 8'd4;
    #1 $display("P %0d %0d %0d", packed_y[7:0], packed_y[15:8], packed_y[23:16]);
    $finish;
  end
endmodule`,
  },
  {
    name: 'F162: forward hierarchical reads of child instances, parameters, generate blocks, and loops',
    src: `module child #(parameter [7:0] K = 5) (input [7:0] a, output [7:0] y);
  assign y = a + K;
endmodule

module top;
  localparam LAST = 2;
  reg [7:0] in_a;

  // All of these appear in source BEFORE the instances/generate blocks they reference
  wire [7:0] fwd_y    = u_fwd.y;
  wire [7:0] fwd_k    = u_fwd.K;
  wire [3:0] fwd_ksel = u_fwd.K[5:2];
  wire [7:0] fwd_gen  = blk.s;
  wire [7:0] fwd_loop = loop[LAST].tap;
  wire [7:0] fwd_sub  = loop[1].uc.y;
  wire [7:0] fwd_top  = top.blk.s;
  wire [7:0] fwd_fn   = blk.add3(in_a);
  wire [7:0] fwd_lfn  = loop[LAST].mulk(8'd3);

  child #(.K(8'h2D)) u_fwd (.a(in_a), .y());

  generate
    if (1) begin : blk
      localparam [7:0] C = 8'd19;
      function [7:0] add3(input [7:0] v);
        add3 = v + 8'd3;
      endfunction
      wire [7:0] s = in_a + C;
    end
  endgenerate

  genvar i;
  generate
    for (i = 0; i < 3; i = i + 1) begin : loop
      localparam [7:0] LK = (i + 1) * 8'd10;
      reg [7:0] mem [0:1];
      wire [7:0] tap = mem[0] + LK;
      function [7:0] mulk(input [7:0] v);
        mulk = v * (i + 2);
      endfunction
      child #(.K(i + 1)) uc (.a(in_a), .y());
    end
  endgenerate

  initial begin
    in_a = 8'd10;
    loop[0].mem[0] = 8'd1;
    loop[1].mem[0] = 8'd2;
    loop[2].mem[0] = 8'd3;
    #1;
    $display("FWD %0d %0d %0d %0d %0d %0d %0d %0d %0d",
             fwd_y, fwd_k, fwd_ksel, fwd_gen, fwd_loop, fwd_sub, fwd_top, fwd_fn, fwd_lfn);
    $finish;
  end
endmodule`,
  },
  {
    name: 'F160 + F162: cross-iteration ring interconnect and nested 2D generate loops',
    src: `module mac_cell #(parameter R = 0, C = 0) (input [15:0] a, b, output [15:0] y);
  assign y = a * (R + 1) + b * (C + 2);
endmodule

module top;
  reg [15:0] seed;
  genvar r, c;

  // 3-stage combinational feed-forward across sibling generate iterations (forward r -> r+1)
  generate
    for (r = 0; r < 3; r = r + 1) begin : chain
      wire [15:0] val;
      if (r == 2) assign val = seed;
      else assign val = chain[r + 1].val + (r + 1) * 16'd10;
    end
  endgenerate

  // 2D nested generate grid with per-cell 2D memories and child instances
  generate
    for (r = 0; r < 2; r = r + 1) begin : row
      localparam [15:0] ROW_BASE = (r + 1) * 16'd100;
      for (c = 0; c < 3; c = c + 1) begin : col
        reg [15:0] tile [0:1][0:1];
        wire [15:0] mac_y;
        mac_cell #(.R(r), .C(c)) pe (.a(tile[0][1]), .b(tile[1][0]), .y(mac_y));
        wire [15:0] total = ROW_BASE + mac_y + c;
      end
    end
  endgenerate

  initial begin
    seed = 16'd7;
    row[0].col[2].tile[0][1] = 16'd5;
    row[0].col[2].tile[1][0] = 16'd3;
    row[1].col[1].tile[0][1] = 16'd4;
    row[1].col[1].tile[1][0] = 16'd6;
    #1;
    $display("CHAIN %0d %0d %0d", chain[0].val, chain[1].val, chain[2].val);
    $display("GRID %0d %0d %0d", row[0].col[2].total, row[1].col[1].total, row[1].col[1].pe.y);
    $finish;
  end
endmodule`,
  },
  {
    name: 'F160: shadowing of parameters, signals (with different non-zero LSBs), functions, and genvars',
    src: `module top;
  localparam [15:0] K = 16'd500;
  localparam [15:0] P_TO_SIG = 16'd999;
  wire [7:0] sig = 8'd77;
  wire [7:0] sig_to_p = 8'd88;

  function [15:0] xform(input [15:0] a);
    xform = a + 16'd1;
  endfunction

  genvar i;
  generate
    if (1) begin : shadow_blk
      localparam [15:0] K = 16'd25;
      localparam [15:0] sig_to_p = 16'd44;
      // Different vector bounds [11:4] from outer [7:0] sig
      reg [11:4] sig;
      wire [15:0] P_TO_SIG = 16'd333;

      function [15:0] xform(input [15:0] a);
        xform = a * 16'd10 + K;
      endfunction

      wire [15:0] res = xform(16'd3) + sig[7:4] + sig_to_p + P_TO_SIG;

      // Inner loop reusing genvar name i
      for (i = 0; i < 2; i = i + 1) begin : inner
        localparam [15:0] K = i + 16'd7;
        wire [15:0] v = K + xform(16'd2);
      end
    end
  endgenerate

  initial begin
    shadow_blk.sig = 8'hA6; // sig[7:4] == 4'h6
    #1;
    $display("OUTER %0d %0d %0d %0d %0d", K, P_TO_SIG, sig, sig_to_p, xform(16'd3));
    $display("INNER %0d %0d %0d", shadow_blk.res, shadow_blk.inner[0].v, shadow_blk.inner[1].v);
    $finish;
  end
endmodule`,
  },
  {
    name: 'IEEE 1364-2005 §12.4.3 unlabeled genblk<n> numbering including else-if vs else-begin-if',
    src: `module top;
  localparam MODE = 2;
  genvar i;

  // Construct 1: labeled
  generate
    if (1) begin : first_named
      wire [7:0] a = 8'd11;
    end
  endgenerate

  // Construct 2: unlabeled if / else-if chain -> genblk2
  generate
    if (MODE == 0) begin
      wire [7:0] b = 8'd20;
    end else if (MODE == 2) begin
      wire [7:0] b = 8'd22;
    end else begin
      wire [7:0] b = 8'd29;
    end

    // Construct 3: unlabeled else WITH explicit begin...end around inner if -> genblk3.genblk1
    if (0) begin
      wire [7:0] c = 8'd30;
    end else begin
      if (1) begin
        wire [7:0] c = 8'd33;
      end
    end

    // Construct 4: unlabeled generate for -> genblk4[0], genblk4[1]
    for (i = 0; i < 2; i = i + 1) begin
      wire [7:0] d = 8'd40 + i;
    end
  endgenerate

  initial begin
    #1;
    $display("GENBLK %0d %0d %0d %0d %0d",
             first_named.a, genblk2.b, genblk3.genblk1.c, genblk4[0].d, genblk4[1].d);
    $finish;
  end
endmodule`,
  },
  {
    name: 'external testbench reads/writes child generate memories and calls generate-scoped functions (32b & 48b)',
    src: `module dut_mod #(parameter N = 2);
  reg [15:0] bias;
  genvar g;
  generate
    for (g = 0; g < N; g = g + 1) begin : bank
      reg [15:0] ram [0:3];
      function [15:0] helper(input [15:0] x);
        helper = x + (g + 1) * 16'd5;
      endfunction
      function [15:0] compute(input [15:0] idx);
        compute = helper(ram[idx[1:0]]) + bias;
      endfunction
      function [47:0] wide_tag(input [47:0] v);
        wide_tag = (v << (g * 8)) + 48'h0001_0000_0000;
      endfunction
      wire [15:0] tap0 = compute(16'd0);
    end
  endgenerate
endmodule

module top;
  reg [15:0] global_offset;
  dut_mod #(.N(2)) dut();

  initial begin
    global_offset = 16'd1000;
    dut.bias = 16'd100;
    dut.bank[0].ram[0] = 16'd7;
    dut.bank[0].ram[2] = 16'd19;
    dut.bank[1].ram[0] = 16'd11;
    dut.bank[1].ram[3] = 16'd23;
    #1;
    $display("TAP %0d %0d", dut.bank[0].tap0, dut.bank[1].tap0);
    $display("CALL %0d %0d", dut.bank[0].compute(16'd2), dut.bank[1].compute(16'd3) + top.global_offset);
    $display("WIDE %h %h", dut.bank[0].wide_tag(48'h1234), dut.bank[1].wide_tag(48'h1234));
    $finish;
  end
endmodule`,
  },
];

describe('Phase 5: lexical generate scopes (F160) and two-pass hierarchical resolution (F162)', () => {
  for (const c of CASES) {
    it(`${c.name} (compiled === interpreted)`, () => {
      const compiled = runOurs(c.src, false);
      const interpreted = runOurs(c.src, true);
      expect(compiled).toEqual(interpreted);
    });
  }

  it('scopes typedefs and enums lexically per generate iteration (Icarus segfaults on enum in generate)', () => {
    const src = `module top;
  genvar i;
  generate
    for (i = 0; i < 2; i = i + 1) begin : lane
      typedef logic [7 + i*8 : 0] word_t;
      enum logic [7:0] { E0 = i * 10 + 1, E1 } tag;
      word_t w = (1 << (7 + i*8)) + E1;
    end
  endgenerate
  initial begin
    lane[0].tag = lane[0].E0;
    lane[1].tag = lane[1].E1;
    #1 $display("%0d %0d %0d %0d", lane[0].tag, lane[0].w, lane[1].tag, lane[1].w);
    $finish;
  end
endmodule`;
    expect(runOurs(src, false)).toEqual(['1 130 12 32780']);
    expect(runOurs(src, true)).toEqual(['1 130 12 32780']);
  });

  it('rejects invalid hierarchical references, duplicate scopes, and parameter writes loudly', () => {
    expect(() =>
      elaborate(
        parse(`module top;
  wire x = missing_inst.y;
endmodule`),
      ),
    ).toThrow(/unknown hierarchical reference: missing_inst\.y/);

    expect(() =>
      elaborate(
        parse(`module top;
  genvar i;
  generate
    for (i = 0; i < 2; i = i + 1) begin : loop
      wire a = 1'b1;
    end
  endgenerate
  wire bad = loop[5].a;
endmodule`),
      ),
    ).toThrow(/unknown hierarchical reference: loop\[5\]\.a/);

    expect(() =>
      elaborate(
        parse(`module top;
  reg [1:0] k;
  genvar i;
  generate
    for (i = 0; i < 2; i = i + 1) begin : loop
      wire a = 1'b1;
    end
  endgenerate
  wire bad = loop[k].a;
endmodule`),
      ),
    ).toThrow(/non-constant hierarchical scope index/);

    expect(() =>
      elaborate(
        parse(`module sub; endmodule
module top;
  sub u0();
  sub u0();
endmodule`),
      ),
    ).toThrow(/duplicate scope name: u0/);

    expect(() =>
      elaborate(
        parse(`module sub #(parameter K = 1); endmodule
module top;
  sub u0();
  initial u0.K = 2;
endmodule`),
      ),
    ).toThrow(/assignment to parameter/);
  });
});

describe.skipIf(!hasIcarus())('Phase 5: lexical generate scopes & hierarchy match Icarus', () => {
  for (const c of CASES) {
    it(c.name, () => {
      const want = runIcarus(c.src, '-g2005-sv');
      expect(runOurs(c.src, false)).toEqual(want);
      expect(runOurs(c.src, true)).toEqual(want);
    });
  }
});
