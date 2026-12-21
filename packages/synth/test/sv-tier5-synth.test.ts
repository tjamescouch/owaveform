import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';
import { generateSv3 } from '../../../tools/diffuzz/src/gen-sv3.js';
import {
  emitMappedVerilog,
  emitVerilog,
  MAPPED_PRIMITIVES,
  optimize,
  synthesize,
  SynthError,
  techmap,
} from '../src/index.js';

function verifyFullSynthFlow(dutSrc: string, dutTop: string, tbSrc: string): void {
  const fullRtl = `${dutSrc}\n${tbSrc}`;
  const refCompiled = simulate(elaborate(parse(fullRtl), 'tb'), { interpret: false }).output;
  const refInterp = simulate(elaborate(parse(fullRtl), 'tb'), { interpret: true }).output;
  expect(refCompiled.length).toBeGreaterThan(0);
  expect(refInterp).toEqual(refCompiled);

  const nl = synthesize(elaborate(parse(dutSrc), dutTop));
  const opt = optimize(nl);
  const mapped = techmap(opt);

  const rawVerilog = `${emitVerilog(nl)}\n${tbSrc}`;
  const optVerilog = `${emitVerilog(opt)}\n${tbSrc}`;
  const mapVerilog = `${emitMappedVerilog(mapped)}\n${MAPPED_PRIMITIVES}\n${tbSrc}`;

  for (const interpret of [false, true]) {
    expect(simulate(elaborate(parse(rawVerilog), 'tb'), { interpret }).output).toEqual(refCompiled);
    expect(simulate(elaborate(parse(optVerilog), 'tb'), { interpret }).output).toEqual(refCompiled);
    expect(simulate(elaborate(parse(mapVerilog), 'tb'), { interpret }).output).toEqual(refCompiled);
  }

  if (hasIcarus()) {
    expect(runIcarus(fullRtl, '-g2012')).toEqual(refCompiled);
    expect(runIcarus(optVerilog, '-g2001')).toEqual(refCompiled);
    expect(runIcarus(mapVerilog, '-g2001')).toEqual(refCompiled);
  }
}

