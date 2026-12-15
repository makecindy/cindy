import { mkdir, realpath, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { WorkdirProbeRequest, WorkdirProbeResult } from './protocol';
import { workdirDiagnosticErrorCode, workdirDiagnosticId } from '../workdirDiagnostics';

export interface MainProcessWorkdirProbeLogger {
  info?(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

export interface MainProcessWorkdirProbeFs {
  stat(dir: string): Promise<{ isDirectory(): boolean; dev?: number }>;
  mkdir(dir: string): Promise<void>;
  realpath(dir: string): Promise<string>;
  readdir(dir: string): Promise<string[]>;
}

export interface MainProcessWorkdirProbeClientDeps {
  log: MainProcessWorkdirProbeLogger;
  fs?: MainProcessWorkdirProbeFs;
  maxInFlight?: number;
  maxQueued?: number;
}

export type MainProcessWorkdirProbeErrorCode =
  'WORKDIR_PROBE_TIMEOUT' | 'WORKDIR_PROBE_UNAVAILABLE';

export class MainProcessWorkdirProbeError extends Error {
  constructor(
    readonly code: MainProcessWorkdirProbeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'MainProcessWorkdirProbeError';
  }
}

interface ProbeOperation {
  kind: WorkdirProbeRequest['kind'];
  dir: string;
  key: string | symbol;
  isCurrent?: () => boolean;
  customWork?: () => Promise<unknown>;
}

interface ProbeCaller {
  deadline: number;
  enqueuedAt: number;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface ProbeEntry extends ProbeOperation {
  id: number;
  startedAt?: number;
  inFlightPromise: Promise<unknown>;
  callers: Set<ProbeCaller>;
  timeoutLogged?: boolean;
}

const DEFAULT_MAX_IN_FLIGHT = 2;
const DEFAULT_MAX_QUEUED = 32;

const defaultFs: MainProcessWorkdirProbeFs = {
  stat: async (dir) => stat(dir),
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true });
  },
  realpath: (dir) => realpath(dir),
  readdir: async (dir) => readdir(dir),
};

export class MainProcessWorkdirProbeClient {
  private readonly maxInFlight: number;
  private readonly maxQueued: number;
  private readonly fs: MainProcessWorkdirProbeFs;
  private readonly queue: ProbeEntry[] = [];
  private readonly activeEntries = new Set<ProbeEntry>();
  private readonly inFlightByPath = new Map<string | symbol, ProbeEntry>();
  private active = 0;
  private nextId = 1;
  private disposed = false;

  constructor(private readonly deps: MainProcessWorkdirProbeClientDeps) {
    this.maxInFlight = deps.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    this.maxQueued = deps.maxQueued ?? DEFAULT_MAX_QUEUED;
    this.fs = deps.fs ?? defaultFs;
  }

  probe(
    dir: string,
    key: string,
    timeoutMs: number,
    kind: WorkdirProbeRequest['kind'] = 'probe',
    isCurrent?: () => boolean,
  ): Promise<WorkdirProbeResult> {
    if (this.disposed) {
      return Promise.reject(this.unavailable('probe host is disposed', dir, kind, 'disposed'));
    }
    const dedupeKey = kind === 'mkdir' && isCurrent ? Symbol(key) : `${kind}:${key}`;
    return this.enqueue<WorkdirProbeResult>({ kind, dir, key: dedupeKey, isCurrent }, timeoutMs);
  }

  runBounded<T>(
    dir: string,
    key: string | symbol,
    timeoutMs: number,
    work: () => Promise<T>,
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(this.unavailable('probe host is disposed', dir, 'probe', 'disposed'));
    }
    const dedupeKey = typeof key === 'string' ? `custom:${key}` : key;
    return this.enqueue<T>({ kind: 'probe', dir, key: dedupeKey, customWork: work }, timeoutMs);
  }

  private enqueue<T>(operation: ProbeOperation, timeoutMs: number): Promise<T> {
    if (timeoutMs <= 0) return Promise.reject(this.timeout('directory probe deadline elapsed'));
    const existing = this.inFlightByPath.get(operation.key);
    if (existing && (existing.kind !== 'probe' || existing.customWork || !existing.callers.size)) {
      return existing.inFlightPromise as Promise<T>;
    }
    if (!existing && this.queue.length >= this.maxQueued) {
      return Promise.reject(this.unavailable('probe queue is full', operation.dir, operation.kind, 'queue-full'));
    }

    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const entry: ProbeEntry = existing ?? {
      ...operation, id: this.nextId++, inFlightPromise: promise, callers: new Set(),
    };
    const enqueuedAt = Date.now();
    const caller: ProbeCaller = {
      enqueuedAt,
      deadline: enqueuedAt + timeoutMs,
      resolve: resolve as (result: unknown) => void,
      reject,
    };
    entry.callers.add(caller);
    caller.timer = setTimeout(() => {
      this.expireCaller(entry, caller, entry.startedAt === undefined ? 'queue-timeout' : 'response-timeout');
    }, timeoutMs);
    caller.timer.unref?.();
    if (!existing) {
      this.inFlightByPath.set(entry.key, entry);
      this.queue.push(entry);
      this.drain();
    }
    return promise;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const error = this.unavailable('probe host is disposed', '', 'probe', 'disposed');
    for (const entry of this.queue.splice(0)) {
      this.rejectEntry(entry, error, 'disposed');
      this.inFlightByPath.delete(entry.key);
    }
    for (const entry of this.activeEntries) this.rejectEntry(entry, error, 'disposed');
  }

  private drain(): void {
    if (this.disposed) return;
    while (this.active < this.maxInFlight && this.queue.length > 0) {
      const entry = this.queue.shift()!;
      this.expireOverdue(entry, 'deadline-before-dispatch');
      if (entry.callers.size) this.start(entry);
    }
  }

  private expireOverdue(entry: ProbeEntry, reason: string): void {
    const now = Date.now();
    for (const caller of entry.callers) {
      if (caller.deadline <= now) this.expireCaller(entry, caller, reason);
    }
  }

  private expireCaller(entry: ProbeEntry, caller: ProbeCaller, reason: string): void {
    if (!entry.callers.delete(caller)) return;
    clearTimeout(caller.timer);
    const error = this.timeout(entry.startedAt === undefined ? 'timed out waiting for a probe slot' : 'directory probe timed out');
    if (!entry.timeoutLogged) {
      entry.timeoutLogged = true;
      this.logFailure(entry, caller, error, reason);
    }
    caller.reject(error);
    if (!entry.callers.size && entry.startedAt === undefined) {
      const index = this.queue.indexOf(entry);
      if (index >= 0) this.queue.splice(index, 1);
      this.inFlightByPath.delete(entry.key);
    }
  }

  private start(entry: ProbeEntry): void {
    this.active += 1;
    this.activeEntries.add(entry);
    entry.startedAt = Date.now();

    if (entry.customWork) {
      void Promise.resolve().then(entry.customWork).then(
        (result) => {
          this.resolveEntry(entry, result);
          this.finishActive(entry);
        },
        (error) => {
          this.rejectEntry(entry, error instanceof Error ? error : new Error(String(error)));
          this.finishActive(entry);
        },
      );
      return;
    }

    void this.execute(entry.kind, entry.dir, entry.isCurrent).then(
      (result) => {
        if (entry.kind === 'probe') this.expireOverdue(entry, 'response-timeout');
        const caller = entry.callers.values().next().value;
        if (!result.ok && caller) {
          this.deps.log.warn('workdir probe filesystem result', {
            ...this.diagnostics(entry, caller),
            reason: 'filesystem-error',
            code: workdirDiagnosticErrorCode({ code: result.code }),
          });
        }
        this.resolveEntry(entry, result);
        this.finishActive(entry);
      },
      (error) => {
        if (!entry.callers.size) return this.finishActive(entry);
        this.rejectEntry(
          entry,
          this.unavailable(
            'probe filesystem operation failed',
            entry.dir,
            entry.kind,
            'filesystem-failure',
            error,
          ),
          'filesystem-failure',
        );
        this.finishActive(entry);
      },
    );
  }

  private finishActive(entry: ProbeEntry): void {
    this.activeEntries.delete(entry);
    this.inFlightByPath.delete(entry.key);
    this.release();
  }

  private async execute(
    kind: WorkdirProbeRequest['kind'],
    dir: string,
    isCurrent?: () => boolean,
  ): Promise<WorkdirProbeResult> {
    try {
      if (kind === 'mkdir') {
        if (isCurrent?.() === false) return { ok: false, code: 'WORKDIR_PROBE_UNAVAILABLE' };
        await this.fs.mkdir(dir);
        return { ok: true, isDirectory: true };
      }
      if (kind === 'realpath') {
        return { ok: true, isDirectory: true, path: await this.fs.realpath(dir) };
      }
      if (kind === 'similar') {
        const parent = path.dirname(dir);
        const target = path.basename(dir);
        if (!target || parent === dir) return { ok: true, isDirectory: false, path: null };
        const entries = await this.fs.readdir(parent);
        const match =
          entries.find((name) => name !== target && name.trim() === target.trim()) ??
          entries.find((name) => name !== target && name.toLowerCase() === target.toLowerCase());
        return { ok: true, isDirectory: false, path: match ? path.join(parent, match) : null };
      }
      const entry = await this.fs.stat(dir);
      return { ok: true, isDirectory: entry.isDirectory(), device: entry.dev };
    } catch (error) {
      return { ok: false, code: filesystemErrorCode(error) };
    }
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.drain();
  }

  private resolveEntry(entry: ProbeEntry, result: unknown): void {
    for (const caller of entry.callers) {
      clearTimeout(caller.timer);
      caller.resolve(result);
    }
    entry.callers.clear();
  }

  private rejectEntry(entry: ProbeEntry, error: Error, reason?: string): void {
    const first = entry.callers.values().next().value;
    if (first && reason) this.logFailure(entry, first, error, reason);
    for (const caller of entry.callers) {
      clearTimeout(caller.timer);
      caller.reject(error);
    }
    entry.callers.clear();
  }

  private logFailure(entry: ProbeEntry, caller: ProbeCaller, error: Error, reason: string): void {
    this.deps.log.warn('workdir probe failed', {
      ...this.diagnostics(entry, caller),
      reason,
      code: workdirDiagnosticErrorCode(error),
    });
  }

  private diagnostics(entry: ProbeEntry, caller: ProbeCaller) {
    const now = Date.now();
    return {
      requestId: entry.id,
      operation: entry.kind,
      directoryRef: workdirDiagnosticId(entry.dir),
      phase: entry.startedAt === undefined ? 'before-dispatch' : 'waiting-result',
      timeoutMs: caller.deadline - caller.enqueuedAt,
      elapsedMs: now - caller.enqueuedAt,
      queueWaitMs: Math.max(0, (entry.startedAt ?? now) - caller.enqueuedAt),
      responseWaitMs: entry.startedAt === undefined ? null : now - Math.max(entry.startedAt, caller.enqueuedAt),
      active: this.active,
      queued: this.queue.length,
      maxInFlight: this.maxInFlight,
      maxQueued: this.maxQueued,
    };
  }

  private timeout(message: string): MainProcessWorkdirProbeError {
    return new MainProcessWorkdirProbeError('WORKDIR_PROBE_TIMEOUT', message);
  }

  private unavailable(
    message: string,
    dir: string,
    kind: WorkdirProbeRequest['kind'],
    reason: string,
    cause?: unknown,
  ): MainProcessWorkdirProbeError {
    const error = new MainProcessWorkdirProbeError('WORKDIR_PROBE_UNAVAILABLE', message);
    this.deps.log.warn('workdir probe unavailable', {
      ...(dir ? { operation: kind, directoryRef: workdirDiagnosticId(dir) } : {}),
      reason,
      code: workdirDiagnosticErrorCode(error),
      ...(cause === undefined ? {} : { causeCode: workdirDiagnosticErrorCode(cause) }),
    });
    return error;
  }
}

function filesystemErrorCode(error: unknown): string {
  return error &&
    typeof error === 'object' &&
    typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'UNKNOWN';
}
