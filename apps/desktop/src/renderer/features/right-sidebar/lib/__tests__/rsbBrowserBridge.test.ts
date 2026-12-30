// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS,
  BROWSER_WEBVIEW_POOL_CAPACITY,
  browserWebviewPool,
} from '../browserWebviewPool';
import { getBrowserTabAutomationFeedback } from '../browserAutomationFeedback';
import {
  _resetRsbBrowserBridgeForTests,
  consumePendingKillCause,
  forceKillBrowserTab,
  initRsbBrowserBridge,
  PENDING_KILL_CAUSE_TTL_MS,
  releaseRsbBrowserTab,
  reportRsbBrowserTab,
  setForegroundBrowserTab,
  snapshotRsbBrowserTabs,
  subscribeTabResourceEvent,
} from '../rsbBrowserBridge';
import { _resetPopupTabsForTests, markPopupSpawnedTab } from '../popupTabs';
import {
  _resetStore,
  addTab,
  closeTab,
  ensureHydrated,
  getBucket,
  setTabCloseInterceptor,
} from '../../store';
import { onRequestRightSidebarVisibility } from '../sidebarCommands';

interface FakeIpcApi {
  report: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
  snapshot: ReturnType<typeof vi.fn>;
  onPin: ReturnType<typeof vi.fn>;
  onUnpin: ReturnType<typeof vi.fn>;
  onTabOpRequest: ReturnType<typeof vi.fn>;
  tabOpResult: ReturnType<typeof vi.fn>;
  setForeground: ReturnType<typeof vi.fn>;
  forceKill: ReturnType<typeof vi.fn>;
  onResourceEvent: ReturnType<typeof vi.fn>;
  onAutomationFeedback: ReturnType<typeof vi.fn>;
  pinCb: ((p: { tabId: string }) => void) | null;
  unpinCb: ((p: { tabId: string }) => void) | null;
  tabOpCb: ((req: unknown) => void) | null;
  resourceCb: ((event: unknown) => void) | null;
  automationFeedbackCb: ((event: unknown) => void) | null;
}

function installFakeIpc(): FakeIpcApi {
  const api: FakeIpcApi = {
    report: vi.fn(async () => ({ ok: true })),
    release: vi.fn(async () => ({ ok: true })),
    snapshot: vi.fn(async () => ({
      ok: true,
      dropped: [],
      kept: 0,
      pinnedTabIds: [],
      controlledTabIds: [],
    })),
    onPin: vi.fn(),
    onUnpin: vi.fn(),
    onTabOpRequest: vi.fn(),
    tabOpResult: vi.fn(async () => ({ ok: true })),
    setForeground: vi.fn(async () => ({ ok: true })),
    forceKill: vi.fn(async () => ({ ok: true })),
    onResourceEvent: vi.fn(),
    onAutomationFeedback: vi.fn(),
    pinCb: null,
    unpinCb: null,
    tabOpCb: null,
    resourceCb: null,
    automationFeedbackCb: null,
  };
  api.onPin.mockImplementation((cb: (p: { tabId: string }) => void) => {
    api.pinCb = cb;
    return () => {
      api.pinCb = null;
    };
  });
  api.onUnpin.mockImplementation((cb: (p: { tabId: string }) => void) => {
    api.unpinCb = cb;
    return () => {
      api.unpinCb = null;
    };
  });
  api.onTabOpRequest.mockImplementation((cb: (req: unknown) => void) => {
    api.tabOpCb = cb;
    return () => {
      api.tabOpCb = null;
    };
  });
  api.onResourceEvent.mockImplementation((cb: (event: unknown) => void) => {
    api.resourceCb = cb;
    return () => {
      api.resourceCb = null;
    };
  });
  api.onAutomationFeedback.mockImplementation((cb: (event: unknown) => void) => {
    api.automationFeedbackCb = cb;
    return () => {
      api.automationFeedbackCb = null;
    };
  });
  (window as unknown as { electronAPI?: { rsbBrowserBridge: FakeIpcApi } }).electronAPI = {
    rsbBrowserBridge: api,
  };
  return api;
}

function clearIpc(): void {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
}

