import * as vscode from "vscode";
import {
  ExecuteCommandRequest,
  LanguageClient,
  State,
  TransportKind,
  type LanguageClientOptions,
  type ServerOptions,
} from "vscode-languageclient/node";
import { keepOwnCommands } from "./commands";
import { registerDebugging } from "./debug";
import { toolPath } from "./executables";

let client: LanguageClient | undefined;

function activeSelections(): Array<{
  readonly uri: string;
  readonly position: { readonly line: number; readonly character: number };
}> {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined || editor.document.languageId !== "abla") return [];
  return editor.selections.map((selection) => ({
    uri: editor.document.uri.toString(),
    position: { line: selection.active.line, character: selection.active.character },
  }));
}

async function moveDeclarations(): Promise<void> {
  const active = client;
  const selections = activeSelections();
  if (active === undefined || selections.length === 0) return;
  const files = await vscode.workspace.findFiles("**/*.ab", "**/{.git,build,dist,node_modules}/**");
  const target = await vscode.window.showQuickPick(
    [
      { label: "$(new-file) Create a new Abla file…", create: true as const },
      ...files.map((uri) => ({
        label: vscode.workspace.asRelativePath(uri),
        create: false as const,
        uri,
      })),
    ],
    { placeHolder: "Move the selected declarations to…" },
  );
  if (target === undefined) return;
  let targetUri: vscode.Uri;
  if (target.create) {
    const relativePath = await vscode.window.showInputBox({
      title: "Create Abla Move Target",
      prompt: "Path relative to the workspace root",
      placeHolder: "src/new-module.ab",
      validateInput: (value) => {
        if (!value.endsWith(".ab")) return "The target must end in .ab";
        if (value.startsWith("/") || value.split(/[\\/]/u).includes("..")) {
          return "Enter a path inside the workspace";
        }
        return undefined;
      },
    });
    if (relativePath === undefined) return;
    const root = vscode.workspace.getWorkspaceFolder(
      vscode.window.activeTextEditor?.document.uri ?? vscode.Uri.file("/"),
    ) ?? vscode.workspace.workspaceFolders?.[0];
    if (root === undefined) {
      void vscode.window.showErrorMessage("Open an Abla workspace before creating a move target.");
      return;
    }
    targetUri = vscode.Uri.joinPath(root.uri, ...relativePath.split(/[\\/]/u));
  } else targetUri = target.uri;
  await active.sendRequest(ExecuteCommandRequest.type, {
    command: "abla.moveDeclarations",
    arguments: [{
      selections,
      targetUri: targetUri.toString(),
      createTarget: target.create,
      apply: true,
    }],
  });
}

async function bulkRename(): Promise<void> {
  const active = client;
  const editor = vscode.window.activeTextEditor;
  const selections = activeSelections();
  if (active === undefined || editor === undefined || selections.length === 0) return;
  const renames = [];
  for (let index = 0; index < selections.length; index += 1) {
    const selection = selections[index];
    if (selection === undefined) continue;
    const position = editor.selections[index]?.active;
    const word = position === undefined
      ? undefined
      : editor.document.getText(editor.document.getWordRangeAtPosition(position));
    const newName = await vscode.window.showInputBox({
      title: `Rename ${word === undefined || word === "" ? `symbol ${index + 1}` : word}`,
      prompt: "New Abla identifier",
      validateInput: (value) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? undefined : "Enter a valid Abla identifier",
    });
    if (newName === undefined) return;
    renames.push({ ...selection, newName });
  }
  await active.sendRequest(ExecuteCommandRequest.type, {
    command: "abla.renameSymbols",
    arguments: [{ renames, apply: true }],
  });
}

function activeSelection(): {
  readonly uri: string;
  readonly position: { readonly line: number; readonly character: number };
} | undefined {
  return activeSelections()[0];
}

async function executeRefactor(command: string, argument: Record<string, unknown>): Promise<void> {
  await client?.sendRequest(ExecuteCommandRequest.type, {
    command,
    arguments: [{ ...argument, apply: true }],
  });
}

async function changeSignature(): Promise<void> {
  const selection = activeSelection();
  if (selection === undefined) return;
  const raw = await vscode.window.showInputBox({
    title: "Change Abla Function Signature",
    prompt: 'JSON parameters, for example [{"name":"right","source":"right"},{"name":"scale","declaration":"scale: int = 1"}]',
    placeHolder: '[{"name":"value","source":"value"}]',
    validateInput: (value) => {
      try {
        return Array.isArray(JSON.parse(value)) ? undefined : "Enter a JSON array";
      } catch {
        return "Enter a valid JSON array";
      }
    },
  });
  if (raw === undefined) return;
  await executeRefactor("abla.changeSignature", {
    selection,
    parameters: JSON.parse(raw) as unknown[],
  });
}

