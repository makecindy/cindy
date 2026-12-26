import {
  sanitizeLogicalBrowserTab,
  type RsbBrowserBridgePinPayload,
  type RsbBrowserBridgeResourceEvent,
  type RsbBrowserBridgeTabOpRequest,
  type RsbBrowserBridgeTabOpResult,
} from '../../../../shared/rsbBrowserBridge';

import { createLogger } from '@/lib/logger';
import { isSidebarTabWindow } from '@/lib/sidebarTabWindow';

import { browserWebviewPool } from './browserWebviewPool';
import {
  addTab,
  closeTab as storeCloseTab,
  setActiveTab,
  getBucket,
  ensureHydrated,
  readSessionTabs,
  findSessionIdByTabId,
  subscribe,
} from '../store';
import { requestRightSidebarVisibility } from './sidebarCommands';
import { isPopupSpawnedTab } from './popupTabs';
import { isTabHostedHere } from './tabHosting';

const log = createLogger('rightSidebar.rsbBrowserBridge');

const GUEST_CLOSE_RETRY_DELAYS_MS = [50, 150, 400] as const;

interface RsbBrowserBridgeIpcSubset {
  retention(input: import('../../../../shared/rsbBrowserBridge').BrowserRetentionRequest): Promise<import('../../../../shared/rsbBrowserBridge').BrowserRetentionResult>;
  report(input: { sessionId: string; tabId: string; webContentsId: number }): Promise<unknown>;
  release(input: { tabId: string; webContentsId?: number; reason?: import('../../../../shared/rsbBrowserBridge').BrowserReleaseReason }): Promise<unknown>;
  snapshot(input: { liveTabIds: string[] }): Promise<{
    ok: true;
    dropped: string[];
    kept: number;
    pinnedTabIds: string[];
  }>;
  onPin(cb: (payload: RsbBrowserBridgePinPayload) => void): () => void;
  onUnpin(cb: (payload: RsbBrowserBridgePinPayload) => void): () => void;
  onTabOpRequest(cb: (req: RsbBrowserBridgeTabOpRequest) => void): () => void;
  tabOpResult(result: RsbBrowserBridgeTabOpResult): Promise<unknown>;
  setForeground(input: { tabId: string | null }): Promise<unknown>;
  forceKill(input: { tabId: string; webContentsId?: number }): Promise<unknown>;
  onResourceEvent(cb: (event: RsbBrowserBridgeResourceEvent) => void): () => void;
}

function ipc(): RsbBrowserBridgeIpcSubset | undefined {
  return typeof window !== 'undefined'
    ? (window.electronAPI?.rsbBrowserBridge as RsbBrowserBridgeIpcSubset | undefined)
    : undefined;
}

let initialized = false;
let teardown: (() => void) | null = null;

const lastReportedWebContentsId = new Map<string, number>();

const pendingKillCauses = new Map<string, { cause: 'memory' | 'cpu'; at: number }>();

export const PENDING_KILL_CAUSE_TTL_MS = 10_000;

const resourceEventListeners = new Map<
  string,
  Set<(event: RsbBrowserBridgeResourceEvent) => void>
>();

export function subscribeTabResourceEvent(
  tabId: string,
  cb: (event: RsbBrowserBridgeResourceEvent) => void,
): () => void {
  let set = resourceEventListeners.get(tabId);
  if (!set) {
    set = new Set();
    resourceEventListeners.set(tabId, set);
  }
  set.add(cb);
  return () => {
    const listeners = resourceEventListeners.get(tabId);
    if (!listeners) return;
    listeners.delete(cb);
    if (listeners.size === 0) resourceEventListeners.delete(tabId);
  };
}

export function consumePendingKillCause(tabId: string): 'memory' | 'cpu' | null {
  const entry = pendingKillCauses.get(tabId) ?? null;
  pendingKillCauses.delete(tabId);
  if (!entry) return null;
  return Date.now() - entry.at <= PENDING_KILL_CAUSE_TTL_MS ? entry.cause : null;
}

let currentForegroundTabId: string | null = null;

export function setForegroundBrowserTab(tabId: string, active: boolean): void {
  const api = ipc();
  if (active) {
    currentForegroundTabId = tabId;
    browserWebviewPool.setForeground(tabId);
    if (api) void api.setForeground({ tabId }).catch(() => undefined);
  } else if (currentForegroundTabId === tabId) {
    currentForegroundTabId = null;
    browserWebviewPool.setForeground(null);
    if (api) void api.setForeground({ tabId: null }).catch(() => undefined);
  }
}

