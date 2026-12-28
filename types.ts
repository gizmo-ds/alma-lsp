export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspLocationLink {
  originSelectionRange?: LspRange;
  targetUri: string;
  targetRange: LspRange;
  targetSelectionRange: LspRange;
}

export interface LspDiagnostic {
  range: LspRange;
  severity?: number; // 1=Error, 2=Warning, 3=Info, 4=Hint
  code?: string | number;
  source?: string;
  message: string;
}

export interface LspMarkupContent {
  kind: string;
  value: string;
}

export type LspMarkedString = string | { language: string; value: string };

export interface LspHover {
  contents: LspMarkupContent | LspMarkedString | LspMarkedString[];
  range?: LspRange;
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[];
}

export interface LspSymbolInformation {
  name: string;
  kind: number;
  location: LspLocation;
  containerName?: string;
}

export interface LspCallHierarchyItem {
  name: string;
  kind: number;
  detail?: string;
  uri: string;
  range: LspRange;
  selectionRange: LspRange;
  data?: unknown;
}

export interface LspCallHierarchyIncomingCall {
  from: LspCallHierarchyItem;
  fromRanges: LspRange[];
}

export interface LspCallHierarchyOutgoingCall {
  to: LspCallHierarchyItem;
  fromRanges: LspRange[];
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspTextDocumentEdit {
  textDocument: { uri: string; version?: number | null };
  edits: LspTextEdit[];
}

export interface LspWorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<LspTextDocumentEdit | { kind: string; uri?: string; oldUri?: string; newUri?: string }>;
}

export interface LspCommand {
  title: string;
  command: string;
  arguments?: unknown[];
}

export interface LspCodeAction {
  title: string;
  kind?: string;
  diagnostics?: LspDiagnostic[];
  isPreferred?: boolean;
  edit?: LspWorkspaceEdit;
  command?: LspCommand;
}

export type CommandSource = 'default' | 'serversOverride' | 'pathSetting';

export interface ServerPathSettings {
  jdtlsPath: string;
  goplsPath: string;
  vtslsPath: string;
  typescriptLanguageServerPath: string;
  yamlLanguageServerPath: string;
  rustAnalyzerPath: string;
  basedpyrightPath: string;
  pyrightPath: string;
  clangdPath: string;
  luaLanguageServerPath: string;
}

export interface ServerPreset {
  id: string;
  command: string;
  commandSource?: CommandSource;
  commandSettingKey?: string;
  args: string[];
  extensions: string[];
  languageIds: Record<string, string>;
  rootMarkers: string[];
  initializationOptions?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  /** Priority when multiple presets match the same extension (higher wins). */
  priority?: number;
  disabled?: boolean;
  /** Optional dynamic args builder (e.g., jdtls -data workspace isolation & JVM heap). */
  buildArgs?: (ctx: {
    workspaceRoot: string;
    storagePath: string;
    baseArgs: string[];
    config: PluginConfig;
  }) => string[];
}

export interface CustomServerOverride {
  command?: string;
  args?: string[];
  extensions?: string[];
  languageIds?: Record<string, string>;
  rootMarkers?: string[];
  initializationOptions?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  priority?: number;
  disabled?: boolean;
}

export type SeverityFilter = 'error' | 'warning' | 'all';

export type ReadyWaitState = 'ready' | 'timeout' | 'error' | 'exited';

export interface ReadyWaitResult {
  ready: boolean;
  state: ReadyWaitState;
  elapsedMs: number;
  status: string;
  progress: string;
  error?: string;
}

export interface PluginConfig extends ServerPathSettings {
  enabled: boolean;
  autoDiagnostics: boolean;
  autoDiagnosticsTimeoutMs: number;
  autoDiagnosticsDebounceMs: number;
  autoDiagnosticsSeverity: SeverityFilter;
  requestTimeoutMs: number;
  initTimeoutMs: number;
  indexingWaitTimeoutMs: number;
  idleTimeoutMs: number;
  injectSystemPrompt: boolean;
  jdtlsMaxInstances: number;
  jdtlsMaxHeap: string;
  jdtlsJavaHome: string;
  servers: Record<string, CustomServerOverride>;
}

export interface Logger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
}