async function extractFunction(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined || editor.document.languageId !== "abla" || editor.selection.isEmpty) return;
  const name = await vscode.window.showInputBox({
    title: "Extract Abla Function",
    prompt: "Name for the extracted function",
    validateInput: (value) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? undefined : "Enter a valid Abla identifier",
  });
  if (name === undefined) return;
  await executeRefactor("abla.extractFunction", {
    uri: editor.document.uri.toString(),
    range: {
      start: { line: editor.selection.start.line, character: editor.selection.start.character },
      end: { line: editor.selection.end.line, character: editor.selection.end.character },
    },
    name,
  });
}

async function functionToMethod(): Promise<void> {
  const selection = activeSelection();
  if (selection === undefined) return;
  const receiver = await vscode.window.showInputBox({
    title: "Convert Function to Method",
    prompt: "Name of the parameter that should become the receiver",
    validateInput: (value) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? undefined : "Enter a parameter name",
  });
  if (receiver === undefined) return;
  await executeRefactor("abla.functionToMethod", { selection, receiver });
}

async function methodToFunction(): Promise<void> {
  const selection = activeSelection();
  if (selection === undefined) return;
  const receiverName = await vscode.window.showInputBox({
    title: "Convert Method to Function",
    prompt: "Name for the explicit receiver parameter",
    value: "receiver",
    validateInput: (value) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? undefined : "Enter a parameter name",
  });
  if (receiverName === undefined) return;
  await executeRefactor("abla.methodToFunction", { selection, receiverName });
}

async function inlineSymbol(): Promise<void> {
  const selection = activeSelection();
  if (selection !== undefined) await executeRefactor("abla.inlineSymbol", { selection });
}

async function introduceBinding(destination: "local" | "topLevel"): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined || editor.document.languageId !== "abla" || editor.selection.isEmpty) return;
  const name = await vscode.window.showInputBox({
    title: destination === "local" ? "Introduce Local Binding" : "Introduce Top-Level Constant",
    prompt: "Name for the selected expression",
    validateInput: (value) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)
      ? undefined
      : "Enter a valid Abla identifier",
  });
  if (name === undefined) return;
  const bindingKind = destination === "local"
    ? await vscode.window.showQuickPick(["val", "var"] as const, {
        placeHolder: "Binding kind",
      })
    : "val";
  if (bindingKind === undefined) return;
  await executeRefactor("abla.introduceBinding", {
    uri: editor.document.uri.toString(),
    range: {
      start: { line: editor.selection.start.line, character: editor.selection.start.character },
      end: { line: editor.selection.end.line, character: editor.selection.end.character },
    },
    name,
    destination,
    mutable: bindingKind === "var",
  });
}

async function changeBindingKind(): Promise<void> {
  const selection = activeSelection();
  if (selection === undefined) return;
  const kind = await vscode.window.showQuickPick(["val", "var", "own"] as const, {
    placeHolder: "Convert binding to…",
  });
  if (kind !== undefined) await executeRefactor("abla.changeBindingKind", { selection, kind });
}

async function promoteLocal(): Promise<void> {
  const selection = activeSelection();
  if (selection === undefined) return;
  const destination = await vscode.window.showQuickPick([
    { label: "Function parameter", value: "parameter" },
    { label: "Top-level binding", value: "topLevel" },
  ], { placeHolder: "Promote local to…" });
  if (destination !== undefined) await executeRefactor("abla.promoteLocal", { selection, destination: destination.value });
}

async function extractInterface(): Promise<void> {
  const selections = activeSelections();
  if (selections.length === 0) return;
  const name = await vscode.window.showInputBox({
    title: "Extract Interface from Selected Methods",
    prompt: "Interface name",
    validateInput: (value) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? undefined : "Enter a valid Abla identifier",
  });
  if (name !== undefined) await executeRefactor("abla.extractInterface", { selections, name });
}

async function generateDeclaration(): Promise<void> {
  const selection = activeSelection();
  if (selection === undefined) return;
  const kind = await vscode.window.showQuickPick(["function", "class", "value"] as const, {
    placeHolder: "Generate which declaration?",
  });
  if (kind === undefined) return;
  const resultType = kind === "class" ? undefined : await vscode.window.showInputBox({
    title: "Generated Result Type",
    value: "int",
  });
  await executeRefactor("abla.generateDeclaration", {
    uri: selection.uri,
    position: selection.position,
    kind,
    ...(resultType === undefined ? {} : { resultType }),
  });
}

