import { createInterface } from "node:readline";

let unusedImports = false;
let unusedLocals = false;
let unusedParameters = false;
let unusedDeclarations = false;
const cancelled = new Set();
// `--format`: offer format-v1, whose layout here collapses runs of spaces and notes the width it was asked for.
const formats = process.argv.includes("--format");
const documents = new Map();
const input = createInterface({ input: process.stdin });

function respond(id, result) {
  process.stdout.write(`${JSON.stringify({ schema: 1, id, result })}\n`);
}

input.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "cancel") {
    cancelled.add(message.params.id);
    return;
  }
  if (message.method === "initialize") {
    unusedImports = message.params?.unusedImports === true;
    unusedLocals = message.params?.unusedLocals === true;
    unusedParameters = message.params?.unusedParameters === true;
    unusedDeclarations = message.params?.unusedDeclarations === true;
    respond(message.id, {
      compilerVersion: "0.2.11-test",
      protocolVersion: 1,
      capabilities: formats ? ["overlays", "refactor-validation", "format-v1"] : ["overlays", "refactor-validation"],
    });
    return;
  }
  if (message.method === "analyze") {
    const finish = () => {
      if (!cancelled.has(message.id)) {
        respond(message.id, {
          revision: "test-1",
          documents: [...documents.values()].map((document) => {
            const widget = document.text.indexOf("Widget");
            const make = document.text.indexOf("make");
            const widgetCall = document.text.lastIndexOf("Widget");
            const build = document.text.indexOf("build");
            const buildCall = document.text.lastIndexOf("build");
            const symbols = [];
            const occurrences = [];
            if (widget >= 0) {
              symbols.push({
                id: `${document.uri}#Widget`, name: "Widget", kind: "class",
                uri: document.uri, range: { start: 0, end: 15 },
                selectionRange: { start: widget, end: widget + 6 },
                detail: "class Widget", topLevel: true,
              });
              symbols.push({
                id: `${document.uri}#Widget#render`, name: "render", kind: "function",
                uri: document.uri, range: { start: widget, end: widget + 6 },
                selectionRange: { start: widget, end: widget + 6 },
                detail: "fun int", topLevel: false,
                containerId: `${document.uri}#Widget`,
              });
              occurrences.push({
                name: "Widget", range: { start: widget, end: widget + 6 },
                declarationId: `${document.uri}#Widget`, type: "Widget",
              });
              if (widgetCall > widget) occurrences.push({
                name: "Widget", range: { start: widgetCall, end: widgetCall + 6 },
                declarationId: `${document.uri}#Widget`, type: "Widget",
              });
            }
            const receiver = document.text.lastIndexOf("widget");
            if (receiver >= 0) occurrences.push({
              name: "widget", range: { start: receiver, end: receiver + 6 },
              type: "Widget",
            });
            if (make >= 0) {
              symbols.push({
                id: `${document.uri}#make`, name: "make", kind: "function",
                uri: document.uri, range: { start: 16, end: document.text.length },
                selectionRange: { start: make, end: make + 4 },
                detail: "fun Widget", topLevel: true,
              });
              occurrences.push({
                name: "make", range: { start: make, end: make + 4 },
                declarationId: `${document.uri}#make`, type: "Widget",
              });
            }
            if (build >= 0) {
              const buildId = `${document.uri}#build`;
              symbols.push({
                id: buildId, name: "build", kind: "function",
                uri: document.uri, range: { start: build - 4, end: document.text.length },
                selectionRange: { start: build, end: build + 5 },
                detail: "fun int", topLevel: true,
              });
              for (const [parameter, name] of ["name", "count"].entries()) {
                const start = document.text.indexOf(name, build + 5);
                symbols.push({
                  id: `${buildId}#${name}`, name, kind: "parameter",
                  uri: document.uri, range: { start, end: start + name.length },
                  selectionRange: { start, end: start + name.length },
                  detail: "parameter", topLevel: false, containerId: buildId,
                });
              }
              occurrences.push({
                name: "build", range: { start: build, end: build + 5 },
                declarationId: buildId, type: "int",
              });
              if (buildCall > build) occurrences.push({
                name: "build", range: { start: buildCall, end: buildCall + 5 },
                declarationId: buildId, type: "int",
              });
            }
            const area = document.text.indexOf("fun area(ignored");
            if (area >= 0) {
              const areaId = `${document.uri}#area`;
              const lineEnd = document.text.indexOf("\n", area);
              const ignored = document.text.indexOf("ignored", area);
              symbols.push({
                id: areaId, name: "area", kind: "function",
                uri: document.uri, range: { start: area, end: lineEnd },
                selectionRange: { start: area + 4, end: area + 8 },
                detail: "fun int", topLevel: true,
              });
              symbols.push({
                id: `${areaId}#ignored`, name: "ignored", kind: "parameter",
                uri: document.uri, range: { start: ignored, end: ignored + 12 },
                selectionRange: { start: ignored, end: ignored + 7 },
                detail: "parameter", topLevel: false, containerId: areaId,
              });
            }
            const misspelled = document.text.indexOf("buidl");
            return {
              ...document,
              symbols,
              occurrences,
              diagnostics: [...(unusedDeclarations && document.text.indexOf("fun neverCalled") >= 0 ? [{
                code: "W_UNUSED_DECLARATION", message: "warning[W_UNUSED_DECLARATION]: x.ab: function `neverCalled` is never used",
                range: { start: document.text.indexOf("fun neverCalled"), end: document.text.indexOf("\n", document.text.indexOf("fun neverCalled")) },
                severity: "warning", tags: ["unnecessary"],
              }] : []), ...(unusedParameters && document.text.indexOf("(ignored") >= 0 ? [{
                code: "W_UNUSED_PARAMETER", message: "warning[W_UNUSED_PARAMETER]: x.ab: parameter `ignored` is never used",
                range: { start: document.text.indexOf("ignored"), end: document.text.indexOf("ignored") + 7 },
                severity: "warning", tags: ["unnecessary"],
                fixes: [{ title: "Rename `ignored` to `_ignored`", kind: "replace", edits: [{ range: { start: document.text.indexOf("ignored"), end: document.text.indexOf("ignored") + 7 }, newText: "_ignored" }] }],
              }] : []), ...(unusedLocals && document.text.indexOf("val dead") >= 0 ? [{
                code: "W_UNUSED_LOCAL", message: "warning[W_UNUSED_LOCAL]: x.ab: `dead` is never used",
                range: { start: document.text.indexOf("dead"), end: document.text.indexOf("dead") + 4 },
                severity: "warning", tags: ["unnecessary"],
                fixes: [{ title: "Rename `dead` to `_dead`", kind: "replace", edits: [{ range: { start: document.text.indexOf("dead"), end: document.text.indexOf("dead") + 4 }, newText: "_dead" }] }],
              }] : []), ...(unusedImports && document.text.indexOf("import \"abla/unused\"\n") >= 0 ? [{
                code: "W_UNUSED_IMPORT", message: "warning[W_UNUSED_IMPORT]: nothing `import \"abla/unused\"` declares is used here",
                range: { start: document.text.indexOf("import \"abla/unused\""), end: document.text.indexOf("import \"abla/unused\"") + 19 },
                severity: "warning", tags: ["unnecessary"],
                fixes: [{ title: "Remove unused import", kind: "remove", edits: [{ range: { start: document.text.indexOf("import \"abla/unused\""), end: document.text.indexOf("import \"abla/unused\"") + 20 }, newText: "" }] }],
              }] : []), ...(document.text.indexOf("usesIo") >= 0 ? [{
                code: "E_SEMANTIC", message: "error[E_SEMANTIC]: call.target:usesIo",
                display: { sentence: "No function or class called `usesIo` is visible here.", help: ["Import `abla/io`."], detail: "call.target:usesIo" },
                range: { start: document.text.indexOf("usesIo"), end: document.text.indexOf("usesIo") + 6 },
                help: ["`usesIo` is declared in abla/io; add `import \"abla/io\"`"],
                fixes: [{ title: "Add import \"abla/io\"", kind: "import", edits: [{ range: { start: 0, end: 0 }, newText: "import \"abla/io\"\n" }] }],
              }] : []), ...(document.text.indexOf("fun twice") >= 0 && document.text.indexOf("fun twice", document.text.indexOf("fun twice") + 1) >= 0 ? [{
                // A duplicate: its first declaration in this document (after a multi-byte character: the range is UTF-8) and a
                // second place in a document the answer has no text for, which the editor leaves out.
                code: "E_SEMANTIC", message: "error[E_SEMANTIC]: symbol.duplicate:twice",
                range: { start: Buffer.byteLength(document.text.slice(0, document.text.lastIndexOf("fun twice"))), end: Buffer.byteLength(document.text.slice(0, document.text.lastIndexOf("fun twice"))) + 9 },
                related: [
                  { message: "`twice` is first declared here", uri: document.uri,
                    range: { start: Buffer.byteLength(document.text.slice(0, document.text.indexOf("fun twice"))), end: Buffer.byteLength(document.text.slice(0, document.text.indexOf("fun twice"))) + 9 } },
                  { message: "not in the answer", uri: "file:///nowhere/else.ab", range: { start: 0, end: 1 } },
                ],
              }] : []), misspelled >= 0 ? {
                code: "E_SEMANTIC", message: "unknown name buidl",
                range: { start: misspelled, end: misspelled + 5 },
              } : {
                code: "I_TEST", message: "semantic snapshot",
                range: { start: 0, end: 0 },
              }],
            };
          }),
        });
      }
    };
    if (message.params?.wait === true) setTimeout(finish, 250);
    else finish();
    return;
  }
  if (message.method === "document/open" || message.method === "document/change") {
    documents.set(message.params.uri, message.params);
    respond(message.id, null);
    return;
  }
  if (message.method === "document/close") {
    documents.delete(message.params.uri);
    respond(message.id, null);
    return;
  }
  if (message.method === "format") {
    const text = message.params.text;
    if (text.includes("(:")) {
      process.stdout.write(`${JSON.stringify({ schema: 1, id: message.id, error: { code: "format_refused", message: "input has syntax errors: E_PARSE" } })}\n`);
      return;
    }
    const formatted = `${text.replace(/ {2,}/g, " ")}// width ${message.params.width}\n`;
    respond(message.id, { text: formatted, changed: formatted !== text });
    return;
  }
  if (message.method === "refactor/validate") {
    respond(message.id, { valid: true });
    return;
  }
  if (message.method === "crash") {
    process.exit(23);
  }
  respond(message.id, null);
  if (message.method === "shutdown") setTimeout(() => process.exit(0), 5);
});
