module tb;
  reg clk;
  wire [63:0] instr_address_out;
  wire instr_read_out;
  reg [63:0] instr_read_value_in;
  reg instr_ready_in;

  wire [63:0] data_address_out;
  wire data_read_out;
  wire data_write_out;
  reg [63:0] data_read_value_in;
  wire [6:0] data_write_mask_out;
  wire [63:0] data_write_value_out;
  reg data_ready_in;
  wire [63:0] cycle_out;

  reg [31:0] imem [0:31];
  reg [63:0] dmem [0:31];
  integer i, cyc;

  cpu dut (
    .clk(clk),
    .instr_address_out(instr_address_out),
    .instr_read_out(instr_read_out),
    .instr_read_value_in(instr_read_value_in),
    .instr_ready_in(instr_ready_in),
    .data_address_out(data_address_out),
    .data_read_out(data_read_out),
    .data_write_out(data_write_out),
    .data_read_value_in(data_read_value_in),
    .data_write_mask_out(data_write_mask_out),
    .data_write_value_out(data_write_value_out),
    .data_ready_in(data_ready_in),
    .cycle_out(cycle_out)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  always @(posedge clk) begin
    if (instr_read_out) begin
      instr_read_value_in <= {32'h0, imem[instr_address_out[6:2]]};
      instr_ready_in <= 1'b1;
    end else begin
      instr_ready_in <= 1'b0;
    end
    if (data_write_out) begin
      dmem[data_address_out[7:3]] <= data_write_value_out;
      data_ready_in <= 1'b1;
    end else if (data_read_out) begin
      data_read_value_in <= dmem[data_address_out[7:3]];
      data_ready_in <= 1'b1;
    end else begin
      data_ready_in <= 1'b0;
    end
  end

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    for (i = 0; i < 32; i = i + 1) begin
      imem[i] = 32'h0000_0013; // NOP (ADDI x0, x0, 0)
      dmem[i] = 64'h0;
    end
    imem[0] = 32'h0050_0093; // ADDI x1, x0, 5
    imem[1] = 32'h0070_0113; // ADDI x2, x0, 7
    imem[2] = 32'h0020_81B3; // ADD  x3, x1, x2 (12)
    imem[3] = 32'h0030_2023; // SW   x3, 0(x0)
    imem[4] = 32'h0000_2203; // LW   x4, 0(x0)
    imem[5] = 32'h0041_82B3; // ADD  x5, x3, x4 (24)

    instr_read_value_in = 64'h0;
    instr_ready_in = 1'b0;
    data_read_value_in = 64'h0;
    data_ready_in = 1'b0;

    for (cyc = 0; cyc < 40; cyc = cyc + 1) begin
      @(posedge clk);
      if (data_write_out)
        $display("WR c=%0d addr=%h val=%h mask=%h", cyc, data_address_out, data_write_value_out, data_write_mask_out);
    end
    $display("DONE pc=%h cyc=%0d dmem0=%h", instr_address_out, cycle_out, dmem[0]);
    $finish;
  end
endmodule
