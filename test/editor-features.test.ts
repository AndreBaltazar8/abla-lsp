import assert from "node:assert/strict";
import test from "node:test";
import { TextDocument } from "vscode-languageserver-textdocument";
import {
  callContext,
  genericOpenings,
  conformingArms,
  bindingType,
  enumCaseSymbols,
  isLocalBinding,
  localSignature,
  outlineSymbols,
  isArmContext,
  enumMembers,
  indexImportEdit,
  hideGeneratedSymbols,
  shownType,
  callArgumentOffsets,
  foldingRanges,
  formatDocument,
  importRenameEdits,
  isTestProgram,
  inferredTypeHints,
  namedArgumentIndex,
  missingNamedArgument,
  parameterNameHints,
  organizeImports,
  signatureMarkdown,
  symbolSignature,
} from "../src/editor-features.js";
import type { AblaSymbol, DocumentAnalysis } from "../src/model.js";

test("generic commas require adjacent syntax and a matching declaration in both scans", () => {
  for (const [expression, count] of [
    ["pair<int, array<string>>(2, xs)", 2],
    ["pair <x, y>(z)", 3],
    ["pair<x, y> (z)", 3],
    ["pair<x, y, z>(w)", 4],
    ["unknown<x, y>(z)", 3],
    ["x<y, z>(w)", 3],
    ["pair<x, y", 3],
  ] as const) {
    const text = `price(${expression}, 7)`;
    const opening = genericOpenings(text, call => call.name === "pair" && call.explicit?.arity === 2);
    assert.equal(callContext(text, text.length - 1, opening)?.activeParameter, count - 1, expression);
    assert.equal(callArgumentOffsets(text, 5, opening).length, count, expression);
  }
});

test("signature context tracks nested calls and active arguments", () => {
  const text = "render(title, format(value, 2), ";
  assert.deepEqual(callContext(text, text.length), {
    name: "render",
    nameOffset: 0,
    activeParameter: 2,
  });
  assert.deepEqual(callContext(text, text.indexOf("value") + 2), {
    name: "format",
    nameOffset: text.indexOf("format"),
    activeParameter: 0,
  });
});

test("generic signature help locates the callee and the argument list separately", () => {
  const text = "outer(choose<array<int>>(right = 2, left = ";
  const call = callContext(text, text.length);
  assert.equal(call?.name, "choose");
  assert.equal(call?.nameOffset, text.indexOf("choose"));
  assert.equal(call?.activeParameter, 1);
  for (const other of ["a < b > (", "a<b> (", "a <b>(", "a<>(", "a<x + y>(", "a<x>>(", "a<x,>(", "a<1>(", "a<x y>("]) {
    assert.equal(callContext(other, other.length), undefined, other);
  }
});

test("call arguments retain top-level offsets through nested syntax", () => {
  const text = 'render(title, format(value, 2), { "comma, text" }, final)';
  assert.deepEqual(
    callArgumentOffsets(text, "render".length),
    [
      text.indexOf("title"),
      text.indexOf("format"),
      text.indexOf("{"),
      text.indexOf("final"),
    ],
  );
  assert.deepEqual(callArgumentOffsets("empty()", 5), []);
});

test("leading comments belong to neither the argument label nor the hint position", () => {
  const names = ["quantity", "unit", "shipping"];
  for (const comment of ["/* delivery */ ", "/* outer /* , */ ) */ ", "// delivery, )\n  "]) {
    const text = `price(${comment}quantity, ${comment}shipping = 3)`;
    assert.deepEqual(callArgumentOffsets(text, 5), [text.indexOf("quantity"), text.indexOf("shipping")]);
    assert.deepEqual(parameterNameHints(text, 5, names), []);
    assert.equal(namedArgumentIndex(text, 5, text.indexOf("3"), names), 2);
    const open = text.slice(0, text.indexOf("3"));
    assert.equal(namedArgumentIndex(open, 5, open.length, names), 2);
    const missing = open + ")";
    assert.deepEqual(missingNamedArgument(missing, open.length, open.length),
      { name: "shipping", offset: open.indexOf("=") + 1, delimiter: open.length });
    const positional = `price(quantity, ${comment}7)`;
    assert.deepEqual(parameterNameHints(positional, 5, names), [{ offset: positional.indexOf("7"), label: "unit:" }]);
  }
  assert.deepEqual(callArgumentOffsets("price(/*empty*/)", 5), []);
  assert.deepEqual(callArgumentOffsets("price(2, /* trailing */)", 5), [6]);
  const next = "price(shipping = 3, /* typing";
  assert.equal(namedArgumentIndex(next, 5, next.length, names), undefined);
});

