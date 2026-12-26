import * as path from 'node:path';
import { LspClient } from './lsp-client.ts';
import {
  buildEnrichedPath,
  clearExecutableCache,
  findPresetForFile,
  findWorkspaceRoot,
  getMergedPresets,
  resolveExecutable,
} from './servers.ts';
import type { Logger, PluginConfig, ServerPreset } from './types.ts';

export interface ActiveServerInfo {
  key: string;
  serverId: string;
  workspaceRoot: string;
  pid?: number;
  alive: boolean;
  status: string;
  busy: boolean;
  progress: string;
  openDocuments: number;
  diagnostics: number;
  idleSeconds: number;
}

export interface AvailableServerInfo {
  id: string;
  command: string;
  executable: string | null;
  extensions: string[];
}

export class LspManager {
  private clients = new Map<string, LspClient>();
  private starting = new Map<string, Promise<LspClient>>();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private envPath: string;

  private readonly getConfig: () => PluginConfig;
  private readonly storagePath: string;
  private readonly logger: Logger;

  constructor(
    getConfig: () => PluginConfig,
    storagePath: string,
    logger: Logger,
  ) {
    this.getConfig = getConfig;
    this.storagePath = storagePath;
    this.logger = logger;
    this.envPath = buildEnrichedPath();
    this.startIdleReaper();
  }

  private startIdleReaper(): void {
    this.idleTimer = setInterval(() => {
      const idleLimit = this.getConfig().idleTimeoutMs;
      for (const [key, client] of this.clients.entries()) {
        if (!client.isAlive || (!client.isBusy && client.idleMs >= idleLimit)) {
          this.clients.delete(key);
          this.logger.info(`Reaping idle/dead LSP server: ${key}`);
          void client.shutdown();
        }
      }
    }, 30_000);
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref();
    }
  }

  getPresets(): ServerPreset[] {
    return getMergedPresets(this.getConfig().servers);
  }

  detectAvailableServers(): AvailableServerInfo[] {
    const presets = this.getPresets();
    return presets.map((p) => ({
      id: p.id,
      command: p.command,
      executable: resolveExecutable(p.command, this.envPath),
      extensions: p.extensions,
    }));
  }

  getActiveServers(): ActiveServerInfo[] {
    const out: ActiveServerInfo[] = [];
    for (const [key, client] of this.clients.entries()) {
      out.push({
        key,
        serverId: client.preset.id,
        workspaceRoot: client.workspaceRoot,
        pid: client.pid,
        alive: client.isAlive,
        status: client.status,
        busy: client.isBusy,
        progress: client.getProgressSummary(),
        openDocuments: client.openDocumentCount,
        diagnostics: client.totalDiagnosticCount,
        idleSeconds: Math.round(client.idleMs / 1000),
      });
    }
    return out;
  }

  async getClientForFile(
    filePath: string,
    fallbackWorkspace?: string,
  ): Promise<{ client: LspClient; preset: ServerPreset; languageId: string; workspaceRoot: string } | null> {
    const presets = this.getPresets();
    const matched = findPresetForFile(filePath, presets, this.envPath);
    if (!matched) return null;

    const workspaceRoot = findWorkspaceRoot(filePath, matched.preset.rootMarkers, fallbackWorkspace);
    const client = await this.getOrStartClient(matched.preset, matched.executable, workspaceRoot);
    return {
      client,
      preset: matched.preset,
      languageId: matched.languageId,
      workspaceRoot,
    };
  }

  findActiveClientForWorkspace(workspaceRoot?: string): LspClient | null {
    const resolved = workspaceRoot ? path.resolve(workspaceRoot) : null;
    for (const client of this.clients.values()) {
      if (!client.isAlive) continue;
      if (!resolved || client.workspaceRoot === resolved || resolved.startsWith(client.workspaceRoot + path.sep)) {
        return client;
      }
    }
    // Fallback to first alive client if workspaceRoot wasn't specified
    if (!resolved) {
      for (const client of this.clients.values()) {
        if (client.isAlive) return client;
      }
    }
    return null;
  }

  private async getOrStartClient(
    preset: ServerPreset,
    executable: string,
    workspaceRoot: string,
  ): Promise<LspClient> {
    const key = `${preset.id}::${path.resolve(workspaceRoot)}`;
    const existing = this.clients.get(key);
    if (existing && existing.isAlive) {
      existing.touch();
      return existing;
    }
    if (existing && !existing.isAlive) {
      this.clients.delete(key);
    }

    const inflight = this.starting.get(key);
    if (inflight) return inflight;

    const startPromise = (async () => {
      const extraArgs = preset.buildArgs
        ? preset.buildArgs({ workspaceRoot, storagePath: this.storagePath })
        : [];
      const args = [...preset.args, ...extraArgs];

      const client = new LspClient({
        preset,
        executable,
        args,
        workspaceRoot,
        envPath: this.envPath,
        logger: this.logger,
        requestTimeoutMs: this.getConfig().requestTimeoutMs,
      });

      try {
        await client.start();
        this.clients.set(key, client);
        return client;
      } catch (err) {
        await client.shutdown().catch(() => undefined);
        throw err;
      } finally {
        this.starting.delete(key);
      }
    })();

    this.starting.set(key, startPromise);
    return startPromise;
  }

  async restartAll(): Promise<number> {
    clearExecutableCache();
    this.envPath = buildEnrichedPath();
    const count = this.clients.size;
    await this.shutdownAll(false);
    return count;
  }

  async shutdownAll(stopReaper = true): Promise<void> {
    if (stopReaper && this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }

    const active = Array.from(this.clients.values());
    this.clients.clear();

    // Also wait briefly for any starting clients to settle and shut them down
    const pendingStarts = Array.from(this.starting.values());
    this.starting.clear();

    await Promise.allSettled([
      ...active.map((c) => c.shutdown()),
      ...pendingStarts.map((p) => p.then((c) => c.shutdown()).catch(() => undefined)),
    ]);
  }
}
