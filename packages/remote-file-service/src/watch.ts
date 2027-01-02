import { watch as fsWatch, promises as fs } from 'node:fs';
import path from 'node:path';
import {
  createEventIgnoreMatcher,
  loadIgnoreMatcher,
  scopedLogger,
  WATCH_ALWAYS_IGNORE,
  XDT_TMP_SUFFIX,
  type Matcher,
} from '@cindy/file-browser-core';

const log = scopedLogger('file-service/watch');

const eventAlwaysIgnore = createEventIgnoreMatcher();

const alwaysIgnoreNamesLower = new Set(
  (WATCH_ALWAYS_IGNORE as readonly string[]).map((name) => name.toLowerCase()),
);

function isInsideAlwaysIgnoredDir(relPath: string): boolean {
  const segments = relPath.split('/');
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (alwaysIgnoreNamesLower.has(segments[i].toLowerCase())) return true;
  }
  return false;
}

function isAlwaysIgnoredDirItself(relPath: string): boolean {
  const last = relPath.slice(relPath.lastIndexOf('/') + 1);
  return alwaysIgnoreNamesLower.has(last.toLowerCase());
}

export interface RemoteFileTreeEvent {
  workdir: string;
  type: 'add' | 'change' | 'unlink' | 'rescan';
  relPath: string;
}

interface RebuildToken {
  alive: boolean;
}

interface WatchEntry {
  watcher: ReturnType<WorkdirWatchFn>;
  matcher: Matcher;
  hideMetaFiles: boolean;
  showIgnoredDirs: boolean;
  pending: Map<string, RemoteFileTreeEvent>;
  flushTimer: NodeJS.Timeout | null;
  closed: boolean;
  rebuildToken: RebuildToken | null;
}

interface WatchFilterOptions {
  hideMetaFiles: boolean;
  showIgnoredDirs: boolean;
}

interface ConsumerIntent {
  options: WatchFilterOptions;
  committed: WatchFilterOptions | null;
}

function normalizeWatchOptions(opts: {
  hideMetaFiles?: boolean;
  showIgnoredDirs?: boolean;
}): WatchFilterOptions {
  return { hideMetaFiles: opts.hideMetaFiles ?? true, showIgnoredDirs: opts.showIgnoredDirs === true };
}

function sameWatchOptions(a: WatchFilterOptions, b: WatchFilterOptions): boolean {
  return a.hideMetaFiles === b.hideMetaFiles && a.showIgnoredDirs === b.showIgnoredDirs;
}

export type WorkdirWatchFn = (
  workdir: string,
  options: { recursive: true },
  listener: (event: string, filename: string | null) => void,
) => { close(): void; on(event: 'error', listener: (error: Error) => void): unknown };

const COALESCE_MS = 50;
const RESCAN_INTERVAL_MS = 60_000;

const RECONCILE_RETRY_BASE_MS = 500;
const RECONCILE_RETRY_MAX_MS = 8_000;
const RECONCILE_RETRY_BACKOFF_CAP = 5;

export class WorkdirWatchManager {
  private readonly entries = new Map<string, WatchEntry>();
  private readonly starting = new Map<string, Promise<void>>();
  private readonly stopDuringStart = new Set<string>();
  private readonly desired = new Map<string, Map<string, ConsumerIntent>>();

  private readonly retryTimers = new Map<string, NodeJS.Timeout>();
  private readonly retryAttempts = new Map<string, number>();
  private readonly rebuildTokens = new Map<string, RebuildToken>();
  private readonly rescans = new Map<string, { owed: boolean; timer: NodeJS.Timeout }>();

  private static readonly DEFAULT_CONSUMER = 'default';
  private readonly emit: (event: RemoteFileTreeEvent) => void;

  constructor(
    emit: (event: RemoteFileTreeEvent) => void,
    private readonly watch: WorkdirWatchFn = (workdir, options, listener) => fsWatch(workdir, options, listener),
  ) {
    this.emit = emit;
  }

  async start(
    workdir: string,
    opts: { hideMetaFiles?: boolean; showIgnoredDirs?: boolean } = {},
    consumerId: string = WorkdirWatchManager.DEFAULT_CONSUMER,
  ): Promise<void> {
    const consumers = this.desired.get(workdir) ?? new Map<string, ConsumerIntent>();
    const attempted = normalizeWatchOptions(opts);
    consumers.set(consumerId, {
      options: attempted,
      committed: consumers.get(consumerId)?.committed ?? null,
    });
    this.desired.set(workdir, consumers);
    try {
      await this.reconcile(workdir);
      this.clearReconcileRetry(workdir);
      const settled = this.desired.get(workdir)?.get(consumerId);
      if (settled && settled.options === attempted) settled.committed = attempted;
    } catch (err) {
      const current = this.desired.get(workdir)?.get(consumerId);
      if (current && current.options === attempted) {
        if (current.committed) {
          current.options = current.committed;
        } else {
          this.desired.get(workdir)?.delete(consumerId);
          if (this.desired.get(workdir)?.size === 0) {
            this.desired.delete(workdir);
            this.clearReconcileRetry(workdir);
            this.clearRescan(workdir);
          }
        }
      }
      void this.reconcile(workdir)
        .then(() => this.retryAttempts.delete(workdir))
        .catch((rerr) => {
          log.warn('watch reconcile after rollback failed', workdir, String(rerr));
          this.scheduleReconcileRetry(workdir);
        });
      throw err;
    }
  }