test("signature context ignores commas and parentheses in strings, comments and nested collections", () => {
  for (const [text, activeParameter] of [
    ['render("comma, (", [1, 2], ', 2],
    ['render("escaped \\\" ,", /* outer /* , */ ( */ value, ', 2],
    ['render(value, // ignored (,\n ', 1],
    ['render({ val pair = [1, 2] }, ', 1],
  ] as const) {
    assert.deepEqual(callContext(text, text.length), {
      name: "render", nameOffset: 0, activeParameter,
    }, text);
  }
  assert.equal(callContext('render("done")', 14), undefined);
});

test("folding follows code braces without treating strings as blocks", () => {
  const text = [
    "fun main: int {",
    "    val display = \"{not a block}\"",
    "    if (true) {",
    "        1",
    "    }",
    "}",
    "",
  ].join("\n");
  assert.deepEqual(foldingRanges(text), [
    { startLine: 0, endLine: 5 },
    { startLine: 2, endLine: 4 },
  ]);
});

test("safe formatting trims line endings and supplies one final newline", () => {
  const edits = formatDocument("fun main: int = 0   \n\n");
  assert.equal(edits.length, 1);
  assert.equal(edits[0]?.newText, "fun main: int = 0\n");
  assert.deepEqual(formatDocument("fun main: int = 0\n"), []);
});

test("import organization sorts and deduplicates the leading import block", () => {
  const text = 'import "z.ab"\nimport "a.ab"\nimport "z.ab"\n\nfun main: int = 0\n';
  const edit = organizeImports(text);
  assert.equal(edit?.newText, 'import "a.ab"\nimport "z.ab"');
});

test("organizing imports preserves surrounding lines and line endings", () => {
  for (const eol of ["\n", "\r\n"]) {
    for (const before of [[], [""], ["", "", ""], ["// Header"], ["", "// Header", ""]]) {
      for (const after of [[], ["", "fun main {}"], ["", "fun main {}", ""]]) {
        const text = [...before, 'import "z.ab"', 'import "a.ab"', 'import "z.ab"', ...after].join(eol);
        const edit = organizeImports(text);
        assert.ok(edit);
        const document = TextDocument.create("file:///main.ab", "abla", 1, text);
        const result = TextDocument.applyEdits(document, [edit]);
        assert.equal(result, [...before, 'import "a.ab"', 'import "z.ab"', ...after].join(eol));
        assert.equal(organizeImports(result), undefined);
      }
    }
  }
});

test("a signature leaves out the comments inside the declaration, and not a string that looks like one", () => {
  const text = [
    "class Map<K, V>(",
    "    /** The number of entries. */",
    "    val size: int, // how many",
    "    val label: string = \"a // b /* c */\"",
    ") {",
    "    fun get(key: K): V?",
    "}",
  ].join("\n");
  const analysis = { uri: "file:///x.ab", text, version: 1, authority: "compiler", symbols: [], occurrences: [], diagnostics: [] } as unknown as DocumentAnalysis;
  const symbol = { id: "m", name: "Map", kind: "class", uri: "file:///x.ab", range: { start: 0, end: text.length }, selectionRange: { start: 6, end: 9 }, detail: "class", topLevel: true } as AblaSymbol;
  assert.equal(symbolSignature(analysis, symbol), 'class Map<K, V>( val size: int, val label: string = "a // b /* c */" )');
  const exact = 'fun render(\n    label: string = "```"\n): string';
  assert.equal(symbolSignature(analysis, { ...symbol, signature: exact }), exact);
  assert.equal(signatureMarkdown(exact), '````abla\n'+exact+'\n````');
});

test("type hints: an unannotated local, loop variable or lambda parameter gets the type of its first typed use", () => {
  const text = "fun main {\n val n = 3\n val s: string = \"x\"\n for (i in 0 until n) { n + i }\n val f = { a -> a }\n}";
  const at = (needle: string, skip = 0): { start: number; end: number } => {
    const start = text.indexOf(needle) + skip;
    return { start, end: start + 1 };
  };
  const symbol = (id: string, name: string, detail: string, range: { start: number; end: number }): AblaSymbol => ({
    id, name, detail, kind: detail === "lambda.parameter" ? "parameter" : "value", uri: "file:///t.ab", range, selectionRange: range, topLevel: false,
  });
  const analysis: DocumentAnalysis = {
    authority: "compiler", uri: "file:///t.ab", version: 1, text, diagnostics: [],
    symbols: [
      symbol("n", "n", "local.val", at("val n", 4)),
      symbol("s", "s", "local.val", at("val s", 4)),
      symbol("i", "i", "for", at("(i in", 1)),
      symbol("a", "a", "lambda.parameter", at("{ a ->", 2)),
      symbol("f", "f", "local.val", at("val f", 4)),
    ],
    occurrences: [
      { name: "n", range: at("until n", 6), declarationId: "n" },
      { name: "n", range: at("n + i", 0), declarationId: "n", type: "i64" },
      { name: "i", range: at("+ i", 2), declarationId: "i", type: "i64" },
      { name: "a", range: at("a }", 0), declarationId: "a", type: "string" },
      { name: "s", range: at("s:", 0), declarationId: "s", type: "string" },
    ],
  };
  const hints = inferredTypeHints(analysis, 0, text.length);
  assert.deepEqual(hints.map((hint) => [text.slice(0, hint.offset).split("\n").pop(), hint.label]), [
    [" val n", ": int"],
    [" for (i", ": int"],
    [" val f = { a", ": string"],
  ]);
  assert.deepEqual(inferredTypeHints(analysis, 0, 5), []);
});

