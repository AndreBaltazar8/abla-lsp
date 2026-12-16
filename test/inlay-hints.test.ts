import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type { SignatureHelp } from "vscode-languageserver/node";
import { CompilerClient } from "../src/compiler-client.js";
import { connect } from "./lsp-client.js";

const compiler = process.env.ABLA_COMPILER;
const source = [
  "fun area(width: int, height: int, scale: int = 1): int = width * height * scale",
  "fun half(x: int) = x / 2",
  "fun main: int {",
  "    val width = 3",
  "    val a = area(width, 4)",
  "    val b = area(2, 5, scale = 3)",
  "    val c = area(height = 2, width = 5)",
  "    val f = half(8)",
  "    a + b + c + f",
  "}",
  "",
].join("\n");

test("real compiler: parameter hints skip named arguments and same-named variables, and an inferred result type is shown", {
  skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
  timeout: 90_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-inlay-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "main.ab");
  await fs.writeFile(file, source);
  const uri = pathToFileURL(file).href;
  const client = await connect(context, root, uri, source);
  const request = (): Promise<unknown> => client.request("textDocument/inlayHint", {
    textDocument: { uri },
    range: { start: { line: 0, character: 0 }, end: { line: 12, character: 0 } },
  }).then((reply) => reply.result);
  let hints: Array<{ label: string; position: { line: number; character: number } }> = [];
  for (let attempt = 0; attempt < 30 && hints.length === 0; attempt += 1) {
    hints = (await request() as typeof hints | null) ?? [];
    if (hints.length === 0) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const at = (line: number): string[] => hints.filter((hint) => hint.position.line === line).sort((left, right) => left.position.character - right.position.character).map((hint) => hint.label);
  assert.deepEqual(at(4), [": int", "height:"], "`width` is the parameter's own name; `height:` stays");
  assert.deepEqual(at(5), [": int", "width:", "height:"], "`scale = 3` is named");
  assert.deepEqual(at(6), [": int"], "named arguments in any order get none");
  assert.deepEqual(at(1), [": int"], "the result type of `half`");
  assert.deepEqual(at(7), [": int", "x:"]);
});

