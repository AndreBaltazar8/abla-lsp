import type { OutsideChecks } from "./outside-checks.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CompilerClient, CompilerProtocolError } from "./compiler-client.js";
import type {
  CompilerDocumentParams, CompilerWorkspaceSnapshot, CompilerQueryMethod,
  CompilerQueryResult, CompilerHover, CompilerLocation, CompilerPositionParams,
} from "./compiler-protocol.js";
import type { AblaSymbol } from "./model.js";
import { compilerUriKey, Utf8OffsetMap } from "./encoding.js";

type Transport = Pick<CompilerClient, "analyze" | "open" | "change" | "close" | "definition" | "hover" | "references"> &
  Partial<Pick<CompilerClient, "hierarchy" | "resolve" | "ownership" | "members">>;
export type PositionValue = AblaSymbol | CompilerHover | readonly CompilerLocation[] | readonly AblaSymbol[] | null;
export class SupersededAnalysis extends Error {
  constructor() { super("analysis was superseded by an edit or project switch"); }
}

export function compilerLocalUri(uri: string): boolean {
  try { const url = new URL(uri); fileURLToPath(url); return uri.startsWith("file:///") && url.search === "" && url.hash === ""; }
  catch { return false; }
}

export function ownedSource(uri: string, roots: readonly string[]): boolean {
  if (!uri.startsWith("file:")) return false;
  let file: string;
  try { file = path.resolve(fileURLToPath(uri)); } catch { return false; }
  return roots.some((root) => {
    const relative = path.relative(path.resolve(root), file);
    return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." &&
      !path.isAbsolute(relative) && !relative.split(path.sep).some((part) =>
        [".abla", ".git", "build", "dist", "node_modules", "vendor"].includes(part));
  });
}