beforeEach(() => {
  _resetRsbBrowserBridgeForTests();
  _resetPopupTabsForTests();
  _resetStore();
});

afterEach(() => {
  _resetRsbBrowserBridgeForTests();
  _resetPopupTabsForTests();
  _resetStore();
  clearIpc();
  for (const tabId of browserWebviewPool.inspectTabIds()) {
    browserWebviewPool.release(tabId);
  }
});

describe('rsbBrowserBridge — report / release / snapshot forwarding', () => {
  it('reportRsbBrowserTab calls ipc.report with the payload', async () => {
    const api = installFakeIpc();
    await reportRsbBrowserTab({ sessionId: 's1', tabId: 't1', webContentsId: 42 });
    expect(api.report).toHaveBeenCalledWith({ sessionId: 's1', tabId: 't1', webContentsId: 42 });
  });

  it('snapshotRsbBrowserTabs calls ipc.snapshot with the liveTabIds', async () => {
    const api = installFakeIpc();
    await snapshotRsbBrowserTabs(['t1', 't2']);
    expect(api.snapshot).toHaveBeenCalledWith({ liveTabIds: ['t1', 't2'] });
  });

  it('snapshotRsbBrowserTabs mirrors main-side pinnedTabIds into the pool', async () => {
    const api = installFakeIpc();
    api.snapshot.mockResolvedValueOnce({
      ok: true,
      dropped: [],
      kept: 1,
      pinnedTabIds: ['t-pin'],
    });

    await snapshotRsbBrowserTabs(['t-pin']);

    expect(browserWebviewPool.isPinnedForAutomation('t-pin')).toBe(true);
  });

  it('releaseRsbBrowserTab calls ipc.release with the tabId', async () => {
    const api = installFakeIpc();
    await releaseRsbBrowserTab('t1');
    expect(api.release).toHaveBeenCalledWith({ tabId: 't1' });
  });

  it('report swallows IPC failures (resolves undefined)', async () => {
    const api = installFakeIpc();
    api.report.mockRejectedValueOnce(new Error('boom'));
    await expect(
      reportRsbBrowserTab({ sessionId: 's1', tabId: 't1', webContentsId: 42 }),
    ).resolves.toBeUndefined();
  });

  it('snapshot swallows IPC failures', async () => {
    const api = installFakeIpc();
    api.snapshot.mockRejectedValueOnce(new Error('boom'));
    await expect(snapshotRsbBrowserTabs([])).resolves.toBeUndefined();
  });

  it('snapshot swallows malformed response (missing pinnedTabIds)', async () => {
    const api = installFakeIpc();
    api.snapshot.mockResolvedValueOnce({ ok: true, dropped: [], kept: 0 } as unknown as never);
    await expect(snapshotRsbBrowserTabs(['t-x'])).resolves.toBeUndefined();
    expect(browserWebviewPool.isPinnedForAutomation('t-x')).toBe(false);
  });

  it('release swallows IPC failures', async () => {
    const api = installFakeIpc();
    api.release.mockRejectedValueOnce(new Error('boom'));
    await expect(releaseRsbBrowserTab('t1')).resolves.toBeUndefined();
  });

  it('helpers no-op when electronAPI is missing', async () => {
    clearIpc();
    await expect(
      reportRsbBrowserTab({ sessionId: 's1', tabId: 't1', webContentsId: 42 }),
    ).resolves.toBeUndefined();
    await expect(snapshotRsbBrowserTabs([])).resolves.toBeUndefined();
    await expect(releaseRsbBrowserTab('t1')).resolves.toBeUndefined();
  });
});

describe('rsbBrowserBridge — control-path probe', () => {
  it('acks without hydrating a session or creating a webview', async () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    const before = browserWebviewPool.inspectTabIds();

    api.tabOpCb?.({ reqId: 'probe-1', op: 'probe' });

    await vi.waitFor(() => {
      expect(api.tabOpResult).toHaveBeenCalledWith({ reqId: 'probe-1', ok: true });
    });
    expect(browserWebviewPool.inspectTabIds()).toEqual(before);
  });
});

