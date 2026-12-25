import assert from "node:assert/strict";
import test from "node:test";
import { diagnosticMessage } from "../src/diagnostics.js";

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