export async function retainBrowserTab(sessionId: string, tabId: string, retained?: boolean): Promise<boolean> {
  const api = ipc();
  const entry = browserWebviewPool.peek(tabId);
  if (!api?.retention || !entry) throw new Error('RETENTION_UNAVAILABLE');
  const webContentsId = entry.webview.getWebContentsId();
  browserWebviewPool.setRetained(tabId, retained === true || browserWebviewPool.isRetained(tabId), false);
  const revision = entry.retentionRevision;
  const isCurrent = () => {
    try {
      return browserWebviewPool.peek(tabId) === entry &&
        entry.retentionRevision === revision && entry.webview.getWebContentsId() === webContentsId;
    } catch { return false; }
  };
  let result: import('../../../../shared/rsbBrowserBridge').BrowserRetentionResult;
  try {
    result = await api.retention({ sessionId, tabId, webContentsId });
    if (!isCurrent() || result.webContentsId !== webContentsId) throw new Error('RETENTION_TARGET_CHANGED');
    if (retained !== undefined) {
      result = await api.retention({ sessionId, tabId, webContentsId, retained, generation: result.generation });
    }
  }
  catch (error) {
    if (isCurrent()) browserWebviewPool.setRetained(tabId, true, false);
    throw error;
  }
  if (!isCurrent() || result.webContentsId !== webContentsId) {
    throw new Error('RETENTION_TARGET_CHANGED');
  }
  browserWebviewPool.setRetained(tabId, result.retained);
  return result.retained;
}

export function forceKillBrowserTab(tabId: string): Promise<void> {
  const api = ipc();
  if (!api) return Promise.resolve();
  let webContentsId: number | undefined;
  try {
    webContentsId = browserWebviewPool.peek(tabId)?.webview.getWebContentsId();
  } catch {
  }
  return api
    .forceKill(webContentsId === undefined ? { tabId } : { tabId, webContentsId })
    .then(
      () => undefined,
      () => undefined,
    );
}

const guestCloseQueues = new Map<string, Promise<void>>();

function enqueueGuestClose(sessionId: string, task: () => Promise<void>): Promise<void> {
  const prev = guestCloseQueues.get(sessionId) ?? Promise.resolve();
  const next = prev.then(task).catch(() => undefined);
  guestCloseQueues.set(sessionId, next);
  void next.then(() => {
    if (guestCloseQueues.get(sessionId) === next) guestCloseQueues.delete(sessionId);
  });
  return next;
}

export function initRsbBrowserBridge(): () => void {
  if (initialized) {
    return teardown ?? (() => undefined);
  }
  const api = ipc();
  if (!api) {
    initialized = true;
    teardown = () => undefined;
    return teardown;
  }
  initialized = true;

  const unsubRelease = browserWebviewPool.onRelease((tabId, reason) => {
    const reported = lastReportedWebContentsId.get(tabId);
    lastReportedWebContentsId.delete(tabId);
    pendingKillCauses.delete(tabId);
    void api
      .release(reported === undefined ? { tabId, reason } : { tabId, webContentsId: reported, reason })
      .catch(() => undefined);
  });

  const unsubGuestClose = browserWebviewPool.onGuestClose((tabId) => {
    if (!isPopupSpawnedTab(tabId)) return;
    const sessionId = findSessionIdByTabId(tabId);
    if (!sessionId) return;
    void enqueueGuestClose(sessionId, async () => {
      for (let attempt = 0; ; attempt += 1) {
        if (!getBucket(sessionId).tabs.some((t) => t.id === tabId)) return;
        const beforeCount = getBucket(sessionId).tabs.length;
        try {
          await storeCloseTab(sessionId, tabId);
        } catch (err) {
          if (attempt < GUEST_CLOSE_RETRY_DELAYS_MS.length) {
            await new Promise((resolve) =>
              setTimeout(resolve, GUEST_CLOSE_RETRY_DELAYS_MS[attempt]),
            );
            continue;
          }
          log.error('guest-close: closeTab failed after retries; tab left in place', {
            sessionId,
            tabId,
            err,
          });
          return;
        }
        const stillPresent = getBucket(sessionId).tabs.some((t) => t.id === tabId);
        if (stillPresent) return;
        browserWebviewPool.release(tabId);
        const afterBucket = getBucket(sessionId);
        if (beforeCount > 0 && afterBucket.hydrated && afterBucket.tabs.length === 0) {
          requestRightSidebarVisibility('close', { sessionId });
        }
        return;
      }
    });
  });

  const unsubPin = api.onPin((payload) => {
    browserWebviewPool.pinForAutomation(payload.tabId);
  });
  const unsubUnpin = api.onUnpin((payload) => {
    browserWebviewPool.unpinForAutomation(payload.tabId);
  });

  const unsubTabOp = api.onTabOpRequest((req) => {
    void handleTabOpRequest(req, api);
  });

  const unsubResource = api.onResourceEvent((event) => {
    if (event.webContentsId !== undefined) {
      try {
        if (browserWebviewPool.peek(event.tabId)?.webview.getWebContentsId() !== event.webContentsId) return;
      } catch { return; }
    }
    if (event.kind === 'evict-request') {
      if (event.webContentsId !== undefined) browserWebviewPool.evictForResources(event.tabId, event.webContentsId);
      return;
    }
    if (event.kind === 'retention-revoked') {
      try {
        if (browserWebviewPool.peek(event.tabId)?.webview.getWebContentsId() === event.webContentsId) browserWebviewPool.setRetained(event.tabId, false);
      } catch { }
    }
    if (event.kind === 'kill-notice') {
      pendingKillCauses.set(event.tabId, { cause: event.cause, at: Date.now() });
    }
    const listeners = resourceEventListeners.get(event.tabId);
    if (listeners) {
      for (const cb of [...listeners]) {
        try {
          cb(event);
        } catch {
        }
      }
    }
  });

  const dispose = () => {
    if (teardown !== dispose) return;
    unsubRelease();
    unsubGuestClose();
    unsubPin();
    unsubUnpin();
    unsubTabOp();
    unsubResource();
    initialized = false;
    teardown = null;
  };
  teardown = dispose;

  void snapshotRsbBrowserTabs(browserWebviewPool.inspectTabIds());

  return teardown;
}

