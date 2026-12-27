import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { CompilerClient, CompilerProtocolError } from "../src/compiler-client.js";
import { CompilerWorkspace, SupersededAnalysis } from "../src/compiler-workspace.js";
import type { CompilerAnalyzeParams, CompilerDocumentParams, CompilerPositionParams, CompilerWorkspaceSnapshot } from "../src/compiler-protocol.js";
import { WorkspaceIndex } from "../src/index.js";
import type { AblaSymbol } from "../src/model.js";
import { AdvancedRefactors } from "../src/refactors.js";
import { SyntaxAnalyzer } from "../src/source.js";
const uri = pathToFileURL(path.resolve("/workspace/main.ab")).href;
const capabilities = ["module-graph-analysis-v1", "no-eval-ct", "analysis-queries-v1", "analysis-fields-v1"];
function deferred() {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
class FakeTransport {
  revision = 0;
  text = "fun main: int = 0\n";
  analyses: CompilerAnalyzeParams[] = [];
  beforeAnalyze: (() => Promise<void>) | undefined;
  beforeHover: (() => Promise<void>) | undefined;
  /** How many more answers say `deferred`. */
  defer = 0;
  async analyze(params: CompilerAnalyzeParams): Promise<CompilerWorkspaceSnapshot> {
    this.analyses.push(params); await this.beforeAnalyze?.();
    const partial = params.fields !== undefined;
    const deferring = this.defer > 0; if (deferring) this.defer -= 1;
    return { revision: `${this.revision}`, analysisMode: "graph-v1", complete: true, pending: [],
      ...(deferring ? { deferred: ["outside-types"] } : {}),
      ...(partial ? { fields: params.fields } : {}),
      documents: [{ uri, version: this.revision, text: this.text, symbols: [], diagnostics: [], occurrences: [], ...(partial ? { occurrencesAvailable: false } : {}) }] };
  }
  async open(doc: CompilerDocumentParams): Promise<void> { this.revision = doc.version; this.text = doc.text; }
  async change(doc: CompilerDocumentParams): Promise<void> { return this.open(doc); }
  async close(): Promise<void> { this.revision += 1; }
  async hover(params: CompilerPositionParams) {
    await this.beforeHover?.();
    if (params.revision !== `${this.revision}`) throw new CompilerProtocolError("stale_revision", "changed");
    return { revision: `${this.revision}`, complete: true, pending: [], value: null };
  }
  async definition(params: CompilerPositionParams) { return this.hover(params); }
  async references(params: CompilerPositionParams) { return { ...(await this.hover(params)), value: [] }; }
}
test("a dot query follows its overlay, skips foreground analysis and drops superseded replies", async () => {
  const started = deferred(), release = deferred();
  class MemberTransport extends FakeTransport {
    async members(_uri: string, revision: string, offset: number, pending?: CompilerDocumentParams) {
      assert.equal(this.text, pending?.text);
      assert.equal(revision, String(this.revision - 1));
      assert.equal(offset, pending?.text.length);
      if (pending?.version === 3) { started.resolve(); await release.promise; }
      return { receiver: { type: "Item" }, items: [] };
    }
  }
  const fake = new MemberTransport();
  const worker = new CompilerWorkspace(fake, { roots: [], capabilities, accept: () => {} });
  try {
    await worker.update("open", { uri, version: 1, text: "item.name" });
    await worker.ensure(uri);
    const change = worker.update("change", { uri, version: 2, text: "item." });
    const answer = await worker.pendingMembers(uri, 2, 5);
    await change;
    assert.equal(answer?.receiver.type, "Item");
    assert.equal(fake.analyses.length, 1);
    await worker.ensure(uri);
    await worker.update("change", { uri, version: 3, text: "next." });
    const late = worker.pendingMembers(uri, 3, 5);
    await started.promise;
    worker.invalidate();
    release.resolve();
    assert.equal(await late, null);
  } finally { release.resolve(); worker.dispose(); }
});

test("worker coalesces edits behind one analysis and never accepts the obsolete view", async () => {
  const fake = new FakeTransport(); const started = deferred(); const release = deferred();
  fake.beforeAnalyze = async () => { if (fake.analyses.length === 1) { started.resolve(); await release.promise; } };
  const accepted: string[] = [];
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities, accept: (snapshot) => accepted.push(snapshot.revision) });
  try {
    workspace.schedule(0); await started.promise;
    const updates = Array.from({ length: 20 }, (_, i) => workspace.update("change", { uri, version: i + 1, text: `fun main: int = ${i}\n` }));
    release.resolve(); await Promise.all(updates); await workspace.ensure();
    assert.equal(fake.analyses.length, 2);
    assert.deepEqual(accepted, ["20"]);
    await workspace.ensure(undefined, true);
    assert.equal(fake.analyses.length, 3);
    assert.equal(fake.analyses[2]?.fields, undefined);
    await workspace.ensure(); assert.equal(fake.analyses.length, 3);
  } finally { workspace.dispose(); }
});
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
test("an answer that defers work gets one more analyze once edits stop", async () => {
  const fake = new FakeTransport(); fake.defer = 1;
  const accepted: string[] = [];
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities, accept: (s) => accepted.push(s.revision), deferredDelay: 10 });
  try {
    await workspace.ensure(uri); assert.equal(fake.analyses.length, 1);
    await settle(60);
    assert.equal(fake.analyses.length, 2, "the deferred work was asked for");
    assert.deepEqual(accepted, ["0", "0"]);
    await settle(60);
    assert.equal(fake.analyses.length, 2, "an answer that defers nothing is not followed");
  } finally { workspace.dispose(); }
});
test("outside type diagnostics get a short quiet period by default", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = new FakeTransport(); fake.defer = 1;
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities, accept: () => undefined });
  try {
    await workspace.ensure(uri);
    context.mock.timers.tick(74);
    assert.equal(fake.analyses.length, 1);
    context.mock.timers.tick(1);
    await workspace.ensure(uri);
    assert.equal(fake.analyses.length, 2);
  } finally { workspace.dispose(); }
});
test("an edit before the quiet period ends cancels the follow-up; its own answer may defer again", async () => {
  const fake = new FakeTransport(); fake.defer = 2;
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities, accept: () => undefined, deferredDelay: 40 });
  try {
    await workspace.ensure(uri);
    await workspace.update("change", { uri, version: 1, text: "fun main: int = 1\n" }); await workspace.ensure(uri);
    assert.equal(fake.analyses.length, 2);
    await settle(150);
    assert.equal(fake.analyses.length, 3, "one follow-up, for the edit, none for the obsolete answer");
  } finally { workspace.dispose(); }
});
test("a compiler that never defers (an old one) gets no extra analyses", async () => {
  const fake = new FakeTransport();
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities, accept: () => undefined, deferredDelay: 10 });
  try { await workspace.ensure(uri); await settle(60); assert.equal(fake.analyses.length, 1); } finally { workspace.dispose(); }
});
test("resolve asks the compiler only when it advertises analysis-resolve-v1, and a stale revision gives null", async () => {
  const symbol: AblaSymbol = { id: "abla:/workspace/main.ab#main()", name: "main", kind: "function", uri, range: { start: 0, end: 4 },
    selectionRange: { start: 4, end: 8 }, detail: "fun main: int", topLevel: true, documentation: "The entry." };
  const calls: unknown[] = [];
  let stale = false;
  const fake = Object.assign(new FakeTransport(), {
    async resolve(params: { id: string; revision?: string }) {
      calls.push(params);
      if (stale) throw new CompilerProtocolError("stale_revision", "moved on");
      return { revision: params.revision ?? "0", complete: true, pending: [], value: params.id === symbol.id ? symbol : null };
    },
  });
  const plain = new CompilerWorkspace(fake, { roots: [], capabilities, accept: () => undefined });
  const resolving = new CompilerWorkspace(fake, { roots: [], capabilities: [...capabilities, "analysis-resolve-v1"], accept: () => undefined });
  try {
    assert.equal(plain.resolvable, false);
    assert.equal(await plain.resolve(symbol.id), null);
    assert.equal(calls.length, 0, "a compiler without the capability is never asked");
    assert.equal(resolving.resolvable, true);
    await resolving.ensure(uri);
    assert.equal((await resolving.resolve(symbol.id))?.documentation, "The entry.");
    assert.deepEqual(calls[0], { id: symbol.id, revision: "0" }, "the revision the editor holds is sent");
    assert.equal(await resolving.resolve("abla:/nowhere#none()"), null);
    stale = true;
    assert.equal(await resolving.resolve(symbol.id), null, "a stale revision resolves to nothing");
  } finally { plain.dispose(); resolving.dispose(); }
});
test("a transport without resolve is not resolvable whatever the capabilities", () => {
  const workspace = new CompilerWorkspace(new FakeTransport(), { roots: [], capabilities: [...capabilities, "analysis-resolve-v1"], accept: () => undefined });
  try { assert.equal(workspace.resolvable, false); } finally { workspace.dispose(); }
});
test("worker refreshes once on a stale disk revision", async () => {
  const fake = new FakeTransport();
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities, accept: () => undefined });
  try {
    await workspace.ensure(uri); fake.revision += 1;
    assert.equal((await workspace.position("query/hover", uri, 0)).revision, "1");
    assert.equal(fake.analyses.length, 2);
  } finally { workspace.dispose(); }
});
test("a refresh queued before an edit cannot publish the old buffer as the new revision", async () => {
  const fake = new FakeTransport(); const started = deferred(); const release = deferred();
  const accepted: number[] = [];
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities,
    accept: snapshot => accepted.push(snapshot.documents[0]?.version ?? -1) });
  try {
    await workspace.update("open", { uri, version: 1, text: fake.text });
    await workspace.ensure(uri);
    fake.beforeHover = async () => { started.resolve(); await release.promise; };
    const position = workspace.position("query/hover", uri, 0);
    const superseded = assert.rejects(position, SupersededAnalysis);
    await started.promise;
    const queued = workspace.ensure(uri, false, true);
    const changed = workspace.update("change", { uri, version: 2, text: "fun changed: int = 1\n" });
    release.resolve();
    await Promise.all([superseded, changed]);
    assert.equal((await queued).documents[0]?.version, 2);
    assert.deepEqual(accepted, [1, 2]);
  } finally { workspace.dispose(); }
});
test("a positional reply is discarded if its source was edited while it ran", async () => {
  const fake = new FakeTransport(); const started = deferred(); const release = deferred();
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities, accept: () => undefined });
  try {
    await workspace.update("open", { uri, version: 1, text: fake.text }); await workspace.ensure(uri);
    fake.beforeHover = async () => { started.resolve(); await release.promise; };
    const query = workspace.position("query/hover", uri, 0); await started.promise;
    const update = workspace.update("change", { uri, version: 2, text: "fun changed: int = 1\n" });
    release.resolve(); await assert.rejects(query, SupersededAnalysis); await update;
  } finally { workspace.dispose(); }
});
test("legacy transport never receives graph roots or projections", async () => {
  const fake = new FakeTransport();
  const workspace = new CompilerWorkspace(fake, { roots: ["/workspace"], capabilities: [], accept: () => undefined });
  try { await workspace.ensure(uri); assert.deepEqual(fake.analyses, [{}]); assert.equal(workspace.queries, false); }
  finally { workspace.dispose(); }
});
test("partial facts cannot prove a rename, reference set or dead declaration", () => {
  const index = new WorkspaceIndex(new SyntaxAnalyzer());
  const syntax = index.upsert(uri, 1, "fun _unused: int = 0\n");
  index.upsertAnalysis({ ...syntax, authority: "compiler", occurrences: [], occurrencesAvailable: false, analysisComplete: true });
  assert.equal(index.rename({ uri, position: { line: 0, character: 5 }, newName: "next" }).ok, false);
  assert.equal(new AdvancedRefactors(index).removeDeadCode({ aggressive: true }).ok, false);
  const symbol = index.symbols()[0]; assert.ok(symbol);
  assert.throws(() => index.references({ symbol, analysis: index.document(uri) ?? syntax }), /not been loaded/);
  index.upsertAnalysis({ ...syntax, authority: "compiler", analysisComplete: false });
  assert.equal(new AdvancedRefactors(index).removeDeadCode({ aggressive: true }).ok, false);
});

