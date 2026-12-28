import type { LspDiagnostic } from './types.ts';

// A waiter only sees pushes after its own sync, never the code-action cache.
export class DiagnosticWaiter {
  readonly uri: string;
  readonly deadline: number;
  readonly result: Promise<LspDiagnostic[]>;
  readonly controller = new AbortController();
  version?: number;
  pushed?: LspDiagnostic[];
  failure?: Error;
  private readonly debounceMs: number;
  private readonly timeout: ReturnType<typeof setTimeout>;
  private debounce?: ReturnType<typeof setTimeout>;
  private resolve!: (items: LspDiagnostic[]) => void;
  private reject!: (error: Error) => void;

  constructor(uri: string, timeoutMs: number, debounceMs: number) {
    this.uri = uri;
    this.deadline = performance.now() + timeoutMs;
    this.debounceMs = debounceMs;
    this.result = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.timeout = setTimeout(() => {
      // A valid publish may still be debouncing at the deadline.
      if (this.pushed) this.resolve(this.pushed);
      else this.reject(this.failure ?? new Error(`LSP diagnostics timed out after ${timeoutMs}ms: no fresh result for ${uri}`));
    }, timeoutMs);
  }

  publish(items: LspDiagnostic[]): void {
    if (performance.now() >= this.deadline) return;
    this.pushed = items;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.resolve(items), this.debounceMs);
  }

  fail(error: Error): void {
    this.reject(error);
  }

  dispose(): void {
    clearTimeout(this.timeout);
    clearTimeout(this.debounce);
    this.controller.abort();
  }
}
