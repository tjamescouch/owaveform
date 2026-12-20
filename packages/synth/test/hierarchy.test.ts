// G3.2: Hierarchical synthesis (closing the D21 submodule gap).
// Verifies that designs instantiating parameterized combinational, sequential,
// DSP (MULT18X18D), BRAM (DP16KD), and generate-loop submodules synthesize,
// optimize, techmap, emit nextpnr JSON, pass STA/timed-sim, and simulate
// bit-identically against original RTL in both our kernel and Icarus 13.0.
import { describe, it, expect } from 'vitest';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import {
  analyzeTiming,
  emitMappedJson,
  emitMappedVerilog,
  emitVerilog,
  MAPPED_PRIMITIVES,
  optimize,
  simulateTimedMapped,
  synthesize,
  SynthError,
  techmap,
} from '../src/index.js';
import { hasIcarus, runIcarus } from '../../kernel/test/icarus.js';

const BOARD_HIERARCHY_DUT = `
module mini_rx #(parameter DIV = 4) (
  input clk,
  input rst,
  input rx,
  output reg [7:0] data,
  output reg valid
);
  reg [1:0] state;
  reg [3:0] cnt;
  reg [2:0] bitn;
  reg [7:0] shift;
  always @(posedge clk) begin
    if (rst) begin
      state <= 0; cnt <= 0; bitn <= 0; valid <= 0; data <= 0; shift <= 0;
    end else begin
      valid <= 0;
      if (state == 0) begin
        cnt <= 0; bitn <= 0;
        if (rx == 0) state <= 1;
      end else if (state == 1) begin
        if (cnt == (DIV / 2)) begin
          cnt <= 0;
          if (rx == 0) state <= 2; else state <= 0;
        end else cnt <= cnt + 1;
      end else if (state == 2) begin
        if (cnt == DIV - 1) begin
          cnt <= 0;
          shift <= {rx, shift[7:1]};
          if (bitn == 7) state <= 3; else bitn <= bitn + 1;
        end else cnt <= cnt + 1;
      end else begin
        if (cnt == DIV - 1) begin
          cnt <= 0; state <= 0; data <= shift; valid <= 1;
        end else cnt <= cnt + 1;
      end
    end
  end
endmodule

module mac_core (
  input clk,
  input rst,
  input start,
  input signed [15:0] x,
  output reg signed [15:0] y,
  output reg done
);
  reg signed [15:0] coef [0:3];
  initial begin
    coef[0] = 16'sd3;
    coef[1] = -16'sd2;
    coef[2] = 16'sd5;
    coef[3] = 16'sd1;
  end

  reg [1:0] idx;
  reg running;
  reg signed [15:0] w_reg;
  reg signed [15:0] acc;
  wire signed [31:0] prod = x * w_reg;

  always @(posedge clk) begin
    if (running) w_reg <= coef[idx];
  end

  always @(posedge clk) begin
    if (rst) begin
      idx <= 0; running <= 0; acc <= 0; y <= 0; done <= 0;
    end else begin
      done <= 0;
      if (!running) begin
        if (start) begin
          running <= 1;
          idx <= 0;
          acc <= 0;
        end
      end else begin
        if (idx > 0) acc <= acc + prod[15:0];
        if (idx == 3) begin
          running <= 0;
          y <= acc + prod[15:0];
          done <= 1;
        end else begin
          idx <= idx + 1;
        end
      end
    end
  end
endmodule

module board_top (
  input clk,
  input btn_n,
  input rx_i,
  output signed [15:0] result_o,
  output done_n
);
  wire rst = ~btn_n;
  wire [7:0] rxd;
  wire rxv;
  mini_rx #(.DIV(4)) u_rx (.clk(clk), .rst(rst), .rx(rx_i), .data(rxd), .valid(rxv));

  wire signed [15:0] sx = {{8{rxd[7]}}, rxd};
  wire core_done;
  mac_core u_core (
    .clk(clk),
    .rst(rst),
    .start(rxv),
    .x(sx),
    .y(result_o),
    .done(core_done)
  );
  assign done_n = ~core_done;
endmodule
`;

