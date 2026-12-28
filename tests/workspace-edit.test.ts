import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { it, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { handleWorkspaceEdit } from '../format.ts';
import type { LspTextEdit, LspWorkspaceEdit } from '../types.ts';

const uri = (file: string) => pathToFileURL(file).href;
const read = (file: string) => fs.readFileSync(file, 'utf8');

function fixture(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alma-workspace-edit-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'project');
  fs.mkdirSync(root);
  const a = path.join(root, 'a.ts');
  const b = path.join(root, 'b file.ts');
  fs.writeFileSync(a, 'old');
  fs.writeFileSync(b, 'old');
  return { root, a, b };
}

function replace(start = 0, end = 3, newText = 'renamed', line = 0): LspTextEdit {
  return { range: { start: { line, character: start }, end: { line, character: end } }, newText };
}

function document(file: string, version: number | null = null, edits = [replace()]) {
  return { textDocument: { uri: uri(file), version }, edits };
}

it('previews and applies the same multi-file rename, preserving UTF-16 positions, line endings and mode', async (t) => {
  const { root, a, b } = fixture(t);
  const content = '😀old\r\nold old\r';
  fs.writeFileSync(a, content);
  fs.chmodSync(a, 0o751);
  const edit = { documentChanges: [
    document(a, 0, [replace(4, 7, 'renamed', 1), replace(2, 5), replace(0, 3, 'old', 1)]),
    document(b),
  ] };
  const snapshot = (key: string) => key === uri(a) ? { version: 0, content } : undefined;
  const preview = await handleWorkspaceEdit(edit, false, root, snapshot);
  assert.deepEqual(preview.modifiedFiles, []);
  assert.match(preview.text, /Dry-run preview .*3 edit\(s\) across 2 file\(s\)/);
  assert.match(preview.text, /a\.ts: 2 edit\(s\) at 1:3 "old" → "renamed", 2:5/);
  assert.match(preview.text, /b file\.ts: 1 edit\(s\) at 1:1/);
  assert.equal(read(a), content);
  assert.equal(read(b), 'old');
  const applied = await handleWorkspaceEdit(edit, true, root, snapshot);
  assert.deepEqual(applied.modifiedFiles, [a, b]);
  assert.equal(applied.text, preview.text.replace(/^Dry-run preview .*?write\)/, 'Applied'));
  assert.equal(read(a), '😀renamed\r\nold renamed\r');
  assert.equal(read(b), 'renamed');
  if (process.platform !== 'win32') assert.equal(fs.statSync(a).mode & 0o777, 0o751);
});

it('preserves ordered inserts, adjacent and multiline edits, and excludes unchanged files', async (t) => {
  const { root, a, b } = fixture(t);
  fs.writeFileSync(a, 'old\r\nold');
  const multiline = replace(1, 2, '!');
  multiline.range.end.line = 1;
  const result = await handleWorkspaceEdit({ changes: {
    [uri(a)]: [replace(0, 0, 'a'), replace(0, 0, 'b'), replace(0, 1, 'c'), multiline],
    [uri(b)]: [replace(0, 3, 'old')],
  } }, true, root);
  assert.equal(read(a), 'abc!d');
  assert.deepEqual(result.modifiedFiles, [a]);
  assert.deepEqual(await handleWorkspaceEdit(null, true, root), { text: 'Rename produced no edits.', modifiedFiles: [] });
});

it('rejects missing roots, non-file URIs, sibling prefixes and symlink escapes before any writes', async (t) => {
  const { root, a } = fixture(t);
  const sibling = `${root}-other`;
  fs.mkdirSync(sibling);
  const outside = path.join(sibling, 'outside.ts');
  fs.writeFileSync(outside, 'old');
  const link = path.join(root, 'link');
  const dir = path.join(root, 'dir');
  fs.symlinkSync(outside, link, 'file');
  fs.symlinkSync(sibling, dir, 'dir');
  const first = fs.statSync(a).ino;
  await assert.rejects(handleWorkspaceEdit({ changes: { [uri(a)]: [replace()] } }, true), /workspace root/i);
  for (const target of [uri(outside), uri(link), uri(path.join(dir, 'outside.ts')), 'untitled:foo', outside]) {
    const edit = { changes: { [uri(a)]: [replace()], [target]: [replace()] } };
    for (const apply of [false, true]) {
      await assert.rejects(handleWorkspaceEdit(edit, apply, root), /outside workspace|file URI/i);
    }
  }
  assert.equal(fs.statSync(a).ino, first);
  assert.equal(read(a), 'old');
  assert.equal(read(outside), 'old');
});

it('preflights missing, non-regular, hard-linked and non-UTF-8 files before replacing any file', async (t) => {
  const { root, a, b } = fixture(t);
  const original = fs.statSync(a).ino;
  const dir = path.join(root, 'subdir');
  fs.mkdirSync(dir);
  const invalid = path.join(root, 'invalid.ts');
  fs.writeFileSync(invalid, Buffer.from([0xff, 0xff, 0xff]));
  fs.linkSync(b, path.join(root, '..', 'other.ts'));
  for (const file of [path.join(root, 'missing.ts'), dir, b, invalid]) {
    const edit = { documentChanges: [document(a), document(file)] };
    await assert.rejects(handleWorkspaceEdit(edit, true, root), /ENOENT|regular|utf-8/i);
    assert.equal(fs.statSync(a).ino, original);
    assert.equal(read(a), 'old');
  }
  assert.equal(read(b), 'old');
  assert.deepEqual(fs.readFileSync(invalid), Buffer.from([0xff, 0xff, 0xff]));
});

