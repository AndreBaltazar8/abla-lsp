#!/usr/bin/env node
import { OutsideChecks } from "./outside-checks.js";

import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CodeActionKind,
  createConnection,
  CompletionItemKind,
  CompletionTriggerKind,
  DiagnosticSeverity,
  DiagnosticTag,
  DocumentHighlightKind,
  DocumentSymbol,
  ErrorCodes,
  LSPErrorCodes,
  InitializeParams,
  InitializeResult,
  InlayHintKind,
  Location,
  ProposedFeatures,
  Range,
  ResponseError,
  SemanticTokensBuilder,
  SymbolInformation,
  SymbolKind,
  TextDocumentSyncKind,
  TextDocuments,
  WorkspaceSymbolParams,
  type DocumentSymbolParams,
  type CallHierarchyIncomingCall,
  type CallHierarchyItem,
  type TypeHierarchyItem,
  type CodeLens,
  type CallHierarchyOutgoingCall,
  type CodeAction,
  type Diagnostic,
  type CompletionItem,
  type Hover,
  type InlayHint,
  type TextEdit,
  type ReferenceParams,
  type RenameParams,
  type Position,
  type TextDocumentPositionParams,
  type CancellationToken,
  type WorkspaceEdit,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import { CompilerClient, CompilerProtocolError } from "./compiler-client.js";
import { CompilerWorkspace, SupersededAnalysis, ownedSource, compilerLocalUri } from "./compiler-workspace.js";
import { compilerUriKey, Utf8OffsetMap } from "./encoding.js";
import type { CompilerProjectIssue, CompilerWorkspaceSnapshot, CompilerPendingDiagnostic, CompilerQueryMethod, CompilerHierarchyMethod, CompilerHover, CompilerMembers, CompilerImportable, CompilerLocation } from "./compiler-protocol.js";
import {
  ablaKeywords,
  enumCaseSymbols,
  enumMembers,
  indexImportEdit,
  outlineSymbols,
  type OutlineNode,
  bindingType,
  isLocalBinding,
  localSignature,
  conformingArms,
  isArmContext,
  hideGeneratedSymbols,
  shownType,
  inferredReturnHints,
  parameterNameHints,
  callContext,
  argumentStartsAt,
  callArgumentOffsets,
  genericOpenings,
  foldingRanges,
  formatDocument,
  replaceDocument,
  organizeImports,
  signatureMarkdown,
  symbolSignature,
  importRenameEdits,
  isTestProgram,
  inferredTypeHints,
  missingNamedArgument,
  namedArgumentIndex,
  type CallContext,
} from "./editor-features.js";
import type { AblaDiagnostic, AblaFix, AblaSymbol, DocumentAnalysis } from "./model.js";
import { implementationsOf, subtypesOf, supertypeIds } from "./hierarchy.js";
import { visibleDiagnostics, diagnosticData, diagnosticMessage, unknownName, editorDiagnostic, localRepairs } from "./diagnostics.js";
import { WorkspaceIndex, type EditResult, type RenameRequest, type ResolvedSymbol } from "./index.js";
import { PositionMap } from "./positions.js";
import {
  AdvancedRefactors,
  type ChangeBindingKindRequest,
  type ChangeSignatureRequest,
  type ConvertFunctionToMethodRequest,
  type ConvertMethodToFunctionRequest,
  type ExtractFunctionRequest,
  type ExtractInterfaceRequest,
  type GenerateDeclarationRequest,
  type InlineSymbolRequest,
  type IntroduceBindingRequest,
  type OwnershipRepairRequest,
  type PromoteLocalRequest,
  type RefactorOperation,
  type RemoveDeadCodeRequest,
  type ToggleCompileTimeRequest,
} from "./refactors.js";
import { usedEnumCases, codeAtCursor, identifierAt, importCompletionContext, SyntaxAnalyzer } from "./source.js";
import { removeUnusedDeclaration, removeUnusedLocal, withPreview, type TextRemoval } from "./unused-fixes.js";
import {
  applyStagedRecipe,
  type StagedRefactorOperation,
} from "./staged-refactors.js";
import { checkCallers, mergeCallerEdits, validateRename, type CallerTarget, type Callers } from "./callers.js";
import { resolveExecutable } from "./executable-path.js";
import { importSegments, indexWorkspace } from "./workspace.js";

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const index = new WorkspaceIndex(new SyntaxAnalyzer());
const advancedRefactors = new AdvancedRefactors(index);
let workspaceRoots: string[] = [];
let compilerConfiguration: {
  readonly enabled: boolean;
  readonly path: string;
  /** The path came from the initialization options, which a project's own editor settings may supply: it must lie outside the workspace. */
  readonly pathConfigured?: boolean;
  readonly arguments?: readonly string[];
  /** Why the initialization options' compiler settings were refused (the compiler is then not started). */
  readonly refused?: string;
  readonly unusedImports: boolean;
  readonly unusedLocals: boolean;
  readonly unusedParameters: boolean;
  readonly unusedDeclarations: boolean;
  readonly jsonConstruction: boolean;
  readonly regexConstruction: boolean;
  readonly entryPoints?: readonly string[];
} = { enabled: true, path: process.env.ABLA_COMPILER ?? "ablac", unusedImports: true, unusedLocals: false, unusedParameters: false, unusedDeclarations: false, jsonConstruction: false, regexConstruction: false };
let compiler: CompilerClient | undefined;
let compilerRevision: string | undefined;
let compilerSnapshot: CompilerWorkspaceSnapshot | undefined;
let compilerWorkspace: CompilerWorkspace | undefined;
let compilerUris = new Set<string>();
let compilerRestartTimer: ReturnType<typeof setTimeout> | undefined;
let compilerRestartAttempt = 0;
let shuttingDown = false;
/** The client shows edits with annotations that need confirmation for review (LSP 3.16 change annotations). */
let clientPreviewsEdits = false;
/** Whether the client shows a diagnostic's relatedInformation; one that doesn't gets the compiler's notes in the message. */
let clientRelatedInformation = false;
/** Show `: T` after a local, loop variable or lambda parameter whose type the compiler inferred (initializationOptions.inlayHints.types, default on). */
let typeInlayHints = true;
/** The width `ablac fmt` lays code out to (initializationOptions.format.width, 40 to 240, default 100). */
let formatWidth = 100;

interface InitializationOptions {
  readonly inlayHints?: { readonly types?: boolean };
  /** Format Document: the column width the compiler's formatter lays code out to. */
  readonly format?: { readonly width?: number };
  readonly compiler?: {
    readonly enabled?: boolean;
    readonly path?: string;
    readonly arguments?: readonly string[];
    /** Grey out and warn about imports nothing uses (default on; needs a compiler that has it). */
    readonly unusedImports?: boolean;
    /** Grey out and warn about locals nothing uses (off by default while the compiler measures it). */
    readonly unusedLocals?: boolean;
    /** Grey out and warn about function parameters nothing uses (off by default while the compiler measures it). */
    readonly unusedParameters?: boolean;
    /** Grey out and warn about top-level functions and values nothing refers to (off by default while the compiler measures it). */
    readonly unusedDeclarations?: boolean;
    /** Suggest standard JSON literals for hand-built JSON (off by default). */
    readonly jsonConstruction?: boolean;
    /** Suggest $regex for regexCompile calls with a literal pattern (off by default; needs --warn-regex-construction in the compiler). */
    readonly regexConstruction?: boolean;
    /** Project entry files (absolute paths) for a workspace whose abla.toml names none (the headless refactor driver passes --entry). */
    readonly entryPoints?: readonly string[];
  };
}

function symbolKind(symbol: AblaSymbol): SymbolKind {
  switch (symbol.kind) {
    case "function":
      return SymbolKind.Function;
    case "class":
      return SymbolKind.Class;
    case "interface":
      return SymbolKind.Interface;
    case "enum":
      return SymbolKind.Enum;
    case "type":
      return SymbolKind.TypeParameter;
    case "parameter":
      return SymbolKind.Variable;
    case "property":
      return SymbolKind.Property;
    case "value":
      return SymbolKind.Constant;
    case "variable":
      return SymbolKind.Variable;
  }
}

function completionKind(symbol: Pick<AblaSymbol, "kind">): CompletionItemKind {
  switch (symbol.kind) {
    case "function":
      return CompletionItemKind.Function;
    case "class":
      return CompletionItemKind.Class;
    case "interface":
      return CompletionItemKind.Interface;
    case "enum":
      return CompletionItemKind.Enum;
    case "type":
      return CompletionItemKind.TypeParameter;
    case "parameter":
      return CompletionItemKind.Variable;
    case "property":
      return CompletionItemKind.Property;
    case "value":
      return CompletionItemKind.Constant;
    case "variable":
      return CompletionItemKind.Variable;
  }
}

const sourceImports = /^\s*(?:export\s+)?import\s+(?:contract\s+)?"([^"\r\n]+)"(?:[\t ]+as[\t ]+([A-Za-z_][A-Za-z0-9_]*))?/gmu;

/** Resolve only documents the compiler has already loaded, including its stdlib module layout. */
function importedDocument(analysis: DocumentAnalysis, requested: string): DocumentAnalysis | undefined {
  // The compiler's resolution first: it knows packages (`import "package/name"`) and the manifest's remaps.
  const resolved = analysis.imports?.find((entry) => entry.source === requested);
  if (resolved !== undefined) return index.document(resolved.uri);
  try {
    if (requested.startsWith("abla/")) {
      const matches = index.documents().filter((document) =>
        new URL(document.uri).pathname.endsWith(`/stdlib/${requested}/entry.ab`));
      return matches.length === 1 ? matches[0] : undefined;
    }
    return index.document(new URL(requested, analysis.uri).href);
  } catch {
    return undefined;
  }
}

/** The name written before the `.` at `dot` and the type the compiler gave that name there. */
function receiverBefore(analysis: DocumentAnalysis, dotAt: number): { readonly name: string; readonly type?: string } | undefined {
  // (`button?.value`: the receiver ends before the `?`.)
  const dot = analysis.text[dotAt - 1] === "?" ? dotAt - 1 : dotAt;
  let begin = dot;
  while (begin > 0 && /[A-Za-z0-9_]/u.test(analysis.text[begin - 1] ?? "")) begin -= 1;
  if (begin === dot) return undefined;
  const occurrence = analysis.occurrences.find((candidate) => candidate.range.start === begin && candidate.range.end === dot);
  return { name: analysis.text.slice(begin, dot), ...(occurrence?.type === undefined ? {} : { type: occurrence.type }) };
}

function publicSymbol(symbol: AblaSymbol): boolean {
  return !symbol.private && !/^\s*private\b/u.test(symbol.signature ?? "");
}

// Follow the compiler's resolved edges, including package entry points. Only
// explicitly exported, unaliased edges can contribute names at the next level.
function importedSymbols(source: DocumentAnalysis, alias = ""): AblaSymbol[] {
  const result: AblaSymbol[] = [];
  const seen = new Set([source.uri]);
  const pending = [source];
  for (const document of pending) {
    const edges = document.imports ?? [...document.text.matchAll(sourceImports)].map(match => ({
      source: match[1]!, alias: match[2] ?? "", exported: match[0].trimStart().startsWith("export "),
    }));
    for (const edge of edges) {
      if (document === source ? edge.alias !== alias : !edge.exported || edge.alias !== "") continue;
      const imported = importedDocument(document, edge.source);
      if (!imported || seen.has(imported.uri)) continue;
      seen.add(imported.uri);
      pending.push(imported);
      for (const symbol of imported.symbols) if (symbol.topLevel && publicSymbol(symbol)) result.push(symbol);
    }
  }
  return result;
}

function completionSymbols(
  analysis: DocumentAnalysis,
  offset: number,
  identifierBegin: number,
  receiverType?: string,
): readonly AblaSymbol[] {
  if (identifierBegin > 0 && analysis.text[identifierBegin - 1] === ".") {
    let receiverBegin = identifierBegin - 1;
    while (
      receiverBegin > 0 &&
      /[A-Za-z0-9_]/u.test(analysis.text[receiverBegin - 1] ?? "")
    ) receiverBegin -= 1;
    const receiverName = analysis.text.slice(receiverBegin, identifierBegin - 1);
    // A provider import has no quoted module path. Prefer the actual graph
    // edge, leaving the source scan for older, syntax-only snapshots.
    const alias = analysis.imports?.some(edge => edge.alias === receiverName)
      ?? [...analysis.text.matchAll(sourceImports)].some(match => match[2] === receiverName);
    if (receiverName && alias && !receiverType) return importedSymbols(analysis, receiverName);
    const receiver = analysis.occurrences.find(
      (occurrence) =>
        occurrence.range.start === receiverBegin &&
        occurrence.range.end === identifierBegin - 1,
    );
    const typeNames: readonly string[] =
      (receiverType ?? receiver?.type)?.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
    const cases = enumCaseSymbols(index.symbols(), receiverName);
    if (cases.length > 0) return cases;
    const owners = index.symbols().filter(
      (symbol) =>
        (symbol.kind === "class" || symbol.kind === "interface") &&
        typeNames.includes(symbol.name),
    );
    if (owners.length === 1 && owners[0] !== undefined) {
      return index.symbols().filter((symbol) => symbol.containerId === owners[0]?.id && (symbol.uri === analysis.uri || publicSymbol(symbol)));
    }
    return [];
  }

  const visible = new Map<string, AblaSymbol>();
  const add = (symbol: AblaSymbol): void => {
    visible.set(symbol.id, symbol);
  };
  for (const symbol of analysis.symbols) {
    if (symbol.topLevel) add(symbol);
  }
  const owner = index.containingSymbol(analysis.uri, { start: offset, end: offset });
  if (owner !== undefined) {
    add(owner.symbol);
    for (const symbol of analysis.symbols) {
      if (symbol.containerId === owner.symbol.id) add(symbol);
    }
  }
  if (analysis.uri.startsWith("file:")) {
    for (const symbol of importedSymbols(analysis)) add(symbol);
  }
  if (analysis.authority === "syntax") {
    for (const symbol of index.symbols()) {
      if (symbol.topLevel && publicSymbol(symbol) &&
        index.symbols().filter((candidate) =>
          candidate.topLevel && candidate.name === symbol.name,
        ).length === 1) add(symbol);
    }
  }
  return [...visible.values()];
}

function semanticTokenType(symbol: AblaSymbol): number {
  switch (symbol.kind) {
    case "function":
      return 0;
    case "class":
      return 1;
    case "interface":
      return 1;
    case "enum":
      return 2;
    case "type":
      return 1;
    case "parameter":
      return 5;
    case "property":
      return 4;
    case "value":
    case "variable":
      return 3;
  }
}

function location(symbol: AblaSymbol): Location | undefined {
  const analysis = index.document(symbol.uri);
  if (analysis === undefined) return undefined;
  return Location.create(
    symbol.uri,
    new PositionMap(analysis.text).range(symbol.selectionRange),
  );
}

function callHierarchyItem(symbol: AblaSymbol): CallHierarchyItem | undefined {
  const analysis = index.document(symbol.uri);
  if (analysis === undefined) return undefined;
  const positions = new PositionMap(analysis.text);
  return {
    name: symbol.name,
    kind: symbolKind(symbol),
    detail: symbol.detail,
    uri: symbol.uri,
    range: positions.range(symbol.range),
    selectionRange: positions.range(symbol.selectionRange),
    data: { id: symbol.id },
  };
}

/** A diagnostic's second places as LSP locations: each in its own document's positions (this one's, or another the compiler
 *  analyzed); one whose document's text isn't held is left out. */
function relatedLocations(diagnostic: AblaDiagnostic, analysis: DocumentAnalysis, positions: PositionMap): { readonly location: Location; readonly message: string }[] {
  return (diagnostic.related ?? []).flatMap((place) => {
    const same = compilerUriKey(place.uri) === compilerUriKey(analysis.uri);
    const text = same ? analysis.text : (index.document(place.uri)?.text ??
      compilerSnapshot?.documents.find((document) => compilerUriKey(document.uri) === compilerUriKey(place.uri))?.text);
    if (text === undefined) return [];
    return [{ location: Location.create(same ? analysis.uri : place.uri, (same ? positions : new PositionMap(text)).range(place.range)), message: place.message }];
  });
}

