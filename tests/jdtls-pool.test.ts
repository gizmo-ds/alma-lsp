import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import type { LspClientOptions } from '../lsp-client.ts';
import { activate } from '../main.ts';
import { LspManager, type ManagedLspClient } from '../manager.ts';
import { executeQuery } from '../query.ts';
import { buildEnrichedPath, buildJdtlsArgs, buildJdtlsDataDir, parseJvmHeapToMb, resolveExecutable } from '../servers.ts';
import { readConfig } from '../config.ts';
import type { PluginConfig, ServerPreset } from '../types.ts';

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function makeConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return { ...readConfig(), ...overrides };
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

class FakeClient implements ManagedLspClient {
  readonly preset: ServerPreset;
  readonly workspaceRoot: string;
  readonly args: string[];
  pid: number;
  isAlive = false;
  lastUsedAt = Date.now();
  status = 'initializing';
  isBusy = false;
  hasInFlightWork = false;
  openDocumentCount = 0;
  totalDiagnosticCount = 0;

  private readonly startDelayMs: number;
  private readonly shutdownDelayMs: number;
  private readonly failStart: boolean;
  private readonly onEvent: (ev: string) => void;
  private readonly onRunningDelta: (delta: number) => void;
  private shutdownPromise: Promise<void> | null = null;
  private countedRunning = false;

  constructor(
    opts: LspClientOptions,
    behavior: {
      pid: number;
      startDelayMs?: number;
      shutdownDelayMs?: number;
      failStart?: boolean;
      onEvent?: (ev: string) => void;
      onRunningDelta?: (delta: number) => void;
    },
  ) {
    this.preset = opts.preset;
    this.workspaceRoot = opts.workspaceRoot;
    this.args = opts.args;
    this.pid = behavior.pid;
    this.startDelayMs = behavior.startDelayMs ?? 15;
    this.shutdownDelayMs = behavior.shutdownDelayMs ?? 25;
    this.failStart = behavior.failStart ?? false;
    this.onEvent = behavior.onEvent ?? (() => {});
    this.onRunningDelta = behavior.onRunningDelta ?? (() => {});
  }

  get idleMs(): number {
    return Date.now() - this.lastUsedAt;
  }

  get isEvictable(): boolean {
    return this.isAlive && !this.isBusy && !this.hasInFlightWork;
  }

  get isReady(): boolean {
    return this.isAlive && !this.isBusy && this.status !== 'Error';
  }

  async waitForReady(): Promise<{ ready: boolean; state: 'ready'; elapsedMs: number; status: string; progress: string }> {
    return { ready: true, state: 'ready', elapsedMs: 0, status: this.status, progress: this.getProgressSummary() };
  }

  getProgressSummary(): string {
    return this.isBusy ? `${this.status} (importing)` : this.status;
  }

  touch(): void {
    this.lastUsedAt = Date.now();
  }

  async start(): Promise<void> {
    this.onEvent(`start:begin:${path.basename(this.workspaceRoot)}`);
    this.countedRunning = true;
    this.onRunningDelta(1);
    await delay(this.startDelayMs);
    if (this.failStart) {
      this.onEvent(`start:fail:${path.basename(this.workspaceRoot)}`);
      throw new Error(`Simulated start failure for ${this.workspaceRoot}`);
    }
    this.isAlive = true;
    this.status = 'ServiceReady';
    this.touch();
    this.onEvent(`start:end:${path.basename(this.workspaceRoot)}`);
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = (async () => {
      this.onEvent(`stop:begin:${path.basename(this.workspaceRoot)}`);
      await delay(this.shutdownDelayMs);
      this.isAlive = false;
      if (this.countedRunning) {
        this.countedRunning = false;
        this.onRunningDelta(-1);
      }
      this.onEvent(`stop:end:${path.basename(this.workspaceRoot)}`);
    })();
    return this.shutdownPromise;
  }

  syncDocument: any = async () => ({ uri: '', changed: false });
  getCachedDiagnostics: any = () => [];
  getDiagnostics: any = async () => [];
  sendRequest: any = async () => null;
  sendNotification: any = () => {};
}

