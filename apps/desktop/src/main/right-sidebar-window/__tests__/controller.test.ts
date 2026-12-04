// RsbWindowController 状态机单测(纯 DI,不 mock electron):
//  - prewarm / open / close / setDetached 的落盘 + 广播行为
//  - 双阶段就绪握手(renderer-ready → presentation-ready)
//  - 隐藏复用(close = hide, 不销毁; setDetached(false) = 真正 destroy)
//  - 崩溃恢复有界
//  - getHostWebContents 三态(detached+open → 子窗;否则主窗)
//  - setContext 缓存 + 仅窗口活跃时转发;routeCommand 原子裁决宿主
//  - 跨 session 呼起 adopt/pin,不被主窗焦点抢回

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserWindow, WebContents } from 'electron';

import { broadcastRsbWindowState, RsbWindowController, type RsbWindowControllerDeps } from '../controller.js';
import {
  RSB_WINDOW_CANCEL_MERGE_BACK_CHANNEL,
  RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL,
  RSB_WINDOW_STATE_CHANGED_CHANNEL,
} from '../../../shared/rightSidebarWindow.js';
import type { RsbWindowSettings } from '../settings-store.js';

interface FakeWindow {
  on: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  isMinimized: () => boolean;
  isVisible: () => boolean;
  isDestroyed: () => boolean;
  destroyed: boolean;
  visible: boolean;
  webContents: {
    id: number;
    on: ReturnType<typeof vi.fn>;
    setBackgroundThrottling: ReturnType<typeof vi.fn>;
    isDestroyed: () => boolean;
  };
  emitClosed: () => void;
  emitWindowEvent: (event: string, ...args: unknown[]) => void;
  emitWebContentsEvent: (event: string, ...args: unknown[]) => void;
}

function fakeWindow(id = 1): FakeWindow {
  const winListeners = new Map<string, (...args: unknown[]) => void>();
  const wcListeners = new Map<string, (...args: unknown[]) => void>();
  let destroyed = false;
  let visible = false;
  let minimized = false;
  const webContentsOn = vi.fn((event: string, cb: (...args: unknown[]) => void) => {
    wcListeners.set(event, cb);
  });
  const win: FakeWindow = {
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      winListeners.set(event, cb);
    }),
    close: vi.fn(() => {
      let prevented = false;
      winListeners.get('close')?.({ preventDefault: () => { prevented = true; } });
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
    hide: vi.fn(() => { visible = false; }),
    show: vi.fn(() => { visible = true; }),
    showInactive: vi.fn(() => { visible = true; }),
    focus: vi.fn(),
    restore: vi.fn(() => {
      minimized = false;
      winListeners.get('restore')?.();
    }),
    isMinimized: () => minimized,
    isVisible: () => visible,
    isDestroyed: () => destroyed,
    destroyed: false,
    visible: false,
    webContents: {
      id,
      on: webContentsOn,
      setBackgroundThrottling: vi.fn(),
      isDestroyed: () => destroyed,
    },
    emitClosed: () => {
      destroyed = true;
      visible = false;
      winListeners.get('closed')?.();
    },
    emitWindowEvent: (event, ...args) => {
      if (event === 'minimize') minimized = true;
      if (event === 'restore') minimized = false;
      if (event === 'hide') visible = false;
      if (event === 'show') visible = true;
      winListeners.get(event)?.(...args);
    },
    emitWebContentsEvent: (event, ...args) => wcListeners.get(event)?.(...args),
  };
  return win;
}

function makeHarness(
  initial: Partial<RsbWindowSettings> = {},
  extras: Partial<Pick<RsbWindowControllerDeps, 'resolveHostContext' | 'broadcastState'>> = {},
) {
  let settings: RsbWindowSettings = { detached: false, lastOpen: false, ...initial };
  let quitting = false;
  const windows: FakeWindow[] = [];
  const createWindowCalls: Array<Record<string, never>> = [];
  const mainWin = fakeWindow(100);
  const broadcasts: Array<{ detached: boolean; open: boolean }> = [];
  const sends: Array<{ channel: string; payload: unknown }> = [];
  const sendTargets: number[] = [];
  const windowWillShowTargets: number[] = [];
  const windowHiddenTargets: number[] = [];

  const deps: RsbWindowControllerDeps = {
    settings: {
      read: () => ({ ...settings }),
      writePatch: (patch) => { settings = { ...settings, ...patch }; },
    },
    createWindow: () => {
      createWindowCalls.push({});
      const w = fakeWindow(200 + windows.length);
      windows.push(w);
      return w as unknown as BrowserWindow;
    },
    getMainWindow: () => mainWin as unknown as BrowserWindow,
    broadcastState: extras.broadcastState ?? (s => { broadcasts.push(s); }),
    sendToWindow: (win, channel, payload) => {
      sends.push({ channel, payload });
      sendTargets.push((win.webContents as unknown as FakeWindow['webContents']).id);
    },
    onWindowWillShow: (win) => {
      windowWillShowTargets.push(
        (win.webContents as unknown as FakeWindow['webContents']).id,
      );
    },
    onWindowHidden: (win) => {
      windowHiddenTargets.push(
        (win.webContents as unknown as FakeWindow['webContents']).id,
      );
    },
    contextChannel: 'ctx-channel',
    commandChannel: 'cmd-channel',
    tabHandoffChannel: 'handoff-channel',
    isQuitting: () => quitting,
    resolveHostContext: extras.resolveHostContext,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const controller = new RsbWindowController(deps);
  return {
    controller,
    windows,
    createWindowCalls,
    mainWin,
    broadcasts,
    sends,
    sendTargets,
    windowWillShowTargets,
    windowHiddenTargets,
    getSettings: () => settings,
    setQuitting: (v: boolean) => { quitting = v; },
  };
}

function markReady(controller: RsbWindowController, win: FakeWindow): void {
  expect(controller.markRendererReady(win.webContents as unknown as WebContents)).toBe(true);
  expect(controller.markPresentationReady(win.webContents as unknown as WebContents)).toBe(true);
}

const ctx = { sessionId: 's1', workdir: '/w', remoteHostId: null, available: true };

// A global view must reach the ready detached renderer without adopting a task.
// Real controller and delivery target, native window boundary only. tier: unit.
it('routes a global plugin view to the detached host without changing its task', async () => {
  const h = makeHarness({ detached: true }); h.controller.setContext(ctx);
  h.controller.open(); markReady(h.controller, h.windows[0]);
  h.sends.length = 0; h.sendTargets.length = 0;
  const command = { type: 'open-plugin-view' as const, instanceId: 'sim', resourceViewId: 'board', resourceInput: { selected: 'one' } };
  await expect(h.controller.routeCommand({ command, allowOpen: true, userInitiated: true })).resolves.toBe('routed');
  expect(h.sends.filter(entry => entry.channel === 'cmd-channel')).toEqual([{ channel: 'cmd-channel', payload: command }]);
  expect(h.sendTargets.at(-1)).toBe(h.windows[0].webContents.id);
  expect(h.controller.getContext()?.sessionId).toBe('s1');
});

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

// PR #6939 discussion_r4357929340：点击来源必须跨即刻投递/切任务排队保持一致。
// unit：真实 routeCommand，旧上下文 → 排队 → 目标上下文；原覆盖没有插件来源字段。
describe('plugin task focus intent', () => {
  it.each([true, false, undefined])('preserves explicit intent through queued adoption: %s', async (userInitiated) => {
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    h.sends.length = 0;
    // 即使 command 自报 true，也只能沿用信封里显式给出的来源。
    const command = { type: 'open-plugin-task' as const, sessionId: 's1', instanceId: 'sim', userInitiated: true };
    await expect(h.controller.routeCommand({ command, allowOpen: true, userInitiated })).resolves.toBe('queued');
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([]);
    h.controller.setContext(ctx);
    const expected = [
      { channel: 'cmd-channel', payload: { ...command, userInitiated: userInitiated === true } },
    ];
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual(expected);
    // 同一来源在宿主已就绪的直接投递路径不能得到另一套语义。
    h.sends.length = 0;
    await expect(h.controller.routeCommand({ command, allowOpen: true, userInitiated })).resolves.toBe('routed');
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual(expected);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// prewarm: 后台预热
// ═══════════════════════════════════════════════════════════════════════
describe('prewarm', () => {
  it('prewarm creates window without showing or focusing it', () => {
    const h = makeHarness();
    h.controller.prewarm();
    expect(h.windows).toHaveLength(1);
    const win = h.windows[0];
    expect(win.webContents.setBackgroundThrottling).toHaveBeenCalledWith(false);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
    expect(h.getSettings().lastOpen).toBe(false);
    expect(h.broadcasts).toHaveLength(0);
  });

  it('restores background throttling after presentation-ready', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];

    markReady(h.controller, win);

    expect(win.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
  });

  it('restores background throttling when hidden prewarm times out', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];

    vi.advanceTimersByTime(10_000);

    expect(win.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    expect(h.controller.getState().open).toBe(false);
  });

  it('prewarm is no-op when disposed', () => {
    const h = makeHarness();
    h.controller.dispose();
    h.controller.prewarm();
    expect(h.windows).toHaveLength(0);
  });

  it('open on a prewarmed completed window shows + focuses immediately', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);

    h.controller.open({ userInitiated: true });
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
    expect(h.windows).toHaveLength(1);
  });

  it('open on a prewarmed but not-ready window waits for presentation-ready', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    // Only renderer-ready, not presentation-ready
    expect(h.controller.markRendererReady(win.webContents as unknown as WebContents)).toBe(true);

    h.controller.open({ userInitiated: true });
    // Not shown yet — waiting for presentation
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();

    // presentation-ready → now shown
    expect(h.controller.markPresentationReady(win.webContents as unknown as WebContents)).toBe(true);
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// open / close: 隐藏复用
// ═══════════════════════════════════════════════════════════════════════
describe('open / close (hide-reuse)', () => {
  it('open creates window + sets lastOpen=true + broadcasts open:true', () => {
    const h = makeHarness();
    h.controller.open();
    expect(h.windows).toHaveLength(1);
    expect(h.getSettings().lastOpen).toBe(true);
    expect(h.broadcasts.at(-1)).toEqual({ detached: false, open: true });
  });

  it('repeat open on shown window only focuses', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();
    expect(h.windows).toHaveLength(1);

    win.show.mockClear();
    win.focus.mockClear();
    h.controller.open();
    // Only focus (show would be redundant since already visible)
    expect(h.windows).toHaveLength(1);
  });

  it('close hides window without destroying (hide-reuse)', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();

    h.controller.close();
    expect(win.hide).toHaveBeenCalled();
    expect(win.isDestroyed()).toBe(false);
    expect(h.getSettings().lastOpen).toBe(false);
    expect(h.broadcasts.at(-1)).toEqual({ detached: false, open: false });
  });

  it('re-open after close reuses the same window (hot path)', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();
    h.controller.close();

    win.show.mockClear();
    win.focus.mockClear();
    h.controller.open();
    // Same window, no recreate
    expect(h.windows).toHaveLength(1);
    expect(h.windows[0]).toBe(win);
    expect(win.show).toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalled();
  });

  it('native minimize exposes a recovery entry and open restores the hot window', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();

    win.emitWindowEvent('minimize');
    expect(h.controller.getState()).toEqual({ detached: true, lastOpen: true, open: false });
    expect(h.broadcasts.at(-1)).toEqual({ detached: true, open: false });
    expect(h.windowHiddenTargets).toEqual([win.webContents.id]);

    win.show.mockClear();
    win.focus.mockClear();
    h.controller.open();
    expect(h.windowWillShowTargets).toEqual([win.webContents.id, win.webContents.id]);
    expect(h.windows).toHaveLength(1);
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(h.controller.getState().open).toBe(true);
  });

  it('native minimize releases a cross-session pin', () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open({ userInitiated: false, sessionId: 's1' });
    expect(h.controller.getContext()?.sessionId).toBe('s1');
    win.emitWindowEvent('minimize');
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.open();
    expect(h.controller.getContext()?.sessionId).toBe('s2');
  });

  it('native taskbar restore updates the main-window state mirror', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();
    win.emitWindowEvent('minimize');
    expect(h.windowHiddenTargets).toEqual([win.webContents.id]);

    win.emitWindowEvent('restore');
    expect(h.windowWillShowTargets).toEqual([win.webContents.id, win.webContents.id]);
    expect(h.broadcasts.at(-1)).toEqual({ detached: true, open: true });
    expect(h.controller.getState().open).toBe(true);
  });

  it('native hide updates state and open shows the cached window again', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();

    win.emitWindowEvent('hide');
    expect(h.controller.getState()).toEqual({ detached: true, lastOpen: true, open: false });
    expect(h.broadcasts.at(-1)).toEqual({ detached: true, open: false });

    win.show.mockClear();
    win.focus.mockClear();
    h.controller.open();
    expect(h.windows).toHaveLength(1);
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(h.controller.getState().open).toBe(true);
  });

  it('hot reopen after a focus switch records the visible host', () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext({ ...ctx, sessionId: 's1' });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();
    expect(h.controller.getState().hostSessionId).toBe('s1');

    h.controller.close();
    expect(h.controller.getState().hostSessionId).toBe('s1');
    expect(h.broadcasts.at(-1)).toMatchObject({
      detached: true,
      open: false,
      hostSessionId: 's1',
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    expect(h.controller.getState().hostSessionId).toBe('s1');

    h.controller.open();
    expect(h.controller.getContext()?.sessionId).toBe('s2');
    expect(h.controller.getState().hostSessionId).toBe('s2');
  });

  it('open repairs stale controller visibility using the native window state', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();

    // Simulate an external native hide that happened before the controller learned about it.
    win.hide();
    win.show.mockClear();
    win.focus.mockClear();

    h.controller.open();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(h.controller.getState().open).toBe(true);
  });
});

