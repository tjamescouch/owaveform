/*
 * Universal Dual-Oracle (and Triple-Oracle) Differential Suite:
 * Cross-verifies `owaveform` (simulation kernel, synthesis/gate-timing, and
 * `@owaveform/vcd` reader/writer/diff/assertions/timing/protocols) against
 * real Icarus Verilog 13.0 (`iverilog` + `vvp`) AND `yosys` VCD waveforms.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from '../../grammar/src/index.js';
import { elaborate, simulate } from '../../kernel/src/index.js';
import { hasIcarus } from '../../kernel/test/icarus.js';
import {
  analyzeTiming,
  optimize,
  simulateTimedMapped,
  synthesize,
  techmap,
} from '../../synth/src/index.js';
import {
  analyzeVcdTiming,
  checkVcdAssertions,
  decodeHandshake,
  decodeUart,
  decodeUlpi,
  diffVcd,
  parseVcd,
  writeVcd,
} from '../src/index.js';

function hasYosys(): boolean {
  try {
    const out = execFileSync('yosys', ['-V'], { stdio: 'pipe', encoding: 'utf8' });
    return /Yosys\s+\d+\.\d+/.test(out);
  } catch {
    return false;
  }
}

const ICARUS_OK = hasIcarus();
const YOSYS_OK = hasYosys();

/*
 * Realistic iCESugar-Pro / sel2rtl UART-wrapped Q7.13 MAC inference block:
 * - Receives 4 bytes (two signed 16-bit Q3.13 operands) over 8N1 UART (`DIV = 4`)
 * - Pulses `start` for 1 clock, runs a 4-cycle sequential multiply-accumulate, pulses `done`
 * - Transmits 4 little-endian signed int32 result bytes back out over `uart_tx`
 */
const SEL2RTL_UART_MAC_RTL = `
module uart_rx #(parameter DIV = 4) (
  input clk,
  input rst,
  input rx,
  output reg [7:0] data,
  output reg valid
);
  reg [1:0] state;
  reg [7:0] cnt;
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
        if (cnt == (DIV / 2) - 1) begin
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

module uart_tx #(parameter DIV = 4) (
  input clk,
  input rst,
  input [7:0] data,
  input send,
  output reg tx,
  output reg busy
);
  reg [7:0] cnt;
  reg [3:0] bitn;
  reg [9:0] shift;
  always @(posedge clk) begin
    if (rst) begin
      tx <= 1; busy <= 0; cnt <= 0; bitn <= 0; shift <= 0;
    end else if (busy == 0) begin
      if (send) begin
        shift <= {1'b1, data, 1'b0};
        busy <= 1; cnt <= 0; bitn <= 0;
      end
    end else begin
      if (cnt == DIV - 1) begin
        cnt <= 0;
        tx <= shift[0];
        shift <= {1'b1, shift[9:1]};
        if (bitn == 9) busy <= 0; else bitn <= bitn + 1;
      end else cnt <= cnt + 1;
    end
  end
endmodule

module mac_uart_top(
  input clk,
  input rst,
  input rx,
  output tx,
  output reg start,
  output reg done,
  output reg [2:0] state,
  output reg signed [31:0] acc
);
  wire [7:0] rxd;
  wire rxv;
  uart_rx #(.DIV(4)) u_rx(.clk(clk), .rst(rst), .rx(rx), .data(rxd), .valid(rxv));

  reg [7:0] txd;
  reg txsend;
  wire txbusy;
  uart_tx #(.DIV(4)) u_tx(.clk(clk), .rst(rst), .data(txd), .send(txsend), .tx(tx), .busy(txbusy));

  reg [1:0] in_idx;
  reg [1:0] mac_step;
  reg [1:0] out_idx;
  reg signed [15:0] op_a;
  reg signed [15:0] op_b;
  reg [31:0] out_shift;

  always @(posedge clk) begin
    if (rst) begin
      state <= 0; in_idx <= 0; mac_step <= 0; out_idx <= 0;
      op_a <= 0; op_b <= 0; acc <= 0; out_shift <= 0;
      start <= 0; done <= 0; txsend <= 0; txd <= 0;
    end else begin
      start <= 0;
      done <= 0;
      txsend <= 0;
      if (state == 0) begin
        if (rxv) begin
          case (in_idx)
            2'd0: op_a[7:0]  <= rxd;
            2'd1: op_a[15:8] <= rxd;
            2'd2: op_b[7:0]  <= rxd;
            2'd3: op_b[15:8] <= rxd;
          endcase
          if (in_idx == 2'd3) begin
            in_idx <= 0;
            state <= 1;
          end else in_idx <= in_idx + 1;
        end
      end else if (state == 1) begin
        start <= 1;
        acc <= -32'sd100;
        mac_step <= 0;
        state <= 2;
      end else if (state == 2) begin
        // 3-step MAC accumulation: -100 + 3 * (op_a * op_b)
        acc <= acc + (op_a * op_b);
        if (mac_step == 2'd2) begin
          done <= 1;
          out_shift <= acc + (op_a * op_b);
          out_idx <= 0;
          state <= 3;
        end else mac_step <= mac_step + 1;
      end else if (state == 3) begin
        if (!txbusy && !txsend) begin
          txd <= out_shift[7:0];
          txsend <= 1;
          out_shift <= {8'd0, out_shift[31:8]};
          if (out_idx == 2'd3) state <= 0;
          else out_idx <= out_idx + 1;
        end
      end
    end
  end
endmodule
`;