/** The message a client without relatedInformation shows: the notes under it, with the place of each. */
function diagnosticNotes(related: readonly { readonly location: Location; readonly message: string }[]): string[] {
  return related.map(({ location, message: note }) => {
    let place = location.uri;
    // The file name from the uri's own path (fileURLToPath refuses a uri without a drive letter on Windows).
    try { if (place.startsWith("file:")) place = decodeURIComponent(new URL(place).pathname.split("/").pop() ?? place); } catch { /* the uri as it is */ }
    return `note: ${note} (${place}:${location.range.start.line + 1}:${location.range.start.character + 1})`;
  });
}

// A diagnostics push replaces the entire list. Keep saved findings separate
// from the semantic index and preserve pending sites on every republish.
const ownership = new Map<string, readonly AblaDiagnostic[]>();
const saves = new Map<string, symbol>();
const provisionalClears = new Map<string, ReturnType<typeof setTimeout>>();

function cancelClear(uri: string): void {
  clearTimeout(provisionalClears.get(uri));
  provisionalClears.delete(uri);
}

function clearPending(uri: string): void {
  if (!provisionalClears.has(uri)) return;
  cancelClear(uri);
  const document = documents.get(uri);
  if (document) publishDiagnostics(index.upsert(uri, document.version, document.getText()));
}

function republish(uri: string): void {
  const analysis = index.document(uri);
  if (analysis?.authority === "compiler" && documents.get(uri)?.version === analysis.version) {
    publishDiagnostics(analysis, compilerSnapshot?.pending?.filter(site => compilerUriKey(site.uri) === compilerUriKey(uri)));
  }
}

function clearOwnership(): void {
  for (const uri of ownership.keys()) {
    ownership.delete(uri);
    republish(uri);
  }
}

function publishDiagnostics(analysis: DocumentAnalysis, pending: readonly CompilerPendingDiagnostic[] = []): void {
  cancelClear(analysis.uri);
  const positions = new PositionMap(analysis.text);
  connection.sendDiagnostics({
    uri: analysis.uri,
    version: analysis.version,
    diagnostics: [...visibleDiagnostics(analysis.diagnostics, analysis.text).concat(ownership.get(analysis.uri) ?? []).map((diagnostic) => {
      diagnostic = editorDiagnostic(diagnostic, analysis.text);
      const related = relatedLocations(diagnostic, analysis, positions);
      return {
        severity: diagnostic.severity === "warning" ? DiagnosticSeverity.Warning : DiagnosticSeverity.Error,
        ...(diagnostic.tags?.includes("unnecessary") ? { tags: [DiagnosticTag.Unnecessary] } : {}),
        source: analysis.authority === "compiler" ? "ablac" : "abla-syntax",
        code: diagnostic.code,
        message: diagnosticMessage(diagnostic, clientRelatedInformation ? [] : diagnosticNotes(related)),
        range: positions.range(diagnostic.range),
        ...(clientRelatedInformation && related.length > 0 ? { relatedInformation: related } : {}),
        ...(diagnosticData(diagnostic, positions) === undefined ? {} : { data: diagnosticData(diagnostic, positions) }),
      };
    }), ...pending.map((site) => ({
      severity: DiagnosticSeverity.Information, source: "ablac", code: site.code,
      message: site.message, range: positions.range(site.range),
    }))],
  });
}

connection.onInitialize((params: InitializeParams): InitializeResult => {
  const initialization = params.initializationOptions as InitializationOptions | undefined;
  const workspaceEdits = params.capabilities.workspace?.workspaceEdit;
  clientPreviewsEdits = workspaceEdits?.documentChanges === true && workspaceEdits.changeAnnotationSupport !== undefined;
  clientRelatedInformation = params.capabilities.textDocument?.publishDiagnostics?.relatedInformation === true;
  typeInlayHints = initialization?.inlayHints?.types ?? true;
  const width = initialization?.format?.width;
  formatWidth = typeof width === "number" && Number.isInteger(width) && width >= 40 && width <= 240 ? width : 100;
  const configured = initialization?.compiler;
  // The compiler runs `analyze --stdio` and nothing else: other arguments in the initialization options (which an editor may take
  // from the project's own settings) could make it build or run the project. A test's fake compiler gets its arguments from the
  // server's own environment instead (ABLA_COMPILER_ARGUMENTS, a JSON array), as ABLA_COMPILER gives the path.
  const argumentsRefused = configured?.arguments !== undefined &&
    JSON.stringify(configured.arguments) !== JSON.stringify(["analyze", "--stdio"]);
  const environmentArguments = compilerArgumentsFromEnvironment(process.env.ABLA_COMPILER_ARGUMENTS);
  compilerConfiguration = {
    enabled: !argumentsRefused && (configured?.enabled ?? true),
    path: configured?.path ?? process.env.ABLA_COMPILER ?? "ablac",
    ...(configured?.path === undefined ? {} : { pathConfigured: true }),
    ...(argumentsRefused ? { refused: `compiler.arguments ${JSON.stringify(configured?.arguments)} refused: the compiler is started only with ["analyze","--stdio"]` } : {}),
    unusedImports: configured?.unusedImports ?? true,
    unusedLocals: configured?.unusedLocals ?? false,
    unusedParameters: configured?.unusedParameters ?? false,
    unusedDeclarations: configured?.unusedDeclarations ?? false,
    jsonConstruction: configured?.jsonConstruction ?? false,
    regexConstruction: configured?.regexConstruction ?? false,
    ...(configured?.entryPoints === undefined ? {} : { entryPoints: configured.entryPoints }),
    ...(environmentArguments === undefined ? {} : { arguments: environmentArguments }),
  };
  const roots = params.workspaceFolders?.map((folder) => folder.uri) ??
    (params.rootUri === null || params.rootUri === undefined ? [] : [params.rootUri]);
  workspaceRoots = roots.flatMap((uri) => {
    try {
      return uri.startsWith("file:") ? [fileURLToPath(uri)] : [];
    } catch {
      return [];
    }
  });
  return {
    capabilities: {
      textDocumentSync: { openClose: true, change: TextDocumentSyncKind.Incremental, save: { includeText: false } },
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      definitionProvider: true,
      declarationProvider: true,
      typeDefinitionProvider: true,
      referencesProvider: true,
      documentHighlightProvider: true,
      hoverProvider: true,
      completionProvider: { triggerCharacters: [".", "/"], resolveProvider: true },
      signatureHelpProvider: { triggerCharacters: ["(", ","], retriggerCharacters: [")", ":", "="] },
      semanticTokensProvider: {
        legend: {
          tokenTypes: ["function", "class", "enum", "variable", "property", "parameter"],
          tokenModifiers: ["declaration", "readonly"],
        },
        full: true,
      },
      foldingRangeProvider: true,
      selectionRangeProvider: true,
      inlayHintProvider: true,
      documentFormattingProvider: true,
      codeActionProvider: {
        codeActionKinds: [
          CodeActionKind.QuickFix, CodeActionKind.SourceOrganizeImports, CodeActionKind.SourceFixAll, CodeActionKind.RefactorExtract,
          CodeActionKind.RefactorInline, CodeActionKind.RefactorRewrite,
        ],
        resolveProvider: true,
      },
      documentLinkProvider: { resolveProvider: false },
      workspace: {
        fileOperations: {
          willRename: { filters: [{ pattern: { glob: "**/*.ab" } }, { pattern: { glob: "**", matches: "folder" } }] },
        },
      },
      callHierarchyProvider: true,
      typeHierarchyProvider: true,
      codeLensProvider: { resolveProvider: false },
      implementationProvider: true,
      renameProvider: { prepareProvider: true },
      executeCommandProvider: {
        commands: [
          "abla.renameSymbols",
          "abla.moveDeclarations",
          "abla.moveTypes",
          "abla.splitDeclarations",
          "abla.mergeDeclarations",
          "abla.changeSignature",
          "abla.extractFunction",
          "abla.functionToMethod",
          "abla.methodToFunction",
          "abla.inlineSymbol",
          "abla.introduceBinding",
          "abla.changeBindingKind",
          "abla.promoteLocal",
          "abla.extractInterface",
          "abla.generateDeclaration",
          "abla.repairOwnership",
          "abla.toggleCompileTime",
          "abla.removeDeadCode",
          "abla.applyRefactorRecipe",
          "abla.applyStagedRefactorRecipe",
        ],
      },
      experimental: {
        abla: {
          analysisAuthority: "syntax",
          compilerAnalysisProtocol: 1,
          semanticState: compilerConfiguration.enabled ? "starting" : "disabled",
          transactionalRefactors: [
            "renameSymbols", "moveDeclarations", "changeSignature",
            "extractFunction", "functionToMethod", "methodToFunction",
            "inlineSymbol", "introduceBinding", "changeBindingKind",
            "promoteLocal", "extractInterface",
            "generateDeclaration", "repairOwnership", "toggleCompileTime",
            "removeDeadCode", "applyRefactorRecipe",
            "applyStagedRefactorRecipe",
          ],
        },
      },
    },
    serverInfo: { name: "abla-lsp", version: "0.5.2" },
  };
});

connection.onInitialized(() => {
  void indexWorkspace(connection, index, workspaceRoots).catch((error: unknown) => {
    connection.console.error(`workspace indexing failed: ${String(error)}`);
  });
  if (compilerConfiguration.refused !== undefined) {
    connection.console.warn(`compiler analysis unavailable; continuing in syntax mode: ${compilerConfiguration.refused}`);
    void connection.window.showWarningMessage(`Abla: ${compilerConfiguration.refused}`);
  } else if (compilerConfiguration.enabled) void startCompiler();
});

// ABLA_COMPILER_ARGUMENTS: a JSON array of strings, or nothing (anything else is ignored).
function compilerArgumentsFromEnvironment(text: string | undefined): readonly string[] | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && value.every((item) => typeof item === "string") ? value as string[] : undefined;
  } catch { return undefined; }
}

async function startCompiler(): Promise<void> {
  const createClient = (outside = false): CompilerClient => {
    const child = new CompilerClient({
      // Outside checks own one short-lived graph. Collect sooner than the
      // interactive worker, respecting an explicit compiler configuration.
      ...(outside && !process.env.ABLA_COMPILER_COLLECT_GROWTH_MB
        ? {environment: {ABLA_COMPILER_COLLECT_GROWTH_MB: "32"}} : {}),
      executable: compilerConfiguration.path,
      workspaceRoots,
      ...(compilerConfiguration.pathConfigured === true ? { absoluteOutsideWorkspace: true } : {}),
      ...(compilerConfiguration.arguments === undefined ? {} : { arguments: compilerConfiguration.arguments }),
      log: (message) => connection.console.info(`ablac analyze: ${message}`),
      onExit: (error) => {
        if (compiler !== child) return;
        ownership.clear();
        compilerWorkspace?.dispose(); compilerWorkspace = undefined;
        compiler = undefined; compilerRevision = undefined; compilerSnapshot = undefined;
        clearCompilerFacts(new Set());
        void indexWorkspace(connection, index, workspaceRoots);
        for (const document of documents.all()) if (!manifestUri(document.uri)) publishDiagnostics(index.upsert(document.uri, document.version, document.getText()));
        scheduleCompilerRestart(error);
      },
    });
    return child;
  };
  let candidate = createClient();
  try {
    const initialize = { workspaceRoots, ownershipOnSave: true, clientName: "abla-lsp", clientVersion: "0.5.2", unusedImports: compilerConfiguration.unusedImports, unusedLocals: compilerConfiguration.unusedLocals, unusedParameters: compilerConfiguration.unusedParameters, unusedDeclarations: compilerConfiguration.unusedDeclarations, jsonConstruction: compilerConfiguration.jsonConstruction, regexConstruction: compilerConfiguration.regexConstruction, ...(compilerConfiguration.entryPoints === undefined ? {} : { entryPoints: compilerConfiguration.entryPoints }) };
    let initialized;
    // The newest analysis mode the compiler has: graph-v2 (stable declaration ids, analyze with since), else graph-v1. The compiler's
    // non-graph analysis (schema 1) is gone from current compilers (#832), so a compiler that refuses graph-v1 is not usable.
    for (const mode of ["graph-v2", "graph-v1"] as const) {
      try { initialized = await candidate.start({ ...initialize, analysisMode: mode }); break; }
      catch (error) {
        if (!(error instanceof CompilerProtocolError) || error.code !== "unsupported_analysis_mode" || mode === "graph-v1") throw error;
        connection.console.info(`compiler rejects ${mode}; reconnecting with graph-v1`);
        await candidate.stop().catch(() => undefined); candidate = createClient();
      }
    }
    if (initialized === undefined) throw new Error("compiler analysis did not start");
    if (initialized.protocolVersion !== 1) throw new Error(`compiler analysis protocol ${initialized.protocolVersion} is unsupported`);
    const { entryPoints: _entry, ...settings } = initialize;
    const outside = new OutsideChecks(() => createClient(true), {...settings, analysisMode: "graph-v2"}, file => {
      const current = index.document(file.uri);
      if (compiler !== candidate || documents.get(file.uri)?.version !== file.version ||
          current?.version !== file.version || current.text !== file.text ||
          !compilerSnapshot?.documents.some(d => d.uri === file.uri && d.syntaxOnly)) return;
      const checked = {...current, diagnostics: file.diagnostics};
      index.upsertAnalysis(checked);
      publishDiagnostics(checked);
    }, message => connection.console.warn(message));
    const workspace = new CompilerWorkspace(candidate, {
      outside,
      roots: workspaceRoots, capabilities: initialized.capabilities,
      accept: acceptCompilerSnapshot,
      failed: () => {
        if (compiler === candidate) for (const uri of provisionalClears.keys()) clearPending(uri);
      },
      log: (message) => connection.console.warn(`compiler analysis failed: ${message}`),
      ...(compilerConfiguration.entryPoints?.[0] === undefined ? {} : { entry: compilerConfiguration.entryPoints[0] }),
    });
    compiler = candidate; compilerWorkspace = workspace; compilerRestartAttempt = 0;
    connection.console.info(`connected to ablac ${initialized.compilerVersion} analysis protocol 1 (${workspace.stableIds ? "graph-v2" : "graph-v1"})`);
    for (const document of documents.all()) if (!manifestUri(document.uri)) await workspace.update("open", { uri: document.uri, version: document.version, text: document.getText() });
    workspace.schedule(0);
  } catch (error) {
    connection.console.warn(`compiler analysis unavailable; continuing in syntax mode: ${String(error)}`);
    if (compiler === candidate) {
      compilerWorkspace?.dispose(); compilerWorkspace = undefined; compiler = undefined;
      compilerRevision = undefined; compilerSnapshot = undefined; clearCompilerFacts(new Set());
    }
    await candidate.stop().catch(() => undefined);
    scheduleCompilerRestart(error instanceof Error ? error : new Error(String(error)));
  }
}

function scheduleCompilerRestart(error: Error): void {
  if (shuttingDown || !compilerConfiguration.enabled) return;
  if (compilerRestartTimer !== undefined) clearTimeout(compilerRestartTimer);
  const delay = Math.min(30_000, 500 * (2 ** Math.min(compilerRestartAttempt, 6)));
  compilerRestartAttempt += 1;
  connection.console.warn(
    `compiler analysis will restart in ${delay}ms: ${error.message}`,
  );
  compilerRestartTimer = setTimeout(() => {
    compilerRestartTimer = undefined;
    if (compiler === undefined && !shuttingDown) void startCompiler();
  }, delay);
}