test("real compiler: leading comments preserve named signatures and positional hint locations", {
  skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
  timeout: 90_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-comments-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "main.ab");
  const lines = [
    "fun price(quantity: int, unit: int = 5, shipping: int = 0): int = quantity * unit + shipping",
    "fun main {",
    "    price(2, /* delivery */ shipping = 3)",
    "    price(2, /* delivery /* nested */ cost */ shipping = 3)",
    "    price(2, // delivery",
    "        shipping = 3)",
    "    price(2, /* unit price */ 7)",
    "}", "",
  ] as const;
  const text = lines.join("\n");
  await fs.writeFile(file, text);
  const uri = pathToFileURL(file).href;
  const client = await connect(context, root, uri, text);
  const textDocument = { uri };
  for (let attempt = 0; attempt < 20; attempt++) {
    const reply = await client.request("textDocument/inlayHint", {
      textDocument, range: { start: { line: 0, character: 0 }, end: { line: lines.length - 1, character: 0 } },
    });
    const hints = reply.result as Array<{ label: string; position: { line: number; character: number } }> | null;
    if (hints?.some(h => h.label === "quantity:")) {
      assert.deepEqual(hints.filter(h => h.label === "unit:").map(h => h.position),
        [{ line: 6, character: lines[6].indexOf("7") }]);
      for (const line of [2, 3, 5] as const) {
        const position = { line, character: lines[line].indexOf("3") };
        const help = (await client.request("textDocument/signatureHelp", { textDocument, position })).result as SignatureHelp;
        assert.equal(help.activeParameter, 2, lines[line]);
        assert.equal(help.signatures[0]?.activeParameter, 2, lines[line]);
      }
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  assert.fail("no compiler-backed argument hints");
});

test("real compiler: signature help follows a reordered label before the call is closed", {
  skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
  timeout: 90_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-label-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "main.ab");
  const call = "    price(2, shipping = ";
  const text = [
    "fun price(quantity: int, unit: int = 5, shipping: int = 0): int = quantity * unit + shipping",
    "fun main {", call, "}", "",
  ].join("\n");
  await fs.writeFile(file, text);
  const uri = pathToFileURL(file).href;
  const client = await connect(context, root, uri, text);
  for (let attempt = 0; attempt < 20; attempt++) {
    const reply = await client.request("textDocument/signatureHelp", {
      textDocument: { uri }, position: { line: 2, character: call.length },
    });
    const help = reply.result as SignatureHelp | null;
    const signature = help?.signatures[0];
    if (signature?.parameters?.length === 3) {
      assert.match(String(signature.parameters[2]?.label), /^shipping\b/);
      assert.equal(help?.activeParameter, 2);
      assert.equal(signature.activeParameter, 2);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  assert.fail("no compiler-backed price signature");
});

test("real compiler: generic signature help requires a known generic declaration", {
  skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
  timeout: 90_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-generic-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "main.ab");
  const cases = [
    ["choose(1, |2)", "choose", 1],
    ["choose<int>(1, |2)", "choose", 1],
    ["choose<array<int>>([1], |[2])", "choose", 1],
    ["choose<int>(right = |2, left = 1)", "choose", 1],
    ["Box<int>(1, |2)", "Box", 1],
    ["Box<array<int>>([1], |2)", "Box", 1],
    ["pair<array<int>, string>([1], |\"x\")", "pair", 1],
    ["twice(choose<int>(1, |2))", "choose", 1],
    ["val comparison = 3 > (|1 + 1)", null, null],
    ["twice<int>(|1)", null, null],
    ["caption<int>(|)", null, null],
    ["unknown<int>(|1)", null, null],
    ["hidden<int>(|1)", null, null],
    ["choose<int, int>(|1, 2)", null, null],
    ["Box<int>(1, |", "Box", 1],
    ["choose<int>(1, |", "choose", 1],
  ] as const;
  const header = [
    "fun <T> choose(left: T, right: T): T = left",
    "fun <A, B> pair(left: A, right: B): A = left",
    "fun <T> hidden(value: T): T = value",
    'fun caption(value: string = "fun <T>"): string = value',
    "class Box<T>(val item: T, val count: int)",
    "fun twice(n: int): int = n + n",
    "fun main {",
    "    val hidden = 1",
  ];
  const text = [...header, ...cases.map(([line]) => line.replace("|", "")), "}", ""].join("\n");
  await fs.writeFile(file, text);
  const uri = pathToFileURL(file).href;
  const client = await connect(context, root, uri, text);
  for (const [index, [call, name, parameter]] of cases.entries()) {
    const position = { line: header.length + index, character: call.indexOf("|") };
    const ask = async () => (await client.request("textDocument/signatureHelp", {
      textDocument: { uri }, position,
    })).result as SignatureHelp | null;
    let help = await ask();
    for (let attempt = 0; index === 0 && !help?.signatures[0]?.parameters && attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      help = await ask();
    }
    if (name === null) assert.equal(help, null, call);
    else {
      assert.ok(help?.signatures[0]?.label.includes(name), call);
      assert.equal(help?.activeParameter, parameter, call);
      assert.equal(help?.signatures[0]?.activeParameter, parameter, call);
    }
  }
});

const pairHeader = [
  "fun <A, B> pair(left: A, right: B): A = left",
  "fun price(quantity: int, unit: int = 5, shipping: int = 0): int = quantity * unit + shipping",
  "fun cost(sale: bool, large: bool, cents: int): int = cents",
  "fun main {",
];

for (const partial of [false, true]) {
  test("real compiler: generic commas preserve outer arguments " + (partial ? "while typing" : "and hints"), {
    skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
    timeout: 90_000,
  }, async (context) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-commas-"));
    context.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, "main.ab");
    const cases = (partial ? [
      ['price(pair(2, "tea"), |', 1, "unit"],
      ['price(pair<int, string>(2, "tea"), |', 1, "unit"],
    ] as const : [
      ['price(pair(2, "tea"), |7, 3)', 1, "unit"],
      ['price(pair<int, string>(2, "tea"), |7, 3)', 1, "unit"],
      ['price(pair<int, array<string>>(2, ["tea"]), |7, 3)', 1, "unit"],
      ['price(pair<int, string>(2, "tea"), shipping = 3, unit = |7)', 1, "unit"],
      ['price(pair<int, string>(2, "tea"), |7)', 1, "unit"],
      ['price(pair<int, string>(2, "tea"), 7, |3)', 2, "shipping"],
      ['price(pair<int, string>(2, |"tea"), 7, 3)', 1, "right"],
      ["cost(2 < 3, |4 > (2), 7)", 1, "large"],
      ["cost(2<3, |4>(2), 7)", 1, "large"],
    ] as const);
    const lines = [...pairHeader, ...cases.map(([call]) => call.replace("|", "")), "}", ""];
    const text = lines.join("\n");
    await fs.writeFile(file, text);
    const uri = pathToFileURL(file).href;
    const client = await connect(context, root, uri, text);
    const textDocument = { uri };
    for (const [i, [call, expected, label]] of cases.entries()) {
      const position = { line: pairHeader.length + i, character: call.indexOf("|") };
      const ask = async () => (await client.request("textDocument/signatureHelp", { textDocument, position })).result as SignatureHelp | null;
      let help = await ask();
      for (let attempt = 0; i === 0 && !help?.signatures[0]?.parameters && attempt < 20; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 300));
        help = await ask();
      }
      assert.equal(help?.activeParameter, expected, call);
      assert.equal(help?.signatures[0]?.activeParameter, expected, call);
      assert.ok(String(help?.signatures[0]?.parameters?.[expected]?.label).startsWith(label + ":"), call);
    }
    if (partial) return;
    const hints = (await client.request("textDocument/inlayHint", {
      textDocument, range: { start: { line: 0, character: 0 }, end: { line: lines.length - 1, character: 0 } },
    })).result as Array<{ label: string; position: { line: number; character: number } }>;
    for (const [i, [call]] of cases.entries()) {
      const line = pairHeader.length + i;
      const source = call.replace("|", "");
      const expected: [string, string][] = source.startsWith("cost") ? [["large:", "4"], ["cents:", "7"]]
        : source.includes("=") ? [] : source.endsWith(", 3)") ? [["unit:", "7"], ["shipping:", "3"]] : [["unit:", "7"]];
      assert.deepEqual(hints.filter(h => h.position.line === line && ["unit:", "shipping:", "large:", "cents:"].includes(h.label))
        .map(h => [h.label, h.position.character]), expected.map(([label, token]) => [label, source.indexOf(token)]), call);
    }
  });
}