const BOARD_HIERARCHY_TB = `
module tb;
  reg clk;
  reg btn_n;
  reg rx_i;
  wire signed [15:0] result_o;
  wire done_n;

  board_top dut (
    .clk(clk),
    .btn_n(btn_n),
    .rx_i(rx_i),
    .result_o(result_o),
    .done_n(done_n)
  );

  integer b;
  reg [7:0] tx_byte;

  initial begin
    clk = 0;
    btn_n = 0;
    rx_i = 1;
    tx_byte = 8'sd7;
    #8 btn_n = 1;
    #8;
    // Send start bit (0), 8 data bits LSB-first (4 clocks = 8 time units per bit), stop bit (1)
    rx_i = 0; #8;
    for (b = 0; b < 8; b = b + 1) begin
      rx_i = tx_byte[b];
      #8;
    end
    rx_i = 1; #8;
    // Wait for mac_core completion and print result
    #40;
    $display("RES=%0d DONE_N=%0d", result_o, done_n);
    $finish;
  end

  always #1 clk = ~clk;
endmodule
`;

describe('hierarchical synthesis across submodule instances and generate loops', () => {
  it('synthesizes, optimizes, techmaps (LUT4 + MULT18X18D + DP16KD), and simulates a UART + MAC board hierarchy bit-identically', () => {
    const design = elaborate(parse(BOARD_HIERARCHY_DUT), 'board_top');
    const nl = synthesize(design);

    // Only top-level board_top ports appear as module ports
    expect(nl.ports.map((p) => `${p.dir}:${p.name}`)).toEqual([
      'input:clk',
      'input:btn_n',
      'input:rx_i',
      'output:result_o',
      'output:done_n',
    ]);

    const opt = optimize(nl);
    expect(opt.cells.length).toBeLessThan(nl.cells.length);

    const mapped = techmap(opt);
    expect(mapped.muls.length).toBeGreaterThanOrEqual(1);
    expect(mapped.brams.length).toBeGreaterThanOrEqual(1);

    const json = JSON.parse(emitMappedJson(mapped));
    expect(Object.keys(json.modules.board_top.ports)).toEqual([
      'clk',
      'btn_n',
      'rx_i',
      'result_o',
      'done_n',
    ]);

    const sta = analyzeTiming(mapped, { periodPs: 40_000 });
    expect(sta.fmaxMhz).not.toBeNull();
    expect(sta.resources.muls).toBe(mapped.muls.length);
    expect(sta.resources.brams).toBe(mapped.brams.length);

    const refOut = simulate(
      elaborate(parse(BOARD_HIERARCHY_DUT + '\n' + BOARD_HIERARCHY_TB), 'tb'),
    ).output;
    expect(refOut.length).toBe(1);

    const rawOut = simulate(
      elaborate(parse(emitVerilog(nl) + '\n' + BOARD_HIERARCHY_TB), 'tb'),
    ).output;
    const optOut = simulate(
      elaborate(parse(emitVerilog(opt) + '\n' + BOARD_HIERARCHY_TB), 'tb'),
    ).output;
    const mapSrc = emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES + '\n' + BOARD_HIERARCHY_TB;
    const mapOut = simulate(elaborate(parse(mapSrc), 'tb')).output;

    expect(rawOut).toEqual(refOut);
    expect(optOut).toEqual(refOut);
    expect(mapOut).toEqual(refOut);

    if (hasIcarus()) {
      expect(runIcarus(BOARD_HIERARCHY_DUT + '\n' + BOARD_HIERARCHY_TB)).toEqual(refOut);
      expect(runIcarus(emitVerilog(opt) + '\n' + BOARD_HIERARCHY_TB)).toEqual(refOut);
      expect(runIcarus(mapSrc)).toEqual(refOut);
    }
  });

  it('handles forward combinational child wires and generate-for submodule arrays across emitVerilog, techmap, and timed gate sim', () => {
    const dut = `
      module comb_add #(parameter K = 1) (input [7:0] a, output [7:0] y);
        assign y = a + K;
      endmodule

      module pipe_stage (input clk, input rst, input [7:0] d, output reg [7:0] q);
        wire [7:0] next_d;
        comb_add #(.K(3)) u_add (.a(d), .y(next_d));
        always @(posedge clk or posedge rst) begin
          if (rst) q <= 8'd0;
          else q <= next_d;
        end
      endmodule

      module chain_top (input clk, input rst, input [7:0] x, output [7:0] y);
        wire [7:0] tap [0:2];
        // Read child combinational wire via tap0 before generate-for child instances
        wire [7:0] pre;
        comb_add #(.K(2)) u_pre (.a(x), .y(pre));

        wire [7:0] s0, s1;
        genvar i;
        generate
          for (i = 0; i < 2; i = i + 1) begin : stg
            wire [7:0] din = (i == 0) ? pre : s0;
            wire [7:0] dout;
            pipe_stage u_p (.clk(clk), .rst(rst), .d(din), .q(dout));
            if (i == 0) assign s0 = dout;
            else assign s1 = dout;
          end
        endgenerate
        assign y = s1;
      endmodule
    `;
    const tb = `
      module tb;
        reg clk, rst;
        reg [7:0] x;
        wire [7:0] y;
        chain_top dut (.clk(clk), .rst(rst), .x(x), .y(y));
        initial begin
          clk = 0; rst = 1; x = 8'd10;
          #4 rst = 0;
          #10 $display("Y1=%0d", y);
          x = 8'd25;
          #10 $display("Y2=%0d", y);
          $finish;
        end
        always #1 clk = ~clk;
      endmodule
    `;
    // Remove unused memory `tap` so we focus cleanly on generate-for submodule array
    const cleanDut = dut.replace('wire [7:0] tap [0:2];', '');
    const design = elaborate(parse(cleanDut), 'chain_top');
    const nl = optimize(synthesize(design));
    const mapped = techmap(nl);

    // Timed gate simulator preserves hierarchical dotted signal names for waveform tree
    const timed = simulateTimedMapped(mapped, { periodPs: 10_000, cycles: 8 });
    const sigNames = timed.signals.map((s) => s.name);
    expect(sigNames.some((n) => n.startsWith('stg[0].u_p.'))).toBe(true);
    expect(sigNames.some((n) => n.startsWith('u_pre.'))).toBe(true);

    const refOut = simulate(elaborate(parse(cleanDut + '\n' + tb), 'tb')).output;
    const emitOut = simulate(elaborate(parse(emitVerilog(nl) + '\n' + tb), 'tb')).output;
    const mapOut = simulate(
      elaborate(parse(emitMappedVerilog(mapped) + '\n' + MAPPED_PRIMITIVES + '\n' + tb), 'tb'),
    ).output;

    expect(refOut).toEqual(['Y1=18', 'Y2=33']);
    expect(emitOut).toEqual(refOut);
    expect(mapOut).toEqual(refOut);
    if (hasIcarus()) {
      expect(runIcarus(emitVerilog(nl) + '\n' + tb)).toEqual(refOut);
    }
  });

  it('refuses cross-module combinational loops and child inout ports by name', () => {
    const loopSrc = `
      module inv1 (input a, output y); assign y = ~a; endmodule
      module top (output z);
        wire w0, w1;
        inv1 u0 (.a(w1), .y(w0));
        inv1 u1 (.a(w0), .y(w1));
        assign z = w1;
      endmodule
    `;
    expect(() => synthesize(elaborate(parse(loopSrc), 'top'))).toThrowError(
      /combinational loop detected/,
    );

    const inoutChildSrc = `
      module pad_child (input en, input d, inout io);
        assign io = en ? d : 1'bz;
      endmodule
      module top (input en, input d, output y);
        wire bus;
        pad_child u0 (.en(en), .d(d), .io(bus));
        assign y = bus;
      endmodule
    `;
    expect(() => synthesize(elaborate(parse(inoutChildSrc), 'top'))).toThrowError(/inout port/);
  });
});
