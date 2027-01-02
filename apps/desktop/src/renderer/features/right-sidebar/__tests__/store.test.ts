// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetTabKindRegistry, registerTabKind } from '../registry';
import {
  _resetPopupTabsForTests,
  isPopupSpawnedTab,
  markPopupSpawnedTab,
} from '../lib/popupTabs';
import { consumeBrowserTabNavigation, queueBrowserTabNavigation, settleBrowserTabNavigation } from '../lib/browserTabNavigation';
import { browserWebviewPool } from '../lib/browserWebviewPool';
import type { TabKindPlugin } from '../types';

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: (sid: string) => (sid.startsWith('remote-') ? 'dev-1' : undefined),
}));

let store: typeof import('../store');

type IpcStub = {
  list: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  reorder: ReturnType<typeof vi.fn>;
};

function makeIpcStub(): IpcStub {
  return {
    list: vi.fn().mockResolvedValue({ tabs: [], activeTabId: null }),
    upsert: vi.fn().mockResolvedValue({ ok: true }),
    close: vi.fn().mockResolvedValue({ ok: true }),
    setActive: vi.fn().mockResolvedValue({ ok: true }),
    reorder: vi.fn().mockResolvedValue({ ok: true }),
  };
}

function installIpc(stub: IpcStub): void {
  (window as unknown as {
    electronAPI: { localDb: { rightSidebarTabs: IpcStub }; platform: string };
  }).electronAPI = {
    localDb: { rightSidebarTabs: stub },
    platform: 'darwin',
  };
}

function registerVetoPlugin(
  onBeforeClose = vi.fn(async () => false),
): ReturnType<typeof vi.fn> {
  registerTabKind({
    kind: 'orca-workers',
    menu: {
      kind: 'orca-workers',
      labelKey: 'rightSidebar.tabs.kinds.collaboration',
      icon: (() => null) as never,
      order: 18,
      enabled: true,
      singleton: true,
    },
    TabPillTitle: () => null,
    TabBody: () => null,
    defaultState: () => ({}),
    onBeforeClose,
  } as TabKindPlugin);
  return onBeforeClose;
}