test("real compiler: explicit generic inlays require a resolved call", {
  skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
  timeout: 90_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-pair-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "main.ab");
  const calls = ['pair(2, "tea")', 'pair<int, string>(2, "tea")', 'pair<int, array<string>>(2, ["tea"])'];
  const lines = [...pairHeader, ...calls, "}", ""];
  const text = lines.join("\n");
  await fs.writeFile(file, text);
  const uri = pathToFileURL(file).href;
  // Older compilers resolve only the inferred call. Check the compiler's
  // identities independently so missing server hints cannot pass as a skip.
  const probe = new CompilerClient({ executable: compiler ?? "ablac" });
  const expected: Array<[string, number, number]> = [];
  try {
    await probe.start({ workspaceRoots: [root], clientName: "pair-test", clientVersion: "0", analysisMode: "graph-v2" });
    const doc = (await probe.analyze({ roots: [file] })).documents.find(d => d.uri === uri);
    const pair = doc?.symbols.find(symbol => symbol.name === "pair");
    assert.ok(doc && pair);
    for (const [i, call] of calls.entries()) {
      const line = pairHeader.length + i;
      const start = lines.slice(0, line).join("\n").length + 1;
      const linked = doc.occurrences.some(use => use.range.start === start && use.declarationId === pair.id);
      if (i === 0) assert.ok(linked);
      if (linked) expected.push(["left:", line, call.indexOf("2")], ["right:", line, call.indexOf(", ", call.indexOf("(")) + 2]);
    }
  } finally {
    await probe.stop();
  }
  const client = await connect(context, root, uri, text);
  for (let attempt = 0; attempt < 20; attempt++) {
    const hints = (await client.request("textDocument/inlayHint", {
      textDocument: { uri }, range: { start: { line: 0, character: 0 }, end: { line: lines.length - 1, character: 0 } },
    })).result as Array<{ label: string; position: { line: number; character: number } }> | null;
    if (hints?.length) {
      assert.deepEqual(hints.map(h => [h.label, h.position.line, h.position.character]), expected);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  assert.fail("no pair hints");
});

test("real compiler: signature help lists every overload for a call being typed", {
  skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
  timeout: 90_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-overloads-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "main.ab");
  const text = [
    "fun f(x: i32): i32 = x",
    "fun f(x: u64): u64 = x",
    "fun f(x: i32, y: string): i32 = x",
    "fun main: int {",
    '    val a = f(1, "a")',
    "    val b = f(1, ",
    "    0",
    "}",
    "",
  ].join("\n");
  await fs.writeFile(file, text);
  const uri = pathToFileURL(file).href;
  const client = await connect(context, root, uri, text);
  const help = async (line: number, character: number): Promise<{ signatures: Array<{ label: string }>; activeParameter: number } | null> => {
    const reply = await client.request("textDocument/signatureHelp", { textDocument: { uri }, position: { line, character } });
    return reply.result as never;
  };
  // Typing: the text does not parse, and the compiler has no row for the call.
  let typing = await help(5, 17);
  // (Until the compiler's facts are in, the answer comes from the syntax index, which has no parameter lists to order by.)
  for (let attempt = 0; attempt < 20 && typing?.signatures[0]?.label !== "fun f(x: i32, y: string): i32"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    typing = await help(5, 17);
  }
  assert.ok(typing !== null, "an answer while the call is being typed");
  assert.equal(typing.activeParameter, 1);
  assert.deepEqual(typing.signatures.map((signature) => signature.label).sort(), [
    "fun f(x: i32): i32", "fun f(x: i32, y: string): i32", "fun f(x: u64): u64",
  ]);
  assert.equal(typing.signatures[0]?.label, "fun f(x: i32, y: string): i32", "the overloads that have a second parameter come first");
});

