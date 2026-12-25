import { promises as fs } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Connection } from "vscode-languageserver/node";
import { compilerScope, ownedSource } from "./compiler-workspace.js";
import { compilerUriKey } from "./encoding.js";
import type { AblaSymbol } from "./model.js";
import { WorkspaceIndex } from "./index.js";

const ignoredDirectories = new Set([
  ".git",
  ".abla-cache",
  "build",
  "dist",
  "node_modules",
]);

async function sourceFiles(root: string): Promise<string[]> {
  const result: string[] = [];
  const pending = [root];
  while (pending.length > 0 && result.length < 20_000) {
    const directory = pending.pop();
    if (directory === undefined) continue;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory() && !ignoredDirectories.has(entry.name)) pending.push(candidate);
      else if (entry.isFile() && entry.name.endsWith(".ab")) result.push(candidate);
    }
  }
  return result.sort();
}

export async function indexWorkspace(
  connection: Connection,
  index: WorkspaceIndex,
  roots: readonly string[],
): Promise<void> {
  let files = 0;
  for (const root of roots) {
    for (const file of await sourceFiles(root)) {
      try {
        const text = await fs.readFile(file, "utf8");
        const uri = pathToFileURL(file).toString();
        const existing = index.document(uri);
        if (existing?.authority !== "compiler" && (existing?.version ?? 0) === 0) index.upsert(uri, 0, text);
        files += 1;
      } catch {
        // A concurrently removed file is simply absent from this snapshot.
      }
    }
  }
  connection.console.info(`indexed ${files} Abla source file(s) in syntax mode`);
}

// The background syntax index is capped and may still be loading. Only a
// negative spelling check is safe outside the compiler graph. Never infer a
// reference (or apply an edit) from the contents of an unchecked file.
export async function projectCandidates(
  symbol: AblaSymbol, roots: readonly string[], covered: ReadonlyMap<string, string>,
  overlays: ReadonlyMap<string, string>, signal: AbortSignal,
): Promise<Map<string, string>> {
  const candidates = new Map<string, string>();
  if (!ownedSource(symbol.uri, roots) || (!symbol.topLevel && ["variable", "parameter", "value"].includes(symbol.kind))) return candidates;
  const scope = await compilerScope(symbol.uri, roots, undefined, undefined);
  const root = roots.filter(r => ownedSource(symbol.uri, [r])).sort((a,b) => b.length - a.length)[0];
  if (!root || !scope) return candidates;
  const project = scope.endsWith(".ab") || !ownedSource(symbol.uri, [scope]) ||
    !ownedSource(pathToFileURL(scope).href, [root]) ? root : scope;
  const word = new RegExp("\\b" + symbol.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b");
  const check = (uri: string, text: string) => {
    if (covered.get(compilerUriKey(uri)) !== text && word.test(text)) {
      candidates.set(uri, text);
    }
  };
  const pending = [project];
  while (pending.length) {
    const directory = pending.pop()!;
    const entries = await fs.readdir(directory, { withFileTypes: true });
    if (directory !== project && entries.some(e => e.name === "abla.toml")) continue;
    const files: string[] = [];
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      const uri = pathToFileURL(file).href;
      if (!ownedSource(uri, [project]) || ignoredDirectories.has(entry.name)) continue;
      if (entry.isDirectory()) pending.push(file);
      if (entry.isFile() && file.endsWith(".ab") && !overlays.has(uri)) files.push(file);
    }
    for (let i = 0; i < files.length; i += 16) {
      signal.throwIfAborted();
      const chunk = files.slice(i, i + 16);
      const texts = await Promise.all(chunk.map(file => fs.readFile(file, "utf8")));
      chunk.forEach((file, j) => check(pathToFileURL(file).href, texts[j]!));
    }
  }
  for (const [uri, text] of overlays) if (ownedSource(uri, [project])) check(uri, text);
  return candidates;
}
