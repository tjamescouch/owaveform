// Elaborated Design -> Netlist (ROADMAP stage 1). The width/signedness
// calculus is the kernel's own context-determined calculus (D14:
// single-sourced via selfWidth/selfSigned/assignCtx/caseCtx). Equivalence
// with the source holds for resolved (0/1) control conditions: an x
// condition behaves differently under if than under the mux it lowers to
// (D17). Each context
// group builds cells at the group's width and signedness; leaves extend
// into their context exactly as the evaluators do, so the emitted netlist
// means the same thing to our kernel, to Icarus, and to the original.
import type { Expr } from '@owaveform/grammar';
import type { Design, ProcDef, RtExpr, RtLValue, RtStmt } from '@owaveform/kernel';
import {
  assignCtx,
  caseCtx,
  cmpCtx,
  collectReads,
  collectWrites,
  evalConst,
  evalConstPlanesInContext,
  evalInContext,
  isPureConstAllowXZ,
  maskConst,
  maskOf,
  numValueBits,
  partOf,
  resolveCastTargetInEnv,
  selfSigned,
  selfWidth,
  strToNum,
} from '@owaveform/kernel';
import type { Cell, Dff, Edge, MemWrite, Net, Netlist } from './ir.js';
import { SynthError } from './ir.js';
import { cellIns } from './passes.js';

const NO_PARAMS = new Map<string, number>();
const MAX_SYNTH_SIGNAL_WIDTH = 1024;

class Builder {
  nets: Net[] = [];
  cells: Cell[] = [];
  dffs: Dff[] = [];
  memWrites: MemWrite[] = [];
  /** named signal -> net carrying its (pre-edge) value */
  private sigNets = new Map<string, number>();
  private constNets = new Map<string, number>();
  readonly wctx: { design: Design };

  constructor(readonly design: Design) {
    this.wctx = { design };
  }

  net(width: number, signed: boolean): number {
    const id = this.nets.length;
    this.nets.push({ id, width, signed });
    return id;
  }

  sig(name: string): number {
    let n = this.sigNets.get(name);
    if (n === undefined) {
      const s = this.design.signals.get(name);
      if (!s) throw new SynthError(`unknown signal '${name}'`);
      if (s.width > MAX_SYNTH_SIGNAL_WIDTH) {
        throw new SynthError(
          `signal '${name}' exceeds maximum synthesizable width (${MAX_SYNTH_SIGNAL_WIDTH} bits)`,
        );
      }
      n = this.net(s.width, s.signed);
      this.cells.push({ kind: 'sig', name, out: n });
      this.sigNets.set(name, n);
    }
    return n;
  }

  /** Constant BigInt bit pattern on a net at exactly (width, signed). */
  constBig(bits: bigint, width: number, signed: boolean): number {
    const bv = bits & maskConst(width);
    const v = Number(bv & 0xffffffffn) >>> 0;
    const key = `${bv.toString(16)}:${width}:${signed}`;
    let n = this.constNets.get(key);
    if (n === undefined) {
      n = this.net(width, signed);
      this.cells.push({
        kind: 'const',
        out: n,
        value: v,
        width,
        signed: false,
        ...(width > 32 ? { bigValue: bv } : {}),
      });
      this.constNets.set(key, n);
    }
    return n;
  }

  /** Constant pattern on a net at exactly (width, signed). */
  constN(value: number, width: number, signed: boolean): number {
    return this.constBig(BigInt(value >>> 0), width, signed);
  }

  /**
   * Bring a value net into context (W, S). In a signed context every operand
   * is signed, so widening is a plain copy onto a wider signed wire (both
   * simulators sign-extend it). In an unsigned context a signed source must
   * lose its signedness — a concat does that in Verilog — and gains a zero
   * pad when it also widens; an unsigned source widens by plain copy.
   */
  ext(net: number, W: number, S: boolean): number {
    const src = this.nets[net];
    if (S) {
      if (src.width >= W) return net;
      const out = this.net(W, true);
      this.cells.push({ kind: 'cast', a: net, out });
      return out;
    }
    if (!src.signed) {
      if (src.width >= W) return net;
      const out = this.net(W, false);
      this.cells.push({ kind: 'cast', a: net, out });
      return out;
    }
    const out = this.net(Math.max(W, src.width), false);
    const parts =
      src.width >= W
        ? [{ net, width: src.width }]
        : [
            { net: this.constN(0, W - src.width, false), width: W - src.width },
            { net, width: src.width },
          ];
    this.cells.push({ kind: 'concat', parts, out });
    return out;
  }

