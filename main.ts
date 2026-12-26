import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  filterDiagnostics,
  formatCallHierarchy,
  formatCodeActions,
  formatDiagnostics,
  formatDocumentSymbols,
  formatHover,
  formatLocations,
  formatWorkspaceSymbols,
  handleWorkspaceEdit,
} from './format.ts';
import { resolveJdtlsDefinitionResult } from './jdtls-source.ts';
import { LspManager } from './manager.ts';
import type {
  Logger,
  LspCallHierarchyIncomingCall,
  LspCallHierarchyItem,
  LspCallHierarchyOutgoingCall,
  LspCodeAction,
  LspCommand,
  LspDocumentSymbol,
  LspHover,
  LspLocation,
  LspLocationLink,
  LspSymbolInformation,
  LspWorkspaceEdit,
  PluginConfig,
  ReadyWaitResult,
  SeverityFilter,
} from './types.ts';

const SYSTEM_PROMPT_HINT =
  'LSP code intelligence is available via `plugin--alma-lsp--lsp` (diagnostics, definition, references, hover, symbols, call hierarchy, rename, code_actions, wait_for_ready). Prefer it over grep when navigating definitions, references, types, or checking compiler diagnostics.';

const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'EditHashline', 'MultiEdit']);
const LSP_TOOL_NAMES = new Set(['plugin--alma-lsp--lsp', 'alma-lsp.lsp', 'lsp']);

