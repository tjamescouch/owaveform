/*
 * G3.3: Testbench-driven DUT extraction and stimulus capture for STA & Gate Timing.
 *
 * When the elaborated root module is a behavioral testbench (`initial`, `#n`,
 * free-running clock, `$display`), locates its primary instantiated DUT,
 * elaborates and technology-maps that DUT with the testbench's exact parameter
 * overrides, and translates the testbench's recorded RTL input transitions into
 * picosecond `StimulusPoint[]` schedules scaled to `periodPs`.
 */
import type {
  AnsiPort,
  Assign,
  Conn,
  Design as AstDesign,
  Expr,
  GenItem,
  Inst,
  Item,
  LValue,
  Module,
  Num,
} from '@owaveform/grammar';
import { elaborate, type Change, type Design, type SimResult } from '@owaveform/kernel';
import { synthesize } from './build.js';
import { SynthError } from './ir.js';
import { optimize } from './passes.js';
import { techmap, type MappedNetlist, type TechmapOptions } from './techmap.js';
import {
  simulateTimedMapped,
  type StimulusPoint,
  type TimedSimOptions,
  type TimedSimResult,
} from './timed-sim.js';
import { analyzeTiming, ECP5_TIMING_MODEL, type TimingModel, type TimingReport } from './timing.js';

export interface ExtractedTestbenchDut {
  /** Instance name inside the testbench (`dut`, `uut`, or `''` for a multi-instance assembly). */
  instName: string;
  /** All synthesized top-level instance names included in this extraction. */
  instNames?: string[];
  /** Synthesized DUT module name (`half_adder`, `board_top`, or `u_rx+u_mac`). */
  moduleName: string;
  /** Elaborated standalone DUT design (with testbench parameter overrides applied). */
  dutDesign: Design;
  /** Techmapped ECP5 netlist of the DUT. */
  mapped: MappedNetlist;
  /** Static timing report of the DUT at `periodPs`. */
  sta: TimingReport;
  /** Per-DUT-input picosecond stimulus extracted from the testbench simulation. */
  stimulus: Record<string, StimulusPoint[]>;
  /** Total scaled simulation end time in picoseconds. */
  maxTimePs: number;
  /** Picoseconds per single testbench time unit (`periodPs / tbPeriodTicks`). */
  tickPs: number;
}

export interface ExtractDutOptions {
  /** Target clock period in picoseconds (default 10,000 ps = 100 MHz). */
  periodPs?: number;
  /** Optional explicit instance name to target when a testbench instantiates multiple modules. */
  instName?: string;
  /** Optional techmap options (`dsp`). */
  techmap?: TechmapOptions;
  /** Optional timing model overrides. */
  model?: Partial<TimingModel>;
}

function collectTopInsts(items: GenItem[], into: Inst[]): void {
  for (const item of items) {
    if (item.type === 'inst') into.push(item);
    else if (item.type === 'generate') collectTopInsts(item.items, into);
  }
}

function rewriteParamIdents(expr: Expr, rename: ReadonlyMap<string, string>): Expr {
  switch (expr.type) {
    case 'id': {
      const hit = !expr.path && rename.get(expr.name);
      return hit ? { ...expr, name: hit } : expr;
    }
    case 'sel': {
      const hit = !expr.path && rename.get(expr.name);
      const mapSel = (s: typeof expr.sel): typeof expr.sel => {
        if (s.type === 'bit') return { ...s, idx: rewriteParamIdents(s.idx, rename) };
        if (s.type === 'part') {
          return {
            ...s,
            msb: rewriteParamIdents(s.msb, rename),
            lsb: rewriteParamIdents(s.lsb, rename),
          };
        }
        return {
          ...s,
          base: rewriteParamIdents(s.base, rename),
          width: rewriteParamIdents(s.width, rename),
        };
      };
      return {
        ...expr,
        ...(hit ? { name: hit } : {}),
        sel: mapSel(expr.sel),
        ...(expr.sels ? { sels: expr.sels.map(mapSel) } : {}),
      };
    }
    case 'un':
      return { ...expr, e: rewriteParamIdents(expr.e, rename) };
    case 'bin':
      return {
        ...expr,
        l: rewriteParamIdents(expr.l, rename),
        r: rewriteParamIdents(expr.r, rename),
      };
    case 'cond':
      return {
        ...expr,
        c: rewriteParamIdents(expr.c, rename),
        t: rewriteParamIdents(expr.t, rename),
        f: rewriteParamIdents(expr.f, rename),
      };
    case 'concat':
      return { ...expr, parts: expr.parts.map((p) => rewriteParamIdents(p, rename)) };
    case 'repl':
      return {
        ...expr,
        count: rewriteParamIdents(expr.count, rename),
        parts: expr.parts.map((p) => rewriteParamIdents(p, rename)),
      };
    case 'call':
      return { ...expr, args: expr.args.map((a) => rewriteParamIdents(a, rename)) };
    case 'sys':
      return expr.args
        ? { ...expr, args: expr.args.map((a) => rewriteParamIdents(a, rename)) }
        : expr;
    default:
      return expr;
  }
}

