import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { LspClient, type LspClientOptions } from './lsp-client.ts';
import {
  buildEnrichedPath,
  buildJdtlsDataDir,
  clearExecutableCache,
  findPresetForFile,
  findWorkspaceRoot,
  getMergedPresets,
  resolvePresetExecutable,
} from './servers.ts';
import type { Logger, PluginConfig, ReadyWaitResult, ServerPreset } from './types.ts';

export interface ManagedLspClient {
  readonly preset: ServerPreset;
  readonly workspaceRoot: string;
  readonly pid?: number;
  readonly isAlive: boolean;
  readonly idleMs: number;
  readonly lastUsedAt: number;
  readonly status: string;
  readonly isBusy: boolean;
  readonly isReady: boolean;
  readonly hasInFlightWork: boolean;
  readonly isEvictable: boolean;
  readonly hasActiveProgress?: boolean;
  readonly openDocumentCount: number;
  readonly totalDiagnosticCount: number;
  getProgressSummary(): string;
  waitForReady(timeoutMs: number): Promise<ReadyWaitResult>;
  touch(): void;
  acquireLease?(): () => void;
  start(): Promise<void>;
  shutdown(): Promise<void>;
  syncDocument: LspClient['syncDocument'];
  getDocumentSnapshot?: LspClient['getDocumentSnapshot'];
  getCachedDiagnostics: LspClient['getCachedDiagnostics'];
  getDiagnostics: LspClient['getDiagnostics'];
  sendRequest: LspClient['sendRequest'];
  sendNotification: LspClient['sendNotification'];
}

export type ReadyClientLookup =
  | {
      state: 'ready';
      client: ManagedLspClient;
      preset: ServerPreset;
      languageId: string;
      workspaceRoot: string;
    }
  | {
      state: 'unmatched' | 'starting' | 'initializing' | 'indexing' | 'error';
      serverId?: string;
      progress?: string;
    };

export type LspClientFactory = (opts: LspClientOptions) => ManagedLspClient;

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
  error?: string;
  extensions: string[];
}

export interface ServerPoolStats {
  serverId: string;
  limit: number;
  active: number;
  starting: number;
  stopping: number;
  occupied: number;
}

const RESTART_MESSAGE = 'LSP manager is restarting or has restarted. Please retry the request.';

export class LspManager {
  private generation = 0;
  private closed = false;
  private draining: Promise<void> | null = null;
  private clients = new Map<string, ManagedLspClient>();
  private starting = new Map<string, { client: ManagedLspClient; promise: Promise<ManagedLspClient> }>();
  private stoppingByServer = new Map<string, Set<Promise<void>>>();
  private admissionLocks = new Map<string, Promise<void>>();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private envPath: string;
  private readonly getConfig: () => PluginConfig;
  private readonly storagePath: string;
  private readonly logger: Logger;
  private readonly clientFactory: LspClientFactory;

  constructor(
    getConfig: () => PluginConfig,
    storagePath: string,
    logger: Logger,
    clientFactory: LspClientFactory = (opts) => new LspClient(opts),
  ) {
    this.getConfig = getConfig;
    this.storagePath = storagePath;
    this.logger = logger;
    this.clientFactory = clientFactory;
    this.envPath = buildEnrichedPath();
    this.startIdleReaper();
  }

  get unavailableReason(): string | null {
    if (this.closed) return 'This Alma LSP instance has shut down. Please retry in a new turn with the current plugin.';
    return this.draining ? RESTART_MESSAGE : null;
  }

  private assertCurrent(generation = this.generation): void {
    const reason = this.unavailableReason;
    if (reason || generation !== this.generation) throw new Error(reason ?? RESTART_MESSAGE);
  }

  private canEvict(client: ManagedLspClient, idleLimit: number): boolean {
    // Started alone is not ready, but must not reserve a slot forever.
    return client.isEvictable || (
      client.preset.id === 'jdtls' && client.status === 'Started' && client.idleMs >= idleLimit &&
      !client.hasActiveProgress && !client.hasInFlightWork
    );
  }

