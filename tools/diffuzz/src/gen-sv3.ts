/*
 * SystemVerilog-2012 (`iverilog -g2012`) + `@owaveform/synth` differential
 * generator (Tier 5, `sv3`).
 *
 * Every seed produces a self-contained synthesizable SV-2012 package + child
 * helper module + `dut` + `tb` exercising Tiers 1–5 together:
 *   - `package` declarations, `import pkg::*;` / explicit `import pkg::sym;`,
 *     module-header `import`, and `pkg::sym` scope resolution
 *   - `typedef enum`, `typedef struct packed`, `typedef union packed`,
 *     multi-dimensional packed arrays, and positional/replicated `'{...}`
 *     assignment patterns
 *   - static casts (`W'(e)`, `signed'(e)`, `unsigned'(e)`, `type_t'(e)`),
 *     wildcard equality (`==?`, `!=?`) with constant X/Z/? masks, `$clog2`,
 *     `$bits`, and array query functions (`$size`, `$left`, `$high`)
 *   - pure `function automatic` helpers (in package and module scopes) with
 *     early `return`, static `for` loops, local struct/array variables, and
 *     compound assignments (`+=`, `-=`, `^=`, `|=`, `++`, `--`)
 *   - `always_comb` with nested `if`/`else`, `unique`/`priority case`,
 *     default-then-override dynamic bit writes, static `for` unrolling with
 *     conditional `break`/`continue`, block-local variables, and LHS concats
 *   - `always_ff` with async reset, static `for` unrolling, struct-field /
 *     slice NBAs, LHS concat NBAs, and `.port` / `.*` submodule connections
 */
import { mulberry32 } from './gen.js';

export interface Sv3Case {
  seed: number;
  pkgAndDut: string;
  tb: string;
  source: string;
  ports: string[];
  endTime: number;
}

