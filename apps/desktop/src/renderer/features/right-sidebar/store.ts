import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { normalizePersistableFavicon } from '../../../shared/faviconPersistence';
import { createIpcError } from '../../../shared/ipc-errors';
import { MAX_STATE_JSON_BYTES } from '../../../shared/rightSidebarTabState';
import { getSessionDeviceId } from '@/features/device-link/remoteProjectsStore';
import { getTabKind } from './registry';
import { clearAllBrowserTabNavigations, clearBrowserTabNavigation } from './lib/browserTabNavigation';
import { captureClosedTabRecord, clearAllClosedTabs, recordClosedTab } from './lib/closedTabs';
import { browserWebviewPool } from './lib/browserWebviewPool';
import { unmarkPopupSpawnedTab } from './lib/popupTabs';
import { closeNativePopupForTab } from './lib/nativePopupTabs';
import { isTabHostedHere } from './lib/tabHosting';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';
import { isTabPoppedOut } from '@/lib/sidebarTabWindowState';
import { clearTabGroup, getGroupActiveTabId, getTabGroup, setGroupActiveTabId, setTabGroup, type TabGroupId } from './tabGroups';
import { getActiveGlobalTabId, isSidebarSessionActive, setActiveGlobalTabId } from './globalTabs';
import { getDisplayedGlobalTabs, getDisplayedSessionTabs } from './tabAvailability';
import { tabStripOrder } from './tabPins';
import type { TabKindId, TabState } from './types';
import type { RsbWindowTabSnapshot } from '../../../shared/rightSidebarWindow';
import type { SidebarTabReturnSnapshot } from '../../../shared/sidebarTabWindow';

const log = createLogger('rightSidebar.store');

export interface TabBucket {
  hydrated: boolean;
  tabs: TabState[];
  activeTabId: string | null;
}

type Listener = (sessionId: string) => void;
export type TabCloseInterceptor = () => Promise<boolean | void> | boolean | void;

const MAX_TABS_PER_SESSION = 20;
const cache = new Map<string, TabBucket>();
const inflight = new Map<string, Promise<void>>();
const singletonInflight = new Map<string, Promise<TabState>>();
const listeners = new Set<Listener>();
const memoryOnlySessions = new Set<string>();
const pendingHandoffBuckets = new Map<string, TabBucket>();
const closeInterceptors = new Map<string, TabCloseInterceptor>();
const patchRevisions = new Map<string, number>();
const closingTabIds = new Set<string>();
const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const REFRESH_DEBOUNCE_MS = 120;
let tabsChangeSubscribed = false;
interface PendingTabCreate {
  persisted: Promise<boolean>;
  activationSkipped: boolean;
}
const pendingTabCreates = new Map<string, PendingTabCreate>();
const closeMutationQueues = new Map<string, Promise<void>>();

function enqueueCloseMutation(sessionId: string, task: () => Promise<void>): Promise<void> {
  const prev = closeMutationQueues.get(sessionId) ?? Promise.resolve();
  const run = prev.then(task);
  const chained = run.then(
    () => undefined,
    () => undefined,
  );
  closeMutationQueues.set(sessionId, chained);
  void chained.then(() => {
    if (closeMutationQueues.get(sessionId) === chained) closeMutationQueues.delete(sessionId);
  });
  return run;
}
const persistedStateBaselines = new Map<string, unknown>();
const STATE_WRITE_OVERLOAD_RETRY_DELAYS_MS = [25, 75, 150] as const;

interface TabStateWriteInput {
  id: string;
  sessionId: string;
  kind: string;
  position: number;
  state: unknown;
}

