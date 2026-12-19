{
  function binfold(head, tail) {
    return tail.reduce((l, t) => ({ type: "bin", op: t[1], l, r: t[3] }), head);
  }
  // Parse a based literal, tracking x/z/? digits as don't-care masks
  // (used by casez/casex; value bits read as 0 — 2-state, see SEMANTICS.md).
  function basedNum(widthStr, base, digits, signed = false) {
    const radix = { b: 2, h: 16, d: 10, o: 8 }[base.toLowerCase()];
    const clean = digits.replace(/_/g, "");
    let value = 0, xmask = 0, zmask = 0;
    if (radix === 10) {
      value = parseInt(clean.replace(/[xXzZ?]/g, "0"), 10) >>> 0;
    } else {
      const bits = { 2: 1, 8: 3, 16: 4 }[radix];
      const full = (1 << bits) - 1;
      for (const ch of clean) {
        const isX = ch === "x" || ch === "X";
        const isZ = ch === "z" || ch === "Z" || ch === "?";
        const d = isX || isZ ? 0 : parseInt(ch, radix);
        value = (((value << bits) >>> 0) | d) >>> 0;
        xmask = (((xmask << bits) >>> 0) | (isX ? full : 0)) >>> 0;
        zmask = (((zmask << bits) >>> 0) | (isZ ? full : 0)) >>> 0;
      }
    }
    const width = widthStr == null ? 32 : parseInt(widthStr, 10);
    // left-extension: a leading x/z digit extends as x/z to the full width
    if (radix !== 10) {
      const bits = { 2: 1, 8: 3, 16: 4 }[radix];
      const parsed = clean.length * bits;
      const top = Math.min(width, 32);
      if (parsed < top) {
        let ext = 0;
        for (let i = parsed; i < top; i++) ext = (ext | (1 << i)) >>> 0;
        const first = clean[0];
        if (first === "x" || first === "X") xmask = (xmask | ext) >>> 0;
        else if (first === "z" || first === "Z" || first === "?") zmask = (zmask | ext) >>> 0;
      }
    }
    const node = { type: "num", width, value };
    if (width > 32) {
      // keep the full constant: value and the masks above are its low word
      const m = (1n << BigInt(width)) - 1n;
      const words = (v) => {
        const out = [];
        for (let i = 0; i < Math.ceil(width / 32); i++)
          out.push(Number((v >> BigInt(32 * i)) & 0xffffffffn));
        return out;
      };
      if (radix === 10) {
        node.wideWords = words(BigInt(clean.replace(/[xXzZ?]/g, "0")) & m);
      } else {
        const bits = BigInt({ 2: 1, 8: 3, 16: 4 }[radix]);
        const full = (1n << bits) - 1n;
        let big = 0n, bx = 0n, bz = 0n;
        for (const ch of clean) {
          const isX = /[xX]/.test(ch), isZ = /[zZ?]/.test(ch);
          big = (big << bits) | BigInt(isX || isZ ? 0 : parseInt(ch, radix));
          bx = (bx << bits) | (isX ? full : 0n);
          bz = (bz << bits) | (isZ ? full : 0n);
        }
        // left-extension of a leading x/z digit, to the full width
        const ext = m & ~((1n << (BigInt(clean.length) * bits)) - 1n);
        if (/^[xX]/.test(clean)) bx |= ext;
        if (/^[zZ?]/.test(clean)) bz |= ext;
        node.wideWords = words(big & m);
        if (bx & m) node.wideX = words(bx & m);
        if (bz & m) node.wideZ = words(bz & m);
      }
    }
    if (signed) node.signed = true;
    if (xmask) node.xmask = xmask >>> 0;
    if (zmask) node.zmask = zmask >>> 0;
    return node;
  }
}

Start
  = _ modules:(Module _)+
    { return { type: "design", modules: modules.map(m => m[0]) }; }

Module
  = MODULE __ name:Ident _ params:ParamHeader? _ ports:PortList? _ ";" _ items:(Item _)* ENDMODULE
    { return { type: "module", name, params: params || [], ports: ports || [], items: items.map(i => i[0]) }; }