describe('RSB store', () => {
  let ipc: IpcStub;

  beforeEach(async () => {
    store = await import('../store');
    store._resetStore();
    _resetTabKindRegistry();
    ipc = makeIpcStub();
    installIpc(ipc);
    _resetPopupTabsForTests();
  });

  afterEach(() => {
    store._resetStore();
    _resetTabKindRegistry();
    _resetPopupTabsForTests();
    vi.restoreAllMocks();
  });

  describe('getBucket', () => {
    it('returns empty bucket for null / undefined sessionId', () => {
      expect(store.getBucket(null)).toEqual({ hydrated: false, tabs: [], activeTabId: null });
      expect(store.getBucket(undefined)).toEqual({ hydrated: false, tabs: [], activeTabId: null });
    });

    it('returns empty bucket for unknown session before hydrate', () => {
      const bucket = store.getBucket('session-unknown');
      expect(bucket.hydrated).toBe(false);
      expect(bucket.tabs).toEqual([]);
    });

    it('returns the same reference across calls for cache misses', () => {
      const a = store.getBucket(null);
      const b = store.getBucket(undefined);
      const c = store.getBucket('session-unknown');
      const d = store.getBucket('another-unknown');
      expect(a).toBe(b);
      expect(b).toBe(c);
      expect(c).toBe(d);
    });
  });

  describe('ensureHydrated', () => {
    it('calls IPC list once and caches hydrated bucket', async () => {
      ipc.list.mockResolvedValueOnce({
        tabs: [{ id: 't1', kind: 'file-browser', position: 0, state: { selectedFilePath: 'a.md' } }],
        activeTabId: 't1',
      });
      await store.ensureHydrated('s1');
      expect(ipc.list).toHaveBeenCalledTimes(1);
      const bucket = store.getBucket('s1');
      expect(bucket.hydrated).toBe(true);
      expect(bucket.tabs).toHaveLength(1);
      expect(bucket.activeTabId).toBe('t1');
    });

    it('skips IPC on second call (cache hit)', async () => {
      await store.ensureHydrated('s1');
      await store.ensureHydrated('s1');
      expect(ipc.list).toHaveBeenCalledTimes(1);
    });

    it('dedupes concurrent calls into a single IPC', async () => {
      let resolveList!: (v: { tabs: unknown[]; activeTabId: null }) => void;
      ipc.list.mockReturnValueOnce(
        new Promise((r) => {
          resolveList = r as never;
        }),
      );
      const p1 = store.ensureHydrated('s1');
      const p2 = store.ensureHydrated('s1');
      const p3 = store.ensureHydrated('s1');
      resolveList({ tabs: [], activeTabId: null });
      await Promise.all([p1, p2, p3]);
      expect(ipc.list).toHaveBeenCalledTimes(1);
    });

    it('falls back to empty hydrated bucket when electronAPI is missing (SSR / preload)', async () => {
      delete (window as unknown as { electronAPI?: unknown }).electronAPI;
      await store.ensureHydrated('s1');
      expect(store.getBucket('s1').hydrated).toBe(true);
      expect(store.getBucket('s1').tabs).toEqual([]);
    });

    it('marks unknown local-DB sessions as memory-only', async () => {
      ipc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null, persistable: false });
      await store.ensureHydrated('ghost-s1');
      const tab = await store.addTab('ghost-s1', 'web-browser', { url: 'https://example.com' });
      await store.patchTabState('ghost-s1', tab.id, (current) => ({
        ...(current as object),
        title: 'Example',
      }));

      expect(ipc.list).toHaveBeenCalledOnce();
      expect(ipc.upsert).not.toHaveBeenCalled();
      expect(ipc.setActive).not.toHaveBeenCalled();
      expect(store.getBucket('ghost-s1').tabs).toHaveLength(1);
      expect((store.getBucket('ghost-s1').tabs[0].state as { title: string }).title).toBe('Example');
    });

    it('exports and restores a memory-only bucket across host cache invalidation', async () => {
      ipc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null, persistable: false });
      await store.ensureHydrated('handoff-s1');
      const tab = await store.addTab('handoff-s1', 'web-browser', { url: 'https://example.com' });

      const snapshot = store.getTabSnapshot('handoff-s1');
      expect(snapshot).toEqual({
        sessionId: 'handoff-s1',
        tabs: [{ id: tab.id, kind: 'web-browser', state: { url: 'https://example.com' } }],
        activeTabId: tab.id,
        persistable: false,
      });

      store.invalidateSessionCaches();
      store.importTabSnapshot(snapshot!);
      store.invalidateSessionCaches();
      await store.ensureHydrated('handoff-s1');

      expect(ipc.list).toHaveBeenCalledOnce();
      expect(store.getBucket('handoff-s1')).toEqual({
        hydrated: true,
        tabs: [{ id: tab.id, kind: 'web-browser', state: { url: 'https://example.com' } }],
        activeTabId: tab.id,
      });
    });

    it('restores a pending handoff synchronously during the target host transition', async () => {
      ipc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null, persistable: false });
      await store.ensureHydrated('handoff-transition');
      const tab = await store.addTab('handoff-transition', 'web-browser', {
        url: 'https://example.com',
      });
      const snapshot = store.getTabSnapshot('handoff-transition');

      store.invalidateSessionCaches();
      store.importTabSnapshot(snapshot!);
      store.resetCachesForHostTransition();

      expect(store.getBucket('handoff-transition')).toEqual({
        hydrated: true,
        tabs: [{ id: tab.id, kind: 'web-browser', state: { url: 'https://example.com' } }],
        activeTabId: tab.id,
      });
    });

    it('does not let a late empty hydrate overwrite a received handoff', async () => {
      let resolveList!: (value: {
        tabs: never[];
        activeTabId: null;
        persistable: false;
      }) => void;
      ipc.list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveList = resolve;
          }),
      );
      const hydration = store.ensureHydrated('handoff-race');
      const snapshot = {
        sessionId: 'handoff-race',
        tabs: [{ id: 'tab-a', kind: 'web-browser', state: { url: 'about:blank' } }],
        activeTabId: 'tab-a',
        persistable: false as const,
      };

      store.importTabSnapshot(snapshot);
      resolveList({ tabs: [], activeTabId: null, persistable: false });
      await hydration;

      expect(store.getBucket('handoff-race')).toEqual({
        hydrated: true,
        tabs: snapshot.tabs,
        activeTabId: 'tab-a',
      });
    });

    it('can rehydrate after a host transition invalidates an in-flight hydrate', async () => {
      let resolveInitial!: (value: {
        tabs: never[];
        activeTabId: null;
      }) => void;
      ipc.list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInitial = resolve;
          }),
      );

      const initialHydration = store.ensureHydrated('host-transition-race');
      await vi.waitFor(() => expect(ipc.list).toHaveBeenCalledOnce());

      store.resetCachesForHostTransition();
      resolveInitial({ tabs: [], activeTabId: null });
      await initialHydration;
      expect(store.getBucket('host-transition-race').hydrated).toBe(false);

      ipc.list.mockResolvedValueOnce({
        tabs: [{ id: 'tab-after-transition', kind: 'web-browser', state: { url: 'about:blank' } }],
        activeTabId: 'tab-after-transition',
      });
      await store.ensureHydrated('host-transition-race');

      expect(store.getBucket('host-transition-race')).toEqual({
        hydrated: true,
        tabs: [{ id: 'tab-after-transition', kind: 'web-browser', state: { url: 'about:blank' } }],
        activeTabId: 'tab-after-transition',
      });
      expect(ipc.list).toHaveBeenCalledTimes(2);
    });

    it('clears the persisted audio indicator when rehydrating a browser tab', async () => {
      ipc.list.mockResolvedValueOnce({
        tabs: [{ id: 'tab-audio', kind: 'web-browser', state: { url: 'https://example.com/', isAudible: true } }],
        activeTabId: 'tab-audio',
      });
      await store.ensureHydrated('reopened-audio');
      expect(store.getBucket('reopened-audio').tabs[0].state).toMatchObject({ isAudible: false });
    });

    it('discards requests from the old host before rehydrating the newer preview address', async () => {
      const sessionId = 'host-transition-preview';
      const tab = await store.addTab(sessionId, 'web-browser', { url: 'http://localhost/old' });
      queueBrowserTabNavigation(tab.id, 'http://localhost/old');
      const deferred = queueBrowserTabNavigation('other-tab', 'http://localhost/deferred', { deferred: true });
      store.resetCachesForHostTransition();

      ipc.list.mockResolvedValueOnce({
        tabs: [{ id: tab.id, kind: tab.kind, state: { url: 'http://localhost/new' } }],
        activeTabId: tab.id,
      });
      await store.ensureHydrated(sessionId);

      settleBrowserTabNavigation('other-tab', deferred, true);
      expect(consumeBrowserTabNavigation(tab.id)).toBeUndefined();
      expect(consumeBrowserTabNavigation('other-tab')).toBeUndefined();
      expect(store.getBucket(sessionId).tabs[0].state).toEqual({ url: 'http://localhost/new' });
    });

    it('does not export a persistable local-DB bucket as a renderer handoff', async () => {
      await store.ensureHydrated('persisted-s1');
      expect(store.getTabSnapshot('persisted-s1')).toBeNull();
    });

    it('sanitizes non-persistable favicons when hydrating web-browser tabs', async () => {
      ipc.list.mockResolvedValueOnce({
        tabs: [
          {
            id: 't1',
            kind: 'web-browser',
            position: 0,
            state: { url: 'https://a.com', title: 'A', favicon: 'blob:https://a.com/favicon' },
          },
          {
            id: 't2',
            kind: 'web-browser',
            position: 1,
            state: { url: 'https://b.com', title: 'B', favicon: 'data:image/png;base64,eA==' },
          },
          { id: 't3', kind: 'file-browser', position: 2, state: { selectedFilePath: 'x.md' } },
        ],
        activeTabId: 't1',
      });
      await store.ensureHydrated('s1');
      const tabs = store.getBucket('s1').tabs;
      expect((tabs[0].state as { favicon: string | null }).favicon).toBeNull();
      expect((tabs[1].state as { favicon: string | null }).favicon).toBe('data:image/png;base64,eA==');
      expect(tabs[2].state).toEqual({ selectedFilePath: 'x.md' });
    });

    it('lets title patches succeed after hydrating a poisoned web-browser tab', async () => {
      ipc.list.mockResolvedValueOnce({
        tabs: [
          {
            id: 't1',
            kind: 'web-browser',
            position: 0,
            state: {
              url: 'https://a.com',
              title: 'A',
              favicon: `data:image/png;base64,${'x'.repeat(20 * 1024)}`,
            },
          },
        ],
        activeTabId: 't1',
      });
      await store.ensureHydrated('s1');
      ipc.upsert.mockClear();
      const tab = store.getBucket('s1').tabs[0];
      await store.patchTabState('s1', tab.id, (current) => ({
        ...(current as object),
        title: 'A2',
      }));
      expect((store.getBucket('s1').tabs[0].state as { title: string }).title).toBe('A2');
      expect(ipc.upsert).toHaveBeenCalledOnce();
    });

    it('keeps the tab count limit for memory-only sessions', async () => {
      ipc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null, persistable: false });
      await store.ensureHydrated('ghost-s1');
      for (let i = 0; i < 20; i++) {
        await store.addTab('ghost-s1', 'web-browser', { url: `https://example.com/${i}` });
      }

      const rejection = store.addTab(
        'ghost-s1',
        'web-browser',
        { url: 'https://example.com/overflow' },
      );
      await expect(rejection).rejects.toMatchObject({ code: 'RIGHT_SIDEBAR_TOO_MANY_TABS' });
      await expect(rejection).rejects.toThrow(/limit reached/);
      expect(store.getBucket('ghost-s1').tabs).toHaveLength(20);
      expect(ipc.upsert).not.toHaveBeenCalled();
    });

    it('keeps the state-size limit for memory-only addTab', async () => {
      ipc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null, persistable: false });
      await store.ensureHydrated('ghost-s1');

      await expect(
        store.addTab('ghost-s1', 'web-browser', { favicon: `data:image/png;base64,${'x'.repeat(20 * 1024)}` }),
      ).rejects.toThrow(/tab state JSON too large/);
      expect(store.getBucket('ghost-s1').tabs).toHaveLength(0);
      expect(ipc.upsert).not.toHaveBeenCalled();
    });

    it('keeps the state-size limit for memory-only patchTabState', async () => {
      ipc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null, persistable: false });
      await store.ensureHydrated('ghost-s1');
      const tab = await store.addTab('ghost-s1', 'web-browser', { title: 'small' });

      await expect(
        store.patchTabState('ghost-s1', tab.id, () => ({
          favicon: `data:image/png;base64,${'x'.repeat(20 * 1024)}`,
        })),
      ).rejects.toThrow(/tab state JSON too large/);
      expect((store.getBucket('ghost-s1').tabs[0].state as { title: string }).title).toBe('small');
      expect(ipc.upsert).not.toHaveBeenCalled();
    });
  });

  describe('addTab', () => {
    it('optimistically inserts new tab + sets it active', async () => {
      const tab = await store.addTab('s1', 'file-browser', { selectedFilePath: null });
      expect(tab.kind).toBe('file-browser');
      const bucket = store.getBucket('s1');
      expect(bucket.tabs).toHaveLength(1);
      expect(bucket.activeTabId).toBe(tab.id);
      expect(ipc.upsert).toHaveBeenCalledOnce();
      expect(ipc.setActive).toHaveBeenCalledOnce();
    });

    it('rolls back cache when IPC upsert fails', async () => {
      ipc.upsert.mockRejectedValueOnce(new Error('boom'));
      const prevActiveId = store.getBucket('s1').activeTabId;
      await expect(store.addTab('s1', 'file-browser', null)).rejects.toThrow('boom');
      expect(store.getBucket('s1').tabs).toEqual([]);
      expect(store.getBucket('s1').activeTabId).toBe(prevActiveId);
    });

    it('rejects oversized persisted state before optimistic insertion', async () => {
      const before = store.getBucket('s1');
      const listener = vi.fn();
      const onOptimisticAdd = vi.fn();
      const unsubscribe = store.subscribe(listener);

      const rejection = store.addTab(
        's1',
        'web-browser',
        { favicon: `data:image/png;base64,${'x'.repeat(20 * 1024)}` },
        { onOptimisticAdd },
      );
      await expect(rejection).rejects.toMatchObject({
        code: 'RIGHT_SIDEBAR_STATE_TOO_LARGE',
      });
      await expect(rejection).rejects.toThrow(/tab state JSON too large/);

      expect(store.getBucket('s1')).toBe(before);
      expect(listener).not.toHaveBeenCalled();
      expect(onOptimisticAdd).not.toHaveBeenCalled();
      expect(ipc.upsert).not.toHaveBeenCalled();
      expect(ipc.setActive).not.toHaveBeenCalled();
      unsubscribe();
    });

    it.each([
      ['cyclic state', () => {
        const state: Record<string, unknown> = {};
        state.self = state;
        return state;
      }],
      ['BigInt state', () => ({ value: BigInt(1) })],
      ['top-level function state', () => () => undefined],
    ])('rejects non-JSON-serializable %s before optimistic insertion', async (_name, makeState) => {
      const before = store.getBucket('s1');
      const listener = vi.fn();
      const unsubscribe = store.subscribe(listener);

      const rejection = store.addTab('s1', 'web-browser', makeState());
      await expect(rejection).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      await expect(rejection).rejects.toThrow(/tab state must be JSON-serializable/);

      expect(store.getBucket('s1')).toBe(before);
      expect(listener).not.toHaveBeenCalled();
      expect(ipc.upsert).not.toHaveBeenCalled();
      expect(ipc.setActive).not.toHaveBeenCalled();
      unsubscribe();
    });

    it('falls back to memory-only when the first persist hits a missing session FK', async () => {
      ipc.upsert.mockRejectedValueOnce(new Error('SQLITE_CONSTRAINT_FOREIGNKEY: FOREIGN KEY constraint failed'));
      const tab = await store.addTab('ghost-race', 'web-browser', { url: 'https://example.com' });
      await store.patchTabState('ghost-race', tab.id, (current) => ({
        ...(current as object),
        title: 'Example',
      }));

      expect(store.getBucket('ghost-race').tabs).toHaveLength(1);
      expect(store.getBucket('ghost-race').activeTabId).toBe(tab.id);
      expect(ipc.upsert).toHaveBeenCalledTimes(1);
    });

    it('keeps tabs in different sessions isolated', async () => {
      const a = await store.addTab('s1', 'file-browser', null);
      const b = await store.addTab('s2', 'web-browser', null);
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual([a.id]);
      expect(store.getBucket('s2').tabs.map((t) => t.id)).toEqual([b.id]);
    });

    it('onOptimisticAdd fires synchronously with the optimistic insert, before IPC settles', async () => {
      let releaseUpsert: (() => void) | null = null;
      ipc.upsert.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseUpsert = () => resolve({ ok: true });
          }),
      );
      const seen: string[] = [];
      const pending = store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: (tabId) => seen.push(tabId),
      });
      expect(seen).toHaveLength(1);
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual(seen);
      releaseUpsert!();
      const tab = await pending;
      expect(tab.id).toBe(seen[0]);
    });

    it('closeTab 等待进行中的创建落地,不会用 NOT_FOUND 把关闭回滚掉', async () => {
      let releaseUpsert: (() => void) | null = null;
      ipc.upsert.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseUpsert = () => resolve({ ok: true });
          }),
      );
      let createdId = '';
      const pendingAdd = store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: (tabId) => {
          createdId = tabId;
        },
      });
      const pendingClose = store.closeTab('s1', createdId);
      await Promise.resolve();
      expect(ipc.close).not.toHaveBeenCalled();

      releaseUpsert!();
      await pendingAdd;
      await pendingClose;

      expect(ipc.upsert).toHaveBeenCalledTimes(1);
      expect(ipc.close).toHaveBeenCalledWith({ id: createdId });
      expect(store.getBucket('s1').tabs).toHaveLength(0);
    });

    it('upsert 成功但 setActive 失败时,并发关闭仍要发 close 删掉那一行', async () => {
      let releaseUpsert: (() => void) | null = null;
      ipc.upsert.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseUpsert = () => resolve({ ok: true });
          }),
      );
      ipc.setActive.mockRejectedValueOnce(new Error('setActive boom'));
      let createdId = '';
      const pendingAdd = store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: (tabId) => {
          createdId = tabId;
        },
      });
      const pendingClose = store.closeTab('s1', createdId);
      await Promise.resolve();

      releaseUpsert!();
      await expect(pendingAdd).rejects.toThrow('setActive boom');
      await pendingClose;

      expect(ipc.close).toHaveBeenCalledWith({ id: createdId });
      expect(store.getBucket('s1').tabs).toHaveLength(0);
    });

    it('创建失败回滚时清掉 onOptimisticAdd 登记的旁路标记', async () => {
      ipc.upsert.mockRejectedValueOnce(new Error('db down'));
      let createdId = '';

      await expect(
        store.addTab('s1', 'web-browser', null, {
          onOptimisticAdd: (tabId) => {
            createdId = tabId;
            markPopupSpawnedTab(tabId);
          },
        }),
      ).rejects.toThrow('db down');

      expect(store.getBucket('s1').tabs).toHaveLength(0);
      expect(isPopupSpawnedTab(createdId)).toBe(false);
    });

    it('创建失败时并发的 closeTab 不发 close,不留幽灵 tab', async () => {
      let rejectUpsert: ((err: Error) => void) | null = null;
      ipc.upsert.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectUpsert = reject;
          }),
      );
      let createdId = '';
      const pendingAdd = store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: (tabId) => {
          createdId = tabId;
          markPopupSpawnedTab(tabId);
        },
      });
      const pendingClose = store.closeTab('s1', createdId);
      await Promise.resolve();

      rejectUpsert!(new Error('db down'));
      await expect(pendingAdd).rejects.toThrow('db down');
      await expect(pendingClose).resolves.toBeUndefined();

      expect(ipc.close).toHaveBeenCalledWith({ id: createdId });
      expect(store.getBucket('s1').tabs).toHaveLength(0);
      expect(isPopupSpawnedTab(createdId)).toBe(false);
    });

    it('创建失败分支的 best-effort close 报错也不回滚出幽灵 tab', async () => {
      ipc.upsert.mockRejectedValueOnce(new Error('db down'));
      ipc.close.mockRejectedValueOnce(new Error('NOT_FOUND'));
      let createdId = '';
      const pendingAdd = store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: (tabId) => {
          createdId = tabId;
        },
      });
      const pendingClose = store.closeTab('s1', createdId);

      await expect(pendingAdd).rejects.toThrow('db down');
      await expect(pendingClose).resolves.toBeUndefined();

      expect(store.getBucket('s1').tabs).toHaveLength(0);
    });
  });

  describe('addOrFocusSingletonTab', () => {
    it('creates a new tab when no existing tab of that kind', async () => {
      const tab = await store.addOrFocusSingletonTab('s1', 'review', null);
      expect(tab.kind).toBe('review');
      expect(store.getBucket('s1').tabs).toHaveLength(1);
      expect(store.getBucket('s1').activeTabId).toBe(tab.id);
      expect(ipc.upsert).toHaveBeenCalledOnce();
    });

    it('returns the existing tab + setActive when same kind already present', async () => {
      const first = await store.addOrFocusSingletonTab('s1', 'review', null);
      const other = await store.addTab('s1', 'file-browser', null);
      expect(store.getBucket('s1').activeTabId).toBe(other.id);
      ipc.upsert.mockClear();
      ipc.setActive.mockClear();

      const same = await store.addOrFocusSingletonTab('s1', 'review', null);
      expect(same.id).toBe(first.id);
      expect(store.getBucket('s1').tabs).toHaveLength(2);
      expect(ipc.upsert).not.toHaveBeenCalled();
      expect(ipc.setActive).toHaveBeenCalledOnce();
      expect(store.getBucket('s1').activeTabId).toBe(first.id);
    });

    it('skips setActive when existing tab is already active', async () => {
      const tab = await store.addOrFocusSingletonTab('s1', 'review', null);
      expect(store.getBucket('s1').activeTabId).toBe(tab.id);
      ipc.setActive.mockClear();
      ipc.upsert.mockClear();

      await store.addOrFocusSingletonTab('s1', 'review', null);
      expect(ipc.setActive).not.toHaveBeenCalled();
      expect(ipc.upsert).not.toHaveBeenCalled();
    });
  });

  describe('closeTab', () => {
    it('releases an ordinary browser WebView only after its tab is really closed', async () => {
      const release = vi.spyOn(browserWebviewPool, 'release').mockImplementation(() => undefined);
      const tab = await store.addTab('s1', 'web-browser', null);

      await store.closeTab('s1', tab.id);

      expect(release).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledWith(tab.id);
    });

    it('清掉 tabId 上的 popup 来源标记(任何关闭入口,不只 guest 自关)', async () => {
      const tab = await store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: markPopupSpawnedTab,
      });
      expect(isPopupSpawnedTab(tab.id)).toBe(true);

      await store.closeTab('s1', tab.id);

      expect(isPopupSpawnedTab(tab.id)).toBe(false);
    });

    it('IPC 失败回滚时保留 popup 标记(tab 还在,自关语义不能丢)', async () => {
      const tab = await store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: markPopupSpawnedTab,
      });
      ipc.close.mockRejectedValueOnce(new Error('db down'));

      await expect(store.closeTab('s1', tab.id)).rejects.toThrow('db down');

      expect(store.getBucket('s1').tabs).toHaveLength(1);
      expect(isPopupSpawnedTab(tab.id)).toBe(true);
    });

    it('同 session 并发关闭按序落盘,不用旧快照复活已删 tab', async () => {
      const a = await store.addTab('s1', 'web-browser', null);
      const b = await store.addTab('s1', 'web-browser', null);
      await store.setActiveTab('s1', a.id);
      ipc.close.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 5)),
      );
      ipc.setActive.mockImplementation((input: { id: string | null }) => {
        if (input.id !== null && !store.getBucket('s1').tabs.some((t) => t.id === input.id)) {
          return Promise.reject(new Error('NOT_FOUND'));
        }
        return Promise.resolve({ ok: true });
      });

      await Promise.all([store.closeTab('s1', a.id), store.closeTab('s1', b.id)]);

      expect(store.getBucket('s1').tabs).toHaveLength(0);
      expect(store.getBucket('s1').activeTabId).toBeNull();
    });

    it('active 落库前重取 cache 现值,不用旧值盖掉并发 addTab 落的 active', async () => {
      const a = await store.addTab('s1', 'web-browser', null);
      let releaseClose: (() => void) | null = null;
      ipc.close.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseClose = () => resolve({ ok: true });
          }),
      );

      const pendingClose = store.closeTab('s1', a.id);
      await Promise.resolve();
      const b = await store.addTab('s1', 'web-browser', null);
      releaseClose!();
      await pendingClose;

      expect(store.getBucket('s1').activeTabId).toBe(b.id);
      const activeCalls = ipc.setActive.mock.calls.map((c) => (c[0] as { id: string | null }).id);
      expect(activeCalls[activeCalls.length - 1]).toBe(b.id);
    });

    it('前一次关闭失败不会把同 session 后续关闭拖挂', async () => {
      const a = await store.addTab('s1', 'web-browser', null);
      const b = await store.addTab('s1', 'web-browser', null);
      ipc.close.mockRejectedValueOnce(new Error('db down'));

      const first = store.closeTab('s1', a.id);
      const second = store.closeTab('s1', b.id);

      await expect(first).rejects.toThrow('db down');
      await expect(second).resolves.toBeUndefined();
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual([a.id]);
    });

    it('removes tab and shifts active to neighbor', async () => {
      const a = await store.addTab('s1', 'file-browser', null);
      const b = await store.addTab('s1', 'file-browser', null);
      const c = await store.addTab('s1', 'file-browser', null);
      await store.closeTab('s1', c.id);
      const after = store.getBucket('s1');
      expect(after.tabs.map((t) => t.id)).toEqual([a.id, b.id]);
      expect(after.activeTabId).toBe(b.id);
    });

    it.each(['handoff', 'refresh'])('selects the displayed neighbor on a %s close without another close IPC', async (source) => {
      const tabs = ['browser', 'files', 'review', 'terminal'].map((id) => ({
        id, kind: 'web-browser' as const, state: null,
      }));
      ipc.list.mockResolvedValueOnce({ tabs, activeTabId: 'files' });
      await store.ensureHydrated('s1');
      const key = 'right-sidebar-pins-v1:s1';
      localStorage.setItem(key, '["browser","review"]');
      try {
        if (source === 'handoff') {
          store.removeTabLocally('s1', 'files');
        } else {
          ipc.list.mockResolvedValueOnce({
            tabs: tabs.filter((tab) => tab.id !== 'files'),
            activeTabId: 'terminal',
          });
          await store.refreshSessionFromDb('s1');
        }
        expect(store.getBucket('s1').activeTabId).toBe('terminal');
        expect(ipc.close).not.toHaveBeenCalled();
        expect(ipc.setActive).not.toHaveBeenCalled();
      } finally {
        localStorage.removeItem(key);
      }
    });

    it('uses the previous group before clearing a removed active tab during refresh', async () => {
      const { clearTabGroup, setTabGroup, getTabGroup } = await import('../tabGroups');
      const tabs = ['files', 'browser', 'terminal'].map((id) => ({
        id, kind: 'web-browser' as const, state: null,
      }));
      ipc.list.mockResolvedValueOnce({ tabs, activeTabId: 'files' });
      await store.ensureHydrated('s1');
      setTabGroup('files', 'left');
      setTabGroup('terminal', 'left');
      try {
        ipc.list.mockResolvedValueOnce({ tabs: tabs.slice(1), activeTabId: 'browser' });
        await store.refreshSessionFromDb('s1');
        expect(store.getBucket('s1').activeTabId).toBe('terminal');
        expect(getTabGroup('files')).toBe('right');
      } finally {
        clearTabGroup('files');
        clearTabGroup('terminal');
      }
    });

    it('restores the stored index and active tab if closing with interleaved pins fails', async () => {
      const files = await store.addTab('s1', 'file-browser', null);
      const browser = await store.addTab('s1', 'web-browser', null);
      const terminal = await store.addTab('s1', 'terminal', null);
      await store.setActiveTab('s1', files.id);
      const key = 'right-sidebar-pins-v1:s1';
      localStorage.setItem(key, JSON.stringify([browser.id]));
      try {
        ipc.close.mockRejectedValueOnce(new Error('close failed'));
        await expect(store.closeTab('s1', files.id)).rejects.toThrow('close failed');
        expect(store.getBucket('s1').tabs.map((tab) => tab.id)).toEqual([files.id, browser.id, terminal.id]);
        expect(store.getBucket('s1').activeTabId).toBe(files.id);
      } finally {
        localStorage.removeItem(key);
      }
    });

    it('rolls back on IPC failure', async () => {
      const a = await store.addTab('s1', 'file-browser', null);
      ipc.close.mockRejectedValueOnce(new Error('boom'));
      await expect(store.closeTab('s1', a.id)).rejects.toThrow('boom');
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual([a.id]);
    });

    it('close 落库后同步 active 前,等新 active tab 的 INSERT 落定再 setActive', async () => {
      const a = await store.addTab('s1', 'web-browser', null);
      ipc.setActive.mockClear();
      let releaseClose!: () => void;
      ipc.close.mockImplementationOnce(
        () => new Promise((resolve) => { releaseClose = () => resolve({ ok: true }); }),
      );
      let releaseUpsert!: () => void;
      ipc.upsert.mockImplementationOnce(
        () => new Promise((resolve) => { releaseUpsert = () => resolve({ ok: true }); }),
      );

      const close = store.closeTab('s1', a.id);
      await Promise.resolve();
      const pendingAdd = store.addTab('s1', 'web-browser', null);
      await Promise.resolve();
      releaseClose();
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      expect(ipc.setActive).not.toHaveBeenCalled();

      releaseUpsert();
      const b = await pendingAdd;
      await close;
      expect(ipc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: b.id });
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual([b.id]);
    });

    it('正常分支 close 撞 [NOT_FOUND](行已被并发清理删掉)按成功收尾,不回插幽灵 tab', async () => {
      const a = await store.addTab('s1', 'web-browser', null);
      ipc.close.mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'local-db:right-sidebar-tabs:close': Error: [NOT_FOUND] tab x not found",
        ),
      );
      await expect(store.closeTab('s1', a.id)).resolves.toBeUndefined();
      expect(store.getBucket('s1').tabs).toHaveLength(0);
    });

    it('post-close setActive 失败的恢复不覆盖期间用户的新激活', async () => {
      const a = await store.addTab('s1', 'web-browser', null);
      const b = await store.addTab('s1', 'web-browser', null);
      const c = await store.addTab('s1', 'web-browser', null);
      await store.setActiveTab('s1', a.id);
      ipc.setActive.mockClear();
      let rejectFirst!: (e: Error) => void;
      ipc.setActive.mockImplementationOnce(
        () => new Promise((_resolve, reject) => { rejectFirst = (e) => reject(e); }),
      );

      const close = store.closeTab('s1', a.id);
      await vi.waitFor(() =>
        expect(ipc.setActive).toHaveBeenCalledWith({ sessionId: 's1', id: b.id }),
      );
      await store.setActiveTab('s1', c.id);
      rejectFirst(new Error('boom'));
      await close;

      expect(store.getBucket('s1').activeTabId).toBe(c.id);
    });

    it('close 落库后 setActive 失败只降级为警告,不复活已删 tab', async () => {
      const a = await store.addTab('s1', 'web-browser', null);
      const b = await store.addTab('s1', 'web-browser', null);
      await store.setActiveTab('s1', a.id);
      ipc.setActive.mockRejectedValueOnce(new Error('boom'));
      await expect(store.closeTab('s1', a.id)).resolves.toBeUndefined();
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual([b.id]);
    });

    it('孤儿行清理对非 NOT_FOUND 失败按 overload 节奏重试,不再静默吞掉', async () => {
      let rejectUpsert!: (e: Error) => void;
      ipc.upsert.mockImplementationOnce(
        () => new Promise((_resolve, reject) => { rejectUpsert = (e) => reject(e); }),
      );
      let createdId = '';
      const pendingAdd = store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: (id) => { createdId = id; },
      });
      const close = store.closeTab('s1', createdId);
      await Promise.resolve();
      ipc.close.mockRejectedValueOnce(new Error('db worker RPC queue overloaded'));

      rejectUpsert(new Error('boom'));
      await expect(pendingAdd).rejects.toThrow('boom');
      await close;
      expect(ipc.close).toHaveBeenCalledTimes(2);
      expect(store.getBucket('s1').tabs).toHaveLength(0);
    });

    it('孤儿行清理把 Electron 包装形态的 [NOT_FOUND] 视为"行本来就没有",不重试', async () => {
      let rejectUpsert!: (e: Error) => void;
      ipc.upsert.mockImplementationOnce(
        () => new Promise((_resolve, reject) => { rejectUpsert = (e) => reject(e); }),
      );
      let createdId = '';
      const pendingAdd = store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: (id) => { createdId = id; },
      });
      const close = store.closeTab('s1', createdId);
      await Promise.resolve();
      ipc.close.mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'local-db:right-sidebar-tabs:close': Error: [NOT_FOUND] tab x not found",
        ),
      );

      rejectUpsert(new Error('boom'));
      await expect(pendingAdd).rejects.toThrow('boom');
      await close;
      expect(ipc.close).toHaveBeenCalledTimes(1);
    });

    it('message 恰含 [NOT_FOUND] 字样但非 IPC code 位置的失败,不误判为清理成功', async () => {
      let rejectUpsert!: (e: Error) => void;
      ipc.upsert.mockImplementationOnce(
        () => new Promise((_resolve, reject) => { rejectUpsert = (e) => reject(e); }),
      );
      let createdId = '';
      const pendingAdd = store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: (id) => { createdId = id; },
      });
      const close = store.closeTab('s1', createdId);
      await Promise.resolve();
      ipc.close.mockRejectedValueOnce(
        new Error('proxy hiccup while forwarding [NOT_FOUND] marker downstream'),
      );

      rejectUpsert(new Error('boom'));
      await expect(pendingAdd).rejects.toThrow('boom');
      await close;
      expect(ipc.close).toHaveBeenCalledTimes(2);
    });

    it('孤儿行清理重试仍失败时向上抛,不静默', async () => {
      let rejectUpsert!: (e: Error) => void;
      ipc.upsert.mockImplementationOnce(
        () => new Promise((_resolve, reject) => { rejectUpsert = (e) => reject(e); }),
      );
      let createdId = '';
      const pendingAdd = store.addTab('s1', 'web-browser', null, {
        onOptimisticAdd: (id) => { createdId = id; },
      });
      const close = store.closeTab('s1', createdId);
      await Promise.resolve();
      ipc.close.mockRejectedValue(new Error('db worker RPC queue overloaded'));

      rejectUpsert(new Error('boom'));
      await expect(pendingAdd).rejects.toThrow('boom');
      await expect(close).rejects.toThrow('overloaded');
      expect(ipc.close).toHaveBeenCalledTimes(4);
      ipc.close.mockResolvedValue({ ok: true });
    });

    it('close 失败的回滚只插回被关的 tab,不覆盖 in-flight 期间并发的 addTab/setActive', async () => {
      const a = await store.addTab('s1', 'web-browser', null);
      let rejectClose!: (err: Error) => void;
      ipc.close.mockImplementationOnce(
        () => new Promise((_resolve, reject) => {
          rejectClose = (err) => reject(err);
        }),
      );

      const close = store.closeTab('s1', a.id);
      await Promise.resolve();
      const b = await store.addTab('s1', 'web-browser', { url: 'https://popup.example' });
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual([b.id]);

      rejectClose(new Error('boom'));
      await expect(close).rejects.toThrow('boom');

      const after = store.getBucket('s1');
      expect(after.tabs.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
      expect(after.activeTabId).toBe(b.id);
    });

    it('waits for queued state writes before deleting the tab row', async () => {
      const a = await store.addTab('s1', 'web-browser', { url: 'https://example.com/0' });
      ipc.upsert.mockClear();
      let releaseWrite!: () => void;
      ipc.upsert.mockImplementationOnce(
        () => new Promise<{ ok: true }>((resolve) => {
          releaseWrite = () => resolve({ ok: true });
        }),
      );

      const write = store.patchTabState('s1', a.id, () => ({ url: 'https://example.com/1' }));
      const close = store.closeTab('s1', a.id);
      await Promise.resolve();

      expect(ipc.close).not.toHaveBeenCalled();
      releaseWrite();
      await Promise.all([write, close]);

      expect(ipc.close).toHaveBeenCalledWith({ id: a.id });
      expect(store.getBucket('s1').tabs).toEqual([]);
    });

    it('keeps the tab open when plugin onBeforeClose vetoes', async () => {
      const onBeforeClose = registerVetoPlugin();
      const tab = await store.addTab('s1', 'orca-workers', {});

      await store.closeTab('s1', tab.id);

      expect(onBeforeClose).toHaveBeenCalledWith({}, { tabId: tab.id, sessionId: 's1' });
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual([tab.id]);
      expect(ipc.close).not.toHaveBeenCalled();
    });

    it('lets a tab-level close interceptor veto before plugin onBeforeClose', async () => {
      const onBeforeClose = registerVetoPlugin(vi.fn(async () => true));
      const interceptor = vi.fn(async () => false);
      const tab = await store.addTab('s1', 'orca-workers', {});
      store.setTabCloseInterceptor(tab.id, interceptor);

      await store.closeTab('s1', tab.id);

      expect(interceptor).toHaveBeenCalledOnce();
      expect(onBeforeClose).not.toHaveBeenCalled();
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual([tab.id]);
      expect(ipc.close).not.toHaveBeenCalled();
    });

    it('continues closing after a tab-level close interceptor allows it', async () => {
      const onBeforeClose = registerVetoPlugin(vi.fn(async () => true));
      const interceptor = vi.fn(async () => true);
      const tab = await store.addTab('s1', 'orca-workers', {});
      store.setTabCloseInterceptor(tab.id, interceptor);

      await store.closeTab('s1', tab.id);

      expect(interceptor).toHaveBeenCalledOnce();
      expect(onBeforeClose).toHaveBeenCalledWith({}, { tabId: tab.id, sessionId: 's1' });
      expect(store.getBucket('s1').tabs).toEqual([]);
      expect(ipc.close).toHaveBeenCalledWith({ id: tab.id });
    });

    it('can skip plugin onBeforeClose for post-lifecycle cleanup', async () => {
      const onBeforeClose = registerVetoPlugin();
      const tab = await store.addTab('s1', 'orca-workers', {});

      await store.closeTab('s1', tab.id, { skipBeforeClose: true });

      expect(onBeforeClose).not.toHaveBeenCalled();
      expect(store.getBucket('s1').tabs).toEqual([]);
      expect(ipc.close).toHaveBeenCalledWith({ id: tab.id });
    });
  });

  describe('closeAllTabs', () => {
    it('closes every tab in the session bucket', async () => {
      const a = await store.addTab('s1', 'file-browser', null);
      const b = await store.addTab('s1', 'web-browser', null);
      const c = await store.addTab('s1', 'terminal', null);

      await store.closeAllTabs('s1');

      expect(store.getBucket('s1').tabs).toEqual([]);
      expect(store.getBucket('s1').activeTabId).toBeNull();
      expect(ipc.close).toHaveBeenCalledTimes(3);
      expect(ipc.close).toHaveBeenNthCalledWith(1, { id: a.id });
      expect(ipc.close).toHaveBeenNthCalledWith(2, { id: b.id });
      expect(ipc.close).toHaveBeenNthCalledWith(3, { id: c.id });
    });
  });

  describe('setActiveTab', () => {
    it('updates activeTabId optimistically', async () => {
      const a = await store.addTab('s1', 'file-browser', null);
      const b = await store.addTab('s1', 'file-browser', null);
      await store.setActiveTab('s1', a.id);
      expect(store.getBucket('s1').activeTabId).toBe(a.id);
      await store.setActiveTab('s1', null);
      expect(store.getBucket('s1').activeTabId).toBeNull();
      expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual([a.id, b.id]);
    });
  });

  it.each(['select', 'create'] as const)('persists the restored tab when a concurrent %s fails after its insert', async (action) => {
    const other = await store.addTab('s1', 'file-browser');
    const original = await store.addTab('s1', 'file-browser');
    const insert = Promise.withResolvers<void>();
    const failure = Promise.withResolvers<never>();
    ipc.setActive.mockClear();
    ipc.upsert.mockImplementationOnce(() => insert.promise);
    const creating = store.addTab('s1', 'dm-thread');
    const call = action === 'select' ? ipc.setActive : ipc.upsert;
    call.mockImplementationOnce(() => failure.promise);
    const pending = action === 'select' ? store.setActiveTab('s1', other.id) : store.addTab('s1', 'dm-thread');
    insert.resolve();
    const restored = await creating;
    expect(ipc.setActive).not.toHaveBeenCalledWith({ sessionId: 's1', id: restored.id });
    failure.reject(new Error('boom'));
    await expect(pending).rejects.toThrow('boom');
    expect(store.getBucket('s1').activeTabId).toBe(restored.id);
    expect(store.getBucket('s1').tabs.map(tab => tab.id)).toEqual([other.id, original.id, restored.id]);
    expect(ipc.setActive).toHaveBeenLastCalledWith({ sessionId: 's1', id: restored.id });
  });

  it.each(['restore before insert', 'user picks another tab'] as const)('avoids an extra activation on rollback: %s', async (action) => {
    const original = await store.addTab('s1', 'file-browser');
    const insert = Promise.withResolvers<void>();
    const failure = Promise.withResolvers<never>();
    ipc.setActive.mockClear();
    ipc.upsert.mockImplementationOnce(() => insert.promise).mockImplementationOnce(() => failure.promise);
    const first = store.addTab('s1', 'dm-thread');
    const second = store.addTab('s1', 'dm-thread');
    if (action === 'user picks another tab') {
      insert.resolve();
      await first;
      await store.setActiveTab('s1', original.id);
    }
    failure.reject(new Error('boom'));
    await expect(second).rejects.toThrow('boom');
    if (action === 'restore before insert') insert.resolve();
    const tab = await first;
    const expected = action === 'restore before insert' ? tab.id : original.id;
    expect(store.getBucket('s1').activeTabId).toBe(expected);
    expect(ipc.setActive).toHaveBeenCalledExactlyOnceWith({ sessionId: 's1', id: expected });
  });

  it.each(['select', 'create'] as const)('keeps a newer selection when an earlier %s fails late', async (action) => {
    const a = await store.addTab('s1', 'file-browser', null);
    const b = await store.addTab('s1', 'file-browser', null);
    const c = await store.addTab('s1', 'file-browser', null);
    const failure = Promise.withResolvers<never>();
    const call = action === 'select' ? ipc.setActive : ipc.upsert;
    call.mockImplementationOnce(() => failure.promise);
    const pending = action === 'select' ? store.setActiveTab('s1', a.id) : store.addTab('s1', 'file-browser', null);
    await store.setActiveTab('s1', b.id);
    failure.reject(new Error('boom'));
    await expect(pending).rejects.toThrow('boom');
    expect(store.getBucket('s1').activeTabId).toBe(b.id);
    expect(store.getBucket('s1').tabs.map((tab) => tab.id)).toEqual([a.id, b.id, c.id]);
  });

  it.each(['select', 'create'] as const)('does not return to a tab closed while a failing %s was pending', async (action) => {
    const a = await store.addTab('s1', 'file-browser', null);
    const b = await store.addTab('s1', 'file-browser', null);
    const failure = Promise.withResolvers<never>();
    const call = action === 'select' ? ipc.setActive : ipc.upsert;
    call.mockImplementationOnce(() => failure.promise);
    const pending = action === 'select' ? store.setActiveTab('s1', a.id) : store.addTab('s1', 'file-browser', null);
    await store.closeTab('s1', b.id);
    failure.reject(new Error('boom'));
    await expect(pending).rejects.toThrow('boom');
    expect(store.getBucket('s1').tabs.map((tab) => tab.id)).toEqual([a.id]);
    expect(store.getBucket('s1').activeTabId).toBeNull();
  });

  describe('patchTabState', () => {
    it('updates tab state via patcher and persists via IPC upsert', async () => {
      const a = await store.addTab('s1', 'file-browser', { selectedFilePath: null });
      await store.patchTabState('s1', a.id, (current) => ({
        ...(current as object),
        selectedFilePath: 'x.md',
      }));
      const bucket = store.getBucket('s1');
      expect((bucket.tabs[0].state as { selectedFilePath: string }).selectedFilePath).toBe('x.md');
    });

    it('rolls back state on IPC failure', async () => {
      const a = await store.addTab('s1', 'file-browser', { selectedFilePath: null });
      ipc.upsert.mockClear();
      ipc.upsert.mockRejectedValueOnce(new Error('boom'));
      await expect(
        store.patchTabState('s1', a.id, () => ({ selectedFilePath: 'x.md' })),
      ).rejects.toThrow('boom');
      const bucket = store.getBucket('s1');
      expect((bucket.tabs[0].state as { selectedFilePath: string | null }).selectedFilePath).toBeNull();
    });

    it('rejects oversized persisted patches without notifying or writing', async () => {
      const a = await store.addTab('s1', 'web-browser', { favicon: null });
      ipc.upsert.mockClear();
      const before = store.getBucket('s1');
      const listener = vi.fn();
      const unsubscribe = store.subscribe(listener);

      const oversizedFavicon = `data:image/png;base64,${'x'.repeat(20 * 1024)}`;
      const rejection = store.patchTabState('s1', a.id, (current) => ({
        ...(current as object),
        favicon: oversizedFavicon,
      }));
      await expect(rejection).rejects.toMatchObject({
        code: 'RIGHT_SIDEBAR_STATE_TOO_LARGE',
      });
      await expect(rejection).rejects.toThrow(/tab state JSON too large/);

      expect(store.getBucket('s1')).toBe(before);
      expect(store.getBucket('s1').tabs[0].state).toEqual({ favicon: null });
      expect(listener).not.toHaveBeenCalled();
      expect(ipc.upsert).not.toHaveBeenCalled();
      unsubscribe();
    });

    it('serializes DB writes and coalesces the latest pending state per tab', async () => {
      const a = await store.addTab('s1', 'web-browser', { url: 'https://example.com/0' });
      ipc.upsert.mockClear();
      let releaseFirst!: () => void;
      ipc.upsert
        .mockImplementationOnce(
          () => new Promise<{ ok: true }>((resolve) => {
            releaseFirst = () => resolve({ ok: true });
          }),
        )
        .mockResolvedValue({ ok: true });

      const first = store.patchTabState('s1', a.id, () => ({ url: 'https://example.com/1' }));
      const second = store.patchTabState('s1', a.id, () => ({ url: 'https://example.com/2' }));
      const third = store.patchTabState('s1', a.id, () => ({ url: 'https://example.com/3' }));

      expect(ipc.upsert).toHaveBeenCalledTimes(1);
      expect(store.getBucket('s1').tabs[0].state).toEqual({ url: 'https://example.com/3' });

      releaseFirst();
      await Promise.all([first, second, third]);

      expect(ipc.upsert).toHaveBeenCalledTimes(2);
      expect(ipc.upsert).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: a.id, state: { url: 'https://example.com/3' } }),
      );
    });

    it('rolls a failed coalesced write back to the last persisted state', async () => {
      const a = await store.addTab('s1', 'web-browser', { url: 'https://example.com/0' });
      ipc.upsert.mockClear();
      let rejectFirst!: (err: Error) => void;
      ipc.upsert
        .mockImplementationOnce(
          () => new Promise((_, reject) => {
            rejectFirst = reject;
          }),
        )
        .mockRejectedValueOnce(new Error('latest failed'));

      const first = store.patchTabState('s1', a.id, () => ({ url: 'https://example.com/1' }));
      const latest = store.patchTabState('s1', a.id, () => ({ url: 'https://example.com/2' }));
      rejectFirst(new Error('first failed'));

      await expect(first).rejects.toThrow('first failed');
      await expect(latest).rejects.toThrow('latest failed');
      expect(store.getBucket('s1').tabs[0].state).toEqual({ url: 'https://example.com/0' });
    });

    it('retries transient DB worker overload without flashing state back', async () => {
      const a = await store.addTab('s1', 'web-browser', { url: 'https://example.com/0' });
      ipc.upsert.mockClear();
      ipc.upsert
        .mockRejectedValueOnce(new Error('db worker RPC queue overloaded: test'))
        .mockResolvedValueOnce({ ok: true });

      const write = store.patchTabState('s1', a.id, () => ({
        url: 'https://example.com/latest',
      }));
      expect(store.getBucket('s1').tabs[0].state).toEqual({
        url: 'https://example.com/latest',
      });

      await write;
      expect(ipc.upsert).toHaveBeenCalledTimes(2);
      expect(store.getBucket('s1').tabs[0].state).toEqual({
        url: 'https://example.com/latest',
      });
    });
  });

  describe('reorderTabs', () => {
    it('optimistically updates the tab order and persists every id', async () => {
      const a = await store.addTab('s1', 'file-browser', null);
      const b = await store.addTab('s1', 'web-browser', null);
      const c = await store.addTab('s1', 'terminal', null);
      ipc.reorder.mockClear();

      await store.reorderTabs('s1', [c.id, a.id, b.id]);

      expect(store.getBucket('s1').tabs.map((tab) => tab.id)).toEqual([c.id, a.id, b.id]);
      expect(store.getBucket('s1').activeTabId).toBe(c.id);
      expect(ipc.reorder).toHaveBeenCalledWith({
        sessionId: 's1',
        orderedIds: [c.id, a.id, b.id],
      });
    });

    it('rolls the tab order back when persistence fails', async () => {
      const a = await store.addTab('s1', 'file-browser', null);
      const b = await store.addTab('s1', 'web-browser', null);
      ipc.reorder.mockRejectedValueOnce(new Error('boom'));

      await expect(store.reorderTabs('s1', [b.id, a.id])).rejects.toThrow('boom');

      expect(store.getBucket('s1').tabs.map((tab) => tab.id)).toEqual([a.id, b.id]);
    });

    it('persists reorder after older queued state writes have settled', async () => {
      const a = await store.addTab('s1', 'web-browser', { url: 'https://example.com' });
      const b = await store.addTab('s1', 'file-browser', {});
      ipc.upsert.mockClear();
      let releaseWrite!: () => void;
      ipc.upsert.mockImplementationOnce(
        () => new Promise<{ ok: true }>((resolve) => {
          releaseWrite = () => resolve({ ok: true });
        }),
      );

      const write = store.patchTabState('s1', a.id, () => ({ url: 'https://example.com/next' }));
      const reorder = store.reorderTabs('s1', [b.id, a.id]);
      await Promise.resolve();

      expect(store.getBucket('s1').tabs.map((tab) => tab.id)).toEqual([b.id, a.id]);
      expect(ipc.reorder).not.toHaveBeenCalled();

      releaseWrite();
      await Promise.all([write, reorder]);
      expect(ipc.reorder).toHaveBeenCalledWith({
        sessionId: 's1',
        orderedIds: [b.id, a.id],
      });
    });
  });

  describe('invalidateSessionCaches', () => {
    it('keeps pending state writes alive while the renderer host changes', async () => {
      const a = await store.addTab('s1', 'web-browser', { url: 'https://example.com/a' });
      const b = await store.addTab('s1', 'web-browser', { url: 'https://example.com/b' });
      ipc.upsert.mockClear();
      let releaseFirst!: () => void;
      ipc.upsert
        .mockImplementationOnce(
          () => new Promise<{ ok: true }>((resolve) => {
            releaseFirst = () => resolve({ ok: true });
          }),
        )
        .mockResolvedValue({ ok: true });

      const first = store.patchTabState('s1', a.id, () => ({ url: 'https://example.com/a1' }));
      const pending = store.patchTabState('s1', b.id, () => ({ url: 'https://example.com/b1' }));
      store.invalidateSessionCaches();
      releaseFirst();
      await Promise.all([first, pending]);

      expect(ipc.upsert).toHaveBeenCalledTimes(2);
      expect(ipc.upsert).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: b.id, state: { url: 'https://example.com/b1' } }),
      );
      expect(store.getBucket('s1').hydrated).toBe(false);
    });

    it('skips post-close setActive when cache is invalidated during the close IPC', async () => {
      const tab = await store.addTab('s1', 'web-browser', { url: 'https://example.com/a' });
      await store.addTab('s1', 'web-browser', { url: 'https://example.com/b' });
      ipc.setActive.mockClear();

      let releaseClose: (() => void) | undefined;
      ipc.close.mockImplementationOnce(
        () => new Promise<{ ok: true }>((resolve) => {
          releaseClose = () => resolve({ ok: true });
        }),
      );

      const closing = store.closeTab('s1', tab.id);
      await vi.waitFor(() => expect(releaseClose).toBeDefined());
      store.invalidateSessionCaches();
      releaseClose!();
      await closing;

      expect(ipc.setActive).not.toHaveBeenCalled();
    });
  });

  describe('subscribe / notify', () => {
    it('fires listener with changed sessionId', async () => {
      const seen: string[] = [];
      const unsubscribe = store.subscribe((sessionId) => seen.push(sessionId));
      await store.addTab('s1', 'file-browser', null);
      await store.addTab('s2', 'web-browser', null);
      expect(seen).toContain('s1');
      expect(seen).toContain('s2');
      unsubscribe();
      seen.length = 0;
      await store.addTab('s3', 'file-browser', null);
      expect(seen).not.toContain('s3');
    });
  });
});

