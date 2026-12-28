import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  parseCompiledJavaIdentity,
  preferWorkspaceSourceLocations,
  resolveJdtlsDefinitionResult,
} from '../jdtls-source.ts';
import type { ManagedLspClient } from '../manager.ts';
import type { LspLocation } from '../types.ts';

function makeLocation(uri: string, line = 0, character = 0): LspLocation {
  return {
    uri,
    range: {
      start: { line, character },
      end: { line, character: character + 4 },
    },
  };
}

function makeStubClient(opts: {
  workspaceRoot: string;
  onSync?: (filePath: string) => void;
  onRequest?: (method: string, params?: unknown) => Promise<unknown>;
}): ManagedLspClient {
  return {
    preset: {
      id: 'jdtls',
      command: 'jdtls',
      args: [],
      extensions: ['.java'],
      languageIds: { '.java': 'java' },
      rootMarkers: ['settings.gradle'],
    },
    workspaceRoot: opts.workspaceRoot,
    pid: 1234,
    isAlive: true,
    idleMs: 0,
    lastUsedAt: Date.now(),
    status: 'ServiceReady',
    isBusy: false,
    isReady: true,
    hasInFlightWork: false,
    isEvictable: true,
    openDocumentCount: 0,
    totalDiagnosticCount: 0,
    getProgressSummary: () => 'ServiceReady',
    waitForReady: async () => ({
      ready: true,
      state: 'ready',
      elapsedMs: 0,
      status: 'ServiceReady',
      progress: 'ServiceReady',
    }),
    touch: () => {},
    start: async () => {},
    shutdown: async () => {},
    syncDocument: async (filePath: string) => {
      opts.onSync?.(filePath);
      return { uri: pathToFileURL(path.resolve(filePath)).toString(), changed: true };
    },
    getCachedDiagnostics: () => [],
    getDiagnostics: async () => [],
    sendRequest: (async (method: string, params?: unknown) => {
      if (opts.onRequest) return opts.onRequest(method, params);
      return null;
    }) as ManagedLspClient['sendRequest'],
    sendNotification: () => {},
  };
}

