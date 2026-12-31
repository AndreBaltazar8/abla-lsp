import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { CompilerClient } from "../src/compiler-client.js";

interface RpcMessage {
  readonly jsonrpc: "2.0";
  readonly id?: number;
  readonly method?: string;
  readonly result?: unknown;
  readonly error?: unknown;
  readonly params?: unknown;
}

class LspClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #pending = new Map<number, (message: RpcMessage) => void>();
  #buffer = Buffer.alloc(0);
  #nextId = 1;
  readonly appliedEdits: unknown[] = [];
  readonly #notificationWaiters = new Map<
    string,
    Array<{ readonly matches: (params: unknown) => boolean; readonly resolve: (params: unknown) => void }>
  >();

  /** A fake compiler's arguments go through the server's environment: initialization options may only give analyze --stdio. */
  constructor(compilerArguments?: readonly string[], environment: Readonly<Record<string, string>> = {}) {
    this.#child = spawn(process.execPath, ["dist/src/main.js", "--stdio"], {
      cwd: process.cwd(),
      env: { ...process.env, ...environment, ...(compilerArguments === undefined ? {} : { ABLA_COMPILER_ARGUMENTS: JSON.stringify(compilerArguments) }) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#child.stdout.on("data", (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      this.#drain();
    });
  }

  request(method: string, params: unknown): Promise<RpcMessage> {
    const id = this.#nextId;
    this.#nextId += 1;
    this.#send({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve) => this.#pending.set(id, resolve));
  }

  notify(method: string, params: unknown): void {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  waitForNotification(
    method: string,
    matches: (params: unknown) => boolean,
    timeoutMs = 2_000,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const waiter = { matches, resolve };
      const existing = this.#notificationWaiters.get(method) ?? [];
      existing.push(waiter);
      this.#notificationWaiters.set(method, existing);
      setTimeout(() => {
        const pending = this.#notificationWaiters.get(method) ?? [];
        const index = pending.indexOf(waiter);
        if (index >= 0) {
          pending.splice(index, 1);
          reject(new Error(`timed out waiting for ${method}`));
        }
      }, timeoutMs).unref();
    });
  }

  async stop(): Promise<void> {
    // A server that already exited answers nothing: waiting on it would hang the test file.
    if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => this.#child.once("exit", () => resolve()));
    await Promise.race([this.request("shutdown", null), exited]);
    if (this.#child.exitCode === null && this.#child.signalCode === null) this.notify("exit", null);
    await exited;
  }

  #send(message: RpcMessage): void {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.#child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.#child.stdin.write(body);
  }

  #drain(): void {
    while (true) {
      const headerEnd = this.#buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = this.#buffer.subarray(0, headerEnd).toString("ascii");
      const match = /Content-Length: (\d+)/i.exec(header);
      assert.notEqual(match, null);
      const length = Number(match?.[1]);
      const bodyBegin = headerEnd + 4;
      if (this.#buffer.length < bodyBegin + length) return;
      const message = JSON.parse(
        this.#buffer.subarray(bodyBegin, bodyBegin + length).toString("utf8"),
      ) as RpcMessage;
      this.#buffer = this.#buffer.subarray(bodyBegin + length);
      if (message.id !== undefined && message.method === "workspace/applyEdit") {
        this.appliedEdits.push(message.params);
        this.#send({ jsonrpc: "2.0", id: message.id, result: { applied: true } });
      } else if (message.id !== undefined && message.method !== undefined) {
        // Another request from the server (a window/showMessageRequest, a progress token): answered as an editor would, and also
        // offered to the notification waiters by its method.
        this.#send({ jsonrpc: "2.0", id: message.id, result: null });
        const waiters = this.#notificationWaiters.get(message.method) ?? [];
        const matched = waiters.find((waiter) => waiter.matches(message.params));
        if (matched !== undefined) {
          waiters.splice(waiters.indexOf(matched), 1);
          matched.resolve(message.params);
        }
      } else if (message.id !== undefined) {
        const resolve = this.#pending.get(message.id);
        if (resolve !== undefined) {
          this.#pending.delete(message.id);
          resolve(message);
        }
      } else if (message.method !== undefined) {
        const waiters = this.#notificationWaiters.get(message.method) ?? [];
        const matched = waiters.find((waiter) => waiter.matches(message.params));
        if (matched !== undefined) {
          waiters.splice(waiters.indexOf(matched), 1);
          matched.resolve(message.params);
        }
      }
    }
  }
}

interface ProtocolWorkspaceEdit {
  readonly changes?: Record<string, Array<{ readonly newText: string }>>;
  readonly documentChanges?: Array<
    | { readonly kind: "create"; readonly uri: string }
    | {
        readonly textDocument: { readonly uri: string };
        readonly edits: Array<{ readonly newText: string }>;
      }
  >;
}

function editText(edit: ProtocolWorkspaceEdit): string {
  const changes = Object.values(edit.changes ?? {}).flatMap((edits) =>
    edits.map((candidate) => candidate.newText));
  const documentChanges = (edit.documentChanges ?? []).flatMap((change) =>
    "textDocument" in change ? change.edits.map((candidate) => candidate.newText) : []);
  return [...changes, ...documentChanges].join("\n");
}

function sourcePosition(text: string, needle: string, from = 0): { line: number; character: number } {
  const offset = text.indexOf(needle, from);
  assert.notEqual(offset, -1, `missing source text: ${needle}`);
  const prefix = text.slice(0, offset);
  const lines = prefix.split("\n");
  return { line: lines.length - 1, character: lines.at(-1)?.length ?? 0 };
}

function sourceRange(text: string, needle: string, from = 0) {
  const start = sourcePosition(text, needle, from);
  return {
    start,
    end: { line: start.line, character: start.character + needle.length },
  };
}

