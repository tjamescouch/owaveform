{
  function binfold(head, tail) {
    return tail.reduce((l, t) => ({ type: "bin", op: t[1], l, r: t[3] }), head);
  }
  // `e inside {a, [lo:hi]}` (IEEE 1800-2017 11.4.13) as the expression that
  // says the same: `(e ==? a) || (e >= lo && e <= hi)`. A value is compared
  // with `==?`, so its x and z bits are don't-cares; the `||` gives 1 if any
  // member matches, otherwise x if a comparison was x, otherwise 0. Each term
  // gets its own copy of `e`.
  function insideExpr(e, items) {
    const copy = () => JSON.parse(JSON.stringify(e));
    return items
      .map(it => it.range
        ? { type: "bin", op: "&&",
            l: { type: "bin", op: ">=", l: copy(), r: it.range[0] },
            r: { type: "bin", op: "<=", l: copy(), r: it.range[1] } }
        : { type: "bin", op: "==?", l: copy(), r: it.value })
      .reduce((l, r) => ({ type: "bin", op: "||", l, r }));
  }
  // a relational chain: `<`, `<=`, `>`, `>=` and `inside`, left to right
  function relfold(head, tail) {
    return tail.reduce(
      (l, t) => t.inside ? insideExpr(l, t.inside) : { type: "bin", op: t[1], l, r: t[3] },
      head);
  }
  function resolveSigned(sgn, dflt) {
    return sgn ? sgn === "signed" : dflt;
  }
  function oneNum() {
    return { type: "num", width: 32, value: 1, signed: true, unsized: true };
  }
  function packRangeProps(ranges) {
    if (!ranges || ranges.length === 0) return { range: null };
    if (ranges.length === 1) return { range: ranges[0] };
    return { range: ranges[0], packedDims: ranges };
  }
  function lvalueToExpr(lv) {
    if (lv.parts) {
      return { type: "concat", parts: lv.parts.map(p => lvalueToExpr(p)) };
    }
    const p = {
      ...(lv.path ? { path: lv.path } : {}),
      ...(lv.steps ? { steps: lv.steps } : {})
    };
    if (lv.sels) return { type: "sel", name: lv.name, ...p, sel: lv.sels[0], sels: lv.sels };
    if (lv.sel) return { type: "sel", name: lv.name, ...p, sel: lv.sel };
    return { type: "id", name: lv.name, ...p };
  }
  function makeBodyBlock(decls, stmts) {
    if (decls.length === 0 && stmts.length === 1) return stmts[0];
    return {
      type: "block",
      ...(decls.length ? { decls } : {}),
      stmts
    };
  }
  // A function with an output or inout argument (IEEE 1800-2017 13.4) is kept
  // as a task, which already writes its outputs back. A value it returns goes
  // out through one more output, named after the function, so `f = e` in the
  // body is unchanged and `return e` becomes `f = e; return`.
  function outputFunction(name, auto, ret, ports, decls, stmts, endLbl, loc) {
    const returning = (s) => {
      if (!s || typeof s !== "object") return s;
      if (Array.isArray(s)) return s.map(returning);
      if (s.type === "return" && s.expr) {
        return { type: "block", stmts: [
          { type: "ba", lv: { name, sel: null }, expr: s.expr, loc: s.loc },
          { type: "return", expr: null, loc: s.loc }
        ] };
      }
      const out = {};
      for (const k of Object.keys(s)) {
        out[k] = k === "stmts" || k === "stmt" || k === "then" || k === "else" || k === "body" || k === "items" || k === "dflt"
          ? returning(s[k]) : s[k];
      }
      return out;
    };
    const all = ports.slice();
    if (!ret.isVoid) {
      all.push({
        dir: "output",
        name,
        range: ret.range,
        ...(ret.signed ? { signed: true } : {}),
        ...(ret.retType ? { dataType: ret.retType } : {})
      });
      stmts = stmts.map(returning);
    }
    if (auto) {
      // The task is static. A function runs in no time, so unless it calls
      // itself (refused when the design is elaborated) only one call is ever
      // live, and `automatic` then means just this: every call starts with
      // its outputs and locals fresh. So set them at the top of the body, a
      // local to its initialiser and the rest to x (0 in a 2-state type).
      const fresh = () => ({ type: "num", width: 1, value: 0, fill: "x", xmask: 1 });
      const set = (n, e) => ({ type: "ba", lv: { name: n, sel: null }, expr: e, loc });
      const pre = [];
      for (const p of all) if (p.dir === "output") pre.push(set(p.name, fresh()));
      for (const d of decls) {
        if (d.type !== "decl" && d.type !== "typeddecl") continue;
        d.names.forEach((n, i) => {
          if ((d.dims && d.dims[i]) || (d.mdims && d.mdims[i])) {
            error(`automatic function '${name}' has an output argument and an unpacked array '${n}': not supported`);
          }
          const ini = d.inits && d.inits.find(x => x.name === n);
          pre.push(set(n, ini && ini.init ? ini.init : fresh()));
          if (ini) ini.init = null;
        });
      }
      stmts = pre.concat(stmts);
    }
    return {
      type: "task",
      name,
      ...(auto ? { automatic: true } : {}),
      ports: all,
      decls,
      body: stmts.length === 1 ? stmts[0] : { type: "block", stmts },
      fromFunction: true,
      ...(ret.isVoid ? {} : { result: name }),
      ...(endLbl ? { endLabel: endLbl } : {}),
      loc
    };
  }
  function hierRef(head, tail) {
    if (tail.length === 0) return { name: head.name, sels: head.sels };
    const all = [head, ...tail.map(t => t[3])];
    const prefix = all.slice(0, -1);
    const leaf = all[all.length - 1];
    const steps = all.map(s => ({ name: s.name, sels: s.sels }));
    let hasPrefixSels = false;
    let canMakeHierPath = true;
    const segs = [];
    for (const p of prefix) {
      if (p.sels.length === 0) {
        segs.push({ name: p.name, idx: null });
      } else if (p.sels.length === 1 && p.sels[0].type === "bit") {
        hasPrefixSels = true;
        segs.push({ name: p.name, idx: p.sels[0].idx });
      } else {
        hasPrefixSels = true;
        canMakeHierPath = false;
      }
    }
    if (!hasPrefixSels) {
      return { name: all.map(s => s.name).join("."), steps, sels: leaf.sels };
    }
    const name = prefix.map(s => s.name + (s.sels.length ? "[]" : "")).join(".") + "." + leaf.name;
    if (canMakeHierPath) {
      segs.push({ name: leaf.name, idx: null });
      return { name, path: segs, steps, sels: leaf.sels };
    }
    return { name, steps, sels: leaf.sels };
  }
  function wordsOf(v, width) {
    const out = [];
    const n = Math.ceil(width / 32);
    for (let i = 0; i < n; i++) out.push(Number((v >> BigInt(32 * i)) & 0xffffffffn));
    return out;
  }
  // A call's arguments as written: each by position or by name, any left out.
  function callArgs(raw) {
    const out = { args: raw.map(a => (a && a.expr) || { type: "num", width: 1, value: 0 }) };
    if (raw.some(a => !a || !a.expr)) out.omitted = raw.map(a => !a || !a.expr);
    if (raw.some(a => a && a.name !== null)) out.argNames = raw.map(a => (a ? a.name : null));
    return out;
  }

  function decimalNum(digits) {
    const clean = digits.replace(/_/g, "");
    const big = BigInt(clean);
    // an unsized decimal is SIGNED in Verilog, and one whose value
    // sets bit 31 or beyond is still a positive VALUE: Icarus holds
    // it as a signed literal just wide enough for the value plus a
    // zero sign bit (33 bits for 3000000000, 65 for 2^63).
    const node = { type: "num", width: 32, value: Number(big & 0xffffffffn) >>> 0,
                   signed: true, unsized: true };
    if (big >= 0x80000000n) {
      node.uwidth = big.toString(2).length + 1;
      if (big > 0xffffffffn) {
        node.wideWords = wordsOf(big, node.uwidth);
      }
    }
    return node;
  }
  // Parse a based literal via BigInt throughout (no float64 rounding > 2^53),
  // tracking x/z/? digits as don't-care masks and preserving bits > 32 on
  // unsized based literals ('h1_0000_0000, 'd5000000000).
  function basedNum(widthStr, base, digits, signed = false) {
    const radix = { b: 2, h: 16, d: 10, o: 8 }[base.toLowerCase()];
    const clean = digits.replace(/_/g, "");
    const sized = widthStr != null;
    let big = 0n, bx = 0n, bz = 0n;
    let natW = 32;
    if (radix === 10) {
      big = BigInt(clean.replace(/[xXzZ?]/g, "0") || "0");
      natW = signed
        ? (big === 0n ? 1 : big.toString(2).length + 1)
        : (big === 0n ? 1 : big.toString(2).length);
    } else {
      const bits = BigInt({ 2: 1, 8: 3, 16: 4 }[radix]);
      const full = (1n << bits) - 1n;
      for (const ch of clean) {
        const isX = ch === "x" || ch === "X";
        const isZ = ch === "z" || ch === "Z" || ch === "?";
        const d = isX || isZ ? 0n : BigInt(parseInt(ch, radix));
        big = (big << bits) | d;
        bx = (bx << bits) | (isX ? full : 0n);
        bz = (bz << bits) | (isZ ? full : 0n);
      }
      natW = clean.length * Number(bits);
    }
    const width = sized ? parseInt(widthStr, 10) : 32;
    const effW = sized ? width : Math.max(32, natW);
    const m = effW > 0 ? (1n << BigInt(effW)) - 1n : 0n;
    // left-extension: a leading x/z digit extends as x/z to the full width
    if (radix !== 10 && natW < effW) {
      const ext = m & ~((1n << BigInt(natW)) - 1n);
      if (/^[xX]/.test(clean)) bx |= ext;
      else if (/^[zZ?]/.test(clean)) bz |= ext;
    }
    big &= m;
    bx &= m;
    bz &= m;
    const value = Number(big & 0xffffffffn) >>> 0;
    const xmask = Number(bx & 0xffffffffn) >>> 0;
    const zmask = Number(bz & 0xffffffffn) >>> 0;
    const node = { type: "num", width, value };
    if (!sized) {
      node.unsized = true;
      node.based = radix;
      node.basedWidth = natW;
      if (effW > 32) node.uwidth = effW;
    }
    if (effW > 32) {
      node.wideWords = wordsOf(big, effW);
      if (bx) node.wideX = wordsOf(bx, effW);
      if (bz) node.wideZ = wordsOf(bz, effW);
    }
    if (signed) node.signed = true;
    if (xmask) node.xmask = xmask;
    if (zmask) node.zmask = zmask;
    return node;
  }
}

Start
  = _ items:(TopItem _)+
    { const topItems = items.map(i => i[0]);
      const modules = topItems.filter(i => i.type === "module");
      const packages = topItems.filter(i => i.type === "package");
      const imports = topItems.filter(i => i.type === "import");
      return {
        type: "design",
        modules,
        ...(packages.length ? { packages } : {}),
        ...(imports.length ? { imports } : {}),
        topItems
      }; }

TopItem
  = Module
  / Interface
  / PackageDecl
  / PackageItem

EndLabel
  = _ ":" _ name:Ident { return name; }