ParamHeader
  = "#" _ "(" _ head:HeaderParam tail:(_ "," _ HeaderParam)* _ ")"
    { // a list entry without its own `parameter` keyword or range inherits
      // the previous entry's range: #(parameter [7:0] A = 1, B = 4) makes
      // B an 8-bit unsigned parameter too (F19)
      const out = [head];
      let prev = head;
      for (const t of tail) {
        const p = t[3];
        if (!p.kw && !p.range && !p.signed) { p.range = prev.range; if (prev.signed) p.signed = true; }
        out.push(p);
        prev = p;
      }
      for (const p of out) delete p.kw;
      return out; }

HeaderParam
  = kw:(PARAMETER __)? sgn:(SIGNED __)? range:Range? _ name:Ident _ "=" _ e:Expr
    { return { name, value: e, range: range || null, kw: !!kw, ...(sgn ? { signed: true } : {}) }; }

PortList
  = "(" _ head:PortItem tail:(_ "," _ PortItem)* _ ")"
    { return [head, ...tail.map(t => t[3])]; }
  / "(" _ ")" { return []; }

PortItem
  = dir:Direction __ kind:PortNetKind? _ sgn:(SIGNED __)? range:Range? _ name:Ident init:(_ "=" _ Expr)?
    { if (init && dir !== "output") error("only an output port can have an initial value");
      return { type: "ansi", dir, kind: kind || null, signed: !!sgn, range, name,
               ...(init ? { init: init[3] } : {}) }; }
  / name:Ident { return { type: "plain", name }; }

// bit and logic are not reserved words, so a port may be NAMED bit or
// logic: they read as a type only when a range, signed, or a name
// follows (F128); wire and reg are reserved and always a kind
PortNetKind
  = WIRE { return "wire"; }
  / REG { return "reg"; }
  / k:(LOGIC { return "logic"; } / BIT { return "bit"; }) _ &(SIGNED / "[" / [a-zA-Z_]) { return k; }

Direction = INPUT { return "input"; } / OUTPUT { return "output"; } / INOUT { return "inout"; }
NetKind
  = WIRE { return "wire"; }
  / REG { return "reg"; }
  / LOGIC { return "logic"; }
  / BIT { return "bit"; }

Item = ParamItem / TypedefDecl / Decl / AssignStmt / AlwaysBlock / InitialBlock / FunctionDecl / GenvarDecl / GenerateBlock / Instantiation / TypedDecl

GenvarDecl
  = GENVAR __ names:IdentList _ ";"
    { return { type: "genvar", names }; }

GenerateBlock
  = GENERATE _ items:(GenItem _)* ENDGENERATE
    { return { type: "generate", items: items.map(i => i[0]) }; }

GenItem = GenFor / GenIf / Item

GenFor
  = FOR _ "(" _ init:ForAssign _ ";" _ cond:Expr _ ";" _ step:ForAssign _ ")" _ body:GenBody
    { return { type: "genfor", init, cond, step, body }; }

GenIf
  = IF _ "(" _ cond:Expr _ ")" _ thenB:GenBody elseB:(_ ELSE _ GenBody)?
    { return { type: "genif", cond, then: thenB, else: elseB ? elseB[3] : null }; }

GenBody
  = BEGIN _ label:(":" _ Ident)? _ items:(GenItem _)* END
    { return { label: label ? label[2] : null, items: items.map(i => i[0]) }; }
  / item:GenItem
    { return { label: null, items: [item] }; }

ParamItem
  = kind:(PARAMETER { return "parameter"; } / LOCALPARAM { return "localparam"; })
    _ sgn:(SIGNED __)? range:Range? _ head:ParamAssign tail:(_ "," _ ParamAssign)* _ ";"
    { return { type: "paramdecl", kind, range, params: [head, ...tail.map(t => t[3])], ...(sgn ? { signed: true } : {}) }; }

ParamAssign
  = name:Ident _ "=" _ e:Expr { return { name, value: e }; }

