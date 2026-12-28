import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DiagnosticWaiter } from './diagnostics.ts';
import type { Logger, LspDiagnostic, ReadyWaitResult, ServerPreset } from './types.ts';

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_OPEN_DOCS = 128;

interface OpenDocState {
  version: number;
  content: string;
  diagnostics?: LspDiagnostic[];
  latestPull?: symbol;
}

interface ProgressEntry {
  title?: string;
  message?: string;
  percentage?: number;
  updatedAt: number;
}

interface ReadyWaiter {
  startedAt: number;
  resolve: (result: ReadyWaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface LspClientOptions {
  preset: ServerPreset;
  executable: string;
  args: string[];
  workspaceRoot: string;
  envPath: string;
  logger: Logger;
  requestTimeoutMs: number;
  initTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  exitTimeoutMs?: number;
  sigtermTimeoutMs?: number;
}

export class LspClient {
  readonly preset: ServerPreset;
  readonly workspaceRoot: string;
  readonly workspaceUri: string;
  private readonly executable: string;
  private readonly args: string[];
  private readonly envPath: string;
  private readonly logger: Logger;
  private readonly requestTimeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly exitTimeoutMs: number;
  private readonly sigtermTimeoutMs: number;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private readBuffer: Buffer = Buffer.alloc(0);
  private initialized = false;
  private disposed = false;
  private shutdownPromise: Promise<void> | null = null;
  private serverCapabilities: Record<string, unknown> = {};
  private openDocs = new Map<string, OpenDocState>();
  private nextDocumentVersion = 1;
  private documentSyncs = new Map<string, Promise<unknown>>();
  private diagWaiters = new Set<DiagnosticWaiter>();
  private readyWaiters = new Set<ReadyWaiter>();
  private lastActivity = Date.now();
  private leases = 0;
  private serverStatus = 'initializing';
  private serverStatusMessage = '';
  private lastExitError = '';
  private activeProgress = new Map<string, ProgressEntry>();

  constructor(opts: LspClientOptions) {
    this.preset = opts.preset;
    this.executable = opts.executable;
    this.args = opts.args;
    this.workspaceRoot = path.resolve(opts.workspaceRoot);
    this.workspaceUri = pathToFileURL(this.workspaceRoot).toString();
    this.envPath = opts.envPath;
    this.logger = opts.logger;
    this.requestTimeoutMs = opts.requestTimeoutMs;
    this.initTimeoutMs = opts.initTimeoutMs ?? 60000;
    // 2.2s including the final 300ms SIGKILL wait, within Alma's 3s quit budget.
    this.shutdownTimeoutMs = opts.shutdownTimeoutMs ?? 1000;
    this.exitTimeoutMs = opts.exitTimeoutMs ?? 500;
    this.sigtermTimeoutMs = opts.sigtermTimeoutMs ?? 400;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get isAlive(): boolean {
    return !this.disposed && this.proc !== null && !hasExited(this.proc) && !this.proc.killed;
  }

  get idleMs(): number {
    return Date.now() - this.lastActivity;
  }

  get lastUsedAt(): number {
    return this.lastActivity;
  }

  acquireLease(): () => void {
    this.leases++;
    this.touch();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.leases--;
      this.touch();
    };
  }

  get hasInFlightWork(): boolean {
    return this.leases > 0 || this.pending.size > 0 || this.diagWaiters.size > 0 || this.readyWaiters.size > 0;
  }

  get isEvictable(): boolean {
    return this.isAlive && !this.isBusy && !this.hasInFlightWork;
  }

  get openDocumentCount(): number {
    return this.openDocs.size;
  }

  get totalDiagnosticCount(): number {
    let total = 0;
    for (const doc of this.openDocs.values()) {
      total += doc.diagnostics?.length ?? 0;
    }
    return total;
  }

  get capabilities(): Record<string, unknown> {
    return this.serverCapabilities;
  }

  get status(): string {
    return this.serverStatus;
  }

  get statusMessage(): string {
    return this.serverStatusMessage;
  }

  get hasActiveProgress(): boolean {
    return this.activeProgress.size > 0;
  }

  get isBusy(): boolean {
    if (this.hasActiveProgress) return true;
    if (this.preset.id === 'jdtls') {
      // jdtls can report Started (Ready) before starting another import phase.
      return this.serverStatus !== 'ServiceReady' && this.serverStatus !== 'Error';
    }
    return this.serverStatus === 'Starting' || this.serverStatus === 'initializing';
  }

  get isReady(): boolean {
    return this.initialized && this.isAlive && !this.isBusy && this.serverStatus !== 'Error';
  }

  waitForReady(timeoutMs: number): Promise<ReadyWaitResult> {
    this.touch();
    if (!this.isAlive) {
      return Promise.resolve({
        ready: false,
        state: 'exited',
        elapsedMs: 0,
        status: this.serverStatus,
        progress: this.getProgressSummary(),
        error: this.lastExitError || `LSP ${this.preset.id} is not running`,
      });
    }
    if (this.serverStatus === 'Error') {
      return Promise.resolve({
        ready: false,
        state: 'error',
        elapsedMs: 0,
        status: this.serverStatus,
        progress: this.getProgressSummary(),
        error: this.serverStatusMessage || `LSP ${this.preset.id} reported an error status`,
      });
    }
    if (this.isReady) {
      return Promise.resolve({
        ready: true,
        state: 'ready',
        elapsedMs: 0,
        status: this.serverStatus,
        progress: this.getProgressSummary(),
      });
    }
    const boundedTimeout = Math.max(0, Math.floor(timeoutMs));
    if (boundedTimeout === 0) {
      return Promise.resolve({
        ready: false,
        state: 'timeout',
        elapsedMs: 0,
        status: this.serverStatus,
        progress: this.getProgressSummary(),
      });
    }

    const startedAt = Date.now();
    return new Promise<ReadyWaitResult>((resolve) => {
      const waiter: ReadyWaiter = {
        startedAt,
        resolve,
        timer: setTimeout(() => {
          this.readyWaiters.delete(waiter);
          resolve({
            ready: false,
            state: 'timeout',
            elapsedMs: Date.now() - startedAt,
            status: this.serverStatus,
            progress: this.getProgressSummary(),
          });
        }, boundedTimeout),
      };
      this.readyWaiters.add(waiter);
    });
  }

  private notifyReadyWaiters(): void {
    if (this.readyWaiters.size === 0) return;

    let terminalState: ReadyWaitResult['state'] | null = null;
    let error: string | undefined;

    if (!this.isAlive) {
      terminalState = 'exited';
      error = this.lastExitError || `LSP ${this.preset.id} exited`;
    } else if (this.serverStatus === 'Error') {
      terminalState = 'error';
      error = this.serverStatusMessage || `LSP ${this.preset.id} reported an error status`;
    } else if (this.isReady) {
      terminalState = 'ready';
    }

    if (!terminalState) return;

    const now = Date.now();
    const progress = this.getProgressSummary();
    for (const waiter of Array.from(this.readyWaiters)) {
      this.readyWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve({
        ready: terminalState === 'ready',
        state: terminalState,
        elapsedMs: now - waiter.startedAt,
        status: this.serverStatus,
        progress,
        error,
      });
    }
  }

  getProgressSummary(): string {
    const parts: string[] = [];
    if (this.serverStatus) {
      parts.push(
        this.serverStatusMessage
          ? `${this.serverStatus} (${this.serverStatusMessage})`
          : this.serverStatus,
      );
    }
    if (this.preset.id === 'jdtls' && this.serverStatus === 'Started') {
      parts.push('waiting for ServiceReady');
    }
    for (const entry of this.activeProgress.values()) {
      const label = [entry.title, entry.message].filter(Boolean).join(': ');
      const pct = entry.percentage !== undefined ? ` (${entry.percentage}%)` : '';
      if (label) parts.push(`${label}${pct}`);
    }
    return parts.join(' | ');
  }

  touch(): void {
    this.lastActivity = Date.now();
  }

  async start(): Promise<void> {
    if (this.initialized && this.isAlive) return;

    this.logger.info(`Starting LSP ${this.preset.id}`);

    const processError = (err: NodeJS.ErrnoException) => {
      const code = err.code && /^E[A-Z0-9_]{1,24}$/.test(err.code) ? ` (${err.code})` : '';
      return new Error(`LSP ${this.preset.id} process error${code}`);
    };
    let proc: ChildProcessWithoutNullStreams;
    try {
      proc = spawn(this.executable, this.args, {
        cwd: this.workspaceRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        env: { ...process.env, PATH: this.envPath },
      });
    } catch (err) {
      throw processError(err as NodeJS.ErrnoException);
    }
    this.proc = proc;

    proc.stdout.on('data', (chunk: Buffer) => {
      this.handleStdout(chunk);
    });

    // Launcher tracebacks may contain credentials. Recognize known failures across chunks, never echo stderr.
    let stderrTail = '';
    let startupHint = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      if (this.initialized || startupHint || this.preset.id !== 'jdtls') return;
      const text = stderrTail + chunk.toString('utf8');
      if (/jdtls requires (?:at least )?Java 21\b/i.test(text)) {
        startupHint = 'jdtls requires Java 21 or newer; set jdtlsJavaHome to a compatible JDK.';
      }
      stderrTail = text.slice(-64);
    });

    const onError = (err: Error) => {
      const error = processError(err);
      this.lastExitError = error.message;
      this.logger.error(error.message);
      this.rejectAllPending(error);
      this.notifyReadyWaiters();
    };
    proc.on('error', onError);
    proc.stdin.on('error', onError);

    proc.on('exit', (code, signal) => {
      this.logger.info(`[${this.preset.id}] exited (code=${code}, signal=${signal})`);
      this.initialized = false;
      this.lastExitError = `LSP ${this.preset.id} exited (code=${code}, signal=${signal})`;
      this.rejectAllPending(new Error(this.lastExitError));
      this.flushAllDiagWaiters();
      this.notifyReadyWaiters();
    });

    const initParams = {
      processId: process.pid,
      clientInfo: { name: 'alma-lsp', version: '1.0.0' },
      rootPath: this.workspaceRoot,
      rootUri: this.workspaceUri,
      workspaceFolders: [
        {
          uri: this.workspaceUri,
          name: path.basename(this.workspaceRoot),
        },
      ],
      initializationOptions: this.preset.initializationOptions ?? {},
      capabilities: {
        workspace: {
          configuration: true,
          workspaceFolders: true,
          applyEdit: true,
          workspaceEdit: {
            documentChanges: true,
          },
          symbol: {
            dynamicRegistration: false,
          },
        },
        textDocument: {
          synchronization: {
            dynamicRegistration: false,
            willSave: false,
            willSaveWaitUntil: false,
            didSave: true,
          },
          hover: {
            dynamicRegistration: false,
            contentFormat: ['markdown', 'plaintext'],
          },
          definition: {
            dynamicRegistration: false,
            linkSupport: true,
          },
          typeDefinition: {
            dynamicRegistration: false,
            linkSupport: true,
          },
          implementation: {
            dynamicRegistration: false,
            linkSupport: true,
          },
          references: {
            dynamicRegistration: false,
          },
          documentSymbol: {
            dynamicRegistration: false,
            hierarchicalDocumentSymbolSupport: true,
          },
          codeAction: {
            dynamicRegistration: false,
            codeActionLiteralSupport: {
              codeActionKind: {
                valueSet: [
                  '',
                  'quickfix',
                  'refactor',
                  'refactor.extract',
                  'refactor.inline',
                  'refactor.rewrite',
                  'source',
                  'source.organizeImports',
                ],
              },
            },
          },
          rename: {
            dynamicRegistration: false,
            prepareSupport: false,
          },
          callHierarchy: {
            dynamicRegistration: false,
          },
          publishDiagnostics: {
            versionSupport: true,
            relatedInformation: true,
          },
          diagnostic: {
            dynamicRegistration: false,
          },
        },
        window: {
          workDoneProgress: true,
        },
      },
    };

    const initTimeout = Math.max(1, this.initTimeoutMs);
    let result: { capabilities?: Record<string, unknown> };
    try {
      result = (await this.sendRequest('initialize', initParams, initTimeout)) as {
        capabilities?: Record<string, unknown>;
      };
    } catch (err) {
      await this.shutdown();
      if (startupHint) throw new Error(startupHint);
      throw err;
    }
    stderrTail = '';
    this.serverCapabilities = result?.capabilities ?? {};
    this.sendNotification('initialized', {});

    if (this.preset.settings && Object.keys(this.preset.settings).length > 0) {
      this.sendNotification('workspace/didChangeConfiguration', {
        settings: this.preset.settings,
      });
    }

    this.initialized = true;
    if (this.serverStatus === 'initializing') {
      this.serverStatus = this.preset.id === 'jdtls' ? 'Starting' : 'ready';
    }
    this.touch();
    this.notifyReadyWaiters();
  }