PackageDecl
  = "package" !IdChar __ name:Ident _ ";" _ items:(PackageItem _)* "endpackage" !IdChar endLbl:EndLabel?
    { if (endLbl && endLbl !== name) error(`endpackage label '${endLbl}' does not match package '${name}'`);
      return {
        type: "package",
        name,
        items: items.map(i => i[0]),
        ...(endLbl ? { endLabel: endLbl } : {}),
        loc: location()
      }; }

PackageItem
  = ImportDecl
  / ParamItem
  / TypedefDecl
  / BlockVarDecl
  / FunctionDecl
  / TaskDecl
  / TypedDecl

ImportDecl
  = "import" !IdChar __ &(Ident _ "::") head:ImportItem tail:(_ "," _ ImportItem)* _ ";"
    { return { type: "import", items: [head, ...tail.map(t => t[3])], loc: location() }; }

ImportItem
  = pkg:Ident _ "::" _ "*" { return { pkg, name: "*" }; }
  / pkg:Ident _ "::" _ name:Ident { return { pkg, name }; }

QualIdent
  = pkg:Ident _ "::" _ sym:Ident { return pkg + "::" + sym; }

TypeIdent
  = QualIdent
  / Ident

Module
  = MODULE __ name:Ident _ imports:(ImportDecl _)* params:ParamHeader? _ ports:PortList? _ ";" _ items:(Item _)* ENDMODULE endLbl:EndLabel?
    { if (endLbl && endLbl !== name) error(`endmodule label '${endLbl}' does not match module '${name}'`);
      const imps = imports.map(i => i[0]);
      return {
        type: "module",
        name,
        ...(imps.length ? { imports: imps } : {}),
        params: params || [],
        ports: ports || [],
        items: items.map(i => i[0]),
        ...(endLbl ? { endLabel: endLbl } : {}),
        loc: location()
      }; }

// An interface (IEEE 1800-2017 25) is kept as a module that is marked as
// one: its signals, parameters, processes, functions and tasks are a
// module's. `interface` is not a reserved word here, so Verilog sources that
// use it as a name still parse; it is read as the keyword only where a
// description may start.
Interface
  = "interface" !IdChar __ name:Ident _ imports:(ImportDecl _)* params:ParamHeader? _ ports:PortList? _ ";" _ items:((ModportDecl / Item) _)* "endinterface" !IdChar endLbl:EndLabel?
    { if (endLbl && endLbl !== name) error(`endinterface label '${endLbl}' does not match interface '${name}'`);
      const imps = imports.map(i => i[0]);
      const modports = items.map(i => i[0]).filter(i => i.type === "modport").flatMap(i => i.modports);
      const seenMp = new Set();
      for (const m of modports) {
        if (seenMp.has(m.name)) error(`modport '${m.name}' is declared twice in interface '${name}'`);
        seenMp.add(m.name);
      }
      items = items.filter(i => i[0].type !== "modport");
      return {
        type: "module",
        isInterface: true,
        name,
        ...(imps.length ? { imports: imps } : {}),
        params: params || [],
        ports: ports || [],
        items: items.map(i => i[0]),
        ...(modports.length ? { modports } : {}),
        ...(endLbl ? { endLabel: endLbl } : {}),
        loc: location()
      }; }

// `modport m (input a, b, output c, import send), s (...);` names a view of
// the interface: the members a module taking `bus_if.m` may use, and which
// way each signal goes as that module sees it (IEEE 1800-2017 25.5). A
// direction carries on to the names after it until the next one. Modport
// expressions (`.name(expr)`), `export`, clocking blocks and full task
// prototypes are not read.
ModportDecl
  = "modport" !IdChar __ head:ModportItem tail:(_ "," _ ModportItem)* _ ";"
    { return { type: "modport", modports: [head, ...tail.map(t => t[3])] }; }

ModportItem
  = name:Ident _ "(" _ head:ModportPort tail:(_ "," _ ModportPort)* _ ")"
    { const ports = [];
      let dir = null;
      for (const p of [head, ...tail.map(t => t[3])]) {
        if (p.dir) dir = p.dir;
        if (!dir) error(`modport '${name}': '${p.name}' has no direction`);
        if (ports.some(q => q.name === p.name)) error(`modport '${name}' lists '${p.name}' twice`);
        ports.push({ dir, name: p.name });
      }
      return { name, ports, loc: location() }; }

ModportPort
  = dir:ModportDir __ name:Ident { return { dir, name }; }
  / name:Ident { return { dir: null, name }; }

ModportDir
  = d:("input" / "output" / "inout" / "ref" / "import") !IdChar { return d; }

ParamHeader
  = "#" _ "(" _ head:HeaderParam tail:(_ "," _ HeaderParam)* _ ")"
    { // a list entry without its own `parameter` keyword, type, or range inherits
      // the previous entry's type/range: #(parameter [7:0] A = 1, B = 4) or
      // #(parameter int A = 1, B = 4) (F19)
      const out = [head];
      let prev = head;
      for (const t of tail) {
        const p = t[3];
        if (!p.kw && !p.isType && !p.dataType && !p.range && p.signed === undefined) {
          if (prev.dataType) p.dataType = prev.dataType;
          else {
            p.range = prev.range;
            if (prev.signed) p.signed = true;
          }
        }
        if (p.signed === false) delete p.signed;
        out.push(p);
        prev = p;
      }
      if (head.signed === false) delete head.signed;
      for (const p of out) delete p.kw;
      return out; }

HeaderParam
  = kw:(PARAMETER __)? TYPE __ name:Ident _ "=" _ spec:TypeSpec
    { return { name, value: { type: "num", width: 32, value: 0 }, range: null, kw: !!kw, isType: true, defaultType: spec }; }
  / kw:(PARAMETER __)? dt:ParamDataType _ name:Ident _ "=" _ e:Expr
    { return { name, value: e, range: null, kw: !!kw, dataType: dt }; }
  / kw:(PARAMETER __)? sgn:(Signing __)? ranges:PackedRanges? _ name:Ident _ "=" _ e:Expr
    { return {
        name,
        value: e,
        ...packRangeProps(ranges),
        kw: !!kw,
        ...(sgn ? { signed: sgn[0] === "signed" } : {})
      }; }

ParamDataType
  = st:StructUnionType { return st; }
  / en:EnumType { return en; }
  / kind:NetKind _ sgn:(Signing __)? ranges:PackedRanges?
    { return { t: "net", kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges) }; }
  / kind:IntKind _ sgn:(Signing __)?
    { return { t: "net", kind, signed: resolveSigned(sgn && sgn[0], true), range: null }; }
  / tname:TypeIdent _ ranges:PackedRanges? &(_ Ident _ ("=" / ",")) 
    { return { t: "ref", name: tname, ...(ranges ? packRangeProps(ranges) : {}) }; }

PortList
  = "(" _ head:PortItem tail:(_ "," _ PortItem)* _ ")"
    { return [head, ...tail.map(t => t[3])]; }
  / "(" _ ")" { return []; }

PortItem
  = dir:Direction __ st:StructUnionType _ name:Ident init:(_ "=" _ Expr)?
    { if (init && dir !== "output") error("only an output port can have an initial value");
      return { type: "ansi", dir, kind: null, dataType: st, signed: st.signed, range: null, name,
               ...(init ? { init: init[3] } : {}) }; }
  / dir:Direction __ en:EnumType _ name:Ident init:(_ "=" _ Expr)?
    { if (init && dir !== "output") error("only an output port can have an initial value");
      return { type: "ansi", dir, kind: null, dataType: en, signed: false, range: null, name,
               ...(init ? { init: init[3] } : {}) }; }
  / dir:Direction __ kind:PortIntKind _ sgn:(Signing __)? _ name:Ident init:(_ "=" _ Expr)?
    { if (init && dir !== "output") error("only an output port can have an initial value");
      return { type: "ansi", dir, kind, signed: resolveSigned(sgn && sgn[0], true), range: null, name,
               ...(init ? { init: init[3] } : {}) }; }
  / dir:Direction __ kind:PortNetKind _ sgn:(Signing __)? ranges:PackedRanges? _ name:Ident init:(_ "=" _ Expr)?
    { if (init && dir !== "output") error("only an output port can have an initial value");
      return { type: "ansi", dir, kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges), name,
               ...(init ? { init: init[3] } : {}) }; }
  / dir:Direction __ sgn:Signing _ ranges:PackedRanges? _ name:Ident init:(_ "=" _ Expr)?
    { if (init && dir !== "output") error("only an output port can have an initial value");
      return { type: "ansi", dir, kind: null, signed: sgn === "signed", ...packRangeProps(ranges), name,
               ...(init ? { init: init[3] } : {}) }; }
  / dir:Direction __ tname:TypeIdent _ ranges:PackedRanges? _ name:Ident init:(_ "=" _ Expr)?
    { if (init && dir !== "output") error("only an output port can have an initial value");
      return { type: "ansi", dir, kind: null, tname, signed: false, ...packRangeProps(ranges), name,
               ...(init ? { init: init[3] } : {}) }; }
  / dir:Direction _ ranges:PackedRanges? _ name:Ident init:(_ "=" _ Expr)?
    { if (init && dir !== "output") error("only an output port can have an initial value");
      return { type: "ansi", dir, kind: null, signed: false, ...packRangeProps(ranges), name,
               ...(init ? { init: init[3] } : {}) }; }
  / iface:Ident mp:(_ "." _ Ident)? __ name:Ident
    { return { type: "iface", iface, ...(mp ? { modport: mp[3] } : {}), name }; }
  / name:Ident { return { type: "plain", name }; }

// Contextual SV types (bit, logic, byte, shortint, int, longint) are not
// reserved words, so a port may be NAMED bit or byte: they read as a type only
// when signing, a range, or a port name follows (F128). wire, reg, and integer
// are reserved and always read as a type.
PortNetKind
  = WIRE { return "wire"; }
  / REG { return "reg"; }
  / k:(LOGIC { return "logic"; } / BIT { return "bit"; }) _ &(Signing / "[" / [a-zA-Z_]) { return k; }

PortIntKind
  = INTEGER { return "integer"; }
  / k:(LONGINT { return "longint"; } / SHORTINT { return "shortint"; } / BYTE { return "byte"; } / INT { return "int"; })
    _ &(Signing / [a-zA-Z_]) { return k; }

Direction = INPUT { return "input"; } / OUTPUT { return "output"; } / INOUT { return "inout"; }
Signing = SIGNED { return "signed"; } / UNSIGNED { return "unsigned"; }

NetKind
  = WIRE { return "wire"; }
  / REG { return "reg"; }
  / LOGIC { return "logic"; }
  / BIT { return "bit"; }

IntKind
  = INTEGER { return "integer"; }
  / LONGINT { return "longint"; }
  / SHORTINT { return "shortint"; }
  / BYTE { return "byte"; }
  / INT { return "int"; }

Item = ImportDecl / ParamItem / TypedefDecl / Decl / AssignStmt / AlwaysBlock / InitialBlock / FunctionDecl / TaskDecl / GenvarDecl / GenerateBlock / BareGenerate / ConcurrentAssert / GateInst / Instantiation / TypedDecl

GenvarDecl
  = GENVAR __ names:IdentList _ ";"
    { return { type: "genvar", names }; }

GenerateBlock
  = GENERATE _ items:(GenItem _)* ENDGENERATE
    { return { type: "generate", items: items.map(i => i[0]) }; }

