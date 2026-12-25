import type { DynamicFeature, ExecuteCommandOptions } from "vscode-languageclient/node";

/** The language client registers every command the server names, and VS Code refuses a name twice: the client then fails to start. Leave
 *  the commands the extension runs itself (they ask for a name or a target first) out of the client's. */
export function keepOwnCommands(feature: DynamicFeature<ExecuteCommandOptions>, own: ReadonlySet<string>): void {
  const register = feature.register.bind(feature);
  feature.register = (data) => register({
    ...data,
    registerOptions: { ...data.registerOptions, commands: data.registerOptions.commands.filter((name) => !own.has(name)) },
  });
}