  /** Build cells for an expression in context (W, S); defaults to its own. */
  expr(e: RtExpr, W?: number, S?: boolean): number {
    const ctx = this.wctx;
    if (W === undefined) {
      W = selfWidth(e, ctx);
      S = selfSigned(e, ctx);
    }
    const sx = S === true;
    switch (e.type) {
      case 'str':
        return this.expr(strToNum(e.value), W, S);
      case 'cast': {
        const ct =
          e.target.kind === 'resolved'
            ? {
                width: e.target.width,
                signed: e.target.signed,
                widthCast: !!e.target.widthCast,
              }
            : resolveCastTargetInEnv(e.target, new Map());
        const tw = ct.width;
        const ts = ct.widthCast ? selfSigned(e.expr, ctx) : ct.signed;
        const aw = Math.max(tw, selfWidth(e.expr, ctx));
        const as_ = selfSigned(e.expr, ctx);
        const inner = this.expr(e.expr, aw, as_);
        const out = this.net(tw, ts);
        this.cells.push({ kind: 'cast', a: inner, out });
        return this.ext(out, W, sx);
      }
      case 'num': {
        const f = (e as { fill?: string }).fill;
        if (f === '0' || f === '1') {
          return this.constBig(f === '1' ? maskConst(W) : 0n, W, sx);
        }
        if (
          e.xmask ||
          e.zmask ||
          (e as { wideX?: unknown }).wideX ||
          (e as { wideZ?: unknown }).wideZ ||
          f === 'x' ||
          f === 'z'
        ) {
          throw new SynthError(`literal with x/z digits is not synthesizable`);
        }
        // an unsized decimal of 2^31 or more needs 33+ bits; cutting it to
        // 32 would synthesize wrong logic for signed comparisons (F126)
        const uw = (e as { uwidth?: number }).uwidth;
        const isUnsized = !!(e as { unsized?: boolean }).unsized;
        const based = (e as { based?: number }).based;
        if (
          isUnsized &&
          ((uw != null && uw > 32) || ((!based || based === 10) && numValueBits(e) >= 0x8000_0000n))
        ) {
          throw new SynthError(
            `unsized decimal of 2^31 or more is not synthesizable — size the literal (e.g. 33'd3000000000)`,
          );
        }
        const bits = evalInContext(e as Expr, W, sx, new Map());
        return this.constBig(bits, W, sx);
      }
      case 'id':
        return this.ext(this.sig(e.name), W, sx);
      case 'sel': {
        if (e.sel.type === 'bit') {
          // Constant bit-selects lower to static `slice` cells so bit/slice-driven
          // ripple vectors resolve per-bit dependencies cleanly (F218).
          if (collectReads(e.sel.idx, this.design, new Set()).size === 0) {
            let idx: number | null = null;
            try {
              const iw = selfWidth(e.sel.idx, ctx);
              const is_ = selfSigned(e.sel.idx, ctx);
              const raw = evalInContext(e.sel.idx as Expr, iw, is_, new Map());
              const signedIdx = is_ || iw >= 32 ? BigInt.asIntN(iw, raw) : raw;
              idx = Number(signedIdx);
            } catch {
              idx = null;
            }
            const sig = this.design.signals.get(e.name);
            if (idx !== null && sig && idx >= 0 && idx < sig.width) {
              const out = this.net(1, false);
              this.cells.push({ kind: 'slice', name: e.name, msb: idx, lsb: idx, out });
              return this.ext(out, W, sx);
            }
          }
          const out = this.net(1, false);
          this.cells.push({ kind: 'bitsel', name: e.name, idx: this.expr(e.sel.idx), out });
          return this.ext(out, W, sx);
        }
        if (e.sel.type === 'part') {
          const [lsb, w] = partOf(e.sel);
          const msb = lsb + w - 1;
          if (lsb < 0)
            throw new SynthError(`part-select of '${e.name}' reaches below its lowest index`);
          const out = this.net(msb - lsb + 1, false);
          this.cells.push({ kind: 'slice', name: e.name, msb, lsb, out });
          return this.ext(out, W, sx);
        }
        const cw = evalConst(e.sel.width, NO_PARAMS);
        const sig = this.design.signals.get(e.name);
        if (!sig) throw new SynthError(`unknown signal '${e.name}'`);
        if (collectReads(e.sel.base, this.design, new Set()).size === 0) {
          let lo: number | null = null;
          try {
            const bw = selfWidth(e.sel.base, ctx);
            const bs = selfSigned(e.sel.base, ctx);
            const raw = evalInContext(e.sel.base as Expr, bw, bs, new Map());
            lo = Number(bs || bw >= 32 ? BigInt.asIntN(bw, raw) : raw);
          } catch {
            lo = null;
          }
          if (lo !== null && lo >= 0 && lo + cw <= sig.width) {
            const out = this.net(cw, false);
            this.cells.push({ kind: 'slice', name: e.name, msb: lo + cw - 1, lsb: lo, out });
            return this.ext(out, W, sx);
          }
        }
        const baseVec = this.ext(this.sig(e.name), sig.width, false);
        const shifted = this.net(sig.width, false);
        this.cells.push({
          kind: 'bin',
          op: '>>',
          a: baseVec,
          b: this.expr(e.sel.base),
          out: shifted,
        });
        const out = this.net(cw, false);
        this.cells.push({ kind: 'cast', a: shifted, out });
        return this.ext(out, W, sx);
      }
      case 'memread': {
        const m = this.design.memories.get(e.name);
        if (!m) throw new SynthError(`unknown memory '${e.name}'`);
        const out = this.net(m.width, m.signed);
        this.cells.push({ kind: 'memrd', mem: e.name, addr: this.expr(e.idx), out });
        return this.ext(out, W, sx);
      }
      case 'un': {
        if (['&', '|', '^', '!', '~&', '~|', '~^', '^~'].includes(e.op)) {
          const out = this.net(1, false);
          this.cells.push({ kind: 'un', op: e.op, a: this.expr(e.e), out });
          return this.ext(out, W, sx);
        }
        const out = this.net(W, sx);
        this.cells.push({ kind: 'un', op: e.op, a: this.expr(e.e, W, S), out });
        return out;
      }
      case 'bin': {
        if (e.op === '===' || e.op === '!==')
          throw new SynthError(`4-state comparison '${e.op}' is not synthesizable`);
        if (e.op === '==?' || e.op === '!=?') {
          const [cw, cs] = cmpCtx(e, ctx);
          if (isPureConstAllowXZ(e.r as Expr)) {
            const lhsNet = this.expr(e.l, cw, cs);
            const { v: rv, x: rx } = evalConstPlanesInContext(e.r as Expr, cw, cs);
            const fullMask = maskConst(cw);
            const care = ~rx & fullMask;
            const pat = rv & care;
            if (care === 0n) {
              return this.ext(this.constN(e.op === '==?' ? 1 : 0, 1, false), W, sx);
            }
            if (care === fullMask) {
              const out = this.net(1, false);
              this.cells.push({
                kind: 'bin',
                op: e.op === '==?' ? '==' : '!=',
                a: lhsNet,
                b: this.constBig(pat, cw, cs),
                out,
              });
              return this.ext(out, W, sx);
            }
            const maskedL = this.net(cw, cs);
            this.cells.push({
              kind: 'bin',
              op: '&',
              a: lhsNet,
              b: this.constBig(care, cw, cs),
              out: maskedL,
            });
            const out = this.net(1, false);
            this.cells.push({
              kind: 'bin',
              op: e.op === '==?' ? '==' : '!=',
              a: maskedL,
              b: this.constBig(pat, cw, cs),
              out,
            });
            return this.ext(out, W, sx);
          }
          if (!isExpr2State(e.r, this.design)) {
            throw new SynthError(
              `wildcard equality '${e.op}' requires a constant or 2-state right-hand operand for synthesis`,
            );
          }
          const out = this.net(1, false);
          this.cells.push({
            kind: 'bin',
            op: e.op === '==?' ? '==' : '!=',
            a: this.expr(e.l, cw, cs),
            b: this.expr(e.r, cw, cs),
            out,
          });
          return this.ext(out, W, sx);
        }
        if (e.op === '||' || e.op === '&&') {
          const out = this.net(1, false);
          this.cells.push({ kind: 'bin', op: e.op, a: this.expr(e.l), b: this.expr(e.r), out });
          return this.ext(out, W, sx);
        }
        if (['==', '!=', '<', '>', '<=', '>='].includes(e.op)) {
          // comparison operands form their own context
          const cw = Math.max(selfWidth(e.l, ctx), selfWidth(e.r, ctx));
          const cs = selfSigned(e.l, ctx) && selfSigned(e.r, ctx);
          const out = this.net(1, false);
          this.cells.push({
            kind: 'bin',
            op: e.op,
            a: this.expr(e.l, cw, cs),
            b: this.expr(e.r, cw, cs),
            out,
          });
          return this.ext(out, W, sx);
        }
        if (['<<', '<<<', '>>', '>>>', '**'].includes(e.op)) {
          // shift counts and ** exponents are self-determined (LRM Table 5-22, F205)
          const out = this.net(W, sx);
          this.cells.push({
            kind: 'bin',
            op: e.op,
            a: this.expr(e.l, W, S),
            b: this.expr(e.r),
            out,
          });
          return out;
        }
        const out = this.net(W, sx);
        this.cells.push({
          kind: 'bin',
          op: e.op,
          a: this.expr(e.l, W, S),
          b: this.expr(e.r, W, S),
          out,
        });
        return out;
      }
      case 'cond':
        return this.mux(this.expr(e.c), this.expr(e.t, W, S), this.expr(e.f, W, S), W, sx);
      case 'concat': {
        const parts = e.parts.map((p) => ({ net: this.expr(p), width: selfWidth(p, ctx) }));
        const out = this.net(
          parts.reduce((a, p) => a + p.width, 0),
          false,
        );
        this.cells.push({ kind: 'concat', parts, out });
        return this.ext(out, W, sx);
      }
      case 'repl': {
        const count = evalConst(e.count, NO_PARAMS);
        const part: RtExpr = e.parts.length === 1 ? e.parts[0] : { type: 'concat', parts: e.parts };
        const pw = selfWidth(part, ctx);
        const out = this.net(count * pw, false);
        this.cells.push({ kind: 'repl', count, part: this.expr(part), partWidth: pw, out });
        return this.ext(out, W, sx);
      }
      case 'call':
        throw new SynthError(`function call '${e.name}' (stage 3)`);
      case 'sys': {
        if ((e.name === 'signed' || e.name === 'unsigned') && e.args?.length === 1) {
          const aw = selfWidth(e.args[0], ctx);
          const inner = this.expr(e.args[0]);
          const out = this.net(aw, e.name === 'signed');
          this.cells.push({ kind: 'cast', a: inner, out });
          return this.ext(out, W, sx);
        }
        if (e.name === 'clog2' && e.args?.length === 1) {
          const aw = selfWidth(e.args[0], ctx);
          const xNet = this.expr(e.args[0], aw, false);
          let acc = this.constN(0, 32, true);
          for (let k = 1; k <= aw; k++) {
            const thresh = this.constBig(1n << BigInt(k - 1), aw, false);
            const gt = this.net(1, false);
            this.cells.push({ kind: 'bin', op: '>', a: xNet, b: thresh, out: gt });
            acc = this.mux(gt, this.constN(k, 32, true), acc, 32, true);
          }
          return this.ext(acc, W, sx);
        }
        throw new SynthError(`system function '$${e.name}' is not synthesizable`);
      }
    }
    throw new SynthError(`unsupported expression '${(e as { type: string }).type}'`);
  }

