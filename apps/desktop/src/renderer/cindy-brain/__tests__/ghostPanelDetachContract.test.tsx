/**
 * @vitest-environment jsdom
 *
 * 测试价值（SC2）
 * - 生产入口与可观察结果：真实 PanelDragController、moveTabToGroup、openPluginInWindow 与
 *   SidebarTabWindowLayout（mergeBackTab 与 H1 onTeardown），不 mock prepareGhostPanelsForDetach；
 *   断言 layout.set / 跨组改归属 / popout open / 合并回主窗与拆卸卸载严格发生在 detach-ready
 *   之后（或在 1500ms 截止之后），同一次 mergeBack 进入 teardown 不等第二轮，取消拖动与未声明插件零等待。
 * - Bug / 规则依据：makecindy/cindy#14945（SC2 集成/契约验证 + 反证：撤除入口 await 即顺序变红）。
 * - 现有覆盖缺口：此前各拖动、跨组、弹出与合并入口均同步或直接卸载 <webview>，无存盘握手顺序测试。
 * - 最小失败输入：挂载带 detachHandshake:true 的真实 GhostWebviewBody，执行拖动换位、跨组移动、
 *   弹出与独立窗合并回主窗/直接拆窗。
 * - tier：unit（jsdom + vi.useFakeTimers()，零真实等待）。
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement, createRef, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GHOST_PANEL_DETACH_DEADLINE_MS,
  GHOST_PANEL_DETACH_READY_CHANNEL,
  GHOST_PANEL_LIFECYCLE_CHANNEL,
  type GhostPanelLifecycleMessage,
} from '@cindy/plugin-protocol';

const harness = vi.hoisted(() => ({
  onShellUnmount: undefined as (() => void) | undefined,
  onShellMount: undefined as (() => void) | undefined,
  shellTabId: 'g_mivo',
  shellSupportsDetachHandshake: true,
  isTabWindow: false,
}));

const stableT = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: stableT }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../ghostPanelTheme', () => ({
  createGhostThemeInjector: () => ({
    inject: vi.fn(),
    onDomReady: vi.fn(),
    dispose: vi.fn(),
  }),
  observeHostTheme: () => vi.fn(),
}));
vi.mock('@/lib/sidebarTabWindow', () => ({
  isSidebarTabWindow: () => harness.isTabWindow,
}));
vi.mock('@/features/device-link/useDeviceLinkRemoteProjects', () => ({
  useDeviceLinkRemoteProjects() {},
}));
vi.mock('@/cindy-brain/ghostPanels', () => ({
  ensureGhostPanelsRegistered() {},
  useGhostPanelsSync() {},
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { initGlobalListeners() {} },
}));
vi.mock('@/hooks/useAppShortcut', () => ({ useAppShortcut() {} }));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseShortcutShellOwner() {} }));
vi.mock('@/hooks/useLocale', () => ({ useLocale: () => ({ setDisplayLocale() {} }) }));
vi.mock('@/components/ui/toast', () => ({ ToastContainer: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));

// 轻壳替代重 RightSidebarShell，但在其内部渲染真实 GhostWebviewBody，使 prepareGhostPanelsForDetach
// 走真实注册表与真实 <webview> DOM 事件链路（绝不 mock prepareGhostPanelsForDetach）。
vi.mock('@/features/right-sidebar/RightSidebarShell', async () => {
  const { GhostWebviewBody: RealGhostWebviewBody } = await import('../ghostPanelBody');
  return {
    RightSidebarShell: ({
      onActiveTabChange,
      topbarTrailing,
    }: {
      onActiveTabChange?: (tabId: string | null) => void;
      topbarTrailing?: React.ReactNode;
    }) => {
      useEffect(() => {
        onActiveTabChange?.(harness.shellTabId);
        harness.onShellMount?.();
        return () => {
          harness.onShellUnmount?.();
        };
      }, [onActiveTabChange]);
      return createElement(
        'div',
        null,
        topbarTrailing,
        createElement(RealGhostWebviewBody, {
          ghost: {
            manifest: {
              schemaVersion: 3,
              id: 'mivo',
              name: 'Mivo',
              version: '1.0.0',
              kind: 'chip',
              entry: 'main.js',
              minCindyVersion: '1.2.3',
              mainView: {
                html: 'main-view.html',
                ...(harness.shellSupportsDetachHandshake ? { detachHandshake: true as const } : {}),
              },
            },
            dir: '/plugins/mivo',
          },
          html: 'main-view.html',
          tabId: harness.shellTabId,
          supportsDetachHandshake: harness.shellSupportsDetachHandshake,
        }),
      );
    },
  };
});

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { GhostWebviewBody } from '../ghostPanelBody';
import { __resetGhostPanelDetachRegistryForTest } from '../ghostPanelDetach';
import { PanelDragController } from '@/layout/PanelDragController';
import { SidebarTabWindowLayout } from '@/components/layout/SidebarTabWindowLayout';
import { moveTabToGroup } from '@/features/right-sidebar/moveTab';
import { __resetTabGroupsForTest, getTabGroup, setTabGroup } from '@/features/right-sidebar/tabGroups';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
} from '@/features/right-sidebar/globalTabs';
import { openPluginInWindow } from '@/features/right-sidebar/pluginPlacement';
import { __resetSidebarTabWindowsStateForTest } from '@/lib/sidebarTabWindowState';
import type { GhostManifest, InstalledGhost } from '../../../shared/ghost';
import { createDefaultLayout, type Layout } from '../../../shared/layoutTree';

function makeOptInGhost(id = 'mivo', detachHandshake = true): InstalledGhost {
  const manifest: GhostManifest = {
    schemaVersion: 3,
    id,
    name: id,
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    minCindyVersion: '1.2.3',
    mainView: {
      html: 'main-view.html',
      ...(detachHandshake ? { detachHandshake: true as const } : {}),
    },
  };
  return {
    manifest,
    dir: `/plugins/${id}`,
    enabled: true,
  } as unknown as InstalledGhost;
}

function attachSendSpy(container: ParentNode) {
  const webview = container.querySelector('webview') as
    | (HTMLElement & { send?: ReturnType<typeof vi.fn> })
    | null;
  if (!webview) throw new Error('expected mounted <webview>');
  const sent: Array<{ channel: string; payload: GhostPanelLifecycleMessage }> = [];
  const send = vi.fn((channel: string, payload: GhostPanelLifecycleMessage) => {
    sent.push({ channel, payload });
  });
  webview.send = send;
  const replyDetachReady = (requestId: string) => {
    webview.dispatchEvent(
      Object.assign(new Event('ipc-message'), {
        channel: GHOST_PANEL_DETACH_READY_CHANNEL,
        args: [{ type: GHOST_PANEL_DETACH_READY_CHANNEL, requestId }],
      }),
    );
  };
  return { webview, send, sent, replyDetachReady };
}

function makeRect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    left: x,
    top: y,
    width,
    height,
    right: x + width,
    bottom: y + height,
    toJSON: () => ({}),
  } as DOMRect;
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeSwapLayout(): Layout {
  return createDefaultLayout();
}

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  __resetGhostPanelDetachRegistryForTest();
  __resetTabGroupsForTest();
  __resetGlobalTabsForTest();
  __resetSidebarTabWindowsStateForTest();
  setDataOwnerGeneration('owner-contract', 1);
  harness.onShellMount = undefined;
  harness.onShellUnmount = undefined;
  harness.shellTabId = 'g_mivo';
  harness.shellSupportsDetachHandshake = true;
  harness.isTabWindow = false;
});

afterEach(() => {
  cleanup();
  // Drain PanelDragController's 100ms click-swallow cleanup timer so no capture listener leaks across tests.
  vi.advanceTimersByTime(150);
  __resetGhostPanelDetachRegistryForTest();
  __resetTabGroupsForTest();
  __resetGlobalTabsForTest();
  __resetSidebarTabWindowsStateForTest();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  vi.useRealTimers();
});

describe('PanelDragController detach handshake contract (SC2)', () => {
  function mountDragScene(opts: { supportsDetachHandshake: boolean }) {
    const order: string[] = [];
    const layout = makeSwapLayout();
    const layoutSet = vi.fn(async (next: Layout) => {
      order.push('layout.set');
      return { layout: next, persisted: true };
    });
    window.electronAPI = {
      layout: {
        getStateSync: () => ({ layout }),
        set: layoutSet,
      },
    } as unknown as Window['electronAPI'];

    const rowRef = createRef<HTMLDivElement>();
    const sidebarBlockRef = createRef<HTMLDivElement>();
    const ghost = makeOptInGhost('mivo', opts.supportsDetachHandshake);
    const rendered = render(
      createElement(
        'div',
        { ref: rowRef },
        createElement('main', { 'data-panel-drag-root': 'chat-main' }),
        createElement(
          'aside',
          { 'data-panel-drag-root': 'right-tabs' },
          createElement('div', { 'data-panel-drag-handle': 'true' }),
          createElement(GhostWebviewBody, {
            ghost,
            html: 'main-view.html',
            tabId: 'g_mivo',
            supportsDetachHandshake: opts.supportsDetachHandshake,
          }),
        ),
        createElement(PanelDragController, { rowRef, sidebarBlockRef, enabled: true }),
      ),
    );
    const chatEl = rendered.container.querySelector('[data-panel-drag-root="chat-main"]')!;
    const rightEl = rendered.container.querySelector('[data-panel-drag-root="right-tabs"]')!;
    vi.spyOn(chatEl, 'getBoundingClientRect').mockReturnValue(makeRect(0, 0, 600, 600));
    vi.spyOn(rightEl, 'getBoundingClientRect').mockReturnValue(makeRect(600, 0, 360, 600));
    const spy = attachSendSpy(rendered.container);
    const handle = rendered.container.querySelector('[data-panel-drag-handle]')!;
    return { rendered, layoutSet, order, spy, handle };
  }

  it('commits layout.set strictly after detach-ready on panel drag swap', async () => {
    const { layoutSet, order, spy, handle } = mountDragScene({ supportsDetachHandshake: true });
    spy.send.mockImplementation((channel: string, payload: GhostPanelLifecycleMessage) => {
      spy.sent.push({ channel, payload });
      order.push(`will-detach:${payload.reason}`);
    });

    fireEvent.pointerDown(handle, { button: 0, clientX: 700, clientY: 20 });
    fireEvent.pointerMove(document, { clientX: 200, clientY: 100 });
    fireEvent.pointerUp(document, { clientX: 200, clientY: 100 });

    // 插件尚未回执前，layout.set 绝对不能被调用。
    await flushMicrotasks();
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].channel).toBe(GHOST_PANEL_LIFECYCLE_CHANNEL);
    expect(spy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'move',
      deadlineMs: GHOST_PANEL_DETACH_DEADLINE_MS,
    });
    expect(layoutSet).not.toHaveBeenCalled();

    order.push('detach-ready');
    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(layoutSet).toHaveBeenCalledTimes(1);

    expect(order).toEqual(['will-detach:move', 'detach-ready', 'layout.set']);
  });

  it('commits layout.set at the 1500ms deadline if the opt-in plugin does not reply', async () => {
    const { layoutSet, spy, handle } = mountDragScene({ supportsDetachHandshake: true });

    fireEvent.pointerDown(handle, { button: 0, clientX: 700, clientY: 20 });
    fireEvent.pointerMove(document, { clientX: 200, clientY: 100 });
    fireEvent.pointerUp(document, { clientX: 200, clientY: 100 });

    expect(spy.sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(GHOST_PANEL_DETACH_DEADLINE_MS - 1);
    expect(layoutSet).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(layoutSet).toHaveBeenCalledTimes(1);
  });

  it('does not wait or send will-detach on cancelled drag (Escape) or unopted plugin', () => {
    const cancelled = mountDragScene({ supportsDetachHandshake: true });
    fireEvent.pointerDown(cancelled.handle, { button: 0, clientX: 700, clientY: 20 });
    fireEvent.pointerMove(document, { clientX: 200, clientY: 100 });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(cancelled.spy.sent).toHaveLength(0);
    expect(cancelled.layoutSet).not.toHaveBeenCalled();
    cancelled.rendered.unmount();

    const legacy = mountDragScene({ supportsDetachHandshake: false });
    fireEvent.pointerDown(legacy.handle, { button: 0, clientX: 700, clientY: 20 });
    fireEvent.pointerMove(document, { clientX: 200, clientY: 100 });
    fireEvent.pointerUp(document, { clientX: 200, clientY: 100 });
    expect(legacy.spy.sent).toHaveLength(0);
    expect(legacy.layoutSet).toHaveBeenCalledTimes(1);
  });
});

describe('moveTabToGroup & openPluginInWindow detach handshake contract (SC2)', () => {
  it('waits for detach-ready (or 1500ms) before committing cross-group moveTabToGroup', async () => {
    const ghost = makeOptInGhost('mivo', true);
    const { container } = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'main-view.html',
        tabId: 'g_mivo',
        supportsDetachHandshake: true,
      }),
    );
    const spy = attachSendSpy(container);
    setTabGroup('g_mivo', 'left');

    moveTabToGroup('g_mivo', 'right', null);
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'move',
      deadlineMs: 1500,
    });
    expect(getTabGroup('g_mivo')).toBe('left');

    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(getTabGroup('g_mivo')).toBe('right');
  });

  it('waits for detach-ready before popping out a mounted opt-in plugin via openPluginInWindow', async () => {
    const open = vi.fn(async () => {});
    window.electronAPI = {
      sidebarTabWindow: { open, focus: vi.fn() },
    } as unknown as Window['electronAPI'];
    const ghost = makeOptInGhost('mivo', true);
    const tab = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    const { container } = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'main-view.html',
        tabId: tab.id,
        supportsDetachHandshake: true,
      }),
    );
    const spy = attachSendSpy(container);

    openPluginInWindow(ghost);
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'popout',
      deadlineMs: 1500,
    });
    expect(open).not.toHaveBeenCalled();

    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe('SidebarTabWindowLayout mergeBackTab & teardown detach handshake contract (SC2)', () => {
  function mountTabWindow(opts: { supportsDetachHandshake: boolean }) {
    harness.isTabWindow = true;
    harness.shellSupportsDetachHandshake = opts.supportsDetachHandshake;
    const ghost = makeOptInGhost('mivo', opts.supportsDetachHandshake);
    const tab = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    harness.shellTabId = tab.id;

    const order: string[] = [];
    let triggerTeardown: (() => void) | undefined;
    const subscribe = () => () => {};
    const mergeBack = vi.fn(async () => {
      order.push('mergeBack');
    });
    const teardownDone = vi.fn(async () => {
      order.push('teardown-done');
    });
    harness.onShellUnmount = () => order.push('shell-unmounted');

    window.electronAPI = {
      platform: 'darwin',
      sidebarTabWindow: {
        getState: async () => ({}),
        onStateChanged: subscribe,
        focus: async () => {},
        closeForTab: async () => {},
        getAssignment: async () => ({
          windowId: 'w1',
          sessionId: null,
          tabs: [{ tabId: tab.id, sessionId: null }],
          context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
          handoff: null,
        }),
        onAssigned: subscribe,
        rendererReady: async () => {},
        presentationReady: async () => {},
        mergeBack,
        adoptTab: async () => {},
        onCloseRequested: subscribe,
        onTeardown: (cb: () => void) => {
          triggerTeardown = cb;
          return () => {};
        },
        teardownDone,
        onVisibilityChanged: subscribe,
        onLocaleChanged: subscribe,
      },
    } as unknown as Window['electronAPI'];

    const rendered = render(createElement(SidebarTabWindowLayout));
    return {
      rendered,
      order,
      mergeBack,
      teardownDone,
      triggerTeardown: () => triggerTeardown?.(),
    };
  }

  it('waits for detach-ready before mergeBack IPC and skips a second wait on immediate teardown', async () => {
    const scene = mountTabWindow({ supportsDetachHandshake: true });
    await act(async () => {
      await Promise.resolve();
    });
    const spy = attachSendSpy(scene.rendered.container);
    spy.send.mockImplementation((channel: string, payload: GhostPanelLifecycleMessage) => {
      spy.sent.push({ channel, payload });
      scene.order.push(`will-detach:${payload.reason}`);
    });

    const mergeButton = screen.getByRole('button', { name: 'rightSidebar.tabWindow.mergeBack' });
    fireEvent.click(mergeButton);

    await Promise.resolve();
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'merge-back',
      deadlineMs: 1500,
    });
    expect(scene.mergeBack).not.toHaveBeenCalled();

    scene.order.push('detach-ready');
    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(scene.mergeBack).toHaveBeenCalledTimes(1);

    // 同一次合回进入 H1 拆窗：不再发第二轮 will-detach，也不再等待第二轮 1500ms。
    await act(async () => {
      scene.triggerTeardown();
    });
    expect(spy.sent).toHaveLength(1);
    expect(scene.teardownDone).toHaveBeenCalledTimes(1);
    expect(scene.order).toEqual([
      'will-detach:merge-back',
      'detach-ready',
      'mergeBack',
      'shell-unmounted',
      'teardown-done',
    ]);
  });

  it('waits for detach-ready (or 1500ms) on direct H1 teardown before unmounting shell and replying teardown-done', async () => {
    const scene = mountTabWindow({ supportsDetachHandshake: true });
    await act(async () => {
      await Promise.resolve();
    });
    const spy = attachSendSpy(scene.rendered.container);
    spy.send.mockImplementation((channel: string, payload: GhostPanelLifecycleMessage) => {
      spy.sent.push({ channel, payload });
      scene.order.push(`will-detach:${payload.reason}`);
    });

    await act(async () => {
      scene.triggerTeardown();
    });

    // 插件未回执前，shell 必须仍挂载，teardown-done 不得提前发送。
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'teardown',
      deadlineMs: 1500,
    });
    expect(scene.rendered.container.querySelector('webview')).not.toBeNull();
    expect(scene.teardownDone).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(GHOST_PANEL_DETACH_DEADLINE_MS - 1);
    });
    expect(scene.teardownDone).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(scene.rendered.container.querySelector('webview')).toBeNull();
    expect(scene.teardownDone).toHaveBeenCalledTimes(1);
    expect(scene.order).toEqual([
      'will-detach:teardown',
      'shell-unmounted',
      'teardown-done',
    ]);
  });
});
