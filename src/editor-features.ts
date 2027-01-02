import type { FoldingRange, TextEdit } from "vscode-languageserver/node";
import type { AblaSymbol, DocumentAnalysis } from "./model.js";
import { posix as pathPosix } from "node:path";
import { canonicalUri } from "./encoding.js";
import { PositionMap } from "./positions.js";
import { opaqueEnd } from "./source.js";

export const ablaKeywords = [
  "abstract", "as", "await", "break", "class", "compile", "constructor",
  "continue", "defer", "do", "downTo", "else", "enum", "export", "extern", "false", "for",
  "fun", "generator", "if", "import", "in", "interface", "is", "noescape",
  "null", "own", "private", "region", "resource", "return", "sealed", "step", "task", "thread", "true",
  "trusted", "until", "val", "var", "when", "while", "yield",
] as const;

export interface CallContext {
  readonly name: string;
  readonly nameOffset: number;
  readonly activeParameter: number;
  readonly explicit?: { readonly opening: number; readonly arity: number };
}

export function callArgumentOffsets(text: string, nameEnd: number, opening?: GenericOpening): readonly number[] {
  return scanCallArguments(text, nameEnd, undefined, opening);
}

/** A partial call may end in whitespace or right before its closing parenthesis.
 * Check whether an identifier here would be the first token of an argument. */
export function argumentStartsAt(text: string, nameEnd: number, begin: number, opening: GenericOpening): readonly number[] {
  const starts = scanCallArguments(text.slice(0, begin) + "_", nameEnd, begin, opening);
  return starts.at(-1) === begin ? starts : [];
}

// Signature help only needs argument starts through the cursor. Inlay hints
// and edits still require a matching closing parenthesis.
function scanCallArguments(text: string, nameEnd: number, through?: number, opening?: GenericOpening): readonly number[] {
  let cursor = nameEnd;
  while (cursor < text.length && /\s/u.test(text[cursor] ?? "")) cursor += 1;
  if (text[cursor] !== "(") return [];
  cursor += 1;
  const offsets: number[] = [];
  let awaitingArgument = true;
  let parentheses = 0;
  let brackets = 0;
  let braces = 0;
  let quoted = false;
  let lineComment = false;
  let blockComment = 0;
  const limit = through ?? text.length;
  while (cursor < text.length && (cursor < limit || (awaitingArgument && cursor === limit))) {
    const character = text[cursor] ?? "";
    const next = text[cursor + 1] ?? "";
    if (lineComment) {
      if (character === "\n") lineComment = false;
      cursor += 1;
      continue;
    }
    if (blockComment > 0) {
      if (character === "/" && next === "*") {
        blockComment += 1;
        cursor += 2;
      } else if (character === "*" && next === "/") {
        blockComment -= 1;
        cursor += 2;
      } else cursor += 1;
      continue;
    }
    if (!quoted && character === "/" && next === "/") {
      lineComment = true;
      cursor += 2;
      continue;
    }
    if (!quoted && character === "/" && next === "*") {
      blockComment = 1;
      cursor += 2;
      continue;
    }
    // Record the first token after whitespace and comments, including a
    // string or nested expression beginning right at the cursor.
    if (awaitingArgument) {
      if (/\s/u.test(character)) {
        cursor += 1;
        continue;
      }
      if (character === ")") return through === undefined ? offsets : [];
      offsets.push(cursor);
      awaitingArgument = false;
    }
    if (character === '"' && text[cursor - 1] !== "\\") {
      quoted = !quoted;
      cursor += 1;
      continue;
    }
    if (quoted) {
      cursor += 1;
      continue;
    }
    if (character === "<" && parentheses === 0 && brackets === 0 && braces === 0) {
      const start = opening?.(cursor);
      if (start !== undefined) { cursor = start; continue; }
    }
    if (character === "(") parentheses += 1;
    else if (character === ")") {
      if (parentheses === 0 && brackets === 0 && braces === 0) return offsets;
      parentheses = Math.max(0, parentheses - 1);
    } else if (character === "[") brackets += 1;
    else if (character === "]") brackets = Math.max(0, brackets - 1);
    else if (character === "{") braces += 1;
    else if (character === "}") braces = Math.max(0, braces - 1);
    else if (character === "," && parentheses === 0 && brackets === 0 && braces === 0) {
      awaitingArgument = true;
    }
    cursor += 1;
  }
  // Inside a leading comment the previous argument's label no longer applies.
  return through === undefined || awaitingArgument ? [] : offsets;
}