  /** Mux between two context-width nets. Branch widths may differ where a
   * held register value merges with a wider RHS; the store truncates, and
   * both simulators extend the narrow branch identically (LRM). */
  mux(sel: number, t: number, f: number, W?: number, signed?: boolean): number {
    if (t === f) return t;
    const w = W ?? Math.max(this.nets[t].width, this.nets[f].width);
    const out = this.net(w, signed ?? (this.nets[t].signed && this.nets[f].signed));
    this.cells.push({ kind: 'mux', sel, t, f, out });
    return out;
  }

  and(a: number | null, b: number): number {
    if (a === null) return b;
    const out = this.net(1, false);
    this.cells.push({ kind: 'bin', op: '&&', a, b, out });
    return out;
  }

  not(a: number): number {
    const out = this.net(1, false);
    this.cells.push({ kind: 'un', op: '!', a, out });
    return out;
  }
}

/** Symbolic execution of one @(edge clk) body. NBA right-hand sides read
 * pre-edge values, so expressions always build against base signal nets;
 * `env` only accumulates what each register will load at the edge. A
 * two-edge sensitivity is accepted only in the canonical async-reset
 * shape: `if (rst) <constant NBAs> else <body>` (or `if (!rstn)` with a
 * negedge), every written register reset in the reset branch. */
