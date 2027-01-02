import assert from "node:assert/strict";
import test from "node:test";
import { importRenameEdits } from "../src/editor-features.js";
import { canonicalUri, compilerUriKey } from "../src/encoding.js";
import { WorkspaceIndex } from "../src/index.js";
import { SyntaxAnalyzer } from "../src/source.js";

// One file, several spellings: VS Code writes `file:///c%3A/a%20%28b%29/x.ab`, ablac `file:///C:/…`, Node `file:///c:/a%20(b)/x.ab`.
const windows = { skip: process.platform === "win32" ? false : "drives are paths on Windows only" };
const root = process.platform === "win32" ? "file:///c%3A/work" : "file:///work";

test("a file has one key and one canonical URI whatever the editor escapes", () => {
  assert.equal(canonicalUri(`${root}/a%20%28b%29/x.ab`), canonicalUri(`${root}/a%20(b)/x.ab`));
  assert.equal(compilerUriKey(`${root}/a%20%28b%29/x.ab`), compilerUriKey(`${root}/a%20(b)/x.ab`));
  assert.equal(canonicalUri("untitled:Untitled-1"), "untitled:Untitled-1");
});

test("the spellings of a Windows drive are one file", windows, () => {
  const spellings = ["file:///c%3A/w/x.ab", "file:///C%3A/w/x.ab", "file:///c:/w/x.ab", "file:///C:/w/x.ab"];
  assert.equal(new Set(spellings.map(compilerUriKey)).size, 1);
  assert.deepEqual([...new Set(spellings.map(canonicalUri))], ["file:///C:/w/x.ab"]);
  const index = new WorkspaceIndex(new SyntaxAnalyzer());
  for (const uri of spellings) index.upsert(uri, 0, "fun once(): int = 1\n");
  assert.deepEqual(index.symbols("once").map((symbol) => symbol.uri), ["file:///C:/w/x.ab"]);
  const edits = importRenameEdits([{ uri: "file:///C:/w/main.ab", text: 'import "x.ab"\n' }], [{ oldUri: "file:///c%3A/w/x.ab", newUri: "file:///c%3A/w/sub/y.ab" }]);
  assert.deepEqual([...edits].map(([uri, list]) => [uri, list.map((edit) => edit.newText)]), [["file:///C:/w/main.ab", ["sub/y.ab"]]]);
});

test("moving a file whose folder the editor escapes differently rewrites its importers", () => {
  const edits = importRenameEdits([{ uri: `${root}/a%20(b)/main.ab`, text: 'import "x.ab"\n' }], [{ oldUri: `${root}/a%20%28b%29/x.ab`, newUri: `${root}/a%20%28b%29/y.ab` }]);
  assert.deepEqual([...edits.values()].flat().map((edit) => edit.newText), ["y.ab"]);
});
