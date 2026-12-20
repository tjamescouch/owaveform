/*
 * Parameter & constant-expression differential fuzzer (D24, Phase 0).
 *
 * Generates chains of 3 to 6 parameters (parameter and localparam, ranged
 * and unranged, signed and unsigned) over literals straddling 2^30, 2^31,
 * and 2^32, sized widths [1, 4, 8, 16, 32, 33, 40, 64], and all supported
 * constant operators including $signed and $unsigned.
 *
 * Each parameter is checked directly via %b and %0d and exercised in:
 *   1. a generate-if condition,
 *   2. a signal range expression,
 *   3. module instance overrides (into both unranged and ranged children),
 *   4. 64-bit unsigned and signed wire assignments.
 *
 * Failing specs automatically minimize to the shortest failing parameter
 * prefix and minimal consumer set against `iverilog -g2005-sv`.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '@owaveform/grammar';
import { elaborate, simulate } from '@owaveform/kernel';
import { mulberry32 } from './gen.js';

export const PARAM_SIZED_WIDTHS = [1, 4, 8, 16, 32, 33, 40, 64] as const;

export interface ParamDeclSpec {
  name: string;
  kind: 'parameter' | 'localparam';
  signed: boolean;
  /** null = unranged; otherwise width in PARAM_SIZED_WIDTHS with lowest index lo */
  width: number | null;
  lo: number;
  expr: string;
  /** override expression used when testing instance overrides from this param */
  ovExpr: string;
  ovChildWidth: number;
  ovChildSigned: boolean;
}

export interface ParamCaseSpec {
  seed: number;
  params: ParamDeclSpec[];
  useGen: boolean;
  useRange: boolean;
  useOverride: boolean;
  useWire64: boolean;
}

export interface ParamDiff {
  seed: number;
  line: number;
  label: string;
  ours: string;
  icarus: string;
  source: string;
}

const INTERESTING_DECIMALS = [
  '0',
  '1',
  '2',
  '3',
  '5',
  '7',
  '15',
  '16',
  '31',
  '32',
  '33',
  '35',
  '40',
  '63',
  '64',
  '100',
  '200',
  '255',
  '1000',
  '5000',
  '65535',
  '100000',
  '1000000',
  '1073741823', // 2^30 - 1
  '1073741824', // 2^30 (32 bits with zero sign bit -> LOSSLESS threshold)
  '1278332734',
  '1500000000',
  '2147483647', // 2^31 - 1
  '2147483648', // 2^31
  '3000000000',
  '4294967295', // 2^32 - 1
  '4294967296', // 2^32
  '5000000000',
  '8589934592', // 2^33
  '1099511627775', // 2^40 - 1
];

const SHIFT_COUNTS = [0, 1, 2, 3, 4, 7, 8, 15, 16, 24, 31, 32, 33, 35, 39, 40, 48, 63, 64];

