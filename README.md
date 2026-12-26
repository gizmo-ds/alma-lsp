# Alma LSP

Language Server Protocol (LSP) code intelligence and automatic post-edit diagnostics for [Alma](https://alma.now)'s built-in agent. Zero external npm dependencies — pure TypeScript compiled automatically by Alma.

## Features

- **Single multi-action `lsp` tool** (`plugin--alma-lsp--lsp`) for low schema overhead:
  - `diagnostics`, `definition`, `type_definition`, `implementation`, `references`, `hover`
  - `document_symbols`, `workspace_symbols`, `incoming_calls`, `outgoing_calls`
  - `rename` (dry-run preview by default; pass `apply: true` to write edits)
  - `code_actions`, `status` / `servers`, `restart`
- **Automatic post-edit diagnostics**: hooks `tool.didExecute` on built-in `Edit`, `Write`, `EditHashline`, and `MultiEdit` calls, syncs the edited file to its LSP server, and appends errors/warnings back to the tool result.
- **Lazy lifecycle & clean shutdown**: servers start on demand per `(server, workspaceRoot)`, report `$/progress` and `language/status` state, avoid idle reaping while indexing, and shut down cleanly on plugin reload/unload or `app.willQuit`.
- **Automatic relative-path resolution**: tracks each thread's working directory and injects it into `lsp` and post-edit hooks so relative file paths work without passing `workspace`.
- **Command palette**: `LSP: Show Server Status` (`alma-lsp.status`) and `LSP: Restart All Servers` (`alma-lsp.restartAll`).

## Built-in Language Server Presets

Servers are only started when their binary is found on `PATH` (including `~/.local/share/mise/shims`, `~/.cargo/bin`, `~/.local/bin`, `~/.bun/bin`, and Homebrew paths):

| Server ID | Binary | Extensions | Notes |
| --- | --- | --- | --- |
| `gopls` | `gopls` | `.go` | `go.work` / `go.mod` |
| `vtsls` | `vtsls` | `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` | Preferred over `typescript-language-server` |
| `typescript-language-server` | `typescript-language-server` | `.ts`, `.tsx`, `.js`, `.jsx`, ... | Fallback if `vtsls` is absent |
| `jdtls` | `jdtls` | `.java` | Isolates `-data` under plugin storage per workspace; disables automatic `-sources.jar` downloads by default |
| `yaml-language-server` | `yaml-language-server` | `.yaml`, `.yml` | Validation & hover |
| `rust-analyzer` | `rust-analyzer` | `.rs` | `Cargo.toml` / `rust-project.json` |
| `basedpyright` | `basedpyright-langserver` | `.py`, `.pyi` | Preferred over `pyright` |
| `pyright` | `pyright-langserver` | `.py`, `.pyi` | Fallback for Python |
| `clangd` | `clangd` | `.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hh`, `.hpp`, `.hxx` | `--background-index` |
| `lua-language-server` | `lua-language-server` | `.lua` | `.luarc.json` |

## Installation

### Via Alma UI (GitHub URL)

1. Open **Settings → Plugins → Install → GitHub URL**.
2. Paste this repository URL and confirm.
3. Ensure the language server binaries you need are installed and on `PATH`.

### Local Development & Sync

Alma's plugin scanner skips symlinked plugin directories, so sync runtime files (`manifest.json` + `*.ts`) directly and hot-reload:

```bash
./scripts/sync-local.sh
```

## Configuration

Configure under **Settings → Plugins → Alma LSP**:

- `enabled` (`boolean`, default `true`): enable/disable the plugin.
- `autoDiagnostics` (`boolean`, default `true`): append diagnostics automatically after `Edit`/`Write`.
- `autoDiagnosticsTimeoutMs` (`number`, default `2500`): max wait for post-edit diagnostics.
- `autoDiagnosticsDebounceMs` (`number`, default `350`): debounce window after `publishDiagnostics`.
- `autoDiagnosticsSeverity` (`"error" | "warning" | "all"`, default `"warning"`): minimum severity for auto-diagnostics.
- `requestTimeoutMs` (`number`, default `15000`): timeout for interactive `lsp` requests.
- `idleTimeoutMs` (`number`, default `600000`): idle shutdown timeout (paused while server is indexing/importing).
- `injectSystemPrompt` (`boolean`, default `true`): append a static 2-line usage hint to the system prompt.
- `servers` (`object`, default `{}`): override or add language servers by ID (`command`, `args`, `extensions`, `rootMarkers`, `languageIds`, `initializationOptions`, `settings`, `disabled`).

## License

[MIT](LICENSE)
