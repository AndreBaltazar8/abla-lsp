import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CompilerWorkspaceSnapshot, CompilerWireSnapshot, CompilerPendingDiagnostic } from "./compiler-protocol.js";
import type { AblaDiagnostic, OffsetRange } from "./model.js";

/** Converts compiler-owned UTF-8 byte offsets into JavaScript/LSP UTF-16 offsets. */
export class Utf8OffsetMap {
  readonly #offsets: readonly number[];
  readonly #bytes: readonly number[];
  // The length of a text with only ASCII characters, where both offsets are the same and no table is built.
  readonly #ascii: number | undefined;

  constructor(text: string) {
    const byteLength = Buffer.byteLength(text, "utf8");
    if (byteLength === text.length) {
      this.#ascii = byteLength; this.#offsets = []; this.#bytes = [];
      return;
    }
    const offsets = new Array<number>(byteLength + 1).fill(0);
    let byteOffset = 0;
    let utf16Offset = 0;
    offsets[0] = 0;
    for (const scalar of text) {
      const bytes = Buffer.byteLength(scalar, "utf8");
      for (let byte = 1; byte < bytes; byte += 1) {
        offsets[byteOffset + byte] = utf16Offset;
      }
      byteOffset += bytes;
      utf16Offset += scalar.length;
      offsets[byteOffset] = utf16Offset;
    }
    this.#offsets = offsets;
    const reverse = new Array<number>(text.length + 1).fill(0);
    for (let byte = 0; byte < offsets.length; byte += 1) {
      const utf16 = offsets[byte];
      if (utf16 !== undefined && (byte === 0 || offsets[byte - 1] !== utf16)) reverse[utf16] = byte;
    }
    // Interior UTF-16 surrogate positions map to the scalar's first byte.
    for (let pos = 1; pos < text.length; pos += 1) {
      if (text.charCodeAt(pos - 1) >= 0xd800 && text.charCodeAt(pos - 1) <= 0xdbff &&
          text.charCodeAt(pos) >= 0xdc00 && text.charCodeAt(pos) <= 0xdfff) reverse[pos] = reverse[pos - 1] ?? 0;
    }
    this.#bytes = reverse;
  }

  offset(byteOffset: number): number {
    if (!Number.isInteger(byteOffset) || byteOffset <= 0) return 0;
    if (this.#ascii !== undefined) return Math.min(byteOffset, this.#ascii);
    return this.#offsets[Math.min(byteOffset, this.#offsets.length - 1)] ?? 0;
  }

  byteOffset(utf16Offset: number): number {
    if (!Number.isInteger(utf16Offset) || utf16Offset <= 0) return 0;
    if (this.#ascii !== undefined) return Math.min(utf16Offset, this.#ascii);
    return this.#bytes[Math.min(utf16Offset, this.#bytes.length - 1)] ?? 0;
  }

  range(range: OffsetRange): OffsetRange {
    return { start: this.offset(range.start), end: this.offset(range.end) };
  }
}

export function normalizeDiagnostics(
  diagnostics: readonly AblaDiagnostic[], offsets: Utf8OffsetMap, source: (key: string) => Utf8OffsetMap | undefined,
): readonly AblaDiagnostic[] {
  return diagnostics.map((diagnostic) => ({
    ...diagnostic,
    range: offsets.range(diagnostic.range),
    ...(diagnostic.fixes === undefined ? {} : {
      fixes: diagnostic.fixes.map((fix) => ({
        ...fix,
        edits: fix.edits.map((edit) => ({ ...edit, range: offsets.range(edit.range) })),
      })),
    }),
    // A second place in a document the answer has no text for can't be placed in UTF-16: it is left out.
    ...(diagnostic.related === undefined ? {} : {
      related: diagnostic.related.flatMap((place) => {
        const map = source(compilerUriKey(place.uri));
        return map === undefined ? [] : [{ ...place, range: map.range(place.range) }];
      }),
    }),
  }));
}

export function normalizeCompilerSnapshot(
  snapshot: CompilerWireSnapshot,
  sourceMaps?: ReadonlyMap<string, Utf8OffsetMap>,
): CompilerWorkspaceSnapshot {
  const maps = sourceMaps ?? new Map(snapshot.documents.map((document) => [compilerUriKey(document.uri), new Utf8OffsetMap(document.text)]));
  return {
    ...snapshot,
    ...(snapshot.pending === undefined ? {} : { pending: normalizePending(snapshot.pending, maps) }),
    revision: snapshot.revision,
    documents: snapshot.documents.map((document) => {
      const offsets = maps.get(compilerUriKey(document.uri)) ?? new Utf8OffsetMap(document.text);
      return {
        ...document,
        ...(document.occurrences === undefined ? { occurrencesAvailable: false } : {}),
        ...(document.symbols === undefined ? { symbolsAvailable: false } : {}),
        ...(document.diagnostics === undefined ? { diagnosticsAvailable: false } : {}),
        symbols: (document.symbols ?? []).map((symbol) => ({
          ...symbol,
          range: offsets.range(symbol.range),
          selectionRange: offsets.range(symbol.selectionRange),
        })),
        occurrences: (document.occurrences ?? []).map((occurrence) => ({
          ...occurrence,
          range: offsets.range(occurrence.range),
        })),
        diagnostics: normalizeDiagnostics(document.diagnostics ?? [], offsets,
          key => key === compilerUriKey(document.uri) ? offsets : maps.get(key)),
      };
    }),
  };
}

export function normalizePending(
  pending: readonly CompilerPendingDiagnostic[], maps: ReadonlyMap<string, Utf8OffsetMap>,
): readonly CompilerPendingDiagnostic[] {
  return pending.map((site) => {
    const map = maps.get(compilerUriKey(site.uri));
    if (map === undefined) throw new Error(`compiler pending span has no source: ${site.uri}`);
    return { ...site, range: map.range(site.range) };
  });
}

/** Lexical file identity only; never follow filesystem symlinks. A Windows drive has one key: VS Code writes `c%3A`, ablac `C:`. */
export function compilerUriKey(uri: string): string {
  try { return uri.startsWith("file:") ? path.resolve(fileURLToPath(uri)).replace(/^[a-z]:(?=\\)/u, (drive) => drive.toUpperCase()) : uri; }
  catch { return uri; }
}

/** One spelling for a file's URI, to compare and join: editors escape more than Node does (`c%3A`, `%28`). Other URIs stay. */
export function canonicalUri(uri: string): string {
  try { return uri.startsWith("file:") ? pathToFileURL(fileURLToPath(uri).replace(/^[a-z]:(?=\\)/u, (drive) => drive.toUpperCase())).href : uri; }
  catch { return uri; }
}
