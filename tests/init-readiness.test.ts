import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { LspClient } from '../lsp-client.ts';
import { activate } from '../main.ts';
import { LspManager } from '../manager.ts';
import { BUILTIN_PRESETS, buildEnrichedPath, resolveExecutable } from '../servers.ts';
import { readConfig } from '../config.ts';
import type { PluginConfig, ServerPreset } from '../types.ts';

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function makeConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return { ...readConfig(), autoDiagnosticsDebounceMs: 80, ...overrides };
}

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

/**
 * Tiny zero-dependency mock LSP server written to a temp .mjs file and executed via process.execPath.
 * Behavior is controlled via CLI JSON config in process.argv[2].
 */
const MOCK_LSP_SOURCE = `
const cfg = JSON.parse(process.argv[2] || '{}');
let buf = Buffer.alloc(0);
const docs = new Map();

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii');
  process.stdout.write(Buffer.concat([header, body]));
}

function startIndexingSequence() {
  if (cfg.mode === 'progress') {
    send({
      jsonrpc: '2.0',
      method: '$/progress',
      params: { token: 'idx-1', value: { kind: 'begin', title: 'Indexing workspace', percentage: 10 } },
    });
    if (cfg.crashAfterMs) {
      setTimeout(() => process.exit(2), cfg.crashAfterMs);
      return;
    }
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: '$/progress',
        params: { token: 'idx-1', value: { kind: 'report', message: 'Scanning files', percentage: 55 } },
      });
    }, Math.max(10, Math.floor((cfg.indexDelayMs || 300) / 2)));
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: '$/progress',
        params: { token: 'idx-1', value: { kind: 'end', message: 'Done' } },
      });
    }, cfg.indexDelayMs || 300);
  } else if (cfg.mode === 'jdtls') {
    if (cfg.serviceReadyWhileIndexing) {
      send({
        jsonrpc: '2.0',
        method: 'language/status',
        params: { type: 'ServiceReady', message: 'ServiceReady' },
      });
      send({
        jsonrpc: '2.0',
        method: '$/progress',
        params: { token: 'idx-7', value: { kind: 'begin', title: 'Indexing', message: 'Building index', percentage: 7 } },
      });
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: '$/progress',
          params: { token: 'idx-7', value: { kind: 'end', message: 'Done' } },
        });
      }, cfg.indexDelayMs || 500);
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'language/status',
      params: { type: 'Starting', message: 'Importing Gradle project' },
    });
    send({
      jsonrpc: '2.0',
      method: 'language/progressReport',
      params: { id: 'imp-1', task: 'Import', status: 'Refreshing classpath', totalWork: 100, workDone: 40, complete: false },
    });
    if (cfg.errorAfterMs) {
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          method: 'language/status',
          params: { type: 'Error', message: 'Gradle import failed: missing SDK' },
        });
      }, cfg.errorAfterMs);
      return;
    }
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'language/progressReport',
        params: { id: 'imp-1', task: 'Import', complete: true },
      });
      send({
        jsonrpc: '2.0',
        method: 'language/status',
        params: { type: 'ServiceReady', message: 'ServiceReady' },
      });
    }, cfg.indexDelayMs || 300);
  }
}

function publishDiagFor(uri, text) {
  const diags = [];
  if (typeof text === 'string' && text.includes('DIAG_ERROR')) {
    diags.push({
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
      severity: 1,
      source: 'mock-lsp',
      message: 'Synthetic error from synced content',
    });
  }
  send({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri, diagnostics: diags },
  });
}

function handle(msg) {
  if (msg.method === 'initialize') {
    const reply = () => {
      if (cfg.startIndexingOnInit) {
        startIndexingSequence();
      }
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          capabilities: {
            textDocumentSync: 1,
            definitionProvider: true,
            hoverProvider: true,
          },
        },
      });
    };
    if (cfg.initDelayMs) {
      setTimeout(reply, cfg.initDelayMs);
    } else {
      reply();
    }
    return;
  }

  if (msg.method === 'initialized') {
    if (!cfg.startIndexingOnInit) {
      startIndexingSequence();
    }
    return;
  }

  if (msg.method === 'test/notify') {
    // Acknowledge after the notification so the test can inspect that exact state.
    send({ jsonrpc: '2.0', ...msg.params });
    send({ jsonrpc: '2.0', id: msg.id, result: null });
    return;
  }

  if (msg.method === 'textDocument/didOpen') {
    const td = msg.params.textDocument;
    docs.set(td.uri, td.text);
    publishDiagFor(td.uri, td.text);
    return;
  }

  if (msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri;
    const text = msg.params.contentChanges?.[0]?.text ?? '';
    docs.set(uri, text);
    publishDiagFor(uri, text);
    return;
  }

  if (msg.method === 'textDocument/didSave') {
    const uri = msg.params.textDocument.uri;
    const text = msg.params.text ?? docs.get(uri) ?? '';
    docs.set(uri, text);
    publishDiagFor(uri, text);
    return;
  }

  if (msg.method === 'textDocument/definition') {
    const uri = msg.params.textDocument.uri;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        {
          uri,
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
        },
      ],
    });
    return;
  }

  if (msg.method === 'shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: null });
    return;
  }

  if (msg.method === 'exit') {
    process.exit(0);
  }
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx === -1) return;
    const header = buf.subarray(0, idx).toString('ascii');
    const m = /Content-Length:\\s*(\\d+)/i.exec(header);
    if (!m) {
      buf = buf.subarray(idx + 4);
      continue;
    }
    const len = parseInt(m[1], 10);
    const end = idx + 4 + len;
    if (buf.length < end) return;
    const body = buf.subarray(idx + 4, end).toString('utf8');
    buf = buf.subarray(end);
    handle(JSON.parse(body));
  }
});
`;

