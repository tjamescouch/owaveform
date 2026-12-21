import { describe, expect, it } from 'vitest';
import {
  compileProject,
  createProjectBundle,
  orderFilesByPackages,
  OWAVEFORM_VERSION,
  parseProjectBundle,
  ProjectError,
  simulateProject,
  type ProjectInput,
} from '../src/index.js';
import { diffProjectWithIcarus, hasIcarus } from '../src/icarus.js';

describe('SystemVerilog Tier 4: multi-file @owaveform/project packages & bundles', () => {
  const files: Record<string, string> = {
    'pkg/base_pkg.sv': `package base_pkg;
  parameter int W = 8;
  typedef logic [W-1:0] word_t;
endpackage : base_pkg
`,
    'pkg/alu_pkg.sv': `package alu_pkg;
  import base_pkg::*;
  typedef enum logic [1:0] {
    OP_ADD = 2'd0,
    OP_SUB = 2'd1,
    OP_XOR = 2'd2
  } op_t;

  typedef struct packed {
    op_t op;
    word_t a;
    word_t b;
  } cmd_t;
endpackage : alu_pkg
`,
    'pkg/unused_pkg.sv': `package unused_pkg;
  localparam int UNUSED_CONST = 999;
endpackage
`,
    'rtl/alu.sv': `module alu
  import base_pkg::*, alu_pkg::*;
(
  input  logic  clk,
  input  cmd_t  cmd,
  output word_t y
);
  word_t acc = '0;
  always_ff @(posedge clk) begin
    case (cmd.op)
      OP_ADD: acc <= cmd.a + cmd.b;
      OP_SUB: acc <= cmd.a - cmd.b;
      default: acc <= cmd.a ^ cmd.b;
    endcase
  end
  assign y = acc;
endmodule
`,
    'tb/alu_tb.sv': `module alu_tb;
  import base_pkg::*;
  import alu_pkg::*;

  logic clk = 0;
  cmd_t cmd;
  word_t y;

  alu dut (.*);

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, alu_tb);
    cmd = '{OP_ADD, 8'd19, 8'd23};
    #5 clk = 1; #5 clk = 0;
    $display("t=%0t y=%0d", $time, y);

    cmd = '{OP_SUB, 8'd50, 8'd17};
    #5 clk = 1; #5 clk = 0;
    $display("t=%0t y=%0d", $time, y);

    cmd = '{OP_XOR, 8'hF0, 8'h5A};
    #5 clk = 1; #5 clk = 0;
    $display("t=%0t y=%0d", $time, y);
    #5 $finish;
  end
endmodule
`,
  };

  const projectInput: ProjectInput = {
    manifest: {
      version: 1,
      owaveform: OWAVEFORM_VERSION,
      files: [
        'pkg/base_pkg.sv',
        'pkg/alu_pkg.sv',
        'pkg/unused_pkg.sv',
        'rtl/alu.sv',
        'tb/alu_tb.sv',
      ],
      top: 'alu',
      testbenches: ['alu_tb'],
    },
    files,
  };

  it('compiles multi-file SV package projects, prunes unused packages in #proj= bundles, and matches Icarus 13.0 (-g2012)', () => {
    const compiled = compileProject(projectInput, { top: 'alu_tb' });
    expect([...compiled.packages.keys()]).toEqual(['base_pkg', 'alu_pkg', 'unused_pkg']);
    expect(compiled.reachableFiles).toEqual([
      'pkg/base_pkg.sv',
      'pkg/alu_pkg.sv',
      'rtl/alu.sv',
      'tb/alu_tb.sv',
    ]);

    const { bundle } = createProjectBundle(projectInput, { top: 'alu_tb', name: 'sv-alu' });
    const parsed = parseProjectBundle(JSON.stringify(bundle));
    expect(parsed.warnings).toEqual([]);
    expect(Object.keys(parsed.bundle.files).sort()).toEqual([
      'pkg/alu_pkg.sv',
      'pkg/base_pkg.sv',
      'rtl/alu.sv',
      'tb/alu_tb.sv',
    ]);

    const { sim } = simulateProject(
      { manifest: parsed.bundle.manifest, files: parsed.bundle.files },
      { top: 'alu_tb' },
    );
    expect(sim.output).toEqual(['t=10 y=42', 't=20 y=33', 't=30 y=170']);

    if (hasIcarus()) {
      const diff = diffProjectWithIcarus(projectInput, { top: 'alu_tb' });
      expect(diff.outputMismatches).toEqual([]);
      expect(diff.signalMismatches).toEqual([]);
      expect(diff.ok).toBe(true);
    }
  });

  it('topologically orders package-declaring files ahead of consumers regardless of alphabetical order', () => {
    const unordered = ['alu.sv', 'tb.sv', 'z_alu_pkg.sv', 'zz_base_pkg.sv'];
    const map = new Map<string, string>([
      ['alu.sv', files['rtl/alu.sv']],
      ['tb.sv', files['tb/alu_tb.sv']],
      ['z_alu_pkg.sv', files['pkg/alu_pkg.sv']],
      ['zz_base_pkg.sv', files['pkg/base_pkg.sv']],
    ]);
    const ordered = orderFilesByPackages(unordered, map);
    expect(ordered.indexOf('zz_base_pkg.sv')).toBeLessThan(ordered.indexOf('z_alu_pkg.sv'));
    expect(ordered.indexOf('z_alu_pkg.sv')).toBeLessThan(ordered.indexOf('alu.sv'));
    expect(ordered.indexOf('z_alu_pkg.sv')).toBeLessThan(ordered.indexOf('tb.sv'));
  });

  it('reports duplicate package definitions across files with both file:line locations', () => {
    try {
      compileProject({
        manifest: {
          version: 1,
          owaveform: OWAVEFORM_VERSION,
          files: ['a.sv', 'b.sv', 'top.sv'],
          top: 'top',
        },
        files: {
          'a.sv': 'package dup_pkg;\n  localparam int A = 1;\nendpackage\n',
          'b.sv': '\npackage dup_pkg;\n  localparam int B = 2;\nendpackage\n',
          'top.sv': 'module top; endmodule\n',
        },
      });
      expect.fail('expected DUPLICATE_PACKAGE ProjectError');
    } catch (err) {
      expect(err).toBeInstanceOf(ProjectError);
      const pe = err as ProjectError;
      expect(pe.code).toBe('DUPLICATE_PACKAGE');
      expect(pe.message).toContain('a.sv:1');
      expect(pe.message).toContain('b.sv:2');
    }
  });
});
