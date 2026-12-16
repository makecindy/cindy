import path from 'node:path';

import { createLogger } from '../logger.js';
import type { WatchedFsEvent } from '../watcher-host/protocol.js';
import type { WatcherHostSubscription } from '../watcher-host/WatcherHostClient.js';
import {
  readGitHead,
  resolveHeadLocation,
  type GitHeadInfo,
} from './headReader.js';

const log = createLogger('git-context');

export type GitWatchSubscribeFn = (
  dir: string,
  ignore: string[],
  onEvents: (events: WatchedFsEvent[]) => void,
  onError: (message: string) => void,
) => Promise<WatcherHostSubscription>;

const defaultSubscribeFn: GitWatchSubscribeFn = async () => {
  throw new Error('GitContextService requires subscribeFn');
};

export interface GitContextSnapshot {
  workdir: string;
  head: GitHeadInfo | null;
}

export type GitWatchAuthorizer = (gitDir: string | null) => Promise<boolean>;

export interface GitWatchOptions {
  authorizeGitDir?: GitWatchAuthorizer;
}

interface WatchEntry {
  consumers: Map<string, GitWatchAuthorizer | null>;
  subscription: WatcherHostSubscription | null;
  debounce: ReturnType<typeof setTimeout> | null;
  starting: Promise<void> | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

const HEAD_REREAD_DEBOUNCE_MS = 80;

const UNWATCH_GRACE_MS = 1500;

const GITDIR_IGNORE_SUBDIRS = ['objects', 'refs', 'logs', 'lfs', 'modules', 'worktrees', 'hooks', 'info'];

export class GitContextService {
  private readonly watches = new Map<string, WatchEntry>();
  private readonly lastSnapshot = new Map<string, GitHeadInfo | null>();
  private readonly onChanged: (snapshot: GitContextSnapshot) => void;
  private readonly subscribeFn: GitWatchSubscribeFn;
  private readonly unwatchGraceMs: number;

  constructor(opts: {
    onChanged: (snapshot: GitContextSnapshot) => void;
    subscribeFn?: GitWatchSubscribeFn;
    unwatchGraceMs?: number;
  }) {
    this.onChanged = opts.onChanged;
    this.subscribeFn = opts.subscribeFn ?? defaultSubscribeFn;
    this.unwatchGraceMs = opts.unwatchGraceMs ?? UNWATCH_GRACE_MS;
  }

  async get(workdir: string, options?: GitWatchOptions): Promise<GitContextSnapshot> {
    const key = path.resolve(workdir);
    const head = await readGitHead(key, options?.authorizeGitDir
      ? { authorizeGitDir: options.authorizeGitDir }
      : undefined);
    this.lastSnapshot.set(key, head);
    return { workdir: key, head };
  }

  async watch(workdir: string, consumer: string, options?: GitWatchOptions): Promise<void> {
    const key = path.resolve(workdir);
    const authorize = options?.authorizeGitDir ?? null;
    const existing = this.watches.get(key);
    if (existing) {
      existing.consumers.set(consumer, authorize ?? existing.consumers.get(consumer) ?? null);
      if (existing.graceTimer) {
        clearTimeout(existing.graceTimer);
        existing.graceTimer = null;
        log.debug('watch revived within grace', { workdir: key });
      }
      await existing.starting;
      return;
    }
    const entry: WatchEntry = {
      consumers: new Map([[consumer, authorize]]),
      subscription: null,
      debounce: null,
      starting: null,
      graceTimer: null,
    };
    this.watches.set(key, entry);
    entry.starting = this.startSubscription(key, entry).finally(() => {
      entry.starting = null;
    });
    await entry.starting;
  }

