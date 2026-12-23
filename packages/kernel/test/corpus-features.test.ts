// Differential tests against Icarus Verilog 13.0 for features uncovered by
// the MIT Verilog corpus suite (AXI4/Ethernet/PCIe, VeriGPU, smol-gpu, TPU).
import { describe, expect, it } from 'vitest';
import { hasIcarus, runIcarus, runOurs } from './icarus.js';

const oracle = hasIcarus();
function agreeIcarus(src: string, want: string[], gen = '-g2001'): void {
  expect(runOurs(src)).toEqual(want);
  expect(runOurs(src, true)).toEqual(want);
  if (oracle) expect(runIcarus(src, gen)).toEqual(want);
}

describe('corpus-driven kernel & SV features', () => {
  it('merges multiple byte-strobe NBAs to the same memory word (axil_ram / dma_psdpram)', () => {
    agreeIcarus(
      `
      module tb;
        reg clk;
        reg [31:0] mem [0:3];
        reg [3:0] strb;
        reg [31:0] wdata;
        reg [1:0] addr;
        integer i;

        initial clk = 0;
        always #5 clk = ~clk;

        always @(posedge clk) begin
          for (i = 0; i < 4; i = i + 1) begin
            if (strb[i]) mem[addr][8*i +: 8] <= wdata[8*i +: 8];
          end
        end

        initial begin
          mem[0] = 32'h0; mem[1] = 32'h0;
          addr = 2'd0; wdata = 32'hDEAD_BEEF; strb = 4'b1111;
          @(posedge clk); #1;
          $display("w0=%h", mem[0]);
          wdata = 32'hAAAA_BBBB; strb = 4'b0101;
          @(posedge clk); #1;
          $display("w1=%h", mem[0]);
          strb = 4'b0000;
          $finish;
        end
      endmodule
      `,
      ['w0=deadbeef', 'w1=deaabebb'],
    );
  });

  it('supports zero-count replication inside concat and continuous assign to memory slices (priority_encoder)', () => {
    agreeIcarus(
      `
      module tb;
        localparam WIDTH = 4;
        localparam W = 4;
        reg [WIDTH-1:0] in_v;
        wire [W-1:0] padded = {{W-WIDTH{1'b0}}, in_v};
        wire [3:0] arr [0:1];
        assign arr[0][1:0] = padded[1:0];
        assign arr[0][3:2] = padded[3:2];
        assign arr[1] = ~arr[0];
        initial begin
          in_v = 4'b1010;
          #1 $display("p=%b a0=%b a1=%b", padded, arr[0], arr[1]);
          in_v = 4'b0110;
          #1 $display("p=%b a0=%b a1=%b", padded, arr[0], arr[1]);
          $finish;
        end
      endmodule
      `,
      ['p=1010 a0=1010 a1=0101', 'p=0110 a0=0110 a1=1001'],
    );
  });

  it('supports output port connected to unpacked array element and function-local unpacked array (lfsr / axis_eth_fcs)', () => {
    agreeIcarus(
      `
      module xor_step(input [7:0] x, output [7:0] y);
        function [7:0] mix(input [7:0] v);
          reg [7:0] lut [0:3];
          integer k;
          begin
            for (k = 0; k < 4; k = k + 1) lut[k] = 8'h11 * (k + 1);
            mix = v ^ lut[v[1:0]];
          end
        endfunction
        wire [7:0] m = mix(x);
        assign y = m;
      endmodule

      module tb;
        reg [7:0] a, b;
        wire [7:0] out_arr [0:1];
        xor_step u0(.x(a), .y(out_arr[0]));
        xor_step u1(.x(b), .y(out_arr[1]));
        initial begin
          a = 8'h02; b = 8'h03;
          #1 $display("o0=%h o1=%h", out_arr[0], out_arr[1]);
          a = 8'hF0; b = 8'hA1;
          #1 $display("o0=%h o1=%h", out_arr[0], out_arr[1]);
          $finish;
        end
      endmodule
      `,
      ['o0=31 o1=47', 'o0=e1 o1=83'],
    );
  });

  it('excludes definitely-assigned loop variables from always @* sensitivity (systolic-tpu)', () => {
    agreeIcarus(
      `
      module tb;
        reg [7:0] a, b;
        reg [7:0] sum, diff;
        integer i;

        always @* begin
          sum = 8'd0;
          for (i = 0; i < 8; i = i + 1) sum[i] = a[i] ^ b[i];
        end
        always @* begin
          diff = 8'd0;
          for (i = 0; i < 4; i = i + 1) diff[i] = a[i] & b[i];
        end

        initial begin
          a = 8'hAA; b = 8'h55;
          #1 $display("sum=%h diff=%h", sum, diff);
          a = 8'hFF; b = 8'h0F;
          #1 $display("sum=%h diff=%h", sum, diff);
          $finish;
        end
      endmodule
      `,
      ['sum=ff diff=00', 'sum=f0 diff=0f'],
    );
  });

  it('supports $unit parameters, typedefs, functions, and implicit-direction task ports (VeriGPU / smol-gpu)', () => {
    agreeIcarus(
      `
      parameter UNIT_W = 8;
      typedef logic [UNIT_W-1:0] byte_t;
      typedef enum logic [1:0] { OP_ADD = 2'd0, OP_SUB = 2'd1 } op_t;

      function automatic byte_t apply_op(op_t op, byte_t x, byte_t y);
        return (op == OP_ADD) ? (x + y) : (x - y);
      endfunction

      module tb;
        byte_t r;
        task show([UNIT_W-1:0] a, [UNIT_W-1:0] b, op_t op);
          begin
            r = apply_op(op, a, b);
            $display("r=%0d", r);
          end
        endtask
        initial begin
          show(8'd10, 8'd7, OP_ADD);
          show(8'd10, 8'd7, OP_SUB);
          $finish;
        end
      endmodule
      `,
      ['r=17', 'r=3'],
      '-g2012',
    );
  });

  it('trims lossless display width for right-shifted constant-folded ternaries (diffuzz:mixed)', () => {
    agreeIcarus(
      `
      module tb;
        localparam signed [35:0] P2 = (4294967295 * 8'hd3);
        reg [23:0] w0;
        initial begin
          w0 = 24'h0;
          #1 $display("|%d|%b|%b|",
            ((P2 ? 3000000000 : w0[19:19]) >>> 37),
            ((P2 ? 3000000000 : w0[19:19]) >>> 37),
            ((P2 ? 32'd10 : w0[19:19]) >>> 37));
          $finish;
        end
      endmodule
      `,
      ['|0|0|00000000000000000000000000000000|'],
    );
  });
});