Decl
  = dir:Direction __ kind:PortNetKind? _ sgn:(SIGNED __)? range:Range? _ vars:VarInitList _ ";"
    { if (dir !== "output" && vars.inits) error("only an output port can have an initial value");
      return { type: "decl", dir, kind: kind || null, signed: !!sgn, range, ...vars }; }
  / kind:NetKind _ sgn:(SIGNED __)? range:Range? _ names:DeclAssignList _ ";"
    { return { type: "decl", dir: null, kind, signed: !!sgn, range,
               names: names.map(n => n.name), inits: names,
               dims: names.map(n => n.dim || null),
               mdims: names.map(n => n.dims || null) }; }
  / INTEGER __ vars:VarInitList _ ";"
    { return { type: "decl", dir: null, kind: "integer", signed: true, range: null, ...vars }; }
  / INT __ vars:VarInitList _ ";"
    { // SystemVerilog int: 32-bit signed, 2-state (reads 0 before any write)
      return { type: "decl", dir: null, kind: "int", signed: true, range: null, ...vars }; }
  / e:EnumType _ vars:VarInitList _ ";"
    { // inline enum variable(s): the members are module constants, the
      // variable takes the enum's base type (int when unstated)
      return { type: "decl", dir: null, kind: "enum", signed: false, range: null, ...vars, enum: e }; }

// ---- SystemVerilog types (stage 2): typedef, enum, user-typed decls ----
// A typedef names a packed base type or an enum; enum members become
// module-level constants (localparam-like, never overridable), counting
// up from 0 unless a member gives a value. A later `name_t x, y;` is a
// TypedDecl, resolved against the module's typedefs at elaboration (an
// unknown name is an elaboration error, not a parse error).

TypedefDecl
  = TYPEDEF __ base:TypeSpec _ name:Ident _ ";"
    { return { type: "typedef", name, base }; }

TypeSpec
  = e:EnumType { return e; }
  / kind:NetKind _ sgn:(SIGNED __)? range:Range? { return { t: "net", kind, signed: !!sgn, range: range || null }; }
  / INTEGER { return { t: "net", kind: "integer", signed: true, range: null }; }
  / INT { return { t: "net", kind: "int", signed: true, range: null }; }

EnumType
  = ENUM _ base:EnumBase? "{" _ head:EnumMember tail:(_ "," _ EnumMember)* _ "}"
    { return { t: "enum", base: base || null, members: [head, ...tail.map(t => t[3])] }; }

EnumBase
  = kind:NetKind _ sgn:(SIGNED __)? range:Range? _
    { return { kind, signed: !!sgn, range: range || null }; }
  / INT _ { return { kind: "int", signed: true, range: null }; }

EnumMember
  = name:Ident v:(_ "=" _ Expr)? { return { name, value: v ? v[3] : null }; }

TypedDecl
  = tname:Ident __ vars:VarInitList _ ";"
    { return { type: "typeddecl", tname, ...vars }; }

// names that may each carry an initial value; inits is present only if one does
VarInitList
  = head:VarInit tail:(_ "," _ VarInit)*
    { const vs = [head, ...tail.map(t => t[3])];
      const names = vs.map(v => v.name);
      return vs.some(v => v.init) ? { names, inits: vs } : { names }; }
VarInit = name:Ident init:(_ "=" _ Expr)? { return { name, init: init ? init[3] : null }; }

IdentList = head:Ident tail:(_ "," _ Ident)* { return [head, ...tail.map(t => t[3])]; }

DeclAssignList
  = head:DeclAssign tail:(_ "," _ DeclAssign)* { return [head, ...tail.map(t => t[3])]; }
DeclAssign
  = name:Ident dims:(_ Range)+ !(_ "=")
    { const rs = dims.map(d => d[1]);
      return { name, init: null, dim: rs.length === 1 ? rs[0] : null, dims: rs }; }
  / name:Ident _ "=" _ e:Expr { return { name, init: e }; }
  / name:Ident { return { name, init: null }; }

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
  / ALWAYS _ body:DelayStmt
    { return { type: "always", sens: null, body, loc: location() }; }

ForStmt
  = FOR _ "(" _ init:ForAssign _ ";" _ cond:Expr _ ";" _ step:ForAssign _ ")" _ body:Stmt
    { return { type: "for", init, cond, step, body, loc: location() }; }

ForAssign
  = lv:LValue _ "=" _ e:Expr { return { lv, expr: e }; }

