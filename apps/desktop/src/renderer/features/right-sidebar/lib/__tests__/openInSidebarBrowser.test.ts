// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const messages = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn() }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/toast', () => ({ toast: { error: messages.error } }));
vi.mock('@/lib/logger', async (importOriginal) => {
  const logger = await importOriginal<typeof import('@/lib/logger')>();
  return {
    ...logger,
    createLogger: (scope: string) => scope === 'rightSidebar.pluginPreview'
      ? { ...logger.createLogger(scope), warn: messages.warn }
      : logger.createLogger(scope),
  };
});

vi.mock('../../store', async (importOriginal) => {
  const store = await importOriginal<typeof import('../../store')>();
  return { ...store, addTab: vi.fn(store.addTab), ensureHydrated: vi.fn(store.ensureHydrated) };
});
vi.mock('../../globalTabs', () => ({
  captureSidebarSelection: vi.fn<() => () => boolean>(() => () => true),
  requestRevealSessionTab: vi.fn(),
}));
vi.mock('../sidebarCommands', () => ({
  requestRightSidebarVisibility: vi.fn(),
}));
vi.mock('../detachedSidebarRouting', () => ({
  routeSidebarCommand: vi.fn(async () => 'attached'),
}));

import { captureSidebarSelection, requestRevealSessionTab } from '../../globalTabs';
import { _resetStore, addTab, ensureHydrated, getBucket, patchTabState, reorderTabs, setActiveTab } from '../../store';
import { __setSidebarTabWindowsStateForTest } from '@/lib/sidebarTabWindowState';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { consumeBrowserTabNavigation, peekBrowserTabNavigation } from '../browserTabNavigation';
import { requestRightSidebarVisibility } from '../sidebarCommands';
import { routeSidebarCommand } from '../detachedSidebarRouting';
import { getPendingTabHandoff, trackTabHandoff } from '../tabHosting';
import {
  openPluginPreviewInSidebar,
  openUrlInSidebarBrowser,
  pathToFileUrl,
  fileUrlToAbsPath,
  isLocalHtmlFileUrl,
} from '../openInSidebarBrowser';

describe('pathToFileUrl', () => {
  it('converts a Windows drive path with backslashes', () => {
    expect(pathToFileUrl('E:\\out\\index.html')).toBe('file:///E:/out/index.html');
  });

  it('keeps POSIX absolute paths and encodes spaces', () => {
    expect(pathToFileUrl('/Users/a b/x.html')).toBe('file:///Users/a%20b/x.html');
  });

  it('percent-encodes CJK, # and ? so they cannot become fragment/query', () => {
    expect(pathToFileUrl('E:\\页 面#1.html')).toBe('file:///E:/%E9%A1%B5%20%E9%9D%A2%231.html');
    expect(pathToFileUrl('/tmp/a?b.html')).toBe('file:///tmp/a%3Fb.html');
  });
});

describe('fileUrlToAbsPath / isLocalHtmlFileUrl', () => {
  it('round-trips POSIX paths including spaces', () => {
    expect(fileUrlToAbsPath('file:///Users/a%20b/x.html')).toBe('/Users/a b/x.html');
    expect(isLocalHtmlFileUrl('file:///Users/a%20b/x.html')).toBe(true);
  });

  it('round-trips Windows drive paths', () => {
    expect(fileUrlToAbsPath('file:///E:/out/index.html')).toBe('E:\\out\\index.html');
    expect(isLocalHtmlFileUrl('file:///E:/out/index.htm')).toBe(true);
  });

  it('rejects non-file and non-html URLs', () => {
    expect(fileUrlToAbsPath('https://example.com/x.html')).toBeNull();
    expect(fileUrlToAbsPath('file:///%E0%A4%A.html')).toBeNull();
    expect(isLocalHtmlFileUrl('https://example.com/x.html')).toBe(false);
    expect(isLocalHtmlFileUrl('file:///tmp/notes.md')).toBe(false);
    expect(isLocalHtmlFileUrl('about:blank')).toBe(false);
    expect(isLocalHtmlFileUrl('file:///tmp/preview.xhtml')).toBe(false);
  });

  it('rejects non-local file authorities', () => {
    expect(fileUrlToAbsPath('file://server/share/index.html')).toBeNull();
    expect(isLocalHtmlFileUrl('file://server/share/index.html')).toBe(false);
    expect(fileUrlToAbsPath('file://localhost:8080/tmp/index.html')).toBeNull();
    expect(isLocalHtmlFileUrl('file://localhost:8080/tmp/index.html')).toBe(false);
  });

  it('ignores hash/query when recovering the path', () => {
    expect(fileUrlToAbsPath('file:///tmp/x.html#section')).toBe('/tmp/x.html');
  });
});