interface PendingTabStateWrite {
  input: TabStateWriteInput;
  revision: number;
  generation: number;
  overloadRetries: number;
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

const pendingStateWrites = new Map<string, PendingTabStateWrite>();
const pendingStateWriteOrder: string[] = [];
const activeStateWrites = new Map<string, PendingTabStateWrite>();
let stateWritePumpRunning = false;
let storeGeneration = 0;
let cacheGeneration = 0;

interface RightSidebarTabsListResult {
  tabs: Array<{ id: string; kind: string; state: unknown }>;
  activeTabId: string | null;
  persistable?: boolean;
}

interface EnsureSingletonTabResult {
  tab: {
    id: string;
    kind: string;
    position: number;
    state: unknown;
  } | null;
  created: boolean;
  persistable: boolean;
}

const EMPTY_BUCKET: TabBucket = { hydrated: false, tabs: [], activeTabId: null };

function notify(sessionId: string): void {
  for (const l of listeners) l(sessionId);
}

function ipcApi() {
  return typeof window !== 'undefined' ? window.electronAPI?.localDb?.rightSidebarTabs : undefined;
}

function makeTabId(): string {
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function tabStateWriteKey(sessionId: string, tabId: string): string {
  return `${sessionId}\0${tabId}`;
}

function rollbackTabStateWrite(key: string, item: PendingTabStateWrite): void {
  if (patchRevisions.get(key) !== item.revision) return;
  const baseline = persistedStateBaselines.get(key);
  const bucket = getBucket(item.input.sessionId);
  const idx = bucket.tabs.findIndex((tab) => tab.id === item.input.id);
  if (idx < 0) return;
  const tabs = [...bucket.tabs];
  tabs[idx] = { ...tabs[idx], state: baseline };
  setBucket(item.input.sessionId, { tabs });
}

function isDbWorkerQueueOverloadedError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('db worker RPC queue overloaded');
}

function isTabRowMissingError(err: unknown): boolean {
  return extractIpcError(err)?.code === 'NOT_FOUND';
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cleanupOrphanTabRow(
  sessionId: string,
  tabId: string,
  caller: string,
): Promise<void> {
  const ipc = ipcApi();
  if (!ipc || !shouldPersist(sessionId)) return;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await ipc.close({ id: tabId });
      return;
    } catch (cleanupErr) {
      if (isTabRowMissingError(cleanupErr)) return;
      if (attempt < STATE_WRITE_OVERLOAD_RETRY_DELAYS_MS.length) {
        await wait(STATE_WRITE_OVERLOAD_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      log.error(`${caller}: orphan-row cleanup failed after retries`, {
        sessionId,
        tabId,
        err: cleanupErr,
      });
      throw cleanupErr;
    }
  }
}

function resetStateWriteQueue(): void {
  storeGeneration += 1;
  for (const item of activeStateWrites.values()) item.resolve();
  for (const item of pendingStateWrites.values()) item.resolve();
  activeStateWrites.clear();
  pendingStateWrites.clear();
  pendingStateWriteOrder.length = 0;
  patchRevisions.clear();
  persistedStateBaselines.clear();
}

async function drainStateWrites(): Promise<void> {
  if (stateWritePumpRunning) return;
  stateWritePumpRunning = true;
  try {
    while (pendingStateWriteOrder.length > 0) {
      const key = pendingStateWriteOrder.shift();
      if (!key) continue;
      const item = pendingStateWrites.get(key);
      if (!item) continue;
      pendingStateWrites.delete(key);
      if (item.generation !== storeGeneration) {
        item.resolve();
        continue;
      }
      activeStateWrites.set(key, item);
      try {
        const ipc = ipcApi();
        if (ipc && shouldPersist(item.input.sessionId)) {
          await ipc.upsert(item.input);
          if (item.generation !== storeGeneration) {
            item.resolve();
            continue;
          }
          persistedStateBaselines.set(key, item.input.state);
        }
        item.resolve();
      } catch (err) {
        if (item.generation !== storeGeneration) {
          item.resolve();
          continue;
        }
        if (isMissingSessionPersistenceError(err)) {
          markMemoryOnlySession(item.input.sessionId);
          item.resolve();
          continue;
        }
        if (
          isDbWorkerQueueOverloadedError(err) &&
          item.overloadRetries < STATE_WRITE_OVERLOAD_RETRY_DELAYS_MS.length
        ) {
          const delayMs = STATE_WRITE_OVERLOAD_RETRY_DELAYS_MS[item.overloadRetries];
          item.overloadRetries += 1;
          await wait(delayMs);
          if (item.generation !== storeGeneration) {
            item.resolve();
            continue;
          }
          if (pendingStateWrites.has(key)) {
            item.resolve();
            continue;
          }
          pendingStateWrites.set(key, item);
          pendingStateWriteOrder.push(key);
          continue;
        }
        rollbackTabStateWrite(key, item);
        log.error('patchTabState IPC failed; rolling back cache', {
          sessionId: item.input.sessionId,
          tabId: item.input.id,
          err,
        });
        item.reject(err);
      } finally {
        if (activeStateWrites.get(key) === item) activeStateWrites.delete(key);
      }
    }
  } finally {
    stateWritePumpRunning = false;
    if (pendingStateWriteOrder.length > 0) void drainStateWrites();
  }
}

function enqueueTabStateWrite(
  key: string,
  input: TabStateWriteInput,
  revision: number,
): Promise<void> {
  const existing = pendingStateWrites.get(key);
  if (existing) {
    existing.input = input;
    existing.revision = revision;
    return existing.promise;
  }
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  pendingStateWrites.set(key, {
    input,
    revision,
    generation: storeGeneration,
    overloadRetries: 0,
    promise,
    resolve,
    reject,
  });
  pendingStateWriteOrder.push(key);
  void drainStateWrites();
  return promise;
}

export async function settleTabStateWrites(sessionId?: string, tabId?: string): Promise<void> {
  while (true) {
    const writes = [...activeStateWrites.values(), ...pendingStateWrites.values()]
      .filter(({ input }) => (sessionId === undefined || sessionId === input.sessionId) &&
        (tabId === undefined || tabId === input.id))
      .map(({ promise }) => promise);
    if (writes.length === 0) return;
    await Promise.allSettled(writes);
  }
}

function setBucket(sessionId: string, next: Partial<TabBucket>): TabBucket {
  const current = cache.get(sessionId);
  const base: TabBucket = current ?? { hydrated: true, tabs: [], activeTabId: null };
  const merged: TabBucket = { ...base, ...next };
  cache.set(sessionId, merged);
  notify(sessionId);
  return merged;
}

function shouldPersist(sessionId: string): boolean {
  return !memoryOnlySessions.has(sessionId) && !getSessionDeviceId(sessionId);
}

function isMissingSessionPersistenceError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message.includes('SQLITE_CONSTRAINT_FOREIGNKEY') ||
    err.message.includes('FOREIGN KEY constraint failed')
  );
}

function markMemoryOnlySession(sessionId: string): void {
  memoryOnlySessions.add(sessionId);
}

function validateTabStateSize(state: unknown): void {
  let json: string | undefined;
  try {
    json = state === undefined ? '{}' : JSON.stringify(state);
  } catch {
    throw createIpcError('INVALID_PARAMS', 'tab state must be JSON-serializable');
  }
  if (typeof json !== 'string') {
    throw createIpcError('INVALID_PARAMS', 'tab state must be JSON-serializable');
  }
  const bytes = new TextEncoder().encode(json).byteLength;
  if (bytes > MAX_STATE_JSON_BYTES) {
    throw createIpcError(
      'RIGHT_SIDEBAR_STATE_TOO_LARGE',
      `tab state JSON too large: ${bytes} bytes (limit ${MAX_STATE_JSON_BYTES})`,
    );
  }
}

function sanitizeHydratedTabState(kind: string, raw: unknown): unknown {
  if (kind !== 'web-browser' || !raw || typeof raw !== 'object') return raw;
  const state = raw as Record<string, unknown>;
  const favicon = typeof state.favicon === 'string' ? normalizePersistableFavicon(state.favicon) : state.favicon;
  if (favicon === state.favicon && state.isAudible !== true) return raw;
  return { ...state, favicon, ...(state.isAudible === true ? { isAudible: false } : {}) };
}

export function getBucket(sessionId: string | null | undefined): TabBucket {
  if (!sessionId) return EMPTY_BUCKET;
  return cache.get(sessionId) ?? EMPTY_BUCKET;
}

