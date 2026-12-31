// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toastError = vi.hoisted(() => vi.fn());
const sessionDeviceIds = vi.hoisted(() => new Map<string, string>());

vi.mock('@/lib/toast', () => ({
  toast: {
    error: toastError,
    success: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string) => key,
  },
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: (sessionId: string) => sessionDeviceIds.get(sessionId) ?? null,
}));

import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createIpcError } from '../../../../../shared/ipc-errors';
import {
  __resetGlobalTabsForTest,
  setActiveSidebarSessionId,
  subscribeRevealSessionTab,
} from '../../globalTabs';
import {
  _resetStore,
  addTab,
  closeTab,
  ensureHydrated,
  getBucket,
  invalidateSessionCaches,
  setActiveTab,
  setTabCloseInterceptor,
} from '../../store';
import {
  __resetTabGroupsForTest,
  getTabGroup,
  setTabGroup,
} from '../../tabGroups';
import {
  _resetClosedTabsForTests,
  getClosedTabCount,
  getClosedTabsGeneration,
  hasClosedTabs,
  MAX_CLOSED_TABS_PER_SESSION,
  recordClosedTab,
  sanitizeRestorableBrowserUrl,
} from '../closedTabs';
import { _resetNativePopupTabsForTests, registerNativePopupTab } from '../nativePopupTabs';
import { _resetPopupTabsForTests, markPopupSpawnedTab } from '../popupTabs';
import { reopenClosedSidebarTab, triggerReopenClosedSidebarTab } from '../reopenClosedSidebarTab';
import {
  _resetSidebarCommandsForTests,
  onRequestRightSidebarVisibility,
} from '../sidebarCommands';

interface TabsIpcMock {
  list: ReturnType<typeof vi.fn>;
  upsert: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setActive: ReturnType<typeof vi.fn>;
  reorder: ReturnType<typeof vi.fn>;
}

function installTabsIpc(overrides: Partial<TabsIpcMock> = {}): TabsIpcMock {
  const api: TabsIpcMock = {
    list: vi.fn(async () => ({ tabs: [], activeTabId: null, persistable: true })),
    upsert: vi.fn(async () => ({ ok: true })),
    close: vi.fn(async () => ({ ok: true })),
    setActive: vi.fn(async () => ({ ok: true })),
    reorder: vi.fn(async () => ({ ok: true })),
    ...overrides,
  };
  vi.stubGlobal('electronAPI', {
    localDb: { rightSidebarTabs: api },
    sidebarTabWindow: { closeForTab: vi.fn(async () => undefined) },
    rsbNativePopup: { close: vi.fn(async () => undefined) },
  });
  return api;
}

