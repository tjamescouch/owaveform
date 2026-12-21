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

const TIER3_DIFF_CASES: { name: string; src: string }[] = [
  {
    name: 'multi-dimensional 2D/3D packed arrays (descending & ascending, signed elements vs outer signed, constant & dynamic indexing, query fns)',
    src: `module top;
  typedef byte signed sbyte_t;
  logic [3:0][7:0] w;
  logic [0:2][7:0] asc;
  bit [1:0][2:0][3:0] cube;
  sbyte_t [1:0] sbytes;
  logic signed [1:0][7:0] outer_s;

  initial begin
    w = 32'h1122_3344;
    asc = 24'hAA_BB_CC;
    $display("w: %h %h %h %h | bit=%b part=%h", w[3], w[2], w[1], w[0], w[2][5], w[1][7:4]);
    $display("asc: %h %h %h", asc[0], asc[1], asc[2]);

    for (int i = 0; i < 4; i++) begin
      w[i] = (8'h10 * (i + 1)) + i[7:0];
    end
    for (int i = 0; i < 3; i++) begin
      asc[i] = 8'hA0 + i[7:0];
    end
    $display("w_after=%h asc_after=%h", w, asc);

    cube = 24'h654321;
    cube[1][0] = 4'hA;
    cube[0][2] = 4'hB;
    for (int b = 0; b < 3; b++) begin
      if (b == 2) $display("dyn3d=%h", cube[1][b]);
    end
    $display("cube=%h c10=%0d c02=%0d", cube, cube[1][0], cube[0][2]);

    sbytes = {8'hfe, 8'h03};
    outer_s = {8'hfe, 8'h03};
    $display("sign: arr_lt0=%0d elem_lt0=%0d val=%0d | outer_lt0=%0d oelem_lt0=%0d oval=%0d",
      (sbytes < 0), (sbytes[1] < 0), sbytes[1],
      (outer_s < 0), (outer_s[1] < 0), outer_s[1]);

    $display("q: bits=%0d dims=%0d udims=%0d l1=%0d r1=%0d l2=%0d sz2=%0d al1=%0d ar1=%0d inc_a=%0d",
      $bits(cube), $dimensions(cube), $unpacked_dimensions(cube),
      $left(cube, 1), $right(cube, 1), $left(cube, 2), $size(cube, 2),
      $left(asc, 1), $right(asc, 1), $increment(asc, 1));
    $finish;
  end
endmodule`,
  },
  {
    name: 'packed struct & nested packed union with 2-state/4-state init, signed fields, packed-array members, compound ops, and ports',
    src: `module pkt_alu(
  input  logic [19:0] raw_in,
  output logic [19:0] raw_out
);
  typedef struct packed {
    logic [3:0] op;
    byte signed a;
    byte signed b;
  } cmd_t;

  cmd_t c;
  cmd_t r;
  assign c = raw_in;
  always_comb begin
    r = c;
    r.op = c.op + 4'd1;
    r.a = c.a + c.b;
    r.b = c.a - c.b;
  end
  assign raw_out = r;
endmodule

module top;
  typedef struct packed {
    bit [3:0] tag;
    byte signed offset;
    shortint unsigned len;
  } hdr2s_t;

  typedef struct packed {
    hdr2s_t hdr;
    logic [1:0][7:0] payload;
  } frame_t;

  typedef union packed {
    logic [43:0] raw;
    frame_t f;
  } frame_u;

  hdr2s_t h_init;
  frame_u u;
  logic [19:0] alu_in, alu_out;
  pkt_alu u_alu (.raw_in(alu_in), .raw_out(alu_out));

  initial begin
    // Pure 2-state struct zero-initializes at t=0
    $display("init2s: %0d %0d %0d", h_init.tag, h_init.offset, h_init.len);

    u.raw = 44'h0;
    u.f.hdr.tag = 4'hC;
    u.f.hdr.offset = -8'sd12;
    u.f.hdr.len = 16'h0120;
    u.f.payload[1] = 8'hDE;
    u.f.payload[0] = 8'hAD;
    u.f.hdr.offset += 8'sd5;
    u.f.payload[0]++;
    $display("frame: raw=%011x tag=%h off=%0d len=%0d p1=%h p0=%h neg=%0d",
      u.raw, u.f.hdr.tag, u.f.hdr.offset, u.f.hdr.len,
      u.f.payload[1], u.f.payload[0], (u.f.hdr.offset < 0));

    alu_in = {4'h3, -8'sd10, 8'sd4};
    #1;
    $display("alu: op=%h a=%0d b=%0d",
      alu_out[19:16], $signed(alu_out[15:8]), $signed(alu_out[7:0]));
    $finish;
  end
endmodule`,
  },
  {
    name: 'functions, tasks, and parameterized type modules operating on packed structs and multi-dim packed arrays',
    src: `module pipe_reg #(parameter type T = int) (
  input  logic clk,
  input  T     d,
  output T     q
);
  T state;
  always_ff @(posedge clk) state <= d;
  assign q = state;
endmodule

module top;
  typedef struct packed {
    logic [7:0] hi;
    byte signed lo;
  } pair_t;

  logic clk = 0;
  pair_t din, dout;
  pipe_reg #(.T(pair_t)) u_reg (.clk, .d(din), .q(dout));

  function automatic pair_t make_pair(input logic [7:0] h, input byte signed l = -8'sd3);
    pair_t p;
    p.hi = h ^ 8'h0F;
    p.lo = l * 8'sd2;
    return p;
  endfunction

  task unpack_pair(input pair_t p, output logic [7:0] h, output int l_ext);
    h = p.hi;
    l_ext = p.lo;
  endtask

  initial begin
    logic [7:0] th;
    int tl;
    din = make_pair(8'hA0);
    #1 clk = 1;
    #1 clk = 0;
    unpack_pair(dout, th, tl);
    $display("reg1: raw=%04x hi=%02x lo=%0d | task: %02x %0d",
      dout, dout.hi, dout.lo, th, tl);

    din = make_pair(8'h55, 8'sd9);
    #1 clk = 1;
    #1;
    $display("reg2: hi=%02x lo=%0d", dout.hi, dout.lo);
    $finish;
  end
endmodule`,
  },
  {
    name: "positional assignment patterns '{...} for packed structs, nested packed types, and 1D/2D unpacked arrays",
    src: `module top;
  typedef struct packed {
    logic [3:0] tag;
    byte signed delta;
  } item_t;

  typedef struct packed {
    item_t left_it;
    logic [1:0][7:0] bytes;
  } bundle_t;

  bundle_t b = '{'{4'hA, -5}, '{8'h12, 8'h34}};
  logic [3:0][7:0] words;
  int asc_arr [0:3] = '{10, -20, 30, -40};
  int desc_arr [3:0] = '{100, 200, 300, 400};
  int sz_arr [3] = '{7, 8, 9};
  int mat [0:1][0:2] = '{'{1, 2, 3}, '{4, 5, 6}};

  initial begin
    $display("b_init: tag=%h delta=%0d b1=%h b0=%h",
      b.left_it.tag, b.left_it.delta, b.bytes[1], b.bytes[0]);

    words = '{8'hDE, 8'hAD, 8'hBE, 8'hEF};
    $display("words: %08x (%h %h)", words, words[3], words[0]);

    $display("asc: %0d %0d %0d %0d", asc_arr[0], asc_arr[1], asc_arr[2], asc_arr[3]);
    $display("desc: d3=%0d d2=%0d d1=%0d d0=%0d", desc_arr[3], desc_arr[2], desc_arr[1], desc_arr[0]);
    $display("sz: %0d %0d %0d | mat: %0d %0d", sz_arr[0], sz_arr[1], sz_arr[2], mat[0][2], mat[1][0]);

    asc_arr = '{1, 2, 3, 4};
    b = '{'{4'h5, 12}, '{8'hAB, 8'hCD}};
    $display("after: asc=%0d,%0d tag=%h delta=%0d bytes=%h%h",
      asc_arr[0], asc_arr[3], b.left_it.tag, b.left_it.delta, b.bytes[1], b.bytes[0]);
    $finish;
  end
endmodule`,
  },
];