// A possible adjacent name<...>(, restricted to identifiers and nested lists.
// The server still needs a matching generic declaration before offering help.
function genericCallee(text: string, opening: number): { end: number; arity: number } | undefined {
  let depth = 1;
  let arity = 1;
  for (let i = opening - 2; i >= 0; i--) {
    const next = text[i + 1] ?? "";
    if (text[i] === " " || text[i] === "\t") {
      while (text[i] === " " || text[i] === "\t") i--;
      if (text[i] !== ",") return undefined;
    }
    const ch = text[i] ?? "";
    if (ch === ">") {
      if (!/[>,]/u.test(next)) return undefined;
      depth++;
    } else if (ch === "<" || ch === ",") {
      if (!/[A-Za-z_]/u.test(next)) return undefined;
      if (ch === "<") {
        depth--;
        if (depth === 0) return { end: i, arity };
      } else if (depth === 1) arity++;
    } else if (!/[A-Za-z0-9_]/u.test(ch)) return undefined;
  }
  return undefined;
}

function callAt(text: string, cursor: number): CallContext | undefined {
  const generic = text[cursor - 1] === ">" ? genericCallee(text, cursor) : undefined;
  let nameEnd = generic?.end ?? cursor;
  if (!generic) {
    while (nameEnd > 0 && /\s/.test(text[nameEnd - 1] ?? "")) nameEnd -= 1;
  }
  let nameBegin = nameEnd;
  while (nameBegin > 0 && /[A-Za-z0-9_.]/.test(text[nameBegin - 1] ?? "")) {
    nameBegin -= 1;
  }
  const qualified = text.slice(nameBegin, nameEnd);
  const name = qualified.slice(qualified.lastIndexOf(".") + 1);
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !["if", "while", "for", "when"].includes(name)) {
    return { name, nameOffset: nameEnd - name.length, activeParameter: 0,
      ...(generic && { explicit: { opening: cursor, arity: generic.arity } }) };
  }
  return undefined;
}

type GenericOpening = (less: number) => number | undefined;

// Index adjacent type lists once per request. A balanced comparison can
// look identical, so only skip a span after checking the declaration.
export function genericOpenings(text: string, known: (call: CallContext) => boolean): GenericOpening {
  // The outer scan and the inner hint can visit the same span.
  let spans: Map<number, CallContext | number> | undefined;
  return less => {
    if (text[less] !== "<") return undefined;
    if (!spans) {
      spans = new Map();
      for (const match of text.matchAll(/>\(/gu)) {
        const call = callAt(text, match.index + 1);
        if (call?.explicit) spans.set(call.nameOffset + call.name.length, call);
      }
    }
    const call = spans.get(less);
    if (typeof call === "number" || !call) return call;
    if (!call.explicit || !known(call)) {
      spans.delete(less);
      return undefined;
    }
    spans.set(less, call.explicit.opening);
    return call.explicit.opening;
  };
}

export function callContext(text: string, offset: number, opening?: GenericOpening): CallContext | undefined {
  const stack: Array<{ opening: string; call?: CallContext & { activeParameter: number } }> = [];
  let cursor = 0;
  let quoted = false;
  let lineComment = false;
  let blockComment = 0;
  while (cursor < Math.min(offset, text.length)) {
    const character = text[cursor];
    const next = text[cursor + 1];
    if (lineComment) {
      if (character === "\n") lineComment = false;
    } else if (blockComment > 0) {
      if (character === "/" && next === "*") { blockComment += 1; cursor += 1; }
      else if (character === "*" && next === "/") { blockComment -= 1; cursor += 1; }
    } else if (quoted) {
      if (character === "\\") cursor += 1;
      else if (character === "$" && next === "{") {
        stack.push({ opening: "${" });
        quoted = false;
        cursor += 1;
      } else if (character === '"') quoted = false;
    } else if (character === "'" || character === "$") {
      const end = opaqueEnd(text, cursor);
      if (end === -1) return undefined;
      if (end !== undefined) cursor = end - 1;
    } else if (character === '"' && text.startsWith('"""', cursor)) {
      const end = text.indexOf('"""', cursor + 3);
      if (end < 0) return undefined;
      cursor = end + 2;
    } else if (character === '"') quoted = true;
    else if (character === "/" && next === "/") { lineComment = true; cursor += 1; }
    else if (character === "/" && next === "*") { blockComment = 1; cursor += 1; }
    else if (character === "<" && stack.at(-1)?.call) {
      const start = opening?.(cursor);
      if (start !== undefined) cursor = start - 1;
    } else if (character === "(" || character === "[" || character === "{") {
      const group: (typeof stack)[number] = { opening: character };
      if (character === "(") {
        const call = callAt(text, cursor);
        if (call) group.call = call;
      }
      stack.push(group);
    } else if (character === ")" || character === "]" || character === "}") {
      if (stack.pop()?.opening === "${" && character === "}") quoted = true;
    } else if (character === ",") {
      const call = stack.at(-1)?.call;
      if (call !== undefined) call.activeParameter += 1;
    }
    cursor += 1;
  }
  return stack.findLast((group) => group.call !== undefined)?.call;
}

/** `text` without its comments (each becomes one blank), leaving string literals alone: a signature shows a declaration, not what is written inside it. */
function withoutComments(text: string): string {
  let output = "";
  let index = 0;
  while (index < text.length) {
    const character = text[index] ?? "";
    const next = text[index + 1] ?? "";
    if (character === '"') {
      output += character;
      index += 1;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === "\\" && index + 1 < text.length) {
          output += text[index];
          index += 1;
        }
        output += text[index] ?? "";
        index += 1;
      }
      if (index < text.length) output += '"';
      index += 1;
    } else if (character === "/" && next === "*") {
      const close = text.indexOf("*/", index + 2);
      index = close < 0 ? text.length : close + 2;
      output += " ";
    } else if (character === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
    } else {
      output += character;
      index += 1;
    }
  }
  return output;
}