function clearCompilerFacts(keep: ReadonlySet<string>): void {
  const kept = new Set([...keep].map(compilerUriKey));
  if (!compilerSnapshot) publishProjectIssues();
  for (const uri of compilerUris) {
    if (kept.has(compilerUriKey(uri))) continue;
    const previous = index.document(uri);
    if (previous?.authority !== "compiler") continue;
    const open = documents.get(uri);
    if (open !== undefined) index.upsert(uri, open.version, open.getText());
    else if (ownedSource(uri, workspaceRoots)) index.upsert(uri, 0, previous.text);
    else index.remove(uri);
  }
  compilerUris = new Set(keep);
}

// Issues belong to the whole answer, even when documents are a delta.
// Keep manifests out of the Abla index and compiler overlays.
const dirtyManifests = new Set<string>();
let issueUris = new Set<string>();

function manifestUri(uri: string): boolean {
  return compilerLocalUri(uri) && path.basename(fileURLToPath(uri)) === "abla.toml";
}

function publishProjectIssues(issues: readonly CompilerProjectIssue[] = []): void {
  const groups = new Map<string, CompilerProjectIssue[]>();
  for (const issue of issues) {
    const uri = issue.uri;
    if (!uri || !manifestUri(uri) || !ownedSource(uri, workspaceRoots)) {
      connection.console.warn(`${issue.code}: ${issue.message}`);
      continue;
    }
    const group = groups.get(uri) ?? [];
    group.push(issue);
    groups.set(uri, group);
  }
  for (const uri of issueUris) {
    if (!groups.has(uri)) connection.sendDiagnostics({ uri, diagnostics: [] });
  }
  issueUris = new Set(groups.keys());
  for (const [uri, group] of groups) {
    const key = compilerUriKey(uri);
    const open = documents.all().find(d => compilerUriKey(d.uri) === key);
    let text = "";
    if (!dirtyManifests.has(key)) {
      try { text = readFileSync(fileURLToPath(uri), "utf8"); } catch { /* deleted or unreadable */ }
      if (open && open.getText() !== text) text = "";
    }
    const offsets = new Utf8OffsetMap(text);
    const positions = new PositionMap(text);
    const diagnostics = group.map(({ code, message, range }): Diagnostic => {
      // Reject clamped offsets and positions inside UTF-8 scalars.
      const span = range && offsets.range(range);
      const fits = range && span && range.start <= range.end &&
        offsets.byteOffset(span.start) === range.start && offsets.byteOffset(span.end) === range.end;
      return { source: "ablac", severity: DiagnosticSeverity.Error, code, message,
        range: fits ? positions.range(span) : Range.create(0, 0, 0, 0) };
    });
    connection.sendDiagnostics({ uri, diagnostics });
  }
}

// VS Code only synchronizes Abla sources. It reports whether a manifest
// differs from disk without sending its contents to the compiler.
connection.onNotification("abla/manifestDirty", ({ uri, dirty }: { uri: string; dirty: boolean }) => {
  if (typeof uri !== "string" || !manifestUri(uri)) return;
  const key = compilerUriKey(uri);
  if (dirty) dirtyManifests.add(key);
  else dirtyManifests.delete(key);
  if (issueUris.size) publishProjectIssues(compilerSnapshot?.issues);
});

function acceptCompilerSnapshot(snapshot: CompilerWorkspaceSnapshot): void {
  if (compilerRevision !== snapshot.revision) clearOwnership();
  const previousRevision = compilerRevision;
  clearCompilerFacts(new Set(snapshot.documents.map((document) => document.uri)));
  compilerRevision = snapshot.revision; compilerSnapshot = snapshot;
  for (const document of snapshot.documents) {
    const previous = index.document(document.uri);
    const retained = document.occurrencesAvailable === false && previousRevision === snapshot.revision &&
      previous?.authority === "compiler" && previous.occurrencesAvailable !== false && previous.text === document.text;
    const analysis: DocumentAnalysis = {
      authority: "compiler", uri: document.uri, version: document.version, text: document.text,
      symbols: hideGeneratedSymbols(document.symbols), occurrences: retained ? previous.occurrences : document.occurrences,
      diagnostics: document.diagnostics,
      ...(document.imports === undefined ? {} : { imports: document.imports }),
      ...(document.occurrencesAvailable === false && !retained ? { occurrencesAvailable: false } : {}),
      ...(snapshot.complete === undefined ? {} : { analysisComplete: snapshot.complete }),
      ...(snapshot.analysisMode === "graph-v1" || snapshot.analysisMode === "graph-v2" ? { writable: ownedSource(document.uri, workspaceRoots) } : {}),
    };
    index.upsertAnalysis(analysis);
    if (documents.get(document.uri) !== undefined && document.diagnosticsAvailable !== false) {
      if (document.syntaxOnly && !document.diagnostics.length) {
        cancelClear(document.uri);
        if (previous?.authority === "compiler" && previous.text === document.text)
          index.upsertAnalysis({ ...analysis, diagnostics: previous.diagnostics });
        continue;
      }
      publishDiagnostics(analysis, snapshot.pending?.filter((site) => compilerUriKey(site.uri) === compilerUriKey(document.uri)));
    }
  }
  if (snapshot.complete === false) connection.console.info(`compiler graph is pre-CT/incomplete (${snapshot.pending?.length ?? 0} pending site(s))`);
  publishProjectIssues(snapshot.issues);
}

async function ensureCompilerFacts(uri?: string, editing = false, occurrences = true): Promise<boolean> {
  const workspace = compilerWorkspace;
  if (workspace === undefined || (workspace.graph && uri !== undefined && !compilerLocalUri(uri))) return true;
  const generation = workspace.generation;
  const summary = await workspace.ensure(uri, occurrences && !editing);
  if (uri !== undefined && workspace.graph && !summary.documents.some((document) => compilerUriKey(document.uri) === compilerUriKey(uri))) {
    if (editing) throw new ResponseError(ErrorCodes.InvalidRequest, "source is outside the selected program graph");
    return false;
  }
  if (editing && workspace.graph && summary.complete !== true) throw new ResponseError(ErrorCodes.InvalidRequest, "compiler graph is incomplete; compile-time evaluation was not performed");
  if (occurrences && summary.documents.some((document) => document.occurrencesAvailable === false)) await workspace.ensure(uri, true);
  if (workspace !== compilerWorkspace || generation !== workspace.generation) throw new ResponseError(LSPErrorCodes.ContentModified, "document changed during compiler analysis");
  return true;
}

async function compilerPosition(method: CompilerQueryMethod, params: TextDocumentPositionParams, token?: CancellationToken) {
  const workspace = compilerWorkspace;
  if (workspace?.queries !== true || !compilerLocalUri(params.textDocument.uri)) return undefined;
  const source = documents.get(params.textDocument.uri)?.getText() ?? index.document(params.textDocument.uri)?.text;
  if (source === undefined) return undefined;
  const controller = new AbortController();
  const cancelled = token?.onCancellationRequested(() => controller.abort(new SupersededAnalysis()));
  if (token?.isCancellationRequested === true) controller.abort(new SupersededAnalysis());
  try {
    const result = await workspace.position(method, params.textDocument.uri, new PositionMap(source).offset(params.position), controller.signal);
    const current = result.snapshot.documents.find((document) => compilerUriKey(document.uri) === compilerUriKey(params.textDocument.uri));
    if (current !== undefined && current.text !== source) throw new SupersededAnalysis();
    return result;
  } catch (error) {
    if (error instanceof CompilerProtocolError && error.code === "document_not_analyzed") {
      connection.console.info("source is outside the selected program graph");
      return { revision: compilerRevision ?? "", complete: false, sources: [], missingSource: params.textDocument.uri, referencesIncomplete: true, value: method === "query/references" ? [] : null, snapshot: workspace.snapshot };
    }
    if (controller.signal.aborted) throw new ResponseError(LSPErrorCodes.RequestCancelled, "compiler positional query was cancelled");
    if (error instanceof SupersededAnalysis) throw new ResponseError(LSPErrorCodes.ContentModified, error.message);
    connection.console.warn(`compiler positional query failed: ${String(error)}`);
    throw new ResponseError(ErrorCodes.InternalError, String(error));
  } finally { cancelled?.dispose(); }
}

function queryLocation(symbol: AblaSymbol, snapshot: CompilerWorkspaceSnapshot | undefined,
  sources?: readonly { uri: string; text: string }[]): Location | undefined {
  const key = compilerUriKey(symbol.uri);
  const source = sources?.find(d => compilerUriKey(d.uri) === key) ?? snapshot?.documents.find(d => compilerUriKey(d.uri) === key);
  return source === undefined ? undefined : Location.create(source.uri, new PositionMap(source.text).range(symbol.selectionRange));
}

async function assertOwnedEdit(uri: string, created: boolean): Promise<void> {
  const localOpen = workspaceRoots.length === 0 && documents.get(uri) !== undefined;
  if (!ownedSource(uri, workspaceRoots) && !localOpen) throw new ResponseError(ErrorCodes.InvalidRequest, "semantic edits cannot modify stdlib, dependency copies or sources outside the workspace");
  const file = fileURLToPath(uri);
  let actual: string;
  if (created) {
    let existing = path.dirname(file);
    const tail: string[] = [path.basename(file)];
    while (true) {
      try { actual = path.resolve(await fs.realpath(existing), ...tail); break; }
      catch {
        const parent = path.dirname(existing);
        if (parent === existing) throw new ResponseError(ErrorCodes.InvalidRequest, "new edit target has no owned parent");
        tail.unshift(path.basename(existing)); existing = parent;
      }
    }
  } else actual = await fs.realpath(file);
  if (localOpen) return;
  for (const root of workspaceRoots) {
    const relative = path.relative(await fs.realpath(root), actual);
    if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) return;
  }
  throw new ResponseError(ErrorCodes.InvalidRequest, "semantic edit follows a symlink outside the workspace");
}

async function validateCompilerEdit(edit: WorkspaceEdit, signal?: AbortSignal): Promise<void> {
  const active = compiler;
  const workspace = compilerWorkspace;
  const generation = workspace?.generation;
  const baseRevision = compilerRevision;
  const snapshot = compilerSnapshot;
  const createdUris = new Set<string>();
  const changes = new Map<string, Array<{ readonly range: Range; readonly newText: string }>>();
  const addChanges = (
    uri: string,
    edits: readonly ({ readonly range: Range } & Record<string, unknown>)[],
  ): void => {
    changes.set(uri, [
      ...(changes.get(uri) ?? []),
      ...edits.flatMap((edit) =>
        typeof edit.newText === "string"
          ? [{ range: edit.range, newText: edit.newText }]
          : [],
      ),
    ]);
  };
  for (const [uri, edits] of Object.entries(edit.changes ?? {})) addChanges(uri, edits);
  for (const change of edit.documentChanges ?? []) {
    if ("textDocument" in change) addChanges(change.textDocument.uri, change.edits);
    else if (change.kind === "create") createdUris.add(change.uri);
  }
  if (workspace?.graph === true) {
    if (snapshot?.complete !== true) throw new ResponseError(ErrorCodes.InvalidRequest, "compiler graph is incomplete; semantic edits require complete validation");
    for (const uri of new Set([...changes.keys(), ...createdUris])) {
      if (!createdUris.has(uri) && !snapshot.documents.some((document) => compilerUriKey(document.uri) === compilerUriKey(uri))) {
        throw new ResponseError(ErrorCodes.InvalidRequest, "semantic edit targets a source outside the selected program graph");
      }
      await assertOwnedEdit(uri, createdUris.has(uri));
    }
  }
  const compilerOwned = workspace?.graph === true || [...changes.keys()].some(
    (uri) => index.document(uri)?.authority === "compiler" || createdUris.has(uri),
  );
  if (!compilerOwned) return;
  if (active === undefined || baseRevision === undefined) {
    throw new ResponseError(
      ErrorCodes.ServerNotInitialized,
      "compiler validation is unavailable for this semantic refactor",
    );
  }
  const edits = [...changes].flatMap(([uri, documentEdits]) => {
    const analysis = index.document(uri);
    const text = analysis?.text ?? (createdUris.has(uri) ? "" : undefined);
    if (text === undefined) return [];
    const positions = new PositionMap(text);
    return documentEdits.map((documentEdit) => {
      const start = positions.offset(documentEdit.range.start);
      const end = positions.offset(documentEdit.range.end);
      return {
        uri,
        start: Buffer.byteLength(text.slice(0, start), "utf8"),
        end: Buffer.byteLength(text.slice(0, end), "utf8"),
        newText: documentEdit.newText,
      };
    });
  });
  const validated = await active.validate({
    baseRevision,
    edits,
    ...(createdUris.size === 0 ? {} : {
      createdDocuments: [...createdUris].map((uri) => ({ uri, text: "" })),
    }),
    documents: [],
    invariants: ["no-new-errors", "preserve-unedited-symbols"],
  }, signal);
  if (workspace !== compilerWorkspace || generation !== workspace?.generation) throw new ResponseError(LSPErrorCodes.ContentModified, "document changed while validating the edit");
  if (!validated.valid) {
    throw new ResponseError(
      ErrorCodes.InvalidRequest,
      validated.reason ?? "the compiler rejected the prospective refactor",
    );
  }
}

function updateCompilerDocument(method: "open" | "change", document: TextDocument): void {
  if (compilerWorkspace === undefined) return;
  const workspace = compilerWorkspace;
  const {uri, version} = document;
  void workspace.update(method, { uri, version, text: document.getText() }).catch((error: unknown) => {
    if (compilerWorkspace === workspace && documents.get(uri)?.version === version) clearPending(uri);
    connection.console.warn(`compiler overlay update failed: ${String(error)}`);
  });
}

documents.onDidSave(async ({ document }) => {
  if (manifestUri(document.uri)) return compilerWorkspace?.invalidate();
  const workspace = compilerWorkspace;
  const { uri, version } = document;
  if (!workspace?.ownershipOnSave || !compilerLocalUri(uri)) return;
  const token = Symbol();
  saves.set(uri, token);
  const generation = workspace.generation;
  const current = () => saves.get(uri) === token && workspace === compilerWorkspace &&
    workspace.generation === generation && documents.get(uri)?.version === version;
  try {
    const reply = await workspace.savedOwnership(uri, version);
    if (!current()) return;
    if (!reply || reply.revision !== compilerRevision) {
      if (ownership.delete(uri)) republish(uri);
      connection.console.info("ownership not checked yet");
      return;
    }
    if (reply.checked && reply.diagnostics.length) ownership.set(uri, reply.diagnostics);
    else ownership.delete(uri);
    if (!reply.checked) connection.console.info(reply.message);
    republish(uri);
  } catch (error) {
    if (!current()) return;
    if (error instanceof CompilerProtocolError && error.code === "stale_revision") {
      clearOwnership();
      workspace.invalidate();
    } else {
      if (ownership.delete(uri)) republish(uri);
      connection.console.warn(`ownership not checked yet: ${String(error)}`);
    }
  } finally {
    if (saves.get(uri) === token) saves.delete(uri);
  }
});

documents.onDidOpen((event) => {
  if (manifestUri(event.document.uri)) return;
  clearOwnership();
  publishDiagnostics(index.upsert(event.document.uri, event.document.version, event.document.getText()));
  updateCompilerDocument("open", event.document);
});

documents.onDidChangeContent((event) => {
  if (manifestUri(event.document.uri)) return publishProjectIssues(compilerSnapshot?.issues);
  clearOwnership();
  const { uri, version } = event.document;
  const previous = index.document(uri);
  const syntax = index.upsert(uri, version, event.document.getText());
  // An empty syntax pass says nothing about a previous semantic error.
  // Wait for this revision, with a fallback if analysis stalls or fails.
  if (compilerWorkspace && !syntax.diagnostics.length && (provisionalClears.has(uri) ||
      (previous?.authority === "compiler" && previous.diagnostics.length > 0))) {
    cancelClear(uri);
    provisionalClears.set(uri, setTimeout(() => {
      if (documents.get(uri)?.version === version) clearPending(uri);
    }, 5_000));
  } else publishDiagnostics(syntax);
  updateCompilerDocument("change", event.document);
});

