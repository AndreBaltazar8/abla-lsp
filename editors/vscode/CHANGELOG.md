# Changelog

## 0.5.2

- Rename updates named arguments, including constructor labels, or explains why it cannot check every caller. Import alias renames are still unsupported.
- Open files outside the project entry get a fresh check when an import changes. The server keeps earlier errors while it waits and checks the most recently opened or edited files first.
- With a compatible compiler, completion after a dot can use the previous analysis when the compiler proves the receiver is unchanged. Enum patterns list unused cases first and omit factory methods.
- A misspelled method with named arguments gets one diagnostic with the spelling fix when available. Quick fixes check the current text before offering a change.

## 0.5.1

- Use **Go to Definition** inside an import path to open the file the compiler resolved, including a pinned package or standard library module.
- For offline installation, install both VSIX files. Install `andrebaltazar8.abla-tmlanguage` first, then `andrebaltazar8.abla-language-server`. The server extension needs the grammar to activate.
- Completion follows re-exports and package aliases and hides private names from other modules.
- With a compiler that supplies them, the editor shows diagnostic sentences and marks project errors in the manifest.
