import type { AblaSymbol } from "./model.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { analysisEnvironment, compilerVersionText } from "./compiler-environment.js";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { resolveExecutable } from "./executable-path.js";
import {
  compilerProtocolVersion,
  isCompilerResponse,
  type CompilerAnalyzeParams,
  type CompilerCloseDocumentParams,
  type CompilerDocumentParams,
  type CompilerInitializeParams,
  type CompilerOwnershipParams,
  type CompilerOwnershipResult,
  type CompilerInitializeResult,
  type CompilerMethod,
  type CompilerRequest,
  type CompilerResolveParams,
  type CompilerResponse,
  type CompilerValidateEditParams,
  type CompilerValidateEditResult,
  type CompilerWorkspaceSnapshot,
  type CompilerWireSnapshot,
  type CompilerDocumentSnapshot,
  type CompilerPositionParams,
  type CompilerQueryResult,
  type CompilerLocation,
  type CompilerHover,
  type CompilerMembers,
  type CompilerImportable,
  type CompilerHierarchyMethod,
} from "./compiler-protocol.js";
import { normalizeCompilerSnapshot, normalizeDiagnostics, Utf8OffsetMap, compilerUriKey, normalizePending } from "./encoding.js";

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
  readonly cleanup: () => void;
}

export interface CompilerClientOptions {
  readonly executable: string;
  readonly arguments?: readonly string[];
  /** The compiler's working directory: the system's temporary directory unless given (never the workspace, see src/executable-path.ts). */
  readonly cwd?: string;
  readonly environment?: Readonly<Record<string, string>>;
  /** The workspace folders: a compiler found on PATH inside one is not run. */
  readonly workspaceRoots?: readonly string[];
  /** An absolute executable inside a workspace folder is not run either (a path from the editor's initialization options). */
  readonly absoluteOutsideWorkspace?: boolean;
  readonly log?: (message: string) => void;
  readonly onExit?: (error: Error) => void;
}

export class CompilerProtocolError extends Error {
  readonly code: string;
  readonly data: unknown;

  constructor(code: string, message: string, data?: unknown) {
    super(message);
    this.name = "CompilerProtocolError";
    this.code = code;
    this.data = data;
  }
}
interface Destination { readonly uri: string; readonly map: Utf8OffsetMap; readonly text?: string }
export class CompilerClient {
  readonly #options: CompilerClientOptions;
  readonly #pending = new Map<number, PendingRequest>();
  #process: ChildProcessWithoutNullStreams | undefined;
  #nextId = 1;
  #stopping = false;
  #sourceRevision: string | undefined;
  #document = false;
  #members = false;
  #memberEdit = false;
  #importable = false;
  #missingImports = false;
  #format = false;
  readonly #sources = new Map<string, { readonly uri: string; readonly map: Utf8OffsetMap }>();
  // graph-v2 `since`: the last answer held (normalized), the revision and the fields it was asked with, and whether the compiler offers it.
  #since = false;
  readonly #held = new Map<string, CompilerDocumentSnapshot>();
  #heldRevision: string | undefined;
  #heldFields: string | undefined;

  constructor(options: CompilerClientOptions) {
    this.#options = options;
  }

