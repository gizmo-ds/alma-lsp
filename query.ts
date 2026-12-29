import * as fs from 'node:fs';
import * as path from 'node:path';
import { readBoundedNumber } from './config.ts';
import {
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
import type { LspManager } from './manager.ts';
import type {
  PluginConfig,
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
  ReadyWaitResult,
} from './types.ts';

export interface LspToolParams {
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
    | 'reload_project'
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

export async function executeQuery(
  manager: LspManager,
  cfg: PluginConfig,
  params: LspToolParams,
  fallbackWorkspace?: string,
): Promise<string> {
  if (fallbackWorkspace && !path.isAbsolute(fallbackWorkspace)) return 'Pass an absolute workspace path.';
  if (!fallbackWorkspace && (!params.file || !path.isAbsolute(params.file))) {
    return 'Cannot determine the workspace for this thread. Pass an absolute file or workspace path.';
  }
  const maxResults = Math.max(1, Math.min(200, params.max_results ?? 50));
  const absFile = params.file ? path.resolve(fallbackWorkspace ?? '', params.file) : undefined;
  if (absFile && !fs.existsSync(absFile)) return `File not found: ${absFile}`;
  if (!absFile && params.action !== 'workspace_symbols' && params.action !== 'wait_for_ready') {
    return `Action '${params.action}' requires a 'file' parameter.`;
  }

  const waitOnly = params.action === 'wait_for_ready' || params.action === 'reload_project';
  let release: (() => void) | undefined;
  try {
    if (params.action === 'reload_project') await manager.resetJdtlsProject(absFile!, fallbackWorkspace);
    const resolved = absFile ? await manager.getClientForFile(absFile, fallbackWorkspace) : null;
    if (absFile && !resolved) {
      const ext = path.extname(absFile) || '(no extension)';
      return `No installed LSP server matches '${ext}'. Run action='servers' to inspect available servers.`;
    }
    const client = resolved?.client ?? await manager.findActiveOrStartingClientForWorkspace(fallbackWorkspace);
    if (!client) {
      return "No active LSP server found for this workspace. Pass a 'file' inside the project to start its language server.";
    }
    release = client.acquireLease?.();
    const workspaceRoot = client.workspaceRoot;
    const timeout = waitOnly
      ? readBoundedNumber(params.timeout_ms, cfg.indexingWaitTimeoutMs, 0, 300000)
      : cfg.indexingWaitTimeoutMs;
    const ready = await client.waitForReady(timeout);
    if (waitOnly) return formatWaitForReadyResult(client.preset.id, workspaceRoot, ready);
    if (!ready.ready) return formatNotReadyForQuery(params.action, client.preset.id, ready);

    if (params.action === 'workspace_symbols') {
      const symbols = (await client.sendRequest<LspSymbolInformation[]>('workspace/symbol', {
        query: params.query ?? '',
      })) ?? [];
      return formatWorkspaceSymbols(symbols, workspaceRoot, maxResults);
    }

    if (!absFile || !resolved) return `Action '${params.action}' requires a 'file' parameter.`;
    const { languageId } = resolved;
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
      case 'definition':
      case 'type_definition':
      case 'implementation': {
        const method = params.action === 'type_definition' ? 'textDocument/typeDefinition' :
          params.action === 'implementation' ? 'textDocument/implementation' : 'textDocument/definition';
        const reqParams = { textDocument: { uri }, position };
        let res = await client.sendRequest<LspLocation | LspLocation[] | LspLocationLink[] | null>(method, reqParams);
        if (client.preset.id === 'jdtls') {
          res = await resolveJdtlsDefinitionResult(client, method, reqParams, res, workspaceRoot);
        }
        return formatLocations(res, workspaceRoot, maxResults, 'No ' + params.action.replace('_', ' ') + ' found.');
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
        const outcome = await handleWorkspaceEdit(edit, params.apply === true, workspaceRoot, (uri) =>
          client.getDocumentSnapshot?.(uri),
        );
        for (const file of outcome.modifiedFiles) {
          // Keep the server that produced the edit in sync, even in nested projects.
          const language = client.preset.languageIds[path.extname(file).toLowerCase()] ?? languageId;
          await client.syncDocument(file, language, true).catch(() => undefined);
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
  } catch (err) {
    if (!waitOnly && params.action !== 'diagnostics') throw err;
    const label = params.action === 'reload_project' ? 'project reload' : waitOnly ? 'readiness' : 'diagnostics';
    return `LSP ${label} failed: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    release?.();
  }
}