InitialBlock
  = INITIAL _ body:Stmt
    { return { type: "initial", body, loc: location() }; }

SensSpec
  = "(" _ "*" _ ")" { return "*"; }
  / "*" { return "*"; }
  / "(" _ head:SensItem tail:(_ (OR / ",") _ SensItem)* _ ")"
    { return [head, ...tail.map(t => t[3])]; }

SensItem
  = edge:(POSEDGE { return "posedge"; } / NEGEDGE { return "negedge"; }) __ sig:Ident
    { return { edge, sig }; }
  / sig:Ident { return { edge: null, sig }; }

FunctionDecl
  = FUNCTION _ ("automatic" !IdChar __)? ret:FuncRet _ name:Ident _ "(" _ ports:FuncPortList? _ ")" _ ";" _ body:Stmt _ ENDFUNCTION
    { return { type: "function", name, range: ret.range, ...(ret.signed ? { signed: true } : {}),
               inputs: ports || [], body, loc: location() }; }
  / FUNCTION _ ("automatic" !IdChar __)? ret:FuncRet _ name:Ident _ ";" _ inputs:(FuncInput _)* body:Stmt _ ENDFUNCTION
    { return { type: "function", name, range: ret.range, ...(ret.signed ? { signed: true } : {}),
               inputs: inputs.flatMap(i => i[0]), body, loc: location() }; }

FuncRet
  = INTEGER __ { return { signed: true, range: { msb: { type: "num", width: 32, value: 31, signed: true }, lsb: { type: "num", width: 32, value: 0, signed: true } } }; }
  / sgn:(SIGNED __)? range:Range? { return { signed: !!sgn, range: range || null }; }

FuncPortList
  = head:FuncPortItem tail:(_ "," _ FuncPortItem)*
    { const out = [head];
      let prev = head;
      for (const t of tail) {
        const p = t[3];
        if (!p.hasInput) { p.range = prev.range; p.signed = prev.signed; }
        out.push(p);
        prev = p;
      }
      return out.map(({ name, range, signed }) => ({ name, range, ...(signed ? { signed: true } : {}) })); }

FuncPortItem
  = INPUT __ INTEGER __ name:Ident
    { return { hasInput: true, name, signed: true, range: { msb: { type: "num", width: 32, value: 31, signed: true }, lsb: { type: "num", width: 32, value: 0, signed: true } } }; }
  / INPUT __ PortNetKind? _ sgn:(SIGNED __)? range:Range? _ name:Ident
    { return { hasInput: true, name, signed: !!sgn, range: range || null }; }
  / name:Ident
    { return { hasInput: false, name, signed: false, range: null }; }

FuncInput
  = INPUT __ INTEGER __ names:IdentList _ ";"
    { const r = { msb: { type: "num", width: 32, value: 31, signed: true }, lsb: { type: "num", width: 32, value: 0, signed: true } };
      return names.map(n => ({ name: n, range: r, signed: true })); }
  / INPUT __ PortNetKind? _ sgn:(SIGNED __)? range:Range? _ names:IdentList _ ";"
    { return names.map(n => ({ name: n, range: range || null, ...(sgn ? { signed: true } : {}) })); }

Instantiation
  = mod:Ident _ params:ParamOverride? _ inst:Ident _ "(" _ conns:ConnList? _ ")" _ ";"
    { return { type: "inst", mod, inst, params: params || [], conns: conns || [], loc: location() }; }

ParamOverride
  = "#" _ "(" _ head:Conn tail:(_ "," _ Conn)* _ ")"
    { return [head, ...tail.map(t => t[3])]; }

ConnList
  = head:Conn tail:(_ "," _ Conn)* { return [head, ...tail.map(t => t[3])]; }

Conn
  = "." _ name:Ident _ "(" _ e:Expr? _ ")" { return { name, expr: e || null }; }
  / e:Expr { return { name: null, expr: e }; }

Stmt
  = Block
  / IfStmt
  / CaseStmt
  / ForStmt
  / DelayStmt
  / SysTaskStmt
  / lv:LValue _ "<=" _ e:Expr _ ";" { return { type: "nba", lv, expr: e, loc: location() }; }
  / lv:LValue _ "=" !"=" _ e:Expr _ ";" { return { type: "ba", lv, expr: e, loc: location() }; }