/** Elaborate `dutMod` standalone with the exact `#(...)` parameter overrides from `inst` in `tbMod`. */
function elaborateDutInstance(ast: AstDesign, tbMod: Module, inst: Inst, dutMod: Module): Design {
  if (inst.params.length === 0) {
    return elaborate(ast, dutMod.name);
  }

  // Collect overridable parameter names of `dutMod` in declaration order
  const overridable: string[] = [];
  for (const p of dutMod.params) overridable.push(p.name);
  for (const item of dutMod.items) {
    if (item.type === 'paramdecl' && item.kind === 'parameter') {
      for (const p of item.params) overridable.push(p.name);
    }
  }

  // Lift testbench parameters/localparams into `clonedMod.params` under a
  // reserved prefix so override expressions like `.W(WIDTH)` evaluate before
  // both header parameters (`#(parameter W = ...)`) and body `parameter` items.
  const tbRename = new Map<string, string>();
  const liftedHeaderParams: Module['params'] = [];
  for (const p of tbMod.params) {
    const alias = `__owf_tb_${p.name}`;
    const val = rewriteParamIdents(p.value, tbRename);
    tbRename.set(p.name, alias);
    liftedHeaderParams.push({
      name: alias,
      value: val,
      range: p.range ?? null,
      ...(p.signed ? { signed: true } : {}),
    });
  }
  for (const item of tbMod.items) {
    if (item.type === 'paramdecl') {
      for (const p of item.params) {
        const alias = `__owf_tb_${p.name}`;
        const val = rewriteParamIdents(p.value, tbRename);
        tbRename.set(p.name, alias);
        liftedHeaderParams.push({
          name: alias,
          value: val,
          range: item.range ?? null,
          ...(item.signed ? { signed: true } : {}),
        });
      }
    }
  }

  const overrides = new Map<string, Expr>();
  inst.params.forEach((c: Conn, idx: number) => {
    if (!c.expr) return;
    const paramName = c.name ?? overridable[idx];
    if (paramName) {
      overrides.set(paramName, rewriteParamIdents(c.expr, tbRename));
    }
  });

  const synthModName = `__owf_dut_${dutMod.name}`;
  const clonedMod: Module = {
    ...dutMod,
    name: synthModName,
    params: [
      ...liftedHeaderParams,
      ...dutMod.params.map((p) =>
        overrides.has(p.name) ? { ...p, value: overrides.get(p.name)! } : p,
      ),
    ],
    items: dutMod.items.map((item) => {
      if (item.type === 'paramdecl' && item.kind === 'parameter') {
        return {
          ...item,
          params: item.params.map((p) =>
            overrides.has(p.name) ? { ...p, value: overrides.get(p.name)! } : p,
          ),
        };
      }
      return item;
    }),
  };

  const augAst: AstDesign = {
    ...ast,
    modules: [...ast.modules, clonedMod],
  };
  const d = elaborate(augAst, synthModName);
  d.name = dutMod.name;
  return d;
}