test("completion distinguishes comments and literal text from interpolated code", async (t) => {
  const client = new LspClient();
  t.after(() => client.stop());
  await client.request("initialize", {
    processId: process.pid, rootUri: null, capabilities: {},
    initializationOptions: { compiler: { enabled: false } },
  });
  client.notify("initialized", {});
  const uri = "file:///workspace/strings.ab";
  const prefix = "fun greeting(): string = \"hello\"\n";
  client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "abla", version: 1, text: prefix } });
  let version = 1;
  let previous = "";
  const complete = async (tail: string) => {
    const start = { line: 1, character: 0 };
    const position = { line: 1, character: tail.length };
    client.notify("textDocument/didChange", {
      textDocument: { uri, version: ++version },
      contentChanges: [{ range: { start, end: { ...start, character: previous.length } }, text: tail }],
    });
    previous = tail;
    const reply = await client.request("textDocument/completion", { textDocument: { uri }, position });
    assert.equal(reply.error, undefined);
    return (reply.result as { label: string }[]).map(item => item.label);
  };
  for (const tail of ['// gree', '/* gree', '"gree', '"""gree', '"\\$gree', '"${foo("gree', '"${ // gree']) {
    assert.deepEqual(await complete(tail), [], tail);
  }
  for (const tail of ['gree', '/* */ gree', '"${gree', '"$gree', '"${foo("x", gree']) {
    assert.ok((await complete(tail)).includes("greeting"), tail);
  }
});

test("stdio server initializes and serves symbols and rename", async () => {
  const client = new LspClient();
  const initialize = await client.request("initialize", {
    processId: process.pid,
    rootUri: null,
    capabilities: {},
    initializationOptions: { compiler: { enabled: false } },
  });
  const initialization = initialize.result as {
    capabilities: {
      renameProvider: unknown;
      documentSymbolProvider: unknown;
      completionProvider: unknown;
      semanticTokensProvider: unknown;
      callHierarchyProvider: unknown;
      declarationProvider: unknown;
      typeDefinitionProvider: unknown;
      documentHighlightProvider: unknown;
    };
    serverInfo: { name: string };
  };
  assert.equal(initialization.serverInfo.name, "abla-lsp");
  assert.equal(initialization.capabilities.documentSymbolProvider, true);
  assert.deepEqual(initialization.capabilities.renameProvider, { prepareProvider: true });
  assert.notEqual(initialization.capabilities.completionProvider, undefined);
  assert.notEqual(initialization.capabilities.semanticTokensProvider, undefined);
  assert.equal(initialization.capabilities.callHierarchyProvider, true);
  assert.equal(initialization.capabilities.declarationProvider, true);
  assert.equal(initialization.capabilities.typeDefinitionProvider, true);
  assert.equal(initialization.capabilities.documentHighlightProvider, true);
  client.notify("initialized", {});

  const uri = "file:///workspace/main.ab";
  client.notify("textDocument/didOpen", {
    textDocument: {
      uri,
      languageId: "abla",
      version: 1,
      text: "fun answer(): int = 42\nfun main: int = answer()\n",
    },
  });
  const symbols = await client.request("textDocument/documentSymbol", {
    textDocument: { uri },
  });
  assert.deepEqual(
    (symbols.result as Array<{ name: string }>).map((symbol) => symbol.name),
    ["answer", "main"],
  );

  const completion = await client.request("textDocument/completion", {
    textDocument: { uri },
    position: { line: 1, character: 4 },
  });
  assert.ok(
    (completion.result as Array<{ label: string }>).some((item) => item.label === "answer"),
  );

  const signature = await client.request("textDocument/signatureHelp", {
    textDocument: { uri },
    position: { line: 1, character: 23 },
  });
  assert.match(
    (signature.result as { signatures: Array<{ label: string }> }).signatures[0]?.label ?? "",
    /answer/,
  );

  const semanticTokens = await client.request("textDocument/semanticTokens/full", {
    textDocument: { uri },
  });
  assert.ok((semanticTokens.result as { data: number[] }).data.length >= 10);

  const declaration = await client.request("textDocument/declaration", {
    textDocument: { uri },
    position: { line: 1, character: 18 },
  });
  assert.deepEqual(
    (declaration.result as Array<{ range: { start: { line: number } } }>)[0]?.range.start.line,
    0,
  );

  const references = await client.request("textDocument/references", {
    textDocument: { uri },
    position: { line: 1, character: 18 },
    context: { includeDeclaration: false },
  });
  assert.equal((references.result as unknown[]).length, 1);

  const highlights = await client.request("textDocument/documentHighlight", {
    textDocument: { uri },
    position: { line: 1, character: 18 },
  });
  assert.equal((highlights.result as unknown[]).length, 2);

  const formatted = await client.request("textDocument/formatting", {
    textDocument: { uri },
    options: { tabSize: 4, insertSpaces: true },
  });
  assert.deepEqual(formatted.result, []);

  const rename = await client.request("textDocument/rename", {
    textDocument: { uri },
    position: { line: 1, character: 17 },
    newName: "result",
  });
  const edit = rename.result as {
    changes: Record<string, Array<{ newText: string }>>;
  };
  assert.equal(edit.changes[uri]?.length, 2);
  assert.ok(edit.changes[uri]?.every((change) => change.newText === "result"));
  await client.stop();
});

// A diagnostic's second places (analyze `related`): relatedInformation for a client that shows it, in the document's UTF-16
// positions; the notes under the message for one that doesn't. A place in a document the answer has no text for is left out.
for (const shows of [true, false]) test(`compiler related places: ${shows ? "relatedInformation" : "notes in the message"}`, async (context) => {
  const client = new LspClient([path.resolve("test/fixtures/fake-ablac.mjs")]);
  context.after(async () => client.stop().catch(() => undefined));
  await client.request("initialize", {
    processId: process.pid,
    rootUri: null,
    capabilities: shows ? { textDocument: { publishDiagnostics: { relatedInformation: true } } } : {},
    initializationOptions: { compiler: { enabled: true, path: process.execPath } },
  });
  client.notify("initialized", {});
  const uri = "file:///workspace/twice.ab";
  type Published = { uri: string; diagnostics: Array<{ code?: string; message: string; range: unknown;
    relatedInformation?: Array<{ location: { uri: string; range: unknown }; message: string }> }> };
  const waiting = client.waitForNotification("textDocument/publishDiagnostics", (params) =>
    (params as Published).uri === uri && (params as Published).diagnostics.some((diagnostic) => diagnostic.message.includes("symbol.duplicate")));
  const source = "// café 😀\nfun twice(): int = 1\nfun twice(): int = 2\nfun main: int = twice()\n";
  client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "abla", version: 1, text: source } });
  const published = await waiting as Published;
  const duplicate = published.diagnostics.find((diagnostic) => diagnostic.message.includes("symbol.duplicate"));
  assert.deepEqual(duplicate?.range, { start: { line: 2, character: 0 }, end: { line: 2, character: 9 } });
  if (shows) {
    assert.deepEqual(duplicate?.relatedInformation, [{
      location: { uri, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 9 } } },
      message: "`twice` is first declared here",
    }]);
    assert.equal(duplicate?.message, "error[E_SEMANTIC]: symbol.duplicate:twice");
  } else {
    assert.equal(duplicate?.relatedInformation, undefined);
    assert.equal(duplicate?.message, "error[E_SEMANTIC]: symbol.duplicate:twice\nnote: `twice` is first declared here (twice.ab:2:1)");
  }
});

