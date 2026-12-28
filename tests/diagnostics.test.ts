import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { LspClient } from '../lsp-client.ts';

const opts = { waitForUpdate: true, debounceMs: 1, timeoutMs: 500, notifySave: true };
const issue = { message: 'old', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } };

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'alma-lsp-diags-'));
  const file = path.join(root, 'test.ts');
  await fs.writeFile(file, 'one');
  const uri = pathToFileURL(file).href;
  const client = new LspClient({
    preset: { id: 'fake', command: '', args: [], extensions: [], languageIds: {}, rootMarkers: [] },
    workspaceRoot: root, executable: '', args: [], envPath: '', requestTimeoutMs: 1000, logger: console,
  });
  t.after(async () => {
    await client.shutdown();
    await fs.rm(root, { recursive: true, force: true });
  });
  client.sendNotification = () => {};
  const publish = (diagnostics: unknown, version?: number) => client['handleServerNotification'](
    'textDocument/publishDiagnostics', { uri, diagnostics, version },
  );
  return { client, file, uri, publish };
}

it('distinguishes a fresh empty publish from silence, malformed pushes and stale cache', async (t) => {
  const { client, file, publish } = await fixture(t);
  await assert.rejects(client.getDiagnostics(file, 'typescript', { ...opts, timeoutMs: 40 }), /timed out/i);
  client.sendNotification = () => publish([]);
  assert.deepEqual(await client.getDiagnostics(file, 'typescript', opts), []);
  publish([issue]);
  client.sendNotification = () => publish(null);
  await assert.rejects(client.getDiagnostics(file, 'typescript', { ...opts, timeoutMs: 40 }), /timed out/i);
  await assert.rejects(client.getDiagnostics(file + '.missing', 'typescript', opts), /ENOENT/);
  assert.equal(client.hasInFlightWork, false);
});

it('pulls despite cached diagnostics, accepts empty reports and bounds a silent pull', async (t) => {
  const { client, file, publish } = await fixture(t);
  await client.syncDocument(file, 'typescript');
  publish([issue]);
  client.capabilities.diagnosticProvider = {};
  const requests: string[] = [];
  client['writeMessage'] = ({ method, id }) => {
    requests.push(String(method));
    if (requests.length === 1) client['handleMessage']({ id, result: { kind: 'full', items: [] } });
  };
  assert.deepEqual(await client.getDiagnostics(file, 'typescript', { ...opts, notifySave: false }), []);
  const start = performance.now();
  await assert.rejects(client.getDiagnostics(file, 'typescript', { ...opts, notifySave: false, timeoutMs: 120 }), /timed out/i);
  assert.ok(performance.now() - start < 210, 'push and pull must share one deadline');
  assert.deepEqual(requests, ['textDocument/diagnostic', 'textDocument/diagnostic']);
  assert.equal(client.hasInFlightWork, false);
});

it('invalidates debounced results on changes and ignores late versions', async (t) => {
  const { client, file, uri, publish } = await fixture(t);
  const opened = Promise.withResolvers<void>();
  client.sendNotification = () => { publish([issue], 1); opened.resolve(); };
  const first = client.getDiagnostics(file, 'typescript', { ...opts, debounceMs: 400 });
  await opened.promise;
  const snapshot = client.getDocumentSnapshot(uri)!;
  snapshot.content = 'mutated';
  assert.deepEqual(client.getDocumentSnapshot(uri), { content: 'one', version: 1 });
  await fs.writeFile(file, 'two');
  const stale = assert.rejects(first, /stale|superseded/i);
  client.sendNotification = () => { publish([], 2); publish([issue], 1); };
  assert.deepEqual(await client.getDiagnostics(file, 'typescript', opts), []);
  await stale;
  assert.deepEqual(client.getCachedDiagnostics(uri), []);
  client.sendNotification = () => publish([issue], 1);
  await assert.rejects(client.getDiagnostics(file, 'typescript', { ...opts, timeoutMs: 40 }), /stale/i);
  assert.equal(client.hasInFlightWork, false);
});

it('does not let out-of-order pulls overwrite newer results or survive shutdown', async (t) => {
  const { client, file, uri } = await fixture(t);
  client.capabilities.diagnosticProvider = {};
  const ids = [0, 1, 2].map(() => Promise.withResolvers<unknown>());
  let count = 0;
  client['writeMessage'] = ({ id }) => ids[count++].resolve(id);
  const first = client.getDiagnostics(file, 'typescript', opts);
  const oldId = await ids[0].promise;
  const second = client.getDiagnostics(file, 'typescript', opts);
  client['handleMessage']({ id: await ids[1].promise, result: { kind: 'full', items: [] } });
  assert.deepEqual(await second, []);
  client['handleMessage']({ id: oldId, result: { kind: 'full', items: [issue] } });
  await assert.rejects(first, /stale/i);
  assert.deepEqual(client.getCachedDiagnostics(uri), []);
  const stopped = assert.rejects(client.getDiagnostics(file, 'typescript', opts), /shut down/i);
  await ids[2].promise;
  await client.shutdown();
  await stopped;
  assert.equal(client.hasInFlightWork, false);
});

it('closes idle documents, protecting the oldest while diagnostics are pending', async (t) => {
  const { client, file, uri, publish } = await fixture(t);
  const opened = Promise.withResolvers<void>();
  const closed: string[] = [];
  client.sendNotification = (method, params) => {
    if (method === 'textDocument/didOpen') opened.resolve();
    if (method === 'textDocument/didClose') closed.push((params as { textDocument: { uri: string } }).textDocument.uri);
  };
  const waiting = client.getDiagnostics(file, 'typescript', { ...opts, timeoutMs: 3000 });
  await opened.promise;
  for (let i = 0; i < 128; i++) {
    await fs.writeFile(file + i, 'text');
    await client.syncDocument(file + i, 'typescript');
  }
  assert.equal(client.openDocumentCount, 128);
  assert.deepEqual(closed, [uri + '0']);
  publish([issue], 1);
  assert.deepEqual(await waiting, [issue]);
  await client.syncDocument(file + '0', 'typescript');
  assert.deepEqual(closed, [uri + '0', uri]);
  assert.equal(client.getDocumentSnapshot(uri), undefined);
  assert.equal(client.totalDiagnosticCount, 0);
});
