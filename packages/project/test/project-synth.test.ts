// End-to-end multi-file, multi-module project synthesis tests:
// verifies `synthesizeProject` and `pnpm project --synth` across connected
// SystemVerilog/Verilog hierarchies, packages, macros, DSPs, BRAMs, and
// testbench roots against Icarus Verilog 13.0.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { simulateProject, synthesizeProject } from '../src/index.js';
import { hasIcarus } from '../src/icarus.js';

const CONNECTED_SOC_PROJECT: Record<string, string> = {
  'owaveform.json': JSON.stringify({
    version: 1,
    owaveform: '0.1.0',
    files: [
      'rtl/soc_pkg.sv',
      'rtl/lfsr_src.sv',
      'rtl/fir_tap_rom.sv',
      'rtl/mac_pipe.sv',
      'rtl/soc_top.sv',
      'tb/soc_tb.sv',
    ],
    includeDirs: ['inc'],
    top: 'soc_top',
    testbenches: ['soc_tb'],
  }),
  'inc/soc_defs.vh': "`define TAP_MASK 2'b11\n",
  'rtl/soc_pkg.sv': `package soc_pkg;
  typedef logic [7:0] sample_t;
  typedef logic signed [15:0] acc_t;
endpackage
`,
  'rtl/lfsr_src.sv': `module lfsr_src #(parameter [7:0] SEED = 8'h35) (
  input logic clk,
  input logic rst,
  input logic step,
  output logic [7:0] val_o,
  output logic [1:0] idx_o
);
  always_ff @(posedge clk) begin
    if (rst) begin
      val_o <= SEED;
      idx_o <= 2'd0;
    end else if (step) begin
      val_o <= {val_o[6:0], val_o[7] ^ val_o[5] ^ val_o[4] ^ val_o[3]};
      idx_o <= idx_o + 2'd1;
    end
  end
endmodule
`,
  'rtl/fir_tap_rom.sv': `\`include "soc_defs.vh"
module fir_tap_rom (
  input logic clk,
  input logic [1:0] addr_i,
  output logic signed [7:0] tap_o
);
  reg signed [7:0] rom [0:3];
  initial begin
    rom[0] = 8'sd3;
    rom[1] = -8'sd2;
    rom[2] = 8'sd5;
    rom[3] = 8'sd1;
  end
  always @(posedge clk) begin
    tap_o <= rom[addr_i & \`TAP_MASK];
  end
endmodule
`,
  'rtl/mac_pipe.sv': `module mac_pipe import soc_pkg::*; (
  input logic clk,
  input logic rst,
  input logic en,
  input sample_t sample_i,
  input logic signed [7:0] coeff_i,
  output acc_t acc_o
);
  wire signed [8:0] sx = {1'b0, sample_i};
  wire signed [16:0] prod = sx * coeff_i;
  always_ff @(posedge clk) begin
    if (rst) acc_o <= 16'sd0;
    else if (en) acc_o <= acc_o + prod[15:0];
  end
endmodule
`,
  'rtl/soc_top.sv': `module soc_top import soc_pkg::*; (
  input logic clk,
  input logic rst,
  input logic en,
  output sample_t raw_o,
  output acc_t result_o
);
  logic [1:0] tap_idx;
  logic signed [7:0] tap_coeff;
  logic en_d;

  lfsr_src #(.SEED(8'h1D)) u_src (
    .clk(clk),
    .rst(rst),
    .step(en),
    .val_o(raw_o),
    .idx_o(tap_idx)
  );

  fir_tap_rom u_rom (
    .clk(clk),
    .addr_i(tap_idx),
    .tap_o(tap_coeff)
  );

  always_ff @(posedge clk) begin
    if (rst) en_d <= 1'b0;
    else en_d <= en;
  end

  mac_pipe u_mac (
    .clk(clk),
    .rst(rst),
    .en(en_d),
    .sample_i(raw_o),
    .coeff_i(tap_coeff),
    .acc_o(result_o)
  );
endmodule
`,
  'tb/soc_tb.sv': `module soc_tb;
  reg clk = 0;
  reg rst = 1;
  reg en = 0;
  wire [7:0] raw_o;
  wire signed [15:0] result_o;

  soc_top dut (
    .clk(clk),
    .rst(rst),
    .en(en),
    .raw_o(raw_o),
    .result_o(result_o)
  );

  always #1 clk = ~clk;
  initial begin
    #4 rst = 0; en = 1;
    #20 en = 0;
    #4 $display("RAW=%0d RES=%0d", raw_o, result_o);
    $finish;
  end
endmodule
`,
};

