import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { isScopedPeer } from '@cindy/device-link';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { extractIpcError } from '@/utils/ipcError';
import { createLogger } from '@/lib/logger';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useDeviceLinkReconnectEpoch } from '@/features/device-link/useDeviceLinkReconnectEpoch';
import {
  deviceSupportsRevealIgnoredDirs,
  fileBrowserApiFor,
  isChannelNotAllowedError,
  onFileTreeEventFor,
  startWatchFor,
  stopWatchFor,
} from '@/lib/fileBrowserTransport';
import { loadExpandedSet, saveExpandedSet } from '../lib/expandedStore';
import { fileContentScope, invalidateCachedFile, invalidateWorkdirCache } from '../lib/fileContentCache';
import {
  BUILTIN_IGNORE_ALWAYS,
  BUILTIN_IGNORE_REVEALABLE,
} from '../../../../../shared/ignoreNames';

const log = createLogger('useFileTree');

export interface DirEntry {
  name: string;
  relPath: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
  symlinkTarget?: string;
}

interface UseFileTreeOptions {
  workdir: string;
  enabled?: boolean;
  displayedDirectory?: string;
  remoteHostId?: string | null;
  deviceId?: string | null;
  hideMetaFiles?: boolean;
  docMode?: boolean;
  showIgnoredDirs?: boolean;
}

type FileTreeStoreOptions = Required<Omit<UseFileTreeOptions, 'displayedDirectory' | 'enabled'>>;

export interface UseFileTreeReturn {
  entries: ReadonlyMap<string, readonly DirEntry[]>;
  expanded: ReadonlySet<string>;
  loadingPaths: ReadonlySet<string>;
  initialLoading: boolean;
  loadError: 'channel-not-allowed' | 'load-failed' | null;

  treeIdentityKey: string;
  showIgnoredDirsSupported?: boolean | null;

  storeKey: string;

  toggleFolder: (relPath: string) => void;
  collapseAll: () => void;
  refresh: () => Promise<void>;
  expandToPath: (relPath: string, kind?: 'file' | 'directory', refreshTarget?: boolean) => Promise<void>;
}

const ROOT_KEY = '';
const EVENT_COALESCE_MS = 50;
const RESTORE_CONCURRENCY = 8;
const RESTORE_BATCH_WINDOW_MS = 16;

function entriesStructurallyEqual(
  a: readonly DirEntry[],
  b: readonly DirEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.relPath !== y.relPath) return false;
    if (x.name !== y.name) return false;
    if (x.type !== y.type) return false;
    if (x.type === 'file' && (x.size !== y.size || x.mtimeMs !== y.mtimeMs)) return false;
    if (x.symlinkTarget !== y.symlinkTarget) return false;
  }
  return true;
}

interface FileTreeStore {
  readonly key: string;
  readonly workdir: string;
  readonly remoteHostId: string | null;
  readonly deviceId: string | null;
  readonly hideMetaFiles: boolean;
  readonly docMode: boolean;
  readonly showIgnoredDirs: boolean;
  snapshot: {
    entries: ReadonlyMap<string, readonly DirEntry[]>;
    expanded: ReadonlySet<string>;
    loadingPaths: ReadonlySet<string>;
    initialLoading: boolean;
    loadError: 'channel-not-allowed' | 'load-failed' | null;
  };
  seeded: boolean;
  borrowedDirs: Set<string>;
  readonly persistedExpanded: ReadonlySet<string>;
  tokens: Map<string, number>;
  inFlight: Map<string, DirectoryRefresh>;
  pendingEventPaths: Set<string>;
  rescanRequested: boolean;
  rescanning: boolean;
  eventFlushTimer: ReturnType<typeof setTimeout> | null;
  watcherOff: (() => void) | null;
  watchReady: boolean;
  watchPending?: symbol;
  watchRetry?: ReturnType<typeof setTimeout>;
  refCount: number;
  restoreGeneration: number;
  restoreQueue: DirectoryRestoreQueue | null;
  pendingRestoreBatch: PendingRestoreBatch;
  listeners: Map<() => void, string>;
}

const EMPTY_TREE: FileTreeStore['snapshot'] = {
  entries: new Map(),
  expanded: new Set([ROOT_KEY]),
  loadingPaths: new Set(),
  initialLoading: true,
  loadError: null,
};

interface QueuedRestoreUpdate {
  list: readonly DirEntry[];
  token: number;
}

interface PendingRestoreBatch {
  updates: Map<string, QueuedRestoreUpdate>;
  missing: Map<string, number>;
  loadingDone: Set<string>;
  timer: ReturnType<typeof setTimeout> | null;
  rafId: number | null;
}

interface DirectoryRestoreQueue {
  priority: string[];
  pending: Set<string>;
  promise: Promise<void>;
}

interface DirectoryRefresh {
  promise: Promise<void>;
  trailing: boolean;
  trailingScheduled: boolean;
}

const stores = new Map<string, FileTreeStore>();

subscribeDataOwnerGeneration(() => {
  for (const store of [...stores.values()]) {
    disposeStore(store);
  }
});

export function hasFileTreeWatcher(workdir: string, remoteHostId: string | null, deviceId: string | null): boolean {
  for (const tree of stores.values()) {
    if (tree.watchReady && tree.refCount > 0 && tree.workdir === workdir && tree.remoteHostId === remoteHostId && tree.deviceId === deviceId) {
      return true;
    }
  }
  return false;
}

function invalidateUnwatchedCache(store: FileTreeStore): void {
  if (!hasFileTreeWatcher(store.workdir, store.remoteHostId, store.deviceId)) {
    invalidateWorkdirCache(fileContentScope(store.workdir, store.remoteHostId, store.deviceId));
  }
}

