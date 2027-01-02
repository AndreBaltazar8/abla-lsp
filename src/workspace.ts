import { mayMention } from "./source.js";
import { promises as fs } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

/** List one directory. Never use an absolute path supplied by an import,
 * and don't follow relative paths outside the workspace or the stdlib. */
export async function importSegments(
  uri: string, directory: string, roots: readonly string[], stdlib: string | undefined,
): Promise<string[]> {
  if (!uri.startsWith("file:") || /[\\:\0]/.test(directory) || directory.startsWith("/")) return [];
  const library = directory.startsWith("abla/");
  const names: string[] = [];
  if (!directory) names.push("abla/");
  try {
    let dir: string;
    if (library) {
      if (!stdlib || directory.split("/").includes("..")) return [];
      const root = await fs.realpath(path.join(stdlib, "abla"));
      dir = await fs.realpath(path.join(stdlib, directory));
      if (dir !== root && !dir.startsWith(root + path.sep)) return [];
    } else {
      dir = await fs.realpath(path.resolve(path.dirname(fileURLToPath(uri)), directory));
      if (!ownedSource(pathToFileURL(path.join(dir, "file.ab")).href, roots)) return [];
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || /["\\\r\n$]/.test(entry.name)) continue;
      if (entry.isDirectory() && !ignoredDirectories.has(entry.name)) {
        if (library) {
          const children = await fs.readdir(path.join(dir, entry.name), { withFileTypes: true }).catch(() => []);
          if (children.some(c => c.isFile() && c.name === "entry.ab")) names.push(entry.name);
          if (children.some(c => c.isDirectory() && !c.name.startsWith("."))) names.push(entry.name + "/");
        } else if (ownedSource(pathToFileURL(path.join(dir, entry.name)).href, roots)) names.push(entry.name + "/");
      } else if (!library && entry.isFile() && entry.name.endsWith(".ab") && path.join(dir, entry.name) !== fileURLToPath(uri)) {
        names.push(entry.name);
      }
    }
  } catch { /* Missing or unreadable directories supply no paths. */ }
  return names.sort();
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
  if (!ownedSource(symbol.uri, roots) || (!symbol.topLevel && ["variable", "value"].includes(symbol.kind))) return candidates;
  const scope = await compilerScope(symbol.uri, roots, undefined, undefined);
  const root = roots.filter(r => ownedSource(symbol.uri, [r])).sort((a,b) => b.length - a.length)[0];
  if (!root || !scope) return candidates;
  const project = scope.endsWith(".ab") || !ownedSource(symbol.uri, [scope]) ||
    !ownedSource(pathToFileURL(scope).href, [root]) ? root : scope;
  const word = new RegExp("\\b" + symbol.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b");
  // A parameter is local except at a named call. Keep comments as possible
  // trivia on either side. Fields also have ordinary reads, so keep the full
  // word search for them, including constructor labels.
  const label = symbol.kind === "parameter"
    ? new RegExp(String.raw`(?:[(,]|\*/|//[^\n]*\n)\s*${word.source}\s*(?:=(?!=)|/[/*])`)
    : word;
  const check = (uri: string, text: string) => {
    if (covered.get(compilerUriKey(uri)) !== text && label.test(text) && mayMention(text, symbol.name)) {
      candidates.set(uri, text);
    }
  };
  const pending = [project];
  const open = new Set([...overlays.keys()].map(compilerUriKey));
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
      if (entry.isFile() && file.endsWith(".ab") && !open.has(compilerUriKey(uri))) files.push(file);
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