it('resolves internal symlinks without replacing the link and refuses duplicate aliases', async (t) => {
  const { root, a } = fixture(t);
  const link = path.join(root, 'link.ts');
  fs.symlinkSync(a, link);
  const duplicate = { documentChanges: [document(a), document(link)] };
  await assert.rejects(handleWorkspaceEdit(duplicate, true, root), /duplicate/i);
  await handleWorkspaceEdit({ documentChanges: [document(link)] }, true, root);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(read(a), 'renamed');
});

it('never silently applies a text subset of resource operations or ambiguous edits', async (t) => {
  const { root, a, b } = fixture(t);
  for (const kind of ['create', 'delete', 'rename', 'unknown']) {
    const edit = { documentChanges: [document(a), { kind, uri: uri(b) }] };
    for (const apply of [false, true]) {
      await assert.rejects(handleWorkspaceEdit(edit, apply, root), new RegExp(`Unsupported.*${kind}`));
    }
  }
  const mixed = { changes: { [uri(a)]: [replace()] }, documentChanges: [document(b)] };
  await assert.rejects(handleWorkspaceEdit(mixed, true, root), /either changes or documentChanges/);
  assert.equal(read(a), 'old');
  assert.equal(read(b), 'old');
});

it('rejects unverifiable versions and stale snapshots even on unversioned changes', async (t) => {
  const { root, a, b } = fixture(t);
  const versioned = { documentChanges: [document(a), document(b, 2)] };
  const changes = { changes: { [uri(a)]: [replace()], [uri(b)]: [replace()] } };
  for (const apply of [false, true]) {
    await assert.rejects(handleWorkspaceEdit(versioned, apply, root), /missing snapshot/i);
    await assert.rejects(handleWorkspaceEdit(versioned, apply, root, () => ({ content: 'old', version: 1 })), /version conflict/i);
    for (const edit of [versioned, changes]) {
      await assert.rejects(handleWorkspaceEdit(edit, apply, root, (key) =>
        key === uri(b) ? { content: 'unsaved', version: 2 } : undefined), /snapshot conflict/i);
    }
  }
  assert.equal(read(a), 'old');
  assert.equal(read(b), 'old');
});

it('rejects invalid lines, columns, surrogate splits, reversed ranges and overlaps in preview and apply', async (t) => {
  const { root, a, b } = fixture(t);
  fs.writeFileSync(b, '😀old\r\nx');
  const invalid = [
    [replace(-1, 0)], [replace(0, 1)], [replace(1, 2)], [replace(2, 6)], [replace(3, 2)],
    [replace(0, 0, '', -1)], [replace(0, 0, '', 2)], [replace(2.5, 3)], [replace(2, 3, '\ud800')],
    [replace(2, 5), replace(3, 4)], [replace(3, 3), replace(2, 5)],
  ];
  for (const edits of invalid) {
    const edit = { changes: { [uri(a)]: [replace()], [uri(b)]: edits } };
    for (const apply of [false, true]) {
      await assert.rejects(handleWorkspaceEdit(edit, apply, root), /invalid|overlapping/i);
    }
  }
  assert.equal(read(a), 'old');
  assert.equal(read(b), '😀old\r\nx');
});

it('rechecks snapshot versions after staging and leaves every original untouched on conflict', async (t) => {
  const { root, a, b } = fixture(t);
  const initial = fs.statSync(a).ino;
  const edit = { documentChanges: [document(a), document(b, 1)] };
  await assert.rejects(handleWorkspaceEdit(edit, true, root, (key) => {
    if (key !== uri(b)) return undefined;
    const staged = fs.readdirSync(root).some((name) => name.endsWith('.tmp'));
    return { content: 'old', version: staged ? 2 : 1 };
  }), /version changed/i);
  assert.equal(fs.statSync(a).ino, initial);
  assert.equal(read(a), 'old');
  assert.equal(read(b), 'old');
  assert.deepEqual(fs.readdirSync(root).sort(), ['a.ts', 'b file.ts']);
});

it('stops when a link is redirected outside during staging', async (t) => {
  const { root, a, b } = fixture(t);
  const outside = path.join(root, '..', 'outside.ts');
  fs.writeFileSync(outside, 'other');
  const link = path.join(root, 'alias.ts');
  fs.symlinkSync(b, link);
  const edit = { documentChanges: [document(a), document(link)] };
  await assert.rejects(handleWorkspaceEdit(edit, true, root, (key) => {
    if (key === uri(link) && fs.readdirSync(root).some((name) => name.endsWith('.tmp'))) {
      fs.unlinkSync(link);
      fs.symlinkSync(outside, link);
    }
    return undefined;
  }), /target changed/i);
  assert.equal(read(a), 'old');
  assert.equal(read(b), 'old');
  assert.equal(read(outside), 'other');
  assert.deepEqual(fs.readdirSync(root).sort(), ['a.ts', 'alias.ts', 'b file.ts']);
});

for (const concurrent of [false, true]) {
  it(`rolls back a late conflict${concurrent ? ' without clobbering another writer' : ''}`, async (t) => {
    const { root, a, b } = fixture(t);
    const edit: LspWorkspaceEdit = { documentChanges: [document(a), document(b)] };
    let interrupted = false;
    await assert.rejects(handleWorkspaceEdit(edit, true, root, (key) => {
      if (key === uri(b) && read(a) === 'renamed') {
        interrupted = true;
        if (concurrent) fs.writeFileSync(a, 'other writer');
        fs.writeFileSync(b, 'new content');
      }
      return undefined;
    }), concurrent ? /rollback incomplete/ : /changed during rename/);
    assert.ok(interrupted);
    assert.equal(read(a), concurrent ? 'other writer' : 'old');
    assert.equal(read(b), 'new content');
    assert.deepEqual(fs.readdirSync(root).sort(), ['a.ts', 'b file.ts']);
  });
}