documents.onDidClose((event) => {
  if (manifestUri(event.document.uri)) return publishProjectIssues(compilerSnapshot?.issues);
  clearOwnership();
  cancelClear(event.document.uri);
  connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
  void compilerWorkspace
    ?.close(event.document.uri)
    .catch((error: unknown) => {
      connection.console.warn(`compiler overlay close failed: ${String(error)}`);
    });
  if (!event.document.uri.startsWith("file:")) {
    index.remove(event.document.uri);
    return;
  }
  void fs
    .readFile(fileURLToPath(event.document.uri), "utf8")
    .then((text) => {
      if (index.document(event.document.uri)?.authority !== "compiler") index.upsert(event.document.uri, 0, text);
    })
    .catch(() => index.remove(event.document.uri));
});

connection.onDidChangeWatchedFiles(() => {
  clearOwnership();
  compilerWorkspace?.invalidate();
});

connection.onDocumentSymbol(async (params: DocumentSymbolParams): Promise<DocumentSymbol[]> => {
  await ensureCompilerFacts(params.textDocument.uri, false, false);
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined) return [];
  const positions = new PositionMap(analysis.text);
  const outline = (node: OutlineNode): DocumentSymbol => ({
    name: node.symbol.name,
    detail: `${node.symbol.detail} · ${analysis.authority}${analysis.analysisComplete === false ? " (pre-CT; incomplete)" : ""}`,
    kind: symbolKind(node.symbol),
    range: positions.range(node.symbol.range),
    selectionRange: positions.range(node.symbol.selectionRange),
    ...(node.children.length === 0 ? {} : { children: node.children.map(outline) }),
  });
  return outlineSymbols(analysis.symbols).map(outline);
});

connection.onWorkspaceSymbol(
  (params: WorkspaceSymbolParams): SymbolInformation[] =>
    index.symbols(params.query).flatMap((symbol) => {
      const resolvedLocation = location(symbol);
      if (resolvedLocation === undefined) return [];
      return [
        SymbolInformation.create(
          symbol.name,
          symbolKind(symbol),
          resolvedLocation.range,
          resolvedLocation.uri,
          symbol.detail,
        ),
      ];
    }),
);

function navigationIndex(uri: string): WorkspaceIndex {
  if (compilerWorkspace?.graph !== true || compilerLocalUri(uri)) return index;
  const local = new WorkspaceIndex(new SyntaxAnalyzer());
  const source = index.document(uri);
  if (source !== undefined) local.upsert(uri, source.version, source.text);
  return local;
}

async function definitionLocations(params: TextDocumentPositionParams, token?: CancellationToken): Promise<Location[]> {
  const query = await compilerPosition("query/definition", params, token);
  if (query !== undefined) {
    const target = query.value as AblaSymbol | null;
    if (target === null) {
      // Import strings have no declaration symbol. Only navigate edges the compiler
      // resolved in this snapshot, including package pins and stdlib facades.
      const doc = query.snapshot?.documents.find(d => compilerUriKey(d.uri) === compilerUriKey(params.textDocument.uri));
      if (!doc?.imports?.length) return [];
      const offset = new PositionMap(doc.text).offset(params.position);
      for (const match of doc.text.matchAll(sourceImports)) {
        const name = match[1]!;
        const start = match.index + match[0].indexOf('"') + 1;
        if (offset < start || offset >= start + name.length) continue;
        const edge = doc.imports.find(i => i.source === name);
        if (!edge || !codeAtCursor(doc.text.slice(0, start - 1))) return [];
        const top = {line: 0, character: 0};
        return [{uri: edge.uri, range: {start: top, end: top}}];
      }
      return [];
    }
    const result = queryLocation(target, query.snapshot, query.sources);
    return result === undefined ? [] : [result];
  }
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return [];
  const navigation = navigationIndex(params.textDocument.uri);
  const resolved = navigation.resolve(params.textDocument.uri, params.position);
  if (resolved === undefined) return [];
  const result = location(resolved.symbol);
  return result === undefined ? [] : [result];
}
connection.onDefinition(definitionLocations);
connection.onDeclaration(definitionLocations);

connection.onTypeDefinition(async (params: TextDocumentPositionParams): Promise<Location[]> => {
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return [];
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined) return [];
  const offset = new PositionMap(analysis.text).offset(params.position);
  const occurrence = analysis.occurrences.find(
    (candidate) => candidate.range.start <= offset && offset < candidate.range.end,
  );
  if (occurrence?.type === undefined) return [];
  const typeNames: readonly string[] =
    occurrence.type.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  const candidates = index.symbols().filter(
    (symbol) =>
      (symbol.kind === "class" || symbol.kind === "interface" ||
        symbol.kind === "enum" || symbol.kind === "type") &&
      typeNames.includes(symbol.name),
  );
  if (candidates.length !== 1 || candidates[0] === undefined) return [];
  const target = location(candidates[0]);
  return target === undefined ? [] : [target];
});

async function verifyCoverage(targets: CallerTarget[], editing: boolean, token?: CancellationToken, prepareOnly = false): Promise<Callers> {
  const workspace = compilerWorkspace;
  if (!workspace?.graph || !compilerSnapshot || !targets.length) return {locations: [], changes: {}};
  const generation = workspace.generation;
  const revision = compilerRevision;
  const found = await checkCallers(targets, compilerSnapshot, workspaceRoots,
    documents.all().filter(d => compilerLocalUri(d.uri) && !manifestUri(d.uri)).map(d => ({uri:d.uri, version:d.version, text:d.getText()})),
    () => new CompilerClient({
      executable: compilerConfiguration.path, workspaceRoots,
      ...(compilerConfiguration.pathConfigured ? {absoluteOutsideWorkspace:true} : {}),
      ...(compilerConfiguration.arguments === undefined ? {} : {arguments:compilerConfiguration.arguments}),
    }), token, prepareOnly);
  if (token?.isCancellationRequested) throw new ResponseError(LSPErrorCodes.RequestCancelled, "cancelled");
  if (workspace !== compilerWorkspace || workspace.generation !== generation || compilerRevision !== revision) {
    throw new ResponseError(LSPErrorCodes.ContentModified, "project changed while checking references");
  }
  if (found.problem) {
    if (editing) throw new ResponseError(ErrorCodes.InvalidRequest, found.problem);
    void connection.window.showWarningMessage("Partial references. " + found.problem);
  }
  for (const uri of Object.keys(found.changes)) await assertOwnedEdit(uri, false);
  return found;
}

async function renameTargets(source: WorkspaceIndex, requests: readonly RenameRequest[], token?: CancellationToken) {
  const targets: CallerTarget[] = [];
  for (const {uri, position, newName} of requests) {
    const resolved = source.resolve(uri, position);
    if (!resolved) continue;
    if (resolved.analysis.authority === "compiler") {
      const query = await compilerPosition("query/references", { textDocument: { uri }, position }, token);
      if (query?.missingSource) throw new ResponseError(ErrorCodes.InvalidRequest, "Cannot check " + query.missingSource);
      const reason = source.unresolvedReference(resolved.symbol);
      if (reason) throw new ResponseError(ErrorCodes.InvalidRequest, reason);
    }
    targets.push({symbol: resolved.symbol, newName});
  }
  return targets;
}

async function checkRename(source: WorkspaceIndex, requests: readonly RenameRequest[], token?: CancellationToken) {
  return (await verifyCoverage(await renameTargets(source, requests, token), true, token)).changes;
}

connection.onReferences(async (params: ReferenceParams, token): Promise<Location[]> => {
  const query = await compilerPosition("query/references", params, token);
  if (query !== undefined) {
    if (query.missingSource) void connection.window.showWarningMessage("Partial references. Cannot check " + query.missingSource);
    let declaration: AblaSymbol | null = null;
    // A reference response includes the declaration. Prefer that same
    // snapshot over a second request which may switch project revisions.
    for (const reference of query.value as readonly CompilerLocation[]) {
      const file = query.snapshot?.documents.find(d => d.uri === reference.uri);
      declaration = file?.symbols.find(s => s.selectionRange.start === reference.range.start &&
        s.selectionRange.end === reference.range.end) ?? null;
      if (declaration) break;
    }
    if (!declaration && (!params.context.includeDeclaration || (query.value as readonly CompilerLocation[]).length)) {
      const target = await compilerPosition("query/definition", params, token);
      if (target !== undefined && target.revision !== query.revision) throw new ResponseError(LSPErrorCodes.ContentModified, "references changed during the query");
      declaration = (target?.value as AblaSymbol | null | undefined) ?? null;
    }
    // A positional query covers just the entry's graph. The full occurrence
    // table below also includes open side programs, keyed by declaration id.
    const extra = declaration && query.snapshot?.documents.some(d => d.uri !== declaration.uri &&
      documents.get(d.uri) && d.text.includes(declaration.name));
    if (!extra || query.sources?.length || query.missingSource) {
      if (query.referencesIncomplete && !query.missingSource && !declaration) {
        void connection.window.showWarningMessage("Partial references. The compiler could not check every tab.");
      }
      const locations: Location[] = [];
      for (const reference of query.value as readonly CompilerLocation[]) {
        if (!params.context.includeDeclaration && declaration !== null && compilerUriKey(reference.uri) === compilerUriKey(declaration.uri) &&
            reference.range.start === declaration.selectionRange.start && reference.range.end === declaration.selectionRange.end) continue;
        const key = compilerUriKey(reference.uri);
        const source = query.sources?.find(d => compilerUriKey(d.uri) === key) ??
          query.snapshot?.documents.find(d => compilerUriKey(d.uri) === key);
        if (source !== undefined) locations.push(Location.create(source.uri, new PositionMap(source.text).range(reference.range)));
      }
      const side = await verifyCoverage(declaration ? [{symbol:declaration}] : [], false, token);
      return locations.concat(side.locations);
    }
  }
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return [];
  const navigation = navigationIndex(params.textDocument.uri);
  const resolved = navigation.resolve(params.textDocument.uri, params.position);
  if (resolved === undefined) return [];
  const result = (await verifyCoverage([{symbol:resolved.symbol}], false, token)).locations;
  for (const [uri, occurrences] of navigation.references(resolved)) {
    const analysis = index.document(uri);
    if (analysis === undefined) continue;
    const positions = new PositionMap(analysis.text);
    for (const occurrence of occurrences) {
      if (
        !params.context.includeDeclaration &&
        uri === resolved.symbol.uri &&
        occurrence.range.start === resolved.symbol.selectionRange.start &&
        occurrence.range.end === resolved.symbol.selectionRange.end
      ) {
        continue;
      }
      result.push(Location.create(uri, positions.range(occurrence.range)));
    }
  }
  return result;
});

connection.onDocumentHighlight((params: TextDocumentPositionParams) => {
  const navigation = navigationIndex(params.textDocument.uri);
  const resolved = navigation.resolve(params.textDocument.uri, params.position);
  if (resolved === undefined) return [];
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined) return [];
  const occurrences = navigation.references(resolved).get(analysis.uri) ?? [];
  const positions = new PositionMap(analysis.text);
  return occurrences.map((occurrence) => ({
    range: positions.range(occurrence.range),
    kind: DocumentHighlightKind.Text,
  }));
});

/** Hover on `fromValue` after an enum's name or `value` after one of its values: the compiler has no declaration for what an enum is given. */
async function enumMemberHover(params: TextDocumentPositionParams): Promise<Hover | null> {
  // (The value's type is on its occurrence: a hover query alone does not bring the occurrences.)
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return null;
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined) return null;
  const positions = new PositionMap(analysis.text);
  const offset = positions.offset(params.position);
  let begin = offset;
  let end = offset;
  while (begin > 0 && /[A-Za-z0-9_]/u.test(analysis.text[begin - 1] ?? "")) begin -= 1;
  while (end < analysis.text.length && /[A-Za-z0-9_]/u.test(analysis.text[end] ?? "")) end += 1;
  if (begin === end || analysis.text[begin - 1] !== ".") return null;
  const receiver = receiverBefore(analysis, begin - 1);
  const member = receiver === undefined ? undefined : enumMembers(index.symbols(), receiver).find((candidate) => candidate.label === analysis.text.slice(begin, end));
  if (member === undefined) return null;
  return { contents: { kind: "markdown", value: `${signatureMarkdown(member.signature)}\n\n${member.documentation}` }, range: positions.range({ start: begin, end }) };
}