export function generateParamSpec(
  seed: number,
  opts: {
    consumers?: boolean;
    chainLen?: number;
  } = {},
): ParamCaseSpec {
  const rnd = mulberry32(seed || 1);
  const int = (n: number): number => Math.floor(rnd() * n);
  const pick = <T>(a: readonly T[]): T => a[int(a.length)];

  const randHex = (nibbles: number): string => {
    let s = '';
    for (let i = 0; i < nibbles; i++) s += int(16).toString(16);
    return s.replace(/^0+(?=.)/, '') || '0';
  };

  const sizedLiteral = (nonZero = false): string => {
    const w = pick(PARAM_SIZED_WIDTHS);
    const s = rnd() < 0.4 ? 's' : '';
    if (w === 1) return nonZero ? `1'${s}b1` : `1'${s}b${int(2)}`;
    if (rnd() < 0.45) {
      const nibs = Math.ceil(w / 4);
      let h = randHex(nibs);
      if (nonZero && /^0+$/.test(h)) h = '1';
      // Often set the top bit to exercise sign/zero extension
      if (rnd() < 0.4) {
        const topBits = w % 4 === 0 ? 4 : w % 4;
        const topDigit = (1 << (topBits - 1)) | int(1 << (topBits - 1));
        h = topDigit.toString(16) + (nibs > 1 ? randHex(nibs - 1).padStart(nibs - 1, '0') : '');
      }
      return `${w}'${s}h${h}`;
    }
    const maxBit = Math.min(w, 30);
    const v = (nonZero ? 1 : 0) + int(Math.max(1, 2 ** maxBit - (nonZero ? 1 : 0)));
    return `${w}'${s}d${v}`;
  };

  const unsizedLiteral = (nonZero = false): string => {
    const r = rnd();
    if (r < 0.15) {
      // Unsized based literal ('h..., 'sh..., 'd...)
      const s = rnd() < 0.4 ? 's' : '';
      if (rnd() < 0.6) {
        const h = pick(['1', 'f', 'ff', '80000000', 'ffffffff', '100000000', randHex(1 + int(10))]);
        return `'${s}h${nonZero && /^0+$/.test(h) ? '1' : h}`;
      }
      const d = pick(['5', '255', '100000', '2147483648', '3000000000']);
      return `'${s}d${d}`;
    }
    if (r < 0.75) {
      const d = pick(INTERESTING_DECIMALS);
      return nonZero && d === '0' ? '1' : d;
    }
    // Random decimal across small, medium, and >2^31 ranges
    const tier = int(4);
    if (tier === 0) return String((nonZero ? 1 : 0) + int(1000));
    if (tier === 1) return String(1 + int(1_000_000));
    if (tier === 2) return String(0x40000000 + int(0x7fffffff));
    const hi = BigInt(1 + int(1024));
    const lo = BigInt(int(0x100000000));
    return ((hi << 32n) | lo).toString(10);
  };

  const leaf = (avail: ParamDeclSpec[], nonZero = false): string => {
    if (avail.length > 0 && rnd() < 0.55) {
      const p = pick(avail);
      if (!nonZero) return p.name;
      const fallback = p.width === null ? '1' : `${p.width}'${p.signed ? 's' : ''}d1`;
      return `(${p.name} ? ${p.name} : ${fallback})`;
    }
    return rnd() < 0.5 ? unsizedLiteral(nonZero) : sizedLiteral(nonZero);
  };

  const shiftCount = (avail: ParamDeclSpec[]): string => {
    const k = rnd();
    if (k < 0.65) {
      const c = pick(SHIFT_COUNTS);
      return rnd() < 0.7 ? String(c) : `8'd${c}`;
    }
    if (k < 0.8) return `(4'd15 + 4'd${1 + int(3)})`;
    const narrowAvail = avail.filter((p) => p.width !== null && p.width <= 32);
    if (narrowAvail.length > 0) {
      const p = pick(narrowAvail);
      return `(${p.name} & 6'd63)`;
    }
    return String(pick(SHIFT_COUNTS));
  };

  const expr = (depth: number, avail: ParamDeclSpec[], allowConcat = true): string => {
    if (depth <= 0) return leaf(avail, false);
    const sub = (ac = allowConcat): string => expr(depth - 1 - int(2), avail, ac);
    switch (int(13)) {
      case 0:
      case 1:
        return `(${sub()} ${pick(['+', '-'])} ${sub()})`;
      case 2: {
        // Avoid nested multi-hundred-bit products exceeding simulator bit caps
        const a = leaf(avail, false);
        const b = depth > 1 && rnd() < 0.5 ? expr(1, avail, false) : leaf(avail, false);
        return `(${a} * ${b})`;
      }
      case 3: {
        const op = pick(['/', '%']);
        const den =
          rnd() < 0.6 ? leaf(avail, true) : rnd() < 0.5 ? unsizedLiteral(true) : sizedLiteral(true);
        return `(${sub()} ${op} ${den})`;
      }
      case 4:
        return `(${sub()} ${pick(['&', '|', '^', '~^'])} ${sub()})`;
      case 5:
        return `(${pick(['~', '-'])}${sub()})`;
      case 6:
        return `(${pick(['!', '&', '|', '^', '~&', '~|', '~^'])}${sub()})`;
      case 7:
        return `(${sub()} ${pick(['<<', '<<<', '>>', '>>>'])} ${shiftCount(avail)})`;
      case 8:
        return `(${sub()} ${pick(['==', '!=', '===', '!==', '<', '>', '<=', '>='])} ${sub()})`;
      case 9:
        return `(${sub()} ${pick(['&&', '||'])} ${sub()})`;
      case 10:
        return `(${expr(0, avail, false)} ? ${sub()} : ${sub()})`;
      case 11:
        return `$${pick(['signed', 'unsigned'])}(${sub()})`;
      default: {
        if (!allowConcat) return `(${sub(false)} + ${leaf(avail, false)})`;
        // IEEE 1364 §5.1.14: concatenation operands must be sized (never unsized literals or unsized parameters)
        const sizedAvail = avail.filter((p) => p.width !== null);
        const catElem = (): string =>
          sizedAvail.length > 0 && rnd() < 0.55 ? pick(sizedAvail).name : sizedLiteral(false);
        if (rnd() < 0.4) {
          return `{${1 + int(3)}{${catElem()}}}`;
        }
        return `{${catElem()}, ${catElem()}}`;
      }
    }
  };

  const count = opts.chainLen ?? 3 + int(4); // 3..6 chained parameters
  const params: ParamDeclSpec[] = [];
  for (let i = 0; i < count; i++) {
    const ranged = rnd() < 0.42;
    const width = ranged ? pick(PARAM_SIZED_WIDTHS) : null;
    const signed = rnd() < (ranged ? 0.45 : 0.25);
    const lo = ranged && rnd() < 0.2 ? pick([1, 4, -2]) : 0;
    const kind: 'parameter' | 'localparam' = rnd() < 0.5 ? 'parameter' : 'localparam';
    const e = expr(1 + int(3), params);
    const name = `P${i}`;
    const ovPool = [
      ...params,
      {
        name,
        kind,
        signed,
        width,
        lo,
        expr: e,
        ovExpr: name,
        ovChildWidth: 16,
        ovChildSigned: false,
      },
    ];
    const ovExpr = rnd() < 0.5 ? name : expr(1, ovPool, false);
    params.push({
      name,
      kind,
      signed,
      width,
      lo,
      expr: e,
      ovExpr,
      ovChildWidth: pick([8, 16, 32, 40, 64]),
      ovChildSigned: rnd() < 0.4,
    });
  }

  const useAll = opts.consumers !== false;
  return {
    seed,
    params,
    useGen: useAll,
    useRange: useAll,
    useOverride: useAll,
    useWire64: useAll,
  };
}