export function getTabSnapshot(sessionId: string | null | undefined): RsbWindowTabSnapshot | null {
  if (!sessionId) return null;
  const bucket = cache.get(sessionId);
  if (!bucket?.hydrated || shouldPersist(sessionId)) return null;
  return {
    sessionId,
    tabs: bucket.tabs.map(({ id, kind, state }) => ({ id, kind, state })),
    activeTabId: bucket.activeTabId,
    persistable: false,
  };
}

export function importTabSnapshot(
  snapshot: RsbWindowTabSnapshot,
  opts: { onlyTabIds?: ReadonlySet<string> } = {},
): void {
  if (snapshot.persistable || !snapshot.sessionId) return;
  if (opts.onlyTabIds) {
    const existing = cache.get(snapshot.sessionId);
    const incoming = snapshot.tabs
      .filter((tab) => tab.id && tab.kind && opts.onlyTabIds!.has(tab.id))
      .map((tab) => ({ ...tab, kind: tab.kind as TabKindId }));
    if (incoming.length === 0) return;
    memoryOnlySessions.add(snapshot.sessionId);
    const byId = new Map((existing?.tabs ?? []).map((tab) => [tab.id, tab]));
    for (const tab of incoming) byId.set(tab.id, tab);
    setBucket(snapshot.sessionId, {
      hydrated: true,
      tabs: [...byId.values()],
      activeTabId: existing?.activeTabId ?? null,
    });
    return;
  }
  const seen = new Set<string>();
  const tabs: TabState[] = snapshot.tabs
    .filter((tab) => {
      if (!tab.id || !tab.kind || seen.has(tab.id)) return false;
      seen.add(tab.id);
      return true;
    })
    .map((tab) => ({ ...tab, kind: tab.kind as TabKindId }));
  const activeTabId =
    snapshot.activeTabId && seen.has(snapshot.activeTabId) ? snapshot.activeTabId : null;
  const bucket: TabBucket = { hydrated: true, tabs, activeTabId };
  memoryOnlySessions.add(snapshot.sessionId);
  pendingHandoffBuckets.set(snapshot.sessionId, bucket);
  setBucket(snapshot.sessionId, bucket);
}

export function isTabClosing(tabId: string): boolean {
  return closingTabIds.has(tabId);
}

export function removeTabLocally(sessionId: string, tabId: string): void {
  const bucket = cache.get(sessionId);
  const tab = bucket?.tabs.find((candidate) => candidate.id === tabId);
  if (!bucket || !tab) return;
  const tabs = bucket.tabs.filter((candidate) => candidate.id !== tabId);
  const activeTabId = bucket.activeTabId === tabId
    ? activeNeighborAfterClose(sessionId, bucket.tabs, tabId)
    : bucket.activeTabId;
  setBucket(sessionId, { tabs, activeTabId });
  forgetClosedTab(sessionId, tabId, tab.kind);
}

export function getSingleTabSnapshot(
  sessionId: string | null | undefined,
  tabId: string,
): SidebarTabReturnSnapshot | null {
  if (!sessionId) return null;
  const bucket = cache.get(sessionId);
  if (!bucket?.hydrated || shouldPersist(sessionId)) return null;
  const tab = bucket.tabs.find((t) => t.id === tabId);
  if (!tab) return null;
  return { sessionId, tab: { id: tab.id, kind: tab.kind, state: tab.state } };
}

export function importReturnedTabState(snapshot: SidebarTabReturnSnapshot): void {
  const bucket = cache.get(snapshot.sessionId);
  if (!bucket?.hydrated) {
    log.warn('returned tab state dropped: session bucket not hydrated here', {
      sessionId: snapshot.sessionId,
      tabId: snapshot.tab.id,
    });
    return;
  }
  const idx = bucket.tabs.findIndex((t) => t.id === snapshot.tab.id);
  const restored: TabState = {
    id: snapshot.tab.id,
    kind: snapshot.tab.kind as TabKindId,
    state: snapshot.tab.state,
  };
  if (idx < 0) {
    setBucket(snapshot.sessionId, { tabs: [...bucket.tabs, restored] });
    return;
  }
  const tabs = [...bucket.tabs];
  tabs[idx] = { ...tabs[idx], ...restored };
  setBucket(snapshot.sessionId, { tabs });
}

function tabsEqual(a: readonly TabState[], b: readonly TabState[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === b[i]) continue;
    if (a[i].id !== b[i].id || a[i].kind !== b[i].kind) return false;
    if (JSON.stringify(a[i].state) !== JSON.stringify(b[i].state)) return false;
  }
  return true;
}

export async function refreshSessionFromDb(
  sessionId: string,
  opts: { forceTabIds?: readonly string[] | (() => readonly string[]) } = {},
): Promise<void> {
  const ipc = ipcApi();
  if (!ipc || !shouldPersist(sessionId)) return;
  const before = cache.get(sessionId);
  if (!before?.hydrated) return;
  const generation = cacheGeneration;
  let result: RightSidebarTabsListResult;
  try {
    result = (await ipc.list({ sessionId })) as RightSidebarTabsListResult;
  } catch (err) {
    log.warn('refreshSessionFromDb list failed', { sessionId, err });
    return;
  }
  if (generation !== cacheGeneration) return;
  const current = cache.get(sessionId);
  if (!current?.hydrated) return;
  if (result.persistable === false) {
    markMemoryOnlySession(sessionId);
    return;
  }
  const force = new Set(typeof opts.forceTabIds === 'function' ? opts.forceTabIds() : opts.forceTabIds);
  const keepLocal = (tabId: string) => !force.has(tabId) && isTabHostedHere(tabId);
  const localById = new Map(current.tabs.map((tab) => [tab.id, tab]));
  const dbTabs: TabState[] = result.tabs.map((row) => ({
    id: row.id,
    kind: row.kind as TabKindId,
    state: sanitizeHydratedTabState(row.kind, row.state),
  }));
  const dbIds = new Set(dbTabs.map((tab) => tab.id));
  const merged: TabState[] = [];
  const newlyAdded = new Set<string>();
  for (const dbTab of dbTabs) {
    const local = localById.get(dbTab.id);
    if (local && keepLocal(dbTab.id)) {
      merged.push(local);
      continue;
    }
    if (!local) {
      if (closingTabIds.has(dbTab.id)) continue;
      newlyAdded.add(dbTab.id);
    }
    merged.push(dbTab);
  }
  const removed: TabState[] = [];
  current.tabs.forEach((local, index) => {
    if (dbIds.has(local.id)) return;
    if (pendingTabCreates.has(local.id)) {
      merged.splice(Math.min(index, merged.length), 0, local);
      return;
    }
    if (closingTabIds.has(local.id)) return;
    if (keepLocal(local.id)) removed.push(local);
  });
  let activeTabId = current.activeTabId;
  if (
    result.activeTabId &&
    result.activeTabId !== activeTabId &&
    newlyAdded.has(result.activeTabId) &&
    isTabHostedHere(result.activeTabId)
  ) {
    activeTabId = result.activeTabId;
  }
  if (activeTabId !== null && !merged.some((tab) => tab.id === activeTabId)) {
    const remaining = new Set(merged.map((tab) => tab.id));
    const previousStrip = current.tabs.filter((tab) => tab.id === activeTabId || remaining.has(tab.id));
    activeTabId = activeNeighborAfterClose(sessionId, previousStrip, activeTabId)
      ?? getDisplayedSessionTabs(sessionId, merged, getTabGroup(activeTabId))[0]?.id ?? null;
  }
  for (const tab of removed) forgetClosedTab(sessionId, tab.id, tab.kind);
  if (activeTabId === current.activeTabId && tabsEqual(current.tabs, merged)) return;
  setBucket(sessionId, { tabs: merged, activeTabId });
}

