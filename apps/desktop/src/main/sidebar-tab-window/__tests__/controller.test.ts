import type { SidebarTabWindowAssignmentPayload } from '../../../shared/sidebarTabWindow.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, WebContents } from 'electron';

import type {
  SidebarTabReturnedPayload,
  SidebarTabWindowsState,
} from '../../../shared/sidebarTabWindow.js';
import {
  SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL,
  SIDEBAR_TAB_WINDOW_CLOSE_REQUESTED_CHANNEL,
  SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL,
  SIDEBAR_TAB_WINDOW_VISIBILITY_CHANGED_CHANNEL,
} from '../../../shared/sidebarTabWindow.js';
import {
  SidebarTabWindowsController,
  type SidebarTabWindowsControllerDeps,
} from '../controller.js';

interface FakeWindow {
  on: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  isMinimized: () => boolean;
  isVisible: () => boolean;
  isDestroyed: () => boolean;
  webContents: {
    id: number;
    on: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    isDestroyed: () => boolean;
  };
  emitWindowEvent: (event: string, ...args: unknown[]) => void;
  emitWebContentsEvent: (event: string, ...args: unknown[]) => void;
}

let nextId = 1;
function fakeWindow(): FakeWindow {
  const id = nextId++;
  const winListeners = new Map<string, (...args: unknown[]) => void>();
  const wcListeners = new Map<string, (...args: unknown[]) => void>();
  let destroyed = false;
  let visible = false;
  const win: FakeWindow = {
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      winListeners.set(event, cb);
    }),
    close: vi.fn(() => {
      let prevented = false;
      winListeners.get('close')?.({
        preventDefault: () => {
          prevented = true;
        },
      });
      if (prevented) return;
      destroyed = true;
      visible = false;
      winListeners.get('closed')?.();
    }),
    destroy: vi.fn(() => {
      destroyed = true;
      visible = false;
      winListeners.get('closed')?.();
    }),
    hide: vi.fn(() => {
      visible = false;
    }),
    show: vi.fn(() => {
      visible = true;
    }),
    focus: vi.fn(),
    restore: vi.fn(),
    isMinimized: () => false,
    isVisible: () => visible,
    isDestroyed: () => destroyed,
    webContents: {
      id,
      send: vi.fn(),
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        wcListeners.set(event, cb);
      }),
      isDestroyed: () => destroyed,
    },
    emitWindowEvent: (event, ...args) => {
      if (event === 'hide') visible = false;
      if (event === 'show') visible = true;
      winListeners.get(event)?.(...args);
    },
    emitWebContentsEvent: (event, ...args) => wcListeners.get(event)?.(...args),
  };
  return win;
}

function makeHarness(extra: Partial<SidebarTabWindowsControllerDeps> = {}) {
  let quitting = false;
  const created: FakeWindow[] = [];
  const broadcasts: SidebarTabWindowsState[] = [];
  const sends: Array<{ winId: number; channel: string; payload: unknown }> = [];
  const returned: SidebarTabReturnedPayload[] = [];
  const events: string[] = [];
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const deps: SidebarTabWindowsControllerDeps = {
    createWindow: () => {
      const win = fakeWindow();
      const origClose = win.close;
      win.close = vi.fn(() => {
        events.push(`close:${win.webContents.id}`);
        origClose();
      });
      const origDestroy = win.destroy;
      win.destroy = vi.fn(() => {
        events.push(`destroy:${win.webContents.id}`);
        origDestroy();
      });
      created.push(win);
      return win as unknown as BrowserWindow;
    },
    broadcastState: (state) => {
      events.push('broadcast');
      broadcasts.push(state);
    },
    sendToWindow: (win, channel, payload) => {
      const winId = (win as unknown as FakeWindow).webContents.id;
      events.push(`send:${channel}:${winId}`);
      sends.push({ winId, channel, payload });
    },
    notifyTabReturned: (payload) => {
      returned.push(payload);
    },
    isQuitting: () => quitting,
    log,
    ...extra,
  };
  const controller = new SidebarTabWindowsController(deps);
  return {
    controller,
    created,
    broadcasts,
    sends,
    returned,
    events,
    log,
    setQuitting: (value: boolean) => {
      quitting = value;
    },
    wc: (win: FakeWindow) => win.webContents as unknown as WebContents,
  };
}

