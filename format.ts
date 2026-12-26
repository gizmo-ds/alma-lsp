import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  LspCallHierarchyIncomingCall,
  LspCallHierarchyOutgoingCall,
  LspCodeAction,
  LspCommand,
  LspDiagnostic,
  LspDocumentSymbol,
  LspHover,
  LspLocation,
  LspLocationLink,
  LspMarkedString,
  LspRange,
  LspSymbolInformation,
  LspTextEdit,
  LspWorkspaceEdit,
  SeverityFilter,
} from './types.ts';

const SEVERITY_LABELS: Record<number, string> = {
  1: 'Error',
  2: 'Warning',
  3: 'Info',
  4: 'Hint',
};

const SYMBOL_KINDS: Record<number, string> = {
  1: 'File',
  2: 'Module',
  3: 'Namespace',
  4: 'Package',
  5: 'Class',
  6: 'Method',
  7: 'Property',
  8: 'Field',
  9: 'Constructor',
  10: 'Enum',
  11: 'Interface',
  12: 'Function',
  13: 'Variable',
  14: 'Constant',
  15: 'String',
  16: 'Number',
  17: 'Boolean',
  18: 'Array',
  19: 'Object',
  20: 'Key',
  21: 'Null',
  22: 'EnumMember',
  23: 'Struct',
  24: 'Event',
  25: 'Operator',
  26: 'TypeParameter',
};

export function uriToDisplayPath(uri: string, workspaceRoot?: string): string {
  try {
    const filePath = uri.startsWith('file://') ? fileURLToPath(uri) : uri;
    if (workspaceRoot) {
      const rel = path.relative(workspaceRoot, filePath);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return rel;
      }
    }
    return filePath;
  } catch {
    return uri;
  }
}

export function uriToFsPath(uri: string): string {
  return uri.startsWith('file://') ? fileURLToPath(uri) : uri;
}

export function filterDiagnostics(items: LspDiagnostic[], severity: SeverityFilter): LspDiagnostic[] {
  if (severity === 'all') return items;
  const maxSeverity = severity === 'error' ? 1 : 2;
  return items.filter((d) => (d.severity ?? 1) <= maxSeverity);
}

export function formatDiagnostics(
  filePath: string,
  items: LspDiagnostic[],
  workspaceRoot?: string,
  maxResults = 50,
): string {
  if (items.length === 0) {
    return `No diagnostics for ${uriToDisplayPath(filePath, workspaceRoot)}.`;
  }

  const sorted = [...items].sort((a, b) => {
    const sevDiff = (a.severity ?? 1) - (b.severity ?? 1);
    if (sevDiff !== 0) return sevDiff;
    const lineDiff = a.range.start.line - b.range.start.line;
    if (lineDiff !== 0) return lineDiff;
    return a.range.start.character - b.range.start.character;
  });

  const displayPath = uriToDisplayPath(filePath, workspaceRoot);
  const errors = sorted.filter((d) => (d.severity ?? 1) === 1).length;
  const warnings = sorted.filter((d) => d.severity === 2).length;
  const shown = sorted.slice(0, maxResults);

  const lines = shown.map((d) => {
    const line = d.range.start.line + 1;
    const col = d.range.start.character + 1;
    const sev = SEVERITY_LABELS[d.severity ?? 1] ?? 'Info';
    const meta = [d.source, d.code !== undefined ? String(d.code) : undefined].filter(Boolean).join(' ');
    const suffix = meta ? ` (${meta})` : '';
    const msg = d.message.replace(/\s+/g, ' ').trim();
    return `${displayPath}:${line}:${col} [${sev}] ${msg}${suffix}`;
  });

  if (sorted.length > maxResults) {
    lines.push(`... and ${sorted.length - maxResults} more diagnostic(s)`);
  }

  const header = `LSP diagnostics (${errors} error(s), ${warnings} warning(s), ${sorted.length} total):`;
  return `${header}\n${lines.join('\n')}`;
}

async function readLineSnippet(filePath: string, zeroBasedLine: number, cache: Map<string, string[]>): Promise<string> {
  try {
    let lines = cache.get(filePath);
    if (!lines) {
      const content = await fs.readFile(filePath, 'utf8');
      lines = content.split(/\r?\n/);
      cache.set(filePath, lines);
    }
    return (lines[zeroBasedLine] ?? '').trim();
  } catch {
    return '';
  }
}