describe('jdtls workspace source preference for definitions', () => {
  it('prefers non-generated workspace .java source over .class, jdt://, and build/generated copies', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-jdtls-pref-'));
    try {
      const srcUri = pathToFileURL(path.join(tmpRoot, 'src/main/java/dev/aika/smsn/patch/PatchRegistry.java')).toString();
      const genUri = pathToFileURL(
        path.join(tmpRoot, 'versions/26.1.2-fabric/build/generated/stonecutter/main/java/dev/aika/smsn/patch/PatchRegistry.java'),
      ).toString();
      const clsUri = pathToFileURL(
        path.join(tmpRoot, 'versions/26.1.2-fabric/bin/main/dev/aika/smsn/patch/PatchRegistry.class'),
      ).toString();
      const jdtUri = 'jdt://contents/26.1.2-fabric/dev.aika.smsn.patch/PatchRegistry.class?=26.1.2-fabric';

      const mixed = [
        makeLocation(clsUri, 0, 0),
        makeLocation(jdtUri, 0, 0),
        makeLocation(genUri, 34, 33),
        makeLocation(srcUri, 34, 33),
      ];

      const preferred = preferWorkspaceSourceLocations(mixed, tmpRoot) as LspLocation[];
      assert.equal(preferred.length, 1);
      assert.equal(preferred[0].uri, srcUri);
      assert.equal(preferred[0].range.start.line, 34);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ranks implementation sources first without applying definition filtering to other targets', async () => {
    const root = '/tmp/impl';
    const client = makeStubClient({ workspaceRoot: root });
    const params = { textDocument: { uri: 'file:///tmp/impl/Base.java' }, position: { line: 1, character: 0 } };
    const local = makeLocation('file:///tmp/impl/src/main/java/app/Service.java', 7);
    const generated = makeLocation('file:///tmp/impl/build/generated/Adapter.java', 3);
    const jar = makeLocation('jdt://contents/lib.jar/dep/Service.class', 8);
    const compiled = makeLocation('file:///tmp/impl/bin/main/other/Service.class');
    const external = makeLocation('file:///other/Service.java', 9);
    const mixed = [jar, generated, compiled, external, local];
    assert.deepEqual(
      await resolveJdtlsDefinitionResult(client, 'textDocument/implementation', params, mixed, root),
      [local, generated, jar, compiled, external],
    );
    for (const method of ['textDocument/definition', 'textDocument/typeDefinition'] as const) {
      assert.deepEqual(await resolveJdtlsDefinitionResult(client, method, params, mixed, root), [local, external]);
    }
  });

  it('merges partial implementation retries by target URI and selection range, not filename', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-jdtls-impl-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'src/main/java/app/Service.java');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'package app;\npublic class Service { static class Nested {} }\n');
    const link = (targetUri: string, line: number) => ({
      targetUri,
      targetRange: makeLocation(targetUri).range,
      targetSelectionRange: makeLocation(targetUri, line).range,
    });
    const source = link(pathToFileURL(file).toString(), 1);
    const nested = link('jdt://contents/project/app/Service$Nested.class', 0);
    const dep = link('jdt://contents/lib.jar/dep/Service.class', 5);
    const other = link(dep.targetUri, 10);
    const client = makeStubClient({
      workspaceRoot: root,
      onRequest: async (method) => method === 'textDocument/implementation' ? [{ ...dep }, source] : null,
    });
    const result = await resolveJdtlsDefinitionResult(
      client,
      'textDocument/implementation',
      { textDocument: { uri: 'file:///Base.java' }, position: { line: 1, character: 0 } },
      [dep, nested, other],
      root,
    );
    assert.deepEqual(result, [source, dep, nested, other]);
  });

  it('parses workspace .class and project jdt:// URIs while ignoring external JAR dependencies', () => {
    const root = '/tmp/smsn-mod';
    assert.deepEqual(
      parseCompiledJavaIdentity(
        'file:///tmp/smsn-mod/versions/26.1.2-fabric/bin/main/dev/aika/smsn/patch/PatchRegistry$Variant.class',
        root,
      ),
      { packageName: 'dev.aika.smsn.patch', topLevelClassName: 'PatchRegistry' },
    );
    assert.deepEqual(
      parseCompiledJavaIdentity(
        'jdt://contents/26.1.2-fabric/dev.aika.smsn.patch/PatchRegistry.class?=26.1.2-fabric/src%5C/main%5C/java',
        root,
      ),
      { packageName: 'dev.aika.smsn.patch', topLevelClassName: 'PatchRegistry' },
    );
    // External JAR and out-of-workspace .class must return null
    assert.equal(
      parseCompiledJavaIdentity('jdt://contents/slf4j-api-2.0.9.jar/org.slf4j/Logger.class?=foo', root),
      null,
    );
    assert.equal(
      parseCompiledJavaIdentity('file:///other/project/bin/main/dev/aika/smsn/patch/PatchRegistry.class', root),
      null,
    );
  });

  it('opens verified unique workspace .java source and re-queries jdtls when initial definition only returns .class', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-jdtls-reopen-'));
    try {
      const targetJava = path.join(tmpRoot, 'src/main/java/dev/aika/smsn/patch/PatchRegistry.java');
      await fs.mkdir(path.dirname(targetJava), { recursive: true });
      await fs.writeFile(
        targetJava,
        'package dev.aika.smsn.patch;\n\npublic final class PatchRegistry {\n    public static PatchRegistry load() { return null; }\n}\n',
        'utf8',
      );
      const classUri = pathToFileURL(
        path.join(tmpRoot, 'versions/26.1.2-fabric/bin/main/dev/aika/smsn/patch/PatchRegistry.class'),
      ).toString();
      const targetUri = pathToFileURL(targetJava).toString();

      const syncedFiles: string[] = [];
      let queryCount = 0;
      const client = makeStubClient({
        workspaceRoot: tmpRoot,
        onSync: (fp) => syncedFiles.push(path.resolve(fp)),
        onRequest: async (method) => {
          if (method === 'textDocument/definition') {
            queryCount++;
            // Simulate jdtls returning real source location once targetJava is open
            if (syncedFiles.includes(path.resolve(targetJava))) {
              return [makeLocation(targetUri, 34, 33)];
            }
            return [makeLocation(classUri, 0, 0)];
          }
          return null;
        },
      });

      const initial = [makeLocation(classUri, 0, 0)];
      const resolved = (await resolveJdtlsDefinitionResult(
        client,
        'textDocument/definition',
        { textDocument: { uri: pathToFileURL(path.join(tmpRoot, 'src/main/java/dev/aika/smsn/SMSN.java')).toString() }, position: { line: 25, character: 32 } },
        initial,
        tmpRoot,
      )) as LspLocation[];

      assert.deepEqual(syncedFiles, [path.resolve(targetJava)]);
      assert.equal(queryCount, 1);
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0].uri, targetUri);
      assert.equal(resolved[0].range.start.line, 34);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves external dependencies and refuses to guess on wrong-package or ambiguous classes', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-jdtls-safe-'));
    try {
      // Wrong package same-named class
      const wrongPkgFile = path.join(tmpRoot, 'src/main/java/dev/aika/smsn/patch/PatchRegistry.java');
      await fs.mkdir(path.dirname(wrongPkgFile), { recursive: true });
      await fs.writeFile(wrongPkgFile, 'package com.other.pkg;\npublic class PatchRegistry {}\n', 'utf8');

      const syncedFiles: string[] = [];
      const client = makeStubClient({
        workspaceRoot: tmpRoot,
        onSync: (fp) => syncedFiles.push(fp),
      });

      // 1. Package mismatch -> keep original .class untouched
      const classUri = pathToFileURL(
        path.join(tmpRoot, 'versions/26.1.2-fabric/bin/main/dev/aika/smsn/patch/PatchRegistry.class'),
      ).toString();
      const initialWrongPkg = [makeLocation(classUri, 0, 0)];
      const resWrongPkg = await resolveJdtlsDefinitionResult(
        client,
        'textDocument/definition',
        { textDocument: { uri: 'file:///tmp/SMSN.java' }, position: { line: 1, character: 1 } },
        initialWrongPkg,
        tmpRoot,
      );
      assert.deepEqual(resWrongPkg, initialWrongPkg);
      assert.equal(syncedFiles.length, 0);

      // 2. External JAR dependency -> keep untouched
      const extJarLoc = [makeLocation('jdt://contents/slf4j-api-2.0.9.jar/org.slf4j/Logger.class?=x', 10, 0)];
      const resExt = await resolveJdtlsDefinitionResult(
        client,
        'textDocument/definition',
        { textDocument: { uri: 'file:///tmp/SMSN.java' }, position: { line: 1, character: 1 } },
        extJarLoc,
        tmpRoot,
      );
      assert.deepEqual(resExt, extJarLoc);
      assert.equal(syncedFiles.length, 0);

      // 3. Re-query still returns .class -> keep original untouched (never fabricate line numbers)
      await fs.writeFile(wrongPkgFile, 'package dev.aika.smsn.patch;\npublic class PatchRegistry {}\n', 'utf8');
      const stillClassClient = makeStubClient({
        workspaceRoot: tmpRoot,
        onSync: (fp) => syncedFiles.push(fp),
        onRequest: async () => initialWrongPkg,
      });
      const resStillClass = await resolveJdtlsDefinitionResult(
        stillClassClient,
        'textDocument/definition',
        { textDocument: { uri: 'file:///tmp/SMSN.java' }, position: { line: 1, character: 1 } },
        initialWrongPkg,
        tmpRoot,
      );
      assert.deepEqual(resStillClass, initialWrongPkg);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
