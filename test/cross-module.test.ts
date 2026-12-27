import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { connect } from "./lsp-client.js";

const compiler = process.env.ABLA_COMPILER;

async function project(): Promise<{ root: string; files: Record<string, string> }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-lsp-cross-"));
  const files = {
    "abla.toml": 'name = "cross"\nentry = "main.ab"\n',
    "lib.ab": "fun answer: int = 42\nclass Box(val value: int) {\n    fun get: int = this.value\n}\n",
    "plain.ab": 'import "lib.ab"\nfun twice: int = answer() * 2\n',
    "main.ab": 'import "lib.ab" as l\nimport "plain.ab"\nfun main: int {\n    val b = l.Box(l.answer())\n    b.get() + twice()\n}\n',
  };
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(root, name), text);
  return { root, files };
}

function rename(root: string, target: string, newName: string) {
  return spawnSync(process.execPath, [path.resolve("dist/src/cli.js"), "rename", target, newName, "--timeout", "90"], { cwd: root, encoding: "utf8", env: { ...process.env, ABLA_COMPILER: compiler as string } });
}

const skip = compiler === undefined ? "set ABLA_COMPILER to run the compiler integration gate" : false;

test("rename reaches an unaliased importer, an aliased importer and a member call in other modules", { skip, timeout: 180_000 }, async (context) => {
  const { root } = await project();
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const function_ = rename(root, "lib.ab#answer", "reply");
  assert.equal(function_.status, 0, function_.stderr);
  assert.match(function_.stdout, /^\+fun reply: int = 42$/mu);
  assert.match(function_.stdout, /^\+fun twice: int = reply\(\) \* 2$/mu);
  assert.match(function_.stdout, /^\+ {4}val b = l\.Box\(l\.reply\(\)\)$/mu);
  const method = rename(root, "lib.ab#Box.get", "fetch");
  assert.equal(method.status, 0, method.stderr);
  assert.match(method.stdout, /^\+ {4}fun fetch: int = this\.value$/mu);
  assert.match(method.stdout, /^\+ {4}b\.fetch\(\) \+ twice\(\)$/mu);
  const type = rename(root, "lib.ab#Box", "Crate");
  assert.equal(type.status, 0, type.stderr);
  assert.match(type.stdout, /^\+ {4}val b = l\.Crate\(l\.answer\(\)\)$/mu);
});