export async function compilerScope(
  uri: string | undefined, roots: readonly string[],
  snapshot: CompilerWorkspaceSnapshot | undefined, current: string | undefined,
): Promise<string | undefined> {
  if (uri === undefined) return current ?? (roots.length === 1 ? roots[0] : undefined);
  if (!uri.startsWith("file:")) return current;
  // Browsing an imported library keeps the importing project's semantics.
  if (!ownedSource(uri, roots) && snapshot?.documents.some((d) => compilerUriKey(d.uri) === compilerUriKey(uri))) return current;
  const file = path.resolve(fileURLToPath(uri));
  let directory = path.dirname(file);
  while (true) {
    try { await fs.access(path.join(directory, "abla.toml")); return directory; } catch { /* continue lexically */ }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (snapshot?.documents.some((d) => compilerUriKey(d.uri) === compilerUriKey(uri))) return current;
  return file;
}

/** One serial compiler worker; cancelled editor replies do not cancel compiler CPU work. */
export class CompilerWorkspace {
  readonly graph: boolean;
  readonly ownershipOnSave: boolean;
  readonly queries: boolean;
  /** query/supertypes, query/subtypes and query/implementations from sema's relationships (analysis-hierarchy-v1). */
  readonly hierarchy: boolean;
  readonly projected: boolean;
  /** graph-v2: ids are names, not offsets, and analyses are incremental (analysis-since-v1). */
  readonly stableIds: boolean;
  /** analysis-resolve-v1: a symbol's documentation, signature and module on request (completionItem/resolve). */
  readonly resolvable: boolean;
  readonly #outside: OutsideChecks | undefined;
  readonly #client: Transport;
  readonly #roots: readonly string[];
  readonly #accept: (snapshot: CompilerWorkspaceSnapshot) => void;
  readonly #log: (message: string) => void;
  readonly #failed?: () => void;
  #snapshot: CompilerWorkspaceSnapshot | undefined;
  #scope: string | undefined;
  /** A configured project entry (a file) analyzes that entry whatever file is asked about. */
  readonly #entry: string | undefined;
  #epoch = 0;
  #snapshotEpoch = -1;
  #fullDemandEpoch = -1;
  #latestUri: string | undefined;
  readonly #overlays = new Map<string, CompilerDocumentParams>();
  #tail: Promise<unknown> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #background: Promise<unknown> | undefined;
  #dirty = false;
  #disposed = false;
  #deferredTimer: ReturnType<typeof setTimeout> | undefined;
  #deferredEpoch = -1;
  readonly #deferredDelay: number | undefined;

  constructor(client: Transport, options: {
    readonly roots: readonly string[]; readonly capabilities: readonly string[];
    readonly outside?: OutsideChecks;
    readonly accept: (snapshot: CompilerWorkspaceSnapshot) => void;
    readonly log?: (message: string) => void;
    /** A terminal failure of the scheduled refresh, including cancellation without a replacement. */
    readonly failed?: () => void;
    readonly entry?: string;
    /** How long an answer that defers work waits, without edits, for the analyze that does it (ms). */
    readonly deferredDelay?: number;
  }) {
    if (options.failed) this.#failed = options.failed;
    this.#entry = options.entry;
    this.#deferredDelay = options.deferredDelay;
    this.#outside = options.outside;
    this.#client = client; this.#roots = options.roots; this.#accept = options.accept;
    this.#log = options.log ?? (() => undefined);
    this.graph = options.capabilities.includes("module-graph-analysis-v1");
    if (this.graph && !options.capabilities.includes("no-eval-ct")) throw new Error("graph compiler lacks the no-evaluation capability");
    this.ownershipOnSave = this.graph && options.capabilities.includes("analysis-ownership-v1");
    this.queries = this.graph && options.capabilities.includes("analysis-queries-v1");
    this.hierarchy = this.queries && options.capabilities.includes("analysis-hierarchy-v1");
    this.projected = this.graph && options.capabilities.includes("analysis-fields-v1");
    this.stableIds = this.graph && options.capabilities.includes("stable-declaration-ids-v1");
    this.resolvable = this.graph && options.capabilities.includes("analysis-resolve-v1") && client.resolve !== undefined;
  }

  /** The symbol `id` names, with its documentation, at the revision the editor holds; null when the compiler cannot resolve
   *  (no capability, an id it no longer has, or a revision that moved on: the editor's list is then stale anyway). */
  async resolve(id: string): Promise<AblaSymbol | null> {
    const resolve = this.#client.resolve?.bind(this.#client);
    if (!this.resolvable || resolve === undefined) return null;
    const revision = this.#snapshot?.revision;
    try {
      return (await this.#serial(() => resolve({ id, ...(revision === undefined ? {} : { revision }) }))).value;
    } catch (error) {
      if (error instanceof CompilerProtocolError && error.code === "stale_revision") return null;
      throw error;
    }
  }

  get snapshot(): CompilerWorkspaceSnapshot | undefined { return this.#snapshot; }
  #hierarchy(method: CompilerQueryMethod, params: CompilerPositionParams, signal?: AbortSignal) {
    const query = this.#client.hierarchy;
    if (query === undefined || (method !== "query/supertypes" && method !== "query/subtypes" && method !== "query/implementations")) {
      throw new CompilerProtocolError("method_not_found", "hierarchy queries are unavailable");
    }
    return query.call(this.#client, method, params, signal);
  }
  async savedOwnership(uri: string, version: number) {
    const query = this.#client.ownership?.bind(this.#client);
    if (!this.ownershipOnSave || !query) return;
    const epoch = this.#epoch;
    return this.#serial(async () => {
      // Finish the normal semantic refresh first. Never force typing on a replay.
      const snapshot = this.#snapshotEpoch === epoch ? this.#snapshot :
        await this.#refreshNow(this.#latestUri, false, false, epoch);
      const document = snapshot?.documents.find(d => compilerUriKey(d.uri) === compilerUriKey(uri));
      if (!snapshot || !document || document.version !== version || epoch !== this.#epoch) return;
      const reply = await query({ uri: document.uri, version, revision: snapshot.revision });
      return epoch === this.#epoch ? reply : undefined;
    });
  }

  get generation(): number { return this.#epoch; }
  dispose(): void {
    this.#outside?.invalidate();
    this.#disposed = true; this.#epoch += 1;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    if (this.#deferredTimer !== undefined) clearTimeout(this.#deferredTimer);
  }
  #serial<Value>(operation: () => Promise<Value>): Promise<Value> {
    const next = this.#tail.then(() => {
      if (this.#disposed) throw new Error("compiler workspace is closed");
      return operation();
    });
    this.#tail = next.catch(() => undefined);
    return next;
  }

  update(method: "open" | "change", document: CompilerDocumentParams): Promise<void> {
    if (this.graph && !compilerLocalUri(document.uri)) return Promise.resolve();
    this.#outside?.invalidate(document.uri);
    this.#epoch += 1; this.#latestUri = document.uri;
    this.#overlays.delete(compilerUriKey(document.uri));
    this.#overlays.set(compilerUriKey(document.uri), document);
    return this.#serial(() => this.#client[method](document)).then(() => this.schedule());
  }
  close(uri: string): Promise<void> {
    if (this.graph && !compilerLocalUri(uri)) return Promise.resolve();
    this.#outside?.invalidate(uri);
    this.#epoch += 1; this.#overlays.delete(compilerUriKey(uri));
    return this.#serial(() => this.#client.close({ uri })).then(() => this.schedule());
  }
  invalidate(): void { this.#outside?.invalidate(); this.#epoch += 1; this.schedule(); }

  // Queue behind the overlay write, without cancelling the ordinary diagnostics timer.
  // Only the compiler can prove the receiver and all the graph inputs still match.
  async pendingMembers(uri: string, version: number, offset: number) {
    const epoch = this.#epoch;
    const snapshot = this.#snapshot;
    const overlay = this.#overlays.get(compilerUriKey(uri));
    if (!snapshot || this.#snapshotEpoch !== epoch - 1 || !overlay || overlay.version !== version) return null;
    return this.#serial(async () => {
      if (epoch !== this.#epoch || this.#snapshot !== snapshot) return null;
      const result = await this.#client.members?.(uri, snapshot.revision, offset, overlay);
      return epoch === this.#epoch && this.#snapshot === snapshot ? result ?? null : null;
    });
  }

  schedule(delay = 50): void {
    if (this.#disposed) return;
    this.#dirty = true;
    if (this.#background !== undefined) return;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined; this.#dirty = false;
      const epoch = this.#epoch;
      this.#background = this.ensure(this.#latestUri, false)
        .catch((error: unknown) => {
          if (this.#disposed) return;
          if (!(error instanceof SupersededAnalysis)) this.#log(String(error));
          if (!this.#dirty && this.#epoch === epoch) this.#failed?.();
        })
        .finally(() => { this.#background = undefined; if (this.#dirty && !this.#disposed) this.schedule(0); });
    }, delay);
  }

  async #refreshNow(uri: string | undefined, occurrences: boolean, force: boolean, epoch: number): Promise<CompilerWorkspaceSnapshot | undefined> {
    // Operations queued before an edit are ahead of its overlay write in the transport.
    if (this.#disposed || epoch !== this.#epoch) return undefined;
    if (occurrences) this.#fullDemandEpoch = epoch;
    const needOccurrences = occurrences || this.#fullDemandEpoch === epoch;
    const scope = this.graph ? (this.#entry ?? await compilerScope(uri, this.#roots, this.#snapshot, this.#scope)) : undefined;
    if (this.#disposed || epoch !== this.#epoch) return undefined;
    const cached = this.#snapshot;
    const full = cached?.documents.every((d) => d.occurrencesAvailable !== false && d.symbolsAvailable !== false && d.diagnosticsAvailable !== false) ?? false;
    if (!force && cached !== undefined && this.#snapshotEpoch === epoch && scope === this.#scope && (!needOccurrences || full)) return cached;
    const result = await this.#client.analyze({
      ...(this.graph && scope !== undefined ? { roots: [scope] } : {}),
      ...(this.projected && !needOccurrences ? { fields: ["diagnostics", "symbols"] } : {}),
    });
    if (this.graph && ((result.analysisMode !== "graph-v1" && result.analysisMode !== "graph-v2") || typeof result.complete !== "boolean")) {
      throw new Error("graph compiler returned a snapshot without graph completeness metadata");
    }
    if (this.#disposed || epoch !== this.#epoch) return undefined;
    this.#scope = scope; this.#snapshotEpoch = epoch; this.#snapshot = result;
    this.#accept(result);
    this.#outside?.schedule(result, this.#overlays);
    this.#followDeferred(result, epoch);
    return result;
  }

  /** The compiler left work to an analyze with nothing changed (`deferred`): one more analyze after a quiet period, once per
   *  epoch. An edit before then cancels it; the edit's own answer may defer again. */
  #followDeferred(result: CompilerWorkspaceSnapshot, epoch: number): void {
    if (result.deferred === undefined || result.deferred.length === 0 || this.#deferredEpoch === epoch) return;
    this.#deferredEpoch = epoch;
    if (this.#deferredTimer !== undefined) clearTimeout(this.#deferredTimer);
    // Outside diagnostics already wait for the ordinary edit debounce before the parse-only reply.
    const delay = this.#deferredDelay ?? (result.deferred.every(kind => kind === "outside-types") ? 75 : 500);
    this.#deferredTimer = setTimeout(() => {
      this.#deferredTimer = undefined;
      if (this.#disposed || epoch !== this.#epoch) return;
      this.ensure(this.#latestUri, false, true)
        .catch((error: unknown) => { if (!(error instanceof SupersededAnalysis) && !this.#disposed) this.#log(String(error)); });
    }, delay);
  }

  async ensure(uri?: string, occurrences = false, force = false): Promise<CompilerWorkspaceSnapshot> {
    if (occurrences) this.#fullDemandEpoch = this.#epoch;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const epoch = this.#epoch;
      const snapshot = await this.#serial(() => this.#refreshNow(uri, occurrences, force, epoch));
      if (snapshot !== undefined) return snapshot;
    }
    throw new SupersededAnalysis();
  }

  async position(method: CompilerQueryMethod, uri: string, offset: number, signal?: AbortSignal): Promise<CompilerQueryResult<PositionValue> & { readonly snapshot: CompilerWorkspaceSnapshot }> {
    if (!this.queries) throw new CompilerProtocolError("method_not_found", "positional queries are unavailable");
    const hierarchy = method === "query/supertypes" || method === "query/subtypes" || method === "query/implementations";
    if (hierarchy && !this.hierarchy) throw new CompilerProtocolError("method_not_found", "hierarchy queries are unavailable");
    let force = false;
    const sourceState = this.#overlays.get(compilerUriKey(uri));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const epoch = this.#epoch;
      try {
        const result = await this.#serial(async () => {
          if (signal?.aborted) throw signal.reason;
          if (sourceState !== this.#overlays.get(compilerUriKey(uri))) throw new SupersededAnalysis();
          const snapshot = await this.#refreshNow(uri, false, force, epoch);
          if (snapshot === undefined || this.#snapshotEpoch !== epoch) throw new SupersededAnalysis();
          const source = snapshot.documents.find((d) => compilerUriKey(d.uri) === compilerUriKey(uri));
          if (source === undefined) throw new CompilerProtocolError("document_not_analyzed", "document is outside the selected program graph");
          const params = { uri: source.uri, offset: new Utf8OffsetMap(source.text).byteOffset(offset), revision: snapshot.revision };
          const value = method === "query/definition" ? await this.#client.definition(params, signal)
            : method === "query/hover" ? await this.#client.hover(params, signal)
              : method === "query/references" ? await this.#client.references(params, signal)
                : await this.#hierarchy(method, params, signal);
          if (this.#disposed || epoch !== this.#epoch || signal?.aborted || sourceState !== this.#overlays.get(compilerUriKey(uri))) throw new SupersededAnalysis();
          return { ...value, snapshot };
        });
        return result;
      } catch (error) {
        if (sourceState !== this.#overlays.get(compilerUriKey(uri))) throw new SupersededAnalysis();
        if (attempt === 0 && (error instanceof SupersededAnalysis ||
            (error instanceof CompilerProtocolError && error.code === "stale_revision"))) { force = true; continue; }
        throw error;
      }
    }
    throw new SupersededAnalysis();
  }
}