type AliasChange = { workdir: string; remoteHostId: string | null; deviceId: string | null; relPath: string };
const aliasChangeListeners = new Set<(change: AliasChange) => void>();
export function onDirectoryAliasChange(listener: (change: AliasChange) => void): () => void {
  aliasChangeListeners.add(listener);
  return () => { aliasChangeListeners.delete(listener); };
}

function notifyAliasChange(store: FileTreeStore, relPath: string): void {
  const { workdir, remoteHostId, deviceId } = store;
  for (const listener of aliasChangeListeners) listener({ workdir, remoteHostId, deviceId, relPath });
}

type DirectoryAlias = DirEntry & { type: 'directory'; symlinkTarget: string };

const directoryAliasesByListing = new WeakMap<readonly DirEntry[], readonly DirectoryAlias[]>();

function directoryAliasesForListing(entries: readonly DirEntry[]): readonly DirectoryAlias[] {
  const cached = directoryAliasesByListing.get(entries);
  if (cached) return cached;
  const aliases = entries.filter(
    (entry): entry is DirectoryAlias => entry.type === 'directory' && entry.symlinkTarget !== undefined,
  );
  directoryAliasesByListing.set(entries, aliases);
  return aliases;
}

export function fileTreeEventPaths(
  workdir: string,
  relPath: string,
  remoteHostId: string | null,
  deviceId: string | null,
): Set<string> {
  const paths = new Set([relPath]);
  for (const store of stores.values()) {
    if (store.workdir !== workdir || store.remoteHostId !== remoteHostId || store.deviceId !== deviceId) continue;
    for (const entries of store.snapshot.entries.values()) {
      for (const entry of directoryAliasesForListing(entries)) {
        const alias = directoryAliasEventPath(entry, relPath);
        if (alias !== null) paths.add(alias);
      }
    }
  }
  return paths;
}

function directoryAliasEventPath(entry: DirectoryAlias, eventRelPath: string): string | null {
  if (eventRelPath === entry.symlinkTarget || entry.symlinkTarget.startsWith(`${eventRelPath}/`)) return entry.relPath;
  const prefix = entry.symlinkTarget === '' ? '' : `${entry.symlinkTarget}/`;
  return eventRelPath.startsWith(prefix) ? `${entry.relPath}/${eventRelPath.slice(prefix.length)}` : null;
}

function storeKey(opts: FileTreeStoreOptions): string {
  const remote = opts.remoteHostId ? `::remote=${opts.remoteHostId}` : '';
  const device = opts.deviceId ? `::device=${opts.deviceId}` : '';
  const reveal = opts.showIgnoredDirs ? '::reveal' : '';
  return `${opts.workdir}::doc=${opts.docMode}::hideMeta=${opts.hideMetaFiles}${reveal}${remote}${device}`;
}

function treeIdentityKey(
  workdir: string,
  remoteHostId: string | null,
  deviceId: string | null,
): string {
  const remote = remoteHostId ? `::remote=${remoteHostId}` : '';
  const device = deviceId ? `::device=${deviceId}` : '';
  return `${workdir}${remote}${device}`;
}

function emit(store: FileTreeStore): void {
  for (const notify of store.listeners.keys()) notify();
}

const HIDDEN_VIEW_DIR_NAMES = new Set(
  [...BUILTIN_IGNORE_ALWAYS, ...BUILTIN_IGNORE_REVEALABLE]
    .filter((name) => name.endsWith('/'))
    .map((name) => name.slice(0, -1).toLowerCase()),
);

function filterSeedTreeForHiddenView(
  entries: ReadonlyMap<string, readonly DirEntry[]>,
): ReadonlyMap<string, readonly DirEntry[]> {
  const droppedRoots = new Set<string>();
  const next = new Map<string, readonly DirEntry[]>();
  for (const [dir, list] of entries) {
    const kept = list.filter((entry) => {
      if (entry.type === 'directory' && HIDDEN_VIEW_DIR_NAMES.has(entry.name.toLowerCase())) {
        droppedRoots.add(entry.relPath);
        return false;
      }
      return true;
    });
    next.set(dir, kept.length === list.length ? list : kept);
  }
  if (droppedRoots.size === 0) return entries;
  for (const dir of [...next.keys()]) {
    if (dir === ROOT_KEY) continue;
    for (let probe = dir; probe !== ''; ) {
      if (droppedRoots.has(probe)) {
        next.delete(dir);
        break;
      }
      const cut = probe.lastIndexOf('/');
      probe = cut < 0 ? '' : probe.slice(0, cut);
    }
  }
  return next;
}

function findRevealSiblingSnapshot(
  opts: FileTreeStoreOptions,
): FileTreeStore['snapshot'] | null {
  const siblingKey = storeKey({ ...opts, showIgnoredDirs: !opts.showIgnoredDirs });
  return stores.get(siblingKey)?.snapshot ?? null;
}

function pruneExpandedForCurrentTree(
  store: FileTreeStore,
  opts?: { keep?: ReadonlySet<string> },
): void {
  flushRestoreBatch(store);
  if (!store.snapshot.entries.has(ROOT_KEY)) return;
  const reachable = (relPath: string): boolean => {
    const parts = relPath.split('/');
    let parent = ROOT_KEY;
    for (const part of parts) {
      const list = store.snapshot.entries.get(parent);
      if (!list) return true;
      if (parent !== ROOT_KEY && store.borrowedDirs.has(parent)) return true;
      const child = parent === ROOT_KEY ? part : `${parent}/${part}`;
      if (!list.some((entry) => entry.relPath === child)) return false;
      parent = child;
    }
    return true;
  };
  const next = new Set<string>();
  let changed = false;
  for (const relPath of store.snapshot.expanded) {
    if (relPath === ROOT_KEY || opts?.keep?.has(relPath) || reachable(relPath)) next.add(relPath);
    else changed = true;
  }
  if (!changed) return;
  store.snapshot = { ...store.snapshot, expanded: next };
  emit(store);
  saveExpandedSet(store.workdir, next, { showIgnoredDirs: store.showIgnoredDirs });
}