async function createMockLspScript(dir: string): Promise<string> {
  const scriptPath = path.join(dir, 'mock-lsp.mjs');
  await fs.writeFile(scriptPath, MOCK_LSP_SOURCE, 'utf8');
  return scriptPath;
}

async function startControlledClient(t: TestContext, id = 'jdtls') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-controlled-'));
  const client = new LspClient({
    preset: BUILTIN_PRESETS.find((p) => p.id === id)!,
    executable: process.execPath,
    args: [await createMockLspScript(dir)],
    workspaceRoot: dir,
    envPath: buildEnrichedPath(),
    logger: silentLogger,
    requestTimeoutMs: 5000,
  });
  t.after(async () => {
    await client.shutdown();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await client.start();
  const notify = (method: string, params: unknown) => client.sendRequest('test/notify', { method, params });
  const status = (type: string, message?: string) => notify('language/status', { type, message });
  return { client, notify, status };
}

function createPluginHarness(settingsMap: Record<string, unknown>, storagePath: string) {
  let registeredTool: any = null;
  const hooks = new Map<string, Array<(input: any, output: any) => Promise<void>>>();

  const context = {
    logger: silentLogger,
    storagePath,
    settings: {
      get: (key: string, fallback?: unknown) => (key in settingsMap ? settingsMap[key] : fallback),
    },
    tools: {
      register: (_id: string, def: any) => {
        registeredTool = def;
        return { dispose: () => {} };
      },
    },
    events: {
      on: (event: string, fn: (input: any, output: any) => Promise<void>) => {
        const list = hooks.get(event) ?? [];
        list.push(fn);
        hooks.set(event, list);
        return { dispose: () => {} };
      },
    },
    commands: {
      register: () => ({ dispose: () => {} }),
    },
    ui: {
      showNotification: () => {},
    },
  };

  return {
    context,
    getTool: () => registeredTool,
    emit: async (event: string, input: any, output: any) => {
      for (const fn of hooks.get(event) ?? []) {
        await fn(input, output);
      }
    },
  };
}

describe('plugin settings and workspace isolation', () => {
  it('uses manifest bounds and preserves false and zero settings', () => {
    const values: Record<string, unknown> = {
      autoDiagnostics: false, indexingWaitTimeoutMs: 0, jdtlsMaxInstances: 99,
      jdtlsJavaHome: '  ~/my jdk  ', autoDiagnosticsSeverity: 'invalid',
    };
    const cfg = readConfig({ get: (key) => values[key] });
    assert.equal(cfg.autoDiagnostics, false);
    assert.equal(cfg.indexingWaitTimeoutMs, 0);
    assert.equal(cfg.jdtlsMaxInstances, 16);
    assert.equal(cfg.jdtlsJavaHome, '~/my jdk');
    assert.equal(cfg.autoDiagnosticsSeverity, 'warning');
    assert.equal(cfg.initTimeoutMs, 60000);
  });

  it('never borrows another thread’s directory or a stale path for relative tools', async (t) => {
    const h = createPluginHarness({ injectSystemPrompt: false }, import.meta.dirname);
    const plugin = await activate(h.context);
    t.after(() => plugin.dispose());
    const workspace = path.resolve('project A');
    const systemPrompt = `WORKING DIRECTORY - Your working directory for this conversation is: ${workspace}.`;
    await h.emit('chat.system.transform', { threadId: 'A', systemPrompt }, {});
    const args = { action: 'diagnostics', file: 'relative.ts' };
    const inject = async (threadId: string) => {
      const out: any = {};
      await h.emit('tool.willExecute', { tool: 'plugin--alma-lsp--lsp', args, context: { threadId } }, out);
      return out.args?.workspace;
    };
    assert.equal(await inject('A'), workspace);
    assert.equal(await inject('B'), undefined);
    assert.match(await h.getTool().execute(args, { threadId: '' }), /absolute file or workspace/);
    assert.match(await h.getTool().execute({ action: 'workspace_symbols' }), /absolute file or workspace/);
    assert.match(await h.getTool().execute({ ...args, workspace }), /File not found: .*project A/);
    await h.emit('chat.system.transform', { threadId: 'A', systemPrompt: 'No directory' }, {});
    assert.equal(await inject('A'), undefined);
  });
});

describe('initialize timeout, indexing readiness wait, and wait_for_ready', () => {
  it('declares initTimeoutMs (60s default) and indexingWaitTimeoutMs (30s default) in manifest.json', async () => {
    const manifestPath = path.resolve(import.meta.dirname, '..', 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    const props = manifest.contributes.configuration.properties;
    const keys = Object.keys(props);

    assert.equal(props.initTimeoutMs.type, 'number');
    assert.equal(props.initTimeoutMs.default, 60000);
    assert.equal(props.initTimeoutMs.minimum, 5000);
    assert.equal(props.initTimeoutMs.maximum, 300000);

    assert.equal(props.indexingWaitTimeoutMs.type, 'number');
    assert.equal(props.indexingWaitTimeoutMs.default, 30000);
    assert.equal(props.indexingWaitTimeoutMs.minimum, 0);
    assert.equal(props.indexingWaitTimeoutMs.maximum, 300000);

    const reqIdx = keys.indexOf('requestTimeoutMs');
    assert.equal(keys[reqIdx + 1], 'initTimeoutMs');
    assert.equal(keys[reqIdx + 2], 'indexingWaitTimeoutMs');
  });

  it('reports only safe startup reasons, including split jdtls Java 21 launcher errors', async () => {
    const logs: string[] = [];
    const log = (...args: unknown[]) => { logs.push(args.join(' ')); };
    for (const known of [true, false]) {
      const script = `
        process.stderr.write('TOKEN=secret arbitrary stderr ${known ? 'Exception: jdtls requires at ' : ''}');
        setTimeout(() => {
          process.stderr.write('least Java 21\\nJAVA_HOME=/secret/path', () => process.exit(1));
        }, 10);
      `;
      const client = new LspClient({
        preset: BUILTIN_PRESETS.find((p) => p.id === 'jdtls')!,
        executable: process.execPath,
        args: ['-e', script],
        workspaceRoot: os.tmpdir(),
        envPath: buildEnrichedPath(),
        logger: { info: log, debug: log, warn: log, error: log },
        requestTimeoutMs: 5000,
      });
      await assert.rejects(client.start(), (err: Error) => {
        assert.match(err.message, known ? /jdtls requires Java 21.*jdtlsJavaHome/ : /exited .*code=1/);
        assert.doesNotMatch(err.message, /secret|TOKEN|JAVA_HOME|arbitrary stderr/);
        assert.ok(err.message.length < 150);
        return true;
      });
      assert.equal(client.isAlive, false);
    }
    assert.doesNotMatch(logs.join('\n'), /secret|TOKEN|JAVA_HOME|arbitrary stderr/);
  });

  it('uses initTimeoutMs independently of requestTimeoutMs and cleans up pool slot on init timeout', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-init-to-'));
    const storage = path.join(tmpRoot, 'storage');
    const mockScript = await createMockLspScript(tmpRoot);
    const javaDir = path.join(tmpRoot, 'java-proj');
    await fs.mkdir(javaDir, { recursive: true });
    await fs.writeFile(path.join(javaDir, 'pom.xml'), '<project/>');
    const javaFile = path.join(javaDir, 'App.java');
    await fs.writeFile(javaFile, 'class App {}\n');

    try {
      // 1. requestTimeoutMs (60ms) < initDelayMs (220ms) < initTimeoutMs (2000ms) -> succeeds!
      const presetOk: ServerPreset = {
        id: 'mock-ok',
        command: process.execPath,
        args: [mockScript, JSON.stringify({ initDelayMs: 220 })],
        extensions: ['.mock'],
        languageIds: { '.mock': 'mock' },
        rootMarkers: ['.git'],
      };
      const clientOk = new LspClient({
        preset: presetOk,
        executable: process.execPath,
        args: presetOk.args,
        workspaceRoot: tmpRoot,
        envPath: buildEnrichedPath(),
        logger: silentLogger,
        requestTimeoutMs: 60,
        initTimeoutMs: 2000,
      });
      try {
        await clientOk.start();
        assert.equal(clientOk.isAlive, true);
        assert.equal(clientOk.isReady, true);
      } finally {
        await clientOk.shutdown();
      }

      // 2. initDelayMs (1500ms) > initTimeoutMs (120ms) with large requestTimeoutMs (5000ms) -> times out and releases jdtls pool slot
      const cfg = makeConfig({
        requestTimeoutMs: 5000,
        initTimeoutMs: 120,
        jdtlsMaxInstances: 1,
        servers: {
          jdtls: {
            command: process.execPath,
            args: [mockScript, JSON.stringify({ initDelayMs: 1500 })],
          },
        },
      });
      const manager = new LspManager(() => cfg, storage, silentLogger);
      try {
        await assert.rejects(
          () => manager.getClientForFile(javaFile),
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.match(msg, /initialize handshake timed out after 120ms/i);
            assert.match(msg, /server process stopped/i);
            assert.doesNotMatch(msg, /still indexing|in background/i);
            return true;
          },
        );
        const stats = manager.getServerPoolStats('jdtls')!;
        assert.equal(stats.occupied, 0, 'pool slot must be released after initialize timeout');
      } finally {
        await manager.shutdownAll();
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('semantic queries wait for indexing, continue immediately when ready, and return progress without killing on timeout', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-idx-wait-'));
    const storage = path.join(tmpRoot, 'storage');
    const mockScript = await createMockLspScript(tmpRoot);
    const projDir = path.join(tmpRoot, 'proj');
    await fs.mkdir(projDir, { recursive: true });
    const filePath = path.join(projDir, 'sample.mock');
    await fs.writeFile(filePath, 'hello world\n');

    // A) Indexing takes 600ms, indexingWaitTimeoutMs is 150ms -> times out with progress & keeps server alive, then succeeds once ready
    const settings: Record<string, unknown> = {
      indexingWaitTimeoutMs: 150,
      servers: {
        mock: {
          command: process.execPath,
          args: [mockScript, JSON.stringify({ mode: 'progress', indexDelayMs: 600, startIndexingOnInit: true })],
          extensions: ['.mock'],
          rootMarkers: ['sample.mock'],
        },
      },
    };

    const harness = createPluginHarness(settings, storage);
    const plugin = await activate(harness.context);
    try {
      const tool = harness.getTool();
      const timedOutMsg: string = await tool.execute({
        action: 'definition',
        file: filePath,
        line: 1,
        column: 1,
      });
      assert.match(timedOutMsg, /still indexing\/importing/i);
      assert.match(timedOutMsg, /Indexing workspace/i);
      assert.doesNotMatch(timedOutMsg, /No definition found/i);

      // Server must still be alive in background
      const statusText: string = await tool.execute({ action: 'status' });
      assert.match(statusText, /mock \[pid=\d+, alive,/);

      // Now wait_for_ready with generous timeout finishes early once 600ms indexing completes
      const waitStart = Date.now();
      const readyMsg: string = await tool.execute({
        action: 'wait_for_ready',
        file: filePath,
        timeout_ms: 5000,
      });
      const waitElapsed = Date.now() - waitStart;
      assert.match(readyMsg, /LSP mock is ready/);
      assert.ok(waitElapsed < 3000, `expected early wakeup when indexing ends, waited ${waitElapsed}ms`);

      // Subsequent definition query succeeds immediately
      const defResult: string = await tool.execute({
        action: 'definition',
        file: filePath,
        line: 1,
        column: 1,
      });
      assert.match(defResult, /sample\.mock:1:1/);
    } finally {
      await plugin.dispose();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('keeps jdtls waiters pending through Started (Ready), Starting and progress ending before ServiceReady', async (t) => {
    const { client, status, notify } = await startControlledClient(t);
    await status('Starting', 'Initializing');
    const first = client.waitForReady(5000);
    await status('Started', 'Ready');
    assert.equal(client.hasInFlightWork, true, 'Started must not wake the existing waiter');
    assert.equal(client.isReady, false);
    assert.equal(client.isBusy, true);
    assert.equal(client.isEvictable, false);
    const poll = await client.waitForReady(0);
    assert.equal(poll.state, 'timeout');
    assert.equal(poll.status, 'Started');
    assert.equal(poll.progress, 'Started (Ready) | waiting for ServiceReady');

    const second = client.waitForReady(5000);
    await status('Starting');
    assert.equal(client.getProgressSummary(), 'Starting');
    await notify('language/progressReport', { id: 'import', task: 'Import', complete: false });
    await notify('language/progressReport', { id: 'import', complete: true });
    assert.equal((await client.waitForReady(0)).state, 'timeout');
    await status('ServiceReady');
    for (const result of await Promise.all([first, second])) {
      assert.equal(result.state, 'ready');
      assert.equal(result.status, 'ServiceReady');
    }
    assert.equal(client.hasInFlightWork, false);
    assert.equal(client.isEvictable, true);
  });

  it('requires all jdtls and LSP progress to finish, and rechecks later progress and status', async (t) => {
    const { client, status, notify } = await startControlledClient(t);
    const waiting = client.waitForReady(5000);
    await notify('language/progressReport', { id: '1', task: 'Import', totalWork: 4, workDone: 1, complete: false });
    await notify('$/progress', { token: '1', value: { kind: 'begin', title: 'Index' } });
    await status('ServiceReady');
    assert.equal(client.isReady, false);
    assert.equal(client.isBusy, true);
    await notify('$/progress', { token: '1', value: { kind: 'end' } });
    const poll = await client.waitForReady(0);
    assert.equal(poll.state, 'timeout');
    assert.equal(poll.progress, 'ServiceReady | Import (25%)');
    assert.equal(client.hasInFlightWork, true);
    await notify('language/progressReport', { id: '1', complete: true });
    const result = await waiting;
    assert.equal(result.state, 'ready');
    assert.equal(result.progress, 'ServiceReady');
    assert.equal(client.isReady, true);

    await notify('$/progress', { token: 2, value: { kind: 'begin', title: 'Rebuild' } });
    assert.equal(client.isReady, false);
    const again = client.waitForReady(5000);
    await status('Starting');
    await notify('$/progress', { token: 2, value: { kind: 'end' } });
    await status('Started', 'Ready');
    assert.equal(client.hasInFlightWork, true);
    await status('ServiceReady');
    assert.equal((await again).state, 'ready');
    assert.equal((await client.waitForReady(0)).state, 'ready');
  });

  it('times out on Started alone and reports a later jdtls Error without reusing Ready as the error', async (t) => {
    const { client, status } = await startControlledClient(t);
    await status('Started', 'Ready');
    const timeout = await client.waitForReady(1);
    assert.equal(timeout.state, 'timeout');
    assert.equal(timeout.ready, false);
    assert.equal(client.hasInFlightWork, false);
    assert.equal(client.isAlive, true);
    const waiting = client.waitForReady(5000);
    await status('Error');
    for (const result of [await waiting, await client.waitForReady(0)]) {
      assert.equal(result.state, 'error');
      assert.equal(result.ready, false);
      assert.equal(result.error, 'LSP jdtls reported an error status');
      assert.equal(result.progress, 'Error');
    }
    assert.equal(client.isBusy, false);
    assert.equal(client.isReady, false);
  });

  it('reclaims Started-only jdtls after idle, but protects progress, waiters and overlapping leases', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-idle-'));
    const cfg = makeConfig({
      idleTimeoutMs: 30_000,
      jdtlsMaxInstances: 1,
      servers: { jdtls: { command: process.execPath, args: [await createMockLspScript(root), '{}'] } },
    });
    const manager = new LspManager(() => cfg, root, silentLogger);
    t.after(async () => {
      await manager.shutdownAll();
      await fs.rm(root, { recursive: true, force: true });
    });
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'pom.xml'), '');
    const file = path.join(other, 'Other.java');
    const { client } = (await manager.getClientForFile(path.join(root, 'App.java'), root))!;
    const notify = (method: string, params: unknown) => client.sendRequest('test/notify', { method, params });
    await notify('language/status', { type: 'Started', message: 'Ready' });
    assert.equal(client.isReady, false);
    await assert.rejects(manager.getClientForFile(file), /concurrency limit/);
    await notify('$/progress', { token: 1, value: { kind: 'begin' } });
    t.mock.timers.tick(30_000);
    await assert.rejects(manager.getClientForFile(file), /concurrency limit/);
    await notify('$/progress', { token: 1, value: { kind: 'end' } });
    const waiting = client.waitForReady(5000);
    t.mock.timers.tick(30_000);
    assert.equal(client.isAlive, true);
    await notify('language/status', { type: 'ServiceReady' });
    assert.equal((await waiting).ready, true);
    const release = client.acquireLease!();
    const second = client.acquireLease!();
    release();
    release();
    assert.equal(client.isEvictable, false);
    await assert.rejects(manager.getClientForFile(file), /concurrency limit/);
    await notify('language/status', { type: 'Started' });
    t.mock.timers.tick(30_000);
    assert.equal(client.isAlive, true);
    second();
    assert.equal(client.hasInFlightWork, false);
    t.mock.timers.tick(30_000);
    assert.equal(client.isAlive, false);

    // Admission can reclaim a stale Started client before the next reaper tick.
    const replacement = (await manager.getClientForFile(file))!.client;
    await replacement.sendRequest('test/notify', { method: 'language/status', params: { type: 'Started' } });
    cfg.idleTimeoutMs = 1000;
    t.mock.timers.tick(1000);
    assert.equal(replacement.isAlive, true);
    await manager.getClientForFile(path.join(root, 'App.java'), root);
    assert.equal(replacement.isAlive, false);
  });

  it('wakes readiness waiters immediately on signal-only process exit', async (t) => {
    const { client } = await startControlledClient(t);
    const waiting = client.waitForReady(5000);
    process.kill(client.pid!, 'SIGKILL');
    const result = await waiting;
    assert.equal(result.state, 'exited');
    assert.match(result.error!, /SIGKILL/);
    assert.equal(client.isAlive, false);
  });

  it('still accepts Started without ServiceReady for other servers', async (t) => {
    const { client, status } = await startControlledClient(t, 'gopls');
    await status('Starting');
    const waiting = client.waitForReady(5000);
    await status('Started', 'Ready');
    assert.equal((await waiting).state, 'ready');
    assert.equal(client.isReady, true);
    assert.equal(client.isBusy, false);
  });

  it('supports jdtls status/progress, error wakeup, exit wakeup, and servers without progress events', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-jdtls-ready-'));
    const storage = path.join(tmpRoot, 'storage');
    const mockScript = await createMockLspScript(tmpRoot);
    const projDir = path.join(tmpRoot, 'proj');
    await fs.mkdir(projDir, { recursive: true });
    const javaFile = path.join(projDir, 'Main.java');
    await fs.writeFile(javaFile, 'class Main {}\n');
    const plainFile = path.join(projDir, 'plain.noprogress');
    await fs.writeFile(plainFile, 'plain\n');

    // 1. Server with NO progress events -> immediate ready
    const hPlain = createPluginHarness(
      {
        indexingWaitTimeoutMs: 5000,
        servers: {
          plain: {
            command: process.execPath,
            args: [mockScript, JSON.stringify({ mode: 'none' })],
            extensions: ['.noprogress'],
            rootMarkers: ['plain.noprogress'],
          },
        },
      },
      storage,
    );
    const pPlain = await activate(hPlain.context);
    try {
      const t0 = Date.now();
      const res: string = await hPlain.getTool().execute({
        action: 'definition',
        file: plainFile,
        line: 1,
        column: 1,
      });
      assert.match(res, /plain\.noprogress:1:1/);
      assert.ok(Date.now() - t0 < 1500);
    } finally {
      await pPlain.dispose();
    }

    // 2. jdtls-style language/status Error wakes wait_for_ready immediately
    const hErr = createPluginHarness(
      {
        indexingWaitTimeoutMs: 5000,
        servers: {
          jdtls: {
            command: process.execPath,
            args: [mockScript, JSON.stringify({ mode: 'jdtls', errorAfterMs: 120, startIndexingOnInit: true })],
          },
        },
      },
      storage,
    );
    const pErr = await activate(hErr.context);
    try {
      const t0 = Date.now();
      const res: string = await hErr.getTool().execute({
        action: 'wait_for_ready',
        file: javaFile,
        timeout_ms: 5000,
      });
      assert.match(res, /reported an error/i);
      assert.match(res, /Gradle import failed/i);
      assert.ok(Date.now() - t0 < 2000, 'error status should wake waiter immediately');
    } finally {
      await pErr.dispose();
    }

    // 3. Server crash during indexing wakes concurrent wait_for_ready callers cleanly
    const hCrash = createPluginHarness(
      {
        indexingWaitTimeoutMs: 5000,
        servers: {
          crasher: {
            command: process.execPath,
            args: [mockScript, JSON.stringify({ mode: 'progress', crashAfterMs: 120, startIndexingOnInit: true })],
            extensions: ['.crash'],
            rootMarkers: ['Main.java'],
          },
        },
      },
      storage,
    );
    const crashFile = path.join(projDir, 'test.crash');
    await fs.writeFile(crashFile, 'x\n');
    const pCrash = await activate(hCrash.context);
    try {
      const [r1, r2] = await Promise.all([
        hCrash.getTool().execute({ action: 'wait_for_ready', file: crashFile, timeout_ms: 5000 }),
        hCrash.getTool().execute({ action: 'wait_for_ready', file: crashFile, timeout_ms: 5000 }),
      ]);
      assert.match(r1, /exited while waiting for readiness/i);
      assert.match(r2, /exited while waiting for readiness/i);
    } finally {
      await pCrash.dispose();
    }

    // 4. jdtls ServiceReady combined with active 7% progress must stay busy/waiting until progress finishes
    const hServiceReadyBusy = createPluginHarness(
      {
        indexingWaitTimeoutMs: 120,
        servers: {
          jdtls: {
            command: process.execPath,
            args: [
              mockScript,
              JSON.stringify({
                mode: 'jdtls',
                serviceReadyWhileIndexing: true,
                indexDelayMs: 450,
                startIndexingOnInit: true,
              }),
            ],
          },
        },
      },
      storage,
    );
    const pServiceReadyBusy = await activate(hServiceReadyBusy.context);
    try {
      const busyMsg: string = await hServiceReadyBusy.getTool().execute({
        action: 'definition',
        file: javaFile,
        line: 1,
        column: 1,
      });
      assert.match(busyMsg, /still indexing\/importing/i);
      assert.match(busyMsg, /ServiceReady/);
      assert.match(busyMsg, /7%/);

      const readyMsg: string = await hServiceReadyBusy.getTool().execute({
        action: 'wait_for_ready',
        file: javaFile,
        timeout_ms: 3000,
      });
      assert.match(readyMsg, /LSP jdtls is ready/);

      const defRes: string = await hServiceReadyBusy.getTool().execute({
        action: 'definition',
        file: javaFile,
        line: 1,
        column: 1,
      });
      assert.match(defRes, /Main\.java:1:1/);
    } finally {
      await pServiceReadyBusy.dispose();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('skips Edit/Write auto-diagnostics during cold start and indexing, then syncs and reports once ready', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-edit-hook-'));
    const storage = path.join(tmpRoot, 'storage');
    const mockScript = await createMockLspScript(tmpRoot);
    const projDir = path.join(tmpRoot, 'proj');
    await fs.mkdir(projDir, { recursive: true });
    const filePath = path.join(projDir, 'doc.mock');
    await fs.writeFile(filePath, 'DIAG_ERROR initial\n');

    const harness = createPluginHarness(
      {
        autoDiagnostics: true,
        autoDiagnosticsTimeoutMs: 1000,
        autoDiagnosticsDebounceMs: 60,
        indexingWaitTimeoutMs: 5000,
        servers: {
          mock: {
            command: process.execPath,
            args: [
              mockScript,
              JSON.stringify({ mode: 'progress', initDelayMs: 250, indexDelayMs: 250, startIndexingOnInit: true }),
            ],
            extensions: ['.mock'],
            rootMarkers: ['doc.mock'],
          },
        },
      },
      storage,
    );

    const plugin = await activate(harness.context);
    try {
      // 1. Cold start Edit: must return immediately without waiting for 250ms init + 250ms indexing
      const t0 = Date.now();
      const out1: any = { result: 'Edited file' };
      await harness.emit(
        'tool.didExecute',
        { tool: 'Edit', args: { file_path: filePath }, context: { workspacePath: projDir } },
        out1,
      );
      const elapsedCold = Date.now() - t0;
      assert.equal(out1.result, 'Edited file', 'cold-start edit should skip autoDiagnostics');
      assert.ok(elapsedCold < 150, `cold-start edit must not block, took ${elapsedCold}ms`);

      // 2. Wait for background warmup + indexing to finish via wait_for_ready (without passing file!)
      const readyRes: string = await harness.getTool().execute({
        action: 'wait_for_ready',
        workspace: projDir,
        timeout_ms: 5000,
      });
      assert.match(readyRes, /LSP mock is ready/);

      // 3. Edit after ready: updates disk content and receives diagnostics from synced document
      await fs.writeFile(filePath, 'DIAG_ERROR updated after ready\n');
      const out2: any = { result: 'Edited file again' };
      await harness.emit(
        'tool.didExecute',
        { tool: 'Edit', args: { file_path: filePath }, context: { workspacePath: projDir } },
        out2,
      );
      assert.match(out2.result, /Synthetic error from synced content/);
    } finally {
      await plugin.dispose();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('verifies wait_for_ready and definition against real local gopls when installed', async () => {
    const realGopls = resolveExecutable('gopls', buildEnrichedPath());
    if (!realGopls) return;

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-real-gopls-'));
    const storage = path.join(tmpRoot, 'storage');
    const goDir = path.join(tmpRoot, 'go-proj');
    await fs.mkdir(goDir, { recursive: true });
    await fs.writeFile(path.join(goDir, 'go.mod'), 'module example.com/readiness\n\ngo 1.22\n');
    const goFile = path.join(goDir, 'main.go');
    await fs.writeFile(
      goFile,
      'package main\n\nfunc greet() string { return "hi" }\n\nfunc main() { _ = greet() }\n',
    );

    const harness = createPluginHarness({ initTimeoutMs: 60000, indexingWaitTimeoutMs: 30000 }, storage);
    const plugin = await activate(harness.context);
    try {
      const readyRes: string = await harness.getTool().execute({
        action: 'wait_for_ready',
        file: goFile,
        timeout_ms: 15000,
      });
      assert.match(readyRes, /LSP gopls is ready/);

      const defRes: string = await harness.getTool().execute({
        action: 'definition',
        file: goFile,
        line: 5,
        column: 20,
      });
      assert.match(defRes, /main\.go:3:6/);
    } finally {
      await plugin.dispose();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