  async unwatch(workdir: string, consumer: string): Promise<void> {
    const key = path.resolve(workdir);
    const entry = this.watches.get(key);
    if (!entry) return;
    if (!entry.consumers.delete(consumer) || entry.consumers.size) return;
    if (entry.graceTimer) return;
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      void this.teardownIfIdle(key, entry);
    }, this.unwatchGraceMs);
    entry.graceTimer.unref?.();
  }

  async dispose(): Promise<void> {
    const keys = [...this.watches.keys()];
    await Promise.all(
      keys.map(async (key) => {
        const entry = this.watches.get(key);
        if (!entry) return;
        this.watches.delete(key);
        if (entry.debounce) clearTimeout(entry.debounce);
        if (entry.graceTimer) clearTimeout(entry.graceTimer);
        if (entry.starting) await entry.starting.catch(() => undefined);
        await entry.subscription?.unsubscribe().catch(() => undefined);
      }),
    );
  }

  private async teardownIfIdle(key: string, entry: WatchEntry): Promise<void> {
    if (this.watches.get(key) !== entry) return;
    if (entry.consumers.size) return;
    this.watches.delete(key);
    if (entry.debounce) clearTimeout(entry.debounce);
    if (entry.starting) await entry.starting.catch(() => undefined);
    if (entry.subscription) {
      await entry.subscription.unsubscribe().catch((err) => {
        log.warn('unsubscribe failed', { workdir: key, err: String(err) });
      });
    }
  }

  private async startSubscription(key: string, entry: WatchEntry): Promise<void> {
    const loc = await resolveHeadLocation(key);
    if (!loc) return;
    try {
      const ignore = GITDIR_IGNORE_SUBDIRS.map((d) => path.join(loc.gitDir, d));
      const subscription = await this.subscribeFn(
        loc.gitDir,
        ignore,
        (events) => {
          const hit = events.some((e) => path.resolve(e.path) === loc.headPath);
          if (hit) this.scheduleReread(key);
        },
        (message) => {
          log.warn('watcher error', { workdir: key, err: message });
        },
      );
      if (this.watches.get(key) !== entry) {
        await subscription.unsubscribe().catch(() => undefined);
        return;
      }
      entry.subscription = subscription;
      this.scheduleReread(key);
    } catch (err) {
      log.warn('subscribe failed (branch badge falls back to on-demand reads)', {
        workdir: key,
        err: String(err),
      });
    }
  }

  private scheduleReread(key: string): void {
    const entry = this.watches.get(key);
    if (!entry) return;
    if (entry.debounce) clearTimeout(entry.debounce);
    entry.debounce = setTimeout(() => {
      entry.debounce = null;
      void this.rereadAndBroadcast(key);
    }, HEAD_REREAD_DEBOUNCE_MS);
  }

  private async authorizeConsumersForGitDir(key: string, entry: WatchEntry, gitDir: string | null): Promise<boolean> {
    let allowed = false;
    for (const [consumer, authorize] of [...entry.consumers]) {
      if (this.watches.get(key) !== entry) return false;
      if (!authorize) {
        allowed = true;
        continue;
      }
      let ok = false;
      try {
        ok = (await authorize(gitDir)) === true;
      } catch {
        ok = false;
      }
      if (this.watches.get(key) !== entry) return false;
      if (!ok) {
        entry.consumers.delete(consumer);
        log.debug('watch authorization revoked', { workdir: key, consumer });
        continue;
      }
      allowed = true;
    }
    if (!allowed) {
      await this.teardownIfIdle(key, entry);
      return false;
    }
    return true;
  }

  private async rereadAndBroadcast(key: string): Promise<void> {
    const entry = this.watches.get(key);
    if (!entry) return;
    const hasAuthorizer = [...entry.consumers.values()].some((authorize) => authorize !== null);
    let seenGitDir: string | null = null;
    const authorizeGitDir = hasAuthorizer
      ? async (gitDir: string): Promise<boolean> => {
          seenGitDir = gitDir;
          return this.authorizeConsumersForGitDir(key, entry, gitDir);
        }
      : undefined;
    const head = await readGitHead(key, authorizeGitDir ? { authorizeGitDir } : undefined);
    if (this.watches.get(key) !== entry) return;
    if (hasAuthorizer && !(await this.authorizeConsumersForGitDir(key, entry, seenGitDir))) return;
    const prev = this.lastSnapshot.get(key);
    if (prev !== undefined && headEquals(prev, head)) return;
    this.lastSnapshot.set(key, head);
    this.onChanged({ workdir: key, head });
  }
}

function headEquals(a: GitHeadInfo | null, b: GitHeadInfo | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.branch === b.branch && a.shortSha === b.shortSha;
}
