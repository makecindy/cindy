import fs from 'node:fs';
import path from 'node:path';

import type { InstalledGhost } from '../../shared/ghost.js';
import { isValidPluginInstallRelId } from '../../shared/pluginIdentity.js';
import { isPathWatchLive, watchPath, type PathWatcher } from '../pathWatch.js';

const SNAPSHOT_TTL_MS = 60_000;
const ROOT_STAT_TTL_MS = 2_000;
const WATCH_INVALIDATE_DEBOUNCE_MS = 50;

export class GhostNotificationIndex {
  private generation = 0;
  private snapshot: { generation: number; expires: number; ghosts: InstalledGhost[] } | null = null;
  private pending: { generation: number; promise: Promise<InstalledGhost[]> } | null = null;
  private rootsKey = '';
  private watchedRootPaths: string[] = [];
  private lastRootStatAt = Number.NEGATIVE_INFINITY;
  private watchers: PathWatcher[] = [];
  private watched = false;
  private watchEpoch = 0;
  private watchDirty = false;
  private watchInvalidateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: {
    roots(): string[];
    scan(): Promise<InstalledGhost[]>;
    now?: () => number;
  }) {}

  invalidate(): void {
    this.clearWatchInvalidateTimer();
    this.watchDirty = false;
    this.generation++;
    this.snapshot = null;
    this.pending = null;
  }

  dispose(): void {
    this.invalidate();
    this.closeWatchers();
    this.rootsKey = '';
  }

  private clearWatchInvalidateTimer(): void {
    if (this.watchInvalidateTimer !== null) {
      clearTimeout(this.watchInvalidateTimer);
      this.watchInvalidateTimer = null;
    }
  }

  private scheduleWatchInvalidation(epoch: number): void {
    this.watchDirty = true;
    this.clearWatchInvalidateTimer();
    this.watchInvalidateTimer = setTimeout(() => {
      this.watchInvalidateTimer = null;
      if (epoch !== this.watchEpoch || !this.watchDirty) return;
      this.invalidate();
    }, WATCH_INVALIDATE_DEBOUNCE_MS);
    this.watchInvalidateTimer.unref?.();
  }

  private flushPendingWatchInvalidation(): void {
    if (!this.watchDirty) return;
    this.invalidate();
  }

  private closeWatchers(): void {
    this.watchEpoch++;
    this.watched = false;
    this.watchedRootPaths = [];
    this.lastRootStatAt = Number.NEGATIVE_INFINITY;
    this.clearWatchInvalidateTimer();
    this.watchDirty = false;
    for (const watcher of this.watchers) watcher.close();
    this.watchers = [];
  }

  private observeRoots(roots: string[], now: number): void {
    const key = JSON.stringify(roots.map(root => {
      try {
        const stat = fs.lstatSync(root, { bigint: true });
        return [
          root,
          stat.dev.toString(),
          stat.ino.toString(),
          stat.birthtimeMs.toString(),
          stat.isDirectory(),
          stat.isSymbolicLink(),
        ];
      } catch { return [root, null]; }
    }));
    if (this.watched && key === this.rootsKey) {
      this.watchedRootPaths = [...roots];
      this.lastRootStatAt = now;
      return;
    }
    this.closeWatchers();
    this.invalidate();
    this.rootsKey = key;
    const epoch = this.watchEpoch;
    try {
      for (const [index, root] of roots.entries()) {
        const watcher = watchPath(root, { recursive: true, persistent: false }, (_event, filename) => {
          if (epoch !== this.watchEpoch) return;
          if (filename === null || notificationDiscoveryFileChanged(index, String(filename))) {
            this.scheduleWatchInvalidation(epoch);
          }
        });
        watcher.on('error', () => {
          if (epoch !== this.watchEpoch) return;
          this.invalidate(); this.closeWatchers();
        });
        this.watchers.push(watcher);
      }
      this.watched = true;
      this.watchedRootPaths = [...roots];
      this.lastRootStatAt = now;
    } catch {
      this.closeWatchers();
    }
  }

  read(): Promise<InstalledGhost[]> {
    const now = this.deps.now?.() ?? Date.now();
    this.flushPendingWatchInvalidation();
    const roots = this.deps.roots();
    const hasReusableState =
      (this.snapshot?.generation === this.generation && this.snapshot.expires > now) ||
      this.pending?.generation === this.generation;
    const canReuseRoots =
      this.watched &&
      hasReusableState &&
      sameRootPaths(roots, this.watchedRootPaths) &&
      now >= this.lastRootStatAt &&
      now - this.lastRootStatAt < ROOT_STAT_TTL_MS;
    if (!canReuseRoots) {
      this.observeRoots(roots, now);
    }
    if (this.snapshot?.generation === this.generation && this.snapshot.expires > now && this.watchers.every(isPathWatchLive)) {
      return Promise.resolve(this.snapshot.ghosts);
    }
    if (this.pending?.generation === this.generation) return this.pending.promise;
    const generation = this.generation;
    const pending = { generation, promise: this.deps.scan().then(ghosts => {
      const candidates = ghosts.filter(ghost => ghost.enabled && ghost.manifest.subscribe?.topics?.length);
      if (this.watched && this.watchers.every(isPathWatchLive) && !this.watchDirty && generation === this.generation) {
        this.snapshot = { generation, ghosts: candidates, expires: (this.deps.now?.() ?? Date.now()) + SNAPSHOT_TTL_MS };
      }
      return candidates;
    }).finally(() => {
      if (this.pending === pending) this.pending = null;
    }) };
    this.pending = pending;
    return pending.promise;
  }
}

function sameRootPaths(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function notificationDiscoveryFileChanged(rootIndex: number, filename: string): boolean {
  const relative = filename.split(path.sep).join('/');
  if (relative === '' || relative === '_ns' || /^_ns\/[^/]+$/.test(relative)) return true;
  if (rootIndex === 0) {
    return (relative.endsWith('/.disabled') && isValidPluginInstallRelId(relative.slice(0, -'/.disabled'.length)))
      || isValidPluginInstallRelId(relative);
  }
  return relative.endsWith('.json') && isValidPluginInstallRelId(relative.slice(0, -5));
}
