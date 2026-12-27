import assert from "node:assert/strict";
import test from "node:test";
import { diagnosticMessage, editorDiagnostic, localRepairs, unknownName } from "../src/diagnostics.js";

test("help lines follow the message, one per line", () => {
  const range = { start: 0, end: 1 };
  assert.equal(diagnosticMessage({ code: "E", message: "unknown name `x`", range }), "unknown name `x`");
  assert.equal(diagnosticMessage({ code: "E", message: "unknown name `x`", range, help: [] }), "unknown name `x`");
  assert.equal(diagnosticMessage({ code: "E", message: "m", range, help: ["import abla/io", "did you mean `y`?"] }), "m\nhelp: import abla/io\nhelp: did you mean `y`?");
});

test("display replaces help, keeps notes above the detail and allows a parser sentence without detail", () => {
  const raw = { code: "E", message: "raw", range: { start: 0, end: 1 }, help: ["long explanation"] };
  const display = { sentence: "Short explanation.", help: [] };
  assert.equal(diagnosticMessage({ ...raw, display }), "Short explanation.");
  assert.equal(diagnosticMessage({ ...raw, display: { ...display, detail: "key" } }, ["note: first"]),
    "Short explanation.\nnote: first\ndetail: key");
  assert.equal(diagnosticMessage(raw, ["note: first"]), "raw\nhelp: long explanation\nnote: first");
});


test("only whole unknown identifiers or call targets qualify for a spelling edit", () => {
  const d = (detail: string, end = 1) => ({code:"E_SEMANTIC", message:"error[E_SEMANTIC]: " + detail, range:{start:0,end}});
  assert.equal(unknownName(d("range.bound-type"), "matrix"), undefined);
  assert.equal(unknownName(d("if.condition"), "y"), undefined);
  assert.equal(unknownName(d("identifier:m@0"), "matrix"), undefined);
  assert.equal(unknownName(d("identifier:m@0"), "m"), "m");
  assert.equal(unknownName(d("call.target:typo", 4), "typo()"), "typo");
});

test("do not widen compound expressions or repair ambiguous punctuation", () => {
  const d = {code:"E_SEMANTIC", message:"error[E_SEMANTIC]: local.initializer:count", range:{start:0,end:1}};
  for (const text of ['"a" + "b"', '"$b"', '"unfinished']) assert.equal(editorDiagnostic(d,text), d);
  assert.deepEqual(localRepairs({...d, code:"E_PARSE_ARGUMENT_SEPARATOR",range:{start:2,end:3}}, "0 )", ""), []);
  assert.deepEqual(localRepairs({...d, message:"error[E_SEMANTIC]: member:Other.length", range:{start:0,end:6}}, "length", ""), []);
});
