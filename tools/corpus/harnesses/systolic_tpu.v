module tb;
  reg clk, srstn, tpu_start;
  reg [31:0] sram_rdata_w0, sram_rdata_w1, sram_rdata_d0, sram_rdata_d1;
  wire [9:0] sram_raddr_w0, sram_raddr_w1, sram_raddr_d0, sram_raddr_d1;
  wire sram_write_enable_a0, sram_write_enable_b0, sram_write_enable_c0;
  wire [127:0] sram_wdata_a, sram_wdata_b, sram_wdata_c;
  wire [5:0] sram_waddr_a, sram_waddr_b, sram_waddr_c;
  wire tpu_done;

  reg [31:0] wmem0 [0:63];
  reg [31:0] wmem1 [0:63];
  reg [31:0] dmem0 [0:63];
  reg [31:0] dmem1 [0:63];
  integer i, cyc, wr_count;

  tpu_top dut (
    .clk(clk),
    .srstn(srstn),
    .tpu_start(tpu_start),
    .sram_rdata_w0(sram_rdata_w0),
    .sram_rdata_w1(sram_rdata_w1),
    .sram_rdata_d0(sram_rdata_d0),
    .sram_rdata_d1(sram_rdata_d1),
    .sram_raddr_w0(sram_raddr_w0),
    .sram_raddr_w1(sram_raddr_w1),
    .sram_raddr_d0(sram_raddr_d0),
    .sram_raddr_d1(sram_raddr_d1),
    .sram_write_enable_a0(sram_write_enable_a0),
    .sram_wdata_a(sram_wdata_a),
    .sram_waddr_a(sram_waddr_a),
    .sram_write_enable_b0(sram_write_enable_b0),
    .sram_wdata_b(sram_wdata_b),
    .sram_waddr_b(sram_waddr_b),
    .sram_write_enable_c0(sram_write_enable_c0),
    .sram_wdata_c(sram_wdata_c),
    .sram_waddr_c(sram_waddr_c),
    .tpu_done(tpu_done)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  always @(posedge clk) begin
    sram_rdata_w0 <= wmem0[sram_raddr_w0[5:0]];
    sram_rdata_w1 <= wmem1[sram_raddr_w1[5:0]];
    sram_rdata_d0 <= dmem0[sram_raddr_d0[5:0]];
    sram_rdata_d1 <= dmem1[sram_raddr_d1[5:0]];
  end

  initial begin
    $dumpfile("dump.vcd");
    $dumpvars(0, tb);
    for (i = 0; i < 64; i = i + 1) begin
      wmem0[i] = {8'd1, 8'd2, 8'd3, 8'd4} + i;
      wmem1[i] = {8'd5, 8'd6, 8'd7, 8'd8} + i;
      dmem0[i] = {8'd2, 8'd1, 8'd2, 8'd1} + i;
      dmem1[i] = {8'd1, 8'd3, 8'd1, 8'd3} + i;
    end
    sram_rdata_w0 = 0; sram_rdata_w1 = 0; sram_rdata_d0 = 0; sram_rdata_d1 = 0;
    srstn = 0; tpu_start = 0; wr_count = 0;
    repeat (3) @(posedge clk);
    srstn = 1;
    @(posedge clk);
    tpu_start = 1;
    @(posedge clk);
    tpu_start = 0;

    for (cyc = 0; cyc < 180; cyc = cyc + 1) begin
      @(posedge clk);
      #1;
      if (sram_write_enable_a0 === 1'b0) begin
        wr_count = wr_count + 1;
        if (wr_count <= 8) $display("WRA c=%0d addr=%0d data=%h", cyc, sram_waddr_a, sram_wdata_a);
      end
      if (sram_write_enable_b0 === 1'b0) begin
        wr_count = wr_count + 1;
        if (wr_count <= 16) $display("WRB c=%0d addr=%0d data=%h", cyc, sram_waddr_b, sram_wdata_b);
      end
      if (tpu_done === 1'b1) begin
        $display("TPU_DONE c=%0d wr_count=%0d", cyc, wr_count);
        $finish;
      end
    end
    $display("TPU_END wr_count=%0d done=%b", wr_count, tpu_done);
    $finish;
  end
endmodule