function scheduleRefreshFromDb(sessionId: string): void {
  const existing = refreshTimers.get(sessionId);
  if (existing) clearTimeout(existing);
  refreshTimers.set(
    sessionId,
    setTimeout(() => {
      refreshTimers.delete(sessionId);
      void refreshSessionFromDb(sessionId).catch((err) => {
        log.warn('refreshSessionFromDb failed', { sessionId, err });
      });
    }, REFRESH_DEBOUNCE_MS),
  );
}

function ensureTabsChangeSubscription(): void {
  if (tabsChangeSubscribed) return;
  const ipc = ipcApi();
  if (!ipc?.onChanged) return;
  tabsChangeSubscribed = true;
  try {
    ipc.onChanged(({ sessionId }) => {
      if (typeof sessionId !== 'string' || !sessionId) return;
      scheduleRefreshFromDb(sessionId);
    });
  } catch (err) {
    tabsChangeSubscribed = false;
    log.warn('subscribe right sidebar tabs change failed', { err });
  }
}

export function resetCachesForHostTransition(): void {
  invalidateSessionCaches();
  for (const [sessionId, bucket] of pendingHandoffBuckets) {
    pendingHandoffBuckets.delete(sessionId);
    setBucket(sessionId, bucket);
  }
}

export function findSessionIdByTabId(tabId: string): string | null {
  for (const [sessionId, bucket] of cache) {
    if (bucket.tabs.some((t) => t.id === tabId)) return sessionId;
  }
  return null;
}

export async function readSessionTabs(sessionId: string): Promise<TabState[] | null> {
  if (!sessionId) return null;
  const cached = cache.get(sessionId);
  if (cached?.hydrated) return cached.tabs;
  const pending = pendingHandoffBuckets.get(sessionId);
  if (pending) return pending.tabs;
  const existingInflight = inflight.get(sessionId);
  if (existingInflight) {
    await existingInflight;
    const hydrated = cache.get(sessionId);
    if (hydrated?.hydrated) return hydrated.tabs;
    const handoffAfter = pendingHandoffBuckets.get(sessionId);
    if (handoffAfter) return handoffAfter.tabs;
  }
  const ipc = ipcApi();
  if (!ipc || !shouldPersist(sessionId)) return null;
  const result = (await ipc.list({ sessionId })) as RightSidebarTabsListResult;
  const cachedAfter = cache.get(sessionId);
  if (cachedAfter?.hydrated) return cachedAfter.tabs;
  const handoffAfterList = pendingHandoffBuckets.get(sessionId);
  if (handoffAfterList) return handoffAfterList.tabs;
  if (result.persistable === false) return null;
  return result.tabs.map((row) => ({
    id: row.id,
    kind: row.kind as TabKindId,
    state: sanitizeHydratedTabState(row.kind, row.state),
  }));
}

export async function ensureHydrated(sessionId: string): Promise<void> {
  if (!sessionId) return;
  ensureTabsChangeSubscription();
  const current = cache.get(sessionId);
  if (current?.hydrated) return;
  const pending = pendingHandoffBuckets.get(sessionId);
  if (pending) {
    setBucket(sessionId, pending);
    return;
  }
  const existing = inflight.get(sessionId);
  if (existing) return existing;
  const ipc = ipcApi();
  if (!ipc || !shouldPersist(sessionId)) {
    setBucket(sessionId, { hydrated: true, tabs: [], activeTabId: null });
    return;
  }
  const generation = cacheGeneration;
  const promise = (async () => {
    try {
      const result = (await ipc.list({ sessionId })) as RightSidebarTabsListResult;
      if (generation !== cacheGeneration || pendingHandoffBuckets.has(sessionId)) return;
      if (result.persistable === false) {
        markMemoryOnlySession(sessionId);
      } else {
        memoryOnlySessions.delete(sessionId);
      }
      const tabs: TabState[] = result.tabs.map((row) => ({
        id: row.id,
        kind: row.kind as TabKindId,
        state: sanitizeHydratedTabState(row.kind, row.state),
      }));
      setBucket(sessionId, { hydrated: true, tabs, activeTabId: result.activeTabId });
    } finally {
      inflight.delete(sessionId);
    }
  })();
  inflight.set(sessionId, promise);
  return promise;
}

function existingTabId(tabs: readonly TabState[], tabId: string | null): string | null {
  return tabs.some((tab) => tab.id === tabId) ? tabId : null;
}