connection.onHover(async (params: TextDocumentPositionParams, token): Promise<Hover | null> => {
  const query = await compilerPosition("query/hover", params, token);
  if (query !== undefined) {
    const value = query.value as CompilerHover | null;
    if (value === null || (value.type === "" && value.symbol === null)) return enumMemberHover(params);
    const source = query.snapshot?.documents.find((document) => compilerUriKey(document.uri) === compilerUriKey(params.textDocument.uri));
    if (source === undefined) return null;
    const owner = value.symbol === null ? undefined : query.snapshot?.documents.find((document) => compilerUriKey(document.uri) === compilerUriKey(value.symbol?.uri ?? ""));
    let signature = value.symbol === null ? value.type : value.symbol.signature ?? (owner === undefined ? value.symbol.detail
      : symbolSignature({ ...owner, authority: "compiler" }, value.symbol));
    let bindingTypeText = value.type;
    if (value.symbol !== null && isLocalBinding(value.symbol)) {
      // A binding's declaration has no type of its own: the first typed use of it is the binding's (as the inferred-type hints take it).
      if (bindingTypeText === "" && await ensureCompilerFacts(params.textDocument.uri)) {
        const current = index.document(params.textDocument.uri);
        bindingTypeText = (current === undefined ? undefined : bindingType(current, value.symbol.id)) ?? "";
      }
      signature = localSignature(value.symbol, signature, bindingTypeText);
    }
    return { contents: { kind: "markdown", value: `${signatureMarkdown(signature)}${value.symbol?.documentation === undefined || value.symbol.documentation === "" ? "" : `\n\n${value.symbol.documentation}`}${value.type === "" ? "" : `\n\nType: \`${shownType(value.type)}\``}\n\nAnalysis: **compiler${query.complete === false ? " (pre-CT; incomplete)" : ""}**` },
      range: new PositionMap(source.text).range(value.range) };
  }
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return null;
  const navigation = navigationIndex(params.textDocument.uri);
  const resolved = navigation.resolve(params.textDocument.uri, params.position);
  if (resolved === undefined) return enumMemberHover(params);
  const source = index.document(params.textDocument.uri);
  if (source === undefined) return null;
  const positions = new PositionMap(source.text);
  const offset = positions.offset(params.position);
  const occurrence = source.occurrences.find(
    (candidate) => candidate.range.start <= offset && offset < candidate.range.end,
  );
  const signature = symbolSignature(resolved.analysis, resolved.symbol);
  const type = occurrence?.type === undefined ? "" : `\n\nType: \`${shownType(occurrence.type)}\``;
  return {
    contents: {
      kind: "markdown",
      value: `${signatureMarkdown(signature)}${resolved.symbol.documentation ? `\n\n${resolved.symbol.documentation}` : ""}${type}\n\nAnalysis: **${resolved.analysis.authority}**`,
    },
    ...(occurrence === undefined ? {} : { range: positions.range(occurrence.range) }),
  };
});

async function queryCompletionMembers(analysis: DocumentAnalysis, offset: number): Promise<CompilerMembers | null> {
  const active = compiler;
  const revision = compilerRevision;
  if (active === undefined || revision === undefined || analysis.authority !== "compiler") return null;
  const current = documents.get(analysis.uri);
  if (current !== undefined && current.getText() !== analysis.text) return null;
  const version = current?.version;
  try {
    const members = await active.members(analysis.uri, revision, offset);
    return documents.get(analysis.uri)?.version === version && compiler === active && compilerRevision === revision ? members : null;
  } catch {
    return null;
  }
}

// An import must not choose between providers or shadow an existing completion.
function importConflicts(items: Map<string, CompletionItem>, candidates: readonly CompilerImportable[]): Set<string> {
  const seen = new Set([...items.values()].map(item => item.label));
  const conflicts = new Set<string>();
  for (const { name } of candidates) {
    if (seen.has(name)) conflicts.add(name);
    seen.add(name);
  }
  return conflicts;
}

// Ask the active graph first. An unfinished import may prevent even the
// prelude from loading, so allow a sysroot or the installed layout too.
async function stdlibForImports(uri: string): Promise<string | undefined> {
  const resolved = () => [...compilerUris].find(u => u.startsWith("file:") && u.includes("/stdlib/abla/"));
  let source = resolved();
  if (!source) {
    await ensureCompilerFacts(uri, false, false);
    source = resolved();
  }
  if (source) return fileURLToPath(source.slice(0, source.lastIndexOf("/stdlib/abla/")) + "/stdlib");
  if (!compiler) return undefined;
  if (process.env.ABLA_SYSROOT) return path.join(process.env.ABLA_SYSROOT, "stdlib");
  const exe = resolveExecutable(compilerConfiguration.path, {
    workspaceRoots, absoluteOutsideWorkspace: compilerConfiguration.pathConfigured === true,
  });
  const installed = exe && await fs.realpath(exe).catch(() => undefined);
  return installed && path.resolve(path.dirname(installed), "../share/abla/stdlib");
}

connection.onCompletion(async (params): Promise<CompletionItem[]> => {
  const uri = params.textDocument.uri;
  const open = documents.get(uri);
  const version = open?.version;
  const text = open?.getText() ?? index.document(uri)?.text;
  if (text === undefined) return [];
  const positions = new PositionMap(text);
  const offset = positions.offset(params.position);
  const before = text.slice(0, offset);
  const quoted = /^[\t ]*(?:export[\t ]+)?import[\t ]+(?:contract[\t ]+)?"([^"\r\n]*)$/.exec(before.slice(before.lastIndexOf("\n") + 1));
  if (quoted && codeAtCursor(before.slice(0, before.lastIndexOf("\n") + 1))) {
    const written = quoted[1]!;
    const split = written.lastIndexOf("/") + 1;
    const prefix = written.slice(split);
    const stdlib = written.startsWith("abla/") ? await stdlibForImports(uri) : undefined;
    const names = await importSegments(uri, written.slice(0, split), workspaceRoots, stdlib);
    if (documents.get(uri)?.version !== version) return [];
    const suffix = /^[^/"\r\n]*/.exec(text.slice(offset))![0];
    const range = positions.range({ start: offset - prefix.length, end: offset + suffix.length });
    return names.filter(name => name.startsWith(prefix)).map(label => ({
      label, kind: label.endsWith("/") ? CompletionItemKind.Folder : CompletionItemKind.Module,
      textEdit: { range, newText: label },
    }));
  }
  if (params.context?.triggerCharacter === "/" || !codeAtCursor(before)) return [];
  const workspace = compilerWorkspace;
  const pending = workspace && version !== undefined && before.endsWith(".")
    ? await workspace.pendingMembers(uri, version, offset).catch(() => null) : null;
  if (pending && (workspace !== compilerWorkspace || documents.get(uri)?.version !== version)) return [];
  if (!pending && !(await ensureCompilerFacts(uri, false, false))) return [];
  let analysis = index.document(uri);
  if (!analysis || analysis.text !== text) return [];
  let begin = offset;
  while (begin > 0 && /[A-Za-z0-9_]/.test(analysis.text[begin - 1] ?? "")) begin -= 1;
  const isMember = begin > 0 && analysis.text[begin - 1] === ".";
  // A member query already has the receiver's type and its members. Only the local fallback and `is` arms need occurrence rows.
  const compilerMembers = pending ?? (isMember ? await queryCompletionMembers(analysis, offset) : null);
  if ((isMember && compilerMembers === null) || isArmContext(analysis.text, offset) !== undefined) {
    const source = analysis.text;
    if (!(await ensureCompilerFacts(params.textDocument.uri))) return [];
    analysis = index.document(params.textDocument.uri);
    if (analysis === undefined || analysis.text !== source) return [];
  }
  const current = documents.get(analysis.uri);
  if (current?.version !== version || (current !== undefined && current.getText() !== analysis.text)) return [];
  const prefix = analysis.text.slice(begin, offset).toLocaleLowerCase();
  const items = new Map<string, CompletionItem>();
  // After `is` in a `when`: the classes that conform to the subject's type (`Ok<int>`, `Err<int>` of a `Result<int>`), and `null` for a nullable one.
  const arm = isArmContext(analysis.text, offset);
  if (arm !== undefined) {
    const subject = analysis.occurrences.filter((occurrence) => occurrence.range.end <= arm.subjectEnd && occurrence.range.start >= arm.subjectEnd - arm.subject.length).pop();
    // The subject's type: the compiler's on its occurrence or on another use of it, else what its parameter declares.
    const subjectType = subject === undefined ? undefined
      : (subject.type !== undefined && subject.type !== "" ? subject.type
        : analysis.occurrences.find((occurrence) => subject.declarationId !== undefined && occurrence.declarationId === subject.declarationId && occurrence.type !== undefined && occurrence.type !== "")?.type
          ?? (subject.declarationId === undefined ? undefined : (() => { const declared = index.symbolById(subject.declarationId)?.symbol; return declared?.kind === "parameter" ? declared.detail : undefined; })()));
    const arms = subjectType === undefined ? [] : conformingArms(index.symbols(), subjectType, (symbol) => {
      const resolved = index.symbolById(symbol.id);
      return resolved === undefined ? symbol.detail : symbolSignature(resolved.analysis, symbol);
    });
    if (arms.length > 0) {
      const armPrefix = /[A-Za-z0-9_<>?.]*$/u.exec(analysis.text.slice(0, offset))?.[0].toLocaleLowerCase() ?? "";
      for (const candidate of arms) {
        if (armPrefix !== "" && !candidate.label.toLocaleLowerCase().startsWith(armPrefix)) continue;
        items.set(`arm:${candidate.label}`, { label: candidate.label, kind: CompletionItemKind.Class, detail: candidate.detail, sortText: `0-${candidate.label}`,
          textEdit: { range: { start: new PositionMap(analysis.text).position(offset - armPrefix.length), end: params.position }, newText: candidate.label } });
      }
      return [...items.values()];
    }
  }
  if (!isMember && before.includes("(")) {
    for (const item of namedArgumentItems(analysis, positions, begin, offset, prefix)) items.set("argument:" + item.label, item);
  }
  for (const symbol of completionSymbols(analysis, offset, begin, compilerMembers?.receiver.type)) {
    if (prefix !== "" && !symbol.name.toLocaleLowerCase().startsWith(prefix)) continue;
    // A compiler that resolves (analysis-resolve-v1) gives the documentation, signature and module of the selected item only
    // (completionItem/resolve): the list carries the id.
    if (compilerWorkspace?.resolvable === true && analysis.authority === "compiler") {
      items.set(symbol.id, { label: symbol.name, kind: completionKind(symbol), sortText: `0-${symbol.name}`, data: { id: symbol.id } });
      continue;
    }
    const resolved = index.symbolById(symbol.id);
    items.set(symbol.id, {
      label: symbol.name,
      kind: completionKind(symbol),
      detail: resolved === undefined ? symbol.detail : symbolSignature(resolved.analysis, symbol),
      ...(symbol.documentation ? { documentation: { kind: "markdown" as const, value: symbol.documentation } } : {}),
      sortText: `0-${symbol.name}`,
    });
  }
  let pattern: Set<string> | undefined;
  if (begin > 0 && analysis.text[begin - 1] === ".") {
    // What an enum has beside its variants: `Button.fromValue`, `b.value`.
    const receiver = receiverBefore(analysis, begin - 1);
    const type = receiver?.type ?? compilerMembers?.receiver.type;
    const enumReceiver = receiver === undefined || type === undefined ? receiver : { ...receiver, type };
    for (const member of enumReceiver === undefined ? [] : enumMembers(index.symbols(), enumReceiver)) {
      if (member.label === "fromValue" && receiver) pattern = usedEnumCases(text, begin - 1, receiver.name);
      if (prefix !== "" && !member.label.toLocaleLowerCase().startsWith(prefix)) continue;
      items.set(`enum:${member.label}`, {
        label: member.label, kind: member.kind === "function" ? CompletionItemKind.Method : CompletionItemKind.Property,
        detail: member.signature, documentation: { kind: "markdown" as const, value: member.documentation }, sortText: `0-${member.label}`,
      });
    }
  }
  const addImport = (member: CompilerImportable, kind: CompletionItemKind) => {
    const edit = member.import;
    if (!edit?.newText || edit.offset >= begin || current === undefined) return;
    const at = positions.position(edit.offset);
    items.set(`import:${member.module}:${member.name}`, {
      label: member.name, kind, detail: member.signature,
      labelDetails: { description: member.module }, sortText: `2-${member.name}`,
      additionalTextEdits: [{ range: { start: at, end: at }, newText: edit.newText }],
      data: { importUri: current.uri, version: current.version, revision: compilerRevision },
    });
  };
  if (compilerMembers !== null) {
    // Prefer the instantiated member signature over the local type-name lookup.
    const own = new Set(compilerMembers.items.filter(member => member.own).map(member => member.name));
    for (const [key, item] of items) {
      if (own.has(item.label) && !key.startsWith("enum:")) items.delete(key);
    }
    const conflicts = importConflicts(items, compilerMembers.items);
    for (const member of compilerMembers.items) {
      if (!member.name.toLocaleLowerCase().startsWith(prefix)) continue;
      if (!member.own && !member.imported) {
        if (!conflicts.has(member.name)) addImport(member, CompletionItemKind.Method);
        continue;
      }
      items.set(`member:${member.module}:${member.name}`, {
        label: member.name, kind: member.kind === "function" ? CompletionItemKind.Method : CompletionItemKind.Field,
        detail: member.signature, sortText: member.inheritedFrom === undefined ? `0-${member.name}` : `1-${member.name}`,
        ...(member.inheritedFrom === undefined ? {} : { labelDetails: { description: member.inheritedFrom } }),
      });
    }
  }
  if (!isMember) {
    for (const keyword of ablaKeywords) {
      if (prefix !== "" && !keyword.toLocaleLowerCase().startsWith(prefix)) continue;
      if (![...items.values()].some((item) => item.label === keyword)) {
        items.set(`keyword:${keyword}`, {
          label: keyword,
          kind: CompletionItemKind.Keyword,
          sortText: `1-${keyword}`,
        });
      }
    }
  }
  const active = compiler;
  const revision = compilerRevision;
  if (!isMember && current && active && revision && analysis.authority === "compiler" &&
      importCompletionContext(analysis.text, begin, offset, params.context?.triggerKind === CompletionTriggerKind.Invoked)) {
    const candidates = await active.importable(analysis.uri, revision, prefix).catch(() => []);
    if (documents.get(analysis.uri)?.version !== version || compiler !== active || compilerRevision !== revision) return [];
    const blocked = importConflicts(items, candidates);
    for (const item of candidates) {
      if (!blocked.has(item.name) && item.name.toLocaleLowerCase().startsWith(prefix)) addImport(item, completionKind(item));
    }
  }
  if (pattern) {
    const used = pattern;
    return [...items.values()]
      .filter(item => item.kind !== CompletionItemKind.Method && item.kind !== CompletionItemKind.Function)
      .map(item => ({...item, sortText: (used.has(item.label) ? "1-" : "0-") + item.label}))
      .sort((a,b) => Number(used.has(a.label)) - Number(used.has(b.label))).slice(0, 250);
  }
  return [...items.values()].slice(0, 250);
});

connection.onCompletionResolve(async (item): Promise<CompletionItem> => {
  const data = item.data as { importUri?: unknown; version?: unknown; revision?: unknown } | undefined;
  if (typeof data?.importUri === "string" &&
      (documents.get(data.importUri)?.version !== data.version || compilerRevision !== data.revision)) {
    const { additionalTextEdits, ...stale } = item;
    return stale;
  }
  const id = (item.data as { readonly id?: unknown } | undefined)?.id;
  if (typeof id !== "string" || compilerWorkspace?.resolvable !== true) return item;
  let symbol: AblaSymbol | null = null;
  try { symbol = await compilerWorkspace.resolve(id); } catch { return item; }
  if (symbol === null) return item;
  const owner = index.document(symbol.uri);
  const module = owner === undefined ? symbol.uri : displayModule(symbol.uri);
  const documentation = [symbol.documentation ?? "", `*${module}*`].filter((part) => part !== "").join("\n\n");
  return {
    ...item,
    detail: owner === undefined ? symbol.detail : symbolSignature(owner, symbol),
    documentation: { kind: "markdown", value: documentation },
  };
});

/** A module's name for an editor: the path from its stdlib or package root when it has one, else its file name. */
function displayModule(uri: string): string {
  try {
    const file = new URL(uri).pathname;
    const stdlib = file.lastIndexOf("/stdlib/");
    if (stdlib >= 0) return file.slice(stdlib + "/stdlib/".length).replace(/\/entry\.ab$/, "");
    const vendor = file.lastIndexOf("/vendor/");
    if (vendor >= 0) return file.slice(vendor + "/vendor/".length);
    return file.slice(file.lastIndexOf("/") + 1);
  } catch {
    return uri;
  }
}

/** The same declaration can be in the index twice (from the syntax and from the compiler): the one with its parameters stays. */
function dedupeSignatures<T extends { label: string; parameters?: unknown }>(signatures: readonly T[]): T[] {
  const seen = new Map<string, T>();
  for (const signature of signatures) {
    const known = seen.get(signature.label);
    if (known === undefined || (known.parameters === undefined && signature.parameters !== undefined)) seen.set(signature.label, signature);
  }
  return [...seen.values()];
}

function callCandidates(analysis: DocumentAnalysis, navigation: WorkspaceIndex, context: CallContext) {
  const resolvedCall = navigation.resolve(analysis.uri, new PositionMap(analysis.text).position(context.nameOffset));
  if (resolvedCall !== undefined && resolvedCall.symbol.kind !== "function" && resolvedCall.symbol.kind !== "class") return null;
  // Not resolved (a call being typed does not parse, so the compiler has no row for it): what a call of that name could be. After
  // a `.` that is a method or an extension of the name, whatever its receiver; otherwise a function or a class.
  const member = analysis.text.slice(0, context.nameOffset).trimEnd().endsWith(".");
  const couldBeCalled = (symbol: AblaSymbol): boolean => symbol.name === context.name && (member
    ? symbol.kind === "function" && (symbol.topLevel !== true || (symbol.signature ?? "").includes(`.${symbol.name}(`))
    : (symbol.kind === "function" && symbol.topLevel === true && !(symbol.signature ?? "").includes(`.${symbol.name}(`)) || symbol.kind === "class");
  // Every overload of the name, the resolved one first.
  const siblings = ({ symbol, analysis }: ResolvedSymbol): AblaSymbol[] => [symbol, ...analysis.symbols.filter((other) =>
    other.id !== symbol.id && other.kind === symbol.kind && other.name === symbol.name &&
    other.uri === symbol.uri && other.containerId === symbol.containerId)];
  const candidates = resolvedCall === undefined ? navigation.documents().flatMap((doc) => doc.symbols.filter(couldBeCalled)) : siblings(resolvedCall);
  if (context.explicit) {
    // Older compilers leave explicit calls unresolved, as does a call still
    // being typed. Only fall back to a unique declaration in this document.
    const candidate = candidates[0];
    if (!candidate || candidates.length !== 1 || candidate.name !== context.name) return null;
    if (!resolvedCall && (member || candidate.uri !== analysis.uri ||
        analysis.symbols.some(symbol => symbol.name === candidate.name && symbol.id !== candidate.id))) return null;
    const header = candidate.signature?.split("(", 1)[0] ?? "";
    const parameters = /\b(?:fun\s+|class\s+\w+)<([^<>]+)>/u.exec(header)?.[1];
    if (!parameters || parameters.split(",").length !== context.explicit.arity) return null;
  }
  if (candidates.length === 0) return null;
  return { candidates, resolvedCall };
}

function namedArgumentItems(analysis: DocumentAnalysis, positions: PositionMap, begin: number, offset: number, prefix: string): CompletionItem[] {
  const text = analysis.text;
  const navigation = navigationIndex(analysis.uri);
  const opening = genericOpenings(text, call => callCandidates(analysis, navigation, call) !== null);
  const call = callContext(text, begin, opening);
  if (!call || /\b(?:fun|class)\s+$/u.test(text.slice(0, call.nameOffset))) return [];
  const nameEnd = call.explicit?.opening ?? call.nameOffset + call.name.length;
  const starts = argumentStartsAt(text, nameEnd, begin, opening);
  if (!starts.length || /^[\w]*\s*=(?!=)/u.test(text.slice(offset))) return [];
  const match = callCandidates(analysis, navigation, call);
  if (!match) return [];
  const given = new Set<string>();
  let positional = 0;
  // A complete call may also have named arguments after the cursor.
  for (const start of new Set([...starts, ...callArgumentOffsets(text, nameEnd, opening)])) {
    if (start === begin) continue;
    const name = /^([A-Za-z_]\w*)\s*=(?!=)/u.exec(text.slice(start))?.[1];
    if (name) given.add(name);
    else if (start < begin) positional++;
  }
  const items: CompletionItem[] = [];
  const range = positions.range({ start: begin, end: offset });
  for (const candidate of match.candidates) {
    candidate.parameters?.forEach((parameter, i) => {
      const name = parameter.name;
      if (i < positional || given.has(name) || !name.toLocaleLowerCase().startsWith(prefix)) return;
      given.add(name);
      items.push({
        label: name + " =", filterText: name, kind: CompletionItemKind.Property, detail: parameter.label,
        sortText: "0-0-" + String(items.length).padStart(6, "0"), textEdit: { range, newText: name + " = " },
      });
    });
  }
  return items;
}

connection.onSignatureHelp(async (params) => {
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return null;
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined) return null;
  const offset = new PositionMap(analysis.text).offset(params.position);
  const navigation = navigationIndex(analysis.uri);
  const opening = genericOpenings(analysis.text, call => callCandidates(analysis, navigation, call) !== null);
  const found = callContext(analysis.text, offset, opening);
  if (found === undefined) return null;
  let context: CallContext = found;
  const match = callCandidates(analysis, navigation, context);
  if (!match) return null;
  let { candidates } = match;
  const { resolvedCall } = match;
  if (resolvedCall === undefined) {
    // The overloads that have a parameter at the argument being typed come first.
    const fits = (symbol: AblaSymbol): boolean => (symbol.parameters?.length ?? 0) > context.activeParameter;
    candidates = [...candidates.filter(fits), ...candidates.filter((symbol) => !fits(symbol))];
  }
  const labels = candidates[0]?.parameters?.map((parameter) => parameter.label) ?? [];
  const named = namedArgumentIndex(analysis.text, context.explicit?.opening ?? context.nameOffset + context.name.length, offset, labels, opening);
  if (named !== undefined) context = { ...context, activeParameter: named };
  return {
    activeSignature: 0,
    activeParameter: context.activeParameter,
    signatures: dedupeSignatures(candidates.map((symbol) => {
      const resolved = navigation.symbolById(symbol.id);
      return {
        label: resolved === undefined
          ? `${symbol.detail} ${symbol.name}`
          : symbolSignature(resolved.analysis, symbol),
        ...(symbol.documentation ? { documentation: { kind: "markdown" as const, value: symbol.documentation } } : {}),
        ...(symbol.parameters === undefined ? {} : {
          parameters: symbol.parameters.map((parameter) => ({
            label: parameter.label,
            ...(parameter.documentation ? { documentation: { kind: "markdown" as const, value: parameter.documentation } } : {}),
          })),
          activeParameter: Math.min(context.activeParameter, Math.max(0, symbol.parameters.length - 1)),
        }),
      };
    })),
  };
});

