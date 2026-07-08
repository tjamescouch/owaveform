{
  function binfold(head, tail) {
    return tail.reduce((l, t) => ({ type: "bin", op: t[1], l, r: t[3] }), head);
  }
}

Start = _ m:Module _ { return m; }

Module
  = MODULE __ name:Ident _ ports:PortList? _ ";" _ items:(Item _)* ENDMODULE
    { return { type: "module", name, ports: ports || [], items: items.map(i => i[0]) }; }

PortList
  = "(" _ head:PortItem tail:(_ "," _ PortItem)* _ ")"
    { return [head, ...tail.map(t => t[3])]; }
  / "(" _ ")" { return []; }

PortItem
  = dir:Direction __ kind:NetKind? _ range:Range? _ name:Ident
    { return { type: "ansi", dir, kind: kind || null, range, name }; }
  / name:Ident { return { type: "plain", name }; }

Direction = INPUT { return "input"; } / OUTPUT { return "output"; } / INOUT { return "inout"; }
NetKind = WIRE { return "wire"; } / REG { return "reg"; }

Item = Decl / AssignStmt / AlwaysBlock

Decl
  = dir:Direction __ kind:NetKind? _ range:Range? _ names:IdentList _ ";"
    { return { type: "decl", dir, kind: kind || null, range, names }; }
  / kind:NetKind _ range:Range? _ names:DeclAssignList _ ";"
    { return { type: "decl", dir: null, kind, range, names: names.map(n => n.name), inits: names }; }

IdentList = head:Ident tail:(_ "," _ Ident)* { return [head, ...tail.map(t => t[3])]; }

DeclAssignList
  = head:DeclAssign tail:(_ "," _ DeclAssign)* { return [head, ...tail.map(t => t[3])]; }
DeclAssign
  = name:Ident _ "=" _ e:Expr { return { name, init: e }; }
  / name:Ident { return { name, init: null }; }

Range
  = "[" _ msb:Expr _ ":" _ lsb:Expr _ "]" { return { msb, lsb }; }

AssignStmt
  = ASSIGN __ lv:LValue _ "=" _ e:Expr _ ";"
    { return { type: "assign", lv, expr: e, loc: location() }; }

AlwaysBlock
  = ALWAYS _ "@" _ "(" _ head:SensItem tail:(_ (OR / ",") _ SensItem)* _ ")" _ body:Stmt
    { return { type: "always", sens: [head, ...tail.map(t => t[3])], body, loc: location() }; }

SensItem
  = edge:(POSEDGE { return "posedge"; } / NEGEDGE { return "negedge"; }) __ sig:Ident
    { return { edge, sig }; }

Stmt
  = Block
  / IfStmt
  / lv:LValue _ "<=" _ e:Expr _ ";" { return { type: "nba", lv, expr: e, loc: location() }; }
  / lv:LValue _ "=" !"=" _ e:Expr _ ";" { return { type: "ba", lv, expr: e, loc: location() }; }

Block
  = BEGIN _ stmts:(Stmt _)* END { return { type: "block", stmts: stmts.map(s => s[0]) }; }

IfStmt
  = IF _ "(" _ c:Expr _ ")" _ t:Stmt f:(_ ELSE _ Stmt)?
    { return { type: "if", cond: c, then: t, else: f ? f[3] : null }; }

LValue
  = name:Ident _ sel:Select? { return { name, sel }; }

Select
  = "[" _ msb:Expr _ ":" _ lsb:Expr _ "]" { return { type: "part", msb, lsb }; }
  / "[" _ idx:Expr _ "]" { return { type: "bit", idx }; }

// ---- expressions, low to high precedence ----

Expr = Ternary

Ternary
  = c:LogOr _ "?" _ t:Expr _ ":" _ f:Expr { return { type: "cond", c, t, f }; }
  / LogOr

LogOr  = head:LogAnd tail:(_ "||" _ LogAnd)* { return binfold(head, tail); }
LogAnd = head:BitOr  tail:(_ "&&" _ BitOr)*  { return binfold(head, tail); }
BitOr  = head:BitXor tail:(_ $("|" !"|") _ BitXor)* { return binfold(head, tail); }
BitXor = head:BitAnd tail:(_ $("^" "~"?) _ BitAnd)* { return binfold(head, tail); }
BitAnd = head:Equality tail:(_ $("&" !"&") _ Equality)* { return binfold(head, tail); }
Equality = head:Relational tail:(_ $("==" / "!=") _ Relational)* { return binfold(head, tail); }
Relational = head:Shift tail:(_ $("<=" / ">=" / ("<" !"<") / (">" !">")) _ Shift)* { return binfold(head, tail); }
Shift = head:Additive tail:(_ $("<<" / ">>") _ Additive)* { return binfold(head, tail); }
Additive = head:Mult tail:(_ $("+" / "-") _ Mult)* { return binfold(head, tail); }
Mult = head:Unary tail:(_ $("*" / "/" / "%") _ Unary)* { return binfold(head, tail); }

Unary
  = op:$("~" / "!" / "-" / "&" / "|" / "^") _ e:Unary { return { type: "un", op, e }; }
  / Primary

Primary
  = Number
  / Concat
  / "(" _ e:Expr _ ")" { return e; }
  / name:Ident _ sel:Select? { return sel ? { type: "sel", name, sel } : { type: "id", name }; }

Concat
  = "{" _ head:Expr tail:(_ "," _ Expr)* _ "}"
    { return { type: "concat", parts: [head, ...tail.map(t => t[3])] }; }

Number
  = width:$[0-9]+ _ "'" base:[bBhHdDoO] _ digits:$[0-9a-fA-FxXzZ_?]+
    {
      const radix = { b: 2, h: 16, d: 10, o: 8 }[base.toLowerCase()];
      const clean = digits.replace(/[_?]/g, "").replace(/[xXzZ]/g, "0");
      return { type: "num", width: parseInt(width, 10), value: parseInt(clean, radix) >>> 0 };
    }
  / "'" base:[bBhHdDoO] _ digits:$[0-9a-fA-F_]+
    {
      const radix = { b: 2, h: 16, d: 10, o: 8 }[base.toLowerCase()];
      return { type: "num", width: 32, value: parseInt(digits.replace(/_/g, ""), radix) >>> 0 };
    }
  / digits:$[0-9][0-9_]* { return { type: "num", width: 32, value: parseInt(digits.replace(/_/g, ""), 10) >>> 0 }; }

Ident
  = !Keyword name:$([a-zA-Z_][a-zA-Z0-9_$]*) { return name; }

Keyword
  = ("module" / "endmodule" / "input" / "output" / "inout" / "wire" / "reg"
    / "assign" / "always" / "begin" / "end" / "if" / "else"
    / "posedge" / "negedge" / "or") !IdChar

IdChar = [a-zA-Z0-9_$]

MODULE = "module" !IdChar
ENDMODULE = "endmodule" !IdChar
INPUT = "input" !IdChar
OUTPUT = "output" !IdChar
INOUT = "inout" !IdChar
WIRE = "wire" !IdChar
REG = "reg" !IdChar
ASSIGN = "assign" !IdChar
ALWAYS = "always" !IdChar
BEGIN = "begin" !IdChar
END = "end" !IdChar
IF = "if" !IdChar
ELSE = "else" !IdChar
POSEDGE = "posedge" !IdChar
NEGEDGE = "negedge" !IdChar
OR = "or" !IdChar

_  = (WS / Comment)*
__ = (WS / Comment)+
WS = [ \t\r\n]
Comment
  = "//" [^\n]*
  / "/*" (!"*/" .)* "*/"
