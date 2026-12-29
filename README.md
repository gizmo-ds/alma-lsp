# Alma LSP

Language Server Protocol (LSP) code intelligence and automatic post-edit diagnostics for [Alma](https://alma.now)'s built-in agent. Zero external npm dependencies — pure TypeScript compiled automatically by Alma.

## Features

- **Single multi-action `lsp` tool** (`plugin--alma-lsp--lsp`) for low schema overhead:
  - `diagnostics`, `definition`, `type_definition`, `implementation`, `references`, `hover`
  - `document_symbols`, `workspace_symbols`, `incoming_calls`, `outgoing_calls`
  - `rename` (preview by default; `apply: true` writes text edits only within the server workspace)
  - `code_actions`, `wait_for_ready`, `reload_project` (Java), `status` / `servers`, `restart`
- **Automatic post-edit diagnostics**: hooks `tool.didExecute` on built-in `Edit`, `Write`, `EditHashline`, and `MultiEdit` calls, syncs the edited file to its LSP server, and appends errors/warnings back to the tool result. Cold starts and indexing skip the wait. A diagnostics timeout is not a clean result: explicit queries report the failure, while automatic checks leave the edit result alone.
- **Lazy lifecycle, indexing readiness & clean shutdown**: servers start on demand per `(server, workspaceRoot)` with a dedicated `initialize` handshake timeout (`initTimeoutMs`, default `60000` ms). Semantic queries wait briefly (up to `indexingWaitTimeoutMs`, default `30000` ms) while a server is importing/indexing instead of returning false empty results, and return current progress + a retry hint on timeout without killing the background server. Also enforces a shared cross-thread/subagent `jdtls` concurrency cap (default `2`) with LRU idle eviction, avoids idle reaping while indexing, and shuts down cleanly on plugin reload/unload or `app.willQuit`.
- **Automatic relative-path resolution**: uses only the calling thread’s directory. If unavailable, supply an absolute `file` or `workspace`; automatic checks skip unresolved relative paths. For nested workspaces, the deepest matching server root wins.
- **Command palette**: `LSP: Show Server Status` (`alma-lsp.status`) and `LSP: Restart All Servers` (`alma-lsp.restartAll`).

Rename checks all targets, ranges and available document snapshots before writing. Unsupported resource operations (create, delete or move) are rejected. Each file is replaced atomically; a later failure triggers a best-effort rollback that leaves concurrent changes alone.

## Built-in Language Server Presets

Servers are only started when their binary is found on `PATH` (including `~/.local/share/mise/shims`, `~/.cargo/bin`, `~/.local/bin`, `~/.bun/bin`, and Homebrew paths):

| Server ID | Binary | Extensions | Notes |
| --- | --- | --- | --- |
| `gopls` | `gopls` | `.go` | `go.work` / `go.mod` |
| `vtsls` | `vtsls` | `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` | Preferred over `typescript-language-server` |
| `typescript-language-server` | `typescript-language-server` | `.ts`, `.tsx`, `.js`, `.jsx`, ... | Fallback if `vtsls` is absent |
| `jdtls` | `jdtls` | `.java` | Isolates `-data` under plugin storage per workspace; disables automatic `-sources.jar` downloads by default; prefers workspace `.java` sources over compiled `.class` / `jdt://` definitions when unambiguously matched |
| `yaml-language-server` | `yaml-language-server` | `.yaml`, `.yml` | Validation & hover |
| `rust-analyzer` | `rust-analyzer` | `.rs` | `Cargo.toml` / `rust-project.json` |
| `basedpyright` | `basedpyright-langserver` | `.py`, `.pyi` | Preferred over `pyright` |
| `pyright` | `pyright-langserver` | `.py`, `.pyi` | Fallback for Python |
| `clangd` | `clangd` | `.c`, `.cc`, `.cpp`, `.cxx`, `.h`, `.hh`, `.hpp`, `.hxx` | `--background-index` |
| `lua-language-server` | `lua-language-server` | `.lua` | `.luarc.json` |

For `jdtls`, `wait_for_ready` and semantic queries wait for `ServiceReady` **and** for all reported progress to finish. `Started (Ready)` can precede another Gradle import phase. If your server only sends `Started`, waits will time out with `waiting for ServiceReady`; check the server version before raising timeouts. Without progress or pending work, such instances can be reclaimed after `idleTimeoutMs`. Implementation queries rank workspace sources first without hiding other implementations.

After build files change or a `SNAPSHOT` dependency is republished, run `reload_project` with any `.java` file in the project. It stops that project's `jdtls`, deletes its cached workspace and imports again; other projects keep running. `restart` is not enough because `jdtls` reuses the cached classpath. A large Gradle project can take a minute, so follow up with `wait_for_ready` if it is still importing. If `servers.jdtls.args` sets its own `-data` directory, the plugin leaves it alone and asks you to clear it.

## Installation

### Via Alma UI (GitHub URL)

1. Open **Settings → Plugins → Install → GitHub URL**.
2. Paste the repository URL below and confirm:

   ```text
   https://github.com/gizmo-ds/alma-lsp
   ```

3. Ensure the language server binaries you need are installed and on `PATH`.

### Local Development & Sync

Alma's plugin scanner skips symlinked plugin directories, so sync runtime files (`manifest.json` + `*.ts`) directly and hot-reload:

```bash
./scripts/sync-local.sh
```

The sync script refreshes **all** plugins, so run it only when no active sessions would be interrupted. If a reload happens during a turn, that turn may still hold the old tool handler. It will ask you to retry in a new turn rather than start an unmanaged server. **LSP: Restart All Servers** keeps the plugin loaded and starts fresh servers on demand.

## Configuration

Configure under **Settings → Plugins → Alma LSP**. Alma's native plugin settings UI renders configuration properties as a flat list in manifest order (no collapsible section groups), so general options appear first and each language server's options are placed adjacently:

**General**
- `enabled` (`boolean`, default `true`): enable/disable the plugin.
- `autoDiagnostics` (`boolean`, default `true`): append diagnostics automatically after `Edit`/`Write`.
- `autoDiagnosticsTimeoutMs` (`number`, default `2500`): max wait for post-edit diagnostics.
- `autoDiagnosticsDebounceMs` (`number`, default `350`): debounce window after `publishDiagnostics`.
- `autoDiagnosticsSeverity` (`"error" | "warning" | "all"`, default `"warning"`): minimum severity for auto-diagnostics.
- `requestTimeoutMs` (`number`, default `15000`): timeout for interactive `lsp` requests.
- `initTimeoutMs` (`number`, default `60000`, range `5000–300000`): timeout for the LSP `initialize` handshake on server startup, independent of `requestTimeoutMs`.
- `indexingWaitTimeoutMs` (`number`, default `30000`, range `0–300000`): max time semantic queries wait while a server is importing/indexing before returning current progress and a retry hint (keeps the server running in the background; set `0` to disable waiting).
- `idleTimeoutMs` (`number`, default `600000`): idle shutdown timeout (paused while server is indexing/importing).
- `injectSystemPrompt` (`boolean`, default `true`): append a static 2-line usage hint to the system prompt.

**Per-Server Binary Paths & `jdtls` Resources**
- `jdtlsPath` (`string`, default `""`): optional binary path override for `jdtls`.
- `jdtlsMaxInstances` (`number`, default `2`, range `1–16`): maximum concurrent `jdtls` instances shared across threads and subagents. Same-root workspaces reuse the running instance; when full, the least-recently-used idle instance is shut down first before starting a new one, while busy/indexing or in-flight instances are never evicted (returns a retry message when all slots are busy). Other language servers are not capped.
- `jdtlsMaxHeap` (`string`, default `""`): optional JVM max heap per `jdtls` instance (e.g. `"2G"`, `"2048m"`). Leave empty to keep default `jdtls` launcher behavior. If custom `servers.jdtls.args` already specifies `-Xmx`, this setting is skipped; values below `1024m` also lower `-Xms` to match the launcher's `-Xms1G` default.
- `jdtlsJavaHome` (`string`, default `""`): JDK home for the `jdtls` server JVM only (absolute path or `~/`, spaces allowed). For example, paste the output of `mise where java@25` to run `jdtls` on Java 25 even when the project pins Java 17. The plugin passes `--java-executable` without changing the project environment. An explicit `--java-executable` in `servers.jdtls.args` wins. Leave empty for launcher defaults. Changes apply on the next server start.
- `goplsPath`, `vtslsPath`, `typescriptLanguageServerPath`, `yamlLanguageServerPath`, `rustAnalyzerPath`, `basedpyrightPath`, `pyrightPath`, `clangdPath`, `luaLanguageServerPath` (`string`, default `""`): optional binary path overrides for each built-in server.
- `servers` (`object`, default `{}`): advanced JSON overrides or custom language servers keyed by server ID (`command`, `args`, `extensions`, `rootMarkers`, `languageIds`, `initializationOptions`, `settings`, `disabled`).

**Binary path precedence & behavior:**
1. Dedicated `*Path` setting (e.g. `goplsPath`) — highest priority when non-empty.
2. `servers.<id>.command` — used when the dedicated `*Path` setting is empty.
3. Default binary name resolved via `PATH`.

Path fields support absolute paths, `~/` home expansion, and paths with spaces (spawned directly without a shell), for example: `/opt/lsp/bin/gopls`, `~/my tools/jdtls/bin/jdtls`. Each server keeps its own `args`, `disabled` state, and `jdtls` resource settings. If an explicitly configured path does not exist or is not executable, Alma LSP reports an explicit error and never silently falls back to a same-named binary on `PATH`. Clearing the field restores `servers.<id>.command` / `PATH` resolution. Already-running server instances continue using their previous binary until restarted via **LSP: Restart All Servers** (`alma-lsp.restartAll` or `lsp` tool `action: "restart"`).

## Testing

```bash
node --test tests/*.test.ts
```

## License

[MIT](LICENSE)
