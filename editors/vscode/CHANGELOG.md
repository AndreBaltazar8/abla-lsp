# Changelog

## 0.5.1

- Use **Go to Definition** inside an import path to open the file the compiler resolved, including a pinned package or standard library module.
- For offline installation, install both VSIX files. Install `andrebaltazar8.abla-tmlanguage` first, then `andrebaltazar8.abla-language-server`. The server extension needs the grammar to activate.
- Completion follows re-exports and package aliases and hides private names from other modules.
- With a compiler that supplies them, the editor shows diagnostic sentences and marks project errors in the manifest.
