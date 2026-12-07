import { watch as watchDirectory } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readGitHead, resolveGitCommonDir, resolveHeadLocation, type GitHeadInfo } from '../../../desktop/src/main/git-context/headReader.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readOwnerWorktreeScope, resolveOwnedDirectory, scopeAuthorizesDirectory } from '../agent/worktree-read-scope.js';

export type WatchHeadDirectory = (directory: string, changed: () => void, failed: () => void) => () => void;
const watchHeadDirectory: WatchHeadDirectory = (directory, changed, failed) => {
  const watcher = watchDirectory(directory, { persistent: false }, (_event, filename) => {
    if (filename === null || filename === 'HEAD') changed();
  });
  watcher.on('error', failed);
  return () => watcher.close();
};

interface Watch {
  documents: Set<string>;
  active?: { abort: AbortController; ready?: Promise<void>; stop?: () => void; timer?: ReturnType<typeof setTimeout>; head?: string; reading: boolean; dirty: boolean };
}

export function createHostGitWatcher(deps: {
  owner(): HostIpcOwnerStamp;
  boundaryPending(): boolean;
  held(): boolean;
  captureScope(): () => boolean;
  publish(stream: string, owner: HostIpcOwnerStamp, change: { workdir: string; head: GitHeadInfo | null }): void;
  watchDirectory?: WatchHeadDirectory;
}) {
  const streams = new Map<string, { owner: HostIpcOwnerStamp; watches: Map<string, Watch> }>();
  const subscribe = deps.watchDirectory ?? watchHeadDirectory;
  function stop(entry: Watch) {
    const active = entry.active;
    entry.active = undefined;
    if (!active) return;
    active.abort.abort();
    clearTimeout(active.timer);
    active.stop?.();
  }
  function connect(stream: string, owner: HostIpcOwnerStamp) {
    if (deps.boundaryPending() || !owner.dataOwnerId || !matchesHostIpcOwnerStamp(owner, deps.owner())
      || streams.has(stream) || streams.size >= 32) return;
    const entry = { owner, watches: new Map<string, Watch>() };
    streams.set(stream, entry);
    return () => {
      if (streams.get(stream) !== entry) return;
      streams.delete(stream);
      for (const watch of entry.watches.values()) stop(watch);
    };
  }

  async function start(stream: string, owner: HostIpcOwnerStamp, workdir: string, entry: Watch, signal?: AbortSignal) {
    if (entry.active) return entry.active.ready;
    if (deps.held() || deps.boundaryPending() || !matchesHostIpcOwnerStamp(owner, deps.owner())) return;
    const active: NonNullable<Watch['active']> = {
      abort: new AbortController(), reading: false, dirty: false,
    };
    entry.active = active;
    active.ready = startSubscription(stream, owner, workdir, entry, active, signal);
    return active.ready;
  }

  async function startSubscription(stream: string, owner: HostIpcOwnerStamp, workdir: string, entry: Watch,
    active: NonNullable<Watch['active']>, signal?: AbortSignal) {
    function stopSafely() { if (entry.active === active) stop(entry); }
    signal?.addEventListener('abort', stopSafely, { once: true });
    try {
      signal?.throwIfAborted();
      const scopeIsCurrent = deps.captureScope();
      const current = () => entry.active === active && !deps.held() && !deps.boundaryPending()
        && matchesHostIpcOwnerStamp(owner, deps.owner()) && scopeIsCurrent();
      const db = getCurrentDbClientSnapshot();
      if (!db || db.userId !== owner.dataOwnerId) throwIpcError('PERMISSION_DENIED', 'No active project owner');
      const scope = () => readOwnerWorktreeScope(db, active.abort.signal);
      const readScope = await scope();
      const directory = await resolveOwnedDirectory(workdir, readScope);
      if (!directory) throwIpcError('PERMISSION_DENIED', 'Directory is outside this account projects');
      const location = await runBoundedWorkdirOperation(directory, 'git-head-location:' + directory, 5_000,
        () => resolveHeadLocation(directory)).catch(() => null);
      if (!location) throwIpcError('PRECONDITION_FAILED', 'Git HEAD location is unavailable');
      const gitDir = await runBoundedWorkdirOperation(location.gitDir, 'git-head-realpath:' + location.gitDir, 5_000,
        () => realpath(location.gitDir)).catch(() => null);
      async function authorize(target: string, roots: Awaited<ReturnType<typeof scope>>) {
        if (target !== gitDir || !(await scopeAuthorizesDirectory(roots, target))) return false;
        const common = await runBoundedWorkdirOperation(target, 'git-common-dir:' + target, 5_000,
          () => resolveGitCommonDir(target)).catch(() => null);
        return common !== null && scopeAuthorizesDirectory(roots, common);
      }
      if (!gitDir || !(await authorize(gitDir, readScope))) throwIpcError('PERMISSION_DENIED', 'Repository is outside this account projects');
      signal?.throwIfAborted();
      if (!current() || db !== getCurrentDbClientSnapshot()) {
        if (deps.held() && matchesHostIpcOwnerStamp(owner, deps.owner())) return stopSafely();
        throwIpcError('PRECONDITION_FAILED', 'Git watch startup was interrupted');
      }

      const read = async () => {
        if (!current() || db !== getCurrentDbClientSnapshot()) return stopSafely();
        active.reading = true;
        active.dirty = false;
        try {
          const roots = await scope();
          if (await resolveOwnedDirectory(workdir, roots) !== directory || !current()) return stopSafely();
          const head = await readGitHead(directory, { authorizeGitDir: target => authorize(target, roots) });
          if (!current() || db !== getCurrentDbClientSnapshot()) return stopSafely();
          const revision = JSON.stringify(head);
          if (active.head !== revision) {
            active.head = revision;
            deps.publish(stream, owner, { workdir, head });
          }
        } catch { stopSafely(); }
        finally {
          active.reading = false;
          if (active.dirty && current()) schedule();
        }
      };
      function schedule() {
        if (!current()) return stopSafely();
        active.dirty = true;
        if (active.reading || active.timer) return;
        active.timer = setTimeout(() => {
          active.timer = undefined;
          void read();
        }, 80);
        active.timer.unref();
      }
      active.stop = subscribe(gitDir, schedule, stopSafely);
      schedule();
    } catch (error) {
      if (entry.active === active) stop(entry);
      throw error;
    } finally {
      signal?.removeEventListener('abort', stopSafely);
    }
  }

  return {
    connect,
    async change(ctx: HostIpcHandlerContext, stream: string, directory: string, enabled: boolean) {
      if (!path.isAbsolute(directory) || directory.includes('\0')) throwIpcError('INVALID_PARAMS', 'Invalid workdir');
      const connection = streams.get(stream);
      const doc = ctx.callerDocument;
      if (!connection || !doc || !matchesHostIpcOwnerStamp(ctx.owner, connection.owner)) {
        if (!enabled && doc) return;
        throwIpcError('PRECONDITION_FAILED', 'The Git event subscription is unavailable');
      }
      const workdir = path.resolve(directory);
      let entry = connection.watches.get(workdir);
      if (!enabled) {
        if (!entry) return;
        entry.documents.delete(doc);
        if (!entry.documents.size) { connection.watches.delete(workdir); stop(entry); }
        return;
      }
      if (!entry) {
        if (connection.watches.size >= 64) throwIpcError('PRECONDITION_FAILED', 'Too many Git watches');
        entry = { documents: new Set() };
        connection.watches.set(workdir, entry);
      }
      if (entry.documents.size >= 64 && !entry.documents.has(doc)) throwIpcError('PRECONDITION_FAILED', 'Too many Git watch documents');
      entry.documents.add(doc);
      try {
        await start(stream, connection.owner, workdir, entry, ctx.signal);
        ctx.signal.throwIfAborted();
      } catch (error) {
        if (!entry.active && !deps.held() && connection.watches.get(workdir) === entry)
          connection.watches.delete(workdir);
        throw error;
      }
    },
    pause() {
      for (const connection of streams.values()) for (const entry of connection.watches.values()) stop(entry);
    },
    resume() {
      for (const [stream, connection] of streams) for (const [workdir, entry] of connection.watches) {
        void start(stream, connection.owner, workdir, entry).catch(() => {
          if (connection.watches.get(workdir) === entry && !entry.active) connection.watches.delete(workdir);
        });
      }
    },
    clear() {
      for (const connection of streams.values()) {
        for (const entry of connection.watches.values()) stop(entry);
        connection.watches.clear();
      }
    },
  };
}