function detectTickScalePs(
  mapped: MappedNetlist,
  instName: string,
  sim: SimResult,
  periodPs: number,
): number {
  const inputPorts = mapped.ports.filter((p) => p.dir === 'input');
  const clockBits = new Set<number>();
  for (const f of mapped.ffs) clockBits.add(f.clk);
  for (const r of mapped.brams) clockBits.add(r.clk);

  const clkPort =
    inputPorts.find(
      (p) => p.width === 1 && clockBits.has((mapped.portBits.get(p.name) ?? [])[0]),
    ) ?? inputPorts.find((p) => p.width === 1 && /^(clk|clock)/i.test(p.name));

  const prefix = instName ? `${instName}.` : '';
  if (clkPort) {
    const ch = sim.changes.get(`${prefix}${clkPort.name}`) ?? [];
    // Measure tick spacing between consecutive rising edges (0 -> 1)
    const posEdges: number[] = [];
    let prevVal: number | null = null;
    let prevX = 1;
    for (const [t, v, x = 0] of ch) {
      if (prevVal === 0 && prevX === 0 && v === 1 && (x & 1) === 0) {
        posEdges.push(t);
      }
      prevVal = v & 1;
      prevX = x & 1;
    }
    if (posEdges.length >= 2) {
      const periodTicks = posEdges[1] - posEdges[0];
      if (periodTicks > 0) return Math.max(1, Math.round(periodPs / periodTicks));
    }
    // Fallback if only one edge occurred: use twice the first half-period toggle
    if (ch.length >= 3) {
      const halfTicks = ch[2][0] - ch[1][0];
      if (halfTicks > 0) return Math.max(1, Math.round(periodPs / (2 * halfTicks)));
    }
  }

  // Combinational DUT (no clock): scale the smallest positive input step delta to `periodPs`
  const times = new Set<number>();
  for (const p of inputPorts) {
    for (const [t] of sim.changes.get(`${prefix}${p.name}`) ?? []) {
      times.add(t);
    }
  }
  const sorted = [...times].sort((a, b) => a - b);
  let minDelta = Infinity;
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i] - sorted[i - 1];
    if (d > 0 && d < minDelta) minDelta = d;
  }
  if (Number.isFinite(minDelta) && minDelta > 0) {
    return Math.max(1, Math.round(periodPs / minDelta));
  }
  return Math.max(1, Math.round(periodPs / 2));
}

function mkIntNum(n: number): Num {
  return { type: 'num', width: 32, value: n, signed: true, unsized: true };
}

function collectLValueNames(lv: LValue, into: Set<string>): void {
  if (lv.parts) {
    for (const p of lv.parts) collectLValueNames(p, into);
    return;
  }
  if (!lv.path?.length) into.add(lv.name);
}

function collectExprIds(expr: Expr | null | undefined, into: Set<string>): boolean {
  if (!expr) return false;
  switch (expr.type) {
    case 'id':
      if (!expr.path?.length) into.add(expr.name);
      return false;
    case 'sel': {
      if (!expr.path?.length) into.add(expr.name);
      let hasSys = false;
      const walkSel = (s: typeof expr.sel): void => {
        if (s.type === 'bit') hasSys = collectExprIds(s.idx, into) || hasSys;
        else if (s.type === 'part') {
          hasSys = collectExprIds(s.msb, into) || hasSys;
          hasSys = collectExprIds(s.lsb, into) || hasSys;
        } else {
          hasSys = collectExprIds(s.base, into) || hasSys;
          hasSys = collectExprIds(s.width, into) || hasSys;
        }
      };
      walkSel(expr.sel);
      if (expr.sels) for (const s of expr.sels) walkSel(s);
      return hasSys;
    }
    case 'un':
      return collectExprIds(expr.e, into);
    case 'bin': {
      const a = collectExprIds(expr.l, into);
      const b = collectExprIds(expr.r, into);
      return a || b;
    }
    case 'cond': {
      const a = collectExprIds(expr.c, into);
      const b = collectExprIds(expr.t, into);
      const c = collectExprIds(expr.f, into);
      return a || b || c;
    }
    case 'concat': {
      let hasSys = false;
      for (const p of expr.parts) hasSys = collectExprIds(p, into) || hasSys;
      return hasSys;
    }
    case 'repl': {
      let hasSys = collectExprIds(expr.count, into);
      for (const p of expr.parts) hasSys = collectExprIds(p, into) || hasSys;
      return hasSys;
    }
    case 'pattern': {
      let hasSys = collectExprIds(expr.repeat, into);
      for (const it of expr.items) hasSys = collectExprIds(it, into) || hasSys;
      return hasSys;
    }
    case 'call': {
      let hasSys = false;
      for (const a of expr.args) hasSys = collectExprIds(a, into) || hasSys;
      return hasSys;
    }
    case 'cast':
      return collectExprIds(expr.expr, into);
    case 'sys': {
      const pure =
        expr.name === '$signed' ||
        expr.name === '$unsigned' ||
        expr.name === '$clog2' ||
        expr.name === '$bits';
      let hasSys = !pure;
      if (expr.args) {
        for (const a of expr.args) hasSys = collectExprIds(a, into) || hasSys;
      }
      return hasSys;
    }
    default:
      return false;
  }
}