  private startIdleReaper(): void {
    this.idleTimer = setInterval(() => {
      const idleLimit = this.getConfig().idleTimeoutMs;
      for (const [key, client] of this.clients.entries()) {
        if (!client.isAlive || (client.idleMs >= idleLimit && this.canEvict(client, idleLimit))) {
          this.clients.delete(key);
          this.logger.info(`Reaping idle/dead LSP server: ${key}`);
          void this.trackStopping(client.preset.id, client.shutdown());
        }
      }
    }, 30_000);
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref();
    }
  }

  private getServerLimit(serverId: string): number | null {
    if (serverId !== 'jdtls') return null;
    const raw = Number(this.getConfig().jdtlsMaxInstances);
    if (!Number.isFinite(raw) || raw < 1) return 2;
    return Math.max(1, Math.min(16, Math.floor(raw)));
  }

  private trackStopping(serverId: string, promise: Promise<void>): Promise<void> {
    let set = this.stoppingByServer.get(serverId);
    if (!set) {
      set = new Set();
      this.stoppingByServer.set(serverId, set);
    }
    const tracked = promise
      .catch(() => undefined)
      .finally(() => {
        set!.delete(tracked);
        if (set!.size === 0) {
          this.stoppingByServer.delete(serverId);
        }
      });
    set.add(tracked);
    return tracked;
  }

  private async withServerAdmissionLock<T>(serverId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.admissionLocks.get(serverId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this.admissionLocks.set(serverId, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.admissionLocks.get(serverId) === tail) {
        this.admissionLocks.delete(serverId);
      }
    }
  }

  getServerPoolStats(serverId: string): ServerPoolStats | null {
    const limit = this.getServerLimit(serverId);
    if (limit === null) return null;

    let active = 0;
    for (const client of this.clients.values()) {
      if (client.preset.id === serverId && client.isAlive) active++;
    }
    let starting = 0;
    const prefix = `${serverId}::`;
    for (const key of this.starting.keys()) {
      if (key.startsWith(prefix)) starting++;
    }
    const stopping = this.stoppingByServer.get(serverId)?.size ?? 0;

    return {
      serverId,
      limit,
      active,
      starting,
      stopping,
      occupied: active + starting + stopping,
    };
  }

  getPresets(): ServerPreset[] {
    const cfg = this.getConfig();
    return getMergedPresets(cfg.servers, cfg);
  }

  detectAvailableServers(): AvailableServerInfo[] {
    const presets = this.getPresets();
    return presets.map((p) => {
      const resolved = resolvePresetExecutable(p, this.envPath);
      return {
        id: p.id,
        command: p.command,
        executable: resolved.executable,
        error: resolved.error,
        extensions: p.extensions,
      };
    });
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
        busy: client.isBusy || client.hasInFlightWork,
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
  ): Promise<{ client: ManagedLspClient; preset: ServerPreset; languageId: string; workspaceRoot: string } | null> {
    const generation = this.generation;
    this.assertCurrent(generation);
    const presets = this.getPresets();
    const matched = findPresetForFile(filePath, presets, this.envPath);
    if (!matched) return null;

    const workspaceRoot = findWorkspaceRoot(filePath, matched.preset.rootMarkers, fallbackWorkspace);
    const client = await this.getOrStartClient(matched.preset, matched.executable, workspaceRoot);
    this.assertCurrent(generation);
    return {
      client,
      preset: matched.preset,
      languageId: matched.languageId,
      workspaceRoot,
    };
  }

  getReadyClientForFile(
    filePath: string,
    fallbackWorkspace?: string,
    opts?: { startInBackground?: boolean; syncIfBusy?: boolean },
  ): ReadyClientLookup {
    const reason = this.unavailableReason;
    if (reason) return { state: 'error', progress: reason };
    const presets = this.getPresets();
    const matched = findPresetForFile(filePath, presets, this.envPath);
    if (!matched) return { state: 'unmatched' };

    const workspaceRoot = findWorkspaceRoot(filePath, matched.preset.rootMarkers, fallbackWorkspace);
    const resolvedRoot = path.resolve(workspaceRoot);
    const key = `${matched.preset.id}::${resolvedRoot}`;

    const existing = this.clients.get(key);
    if (existing && existing.isAlive) {
      if (existing.status === 'Error') {
        return {
          state: 'error',
          serverId: matched.preset.id,
          progress: existing.getProgressSummary(),
        };
      }
      if (existing.isReady) {
        existing.touch();
        return {
          state: 'ready',
          client: existing,
          preset: matched.preset,
          languageId: matched.languageId,
          workspaceRoot: resolvedRoot,
        };
      }
      if (opts?.syncIfBusy) {
        const release = existing.acquireLease?.();
        void existing.syncDocument(filePath, matched.languageId, true).finally(release).catch(() => undefined);
      }
      return {
        state: 'indexing',
        serverId: matched.preset.id,
        progress: existing.getProgressSummary(),
      };
    }

    if (this.starting.has(key)) {
      return { state: 'initializing', serverId: matched.preset.id };
    }

    if (opts?.startInBackground) {
      void this.getOrStartClient(matched.preset, matched.executable, resolvedRoot).catch((err) => {
        this.logger.debug(
          `Background LSP warmup failed for ${matched.preset.id} (${resolvedRoot}):`,
          err instanceof Error ? err.message : String(err),
        );
      });
    }
    return { state: 'starting', serverId: matched.preset.id };
  }

  private matchWorkspace(workspaceRoot: string | undefined, includeStarting: boolean) {
    const resolved = workspaceRoot ? path.resolve(workspaceRoot) : null;
    let best: { client: ManagedLspClient; promise?: Promise<ManagedLspClient> } | null = null;
    const matches = (root: string) => {
      if (!resolved) return !best;
      if (best && root.length <= best.client.workspaceRoot.length) return false;
      return resolved === root || resolved.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
    };
    for (const client of this.clients.values()) {
      if (client.isAlive && matches(client.workspaceRoot)) best = { client };
    }
    if (includeStarting) {
      for (const entry of this.starting.values()) {
        if (matches(entry.client.workspaceRoot)) best = entry;
      }
    }
    return best;
  }

  findActiveClientForWorkspace(workspaceRoot?: string): ManagedLspClient | null {
    return this.matchWorkspace(workspaceRoot, false)?.client ?? null;
  }

  async findActiveOrStartingClientForWorkspace(workspaceRoot?: string): Promise<ManagedLspClient | null> {
    const generation = this.generation;
    this.assertCurrent(generation);
    const match = this.matchWorkspace(workspaceRoot, true);
    if (!match?.promise) return match?.client ?? null;
    const client = await match.promise;
    this.assertCurrent(generation);
    return client;
  }

  private pruneDeadClients(serverId: string): void {
    for (const [key, client] of this.clients.entries()) {
      if (client.preset.id === serverId && !client.isAlive) {
        this.clients.delete(key);
        void this.trackStopping(serverId, client.shutdown());
      }
    }
  }

  private describeBusyPool(serverId: string, stats: ServerPoolStats): string {
    const parts: string[] = [];
    for (const client of this.clients.values()) {
      if (client.preset.id === serverId && client.isAlive) {
        const state = client.hasInFlightWork ? 'handling request' : client.getProgressSummary() || client.status;
        parts.push(`${path.basename(client.workspaceRoot)} (${state})`);
      }
    }
    if (stats.starting > 0) parts.push(`${stats.starting} starting`);
    if (stats.stopping > 0) parts.push(`${stats.stopping} stopping`);
    return parts.join(', ');
  }

  private createStartPromise(
    key: string,
    preset: ServerPreset,
    executable: string,
    workspaceRoot: string,
  ): Promise<ManagedLspClient> {
    const generation = this.generation;
    const config = this.getConfig();
    const extraArgs = preset.buildArgs
      ? preset.buildArgs({
          workspaceRoot,
          storagePath: this.storagePath,
          baseArgs: preset.args,
          config,
        })
      : [];
    const args = [...preset.args, ...extraArgs];

    const client = this.clientFactory({
      preset,
      executable,
      args,
      workspaceRoot,
      envPath: this.envPath,
      logger: this.logger,
      requestTimeoutMs: config.requestTimeoutMs,
      initTimeoutMs: config.initTimeoutMs,
    });

    // Publish the handle before start() so shutdown can interrupt initialization immediately.
    const promise = Promise.resolve().then(async () => {
      this.assertCurrent(generation);
      try {
        await client.start();
      } catch (err) {
        // A drain owns all old clients, including cleanup of interrupted starts.
        this.assertCurrent(generation);
        this.starting.delete(key);
        await this.trackStopping(preset.id, client.shutdown());
        throw err;
      }
      this.assertCurrent(generation);
      this.starting.delete(key);
      this.clients.set(key, client);
      return client;
    });

    this.starting.set(key, { client, promise });
    return promise;
  }

  private async getOrStartClient(
    preset: ServerPreset,
    executable: string,
    workspaceRoot: string,
  ): Promise<ManagedLspClient> {
    const resolvedRoot = path.resolve(workspaceRoot);
    const key = `${preset.id}::${resolvedRoot}`;

    const existing = this.clients.get(key);
    if (existing && existing.isAlive) {
      existing.touch();
      return existing;
    }

    const inflight = this.starting.get(key);
    if (inflight) return inflight.promise;

    const limit = this.getServerLimit(preset.id);
    if (limit === null) {
      if (existing && !existing.isAlive) {
        this.clients.delete(key);
        void this.trackStopping(preset.id, existing.shutdown());
      }
      return this.createStartPromise(key, preset, executable, resolvedRoot);
    }

    // Serialize admission & eviction for capacity-limited servers (e.g. jdtls) so concurrent calls never overshoot.
    // Wrap the returned promise in an object so async lock resolution does NOT await client.start() while holding the lock.
    const generation = this.generation;
    const handle = await this.withServerAdmissionLock(preset.id, async () => {
      this.assertCurrent(generation);
      const rechecked = this.clients.get(key);
      if (rechecked && rechecked.isAlive) {
        rechecked.touch();
        return { promise: Promise.resolve(rechecked) };
      }
      const recheckedStart = this.starting.get(key);
      if (recheckedStart) return { promise: recheckedStart.promise };

      this.pruneDeadClients(preset.id);

      while (true) {
        const stats = this.getServerPoolStats(preset.id)!;
        if (stats.occupied < stats.limit) {
          break;
        }

        // If any instance is already shutting down, wait for one to finish exiting before deciding to evict or reject.
        const stoppingSet = this.stoppingByServer.get(preset.id);
        if (stoppingSet && stoppingSet.size > 0) {
          await Promise.race(Array.from(stoppingSet));
          this.assertCurrent(generation);
          this.pruneDeadClients(preset.id);
          continue;
        }

        // Find least-recently-used idle (evictable) instance.
        const evictable: Array<{ key: string; client: ManagedLspClient }> = [];
        const idleLimit = this.getConfig().idleTimeoutMs;
        for (const [k, c] of this.clients.entries()) {
          if (c.preset.id === preset.id && this.canEvict(c, idleLimit)) {
            evictable.push({ key: k, client: c });
          }
        }

        if (evictable.length === 0) {
          const detail = this.describeBusyPool(preset.id, stats);
          throw new Error(
            `LSP ${preset.id} concurrency limit reached (${stats.occupied}/${stats.limit} busy${detail ? `: ${detail}` : ''}). All ${preset.id} instances are currently starting, indexing, or handling requests; please retry shortly or increase jdtlsMaxInstances in plugin settings.`,
          );
        }

        evictable.sort((a, b) => a.client.lastUsedAt - b.client.lastUsedAt);
        const victim = evictable[0];
        this.logger.info(
          `Evicting least-recently-used idle ${preset.id} instance (${victim.client.workspaceRoot}) to stay within limit (${stats.limit})`,
        );
        // Move from clients -> stopping before awaiting shutdown so slot stays counted until exit completes.
        const stopDone = this.trackStopping(preset.id, victim.client.shutdown());
        this.clients.delete(victim.key);
        await stopDone;
        this.assertCurrent(generation);
      }

      return { promise: this.createStartPromise(key, preset, executable, resolvedRoot) };
    });

    return handle.promise;
  }

  /**
   * Stop the jdtls instance for a file's project and delete its cache, so the next start imports from scratch.
   * java/projectConfigurationUpdate is not enough: jdtls skips the Gradle sync when no build file changed,
   * so a republished SNAPSHOT keeps resolving to the old JAR while the update still reports OK.
   */
  async resetJdtlsProject(filePath: string, fallbackWorkspace?: string): Promise<void> {
    const generation = this.generation;
    this.assertCurrent(generation);
    const matched = findPresetForFile(filePath, this.getPresets(), this.envPath);
    if (matched?.preset.id !== 'jdtls') throw new Error('reload_project only supports Java files handled by jdtls.');
    if (matched.preset.args.includes('-data')) {
      throw new Error('servers.jdtls.args sets a custom -data directory; clear it yourself, then use restart.');
    }
    const root = path.resolve(findWorkspaceRoot(filePath, matched.preset.rootMarkers, fallbackWorkspace));
    const key = `jdtls::${root}`;

    // New starts need this lock, so none can open the cache while it is being deleted.
    await this.withServerAdmissionLock('jdtls', async () => {
      this.assertCurrent(generation);
      await this.starting.get(key)?.promise.catch(() => undefined);
      this.assertCurrent(generation);
      const client = this.clients.get(key);
      if (client) {
        this.clients.delete(key);
        void this.trackStopping('jdtls', client.shutdown());
      }
      // Also covers an instance that was already being reaped or evicted.
      await Promise.all(this.stoppingByServer.get('jdtls') ?? []);
      this.assertCurrent(generation);
      await fs.rm(buildJdtlsDataDir(this.storagePath, root), { recursive: true, force: true });
      this.assertCurrent(generation);
    });
  }

  async restartAll(): Promise<number> {
    this.assertCurrent();
    clearExecutableCache();
    this.envPath = buildEnrichedPath();
    const count = this.clients.size;
    await this.shutdownAll(false);
    return count;
  }

  shutdownAll(stopReaper = true): Promise<void> {
    if (stopReaper) {
      this.closed = true;
      if (this.idleTimer) clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.draining) return this.draining;

    this.generation++;
    const pending = Array.from(this.starting.values());
    const clients = [...this.clients.values(), ...pending.map((entry) => entry.client)];
    this.clients.clear();
    this.starting.clear();

    for (const client of clients) {
      this.trackStopping(client.preset.id, client.shutdown());
    }
    const stops = Array.from(this.stoppingByServer.values()).flatMap((set) => [...set]);
    this.draining = Promise.allSettled([...stops, ...pending.map((entry) => entry.promise)]).then(() => {
      this.draining = null;
    });
    return this.draining;
  }
}