test("references of a declaration list every module that uses it, whatever the import alias", { skip, timeout: 180_000 }, async (context) => {
  const { root, files } = await project();
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const uri = pathToFileURL(path.join(root, "lib.ab")).href;
  const { request } = await connect(context, root, uri, files["lib.ab"] as string);
  let locations: Array<{ uri: string }> = [];
  for (let attempt = 0; attempt < 60 && locations.length < 3; attempt += 1) {
    const reply = await request("textDocument/references", { textDocument: { uri }, position: { line: 0, character: 5 }, context: { includeDeclaration: true } });
    locations = (reply.result ?? []) as typeof locations;
    if (locations.length < 3) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.deepEqual(locations.map((location) => path.basename(new URL(location.uri).pathname)).sort(), ["lib.ab", "main.ab", "plain.ab"]);
});

test("willRenameFiles rewrites the imports of every importer", { skip, timeout: 180_000 }, async (context) => {
  const { root, files } = await project();
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const uri = pathToFileURL(path.join(root, "main.ab")).href;
  const { request } = await connect(context, root, uri, files["main.ab"] as string);
  const lib = pathToFileURL(path.join(root, "lib.ab")).href;
  const moved = pathToFileURL(path.join(root, "core", "lib2.ab")).href;
  let changes: Record<string, Array<{ newText: string }>> = {};
  for (let attempt = 0; attempt < 40 && Object.keys(changes).length < 2; attempt += 1) {
    const reply = await request("workspace/willRenameFiles", { files: [{ oldUri: lib, newUri: moved }] });
    changes = ((reply.result as { changes?: typeof changes } | null)?.changes) ?? {};
    if (Object.keys(changes).length < 2) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const byFile = Object.fromEntries(Object.entries(changes).map(([file, edits]) => [path.basename(new URL(file).pathname), edits.map((edit) => edit.newText)]));
  assert.deepEqual(byFile, { "main.ab": ["core/lib2.ab"], "plain.ab": ["core/lib2.ab"] });
});

async function labels(context: import("node:test").TestContext, lib: string, caller: string, overlay?: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "abla-label-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, "abla.toml"), 'name = "labels"\nentry = "lib.ab"\n');
  await fs.writeFile(path.join(root, "lib.ab"), lib);
  await fs.writeFile(path.join(root, "caller.ab"), caller);
  const uri = pathToFileURL(path.join(root, "lib.ab")).href;
  const {request, notify} = await connect(context, root, uri, lib);
  if (overlay !== undefined) notify("textDocument/didOpen", {textDocument:{
    uri: pathToFileURL(path.join(root, "caller.ab")).href, languageId:"abla", version:1, text:overlay,
  }});
  const renameAt = async (needle: string, newName: string) => {
    const prefix = lib.slice(0, lib.indexOf(needle) + needle.length - 1).split("\n");
    const position = {line:prefix.length - 1, character:prefix.at(-1)!.length};
    for (let i = 0; i < 80; ++i) {
      const hover = await request("textDocument/hover", {textDocument:{uri}, position});
      if (JSON.stringify(hover.result ?? "").includes("**compiler**")) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return request("textDocument/rename", {textDocument:{uri}, position, newName});
  };
  return {root, renameAt};
}

const method = "class Tile(val side: int) {\n    fun scale(factor: int = 2): int = factor * side\n}\n";
const use = 'import "lib.ab"\nfun main: int = Tile(side = 3).scale(factor = 4)\n';

test("label: a label the argument scanner cannot prove gives a location, never a partial edit", {skip}, async context => {
  const {renameAt} = await labels(context, method, use.replace("factor =", "factor /* units */ ="));
  const reply = await renameAt("scale(factor", "changed");
  assert.match(reply.error?.message ?? "", /caller\.ab:2/);
  assert.equal(reply.result, undefined);
});

test("a malformed unsaved caller blocks renaming a parameter", {skip}, async context => {
  const {renameAt} = await labels(context, method, use.replace("factor = 4", ""), use.replace("4)", "4"));
  const response = await renameAt("scale(factor", "changed");
  assert.ok(response.error?.message.includes("caller.ab"), JSON.stringify(response));
  assert.equal(response.result, undefined);
});

test("interface: refuse either side of a method family", {skip}, async context => {
  const lib = "interface Shape { fun scale(factor: int): int }\n" +
    "class Tile(val side: int) : Shape { fun scale(factor: int): int = factor * side }\n";
  const {renameAt} = await labels(context, lib, use);
  for (const prefix of ["interface Shape { fun scale", "class Tile(val side: int) : Shape { fun scale"]) {
    for (const suffix of ["", "(factor"]) {
      const result = await renameAt(prefix + suffix, "changed");
      assert.ok(result.error, JSON.stringify(result));
    }
  }
});

async function applyAndBuild(root: string, reply: import("./lsp-client.js").Reply, files: Record<string, string>) {
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  const edits = (reply.result as import("vscode-languageserver/node").WorkspaceEdit).changes!;
  for (const [file, text] of Object.entries(files)) {
    const lines = text.split("\n");
    for (const {range:{start,end}, newText} of [...(edits[pathToFileURL(path.join(root,file)).href] ?? [])]
      .sort((a,b) => b.range.start.line-a.range.start.line || b.range.start.character-a.range.start.character)) {
      assert.equal(start.line, end.line);
      const old = lines[start.line]!;
      lines[start.line] = old.slice(0,start.character) + newText + old.slice(end.character);
    }
    await fs.writeFile(path.join(root,file), lines.join("\n"));
  }
  const build = spawnSync(compiler!, ["--emit-llvm", "caller.ab"], {cwd:root, encoding:"utf8", stdio:["ignore","ignore","pipe"]});
  assert.equal(build.status, 0, build.stderr);
  return fs.readFile(path.join(root,"caller.ab"),"utf8");
}

test("a named caller outside the entry must never get a partial rename", {skip}, async context => {
  const {root, renameAt} = await labels(context, method, use);
  for (const needle of ["scale(factor", "val side"]) {
    const reply = await renameAt(needle, "changed");
    const result = await applyAndBuild(root, reply, {"lib.ab":method, "caller.ab":use});
    assert.equal(result, use.replace(needle.endsWith("side") ? "side" : "factor", "changed"));
    await fs.writeFile(path.join(root,"caller.ab"),use);
    await fs.writeFile(path.join(root,"lib.ab"),method);
  }
});

test("label: overloads, unrelated function, default and shadowed name in an unsaved overlay", {skip}, async context => {
  const lib = "fun make(mark: int = 0): int = mark\nfun make(mark: string): string = mark\nfun other(mark: int): int = mark\n";
  const caller = 'import "lib.ab"\nfun main: int {\n    val mark = 3\n    val v = make(mark = "s")\n    make(mark = mark) + other(mark = mark) + make()\n}\n';
  const {root, renameAt} = await labels(context, lib, 'import "lib.ab"\nfun main: int = make(1)\n', caller);
  const reply = await renameAt("make(mark", "changed");
  const result = await applyAndBuild(root,reply,{"lib.ab":lib,"caller.ab":caller});
  assert.equal(result, caller.replace("make(mark = mark)", "make(changed = mark)"));
});

test("closed: enum cases and members reached only from a side file", {skip}, async context => {
  // The oldest supported compiler has no enums; it still renames the member.
  const probe = await fs.mkdtemp(path.join(os.tmpdir(), "abla-enum-"));
  await fs.writeFile(path.join(probe,"enum.ab"),"enum Tone { Low, High }\nfun main: int = Tone.Low.value\n");
  const enums = spawnSync(compiler!, ["--emit-llvm", "enum.ab"], {cwd:probe, stdio:"ignore"}).status === 0;
  await fs.rm(probe,{recursive:true,force:true});
  assert.ok(enums || !process.env.ABLA_COMPILER_GRAPH, "a graph compiler has enums");
  const lib = method + (enums ? "enum Tone { Low, High }\n" : "");
  const caller = 'import "lib.ab"\nfun main: int = Tile(2).scale()' + (enums ? " + Tone.Low.value" : "") + "\n";
  const {root, renameAt} = await labels(context,lib,caller);
  const targets: Array<[string,string]> = [["fun scale","scale"]];
  if (enums) targets.unshift(["Tone { Low","Low"]);
  for (const [needle, name] of targets) {
    const reply = await renameAt(needle,"changed");
    const result = await applyAndBuild(root,reply,{"lib.ab":lib,"caller.ab":caller});
    assert.equal(result,caller.replace(name,"changed"));
    await fs.writeFile(path.join(root,"caller.ab"),caller);
    await fs.writeFile(path.join(root,"lib.ab"),lib);
  }
});

test("parameter: rename inside a primary entry with named and positional arguments", {skip}, async context => {
  const lib = method + "fun answer(): int = Tile(1).scale(factor = 3) + Tile(2).scale(4)\n";
  const {root, renameAt} = await labels(context,lib,use);
  const reply = await renameAt("scale(factor","changed");
  await applyAndBuild(root,reply,{"lib.ab":lib,"caller.ab":use});
  assert.equal(await fs.readFile(path.join(root,"lib.ab"),"utf8"),lib.replaceAll("factor","changed"));
});

test("comment and string mentions do not exhaust the caller limit", {skip}, async context => {
  const {root, renameAt} = await labels(context, method, use);
  for (let n=0; n<6; n++) await fs.writeFile(path.join(root,"other"+n+".ab"),
    'fun note(): string = "scale" // scale(x)\n');
  const reply = await renameAt("fun scale","multiply");
  const result = await applyAndBuild(root, reply, {"lib.ab":method,"caller.ab":use});
  assert.equal(result,use.replace("scale","multiply"));
  assert.equal(Object.keys((reply.result as import("vscode-languageserver/node").WorkspaceEdit).changes!).length,2);
});