export function renderParamCase(spec: ParamCaseSpec, modName = 'tb'): string {
  const lines: string[] = [];

  if (spec.useOverride) {
    lines.push(
      `module ${modName}_cu #(parameter Q = 0) (output [63:0] y, output signed [63:0] yh);`,
      `  localparam H = Q / 2;`,
      `  assign y = Q;`,
      `  assign yh = H;`,
      `endmodule`,
    );
    const seenChildShapes = new Set<string>();
    for (const p of spec.params) {
      const key = `${p.ovChildSigned ? 's' : 'u'}${p.ovChildWidth}`;
      if (seenChildShapes.has(key)) continue;
      seenChildShapes.add(key);
      lines.push(
        `module ${modName}_cr_${key} #(parameter ${p.ovChildSigned ? 'signed ' : ''}[${p.ovChildWidth - 1}:0] Q = 0) (output [63:0] y);`,
        `  assign y = Q;`,
        `endmodule`,
      );
    }
  }

  lines.push(`module ${modName};`);
  for (const p of spec.params) {
    const sgn = p.signed ? 'signed ' : '';
    const rng = p.width !== null ? `[${p.lo + p.width - 1}:${p.lo}] ` : '';
    lines.push(`  ${p.kind} ${sgn}${rng}${p.name} = ${p.expr};`);
  }

  if (spec.useGen) {
    lines.push(`  wire [${spec.params.length - 1}:0] g_hit;`);
    lines.push(`  generate`);
    spec.params.forEach((p, i) => {
      // Use `!= 0` on random multi-word chains because Icarus truncates bare >63-bit
      // generate-if conditions (`verinum::as_long() truncated N bits to 63`); bare 40-bit
      // `if (P)` is covered directly by WRONG_TODAY_TABLE's `genif-40b-high-bit`.
      lines.push(
        `    if (${p.name} != 0) begin : gb_${i}`,
        `      assign g_hit[${i}] = 1'b1;`,
        `    end else begin : gb_${i}`,
        `      assign g_hit[${i}] = 1'b0;`,
        `    end`,
      );
    });
    lines.push(`  endgenerate`);
  }

  if (spec.useRange) {
    spec.params.forEach((p, i) => {
      lines.push(
        `  wire [((${p.name} != 0) ? 2 : 1) + (((${p.name} >> 32) != 0) ? 4 : 0):0] sr_${i} = ~0;`,
      );
    });
  }

  if (spec.useOverride) {
    spec.params.forEach((p, i) => {
      const key = `${p.ovChildSigned ? 's' : 'u'}${p.ovChildWidth}`;
      lines.push(
        `  wire [63:0] ovu_${i};`,
        `  wire signed [63:0] ovh_${i};`,
        `  wire [63:0] ovr_${i};`,
        `  ${modName}_cu #(.Q(${p.ovExpr})) u_cu_${i}(.y(ovu_${i}), .yh(ovh_${i}));`,
        `  ${modName}_cr_${key} #(.Q(${p.ovExpr})) u_cr_${i}(.y(ovr_${i}));`,
      );
    });
  }

  if (spec.useWire64) {
    spec.params.forEach((p, i) => {
      lines.push(`  wire [63:0] wu_${i} = ${p.name};`);
      lines.push(`  wire signed [63:0] ws_${i} = ${p.name};`);
    });
  }

  lines.push(`  initial begin`, `    #1;`);
  for (const p of spec.params) {
    lines.push(`    $display("${p.name} b=%b d=%0d", ${p.name}, ${p.name});`);
  }
  if (spec.useGen) {
    lines.push(`    $display("GEN b=%b", g_hit);`);
  }
  if (spec.useRange) {
    spec.params.forEach((_, i) => {
      lines.push(`    $display("RNG_${i} b=%b d=%0d", sr_${i}, sr_${i});`);
    });
  }
  if (spec.useOverride) {
    spec.params.forEach((_, i) => {
      lines.push(`    $display("OV_${i} u=%0d h=%0d r=%0d", ovu_${i}, ovh_${i}, ovr_${i});`);
    });
  }
  if (spec.useWire64) {
    spec.params.forEach((_, i) => {
      lines.push(`    $display("W64_${i} u=%b/%0d s=%0d", wu_${i}, wu_${i}, ws_${i});`);
    });
  }
  lines.push(`    $finish;`, `  end`, `endmodule`);
  return lines.join('\n');
}