export async function formatLocations(
  raw: LspLocation | LspLocation[] | LspLocationLink[] | null | undefined,
  workspaceRoot?: string,
  maxResults = 50,
  emptyLabel = 'No locations found.',
): Promise<string> {
  if (!raw) return emptyLabel;
  const arr = Array.isArray(raw) ? raw : [raw];
  if (arr.length === 0) return emptyLabel;

  const normalized: Array<{ uri: string; range: LspRange }> = arr.map((item) => {
    if ('targetUri' in item) {
      return { uri: item.targetUri, range: item.targetSelectionRange ?? item.targetRange };
    }
    return { uri: item.uri, range: item.range };
  });

  const shown = normalized.slice(0, maxResults);
  const fileCache = new Map<string, string[]>();
  const lines: string[] = [];

  for (const loc of shown) {
    const fsPath = uriToFsPath(loc.uri);
    const display = uriToDisplayPath(loc.uri, workspaceRoot);
    const line = loc.range.start.line + 1;
    const col = loc.range.start.character + 1;
    const snippet = await readLineSnippet(fsPath, loc.range.start.line, fileCache);
    lines.push(snippet ? `${display}:${line}:${col}  ${snippet}` : `${display}:${line}:${col}`);
  }

  if (normalized.length > maxResults) {
    lines.push(`... and ${normalized.length - maxResults} more result(s)`);
  }

  return `${normalized.length} location(s):\n${lines.join('\n')}`;
}

export function formatHover(hover: LspHover | null | undefined): string {
  if (!hover || !hover.contents) return 'No hover information available.';

  const extract = (c: LspMarkedString): string => {
    if (typeof c === 'string') return c;
    return `\`\`\`${c.language}\n${c.value}\n\`\`\``;
  };

  let text: string;
  if (Array.isArray(hover.contents)) {
    text = hover.contents.map(extract).filter(Boolean).join('\n\n');
  } else if (typeof hover.contents === 'object' && 'value' in hover.contents && 'kind' in hover.contents) {
    text = hover.contents.value;
  } else {
    text = extract(hover.contents as LspMarkedString);
  }

  text = text.trim();
  return text || 'No hover information available.';
}

export function formatDocumentSymbols(
  symbols: Array<LspDocumentSymbol | LspSymbolInformation> | null | undefined,
  maxResults = 100,
): string {
  if (!symbols || symbols.length === 0) return 'No symbols found in document.';

  const lines: string[] = [];

  const visitDocSym = (sym: LspDocumentSymbol, depth: number) => {
    if (lines.length >= maxResults) return;
    const indent = '  '.repeat(depth);
    const kind = SYMBOL_KINDS[sym.kind] ?? `Kind(${sym.kind})`;
    const line = sym.selectionRange.start.line + 1;
    const col = sym.selectionRange.start.character + 1;
    const detail = sym.detail ? ` — ${sym.detail}` : '';
    lines.push(`${indent}${kind} ${sym.name} (${line}:${col})${detail}`);
    if (sym.children) {
      for (const child of sym.children) {
        visitDocSym(child, depth + 1);
      }
    }
  };

  for (const sym of symbols) {
    if (lines.length >= maxResults) break;
    if ('selectionRange' in sym) {
      visitDocSym(sym, 0);
    } else {
      const kind = SYMBOL_KINDS[sym.kind] ?? `Kind(${sym.kind})`;
      const line = sym.location.range.start.line + 1;
      const col = sym.location.range.start.character + 1;
      const container = sym.containerName ? ` in ${sym.containerName}` : '';
      lines.push(`${kind} ${sym.name}${container} (${line}:${col})`);
    }
  }

  return lines.join('\n');
}

export function formatWorkspaceSymbols(
  symbols: LspSymbolInformation[] | null | undefined,
  workspaceRoot?: string,
  maxResults = 50,
): string {
  if (!symbols || symbols.length === 0) return 'No workspace symbols found.';

  const shown = symbols.slice(0, maxResults);
  const lines = shown.map((s) => {
    const kind = SYMBOL_KINDS[s.kind] ?? `Kind(${s.kind})`;
    const display = uriToDisplayPath(s.location.uri, workspaceRoot);
    const line = s.location.range.start.line + 1;
    const col = s.location.range.start.character + 1;
    const container = s.containerName ? ` (${s.containerName})` : '';
    return `${display}:${line}:${col} [${kind}] ${s.name}${container}`;
  });

  if (symbols.length > maxResults) {
    lines.push(`... and ${symbols.length - maxResults} more symbol(s)`);
  }

  return `${symbols.length} symbol(s):\n${lines.join('\n')}`;
}