test("compiler snapshots drive type definitions", async (context) => {
  const client = new LspClient([path.resolve("test/fixtures/fake-ablac.mjs")]);
  context.after(async () => client.stop().catch(() => undefined));
  await client.request("initialize", {
    processId: process.pid,
    rootUri: null,
    capabilities: { workspace: { workspaceEdit: { documentChanges: true, changeAnnotationSupport: { groupsOnLabel: true } } } },
    initializationOptions: {
      compiler: {
        enabled: true,
        path: process.execPath,
        unusedLocals: true,
        unusedParameters: true,
        unusedDeclarations: true,
      },
    },
  });
  client.notify("initialized", {});
  const uri = "file:///workspace/types.ab";
  const compilerDiagnostics = client.waitForNotification(
    "textDocument/publishDiagnostics",
    (params) =>
      (params as { diagnostics?: Array<{ source?: string }> }).diagnostics?.[0]?.source === "ablac",
  );
  client.notify("textDocument/didOpen", {
    textDocument: {
      uri,
      languageId: "abla",
      version: 3,
      text: [
        "class Widget {}",
        "fun make(): Widget = Widget()",
        "fun build(name: string, count: int): int = count",
        'fun main: int = build("x", 2)',
        "fun show(widget: Widget): int = widget.",
        'fun typo: int = buidl("x", 2)',
        "val unused = usesIo",
        "import \"abla/unused\"",
        "val dead = 1",
        "fun area(ignored: int): int = 1",
        "fun neverCalled(): int = 2",
        "",
      ].join("\n"),
    },
  });
  const published = await compilerDiagnostics as {
    diagnostics: Array<{
      range: { start: { line: number; character: number }; end: { line: number; character: number } };
      code: string;
      message: string;
      source: string;
      severity: number;
    }>;
  };
  const typeDefinition = await client.request("textDocument/typeDefinition", {
    textDocument: { uri },
    position: { line: 1, character: 5 },
  });
  const locations = typeDefinition.result as Array<{
    range: { start: { line: number; character: number } };
  }>;
  assert.deepEqual(locations[0]?.range.start, { line: 0, character: 6 });

  const inlayHints = await client.request("textDocument/inlayHint", {
    textDocument: { uri },
    range: {
      start: { line: 0, character: 0 },
      end: { line: 5, character: 0 },
    },
  });
  assert.deepEqual(
    (inlayHints.result as Array<{ label: string }>).map((hint) => hint.label),
    ["name:", "count:"],
  );

  const memberCompletion = await client.request("textDocument/completion", {
    textDocument: { uri },
    position: { line: 4, character: 39 },
  });
  assert.deepEqual(
    (memberCompletion.result as Array<{ label: string }>).map((item) => item.label),
    ["render"],
  );

  const quickFixes = await client.request("textDocument/codeAction", {
    textDocument: { uri },
    range: published.diagnostics[0]?.range,
    context: { diagnostics: published.diagnostics, only: ["quickfix"] },
  });
  assert.equal(quickFixes.error, undefined, JSON.stringify(quickFixes.error));
  const fixes = quickFixes.result as Array<{
    edit: { changes?: Record<string, Array<{ newText: string }>> };
  }>;
  assert.ok(fixes.some((action) => action.edit.changes?.[uri]?.[0]?.newText === "build"));
  // The compiler's own fix arrives as edits in the diagnostic's data and becomes an action with the compiler's title and edit;
  // its help lines are under the message.
  const warned = published.diagnostics.find((diagnostic) => diagnostic.code === "W_UNUSED_IMPORT") as { severity: number; tags?: number[] } | undefined;
  assert.equal(warned?.severity, 2, "a warning");
  assert.deepEqual(warned?.tags, [1], "greyed out");
  assert.ok(fixes.some((action) => (action as { title?: string }).title === "Remove unused import"));
  assert.ok(fixes.some((action) => (action as { title?: string }).title === "Rename `dead` to `_dead`"), "the unused local's rename");
  assert.ok(fixes.some((action) => (action as { title?: string }).title === "Rename `ignored` to `_ignored`"), "the unused parameter's rename");
  const titled = (title: string) => fixes.find((action) => (action as { title?: string }).title === title) as { edit: { changes?: Record<string, Array<{ range: unknown; newText: string }>>; documentChanges?: Array<{ edits: Array<{ newText: string; annotationId?: string }> }>; changeAnnotations?: Record<string, { needsConfirmation?: boolean }> } } | undefined;
  assert.ok(titled("Remove unused `dead`"), "the unused local's removal");
  assert.ok(titled("Delete unused `neverCalled`"), "the unused declaration's removal");
  assert.ok(titled("Remove unused parameter `ignored` and its arguments"), "the unused parameter's removal, calls included");
  assert.equal(titled("Delete unused `neverCalled`")?.edit.changes, undefined, "the removal is a documentChanges edit with an annotation");
  const preview = titled("Delete unused `neverCalled`")?.edit;
  assert.ok(preview?.documentChanges?.[0]?.edits.every((edit) => edit.newText === "" && edit.annotationId !== undefined));
  assert.equal(Object.values(preview?.changeAnnotations ?? {})[0]?.needsConfirmation, true, "the client shows it for review");
  const unusedDeclaration = published.diagnostics.find((diagnostic) => diagnostic.code === "W_UNUSED_DECLARATION") as { severity: number; tags?: number[] } | undefined;
  assert.equal(unusedDeclaration?.severity, 2, "a warning");
  assert.deepEqual(unusedDeclaration?.tags, [1], "greyed out");
  const missingImport = published.diagnostics.find((diagnostic) => diagnostic.message.endsWith("detail: call.target:usesIo"));
  assert.equal(missingImport?.message, "No function or class called `usesIo` is visible here.\nhelp: Import `abla/io`.\ndetail: call.target:usesIo");
  const importFix = fixes.find((action) => (action as { title?: string }).title === "Add import \"abla/io\"");
  assert.deepEqual(importFix?.edit.changes?.[uri], [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "import \"abla/io\"\n" }]);
});

