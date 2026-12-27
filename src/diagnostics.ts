import { argumentsEndAt } from "./source.js";
import type { AblaDiagnostic, AblaFix } from "./model.js";
import type { PositionMap } from "./positions.js";

/** A fix as it travels in a diagnostic's `data` (LSP ranges), so the code action needs nothing from the message. */
export interface DiagnosticFix {
  readonly title: string;
  readonly kind: string;
  readonly edits: readonly { readonly range: { readonly start: { readonly line: number; readonly character: number }; readonly end: { readonly line: number; readonly character: number } }; readonly newText: string }[];
}

export function diagnosticData(diagnostic: AblaDiagnostic, positions: PositionMap): { readonly fixes: readonly DiagnosticFix[] } | undefined {
  const fixes = diagnostic.fixes ?? [];
  if (fixes.length === 0) return undefined;
  return {
    fixes: fixes.map((fix) => ({
      title: fix.title, kind: fix.kind,
      edits: fix.edits.map((edit) => ({ range: positions.range(edit.range), newText: edit.newText })),
    })),
  };
}

/** The fixes a client sent back in a diagnostic's `data`, or none (a diagnostic of another source, an older server). */
export function dataFixes(data: unknown): readonly DiagnosticFix[] {
  const fixes = (data as { fixes?: unknown } | null | undefined)?.fixes;
  return Array.isArray(fixes) ? (fixes as DiagnosticFix[]).filter((fix) => typeof fix?.title === "string" && Array.isArray(fix.edits)) : [];
}

/** The message with the compiler's help lines under it: VS Code shows the lines on hover and in the Problems view alike. */
export function diagnosticMessage(diagnostic: AblaDiagnostic, notes: readonly string[] = []): string {
  const display = diagnostic.display;
  const help = display?.help ?? diagnostic.help ?? [];
  const lines = [display?.sentence ?? diagnostic.message, ...help.map((line) => `help: ${line}`), ...notes];
  if (display?.detail) lines.push(`detail: ${display.detail}`);
  return lines.join("\n");
}

/** A type error can underline just the first letter of an otherwise valid use. */
export function unknownName(d: AblaDiagnostic, text: string): string | undefined {
  if (d.code !== "E_SEMANTIC") return undefined;
  const name = /^error\[E_SEMANTIC\]: (?:identifier|call\.target):([A-Za-z_]\w*)(?:@\d+)?$/u.exec(d.message)?.[1]
    ?? /^unknown name ([A-Za-z_]\w*)$/u.exec(d.message)?.[1];
  const {start, end} = d.range;
  return name && text.slice(start, end) === name && !/\w/u.test(text[start - 1] ?? "") &&
    !/\w/u.test(text[end] ?? "") ? name : undefined;
}

/** Present the same range when publishing and when matching a returned diagnostic. */
export function editorDiagnostic(d: AblaDiagnostic, text: string): AblaDiagnostic {
  const {start, end} = d.range;
  if (d.code === "E_PARSE_EXPECTED_TOKEN" && text[start - 1] === "." && text[start - 2] !== "." &&
      d.message.includes("expected token `identifier`")) {
    return {...d, range:{start:start - 1, end:start}, display:{sentence:"Write a member name after `.`.", help:[]}};
  }
  if (d.code === "E_SEMANTIC" && d.message.includes(": local.initializer:") && end === start + 1 && text[start] === '"') {
    const literal = /^"[^"\\$\r\n]*"(?=[ \t]*(?:[;}\r\n]|$))/u.exec(text.slice(start));
    if (literal) return {...d, range:{start, end:start + literal[0].length}};
  }
  return d;
}

// These are alternatives the user may choose, never automatic edits on save.
export function localRepairs(d: AblaDiagnostic, text: string, uri: string): AblaFix[] {
  const {start, end} = d.range;
  const token = text.slice(start, end);
  const replace = (newText: string, range = d.range): AblaFix =>
    ({title: "Use '" + newText + "'", kind:"replace", edits:[{range,newText}]});
  if (d.code === "E_PARSE_BINDING_KEYWORD" && (token === "let" || token === "const")) {
    return [replace("val"), replace("var")];
  }
  if (d.code === "E_PARSE_ARGUMENT_SEPARATOR" && /^[\w"']/u.test(token)) {
    const gap = /[ \t]+$/u.exec(text.slice(0,start));
    if (gap && /[\w"')\]]/u.test(text[gap.index - 1] ?? "") && !text.slice(0,start).split("\n").pop()?.includes("//"))
      return [replace(",", {start:gap.index, end:gap.index})];
  }
  if (d.code !== "E_SEMANTIC") return [];
  const detail = d.display?.detail ?? d.message.replace(/^error\[E_SEMANTIC\]: /u, "");
  if (detail === "member:string." + token) {
    if (token === "length") return [replace("size")];
    // Only the known string field, and only an adjacent transposition.
    const field = "size";
    for (let i = 1; i < field.length; i++) {
      if (token === field.slice(0, i - 1) + field[i] + field[i - 1] + field.slice(i + 1))
        return [replace(field)];
    }
  }
  if (/^method\.unknown:array:.+\.push@\d+$/u.test(detail) && token === "push" &&
      d.display?.help.some(line => line.includes(".append("))) return [replace("append")];
  // uppercase is in the prelude. Adding an explicit text import would be redundant.
  if (/^method\.unknown:string\.toUpperCase@\d+$/u.test(detail) && token === "toUpperCase" &&
      /^\s*\(\s*\)/u.test(text.slice(end)) && d.display?.help.some(line => line.includes(".uppercase()")))
    return [replace("uppercase")];
  if (detail === "assignment.immutable:" + token && /^\w+$/u.test(token)) {
    for (const note of d.related ?? []) {
      if (note.uri !== uri || note.message !== "`" + token + "` is declared here with `val`") continue;
      const at = note.range.start;
      if (/^val[ \t]+(\w+)/u.exec(text.slice(at))?.[1] === token)
        return [{...replace("var", {start:at, end:at + 3}), title:"Declare 'var " + token + "'"}];
    }
  }
  return [];
}

// Keep the method diagnostic (including its fix) and independent argument errors.
export function visibleDiagnostics(all: readonly AblaDiagnostic[], text: string): readonly AblaDiagnostic[] {
  if (!all.some(d => d.code === "E_NAMED_ARGUMENT_TARGET")) return all;
  const methods = all.filter(d => d.code === "E_SEMANTIC" && (d.display?.detail ?? d.message).includes("method.unknown:"));
  return all.filter(d => {
    if (d.code !== "E_NAMED_ARGUMENT_TARGET") return true;
    const name = /named call `(\w+)` has no method or extension/u.exec(d.message)?.[1];
    return !name || !methods.some(m => m.range.start >= d.range.start && m.range.end < d.range.end &&
      text.slice(m.range.start,m.range.end) === name && argumentsEndAt(text,m.range.end,d.range.end));
  });
}
