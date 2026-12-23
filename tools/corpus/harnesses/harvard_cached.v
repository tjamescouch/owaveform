module tb;
  reg Clk, Reset_N;
  wire i_readM, i_writeM, d_readM, d_writeM, is_halted;
  wire [13:0] i_address, d_address;
  wire [63:0] i_data, d_data;
  wire [15:0] num_inst, output_port;
  reg [15:0] mem [0:515];
  integer i, cyc;

  wire [9:0] ib = {i_address[7:0], 2'b00};
  wire [9:0] db = {d_address[7:0], 2'b00};
  assign i_data = i_readM ? {mem[ib+3], mem[ib+2], mem[ib+1], mem[ib]} : 64'hz;
  assign d_data = d_readM ? {mem[db+3], mem[db+2], mem[db+1], mem[db]} : 64'hz;

  cpu dut(
    .Clk(Clk), .Reset_N(Reset_N),
    .i_readM(i_readM), .i_writeM(i_writeM), .i_address(i_address), .i_data(i_data),
    .d_readM(d_readM), .d_writeM(d_writeM), .d_address(d_address), .d_data(d_data),
    .num_inst(num_inst), .output_port(output_port), .is_halted(is_halted)
  );

  initial Clk = 0;
  always #5 Clk = ~Clk;

  always @(posedge Clk) begin
    if (d_writeM === 1'b1) begin
      mem[db]   <= d_data[15:0];
      mem[db+1] <= d_data[31:16];
      mem[db+2] <= d_data[47:32];
      mem[db+3] <= d_data[63:48];
    end
  end

  initial begin
    for (i = 0; i < 516; i = i + 1) mem[i] = 16'h0000;
    mem[0]  = 16'h4105; // ADI $1, $0, 5
    mem[1]  = 16'h4203; // ADI $2, $0, 3
    mem[2]  = 16'hF6C0; // ADD $3, $1, $2
    mem[3]  = 16'h8310; // SWD $3, $0, 16
    mem[4]  = 16'h7110; // LWD $1, $0, 16
    mem[5]  = 16'hF640; // ADD $1, $1, $2
    mem[6]  = 16'hF41C; // WWD $1
    mem[7]  = 16'h4AFF; // ADI $2, $2, -1
    mem[8]  = 16'h08FC; // BNE $2, $0, -4
    mem[9]  = 16'hF41C; // WWD $1
    mem[10] = 16'hF01D; // HLT

    Reset_N = 0;
    #12 Reset_N = 1;
    for (cyc = 0; cyc < 200; cyc = cyc + 1) begin
      @(posedge Clk);
      #1 if (dut.OpenPort === 1'b1) $display("WWD c=%0d out=%0d", cyc, output_port);
      if (is_halted === 1'b1) begin
        $display("HALT c=%0d", cyc);
        $finish;
      end
    end
    $display("TIMEOUT");
    $finish;
  end
endmodule
