import type { CompilerDocumentSnapshot } from "./compiler-protocol.js";
import { callArgumentOffsets } from "./editor-features.js";
import type { AblaOccurrence, AblaSymbol } from "./model.js";

// An argument label has no id in graph-v2. Only attach one when the
// compiler resolved the call (including overload selection) and the label
// starts an argument of that exact call. Leave ambiguity for rename to refuse.
export function bindArgumentLabels<T extends Pick<CompilerDocumentSnapshot, "symbols" | "occurrences" | "text" | "syntaxOnly">>(files: readonly T[]): readonly T[] {
  if (!files.some(d => d.occurrences.length)) return files;
  const members = new Map<string, Map<string, AblaSymbol | null>>();
  for (const file of files) {
    if (file.syntaxOnly) continue;
    for (const symbol of file.symbols) {
      if (!symbol.containerId || (symbol.kind !== "parameter" && symbol.kind !== "property")) continue;
      let names = members.get(symbol.containerId);
      if (!names) members.set(symbol.containerId, names = new Map());
      names.set(symbol.name, names.has(symbol.name) ? null : symbol);
    }
  }
  return files.map(file => {
    if (file.syntaxOnly || !file.occurrences.length) return file;
    const labels = new Map<number, AblaOccurrence>();
    for (const use of file.occurrences) {
      if (!use.declarationId && /^\s*=(?!=)/u.test(file.text.slice(use.range.end))) labels.set(use.range.start, use);
    }
    if (!labels.size) return file;
    const bound = new Map<AblaOccurrence, string>();
    for (const call of file.occurrences) {
      const names = call.declarationId && members.get(call.declarationId);
      if (!names) continue;
      for (const offset of callArgumentOffsets(file.text, call.range.end)) {
        const label = labels.get(offset);
        const parameter = label && names.get(label.name);
        if (label && parameter) bound.set(label, parameter.id);
      }
    }
    if (!bound.size) return file;
    return { ...file, occurrences: file.occurrences.map(use => {
      const declarationId = bound.get(use);
      return declarationId ? { ...use, declarationId } : use;
    }) };
  });
}