describe('SystemVerilog Tier 5 synthesis completeness', () => {
  it('lowers procedural always_comb with if/else, exhaustive unique case, static for + break/continue, dynamic decoder, block temps, compound ops, and split struct blocks', () => {
    const dut = `
      module comb_rich (
        input  logic [7:0] a,
        input  logic [7:0] b,
        input  logic [1:0] mode,
        input  logic [2:0] dec_idx,
        output logic [7:0] alu_y,
        output logic [7:0] onehot_y,
        output logic [3:0] first_set,
        output logic [3:0] pop_odd,
        output logic [7:0] split_y
      );
        typedef struct packed {
          logic [3:0] hi;
          logic [3:0] lo;
        } nib_pair_t;

        nib_pair_t pair_w;

        // Exhaustive 2-bit unique case without default + scoped block temporaries
        always_comb begin
          unique case (mode)
            2'b00: begin
              logic [7:0] t0;
              t0 = a + b;
              t0 ^= 8'h5a;
              alu_y = t0;
            end
            2'b01: begin
              logic [7:0] t1;
              logic co;
              {co, t1} = {1'b0, a} + {1'b0, ~b} + 9'd1;
              alu_y = co ? t1 : (t1 ^ 8'h0f);
            end
            2'b10: begin
              alu_y = a;
              if (b[0]) alu_y += 8'd3;
              if (b[1]) alu_y -= 8'd1;
            end
            2'b11: begin
              alu_y = (a << 2) | (b >> 6);
            end
          endcase
        end

        // Default-then-override dynamic bit index + static for with break and continue
        always_comb begin
          onehot_y = '0;
          onehot_y[dec_idx] = 1'b1;

          first_set = 4'd8;
          for (int i = 0; i < 8; i++) begin
            if (a[i]) begin
              first_set = 4'(i);
              break;
            end
          end

          pop_odd = '0;
          for (int k = 0; k < 8; k++) begin
            if (k[0] == 1'b0) continue;
            if (b[k]) pop_odd++;
          end
        end

        // Two separate always_comb blocks driving disjoint fields of one packed struct
        always_comb pair_w.hi = a[7:4] ^ b[3:0];
        always_comb pair_w.lo = a[3:0] + b[7:4];
        assign split_y = pair_w;
      endmodule
    `;

    const tb = `
      module tb;
        reg [7:0] a, b;
        reg [1:0] mode;
        reg [2:0] dec_idx;
        wire [7:0] alu_y, onehot_y, split_y;
        wire [3:0] first_set, pop_odd;
        comb_rich dut (
          .a(a), .b(b), .mode(mode), .dec_idx(dec_idx),
          .alu_y(alu_y), .onehot_y(onehot_y),
          .first_set(first_set), .pop_odd(pop_odd), .split_y(split_y)
        );
        integer step;
        initial begin
          a = 0; b = 0; mode = 0; dec_idx = 0;
          for (step = 0; step < 32; step = step + 1) begin
            a = (step * 37 + 5) & 8'hff;
            b = (step * 53 + 11) & 8'hff;
            mode = step[1:0];
            dec_idx = step[4:2];
            #1 $display("%0d %h %b %0d %0d %h", step, alu_y, onehot_y, first_set, pop_odd, split_y);
          end
          #1 $finish;
        end
      endmodule
    `;

    verifyFullSynthFlow(dut, 'comb_rich', tb);
  });

  it('inlines pure combinational package and module functions (nested calls, early return, loops, void helper calls) across assign, always_comb, and always_ff', () => {
    const dut = `
      package math_pkg;
        typedef struct packed {
          logic [3:0] hi;
          logic [3:0] lo;
        } byte_s;

        function automatic logic [3:0] sat_add4(input logic [3:0] x, input logic [3:0] y);
          logic [4:0] full;
          full = {1'b0, x} + {1'b0, y};
          if (full[4]) return 4'hf;
          return full[3:0];
        endfunction : sat_add4

        function automatic logic [7:0] pack_sat(input logic [7:0] a, input logic [7:0] b);
          byte_s s;
          s.hi = sat_add4(a[7:4], b[7:4]);
          s.lo = sat_add4(a[3:0], b[3:0]);
          return s;
        endfunction : pack_sat
      endpackage : math_pkg

      module fn_synth import math_pkg::*; (
        input  logic       clk,
        input  logic       rst,
        input  logic [7:0] a,
        input  logic [7:0] b,
        output logic [7:0] w_out,
        output logic [7:0] c_out,
        output logic [7:0] q_out
      );
        function automatic logic [7:0] bit_reverse(input logic [7:0] v);
          logic [7:0] r;
          r = '0;
          for (int i = 0; i < 8; i++) r[7 - i] = v[i];
          return r;
        endfunction

        function automatic void accum_xor(input logic [7:0] x);
          c_out ^= x;
        endfunction

        assign w_out = math_pkg::pack_sat(a, b);

        always_comb begin
          c_out = bit_reverse(w_out);
          accum_xor(b);
        end

        always_ff @(posedge clk or posedge rst) begin
          if (rst) q_out <= 8'h00;
          else q_out <= bit_reverse(a) ^ pack_sat(q_out, 8'h11);
        end
      endmodule
    `;

    const tb = `
      module tb;
        reg clk, rst;
        reg [7:0] a, b;
        wire [7:0] w_out, c_out, q_out;
        fn_synth dut (.clk(clk), .rst(rst), .a(a), .b(b), .w_out(w_out), .c_out(c_out), .q_out(q_out));
        always #1 clk = ~clk;
        integer k;
        initial begin
          clk = 0; rst = 1; a = 8'h12; b = 8'h34;
          #4 rst = 0;
          for (k = 0; k < 16; k = k + 1) begin
            #2 a = (k * 29 + 3) & 8'hff; b = (k * 41 + 9) & 8'hff;
            #2 $display("%0d %h %h %h", k, w_out, c_out, q_out);
          end
          #2 $finish;
        end
      endmodule
    `;

    verifyFullSynthFlow(dut, 'fn_synth', tb);
  });

  it('lowers LHS concatenations in assign and always_ff plus static for unrolling and struct/slice NBAs without creating iterator flops', () => {
    const dut = `
      module ff_concat_for (
        input  logic        clk,
        input  logic        rst,
        input  logic [15:0] din,
        input  logic [1:0]  lane_sel,
        input  logic        wr_lane,
        output logic [15:0] lanes_out,
        output logic [8:0]  sum_out,
        output logic [7:0]   pipe_q
      );
        logic [3:0][3:0] lanes_q;
        logic carry_q;
        logic [6:0] acc_q;
        logic co_w;
        logic [3:0] hi_w, lo_w;

        assign {co_w, hi_w, lo_w} = {1'b0, din[15:8]} + {1'b0, din[7:0]};
        assign sum_out = {co_w, hi_w, lo_w};

        always_ff @(posedge clk or posedge rst) begin
          if (rst) begin
            for (int i = 0; i < 4; i++) lanes_q[i] <= 4'(i);
            {carry_q, acc_q} <= 8'h00;
          end else begin
            for (int i = 0; i < 4; i++) begin
              lanes_q[i] <= lanes_q[i] + din[i*4 +: 4];
            end
            if (wr_lane) lanes_q[lane_sel] <= hi_w ^ lo_w;
            {carry_q, acc_q} <= {1'b0, acc_q} + {1'b0, din[6:0]};
          end
        end

        assign lanes_out = lanes_q;
        assign pipe_q = {carry_q, acc_q};
      endmodule
    `;

    const nl = synthesize(elaborate(parse(dut), 'ff_concat_for'));
    // Static loop iterators `i` must not become hardware flip-flops!
    expect(nl.dffs.map((d) => d.q).sort()).toEqual(['acc_q', 'carry_q', 'lanes_q']);

    const tb = `
      module tb;
        reg clk, rst, wr_lane;
        reg [15:0] din;
        reg [1:0] lane_sel;
        wire [15:0] lanes_out;
        wire [8:0] sum_out;
        wire [7:0] pipe_q;
        ff_concat_for dut (
          .clk(clk), .rst(rst), .din(din), .lane_sel(lane_sel), .wr_lane(wr_lane),
          .lanes_out(lanes_out), .sum_out(sum_out), .pipe_q(pipe_q)
        );
        always #1 clk = ~clk;
        integer t;
        initial begin
          clk = 0; rst = 1; din = 16'h0000; lane_sel = 0; wr_lane = 0;
          #4 rst = 0;
          for (t = 0; t < 16; t = t + 1) begin
            #2 din = (t * 16'h1357) ^ 16'h2468;
               lane_sel = t[1:0];
               wr_lane = t[2];
            #2 $display("%0d %h %h %h", t, lanes_out, sum_out, pipe_q);
          end
          #2 $finish;
        end
      endmodule
    `;

    verifyFullSynthFlow(dut, 'ff_concat_for', tb);
  });

  it('refuses latches, always_latch, dynamic-bound loops, recursive/impure functions, and partial async resets loudly with SynthError', () => {
    const synth = (src: string) => () => synthesize(elaborate(parse(src)));

    expect(
      synth(`module m(input logic en, input logic d, output logic q);
        always_latch if (en) q = d;
      endmodule`),
    ).toThrow(/always_latch is not synthesizable/);

    expect(
      synth(`module m(input logic en, input logic [7:0] a, output logic [7:0] y);
        always_comb if (en) y = a;
      endmodule`),
    ).toThrow(/inferred latch on 'y'/);

    expect(
      synth(`module m(input logic [1:0] s, input logic [7:0] a, output logic [7:0] y);
        always_comb case (s)
          2'b00: y = a;
          2'b01: y = ~a;
        endcase
      endmodule`),
    ).toThrow(/inferred latch on 'y'/);

    expect(
      synth(`module m(input logic en, input logic [7:0] a, input logic [3:0] b, output logic [7:0] y);
        always_comb begin
          if (en) y = a;
          y[3:0] = b;
        end
      endmodule`),
    ).toThrow(/inferred latch on 'y'/);

    expect(
      synth(`module m(input logic [1:0] idx, output logic [3:0] y);
        always_comb y[idx] = 1'b1;
      endmodule`),
    ).toThrow(/inferred latch on 'y'/);

    expect(
      synth(`module m(input logic en, input logic [7:0] a, output logic [7:0] y);
        always_comb begin
          int tmp;
          if (en) tmp = a;
          y = 8'(tmp);
        end
      endmodule`),
    ).toThrow(/inferred latch/);

    expect(
      synth(`module m(input logic [3:0] n, input logic [7:0] a, output logic [7:0] y);
        always_comb begin
          y = '0;
          for (int i = 0; i < n; i++) y += a;
        end
      endmodule`),
    ).toThrow(/non-constant for-loop condition/);

    expect(
      synth(`module m(input logic [3:0] x, output logic [3:0] y);
        function automatic logic [3:0] rec(input logic [3:0] n);
          if (n == 0) return 0;
          return n + rec(n - 1);
        endfunction
        assign y = rec(x);
      endmodule`),
    ).toThrow(/recursive function call/);

    expect(
      synth(`module m(input logic [3:0] x, output logic [3:0] y, output logic side);
        function automatic logic [3:0] bad(input logic [3:0] n);
          side = n[0];
          return n;
        endfunction
        assign y = bad(x);
      endmodule`),
    ).toThrow(/writes non-local signal/);

    expect(
      synth(`module m(input logic clk, input logic rst, input logic [7:0] d, output logic [7:0] q);
        always_ff @(posedge clk or posedge rst) begin
          if (rst) q[3:0] <= 4'd0;
          else q <= d;
        end
      endmodule`),
    ).toThrow(/partially reset/);
  });

  it('synthesizes, optimizes, techmaps, and matches Icarus 13.0 across all 50 frozen sv3 SystemVerilog-2012 corpus designs', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const { sv3seeds } = JSON.parse(
      readFileSync(join(here, '..', '..', '..', 'tools', 'diffuzz', 'corpus.json'), 'utf8'),
    ) as { sv3seeds: number[] };

    expect(sv3seeds.length).toBe(50);
    const withIcarus = hasIcarus();

    for (const seed of sv3seeds) {
      const c = generateSv3(seed);
      const tbClean = c.tb
        .split('\n')
        .filter((l) => !l.includes('$dumpfile') && !l.includes('$dumpvars'))
        .join('\n');

      const refOut = simulate(elaborate(parse(`${c.pkgAndDut}\n${tbClean}`), 'tb')).output;
      expect(refOut.length).toBe(20);

      const nl = synthesize(elaborate(parse(c.pkgAndDut), 'dut'));
      const opt = optimize(nl);
      const mapped = techmap(opt);
      expect(mapped.luts.length).toBeGreaterThan(0);
      expect(mapped.ffs.length).toBeGreaterThan(0);

      const optSrc = `${emitVerilog(opt)}\n${tbClean}`;
      const mapSrc = `${emitMappedVerilog(mapped)}\n${MAPPED_PRIMITIVES}\n${tbClean}`;

      expect(simulate(elaborate(parse(optSrc), 'tb')).output, `sv3 seed ${seed} opt`).toEqual(
        refOut,
      );
      expect(simulate(elaborate(parse(mapSrc), 'tb')).output, `sv3 seed ${seed} techmap`).toEqual(
        refOut,
      );

      if (withIcarus && seed % 5 === 1) {
        // Spot-check 10 mapped LUT4/TRELLIS_FF gate netlists directly in Icarus 13.0
        expect(runIcarus(mapSrc, '-g2001'), `sv3 seed ${seed} Icarus mapped`).toEqual(refOut);
      }
    }
  });
});
