/* Examples gallery — each loadable in one click (plan Phase 4). */

export const EXAMPLES: { name: string; source: string }[] = [
  {
    name: 'X propagation (why is my output x?)',
    source: `// "Why is my output x?" — four-state values in action.
// Uninitialized regs start as x (red). Watch how x propagates — and
// where it doesn't: a definite 0 kills x through AND, a definite 1
// through OR. The flop captures whatever sum holds at each clk edge.
module tb;
  reg clk;
  reg [3:0] a, b;

  wire [3:0] sum    = a + b;      // x until BOTH operands are defined
  wire [3:0] masked = a & 4'h0;   // defined 0 from t=0: 0 & x = 0
  wire       any1   = |a;         // 1 as soon as any a-bit is a definite 1
  wire       eq     = (a == 4'd3);  // == with x is unknown...
  wire       is_x   = (b === 4'bxxxx); // ...but === can test for x exactly

  reg [3:0] q;                    // captures x through the flop until sum clears
  always @(posedge clk) q <= sum;

  initial begin
    clk = 0;                      // forget this line and clk sticks at x forever
    #6  a = 4'd3;                 // sum still x (b unknown), any1/eq turn definite
    #6  b = 4'd2;                 // sum = 5; q follows one edge later
    #6  a = 4'hF;                 // sum = 1 (wraps)
    #6  $finish;
  end
  always #1 clk = ~clk;
endmodule
`,
  },
  {
    name: 'counter + PWM (auto clock)',
    source: `// Counter, gray encoder, tiny FSM, PWM.
// clk & rst are driven automatically (rst high for 2 cycles).
// Other inputs count cycles unless you drive them from logic.
module top(input clk, input rst, input [3:0] duty);
  reg  [7:0] count;
  reg  [1:0] state;
  reg        pwm;
  wire       tick = (count[3:0] == 4'hF);
  wire [7:0] gray = count ^ (count >> 1);
  wire [1:0] next = tick ? state + 2'd1 : state;

  always @(posedge clk or posedge rst) begin
    if (rst) count <= 8'h00;
    else     count <= count + 8'd1;
  end

  always @(posedge clk or posedge rst) begin
    if (rst) state <= 2'b00;
    else     state <= next;
  end

  always @(posedge clk) begin
    pwm <= (count[3:0] < duty);
  end
endmodule
`,
  },
  {
    name: 'UART TX (testbench)',
    source: `// 8N1 UART transmitter, 4 clocks per bit, with a self-checking bench.
module uart_tx #(parameter DIV = 4) (
  input clk, input rst,
  input [7:0] data, input send,
  output reg tx, output busy
);
  reg [3:0] bitpos;   // 0 idle, 1 start, 2..9 data, 10 stop
  reg [7:0] shifter;
  reg [7:0] divcnt;
  assign busy = bitpos != 0;

  always @(posedge clk or posedge rst) begin
    if (rst) begin
      tx <= 1;
      bitpos <= 0;
      divcnt <= 0;
    end else if (bitpos == 0) begin
      if (send) begin
        shifter <= data;
        bitpos <= 1;
        divcnt <= 0;
        tx <= 0;               // start bit
      end
    end else if (divcnt == DIV - 1) begin
      divcnt <= 0;
      if (bitpos >= 1 && bitpos <= 8) begin
        tx <= shifter[0];
        shifter <= shifter >> 1;
        bitpos <= bitpos + 1;
      end else if (bitpos == 9) begin
        tx <= 1;               // stop bit
        bitpos <= 10;
      end else begin
        bitpos <= 0;           // idle
      end
    end else begin
      divcnt <= divcnt + 1;
    end
  end
endmodule

module tb;
  reg clk, rst, send;
  reg [7:0] data;
  wire tx, busy;
  uart_tx #(.DIV(4)) u (.clk(clk), .rst(rst), .data(data), .send(send), .tx(tx), .busy(busy));
  always #1 clk = ~clk;
  initial begin
    clk = 0; rst = 1; send = 0; data = 8'h48;   // "H"
    #4 rst = 0;
    #2 send = 1;
    #2 send = 0;
    #100 data = 8'h69; send = 1;                 // "i"
    #2 send = 0;
    #100 $display("sent H then i; busy=%0b", busy);
    $finish;
  end
endmodule
`,
  },
  {
    name: 'FIFO with almost_full',
    source: `// 8-deep FIFO with almost_full at 6 entries.
module fifo #(parameter DEPTH = 8, AF = 6) (
  input clk, input rst,
  input wr, input [7:0] wdata,
  input rd, output [7:0] rdata,
  output empty, output full, output almost_full
);
  reg [7:0] mem [0:7];
  reg [3:0] wptr, rptr;
  wire [3:0] count = wptr - rptr;
  assign empty = count == 0;
  assign full = count == DEPTH;
  assign almost_full = count >= AF;
  assign rdata = mem[rptr[2:0]];

  always @(posedge clk or posedge rst) begin
    if (rst) begin
      wptr <= 0;
      rptr <= 0;
    end else begin
      if (wr && !full) begin
        mem[wptr[2:0]] <= wdata;
        wptr <= wptr + 1;
      end
      if (rd && !empty) rptr <= rptr + 1;
    end
  end
endmodule

module tb;
  reg clk, rst, wr, rd;
  reg [7:0] wdata;
  wire [7:0] rdata;
  wire empty, full, almost_full;
  integer i;
  fifo f (.clk(clk), .rst(rst), .wr(wr), .wdata(wdata), .rd(rd),
          .rdata(rdata), .empty(empty), .full(full), .almost_full(almost_full));
  always #1 clk = ~clk;
  initial begin
    clk = 0; rst = 1; wr = 0; rd = 0; wdata = 0;
    #4 rst = 0;
    // fill until almost_full trips
    wr = 1;
    for (i = 0; i < 7; i = i + 1) begin
      wdata = 8'h10 + i;
      #2;
    end
    wr = 0;
    $display("after 7 writes: almost_full=%0b full=%0b", almost_full, full);
    // drain three
    rd = 1;
    #6 rd = 0;
    $display("after 3 reads: rdata=%0h almost_full=%0b empty=%0b", rdata, almost_full, empty);
    #4 $finish;
  end
endmodule
`,
  },
  {
    name: 'pipelined CPU fetch stage',
    source: `// Simplified pipelined fetch: PC + instruction memory + branch redirect.
module fetch(
  input clk, input rst,
  input redirect, input [7:0] target,
  output reg [7:0] pc, output reg [15:0] instr, output reg valid
);
  reg [15:0] imem [0:255];
  integer i;
  initial begin
    for (i = 0; i < 256; i = i + 1) imem[i] = {8'h A0, i[7:0]};  // fake opcodes
  end

  always @(posedge clk or posedge rst) begin
    if (rst) begin
      pc <= 0;
      instr <= 0;
      valid <= 0;
    end else if (redirect) begin
      pc <= target;
      valid <= 0;              // bubble on redirect
    end else begin
      instr <= imem[pc];
      pc <= pc + 1;
      valid <= 1;
    end
  end
endmodule

module tb;
  reg clk, rst, redirect;
  reg [7:0] target;
  wire [7:0] pc;
  wire [15:0] instr;
  wire valid;
  fetch f (.clk(clk), .rst(rst), .redirect(redirect), .target(target),
           .pc(pc), .instr(instr), .valid(valid));
  always #1 clk = ~clk;
  initial begin
    clk = 0; rst = 1; redirect = 0; target = 0;
    #4 rst = 0;
    #10 redirect = 1; target = 8'h80;   // branch taken
    #2 redirect = 0;
    #10 $display("pc=%0h instr=%0h valid=%0b", pc, instr, valid);
    $finish;
  end
endmodule
`,
  },
];