async function createWorkspaces(tmpRoot: string, names: string[], marker: string, fileName: string): Promise<string[]> {
  const files: string[] = [];
  for (const name of names) {
    const dir = path.join(tmpRoot, name);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, marker), '');
    const file = path.join(dir, fileName);
    await fs.writeFile(file, '');
    files.push(file);
  }
  return files;
}

async function lifecyclePool(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-lifecycle-'));
  const created: FakeClient[] = [];
  const config = makeConfig({ jdtlsMaxInstances: 1, jdtlsPath: process.execPath, goplsPath: process.execPath });
  const manager = new LspManager(() => config, root, silentLogger, (opts) => {
    const client = new FakeClient(opts, { pid: 6000 + created.length, startDelayMs: 0, shutdownDelayMs: 0 });
    created.push(client);
    return client;
  });
  t.after(async () => {
    await manager.shutdownAll();
    await fs.rm(root, { recursive: true, force: true });
  });
  const [a, b, c] = await createWorkspaces(root, ['a', 'b', 'c'], 'pom.xml', 'App.java');
  return { manager, created, a, b, c };
}

describe('LSP manager lifecycle', () => {
  it('rejects retained tool handlers after app quit or disposal and unregisters only once', async () => {
    for (const quitFirst of [true, false]) {
      let execute!: (params: { action: string }) => Promise<string>;
      let quit!: () => Promise<void>;
      let disposed = 0;
      const plugin = await activate({
        logger: silentLogger,
        settings: { get: (_key: string, fallback: unknown) => fallback },
        tools: {
          register: (_id: string, tool: { execute: typeof execute }) => {
            execute = tool.execute;
            return { dispose: () => disposed++ };
          },
        },
        events: {
          on: (name: string, handler: typeof quit) => {
            if (name === 'app.willQuit') quit = handler;
            return { dispose() {} };
          },
        },
        commands: { register: () => ({ dispose() {} }) },
      });
      const closing = quitFirst ? quit() : plugin.dispose();
      assert.match(await execute({ action: 'restart' }), /retry/i);
      await Promise.all([closing, plugin.dispose(), plugin.dispose()]);
      assert.match(await execute({ action: 'diagnostics' }), /retry/i);
      assert.equal(disposed, 1);
    }
  });

  it('prefers the deepest workspace across active and starting clients without matching sibling prefixes', async (t) => {
    const { manager, a } = await lifecyclePool(t);
    const root = path.dirname(a);
    const parent = (await manager.getClientForFile(a))!.client;
    const [child, nested] = await createWorkspaces(root, ['lib', 'lib/sub'], 'go.mod', 'main.go');
    const starting = manager.getClientForFile(child);
    const deeper = manager.getClientForFile(nested);
    const lookup = manager.findActiveOrStartingClientForWorkspace(path.dirname(nested));
    assert.equal(manager.findActiveClientForWorkspace(nested), parent);
    assert.equal(await lookup, (await deeper)!.client);
    assert.equal(manager.findActiveClientForWorkspace(child), (await starting)!.client);
    assert.equal(manager.findActiveClientForWorkspace(nested), (await deeper)!.client);
    assert.equal(await manager.findActiveOrStartingClientForWorkspace(path.join(root, 'library')), parent);
    assert.equal(await manager.findActiveOrStartingClientForWorkspace(), parent);
  });

  it('blocks stale foreground and background lookups even for uncapped servers', async (t) => {
    const { manager, created, a } = await lifecyclePool(t);
    const goFile = path.join(path.dirname(a), 'main.go');
    await manager.shutdownAll();
    await assert.rejects(manager.restartAll(), /retry/i);
    await assert.rejects(manager.getClientForFile(goFile), /retry/i);
    await assert.rejects(manager.findActiveOrStartingClientForWorkspace(), /retry/i);
    assert.equal(manager.getReadyClientForFile(goFile, undefined, { startInBackground: true }).state, 'error');
    assert.equal(created.length, 0);
  });

  it('cancels both an eviction waiter and a queued admission without spawning replacements', async (t) => {
    const { manager, created, a, b, c } = await lifecyclePool(t);
    await manager.getClientForFile(a);
    const stopping = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stop = created[0].shutdown.bind(created[0]);
    const shutdown = t.mock.method(created[0], 'shutdown', async () => {
      stopping.resolve();
      await release.promise;
      await stop();
    });
    const waiting = manager.getClientForFile(b);
    await stopping.promise;
    const queued = manager.getClientForFile(c);
    const closing = manager.shutdownAll();
    release.resolve();
    await Promise.all([closing, assert.rejects(waiting, /retry/i), assert.rejects(queued, /retry/i)]);
    assert.equal(shutdown.mock.callCount(), 1);
    assert.equal(created.length, 1);
    assert.equal(manager.getServerPoolStats('jdtls')!.occupied, 0);
  });

  it('interrupts initialization once and never publishes a late success to shared callers', async (t) => {
    const { manager, created, a } = await lifecyclePool(t);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    t.mock.method(FakeClient.prototype, 'start', async function (this: FakeClient) {
      this.isAlive = true;
      started.resolve();
      await finish.promise;
    });
    const first = manager.getClientForFile(a);
    await started.promise;
    const shared = manager.findActiveOrStartingClientForWorkspace();
    const shutdown = t.mock.method(created[0], 'shutdown');
    const closing = Promise.all([manager.shutdownAll(), manager.shutdownAll()]);
    const stopsDuringInit = shutdown.mock.callCount();
    finish.resolve();
    await Promise.all([closing, assert.rejects(first, /retry/i), assert.rejects(shared, /retry/i)]);
    assert.equal(stopsDuringInit, 1);
    assert.equal(shutdown.mock.callCount(), 1);
    assert.equal(created[0].isAlive, false);
    assert.deepEqual(manager.getActiveServers(), []);
    assert.equal(manager.getServerPoolStats('jdtls')!.occupied, 0);
  });

  it('keeps shutdown terminal when it overlaps restart before an uncapped start runs', async (t) => {
    const { manager, created, a } = await lifecyclePool(t);
    const goFile = path.join(path.dirname(a), 'main.go');
    const start = t.mock.method(FakeClient.prototype, 'start');
    const pending = manager.getClientForFile(goFile);
    assert.equal(created.length, 1);
    const restart = manager.restartAll();
    const closing = manager.shutdownAll();
    await Promise.all([restart, closing, assert.rejects(pending, /retry/i)]);
    await assert.rejects(manager.getClientForFile(goFile), /retry/i);
    assert.equal(start.mock.callCount(), 0);
    assert.equal(created.length, 1);
    assert.deepEqual(manager.getActiveServers(), []);
  });

  it('reloads one jdtls project from an empty cache only after the old process exits', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-reload-'));
    const config = makeConfig({ jdtlsMaxInstances: 2, jdtlsPath: process.execPath, goplsPath: process.execPath });
    const [a, b] = await createWorkspaces(root, ['a', 'b'], 'pom.xml', 'App.java');
    const cache = (file: string) => path.join(buildJdtlsDataDir(root, path.dirname(file)), 'stale');
    const events: string[] = [];
    const manager = new LspManager(() => config, root, silentLogger, (opts) => new FakeClient(opts, {
      pid: 1,
      onEvent: (event) => events.push(`${event}:${existsSync(cache(a)) ? 'cached' : 'empty'}`),
    }));
    t.after(async () => {
      await manager.shutdownAll();
      await fs.rm(root, { recursive: true, force: true });
    });
    const other = await manager.getClientForFile(b);
    await manager.getClientForFile(a);
    await fs.writeFile(cache(a), '');
    await fs.writeFile(cache(b), '');
    events.length = 0;

    const reload = executeQuery(manager, config, { action: 'reload_project', file: a });
    // A query arriving mid-reload must wait for the new instance instead of reviving the old cache.
    const query = manager.getClientForFile(a);
    assert.match(await reload, /is ready/);
    await query;
    assert.deepEqual(events, [
      'stop:begin:a:cached', 'stop:end:a:cached', 'start:begin:a:empty', 'start:end:a:empty',
    ]);
    assert.equal(existsSync(cache(b)), true);
    assert.equal((await manager.getClientForFile(b))!.client, other!.client);

    const go = path.join(root, 'main.go');
    await fs.writeFile(go, '');
    assert.match(await executeQuery(manager, config, { action: 'reload_project', file: go }), /only supports Java/);
    config.servers = { jdtls: { args: ['-data', '/custom'] } };
    assert.match(await executeQuery(manager, config, { action: 'reload_project', file: a }), /custom -data/);
  });

  it('invalidates queued work on restart but still starts lazily and deduplicates new requests', async (t) => {
    const { manager, created, a, b } = await lifecyclePool(t);
    await manager.getClientForFile(a);
    const queued = manager.getClientForFile(b);
    const restart = manager.restartAll();
    await assert.rejects(queued, /retry/i);
    assert.equal(await restart, 1);
    assert.equal(created.length, 1);
    assert.equal(manager.getReadyClientForFile(a, undefined, { startInBackground: true }).state, 'starting');
    const fresh = await manager.getClientForFile(a);
    assert.equal(created.length, 2);
    assert.equal(fresh?.client, created[1]);
    assert.equal(manager.getReadyClientForFile(a).state, 'ready');
  });
});

