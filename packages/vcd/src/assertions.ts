/*
 * SVA-Inspired Clocked Temporal Assertion & Cover Property Checker over VCDs.
 *
 * Evaluates declarative temporal properties at active clock edges (defaulting
 * to IEEE 1800 Preponed `pre-edge` sampling) with zero dynamic code generation
 * (`eval` / `new Function` are never used).
 *
 * Supported temporal forms:
 *   - `[name:] [always] <expr>`
 *   - `[name:] never <expr>`
 *   - `[name:] <antecedent> |-> <consequent>`   (overlapping implication)
 *   - `[name:] <antecedent> |=> <consequent>`   (non-overlapping next-cycle implication)
 *   - `[name:] cover <formula>`                 (coverage property, minHits >= 1)
 *
 * Supported `<consequent>` operators:
 *   - `<expr>`
 *   - `##N <expr>`
 *   - `##[M:N] <expr>` and `##[M:$] <expr>`
 *   - `<expr> [*N]` and `<expr> [*M:N]`
 *   - `<holdExpr> until <doneExpr>` and `<holdExpr> until_with <doneExpr>`
 *
 * Supported expression functions & operators:
 *   - `$rose(e)`, `$fell(e)`, `$stable(e)`, `$changed(e)`, `$past(e[, k])`
 *   - `$isunknown(e)`, `$onehot(e)`, `$onehot0(e)`, `$countones(e)`
 *   - `&&`, `||`, `!`, `~`, `&`, `|`, `^`, `+`, `-`, `*`, `/`, `%`, `<<`, `>>`
 *   - `==`, `!=`, `===`, `!==`, `==?`, `!=?`, `<`, `<=`, `>`, `>=`
 *   - Signal bit/part slices `sig[bit]`, `sig[msb:lsb]` and 4-state Verilog literals
 */
import {
  bit4At,
  extractClockEdges,
  format4StateBits,
  format4StateHex,
  parse4StatePattern,
  resolveVcdSignalPath,
  sampleVcd4State,
  slice4State,
  widthMask,
  type Bit4,
  type ClockEdgeKind,
  type FourStatePattern,
  type FourStateVec,
} from './four-state.js';
import { parseVcd, type VcdDoc } from './reader.js';

export type AssertionKind = 'assert' | 'cover';

export interface VcdAssertionRuleInput {
  name?: string;
  formula: string;
  kind?: AssertionKind;
  minHits?: number;
}

export interface VcdAssertionOptions {
  /** Clock signal path or unique suffix. */
  clock: string;
  /** Active clock edge (default `'posedge'`). */
  edge?: ClockEdgeKind;
  /**
   * Sampling phase relative to each clock edge (default `'pre-edge'`,
   * matching the IEEE 1800 SVA Preponed region).
   */
  samplePhase?: 'pre-edge' | 'post-edge';
  /**
   * Optional reset disable expression (e.g. `'rst == 1'` or `'!rst_n'`),
   * equivalent to SVA `disable iff (...)`.
   */
  reset?: string;
  /** Optional scope prefix for resolving relative signal names. */
  scopePrefix?: string;
  /** First clock cycle index to evaluate (default `0`). */
  startCycle?: number;
  /** Maximum number of clock cycles to evaluate. */
  maxCycles?: number;
  /** Fail `assert` implications whose antecedent never triggered (`triggerCount === 0`). */
  failOnVacuous?: boolean;
  /** Allow obligations extending past the final VCD clock edge to pass weakly (default `false`). */
  weakEnd?: boolean;
  /** Maximum failure records kept per rule (default `16`). */
  maxFailuresPerRule?: number;
}

export interface VcdAssertionFailure {
  triggerCycle: number;
  triggerTime: number;
  failCycle: number;
  failTime: number;
  reason: string;
  /** Sampled `bits (hex)` of referenced signals at `triggerCycle` and `failCycle`. */
  witness: Record<string, { atTrigger: string; atFail: string }>;
}

export interface VcdAssertionResult {
  name: string;
  kind: AssertionKind;
  formula: string;
  passed: boolean;
  evaluatedCycles: number;
  triggerCount: number;
  passCount: number;
  failCount: number;
  vacuous: boolean;
  failures: VcdAssertionFailure[];
}

export interface VcdAssertionReport {
  ok: boolean;
  clock: string;
  edge: ClockEdgeKind;
  samplePhase: 'pre-edge' | 'post-edge';
  totalCycles: number;
  results: VcdAssertionResult[];
}

/* ---------- Expression AST ---------- */

type ExprNode =
  | { kind: 'sig'; raw: string; slice?: { msb: number; lsb: number } }
  | { kind: 'lit'; pat: FourStatePattern; unsized: boolean }
  | { kind: 'unary'; op: '!' | '~' | '-'; arg: ExprNode }
  | { kind: 'binary'; op: string; left: ExprNode; right: ExprNode }
  | { kind: 'call'; fn: string; arg: ExprNode; steps?: number };

type ConsequentNode =
  | { kind: 'now'; expr: ExprNode }
  | { kind: 'delay'; min: number; max: number | 'inf'; expr: ExprNode }
  | { kind: 'repeat'; min: number; max: number; expr: ExprNode }
  | { kind: 'until'; inclusive: boolean; hold: ExprNode; done: ExprNode };

interface ParsedRule {
  name: string;
  kind: AssertionKind;
  formula: string;
  minHits: number;
  body:
    | { form: 'always'; expr: ExprNode }
    | { form: 'never'; expr: ExprNode }
    | { form: 'implication'; op: '|->' | '|=>'; antecedent: ExprNode; consequent: ConsequentNode }
    | { form: 'sequence'; consequent: ConsequentNode };
}