const request = (tabId: string, sessionId: string | null = 's1') => ({
  tabId,
  sessionId,
  context: { workdir: '/repo', remoteHostId: null, deviceLinkDeviceId: null },
  handoff: null,
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('SidebarTabWindowsController', () => {
  it('prewarms a hidden spare and only shows it after the assigned tab presents content', () => {
    const h = makeHarness();
    h.controller.prewarm();
    expect(h.created).toHaveLength(1);
    const spare = h.created[0];
    expect(spare.show).not.toHaveBeenCalled();
    expect(spare.focus).not.toHaveBeenCalled();
    h.controller.markRendererReady(h.wc(spare));
    expect(h.controller.getState()).toEqual({});

    h.controller.open(request('tab-a'));
    expect(h.created).toHaveLength(1);
    const assigned = h.sends.find((s) => s.channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL);
    expect(assigned?.payload).toMatchObject({
      windowId: 'w1',
      sessionId: 's1',
      tabs: [{ tabId: 'tab-a', sessionId: 's1' }],
    });
    expect(h.controller.getState()).toEqual({
      'tab-a': { windowId: 'w1', sessionId: 's1', open: true },
    });
    expect(spare.show).not.toHaveBeenCalled();
    h.controller.markPresentationReady(h.wc(spare));
    expect(spare.show).toHaveBeenCalledOnce();
    expect(spare.focus).toHaveBeenCalledOnce();
    expect(
      h.sends.some(
        (s) =>
          s.channel === SIDEBAR_TAB_WINDOW_VISIBILITY_CHANGED_CHANNEL &&
          (s.payload as { visible: boolean }).visible === true,
      ),
    ).toBe(true);
    expect(h.controller.getWebContentsForTab('tab-a')).toBe(h.wc(spare));
    expect(h.controller.isTabPoppedOut('tab-a')).toBe(true);

    vi.advanceTimersByTime(2_000);
    expect(h.created).toHaveLength(2);
    expect(h.created[1].show).not.toHaveBeenCalled();
  });

  it('cold-opens when no spare exists and delivers the assignment once the shell mounts', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    expect(h.created).toHaveLength(1);
    const win = h.created[0];
    expect(h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL)).toHaveLength(
      0,
    );
    h.controller.markRendererReady(h.wc(win));
    expect(h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL)).toHaveLength(
      1,
    );
    expect(h.controller.getAssignment(h.wc(win))).toMatchObject({
      tabs: [{ tabId: 'tab-a', sessionId: 's1' }],
    });
    expect(win.show).not.toHaveBeenCalled();

    h.controller.markPresentationReady(h.wc(win));
    expect(win.webContents.send).toHaveBeenCalledWith('window-hidden-change', false);

    h.controller.open(request('tab-a'));
    expect(h.created).toHaveLength(1);
    expect(win.focus).toHaveBeenCalledTimes(2);
  });

  it('sends the target tab selection to its host without native focus for background requests', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));
    h.controller.open({ ...request('tab-b'), targetWindowId: h.controller.getState()['tab-a'].windowId });
    win.focus.mockClear(); win.show.mockClear();
    h.controller.focus('tab-a', { userInitiated: false });
    expect(h.sends.at(-1)).toMatchObject({ channel: SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL, payload: { revealTabId: 'tab-a' } });
    expect(win.focus).not.toHaveBeenCalled();
    expect(win.show).not.toHaveBeenCalled();
  });

  it('reveals a hidden pop-out for explicit navigate without marking it user-initiated', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));
    win.emitWindowEvent('hide');
    win.show.mockClear();
    win.focus.mockClear();
    expect(h.controller.focus('tab-a', { userInitiated: false, navigate: true })).toBe(true);
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(h.sends.filter(({ channel }) => channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL).at(-1)).toMatchObject({
      channel: SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL,
      payload: { revealTabId: 'tab-a' },
    });
  });

  it('updates a hidden preview host without showing it and rejects stale tab ownership', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));
    win.emitWindowEvent('hide');
    win.show.mockClear();
    win.focus.mockClear();

    const preview = {
      sessionId: 's1', url: 'http://localhost:8792/wall',
      pluginPreview: {
        instanceId: '_root__taptap-play', slot: 'studio', reload: true as const,
        ownerStamp: { dataOwnerId: 'user-a', ownerGeneration: 1 },
      },
    };
    const update = (sessionId: string) => h.controller.focus('tab-a', {
      userInitiated: false, statePatch: { pluginPreviewNavigation: { ...preview, sessionId } },
    });
    expect(update('s2')).toBe(false);
    expect(update('s1')).toBe(true);
    expect(h.sends.at(-1)).toMatchObject({
      channel: SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL,
      payload: { revealTabId: 'tab-a', revealStatePatch: { pluginPreviewNavigation: preview } },
    });
    expect(h.controller.getState()['tab-a']?.open).toBe(false);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
  });

  it('tracks topicKey across open/adoptTab, delivers focus statePatch, and revives a hidden popped-out window', () => {
    const h = makeHarness();
    h.controller.open({
      ...request('tab-topic', 'bot-group:g1'),
      topicKey: 'group-thread:g1:root-1',
    });
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));

    expect(h.controller.getState()['tab-topic']).toMatchObject({
      sessionId: 'bot-group:g1',
      open: true,
      topicKey: 'group-thread:g1:root-1',
    });

    h.controller.adoptTab(
      h.wc(win),
      'tab-topic-2',
      'bot-group:g1',
      null,
      'group-thread:g1:root-2',
    );
    expect(h.controller.getState()['tab-topic-2']).toMatchObject({
      sessionId: 'bot-group:g1',
      open: true,
      topicKey: 'group-thread:g1:root-2',
    });

    win.emitWindowEvent('hide');
    win.show.mockClear();
    win.focus.mockClear();
    h.controller.focus('tab-topic-2', {
      userInitiated: true,
      statePatch: { focusMessageId: 'm-9', focusNonce: 42 },
    });
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(h.sends.at(-2)).toMatchObject({
      channel: SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL,
      payload: {
        revealTabId: 'tab-topic-2',
        revealStatePatch: { focusMessageId: 'm-9', focusNonce: 42 },
      },
    });
    expect(h.controller.getState()['tab-topic-2']?.open).toBe(true);

    h.controller.closeForTab('tab-topic-2');
    expect(h.controller.getState()['tab-topic-2']).toBeUndefined();
  });

  it('retains focus revealTabId and statePatch while a cold window is still pendingOpen', () => {
    const h = makeHarness();
    h.controller.open({
      ...request('tab-cold', 'bot-group:g2'),
      topicKey: 'group-thread:g2:root-1',
    });
    const win = h.created[0];
    h.controller.focus('tab-cold', {
      userInitiated: true,
      statePatch: { focusMessageId: 'reply-3', focusNonce: 99 },
    });
    expect(win.show).not.toHaveBeenCalled();
    h.controller.markRendererReady(h.wc(win));
    expect(h.sends.at(-1)).toMatchObject({
      channel: SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL,
      payload: {
        revealTabId: 'tab-cold',
        revealStatePatch: { focusMessageId: 'reply-3', focusNonce: 99 },
      },
    });
  });

  it('delivers each hosted preview update after renderer readiness and preserves the pending focus', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    const targetWindowId = h.controller.getState()['tab-a'].windowId;
    for (const tabId of ['tab-b', 'tab-removed']) {
      h.controller.open({ ...request(tabId), targetWindowId });
    }
    const navigate = (tabId: string, url: string) => h.controller.focus(tabId, {
      userInitiated: false,
      statePatch: { pluginPreviewNavigation: {
        sessionId: 's1', url,
        pluginPreview: {
          instanceId: '_root__taptap-play', slot: 'studio',
          ownerStamp: { dataOwnerId: 'user-a', ownerGeneration: 1 },
        },
      } },
    });
    expect(navigate('tab-a', 'http://localhost/old')).toBe(true);
    h.controller.focus('tab-b', { statePatch: { focusMessageId: 'focus' } });
    expect(navigate('tab-b', 'http://localhost/b')).toBe(true);
    expect(navigate('tab-a', 'http://localhost/a')).toBe(true);
    expect(navigate('tab-removed', 'http://localhost/removed')).toBe(true);
    h.controller.closeForTab('tab-removed');

    expect(h.controller.getAssignment(h.wc(win))?.revealTabId).toBeUndefined();
    h.controller.markRendererReady(h.wc(win));
    h.controller.markRendererReady(h.wc(win));
    const assignments = h.sends.filter(({ channel }) => channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL);
    expect(assignments).toMatchObject([
      { payload: { revealTabId: 'tab-b', revealStatePatch: { pluginPreviewNavigation: { url: 'http://localhost/b' } } } },
      { payload: { revealTabId: 'tab-a', revealStatePatch: { pluginPreviewNavigation: { url: 'http://localhost/a' } } } },
      { payload: { revealTabId: 'tab-b', revealStatePatch: { focusMessageId: 'focus' } } },
    ]);
  });

  it.each([false, true])('keeps a preview tab bound to one slot when rendererReady=%s', (ready) => {
    const h = makeHarness();
    h.controller.open(request('tab-legacy'));
    const win = h.created[0];
    if (ready) h.controller.markRendererReady(h.wc(win));
    const send = (slot: string, url: string) => h.controller.focus('tab-legacy', {
      userInitiated: false, statePatch: { pluginPreviewNavigation: {
        sessionId: 's1', url,
        pluginPreview: {
          instanceId: '_root__taptap-play', slot,
          ownerStamp: { dataOwnerId: 'user-a', ownerGeneration: 1 },
        },
      } },
    });
    expect(send('alpha', 'http://localhost/first')).toBe(true);
    expect(h.broadcasts.at(-1)?.['tab-legacy']?.previewSlot).toEqual({
      instanceId: '_root__taptap-play', slot: 'alpha',
      ownerStamp: { dataOwnerId: 'user-a', ownerGeneration: 1 },
    });
    const published = h.broadcasts.length;
    expect(send('beta', 'http://localhost/other')).toBe('preview-slot-conflict');
    expect(send('alpha', 'http://localhost/latest')).toBe(true);
    expect(h.broadcasts).toHaveLength(published);
    if (!ready) h.controller.markRendererReady(h.wc(win));
    const previews = h.sends.filter(({ payload }) =>
      (payload as SidebarTabWindowAssignmentPayload | undefined)?.revealStatePatch?.pluginPreviewNavigation,
    );
    expect(previews).toHaveLength(ready ? 2 : 1);
    expect(previews.at(-1)).toMatchObject({
      payload: { revealStatePatch: { pluginPreviewNavigation: { url: 'http://localhost/latest' } } },
    });
  });

  it.each([false, true])('holds only the latest preview while a tab returns, canceled=%s', (cancel) => {
    const h = makeHarness();
    h.controller.open(request('preview'));
    const win = h.created[0];
    const windowId = h.controller.getState().preview.windowId;
    h.controller.open({ ...request('sibling'), targetWindowId: windowId });
    h.controller.markRendererReady(h.wc(win));
    h.controller.setReturning('preview', true);
    const send = (url: string) => h.controller.focus('preview', { statePatch: { pluginPreviewNavigation: {
      url, sessionId: 's1',
      pluginPreview: { instanceId: 'play', slot: 'studio', ownerStamp: { dataOwnerId: 'user', ownerGeneration: 1 } },
    } } });
    expect(send('http://localhost/first')).toBe(true);
    expect(send('http://localhost/latest')).toBe(true);
    const pushedPreviews = () => h.sends.filter(({ payload }) =>
      (payload as SidebarTabWindowAssignmentPayload | undefined)?.revealStatePatch?.pluginPreviewNavigation);
    expect(pushedPreviews()).toHaveLength(0);

    if (cancel) {
      h.controller.setReturning('preview', false);
      expect(pushedPreviews()).toHaveLength(1);
      expect(pushedPreviews()[0].payload).toMatchObject({
        revealStatePatch: { pluginPreviewNavigation: { url: 'http://localhost/latest' } },
      });
    } else {
      h.controller.mergeBack(h.wc(win), 'preview', null);
      expect(h.returned).toMatchObject([{
        tabId: 'preview', reason: 'merge', preview: { url: 'http://localhost/latest', sessionId: 's1' },
      }]);
      expect(h.controller.getState()).toHaveProperty('sibling');
      expect(pushedPreviews()).toHaveLength(0);
    }
  });

  it('returns the tab to the sidebar with its snapshot on merge-back and tears down gracefully before closing', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));

    const snapshot = {
      sessionId: 's1',
      tab: { id: 'tab-a', kind: 'web-browser', state: { url: 'x' } },
    };
    h.events.length = 0;
    h.controller.mergeBack(h.wc(win), 'tab-a', snapshot);
    expect(h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL)).toHaveLength(1);
    expect(win.close).not.toHaveBeenCalled();
    expect(win.destroy).not.toHaveBeenCalled();
    expect(h.returned).toEqual([{ sessionId: 's1', tabId: 'tab-a', snapshot, reason: 'merge' }]);
    expect(h.broadcasts.at(-1)).toEqual({});
    expect(h.controller.getWebContentsForTab('tab-a')).toBeNull();
    h.controller.mergeBack({} as WebContents, 'tab-a', null);
    h.controller.markTeardownDone({} as WebContents);
    expect(h.returned).toHaveLength(1);
    expect(win.close).not.toHaveBeenCalled();

    h.controller.markTeardownDone(h.wc(win));
    expect(win.close).toHaveBeenCalledOnce();
    expect(win.destroy).not.toHaveBeenCalled();
    expect(win.isDestroyed()).toBe(true);
    const teardownIdx = h.events.indexOf(
      `send:${SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL}:${win.webContents.id}`,
    );
    const closeIdx = h.events.indexOf(`close:${win.webContents.id}`);
    expect(teardownIdx).toBeGreaterThanOrEqual(0);
    expect(closeIdx).toBeGreaterThan(teardownIdx);
    vi.advanceTimersByTime(5_000);
    expect(win.destroy).not.toHaveBeenCalled();
    expect(h.log.warn).not.toHaveBeenCalled();
    expect(h.returned).toHaveLength(1);
  });

  it('turns native close into a tab-close request and never returns the tab by itself', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));

    win.close();
    expect(win.isDestroyed()).toBe(false);
    expect(
      h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_CLOSE_REQUESTED_CHANNEL),
    ).toHaveLength(1);
    win.close();
    expect(
      h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_CLOSE_REQUESTED_CHANNEL),
    ).toHaveLength(2);
    vi.advanceTimersByTime(60_000);
    expect(win.isDestroyed()).toBe(false);
    expect(h.returned).toHaveLength(0);

    h.controller.closeForTab('tab-a');
    expect(h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL)).toHaveLength(1);
    expect(win.destroy).not.toHaveBeenCalled();
    h.controller.markTeardownDone(h.wc(win));
    expect(win.isDestroyed()).toBe(true);
    expect(win.destroy).not.toHaveBeenCalled();
    expect(h.returned).toEqual([
      { sessionId: 's1', tabId: 'tab-a', snapshot: null, reason: 'closed' },
    ]);

    const cold = makeHarness();
    cold.controller.open(request('tab-b'));
    cold.created[0].close();
    expect(cold.created[0].destroy).toHaveBeenCalledOnce();
    expect(cold.returned).toEqual([
      { sessionId: 's1', tabId: 'tab-b', snapshot: null, reason: 'merge' },
    ]);
  });

  it('hosts several tabs per window: move-in, adopt, per-tab merge/close, crash returns all', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));

    h.controller.open({ ...request('tab-b'), targetWindowId: 'w1' });
    expect(h.created).toHaveLength(1);
    const assigned = h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL);
    expect(assigned.at(-1)?.payload).toMatchObject({
      windowId: 'w1',
      tabs: [
        { tabId: 'tab-a', sessionId: 's1' },
        { tabId: 'tab-b', sessionId: 's1' },
      ],
    });
    expect(h.controller.getState()).toEqual({
      'tab-a': { windowId: 'w1', sessionId: 's1', open: true },
      'tab-b': { windowId: 'w1', sessionId: 's1', open: true },
    });
    expect(h.controller.getWebContentsForTab('tab-b')).toBe(h.wc(win));

    h.controller.open({ ...request('tab-g', null), targetWindowId: 'w1' });
    expect(h.created).toHaveLength(1);
    h.controller.open({ ...request('tab-x', 's2'), targetWindowId: 'w1' });
    expect(h.created).toHaveLength(2);
    expect(h.controller.getState()['tab-x']).toMatchObject({ windowId: 'w2', sessionId: 's2' });

    h.controller.adoptTab(h.wc(win), 'tab-new', 's1');
    h.controller.adoptTab({} as WebContents, 'tab-nope', 's1');
    expect(Object.keys(h.controller.getState())).toEqual(
      expect.arrayContaining(['tab-a', 'tab-b', 'tab-g', 'tab-new']),
    );
    expect(h.controller.isTabPoppedOut('tab-nope')).toBe(false);

    h.controller.mergeBack(h.wc(win), 'tab-b', null);
    expect(win.isDestroyed()).toBe(false);
    expect(h.returned).toEqual([
      { sessionId: 's1', tabId: 'tab-b', snapshot: null, reason: 'merge' },
    ]);
    expect(h.controller.isTabPoppedOut('tab-b')).toBe(false);
    expect(
      (
        h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL).at(-1)
          ?.payload as { tabs: { tabId: string }[] }
      ).tabs.map((tab) => tab.tabId),
    ).toEqual(['tab-a', 'tab-g', 'tab-new']);

    h.controller.closeForTab('tab-new');
    expect(win.isDestroyed()).toBe(false);
    expect(h.returned.slice(1)).toEqual([
      { sessionId: 's1', tabId: 'tab-new', snapshot: null, reason: 'closed' },
    ]);

    expect(h.controller.returnGlobalTab('tab-a')).toBe(false);
    expect(h.controller.returnGlobalTab('tab-g')).toBe(true);
    expect(h.returned.at(-1)).toEqual({
      sessionId: null,
      tabId: 'tab-g',
      snapshot: null,
      reason: 'merge',
    });
    expect(h.controller.isTabPoppedOut('tab-g')).toBe(false);

    win.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(h.returned.slice(-1)).toEqual([
      { sessionId: 's1', tabId: 'tab-a', snapshot: null, reason: 'crash' },
    ]);
    expect(h.controller.getState()).toEqual({
      'tab-x': { windowId: 'w2', sessionId: 's2', open: true },
    });
  });

  it.each([
    { before: false, moved: true, after: true },
    { before: true, moved: false, after: true },
    { before: false, moved: false, after: false },
  ])('keeps a hosted Subagents tab reachable when a move-in reports $moved after $before', ({ before, moved, after }) => {
    const h = makeHarness();
    const withSubagents = (tabId: string, subagentsAvailable: boolean) => ({
      ...request(tabId),
      context: { ...request(tabId).context, subagentsAvailable },
    });
    h.controller.open(withSubagents('files', before));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));

    h.controller.open({ ...withSubagents('subagents', moved), targetWindowId: 'w1' });
    const statePatch = { selectedRunId: 'child', selectedProvider: 'acp' };
    h.controller.focus('subagents', { statePatch });

    expect(h.created).toHaveLength(1);
    expect(h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL).at(-1)?.payload).toMatchObject({
      sessionId: 's1',
      context: { workdir: '/repo', subagentsAvailable: after },
      revealTabId: 'subagents',
      revealStatePatch: statePatch,
    });
  });

  it('drops returned snapshots that are not bound to the tab and its assigned session', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));
    h.controller.open({ ...request('tab-g', null), targetWindowId: 'w1' });

    const foreign = { sessionId: 's2', tab: { id: 'tab-a', kind: 'web-browser', state: {} } };
    h.controller.mergeBack(h.wc(win), 'tab-a', foreign);
    expect(h.returned.at(-1)).toMatchObject({ tabId: 'tab-a', snapshot: null });

    const globalSnap = { sessionId: 's1', tab: { id: 'tab-g', kind: 'plugin-view', state: {} } };
    h.controller.mergeBack(h.wc(win), 'tab-g', globalSnap);
    expect(h.returned.at(-1)).toMatchObject({ tabId: 'tab-g', snapshot: null });

    h.controller.open(request('tab-b'));
    const win2 = h.created[1];
    h.controller.markRendererReady(h.wc(win2));
    h.controller.markPresentationReady(h.wc(win2));
    h.controller.adoptTab(h.wc(win2), 'tab-n', 's1', {
      sessionId: 's2',
      tab: { id: 'tab-n', kind: 'web-browser', state: {} },
    });
    win2.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    expect(h.returned.find((payload) => payload.tabId === 'tab-n')?.snapshot).toBeNull();
  });

  it('reports a failed pop-out when no window can be created', () => {
    const h = makeHarness({
      createWindow: () => {
        throw new Error('boom');
      },
    });
    expect(h.controller.open(request('tab-a'))).toBe(false);
    expect(h.controller.isTabPoppedOut('tab-a')).toBe(false);
    const ok = makeHarness();
    expect(ok.controller.open(request('tab-a'))).toBe(true);
  });

  it('unbinds the window from its task once the last task tab leaves', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));
    h.controller.open({ ...request('tab-g', null), targetWindowId: 'w1' });
    expect(h.controller.getAssignment(h.wc(win))).toMatchObject({ sessionId: 's1' });

    h.controller.mergeBack(h.wc(win), 'tab-a', null);
    expect(h.controller.getAssignment(h.wc(win))).toMatchObject({ sessionId: null });

    h.controller.open({ ...request('tab-x', 's2'), targetWindowId: 'w1' });
    expect(h.created).toHaveLength(1);
    expect(h.controller.getAssignment(h.wc(win))).toMatchObject({ sessionId: 's2' });
  });

  it('positions a dragged-out window at the release point once, before showing it', () => {
    const positionWindow = vi.fn();
    const h = makeHarness({ positionWindow });
    h.controller.open({ ...request('tab-a'), position: { x: 1200, y: 300 } });
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    expect(positionWindow).not.toHaveBeenCalled();
    h.controller.markPresentationReady(h.wc(win));
    expect(positionWindow).toHaveBeenCalledWith(win, { x: 1200, y: 300 });
    expect(win.show).toHaveBeenCalledOnce();
    expect(positionWindow.mock.invocationCallOrder[0]).toBeLessThan(
      win.show.mock.invocationCallOrder[0],
    );
    h.controller.open({ ...request('tab-b'), targetWindowId: 'w1', position: { x: 1, y: 1 } });
    expect(positionWindow).toHaveBeenCalledTimes(1);
  });

  it('destroys every window and clears the popped-out mirror at an owner boundary', () => {
    const h = makeHarness();
    h.controller.prewarm();
    h.controller.open(request('tab-a'));
    h.controller.markRendererReady(h.wc(h.created[0]));
    h.controller.markPresentationReady(h.wc(h.created[0]));
    vi.advanceTimersByTime(2_000);
    expect(h.created).toHaveLength(2);
    h.controller.destroyAllWindows();
    expect(h.created.every((win) => win.isDestroyed())).toBe(true);
    expect(h.controller.getState()).toEqual({});
    expect(h.controller.isTabPoppedOut('tab-a')).toBe(false);
    expect(h.broadcasts.at(-1)).toEqual({});
    expect(h.returned).toHaveLength(0);
  });

  it('returns the snapshot of an adopted in-memory tab when the window crashes', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));
    const snapshot = {
      sessionId: 's1',
      tab: { id: 'tab-n', kind: 'web-browser', state: { url: 'x' } },
    };
    h.controller.adoptTab(h.wc(win), 'tab-n', 's1', snapshot);
    win.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    expect(h.returned.find((payload) => payload.tabId === 'tab-n')).toEqual({
      sessionId: 's1',
      tabId: 'tab-n',
      snapshot,
      reason: 'crash',
    });
    expect(h.returned.find((payload) => payload.tabId === 'tab-a')?.snapshot).toBeNull();
  });

  it('closes a window whose tab was closed in the sidebar without returning the tab', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.closeForTab('tab-a');
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(h.returned.map((payload) => payload.reason)).toEqual(['closed']);
    expect(h.controller.getState()).toEqual({});
    h.controller.closeForTab('tab-missing');
    expect(h.created).toHaveLength(1);
  });

  it('returns the tab to the sidebar when the popped-out renderer crashes, with no rebuild loop', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));
    win.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(h.returned).toEqual([
      { sessionId: 's1', tabId: 'tab-a', snapshot: null, reason: 'crash' },
    ]);
    vi.advanceTimersByTime(10_000);
    expect(h.controller.getState()).toEqual({});
    expect(h.controller.isTabPoppedOut('tab-a')).toBe(false);
    expect(h.created.filter((w) => !w.isDestroyed())).toHaveLength(1);
    expect(h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL)).toHaveLength(
      1,
    );
  });

  it.each(['crash', 'timeout', 'closed', 'reload'] as const)('preserves only the latest buffered preview across %s', (event) => {
    const h = makeHarness();
    const tabId = 'preview';
    h.controller.open(request(tabId));
    const win = h.created[0];
    if (event === 'reload') {
      h.controller.markRendererReady(h.wc(win));
      h.controller.setReturning(tabId, true);
    }
    const preview = {
      sessionId: 's1', url: 'http://localhost/latest',
      pluginPreview: { instanceId: 'play', slot: 'studio', ownerStamp: { dataOwnerId: 'user', ownerGeneration: 1 } },
    };
    for (const url of ['http://localhost/first', preview.url]) {
      expect(h.controller.focus(tabId, {
        statePatch: { pluginPreviewNavigation: { ...preview, url } },
      })).toBe(true);
    }
    if (event === 'reload') {
      win.emitWebContentsEvent('did-start-navigation', {}, 'file:///app', false, true);
      h.controller.markRendererReady(h.wc(win));
      expect(h.sends.at(-1)?.payload).toMatchObject({
        revealTabId: tabId, revealStatePatch: { pluginPreviewNavigation: preview },
      });
      const next = { ...preview, url: 'http://localhost/next' };
      h.controller.focus(tabId, { statePatch: { pluginPreviewNavigation: next } });
      expect(h.sends.at(-1)?.payload).toMatchObject({ revealStatePatch: { pluginPreviewNavigation: next } });
      expect(h.returned).toEqual([]);
      return;
    }
    if (event === 'crash') win.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    if (event === 'timeout') vi.advanceTimersByTime(5_000);
    if (event === 'closed') win.destroy();
    expect(h.returned).toEqual([{ sessionId: 's1', tabId, snapshot: null, reason: 'crash', preview }]);
    expect(h.controller.isTabPoppedOut(tabId)).toBe(false);
  });

  it('replaces a crashed spare at most once', () => {
    const h = makeHarness();
    h.controller.prewarm();
    h.created[0].emitWebContentsEvent('render-process-gone', {}, { reason: 'oom' });
    vi.advanceTimersByTime(2_000);
    expect(h.created).toHaveLength(2);
    h.created[1].emitWebContentsEvent('render-process-gone', {}, { reason: 'oom' });
    vi.advanceTimersByTime(10_000);
    expect(h.created).toHaveLength(2);
    expect(h.returned).toHaveLength(0);
  });

  it('falls back on the open timeout: shows a mounted shell, returns the tab if nothing mounted', () => {
    const mounted = makeHarness();
    mounted.controller.open(request('tab-a'));
    const win = mounted.created[0];
    mounted.controller.markRendererReady(mounted.wc(win));
    vi.advanceTimersByTime(5_000);
    expect(win.show).toHaveBeenCalledOnce();
    expect(mounted.returned).toHaveLength(0);

    const blank = makeHarness();
    blank.controller.open(request('tab-b'));
    vi.advanceTimersByTime(5_000);
    expect(blank.created[0].show).not.toHaveBeenCalled();
    expect(blank.created[0].destroy).toHaveBeenCalledOnce();
    expect(blank.returned).toEqual([
      { sessionId: 's1', tabId: 'tab-b', snapshot: null, reason: 'crash' },
    ]);
  });

  it('ignores handshakes from unrelated senders and tears everything down on dispose', () => {
    const h = makeHarness();
    h.controller.prewarm();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markPresentationReady({} as WebContents);
    expect(win.show).not.toHaveBeenCalled();

    h.setQuitting(true);
    h.controller.dispose();
    expect(h.created.every((w) => w.isDestroyed())).toBe(true);
    expect(h.returned).toHaveLength(0);
    h.controller.open(request('tab-b'));
    expect(h.created).toHaveLength(1);
  });

  it('broadcasts state before delivering assignment on pop-out, move-in, and adopt', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const spare = h.created[0];
    h.controller.markRendererReady(h.wc(spare));

    h.events.length = 0;
    h.controller.open(request('tab-a'));
    const openBroadcast = h.events.indexOf('broadcast');
    const openAssign = h.events.indexOf(
      `send:${SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL}:${spare.webContents.id}`,
    );
    expect(openBroadcast).toBeGreaterThanOrEqual(0);
    expect(openAssign).toBeGreaterThan(openBroadcast);

    h.controller.markPresentationReady(h.wc(spare));

    h.events.length = 0;
    h.controller.open({ ...request('tab-b'), targetWindowId: 'w1' });
    const moveBroadcast = h.events.indexOf('broadcast');
    const moveAssign = h.events.indexOf(
      `send:${SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL}:${spare.webContents.id}`,
    );
    expect(moveBroadcast).toBeGreaterThanOrEqual(0);
    expect(moveAssign).toBeGreaterThan(moveBroadcast);

    h.events.length = 0;
    h.controller.adoptTab(h.wc(spare), 'tab-c', 's1');
    const adoptBroadcast = h.events.indexOf('broadcast');
    const adoptAssign = h.events.indexOf(
      `send:${SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL}:${spare.webContents.id}`,
    );
    expect(adoptBroadcast).toBeGreaterThanOrEqual(0);
    expect(adoptAssign).toBeGreaterThan(adoptBroadcast);
  });

  it('falls back to destroy with warn if teardown times out after 1.5s, and keeps direct destroy on destroyAllWindows', () => {
    const h = makeHarness();
    h.controller.open(request('tab-a'));
    const win = h.created[0];
    h.controller.markRendererReady(h.wc(win));
    h.controller.markPresentationReady(h.wc(win));

    h.controller.mergeBack(h.wc(win), 'tab-a', null);
    expect(h.sends.filter((s) => s.channel === SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL)).toHaveLength(1);
    expect(win.close).not.toHaveBeenCalled();
    expect(win.destroy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_499);
    expect(win.destroy).not.toHaveBeenCalled();
    expect(h.log.warn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(win.close).not.toHaveBeenCalled();
    expect(h.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('teardown timed out'),
      expect.objectContaining({ windowId: 'w1', reason: 'merge-back', timeoutMs: 1_500 }),
    );

    h.controller.open(request('tab-g', null));
    const win2 = h.created[1];
    h.controller.markRendererReady(h.wc(win2));
    h.controller.markPresentationReady(h.wc(win2));
    expect(h.controller.returnGlobalTab('tab-g')).toBe(true);
    expect(win2.isDestroyed()).toBe(false);
    h.log.warn.mockClear();
    h.controller.destroyAllWindows();
    expect(win2.destroy).toHaveBeenCalledOnce();
    expect(win2.isDestroyed()).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(h.log.warn).not.toHaveBeenCalled();
  });

  it('keeps tracking closing windows until closed, falls back on failed/stalled close, and destroys on mid-teardown crash or reload', () => {
    const asyncClose = makeHarness();
    asyncClose.controller.open(request('tab-a'));
    const winAsync = asyncClose.created[0];
    asyncClose.controller.markRendererReady(asyncClose.wc(winAsync));
    asyncClose.controller.markPresentationReady(asyncClose.wc(winAsync));
    winAsync.close = vi.fn();
    asyncClose.controller.mergeBack(asyncClose.wc(winAsync), 'tab-a', null);
    asyncClose.controller.markTeardownDone(asyncClose.wc(winAsync));
    expect(winAsync.close).toHaveBeenCalledOnce();
    expect(winAsync.isDestroyed()).toBe(false);
    asyncClose.controller.markTeardownDone(asyncClose.wc(winAsync));
    expect(winAsync.close).toHaveBeenCalledOnce();
    asyncClose.controller.destroyAllWindows();
    expect(winAsync.destroy).toHaveBeenCalledOnce();

    const stalledClose = makeHarness();
    stalledClose.controller.open(request('tab-b'));
    const winStalled = stalledClose.created[0];
    stalledClose.controller.markRendererReady(stalledClose.wc(winStalled));
    stalledClose.controller.markPresentationReady(stalledClose.wc(winStalled));
    winStalled.close = vi.fn();
    stalledClose.controller.mergeBack(stalledClose.wc(winStalled), 'tab-b', null);
    vi.advanceTimersByTime(1_000);
    stalledClose.controller.markTeardownDone(stalledClose.wc(winStalled));
    expect(winStalled.close).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1_499);
    expect(winStalled.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(winStalled.destroy).toHaveBeenCalledOnce();
    expect(stalledClose.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('teardown timed out'),
      expect.objectContaining({ reason: 'close-after-teardown' }),
    );

    const throwingClose = makeHarness();
    throwingClose.controller.open(request('tab-c'));
    const winThrow = throwingClose.created[0];
    throwingClose.controller.markRendererReady(throwingClose.wc(winThrow));
    throwingClose.controller.markPresentationReady(throwingClose.wc(winThrow));
    winThrow.close = vi.fn(() => {
      throw new Error('close failed');
    });
    throwingClose.controller.mergeBack(throwingClose.wc(winThrow), 'tab-c', null);
    throwingClose.controller.markTeardownDone(throwingClose.wc(winThrow));
    expect(winThrow.destroy).toHaveBeenCalledOnce();
    expect(throwingClose.log.warn).toHaveBeenCalled();

    const midCrash = makeHarness();
    midCrash.controller.open(request('tab-d'));
    const winCrash = midCrash.created[0];
    midCrash.controller.markRendererReady(midCrash.wc(winCrash));
    midCrash.controller.markPresentationReady(midCrash.wc(winCrash));
    midCrash.controller.mergeBack(midCrash.wc(winCrash), 'tab-d', null);
    expect(midCrash.returned).toHaveLength(1);
    winCrash.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    expect(winCrash.destroy).toHaveBeenCalledOnce();
    expect(midCrash.returned).toHaveLength(1);

    const midReload = makeHarness();
    midReload.controller.open(request('tab-e'));
    const winReload = midReload.created[0];
    midReload.controller.markRendererReady(midReload.wc(winReload));
    midReload.controller.markPresentationReady(midReload.wc(winReload));
    midReload.controller.mergeBack(midReload.wc(winReload), 'tab-e', null);
    winReload.emitWebContentsEvent('did-start-navigation', {}, 'file:///app', false, true);
    expect(winReload.destroy).toHaveBeenCalledOnce();
  });

  it('getReadOnlyTabHostsForSession returns only ready/presented windows hosting that session and excludes warming/tearing/foreign windows', () => {
    const h = makeHarness();
    h.controller.open(request('tab-s1-a', 's1'));
    const winS1 = h.created[0];
    expect(h.controller.getReadOnlyTabHostsForSession('s1')).toEqual([]);
    h.controller.markRendererReady(h.wc(winS1));
    expect(h.controller.getReadOnlyTabHostsForSession('s1')).toEqual([]);
    h.controller.markPresentationReady(h.wc(winS1));
    h.controller.adoptTab(h.wc(winS1), 'tab-s1-plus', 's1', null);
    h.controller.adoptTab(h.wc(winS1), 'global-1', null, null);

    h.controller.open(request('tab-s2-a', 's2'));
    const winS2 = h.created[1];
    h.controller.markRendererReady(h.wc(winS2));
    h.controller.markPresentationReady(h.wc(winS2));

    expect(h.controller.getReadOnlyTabHostsForSession('s1')).toEqual([
      {
        webContents: h.wc(winS1),
        tabIds: ['tab-s1-a', 'tab-s1-plus'],
      },
    ]);

    winS1.emitWindowEvent('hide');
    expect(h.controller.getReadOnlyTabHostsForSession('s1')).toEqual([
      {
        webContents: h.wc(winS1),
        tabIds: ['tab-s1-a', 'tab-s1-plus'],
      },
    ]);

    h.controller.closeForTab('tab-s1-plus');
    expect(h.controller.getReadOnlyTabHostsForSession('s1')).toEqual([
      {
        webContents: h.wc(winS1),
        tabIds: ['tab-s1-a'],
      },
    ]);

    winS1.close = vi.fn();
    h.controller.mergeBack(h.wc(winS1), 'tab-s1-a', null);
    expect(h.controller.getReadOnlyTabHostsForSession('s1')).toEqual([]);
  });
});