async function repairOwnership(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined || editor.document.languageId !== "abla") return;
  const strategy = await vscode.window.showQuickPick(
    ["move", "borrow", "own", "mutable", "shared", "weak"] as const,
    { placeHolder: "Ownership repair" },
  );
  if (strategy === undefined) return;
  const selected = editor.selection.isEmpty
    ? editor.document.getWordRangeAtPosition(editor.selection.active)
    : editor.selection;
  if (selected === undefined) return;
  await executeRefactor("abla.repairOwnership", {
    uri: editor.document.uri.toString(),
    range: {
      start: { line: selected.start.line, character: selected.start.character },
      end: { line: selected.end.line, character: selected.end.character },
    },
    strategy,
  });
}

async function toggleCompileTime(compileTime: boolean): Promise<void> {
  const selection = activeSelection();
  if (selection !== undefined) await executeRefactor("abla.toggleCompileTime", { selection, compileTime });
}

async function removeDeadCode(): Promise<void> {
  const accepted = await vscode.window.showWarningMessage(
    "Remove compiler-proven unused private-style declarations from this workspace?",
    { modal: true },
    "Preview and Apply",
  );
  if (accepted !== undefined) await executeRefactor("abla.removeDeadCode", {});
}

async function applyRecipe(command = "abla.applyRefactorRecipe"): Promise<void> {
  const selected = await vscode.window.showOpenDialog({
    canSelectMany: false,
    filters: { "Abla refactor recipe": ["json"] },
    openLabel: "Apply Refactor Recipe",
  });
  const uri = selected?.[0];
  if (uri === undefined) return;
  const parsed = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri))) as {
    readonly operations?: readonly unknown[];
  };
  await executeRefactor(command, { operations: parsed.operations ?? [] });
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const configuration = vscode.workspace.getConfiguration("abla");
  const serverPath = configuration.get("server.path", "").trim();
  const compilerPath = configuration.get("compiler.path", "ablac");
  const compilerEnabled = configuration.get("compiler.enabled", true);
  // The server runs in the extension's directory, not the workspace's (src/executable-path.ts: what a bare name would find there).
  const server = serverPath === "" ? undefined : toolPath(serverPath);
  if (serverPath !== "" && server === undefined) {
    void vscode.window.showErrorMessage(`Abla: abla.server.path ${serverPath} not found (a name is looked up on PATH outside the workspace); using the bundled server.`);
  }
  // The compiler goes to the server in its environment (ABLA_COMPILER), not in the initialization options: abla.compiler.path is
  // machine-scoped, so the editor vouches for it, and the server keeps refusing a path from initialization options that lies inside
  // the workspace (which another editor may take from the project's own settings). A compiler inside the workspace still runs from here,
  // as when the ablac checkout itself is open with its build/ablac.
  const environment = { ...process.env, ABLA_COMPILER: toolPath(compilerPath) ?? compilerPath };
  const serverOptions: ServerOptions = server === undefined
    ? {
        module: context.asAbsolutePath("dist/server.cjs"),
        transport: TransportKind.ipc,
        options: { cwd: context.extensionPath, env: environment },
      }
    : { command: server, args: ["--stdio"], options: { cwd: context.extensionPath, env: environment } };
  const fileEvents = ["**/*.ab", "**/abla.toml", "**/abla.lock"].map((pattern) =>
    vscode.workspace.createFileSystemWatcher(pattern));
  context.subscriptions.push(...fileEvents);
  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: "file", language: "abla" }],
    initializationOptions: () => ({
      inlayHints: { types: vscode.workspace.getConfiguration("abla").get<boolean>("inlayHints.types", true) },
      compiler: { enabled: compilerEnabled, jsonConstruction: vscode.workspace.getConfiguration("abla").get<boolean>("compiler.jsonConstruction", false), regexConstruction: vscode.workspace.getConfiguration("abla").get<boolean>("compiler.regexConstruction", false) },
      format: { width: vscode.workspace.getConfiguration("abla").get<number>("format.width", 100) },
    }),
    synchronize: { configurationSection: "abla", fileEvents },
  };
  client = new LanguageClient("abla", "Abla Language Server", serverOptions, clientOptions);
  registerDebugging(context);
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration("abla.compiler.jsonConstruction") || event.affectsConfiguration("abla.compiler.regexConstruction") || event.affectsConfiguration("abla.inlayHints.types") || event.affectsConfiguration("abla.format.width")) {
      void client?.restart();
    }
  }));
  const own = new Set<string>();
  const command = (name: string, run: (...args: any[]) => unknown): vscode.Disposable => {
    own.add(name);
    return vscode.commands.registerCommand(name, run);
  };
  context.subscriptions.push(
    command("abla.runTest", runTest),
    command("abla.debugTest", debugTest),
    command("abla.moveDeclarations", moveDeclarations),
    command("abla.moveTypes", moveDeclarations),
    command("abla.splitDeclarations", moveDeclarations),
    command("abla.mergeDeclarations", moveDeclarations),
    command("abla.bulkRename", bulkRename),
    command("abla.changeSignature", changeSignature),
    command("abla.extractFunction", extractFunction),
    command("abla.functionToMethod", functionToMethod),
    command("abla.methodToFunction", methodToFunction),
    command("abla.inlineSymbol", inlineSymbol),
    command("abla.introduceLocal", () => introduceBinding("local")),
    command("abla.introduceConstant", () => introduceBinding("topLevel")),
    command("abla.changeBindingKind", changeBindingKind),
    command("abla.promoteLocal", promoteLocal),
    command("abla.extractInterface", extractInterface),
    command("abla.generateDeclaration", generateDeclaration),
    command("abla.repairOwnership", repairOwnership),
    command("abla.makeCompileTime", () => toggleCompileTime(true)),
    command("abla.makeRuntime", () => toggleCompileTime(false)),
    command("abla.removeDeadCode", removeDeadCode),
    command("abla.applyRefactorRecipe", applyRecipe),
    command(
      "abla.applyStagedRefactorRecipe",
      () => applyRecipe("abla.applyStagedRefactorRecipe"),
    ),
  );
  keepOwnCommands(client.getFeature(ExecuteCommandRequest.method), own);
  // Keep the language selector Abla-only. The server just needs to know
  // when byte offsets into the on-disk manifest cannot be used in the editor.
  const dirty = new Set<string>();
  const manifestChanged = (document: vscode.TextDocument, closed = false) => {
    if (document.uri.scheme !== "file" || !document.uri.path.endsWith("/abla.toml")) return;
    const uri = document.uri.toString();
    const changed = !closed && document.isDirty;
    if (dirty.has(uri) === changed || !client?.isRunning()) return;
    if (changed) dirty.add(uri);
    else dirty.delete(uri);
    void client.sendNotification("abla/manifestDirty", { uri, dirty: changed });
  };
  context.subscriptions.push(
    client.onDidChangeState(({ newState }) => {
      if (newState !== State.Running) return;
      dirty.clear();
      for (const document of vscode.workspace.textDocuments) manifestChanged(document);
    }),
    vscode.workspace.onDidChangeTextDocument(event => manifestChanged(event.document)),
    vscode.workspace.onDidCloseTextDocument(document => manifestChanged(document, true)),
    vscode.workspace.onDidSaveTextDocument(document => manifestChanged(document)),
  );
  await client.start();
}

