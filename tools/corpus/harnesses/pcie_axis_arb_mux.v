module tb;
  reg clk, rst;
  reg [31:0] s_tdata;
  reg [3:0] s_tvalid, s_tlast, s_tuser;
  wire [3:0] s_tready;
  wire [7:0] m_tdata;
  wire m_tvalid, m_tlast, m_tuser;
  wire [1:0] m_tid;

  axis_arb_mux #(
    .S_COUNT(4),
    .DATA_WIDTH(8),
    .KEEP_ENABLE(0),
    .ID_ENABLE(1),
    .S_ID_WIDTH(1),
    .M_ID_WIDTH(2),
    .UPDATE_TID(1),
    .ARB_TYPE_ROUND_ROBIN(1)
  ) dut (
    .clk(clk), .rst(rst),
    .s_axis_tdata(s_tdata), .s_axis_tkeep(4'hF), .s_axis_tvalid(s_tvalid),
    .s_axis_tready(s_tready), .s_axis_tlast(s_tlast),
    .s_axis_tid(4'h0), .s_axis_tdest(32'h0), .s_axis_tuser(s_tuser),
    .m_axis_tdata(m_tdata), .m_axis_tkeep(), .m_axis_tvalid(m_tvalid),
    .m_axis_tready(1'b1), .m_axis_tlast(m_tlast),
    .m_axis_tid(m_tid), .m_axis_tdest(), .m_axis_tuser(m_tuser)
  );

  initial clk = 0;
  always #5 clk = ~clk;

  integer cyc;
  initial begin
    rst = 1'b1;
    s_tdata = {8'hD3, 8'hC2, 8'hB1, 8'hA0};
    s_tvalid = 4'b0000; s_tlast = 4'b1111; s_tuser = 4'b0000;
    repeat (3) @(posedge clk);
    rst = 1'b0;
    s_tvalid = 4'b1111;
    for (cyc = 0; cyc < 14; cyc = cyc + 1) begin
      @(posedge clk);
      #1 if (m_tvalid) $display("MUX c=%0d tid=%0d data=%h last=%b", cyc, m_tid, m_tdata, m_tlast);
    end
    $finish;
  end
endmodule