  private async reconcile(workdir: string): Promise<void> {
    for (;;) {
      const inflight = this.starting.get(workdir);
      if (inflight) {
        await inflight;
        continue;
      }
      const want = this.effectiveOptions(workdir);
      if (!want) {
        this.clearReconcileRetry(workdir);
        this.clearRescan(workdir);
        this.invalidateRebuildToken(workdir);
        this.closeEntry(workdir);
        return;
      }
      const existing = this.entries.get(workdir);
      if (existing) {
        if (sameWatchOptions(existing, want)) return;
        this.closeEntry(workdir, { flushPending: true });
      }
      const run = this.startInner(workdir, want);
      this.starting.set(workdir, run);
      try {
        await run;
      } finally {
        this.starting.delete(workdir);
        this.stopDuringStart.delete(workdir);
      }
    }
  }

  private effectiveOptions(workdir: string): WatchFilterOptions | null {
    const consumers = this.desired.get(workdir);
    if (!consumers || consumers.size === 0) return null;
    let showIgnoredDirs = false;
    let showMetaFiles = false;
    for (const intent of consumers.values()) {
      if (intent.options.showIgnoredDirs) showIgnoredDirs = true;
      if (!intent.options.hideMetaFiles) showMetaFiles = true;
    }
    return { showIgnoredDirs, hideMetaFiles: !showMetaFiles };
  }

  private scheduleReconcileRetry(workdir: string): void {
    if (this.retryTimers.has(workdir)) return;
    if (!this.desired.has(workdir)) return;
    const attempt = (this.retryAttempts.get(workdir) ?? 0) + 1;
    const capped = Math.min(attempt, RECONCILE_RETRY_BACKOFF_CAP);
    this.retryAttempts.set(workdir, capped);
    if (attempt === RECONCILE_RETRY_BACKOFF_CAP + 1) {
      log.warn('watch reconcile still failing, retrying at capped backoff', workdir);
    }
    const delay = Math.min(
      RECONCILE_RETRY_BASE_MS * 2 ** (capped - 1),
      RECONCILE_RETRY_MAX_MS,
    );
    const timer = setTimeout(() => {
      this.retryTimers.delete(workdir);
      void this.reconcile(workdir)
        .then(() => this.retryAttempts.delete(workdir))
        .catch((err) => {
          log.warn('watch reconcile retry failed', workdir, String(err));
          this.scheduleReconcileRetry(workdir);
        });
    }, delay);
    timer.unref?.();
    this.retryTimers.set(workdir, timer);
  }

