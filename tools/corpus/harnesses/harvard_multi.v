module tb;
  reg clk, reset_n, inputReady;
  reg [15:0] mem_out;
  reg drive_mem;
  wire readM, writeM, is_halted;
  wire [15:0] address, num_inst, output_port;
  wire [15:0] data;
  reg [15:0] mem [0:63];
  integer i, cyc;

  assign data = drive_mem ? mem_out : 16'hz;

  cpu dut(
    .readM(readM), .writeM(writeM), .address(address), .data(data),
    .inputReady(inputReady), .reset_n(reset_n), .clk(clk),
    .num_inst(num_inst), .output_port(output_port), .is_halted(is_halted)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  always @(posedge clk) begin
    if (writeM) mem[address[5:0]] <= data;
  end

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
    for (cyc = 0; cyc < 100; cyc = cyc + 1) begin
      @(posedge clk);
      #1 if (readM === 1'b1) begin mem_out = mem[address[5:0]]; drive_mem = 1; end else drive_mem = 0;
      #1 inputReady = (readM === 1'b1);
      #1 if (dut.OpenPort === 1'b1) $display("WWD c=%0d out=%0d", cyc, output_port);
      if (is_halted === 1'b1) begin
        $display("HALT c=%0d m16=%0d", cyc, mem[16]);
        $finish;
      end
      #1 inputReady = 0; drive_mem = 0;
    end
    $display("TIMEOUT m16=%0d", mem[16]);
    $finish;
  end
endmodule