// A generate construct written without `generate ... endgenerate`, which
// Verilog-2005 made optional (IEEE 1364-2005 12.4) and SystemVerilog code
// usually leaves out. It is the same tree as the bracketed form.
BareGenerate
  = g:(GenFor / GenIf / GenCase)
    { return { type: "generate", items: [g] }; }

GenItem = GenFor / GenIf / GenCase / Item

// `case (K) 0, 1: ...; default: ...; endcase` among generate items chooses one
// arm: it is read as the chain of `if`s that says the same, the arms in order
// and each compared with `===`, wherever `default` is written.
GenCase
  = CASE _ "(" _ sel:Expr _ ")" _ arms:(GenCaseArm _)* ENDCASE
    { const as = arms.map(a => a[0]);
      const dflts = as.filter(a => a.exprs === null);
      if (dflts.length > 1) error("a generate case has more than one default");
      let chain = dflts.length ? dflts[0].body : null;
      const rest = as.filter(a => a.exprs !== null);
      if (rest.length === 0) {
        if (!chain) error("a generate case needs at least one arm");
        return { type: "genif", cond: oneNum(), then: chain, else: null };
      }
      for (let i = rest.length - 1; i >= 0; i--) {
        const cond = rest[i].exprs
          .map(e => ({ type: "bin", op: "===", l: sel, r: e }))
          .reduce((l, r) => ({ type: "bin", op: "||", l, r }));
        const node = { type: "genif", cond, then: rest[i].body, else: chain };
        chain = i === 0 ? node : { label: null, block: false, items: [node] };
      }
      return chain; }

GenCaseArm
  = DEFAULT _ ":"? _ body:GenBody { return { exprs: null, body }; }
  / head:Expr tail:(_ "," _ Expr)* _ ":" _ body:GenBody
    { return { exprs: [head, ...tail.map(t => t[3])], body }; }

GenFor
  = FOR _ "(" _ gv:(GENVAR __)? init:ForAssign _ ";" _ cond:Expr _ ";" _ step:ForAssign _ ")" _ body:GenBody
    { return { type: "genfor", ...(gv ? { genvar: true } : {}), init, cond, step, body }; }

GenIf
  = IF _ "(" _ cond:Expr _ ")" _ thenB:GenBody elseB:(_ ELSE _ GenBody)?
    { return { type: "genif", cond, then: thenB, else: elseB ? elseB[3] : null }; }

GenBody
  = BEGIN _ label:(":" _ Ident)? _ items:(GenItem _)* END endLbl:EndLabel?
    { const lbl = label ? label[2] : null;
      if (endLbl && endLbl !== lbl) error(`end label '${endLbl}' does not match block label '${lbl ?? ""}'`);
      return { label: lbl, block: true, items: items.map(i => i[0]) }; }
  / item:GenItem
    { return { label: null, block: false, items: [item] }; }

ParamItem
  = kind:(PARAMETER { return "parameter"; } / LOCALPARAM { return "localparam"; })
    __ TYPE __ head:TypeParamAssign tail:(_ "," _ TypeParamAssign)* _ ";"
    { return { type: "paramdecl", kind, range: null, params: [], isType: true, typeParams: [head, ...tail.map(t => t[3])] }; }
  / kind:(PARAMETER { return "parameter"; } / LOCALPARAM { return "localparam"; })
    __ dt:ParamDataType _ head:ParamAssign tail:(_ "," _ ParamAssign)* _ ";"
    { return { type: "paramdecl", kind, range: null, dataType: dt, params: [head, ...tail.map(t => t[3])] }; }
  / kind:(PARAMETER { return "parameter"; } / LOCALPARAM { return "localparam"; })
    _ sgn:(Signing __)? ranges:PackedRanges? _ head:ParamAssign tail:(_ "," _ ParamAssign)* _ ";"
    { return {
        type: "paramdecl",
        kind,
        ...packRangeProps(ranges),
        params: [head, ...tail.map(t => t[3])],
        ...(sgn && sgn[0] === "signed" ? { signed: true } : {})
      }; }

TypeParamAssign
  = name:Ident _ "=" _ spec:TypeSpec { return { name, spec }; }

ParamAssign
  = name:Ident _ "=" _ e:Expr { return { name, value: e }; }

Decl
  = dir:Direction __ st:StructUnionType _ vars:VarInitList _ ";"
    { if (dir !== "output" && vars.inits) error("only an output port can have an initial value");
      return { type: "decl", dir, kind: null, dataType: st, signed: st.signed, range: null, ...vars }; }
  / dir:Direction __ kind:PortIntKind _ sgn:(Signing __)? _ vars:VarInitList _ ";"
    { if (dir !== "output" && vars.inits) error("only an output port can have an initial value");
      return { type: "decl", dir, kind, signed: resolveSigned(sgn && sgn[0], true), range: null, ...vars }; }
  / dir:Direction __ kind:PortNetKind _ sgn:(Signing __)? ranges:PackedRanges? _ vars:VarInitList _ ";"
    { if (dir !== "output" && vars.inits) error("only an output port can have an initial value");
      return { type: "decl", dir, kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges), ...vars }; }
  / dir:Direction __ sgn:Signing _ ranges:PackedRanges? _ vars:VarInitList _ ";"
    { if (dir !== "output" && vars.inits) error("only an output port can have an initial value");
      return { type: "decl", dir, kind: null, signed: sgn === "signed", ...packRangeProps(ranges), ...vars }; }
  / dir:Direction __ tname:TypeIdent _ ranges:PackedRanges? _ vars:VarInitList _ ";"
    { if (dir !== "output" && vars.inits) error("only an output port can have an initial value");
      return { type: "decl", dir, kind: null, tname, signed: false, ...packRangeProps(ranges), ...vars }; }
  / dir:Direction _ ranges:PackedRanges? _ vars:VarInitList _ ";"
    { if (dir !== "output" && vars.inits) error("only an output port can have an initial value");
      return { type: "decl", dir, kind: null, signed: false, ...packRangeProps(ranges), ...vars }; }
  / st:StructUnionType _ names:DeclAssignList _ ";"
    { const hasDims = names.some(n => n.dim || n.dims);
      const hasInits = names.some(n => n.init);
      return {
        type: "decl",
        dir: null,
        kind: null,
        dataType: st,
        signed: st.signed,
        range: null,
        names: names.map(n => n.name),
        ...(hasInits || hasDims ? { inits: names } : {}),
        ...(hasDims ? {
          dims: names.map(n => n.dim || null),
          mdims: names.map(n => n.dims || null)
        } : {})
      }; }
  / kind:NetKind _ sgn:(Signing __)? ranges:PackedRanges? _ names:DeclAssignList _ ";"
    { return { type: "decl", dir: null, kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges),
               names: names.map(n => n.name), inits: names,
               dims: names.map(n => n.dim || null),
               mdims: names.map(n => n.dims || null) }; }
  / kind:IntKind __ sgn:(Signing __)? names:DeclAssignList _ ";"
    { const hasDims = names.some(n => n.dim || n.dims);
      const hasInits = names.some(n => n.init);
      return {
        type: "decl",
        dir: null,
        kind,
        signed: resolveSigned(sgn && sgn[0], true),
        range: null,
        names: names.map(n => n.name),
        ...(hasInits || hasDims ? { inits: names } : {}),
        ...(hasDims ? {
          dims: names.map(n => n.dim || null),
          mdims: names.map(n => n.dims || null)
        } : {})
      }; }
  / e:EnumType _ names:DeclAssignList _ ";"
    { // inline enum variable(s): the members are module constants, the
      // variable takes the enum's base type (int when unstated)
      const hasDims = names.some(n => n.dim || n.dims);
      const hasInits = names.some(n => n.init);
      return {
        type: "decl",
        dir: null,
        kind: "enum",
        signed: false,
        range: null,
        names: names.map(n => n.name),
        ...(hasInits || hasDims ? { inits: names } : {}),
        ...(hasDims ? {
          dims: names.map(n => n.dim || null),
          mdims: names.map(n => n.dims || null)
        } : {}),
        enum: e
      }; }

// ---- SystemVerilog types (stage 2+): typedef, enum, packed struct/union, user-typed decls ----

TypedefDecl
  = TYPEDEF __ base:TypeSpec _ name:Ident _ ";"
    { return { type: "typedef", name, base }; }

TypeSpec
  = s:StructUnionType { return s; }
  / e:EnumType { return e; }
  / kind:NetKind _ sgn:(Signing __)? ranges:PackedRanges?
    { return { t: "net", kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges) }; }
  / kind:IntKind _ sgn:(Signing)?
    { return { t: "net", kind, signed: resolveSigned(sgn, true), range: null }; }
  / name:TypeIdent _ ranges:PackedRanges?
    { return { t: "ref", name, ...(ranges ? packRangeProps(ranges) : {}) }; }

// TypeSpecs that cannot be confused with a plain expression/identifier
// (used in `$bits(TypeSpec)` and `#(.T(TypeSpec))` where plain `Ident` already
// parses as `Id` and resolves against typedefs at elaboration).
ExplicitTypeSpec
  = s:StructUnionType { return s; }
  / e:EnumType { return e; }
  / kind:(WIRE { return "wire"; } / REG { return "reg"; }) _ sgn:(Signing __)? ranges:PackedRanges?
    { return { t: "net", kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges) }; }
  / INTEGER _ sgn:(Signing)?
    { return { t: "net", kind: "integer", signed: resolveSigned(sgn, true), range: null }; }
  / kind:(LOGIC { return "logic"; } / BIT { return "bit"; }) _ sgn:Signing _ ranges:PackedRanges?
    { return { t: "net", kind, signed: sgn === "signed", ...packRangeProps(ranges) }; }
  / kind:(LOGIC { return "logic"; } / BIT { return "bit"; }) _ ranges:PackedRanges
    { return { t: "net", kind, signed: false, ...packRangeProps(ranges) }; }
  / kind:(LONGINT { return "longint"; } / SHORTINT { return "shortint"; } / BYTE { return "byte"; } / INT { return "int"; }) __ sgn:Signing
    { return { t: "net", kind, signed: sgn === "signed", range: null }; }

StructUnionType
  = kind:("struct" !IdChar { return "struct"; } / "union" !IdChar { return "union"; })
    __ packed:("packed" !IdChar)? _ sgn:(Signing _)? "{" _ members:(StructMember _)+ "}" dims:(_ Range)*
    { if (!packed) error(`unpacked ${kind} is not supported; declare '${kind} packed'`);
      const pdims = dims.map(d => d[1]);
      return {
        t: kind,
        signed: sgn ? sgn[0] === "signed" : false,
        members: members.map(m => m[0]),
        ...(pdims.length ? { packedDims: pdims } : {})
      }; }

StructMember
  = s:StructUnionType _ names:IdentList _ ";"
    { return { spec: s, names }; }
  / e:EnumType _ names:IdentList _ ";"
    { return { spec: e, names }; }
  / kind:NetKind _ sgn:(Signing __)? ranges:PackedRanges? _ names:IdentList _ ";"
    { return {
        spec: { t: "net", kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges) },
        names
      }; }
  / kind:IntKind __ sgn:(Signing __)? names:IdentList _ ";"
    { return {
        spec: { t: "net", kind, signed: resolveSigned(sgn && sgn[0], true), range: null },
        names
      }; }
  / !NonTypeDeclHead tname:TypeIdent _ ranges:PackedRanges _ names:IdentList _ ";"
    { return { spec: { t: "ref", name: tname, ...packRangeProps(ranges) }, names }; }
  / !NonTypeDeclHead tname:TypeIdent __ names:IdentList _ ";"
    { return { spec: { t: "ref", name: tname }, names }; }