  private handleStdout(chunk: Buffer): void {
    this.readBuffer = Buffer.concat([this.readBuffer, chunk]);

    while (true) {
      const headerEnd = this.readBuffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;

      const headerStr = this.readBuffer.subarray(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!match) {
        // Skip malformed header chunk
        this.readBuffer = this.readBuffer.subarray(headerEnd + 4);
        continue;
      }

      const contentLength = Number.parseInt(match[1], 10);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + contentLength;
      if (this.readBuffer.length < bodyEnd) return;

      const bodyStr = this.readBuffer.subarray(bodyStart, bodyEnd).toString('utf8');
      this.readBuffer = this.readBuffer.subarray(bodyEnd);

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(bodyStr);
      } catch (err) {
        this.logger.warn(`[${this.preset.id}] failed to parse JSON-RPC message:`, err);
        continue;
      }

      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    // Response to our request
    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);

      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: number; message?: string };
        const code = Number.isSafeInteger(errObj.code) ? errObj.code : '?';
        const detail = pending.method === 'initialize' ? '' : `: ${errObj.message ?? 'unknown'}`;
        pending.reject(new Error(`LSP ${pending.method} error (${code})${detail}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-to-client request (MUST reply so server doesn't hang)
    if (hasId && hasMethod) {
      this.handleServerRequest(msg.id as number | string, msg.method as string, msg.params);
      return;
    }

    // Server notification
    if (hasMethod) {
      this.handleServerNotification(msg.method as string, msg.params);
    }
  }

  private handleServerRequest(id: number | string, method: string, params: unknown): void {
    switch (method) {
      case 'workspace/configuration': {
        const items = (params as { items?: Array<{ section?: string }> })?.items ?? [];
        const settings = this.preset.settings ?? {};
        const result = items.map((item) => {
          if (!item.section) return settings;
          const parts = item.section.split('.');
          let cur: unknown = settings;
          for (const part of parts) {
            if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) {
              cur = (cur as Record<string, unknown>)[part];
            } else {
              cur = {};
              break;
            }
          }
          return cur ?? {};
        });
        this.sendResponse(id, result);
        return;
      }
      case 'window/workDoneProgress/create':
      case 'client/registerCapability':
      case 'client/unregisterCapability': {
        this.sendResponse(id, null);
        return;
      }
      case 'workspace/workspaceFolders': {
        this.sendResponse(id, [
          { uri: this.workspaceUri, name: path.basename(this.workspaceRoot) },
        ]);
        return;
      }
      case 'workspace/applyEdit': {
        this.sendResponse(id, { applied: false, failureReason: 'Server-initiated edits are not auto-applied' });
        return;
      }
      default: {
        this.sendErrorResponse(id, -32601, `Method not supported: ${method}`);
      }
    }
  }

  private handleServerNotification(method: string, params: unknown): void {
    if (method === 'textDocument/publishDiagnostics' && params && typeof params === 'object') {
      const p = params as { uri?: string; version?: number; diagnostics?: LspDiagnostic[] };
      if (typeof p.uri !== 'string' || !Array.isArray(p.diagnostics)) return;
      const uri = normalizeUri(p.uri);
      const doc = this.openDocs.get(uri);
      if (!doc) return;
      const stale = p.version !== undefined && p.version !== doc.version;
      if (!stale) doc.diagnostics = p.diagnostics;
      for (const waiter of this.diagWaiters) {
        if (waiter.uri !== uri || waiter.version !== doc.version) continue;
        if (stale) {
          waiter.failure = new Error(`Stale diagnostics for ${uri}: expected version ${doc.version}, got ${p.version}`);
        } else {
          waiter.publish(p.diagnostics);
        }
      }
      return;
    }

    if (method === '$/progress' && params && typeof params === 'object') {
      const p = params as {
        token?: string | number;
        value?: { kind?: string; title?: string; message?: string; percentage?: number };
      };
      if (p.token === undefined || !p.value) return;
      const key = `lsp:${String(p.token)}`;
      const { kind, title, message, percentage } = p.value;
      this.touch();
      if (kind === 'begin') {
        this.activeProgress.set(key, { title, message, percentage, updatedAt: Date.now() });
      } else if (kind === 'report') {
        const prev = this.activeProgress.get(key);
        this.activeProgress.set(key, {
          title: title ?? prev?.title,
          message: message ?? prev?.message,
          percentage: percentage ?? prev?.percentage,
          updatedAt: Date.now(),
        });
      } else if (kind === 'end') {
        this.activeProgress.delete(key);
        this.notifyReadyWaiters();
      }
      return;
    }

    if (method === 'language/status' && params && typeof params === 'object') {
      const p = params as { type?: string; message?: string };
      if (p.type) {
        const prev = this.serverStatus;
        if (p.type === 'ServiceReady' || p.type === 'Started' || p.type === 'Starting' || p.type === 'Error') {
          this.serverStatus = p.type;
        }
        if (typeof p.message === 'string') {
          this.serverStatusMessage = p.message;
        } else if (this.preset.id === 'jdtls' && prev !== this.serverStatus) {
          this.serverStatusMessage = '';
        }
        this.touch();
        if (prev !== this.serverStatus) {
          this.logger.info(`[${this.preset.id}] status: ${this.serverStatus}${p.message ? ` — ${p.message}` : ''}`);
        }
        this.notifyReadyWaiters();
      }
      return;
    }

    if (method === 'language/progressReport' && params && typeof params === 'object') {
      const p = params as {
        id?: string;
        task?: string;
        subTask?: string;
        status?: string;
        complete?: boolean;
        totalWork?: number;
        workDone?: number;
      };
      const key = `jdtls:${p.id ?? p.task ?? 'default'}`;
      this.touch();
      if (p.complete) {
        this.activeProgress.delete(key);
        this.notifyReadyWaiters();
      } else {
        const pct =
          typeof p.totalWork === 'number' && p.totalWork > 0 && typeof p.workDone === 'number'
            ? Math.min(100, Math.round((p.workDone / p.totalWork) * 100))
            : undefined;
        this.activeProgress.set(key, {
          title: p.task,
          message: p.status || p.subTask,
          percentage: pct,
          updatedAt: Date.now(),
        });
      }
      return;
    }
    // Ignore window/logMessage, window/showMessage, etc.
  }

  private flushAllDiagWaiters(): void {
    clearTimeout(this.trimTimer);
    const error = new Error(this.lastExitError || 'LSP stopped before diagnostics arrived');
    for (const waiter of this.diagWaiters) waiter.fail(error);
  }

  private writeMessage(payload: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error(`LSP ${this.preset.id} stdin is not writable`);
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    this.proc.stdin.write(Buffer.concat([header, body]));
  }

  private sendResponse(id: number | string, result: unknown): void {
    try {
      this.writeMessage({ jsonrpc: '2.0', id, result });
    } catch {
      // ignore if process already exited
    }
  }

  private sendErrorResponse(id: number | string, code: number, message: string): void {
    try {
      this.writeMessage({ jsonrpc: '2.0', id, error: { code, message } });
    } catch {
      // ignore
    }
  }

  sendNotification(method: string, params?: unknown): void {
    this.touch();
    this.writeMessage({ jsonrpc: '2.0', method, params });
  }

  sendRequest<T = unknown>(method: string, params?: unknown, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (this.disposed && method !== 'shutdown') {
      return Promise.reject(new Error(`LSP ${this.preset.id} is shut down`));
    }
    this.touch();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (method === 'initialize') {
          reject(
            new Error(
              `LSP ${this.preset.id} initialize handshake timed out after ${timeoutMs}ms (server process stopped; retry or increase initTimeoutMs in plugin settings)`,
            ),
          );
          return;
        }
        const progress = this.getProgressSummary();
        const hint =
          this.initialized &&
          this.isAlive &&
          (this.isBusy || (this.serverStatus && this.serverStatus !== 'ready' && this.serverStatus !== 'ServiceReady'))
            ? ` [server state: ${progress}; still indexing/importing in background — retry once ready or check action='status']`
            : '';
        reject(new Error(`LSP ${this.preset.id} request '${method}' timed out after ${timeoutMs}ms${hint}`));
      }, timeoutMs);

      this.pending.set(id, {
        method,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      try {
        this.writeMessage({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async syncDocument(filePath: string, languageId: string, notifySave = false): Promise<{ uri: string; changed: boolean }> {
    const absPath = path.resolve(filePath);
    const uri = normalizeUri(pathToFileURL(absPath).toString());
    const changed = await this.syncFile(absPath, uri, languageId, notifySave);
    return { uri, changed };
  }

  private async syncFile(file: string, uri: string, languageId: string, save: boolean, waiter?: DiagnosticWaiter) {
    // Serialize reads too: an older, slower read must not roll back the server's text.
    const previous = this.documentSyncs.get(uri);
    const sync = (async () => {
      if (previous) await previous.catch(() => undefined);
      const signal = waiter?.controller.signal;
      const content = await fs.readFile(file, { encoding: 'utf8', signal });
      signal?.throwIfAborted();
      if (this.disposed) throw new Error('LSP is shut down');
      const existing = this.openDocs.get(uri);
      const changed = !existing || existing.content !== content;
      // Versions remain unique even if a closed URI is reopened.
      const doc = changed ? { content, version: this.nextDocumentVersion++ } : existing;
      this.openDocs.delete(uri);
      this.openDocs.set(uri, doc);
      if (waiter) waiter.version = doc.version;
      if (changed) {
        for (const other of this.diagWaiters) {
          if (other.uri === uri && other.version !== undefined && other.version !== doc.version) {
            other.fail(new Error(`Stale diagnostics: document changed for ${uri}`));
          }
        }
        try {
          if (!existing) {
            this.sendNotification('textDocument/didOpen', {
              textDocument: { uri, languageId, version: doc.version, text: content },
            });
          } else {
            this.sendNotification('textDocument/didChange', {
              textDocument: { uri, version: doc.version }, contentChanges: [{ text: content }],
            });
          }
        } catch (err) {
          if (existing) this.openDocs.set(uri, existing);
          else this.openDocs.delete(uri);
          throw err;
        }
      }
      if (existing && save) this.sendNotification('textDocument/didSave', { textDocument: { uri }, text: content });
      this.trimOpenDocs();
      return changed;
    })();
    this.documentSyncs.set(uri, sync);
    try {
      return await sync;
    } finally {
      if (this.documentSyncs.get(uri) === sync) this.documentSyncs.delete(uri);
    }
  }

  private trimTimer?: ReturnType<typeof setTimeout>;

  private trimOpenDocs(): void {
    if (this.openDocs.size <= MAX_OPEN_DOCS || this.disposed || this.lastExitError) return;
    // Leases and arbitrary RPCs can span multiple documents (e.g. rename).
    if (this.leases || this.pending.size || this.documentSyncs.size > 1) {
      if (this.trimTimer) return;
      this.trimTimer = setTimeout(() => {
        this.trimTimer = undefined;
        this.trimOpenDocs();
      }, 1000);
      this.trimTimer.unref();
      return;
    }
    const waiting = new Set(Array.from(this.diagWaiters, (w) => w.uri));
    for (const uri of this.openDocs.keys()) {
      if (this.openDocs.size <= MAX_OPEN_DOCS) break;
      if (this.documentSyncs.has(uri) || waiting.has(uri)) continue;
      try {
        this.sendNotification('textDocument/didClose', { textDocument: { uri } });
        this.openDocs.delete(uri);
      } catch {
        break;
      }
    }
  }

  getDocumentSnapshot(uri: string): { content: string; version: number } | undefined {
    const doc = this.openDocs.get(normalizeUri(uri));
    return doc && { content: doc.content, version: doc.version };
  }

  getCachedDiagnostics(uri: string): LspDiagnostic[] {
    return this.openDocs.get(normalizeUri(uri))?.diagnostics ?? [];
  }

  async getDiagnostics(
    filePath: string,
    languageId: string,
    opts: { waitForUpdate: boolean; debounceMs: number; timeoutMs: number; notifySave?: boolean },
  ): Promise<LspDiagnostic[]> {
    const absPath = path.resolve(filePath);
    const uri = normalizeUri(pathToFileURL(absPath).toString());

    if (opts.timeoutMs <= 0) throw new Error(`LSP diagnostics timed out for ${uri}`);
    const waiter = new DiagnosticWaiter(uri, opts.timeoutMs, opts.debounceMs);
    this.diagWaiters.add(waiter);
    let pullId: number | undefined;
    try {
      const sync = this.syncFile(absPath, uri, languageId, opts.notifySave ?? false, waiter);
      await Promise.race([sync, waiter.result]);
      const doc = this.openDocs.get(uri);
      if (!doc || waiter.version !== doc.version) throw new Error(`Stale diagnostics for ${uri}`);
      const remaining = Math.ceil(waiter.deadline - performance.now());
      if (this.serverCapabilities.diagnosticProvider && !waiter.pushed && remaining > 0) {
        const token = Symbol();
        doc.latestPull = token;
        pullId = this.nextId;
        const pull = this.sendRequest<{ kind?: string; items?: LspDiagnostic[] }>(
          'textDocument/diagnostic', { textDocument: { uri } }, remaining,
        ).then((report) => {
          if (waiter.pushed || performance.now() >= waiter.deadline) return waiter.result;
          if (doc !== this.openDocs.get(uri) || doc.latestPull !== token) {
            throw new Error(`Stale diagnostics: superseded pull for ${uri}`);
          }
          if (!Array.isArray(report?.items) || (report.kind !== undefined && report.kind !== 'full')) {
            throw new Error(`LSP returned no full diagnostic report for ${uri}`);
          }
          doc.diagnostics = report.items;
          return report.items;
        }, (error: Error) => {
          if (!opts.waitForUpdate && !waiter.pushed) throw error;
          // A push-only fallback still has the remainder of the original budget.
          waiter.failure ??= error;
          return waiter.result;
        });
        return await Promise.race([pull, waiter.result]);
      }
      if (!opts.waitForUpdate && !waiter.pushed) throw new Error(`No fresh diagnostics available for ${uri}`);
      return await waiter.result;
    } finally {
      this.diagWaiters.delete(waiter);
      waiter.dispose();
      // A push, change or timeout may have won the race against an outstanding pull.
      if (pullId !== undefined) {
        const pending = this.pending.get(pullId);
        if (pending?.method === 'textDocument/diagnostic') {
          this.pending.delete(pullId);
          clearTimeout(pending.timer);
          pending.reject(new Error('Diagnostic request cancelled'));
          try { this.sendNotification('$/cancelRequest', { id: pullId }); } catch { /* already closed */ }
        }
      }
      this.trimOpenDocs();
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = this.performShutdown();
    return this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.lastExitError = this.lastExitError || `LSP ${this.preset.id} shut down`;
    this.flushAllDiagWaiters();
    this.notifyReadyWaiters();

    const proc = this.proc;
    const shutdownErr = new Error(`LSP ${this.preset.id} shut down`);
    this.rejectAllPending(shutdownErr);

    if (!proc || hasExited(proc)) {
      this.proc = null;
      this.initialized = false;
      return;
    }

    try {
      if (this.initialized && proc.stdin.writable) {
        try {
          await this.sendRequest('shutdown', null, this.shutdownTimeoutMs);
        } catch {
          // shutdown request timed out or failed; still attempt exit notification
        }
        if (!hasExited(proc) && proc.stdin.writable) {
          try {
            this.writeMessage({ jsonrpc: '2.0', method: 'exit', params: null });
          } catch {
            // ignore
          }
        }
        if (!hasExited(proc)) {
          await waitForExit(proc, this.exitTimeoutMs);
        }
      }
    } finally {
      this.rejectAllPending(shutdownErr);
    }

    if (!hasExited(proc)) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await waitForExit(proc, this.sigtermTimeoutMs);
    }
    if (!hasExited(proc)) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
      await waitForExit(proc, 300);
    }

    this.proc = null;
    this.initialized = false;
  }
}

export function normalizeUri(uri: string): string {
  try {
    return decodeURI(uri);
  } catch {
    return uri;
  }
}

function hasExited(proc: ChildProcessWithoutNullStreams): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function waitForExit(proc: ChildProcessWithoutNullStreams, ms: number): Promise<void> {
  if (hasExited(proc)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.off('exit', onExit);
      resolve();
    }, ms);
    const onExit = () => {
      clearTimeout(timer);
      resolve();
    };
    proc.once('exit', onExit);
  });
}
