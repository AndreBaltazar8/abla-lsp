import { bindArgumentLabels } from "./argument-labels.js";
import { fileURLToPath } from "node:url";
import { CancellationTokenSource, LSPErrorCodes, ResponseError } from "vscode-languageserver/node";
import type { CancellationToken, Location, TextEdit, WorkspaceEdit } from "vscode-languageserver/node";
import type { CompilerClient } from "./compiler-client.js";
import type { CompilerDocumentParams, CompilerWorkspaceSnapshot } from "./compiler-protocol.js";
import { compilerUriKey, Utf8OffsetMap } from "./encoding.js";
import type { AblaSymbol } from "./model.js";
import { PositionMap } from "./positions.js";
import { projectCandidates } from "./workspace.js";

export interface CallerTarget { symbol: AblaSymbol; newName?: string }
export interface Callers {
  locations: Location[];
  changes: Record<string, TextEdit[]>;
  problem?: string;
}

/** Only the live service owns the graph. The isolated caller check can run
 * beside it, and either refusal must discard the entire edit. */
export async function validateRename<T>(
  token: CancellationToken,
  side: (token: CancellationToken) => Promise<T>,
  live: (signal: AbortSignal) => Promise<void>,
): Promise<T> {
  const callers = new CancellationTokenSource();
  const controller = new AbortController();
  const cancel = () => {
    callers.cancel();
    controller.abort(new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled"));
  };
  const listener = token.onCancellationRequested(cancel);
  try {
    if (token.isCancellationRequested) cancel();
    controller.signal.throwIfAborted();
    const [changes] = await Promise.all([side(callers.token), live(controller.signal)]);
    controller.signal.throwIfAborted();
    return changes;
  } finally {
    cancel();
    listener.dispose();
    callers.dispose();
  }
}

export function mergeCallerEdits(edit: WorkspaceEdit, changes: Record<string, TextEdit[]>): WorkspaceEdit {
  if (!Object.keys(changes).length) return edit;
  if (edit.documentChanges) {
    return { ...edit, documentChanges: [...edit.documentChanges,
      ...Object.entries(changes).map(([uri, edits]) => ({ textDocument: {uri, version:null}, edits }))] };
  }
  return {...edit, changes: {...edit.changes, ...changes}};
}

// Only the last open side program is typed in the editor session. Check other
// likely callers as separate entries without publishing overlays or revisions.
export async function checkCallers(
  targets: CallerTarget[], snapshot: CompilerWorkspaceSnapshot, roots: string[],
  open: CompilerDocumentParams[], create: () => CompilerClient, token?: CancellationToken, prepareOnly = false,
): Promise<Callers> {
  const result: Callers = { locations: [], changes: {} };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const cancel = token?.onCancellationRequested(() => controller.abort());
  const signal = controller.signal;
  let worker: CompilerClient | undefined;
  const terminate = () => worker?.terminate();
  signal.addEventListener("abort", terminate);
  let current = "";
  try {
    if (token?.isCancellationRequested) controller.abort();
    // A references query already covers the typed graph even if its compact
    // response omits occurrences. An edit needs complete, clean evidence.
    const editing = targets.some(t => t.newName !== undefined);
    const covered = new Map(snapshot.documents.filter(d => !d.syntaxOnly &&
      (!editing || (d.occurrencesAvailable !== false && !d.diagnostics.some(e => e.severity !== "warning"))))
      .map(d => [compilerUriKey(d.uri), d.text]));
    const overlays = new Map(open.map(d => [d.uri, d.text]));
    const candidates = new Map<string, string>();
    for (const {symbol} of targets) {
      for (const [uri, text] of await projectCandidates(symbol, roots, covered, overlays, signal)) candidates.set(uri, text);
    }
    if (!candidates.size) return result;
    current = candidates.keys().next().value!;
    if (candidates.size > 5) {
      result.problem = `${candidates.size} possible callers in other files exceed the 5-file limit. References may be incomplete, so rename is unavailable.`;
      return result;
    }
    if (prepareOnly) return result;
    signal.throwIfAborted();
    worker = create();
    await worker.start({workspaceRoots: roots, analysisMode: snapshot.analysisMode ?? "graph-v2",
      clientName: "abla-lsp", clientVersion: "0.5.2"});
    for (const document of open) await worker.open(document, signal);
    for (const [uri, text] of candidates) {
      current = uri;
      const side = await worker.analyze({roots: [fileURLToPath(uri)]}, signal);
      const bound = bindArgumentLabels(side.documents);
      const file = bound.find(d => d.uri === uri);
      if (!side.complete || !file || file.syntaxOnly || file.occurrencesAvailable === false || file.text !== text ||
          file.diagnostics.some(d => d.severity !== "warning")) {
        const error = file?.diagnostics.find(d => d.severity !== "warning");
        const line = error ? ":" + (new PositionMap(text).position(error.range.start).line + 1) : "";
        result.problem ??= `Cannot check ${uri}${line}. The program is incomplete or invalid.`;
        continue;
      }
      const positions = new PositionMap(text);
      const edits: TextEdit[] = [];
      for (const occurrence of file.occurrences) {
        if (!occurrence.declarationId && targets.some(t => t.symbol.name === occurrence.name)) {
          result.problem ??= `Cannot check ${uri}:${positions.position(occurrence.range.start).line + 1}. Unresolved use of '${occurrence.name}'.`;
        }
        const target = targets.find(t => t.symbol.id === occurrence.declarationId);
        if (!target) continue;
        const range = positions.range(occurrence.range);
        result.locations.push({uri, range});
        if (target.newName) edits.push({range, newText: target.newName});
      }
      if (!edits.length) continue;
      // Validate the same declaration and its uses as one change in this entry.
      const changes = bound.flatMap(d => {
        if (!d.occurrences.some(o => targets.some(t => t.symbol.id === o.declarationId))) return [];
        const offsets = new Utf8OffsetMap(d.text);
        return d.occurrences.flatMap(o => {
          const newText = targets.find(t => t.symbol.id === o.declarationId)?.newName;
          return newText ? [{uri: d.uri, start: offsets.byteOffset(o.range.start), end: offsets.byteOffset(o.range.end), newText}] : [];
        });
      });
      const validated = await worker.validate({baseRevision: side.revision, edits: changes,
        documents: [],
        invariants: ["no-new-errors", "preserve-unedited-symbols"]}, signal);
      if (!validated.valid) throw Error(validated.reason ?? "the compiler rejected this rename");
      result.changes[uri] = edits;
    }
  } catch (error) {
    result.problem = `Cannot check ${current || "project callers"}: ${signal.aborted ? "analysis cancelled or timed out" : String(error)}`;
  } finally {
    clearTimeout(timer);
    cancel?.dispose();
    terminate();
  }
  return result;
}
