/*
 * Deterministic 50-module, >=3,000-signal multi-file Verilog project generator
 * for the G1.5 load & elaboration speed budget.
 *
 * Structure:
 *   - 1 shared header (`inc/common.vh`) included across all 50 source files
 *   - 42 distinct leaf processing modules (`rtl/leaves/leaf_0.v` .. `leaf_41.v`)
 *     using parameters, functions, `generate for` taps, sequential registers,
 *     and continuous assignments
 *   - 7 cluster modules (`rtl/clusters/cluster_0.v` .. `cluster_6.v`), each
 *     instantiating 6 distinct leaves with parameter overrides and `@(*)` logic
 *   - 1 top module (`rtl/top_50m.v`) instantiating all 7 clusters
 *
 * Total: 50 unique module definitions across 50 `.v` files + 1 `.vh` header,
 * elaborating to >3,000 flattened signals.
 */
import type { ProjectInput } from '../../../packages/project/src/index.js';

export function makeLargeProject(): ProjectInput {
  const files = new Map<string, string>();
  files.set(
    'inc/common.vh',
    ['`ifndef COMMON_VH', '`define COMMON_VH', '`define DATA_W 16', '`endif', ''].join('\n'),
  );

  const fileList: string[] = [];

  for (let i = 0; i < 42; i++) {
    const mod = `leaf_${i}`;
    const path = `rtl/leaves/${mod}.v`;
    fileList.push(path);
    const lines: string[] = [
      '`include "common.vh"',
      `module ${mod} #(parameter [15:0] K = 16'd${i + 1}) (`,
      '  input wire clk,',
      '  input wire rst,',
      '  input wire [`DATA_W-1:0] din,',
      '  output wire [`DATA_W-1:0] dout',
      ');',
      '  function [15:0] mix16(input [15:0] x, input [15:0] c);',
      '    begin',
      '      mix16 = (x ^ c) + {x[14:0], x[15]};',
      '    end',
      '  endfunction',
    ];
    for (let s = 0; s < 28; s++) {
      const prev = s === 0 ? 'din' : `r_${s - 1}`;
      const hex = ((i * 31 + s) & 0xffff).toString(16);
      lines.push(`  reg [15:0] r_${s};`);
      lines.push(`  wire [15:0] w_${s} = mix16(${prev}, 16'h${hex}) + K;`);
    }
    for (let e = 0; e < 12; e++) {
      lines.push(`  wire [15:0] tap_${e} = w_${e} ^ w_${e + 10};`);
    }
    lines.push('  always @(posedge clk) begin');
    lines.push('    if (rst) begin');
    for (let s = 0; s < 28; s++) lines.push(`      r_${s} <= 16'd0;`);
    lines.push('    end else begin');
    for (let s = 0; s < 28; s++) lines.push(`      r_${s} <= w_${s};`);
    lines.push('    end');
    lines.push('  end');
    lines.push('  assign dout = r_27 ^ tap_0 ^ tap_11;');
    lines.push('endmodule', '');
    files.set(path, lines.join('\n'));
  }

  for (let c = 0; c < 7; c++) {
    const mod = `cluster_${c}`;
    const path = `rtl/clusters/${mod}.v`;
    fileList.push(path);
    const lines: string[] = [
      '`include "common.vh"',
      `module ${mod} (`,
      '  input wire clk,',
      '  input wire rst,',
      '  input wire [`DATA_W-1:0] cin,',
      '  output reg [`DATA_W-1:0] cout',
      ');',
    ];
    for (let k = 0; k < 6; k++) {
      const leafIdx = c * 6 + k;
      const src = k === 0 ? 'cin' : `lout_${k - 1}`;
      lines.push(`  wire [15:0] lout_${k};`);
      lines.push(
        `  leaf_${leafIdx} #(.K(16'd${leafIdx + 3})) u_leaf_${k} (.clk(clk), .rst(rst), .din(${src}), .dout(lout_${k}));`,
      );
    }
    lines.push('  always @(*) begin');
    lines.push('    cout = lout_0 ^ lout_1 ^ lout_2 ^ lout_3 ^ lout_4 ^ lout_5;');
    lines.push('  end');
    lines.push('endmodule', '');
    files.set(path, lines.join('\n'));
  }

  const topPath = 'rtl/top_50m.v';
  fileList.push(topPath);
  const topLines: string[] = [
    '`include "common.vh"',
    'module top_50m (',
    '  input wire clk,',
    '  input wire rst,',
    '  input wire [`DATA_W-1:0] in_bus,',
    '  output wire [`DATA_W-1:0] out_bus',
    ');',
  ];
  for (let c = 0; c < 7; c++) {
    const src = c === 0 ? 'in_bus' : `c_out_${c - 1}`;
    topLines.push(`  wire [15:0] c_out_${c};`);
    topLines.push(
      `  cluster_${c} u_cluster_${c} (.clk(clk), .rst(rst), .cin(${src}), .cout(c_out_${c}));`,
    );
  }
  topLines.push('  assign out_bus = c_out_0 ^ c_out_3 ^ c_out_6;');
  topLines.push('endmodule', '');
  files.set(topPath, topLines.join('\n'));

  return {
    manifest: {
      version: 1,
      owaveform: '0.2.0',
      files: fileList,
      includeDirs: ['inc'],
      top: 'top_50m',
    },
    files,
  };
}