describe('multi-file, multi-module project synthesis', () => {
  it('synthesizes a 5-file connected hierarchy (SV package + macro include + LFSR + BRAM ROM + DSP MAC) bit-identically', () => {
    const manifest = JSON.parse(CONNECTED_SOC_PROJECT['owaveform.json']);
    const synth = synthesizeProject(
      { manifest, files: CONNECTED_SOC_PROJECT },
      { top: 'soc_top', targetMhz: 100 },
    );

    expect(synth.extractedFromTestbench).toBe(false);
    expect(synth.targetName).toBe('soc_top');
    expect(synth.compiled.reachableFiles).toEqual([
      'rtl/soc_pkg.sv',
      'rtl/lfsr_src.sv',
      'rtl/fir_tap_rom.sv',
      'inc/soc_defs.vh',
      'rtl/mac_pipe.sv',
      'rtl/soc_top.sv',
    ]);
    expect(synth.sta.resources.luts).toBeGreaterThan(0);
    expect(synth.sta.resources.ffs).toBeGreaterThan(0);
    expect(synth.sta.resources.muls).toBeGreaterThanOrEqual(1);
    expect(synth.sta.resources.brams).toBeGreaterThanOrEqual(1);
    expect(synth.sta.fmaxMhz).not.toBeNull();

    const json = JSON.parse(synth.toMappedJson());
    expect(Object.keys(json.modules.soc_top.ports)).toEqual([
      'clk',
      'rst',
      'en',
      'raw_o',
      'result_o',
    ]);

    // Compare RTL project output vs synthesized word-level Verilog & techmapped ECP5 gate Verilog
    const refSim = simulateProject(
      { manifest, files: CONNECTED_SOC_PROJECT },
      { top: 'soc_tb', sim: { maxTime: 200 } },
    ).sim;
    expect(refSim.output.length).toBe(1);

    const tbSrc = CONNECTED_SOC_PROJECT['tb/soc_tb.sv'];
    const wordSim = simulate(elaborate(parse(synth.toVerilog() + '\n' + tbSrc), 'soc_tb'));
    const gateSim = simulate(
      elaborate(parse(synth.toMappedVerilog({ includePrimitives: true }) + '\n' + tbSrc), 'soc_tb'),
    );
    expect(wordSim.output).toEqual(refSim.output);
    expect(gateSim.output).toEqual(refSim.output);

    if (hasIcarus()) {
      const tmp = mkdtempSync(join(tmpdir(), 'owf-proj-synth-'));
      try {
        const vFile = join(tmp, 'mapped_tb.v');
        const vvpFile = join(tmp, 'mapped_tb.vvp');
        writeFileSync(
          vFile,
          synth.toMappedVerilog({ includePrimitives: true }) + '\n' + tbSrc,
          'utf8',
        );
        execFileSync('iverilog', ['-g2012', '-s', 'soc_tb', '-o', vvpFile, vFile], {
          stdio: 'pipe',
        });
        const icarusOut = execFileSync('vvp', [vvpFile], { encoding: 'utf8', stdio: 'pipe' })
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.startsWith('RAW='));
        expect(icarusOut).toEqual(refSim.output);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it('extracts and synthesizes connected modules automatically when project top is a testbench', () => {
    // 1. Testbench wrapping hierarchical soc_top (`dut`)
    const manifest = JSON.parse(CONNECTED_SOC_PROJECT['owaveform.json']);
    const fromTb = synthesizeProject({ manifest, files: CONNECTED_SOC_PROJECT }, { top: 'soc_tb' });
    expect(fromTb.extractedFromTestbench).toBe(true);
    expect(fromTb.targetName).toBe('dut');
    expect(fromTb.extractedInstances).toEqual(['dut']);
    expect(fromTb.sta.resources.muls).toBeGreaterThanOrEqual(1);

    // 2. Testbench wiring two separate modules directly without a wrapper module
    const multiInstFiles: Record<string, string> = {
      'src/stage_a.v': `module stage_a(input clk, input rst, input [3:0] d, output reg [3:0] q);
        always @(posedge clk) if (rst) q <= 0; else q <= d + 4'd1;
      endmodule`,
      'src/stage_b.v': `module stage_b(input clk, input rst, input [3:0] a, output reg [3:0] y);
        always @(posedge clk) if (rst) y <= 0; else y <= a ^ 4'hA;
      endmodule`,
      'tb/pipe_tb.v': `module pipe_tb;
        reg clk = 0, rst = 1;
        reg [3:0] x = 4'd3;
        wire [3:0] mid, out_y;
        stage_a u_a (.clk(clk), .rst(rst), .d(x), .q(mid));
        stage_b u_b (.clk(clk), .rst(rst), .a(mid), .y(out_y));
        always #1 clk = ~clk;
        initial begin #4 rst = 0; #8 $finish; end
      endmodule`,
    };
    const multiSynth = synthesizeProject({
      manifest: {
        version: 1,
        owaveform: '0.1.0',
        files: ['src/stage_a.v', 'src/stage_b.v', 'tb/pipe_tb.v'],
        top: 'pipe_tb',
      },
      files: multiInstFiles,
    });
    expect(multiSynth.extractedFromTestbench).toBe(true);
    expect(multiSynth.extractedInstances).toEqual(['u_a', 'u_b']);
    expect(multiSynth.targetName).toBe('u_a+u_b');
    expect(multiSynth.sta.resources.ffs).toBe(8);
  });

  it('runs CLI --synth, --emit-verilog, and --emit-json on a multi-file project directory', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'owf-cli-synth-'));
    try {
      for (const [rel, content] of Object.entries(CONNECTED_SOC_PROJECT)) {
        const full = join(tmp, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
      }
      const outV = join(tmp, 'out.synth.v');
      const outJson = join(tmp, 'out.ecp5.json');
      const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..');
      const stdout = execFileSync(
        process.execPath,
        [
          '--import',
          'tsx',
          join(pkgDir, 'src/cli.ts'),
          tmp,
          '--synth',
          '--mhz',
          '120',
          '--emit-verilog',
          outV,
          '--emit-json',
          outJson,
        ],
        { cwd: pkgDir, encoding: 'utf8', stdio: 'pipe' },
      );

      expect(stdout).toMatch(
        /SYNTH soc_top \[6 files\]: \d+ LUT4 · \d+ FF · \d+ CCU2C · \d+ DSP · \d+ BRAM/,
      );
      expect(readFileSync(outV, 'utf8')).toContain('module soc_top');
      const parsedJson = JSON.parse(readFileSync(outJson, 'utf8'));
      expect(parsedJson.modules.soc_top).toBeTruthy();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