test("disposing the worker prevents an in-flight view from being accepted", async () => {
  const fake = new FakeTransport(); const started = deferred(); const release = deferred();
  fake.beforeAnalyze = async () => { started.resolve(); await release.promise; };
  const accepted: string[] = [];
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities, accept: (snapshot) => accepted.push(snapshot.revision) });
  const pending = workspace.ensure(); await started.promise; workspace.dispose(); release.resolve();
  await assert.rejects(pending, /closed/); assert.deepEqual(accepted, []);
});

test("a pending full-fact consumer upgrades the refresh instead of fetching both views", async () => {
  const fake = new FakeTransport();
  const workspace = new CompilerWorkspace(fake, { roots: [], capabilities, accept: () => undefined });
  try {
    const summary = workspace.ensure(); const full = workspace.ensure(undefined, true);
    await Promise.all([summary, full]);
    assert.equal(fake.analyses.length, 1); assert.equal(fake.analyses[0]?.fields, undefined);
  } finally { workspace.dispose(); }
});

test("ownership layer ignores unsupported compilers and drops a save overtaken by a dependency edit", async () => {
  const started = deferred(), release = deferred();
  const fake = Object.assign(new FakeTransport(), {
    async ownership(params: { uri: string; version: number; revision: string }) {
      started.resolve();
      await release.promise;
      return { ...params, phase: "ownership", checked: true, diagnostics: [] } as const;
    },
  });
  const old = new CompilerWorkspace(fake, { roots: [], capabilities, accept() {} });
  assert.equal(await old.savedOwnership(uri, 0), undefined);
  assert.equal(fake.analyses.length, 0);
  old.dispose();
  const accepted: string[] = [];
  const worker = new CompilerWorkspace(fake, { roots: [], capabilities: [...capabilities, "analysis-ownership-v1"],
    accept: snapshot => accepted.push(snapshot.revision) });
  try {
    await worker.update("open", { uri, version: 1, text: fake.text });
    await worker.ensure(uri);
    const save = worker.savedOwnership(uri, 1);
    await started.promise;
    assert.deepEqual(accepted, ["1"]);
    assert.equal(fake.analyses.length, 1);
    worker.invalidate();
    release.resolve();
    assert.equal(await save, undefined);
  } finally { release.resolve(); worker.dispose(); }
});