connection.languages.semanticTokens.on(async (params) => {
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return new SemanticTokensBuilder().build();
  const analysis = index.document(params.textDocument.uri);
  const builder = new SemanticTokensBuilder();
  if (analysis === undefined) return builder.build();
  const positions = new PositionMap(analysis.text);
  const sorted = [...analysis.occurrences].sort(
    (left, right) => left.range.start - right.range.start,
  );
  for (const occurrence of sorted) {
    const start = positions.position(occurrence.range.start);
    const declared = occurrence.declarationId === undefined
      ? analysis.authority === "syntax"
        ? index.resolve(analysis.uri, start)
        : undefined
      : index.symbolById(occurrence.declarationId);
    if (declared === undefined) continue;
    const end = positions.position(occurrence.range.end);
    if (start.line !== end.line || end.character <= start.character) continue;
    const declaration = declared.symbol.selectionRange.start === occurrence.range.start &&
      declared.symbol.uri === analysis.uri;
    const readonly = declared.symbol.kind === "value";
    builder.push(
      start.line,
      start.character,
      end.character - start.character,
      semanticTokenType(declared.symbol),
      (declaration ? 1 : 0) | (readonly ? 2 : 0),
    );
  }
  return builder.build();
});

connection.onFoldingRanges((params) => {
  const analysis = index.document(params.textDocument.uri);
  return analysis === undefined ? [] : foldingRanges(analysis.text);
});

connection.onSelectionRanges(async (params) => {
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return [];
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined) return [];
  const positions = new PositionMap(analysis.text);
  return params.positions.map((position) => {
    const offset = positions.offset(position);
    const occurrence = analysis.occurrences.find(
      (candidate) => candidate.range.start <= offset && offset < candidate.range.end,
    );
    const selected = occurrence === undefined
      ? undefined
      : index.containingSymbol(analysis.uri, occurrence.range);
    const documentRange = positions.range({ start: 0, end: analysis.text.length });
    if (occurrence === undefined) return { range: documentRange };
    const occurrenceRange = positions.range(occurrence.range);
    if (selected === undefined) {
      return { range: occurrenceRange, parent: { range: documentRange } };
    }
    return {
      range: occurrenceRange,
      parent: {
        range: positions.range(selected.symbol.range),
        parent: { range: documentRange },
      },
    };
  });
});

connection.languages.inlayHint.on(async (params) => {
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return [];
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined || analysis.authority !== "compiler") return [];
  const positions = new PositionMap(analysis.text);
  const requestedStart = positions.offset(params.range.start);
  const requestedEnd = positions.offset(params.range.end);
  const hints: InlayHint[] = [];
  const opening = genericOpenings(analysis.text, call => callCandidates(analysis, index, call) !== null);
  for (const occurrence of analysis.occurrences) {
    if (
      occurrence.declarationId === undefined ||
      occurrence.range.end < requestedStart ||
      occurrence.range.start > requestedEnd
    ) continue;
    const target = index.symbolById(occurrence.declarationId);
    if (
      target === undefined ||
      (target.symbol.kind !== "function" && target.symbol.kind !== "class")
    ) continue;
    if (
      target.symbol.uri === analysis.uri &&
      target.symbol.selectionRange.start === occurrence.range.start &&
      target.symbol.selectionRange.end === occurrence.range.end
    ) continue;
    const parameters = target.analysis.symbols
      .filter((symbol) =>
        symbol.containerId === target.symbol.id &&
        (symbol.kind === "parameter" || symbol.kind === "property"),
      )
      .sort((left, right) => left.selectionRange.start - right.selectionRange.start);
    if (parameters.length === 0) continue;
    for (const hint of parameterNameHints(analysis.text, occurrence.range.end, parameters.map((parameter) => parameter.name), opening)) {
      hints.push({
        position: positions.position(hint.offset),
        label: hint.label,
        kind: InlayHintKind.Parameter,
        paddingRight: true,
      });
    }
  }
  if (typeInlayHints) {
    for (const hint of [...inferredTypeHints(analysis, requestedStart, requestedEnd), ...inferredReturnHints(analysis, requestedStart, requestedEnd)]) {
      hints.push({ position: positions.position(hint.offset), label: hint.label, kind: InlayHintKind.Type });
    }
  }
  return hints;
});

// Format Document: `ablac fmt`'s layout, from the compiler (format-v1). Text that does not parse is left as it is (the
// compiler refuses it rather than format a part); without a compiler that formats, only trailing whitespace goes.
connection.onDocumentFormatting(async (params) => {
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined) return [];
  const client = compiler;
  if (client?.formats === true) {
    try {
      const formatted = await client.format(analysis.text, formatWidth);
      if (formatted !== null) {
        // The document may have changed while the compiler formatted it: an edit for the old text would be wrong.
        if (index.document(params.textDocument.uri)?.text !== analysis.text) return [];
        return replaceDocument(analysis.text, formatted);
      }
    } catch (error) {
      if (error instanceof CompilerProtocolError && error.code === "format_refused") {
        connection.console.info(`Abla: not formatted: ${error.message}`);
        return [];
      }
      connection.console.warn(`Abla: the compiler could not format the document, only whitespace is trimmed: ${String(error)}`);
    }
  }
  return formatDocument(analysis.text);
});

function editDistance(left: string, right: string): number {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      current[rightIndex] = Math.min(
        (current[rightIndex - 1] ?? 0) + 1,
        (previous[rightIndex] ?? 0) + 1,
        (previous[rightIndex - 1] ?? 0) +
          (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
    }
    for (let index = 0; index < current.length; index += 1) {
      previous[index] = current[index] ?? 0;
    }
  }
  return previous[right.length] ?? Math.max(left.length, right.length);
}

/** The removals offered for an unused local, parameter or declaration: an edit the client previews, when it can. */
async function unusedRemovals(
  analysis: NonNullable<ReturnType<typeof index.document>>,
  positions: PositionMap,
  diagnostic: Diagnostic,
): Promise<Array<{ readonly title: string; readonly edit: WorkspaceEdit }>> {
  const code = diagnostic.code;
  if (code !== "W_UNUSED_LOCAL" && code !== "W_UNUSED_PARAMETER" && code !== "W_UNUSED_DECLARATION") return [];
  const message = typeof diagnostic.message === "string" ? diagnostic.message : diagnostic.message.value;
  const name = /`([^`]+)`/u.exec(message)?.[1]?.split(".").pop();
  if (name === undefined) return [];
  const start = positions.offset(diagnostic.range.start);
  const end = positions.offset(diagnostic.range.end);
  const preview = (edit: WorkspaceEdit, title: string): WorkspaceEdit => clientPreviewsEdits ? withPreview(edit, title) : edit;
  const fromText = (removal: TextRemoval | undefined): Array<{ readonly title: string; readonly edit: WorkspaceEdit }> => {
    if (removal === undefined) return [];
    const edit: WorkspaceEdit = { changes: { [analysis.uri]: [{ range: positions.range({ start: removal.start, end: removal.end }), newText: removal.newText }] } };
    return [{ title: removal.title, edit: preview(edit, removal.title) }];
  };
  if (code === "W_UNUSED_LOCAL") return fromText(removeUnusedLocal(analysis.text, start, name));
  if (code === "W_UNUSED_DECLARATION") {
    if (/: (?:field|parameter) `/u.test(message)) return [];
    return fromText(removeUnusedDeclaration(analysis.text, start, end, name));
  }
  // A parameter goes with the argument at every call: the signature refactoring, over the compiler's graph.
  const parameter = index.symbols().find((symbol) =>
    symbol.kind === "parameter" && symbol.uri === analysis.uri && symbol.selectionRange.start <= start && end <= symbol.selectionRange.end);
  if (parameter?.containerId === undefined) return [];
  const siblings = index.symbols()
    .filter((symbol) => symbol.kind === "parameter" && symbol.containerId === parameter.containerId)
    .sort((left, right) => left.range.start - right.range.start);
  const result = advancedRefactors.changeSignature({
    symbolId: parameter.containerId,
    parameters: siblings.filter((symbol) => symbol.id !== parameter.id).map((symbol) => ({ name: symbol.name, source: symbol.name })),
  });
  if (!result.ok) return [];
  const title = `Remove unused parameter \`${name}\` and its arguments`;
  return [{ title, edit: preview(result.edit, title) }];
}

const missingImportsFixAll = `${CodeActionKind.SourceFixAll}.abla.missingImports`;

async function missingImportsEdit(analysis: DocumentAnalysis): Promise<WorkspaceEdit | undefined> {
  const active = compiler;
  const workspace = compilerWorkspace;
  const generation = workspace?.generation;
  const revision = compilerRevision;
  const current = documents.get(analysis.uri);
  if (active === undefined || revision === undefined ||
      (current !== undefined && current.getText() !== analysis.text)) return undefined;
  const missing = analysis.diagnostics.filter((diagnostic) =>
    diagnostic.code === "E_NAME_NOT_IMPORTED" ||
    (diagnostic.code === "E_SEMANTIC" && diagnostic.fixes?.some((fix) => fix.kind === "import")));
  if (missing.length < 2) return undefined;
  try {
    await assertOwnedEdit(analysis.uri, false);
    const plan = await active.missingImports(analysis.uri, revision);
    if (plan === null || workspace !== compilerWorkspace || generation !== workspace?.generation ||
        revision !== compilerRevision) return undefined;
    const at = new PositionMap(analysis.text).position(plan.offset);
    return {
      documentChanges: [{
        textDocument: { uri: analysis.uri, version: current?.version ?? null },
        edits: [{ range: { start: at, end: at }, newText: plan.newText }],
      }],
    };
  } catch {
    // Stale, incomplete or rejected plans are not offered.
    return undefined;
  }
}

async function editorRepairs(analysis: DocumentAnalysis, d: AblaDiagnostic): Promise<readonly AblaFix[]> {
  const {text, uri} = analysis;
  if (documents.get(uri)?.getText() !== text || (workspaceRoots.length && !ownedSource(uri, workspaceRoots))) return [];
  const local = localRepairs(d, text, uri);
  if (local.length) return local;
  const name = unknownName(d, text);
  const active = compiler;
  const revision = compilerRevision;
  if (!active || !revision) return [];
  if (name) {
    const matches = (await active.importable(uri, revision, name).catch(() => [])).filter(c => c.name === name);
    const item = matches[0];
    if (compiler !== active || revision !== compilerRevision || documents.get(uri)?.getText() !== text ||
        matches.length !== 1 || !item?.import) return [];
    const {offset, newText} = item.import;
    if (!newText || offset >= d.range.start) return [];
    return [{title:"Add " + newText.trim(), kind:"import", edits:[{range:{start:offset,end:offset},newText}]}];
  }
  return [];
}

