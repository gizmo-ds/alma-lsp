import { randomUUID } from 'node:crypto';
import { fstatSync, lstatSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { LspPosition, LspTextDocumentEdit, LspTextEdit, LspWorkspaceEdit } from './types.ts';

type GetSnapshot = (uri: string) => { content: string; version: number } | undefined;

function documents(edit: LspWorkspaceEdit): LspTextDocumentEdit[] {
  if (edit.documentChanges !== undefined) {
    if (!Array.isArray(edit.documentChanges) || (edit.changes && Object.keys(edit.changes).length)) {
      throw new Error('Invalid workspace edit: expected either changes or documentChanges.');
    }
    return edit.documentChanges.map((change) => {
      if ('kind' in change) throw new Error(`Unsupported workspace resource operation: ${change.kind}`);
      return change;
    });
  }
  return Object.entries(edit.changes ?? {}).map(([uri, edits]) => ({ textDocument: { uri }, edits }));
}

function relativePath(root: string, file: string): string {
  const rel = path.relative(root, file);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Rename target outside workspace: ${file}`);
  }
  return rel;
}

function excerpt(text: string): string {
  return text.length <= 100 ? JSON.stringify(text) : `${JSON.stringify(text.slice(0, 100))}…`;
}

function applyTextEdits(content: string, edits: LspTextEdit[], display: string) {
  const starts = [0];
  const ends: number[] = [];
  for (const match of content.matchAll(/\r\n|\r|\n/g)) {
    ends.push(match.index);
    starts.push(match.index + match[0].length);
  }
  ends.push(content.length);

  // JS offsets are UTF-16 code units, but a boundary must not split a surrogate pair.
  function offset({ line, character }: LspPosition): number {
    const index = starts[line] + character;
    if (!Number.isInteger(line) || line < 0 || line >= starts.length ||
        !Number.isInteger(character) || character < 0 || index > ends[line] ||
        /[\uDC00-\uDFFF]/.test(content.charAt(index))) {
      throw new Error(`Invalid UTF-16 range in ${display} at ${line}:${character}`);
    }
    return index;
  }

  const sorted = edits.map(({ range, newText }) => {
    const start = offset(range.start);
    const end = offset(range.end);
    if (end < start || typeof newText !== 'string' || !newText.isWellFormed()) {
      throw new Error(`Invalid edit range or text in ${display}`);
    }
    return { start, end, newText, position: range.start };
  }).sort((a, b) => a.start - b.start);

  let cursor = 0;
  let updated = '';
  let count = 0;
  const locations: string[] = [];
  for (const { start, end, newText, position } of sorted) {
    if (start < cursor) throw new Error(`Overlapping edits in ${display}`);
    const oldText = content.slice(start, end);
    updated += content.slice(cursor, start) + newText;
    cursor = end;
    if (oldText === newText) continue;
    count++;
    if (count <= 10) {
      locations.push(`${position.line + 1}:${position.character + 1} ${excerpt(oldText)} → ${excerpt(newText)}`);
    }
  }
  const more = count > 10 ? ` (+${count - 10} more)` : '';
  const summary = `- ${display}: ${count} edit(s) at ${locations.join(', ')}${more}`;
  return { updated: updated + content.slice(cursor), count, summary };
}

function guardSnapshots(
  keys: Set<string>,
  version: number | null | undefined,
  before: string,
  display: string,
  getSnapshot?: GetSnapshot,
) {
  function readVersion(key: string) {
    const current = getSnapshot?.(key);
    if (current && current.content !== before) throw new Error(`Snapshot conflict in ${display}: disk content differs.`);
    return current?.version;
  }
  const versions = [...keys].map((key) => ({ key, initial: readVersion(key) }));
  // A version identifies the requested document, not a different URI for the same inode.
  if (version != null && (!Number.isInteger(version) || versions[0].initial !== version)) {
    throw new Error(`Missing snapshot or version conflict in ${display}: expected ${version}.`);
  }
  return () => {
    for (const { key, initial } of versions) {
      if (readVersion(key) !== initial) throw new Error(`Snapshot conflict in ${display}: document version changed.`);
    }
  };
}

function fileState(file: string | number) {
  const stat = typeof file === 'string' ? lstatSync(file, { bigint: true }) : fstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) throw new Error(`Not a regular, single-link file: ${file}`);
  return { id: `${stat.dev}:${stat.ino}`, stamp: stat.ctimeNs, mode: Number(stat.mode) & 0o777 };
}

type FileState = ReturnType<typeof fileState>;
interface Plan {
  file: string;
  target: string;
  before: string;
  after: string;
  state: FileState;
  checkSnapshot: () => void;
}

function checkTarget(plan: Plan, expected: FileState) {
  if (realpathSync.native(plan.file) !== plan.target || realpathSync.native(plan.target) !== plan.target) {
    throw new Error(`Rename target changed: ${plan.file}`);
  }
  const current = fileState(plan.target);
  if (current.id !== expected.id || current.stamp !== expected.stamp) {
    throw new Error(`File changed during rename: ${plan.file}`);
  }
}

async function commit(plans: Plan[]) {
  const staged = new Map<Plan, { temp: string; state: FileState }>();
  const written = new Map<Plan, FileState>();

  async function stage(plan: Plan, content: string, expected: FileState) {
    checkTarget(plan, expected);
    const temp = path.join(path.dirname(plan.target), `.alma-${randomUUID()}.tmp`);
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      const entry = { temp, state: fileState(handle.fd) };
      staged.set(plan, entry);
      if (realpathSync.native(temp) !== temp) throw new Error(`Staging directory changed: ${temp}`);
      await handle.writeFile(content);
      await handle.chmod(plan.state.mode);
      entry.state = fileState(handle.fd);
    } finally {
      await handle.close();
    }
  }

  function replace(plan: Plan, expected: FileState) {
    const { temp, state } = staged.get(plan)!;
    // Keep the final identity checks and atomic rename in the same event-loop turn.
    checkTarget(plan, expected);
    const current = fileState(temp);
    if (current.id !== state.id || current.stamp !== state.stamp) throw new Error(`Staged file changed: ${temp}`);
    renameSync(temp, plan.target);
    staged.delete(plan);
    const installed = fileState(plan.target);
    if (installed.id !== state.id) throw new Error(`File replaced concurrently: ${plan.file}`);
    return installed;
  }

  try {
    for (const plan of plans) await stage(plan, plan.after, plan.state);
    // Catch changes during staging before touching the first original.
    for (const plan of plans) {
      plan.checkSnapshot();
      checkTarget(plan, plan.state);
      if (await fs.readFile(plan.target, 'utf8') !== plan.before) throw new Error(`File changed during rename: ${plan.file}`);
    }
    for (const plan of plans) {
      plan.checkSnapshot();
      written.set(plan, replace(plan, plan.state));
    }
  } catch (err) {
    const failures: string[] = [];
    for (const [plan, state] of [...written].reverse()) {
      try {
        checkTarget(plan, state);
        if (await fs.readFile(plan.target, 'utf8') !== plan.after) throw new Error('content changed');
        await stage(plan, plan.before, state);
        replace(plan, state);
      } catch (rollbackError) {
        failures.push(`${plan.file}: ${rollbackError}`);
      }
    }
    for (const { temp, state } of staged.values()) {
      try {
        if (realpathSync.native(temp) === temp && fileState(temp).id === state.id) unlinkSync(temp);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(`${temp}: ${cleanupError}`);
      }
    }
    if (failures.length) throw new Error(`${err}; rollback incomplete: ${failures.join('; ')}`, { cause: err });
    throw err;
  }
}

export async function handleWorkspaceEdit(
  edit: LspWorkspaceEdit | null | undefined,
  apply: boolean,
  workspaceRoot?: string,
  getSnapshot?: GetSnapshot,
): Promise<{ text: string; modifiedFiles: string[] }> {
  const noEdits = { text: 'Rename produced no edits.', modifiedFiles: [] };
  const changes = edit ? documents(edit) : [];
  if (!changes.length) return noEdits;
  if (!workspaceRoot) throw new Error('A workspace root is required for rename.');
  const root = await fs.realpath(workspaceRoot);
  const seen = new Set<string>();
  const plans: Plan[] = [];
  const summary: string[] = [];
  let total = 0;

  for (const { textDocument: { uri, version }, edits } of changes) {
    if (!uri.startsWith('file://') || /[?#]/.test(uri) || !Array.isArray(edits)) {
      throw new Error(`Invalid file URI or edits: ${uri}`);
    }
    const file = fileURLToPath(uri);
    const display = relativePath(workspaceRoot, file);
    const target = await fs.realpath(file);
    relativePath(root, target);
    const state = fileState(target);
    if (seen.has(state.id)) throw new Error(`Duplicate workspace edit target: ${display}`);
    seen.add(state.id);
    await fs.access(target, fs.constants.W_OK);
    await fs.access(path.dirname(target), fs.constants.W_OK);
    const before = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await fs.readFile(target));
    const keys = new Set([uri, pathToFileURL(file).href, pathToFileURL(target).href]);
    const checkSnapshot = guardSnapshots(keys, version, before, display, getSnapshot);
    const { updated, count, summary: line } = applyTextEdits(before, edits, display);
    if (updated === before) continue;
    plans.push({ file, target, before, after: updated, state, checkSnapshot });
    total += count;
    summary.push(line);
  }

  if (!plans.length) return noEdits;
  if (apply) await commit(plans);
  const verb = apply ? 'Applied' : 'Dry-run preview (pass apply=true to write)';
  return {
    text: `${verb}: ${total} edit(s) across ${plans.length} file(s):\n${summary.join('\n')}`,
    modifiedFiles: apply ? plans.map((plan) => plan.file) : [],
  };
}