const SEL2RTL_UART_MAC_TB = `
module tb;
  reg clk = 0;
  reg rst = 1;
  reg rx = 1;
  wire tx;
  wire start;
  wire done;
  wire [2:0] state;
  wire signed [31:0] acc;

  mac_uart_top dut(
    .clk(clk), .rst(rst), .rx(rx), .tx(tx),
    .start(start), .done(done), .state(state), .acc(acc)
  );

  always #5 clk = ~clk;

  task send_uart_byte(input [7:0] b);
    integer k;
    begin
      // Start bit (4 clocks = 40 ticks)
      rx = 0;
      #40;
      for (k = 0; k < 8; k = k + 1) begin
        rx = b[k];
        #40;
      end
      // Stop bit
      rx = 1;
      #40;
    end
  endtask

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    #22 rst = 0;
    #20;
    // Send op_a = -25 (0xffe7), op_b = 34 (0x0022)
    // Expected: -100 + 3 * (-25 * 34) = -100 - 2550 = -2650
    send_uart_byte(8'he7);
    send_uart_byte(8'hff);
    send_uart_byte(8'h22);
    send_uart_byte(8'h00);
    // Allow MAC + 4 response UART bytes to complete
    #2400;
    $display("ACC=%0d", acc);
    $finish;
  end
endmodule
`;