export function reportRsbBrowserTab(input: {
  sessionId: string;
  tabId: string;
  webContentsId: number;
}): Promise<void> {
  const api = ipc();
  if (!api) return Promise.resolve();
  const previousGuest = lastReportedWebContentsId.get(input.tabId);
  lastReportedWebContentsId.set(input.tabId, input.webContentsId);
  if (previousGuest !== undefined && previousGuest !== input.webContentsId) {
    browserWebviewPool.setRetained(input.tabId, false);
    pendingKillCauses.delete(input.tabId);
  }
  return api.report(input).then(
    () => undefined,
    () => undefined,
  );
}

export function releaseRsbBrowserTab(tabId: string): Promise<void> {
  const api = ipc();
  if (!api) return Promise.resolve();
  const reported = lastReportedWebContentsId.get(tabId);
  lastReportedWebContentsId.delete(tabId);
  return api
    .release(reported === undefined ? { tabId } : { tabId, webContentsId: reported })
    .then(
    () => undefined,
    () => undefined,
  );
}

export function snapshotRsbBrowserTabs(liveTabIds: string[]): Promise<void> {
  const api = ipc();
  if (!api) return Promise.resolve();
  return api.snapshot({ liveTabIds }).then(
    (res) => {
      if (!res || !Array.isArray(res.pinnedTabIds)) return;
      for (const tabId of res.pinnedTabIds) {
        browserWebviewPool.pinForAutomation(tabId);
      }
    },
    () => undefined,
  );
}