describe('reload handoff', () => {
  const tab = (id: string, url = id) => ({ id, kind: 'web-browser', state: { url } });
  const handoff = (...tabs: ReturnType<typeof tab>[]) => ({
    sessionId: 's1', tabs, activeTabId: tabs[0].id, persistable: false,
  });

  it('pushes and returns each assigned tab from its own transfer after reload', () => {
    const h = makeHarness();
    h.controller.open({ ...request('a'), handoff: handoff(tab('a'), tab('outside')) });
    const win = h.created[0];
    const wc = h.wc(win);
    h.controller.markRendererReady(wc);
    h.controller.markPresentationReady(wc);
    h.controller.open({ ...request('b'), targetWindowId: 'w1', handoff: handoff(tab('b'), tab('a', 'stale')) });
    h.controller.adoptTab(wc, 'c', 's1', { sessionId: 's1', tab: tab('c') });
    const live = h.sends.filter(s => s.channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL).at(-1)?.payload;
    expect(live).toMatchObject({
      tabs: [{ tabId: 'a' }, { tabId: 'b' }, { tabId: 'c' }],
      handoff: { tabs: [tab('a'), tab('b')] },
    });
    win.emitWebContentsEvent('did-start-navigation', {}, 'file:///app', false, true);
    h.sends.length = 0;
    h.controller.markRendererReady(wc);
    const pushed = h.sends.find((s) => s.channel === SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL)?.payload;
    const expected = { sessionId: 's1', persistable: false, tabs: [tab('a'), tab('b'), tab('c')] };
    expect(pushed).toMatchObject({ handoff: expected });
    expect(h.controller.getAssignment(wc)?.handoff).toMatchObject(expected);
  });

  it.each(['merge', 'close'])('forgets transfers after %s and isolates a reused window', (action) => {
    const h = makeHarness();
    h.controller.open(request('global', null));
    const win = h.created[0];
    const wc = h.wc(win);
    h.controller.markRendererReady(wc);
    h.controller.markPresentationReady(wc);
    h.controller.open({ ...request('b'), targetWindowId: 'w1', handoff: handoff(tab('b')) });
    if (action === 'merge') h.controller.mergeBack(wc, 'b', null);
    else h.controller.closeForTab('b');
    win.emitWebContentsEvent('did-start-navigation', {}, 'file:///app', false, true);
    expect(h.controller.getAssignment(wc)?.handoff).toBeNull();
    h.controller.markRendererReady(wc);
    h.controller.open({ ...request('b', 's2'), targetWindowId: 'w1', handoff: handoff(tab('b')) });
    expect(h.controller.getAssignment(wc)?.handoff).toBeNull();
    win.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    win.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    expect(h.returned.filter((item) => item.reason === 'crash')).toMatchObject([
      { tabId: 'global', sessionId: null, snapshot: null },
      { tabId: 'b', sessionId: 's2', snapshot: null },
    ]);
  });
});