function execEdge(b: Builder, proc: ProcDef): void {
  const sensStr = proc.sens
    .map((s) => `${s.edge ?? ''} ${s.sig}${s.bit !== undefined ? `[${s.bit}]` : ''}`)
    .join(', ');
  if (proc.sens.some((s) => s.bit !== undefined)) {
    throw new SynthError(`bit-select edge sensitivity '${sensStr}' is not supported in synth`);
  }
  let body: RtStmt = proc.body;
  let arst: { sig: string; edge: Edge } | undefined;
  const resetVals = new Map<string, bigint>();
  let clk: string, edge: Edge;

  if (proc.sens.length === 2 && proc.sens.every((x) => x.edge !== null)) {
    let s: RtStmt = proc.body;
    while (s.type === 'block' && s.stmts.length === 1) s = s.stmts[0];
    const cond =
      s.type === 'if'
        ? s.cond.type === 'id'
          ? { name: s.cond.name, edge: 'posedge' as Edge }
          : s.cond.type === 'un' && s.cond.op === '!' && s.cond.e.type === 'id'
            ? { name: s.cond.e.name, edge: 'negedge' as Edge }
            : null
        : null;
    const rst = cond && proc.sens.find((x) => x.sig === cond.name && x.edge === cond.edge);
    const other = rst && proc.sens.find((x) => x !== rst);
    if (s.type !== 'if' || !s.else || !rst || !other)
      throw new SynthError(
        `edge process with sensitivity '${sensStr}' is not the canonical async-reset shape`,
      );
    // the reset branch: constant NBAs only
    const stmts = s.then.type === 'block' ? s.then.stmts : [s.then];
    for (const st of stmts) {
      if (
        st.type !== 'nba' ||
        st.lv.sel ||
        (st.lv as RtLValue).mem ||
        (st.lv as RtLValue).parts ||
        hasXZ(st.expr)
      )
        throw new SynthError(`reset branch of '${rst.sig}' is not constant register resets`);
      const sig = b.design.signals.get(st.lv.name);
      if (!sig) throw new SynthError(`reset of unknown signal '${st.lv.name}'`);
      if (collectReads(st.expr, b.design, new Set()).size > 0) {
        throw new SynthError(`non-constant reset value for '${st.lv.name}'`);
      }
      try {
        // the constant still obeys the assignment context: -4'sd3 into an
        // 8-bit register sign-extends before masking, ~4'd0 inverts at the
        // target width (F8)
        const [rw, rs] = assignCtx(st.lv as RtLValue, st.expr, b.wctx);
        resetVals.set(
          st.lv.name,
          evalInContext(st.expr as Expr, rw, rs, new Map()) & maskConst(sig.width),
        );
      } catch {
        throw new SynthError(`non-constant reset value for '${st.lv.name}'`);
      }
    }
    arst = { sig: rst.sig, edge: rst.edge as Edge };
    clk = other.sig;
    edge = other.edge as Edge;
    body = s.else;
  } else if (proc.sens.length === 1 && proc.sens[0].edge !== null) {
    clk = proc.sens[0].sig;
    edge = proc.sens[0].edge as Edge;
  } else {
    throw new SynthError(`edge process with sensitivity '${sensStr}' (one clock, stage 1)`);
  }
  const env = new Map<string, number>();

  const hold = (base: Map<string, number>, name: string): number => base.get(name) ?? b.sig(name);

  const walk = (s: RtStmt | null, env: Map<string, number>, pc: number | null): void => {
    if (!s) return;
    switch (s.type) {
      case 'block':
        for (const st of s.stmts) walk(st, env, pc);
        return;
      case 'if': {
        const c = b.expr(s.cond);
        const envT = new Map(env);
        const envF = new Map(env);
        walk(s.then, envT, b.and(pc, c));
        walk(s.else, envF, b.and(pc, b.not(c)));
        for (const k of new Set([...envT.keys(), ...envF.keys()])) {
          const t = envT.has(k) ? envT.get(k)! : hold(env, k);
          const f = envF.has(k) ? envF.get(k)! : hold(env, k);
          env.set(k, b.mux(c, t, f));
        }
        return;
      }
      case 'case': {
        if (s.kind !== 'case') throw new SynthError(`${s.kind} (stage 3)`);
        const [cw, cs] = caseCtx(s, b.wctx);
        const subj = b.expr(s.subject, cw, cs);
        const items = s.items.filter((i) => i.exprs !== null);
        const dflt = s.items.find((i) => i.exprs === null);
        // first match wins; default only when nothing matched
        const desugar = (i: number, env: Map<string, number>, pc: number | null): void => {
          if (i === items.length) {
            if (dflt) walk(dflt.body, env, pc);
            return;
          }
          let c: number | null = null;
          for (const label of items[i].exprs!) {
            const eq = b.net(1, false);
            b.cells.push({ kind: 'bin', op: '==', a: subj, b: b.expr(label, cw, cs), out: eq });
            c = c === null ? eq : orNet(b, c, eq);
          }
          const envT = new Map(env);
          const envF = new Map(env);
          walk(items[i].body, envT, b.and(pc, c!));
          desugar(i + 1, envF, b.and(pc, b.not(c!)));
          for (const k of new Set([...envT.keys(), ...envF.keys()])) {
            const t = envT.has(k) ? envT.get(k)! : hold(env, k);
            const f = envF.has(k) ? envF.get(k)! : hold(env, k);
            env.set(k, b.mux(c!, t, f));
          }
        };
        desugar(0, env, pc);
        return;
      }
      case 'nba': {
        const lv = s.lv as RtLValue;
        if (lv.parts)
          throw new SynthError('left-hand concatenation assignment is not supported in synthesis');
        const rhs = b.expr(s.expr, ...assignCtx(lv, s.expr, b.wctx));
        if (lv.mem) {
          if (!s.lv.sel || s.lv.sel.type !== 'bit')
            throw new SynthError(`memory write to '${s.lv.name}' without a word index`);
          b.memWrites.push({
            mem: lv.name,
            addr: b.expr(s.lv.sel.idx),
            data: rhs,
            en: pc,
            clk,
            edge,
            ...(arst ? { arst } : {}),
          });
          return;
        }
        if (s.lv.sel)
          throw new SynthError(`part/bit-select assignment to '${s.lv.name}' (stage 3)`);
        env.set(s.lv.name, rhs);
        return;
      }
      case 'ba':
        throw new SynthError(`blocking assignment to '${s.lv.name}' in an edge process (stage 3)`);
      case 'for':
        throw new SynthError('for loop in an edge process (stage 3)');
      case 'while':
      case 'dowhile':
      case 'forever':
        throw new SynthError(`${s.type} loop in an edge process (testbench construct)`);
      case 'repeat':
        throw new SynthError('repeat loop in an edge process (stage 3)');
      case 'taskcall':
        throw new SynthError(`task call '${s.name}' in an edge process (stage 3)`);
      case 'delay':
      case 'event':
      case 'wait':
        throw new SynthError(`${s.type} control in an edge process (testbench construct)`);
      case 'syscall':
        throw new SynthError(`$${s.name} in an edge process (testbench construct)`);
      default:
        throw new SynthError(
          `unsupported statement '${(s as { type?: string }).type}' in an edge process`,
        );
    }
  };

  walk(body, env, null);
  if (arst) {
    for (const q of env.keys())
      if (!resetVals.has(q))
        throw new SynthError(
          `register '${q}' is written under async reset '${arst.sig}' but never reset`,
        );
    // a register that is only reset still needs its flop (it holds otherwise)
    for (const q of resetVals.keys()) if (!env.has(q)) env.set(q, b.sig(q));
  }
  for (const [q, d] of env) {
    if (b.dffs.some((f) => f.q === q))
      throw new SynthError(`register '${q}' is written from two edge processes`);
    const rv = arst ? resetVals.get(q)! : 0n;
    const qSig = b.design.signals.get(q)!;
    b.dffs.push({
      q,
      d,
      clk,
      edge,
      ...(arst
        ? {
            arst: {
              ...arst,
              value: Number(rv & 0xffffffffn) >>> 0,
              ...(qSig.width > 32 ? { bigValue: rv } : {}),
            },
          }
        : {}),
    });
  }
}

function orNet(b: Builder, a: number, c: number): number {
  const out = b.net(1, false);
  b.cells.push({ kind: 'bin', op: '||', a, b: c, out });
  return out;
}

