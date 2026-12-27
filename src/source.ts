import type {
  AblaDiagnostic,
  AblaOccurrence,
  AblaSymbol,
  AblaSymbolKind,
  Analyzer,
  DocumentAnalysis,
  OffsetRange,
} from "./model.js";

interface Token {
  readonly kind: "identifier" | "string" | "punctuation";
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly depth: number;
  readonly groupDepth: number;
}

interface ScanResult {
  readonly tokens: readonly Token[];
  readonly diagnostics: readonly AblaDiagnostic[];
  readonly matchingBraces: ReadonlyMap<number, number>;
}

const declarationKinds = new Map<string, AblaSymbolKind>([
  ["fun", "function"],
  ["class", "class"],
  ["enum", "enum"],
  ["val", "value"],
  ["var", "variable"],
]);

const identifierStart = /[A-Za-z_]/;
const identifierPart = /[A-Za-z0-9_]/;

// An apostrophe on its own (including one in prose) opens no literal.
const characterLiteral = /'(?:[^\r\n'\\\x80-\uffff]|\\(?:[nrtb0\\'"]|x[\da-fA-F]{2}|u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\})))'/y;
const provider = /\$[A-Za-z_]\w*\s*\{/y;

// A braced provider owns the text between its delimiters. Its quotes and
// URLs are not Abla tokens. Don't guess a string context in a partial body.
export function opaqueEnd(text: string, start: number): number | undefined {
  if (text[start] === "'") {
    characterLiteral.lastIndex = start;
    return characterLiteral.test(text) ? characterLiteral.lastIndex : undefined;
  }
  if (text[start] !== "$") return undefined;
  provider.lastIndex = start;
  if (!provider.test(text)) return undefined;
  let depth = 1;
  for (let i = provider.lastIndex; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

// Treat a whole string as one token, including quotes inside its interpolations.
// An unfinished literal at the cursor consumes the rest of the scanned prefix.
function literalEnd(text: string, start: number, mention?: (identifier?: string) => void): number | "code" | "text" {
  const close: string[] = [];
  let i = start;
  while (i < text.length) {
    const ch = text[i++]!;
    const end = close.at(-1);
    if (ch === end) {
      close.pop();
    } else if (end === '"') {
      if (ch === "\\") i++;
      else if (ch === "$" && text[i] === "{") { i++; close.push("}"); }
      else if (ch === "$" && identifierStart.test(text[i] ?? "")) {
        const begin = i;
        while (identifierPart.test(text[i] ?? "")) i++;
        mention?.(text.slice(begin, i));
        if (i === text.length) return "code";
      }
    } else if (mention && identifierStart.test(ch)) {
      const begin = i - 1;
      while (identifierPart.test(text[i] ?? "")) i++;
      mention(text.slice(begin, i));
    } else if (ch === '"' && text.startsWith('""', i)) {
      mention?.();
      const stop = text.indexOf('"""', i + 2);
      if (stop < 0) return "text";
      i = stop + 3;
    } else if (ch === '"') close.push(ch);
    else if (ch === "'" || ch === "$") {
      mention?.();
      i = opaqueEnd(text, i - 1) ?? i;
      if (i < 0) return "code";
    }
    else if (ch === "{") close.push("}");
    else if (ch === "/" && text[i] === "/") {
      i = lineEnd(text, i);
      if (i === text.length) return "text";
    }
    else if (ch === "/" && text[i] === "*") {
      const stop = text.indexOf("*/", i + 1);
      if (stop < 0) return "text";
      i = stop + 2;
    }
    if (!close.length) return i;
  }
  return close.at(-1) === "}" ? "code" : "text";
}

/** The cursor may still be inside a comment or literal when the file doesn't parse. */
export function codeAtCursor(prefix: string): boolean {
  for (let i = 0; i < prefix.length;) {
    if (prefix.startsWith("//", i)) {
      i = lineEnd(prefix, i);
      if (i === prefix.length) return false;
    } else if (prefix.startsWith("/*", i)) {
      const stop = prefix.indexOf("*/", i + 2);
      if (stop < 0) return false;
      i = stop + 2;
    } else if (prefix[i] === "'" || prefix[i] === "$") {
      i = opaqueEnd(prefix, i) ?? i + 1;
      if (i < 0) return true;
    } else if (prefix[i] === '"') {
      const end = literalEnd(prefix, i);
      if (typeof end === "number") i = end;
      else if (end === "code" || prefix.startsWith('"""', i)) return end === "code";
      else {
        const newline = lineEnd(prefix, i);
        if (newline === prefix.length) return false;
        i = newline + 1;
      }
    } else i++;
  }
  return true;
}

function scan(text: string): ScanResult {
  const tokens: Token[] = [];
  const diagnostics: AblaDiagnostic[] = [];
  const matchingBraces = new Map<number, number>();
  const braces: Array<{ token: number; offset: number }> = [];
  let depth = 0;
  let groupDepth = 0;
  let offset = 0;

  while (offset < text.length) {
    const character = text[offset] ?? "";
    const next = text[offset + 1] ?? "";
    if (/\s/.test(character)) {
      offset += 1;
      continue;
    }
    if (character === "/" && next === "/") {
      offset += 2;
      while (offset < text.length && text[offset] !== "\n") offset += 1;
      continue;
    }
    if (character === "/" && next === "*") {
      const begin = offset;
      offset += 2;
      while (
        offset + 1 < text.length &&
        !(text[offset] === "*" && text[offset + 1] === "/")
      ) {
        offset += 1;
      }
      if (offset + 1 >= text.length) {
        diagnostics.push({
          code: "E_UNTERMINATED_BLOCK_COMMENT",
          message: "unterminated block comment",
          range: { start: begin, end: text.length },
        });
        break;
      }
      offset += 2;
      continue;
    }
    const opaque = opaqueEnd(text, offset);
    if (character === '"' || opaque !== undefined) {
      const begin = offset;
      const end = opaque === -1 ? lineEnd(text, begin) : opaque ?? literalEnd(text, begin);
      offset = typeof end === "number" ? end :
        text.startsWith('"""', begin) || end === "code" ? text.length : lineEnd(text, begin);
      tokens.push({
        kind: "string",
        text: text.slice(begin, offset),
        start: begin,
        end: offset,
        depth,
        groupDepth,
      });
      if (typeof end !== "number") {
        diagnostics.push({
          code: "E_UNTERMINATED_STRING",
          message: "unterminated string literal",
          range: { start: begin, end: offset },
        });
      }
      continue;
    }
    if (identifierStart.test(character)) {
      const begin = offset;
      offset += 1;
      while (offset < text.length && identifierPart.test(text[offset] ?? "")) {
        offset += 1;
      }
      tokens.push({
        kind: "identifier",
        text: text.slice(begin, offset),
        start: begin,
        end: offset,
        depth,
        groupDepth,
      });
      continue;
    }

    const tokenIndex = tokens.length;
    if ((character === ")" || character === "]") && groupDepth > 0) {
      groupDepth -= 1;
    }
    if (character === "}") {
      if (braces.length === 0) {
        diagnostics.push({
          code: "E_UNEXPECTED_CLOSING_BRACE",
          message: "unexpected closing brace",
          range: { start: offset, end: offset + 1 },
        });
      } else {
        depth -= 1;
        const opening = braces.pop();
        if (opening !== undefined) {
          matchingBraces.set(opening.token, tokenIndex);
          matchingBraces.set(tokenIndex, opening.token);
        }
      }
    }
    tokens.push({
      kind: "punctuation",
      text: character,
      start: offset,
      end: offset + 1,
      depth,
      groupDepth,
    });
    if (character === "{") {
      braces.push({ token: tokenIndex, offset });
      depth += 1;
    }
    if (character === "(" || character === "[") groupDepth += 1;
    offset += 1;
  }

  for (const opening of braces) {
    diagnostics.push({
      code: "E_UNCLOSED_BRACE",
      message: "unclosed brace",
      range: { start: opening.offset, end: opening.offset + 1 },
    });
  }
  return { tokens, diagnostics, matchingBraces };
}

/** Only query for an identifier token. Comments have no token and quoted text has a string token. */
export function importCompletionContext(text: string, begin: number, offset: number, explicit: boolean): boolean {
  if (begin === offset || (!explicit && offset - begin < 3)) return false;
  const { tokens } = scan(text.slice(0, offset));
  const token = tokens.at(-1);
  const prev = tokens.at(-2);
  if (token?.kind !== "identifier" || token.start !== begin || prev?.text === ".") return false;
  if (explicit) return true;
  if (!prev || declarationKinds.has(prev.text) || prev.text === "import") return false;
  return /^(?:return|else|in|throw|[=({[,;!+*/%&|?^-])$/u.test(prev.text) ||
    (token.depth > 0 && text.slice(prev.end, begin).includes("\n"));
}

function lineEnd(text: string, offset: number): number {
  const found = text.indexOf("\n", offset);
  return found < 0 ? text.length : found;
}

function declarationEnd(
  text: string,
  tokens: readonly Token[],
  matchingBraces: ReadonlyMap<number, number>,
  keywordIndex: number,
): number {
  const keyword = tokens[keywordIndex];
  if (keyword === undefined) return text.length;
  for (let index = keywordIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || token.depth < keyword.depth) break;
    if (token.groupDepth !== keyword.groupDepth) continue;
    if (token.depth === keyword.depth && token.text === "{") {
      const closingIndex = matchingBraces.get(index);
      const closing = closingIndex === undefined ? undefined : tokens[closingIndex];
      return closing?.end ?? text.length;
    }
    if (
      index > keywordIndex + 1 &&
      token.depth === keyword.depth &&
      declarationKinds.has(token.text)
    ) {
      return token.start;
    }
  }
  return lineEnd(text, keyword.end);
}

function declarationName(
  tokens: readonly Token[],
  keywordIndex: number,
): { token: Token; detail: string } | undefined {
  const keyword = tokens[keywordIndex];
  if (keyword === undefined) return undefined;
  let first: Token | undefined;
  for (let index = keywordIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || token.depth !== keyword.depth) break;
    if (token.groupDepth !== keyword.groupDepth) continue;
    if (token.kind === "identifier") {
      if (first === undefined) first = token;
      const dot = tokens[index + 1];
      const member = tokens[index + 2];
      if (
        dot?.text === "." &&
        member?.kind === "identifier" &&
        member.depth === keyword.depth &&
        member.groupDepth === keyword.groupDepth
      ) {
        return { token: member, detail: `${keyword.text} ${first.text}.` };
      }
      return { token, detail: keyword.text };
    }
  }
  return undefined;
}

function containingSymbol(
  symbols: readonly AblaSymbol[],
  range: OffsetRange,
): AblaSymbol | undefined {
  let result: AblaSymbol | undefined;
  for (const symbol of symbols) {
    if (
      symbol.range.start <= range.start &&
      range.end <= symbol.range.end &&
      symbol.range.start !== range.start
    ) {
      if (result === undefined || symbol.range.start >= result.range.start) {
        result = symbol;
      }
    }
  }
  return result;
}

export class SyntaxAnalyzer implements Analyzer {
  analyze(uri: string, version: number, text: string): DocumentAnalysis {
    const result = scan(text);
    const symbols: AblaSymbol[] = [];
    for (let index = 0; index < result.tokens.length; index += 1) {
      const keyword = result.tokens[index];
      if (
        keyword === undefined ||
        keyword.kind !== "identifier" ||
        !declarationKinds.has(keyword.text)
      ) {
        continue;
      }
      if (keyword.depth > 1 || keyword.groupDepth !== 0) continue;
      const named = declarationName(result.tokens, index);
      if (named === undefined) continue;
      const kind = declarationKinds.get(keyword.text);
      if (kind === undefined) continue;
      const range = {
        start: keyword.start,
        end: declarationEnd(text, result.tokens, result.matchingBraces, index),
      };
      const container = containingSymbol(symbols, range);
      const id = `syntax:${uri}:${named.token.start}:${named.token.text}`;
      symbols.push({
        id,
        name: named.token.text,
        kind,
        uri,
        range,
        selectionRange: { start: named.token.start, end: named.token.end },
        detail: named.detail,
        topLevel: keyword.depth === 0,
        ...(container === undefined ? {} : { containerId: container.id }),
      });
    }

    const declarations = new Map<number, string>();
    for (const symbol of symbols) {
      declarations.set(symbol.selectionRange.start, symbol.id);
    }
    const occurrences: AblaOccurrence[] = result.tokens
      .filter((token) => token.kind === "identifier")
      .map((token) => {
        const declarationId = declarations.get(token.start);
        return {
          name: token.text,
          range: { start: token.start, end: token.end },
          ...(declarationId === undefined ? {} : { declarationId }),
        };
      });

    return {
      authority: "syntax",
      uri,
      version,
      text,
      symbols,
      occurrences,
      diagnostics: result.diagnostics,
    };
  }
}

export function identifierAt(
  analysis: DocumentAnalysis,
  offset: number,
): AblaOccurrence | undefined {
  return analysis.occurrences.find(
    (occurrence) => occurrence.range.start <= offset && offset < occurrence.range.end,
  );
}

/** In a qualified enum pattern, rank cases already handled by this when last.
 * Ignore comments, strings and arms inside other blocks. */
export function usedEnumCases(text: string, dot: number, name: string): Set<string> | undefined {
  const {tokens, matchingBraces} = scan(text);
  const at = tokens.findIndex(t => t.start === dot) - 1;
  const receiver = tokens[at];
  if (!receiver || receiver.text !== name || !receiver.depth) return;
  const prior = tokens[at - 1];
  if (!prior || (prior.text !== "{" && !text.slice(prior.end,receiver.start).includes("\n"))) return;
  if (prior.text === ">" && tokens[at - 2]?.text === "-") return;
  const open = tokens.slice(0,at).findLastIndex(t => t.text === "{" && t.depth === receiver.depth - 1);
  const brace = tokens[open];
  if (!brace || brace.groupDepth !== receiver.groupDepth || tokens[open-1]?.text !== ")") return;
  const paren = tokens.slice(0,open).findLastIndex(t => t.text === "(" && t.groupDepth === brace.groupDepth);
  if (tokens[paren-1]?.text !== "when") return;
  const used = new Set<string>();
  const end = matchingBraces.get(open) ?? tokens.length;
  for (let i = open + 1; i < end; i++) {
    const t = tokens[i]!;
    if (t.depth === receiver.depth && t.groupDepth === receiver.groupDepth && t.text === name && i !== at &&
        tokens[i+1]?.text === "." && tokens[i+3]?.text === "-" && tokens[i+4]?.text === ">")
      used.add(tokens[i+2]!.text);
  }
  return used;
}

// A nested call to the same misspelt method is a separate mistake.
export function argumentsEndAt(text: string, start: number, end: number): boolean {
  const {tokens} = scan(text.slice(start,end));
  return tokens[0]?.text === "(" &&
    tokens.find(t => t.text === ")" && t.groupDepth === 0)?.end === end - start;
}

/** A negative answer must prove the word occurs only in trivia or literal
 * text. Keep opaque providers, uncertain literals and malformed files. */
export function mayMention(text: string, name: string): boolean {
  const {tokens, diagnostics} = scan(text);
  if (diagnostics.length) return true;
  for (const token of tokens) {
    if (token.kind === "identifier" && token.text === name) return true;
    if (token.kind !== "string" || !token.text.includes(name)) continue;
    if (!token.text.startsWith('"') || token.text.startsWith('"""')) return true;
    if (!token.text.includes("$")) continue;
    let possible = false;
    const end = literalEnd(text, token.start, word => { if (!word || word === name) possible = true; });
    if (possible || end !== token.end) return true;
  }
  return false;
}