function collectConnOutputTargets(expr: Expr | null | undefined, into: Set<string>): void {
  if (!expr) return;
  if (expr.type === 'id' && !expr.path?.length) into.add(expr.name);
  else if (expr.type === 'sel' && !expr.path?.length) into.add(expr.name);
  else if (expr.type === 'concat') {
    for (const p of expr.parts) collectConnOutputTargets(p, into);
  }
}

function collectStmtWrites(stmt: any, into: Set<string>): void {
  if (!stmt || typeof stmt !== 'object') return;
  if (stmt.type === 'ba' || stmt.type === 'nba') {
    collectLValueNames(stmt.lv, into);
    return;
  }
  if (Array.isArray(stmt.stmts)) {
    for (const s of stmt.stmts) collectStmtWrites(s, into);
  }
  if (stmt.stmt) collectStmtWrites(stmt.stmt, into);
  if (stmt.body) collectStmtWrites(stmt.body, into);
  if (stmt.then) collectStmtWrites(stmt.then, into);
  if (stmt.else) collectStmtWrites(stmt.else, into);
  if (stmt.init?.lv) collectLValueNames(stmt.init.lv, into);
  if (stmt.step?.lv) collectLValueNames(stmt.step.lv, into);
  if (Array.isArray(stmt.items)) {
    for (const ci of stmt.items) if (ci?.body) collectStmtWrites(ci.body, into);
  }
}

/**
 * Elaborate a synthetic wrapper module combining multiple connected synthesizable
 * child instances inside `tbMod` (plus combinational `assign` glue nets between them),
 * promoting behavioral testbench drivers to `input` ports and hardware-driven nets
 * to `output` ports.
 */
function areSynthChildrenConnected(
  tbDesign: Design,
  synthInsts: { inst: Inst; childDesign: Design }[],
): boolean {
  const tbTopSignals = new Set<string>();
  for (const name of tbDesign.signals.keys()) {
    if (!name.includes('.')) tbTopSignals.add(name);
  }
  const perInst = synthInsts.map(({ inst, childDesign }) => {
    const inputs = new Set<string>();
    const outputs = new Set<string>();
    const childPorts = childDesign.order
      .filter((n) => !n.includes('.') && childDesign.signals.get(n)?.dir)
      .map((name) => ({ name, dir: childDesign.signals.get(name)!.dir! }));
    const portByName = new Map(childPorts.map((p) => [p.name, p]));
    const explicitPorts = new Set<string>();
    for (const c of inst.conns) {
      if (c.name && !c.wildcard) explicitPorts.add(c.name);
    }
    inst.conns.forEach((c, idx) => {
      if (c.wildcard) {
        for (const cp of childPorts) {
          if (explicitPorts.has(cp.name) || !tbTopSignals.has(cp.name)) continue;
          if (cp.dir === 'input' || cp.dir === 'inout') inputs.add(cp.name);
          if (cp.dir !== 'input') outputs.add(cp.name);
        }
        return;
      }
      const pName = c.name ?? childPorts[idx]?.name;
      const pInfo = pName ? portByName.get(pName) : undefined;
      if (c.implicit && !c.expr && c.name) {
        if (tbTopSignals.has(c.name)) {
          if (!pInfo || pInfo.dir === 'input' || pInfo.dir === 'inout') inputs.add(c.name);
          if (pInfo && pInfo.dir !== 'input') outputs.add(c.name);
        }
        return;
      }
      if (!pInfo || pInfo.dir === 'input' || pInfo.dir === 'inout') {
        const ids = new Set<string>();
        collectExprIds(c.expr, ids);
        for (const id of ids) {
          if (tbTopSignals.has(id)) inputs.add(id);
        }
      }
      if (pInfo && pInfo.dir !== 'input') {
        const outIds = new Set<string>();
        collectConnOutputTargets(c.expr, outIds);
        for (const id of outIds) {
          if (tbTopSignals.has(id)) outputs.add(id);
        }
      }
    });
    return { inputs, outputs };
  });
  for (let i = 0; i < perInst.length; i++) {
    for (let j = 0; j < perInst.length; j++) {
      if (i === j) continue;
      for (const sig of perInst[i].outputs) {
        if (perInst[j].inputs.has(sig)) return true;
      }
    }
  }
  return false;
}

