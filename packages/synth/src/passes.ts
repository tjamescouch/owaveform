// Netlist passes (ROADMAP stage 3): constant folding, common-subexpression
// elimination, dead-cell elimination. Every pass preserves behaviour cell
// for cell — the check is differential simulation of the emitted Verilog
// before and after, on the round-trip fixtures and on diffuzz designs —
// and never touches named signals (ports, wires, regs, memories), only
// the generated cells and nets between them.
import { maskOf, parity, signExtend } from '@owaveform/kernel';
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
      return c.parts.map((p) => p.net);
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

/**
 * Constant folding. Cells whose operands are all constant become const
 * cells on the same net, mirroring the kernel's operator semantics at the
 * out net's width and signedness (which the builder set to the context
 * group's). Muxes with a constant select collapse to the taken branch.
 * Nets wider than 32 bits never fold: the arithmetic here is JS numbers,
 * and folding one at 32 bits drops its carries.
 */
export function constFold(nl: Netlist): Netlist {
  const N = nl.nets;
  const val = new Map<number, number>();
  const cells = nl.cells.map((c): Cell => {
    const K = (v: number): Cell => {
      const w = N[c.out].width;
      if (w > 32) return c;
      const masked = (v & maskOf(w)) >>> 0;
      val.set(c.out, masked);
      return { kind: 'const', out: c.out, value: masked, width: Math.min(w, 32), signed: false };
    };
    switch (c.kind) {
      case 'const':
        if (N[c.out].width <= 32) val.set(c.out, (c.value & maskOf(N[c.out].width)) >>> 0);
        return c;
      case 'cast': {
        const v = val.get(c.a);
        if (v === undefined) return c;
        const src = N[c.a];
        return K(src.signed && src.width < 32 ? signExtend(v, src.width) : v);
      }
      case 'un': {
        const v = val.get(c.a);
        if (v === undefined) return c;
        const aw = N[c.a].width;
        switch (c.op) {
          case '~':
            return K(~v);
          case '-':
            return K(-v);
          case '!':
            return K(v === 0 ? 1 : 0);
          case '&':
            return K(v === maskOf(aw) ? 1 : 0);
          case '~&':
            return K(v === maskOf(aw) ? 0 : 1);
          case '|':
            return K(v !== 0 ? 1 : 0);
          case '~|':
            return K(v !== 0 ? 0 : 1);
          case '^':
            return K(parity(v));
          case '~^':
          case '^~':
            return K(parity(v) ^ 1);
        }
        return c;
      }
      case 'bin': {
        const l = val.get(c.a),
          r = val.get(c.b);
        // dominant logical constants fold without the other side
        if (c.op === '&&' && (l === 0 || r === 0)) return K(0);
        if (c.op === '||' && ((l !== undefined && l !== 0) || (r !== undefined && r !== 0)))
          return K(1);
        if (l === undefined || r === undefined) return c;
        const w = N[c.out].width;
        const m = maskOf(w);
        const sx = N[c.out].signed;
        const na = N[c.a],
          nb = N[c.b];
        // signExtend handles width 32 itself (v | 0) -- a `width < 32`
        // guard here read 32-bit signed negatives as huge unsigned (F7)
        const an = na.signed ? signExtend(l, na.width) : l;
        const bn = nb.signed ? signExtend(r, nb.width) : r;
        switch (c.op) {
          case '&&':
            return K(l !== 0 && r !== 0 ? 1 : 0);
          case '||':
            return K(l !== 0 || r !== 0 ? 1 : 0);
          case '==':
            return K(an === bn ? 1 : 0);
          case '!=':
            return K(an !== bn ? 1 : 0);
          case '<':
            return K(an < bn ? 1 : 0);
          case '>':
            return K(an > bn ? 1 : 0);
          case '<=':
            return K(an <= bn ? 1 : 0);
          case '>=':
            return K(an >= bn ? 1 : 0);
          case '&':
            return K(l & r);
          case '|':
            return K(l | r);
          case '^':
            return K(l ^ r);
          case '^~':
          case '~^':
            return K(~(l ^ r));
          case '+':
            return K(l + r);
          case '-':
            return K(l - r);
          case '*':
            return K(Math.imul(l, r));
          case '<<':
          case '<<<':
            return K(r >= 32 ? 0 : l << r);
          case '>>':
            return K(r >= 32 ? 0 : l >>> r);
          case '>>>':
            if (!sx) return K(r >= 32 ? 0 : l >>> r);
            return K(signExtend(l, w) >> Math.min(31, r));
          case '/': {
            if (r === 0) return K(0);
            const a2 = sx ? signExtend(l, w) : l,
              b2 = sx ? signExtend(r, w) : r;
            return K(Math.trunc(a2 / b2));
          }
          case '%': {
            if (r === 0) return K(0);
            const a2 = sx ? signExtend(l, w) : l,
              b2 = sx ? signExtend(r, w) : r;
            return K(a2 % b2);
          }
        }
        return c;
      }
      case 'mux': {
        const sv = val.get(c.sel);
        if (sv === undefined) return c;
        const take = sv !== 0 ? c.t : c.f;
        if (N[take].width !== N[c.out].width) return c; // widening mux: leave it
        const tv = val.get(take);
        if (tv !== undefined) return K(tv);
        return { kind: 'cast', a: take, out: c.out };
      }
      case 'concat': {
        if (N[c.out].width > 32) return c;
        let v = 0;
        for (const p of c.parts) {
          const pv = val.get(p.net);
          if (pv === undefined) return c;
          v = (((v << p.width) >>> 0) | (pv & maskOf(p.width))) >>> 0;
        }
        return K(v);
      }
      case 'repl': {
        if (N[c.out].width > 32) return c;
        const pv = val.get(c.part);
        if (pv === undefined) return c;
        let v = 0;
        for (let i = 0; i < c.count; i++)
          v = (((v << c.partWidth) >>> 0) | (pv & maskOf(c.partWidth))) >>> 0;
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
        key = `C:${c.value}:${sig}`;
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