describe.skipIf(!ICARUS_OK)(
  'Dual-Oracle VCD verification against Icarus Verilog 13.0 (vvp)',
  () => {
    it('matches Icarus 13.0 VCD signal-for-signal, decodes iCESugar-Pro/sel2rtl UART packets, and passes temporal assertions', () => {
      const dir = mkdtempSync(join(tmpdir(), 'owaveform-vcd-dual-'));
      try {
        const fullSrc = `${SEL2RTL_UART_MAC_RTL}\n${SEL2RTL_UART_MAC_TB}`;
        writeFileSync(join(dir, 'tb.v'), fullSrc, 'utf8');
        execFileSync('iverilog', ['-g2005-sv', '-o', join(dir, 'tb.vvp'), join(dir, 'tb.v')], {
          stdio: 'pipe',
          cwd: dir,
        });
        execFileSync('vvp', [join(dir, 'tb.vvp')], { stdio: 'pipe', cwd: dir });
        const icarusVcdText = readFileSync(join(dir, 'dump.vcd'), 'utf8');
        const icarusDoc = parseVcd(icarusVcdText);

        // Simulate the identical design in owaveform and emit owaveform VCD
        const sim = simulate(elaborate(parse(fullSrc), 'tb'), { maxTime: 10_000 });
        expect(sim.output).toEqual(['ACC=-2650']);
        const owfVcdText = writeVcd({
          signals: sim.signals,
          changes: sim.changes,
          endTime: sim.endTime,
          topScope: 'tb',
        });
        const owfDoc = parseVcd(owfVcdText);

        // 1. Differential VCD equivalence across every hierarchy signal at every posedge clk!
        const diff = diffVcd(owfDoc, icarusDoc, {
          clock: 'tb.clk',
          lhsPrefix: 'tb',
          rhsPrefix: 'tb',
          semantics: 'xz-equivalent',
        });
        expect(diff.ok).toBe(true);
        expect(diff.totalMismatches).toBe(0);
        expect(diff.pairedSignals.length).toBeGreaterThanOrEqual(15);

        // 2. Decode both RX (host->FPGA) and TX (FPGA->host) 8N1 UART frames from BOTH VCDs!
        for (const doc of [owfDoc, icarusDoc]) {
          const rxDecoded = decodeUart(doc, {
            line: 'tb.rx',
            clock: 'tb.clk',
            clocksPerBit: 4,
          });
          expect(rxDecoded.ok).toBe(true);
          expect(rxDecoded.bytes).toEqual([0xe7, 0xff, 0x22, 0x00]);

          const txDecoded = decodeUart(doc, {
            line: 'tb.tx',
            clock: 'tb.clk',
            clocksPerBit: 4,
          });
          expect(txDecoded.ok).toBe(true);
          expect(txDecoded.frames).toHaveLength(4);
          expect(txDecoded.words32Signed).toEqual([-2650]);

          // Also check internal uart_rx valid strobe handshake
          const rxStream = decodeHandshake(doc, {
            clock: 'tb.clk',
            valid: 'tb.dut.u_rx.valid',
            data: 'tb.dut.u_rx.data',
            reset: 'tb.rst',
          });
          expect(rxStream.ok).toBe(true);
          expect(rxStream.transfers.map((x) => Number(x.data))).toEqual([0xe7, 0xff, 0x22, 0x00]);

          // 3. Temporal assertions over both VCDs
          const assertions = checkVcdAssertions(
            doc,
            [
              'start_one_clock: $rose(tb.start) |-> ##1 !tb.start',
              'done_one_clock: $rose(tb.done) |-> ##1 !tb.done',
              'inference_latency: $rose(tb.start) |-> ##[1:8] $rose(tb.done)',
              'operands_held: (tb.state == 2) |-> ($stable(tb.dut.op_a) && $stable(tb.dut.op_b))',
              'tx_never_unknown: !$isunknown(tb.tx)',
              'cover_inference: cover $rose(tb.done)',
            ],
            { clock: 'tb.clk', reset: 'tb.rst == 1' },
          );
          expect(assertions.ok).toBe(true);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('verifies Cynthion USB-HS ULPI bidirectional inout [7:0] tristate turnaround (z vs x) against Icarus 13.0 VCD', () => {
      const ulpiSrc = `
module ulpi_tb;
  reg clk = 0;
  reg rst = 1;
  reg dir = 0;
  reg nxt = 0;
  reg stp = 0;
  reg link_oe = 0;
  reg phy_oe = 0;
  reg [7:0] link_out = 8'h00;
  reg [7:0] phy_out = 8'h00;

  wire [7:0] ulpi_data;
  assign ulpi_data = link_oe ? link_out : 8'bzzzz_zzzz;
  assign ulpi_data = phy_oe  ? phy_out  : 8'bzzzz_zzzz;

  always #5 clk = ~clk;

  initial begin
    $dumpfile("ulpi.vcd");
    $dumpvars(0, ulpi_tb);
    #12 rst = 0;
    // Link transmits TXCMD (PID = DATA0 = 4'h3 -> 0x43) + 2 payload bytes 0xde, 0xad + STP
    link_oe = 1; phy_oe = 0; dir = 0; nxt = 1; stp = 0; link_out = 8'h43;
    #10 link_out = 8'hde;
    #10 link_out = 8'had;
    #10 nxt = 0; stp = 1; link_out = 8'h00;
    // Turnaround Link -> PHY (1 cycle both drivers off -> true 8'bzzzz_zzzz!)
    #10 stp = 0; link_oe = 0; phy_oe = 0; dir = 1;
    // PHY streams 2 RX payload bytes 0xbe, 0xef
    #10 phy_oe = 1; nxt = 1; phy_out = 8'hbe;
    #10 phy_out = 8'hef;
    // Turnaround PHY -> Link (true 8'bzzzz_zzzz)
    #10 phy_oe = 0; nxt = 0; dir = 0;
    #10 link_oe = 1; link_out = 8'h00;
    #20 $finish;
  end
endmodule
`;
      const dir = mkdtempSync(join(tmpdir(), 'owaveform-ulpi-dual-'));
      try {
        writeFileSync(join(dir, 'ulpi.v'), ulpiSrc, 'utf8');
        execFileSync('iverilog', ['-g2005-sv', '-o', join(dir, 'ulpi.vvp'), join(dir, 'ulpi.v')], {
          stdio: 'pipe',
          cwd: dir,
        });
        execFileSync('vvp', [join(dir, 'ulpi.vvp')], { stdio: 'pipe', cwd: dir });
        const icarusDoc = parseVcd(readFileSync(join(dir, 'ulpi.vcd'), 'utf8'));
        expect(icarusDoc.sawZ.has('ulpi_tb.ulpi_data')).toBe(true);

        const ulpiRep = decodeUlpi(icarusDoc, {
          clock: 'ulpi_tb.clk',
          data: 'ulpi_tb.ulpi_data',
          dir: 'ulpi_tb.dir',
          nxt: 'ulpi_tb.nxt',
          stp: 'ulpi_tb.stp',
          reset: 'ulpi_tb.rst',
        });
        expect(ulpiRep.ok).toBe(true);
        expect(ulpiRep.turnaroundCycles).toBe(2);
        expect(ulpiRep.highZTurnarounds).toBe(2);
        expect(ulpiRep.events.find((e) => e.kind === 'tx-packet')).toMatchObject({
          pid: 0x3,
          payload: [0xde, 0xad],
        });
        expect(ulpiRep.events.find((e) => e.kind === 'rx-packet')).toMatchObject({
          payload: [0xbe, 0xef],
        });

        // Exact 4-state SVA assertion distinguishing `8'bzzzz_zzzz` from `8'bxxxx_xxxx`!
        const assertRep = checkVcdAssertions(
          icarusDoc,
          ["turnaround_highz: $changed(dir) |-> (ulpi_data === 8'bzzzz_zzzz && !stp)"],
          { clock: 'ulpi_tb.clk', reset: 'ulpi_tb.rst == 1', scopePrefix: 'ulpi_tb' },
        );
        expect(assertRep.ok).toBe(true);
        expect(assertRep.results[0].passCount).toBe(2);

        // Cross-verify owaveform kernel simulation of the same tristate ULPI bench
        const sim = simulate(elaborate(parse(ulpiSrc), 'ulpi_tb'), { maxTime: 500 });
        const owfDoc = parseVcd(
          writeVcd({
            signals: sim.signals,
            changes: sim.changes,
            endTime: sim.endTime,
            topScope: 'ulpi_tb',
          }),
        );
        const diff = diffVcd(owfDoc, icarusDoc, {
          clock: 'clk',
          semantics: 'xz-equivalent',
        });
        expect(diff.ok).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('cross-verifies @owaveform/synth picosecond gate-timing VCD against Icarus 13.0 RTL VCD and catches overclocked setup violations', () => {
      const dutSrc = `
module mac_pipe(
  input clk,
  input rst,
  input [7:0] a,
  output reg [15:0] acc
);
  always @(posedge clk) begin
    if (rst) acc <= 16'd0;
    else acc <= acc + (a * a);
  end
endmodule
`;
      const tbSrc = `${dutSrc}
module tb;
  reg clk = 0;
  reg rst = 1;
  reg [7:0] a = 0;
  wire [15:0] acc;
  mac_pipe dut(.clk(clk), .rst(rst), .a(a), .acc(acc));

  always #10000 clk = ~clk;

  integer c;
  initial begin
    $dumpfile("rtl.vcd");
    $dumpvars(0, tb);
    // Match simulateTimedMapped default auto-stimulus (period = 20,000 ps, resetCycles = 2):
    // a launches c at (c-1)*20000 + 10200; rst deasserts after 2nd posedge (#30000)
    #10200 a = 8'd1;
    #20000 a = 8'd2;
    #300 rst = 0;
    for (c = 3; c <= 12; c = c + 1) begin
      #19700 a = c[7:0];
      #300;
    end
    #20000 $finish;
  end
endmodule
`;
      const dir = mkdtempSync(join(tmpdir(), 'owaveform-gate-vcd-'));
      try {
        writeFileSync(join(dir, 'tb.v'), tbSrc, 'utf8');
        execFileSync('iverilog', ['-g2005-sv', '-o', join(dir, 'tb.vvp'), join(dir, 'tb.v')], {
          stdio: 'pipe',
          cwd: dir,
        });
        execFileSync('vvp', [join(dir, 'tb.vvp')], { stdio: 'pipe', cwd: dir });
        const icarusDoc = parseVcd(readFileSync(join(dir, 'rtl.vcd'), 'utf8'));

        const mapped = techmap(optimize(synthesize(elaborate(parse(dutSrc), 'mac_pipe'))));
        const cleanTimed = simulateTimedMapped(mapped, {
          periodPs: 20_000,
          cycles: 12,
          resetCycles: 2,
        });
        expect(cleanTimed.violations).toHaveLength(0);
        const gateVcd = writeVcd({
          signals: cleanTimed.signals,
          changes: cleanTimed.changes,
          endTime: cleanTimed.endTimePs,
          timescale: '1ps',
          topScope: 'dut',
        });

        const diff = diffVcd(icarusDoc, gateVcd, {
          clock: 'clk',
          lhsPrefix: 'tb.dut',
          rhsPrefix: 'dut',
          signals: ['acc'],
          samplePhase: 'before-next-edge',
          startCycle: 2,
          maxCycles: 10,
          allowCycleCountMismatch: true,
          semantics: 'exact-4state',
        });
        expect(diff.ok).toBe(true);

        // Verify combinational carry/DSP bounces on cleanTimed VCD via analyzeVcdTiming,
        // and verify setup/hold violation + X-injection detection on a violated timed VCD!
        const cleanTimingRep = analyzeVcdTiming(gateVcd, {
          clock: 'dut.clk',
          reset: 'dut.rst',
          detectCycleBounces: true,
        });
        expect(cleanTimingRep.ok).toBe(true);
        expect(cleanTimingRep.summary.totalBitToggles).toBeGreaterThan(10);

        const syncMapped = techmap(
          optimize(
            synthesize(
              elaborate(
                parse(
                  'module sync_ff(input clk, input rst, input [3:0] d, output reg [3:0] q); always @(posedge clk or posedge rst) if (rst) q <= 0; else q <= d; endmodule',
                ),
                'sync_ff',
              ),
            ),
          ),
        );
        const violated = simulateTimedMapped(syncMapped, {
          maxTimePs: 26_000,
          stimulus: {
            clk: [
              { timePs: 0, value: 0 },
              { timePs: 5_000, value: 1 },
              { timePs: 10_000, value: 0 },
              { timePs: 15_000, value: 1 }, // setup violation: d changes at 14_900 (100 ps < 190 ps)
              { timePs: 20_000, value: 0 },
              { timePs: 25_000, value: 1 }, // captures X on q from previous edge
            ],
            rst: [
              { timePs: 0, value: 1 },
              { timePs: 7_000, value: 0 },
            ],
            d: [
              { timePs: 0, value: 5 },
              { timePs: 14_900, value: 10 },
            ],
          },
        });
        expect(violated.violations.some((v) => v.kind === 'setup')).toBe(true);
        const overVcd = writeVcd({
          signals: violated.signals,
          changes: violated.changes,
          endTime: violated.endTimePs,
          timescale: '1ps',
        });
        const timingRep = analyzeVcdTiming(overVcd, {
          clock: 'top.clk',
          reset: 'top.rst',
          setupTicks: 190,
          holdTicks: 80,
        });
        expect(timingRep.ok).toBe(false);
        expect(timingRep.summary.setupViolations).toBe(1);
        expect(timingRep.summary.unknownCaptures).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('runs project CLI --dump-vcd and --diff-vcd against a live Icarus 13.0 VCD', () => {
      const dir = mkdtempSync(join(tmpdir(), 'owaveform-proj-vcd-'));
      try {
        const rtl = `module top(input clk, input rst, output reg [7:0] q);
  always @(posedge clk) if (rst) q <= 8'd0; else q <= q + 8'd3;
endmodule
module tb;
  reg clk = 0;
  reg rst = 1;
  wire [7:0] q;
  top u0(.clk(clk), .rst(rst), .q(q));
  always #5 clk = ~clk;
  initial begin
    $dumpfile("icarus.vcd");
    $dumpvars(0, tb);
    #12 rst = 0;
    #80 $finish;
  end
endmodule
`;
        writeFileSync(join(dir, 'top.v'), rtl, 'utf8');
        writeFileSync(
          join(dir, 'owaveform.json'),
          JSON.stringify({ version: 1, owaveform: '0.2.0', files: ['top.v'], top: 'tb' }),
          'utf8',
        );
        execFileSync('iverilog', ['-g2005-sv', '-o', join(dir, 'tb.vvp'), join(dir, 'top.v')], {
          stdio: 'pipe',
          cwd: dir,
        });
        execFileSync('vvp', [join(dir, 'tb.vvp')], { stdio: 'pipe', cwd: dir });

        const out = execFileSync(
          'pnpm',
          [
            '--filter',
            '@owaveform/project',
            'exec',
            'node',
            '--import',
            'tsx',
            'src/cli.ts',
            dir,
            '--dump-vcd',
            join(dir, 'owf.vcd'),
            '--diff-vcd',
            join(dir, 'icarus.vcd'),
            '--clock',
            'clk',
          ],
          { stdio: 'pipe', encoding: 'utf8' },
        );
        expect(out).toContain('VCD DIFF PASS');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(!ICARUS_OK || !YOSYS_OK)(
  'Triple-Oracle VCD verification against Icarus Verilog 13.0 (vvp) + Yosys',
  () => {
    it('holds Yosys-synthesized mac_uart_top VCD bit-identical to owaveform and Icarus RTL VCDs', () => {
      const dir = mkdtempSync(join(tmpdir(), 'owaveform-yosys-triple-'));
      try {
        const rtlPath = join(dir, 'rtl.v');
        const synthPath = join(dir, 'synth.v');
        const tbOnlyPath = join(dir, 'tb.v');
        writeFileSync(rtlPath, SEL2RTL_UART_MAC_RTL, 'utf8');
        writeFileSync(tbOnlyPath, SEL2RTL_UART_MAC_TB, 'utf8');

        // 1. Synthesize `mac_uart_top` hierarchy through Yosys!
        execFileSync(
          'yosys',
          [
            '-q',
            '-p',
            `read_verilog ${rtlPath}; synth -top mac_uart_top; write_verilog -noattr ${synthPath}`,
          ],
          { stdio: 'pipe', cwd: dir },
        );

        // 2. Simulate Yosys gate-level Verilog under Icarus 13.0 (`vvp`) -> `dump.vcd`
        execFileSync(
          'iverilog',
          ['-g2005-sv', '-o', join(dir, 'synth.vvp'), synthPath, tbOnlyPath],
          { stdio: 'pipe', cwd: dir },
        );
        execFileSync('vvp', [join(dir, 'synth.vvp')], { stdio: 'pipe', cwd: dir });
        const yosysGateDoc = parseVcd(readFileSync(join(dir, 'dump.vcd'), 'utf8'));

        // 3. Simulate original RTL in owaveform -> `owf.vcd`
        const sim = simulate(
          elaborate(parse(`${SEL2RTL_UART_MAC_RTL}\n${SEL2RTL_UART_MAC_TB}`), 'tb'),
          { maxTime: 10_000 },
        );
        const owfDoc = parseVcd(
          writeVcd({
            signals: sim.signals,
            changes: sim.changes,
            endTime: sim.endTime,
            topScope: 'tb',
          }),
        );

        // 4. Compare architectural ports & state cycle-for-cycle after reset settles!
        const diff = diffVcd(owfDoc, yosysGateDoc, {
          clock: 'tb.clk',
          lhsPrefix: 'tb',
          rhsPrefix: 'tb',
          signals: ['clk', 'rst', 'rx', 'tx', 'start', 'done', 'state', 'acc'],
          startCycle: 3,
          semantics: 'exact-4state',
        });
        expect(diff.ok).toBe(true);
        expect(diff.totalMismatches).toBe(0);

        // 5. Decode UART output packet directly from the Yosys gate-level VCD
        const uart = decodeUart(yosysGateDoc, {
          line: 'tb.tx',
          clock: 'tb.clk',
          clocksPerBit: 4,
        });
        expect(uart.ok).toBe(true);
        expect(uart.words32Signed).toEqual([-2650]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('aligns and verifies Yosys built-in `sim -vcd` dump against owaveform and Icarus 13.0 VCDs across different clock periods', () => {
      const grayDesign = `
module gray_acc(
  input clk,
  input rst,
  output reg [7:0] count,
  output [7:0] gray,
  output reg [11:0] sum
);
  assign gray = count ^ (count >> 1);
  always @(posedge clk) begin
    if (rst) begin
      count <= 8'd0;
      sum <= 12'd0;
    end else begin
      count <= count + 8'd1;
      sum <= sum + {4'd0, count};
    end
  end
endmodule
`;
      const dir = mkdtempSync(join(tmpdir(), 'owaveform-yosys-simvcd-'));
      try {
        const rtlPath = join(dir, 'gray_acc.v');
        const yosysVcdPath = join(dir, 'yosys.vcd');
        writeFileSync(rtlPath, grayDesign, 'utf8');

        // 1. Run Yosys's own event simulator (`sim -vcd`) — emits 1-bit `b0`/`b1`/`bx` vectors at #10, #20, ...
        execFileSync(
          'yosys',
          [
            '-q',
            '-p',
            `read_verilog ${rtlPath}; prep -top gray_acc; sim -clock clk -reset rst -rstlen 2 -n 16 -vcd ${yosysVcdPath} -w gray_acc`,
          ],
          { stdio: 'pipe', cwd: dir },
        );
        const yosysDoc = parseVcd(readFileSync(yosysVcdPath, 'utf8'));
        expect(yosysDoc.version).toContain('Yosys');

        // 2. Run owaveform auto-clocked simulation (clk posedges at #1, #3, #5..., resetCycles = 2)
        const owfSim = simulate(elaborate(parse(grayDesign), 'gray_acc'), {
          cycles: 16,
          resetCycles: 2,
        });
        const owfDoc = parseVcd(
          writeVcd({
            signals: owfSim.signals,
            changes: owfSim.changes,
            endTime: owfSim.endTime,
            topScope: 'gray_acc',
          }),
        );

        // 3. Run Icarus 13.0 with a #7 half-period clock (clk posedges at #7, #21, #35...)
        const icarusTb = `${grayDesign}
module tb;
  reg clk = 0;
  reg rst = 1;
  wire [7:0] count;
  wire [7:0] gray;
  wire [11:0] sum;
  gray_acc dut(.clk(clk), .rst(rst), .count(count), .gray(gray), .sum(sum));
  always #7 clk = ~clk;
  initial begin
    $dumpfile("icarus.vcd");
    $dumpvars(0, tb);
    // Active for 2 posedges (#7 and #21), deasserted at #28 before 3rd posedge (#35)
    #28 rst = 0;
    #200 $finish;
  end
endmodule
`;
        writeFileSync(join(dir, 'tb.v'), icarusTb, 'utf8');
        execFileSync('iverilog', ['-g2005-sv', '-o', join(dir, 'tb.vvp'), join(dir, 'tb.v')], {
          stdio: 'pipe',
          cwd: dir,
        });
        execFileSync('vvp', [join(dir, 'tb.vvp')], { stdio: 'pipe', cwd: dir });
        const icarusDoc = parseVcd(readFileSync(join(dir, 'icarus.vcd'), 'utf8'));

        // Cycle-by-cycle VCD equivalence across all 16 clock edges (different periods & formats)!
        const owfVsYosys = diffVcd(owfDoc, yosysDoc, {
          clock: 'clk',
          signals: ['clk', 'count', 'gray', 'sum'],
          maxCycles: 16,
          semantics: 'exact-4state',
        });
        expect(owfVsYosys.ok).toBe(true);
        expect(owfVsYosys.pointsCompared).toBe(16);

        const icarusVsYosys = diffVcd(icarusDoc, yosysDoc, {
          clock: 'clk',
          lhsPrefix: 'tb.dut',
          rhsPrefix: 'gray_acc',
          signals: ['clk', 'count', 'gray', 'sum'],
          maxCycles: 16,
          allowCycleCountMismatch: true,
          semantics: 'exact-4state',
        });
        expect(icarusVsYosys.ok).toBe(true);
        expect(icarusVsYosys.pointsCompared).toBe(16);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