function elaborateMultiDutAssembly(
  ast: AstDesign,
  tbDesign: Design,
  tbMod: Module,
  synthInsts: { inst: Inst; childDesign: Design }[],
): Design {
  const tbTopSignals = new Set<string>();
  for (const name of tbDesign.signals.keys()) {
    if (!name.includes('.')) tbTopSignals.add(name);
  }

  const behavDriven = new Set<string>();
  const tnameBySig = new Map<string, string>();
  const topAssigns: Assign[] = [];
  const keptMetaItems: Item[] = [];

  for (const item of tbMod.items) {
    if (item.type === 'initial' || item.type === 'always') {
      collectStmtWrites(item.body, behavDriven);
    } else if (item.type === 'assign') {
      topAssigns.push(item);
    } else if (item.type === 'typeddecl') {
      const hasUnpacked = item.dims?.some(Boolean) || item.mdims?.some(Boolean);
      if (!hasUnpacked && !item.range && !item.packedDims?.length) {
        for (const n of item.names) tnameBySig.set(n, item.tname);
      }
    } else if (item.type === 'decl' && item.tname) {
      const hasUnpacked = item.dims?.some(Boolean) || item.mdims?.some(Boolean);
      if (!hasUnpacked && !item.range && !item.packedDims?.length) {
        for (const n of item.names) tnameBySig.set(n, item.tname);
      }
    } else if (
      item.type === 'import' ||
      item.type === 'paramdecl' ||
      item.type === 'typedef' ||
      item.type === 'function'
    ) {
      keptMetaItems.push(item);
    }
  }

  const hwReferenced = new Set<string>();
  const hwDriven = new Set<string>();

  for (const { inst, childDesign } of synthInsts) {
    const childPorts = childDesign.order
      .filter((n) => !n.includes('.') && childDesign.signals.get(n)?.dir)
      .map((name) => ({ name, dir: childDesign.signals.get(name)!.dir! }));
    const portByName = new Map(childPorts.map((p) => [p.name, p]));
    const explicitPorts = new Set<string>();
    for (const c of inst.conns) {
      if (c.name && !c.wildcard) explicitPorts.add(c.name);
    }

    inst.conns.forEach((c, idx) => {
      if (c.wildcard) {
        for (const cp of childPorts) {
          if (explicitPorts.has(cp.name)) continue;
          if (tbTopSignals.has(cp.name)) {
            hwReferenced.add(cp.name);
            if (cp.dir !== 'input') hwDriven.add(cp.name);
          }
        }
        return;
      }
      const pName = c.name ?? childPorts[idx]?.name;
      const pInfo = pName ? portByName.get(pName) : undefined;
      if (c.implicit && !c.expr && c.name) {
        if (tbTopSignals.has(c.name)) {
          hwReferenced.add(c.name);
          if (pInfo && pInfo.dir !== 'input') hwDriven.add(c.name);
        }
        return;
      }
      const ids = new Set<string>();
      collectExprIds(c.expr, ids);
      for (const id of ids) {
        if (tbTopSignals.has(id)) hwReferenced.add(id);
      }
      if (pInfo && pInfo.dir !== 'input') {
        const outIds = new Set<string>();
        collectConnOutputTargets(c.expr, outIds);
        for (const id of outIds) {
          if (tbTopSignals.has(id)) hwDriven.add(id);
        }
      }
    });
  }

  // Include pure combinational top-level assigns whose targets aren't behaviorally driven
  const keptAssigns: Assign[] = [];
  for (const a of topAssigns) {
    const lvNames = new Set<string>();
    collectLValueNames(a.lv, lvNames);
    if ([...lvNames].some((n) => !tbTopSignals.has(n) || behavDriven.has(n))) continue;
    const rhsIds = new Set<string>();
    const hasRuntimeSys = collectExprIds(a.expr, rhsIds);
    if (hasRuntimeSys) continue;
    keptAssigns.push(a);
    for (const n of lvNames) {
      hwReferenced.add(n);
      hwDriven.add(n);
    }
    for (const n of rhsIds) {
      if (tbTopSignals.has(n)) hwReferenced.add(n);
    }
  }

  const orderedPortNames = tbDesign.order.filter((n) => !n.includes('.') && hwReferenced.has(n));
  const ports: AnsiPort[] = orderedPortNames.map((sName) => {
    const sig = tbDesign.signals.get(sName)!;
    const dir = hwDriven.has(sName) && !behavDriven.has(sName) ? 'output' : 'input';
    const tname = tnameBySig.get(sName);
    if (tname) {
      return {
        type: 'ansi',
        dir,
        kind: null,
        tname,
        range: null,
        name: sName,
      };
    }
    const lsb = sig.lsb ?? 0;
    const msb = lsb + sig.width - 1;
    return {
      type: 'ansi',
      dir,
      kind: 'wire',
      signed: Boolean(sig.signed),
      range: sig.width === 1 && lsb === 0 ? null : { msb: mkIntNum(msb), lsb: mkIntNum(lsb) },
      name: sName,
    };
  });

  const synthModName = `__owf_multi_dut_${tbMod.name}`;
  const wrapperMod: Module = {
    type: 'module',
    name: synthModName,
    ...(tbMod.imports ? { imports: tbMod.imports } : {}),
    params: [...tbMod.params],
    ports,
    items: [...keptMetaItems, ...keptAssigns, ...synthInsts.map((x) => x.inst)],
  };

  const augAst: AstDesign = {
    ...ast,
    modules: [...ast.modules, wrapperMod],
  };
  const d = elaborate(augAst, synthModName);
  d.name = synthInsts.map((x) => x.inst.inst).join('+');
  return d;
}