test("signature help follows named arguments before the call is closed", () => {
  const labels = ["quantity: int", "unit: int = 5", "shipping: int = 0"];
  for (const [text, expected] of [
    ["price(2, shipping = ", 2],
    ["price(shipping = fee(4, 1), quantity = 2", 0],
    ["price(2, shipping = 3, unit = ", 1],
    ["price(2, 7", undefined],
    ["price(2, shipping == 3", undefined],
  ] as const) {
    assert.equal(namedArgumentIndex(text, 5, text.length, labels), expected, text);
    assert.deepEqual(callArgumentOffsets(text, 5), [], "other callers still need the closing parenthesis");
  }
});

test("signature help follows a named argument to its parameter", () => {
  const labels = ["name: string", "count: int", "verbose: bool"];
  const text = 'render("a", verbose = true, count: 2)';
  const end = text.indexOf("(");
  assert.equal(namedArgumentIndex(text, end, text.indexOf("true"), labels), 2);
  assert.equal(namedArgumentIndex(text, end, text.indexOf("2"), labels), 1);
  assert.equal(namedArgumentIndex(text, end, text.indexOf('"a"') + 2, labels), undefined);
  assert.equal(namedArgumentIndex('render(x == 1', 6, 13, labels), undefined);
  assert.equal(namedArgumentIndex("render(other = 1", 6, 16, labels), undefined);
});

test("renaming a file rewrites the imports of its importers and its own relative imports", () => {
  const importer = { uri: "file:///p/main.ab", text: 'import "lib.ab"\nimport "util/helper.ab" as h\nimport "abla/json"\nfun main {}\n' };
  const lib = { uri: "file:///p/lib.ab", text: 'import "util/helper.ab"\n' };
  const edits = importRenameEdits([importer, lib], [{ oldUri: "file:///p/lib.ab", newUri: "file:///p/core/lib2.ab" }]);
  assert.deepEqual(edits.get(importer.uri)?.map((edit) => edit.newText), ["core/lib2.ab"]);
  assert.deepEqual(edits.get(lib.uri)?.map((edit) => edit.newText), ["../util/helper.ab"], "a moved file's own relative imports keep their targets");
  // A folder rename moves everything under it.
  const folder = importRenameEdits([importer], [{ oldUri: "file:///p/util", newUri: "file:///p/tools" }]);
  assert.deepEqual(folder.get(importer.uri)?.map((edit) => edit.newText), ["tools/helper.ab"]);
  // Nothing to change: no edits.
  assert.equal(importRenameEdits([importer], [{ oldUri: "file:///p/other.ab", newUri: "file:///p/other2.ab" }]).size, 0);
});

test("test programs are recognised by their abla/test import or their file name", () => {
  assert.equal(isTestProgram("file:///p/math.ab", 'import "abla/test"\nfun main: int = testsPassed()\n'), true);
  assert.equal(isTestProgram("file:///p/math_test.ab", "fun main: int = 0\n"), true);
  assert.equal(isTestProgram("file:///p/app.ab", 'import "abla/io"\nfun main {}\n'), false);
  assert.equal(isTestProgram("file:///p/app.ab", '// import "abla/test"\nfun main {}\n'), false);
});