function extractWorkspaceFromSystemPrompt(systemPrompt: string): string | null {
  if (!systemPrompt) return null;
  const patterns = [
    /WORKING DIRECTORY\s*-\s*Your working directory for this conversation is:\s*([^\n]+?)\.(?:\s|$)/,
    /WORKING DIRECTORY\s*-\s*([^\n]+?)\.(?:\s|$)/,
  ];
  for (const re of patterns) {
    const match = re.exec(systemPrompt);
    if (match?.[1]) {
      const candidate = match[1].trim();
      if (candidate && path.isAbsolute(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

const DEFAULT_CONFIG: PluginConfig = {
  enabled: true,
  autoDiagnostics: true,
  autoDiagnosticsTimeoutMs: 2500,
  autoDiagnosticsDebounceMs: 350,
  autoDiagnosticsSeverity: 'warning',
  requestTimeoutMs: 15000,
  initTimeoutMs: 60000,
  indexingWaitTimeoutMs: 30000,
  idleTimeoutMs: 600000,
  injectSystemPrompt: true,
  jdtlsMaxInstances: 2,
  jdtlsMaxHeap: '',
  jdtlsPath: '',
  goplsPath: '',
  vtslsPath: '',
  typescriptLanguageServerPath: '',
  yamlLanguageServerPath: '',
  rustAnalyzerPath: '',
  basedpyrightPath: '',
  pyrightPath: '',
  clangdPath: '',
  luaLanguageServerPath: '',
  servers: {},
};

interface LspToolParams {
  action:
    | 'diagnostics'
    | 'definition'
    | 'type_definition'
    | 'implementation'
    | 'references'
    | 'hover'
    | 'document_symbols'
    | 'workspace_symbols'
    | 'incoming_calls'
    | 'outgoing_calls'
    | 'rename'
    | 'code_actions'
    | 'wait_for_ready'
    | 'status'
    | 'servers'
    | 'restart';
  file?: string;
  line?: number;
  column?: number;
  query?: string;
  new_name?: string;
  apply?: boolean;
  workspace?: string;
  include_declaration?: boolean;
  max_results?: number;
  timeout_ms?: number;
}

function readBoundedNumber(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

function readConfig(context: any): PluginConfig {
  const s = context.settings;
  const severity = s?.get?.('autoDiagnosticsSeverity', DEFAULT_CONFIG.autoDiagnosticsSeverity);
  const validSeverity: SeverityFilter =
    severity === 'error' || severity === 'warning' || severity === 'all' ? severity : 'warning';

  return {
    enabled: Boolean(s?.get?.('enabled', DEFAULT_CONFIG.enabled)),
    autoDiagnostics: Boolean(s?.get?.('autoDiagnostics', DEFAULT_CONFIG.autoDiagnostics)),
    autoDiagnosticsTimeoutMs: Number(s?.get?.('autoDiagnosticsTimeoutMs', DEFAULT_CONFIG.autoDiagnosticsTimeoutMs)) || 2500,
    autoDiagnosticsDebounceMs: Number(s?.get?.('autoDiagnosticsDebounceMs', DEFAULT_CONFIG.autoDiagnosticsDebounceMs)) || 350,
    autoDiagnosticsSeverity: validSeverity,
    requestTimeoutMs: Number(s?.get?.('requestTimeoutMs', DEFAULT_CONFIG.requestTimeoutMs)) || 15000,
    initTimeoutMs: readBoundedNumber(
      s?.get?.('initTimeoutMs', DEFAULT_CONFIG.initTimeoutMs),
      DEFAULT_CONFIG.initTimeoutMs,
      5000,
      300000,
    ),
    indexingWaitTimeoutMs: readBoundedNumber(
      s?.get?.('indexingWaitTimeoutMs', DEFAULT_CONFIG.indexingWaitTimeoutMs),
      DEFAULT_CONFIG.indexingWaitTimeoutMs,
      0,
      300000,
    ),
    idleTimeoutMs: Number(s?.get?.('idleTimeoutMs', DEFAULT_CONFIG.idleTimeoutMs)) || 600000,
    injectSystemPrompt: Boolean(s?.get?.('injectSystemPrompt', DEFAULT_CONFIG.injectSystemPrompt)),
    jdtlsMaxInstances: Math.max(1, Math.min(16, Math.floor(Number(s?.get?.('jdtlsMaxInstances', DEFAULT_CONFIG.jdtlsMaxInstances)) || 2))),
    jdtlsMaxHeap: String(s?.get?.('jdtlsMaxHeap', DEFAULT_CONFIG.jdtlsMaxHeap) ?? '').trim(),
    jdtlsPath: String(s?.get?.('jdtlsPath', DEFAULT_CONFIG.jdtlsPath) ?? '').trim(),
    goplsPath: String(s?.get?.('goplsPath', DEFAULT_CONFIG.goplsPath) ?? '').trim(),
    vtslsPath: String(s?.get?.('vtslsPath', DEFAULT_CONFIG.vtslsPath) ?? '').trim(),
    typescriptLanguageServerPath: String(
      s?.get?.('typescriptLanguageServerPath', DEFAULT_CONFIG.typescriptLanguageServerPath) ?? '',
    ).trim(),
    yamlLanguageServerPath: String(s?.get?.('yamlLanguageServerPath', DEFAULT_CONFIG.yamlLanguageServerPath) ?? '').trim(),
    rustAnalyzerPath: String(s?.get?.('rustAnalyzerPath', DEFAULT_CONFIG.rustAnalyzerPath) ?? '').trim(),
    basedpyrightPath: String(s?.get?.('basedpyrightPath', DEFAULT_CONFIG.basedpyrightPath) ?? '').trim(),
    pyrightPath: String(s?.get?.('pyrightPath', DEFAULT_CONFIG.pyrightPath) ?? '').trim(),
    clangdPath: String(s?.get?.('clangdPath', DEFAULT_CONFIG.clangdPath) ?? '').trim(),
    luaLanguageServerPath: String(s?.get?.('luaLanguageServerPath', DEFAULT_CONFIG.luaLanguageServerPath) ?? '').trim(),
    servers: (s?.get?.('servers', DEFAULT_CONFIG.servers) ?? {}) as PluginConfig['servers'],
  };
}

function resolveFilePath(rawFile: string, fallbackBase?: string): string {
  if (path.isAbsolute(rawFile)) return rawFile;
  if (fallbackBase) return path.resolve(fallbackBase, rawFile);
  return path.resolve(rawFile);
}

function buildPosition(line?: number, column?: number): { line: number; character: number } {
  if (!line || !Number.isFinite(line) || line < 1) {
    throw new Error('This action requires a 1-based `line` number.');
  }
  const col = column && Number.isFinite(column) && column >= 1 ? column : 1;
  return { line: Math.floor(line) - 1, character: Math.floor(col) - 1 };
}

function formatNotReadyForQuery(action: string, serverId: string, result: ReadyWaitResult): string {
  const stateLabel = result.progress || result.status;
  if (result.state === 'error') {
    return `LSP ${serverId} reported an error during initialization/indexing (${stateLabel}): ${result.error || 'unknown error'}. Check action='status' or run action='restart'.`;
  }
  if (result.state === 'exited') {
    return `LSP ${serverId} exited while waiting for readiness${result.error ? `: ${result.error}` : ''}. Retry '${action}' to restart it or check action='status'.`;
  }
  const waitedSec = (result.elapsedMs / 1000).toFixed(1).replace(/\.0$/, '');
  return `LSP ${serverId} is still indexing/importing in the background after waiting ${waitedSec}s (state: ${stateLabel}). The server was kept running; retry '${action}' shortly or call action='wait_for_ready' / action='status' to monitor progress.`;
}

function formatWaitForReadyResult(serverId: string, workspaceRoot: string, result: ReadyWaitResult): string {
  const stateLabel = result.progress || result.status;
  if (result.state === 'ready') {
    return `LSP ${serverId} is ready (${workspaceRoot}, state: ${stateLabel}, waited ${result.elapsedMs}ms).`;
  }
  if (result.state === 'error') {
    return `LSP ${serverId} reported an error (${workspaceRoot}, state: ${stateLabel}): ${result.error || 'unknown error'}.`;
  }
  if (result.state === 'exited') {
    return `LSP ${serverId} exited while waiting for readiness (${workspaceRoot})${result.error ? `: ${result.error}` : ''}.`;
  }
  return `LSP ${serverId} is still indexing/importing after waiting ${result.elapsedMs}ms (${workspaceRoot}, state: ${stateLabel}). The server continues running in the background; call wait_for_ready again or check action='status'.`;
}

function formatStatusReport(manager: LspManager): string {
  const active = manager.getActiveServers();
  const available = manager.detectAvailableServers();

  const lines: string[] = [];
  if (active.length === 0) {
    lines.push('Active LSP servers: none (servers start lazily on first request or edit).');
  } else {
    lines.push(`Active LSP servers (${active.length}):`);
    for (const s of active) {
      const stateText = s.progress || s.status;
      lines.push(
        `- ${s.serverId} [pid=${s.pid ?? '?'}, ${s.alive ? 'alive' : 'dead'}, ${stateText}] root=${s.workspaceRoot} docs=${s.openDocuments} diags=${s.diagnostics} idle=${s.idleSeconds}s`,
      );
    }
  }

  const jdtlsPool = manager.getServerPoolStats('jdtls');
  if (jdtlsPool) {
    lines.push(
      `jdtls pool: ${jdtlsPool.occupied}/${jdtlsPool.limit} (active=${jdtlsPool.active}, starting=${jdtlsPool.starting}, stopping=${jdtlsPool.stopping})`,
    );
  }

  const installed = available.filter((a) => a.executable !== null);
  const misconfigured = available.filter((a) => a.executable === null && a.error);
  const missing = available.filter((a) => a.executable === null && !a.error);
  lines.push('');
  lines.push(`Detected binaries (${installed.length}/${available.length}):`);
  for (const a of installed) {
    lines.push(`- ${a.id} (${a.extensions.join(', ')}) -> ${a.executable}`);
  }
  for (const a of misconfigured) {
    lines.push(`- ${a.id} (${a.extensions.join(', ')}) -> UNAVAILABLE: ${a.error}`);
  }
  if (missing.length > 0) {
    lines.push(`Not installed: ${missing.map((m) => m.id).join(', ')}`);
  }

  return lines.join('\n');
}

function appendDiagnosticsToToolResult(result: unknown, diagText: string): unknown {
  if (typeof result === 'string') {
    return `${result}\n\n${diagText}`;
  }
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    if (typeof obj.result === 'string') {
      return { ...obj, result: `${obj.result}\n\n${diagText}` };
    }
    return { ...obj, lsp_diagnostics: diagText };
  }
  return result;
}

export async function activate(context: any) {
  const logger: Logger = context.logger ?? console;
  const storagePath: string = context.storagePath ?? path.join(process.cwd(), '.alma-lsp-storage');
  const getConfig = () => readConfig(context);
  const manager = new LspManager(getConfig, storagePath, logger);

  // Alma's plugin context.workspace.rootPath is undefined and tool execute ctx has empty threadId,
  // so we track per-thread workspace paths from chat.system.transform and inject them via tool.willExecute.
  const threadWorkspaces = new Map<string, string>();
  let lastKnownWorkspace: string | undefined;

  const resolveThreadWorkspace = (ctx?: any): string => {
    const explicit =
      ctx?.workspacePath ||
      ctx?.workingDirectory ||
      ctx?.cwd ||
      (ctx?.threadId ? threadWorkspaces.get(ctx.threadId) : undefined) ||
      context.workspace?.rootPath ||
      lastKnownWorkspace;
    return explicit || process.cwd();
  };

  const lspTool = context.tools.register('lsp', {
    description:
      'Code intelligence via Language Server Protocol (LSP). Supports diagnostics, definition, type_definition, implementation, references, hover, document_symbols, workspace_symbols, incoming_calls, outgoing_calls, rename (dry-run by default), code_actions, wait_for_ready, status/servers, and restart. Semantic queries wait briefly while a server is importing/indexing instead of returning false empty results. Line and column are 1-based.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'diagnostics',
            'definition',
            'type_definition',
            'implementation',
            'references',
            'hover',
            'document_symbols',
            'workspace_symbols',
            'incoming_calls',
            'outgoing_calls',
            'rename',
            'code_actions',
            'wait_for_ready',
            'status',
            'servers',
            'restart',
          ],
          description: 'LSP action to perform.',
        },
        file: {
          type: 'string',
          description: 'Path to the source file (required for file/position actions; optional for workspace_symbols and wait_for_ready).',
        },
        line: {
          type: 'number',
          description: '1-based line number (required for position-based actions).',
        },
        column: {
          type: 'number',
          description: '1-based column number (defaults to 1).',
        },
        query: {
          type: 'string',
          description: 'Symbol query string (for workspace_symbols).',
        },
        new_name: {
          type: 'string',
          description: 'New symbol name (for rename).',
        },
        apply: {
          type: 'boolean',
          description: 'For rename: false (default) returns a dry-run preview; true writes edits to disk.',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace root directory hint.',
        },
        include_declaration: {
          type: 'boolean',
          description: 'For references: include the declaration itself (default true).',
        },
        max_results: {
          type: 'number',
          description: 'Maximum number of results to return (default 50).',
        },
        timeout_ms: {
          type: 'number',
          description: 'For wait_for_ready: bounded max wait time in ms (0-300000; defaults to indexingWaitTimeoutMs).',
        },
      },
      required: ['action'],
    },
    outputSafetyMode: 'compact',
    execute: async (params: LspToolParams, ctx?: any) => {
      const cfg = getConfig();
      if (!cfg.enabled) {
        return 'Alma LSP plugin is disabled in settings.';
      }

      const maxResults = Math.max(1, Math.min(200, params.max_results ?? 50));
      const fallbackWorkspace = params.workspace || resolveThreadWorkspace(ctx);

      if (params.action === 'status' || params.action === 'servers') {
        return formatStatusReport(manager);
      }

      if (params.action === 'restart') {
        const count = await manager.restartAll();
        return `Restarted LSP manager (shut down ${count} active server(s); servers will start lazily on next use).`;
      }

      if (params.action === 'wait_for_ready') {
        const waitTimeoutMs = readBoundedNumber(params.timeout_ms, cfg.indexingWaitTimeoutMs, 0, 300000);
        try {
          let client = null;
          if (params.file) {
            const absFile = resolveFilePath(params.file, fallbackWorkspace);
            if (!fs.existsSync(absFile)) {
              return `File not found: ${absFile}`;
            }
            const resolved = await manager.getClientForFile(absFile, fallbackWorkspace);
            if (!resolved) {
              const ext = path.extname(absFile) || '(no extension)';
              return `No installed LSP server matches '${ext}'. Run action='servers' to inspect available servers.`;
            }
            client = resolved.client;
          } else {
            client = await manager.findActiveOrStartingClientForWorkspace(params.workspace || fallbackWorkspace);
            if (!client) {
              return "No active LSP server found for this workspace. Pass a 'file' inside the project to start and wait for its language server.";
            }
          }
          const ready = await client.waitForReady(waitTimeoutMs);
          return formatWaitForReadyResult(client.preset.id, client.workspaceRoot, ready);
        } catch (err) {
          return `LSP readiness failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      if (params.action === 'workspace_symbols') {
        let client = params.file
          ? (await manager.getClientForFile(resolveFilePath(params.file, fallbackWorkspace), fallbackWorkspace))?.client ?? null
          : await manager.findActiveOrStartingClientForWorkspace(params.workspace);

        if (!client) {
          return 'No active LSP server for workspace_symbols. Pass a `file` inside the project to start its language server first.';
        }
        const ready = await client.waitForReady(cfg.indexingWaitTimeoutMs);
        if (!ready.ready) {
          return formatNotReadyForQuery(params.action, client.preset.id, ready);
        }
        const symbols = (await client.sendRequest<LspSymbolInformation[]>('workspace/symbol', {
          query: params.query ?? '',
        })) ?? [];
        return formatWorkspaceSymbols(symbols, client.workspaceRoot, maxResults);
      }

      if (!params.file) {
        return `Action '${params.action}' requires a 'file' parameter.`;
      }

      const absFile = resolveFilePath(params.file, fallbackWorkspace);
      if (!fs.existsSync(absFile)) {
        return `File not found: ${absFile}`;
      }

      const resolved = await manager.getClientForFile(absFile, fallbackWorkspace);
      if (!resolved) {
        const ext = path.extname(absFile) || '(no extension)';
        return `No installed LSP server matches '${ext}'. Run action='servers' to inspect available servers.`;
      }

      const { client, languageId, workspaceRoot } = resolved;
      const ready = await client.waitForReady(cfg.indexingWaitTimeoutMs);
      if (!ready.ready) {
        return formatNotReadyForQuery(params.action, client.preset.id, ready);
      }

      if (params.action === 'diagnostics') {
        const diags = await client.getDiagnostics(absFile, languageId, {
          waitForUpdate: true,
          debounceMs: cfg.autoDiagnosticsDebounceMs,
          timeoutMs: Math.min(cfg.requestTimeoutMs, 5000),
          notifySave: true,
        });
        return formatDiagnostics(absFile, diags, workspaceRoot, maxResults);
      }

      const { uri } = await client.syncDocument(absFile, languageId, false);

      if (params.action === 'document_symbols') {
        const symbols = await client.sendRequest<Array<LspDocumentSymbol | LspSymbolInformation>>(
          'textDocument/documentSymbol',
          { textDocument: { uri } },
        );
        return formatDocumentSymbols(symbols, maxResults);
      }

      const position = buildPosition(params.line, params.column);

      switch (params.action) {
        case 'definition': {
          const reqParams = { textDocument: { uri }, position };
          let res = await client.sendRequest<LspLocation | LspLocation[] | LspLocationLink[] | null>(
            'textDocument/definition',
            reqParams,
          );
          if (client.preset.id === 'jdtls') {
            res = await resolveJdtlsDefinitionResult(client, 'textDocument/definition', reqParams, res, workspaceRoot);
          }
          return formatLocations(res, workspaceRoot, maxResults, 'No definition found.');
        }

        case 'type_definition': {
          const reqParams = { textDocument: { uri }, position };
          let res = await client.sendRequest<LspLocation | LspLocation[] | LspLocationLink[] | null>(
            'textDocument/typeDefinition',
            reqParams,
          );
          if (client.preset.id === 'jdtls') {
            res = await resolveJdtlsDefinitionResult(
              client,
              'textDocument/typeDefinition',
              reqParams,
              res,
              workspaceRoot,
            );
          }
          return formatLocations(res, workspaceRoot, maxResults, 'No type definition found.');
        }

        case 'implementation': {
          const reqParams = { textDocument: { uri }, position };
          let res = await client.sendRequest<LspLocation | LspLocation[] | LspLocationLink[] | null>(
            'textDocument/implementation',
            reqParams,
          );
          if (client.preset.id === 'jdtls') {
            res = await resolveJdtlsDefinitionResult(
              client,
              'textDocument/implementation',
              reqParams,
              res,
              workspaceRoot,
            );
          }
          return formatLocations(res, workspaceRoot, maxResults, 'No implementation found.');
        }

        case 'references': {
          const res = await client.sendRequest<LspLocation[] | null>('textDocument/references', {
            textDocument: { uri },
            position,
            context: { includeDeclaration: params.include_declaration ?? true },
          });
          return formatLocations(res, workspaceRoot, maxResults, 'No references found.');
        }

        case 'hover': {
          const res = await client.sendRequest<LspHover | null>('textDocument/hover', {
            textDocument: { uri },
            position,
          });
          return formatHover(res);
        }

        case 'incoming_calls':
        case 'outgoing_calls': {
          const items = await client.sendRequest<LspCallHierarchyItem[] | null>(
            'textDocument/prepareCallHierarchy',
            { textDocument: { uri }, position },
          );
          if (!items || items.length === 0) {
            return 'No call hierarchy item found at this position.';
          }
          const target = items[0];
          const method =
            params.action === 'incoming_calls' ? 'callHierarchy/incomingCalls' : 'callHierarchy/outgoingCalls';
          const calls =
            (await client.sendRequest<Array<LspCallHierarchyIncomingCall | LspCallHierarchyOutgoingCall>>(method, {
              item: target,
            })) ?? [];
          return formatCallHierarchy(
            params.action === 'incoming_calls' ? 'incoming' : 'outgoing',
            target.name,
            calls,
            workspaceRoot,
            maxResults,
          );
        }

        case 'rename': {
          if (!params.new_name) {
            return "Action 'rename' requires a 'new_name' parameter.";
          }
          const edit = await client.sendRequest<LspWorkspaceEdit | null>('textDocument/rename', {
            textDocument: { uri },
            position,
            newName: params.new_name,
          });
          const outcome = await handleWorkspaceEdit(edit, Boolean(params.apply), workspaceRoot);
          // Sync modified files back to LSP
          for (const modFile of outcome.modifiedFiles) {
            const modResolved = await manager.getClientForFile(modFile, workspaceRoot);
            if (modResolved) {
              await modResolved.client.syncDocument(modFile, modResolved.languageId, true).catch(() => undefined);
            }
          }
          return outcome.text;
        }

        case 'code_actions': {
          const cachedDiags = client.getCachedDiagnostics(uri).filter((d) => d.range.start.line === position.line);
          const actions = await client.sendRequest<Array<LspCodeAction | LspCommand> | null>(
            'textDocument/codeAction',
            {
              textDocument: { uri },
              range: { start: position, end: position },
              context: { diagnostics: cachedDiags },
            },
          );
          return formatCodeActions(actions);
        }

        default:
          return `Unsupported action: ${String(params.action)}`;
      }
    },
  });

  // Inject current thread's workspace into lsp tool calls when `workspace` is omitted
  const willExecuteHook = context.events.on('tool.willExecute', async (input: any, output: any) => {
    try {
      if (!input || !LSP_TOOL_NAMES.has(input.tool)) return;
      const args = input.args;
      if (!args || typeof args !== 'object' || args.workspace) return;
      const ws = resolveThreadWorkspace(input.context);
      if (ws) {
        output.args = { ...args, workspace: ws };
      }
    } catch {
      // ignore
    }
  });

  // Post-edit automatic diagnostics hook (omp-style)
  const didExecuteHook = context.events.on('tool.didExecute', async (input: any, output: any) => {
    try {
      const cfg = getConfig();
      if (!cfg.enabled || !cfg.autoDiagnostics) return;
      if (!input || !EDIT_TOOL_NAMES.has(input.tool)) return;

      const res = output?.result ?? input.result;
      if (res && typeof res === 'object' && (res as any).changed === false) return;
      if (typeof res === 'string' && /^error[:\s]/i.test(res.trim())) return;

      const rawPath =
        input.args?.file_path ??
        input.args?.path ??
        (res && typeof res === 'object' ? (res as any).file_path : undefined);
      if (typeof rawPath !== 'string' || !rawPath) return;

      const baseDir = resolveThreadWorkspace(input.context);

      const absPath = resolveFilePath(rawPath, baseDir);
      if (!fs.existsSync(absPath)) return;

      const lookup = manager.getReadyClientForFile(absPath, baseDir, {
        startInBackground: true,
        syncIfBusy: true,
      });
      if (lookup.state !== 'ready') {
        if (lookup.state !== 'unmatched') {
          logger.debug(
            `autoDiagnostics skipped for ${absPath}: ${lookup.serverId ?? 'lsp'} is ${lookup.state}${lookup.progress ? ` (${lookup.progress})` : ''}`,
          );
        }
        return;
      }

      const diags = await lookup.client.getDiagnostics(absPath, lookup.languageId, {
        waitForUpdate: true,
        debounceMs: cfg.autoDiagnosticsDebounceMs,
        timeoutMs: cfg.autoDiagnosticsTimeoutMs,
        notifySave: true,
      });

      const filtered = filterDiagnostics(diags, cfg.autoDiagnosticsSeverity);
      if (filtered.length === 0) return;

      const formatted = formatDiagnostics(absPath, filtered, lookup.workspaceRoot, 25);
      output.result = appendDiagnosticsToToolResult(res, formatted);
    } catch (err) {
      // Never fail or degrade normal file editing
      logger.debug('autoDiagnostics skipped due to error:', err instanceof Error ? err.message : String(err));
    }
  });

  // Track per-thread working directory & append static, prompt-cache-safe system prompt hint
  const systemTransformHook = context.events.on('chat.system.transform', async (input: any, output: any) => {
    const base = typeof input?.systemPrompt === 'string' ? input.systemPrompt : '';
    const extractedWs = extractWorkspaceFromSystemPrompt(base);
    if (extractedWs) {
      if (typeof input?.threadId === 'string' && input.threadId) {
        threadWorkspaces.set(input.threadId, extractedWs);
      }
      lastKnownWorkspace = extractedWs;
    }

    const cfg = getConfig();
    if (!cfg.enabled || !cfg.injectSystemPrompt) return;
    if (!base || base.includes('plugin--alma-lsp--lsp')) return;
    output.systemPrompt = `${base}\n\n${SYSTEM_PROMPT_HINT}`;
  });

  // Clean shutdown on app quit
  const willQuitHook = context.events.on('app.willQuit', async () => {
    await manager.shutdownAll();
  });

  // Command palette commands
  const statusCmd = context.commands.register('status', {
    title: 'LSP: Show Server Status',
    description: 'Show active and detected LSP servers',
    handler: async () => {
      const report = formatStatusReport(manager);
      const activeCount = manager.getActiveServers().length;
      const installedCount = manager.detectAvailableServers().filter((s) => s.executable).length;
      context.ui?.showNotification?.(
        `LSP: ${activeCount} active, ${installedCount} server binaries detected`,
        { type: 'info' },
      );
      return { active: manager.getActiveServers(), available: manager.detectAvailableServers(), report };
    },
  });

  const restartCmd = context.commands.register('restartAll', {
    title: 'LSP: Restart All Servers',
    description: 'Shut down all running LSP servers so they restart cleanly on next use',
    handler: async () => {
      const count = await manager.restartAll();
      context.ui?.showNotification?.(`Restarted LSP (${count} server(s) stopped)`, { type: 'success' });
      return { stopped: count };
    },
  });

  logger.info('Alma LSP plugin activated');

  return {
    async dispose() {
      lspTool.dispose();
      willExecuteHook.dispose();
      didExecuteHook.dispose();
      systemTransformHook.dispose();
      willQuitHook.dispose();
      statusCmd.dispose();
      restartCmd.dispose();
      await manager.shutdownAll();
      logger.info('Alma LSP plugin disposed');
    },
  };
}
