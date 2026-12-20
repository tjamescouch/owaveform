import { describe, expect, it } from 'vitest';
import {
  compileProject,
  OWAVEFORM_VERSION,
  ProjectError,
  simulateProject,
  type ProjectManifest,
} from '../src/index.js';
import { diffProjectWithIcarus, hasIcarus } from '../src/node.js';

function baseManifest(overrides: Partial<ProjectManifest> = {}): ProjectManifest {
  return {
    version: 1,
    owaveform: OWAVEFORM_VERSION,
    files: ['rtl/top.v'],
    top: 'top',
    ...overrides,
  };
}

const itIcarus = hasIcarus() ? it : it.skip;

describe('F195: ifndef-guarded mutual includes vs real include cycles', () => {
  it('allows ifndef-guarded mutual includes (a.vh <-> b.vh) and self-includes', () => {
    const input = {
      manifest: baseManifest({
        files: ['rtl/top.v'],
        includeDirs: ['inc'],
      }),
      files: {
        'inc/a.vh': [
          '`ifndef A_VH',
          '`define A_VH',
          '`include "b.vh"',
          "`define VAL_A 8'd19",
          '`endif',
          '',
        ].join('\n'),
        'inc/b.vh': [
          '`ifndef B_VH',
          '`define B_VH',
          '`include "a.vh"',
          "`define VAL_B 8'd23",
          '`endif',
          '',
        ].join('\n'),
        'inc/self.vh': [
          '`ifndef SELF_VH',
          '`define SELF_VH',
          '`include "self.vh"',
          "`define VAL_S 8'd5",
          '`endif',
          '',
        ].join('\n'),
        'rtl/top.v': [
          '`include "a.vh"',
          '`include "self.vh"',
          'module top;',
          '  reg [7:0] total = 0;',
          '  initial begin',
          '    #1 total = `VAL_A + `VAL_B + `VAL_S;',
          '    $display("%0d", total);',
          '    $finish;',
          '  end',
          'endmodule',
          '',
        ].join('\n'),
      },
    };

    const { compiled, sim } = simulateProject(input);
    expect(sim.output).toEqual(['47']);
    expect(compiled.reachableFiles).toEqual(['rtl/top.v', 'inc/a.vh', 'inc/b.vh', 'inc/self.vh']);
  });

  itIcarus('matches Icarus 13.0 on 3-way ifndef-guarded cyclic headers', () => {
    const input = {
      manifest: baseManifest({
        files: ['rtl/top.v'],
        includeDirs: ['inc'],
      }),
      files: {
        'inc/a.vh': '`ifndef A_H\n`define A_H\n`include "b.vh"\n`define KA 4\n`endif\n',
        'inc/b.vh': '`ifndef B_H\n`define B_H\n`include "c.vh"\n`define KB 7\n`endif\n',
        'inc/c.vh': '`ifndef C_H\n`define C_H\n`include "a.vh"\n`define KC 9\n`endif\n',
        'rtl/top.v': [
          '`include "a.vh"',
          'module top;',
          '  initial begin',
          '    $display("%0d", `KA * `KB + `KC);',
          '    $finish;',
          '  end',
          'endmodule',
          '',
        ].join('\n'),
      },
    };

    const res = diffProjectWithIcarus(input);
    expect(res.ok).toBe(true);
    expect(res.oursOutput).toEqual(['37']);
  });

  it('still rejects unguarded and macro-toggling include cycles with INCLUDE_CYCLE', () => {
    expect(() =>
      compileProject({
        manifest: baseManifest({ files: ['rtl/top.v'], includeDirs: ['inc'] }),
        files: {
          'rtl/top.v': '`include "tog.vh"\nmodule top; endmodule\n',
          'inc/tog.vh': [
            '`ifdef TOG',
            '`undef TOG',
            '`else',
            '`define TOG',
            '`endif',
            '`include "tog.vh"',
            '',
          ].join('\n'),
        },
      }),
    ).toThrowError(
      expect.objectContaining({
        code: 'INCLUDE_CYCLE',
      }),
    );
  });
});

