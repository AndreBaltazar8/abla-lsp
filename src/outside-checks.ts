import { fileURLToPath } from "node:url";
import type { CompilerClient } from "./compiler-client.js";
import type { CompilerDocumentParams, CompilerDocumentSnapshot, CompilerInitializeParams, CompilerWorkspaceSnapshot } from "./compiler-protocol.js";
import { compilerUriKey } from "./encoding.js";

type Worker = Pick<CompilerClient, "start" | "open" | "analyze"> & { terminate(): void | Promise<void> };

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
  #epoch = 0;
  #closing = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #worker: Worker | undefined;

  constructor(
    private readonly create: () => Worker,
    private readonly options: CompilerInitializeParams,
    private readonly publish: (file: CompilerDocumentSnapshot) => void,
    private readonly warn: (reason: string) => void,
  ) {}

  invalidate(uri?: string): void {
    this.#epoch++;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const old = this.#worker;
    this.#worker = undefined;
    if (old) this.#closing = Promise.resolve(old.terminate());
    for (const [root, keys] of this.#checked) {
      if (!uri || keys.has(compilerUriKey(uri))) this.#checked.delete(root);
    }
  }

  // The overlay map is in edit/open order. Run one root per worker;
  // switching roots rebuilds the graph and can retain both heaps.
  schedule(snapshot: CompilerWorkspaceSnapshot, overlays: ReadonlyMap<string, CompilerDocumentParams>): void {
    if (snapshot.analysisMode !== "graph-v2" || this.#worker) return;
    this.#epoch++;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (snapshot.deferred?.includes("outside-types")) return;
    const pending = new Set<string>();
    for (const file of snapshot.documents) {
      const key = compilerUriKey(file.uri);
      const open = overlays.get(key);
      if (!open) continue;
      if (!file.syntaxOnly) this.#checked.delete(key);
      else if (!file.diagnostics.length && !this.#checked.has(key) && /\bimport\b/u.test(open.text)) pending.add(key);
    }
    const queue = [...overlays].reverse().filter(([key]) => pending.has(key)).map(([,doc]) => doc);
    const epoch = this.#epoch;
    const next = () => {
      if (!queue.length) return;
      this.#timer = setTimeout(async () => {
        this.#timer = undefined;
        await this.#closing;
        if (epoch !== this.#epoch) return;
        const root = queue.shift()!;
        await this.#refresh(overlays, root);
        if (epoch === this.#epoch) next();
      }, 1000);
    };
    next();
  }

  async #refresh(overlays: ReadonlyMap<string, CompilerDocumentParams>,
                root: CompilerDocumentParams): Promise<void> {
    const worker = this.#worker = this.create();
    try {
      await worker.start(this.options);
      for (const overlay of overlays.values()) {
        if (worker !== this.#worker) return;
        await worker.open(overlay);
      }
      if (worker !== this.#worker) return;
      const answer = await worker.analyze({roots: [fileURLToPath(root.uri)], fields: ["diagnostics", "symbols"]});
      if (worker !== this.#worker) return;
      const key = compilerUriKey(root.uri);
      const file = answer.documents.find(d => compilerUriKey(d.uri) === key);
      if (!file || file.version !== root.version || file.text !== root.text || file.syntaxOnly ||
          file.diagnosticsAvailable === false || (!answer.complete && !file.diagnostics.length)) return;
      this.#checked.set(key, dependencies(file, answer));
      this.publish(file);
    } catch (error) {
      if (worker === this.#worker) this.warn("Outside caller check failed: " + String(error));
    } finally {
      if (worker === this.#worker) {
        this.#worker = undefined;
        this.#closing = Promise.resolve(worker.terminate());
        await this.#closing;
      }
    }
  }
}