test("real compiler: signature help for a method, an extension and a constructor being typed", {
  skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
  timeout: 90_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-shapes-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "main.ab");
  const text = [
    "class Box(val w: int, val h: int) {",
    "    fun grow(by: int, times: int): int = w * by * times",
    "}",
    "fun String.shout(times: int, mark: string): string = this",
    "fun main: int {",
    "    val b = Box(1, 2)",
    "    val c = b.grow(3, ",
    '    val s = "a".shout(2, ',
    "    val d = Box(1, ",
    "    0",
    "}",
    "",
  ].join("\n");
  await fs.writeFile(file, text);
  const uri = pathToFileURL(file).href;
  const client = await connect(context, root, uri, text);
  const labels = async (line: number, expected: string): Promise<string[]> => {
    let found: string[] = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const reply = await client.request("textDocument/signatureHelp", {
        textDocument: { uri }, position: { line, character: (text.split("\n")[line] ?? "").length },
      });
      const result = reply.result as { signatures: Array<{ label: string }>; activeParameter: number } | null;
      found = result?.signatures.map((signature) => signature.label) ?? [];
      if (found.length === 1 && found[0] === expected && result?.activeParameter === 1) return found;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.fail(`No signature with active parameter 1 for ${expected}. Got ${JSON.stringify(found)}`);
  };
  assert.deepEqual(await labels(6, "fun grow(by: int, times: int): int"), ["fun grow(by: int, times: int): int"]);
  assert.deepEqual(await labels(7, "fun String.shout(times: int, mark: string): string"), ["fun String.shout(times: int, mark: string): string"]);
  assert.deepEqual(await labels(8, "class Box(val w: int, val h: int)"), ["class Box(val w: int, val h: int)"]);
});

test("real compiler: an uncalled function gets its inferred result hint from the declaration", {
  skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
  timeout: 90_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-return-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "main.ab");
  const text = 'fun greeting() = "hello"\nfun explicit(): string = "hello"\nfun main: int = 0\n';
  await fs.writeFile(file, text);
  const uri = pathToFileURL(file).href;
  // There is no capability flag for inferred result types on declarations. Probe the
  // compiler directly so an empty LSP response cannot turn a regression into a skip.
  const probe = new CompilerClient({ executable: compiler ?? "ablac" });
  try {
    await probe.start({ workspaceRoots: [root], clientName: "return-hint-test", clientVersion: "0", analysisMode: "graph-v2" });
    const snapshot = await probe.analyze({ roots: [file] });
    const document = snapshot.documents.find((doc) => doc.uri === uri);
    const greeting = document?.symbols.find((symbol) => symbol.name === "greeting");
    assert.ok(document && greeting, "compiler did not report the greeting declaration");
    if (greeting.detail === "fun inferred" && !document.occurrences.some((use) => use.declarationId === greeting.id && use.type)) {
      context.skip("compiler does not report the inferred result of an uncalled function");
      return;
    }
  } finally {
    await probe.stop();
  }
  const client = await connect(context, root, uri, text);
  let hints: Array<{ label: string; position: { line: number; character: number } }> = [];
  for (let attempt = 0; attempt < 30 && hints.length === 0; attempt += 1) {
    const reply = await client.request("textDocument/inlayHint", {
      textDocument: { uri },
      range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
    });
    assert.equal(reply.error, undefined);
    hints = (reply.result as typeof hints | null) ?? [];
    if (hints.length === 0) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(hints.map(({ label, position }) => ({ label, position })), [
    { label: ": string", position: { line: 0, character: "fun greeting()".length } },
  ]);
});

test("real compiler: the resolved overload comes first even at the first argument", {
  skip: compiler === undefined ? "set ABLA_COMPILER to a current compiler" : false,
  timeout: 90_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-resolved-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "main.ab");
  const text = 'fun f(x: int): int = x\nfun f(x: string): int = 0\nfun main: int = f("hello")\n';
  await fs.writeFile(file, text);
  const uri = pathToFileURL(file).href;
  const client = await connect(context, root, uri, text);
  let labels: string[] = [];
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const reply = await client.request("textDocument/signatureHelp", {
      textDocument: { uri }, position: { line: 2, character: "fun main: int = f(".length },
    });
    assert.equal(reply.error, undefined);
    const help = reply.result as { signatures: Array<{ label: string }> } | null;
    labels = help?.signatures.map((signature) => signature.label) ?? [];
    if (labels[0] === "fun f(x: string): int") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(labels, ["fun f(x: string): int", "fun f(x: int): int"]);
});