/** A comb process is synthesizable at stage 1 only as a single full-signal
 * blocking assign (the `always @(*) y = expr;` shape sel2rtl emits). */
function combTarget(proc: ProcDef): { lv: RtLValue; expr: RtExpr } {
  let s: RtStmt = proc.body;
  while (s.type === 'block' && s.stmts.length === 1) s = s.stmts[0];
  if (s.type === 'ba' && !s.lv.sel && !(s.lv as RtLValue).mem && !(s.lv as RtLValue).parts)
    return { lv: s.lv as RtLValue, expr: s.expr };
  throw new SynthError('comb process with control flow (stage 3)');
}

function isExpr2State(e: RtExpr, design: Design): boolean {
  switch (e.type) {
    case 'str':
      return true;
    case 'num':
      return !hasXZ(e);
    case 'id':
      return !!design.signals.get(e.name)?.twoState;
    case 'sel':
      return !!design.signals.get(e.name)?.twoState && isSelIndex2State(e.sel, design);
    case 'memread':
      return isExpr2State(e.idx, design);
    case 'cast':
      if (e.target.kind === 'resolved' && e.target.twoState) return true;
      return isExpr2State(e.expr, design);
    case 'un':
      return isExpr2State(e.e, design);
    case 'bin':
      if (e.op === '===' || e.op === '!==') return true;
      if ((e.op === '==?' || e.op === '!=?') && isPureConstAllowXZ(e.r as Expr)) {
        return isExpr2State(e.l, design);
      }
      return isExpr2State(e.l, design) && isExpr2State(e.r, design);
    case 'cond':
      return isExpr2State(e.c, design) && isExpr2State(e.t, design) && isExpr2State(e.f, design);
    case 'concat':
      return e.parts.every((p) => isExpr2State(p, design));
    case 'repl':
      return e.parts.every((p) => isExpr2State(p, design));
    case 'sys':
      if (
        (e.name === 'signed' || e.name === 'unsigned' || e.name === 'clog2') &&
        e.args?.length === 1
      ) {
        return isExpr2State(e.args[0], design);
      }
      return false;
    default:
      return false;
  }
}

function isSelIndex2State(
  sel: { type: string; idx?: RtExpr; msb?: RtExpr; lsb?: RtExpr; base?: RtExpr },
  design: Design,
): boolean {
  if (sel.type === 'bit') return isExpr2State(sel.idx!, design);
  if (sel.type === 'part') return isExpr2State(sel.msb!, design) && isExpr2State(sel.lsb!, design);
  return isExpr2State(sel.base!, design);
}

/** does this constant expression contain an x/z literal anywhere? */
function hasXZ(e: RtExpr): boolean {
  if (!e || typeof e !== 'object') return false;
  if (e.type === 'num') {
    const f = (e as { fill?: string }).fill;
    return !!(
      e.xmask ||
      e.zmask ||
      (e as { wideX?: unknown }).wideX ||
      (e as { wideZ?: unknown }).wideZ ||
      f === 'x' ||
      f === 'z'
    );
  }
  if (e.type === 'bin' && (e.op === '==?' || e.op === '!=?') && isPureConstAllowXZ(e.r as Expr)) {
    return hasXZ(e.l);
  }
  for (const k of ['l', 'r', 'e', 'c', 't', 'f', 'expr'] as const) {
    const sub = (e as unknown as Record<string, RtExpr>)[k];
    if (sub && hasXZ(sub)) return true;
  }
  const parts = (e as unknown as { parts?: RtExpr[] }).parts;
  if (parts) for (const p of parts) if (hasXZ(p)) return true;
  return false;
}

/** An initial block is synthesizable only as a constant memory init (ROM). */
function romInit(
  design: Design,
  body: RtStmt,
  into: Map<string, { idx: number; value: number }[]>,
): void {
  const stmts = body.type === 'block' ? body.stmts : [body];
  for (const s of stmts) {
    if (s.type !== 'ba' || !(s.lv as RtLValue).mem || !s.lv.sel || s.lv.sel.type !== 'bit')
      throw new SynthError('initial block is not a constant memory init (testbench construct)');
    if (hasXZ(s.expr)) throw new SynthError(`x/z digits in initial write to '${s.lv.name}'`);
    let idx: number, value: number;
    try {
      idx = evalConst(s.lv.sel.idx, NO_PARAMS);
      // evaluated in the assignment context, like every other write (F8)
      const [vw, vs] = assignCtx(s.lv as RtLValue, s.expr, { design });
      value = evalConst(s.expr, NO_PARAMS, undefined, vw, vs);
    } catch {
      throw new SynthError(`non-constant initial write to '${s.lv.name}'`);
    }
    const m = design.memories.get(s.lv.name);
    if (!m) throw new SynthError(`initial write to unknown memory '${s.lv.name}'`);
    let list = into.get(s.lv.name);
    if (!list) into.set(s.lv.name, (list = []));
    list.push({ idx, value: (value & maskOf(m.width)) >>> 0 });
  }
}

/** Top-level ports live in the root module scope and never contain `.`;
 * flattened submodule ports (`rx0.clk`, `u0.y`) are internal nets driven by
 * port-connection continuous assigns or child processes. */
function isTopPort(name: string): boolean {
  return !name.includes('.');
}

/** Topologically order cells across both direct net edges and named-wire
 * `drive` edges so forward wire reads and parent/child port connections visit
 * drivers before consumers, while catching combinational wire loops. */
function topoSortCells(
  cells: Cell[],
  netCount: number,
  wires: Map<string, number>,
  netTrail: ReadonlyMap<number, string>,
  unsplitSelfSlice: ReadonlySet<string>,
): Cell[] {
  const prod = new Map<number, Cell>();
  for (const c of cells) prod.set(c.out, c);
  const state = new Uint8Array(netCount); // 0 = unvisited, 1 = visiting, 2 = done
  const ordered: Cell[] = [];

  const visit = (netId: number, trail?: string): void => {
    if (state[netId] === 2) return;
    const hereTrail = netTrail.get(netId) ?? trail;
    if (state[netId] === 1) {
      if (hereTrail && unsplitSelfSlice.has(hereTrail)) {
        throw new SynthError(
          `cross-bit dependence through non-bitwise whole-vector assignment to '${hereTrail}' is not supported`,
        );
      }
      throw new SynthError(
        `combinational loop detected${hereTrail ? ` through '${hereTrail}'` : ''}`,
      );
    }
    const c = prod.get(netId);
    if (!c) {
      state[netId] = 2;
      return;
    }
    state[netId] = 1;
    if (c.kind === 'sig' || c.kind === 'slice' || c.kind === 'bitsel') {
      const drv = wires.get(c.name);
      if (drv !== undefined) visit(drv, c.name);
    }
    for (const inp of cellIns(c)) visit(inp, hereTrail);
    state[netId] = 2;
    ordered.push(c);
  };

  for (const c of cells) visit(c.out);
  return ordered;
}