describe('SystemVerilog Tier 3: kernel & Icarus 13.0 (-g2012) differential suite', () => {
  for (const c of TIER3_DIFF_CASES) {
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

  it('supports replicated assignment patterns, packed-array-of-structs, unpacked-array-of-structs, and struct parameter projections in dual mode', () => {
    const src = `module top;
  typedef struct packed {
    logic [7:0] id;
    byte signed val;
  } entry_t;

  localparam entry_t DEF_E = '{8'h42, -8'sd9};
  localparam logic [3:0][7:0] LUT = '{8'hAA, 8'hBB, 8'hCC, 8'hDD};

  entry_t [1:0] p_arr;
  entry_t u_arr [0:1];
  logic [3:0][7:0] rep_w;
  bit [1:0][2:0][3:0] dyn_cube;
  int swap_arr [0:1] = '{11, 99};

  initial begin
    for (int a = 0; a < 2; a++)
      for (int b = 0; b < 3; b++)
        dyn_cube[a][b] = (a * 3 + b + 1);
    rep_w = '{4{8'h5A}};
    p_arr[0] = '{8'h10, -8'sd4};
    p_arr[1] = DEF_E;
    u_arr[0] = '{8'h21, 8'sd15};
    u_arr[1].id = 8'h77;
    u_arr[1].val = -8'sd18;
    u_arr[1].val += 8'sd3;

    // Self-referential blocking unpacked array pattern swap
    swap_arr = '{swap_arr[1], swap_arr[0]};

    for (int k = 0; k < 4; k++) begin
      if (k == 1) $display("lut1=%h def=%h/%0d", LUT[k], DEF_E.id, DEF_E.val);
    end
    $display("rep=%08x p0=%h/%0d p1=%h/%0d",
      rep_w, p_arr[0].id, p_arr[0].val, p_arr[1].id, p_arr[1].val);
    $display("u0=%h/%0d u1=%h/%0d swap=%0d,%0d cube=%06x",
      u_arr[0].id, u_arr[0].val, u_arr[1].id, u_arr[1].val, swap_arr[0], swap_arr[1], dyn_cube);
    $finish;
  end
endmodule`;
    const compiledOut = runPreprocessed(src, false);
    const interpOut = runPreprocessed(src, true);
    expect(interpOut).toEqual(compiledOut);
    expect(compiledOut).toEqual([
      'lut1=cc def=42/-9',
      'rep=5a5a5a5a p0=10/-4 p1=42/-9',
      'u0=21/15 u1=77/-15 swap=99,11 cube=654321',
    ]);
  });

  it('rejects union member width mismatches, unknown struct members, and arity-mismatched assignment patterns', () => {
    expect(() =>
      elaborate(
        parse(
          'module m; typedef union packed { logic [7:0] a; logic [15:0] b; } u_t; u_t u; endmodule',
        ),
      ),
    ).toThrow(/width.*does not match union width/i);

    expect(() =>
      elaborate(
        parse(
          'module m; typedef struct packed { logic [3:0] a; } s_t; s_t s; wire [3:0] x = s.nope; endmodule',
        ),
      ),
    ).toThrow(/unknown member 'nope'/i);

    expect(() =>
      elaborate(
        parse(
          "module m; typedef struct packed { logic [3:0] a; logic [3:0] b; } s_t; s_t s = '{4'd1}; endmodule",
        ),
      ),
    ).toThrow(/packed struct assignment pattern expects 2 elements, got 1/i);

    expect(() => elaborate(parse("module m; int a [0:2] = '{1, 2}; endmodule"))).toThrow(
      /expects 3 elements, got 2/i,
    );
  });

  it('preserves Verilog-2001 contextual identifiers for struct, union, and packed under -g2001', () => {
    const src = `module top;
  reg [3:0] struct, union;
  wire [3:0] packed = (struct + union) ^ 4'h5;
  initial begin
    struct = 4'd6;
    union = 4'd3;
    #1 $display("%0d", packed);
    $finish;
  end
endmodule`;
    const out = runOurs(src);
    expect(runOurs(src, true)).toEqual(out);
    if (hasIcarus()) expect(runIcarus(src, '-g2001')).toEqual(out);
  });
});
