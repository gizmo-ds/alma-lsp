import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import type { LspClientOptions } from '../lsp-client.ts';
import { LspManager, type ManagedLspClient } from '../manager.ts';
import { BUILTIN_SERVER_PATH_KEYS, expandHomePath, getMergedPresets } from '../servers.ts';
import { readConfig } from '../config.ts';
import type { PluginConfig } from '../types.ts';

function makeConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return { ...readConfig(), ...overrides };
}

const silentLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function makeFakeClient(opts: LspClientOptions): ManagedLspClient {
  return {
    preset: opts.preset,
    workspaceRoot: opts.workspaceRoot,
    pid: 9999,
    isAlive: true,
    idleMs: 0,
    lastUsedAt: Date.now(),
    status: 'ready',
    isBusy: false,
    isReady: true,
    hasInFlightWork: false,
    isEvictable: true,
    openDocumentCount: 0,
    totalDiagnosticCount: 0,
    getProgressSummary: () => 'ready',
    waitForReady: async () => ({ ready: true, state: 'ready', elapsedMs: 0, status: 'ready', progress: 'ready' }),
    touch: () => {},
    start: async () => {},
    shutdown: async () => {},
    syncDocument: async () => ({ uri: '', changed: false }),
    getCachedDiagnostics: () => [],
    getDiagnostics: async () => [],
    sendRequest: async () => null as any,
    sendNotification: () => {},
  };
}

