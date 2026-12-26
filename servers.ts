import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { CustomServerOverride, PluginConfig, ServerPreset } from './types.ts';

export function buildJdtlsDataDir(storagePath: string, workspaceRoot: string): string {
  const hash = crypto.createHash('sha1').update(path.resolve(workspaceRoot)).digest('hex').slice(0, 16);
  return path.join(storagePath, 'jdtls-data', hash);
}

export function parseJvmHeapToMb(raw: string | undefined): { normalized: string; mb: number } | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(\d+)\s*([mMgG])$/.exec(trimmed);
  if (!match) return null;
  const value = Number.parseInt(match[1], 10);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2].toUpperCase();
  const mb = unit === 'G' ? value * 1024 : value;
  return { normalized: `${value}${unit}`, mb };
}

function hasArgMatching(args: string[], pattern: RegExp): boolean {
  return args.some((a) => pattern.test(a));
}

export function buildJdtlsArgs(ctx: {
  workspaceRoot: string;
  storagePath: string;
  baseArgs: string[];
  config: PluginConfig;
}): string[] {
  const extra: string[] = [];

  const heap = parseJvmHeapToMb(ctx.config.jdtlsMaxHeap);
  if (heap && !hasArgMatching(ctx.baseArgs, /^(?:--jvm-arg=)?-Xmx/i)) {
    // jdtls launcher hardcodes -Xms1G before --jvm-arg; lower -Xms when max heap < 1G so HotSpot doesn't fail.
    if (heap.mb < 1024 && !hasArgMatching(ctx.baseArgs, /^(?:--jvm-arg=)?-Xms/i)) {
      extra.push(`--jvm-arg=-Xms${heap.normalized}`);
    }
    extra.push(`--jvm-arg=-Xmx${heap.normalized}`);
  }

  if (!ctx.baseArgs.includes('-data')) {
    const dataDir = buildJdtlsDataDir(ctx.storagePath, ctx.workspaceRoot);
    fs.mkdirSync(dataDir, { recursive: true });
    extra.push('-data', dataDir);
  }

  return extra;
}