describe('F196: exact failing instance file and line diagnostics', () => {
  it('blames the second sub instance with bad parameter override rather than an earlier valid instance', () => {
    let caught: unknown;
    try {
      compileProject({
        manifest: baseManifest({ files: ['rtl/sub.v', 'rtl/good.v', 'rtl/top.v'] }),
        files: {
          'rtl/sub.v': 'module sub #(parameter WIDTH = 8)(input [WIDTH-1:0] a); endmodule\n',
          'rtl/good.v': [
            'module good_wrap(input [3:0] x);',
            '  sub #(.WIDTH(4)) u_good(.a(x));',
            'endmodule',
            '',
          ].join('\n'),
          'rtl/top.v': [
            'module top;',
            "  wire [7:0] a = 8'd0;",
            '  good_wrap u_wrap(.x(a[3:0]));',
            '  sub #(.WIDTH(8)) u_also_good(.a(a));',
            '  // line 5 comment',
            '  sub #(.NOPE(4)) u_bad(.a(a));',
            'endmodule',
            '',
          ].join('\n'),
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ProjectError);
    const err = caught as ProjectError;
    expect(err.code).toBe('MISSING_PARAMETER');
    expect(err.file).toBe('rtl/top.v');
    expect(err.line).toBe(6);
    expect(err.message).toContain('rtl/top.v:6:');
    expect(err.message).toContain('.NOPE');
  });

  it('ignores unelaborated dead generate branches when locating MISSING_MODULE and MISSING_PARAMETER', () => {
    let modCaught: unknown;
    try {
      compileProject({
        manifest: baseManifest({ files: ['rtl/top.v'] }),
        files: {
          'rtl/top.v': [
            'module top #(parameter EN = 0);',
            '  generate',
            '    if (EN) begin : g_dead',
            '      ghost u_dead();',
            '    end',
            '  endgenerate',
            '  ghost u_live();',
            'endmodule',
            '',
          ].join('\n'),
        },
      });
    } catch (e) {
      modCaught = e;
    }
    expect(modCaught).toBeInstanceOf(ProjectError);
    const modErr = modCaught as ProjectError;
    expect(modErr.code).toBe('MISSING_MODULE');
    expect(modErr.file).toBe('rtl/top.v');
    expect(modErr.line).toBe(7);
    expect(modErr.message).toContain('rtl/top.v:7:');
  });
});

describe('F197: empty defines and empty $display lines in diffProjectWithIcarus', () => {
  itIcarus('passes -DK= for empty manifest defines and preserves empty $display lines', () => {
    const input = {
      manifest: baseManifest({
        files: ['rtl/top.v'],
        defines: {
          EMPTY_GUARD: '',
          NUM: "8'd91",
        },
      }),
      files: {
        'rtl/top.v': [
          'module top;',
          '  // If -DEMPTY_GUARD were passed without "=", `EMPTY_GUARD would expand to 1 and fail to parse here.',
          '  wire [7:0] val = `EMPTY_GUARD `NUM;',
          '  initial begin',
          '`ifdef EMPTY_GUARD',
          '    $display("start");',
          '    $display("");',
          '    $display;',
          '    $display("val=%0d", val);',
          '    $display("");',
          '    $display("done");',
          '`endif',
          '    $finish;',
          '  end',
          'endmodule',
          '',
        ].join('\n'),
      },
    };

    const res = diffProjectWithIcarus(input);
    expect(res.ok).toBe(true);
    expect(res.oursOutput).toEqual(['start', '', '', 'val=91', '', 'done']);
    expect(res.icarusOutput).toEqual(['start', '', '', 'val=91', '', 'done']);
  });
});

describe('F219: full >32-bit values in diffProjectWithIcarus signalMismatches', () => {
  itIcarus('matches Icarus 13.0 on 64-bit reg assigned localparam A = 2**31', () => {
    const input = {
      manifest: baseManifest({ files: ['rtl/tb.v'], top: 'tb' }),
      files: {
        'rtl/tb.v': [
          'module tb;',
          '  localparam A = 2 ** 31;',
          "  reg [63:0] w = 64'd0;",
          '  initial begin',
          '    $dumpfile("dump.vcd");',
          '    $dumpvars(0, tb);',
          '    #1 w = A;',
          '    #1 $display("%0d", w);',
          '    $finish;',
          '  end',
          'endmodule',
          '',
        ].join('\n'),
      },
    };

    const res = diffProjectWithIcarus(input);
    expect(res.ok).toBe(true);
    expect(res.signalMismatches).toEqual([]);
    expect(res.oursOutput).toEqual(['2147483648']);
  });

  itIcarus('reports full >32-bit value and X planes when upper bits diverge', () => {
    const input = {
      manifest: baseManifest({ files: ['rtl/tb.v'], top: 'tb' }),
      files: {
        'rtl/tb.v': [
          'module tb;',
          "  reg [63:0] w = 64'd0;",
          "  reg [63:0] wx = 64'd0;",
          '  initial begin',
          '    $dumpfile("dump.vcd");',
          '    $dumpvars(0, tb);',
          '`ifdef __ICARUS__',
          "    #1 w = 64'h00000000_80000000;",
          "       wx = 64'h00000000_00000000;",
          '`else',
          "    #1 w = 64'hffffffff_80000000;",
          "       wx = 64'hffffffff_00000000 ^ 64'hxxxxxxxx_00000000;",
          '`endif',
          '    #1 $finish;',
          '  end',
          'endmodule',
          '',
        ].join('\n'),
      },
    };

    const res = diffProjectWithIcarus(input);
    expect(res.ok).toBe(false);
    const wMismatch = res.signalMismatches.find((m) => m.mode === 'compiled' && m.signal === 'w');
    expect(wMismatch).toBeDefined();
    expect(wMismatch!.ours).toBe('18446744071562067968');
    expect(wMismatch!.icarus).toBe(2147483648);
    expect(wMismatch!.ours).not.toBe(wMismatch!.icarus);

    const wxMismatch = res.signalMismatches.find((m) => m.mode === 'compiled' && m.signal === 'wx');
    expect(wxMismatch).toBeDefined();
    expect(wxMismatch!.oursX).toBe('18446744069414584320');
    expect(wxMismatch!.icarusX).toBe(0);
    expect(() => JSON.stringify(res)).not.toThrow();
  });
});