function getOrCreateStore(opts: FileTreeStoreOptions): FileTreeStore {
  const key = storeKey(opts);
  const existing = stores.get(key);
  if (existing) return existing;
  const seed = findRevealSiblingSnapshot(opts);
  const persistedExpanded = loadExpandedSet(opts.workdir, {
    showIgnoredDirs: opts.showIgnoredDirs,
  });
  const seedDisplayable = !!seed && (seed.entries.size > 0 || seed.loadError !== null);
  const store: FileTreeStore = {
    key,
    workdir: opts.workdir,
    remoteHostId: opts.remoteHostId,
    deviceId: opts.deviceId,
    hideMetaFiles: opts.hideMetaFiles,
    docMode: opts.docMode,
    showIgnoredDirs: opts.showIgnoredDirs,
    borrowedDirs: new Set(
      seedDisplayable && seed && opts.showIgnoredDirs ? seed.entries.keys() : [],
    ),
    snapshot:
      seedDisplayable && seed
        ? {
            entries: opts.showIgnoredDirs
              ? seed.entries
              : filterSeedTreeForHiddenView(seed.entries),
            expanded: new Set([...seed.expanded, ...persistedExpanded]),
            loadingPaths: new Set(),
            initialLoading: false,
            loadError: seed.loadError,
          }
        : EMPTY_TREE,
    seeded: seedDisplayable && !!seed,
    persistedExpanded,
    tokens: new Map(),
    inFlight: new Map(),
    pendingEventPaths: new Set(),
    rescanRequested: false,
    rescanning: false,
    eventFlushTimer: null,
    watcherOff: null,
    watchReady: false,
    refCount: 0,
    restoreGeneration: 0,
    restoreQueue: null,
    pendingRestoreBatch: {
      updates: new Map(),
      missing: new Map(),
      loadingDone: new Set(),
      timer: null,
      rafId: null,
    },
    listeners: new Map(),
  };
  pruneExpandedForCurrentTree(store, { keep: persistedExpanded });
  stores.set(key, store);
  return store;
}

function dropMissingDirectories(store: FileTreeStore, entries: Map<string, readonly DirEntry[]>, missing: ReadonlySet<string>): void {
  if (!missing.size) return;
  const batch = store.pendingRestoreBatch;
  for (const path of new Set([
    ...entries.keys(),
    ...store.inFlight.keys(),
    ...batch.updates.keys(),
    ...batch.missing.keys(),
  ])) {
    let ancestor = path;
    while (ancestor && !missing.has(ancestor)) ancestor = parentPath(ancestor);
    if (!ancestor) continue;
    entries.delete(path);
    batch.updates.delete(path);
    batch.missing.delete(path);
    store.tokens.set(path, (store.tokens.get(path) ?? 0) + 1);
    const request = store.inFlight.get(path);
    if (request) request.trailing = false;
  }
}

function invalidateRetargetedDirectories(
  store: FileTreeStore,
  entries: Map<string, readonly DirEntry[]>,
  retargeted: readonly DirEntry[],
  displayed?: ReadonlySet<string>,
): string[] {
  if (retargeted.length === 0) return [];
  const batch = store.pendingRestoreBatch;
  const reload: string[] = [];
  for (const key of new Set([
    ...entries.keys(),
    ...store.inFlight.keys(),
    ...batch.updates.keys(),
    ...batch.missing.keys(),
  ])) {
    if (retargeted.some((entry) => key === entry.relPath || key.startsWith(`${entry.relPath}/`))) {
      entries.delete(key);
      batch.updates.delete(key);
      batch.missing.delete(key);
      store.tokens.set(key, (store.tokens.get(key) ?? 0) + 1);
      if (store.snapshot.expanded.has(key) || displayed?.has(key)) {
        const active = store.inFlight.get(key);
        if (active) active.trailing = true;
        else reload.push(key);
      }
    }
  }
  return reload;
}

function cancelRestoreBatchSchedule(batch: PendingRestoreBatch): void {
  if (batch.rafId !== null) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(batch.rafId);
    }
    batch.rafId = null;
  }
  if (batch.timer !== null) {
    clearTimeout(batch.timer);
    batch.timer = null;
  }
}

function clearPendingRestoreBatch(store: FileTreeStore): void {
  const batch = store.pendingRestoreBatch;
  cancelRestoreBatchSchedule(batch);
  batch.updates.clear();
  batch.missing.clear();
  batch.loadingDone.clear();
}

function hasPendingRestoreBatch(batch: PendingRestoreBatch): boolean {
  return batch.updates.size > 0 || batch.missing.size > 0 || batch.loadingDone.size > 0;
}

function scheduleRestoreBatchFlush(store: FileTreeStore): void {
  const batch = store.pendingRestoreBatch;
  if (batch.rafId !== null || batch.timer !== null) return;
  if (typeof requestAnimationFrame === 'function') {
    batch.rafId = requestAnimationFrame(() => {
      batch.rafId = null;
      flushRestoreBatch(store);
    });
    return;
  }
  batch.timer = setTimeout(() => {
    batch.timer = null;
    flushRestoreBatch(store);
  }, RESTORE_BATCH_WINDOW_MS);
}