test("execute-command refactors are compiler validated and applied as workspace edits", async (context) => {
  const client = new LspClient([path.resolve("test/fixtures/refactor-ablac.mjs")]);
  context.after(async () => client.stop().catch(() => undefined));
  const initialize = await client.request("initialize", {
    processId: process.pid,
    rootUri: null,
    capabilities: { workspace: { applyEdit: true } },
    initializationOptions: {
      compiler: {
        enabled: true,
        path: process.execPath,
      },
    },
  });
  const advertised = (initialize.result as {
    capabilities: { executeCommandProvider: { commands: string[] } };
  }).capabilities.executeCommandProvider.commands;
  assert.deepEqual(advertised, [
    "abla.renameSymbols",
    "abla.moveDeclarations",
    "abla.moveTypes",
    "abla.splitDeclarations",
    "abla.mergeDeclarations",
    "abla.changeSignature",
    "abla.extractFunction",
    "abla.functionToMethod",
    "abla.methodToFunction",
    "abla.inlineSymbol",
    "abla.introduceBinding",
    "abla.changeBindingKind",
    "abla.promoteLocal",
    "abla.extractInterface",
    "abla.generateDeclaration",
    "abla.repairOwnership",
    "abla.toggleCompileTime",
    "abla.removeDeadCode",
    "abla.applyRefactorRecipe",
    "abla.applyStagedRefactorRecipe",
  ]);
  client.notify("initialized", {});

  const uri = "file:///workspace/refactors.ab";
  const targetUri = "file:///workspace/moved.ab";
  const text = [
    "class Point(val x: int)",
    "class Greeter(val prefix: string) {",
    "    fun greet(name: string): string = prefix",
    "}",
    "fun Point.scaled(scale: int): int = this.x * scale",
    "val defaultScale: int = 2",
    "fun length(point: Point, scale: int): int = point.x * scale",
    "fun increment(value: int): int = value + 1",
    "fun _unused: int = 1",
    "fun main(): int {",
    "    val answer: int = increment(length(Point(20), defaultScale))",
    "    val total: int = 20 + 22",
    "    answer + total",
    "}",
    "fun missingUse: int = missing(2)",
    "",
  ].join("\n");
  const compilerReady = client.waitForNotification(
    "textDocument/publishDiagnostics",
    (params) =>
      (params as { uri?: string; diagnostics?: Array<{ source?: string }> }).uri === uri &&
      (params as { diagnostics?: Array<{ source?: string }> }).diagnostics?.[0]?.source === "ablac",
  );
  client.notify("textDocument/didOpen", {
    textDocument: { uri, languageId: "abla", version: 1, text },
  });
  await compilerReady;

  const selection = (needle: string, from = 0) => {
    const position = sourcePosition(text, needle, from);
    return { uri, position: { ...position, character: position.character + 1 } };
  };
  const execute = async (
    command: string,
    argument: Record<string, unknown>,
  ): Promise<ProtocolWorkspaceEdit> => {
    const appliedBefore = client.appliedEdits.length;
    const response = await client.request("workspace/executeCommand", {
      command,
      arguments: [{ ...argument, apply: true }],
    });
    assert.equal(response.error, undefined, `${command}: ${JSON.stringify(response.error)}`);
    assert.notEqual(response.result, null, `${command} returned no edit`);
    assert.equal(client.appliedEdits.length, appliedBefore + 1, `${command} was not applied`);
    const applied = client.appliedEdits.at(-1) as { edit?: ProtocolWorkspaceEdit };
    assert.deepEqual(applied.edit, response.result, `${command} applied a different edit`);
    return response.result as ProtocolWorkspaceEdit;
  };

  const renamed = await execute("abla.renameSymbols", {
    renames: [{ ...selection("length"), newName: "distance" }],
  });
  assert.match(editText(renamed), /distance/u);

  const moved = await execute("abla.moveDeclarations", {
    selections: [selection("increment")], targetUri, createTarget: true,
  });
  assert.ok(moved.documentChanges?.some(
    (change) => "kind" in change && change.kind === "create" && change.uri === targetUri,
  ));
  assert.match(editText(moved), /fun increment/u);

  const signature = await execute("abla.changeSignature", {
    selection: selection("length"),
    parameters: [
      { name: "scale", source: "scale" },
      { name: "point", source: "point" },
    ],
  });
  assert.match(editText(signature), /scale: int, point: Point/u);

  const extracted = await execute("abla.extractFunction", {
    uri, range: sourceRange(text, "20 + 22"), name: "computeTotal", returnType: "int",
  });
  assert.match(editText(extracted), /computeTotal/u);

  const method = await execute("abla.functionToMethod", {
    selection: selection("length"), receiver: "point",
  });
  assert.match(editText(method), /Point\.length/u);

  const functionEdit = await execute("abla.methodToFunction", {
    selection: selection("scaled"), receiverName: "point",
  });
  assert.match(editText(functionEdit), /fun scaled\(point: Point/u);

  const inlined = await execute("abla.inlineSymbol", {
    selection: selection("increment"),
  });
  assert.match(editText(inlined), /value \+ 1|\+ 1/u);

  const introduced = await execute("abla.introduceBinding", {
    uri, range: sourceRange(text, "20 + 22"), name: "computed", destination: "local",
  });
  assert.match(editText(introduced), /val computed = 20 \+ 22/u);

  const binding = await execute("abla.changeBindingKind", {
    selection: selection("defaultScale"), kind: "var",
  });
  assert.match(editText(binding), /var/u);

  const promoted = await execute("abla.promoteLocal", {
    selection: selection("answer"), destination: "parameter",
  });
  assert.match(editText(promoted), /answer: int = increment/u);

  const interfaceEdit = await execute("abla.extractInterface", {
    selections: [selection("greet")], name: "Greeting",
  });
  assert.match(editText(interfaceEdit), /interface Greeting/u);

  const declaration = await execute("abla.generateDeclaration", {
    ...selection("missing", text.indexOf("= missing")), resultType: "int",
  });
  assert.match(editText(declaration), /fun missing\(argument1: int\): int/u);

  const ownership = await execute("abla.repairOwnership", {
    uri, range: sourceRange(text, "Point(20)"), strategy: "move",
  });
  assert.match(editText(ownership), /move\(Point\(20\)\)/u);

  const compileTime = await execute("abla.toggleCompileTime", {
    selection: selection("increment"), compileTime: true,
  });
  assert.match(editText(compileTime), /compile |#/u);

  const deadCode = await execute("abla.removeDeadCode", {});
  assert.ok(Object.values(deadCode.changes ?? {}).flat().some((edit) => edit.newText === ""));

  const recipe = await execute("abla.applyRefactorRecipe", {
    operations: [{
      kind: "repairOwnership",
      request: { uri, range: sourceRange(text, "defaultScale"), strategy: "borrow" },
    }],
  });
  assert.match(editText(recipe), /borrow\(defaultScale\)/u);

  const staged = await execute("abla.applyStagedRefactorRecipe", {
    operations: [
      {
        kind: "move",
        request: {
          symbols: [{ uri, name: "increment" }], targetUri, createTarget: true,
        },
      },
      {
        kind: "rename",
        request: { symbol: { uri: targetUri, name: "increment" }, newName: "next" },
      },
    ],
  });
  assert.ok(staged.documentChanges?.some(
    (change) => "kind" in change && change.kind === "create" && change.uri === targetUri,
  ));
  assert.match(editText(staged), /fun next/u);
});

const realCompiler = process.env.ABLA_COMPILER_GRAPH;
test("a real compiler's four unused warnings are greyed out and each has a working fix", {
  skip: realCompiler === undefined ? "set ABLA_COMPILER_GRAPH to a current ablac with --warn-unused-declarations" : false,
  timeout: 240_000,
}, async (context) => {
  const help = spawnSync(realCompiler ?? "ablac", ["--help"], { encoding: "utf8", timeout: 15_000 });
  assert.ifError(help.error);
  if (!`${help.stdout}${help.stderr}`.includes("--warn-unused-declarations")) {
    context.skip("compiler does not support --warn-unused-declarations");
    return;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-unused-"));
  context.after(async () => fs.rm(root, { recursive: true, force: true }));
  const main = path.join(root, "main.ab");
  const text = [
    'import "abla/text"',
    "",
    "fun used(a: int, spare: int): int {",
    "    val dead = a + 1",
    "    val side = compute()",
    "    a",
    "}",
    "",
    "/** Nothing calls this. */",
    "fun neverCalled(x: int): int = x + 1",
    "",
    "private fun compute(): int = 4",
    "",
    "fun main: int = used(2, 3)",
    "",
  ].join("\n");
  await fs.writeFile(main, text);
  const uri = pathToFileURL(main).href;
  const client = new LspClient();
  context.after(async () => client.stop().catch(() => undefined));
  await client.request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(root).href,
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: "unused" }],
    capabilities: { workspace: { workspaceEdit: { documentChanges: true, changeAnnotationSupport: { groupsOnLabel: true } } } },
    initializationOptions: { compiler: { enabled: true, path: realCompiler, unusedImports: true, unusedLocals: true, unusedParameters: true, unusedDeclarations: true } },
  });
  client.notify("initialized", {});
  type Published = { uri: string; diagnostics: Array<{ code?: string; tags?: number[]; severity?: number; range: unknown; data?: unknown }> };
  const codes = ["W_UNUSED_IMPORT", "W_UNUSED_LOCAL", "W_UNUSED_PARAMETER", "W_UNUSED_DECLARATION"];
  const waiting = client.waitForNotification("textDocument/publishDiagnostics", (params) => {
    const published = params as Published;
    return published.uri === uri && codes.every((code) => published.diagnostics.some((diagnostic) => diagnostic.code === code));
  }, 180_000);
  client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "abla", version: 1, text } });
  const published = await waiting as Published;
  for (const code of codes) {
    const warnings = published.diagnostics.filter((diagnostic) => diagnostic.code === code);
    assert.ok(warnings.length > 0, code);
    for (const warning of warnings) {
      assert.equal(warning.severity, 2, `${code} is a warning`);
      assert.deepEqual(warning.tags, [1], `${code} is greyed out`);
    }
  }
  const response = await client.request("textDocument/codeAction", {
    textDocument: { uri },
    range: { start: { line: 0, character: 0 }, end: { line: 14, character: 0 } },
    context: { diagnostics: published.diagnostics, only: ["quickfix"] },
  });
  type Action = { title: string; edit: { documentChanges?: Array<{ edits: Array<{ range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string; annotationId?: string }> }>; changes?: Record<string, Array<{ range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string }>>; changeAnnotations?: Record<string, { needsConfirmation?: boolean }> } };
  const actions = response.result as Action[];
  const titles = actions.map((action) => action.title);
  const wanted = [
    "Remove unused import",
    "Rename `dead` to `_dead`", "Remove unused `dead`",
    "Rename `side` to `_side`", "Remove unused `side`, keep its initializer",
    "Rename `spare` to `_spare`", "Remove unused parameter `spare` and its arguments",
    "Delete unused `neverCalled`",
  ];
  for (const title of wanted) assert.ok(titles.includes(title), `${title} is offered (got ${titles.join(" | ")})`);
  // The removals are previewed by clients that can; each edit carries the annotation that needs confirmation.
  for (const title of wanted.filter((candidate) => candidate.startsWith("Remove unused `") || candidate.startsWith("Delete") || candidate.includes("parameter"))) {
    const action = actions.find((candidate) => candidate.title === title);
    assert.ok(action?.edit.documentChanges?.every((change) => change.edits.every((edit) => edit.annotationId !== undefined)), `${title} carries its annotation`);
    assert.ok(Object.values(action?.edit.changeAnnotations ?? {}).every((annotation) => annotation.needsConfirmation === true));
  }
  // Apply the removals together and the warnings are gone.
  const lines = text.split("\n");
  const offsetOf = (position: { line: number; character: number }): number => lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) + position.character;
  const edits = wanted.filter((title) => title !== "Rename `dead` to `_dead`" && !title.startsWith("Rename"))
    .flatMap((title) => {
      const action = actions.find((candidate) => candidate.title === title);
      return (action?.edit.documentChanges ?? []).flatMap((change) => change.edits).concat(Object.values(action?.edit.changes ?? {}).flat() as never[]);
    })
    .map((edit) => ({ start: offsetOf(edit.range.start), end: offsetOf(edit.range.end), newText: edit.newText }))
    .sort((left, right) => right.start - left.start);
  let fixed = text;
  for (const edit of edits) fixed = fixed.slice(0, edit.start) + edit.newText + fixed.slice(edit.end);
  assert.equal(fixed, [
    "",
    "fun used(a: int): int {",
    "    compute()",
    "    a",
    "}",
    "",
    "private fun compute(): int = 4",
    "",
    "fun main: int = used(2)",
    "",
  ].join("\n"));
  const clean = client.waitForNotification("textDocument/publishDiagnostics", (params) => {
    const next = params as Published;
    return next.uri === uri && !next.diagnostics.some((diagnostic) => diagnostic.code?.startsWith("W_UNUSED") === true);
  }, 180_000);
  client.notify("textDocument/didChange", { textDocument: { uri, version: 2 }, contentChanges: [{ text: fixed }] });
  await clean;
});