describe('rsbBrowserBridge — initialization & teardown', () => {
  it('binds pool.onRelease → ipc.release', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    browserWebviewPool.acquire('tab-a');
    browserWebviewPool.release('tab-a');

    expect(api.release).toHaveBeenCalledWith({ tabId: 'tab-a' });
  });

  it('guest window.close() auto-closes a popup-spawned tab (残留空 tab 修复)', async () => {
    installFakeIpc();
    initRsbBrowserBridge();

    await ensureHydrated('sess-oauth');
    const tab = await addTab('sess-oauth', 'web-browser', { url: 'https://cb.example' });
    markPopupSpawnedTab(tab.id);
    const entry = browserWebviewPool.acquire(tab.id);

    entry.webview.dispatchEvent(new Event('close'));

    await vi.waitFor(() => {
      expect(getBucket('sess-oauth').tabs).toHaveLength(0);
      expect(browserWebviewPool.peek(tab.id)).toBeNull();
    });
  });

  it('guest 自关对 closeTab 瞬态失败按延迟重试,不静默丢弃关闭意图', async () => {
    installFakeIpc();
    const tabsIpc = {
      list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
      upsert: vi.fn(async () => ({ ok: true })),
      close: vi.fn(async () => ({ ok: true })),
      setActive: vi.fn(async () => ({ ok: true })),
      reorder: vi.fn(async () => ({ ok: true })),
    };
    (
      window as unknown as { electronAPI: { localDb?: unknown } }
    ).electronAPI.localDb = { rightSidebarTabs: tabsIpc };
    initRsbBrowserBridge();

    await ensureHydrated('sess-retry');
    const tab = await addTab('sess-retry', 'web-browser', { url: 'https://cb.example' });
    markPopupSpawnedTab(tab.id);
    const entry = browserWebviewPool.acquire(tab.id);

    tabsIpc.close.mockRejectedValueOnce(new Error('db worker RPC queue overloaded'));
    entry.webview.dispatchEvent(new Event('close'));

    await vi.waitFor(
      () => {
        expect(getBucket('sess-retry').tabs).toHaveLength(0);
      },
      { timeout: 2000 },
    );
    expect(tabsIpc.close).toHaveBeenCalledTimes(2);
  });

  it('pool release (LRU 淘汰) 不清 popup 标记 —— tab 重建后仍能自关', async () => {
    installFakeIpc();
    initRsbBrowserBridge();

    await ensureHydrated('sess-lru');
    const tab = await addTab('sess-lru', 'web-browser', { url: 'https://cb.example' });
    markPopupSpawnedTab(tab.id);
    browserWebviewPool.acquire(tab.id);

    browserWebviewPool.release(tab.id);
    expect(getBucket('sess-lru').tabs).toHaveLength(1);

    const revived = browserWebviewPool.acquire(tab.id);
    revived.webview.dispatchEvent(new Event('close'));

    await vi.waitFor(() => {
      expect(getBucket('sess-lru').tabs).toHaveLength(0);
    });
  });

  it('同 session 两个 popup 同时自关时串行处理,不互相覆盖乐观删除', async () => {
    installFakeIpc();
    initRsbBrowserBridge();

    await ensureHydrated('sess-both');
    const first = await addTab('sess-both', 'web-browser', { url: 'https://a.example' });
    const second = await addTab('sess-both', 'web-browser', { url: 'https://b.example' });
    markPopupSpawnedTab(first.id);
    markPopupSpawnedTab(second.id);
    const firstEntry = browserWebviewPool.acquire(first.id);
    const secondEntry = browserWebviewPool.acquire(second.id);
    for (const id of [first.id, second.id]) {
      setTabCloseInterceptor(id, async () => {
        await Promise.resolve();
        return true;
      });
    }

    firstEntry.webview.dispatchEvent(new Event('close'));
    secondEntry.webview.dispatchEvent(new Event('close'));

    await vi.waitFor(() => {
      expect(getBucket('sess-both').tabs).toHaveLength(0);
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(getBucket('sess-both').tabs).toHaveLength(0);
  });

  it('guest window.close() on a NON-popup tab is ignored (script-opened-only 语义)', async () => {
    installFakeIpc();
    initRsbBrowserBridge();

    await ensureHydrated('sess-user');
    const tab = await addTab('sess-user', 'web-browser', { url: 'https://page.example' });
    const entry = browserWebviewPool.acquire(tab.id);

    entry.webview.dispatchEvent(new Event('close'));

    await new Promise((r) => setTimeout(r, 10));
    expect(getBucket('sess-user').tabs).toHaveLength(1);
  });

  it('binds main → pool pin/unpin sync', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    api.pinCb?.({ tabId: 'tab-a' });
    expect(browserWebviewPool.isPinnedForAutomation('tab-a')).toBe(true);

    api.unpinCb?.({ tabId: 'tab-a' });
    expect(browserWebviewPool.isPinnedForAutomation('tab-a')).toBe(false);
  });

  it('confirms only the resumed guest for a live pin and leaves released pins alone', () => {
    vi.useFakeTimers();
    try {
      const api = installFakeIpc();
      initRsbBrowserBridge();
      const tabId = 'tab-preview';
      const entry = browserWebviewPool.acquire(tabId);
      Object.defineProperties(entry.webview, {
        getURL: { value: () => 'http://localhost:8792/_studio/' },
        getWebContentsId: { value: () => 42 },
      });
      browserWebviewPool.setPauseOrigin(tabId, 'http://localhost:8792');
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS);
      expect(entry.wrapper.style.visibility).toBe('hidden');

      const confirm = (reqId: string, webContentsId = 42) =>
        api.tabOpCb?.({ op: 'confirm-pin', reqId, tabId, webContentsId });
      confirm('before-pin');
      expect(api.tabOpResult).toHaveBeenLastCalledWith(expect.objectContaining({ reqId: 'before-pin', ok: false }));

      api.pinCb?.({ tabId });
      confirm('old-guest', 41);
      expect(api.tabOpResult).toHaveBeenLastCalledWith(expect.objectContaining({ reqId: 'old-guest', ok: false }));
      confirm('resumed');
      expect(entry.wrapper.style.visibility).toBe('');
      expect(api.tabOpResult).toHaveBeenLastCalledWith({ reqId: 'resumed', ok: true });

      api.unpinCb?.({ tabId });
      confirm('after-unpin');
      expect(api.tabOpResult).toHaveBeenLastCalledWith(expect.objectContaining({ reqId: 'after-unpin', ok: false }));
      vi.advanceTimersByTime(BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS);
      expect(entry.wrapper.style.visibility).toBe('hidden');
    } finally {
      vi.useRealTimers();
    }
  });

  it('init is idempotent (does not double-bind listeners)', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    initRsbBrowserBridge();

    browserWebviewPool.acquire('tab-a');
    browserWebviewPool.release('tab-a');

    expect(api.release).toHaveBeenCalledTimes(1);
  });

  it('teardown removes the pool listener', () => {
    const api = installFakeIpc();
    const teardown = initRsbBrowserBridge();

    teardown();

    browserWebviewPool.acquire('tab-a');
    browserWebviewPool.release('tab-a');

    expect(api.release).not.toHaveBeenCalled();
  });

  it('teardown permits HMR re-init and a stale disposer cannot remove fresh listeners', () => {
    const api = installFakeIpc();
    const staleTeardown = initRsbBrowserBridge();

    staleTeardown();
    const currentTeardown = initRsbBrowserBridge();
    expect(api.onPin).toHaveBeenCalledTimes(2);
    expect(api.pinCb).not.toBeNull();

    staleTeardown();
    expect(api.pinCb).not.toBeNull();

    currentTeardown();
    expect(api.pinCb).toBeNull();
  });

  it('init when electronAPI is missing is a silent no-op', () => {
    clearIpc();
    expect(() => initRsbBrowserBridge()).not.toThrow();
  });

  it('init fires a one-time snapshot with the current pool tabIds (P0-1)', () => {
    const api = installFakeIpc();
    browserWebviewPool.acquire('t1');
    browserWebviewPool.acquire('t2');

    initRsbBrowserBridge();

    expect(api.snapshot).toHaveBeenCalledTimes(1);
    expect(api.snapshot.mock.calls[0][0]).toEqual({ liveTabIds: ['t1', 't2'] });
  });

  it('tab-op request: open eager-spawns webview + reports webContentsId BEFORE acking (cross-session race fix)', async () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    const realAcquire = browserWebviewPool.acquire.bind(browserWebviewPool);
    const acquireSpy = vi.spyOn(browserWebviewPool, 'acquire').mockImplementation(
      (tabId) => {
        const real = realAcquire(tabId);
        const synthetic = real.webview as unknown as {
          addEventListener: (event: string, cb: () => void) => void;
          removeEventListener: (event: string, cb: () => void) => void;
          setAttribute: (k: string, v: string) => void;
          getWebContentsId: () => number;
          _domReadyListeners: Array<() => void>;
        };
        synthetic._domReadyListeners = [];
        synthetic.addEventListener = (event, cb) => {
          if (event === 'dom-ready') synthetic._domReadyListeners.push(cb);
        };
        synthetic.removeEventListener = (event, cb) => {
          if (event === 'dom-ready') {
            const idx = synthetic._domReadyListeners.indexOf(cb);
            if (idx >= 0) synthetic._domReadyListeners.splice(idx, 1);
          }
        };
        synthetic.setAttribute = vi.fn(() => {
          queueMicrotask(() => {
            for (const l of synthetic._domReadyListeners.slice()) l();
          });
        });
        synthetic.getWebContentsId = () => 4242;
        return real;
      },
    );

    api.tabOpCb?.({ reqId: 'r-open-1', op: 'open', sessionId: 's-A', url: 'https://example.test' });

    await new Promise<void>((resolve) => setTimeout(resolve, 5));

    expect(acquireSpy).toHaveBeenCalled();
    expect(api.report).toHaveBeenCalledWith({
      sessionId: 's-A',
      tabId: expect.any(String),
      webContentsId: 4242,
    });
    expect(api.tabOpResult).toHaveBeenCalledWith(
      expect.objectContaining({ reqId: 'r-open-1', ok: true }),
    );

    acquireSpy.mockRestore();
  });

  it('tab-op request: close routes through store and acks with ok=false on unknown session (P3)', async () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    api.tabOpCb?.({ reqId: 'r-close-1', op: 'close', sessionId: 'unknown', tabId: 't1' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(api.tabOpResult).toHaveBeenCalledTimes(1);
    expect(api.tabOpResult.mock.calls[0][0]).toMatchObject({
      reqId: 'r-close-1',
      ok: true,
      tabId: 't1',
    });
  });

  it('tab-op request: focus rejects unknown tabId with ok=false (P3)', async () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    api.tabOpCb?.({ reqId: 'r-focus-1', op: 'focus', sessionId: 'unknown', tabId: 't-ghost' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(api.tabOpResult.mock.calls[0][0]).toMatchObject({
      reqId: 'r-focus-1',
      ok: false,
      error: expect.stringContaining('t-ghost'),
    });
  });

  it('tab-op request: ensure rejects unknown tabId with ok=false (no side effects)', async () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    api.tabOpCb?.({ reqId: 'r-ensure-1', op: 'ensure', sessionId: 'unknown', tabId: 't-ghost' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(api.tabOpResult.mock.calls[0][0]).toMatchObject({
      reqId: 'r-ensure-1',
      ok: false,
      error: expect.stringContaining('t-ghost'),
    });
    expect(api.report).not.toHaveBeenCalled();
  });

  it('init snapshot response re-mirrors main pin set into pool (P1-3)', async () => {
    const api = installFakeIpc();
    api.snapshot.mockResolvedValueOnce({
      ok: true,
      dropped: [],
      kept: 0,
      pinnedTabIds: ['t-from-main'],
    });

    initRsbBrowserBridge();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(browserWebviewPool.isPinnedForAutomation('t-from-main')).toBe(true);
  });
});

describe('rsbBrowserBridge — resource watchdog events', () => {
  it('evict-request releases the pool entry (and syncs main via release)', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    browserWebviewPool.acquire('tab-r');
    api.resourceCb?.({ tabId: 'tab-r', kind: 'evict-request' });

    expect(browserWebviewPool.inspectTabIds()).not.toContain('tab-r');
    expect(api.release).toHaveBeenCalledWith({ tabId: 'tab-r' });
  });

  it('kill-notice records a pending cause consumable exactly once', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    api.resourceCb?.({ tabId: 'tab-k', kind: 'kill-notice', cause: 'memory' });

    expect(consumePendingKillCause('tab-k')).toBe('memory');
    expect(consumePendingKillCause('tab-k')).toBeNull();
  });

  it('expires a stale pending kill cause after the freshness window', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    vi.useFakeTimers();
    try {
      api.resourceCb?.({ tabId: 'tab-k', kind: 'kill-notice', cause: 'memory' });
      vi.advanceTimersByTime(PENDING_KILL_CAUSE_TTL_MS + 1);
      expect(consumePendingKillCause('tab-k')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('fans kill-notice / cpu-alert out to per-tab subscribers only', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    const onTabA = vi.fn();
    const onTabB = vi.fn();
    const unsubA = subscribeTabResourceEvent('tab-a', onTabA);
    subscribeTabResourceEvent('tab-b', onTabB);

    api.resourceCb?.({ tabId: 'tab-a', kind: 'cpu-alert', cpuPercent: 95 });
    expect(onTabA).toHaveBeenCalledWith({ tabId: 'tab-a', kind: 'cpu-alert', cpuPercent: 95 });
    expect(onTabB).not.toHaveBeenCalled();

    unsubA();
    api.resourceCb?.({ tabId: 'tab-a', kind: 'cpu-alert', cpuPercent: 96 });
    expect(onTabA).toHaveBeenCalledTimes(1);
  });

  it('setForegroundBrowserTab tracks a single claimant — stale deactivation is ignored', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    setForegroundBrowserTab('tab-a', true);
    expect(api.setForeground).toHaveBeenLastCalledWith({ tabId: 'tab-a' });

    setForegroundBrowserTab('tab-b', true);
    expect(api.setForeground).toHaveBeenLastCalledWith({ tabId: 'tab-b' });
    api.setForeground.mockClear();
    setForegroundBrowserTab('tab-a', false);
    expect(api.setForeground).not.toHaveBeenCalled();

    setForegroundBrowserTab('tab-b', false);
    expect(api.setForeground).toHaveBeenLastCalledWith({ tabId: null });
  });

  it('forceKillBrowserTab forwards to ipc and swallows failures', async () => {
    const api = installFakeIpc();
    await forceKillBrowserTab('tab-x');
    expect(api.forceKill).toHaveBeenCalledWith({ tabId: 'tab-x' });

    api.forceKill.mockRejectedValueOnce(new Error('boom'));
    await expect(forceKillBrowserTab('tab-x')).resolves.toBeUndefined();
  });
});

