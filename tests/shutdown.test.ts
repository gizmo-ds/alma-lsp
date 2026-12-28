import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { LspClient } from '../lsp-client.ts';
import { LspManager } from '../manager.ts';
import { buildEnrichedPath } from '../servers.ts';
import { readConfig } from '../config.ts';
import type { ServerPreset } from '../types.ts';

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

const RECORDING_LSP_SOURCE = `
import * as fs from 'node:fs';
const cfg = JSON.parse(process.argv[2] || '{}');
const logFile = cfg.logFile;
let buf = Buffer.alloc(0);

function log(ev) {
  fs.appendFileSync(logFile, JSON.stringify(ev) + '\\n');
}

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const header = Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii');
  process.stdout.write(Buffer.concat([header, body]));
}

if (cfg.trapSigterm) {
  process.on('SIGTERM', () => {
    log({ event: 'sigterm-trapped' });
  });
} else {
  process.on('SIGTERM', () => {
    log({ event: 'sigterm' });
    process.exit(143);
  });
}

function handle(msg) {
  if (msg.method === 'initialize') {
    log({ event: 'initialize' });
    send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
    return;
  }
  if (msg.method === 'initialized') {
    log({ event: 'initialized' });
    return;
  }
  if (msg.method === 'shutdown') {
    log({ event: 'shutdown-received' });
    if (cfg.hangShutdown) return;
    setTimeout(() => {
      log({ event: 'shutdown-replied' });
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    }, cfg.shutdownReplyDelayMs || 0);
    return;
  }
  if (msg.method === 'exit') {
    log({ event: 'exit-received' });
    if (cfg.hangExit) return;
    setTimeout(() => {
      log({ event: 'clean-exit' });
      process.exit(0);
    }, cfg.exitDelayMs || 0);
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

async function readEvents(logFile: string): Promise<string[]> {
  try {
    const raw = await fs.readFile(logFile, 'utf8');
    return raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line).event as string);
  } catch {
    return [];
  }
}

function makePreset(scriptPath: string, cfg: Record<string, unknown>): ServerPreset {
  return {
    id: 'mock-shutdown',
    command: process.execPath,
    args: [scriptPath, JSON.stringify(cfg)],
    extensions: ['.mock'],
    languageIds: { '.mock': 'mock' },
    rootMarkers: ['.git'],
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('LspClient graceful shutdown sequence', () => {
  it('sends shutdown -> awaits response -> sends exit -> exits cleanly without SIGTERM and is idempotent under concurrency', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-shutdown-ok-'));
    const scriptPath = path.join(tmpRoot, 'server.mjs');
    const logFile = path.join(tmpRoot, 'events.jsonl');
    await fs.writeFile(scriptPath, RECORDING_LSP_SOURCE, 'utf8');

    const preset = makePreset(scriptPath, {
      logFile,
      shutdownReplyDelayMs: 60,
      exitDelayMs: 30,
    });
    const client = new LspClient({
      preset,
      executable: process.execPath,
      args: preset.args,
      workspaceRoot: tmpRoot,
      envPath: buildEnrichedPath(),
      logger: silentLogger,
      requestTimeoutMs: 5000,
    });

    try {
      await client.start();
      const pid = client.pid!;
      assert.ok(pid > 0);

      // Concurrent shutdown calls must be idempotent
      await Promise.all([client.shutdown(), client.shutdown(), client.shutdown()]);
      assert.equal(client.isAlive, false);
      assert.equal(isPidAlive(pid), false);

      const events = await readEvents(logFile);
      assert.deepEqual(events, [
        'initialize',
        'initialized',
        'shutdown-received',
        'shutdown-replied',
        'exit-received',
        'clean-exit',
      ]);
      assert.ok(!events.includes('sigterm'), 'clean shutdown must not send SIGTERM');
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('finishes default shutdown within Alma’s 3s quit budget even when SIGTERM is ignored', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-quit-'));
    const script = path.join(root, 'server.mjs');
    const logFile = path.join(root, 'events.jsonl');
    await fs.writeFile(script, RECORDING_LSP_SOURCE);
    const preset = makePreset(script, { logFile, hangShutdown: true, hangExit: true, trapSigterm: true });
    const client = new LspClient({
      preset, executable: process.execPath, args: preset.args, workspaceRoot: root,
      envPath: buildEnrichedPath(), logger: silentLogger, requestTimeoutMs: 5000,
    });
    t.after(async () => {
      await client.shutdown();
      await fs.rm(root, { recursive: true, force: true });
    });
    await client.start();
    const pid = client.pid!;
    const start = performance.now();
    await client.shutdown();
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 3000, `shutdown took ${elapsed}ms`);
    assert.equal(isPidAlive(pid), false);
    assert.ok((await readEvents(logFile)).includes('sigterm-trapped'));
  });

  it('escalates to SIGTERM and SIGKILL when a hung server ignores shutdown/exit and releases jdtls pool slot', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-shutdown-hang-'));
    const storage = path.join(tmpRoot, 'storage');
    const scriptPath = path.join(tmpRoot, 'server.mjs');
    const logFile = path.join(tmpRoot, 'events.jsonl');
    await fs.writeFile(scriptPath, RECORDING_LSP_SOURCE, 'utf8');

    const javaDir = path.join(tmpRoot, 'java-proj');
    await fs.mkdir(javaDir, { recursive: true });
    await fs.writeFile(path.join(javaDir, 'pom.xml'), '<project/>');
    const javaFile = path.join(javaDir, 'Main.java');
    await fs.writeFile(javaFile, 'class Main {}\n');

    const cfg = {
      ...readConfig(),
      requestTimeoutMs: 5000,
      initTimeoutMs: 5000,
      indexingWaitTimeoutMs: 5000,
      jdtlsMaxInstances: 1,
      servers: {
        jdtls: {
          command: process.execPath,
          args: [scriptPath, JSON.stringify({ logFile, hangShutdown: true, hangExit: true, trapSigterm: true })],
        },
      },
    };

    const manager = new LspManager(
      () => cfg,
      storage,
      silentLogger,
      (opts) =>
        new LspClient({
          ...opts,
          shutdownTimeoutMs: 80,
          exitTimeoutMs: 60,
          sigtermTimeoutMs: 80,
        }),
    );

    try {
      const resolved = await manager.getClientForFile(javaFile);
      assert.ok(resolved);
      const pid = resolved.client.pid!;
      assert.equal(manager.getServerPoolStats('jdtls')?.occupied, 1);

      await manager.restartAll();
      assert.equal(manager.getServerPoolStats('jdtls')?.occupied, 0);
      assert.equal(isPidAlive(pid), false, 'hung server trapping SIGTERM must be terminated by SIGKILL');

      const events = await readEvents(logFile);
      assert.ok(events.includes('shutdown-received'));
      assert.ok(events.includes('exit-received'));
      assert.ok(events.includes('sigterm-trapped'));
    } finally {
      await manager.shutdownAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