// A real compiler's related places: a duplicate across modules points to the imported module's declaration, in that
// document's positions, and a duplicate local to the first one.
test("a real compiler's ambiguous import carries relatedInformation to both declarations", {
  skip: realCompiler === undefined ? "set ABLA_COMPILER_GRAPH to a current ablac" : false,
  timeout: 240_000,
}, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-related-"));
  context.after(async () => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "abla.toml"), 'name = "related"\nentry = "main.ab"\n');
  const other = path.join(root, "other.ab");
  await fs.writeFile(other, "// é\nfun shared(): int = 1\n");
  const again = path.join(root, "again.ab");
  await fs.writeFile(again, "fun shared(): int = 2\n");
  const main = path.join(root, "main.ab");
  const text = 'import "other.ab"\nimport "again.ab"\n\nfun main: int = shared()\n';
  await fs.writeFile(main, text);
  const uri = pathToFileURL(main).href;
  const client = new LspClient();
  context.after(async () => client.stop().catch(() => undefined));
  await client.request("initialize", {
    processId: process.pid,
    rootUri: pathToFileURL(root).href,
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: "related" }],
    capabilities: { textDocument: { publishDiagnostics: { relatedInformation: true } } },
    initializationOptions: { compiler: { enabled: true, path: realCompiler } },
  });
  client.notify("initialized", {});
  type Related = { location: { uri: string; range: { start: { line: number; character: number } } }; message: string };
  type Published = { uri: string; diagnostics: Array<{ message: string; relatedInformation?: Related[] }> };
  const waiting = client.waitForNotification("textDocument/publishDiagnostics", (params) => {
    const published = params as Published;
    return published.uri === uri && published.diagnostics.some((diagnostic) => diagnostic.message.includes("is exposed by both"));
  }, 180_000);
  client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "abla", version: 1, text } });
  const published = await waiting as Published;
  const places = published.diagnostics.flatMap((diagnostic) => diagnostic.relatedInformation ?? []);
  // A compiler before ablac 0.2.80 reports the ambiguity with no `related` places.
  if (places.length === 0) { context.skip("compiler without related places"); return; }
  // other.ab's first line has an é, so its place is on the second line (the compiler's UTF-8 offset 6, read in other.ab).
  const first = places.find((place) => /^`shared` is declared in `[^`]*other\.ab` here$/.test(place.message));
  assert.equal(first?.location.uri, pathToFileURL(other).href);
  assert.deepEqual(first?.location.range.start, { line: 1, character: 0 });
  const second = places.find((place) => /^`shared` is declared in `[^`]*again\.ab` here$/.test(place.message));
  assert.equal(second?.location.uri, pathToFileURL(again).href);
  assert.deepEqual(second?.location.range.start, { line: 0, character: 0 });
});