function buildExtractedDutFromMapped(
  instName: string,
  instNames: string[],
  moduleName: string,
  dutDesign: Design,
  mapped: MappedNetlist,
  sta: TimingReport,
  sim: SimResult,
  periodPs: number,
  modelOverride?: Partial<TimingModel>,
): ExtractedTestbenchDut {
  const prefix = instName ? `${instName}.` : '';
  const tickPs = detectTickScalePs(mapped, instName, sim, periodPs);
  const effModel: TimingModel = { ...ECP5_TIMING_MODEL, ...(modelOverride ?? {}) };
  const launchDelayPs = Math.min(
    effModel.ffClkToQPs + effModel.wireBasePs,
    Math.floor(periodPs / 2),
  );

  // F216: identify active clock-edge timestamps so testbench inputs driven via
  // `always @(posedge clk) d <= ...` receive a realistic flop clk-to-Q offset
  // instead of transitioning on the exact picosecond of the capture clock edge.
  const clkEdgesByBit = new Map<number, { pos: boolean; neg: boolean }>();
  for (const f of mapped.ffs) {
    const cur = clkEdgesByBit.get(f.clk) ?? { pos: false, neg: false };
    if (f.edge === 'posedge') cur.pos = true;
    else cur.neg = true;
    clkEdgesByBit.set(f.clk, cur);
  }
  for (const r of mapped.brams) {
    const cur = clkEdgesByBit.get(r.clk) ?? { pos: false, neg: false };
    if (r.edge === 'posedge') cur.pos = true;
    else cur.neg = true;
    clkEdgesByBit.set(r.clk, cur);
  }
  const clkPortNames = new Set<string>();
  const activeClkTimesPs = new Set<number>();
  for (const p of mapped.ports) {
    if (p.dir !== 'input' || p.width !== 1) continue;
    const bit = (mapped.portBits.get(p.name) ?? [])[0];
    const pol = bit !== undefined ? clkEdgesByBit.get(bit) : undefined;
    if (!pol) continue;
    clkPortNames.add(p.name);
    const ch = sim.changes.get(`${prefix}${p.name}`) ?? [];
    let prevVal: number | null = null;
    let prevX = 1;
    for (const [t, v, x = 0] of ch) {
      const nv = v & 1;
      const nx = x & 1;
      if (t > 0 && prevVal !== null) {
        const isPos =
          pol.pos && prevVal !== 1 && (nv === 1 || nx === 1) && !(prevX === 1 && nx === 1);
        const isNeg =
          pol.neg && prevVal !== 0 && (nv === 0 || nx === 1) && !(prevX === 1 && nx === 1);
        if (isPos || isNeg) activeClkTimesPs.add(Math.round(t * tickPs));
      }
      prevVal = nv;
      prevX = nx;
    }
  }

  const stimulus: Record<string, StimulusPoint[]> = {};
  for (const p of mapped.ports) {
    if (p.dir !== 'input') continue;
    const isClk = clkPortNames.has(p.name);
    const ch = sim.changes.get(`${prefix}${p.name}`) ?? [];
    stimulus[p.name] = ch.map(([t, value, xmask = 0, wideVal, wideX]) => {
      const rawPs = Math.round(t * tickPs);
      const shift = !isClk && rawPs > 0 && activeClkTimesPs.has(rawPs);
      return {
        timePs: shift ? rawPs + launchDelayPs : rawPs,
        ...(shift ? { clkEdgeBasePs: rawPs } : {}),
        value,
        xmask,
        ...(wideVal !== undefined ? { wideVal } : {}),
        ...(wideX !== undefined ? { wideX } : {}),
      };
    });
  }

  // Add one extra `periodPs` tail so the final combinational/clocked transition settles
  const maxTimePs = Math.max(periodPs, Math.round(sim.endTime * tickPs) + periodPs);

  return {
    instName,
    instNames,
    moduleName,
    dutDesign,
    mapped,
    sta,
    stimulus,
    maxTimePs,
    tickPs,
  };
}