describe('device-link remote sessions (memory-only tabs)', () => {
  it('addTab / hydrate never touch IPC for remote sessionIds', async () => {
    store = await import('../store');
    store._resetStore();
    const stub = makeIpcStub();
    installIpc(stub);

    await store.ensureHydrated('remote-s1');
    const tab = await store.addTab('remote-s1', 'file-browser' as never, null);
    expect(tab.id).toBeTruthy();
    expect(store.getBucket('remote-s1').tabs).toHaveLength(1);
    expect(store.getBucket('remote-s1').activeTabId).toBe(tab.id);
    expect(stub.list).not.toHaveBeenCalled();
    expect(stub.upsert).not.toHaveBeenCalled();
    expect(stub.setActive).not.toHaveBeenCalled();

    await store.addTab('local-s1', 'file-browser' as never, null);
    expect(stub.upsert).toHaveBeenCalledTimes(1);
  });
});

describe('cross-renderer sync for popped-out tabs', () => {
  let ipc: IpcStub;
  let sidebarTabWindow: { focus: ReturnType<typeof vi.fn>; closeForTab: ReturnType<typeof vi.fn> };
  let onChangedListeners: Array<(payload: { sessionId: string }) => void>;
  let popped: typeof import('@/lib/sidebarTabWindowState');

  beforeEach(async () => {
    store = await import('../store');
    popped = await import('@/lib/sidebarTabWindowState');
    store._resetStore();
    popped.__resetSidebarTabWindowsStateForTest();
    _resetTabKindRegistry();
    ipc = makeIpcStub();
    installIpc(ipc);
    onChangedListeners = [];
    sidebarTabWindow = {
      focus: vi.fn(async () => undefined),
      closeForTab: vi.fn(async () => undefined),
    };
    Object.assign((window as unknown as { electronAPI: Record<string, unknown> }).electronAPI, {
      sidebarTabWindow,
    });
    Object.assign(ipc, {
      onChanged: vi.fn((cb: (payload: { sessionId: string }) => void) => {
        onChangedListeners.push(cb);
        return () => undefined;
      }),
    });
  });

  afterEach(() => {
    store._resetStore();
    popped.__resetSidebarTabWindowsStateForTest();
    _resetTabKindRegistry();
    vi.useRealTimers();
  });

  async function hydrateTwoTabs(sessionId = 's1') {
    ipc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: { path: 'a' } },
        { id: 'tab-web', kind: 'web-browser', state: { url: 'https://old' } },
      ],
      activeTabId: 'tab-files',
    });
    await store.ensureHydrated(sessionId);
  }

  it('merges a DB refresh: hosted tabs stay local, popped tabs take DB, foreign adds/removes apply', async () => {
    await hydrateTwoTabs();
    popped.__setSidebarTabWindowsStateForTest({ 'tab-web': { windowId: 'w1', sessionId: 's1', open: true } });
    void store.patchTabState('s1', 'tab-files', () => ({ path: 'local-edit' }));
    ipc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: { path: 'db-stale' } },
        { id: 'tab-web', kind: 'web-browser', state: { url: 'https://new' } },
        { id: 'tab-new', kind: 'terminal', state: { created: true } },
      ],
      activeTabId: 'tab-new',
    });

    await store.refreshSessionFromDb('s1');

    expect(store.getBucket('s1')).toEqual({
      hydrated: true,
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: { path: 'local-edit' } },
        { id: 'tab-web', kind: 'web-browser', state: { url: 'https://new' } },
        { id: 'tab-new', kind: 'terminal', state: { created: true } },
      ],
      activeTabId: 'tab-new',
    });

    ipc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: { path: 'db-stale' } },
        { id: 'tab-web', kind: 'web-browser', state: { url: 'https://new' } },
      ],
      activeTabId: 'tab-files',
    });
    await store.refreshSessionFromDb('s1');
    expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual(['tab-files', 'tab-web']);
    expect(store.getBucket('s1').activeTabId).toBe('tab-files');
  });

  it('force-refreshes a returned tab from DB even though the mirror already marks it hosted', async () => {
    await hydrateTwoTabs();
    ipc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: { path: 'a' } },
        { id: 'tab-web', kind: 'web-browser', state: { url: 'https://edited-in-window' } },
      ],
      activeTabId: 'tab-files',
    });
    await store.refreshSessionFromDb('s1', { forceTabIds: ['tab-web'] });
    expect(store.getBucket('s1').tabs[1].state).toEqual({ url: 'https://edited-in-window' });
  });

  it('does not resurrect a tab that this renderer is closing while the DB row still exists', async () => {
    await hydrateTwoTabs();
    let resolveClose!: (value: { ok: true }) => void;
    ipc.close.mockImplementationOnce(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          resolveClose = resolve;
        }),
    );
    const closing = store.closeTab('s1', 'tab-web');
    await Promise.resolve();
    expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual(['tab-files']);
    ipc.list.mockResolvedValueOnce({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: { path: 'a' } },
        { id: 'tab-web', kind: 'web-browser', state: { url: 'https://old' } },
      ],
      activeTabId: 'tab-files',
    });
    await store.refreshSessionFromDb('s1');
    expect(store.getBucket('s1').tabs.map((t) => t.id)).toEqual(['tab-files']);
    resolveClose({ ok: true });
    await closing;
  });

  it('activating a popped-out tab focuses its window instead of moving the sidebar marker', async () => {
    await hydrateTwoTabs();
    popped.__setSidebarTabWindowsStateForTest({ 'tab-web': { windowId: 'w1', sessionId: 's1', open: true } });
    await store.setActiveTab('s1', 'tab-web');
    expect(sidebarTabWindow.focus).toHaveBeenCalledWith('tab-web');
    expect(store.getBucket('s1').activeTabId).toBe('tab-files');
    expect(ipc.setActive).not.toHaveBeenCalled();
  });

  it('closing a popped-out tab in the sidebar tears down its window without returning it', async () => {
    await hydrateTwoTabs();
    popped.__setSidebarTabWindowsStateForTest({ 'tab-web': { windowId: 'w1', sessionId: 's1', open: true } });
    await store.closeTab('s1', 'tab-web');
    expect(ipc.close).toHaveBeenCalledWith({ id: 'tab-web' });
    expect(sidebarTabWindow.closeForTab).toHaveBeenCalledWith('tab-web');
  });

  it('coalesces change broadcasts into one DB refresh per session', async () => {
    vi.useFakeTimers();
    await hydrateTwoTabs();
    expect(onChangedListeners).toHaveLength(1);
    ipc.list.mockClear();
    ipc.list.mockResolvedValue({
      tabs: [
        { id: 'tab-files', kind: 'file-browser', state: { path: 'a' } },
        { id: 'tab-web', kind: 'web-browser', state: { url: 'https://burst' } },
      ],
      activeTabId: 'tab-files',
    });
    popped.__setSidebarTabWindowsStateForTest({ 'tab-web': { windowId: 'w1', sessionId: 's1', open: true } });
    onChangedListeners[0]({ sessionId: 's1' });
    onChangedListeners[0]({ sessionId: 's1' });
    onChangedListeners[0]({ sessionId: 's1' });
    expect(ipc.list).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(ipc.list).toHaveBeenCalledTimes(1);
    expect(store.getBucket('s1').tabs[1].state).toEqual({ url: 'https://burst' });
  });

  it('hands a memory-only tab back through a single-tab snapshot', async () => {
    ipc.list.mockResolvedValueOnce({ tabs: [], activeTabId: null, persistable: false });
    await store.ensureHydrated('mem-s1');
    const tab = await store.addTab('mem-s1', 'web-browser' as never, { url: 'https://a' });
    expect(store.getSingleTabSnapshot('mem-s1', tab.id)).toEqual({
      sessionId: 'mem-s1',
      tab: { id: tab.id, kind: 'web-browser', state: { url: 'https://a' } },
    });
    await hydrateTwoTabs('s1');
    expect(store.getSingleTabSnapshot('s1', 'tab-web')).toBeNull();

    store.importReturnedTabState({
      sessionId: 'mem-s1',
      tab: { id: tab.id, kind: 'web-browser', state: { url: 'https://edited' } },
    });
    expect(store.getBucket('mem-s1').tabs[0].state).toEqual({ url: 'https://edited' });
    store.importReturnedTabState({
      sessionId: 'mem-s1',
      tab: { id: 'ghost', kind: 'web-browser', state: {} },
    });
    store.importReturnedTabState({
      sessionId: 'never-loaded',
      tab: { id: 'x', kind: 'y', state: {} },
    });
    expect(store.getBucket('mem-s1').tabs.map((t) => t.id)).toEqual([tab.id, 'ghost']);
    expect(store.getBucket('never-loaded').hydrated).toBe(false);
  });
});