// ED3 (#1139 editor review): initialization options can come from a project's own editor settings in an editor without a trust
// prompt. A compiler path inside the workspace (also through a link from outside) is not run, and the compiler is started only
// with `analyze --stdio`: other arguments could make it build or run the project.
const posixOnly = { skip: process.platform === "win32" ? "the canary compilers are shell scripts" : false };

async function canaryCompiler(directory: string, canary: string): Promise<string> {
  await fs.mkdir(directory, { recursive: true });
  const file = path.join(directory, "ablac");
  await fs.writeFile(file, `#!/bin/sh\necho "$@" >> ${JSON.stringify(canary)}\nexit 1\n`);
  await fs.chmod(file, 0o755);
  return file;
}

// Whether the canary compiler was started with analyze --stdio (on macOS the server asks its --version first).
async function startedWithAnalyze(canary: string): Promise<boolean> {
  try { return (await fs.readFile(canary, "utf8")).split("\n").includes("analyze --stdio"); } catch { return false; }
}

async function exists(file: string): Promise<boolean> {
  try { await fs.access(file); return true; } catch { return false; }
}

test("a compiler path from the initialization options inside the workspace is not run", posixOnly, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-ed3-"));
  context.after(async () => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const canary = path.join(root, "ran");
  const inside = await canaryCompiler(workspace, canary);
  const link = path.join(root, "outside-link");
  await fs.symlink(inside, link);
  for (const configured of [inside, link]) {
    const client = new LspClient();
    context.after(async () => client.stop().catch(() => undefined));
    const refused = client.waitForNotification("window/logMessage",
      (params) => /compiler analysis unavailable.*outside the workspace/u.test((params as { message?: string }).message ?? ""), 10_000);
    await client.request("initialize", { processId: process.pid, rootUri: pathToFileURL(workspace).href, capabilities: {}, initializationOptions: { compiler: { path: configured } } });
    client.notify("initialized", {});
    await refused;
  }
  assert.equal(await exists(canary), false, "the workspace's compiler ran");
});