async function persistRestoredActivation(sessionId: string, id: string | null, create?: PendingTabCreate): Promise<void> {
  if (!create?.activationSkipped || !id || getBucket(sessionId).activeTabId !== id || !shouldPersist(sessionId)) return;
  try {
    await ipcApi()?.setActive({ sessionId, id });
  } catch (err) {
    log.warn('Failed to persist restored tab selection', { sessionId, id, err });
  }
}

export async function addTab(
  sessionId: string,
  kind: TabKindId,
  initialState: unknown = null,
  opts?: { onOptimisticAdd?: (tabId: string) => void; onActivationRollback?: () => void; activate?: boolean; groupId?: TabGroupId; memoryOnlyTabId?: string },
): Promise<TabState> {
  const activate = opts?.activate !== false;
  const prev = getBucket(sessionId);
  const previousCreate = prev.activeTabId ? pendingTabCreates.get(prev.activeTabId) : undefined;
  if (prev.tabs.length >= MAX_TABS_PER_SESSION) {
    throw createIpcError(
      'RIGHT_SIDEBAR_TOO_MANY_TABS',
      `session ${sessionId} already has ${MAX_TABS_PER_SESSION} tabs (limit reached)`,
    );
  }
  validateTabStateSize(initialState);
  const id = opts?.memoryOnlyTabId && !shouldPersist(sessionId) ? opts.memoryOnlyTabId : makeTabId();
  const position = prev.tabs.length;
  const newTab: TabState = { id, kind, state: initialState };
  if (opts?.groupId) setTabGroup(id, opts.groupId);
  setBucket(sessionId, {
    tabs: [...prev.tabs, newTab],
    activeTabId: activate ? id : prev.activeTabId,
  });
  try {
    opts?.onOptimisticAdd?.(id);
  } catch {
  }
  let rowCommitted = false;
  try {
    const ipc = ipcApi();
    if (ipc && shouldPersist(sessionId)) {
      const create = (async () => {
        await ipc.upsert({ id, sessionId, kind, position, state: initialState });
        rowCommitted = true;
        const activeNow = getBucket(sessionId).activeTabId;
        if (activate && (activeNow === id || activeNow === null)) {
          await ipc.setActive({ sessionId, id });
        } else if (activate) {
          const pending = pendingTabCreates.get(id);
          if (pending) pending.activationSkipped = true;
        }
      })();
      const persisted = create.then(
        () => true,
        () => rowCommitted,
      );
      pendingTabCreates.set(id, { persisted, activationSkipped: false });
      void persisted.then(() => {
        if (pendingTabCreates.get(id)?.persisted === persisted) pendingTabCreates.delete(id);
      });
      await create;
    }
    return newTab;
  } catch (err) {
    if (isMissingSessionPersistenceError(err)) {
      markMemoryOnlySession(sessionId);
      return newTab;
    }
    log.error('addTab IPC failed; rolling back cache', { sessionId, kind, err });
    const now = getBucket(sessionId);
    setBucket(sessionId, {
      tabs: now.tabs.filter((tab) => tab.id !== id),
      activeTabId: now.activeTabId === id ? existingTabId(now.tabs, prev.activeTabId) : now.activeTabId,
    });
    if (now.activeTabId === id) opts?.onActivationRollback?.();
    forgetClosedTab(sessionId, id, kind);
    if (rowCommitted) {
      try {
        await settleTabStateWrites(sessionId, id);
        await cleanupOrphanTabRow(sessionId, id, 'addTab rollback');
      } catch {
      }
    }
    if (now.activeTabId === id) await persistRestoredActivation(sessionId, prev.activeTabId, previousCreate);
    throw err;
  }
}

export async function addOrFocusSingletonTab(
  sessionId: string,
  kind: TabKindId,
  initialState: unknown = null,
  opts?: { groupId?: TabGroupId },
): Promise<TabState> {
  const bucket = getBucket(sessionId);
  const existing = bucket.tabs.find((t) => t.kind === kind);
  if (existing) {
    if (bucket.activeTabId !== existing.id) {
      await setActiveTab(sessionId, existing.id);
    }
    return existing;
  }
  return addTab(sessionId, kind, initialState, opts);
}

export async function ensureSingletonTab(
  sessionId: string,
  kind: TabKindId,
  initialState: unknown = null,
): Promise<TabState> {
  await ensureHydrated(sessionId);
  const current = getBucket(sessionId);
  const local = current.tabs.find((tab) => tab.kind === kind);
  const ipc = ipcApi();
  if (!ipc?.ensureSingleton || !shouldPersist(sessionId)) {
    return local ?? addTab(sessionId, kind, initialState, { activate: false });
  }

  const key = `${sessionId}\0${kind}`;
  const pending = singletonInflight.get(key);
  if (pending) return pending;
  const generation = cacheGeneration;
  const ensure = (async (): Promise<TabState> => {
    const result = (await ipc.ensureSingleton({
      sessionId,
      kind,
      state: initialState,
    })) as EnsureSingletonTabResult;
    if (!result.persistable || !result.tab) {
      markMemoryOnlySession(sessionId);
      return local ?? addTab(sessionId, kind, initialState, { activate: false });
    }
    const existing = getBucket(sessionId).tabs.find((tab) => tab.id === result.tab?.id);
    const canonical: TabState = {
      id: result.tab.id,
      kind: result.tab.kind as TabKindId,
      state: existing?.state ?? result.tab.state,
    };
    if (generation !== cacheGeneration) return canonical;

    const bucket = getBucket(sessionId);
    const withoutSingleton = bucket.tabs.filter(
      (tab) => tab.id !== canonical.id && tab.kind !== kind,
    );
    const insertAt = Math.min(result.tab.position, withoutSingleton.length);
    const tabs = [...withoutSingleton];
    tabs.splice(insertAt, 0, canonical);
    setBucket(sessionId, {
      hydrated: true,
      tabs,
      activeTabId:
        bucket.activeTabId && tabs.some((tab) => tab.id === bucket.activeTabId)
          ? bucket.activeTabId
          : null,
    });
    return canonical;
  })();
  singletonInflight.set(key, ensure);
  void ensure.then(
    () => {
      if (singletonInflight.get(key) === ensure) singletonInflight.delete(key);
    },
    () => {
      if (singletonInflight.get(key) === ensure) singletonInflight.delete(key);
    },
  );
  return ensure;
}

