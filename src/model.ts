export type AnalysisAuthority = "compiler" | "syntax";

export interface OffsetRange {
  readonly start: number;
  readonly end: number;
}

export type AblaSymbolKind =
  | "function"
  | "class"
  | "interface"
  | "enum"
  | "type"
  | "parameter"
  | "property"
  | "value"
  | "variable";

export interface AblaSymbol {
  readonly id: string;
  readonly name: string;
  readonly kind: AblaSymbolKind;
  readonly uri: string;
  readonly range: OffsetRange;
  readonly selectionRange: OffsetRange;
  readonly detail: string;
  readonly topLevel: boolean;
  readonly private?: boolean;
  readonly containerId?: string;
  /** What the comment above the declaration says of it (graph-v1 and graph-v2 compilers): shown with the declaration on hover. */
  readonly documentation?: string;
  /** Source header and parameter docs exported by the compiler's shared doc extractor. */
  readonly signature?: string;
  readonly parameters?: readonly {
    readonly name: string;
    readonly label: string;
    readonly documentation?: string;
  }[];
}

export interface AblaOccurrence {
  readonly name: string;
  readonly range: OffsetRange;
  readonly declarationId?: string;
  readonly type?: string;
}

/** One fix the compiler gives a diagnostic: edits to apply as they are (analyze `fixes`). */
export interface AblaFix {
  readonly title: string;
  readonly kind: string;
  readonly edits: readonly { readonly range: OffsetRange; readonly newText: string }[];
}

/** A second place a diagnostic points to (analyze `related`): where a name is first declared, the declaration a trusted-only
 *  use is about, what a borrow comes from. It can be in another document. */
export interface AblaRelated {
  readonly message: string;
  readonly uri: string;
  readonly range: OffsetRange;
}

export interface AblaDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly range: OffsetRange;
  /** Help lines the compiler gives this diagnostic (analyze `help`), without the `help:` prefix. */
  readonly help?: readonly string[];
  /** Presentation only. The canonical message and fixes still identify the diagnostic. */
  readonly display?: {
    readonly sentence: string;
    readonly help: readonly string[];
    readonly detail?: string;
  };
  /** "warning" for a compiler warning (W_UNUSED_IMPORT); absent is an error. */
  readonly severity?: "warning";
  /** "unnecessary": the range is shown greyed out. */
  readonly tags?: readonly string[];
  /** The edits that fix it, when the compiler has them (a did-you-mean, a missing import). */
  readonly fixes?: readonly AblaFix[];
  /** Its second places, when the compiler gives some. */
  readonly related?: readonly AblaRelated[];
}

/** An import of a document as the compiler resolved it: as written, the module it names, its alias ("" for none). */
export interface AblaImport {
  readonly source: string;
  readonly uri: string;
  readonly alias: string;
  readonly exported?: boolean;
}

export interface DocumentAnalysis {
  readonly authority: AnalysisAuthority;
  readonly occurrencesAvailable?: boolean;
  readonly analysisComplete?: boolean;
  readonly writable?: boolean;
  readonly uri: string;
  readonly version: number;
  readonly text: string;
  readonly symbols: readonly AblaSymbol[];
  readonly occurrences: readonly AblaOccurrence[];
  readonly diagnostics: readonly AblaDiagnostic[];
  /** The compiler's resolved imports (packages and aliases included), when it sends them. */
  readonly imports?: readonly AblaImport[];
}

export interface Analyzer {
  analyze(uri: string, version: number, text: string): DocumentAnalysis;
}