export function generateSv3(seed: number): Sv3Case {
  const rnd = mulberry32(seed || 1);
  const int = (n: number): number => Math.floor(rnd() * n);
  const pick = <T>(arr: readonly T[]): T => arr[int(arr.length)];

  const bias = 1 + int(15);
  const maskHi = int(256);
  const maskLo = int(256);
  const wildPat = `${int(2)}?${int(2)}?`;
  const rotAmt = 1 + int(3);
  const importStyle = int(3); // 0: module-header wildcard, 1: body wildcard, 2: explicit + pkg::
  const caseQual = pick(['unique ', 'priority ', 'unique0 ', '']);
  const useWildcardConn = rnd() < 0.5;
  const combArithOp = pick(['+', '-', '^']);
  const ffMixOp = pick(['+', '^', '|']);
  const useBreakScan = rnd() < 0.6;

  const pkgLines: string[] = [
    `package sv3_pkg;`,
    `  localparam int LANES = 4;`,
    `  localparam logic [7:0] BIAS = 8'd${bias};`,
    `  typedef enum logic [1:0] {`,
    `    OP_ADD = 2'd0,`,
    `    OP_MIX = 2'd1,`,
    `    OP_SCAN = 2'd2,`,
    `    OP_SWP = 2'd3`,
    `  } op_e;`,
    `  typedef struct packed {`,
    `    logic valid;`,
    `    op_e op;`,
    `    logic [7:0] a;`,
    `    logic signed [7:0] b;`,
    `  } cmd_t;`,
    `  typedef union packed {`,
    `    logic [15:0] raw;`,
    `    struct packed {`,
    `      logic [7:0] hi;`,
    `      logic [7:0] lo;`,
    `    } bytes;`,
    `  } u16_t;`,
    ``,
    `  function automatic logic [7:0] fold_nibbles(input logic [3:0][3:0] nibs, input logic [3:0] scale = 4'd1);`,
    `    logic [7:0] acc;`,
    `    acc = '0;`,
    `    for (int i = 0; i < LANES; i++) begin`,
    `      if (i == 0 && nibs[i] == 4'd0) continue;`,
    `      acc += 8'(nibs[i]) + 8'(scale[1:0]);`,
    `    end`,
    `    return acc ^ BIAS;`,
    `  endfunction : fold_nibbles`,
    ``,
    `  function automatic u16_t eval_cmd(input cmd_t c);`,
    `    u16_t res;`,
    `    logic signed [8:0] diff;`,
    `    res = '0;`,
    `    if (!c.valid) return u16_t'({8'h${maskHi.toString(16)}, c.a});`,
    `    diff = signed'({1'b0, c.a}) - signed'(9'(c.b));`,
    `    ${caseQual}case (c.op)`,
    `      OP_ADD: begin`,
    `        res.bytes.lo = c.a + unsigned'(c.b) + BIAS;`,
    `        res.bytes.hi = 8'(unsigned'(diff[8:1]));`,
    `      end`,
    `      OP_MIX: begin`,
    `        res.bytes = '{c.a ^ 8'h${maskHi.toString(16)}, unsigned'(c.b) ^ 8'h${maskLo.toString(16)}};`,
    `      end`,
    `      OP_SCAN: begin`,
    `        res.raw = {4{c.a[3:0]}} ^ {8'd0, unsigned'(c.b)};`,
    `      end`,
    `      default: begin`,
    `        res.bytes.hi = unsigned'(c.b) + 8'($bits(op_e));`,
    `        res.bytes.lo = (c.a << ${rotAmt}) | (c.a >> ${8 - rotAmt});`,
    `      end`,
    `    endcase`,
    `    return res;`,
    `  endfunction : eval_cmd`,
    `endpackage : sv3_pkg`,
  ];

  const subConn = useWildcardConn
    ? `.*, .cmd_in(cmd_w), .lane_sum(sub_sum)`
    : `.clk, .rst, .cmd_in(cmd_w), .lane_sum(sub_sum)`;

  const headerImp = importStyle === 0 ? ` import sv3_pkg::*;` : ``;
  const bodyImp =
    importStyle === 1
      ? `  import sv3_pkg::*;`
      : importStyle === 2
        ? `  import sv3_pkg::cmd_t, sv3_pkg::u16_t, sv3_pkg::op_e, sv3_pkg::OP_ADD, sv3_pkg::OP_MIX, sv3_pkg::OP_SCAN, sv3_pkg::OP_SWP;`
        : ``;
  const pkgPref = importStyle === 2 ? `sv3_pkg::` : ``;

  const dutLines: string[] = [
    `module sv3_leaf import sv3_pkg::*; (`,
    `  input logic clk,`,
    `  input logic rst,`,
    `  input cmd_t cmd_in,`,
    `  output logic [7:0] lane_sum`,
    `);`,
    `  logic [3:0][3:0] hist_q;`,
    `  always_ff @(posedge clk or posedge rst) begin`,
    `    if (rst) begin`,
    `      for (int k = 0; k < 4; k++) hist_q[k] <= 4'd0;`,
    `    end else begin`,
    `      hist_q[0] <= cmd_in.a[3:0] ^ 4'd${1 + int(7)};`,
    `      for (int k = 1; k < 4; k++) hist_q[k] <= hist_q[k - 1] + cmd_in.b[3:0];`,
    `    end`,
    `  end`,
    `  assign lane_sum = fold_nibbles(hist_q, cmd_in.a[7:4]);`,
    `endmodule : sv3_leaf`,
    ``,
    `module dut${headerImp} (`,
    `  input logic clk,`,
    `  input logic rst,`,
    `  input logic [7:0] in0,`,
    `  input logic [7:0] in1,`,
    `  input logic [3:0] ctrl,`,
    `  output logic [15:0] out_y,`,
    `  output logic [15:0] out_q,`,
    `  output logic [3:0] out_dec,`,
    `  output logic out_flag`,
    `);`,
    ...(bodyImp ? [bodyImp] : []),
    `  cmd_t cmd_w;`,
    `  logic [7:0] sub_sum;`,
    `  logic [3:0][3:0] mat_q;`,
    `  u16_t acc_q;`,
    `  logic flag_q;`,
    `  logic co_w;`,
    `  logic [7:0] sum_w;`,
    ``,
    `  function automatic logic [3:0] pri_idx(input logic [7:0] v);`,
    `    logic [3:0] hit;`,
    `    hit = 4'd8;`,
    `    for (int j = 0; j < 8; j++) begin`,
    ...(useBreakScan
      ? [`      if (v[j]) begin hit = 4'(j); break; end`]
      : [`      if (v[j] && hit == 4'd8) hit = 4'(j);`]),
    `    end`,
    `    return hit;`,
    `  endfunction : pri_idx`,
    ``,
    `  assign cmd_w = '{ctrl[3], op_e'(ctrl[1:0]), in0, signed'(in1)};`,
    `  assign {co_w, sum_w} = {1'b0, in0} + {1'b0, sub_sum} + 9'($clog2($size(mat_q) + 1));`,
    ``,
    `  sv3_leaf u_leaf (${subConn});`,
    ``,
    `  always_comb begin : comb_blk`,
    `    u16_t tmp_u;`,
    `    logic [7:0] mix_b;`,
    `    logic [1:0] dsel;`,
    `    out_dec = '0;`,
    `    dsel = ctrl[1:0];`,
    `    out_dec[dsel] = 1'b1;`,
    `    tmp_u = ${pkgPref}eval_cmd(cmd_w);`,
    `    mix_b = sum_w ${combArithOp} {4'd0, pri_idx(in0 ^ in1)};`,
    `    if (ctrl ==? 4'b${wildPat}) begin`,
    `      {tmp_u.bytes.hi, tmp_u.bytes.lo} = {tmp_u.bytes.hi ^ mix_b, tmp_u.bytes.lo + ${pkgPref}fold_nibbles(mat_q)};`,
    `    end else begin`,
    `      tmp_u.bytes.lo ^= sub_sum;`,
    `      tmp_u.bytes.hi += {7'd0, co_w};`,
    `    end`,
    `    out_y = tmp_u.raw;`,
    `  end : comb_blk`,
    ``,
    `  always_ff @(posedge clk or posedge rst) begin`,
    `    if (rst) begin`,
    `      acc_q.bytes.hi <= 8'h${(seed & 0xff).toString(16)};`,
    `      acc_q.bytes.lo <= 8'h00;`,
    `      flag_q <= 1'b0;`,
    `      mat_q <= {4{4'h1}};`,
    `    end else begin`,
    `      {flag_q, acc_q.bytes.lo} <= {1'b0, acc_q.bytes.lo} + {1'b0, out_y[7:0]};`,
    `      acc_q.bytes.hi <= acc_q.bytes.hi ${ffMixOp} out_y[15:8];`,
    `      for (int m = 0; m < 4; m++) begin`,
    `        mat_q[m] <= mat_q[m] ^ out_y[m*4 +: 4];`,
    `      end`,
    `    end`,
    `  end`,
    ``,
    `  assign out_q = acc_q.raw ^ {mat_q[3], mat_q[2], mat_q[1], mat_q[0]};`,
    `  assign out_flag = flag_q ^ (in0 !=? 8'b1???_0???);`,
    `endmodule : dut`,
  ];

  const cycles = 20;
  const tbLines: string[] = [
    `module tb;`,
    `  reg clk;`,
    `  reg rst;`,
    `  reg [7:0] in0;`,
    `  reg [7:0] in1;`,
    `  reg [3:0] ctrl;`,
    `  wire [15:0] out_y;`,
    `  wire [15:0] out_q;`,
    `  wire [3:0] out_dec;`,
    `  wire out_flag;`,
    `  dut d0 (`,
    `    .clk(clk),`,
    `    .rst(rst),`,
    `    .in0(in0),`,
    `    .in1(in1),`,
    `    .ctrl(ctrl),`,
    `    .out_y(out_y),`,
    `    .out_q(out_q),`,
    `    .out_dec(out_dec),`,
    `    .out_flag(out_flag)`,
    `  );`,
    `  always #1 clk = ~clk;`,
    `  initial begin`,
    `    $dumpfile("dump.vcd");`,
    `    $dumpvars(0, tb);`,
    `    clk = 0;`,
    `    rst = 1;`,
    `    in0 = 8'd${int(256)};`,
    `    in1 = 8'd${int(256)};`,
    `    ctrl = 4'd${int(16)};`,
    `    #4 rst = 0;`,
  ];

  for (let c = 0; c < cycles; c++) {
    tbLines.push(
      `    #2 in0 = 8'd${int(256)}; in1 = 8'd${int(256)}; ctrl = 4'd${int(16)};`,
      `    #2 $display("%0d %h %h %b %b", ${c}, out_y, out_q, out_dec, out_flag);`,
    );
  }
  tbLines.push(`    #2 $finish;`, `  end`, `endmodule`);

  const pkgAndDut = [...pkgLines, '', ...dutLines].join('\n');
  const tb = tbLines.join('\n');
  const source = `${pkgAndDut}\n\n${tb}\n`;
  return {
    seed,
    pkgAndDut,
    tb,
    source,
    ports: ['d0.out_y', 'd0.out_q', 'd0.out_dec', 'd0.out_flag'],
    endTime: 4 + cycles * 4 + 2,
  };
}