test("types are shown as the program writes them", () => {
  assert.equal(shownType("i64"), "int");
  assert.equal(shownType("nullable:Button"), "Button?");
  assert.equal(shownType("array:Point"), "array<Point>");
  assert.equal(shownType("map:string:i64"), "Map<string, int>");
  assert.equal(shownType("Pair__abla_generic_i64_sstring"), "Pair<int, string>");
  assert.equal(shownType("array:Box__abla_generic_i64"), "array<Box<int>>");
  assert.equal(shownType("Box__abla_generic_array_cBox_u_uabla_ugeneric_ui64"), "Box<array<Box<int>>>");
  assert.equal(shownType("nullable:function:(i64,string)->bool"), "((int, string) -> bool)?");
  assert.equal(shownType("shared:Node"), "Shared<Node>");
  assert.equal(shownType("Point"), "Point");
  assert.equal(shownType("what is this"), "what is this");
});

test("the compiler's generated helpers are no symbols of the program", () => {
  const symbol = (id: string, name: string, containerId?: string, kind: AblaSymbol["kind"] = "function"): AblaSymbol => ({
    id, name, kind, uri: "file:///a.ab", range: { start: 0, end: 1 }, selectionRange: { start: 0, end: 1 }, detail: "", topLevel: containerId === undefined,
    ...(containerId === undefined ? {} : { containerId }),
  });
  const all = [symbol("e", "Button", undefined, "type"), symbol("c1", "Sm", "e", "property"), symbol("h", "__abla_enum_from_Button"), symbol("p", "raw", "h", "parameter"), symbol("m", "main")];
  assert.deepEqual(hideGeneratedSymbols(all).map((entry) => entry.name), ["Button", "Sm", "main"]);
  const clean = all.slice(0, 2);
  assert.equal(hideGeneratedSymbols(clean), clean);
  assert.deepEqual(enumCaseSymbols(all, "Button").map((entry) => entry.name), ["Sm"]);
  assert.deepEqual(enumCaseSymbols(all, "main"), []);
  assert.deepEqual(enumCaseSymbols([symbol("a", "Meters", undefined, "type")], "Meters"), []);
  assert.deepEqual(enumCaseSymbols(all, "Nope"), []);
});

test("an enum has fromValue after its name and value after one of its values", () => {
  const symbol = (id: string, name: string, kind: AblaSymbol["kind"], detail: string, containerId?: string): AblaSymbol => ({
    id, name, kind, detail, uri: "file:///a.ab", range: { start: 0, end: 1 }, selectionRange: { start: 0, end: 1 }, topLevel: containerId === undefined,
    ...(containerId === undefined ? {} : { containerId }),
  });
  const all = [symbol("e", "Button", "type", "type i32"), symbol("c", "Sm", "property", "Button", "e"), symbol("m", "Meters", "type", "type int")];
  assert.deepEqual(enumMembers(all, { name: "Button" }).map((member) => member.signature), ["fun fromValue(value: int): Button?"]);
  assert.deepEqual(enumMembers(all, { name: "b", type: "Button" }).map((member) => member.signature), ["val value: i32"]);
  assert.deepEqual(enumMembers(all, { name: "b", type: "nullable:Button" }).map((member) => member.label), ["value"]);
  assert.deepEqual(enumMembers(all, { name: "Meters" }), [], "a type alias has no variants");
  assert.deepEqual(enumMembers(all, { name: "x", type: "i64" }), []);
});

test("an is arm is recognised, with the text of its when subject", () => {
  const text = "fun f(r: Result<int>): int = when (r) {\n    is Ok<int> -> 1\n    is \n}\n";
  const at = text.indexOf("is \n") + 3;
  assert.deepEqual(isArmContext(text, at), { subject: "r", subjectEnd: text.indexOf(") {") });
  assert.deepEqual(isArmContext(text, text.indexOf("is Ok<int>") + 3 + 2)?.subject, "r");
  assert.equal(isArmContext(text, text.indexOf("fun") + 3), undefined);
  assert.equal(isArmContext("val x = this is Foo", 18), undefined, "an is outside a when body");
});

test("the classes that conform to a subject are the is arms for it", () => {
  const symbol = (name: string, signature: string): AblaSymbol => ({
    id: name, name, kind: "class", uri: "file:///a.ab", range: { start: 0, end: 1 }, selectionRange: { start: 0, end: 1 }, detail: "class", signature, topLevel: true,
  });
  const all = [symbol("Ok", "class Ok<T>(val value: T): Result<T>"), symbol("Err", "class Err<T>(val error: Failure): Result<T>"), symbol("Circle", "class Circle(val r: int) : Shape, Named"),
    symbol("Other", "class Other(val n: int)")];
  assert.deepEqual(conformingArms(all, "Result__abla_generic_i64").map((arm) => arm.label), ["Ok<int>", "Err<int>"]);
  assert.deepEqual(conformingArms(all, "nullable:Shape").map((arm) => arm.label), ["Circle"]);
  assert.deepEqual(conformingArms(all, "Nope"), []);
});

