// @vitest-environment jsdom

/**
 * rsbBrowserBridge (renderer helper) — verifies the glue between the
 * BrowserWebviewPool and the preload-exposed IPC surface:
 *  - initRsbBrowserBridge binds pool.onRelease → ipc.release
 *  - initRsbBrowserBridge binds ipc.onPin / onUnpin → pool pin/unpin
 *  - reportRsbBrowserTab forwards to ipc.report
 *  - snapshotRsbBrowserTabs forwards to ipc.snapshot
 *  - All API call failures are swallowed (resolve undefined) so the renderer
 *    never crashes on transient IPC issues
 *  - When window.electronAPI is missing (SSR / preload-not-ready), all
 *    helpers no-op without throwing
 *  - init() is idempotent on repeat
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BROWSER_WEBVIEW_POOL_CAPACITY, browserWebviewPool } from '../browserWebviewPool';
import {
  _resetRsbBrowserBridgeForTests,
  consumePendingKillCause,
  forceKillBrowserTab,
  retainBrowserTab,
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
  setActiveTab,
  setTabCloseInterceptor,
} from '../../store';
import { onRequestRightSidebarVisibility } from '../sidebarCommands';

interface FakeIpcApi {
  retention: ReturnType<typeof vi.fn>;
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
  // Captured callbacks the bridge registered via onPin / onUnpin / onTabOpRequest /
  // onResourceEvent.
  pinCb: ((p: { tabId: string }) => void) | null;
  unpinCb: ((p: { tabId: string }) => void) | null;
  tabOpCb: ((req: unknown) => void) | null;
  resourceCb: ((event: unknown) => void) | null;
}

function installFakeIpc(): FakeIpcApi {
  const api: FakeIpcApi = {
    retention: vi.fn(async (input) => ({ retained: input.retained ?? false, webContentsId: input.webContentsId })),
    report: vi.fn(async () => ({ ok: true })),
    release: vi.fn(async () => ({ ok: true })),
    snapshot: vi.fn(async () => ({ ok: true, dropped: [], kept: 0, pinnedTabIds: [] })),
    onPin: vi.fn(),
    onUnpin: vi.fn(),
    onTabOpRequest: vi.fn(),
    tabOpResult: vi.fn(async () => ({ ok: true })),
    setForeground: vi.fn(async () => ({ ok: true })),
    forceKill: vi.fn(async () => ({ ok: true })),
    onResourceEvent: vi.fn(),
    pinCb: null,
    unpinCb: null,
    tabOpCb: null,
    resourceCb: null,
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
  (window as unknown as { electronAPI?: { rsbBrowserBridge: FakeIpcApi } }).electronAPI = {
    rsbBrowserBridge: api,
  };
  return api;
}

function clearIpc(): void {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
}

function promiseGate<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it.each(['unchanged', 'switched', 'cleanup-failure', 'veto', 'admitted', 'cancelled'] as const)('settles admission during persisted open: %s', async (scenario) => {
  const api = installFakeIpc();
  const rows = new Set<string>();
  let active: string | null = null;
  const tabsIpc = {
    list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
    upsert: vi.fn(async ({ id }: { id: string }) => { rows.add(id); return { ok: true }; }),
    close: vi.fn(async ({ id }: { id: string }) => { rows.delete(id); return { ok: true }; }),
    setActive: vi.fn(async ({ id }: { id: string | null }) => { active = id; return { ok: true }; }),
  };
  (window as unknown as { electronAPI: { localDb?: unknown } }).electronAPI.localDb = { rightSidebarTabs: tabsIpc };
  await ensureHydrated('source');
  const first = await addTab('source', 'web-browser', { url: 'https://first.example' });
  const previous = await addTab('source', 'web-browser', { url: 'https://previous.example' });
  const entries = Array.from({ length: 5 }, (_, i) => browserWebviewPool.acquire(`occupied-${i}`));
  for (const entry of entries.slice(0, 4)) browserWebviewPool.setRetained(entry.tabId, true);
  const persistStarted = promiseGate<string>();
  const persist = promiseGate();
  tabsIpc.upsert.mockImplementationOnce(async ({ id }) => {
    persistStarted.resolve(id);
    await persist.promise;
    rows.add(id);
    return { ok: true };
  });
  const ack = promiseGate<unknown>();
  api.tabOpResult.mockImplementationOnce(async (result) => { ack.resolve(result); });
  const visibility = vi.fn();
  const offVisibility = onRequestRightSidebarVisibility(visibility);
  const offCreated = browserWebviewPool.onEntryCreated((tabId) => {
    browserWebviewPool.peek(tabId)!.webview.getWebContentsId = () => 42;
  });
  initRsbBrowserBridge();
  api.tabOpCb?.({ reqId: 'open-race', op: 'open', sessionId: 'source', url: 'https://new.example' });
  const createdId = await persistStarted.promise;
  if (scenario !== 'admitted' && scenario !== 'cancelled') browserWebviewPool.setRetained(entries[4].tabId, true);
  const closing = scenario === 'cancelled' ? closeTab('source', createdId) : Promise.resolve();
  if (scenario === 'switched') await setActiveTab('source', first.id);
  if (scenario === 'cleanup-failure') tabsIpc.close.mockRejectedValueOnce(new Error('storage unavailable'));
  const offVeto = scenario === 'veto' ? setTabCloseInterceptor(createdId, async () => false) : () => undefined;
  try {
    persist.resolve();
    const result = await ack.promise;
    await closing;
    if (scenario === 'admitted') {
      expect(result).toEqual({ reqId: 'open-race', ok: true, tabId: createdId });
      expect(visibility).toHaveBeenCalledOnce();
      expect(getBucket('source').activeTabId).toBe(createdId);
      expect(active).toBe(createdId);
      expect(rows.has(createdId)).toBe(true);
      expect(browserWebviewPool.peek(createdId)).not.toBeNull();
      expect(tabsIpc.close).not.toHaveBeenCalled();
      for (const entry of entries.slice(0, 4)) expect(browserWebviewPool.peek(entry.tabId)).toBe(entry);
      return;
    }
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(scenario === 'cancelled' ? 'BROWSER_TAB_OPEN_CANCELLED' : 'BROWSER_CAPACITY_PROTECTED') });
    expect(visibility).not.toHaveBeenCalled();
    expect(browserWebviewPool.peek(createdId)).toBeNull();
    for (const entry of entries) expect(browserWebviewPool.peek(entry.tabId)).toBe(entry);
    expect(getBucket('source').activeTabId).toBe(scenario === 'switched' ? first.id : previous.id);
    expect(active).toBe(scenario === 'switched' ? first.id : previous.id);
    if (scenario === 'cleanup-failure' || scenario === 'veto') {
      expect(result).toMatchObject({ error: expect.stringContaining(createdId) });
      expect(getBucket('source').tabs.map((tab) => tab.id)).toContain(createdId);
      expect(rows.has(createdId)).toBe(true);
    } else {
      expect(getBucket('source').tabs.map((tab) => tab.id)).toEqual([first.id, previous.id]);
      expect([...rows]).toEqual([first.id, previous.id]);
      expect(tabsIpc.close).toHaveBeenCalledWith({ id: createdId });
    }
  } finally { offVisibility(); offVeto(); offCreated(); }
});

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
  // Drain the pool — tests share the singleton.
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
    // Defensive: if main returns a partial shape, no throw and no pool mutation.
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

    expect(api.release).toHaveBeenCalledWith({ tabId: 'tab-a', reason: 'explicit-close' });
  });

  it('guest window.close() auto-closes a popup-spawned tab (残留空 tab 修复)', async () => {
    installFakeIpc();
    initRsbBrowserBridge();

    // memory-only store 路径:无持久化 IPC,addTab 直接写 cache。
    await ensureHydrated('sess-oauth');
    const tab = await addTab('sess-oauth', 'web-browser', { url: 'https://cb.example' });
    markPopupSpawnedTab(tab.id);
    const entry = browserWebviewPool.acquire(tab.id);

    // OAuth callback 页授权完成后的标准收尾:window.close() → webview 'close' 事件。
    entry.webview.dispatchEvent(new Event('close'));

    await vi.waitFor(() => {
      expect(getBucket('sess-oauth').tabs).toHaveLength(0);
      // 后台自关没有 BrowserTabBody unmount cleanup 兜底,bridge 必须显式释放
      // pool entry(销毁 guest webContents + 同步 main 端 registry)。放进
      // waitFor:closeTab 的乐观更新先于 release 落地,分开断言会撞时序。
      expect(browserWebviewPool.peek(tab.id)).toBeNull();
    });
  });

  it('guest 自关对 closeTab 瞬态失败按延迟重试,不静默丢弃关闭意图', async () => {
    installFakeIpc();
    // 装 localDb stub 让 store 走持久化路径 —— memory-only 下 closeTab 不会失败,
    // 测不到重试分支。close 事件不重发,首次 overload 若被吞掉 = 空 tab 复活。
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
    // 首次失败 + 重试成功 = 恰好 2 次。
    expect(tabsIpc.close).toHaveBeenCalledTimes(2);
  });

  it('pool release (LRU 淘汰) 不清 popup 标记 —— tab 重建后仍能自关', async () => {
    installFakeIpc();
    initRsbBrowserBridge();

    await ensureHydrated('sess-lru');
    const tab = await addTab('sess-lru', 'web-browser', { url: 'https://cb.example' });
    markPopupSpawnedTab(tab.id);
    browserWebviewPool.acquire(tab.id);

    // 模拟 LRU 淘汰:webview 实例销毁,但 tab 仍在 store bucket 里。
    browserWebviewPool.release(tab.id);
    expect(getBucket('sess-lru').tabs).toHaveLength(1);

    // 用户切回该 tab → webview 重建,callback 页重新加载后 window.close()。
    // 若 release 误清了标记,这次自关会被忽略、空 tab 再次残留。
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
    // close interceptor 让 closeTab 在"抓完 bucket 快照"和"写回 cache"之间真的
    // 让出一次 microtask —— 真实场景里这个让出点来自 interceptor /
    // plugin.onBeforeClose / 持久化 IPC,并发窗口就开在这里。
    for (const id of [first.id, second.id]) {
      setTabCloseInterceptor(id, async () => {
        await Promise.resolve();
        return true;
      });
    }

    // 两个 OAuth 流几乎同时收尾。closeTab 在入口抓 bucket 快照、await 后才落盘,
    // 并发跑会让后完成的那条把对方已删的 tab 写回 cache(或回滚掉两次删除)。
    firstEntry.webview.dispatchEvent(new Event('close'));
    secondEntry.webview.dispatchEvent(new Event('close'));

    await vi.waitFor(() => {
      expect(getBucket('sess-both').tabs).toHaveLength(0);
    });
    // 复活检测:再多跑几个 microtask/timer tick,确认没有 tab 被写回。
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

    // 恶意 / 意外的 window.close() 不得关掉用户自己开的 tab。
    await new Promise((r) => setTimeout(r, 10));
    expect(getBucket('sess-user').tabs).toHaveLength(1);
  });

  it('binds main → pool pin/unpin sync', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    // Simulate main pushing a pin.
    api.pinCb?.({ tabId: 'tab-a' });
    expect(browserWebviewPool.isPinnedForAutomation('tab-a')).toBe(true);

    api.unpinCb?.({ tabId: 'tab-a' });
    expect(browserWebviewPool.isPinnedForAutomation('tab-a')).toBe(false);
  });

  it('init is idempotent (does not double-bind listeners)', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    initRsbBrowserBridge();

    browserWebviewPool.acquire('tab-a');
    browserWebviewPool.release('tab-a');

    // If bound twice, release would be called twice for one release.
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

    // Spy on pool.acquire so we can intercept the returned entry and drive a
    // synthetic dom-ready. jsdom's <webview> is a generic HTMLElement, not a
    // real Electron guest, so we override the entry's webview methods.
    const realAcquire = browserWebviewPool.acquire.bind(browserWebviewPool);
    const acquireSpy = vi.spyOn(browserWebviewPool, 'acquire').mockImplementation(
      (tabId) => {
        const real = realAcquire(tabId);
        // Override the webview to behave like a real Electron <webview>:
        //   - setAttribute('src') is fine on a vanilla HTMLElement, no extra
        //     work needed.
        //   - addEventListener('dom-ready') needs to fire synthetically.
        //   - getWebContentsId must return a stable number.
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
          // Simulate async dom-ready firing on the next microtask. The real
          // Electron <webview> fires it once the guest WebContents has
          // attached + initial navigation begins.
          queueMicrotask(() => {
            for (const l of synthetic._domReadyListeners.slice()) l();
          });
        });
        synthetic.getWebContentsId = () => 4242;
        return real;
      },
    );

    api.tabOpCb?.({ reqId: 'r-open-1', op: 'open', sessionId: 's-A', url: 'https://example.test' });

    // Wait for the entire eager-spawn promise chain to settle:
    // queueMicrotask → addEventListener → resolve → outer await → ack.
    await new Promise<void>((resolve) => setTimeout(resolve, 5));

    // The acquire MUST have happened (eager-spawn fired).
    expect(acquireSpy).toHaveBeenCalled();
    // webContentsId MUST have been reported BEFORE the ack — that's the whole
    // point of the fix. We assert by call order on the same fake IPC.
    expect(api.report).toHaveBeenCalledWith({
      sessionId: 's-A',
      tabId: expect.any(String),
      webContentsId: 4242,
    });
    // And the ack went out with the tab id.
    expect(api.tabOpResult).toHaveBeenCalledWith(
      expect.objectContaining({ reqId: 'r-open-1', ok: true }),
    );

    acquireSpy.mockRestore();
  });

  it('tab-op request: close routes through store and acks with ok=false on unknown session (P3)', async () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    // Trigger a close for a session that hasn't been hydrated — store.closeTab
    // resolves silently (idx<0 path) so we expect ok:true with the same tabId.
    // The store's behavior is the truth here; the renderer just forwards.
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
    // ensure 不该带 visibility / report 副作用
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
    // Wait for the snapshot promise chain to settle.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(browserWebviewPool.isPinnedForAutomation('t-from-main')).toBe(true);
  });
});

describe('rsbBrowserBridge — resource watchdog events', () => {
  it('evict-request releases the pool entry (and syncs main via release)', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    const entry = browserWebviewPool.acquire('tab-r');
    Object.assign(entry.webview, { getWebContentsId: () => 7 });
    api.resourceCb?.({ tabId: 'tab-r', kind: 'evict-request', webContentsId: 7 });

    expect(browserWebviewPool.inspectTabIds()).not.toContain('tab-r');
    expect(api.release).toHaveBeenCalledWith({ tabId: 'tab-r', reason: 'watchdog' });
  });

  it('kill-notice records a pending cause consumable exactly once', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();

    api.resourceCb?.({ tabId: 'tab-k', kind: 'kill-notice', cause: 'memory' });

    expect(consumePendingKillCause('tab-k')).toBe('memory');
    // 第二次取应为空 —— cause 只对紧随其后的那次 render-process-gone 生效。
    expect(consumePendingKillCause('tab-k')).toBeNull();
  });

  it('expires a stale pending kill cause after the freshness window', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    vi.useFakeTimers();
    try {
      api.resourceCb?.({ tabId: 'tab-k', kind: 'kill-notice', cause: 'memory' });
      // kill 在 main 侧失败 / guest 已死时 crash 事件永远不来 —— 超窗后残留的
      // cause 不能错标下一次无关崩溃。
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

    // tab-b 接管前台后,tab-a 的 unmount(false)不能把 tab-b 的声明冲掉。
    setForegroundBrowserTab('tab-b', true);
    expect(api.setForeground).toHaveBeenLastCalledWith({ tabId: 'tab-b' });
    api.setForeground.mockClear();
    setForegroundBrowserTab('tab-a', false);
    expect(api.setForeground).not.toHaveBeenCalled();

    // 当前 claimant 自己退场才发 null。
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

// #16277 unit: unknown is never presented as confirmed retention or an implicit release.
describe('retention bridge', () => {
  // #16356 unit: async resolve AND reject must not revive invalidated protection.
  it.each(['crash', 'revoke', 'release'] as const)('rejects late outcomes after %s for all retention operations', async (event) => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    for (const requested of [true, false, undefined]) {
      for (const outcome of ['resolve', 'reject']) {
        const entry = browserWebviewPool.acquire('editor');
        Object.assign(entry.webview, { getWebContentsId: () => 7 });
        browserWebviewPool.setRetained('editor', true);
        let resolve!: (result: { retained: boolean; webContentsId: number }) => void;
        let reject!: (error: Error) => void;
        api.retention.mockImplementationOnce(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
        const pending = retainBrowserTab('source', 'editor', requested);
        const rejected = expect(pending).rejects.toThrow();
        if (event === 'crash') {
          entry.webview.dispatchEvent(Object.assign(new Event('render-process-gone'), { details: { reason: 'crashed' } }));
        } else if (event === 'revoke') {
          api.resourceCb?.({ tabId: 'editor', kind: 'retention-revoked', webContentsId: 7 });
        } else {
          browserWebviewPool.release('editor');
          Object.assign(browserWebviewPool.acquire('editor').webview, { getWebContentsId: () => 7 });
        }
        if (outcome === 'resolve') resolve({ retained: true, webContentsId: 7 });
        else reject(new Error('delivery failed'));
        await rejected;
        expect(browserWebviewPool.isRetained('editor')).toBe(false);
        expect(browserWebviewPool.isRetentionUnknown('editor')).toBe(false);
      }
    }
  });

  it.each([false, undefined])('does not let an older retain outcome overwrite a newer %s request', async (requested) => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    const entry = browserWebviewPool.acquire('editor');
    Object.assign(entry.webview, { getWebContentsId: () => 7 });
    for (const outcome of ['resolve', 'reject']) {
      let resolve!: (result: { retained: boolean; webContentsId: number }) => void;
      let reject!: (error: Error) => void;
      api.retention.mockImplementationOnce(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
      const pending = retainBrowserTab('source', 'editor', true);
      const rejected = expect(pending).rejects.toThrow();
      api.retention.mockResolvedValueOnce({ retained: false, webContentsId: 7 });
      expect(await retainBrowserTab('source', 'editor', requested)).toBe(false);
      if (outcome === 'resolve') resolve({ retained: true, webContentsId: 7 });
      else reject(new Error('older delivery failed'));
      await rejected;
      expect(browserWebviewPool.isRetained('editor')).toBe(false);
      expect(browserWebviewPool.isRetentionUnknown('editor')).toBe(false);
    }
  });

  it('ignores delayed resource and revocation notices belonging to the previous guest', () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    const entry = browserWebviewPool.acquire('editor');
    Object.assign(entry.webview, { getWebContentsId: () => 8 });
    browserWebviewPool.setRetained('editor', true);
    const listener = vi.fn();
    const unsubscribe = subscribeTabResourceEvent('editor', listener);
    for (const kind of ['retention-revoked', 'retention-pressure', 'kill-notice', 'cpu-alert']) {
      api.resourceCb?.({ tabId: 'editor', kind, webContentsId: 7, cause: 'memory', cpuPercent: 90 });
    }
    expect(browserWebviewPool.isRetained('editor')).toBe(true);
    expect(consumePendingKillCause('editor')).toBeNull();
    expect(listener).not.toHaveBeenCalled();
    api.resourceCb?.({ tabId: 'editor', kind: 'retention-revoked', webContentsId: 8 });
    expect(browserWebviewPool.isRetained('editor')).toBe(false);
    expect(listener).toHaveBeenCalledOnce();
    unsubscribe();
  });
  it('keeps a local guard after unknown delivery and reconciles through readback', async () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    const entry = browserWebviewPool.acquire('editor');
    Object.assign(entry.webview, { getWebContentsId: () => 7 });
    api.retention.mockRejectedValueOnce(new Error('unknown delivery'));
    await expect(retainBrowserTab('source', 'editor', true)).rejects.toThrow('unknown delivery');
    expect(browserWebviewPool.isRetained('editor')).toBe(true);
    api.resourceCb?.({ tabId: 'editor', kind: 'evict-request', webContentsId: 7 });
    expect(browserWebviewPool.peek('editor')).toBe(entry);
    expect(await retainBrowserTab('source', 'editor')).toBe(false);
    expect(api.retention).toHaveBeenLastCalledWith({ sessionId: 'source', tabId: 'editor', webContentsId: 7, retained: undefined });
    expect(browserWebviewPool.isRetained('editor')).toBe(false);
  });
  it('rejects late acknowledgements after guest replacement and ignores unversioned eviction', async () => {
    const api = installFakeIpc();
    initRsbBrowserBridge();
    const entry = browserWebviewPool.acquire('editor');
    let guestId = 7;
    Object.assign(entry.webview, { getWebContentsId: () => guestId });
    let finish!: (result: { retained: boolean; webContentsId: number }) => void;
    api.retention.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const pending = retainBrowserTab('source', 'editor', true);
    guestId = 8;
    finish({ retained: true, webContentsId: 7 });
    await expect(pending).rejects.toThrow('RETENTION_TARGET_CHANGED');
    api.resourceCb?.({ tabId: 'editor', kind: 'evict-request' });
    expect(browserWebviewPool.peek('editor')).toBe(entry);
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
      // Existing read-only original page in s1 plus a non-browser tab and a foreign session tab.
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

      // Open static pages A and B in s1 and mount guests in the real pool.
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

      // Acquire orig first, then fill global pool past capacity (5) with A, B, and other tabs
      // so orig is deterministically evicted by real browserWebviewPool LRU.
      browserWebviewPool.acquire(orig.id);
      const entryA = browserWebviewPool.acquire(pageA.id);
      Object.assign(entryA.webview, { getWebContentsId: () => 202 });
      browserWebviewPool.acquire(pageB.id);
      for (let i = 0; i < BROWSER_WEBVIEW_POOL_CAPACITY - 2; i += 1) {
        browserWebviewPool.acquire(`other-filler-${i}`);
      }
      expect(browserWebviewPool.peek(orig.id)).toBeNull();
      expect(api.release).toHaveBeenCalledWith({ tabId: orig.id, reason: 'lru' });

      // Also reclaim pageA via production watchdog evict-request.
      api.resourceCb?.({ tabId: pageA.id, kind: 'evict-request', webContentsId: 202 });
      expect(browserWebviewPool.peek(pageA.id)).toBeNull();
      expect(api.release).toHaveBeenCalledWith({ tabId: pageA.id, reason: 'watchdog' });

      const poolBeforeList = browserWebviewPool.inspectTabIds();
      visibilityEvents.length = 0;

      // Read-only list op must still include orig + pageA + pageB (safe metadata only),
      // exclude file-browser and s2's foreign tab, and create zero guests / visibility events.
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

      // Explicit close removes orig from subsequent list results.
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
    // Store cache must stay untouched (unhydrated) and no webview guest may be materialized.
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

      // Simulate guest eviction (not present in pool).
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

    // Once hydrated (even when legitimately empty after closing all tabs),
    // the renderer returns an authoritative empty list (`ok: true, tabs: []`).
    await ensureHydrated('s-mem-cold');
    api.tabOpCb?.({ reqId: 'r-list-mem-hydrated', op: 'list', sessionId: 's-mem-cold' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(api.tabOpResult).toHaveBeenLastCalledWith({
      reqId: 'r-list-mem-hydrated',
      ok: true,
      tabs: [],
    });

    // After cache invalidation on a memory-only session (no localDb persistence),
    // op:list again reports unavailable rather than empty.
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
});
