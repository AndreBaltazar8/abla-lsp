import type { AblaDiagnostic, AblaImport, AblaOccurrence, AblaSymbol, OffsetRange } from "./model.js";

export const compilerProtocolVersion = 1 as const;

export interface CompilerDocumentSnapshot {
  readonly syntaxOnly?: boolean;
  readonly uri: string;
  readonly version: number;
  readonly text: string;
  readonly symbols: readonly AblaSymbol[];
  readonly occurrences: readonly AblaOccurrence[];
  readonly diagnostics: readonly AblaDiagnostic[];
  readonly imports?: readonly AblaImport[];
  readonly occurrencesAvailable?: boolean;
  readonly symbolsAvailable?: boolean;
  readonly diagnosticsAvailable?: boolean;
}

export type CompilerAnalysisField = "diagnostics" | "symbols" | "occurrences";
export interface CompilerPendingDiagnostic {
  readonly code: string;
  readonly uri: string;
  readonly range: OffsetRange;
  readonly message: string;
}
export interface CompilerProjectIssue {
  readonly code: string;
  readonly message: string;
  readonly uri?: string;
  /** UTF-8 bytes in the manifest on disk, outside the graph's Abla documents. */
  readonly range?: OffsetRange;
}
export interface CompilerGraphMetadata {
  readonly analysisMode?: "graph-v1" | "graph-v2";
  readonly entry?: string;
  readonly complete?: boolean;
  readonly pending?: readonly CompilerPendingDiagnostic[];
  readonly issues?: readonly CompilerProjectIssue[];
  readonly fields?: readonly CompilerAnalysisField[];
  /** Work the compiler leaves to an analyze with nothing changed (e.g. "outside-types": an open file the entry does not
   *  import, typed on its own). A client that ignores it gets that file's parse errors only. */
  readonly deferred?: readonly string[];
}
export interface CompilerWorkspaceSnapshot extends CompilerGraphMetadata {
  readonly revision: string;
  readonly documents: readonly CompilerDocumentSnapshot[];
}

/** Raw projections may omit facts. The normalized model records unavailability. */
export interface CompilerWireDocument extends Omit<CompilerDocumentSnapshot, "symbols" | "occurrences" | "diagnostics"> {
  readonly symbols?: readonly AblaSymbol[];
  readonly occurrences?: readonly AblaOccurrence[];
  readonly diagnostics?: readonly AblaDiagnostic[];
}
export interface CompilerWireSnapshot extends Omit<CompilerWorkspaceSnapshot, "documents"> {
  readonly documents: readonly CompilerWireDocument[];
  /** graph-v2 answers to an analyze that carried `since`: `documents` are only those that changed or are new, `unchanged` and
   *  `removed` list the uris of the others; `full` is true when the compiler no longer held that revision (everything follows). */
  readonly since?: string;
  readonly full?: boolean;
  readonly unchanged?: readonly string[];
  readonly removed?: readonly string[];
}
export type CompilerHierarchyMethod = "query/supertypes" | "query/subtypes" | "query/implementations";
export type CompilerQueryMethod = "query/definition" | "query/hover" | "query/references" | CompilerHierarchyMethod;
/** query/resolve (analysis-resolve-v1): one symbol by id, with its documentation. */
export interface CompilerResolveParams {
  readonly id: string;
  readonly revision?: string;
}
export interface CompilerPositionParams {
  readonly uri: string;
  readonly offset: number;
  readonly revision: string;
}
export interface CompilerLocation { readonly uri: string; readonly range: OffsetRange }
export interface CompilerHover { readonly range: OffsetRange; readonly type: string; readonly symbol: AblaSymbol | null }
export interface CompilerImportable {
  readonly name: string;
  readonly kind: AblaSymbol["kind"];
  readonly signature: string;
  readonly module: string;
  readonly import?: { readonly offset: number; readonly newText: string };
}
/** The typed receiver and the members the compiler offers at the cursor. */
export interface CompilerMembers {
  readonly receiver: { readonly type: string };
  readonly items: readonly {
    readonly name: string;
    readonly kind: "function" | "property";
    readonly signature: string;
    readonly own?: boolean;
    /** Interface that supplies this member when the class does not override it. */
    readonly inheritedFrom?: string;
    readonly imported: boolean;
    readonly import?: NonNullable<CompilerImportable["import"]>;
    readonly module: string;
  }[];
}
export interface CompilerQueryResult<Value> extends Pick<CompilerGraphMetadata, "complete" | "pending"> {
  readonly revision: string;
  readonly value: Value;
  readonly referencesIncomplete?: boolean;
  readonly missingSource?: string;
  /** A query outside the entry graph may refer to a source only its own revision has. */
  readonly sources?: readonly { readonly uri: string; readonly text: string }[];
}