async function handleTabOpRequest(
  req: RsbBrowserBridgeTabOpRequest,
  api: RsbBrowserBridgeIpcSubset,
): Promise<void> {
  const reqId = req.reqId;
  let result: RsbBrowserBridgeTabOpResult;
  try {
    if (req.op === 'probe') {
      result = { reqId, ok: true };
      await api.tabOpResult(result);
      return;
    }
    if (req.op === 'list') {
      const sessionTabs = await readSessionTabs(req.sessionId);
      if (sessionTabs === null) {
        result = { reqId, ok: false, error: 'logical tab list unavailable' };
        await api.tabOpResult(result);
        return;
      }
      const soloWindow = isSidebarTabWindow();
      const tabs = sessionTabs
        .filter((tab) => tab.kind === 'web-browser' && (!soloWindow || isTabHostedHere(tab.id)))
        .map((tab) => sanitizeLogicalBrowserTab(tab.id, tab.state));
      result = { reqId, ok: true, tabs };
      await api.tabOpResult(result);
      return;
    }
    await ensureHydrated(req.sessionId);
    if (req.op === 'open') {
      if (!browserWebviewPool.canAcquire()) throw new Error('BROWSER_CAPACITY_PROTECTED: release or close a protected page before opening another');
      const initialState = {
        url: req.url ?? 'about:blank',
        title: '',
        favicon: null,
        isAudible: false,
      };
      const initialActiveTabId = getBucket(req.sessionId).activeTabId;
      let selectionChanged = false;
      const stopWatchingSelection = subscribe((sessionId) => {
        if (sessionId === req.sessionId && getBucket(sessionId).activeTabId !== initialActiveTabId) {
          selectionChanged = true;
        }
      });
      try {
        const newTab = await addTab(req.sessionId, 'web-browser', initialState, { activate: false });
        const assertPendingTabPresent = () => {
          if (!getBucket(req.sessionId).tabs.some((tab) => tab.id === newTab.id)) {
            throw new Error('BROWSER_TAB_OPEN_CANCELLED: new tab closed or moved before opening completed');
          }
        };

        try {
          assertPendingTabPresent();
          await eagerSpawnAndReport(req.sessionId, newTab.id, initialState.url);
          assertPendingTabPresent();
          if (!selectionChanged) await setActiveTab(req.sessionId, newTab.id);
          assertPendingTabPresent();
        } catch (error) {
          let cleanupError: unknown;
          try { await storeCloseTab(req.sessionId, newTab.id); }
          catch (err) { cleanupError = err; }
          if (getBucket(req.sessionId).tabs.some((tab) => tab.id === newTab.id)) {
            const cause = error instanceof Error ? error.message : String(error);
            const detail = cleanupError instanceof Error ? cleanupError.message : 'close was not completed';
            throw new Error(`${cause}; rollback failed for new tab ${newTab.id}: ${detail}`);
          }
          throw error;
        }
        requestRightSidebarVisibility('open', { sessionId: req.sessionId, userInitiated: false });
        result = { reqId, ok: true, tabId: newTab.id };
      } finally { stopWatchingSelection(); }
    } else if (req.op === 'focus') {
      const bucket = getBucket(req.sessionId);
      if (!bucket.tabs.some((t) => t.id === req.tabId)) {
        result = { reqId, ok: false, error: `tab ${req.tabId} not found` };
      } else {
        await setActiveTab(req.sessionId, req.tabId);
        requestRightSidebarVisibility('open', { sessionId: req.sessionId, userInitiated: false });
        result = { reqId, ok: true, tabId: req.tabId };
      }
    } else if (req.op === 'ensure') {
      const bucket = getBucket(req.sessionId);
      const tab = req.tabId
        ? bucket.tabs.find((t) => t.id === req.tabId)
        : pickDefaultBrowserTab(bucket);
      if (!tab || tab.kind !== 'web-browser') {
        result = {
          reqId,
          ok: false,
          error: `tab ${req.tabId ?? '(session default)'} not found`,
        };
      } else {
        const url =
          (tab.state as { url?: string } | null | undefined)?.url ?? 'about:blank';
        await eagerSpawnAndReport(req.sessionId, tab.id, url);
        result = { reqId, ok: true, tabId: tab.id };
      }
    } else if (req.op === 'close') {
      const beforeCount = getBucket(req.sessionId).tabs.length;
      await storeCloseTab(req.sessionId, req.tabId);
      const afterBucket = getBucket(req.sessionId);
      if (beforeCount > 0 && afterBucket.hydrated && afterBucket.tabs.length === 0) {
        requestRightSidebarVisibility('close', { sessionId: req.sessionId });
      }
      result = { reqId, ok: true, tabId: req.tabId };
    } else {
      const exhaustive: never = req;
      result = { reqId, ok: false, error: `unsupported tab-op: ${String((exhaustive as { op?: unknown }).op)}` };
    }
  } catch (err) {
    result = {
      reqId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  await api.tabOpResult(result).catch(() => undefined);
}

function pickDefaultBrowserTab(
  bucket: ReturnType<typeof getBucket>,
): ReturnType<typeof getBucket>['tabs'][number] | undefined {
  const active = bucket.tabs.find((t) => t.id === bucket.activeTabId);
  if (active?.kind === 'web-browser') return active;
  for (let i = bucket.tabs.length - 1; i >= 0; i -= 1) {
    if (bucket.tabs[i].kind === 'web-browser') return bucket.tabs[i];
  }
  return undefined;
}

export async function eagerSpawnAndReport(
  sessionId: string,
  tabId: string,
  url: string,
): Promise<void> {
  const entry = browserWebviewPool.acquire(tabId);
  try {
    const webContentsId = entry.webview.getWebContentsId();
    void reportRsbBrowserTab({ sessionId, tabId, webContentsId });
    return;
  } catch {
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      entry.webview.removeEventListener('did-attach', onAttach);
      entry.webview.removeEventListener('dom-ready', onReady);
      resolve();
    };
    const onAttach = () => {
      try {
        const webContentsId = entry.webview.getWebContentsId();
        void reportRsbBrowserTab({ sessionId, tabId, webContentsId });
      } catch {
      }
    };
    const onReady = () => {
      try {
        const webContentsId = entry.webview.getWebContentsId();
        void reportRsbBrowserTab({ sessionId, tabId, webContentsId });
      } catch {
      }
      finish();
    };
    entry.webview.addEventListener('did-attach', onAttach);
    entry.webview.addEventListener('dom-ready', onReady);
    setTimeout(finish, 8000);
    try {
      entry.webview.setAttribute('src', url);
    } catch {
      finish();
    }
  });
}

export function _resetRsbBrowserBridgeForTests(): void {
  if (teardown) teardown();
  initialized = false;
  teardown = null;
  lastReportedWebContentsId.clear();
  pendingKillCauses.clear();
  resourceEventListeners.clear();
  guestCloseQueues.clear();
  currentForegroundTabId = null;
}