describe('renderer navigation lifecycle', () => {
  it('ignores same-document main-frame navigation such as hash routing', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();

    win.hide.mockClear();
    win.emitWebContentsEvent(
      'did-start-navigation',
      {},
      'http://localhost:5173/?sidebarWindow=1#/sidebar-window',
      true,
      true,
    );

    expect(win.hide).not.toHaveBeenCalled();
    expect(h.controller.getState().open).toBe(true);
  });

  it('ignores child-frame navigation such as a newly attached browser webview', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();

    win.hide.mockClear();
    win.emitWebContentsEvent(
      'did-start-navigation',
      {},
      'https://example.com/',
      false,
      false,
    );

    expect(win.hide).not.toHaveBeenCalled();
    expect(h.controller.getState().open).toBe(true);
  });

  it('temporarily hides and restores only for main-frame renderer navigation', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();

    win.emitWebContentsEvent(
      'did-start-navigation',
      {},
      'http://localhost:5173/?sidebarWindow=1#/sidebar-window',
      false,
      true,
    );
    expect(win.hide).toHaveBeenCalledOnce();
    expect(h.windowHiddenTargets).toEqual([win.webContents.id]);
    expect(win.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    expect(h.controller.getState().open).toBe(true);

    markReady(h.controller, win);
    expect(h.windowWillShowTargets).toEqual([win.webContents.id, win.webContents.id]);
    expect(win.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    expect(win.show).toHaveBeenCalledTimes(2);
    expect(h.controller.getState().open).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// setDetached
// ═══════════════════════════════════════════════════════════════════════
describe('setDetached', () => {
  it('true: sets preference + opens window', () => {
    const h = makeHarness();
    const state = h.controller.setDetached(true);
    expect(h.getSettings().detached).toBe(true);
    expect(h.windows).toHaveLength(1);
    expect(h.createWindowCalls).toHaveLength(1);
    expect(state).toEqual({ detached: true, lastOpen: true, open: true });
  });

  it('true: queues a memory-only tab snapshot until the detached renderer is ready', () => {
    const h = makeHarness();
    h.controller.setContext(ctx);
    const handoff = {
      snapshots: [
        {
          sessionId: 's1',
          tabs: [{ id: 't1', kind: 'web-browser', state: { url: 'about:blank' } }],
          activeTabId: 't1',
          persistable: false as const,
        },
      ],
    };

    h.controller.setDetached(true, handoff);
    const win = h.windows[0];
    expect(h.sends.some((entry) => entry.channel === 'handoff-channel')).toBe(false);

    markReady(h.controller, win);

    const handoffIndex = h.sends.findIndex((entry) => entry.channel === 'handoff-channel');
    expect(h.sends[handoffIndex]).toEqual({ channel: 'handoff-channel', payload: handoff });
    expect(h.sendTargets[handoffIndex]).toBe(win.webContents.id);
  });

  it('true: drops a queued snapshot if the main context changes before renderer ready', () => {
    const h = makeHarness();
    h.controller.setContext(ctx);
    h.controller.setDetached(true, {
      snapshots: [
        {
          sessionId: 's1',
          tabs: [{ id: 't1', kind: 'web-browser', state: null }],
          activeTabId: 't1',
          persistable: false,
        },
      ],
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });

    markReady(h.controller, h.windows[0]);

    expect(h.sends.some((entry) => entry.channel === 'handoff-channel')).toBe(false);
  });

  it('false: destroys window + broadcasts detached:false', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();

    const state = h.controller.setDetached(false);
    expect(h.getSettings().detached).toBe(false);
    expect(win.isDestroyed()).toBe(true);
    expect(state.open).toBe(false);
    expect(h.broadcasts.at(-1)).toEqual({ detached: false, open: false });
  });

  it('false: hands off the current memory-only tab snapshot before destroying the window', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.setContext(ctx);
    h.controller.open({ userInitiated: false });

    const handoff = {
      snapshots: [
        {
          sessionId: 's1',
          tabs: [{ id: 't1', kind: 'web-browser', state: { url: 'https://example.com' } }],
          activeTabId: 't1',
          persistable: false,
        },
      ],
    };
    h.controller.setDetached(false, handoff);

    const handoffIndex = h.sends.findIndex((entry) => entry.channel === 'handoff-channel');
    expect(handoffIndex).toBeGreaterThanOrEqual(0);
    expect(h.sends[handoffIndex]).toEqual({
      channel: 'handoff-channel',
      payload: handoff,
    });
    expect(h.sendTargets[handoffIndex]).toBe(h.mainWin.webContents.id);
    expect(win.destroy).toHaveBeenCalledOnce();
  });

  it('drops persistable snapshots but preserves a stale-session merge snapshot', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.setContext(ctx);
    h.controller.open({ userInitiated: false });
    h.controller.setContext({ ...ctx, sessionId: 's2' });

    h.controller.setDetached(false, {
      snapshots: [
        {
          sessionId: 's1',
          tabs: [],
          activeTabId: null,
          persistable: true,
        },
        {
          sessionId: 'other',
          tabs: [],
          activeTabId: null,
          persistable: false,
        },
      ],
    });

    const handoffIndex = h.sends.findIndex((entry) => entry.channel === 'handoff-channel');
    expect(h.sends[handoffIndex]).toEqual({
      channel: 'handoff-channel',
      payload: {
        snapshots: [
          {
            sessionId: 'other',
            tabs: [],
            activeTabId: null,
            persistable: false,
          },
        ],
      },
    });
    expect(h.sendTargets[handoffIndex]).toBe(h.mainWin.webContents.id);
    expect(win.destroy).toHaveBeenCalledOnce();
  });
});