describe('multi-tab window handoff merge (memory-only sessions)', () => {
  it('merges only newly assigned tabs and keeps window-local edits to existing ones', async () => {
    store = await import('../store');
    store._resetStore();
    const stale = {
      sessionId: 'remote-m1',
      persistable: false as const,
      activeTabId: 'tab-a',
      tabs: [
        { id: 'tab-a', kind: 'web-browser', state: { url: 'https://old.example/' } },
        { id: 'tab-b', kind: 'web-browser', state: { url: 'https://b.example/' } },
      ],
    };
    store.importTabSnapshot({ ...stale, tabs: [stale.tabs[0]] });
    await store.patchTabState('remote-m1', 'tab-a', () => ({ url: 'https://new.example/' }));
    store.importTabSnapshot(stale, { onlyTabIds: new Set(['tab-b']) });
    const bucket = store.getBucket('remote-m1');
    expect(bucket.tabs.map((tab) => tab.id)).toEqual(['tab-a', 'tab-b']);
    expect(bucket.tabs.find((tab) => tab.id === 'tab-a')?.state).toEqual({
      url: 'https://new.example/',
    });
    expect(bucket.activeTabId).toBe('tab-a');
  });

  it('importReturnedTabState re-adds a returned tab the main window never saw', async () => {
    store = await import('../store');
    store._resetStore();
    store.importTabSnapshot({
      sessionId: 'remote-m3',
      persistable: false,
      activeTabId: null,
      tabs: [{ id: 'tab-a', kind: 'file-browser', state: null }],
    });
    store.importReturnedTabState({
      sessionId: 'remote-m3',
      tab: { id: 'tab-new', kind: 'web-browser', state: { url: 'https://n.example/' } },
    });
    expect(store.getBucket('remote-m3').tabs.map((tab) => tab.id)).toEqual(['tab-a', 'tab-new']);
  });

  it('removeTabLocally drops a tab closed elsewhere without issuing a close IPC', async () => {
    store = await import('../store');
    store._resetStore();
    const stub = makeIpcStub();
    installIpc(stub);
    store.importTabSnapshot({
      sessionId: 'remote-m2',
      persistable: false,
      activeTabId: 'tab-a',
      tabs: [
        { id: 'tab-a', kind: 'file-browser', state: null },
        { id: 'tab-b', kind: 'file-browser', state: null },
      ],
    });
    store.removeTabLocally('remote-m2', 'tab-a');
    expect(store.getBucket('remote-m2').tabs.map((tab) => tab.id)).toEqual(['tab-b']);
    expect(store.getBucket('remote-m2').activeTabId).toBe('tab-b');
    expect(stub.close).not.toHaveBeenCalled();
    expect(store.isTabClosing('tab-b')).toBe(false);
  });
});