EnumType
  = ENUM _ base:EnumBase? "{" _ head:EnumMember tail:(_ "," _ EnumMember)* _ "}"
    { return { t: "enum", base: base || null, members: [head, ...tail.map(t => t[3])] }; }

EnumBase
  = kind:NetKind _ sgn:(Signing __)? ranges:PackedRanges? _
    { return { kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges) }; }
  / kind:IntKind _ sgn:(Signing __)? _
    { return { kind, signed: resolveSigned(sgn && sgn[0], true), range: null }; }

EnumMember
  = name:Ident v:(_ "=" _ Expr)? { return { name, value: v ? v[3] : null }; }

NonTypeDeclHead
  = ("return" / "break" / "continue" / "forever" / "wait" / "do" / "void" / "endpackage") !IdChar

TypedDecl
  = !NonTypeDeclHead tname:TypeIdent _ ranges:PackedRanges _ names:DeclAssignList _ ";"
    { const hasDims = names.some(n => n.dim || n.dims);
      const hasInits = names.some(n => n.init);
      return {
        type: "typeddecl",
        tname,
        ...packRangeProps(ranges),
        names: names.map(n => n.name),
        ...(hasInits ? { inits: names } : {}),
        ...(hasDims ? {
          dims: names.map(n => n.dim || null),
          mdims: names.map(n => n.dims || null)
        } : {})
      }; }
  / !NonTypeDeclHead tname:TypeIdent __ names:DeclAssignList _ ";"
    { const hasDims = names.some(n => n.dim || n.dims);
      const hasInits = names.some(n => n.init);
      return {
        type: "typeddecl",
        tname,
        names: names.map(n => n.name),
        ...(hasInits ? { inits: names } : {}),
        ...(hasDims ? {
          dims: names.map(n => n.dim || null),
          mdims: names.map(n => n.dims || null)
        } : {})
      }; }

// names that may each carry an initial value; inits is present only if one does
VarInitList
  = head:VarInit tail:(_ "," _ VarInit)*
    { const vs = [head, ...tail.map(t => t[3])];
      const names = vs.map(v => v.name);
      return vs.some(v => v.init) ? { names, inits: vs } : { names }; }
VarInit = name:Ident init:(_ "=" _ Expr)? { return { name, init: init ? init[3] : null }; }

IdentList = head:Ident tail:(_ "," _ Ident)* { return [head, ...tail.map(t => t[3])]; }

UnpackedDim
  = Range
  / "[" _ sz:Expr _ "]"
    { return {
        msb: { type: "num", width: 32, value: 0, signed: true, unsized: true },
        lsb: { type: "bin", op: "-", l: sz, r: oneNum() }
      }; }

DeclAssignList
  = head:DeclAssign tail:(_ "," _ DeclAssign)* { return [head, ...tail.map(t => t[3])]; }
DeclAssign
  = name:Ident dims:(_ UnpackedDim)+ init:(_ "=" _ Expr)?
    { const rs = dims.map(d => d[1]);
      return {
        name,
        init: init ? init[3] : null,
        dim: rs.length === 1 ? rs[0] : null,
        dims: rs
      }; }
  / name:Ident _ "=" _ e:Expr { return { name, init: e }; }
  / name:Ident { return { name, init: null }; }

PackedRanges
  = head:Range tail:(_ Range)*
    { return [head, ...tail.map(t => t[1])]; }

Range
  = "[" _ msb:Expr _ ":" _ lsb:Expr _ "]" { return { msb, lsb }; }

AssignStmt
  = ASSIGN __ lv:LValue _ "=" _ e:Expr _ ";"
    { return { type: "assign", lv, expr: e, loc: location() }; }

AlwaysBlock
  = ALWAYS_FF _ "@" _ sens:SensSpec _ body:Stmt
    { return { type: "always", sens, sv: "ff", body, loc: location() }; }
  / ALWAYS_COMB _ body:Stmt
    { return { type: "always", sens: "*", sv: "comb", body, loc: location() }; }
  / ALWAYS_LATCH _ body:Stmt
    { return { type: "always", sens: "*", sv: "latch", body, loc: location() }; }
  / ALWAYS _ "@" _ sens:SensSpec _ body:Stmt
    { return { type: "always", sens, body, loc: location() }; }
  / ALWAYS _ body:Stmt
    { return { type: "always", sens: null, body, loc: location() }; }

ForStmt
  = FOR _ "(" _ vdecl:ForVarInit _ ";" _ cond:Expr _ ";" _ step:ForAssign _ ")" _ body:Stmt
    { return {
        type: "block",
        decls: [vdecl.decl],
        stmts: [{ type: "for", init: vdecl.init, cond, step, body, loc: location() }]
      }; }
  / FOR _ "(" _ init:ForAssign _ ";" _ cond:Expr _ ";" _ step:ForAssign _ ")" _ body:Stmt
    { return { type: "for", init, cond, step, body, loc: location() }; }

// `foreach (a[i, j]) stmt` (IEEE 1800-2017 12.7.3) is read as the nest of
// `for` loops that says the same, one for each index named, each running from
// its dimension's left bound to its right bound. The bounds are the array
// query functions, so the loop needs nothing the elaborator does not have:
//
//   begin int i;
//     for (i = $left(a, 1); i >= $low(a, 1) && i <= $high(a, 1); i = i - $increment(a, 1)) stmt
//   end
//
// An index left out (`foreach (a[, j])`) is not looped over.
ForeachStmt
  = "foreach" !IdChar _ "(" _ arr:Ident _ "[" _ head:Ident? tail:(_ "," _ Ident?)* _ "]" _ ")" _ body:Stmt
    { const vars = [head, ...tail.map(t => t[3])];
      if (vars.every(v => !v)) error("foreach needs at least one loop variable");
      const named = vars.filter(v => v);
      if (new Set(named).size !== named.length) error("foreach names a loop variable twice");
      if (named.includes(arr)) error("a foreach loop variable cannot have the array's name");
      const loc = location();
      const int = (n) => ({ type: "num", width: 32, value: n, signed: true, unsized: true });
      let stmt = body;
      for (let d = vars.length; d >= 1; d--) {
        const name = vars[d - 1];
        if (!name) continue;
        const q = (fn) => ({ type: "sys", name: fn, args: [{ type: "id", name: arr }, int(d)] });
        const v = { type: "id", name };
        const lv = { name, sel: null };
        stmt = {
          type: "block",
          decls: [{ type: "decl", dir: null, kind: "int", signed: true, range: null, names: [name] }],
          stmts: [{
            type: "for",
            init: { lv, expr: q("left") },
            cond: { type: "bin", op: "&&",
                    l: { type: "bin", op: ">=", l: v, r: q("low") },
                    r: { type: "bin", op: "<=", l: v, r: q("high") } },
            step: { lv, expr: { type: "bin", op: "-", l: v, r: q("increment") } },
            body: stmt,
            loc
          }]
        };
      }
      return stmt; }

ForVarInit
  = kind:IntKind __ sgn:(Signing __)? name:Ident _ "=" _ e:Expr
    { return {
        decl: { type: "decl", dir: null, kind, signed: resolveSigned(sgn && sgn[0], true), range: null, names: [name] },
        init: { lv: { name, sel: null }, expr: e }
      }; }
  / kind:NetKind _ sgn:(Signing __)? ranges:PackedRanges? _ name:Ident _ "=" _ e:Expr
    { return {
        decl: { type: "decl", dir: null, kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges), names: [name] },
        init: { lv: { name, sel: null }, expr: e }
      }; }
  / !NonTypeDeclHead tname:TypeIdent _ ranges:PackedRanges _ name:Ident _ "=" _ e:Expr
    { return {
        decl: { type: "typeddecl", tname, ...packRangeProps(ranges), names: [name] },
        init: { lv: { name, sel: null }, expr: e }
      }; }
  / !NonTypeDeclHead tname:TypeIdent __ name:Ident _ "=" _ e:Expr
    { return {
        decl: { type: "typeddecl", tname, names: [name] },
        init: { lv: { name, sel: null }, expr: e }
      }; }

CompoundOp
  = $(">>>=" / "<<<=" / "<<=" / ">>=" / "+=" / "-=" / "*=" / "/=" / "%=" / "&=" / "|=" / "^=")

ForAssign
  = op:("++" { return "+"; } / "--" { return "-"; }) _ lv:LValue
    { const r = oneNum();
      return { lv, expr: { type: "bin", op, l: lvalueToExpr(lv), r }, compoundOp: op, compoundRhs: r }; }
  / lv:LValue _ op:("++" { return "+"; } / "--" { return "-"; })
    { const r = oneNum();
      return { lv, expr: { type: "bin", op, l: lvalueToExpr(lv), r }, compoundOp: op, compoundRhs: r }; }
  / lv:LValue _ op:CompoundOp _ e:Expr
    { const bop = op.slice(0, -1);
      return { lv, expr: { type: "bin", op: bop, l: lvalueToExpr(lv), r: e }, compoundOp: bop, compoundRhs: e }; }
  / lv:LValue _ "=" !"=" _ e:Expr
    { return { lv, expr: e }; }

InitialBlock
  = INITIAL _ body:Stmt
    { return { type: "initial", body, loc: location() }; }

SensSpec
  = "(" _ "*" _ ")" { return "*"; }
  / "*" { return "*"; }
  / "(" _ head:SensItem tail:(_ (OR / ",") _ SensItem)* _ ")"
    { return [head, ...tail.map(t => t[3])]; }

SensItem
  = edge:(POSEDGE { return "posedge"; } / NEGEDGE { return "negedge"; }) __ h:HierChain
    { if (h.sels.length > 1 || (h.sels.length === 1 && h.sels[0].type !== "bit"))
        error("part or multi select in sensitivity list is not supported");
      return { edge, sig: h.name, ...(h.path ? { path: h.path } : {}), ...(h.sels.length === 1 ? { bit: h.sels[0].idx } : {}) }; }
  / h:HierChain
    { if (h.sels.length > 1 || (h.sels.length === 1 && h.sels[0].type !== "bit"))
        error("part or multi select in sensitivity list is not supported");
      return { edge: null, sig: h.name, ...(h.path ? { path: h.path } : {}), ...(h.sels.length === 1 ? { bit: h.sels[0].idx } : {}) }; }

