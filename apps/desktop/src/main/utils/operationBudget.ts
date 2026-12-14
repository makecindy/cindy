import { AsyncLocalStorage } from 'node:async_hooks';
import { setImmediate } from 'node:timers/promises';
import path from 'node:path';

export interface GitDirectoryQuarantineToken {
  confirmProcessTreeExited: () => Promise<boolean>;
  verifyDirectoryReady?: (dir: string) => Promise<boolean>;
}

export interface OperationGitCommandSummary {
  gitCommandCount: number;
  gitTotalMs: number;
  lastGitCommand?: string;
  lastGitCommandMs?: number;
  lastGitOutcome?: 'ok' | 'error' | 'timed-out' | 'aborted' | 'in-flight';
  activeGitCommand?: string;
  activeGitCommandMs?: number;
  gitSubcommands: Record<string, { count: number; totalMs: number }>;
}

interface GitDirectoryQuarantineState {
  permanent: boolean;
  tokens: Set<GitDirectoryQuarantineToken>;
  verifyDirectoryReady?: (dir: string) => Promise<boolean>;
  revalidating?: Promise<boolean>;
}

const MAX_RECORDED_GIT_SUBCOMMANDS = 128;
const current = new AsyncLocalStorage<OperationBudget>();
const uncertainGitDirectories = new Map<string, GitDirectoryQuarantineState>();
const directoryKey = (dir: string) =>
  process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir);

export function quarantineGitDirectory(dir: string, token?: GitDirectoryQuarantineToken): void {
  const key = directoryKey(dir);
  let state = uncertainGitDirectories.get(key);
  if (!state) {
    state = { permanent: false, tokens: new Set() };
    uncertainGitDirectories.set(key, state);
  }
  if (!token) {
    state.permanent = true;
    return;
  }
  state.tokens.add(token);
  if (token.verifyDirectoryReady) {
    state.verifyDirectoryReady = token.verifyDirectoryReady;
  }
}

export function isGitDirectoryQuarantined(dir: string): boolean {
  return uncertainGitDirectories.has(directoryKey(dir));
}

export function assertGitDirectoryReady(dir: string): void {
  if (uncertainGitDirectories.has(directoryKey(dir))) {
    throw new Error('Git process cleanup unconfirmed; repository writes disabled until revalidation succeeds');
  }
}

export async function revalidateGitDirectory(dir: string): Promise<boolean> {
  const key = directoryKey(dir);
  const state = uncertainGitDirectories.get(key);
  if (!state) return true;
  if (state.permanent) return false;
  if (state.revalidating) return state.revalidating;

  const probe = (async (): Promise<boolean> => {
    for (const token of [...state.tokens]) {
      let exited = false;
      try {
        exited = await token.confirmProcessTreeExited();
      } catch {
        exited = false;
      }
      if (exited) {
        state.tokens.delete(token);
      }
    }
    if (state.permanent || state.tokens.size > 0) {
      return false;
    }
    if (state.verifyDirectoryReady) {
      let ready = false;
      try {
        ready = await state.verifyDirectoryReady(dir);
      } catch {
        ready = false;
      }
      if (!ready) return false;
    }
    if (state.permanent || state.tokens.size > 0) {
      return false;
    }
    if (uncertainGitDirectories.get(key) === state) {
      uncertainGitDirectories.delete(key);
    }
    return true;
  })().finally(() => {
    if (state.revalidating === probe) {
      state.revalidating = undefined;
    }
  });
  state.revalidating = probe;
  return probe;
}

export async function ensureGitDirectoryReady(dir: string): Promise<void> {
  if (!uncertainGitDirectories.has(directoryKey(dir))) return;
  const ready = await operationWait(revalidateGitDirectory(dir));
  if (!ready) {
    assertGitDirectoryReady(dir);
  }
}

export class SnapshotOperationDeadlineError extends Error {
  constructor(message = 'Snapshot operation deadline exceeded', options?: ErrorOptions) {
    super(message, options);
    this.name = 'SnapshotOperationDeadlineError';
  }
}

export class SnapshotDispatchIntentDeadlineError extends SnapshotOperationDeadlineError {
  constructor(cause: SnapshotOperationDeadlineError) {
    super(
      '[SNAPSHOT_DISPATCH_INTENT_TIMEOUT] Snapshot operation deadline exceeded before confirming the send record. The message was not sent.',
      { cause },
    );
  }
}

export class OperationBudget {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly deadlineAtMs: number;
  private readonly children = new Set<Promise<unknown>>();
  private gitCommandCount = 0;
  private gitTotalMs = 0;
  private lastGitCommand?: string;
  private lastGitCommandMs?: number;
  private lastGitOutcome?: 'ok' | 'error' | 'timed-out' | 'aborted';
  private nextGitCommandId = 0;
  private readonly activeGitCommands = new Map<number, { command: string; startedAtMs: number }>();
  private readonly gitSubcommands = new Map<string, { count: number; totalMs: number }>();

  constructor(readonly timeoutMs: number) {
    this.deadlineAtMs = performance.now() + timeoutMs;
  }