describe('reopenClosedSidebarTab', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/');
    window.localStorage.clear();
    sessionDeviceIds.clear();
    toastError.mockReset();
    dataOwnerTesting.reset();
    _resetStore();
    _resetClosedTabsForTests();
    _resetPopupTabsForTests();
    _resetNativePopupTabsForTests();
    _resetSidebarCommandsForTests();
    __resetTabGroupsForTest();
    __resetGlobalTabsForTest();
    installTabsIpc();
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
    vi.unstubAllGlobals();
  });

  it('does not record programmatic closeTab calls by default, and records only explicit user closes', async () => {
    await ensureHydrated('s1');
    const prog = await addTab('s1', 'web-browser', { url: 'https://example.com/prog', title: 'Prog' });
    const user = await addTab('s1', 'web-browser', { url: 'https://example.com/user', title: 'User' });

    await closeTab('s1', prog.id);
    expect(hasClosedTabs('s1')).toBe(false);

    await closeTab('s1', user.id, { recordClosed: true });
    expect(hasClosedTabs('s1')).toBe(true);
    expect(getClosedTabCount('s1')).toBe(1);

    const restored = await reopenClosedSidebarTab('s1');
    expect(restored?.kind).toBe('web-browser');
    expect(restored?.id).not.toBe(user.id);
    expect(restored?.state).toEqual({
      url: 'https://example.com/user',
      title: 'User',
      favicon: null,
      isAudible: false,
    });
    expect(hasClosedTabs('s1')).toBe(false);
  });

  it('does not record when close is vetoed by interceptor or when close IPC fails', async () => {
    const ipc = installTabsIpc();
    await ensureHydrated('s1');
    const fileTab = await addTab('s1', 'file-browser', { selectedFilePath: 'src/app.ts' });

    const unregister = setTabCloseInterceptor(fileTab.id, () => false);
    await closeTab('s1', fileTab.id, { recordClosed: true });
    unregister();
    expect(hasClosedTabs('s1')).toBe(false);
    expect(getBucket('s1').tabs).toHaveLength(1);

    ipc.close.mockRejectedValueOnce(new Error('disk busy'));
    await expect(closeTab('s1', fileTab.id, { recordClosed: true })).rejects.toThrow('disk busy');
    expect(hasClosedTabs('s1')).toBe(false);
    expect(getBucket('s1').tabs).toHaveLength(1);
  });

  it('keeps LIFO order with a cap of 10 per session and isolates sessions', async () => {
    await ensureHydrated('s1');
    await ensureHydrated('s2');

    for (let i = 1; i <= 12; i += 1) {
      const tab = await addTab('s1', 'file-browser', { selectedFilePath: `file-${i}.ts` });
      await closeTab('s1', tab.id, { recordClosed: true });
    }
    const otherTab = await addTab('s2', 'file-browser', { selectedFilePath: 'other.ts' });
    await closeTab('s2', otherTab.id, { recordClosed: true });

    expect(getClosedTabCount('s1')).toBe(MAX_CLOSED_TABS_PER_SESSION);
    expect(getClosedTabCount('s2')).toBe(1);

    const restoredPaths: Array<string | null> = [];
    for (let i = 0; i < 11; i += 1) {
      const restored = await reopenClosedSidebarTab('s1');
      if (restored) {
        restoredPaths.push((restored.state as { selectedFilePath: string | null }).selectedFilePath);
      }
    }
    expect(restoredPaths).toEqual([
      'file-12.ts',
      'file-11.ts',
      'file-10.ts',
      'file-9.ts',
      'file-8.ts',
      'file-7.ts',
      'file-6.ts',
      'file-5.ts',
      'file-4.ts',
      'file-3.ts',
    ]);
    expect(hasClosedTabs('s1')).toBe(false);
    expect(getClosedTabCount('s2')).toBe(1);

    const restoredOther = await reopenClosedSidebarTab('s2');
    expect((restoredOther?.state as { selectedFilePath: string | null }).selectedFilePath).toBe('other.ts');
  });

  it('clears history on cache invalidation and on account switch', async () => {
    await ensureHydrated('s1');
    const tab1 = await addTab('s1', 'file-browser', { selectedFilePath: 'a.ts' });
    await closeTab('s1', tab1.id, { recordClosed: true });
    expect(hasClosedTabs('s1')).toBe(true);

    invalidateSessionCaches();
    expect(hasClosedTabs('s1')).toBe(false);

    await ensureHydrated('s1');
    const tab2 = await addTab('s1', 'file-browser', { selectedFilePath: 'b.ts' });
    await closeTab('s1', tab2.id, { recordClosed: true });
    expect(hasClosedTabs('s1')).toBe(true);

    setDataOwnerGeneration('account-2', 2);
    expect(hasClosedTabs('s1')).toBe(false);
  });

  it('ignores non-restorable kinds without blocking earlier restorable tabs', async () => {
    await ensureHydrated('s1');
    const media = await addTab('s1', 'media-preview', {
      kind: 'image',
      src: 'https://example.com/pic.png',
      name: 'pic.png',
    });
    const terminal = await addTab('s1', 'terminal', { title: 'zsh' });
    const sideChat = await addTab('s1', 'side-chat', { childSessionId: 'child-1' });
    const botGlance = await addTab('s1', 'bot-glance', { botId: 'bot-1' });
    const pluginTask = await addTab('s1', 'plugin-task', { instanceId: 'p1' });
    const bgTasks = await addTab('s1', 'background-tasks', {});

    await closeTab('s1', media.id, { recordClosed: true });
    await closeTab('s1', terminal.id, { recordClosed: true });
    await closeTab('s1', sideChat.id, { recordClosed: true });
    await closeTab('s1', botGlance.id, { recordClosed: true });
    await closeTab('s1', pluginTask.id, { recordClosed: true });
    await closeTab('s1', bgTasks.id, { recordClosed: true });

    expect(getClosedTabCount('s1')).toBe(1);
    const restored = await reopenClosedSidebarTab('s1');
    expect(restored?.kind).toBe('media-preview');
    expect(restored?.state).toEqual({
      kind: 'image',
      src: 'https://example.com/pic.png',
      name: 'pic.png',
    });
  });

  it('strips transient web-browser fields, skips popup/pluginPreview tabs, and enforces URL checks', async () => {
    await ensureHydrated('s1');
    const normal = await addTab('s1', 'web-browser', {
      url: 'https://user:secret@example.com/docs',
      title: 'Docs',
      favicon: 'https://example.com/favicon.ico',
      isAudible: true,
    });
    const popup = await addTab('s1', 'web-browser', {
      url: 'https://accounts.example.com/login',
      title: 'Login',
      favicon: null,
      isAudible: false,
    });
    markPopupSpawnedTab(popup.id);
    const nativePopup = await addTab('s1', 'web-browser', {
      url: 'https://accounts.example.com/oauth',
      title: 'OAuth',
      favicon: null,
      isAudible: false,
      nativePopupSurfaceId: 'surf-1',
    });
    registerNativePopupTab(nativePopup.id, 's1', 'surf-1');
    const pluginPreview = await addTab('s1', 'web-browser', {
      url: 'https://preview.example.com/view',
      title: 'Preview',
      favicon: null,
      isAudible: false,
      pluginPreview: { instanceId: 'plug-1', dataOwnerId: 'owner-1' },
    });
    const unsafe = await addTab('s1', 'web-browser', {
      url: 'javascript:alert(1)',
      title: 'Bad',
      favicon: null,
      isAudible: false,
    });

    await closeTab('s1', normal.id, { recordClosed: true });
    await closeTab('s1', popup.id, { recordClosed: true });
    await closeTab('s1', nativePopup.id, { recordClosed: true });
    await closeTab('s1', pluginPreview.id, { recordClosed: true });
    await closeTab('s1', unsafe.id, { recordClosed: true });

    expect(getClosedTabCount('s1')).toBe(1);
    const restored = await reopenClosedSidebarTab('s1');
    expect(restored?.state).toEqual({
      url: 'https://example.com/docs',
      title: 'Docs',
      favicon: null,
      isAudible: false,
    });

    expect(sanitizeRestorableBrowserUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeRestorableBrowserUrl('data:text/html,hi')).toBeNull();
    expect(sanitizeRestorableBrowserUrl('about:blank#blocked')).toBeNull();
    expect(sanitizeRestorableBrowserUrl('about:blank')).toBe('about:blank');

    recordClosedTab('s1', {
      kind: 'web-browser',
      state: { url: 'javascript:alert(1)', title: 'Injected', favicon: null, isAudible: false },
      index: 0,
      groupId: 'right',
      groupIndex: 0,
      generation: getClosedTabsGeneration(),
    });
    expect(await reopenClosedSidebarTab('s1')).toBeNull();
  });

  it('focuses existing review tab instead of creating a duplicate', async () => {
    await ensureHydrated('s1');
    const review1 = await addTab('s1', 'review', {
      descriptor: { kind: 'unstaged' },
      diffsExpanded: false,
    });
    await closeTab('s1', review1.id, { recordClosed: true });

    const review2 = await addTab('s1', 'review', { descriptor: { kind: 'unstaged' } });
    const fileTab = await addTab('s1', 'file-browser', { selectedFilePath: 'index.ts' });
    await setActiveTab('s1', fileTab.id);

    const restored = await reopenClosedSidebarTab('s1');
    expect(restored?.id).toBe(review2.id);
    expect(getBucket('s1').tabs.filter((t) => t.kind === 'review')).toHaveLength(1);
    expect(getBucket('s1').activeTabId).toBe(review2.id);
    expect(hasClosedTabs('s1')).toBe(false);
  });

  it('restores tab to original position and group, falling back to default group when removed', async () => {
    await ensureHydrated('s1');
    const tabA = await addTab('s1', 'file-browser', { selectedFilePath: 'a.ts' });
    const tabB = await addTab('s1', 'file-browser', { selectedFilePath: 'b.ts' });
    const tabC = await addTab('s1', 'file-browser', { selectedFilePath: 'c.ts' });

    await closeTab('s1', tabB.id, { recordClosed: true });
    const restoredB = await reopenClosedSidebarTab('s1');
    expect(restoredB).not.toBeNull();
    expect(getBucket('s1').tabs.map((t) => t.id)).toEqual([tabA.id, restoredB!.id, tabC.id]);

    const left1 = await addTab('s1', 'file-browser', { selectedFilePath: 'left1.ts' }, { groupId: 'left' });
    const left2 = await addTab('s1', 'file-browser', { selectedFilePath: 'left2.ts' }, { groupId: 'left' });
    await closeTab('s1', left2.id, { recordClosed: true });
    const restoredLeft2 = await reopenClosedSidebarTab('s1');
    expect(restoredLeft2).not.toBeNull();
    expect(getTabGroup(restoredLeft2!.id)).toBe('left');

    await closeTab('s1', restoredLeft2!.id, { recordClosed: true });
    await closeTab('s1', left1.id, { recordClosed: true });
    expect(getBucket('s1').tabs.some((t) => getTabGroup(t.id) === 'left')).toBe(false);

    const fallbackTab = await reopenClosedSidebarTab('s1');
    expect(fallbackTab).not.toBeNull();
    expect(getTabGroup(fallbackTab!.id)).toBe('right');
    expect(getBucket('s1').tabs.at(-1)?.id).toBe(fallbackTab!.id);
  });

  it('preserves record and shows too-many-tabs toast when 20 tabs are already open', async () => {
    await ensureHydrated('s1');
    const closed = await addTab('s1', 'web-browser', { url: 'https://example.com/21', title: '21' });
    await closeTab('s1', closed.id, { recordClosed: true });

    const openedIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const t = await addTab('s1', 'file-browser', { selectedFilePath: `f${i}.ts` });
      openedIds.push(t.id);
    }

    const failed = await reopenClosedSidebarTab('s1');
    expect(failed).toBeNull();
    expect(toastError).toHaveBeenCalledWith('ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS');
    expect(getClosedTabCount('s1')).toBe(1);

    await closeTab('s1', openedIds[0]);
    const retried = await reopenClosedSidebarTab('s1');
    expect(retried?.kind).toBe('web-browser');
    expect((retried?.state as { url: string }).url).toBe('https://example.com/21');
    expect(hasClosedTabs('s1')).toBe(false);
  });

  it('puts record back in order when addTab write fails so user can retry', async () => {
    const ipc = installTabsIpc();
    await ensureHydrated('s1');
    const tab1 = await addTab('s1', 'file-browser', { selectedFilePath: 'first.ts' });
    const tab2 = await addTab('s1', 'file-browser', { selectedFilePath: 'second.ts' });
    await closeTab('s1', tab1.id, { recordClosed: true });
    await closeTab('s1', tab2.id, { recordClosed: true });

    ipc.upsert.mockRejectedValueOnce(createIpcError('INTERNAL', 'sqlite write failed'));
    expect(await reopenClosedSidebarTab('s1')).toBeNull();
    expect(getClosedTabCount('s1')).toBe(2);

    const retriedFirst = await reopenClosedSidebarTab('s1');
    const retriedSecond = await reopenClosedSidebarTab('s1');
    expect((retriedFirst?.state as { selectedFilePath: string }).selectedFilePath).toBe('second.ts');
    expect((retriedSecond?.state as { selectedFilePath: string }).selectedFilePath).toBe('first.ts');
  });

  it('restores two distinct tabs sequentially when triggered twice rapidly', async () => {
    let releaseFirst!: () => void;
    let upsertCalls = 0;
    const ipc = installTabsIpc();
    await ensureHydrated('s1');
    const first = await addTab('s1', 'file-browser', { selectedFilePath: 'one.ts' });
    const second = await addTab('s1', 'file-browser', { selectedFilePath: 'two.ts' });
    await closeTab('s1', first.id, { recordClosed: true });
    await closeTab('s1', second.id, { recordClosed: true });

    ipc.upsert.mockImplementation(async () => {
      upsertCalls += 1;
      if (upsertCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return { ok: true };
    });

    const p1 = reopenClosedSidebarTab('s1');
    const p2 = reopenClosedSidebarTab('s1');
    expect(triggerReopenClosedSidebarTab('s1')).toBe(false);

    await vi.waitFor(() => expect(upsertCalls).toBe(1));
    releaseFirst();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect((r1?.state as { selectedFilePath: string }).selectedFilePath).toBe('two.ts');
    expect((r2?.state as { selectedFilePath: string }).selectedFilePath).toBe('one.ts');
    expect(r1?.id).not.toBe(r2?.id);
    expect(getBucket('s1').tabs).toHaveLength(2);
  });

  it('works identically for remote device-link memory-only sessions and skips single-tab popout windows', async () => {
    sessionDeviceIds.set('remote-s1', 'device-peer-1');
    await ensureHydrated('remote-s1');
    const remoteFile = await addTab('remote-s1', 'file-browser', {
      selectedFilePath: 'remote/readme.md',
    });
    await closeTab('remote-s1', remoteFile.id, { recordClosed: true });

    const visibilityEvents: string[] = [];
    const off = onRequestRightSidebarVisibility((vis) => visibilityEvents.push(vis));
    const restored = await reopenClosedSidebarTab('remote-s1');
    off();
    expect((restored?.state as { selectedFilePath: string }).selectedFilePath).toBe('remote/readme.md');
    expect(visibilityEvents).toEqual(['open']);

    window.history.replaceState({}, '', '?sidebarWindow=1&sidebarTabWindow=1');
    const popoutTab = await addTab('remote-s1', 'web-browser', {
      url: 'https://example.com/popout',
      title: 'Popout',
    });
    await closeTab('remote-s1', popoutTab.id, { recordClosed: true });
    expect(hasClosedTabs('remote-s1')).toBe(false);
  });

  it('does not record or reopen closed tabs for bot group chat sidebar sessions', async () => {
    const groupSessionId = 'bot-group:group-1';
    await ensureHydrated(groupSessionId);
    const groupWeb = await addTab(groupSessionId, 'web-browser', {
      url: 'https://example.com/group-doc',
      title: 'Group Doc',
    });
    await closeTab(groupSessionId, groupWeb.id, { recordClosed: true });
    expect(hasClosedTabs(groupSessionId)).toBe(false);
    expect(getClosedTabCount(groupSessionId)).toBe(0);
    expect(await reopenClosedSidebarTab(groupSessionId)).toBeNull();
    expect(triggerReopenClosedSidebarTab(groupSessionId)).toBe(false);

    await ensureHydrated('s1');
    const normalWeb = await addTab('s1', 'web-browser', {
      url: 'https://example.com/task-doc',
      title: 'Task Doc',
    });
    await closeTab('s1', normalWeb.id, { recordClosed: true });
    expect(hasClosedTabs('s1')).toBe(true);
    const restored = await reopenClosedSidebarTab('s1');
    expect((restored?.state as { url: string }).url).toBe('https://example.com/task-doc');
  });

  it('discards stale close records if cache invalidates or account switches while closeTab awaits IPC', async () => {
    const ipc = installTabsIpc();
    await ensureHydrated('s1');

    let releaseNormalClose!: () => void;
    const tab1 = await addTab('s1', 'web-browser', { url: 'https://example.com/owner-a-1', title: 'A1' });
    ipc.close.mockImplementationOnce(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          releaseNormalClose = () => resolve({ ok: true });
        }),
    );
    const closeNormal = closeTab('s1', tab1.id, { recordClosed: true });
    await vi.waitFor(() => expect(ipc.close).toHaveBeenCalledTimes(1));
    invalidateSessionCaches();
    releaseNormalClose();
    await closeNormal;
    expect(hasClosedTabs('s1')).toBe(false);

    await ensureHydrated('s1');
    let releaseOwnerSwitchClose!: () => void;
    const tab2 = await addTab('s1', 'web-browser', { url: 'https://example.com/owner-a-2', title: 'A2' });
    ipc.close.mockImplementationOnce(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          releaseOwnerSwitchClose = () => resolve({ ok: true });
        }),
    );
    const closeOwnerSwitch = closeTab('s1', tab2.id, { recordClosed: true });
    await vi.waitFor(() => expect(ipc.close).toHaveBeenCalledTimes(2));
    setDataOwnerGeneration('owner-b', 2);
    releaseOwnerSwitchClose();
    await closeOwnerSwitch;
    expect(hasClosedTabs('s1')).toBe(false);

    await ensureHydrated('s1');
    let rejectNotFoundClose!: () => void;
    const tab3 = await addTab('s1', 'web-browser', { url: 'https://example.com/owner-b-3', title: 'B3' });
    ipc.close.mockImplementationOnce(
      () =>
        new Promise<never>((_, reject) => {
          rejectNotFoundClose = () => reject(createIpcError('NOT_FOUND', 'already deleted'));
        }),
    );
    const closeMissing = closeTab('s1', tab3.id, { recordClosed: true });
    await vi.waitFor(() => expect(ipc.close).toHaveBeenCalledTimes(3));
    invalidateSessionCaches();
    rejectNotFoundClose();
    await closeMissing;
    expect(hasClosedTabs('s1')).toBe(false);

    await ensureHydrated('s1');
    let rejectUpsert!: () => void;
    ipc.upsert.mockImplementationOnce(
      () =>
        new Promise<never>((_, reject) => {
          rejectUpsert = () => reject(createIpcError('INTERNAL', 'create failed'));
        }),
    );
    const pendingAdd = addTab('s1', 'file-browser', { selectedFilePath: 'pending.ts' }).catch(
      () => null,
    );
    await vi.waitFor(() => expect(getBucket('s1').tabs).toHaveLength(1));
    const pendingTabId = getBucket('s1').tabs[0].id;
    const closePending = closeTab('s1', pendingTabId, { recordClosed: true });
    invalidateSessionCaches();
    rejectUpsert();
    await Promise.all([pendingAdd, closePending]);
    expect(hasClosedTabs('s1')).toBe(false);
  });

  it('restores tabs in background without revealing or expanding when active session changes mid-reopen', async () => {
    const ipc = installTabsIpc();
    await ensureHydrated('s1');
    const tab1 = await addTab('s1', 'file-browser', { selectedFilePath: 'bg-one.ts' });
    const tab2 = await addTab('s1', 'file-browser', { selectedFilePath: 'bg-two.ts' });
    await closeTab('s1', tab1.id, { recordClosed: true });
    await closeTab('s1', tab2.id, { recordClosed: true });

    const visibilityEvents: Array<{ vis: string; sessionId?: string | null }> = [];
    const revealEvents: Array<{ sessionId: string; tabId: string }> = [];
    const offVis = onRequestRightSidebarVisibility((vis, opts) => {
      visibilityEvents.push({ vis, sessionId: opts.sessionId });
    });
    const offReveal = subscribeRevealSessionTab((sessionId, tabId) => {
      revealEvents.push({ sessionId, tabId });
    });

    try {
      let releaseFirstUpsert!: () => void;
      ipc.upsert.mockImplementationOnce(
        () =>
          new Promise<{ ok: true }>((resolve) => {
            releaseFirstUpsert = () => resolve({ ok: true });
          }),
      );

      setActiveSidebarSessionId('s1');
      const p1 = reopenClosedSidebarTab('s1');
      const p2 = reopenClosedSidebarTab('s1');
      await vi.waitFor(() => expect(releaseFirstUpsert).toBeTypeOf('function'));

      setActiveSidebarSessionId('s2');
      releaseFirstUpsert();

      const [r1, r2] = await Promise.all([p1, p2]);
      expect((r1?.state as { selectedFilePath: string }).selectedFilePath).toBe('bg-two.ts');
      expect((r2?.state as { selectedFilePath: string }).selectedFilePath).toBe('bg-one.ts');
      expect(getBucket('s1').tabs).toHaveLength(2);
      expect(visibilityEvents).toEqual([]);
      expect(revealEvents).toEqual([]);

      const review1 = await addTab('s1', 'review', { descriptor: { kind: 'unstaged' } });
      await closeTab('s1', review1.id, { recordClosed: true });
      const review2 = await addTab('s1', 'review', { descriptor: { kind: 'unstaged' } });
      await setActiveTab('s1', r1!.id);

      let releaseSingletonSetActive!: () => void;
      ipc.setActive.mockImplementationOnce(
        () =>
          new Promise<{ ok: true }>((resolve) => {
            releaseSingletonSetActive = () => resolve({ ok: true });
          }),
      );

      setActiveSidebarSessionId('s1');
      const pSingleton = reopenClosedSidebarTab('s1');
      await vi.waitFor(() => expect(releaseSingletonSetActive).toBeTypeOf('function'));

      setActiveSidebarSessionId('s2');
      releaseSingletonSetActive();

      const focused = await pSingleton;
      expect(focused?.id).toBe(review2.id);
      expect(getBucket('s1').activeTabId).toBe(review2.id);
      expect(visibilityEvents).toEqual([]);
      expect(revealEvents).toEqual([]);
    } finally {
      offVis();
      offReveal();
    }
  });
});