export function setTabCloseInterceptor(
  tabId: string,
  interceptor: TabCloseInterceptor | null,
): () => void {
  if (!interceptor) {
    closeInterceptors.delete(tabId);
    return () => undefined;
  }
  closeInterceptors.set(tabId, interceptor);
  return () => {
    if (closeInterceptors.get(tabId) === interceptor) closeInterceptors.delete(tabId);
  };
}

export function hasTabCloseInterceptor(tabId: string): boolean {
  return closeInterceptors.has(tabId);
}

function forgetClosedTab(sessionId: string, tabId: string, kind: TabKindId): void {
  const key = tabStateWriteKey(sessionId, tabId);
  patchRevisions.delete(key);
  persistedStateBaselines.delete(key);
  clearTabGroup(tabId);
  if (kind === 'web-browser' || kind === 'file-browser') browserWebviewPool.release(tabId);
  clearBrowserTabNavigation(tabId);
  unmarkPopupSpawnedTab(tabId);
  closeNativePopupForTab(tabId);
  if (!isSidebarTabWindow() && isTabPoppedOut(tabId)) {
    void window.electronAPI?.sidebarTabWindow?.closeForTab(tabId).catch((err) => {
      log.warn('close sidebar tab window for closed tab failed', { tabId, err });
    });
  }
}

function activeNeighborAfterClose(
  sessionId: string,
  tabs: readonly TabState[],
  tabId: string,
  globalTabs: readonly TabState[] = [],
  displayed = getDisplayedSessionTabs(sessionId, tabs, getTabGroup(tabId)),
) {
  const ids = new Set(displayed.map(tab => tab.id));
  const strip = tabStripOrder(sessionId, tabs.filter(tab => tab.id === tabId || ids.has(tab.id)), globalTabs);
  const index = strip.findIndex((tab) => tab.id === tabId);
  if (index < 0) return null;
  return strip[index + 1]?.id ?? strip[index - 1]?.id ?? null;
}

function survivingGroupSelection(
  sessionId: string,
  remainingTabs: readonly TabState[],
  closingGroup: TabGroupId,
  canActivateGlobal: boolean,
): { kind: 'session' | 'global'; id: string } | null {
  const seenGroups = new Set<TabGroupId>();
  let rememberedGlobal: string | null = null;
  for (const tab of remainingTabs) {
    const otherGroup = getTabGroup(tab.id);
    if (otherGroup === closingGroup || seenGroups.has(otherGroup)) continue;
    seenGroups.add(otherGroup);
    const remembered = getGroupActiveTabId(otherGroup, sessionId);
    if (!remembered) continue;
    if (getDisplayedSessionTabs(sessionId, remainingTabs, otherGroup).some((candidate) => candidate.id === remembered)) {
      return { kind: 'session', id: remembered };
    }
    if (
      canActivateGlobal &&
      rememberedGlobal === null &&
      getDisplayedGlobalTabs(otherGroup).some((candidate) => candidate.id === remembered)
    ) {
      rememberedGlobal = remembered;
    }
  }
  return rememberedGlobal ? { kind: 'global', id: rememberedGlobal } : null;
}