  beginGitCommand(
    gitCommand: string,
  ): (outcome: 'ok' | 'error' | 'timed-out' | 'aborted') => void {
    const id = ++this.nextGitCommandId;
    const startedAtMs = performance.now();
    this.activeGitCommands.set(id, { command: gitCommand, startedAtMs });
    let finished = false;
    return (outcome) => {
      if (finished) return;
      finished = true;
      this.activeGitCommands.delete(id);
      this.recordGitCommand(gitCommand, performance.now() - startedAtMs, outcome);
    };
  }

  recordGitCommand(
    gitCommand: string,
    durationMs: number,
    outcome: 'ok' | 'error' | 'timed-out' | 'aborted',
  ): void {
    const boundedMs = Math.max(0, Math.round(durationMs));
    this.gitCommandCount += 1;
    this.gitTotalMs += boundedMs;
    this.lastGitCommand = gitCommand;
    this.lastGitCommandMs = boundedMs;
    this.lastGitOutcome = outcome;
    if (this.gitSubcommands.size < MAX_RECORDED_GIT_SUBCOMMANDS || this.gitSubcommands.has(gitCommand)) {
      const existing = this.gitSubcommands.get(gitCommand);
      if (existing) {
        existing.count += 1;
        existing.totalMs += boundedMs;
      } else {
        this.gitSubcommands.set(gitCommand, { count: 1, totalMs: boundedMs });
      }
    }
  }

  getGitCommandSummary(): OperationGitCommandSummary | undefined {
    if (this.gitCommandCount === 0 && this.activeGitCommands.size === 0) return undefined;
    const now = performance.now();
    const gitSubcommands: Record<string, { count: number; totalMs: number }> = {};
    for (const [cmd, stats] of this.gitSubcommands) {
      gitSubcommands[cmd] = { count: stats.count, totalMs: stats.totalMs };
    }
    let activeTotalMs = 0;
    let latestActive: { command: string; elapsedMs: number } | undefined;
    for (const active of this.activeGitCommands.values()) {
      const elapsedMs = Math.max(0, Math.round(now - active.startedAtMs));
      activeTotalMs += elapsedMs;
      latestActive = { command: active.command, elapsedMs };
      const existing = gitSubcommands[active.command];
      if (existing) {
        existing.count += 1;
        existing.totalMs += elapsedMs;
      } else if (Object.keys(gitSubcommands).length < MAX_RECORDED_GIT_SUBCOMMANDS) {
        gitSubcommands[active.command] = { count: 1, totalMs: elapsedMs };
      }
    }
    return {
      gitCommandCount: this.gitCommandCount + this.activeGitCommands.size,
      gitTotalMs: this.gitTotalMs + activeTotalMs,
      ...(latestActive
        ? {
            lastGitCommand: latestActive.command,
            lastGitCommandMs: latestActive.elapsedMs,
            lastGitOutcome: 'in-flight' as const,
            activeGitCommand: latestActive.command,
            activeGitCommandMs: latestActive.elapsedMs,
          }
        : {
            ...(this.lastGitCommand ? { lastGitCommand: this.lastGitCommand } : {}),
            ...(this.lastGitCommandMs !== undefined ? { lastGitCommandMs: this.lastGitCommandMs } : {}),
            ...(this.lastGitOutcome ? { lastGitOutcome: this.lastGitOutcome } : {}),
          }),
      gitSubcommands,
    };
  }

  cancel(reason: unknown = new Error('Snapshot cancelled')): void {
    this.controller.abort(reason);
  }

  check(): void {
    if (!this.signal.aborted && performance.now() >= this.deadlineAtMs) {
      this.cancel(new SnapshotOperationDeadlineError());
    }
    this.signal.throwIfAborted();
  }

  track<T>(promise: Promise<T>): Promise<T> {
    this.children.add(promise);
    void promise.finally(() => this.children.delete(promise)).catch(() => {});
    return promise;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.children]);
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const abort = () => this.cancel(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(
      () => this.cancel(new SnapshotOperationDeadlineError()),
      this.timeoutMs,
    );
    try {
      return await current.run(this, async () => {
        this.check();
        try {
          return await operationWait(Promise.resolve().then(task));
        } finally {
          await this.drain();
        }
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }
}

export function currentOperationBudget(): OperationBudget | undefined {
  return current.getStore();
}

export function operationCheckpoint(): void {
  current.getStore()?.check();
}

export async function operationWait<T>(promise: T | PromiseLike<T>): Promise<T> {
  const scope = current.getStore();
  if (!scope) return promise;
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(scope.signal.reason);
    scope.signal.addEventListener('abort', abort, { once: true });
    if (scope.signal.aborted) abort();
  });
  try {
    const value = await Promise.race([promise, cancelled]);
    scope.check();
    return value;
  } finally {
    scope.signal.removeEventListener('abort', abort);
  }
}

export async function operationYield(index: number): Promise<void> {
  operationCheckpoint();
  if (current.getStore() && index % 256 === 0) {
    await setImmediate();
    operationCheckpoint();
  }
}