describe('jdtls resource limits and JVM heap configuration', () => {
  it('enforces concurrent peak cap, deduplicates same-root startups, and rejects when all slots are busy', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-pool-'));
    const storage = path.join(tmpRoot, 'storage');
    let nextPid = 1000;
    let running = 0;
    let peak = 0;
    const created: FakeClient[] = [];

    const manager = new LspManager(
      () => makeConfig({ jdtlsMaxInstances: 2 }),
      storage,
      silentLogger,
      (opts) => {
        const c = new FakeClient(opts, {
          pid: nextPid++,
          startDelayMs: 40,
          onRunningDelta: (d) => {
            running += d;
            if (running > peak) peak = running;
          },
        });
        created.push(c);
        return c;
      },
    );

    try {
      const [fA, fB, fC, fD] = await createWorkspaces(tmpRoot, ['proj-a', 'proj-b', 'proj-c', 'proj-d'], 'build.gradle', 'App.java');

      // Concurrent duplicate calls to same root + distinct roots exceeding cap=2
      const results = await Promise.allSettled([
        manager.getClientForFile(fA),
        manager.getClientForFile(fA),
        manager.getClientForFile(fB),
        manager.getClientForFile(fB),
        manager.getClientForFile(fC),
        manager.getClientForFile(fD),
      ]);

      assert.equal(results[0].status, 'fulfilled');
      assert.equal(results[1].status, 'fulfilled');
      assert.equal(results[2].status, 'fulfilled');
      assert.equal(results[3].status, 'fulfilled');
      assert.strictEqual((results[0] as any).value.client, (results[1] as any).value.client, 'same-root concurrent calls must share instance');
      assert.strictEqual((results[2] as any).value.client, (results[3] as any).value.client, 'same-root concurrent calls must share instance');

      // C and D arrived while A and B were still starting -> must fail with clear retry error
      assert.equal(results[4].status, 'rejected');
      assert.equal(results[5].status, 'rejected');
      assert.match(String((results[4] as PromiseRejectedResult).reason), /concurrency limit reached \(2\/2 busy/i);
      assert.match(String((results[4] as PromiseRejectedResult).reason), /retry shortly/i);

      assert.equal(peak, 2, 'peak concurrent jdtls processes must never exceed limit=2');
      assert.equal(created.length, 2);
    } finally {
      await manager.shutdownAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('evicts least-recently-used idle instance and waits for exit before starting new instance', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-lru-'));
    const storage = path.join(tmpRoot, 'storage');
    const events: string[] = [];
    let running = 0;
    let peak = 0;
    let nextPid = 2000;

    const manager = new LspManager(
      () => makeConfig({ jdtlsMaxInstances: 2 }),
      storage,
      silentLogger,
      (opts) =>
        new FakeClient(opts, {
          pid: nextPid++,
          startDelayMs: 10,
          shutdownDelayMs: 40,
          onEvent: (ev) => events.push(ev),
          onRunningDelta: (d) => {
            running += d;
            if (running > peak) peak = running;
          },
        }),
    );

    try {
      const [fA, fB, fC] = await createWorkspaces(tmpRoot, ['proj-a', 'proj-b', 'proj-c'], 'build.gradle', 'App.java');

      const a = (await manager.getClientForFile(fA))!.client as FakeClient;
      await delay(15);
      const b = (await manager.getClientForFile(fB))!.client as FakeClient;
      await delay(15);
      // Touch A so B becomes the least-recently-used idle instance
      a.touch();

      await manager.getClientForFile(fC);

      assert.equal(peak, 2, 'must wait for evicted process exit before spawning replacement');
      assert.equal(a.isAlive, true, 'recently used proj-a should remain alive');
      assert.equal(b.isAlive, false, 'least-recently-used proj-b should be evicted');

      const stopEndIdx = events.indexOf('stop:end:proj-b');
      const startBeginIdx = events.indexOf('start:begin:proj-c');
      assert.ok(stopEndIdx >= 0 && startBeginIdx > stopEndIdx, `expected proj-b stop:end before proj-c start:begin, got: ${events.join(', ')}`);
    } finally {
      await manager.shutdownAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('never evicts instances that are indexing/importing or handling in-flight requests', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-busy-'));
    const storage = path.join(tmpRoot, 'storage');
    let nextPid = 3000;

    const manager = new LspManager(
      () => makeConfig({ jdtlsMaxInstances: 2 }),
      storage,
      silentLogger,
      (opts) => new FakeClient(opts, { pid: nextPid++, startDelayMs: 5, shutdownDelayMs: 10 }),
    );

    try {
      const [fA, fB, fC] = await createWorkspaces(tmpRoot, ['proj-a', 'proj-b', 'proj-c'], 'build.gradle', 'App.java');

      const a = (await manager.getClientForFile(fA))!.client as FakeClient;
      const b = (await manager.getClientForFile(fB))!.client as FakeClient;

      // Mark A as handling an in-flight request, B as indexing/importing
      a.hasInFlightWork = true;
      b.isBusy = true;
      b.status = 'Starting';

      await assert.rejects(
        () => manager.getClientForFile(fC),
        /concurrency limit reached \(2\/2 busy/,
      );
      assert.equal(a.isAlive, true);
      assert.equal(b.isAlive, true);

      // Once A finishes its request, A becomes evictable while B (still indexing) is protected
      a.hasInFlightWork = false;
      const c = (await manager.getClientForFile(fC))!.client as FakeClient;
      assert.equal(c.isAlive, true);
      assert.equal(a.isAlive, false, 'now-idle proj-a should be evicted');
      assert.equal(b.isAlive, true, 'still-indexing proj-b must not be evicted');
    } finally {
      await manager.shutdownAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('releases slot cleanly after a startup failure', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-fail-'));
    const storage = path.join(tmpRoot, 'storage');
    let nextPid = 4000;
    let shouldFail = true;

    const manager = new LspManager(
      () => makeConfig({ jdtlsMaxInstances: 1 }),
      storage,
      silentLogger,
      (opts) => new FakeClient(opts, { pid: nextPid++, startDelayMs: 10, shutdownDelayMs: 25, failStart: shouldFail }),
    );

    try {
      const [fA, fB] = await createWorkspaces(tmpRoot, ['proj-a', 'proj-b'], 'build.gradle', 'App.java');

      await assert.rejects(() => manager.getClientForFile(fA), /Simulated start failure/);
      const statsAfterFail = manager.getServerPoolStats('jdtls')!;
      assert.equal(statsAfterFail.occupied, 0, 'slot must be fully released after failed startup shuts down');

      shouldFail = false;
      const b = (await manager.getClientForFile(fB))!.client;
      assert.equal(b.isAlive, true);
      assert.equal(manager.getServerPoolStats('jdtls')!.occupied, 1);
    } finally {
      await manager.shutdownAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('does not limit non-jdtls language servers', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-other-'));
    const storage = path.join(tmpRoot, 'storage');
    let nextPid = 5000;

    const manager = new LspManager(
      () => makeConfig({ jdtlsMaxInstances: 1 }),
      storage,
      silentLogger,
      (opts) => new FakeClient(opts, { pid: nextPid++, startDelayMs: 10 }),
    );

    try {
      const [g1, g2, g3] = await createWorkspaces(tmpRoot, ['go-1', 'go-2', 'go-3'], 'go.mod', 'main.go');
      const [c1, c2, c3] = await Promise.all([
        manager.getClientForFile(g1),
        manager.getClientForFile(g2),
        manager.getClientForFile(g3),
      ]);
      assert.ok(c1?.client.isAlive && c2?.client.isAlive && c3?.client.isAlive);
      assert.equal(manager.getActiveServers().filter((s) => s.serverId === 'gopls').length, 3);
    } finally {
      await manager.shutdownAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('builds jdtls JVM heap args accurately and preserves existing/custom args', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-heap-'));
    const storage = path.join(tmpRoot, 'storage');

    try {
      assert.deepEqual(parseJvmHeapToMb(''), null);
      assert.deepEqual(parseJvmHeapToMb('2g'), { normalized: '2G', mb: 2048 });
      assert.deepEqual(parseJvmHeapToMb('1536m'), { normalized: '1536M', mb: 1536 });
      assert.deepEqual(parseJvmHeapToMb('invalid'), null);

      // Unset -> no --jvm-arg added
      const defaultArgs = buildJdtlsArgs({
        workspaceRoot: tmpRoot,
        storagePath: storage,
        baseArgs: [],
        config: makeConfig({ jdtlsMaxHeap: '' }),
      });
      assert.equal(defaultArgs.some((a) => a.includes('-Xmx')), false);
      assert.equal(defaultArgs[0], '-data');

      // 2G -> adds --jvm-arg=-Xmx2G only
      const heap2g = buildJdtlsArgs({
        workspaceRoot: tmpRoot,
        storagePath: storage,
        baseArgs: [],
        config: makeConfig({ jdtlsMaxHeap: '2g' }),
      });
      assert.equal(heap2g[0], '--jvm-arg=-Xmx2G');
      assert.equal(heap2g.some((a) => a.includes('-Xms')), false);

      // 512m (< 1G) -> lowers -Xms too so jdtls.py's hardcoded -Xms1G doesn't fail HotSpot startup
      const heap512 = buildJdtlsArgs({
        workspaceRoot: tmpRoot,
        storagePath: storage,
        baseArgs: [],
        config: makeConfig({ jdtlsMaxHeap: '512m' }),
      });
      assert.deepEqual(heap512.slice(0, 2), ['--jvm-arg=-Xms512M', '--jvm-arg=-Xmx512M']);

      // Respects custom -Xmx and -data in servers.jdtls.args without duplicating
      const customArgs = buildJdtlsArgs({
        workspaceRoot: tmpRoot,
        storagePath: storage,
        baseArgs: ['--jvm-arg=-Xmx4G', '-data', '/custom/data'],
        config: makeConfig({ jdtlsMaxHeap: '2G' }),
      });
      assert.deepEqual(customArgs, []);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('passes --jvm-arg=-Xmx through the real local jdtls launcher to the Java process', async () => {
    const envPath = buildEnrichedPath();
    const jdtlsBin = resolveExecutable('jdtls', envPath);
    if (!jdtlsBin) return; // skip if jdtls not installed

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-real-heap-'));
    const storage = path.join(tmpRoot, 'storage');
    const args = buildJdtlsArgs({
      workspaceRoot: tmpRoot,
      storagePath: storage,
      baseArgs: [],
      config: makeConfig({ jdtlsMaxHeap: '1536m' }),
    });

    const proc = spawn(jdtlsBin, args, {
      cwd: tmpRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PATH: envPath },
    });

    try {
      // Wait briefly for python launcher to os.execvp() into java
      let cmdline = '';
      for (let i = 0; i < 30; i++) {
        await delay(100);
        if (!proc.pid) break;
        try {
          const raw = await fs.readFile(`/proc/${proc.pid}/cmdline`, 'utf8');
          if (raw.includes('org.eclipse.equinox.launcher')) {
            cmdline = raw.split('\0').join(' ');
            break;
          }
        } catch {
          break;
        }
      }
      assert.ok(cmdline.includes('-Xmx1536M'), `expected real jdtls java process cmdline to include -Xmx1536M, got: ${cmdline}`);
      assert.ok(cmdline.includes('-data '), `expected real jdtls java process cmdline to include -data, got: ${cmdline}`);
    } finally {
      try {
        proc.kill('SIGTERM');
      } catch {}
      await delay(300);
      try {
        if (proc.exitCode === null) proc.kill('SIGKILL');
      } catch {}
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