function applyDirectoryEntriesUpdate(
  entries: Map<string, readonly DirEntry[]>,
  relPath: string,
  list: readonly DirEntry[],
  retargetedOut: DirEntry[],
  missingOut: Set<string>,
): boolean {
  const prevList = entries.get(relPath);
  if (prevList && entriesStructurallyEqual(prevList, list)) {
    return false;
  }
  const directoriesAndLinks = new Map(
    list
      .filter((entry) => entry.type === 'directory' || entry.symlinkTarget !== undefined)
      .map((entry) => [entry.relPath, entry]),
  );
  for (const old of prevList ?? []) {
    if (old.type === 'directory' && directoriesAndLinks.get(old.relPath)?.type !== 'directory') {
      missingOut.add(old.relPath);
    }
    if (old.symlinkTarget !== directoriesAndLinks.get(old.relPath)?.symlinkTarget) {
      retargetedOut.push(old);
    }
  }
  entries.set(relPath, list);
  return true;
}

function flushRestoreBatch(
  store: FileTreeStore,
  options?: { initialLoading?: boolean },
): void {
  const batch = store.pendingRestoreBatch;
  cancelRestoreBatchSchedule(batch);
  const hasUpdates = hasPendingRestoreBatch(batch);
  const nextInitialLoading = options?.initialLoading;
  const initialLoadingChanged =
    nextInitialLoading !== undefined && store.snapshot.initialLoading !== nextInitialLoading;
  if (!hasUpdates && !initialLoadingChanged) return;

  const updates = batch.updates.size > 0 ? [...batch.updates.entries()] : [];
  const missingEntries = batch.missing.size > 0 ? [...batch.missing.entries()] : [];
  const loadingDone = batch.loadingDone.size > 0 ? [...batch.loadingDone] : [];
  batch.updates.clear();
  batch.missing.clear();
  batch.loadingDone.clear();

  let nextEntries: Map<string, readonly DirEntry[]> | null = null;
  let entriesChanged = false;
  const retargeted: DirEntry[] = [];
  const missingFromUpdates = new Set<string>();
  for (const [relPath, token] of missingEntries) {
    if (store.tokens.get(relPath) === token) {
      missingFromUpdates.add(relPath);
    }
  }

  for (const [relPath, queued] of updates) {
    if (store.tokens.get(relPath) !== queued.token) continue;
    const prevList = nextEntries ? nextEntries.get(relPath) : store.snapshot.entries.get(relPath);
    if (prevList && entriesStructurallyEqual(prevList, queued.list)) continue;
    nextEntries ??= new Map(store.snapshot.entries);
    if (applyDirectoryEntriesUpdate(nextEntries, relPath, queued.list, retargeted, missingFromUpdates)) {
      entriesChanged = true;
    }
  }

  if (missingFromUpdates.size > 0) {
    nextEntries ??= new Map(store.snapshot.entries);
    const sizeBefore = nextEntries.size;
    dropMissingDirectories(store, nextEntries, missingFromUpdates);
    if (nextEntries.size !== sizeBefore) {
      entriesChanged = true;
    }
  }

  const reload = retargeted.length > 0 && nextEntries
    ? invalidateRetargetedDirectories(store, nextEntries, retargeted, displayedDirectoryPaths(store))
    : [];

  let nextLoading: Set<string> | null = null;
  for (const relPath of loadingDone) {
    if (store.inFlight.has(relPath)) continue;
    if (!(nextLoading ?? store.snapshot.loadingPaths).has(relPath)) continue;
    if (!nextLoading) nextLoading = new Set(store.snapshot.loadingPaths);
    nextLoading.delete(relPath);
  }

  if (!entriesChanged && !nextLoading && !initialLoadingChanged) return;

  store.snapshot = {
    ...store.snapshot,
    ...(entriesChanged && nextEntries ? { entries: nextEntries } : {}),
    ...(nextLoading ? { loadingPaths: nextLoading } : {}),
    ...(initialLoadingChanged ? { initialLoading: nextInitialLoading } : {}),
  };
  emit(store);

  for (const entry of retargeted) notifyAliasChange(store, entry.relPath);
  for (const key of reload) void fetchDir(store, key);
}

function unreadTreeError(snapshot: FileTreeStore['snapshot']): FileTreeStore['snapshot']['loadError'] {
  return snapshot.loadError ?? (snapshot.entries.size > 0 ? null : 'load-failed');
}

