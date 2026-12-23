`include "common.sv"

module tb;
  logic clk, reset;
  warp_state_t warp_state;
  instruction_t instruction;
  wire decoded_reg_write_enable;
  wire decoded_mem_write_enable;
  wire decoded_mem_read_enable;
  wire decoded_branch;
  reg_input_mux_t decoded_reg_input_mux;
  wire decoded_scalar_instruction;
  data_t decoded_immediate;
  wire [4:0] decoded_rd_address;
  wire [4:0] decoded_rs1_address;
  wire [4:0] decoded_rs2_address;
  alu_instruction_t decoded_alu_instruction;
  wire decoded_halt;

  decoder dut (
    .clk(clk),
    .reset(reset),
    .warp_state(warp_state),
    .instruction(instruction),
    .decoded_reg_write_enable(decoded_reg_write_enable),
    .decoded_mem_write_enable(decoded_mem_write_enable),
    .decoded_mem_read_enable(decoded_mem_read_enable),
    .decoded_branch(decoded_branch),
    .decoded_reg_input_mux(decoded_reg_input_mux),
    .decoded_scalar_instruction(decoded_scalar_instruction),
    .decoded_immediate(decoded_immediate),
    .decoded_rd_address(decoded_rd_address),
    .decoded_rs1_address(decoded_rs1_address),
    .decoded_rs2_address(decoded_rs2_address),
    .decoded_alu_instruction(decoded_alu_instruction),
    .decoded_halt(decoded_halt)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  task automatic decode_inst(input instruction_t inst);
    begin
      instruction = inst;
      warp_state = WARP_DECODE;
      @(posedge clk);
      #1 $display("inst=%h rw=%b mw=%b mr=%b br=%b sc=%b rd=%0d rs1=%0d rs2=%0d imm=%h alu=%0d hlt=%b",
        inst, decoded_reg_write_enable, decoded_mem_write_enable, decoded_mem_read_enable,
        decoded_branch, decoded_scalar_instruction, decoded_rd_address, decoded_rs1_address,
        decoded_rs2_address, decoded_immediate, decoded_alu_instruction, decoded_halt);
    end
  endtask

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    reset = 1; warp_state = WARP_IDLE; instruction = 32'h0;
    @(posedge clk);
    @(posedge clk);
    reset = 0;
    decode_inst(32'h0050_8113); // ADDI x2, x1, 5
    decode_inst(32'h4031_0233); // SUB  x4, x2, x3
    decode_inst(32'h0040_A023); // SW   x4, 0(x1)
    decode_inst(32'h0000_A283); // LW   x5, 0(x1)
    decode_inst(32'h0020_8463); // BEQ  x1, x2, 8
    decode_inst(32'h0000_007F); // HALT
    $finish;
  end
endmodule