export const BUILTIN_PRESETS: ServerPreset[] = [
  {
    id: 'gopls',
    command: 'gopls',
    args: ['serve'],
    extensions: ['.go'],
    languageIds: { '.go': 'go' },
    rootMarkers: ['go.work', 'go.mod', 'go.sum'],
    priority: 100,
  },
  {
    id: 'vtsls',
    command: 'vtsls',
    args: ['--stdio'],
    extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    languageIds: {
      '.ts': 'typescript',
      '.tsx': 'typescriptreact',
      '.mts': 'typescript',
      '.cts': 'typescript',
      '.js': 'javascript',
      '.jsx': 'javascriptreact',
      '.mjs': 'javascript',
      '.cjs': 'javascript',
    },
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    priority: 100,
    settings: {
      typescript: {
        updateImportsOnFileMove: { enabled: 'never' },
      },
      javascript: {
        updateImportsOnFileMove: { enabled: 'never' },
      },
    },
  },
  {
    id: 'typescript-language-server',
    command: 'typescript-language-server',
    args: ['--stdio'],
    extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    languageIds: {
      '.ts': 'typescript',
      '.tsx': 'typescriptreact',
      '.mts': 'typescript',
      '.cts': 'typescript',
      '.js': 'javascript',
      '.jsx': 'javascriptreact',
      '.mjs': 'javascript',
      '.cjs': 'javascript',
    },
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    priority: 80,
  },
  {
    id: 'jdtls',
    command: 'jdtls',
    args: [],
    extensions: ['.java'],
    languageIds: { '.java': 'java' },
    rootMarkers: ['settings.gradle.kts', 'settings.gradle', 'build.gradle.kts', 'build.gradle', 'pom.xml', '.git'],
    priority: 100,
    initializationOptions: {
      extendedClientCapabilities: {
        progressReportProvider: true,
        classFileContentsSupport: true,
      },
      settings: {
        java: {
          eclipse: { downloadSources: false },
          maven: { downloadSources: false },
          import: {
            gradle: {
              enabled: true,
              wrapper: { enabled: true },
            },
            maven: { enabled: true },
          },
          autobuild: { enabled: true },
          configuration: {
            updateBuildConfiguration: 'automatic',
          },
        },
      },
    },
    settings: {
      java: {
        eclipse: { downloadSources: false },
        maven: { downloadSources: false },
        import: {
          gradle: {
            enabled: true,
            wrapper: { enabled: true },
          },
          maven: { enabled: true },
        },
        autobuild: { enabled: true },
        configuration: {
          updateBuildConfiguration: 'automatic',
        },
      },
    },
    buildArgs: (ctx) => buildJdtlsArgs(ctx),
  },
  {
    id: 'yaml-language-server',
    command: 'yaml-language-server',
    args: ['--stdio'],
    extensions: ['.yaml', '.yml'],
    languageIds: { '.yaml': 'yaml', '.yml': 'yaml' },
    rootMarkers: ['.git', 'package.json', 'build.gradle.kts', 'build.gradle', 'pom.xml', 'go.mod', 'Cargo.toml'],
    priority: 100,
    settings: {
      yaml: {
        validate: true,
        hover: true,
        completion: true,
      },
    },
  },
  {
    id: 'rust-analyzer',
    command: 'rust-analyzer',
    args: [],
    extensions: ['.rs'],
    languageIds: { '.rs': 'rust' },
    rootMarkers: ['Cargo.toml', 'rust-project.json'],
    priority: 100,
  },
  {
    id: 'basedpyright',
    command: 'basedpyright-langserver',
    args: ['--stdio'],
    extensions: ['.py', '.pyi'],
    languageIds: { '.py': 'python', '.pyi': 'python' },
    rootMarkers: ['pyproject.toml', 'pyrightconfig.json', 'setup.py', 'requirements.txt', '.git'],
    priority: 100,
  },
  {
    id: 'pyright',
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensions: ['.py', '.pyi'],
    languageIds: { '.py': 'python', '.pyi': 'python' },
    rootMarkers: ['pyproject.toml', 'pyrightconfig.json', 'setup.py', 'requirements.txt', '.git'],
    priority: 80,
  },
  {
    id: 'clangd',
    command: 'clangd',
    args: ['--background-index'],
    extensions: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx'],
    languageIds: {
      '.c': 'c',
      '.h': 'c',
      '.cc': 'cpp',
      '.cpp': 'cpp',
      '.cxx': 'cpp',
      '.hh': 'cpp',
      '.hpp': 'cpp',
      '.hxx': 'cpp',
    },
    rootMarkers: ['compile_commands.json', 'CMakeLists.txt', 'Makefile', '.clangd', '.git'],
    priority: 100,
  },
  {
    id: 'lua-language-server',
    command: 'lua-language-server',
    args: [],
    extensions: ['.lua'],
    languageIds: { '.lua': 'lua' },
    rootMarkers: ['.luarc.json', '.luarc.jsonc', '.git'],
    priority: 100,
  },
];

export function buildEnrichedPath(basePath = process.env.PATH ?? ''): string {
  const home = os.homedir();
  const extraDirs = [
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(home, '.bun', 'bin'),
    '/home/linuxbrew/.linuxbrew/bin',
    '/usr/local/bin',
  ];
  const parts = basePath.split(path.delimiter).filter(Boolean);
  const seen = new Set(parts);
  for (const dir of extraDirs) {
    if (!seen.has(dir) && fs.existsSync(dir)) {
      parts.push(dir);
      seen.add(dir);
    }
  }
  return parts.join(path.delimiter);
}

const executableCache = new Map<string, string | null>();

export function clearExecutableCache(): void {
  executableCache.clear();
}

export function resolveExecutable(command: string, enrichedPath?: string): string | null {
  if (!command) return null;
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }

  const cacheKey = `${command}::${enrichedPath ?? ''}`;
  if (executableCache.has(cacheKey)) {
    return executableCache.get(cacheKey) ?? null;
  }

  const searchPath = enrichedPath ?? buildEnrichedPath();
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        executableCache.set(cacheKey, candidate);
        return candidate;
      }
    } catch {
      // continue searching
    }
  }

  executableCache.set(cacheKey, null);
  return null;
}

