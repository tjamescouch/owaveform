module tb;
  reg clk, reset_n, inputReady;
  reg [15:0] mem_out;
  reg drive_mem;
  wire readM;
  wire [15:0] address, num_inst, output_port;
  wire [15:0] data;
  reg [15:0] mem [0:63];
  integer i, cyc;

  assign data = drive_mem ? mem_out : 16'hz;

  cpu dut(
    .readM(readM), .address(address), .data(data),
    .inputReady(inputReady), .reset_n(reset_n), .clk(clk),
    .num_inst(num_inst), .output_port(output_port)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  initial begin
    for (i = 0; i < 64; i = i + 1) mem[i] = 16'h0000;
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

    reset_n = 0; inputReady = 0; drive_mem = 0; mem_out = 0;
    #12 reset_n = 1;
    for (cyc = 0; cyc < 22; cyc = cyc + 1) begin
      @(posedge clk);
      #1 mem_out = mem[address[5:0]]; drive_mem = 1;
      #1 inputReady = 1;
      #1 if (dut.OpenPort === 1'b1) $display("WWD c=%0d out=%0d", cyc, output_port);
      #1 inputReady = 0; drive_mem = 0;
    end
    $display("FINAL pc=%0d rf1=%0d rf2=%0d rf3=%0d", dut.PC, dut.rf.register[31:16], dut.rf.register[47:32], dut.rf.register[63:48]);
    $finish;
  end
endmodule