export function synthesize(design: Design): Netlist {
  const b = new Builder(design);
  const roms = new Map<string, { idx: number; value: number }[]>();
  const wires = new Map<string, number>();
  const synthWireMeta = new Map<string, { width: number; signed: boolean }>();
  let helperSeq = 0;

  for (const [name, s] of design.signals) {
    if (s.dir === 'inout') throw new SynthError(`inout port '${name}' (tristate, stage 3+)`);
  }
  if (design.aliases.size > 0) {
    const [first] = design.aliases.keys();
    throw new SynthError(`inout port '${first}' (tristate, stage 3+)`);
  }

  const allocHelperWire = (netId: number): string => {
    let name: string;
    do {
      name = `__owf_pw_${helperSeq++}`;
    } while (design.signals.has(name) || wires.has(name));
    const n = b.nets[netId];
    synthWireMeta.set(name, { width: n.width, signed: n.signed });
    wires.set(name, netId);
    return name;
  };

  const drive = (name: string, net: number): void => {
    const s = design.signals.get(name);
    if (!s) throw new SynthError(`assignment to unknown signal '${name}'`);
    if (isTopPort(name) && s.dir === 'input')
      throw new SynthError(`assignment to input port '${name}'`);
    if (wires.has(name)) throw new SynthError(`'${name}' has two combinational drivers`);
    wires.set(name, net);
  };

  for (const m of design.memories.values())
    if (m.width > 32) throw new SynthError(`memory '${m.name}' has words wider than 32 bits`);

  // `reg [7:0] K = 5;` that nothing ever writes is a constant. On a register
  // that is written, the value is a power-on state this flow does not carry
  // into the flop, so it is refused rather than dropped.
  const written = new Set<string>();
  for (const p of design.processes) collectWrites(p.body, written, design);
  const constants = design.inits.filter((a) => {
    if (a.lv.mem) {
      if (!a.lv.sel || a.lv.sel.type !== 'bit') {
        throw new SynthError(`memory initializer on '${a.lv.name}' requires a word index`);
      }
      if (hasXZ(a.expr)) throw new SynthError(`x/z digits in initial write to '${a.lv.name}'`);
      let idx: number, value: number;
      try {
        idx = evalConst(a.lv.sel.idx, NO_PARAMS);
        const [vw, vs] = assignCtx(a.lv, a.expr, { design });
        value = evalConst(a.expr, NO_PARAMS, undefined, vw, vs);
      } catch {
        throw new SynthError(`non-constant initial write to '${a.lv.name}'`);
      }
      const m = design.memories.get(a.lv.name);
      if (!m) throw new SynthError(`initial write to unknown memory '${a.lv.name}'`);
      let list = roms.get(a.lv.name);
      if (!list) roms.set(a.lv.name, (list = []));
      list.push({ idx, value: (value & maskOf(m.width)) >>> 0 });
      return false;
    }
    if (written.has(a.lv.name))
      throw new SynthError(
        `register '${a.lv.name}' has a declaration initializer — give it a reset value instead`,
      );
    if (collectReads(a.expr, design, new Set()).size)
      throw new SynthError(`non-constant initializer of '${a.lv.name}'`);
    return true;
  });

  interface PartialSlice {
    lsb: number;
    msb: number;
    net: number;
  }
  const partialWires = new Map<string, PartialSlice[]>();

  for (const a of [...design.assigns, ...constants]) {
    if (a.lv.parts)
      throw new SynthError('left-hand concatenation assignment is not supported in synthesis');
    if (a.lv.mem)
      throw new SynthError(`continuous assign to memory '${a.lv.name}' is not synthesizable`);
    if (a.lv.sel) {
      const s = design.signals.get(a.lv.name);
      if (!s) throw new SynthError(`assignment to unknown signal '${a.lv.name}'`);
      let lsb: number;
      let width: number;
      if (a.lv.sel.type === 'bit') {
        try {
          lsb = evalConst(a.lv.sel.idx, NO_PARAMS);
          width = 1;
        } catch {
          throw new SynthError(
            `continuous assign to a non-constant bit-select of '${a.lv.name}' (stage 3)`,
          );
        }
      } else if (a.lv.sel.type === 'part') {
        [lsb, width] = partOf(a.lv.sel);
      } else {
        try {
          lsb = evalConst(a.lv.sel.base, NO_PARAMS);
          width = evalConst(a.lv.sel.width, NO_PARAMS);
        } catch {
          throw new SynthError(
            `continuous assign to a variable part-select of '${a.lv.name}' (stage 3)`,
          );
        }
      }
      const msb = lsb + width - 1;
      if (lsb < 0 || msb >= s.width) {
        throw new SynthError(
          `continuous assign select [${msb}:${lsb}] on '${a.lv.name}' is out of bounds`,
        );
      }
      const sliceNet = b.expr(a.expr, ...assignCtx(a.lv, a.expr, b.wctx));
      let list = partialWires.get(a.lv.name);
      if (!list) partialWires.set(a.lv.name, (list = []));
      list.push({ lsb, msb, net: sliceNet });
      continue;
    }
    drive(a.lv.name, b.expr(a.expr, ...assignCtx(a.lv, a.expr, b.wctx)));
  }

  for (const p of design.processes) {
    if (p.kind === 'edge') execEdge(b, p);
    else if (p.kind === 'comb') {
      const { lv, expr } = combTarget(p);
      drive(lv.name, b.expr(expr, ...assignCtx(lv, expr, b.wctx)));
    } else if (p.kind === 'initial') romInit(design, p.body, roms);
    else throw new SynthError('free-running process (testbench construct)');
  }

  // F218: decompose whole-vector assignments that read slices of themselves
  // (e.g. Gray-to-binary `assign b = g ^ {1'b0, b[7:1]};`) into per-bit partial
  // slices when the self-dependent spine is bitwise/concat/mux.
  const prodByOut = new Map<number, Cell>();
  for (const c of b.cells) prodByOut.set(c.out, c);

  const unsplitSelfSlice = new Set<string>();
  for (const [name, rootNet] of [...wires.entries()]) {
    const sig = design.signals.get(name);
    if (!sig || sig.width <= 1 || partialWires.has(name)) continue;

    // Check which nets in `rootNet`'s local cell cone read `name` (via slice or whole/bitsel).
    const depMemo = new Map<number, 'none' | 'slice' | 'whole'>();
    const classifyDep = (netId: number): 'none' | 'slice' | 'whole' => {
      const hit = depMemo.get(netId);
      if (hit !== undefined) return hit;
      const c = prodByOut.get(netId);
      if (!c) {
        depMemo.set(netId, 'none');
        return 'none';
      }
      if ((c.kind === 'sig' || c.kind === 'bitsel') && c.name === name) {
        depMemo.set(netId, 'whole');
        return 'whole';
      }
      if (c.kind === 'slice' && c.name === name) {
        depMemo.set(netId, 'slice');
        return 'slice';
      }
      let res: 'none' | 'slice' | 'whole' = 'none';
      for (const inp of cellIns(c)) {
        const d = classifyDep(inp);
        if (d === 'whole') {
          res = 'whole';
          break;
        }
        if (d === 'slice') res = 'slice';
      }
      depMemo.set(netId, res);
      return res;
    };

    if (classifyDep(rootNet) !== 'slice') continue;

    const helperByNet = new Map<number, string>();
    const bitMemo = new Map<string, number | null>();
    const extractBit = (netId: number, bit: number): number | null => {
      const key = `${netId}:${bit}`;
      if (bitMemo.has(key)) return bitMemo.get(key)!;
      const netInfo = b.nets[netId];
      if (bit >= netInfo.width) {
        const res = netInfo.signed ? extractBit(netId, netInfo.width - 1) : b.constN(0, 1, false);
        bitMemo.set(key, res);
        return res;
      }
      if (classifyDep(netId) === 'none') {
        if (netInfo.width === 1 && bit === 0) {
          bitMemo.set(key, netId);
          return netId;
        }
        const c0 = prodByOut.get(netId);
        if (c0?.kind === 'const') {
          const bv = c0.bigValue ?? BigInt(c0.value >>> 0);
          const res = b.constN(Number((bv >> BigInt(bit)) & 1n), 1, false);
          bitMemo.set(key, res);
          return res;
        }
        if (c0?.kind === 'sig') {
          const s0 = design.signals.get(c0.name);
          const sw = s0?.width ?? netInfo.width;
          if (bit >= sw) {
            const res = s0?.signed ? extractBit(netId, sw - 1) : b.constN(0, 1, false);
            bitMemo.set(key, res);
            return res;
          }
          const out = b.net(1, false);
          const sc: Cell = { kind: 'slice', name: c0.name, msb: bit, lsb: bit, out };
          b.cells.push(sc);
          prodByOut.set(out, sc);
          bitMemo.set(key, out);
          return out;
        }
        if (c0?.kind === 'slice') {
          const w0 = c0.msb - c0.lsb + 1;
          if (bit >= w0) {
            const res = b.constN(0, 1, false);
            bitMemo.set(key, res);
            return res;
          }
          const out = b.net(1, false);
          const sc: Cell = {
            kind: 'slice',
            name: c0.name,
            msb: c0.lsb + bit,
            lsb: c0.lsb + bit,
            out,
          };
          b.cells.push(sc);
          prodByOut.set(out, sc);
          bitMemo.set(key, out);
          return out;
        }
        let hName = helperByNet.get(netId);
        if (!hName) {
          hName = allocHelperWire(netId);
          helperByNet.set(netId, hName);
        }
        const out = b.net(1, false);
        const sc: Cell = { kind: 'slice', name: hName, msb: bit, lsb: bit, out };
        b.cells.push(sc);
        prodByOut.set(out, sc);
        bitMemo.set(key, out);
        return out;
      }

      const c = prodByOut.get(netId);
      if (!c) {
        bitMemo.set(key, null);
        return null;
      }
      let res: number | null = null;
      switch (c.kind) {
        case 'slice': {
          const idx = c.lsb + bit;
          if (idx <= c.msb) {
            const out = b.net(1, false);
            const sc: Cell = { kind: 'slice', name: c.name, msb: idx, lsb: idx, out };
            b.cells.push(sc);
            prodByOut.set(out, sc);
            res = out;
          } else {
            res = b.constN(0, 1, false);
          }
          break;
        }
        case 'cast':
          res = extractBit(c.a, bit);
          break;
        case 'concat': {
          let offset = 0;
          for (let i = c.parts.length - 1; i >= 0; i--) {
            const p = c.parts[i];
            if (bit < offset + p.width) {
              res = extractBit(p.net, bit - offset);
              break;
            }
            offset += p.width;
          }
          if (res === null && bit >= offset) res = b.constN(0, 1, false);
          break;
        }
        case 'repl':
          res =
            bit < c.count * c.partWidth
              ? extractBit(c.part, bit % c.partWidth)
              : b.constN(0, 1, false);
          break;
        case 'un':
          if (c.op === '~') {
            const sub = extractBit(c.a, bit);
            if (sub !== null) {
              const out = b.net(1, false);
              const uc: Cell = { kind: 'un', op: '~', a: sub, out };
              b.cells.push(uc);
              prodByOut.set(out, uc);
              res = out;
            }
          }
          break;
        case 'bin':
          if (['&', '|', '^', '~^', '^~'].includes(c.op)) {
            const la = extractBit(c.a, bit);
            const rb = extractBit(c.b, bit);
            if (la !== null && rb !== null) {
              const out = b.net(1, false);
              const bc: Cell = { kind: 'bin', op: c.op, a: la, b: rb, out };
              b.cells.push(bc);
              prodByOut.set(out, bc);
              res = out;
            }
          }
          break;
        case 'mux':
          if (classifyDep(c.sel) === 'none') {
            const tb = extractBit(c.t, bit);
            const fb = extractBit(c.f, bit);
            if (tb !== null && fb !== null) {
              res = b.mux(c.sel, tb, fb, 1, false);
              const mc = b.cells[b.cells.length - 1];
              if (mc) prodByOut.set(mc.out, mc);
            }
          }
          break;
      }
      bitMemo.set(key, res);
      return res;
    };

    const bitSlices: PartialSlice[] = [];
    let ok = true;
    for (let bit = 0; bit < sig.width; bit++) {
      const bn = extractBit(rootNet, bit);
      if (bn === null) {
        ok = false;
        break;
      }
      bitSlices.push({ lsb: bit, msb: bit, net: bn });
    }
    if (ok) {
      wires.delete(name);
      partialWires.set(name, bitSlices);
    } else {
      unsplitSelfSlice.add(name);
    }
  }

  // Validate coverage/non-overlap of all slice-assigned wires first, then
  // route `slice` reads on `partialWires` directly to the underlying slice
  // drivers so acyclic cross-bit ripple chains (`c[0] -> fa -> c[1] -> ...`)
  // do not create false whole-vector loops (F218).
  const validatedPartials = new Map<string, PartialSlice[]>();
  for (const [name, slices] of partialWires) {
    const s = design.signals.get(name)!;
    if (wires.has(name)) throw new SynthError(`'${name}' has two combinational drivers`);
    const covered = new Uint8Array(s.width);
    for (const sl of slices) {
      for (let bit = sl.lsb; bit <= sl.msb; bit++) {
        if (covered[bit]) throw new SynthError(`'${name}[${bit}]' has two combinational drivers`);
        covered[bit] = 1;
      }
    }
    for (let bit = 0; bit < s.width; bit++) {
      if (!covered[bit]) {
        throw new SynthError(
          `continuous assign to '${name}' leaves bit ${bit} undriven (partial vector assign)`,
        );
      }
    }
    validatedPartials.set(
      name,
      [...slices].sort((x, y) => y.msb - x.msb),
    );
  }

  const sliceHelperWire = new Map<PartialSlice, string>();
  const resolvePartialRange = (name: string, msb: number, lsb: number): number => {
    const sorted = validatedPartials.get(name)!;
    const parts: { net: number; width: number }[] = [];
    for (const sl of sorted) {
      if (sl.msb < lsb || sl.lsb > msb) continue;
      const lo = Math.max(lsb, sl.lsb);
      const hi = Math.min(msb, sl.msb);
      const w = hi - lo + 1;
      if (lo === sl.lsb && hi === sl.msb) {
        parts.push({ net: sl.net, width: w });
      } else {
        let hName = sliceHelperWire.get(sl);
        if (!hName) {
          hName = allocHelperWire(sl.net);
          sliceHelperWire.set(sl, hName);
        }
        const out = b.net(w, false);
        b.cells.push({
          kind: 'slice',
          name: hName,
          msb: hi - sl.lsb,
          lsb: lo - sl.lsb,
          out,
        });
        parts.push({ net: out, width: w });
      }
    }
    if (parts.length === 1) {
      const p = parts[0];
      return b.ext(p.net, p.width, false);
    }
    const totalW = parts.reduce((acc, p) => acc + p.width, 0);
    const out = b.net(totalW, false);
    b.cells.push({ kind: 'concat', parts, out });
    return out;
  };

  const netTrail = new Map<number, string>();
  if (validatedPartials.size > 0) {
    const cellCount = b.cells.length;
    for (let i = 0; i < cellCount; i++) {
      const c = b.cells[i];
      if (c.kind === 'slice' && validatedPartials.has(c.name)) {
        const sig = design.signals.get(c.name)!;
        const hi = Math.min(c.msb, sig.width - 1);
        const lo = Math.max(c.lsb, 0);
        if (hi >= lo) {
          const resolved = resolvePartialRange(c.name, hi, lo);
          netTrail.set(c.out, c.name);
          b.cells[i] = { kind: 'cast', a: resolved, out: c.out };
        }
      }
    }
  }

  for (const [name, sorted] of validatedPartials) {
    const s = design.signals.get(name)!;
    if (sorted.length === 1 && sorted[0].lsb === 0 && sorted[0].msb === s.width - 1) {
      drive(name, sorted[0].net);
    } else {
      const parts = sorted.map((sl) => ({ net: sl.net, width: sl.msb - sl.lsb + 1 }));
      const out = b.net(s.width, s.signed);
      b.cells.push({ kind: 'concat', parts, out });
      drive(name, out);
    }
  }

  for (const f of b.dffs)
    if (wires.has(f.q)) throw new SynthError(`'${f.q}' has both a comb driver and a flop`);

  const orderedCells = topoSortCells(b.cells, b.nets.length, wires, netTrail, unsplitSelfSlice);

  // signals read by cells but never driven, flopped, or declared as top-level
  // ports still need declarations in the emitted module (F5)
  const declared = new Set<string>([...wires.keys(), ...b.dffs.map((f) => f.q)]);
  for (const sig of design.signals.values()) {
    if (isTopPort(sig.name) && sig.dir) declared.add(sig.name);
  }
  const externs: { name: string; width: number; signed: boolean; reg: boolean }[] = [];
  const seen = new Set<string>();
  const extern = (name: string | null): void => {
    if (!name || declared.has(name) || seen.has(name)) return;
    seen.add(name);
    const s = design.signals.get(name);
    if (!s) throw new SynthError(`unknown signal '${name}'`);
    externs.push({ name, width: s.width, signed: s.signed, reg: s.kind === 'reg' });
  };
  for (const c of orderedCells)
    extern(c.kind === 'sig' || c.kind === 'slice' || c.kind === 'bitsel' ? c.name : null);
  // clocks and resets are read too, even when no cell mentions them (F16)
  for (const f of b.dffs) {
    extern(f.clk);
    if (f.arst) extern(f.arst.sig);
  }
  for (const m of b.memWrites) extern(m.clk);

  const ports = [];
  for (const name of design.order) {
    const s = design.signals.get(name)!;
    if (s.dir === 'inout') throw new SynthError(`inout port '${name}' (tristate, stage 3+)`);
    if (isTopPort(name) && s.dir) {
      ports.push({ name, dir: s.dir, width: s.width, signed: s.signed });
    }
  }

  return {
    name: design.name,
    ports,
    wires: [...wires].map(([name, net]) => {
      const s = design.signals.get(name) ?? synthWireMeta.get(name)!;
      return { name, width: s.width, signed: s.signed, drive: net };
    }),
    regs: b.dffs.map((f) => {
      const s = design.signals.get(f.q)!;
      return { name: f.q, width: s.width, signed: s.signed };
    }),
    externs,
    memories: [...design.memories.values()].map((m) => ({
      name: m.name,
      width: m.width,
      size: m.size,
      base: m.base,
      signed: m.signed,
      init: roms.get(m.name) ?? [],
    })),
    nets: b.nets,
    cells: orderedCells,
    dffs: b.dffs,
    memWrites: b.memWrites,
  };
}