test("an outline holds declarations and their members, not a body's bindings", () => {
  const symbol = (id: string, name: string, kind: AblaSymbol["kind"], detail: string, containerId?: string): AblaSymbol => ({
    id, name, kind, detail, uri: "file:///a.ab", range: { start: 0, end: 1 }, selectionRange: { start: 0, end: 1 }, topLevel: containerId === undefined,
    ...(containerId === undefined ? {} : { containerId }),
  });
  const all = [symbol("e", "Button", "type", "type int"), symbol("c", "Sm", "property", "Button", "e"), symbol("f", "main", "function", "fun"), symbol("p", "args", "parameter", "array<string>", "f"),
    symbol("l", "total", "variable", "local.var", "f"), symbol("i", "i", "variable", "for", "f"), symbol("k", "Point", "class", "class"), symbol("x", "x", "property", "int", "k"), symbol("m", "area", "function", "fun", "k")];
  const outline = outlineSymbols(all);
  assert.deepEqual(outline.map((node) => node.symbol.name), ["Button", "main", "Point"]);
  assert.deepEqual(outline.map((node) => node.children.map((child) => child.symbol.name)), [["Sm"], [], ["x", "area"]]);
});

test("a binding is shown with the type of its first typed use", () => {
  const binding: AblaSymbol = { id: "b", name: "total", kind: "variable", detail: "local.var", uri: "file:///a.ab", range: { start: 0, end: 1 }, selectionRange: { start: 0, end: 1 }, topLevel: false };
  assert.equal(isLocalBinding(binding), true);
  assert.equal(isLocalBinding({ ...binding, detail: "fun" }), false);
  assert.equal(localSignature(binding, "var total", "i64"), "var total: int");
  assert.equal(localSignature({ ...binding, detail: "for", name: "p" }, "p", "Point"), "val p: Point");
  assert.equal(localSignature({ ...binding, detail: "lambda.parameter", name: "x" }, "x", undefined), "x");
  assert.equal(localSignature({ ...binding, detail: "local.val" }, "val total: string", "i64"), "val total: string", "a written type stays");
  const analysis = { occurrences: [{ name: "total", range: { start: 0, end: 5 }, declarationId: "b" }, { name: "total", range: { start: 9, end: 14 }, declarationId: "b", type: "i64" }] } as unknown as DocumentAnalysis;
  assert.equal(bindingType(analysis, "b"), "i64");
  assert.equal(bindingType(analysis, "none"), undefined);
});

test("an import of one file of a directory with an index is offered through the index", () => {
  const indexes = new Map([["/p/src/render/index.ab", "export import \"mesh.ab\"\nexport import \"./texture.ab\" // the textures\n"]]);
  const read = (file: string): string | undefined => indexes.get(file);
  assert.deepEqual(indexImportEdit("import \"./render/mesh.ab\"\n", "/p/src/game.ab", read), { path: "./render/index.ab", newText: "import \"./render/index.ab\"\n" });
  assert.deepEqual(indexImportEdit("\nimport \"../render/texture.ab\"\n", "/p/src/ui/panel.ab", read), { path: "../render/index.ab", newText: "\nimport \"../render/index.ab\"\n" });
  assert.equal(indexImportEdit("import \"./render/camera.ab\"\n", "/p/src/game.ab", read), undefined, "a file the index does not list");
  assert.equal(indexImportEdit("import \"./mesh.ab\"\n", "/p/src/render/other.ab", read), undefined, "a sibling imports the file itself");
  assert.equal(indexImportEdit("import \"abla/text\"\n", "/p/src/game.ab", read), undefined, "a library module");
  assert.equal(indexImportEdit("import \"./other/mesh.ab\"\n", "/p/src/game.ab", read), undefined, "a directory with no index");
});

test("signature context enters interpolation but does not count its commas in the outer call", () => {
  const text = 'line("literal fake(, ${format("a,b", "${nested(1, 2)}", 3)}", 4)';
  assert.equal(callContext(text, text.indexOf("fake(") + 5)?.name, "line");
  for (const [needle, name, activeParameter] of [["2)", "nested", 1], ["3)", "format", 2], ["4)", "line", 1]] as const) {
    assert.deepEqual(callContext(text, text.indexOf(needle)), { name, nameOffset: text.indexOf(name), activeParameter });
  }
  const raw = 'line("""${fake(';
  assert.equal(callContext(raw, raw.length), undefined);
  const bytes = "line(\"${format('}', ";
  assert.equal(callContext(bytes, bytes.length)?.activeParameter, 1);
  const escaped = 'line("\\${fake(';
  assert.equal(callContext(escaped, escaped.length)?.name, "line");
});