FunctionDecl
  = FUNCTION _ auto:("automatic" !IdChar __)? ret:FuncRet _ name:Ident _ "(" _ ports:TaskPortList _ ")" &{ return ports.some(p => p.dir !== "input"); } _ ";" _ decls:(BlockLocalItem _)* stmts:(Stmt _)* ENDFUNCTION endLbl:EndLabel?
    { if (endLbl && endLbl !== name) error(`endfunction label '${endLbl}' does not match function '${name}'`);
      return outputFunction(name, !!auto, ret, ports, decls.map(d => d[0]), stmts.map(s => s[0]), endLbl, location()); }
  / FUNCTION _ auto:("automatic" !IdChar __)? ret:FuncRet _ name:Ident _ "(" _ ports:FuncPortList? _ ")" _ ";" _ decls:(BlockLocalItem _)* stmts:(Stmt _)* ENDFUNCTION endLbl:EndLabel?
    { if (endLbl && endLbl !== name) error(`endfunction label '${endLbl}' does not match function '${name}'`);
      const ds = decls.map(d => d[0]);
      const ss = stmts.map(s => s[0]);
      return {
        type: "function",
        name,
        ...(auto ? { automatic: true } : {}),
        ...(ret.isVoid ? { isVoid: true } : {}),
        range: ret.range,
        ...(ret.signed ? { signed: true } : {}),
        ...(ret.retType ? { retType: ret.retType } : {}),
        inputs: ports || [],
        body: makeBodyBlock(ds, ss),
        ...(endLbl ? { endLabel: endLbl } : {}),
        loc: location()
      }; }
  / FUNCTION _ auto:("automatic" !IdChar __)? ret:FuncRet _ name:Ident _ ";" _ items:(FuncBodyDecl _)* stmts:(Stmt _)* ENDFUNCTION endLbl:EndLabel?
    { if (endLbl && endLbl !== name) error(`endfunction label '${endLbl}' does not match function '${name}'`);
      const inputs = []; const ds = [];
      for (const it of items) { const x = it[0]; if (x._inp) inputs.push(...x.inputs); else ds.push(x); }
      const ss = stmts.map(s => s[0]);
      return {
        type: "function",
        name,
        ...(auto ? { automatic: true } : {}),
        ...(ret.isVoid ? { isVoid: true } : {}),
        range: ret.range,
        ...(ret.signed ? { signed: true } : {}),
        ...(ret.retType ? { retType: ret.retType } : {}),
        inputs,
        body: makeBodyBlock(ds, ss),
        ...(endLbl ? { endLabel: endLbl } : {}),
        loc: location()
      }; }

FuncBodyDecl
  = inps:FuncInput { return { _inp: true, inputs: inps }; }
  / BlockLocalItem

FuncRet
  = "void" !IdChar __ &Ident
    { return { isVoid: true, signed: false, range: null }; }
  / st:StructUnionType _ &Ident
    { return { signed: st.signed, range: null, retType: st }; }
  / kind:IntKind sgn:(__ Signing)? __
    { return { signed: resolveSigned(sgn && sgn[1], true), range: null, retType: { t: "net", kind, signed: resolveSigned(sgn && sgn[1], true), range: null } }; }
  / kind:NetKind _ sgn:(Signing __)? ranges:PackedRanges? __
    { const pr = packRangeProps(ranges);
      return { signed: resolveSigned(sgn && sgn[0], false), ...pr, retType: { t: "net", kind, signed: resolveSigned(sgn && sgn[0], false), ...pr } }; }
  / tname:TypeIdent _ ranges:PackedRanges _ &Ident
    { const pr = packRangeProps(ranges);
      return { signed: false, ...pr, retType: { t: "ref", name: tname, ...pr } }; }
  / tname:TypeIdent __ &Ident
    { return { signed: false, range: null, retType: { t: "ref", name: tname } }; }
  / sgn:(Signing __)? ranges:PackedRanges?
    { const pr = packRangeProps(ranges);
      const s = sgn ? sgn[0] === "signed" : false;
      return {
        signed: s,
        ...pr,
        ...(pr.packedDims ? { retType: { t: "net", kind: "logic", signed: s, ...pr } } : {})
      }; }

FuncPortList
  = head:FuncPortItem tail:(_ "," _ FuncPortItem)*
    { const out = [head];
      let prev = head;
      for (const t of tail) {
        const p = t[3];
        if (!p.hasInput) { p.range = prev.range; p.packedDims = prev.packedDims; p.signed = prev.signed; p.dataType = prev.dataType; }
        out.push(p);
        prev = p;
      }
      return out.map(({ name, range, packedDims, signed, dataType, defaultExpr }) => ({
        name,
        range,
        ...(packedDims ? { packedDims } : {}),
        ...(signed ? { signed: true } : {}),
        ...(dataType ? { dataType } : {}),
        ...(defaultExpr ? { defaultExpr } : {})
      })); }

