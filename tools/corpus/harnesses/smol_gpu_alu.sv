`include "common.sv"

module tb;
  logic clk, reset, enable;
  instruction_memory_address_t pc;
  data_t imm, rs1, rs2;
  alu_instruction_t instruction;
  data_t alu_out;

  alu dut (
    .clk(clk),
    .reset(reset),
    .enable(enable),
    .pc(pc),
    .imm(imm),
    .rs1(rs1),
    .rs2(rs2),
    .instruction(instruction),
    .alu_out(alu_out)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  task automatic step_op(
    input alu_instruction_t op,
    input data_t a,
    input data_t b,
    input data_t im,
    input instruction_memory_address_t p
  );
    begin
      instruction = op;
      rs1 = a;
      rs2 = b;
      imm = im;
      pc = p;
      enable = 1;
      @(posedge clk);
      #1 $display("op=%0d out=%h", op, alu_out);
    end
  endtask

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    reset = 1; enable = 0; pc = 0; imm = 0; rs1 = 0; rs2 = 0; instruction = ADDI;
    @(posedge clk);
    @(posedge clk);
    reset = 0;
    step_op(ADDI, 32'h0000_0010, 32'h0, 32'hFFFF_FFFC, 32'h100);
    step_op(ADD,  32'h1234_5678, 32'h8765_4321, 32'h0, 32'h104);
    step_op(SUB,  32'h0000_0005, 32'h0000_0009, 32'h0, 32'h108);
    step_op(SLT,  32'hFFFF_FFFF, 32'h0000_0001, 32'h0, 32'h10C);
    step_op(XOR,  32'hDEAD_BEEF, 32'h5555_AAAA, 32'h0, 32'h110);
    step_op(SLL,  32'h0000_000F, 32'h0000_0004, 32'h0, 32'h114);
    step_op(SRL,  32'h8000_0000, 32'h0000_0004, 32'h0, 32'h118);
    step_op(SRA,  32'h8000_0000, 32'h0000_0004, 32'h0, 32'h11C);
    step_op(BEQ,  32'h0000_0007, 32'h0000_0007, 32'h0000_0020, 32'h200);
    step_op(BNE,  32'h0000_0007, 32'h0000_0008, 32'h0000_0020, 32'h204);
    step_op(BLT,  32'hFFFF_FFFE, 32'h0000_0001, 32'h0000_0010, 32'h208);
    step_op(JAL,  32'h0, 32'h0, 32'h0000_0040, 32'h300);
    $finish;
  end
endmodule
