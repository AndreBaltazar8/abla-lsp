import { fileURLToPath } from "node:url";
import type { CompilerClient } from "./compiler-client.js";
import type { CompilerDocumentParams, CompilerDocumentSnapshot, CompilerInitializeParams, CompilerWorkspaceSnapshot } from "./compiler-protocol.js";
import { compilerUriKey } from "./encoding.js";

type Worker = Pick<CompilerClient, "start" | "open" | "analyze" | "terminate">;

// Other overlays also occur in a root's reply. Only follow actual import
// edges, including through closed files, when recording its dependencies.
function dependencies(root: CompilerDocumentSnapshot, snapshot: CompilerWorkspaceSnapshot): Set<string> {
  const files = new Map(snapshot.documents.map(d => [compilerUriKey(d.uri), d]));
  const keys = new Set([compilerUriKey(root.uri)]);
  for (const key of keys) {
    for (const edge of files.get(key)?.imports ?? []) keys.add(compilerUriKey(edge.uri));
  }
  return keys;
}

// The primary service may type just the last outside overlay. Check other
// open callers as roots in isolation so queries keep the primary revision.
export class OutsideChecks {
  readonly #checked = new Map<string, Set<string>>();
  #worker: Worker | undefined;

  constructor(
    private readonly create: () => Worker,
    private readonly options: CompilerInitializeParams,
    private readonly publish: (file: CompilerDocumentSnapshot) => void,
    private readonly warn: (reason: string) => void,
  ) {}

  invalidate(uri?: string): void {
    const old = this.#worker;
    this.#worker = undefined;
    old?.terminate();
    for (const [root, keys] of this.#checked) {
      if (!uri || keys.has(compilerUriKey(uri))) this.#checked.delete(root);
    }
  }

  async refresh(snapshot: CompilerWorkspaceSnapshot, overlays: ReadonlyMap<string, CompilerDocumentParams>): Promise<void> {
    if (snapshot.analysisMode !== "graph-v2") return;
    const pending: CompilerDocumentParams[] = [];
    for (const file of snapshot.documents) {
      const key = compilerUriKey(file.uri);
      const open = overlays.get(key);
      if (!open) continue;
      if (!file.syntaxOnly) {
        this.#checked.delete(key);
      } else if (!file.diagnostics.length && !this.#checked.has(key) && /\bimport\b/u.test(open.text)) {
        pending.push(open);
      }
    }
    if (!pending.length || this.#worker || snapshot.deferred?.includes("outside-types")) return;
    const worker = this.#worker = this.create();
    try {
      await worker.start(this.options);
      for (const overlay of overlays.values()) {
        if (worker !== this.#worker) return;
        await worker.open(overlay);
      }
      for (const root of pending) {
        if (worker !== this.#worker) return;
        const answer = await worker.analyze({roots: [fileURLToPath(root.uri)], fields: ["diagnostics", "symbols"]});
        if (worker !== this.#worker) return;
        const key = compilerUriKey(root.uri);
        const file = answer.documents.find(d => compilerUriKey(d.uri) === key);
        if (!file || file.version !== root.version || file.text !== root.text || file.syntaxOnly ||
            file.diagnosticsAvailable === false || (!answer.complete && !file.diagnostics.length)) continue;
        this.#checked.set(key, dependencies(file, answer));
        this.publish(file);
      }
    } catch (error) {
      if (worker === this.#worker) this.warn("Outside caller check failed: " + String(error));
    } finally {
      if (worker === this.#worker) {
        this.#worker = undefined;
        worker.terminate();
      }
    }
  }
}