Block
  = BEGIN _ stmts:(Stmt _)* END { return { type: "block", stmts: stmts.map(s => s[0]) }; }

IfStmt
  = IF _ "(" _ c:Expr _ ")" _ t:Stmt f:(_ ELSE _ Stmt)?
    { return { type: "if", cond: c, then: t, else: f ? f[3] : null }; }

CaseStmt
  = q:((UNIQUE0 { return "unique0"; } / UNIQUE { return "unique"; } / PRIORITY { return "priority"; }) __)?
    kind:(CASEZ { return "casez"; } / CASEX { return "casex"; } / CASE { return "case"; })
    _ "(" _ subject:Expr _ ")" _ items:(CaseItem _)+ ENDCASE
    { // unique/priority are accepted and simulated as a plain case --
      // the violation checks are a stated boundary (SEMANTICS.md)
      return { type: "case", kind, check: q ? q[0] : null, subject, items: items.map(i => i[0]), loc: location() }; }

CaseItem
  = DEFAULT _ ":"? _ s:Stmt { return { exprs: null, body: s }; }
  / head:Expr tail:(_ "," _ Expr)* _ ":" _ s:Stmt
    { return { exprs: [head, ...tail.map(t => t[3])], body: s }; }

DelayStmt
  = "#" _ n:$[0-9]+ _ ";" { return { type: "delay", n: parseInt(n, 10), stmt: null }; }
  / "#" _ n:$[0-9]+ _ s:Stmt { return { type: "delay", n: parseInt(n, 10), stmt: s }; }

SysTaskStmt
  = "$" name:$([a-zA-Z_][a-zA-Z0-9_$]*) _ args:SysArgs? _ ";"
    { return { type: "syscall", name, args: args || [], loc: location() }; }

SysArgs
  = "(" _ head:SysArg tail:(_ "," _ SysArg)* _ ")" { return [head, ...tail.map(t => t[3])]; }
  / "(" _ ")" { return []; }

SysArg = String / Expr

LValue
  = name:HierIdent sels:(_ Select)*
    { return { name, sel: sels.length === 1 ? sels[0][1] : null, sels: sels.length > 1 ? sels.map(s => s[1]) : null }; }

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
Equality = head:Relational tail:(_ $("===" / "!==" / "==" / "!=") _ Relational)* { return binfold(head, tail); }
Relational = head:Shift tail:(_ $("<=" / ">=" / ("<" !"<") / (">" !">")) _ Shift)* { return binfold(head, tail); }
Shift = head:Additive tail:(_ $(">>>" / "<<<" / "<<" / ">>") _ Additive)* { return binfold(head, tail); }
Additive = head:Mult tail:(_ $("+" / "-") _ Mult)* { return binfold(head, tail); }
Mult = head:Unary tail:(_ $("*" / "/" / "%") _ Unary)* { return binfold(head, tail); }

Unary
  = op:$("~&" / "~|" / "~^" / "^~" / "~" / "!" / "-" / "&" / "|" / "^") _ e:Unary { return { type: "un", op, e }; }
  / Primary

Primary
  = Number
  / Concat
  / "(" _ e:Expr _ ")" { return e; }
  / "$" name:$([a-zA-Z_][a-zA-Z0-9_$]*) _ "(" _ args:ExprList? _ ")" { return { type: "sys", name, args: args || [] }; }
  / "$" name:$([a-zA-Z_][a-zA-Z0-9_$]*) { return { type: "sys", name }; }
  / name:Ident _ "(" _ args:ExprList? _ ")" { return { type: "call", name, args: args || [] }; }
  / name:HierIdent sels:(_ Select)*
    { if (!sels.length) return { type: "id", name };
      if (sels.length === 1) return { type: "sel", name, sel: sels[0][1] };
      return { type: "sel", name, sel: sels[0][1], sels: sels.map(s => s[1]) }; }

HierIdent
  = head:Ident tail:("." Ident)*
    { return tail.length ? head + tail.map(t => "." + t[1]).join("") : head; }

ExprList
  = head:Expr tail:(_ "," _ Expr)* { return [head, ...tail.map(t => t[3])]; }