export function getMergedPresets(overrides?: Record<string, CustomServerOverride>): ServerPreset[] {
  const map = new Map<string, ServerPreset>();
  for (const preset of BUILTIN_PRESETS) {
    map.set(preset.id, { ...preset, extensions: [...preset.extensions], args: [...preset.args], languageIds: { ...preset.languageIds }, rootMarkers: [...preset.rootMarkers] });
  }

  if (overrides && typeof overrides === 'object') {
    for (const [id, raw] of Object.entries(overrides)) {
      if (!raw || typeof raw !== 'object') continue;
      const existing = map.get(id);
      if (existing) {
        map.set(id, {
          ...existing,
          command: raw.command ?? existing.command,
          args: raw.args ?? existing.args,
          extensions: raw.extensions ?? existing.extensions,
          languageIds: raw.languageIds ? { ...existing.languageIds, ...raw.languageIds } : existing.languageIds,
          rootMarkers: raw.rootMarkers ?? existing.rootMarkers,
          initializationOptions: raw.initializationOptions ?? existing.initializationOptions,
          settings: raw.settings ?? existing.settings,
          priority: raw.priority ?? existing.priority,
          disabled: raw.disabled ?? existing.disabled,
        });
      } else if (raw.command && Array.isArray(raw.extensions) && raw.extensions.length > 0) {
        const languageIds: Record<string, string> = {};
        for (const ext of raw.extensions) {
          languageIds[ext.toLowerCase()] = raw.languageIds?.[ext] ?? raw.languageIds?.[ext.toLowerCase()] ?? id;
        }
        map.set(id, {
          id,
          command: raw.command,
          args: raw.args ?? [],
          extensions: raw.extensions.map((e) => e.toLowerCase()),
          languageIds,
          rootMarkers: raw.rootMarkers ?? ['.git'],
          initializationOptions: raw.initializationOptions,
          settings: raw.settings,
          priority: raw.priority ?? 110,
          disabled: raw.disabled ?? false,
        });
      }
    }
  }

  return Array.from(map.values()).filter((p) => !p.disabled);
}

export function findPresetForFile(
  filePath: string,
  presets: ServerPreset[],
  enrichedPath?: string,
): { preset: ServerPreset; executable: string; languageId: string } | null {
  const ext = path.extname(filePath).toLowerCase();
  if (!ext) return null;

  const candidates = presets
    .filter((p) => p.extensions.includes(ext))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

  for (const preset of candidates) {
    const executable = resolveExecutable(preset.command, enrichedPath);
    if (executable) {
      const languageId = preset.languageIds[ext] ?? preset.id;
      return { preset, executable, languageId };
    }
  }
  return null;
}

export function findWorkspaceRoot(
  filePath: string,
  rootMarkers: string[],
  fallbackWorkspace?: string,
): string {
  const absFile = path.resolve(filePath);
  const startDir = fs.existsSync(absFile) && fs.statSync(absFile).isDirectory()
    ? absFile
    : path.dirname(absFile);

  const markers = rootMarkers.length > 0 ? rootMarkers : ['.git'];

  // First pass: look for language-specific markers (excluding .git unless it's the only marker)
  const specificMarkers = markers.filter((m) => m !== '.git');
  if (specificMarkers.length > 0) {
    const found = walkUpForMarkers(startDir, specificMarkers);
    if (found) return found;
  }

  // Second pass: look for .git
  const gitRoot = walkUpForMarkers(startDir, ['.git']);
  if (gitRoot) return gitRoot;

  if (fallbackWorkspace && fs.existsSync(fallbackWorkspace)) {
    return path.resolve(fallbackWorkspace);
  }
  return startDir;
}

function walkUpForMarkers(startDir: string, markers: string[]): string | null {
  let current = path.resolve(startDir);
  while (true) {
    for (const marker of markers) {
      if (fs.existsSync(path.join(current, marker))) {
        return current;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}