// ═══════════════════════════════════════════════════════════════════════
// closed 事件(用户用 OS 关闭按钮 vs app 退出)
// ═══════════════════════════════════════════════════════════════════════
describe('closed event', () => {
  it('non-quitting: lastOpen=false + broadcast open:false', () => {
    const h = makeHarness();
    h.controller.open();
    h.windows[0].emitClosed();
    expect(h.getSettings().lastOpen).toBe(false);
    expect(h.broadcasts.at(-1)).toEqual({ detached: false, open: false });
    expect(h.controller.getState().open).toBe(false);
  });

  it('quitting: preserves lastOpen=true, no broadcast', () => {
    const h = makeHarness();
    h.controller.open();
    const count = h.broadcasts.length;
    h.setQuitting(true);
    h.windows[0].emitClosed();
    expect(h.getSettings().lastOpen).toBe(true);
    expect(h.broadcasts).toHaveLength(count);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// userInitiated:false 不抢用户前台
// ═══════════════════════════════════════════════════════════════════════
describe('userInitiated:false', () => {
  it('window already visible: automated open is no-op', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open({ userInitiated: true });

    win.show.mockClear();
    win.showInactive.mockClear();
    win.focus.mockClear();
    h.controller.open({ userInitiated: false });
    expect(win.show).not.toHaveBeenCalled();
    expect(win.showInactive).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
  });

  it('prewarmed ready window: automated open shows without focusing', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);

    h.controller.open({ userInitiated: false });

    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
    expect(h.controller.getState().open).toBe(true);
  });

  it('window not yet built: shows without focusing after presentation-ready', () => {
    const h = makeHarness();
    h.controller.open({ userInitiated: false });
    expect(h.windows).toHaveLength(1);
    expect(h.createWindowCalls).toHaveLength(1);
    const win = h.windows[0];

    markReady(h.controller, win);

    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
  });

  it('not-ready window: open fallback invalidates and rebuilds with bounded recovery', () => {
    const h = makeHarness();
    h.controller.open({ userInitiated: false });
    const win1 = h.windows[0];

    vi.advanceTimersByTime(5000);

    // 窗口规则 §3.1:shell 未就绪不得展示空白窗口;作废缓存并重建重开(有界恢复)。
    expect(win1.isDestroyed()).toBe(true);
    expect(h.windows).toHaveLength(2);
    expect(h.windows[1].show).not.toHaveBeenCalled();
    expect(h.windows[1].showInactive).not.toHaveBeenCalled();

    // 恢复额度耗尽:重建窗口再次超时后不再重建,也不展示。
    vi.advanceTimersByTime(5000);
    expect(h.windows).toHaveLength(2);
    expect(h.windows[1].show).not.toHaveBeenCalled();
    expect(h.windows[1].showInactive).not.toHaveBeenCalled();
  });

  it('renderer-ready but presentation-pending: open fallback shows the mounted shell', () => {
    const h = makeHarness();
    h.controller.open({ userInitiated: false });
    const win = h.windows[0];
    h.controller.markRendererReady(win.webContents as unknown as WebContents);

    vi.advanceTimersByTime(5000);

    // 仅 shell 就绪、内容未到:展示已挂载的 Loading 壳(基线允许)。
    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
  });

  it('late automation waiter keeps the window alive until its own deadline', async () => {
    const h = makeHarness({ detached: true });
    const first = h.controller.ensureOpenForAutomation();
    const firstSettled = first.catch(() => 'rejected');

    vi.advanceTimersByTime(5000); // 首次超时:waiter1 在场 → 顺延
    expect(h.windows[0].isDestroyed()).toBe(false);

    const second = h.controller.ensureOpenForAutomation(); // 6s:新 waiter(期限 14s),重排 fallback 到 11s
    const secondSettled = second.catch(() => 'rejected');
    vi.advanceTimersByTime(5000); // 11s fallback:新 waiter 在场 → 再次顺延
    expect(h.windows[0].isDestroyed()).toBe(false);

    vi.advanceTimersByTime(3000); // 14s:waiter 按自身期限拒绝,窗口未被提前拆掉
    await expect(secondSettled).resolves.toBe('rejected');

    vi.advanceTimersByTime(2000); // 16s:waiters 已空 → 作废回收,不无限顺延
    expect(h.windows[0].isDestroyed()).toBe(true);
  });

  it('not-ready window: later user open upgrades pending show to focused', () => {
    const h = makeHarness();
    h.controller.open({ userInitiated: false });
    const win = h.windows[0];

    h.controller.open({ userInitiated: true });
    markReady(h.controller, win);

    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.showInactive).not.toHaveBeenCalled();
    expect(win.focus).toHaveBeenCalledTimes(1);
  });

  it('setDetached(true) opens window', () => {
    const h = makeHarness();
    h.controller.setDetached(true);
    expect(h.windows).toHaveLength(1);
    expect(h.createWindowCalls).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// ensureOpenForAutomation
// ═══════════════════════════════════════════════════════════════════════
describe('ensureOpenForAutomation', () => {
  it('non-detached: no-op resolve', async () => {
    const h = makeHarness();
    await expect(h.controller.ensureOpenForAutomation()).resolves.toBeUndefined();
    expect(h.windows).toHaveLength(0);
  });

  it('detached + presentation-ready: direct resolve', async () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    await expect(h.controller.ensureOpenForAutomation()).resolves.toBeUndefined();
    expect(win.showInactive).toHaveBeenCalledTimes(1);
    expect(win.focus).not.toHaveBeenCalled();
  });

  it('detached + no window: opens and waits for presentation-ready', async () => {
    const h = makeHarness({ detached: true });
    const pending = h.controller.ensureOpenForAutomation();
    expect(h.windows).toHaveLength(1);
    const win = h.windows[0];
    expect(h.controller.markRendererReady(win.webContents as unknown as WebContents)).toBe(true);
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    h.controller.markPresentationReady(win.webContents as unknown as WebContents);
    await expect(pending).resolves.toBeUndefined();
  });

  it('ready timeout rejects', async () => {
    const h = makeHarness({ detached: true });
    const pending = h.controller.ensureOpenForAutomation();
    // ensureOpenForAutomation 内部 readyWaiter 超时为 READY_TIMEOUT_MS(8s)。
    // 5s openFallback 会 showInactive 但不影响 readyWaiter。
    const assertion = expect(pending).rejects.toThrow(/ready timeout/);
    vi.advanceTimersByTime(8000);
    await assertion;
  });

  it('ready timeout with a session pin lets a later context take the host', async () => {
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    const pending = h.controller.ensureOpenForAutomation({ sessionId: 's1' });
    const assertion = expect(pending).rejects.toThrow(/ready timeout/);
    await vi.advanceTimersByTimeAsync(8000);
    await assertion;
    markReady(h.controller, h.windows[0]);
    h.controller.setContext({ ...ctx, sessionId: 's3' });
    h.controller.open();
    expect(h.controller.getContext()).toEqual({ ...ctx, sessionId: 's3' });
  });

  it('window closed before ready rejects', async () => {
    const h = makeHarness({ detached: true });
    const pending = h.controller.ensureOpenForAutomation();
    const assertion = expect(pending).rejects.toThrow(/closed before ready/);
    h.windows[0].emitClosed();
    await assertion;
  });

  it('waits for the target session context before resolving a tab-op host', async () => {
    const focused = { ...ctx, sessionId: 's2' };
    const resolved = {
      ...ctx,
      sessionId: 's1',
      workdir: '/device/app',
      deviceLinkDeviceId: 'dev-1',
    };
    let lookup: typeof resolved | null = null;
    const h = makeHarness({ detached: true }, {
      resolveHostContext: () => lookup,
    });
    h.controller.setContext(focused);
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    const pending = h.controller.ensureOpenForAutomation({ sessionId: 's1' });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(h.controller.getContext()).toBeNull();
    lookup = resolved;
    await vi.advanceTimersByTimeAsync(400);
    await expect(pending).resolves.toBeUndefined();
    expect(h.controller.getContext()).toEqual(resolved);
  });

  it('resolves a host waiter when Main reports the pinned session', async () => {
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    const pending = h.controller.ensureOpenForAutomation({ sessionId: 's1' });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    h.controller.setContext({
      ...ctx,
      sessionId: 's1',
      workdir: '/from-main',
    });
    await expect(pending).resolves.toBeUndefined();
    expect(h.controller.getContext()).toEqual({
      ...ctx,
      sessionId: 's1',
      workdir: '/from-main',
    });
  });

  it('cancels an in-flight adopt after Main leaves chat', async () => {
    const resolved = {
      ...ctx,
      sessionId: 's1',
      workdir: '/device/app',
      deviceLinkDeviceId: 'dev-1',
    };
    let finishLookup!: (value: typeof resolved) => void;
    const lookup = new Promise<typeof resolved>((resolve) => {
      finishLookup = resolve;
    });
    const h = makeHarness({ detached: true }, {
      resolveHostContext: () => lookup,
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    const pending = h.controller.ensureOpenForAutomation({ sessionId: 's1' });
    h.controller.setContext({ sessionId: null, workdir: null, remoteHostId: null, available: false });
    finishLookup(resolved);
    await expect(pending).rejects.toThrow(/cancelled/);
    h.controller.open();
    expect(h.controller.getContext()).toEqual({
      sessionId: null,
      workdir: null,
      remoteHostId: null,
      available: false,
    });
  });

  it('does not show a pending window after Main leaves chat', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const pending = h.controller.ensureOpenForAutomation({ sessionId: 's1' });
    expect(h.windows).toHaveLength(1);
    h.controller.setContext({ sessionId: null, workdir: null, remoteHostId: null, available: false });
    await expect(pending).rejects.toThrow(/cancelled/);
    markReady(h.controller, h.windows[0]);
    expect(h.windows[0].show).not.toHaveBeenCalled();
    expect(h.windows[0].showInactive).not.toHaveBeenCalled();
    expect(h.controller.getState().open).toBe(false);
  });

  it('fails closed when the target session context never arrives', async () => {
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    const pending = h.controller.ensureOpenForAutomation({ sessionId: 's1' });
    const assertion = expect(pending).rejects.toThrow(/host context not ready/);
    await vi.advanceTimersByTimeAsync(8000);
    await assertion;
    expect(h.controller.getContext()).toBeNull();
    h.controller.setContext({ ...ctx, sessionId: 's3' });
    h.controller.open();
    expect(h.controller.getContext()).toEqual({ ...ctx, sessionId: 's3' });
  });
});

// ═══════════════════════════════════════════════════════════════════════
// getHostWebContents
// ═══════════════════════════════════════════════════════════════════════
describe('getHostWebContents', () => {
  it('non-detached → main window webContents', () => {
    const h = makeHarness();
    expect(h.controller.getHostWebContents()).toBe(h.mainWin.webContents);
  });

  it('detached + no window → main window', () => {
    const h = makeHarness({ detached: true });
    expect(h.controller.getHostWebContents()).toBe(h.mainWin.webContents);
  });

  it('detached + window open → child window webContents', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();
    expect(h.controller.getHostWebContents()).toBe(win.webContents);
  });

  it('detached + cached window hidden → main window webContents', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();
    h.controller.close();

    expect(h.controller.getHostWebContents()).toBe(h.mainWin.webContents);
  });

  it('detached + native-minimized window → main window webContents', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();
    win.emitWindowEvent('minimize');

    expect(h.controller.getHostWebContents()).toBe(h.mainWin.webContents);
  });

  it('after destroy: falls back to main', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();
    h.controller.setDetached(false);
    expect(h.controller.getHostWebContents()).toBe(h.mainWin.webContents);
  });
});

