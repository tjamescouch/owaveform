/*
 * Random RTL + testbench generator for differential fuzzing (subset ∩ Icarus).
 *
 * Width discipline (default mode): every generated intermediate is a 32-bit
 * unsigned wire, so the oracle stays sharp on operator/scheduling semantics.
 * With `{signed: true}` (ROADMAP stage 2) that discipline is deliberately
 * dropped: wires take mixed widths and signedness, literals can be signed,
 * comparisons lose their 32-bit padding, and >>> / signed division and
 * modulus appear — the oracle then checks the kernel's context-determined
 * width calculus itself. All signed-mode draws are guarded so the other
 * modes keep their historical random streams and frozen corpora.
 *
 * x-discipline (default mode): every reg has an async reset, every testbench
 * input is driven at t=0, so values are 2-state from the first time step
 * under Icarus too. With `{x: true}` (D13 stage C) that discipline is
 * deliberately dropped: some regs lose their reset, some inputs drive late,
 * and x literals appear in expressions — the oracle then checks x-propagation
 * itself. All x-mode draws are guarded so `{x: false}` keeps the historical
 * random stream and the frozen corpus programs byte-identical.
 */

export interface GenCase {
  seed: number;
  source: string;
  /** dut-scope signal names (flat, without the tb. prefix) */
  signals: string[];
  endTime: number;
  /** generated with SystemVerilog constructs: Icarus needs -g2005-sv */
  sv?: boolean;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface GenOpts {
  /** drop the x-avoidance discipline (D13 stage C) */
  x?: boolean;
  /** drop the 32-bit-unsigned-wire discipline (ROADMAP stage 2) */
  signed?: boolean;
  /** SystemVerilog surface (SV stage 1): logic declarations, always_ff /
   * always_comb, and '0 / '1 fill literals. Guarded draws, like x and
   * signed, so the other modes' random streams and corpora stay frozen. */
  sv?: boolean;
}

export function generate(seed: number, opts: GenOpts = {}): GenCase {
  const X = !!opts.x;
  const SGN = !!opts.signed;
  const SV = !!opts.sv;
  const rnd = mulberry32(seed || 1);
  const pick = <T>(arr: T[]): T => arr[Math.floor(rnd() * arr.length)];
  const int = (n: number): number => Math.floor(rnd() * n);

  const NUM_INPUTS = 2 + int(2); // 8-bit inputs
  const REG_WIDTHS = [1, 4, 8, 16];
  const NUM_REGS = 2 + int(3);
  const NUM_WIRES = 2 + int(4);

  const inputs = Array.from({ length: NUM_INPUTS }, (_, i) => `in${i}`);
  const regs = Array.from({ length: NUM_REGS }, (_, i) => ({
    name: `r${i}`,
    width: pick(REG_WIDTHS),
    signed: SGN && rnd() < 0.5,
  }));
  const wires = Array.from({ length: NUM_WIRES }, (_, i) => ({
    name: `w${i}`,
    width: SGN ? pick([8, 16, 32]) : 32,
    signed: SGN && rnd() < 0.5,
  }));

  /** reference usable inside a 32-bit wire expression */
  const ref = (wiresAvail: number): string => {
    const kind = int(3);
    if (kind === 0) return pick(inputs);
    if (kind === 1) {
      const r = pick(regs);
      if (r.width > 1 && rnd() < 0.3) {
        const lo = int(r.width);
        const hi = lo + int(r.width - lo);
        return rnd() < 0.5 ? `${r.name}[${hi}:${lo}]` : `${r.name}[${lo}]`;
      }
      return r.name;
    }
    if (wiresAvail > 0) {
      const w = wires[int(wiresAvail)];
      if (rnd() < 0.3) {
        const lo = int(w.width);
        const hi = Math.min(w.width - 1, lo + int(16));
        return `${w.name}[${hi}:${lo}]`;
      }
      return w.name;
    }
    return pick(inputs);
  };

  const expr32 = (depth: number, wiresAvail: number): string => {
    if (depth <= 0) {
      if (SV && rnd() < 0.1) {
        // fill literals take the surrounding context's width in both sims
        return pick(["'0", "'1"]);
      }
      if (X && rnd() < 0.08) {
        // sized binary literal with x digits (leading digit definite so the
        // 32-bit context zero-extends identically under Icarus)
        const w = 4 + int(5);
        let digits = pick(['0', '1']);
        for (let i = 1; i < w; i++) digits += pick(['0', '1', 'x']);
        return `${w}'b${digits}`;
      }
      if (SGN && rnd() < 0.25) {
        const w = pick([8, 16, 32]);
        const v = int(1 << Math.min(w - 1, 15));
        return rnd() < 0.5 ? `(-${w}'sd${v})` : `${w}'sd${v}`;
      }
      if (rnd() < 0.3) return `32'd${int(0xffff)}`;
      return ref(wiresAvail);
    }
    const e = (): string => expr32(depth - 1, wiresAvail);
    switch (int(10)) {
      case 0:
        return `(${e()} ${pick(['+', '-', '*'])} ${e()})`;
      case 1:
        return `(${e()} ${pick(['&', '|', '^'])} ${e()})`;
      case 2:
        // `!` is a self-determined boundary (LRM width context): keep its
        // operand a plain signal so truthiness matches our 32-bit evaluator
        return rnd() < 0.5 ? `(~${e()})` : `(!${ref(wiresAvail)})`;
      case 3: {
        // in signed mode operands form their own context unpadded; the
        // default mode keeps the historical 32-bit padding (and its
        // historical draw order: left, operator, right)
        const a = e();
        const op = pick(['==', '!=', '<', '>', '<=', '>=']);
        const b = e();
        if (SGN) return `(${a} ${op} ${b})`;
        return `((${a} | 32'd0) ${op} (${b} | 32'd0))`;
      }
      case 4:
        return `(${e()} ${pick(SGN ? ['<<', '>>', '>>>'] : ['<<', '>>'])} ${int(31)})`;
      case 5:
        // ternary conditions are self-determined: compare against unsized 0
        // to force a 32-bit context on the condition subtree
        return `((${e()}) != 0 ? ${e()} : ${e()})`;
      case 6: {
        const a = pick(regs),
          b = pick(regs);
        if (a.width + b.width <= 32) return `{${a.name}, ${b.name}}`;
        return e();
      }
      case 7:
        return `(${pick(['&', '|', '^'])}${ref(wiresAvail)})`;
      case 8:
        // signed mode: division/modulus by a nonzero signed constant
        if (SGN) return `(${e()} ${pick(['/', '%'])} ${rnd() < 0.5 ? '' : '-'}16'sd${7 + int(25)})`;
        return ref(wiresAvail);
      default:
        return ref(wiresAvail);
    }
  };

  const lines: string[] = [];
  lines.push(`module dut(`);
  lines.push(`  input clk, input rst,`);
  lines.push(inputs.map((n) => `  input [7:0] ${n}`).join(',\n'));
  lines.push(`);`);
  for (const r of regs)
    lines.push(
      `  ${SV && rnd() < 0.7 ? 'logic' : 'reg'} ${r.signed ? 'signed ' : ''}[${r.width - 1}:0] ${r.name};`,
    );
  // SV stage 2: sometimes a typedef'd enum state machine beside the
  // regs -- members are module constants, the register is enum-typed
  const ENUM_FSM = SV && !SGN && rnd() < 0.4;
  if (ENUM_FSM) {
    lines.push(`  typedef enum logic [1:0] {E_A, E_B, E_C = 3} st_t;`);
    lines.push(`  st_t st;`);
  }
  for (let i = 0; i < NUM_WIRES; i++) {
    const w = wires[i];
    if (SV && rnd() < 0.5) {
      // the SV spelling of the same net: a logic driven by always_comb
      lines.push(`  logic ${w.signed ? 'signed ' : ''}[${w.width - 1}:0] ${w.name};`);
      lines.push(`  always_comb ${w.name} = ${expr32(2 + int(2), i)};`);
    } else {
      lines.push(
        `  wire ${w.signed ? 'signed ' : ''}[${w.width - 1}:0] ${w.name} = ${expr32(2 + int(2), i)};`,
      );
    }
  }

  for (const r of regs) {
    const resetVal = int(1 << Math.min(r.width, 16));
    const updates: string[] = [];
    const upd = (): string => {
      switch (int(5)) {
        case 0: {
          // signed mode: plain truncating/extending assignment (wires may be
          // narrower than the reg, so a fixed-range slice could leave range)
          const w = wires[int(NUM_WIRES)];
          if (SGN) return `${r.name} <= ${w.name};`;
          return `${r.name} <= ${w.name}[${r.width - 1}:0];`;
        }
        case 1:
          return `${r.name} <= ${r.name} + ${1 + int(3)};`;
        case 2:
          return `${r.name} <= ${r.name} - ${1 + int(3)};`;
        case 3:
          return `${r.name} <= ${pick(inputs)};`;
        default:
          return `${r.name} <= w${int(NUM_WIRES)} ${pick(['&', '^', '|'])} ${r.name};`;
      }
    };
    if (rnd() < 0.35) {
      // case-based FSM update on a wire slice; in SV mode sometimes
      // qualified unique/priority (stage 2: simulated as plain case)
      const q = SV && rnd() < 0.3 ? pick(['unique ', 'priority ']) : '';
      const sel = `w${int(NUM_WIRES)}[2:0]`;
      const items: string[] = [];
      const used = new Set<number>();
      for (let i = 0, n = 1 + int(4); i < n; i++) {
        const v = int(8);
        if (used.has(v)) continue;
        used.add(v);
        items.push(`        3'd${v}: ${upd()}`);
      }
      items.push(`        default: ${upd()}`);
      updates.push(`      ${q}case (${sel})\n${items.join('\n')}\n      endcase`);
    } else if (rnd() < 0.4) {
      updates.push(`      if (${expr32(1, NUM_WIRES)} != 0) ${upd()}\n      else ${upd()}`);
    } else {
      updates.push(`      ${upd()}`);
    }
    const alw = SV && rnd() < 0.6 ? 'always_ff' : 'always';
    if (X && rnd() < 0.35) {
      // reset-less reg: starts x, cleared only by whatever the update assigns
      lines.push(`  ${alw} @(posedge clk) begin`);
      lines.push(updates.join('\n'));
      lines.push(`  end`);
    } else {
      lines.push(`  ${alw} @(posedge clk or posedge rst) begin`);
      lines.push(`    if (rst) ${r.name} <= ${r.width}'d${resetVal};`);
      lines.push(`    else begin`);
      lines.push(updates.join('\n'));
      lines.push(`    end`);
      lines.push(`  end`);
    }
  }
  if (ENUM_FSM) {
    lines.push(`  always_ff @(posedge clk or posedge rst) begin`);
    lines.push(`    if (rst) st <= E_A;`);
    lines.push(`    else ${rnd() < 0.5 ? 'unique ' : ''}case (st)`);
    lines.push(`      E_A: st <= E_B;`);
    // an if/else, not a ternary: SV enums are strongly typed and a
    // ternary of members decays to int (Icarus demands a cast)
    lines.push(`      E_B: if (${pick(inputs)}[0]) st <= E_C; else st <= E_A;`);
    lines.push(`      default: st <= E_A;`);
    lines.push(`    endcase`);
    lines.push(`  end`);
  }
  // sometimes a comb block that reads back its own blocking result — the
  // default-then-update idiom must settle at the updated value (F117)
  const COMB_RB = rnd() < 0.3;
  if (COMB_RB) {
    const src = pick(inputs);
    lines.push(`  reg [7:0] rb;`);
    lines.push(`  integer rbi;`);
    lines.push(`  always @(*) begin`);
    lines.push(`    rb = 0;`);
    lines.push(`    for (rbi = 0; rbi < 4; rbi = rbi + 1) rb = rb + ${src}[rbi];`);
    lines.push(`  end`);
  }
  lines.push(`endmodule`);

  // testbench: drive inputs on even times with seeded values
  const CYCLES = 24 + int(24);
  let endTime = CYCLES * 2 + 4;
  lines.push(`module tb;`);
  lines.push(`  reg clk, rst;`);
  lines.push(inputs.map((n) => `  reg [7:0] ${n};`).join('\n'));
  lines.push(`  dut d0 (.clk(clk), .rst(rst), ${inputs.map((n) => `.${n}(${n})`).join(', ')});`);
  lines.push(`  always #1 clk = ~clk;`);
  lines.push(`  initial begin`);
  lines.push(`    $dumpfile("dump.vcd");`);
  lines.push(`    $dumpvars(0, tb);`);
  lines.push(`    clk = 0; rst = 1;`);
  // in x-mode some inputs skip the t=0 drive and stay x for a while
  const late = new Set(X ? inputs.filter(() => rnd() < 0.3) : []);
  lines.push(
    inputs
      .filter((n) => !late.has(n))
      .map((n) => `    ${n} = 8'd${int(256)};`)
      .join('\n'),
  );
  lines.push(`    #4 rst = 0;`);
  let t = 4;
  const driven = new Set<string>();
  for (;;) {
    const dt = 2 * (1 + int(4));
    if (t + dt >= endTime - 1) break;
    t += dt;
    const target = pick(inputs);
    driven.add(target);
    lines.push(`    #${dt} ${target} = 8'd${int(256)};`);
  }
  // guarantee every late input eventually becomes defined
  for (const n of late) {
    if (driven.has(n)) continue;
    t += 2;
    lines.push(`    #2 ${n} = 8'd${int(256)};`);
  }
  const finalWait = Math.max(2, endTime - t);
  endTime = t + finalWait;
  lines.push(`    #${finalWait} $finish;`);
  lines.push(`  end`);
  lines.push(`endmodule`);

  const signals = [
    ...(ENUM_FSM ? ['d0.st'] : []),
    ...(COMB_RB ? ['d0.rb'] : []),
    ...regs.map((r) => `d0.${r.name}`),
    ...wires.map((w) => `d0.${w.name}`),
    ...inputs.map((n) => `d0.${n}`),
  ];
  return { seed, source: lines.join('\n'), signals, endTime, ...(SV ? { sv: true } : {}) };
}
