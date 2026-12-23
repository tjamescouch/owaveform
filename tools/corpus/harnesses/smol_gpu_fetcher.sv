`include "common.sv"

module tb;
  logic clk, reset;
  warp_state_t warp_state;
  instruction_memory_address_t pc;
  logic instruction_mem_read_ready;
  instruction_t instruction_mem_read_data;
  logic instruction_mem_read_valid;
  instruction_memory_address_t instruction_mem_read_address;
  fetcher_state_t fetcher_state;
  instruction_t instruction;

  fetcher dut (
    .clk(clk),
    .reset(reset),
    .warp_state(warp_state),
    .pc(pc),
    .instruction_mem_read_ready(instruction_mem_read_ready),
    .instruction_mem_read_data(instruction_mem_read_data),
    .instruction_mem_read_valid(instruction_mem_read_valid),
    .instruction_mem_read_address(instruction_mem_read_address),
    .fetcher_state(fetcher_state),
    .instruction(instruction)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    reset = 1; warp_state = WARP_IDLE; pc = 32'h0000_0100;
    instruction_mem_read_ready = 0; instruction_mem_read_data = 32'h0;
    @(posedge clk);
    @(posedge clk);
    reset = 0;
    warp_state = WARP_FETCH;
    @(posedge clk);
    #1 $display("t1 state=%0d valid=%b addr=%h", fetcher_state, instruction_mem_read_valid, instruction_mem_read_address);
    instruction_mem_read_ready = 1;
    instruction_mem_read_data = 32'hCAFE_BABE;
    @(posedge clk);
    #1 $display("t2 state=%0d valid=%b inst=%h", fetcher_state, instruction_mem_read_valid, instruction);
    instruction_mem_read_ready = 0;
    warp_state = WARP_DECODE;
    @(posedge clk);
    #1 $display("t3 state=%0d inst=%h", fetcher_state, instruction);
    $finish;
  end
endmodule