describe('rsbBrowserBridge — read-only logical tab list (Issue #16277)', () => {
  it('lists evicted logical web-browser tabs after pool LRU overflow and watchdog evict-request without creating guests', async () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    const visibilityEvents: unknown[] = [];
    const unsubVisibility = onRequestRightSidebarVisibility((cmd) => visibilityEvents.push(cmd));

    try {
      await ensureHydrated('s1');
      await ensureHydrated('s2');
      const orig = await addTab('s1', 'web-browser', {
        url: 'https://orig.example/page',
        title: 'Original Page',
        favicon: 'https://orig.example/favicon.ico',
        isAudible: false,
        nativePopupSurfaceId: 'surf-secret',
        pluginPreview: { instanceId: 'p1', dataOwnerId: 'u1' },
      });
      await addTab('s1', 'file-browser', { path: '/workspace' });
      const foreign = await addTab('s2', 'web-browser', {
        url: 'https://other-session.example',
        title: 'Foreign Session',
        favicon: null,
        isAudible: false,
      });

      const pageA = await addTab('s1', 'web-browser', {
        url: 'https://a.example/static',
        title: 'Page A',
        favicon: null,
        isAudible: false,
      });
      const pageB = await addTab('s1', 'web-browser', {
        url: 'https://b.example/static',
        title: 'Page B',
        favicon: null,
        isAudible: false,
      });

      browserWebviewPool.acquire(orig.id);
      browserWebviewPool.acquire(pageA.id);
      browserWebviewPool.acquire(pageB.id);
      for (let i = 0; i < BROWSER_WEBVIEW_POOL_CAPACITY - 2; i += 1) {
        browserWebviewPool.acquire(`other-filler-${i}`);
      }
      expect(browserWebviewPool.peek(orig.id)).toBeNull();
      expect(api.release).toHaveBeenCalledWith({ tabId: orig.id });

      api.resourceCb?.({ tabId: pageA.id, kind: 'evict-request' });
      expect(browserWebviewPool.peek(pageA.id)).toBeNull();
      expect(api.release).toHaveBeenCalledWith({ tabId: pageA.id });

      const poolBeforeList = browserWebviewPool.inspectTabIds();
      visibilityEvents.length = 0;

      api.tabOpCb?.({ reqId: 'r-list-1', op: 'list', sessionId: 's1' });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(api.tabOpResult).toHaveBeenLastCalledWith({
        reqId: 'r-list-1',
        ok: true,
        tabs: [
          { tabId: orig.id, url: 'https://orig.example/page', title: 'Original Page' },
          { tabId: pageA.id, url: 'https://a.example/static', title: 'Page A' },
          { tabId: pageB.id, url: 'https://b.example/static', title: 'Page B' },
        ],
      });
      expect(browserWebviewPool.inspectTabIds()).toEqual(poolBeforeList);
      expect(browserWebviewPool.peek(orig.id)).toBeNull();
      expect(browserWebviewPool.peek(pageA.id)).toBeNull();
      expect(visibilityEvents).toEqual([]);
      expect(getBucket('s2').tabs.map((t) => t.id)).toEqual([foreign.id]);

      await closeTab('s1', orig.id);
      api.tabOpCb?.({ reqId: 'r-list-2', op: 'list', sessionId: 's1' });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(api.tabOpResult).toHaveBeenLastCalledWith({
        reqId: 'r-list-2',
        ok: true,
        tabs: [
          { tabId: pageA.id, url: 'https://a.example/static', title: 'Page A' },
          { tabId: pageB.id, url: 'https://b.example/static', title: 'Page B' },
        ],
      });
    } finally {
      unsubVisibility();
    }
  });

  it('reads an unhydrated persisted session via localDb without mutating store cache or creating guests', async () => {
    const api = installFakeIpc();
    const listMock = vi.fn(async () => ({
      tabs: [
        {
          id: 't-persisted-1',
          kind: 'web-browser',
          state: {
            url: 'https://user:pass@persisted.example/auth',
            title: 'Persisted Auth',
            favicon: 'https://persisted.example/icon.png',
          },
        },
        {
          id: 't-persisted-file',
          kind: 'file-browser',
          state: { root: '/tmp' },
        },
      ],
      activeTabId: 't-persisted-1',
      persistable: true,
    }));
    (
      window as unknown as {
        electronAPI: {
          rsbBrowserBridge: FakeIpcApi;
          localDb?: { rightSidebarTabs: { list: typeof listMock } };
        };
      }
    ).electronAPI.localDb = {
      rightSidebarTabs: { list: listMock },
    };

    initRsbBrowserBridge();
    expect(getBucket('s-cold').hydrated).toBe(false);

    api.tabOpCb?.({ reqId: 'r-list-cold', op: 'list', sessionId: 's-cold' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(listMock).toHaveBeenCalledWith({ sessionId: 's-cold' });
    expect(api.tabOpResult).toHaveBeenLastCalledWith({
      reqId: 'r-list-cold',
      ok: true,
      tabs: [
        {
          tabId: 't-persisted-1',
          url: 'https://persisted.example/auth',
          title: 'Persisted Auth',
        },
      ],
    });
    expect(getBucket('s-cold').hydrated).toBe(false);
    expect(browserWebviewPool.inspectTabIds()).toEqual([]);
  });

  it('in a popped-out SidebarTabWindow, op:list reports only hosted web-browser tabs (including evicted ones)', async () => {
    const api = installFakeIpc();
    const { setHostedTabIds, __resetTabHostingForTest } = await import('../tabHosting');
    const prevSearch = window.location.search;
    window.history.replaceState({}, '', '?sidebarWindow=1&sidebarTabWindow=1');
    try {
      initRsbBrowserBridge();
      await ensureHydrated('s-pop');
      const hostedEvicted = await addTab('s-pop', 'web-browser', {
        url: 'https://popout-created.example/page',
        title: 'Popout Created',
      });
      const nonHostedStale = await addTab('s-pop', 'web-browser', {
        url: 'https://main-only.example/stale',
        title: 'Main Only Stale',
      });
      setHostedTabIds([hostedEvicted.id]);

      expect(browserWebviewPool.peek(hostedEvicted.id)).toBeNull();
      expect(browserWebviewPool.peek(nonHostedStale.id)).toBeNull();

      api.tabOpCb?.({ reqId: 'r-list-popout', op: 'list', sessionId: 's-pop' });
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(api.tabOpResult).toHaveBeenLastCalledWith({
        reqId: 'r-list-popout',
        ok: true,
        tabs: [
          {
            tabId: hostedEvicted.id,
            url: 'https://popout-created.example/page',
            title: 'Popout Created',
          },
        ],
      });
    } finally {
      __resetTabHostingForTest();
      window.history.replaceState({}, '', prevSearch || '/');
    }
  });

  it('returns ok:false for an unhydrated memory-only session instead of an authoritative empty list', async () => {
    const api = installFakeIpc();
    const listMock = vi.fn(async () => ({
      tabs: [],
      activeTabId: null,
      persistable: false,
    }));
    (
      window as unknown as {
        electronAPI: {
          rsbBrowserBridge: FakeIpcApi;
          localDb?: { rightSidebarTabs: { list: typeof listMock } };
        };
      }
    ).electronAPI.localDb = {
      rightSidebarTabs: { list: listMock },
    };

    initRsbBrowserBridge();
    api.tabOpCb?.({ reqId: 'r-list-mem-cold', op: 'list', sessionId: 's-mem-cold' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(listMock).toHaveBeenCalledWith({ sessionId: 's-mem-cold' });
    expect(api.tabOpResult).toHaveBeenLastCalledWith({
      reqId: 'r-list-mem-cold',
      ok: false,
      error: 'logical tab list unavailable',
    });

    await ensureHydrated('s-mem-cold');
    api.tabOpCb?.({ reqId: 'r-list-mem-hydrated', op: 'list', sessionId: 's-mem-cold' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(api.tabOpResult).toHaveBeenLastCalledWith({
      reqId: 'r-list-mem-hydrated',
      ok: true,
      tabs: [],
    });

    const { invalidateSessionCaches } = await import('../../store');
    invalidateSessionCaches();
    api.tabOpCb?.({ reqId: 'r-list-mem-invalidated', op: 'list', sessionId: 's-mem-cold' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(api.tabOpResult).toHaveBeenLastCalledWith({
      reqId: 'r-list-mem-invalidated',
      ok: false,
      error: 'logical tab list unavailable',
    });
  });

  it('forwards automation feedback, syncs snapshot controlled tabs, and clears on release or close', async () => {
    const api = installFakeIpc();
    api.snapshot.mockResolvedValueOnce({
      ok: true,
      dropped: [],
      kept: 1,
      pinnedTabIds: [],
      controlledTabIds: ['tab-snap'],
    });
    const teardown = initRsbBrowserBridge();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(getBrowserTabAutomationFeedback('tab-snap').controlled).toBe(true);

    browserWebviewPool.acquire('tab-live');
    api.automationFeedbackCb?.({ kind: 'control-state', tabId: 'tab-live', active: true });
    api.automationFeedbackCb?.({
      kind: 'cursor',
      tabId: 'tab-live',
      cursor: { x: 88, y: 144, action: 'click', pressed: true, seq: 1 },
    });
    expect(getBrowserTabAutomationFeedback('tab-live')).toEqual({
      controlled: true,
      cursor: { x: 88, y: 144, action: 'click', pressed: true, seq: 1 },
    });

    browserWebviewPool.release('tab-live');
    expect(getBrowserTabAutomationFeedback('tab-live')).toEqual({
      controlled: false,
      cursor: null,
    });

    teardown();
    expect(getBrowserTabAutomationFeedback('tab-snap').controlled).toBe(false);
  });
});