test("compiler arguments other than analyze --stdio are refused, and the compiler is not started", posixOnly, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-ed3-"));
  context.after(async () => fs.rm(root, { recursive: true, force: true }));
  const canary = path.join(root, "ran");
  const outside = await canaryCompiler(path.join(root, "tools"), canary);
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace);
  for (const configured of [["build", "main.ab"], ["analyze", "--stdio", "--extra"], []]) {
    const client = new LspClient();
    context.after(async () => client.stop().catch(() => undefined));
    const warning = client.waitForNotification("window/logMessage",
      (params) => /compiler analysis unavailable.*compiler\.arguments .* refused/u.test((params as { message?: string }).message ?? ""), 10_000);
    await client.request("initialize", { processId: process.pid, rootUri: pathToFileURL(workspace).href, capabilities: {}, initializationOptions: { compiler: { path: outside, arguments: configured } } });
    client.notify("initialized", {});
    await warning;
  }
  assert.equal(await exists(canary), false, "the compiler was started with refused arguments");
  // The one argument list that is taken: the compiler is started (the canary records it).
  const client = new LspClient();
  context.after(async () => client.stop().catch(() => undefined));
  await client.request("initialize", { processId: process.pid, rootUri: pathToFileURL(workspace).href, capabilities: {}, initializationOptions: { compiler: { path: outside, arguments: ["analyze", "--stdio"] } } });
  client.notify("initialized", {});
  const deadline = Date.now() + 10_000;
  while (!(await startedWithAnalyze(canary)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(await startedWithAnalyze(canary), "the compiler was started with analyze --stdio");
});

test("the editor's own compiler (ABLA_COMPILER, as the VS Code extension passes its machine-scoped setting) runs from inside the workspace", posixOnly, async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-ed3-"));
  context.after(async () => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  const canary = path.join(root, "ran");
  const inside = await canaryCompiler(path.join(workspace, "build"), canary);
  const client = new LspClient(undefined, { ABLA_COMPILER: inside });
  context.after(async () => client.stop().catch(() => undefined));
  await client.request("initialize", { processId: process.pid, rootUri: pathToFileURL(workspace).href, capabilities: {}, initializationOptions: { compiler: {} } });
  client.notify("initialized", {});
  const deadline = Date.now() + 10_000;
  while (!(await startedWithAnalyze(canary)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(await startedWithAnalyze(canary), "the checkout's own build/ablac ran");
});

// Format Document asks the compiler (format-v1) for `ablac fmt`'s layout at the configured width; text the compiler refuses
// because it does not parse is left as it is; without a compiler that formats, only trailing whitespace goes.
async function formattingClient(context: TestContext, compilerArguments: readonly string[]): Promise<LspClient> {
  const client = new LspClient([path.resolve("test/fixtures/fake-ablac.mjs"), ...compilerArguments]);
  context.after(async () => client.stop().catch(() => undefined));
  await client.request("initialize", {
    processId: process.pid,
    rootUri: null,
    capabilities: {},
    initializationOptions: {
      format: { width: 72 },
      compiler: { enabled: true, path: process.execPath },
    },
  });
  client.notify("initialized", {});
  return client;
}

async function openDocument(client: LspClient, uri: string, text: string): Promise<void> {
  const published = client.waitForNotification(
    "textDocument/publishDiagnostics",
    (params) => (params as { uri?: string }).uri === uri,
  );
  client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "abla", version: 1, text } });
  await published;
}

/** Format Document's edits, asked again until the compiler (which starts in the background) has answered, for up to 20 s. */
async function compilerFormatting(client: LspClient, uri: string): Promise<Array<{ range: { start: { line: number; character: number } }; newText: string }>> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const formatted = await client.request("textDocument/formatting", { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true } });
    const edits = formatted.result as Array<{ range: { start: { line: number; character: number } }; newText: string }>;
    if (edits.some((edit) => edit.newText.includes("// width")) || Date.now() > deadline) return edits;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("Format Document uses the compiler's formatter and leaves text it refuses alone", async (context) => {
  const client = await formattingClient(context, ["--format"]);
  const uri = "file:///workspace/format.ab";
  await openDocument(client, uri, "fun  main:  int = 0\n");
  const edits = await compilerFormatting(client, uri);
  assert.equal(edits.length, 1);
  assert.deepEqual(edits[0]?.range.start, { line: 0, character: 0 });
  assert.equal(edits[0]?.newText, "fun main: int = 0\n// width 72\n");

  client.notify("textDocument/didChange", { textDocument: { uri, version: 2 }, contentChanges: [{ text: "fun broken(: int = 1   \n" }] });
  const refused = await client.request("textDocument/formatting", { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true } });
  assert.deepEqual(refused.result, [], "text that does not parse is not formatted, not even its whitespace");
});

test("Format Document without a compiler formatter trims trailing whitespace only", async (context) => {
  const client = await formattingClient(context, []);
  const uri = "file:///workspace/plain.ab";
  await openDocument(client, uri, "fun  main: int = 0   \n\n\n");
  const formatted = await client.request("textDocument/formatting", { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true } });
  assert.deepEqual((formatted.result as Array<{ newText: string }>).map((edit) => edit.newText), ["fun  main: int = 0\n"]);
});