  async start(params: CompilerInitializeParams): Promise<CompilerInitializeResult> {
    if (this.#process !== undefined) throw new Error("compiler client is already started");
    this.#stopping = false;
    this.#sourceRevision = undefined;
    this.#members = false;
    this.#importable = false;
    this.#missingImports = false;
    this.#format = false;
    this.#sources.clear();
    this.#since = false; this.#held.clear(); this.#heldRevision = undefined; this.#heldFields = undefined;
    const environment = { ...process.env, ...this.#options.environment };
    const executable = resolveExecutable(this.#options.executable, { environment, workspaceRoots: this.#options.workspaceRoots ?? [], absoluteOutsideWorkspace: this.#options.absoluteOutsideWorkspace === true });
    if (executable === undefined) throw new Error(`compiler ${JSON.stringify(this.#options.executable)} not found: a name is looked up on PATH (absolute entries, outside the workspace), a path must be absolute${this.#options.absoluteOutsideWorkspace === true ? " and outside the workspace" : ""}`);
    // On macOS a compiler before 0.2.69 faults at its first freeze: it is started with the freeze off (src/compiler-environment.ts), for every user of this client.
    const platformEnvironment = process.platform === "darwin"
      ? analysisEnvironment(process.platform, compilerVersionText(executable), environment)
      : {};
    if (platformEnvironment.ABLA_ANALYSIS_FREEZE !== undefined) this.#options.log?.("macOS: this ablac is older than 0.2.69: starting it with ABLA_ANALYSIS_FREEZE=0");
    const child = spawn(
      executable,
      [...(this.#options.arguments ?? ["analyze", "--stdio"])],
      {
        cwd: this.#options.cwd ?? tmpdir(),
        env: { ...process.env, ...platformEnvironment, ...this.#options.environment },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.#process = child;
    createInterface({ input: child.stdout }).on("line", (line) => this.#handleLine(line));
    createInterface({ input: child.stderr }).on("line", (line) => {
      this.#options.log?.(line);
    });
    child.once("error", (error) => this.#failAll(error));
    child.once("exit", (code, signal) => {
      this.#process = undefined;
      if (!this.#stopping) {
        const error = new Error(
          `compiler analysis service exited (${code ?? signal ?? "unknown"})`,
        );
        this.#failAll(error);
        this.#options.onExit?.(error);
      }
    });
    const initialized = await this.request<CompilerInitializeResult>("initialize", params);
    this.#since = params.analysisMode === "graph-v2" && initialized.capabilities.includes("analysis-since-v1");
    this.#document = initialized.capabilities.includes("analysis-document-v1");
    this.#members = initialized.capabilities.includes("analysis-members-v1");
    this.#memberEdit = initialized.capabilities.includes("analysis-member-edit-v1");
    this.#importable = initialized.capabilities.includes("analysis-importable-v1");
    this.#missingImports = initialized.capabilities.includes("analysis-missing-imports-v1");
    this.#format = initialized.capabilities.includes("format-v1");
    return initialized;
  }

  open(params: CompilerDocumentParams, signal?: AbortSignal): Promise<void> {
    return this.request<void>("document/open", params, signal);
  }

  change(params: CompilerDocumentParams, signal?: AbortSignal): Promise<void> {
    return this.request<void>("document/change", params, signal);
  }

  close(params: CompilerCloseDocumentParams, signal?: AbortSignal): Promise<void> {
    return this.request<void>("document/close", params, signal);
  }

  async analyze(
    params: CompilerAnalyzeParams = {},
    signal?: AbortSignal,
  ): Promise<CompilerWorkspaceSnapshot> {
    // A full answer also covers the normal diagnostics projection after
    // navigation. Never widen a projection without fetching the missing rows.
    const fields = JSON.stringify(params.fields ?? null);
    const narrow = this.#heldFields === "null" && fields === '["diagnostics","symbols"]';
    const delta = this.#since && this.#heldRevision !== undefined && (this.#heldFields === fields || narrow);
    const snapshot = await this.request<CompilerWireSnapshot>(
      "analyze",
      delta ? { ...params, since: this.#heldRevision } : params,
      signal,
    );
    if (delta && snapshot.full === false && this.#canMerge(snapshot)) return this.#merge(snapshot, fields, narrow);
    if (delta && snapshot.full === false) {
      // A delta that does not fit what is held (it should not happen): start again from a whole answer.
      this.#held.clear(); this.#heldRevision = undefined;
      return this.analyze(params, signal);
    }
    this.#sourceRevision = snapshot.revision;
    this.#sources.clear();
    for (const document of snapshot.documents) {
      this.#sources.set(compilerUriKey(document.uri), { uri: document.uri, map: new Utf8OffsetMap(document.text) });
    }
    const normalized = normalizeCompilerSnapshot(withoutDelta(snapshot), new Map([...this.#sources].map(([uri, source]) => [uri, source.map])));
    this.#remember(normalized, fields);
    return normalized;
  }

  #remember(snapshot: CompilerWorkspaceSnapshot, fields: string): void {
    this.#held.clear();
    if (!this.#since) return;
    for (const document of snapshot.documents) this.#held.set(compilerUriKey(document.uri), document);
    this.#heldRevision = snapshot.revision; this.#heldFields = fields;
  }

  /** Every document the compiler calls unchanged is one held. */
  #canMerge(snapshot: CompilerWireSnapshot): boolean {
    return (snapshot.unchanged ?? []).every((uri) => this.#held.has(compilerUriKey(uri)));
  }

  /** The answer held, brought up to date by a delta: unchanged documents kept as they are, changed ones normalized, removed ones gone. */
  #merge(snapshot: CompilerWireSnapshot, fields: string, narrow: boolean): CompilerWorkspaceSnapshot {
    for (const uri of snapshot.removed ?? []) { this.#sources.delete(compilerUriKey(uri)); }
    for (const document of snapshot.documents) {
      this.#sources.set(compilerUriKey(document.uri), { uri: document.uri, map: new Utf8OffsetMap(document.text) });
    }
    const maps = new Map([...this.#sources].map(([uri, source]) => [uri, source.map]));
    const changed = normalizeCompilerSnapshot(withoutDelta(snapshot), maps);
    const replaced = new Map(changed.documents.map((document) => [compilerUriKey(document.uri), document]));
    const gone = new Set((snapshot.removed ?? []).map(compilerUriKey));
    const documents: CompilerDocumentSnapshot[] = [];
    for (const [key, held] of this.#held) {
      if (gone.has(key)) continue;
      documents.push(replaced.get(key) ?? (narrow ? { ...held, occurrences: [], occurrencesAvailable: false } : held));
      replaced.delete(key);
    }
    for (const document of replaced.values()) documents.push(document);
    const merged: CompilerWorkspaceSnapshot = { ...changed, documents };
    this.#sourceRevision = merged.revision;
    this.#remember(merged, fields);
    return merged;
  }

  async ownership(params: CompilerOwnershipParams): Promise<CompilerOwnershipResult> {
    const reply = await this.request<CompilerOwnershipResult>("query/ownership", params);
    if (reply.phase !== "ownership" || reply.uri !== params.uri || reply.version !== params.version ||
        reply.revision !== params.revision || reply.revision !== this.#sourceRevision) {
      throw new CompilerProtocolError("stale_revision", "ownership reply does not match the saved document");
    }
    if (!reply.checked) return reply;
    const diagnostics = normalizeDiagnostics(reply.diagnostics, this.#source(params.uri).map, key => this.#sources.get(key)?.map);
    return { ...reply, diagnostics };
  }

  async definition(params: CompilerPositionParams, signal?: AbortSignal): Promise<CompilerQueryResult<AblaSymbol | null>> {
    const result = await this.request<CompilerQueryResult<AblaSymbol | null>>("query/definition", params, signal);
    this.#checkQueryRevision(params, result.revision);
    const source = result.value && await this.#destination(result.value.uri, result, signal);
    return this.#queryResult(params, source?.text === undefined ? result : { ...result, sources: [{uri: source.uri, text: source.text}] },
      result.value && source ? this.#mappedSymbol(result.value, source) : null);
  }

  /** query/resolve: one symbol by id with its documentation, signature (detail) and module (uri), for completionItem/resolve. */
  async resolve(params: CompilerResolveParams, signal?: AbortSignal): Promise<CompilerQueryResult<AblaSymbol | null>> {
    const result = await this.request<CompilerQueryResult<AblaSymbol | null>>("query/resolve", params, signal);
    if (params.revision !== undefined && result.revision !== params.revision) {
      throw new CompilerProtocolError("stale_revision", "resolve revision is stale");
    }
    return { ...result, value: result.value === null ? null : this.#symbol(result.value) };
  }

  async hover(params: CompilerPositionParams, signal?: AbortSignal): Promise<CompilerQueryResult<CompilerHover | null>> {
    const result = await this.request<CompilerQueryResult<CompilerHover | null>>("query/hover", params, signal);
    this.#checkQueryRevision(params, result.revision);
    const symbol = result.value?.symbol;
    const source = symbol && await this.#destination(symbol.uri, result, signal);
    const value = result.value === null ? null : {
      ...result.value, range: this.#source(params.uri).map.range(result.value.range),
      symbol: symbol && source ? this.#mappedSymbol(symbol, source) : null,
    };
    return this.#queryResult(params, result, value);
  }

  /** query/supertypes, query/subtypes or query/implementations (analysis-hierarchy-v1): the compiler's symbols of the relation. */
  async hierarchy(method: CompilerHierarchyMethod, params: CompilerPositionParams, signal?: AbortSignal): Promise<CompilerQueryResult<readonly AblaSymbol[]>> {
    const result = await this.request<CompilerQueryResult<readonly AblaSymbol[]>>(method, params, signal);
    this.#checkQueryRevision(params, result.revision);
    return this.#queryResult(params, result, result.value.map((symbol) => this.#symbol(symbol)));
  }

  async references(params: CompilerPositionParams, signal?: AbortSignal): Promise<CompilerQueryResult<readonly CompilerLocation[]>> {
    const result = await this.request<CompilerQueryResult<readonly CompilerLocation[]>>("query/references", params, signal);
    this.#checkQueryRevision(params, result.revision);
    const locations: CompilerLocation[] = [];
    const extra = new Map<string, Destination | undefined>();
    let missingSource: string | undefined;
    for (const location of result.value) {
      const key = compilerUriKey(location.uri);
      if (!extra.has(key)) extra.set(key, await this.#destination(location.uri, result, signal));
      const source = extra.get(key);
      if (!source) { missingSource ??= location.uri; continue; }
      locations.push({ uri: source.uri, range: source.map.range(location.range) });
    }
    const sources = [...extra.values()].flatMap(s => s?.text === undefined ? [] : [{uri: s.uri, text: s.text}]);
    return this.#queryResult(params, { ...result, sources, ...(missingSource ? { missingSource } : {}) }, locations);
  }

  // Sources outside the entry are scoped to this query. Older compilers
  // can give us the destination text separately at the same revision.
  async #destination(uri: string, result: CompilerQueryResult<unknown>, signal?: AbortSignal): Promise<Destination | undefined> {
    const key = compilerUriKey(uri);
    const extra = result.sources?.find(s => compilerUriKey(s.uri) === key);
    if (extra) return { ...extra, map: new Utf8OffsetMap(extra.text) };
    const known = this.#sources.get(key);
    if (known || !this.#document) return known;
    try {
      const reply = await this.request<{ revision: string; document: CompilerDocumentSnapshot | null }>(
        "query/document", { uri, revision: result.revision }, signal);
      if (reply.revision !== result.revision) throw new CompilerProtocolError("stale_revision", "destination changed");
      const doc = reply.document;
      if (doc && compilerUriKey(doc.uri) === key) return { uri: doc.uri, text: doc.text, map: new Utf8OffsetMap(doc.text) };
    } catch (error) {
      if (signal?.aborted || !(error instanceof CompilerProtocolError) || error.code === "stale_revision") throw error;
    }
    return undefined;
  }

  #source(uri: string): { readonly uri: string; readonly map: Utf8OffsetMap } {
    const source = this.#sources.get(compilerUriKey(uri));
    if (source === undefined) throw new CompilerProtocolError("source_not_analyzed", `query source is unavailable: ${uri}`);
    return source;
  }

  #symbol(symbol: AblaSymbol): AblaSymbol {
    return this.#mappedSymbol(symbol, this.#source(symbol.uri));
  }

  #mappedSymbol(symbol: AblaSymbol, source: Destination): AblaSymbol {
    return { ...symbol, uri: source.uri, range: source.map.range(symbol.range), selectionRange: source.map.range(symbol.selectionRange) };
  }

  #checkQueryRevision(params: CompilerPositionParams, revision: string): void {
    if (revision !== params.revision || revision !== this.#sourceRevision) {
      throw new CompilerProtocolError("stale_revision", "query source revision is stale");
    }
  }

  #queryResult<Value>(params: CompilerPositionParams, result: CompilerQueryResult<unknown>, value: Value): CompilerQueryResult<Value> {
    this.#checkQueryRevision(params, result.revision);
    const maps = new Map([...this.#sources].map(([uri, source]) => [uri, source.map]));
    return { ...result, value, ...(result.pending === undefined ? {} : { pending: normalizePending(result.pending, maps) }) };
  }

  async members(uri: string, revision: string, offset: number, pending?: CompilerDocumentParams): Promise<CompilerMembers | null> {
    if (pending && !this.#memberEdit) return null;
    if (!this.#members || revision !== this.#sourceRevision) return null;
    const source = this.#source(uri);
    const answer = await this.request<CompilerMembers | null>("query/members", {
      uri, revision, ...(pending ? {
        offset: Buffer.byteLength(pending.text.slice(0, offset)), pendingVersion: pending.version,
      } : { offset: source.map.byteOffset(offset) }),
    });
    if (answer === null || revision !== this.#sourceRevision) return null;
    return { ...answer, items: answer.items.map(member => this.#normalizeImport(member, source.map)) };
  }

  async importable(uri: string, revision: string, prefix: string): Promise<readonly CompilerImportable[]> {
    if (!this.#importable || revision !== this.#sourceRevision) return [];
    const source = this.#source(uri);
    const answer = await this.request<{ items: CompilerImportable[] } | null>("query/importable", { uri, revision, prefix });
    // At the compiler's cap a second provider might have been omitted.
    if (!answer || answer.items.length >= 60 || revision !== this.#sourceRevision) return [];
    return answer.items.map(item => this.#normalizeImport(item, source.map));
  }

  #normalizeImport<T extends CompilerImportable>(item: T, map: Utf8OffsetMap) {
    const { import: edit, ...rest } = item;
    if (!edit) return rest;
    const offset = map.offset(edit.offset);
    if (map.byteOffset(offset) !== edit.offset) return rest;
    return { ...rest, import: { ...edit, offset } };
  }

  async missingImports(uri: string, revision: string): Promise<{ readonly offset: number; readonly newText: string } | null> {
    if (!this.#missingImports) return null;
    const edit = await this.request<{ readonly offset: number; readonly newText: string } | null>(
      "query/missingImports", { uri, revision },
    );
    if (edit === null || revision !== this.#sourceRevision) return null;
    return { ...edit, offset: this.#source(uri).map.offset(edit.offset) };
  }

  /** Whether the compiler formats documents (format-v1): `ablac fmt`'s formatter. */
  get formats(): boolean {
    return this.#format;
  }

  /**
   * `text` laid out by `ablac fmt`'s formatter at `width` columns, or null when the compiler does not offer format-v1.
   * Text that does not parse is refused: the promise rejects with a CompilerProtocolError whose code is format_refused.
   */
  async format(text: string, width: number, signal?: AbortSignal): Promise<string | null> {
    if (!this.#format) return null;
    const result = await this.request<{ readonly text: string; readonly changed: boolean }>("format", { text, width }, signal);
    return result.text;
  }

  async validate(
    params: CompilerValidateEditParams,
    signal?: AbortSignal,
  ): Promise<CompilerValidateEditResult> {
    const result = await this.request<CompilerValidateEditResult>(
      "refactor/validate",
      params,
      signal,
    );
    return result.snapshot === undefined
      ? result
      : { ...result, snapshot: normalizeCompilerSnapshot(result.snapshot) };
  }

  /** A request-scoped worker has no state to flush. Do not queue shutdown
   * behind the very request that timed out. */
  terminate(): Promise<void> {
    const child = this.#process;
    // close follows exit and closure of inherited pipes, including those
    // held by the analysis process behind the compiler launcher.
    const closed = child ? new Promise<void>(resolve => child.once("close", () => resolve())) : Promise.resolve();
    this.#stopping = true;
    this.#process?.kill("SIGKILL");
    this.#process = undefined;
    this.#failAll(new Error("compiler analysis service stopped"));
    return closed;
  }

  async stop(): Promise<void> {
    const child = this.#process;
    if (child === undefined) return;
    this.#stopping = true;
    try {
      await this.request<void>("shutdown", {});
    } finally {
      child.stdin.end();
      if (child.exitCode === null) child.kill("SIGTERM");
      this.#process = undefined;
      this.#failAll(new Error("compiler analysis service stopped"));
    }
  }

  request<Result>(
    method: CompilerMethod,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<Result> {
    const child = this.#process;
    if (child === undefined) return Promise.reject(new Error("compiler client is not started"));
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    const id = this.#nextId;
    this.#nextId += 1;
    const request: CompilerRequest = {
      schema: compilerProtocolVersion,
      id,
      method,
      params,
    };
    return new Promise<Result>((resolve, reject) => {
      const onAbort = (): void => {
        this.#write({
          schema: compilerProtocolVersion,
          method: "cancel",
          params: { id },
        });
        this.#pending.delete(id);
        reject(signal?.reason ?? new Error("compiler request cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        resolve: (value) => resolve(value as Result),
        reject,
        cleanup: () => signal?.removeEventListener("abort", onAbort),
      });
      this.#write(request);
    });
  }

  #write(message: object): void {
    const child = this.#process;
    if (child === undefined) return;
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  #handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#options.log?.(`ignored malformed compiler protocol line: ${line}`);
      return;
    }
    if (!isCompilerResponse(parsed)) {
      this.#options.log?.("ignored compiler response with an incompatible schema");
      return;
    }
    this.#settle(parsed);
  }

  #settle(response: CompilerResponse): void {
    const pending = this.#pending.get(response.id);
    if (pending === undefined) return;
    this.#pending.delete(response.id);
    pending.cleanup();
    if (response.error !== undefined) {
      pending.reject(
        new CompilerProtocolError(
          response.error.code,
          response.error.message,
          response.error.data,
        ),
      );
    } else pending.resolve(response.result);
  }

  #failAll(error: Error): void {
    for (const pending of this.#pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

/** `snapshot` without the fields of a delta (they are not part of the normalized model). */
function withoutDelta(snapshot: CompilerWireSnapshot): CompilerWireSnapshot {
  const { since: _since, full: _full, unchanged: _unchanged, removed: _removed, ...rest } = snapshot;
  return rest;
}