describe('getVisibleSidebarWebContents', () => {
  it('returns null for a cached hidden window while keeping the IPC sender available', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);

    expect(h.controller.getSidebarWebContents()).toBe(win.webContents);
    expect(h.controller.getVisibleSidebarWebContents()).toBeNull();

    h.controller.open({ userInitiated: false });
    expect(h.controller.getVisibleSidebarWebContents()).toBe(win.webContents);

    h.controller.close();
    expect(h.controller.getVisibleSidebarWebContents()).toBeNull();
  });

  it('runs the Host show hook whenever a cached hidden window is reused', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);

    h.controller.open({ userInitiated: false });
    expect(h.windowWillShowTargets).toEqual([win.webContents.id]);
    expect(h.controller.getVisibleSidebarWebContents()).toBe(win.webContents);

    h.controller.close();
    expect(h.windowHiddenTargets).toEqual([win.webContents.id]);
    h.controller.open({ userInitiated: false });
    expect(h.windowWillShowTargets).toEqual([win.webContents.id, win.webContents.id]);
    expect(h.windows).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// setContext / routeCommand
// ═══════════════════════════════════════════════════════════════════════
describe('setContext / routeCommand', () => {
  function terminalRequest(sessionId = 's1', allowOpen = true) {
    return { command: { type: 'open-terminal' as const, sessionId }, allowOpen };
  }

  it('keeps live context out of a hidden prewarm and exposes it after opening', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.setContext(ctx);
    expect(h.sends.filter((entry) => entry.channel === 'ctx-channel')).toEqual([]);
    expect(h.controller.getContext()).toBeNull();

    h.controller.open();
    expect(h.controller.getContext()).toEqual(ctx);
    h.controller.refreshContext(win.webContents as unknown as WebContents);
    expect(h.sends.at(-1)).toEqual({ channel: 'ctx-channel', payload: ctx });

    h.controller.setContext({ ...ctx, sessionId: 's2' });
    expect(h.sends.at(-1)).toEqual({
      channel: 'ctx-channel',
      payload: { ...ctx, sessionId: 's2' },
    });
  });

  it('ignores refreshContext while the cached sidebar window is hidden', () => {
    const h = makeHarness({ detached: true });
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.setContext(ctx);

    h.controller.refreshContext(win.webContents as unknown as WebContents);
    expect(h.sends.filter((entry) => entry.channel === 'ctx-channel')).toEqual([]);

    h.controller.open();
    h.controller.refreshContext(win.webContents as unknown as WebContents);
    expect(h.sends.filter((entry) => entry.channel === 'ctx-channel')).toEqual([
      { channel: 'ctx-channel', payload: ctx },
    ]);

    h.controller.close();
    h.controller.refreshContext(win.webContents as unknown as WebContents);
    expect(h.sends.filter((entry) => entry.channel === 'ctx-channel')).toEqual([
      { channel: 'ctx-channel', payload: ctx },
    ]);
  });

  it('detached + allowOpen: opens window, waits ready, routes', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const pending = h.controller.routeCommand(terminalRequest());
    expect(h.windows).toHaveLength(1);
    expect(h.sends).toHaveLength(0);
    const win = h.windows[0];
    markReady(h.controller, win);
    await expect(pending).resolves.toBe('routed');
    expect(h.sends.at(-1)).toEqual({
      channel: 'cmd-channel',
      payload: { type: 'open-terminal', sessionId: 's1' },
    });
  });

  it('context mismatch adopts the command session and routes', async () => {
    const remote = {
      sessionId: 's1',
      workdir: '/remote/app',
      remoteHostId: 'ssh-1',
      deviceLinkDeviceId: 'device-1',
      subagentsAvailable: true,
      available: true,
    };
    const h = makeHarness({ detached: true }, {
      resolveHostContext: (sessionId) => (sessionId === 's1' ? remote : null),
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    const pending = h.controller.routeCommand(terminalRequest());
    const win = h.windows[0];
    markReady(h.controller, win);
    await expect(pending).resolves.toBe('routed');
    expect(h.controller.getContext()).toEqual(remote);
    expect(h.controller.getState().hostSessionId).toBe('s1');
    expect(h.sends.at(-1)).toEqual({
      channel: 'cmd-channel',
      payload: { type: 'open-terminal', sessionId: 's1' },
    });
    h.controller.close();
    expect(h.controller.getState().hostSessionId).toBe('s1');
  });

  it('refreshes cached canonical Bot ownership before adopting an old session', async () => {
    const lookup = vi.fn(() => ({ ...ctx, botOwner: { botId: 'bot-1', canonical: false } }));
    const h = makeHarness({ detached: true }, { resolveHostContext: lookup });
    h.controller.setContext({ ...ctx, botOwner: { botId: 'bot-1', canonical: true } });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    const pending = h.controller.routeCommand(terminalRequest());
    await expect(pending).resolves.toBe('routed');
    expect(lookup).toHaveBeenCalledWith('s1');
    expect(h.controller.getContext()?.botOwner).toEqual({ botId: 'bot-1', canonical: false });
  });

  it('refreshes a cached null Bot owner sent before profiles hydrated', async () => {
    const h = makeHarness({ detached: true }, {
      resolveHostContext: () => ({ ...ctx, botOwner: { botId: 'bot-1', canonical: true } }),
    });
    h.controller.setContext({ ...ctx, botOwner: null });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    const pending = h.controller.routeCommand(terminalRequest());
    markReady(h.controller, h.windows[0]);
    await expect(pending).resolves.toBe('routed');
    expect(h.controller.getContext()?.botOwner).toEqual({ botId: 'bot-1', canonical: true });
  });

  it('does not trust cached Bot ownership when the authoritative lookup misses', async () => {
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    h.controller.setContext({ ...ctx, botOwner: { botId: 'bot-1', canonical: true } });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    const pending = h.controller.routeCommand(terminalRequest());
    markReady(h.controller, h.windows[0]);
    await expect(pending).resolves.toBe('routed');
    expect(h.controller.getContext()?.botOwner).toBeUndefined();
  });

  it('retries a transient Bot owner lookup failure without keeping stale ownership', async () => {
    const fresh = { ...ctx, botOwner: { botId: 'bot-1', canonical: false } };
    const lookup = vi.fn()
      .mockRejectedValueOnce(new Error('DB worker restarting'))
      .mockResolvedValue(fresh);
    const h = makeHarness({ detached: true }, { resolveHostContext: lookup });
    h.controller.setContext({ ...ctx, botOwner: { botId: 'bot-1', canonical: true } });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    const pending = h.controller.routeCommand(terminalRequest());
    await expect(pending).resolves.toBe('routed');
    expect(h.controller.getContext()?.botOwner).toBeUndefined();
    await vi.advanceTimersByTimeAsync(400);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(h.controller.getContext()?.botOwner).toEqual(fresh.botOwner);
  });

  it('does not forge a local host when resolve misses', async () => {
    const focused = { ...ctx, sessionId: 's2' };
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    h.controller.setContext(focused);
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    h.sends.length = 0;
    await expect(h.controller.routeCommand(terminalRequest())).resolves.toBe('queued');
    expect(h.controller.getContext()).toEqual(focused);
    expect(h.sends.filter((entry) => entry.channel === 'ctx-channel')).toEqual([]);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([]);
  });

  it('starts a bounded waiter when allowOpen arrives before any context', async () => {
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    await expect(h.controller.routeCommand(terminalRequest())).resolves.toBe('queued');
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    expect(h.controller.getContext()?.sessionId).not.toBe('s2');
    await vi.advanceTimersByTimeAsync(8000);
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    expect(h.controller.getContext()).toEqual({ ...ctx, sessionId: 's2' });
  });

  it('releases a visible-window pin when allowOpen host never resolves', async () => {
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    await expect(h.controller.routeCommand(terminalRequest())).resolves.toBe('queued');
    h.controller.setContext({ ...ctx, sessionId: 's3' });
    expect(h.controller.getContext()?.sessionId).toBe('s2');
    await vi.advanceTimersByTimeAsync(8000);
    h.controller.setContext({ ...ctx, sessionId: 's3' });
    expect(h.controller.getContext()).toEqual({ ...ctx, sessionId: 's3' });
  });

  it('opens a hidden window after a missed allowOpen lookup is adopted', async () => {
    const focused = { ...ctx, sessionId: 's2' };
    const resolved = {
      ...ctx,
      sessionId: 's1',
      workdir: '/device/app',
      deviceLinkDeviceId: 'dev-1',
    };
    let lookup: typeof resolved | null = null;
    const h = makeHarness({ detached: true }, {
      resolveHostContext: () => lookup,
    });
    h.controller.setContext(focused);
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    h.controller.open();
    h.controller.close();
    h.sends.length = 0;
    await expect(h.controller.routeCommand(terminalRequest())).resolves.toBe('queued');
    expect(h.controller.getContext()).toBeNull();
    lookup = resolved;
    await vi.advanceTimersByTimeAsync(400);
    expect(h.controller.getContext()).toEqual(resolved);
    expect(h.controller.getState().open).toBe(true);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([
      { channel: 'cmd-channel', payload: { type: 'open-terminal', sessionId: 's1' } },
    ]);
  });

  it('retries a missed host lookup and flushes the queued reveal', async () => {
    const focused = { ...ctx, sessionId: 's2' };
    const resolved = {
      ...ctx,
      sessionId: 's1',
      workdir: '/device/app',
      deviceLinkDeviceId: 'dev-1',
    };
    let lookup: typeof resolved | null = null;
    const h = makeHarness({ detached: true }, {
      resolveHostContext: () => lookup,
    });
    h.controller.setContext(focused);
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    h.sends.length = 0;
    await expect(h.controller.routeCommand(terminalRequest())).resolves.toBe('queued');
    lookup = resolved;
    await vi.advanceTimersByTimeAsync(400);
    expect(h.controller.getContext()).toEqual(resolved);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([
      { channel: 'cmd-channel', payload: { type: 'open-terminal', sessionId: 's1' } },
    ]);
  });

  it('does not flush a pinned session queue into a foreign host context', async () => {
    const focused = { ...ctx, sessionId: 's2' };
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    h.controller.setContext(focused);
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    h.sends.length = 0;
    await expect(h.controller.routeCommand(terminalRequest())).resolves.toBe('queued');
    h.controller.refreshContext(h.windows[0].webContents as unknown as WebContents);
    expect(h.controller.getContext()).toEqual(focused);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([]);
  });

  it('keeps retrying a missed lookup after the fast budget without another focus change', async () => {
    const focused = { ...ctx, sessionId: 's2' };
    const resolved = {
      ...ctx,
      sessionId: 's1',
      workdir: '/device/app',
      deviceLinkDeviceId: 'dev-1',
    };
    let lookup: typeof resolved | null = null;
    const h = makeHarness({ detached: true }, {
      resolveHostContext: () => lookup,
    });
    h.controller.setContext(focused);
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    await expect(h.controller.routeCommand(terminalRequest())).resolves.toBe('queued');
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.controller.getContext()).toEqual(focused);
    lookup = resolved;
    h.sends.length = 0;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.controller.getContext()).toEqual(resolved);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([
      { channel: 'cmd-channel', payload: { type: 'open-terminal', sessionId: 's1' } },
    ]);
  });

  it('retries an exhausted lookup when the main window reports another context', async () => {
    const focused = { ...ctx, sessionId: 's2' };
    const resolved = {
      ...ctx,
      sessionId: 's1',
      workdir: '/device/app',
      deviceLinkDeviceId: 'dev-1',
    };
    let lookup: typeof resolved | null = null;
    const h = makeHarness({ detached: true }, {
      resolveHostContext: () => lookup,
    });
    h.controller.setContext(focused);
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    await expect(h.controller.routeCommand(terminalRequest())).resolves.toBe('queued');
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.controller.getContext()).toEqual(focused);
    lookup = resolved;
    h.sends.length = 0;
    h.controller.setContext({ ...ctx, sessionId: 's3' });
    await vi.advanceTimersByTimeAsync(400);
    expect(h.controller.getContext()).toEqual(resolved);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([
      { channel: 'cmd-channel', payload: { type: 'open-terminal', sessionId: 's1' } },
    ]);
  });

  it('reuses a previously reported host context instead of forging a local one', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext({
      ...ctx,
      sessionId: 's1',
      workdir: '/visited',
      remoteHostId: 'ssh-visited',
      deviceLinkDeviceId: 'dev-visited',
      subagentsAvailable: true,
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    const pending = h.controller.routeCommand(terminalRequest());
    markReady(h.controller, h.windows[0]);
    await expect(pending).resolves.toBe('routed');
    expect(h.controller.getContext()).toMatchObject({
      sessionId: 's1',
      workdir: '/visited',
      remoteHostId: 'ssh-visited',
      deviceLinkDeviceId: 'dev-visited',
      subagentsAvailable: true,
    });
  });

  it('does not switch a visible host for passive commands from another session', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    h.sends.length = 0;
    const cmd = { type: 'close-orca-workers-tab' as const, sessionId: 's1' };
    await expect(
      h.controller.routeCommand({ command: cmd, allowOpen: false }),
    ).resolves.toBe('queued');
    expect(h.controller.getContext()).toEqual({ ...ctx, sessionId: 's2' });
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([]);
    expect(h.sends.filter((entry) => entry.channel === 'ctx-channel')).toEqual([]);
  });

  it('keeps another session queued when a later reveal adopts a different host', async () => {
    const s3 = { ...ctx, sessionId: 's3' };
    const h = makeHarness({ detached: true }, {
      resolveHostContext: (sessionId) => (sessionId === 's3' ? s3 : null),
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    const first = { type: 'open-web-browser' as const, sessionId: 's1', url: 'https://a.example' };
    await expect(
      h.controller.routeCommand({ command: first, allowOpen: false }),
    ).resolves.toBe('queued');
    const pending = h.controller.routeCommand(terminalRequest('s3'));
    markReady(h.controller, h.windows[0]);
    await expect(pending).resolves.toBe('routed');
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([
      { channel: 'cmd-channel', payload: { type: 'open-terminal', sessionId: 's3' } },
    ]);

    h.sends.length = 0;
    h.controller.setContext(s3);
    h.controller.setContext({ ...ctx, sessionId: 's1' });
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([
      { channel: 'cmd-channel', payload: first },
    ]);
  });

  it('remembers an earlier resolve after a later pin takes the host', async () => {
    const resolvedA = { ...ctx, sessionId: 's1', workdir: '/from-a' };
    const resolvedB = { ...ctx, sessionId: 's3', workdir: '/from-b' };
    let finishA!: (value: typeof resolvedA) => void;
    const lookupA = new Promise<typeof resolvedA>((resolve) => {
      finishA = resolve;
    });
    const h = makeHarness({ detached: true }, {
      resolveHostContext: (sessionId) => {
        if (sessionId === 's1') return lookupA;
        if (sessionId === 's3') return resolvedB;
        return null;
      },
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    const pendingA = h.controller.ensureOpenForAutomation({ sessionId: 's1' });
    await expect(h.controller.routeCommand(terminalRequest('s3'))).resolves.toBe('routed');
    finishA(resolvedA);
    await expect(pendingA).rejects.toThrow(/cancelled/);
    h.controller.open({ userInitiated: false, sessionId: 's1' });
    expect(h.controller.getContext()).toEqual(resolvedA);
  });

  it('does not let a replaced async route steal the host', async () => {
    const resolvedA = { ...ctx, sessionId: 's1', workdir: '/from-a' };
    const resolvedB = { ...ctx, sessionId: 's3', workdir: '/from-b' };
    let finishA!: (value: typeof resolvedA) => void;
    const lookupA = new Promise<typeof resolvedA>((resolve) => {
      finishA = resolve;
    });
    const h = makeHarness({ detached: true }, {
      resolveHostContext: (sessionId) => {
        if (sessionId === 's1') return lookupA;
        if (sessionId === 's3') return resolvedB;
        return null;
      },
    });
    const pendingA = h.controller.routeCommand(terminalRequest('s1'));
    const pendingB = h.controller.routeCommand(terminalRequest('s3'));
    markReady(h.controller, h.windows[0]);
    await expect(pendingB).resolves.toBe('routed');
    finishA(resolvedA);
    await expect(pendingA).resolves.toBe('queued');
    expect(h.controller.getContext()).toEqual(resolvedB);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload)).toEqual([
      { type: 'open-terminal', sessionId: 's3' },
    ]);
  });

  it('flushes only the current host on attach, then the focused session later', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const closeA = { type: 'close-orca-workers-tab' as const, sessionId: 's1' };
    const closeB = { type: 'close-orca-workers-tab' as const, sessionId: 's2' };
    await expect(
      h.controller.routeCommand({ command: closeA, allowOpen: false }),
    ).resolves.toBe('queued');
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    await expect(
      h.controller.routeCommand({ command: closeB, allowOpen: false }),
    ).resolves.toBe('queued');
    h.controller.setDetached(false);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload)).toEqual([
      closeB,
    ]);
    h.sends.length = 0;
    h.controller.setContext(ctx);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload)).toEqual([
      closeA,
    ]);
  });

  it('flushes the main-window focus queue when merging back from a pinned host', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    h.controller.open({ userInitiated: false, sessionId: 's1' });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    const closeB = { type: 'close-orca-workers-tab' as const, sessionId: 's2' };
    await expect(
      h.controller.routeCommand({ command: closeB, allowOpen: false }),
    ).resolves.toBe('queued');
    h.controller.setDetached(false);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload)).toEqual([
      closeB,
    ]);
  });

  it('lets a user raise of the current host cancel a foreign pin', async () => {
    const resolvedA = { ...ctx, sessionId: 's1', workdir: '/from-a' };
    let finishA!: (value: typeof resolvedA) => void;
    const lookupA = new Promise<typeof resolvedA>((resolve) => {
      finishA = resolve;
    });
    const h = makeHarness({ detached: true }, {
      resolveHostContext: (sessionId) => (sessionId === 's1' ? lookupA : null),
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    h.controller.open({ userInitiated: false, sessionId: 's1' });
    h.controller.open({ userInitiated: true });
    finishA(resolvedA);
    await Promise.resolve();
    expect(h.controller.getContext()?.sessionId).toBe('s2');
  });

  it('lets a command for the visible host replace a foreign async pin', async () => {
    const resolvedA = { ...ctx, sessionId: 's1', workdir: '/from-a' };
    let finishA!: (value: typeof resolvedA) => void;
    const lookupA = new Promise<typeof resolvedA>((resolve) => {
      finishA = resolve;
    });
    const h = makeHarness({ detached: true }, {
      resolveHostContext: (sessionId) => (sessionId === 's1' ? lookupA : null),
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    const pendingA = h.controller.routeCommand(terminalRequest('s1'));
    await expect(h.controller.routeCommand(terminalRequest('s2'))).resolves.toBe('routed');
    finishA(resolvedA);
    await expect(pendingA).resolves.toBe('queued');
    expect(h.controller.getContext()?.sessionId).toBe('s2');
  });

  it('lets ensureOpen for the visible host cancel a foreign pin', async () => {
    const resolvedA = { ...ctx, sessionId: 's1', workdir: '/from-a' };
    let finishA!: (value: typeof resolvedA) => void;
    const lookupA = new Promise<typeof resolvedA>((resolve) => {
      finishA = resolve;
    });
    const h = makeHarness({ detached: true }, {
      resolveHostContext: (sessionId) => (sessionId === 's1' ? lookupA : null),
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    const pendingA = h.controller.ensureOpenForAutomation({ sessionId: 's1' });
    await expect(h.controller.ensureOpenForAutomation({ sessionId: 's2' })).resolves.toBeUndefined();
    finishA(resolvedA);
    await expect(pendingA).rejects.toThrow(/cancelled/);
    expect(h.controller.getContext()?.sessionId).toBe('s2');
  });

  it('submits adopted context before revealing a pending window', () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    h.controller.open();
    h.controller.close();
    h.sends.length = 0;
    h.controller.open({ userInitiated: false, sessionId: 's1' });
    const channels = h.sends.map((entry) => entry.channel);
    expect(channels.indexOf('ctx-channel')).toBeGreaterThanOrEqual(0);
    expect(channels.indexOf('ctx-channel')).toBeLessThan(
      channels.indexOf('rsb-window:visibility-changed'),
    );
    expect(h.sends.find((entry) => entry.channel === 'ctx-channel')?.payload).toMatchObject({
      sessionId: 's1',
    });
  });

  it('cancels an earlier ready waiter when a later pin takes the host', async () => {
    const h = makeHarness({ detached: true }, {
      resolveHostContext: (sessionId) => {
        if (sessionId === 's1') return { ...ctx, sessionId: 's1' };
        if (sessionId === 's3') return { ...ctx, sessionId: 's3' };
        return null;
      },
    });
    const pendingA = h.controller.ensureOpenForAutomation({ sessionId: 's1' });
    const pendingB = h.controller.ensureOpenForAutomation({ sessionId: 's3' });
    markReady(h.controller, h.windows[0]);
    await expect(pendingA).rejects.toThrow(/cancelled/);
    await expect(pendingB).resolves.toBeUndefined();
    expect(h.controller.getContext()?.sessionId).toBe('s3');
  });

  it('does not reopen a left session after adopt returns', async () => {
    const resolvedA = { ...ctx, sessionId: 's1', workdir: '/from-a' };
    let finishA!: (value: typeof resolvedA) => void;
    const lookupA = new Promise<typeof resolvedA>((resolve) => {
      finishA = resolve;
    });
    const h = makeHarness({ detached: true }, {
      resolveHostContext: (sessionId) => (sessionId === 's1' ? lookupA : null),
    });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    const pending = h.controller.routeCommand(terminalRequest());
    h.controller.setContext({ sessionId: null, workdir: null, remoteHostId: null, available: false });
    finishA(resolvedA);
    await expect(pending).resolves.toBe('queued');
    expect(h.controller.getContext()).toBeNull();
  });

  it('does not advertise a cancelled pending reveal as a user close', async () => {
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    h.controller.open({ userInitiated: false, sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(h.broadcasts.at(-1)).toMatchObject({ open: false, userClose: false });
  });

  it('pinned host session ignores later focus switches until the user arrives', () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.open({ userInitiated: false, sessionId: 's1' });
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.setContext({ ...ctx, sessionId: 's3' });
    expect(h.controller.getContext()).toEqual(ctx);

    h.controller.setContext({
      ...ctx,
      sessionId: 's1',
      workdir: '/adopted',
    });
    expect(h.controller.getContext()).toEqual({
      ...ctx,
      sessionId: 's1',
      workdir: '/adopted',
    });
  });

  it('releases a fire-and-forget open pin when the host never resolves', async () => {
    const h = makeHarness({ detached: true }, { resolveHostContext: () => null });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    h.controller.prewarm();
    markReady(h.controller, h.windows[0]);
    h.controller.open({ userInitiated: false, sessionId: 's1' });
    h.controller.setContext({ ...ctx, sessionId: 's3' });
    expect(h.controller.getContext()?.sessionId).not.toBe('s3');
    await vi.advanceTimersByTimeAsync(8000);
    h.controller.setContext({ ...ctx, sessionId: 's3' });
    h.controller.open();
    expect(h.controller.getContext()).toEqual({ ...ctx, sessionId: 's3' });
  });

  it('does not pin an already-active host, so a later focus switch is applied', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    await expect(h.controller.routeCommand(terminalRequest())).resolves.toBe('routed');
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    expect(h.controller.getContext()).toEqual({ ...ctx, sessionId: 's2' });
  });

  it('allowOpen=false + window hidden: stays queued through prewarm and flushes on open', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const cmd = { type: 'close-orca-workers-tab' as const, sessionId: 's1' };
    await expect(
      h.controller.routeCommand({ command: cmd, allowOpen: false }),
    ).resolves.toBe('queued');
    expect(h.windows).toHaveLength(0);

    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([]);

    h.controller.open();
    expect(h.sends.at(-1)).toEqual({ channel: 'cmd-channel', payload: cmd });
  });

  it('queues passive commands while a cached detached window is hidden and flushes on reopen', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.open();
    h.controller.close();
    h.sends.length = 0;

    const cmd = { type: 'close-orca-workers-tab' as const, sessionId: 's1' };
    await expect(
      h.controller.routeCommand({ command: cmd, allowOpen: false }),
    ).resolves.toBe('queued');
    expect(h.sends).toEqual([]);

    h.controller.open();
    expect(h.sends).toContainEqual({ channel: 'cmd-channel', payload: cmd });
  });

  it('detach preference change mid-wait: returns attached, no send to destroyed host', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const pending = h.controller.routeCommand(terminalRequest());
    expect(h.windows).toHaveLength(1);

    h.controller.setDetached(false);
    // setDetached(false) now destroys the window
    await expect(pending).resolves.toBe('attached');
    expect(h.sends.filter(e => e.channel === 'cmd-channel')).toEqual([]);
  });

  it('pins the opening session so a focus switch during ready wait cannot drop it', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const pending = h.controller.routeCommand(terminalRequest());
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    const win = h.windows[0];
    markReady(h.controller, win);
    await expect(pending).resolves.toBe('routed');
    expect(h.controller.getContext()).toEqual(ctx);
    expect(h.sends.at(-1)).toEqual({
      channel: 'cmd-channel',
      payload: { type: 'open-terminal', sessionId: 's1' },
    });
  });

  it('keeps another session queued across an ordinary focus switch', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext({ ...ctx, sessionId: 's2' });
    const first = { type: 'open-web-browser' as const, sessionId: 's1', url: 'https://a.example' };
    await expect(
      h.controller.routeCommand({ command: first, allowOpen: false }),
    ).resolves.toBe('queued');
    h.controller.setContext({ ...ctx, sessionId: 's3' });
    await expect(h.controller.routeCommand(terminalRequest('s1'))).resolves.toBe('queued');
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    h.controller.setContext({ ...ctx, sessionId: 's1' });
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toEqual([
      { channel: 'cmd-channel', payload: first },
      { channel: 'cmd-channel', payload: { type: 'open-terminal', sessionId: 's1' } },
    ]);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// 崩溃恢复
// ═══════════════════════════════════════════════════════════════════════
describe('crash recovery', () => {
  it('did-fail-load invalidates window and rebuilds if pendingOpen', () => {
    const h = makeHarness();
    h.controller.open();
    const win = h.windows[0];
    expect(h.controller.markRendererReady(win.webContents as unknown as WebContents)).toBe(true);

    // Simulate load failure
    win.emitWebContentsEvent('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'url', true);
    vi.advanceTimersByTime(10);

    // Window should have been destroyed and a new one created (auto-recovery)
    expect(win.isDestroyed()).toBe(true);
    expect(h.windows).toHaveLength(2);
  });

  it('render-process-gone invalidates window with bounded recovery', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win1 = h.windows[0];
    markReady(h.controller, win1);
    h.controller.open();

    // First crash: auto-recover
    win1.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    vi.advanceTimersByTime(10);
    expect(win1.isDestroyed()).toBe(true);
    expect(h.windows).toHaveLength(2); // new window created

    // Second crash: recovery exhausted
    const win2 = h.windows[1];
    markReady(h.controller, win2);
    win2.emitWebContentsEvent('render-process-gone', {}, { reason: 'killed' });
    vi.advanceTimersByTime(10);
    expect(h.windows).toHaveLength(2); // no third window
  });

  it('recovery quota resets after stability period', () => {
    const h = makeHarness();
    h.controller.open();
    const win1 = h.windows[0];
    markReady(h.controller, win1);

    win1.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    vi.advanceTimersByTime(10);
    expect(h.windows).toHaveLength(2);

    // 恢复出的 win2 先正常就绪(基线:shell 超时未就绪的窗口会被作废回收,
    // 活下来的窗口都走健康路径);open() 会清零恢复额度并取消稳定期计时器,
    // 必须等稳定期自然过期后再崩溃,才能真实验证额度重置(greptile P2)。
    const win2 = h.windows[1];
    markReady(h.controller, win2);
    vi.advanceTimersByTime(30_000);

    win2.emitWebContentsEvent('render-process-gone', {}, { reason: 'crashed' });
    vi.advanceTimersByTime(10);
    expect(h.windows).toHaveLength(3); // recovery quota reset allows third window
  });
});

// ═══════════════════════════════════════════════════════════════════════
// dispose
// ═══════════════════════════════════════════════════════════════════════
describe('dispose', () => {
  // #14026 / unit: prior dispose tests replaced the entire broadcast. A crashed
  // main renderer can still own a window while a healthy sibling awaits the closing state.
  it('finishes disposal and sends closing state only to live frames', () => {
    const target = (crashed: boolean) => {
      const send = vi.fn();
      const contents = { isDestroyed: () => false, isCrashed: () => crashed,
        mainFrame: { isDestroyed: () => false, detached: false, send }, send };
      return { isDestroyed: () => false, webContents: contents };
    };
    const dead = target(true);
    const live = target(false);
    const windows = [dead, live] as unknown as BrowserWindow[];
    const h = makeHarness({}, { broadcastState: state => broadcastRsbWindowState(windows, state) });
    h.controller.prewarm();
    live.webContents.send.mockClear();
    h.controller.dispose();
    expect(h.windows[0].isDestroyed()).toBe(true);
    expect(dead.webContents.send).not.toHaveBeenCalled();
    expect(live.webContents.send.mock.calls).toEqual([[RSB_WINDOW_STATE_CHANGED_CHANNEL, { detached: false, open: false }]]);
  });

  it('dispose destroys the window and prevents further prewarm', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    h.controller.dispose();
    expect(win.isDestroyed()).toBe(true);

    // prewarm should be no-op after dispose
    h.controller.prewarm();
    expect(h.windows).toHaveLength(1); // no new window
  });

  it('dispose is idempotent', () => {
    const h = makeHarness();
    h.controller.prewarm();
    h.controller.dispose();
    h.controller.dispose();
    // Does not throw
  });
});

// ═══════════════════════════════════════════════════════════════════════
// sender guard: markRendererReady/markPresentationReady reject wrong sender
// ═══════════════════════════════════════════════════════════════════════
describe('sender guard', () => {
  it('markRendererReady rejects non-sidebar sender', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const wrongSender = { id: 999 } as unknown as WebContents;
    expect(h.controller.markRendererReady(wrongSender)).toBe(false);
  });

  it('markPresentationReady rejects non-sidebar sender', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const wrongSender = { id: 999 } as unknown as WebContents;
    expect(h.controller.markPresentationReady(wrongSender)).toBe(false);
  });

  it('refreshContext rejects non-sidebar sender', () => {
    const h = makeHarness();
    h.controller.prewarm();
    const win = h.windows[0];
    markReady(h.controller, win);
    h.controller.setContext({ sessionId: 's1', workdir: '/w', remoteHostId: null, available: true });
    // setContext sends to the window when alive, so there is already traffic.
    const sendCountBefore = h.sends.length;
    const wrongSender = { id: 999 } as unknown as WebContents;
    h.controller.refreshContext(wrongSender);
    // No additional send from refreshContext with wrong sender
    expect(h.sends.length).toBe(sendCountBefore);
  });

  it('同会话多条不同 passive 命令保序全量下发,不再互相覆盖(#2409)', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const register = {
      type: 'ensure-orca-workers-tab' as const,
      sessionId: 's1',
      focusWorkerSessionId: 'worker-s1',
      focusTab: false,
    };
    const close = { type: 'close-orca-workers-tab' as const, sessionId: 's1' };
    await expect(h.controller.routeCommand({ command: register, allowOpen: false })).resolves.toBe('queued');
    await expect(h.controller.routeCommand({ command: close, allowOpen: false })).resolves.toBe('queued');

    h.controller.open();
    markReady(h.controller, h.windows[0]);
    const delivered = h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload);
    expect(delivered).toEqual([register, close]);
  });

  it('切 attached 时同会话多条 deferred 命令按序转交主 renderer(#2409)', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const register = {
      type: 'ensure-orca-workers-tab' as const,
      sessionId: 's1',
      focusWorkerSessionId: 'worker-s1',
      focusTab: false,
    };
    const close = { type: 'close-orca-workers-tab' as const, sessionId: 's1' };
    await h.controller.routeCommand({ command: register, allowOpen: false });
    await h.controller.routeCommand({ command: close, allowOpen: false });

    h.controller.setDetached(false);
    const delivered = h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload);
    expect(delivered).toEqual([register, close]);
    expect(h.sendTargets.slice(-2)).toEqual([
      h.mainWin.webContents.id,
      h.mainWin.webContents.id,
    ]);
  });

  it('完全等价的重复 passive 帧只登记一次(#2409)', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const register = {
      type: 'ensure-orca-workers-tab' as const,
      sessionId: 's1',
      focusWorkerSessionId: 'worker-s1',
      focusTab: false,
    };
    await h.controller.routeCommand({ command: register, allowOpen: false });
    await h.controller.routeCommand({ command: { ...register }, allowOpen: false });

    h.controller.open();
    markReady(h.controller, h.windows[0]);
    expect(h.sends.filter((entry) => entry.channel === 'cmd-channel')).toHaveLength(1);
  });

  it('generic ensure 被合并后,显式 intent 与其他登记命令仍全量下发(#2409)', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const explicit = {
      type: 'ensure-orca-workers-tab' as const,
      sessionId: 's1',
      focusWorkerSessionId: 'worker-s1',
      focusTab: false,
    };
    const close = { type: 'close-orca-workers-tab' as const, sessionId: 's1' };
    await h.controller.routeCommand({ command: explicit, allowOpen: false });
    await h.controller.routeCommand({
      command: { type: 'ensure-orca-workers-tab', sessionId: 's1', focusTab: false },
      allowOpen: false,
    });
    await h.controller.routeCommand({ command: close, allowOpen: false });

    h.controller.open();
    markReady(h.controller, h.windows[0]);
    const delivered = h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload);
    expect(delivered).toEqual([explicit, close]);
  });

  it('close 之后的 generic ensure 不与屏障前的 ensure 合并,重开意图保留(#2511 review)', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const explicit = {
      type: 'ensure-orca-workers-tab' as const,
      sessionId: 's1',
      focusWorkerSessionId: 'worker-s1',
      focusTab: false,
    };
    const close = { type: 'close-orca-workers-tab' as const, sessionId: 's1' };
    const reopen = { type: 'ensure-orca-workers-tab' as const, sessionId: 's1', focusTab: false };
    await h.controller.routeCommand({ command: explicit, allowOpen: false });
    await h.controller.routeCommand({ command: close, allowOpen: false });
    await h.controller.routeCommand({ command: reopen, allowOpen: false });

    h.controller.open();
    markReady(h.controller, h.windows[0]);
    const delivered = h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload);
    expect(delivered).toEqual([explicit, close, reopen]);
  });

  it('隔着 close 的等价 ensure 帧不做跨屏障合并(#2511 review)', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const ensure = { type: 'ensure-orca-workers-tab' as const, sessionId: 's1', focusTab: false };
    const close = { type: 'close-orca-workers-tab' as const, sessionId: 's1' };
    await h.controller.routeCommand({ command: ensure, allowOpen: false });
    await h.controller.routeCommand({ command: close, allowOpen: false });
    await h.controller.routeCommand({ command: { ...ensure }, allowOpen: false });

    h.controller.open();
    markReady(h.controller, h.windows[0]);
    const delivered = h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload);
    expect(delivered).toEqual([ensure, close, ensure]);
  });

  it('同目标 open-turn-review 后帧取代前帧,不同 session 的并存(#2511 review)', async () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    const stale = {
      type: 'open-turn-review' as const,
      sessionId: 'worker-a',
      changeSetIds: ['cs-old'],
      requestNonce: 1,
      hostSessionId: 's1',
    };
    const fresh = {
      type: 'open-turn-review' as const,
      sessionId: 'worker-a',
      changeSetIds: ['cs-new'],
      requestNonce: 2,
      hostSessionId: 's1',
    };
    const other = {
      type: 'open-turn-review' as const,
      sessionId: 'worker-b',
      changeSetIds: ['cs-b'],
      requestNonce: 3,
      hostSessionId: 's1',
    };
    await h.controller.routeCommand({ command: stale, allowOpen: false });
    await h.controller.routeCommand({ command: other, allowOpen: false });
    await h.controller.routeCommand({ command: fresh, allowOpen: false });

    h.controller.open();
    markReady(h.controller, h.windows[0]);
    const delivered = h.sends.filter((entry) => entry.channel === 'cmd-channel').map((entry) => entry.payload);
    expect(delivered).toEqual([other, fresh]);
  });

  // 测试价值:
  // - 生产入口与可观察结果: RightSidebarWindowController.closeIfOpenForSession；验证任务在新窗口中打开时，
  //   仅当 detached 独立侧栏正打开且承载同一 sessionId 才静默隐藏并广播 userClose:false（不覆写任务展开偏好），
  //   其它 sessionId 或已关闭态不受影响。
  // - Bug／规则依据: 打开了侧边栏的任务在新窗口打开后，旧窗口侧边栏应关闭、新窗口呈现侧边栏。
  // - 现有覆盖缺口: 此前仅测试无参 close()（默认 userClose:true），未覆盖按 sessionId 条件关闭与 userClose:false 透传。
  // - 最小失败输入: detached 独立侧栏打开在 session 's1'，先后以 's2' 与 's1' 调用 closeIfOpenForSession。
  // - tier: unit。
  it('closeIfOpenForSession hides detached window with userClose:false only for the matching session', () => {
    const h = makeHarness({ detached: true });
    h.controller.setContext(ctx);
    h.controller.open();
    markReady(h.controller, h.windows[0]);
    expect(h.controller.isOpen()).toBe(true);

    // 不匹配的 session 不关闭
    expect(h.controller.closeIfOpenForSession('other-session')).toBe(false);
    expect(h.controller.isOpen()).toBe(true);

    // 匹配当前承载 session 时隐藏并广播 userClose: false，防止主窗误写 collapsed=true
    const beforeBroadcasts = h.broadcasts.length;
    expect(h.controller.closeIfOpenForSession('s1')).toBe(true);
    expect(h.controller.isOpen()).toBe(false);
    const closeState = h.broadcasts.at(-1);
    expect(h.broadcasts.length).toBeGreaterThan(beforeBroadcasts);
    expect(closeState).toMatchObject({ detached: true, open: false, userClose: false });

    // 已关闭后再次调用返回 false
    expect(h.controller.closeIfOpenForSession('s1')).toBe(false);
  });

  // 测试价值:
  // - 生产入口与可观察结果: RsbWindowController.prepareMergeBack / markMergeBackReady；验证主窗合并
  //   整栏前将握手转发到分离侧栏子窗口、忽略非本窗或错 requestId 的回执、合并并发请求、隐藏态临时解除
  //   后台节流并在完成后恢复、2000ms 超时兜底放行，以及子窗口重载/关闭立即结束等待。
  // - Bug／规则依据: PR #15325 review (#4793121216) 与 makecindy/cindy#14945（SC2 整栏合并握手转发）。
  // - 现有覆盖缺口: 此前 controller.setDetached(false) 直接销毁缓存窗口，无跨窗准备握手测试。
  // - 最小失败输入: detached=true 且分离窗已 rendererReady 时调 prepareMergeBack，分别测试正常回执、超时、
  //   隐藏态节流恢复与重载释放。
  // - tier: unit（纯 DI + vi.useFakeTimers，零真实等待）。
  it('prepareMergeBack forwards handshake to detached sidebar window, deduplicates concurrent calls, handles timeout and reload', async () => {
    const h = makeHarness({ detached: true });
    // 未创建或未 detached 时直接放行、不发送推送。
    await expect(h.controller.prepareMergeBack()).resolves.toBeUndefined();
    expect(h.sends.filter((s) => s.channel === RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL)).toHaveLength(0);

    h.controller.open();
    const win = h.windows[0];
    markReady(h.controller, win);

    let settled = false;
    const firstRaw = h.controller.prepareMergeBack();
    // 并发调用复用同一在途握手，不重复发推送。
    const duplicate = h.controller.prepareMergeBack();
    expect(duplicate).toBe(firstRaw);
    const first = firstRaw.then(() => {
      settled = true;
    });
    const prepareSends = h.sends.filter((s) => s.channel === RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL);
    expect(prepareSends).toHaveLength(1);
    const requestId = (prepareSends[0].payload as { requestId: string }).requestId;
    expect(requestId).toBeTruthy();

    // 错 sender 或错 requestId 均忽略。
    expect(h.controller.markMergeBackReady(h.mainWin.webContents as unknown as WebContents, requestId)).toBe(false);
    expect(h.controller.markMergeBackReady(win.webContents as unknown as WebContents, 'wrong-id')).toBe(false);
    await Promise.resolve();
    expect(settled).toBe(false);

    // 正确回执立即放行。
    expect(h.controller.markMergeBackReady(win.webContents as unknown as WebContents, requestId)).toBe(true);
    await Promise.all([first, duplicate]);
    expect(settled).toBe(true);

    // 隐藏态缓存窗口：临时解除后台节流，2000ms 超时兜底放行并恢复节流。
    h.controller.close();
    win.webContents.setBackgroundThrottling.mockClear();
    let timedOut = false;
    const timeoutWait = h.controller.prepareMergeBack().then(() => {
      timedOut = true;
    });
    expect(win.webContents.setBackgroundThrottling).toHaveBeenCalledWith(false);
    await vi.advanceTimersByTimeAsync(1999);
    expect(timedOut).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await timeoutWait;
    expect(timedOut).toBe(true);
    expect(win.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);

    // 等待期间子窗口重载：立即放行不挂死。
    let releasedOnReload = false;
    const reloadWait = h.controller.prepareMergeBack().then(() => {
      releasedOnReload = true;
    });
    win.emitWebContentsEvent('did-start-navigation', {}, 'http://localhost', false, true);
    await reloadWait;
    expect(releasedOnReload).toBe(true);

    // 合并失败取消：在 rendererReady 状态下向分离侧栏推送取消事件以清除 prepared 标记。
    markReady(h.controller, win);
    const cancelCountBefore = h.sends.filter(
      (s) => s.channel === RSB_WINDOW_CANCEL_MERGE_BACK_CHANNEL,
    ).length;
    h.controller.cancelMergeBackPrepare();
    expect(
      h.sends.filter((s) => s.channel === RSB_WINDOW_CANCEL_MERGE_BACK_CHANNEL),
    ).toHaveLength(cancelCountBefore + 1);

    // 定向 popout 握手与整栏 merge-back 互不串键：携带 tabIds/reason 分别推送并独立回执。
    const beforeTargetedCount = h.sends.filter(
      (s) => s.channel === RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL,
    ).length;
    const popoutWait = h.controller.prepareMergeBack({ tabIds: ['g_mivo'], reason: 'popout' });
    const fullWait = h.controller.prepareMergeBack();
    const afterTargeted = h.sends.filter(
      (s) => s.channel === RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL,
    );
    expect(afterTargeted).toHaveLength(beforeTargetedCount + 2);
    const popoutPayload = afterTargeted[beforeTargetedCount].payload as {
      requestId: string;
      tabIds?: string[];
      reason?: string;
    };
    const fullPayload = afterTargeted[beforeTargetedCount + 1].payload as {
      requestId: string;
      tabIds?: string[];
      reason?: string;
    };
    expect(popoutPayload).toMatchObject({ tabIds: ['g_mivo'], reason: 'popout' });
    expect(fullPayload.tabIds).toBeUndefined();
    expect(h.controller.markMergeBackReady(win.webContents as unknown as WebContents, popoutPayload.requestId)).toBe(true);
    expect(h.controller.markMergeBackReady(win.webContents as unknown as WebContents, fullPayload.requestId)).toBe(true);
    await Promise.all([popoutWait, fullWait]);
  });

});