/**
 * Inspect an elaborated testbench `Design` and its RTL `SimResult`, extract the
 * primary synthesizable DUT instance, techmap + run STA on it, and build its
 * picosecond input stimulus schedule from the testbench's recorded signal traces.
 * Returns `null` if the root module has no synthesizable child DUT instance.
 */
export function extractTestbenchDut(
  ast: AstDesign,
  tbDesign: Design,
  sim: SimResult,
  opts: ExtractDutOptions = {},
): ExtractedTestbenchDut | null {
  const periodPs = Math.max(10, Math.round(opts.periodPs ?? 10_000));
  const modMap = new Map<string, Module>();
  for (const m of ast.modules) modMap.set(m.name, m);

  const tbMod = modMap.get(tbDesign.name);
  if (!tbMod) return null;

  const insts: Inst[] = [];
  collectTopInsts(tbMod.items, insts);
  if (insts.length === 0) return null;

  // If no single instance was explicitly requested and the testbench wires
  // multiple synthesizable module instances together directly, synthesize the
  // entire connected multi-module assembly first.
  if (!opts.instName && insts.length > 1) {
    const synthChildren: { inst: Inst; childDesign: Design }[] = [];
    for (const cand of insts) {
      const childMod = modMap.get(cand.mod);
      if (!childMod) continue;
      try {
        const childDesign = elaborateDutInstance(ast, tbMod, cand, childMod);
        synthesize(childDesign);
        synthChildren.push({ inst: cand, childDesign });
      } catch {
        // Skip behavioral helper/monitor instances
      }
    }
    if (synthChildren.length >= 2 && areSynthChildrenConnected(tbDesign, synthChildren)) {
      try {
        const dutDesign = elaborateMultiDutAssembly(ast, tbDesign, tbMod, synthChildren);
        const mapped = techmap(optimize(synthesize(dutDesign)), opts.techmap);
        const sta = analyzeTiming(mapped, { periodPs, model: opts.model });
        const names = synthChildren.map((x) => x.inst.inst);
        return buildExtractedDutFromMapped(
          '',
          names,
          names.join('+'),
          dutDesign,
          mapped,
          sta,
          sim,
          periodPs,
          opts.model,
        );
      } catch {
        // Fall back cleanly to single primary DUT extraction below
      }
    }
  }

  // Prefer explicit `opts.instName`, then conventional `dut`/`uut` names, then source order.
  const ranked = [...insts].sort((a, b) => {
    if (opts.instName) {
      if (a.inst === opts.instName) return -1;
      if (b.inst === opts.instName) return 1;
    }
    const aPref = /^(dut|uut)$/i.test(a.inst) ? 0 : 1;
    const bPref = /^(dut|uut)$/i.test(b.inst) ? 0 : 1;
    return aPref - bPref;
  });

  for (const cand of ranked) {
    if (opts.instName && cand.inst !== opts.instName) continue;
    const dutMod = modMap.get(cand.mod);
    if (!dutMod) continue;

    let dutDesign: Design;
    let mapped: MappedNetlist;
    let sta: TimingReport;
    try {
      dutDesign = elaborateDutInstance(ast, tbMod, cand, dutMod);
      mapped = techmap(optimize(synthesize(dutDesign)), opts.techmap);
      sta = analyzeTiming(mapped, { periodPs, model: opts.model });
    } catch (e) {
      if (e instanceof SynthError) continue;
      continue;
    }

    return buildExtractedDutFromMapped(
      cand.inst,
      [cand.inst],
      cand.mod,
      dutDesign,
      mapped,
      sta,
      sim,
      periodPs,
      opts.model,
    );
  }

  return null;
}