export function symbolSignature(analysis: DocumentAnalysis, symbol: AblaSymbol): string {
  if (symbol.signature !== undefined) return symbol.signature;
  const raw = withoutComments(analysis.text.slice(symbol.range.start, symbol.range.end));
  let end = raw.length;
  let groups = 0;
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index];
    if (character === "(" || character === "[") groups += 1;
    if (character === ")" || character === "]") groups = Math.max(0, groups - 1);
    if (groups === 0 && (character === "=" || character === "{" || character === "\n")) {
      end = index;
      break;
    }
  }
  return raw.slice(0, end).trim().replace(/\s+/g, " ");
}

/** Keep multiline source and literal backticks intact when presenting a signature. */
export function signatureMarkdown(signature: string): string {
  const fence = "`".repeat(Math.max(3, ...[...signature.matchAll(/`+/gu)].map((match) => match[0].length + 1)));
  return `${fence}abla\n${signature}\n${fence}`;
}

export function foldingRanges(text: string): FoldingRange[] {
  const ranges: FoldingRange[] = [];
  const stack: number[] = [];
  let line = 0;
  let offset = 0;
  let quoted = false;
  let lineComment = false;
  let blockCommentDepth = 0;
  let blockCommentLine = -1;
  while (offset < text.length) {
    const character = text[offset] ?? "";
    const next = text[offset + 1] ?? "";
    if (character === "\n") {
      line += 1;
      lineComment = false;
      offset += 1;
      continue;
    }
    if (!quoted && !lineComment && character === "/" && next === "*") {
      if (blockCommentDepth === 0) blockCommentLine = line;
      blockCommentDepth += 1;
      offset += 2;
      continue;
    }
    if (blockCommentDepth > 0) {
      if (character === "*" && next === "/") {
        blockCommentDepth -= 1;
        offset += 2;
        if (blockCommentDepth === 0 && blockCommentLine < line) {
          ranges.push({ startLine: blockCommentLine, endLine: line, kind: "comment" });
        }
      } else offset += 1;
      continue;
    }
    if (!quoted && character === "/" && next === "/") {
      lineComment = true;
      offset += 2;
      continue;
    }
    if (!lineComment && character === '"' && text[offset - 1] !== "\\") {
      quoted = !quoted;
      offset += 1;
      continue;
    }
    if (!quoted && !lineComment && character === "{") stack.push(line);
    if (!quoted && !lineComment && character === "}") {
      const startLine = stack.pop();
      if (startLine !== undefined && startLine < line) ranges.push({ startLine, endLine: line });
    }
    offset += 1;
  }
  return ranges.sort((left, right) =>
    left.startLine === right.startLine
      ? left.endLine - right.endLine
      : left.startLine - right.startLine,
  );
}

/** The whitespace-only pass, for when the compiler cannot format: trailing blanks and final blank lines go. */
export function formatDocument(text: string): TextEdit[] {
  const formatted = `${text
    .split(/\r?\n/)
    .map((line) => line.replace(/[\t ]+$/u, ""))
    .join("\n")
    .replace(/\n*$/u, "")}\n`;
  return replaceDocument(text, formatted);
}

/** One edit that replaces all of `text` with `formatted`, or none when they are equal. */
export function replaceDocument(text: string, formatted: string): TextEdit[] {
  if (formatted === text) return [];
  const positions = new PositionMap(text);
  return [{
    range: {
      start: { line: 0, character: 0 },
      end: positions.position(text.length),
    },
    newText: formatted,
  }];
}

export function organizeImports(text: string): TextEdit | undefined {
  const lines = text.split(/\r?\n/);
  let first = 0;
  while (first < lines.length && (lines[first]?.trim() === "" || lines[first]?.trimStart().startsWith("//"))) {
    first += 1;
  }
  let last = first;
  while (last < lines.length && /^\s*import\s+/.test(lines[last] ?? "")) last += 1;
  if (last - first < 2) return undefined;
  const sorted = [...new Set(lines.slice(first, last).map((line) => line.trim()))].sort(
    (left, right) => left.localeCompare(right),
  );
  const original = lines.slice(first, last);
  if (sorted.length === original.length && sorted.every((line, index) => line === original[index])) {
    return undefined;
  }
  return {
    range: {
      start: { line: first, character: 0 },
      end: { line: last - 1, character: lines[last - 1]!.length },
    },
    newText: sorted.join(text.includes("\r\n") ? "\r\n" : "\n"),
  };
}

/**
 * `: T` after a binding that has no written type: a local val/var, a loop variable, a lambda parameter. The compiler
 * puts a type on the uses of a binding, not on its declaration, so the type of the first use that has one is the
 * binding's (a binding nothing uses gets no hint).
 */
export function inferredTypeHints(
  analysis: DocumentAnalysis,
  start: number,
  end: number,
): readonly { readonly offset: number; readonly label: string }[] {
  const types = new Map<string, string>();
  for (const occurrence of analysis.occurrences) {
    if (occurrence.declarationId === undefined || occurrence.type === undefined || occurrence.type === "" || types.has(occurrence.declarationId)) continue;
    types.set(occurrence.declarationId, occurrence.type);
  }
  const hints: { offset: number; label: string }[] = [];
  for (const symbol of analysis.symbols) {
    const at = symbol.selectionRange.end;
    if (at < start || symbol.selectionRange.start > end) continue;
    if (!/^(?:local\.(?:val|var|own)|for|lambda\.parameter)/u.test(symbol.detail)) continue;
    const type = types.get(symbol.id);
    if (type === undefined) continue;
    if (/^\s*:/u.test(analysis.text.slice(at, at + 12))) continue;
    hints.push({ offset: at, label: `: ${shownType(type)}` });
  }
  return hints;
}

/**
 * The parameter a named argument at the cursor (`f(a, count = 2` or `f(a, count: 2`) refers to, from the labels of the
 * signature (`count: int`); undefined when the current argument is positional or names no parameter.
 */
export function namedArgumentIndex(
  text: string,
  nameEnd: number,
  offset: number,
  labels: readonly string[],
  opening?: GenericOpening,
): number | undefined {
  const starts = scanCallArguments(text, nameEnd, offset, opening).filter((start) => start <= offset);
  const start = starts.at(-1);
  if (start === undefined) return undefined;
  const named = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=(?!=))/u.exec(text.slice(start, start + 120));
  if (named === null) return undefined;
  const index = labels.findIndex((label) => label === named[1] || label.startsWith(`${named[1]}:`) || label.startsWith(`${named[1]} `));
  return index < 0 ? undefined : index;
}

/** Locate a named argument with an omitted value and its closing delimiter. */
export function missingNamedArgument(
  text: string,
  start: number,
  end: number,
): { readonly name: string; readonly offset: number; readonly delimiter: number } | undefined {
  const call = callContext(text, start);
  if (call === undefined) return undefined;
  const argument = callArgumentOffsets(text, call.nameOffset + call.name.length)[call.activeParameter];
  if (argument === undefined || start < argument) return undefined;
  const missing = /^([A-Za-z_][A-Za-z0-9_]*)(\s*=)\s*(?=[,)])/u.exec(text.slice(argument));
  if (missing === null) return undefined;
  const delimiter = argument + missing[0].length;
  if (end > delimiter + 1) return undefined;
  const [, name, assignment] = missing;
  if (name === undefined || assignment === undefined) return undefined;
  return { name, offset: argument + name.length + assignment.length, delimiter };
}

export interface FileRename { readonly oldUri: string; readonly newUri: string }

/**
 * The import-path edits a file rename or move needs (LSP `workspace/willRenameFiles`): every relative
 * `import "path"` that names a renamed file (or a file under a renamed folder) gets the path to its new place, and a
 * moved file's own relative imports are rewritten from its new location. Standard-library imports (`abla/...`) are
 * left alone. Returns the edits by file URI (the file's URI before the rename).
 */
export function importRenameEdits(
  files: readonly { readonly uri: string; readonly text: string }[],
  requestedRenames: readonly FileRename[],
): Map<string, TextEdit[]> {
  const renames = requestedRenames.map((rename) => ({ oldUri: canonicalUri(rename.oldUri), newUri: canonicalUri(rename.newUri) }));
  const moved = (uri: string): string => {
    for (const rename of renames) {
      if (uri === rename.oldUri) return rename.newUri;
      const folder = rename.oldUri.endsWith("/") ? rename.oldUri : `${rename.oldUri}/`;
      if (uri.startsWith(folder)) return `${rename.newUri.replace(/\/$/u, "")}/${uri.slice(folder.length)}`;
    }
    return uri;
  };
  const relative = (from: string, to: string): string => {
    const fromParts = new URL(".", from).pathname.split("/").filter((part) => part !== "");
    const toParts = new URL(to).pathname.split("/").filter((part) => part !== "");
    let shared = 0;
    while (shared < fromParts.length && shared < toParts.length - 1 && fromParts[shared] === toParts[shared]) shared += 1;
    const up = fromParts.slice(shared).map(() => "..");
    return [...up, ...toParts.slice(shared)].map((part, index) => (index < up.length ? part : decodeURIComponent(part))).join("/");
  };
  const edits = new Map<string, TextEdit[]>();
  const importPattern = /^(\s*import\s+(?:contract\s+)?")([^"\r\n]+)"/gmu;
  for (const file of files) {
    const positions = new PositionMap(file.text);
    const location = canonicalUri(file.uri);
    const newLocation = moved(location);
    for (const match of file.text.matchAll(importPattern)) {
      const requested = match[2];
      const matchOffset = match.index;
      if (requested === undefined || matchOffset === undefined || match[1] === undefined) continue;
      if (requested.startsWith("abla/") || /^[a-z][a-z0-9+.-]*:/u.test(requested)) continue;
      let target: string;
      try { target = canonicalUri(new URL(requested, location).href); } catch { continue; }
      const movedTarget = moved(target);
      if (movedTarget === target && newLocation === location) continue;
      const rewritten = relative(newLocation, movedTarget);
      if (rewritten === requested) continue;
      const start = matchOffset + match[1].length;
      const list = edits.get(file.uri) ?? [];
      list.push({ range: positions.range({ start, end: start + requested.length }), newText: rewritten });
      edits.set(file.uri, list);
    }
  }
  return edits;
}

/**
 * Whether a source file is an `ablac test` program: it imports `abla/test` (its `main` makes checks and returns
 * `testsPassed()`), or is named `test.ab` / `*_test.ab` / `*.test.ab`.
 */
export function isTestProgram(uri: string, text: string): boolean {
  if (/^\s*import\s+"abla\/test"/mu.test(text)) return true;
  const name = decodeURIComponent(uri.slice(uri.lastIndexOf("/") + 1));
  return name === "test.ab" || name.endsWith("_test.ab") || name.endsWith(".test.ab");
}

/**
 * The symbols the compiler made for what it generates (an enum's `__abla_enum_name_Button` and `__abla_enum_from_Button` helpers, with their
 * parameters) are no part of the program the editor shows: an outline, a workspace search or a completion list does not name them.
 */
export function hideGeneratedSymbols(symbols: readonly AblaSymbol[]): readonly AblaSymbol[] {
  if (!symbols.some((symbol) => symbol.name.startsWith("__abla_"))) return symbols;
  const hidden = new Set(symbols.filter((symbol) => symbol.name.startsWith("__abla_")).map((symbol) => symbol.id));
  return symbols.filter((symbol) => !hidden.has(symbol.id) && (symbol.containerId === undefined || !hidden.has(symbol.containerId)));
}

/** The cases of the enum `Button` after `Button.`: the enum's own children (the compiler lists an enum as a `type` over its integer); none when the name is no (single) one. */
export function enumCaseSymbols(symbols: readonly AblaSymbol[], receiverName: string): readonly AblaSymbol[] {
  const enums = symbols.filter((symbol) => (symbol.kind === "enum" || symbol.kind === "type") && symbol.name === receiverName);
  const only = enums[0];
  if (enums.length !== 1 || only === undefined) return [];
  return symbols.filter((symbol) => symbol.containerId === only.id);
}

const instanceMark = "__abla_generic_";
const instanceEscapes: Readonly<Record<string, string>> = { u: "_", c: ":", l: "(", r: ")", s: ",", d: "-", g: ">", a: "<", q: "?", t: "@", p: ".", w: " " };
const typeFamilies: Readonly<Record<string, string>> = { array: "array", shared: "Shared", weak: "Weak", mutex: "Mutex", cell: "Cell", generator: "Generator", task: "Task", thread: "Thread" };

/** A generic instance's type arguments as the compiler escaped them in its name (`i64_sstring` is `i64,string`). */
function unescapeInstanceArguments(text: string): string {
  let output = "";
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] ?? "";
    if (character !== "_" || index + 1 >= text.length) { output += character; continue; }
    const code = text[index + 1] ?? "";
    if (code === "x" && index + 3 < text.length) { output += String.fromCharCode(Number.parseInt(text.slice(index + 2, index + 4), 16)); index += 3; continue; }
    output += instanceEscapes[code] ?? "";
    index += 1;
  }
  return output;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === "(" || character === "<") depth += 1;
    else if (character === ")" || character === ">") depth -= 1;
    else if (character === "," && depth === 0) { parts.push(text.slice(start, index)); start = index + 1; }
  }
  parts.push(text.slice(start));
  return parts;
}

function parseCompilerType(text: string, at: number): { readonly shown: string; readonly next: number } {
  let end = at;
  while (end < text.length && /[A-Za-z0-9_]/u.test(text[end] ?? "")) end += 1;
  const head = text.slice(at, end);
  if (text[end] === ":") {
    if (head === "nullable") {
      const inner = parseCompilerType(text, end + 1);
      return { shown: inner.shown.includes("->") ? `(${inner.shown})?` : `${inner.shown}?`, next: inner.next };
    }
    const family = typeFamilies[head];
    if (family !== undefined) {
      const inner = parseCompilerType(text, end + 1);
      return { shown: `${family}<${inner.shown}>`, next: inner.next };
    }
    if (head === "map") {
      const key = parseCompilerType(text, end + 1);
      if (text[key.next] === ":") {
        const value = parseCompilerType(text, key.next + 1);
        return { shown: `Map<${key.shown}, ${value.shown}>`, next: value.next };
      }
    }
    if (head === "function" && text[end + 1] === "(") {
      const parameters: string[] = [];
      let cursor = end + 2;
      while (cursor < text.length && text[cursor] !== ")") {
        const parameter = parseCompilerType(text, cursor);
        parameters.push(parameter.shown);
        cursor = parameter.next;
        if (text[cursor] === ",") cursor += 1;
      }
      if (text[cursor] === ")" && text.startsWith("->", cursor + 1)) {
        const result = parseCompilerType(text, cursor + 3);
        return { shown: `(${parameters.join(", ")}) -> ${result.shown}`, next: result.next };
      }
    }
  }
  const mark = head.indexOf(instanceMark);
  if (mark > 0) {
    const args = splitTopLevel(unescapeInstanceArguments(head.slice(mark + instanceMark.length))).map((argument) => shownType(argument));
    return { shown: `${head.slice(0, mark)}<${args.join(", ")}>`, next: end };
  }
  return { shown: head === "i64" ? "int" : head, next: Math.max(end, at + 1) };
}

/**
 * A type as the program writes it: the compiler's own spelling (`nullable:Button`, `array:Point`, `Pair__abla_generic_i64_sstring`, `i64`) is
 * `Button?`, `array<Point>`, `Pair<int, string>` and `int`. A text that does not read whole as one type is kept as it came.
 */
export function shownType(type: string): string {
  try {
    const parsed = parseCompilerType(type, 0);
    return parsed.next === type.length && parsed.shown !== "" ? parsed.shown : type;
  } catch {
    return type;
  }
}

/** What an enum has that its source does not write: `Button.fromValue(n)` and the number of a value, `b.value`. */
export interface EnumMember {
  readonly label: string;
  readonly kind: "function" | "property";
  /** The member as the language writes it, for hover and the completion's detail. */
  readonly signature: string;
  readonly documentation: string;
}

/** The enum `name` (listed by the compiler as a `type` over its integer, with the variants as children), or undefined. */
function enumNamed(symbols: readonly AblaSymbol[], name: string): AblaSymbol | undefined {
  const found = symbols.filter((symbol) => (symbol.kind === "enum" || symbol.kind === "type") && symbol.name === name &&
    symbols.some((child) => child.containerId === symbol.id));
  return found.length === 1 ? found[0] : undefined;
}

/**
 * The members of an enum that are not variants: `fromValue` after the enum's name (`Button.`), `value` after a value of it (`b.`, whose type
 * the compiler named). Empty when the receiver is neither.
 */
export function enumMembers(symbols: readonly AblaSymbol[], receiver: { readonly name: string; readonly type?: string }): readonly EnumMember[] {
  const typeEnum = enumNamed(symbols, receiver.name);
  if (typeEnum !== undefined) {
    const underlying = /^type\s+(\S+)/u.exec(typeEnum.detail)?.[1] ?? "int";
    return [{
      label: "fromValue", kind: "function", signature: `fun fromValue(value: int): ${typeEnum.name}?`,
      documentation: `The ${typeEnum.name} numbered \`value\` (an integer of any width; ${underlying} is the enum's own), or \`null\` when no variant has that number.`,
    }];
  }
  const valueType = receiver.type === undefined ? undefined : shownType(receiver.type).replace(/\?$/u, "");
  const valueEnum = valueType === undefined ? undefined : enumNamed(symbols, valueType);
  if (valueEnum !== undefined) {
    const underlying = /^type\s+(\S+)/u.exec(valueEnum.detail)?.[1] ?? "int";
    return [{
      label: "value", kind: "property", signature: `val value: ${underlying === "i64" ? "int" : underlying}`,
      documentation: `The number of this ${valueEnum.name} variant. \`"$b"\` is its name.`,
    }];
  }
  return [];
}

/** Where an `is` arm of a `when` is being written: the subject's text and where it ends (before its `)`), or undefined. */
export function isArmContext(text: string, offset: number): { readonly subject: string; readonly subjectEnd: number } | undefined {
  const written = /(?:^|[\s{,])is\s+([A-Za-z0-9_<>?.]*)$/u.exec(text.slice(0, offset));
  if (written === null) return undefined;
  const begin = offset - (written[1] ?? "").length;
  // The `{` that opens the `when` this arm is in: the first one nothing closed since.
  let depth = 0;
  let cursor = begin;
  while (cursor > 0) {
    cursor -= 1;
    const character = text[cursor];
    if (character === "}") depth += 1;
    else if (character === "{") {
      if (depth === 0) break;
      depth -= 1;
    }
  }
  if (cursor <= 0 || text[cursor] !== "{") return undefined;
  let close = cursor;
  while (close > 0 && /\s/u.test(text[close - 1] ?? "")) close -= 1;
  if (text[close - 1] !== ")") return undefined;
  let level = 0;
  let open = close - 1;
  for (; open >= 0; open -= 1) {
    if (text[open] === ")") level += 1;
    else if (text[open] === "(") { level -= 1; if (level === 0) break; }
  }
  if (open < 0 || !/\bwhen\s*$/u.test(text.slice(Math.max(0, open - 8), open))) return undefined;
  return { subject: text.slice(open + 1, close - 1).trim(), subjectEnd: close - 1 };
}

/** The classes whose header names `interfaceName` among what they conform to, each as the `is` arm for a subject of that interface. */
export function conformingArms(symbols: readonly AblaSymbol[], subjectType: string, headerOf: (symbol: AblaSymbol) => string = (symbol) => symbol.signature ?? symbol.detail): readonly { readonly label: string; readonly detail: string }[] {
  const shown = shownType(subjectType).replace(/\?$/u, "");
  const angle = shown.indexOf("<");
  const interfaceName = angle < 0 ? shown : shown.slice(0, angle);
  const subjectArguments = angle < 0 ? [] : splitTopLevel(shown.slice(angle + 1, shown.length - 1)).map((entry) => entry.trim());
  const found: { label: string; detail: string }[] = [];
  for (const symbol of symbols) {
    if (symbol.kind !== "class") continue;
    const header = headerOf(symbol);
    const conformsAt = /\)\s*:\s*([^{=]*)/u.exec(header)?.[1];
    if (conformsAt === undefined) continue;
    const conformances = splitTopLevel(conformsAt.trim()).map((entry) => entry.trim());
    const matching = conformances.find((entry) => entry === interfaceName || entry.startsWith(`${interfaceName}<`));
    if (matching === undefined) continue;
    const parameters = /^class\s+[A-Za-z0-9_]+<([^>]*(?:<[^>]*>[^>]*)*)>/u.exec(header)?.[1];
    let label = symbol.name;
    if (parameters !== undefined && subjectArguments.length > 0) {
      const names = splitTopLevel(parameters).map((entry) => entry.trim().split(":")[0] ?? "");
      const given = matching.includes("<") ? splitTopLevel(matching.slice(matching.indexOf("<") + 1, matching.lastIndexOf(">"))).map((entry) => entry.trim()) : [];
      const bound = names.map((name) => { const place = given.indexOf(name); return place < 0 ? undefined : subjectArguments[place]; });
      if (bound.every((entry) => entry !== undefined)) label = `${symbol.name}<${bound.join(", ")}>`;
    }
    found.push({ label, detail: header });
  }
  return found;
}

/** Whether `symbol` is a binding of a body: a local, a loop's variable, a lambda's parameter (what the compiler gives no signature of). */
export function isLocalBinding(symbol: AblaSymbol): boolean {
  return symbol.signature === undefined && /^(?:local\.(?:val|var|own)|for|lambda\.parameter)/u.test(symbol.detail);
}

/** The type of the first use of `declarationId` that the compiler typed: its declaration has none, and a binding with no written type has this one. */
export function bindingType(analysis: DocumentAnalysis, declarationId: string): string | undefined {
  const typed = analysis.occurrences.find((occurrence) => occurrence.declarationId === declarationId && occurrence.type !== undefined && occurrence.type !== "");
  return typed?.type;
}

/** A binding as hover shows it: `val letter: int`, `var total: int`, `x: string` for a lambda's parameter (a destructured name is a `val`). */
export function localSignature(symbol: AblaSymbol, sourceSignature: string, type: string | undefined): string {
  const keyword = /^local\.var/u.test(symbol.detail) ? "var " : /^lambda\.parameter/u.test(symbol.detail) ? "" : "val ";
  const written = /^(?:val|var)\s+[A-Za-z_][A-Za-z0-9_]*\s*:\s*\S/u.test(sourceSignature);
  if (written) return sourceSignature;
  return `${keyword}${symbol.name}${type === undefined || type === "" ? "" : `: ${shownType(type)}`}`;
}

/** A symbol of the outline with the symbols declared inside it. */
export interface OutlineNode {
  readonly symbol: AblaSymbol;
  readonly children: OutlineNode[];
}

/**
 * What a file's outline lists: its declarations with their members (a class's fields and methods, an enum's variants) nested under them.
 * A body's bindings (locals, loop variables, lambda parameters) and a function's parameters are not part of it.
 */
export function outlineSymbols(symbols: readonly AblaSymbol[]): readonly OutlineNode[] {
  const kept = symbols.filter((symbol) => !isLocalBinding(symbol) && symbol.kind !== "parameter");
  const nodes = new Map<string, OutlineNode>(kept.map((symbol) => [symbol.id, { symbol, children: [] }]));
  const roots: OutlineNode[] = [];
  for (const symbol of kept) {
    const node = nodes.get(symbol.id);
    if (node === undefined) continue;
    const parent = symbol.containerId === undefined ? undefined : nodes.get(symbol.containerId);
    if (parent !== undefined && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

/**
 * The import a directory's index offers in place of one file's: an import fix `import "../render/mesh.ab"` where `../render/index.ab` has
 * `export import "mesh.ab"` is `import "../render/index.ab"`. `readIndex` gives the text of the index file at a path, or undefined when there is none. A file of
 * the directory itself imports its siblings directly, and gets none.
 */
export function indexImportEdit(
  newText: string,
  importer: string,
  readIndex: (file: string) => string | undefined,
): { readonly path: string; readonly newText: string } | undefined {
  const match = /import\s+"(\.{1,2}\/[^"]+\.ab)"/u.exec(newText);
  const written = match?.[1];
  if (written === undefined) return undefined;
  const importerDirectory = pathPosix.dirname(importer.replaceAll("\\", "/"));
  const target = pathPosix.normalize(pathPosix.join(importerDirectory, written));
  const directory = pathPosix.dirname(target);
  const name = pathPosix.basename(target);
  const index = pathPosix.join(directory, "index.ab");
  if (name === "index.ab" || directory === importerDirectory) return undefined;
  const text = readIndex(index);
  if (text === undefined) return undefined;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  if (!new RegExp(`^\\s*export\\s+import\\s+"(?:\\./)?${escaped}"\\s*(?://.*)?$`, "mu").test(text)) return undefined;
  const relative = pathPosix.relative(importerDirectory, index);
  const path = relative.startsWith(".") ? relative : `./${relative}`;
  return { path, newText: newText.replace(written, path) };
}

/**
 * The parameter-name hints of one call: `name:` before each positional argument, from the parameter at its position.
 * A named argument (`scale = 3`, `height: 2`) already says what it is for and gets none, and neither does an argument that
 * is a variable of the parameter's own name (`area(width, 4)`).
 */
export function parameterNameHints(
  text: string,
  nameEnd: number,
  parameterNames: readonly string[],
  opening?: GenericOpening,
): readonly { readonly offset: number; readonly label: string }[] {
  const hints: { offset: number; label: string }[] = [];
  const starts = callArgumentOffsets(text, opening?.(nameEnd) ?? nameEnd, opening);
  for (let argument = 0; argument < starts.length && argument < parameterNames.length; argument += 1) {
    const offset = starts[argument];
    const name = parameterNames[argument];
    if (offset === undefined || name === undefined) continue;
    const written = text.slice(offset, offset + 160);
    if (/^[A-Za-z_][A-Za-z0-9_]*\s*(?::|=(?!=))/u.test(written)) continue;
    const same = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:[,)]|$)/u.exec(written);
    if (same !== null && same[1] === name) continue;
    hints.push({ offset, label: `${name}:` });
  }
  return hints;
}

/**
 * `: T` after the parameter list of a function written with an expression body and no result type (`fun half(x: int) = x / 2`),
 * using the compiler’s declaration type. Older compilers report `fun inferred`, so fall back to a call result
 * only for non-generic declarations outside generic classes. A single instantiation can give a misleading type.
 */
export function inferredReturnHints(
  analysis: DocumentAnalysis,
  start: number,
  end: number,
): readonly { readonly offset: number; readonly label: string }[] {
  const hints: { offset: number; label: string }[] = [];
  const text = analysis.text;
  const types = new Map<string, string>();
  for (const occurrence of analysis.occurrences) {
    if (occurrence.declarationId === undefined || occurrence.type === undefined || occurrence.type === "" || types.has(occurrence.declarationId)) continue;
    types.set(occurrence.declarationId, occurrence.type);
  }
  const generic = new Set(analysis.symbols.filter((symbol) => /^[^(]*</u.test(symbol.signature ?? "")).map((symbol) => symbol.id));
  for (const symbol of analysis.symbols) {
    if (symbol.kind !== "function" || !symbol.detail.startsWith("fun ")) continue;
    const known = symbol.detail.slice(4).trim();
    if (known === "inferred" && (generic.has(symbol.id) || (symbol.containerId !== undefined && generic.has(symbol.containerId)))) continue;
    const at = symbol.selectionRange.end;
    if (at < start - 4096 || symbol.selectionRange.start > end || text[at] !== "(") continue;
    let depth = 0;
    let close = -1;
    for (let cursor = at; cursor < text.length && cursor < at + 4096; cursor += 1) {
      const character = text[cursor];
      if (character === "(") depth += 1;
      else if (character === ")") {
        depth -= 1;
        if (depth === 0) { close = cursor + 1; break; }
      }
    }
    if (close < 0 || close < start || close > end) continue;
    if (!/^\s*=(?!=)/u.test(text.slice(close, close + 8))) continue;
    const type = known === "inferred" ? types.get(symbol.id) : known;
    if (type === undefined || type === "" || type === "void") continue;
    hints.push({ offset: close, label: `: ${shownType(type)}` });
  }
  return hints;
}