  private clearReconcileRetry(workdir: string): void {
    const timer = this.retryTimers.get(workdir);
    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(workdir);
    }
    this.retryAttempts.delete(workdir);
  }

  private async startInner(workdir: string, opts: WatchFilterOptions): Promise<void> {
    const matcher = await loadIgnoreMatcher(workdir, {
      hideMetaFiles: opts.hideMetaFiles,
      honorVcsIgnore: false,
      showIgnoredDirs: opts.showIgnoredDirs,
    });

    if (this.stopDuringStart.delete(workdir) || !this.desired.has(workdir)) {
      log.info('watch start cancelled by stop during startup', workdir);
      return;
    }

    const entry: WatchEntry = {
      watcher: null as unknown as ReturnType<WorkdirWatchFn>,
      matcher,
      hideMetaFiles: opts.hideMetaFiles,
      showIgnoredDirs: opts.showIgnoredDirs,
      pending: new Map(),
      flushTimer: null,
      closed: false,
      rebuildToken: null,
    };
    const watcher = this.watch(workdir, { recursive: true }, (eventType, filename) => {
      if (entry.closed) return;
      if (filename === null) {
        this.requestRescan(workdir);
        return;
      }
      void this.handleRaw(workdir, entry, eventType, filename.toString());
    });
    watcher.on('error', (err) => {
      log.warn('fs.watch error, dropping watcher', workdir, String(err));
      if (entry.closed || this.entries.get(workdir) !== entry) return;
      this.closeEntry(workdir, { flushPending: true });
      void this.reconcile(workdir)
        .then(() => this.retryAttempts.delete(workdir))
        .catch((rerr) => {
          log.warn('watch reconcile after error failed', workdir, String(rerr));
          this.scheduleReconcileRetry(workdir);
        });
    });
    entry.watcher = watcher;
    if (this.stopDuringStart.delete(workdir) || !this.desired.has(workdir)) {
      entry.closed = true;
      try {
        watcher.close();
      } catch {
      }
      log.info('watch start cancelled by stop during startup', workdir);
      return;
    }
    this.entries.set(workdir, entry);
    log.info('watch started', workdir);
  }

  stop(workdir: string, consumerId: string = WorkdirWatchManager.DEFAULT_CONSUMER): void {
    const consumers = this.desired.get(workdir);
    if (consumers) {
      consumers.delete(consumerId);
      if (consumers.size > 0) {
        void this.reconcile(workdir)
          .then(() => this.retryAttempts.delete(workdir))
          .catch((err) => {
            log.warn('watch reconcile after partial stop failed', workdir, String(err));
            this.scheduleReconcileRetry(workdir);
          });
        return;
      }
      this.desired.delete(workdir);
    }
    this.clearReconcileRetry(workdir);
    this.clearRescan(workdir);
    this.invalidateRebuildToken(workdir);
    if (this.starting.has(workdir)) this.stopDuringStart.add(workdir);
    this.closeEntry(workdir);
  }

  private requestRescan(workdir: string): void {
    if (!this.desired.has(workdir)) return;
    const recent = this.rescans.get(workdir);
    if (recent) {
      recent.owed = true;
      return;
    }
    const timer = setTimeout(() => {
      const owed = this.rescans.get(workdir)?.owed;
      this.rescans.delete(workdir);
      if (owed) this.requestRescan(workdir);
    }, RESCAN_INTERVAL_MS);
    timer.unref?.();
    this.rescans.set(workdir, { owed: false, timer });
    this.emit({ workdir, type: 'rescan', relPath: '' });
  }

  private clearRescan(workdir: string): void {
    clearTimeout(this.rescans.get(workdir)?.timer);
    this.rescans.delete(workdir);
  }

  private invalidateRebuildToken(workdir: string): void {
    const token = this.rebuildTokens.get(workdir);
    if (!token) return;
    token.alive = false;
    this.rebuildTokens.delete(workdir);
  }

  private flushPending(entry: WatchEntry): void {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    if (entry.pending.size === 0) return;
    const batch = [...entry.pending.values()];
    entry.pending.clear();
    for (const evt of batch) this.emit(evt);
  }

  private closeEntry(workdir: string, opts?: { flushPending?: boolean }): void {
    const entry = this.entries.get(workdir);
    if (!entry) return;
    entry.closed = true;
    this.entries.delete(workdir);
    if (opts?.flushPending) {
      const token = this.rebuildTokens.get(workdir) ?? { alive: true };
      this.rebuildTokens.set(workdir, token);
      entry.rebuildToken = token;
      this.flushPending(entry);
    } else {
      this.invalidateRebuildToken(workdir);
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer);
        entry.flushTimer = null;
      }
      entry.pending.clear();
    }
    try {
      entry.watcher.close();
    } catch {
    }
    log.info('watch stopped', workdir);
  }

  stopAll(): void {
    this.desired.clear();
    for (const token of this.rebuildTokens.values()) token.alive = false;
    this.rebuildTokens.clear();
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.retryAttempts.clear();
    for (const workdir of [...this.rescans.keys()]) this.clearRescan(workdir);
    for (const workdir of [...this.starting.keys()]) this.stopDuringStart.add(workdir);
    for (const workdir of [...this.entries.keys()]) this.closeEntry(workdir);
  }

  private async handleRaw(
    workdir: string,
    entry: WatchEntry,
    eventType: string,
    rawFilename: string,
  ): Promise<void> {
    if (entry.closed || this.entries.get(workdir) !== entry) return;
    const relPath = rawFilename.split(path.sep).join('/');
    if (relPath === '' || relPath.startsWith('..')) return;
    if (relPath.endsWith(XDT_TMP_SUFFIX)) return;
    if (entry.matcher.ignores(relPath, false) && entry.matcher.ignores(relPath, true)) return;
    if (isInsideAlwaysIgnoredDir(relPath)) return;
    if (!isAlwaysIgnoredDirItself(relPath) && eventAlwaysIgnore.ignores(relPath, true)) return;

    let type: RemoteFileTreeEvent['type'];
    if (eventType === 'change') {
      type = 'change';
    } else {
      try {
        await fs.lstat(path.join(workdir, relPath));
        type = 'add';
      } catch {
        type = 'unlink';
      }
    }
    if (!entry.closed && this.entries.get(workdir) === entry) {
      this.enqueue(entry, { workdir, type, relPath });
      return;
    }
    if (!entry.rebuildToken?.alive || !this.desired.has(workdir)) return;
    const current = this.entries.get(workdir);
    if (current && !current.closed) {
      if (current.matcher.ignores(relPath, false) && current.matcher.ignores(relPath, true)) return;
      this.enqueue(current, { workdir, type, relPath });
      return;
    }
    this.emit({ workdir, type, relPath });
  }

  private enqueue(entry: WatchEntry, event: RemoteFileTreeEvent): void {
    if (entry.closed) return;
    entry.pending.set(`${event.type}::${event.relPath}`, event);
    if (entry.flushTimer) return;
    entry.flushTimer = setTimeout(() => {
      entry.flushTimer = null;
      if (entry.closed) return;
      this.flushPending(entry);
    }, COALESCE_MS);
    entry.flushTimer.unref?.();
  }
}