export async function closeTab(
  sessionId: string,
  tabId: string,
  opts: { skipBeforeClose?: boolean; recordClosed?: boolean } = {},
): Promise<void> {
  const tab = getBucket(sessionId).tabs.find((t) => t.id === tabId);
  if (!tab) return;

  const plugin = getTabKind(tab.kind);
  if (!opts.skipBeforeClose) {
    const interceptor = closeInterceptors.get(tabId);
    if (interceptor) {
      try {
        const shouldContinue = await interceptor();
        if (shouldContinue === false) return;
      } catch (err) {
        log.warn('tab close interceptor failed (vetoed)', {
          sessionId,
          tabId,
          kind: tab.kind,
          err,
        });
        return;
      }
    }
    if (plugin?.onBeforeClose) {
      try {
        const shouldContinue = await plugin.onBeforeClose(tab.state, { tabId, sessionId });
        if (shouldContinue === false) return;
      } catch (err) {
        log.warn('plugin onBeforeClose failed (ignored)', {
          sessionId,
          tabId,
          kind: tab.kind,
          err,
        });
      }
    }
  }

  closingTabIds.add(tabId);
  const mutation = enqueueCloseMutation(sessionId, async () => {
    const prev = getBucket(sessionId);
    const idx = prev.tabs.findIndex((t) => t.id === tabId);
    if (idx < 0) return;
    const closingKind = prev.tabs[idx].kind;
    const closedRecord = opts.recordClosed
      ? captureClosedTabRecord(sessionId, prev.tabs[idx], prev.tabs, idx)
      : null;
    const nextTabs = prev.tabs.filter((t) => t.id !== tabId);
    let nextActiveId = prev.activeTabId;
    let chosenGlobalSuccessor: string | null = null;
    let previousGlobalTabId: string | null = null;
    let previousGlobalGroup: TabGroupId | null = null;
    let previousClosingGroupActiveId: string | null = null;
    let updatedClosingGroupActiveId: string | null | undefined;
    let previousOtherSessionGroup: TabGroupId | null = null;
    let previousOtherSessionGroupActiveId: string | null = null;
    let updatedOtherSessionGroupActiveId: string | null | undefined;
    const group = getTabGroup(tabId);
    const displayed = getDisplayedSessionTabs(sessionId, prev.tabs, group);
    const displayedGlobals = getDisplayedGlobalTabs(group);
    const activeGlobalId = getActiveGlobalTabId();
    const rememberedInGroup = getGroupActiveTabId(group, sessionId);
    const groupDisplaysGlobal = activeGlobalId !== null && displayedGlobals.some((tab) => tab.id === activeGlobalId);
    const groupDisplaysSessionActive = !groupDisplaysGlobal && prev.activeTabId !== null && displayed.some((tab) => tab.id === prev.activeTabId);
    const hasDisplayedRemembered = rememberedInGroup !== null && (
      displayed.some((tab) => tab.id === rememberedInGroup) ||
      displayedGlobals.some((tab) => tab.id === rememberedInGroup)
    );
    const displayedActiveInGroup = groupDisplaysGlobal
      ? activeGlobalId
      : groupDisplaysSessionActive
        ? prev.activeTabId
        : hasDisplayedRemembered
          ? rememberedInGroup
          : (displayed[0]?.id ?? null);
    const closingDisplayed = displayedActiveInGroup === tabId;
    const closingSessionActive = tabId === prev.activeTabId;
    if (closingSessionActive || closingDisplayed) {
      const otherGroupHasLiveMarker =
        !closingSessionActive &&
        prev.activeTabId !== null &&
        getTabGroup(prev.activeTabId) !== group &&
        nextTabs.some((tab) => tab.id === prev.activeTabId);
      const visibleGlobals = (prev.activeTabId || closingDisplayed) && isSidebarSessionActive(sessionId)
        ? displayedGlobals
        : [];
      const candidates = visibleGlobals.some((tab) => tab.id === activeGlobalId) ? [] : visibleGlobals;
      const neighborId = activeNeighborAfterClose(sessionId, prev.tabs, tabId, candidates, displayed);
      if (neighborId && candidates.some((tab) => tab.id === neighborId)) {
        nextActiveId = null;
        chosenGlobalSuccessor = neighborId;
        previousGlobalTabId = activeGlobalId;
        previousClosingGroupActiveId = rememberedInGroup;
        updatedClosingGroupActiveId = neighborId;
        if (otherGroupHasLiveMarker && prev.activeTabId) {
          const otherSessionGroup = getTabGroup(prev.activeTabId);
          const rememberedOther = getGroupActiveTabId(otherSessionGroup, sessionId);
          if (rememberedOther !== prev.activeTabId) {
            previousOtherSessionGroup = otherSessionGroup;
            previousOtherSessionGroupActiveId = rememberedOther;
            updatedOtherSessionGroupActiveId = prev.activeTabId;
            setGroupActiveTabId(otherSessionGroup, sessionId, prev.activeTabId);
          }
        }
        if (activeGlobalId) {
          const otherGroup = getTabGroup(activeGlobalId);
          if (otherGroup !== group && getDisplayedGlobalTabs(otherGroup).some(tab => tab.id === activeGlobalId)) {
            previousGlobalGroup = otherGroup;
            setGroupActiveTabId(otherGroup, sessionId, activeGlobalId);
          }
        }
        setGroupActiveTabId(group, sessionId, neighborId);
        setActiveGlobalTabId(neighborId);
      } else if (neighborId) {
        nextActiveId = otherGroupHasLiveMarker ? prev.activeTabId : neighborId;
        previousClosingGroupActiveId = rememberedInGroup;
        updatedClosingGroupActiveId = neighborId;
        setGroupActiveTabId(group, sessionId, neighborId);
      } else {
        previousClosingGroupActiveId = rememberedInGroup;
        updatedClosingGroupActiveId = null;
        setGroupActiveTabId(group, sessionId, null);
        if (otherGroupHasLiveMarker) {
          nextActiveId = prev.activeTabId;
        } else {
          const surviving = survivingGroupSelection(
            sessionId,
            nextTabs,
            group,
            activeGlobalId === null && isSidebarSessionActive(sessionId),
          );
          if (surviving?.kind === 'session') {
            nextActiveId = surviving.id;
          } else if (surviving?.kind === 'global') {
            nextActiveId = null;
            chosenGlobalSuccessor = surviving.id;
            previousGlobalTabId = activeGlobalId;
            setActiveGlobalTabId(surviving.id);
          } else {
            nextActiveId = null;
          }
        }
      }
    }

    setBucket(sessionId, { tabs: nextTabs, activeTabId: nextActiveId });
    const pendingCreate = pendingTabCreates.get(tabId)?.persisted;
    if (pendingCreate && !(await pendingCreate)) {
      await settleTabStateWrites(sessionId, tabId);
      await cleanupOrphanTabRow(sessionId, tabId, 'closeTab');
      forgetClosedTab(sessionId, tabId, closingKind);
      if (closedRecord) recordClosedTab(sessionId, closedRecord);
      return;
    }
    try {
      await settleTabStateWrites(sessionId, tabId);
      const ipc = ipcApi();
      if (ipc && shouldPersist(sessionId)) {
        await ipc.close({ id: tabId });
        let setActiveTarget: string | null | undefined;
        try {
          const afterClose = getBucket(sessionId);
          if (afterClose.hydrated) {
            let activeNow = afterClose.activeTabId;
            if (activeNow !== prev.activeTabId) {
              const pendingActive = activeNow ? pendingTabCreates.get(activeNow)?.persisted : undefined;
              let cacheStillOwned = true;
              if (pendingActive) {
                await pendingActive.catch(() => undefined);
                cacheStillOwned = getBucket(sessionId).hydrated;
                if (cacheStillOwned) {
                  activeNow = getBucket(sessionId).activeTabId;
                }
              }
              if (cacheStillOwned && activeNow !== prev.activeTabId) {
                setActiveTarget = activeNow;
                await ipc.setActive({ sessionId, id: activeNow });
              }
            }
          }
        } catch (activeErr) {
          log.warn(
            'closeTab: post-close setActive failed; clearing cache activeTabId for recovery',
            {
              sessionId,
              tabId,
              err: activeErr,
            },
          );
          const current = getBucket(sessionId);
          if (
            current.hydrated &&
            setActiveTarget !== undefined &&
            current.activeTabId === setActiveTarget
          ) {
            setBucket(sessionId, { tabs: current.tabs, activeTabId: null });
          }
        }
      }
      forgetClosedTab(sessionId, tabId, closingKind);
      if (closedRecord) recordClosedTab(sessionId, closedRecord);
    } catch (err) {
      if (isTabRowMissingError(err)) {
        forgetClosedTab(sessionId, tabId, closingKind);
        if (closedRecord) recordClosedTab(sessionId, closedRecord);
        return;
      }
      log.error('closeTab IPC failed; rolling back cache', { sessionId, tabId, err });
      if (
        updatedClosingGroupActiveId !== undefined &&
        getGroupActiveTabId(group, sessionId) === updatedClosingGroupActiveId
      ) {
        setGroupActiveTabId(group, sessionId, previousClosingGroupActiveId);
      }
      if (
        previousOtherSessionGroup !== null &&
        updatedOtherSessionGroupActiveId !== undefined &&
        getGroupActiveTabId(previousOtherSessionGroup, sessionId) === updatedOtherSessionGroupActiveId
      ) {
        setGroupActiveTabId(previousOtherSessionGroup, sessionId, previousOtherSessionGroupActiveId);
      }
      if (chosenGlobalSuccessor && getActiveGlobalTabId() === chosenGlobalSuccessor) {
        const switched = previousGlobalGroup !== null &&
          getGroupActiveTabId(previousGlobalGroup, sessionId) !== previousGlobalTabId;
        setActiveGlobalTabId(switched ? null : previousGlobalTabId);
      }
      const now = getBucket(sessionId);
      if (now.hydrated && !now.tabs.some((t) => t.id === tabId)) {
        const restored = [...now.tabs];
        restored.splice(Math.min(idx, restored.length), 0, prev.tabs[idx]);
        const activeTabId =
          (closingSessionActive || closingDisplayed) && now.activeTabId === nextActiveId
            ? prev.activeTabId
            : now.activeTabId;
        setBucket(sessionId, { tabs: restored, activeTabId });
      }
      throw err;
    }
  }).finally(() => {
    closingTabIds.delete(tabId);
  });
  return mutation;
}

