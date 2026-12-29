import * as fs from 'node:fs';
import * as path from 'node:path';
import { readConfig } from './config.ts';
import { filterDiagnostics, formatDiagnostics } from './format.ts';
import { LspManager } from './manager.ts';
import { executeQuery, type LspToolParams } from './query.ts';
import type { Logger } from './types.ts';

const SYSTEM_PROMPT_HINT =
  'LSP code intelligence is available via `plugin--alma-lsp--lsp` (diagnostics, definition, references, hover, symbols, call hierarchy, rename, code_actions, wait_for_ready, reload_project). Prefer it over grep when navigating definitions, references, types, or checking compiler diagnostics.';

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
  const getConfig = () => readConfig(context.settings);
  const manager = new LspManager(getConfig, storagePath, logger);

  // Alma's plugin context.workspace.rootPath is undefined and tool execute ctx has empty threadId,
  // so we track per-thread workspace paths from chat.system.transform and inject them via tool.willExecute.
  const threadWorkspaces = new Map<string, string>();

  const resolveThreadWorkspace = (ctx?: any): string | undefined => {
    const root = ctx?.workspacePath || ctx?.workingDirectory || ctx?.cwd || threadWorkspaces.get(ctx?.threadId);
    return typeof root === 'string' && path.isAbsolute(root) ? root : undefined;
  };

  const lspTool = context.tools.register('lsp', {
    description:
      'Code intelligence via Language Server Protocol (LSP). Supports diagnostics, definition, type_definition, implementation, references, hover, document_symbols, workspace_symbols, incoming_calls, outgoing_calls, rename (dry-run by default), code_actions, wait_for_ready, reload_project, status/servers, and restart. For Java, use reload_project with a .java file after build files or SNAPSHOT dependencies change: restart keeps the cached classpath. Semantic queries wait briefly while a server is importing/indexing instead of returning false empty results. Line and column are 1-based.',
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
            'reload_project',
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
          description: 'Absolute workspace root; required for relative paths if the thread workspace is unknown.',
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
          description: 'For wait_for_ready and reload_project: bounded max wait time in ms (0-300000; defaults to indexingWaitTimeoutMs).',
        },
      },
      required: ['action'],
    },
    outputSafetyMode: 'compact',
    execute: async (params: LspToolParams, ctx?: any) => {
      const reason = manager.unavailableReason;
      if (reason) return reason;
      const cfg = getConfig();
      if (!cfg.enabled) {
        return 'Alma LSP plugin is disabled in settings.';
      }

      const fallbackWorkspace = params.workspace || resolveThreadWorkspace(ctx);

      if (params.action === 'status' || params.action === 'servers') {
        return formatStatusReport(manager);
      }

      if (params.action === 'restart') {
        const count = await manager.restartAll();
        return `Restarted LSP manager (shut down ${count} active server(s); servers will start lazily on next use).`;
      }

      return executeQuery(manager, cfg, params, fallbackWorkspace);
    },
  });

  // Inject current thread's workspace into lsp tool calls when `workspace` is omitted
  const willExecuteHook = context.events.on('tool.willExecute', async (input: any, output: any) => {
    try {
      if (!input || !LSP_TOOL_NAMES.has(input.tool)) return;
      const args = output.args ?? input.args;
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

      if (!baseDir && !path.isAbsolute(rawPath)) return;
      const absPath = path.resolve(baseDir ?? '', rawPath);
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

      const release = lookup.client.acquireLease?.();
      const diags = await lookup.client.getDiagnostics(absPath, lookup.languageId, {
        waitForUpdate: true,
        debounceMs: cfg.autoDiagnosticsDebounceMs,
        timeoutMs: cfg.autoDiagnosticsTimeoutMs,
        notifySave: true,
      }).finally(release);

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
    if (typeof input?.threadId === 'string' && input.threadId) {
      if (extractedWs) threadWorkspaces.set(input.threadId, extractedWs);
      else threadWorkspaces.delete(input.threadId);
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

  let disposal: Promise<void> | undefined;
  return {
    dispose() {
      if (disposal) return disposal;
      disposal = manager.shutdownAll().then(() => logger.info('Alma LSP plugin disposed'));
      lspTool.dispose();
      willExecuteHook.dispose();
      didExecuteHook.dispose();
      systemTransformHook.dispose();
      willQuitHook.dispose();
      statusCmd.dispose();
      restartCmd.dispose();
      return disposal;
    },
  };
}
