// Netlist passes (ROADMAP stage 3): constant folding, common-subexpression
// elimination, dead-cell elimination. Every pass preserves behaviour cell
// for cell — the check is differential simulation of the emitted Verilog
// before and after, on the round-trip fixtures and on diffuzz designs —
// and never touches named signals (ports, wires, regs, memories), only
// the generated cells and nets between them.
import {
  evalArithBit2,
  evalCmp2,
  evalLogical2,
  evalPow2,
  evalShift2,
  evalUnary2,
  isArithBitBinOp,
  isCmpBinOp,
  isLogicalBinOp,
  isPowerBinOp,
  isReductionUnaryOp,
  isShiftBinOp,
  isUnaryOp,
  maskConst,
} from '@owaveform/kernel';
import type { Cell, Netlist } from './ir.js';

/** the nets a cell reads */
export function cellIns(c: Cell): number[] {
  switch (c.kind) {
    case 'const':
    case 'sig':
    case 'slice':
      return [];
    case 'un':
    case 'cast':
      return [c.a];
    case 'bin':
      return [c.a, c.b];
    case 'mux':
      return [c.sel, c.t, c.f];
    case 'bitsel':
      return [c.idx];
    case 'concat':
      return [...c.parts.map((p) => p.net)];
    case 'repl':
      return [c.part];
    case 'memrd':
      return [c.addr];
  }
}

/** clone a cell with every net reference mapped (the out only if asked) */
function mapCell(c: Cell, f: (n: number) => number, out = true): Cell {
  const o = out ? f(c.out) : c.out;
  switch (c.kind) {
    case 'const':
      return { ...c, out: o };
    case 'sig':
    case 'slice':
      return { ...c, out: o };
    case 'un':
    case 'cast':
      return { ...c, a: f(c.a), out: o };
    case 'bin':
      return { ...c, a: f(c.a), b: f(c.b), out: o };
    case 'mux':
      return { ...c, sel: f(c.sel), t: f(c.t), f: f(c.f), out: o };
    case 'bitsel':
      return { ...c, idx: f(c.idx), out: o };
    case 'concat':
      return { ...c, parts: c.parts.map((p) => ({ ...p, net: f(p.net) })), out: o };
    case 'repl':
      return { ...c, part: f(c.part), out: o };
    case 'memrd':
      return { ...c, addr: f(c.addr), out: o };
  }
}

function constBitsOf(c: Extract<Cell, { kind: 'const' }>, width: number): bigint {
  return (c.bigValue ?? BigInt(c.value >>> 0)) & maskConst(width);
}

/**
 * Constant folding over arbitrary-width BigInt bit patterns. Cells whose
 * operands are all constant become const cells on the same net, mirroring
 * the kernel's operator semantics at the out net's full width and signedness
 * without losing >32-bit carries. Muxes with a constant select collapse to
 * the taken branch.
 */
export function constFold(nl: Netlist): Netlist {
  const N = nl.nets;
  const val = new Map<number, bigint>();
  const cells = nl.cells.map((c): Cell => {
    const K = (bv: bigint): Cell => {
      const w = N[c.out].width;
      const masked = bv & maskConst(w);
      val.set(c.out, masked);
      return {
        kind: 'const',
        out: c.out,
        value: Number(masked & 0xffffffffn) >>> 0,
        width: w,
        signed: false,
        ...(w > 32 ? { bigValue: masked } : {}),
      };
    };
    switch (c.kind) {
      case 'const':
        val.set(c.out, constBitsOf(c, N[c.out].width));
        return c;
      case 'cast': {
        const v = val.get(c.a);
        if (v === undefined) return c;
        const src = N[c.a];
        const dstW = N[c.out].width;
        const ext =
          src.signed && src.width < dstW ? BigInt.asUintN(dstW, BigInt.asIntN(src.width, v)) : v;
        return K(ext);
      }
      case 'un': {
        const v = val.get(c.a);
        if (v === undefined || !isUnaryOp(c.op)) return c;
        const w = isReductionUnaryOp(c.op) ? N[c.a].width : N[c.out].width;
        return K(evalUnary2(c.op, v, w));
      }
      case 'bin': {
        const l = val.get(c.a),
          r = val.get(c.b);
        // dominant logical constants fold without the other side
        if (c.op === '&&' && (l === 0n || r === 0n)) return K(0n);
        if (c.op === '||' && ((l !== undefined && l !== 0n) || (r !== undefined && r !== 0n)))
          return K(1n);
        if (l === undefined || r === undefined) return c;
        const w = N[c.out].width;
        const sx = N[c.out].signed;
        if (isLogicalBinOp(c.op)) return K(evalLogical2(c.op, l, r));
        if (isCmpBinOp(c.op)) {
          if (c.op === '===' || c.op === '!==') return c;
          const na = N[c.a],
            nb = N[c.b];
          const cw = Math.max(na.width, nb.width);
          const cs = na.signed && nb.signed;
          const lb =
            na.signed && na.width < cw ? BigInt.asUintN(cw, BigInt.asIntN(na.width, l)) : l;
          const rb =
            nb.signed && nb.width < cw ? BigInt.asUintN(cw, BigInt.asIntN(nb.width, r)) : r;
          return K(evalCmp2(c.op, lb, rb, cw, cs));
        }
        if (isShiftBinOp(c.op)) return K(evalShift2(c.op, l, r, w, sx));
        if (isPowerBinOp(c.op)) {
          const nb = N[c.b];
          return K(evalPow2(l, r, w, sx, nb.signed, nb.width));
        }
        if (isArithBitBinOp(c.op)) return K(evalArithBit2(c.op, l, r, w, sx));
        return c;
      }
      case 'mux': {
        const sv = val.get(c.sel);
        if (sv === undefined) return c;
        const take = sv !== 0n ? c.t : c.f;
        if (N[take].width !== N[c.out].width) return c; // widening mux: leave it
        const tv = val.get(take);
        if (tv !== undefined) return K(tv);
        return { kind: 'cast', a: take, out: c.out };
      }
      case 'concat': {
        let v = 0n;
        for (const p of c.parts) {
          const pv = val.get(p.net);
          if (pv === undefined) return c;
          v = (v << BigInt(p.width)) | (pv & maskConst(p.width));
        }
        return K(v);
      }
      case 'repl': {
        const pv = val.get(c.part);
        if (pv === undefined) return c;
        const pm = pv & maskConst(c.partWidth);
        let v = 0n;
        for (let i = 0; i < c.count; i++) v = (v << BigInt(c.partWidth)) | pm;
        return K(v);
      }
      default:
        return c; // sig / slice / bitsel / memrd read runtime state
    }
  });
  return { ...nl, cells };
}