describe('openUrlInSidebarBrowser', () => {
  const closeRemotePreview = vi.fn(async (_url: string) => {});
  beforeEach(() => {
    _resetStore();
    __setSidebarTabWindowsStateForTest({});
    setDataOwnerGeneration('owner-a', 1);
    vi.clearAllMocks();
    vi.mocked(routeSidebarCommand).mockResolvedValue('attached');
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { ghosts: { closeRemotePreview } } });
  });

  it('adds a fresh web-browser tab with the canonical initial state, then requests visibility', async () => {
    await openUrlInSidebarBrowser('s1', 'https://example.com/');
    expect(ensureHydrated).toHaveBeenCalledWith('s1');
    expect(vi.mocked(ensureHydrated).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(addTab).mock.invocationCallOrder[0],
    );
    expect(addTab).toHaveBeenCalledWith('s1', 'web-browser', {
      url: 'https://example.com/',
      title: '',
      favicon: null,
      isAudible: false,
    });
    expect(requestRightSidebarVisibility).toHaveBeenCalledWith('open', {
      sessionId: 's1',
      userInitiated: true,
    });
  });

  it('插件 preview 开页(userInitiated:false)照常落标签,但不请求抢焦点', async () => {
    await openUrlInSidebarBrowser('s1', 'https://example.com/', { userInitiated: false });

    expect(routeSidebarCommand).toHaveBeenCalledWith(
      { type: 'open-web-browser', sessionId: 's1', url: 'https://example.com/' },
      { userInitiated: false },
    );
    expect(addTab).toHaveBeenCalled();
    expect(requestRightSidebarVisibility).toHaveBeenCalledWith('open', {
      sessionId: 's1',
      userInitiated: false,
    });
  });

  const previewOptions = (instanceId = 'preview-ghost', reuseExisting = true) => ({
    userInitiated: false,
    pluginPreview: {
      instanceId,
      ...(reuseExisting ? { reuseExisting: true as const } : {}),
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    },
  });

  it('adds one preview for concurrent requests that resolve to the same complete URL', async () => {
    await Promise.all([
      openUrlInSidebarBrowser('s1', 'https://EXAMPLE.com:443/path?q=1#one', previewOptions()),
      openUrlInSidebarBrowser('s1', 'https://example.com/path?q=1#one', previewOptions()),
    ]);
    expect(getBucket('s1').tabs).toHaveLength(1);
  });

  it('focuses a matching plugin tab and opens another after navigation', async () => {
    const url = 'https://example.com/path?q=1#one';
    await openUrlInSidebarBrowser('s1', url, previewOptions('preview-ghost', false));
    const [first] = getBucket('s1').tabs;
    await openUrlInSidebarBrowser('s1', url);
    await openUrlInSidebarBrowser('s1', url, previewOptions());
    expect(getBucket('s1').tabs).toHaveLength(2);
    expect(getBucket('s1').activeTabId).toBe(first.id);

    await patchTabState('s1', first.id, (current) => ({ ...current as object, url: 'https://example.com/path?q=1#two' }));
    await openUrlInSidebarBrowser('s1', url, previewOptions());
    expect(getBucket('s1').tabs).toHaveLength(3);
    expect(getBucket('s1').activeTabId).not.toBe(first.id);
  });

  it('reuses a single plugin slot tab across URL changes, adopts legacy tabs, and queues reload', async () => {
    const legacyUrl = 'http://localhost:8792/_studio/?view=single&preset=iphone&mode=sandbox';
    const wallUrl = 'http://localhost:8792/_studio/?view=wall&preset=iphone&mode=sandbox';
    const nextPortUrl = 'http://localhost:8794/_studio/?game=abc123&view=single&preset=fit&mode=sandbox';

    await openUrlInSidebarBrowser('s1', legacyUrl, previewOptions('_root__taptap-play', true));
    expect(getBucket('s1').tabs).toHaveLength(1);
    const [tab] = getBucket('s1').tabs;

    const slotPreview = (reload = true) => ({
      userInitiated: false,
      pluginPreview: {
        instanceId: '_root__taptap-play',
        reuseExisting: true as const,
        slot: 'studio',
        ...(reload ? { reload: true as const } : {}),
        ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
      },
    });

    await openUrlInSidebarBrowser('s1', wallUrl, slotPreview());
    expect(getBucket('s1').tabs).toHaveLength(1);
    expect(getBucket('s1').activeTabId).toBe(tab.id);
    expect(getBucket('s1').tabs[0].state).toMatchObject({
      url: wallUrl,
      pluginPreview: { instanceId: '_root__taptap-play', dataOwnerId: 'owner-a', slot: 'studio' },
    });
    expect(consumeBrowserTabNavigation(tab.id)).toMatchObject({ url: wallUrl, reloadIfSame: true });

    await openUrlInSidebarBrowser('s1', nextPortUrl, slotPreview(false));
    expect(getBucket('s1').tabs).toHaveLength(1);
    expect(getBucket('s1').tabs[0].state).toMatchObject({ url: nextPortUrl });
    expect(consumeBrowserTabNavigation(tab.id)).toMatchObject({ url: nextPortUrl, reloadIfSame: false });

    await openUrlInSidebarBrowser('s1', nextPortUrl, slotPreview(true));
    expect(getBucket('s1').tabs).toHaveLength(1);
    expect(peekBrowserTabNavigation(tab.id)).toMatchObject({ url: nextPortUrl, reloadIfSame: true });

    await openUrlInSidebarBrowser('s2', legacyUrl, slotPreview());
    expect(getBucket('s1').tabs).toHaveLength(1);
    expect(getBucket('s2').tabs).toHaveLength(1);
    expect(getBucket('s2').tabs[0].id).not.toBe(tab.id);
  });

  it('remembers where a preview asked to pause, moves it with the port, and drops it when no longer asked', async () => {
    const url = 'http://localhost:8792/_studio/?view=single';
    const options = previewOptions('_root__taptap-play');
    const open = (target: string, pauseWhenHidden?: true) => openUrlInSidebarBrowser('s1', target, {
      ...options, pluginPreview: { ...options.pluginPreview, slot: 'studio', ...(pauseWhenHidden ? { pauseWhenHidden } : {}) },
    });
    const identity = () => (getBucket('s1').tabs[0].state as { pluginPreview: object }).pluginPreview;

    await open(url);
    expect(identity()).not.toHaveProperty('pauseOrigin');
    await open(url, true);
    expect(identity()).toMatchObject({ slot: 'studio', pauseOrigin: 'http://localhost:8792' });
    await open('http://localhost:8794/_studio/?view=wall', true);
    expect(identity()).toMatchObject({ slot: 'studio', pauseOrigin: 'http://localhost:8794' });
    await open('http://localhost:8794/_studio/?view=wall');
    expect(identity()).not.toHaveProperty('pauseOrigin');
    expect(getBucket('s1').tabs).toHaveLength(1);

    await openUrlInSidebarBrowser('s2', url, { ...options, pluginPreview: { ...options.pluginPreview, pauseWhenHidden: true } });
    expect(getBucket('s2').tabs[0].state).toMatchObject({ pluginPreview: { pauseOrigin: 'http://localhost:8792' } });
    await openUrlInSidebarBrowser('s2', url);
    expect(getBucket('s2').tabs[1].state).not.toHaveProperty('pluginPreview');
  });

  it('focuses a remote preview that already shows the page and enters through a new one-time address otherwise', async () => {
    const page = 'http://cindy-00112233445566aa.localhost:50001/_studio/?view=single';
    const wall = page.replace('single', 'wall');
    const entry = (n: number) => `http://cindy-00112233445566aa.localhost:50001/__cindy/open/${n}`;
    const preview = (pageUrl: string, reload = false) => ({
      userInitiated: false,
      pluginPreview: {
        instanceId: '_root__taptap-play', slot: 'studio', pageUrl, ...(reload ? { reload: true as const } : {}),
        ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
      },
    });
    await openUrlInSidebarBrowser('s1', entry(1), preview(page));
    const [tab] = getBucket('s1').tabs;
    expect(tab.state).toMatchObject({ url: entry(1) });
    await patchTabState('s1', tab.id, (current) => ({ ...(current as object), url: page }));

    await openUrlInSidebarBrowser('s1', entry(2), preview(page));
    expect(peekBrowserTabNavigation(tab.id)).toBeUndefined();
    expect(getBucket('s1').tabs[0].state).toMatchObject({ url: page });

    await openUrlInSidebarBrowser('s1', entry(3), preview(page, true));
    expect(consumeBrowserTabNavigation(tab.id)).toMatchObject({ url: page, reloadIfSame: true });

    await openUrlInSidebarBrowser('s1', entry(4), preview(wall));
    expect(consumeBrowserTabNavigation(tab.id)).toMatchObject({ url: entry(4), reloadIfSame: false });
    expect(getBucket('s1').tabs).toHaveLength(1);
  });

  it('protects the optimistic URL during persistence and restores the saved URL if the write fails', async () => {
    let failWrite!: (error: Error) => void;
    const blockedWrite = new Promise<void>((_, reject) => { failWrite = reject; });
    const upsert = vi.fn(async () => {});
    window.electronAPI.localDb = { rightSidebarTabs: {
      list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
      upsert,
      setActive: vi.fn(async () => {}),
    } } as unknown as Window['electronAPI']['localDb'];
    const options = previewOptions('_root__taptap-play');
    const preview = { ...options, pluginPreview: { ...options.pluginPreview, slot: 'studio' } };
    const first = 'https://example.com/single';
    const next = 'https://example.com/wall';
    await openUrlInSidebarBrowser('s1', first, preview);
    const [tab] = getBucket('s1').tabs;

    upsert.mockReturnValueOnce(blockedWrite);
    const opening = openUrlInSidebarBrowser('s1', next, preview);
    const rejected = expect(opening).rejects.toThrow('write failed');
    await vi.waitFor(() => expect(getBucket('s1').tabs[0].state).toMatchObject({ url: next }));
    expect(peekBrowserTabNavigation(tab.id)).toMatchObject({ url: next, ready: false });
    const pending = peekBrowserTabNavigation(tab.id);
    await openUrlInSidebarBrowser('s1', next, {
      pluginPreview: { ...preview.pluginPreview, reload: true },
    });
    expect(peekBrowserTabNavigation(tab.id)).toBe(pending);
    expect(consumeBrowserTabNavigation(tab.id)).toBeUndefined();
    failWrite(new Error('write failed'));
    await rejected;
    expect(consumeBrowserTabNavigation(tab.id)).toMatchObject({ url: first, reloadIfSame: false });
    expect(getBucket('s1').tabs[0].state).toMatchObject({ url: first });
  });

  it.each(['saved', 'in flight', 'same-address reload'] as const)(
    'recovers the saved preview after a failed replacement when the previous request is %s',
    async (previousRequest) => {
      let finishPrevious!: () => void;
      const previousWrite = new Promise<void>((resolve) => { finishPrevious = resolve; });
      let failReplacement!: (error: Error) => void;
      const failedWrite = new Promise<void>((_, reject) => { failReplacement = reject; });
      const upsert = vi.fn(async () => {});
      window.electronAPI.localDb = { rightSidebarTabs: {
        list: vi.fn(async () => ({ tabs: [], activeTabId: null })),
        upsert,
        setActive: vi.fn(async () => {}),
      } } as unknown as Window['electronAPI']['localDb'];

      const first = 'https://example.com/initial';
      const previous = previousRequest === 'same-address reload' ? first : 'https://example.com/saved';
      const replacement = 'https://example.com/rejected';
      const options = previewOptions('_root__taptap-play');
      const pluginPreview = { ...options.pluginPreview, slot: 'studio', reload: true as const };
      await openUrlInSidebarBrowser('s1', first, { pluginPreview });
      const [tab] = getBucket('s1').tabs;

      if (previousRequest === 'in flight') upsert.mockReturnValueOnce(previousWrite);
      const preparing = openUrlInSidebarBrowser('s1', previous, { pluginPreview });
      if (previousRequest !== 'in flight') await preparing;
      else await vi.waitFor(() => expect(peekBrowserTabNavigation(tab.id)).toMatchObject({ url: previous, ready: false }));

      upsert.mockReturnValueOnce(failedWrite);
      const failure = expect(openUrlInSidebarBrowser('s1', replacement, { pluginPreview })).rejects.toThrow('replacement failed');
      await vi.waitFor(() => expect(peekBrowserTabNavigation(tab.id)).toMatchObject({ url: replacement, ready: false }));
      finishPrevious();
      await preparing;
      failReplacement(new Error('replacement failed'));
      await failure;
      expect(getBucket('s1').tabs[0].state).toMatchObject({ url: previous });
      expect(consumeBrowserTabNavigation(tab.id)).toMatchObject({
        url: previous,
        ...(previousRequest === 'same-address reload' ? { reloadIfSame: true } : {}),
      });
    },
  );

  it('routes changed URLs and repeated reloads to the assigned tab window', async () => {
    const options = previewOptions('_root__taptap-play');
    const pluginPreview = { ...options.pluginPreview, slot: 'studio', reload: true as const };
    const first = 'https://example.com/single';
    const next = 'https://example.com/wall';
    await openUrlInSidebarBrowser('s1', first, { pluginPreview });
    const [tab] = getBucket('s1').tabs;
    __setSidebarTabWindowsStateForTest({
      [tab.id]: { windowId: 'popup', sessionId: 's1', open: true },
    });
    const focus = vi.fn(async () => true);
    window.electronAPI.sidebarTabWindow = { focus } as unknown as Window['electronAPI']['sidebarTabWindow'];
    for (const url of [next, next]) {
      await expect(openUrlInSidebarBrowser('s1', url, { pluginPreview })).resolves.toBe('routed');
      expect(focus).toHaveBeenLastCalledWith(tab.id, {
        userInitiated: false,
        statePatch: { pluginPreviewNavigation: { sessionId: 's1', url, pluginPreview } },
      });
    }
    expect(focus).toHaveBeenCalledTimes(2);
    expect(peekBrowserTabNavigation(tab.id)).toBeUndefined();
    expect(getBucket('s1').tabs).toEqual([tab]);
  });

  it('routes enabling and clearing background pause to a popped-out preview reused by URL', async () => {
    const { pluginPreview } = previewOptions('_root__taptap-play');
    const sessionId = 's1';
    const url = 'https://example.com/play';
    await openUrlInSidebarBrowser(sessionId, url, { pluginPreview });
    const [tab] = getBucket(sessionId).tabs;
    __setSidebarTabWindowsStateForTest({
      [tab.id]: { windowId: 'popup', sessionId, open: true },
    });
    const focus = vi.fn(async () => true);
    window.electronAPI.sidebarTabWindow = { focus } as unknown as Window['electronAPI']['sidebarTabWindow'];
    vi.mocked(requestRightSidebarVisibility).mockClear();

    const enablingPause = { ...pluginPreview, pauseWhenHidden: true as const };
    for (const preview of [enablingPause, pluginPreview]) {
      await expect(openUrlInSidebarBrowser(sessionId, url, { pluginPreview: preview })).resolves.toBe('routed');
      expect(focus).toHaveBeenLastCalledWith(tab.id, {
        userInitiated: false,
        statePatch: { pluginPreviewNavigation: { sessionId, url, pluginPreview: preview } },
      });
    }
    expect(focus).toHaveBeenCalledTimes(2);
    expect(requestRightSidebarVisibility).toHaveBeenCalledTimes(2);
    expect(peekBrowserTabNavigation(tab.id)).toBeUndefined();
    expect(getBucket(sessionId).tabs).toEqual([tab]);
  });

  it.each(['opened', 'failed'] as const)('routes a preview arriving during a popout after the window has %s', async (result) => {
    const { pluginPreview: preview } = previewOptions('_root__taptap-play');
    const pluginPreview = { ...preview, slot: 'studio', reload: true as const };
    const initial = 'https://example.com/initial';
    const next = 'https://example.com/updated';
    await openUrlInSidebarBrowser('s1', initial, { pluginPreview });
    const [tab] = getBucket('s1').tabs;
    const focus = vi.fn(async () => true);
    window.electronAPI.sidebarTabWindow = { focus } as unknown as Window['electronAPI']['sidebarTabWindow'];
    let finishPopout!: () => void;
    const barrier = new Promise<void>((resolve) => { finishPopout = resolve; });
    const popout = trackTabHandoff(tab.id, async () => {
      await barrier;
      if (result === 'failed') throw new Error('window failed to open');
      __setSidebarTabWindowsStateForTest({ [tab.id]: { windowId: 'popup', sessionId: 's1', open: true } });
    });
    const settled = Promise.allSettled([popout]);
    vi.mocked(ensureHydrated).mockClear();
    const updating = openUrlInSidebarBrowser('s1', next, { pluginPreview });

    await vi.waitFor(() => expect(ensureHydrated).toHaveBeenCalledWith('s1'));
    expect(focus).not.toHaveBeenCalled();
    expect(getBucket('s1').tabs).toEqual([tab]);
    finishPopout();
    await settled;

    if (result === 'opened') {
      await expect(updating).resolves.toBe('routed');
      expect(focus).toHaveBeenCalledWith(tab.id, {
        userInitiated: false,
        statePatch: { pluginPreviewNavigation: { sessionId: 's1', url: next, pluginPreview } },
      });
    } else {
      await expect(updating).resolves.toBe('opened');
      expect(focus).not.toHaveBeenCalled();
      expect(getBucket('s1').tabs[0]).toMatchObject({ id: tab.id, state: { url: next } });
    }
  });

  it.each([false, true])('runs the next handoff after a pending return settles, failed=%s', async (fails) => {
    const tabId = 'returning-tab';
    let finishReturn!: () => void;
    let finishPopout!: () => void;
    const returning = trackTabHandoff(tabId, () => new Promise<void>((resolve, reject) => {
      finishReturn = () => fails ? reject(new Error('return failed')) : resolve();
    }));
    const settled = Promise.allSettled([returning]);
    const popout = vi.fn(() => new Promise<void>((resolve) => { finishPopout = resolve; }));
    const popped = trackTabHandoff(tabId, popout);
    expect(popout).not.toHaveBeenCalled();
    expect(getPendingTabHandoff(tabId)).toBe(popped);

    finishReturn();
    await settled;
    expect(popout).toHaveBeenCalledOnce();
    expect(getPendingTabHandoff(tabId)).toBe(popped);
    finishPopout();
    await popped;
    expect(getPendingTabHandoff(tabId)).toBeUndefined();
  });

  it('reuses the claimed popped-out tab and opens only one tab for a concurrent competing slot', async () => {
    const options = previewOptions('_root__taptap-play');
    const start = 'https://example.com/legacy';
    await openUrlInSidebarBrowser('s1', start, options);
    const [legacy] = getBucket('s1').tabs;
    __setSidebarTabWindowsStateForTest({
      [legacy.id]: { windowId: 'popup', sessionId: 's1', open: true },
    });
    const focus = vi.fn(async (_tabId, opts) =>
      opts.statePatch.pluginPreviewNavigation.pluginPreview.slot === 'alpha' ? true : 'preview-slot-conflict',
    );
    window.electronAPI.sidebarTabWindow = { focus } as unknown as Window['electronAPI']['sidebarTabWindow'];
    const open = (slot: string, url: string) =>
      openUrlInSidebarBrowser('s1', url, { pluginPreview: { ...options.pluginPreview, slot } });

    await expect(Promise.all([
      open('alpha', 'https://example.com/alpha'),
      open('beta', 'https://example.com/beta'),
      open('beta', 'https://example.com/beta-next'),
    ])).resolves.toEqual(['routed', 'opened', 'opened']);
    expect(getBucket('s1').tabs).toMatchObject([
      { id: legacy.id, state: { url: start } },
      { state: { url: 'https://example.com/beta-next', pluginPreview: { slot: 'beta' } } },
    ]);
  });

  it('matches the published popup claim even after another unslotted tab is selected and reordered', async () => {
    const options = previewOptions('_root__taptap-play');
    const oldUrl = 'https://example.com/legacy';
    const sessionId = 's1';
    await openUrlInSidebarBrowser(sessionId, oldUrl, options);
    await openUrlInSidebarBrowser(sessionId, 'https://example.com/legacy-popup', options);
    const [other, popped] = getBucket(sessionId).tabs;
    const entry = { windowId: 'popup', sessionId, open: true };
    __setSidebarTabWindowsStateForTest({ [popped.id]: entry });
    const { instanceId, ownerStamp } = options.pluginPreview;
    const previewSlot = { instanceId, ownerStamp, slot: 'alpha' };
    const focus = vi.fn(async (_tabId: string) => {
      __setSidebarTabWindowsStateForTest({ [popped.id]: { ...entry, previewSlot } });
      return true;
    });
    window.electronAPI.sidebarTabWindow = { focus } as unknown as Window['electronAPI']['sidebarTabWindow'];
    const open = (url: string) => openUrlInSidebarBrowser(sessionId, url, { pluginPreview: previewSlot });
    await expect(open('https://example.com/first')).resolves.toBe('routed');

    await setActiveTab(sessionId, other.id);
    await reorderTabs(sessionId, [popped.id, other.id]);
    await expect(open('https://example.com/latest')).resolves.toBe('routed');
    expect(focus.mock.calls.map(([tabId]) => tabId)).toEqual([popped.id, popped.id]);
    expect(getBucket(sessionId).tabs).toEqual([popped, other]);
  });

  it('keeps one tab for concurrent slot preview requests in the same session', async () => {
    const slotPreview = {
      userInitiated: false,
      pluginPreview: {
        instanceId: '_root__taptap-play',
        reuseExisting: true as const,
        slot: 'studio',
        reload: true as const,
        ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
      },
    };
    await Promise.all([
      openUrlInSidebarBrowser('s1', 'http://localhost:8792/_studio/?view=single', slotPreview),
      openUrlInSidebarBrowser('s1', 'http://localhost:8792/_studio/?view=wall', slotPreview),
    ]);
    expect(getBucket('s1').tabs).toHaveLength(1);
    expect(getBucket('s1').tabs[0].state).toMatchObject({
      url: 'http://localhost:8792/_studio/?view=wall',
    });
  });

  it('keeps instance, task and account boundaries', async () => {
    const url = 'https://example.com/';
    await openUrlInSidebarBrowser('s1', url, previewOptions());
    await openUrlInSidebarBrowser('s1', url, previewOptions('other-ghost'));
    await openUrlInSidebarBrowser('s2', url, previewOptions());
    setDataOwnerGeneration('owner-b', 2);
    await openUrlInSidebarBrowser('s1', url, previewOptions());
    expect(getBucket('s1').tabs).toHaveLength(2);
    expect(getBucket('s2').tabs).toHaveLength(1);
  });

  it('does not write a tab when the account changes while its sidebar is loading', async () => {
    vi.mocked(ensureHydrated).mockImplementationOnce(async () => {
      setDataOwnerGeneration('owner-b', 2);
    });
    await openUrlInSidebarBrowser('s1', 'https://example.com/', previewOptions());
    expect(addTab).not.toHaveBeenCalled();
    expect(requestRightSidebarVisibility).not.toHaveBeenCalled();
  });

  it.each([false, true])('releases a task-canceled preview while hydrating its sidebar (forwarded=%s)', async (forwarded) => {
    const preview = { ...previewOptions().pluginPreview, remoteCard: 'relay' as const };
    const url = 'http://127.0.0.1:5555/relay/';
    let current = true;
    vi.mocked(ensureHydrated).mockImplementationOnce(async () => { current = false; });
    const result = await openPluginPreviewInSidebar('s1', url, preview, {
      ...(forwarded ? { forwarded: true } : {}), isCurrent: () => current,
    });
    expect(result).toBe('stale-context');
    expect(addTab).not.toHaveBeenCalled();
    expect(closeRemotePreview).toHaveBeenCalledExactlyOnceWith(url);
    expect(requestRightSidebarVisibility).not.toHaveBeenCalled();
  });

  it('rolls back the newly created tab if the task leaves before delivery completes', async () => {
    const preview = { ...previewOptions().pluginPreview, remoteCard: 'relay' as const };
    const url = 'http://127.0.0.1:5555/relay/';
    let current = true;
    const createTab = vi.mocked(addTab).getMockImplementation()!;
    vi.mocked(addTab).mockImplementationOnce(async (...args) => {
      const tab = await createTab(...args);
      current = false;
      return tab;
    });
    await expect(openPluginPreviewInSidebar('s1', url, preview, { isCurrent: () => current })).resolves.toBe('stale-context');
    expect(getBucket('s1').tabs).toEqual([]);
    expect(closeRemotePreview).toHaveBeenCalledExactlyOnceWith(url);
    expect(requestRightSidebarVisibility).not.toHaveBeenCalled();
  });

  it('lets the receiving window settle a forwarded preview even when the sender leaves', async () => {
    const preview = { ...previewOptions().pluginPreview, remoteCard: 'relay' as const };
    const url = 'http://127.0.0.1:5555/relay/';
    let current = true;
    vi.mocked(routeSidebarCommand).mockImplementationOnce(async () => {
      current = false;
      return 'routed';
    });
    await expect(openPluginPreviewInSidebar('s1', url, preview, { isCurrent: () => current })).resolves.toBe('routed');
    expect(addTab).not.toHaveBeenCalled();
    expect(closeRemotePreview).not.toHaveBeenCalled();
    expect(requestRightSidebarVisibility).not.toHaveBeenCalled();
  });

  it('does not request visibility when addTab rejects (caller surfaces the error)', async () => {
    vi.mocked(addTab).mockRejectedValueOnce(new Error('boom'));
    await expect(openUrlInSidebarBrowser('s1', 'https://example.com/')).rejects.toThrow('boom');
    expect(requestRightSidebarVisibility).not.toHaveBeenCalled();
  });

  it('reports a full sidebar as a failed plugin preview and limits duplicate diagnostics', async () => {
    await ensureHydrated('s1');
    for (let index = 0; index < 20; index++) {
      await addTab('s1', 'web-browser', { url: `https://example.com/${index}` });
    }
    const pluginPreview = { ...previewOptions().pluginPreview, remoteCard: 'relay' as const };
    const url = 'http://127.0.0.1:5555/preview/';
    await expect(openPluginPreviewInSidebar('s1', url, pluginPreview, { forwarded: true })).resolves.toBe('failed');
    await expect(openPluginPreviewInSidebar('s1', url, pluginPreview)).resolves.toBe('failed');

    expect(getBucket('s1').tabs).toHaveLength(20);
    expect(closeRemotePreview.mock.calls).toEqual([[url], [url]]);
    expect(requestRightSidebarVisibility).not.toHaveBeenCalled();
    expect(messages.error.mock.calls).toEqual([
      ['ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS'],
      ['ipcError.RIGHT_SIDEBAR_TOO_MANY_TABS'],
    ]);
    expect(messages.warn.mock.calls).toEqual([
      ['preview open failed', { stage: 'sidebar', code: 'RIGHT_SIDEBAR_TOO_MANY_TABS' }],
    ]);
  });

  it('routes detached open to the sidebar window without touching the main renderer store', async () => {
    vi.mocked(routeSidebarCommand).mockResolvedValueOnce('routed');

    await openUrlInSidebarBrowser('remote-lead', 'https://example.com/');

    expect(routeSidebarCommand).toHaveBeenCalledWith(
      {
        type: 'open-web-browser',
        sessionId: 'remote-lead',
        url: 'https://example.com/',
      },
      { userInitiated: true },
    );
    expect(ensureHydrated).not.toHaveBeenCalled();
    expect(addTab).not.toHaveBeenCalled();
    expect(requestRightSidebarVisibility).toHaveBeenCalledWith('open', {
      sessionId: 'remote-lead',
      userInitiated: true,
    });
  });

  it.each(['queued', 'stale-context'] as const)(
    'does not write local state or request visibility for %s',
    async (routeResult) => {
      vi.mocked(routeSidebarCommand).mockResolvedValueOnce(routeResult);
      await openUrlInSidebarBrowser('stale', 'https://example.com/');

      expect(ensureHydrated).not.toHaveBeenCalled();
      expect(addTab).not.toHaveBeenCalled();
      expect(requestRightSidebarVisibility).not.toHaveBeenCalled();
    },
  );

  it('reveals a newly opened browser tab in attached mode and skips late reveals after selection change', async () => {
    vi.mocked(requestRevealSessionTab).mockClear();
    await openUrlInSidebarBrowser('attached-browser', 'https://example.com/');
    const tabId = getBucket('attached-browser').tabs[0]!.id;
    expect(requestRevealSessionTab).toHaveBeenCalledExactlyOnceWith('attached-browser', tabId);

    vi.mocked(requestRevealSessionTab).mockClear();
    let current = true;
    const route = Promise.withResolvers<'attached'>();
    vi.mocked(captureSidebarSelection).mockReturnValueOnce(() => current);
    vi.mocked(routeSidebarCommand).mockReturnValueOnce(route.promise);
    const pending = openUrlInSidebarBrowser('attached-browser-late', 'https://example.com/late');
    current = false;
    route.resolve('attached');
    await pending;
    expect(requestRevealSessionTab).not.toHaveBeenCalled();

    await openUrlInSidebarBrowser('attached-browser-stale', 'https://example.com/stale', {
      isRevealCurrent: () => false,
    });
    expect(requestRevealSessionTab).not.toHaveBeenCalled();
  });
});