Concat
  = "{" _ n:Expr _ "{" _ head:Expr tail:(_ "," _ Expr)* _ "}" _ "}"
    { return { type: "repl", count: n, parts: [head, ...tail.map(t => t[3])] }; }
  / "{" _ head:Expr tail:(_ "," _ Expr)* _ "}"
    { return { type: "concat", parts: [head, ...tail.map(t => t[3])] }; }

String
  = '"' chars:$[^"]* '"' { return { type: "str", value: chars }; }

Number
  = width:$[0-9]+ _ "'" s:[sS]? base:[bBhHdDoO] _ digits:$[0-9a-fA-FxXzZ_?]+
    { return basedNum(width, base, digits, !!s); }
  / "'" s:[sS]? base:[bBhHdDoO] _ digits:$[0-9a-fA-F_]+
    { return basedNum(null, base, digits, !!s); }
  / "'" b:[01xXzZ] !IdChar
    { // SystemVerilog fill literal: self-width 1, replicated across its
      // context at evaluation (LRM 5.7.1)
      const f = b.toLowerCase();
      const node = { type: "num", width: 1, value: f === "1" ? 1 : 0, fill: f };
      if (f === "x") node.xmask = 1;
      if (f === "z") node.zmask = 1;
      return node; }
  / digits:$([0-9][0-9_]*) {
      const clean = digits.replace(/_/g, "");
      const full = parseInt(clean, 10);
      // an unsized decimal is SIGNED in Verilog, and one whose value
      // sets bit 31 or beyond is still a positive VALUE: Icarus holds
      // it as a signed literal just wide enough for the value plus a
      // zero sign bit (33 bits for 3000000000, 65 for 2^63). Marking
      // it unsigned instead (the first F66 fix) turned every signed
      // expression around it unsigned: s > -2147483648 read 5 > 2^31
      // (F75). uwidth carries the self-width for constant contexts;
      // 32-bit run-time contexts keep the wrapped 32-bit pattern,
      // which is also Icarus's behaviour there.
      const node = { type: "num", width: 32, value: full >>> 0,
                     signed: true, unsized: true };
      if (full >= 0x80000000) {
        let big = BigInt(clean);
        node.uwidth = big.toString(2).length + 1;
        if (full > 0xffffffff) {
          // keeps its full value for wide-constant contexts (F47);
          // 32-bit contexts still truncate
          const words = [];
          while (big > 0n) { words.push(Number(big & 0xffffffffn)); big >>= 32n; }
          node.wideWords = words;
        }
      }
      return node;
    }

Ident
  = !Keyword name:$([a-zA-Z_][a-zA-Z0-9_$]*) { return name; }

// The SystemVerilog words (logic, bit, int, typedef, enum, unique, unique0,
// priority) are CONTEXTUAL: they lead their own grammar rules but stay legal
// as identifiers, because they are ordinary names in Verilog-2001/2005 and
// a design may use them as signals (F121). PEG ordering keeps the keyword
// reading first wherever both could apply, and backtracking restores the
// identifier reading (e.g. `priority = 2;` vs `priority case (s)`).
Keyword
  = ("endmodule" / "endfunction" / "endcase" / "end"
    / "module" / "input" / "output" / "inout" / "wire" / "reg"
    / "assign" / "always_ff" / "always_comb" / "always_latch" / "always"
    / "initial" / "begin"
    / "if" / "else" / "posedge" / "negedge" / "or"
    / "parameter" / "localparam" / "casez" / "casex" / "case" / "default"
    / "function" / "signed" / "integer" / "for" / "genvar" / "generate" / "endgenerate") !IdChar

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
INT = "int" !IdChar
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
SIGNED = "signed" !IdChar
INTEGER = "integer" !IdChar
FOR = "for" !IdChar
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

// directives that do not change what this simulator does: time stays in raw
// units. preprocess() strips them too; taking them here means a source that
// skips it still parses. The ones that DO change the source (`define,
// `ifdef, `include) are left to fail, since skipping them would be wrong.
Directive
  = "`" ("timescale" / "default_nettype" / "celldefine" / "endcelldefine" / "resetall") !IdChar [^\n]*