describe('per-LSP binary path settings', () => {
  it('exposes all built-in path settings in manifest.json with empty defaults and adjacent jdtls options', async () => {
    const manifestPath = path.resolve(import.meta.dirname, '..', 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    const props = manifest.contributes.configuration.properties;
    const keys = Object.keys(props);

    for (const settingKey of Object.values(BUILTIN_SERVER_PATH_KEYS)) {
      assert.ok(props[settingKey], `manifest should declare ${settingKey}`);
      assert.equal(props[settingKey].type, 'string');
      assert.equal(props[settingKey].default, '');
    }

    // General settings appear before LSP-specific settings, and all jdtls options are adjacent
    const jdtlsIdx = keys.indexOf('jdtlsPath');
    assert.ok(jdtlsIdx > keys.indexOf('injectSystemPrompt'));
    assert.equal(keys[jdtlsIdx + 1], 'jdtlsMaxInstances');
    assert.equal(keys[jdtlsIdx + 2], 'jdtlsMaxHeap');
    assert.equal(keys[jdtlsIdx + 3], 'jdtlsJavaHome');
    assert.equal(props.jdtlsJavaHome.type, 'string');
    assert.equal(props.jdtlsJavaHome.default, '');
    assert.equal(keys[keys.length - 1], 'servers');
  });

  it('prefers dedicated *Path over servers.<id>.command and PATH, supports spaces & ~/, and restores on clear', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-path-'));
    const storage = path.join(tmpRoot, 'storage');
    const spacedDir = path.join(tmpRoot, 'my tools with spaces');
    await fs.mkdir(spacedDir, { recursive: true });

    const customGopls = path.join(spacedDir, 'custom gopls');
    const overrideGopls = path.join(spacedDir, 'override gopls');
    await fs.writeFile(customGopls, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await fs.writeFile(overrideGopls, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const goDir = path.join(tmpRoot, 'go-proj');
    await fs.mkdir(goDir, { recursive: true });
    await fs.writeFile(path.join(goDir, 'go.mod'), 'module example.com/p\n\ngo 1.22\n');
    const goFile = path.join(goDir, 'main.go');
    await fs.writeFile(goFile, 'package main\n');

    let currentConfig = makeConfig({
      goplsPath: customGopls,
      servers: {
        gopls: { command: overrideGopls, args: ['serve', '-rpc.trace'] },
      },
    });

    const launched: LspClientOptions[] = [];
    const manager = new LspManager(
      () => currentConfig,
      storage,
      silentLogger,
      (opts) => {
        launched.push(opts);
        return makeFakeClient(opts);
      },
    );

    try {
      // 1. Dedicated goplsPath wins over servers.gopls.command, while preserving custom args
      const detected1 = manager.detectAvailableServers().find((s) => s.id === 'gopls')!;
      assert.equal(detected1.executable, customGopls);
      assert.equal(detected1.error, undefined);

      await manager.getClientForFile(goFile);
      assert.equal(launched.length, 1);
      assert.equal(launched[0].executable, customGopls);
      assert.deepEqual(launched[0].args, ['serve', '-rpc.trace']);

      // 2. Clearing goplsPath restores servers.gopls.command
      await manager.restartAll();
      currentConfig = makeConfig({
        goplsPath: '',
        servers: {
          gopls: { command: overrideGopls, args: ['serve', '-rpc.trace'] },
        },
      });
      const detected2 = manager.detectAvailableServers().find((s) => s.id === 'gopls')!;
      assert.equal(detected2.executable, overrideGopls);
      await manager.getClientForFile(goFile);
      assert.equal(launched[1].executable, overrideGopls);

      // 3. Clearing both restores default PATH resolution
      await manager.restartAll();
      currentConfig = makeConfig({ goplsPath: '', servers: {} });
      const detected3 = manager.detectAvailableServers().find((s) => s.id === 'gopls')!;
      assert.equal(detected3.command, 'gopls');
      assert.equal(detected3.error, undefined);

      // 4. Tilde expansion works
      assert.equal(expandHomePath('~/bin/my lsp'), path.join(os.homedir(), 'bin/my lsp'));
    } finally {
      await manager.shutdownAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('pins the launcher JVM only for jdtls and respects explicit --java-executable args', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-jdk-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const home = path.join(root, 'JDK 25');
    const java = path.join(home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
    await fs.mkdir(path.dirname(java), { recursive: true });
    const cfg = makeConfig({ jdtlsJavaHome: home, jdtlsPath: process.execPath, goplsPath: process.execPath });
    const launched: LspClientOptions[] = [];
    const manager = new LspManager(() => cfg, root, silentLogger, (opts) => {
      launched.push(opts);
      return makeFakeClient(opts);
    });
    t.after(() => manager.shutdownAll());
    const startJava = () => manager.getClientForFile(path.join(root, 'Main.java'));

    await manager.getClientForFile(path.join(root, 'main.go'));
    assert.deepEqual(launched[0].args, ['serve']);
    await assert.rejects(startJava, /jdtlsJavaHome.*file does not exist/);
    await fs.writeFile(java, '', { mode: 0o755 });
    cfg.jdtlsJavaHome = `  ${home}  `;
    await startJava();
    assert.equal(launched[1].args[0], `--java-executable=${java}`);
    assert.equal(launched[1].args[1], '-data');

    for (const args of [['--java-executable', java], [`--java-executable=${java}`], []]) {
      await manager.restartAll();
      cfg.servers.jdtls = { args };
      cfg.jdtlsJavaHome = args.length ? path.join(root, 'missing') : '   ';
      await startJava();
      assert.deepEqual(launched.at(-1)!.args.slice(0, -2), args);
    }
  });

  it('preserves disabled state and jdtls resource args when jdtlsPath is set', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-jdtls-path-'));
    const storage = path.join(tmpRoot, 'storage');
    const customJdtls = path.join(tmpRoot, 'my jdtls');
    await fs.writeFile(customJdtls, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const javaDir = path.join(tmpRoot, 'java-proj');
    await fs.mkdir(javaDir, { recursive: true });
    await fs.writeFile(path.join(javaDir, 'build.gradle'), '');
    const javaFile = path.join(javaDir, 'App.java');
    await fs.writeFile(javaFile, 'class App {}\n');

    try {
      // Disabled server stays disabled even when path setting is filled
      const disabledPresets = getMergedPresets(
        { jdtls: { disabled: true } },
        { jdtlsPath: customJdtls },
      );
      assert.equal(disabledPresets.some((p) => p.id === 'jdtls'), false);

      // Enabled jdtls with jdtlsPath + jdtlsMaxHeap keeps --jvm-arg=-Xmx and -data
      const launched: LspClientOptions[] = [];
      const manager = new LspManager(
        () => makeConfig({ jdtlsPath: customJdtls, jdtlsMaxHeap: '2G', jdtlsMaxInstances: 1 }),
        storage,
        silentLogger,
        (opts) => {
          launched.push(opts);
          return makeFakeClient(opts);
        },
      );
      try {
        await manager.getClientForFile(javaFile);
        assert.equal(launched.length, 1);
        assert.equal(launched[0].executable, customJdtls);
        assert.ok(launched[0].args.includes('--jvm-arg=-Xmx2G'));
        assert.ok(launched[0].args.includes('-data'));
      } finally {
        await manager.shutdownAll();
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('reports explicit error without falling back to PATH when configured binary path is unavailable', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-invalid-path-'));
    const storage = path.join(tmpRoot, 'storage');
    const goDir = path.join(tmpRoot, 'go-proj');
    await fs.mkdir(goDir, { recursive: true });
    await fs.writeFile(path.join(goDir, 'go.mod'), 'module example.com/err\n\ngo 1.22\n');
    const goFile = path.join(goDir, 'main.go');
    await fs.writeFile(goFile, 'package main\n');

    const missingPath = path.join(tmpRoot, 'does-not-exist', 'gopls');
    const nonExecPath = path.join(tmpRoot, 'not-executable-gopls');
    await fs.writeFile(nonExecPath, '#!/bin/sh\n', { mode: 0o644 });

    let cfg = makeConfig({ goplsPath: missingPath });
    const manager = new LspManager(() => cfg, storage, silentLogger, (opts) => makeFakeClient(opts));

    try {
      // Missing path: must NOT fall back to PATH gopls
      const infoMissing = manager.detectAvailableServers().find((s) => s.id === 'gopls')!;
      assert.equal(infoMissing.executable, null);
      assert.match(infoMissing.error ?? '', /goplsPath.*file does not exist/);
      await assert.rejects(() => manager.getClientForFile(goFile), /goplsPath.*file does not exist/);

      // Non-executable file
      cfg = makeConfig({ goplsPath: nonExecPath });
      const infoNonExec = manager.detectAvailableServers().find((s) => s.id === 'gopls')!;
      assert.equal(infoNonExec.executable, null);
      assert.match(infoNonExec.error ?? '', /goplsPath.*not executable/);
      await assert.rejects(() => manager.getClientForFile(goFile), /goplsPath.*not executable/);

      // Directory path
      cfg = makeConfig({ goplsPath: tmpRoot });
      await assert.rejects(() => manager.getClientForFile(goFile), /goplsPath.*not a file/);
    } finally {
      await manager.shutdownAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('spawns a real LSP binary from a path containing spaces without using a shell', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-real-space-'));
    const storage = path.join(tmpRoot, 'storage');
    const probeMgr = new LspManager(() => makeConfig(), storage, silentLogger);
    const realGopls = probeMgr.detectAvailableServers().find((s) => s.id === 'gopls')?.executable;
    await probeMgr.shutdownAll();
    if (!realGopls) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
      return;
    }

    const spacedDir = path.join(tmpRoot, 'bin with spaces');
    await fs.mkdir(spacedDir, { recursive: true });
    const markerFile = path.join(tmpRoot, 'wrapper-invoked.txt');
    const wrapperPath = path.join(spacedDir, 'gopls wrapper');
    await fs.writeFile(
      wrapperPath,
      `#!/bin/sh\necho invoked > "${markerFile}"\nexec "${realGopls}" "$@"\n`,
      { mode: 0o755 },
    );

    const goDir = path.join(tmpRoot, 'go-proj');
    await fs.mkdir(goDir, { recursive: true });
    await fs.writeFile(path.join(goDir, 'go.mod'), 'module example.com/space\n\ngo 1.22\n');
    const goFile = path.join(goDir, 'main.go');
    await fs.writeFile(goFile, 'package main\n\nfunc main() {}\n');

    const manager = new LspManager(() => makeConfig({ goplsPath: wrapperPath }), storage, silentLogger);
    try {
      const resolved = await manager.getClientForFile(goFile);
      assert.ok(resolved?.client.isAlive, 'real gopls via spaced wrapper should initialize and stay alive');
      const invoked = (await fs.readFile(markerFile, 'utf8')).trim();
      assert.equal(invoked, 'invoked', 'override wrapper path must actually be executed');
    } finally {
      await manager.shutdownAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