export async function closeAllTabs(sessionId: string): Promise<void> {
  const tabIds = getBucket(sessionId).tabs.map((t) => t.id);
  for (const tabId of tabIds) {
    await closeTab(sessionId, tabId);
  }
}

export async function setActiveTab(
  sessionId: string,
  tabId: string | null,
  options?: { userInitiated?: boolean },
  onRollback?: () => void,
): Promise<void> {
  const prev = getBucket(sessionId);
  if (tabId !== null && !isSidebarTabWindow() && isTabPoppedOut(tabId)) {
    const focus = window.electronAPI?.sidebarTabWindow?.focus;
    if (options) await focus?.(tabId, options);
    else await focus?.(tabId);
    return;
  }
  if (tabId === prev.activeTabId) return;
  if (tabId !== null && !prev.tabs.some((t) => t.id === tabId)) return;
  const previousCreate = prev.activeTabId ? pendingTabCreates.get(prev.activeTabId) : undefined;
  setBucket(sessionId, { activeTabId: tabId });
  try {
    const ipc = ipcApi();
    if (ipc && shouldPersist(sessionId)) await ipc.setActive({ sessionId, id: tabId });
  } catch (err) {
    if (isMissingSessionPersistenceError(err)) {
      markMemoryOnlySession(sessionId);
      return;
    }
    log.error('setActiveTab IPC failed; rolling back cache', { sessionId, tabId, err });
    const now = getBucket(sessionId);
    if (now.activeTabId === tabId) {
      setBucket(sessionId, { activeTabId: existingTabId(now.tabs, prev.activeTabId) });
      onRollback?.();
      await persistRestoredActivation(sessionId, prev.activeTabId, previousCreate);
    }
    throw err;
  }
}

export function patchTabState(
  sessionId: string,
  tabId: string,
  patch: (current: unknown) => unknown,
): Promise<void> {
  const prev = getBucket(sessionId);
  const idx = prev.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return Promise.resolve();
  const oldTab = prev.tabs[idx];
  const newState = patch(oldTab.state);
  try {
    validateTabStateSize(newState);
  } catch (err) {
    return Promise.reject(err);
  }
  const nextTabs = [...prev.tabs];
  nextTabs[idx] = { ...oldTab, state: newState };
  setBucket(sessionId, { tabs: nextTabs });
  if (!shouldPersist(sessionId)) return Promise.resolve();
  const key = tabStateWriteKey(sessionId, tabId);
  if (!persistedStateBaselines.has(key)) {
    persistedStateBaselines.set(key, oldTab.state);
  }
  const revision = (patchRevisions.get(key) ?? 0) + 1;
  patchRevisions.set(key, revision);
  return enqueueTabStateWrite(
    key,
    {
      id: tabId,
      sessionId,
      kind: oldTab.kind,
      position: idx,
      state: newState,
    },
    revision,
  );
}

export async function reorderTabs(sessionId: string, orderedIds: string[]): Promise<void> {
  const prev = getBucket(sessionId);
  if (orderedIds.length !== prev.tabs.length) return;
  const map = new Map(prev.tabs.map((t) => [t.id, t]));
  const nextTabs: TabState[] = [];
  for (const id of orderedIds) {
    const t = map.get(id);
    if (!t) return;
    nextTabs.push(t);
  }
  setBucket(sessionId, { tabs: nextTabs });
  try {
    await settleTabStateWrites(sessionId);
    const ipc = ipcApi();
    if (ipc && shouldPersist(sessionId)) await ipc.reorder({ sessionId, orderedIds });
  } catch (err) {
    if (isMissingSessionPersistenceError(err)) {
      markMemoryOnlySession(sessionId);
      return;
    }
    log.error('reorderTabs IPC failed; rolling back cache', { sessionId, err });
    setBucket(sessionId, { tabs: prev.tabs });
    throw err;
  }
}

export function invalidateSessionCaches(): void {
  clearAllBrowserTabNavigations();
  clearAllClosedTabs();
  const sessionIds = [...cache.keys()];
  cacheGeneration += 1;
  cache.clear();
  inflight.clear();
  singletonInflight.clear();
  for (const sessionId of sessionIds) notify(sessionId);
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function _resetStore(): void {
  listeners.clear();
  invalidateSessionCaches();
  memoryOnlySessions.clear();
  pendingHandoffBuckets.clear();
  closeInterceptors.clear();
  pendingTabCreates.clear();
  closeMutationQueues.clear();
  closingTabIds.clear();
  for (const timer of refreshTimers.values()) clearTimeout(timer);
  refreshTimers.clear();
  tabsChangeSubscribed = false;
  resetStateWriteQueue();
}
