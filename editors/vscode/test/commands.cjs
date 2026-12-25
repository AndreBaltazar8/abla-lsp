// The bundled extension and server, started together against a stand-in for the `vscode` module that refuses a command name twice, as the
// editor does. The language client registers every command the server names: one the extension registers too stopped the client's start.
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const Module = require("node:module");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const commands = new Map();
const disposable = () => ({ dispose() {} });
class Emitter {
  event = disposable;
  fire() {}
  dispose() {}
}
class Any {
  constructor(...values) { this.values = values; }
  static from() { return disposable(); }
  static file(name) { return uri(name); }
  static parse(name) { return uri(name); }
  dispose() {}
}
const uri = (name) => ({ scheme: "file", fsPath: name, path: name, toString: () => `file://${name}` });
// A namespace of the API: what the test names, and for the rest a function that returns something to dispose of.
const space = (known = {}) => new Proxy(known, { get: (own, name) => (name in own ? own[name] : disposable) });
const channel = () => new Proxy({ name: "Abla", logLevel: 2 }, { get: (own, name) => (name in own ? own[name] : () => undefined) });
const kind = (value) => ({ value, append: (part) => kind(value ? `${value}.${part}` : part) });
const api = {
  version: "1.126.0",
  EventEmitter: Emitter,
  CodeActionKind: { Empty: kind("") },
  commands: space({
    registerCommand(name, run) {
      if (commands.has(name)) throw new Error(`command '${name}' already exists`);
      commands.set(name, run);
      return { dispose: () => commands.delete(name) };
    },
  }),
  env: space({ appName: "test", language: "en", appHost: "desktop" }),
  extensions: space({ all: [], getExtension: () => undefined }),
  languages: space({ createDiagnosticCollection: () => ({ set() {}, delete() {}, clear() {}, dispose() {} }), match: () => 0 }),
  window: space({
    createOutputChannel: channel, visibleTextEditors: [], activeTextEditor: undefined,
    tabGroups: { all: [], onDidChangeTabs: disposable, onDidChangeTabGroups: disposable },
    showErrorMessage: async (text) => { throw new Error(text); },
  }),
  workspace: space({
    isTrusted: true, textDocuments: [], notebookDocuments: [], workspaceFolders: undefined,
    fs: { isWritableFileSystem: () => true },
    getConfiguration: () => ({ get: (_name, otherwise) => otherwise, has: () => false }),
    createFileSystemWatcher: () => ({ onDidCreate: disposable, onDidChange: disposable, onDidDelete: disposable, dispose() {} }),
  }),
  debug: space(),
  tasks: space(),
};
// Every class and enumeration the bundle reads from the module, by name (the bundler copies the module's own names).
for (const [, name] of readFileSync(path.join(root, "dist/extension.cjs"), "utf8").matchAll(/\.([A-Z][A-Za-z]+)\b/g)) api[name] ??= class extends Any {};
const load = Module._load;
Module._load = (name, ...rest) => (name === "vscode" ? api : load(name, ...rest));

(async () => {
  const extension = require(path.join(root, "dist/extension.cjs"));
  const context = { extensionPath: root, asAbsolutePath: (file) => path.join(root, file), subscriptions: [] };
  await extension.activate(context);
  // One the extension runs itself, and one only the client can: it is registered last if the start went through.
  assert.ok(commands.has("abla.moveDeclarations"));
  assert.ok(commands.has("abla.renameSymbols"), "the client registered none of the server's commands");
  assert.ok(commands.has("abla.toggleCompileTime"), "the client stopped before the last of the server's commands");
  console.log("the extension starts its language server, and each command has one owner");
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
