import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ManagedLspClient } from './manager.ts';
import type { LspLocation, LspLocationLink, LspSymbolInformation } from './types.ts';

export type LocationResult = LspLocation | LspLocation[] | LspLocationLink[] | null;

export interface JavaClassIdentity {
  packageName: string;
  topLevelClassName: string;
}

const STANDARD_JAVA_SOURCE_ROOTS = ['src/main/java', 'src/test/java', 'src/java', 'src'];
const JAVA_IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const JAVA_PKG_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const COMPILED_OUTPUT_CLASS_RE =
  /(?:^|\/)(?:bin\/(?:main|test)|build\/classes\/(?:java|kotlin|groovy)\/(?:main|test)|build\/classes\/(?:main|test)|target\/(?:classes|test-classes)|out\/(?:production|test)\/[^/]+)\/(.+?)\.class$/i;
const GENERATED_OR_BUILD_RE = /(?:^|\/)(?:build|target|bin|out)\//i;

function getItemUri(item: LspLocation | LspLocationLink): string {
  return 'targetUri' in item ? item.targetUri : item.uri;
}

function toLocationArray(raw: LocationResult | undefined): Array<LspLocation | LspLocationLink> {
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

export function isCompiledJavaUri(uri: string): boolean {
  if (uri.startsWith('jdt://')) return true;
  const clean = uri.split(/[?#]/, 1)[0];
  return clean.toLowerCase().endsWith('.class');
}

export function isWorkspaceJavaSourceUri(uri: string, workspaceRoot: string): boolean {
  if (!uri.startsWith('file://')) return false;
  try {
    const fsPath = path.resolve(fileURLToPath(uri));
    if (path.extname(fsPath).toLowerCase() !== '.java') return false;
    const rel = path.relative(path.resolve(workspaceRoot), fsPath);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

export function isGeneratedOrBuildSourcePath(fsPath: string, workspaceRoot: string): boolean {
  const rel = path.relative(path.resolve(workspaceRoot), path.resolve(fsPath)).split(path.sep).join('/');
  return GENERATED_OR_BUILD_RE.test(rel);
}

/**
 * Prefer workspace .java source locations over compiled .class / jdt:// locations when both appear.
 * If non-generated workspace sources exist alongside generated/build sources, prefer non-generated sources.
 * Never drops external dependencies when no workspace source is present.
 */
export function preferWorkspaceSourceLocations(
  raw: LocationResult,
  workspaceRoot: string,
): LocationResult {
  const items = toLocationArray(raw);
  if (items.length === 0) return raw;

  const wsSources = items.filter((item) => isWorkspaceJavaSourceUri(getItemUri(item), workspaceRoot));
  if (wsSources.length === 0) return raw;

  const nonGeneratedWs = wsSources.filter((item) => {
    try {
      return !isGeneratedOrBuildSourcePath(fileURLToPath(getItemUri(item)), workspaceRoot);
    } catch {
      return true;
    }
  });
  const bestWs = nonGeneratedWs.length > 0 ? nonGeneratedWs : wsSources;

  // Preserve any non-compiled non-workspace items (if any), but drop compiled .class / jdt:// artifacts.
  const otherNonCompiled = items.filter(
    (item) => !isWorkspaceJavaSourceUri(getItemUri(item), workspaceRoot) && !isCompiledJavaUri(getItemUri(item)),
  );
  return [...bestWs, ...otherNonCompiled] as LspLocation[] | LspLocationLink[];
}

/**
 * Extract exact (packageName, topLevelClassName) from a workspace compiled .class or non-JAR jdt:// URI.
 * Returns null for external JAR dependencies or unparseable URIs so callers never guess.
 */
export function parseCompiledJavaIdentity(uri: string, workspaceRoot: string): JavaClassIdentity | null {
  const clean = uri.split(/[?#]/, 1)[0];

  if (clean.startsWith('jdt://')) {
    const match = /^jdt:\/\/contents\/([^/]+)\/([^/]*)\/([^/]+)\.class$/i.exec(clean);
    if (!match) return null;

    let container: string;
    let rawPkg: string;
    let rawClass: string;
    try {
      container = decodeURIComponent(match[1]);
      rawPkg = decodeURIComponent(match[2]);
      rawClass = decodeURIComponent(match[3]);
    } catch {
      return null;
    }

    // External JAR / JMOD dependency: do not remap to workspace sources.
    if (/\.(?:jar|jmod)$/i.test(container)) return null;

    const packageName = rawPkg === '(default package)' ? '' : rawPkg;
    const topLevelClassName = rawClass.split('$')[0];
    if (!JAVA_IDENT_RE.test(topLevelClassName)) return null;
    if (packageName && !JAVA_PKG_RE.test(packageName)) return null;
    return { packageName, topLevelClassName };
  }

  if (clean.startsWith('file://') && clean.toLowerCase().endsWith('.class')) {
    let fsPath: string;
    try {
      fsPath = path.resolve(fileURLToPath(clean));
    } catch {
      return null;
    }
    const rel = path.relative(path.resolve(workspaceRoot), fsPath).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;

    const match = COMPILED_OUTPUT_CLASS_RE.exec(rel);
    if (!match) return null;

    const classRelPath = match[1];
    const parts = classRelPath.split('/').filter(Boolean);
    if (parts.length === 0) return null;
    const rawClass = parts.pop()!;
    const packageName = parts.join('.');
    const topLevelClassName = rawClass.split('$')[0];
    if (!JAVA_IDENT_RE.test(topLevelClassName)) return null;
    if (packageName && !JAVA_PKG_RE.test(packageName)) return null;
    return { packageName, topLevelClassName };
  }

  return null;
}

async function readDeclaredJavaPackage(filePath: string): Promise<string | null> {
  try {
    const handle = await fsp.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
      const match = /\bpackage\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*;/.exec(stripped);
      return match ? match[1] : '';
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export async function findUniqueWorkspaceJavaSource(
  client: ManagedLspClient,
  workspaceRoot: string,
  identity: JavaClassIdentity,
): Promise<string | null> {
  const resolvedRoot = path.resolve(workspaceRoot);
  const relSource = identity.packageName
    ? path.join(...identity.packageName.split('.'), `${identity.topLevelClassName}.java`)
    : `${identity.topLevelClassName}.java`;

  const candidates = new Set<string>();
  for (const root of STANDARD_JAVA_SOURCE_ROOTS) {
    const candidate = path.join(resolvedRoot, root, relSource);
    if (fs.existsSync(candidate)) {
      candidates.add(path.resolve(candidate));
    }
  }

  // Fallback to workspace/symbol for non-standard module layouts (e.g. common/src/main/java).
  if (candidates.size === 0) {
    try {
      const symbols =
        (await client.sendRequest<LspSymbolInformation[] | null>('workspace/symbol', {
          query: identity.topLevelClassName,
        })) ?? [];
      for (const sym of symbols) {
        if (sym.name !== identity.topLevelClassName) continue;
        if ((sym.containerName ?? '') !== identity.packageName) continue;
        if (!isWorkspaceJavaSourceUri(sym.location.uri, resolvedRoot)) continue;
        const fsPath = path.resolve(fileURLToPath(sym.location.uri));
        if (path.basename(fsPath) === `${identity.topLevelClassName}.java` && fs.existsSync(fsPath)) {
          candidates.add(fsPath);
        }
      }
    } catch {
      // ignore if workspace/symbol is unavailable or times out
    }
  }

  if (candidates.size === 0) return null;

  const allPaths = Array.from(candidates);
  const nonGenerated = allPaths.filter((p) => !isGeneratedOrBuildSourcePath(p, resolvedRoot));
  const pool = nonGenerated.length > 0 ? nonGenerated : allPaths;

  const verified: string[] = [];
  for (const candidate of pool) {
    const pkg = await readDeclaredJavaPackage(candidate);
    if (pkg === identity.packageName) {
      verified.push(candidate);
    }
  }

  // Require an unambiguous unique workspace source file.
  return verified.length === 1 ? verified[0] : null;
}

// Implementations can share a file or outer class. Only merge identical navigation targets.
function mergeImplementations(initial: LocationResult, workspaceRoot: string, retried?: LocationResult): LocationResult {
  const sources = [];
  const generated = [];
  const others = [];
  const seen = new Set<string>();
  for (const item of [...toLocationArray(initial), ...toLocationArray(retried)]) {
    const uri = getItemUri(item);
    const { start, end } = 'targetUri' in item ? item.targetSelectionRange ?? item.targetRange : item.range;
    const key = JSON.stringify([uri, start.line, start.character, end.line, end.character]);
    if (seen.has(key)) continue;
    seen.add(key);

    if (!isWorkspaceJavaSourceUri(uri, workspaceRoot)) others.push(item);
    else if (isGeneratedOrBuildSourcePath(fileURLToPath(uri), workspaceRoot)) generated.push(item);
    else sources.push(item);
  }
  return [...sources, ...generated, ...others] as LspLocation[] | LspLocationLink[];
}

/**
 * For jdtls definition/typeDefinition/implementation queries:
 * 1. Prefer workspace .java sources; rank rather than discard other implementations.
 * 2. When only compiled artifacts are returned and a unique workspace .java file can be
 *    reliably matched by exact package + top-level class name, open it in jdtls (didOpen)
 *    and re-query so jdtls returns the authoritative source path and line/column.
 * 3. Otherwise keep the original result untouched without guessing paths or line numbers.
 */
export async function resolveJdtlsDefinitionResult(
  client: ManagedLspClient,
  method: 'textDocument/definition' | 'textDocument/typeDefinition' | 'textDocument/implementation',
  requestParams: { textDocument: { uri: string }; position: { line: number; character: number } },
  initialResult: LocationResult,
  workspaceRoot: string,
): Promise<LocationResult> {
  const implementation = method === 'textDocument/implementation';
  const items = toLocationArray(initialResult);
  if (items.some((item) => isWorkspaceJavaSourceUri(getItemUri(item), workspaceRoot))) {
    return implementation
      ? mergeImplementations(initialResult, workspaceRoot)
      : preferWorkspaceSourceLocations(initialResult, workspaceRoot);
  }

  const identities = new Map<string, JavaClassIdentity>();
  for (const item of items) {
    const uri = getItemUri(item);
    if (!isCompiledJavaUri(uri)) continue;
    const identity = parseCompiledJavaIdentity(uri, workspaceRoot);
    if (identity) {
      identities.set(`${identity.packageName}.${identity.topLevelClassName}`, identity);
    }
  }

  if (identities.size === 0) return initialResult;

  const sourcesToOpen: string[] = [];
  for (const identity of Array.from(identities.values()).slice(0, 3)) {
    const sourcePath = await findUniqueWorkspaceJavaSource(client, workspaceRoot, identity);
    if (sourcePath) {
      sourcesToOpen.push(sourcePath);
    }
  }

  if (sourcesToOpen.length === 0) return initialResult;

  for (const srcPath of sourcesToOpen) {
    await client.syncDocument(srcPath, 'java', false).catch(() => undefined);
  }

  try {
    const retried = await client.sendRequest<LocationResult>(method, requestParams);
    if (implementation && toLocationArray(retried).length) {
      return mergeImplementations(initialResult, workspaceRoot, retried);
    }
    if (toLocationArray(retried).some((item) => isWorkspaceJavaSourceUri(getItemUri(item), workspaceRoot))) {
      return preferWorkspaceSourceLocations(retried, workspaceRoot);
    }
  } catch {
    // Fall back to the original compiled-artifact result if re-query fails.
  }

  return initialResult;
}
