// Elaborated Design -> Netlist (ROADMAP stage 1 + Tier 5 SV synthesis).
// The width/signedness calculus is the kernel's own context-determined
// calculus (D14: single-sourced via selfWidth/selfSigned/assignCtx/caseCtx).
// Equivalence with the source holds for resolved (0/1) control conditions:
// an x condition behaves differently under if/case than under the mux tree
// it lowers to (D17). Each context group builds cells at the group's width
// and signedness; leaves extend into their context exactly as the evaluators
// do, so the emitted netlist means the same thing to our kernel, to Icarus,
// and to the original.
import type { Case, Expr, Select } from '@owaveform/grammar';
import type {
  Design,
  ProcDef,
  RtExpr,
  RtFunction,
  RtLValue,
  RtStmt,
  WidthCtx,
} from '@owaveform/kernel';
import {
  assignCtx,
  caseCtx,
  cmpCtx,
  collectReads,
  collectWrites,
  constToNum,
  evalConst,
  evalConstPlanesInContext,
  evalInContext,
  isPureConstAllowXZ,
  lvalueWidth,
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
const MAX_FOR_UNROLL = 1024;

interface ConstLoopVar {
  bits: bigint;
  width: number;
  signed: boolean;
}

interface CombVarState {
  net: number;
  width: number;
  signed: boolean;
  twoState: boolean;
  /** Bitmask of bits [0..width-1] assigned on EVERY path reaching here. */
  defined: bigint;
  /** Bitmask of bits [0..width-1] assigned on AT LEAST ONE path reaching here. */
  touched: bigint;
}

type VarEnv = Map<string, CombVarState>;

interface EvalFrame {
  wctx: WidthCtx;
  env: VarEnv;
  outerCombEnv?: VarEnv | null;
  kind: 'fn' | 'comb';
  fnName?: string;
  /** Static function locals written anywhere in fn.body (must be written before read). */
  staticWritten?: ReadonlySet<string>;
}

interface PartialSlice {
  lsb: number;
  msb: number;
  net: number;
}

type ResolvedSelect =
  { kind: 'const'; lo: number; width: number } | { kind: 'dyn'; baseExpr: RtExpr; width: number };

function sliceMask(totalWidth: number, lo: number, sliceWidth: number): bigint {
  if (lo >= totalWidth || lo + sliceWidth <= 0) return 0n;
  const start = Math.max(0, lo);
  const end = Math.min(totalWidth, lo + sliceWidth);
  return maskConst(end - start) << BigInt(start);
}

function scrubNode<T extends object>(node: T): T {
  const r = node as Record<string, unknown>;
  delete r._sw;
  delete r._ss;
  delete r._cc;
  delete r._ac;
  delete r._wd;
  delete r._bl;
  delete r._cl;
  delete r._cls;
  delete r._sz;
  delete r._sc;
  return node;
}

function substLoopConsts(e: RtExpr, overlay: ReadonlyMap<string, ConstLoopVar>): RtExpr {
  if (overlay.size === 0) return e;
  switch (e.type) {
    case 'num':
    case 'str':
      return e;
    case 'id': {
      const hit = overlay.get(e.name);
      if (!hit) return e;
      return constToNum({
        bits: hit.bits & maskConst(hit.width),
        width: hit.width,
        signed: hit.signed,
        sized: true,
      });
    }
    case 'sel': {
      const subSel = substLoopSelect(e.sel, overlay);
      const hit = overlay.get(e.name);
      if (!hit) {
        return subSel === e.sel ? e : scrubNode({ ...e, sel: subSel });
      }
      if (subSel.type === 'part') {
        const [lo, w] = partOf(subSel);
        const bits = extractConstBits(hit.bits & maskConst(hit.width), hit.width, lo, w);
        return constToNum({ bits, width: w, signed: false, sized: true });
      }
      const w = subSel.type === 'bit' ? 1 : evalConst(subSel.width, NO_PARAMS);
      const baseExpr = subSel.type === 'bit' ? subSel.idx : subSel.base;
      const baseNum = constToNum({
        bits: hit.bits & maskConst(hit.width),
        width: hit.width,
        signed: false,
        sized: true,
      });
      return scrubNode({
        type: 'cast',
        target: { kind: 'resolved', width: w, signed: false, twoState: true },
        expr: { type: 'bin', op: '>>', l: baseNum, r: baseExpr as Expr },
      });
    }
    case 'memread': {
      const idx = substLoopConsts(e.idx, overlay);
      return idx === e.idx ? e : scrubNode({ ...e, idx });
    }
    case 'cast': {
      const inner = substLoopConsts(e.expr, overlay);
      return inner === e.expr ? e : scrubNode({ ...e, expr: inner as Expr });
    }
    case 'un': {
      const inner = substLoopConsts(e.e, overlay);
      return inner === e.e ? e : scrubNode({ ...e, e: inner as Expr });
    }
    case 'bin': {
      const l = substLoopConsts(e.l, overlay);
      const r = substLoopConsts(e.r, overlay);
      return l === e.l && r === e.r ? e : scrubNode({ ...e, l: l as Expr, r: r as Expr });
    }
    case 'cond': {
      const c = substLoopConsts(e.c, overlay);
      const t = substLoopConsts(e.t, overlay);
      const f = substLoopConsts(e.f, overlay);
      return c === e.c && t === e.t && f === e.f
        ? e
        : scrubNode({ ...e, c: c as Expr, t: t as Expr, f: f as Expr });
    }
    case 'concat': {
      let changed = false;
      const parts = e.parts.map((p) => {
        const sp = substLoopConsts(p, overlay) as Expr;
        if (sp !== p) changed = true;
        return sp;
      });
      return changed ? scrubNode({ ...e, parts }) : e;
    }
    case 'repl': {
      const count = substLoopConsts(e.count, overlay) as Expr;
      let changed = count !== e.count;
      const parts = e.parts.map((p) => {
        const sp = substLoopConsts(p, overlay) as Expr;
        if (sp !== p) changed = true;
        return sp;
      });
      return changed ? scrubNode({ ...e, count, parts }) : e;
    }
    case 'call': {
      let changed = false;
      const args = e.args.map((a) => {
        const sa = substLoopConsts(a, overlay) as Expr;
        if (sa !== a) changed = true;
        return sa;
      });
      return changed ? scrubNode({ ...e, args }) : e;
    }
    case 'sys': {
      if (!e.args) return e;
      let changed = false;
      const args = e.args.map((a) => {
        const sa = substLoopConsts(a, overlay) as Expr;
        if (sa !== a) changed = true;
        return sa;
      });
      return changed ? scrubNode({ ...e, args }) : e;
    }
    default:
      return e;
  }
}

function substLoopSelect(sel: Select, overlay: ReadonlyMap<string, ConstLoopVar>): Select {
  if (overlay.size === 0) return sel;
  if (sel.type === 'bit') {
    const idx = substLoopConsts(sel.idx, overlay) as Expr;
    return idx === sel.idx ? sel : { type: 'bit', idx };
  }
  if (sel.type === 'part') {
    const msb = substLoopConsts(sel.msb, overlay) as Expr;
    const lsb = substLoopConsts(sel.lsb, overlay) as Expr;
    return msb === sel.msb && lsb === sel.lsb ? sel : { type: 'part', msb, lsb };
  }
  const base = substLoopConsts(sel.base, overlay) as Expr;
  const width = substLoopConsts(sel.width, overlay) as Expr;
  return base === sel.base && width === sel.width ? sel : { type: sel.type, base, width };
}

function substLoopLValue(lv: RtLValue, overlay: ReadonlyMap<string, ConstLoopVar>): RtLValue {
  if (overlay.size === 0) return lv;
  if (lv.parts) {
    return { ...lv, parts: lv.parts.map((p) => substLoopLValue(p, overlay)) };
  }
  if (!lv.sel) return lv;
  const sel = substLoopSelect(lv.sel, overlay);
  return sel === lv.sel ? lv : { ...lv, sel };
}

function extractConstBits(val: bigint, width: number, lo: number, sliceW: number): bigint {
  if (lo >= width || lo + sliceW <= 0) return 0n;
  const shifted = lo >= 0 ? val >> BigInt(lo) : val << BigInt(-lo);
  const validHi = Math.min(sliceW, width - lo);
  const clamped = validHi < sliceW ? shifted & maskConst(validHi) : shifted;
  return clamped & maskConst(sliceW);
}

class Builder {
  nets: Net[] = [];
  cells: Cell[] = [];
  dffs: Dff[] = [];
  memWrites: MemWrite[] = [];
  /** named signal -> net carrying its (pre-edge / external) value */
  private sigNets = new Map<string, number>();
  private constNets = new Map<string, number>();
  readonly baseWctx: WidthCtx;
  readonly constOverlay = new Map<string, ConstLoopVar>();
  readonly frames: EvalFrame[] = [];
  readonly callStack = new Set<string>();

  constructor(readonly design: Design) {
    this.baseWctx = { design };
  }

  get wctx(): WidthCtx {
    return this.frames.length > 0 ? this.frames[this.frames.length - 1].wctx : this.baseWctx;
  }

  get topFrame(): EvalFrame | undefined {
    return this.frames.length > 0 ? this.frames[this.frames.length - 1] : undefined;
  }

  subst(e: RtExpr): RtExpr {
    return this.constOverlay.size > 0 ? substLoopConsts(e, this.constOverlay) : e;
  }

  substLv(lv: RtLValue): RtLValue {
    return this.constOverlay.size > 0 ? substLoopLValue(lv, this.constOverlay) : lv;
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

  /** Coerce a net to an exact variable storage width and signedness `(W, S)`
   * (truncating high bits when wider, extending by source sign when narrower). */
  coerceToVar(net: number, W: number, S: boolean): number {
    const src = this.nets[net];
    if (src.width === W && src.signed === S) return net;
    if (src.width >= W) {
      const out = this.net(W, S);
      this.cells.push({ kind: 'cast', a: net, out });
      return out;
    }
    const widened = this.ext(net, W, src.signed);
    const wInfo = this.nets[widened];
    if (wInfo.width === W && wInfo.signed === S) return widened;
    const out = this.net(W, S);
    this.cells.push({ kind: 'cast', a: widened, out });
    return out;
  }

  /** Extract constant bit range `[lo, lo + cw)` from an arbitrary net of width `baseW`
   * onto an unsigned net of width `cw` (out-of-bounds bits read 0). */
  sliceConstFromNet(baseNet: number, baseW: number, lo: number, cw: number): number {
    const uBase = this.coerceToVar(baseNet, baseW, false);
    if (lo >= baseW || lo + cw <= 0) return this.constN(0, cw, false);
    if (lo === 0 && cw === baseW) return uBase;

    const validLo = Math.max(0, lo);
    const validHi = Math.min(baseW, lo + cw);
    const validW = validHi - validLo;

    let mid = uBase;
    if (validLo > 0) {
      const shifted = this.net(baseW, false);
      this.cells.push({
        kind: 'bin',
        op: '>>',
        a: uBase,
        b: this.constN(validLo, 32, false),
        out: shifted,
      });
      mid = shifted;
    }
    if (this.nets[mid].width !== validW) {
      const trunc = this.net(validW, false);
      this.cells.push({ kind: 'cast', a: mid, out: trunc });
      mid = trunc;
    }

    const lowPad = validLo - lo;
    const highPad = lo + cw - validHi;
    if (lowPad === 0 && highPad === 0) return mid;

    const parts: { net: number; width: number }[] = [];
    if (highPad > 0) parts.push({ net: this.constN(0, highPad, false), width: highPad });
    parts.push({ net: mid, width: validW });
    if (lowPad > 0) parts.push({ net: this.constN(0, lowPad, false), width: lowPad });
    const out = this.net(cw, false);
    this.cells.push({ kind: 'concat', parts, out });
    return out;
  }

  /** Extract dynamic bit/indexed-part range `[baseNet, baseNet + cw)` from `baseVecNet`. */
  sliceDynFromNet(baseVecNet: number, baseW: number, idxNet: number, cw: number): number {
    const uBase = this.coerceToVar(baseVecNet, baseW, false);
    const shifted = this.net(baseW, false);
    this.cells.push({ kind: 'bin', op: '>>', a: uBase, b: idxNet, out: shifted });
    let out = shifted;
    if (cw !== baseW) {
      out = this.net(cw, false);
      this.cells.push({ kind: 'cast', a: shifted, out });
    }
    if (this.nets[idxNet].signed) {
      const neg = this.net(1, false);
      this.cells.push({
        kind: 'bin',
        op: '<',
        a: idxNet,
        b: this.constN(0, this.nets[idxNet].width, true),
        out: neg,
      });
      out = this.mux(neg, this.constN(0, cw, false), out, cw, false);
    }
    return out;
  }

  /** Splice `valNet` (width `cw`) into `curNet` (`sigW`, `sigS`) at constant `[lo, lo + cw)`. */
  insertConstSlice(
    curNet: number,
    sigW: number,
    sigS: boolean,
    lo: number,
    cw: number,
    valNet: number,
  ): number {
    const curU = this.coerceToVar(curNet, sigW, false);
    let valU = this.coerceToVar(valNet, cw, false);
    if (lo >= sigW || lo + cw <= 0) return this.coerceToVar(curU, sigW, sigS);

    let effLo = lo;
    let effW = cw;
    if (effLo < 0) {
      valU = this.sliceConstFromNet(valU, effW, -effLo, effW + effLo);
      effW += effLo;
      effLo = 0;
    }
    if (effLo + effW > sigW) {
      effW = sigW - effLo;
      valU = this.coerceToVar(valU, effW, false);
    }
    if (effLo === 0 && effW === sigW) return this.coerceToVar(valU, sigW, sigS);

    const parts: { net: number; width: number }[] = [];
    if (effLo + effW < sigW) {
      const hiW = sigW - (effLo + effW);
      parts.push({ net: this.sliceConstFromNet(curU, sigW, effLo + effW, hiW), width: hiW });
    }
    parts.push({ net: valU, width: effW });
    if (effLo > 0) {
      parts.push({ net: this.sliceConstFromNet(curU, sigW, 0, effLo), width: effLo });
    }
    const out = this.net(sigW, sigS);
    this.cells.push({ kind: 'concat', parts, out });
    return out;
  }

  /** Splice `valNet` (width `cw`) into `curNet` (`sigW`, `sigS`) at dynamic offset `idxNet`. */
  insertDynSlice(
    curNet: number,
    sigW: number,
    sigS: boolean,
    idxNet: number,
    cw: number,
    valNet: number,
  ): number {
    const curU = this.coerceToVar(curNet, sigW, false);
    const valU = this.coerceToVar(valNet, cw, false);
    const maskWide = this.constBig(maskConst(cw), sigW, false);
    const shiftedMask = this.net(sigW, false);
    this.cells.push({ kind: 'bin', op: '<<', a: maskWide, b: idxNet, out: shiftedMask });
    const invMask = this.net(sigW, false);
    this.cells.push({ kind: 'un', op: '~', a: shiftedMask, out: invMask });
    const cleared = this.net(sigW, false);
    this.cells.push({ kind: 'bin', op: '&', a: curU, b: invMask, out: cleared });
    const valWide = this.ext(valU, sigW, false);
    const shiftedVal = this.net(sigW, false);
    this.cells.push({ kind: 'bin', op: '<<', a: valWide, b: idxNet, out: shiftedVal });
    const merged = this.net(sigW, sigS);
    this.cells.push({ kind: 'bin', op: '|', a: cleared, b: shiftedVal, out: merged });
    if (this.nets[idxNet].signed) {
      const neg = this.net(1, false);
      this.cells.push({
        kind: 'bin',
        op: '<',
        a: idxNet,
        b: this.constN(0, this.nets[idxNet].width, true),
        out: neg,
      });
      return this.mux(neg, this.coerceToVar(curU, sigW, sigS), merged, sigW, sigS);
    }
    return merged;
  }

  /** Try evaluating `e` as a pure compile-time 2-state constant in `(W, S)`,
   * taking active loop iterator constants into account. Returns null if runtime. */
  tryEvalConst(
    e0: RtExpr,
    W?: number,
    S?: boolean,
  ): { bits: bigint; width: number; signed: boolean } | null {
    const e = this.subst(e0);
    if (hasXZ(e)) return null;
    const reads = collectReads(e, this.design, new Set());
    if (reads.size > 0) return null;
    const frame = this.topFrame;
    if (frame && exprMentionsAny(e, frame.env)) return null;
    if (frame?.outerCombEnv && exprMentionsAny(e, frame.outerCombEnv)) return null;
    try {
      const ew = W ?? selfWidth(e, this.wctx);
      const es = S ?? selfSigned(e, this.wctx);
      const bits = evalInContext(e as Expr, ew, es, new Map()) & maskConst(ew);
      return { bits, width: ew, signed: es };
    } catch {
      return null;
    }
  }

  tryEvalSignedInt(e0: RtExpr): number | null {
    const r = this.tryEvalConst(e0);
    if (!r) return null;
    const sv = r.signed || r.width >= 32 ? BigInt.asIntN(r.width, r.bits) : r.bits;
    if (sv < -1_000_000n || sv > 1_000_000n) return null;
    return Number(sv);
  }

  resolveSelect(sel0: Select): ResolvedSelect {
    const sel = this.constOverlay.size > 0 ? substLoopSelect(sel0, this.constOverlay) : sel0;
    if (sel.type === 'bit') {
      const idx = this.tryEvalSignedInt(sel.idx);
      if (idx !== null) return { kind: 'const', lo: idx, width: 1 };
      return { kind: 'dyn', baseExpr: sel.idx, width: 1 };
    }
    if (sel.type === 'part') {
      const [lo, width] = partOf(sel);
      return { kind: 'const', lo, width };
    }
    const cw = evalConst(sel.width, NO_PARAMS);
    const base = this.tryEvalSignedInt(sel.base);
    if (base !== null) {
      const lo = sel.type === 'minus' ? base - cw + 1 : base;
      return { kind: 'const', lo, width: cw };
    }
    if (sel.type === 'minus') {
      const baseSub: RtExpr = scrubNode({
        type: 'bin',
        op: '-',
        l: sel.base as Expr,
        r: constToNum({
          bits: BigInt(cw - 1),
          width: 32,
          signed: true,
          sized: true,
        }),
      });
      return { kind: 'dyn', baseExpr: baseSub, width: cw };
    }
    return { kind: 'dyn', baseExpr: sel.base, width: cw };
  }

  varMeta(name: string): { width: number; signed: boolean; twoState: boolean } {
    const frame = this.topFrame;
    const fv = frame?.env.get(name) ?? frame?.outerCombEnv?.get(name);
    if (fv) return { width: fv.width, signed: fv.signed, twoState: fv.twoState };
    const lw = frame?.wctx.LW?.[name];
    if (lw !== undefined) {
      return { width: lw, signed: !!frame?.wctx.LS?.[name], twoState: false };
    }
    const s = this.design.signals.get(name);
    if (!s) throw new SynthError(`unknown signal '${name}'`);
    if (s.width > MAX_SYNTH_SIGNAL_WIDTH) {
      throw new SynthError(
        `signal '${name}' exceeds maximum synthesizable width (${MAX_SYNTH_SIGNAL_WIDTH} bits)`,
      );
    }
    return { width: s.width, signed: s.signed, twoState: s.twoState };
  }

  /** Convert any multi-bit net to a 1-bit boolean condition net (`net != 0`). */
  bool1(net: number): number {
    if (this.nets[net].width === 1 && !this.nets[net].signed) return net;
    const out = this.net(1, false);
    this.cells.push({ kind: 'un', op: '|', a: net, out });
    return out;
  }

  /** Build cells for an expression in context (W, S); defaults to its own. */
  expr(e0: RtExpr, W?: number, S?: boolean): number {
    const e = this.subst(e0);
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
      case 'id': {
        const frame = this.topFrame;
        const fv = frame?.env.get(e.name);
        if (fv) {
          const full = maskConst(fv.width);
          if (frame!.kind === 'fn') {
            if (frame!.staticWritten?.has(e.name) && (fv.defined & full) !== full) {
              throw new SynthError(
                `function '${frame!.fnName}' reads static local '${e.name}' before assigning it`,
              );
            }
            return this.ext(fv.net, W, sx);
          }
          // In `always_comb`: forward in-block value when all bits are defined;
          // reject if partially touched (latched); fall through to named wire if untouched.
          if ((fv.defined & full) === full) {
            return this.ext(fv.net, W, sx);
          }
          if (fv.touched !== 0n) {
            throw new SynthError(`inferred latch on '${e.name}' in combinational process`);
          }
        } else if (frame?.kind === 'fn' && frame.outerCombEnv) {
          const ov = frame.outerCombEnv.get(e.name);
          if (ov) {
            const full = maskConst(ov.width);
            if ((ov.defined & full) === full) {
              return this.ext(ov.net, W, sx);
            }
            if (ov.touched !== 0n) {
              throw new SynthError(`inferred latch on '${e.name}' in combinational process`);
            }
          }
        }
        return this.ext(this.sig(e.name), W, sx);
      }
      case 'sel': {
        const frame = this.topFrame;
        const fv = frame?.env.get(e.name);
        const rsel = this.resolveSelect(e.sel);
        if (fv) {
          if (rsel.kind === 'const') {
            const need = sliceMask(fv.width, rsel.lo, rsel.width);
            if (frame!.kind === 'fn') {
              if (frame!.staticWritten?.has(e.name) && (fv.defined & need) !== need) {
                throw new SynthError(
                  `function '${frame!.fnName}' reads static local '${e.name}' before assigning it`,
                );
              }
              return this.ext(this.sliceConstFromNet(fv.net, fv.width, rsel.lo, rsel.width), W, sx);
            }
            if ((fv.defined & need) === need && (need !== 0n || fv.touched !== 0n)) {
              return this.ext(this.sliceConstFromNet(fv.net, fv.width, rsel.lo, rsel.width), W, sx);
            }
            if ((fv.touched & need) !== 0n) {
              throw new SynthError(`inferred latch on '${e.name}' in combinational process`);
            }
            // Disjoint untouched slice on a named module signal falls through to named `slice`.
          } else {
            const full = maskConst(fv.width);
            if (frame!.kind === 'fn') {
              if (frame!.staticWritten?.has(e.name) && (fv.defined & full) !== full) {
                throw new SynthError(
                  `function '${frame!.fnName}' reads static local '${e.name}' before assigning it`,
                );
              }
              const idxNet = this.expr(rsel.baseExpr);
              return this.ext(this.sliceDynFromNet(fv.net, fv.width, idxNet, rsel.width), W, sx);
            }
            if ((fv.defined & full) === full) {
              const idxNet = this.expr(rsel.baseExpr);
              return this.ext(this.sliceDynFromNet(fv.net, fv.width, idxNet, rsel.width), W, sx);
            }
            if (fv.touched !== 0n) {
              throw new SynthError(`inferred latch on '${e.name}' in combinational process`);
            }
          }
        } else if (frame?.kind === 'fn' && frame.outerCombEnv) {
          const ov = frame.outerCombEnv.get(e.name);
          if (ov) {
            if (rsel.kind === 'const') {
              const need = sliceMask(ov.width, rsel.lo, rsel.width);
              if ((ov.defined & need) === need && (need !== 0n || ov.touched !== 0n)) {
                return this.ext(
                  this.sliceConstFromNet(ov.net, ov.width, rsel.lo, rsel.width),
                  W,
                  sx,
                );
              }
              if ((ov.touched & need) !== 0n) {
                throw new SynthError(`inferred latch on '${e.name}' in combinational process`);
              }
            } else {
              const full = maskConst(ov.width);
              if ((ov.defined & full) === full) {
                const idxNet = this.expr(rsel.baseExpr);
                return this.ext(this.sliceDynFromNet(ov.net, ov.width, idxNet, rsel.width), W, sx);
              }
              if (ov.touched !== 0n) {
                throw new SynthError(`inferred latch on '${e.name}' in combinational process`);
              }
            }
          }
        }

        if (e.sel.type === 'bit') {
          // Constant bit-selects lower to static `slice` cells so bit/slice-driven
          // ripple vectors resolve per-bit dependencies cleanly (F218).
          const sig = this.design.signals.get(e.name);
          if (rsel.kind === 'const' && sig && rsel.lo >= 0 && rsel.lo < sig.width) {
            const out = this.net(1, false);
            this.cells.push({ kind: 'slice', name: e.name, msb: rsel.lo, lsb: rsel.lo, out });
            return this.ext(out, W, sx);
          }
          if (rsel.kind === 'const' && sig && (rsel.lo < 0 || rsel.lo >= sig.width)) {
            return this.constN(0, W, sx);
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
          const sig = this.design.signals.get(e.name);
          if (sig && msb >= sig.width) {
            return this.ext(this.sliceConstFromNet(this.sig(e.name), sig.width, lsb, w), W, sx);
          }
          const out = this.net(msb - lsb + 1, false);
          this.cells.push({ kind: 'slice', name: e.name, msb, lsb, out });
          return this.ext(out, W, sx);
        }
        const sig = this.design.signals.get(e.name);
        if (!sig) throw new SynthError(`unknown signal '${e.name}'`);
        if (rsel.kind === 'const') {
          if (rsel.lo >= 0 && rsel.lo + rsel.width <= sig.width) {
            const out = this.net(rsel.width, false);
            this.cells.push({
              kind: 'slice',
              name: e.name,
              msb: rsel.lo + rsel.width - 1,
              lsb: rsel.lo,
              out,
            });
            return this.ext(out, W, sx);
          }
          return this.ext(
            this.sliceConstFromNet(this.sig(e.name), sig.width, rsel.lo, rsel.width),
            W,
            sx,
          );
        }
        const baseVec = this.ext(this.sig(e.name), sig.width, false);
        const shifted = this.net(sig.width, false);
        this.cells.push({
          kind: 'bin',
          op: '>>',
          a: baseVec,
          b: this.expr(rsel.baseExpr),
          out: shifted,
        });
        const out = this.net(rsel.width, false);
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
          if (!isExpr2State(e.r, this.design, this.topFrame?.env)) {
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
      case 'call': {
        const retNet = this.inlineFunctionCall(e.name, e.args, null);
        return this.ext(retNet, W, sx);
      }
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
          const as_ = selfSigned(e.args[0], ctx);
          const rawNet = this.expr(e.args[0], aw, as_);
          const xNet = this.coerceToVar(rawNet, aw, false);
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

  /** Inline a pure combinational function call. When `outerCombEnv` is non-null
   * (statement-level void/discarded function call inside `always_comb`), writes to
   * module signals update `outerCombEnv`; expression calls forbid non-local writes. */
  inlineFunctionCall(fnKey: string, argExprs: RtExpr[], outerCombEnv: VarEnv | null): number {
    const fn = this.design.functions.get(fnKey);
    if (!fn) throw new SynthError(`unknown function '${fnKey}'`);
    if (this.callStack.has(fnKey)) {
      throw new SynthError(`recursive function call '${fn.name}' is not synthesizable`);
    }

    // Evaluate arguments in the caller's frame/context before switching frames.
    const argNets = argExprs.map((a, i) => {
      const inp = fn.inputs[i];
      const iw = inp?.width ?? 32;
      const aw = Math.max(iw, selfWidth(a, this.wctx));
      const as_ = selfSigned(a, this.wctx);
      const raw = this.expr(a, aw, as_);
      return this.coerceToVar(raw, iw, !!inp?.signed);
    });

    const LW: Record<string, number> = Object.create(null);
    const LS: Record<string, boolean> = Object.create(null);
    if (!fn.isVoid) {
      LW[fn.name] = fn.width;
      LS[fn.name] = !!fn.signed;
    }
    for (const inp of fn.inputs) {
      LW[inp.name] = inp.width;
      LS[inp.name] = !!inp.signed;
    }
    for (const loc of fn.locals ?? []) {
      LW[loc.name] = loc.width;
      LS[loc.name] = !!loc.signed;
    }

    const writtenInFn = collectWrites(fn.body, new Set(), this.design);
    const staticWritten = new Set<string>();
    for (const loc of fn.locals ?? []) {
      if (loc.static && writtenInFn.has(loc.name)) {
        if (loc.init) {
          throw new SynthError(
            `function '${fn.name}' mutates initialized static local '${loc.name}' (stateful function is not synthesizable)`,
          );
        }
        staticWritten.add(loc.name);
      }
    }

    const fnEnv: VarEnv = new Map();
    fn.inputs.forEach((inp, i) => {
      const full = maskConst(inp.width);
      fnEnv.set(inp.name, {
        net: argNets[i],
        width: inp.width,
        signed: !!inp.signed,
        twoState: !!inp.twoState,
        defined: full,
        touched: full,
      });
    });
    if (!fn.isVoid) {
      fnEnv.set(fn.name, {
        net: this.constBig(0n, fn.width, !!fn.signed),
        width: fn.width,
        signed: !!fn.signed,
        twoState: !!fn.twoState,
        defined: 0n,
        touched: 0n,
      });
    }
    for (const loc of fn.locals ?? []) {
      fnEnv.set(loc.name, {
        net: this.constBig(0n, loc.width, !!loc.signed),
        width: loc.width,
        signed: !!loc.signed,
        twoState: !!loc.twoState,
        defined: loc.static ? 0n : maskConst(loc.width),
        touched: 0n,
      });
    }

    const savedLoopOverlay = new Map(this.constOverlay);
    this.constOverlay.clear();
    this.callStack.add(fnKey);
    this.frames.push({
      wctx: { design: this.design, LW, LS },
      env: fnEnv,
      outerCombEnv,
      kind: 'fn',
      fnName: fn.name,
      staticWritten,
    });

    try {
      for (const loc of fn.locals ?? []) {
        if (loc.init) {
          applyCombAssign(this, { name: loc.name, sel: null }, loc.init, fnEnv, null, fn);
        }
      }

      const startBranch: PathBranch = { cond: this.constN(1, 1, false), env: fnEnv };
      const out = execSymStmt(this, fn.body, startBranch, {
        fn,
        outerCombEnv,
      });
      const merged = joinPathBranches(this, out.live, out.ret, outerCombEnv);
      if (!merged) {
        throw new SynthError(`function '${fn.name}' has no reachable completion path`);
      }
      if (outerCombEnv && merged.outerEnv) {
        replaceEnvInPlace(outerCombEnv, merged.outerEnv);
      }
      if (fn.isVoid) return this.constN(0, 1, false);

      const retState = merged.env.get(fn.name)!;
      const fullRet = maskConst(fn.width);
      if ((retState.defined & fullRet) !== fullRet && (!fn.automatic || !fn.twoState)) {
        throw new SynthError(`function '${fn.name}' does not assign all return bits on every path`);
      }
      return this.coerceToVar(retState.net, fn.width, !!fn.signed);
    } finally {
      this.frames.pop();
      this.callStack.delete(fnKey);
      this.constOverlay.clear();
      for (const [k, v] of savedLoopOverlay) this.constOverlay.set(k, v);
    }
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

function exprMentionsAny(e: RtExpr, vars: ReadonlyMap<string, unknown>): boolean {
  if (!e || typeof e !== 'object') return false;
  switch (e.type) {
    case 'id':
      return vars.has(e.name);
    case 'sel':
      if (vars.has(e.name)) return true;
      if (e.sel.type === 'bit') return exprMentionsAny(e.sel.idx, vars);
      if (e.sel.type === 'part') {
        return exprMentionsAny(e.sel.msb, vars) || exprMentionsAny(e.sel.lsb, vars);
      }
      return exprMentionsAny(e.sel.base, vars) || exprMentionsAny(e.sel.width, vars);
    case 'memread':
      return exprMentionsAny(e.idx, vars);
    case 'cast':
      return exprMentionsAny(e.expr, vars);
    case 'un':
      return exprMentionsAny(e.e, vars);
    case 'bin':
      return exprMentionsAny(e.l, vars) || exprMentionsAny(e.r, vars);
    case 'cond':
      return exprMentionsAny(e.c, vars) || exprMentionsAny(e.t, vars) || exprMentionsAny(e.f, vars);
    case 'concat':
    case 'repl':
      return e.parts.some((p) => exprMentionsAny(p, vars));
    case 'call':
      return e.args.some((a) => exprMentionsAny(a, vars));
    case 'sys':
      return (e.args ?? []).some((a) => exprMentionsAny(a, vars));
    default:
      return false;
  }
}

function cloneVarEnv(env: VarEnv): VarEnv {
  const out: VarEnv = new Map();
  for (const [k, v] of env) out.set(k, { ...v });
  return out;
}

function replaceEnvInPlace(dst: VarEnv, src: VarEnv): void {
  dst.clear();
  for (const [k, v] of src) dst.set(k, { ...v });
}

interface PathBranch {
  /** 1-bit net indicating when this disjoint branch is taken. */
  cond: number;
  env: VarEnv;
  outerEnv?: VarEnv;
}

interface SymOut {
  live: PathBranch | null;
  ret: PathBranch | null;
  brk: PathBranch | null;
  cnt: PathBranch | null;
}

interface SymCtx {
  fn: RtFunction | null;
  outerCombEnv: VarEnv | null;
}

function mergeTwoVarEnvs(b: Builder, sel: number, envA: VarEnv, envB: VarEnv): VarEnv {
  const merged: VarEnv = new Map();
  const keys = new Set<string>([...envA.keys(), ...envB.keys()]);
  for (const k of keys) {
    const a = envA.get(k);
    const c = envB.get(k);
    if (a && c) {
      merged.set(k, {
        net: b.mux(sel, a.net, c.net, a.width, a.signed),
        width: a.width,
        signed: a.signed,
        twoState: a.twoState,
        defined: a.defined & c.defined,
        touched: a.touched | c.touched,
      });
    } else {
      const present = (a ?? c)!;
      const zero = b.constBig(0n, present.width, present.signed);
      const tNet = a ? a.net : zero;
      const fNet = c ? c.net : zero;
      merged.set(k, {
        net: b.mux(sel, tNet, fNet, present.width, present.signed),
        width: present.width,
        signed: present.signed,
        twoState: present.twoState,
        defined: 0n,
        touched: present.touched,
      });
    }
  }
  return merged;
}

function joinPathBranches(
  b: Builder,
  a: PathBranch | null,
  c: PathBranch | null,
  seedOuter?: VarEnv | null,
): PathBranch | null {
  if (!a) return c;
  if (!c) return a;
  const cond = orNet(b, a.cond, c.cond);
  const env = mergeTwoVarEnvs(b, a.cond, a.env, c.env);
  let outerEnv: VarEnv | undefined;
  if (a.outerEnv || c.outerEnv || seedOuter) {
    const oa = a.outerEnv ?? (seedOuter ? cloneVarEnv(seedOuter) : new Map());
    const oc = c.outerEnv ?? (seedOuter ? cloneVarEnv(seedOuter) : new Map());
    outerEnv = mergeTwoVarEnvs(b, a.cond, oa, oc);
  }
  return { cond, env, ...(outerEnv ? { outerEnv } : {}) };
}

function getOrCreateCombVar(b: Builder, env: VarEnv, name: string): CombVarState {
  let st = env.get(name);
  if (!st) {
    const meta = b.varMeta(name);
    st = {
      net: b.constBig(0n, meta.width, meta.signed),
      width: meta.width,
      signed: meta.signed,
      twoState: meta.twoState,
      defined: 0n,
      touched: 0n,
    };
    env.set(name, st);
  }
  return st;
}

function writeCombLValueNet(
  b: Builder,
  lv0: RtLValue,
  valNet: number,
  env: VarEnv,
  outerCombEnv: VarEnv | null,
  fn: RtFunction | null,
): void {
  const lv = b.substLv(lv0);
  if (lv.parts) {
    const totalW = lvalueWidth(lv, b.wctx);
    const uVal = b.coerceToVar(valNet, totalW, false);
    let shift = 0;
    for (let i = lv.parts.length - 1; i >= 0; i--) {
      const part = lv.parts[i];
      const pw = lvalueWidth(part, b.wctx);
      const partNet = b.sliceConstFromNet(uVal, totalW, shift, pw);
      writeCombLValueNet(b, part, partNet, env, outerCombEnv, fn);
      shift += pw;
    }
    return;
  }
  if (lv.mem) {
    throw new SynthError(
      `memory write to '${lv.name}' inside ${fn ? `function '${fn.name}'` : 'combinational process'} is not synthesizable`,
    );
  }

  let targetEnv = env;
  if (fn && !env.has(lv.name)) {
    if (!outerCombEnv) {
      throw new SynthError(
        `function '${fn.name}' writes non-local signal '${lv.name}' and cannot be synthesized in an expression`,
      );
    }
    targetEnv = outerCombEnv;
  }

  const st = getOrCreateCombVar(b, targetEnv, lv.name);
  if (!lv.sel) {
    const full = maskConst(st.width);
    st.net = b.coerceToVar(valNet, st.width, st.signed);
    st.defined = full;
    st.touched |= full;
    return;
  }

  const rsel = b.resolveSelect(lv.sel);
  if (rsel.kind === 'const') {
    const sm = sliceMask(st.width, rsel.lo, rsel.width);
    st.net = b.insertConstSlice(st.net, st.width, st.signed, rsel.lo, rsel.width, valNet);
    st.defined |= sm;
    st.touched |= sm;
  } else {
    const idxNet = b.expr(rsel.baseExpr);
    st.net = b.insertDynSlice(st.net, st.width, st.signed, idxNet, rsel.width, valNet);
    // Dynamic write touches potentially any bit, but only guarantees full definition
    // if all bits were already defined prior to the dynamic write.
    st.touched = maskConst(st.width);
  }
}

function applyCombAssign(
  b: Builder,
  lv0: RtLValue,
  rhs0: RtExpr,
  env: VarEnv,
  outerCombEnv: VarEnv | null,
  fn: RtFunction | null,
): void {
  const lv = b.substLv(lv0);
  const rhs = b.subst(rhs0);
  const [aw, as_] = assignCtx(lv, rhs, b.wctx);
  const rhsNet = b.expr(rhs, aw, as_);
  writeCombLValueNet(b, lv, rhsNet, env, outerCombEnv, fn);
}

/** Check whether constant case arms exhaustively cover all 2^cw 2-state subject patterns.
 * Returns the index of the arm that completes full coverage, or -1 if non-exhaustive. */
function exhaustiveCaseLastArm(
  b: Builder,
  items: { exprs: RtExpr[] | null; body: RtStmt }[],
  cw: number,
  cs: boolean,
): number {
  if (cw > 10) return -1;
  const target = 1 << cw;
  const covered = new Set<bigint>();
  const mask = maskConst(cw);
  for (let i = 0; i < items.length; i++) {
    const exprs = items[i].exprs;
    if (!exprs) continue;
    for (const lbl of exprs) {
      const c = b.tryEvalConst(lbl, cw, cs);
      if (c) covered.add(c.bits & mask);
    }
    if (covered.size === target) return i;
  }
  return -1;
}

/** Shared symbolic execution for `always_comb` / `always @(*)` and `function` bodies. */
function execSymStmt(b: Builder, s: RtStmt | null, cur: PathBranch, ctx: SymCtx): SymOut {
  if (!s) return { live: cur, ret: null, brk: null, cnt: null };

  const withFrameEnv = <T>(branch: PathBranch, run: () => T): T => {
    const top = b.topFrame!;
    const prevEnv = top.env;
    const prevOuter = top.outerCombEnv;
    top.env = branch.env;
    if (branch.outerEnv !== undefined) {
      top.outerCombEnv = branch.outerEnv;
    }
    try {
      return run();
    } finally {
      top.env = prevEnv;
      top.outerCombEnv = prevOuter;
    }
  };

  switch (s.type) {
    case 'block': {
      let live: PathBranch | null = cur;
      let ret: PathBranch | null = null;
      let brk: PathBranch | null = null;
      let cnt: PathBranch | null = null;
      for (const st of s.stmts) {
        if (!live) break;
        const r = execSymStmt(b, st, live, ctx);
        live = r.live;
        ret = joinPathBranches(b, ret, r.ret, ctx.outerCombEnv);
        brk = joinPathBranches(b, brk, r.brk, ctx.outerCombEnv);
        cnt = joinPathBranches(b, cnt, r.cnt, ctx.outerCombEnv);
      }
      return { live, ret, brk, cnt };
    }

    case 'ba':
      if (ctx.outerCombEnv && !cur.outerEnv) cur.outerEnv = cloneVarEnv(ctx.outerCombEnv);
      withFrameEnv(cur, () => {
        applyCombAssign(
          b,
          s.lv as RtLValue,
          s.expr,
          cur.env,
          cur.outerEnv ?? ctx.outerCombEnv,
          ctx.fn,
        );
      });
      return { live: cur, ret: null, brk: null, cnt: null };

    case 'nba':
      throw new SynthError(
        `non-blocking assignment to '${s.lv.name}' in ${ctx.fn ? `function '${ctx.fn.name}'` : 'combinational process'} is not synthesizable`,
      );

    case 'return': {
      if (!ctx.fn) {
        throw new SynthError('return statement outside function is not synthesizable');
      }
      if (s.expr !== null && !ctx.fn.isVoid) {
        withFrameEnv(cur, () => {
          applyCombAssign(
            b,
            { name: ctx.fn!.name, sel: null },
            s.expr!,
            cur.env,
            cur.outerEnv ?? ctx.outerCombEnv,
            ctx.fn,
          );
        });
      }
      return { live: null, ret: cur, brk: null, cnt: null };
    }

    case 'break':
      return { live: null, ret: null, brk: cur, cnt: null };

    case 'continue':
      return { live: null, ret: null, brk: null, cnt: cur };

    case 'if': {
      const constCond = withFrameEnv(cur, () => b.tryEvalConst(s.cond));
      if (constCond) {
        if (constCond.bits !== 0n) return execSymStmt(b, s.then, cur, ctx);
        return s.else
          ? execSymStmt(b, s.else, cur, ctx)
          : { live: cur, ret: null, brk: null, cnt: null };
      }

      const c = withFrameEnv(cur, () => b.bool1(b.expr(s.cond)));
      const brT: PathBranch = {
        cond: b.and(cur.cond, c),
        env: cloneVarEnv(cur.env),
        ...(cur.outerEnv
          ? { outerEnv: cloneVarEnv(cur.outerEnv) }
          : ctx.outerCombEnv
            ? { outerEnv: cloneVarEnv(ctx.outerCombEnv) }
            : {}),
      };
      const brF: PathBranch = {
        cond: b.and(cur.cond, b.not(c)),
        env: cloneVarEnv(cur.env),
        ...(cur.outerEnv
          ? { outerEnv: cloneVarEnv(cur.outerEnv) }
          : ctx.outerCombEnv
            ? { outerEnv: cloneVarEnv(ctx.outerCombEnv) }
            : {}),
      };

      const rT = execSymStmt(b, s.then, brT, ctx);
      const rF = s.else
        ? execSymStmt(b, s.else, brF, ctx)
        : { live: brF, ret: null, brk: null, cnt: null };

      // Fast path when neither branch exited early: merge directly with selector `c`
      // and keep `cur.cond` clean without extra `&&`/`||` guard cells.
      const noEarlyExit =
        rT.live && rF.live && !rT.ret && !rT.brk && !rT.cnt && !rF.ret && !rF.brk && !rF.cnt;
      if (noEarlyExit) {
        const mergedEnv = mergeTwoVarEnvs(b, c, rT.live!.env, rF.live!.env);
        const mergedOuter =
          rT.live!.outerEnv || rF.live!.outerEnv
            ? mergeTwoVarEnvs(b, c, rT.live!.outerEnv ?? new Map(), rF.live!.outerEnv ?? new Map())
            : undefined;
        return {
          live: {
            cond: cur.cond,
            env: mergedEnv,
            ...(mergedOuter ? { outerEnv: mergedOuter } : {}),
          },
          ret: null,
          brk: null,
          cnt: null,
        };
      }

      return {
        live: joinPathBranches(b, rT.live, rF.live, ctx.outerCombEnv),
        ret: joinPathBranches(b, rT.ret, rF.ret, ctx.outerCombEnv),
        brk: joinPathBranches(b, rT.brk, rF.brk, ctx.outerCombEnv),
        cnt: joinPathBranches(b, rT.cnt, rF.cnt, ctx.outerCombEnv),
      };
    }

    case 'case': {
      if (s.kind !== 'case') throw new SynthError(`${s.kind} (stage 3)`);
      const sSub: Case =
        b.constOverlay.size > 0
          ? scrubNode({
              ...s,
              subject: b.subst(s.subject) as Expr,
              items: s.items.map((it) => ({
                exprs: it.exprs ? it.exprs.map((e) => b.subst(e) as Expr) : null,
                body: it.body,
              })),
            })
          : s;

      const [cw, cs] = withFrameEnv(cur, () => caseCtx(sSub, b.wctx));
      const items = sSub.items.filter((i) => i.exprs !== null);
      const dflt = sSub.items.find((i) => i.exprs === null);

      const constSubj = withFrameEnv(cur, () => b.tryEvalConst(sSub.subject, cw, cs));
      if (constSubj) {
        const allConsts = items.every((it) =>
          it.exprs!.every((lbl) => withFrameEnv(cur, () => b.tryEvalConst(lbl, cw, cs)) !== null),
        );
        if (allConsts) {
          const sv = constSubj.bits & maskConst(cw);
          for (const it of items) {
            const hit = it.exprs!.some(
              (lbl) =>
                (withFrameEnv(cur, () => b.tryEvalConst(lbl, cw, cs))!.bits & maskConst(cw)) === sv,
            );
            if (hit) return execSymStmt(b, it.body, cur, ctx);
          }
          return dflt
            ? execSymStmt(b, dflt.body, cur, ctx)
            : { live: cur, ret: null, brk: null, cnt: null };
        }
      }

      const lastExhaustiveIdx = !dflt
        ? withFrameEnv(cur, () => exhaustiveCaseLastArm(b, items, cw, cs))
        : -1;
      const subj = withFrameEnv(cur, () => b.expr(sSub.subject, cw, cs));

      const desugar = (idx: number, rem: PathBranch): SymOut => {
        if (idx === items.length) {
          return dflt
            ? execSymStmt(b, dflt.body, rem, ctx)
            : { live: rem, ret: null, brk: null, cnt: null };
        }
        if (idx === lastExhaustiveIdx) {
          return execSymStmt(b, items[idx].body, rem, ctx);
        }
        let c: number | null = null;
        for (const label of items[idx].exprs!) {
          const rhsLbl = withFrameEnv(rem, () => b.expr(label, cw, cs));
          const eq = b.net(1, false);
          b.cells.push({ kind: 'bin', op: '==', a: subj, b: rhsLbl, out: eq });
          c = c === null ? eq : orNet(b, c, eq);
        }
        const brT: PathBranch = {
          cond: b.and(rem.cond, c!),
          env: cloneVarEnv(rem.env),
          ...(rem.outerEnv
            ? { outerEnv: cloneVarEnv(rem.outerEnv) }
            : ctx.outerCombEnv
              ? { outerEnv: cloneVarEnv(ctx.outerCombEnv) }
              : {}),
        };
        const brF: PathBranch = {
          cond: b.and(rem.cond, b.not(c!)),
          env: cloneVarEnv(rem.env),
          ...(rem.outerEnv
            ? { outerEnv: cloneVarEnv(rem.outerEnv) }
            : ctx.outerCombEnv
              ? { outerEnv: cloneVarEnv(ctx.outerCombEnv) }
              : {}),
        };
        const rT = execSymStmt(b, items[idx].body, brT, ctx);
        const rF = desugar(idx + 1, brF);
        const noEarlyExit =
          rT.live && rF.live && !rT.ret && !rT.brk && !rT.cnt && !rF.ret && !rF.brk && !rF.cnt;
        if (noEarlyExit) {
          const mergedEnv = mergeTwoVarEnvs(b, c!, rT.live!.env, rF.live!.env);
          const mergedOuter =
            rT.live!.outerEnv || rF.live!.outerEnv
              ? mergeTwoVarEnvs(
                  b,
                  c!,
                  rT.live!.outerEnv ?? new Map(),
                  rF.live!.outerEnv ?? new Map(),
                )
              : undefined;
          return {
            live: {
              cond: rem.cond,
              env: mergedEnv,
              ...(mergedOuter ? { outerEnv: mergedOuter } : {}),
            },
            ret: null,
            brk: null,
            cnt: null,
          };
        }
        return {
          live: joinPathBranches(b, rT.live, rF.live, ctx.outerCombEnv),
          ret: joinPathBranches(b, rT.ret, rF.ret, ctx.outerCombEnv),
          brk: joinPathBranches(b, rT.brk, rF.brk, ctx.outerCombEnv),
          cnt: joinPathBranches(b, rT.cnt, rF.cnt, ctx.outerCombEnv),
        };
      };

      return desugar(0, cur);
    }

    case 'for': {
      const initLv = s.init.lv as RtLValue;
      const stepLv = s.step.lv as RtLValue;
      if (
        initLv.parts ||
        initLv.mem ||
        initLv.sel ||
        stepLv.parts ||
        stepLv.mem ||
        stepLv.sel ||
        initLv.name !== stepLv.name
      ) {
        throw new SynthError('for loop header must update a simple scalar/vector loop variable');
      }
      const loopVar = initLv.name;
      const bodyWrites = collectWrites(s.body, new Set(), b.design);
      if (bodyWrites.has(loopVar)) {
        throw new SynthError(
          `for-loop variable '${loopVar}' cannot be modified inside the loop body in synthesis`,
        );
      }

      const meta = b.varMeta(loopVar);
      const [initW, initS] = withFrameEnv(cur, () =>
        assignCtx(initLv, b.subst(s.init.expr), b.wctx),
      );
      const initConst = withFrameEnv(cur, () => b.tryEvalConst(s.init.expr, initW, initS));
      if (!initConst) {
        throw new SynthError(`non-constant for-loop initializer on '${loopVar}' in synthesis`);
      }

      let curBits = initConst.bits & maskConst(meta.width);
      const prevOverlay = b.constOverlay.get(loopVar);
      b.constOverlay.set(loopVar, { bits: curBits, width: meta.width, signed: meta.signed });

      const setLoopVarInBranch = (br: PathBranch, bits: bigint): void => {
        const targetEnv =
          ctx.fn && !br.env.has(loopVar) && (br.outerEnv || ctx.outerCombEnv)
            ? (br.outerEnv ?? ctx.outerCombEnv!)
            : br.env;
        const st = getOrCreateCombVar(b, targetEnv, loopVar);
        const full = maskConst(meta.width);
        st.net = b.constBig(bits, meta.width, meta.signed);
        st.defined = full;
        st.touched |= full;
      };
      setLoopVarInBranch(cur, curBits);

      let live: PathBranch | null = cur;
      let ret: PathBranch | null = null;
      let brk: PathBranch | null = null;

      try {
        let terminated = false;
        for (let iter = 0; iter <= MAX_FOR_UNROLL; iter++) {
          if (!live) {
            terminated = true;
            break;
          }
          const condConst = withFrameEnv(live, () => b.tryEvalConst(s.cond));
          if (!condConst) {
            throw new SynthError('non-constant for-loop condition in synthesis');
          }
          if (condConst.bits === 0n) {
            terminated = true;
            break;
          }
          if (iter === MAX_FOR_UNROLL) break;

          const rBody = execSymStmt(b, s.body, live, ctx);
          ret = joinPathBranches(b, ret, rBody.ret, ctx.outerCombEnv);
          brk = joinPathBranches(b, brk, rBody.brk, ctx.outerCombEnv);
          const afterBody = joinPathBranches(b, rBody.live, rBody.cnt, ctx.outerCombEnv);
          if (!afterBody) {
            live = null;
            terminated = true;
            break;
          }

          const [stepW, stepS] = withFrameEnv(afterBody, () =>
            assignCtx(stepLv, b.subst(s.step.expr), b.wctx),
          );
          const stepConst = withFrameEnv(afterBody, () =>
            b.tryEvalConst(s.step.expr, stepW, stepS),
          );
          if (!stepConst) {
            throw new SynthError(`non-constant for-loop step on '${loopVar}' in synthesis`);
          }
          curBits = stepConst.bits & maskConst(meta.width);
          b.constOverlay.set(loopVar, { bits: curBits, width: meta.width, signed: meta.signed });
          setLoopVarInBranch(afterBody, curBits);
          live = afterBody;
        }
        if (!terminated) {
          throw new SynthError(`for loop exceeds ${MAX_FOR_UNROLL} iterations in synthesis`);
        }
      } finally {
        if (prevOverlay !== undefined) b.constOverlay.set(loopVar, prevOverlay);
        else b.constOverlay.delete(loopVar);
      }

      return {
        live: joinPathBranches(b, live, brk, ctx.outerCombEnv),
        ret,
        brk: null,
        cnt: null,
      };
    }

    case 'taskcall': {
      if (s.isFnCall) {
        if (ctx.outerCombEnv && !cur.outerEnv) cur.outerEnv = cloneVarEnv(ctx.outerCombEnv);
        withFrameEnv(cur, () => {
          const targetOuter = ctx.fn ? (cur.outerEnv ?? ctx.outerCombEnv) : cur.env;
          b.inlineFunctionCall(s.name, s.args, targetOuter);
        });
        return { live: cur, ret: null, brk: null, cnt: null };
      }
      throw new SynthError(`task call '${s.name}' is not synthesizable`);
    }

    case 'while':
    case 'dowhile':
    case 'forever':
    case 'repeat':
      throw new SynthError(`${s.type} loop is not synthesizable`);

    case 'delay':
    case 'event':
    case 'wait':
      throw new SynthError(`${s.type} control is not synthesizable`);

    case 'syscall':
      throw new SynthError(`$${s.name} is not synthesizable`);

    default:
      throw new SynthError(`unsupported statement '${(s as { type?: string }).type}' in synthesis`);
  }
}

function isAnonBlockLocal(name: string): boolean {
  return /(?:^|\.)__blk\d+\./.test(name);
}

/** Symbolic execution of one combinational process (`always_comb` / `always @(*)`). */
function execComb(
  b: Builder,
  proc: ProcDef,
  externallyRead: ReadonlySet<string>,
  drive: (name: string, net: number) => void,
  partialWires: Map<string, PartialSlice[]>,
): void {
  if (proc.sv === 'latch') {
    throw new SynthError('always_latch is not synthesizable (inferred latch)');
  }
  if (proc.sens.length > 0) {
    if (proc.sens.some((s) => s.bit !== undefined)) {
      throw new SynthError('bit-select level sensitivity is not synthesizable');
    }
    const sensSigs = new Set(proc.sens.map((s) => s.sig));
    const reads = collectReads(proc.body, b.design, new Set());
    const writes = collectWrites(proc.body, new Set(), b.design);
    for (const r of reads) {
      if (!writes.has(r) && b.design.signals.has(r) && !sensSigs.has(r)) {
        throw new SynthError(
          `incomplete sensitivity list on combinational process (missing '${r}')`,
        );
      }
    }
  }

  // Fast path for single full-signal blocking assignment (`always @(*) y = expr;`).
  let single: RtStmt = proc.body;
  while (single.type === 'block' && single.stmts.length === 1) single = single.stmts[0];
  if (
    single.type === 'ba' &&
    !single.lv.sel &&
    !(single.lv as RtLValue).mem &&
    !(single.lv as RtLValue).parts
  ) {
    const lv = single.lv as RtLValue;
    drive(lv.name, b.expr(single.expr, ...assignCtx(lv, single.expr, b.wctx)));
    return;
  }

  const combEnv: VarEnv = new Map();
  b.frames.push({ wctx: b.baseWctx, env: combEnv, kind: 'comb' });
  let finalEnv: VarEnv;
  try {
    const startBranch: PathBranch = { cond: b.constN(1, 1, false), env: combEnv };
    const out = execSymStmt(b, proc.body, startBranch, { fn: null, outerCombEnv: null });
    if (!out.live) {
      throw new SynthError('combinational process has no reachable completion path');
    }
    finalEnv = out.live.env;
  } finally {
    b.frames.pop();
  }

  for (const [name, st] of finalEnv) {
    if (st.touched === 0n) continue;
    const sig = b.design.signals.get(name);
    if (!sig) throw new SynthError(`assignment to unknown signal '${name}'`);

    // Anonymous block-local variables (`__blk1.i`, `__blk1.tmp`) that are never read
    // outside this combinational process are purely internal temporaries.
    if (isAnonBlockLocal(name) && !sig.dir && !externallyRead.has(name)) {
      continue;
    }

    if (st.defined !== st.touched) {
      throw new SynthError(`inferred latch on '${name}' in combinational process`);
    }

    const full = maskConst(sig.width);
    if (st.defined === full) {
      drive(name, b.coerceToVar(st.net, sig.width, sig.signed));
      continue;
    }

    // Contiguous bit ranges driven on EVERY path of this comb process push into
    // `partialWires` so split-field / multi-block combinational drivers assemble cleanly.
    let bit = 0;
    while (bit < sig.width) {
      if (((st.defined >> BigInt(bit)) & 1n) === 0n) {
        bit++;
        continue;
      }
      const lsb = bit;
      while (bit < sig.width && ((st.defined >> BigInt(bit)) & 1n) === 1n) bit++;
      const msb = bit - 1;
      const sliceNet = b.sliceConstFromNet(st.net, sig.width, lsb, msb - lsb + 1);
      let list = partialWires.get(name);
      if (!list) partialWires.set(name, (list = []));
      list.push({ lsb, msb, net: sliceNet });
    }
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

    const resetMasks = new Map<string, bigint>();
    const recordResetBits = (lv0: RtLValue, valBits: bigint): void => {
      const lv = b.substLv(lv0);
      if (lv.parts) {
        let shift = 0;
        for (let i = lv.parts.length - 1; i >= 0; i--) {
          const part = lv.parts[i];
          const pw = lvalueWidth(part, b.wctx);
          recordResetBits(part, (valBits >> BigInt(shift)) & maskConst(pw));
          shift += pw;
        }
        return;
      }
      if (lv.mem) {
        throw new SynthError(`reset branch of '${rst.sig}' is not constant register resets`);
      }
      const sig = b.design.signals.get(lv.name);
      if (!sig) throw new SynthError(`reset of unknown signal '${lv.name}'`);
      if (!lv.sel) {
        const full = maskConst(sig.width);
        resetVals.set(lv.name, valBits & full);
        resetMasks.set(lv.name, full);
        return;
      }
      const rsel = b.resolveSelect(lv.sel);
      if (rsel.kind !== 'const') {
        throw new SynthError(`reset branch of '${rst.sig}' is not constant register resets`);
      }
      const sm = sliceMask(sig.width, rsel.lo, rsel.width);
      const prevVal = resetVals.get(lv.name) ?? 0n;
      const prevMask = resetMasks.get(lv.name) ?? 0n;
      const placed =
        rsel.lo >= 0
          ? ((valBits & maskConst(rsel.width)) << BigInt(rsel.lo)) & sm
          : ((valBits & maskConst(rsel.width)) >> BigInt(-rsel.lo)) & sm;
      resetVals.set(lv.name, (prevVal & ~sm) | placed);
      resetMasks.set(lv.name, prevMask | sm);
    };

    const walkReset = (st: RtStmt | null): void => {
      if (!st) return;
      if (st.type === 'block') {
        for (const sub of st.stmts) walkReset(sub);
        return;
      }
      if (st.type === 'for') {
        unrollStaticEdgeFor(b, st, () => walkReset(st.body));
        return;
      }
      if (st.type !== 'nba') {
        throw new SynthError(`reset branch of '${rst.sig}' is not constant register resets`);
      }
      const lv = b.substLv(st.lv as RtLValue);
      const expr = b.subst(st.expr);
      if (hasXZ(expr)) {
        throw new SynthError(`reset branch of '${rst.sig}' is not constant register resets`);
      }
      if (collectReads(expr, b.design, new Set()).size > 0) {
        const leafName = lv.parts ? (lv.parts[0]?.name ?? '') : lv.name;
        throw new SynthError(`non-constant reset value for '${leafName}'`);
      }
      let valBits: bigint;
      try {
        // the constant still obeys the assignment context: -4'sd3 into an
        // 8-bit register sign-extends before masking, ~4'd0 inverts at the
        // target width (F8)
        const [rw, rs] = assignCtx(lv, expr, b.wctx);
        valBits = evalInContext(expr as Expr, rw, rs, new Map());
      } catch {
        const leafName = lv.parts ? (lv.parts[0]?.name ?? '') : lv.name;
        throw new SynthError(`non-constant reset value for '${leafName}'`);
      }
      recordResetBits(lv, valBits);
    };

    walkReset(s.then);
    for (const [q, rmask] of resetMasks) {
      const sig = b.design.signals.get(q)!;
      if (rmask !== maskConst(sig.width)) {
        throw new SynthError(
          `register '${q}' is only partially reset under async reset '${rst.sig}'`,
        );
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

  const applyEdgeLValue = (
    lv0: RtLValue,
    valNet: number,
    curEnv: Map<string, number>,
    pc: number | null,
  ): void => {
    const lv = b.substLv(lv0);
    if (lv.parts) {
      const totalW = lvalueWidth(lv, b.wctx);
      const uVal = b.coerceToVar(valNet, totalW, false);
      let shift = 0;
      for (let i = lv.parts.length - 1; i >= 0; i--) {
        const part = lv.parts[i];
        const pw = lvalueWidth(part, b.wctx);
        const partNet = b.sliceConstFromNet(uVal, totalW, shift, pw);
        applyEdgeLValue(part, partNet, curEnv, pc);
        shift += pw;
      }
      return;
    }
    if (lv.mem) {
      if (lv.memSlice)
        throw new SynthError(`memory subfield write to '${lv.name}' is not synthesizable`);
      if (!lv.sel || lv.sel.type !== 'bit')
        throw new SynthError(`memory write to '${lv.name}' without a word index`);
      b.memWrites.push({
        mem: lv.name,
        addr: b.expr(lv.sel.idx),
        data: valNet,
        en: pc,
        clk,
        edge,
        ...(arst ? { arst } : {}),
      });
      return;
    }
    const sig = b.design.signals.get(lv.name);
    if (!sig) throw new SynthError(`assignment to unknown signal '${lv.name}'`);
    if (!lv.sel) {
      curEnv.set(lv.name, b.coerceToVar(valNet, sig.width, sig.signed));
      return;
    }
    const prev = hold(curEnv, lv.name);
    const rsel = b.resolveSelect(lv.sel);
    if (rsel.kind === 'const') {
      curEnv.set(
        lv.name,
        b.insertConstSlice(prev, sig.width, sig.signed, rsel.lo, rsel.width, valNet),
      );
    } else {
      const idxNet = b.expr(rsel.baseExpr);
      curEnv.set(
        lv.name,
        b.insertDynSlice(prev, sig.width, sig.signed, idxNet, rsel.width, valNet),
      );
    }
  };

  const walk = (s: RtStmt | null, env: Map<string, number>, pc: number | null): void => {
    if (!s) return;
    switch (s.type) {
      case 'block':
        for (const st of s.stmts) walk(st, env, pc);
        return;
      case 'if': {
        const constCond = b.tryEvalConst(s.cond);
        if (constCond) {
          if (constCond.bits !== 0n) walk(s.then, env, pc);
          else if (s.else) walk(s.else, env, pc);
          return;
        }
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
        const sSub: Case =
          b.constOverlay.size > 0
            ? scrubNode({
                ...s,
                subject: b.subst(s.subject) as Expr,
                items: s.items.map((it) => ({
                  exprs: it.exprs ? it.exprs.map((e) => b.subst(e) as Expr) : null,
                  body: it.body,
                })),
              })
            : s;
        const [cw, cs] = caseCtx(sSub, b.wctx);
        const subj = b.expr(sSub.subject, cw, cs);
        const items = sSub.items.filter((i) => i.exprs !== null);
        const dflt = sSub.items.find((i) => i.exprs === null);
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
        const lv = b.substLv(s.lv as RtLValue);
        const expr = b.subst(s.expr);
        const rhs = b.expr(expr, ...assignCtx(lv, expr, b.wctx));
        applyEdgeLValue(lv, rhs, env, pc);
        return;
      }
      case 'for':
        unrollStaticEdgeFor(b, s, () => walk(s.body, env, pc));
        return;
      case 'ba':
        throw new SynthError(`blocking assignment to '${s.lv.name}' in an edge process (stage 3)`);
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

function unrollStaticEdgeFor(
  b: Builder,
  s: Extract<RtStmt, { type: 'for' }>,
  runBody: () => void,
): void {
  const initLv = s.init.lv as RtLValue;
  const stepLv = s.step.lv as RtLValue;
  if (
    initLv.parts ||
    initLv.mem ||
    initLv.sel ||
    stepLv.parts ||
    stepLv.mem ||
    stepLv.sel ||
    initLv.name !== stepLv.name
  ) {
    throw new SynthError('for loop header must update a simple scalar/vector loop variable');
  }
  const loopVar = initLv.name;
  const bodyWrites = collectWrites(s.body, new Set(), b.design);
  if (bodyWrites.has(loopVar)) {
    throw new SynthError(
      `for-loop variable '${loopVar}' cannot be modified inside the loop body in synthesis`,
    );
  }
  const meta = b.varMeta(loopVar);
  const [initW, initS] = assignCtx(initLv, b.subst(s.init.expr), b.wctx);
  const initConst = b.tryEvalConst(s.init.expr, initW, initS);
  if (!initConst) {
    throw new SynthError(`non-constant for-loop initializer on '${loopVar}' in synthesis`);
  }
  let curBits = initConst.bits & maskConst(meta.width);
  const prev = b.constOverlay.get(loopVar);
  b.constOverlay.set(loopVar, { bits: curBits, width: meta.width, signed: meta.signed });
  try {
    let terminated = false;
    for (let iter = 0; iter <= MAX_FOR_UNROLL; iter++) {
      const condConst = b.tryEvalConst(s.cond);
      if (!condConst) {
        throw new SynthError('non-constant for-loop condition in synthesis');
      }
      if (condConst.bits === 0n) {
        terminated = true;
        break;
      }
      if (iter === MAX_FOR_UNROLL) break;
      runBody();
      const [stepW, stepS] = assignCtx(stepLv, b.subst(s.step.expr), b.wctx);
      const stepConst = b.tryEvalConst(s.step.expr, stepW, stepS);
      if (!stepConst) {
        throw new SynthError(`non-constant for-loop step on '${loopVar}' in synthesis`);
      }
      curBits = stepConst.bits & maskConst(meta.width);
      b.constOverlay.set(loopVar, { bits: curBits, width: meta.width, signed: meta.signed });
    }
    if (!terminated) {
      throw new SynthError(`for loop exceeds ${MAX_FOR_UNROLL} iterations in synthesis`);
    }
  } finally {
    if (prev !== undefined) b.constOverlay.set(loopVar, prev);
    else b.constOverlay.delete(loopVar);
  }
}

function orNet(b: Builder, a: number, c: number): number {
  const out = b.net(1, false);
  b.cells.push({ kind: 'bin', op: '||', a, b: c, out });
  return out;
}

function isVar2State(
  name: string,
  design: Design,
  localEnv?: ReadonlyMap<string, CombVarState>,
): boolean {
  const loc = localEnv?.get(name);
  if (loc) return loc.twoState;
  return !!design.signals.get(name)?.twoState;
}

function isExpr2State(
  e: RtExpr,
  design: Design,
  localEnv?: ReadonlyMap<string, CombVarState>,
): boolean {
  switch (e.type) {
    case 'str':
      return true;
    case 'num':
      return !hasXZ(e);
    case 'id':
      return isVar2State(e.name, design, localEnv);
    case 'sel':
      return isVar2State(e.name, design, localEnv) && isSelIndex2State(e.sel, design, localEnv);
    case 'memread':
      return isExpr2State(e.idx, design, localEnv);
    case 'cast':
      if (e.target.kind === 'resolved' && e.target.twoState) return true;
      return isExpr2State(e.expr, design, localEnv);
    case 'un':
      return isExpr2State(e.e, design, localEnv);
    case 'bin':
      if (e.op === '===' || e.op === '!==') return true;
      if ((e.op === '==?' || e.op === '!=?') && isPureConstAllowXZ(e.r as Expr)) {
        return isExpr2State(e.l, design, localEnv);
      }
      return isExpr2State(e.l, design, localEnv) && isExpr2State(e.r, design, localEnv);
    case 'cond':
      return (
        isExpr2State(e.c, design, localEnv) &&
        isExpr2State(e.t, design, localEnv) &&
        isExpr2State(e.f, design, localEnv)
      );
    case 'concat':
      return e.parts.every((p) => isExpr2State(p, design, localEnv));
    case 'repl':
      return e.parts.every((p) => isExpr2State(p, design, localEnv));
    case 'call': {
      const fn = design.functions.get(e.name);
      return !!fn?.twoState && e.args.every((a) => isExpr2State(a, design, localEnv));
    }
    case 'sys':
      if (
        (e.name === 'signed' || e.name === 'unsigned' || e.name === 'clog2') &&
        e.args?.length === 1
      ) {
        return isExpr2State(e.args[0], design, localEnv);
      }
      return false;
    default:
      return false;
  }
}

function isSelIndex2State(
  sel: { type: string; idx?: RtExpr; msb?: RtExpr; lsb?: RtExpr; base?: RtExpr },
  design: Design,
  localEnv?: ReadonlyMap<string, CombVarState>,
): boolean {
  if (sel.type === 'bit') return isExpr2State(sel.idx!, design, localEnv);
  if (sel.type === 'part') {
    return isExpr2State(sel.msb!, design, localEnv) && isExpr2State(sel.lsb!, design, localEnv);
  }
  return isExpr2State(sel.base!, design, localEnv);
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
  const args = (e as unknown as { args?: RtExpr[] }).args;
  if (args) for (const a of args) if (hasXZ(a)) return true;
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

  const partialWires = new Map<string, PartialSlice[]>();

  const driveContinuousLv = (lv: RtLValue, valNet: number, fromConcat: boolean): void => {
    if (lv.parts) {
      const totalW = lvalueWidth(lv, b.wctx);
      const uVal = b.coerceToVar(valNet, totalW, false);
      let shift = 0;
      for (let i = lv.parts.length - 1; i >= 0; i--) {
        const part = lv.parts[i];
        const pw = lvalueWidth(part, b.wctx);
        const partNet = b.sliceConstFromNet(uVal, totalW, shift, pw);
        driveContinuousLv(part, partNet, true);
        shift += pw;
      }
      return;
    }
    if (lv.mem)
      throw new SynthError(`continuous assign to memory '${lv.name}' is not synthesizable`);
    if (lv.sel) {
      const s = design.signals.get(lv.name);
      if (!s) throw new SynthError(`assignment to unknown signal '${lv.name}'`);
      let lsb: number;
      let width: number;
      if (lv.sel.type === 'bit') {
        try {
          lsb = evalConst(lv.sel.idx, NO_PARAMS);
          width = 1;
        } catch {
          throw new SynthError(
            `continuous assign to a non-constant bit-select of '${lv.name}' (stage 3)`,
          );
        }
      } else if (lv.sel.type === 'part') {
        [lsb, width] = partOf(lv.sel);
      } else {
        try {
          const base = evalConst(lv.sel.base, NO_PARAMS);
          width = evalConst(lv.sel.width, NO_PARAMS);
          lsb = lv.sel.type === 'minus' ? base - width + 1 : base;
        } catch {
          throw new SynthError(
            `continuous assign to a variable part-select of '${lv.name}' (stage 3)`,
          );
        }
      }
      const msb = lsb + width - 1;
      if (lsb < 0 || msb >= s.width) {
        throw new SynthError(
          `continuous assign select [${msb}:${lsb}] on '${lv.name}' is out of bounds`,
        );
      }
      const sliceNet = fromConcat ? b.coerceToVar(valNet, width, false) : valNet;
      let list = partialWires.get(lv.name);
      if (!list) partialWires.set(lv.name, (list = []));
      list.push({ lsb, msb, net: sliceNet });
      return;
    }
    if (fromConcat) {
      const s = design.signals.get(lv.name);
      if (!s) throw new SynthError(`assignment to unknown signal '${lv.name}'`);
      drive(lv.name, b.coerceToVar(valNet, s.width, s.signed));
    } else {
      drive(lv.name, valNet);
    }
  };

  for (const a of [...design.assigns, ...constants]) {
    const rhsNet = b.expr(a.expr, ...assignCtx(a.lv, a.expr, b.wctx));
    driveContinuousLv(a.lv, rhsNet, false);
  }

  // Signals read by continuous assigns or OTHER processes: used so anonymous
  // procedural block-local temporaries (`__blk1.i`, `__blk1.tmp`) aren't
  // spuriously exported as top-level wires.
  const assignReads = new Set<string>();
  for (const a of design.assigns) collectReads(a.expr, design, assignReads);
  const perProcReads = design.processes.map((p) => collectReads(p.body, design, new Set()));

  design.processes.forEach((p, idx) => {
    if (p.sv === 'latch') {
      throw new SynthError('always_latch is not synthesizable (inferred latch)');
    }
    if (p.kind === 'edge') execEdge(b, p);
    else if (p.kind === 'comb') {
      const extReads = new Set<string>(assignReads);
      perProcReads.forEach((rs, j) => {
        if (j !== idx) for (const r of rs) extReads.add(r);
      });
      execComb(b, p, extReads, drive, partialWires);
    } else if (p.kind === 'initial') romInit(design, p.body, roms);
    else throw new SynthError('free-running process (testbench construct)');
  });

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