/**
 * Convenience runner: run picosecond Gate Timing on an `ExtractedTestbenchDut`
 * using its testbench-captured stimulus, returning traces scoped under
 * `${extracted.instName}.<sig>`.
 */
export function simulateExtractedDutTimed(
  extracted: ExtractedTestbenchDut,
  opts: Omit<TimedSimOptions, 'stimulus' | 'maxTimePs'> = {},
): TimedSimResult {
  const basePeriodPs = Math.max(1, extracted.sta.targetPeriodPs);
  const periodPs = Math.max(10, Math.round(opts.periodPs ?? basePeriodPs));
  const scale = periodPs / basePeriodPs;
  const effModel: TimingModel = { ...extracted.sta.model, ...(opts.model ?? {}) };
  const launchDelayPs = Math.min(
    effModel.ffClkToQPs + effModel.wireBasePs,
    Math.floor(periodPs / 2),
  );
  const stimulus: Record<string, StimulusPoint[]> =
    scale === 1 && !opts.model
      ? extracted.stimulus
      : Object.fromEntries(
          Object.entries(extracted.stimulus).map(([port, pts]) => [
            port,
            pts.map((pt) => {
              if (pt.clkEdgeBasePs !== undefined) {
                const basePs = Math.round(pt.clkEdgeBasePs * scale);
                return { ...pt, timePs: basePs + launchDelayPs, clkEdgeBasePs: basePs };
              }
              return { ...pt, timePs: Math.round(pt.timePs * scale) };
            }),
          ]),
        );
  const maxTimePs =
    scale === 1 ? extracted.maxTimePs : Math.max(periodPs, Math.round(extracted.maxTimePs * scale));

  const raw = simulateTimedMapped(extracted.mapped, {
    ...opts,
    periodPs,
    maxTimePs,
    stimulus,
  });

  const prefix = extracted.instName ? `${extracted.instName}.` : '';
  const scopedChanges = new Map<string, Change[]>();
  for (const [name, list] of raw.changes) {
    scopedChanges.set(prefix + name, list);
  }

  return {
    ...raw,
    changes: scopedChanges,
    signals: raw.signals.map((s) => ({
      ...s,
      name: prefix + s.name,
    })),
    clkName: raw.clkName ? prefix + raw.clkName : undefined,
    rstName: raw.rstName ? prefix + raw.rstName : undefined,
    violations: raw.violations.map((v) => ({
      ...v,
      target: prefix + v.target,
      dataBit: prefix + v.dataBit,
      clockBit: prefix + v.clockBit,
    })),
  };
}