connection.onCodeAction(async (params) => {
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return [];
  const semanticActions = compilerWorkspace?.graph !== true || compilerSnapshot?.complete === true;
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined) return [];
  const actions: CodeAction[] = [];
  const only = params.context.only;
  const quickFixes = only === undefined || only.some((kind) => CodeActionKind.QuickFix.startsWith(kind));
  const sourceMissingImports = only?.some((kind) => missingImportsFixAll.startsWith(kind)) ?? false;
  const importEdit = analysis.authority === "compiler" && (quickFixes || sourceMissingImports)
    ? await missingImportsEdit(analysis) : undefined;
  if (importEdit !== undefined) {
    actions.push({ title: "Add all missing imports", kind: sourceMissingImports ? missingImportsFixAll : CodeActionKind.QuickFix, edit: importEdit });
  }
  if (
    analysis.authority === "compiler" &&
    quickFixes
  ) {
    const positions = new PositionMap(analysis.text);
    // This repairs a parser error, for which the compiler graph is incomplete.
    // The diagnostic anchors the insertion at the missing value's delimiter.
    const missingExpressions = analysis.diagnostics.filter((diagnostic) => diagnostic.code === "E_PARSE_EXPRESSION");
    if (missingExpressions.length > 0 && documents.get(analysis.uri)?.getText() === analysis.text &&
        (workspaceRoots.length === 0 || ownedSource(analysis.uri, workspaceRoots))) {
      const missing = missingNamedArgument(analysis.text, positions.offset(params.range.start), positions.offset(params.range.end));
      if (missing !== undefined && missingExpressions.some((diagnostic) => diagnostic.range.start === missing.delimiter)) {
        const at = positions.position(missing.offset);
        actions.push({
          title: `Fill named argument with '${missing.name}'`,
          kind: CodeActionKind.QuickFix,
          edit: { changes: { [analysis.uri]: [{ range: { start: at, end: at }, newText: ` ${missing.name}` }] } },
        });
      }
    }
    const visible = visibleDiagnostics(analysis.diagnostics, analysis.text).map(d => editorDiagnostic(d, analysis.text));
    for (const diagnostic of params.context.diagnostics) {
      if (diagnostic.source !== "ablac") continue;
      // The editor may still have the previous publication. Take fixes only
      // from the current analysis, even if the same error moved or changed.
      const headline = (typeof diagnostic.message === "string" ? diagnostic.message : diagnostic.message.value).split("\n", 1)[0];
      const current = visible.find(d => d.code === diagnostic.code &&
        d.range.start === positions.offset(diagnostic.range.start) && d.range.end === positions.offset(diagnostic.range.end) &&
        diagnosticMessage(d).split("\n", 1)[0] === headline);
      if (!current) continue;
      const supplied = current.fixes?.length ? current.fixes : await editorRepairs(analysis, current);
      const given = diagnosticData({...current, fixes:supplied}, positions)?.fixes ?? [];
      for (const fix of given) {
        // Several diagnostics can ask for the same import: one action for it.
        if (actions.some((action) => action.title === fix.title && JSON.stringify(action.edit) === JSON.stringify({ changes: { [analysis.uri]: fix.edits.map((edit) => ({ range: edit.range, newText: edit.newText })) } }))) continue;
        actions.push({
          title: fix.title,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          isPreferred: current.fixes?.length === 1,
          edit: { changes: { [analysis.uri]: fix.edits.map((edit) => ({ range: edit.range, newText: edit.newText })) } },
        });
        // An import of one file of a directory that has an index re-exporting it: the index is the other way to say it.
        const viaIndex = fix.kind === "import" && compilerLocalUri(analysis.uri) && fix.edits.length === 1 && fix.edits[0] !== undefined
          ? indexImportEdit(fix.edits[0].newText, fileURLToPath(analysis.uri), (file) => { try { return readFileSync(file, "utf8"); } catch { return undefined; } })
          : undefined;
        const firstEdit = fix.edits[0];
        if (viaIndex !== undefined && firstEdit !== undefined) {
          actions.push({
            title: `Import from the folder's index (${viaIndex.path})`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: { changes: { [analysis.uri]: [{ range: firstEdit.range, newText: viaIndex.newText }] } },
          });
        }
      }
      // The rest asks the compiler to validate an edit, which it does for a complete graph only: the fixes above are anchored to a current diagnostic.
      if (!semanticActions) continue;
      // The unused-code warnings also get a removal (the compiler's own fix is the import's, or the rename to `_x`).
      for (const removal of await unusedRemovals(analysis, positions, diagnostic)) {
        try {
          await validateCompilerEdit(removal.edit);
          actions.push({ title: removal.title, kind: CodeActionKind.QuickFix, diagnostics: [diagnostic], edit: removal.edit });
        } catch {
          // A removal is shown only after compiler validation.
        }
      }
      // Only a diagnostic without fixes of the compiler's gets the editor's own spelling guess (an older compiler).
      if (given.length > 0 || diagnostic.code !== "E_SEMANTIC") continue;
      const start = positions.offset(diagnostic.range.start);
      const misspelled = unknownName(current, analysis.text);
      if (!misspelled) continue;
      const ranked = completionSymbols(analysis, start, start)
        .filter((symbol) => symbol.name !== misspelled)
        .map((symbol) => ({ symbol, distance: editDistance(misspelled, symbol.name) }))
        .sort((left, right) =>
          left.distance === right.distance
            ? left.symbol.name.localeCompare(right.symbol.name)
            : left.distance - right.distance,
        );
      const best = ranked[0];
      const next = ranked[1];
      const limit = Math.max(2, Math.min(3, Math.floor(misspelled.length / 3)));
      if (best === undefined || best.distance > limit || best.distance === next?.distance) continue;
      const edit: WorkspaceEdit = {
        changes: {
          [analysis.uri]: [{ range: diagnostic.range, newText: best.symbol.name }],
        },
      };
      try {
        await validateCompilerEdit(edit);
        actions.push({
          title: `Change '${misspelled}' to '${best.symbol.name}'`,
          kind: CodeActionKind.QuickFix,
          diagnostics: [diagnostic],
          isPreferred: true,
          edit,
        });
      } catch {
        // A spelling suggestion is shown only after compiler validation.
      }
    }
  }
  if (
    params.context.only === undefined ||
    params.context.only.some((kind) => CodeActionKind.SourceOrganizeImports.startsWith(kind))
  ) {
    const edit = organizeImports(analysis.text);
    if (edit !== undefined) {
      actions.push({
        title: "Organize Abla imports",
        kind: CodeActionKind.SourceOrganizeImports,
        edit: { changes: { [analysis.uri]: [edit] } },
      });
    }
  }
  // Fix all: only when asked for by kind (a save action), since the combined edit is validated by the compiler.
  if (
    importEdit === undefined && semanticActions && analysis.authority === "compiler" &&
    only?.some((kind) => CodeActionKind.SourceFixAll.startsWith(kind))
  ) {
    const edit = fixAllEdit(analysis);
    if (edit !== undefined) {
      try {
        await validateCompilerEdit(edit);
        actions.push({ title: "Fix all auto-fixable Abla problems", kind: CodeActionKind.SourceFixAll, edit });
      } catch {
        // A combined fix is offered only after compiler validation.
      }
    }
  }
  if (semanticActions && analysis.authority === "compiler") actions.push(...refactorActions(analysis, params.range, params.context.only));
  return index.document(analysis.uri)?.text === analysis.text ? actions : [];
});

/**
 * Every unambiguous compiler fix of the file in one edit: a diagnostic with exactly one fix of kind `import` (add the
 * missing import), `remove` (an unused import) or `rewrite` (an editor hint's rewrite to the same meaning, `x = x + 1` to
 * `x += 1`). A did-you-mean or a `?.` (`replace`) and the rename/removal of unused locals stay explicit choices.
 */
function fixAllEdit(analysis: DocumentAnalysis): WorkspaceEdit | undefined {
  const positions = new PositionMap(analysis.text);
  const edits: TextEdit[] = [];
  const taken: { start: number; end: number }[] = [];
  for (const diagnostic of analysis.diagnostics) {
    const fixes = diagnostic.fixes ?? [];
    const fix = fixes[0];
    if (fixes.length !== 1 || fix === undefined || (fix.kind !== "import" && fix.kind !== "remove" && fix.kind !== "rewrite")) continue;
    for (const edit of fix.edits) {
      // The same import wanted by several diagnostics is added once; an edit inside an earlier one is dropped.
      if (taken.some((range) => (edit.range.start === range.start && edit.range.end === range.end) || (edit.range.start < range.end && range.start < edit.range.end))) continue;
      taken.push(edit.range);
      edits.push({ range: positions.range(edit.range), newText: edit.newText });
    }
  }
  return edits.length === 0 ? undefined : { changes: { [analysis.uri]: edits } };
}

interface RefactorActionData { readonly refactor: { readonly command: string; readonly argument: Record<string, unknown> } }

/**
 * Refactorings offered at the cursor or selection. The edit is not computed here (a request comes at every cursor
 * move and each edit is compiler-validated): the action carries its command and is resolved when it is chosen.
 */
function refactorActions(analysis: DocumentAnalysis, selection: Range, only: readonly string[] | undefined): CodeAction[] {
  const wants = (kind: string): boolean => only === undefined || only.some((wanted) => kind.startsWith(wanted));
  const actions: CodeAction[] = [];
  const add = (title: string, kind: string, command: string, argument: Record<string, unknown>): void => {
    if (!wants(kind)) return;
    const data: RefactorActionData = { refactor: { command, argument } };
    actions.push({ title, kind, data });
  };
  const positions = new PositionMap(analysis.text);
  const start = positions.offset(selection.start);
  const end = positions.offset(selection.end);
  if (end > start && analysis.text.slice(start, end).trim() !== "") {
    const name = (base: string): string => {
      let candidate = base;
      for (let attempt = 2; new RegExp(`\\b${candidate}\\b`, "u").test(analysis.text); attempt += 1) candidate = `${base}${attempt}`;
      return candidate;
    };
    add("Extract to function", `${CodeActionKind.RefactorExtract}.function`, "abla.extractFunction", { uri: analysis.uri, range: selection, name: name("extracted") });
    if (!analysis.text.slice(start, end).includes("\n")) {
      add("Extract to local variable", `${CodeActionKind.RefactorExtract}.variable`, "abla.introduceBinding", { uri: analysis.uri, range: selection, name: name("extracted"), destination: "local" });
    }
  }
  const target = index.resolve(analysis.uri, selection.start);
  const symbol = target?.symbol;
  if (symbol !== undefined) {
    const local = symbol.detail === "local.val" || symbol.detail === "local.var";
    if (local || (symbol.kind === "function" && symbol.topLevel)) add(`Inline '${symbol.name}'`, CodeActionKind.RefactorInline, "abla.inlineSymbol", { symbolId: symbol.id });
    if (local) {
      const to = symbol.detail === "local.val" ? "var" : "val";
      add(`Convert '${symbol.name}' to ${to}`, `${CodeActionKind.RefactorRewrite}.binding`, "abla.changeBindingKind", { symbolId: symbol.id, kind: to });
    }
  }
  return actions;
}

connection.onCodeActionResolve(async (action) => {
  const data = (action.data as RefactorActionData | undefined)?.refactor;
  if (data === undefined) return action;
  const edit = await executeRefactorCommand({ command: data.command, arguments: [{ ...data.argument, apply: false }] });
  if (edit !== null) action.edit = edit;
  return action;
});

connection.onDocumentLinks((params) => {
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined || !analysis.uri.startsWith("file:")) return [];
  const positions = new PositionMap(analysis.text);
  const links = [];
  const imports = /^\s*import\s+(?:contract\s+)?"([^"\r\n]+)"/gmu;
  for (const match of analysis.text.matchAll(imports)) {
    const requested = match[1];
    const full = match[0];
    const matchOffset = match.index;
    if (requested === undefined || matchOffset === undefined || requested.startsWith("abla/")) {
      continue;
    }
    const relative = full.indexOf(requested);
    const start = matchOffset + relative;
    links.push({
      range: positions.range({ start, end: start + requested.length }),
      target: new URL(requested, analysis.uri).href,
      tooltip: `Open ${requested}`,
    });
  }
  return links;
});

// Run / debug lenses on the `main` of a test program (the client registers abla.runTest and abla.debugTest).
connection.onCodeLens((params): CodeLens[] => {
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined || !isTestProgram(analysis.uri, analysis.text)) return [];
  const main = analysis.symbols.find((symbol) => symbol.kind === "function" && symbol.name === "main" && symbol.topLevel);
  if (main === undefined) return [];
  const range = new PositionMap(analysis.text).range(main.selectionRange);
  return [
    { range, command: { title: "$(play) Run test", command: "abla.runTest", arguments: [analysis.uri] } },
    { range, command: { title: "$(debug) Debug test", command: "abla.debugTest", arguments: [analysis.uri] } },
  ];
});

function typeHierarchyItem(symbol: AblaSymbol): TypeHierarchyItem | undefined {
  const item = callHierarchyItem(symbol);
  return item === undefined ? undefined : { ...item, kind: symbolKind(symbol) };
}

// The compiler's own relationships (analysis-hierarchy-v1: sema's conformances, extends and extension functions, across modules), or
// undefined when it has none, so the header reading below (src/hierarchy.ts) answers instead.
async function compilerHierarchy(method: CompilerHierarchyMethod, params: TextDocumentPositionParams, token?: CancellationToken) {
  if (compilerWorkspace?.hierarchy !== true) return undefined;
  const query = await compilerPosition(method, params, token);
  if (query === undefined) return undefined;
  return { symbols: (query.value as readonly AblaSymbol[] | null) ?? [], snapshot: query.snapshot };
}

function queryHierarchyItem(symbol: AblaSymbol, snapshot: CompilerWorkspaceSnapshot | undefined): TypeHierarchyItem | undefined {
  const source = snapshot?.documents.find((document) => compilerUriKey(document.uri) === compilerUriKey(symbol.uri));
  if (source === undefined) return typeHierarchyItem(symbol);
  const positions = new PositionMap(source.text);
  return {
    name: symbol.name, kind: symbolKind(symbol), detail: symbol.detail, uri: source.uri,
    range: positions.range(symbol.range), selectionRange: positions.range(symbol.selectionRange), data: { id: symbol.id },
  };
}

// The item's own position, for a compiler query about it.
function itemPosition(item: TypeHierarchyItem): TextDocumentPositionParams {
  return { textDocument: { uri: item.uri }, position: item.selectionRange.start };
}

connection.onImplementation(async (params: TextDocumentPositionParams, token): Promise<Location[]> => {
  const compiled = await compilerHierarchy("query/implementations", params, token);
  if (compiled !== undefined) return compiled.symbols.flatMap((symbol) => queryLocation(symbol, compiled.snapshot) ?? []);
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return [];
  const resolved = index.resolve(params.textDocument.uri, params.position);
  if (resolved === undefined) return [];
  const symbol = resolved.symbol;
  const targets = symbol.kind === "class" || symbol.kind === "interface"
    ? subtypesOf(index.documents(), symbol.id)
    : symbol.kind === "function" ? implementationsOf(index.documents(), symbol) : [];
  return targets.flatMap((target) => {
    const document = index.document(target.uri);
    return document === undefined ? [] : [Location.create(target.uri, new PositionMap(document.text).range(target.selectionRange))];
  });
});

connection.languages.typeHierarchy.onPrepare(async (params) => {
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return null;
  const resolved = index.resolve(params.textDocument.uri, params.position);
  if (resolved === undefined || (resolved.symbol.kind !== "class" && resolved.symbol.kind !== "interface")) return null;
  const item = typeHierarchyItem(resolved.symbol);
  return item === undefined ? null : [item];
});

connection.languages.typeHierarchy.onSupertypes(async (params, token) => {
  const compiled = await compilerHierarchy("query/supertypes", itemPosition(params.item), token);
  if (compiled !== undefined) return compiled.symbols.flatMap((symbol) => queryHierarchyItem(symbol, compiled.snapshot) ?? []);
  const id = (params.item.data as { readonly id?: string } | undefined)?.id;
  const owner = id === undefined ? undefined : index.symbolById(id);
  if (owner === undefined) return [];
  return supertypeIds(owner.analysis, owner.symbol).flatMap((superId) => {
    const target = index.symbolById(superId);
    const item = target === undefined ? undefined : typeHierarchyItem(target.symbol);
    return item === undefined ? [] : [item];
  });
});

connection.languages.typeHierarchy.onSubtypes(async (params, token) => {
  const compiled = await compilerHierarchy("query/subtypes", itemPosition(params.item), token);
  if (compiled !== undefined) return compiled.symbols.flatMap((symbol) => queryHierarchyItem(symbol, compiled.snapshot) ?? []);
  const id = (params.item.data as { readonly id?: string } | undefined)?.id;
  if (id === undefined) return [];
  return subtypesOf(index.documents(), id).flatMap((symbol) => {
    const item = typeHierarchyItem(symbol);
    return item === undefined ? [] : [item];
  });
});

// Renaming or moving a file (or folder) in the editor rewrites the imports that name it.
connection.workspace.onWillRenameFiles((params): WorkspaceEdit | null => {
  const files = index.documents().filter((document) => document.uri.startsWith("file:")).map((document) => ({ uri: document.uri, text: document.text }));
  const edits = importRenameEdits(files, params.files.map((file) => ({ oldUri: file.oldUri, newUri: file.newUri })));
  if (edits.size === 0) return null;
  return { changes: Object.fromEntries(edits) };
});

