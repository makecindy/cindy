/**
 * @vitest-environment jsdom
 *
 * 测试价值（SC2）
 * - 生产入口与可观察结果：真实 PanelDragController、moveTabToGroup、openPluginInWindow / openPluginInSidebar、
 *   mergeSidebarWindowBack、SidebarWindowLayout 与 SidebarTabWindowLayout（mergeBackTab、原生关窗 / ⌘W 与 H1 onTeardown），
 *   不 mock prepareGhostPanelsForDetach；断言 layout.set / 跨组改归属 / popout open / 合并回主窗与拆卸卸载严格发生在 detach-ready
 *   之后（或在 1500ms 截止之后），同一次 mergeBack 进入 teardown 不等第二轮，取消拖动、未声明插件与
 *   mainView.multiple=true 保留整页零误发/零等待，主窗调用 mergeSidebarWindowBack 会转发握手到分离侧栏窗，
 *   独立窗原生关窗/⌘W 在删页签卸载 webview 前完成握手，以及打开目标并发切换以最后一次选择为准。
 * - Bug / 规则依据：makecindy/cindy#14945（SC2 集成/契约验证 + 反证：撤除入口 await 或回归修复即变红）及 PR #15325 Greptile / Codex review。
 * - 现有覆盖缺口：此前各拖动、跨组、弹出与合并入口均同步或直接卸载 <webview>，无存盘握手顺序与等待期切任务/多实例整页回归测试。
 * - 最小失败输入：挂载带 detachHandshake:true 的真实 GhostWebviewBody，执行拖动换位、跨组移动、
 *   多实例整页打开侧栏/弹出、等待期切任务整栏合并与独立窗合并回主窗/直接拆窗。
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
  shellExtraTabIds: [] as string[],
  shellSupportsDetachHandshake: true,
  isTabWindow: false,
  isSidebarWindow: false,
  shortcuts: new Map<string, () => unknown>(),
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
vi.mock('@/lib/sidebarWindow', () => ({
  isSidebarWindow: () => harness.isSidebarWindow,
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
vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcut(name: string, handler: () => unknown) {
    harness.shortcuts.set(name, handler);
  },
}));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseShortcutShellOwner() {} }));
vi.mock('@/hooks/useLocale', () => ({ useLocale: () => ({ setDisplayLocale() {} }) }));
vi.mock('@/components/ui/toast', () => ({ ToastContainer: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));
vi.mock('@/features/right-sidebar/lib/executeSidebarCommand', () => ({
  executeSidebarCommand: vi.fn(),
}));

// 轻壳替代重 RightSidebarShell，但在其内部渲染真实 GhostWebviewBody，使 prepareGhostPanelsForDetach
// 走真实注册表与真实 <webview> DOM 事件链路（绝不 mock prepareGhostPanelsForDetach）。
vi.mock('@/features/right-sidebar/RightSidebarShell', async () => {
  const { GhostWebviewBody: RealGhostWebviewBody } = await import('../ghostPanelBody');
  const { useGlobalTabs: useRealGlobalTabs } = await import(
    '@/features/right-sidebar/globalTabs'
  );
  return {
    RightSidebarShell: ({
      hostedTabIds,
      onActiveTabChange,
      topbarTrailing,
    }: {
      hostedTabIds?: ReadonlySet<string>;
      onActiveTabChange?: (tabId: string | null) => void;
      topbarTrailing?: React.ReactNode;
    }) => {
      const globalTabs = useRealGlobalTabs();
      const candidateTabIds = [harness.shellTabId, ...harness.shellExtraTabIds];
      const visibleTabIds = candidateTabIds.filter((tabId) => {
        const hosted = !hostedTabIds || hostedTabIds.has(tabId);
        if (!hosted) return false;
        if (!tabId.startsWith('g_')) return true;
        return globalTabs.some((tab) => tab.id === tabId);
      });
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
        ...visibleTabIds.map((tabId) => {
          const pluginId = tabId.startsWith('g_') ? tabId.slice(2) : 'mivo';
          return createElement(RealGhostWebviewBody, {
            key: tabId,
            ghost: {
              manifest: {
                schemaVersion: 3,
                id: pluginId,
                name: pluginId,
                version: '1.0.0',
                kind: 'chip',
                entry: 'main.js',
                minCindyVersion: '1.2.3',
                mainView: {
                  html: 'main-view.html',
                  ...(harness.shellSupportsDetachHandshake
                    ? { detachHandshake: true as const }
                    : {}),
                },
              },
              dir: `/plugins/${pluginId}`,
            },
            html: 'main-view.html',
            tabId,
            supportsDetachHandshake: harness.shellSupportsDetachHandshake,
          });
        }),
      );
    },
  };
});

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { GhostWebviewBody } from '../ghostPanelBody';
import {
  __resetGhostPanelDetachRegistryForTest,
  hasGhostPanelsForDetach,
} from '../ghostPanelDetach';
import { PanelDragController } from '@/layout/PanelDragController';
import { SidebarTabWindowLayout } from '@/components/layout/SidebarTabWindowLayout';
import { SidebarWindowLayout } from '@/components/layout/SidebarWindowLayout';
import { moveTabToGroup } from '@/features/right-sidebar/moveTab';
import { __resetTabGroupsForTest, getTabGroup, setTabGroup } from '@/features/right-sidebar/tabGroups';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  findGlobalTab,
  getActiveGlobalTabId,
  isPluginWindowPlacement,
  rememberPluginWindowPlacement,
  removeGlobalTab,
} from '@/features/right-sidebar/globalTabs';
import {
  focusExistingPluginTab,
  openPluginInSidebar,
  openPluginInWindow,
} from '@/features/right-sidebar/pluginPlacement';
import { detachRightSidebarTab } from '@/features/right-sidebar/lib/detachSidebarTab';
import { mergeSidebarWindowBack } from '@/features/right-sidebar/lib/mergeSidebarWindowBack';
import { _resetStore, importTabSnapshot } from '@/features/right-sidebar/store';
import {
  __resetSidebarTabWindowsStateForTest,
  __setSidebarTabWindowsStateForTest,
} from '@/lib/sidebarTabWindowState';
import { RsbWindowController } from '../../../main/right-sidebar-window/controller';
import {
  RSB_WINDOW_CANCEL_MERGE_BACK_CHANNEL,
  RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL,
  type RsbWindowPrepareMergeBackPayload,
} from '../../../shared/rightSidebarWindow';
import { SidebarTabWindowsController } from '../../../main/sidebar-tab-window/controller';
import {
  SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL,
  type SidebarTabWindowAssignmentPayload,
} from '../../../shared/sidebarTabWindow';
import type { BrowserWindow, WebContents } from 'electron';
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
  _resetStore();
  __resetGhostPanelDetachRegistryForTest();
  __resetTabGroupsForTest();
  __resetGlobalTabsForTest();
  __resetSidebarTabWindowsStateForTest();
  setDataOwnerGeneration('owner-contract', 1);
  harness.onShellMount = undefined;
  harness.onShellUnmount = undefined;
  harness.shellTabId = 'g_mivo';
  harness.shellExtraTabIds = [];
  harness.shellSupportsDetachHandshake = true;
  harness.isTabWindow = false;
  harness.isSidebarWindow = false;
  harness.shortcuts.clear();
});

afterEach(() => {
  cleanup();
  // Drain PanelDragController's 100ms click-swallow cleanup timer so no capture listener leaks across tests.
  vi.advanceTimersByTime(150);
  _resetStore();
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

  it('notifies intervening tab-group:left panels on non-adjacent root swap and re-applies swap onto latest layout', async () => {
    const base = createDefaultLayout();
    const content = base.content as Extract<Layout['content'], { type: 'split' }>;
    // 构造非相邻根子节点：[right-tabs, tab-group:left, chat-main]
    const makeThreeWayLayout = (fractions: [number, number, number]): Layout => ({
      ...base,
      content: {
        ...content,
        children: [
          {
            fraction: fractions[0],
            node: { type: 'pane', id: 'right', panelKind: 'right-tabs' },
          },
          {
            fraction: fractions[1],
            node: { type: 'pane', id: 'left-grp', panelKind: 'tab-group:left' },
          },
          {
            fraction: fractions[2],
            node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 },
          },
        ],
      },
    });
    let currentLayout = makeThreeWayLayout([0.3, 0.2, 0.5]);
    const layoutSet = vi.fn(async (next: Layout) => ({ layout: next, persisted: true }));
    window.electronAPI = {
      layout: {
        getStateSync: () => ({ layout: currentLayout }),
        set: layoutSet,
      },
    } as unknown as Window['electronAPI'];

    const rowRef = createRef<HTMLDivElement>();
    const sidebarBlockRef = createRef<HTMLDivElement>();
    const ghost = makeOptInGhost('mivo', true);
    const rendered = render(
      createElement(
        'div',
        { ref: rowRef },
        createElement(
          'aside',
          { 'data-panel-drag-root': 'right-tabs' },
          createElement('div', { 'data-panel-drag-handle': 'true' }),
        ),
        createElement(
          'section',
          { 'data-panel-drag-root': 'tab-group:left' },
          createElement(GhostWebviewBody, {
            ghost,
            html: 'main-view.html',
            tabId: 'g_mivo',
            supportsDetachHandshake: true,
          }),
        ),
        createElement('main', { 'data-panel-drag-root': 'chat-main' }),
        createElement(PanelDragController, { rowRef, sidebarBlockRef, enabled: true }),
      ),
    );
    const rightEl = rendered.container.querySelector('[data-panel-drag-root="right-tabs"]')!;
    const leftGroupEl = rendered.container.querySelector('[data-panel-drag-root="tab-group:left"]')!;
    const chatEl = rendered.container.querySelector('[data-panel-drag-root="chat-main"]')!;
    vi.spyOn(rightEl, 'getBoundingClientRect').mockReturnValue(makeRect(0, 0, 320, 600));
    vi.spyOn(leftGroupEl, 'getBoundingClientRect').mockReturnValue(makeRect(320, 0, 260, 600));
    vi.spyOn(chatEl, 'getBoundingClientRect').mockReturnValue(makeRect(580, 0, 600, 600));
    const spy = attachSendSpy(rendered.container);
    const handle = rendered.container.querySelector('[data-panel-drag-handle]')!;

    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 20 });
    fireEvent.pointerMove(document, { clientX: 900, clientY: 100 });
    fireEvent.pointerUp(document, { clientX: 900, clientY: 100 });

    // 夹在中间的 tab-group:left 里的插件必须收到 will-detach。
    expect(spy.sent).toHaveLength(1);
    expect(layoutSet).not.toHaveBeenCalled();

    // 握手期间外部调整了分栏比例：提交时必须基于最新布局重算，不能覆盖新比例。
    currentLayout = makeThreeWayLayout([0.25, 0.25, 0.5]);
    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(layoutSet).toHaveBeenCalledTimes(1);
    const committedContent = layoutSet.mock.calls[0][0].content as Extract<
      Layout['content'],
      { type: 'split' }
    >;
    expect(committedContent.children.map((c) => c.fraction)).toEqual([0.5, 0.25, 0.25]);
  });

  it('re-collects newly mounted opt-in panels before layout.set within remaining 1500ms budget during panel drag swap', async () => {
    const order: string[] = [];
    const base = createDefaultLayout();
    const content = base.content as Extract<Layout['content'], { type: 'split' }>;
    // 右栏位于聊天区左侧：[right-tabs, chat-main]
    const leftRightLayout: Layout = {
      ...base,
      content: {
        ...content,
        children: [
          { fraction: 0.35, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
          { fraction: 0.65, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
        ],
      },
    };
    const layoutSet = vi.fn(async (next: Layout) => {
      order.push('layout.set');
      return { layout: next, persisted: true };
    });
    window.electronAPI = {
      layout: {
        getStateSync: () => ({ layout: leftRightLayout }),
        set: layoutSet,
      },
    } as unknown as Window['electronAPI'];

    const rowRef = createRef<HTMLDivElement>();
    const sidebarBlockRef = createRef<HTMLDivElement>();
    const ghostA = makeOptInGhost('mivo-a', true);
    const ghostB = makeOptInGhost('mivo-b', true);
    const renderTree = (includeB: boolean) =>
      createElement(
        'div',
        { ref: rowRef },
        createElement(
          'aside',
          { 'data-panel-drag-root': 'right-tabs' },
          createElement('div', { 'data-panel-drag-handle': 'true' }),
          createElement(
            'div',
            { 'data-testid': 'panel-a' },
            createElement(GhostWebviewBody, {
              ghost: ghostA,
              html: 'main-view.html',
              tabId: 'g_mivo_a',
              supportsDetachHandshake: true,
            }),
          ),
          includeB
            ? createElement(
                'div',
                { 'data-testid': 'panel-b' },
                createElement(GhostWebviewBody, {
                  ghost: ghostB,
                  html: 'main-view.html',
                  tabId: 'g_mivo_b',
                  supportsDetachHandshake: true,
                }),
              )
            : null,
        ),
        createElement('main', { 'data-panel-drag-root': 'chat-main' }),
        createElement(PanelDragController, { rowRef, sidebarBlockRef, enabled: true }),
      );

    const rendered = render(renderTree(false));
    const rightEl = rendered.container.querySelector('[data-panel-drag-root="right-tabs"]')!;
    const chatEl = rendered.container.querySelector('[data-panel-drag-root="chat-main"]')!;
    vi.spyOn(rightEl, 'getBoundingClientRect').mockReturnValue(makeRect(0, 0, 360, 600));
    vi.spyOn(chatEl, 'getBoundingClientRect').mockReturnValue(makeRect(360, 0, 600, 600));
    const spyA = attachSendSpy(screen.getByTestId('panel-a'));
    spyA.send.mockImplementation((channel: string, payload: GhostPanelLifecycleMessage) => {
      spyA.sent.push({ channel, payload });
      order.push('will-detach:a');
    });
    const handle = rendered.container.querySelector('[data-panel-drag-handle]')!;

    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 20 });
    fireEvent.pointerMove(document, { clientX: 600, clientY: 100 });
    fireEvent.pointerUp(document, { clientX: 600, clientY: 100 });

    await flushMicrotasks();
    expect(spyA.sent).toHaveLength(1);
    expect(layoutSet).not.toHaveBeenCalled();

    // 等待 400ms 期间用户在同一栏打开声明了 detachHandshake 的插件 B。
    await vi.advanceTimersByTimeAsync(400);
    rendered.rerender(renderTree(true));
    const spyB = attachSendSpy(screen.getByTestId('panel-b'));
    spyB.send.mockImplementation((channel: string, payload: GhostPanelLifecycleMessage) => {
      spyB.sent.push({ channel, payload });
      order.push('will-detach:b');
    });

    // A 回执后不得跳过 B 直接提交 layout.set，也不得重复通知 A；B 必须在剩余 1100ms 预算内握手。
    order.push('detach-ready:a');
    spyA.replyDetachReady(spyA.sent[0].payload.requestId);
    await flushMicrotasks(6);
    expect(layoutSet).not.toHaveBeenCalled();
    expect(spyA.sent).toHaveLength(1);
    expect(spyB.sent).toHaveLength(1);
    expect(spyB.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'move',
      deadlineMs: GHOST_PANEL_DETACH_DEADLINE_MS - 400,
    });

    order.push('detach-ready:b');
    spyB.replyDetachReady(spyB.sent[0].payload.requestId);
    await flushMicrotasks(6);
    expect(layoutSet).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      'will-detach:a',
      'detach-ready:a',
      'will-detach:b',
      'detach-ready:b',
      'layout.set',
    ]);

    // 二轮补握手若无回执，仍在总 1500ms 预算到期时放行提交（不得重新给满 1500ms）。
    layoutSet.mockClear();
    rendered.rerender(renderTree(false));
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 20 });
    fireEvent.pointerMove(document, { clientX: 600, clientY: 100 });
    fireEvent.pointerUp(document, { clientX: 600, clientY: 100 });
    await flushMicrotasks();
    expect(spyA.sent).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(600);
    rendered.rerender(renderTree(true));
    const spyB2 = attachSendSpy(screen.getByTestId('panel-b'));
    spyA.replyDetachReady(spyA.sent[1].payload.requestId);
    await flushMicrotasks(6);
    expect(spyB2.sent).toHaveLength(1);
    expect(spyB2.sent[0].payload.deadlineMs).toBe(GHOST_PANEL_DETACH_DEADLINE_MS - 600);
    expect(layoutSet).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(GHOST_PANEL_DETACH_DEADLINE_MS - 600 - 1);
    expect(layoutSet).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks(6);
    expect(layoutSet).toHaveBeenCalledTimes(1);
  });
});

describe('moveTabToGroup, openPluginInWindow, detachRightSidebarTab & mergeSidebarWindowBack contract (SC2)', () => {
  it('waits for detach-ready (or 1500ms) before committing cross-group moveTabToGroup', async () => {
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
    setTabGroup(tab.id, 'left');

    moveTabToGroup(tab.id, 'right', null);
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'move',
      deadlineMs: 1500,
    });
    expect(getTabGroup(tab.id)).toBe('left');

    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(getTabGroup(tab.id)).toBe('right');
  });

  it('aborts moveTabToGroup when cancelled back, closed, or popped out during handshake', async () => {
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
    setTabGroup(tab.id, 'left');

    // 1) left -> right 握手途中又取消回 left：不能被旧 await 搬去 right。
    moveTabToGroup(tab.id, 'right', null);
    expect(moveTabToGroup(tab.id, 'left', null)).toBe(false);
    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(getTabGroup(tab.id)).toBe('left');

    // 2) 握手途中页签被关闭：不写入目标分组 bottom。
    moveTabToGroup(tab.id, 'bottom', null);
    removeGlobalTab(tab.id);
    spy.replyDetachReady(spy.sent[1].payload.requestId);
    await flushMicrotasks();
    expect(getTabGroup(tab.id)).not.toBe('bottom');

    // 3) 握手途中页签被弹出：不覆盖归属。
    const tab2 = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    setTabGroup(tab2.id, 'left');
    moveTabToGroup(tab2.id, 'right', null);
    __setSidebarTabWindowsStateForTest({
      [tab2.id]: { windowId: 'w-pop', sessionId: null, open: true },
    });
    spy.replyDetachReady(spy.sent[2].payload.requestId);
    await flushMicrotasks();
    expect(getTabGroup(tab2.id)).toBe('left');
  });

  it('waits for detach-ready before popping out a mounted opt-in plugin via openPluginInWindow and deduplicates re-entry', async () => {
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
    // 握手途中重复触发：不发第二轮、不开两次窗。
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

  it('waits for full-page GhostMainViewHost detach handshake before addGlobalPluginTab/open in openPluginInWindow and openPluginInSidebar', async () => {
    const open = vi.fn(async () => {});
    window.electronAPI = {
      sidebarTabWindow: { open, focus: vi.fn(), returnTab: vi.fn() },
    } as unknown as Window['electronAPI'];
    const ghost = makeOptInGhost('mivo', true);
    // 模拟整页视图(/apps/mivo)：无 tabId，显式标记 isMainView。
    const { container } = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'main-view.html',
        isMainView: true,
        supportsDetachHandshake: true,
      }),
    );
    const spy = attachSendSpy(container);

    openPluginInWindow(ghost);
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload.reason).toBe('popout');
    // 握手未完前不得先建全局页签（否则 useSingleInstanceViewGuard 会立刻 unmount 整页）。
    expect(findGlobalTab('g_mivo')).toBeNull();
    expect(open).not.toHaveBeenCalled();

    // 握手途中用户改为放回侧边栏记忆：取消本次弹出。
    rememberPluginWindowPlacement('mivo', false);
    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(open).not.toHaveBeenCalled();
    expect(findGlobalTab('g_mivo')).toBeNull();

    // 从整页切到侧边栏：同样先等 will-detach(move) 再建全局页签。
    const sidebarPromise = openPluginInSidebar(ghost, 'main');
    expect(spy.sent).toHaveLength(2);
    expect(spy.sent[1].payload.reason).toBe('move');
    expect(findGlobalTab('g_mivo')).toBeNull();
    spy.replyDetachReady(spy.sent[1].payload.requestId);
    await sidebarPromise;
    expect(findGlobalTab('g_mivo')).not.toBeNull();
  });

  it('does not send will-detach to retained full-page GhostMainViewHost when mainView.multiple is true, while still handshaking a popped-out sidebar tab', async () => {
    const open = vi.fn(async () => {});
    window.electronAPI = {
      sidebarTabWindow: { open, focus: vi.fn(), returnTab: vi.fn() },
    } as unknown as Window['electronAPI'];
    const base = makeOptInGhost('multi', true);
    const multiGhost: InstalledGhost = {
      ...base,
      manifest: {
        ...base.manifest,
        mainView: { ...base.manifest.mainView!, multiple: true },
      },
    };
    const mainPage = render(
      createElement(GhostWebviewBody, {
        ghost: multiGhost,
        html: 'main-view.html',
        isMainView: true,
        allowMultiple: true,
        supportsDetachHandshake: true,
      }),
    );
    const mainSpy = attachSendSpy(mainPage.container);

    // 1) 无侧栏页签时直接弹出独立窗：mainView.multiple=true 不会卸载整页，不得误发 will-detach。
    openPluginInWindow(multiGhost);
    expect(mainSpy.sent).toHaveLength(0);
    expect(findGlobalTab('g_multi')).not.toBeNull();
    expect(open).toHaveBeenCalledTimes(1);

    // 2) 从整页打开侧栏页签：整页与侧栏并存，同样不得向整页发 will-detach。
    removeGlobalTab('g_multi');
    open.mockClear();
    await openPluginInSidebar(multiGhost, 'main');
    expect(mainSpy.sent).toHaveLength(0);
    expect(findGlobalTab('g_multi')).not.toBeNull();

    // 3) 整页与侧栏页签同时挂载时弹出独立窗：仅会被卸载的侧栏页签收 will-detach，整页零通知。
    const sidebarTab = render(
      createElement(GhostWebviewBody, {
        ghost: multiGhost,
        html: 'main-view.html',
        tabId: 'g_multi',
        allowMultiple: true,
        supportsDetachHandshake: true,
      }),
    );
    const tabSpy = attachSendSpy(sidebarTab.container);
    openPluginInWindow(multiGhost);
    expect(mainSpy.sent).toHaveLength(0);
    expect(tabSpy.sent).toHaveLength(1);
    expect(tabSpy.sent[0].payload.reason).toBe('popout');
    expect(open).not.toHaveBeenCalled();

    tabSpy.replyDetachReady(tabSpy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('waits for detach-ready in detachRightSidebarTab and aborts on data owner generation switch', async () => {
    const open = vi.fn(async (_req: unknown) => {});
    window.electronAPI = {
      sidebarTabWindow: { open },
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

    detachRightSidebarTab({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
    });
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload.reason).toBe('popout');
    expect(open).not.toHaveBeenCalled();

    // 握手期间切换账号代次：不得向新账号弹出旧页签。
    setDataOwnerGeneration('owner-next', 2);
    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(open).not.toHaveBeenCalled();

    // 恢复原账号代次后正常弹出。
    setDataOwnerGeneration('owner-contract', 3);
    detachRightSidebarTab({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
    });
    expect(spy.sent).toHaveLength(2);
    spy.replyDetachReady(spy.sent[1].payload.requestId);
    await flushMicrotasks();
    expect(open).toHaveBeenCalledTimes(1);

    // 会话级 plugin-task 页签弹出：同样先等 detach-ready 再调 openTabWindow。
    importTabSnapshot({
      sessionId: 'sess-1',
      persistable: false,
      activeTabId: 'task-tab-1',
      tabs: [{ id: 'task-tab-1', kind: 'plugin-task', state: { instanceId: 'mivo', taskId: 't1' } }],
    });
    const taskRender = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'task-view.html',
        tabId: 'task-tab-1',
        supportsDetachHandshake: true,
      }),
    );
    const taskSpy = attachSendSpy(taskRender.container);
    detachRightSidebarTab({
      tabId: 'task-tab-1',
      sessionId: 'sess-1',
      context: { workdir: null, remoteHostId: null },
    });
    expect(taskSpy.sent).toHaveLength(1);
    expect(taskSpy.sent[0].payload.reason).toBe('popout');
    expect(open).toHaveBeenCalledTimes(1);
    taskSpy.replyDetachReady(taskSpy.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1][0]).toMatchObject({ tabId: 'task-tab-1', sessionId: 'sess-1' });
  });

  it('waits for detach-ready before setDetached(false) in mergeSidebarWindowBack and clears prepared state on failure', async () => {
    let rejectNext = true;
    const setDetached = vi.fn(async () => {
      if (rejectNext) {
        rejectNext = false;
        throw new Error('ipc failed');
      }
    });
    window.electronAPI = {
      rightSidebarWindow: { setDetached },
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

    const firstMerge = mergeSidebarWindowBack(null).catch((err) => err);
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload.reason).toBe('merge-back');
    expect(setDetached).not.toHaveBeenCalled();

    spy.replyDetachReady(spy.sent[0].payload.requestId);
    const err = await firstMerge;
    expect(err).toBeInstanceOf(Error);
    expect(setDetached).toHaveBeenCalledTimes(1);
    // 失败后去重标记已清理，后续 teardown / merge-back 仍会正常触发握手。
    expect(hasGhostPanelsForDetach([tab.id], { reason: 'teardown' })).toBe(true);
  });

  it('re-collects current session snapshot and newly mounted opt-in panel within remaining 1500ms budget when session switches during mergeSidebarWindowBack', async () => {
    const setDetached = vi.fn(async () => ({ detached: false, lastOpen: true, open: false }));
    let currentContext = {
      sessionId: 'sess-a' as string | null,
      workdir: null,
      remoteHostId: null,
      available: true,
    };
    const getContext = vi.fn(async () => currentContext);
    window.electronAPI = {
      rightSidebarWindow: { setDetached, getContext },
    } as unknown as Window['electronAPI'];

    importTabSnapshot({
      sessionId: 'sess-a',
      persistable: false,
      activeTabId: 'tab-a',
      tabs: [{ id: 'tab-a', kind: 'web-browser', state: { url: 'https://a.example' } }],
    });
    importTabSnapshot({
      sessionId: 'sess-b',
      persistable: false,
      activeTabId: 'tab-b',
      tabs: [{ id: 'tab-b', kind: 'web-browser', state: { url: 'https://b.example' } }],
    });

    const ghost = makeOptInGhost('mivo', true);
    const globalTab = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    const globalView = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'main-view.html',
        tabId: globalTab.id,
        supportsDetachHandshake: true,
      }),
    );
    const globalSpy = attachSendSpy(globalView.container);

    const mergePromise = mergeSidebarWindowBack('sess-a');
    expect(globalSpy.sent).toHaveLength(1);
    expect(globalSpy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'merge-back',
      deadlineMs: 1500,
    });
    expect(setDetached).not.toHaveBeenCalled();

    // 握手等待期间（400ms 后）主窗切到 sess-b，新任务挂出声明型任务面板。
    await vi.advanceTimersByTimeAsync(400);
    currentContext = {
      sessionId: 'sess-b',
      workdir: null,
      remoteHostId: null,
      available: true,
    };
    const taskBView = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'task-view.html',
        tabId: 'task-b',
        supportsDetachHandshake: true,
      }),
    );
    const taskBSpy = attachSendSpy(taskBView.container);

    globalSpy.replyDetachReady(globalSpy.sent[0].payload.requestId);
    await flushMicrotasks(8);

    // 新挂载的 task-b 在剩余 1100ms 预算内补发一次握手，仍未放行 setDetached(false)。
    expect(taskBSpy.sent).toHaveLength(1);
    expect(taskBSpy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'merge-back',
      deadlineMs: 1100,
    });
    expect(setDetached).not.toHaveBeenCalled();

    taskBSpy.replyDetachReady(taskBSpy.sent[0].payload.requestId);
    await mergePromise;

    expect(setDetached).toHaveBeenCalledTimes(1);
    expect(setDetached).toHaveBeenCalledWith(false, {
      snapshots: [
        {
          sessionId: 'sess-b',
          tabs: [{ id: 'tab-b', kind: 'web-browser', state: { url: 'https://b.example' } }],
          activeTabId: 'tab-b',
          persistable: false,
        },
        {
          sessionId: 'sess-a',
          tabs: [{ id: 'tab-a', kind: 'web-browser', state: { url: 'https://a.example' } }],
          activeTabId: 'tab-a',
          persistable: false,
        },
      ],
    });

    // 若首轮握手已耗满 1500ms 且期间从持久化会话切到内存态会话 sess-c，不再额外延长等待，
    // 但仍交回 sess-c 的内存态快照。
    globalView.unmount();
    taskBView.unmount();
    setDetached.mockClear();
    importTabSnapshot({
      sessionId: 'sess-c',
      persistable: false,
      activeTabId: 'tab-c',
      tabs: [{ id: 'tab-c', kind: 'web-browser', state: { url: 'https://c.example' } }],
    });
    const slowView = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'main-view.html',
        tabId: 'g_slow',
        supportsDetachHandshake: true,
      }),
    );
    const slowSpy = attachSendSpy(slowView.container);
    currentContext = {
      sessionId: 'sess-persisted',
      workdir: null,
      remoteHostId: null,
      available: true,
    };
    const timeoutMerge = mergeSidebarWindowBack('sess-persisted');
    expect(slowSpy.sent).toHaveLength(1);
    currentContext = {
      sessionId: 'sess-c',
      workdir: null,
      remoteHostId: null,
      available: true,
    };
    const taskCView = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'task-view.html',
        tabId: 'task-c',
        supportsDetachHandshake: true,
      }),
    );
    const taskCSpy = attachSendSpy(taskCView.container);

    await vi.advanceTimersByTimeAsync(GHOST_PANEL_DETACH_DEADLINE_MS);
    await timeoutMerge;

    expect(taskCSpy.sent).toHaveLength(0);
    expect(setDetached).toHaveBeenCalledTimes(1);
    expect(setDetached).toHaveBeenCalledWith(false, {
      snapshots: [
        {
          sessionId: 'sess-c',
          tabs: [{ id: 'tab-c', kind: 'web-browser', state: { url: 'https://c.example' } }],
          activeTabId: 'tab-c',
          persistable: false,
        },
      ],
    });
  });

  it('caps mergeSidebarWindowBack second pass to remaining 1500ms budget even when a newly mounted panel already has a longer in-flight handshake', async () => {
    const setDetached = vi.fn(async () => ({ detached: false, lastOpen: true, open: false }));
    const getContext = vi.fn(async () => ({
      sessionId: 'sess-a' as string | null,
      workdir: null,
      remoteHostId: null,
      available: true,
    }));
    window.electronAPI = {
      rightSidebarWindow: { setDetached, getContext },
    } as unknown as Window['electronAPI'];

    const ghostA = makeOptInGhost('mivo', true);
    const ghostB = makeOptInGhost('beta', true);
    const panelA = render(
      createElement(GhostWebviewBody, {
        ghost: ghostA,
        html: 'main-view.html',
        tabId: 'g_a',
        supportsDetachHandshake: true,
      }),
    );
    const spyA = attachSendSpy(panelA.container);

    // t=0ms: 整栏合并开始首轮握手（总预算 1500ms）。
    let mergeDone = false;
    const mergePromise = mergeSidebarWindowBack('sess-a').then(() => {
      mergeDone = true;
    });
    expect(spyA.sent).toHaveLength(1);
    expect(setDetached).not.toHaveBeenCalled();

    // t=900ms: 新挂载的 panel B 因跨组移动启动了一轮 1500ms 握手（截止时间在 t=2400ms）。
    await vi.advanceTimersByTimeAsync(900);
    const tabB = addGlobalPluginTab('beta', { ghost: ghostB, view: 'main' })!;
    setTabGroup(tabB.id, 'left');
    const panelB = render(
      createElement(GhostWebviewBody, {
        ghost: ghostB,
        html: 'main-view.html',
        tabId: tabB.id,
        supportsDetachHandshake: true,
      }),
    );
    const spyB = attachSendSpy(panelB.container);
    moveTabToGroup(tabB.id, 'right', null);
    expect(spyB.sent).toHaveLength(1);
    expect(spyB.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'move',
      deadlineMs: 1500,
    });
    expect(getTabGroup(tabB.id)).toBe('left');

    // t=1000ms: panel A 回执，整栏合并进入第二轮（仅剩 500ms 预算，复用 B 的在途握手且不重发）。
    await vi.advanceTimersByTimeAsync(100);
    spyA.replyDetachReady(spyA.sent[0].payload.requestId);
    await flushMicrotasks(8);
    expect(spyB.sent).toHaveLength(1);
    expect(setDetached).not.toHaveBeenCalled();

    // t=1499ms: 仍在剩余 500ms 内，继续等待 B 回执。
    await vi.advanceTimersByTimeAsync(499);
    expect(setDetached).not.toHaveBeenCalled();
    expect(mergeDone).toBe(false);

    // t=1500ms: 到达整次合并 1500ms 上限立刻放行 setDetached(false)，不等 B 到 2300ms 才回执。
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks(8);
    expect(setDetached).toHaveBeenCalledTimes(1);
    expect(mergeDone).toBe(true);
    await mergePromise;

    // B 在 t=2300ms 回执时，原跨组移动仍可正常完成。
    await vi.advanceTimersByTimeAsync(800);
    spyB.replyDetachReady(spyB.sent[0].payload.requestId);
    await flushMicrotasks(8);
    expect(getTabGroup(tabB.id)).toBe('right');
  });

  it('continues re-checking newly mounted opt-in panels across 3+ waves within the 1500ms merge-back budget', async () => {
    harness.isSidebarWindow = true;
    const setDetached = vi.fn(async () => ({ detached: false, lastOpen: false, open: false }));
    window.electronAPI = {
      rightSidebarWindow: {
        getContext: vi.fn(async () => ({
          sessionId: 'sess-a',
          workdir: null,
          remoteHostId: null,
          available: true,
        })),
        setDetached,
      },
    } as unknown as Window['electronAPI'];

    const ghostA = makeOptInGhost('alpha', true);
    const ghostB = makeOptInGhost('beta', true);
    const ghostC = makeOptInGhost('gamma', true);
    const tabA = addGlobalPluginTab('alpha', { ghost: ghostA, view: 'main' })!;
    const panelA = render(
      createElement(GhostWebviewBody, {
        ghost: ghostA,
        html: 'main-view.html',
        tabId: tabA.id,
        supportsDetachHandshake: true,
      }),
    );
    const spyA = attachSendSpy(panelA.container);

    const mergePromise = mergeSidebarWindowBack('sess-a');
    expect(spyA.sent).toHaveLength(1);
    expect(setDetached).not.toHaveBeenCalled();

    // 第 1 轮等待 A 期间挂载 B；t=100ms A 回执后应进入第 2 轮通知 B。
    const tabB = addGlobalPluginTab('beta', { ghost: ghostB, view: 'main' })!;
    const panelB = render(
      createElement(GhostWebviewBody, {
        ghost: ghostB,
        html: 'main-view.html',
        tabId: tabB.id,
        supportsDetachHandshake: true,
      }),
    );
    const spyB = attachSendSpy(panelB.container);
    await vi.advanceTimersByTimeAsync(100);
    spyA.replyDetachReady(spyA.sent[0].payload.requestId);
    await flushMicrotasks(8);
    expect(spyA.sent).toHaveLength(1);
    expect(spyB.sent).toHaveLength(1);
    expect(spyB.sent[0].payload.deadlineMs).toBeLessThanOrEqual(1400);
    expect(setDetached).not.toHaveBeenCalled();

    // 第 2 轮等待 B 期间挂载 C；t=300ms B 回执后尚余 1200ms，必须继续第 3 轮通知 C，不得直接提交合并。
    const tabC = addGlobalPluginTab('gamma', { ghost: ghostC, view: 'main' })!;
    const panelC = render(
      createElement(GhostWebviewBody, {
        ghost: ghostC,
        html: 'main-view.html',
        tabId: tabC.id,
        supportsDetachHandshake: true,
      }),
    );
    const spyC = attachSendSpy(panelC.container);
    await vi.advanceTimersByTimeAsync(200);
    spyB.replyDetachReady(spyB.sent[0].payload.requestId);
    await flushMicrotasks(8);
    expect(spyA.sent).toHaveLength(1);
    expect(spyB.sent).toHaveLength(1);
    expect(spyC.sent).toHaveLength(1);
    expect(spyC.sent[0].payload.deadlineMs).toBeLessThanOrEqual(1200);
    expect(setDetached).not.toHaveBeenCalled();

    // t=400ms C 回执后提交合并，三块面板各收到且仅收到一次 will-detach。
    await vi.advanceTimersByTimeAsync(100);
    spyC.replyDetachReady(spyC.sent[0].payload.requestId);
    await mergePromise;
    expect(setDetached).toHaveBeenCalledTimes(1);
    expect(spyA.sent).toHaveLength(1);
    expect(spyB.sent).toHaveLength(1);
    expect(spyC.sent).toHaveLength(1);
  });

  it('supersedes in-flight openPluginInWindow and openPluginInSidebar placement intent so the latest choice wins', async () => {
    const open = vi.fn(async () => {});
    window.electronAPI = {
      sidebarTabWindow: { open, focus: vi.fn(), returnTab: vi.fn(async () => {}) },
    } as unknown as Window['electronAPI'];
    const ghost = makeOptInGhost('mivo', true);
    const { container } = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'main-view.html',
        isMainView: true,
        supportsDetachHandshake: true,
      }),
    );
    const spy = attachSendSpy(container);

    // 1) 先选「在独立窗口中打开」，握手途中改选「在侧边栏中打开」：共用在途握手，旧弹窗意图立刻作废。
    openPluginInWindow(ghost);
    const sidebarPromise = openPluginInSidebar(ghost, 'main');
    expect(spy.sent).toHaveLength(1);
    expect(open).not.toHaveBeenCalled();

    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await sidebarPromise;
    await flushMicrotasks();
    expect(open).not.toHaveBeenCalled();
    expect(isPluginWindowPlacement('mivo')).toBe(false);
    expect(findGlobalTab('g_mivo')).not.toBeNull();
    expect(getActiveGlobalTabId()).toBe('g_mivo');

    // 2) 反向：先选「在侧边栏中打开」，握手途中改选「在独立窗口中打开」：最新弹窗意图胜出。
    removeGlobalTab('g_mivo');
    const sidebarPromise2 = openPluginInSidebar(ghost, 'main');
    openPluginInWindow(ghost);
    expect(spy.sent).toHaveLength(2);
    expect(open).not.toHaveBeenCalled();

    spy.replyDetachReady(spy.sent[1].payload.requestId);
    await sidebarPromise2;
    await flushMicrotasks();
    expect(open).toHaveBeenCalledTimes(1);
    expect(isPluginWindowPlacement('mivo')).toBe(true);

    // 3) 窗口 -> 侧栏 -> 窗口连续切换：最新弹窗不得被旧在途去重锁丢弃。
    open.mockClear();
    removeGlobalTab('g_mivo');
    openPluginInWindow(ghost);
    const sidebarPromise3 = openPluginInSidebar(ghost, 'main');
    openPluginInWindow(ghost);
    expect(spy.sent).toHaveLength(3);
    spy.replyDetachReady(spy.sent[2].payload.requestId);
    await sidebarPromise3;
    await flushMicrotasks();
    expect(open).toHaveBeenCalledTimes(1);
    expect(isPluginWindowPlacement('mivo')).toBe(true);
  });

  it('shares placement intent sequence between detachRightSidebarTab and pluginPlacement so the latest choice wins', async () => {
    const open = vi.fn(async (_req: unknown) => {});
    window.electronAPI = {
      sidebarTabWindow: { open, focus: vi.fn(), returnTab: vi.fn(async () => {}) },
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

    // 1) 页签菜单/拖出调用 detachRightSidebarTab 后，在回执前改选「在侧边栏中打开」：
    //    后者清掉窗口放置记忆并作废旧弹出意图，回执到达后不得仍弹出并把记忆写回 true。
    detachRightSidebarTab({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
    });
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload.reason).toBe('popout');

    await openPluginInSidebar(ghost, 'main');
    expect(isPluginWindowPlacement('mivo')).toBe(false);

    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks(6);
    expect(open).not.toHaveBeenCalled();
    expect(isPluginWindowPlacement('mivo')).toBe(false);

    // 2) 弹出 -> 侧栏 -> 回执前再次弹出：被作废的旧在途锁不得吞掉用户最新弹出选择，且不重复发 will-detach。
    detachRightSidebarTab({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
    });
    await openPluginInSidebar(ghost, 'main');
    detachRightSidebarTab({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
    });
    expect(spy.sent).toHaveLength(2);
    expect(open).not.toHaveBeenCalled();

    spy.replyDetachReady(spy.sent[1].payload.requestId);
    await flushMicrotasks(6);
    expect(open).toHaveBeenCalledTimes(1);
    expect(isPluginWindowPlacement('mivo')).toBe(true);

    // 3) 弹出等待期间在左侧栏聚焦已有侧栏页签：同样作废在途弹出意图。
    open.mockClear();
    rememberPluginWindowPlacement('mivo', false);
    detachRightSidebarTab({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
    });
    expect(spy.sent).toHaveLength(3);
    expect(focusExistingPluginTab(ghost, 'main')).toBe(true);
    spy.replyDetachReady(spy.sent[2].payload.requestId);
    await flushMicrotasks(6);
    expect(open).not.toHaveBeenCalled();
    expect(isPluginWindowPlacement('mivo')).toBe(false);
  });

  it('shares placement intent between moveTabToGroup and detachRightSidebarTab so cross-group move supersedes popout and vice versa', async () => {
    const open = vi.fn(async (_req: unknown) => {});
    window.electronAPI = {
      sidebarTabWindow: { open, focus: vi.fn(), returnTab: vi.fn(async () => {}) },
    } as unknown as Window['electronAPI'];
    const ghost = makeOptInGhost('mivo', true);
    const tab = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    setTabGroup(tab.id, 'right');
    const { container } = render(
      createElement(GhostWebviewBody, {
        ghost,
        html: 'main-view.html',
        tabId: tab.id,
        supportsDetachHandshake: true,
      }),
    );
    const spy = attachSendSpy(container);

    // 1) 先弹出、回执前跨组移到 bottom：跨组移动作废旧弹出意图，回执后留在 bottom 且不弹出、不把记忆写回 true。
    detachRightSidebarTab({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
    });
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload.reason).toBe('popout');

    expect(moveTabToGroup(tab.id, 'bottom', null)).toBe(true);
    expect(spy.sent).toHaveLength(1);
    expect(open).not.toHaveBeenCalled();

    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks(8);
    expect(getTabGroup(tab.id)).toBe('bottom');
    expect(open).not.toHaveBeenCalled();
    expect(isPluginWindowPlacement('mivo')).toBe(false);

    // 2) 反向：先跨组移到 right、回执前改选弹出：弹出作废旧跨组移动，回执后留在原组并弹出。
    expect(moveTabToGroup(tab.id, 'right', null)).toBe(true);
    expect(spy.sent).toHaveLength(2);
    detachRightSidebarTab({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
    });
    expect(spy.sent).toHaveLength(2);

    spy.replyDetachReady(spy.sent[1].payload.requestId);
    await flushMicrotasks(8);
    expect(getTabGroup(tab.id)).toBe('bottom');
    expect(open).toHaveBeenCalledTimes(1);
    expect(isPluginWindowPlacement('mivo')).toBe(true);
  });

  it('does not retain window placement memory when focusExistingPluginTab cancels an in-flight openPluginInWindow handshake', async () => {
    const open = vi.fn(async (_req: unknown) => {});
    window.electronAPI = {
      sidebarTabWindow: { open, focus: vi.fn(), returnTab: vi.fn(async () => {}) },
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
    expect(open).not.toHaveBeenCalled();

    // 握手回执前用户点击左侧栏聚焦已有停靠页签：作废旧弹窗意图，且不得残留「窗口放置」记忆。
    expect(focusExistingPluginTab(ghost, 'main')).toBe(true);
    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await flushMicrotasks(8);

    expect(open).not.toHaveBeenCalled();
    expect(isPluginWindowPlacement('mivo')).toBe(false);
  });

  it('forwards targeted popout handshake to detached SidebarWindowLayout when main-window openPluginInWindow pops out a detached right-sidebar plugin tab', async () => {
    const order: string[] = [];
    const ghost = makeOptInGhost('mivo', true);
    const tab = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    setTabGroup(tab.id, 'right');
    // 主窗无该页签的本地注册（真实面板活在分离侧栏子窗口进程中）。
    harness.shellTabId = '';
    harness.shellSupportsDetachHandshake = true;
    harness.isTabWindow = false;
    harness.isSidebarWindow = false;

    let destroyed = false;
    let triggerPrepare: ((payload: RsbWindowPrepareMergeBackPayload) => void) | undefined;
    let detachedPanelSpy: ReturnType<typeof attachSendSpy> | null = null;
    const wc = {
      id: 79,
      isDestroyed: () => destroyed,
      on: vi.fn(),
      setBackgroundThrottling: vi.fn(),
    } as unknown as WebContents;
    const fakeWin = {
      webContents: wc,
      isDestroyed: () => destroyed,
      isVisible: () => true,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      showInactive: vi.fn(),
      focus: vi.fn(),
      hide: vi.fn(),
      close: vi.fn(),
      destroy: vi.fn(() => {
        destroyed = true;
      }),
      on: vi.fn(),
    } as unknown as BrowserWindow;

    let settings = { detached: true, lastOpen: true };
    const controller = new RsbWindowController({
      settings: {
        read: () => settings,
        writePatch: (patch) => {
          settings = { ...settings, ...patch };
        },
      },
      createWindow: () => fakeWin,
      getMainWindow: () => null,
      broadcastState: vi.fn(),
      sendToWindow: (_win, channel, payload) => {
        if (channel === RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL) {
          order.push('rsb:prepare-popout-push');
          // 模拟分离侧栏子窗口内已挂载的真实面板（与主窗隔离）收到定向握手。
          const detachedPanel = render(
            createElement(GhostWebviewBody, {
              ghost,
              html: 'main-view.html',
              tabId: tab.id,
              supportsDetachHandshake: true,
            }),
          );
          detachedPanelSpy = attachSendSpy(detachedPanel.container);
          detachedPanelSpy.send.mockImplementation(
            (ch: string, msg: GhostPanelLifecycleMessage) => {
              detachedPanelSpy!.sent.push({ channel: ch, payload: msg });
              order.push(`will-detach:${msg.reason}`);
            },
          );
          triggerPrepare?.(payload as RsbWindowPrepareMergeBackPayload);
        }
      },
      contextChannel: 'ctx-ch',
      commandChannel: 'cmd-ch',
      isQuitting: () => false,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    controller.open();
    controller.markRendererReady(wc);
    controller.markPresentationReady(wc);

    const subscribe = () => () => {};
    const open = vi.fn(async (_req: unknown) => {
      order.push('sidebarTabWindow.open');
    });
    const prepareMergeBack = vi.fn(
      async (options?: { tabIds?: string[]; reason?: 'merge-back' | 'popout' }) => {
        order.push('prepareMergeBack:ipc');
        await controller.prepareMergeBack(options);
      },
    );
    const mergeBackReady = vi.fn(async (requestId: string) => {
      order.push('mergeBackReady:ipc');
      controller.markMergeBackReady(wc, requestId);
    });

    window.electronAPI = {
      platform: 'darwin',
      sidebarTabWindow: { open, focus: vi.fn(), returnTab: vi.fn(async () => {}) },
      rightSidebarWindow: {
        getContext: async () => null,
        onContextChanged: subscribe,
        onTabHandoff: subscribe,
        onCommand: subscribe,
        onVisibilityChanged: subscribe,
        rendererReady: async () => {},
        presentationReady: async () => {},
        prepareMergeBack,
        onPrepareMergeBack: (cb: (payload: RsbWindowPrepareMergeBackPayload) => void) => {
          triggerPrepare = cb;
          return () => {};
        },
        mergeBackReady,
        setDetached: vi.fn(async () => ({ detached: false, lastOpen: false, open: false })),
      },
    } as unknown as Window['electronAPI'];

    render(createElement(SidebarWindowLayout));
    await act(async () => {
      await Promise.resolve();
    });

    openPluginInWindow(ghost);
    await flushMicrotasks(8);

    expect(prepareMergeBack).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(detachedPanelSpy).not.toBeNull();
    expect(detachedPanelSpy!.sent).toHaveLength(1);
    expect(detachedPanelSpy!.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'popout',
      deadlineMs: 1500,
    });

    order.push('detach-ready');
    detachedPanelSpy!.replyDetachReady(detachedPanelSpy!.sent[0].payload.requestId);
    await flushMicrotasks(10);

    expect(open).toHaveBeenCalledTimes(1);
    expect(isPluginWindowPlacement('mivo')).toBe(true);
    expect(order).toEqual([
      'prepareMergeBack:ipc',
      'rsb:prepare-popout-push',
      'will-detach:popout',
      'detach-ready',
      'mergeBackReady:ipc',
      'sidebarTabWindow.open',
    ]);
  });

  it('forwards main-window mergeSidebarWindowBack handshake to detached SidebarWindowLayout before setDetached(false) destroys the window', async () => {
    const order: string[] = [];
    const ghost = makeOptInGhost('mivo', true);
    const tab = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    harness.shellTabId = tab.id;
    harness.shellSupportsDetachHandshake = true;
    harness.isTabWindow = false;
    harness.isSidebarWindow = false;

    let destroyed = false;
    let triggerPrepare: ((payload: RsbWindowPrepareMergeBackPayload) => void) | undefined;
    const wc = {
      id: 77,
      isDestroyed: () => destroyed,
      on: vi.fn(),
      setBackgroundThrottling: vi.fn(),
    } as unknown as WebContents;
    const fakeWin = {
      webContents: wc,
      isDestroyed: () => destroyed,
      isVisible: () => true,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      showInactive: vi.fn(),
      focus: vi.fn(),
      hide: vi.fn(),
      close: vi.fn(),
      destroy: vi.fn(() => {
        destroyed = true;
        order.push('win.destroy');
      }),
      on: vi.fn(),
    } as unknown as BrowserWindow;

    let settings = { detached: true, lastOpen: true };
    const controller = new RsbWindowController({
      settings: {
        read: () => settings,
        writePatch: (patch) => {
          settings = { ...settings, ...patch };
        },
      },
      createWindow: () => fakeWin,
      getMainWindow: () => null,
      broadcastState: vi.fn(),
      sendToWindow: (_win, channel, payload) => {
        if (channel === RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL) {
          order.push('rsb:prepare-push');
          triggerPrepare?.(payload as RsbWindowPrepareMergeBackPayload);
        }
      },
      contextChannel: 'ctx-ch',
      commandChannel: 'cmd-ch',
      isQuitting: () => false,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    controller.open();
    controller.markRendererReady(wc);
    controller.markPresentationReady(wc);

    const subscribe = () => () => {};
    const setDetached = vi.fn(async (next: boolean) => {
      order.push(`setDetached:${String(next)}`);
      return controller.setDetached(next);
    });
    const prepareMergeBack = vi.fn(async () => {
      order.push('prepareMergeBack:ipc');
      await controller.prepareMergeBack();
    });
    const mergeBackReady = vi.fn(async (requestId: string) => {
      order.push('mergeBackReady:ipc');
      controller.markMergeBackReady(wc, requestId);
    });

    window.electronAPI = {
      platform: 'darwin',
      rightSidebarWindow: {
        getContext: async () => null,
        onContextChanged: subscribe,
        onTabHandoff: subscribe,
        onCommand: subscribe,
        onVisibilityChanged: subscribe,
        rendererReady: async () => {},
        presentationReady: async () => {},
        prepareMergeBack,
        onPrepareMergeBack: (cb: (payload: RsbWindowPrepareMergeBackPayload) => void) => {
          triggerPrepare = cb;
          return () => {};
        },
        mergeBackReady,
        setDetached,
      },
    } as unknown as Window['electronAPI'];

    const rendered = render(createElement(SidebarWindowLayout));
    await act(async () => {
      await Promise.resolve();
    });
    const spy = attachSendSpy(rendered.container);
    spy.send.mockImplementation((channel: string, payload: GhostPanelLifecycleMessage) => {
      spy.sent.push({ channel, payload });
      order.push(`will-detach:${payload.reason}`);
    });

    // 模拟主窗（如 openSideChatTab.ts:431）调用 mergeSidebarWindowBack：
    // 必须经 prepareMergeBack 转发到分离窗完成握手，再调用 setDetached(false) 销毁窗口。
    const mergePromise = mergeSidebarWindowBack('sess-main');
    await flushMicrotasks();

    expect(prepareMergeBack).toHaveBeenCalledTimes(1);
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'merge-back',
      deadlineMs: 1500,
    });
    expect(setDetached).not.toHaveBeenCalled();
    expect(fakeWin.destroy).not.toHaveBeenCalled();

    order.push('detach-ready');
    spy.replyDetachReady(spy.sent[0].payload.requestId);
    await mergePromise;

    expect(setDetached).toHaveBeenCalledTimes(1);
    expect(setDetached).toHaveBeenCalledWith(false);
    expect(fakeWin.destroy).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      'prepareMergeBack:ipc',
      'rsb:prepare-push',
      'will-detach:merge-back',
      'detach-ready',
      'mergeBackReady:ipc',
      'setDetached:false',
      'win.destroy',
    ]);
  });

  it('clears detached sidebar prepared state when forwarded main-window setDetached(false) rejects so retry handshakes again', async () => {
    const ghost = makeOptInGhost('mivo', true);
    const tab = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    harness.shellTabId = tab.id;
    harness.shellSupportsDetachHandshake = true;
    harness.isTabWindow = false;
    harness.isSidebarWindow = false;

    let destroyed = false;
    let triggerPrepare: ((payload: RsbWindowPrepareMergeBackPayload) => void) | undefined;
    let triggerCancelPrepare: (() => void) | undefined;
    const wc = {
      id: 78,
      isDestroyed: () => destroyed,
      on: vi.fn(),
      setBackgroundThrottling: vi.fn(),
    } as unknown as WebContents;
    const fakeWin = {
      webContents: wc,
      isDestroyed: () => destroyed,
      isVisible: () => true,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      showInactive: vi.fn(),
      focus: vi.fn(),
      hide: vi.fn(),
      close: vi.fn(),
      destroy: vi.fn(() => {
        destroyed = true;
      }),
      on: vi.fn(),
    } as unknown as BrowserWindow;

    let settings = { detached: true, lastOpen: true };
    const controller = new RsbWindowController({
      settings: {
        read: () => settings,
        writePatch: (patch) => {
          settings = { ...settings, ...patch };
        },
      },
      createWindow: () => fakeWin,
      getMainWindow: () => null,
      broadcastState: vi.fn(),
      sendToWindow: (_win, channel, payload) => {
        if (channel === RSB_WINDOW_PREPARE_MERGE_BACK_CHANNEL) {
          triggerPrepare?.(payload as RsbWindowPrepareMergeBackPayload);
        } else if (channel === RSB_WINDOW_CANCEL_MERGE_BACK_CHANNEL) {
          triggerCancelPrepare?.();
        }
      },
      contextChannel: 'ctx-ch',
      commandChannel: 'cmd-ch',
      isQuitting: () => false,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    controller.open();
    controller.markRendererReady(wc);
    controller.markPresentationReady(wc);

    const subscribe = () => () => {};
    let attempt = 0;
    const setDetached = vi.fn(async (next: boolean) => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('PRECONDITION_FAILED: active browser popup');
      }
      return controller.setDetached(next);
    });
    const prepareMergeBack = vi.fn(async () => {
      await controller.prepareMergeBack();
    });
    const cancelMergeBackPrepare = vi.fn(async () => {
      controller.cancelMergeBackPrepare();
    });
    const mergeBackReady = vi.fn(async (requestId: string) => {
      controller.markMergeBackReady(wc, requestId);
    });

    window.electronAPI = {
      platform: 'darwin',
      rightSidebarWindow: {
        getContext: async () => null,
        onContextChanged: subscribe,
        onTabHandoff: subscribe,
        onCommand: subscribe,
        onVisibilityChanged: subscribe,
        rendererReady: async () => {},
        presentationReady: async () => {},
        prepareMergeBack,
        cancelMergeBackPrepare,
        onPrepareMergeBack: (cb: (payload: RsbWindowPrepareMergeBackPayload) => void) => {
          triggerPrepare = cb;
          return () => {};
        },
        onCancelMergeBackPrepare: (cb: () => void) => {
          triggerCancelPrepare = cb;
          return () => {};
        },
        mergeBackReady,
        setDetached,
      },
    } as unknown as Window['electronAPI'];

    const rendered = render(createElement(SidebarWindowLayout));
    await act(async () => {
      await Promise.resolve();
    });
    const spy = attachSendSpy(rendered.container);

    // 1) 第一次合并：握手完成但 setDetached(false) 因原生弹窗被拒，分离窗未销毁。
    const firstMerge = mergeSidebarWindowBack('sess-main').catch((err) => err as Error);
    await flushMicrotasks();
    expect(spy.sent).toHaveLength(1);
    spy.replyDetachReady(spy.sent[0].payload.requestId);
    const firstErr = await firstMerge;
    expect(firstErr).toBeInstanceOf(Error);
    expect(fakeWin.destroy).not.toHaveBeenCalled();

    // 2) 5 秒内重试合并：分离窗的 prepared 标记必须已被清除，再次发送 will-detach 后才销毁窗口。
    await vi.advanceTimersByTimeAsync(1000);
    const secondMerge = mergeSidebarWindowBack('sess-main');
    await flushMicrotasks();
    expect(spy.sent).toHaveLength(2);
    expect(fakeWin.destroy).not.toHaveBeenCalled();

    spy.replyDetachReady(spy.sent[1].payload.requestId);
    await secondMerge;
    expect(fakeWin.destroy).toHaveBeenCalledTimes(1);
  });
});

describe('SidebarTabWindowLayout mergeBackTab & teardown detach handshake contract (SC2)', () => {
  function mountTabWindow(opts: {
    supportsDetachHandshake: boolean;
    extraTabIds?: string[];
  }) {
    harness.isTabWindow = true;
    harness.shellSupportsDetachHandshake = opts.supportsDetachHandshake;
    const ghost = makeOptInGhost('mivo', opts.supportsDetachHandshake);
    const tab = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    harness.shellTabId = tab.id;

    const order: string[] = [];
    let triggerTeardown: (() => void) | undefined;
    let triggerAssigned: ((next: SidebarTabWindowAssignmentPayload) => void) | undefined;
    const subscribe = () => () => {};
    const mergeBack = vi.fn(async () => {
      order.push('mergeBack');
    });
    const teardownDone = vi.fn(async () => {
      order.push('teardown-done');
    });
    harness.onShellUnmount = () => order.push('shell-unmounted');

    const initialTabs = [
      { tabId: tab.id, sessionId: null },
      ...(opts.extraTabIds ?? []).map((tabId) => ({ tabId, sessionId: null })),
    ];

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
          tabs: initialTabs,
          context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
          handoff: null,
        }),
        onAssigned: (cb: (next: SidebarTabWindowAssignmentPayload) => void) => {
          triggerAssigned = cb;
          return () => {};
        },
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
      tabId: tab.id,
      rendered,
      order,
      mergeBack,
      teardownDone,
      triggerTeardown: () => triggerTeardown?.(),
      triggerAssigned: (next: SidebarTabWindowAssignmentPayload) => triggerAssigned?.(next),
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

  it('defers unmounting an opt-in tab removed via onAssigned in a multi-tab window until detach-ready (and skips double wait after mergeBackTab)', async () => {
    const otherGhost = makeOptInGhost('other', false);
    const otherTab = addGlobalPluginTab('other', { ghost: otherGhost, view: 'main' })!;
    const scene = mountTabWindow({
      supportsDetachHandshake: true,
      extraTabIds: [otherTab.id],
    });
    await act(async () => {
      await Promise.resolve();
    });
    const spy = attachSendSpy(scene.rendered.container);

    // 模拟主窗 returnGlobalTab 摘掉 g_mivo（窗口里还剩 otherTab，所以走 onAssigned 而非整窗 teardown）。
    await act(async () => {
      scene.triggerAssigned({
        windowId: 'w1',
        sessionId: null,
        tabs: [{ tabId: otherTab.id, sessionId: null }],
        context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
        handoff: null,
      });
    });

    // 插件未回执前，<webview> 必须仍留在 DOM 中等待存盘，不可立刻卸载。
    expect(spy.sent).toHaveLength(1);
    expect(spy.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'merge-back',
      deadlineMs: 1500,
    });
    expect(scene.rendered.container.querySelector('webview')).not.toBeNull();

    await act(async () => {
      spy.replyDetachReady(spy.sent[0].payload.requestId);
      await flushMicrotasks();
    });
    expect(scene.rendered.container.querySelector('webview')).toBeNull();

    // 若多页签窗口里先点 mergeBackTab 再收到 onAssigned 摘掉该页签，不应等第二轮。
    scene.rendered.unmount();
    const scene2 = mountTabWindow({
      supportsDetachHandshake: true,
      extraTabIds: [otherTab.id],
    });
    await act(async () => {
      await Promise.resolve();
    });
    const spy2 = attachSendSpy(scene2.rendered.container);
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.tabWindow.mergeBack' }));
    await Promise.resolve();
    expect(spy2.sent).toHaveLength(1);
    spy2.replyDetachReady(spy2.sent[0].payload.requestId);
    await flushMicrotasks();
    expect(scene2.mergeBack).toHaveBeenCalledTimes(1);

    await act(async () => {
      scene2.triggerAssigned({
        windowId: 'w1',
        sessionId: null,
        tabs: [{ tabId: otherTab.id, sessionId: null }],
        context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
        handoff: null,
      });
    });
    expect(spy2.sent).toHaveLength(1);
    expect(scene2.rendered.container.querySelector('webview')).toBeNull();
  });

  it('clears merge-back prepared state when a removed tab is reassigned back to the same multi-tab window before detach-ready', async () => {
    const otherGhost = makeOptInGhost('other', false);
    const otherTab = addGlobalPluginTab('other', { ghost: otherGhost, view: 'main' })!;
    const scene = mountTabWindow({
      supportsDetachHandshake: true,
      extraTabIds: [otherTab.id],
    });
    await act(async () => {
      await Promise.resolve();
    });
    const spy = attachSendSpy(scene.rendered.container);

    // 1) 主窗先摘掉 mivo 页签，开始第一轮 merge-back 握手。
    await act(async () => {
      scene.triggerAssigned({
        windowId: 'w1',
        sessionId: null,
        tabs: [{ tabId: otherTab.id, sessionId: null }],
        context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
        handoff: null,
      });
    });
    expect(spy.sent).toHaveLength(1);
    expect(scene.rendered.container.querySelector('webview')).not.toBeNull();

    // 2) 回执到达前通过 targetWindowId 重新指派回同一窗口，原 webview 保留。
    await act(async () => {
      scene.triggerAssigned({
        windowId: 'w1',
        sessionId: null,
        tabs: [
          { tabId: scene.tabId, sessionId: null },
          { tabId: otherTab.id, sessionId: null },
        ],
        context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
        handoff: null,
      });
    });

    // 第一轮回执到达后，页签继续保留且不得留下 5s merge-back prepared 标记。
    await act(async () => {
      spy.replyDetachReady(spy.sent[0].payload.requestId);
      await flushMicrotasks(8);
    });
    expect(scene.rendered.container.querySelector('webview')).not.toBeNull();

    // 3) 5 秒内再次摘除该页签时，必须重新发送 will-detach 并等待回执后再卸载。
    await vi.advanceTimersByTimeAsync(1000);
    await act(async () => {
      scene.triggerAssigned({
        windowId: 'w1',
        sessionId: null,
        tabs: [{ tabId: otherTab.id, sessionId: null }],
        context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
        handoff: null,
      });
    });
    expect(spy.sent).toHaveLength(2);
    expect(scene.rendered.container.querySelector('webview')).not.toBeNull();

    await act(async () => {
      spy.replyDetachReady(spy.sent[1].payload.requestId);
      await flushMicrotasks(8);
    });
    expect(scene.rendered.container.querySelector('webview')).toBeNull();
  });

  it('completes direct H1 teardown with win.close() (not win.destroy()) even when opt-in plugin reaches full 1500ms deadline', async () => {
    harness.isTabWindow = true;
    harness.shellSupportsDetachHandshake = true;
    const ghost = makeOptInGhost('mivo', true);
    const tab = addGlobalPluginTab('mivo', { ghost, view: 'main' })!;
    harness.shellTabId = tab.id;

    let destroyed = false;
    const winListeners = new Map<string, Array<() => void>>();
    const wc = {
      id: 99,
      isDestroyed: () => destroyed,
      on: vi.fn(),
      once: vi.fn(),
      send: vi.fn(),
    } as unknown as WebContents;
    const fakeWin = {
      webContents: wc,
      isDestroyed: () => destroyed,
      isVisible: () => true,
      isMinimized: () => false,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(() => {
        destroyed = true;
        for (const cb of winListeners.get('closed') ?? []) cb();
      }),
      destroy: vi.fn(() => {
        destroyed = true;
      }),
      on: vi.fn((event: string, cb: () => void) => {
        const list = winListeners.get(event) ?? [];
        list.push(cb);
        winListeners.set(event, list);
      }),
      once: vi.fn(),
    } as unknown as BrowserWindow;

    let triggerTeardown: (() => void) | undefined;
    const controller = new SidebarTabWindowsController({
      createWindow: () => fakeWin,
      broadcastState: vi.fn(),
      sendToWindow: (_win, channel) => {
        if (channel === SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL) {
          triggerTeardown?.();
        }
      },
      notifyTabReturned: vi.fn(),
      isQuitting: () => false,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });

    controller.open({
      tabId: tab.id,
      sessionId: null,
      context: { workdir: null, remoteHostId: null },
      handoff: null,
    });
    controller.markRendererReady(wc);
    controller.markPresentationReady(wc);

    const subscribe = () => () => {};
    window.electronAPI = {
      platform: 'darwin',
      sidebarTabWindow: {
        getState: async () => ({}),
        onStateChanged: subscribe,
        focus: async () => {},
        closeForTab: async () => {},
        getAssignment: async () => controller.getAssignment(wc),
        onAssigned: subscribe,
        rendererReady: async () => {},
        presentationReady: async () => {},
        mergeBack: async () => {},
        adoptTab: async () => {},
        onCloseRequested: subscribe,
        onTeardown: (cb: () => void) => {
          triggerTeardown = cb;
          return () => {};
        },
        teardownDone: async () => {
          controller.markTeardownDone(wc);
        },
        onVisibilityChanged: subscribe,
        onLocaleChanged: subscribe,
      },
    } as unknown as Window['electronAPI'];

    const rendered = render(createElement(SidebarTabWindowLayout));
    await act(async () => {
      await Promise.resolve();
    });
    const spy = attachSendSpy(rendered.container);

    // 主窗发起 returnGlobalTab → controller 发 SIDEBAR_TAB_WINDOW_TEARDOWN 并启动 2s 兜底计时器。
    expect(controller.returnGlobalTab(tab.id)).toBe(true);
    expect(spy.sent).toHaveLength(1);
    expect(fakeWin.close).not.toHaveBeenCalled();
    expect(fakeWin.destroy).not.toHaveBeenCalled();

    // 插件未回执一直走到 1500ms 截止：renderer 卸载并回执 teardownDone，controller 必须走 win.close() 而非 win.destroy()！
    await act(async () => {
      await vi.advanceTimersByTimeAsync(GHOST_PANEL_DETACH_DEADLINE_MS);
    });
    await flushMicrotasks();
    expect(rendered.container.querySelector('webview')).toBeNull();
    expect(fakeWin.close).toHaveBeenCalledTimes(1);
    expect(fakeWin.destroy).not.toHaveBeenCalled();
  });

  it('completes will-detach handshake before removing tabs on native close and Cmd+W in SidebarTabWindowLayout', async () => {
    const runCloseFlow = async (mode: 'native-close' | 'cmd-w') => {
      cleanup();
      __resetGhostPanelDetachRegistryForTest();
      __resetGlobalTabsForTest();
      harness.shortcuts.clear();
      harness.isTabWindow = true;
      harness.shellSupportsDetachHandshake = true;

      const ghostA = makeOptInGhost('mivo', true);
      const tabA = addGlobalPluginTab('mivo', { ghost: ghostA, view: 'main' })!;
      const tabB =
        mode === 'native-close'
          ? addGlobalPluginTab('alpha', { ghost: makeOptInGhost('alpha', true), view: 'main' })!
          : null;
      harness.shellTabId = tabA.id;
      harness.shellExtraTabIds = tabB ? [tabB.id] : [];

      const order: string[] = [];
      let triggerCloseRequested: (() => void) | undefined;
      let triggerTeardown: (() => void) | undefined;
      const subscribe = () => () => {};
      const closeForTab = vi.fn(async (tabId: string) => {
        order.push(`closeForTab:${tabId}`);
        // 最后一个页签被主进程摘除后发 TEARDOWN，模拟真实 SidebarTabWindowsController.closeForTab。
        if (!tabB || order.filter((e) => e.startsWith('closeForTab:')).length === 2) {
          triggerTeardown?.();
        }
      });
      const teardownDone = vi.fn(async () => {
        order.push('teardown-done');
      });

      window.electronAPI = {
        platform: 'darwin',
        sidebarTabWindow: {
          getState: async () => ({}),
          onStateChanged: subscribe,
          focus: async () => {},
          closeForTab,
          getAssignment: async () => ({
            windowId: 'w-close',
            sessionId: null,
            tabs: [
              { tabId: tabA.id, sessionId: null },
              ...(tabB ? [{ tabId: tabB.id, sessionId: null }] : []),
            ],
            context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
            handoff: null,
          }),
          onAssigned: subscribe,
          rendererReady: async () => {},
          presentationReady: async () => {},
          mergeBack: async () => {},
          adoptTab: async () => {},
          onCloseRequested: (cb: () => void) => {
            triggerCloseRequested = cb;
            return () => {};
          },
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
      await act(async () => {
        await Promise.resolve();
      });
      const webviews = [...rendered.container.querySelectorAll('webview')] as Array<
        HTMLElement & { send?: ReturnType<typeof vi.fn> }
      >;
      expect(webviews).toHaveLength(tabB ? 2 : 1);
      const spies = webviews.map((webview, idx) => {
        const sent: Array<{ channel: string; payload: GhostPanelLifecycleMessage }> = [];
        const send = vi.fn((channel: string, payload: GhostPanelLifecycleMessage) => {
          sent.push({ channel, payload });
          order.push(`will-detach:${idx}:${payload.reason}`);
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
        return { webview, sent, replyDetachReady };
      });

      await act(async () => {
        if (mode === 'native-close') {
          triggerCloseRequested?.();
        } else {
          harness.shortcuts.get('close-tab-or-window')?.();
        }
        await Promise.resolve();
      });

      // 必须在删除页签卸载 webview 之前发出 will-detach（多页签原生关窗并行通知，共用单个 1500ms 预算）。
      for (const spy of spies) {
        expect(spy.sent).toHaveLength(1);
        expect(spy.sent[0].payload).toMatchObject({
          phase: 'will-detach',
          reason: 'teardown',
          deadlineMs: 1500,
        });
      }
      expect(findGlobalTab(tabA.id)).not.toBeNull();
      if (tabB) expect(findGlobalTab(tabB.id)).not.toBeNull();
      expect(rendered.container.querySelectorAll('webview')).toHaveLength(spies.length);
      expect(closeForTab).not.toHaveBeenCalled();

      // 回执后才删除页签并卸载 webview，随后 closeForTab -> TEARDOWN -> teardownDone 且不再发第二轮握手。
      await act(async () => {
        spies.forEach((spy, idx) => {
          order.push(`detach-ready:${idx}`);
          spy.replyDetachReady(spy.sent[0].payload.requestId);
        });
        await flushMicrotasks(8);
      });

      expect(findGlobalTab(tabA.id)).toBeNull();
      if (tabB) expect(findGlobalTab(tabB.id)).toBeNull();
      expect(rendered.container.querySelectorAll('webview')).toHaveLength(0);
      expect(closeForTab).toHaveBeenCalledTimes(spies.length);
      expect(teardownDone).toHaveBeenCalledTimes(1);
      for (const spy of spies) {
        expect(spy.sent).toHaveLength(1);
      }
      expect(order.indexOf('will-detach:0:teardown')).toBeLessThan(
        order.indexOf(`closeForTab:${tabA.id}`),
      );
    };

    await runCloseFlow('native-close');
    await runCloseFlow('cmd-w');
  });

  it('re-checks newly mounted opt-in tabs during closeAllHostedTabs within the remaining 1500ms budget instead of skipping them via a batch boolean', async () => {
    harness.isTabWindow = true;
    harness.shellSupportsDetachHandshake = true;

    const ghostA = makeOptInGhost('mivo', true);
    const ghostB = makeOptInGhost('alpha', true);
    const tabA = addGlobalPluginTab('mivo', { ghost: ghostA, view: 'main' })!;
    const tabB = addGlobalPluginTab('alpha', { ghost: ghostB, view: 'main' })!;
    // 初始仅挂载 A，模拟 B 尚未空闲补挂载的后台页签。
    harness.shellTabId = tabA.id;
    harness.shellExtraTabIds = [];

    let triggerCloseRequested: (() => void) | undefined;
    const subscribe = () => () => {};
    window.electronAPI = {
      platform: 'darwin',
      sidebarTabWindow: {
        getState: async () => ({}),
        onStateChanged: subscribe,
        focus: async () => {},
        closeForTab: vi.fn(async () => {}),
        getAssignment: async () => ({
          windowId: 'w-close-lazy',
          sessionId: null,
          tabs: [
            { tabId: tabA.id, sessionId: null },
            { tabId: tabB.id, sessionId: null },
          ],
          context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
          handoff: null,
        }),
        onAssigned: subscribe,
        rendererReady: async () => {},
        presentationReady: async () => {},
        mergeBack: async () => {},
        adoptTab: async () => {},
        onCloseRequested: (cb: () => void) => {
          triggerCloseRequested = cb;
          return () => {};
        },
        onTeardown: subscribe,
        teardownDone: vi.fn(async () => {}),
        onVisibilityChanged: subscribe,
        onLocaleChanged: subscribe,
      },
    } as unknown as Window['electronAPI'];

    const rendered = render(createElement(SidebarTabWindowLayout));
    await act(async () => {
      await Promise.resolve();
    });
    const spyA = attachSendSpy(rendered.container);

    // 1) 原生关窗开始：先通知已挂载的 A。
    await act(async () => {
      triggerCloseRequested?.();
      await Promise.resolve();
    });
    expect(spyA.sent).toHaveLength(1);
    expect(findGlobalTab(tabA.id)).not.toBeNull();
    expect(findGlobalTab(tabB.id)).not.toBeNull();

    // 2) 等待 A 回执期间（t=100ms），后台页签 B 补挂载出 webview。
    await vi.advanceTimersByTimeAsync(100);
    const panelB = render(
      createElement(GhostWebviewBody, {
        ghost: ghostB,
        html: 'main-view.html',
        tabId: tabB.id,
        supportsDetachHandshake: true,
      }),
    );
    const spyB = attachSendSpy(panelB.container);

    // 3) A 回执后不得凭单一布尔量跳过 B：必须在剩余 1400ms 预算内向 B 发出 will-detach，且 A 不重复收通知。
    await act(async () => {
      spyA.replyDetachReady(spyA.sent[0].payload.requestId);
      await flushMicrotasks(8);
    });
    expect(spyA.sent).toHaveLength(1);
    expect(spyB.sent).toHaveLength(1);
    expect(spyB.sent[0].payload).toMatchObject({
      phase: 'will-detach',
      reason: 'teardown',
    });
    expect(spyB.sent[0].payload.deadlineMs).toBeLessThanOrEqual(1400);
    expect(findGlobalTab(tabB.id)).not.toBeNull();

    // 4) B 回执后才删除两个页签。
    await act(async () => {
      spyB.replyDetachReady(spyB.sent[0].payload.requestId);
      await flushMicrotasks(8);
    });
    expect(findGlobalTab(tabA.id)).toBeNull();
    expect(findGlobalTab(tabB.id)).toBeNull();
    expect(spyA.sent).toHaveLength(1);
    expect(spyB.sent).toHaveLength(1);
  });
});