/** commutative operators: operand order does not matter for the key */
const COMM = new Set(['+', '*', '&', '|', '^', '^~', '~^', '==', '!=', '&&', '||']);

/**
 * Common-subexpression elimination: structurally identical cells (same
 * kind, operation, resolved operands, and out-net width/signedness) share
 * one net. Memory reads dedupe too — the port is combinational, so two
 * reads of one address at one instant are the same value. Orphaned cells
 * and nets are left for dce to sweep.
 */
export function cse(nl: Netlist): Netlist {
  const N = nl.nets;
  const alias = new Map<number, number>();
  const res = (n: number): number => {
    while (alias.has(n)) n = alias.get(n)!;
    return n;
  };
  const seen = new Map<string, number>();
  const cells: Cell[] = [];
  for (const c0 of nl.cells) {
    const c = mapCell(c0, res, false);
    const sig = `${N[c.out].width}:${N[c.out].signed}`;
    let key: string;
    switch (c.kind) {
      case 'const':
        key = `C:${constBitsOf(c, N[c.out].width).toString(16)}:${sig}`;
        break;
      case 'sig':
        key = `S:${c.name}:${sig}`;
        break;
      case 'slice':
        key = `L:${c.name}:${c.msb}:${c.lsb}`;
        break;
      case 'bitsel':
        key = `X:${c.name}:${c.idx}`;
        break;
      case 'un':
        key = `U:${c.op}:${c.a}:${sig}`;
        break;
      case 'bin': {
        const [a, b] = COMM.has(c.op) && c.b < c.a ? [c.b, c.a] : [c.a, c.b];
        key = `B:${c.op}:${a}:${b}:${sig}`;
        break;
      }
      case 'mux':
        key = `M:${c.sel}:${c.t}:${c.f}:${sig}`;
        break;
      case 'cast':
        key = `K:${c.a}:${sig}`;
        break;
      case 'concat':
        key = `N:${c.parts.map((p) => `${p.net}/${p.width}`).join(',')}:${sig}`;
        break;
      case 'repl':
        key = `R:${c.count}:${c.part}:${c.partWidth}:${sig}`;
        break;
      case 'memrd':
        key = `D:${c.mem}:${c.addr}:${sig}`;
        break;
    }
    const prev = seen.get(key);
    if (prev !== undefined) {
      alias.set(c.out, prev);
      continue;
    }
    seen.set(key, c.out);
    cells.push(c);
  }
  return {
    ...nl,
    cells,
    wires: nl.wires.map((w) => ({ ...w, drive: res(w.drive) })),
    dffs: nl.dffs.map((f) => ({ ...f, d: res(f.d) })),
    memWrites: nl.memWrites.map((m) => ({
      ...m,
      addr: res(m.addr),
      data: res(m.data),
      en: m.en === null ? null : res(m.en),
    })),
  };
}

/**
 * Dead-cell elimination: cells (and their nets) that no named output —
 * wire drive, flop d, memory write — transitively reads are dropped, and
 * the surviving nets are renumbered compactly.
 */
export function dce(nl: Netlist): Netlist {
  const prod = new Map<number, Cell>();
  for (const c of nl.cells) prod.set(c.out, c);
  const live = new Set<Cell>();
  const stack: number[] = [
    ...nl.wires.map((w) => w.drive),
    ...nl.dffs.map((f) => f.d),
    ...nl.memWrites.flatMap((m) => (m.en === null ? [m.addr, m.data] : [m.addr, m.data, m.en])),
  ];
  while (stack.length) {
    const c = prod.get(stack.pop()!);
    if (!c || live.has(c)) continue;
    live.add(c);
    stack.push(...cellIns(c));
  }
  const kept = nl.cells.filter((c) => live.has(c));
  const remap = new Map<number, number>();
  const nets = kept.map((c, i) => {
    remap.set(c.out, i);
    return { ...nl.nets[c.out], id: i };
  });
  const f = (n: number): number => remap.get(n)!;
  return {
    ...nl,
    nets,
    cells: kept.map((c) => mapCell(c, f)),
    wires: nl.wires.map((w) => ({ ...w, drive: f(w.drive) })),
    dffs: nl.dffs.map((d) => ({ ...d, d: f(d.d) })),
    memWrites: nl.memWrites.map((m) => ({
      ...m,
      addr: f(m.addr),
      data: f(m.data),
      en: m.en === null ? null : f(m.en),
    })),
  };
}

/** the stage-3 pipeline: fold constants, share subexpressions, sweep */
export function optimize(nl: Netlist): Netlist {
  return dce(cse(constFold(nl)));
}