async function fetchDirOnce(store: FileTreeStore, relPath: string): Promise<void> {
  if (isRevoked(store.deviceId)) {
    const loadError = unreadTreeError(store.snapshot);
    if (loadError !== store.snapshot.loadError) {
      store.snapshot = { ...store.snapshot, loadError };
      emit(store);
    }
    return;
  }
  const myToken = (store.tokens.get(relPath) ?? 0) + 1;
  store.tokens.set(relPath, myToken);

  try {
    const list = await fileBrowserApiFor(store.deviceId).listDir({
      workdir: store.workdir,
      remoteHostId: store.remoteHostId,
      relPath,
      hideMetaFiles: store.hideMetaFiles,
      docMode: store.docMode,
      showIgnoredDirs: store.showIgnoredDirs,
    });
    if (store.tokens.get(relPath) !== myToken) return;
    store.borrowedDirs.delete(relPath);
    if (store.restoreQueue !== null && relPath !== ROOT_KEY) {
      store.pendingRestoreBatch.missing.delete(relPath);
      store.pendingRestoreBatch.updates.set(relPath, { list, token: myToken });
      scheduleRestoreBatchFlush(store);
      return;
    }
    const loadErrorCleared = relPath === ROOT_KEY && store.snapshot.loadError !== null;
    const wasSeeded = store.seeded;
    if (relPath === ROOT_KEY) store.seeded = false;
    const prevList = store.snapshot.entries.get(relPath);
    if (prevList && entriesStructurallyEqual(prevList, list)) {
      if (loadErrorCleared) {
        store.snapshot = { ...store.snapshot, loadError: null };
        emit(store);
      }
      if (relPath === ROOT_KEY) {
        pruneExpandedForCurrentTree(store, wasSeeded ? { keep: store.persistedExpanded } : undefined);
      }
      return;
    }
    const nextEntries = new Map(store.snapshot.entries);
    const directoriesAndLinks = new Map(list.filter(entry => entry.type === 'directory' || entry.symlinkTarget !== undefined)
      .map(entry => [entry.relPath, entry]));
    const missing = new Set((prevList ?? [])
      .filter(old => old.type === 'directory' && directoriesAndLinks.get(old.relPath)?.type !== 'directory')
      .map(old => old.relPath));
    dropMissingDirectories(store, nextEntries, missing);
    const retargeted = (prevList ?? []).filter(old => old.symlinkTarget !== directoriesAndLinks.get(old.relPath)?.symlinkTarget);
    const displayed = retargeted.length ? displayedDirectoryPaths(store) : undefined;
    const reload = invalidateRetargetedDirectories(store, nextEntries, retargeted, displayed);
    nextEntries.set(relPath, list);
    store.snapshot = {
      ...store.snapshot,
      ...(loadErrorCleared ? { loadError: null } : {}),
      entries: nextEntries,
    };
    emit(store);
    for (const entry of retargeted) notifyAliasChange(store, entry.relPath);
    for (const key of reload) void fetchDir(store, key);
    if (relPath === ROOT_KEY) {
      pruneExpandedForCurrentTree(store, wasSeeded ? { keep: store.persistedExpanded } : undefined);
    }
  } catch (err) {
    if (store.tokens.get(relPath) !== myToken) return;
    log.warn(`listDir failed for ${relPath}`, err);
    if (relPath === ROOT_KEY) {
      const seededEntries = store.seeded;
      store.seeded = false;
      if (seededEntries) {
        store.pendingRestoreBatch.updates.clear();
        store.pendingRestoreBatch.missing.clear();
      }
      store.snapshot = {
        ...store.snapshot,
        entries: seededEntries ? new Map() : store.snapshot.entries,
        loadError: isChannelNotAllowedError(err) ? 'channel-not-allowed' : 'load-failed',
      };
      emit(store);
    } else if (/\b(?:ENOENT|ENOTDIR|NOT_FOUND)\b/.test(String((err as { code?: unknown })?.code) + ' ' + String(err))) {
      if (store.restoreQueue !== null) {
        store.pendingRestoreBatch.updates.delete(relPath);
        store.pendingRestoreBatch.missing.set(relPath, myToken);
        scheduleRestoreBatchFlush(store);
        return;
      }
      const entries = new Map(store.snapshot.entries);
      dropMissingDirectories(store, entries, new Set([relPath]));
      store.snapshot = { ...store.snapshot, entries };
      emit(store);
    }
  }
}

function setDirectoryLoading(store: FileTreeStore, relPath: string, loading: boolean): void {
  const alreadyLoading = store.snapshot.loadingPaths.has(relPath);
  if (alreadyLoading === loading) return;
  const nextLoading = new Set(store.snapshot.loadingPaths);
  if (loading) nextLoading.add(relPath);
  else nextLoading.delete(relPath);
  store.snapshot = { ...store.snapshot, loadingPaths: nextLoading };
  emit(store);
}

function finishDirectoryLoading(store: FileTreeStore, relPath: string): void {
  if (store.restoreQueue !== null && relPath !== ROOT_KEY) {
    if (store.snapshot.loadingPaths.has(relPath)) {
      store.pendingRestoreBatch.loadingDone.add(relPath);
      scheduleRestoreBatchFlush(store);
    }
    return;
  }
  setDirectoryLoading(store, relPath, false);
}

function fetchDir(store: FileTreeStore, relPath: string): Promise<void> {
  const current = store.inFlight.get(relPath);
  if (current) {
    if (!current.trailingScheduled) {
      current.trailingScheduled = true;
      current.trailing = true;
    }
    return current.promise;
  }

  const refresh: DirectoryRefresh = {
    promise: Promise.resolve(),
    trailing: false,
    trailingScheduled: false,
  };
  refresh.promise = (async () => {
    do {
      refresh.trailing = false;
      await fetchDirOnce(store, relPath);
    } while (refresh.trailing);
  })().finally(() => {
    if (store.inFlight.get(relPath) !== refresh) return;
    store.inFlight.delete(relPath);
    finishDirectoryLoading(store, relPath);
  });
  store.inFlight.set(relPath, refresh);
  setDirectoryLoading(store, relPath, true);
  return refresh.promise;
}

function parentPath(relPath: string): string {
  const slashIdx = relPath.lastIndexOf('/');
  return slashIdx < 0 ? ROOT_KEY : relPath.slice(0, slashIdx);
}

function fileDeleted(store: FileTreeStore, relPath: string): void {
  if (stores.get(store.key) !== store || isRevoked(store.deviceId)) return;
  invalidateCachedFile(fileContentScope(store.workdir, store.remoteHostId, store.deviceId), relPath);
  const parent = parentPath(relPath);
  store.tokens.set(parent, (store.tokens.get(parent) ?? 0) + 1);
  const active = store.inFlight.get(parent);
  if (active) active.trailingScheduled = false;
  queueEventRefresh(store, relPath);
  const siblings = store.snapshot.entries.get(parent);
  if (!siblings) return;
  const removed = siblings.find(entry => entry.relPath === relPath && entry.type === 'file');
  if (!removed) return;
  const entries = new Map(store.snapshot.entries);
  entries.set(parent, siblings.filter(entry => entry !== removed));
  store.snapshot = { ...store.snapshot, entries };
  emit(store);
  if (removed.symlinkTarget !== undefined) notifyAliasChange(store, relPath);
}

function addDocModeAncestors(
  store: FileTreeStore,
  parent: string,
  targets: Set<string>,
): void {
  let cursor: string | null = parent;
  while (cursor !== null) {
    if (store.snapshot.entries.has(cursor) || store.inFlight.has(cursor)) {
      targets.add(cursor);
    }
    if (cursor === ROOT_KEY) break;
    cursor = parentPath(cursor);
  }
}