interface Token {
  type: 'id' | 'lit' | 'sys' | 'op' | 'punct' | 'eof';
  value: string;
  pos: number;
}

const MULTI_OPS = [
  '|->',
  '|=>',
  '===',
  '!==',
  '==?',
  '!=?',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '<<',
  '>>',
  '##',
  '[*',
];

function tokenizeExpr(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    let matchedOp = '';
    for (const op of MULTI_OPS) {
      if (input.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push({ type: 'op', value: matchedOp, pos: i });
      i += matchedOp.length;
      continue;
    }
    if ('()[]{}:,'.includes(ch)) {
      tokens.push({ type: 'punct', value: ch, pos: i });
      i++;
      continue;
    }
    if ('!~+-*/%&|^<>=$'.includes(ch)) {
      if (ch === '$' && i + 1 < input.length && /[A-Za-z_]/.test(input[i + 1])) {
        let j = i + 1;
        while (j < input.length && /[A-Za-z0-9_]/.test(input[j])) j++;
        tokens.push({ type: 'sys', value: input.slice(i, j), pos: i });
        i = j;
        continue;
      }
      tokens.push({ type: 'op', value: ch, pos: i });
      i++;
      continue;
    }
    if (ch === "'" || /[0-9]/.test(ch)) {
      let j = i;
      while (j < input.length && /[0-9a-fA-FxXzZ?_'bBhHoOdDsS]/.test(input[j])) j++;
      tokens.push({ type: 'lit', value: input.slice(i, j), pos: i });
      i = j;
      continue;
    }
    if (/[A-Za-z_\\]/.test(ch)) {
      let j = i;
      while (j < input.length && /[A-Za-z0-9_$.\\/]/.test(input[j])) j++;
      tokens.push({ type: 'id', value: input.slice(i, j), pos: i });
      i = j;
      continue;
    }
    throw new Error(`unexpected character "${ch}" at position ${i} in "${input}"`);
  }
  tokens.push({ type: 'eof', value: '', pos: input.length });
  return tokens;
}

class RuleParser {
  private idx = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly src: string,
  ) {}

  peek(offset = 0): Token {
    return this.tokens[Math.min(this.idx + offset, this.tokens.length - 1)];
  }

  next(): Token {
    const t = this.peek();
    if (t.type !== 'eof') this.idx++;
    return t;
  }

  expect(type: Token['type'], value?: string): Token {
    const t = this.next();
    if (t.type !== type || (value !== undefined && t.value !== value)) {
      throw new Error(
        `expected ${value ?? type} but got "${t.value || 'EOF'}" at position ${t.pos} in "${this.src}"`,
      );
    }
    return t;
  }

  parseTopBody(defaultKind: AssertionKind): {
    kind: AssertionKind;
    body: ParsedRule['body'];
  } {
    let kind = defaultKind;
    if (this.peek().type === 'id' && this.peek().value === 'cover') {
      this.next();
      kind = 'cover';
    }
    if (this.peek().type === 'id' && this.peek().value === 'always') {
      this.next();
      const expr = this.parseOr();
      this.expect('eof');
      return { kind, body: { form: 'always', expr } };
    }
    if (this.peek().type === 'id' && this.peek().value === 'never') {
      this.next();
      const expr = this.parseOr();
      this.expect('eof');
      return { kind, body: { form: 'never', expr } };
    }
    if (this.peek().type === 'op' && this.peek().value === '##') {
      const consequent = this.parseConsequent();
      this.expect('eof');
      return { kind, body: { form: 'sequence', consequent } };
    }

    const first = this.parseOr();
    const nxt = this.peek();
    if (nxt.type === 'op' && (nxt.value === '|->' || nxt.value === '|=>')) {
      const op = this.next().value as '|->' | '|=>';
      const consequent = this.parseConsequent();
      this.expect('eof');
      return {
        kind,
        body: { form: 'implication', op, antecedent: first, consequent },
      };
    }
    if (
      (nxt.type === 'op' && nxt.value === '[*') ||
      (nxt.type === 'id' && (nxt.value === 'until' || nxt.value === 'until_with'))
    ) {
      const consequent = this.finishConsequentAfterExpr(first);
      this.expect('eof');
      return { kind, body: { form: 'sequence', consequent } };
    }
    this.expect('eof');
    return { kind, body: { form: 'always', expr: first } };
  }

  private parseConsequent(): ConsequentNode {
    if (this.peek().type === 'op' && this.peek().value === '##') {
      this.next();
      if (this.peek().type === 'punct' && this.peek().value === '[') {
        this.next();
        const minTok = this.expect('lit');
        const min = parseInt(minTok.value, 10);
        this.expect('punct', ':');
        let max: number | 'inf';
        if (this.peek().type === 'op' && this.peek().value === '$') {
          this.next();
          max = 'inf';
        } else {
          max = parseInt(this.expect('lit').value, 10);
        }
        this.expect('punct', ']');
        if (
          !Number.isFinite(min) ||
          min < 0 ||
          (max !== 'inf' && (!Number.isFinite(max) || max < min))
        ) {
          throw new Error(`invalid ##[${min}:${String(max)}] delay range in "${this.src}"`);
        }
        const expr = this.parseOr();
        return { kind: 'delay', min, max, expr };
      }
      const d = parseInt(this.expect('lit').value, 10);
      if (!Number.isFinite(d) || d < 0) {
        throw new Error(`invalid ## delay in "${this.src}"`);
      }
      const expr = this.parseOr();
      return { kind: 'delay', min: d, max: d, expr };
    }

    const expr = this.parseOr();
    return this.finishConsequentAfterExpr(expr);
  }

  private finishConsequentAfterExpr(expr: ExprNode): ConsequentNode {
    if (this.peek().type === 'op' && this.peek().value === '[*') {
      this.next();
      const min = parseInt(this.expect('lit').value, 10);
      let max = min;
      if (this.peek().type === 'punct' && this.peek().value === ':') {
        this.next();
        max = parseInt(this.expect('lit').value, 10);
      }
      this.expect('punct', ']');
      if (!Number.isFinite(min) || min < 1 || !Number.isFinite(max) || max < min) {
        throw new Error(`invalid [*${min}:${max}] repetition in "${this.src}"`);
      }
      return { kind: 'repeat', min, max, expr };
    }
    if (
      this.peek().type === 'id' &&
      (this.peek().value === 'until' || this.peek().value === 'until_with')
    ) {
      const kw = this.next().value;
      const done = this.parseOr();
      return { kind: 'until', inclusive: kw === 'until_with', hold: expr, done };
    }
    return { kind: 'now', expr };
  }

  private parseOr(): ExprNode {
    let left = this.parseAnd();
    while (this.peek().type === 'op' && this.peek().value === '||') {
      this.next();
      left = { kind: 'binary', op: '||', left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): ExprNode {
    let left = this.parseBitOr();
    while (this.peek().type === 'op' && this.peek().value === '&&') {
      this.next();
      left = { kind: 'binary', op: '&&', left, right: this.parseBitOr() };
    }
    return left;
  }

  private parseBitOr(): ExprNode {
    let left = this.parseBitXor();
    while (this.peek().type === 'op' && this.peek().value === '|') {
      this.next();
      left = { kind: 'binary', op: '|', left, right: this.parseBitXor() };
    }
    return left;
  }

  private parseBitXor(): ExprNode {
    let left = this.parseBitAnd();
    while (this.peek().type === 'op' && this.peek().value === '^') {
      this.next();
      left = { kind: 'binary', op: '^', left, right: this.parseBitAnd() };
    }
    return left;
  }

  private parseBitAnd(): ExprNode {
    let left = this.parseEq();
    while (this.peek().type === 'op' && this.peek().value === '&') {
      this.next();
      left = { kind: 'binary', op: '&', left, right: this.parseEq() };
    }
    return left;
  }

  private parseEq(): ExprNode {
    let left = this.parseRel();
    while (
      this.peek().type === 'op' &&
      ['==', '!=', '===', '!==', '==?', '!=?'].includes(this.peek().value)
    ) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseRel() };
    }
    return left;
  }

  private parseRel(): ExprNode {
    let left = this.parseShift();
    while (this.peek().type === 'op' && ['<', '<=', '>', '>='].includes(this.peek().value)) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseShift() };
    }
    return left;
  }

  private parseShift(): ExprNode {
    let left = this.parseAdd();
    while (
      this.peek().type === 'op' &&
      (this.peek().value === '<<' || this.peek().value === '>>')
    ) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseAdd() };
    }
    return left;
  }

  private parseAdd(): ExprNode {
    let left = this.parseMul();
    while (this.peek().type === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseMul() };
    }
    return left;
  }

  private parseMul(): ExprNode {
    let left = this.parseUnary();
    while (this.peek().type === 'op' && ['*', '/', '%'].includes(this.peek().value)) {
      const op = this.next().value;
      left = { kind: 'binary', op, left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): ExprNode {
    if (
      this.peek().type === 'op' &&
      (this.peek().value === '!' || this.peek().value === '~' || this.peek().value === '-')
    ) {
      const op = this.next().value as '!' | '~' | '-';
      return { kind: 'unary', op, arg: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExprNode {
    const t = this.peek();
    if (t.type === 'punct' && t.value === '(') {
      this.next();
      const inner = this.parseOr();
      this.expect('punct', ')');
      return inner;
    }
    if (t.type === 'sys') {
      const fn = this.next().value;
      this.expect('punct', '(');
      const arg = this.parseOr();
      let steps: number | undefined;
      if (fn === '$past' && this.peek().type === 'punct' && this.peek().value === ',') {
        this.next();
        steps = parseInt(this.expect('lit').value, 10);
        if (!Number.isFinite(steps) || steps < 1) {
          throw new Error(`$past step count must be >= 1 in "${this.src}"`);
        }
      }
      this.expect('punct', ')');
      return { kind: 'call', fn, arg, steps };
    }
    if (t.type === 'lit') {
      const raw = this.next().value;
      const unsized = !/^\d+'/.test(raw);
      return { kind: 'lit', pat: parse4StatePattern(raw, 32), unsized };
    }
    if (t.type === 'id') {
      const raw = this.next().value;
      if (this.peek().type === 'punct' && this.peek().value === '[') {
        this.next();
        const hi = parseInt(this.expect('lit').value, 10);
        let lo = hi;
        if (this.peek().type === 'punct' && this.peek().value === ':') {
          this.next();
          lo = parseInt(this.expect('lit').value, 10);
        }
        this.expect('punct', ']');
        return { kind: 'sig', raw, slice: { msb: hi, lsb: lo } };
      }
      return { kind: 'sig', raw };
    }
    throw new Error(`unexpected token "${t.value || 'EOF'}" at position ${t.pos} in "${this.src}"`);
  }
}

export function parseTemporalRule(input: string | VcdAssertionRuleInput, index = 0): ParsedRule {
  let rawFormula: string;
  let explicitName: string | undefined;
  let kind: AssertionKind = 'assert';
  let minHits = 1;

  if (typeof input === 'string') {
    const labelMatch = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s+(.+)$/.exec(input.trim());
    if (labelMatch && !['always', 'never', 'cover'].includes(labelMatch[1])) {
      explicitName = labelMatch[1];
      rawFormula = labelMatch[2].trim();
    } else {
      rawFormula = input.trim();
    }
  } else {
    explicitName = input.name;
    rawFormula = input.formula.trim();
    if (input.kind) kind = input.kind;
    if (input.minHits !== undefined) minHits = Math.max(1, input.minHits);
  }

  const parser = new RuleParser(tokenizeExpr(rawFormula), rawFormula);
  const parsed = parser.parseTopBody(kind);
  return {
    name: explicitName ?? `rule_${index + 1}`,
    kind: parsed.kind,
    formula: rawFormula,
    minHits,
    body: parsed.body,
  };
}

function collectExprSignals(node: ExprNode, out: Set<string>): void {
  if (node.kind === 'sig') out.add(node.raw);
  else if (node.kind === 'unary' || node.kind === 'call') collectExprSignals(node.arg, out);
  else if (node.kind === 'binary') {
    collectExprSignals(node.left, out);
    collectExprSignals(node.right, out);
  }
}

function collectRuleSignals(rule: ParsedRule): string[] {
  const s = new Set<string>();
  const b = rule.body;
  if (b.form === 'always' || b.form === 'never') {
    collectExprSignals(b.expr, s);
  } else if (b.form === 'implication') {
    collectExprSignals(b.antecedent, s);
    collectConseqSignals(b.consequent, s);
  } else {
    collectConseqSignals(b.consequent, s);
  }
  return [...s];
}

function collectConseqSignals(c: ConsequentNode, s: Set<string>): void {
  if (c.kind === 'until') {
    collectExprSignals(c.hold, s);
    collectExprSignals(c.done, s);
  } else {
    collectExprSignals(c.expr, s);
  }
}

type EvalValue = FourStatePattern & { unsized?: boolean };

const BOOL_TRUE: EvalValue = { width: 1, value: 1n, xmask: 0n, zmask: 0n, qmask: 0n };
const BOOL_FALSE: EvalValue = { width: 1, value: 0n, xmask: 0n, zmask: 0n, qmask: 0n };
const BOOL_X: EvalValue = { width: 1, value: 0n, xmask: 1n, zmask: 0n, qmask: 0n };

function truthOf(v: EvalValue): 'true' | 'false' | 'x' {
  if ((v.xmask | v.zmask) !== 0n) {
    // Wait: if any bit is a definite 1 (`v.value !== 0n`), reduction OR truthiness in Verilog is 1!
    if (v.value !== 0n) return 'true';
    return 'x';
  }
  return v.value !== 0n ? 'true' : 'false';
}

function alignWidth(a: EvalValue, b: EvalValue): [EvalValue, EvalValue, number] {
  const w = Math.max(
    a.unsized ? 1 : a.width,
    b.unsized ? 1 : b.width,
    a.unsized && b.unsized ? Math.max(a.width, b.width) : 1,
  );
  const mask = widthMask(w);
  const fit = (e: EvalValue): EvalValue => {
    if (e.unsized && e.width === 1 && (e.xmask !== 0n || e.zmask !== 0n || e.qmask !== 0n)) {
      return {
        width: w,
        value: 0n,
        xmask: e.xmask ? mask : 0n,
        zmask: e.zmask ? mask : 0n,
        qmask: e.qmask ? mask : 0n,
      };
    }
    return {
      width: w,
      value: e.value & mask,
      xmask: e.xmask & mask,
      zmask: e.zmask & mask,
      qmask: e.qmask & mask,
    };
  };
  return [fit(a), fit(b), w];
}

export function checkVcdAssertions(
  docInput: VcdDoc | string,
  rulesInput: readonly (string | VcdAssertionRuleInput)[],
  opts: VcdAssertionOptions,
): VcdAssertionReport {
  const doc = typeof docInput === 'string' ? parseVcd(docInput) : docInput;
  const edge: ClockEdgeKind = opts.edge ?? 'posedge';
  const samplePhase = opts.samplePhase ?? 'pre-edge';
  const strictlyBefore = samplePhase === 'pre-edge';
  const maxFailures = opts.maxFailuresPerRule ?? 16;

  const clkPath = resolveVcdSignalPath(doc, opts.clock, opts.scopePrefix);
  if (!clkPath) {
    throw new Error(`checkVcdAssertions: clock signal "${opts.clock}" not found`);
  }

  const allEdges = extractClockEdges(doc, clkPath, edge);
  const startCycle = Math.max(0, opts.startCycle ?? 0);
  const endEdgeIdx =
    opts.maxCycles !== undefined
      ? Math.min(allEdges.length, startCycle + Math.max(0, opts.maxCycles))
      : allEdges.length;
  const edges = allEdges.slice(startCycle, endEdgeIdx);

  const parsedRules = rulesInput.map((r, i) => parseTemporalRule(r, i));
  const resetExpr = opts.reset
    ? new RuleParser(tokenizeExpr(opts.reset), opts.reset).parseTopBody('assert').body
    : null;

  // Cache resolved signal paths and raise clear error on unknown signal names
  const sigCache = new Map<string, string>();
  const resolveSig = (raw: string): string => {
    const hit = sigCache.get(raw);
    if (hit) return hit;
    const p = resolveVcdSignalPath(doc, raw, opts.scopePrefix);
    if (!p) {
      throw new Error(`checkVcdAssertions: signal "${raw}" not found in VCD`);
    }
    sigCache.set(raw, p);
    return p;
  };

  for (const r of parsedRules) {
    for (const raw of collectRuleSignals(r)) resolveSig(raw);
  }
  if (resetExpr && (resetExpr.form === 'always' || resetExpr.form === 'never')) {
    const s = new Set<string>();
    collectExprSignals(resetExpr.expr, s);
    for (const raw of s) resolveSig(raw);
  }

  const sampleAtCycle = (path: string, c: number): FourStateVec => {
    if (c < 0) {
      if (edges.length === 0) return { width: 1, value: 0n, xmask: 1n, zmask: 0n };
      // Cycle -1: state before the first evaluated clock edge
      const t0 = strictlyBefore ? Math.max(0, edges[0] - 1) : edges[0];
      return sampleVcd4State(doc, path, t0, { strictlyBefore: true });
    }
    return sampleVcd4State(doc, path, edges[c], { strictlyBefore });
  };

  const evalExpr = (node: ExprNode, c: number): EvalValue => {
    switch (node.kind) {
      case 'lit':
        return { ...node.pat, unsized: node.unsized };
      case 'sig': {
        const p = resolveSig(node.raw);
        let vec = sampleAtCycle(p, c);
        if (node.slice) vec = slice4State(vec, node.slice.msb, node.slice.lsb);
        return { ...vec, qmask: 0n };
      }
      case 'unary': {
        const v = evalExpr(node.arg, c);
        if (node.op === '!') {
          const tr = truthOf(v);
          return tr === 'true' ? BOOL_FALSE : tr === 'false' ? BOOL_TRUE : BOOL_X;
        }
        const mask = widthMask(v.width);
        const unk = (v.xmask | v.zmask) & mask;
        if (node.op === '~') {
          return {
            width: v.width,
            value: ~v.value & ~unk & mask,
            xmask: unk,
            zmask: 0n,
            qmask: 0n,
          };
        }
        if (unk !== 0n) return { width: v.width, value: 0n, xmask: mask, zmask: 0n, qmask: 0n };
        return {
          width: v.width,
          value: -v.value & mask,
          xmask: 0n,
          zmask: 0n,
          qmask: 0n,
        };
      }
      case 'call': {
        const fn = node.fn;
        if (fn === '$past') {
          return evalExpr(node.arg, c - (node.steps ?? 1));
        }
        const cur = evalExpr(node.arg, c);
        if (fn === '$rose') {
          if (c === 0 && !strictlyBefore) return BOOL_FALSE;
          const prev = evalExpr(node.arg, c - 1);
          const bPrev: Bit4 = bit4At(prev, 0);
          const bCur: Bit4 = bit4At(cur, 0);
          return bPrev === '0' && bCur === '1' ? BOOL_TRUE : BOOL_FALSE;
        }
        if (fn === '$fell') {
          if (c === 0 && !strictlyBefore) return BOOL_FALSE;
          const prev = evalExpr(node.arg, c - 1);
          const bPrev: Bit4 = bit4At(prev, 0);
          const bCur: Bit4 = bit4At(cur, 0);
          return bPrev === '1' && bCur === '0' ? BOOL_TRUE : BOOL_FALSE;
        }
        if (fn === '$stable') {
          if (c === 0) return BOOL_TRUE;
          const prev = evalExpr(node.arg, c - 1);
          const same =
            cur.value === prev.value && cur.xmask === prev.xmask && cur.zmask === prev.zmask;
          return same ? BOOL_TRUE : BOOL_FALSE;
        }
        if (fn === '$changed') {
          if (c === 0) return BOOL_FALSE;
          const prev = evalExpr(node.arg, c - 1);
          const same =
            cur.value === prev.value && cur.xmask === prev.xmask && cur.zmask === prev.zmask;
          return same ? BOOL_FALSE : BOOL_TRUE;
        }
        if (fn === '$isunknown') {
          return (cur.xmask | cur.zmask) !== 0n ? BOOL_TRUE : BOOL_FALSE;
        }
        if (fn === '$countones') {
          let ones = 0n;
          let tmp = cur.value & ~(cur.xmask | cur.zmask);
          while (tmp !== 0n) {
            if ((tmp & 1n) !== 0n) ones++;
            tmp >>= 1n;
          }
          return { width: 32, value: ones, xmask: 0n, zmask: 0n, qmask: 0n };
        }
        if (fn === '$onehot' || fn === '$onehot0') {
          if ((cur.xmask | cur.zmask) !== 0n) return BOOL_FALSE;
          const v = cur.value;
          const zeroOrOne = (v & (v - 1n)) === 0n;
          if (fn === '$onehot0') return zeroOrOne ? BOOL_TRUE : BOOL_FALSE;
          return v !== 0n && zeroOrOne ? BOOL_TRUE : BOOL_FALSE;
        }
        throw new Error(`unsupported temporal assertion function: ${fn}`);
      }
      case 'binary': {
        if (node.op === '&&') {
          const lt = truthOf(evalExpr(node.left, c));
          if (lt === 'false') return BOOL_FALSE;
          const rt = truthOf(evalExpr(node.right, c));
          if (rt === 'false') return BOOL_FALSE;
          return lt === 'true' && rt === 'true' ? BOOL_TRUE : BOOL_X;
        }
        if (node.op === '||') {
          const lt = truthOf(evalExpr(node.left, c));
          if (lt === 'true') return BOOL_TRUE;
          const rt = truthOf(evalExpr(node.right, c));
          if (rt === 'true') return BOOL_TRUE;
          return lt === 'false' && rt === 'false' ? BOOL_FALSE : BOOL_X;
        }

        const rawL = evalExpr(node.left, c);
        const rawR = evalExpr(node.right, c);
        const [l, r, w] = alignWidth(rawL, rawR);
        const mask = widthMask(w);
        const lUnk = l.xmask | l.zmask;
        const rUnk = r.xmask | r.zmask;

        if (node.op === '===' || node.op === '!==') {
          const eq = l.value === r.value && l.xmask === r.xmask && l.zmask === r.zmask;
          return (node.op === '===' ? eq : !eq) ? BOOL_TRUE : BOOL_FALSE;
        }
        if (node.op === '==?' || node.op === '!=?') {
          const care = ~(r.xmask | r.zmask | r.qmask) & mask;
          const lCareUnk = lUnk & care;
          const defCare = care & ~lCareUnk;
          if ((l.value & defCare) !== (r.value & defCare)) {
            return node.op === '==?' ? BOOL_FALSE : BOOL_TRUE;
          }
          if (lCareUnk !== 0n) return BOOL_X;
          return node.op === '==?' ? BOOL_TRUE : BOOL_FALSE;
        }
        if (node.op === '==' || node.op === '!=') {
          const defBoth = ~(lUnk | rUnk) & mask;
          if ((l.value & defBoth) !== (r.value & defBoth)) {
            return node.op === '==' ? BOOL_FALSE : BOOL_TRUE;
          }
          if ((lUnk | rUnk) !== 0n) return BOOL_X;
          return node.op === '==' ? BOOL_TRUE : BOOL_FALSE;
        }
        if (node.op === '&') {
          const definite0 = (~l.value & ~lUnk) | (~r.value & ~rUnk);
          const xOut = (lUnk | rUnk) & ~definite0 & mask;
          const vOut = l.value & r.value & ~xOut & mask;
          return { width: w, value: vOut, xmask: xOut, zmask: 0n, qmask: 0n };
        }
        if (node.op === '|') {
          const definite1 = (l.value & ~lUnk) | (r.value & ~rUnk);
          const xOut = (lUnk | rUnk) & ~definite1 & mask;
          const vOut = definite1 & mask;
          return { width: w, value: vOut, xmask: xOut, zmask: 0n, qmask: 0n };
        }
        if (node.op === '^') {
          const xOut = (lUnk | rUnk) & mask;
          const vOut = (l.value ^ r.value) & ~xOut & mask;
          return { width: w, value: vOut, xmask: xOut, zmask: 0n, qmask: 0n };
        }

        if ((lUnk | rUnk) !== 0n) {
          const outW = ['<', '<=', '>', '>='].includes(node.op) ? 1 : w;
          return { width: outW, value: 0n, xmask: widthMask(outW), zmask: 0n, qmask: 0n };
        }

        if (node.op === '<') return l.value < r.value ? BOOL_TRUE : BOOL_FALSE;
        if (node.op === '<=') return l.value <= r.value ? BOOL_TRUE : BOOL_FALSE;
        if (node.op === '>') return l.value > r.value ? BOOL_TRUE : BOOL_FALSE;
        if (node.op === '>=') return l.value >= r.value ? BOOL_TRUE : BOOL_FALSE;
        if (node.op === '+') {
          return { width: w, value: (l.value + r.value) & mask, xmask: 0n, zmask: 0n, qmask: 0n };
        }
        if (node.op === '-') {
          return { width: w, value: (l.value - r.value) & mask, xmask: 0n, zmask: 0n, qmask: 0n };
        }
        if (node.op === '*') {
          return { width: w, value: (l.value * r.value) & mask, xmask: 0n, zmask: 0n, qmask: 0n };
        }
        if (node.op === '/') {
          const q = r.value === 0n ? 0n : (l.value / r.value) & mask;
          return { width: w, value: q, xmask: 0n, zmask: 0n, qmask: 0n };
        }
        if (node.op === '%') {
          const rem = r.value === 0n ? 0n : (l.value % r.value) & mask;
          return { width: w, value: rem, xmask: 0n, zmask: 0n, qmask: 0n };
        }
        if (node.op === '<<') {
          const sh = r.value > 4096n ? 4096n : r.value;
          return { width: w, value: (l.value << sh) & mask, xmask: 0n, zmask: 0n, qmask: 0n };
        }
        if (node.op === '>>') {
          const sh = r.value > 4096n ? 4096n : r.value;
          return { width: w, value: (l.value >> sh) & mask, xmask: 0n, zmask: 0n, qmask: 0n };
        }
        throw new Error(`unsupported operator: ${node.op}`);
      }
    }
  };

  const resetActive = new Array<boolean>(edges.length).fill(false);
  if (resetExpr && (resetExpr.form === 'always' || resetExpr.form === 'never')) {
    for (let c = 0; c < edges.length; c++) {
      const tr = truthOf(evalExpr(resetExpr.expr, c));
      resetActive[c] = resetExpr.form === 'never' ? tr === 'false' : tr === 'true';
    }
  }

  const buildWitness = (
    rawSignals: string[],
    trigC: number,
    failC: number,
  ): Record<string, { atTrigger: string; atFail: string }> => {
    const out: Record<string, { atTrigger: string; atFail: string }> = {};
    const fmt = (p: string, idx: number): string => {
      const clamped = Math.max(0, Math.min(edges.length - 1, idx));
      const s = sampleAtCycle(p, clamped);
      return `${format4StateBits(s)} (${format4StateHex(s)})`;
    };
    for (const raw of rawSignals) {
      const p = resolveSig(raw);
      out[raw] = { atTrigger: fmt(p, trigC), atFail: fmt(p, failC) };
    }
    return out;
  };

  const evalConsequent = (
    conseq: ConsequentNode,
    baseCycle: number,
  ): { status: 'pass' | 'disabled' | 'fail'; failCycle: number; reason: string } => {
    const n = edges.length;
    if (conseq.kind === 'now') {
      if (baseCycle >= n) {
        return opts.weakEnd
          ? { status: 'pass', failCycle: n - 1, reason: '' }
          : {
              status: 'fail',
              failCycle: Math.max(0, n - 1),
              reason: `trace ended before cycle ${startCycle + baseCycle}`,
            };
      }
      if (resetActive[baseCycle]) return { status: 'disabled', failCycle: baseCycle, reason: '' };
      const tr = truthOf(evalExpr(conseq.expr, baseCycle));
      return tr === 'true'
        ? { status: 'pass', failCycle: baseCycle, reason: '' }
        : {
            status: 'fail',
            failCycle: baseCycle,
            reason: `consequent evaluated to ${tr.toUpperCase()} at cycle ${startCycle + baseCycle}`,
          };
    }

    if (conseq.kind === 'delay') {
      const lo = baseCycle + conseq.min;
      const hi = conseq.max === 'inf' ? n - 1 : baseCycle + conseq.max;
      if (lo >= n) {
        return opts.weakEnd
          ? { status: 'pass', failCycle: Math.max(0, n - 1), reason: '' }
          : {
              status: 'fail',
              failCycle: Math.max(0, n - 1),
              reason: `trace ended before delay window [${startCycle + lo}..${conseq.max === 'inf' ? '$' : startCycle + hi}]`,
            };
      }
      // Check if reset disabled the obligation between baseCycle and hi
      const scanEnd = Math.min(hi, n - 1);
      for (let k = baseCycle; k < lo && k <= scanEnd; k++) {
        if (resetActive[k]) return { status: 'disabled', failCycle: k, reason: '' };
      }
      for (let k = lo; k <= scanEnd; k++) {
        if (resetActive[k]) return { status: 'disabled', failCycle: k, reason: '' };
        if (truthOf(evalExpr(conseq.expr, k)) === 'true') {
          return { status: 'pass', failCycle: k, reason: '' };
        }
      }
      if (hi >= n && conseq.max !== 'inf' && opts.weakEnd) {
        return { status: 'pass', failCycle: scanEnd, reason: '' };
      }
      return {
        status: 'fail',
        failCycle: scanEnd,
        reason: `consequent never held in cycle window [${startCycle + lo}..${conseq.max === 'inf' ? startCycle + scanEnd : startCycle + hi}]`,
      };
    }

    if (conseq.kind === 'repeat') {
      const endReq = baseCycle + conseq.min - 1;
      if (endReq >= n) {
        return opts.weakEnd
          ? { status: 'pass', failCycle: Math.max(0, n - 1), reason: '' }
          : {
              status: 'fail',
              failCycle: Math.max(0, n - 1),
              reason: `trace ended before ${conseq.min} consecutive repetitions completed`,
            };
      }
      for (let k = baseCycle; k <= endReq; k++) {
        if (resetActive[k]) return { status: 'disabled', failCycle: k, reason: '' };
        const tr = truthOf(evalExpr(conseq.expr, k));
        if (tr !== 'true') {
          return {
            status: 'fail',
            failCycle: k,
            reason: `repetition broke (${tr.toUpperCase()}) at cycle ${startCycle + k}`,
          };
        }
      }
      return { status: 'pass', failCycle: endReq, reason: '' };
    }

    // `until` / `until_with`
    for (let k = baseCycle; k < n; k++) {
      if (resetActive[k]) return { status: 'disabled', failCycle: k, reason: '' };
      const doneTr = truthOf(evalExpr(conseq.done, k));
      if (doneTr === 'true') {
        if (conseq.inclusive) {
          const holdTr = truthOf(evalExpr(conseq.hold, k));
          if (holdTr !== 'true') {
            return {
              status: 'fail',
              failCycle: k,
              reason: `hold condition failed (${holdTr.toUpperCase()}) on inclusive until_with cycle ${startCycle + k}`,
            };
          }
        }
        return { status: 'pass', failCycle: k, reason: '' };
      }
      const holdTr = truthOf(evalExpr(conseq.hold, k));
      if (holdTr !== 'true') {
        return {
          status: 'fail',
          failCycle: k,
          reason: `hold condition failed (${holdTr.toUpperCase()}) before until-target at cycle ${startCycle + k}`,
        };
      }
    }
    return opts.weakEnd
      ? { status: 'pass', failCycle: Math.max(0, n - 1), reason: '' }
      : {
          status: 'fail',
          failCycle: Math.max(0, n - 1),
          reason: 'until-target never held before trace ended',
        };
  };

  const results: VcdAssertionResult[] = [];
  for (const rule of parsedRules) {
    const sigs = collectRuleSignals(rule);
    const failures: VcdAssertionFailure[] = [];
    let evaluatedCycles = 0;
    let triggerCount = 0;
    let passCount = 0;
    let failCount = 0;

    for (let c = 0; c < edges.length; c++) {
      if (resetActive[c]) continue;
      evaluatedCycles++;

      const b = rule.body;
      if (b.form === 'always' || b.form === 'never') {
        const tr = truthOf(evalExpr(b.expr, c));
        const ok = b.form === 'always' ? tr === 'true' : tr === 'false';
        if (rule.kind === 'cover') {
          if (ok) {
            triggerCount++;
            passCount++;
          }
        } else {
          triggerCount++;
          if (ok) {
            passCount++;
          } else {
            failCount++;
            if (failures.length < maxFailures) {
              failures.push({
                triggerCycle: startCycle + c,
                triggerTime: edges[c],
                failCycle: startCycle + c,
                failTime: edges[c],
                reason: `${b.form} condition evaluated to ${tr.toUpperCase()} at cycle ${startCycle + c}`,
                witness: buildWitness(sigs, c, c),
              });
            }
          }
        }
      } else if (b.form === 'implication') {
        const antTr = truthOf(evalExpr(b.antecedent, c));
        if (antTr !== 'true') continue;
        triggerCount++;
        const base = b.op === '|->' ? c : c + 1;
        const res = evalConsequent(b.consequent, base);
        if (res.status === 'disabled') {
          triggerCount--;
          continue;
        }
        if (res.status === 'pass') {
          passCount++;
        } else if (rule.kind === 'assert') {
          failCount++;
          if (failures.length < maxFailures) {
            const fc = Math.max(0, Math.min(edges.length - 1, res.failCycle));
            failures.push({
              triggerCycle: startCycle + c,
              triggerTime: edges[c],
              failCycle: startCycle + fc,
              failTime: edges[fc],
              reason: res.reason,
              witness: buildWitness(sigs, c, fc),
            });
          }
        }
      } else {
        const res = evalConsequent(b.consequent, c);
        if (res.status === 'pass') {
          triggerCount++;
          passCount++;
        } else if (rule.kind === 'assert' && res.status === 'fail') {
          triggerCount++;
          failCount++;
          if (failures.length < maxFailures) {
            const fc = Math.max(0, Math.min(edges.length - 1, res.failCycle));
            failures.push({
              triggerCycle: startCycle + c,
              triggerTime: edges[c],
              failCycle: startCycle + fc,
              failTime: edges[fc],
              reason: res.reason,
              witness: buildWitness(sigs, c, fc),
            });
          }
        }
      }
    }

    const vacuous = rule.kind === 'assert' && triggerCount === 0;
    let passed: boolean;
    if (rule.kind === 'cover') {
      passed = passCount >= rule.minHits;
      if (!passed && failures.length === 0) {
        const lastIdx = Math.max(0, edges.length - 1);
        failures.push({
          triggerCycle: startCycle,
          triggerTime: edges[0] ?? 0,
          failCycle: startCycle + lastIdx,
          failTime: edges[lastIdx] ?? doc.endTime,
          reason: `cover property matched ${passCount} times (required >= ${rule.minHits})`,
          witness: edges.length ? buildWitness(sigs, 0, lastIdx) : {},
        });
      }
    } else {
      passed = failCount === 0 && evaluatedCycles > 0 && (!opts.failOnVacuous || !vacuous);
      if (opts.failOnVacuous && vacuous && failures.length === 0) {
        const lastIdx = Math.max(0, edges.length - 1);
        failures.push({
          triggerCycle: startCycle,
          triggerTime: edges[0] ?? 0,
          failCycle: startCycle + lastIdx,
          failTime: edges[lastIdx] ?? doc.endTime,
          reason: 'implication antecedent never triggered (vacuous pass rejected by failOnVacuous)',
          witness: {},
        });
      }
    }

    results.push({
      name: rule.name,
      kind: rule.kind,
      formula: rule.formula,
      passed,
      evaluatedCycles,
      triggerCount,
      passCount,
      failCount,
      vacuous,
      failures,
    });
  }

  return {
    ok: edges.length > 0 && results.every((r) => r.passed),
    clock: clkPath,
    edge,
    samplePhase,
    totalCycles: edges.length,
    results,
  };
}

export function formatVcdAssertionReport(report: VcdAssertionReport): string {
  const passedCount = report.results.filter((r) => r.passed).length;
  const lines: string[] = [
    `VCD ASSERTIONS ${report.ok ? 'PASS' : 'FAIL'}: ${passedCount}/${report.results.length} rules passed across ${report.totalCycles} ${report.edge}s of ${report.clock} (${report.samplePhase})`,
  ];
  for (const r of report.results) {
    const tag = r.passed ? (r.vacuous ? 'PASS (vacuous)' : 'PASS') : 'FAIL';
    lines.push(
      `  [${tag}] ${r.name} (${r.kind}): ${r.formula}  [triggers=${r.triggerCount}, pass=${r.passCount}, fail=${r.failCount}]`,
    );
    for (const f of r.failures) {
      lines.push(
        `    -> trigger cycle ${f.triggerCycle} (#${f.triggerTime}), fail cycle ${f.failCycle} (#${f.failTime}): ${f.reason}`,
      );
      for (const [sig, w] of Object.entries(f.witness)) {
        lines.push(`       ${sig}: trigger=${w.atTrigger} -> fail=${w.atFail}`);
      }
    }
  }
  return lines.join('\n');
}