export function formatCallHierarchy(
  direction: 'incoming' | 'outgoing',
  targetName: string,
  calls: Array<LspCallHierarchyIncomingCall | LspCallHierarchyOutgoingCall>,
  workspaceRoot?: string,
  maxResults = 50,
): string {
  if (calls.length === 0) {
    return `No ${direction} calls found for ${targetName}.`;
  }

  const shown = calls.slice(0, maxResults);
  const lines = shown.map((c) => {
    const item = 'from' in c ? c.from : c.to;
    const kind = SYMBOL_KINDS[item.kind] ?? `Kind(${item.kind})`;
    const display = uriToDisplayPath(item.uri, workspaceRoot);
    const line = item.selectionRange.start.line + 1;
    const col = item.selectionRange.start.character + 1;
    const detail = item.detail ? ` — ${item.detail}` : '';
    return `${display}:${line}:${col} [${kind}] ${item.name}${detail}`;
  });

  if (calls.length > maxResults) {
    lines.push(`... and ${calls.length - maxResults} more call(s)`);
  }

  return `${calls.length} ${direction} call(s) for ${targetName}:\n${lines.join('\n')}`;
}

export function formatCodeActions(actions: Array<LspCodeAction | LspCommand> | null | undefined): string {
  if (!actions || actions.length === 0) return 'No code actions available at this position.';

  const lines = actions.map((a, idx) => {
    const isAction = 'kind' in a || 'edit' in a || 'isPreferred' in a;
    if (isAction) {
      const ca = a as LspCodeAction;
      const kind = ca.kind ? ` [${ca.kind}]` : '';
      const pref = ca.isPreferred ? ' (preferred)' : '';
      return `${idx + 1}. ${ca.title}${kind}${pref}`;
    }
    const cmd = a as LspCommand;
    return `${idx + 1}. ${cmd.title} [command: ${cmd.command}]`;
  });

  return `${actions.length} code action(s):\n${lines.join('\n')}`;
}

function collectEditsByFile(edit: LspWorkspaceEdit): Map<string, LspTextEdit[]> {
  const byFile = new Map<string, LspTextEdit[]>();
  const push = (uri: string, edits: LspTextEdit[]) => {
    const fsPath = uriToFsPath(uri);
    const list = byFile.get(fsPath) ?? [];
    list.push(...edits);
    byFile.set(fsPath, list);
  };

  if (edit.documentChanges) {
    for (const change of edit.documentChanges) {
      if ('textDocument' in change && Array.isArray(change.edits)) {
        push(change.textDocument.uri, change.edits);
      }
    }
  } else if (edit.changes) {
    for (const [uri, edits] of Object.entries(edit.changes)) {
      push(uri, edits);
    }
  }

  return byFile;
}

function applyTextEditsToContent(content: string, edits: LspTextEdit[]): string {
  const lineOffsets: number[] = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') lineOffsets.push(i + 1);
  }

  const posToOffset = (line: number, character: number): number => {
    const clampedLine = Math.max(0, Math.min(line, lineOffsets.length - 1));
    return Math.min(content.length, lineOffsets[clampedLine] + character);
  };

  // Sort edits bottom-up so earlier offsets remain valid
  const sorted = [...edits].sort((a, b) => {
    const lineDiff = b.range.start.line - a.range.start.line;
    if (lineDiff !== 0) return lineDiff;
    return b.range.start.character - a.range.start.character;
  });

  let result = content;
  for (const e of sorted) {
    const start = posToOffset(e.range.start.line, e.range.start.character);
    const end = posToOffset(e.range.end.line, e.range.end.character);
    result = result.slice(0, start) + e.newText + result.slice(end);
  }
  return result;
}

export async function handleWorkspaceEdit(
  edit: LspWorkspaceEdit | null | undefined,
  apply: boolean,
  workspaceRoot?: string,
): Promise<{ text: string; modifiedFiles: string[] }> {
  if (!edit) return { text: 'Rename produced no edits.', modifiedFiles: [] };

  const byFile = collectEditsByFile(edit);
  if (byFile.size === 0) return { text: 'Rename produced no edits.', modifiedFiles: [] };

  const summaryLines: string[] = [];
  const modifiedFiles: string[] = [];
  let totalEdits = 0;

  for (const [filePath, edits] of byFile.entries()) {
    totalEdits += edits.length;
    const display = uriToDisplayPath(filePath, workspaceRoot);
    const locs = edits
      .slice(0, 10)
      .map((e) => `${e.range.start.line + 1}:${e.range.start.character + 1}`)
      .join(', ');
    const more = edits.length > 10 ? ` (+${edits.length - 10} more)` : '';
    summaryLines.push(`- ${display}: ${edits.length} edit(s) at ${locs}${more}`);

    if (apply) {
      const content = await fs.readFile(filePath, 'utf8');
      const updated = applyTextEditsToContent(content, edits);
      await fs.writeFile(filePath, updated, 'utf8');
      modifiedFiles.push(filePath);
    }
  }

  const verb = apply ? 'Applied' : 'Dry-run preview (pass apply=true to write)';
  return {
    text: `${verb}: ${totalEdits} edit(s) across ${byFile.size} file(s):\n${summaryLines.join('\n')}`,
    modifiedFiles,
  };
}