connection.languages.callHierarchy.onPrepare(async (params) => {
  if (!(await ensureCompilerFacts(params.textDocument.uri))) return [];
  const resolved = index.resolve(params.textDocument.uri, params.position);
  if (resolved === undefined || resolved.symbol.kind !== "function") return null;
  const item = callHierarchyItem(resolved.symbol);
  return item === undefined ? null : [item];
});

connection.languages.callHierarchy.onIncomingCalls(async (params) => {
  if (!(await ensureCompilerFacts(params.item.uri))) return [];
  const id = (params.item.data as { readonly id?: string } | undefined)?.id;
  if (id === undefined) return [];
  const groups = new Map<string, CallHierarchyIncomingCall>();
  for (const analysis of index.documents()) {
    const positions = new PositionMap(analysis.text);
    for (const occurrence of analysis.occurrences) {
      if (occurrence.declarationId !== id) continue;
      const owner = index.containingSymbol(analysis.uri, occurrence.range);
      if (owner === undefined || owner.symbol.id === id || owner.symbol.kind !== "function") {
        continue;
      }
      const item = callHierarchyItem(owner.symbol);
      if (item === undefined) continue;
      const existing = groups.get(owner.symbol.id);
      if (existing === undefined) {
        groups.set(owner.symbol.id, {
          from: item,
          fromRanges: [positions.range(occurrence.range)],
        });
      } else existing.fromRanges.push(positions.range(occurrence.range));
    }
  }
  return [...groups.values()];
});

connection.languages.callHierarchy.onOutgoingCalls(async (params) => {
  if (!(await ensureCompilerFacts(params.item.uri))) return [];
  const id = (params.item.data as { readonly id?: string } | undefined)?.id;
  if (id === undefined) return [];
  const source = index.symbolById(id);
  if (source === undefined) return [];
  const positions = new PositionMap(source.analysis.text);
  const groups = new Map<string, CallHierarchyOutgoingCall>();
  for (const occurrence of source.analysis.occurrences) {
    if (
      occurrence.declarationId === undefined ||
      occurrence.declarationId === id ||
      occurrence.range.start < source.symbol.range.start ||
      occurrence.range.end > source.symbol.range.end
    ) continue;
    const target = index.symbolById(occurrence.declarationId);
    if (target === undefined || target.symbol.kind !== "function") continue;
    const item = callHierarchyItem(target.symbol);
    if (item === undefined) continue;
    const existing = groups.get(target.symbol.id);
    if (existing === undefined) {
      groups.set(target.symbol.id, {
        to: item,
        fromRanges: [positions.range(occurrence.range)],
      });
    } else existing.fromRanges.push(positions.range(occurrence.range));
  }
  return [...groups.values()];
});

connection.onPrepareRename(async (params: TextDocumentPositionParams, token): Promise<Range | null> => {
  await ensureCompilerFacts(params.textDocument.uri, true);
  const target = index.resolve(params.textDocument.uri, params.position);
  if (target) await verifyCoverage([{symbol:target.symbol}], true, token, true);
  if (index.prepareRename(params.textDocument.uri, params.position) === undefined) return null;
  // The range belongs to the requesting document, even for an imported declaration.
  const analysis = index.document(params.textDocument.uri);
  if (analysis === undefined) return null;
  const positions = new PositionMap(analysis.text);
  const occurrence = identifierAt(analysis, positions.offset(params.position));
  return occurrence === undefined ? null : positions.range(occurrence.range);
});

connection.onRenameRequest(async (params: RenameParams, token): Promise<WorkspaceEdit> => {
  await ensureCompilerFacts(params.textDocument.uri, true);
  const workspace = compilerWorkspace;
  const generation = workspace?.generation;
  const targets = await renameTargets(index, [{uri:params.textDocument.uri, position:params.position, newName:params.newName}], token);
  const result = index.rename({
    uri: params.textDocument.uri,
    position: params.position,
    newName: params.newName,
  });
  if (!result.ok) throw new ResponseError(ErrorCodes.InvalidRequest, result.reason);
  const changes = await validateRename(token,
    async cancel => (await verifyCoverage(targets, true, cancel)).changes,
    signal => validateCompilerEdit(result.edit, signal));
  if (workspace !== compilerWorkspace || generation !== workspace?.generation)
    throw new ResponseError(LSPErrorCodes.ContentModified, "document changed during rename");
  return mergeCallerEdits(result.edit, changes);
});

interface CommandSelection {
  readonly uri: string;
  readonly position: { readonly line: number; readonly character: number };
}

function commandSymbolId(
  symbolId: string | undefined,
  selection: CommandSelection | undefined,
): string {
  if (symbolId !== undefined) return symbolId;
  if (selection === undefined) return "";
  return index.resolve(selection.uri, selection.position)?.symbol.id ?? "";
}

async function executeRefactorCommand(params: { readonly command: string; readonly arguments?: readonly unknown[] }, token?: CancellationToken): Promise<WorkspaceEdit | null> {
  let side: Record<string, TextEdit[]> = {};
  const argument = params.arguments?.[0] as { readonly uri?: string; readonly selection?: CommandSelection; readonly selections?: readonly CommandSelection[]; readonly renames?: readonly RenameRequest[]; readonly symbolId?: string; readonly classSymbolId?: string; readonly symbolIds?: readonly string[] } | undefined;
  const selectedId = argument?.symbolId ?? argument?.classSymbolId ?? argument?.symbolIds?.[0];
  const requestedUri = argument?.selection?.uri ?? argument?.selections?.[0]?.uri ?? argument?.renames?.[0]?.uri ?? argument?.uri ?? (selectedId === undefined ? undefined : index.symbolById(selectedId)?.symbol.uri);
  await ensureCompilerFacts(requestedUri, true);
  let apply = false;
  let result: EditResult;
  if (params.command === "abla.renameSymbols") {
    const argument = params.arguments?.[0] as
      | { readonly renames?: readonly RenameRequest[]; readonly apply?: boolean }
      | undefined;
    apply = argument?.apply === true;
    side = await checkRename(index, argument?.renames ?? [], token);
    result = index.bulkRename(argument?.renames ?? []);
  } else if ([
    "abla.moveDeclarations",
    "abla.moveTypes",
    "abla.splitDeclarations",
    "abla.mergeDeclarations",
  ].includes(params.command)) {
    const argument = params.arguments?.[0] as
      | {
          readonly symbolIds?: readonly string[];
          readonly selections?: readonly {
            readonly uri: string;
            readonly position: { readonly line: number; readonly character: number };
          }[];
          readonly targetUri?: string;
          readonly createTarget?: boolean;
          readonly apply?: boolean;
        }
      | undefined;
    apply = argument?.apply === true;
    const selectedIds = (argument?.selections ?? []).flatMap((selection) => {
      const resolved = index.resolve(selection.uri, selection.position);
      return resolved === undefined ? [] : [resolved.symbol.id];
    });
    result = index.moveDeclarations({
      symbolIds: [...(argument?.symbolIds ?? []), ...selectedIds],
      targetUri: argument?.targetUri ?? "",
      createTarget: argument?.createTarget === true,
    });
  } else if (params.command === "abla.changeSignature") {
    const argument = params.arguments?.[0] as
      | (Omit<ChangeSignatureRequest, "symbolId"> & {
          readonly symbolId?: string;
          readonly selection?: CommandSelection;
          readonly apply?: boolean;
        })
      | undefined;
    apply = argument?.apply === true;
    result = advancedRefactors.changeSignature({
      symbolId: commandSymbolId(argument?.symbolId, argument?.selection),
      parameters: argument?.parameters ?? [],
      ...(argument?.returnType === undefined ? {} : { returnType: argument.returnType }),
    });
  } else if (params.command === "abla.extractFunction") {
    const argument = params.arguments?.[0] as (ExtractFunctionRequest & { readonly apply?: boolean }) | undefined;
    apply = argument?.apply === true;
    result = argument === undefined
      ? { ok: false, reason: "extract function requires a request" }
      : advancedRefactors.extractFunction(argument);
  } else if (params.command === "abla.functionToMethod") {
    const argument = params.arguments?.[0] as
      | (Omit<ConvertFunctionToMethodRequest, "symbolId"> & {
          readonly symbolId?: string;
          readonly selection?: CommandSelection;
          readonly apply?: boolean;
        })
      | undefined;
    apply = argument?.apply === true;
    result = advancedRefactors.functionToMethod({
      symbolId: commandSymbolId(argument?.symbolId, argument?.selection),
      receiver: argument?.receiver ?? 0,
    });
  } else if (params.command === "abla.methodToFunction") {
    const argument = params.arguments?.[0] as
      | (Omit<ConvertMethodToFunctionRequest, "symbolId"> & {
          readonly symbolId?: string;
          readonly selection?: CommandSelection;
          readonly apply?: boolean;
        })
      | undefined;
    apply = argument?.apply === true;
    result = advancedRefactors.methodToFunction({
      symbolId: commandSymbolId(argument?.symbolId, argument?.selection),
      ...(argument?.receiverName === undefined ? {} : { receiverName: argument.receiverName }),
    });
  } else if (params.command === "abla.inlineSymbol") {
    const argument = params.arguments?.[0] as
      | (Omit<InlineSymbolRequest, "symbolId"> & {
          readonly symbolId?: string;
          readonly selection?: CommandSelection;
          readonly apply?: boolean;
        })
      | undefined;
    apply = argument?.apply === true;
    result = advancedRefactors.inlineSymbol({
      symbolId: commandSymbolId(argument?.symbolId, argument?.selection),
      ...(argument?.removeDeclaration === undefined ? {} : { removeDeclaration: argument.removeDeclaration }),
    });
  } else if (params.command === "abla.introduceBinding") {
    const argument = params.arguments?.[0] as
      | (IntroduceBindingRequest & { readonly apply?: boolean })
      | undefined;
    apply = argument?.apply === true;
    result = argument === undefined
      ? { ok: false, reason: "introduce binding requires a request" }
      : advancedRefactors.introduceBinding(argument);
  } else if (params.command === "abla.changeBindingKind") {
    const argument = params.arguments?.[0] as
      | (Omit<ChangeBindingKindRequest, "symbolId"> & {
          readonly symbolId?: string;
          readonly selection?: CommandSelection;
          readonly apply?: boolean;
        })
      | undefined;
    apply = argument?.apply === true;
    result = advancedRefactors.changeBindingKind({
      symbolId: commandSymbolId(argument?.symbolId, argument?.selection),
      kind: argument?.kind ?? "val",
    });
  } else if (params.command === "abla.promoteLocal") {
    const argument = params.arguments?.[0] as
      | (Omit<PromoteLocalRequest, "symbolId"> & {
          readonly symbolId?: string;
          readonly selection?: CommandSelection;
          readonly apply?: boolean;
        })
      | undefined;
    apply = argument?.apply === true;
    result = advancedRefactors.promoteLocal({
      symbolId: commandSymbolId(argument?.symbolId, argument?.selection),
      destination: argument?.destination ?? "parameter",
    });
  } else if (params.command === "abla.extractInterface") {
    const argument = params.arguments?.[0] as
      | (Partial<ExtractInterfaceRequest> & {
          readonly selections?: readonly CommandSelection[];
          readonly apply?: boolean;
        })
      | undefined;
    apply = argument?.apply === true;
    const selected = (argument?.selections ?? []).flatMap((selection) => {
      const resolved = index.resolve(selection.uri, selection.position);
      return resolved === undefined ? [] : [resolved.symbol];
    });
    const selectedMethods = selected.filter((symbol) => symbol.kind === "function");
    const inferredClass = selectedMethods[0]?.containerId ??
      selected.find((symbol) => symbol.kind === "class")?.id;
    result = advancedRefactors.extractInterface({
      classSymbolId: argument?.classSymbolId ?? inferredClass ?? "",
      methodSymbolIds: argument?.methodSymbolIds ?? selectedMethods.map((symbol) => symbol.id),
      name: argument?.name ?? "",
      ...(argument?.targetUri === undefined ? {} : { targetUri: argument.targetUri }),
    });
  } else if (params.command === "abla.generateDeclaration") {
    const argument = params.arguments?.[0] as (GenerateDeclarationRequest & { readonly apply?: boolean }) | undefined;
    apply = argument?.apply === true;
    result = argument === undefined
      ? { ok: false, reason: "generate declaration requires a request" }
      : advancedRefactors.generateDeclaration(argument);
  } else if (params.command === "abla.repairOwnership") {
    const argument = params.arguments?.[0] as (OwnershipRepairRequest & { readonly apply?: boolean }) | undefined;
    apply = argument?.apply === true;
    result = argument === undefined
      ? { ok: false, reason: "ownership repair requires a request" }
      : advancedRefactors.repairOwnership(argument);
  } else if (params.command === "abla.toggleCompileTime") {
    const argument = params.arguments?.[0] as
      | (Omit<ToggleCompileTimeRequest, "symbolId"> & {
          readonly symbolId?: string;
          readonly selection?: CommandSelection;
          readonly apply?: boolean;
        })
      | undefined;
    apply = argument?.apply === true;
    result = advancedRefactors.toggleCompileTime({
      symbolId: commandSymbolId(argument?.symbolId, argument?.selection),
      compileTime: argument?.compileTime ?? true,
    });
  } else if (params.command === "abla.removeDeadCode") {
    const argument = params.arguments?.[0] as (RemoveDeadCodeRequest & { readonly apply?: boolean }) | undefined;
    apply = argument?.apply === true;
    result = advancedRefactors.removeDeadCode(argument ?? {});
  } else if (params.command === "abla.applyRefactorRecipe") {
    const argument = params.arguments?.[0] as
      | { readonly operations?: readonly RefactorOperation[]; readonly apply?: boolean }
      | undefined;
    apply = argument?.apply === true;
    side = await checkRename(index, (argument?.operations ?? []).flatMap(op =>
      op.kind === "rename" ? [op.request] : op.kind === "bulkRename" ? [...op.requests] : []), token);
    result = advancedRefactors.recipe(argument?.operations ?? []);
  } else if (params.command === "abla.applyStagedRefactorRecipe") {
    const argument = params.arguments?.[0] as
      | { readonly operations?: readonly StagedRefactorOperation[]; readonly apply?: boolean }
      | undefined;
    apply = argument?.apply === true;
    if (compiler === undefined || compilerSnapshot === undefined) {
      result = { ok: false, reason: "staged recipes require an active compiler snapshot" };
    } else {
      result = await applyStagedRecipe(
        compilerSnapshot,
        argument?.operations ?? [],
        compiler,
        async (source, op) => {
          const changes = await checkRename(source, op.kind === "rename" ? [op.request] : op.kind === "bulkRename" ? op.requests : [], token);
          if (Object.keys(changes).length) throw new ResponseError(ErrorCodes.InvalidRequest,
            `Rename separately before staging edits to ${Object.keys(changes)[0]}`);
        },
      );
    }
  } else return null;
  if (!result.ok) throw new ResponseError(ErrorCodes.InvalidRequest, result.reason);
  await validateCompilerEdit(result.edit);
  result = {ok:true, edit:mergeCallerEdits(result.edit, side)};
  if (apply) {
    const applied = await connection.workspace.applyEdit(result.edit);
    if (!applied.applied) {
      throw new ResponseError(
        ErrorCodes.InternalError,
        applied.failureReason ?? "the client rejected the workspace edit",
      );
    }
  }
  return result.edit;
}
connection.onExecuteCommand(executeRefactorCommand);

connection.onShutdown(async () => {
  shuttingDown = true;
  if (compilerRestartTimer !== undefined) clearTimeout(compilerRestartTimer);
  compilerWorkspace?.dispose(); compilerWorkspace = undefined;
  await compiler?.stop();
  compiler = undefined;
  compilerRevision = undefined;
  compilerSnapshot = undefined;
});

documents.listen(connection);
connection.listen();