async function rescan(store: FileTreeStore): Promise<void> {
  store.rescanRequested = true;
  if (store.rescanning) return;
  store.rescanning = true;
  const open = () => store.refCount > 0 && stores.get(store.key) === store;
  try {
    while (store.rescanRequested && open()) {
      if (store.restoreQueue) await store.restoreQueue.promise;
      store.rescanRequested = false;
      await Promise.all([...store.inFlight.values()].map(request => request.promise));
      if (!open()) break;
      await refresh(store);
    }
  } finally {
    store.rescanning = false;
  }
}

function queueEventRefresh(store: FileTreeStore, eventRelPath: string): void {
  store.pendingEventPaths.add(eventRelPath);
  if (store.eventFlushTimer) return;
  store.eventFlushTimer = setTimeout(() => {
    store.eventFlushTimer = null;
    const events = [...store.pendingEventPaths];
    store.pendingEventPaths.clear();
    if (store.refCount === 0) return;
    const parents = new Set(events.map(parentPath));
    for (const entries of store.snapshot.entries.values()) {
      for (const entry of directoryAliasesForListing(entries)) {
        const target = entry.symlinkTarget;
        for (const eventRelPath of events) {
          const alias = directoryAliasEventPath(entry, eventRelPath);
          if (alias !== null) parents.add(parentPath(alias));
          if (eventRelPath === target || target.startsWith(`${eventRelPath}/`)
              || eventRelPath === entry.relPath) {
            parents.add(parentPath(entry.relPath));
            parents.add(entry.relPath);
          }
        }
      }
    }
    const targets = new Set<string>();
    for (const parent of parents) {
      if (store.docMode) {
        addDocModeAncestors(store, parent, targets);
      } else if (store.snapshot.entries.has(parent) || store.inFlight.has(parent)) {
        targets.add(parent);
      }
    }
    for (const target of targets) void fetchDir(store, target);
  }, EVENT_COALESCE_MS);
}

function isRevoked(deviceId: string | null) {
  return !!deviceId && !isScopedPeer(deviceId) && revokedDevicesStore.has(deviceId);
}

function ensureWatch(store: FileTreeStore, attempt = 0): void {
  if (stores.get(store.key) !== store || store.watchReady || store.watchPending || isRevoked(store.deviceId)) return;
  clearTimeout(store.watchRetry);
  const token = Symbol();
  store.watchPending = token;
  void startWatchFor(store.deviceId, {
    workdir: store.workdir,
    remoteHostId: store.remoteHostId,
    hideMetaFiles: store.hideMetaFiles,
    showIgnoredDirs: store.showIgnoredDirs,
  }).then(() => {
    if (store.watchPending !== token) return;
    store.watchPending = undefined;
    invalidateUnwatchedCache(store);
    store.watchReady = true;
    if (attempt > 0) void refresh(store);
  }, error => {
    if (store.watchPending !== token) return;
    store.watchPending = undefined;
    const code = extractIpcError(error)?.code;
    if (attempt === 0) log.warn('startWatch failed', store.deviceId ? { code: code ?? 'unknown' } : error);
    const delay = [2_000, 10_000, 30_000][attempt];
    if (store.deviceId && !isScopedPeer(store.deviceId) && delay !== undefined &&
        code !== 'DEVICE_LINK_ACCESS_REVOKED' && code !== 'DEVICE_LINK_CONTROL_DISABLED' &&
        code !== 'DEVICE_LINK_REMOTE_DISABLED' && code !== 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' &&
        code !== 'DEVICE_LINK_VERSION_MISMATCH') {
      store.watchRetry = setTimeout(() => ensureWatch(store, attempt + 1), delay);
    }
  });
}

function resetWatch(store: FileTreeStore): void {
  clearTimeout(store.watchRetry);
  store.watchPending = undefined;
  store.watchReady = false;
  invalidateUnwatchedCache(store);
}

async function initStore(store: FileTreeStore): Promise<void> {
  const generation = ++store.restoreGeneration;
  const restored = loadExpandedSet(store.workdir, { showIgnoredDirs: store.showIgnoredDirs });
  const nextExpanded = new Set<string>([ROOT_KEY, ...restored, ...store.snapshot.expanded]);
  store.snapshot = { ...store.snapshot, expanded: nextExpanded };

  ensureWatch(store);
  const offEvent = onFileTreeEventFor(store.deviceId, (event) => {
    if (event.workdir !== store.workdir || isRevoked(store.deviceId)) return;
    if (event.type === 'rescan') void rescan(store);
    else queueEventRefresh(store, event.relPath);
  });
  let revoked = isRevoked(store.deviceId);
  const offRevoked = store.deviceId && !isScopedPeer(store.deviceId) && revokedDevicesStore.subscribe(() => {
    const next = isRevoked(store.deviceId);
    if (revoked === next) return;
    revoked = next;
    if (revoked) {
      resetWatch(store);
      if (store.eventFlushTimer) clearTimeout(store.eventFlushTimer);
      store.eventFlushTimer = null;
      store.pendingEventPaths.clear();
      clearPendingRestoreBatch(store);
      for (const [path, token] of store.tokens) store.tokens.set(path, token + 1);
      for (const request of store.inFlight.values()) request.trailing = false;
      store.inFlight.clear();
      store.restoreGeneration++;
      store.restoreQueue = null;
      store.snapshot = {
        ...store.snapshot,
        loadingPaths: new Set(),
        initialLoading: false,
        loadError: unreadTreeError(store.snapshot),
      };
      emit(store);
    } else {
      store.snapshot = { ...store.snapshot, loadError: null };
      ensureWatch(store);
      void refresh(store);
    }
  });
  store.watcherOff = () => {
    offEvent();
    if (offRevoked) offRevoked();
  };

  const inheritedExpanded = [...store.snapshot.expanded].filter(
    (p) => p !== ROOT_KEY && !restored.has(p),
  );
  const refetchInherited = store.showIgnoredDirs
    ? inheritedExpanded
    : inheritedExpanded.filter((p) => !store.snapshot.entries.has(p));
  invalidateBorrowedCollapsedEntries(store);
  const paths = [...new Set([ROOT_KEY, ...restored, ...refetchInherited])];
  const queue: DirectoryRestoreQueue = { priority: [], pending: new Set(paths), promise: Promise.resolve() };
  store.restoreQueue = queue;
  store.snapshot = {
    ...store.snapshot,
    loadingPaths: new Set([...store.snapshot.loadingPaths, ...paths]),
  };
  emit(store);
  let next = 0;
  queue.promise = Promise.all(Array.from({ length: Math.min(RESTORE_CONCURRENCY, paths.length) }, async () => {
    while ((queue.priority.length > 0 || next < paths.length) && store.restoreGeneration === generation) {
      const path = queue.priority.shift() ?? paths[next++];
      queue.pending.delete(path);
      await fetchDir(store, path);
    }
  })).then(() => {
    if (store.restoreGeneration !== generation) return;
    store.restoreQueue = null;
    flushRestoreBatch(store, { initialLoading: false });
  });
  await queue.promise;
}