export interface CompilerOwnershipParams {
  readonly uri: string;
  readonly version: number;
  readonly revision: string;
}

export type CompilerOwnershipResult = CompilerOwnershipParams & { readonly phase: "ownership" } & (
  | { readonly checked: true; readonly diagnostics: readonly AblaDiagnostic[] }
  | { readonly checked: false; readonly message: string }
);

export interface CompilerInitializeParams {
  readonly ownershipOnSave?: boolean;
  readonly workspaceRoots: readonly string[];
  readonly clientName: string;
  readonly clientVersion: string;
  readonly analysisMode?: "graph-v1" | "graph-v2";
  readonly entryPoints?: readonly string[];
  /** Ask for W_UNUSED_IMPORT warnings in the analysis (graph modes). */
  readonly unusedImports?: boolean;
  /** Ask for W_UNUSED_LOCAL warnings too (graph modes). */
  readonly unusedLocals?: boolean;
  /** Ask for W_UNUSED_PARAMETER warnings too (graph modes). */
  readonly unusedParameters?: boolean;
  /** Ask for W_UNUSED_DECLARATION warnings too (graph modes). */
  readonly unusedDeclarations?: boolean;
  /** Suggest JSON literals for confidently recognized hand-built JSON (off by default). */
  readonly jsonConstruction?: boolean;
}

export interface CompilerInitializeResult {
  readonly compilerVersion: string;
  readonly protocolVersion: number;
  readonly capabilities: readonly string[];
}

export interface CompilerDocumentParams {
  readonly uri: string;
  readonly version: number;
  readonly text: string;
}

export interface CompilerCloseDocumentParams {
  readonly uri: string;
}

export interface CompilerAnalyzeParams {
  readonly roots?: readonly string[];
  readonly fields?: readonly CompilerAnalysisField[];
  /** graph-v2 with `analysis-since-v1`: only what differs from this revision. The client sets it itself (see CompilerClient.analyze). */
  readonly since?: string;
}

export interface CompilerTextEdit {
  readonly uri: string;
  readonly start: number;
  readonly end: number;
  readonly newText: string;
}

export interface CompilerCreatedDocument {
  readonly uri: string;
  readonly text: string;
}

export interface CompilerValidateEditParams {
  readonly baseRevision: string;
  readonly edits: readonly CompilerTextEdit[];
  readonly createdDocuments?: readonly CompilerCreatedDocument[];
  /** Restrict the returned snapshot only. Validation still checks the entire graph. */
  readonly documents?: readonly string[];
  readonly invariants: readonly string[];
}

export interface CompilerValidateEditResult {
  readonly valid: boolean;
  readonly snapshot?: CompilerWorkspaceSnapshot;
  readonly reason?: string;
}

export type CompilerMethod =
  | "initialize"
  | "document/open"
  | "document/change"
  | "document/close"
  | "analyze"
  | "query/members"
  | "query/document"
  | "query/importable"
  | "query/missingImports"
  | "query/ownership"
  | "refactor/validate"
  | "format"
  | "query/resolve"
  | CompilerQueryMethod
  | "shutdown";

export interface CompilerRequest {
  readonly schema: typeof compilerProtocolVersion;
  readonly id: number;
  readonly method: CompilerMethod;
  readonly params: unknown;
}

export interface CompilerNotification {
  readonly schema: typeof compilerProtocolVersion;
  readonly method: "cancel";
  readonly params: { readonly id: number };
}

export interface CompilerError {
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
}

export interface CompilerResponse {
  readonly schema: typeof compilerProtocolVersion;
  readonly id: number;
  readonly result?: unknown;
  readonly error?: CompilerError;
}

export function isCompilerResponse(value: unknown): value is CompilerResponse {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.schema === compilerProtocolVersion &&
    typeof candidate.id === "number" &&
    (Object.hasOwn(candidate, "result") || Object.hasOwn(candidate, "error"))
  );
}