test("with a real compiler, Format Document gives exactly what ablac fmt gives", {
  skip: realCompiler === undefined ? "set ABLA_COMPILER_GRAPH to a current ablac with format-v1" : false,
  timeout: 120_000,
}, async (context) => {
  const compilerPath = realCompiler ?? "ablac";
  const probe = spawnSync(compilerPath, ["analyze", "--stdio"], {
    encoding: "utf8", timeout: 30_000,
    input: `${JSON.stringify({ schema: 1, id: 1, method: "initialize", params: { workspaceRoots: [], analysisMode: "graph-v1" } })}\n` +
      `${JSON.stringify({ schema: 1, id: 2, method: "shutdown", params: {} })}\n`,
  });
  if (!probe.stdout.includes("format-v1")) {
    context.skip("compiler does not offer format-v1");
    return;
  }
  const text = "fun   add(a: int,b: int): int =   a+b\nfun main: int {\nval x =add(1,2)\nx\n}\n";
  const expected = spawnSync(compilerPath, ["fmt", "--width", "72", "-"], { encoding: "utf8", input: text, timeout: 30_000 });
  assert.equal(expected.status, 0, expected.stderr);
  assert.notEqual(expected.stdout, text, "the sample needs formatting");

  const client = new LspClient();
  context.after(async () => client.stop().catch(() => undefined));
  await client.request("initialize", {
    processId: process.pid,
    rootUri: null,
    capabilities: {},
    initializationOptions: { format: { width: 72 }, compiler: { enabled: true, path: compilerPath } },
  });
  client.notify("initialized", {});
  const uri = "file:///workspace/real-format.ab";
  await openDocument(client, uri, text);
  const deadline = Date.now() + 60_000;
  let newText: string | undefined;
  while (Date.now() < deadline) {
    const formatted = await client.request("textDocument/formatting", { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true } });
    newText = (formatted.result as Array<{ newText: string }>)[0]?.newText;
    if (newText === expected.stdout) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(newText, expected.stdout);

  client.notify("textDocument/didChange", { textDocument: { uri, version: 2 }, contentChanges: [{ text: "fun broken(: int = 1   \n" }] });
  const refused = await client.request("textDocument/formatting", { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true } });
  assert.deepEqual(refused.result, []);
});

type SavePush = { uri: string; version: number; diagnostics: {
  code: string; message: string; range: { start: unknown }; relatedInformation?: { location: { range: { start: unknown } } }[];
}[] };

test("real compiler saves merge ownership with semantic warnings and clear on edits", {
  skip: !realCompiler, timeout: 90_000,
}, async context => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-save-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const main = path.join(root, "main.ab");
  const uri = pathToFileURL(main).href;
  const text = [
    'import "abla/io"', 'resource class Item(val n: int)', 'fun main: int {',
    '    // 🍋', '    val item = Item(42)', '    val other = move(item)', '    item.n', '}', '',
  ].join("\r\n");
  await fs.writeFile(main, text);
  await fs.writeFile(path.join(root, "abla.toml"), 'name = "save"\nentry = "main.ab"\n');
  const probe = new CompilerClient({ executable: realCompiler! });
  const result = await probe.start({ workspaceRoots: [root], clientName: "probe", clientVersion: "1",
    analysisMode: "graph-v1", ownershipOnSave: true }).finally(() => probe.stop());
  const client = new LspClient();
  context.after(() => client.stop());
  const init = await client.request("initialize", {
    processId: process.pid, rootUri: pathToFileURL(root).href,
    capabilities: { textDocument: { publishDiagnostics: { relatedInformation: true } } },
    initializationOptions: { compiler: { path: realCompiler } },
  });
  assert.deepEqual((init.result as { capabilities: { textDocumentSync: unknown } }).capabilities.textDocumentSync,
    { openClose: true, change: 2, save: { includeText: false } });
  client.notify("initialized", {});
  const wait = (version: number, found: boolean) => client.waitForNotification("textDocument/publishDiagnostics", p => {
    const push = p as SavePush;
    return push.uri === uri && push.version === version && push.diagnostics.some(d => d.code === "W_UNUSED_IMPORT") &&
      push.diagnostics.some(d => d.code === "E_OWNERSHIP") === found;
  }, 30_000) as Promise<SavePush>;
  const first = wait(1, false);
  client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "abla", text, version: 1 } });
  await first;
  context.diagnostic(result.capabilities.includes("analysis-ownership-v1") ? "checking save diagnostics" : "legacy compiler");
  if (result.capabilities.includes("analysis-ownership-v1")) {
    for (let save = 0; save < 2; save++) {
      const merged = wait(1, true);
      client.notify("textDocument/didSave", { textDocument: { uri } });
      const errors = (await merged).diagnostics.filter(d => d.code === "E_OWNERSHIP");
      assert.equal(errors.length, 1);
      assert.match(errors[0]!.message, /^(?:(?:error\[E_OWNERSHIP\]: )?ownership\.use-after-move:item|In `main`, `item` is used after it was moved\.)/);
      assert.deepEqual(errors[0]!.range.start, { line: 6, character: 4 });
      assert.deepEqual(errors[0]!.relatedInformation?.[0]?.location.range.start, { line: 5, character: 16 });
    }
  } else {
    client.notify("textDocument/didSave", { textDocument: { uri } });
  }
  const edited = wait(2, false);
  client.notify("textDocument/didChange", { textDocument: { uri, version: 2 },
    contentChanges: [{ text: text.replace("item.n", "other.n") }] });
  await edited;
});

test("ownership layer preserves pending sites, reports a skipped save and clears on a watch event", async context => {
  const client = new LspClient([path.resolve("test/fixtures/fake-graph-ablac.mjs"), "ownership"]);
  context.after(() => client.stop());
  await client.request("initialize", {
    processId: process.pid, rootUri: null, capabilities: {},
    initializationOptions: { compiler: { path: process.execPath } },
  });
  client.notify("initialized", {});
  const uri = pathToFileURL(path.resolve("main.ab")).href;
  const wait = (found: boolean) => client.waitForNotification("textDocument/publishDiagnostics", p => {
    const push = p as SavePush;
    return push.uri === uri && push.diagnostics.some(d => d.code === "E_ANALYSIS_CT_REQUIRED") &&
      push.diagnostics.some(d => d.code === "E_OWNERSHIP") === found;
  });
  const first = wait(false);
  client.notify("textDocument/didOpen", { textDocument: { uri, languageId: "abla", text: "#ct", version: 1 } });
  await first;
  const save = (found: boolean) => {
    const next = wait(found);
    client.notify("textDocument/didSave", { textDocument: { uri } });
    return next;
  };
  await save(true);
  const skipped = client.waitForNotification("window/logMessage", p => (p as { message: string }).message === "ownership not checked yet");
  await Promise.all([skipped, save(false)]);
  await save(true);
  const cleared = wait(false);
  client.notify("workspace/didChangeWatchedFiles", { changes: [{ uri, type: 2 }] });
  await cleared;
});