function invalidateBorrowedCollapsedEntries(store: FileTreeStore): void {
  if (!store.seeded || !store.showIgnoredDirs) return;
  const expanded = store.snapshot.expanded;
  const entries = new Map(store.snapshot.entries);
  let dropped = 0;
  for (const path of [...entries.keys()]) {
    if (path === ROOT_KEY || expanded.has(path)) continue;
    entries.delete(path);
    dropped++;
  }
  if (dropped === 0) return;
  store.snapshot = { ...store.snapshot, entries };
}

function disposeStore(store: FileTreeStore): void {
  store.restoreGeneration++;
  store.restoreQueue = null;
  clearPendingRestoreBatch(store);
  if (store.eventFlushTimer) clearTimeout(store.eventFlushTimer);
  store.eventFlushTimer = null;
  store.pendingEventPaths.clear();
  for (const request of store.inFlight.values()) request.trailing = false;
  store.inFlight.clear();
  store.tokens.clear();
  if (store.watcherOff) {
    store.watcherOff();
    store.watcherOff = null;
  }
  void stopWatchFor(store.deviceId, {
    workdir: store.workdir,
    remoteHostId: store.remoteHostId,
  }).catch(() => {});
  stores.delete(store.key);
  resetWatch(store);
}

function toggleFolder(store: FileTreeStore, relPath: string): void {
  if (relPath === ROOT_KEY) return;
  flushRestoreBatch(store);
  const prev = store.snapshot.expanded;
  const next = new Set(prev);
  if (next.has(relPath)) {
    next.delete(relPath);
  } else {
    next.add(relPath);
    if (!store.snapshot.entries.has(relPath)) {
      void fetchDir(store, relPath);
    }
  }
  saveExpandedSet(store.workdir, next, { showIgnoredDirs: store.showIgnoredDirs });
  store.snapshot = { ...store.snapshot, expanded: next };
  emit(store);
}

function displayedDirectoryPaths(store: FileTreeStore): Set<string> {
  const paths = new Set([ROOT_KEY]);
  for (let dir of store.listeners.values()) {
    while (!paths.has(dir)) {
      paths.add(dir);
      dir = parentPath(dir);
    }
  }
  return paths;
}

function collapseAll(store: FileTreeStore): void {
  flushRestoreBatch(store);
  const nextEntries = new Map<string, readonly DirEntry[]>();
  for (const dir of displayedDirectoryPaths(store)) {
    const entries = store.snapshot.entries.get(dir);
    if (entries) nextEntries.set(dir, entries);
  }
  saveExpandedSet(store.workdir, new Set(), { showIgnoredDirs: store.showIgnoredDirs });
  store.snapshot = {
    ...store.snapshot,
    expanded: new Set([ROOT_KEY]),
    entries: nextEntries,
  };
  emit(store);
}

async function refresh(store: FileTreeStore, requested?: ReadonlySet<string>): Promise<void> {
  flushRestoreBatch(store);
  const targets = requested ?? new Set<string>([
    ...displayedDirectoryPaths(store),
    ...store.snapshot.entries.keys(),
    ...store.snapshot.expanded,
  ]);
  const queue = store.restoreQueue;
  if (queue) {
    const running: Promise<void>[] = [];
    const added: string[] = [];
    for (const path of targets) {
      if (queue.pending.has(path)) continue;
      if (store.inFlight.has(path)) {
        running.push(fetchDir(store, path));
      } else {
        queue.priority.push(path);
        queue.pending.add(path);
        added.push(path);
      }
    }
    if (added.length > 0) {
      store.snapshot = {
        ...store.snapshot,
        loadingPaths: new Set([...store.snapshot.loadingPaths, ...added]),
      };
      emit(store);
    }
    await Promise.all([queue.promise, ...running]);
    flushRestoreBatch(store);
    return;
  }
  await Promise.all([...targets].map((p) => fetchDir(store, p)));
}