FuncPortItem
  = INPUT __ st:StructUnionType _ name:Ident dflt:(_ "=" _ Expr)?
    { return { hasInput: true, name, signed: st.signed, range: null, dataType: st, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / INPUT __ kind:PortIntKind _ sgn:(Signing __)? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = resolveSigned(sgn && sgn[0], true);
      return { hasInput: true, name, signed: s, range: null, dataType: { t: "net", kind, signed: s, range: null }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / INPUT __ kind:PortNetKind _ sgn:(Signing __)? ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = resolveSigned(sgn && sgn[0], false);
      const pr = packRangeProps(ranges);
      return { hasInput: true, name, signed: s, ...pr, dataType: { t: "net", kind, signed: s, ...pr }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / INPUT __ sgn:Signing _ ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = sgn === "signed";
      const pr = packRangeProps(ranges);
      return { hasInput: true, name, signed: s, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: s, ...pr } } : {}), ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / INPUT __ tname:TypeIdent _ ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const pr = packRangeProps(ranges);
      return { hasInput: true, name, signed: false, ...pr, dataType: { t: "ref", name: tname, ...(ranges ? pr : {}) }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / INPUT _ ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const pr = packRangeProps(ranges);
      return { hasInput: true, name, signed: false, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: false, ...pr } } : {}), ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / st:StructUnionType _ name:Ident dflt:(_ "=" _ Expr)?
    { return { hasInput: true, name, signed: st.signed, range: null, dataType: st, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / kind:PortIntKind _ sgn:(Signing __)? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = resolveSigned(sgn && sgn[0], true);
      return { hasInput: true, name, signed: s, range: null, dataType: { t: "net", kind, signed: s, range: null }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / kind:PortNetKind _ sgn:(Signing __)? ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = resolveSigned(sgn && sgn[0], false);
      const pr = packRangeProps(ranges);
      return { hasInput: true, name, signed: s, ...pr, dataType: { t: "net", kind, signed: s, ...pr }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / sgn:Signing _ ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = sgn === "signed";
      const pr = packRangeProps(ranges);
      return { hasInput: true, name, signed: s, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: s, ...pr } } : {}), ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / ranges:PackedRanges _ name:Ident dflt:(_ "=" _ Expr)?
    { const pr = packRangeProps(ranges);
      return { hasInput: true, name, signed: false, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: false, ...pr } } : {}), ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / tname:TypeIdent _ ranges:PackedRanges _ name:Ident dflt:(_ "=" _ Expr)?
    { const pr = packRangeProps(ranges);
      return { hasInput: true, name, signed: false, ...pr, dataType: { t: "ref", name: tname, ...pr }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / tname:TypeIdent __ name:Ident dflt:(_ "=" _ Expr)?
    { return { hasInput: true, name, signed: false, range: null, dataType: { t: "ref", name: tname }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / name:Ident dflt:(_ "=" _ Expr)?
    { return { hasInput: false, name, signed: false, range: null, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }

FuncInput
  = INPUT __ st:StructUnionType _ names:IdentList _ ";"
    { return names.map(n => ({ name: n, range: null, ...(st.signed ? { signed: true } : {}), dataType: st })); }
  / INPUT __ kind:PortIntKind _ sgn:(Signing __)? _ names:IdentList _ ";"
    { const s = resolveSigned(sgn && sgn[0], true);
      const dt = { t: "net", kind, signed: s, range: null };
      return names.map(n => ({ name: n, range: null, ...(s ? { signed: true } : {}), dataType: dt })); }
  / INPUT __ kind:PortNetKind _ sgn:(Signing __)? ranges:PackedRanges? _ names:IdentList _ ";"
    { const s = resolveSigned(sgn && sgn[0], false);
      const pr = packRangeProps(ranges);
      const dt = { t: "net", kind, signed: s, ...pr };
      return names.map(n => ({ name: n, ...pr, ...(s ? { signed: true } : {}), dataType: dt })); }
  / INPUT __ sgn:Signing _ ranges:PackedRanges? _ names:IdentList _ ";"
    { const s = sgn === "signed";
      const pr = packRangeProps(ranges);
      return names.map(n => ({ name: n, ...pr, ...(s ? { signed: true } : {}), ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: s, ...pr } } : {}) })); }
  / INPUT __ tname:TypeIdent _ ranges:PackedRanges? _ names:IdentList _ ";"
    { const pr = packRangeProps(ranges);
      const dt = { t: "ref", name: tname, ...(ranges ? pr : {}) };
      return names.map(n => ({ name: n, ...pr, dataType: dt })); }
  / INPUT _ ranges:PackedRanges? _ names:IdentList _ ";"
    { const pr = packRangeProps(ranges);
      return names.map(n => ({ name: n, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: false, ...pr } } : {}) })); }

TaskDecl
  = TASK _ auto:("automatic" !IdChar __)? name:Ident _ "(" _ ports:TaskPortList? _ ")" _ ";" _ decls:(BlockLocalItem _)* stmts:(Stmt _)* ENDTASK endLbl:EndLabel?
    { if (endLbl && endLbl !== name) error(`endtask label '${endLbl}' does not match task '${name}'`);
      const ss = stmts.map(s => s[0]);
      return {
        type: "task",
        name,
        ...(auto ? { automatic: true } : {}),
        ports: ports || [],
        decls: decls.map(d => d[0]),
        body: ss.length === 1 ? ss[0] : { type: "block", stmts: ss },
        ...(endLbl ? { endLabel: endLbl } : {}),
        loc: location()
      }; }
  / TASK _ auto:("automatic" !IdChar __)? name:Ident _ ";" _ items:(TaskBodyDecl _)* stmts:(Stmt _)* ENDTASK endLbl:EndLabel?
    { if (endLbl && endLbl !== name) error(`endtask label '${endLbl}' does not match task '${name}'`);
      const ports = []; const decls = [];
      for (const it of items) { const x = it[0]; if (x._port) ports.push(...x.ports); else decls.push(x); }
      const ss = stmts.map(s => s[0]);
      return {
        type: "task",
        name,
        ...(auto ? { automatic: true } : {}),
        ports,
        decls,
        body: ss.length === 1 ? ss[0] : { type: "block", stmts: ss },
        ...(endLbl ? { endLabel: endLbl } : {}),
        loc: location()
      }; }

TaskPortList
  = head:TaskPortItem tail:(_ "," _ TaskPortItem)*
    { const out = [head];
      let prev = head;
      for (const t of tail) {
        const p = t[3];
        if (!p.hasDir) { p.dir = prev.dir; p.range = prev.range; p.signed = prev.signed; p.dataType = prev.dataType; }
        if (p.defaultExpr && p.dir !== "input") error("default value is only allowed on input task ports");
        out.push(p);
        prev = p;
      }
      if (head.defaultExpr && head.dir !== "input") error("default value is only allowed on input task ports");
      return out.map(({ dir, name, range, signed, dataType, defaultExpr }) => ({
        dir,
        name,
        range,
        ...(signed ? { signed: true } : {}),
        ...(dataType ? { dataType } : {}),
        ...(defaultExpr ? { defaultExpr } : {})
      })); }

TaskPortItem
  = dir:Direction __ st:StructUnionType _ name:Ident dflt:(_ "=" _ Expr)?
    { return { hasDir: true, dir, name, signed: st.signed, range: null, dataType: st, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / dir:Direction __ kind:PortIntKind _ sgn:(Signing __)? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = resolveSigned(sgn && sgn[0], true);
      return { hasDir: true, dir, name, signed: s, range: null, dataType: { t: "net", kind, signed: s, range: null }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / dir:Direction __ kind:PortNetKind _ sgn:(Signing __)? ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = resolveSigned(sgn && sgn[0], false);
      const pr = packRangeProps(ranges);
      return { hasDir: true, dir, name, signed: s, ...pr, dataType: { t: "net", kind, signed: s, ...pr }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / dir:Direction __ sgn:Signing _ ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = sgn === "signed";
      const pr = packRangeProps(ranges);
      return { hasDir: true, dir, name, signed: s, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: s, ...pr } } : {}), ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / dir:Direction __ tname:TypeIdent _ ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const pr = packRangeProps(ranges);
      return { hasDir: true, dir, name, signed: false, ...pr, dataType: { t: "ref", name: tname, ...(ranges ? pr : {}) }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / dir:Direction _ ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const pr = packRangeProps(ranges);
      return { hasDir: true, dir, name, signed: false, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: false, ...pr } } : {}), ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / st:StructUnionType _ name:Ident dflt:(_ "=" _ Expr)?
    { return { hasDir: true, dir: "input", name, signed: st.signed, range: null, dataType: st, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / kind:PortIntKind _ sgn:(Signing __)? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = resolveSigned(sgn && sgn[0], true);
      return { hasDir: true, dir: "input", name, signed: s, range: null, dataType: { t: "net", kind, signed: s, range: null }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / kind:PortNetKind _ sgn:(Signing __)? ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = resolveSigned(sgn && sgn[0], false);
      const pr = packRangeProps(ranges);
      return { hasDir: true, dir: "input", name, signed: s, ...pr, dataType: { t: "net", kind, signed: s, ...pr }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / sgn:Signing _ ranges:PackedRanges? _ name:Ident dflt:(_ "=" _ Expr)?
    { const s = sgn === "signed";
      const pr = packRangeProps(ranges);
      return { hasDir: true, dir: "input", name, signed: s, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: s, ...pr } } : {}), ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / ranges:PackedRanges _ name:Ident dflt:(_ "=" _ Expr)?
    { const pr = packRangeProps(ranges);
      return { hasDir: true, dir: "input", name, signed: false, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: false, ...pr } } : {}), ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / tname:TypeIdent _ ranges:PackedRanges _ name:Ident dflt:(_ "=" _ Expr)?
    { const pr = packRangeProps(ranges);
      return { hasDir: true, dir: "input", name, signed: false, ...pr, dataType: { t: "ref", name: tname, ...pr }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / tname:TypeIdent __ name:Ident dflt:(_ "=" _ Expr)?
    { return { hasDir: true, dir: "input", name, signed: false, range: null, dataType: { t: "ref", name: tname }, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }
  / name:Ident dflt:(_ "=" _ Expr)?
    { return { hasDir: false, dir: "input", name, signed: false, range: null, ...(dflt ? { defaultExpr: dflt[3] } : {}) }; }

TaskBodyDecl
  = dir:Direction __ st:StructUnionType _ names:IdentList _ ";"
    { return { _port: true, ports: names.map(n => ({ dir, name: n, range: null, ...(st.signed ? { signed: true } : {}), dataType: st })) }; }
  / dir:Direction __ kind:PortIntKind _ sgn:(Signing __)? _ names:IdentList _ ";"
    { const s = resolveSigned(sgn && sgn[0], true);
      const dt = { t: "net", kind, signed: s, range: null };
      return { _port: true, ports: names.map(n => ({ dir, name: n, range: null, ...(s ? { signed: true } : {}), dataType: dt })) }; }
  / dir:Direction __ kind:PortNetKind _ sgn:(Signing __)? ranges:PackedRanges? _ names:IdentList _ ";"
    { const s = resolveSigned(sgn && sgn[0], false);
      const pr = packRangeProps(ranges);
      const dt = { t: "net", kind, signed: s, ...pr };
      return { _port: true, ports: names.map(n => ({ dir, name: n, ...pr, ...(s ? { signed: true } : {}), dataType: dt })) }; }
  / dir:Direction __ sgn:Signing _ ranges:PackedRanges? _ names:IdentList _ ";"
    { const s = sgn === "signed";
      const pr = packRangeProps(ranges);
      return { _port: true, ports: names.map(n => ({ dir, name: n, ...pr, ...(s ? { signed: true } : {}), ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: s, ...pr } } : {}) })) }; }
  / dir:Direction __ tname:TypeIdent _ ranges:PackedRanges? _ names:IdentList _ ";"
    { const pr = packRangeProps(ranges);
      const dt = { t: "ref", name: tname, ...(ranges ? pr : {}) };
      return { _port: true, ports: names.map(n => ({ dir, name: n, ...pr, dataType: dt })) }; }
  / dir:Direction _ ranges:PackedRanges? _ names:IdentList _ ";"
    { const pr = packRangeProps(ranges);
      return { _port: true, ports: names.map(n => ({ dir, name: n, ...pr, ...(pr.packedDims ? { dataType: { t: "net", kind: "logic", signed: false, ...pr } } : {}) })) }; }
  / BlockLocalItem

BlockLocalItem
  = ImportDecl
  / ParamItem
  / TypedefDecl
  / BlockVarDecl
  / TypedDecl

BlockVarDecl
  = st:StructUnionType _ names:DeclAssignList _ ";"
    { const hasDims = names.some(n => n.dim || n.dims);
      const hasInits = names.some(n => n.init);
      return {
        type: "decl",
        dir: null,
        kind: null,
        dataType: st,
        signed: st.signed,
        range: null,
        names: names.map(n => n.name),
        ...(hasInits || hasDims ? { inits: names } : {}),
        ...(hasDims ? {
          dims: names.map(n => n.dim || null),
          mdims: names.map(n => n.dims || null)
        } : {})
      }; }
  / kind:NetKind _ sgn:(Signing __)? ranges:PackedRanges? _ names:DeclAssignList _ ";"
    { return { type: "decl", dir: null, kind, signed: resolveSigned(sgn && sgn[0], false), ...packRangeProps(ranges),
               names: names.map(n => n.name), inits: names,
               dims: names.map(n => n.dim || null),
               mdims: names.map(n => n.dims || null) }; }
  / kind:IntKind __ sgn:(Signing __)? names:DeclAssignList _ ";"
    { const hasDims = names.some(n => n.dim || n.dims);
      const hasInits = names.some(n => n.init);
      return {
        type: "decl",
        dir: null,
        kind,
        signed: resolveSigned(sgn && sgn[0], true),
        range: null,
        names: names.map(n => n.name),
        ...(hasInits || hasDims ? { inits: names } : {}),
        ...(hasDims ? {
          dims: names.map(n => n.dim || null),
          mdims: names.map(n => n.dims || null)
        } : {})
      }; }
  / e:EnumType _ names:DeclAssignList _ ";"
    { const hasDims = names.some(n => n.dim || n.dims);
      const hasInits = names.some(n => n.init);
      return {
        type: "decl",
        dir: null,
        kind: "enum",
        signed: false,
        range: null,
        names: names.map(n => n.name),
        ...(hasInits || hasDims ? { inits: names } : {}),
        ...(hasDims ? {
          dims: names.map(n => n.dim || null),
          mdims: names.map(n => n.dims || null)
        } : {}),
        enum: e
      }; }

GateInst
  = gate:MultiInGate _ inst:(Ident _)? "(" _ out:LValue _ "," _ head:Expr tail:(_ "," _ Expr)* _ ")" _ ";"
    { return { type: "gate", gate, inst: inst ? inst[0] : null, outs: [out], ins: [head, ...tail.map(t => t[3])], loc: location() }; }
  / gate:SingleInGate _ inst:(Ident _)? "(" _ head:LValue more:(_ "," _ LValue &(_ ","))* _ "," _ inp:Expr _ ")" _ ";"
    { return { type: "gate", gate, inst: inst ? inst[0] : null, outs: [head, ...more.map(m => m[3])], ins: [inp], loc: location() }; }

MultiInGate
  = g:("nand" / "nor" / "xnor" / "and" / "or" / "xor") !IdChar { return g; }

SingleInGate
  = g:("not" / "buf") !IdChar { return g; }

Instantiation
  = mod:Ident _ params:ParamOverride? _ inst:Ident _ "(" _ conns:ConnList? _ ")" _ ";"
    { return { type: "inst", mod, inst, params: params || [], conns: conns || [], loc: location() }; }

ParamOverride
  = "#" _ "(" _ head:ParamConn tail:(_ "," _ ParamConn)* _ ")"
    { return [head, ...tail.map(t => t[3])]; }

ParamConn
  = "." _ name:Ident _ "(" _ spec:ExplicitTypeSpec _ ")" { return { name, expr: null, typeArg: spec }; }
  / "." _ name:Ident _ "(" _ e:Expr? _ ")" { return { name, expr: e || null }; }
  / spec:ExplicitTypeSpec &(_ ("," / ")")) { return { name: null, expr: null, typeArg: spec }; }
  / e:Expr { return { name: null, expr: e }; }

ConnList
  = head:Conn tail:(_ "," _ Conn)* { return [head, ...tail.map(t => t[3])]; }

Conn
  = ".*" { return { name: "*", expr: null, wildcard: true }; }
  / "." _ name:Ident _ "(" _ e:Expr? _ ")" { return { name, expr: e || null }; }
  / "." _ name:Ident { return { name, expr: { type: "id", name }, implicit: true }; }
  / e:Expr { return { name: null, expr: e }; }

Stmt
  = Block
  / IfStmt
  / CaseInsideStmt
  / CaseStmt
  / ForStmt
  / ForeachStmt
  / DoWhileStmt
  / WhileStmt
  / RepeatStmt
  / ForeverStmt
  / WaitStmt
  / BreakStmt
  / ContinueStmt
  / ReturnStmt
  / VoidCastStmt
  / EventCtrlStmt
  / DelayStmt
  / SysTaskStmt
  / AssignOrIncStmt
  / AssertStmt
  / TaskCallStmt
  / ";" { return { type: "block", stmts: [] }; }

// Immediate assertions (IEEE 1800-2017 16.3): `assert (e);`, `assert (e) pass;
// else fail;`, `assume` the same, and `cover (e) pass;`. Each is the `if` that
// says the same, so an x or z condition fails like a 0. With no `else`, a
// failed assert or assume reports through `$error`. The deferred forms
// (`assert #0 (e)`, `assert final (e)`) are read as immediate ones.
AssertStmt
  = ("assert" / "assume" / "cover") !IdChar __ "property" !IdChar
    { error("concurrent assertions (assert property, assume property, cover property) are not supported"); }
  / kind:("assert" / "assume") !IdChar _ AssertDeferral? "(" _ c:Expr _ ")" _ act:AssertAction
    { const line = location().start.line;
      const fail = act.fail || {
        type: "syscall",
        name: "error",
        args: [{ type: "str", value: `${kind === "assert" ? "Assertion" : "Assumption"} failed (line ${line})` }],
        loc: location()
      };
      return { type: "if", cond: c, then: act.pass, else: fail }; }
  / "cover" !IdChar _ AssertDeferral? "(" _ c:Expr _ ")" _ pass:Stmt
    { return { type: "if", cond: c, then: pass, else: null }; }

// among module items an assertion is a concurrent one: refuse it by name
ConcurrentAssert
  = ("assert" / "assume" / "cover" / "restrict") !IdChar __ "property" !IdChar
    { error("concurrent assertions (assert property, assume property, cover property) are not supported"); }

AssertDeferral
  = "#" _ "0" !IdChar _
  / "final" !IdChar _

AssertAction
  = ELSE _ fail:Stmt { return { pass: { type: "block", stmts: [] }, fail }; }
  / pass:Stmt fail:(_ ELSE _ Stmt)? { return { pass, fail: fail ? fail[3] : null }; }

AssignOrIncStmt
  = op:("++" { return "+"; } / "--" { return "-"; }) _ lv:LValue _ ";"
    { const r = oneNum();
      return { type: "ba", lv, expr: { type: "bin", op, l: lvalueToExpr(lv), r }, compoundOp: op, compoundRhs: r, loc: location() }; }
  / lv:LValue _ tail:(
        op:("++" { return "+"; } / "--" { return "-"; }) _ ";"
          { const r = oneNum();
            return { type: "ba", lv, expr: { type: "bin", op, l: lvalueToExpr(lv), r }, compoundOp: op, compoundRhs: r, loc: location() }; }
      / op:CompoundOp _ e:Expr _ ";"
          { const bop = op.slice(0, -1);
            return { type: "ba", lv, expr: { type: "bin", op: bop, l: lvalueToExpr(lv), r: e }, compoundOp: bop, compoundRhs: e, loc: location() }; }
      / "<=" _ e:Expr _ ";"
          { return { type: "nba", lv, expr: e, loc: location() }; }
      / "=" !"=" _ e:Expr _ ";"
          { return { type: "ba", lv, expr: e, loc: location() }; }
    )
    { return tail; }

DoWhileStmt
  = "do" !IdChar _ !("=" / "<=" / "[" / ".") body:Stmt _ WHILE _ "(" _ cond:Expr _ ")" _ ";"
    { return { type: "dowhile", body, cond, loc: location() }; }

WhileStmt
  = WHILE _ "(" _ cond:Expr _ ")" _ body:Stmt
    { return { type: "while", cond, body, loc: location() }; }

RepeatStmt
  = REPEAT _ "(" _ count:Expr _ ")" _ body:Stmt
    { return { type: "repeat", count, body, loc: location() }; }

ForeverStmt
  = "forever" !IdChar _ !("=" / "<=" / "[" / ".") body:Stmt
    { return { type: "forever", body, loc: location() }; }

WaitStmt
  = "wait" !IdChar _ "(" _ cond:Expr _ ")" _ ";"
    { return { type: "wait", cond, stmt: null, loc: location() }; }
  / "wait" !IdChar _ "(" _ cond:Expr _ ")" _ s:Stmt
    { return { type: "wait", cond, stmt: s, loc: location() }; }

BreakStmt
  = "break" !IdChar _ ";" { return { type: "break", loc: location() }; }

ContinueStmt
  = "continue" !IdChar _ ";" { return { type: "continue", loc: location() }; }

ReturnStmt
  = "return" !IdChar _ ";" { return { type: "return", expr: null, loc: location() }; }
  / "return" !IdChar _ !("=" / "<=") e:Expr _ ";" { return { type: "return", expr: e, loc: location() }; }

VoidCastStmt
  = "void" !IdChar _ "'" _ "(" _ e:Expr _ ")" _ ";"
    { if (e.type === "call") {
        return {
          type: "taskcall",
          name: e.name,
          ...(e.path ? { path: e.path } : {}),
          args: e.args,
          ...(e.omitted ? { omitted: e.omitted } : {}),
          ...(e.argNames ? { argNames: e.argNames } : {}),
          voidCast: true,
          loc: location()
        };
      }
      return { type: "block", stmts: [] }; }

EventCtrlStmt
  = "@" _ sens:SensSpec _ ";" { return { type: "event", sens, stmt: null, loc: location() }; }
  / "@" _ sens:SensSpec _ s:Stmt { return { type: "event", sens, stmt: s, loc: location() }; }

TaskCallStmt
  = h:HierChain _ "(" _ cal:CallArgList? _ ")" _ ";"
    { if (h.sels.length) error("cannot call a bit or part select");
      return {
        type: "taskcall",
        name: h.name,
        ...(h.path ? { path: h.path } : {}),
        args: cal ? cal.args : [],
        ...(cal && cal.omitted ? { omitted: cal.omitted } : {}),
        ...(cal && cal.argNames ? { argNames: cal.argNames } : {}),
        loc: location()
      }; }
  / h:HierChain _ ";"
    { if (h.sels.length) error("cannot call a bit or part select");
      return { type: "taskcall", name: h.name, ...(h.path ? { path: h.path } : {}), args: [], loc: location() }; }

Block
  = BEGIN _ lbl:(":" _ Ident)? _ decls:(BlockLocalItem _)* stmts:(Stmt _)* END endLbl:EndLabel?
    { const label = lbl ? lbl[2] : null;
      if (endLbl && endLbl !== label) error(`end label '${endLbl}' does not match block label '${label ?? ""}'`);
      const ds = decls.map(d => d[0]);
      return {
        type: "block",
        ...(label ? { label } : {}),
        ...(endLbl ? { endLabel: endLbl } : {}),
        ...(ds.length ? { decls: ds } : {}),
        stmts: stmts.map(s => s[0])
      }; }

// `unique if`, `unique0 if` and `priority if` (IEEE 1800-2017 12.4.2) are
// accepted and simulated as a plain `if`, as `unique case` is: the violation
// reports the standard asks for are not made.
IfStmt
  = ((UNIQUE0 / UNIQUE / PRIORITY) __)? IF _ "(" _ c:Expr _ ")" _ t:Stmt f:(_ ELSE _ Stmt)?
    { return { type: "if", cond: c, then: t, else: f ? f[3] : null }; }

CaseStmt
  = q:((UNIQUE0 { return "unique0"; } / UNIQUE { return "unique"; } / PRIORITY { return "priority"; }) __)?
    kind:(CASEZ { return "casez"; } / CASEX { return "casex"; } / CASE { return "case"; })
    _ "(" _ subject:Expr _ ")" _ items:(CaseItem _)+ ENDCASE
    { // unique/priority are accepted and simulated as a plain case --
      // the violation checks are a stated boundary (SEMANTICS.md)
      return { type: "case", kind, check: q ? q[0] : null, subject, items: items.map(i => i[0]), loc: location() }; }

// `case (e) inside` (IEEE 1800-2017 12.5.4): each arm is a set, as after
// `inside`. It is read as the chain of `if (e inside {...})` that says the
// same, arms in the order written and `default` last wherever it is written.
CaseInsideStmt
  = ((UNIQUE0 / UNIQUE / PRIORITY) __)? CASE _ "(" _ subject:Expr _ ")" _ "inside" !IdChar _ arms:(CaseInsideItem _)+ ENDCASE
    { const as = arms.map(a => a[0]);
      const dflts = as.filter(a => a.set === null);
      if (dflts.length > 1) error("a case has more than one default");
      let chain = dflts.length ? dflts[0].body : null;
      const rest = as.filter(a => a.set !== null);
      if (rest.length === 0) return chain;
      for (let i = rest.length - 1; i >= 0; i--) {
        chain = { type: "if", cond: insideExpr(subject, rest[i].set), then: rest[i].body, else: chain };
      }
      return chain; }

CaseInsideItem
  = DEFAULT _ ":"? _ s:Stmt { return { set: null, body: s }; }
  / head:InsideItem tail:(_ "," _ InsideItem)* _ ":" _ s:Stmt
    { return { set: [head, ...tail.map(t => t[3])], body: s }; }

CaseItem
  = DEFAULT _ ":"? _ s:Stmt { return { exprs: null, body: s }; }
  / head:Expr tail:(_ "," _ Expr)* _ ":" _ s:Stmt
    { return { exprs: [head, ...tail.map(t => t[3])], body: s }; }

DelayValue
  = n:$[0-9]+ { return { n: parseInt(n, 10) }; }
  / "(" _ e:Expr _ ")" { return { n: 0, expr: e }; }
  / id:Ident { return { n: 0, expr: { type: "id", name: id } }; }

DelayStmt
  = "#" _ v:DelayValue _ ";" { return { type: "delay", ...v, stmt: null }; }
  / "#" _ v:DelayValue _ s:Stmt { return { type: "delay", ...v, stmt: s }; }

SysTaskStmt
  = "$" name:$([a-zA-Z_][a-zA-Z0-9_$]*) _ args:SysArgs? _ ";"
    { return { type: "syscall", name, args: args || [], loc: location() }; }

SysArgs
  = "(" _ head:SysArg tail:(_ "," _ SysArg)* _ ")" { return [head, ...tail.map(t => t[3])]; }
  / "(" _ ")" { return []; }

SysArg = String / Expr

LValue
  = "{" _ head:LValue tail:(_ "," _ LValue)* _ "}"
    { return { name: "", sel: null, parts: [head, ...tail.map(t => t[3])] }; }
  / h:HierChain
    { return {
        name: h.name,
        ...(h.path ? { path: h.path } : {}),
        ...(h.steps ? { steps: h.steps } : {}),
        sel: h.sels.length === 1 ? h.sels[0] : null,
        sels: h.sels.length > 1 ? h.sels : null
      }; }

Select
  = "[" _ base:Expr _ "+:" _ width:Expr _ "]" { return { type: "plus", base, width }; }
  / "[" _ base:Expr _ "-:" _ width:Expr _ "]" { return { type: "minus", base, width }; }
  / "[" _ msb:Expr _ ":" _ lsb:Expr _ "]" { return { type: "part", msb, lsb }; }
  / "[" _ idx:Expr _ "]" { return { type: "bit", idx }; }

// ---- expressions, low to high precedence ----

Expr = Ternary

// The condition is parsed once and the "? t : f" tail is optional. The
// obvious two-alternative form (cond-with-tail / LogOr) reparses the whole
// left side when the "?" is absent, which is exponential on nested
// parenthesized ternaries -- a 64-way priority encoder took an hour (F48).
Ternary
  = c:LogOr tail:(_ "?" _ t:Expr _ ":" _ f:Expr { return { t, f }; })? {
      return tail ? { type: "cond", c, t: tail.t, f: tail.f } : c;
    }

LogOr  = head:LogAnd tail:(_ "||" _ LogAnd)* { return binfold(head, tail); }
LogAnd = head:BitOr  tail:(_ "&&" _ BitOr)*  { return binfold(head, tail); }
BitOr  = head:BitXor tail:(_ $("|" !"|") _ BitXor)* { return binfold(head, tail); }
BitXor = head:BitAnd tail:(_ $("^~" / "~^" / "^") _ BitAnd)* { return binfold(head, tail); }
BitAnd = head:Equality tail:(_ $("&" !"&") _ Equality)* { return binfold(head, tail); }
Equality = head:Relational tail:(_ $("===" / "!==" / "==?" / "!=?" / "==" / "!=") _ Relational)* { return binfold(head, tail); }
Relational = head:Shift tail:(_ $("<=" / ">=" / ("<" !"<") / (">" !">")) _ Shift / InsideTail)* { return relfold(head, tail); }

// `inside` binds like the relational operators it stands among
InsideTail
  = _ "inside" !IdChar _ set:InsideSet { return { inside: set }; }

InsideSet
  = "{" _ head:InsideItem tail:(_ "," _ InsideItem)* _ "}" { return [head, ...tail.map(t => t[3])]; }

InsideItem
  = "[" _ lo:Expr _ ":" _ hi:Expr _ "]" { return { range: [lo, hi] }; }
  / value:Expr { return { value }; }
Shift = head:Additive tail:(_ $(">>>" / "<<<" / "<<" / ">>") _ Additive)* { return binfold(head, tail); }
Additive = head:Mult tail:(_ $("+" / "-") _ Mult)* { return binfold(head, tail); }
Mult = head:Power tail:(_ $("*" !"*" / "/" / "%") _ Power)* { return binfold(head, tail); }
Power = head:Unary tail:(_ "**" _ Unary)* { return binfold(head, tail); }

Unary
  = op:$("~&" / "~|" / "~^" / "^~" / "~" / "!" / "-" / "&" / "|" / "^") _ e:Unary { return { type: "un", op, e }; }
  / Primary

BuiltinCastType
  = kind:IntKind { return { t: "net", kind, signed: true, range: null }; }
  / kind:(LOGIC { return "logic"; } / BIT { return "bit"; } / REG { return "reg"; })
    { return { t: "net", kind, signed: false, range: null }; }

Primary
  = sgn:Signing _ "'" _ "(" _ e:Expr _ ")"
    { return { type: "sys", name: sgn, args: [e] }; }
  / spec:BuiltinCastType _ "'" _ "(" _ e:Expr _ ")"
    { return { type: "cast", target: { kind: "type", spec }, expr: e }; }
  / digits:$([0-9][0-9_]*) _ "'" _ "(" _ e:Expr _ ")"
    { return { type: "cast", target: { kind: "expr", expr: decimalNum(digits) }, expr: e }; }
  / AssignPattern
  / Number
  / Concat
  / String
  / "(" _ e:Expr _ ")" castTail:(_ "'" _ "(" _ Expr _ ")")?
    { return castTail ? { type: "cast", target: { kind: "expr", expr: e }, expr: castTail[5] } : e; }
  / "$" "bits" !IdChar _ "(" _ spec:ExplicitTypeSpec _ ")"
    { return { type: "sys", name: "bits", typeArg: spec, args: [] }; }
  / "$" name:$([a-zA-Z_][a-zA-Z0-9_$]*) _ "(" _ args:ExprList? _ ")" { return { type: "sys", name, args: args || [] }; }
  / "$" name:$([a-zA-Z_][a-zA-Z0-9_$]*) { return { type: "sys", name }; }
  / tname:TypeIdent _ "'" _ "(" _ e:Expr _ ")"
    { return { type: "cast", target: { kind: "id", name: tname }, expr: e }; }
  / h:HierChain call:(_ "(" _ CallArgList? _ ")")?
    { const p = {
        ...(h.path ? { path: h.path } : {}),
        ...(h.steps ? { steps: h.steps } : {})
      };
      if (call) {
        if (h.sels.length) error("cannot call a bit or part select");
        const cal = call[3];
        return {
          type: "call",
          name: h.name,
          ...(h.path ? { path: h.path } : {}),
          args: cal ? cal.args : [],
          ...(cal && cal.omitted ? { omitted: cal.omitted } : {}),
          ...(cal && cal.argNames ? { argNames: cal.argNames } : {})
        };
      }
      if (!h.sels.length) return { type: "id", name: h.name, ...p };
      if (h.sels.length === 1) return { type: "sel", name: h.name, ...p, sel: h.sels[0] };
      return { type: "sel", name: h.name, ...p, sel: h.sels[0], sels: h.sels }; }

AssignPattern
  = "'{" _ count:Expr _ "{" _ head:Expr tail:(_ "," _ Expr)* _ "}" _ "}"
    { return { type: "pattern", repeat: count, items: [head, ...tail.map(t => t[3])] }; }
  / "'{" _ head:PatternKeyed tail:(_ "," _ PatternKeyed)* _ "}"
    { const all = [head, ...tail.map(t => t[3])];
      return { type: "pattern", keys: all.map(k => k.key), items: all.map(k => k.value) }; }
  / "'{" _ head:Expr tail:(_ "," _ Expr)* _ "}"
    { return { type: "pattern", items: [head, ...tail.map(t => t[3])] }; }

// `key: value` in an assignment pattern (IEEE 1800-2017 10.9): `default`, a
// member name or an index. The key is null for `default`. A pattern is keyed
// throughout or not at all; `a ? b : c` has no `:` left over, so it stays a
// positional item.
PatternKeyed
  = DEFAULT _ ":" _ value:Expr { return { key: null, value }; }
  / key:Expr _ ":" _ value:Expr { return { key, value }; }

HierChain
  = head:FirstHierStep tail:(_ "." _ HierStep)*
    { return hierRef(head, tail); }

FirstHierStep
  = name:TypeIdent sels:(_ Select)*
    { return { name, sels: sels.map(s => s[1]) }; }

HierStep
  = name:Ident sels:(_ Select)*
    { return { name, sels: sels.map(s => s[1]) }; }

CallArgList
  = head:CallArg? tail:(_ "," _ CallArg?)+
    { return callArgs([head, ...tail.map(t => t[3])]); }
  / a:CallArg
    { return callArgs([a]); }

// An argument by position, or by name: `.b(20)`, and `.b()` to leave it out.
CallArg
  = "." _ n:Ident _ "(" _ e:Expr? _ ")" { return { name: n, expr: e }; }
  / e:Expr { return { name: null, expr: e }; }

ExprList
  = head:Expr tail:(_ "," _ Expr)* { return [head, ...tail.map(t => t[3])]; }

Concat
  = "{" _ n:Expr _ "{" _ head:Expr tail:(_ "," _ Expr)* _ "}" _ "}"
    { return { type: "repl", count: n, parts: [head, ...tail.map(t => t[3])] }; }
  / "{" _ head:Expr tail:(_ "," _ Expr)* _ "}"
    { return { type: "concat", parts: [head, ...tail.map(t => t[3])] }; }

String
  = '"' chars:$(("\\" . / [^"\\])*) '"'
    { return { type: "str", value: chars.replace(/\\"/g, '"') }; }

Number
  = width:$[0-9]+ _ "'" s:[sS]? base:[bBhHdDoO] _ digits:$[0-9a-fA-FxXzZ_?]+
    { return basedNum(width, base, digits, !!s); }
  / "'" s:[sS]? base:[bBhHdDoO] _ digits:$[0-9a-fA-FxXzZ_?]+
    { return basedNum(null, base, digits, !!s); }
  / "'" b:[01xXzZ] !IdChar
    { // SystemVerilog fill literal: self-width 1, replicated across its
      // context at evaluation (LRM 5.7.1)
      const f = b.toLowerCase();
      const node = { type: "num", width: 1, value: f === "1" ? 1 : 0, fill: f };
      if (f === "x") node.xmask = 1;
      if (f === "z") node.zmask = 1;
      return node; }
  / digits:$([0-9][0-9_]*)
    { return decimalNum(digits); }

Ident
  = !Keyword name:$([a-zA-Z_][a-zA-Z0-9_$]*) { return name; }

// SystemVerilog words (logic, bit, byte, shortint, int, longint, unsigned,
// type, typedef, enum, unique, unique0, priority) remain CONTEXTUAL so
// Verilog-2001/2005 designs using them as identifiers keep parsing (F121).
Keyword
  = ("endmodule" / "endfunction" / "endtask" / "endcase" / "end"
    / "module" / "input" / "output" / "inout" / "wire" / "reg"
    / "assign" / "always_ff" / "always_comb" / "always_latch" / "always"
    / "initial" / "begin"
    / "if" / "else" / "posedge" / "negedge" / "or"
    / "parameter" / "localparam" / "casez" / "casex" / "case" / "default"
    / "function" / "task" / "signed" / "integer" / "for" / "while" / "repeat"
    / "genvar" / "generate" / "endgenerate") !IdChar

IdChar = [a-zA-Z0-9_$]

MODULE = "module" !IdChar
ENDMODULE = "endmodule" !IdChar
INPUT = "input" !IdChar
OUTPUT = "output" !IdChar
INOUT = "inout" !IdChar
WIRE = "wire" !IdChar
REG = "reg" !IdChar
LOGIC = "logic" !IdChar
BIT = "bit" !IdChar
BYTE = "byte" !IdChar
SHORTINT = "shortint" !IdChar
INT = "int" !IdChar
LONGINT = "longint" !IdChar
UNSIGNED = "unsigned" !IdChar
TYPE = "type" !IdChar
ALWAYS_FF = "always_ff" !IdChar
ALWAYS_COMB = "always_comb" !IdChar
ALWAYS_LATCH = "always_latch" !IdChar
ASSIGN = "assign" !IdChar
ALWAYS = "always" !IdChar
INITIAL = "initial" !IdChar
BEGIN = "begin" !IdChar
END = "end" !IdChar
IF = "if" !IdChar
ELSE = "else" !IdChar
POSEDGE = "posedge" !IdChar
NEGEDGE = "negedge" !IdChar
OR = "or" !IdChar
PARAMETER = "parameter" !IdChar
LOCALPARAM = "localparam" !IdChar
CASE = "case" !IdChar
CASEZ = "casez" !IdChar
CASEX = "casex" !IdChar
ENDCASE = "endcase" !IdChar
DEFAULT = "default" !IdChar
FUNCTION = "function" !IdChar
ENDFUNCTION = "endfunction" !IdChar
TASK = "task" !IdChar
ENDTASK = "endtask" !IdChar
SIGNED = "signed" !IdChar
INTEGER = "integer" !IdChar
FOR = "for" !IdChar
WHILE = "while" !IdChar
REPEAT = "repeat" !IdChar
GENVAR = "genvar" !IdChar
GENERATE = "generate" !IdChar
ENDGENERATE = "endgenerate" !IdChar
TYPEDEF = "typedef" !IdChar
ENUM = "enum" !IdChar
UNIQUE0 = "unique0" !IdChar
UNIQUE = "unique" !IdChar
PRIORITY = "priority" !IdChar

_  = (WS / Comment)*
__ = (WS / Comment)+
WS = [ \t\r\n]
Comment
  = "//" [^\n]*
  / "/*" (!"*/" .)* "*/"
  / Directive
  / Attribute

// An attribute instance, `(* keep *)` or `(* ram_style = "block", mark_debug *)`
// (IEEE 1364-2005 3.8, 1800-2017 5.12), is a note for other tools: it is read
// as white space wherever it stands. It must open with a name, so the `(*)` of
// `always @(*)` and `@( * )` are not taken for one.
Attribute
  = "(*" WS* &[a-zA-Z_\\] ("\"" ([^"\\] / "\\" .)* "\"" / !"*)" .)* "*)"

// directives that do not change what this simulator does: time stays in raw
// units. preprocess() strips them too; taking them here means a source that
// skips it still parses. The ones that DO change the source (`define,
// `ifdef, `include) are left to fail, since skipping them would be wrong.
Directive
  = "`" ("timescale" / "default_nettype" / "celldefine" / "endcelldefine" / "resetall" / "begin_keywords" / "end_keywords" / "pragma") !IdChar [^\n]*