export async function deactivate(): Promise<void> {
  const active = client;
  client = undefined;
  await active?.stop();
}

// The lens on a test program's main: `ablac test <file>` in a task (its output in a terminal), or the debugger on it.
async function runTest(uri: string): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showErrorMessage("Abla: running tests builds the project, which runs its compile-time code; trust this workspace first.");
    return;
  }
  const file = vscode.Uri.parse(uri);
  const folder = vscode.workspace.getWorkspaceFolder(file);
  const compilerSetting = vscode.workspace.getConfiguration("abla").get<string>("compiler.path", "ablac");
  const compiler = toolPath(compilerSetting);
  if (compiler === undefined) {
    void vscode.window.showErrorMessage(`Abla: ${compilerSetting} not found (a name is looked up on PATH outside the workspace; set abla.compiler.path to an absolute path).`);
    return;
  }
  const task = new vscode.Task(
    { type: "abla-test" },
    folder ?? vscode.TaskScope.Workspace,
    `test ${file.path.slice(file.path.lastIndexOf("/") + 1)}`,
    "Abla",
    new vscode.ProcessExecution(compiler, ["test", file.fsPath], { cwd: folder?.uri.fsPath ?? file.fsPath.slice(0, file.fsPath.lastIndexOf("/")) }),
  );
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, clear: true };
  await vscode.tasks.executeTask(task);
}

async function debugTest(uri: string): Promise<void> {
  const file = vscode.Uri.parse(uri);
  await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(file), {
    type: "abla", request: "launch", name: "Debug test", program: file.fsPath,
  });
}