async function expandToPath(store: FileTreeStore, relPath: string, kind: 'file' | 'directory' = 'file', refreshTarget = false): Promise<void> {
  flushRestoreBatch(store);
  if (!relPath) {
    if (refreshTarget && kind === 'directory') await fetchDir(store, ROOT_KEY);
    return;
  }
  const parts = relPath.split('/');
  const depth = kind === 'directory' ? parts.length : parts.length - 1;
  if (!depth) return;
  const ancestors: string[] = [];
  for (let i = 1; i <= depth; i++) {
    ancestors.push(parts.slice(0, i).join('/'));
  }
  const nextExpanded = new Set(store.snapshot.expanded);
  for (const a of ancestors) nextExpanded.add(a);
  saveExpandedSet(store.workdir, nextExpanded, { showIgnoredDirs: store.showIgnoredDirs });
  store.snapshot = { ...store.snapshot, expanded: nextExpanded };
  emit(store);
  const toFetch = ancestors.filter((a) => !store.snapshot.entries.has(a) || (refreshTarget && a === relPath));
  await Promise.all(toFetch.map((a) => fetchDir(store, a)));
}

export function useFileTree({
  workdir,
  displayedDirectory = ROOT_KEY,
  enabled = true,
  remoteHostId = null,
  deviceId = null,
  hideMetaFiles = true,
  docMode = false,
  showIgnoredDirs = false,
}: UseFileTreeOptions): UseFileTreeReturn & { onFileDeleted: (relPath: string) => void } {
  const revoked = useSyncExternalStore(revokedDevicesStore.subscribe, () => isRevoked(deviceId));
  const revealReconnectEpoch = useDeviceLinkReconnectEpoch(enabled ? deviceId ?? undefined : undefined);
  const [deviceRevealSupported, setDeviceRevealSupported] = useState<boolean | null>(null);
  const revealProbedDeviceRef = useRef<string | null>(null);
  useEffect(() => {
    if (!enabled || revoked) return;
    if (!deviceId) {
      revealProbedDeviceRef.current = null;
      setDeviceRevealSupported(null);
      return;
    }
    if (revealProbedDeviceRef.current !== deviceId) {
      revealProbedDeviceRef.current = deviceId;
      setDeviceRevealSupported(null);
    }
    let cancelled = false;
    void deviceSupportsRevealIgnoredDirs(deviceId, workdir).then((supported) => {
      if (cancelled) return;
      if (supported === null) return;
      setDeviceRevealSupported(supported);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, deviceId, workdir, revealReconnectEpoch, revoked]);

  const effectiveShowIgnoredDirs = showIgnoredDirs && deviceRevealSupported !== false;

  const options = useMemo(() => ({
    workdir, remoteHostId, deviceId, hideMetaFiles, docMode, showIgnoredDirs: effectiveShowIgnoredDirs,
  }), [workdir, remoteHostId, deviceId, hideMetaFiles, docMode, effectiveShowIgnoredDirs]);
  const reader = useMemo(() => ({
    store: null as FileTreeStore | null,
    getSnapshot: () => enabled ? getOrCreateStore(options).snapshot : EMPTY_TREE,
  }), [enabled, options]);

  useLayoutEffect(() => {
    if (!enabled) return;
    const store = getOrCreateStore(options);
    reader.store = store;
    store.refCount++;
    return () => {
      reader.store = null;
      store.refCount--;
    };
  }, [enabled, options, reader]);

  const snapshot = useSyncExternalStore(
    useCallback(
      (cb) => {
        const store = reader.store;
        if (!store) return () => {};
        store.listeners.set(cb, displayedDirectory);
        if (!store.watcherOff) void initStore(store);
        return () => {
          store.listeners.delete(cb);
          if (!store.refCount && !store.listeners.size) disposeStore(store);
        };
      },
      [reader, displayedDirectory],
    ),
    reader.getSnapshot,
    reader.getSnapshot,
  );

  useEffect(() => {
    const store = reader.store;
    if (!store || !displayedDirectory) return;
    const missing = displayedDirectoryPaths(store);
    for (const path of missing) {
      if (store.snapshot.entries.has(path) || store.snapshot.loadingPaths.has(path)) missing.delete(path);
    }
    if (missing.size) void refresh(store, missing);
  }, [reader, displayedDirectory]);

  const toggleFolderCb = useCallback((relPath: string) => {
    if (reader.store) toggleFolder(reader.store, relPath);
  }, [reader]);
  const collapseAllCb = useCallback(() => {
    if (reader.store) collapseAll(reader.store);
  }, [reader]);
  useEffect(() => {
    if (deviceId && !isScopedPeer(deviceId) && revealReconnectEpoch && reader.store) ensureWatch(reader.store);
  }, [reader, deviceId, revealReconnectEpoch]);

  const refreshCb = useCallback(() => {
    if (!reader.store) return Promise.resolve();
    if (reader.store.deviceId) ensureWatch(reader.store);
    return refresh(reader.store);
  }, [reader]);
  const onFileDeleted = useCallback((relPath: string) => {
    if (reader.store) fileDeleted(reader.store, relPath);
  }, [reader]);
  const expandToPathCb = useCallback(
    (relPath: string, kind?: 'file' | 'directory', refreshTarget?: boolean) =>
      reader.store ? expandToPath(reader.store, relPath, kind, refreshTarget) : Promise.resolve(),
    [reader],
  );

  return useMemo(
    () => ({
      entries: snapshot.entries,
      expanded: snapshot.expanded,
      loadingPaths: snapshot.loadingPaths,
      initialLoading: snapshot.initialLoading,
      loadError: snapshot.loadError,
      showIgnoredDirsSupported: deviceId ? deviceRevealSupported : true,
      storeKey: storeKey(options),
      treeIdentityKey: treeIdentityKey(workdir, remoteHostId, deviceId),
      toggleFolder: toggleFolderCb,
      collapseAll: collapseAllCb,
      refresh: refreshCb,
      onFileDeleted,
      expandToPath: expandToPathCb,
    }),
    [snapshot, deviceId, deviceRevealSupported, options, toggleFolderCb, collapseAllCb, refreshCb, onFileDeleted, expandToPathCb, workdir, remoteHostId],
  );
}