export function runIcarusLines(source: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'owaveform-pfuzz-'));
  try {
    const vPath = join(dir, 'tb.v');
    const outPath = join(dir, 'tb.vvp');
    writeFileSync(vPath, source);
    execFileSync('iverilog', ['-g2005-sv', '-o', outPath, vPath], { stdio: 'pipe' });
    const stdout = execFileSync('vvp', [outPath], { stdio: 'pipe' }).toString();
    return stdout
      .split('\n')
      .filter(
        (l) => l.length > 0 && !/^(VCD info|WARNING)/.test(l) && !l.includes('$finish called'),
      );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runOursLines(source: string, interpret = false): string[] {
  try {
    const sim = simulate(elaborate(parse(source)), { maxTime: 100_000, interpret });
    if (!sim.finished) return ['ERR: did not $finish'];
    return sim.output.flatMap((l) => l.split('\n')).filter((l) => l.length > 0);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return [`ERR: ${msg}`];
  }
}

export function runParamSpec(seedOrSpec: number | ParamCaseSpec): ParamDiff | null {
  const spec = typeof seedOrSpec === 'number' ? generateParamSpec(seedOrSpec) : seedOrSpec;
  const source = renderParamCase(spec);
  const want = runIcarusLines(source);
  for (const interpret of [false, true]) {
    const got = runOursLines(source, interpret);
    const len = Math.max(want.length, got.length);
    for (let i = 0; i < len; i++) {
      if (got[i] !== want[i]) {
        const label = (want[i] ?? got[i] ?? '').split(' ')[0] ?? `line_${i}`;
        return {
          seed: spec.seed,
          line: i,
          label,
          ours: got[i] ?? '<missing>',
          icarus: want[i] ?? '<missing>',
          source,
        };
      }
    }
  }
  return null;
}

/**
 * Minimize a failing ParamCaseSpec to the shortest prefix of the parameter
 * chain (and minimal set of downstream consumers) that still disagrees with
 * Icarus (`iverilog -g2005-sv`).
 */
export function minimizeParamCase(
  spec: ParamCaseSpec,
  fails: (candidate: ParamCaseSpec) => boolean = (c) => runParamSpec(c) !== null,
): ParamCaseSpec {
  let cur: ParamCaseSpec = { ...spec, params: [...spec.params] };

  // 1. Shrink to shortest failing prefix P0 .. Pm
  for (let len = 1; len < cur.params.length; len++) {
    const prefix = { ...cur, params: cur.params.slice(0, len) };
    if (fails(prefix)) {
      cur = prefix;
      break;
    }
  }

  // 2. Drop downstream consumers that are not needed to witness the failure
  for (const key of ['useWire64', 'useOverride', 'useRange', 'useGen'] as const) {
    if (!cur[key]) continue;
    const stripped = { ...cur, [key]: false };
    if (fails(stripped)) cur = stripped;
  }

  return cur;
}

/**
 * The seven benchmark cases from the remediation plan's "Cases that are wrong
 * today" table, held directly against `iverilog -g2005-sv`.
 */
export const WRONG_TODAY_TABLE: { id: string; desc: string; source: string }[] = [
  {
    id: 'sized-40b-hex',
    desc: "localparam P = 40'h1d79e1d9f5;",
    source: `module tb;
  localparam P = 40'h1d79e1d9f5;
  initial begin $display("%b %0d", P, P); $finish; end
endmodule`,
  },
  {
    id: 'shift-left-35',
    desc: 'localparam P = 1<<35;',
    source: `module tb;
  localparam P = 1<<35;
  initial begin $display("%b %0d", P, P); $finish; end
endmodule`,
  },
  {
    id: 'mhz-product-div',
    desc: 'localparam MHZ = 1000000; localparam HZ = 5000*MHZ;, then HZ/1000',
    source: `module tb;
  localparam MHZ = 1000000;
  localparam HZ = 5000*MHZ;
  initial begin $display("%0d", HZ/1000); $finish; end
endmodule`,
  },
  {
    id: 'unranged-square-100k',
    desc: 'localparam A = 100000; localparam P = A*A;',
    source: `module tb;
  localparam A = 100000;
  localparam P = A*A;
  initial begin $display("%b %0d", P, P); $finish; end
endmodule`,
  },
  {
    id: 'genif-40b-high-bit',
    desc: "localparam P = 40'h100000000; generate if (P)",
    source: `module tb;
  localparam P = 40'h100000000;
  generate
    if (P) begin : g initial begin $display("then"); $finish; end end
    else   begin : g initial begin $display("else"); $finish; end end
  endgenerate
endmodule`,
  },
  {
    id: 'F157-derived-half-times-2',
    desc: 'F157: F = 3000000000; H = F/2;, then H*2',
    source: `module tb;
  localparam F = 3000000000;
  localparam H = F/2;
  initial begin $display("%0d", H*2); $finish; end
endmodule`,
  },
  {
    id: 'F159-signed-40b-cast',
    desc: "F159: localparam signed [39:0] T = $signed(40'hff00000000);",
    source: `module tb;
  localparam signed [39:0] T = $signed(40'hff00000000);
  initial begin $display("%b %0d", T, T); $finish; end
endmodule`,
  },
];
