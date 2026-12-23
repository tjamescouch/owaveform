module tb;
  reg [4:0] op_in;
  reg sub_sra_in;
  reg [2:0] src1_in, src2_in;
  reg [63:0] pc_in, rs1_value_in, rs2_value_in, imm_value_in;
  wire non_zero_out;
  wire [63:0] result_out;

  alu dut (
    .op_in(op_in),
    .sub_sra_in(sub_sra_in),
    .src1_in(src1_in),
    .src2_in(src2_in),
    .pc_in(pc_in),
    .rs1_value_in(rs1_value_in),
    .rs2_value_in(rs2_value_in),
    .imm_value_in(imm_value_in),
    .non_zero_out(non_zero_out),
    .result_out(result_out)
  );

  task check(
    input [4:0] op,
    input sub,
    input [2:0] s1,
    input [2:0] s2,
    input [63:0] a,
    input [63:0] b,
    input [63:0] im,
    input [63:0] pc
  );
    begin
      op_in = op; sub_sra_in = sub; src1_in = s1; src2_in = s2;
      rs1_value_in = a; rs2_value_in = b; imm_value_in = im; pc_in = pc;
      #10;
      $display("op=%0d sub=%b res=%h nz=%b", op, sub, result_out, non_zero_out);
    end
  endtask

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    // ADD, SUB, XOR, OR, AND, SLL, SRL, SRA, SLT, SLTU across 64-bit values
    check(5'd0, 1'b0, 3'd0, 3'd0, 64'h0000_0001_FFFF_FFFF, 64'h0000_0000_0000_0005, 64'h0, 64'h100);
    check(5'd0, 1'b1, 3'd0, 3'd0, 64'h0000_0000_0000_0003, 64'h0000_0000_0000_000A, 64'h0, 64'h100);
    check(5'd9, 1'b0, 3'd0, 3'd0, 64'hDEAD_BEEF_CAFE_BABE, 64'h5555_AAAA_3333_CCCC, 64'h0, 64'h100);
    check(5'd18, 1'b0, 3'd0, 3'd5, 64'hF000_0000_0000_0001, 64'h0, 64'h00FF_0000_0000_00F0, 64'h100);
    check(5'd27, 1'b0, 3'd0, 3'd0, 64'hFFFF_0000_AAAA_5555, 64'h0F0F_F0F0_F0F0_0F0F, 64'h0, 64'h100);
    check(5'd4, 1'b0, 3'd0, 3'd5, 64'h0000_0000_1234_5678, 64'h0, 64'd16, 64'h100);
    check(5'd13, 1'b0, 3'd0, 3'd5, 64'h8000_0000_0000_0010, 64'h0, 64'd4, 64'h100);
    check(5'd13, 1'b1, 3'd0, 3'd5, 64'h8000_0000_0000_0010, 64'h0, 64'd4, 64'h100);
    check(5'd22, 1'b1, 3'd0, 3'd0, 64'hFFFF_FFFF_FFFF_FFFE, 64'h0000_0000_0000_0001, 64'h0, 64'h100);
    check(5'd31, 1'b1, 3'd0, 3'd0, 64'hFFFF_FFFF_FFFF_FFFE, 64'h0000_0000_0000_0001, 64'h0, 64'h100);
    $finish;
  end
endmodule
