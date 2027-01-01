// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createDefaultLayout, type Layout, type SplitNode } from '../../../shared/layoutTree';
import {
  BuiltinPanelBridgeProvider,
  type BuiltinPanelBridge,
} from '../../panels/BuiltinPanelBridge';
import { __resetBuiltinPanelsForTest } from '../../panels/builtinPanels';
import { __resetPanelRegistryForTest, registerPanelKind } from '../../panels/registry';
import type { BrowserWindow } from 'electron';
import { SidebarWindowExpansion } from '../../../main/sidebarWindowExpansion';
import { LayoutRoot } from '../LayoutRoot';
import { ContentAvailableWidthProvider, usePanelWidth } from '../paneWidths';
import {
  clearAllRightTabsPreferredWidths,
  readRightTabsPreferredWidth,
  writeRightTabsPreferredWidth,
  type RightTabsWidthScope,
} from '../rightTabsWidthPrefs';

const AVAIL = 1660;
const CHAT_MIN = 400;

let currentLayout: Layout;
let setCalls: Layout[];

function stubElectronLayoutApi(): void {
  setCalls = [];
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    layout: {
      getStateSync: () => ({ layout: currentLayout }),
      set: (next: Layout) => {
        setCalls.push(next);
        currentLayout = next;
        return Promise.resolve({ layout: next });
      },
      onChanged: () => () => undefined,
    },
  };
}

function treeWithUninstalledResidue(): Layout {
  const layout = createDefaultLayout();
  const split = layout.content as SplitNode;
  split.children[0].fraction = 0.4589135021784424;
  split.children[1].fraction = 0.32108649782155757;
  split.children.unshift({
    fraction: 0.22,
    node: {
      type: 'pane',
      id: 'ghost-project-opener',
      panelKind: 'ghost:project-opener',
      minWidth: 240,
    },
  });
  return layout;
}

const PARKED_SCALE = 0.05153458324857592 + 0.05;

function parkedResidueLayout(): Layout {
  const layout = createDefaultLayout();
  (layout.content as SplitNode).children = [
    { fraction: 0.5533399625643426, node: { type: 'pane', id: 'ghost-canvas', panelKind: 'ghost:canvas' } },
    { fraction: 0.34512545418708157, node: { type: 'pane', id: 'tab-group-left', panelKind: 'tab-group:left' } },
    { fraction: 0.05153458324857592, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
    { fraction: 0.05, node: { type: 'pane', id: 'right', panelKind: 'right-tabs', preferredWidth: 1223 } },
  ];
  return layout;
}

function WidthProbe({ kind }: { kind: string }): React.ReactNode {
  return <span data-testid={`w-${kind}`}>{usePanelWidth(kind) ?? 'null'}</span>;
}

const bridge: BuiltinPanelBridge = {
  sessionList: null,
  chatMain: <div data-testid="p-chat" data-panel-drag-root="chat-main" />,
  rightTabs: (
    <div data-testid="p-right" data-panel-drag-root="right-tabs">
      <WidthProbe kind="right-tabs" />
    </div>
  ),
};

function renderLayoutRoot(availableWidth = AVAIL) {
  return render(
    <BuiltinPanelBridgeProvider value={bridge}>
      <ContentAvailableWidthProvider value={availableWidth}>
        <div data-testid="row">
          <LayoutRoot />
        </div>
      </ContentAvailableWidthProvider>
    </BuiltinPanelBridgeProvider>,
  );
}

function renderLayoutRootWithoutWidthHint() {
  return render(
    <BuiltinPanelBridgeProvider value={bridge}>
      <div data-testid="row">
        <LayoutRoot />
      </div>
    </BuiltinPanelBridgeProvider>,
  );
}

function mockElementWidth(element: HTMLElement, width: number): void {
  element.getBoundingClientRect = () =>
    ({
      width,
      height: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

function mockPaneWidth(kind: string, width: number): void {
  const el = document.querySelector(`[data-panel-drag-root="${kind}"]`) as HTMLElement | null;
  expect(el).not.toBeNull();
  mockElementWidth(el!, width);
}

function dragDividerLeft(container: HTMLElement, byPx: number): void {
  dragDividerLeftAt(container, byPx, 0);
}

function dragDividerLeftAt(container: HTMLElement, byPx: number, dividerIndex: number): void {
  const grabs = container.querySelectorAll('[data-testid="layout-divider"] > div');
  const grab = grabs[dividerIndex];
  expect(grab).not.toBeFalsy();
  fireEvent.pointerDown(grab!, { button: 0, pointerId: 1, clientX: 1000 });
  fireEvent.pointerMove(document, { pointerId: 1, clientX: 1000 - byPx, buttons: 1 });
  fireEvent.pointerUp(document, { pointerId: 1, clientX: 1000 - byPx });
}

function committedShares(): Record<string, { fraction: number; share: number; px: number }> {
  const children = (setCalls.at(-1)!.content as SplitNode).children;
  const scale = children
    .filter((c) => c.node.type === 'pane' && c.node.panelKind !== 'ghost:project-opener')
    .reduce((sum, c) => sum + c.fraction, 0);
  const out: Record<string, { fraction: number; share: number; px: number }> = {};
  for (const child of children) {
    if (child.node.type !== 'pane') continue;
    out[child.node.panelKind] = {
      fraction: child.fraction,
      share: child.fraction / scale,
      px: (child.fraction / scale) * AVAIL,
    };
  }
  return out;
}

beforeEach(() => {
  clearAllRightTabsPreferredWidths();
  window.localStorage.clear();
  currentLayout = createDefaultLayout();
  stubElectronLayoutApi();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearAllRightTabsPreferredWidths();
  __resetPanelRegistryForTest();
  __resetBuiltinPanelsForTest();
});

describe('RootDivider 拖宽 · 在场份额口径', () => {
  it('生产路径没有宽度提示时按内容区宽度换算拖动份额', () => {
    const { container } = renderLayoutRootWithoutWidthHint();
    mockElementWidth(screen.getByTestId('layout-root-content'), AVAIL);
    const divider = screen.getByTestId('layout-divider');
    mockElementWidth(divider, 1);

    dragDividerLeft(container, AVAIL * 0.1);

    expect(setCalls).toHaveLength(1);
    const children = (setCalls[0].content as SplitNode).children;
    expect(children[0].fraction).toBeCloseTo(0.4, 6);
    expect(children[1].fraction).toBeCloseTo(0.6, 6);
  });

  it('已卸载插件的残留份额不参与分配:右栏宽按在场份额算', () => {
    currentLayout = treeWithUninstalledResidue();
    renderLayoutRoot();
    const width = screen.getByTestId('w-right-tabs').textContent ?? '';
    const preferredPercent = width.match(
      /^clamp\(120px, ([\d.]+)cqw, calc\(100cqw - 400px\)\)$/,
    )?.[1];
    expect(preferredPercent).toBeDefined();
    expect((Number(preferredPercent) / 100) * AVAIL).toBeCloseTo(683, 0);
    expect(screen.getByTestId('layout-root-content').style.containerType).toBe('inline-size');
  });

  it('有卸载残留时把右栏拖到最大:松手后写树成功(不回弹),聊天流正好落在最小宽', () => {
    currentLayout = treeWithUninstalledResidue();
    const { container } = renderLayoutRoot();
    dragDividerLeft(container, 1000);

    expect(setCalls).toHaveLength(1);
    const after = committedShares();
    expect(after['chat-main'].px).toBeCloseTo(CHAT_MIN, 0);
    expect(after['right-tabs'].px).toBeCloseTo(AVAIL - CHAT_MIN, 0);
    expect(after['chat-main'].fraction).toBeGreaterThanOrEqual(0.05);
    expect(after['ghost:project-opener'].fraction).toBe(0.22);
    const sum = (setCalls[0].content as SplitNode).children.reduce((s, c) => s + c.fraction, 0);
    expect(sum).toBeCloseTo(1, 6);
  });

  it('120px clamp 自愈尚未执行时起拖，也从眼前宽度第一像素跟手', () => {
    const layout = createDefaultLayout();
    const split = layout.content as SplitNode;
    split.children[0].fraction = 0.9;
    split.children[1].fraction = 0.1;
    currentLayout = layout;
    const { container } = renderLayoutRoot(800);
    mockPaneWidth('chat-main', 680);
    mockPaneWidth('right-tabs', 120);

    const grab = container.querySelector('[data-testid="layout-divider"] > div');
    expect(grab).not.toBeNull();
    fireEvent.pointerDown(grab!, { button: 0, pointerId: 1, clientX: 1000 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 992, buttons: 1 });

    const liveWidth = screen.getByTestId('w-right-tabs').textContent ?? '';
    const liveShare = liveWidth.match(
      /^clamp\(120px, ([\d.]+)cqw, calc\(100cqw - 400px\)\)$/,
    )?.[1];
    expect(Number(liveShare)).toBeCloseTo(16, 6);

    fireEvent.pointerUp(document, { pointerId: 1, clientX: 992 });
    expect(setCalls).toHaveLength(1);
    const committed = (setCalls[0].content as SplitNode).children;
    expect(committed[0].fraction).toBeCloseTo(0.84, 6);
    expect(committed[1].fraction).toBeCloseTo(0.16, 6);
  });

  it('干净的两栏树:同样能把聊天流拖到最小宽,且写树成功', () => {
    currentLayout = createDefaultLayout();
    const { container } = renderLayoutRoot();
    dragDividerLeft(container, 1000);

    expect(setCalls).toHaveLength(1);
    const children = (setCalls[0].content as SplitNode).children;
    expect(children[0].fraction * AVAIL).toBeCloseTo(CHAT_MIN, 0);
    expect(children[1].fraction * AVAIL).toBeCloseTo(AVAIL - CHAT_MIN, 0);
  });

  it('往反方向拖(压缩右栏):停在非 chat 面板的 120px 防拖丢兜底', () => {
    currentLayout = treeWithUninstalledResidue();
    const { container } = renderLayoutRoot();
    dragDividerLeft(container, -1000);

    expect(setCalls).toHaveLength(1);
    expect(committedShares()['right-tabs'].px).toBeCloseTo(120, 0);
  });

  it('实测宽 > 账面宽(折叠邻居把份额让给了弹性 chat):按实测算可让空间,不被账面卡住', () => {
    currentLayout = createDefaultLayout();
    const split = currentLayout.content as SplitNode;
    split.children[0].fraction = 0.6;
    split.children[1].fraction = 0.4;
    const { container } = renderLayoutRoot();
    const realChatPx = 1200;
    mockPaneWidth('chat-main', realChatPx);
    mockPaneWidth('right-tabs', 0);
    dragDividerLeft(container, 1000);

    expect(setCalls).toHaveLength(1);
    const givenShare = (realChatPx - CHAT_MIN) / AVAIL;
    expect(committedShares()['chat-main'].fraction).toBeCloseTo(0.6 - givenShare, 3);
  });

  it('装插件 + 右栏折叠:chat 压到 400px,差额从折叠右栏的账上接力出账', () => {
    const layout = createDefaultLayout();
    const split = layout.content as SplitNode;
    split.children[0].fraction = 0.4;
    split.children[1].fraction = 0.4;
    split.children.splice(1, 0, {
      fraction: 0.2,
      node: { type: 'pane', id: 'ghost-repro', panelKind: 'ghost:repro' },
    });
    currentLayout = layout;
    registerPanelKind({
      kind: 'ghost:repro',
      collapseMemory: 'global',
      Component: () => <div data-panel-drag-root="ghost:repro" />,
    });
    const { container } = renderLayoutRoot();
    mockPaneWidth('chat-main', 1328);
    mockPaneWidth('right-tabs', 0);
    mockPaneWidth('ghost:repro', 332);
    dragDividerLeft(container, 1000);

    expect(setCalls).toHaveLength(1);
    const children = (setCalls[0].content as SplitNode).children;
    expect(children[0].fraction).toBeCloseTo(0.05, 3);
    expect(children[1].fraction).toBeCloseTo(0.759, 3);
    expect(children[2].fraction).toBeCloseTo(0.191, 3);
    expect(children.reduce((s, c) => s + c.fraction, 0)).toBeCloseTo(1, 6);
    expect((1 - children[1].fraction) * AVAIL).toBeCloseTo(CHAT_MIN, 0);
  });

  it('chat 树份额已顶死 0.05 的现场树:缝解冻,差额全部由折叠右栏出账', () => {
    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      { fraction: 0.206, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
      { fraction: 0.122, node: { type: 'pane', id: 'ghost-pr', panelKind: 'ghost:pr' } },
      { fraction: 0.05, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
      { fraction: 0.622, node: { type: 'pane', id: 'ghost-canvas', panelKind: 'ghost:canvas' } },
    ];
    currentLayout = layout;
    for (const kind of ['ghost:pr', 'ghost:canvas']) {
      registerPanelKind({
        kind,
        collapseMemory: 'global',
        Component: () => <div data-panel-drag-root={kind} />,
      });
    }
    const { container } = renderLayoutRoot();
    mockPaneWidth('right-tabs', 0);
    mockPaneWidth('ghost:pr', 202);
    mockPaneWidth('ghost:canvas', 1033);
    mockPaneWidth('chat-main', 425);
    dragDividerLeftAt(container, 1000, 2);

    expect(setCalls).toHaveLength(1);
    const children = (setCalls[0].content as SplitNode).children;
    const moved = 25 / AVAIL;
    expect(children[2].fraction).toBeCloseTo(0.05, 6);
    expect(children[0].fraction).toBeCloseTo(0.206 - moved, 6);
    expect(children[3].fraction).toBeCloseTo(0.622 + moved, 6);
    expect(children.reduce((s, c) => s + c.fraction, 0)).toBeCloseTo(1, 6);
  });

  it('在场只有两栏、树里还有停放份额时:右栏账面落在 0.05 地板仍能把聊天拖宽', () => {
    currentLayout = parkedResidueLayout();
    const { container } = renderLayoutRoot();
    mockPaneWidth('chat-main', 437);
    mockPaneWidth('right-tabs', 1223);

    dragDividerLeft(container, -200);

    expect(setCalls).toHaveLength(1);
    const children = (setCalls[0].content as SplitNode).children;
    const scale = children[2].fraction + children[3].fraction;
    expect(scale).toBeCloseTo(PARKED_SCALE, 6);
    expect((children[3].fraction / scale) * AVAIL).toBeCloseTo(1223 - 200, 0);
    expect((children[2].fraction / scale) * AVAIL).toBeCloseTo(437 + 200, 0);
    expect(children[0].fraction).toBeCloseTo(0.5533399625643426, 9);
    expect(children[1].fraction).toBeCloseTo(0.34512545418708157, 9);
  });

  it('同一棵现场树反向拖:聊天停在 400px,不会因为右栏账面在地板上就一动不动', () => {
    currentLayout = parkedResidueLayout();
    const { container } = renderLayoutRoot();
    mockPaneWidth('chat-main', 437);
    mockPaneWidth('right-tabs', 1223);

    dragDividerLeft(container, 2000);

    expect(setCalls).toHaveLength(1);
    const children = (setCalls[0].content as SplitNode).children;
    const scale = children[2].fraction + children[3].fraction;
    expect((children[2].fraction / scale) * AVAIL).toBeCloseTo(CHAT_MIN, 0);
    expect((children[3].fraction / scale) * AVAIL).toBeCloseTo(AVAIL - CHAT_MIN, 0);
  });
});


it('keeps chat width during user resize, then drags the divider from the resized geometry', async () => {
  const expand = vi.fn(async () => 0);
  window.electronAPI.windowSidebarExpansion = expand;
  const viewport = window.innerWidth;
  const view = (collapsed: boolean) => (
    <BuiltinPanelBridgeProvider value={bridge}>
      <LayoutRoot rightTabsCollapsed={collapsed} />
    </BuiltinPanelBridgeProvider>
  );
  const rendered = render(view(true));
  const root = screen.getByTestId('layout-root-content');
  mockElementWidth(root, 1600);
  rendered.rerender(view(false));
  expect(expand).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByTestId('w-right-tabs').textContent)
    .toBe('clamp(120px, max(800px, calc(100cqw - 800px)), calc(100cqw - 400px))'));

  mockElementWidth(root, 2000);
  window.innerWidth += 400;
  fireEvent(window, new Event('resize'));
  expect(screen.getByTestId('w-right-tabs').textContent)
    .toBe('clamp(120px, max(800px, calc(100cqw - 800px)), calc(100cqw - 400px))');
  mockPaneWidth('chat-main', 799);
  mockPaneWidth('right-tabs', 1200);
  dragDividerLeft(rendered.container, 100);
  const content = setCalls.at(-1)!.content as SplitNode;
  const right = content.children.find((child) => child.node.type === 'pane' && child.node.panelKind === 'right-tabs')!;
  expect(right.fraction).toBeCloseTo(0.65);
  expect(screen.getByTestId('w-right-tabs').textContent)
    .toBe('clamp(120px, max(1300px, calc(100cqw - 700px)), calc(100cqw - 400px))');
  window.innerWidth = viewport;
});

it('remembers native edge resizing and reopens at the saved pixel width', async () => {
  let nativeResized: () => void = () => undefined;
  window.electronAPI.onSidebarWindowUserResize = (callback) => { nativeResized = callback; return () => undefined; };
  const expand = vi.fn(async () => 0);
  window.electronAPI.windowSidebarExpansion = expand;
  const view = (collapsed: boolean) => (
    <BuiltinPanelBridgeProvider value={bridge}><LayoutRoot rightTabsCollapsed={collapsed} /></BuiltinPanelBridgeProvider>
  );
  const rendered = render(view(true));
  const root = screen.getByTestId('layout-root-content');
  mockElementWidth(root, 1200);
  await act(async () => { rendered.rerender(view(false)); });
  mockPaneWidth('chat-main', 699);
  mockPaneWidth('right-tabs', 500);
  act(() => nativeResized());
  await waitFor(() => expect(setCalls.length).toBeGreaterThan(0));
  const saved = setCalls.at(-1)!;
  expect((saved.content as SplitNode).children[1].node).toHaveProperty('preferredWidth', 500);
  await act(async () => { rendered.rerender(view(true)); });
  await act(async () => { rendered.rerender(view(false)); });
  expect(expand).not.toHaveBeenCalled();
  expect(screen.getByTestId('w-right-tabs').textContent).toContain('calc(100cqw - 700px)');
  const count = setCalls.length;
  mockElementWidth(root, 850);
  mockPaneWidth('right-tabs', 350);
  fireEvent(window, new Event('resize'));
  expect(setCalls).toHaveLength(count);
});

it('reopens within the same window and keeps the dragged divider allocation', async () => {
  const viewport = window.innerWidth;
  let bounds = { x: 0, y: 0, width: 1200, height: 800 };
  const native = {
    isDestroyed: () => false, isMaximized: () => false,
    isFullScreen: () => false, isSimpleFullScreen: () => false,
    getBounds: () => ({ ...bounds }),
    setBounds: (next: typeof bounds) => { bounds = next; window.innerWidth = next.width; },
  } as unknown as BrowserWindow;
  const controller = new SidebarWindowExpansion();
  window.innerWidth = bounds.width;
  window.electronAPI.windowSidebarExpansion = async (width) =>
    controller.update(native, width, { x: 0, y: 0, width: 3000, height: 1200 });
  const frames: FrameRequestCallback[] = [];
  const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.push(callback); return frames.length;
  });
  const view = (collapsed: boolean) => (
    <BuiltinPanelBridgeProvider value={bridge}><LayoutRoot rightTabsCollapsed={collapsed} /></BuiltinPanelBridgeProvider>
  );
  try {
    const rendered = render(view(true));
    const root = screen.getByTestId('layout-root-content');
    root.getBoundingClientRect = () => ({ width: bounds.width }) as DOMRect;
    const toggle = async (collapsed: boolean) => {
      await act(async () => { rendered.rerender(view(collapsed)); });
      act(() => { frames.splice(0).forEach((callback) => callback(0)); });
    };
    await toggle(false);
    expect(bounds.width).toBe(1200);
    const expanded = bounds.width;
    mockPaneWidth('chat-main', expanded / 2 - 1);
    mockPaneWidth('right-tabs', expanded / 2);
    dragDividerLeft(rendered.container, 100);
    const allocation = screen.getByTestId('w-right-tabs').textContent;
    const saved = structuredClone(currentLayout);
    await toggle(true);
    expect(bounds.width).toBe(1200);
    await toggle(false);
    expect(bounds.width).toBe(expanded);
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(allocation);
    expect(currentLayout).toEqual(saved);
  } finally {
    raf.mockRestore();
    window.innerWidth = viewport;
  }
});

it('allows shrinking chat down to the narrow-window effective floor when available width is below 520px', () => {
  currentLayout = {
    ...createDefaultLayout(),
    content: {
      type: 'split',
      id: 'root',
      direction: 'row',
      children: [
        { fraction: 0.79, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
        { fraction: 0.21, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
      ],
    },
  };
  const { container } = renderLayoutRoot(480);
  const root = screen.getByTestId('layout-root-content');
  mockElementWidth(root, 480);
  mockPaneWidth('chat-main', 380);
  mockPaneWidth('right-tabs', 100);

  dragDividerLeft(container, 100);

  expect(setCalls).toHaveLength(1);
  const children = (setCalls[0].content as SplitNode).children;
  const expectedMoved = 21 / 480;
  expect(children[0].fraction).toBeCloseTo(0.79 - expectedMoved, 5);
  expect(children[1].fraction).toBeCloseTo(0.21 + expectedMoved, 5);
});

describe('rightTabsWidthScope 分场景宽度记忆', () => {
  function renderScoped(scope: RightTabsWidthScope, collapsed = false, availableWidth = 1200) {
    return (
      <BuiltinPanelBridgeProvider value={bridge}>
        <ContentAvailableWidthProvider value={availableWidth}>
          <div data-testid="row">
            <LayoutRoot rightTabsCollapsed={collapsed} rightTabsWidthScope={scope} />
          </div>
        </ContentAvailableWidthProvider>
      </BuiltinPanelBridgeProvider>
    );
  }

  it('伙伴与群聊拖动宽度各自记忆且互不污染，也不覆盖普通任务布局', () => {
    const rendered = render(renderScoped('partner'));
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 50cqw, calc(100cqw - 400px))',
    );

    dragDividerLeft(rendered.container, -240);
    expect(readRightTabsPreferredWidth('partner')).toBe(360);
    expect(readRightTabsPreferredWidth('group')).toBeUndefined();
    expect(setCalls).toHaveLength(0);
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 360px, calc(100cqw - 400px))',
    );

    rendered.rerender(renderScoped('group'));
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 50cqw, calc(100cqw - 400px))',
    );

    dragDividerLeft(rendered.container, 120);
    expect(readRightTabsPreferredWidth('group')).toBe(720);
    expect(readRightTabsPreferredWidth('partner')).toBe(360);
    expect(setCalls).toHaveLength(0);
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 720px, calc(100cqw - 400px))',
    );

    rendered.rerender(renderScoped('partner'));
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 360px, calc(100cqw - 400px))',
    );

    rendered.rerender(renderScoped('default'));
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 50cqw, calc(100cqw - 400px))',
    );
  });

  it('普通任务拖动宽度不会串台到未自定义过的伙伴或群聊', () => {
    const rendered = render(renderScoped('default'));
    dragDividerLeft(rendered.container, 150);
    expect(setCalls).toHaveLength(1);
    expect((setCalls[0].content as SplitNode).children[1].node).toHaveProperty('preferredWidth', 750);

    rendered.rerender(renderScoped('partner'));
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 50cqw, calc(100cqw - 400px))',
    );

    rendered.rerender(renderScoped('group'));
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 50cqw, calc(100cqw - 400px))',
    );
  });

  it('原生窗口边缘缩放按当前场景保存宽度，开合和切换场景均不调整窗口', async () => {
    let nativeResized: () => void = () => undefined;
    window.electronAPI.onSidebarWindowUserResize = (callback) => {
      nativeResized = callback;
      return () => undefined;
    };
    const expand = vi.fn(async () => 0);
    window.electronAPI.windowSidebarExpansion = expand;

    const rendered = render(renderScoped('partner', true));
    const root = screen.getByTestId('layout-root-content');
    mockElementWidth(root, 1200);

    await act(async () => {
      rendered.rerender(renderScoped('partner', false));
    });
    mockPaneWidth('chat-main', 839);
    mockPaneWidth('right-tabs', 360);
    act(() => nativeResized());
    await waitFor(() => expect(readRightTabsPreferredWidth('partner')).toBe(360));
    expect(setCalls).toHaveLength(0);

    await act(async () => {
      rendered.rerender(renderScoped('group', false));
    });
    expect(expand).not.toHaveBeenCalled();

    mockPaneWidth('chat-main', 659);
    mockPaneWidth('right-tabs', 540);
    act(() => nativeResized());
    await waitFor(() => expect(readRightTabsPreferredWidth('group')).toBe(540));
    expect(readRightTabsPreferredWidth('partner')).toBe(360);

    await act(async () => {
      rendered.rerender(renderScoped('partner', true));
    });
    await act(async () => {
      rendered.rerender(renderScoped('partner', false));
    });
    expect(expand).not.toHaveBeenCalled();
    expect(screen.getByTestId('w-right-tabs').textContent).toContain('max(360px, calc(100cqw - 840px))');

    await act(async () => {
      rendered.rerender(renderScoped('group', true));
    });
    await act(async () => {
      rendered.rerender(renderScoped('group', false));
    });
    expect(expand).not.toHaveBeenCalled();
    expect(screen.getByTestId('w-right-tabs').textContent).toContain('max(540px, calc(100cqw - 660px))');
  });

  it('双击分割线仅重置当前场景宽度，清空分桶宽度后即时回到默认比例', () => {
    const rendered = render(renderScoped('partner'));
    dragDividerLeft(rendered.container, -240);
    expect(readRightTabsPreferredWidth('partner')).toBe(360);

    const grab = rendered.container.querySelector('[data-testid="layout-divider"] > div');
    expect(grab).not.toBeNull();
    fireEvent.doubleClick(grab!);
    expect(readRightTabsPreferredWidth('partner')).toBe(600);
    expect(readRightTabsPreferredWidth('group')).toBeUndefined();
    expect(setCalls).toHaveLength(0);

    act(() => {
      clearAllRightTabsPreferredWidths();
    });
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 50cqw, calc(100cqw - 400px))',
    );
  });

  it('三栏布局下在伙伴场景拖动左侧第三方分割线，不把伙伴右侧宽写回默认布局份额', () => {
    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      { fraction: 0.2, node: { type: 'pane', id: 'ghost-left', panelKind: 'ghost:left' } },
      { fraction: 0.4, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
      { fraction: 0.4, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ];
    currentLayout = layout;
    registerPanelKind({
      kind: 'ghost:left',
      collapseMemory: 'global',
      Component: () => <div data-panel-drag-root="ghost:left" />,
    });

    const rendered = render(renderScoped('partner', false, 1200));
    dragDividerLeftAt(rendered.container, -120, 1);
    expect(readRightTabsPreferredWidth('partner')).toBe(360);
    expect(setCalls).toHaveLength(0);

    mockPaneWidth('ghost:left', 240);
    mockPaneWidth('chat-main', 600);
    mockPaneWidth('right-tabs', 360);

    dragDividerLeftAt(rendered.container, -60, 0);
    expect(setCalls).toHaveLength(1);
    const committed = (setCalls[0].content as SplitNode).children;
    expect(committed[0].fraction).toBeCloseTo(0.25, 6);
    expect(committed[1].fraction).toBeCloseTo(0.35, 6);
    expect(committed[2].fraction).toBeCloseTo(0.4, 6);
    expect(committed[2].node).not.toHaveProperty('preferredWidth', 360);

    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 360px, calc(100cqw - 400px))',
    );

    rendered.rerender(renderScoped('default', false, 1200));
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 40cqw, calc(100cqw - 400px))',
    );
  });

  describe('有停放份额的三栏在分场景下拖左侧分割线', () => {
    const WIDTH = 1600;

    function renderThreePane(options: {
      parked: number;
      shares: [number, number, number];
      preferredWidth?: number;
      scope: Exclude<RightTabsWidthScope, 'default'>;
      scopedWidth: number;
    }) {
      const { parked, shares, preferredWidth, scope, scopedWidth } = options;
      const visible = 1 - parked;
      const layout = createDefaultLayout();
      (layout.content as SplitNode).children = [
        ...(parked > 0
          ? [{ fraction: parked, node: { type: 'pane' as const, id: 'ghost-parked', panelKind: 'ghost:parked' } }]
          : []),
        { fraction: shares[0] * visible, node: { type: 'pane', id: 'ghost-left', panelKind: 'ghost:left' } },
        { fraction: shares[1] * visible, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
        {
          fraction: shares[2] * visible,
          node: {
            type: 'pane',
            id: 'right',
            panelKind: 'right-tabs',
            ...(preferredWidth === undefined ? {} : { preferredWidth }),
          },
        },
      ];
      currentLayout = layout;
      registerPanelKind({
        kind: 'ghost:left',
        collapseMemory: 'global',
        Component: () => <div data-panel-drag-root="ghost:left" />,
      });
      writeRightTabsPreferredWidth(scope, scopedWidth);
      const rendered = render(renderScoped('default', false, WIDTH));
      const defaultWidth = screen.getByTestId('w-right-tabs').textContent;
      rendered.rerender(renderScoped(scope, false, WIDTH));
      mockPaneWidth('ghost:left', shares[0] * WIDTH);
      mockPaneWidth('chat-main', WIDTH - shares[0] * WIDTH - scopedWidth);
      mockPaneWidth('right-tabs', scopedWidth);
      return { rendered, defaultWidth, visible };
    }

    function committedPane(kind: string) {
      return (setCalls.at(-1)!.content as SplitNode).children.find(
        (child) => child.node.type === 'pane' && child.node.panelKind === kind,
      )!;
    }

    function rightTabsPercent(): number {
      const width = screen.getByTestId('w-right-tabs').textContent ?? '';
      return Number(width.match(/^clamp\(120px, ([\d.]+)cqw, calc\(100cqw - 400px\)\)$/)?.[1]);
    }

    const cases = [0, 0.85, 0.9].flatMap((parked) =>
      (['partner', 'group'] as const).flatMap((scope) =>
        [60, -60].map((movedPx) => ({ parked, scope, movedPx })),
      ),
    );

    it.each(cases)(
      '停放 $parked、$scope 拖 $movedPx px：普通任务右栏仍是 480px',
      ({ parked, scope, movedPx }) => {
        const { rendered, visible } = renderThreePane({
          parked,
          shares: [0.2, 0.5, 0.3],
          scope,
          scopedWidth: 700,
        });

        dragDividerLeftAt(rendered.container, -movedPx, 0);

        expect(setCalls).toHaveLength(1);
        expect((committedPane('ghost:left').fraction / visible) * WIDTH).toBeCloseTo(320 + movedPx, 6);
        expect((committedPane('chat-main').fraction / visible) * WIDTH).toBeCloseTo(800 - movedPx, 6);
        expect((committedPane('right-tabs').fraction / visible) * WIDTH).toBeCloseTo(480, 6);
        expect(committedPane('right-tabs').node).not.toHaveProperty('preferredWidth');
        if (parked > 0) expect(committedPane('ghost:parked').fraction).toBeCloseTo(parked, 9);
        expect(readRightTabsPreferredWidth(scope)).toBe(700);
        rendered.rerender(renderScoped('default', false, WIDTH));
        expect((rightTabsPercent() / 100) * WIDTH).toBeCloseTo(480, 6);
      },
    );

    it.each([0, 0.85, 0.9])('停放 %s：普通任务已保存的右栏像素宽和份额都不变', (parked) => {
      const { rendered, defaultWidth, visible } = renderThreePane({
        parked,
        shares: [0.2, 0.5, 0.3],
        preferredWidth: 520,
        scope: 'partner',
        scopedWidth: 700,
      });

      dragDividerLeftAt(rendered.container, -60, 0);

      expect(setCalls).toHaveLength(1);
      expect(committedPane('right-tabs').node).toHaveProperty('preferredWidth', 520);
      expect(committedPane('right-tabs').fraction / visible).toBeCloseTo(0.3, 9);
      rendered.rerender(renderScoped('default', false, WIDTH));
      expect(screen.getByTestId('w-right-tabs').textContent).toBe(defaultWidth);
    });

    it.each([0.3, 0.55, 0.7, 0.8, 0.85, 0.9, 0.93, 0.97])(
      '停放 %s：余量放不下普通任务右栏时，聊天停在可见份额下限，不写入伙伴宽度',
      (parked) => {
        const { rendered, visible } = renderThreePane({
          parked,
          shares: [0.1, 0.3, 0.6],
          scope: 'partner',
          scopedWidth: 360,
        });

        dragDividerLeftAt(rendered.container, -2000, 0);

        expect(setCalls).toHaveLength(1);
        expect((committedPane('ghost:left').fraction / visible) * WIDTH).toBeCloseTo(840, 6);
        expect(committedPane('chat-main').fraction / visible).toBeCloseTo(0.05, 6);
        expect((committedPane('right-tabs').fraction / visible) * WIDTH).toBeCloseTo(680, 6);
        expect(readRightTabsPreferredWidth('partner')).toBe(360);
      },
    );
  });

  it('localStorage 写入抛错时仍保留当前场景拖动宽度，松手不回弹', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });

    const rendered = render(renderScoped('partner', false, 1200));
    dragDividerLeft(rendered.container, -240);

    expect(readRightTabsPreferredWidth('partner')).toBe(360);
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 360px, calc(100cqw - 400px))',
    );
    expect(warnSpy).toHaveBeenCalled();

    rendered.rerender(renderScoped('group', false, 1200));
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 50cqw, calc(100cqw - 400px))',
    );

    rendered.rerender(renderScoped('partner', false, 1200));
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 360px, calc(100cqw - 400px))',
    );
  });

  it('切换伙伴与群聊并反复开合时保留用户调整后的窗口宽度', () => {
    const expand = vi.fn(async () => 0);
    window.electronAPI.windowSidebarExpansion = expand;
    writeRightTabsPreferredWidth('partner', 360);
    writeRightTabsPreferredWidth('group', 540);
    const rendered = render(renderScoped('partner', true, 800));
    const root = screen.getByTestId('layout-root-content');
    mockElementWidth(root, 800);
    rendered.rerender(renderScoped('partner', false, 800));
    expect(screen.getByTestId('w-right-tabs').textContent).toContain('max(360px, calc(100cqw - 440px))');
    rendered.rerender(renderScoped('group', false, 800));
    expect(screen.getByTestId('w-right-tabs').textContent).toContain('max(400px, calc(100cqw - 400px))');
    mockElementWidth(root, 1561);
    fireEvent(window, new Event('resize'));
    rendered.rerender(renderScoped('partner', true, 1561));
    rendered.rerender(renderScoped('partner', false, 1561));
    expect(screen.getByTestId('w-right-tabs').textContent).toContain('max(360px, calc(100cqw - 1201px))');
    rendered.rerender(renderScoped('group', true, 1561));
    rendered.rerender(renderScoped('group', false, 1561));
    expect(screen.getByTestId('w-right-tabs').textContent).toContain('max(540px, calc(100cqw - 1021px))');
    expect(expand).not.toHaveBeenCalled();
    expect(setCalls).toHaveLength(0);
  });

  it('含第三方面板的展开伙伴布局在原生窗口扩宽保存宽度重锚定时，保持第三方面板像素宽不变', async () => {
    let nativeResized: () => void = () => undefined;
    window.electronAPI.onSidebarWindowUserResize = (callback) => {
      nativeResized = callback;
      return () => undefined;
    };
    window.electronAPI.windowSidebarExpansion = vi.fn(async () => 0);

    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      { fraction: 0.2, node: { type: 'pane', id: 'ghost-left', panelKind: 'ghost:left' } },
      { fraction: 0.4, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
      { fraction: 0.4, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ];
    currentLayout = layout;
    registerPanelKind({
      kind: 'ghost:left',
      collapseMemory: 'global',
      Component: () => (
        <div data-panel-drag-root="ghost:left">
          <WidthProbe kind="ghost:left" />
        </div>
      ),
    });

    writeRightTabsPreferredWidth('partner', 360);
    const rendered = render(renderScoped('partner', true, 1200));
    const root = screen.getByTestId('layout-root-content');
    mockElementWidth(root, 1200);

    await act(async () => {
      rendered.rerender(renderScoped('partner', false, 1200));
    });
    expect(screen.getByTestId('w-ghost:left').textContent).toBe(
      'clamp(120px, 240px, calc(100cqw - 400px))',
    );

    mockElementWidth(root, 1400);
    mockPaneWidth('ghost:left', 240);
    mockPaneWidth('chat-main', 598);
    mockPaneWidth('right-tabs', 560);
    act(() => nativeResized());

    await waitFor(() => expect(readRightTabsPreferredWidth('partner')).toBe(560));
    expect(setCalls).toHaveLength(0);
    expect(screen.getByTestId('w-ghost:left').textContent).toBe(
      'clamp(120px, 240px, calc(100cqw - 400px))',
    );
    expect(screen.getByTestId('w-right-tabs').textContent).toContain('max(560px, calc(100cqw - 840px))');
  });

  it('伙伴场景拖动上下分栏分割线时，保持右侧栏场景记忆宽度不跳回默认比例', () => {
    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      {
        fraction: 0.5,
        node: {
          type: 'split',
          id: 'chat-col',
          direction: 'column',
          children: [
            { fraction: 0.6, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
            { fraction: 0.4, node: { type: 'pane', id: 'ghost-bottom', panelKind: 'ghost:bottom' } },
          ],
        },
      },
      { fraction: 0.5, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ];
    currentLayout = layout;
    registerPanelKind({
      kind: 'ghost:bottom',
      collapseMemory: 'global',
      Component: () => (
        <div data-panel-drag-root="ghost:bottom">
          <WidthProbe kind="ghost:bottom" />
        </div>
      ),
    });

    writeRightTabsPreferredWidth('partner', 360);
    const rendered = render(renderScoped('partner', false, 1200));
    const colEl = rendered.container.querySelector('[data-layout-node-id="chat-col"]') as HTMLElement | null;
    expect(colEl).not.toBeNull();
    colEl!.getBoundingClientRect = () => ({ width: 840, height: 800 }) as DOMRect;

    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 360px, calc(100cqw - 400px))',
    );

    const grab = rendered.container.querySelector('.layout-divider-h > div');
    expect(grab).not.toBeNull();
    fireEvent.pointerDown(grab!, { button: 0, clientY: 480 });
    fireEvent.pointerMove(document, { clientY: 560, buttons: 1 });

    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 360px, calc(100cqw - 400px))',
    );

    fireEvent.pointerUp(document);
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 360px, calc(100cqw - 400px))',
    );
  });

  it('含第三方面板与上下分栏的展开伙伴布局在原生扩宽后提交仅改高度的布局更新，保持第三方面板像素锚点', async () => {
    let nativeResized: () => void = () => undefined;
    window.electronAPI.onSidebarWindowUserResize = (callback) => {
      nativeResized = callback;
      return () => undefined;
    };
    window.electronAPI.windowSidebarExpansion = vi.fn(async () => 0);

    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      { fraction: 0.2, node: { type: 'pane', id: 'ghost-left', panelKind: 'ghost:left' } },
      {
        fraction: 0.4,
        node: {
          type: 'split',
          id: 'chat-col',
          direction: 'column',
          children: [
            { fraction: 0.6, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
            { fraction: 0.4, node: { type: 'pane', id: 'ghost-bottom', panelKind: 'ghost:bottom' } },
          ],
        },
      },
      { fraction: 0.4, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ];
    currentLayout = layout;
    registerPanelKind({
      kind: 'ghost:left',
      collapseMemory: 'global',
      Component: () => (
        <div data-panel-drag-root="ghost:left">
          <WidthProbe kind="ghost:left" />
        </div>
      ),
    });
    registerPanelKind({
      kind: 'ghost:bottom',
      collapseMemory: 'global',
      Component: () => (
        <div data-panel-drag-root="ghost:bottom">
          <WidthProbe kind="ghost:bottom" />
        </div>
      ),
    });

    writeRightTabsPreferredWidth('partner', 360);
    const rendered = render(renderScoped('partner', true, 1200));
    const root = screen.getByTestId('layout-root-content');
    mockElementWidth(root, 1200);

    await act(async () => {
      rendered.rerender(renderScoped('partner', false, 1200));
    });
    expect(screen.getByTestId('w-ghost:left').textContent).toBe(
      'clamp(120px, 240px, calc(100cqw - 400px))',
    );

    mockElementWidth(root, 1400);
    mockPaneWidth('ghost:left', 240);
    mockPaneWidth('chat-main', 598);
    mockPaneWidth('right-tabs', 560);
    act(() => nativeResized());

    await waitFor(() => expect(readRightTabsPreferredWidth('partner')).toBe(560));
    expect(screen.getByTestId('w-ghost:left').textContent).toBe(
      'clamp(120px, 240px, calc(100cqw - 400px))',
    );

    const colEl = rendered.container.querySelector('[data-layout-node-id="chat-col"]') as HTMLElement | null;
    expect(colEl).not.toBeNull();
    colEl!.getBoundingClientRect = () => ({ width: 598, height: 800 }) as DOMRect;

    const grab = rendered.container.querySelector('.layout-divider-h > div');
    expect(grab).not.toBeNull();
    fireEvent.pointerDown(grab!, { button: 0, clientY: 480 });
    fireEvent.pointerMove(document, { clientY: 560, buttons: 1 });

    expect(screen.getByTestId('w-ghost:left').textContent).toBe(
      'clamp(120px, 240px, calc(100cqw - 400px))',
    );
    expect(screen.getByTestId('w-right-tabs').textContent).toContain('max(560px, calc(100cqw - 840px))');

    fireEvent.pointerUp(document);
    expect(setCalls).toHaveLength(1);
    expect(screen.getByTestId('w-ghost:left').textContent).toBe(
      'clamp(120px, 240px, calc(100cqw - 400px))',
    );
    expect(screen.getByTestId('w-right-tabs').textContent).toContain('max(560px, calc(100cqw - 840px))');
  });

  it('伙伴场景未自定义右侧宽时，三栏布局拖动左侧分割线松手后保持未触碰的右侧栏宽度不回弹', () => {
    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      { fraction: 0.2, node: { type: 'pane', id: 'ghost-left', panelKind: 'ghost:left' } },
      { fraction: 0.4, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
      { fraction: 0.4, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ];
    currentLayout = layout;
    registerPanelKind({
      kind: 'ghost:left',
      collapseMemory: 'global',
      Component: () => <div data-panel-drag-root="ghost:left" />,
    });

    const rendered = render(renderScoped('partner', false, 1200));
    expect(readRightTabsPreferredWidth('partner')).toBeUndefined();
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 40cqw, calc(100cqw - 400px))',
    );

    mockPaneWidth('ghost:left', 240);
    mockPaneWidth('chat-main', 480);
    mockPaneWidth('right-tabs', 480);

    dragDividerLeftAt(rendered.container, -60, 0);
    expect(setCalls).toHaveLength(1);
    const committed = (setCalls[0].content as SplitNode).children;
    expect(committed[0].fraction).toBeCloseTo(0.25, 6);
    expect(committed[1].fraction).toBeCloseTo(0.35, 6);
    expect(committed[2].fraction).toBeCloseTo(0.4, 6);
    expect(committed[2].node).not.toHaveProperty('preferredWidth');

    expect(readRightTabsPreferredWidth('partner')).toBe(480);
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 480px, calc(100cqw - 400px))',
    );

    rendered.rerender(renderScoped('group', true, 1200));
    dragDividerLeftAt(rendered.container, 60, 0);
    expect(readRightTabsPreferredWidth('group')).toBeUndefined();
  });

  it('已展开伙伴窗口最大化后把右侧栏拖回原已保存宽度时，仍刷新宽度锚点不回弹', async () => {
    window.electronAPI.windowSidebarExpansion = vi.fn(async () => 0);
    writeRightTabsPreferredWidth('partner', 120);

    const rendered = render(renderScoped('partner', true, 1200));
    const root = screen.getByTestId('layout-root-content');
    mockElementWidth(root, 1200);

    await act(async () => {
      rendered.rerender(renderScoped('partner', false, 1200));
    });
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, max(120px, calc(100cqw - 1080px)), calc(100cqw - 400px))',
    );

    mockElementWidth(root, 1400);
    rendered.rerender(renderScoped('partner', false, 1400));
    mockPaneWidth('chat-main', 1080);
    mockPaneWidth('right-tabs', 320);

    dragDividerLeft(rendered.container, -200);
    expect(readRightTabsPreferredWidth('partner')).toBe(120);
    expect(setCalls).toHaveLength(0);
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, max(120px, calc(100cqw - 1280px)), calc(100cqw - 400px))',
    );
  });

  it('展开态最大化后由另一窗口广播重置默认布局，仍刷新宽度锚点回到 50% 宽度', async () => {
    let emitLayoutChanged: (payload: { layout: Layout; tabGroupResetToken?: string }) => void = () => undefined;
    window.electronAPI.layout.onChanged = (callback) => {
      emitLayoutChanged = callback;
      return () => undefined;
    };
    window.electronAPI.windowSidebarExpansion = vi.fn(async () => 0);

    const rendered = render(renderScoped('default', true, 1200));
    const root = screen.getByTestId('layout-root-content');
    mockElementWidth(root, 1200);

    await act(async () => {
      rendered.rerender(renderScoped('default', false, 1200));
    });
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, max(600px, calc(100cqw - 600px)), calc(100cqw - 400px))',
    );

    mockElementWidth(root, 1400);
    rendered.rerender(renderScoped('default', false, 1400));

    act(() => {
      emitLayoutChanged({ layout: createDefaultLayout() });
    });
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, max(700px, calc(100cqw - 700px)), calc(100cqw - 400px))',
    );

    mockElementWidth(root, 1600);
    act(() => {
      emitLayoutChanged({ layout: createDefaultLayout(), tabGroupResetToken: 'reset-token-1' });
    });
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, max(800px, calc(100cqw - 800px)), calc(100cqw - 400px))',
    );
  });

  it('含无 preferredWidth 第三方面板的非最大化伙伴窗口扩宽后收起再展开，保持第三方面板像素宽且不写回共享布局', async () => {
    const viewport = window.innerWidth;
    let bounds = { x: 0, y: 0, width: 1252, height: 800 };
    const setBounds = vi.fn((next: typeof bounds) => {
      bounds = next;
      window.innerWidth = next.width;
    });
    const native = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      isSimpleFullScreen: () => false,
      getBounds: () => ({ ...bounds }),
      setBounds,
    } as unknown as BrowserWindow;
    const controller = new SidebarWindowExpansion();
    let nativeResized: () => void = () => undefined;
    let emitLayoutChanged: (payload: { layout: Layout; tabGroupResetToken?: string }) => void = () => undefined;
    window.innerWidth = bounds.width;
    window.electronAPI.layout.onChanged = (callback) => {
      emitLayoutChanged = callback;
      return () => undefined;
    };
    window.electronAPI.onSidebarWindowUserResize = (callback) => {
      nativeResized = callback;
      return () => undefined;
    };
    window.electronAPI.windowSidebarExpansion = async (width, _shrink, _adopt, scope, scopeOnly) => {
      if (scopeOnly === true) {
        controller.setScope(native, scope ?? 'default');
        return 0;
      }
      return controller.update(native, width, { x: 0, y: 0, width: 3000, height: 1200 }, undefined, scope);
    };

    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      { fraction: 0.2, node: { type: 'pane', id: 'ghost-left', panelKind: 'ghost:left' } },
      { fraction: 0.4, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
      { fraction: 0.4, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ];
    currentLayout = layout;
    registerPanelKind({
      kind: 'ghost:left',
      collapseMemory: 'global',
      Component: () => (
        <div data-panel-drag-root="ghost:left">
          <WidthProbe kind="ghost:left" />
        </div>
      ),
    });

    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });

    writeRightTabsPreferredWidth('partner', 360);

    try {
      const rendered = render(renderScoped('partner', true, 1252));
      const root = screen.getByTestId('layout-root-content');
      root.getBoundingClientRect = () => ({ width: bounds.width }) as DOMRect;
      const flushFrames = () => {
        act(() => {
          frames.splice(0).forEach((callback) => callback(0));
        });
      };

      await act(async () => {
        rendered.rerender(renderScoped('partner', false, 1252));
      });
      flushFrames();
      expect(bounds.width).toBe(1252);
      expect(screen.getByTestId('w-ghost:left').textContent).toBe(
        'clamp(120px, 250.4px, calc(100cqw - 400px))',
      );

      bounds = { ...bounds, width: 1452 };
      window.innerWidth = 1452;
      controller.recordUserResize(native);
      mockPaneWidth('ghost:left', 250.4);
      mockPaneWidth('chat-main', 639.6);
      mockPaneWidth('right-tabs', 560);
      act(() => nativeResized());
      flushFrames();

      expect(readRightTabsPreferredWidth('partner')).toBe(560);
      expect(setCalls).toHaveLength(0);
      expect(screen.getByTestId('w-ghost:left').textContent).toBe(
        'clamp(120px, 250.4px, calc(100cqw - 400px))',
      );

      await act(async () => {
        rendered.rerender(renderScoped('partner', true, 1452));
      });
      flushFrames();
      expect(bounds.width).toBe(1452);

      await act(async () => {
        rendered.rerender(renderScoped('partner', false, 1452));
      });
      flushFrames();
      expect(bounds.width).toBe(1452);
      expect(setCalls).toHaveLength(0);
      expect((currentLayout.content as SplitNode).children[0].fraction).toBe(0.2);
      expect(screen.getByTestId('w-ghost:left').textContent).toBe(
        'clamp(120px, 250.4px, calc(100cqw - 400px))',
      );
      expect(screen.getByTestId('w-right-tabs').textContent).toBe(
        'clamp(120px, max(560px, calc(100cqw - 892px)), calc(100cqw - 400px))',
      );

      await act(async () => {
        rendered.rerender(renderScoped('partner', true, 1452));
      });
      flushFrames();
      expect(bounds.width).toBe(1452);

      act(() => {
        clearAllRightTabsPreferredWidths();
        const resetLayout = createDefaultLayout();
        (resetLayout.content as SplitNode).children = [
          { fraction: 0.2, node: { type: 'pane', id: 'ghost-left', panelKind: 'ghost:left' } },
          { fraction: 0.4, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
          { fraction: 0.4, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
        ];
        emitLayoutChanged({ layout: resetLayout, tabGroupResetToken: 'reset-token-2' });
      });

      await act(async () => {
        rendered.rerender(renderScoped('partner', false, 1452));
      });
      flushFrames();
      expect(bounds.width).toBe(1452);
      expect(screen.getByTestId('w-ghost:left').textContent).toBe(
        `clamp(120px, ${0.2 * 1452}px, calc(100cqw - 400px))`,
      );
      expect(setBounds).not.toHaveBeenCalled();
    } finally {
      raf.mockRestore();
      window.innerWidth = viewport;
    }
  });

  it('存储写入失败走内存兜底宽度时，收到跨窗口显式重置广播会同步清空内存宽度并回到默认比例', () => {
    let emitLayoutChanged: (payload: { layout: Layout; tabGroupResetToken?: string }) => void = () => undefined;
    window.electronAPI.layout.onChanged = (callback) => {
      emitLayoutChanged = callback;
      return () => undefined;
    };

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const rendered = render(renderScoped('partner', false, 1200));
    dragDividerLeft(rendered.container, -240);
    setItemSpy.mockRestore();

    expect(localStorage.length).toBe(0);
    expect(readRightTabsPreferredWidth('partner')).toBe(360);
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 360px, calc(100cqw - 400px))',
    );

    act(() => {
      emitLayoutChanged({ layout: createDefaultLayout(), tabGroupResetToken: 'reset-token-3' });
    });

    expect(readRightTabsPreferredWidth('partner')).toBeUndefined();
    expect(screen.getByTestId('w-right-tabs').textContent).toBe(
      'clamp(120px, 50cqw, calc(100cqw - 400px))',
    );
  });

  it('伙伴窗口扩宽后展开态切换到已有缓存宽度的群聊，收起再展开群聊仍保持转移过来的第三方面板像素宽', async () => {
    const viewport = window.innerWidth;
    let bounds = { x: 0, y: 0, width: 1252, height: 800 };
    const setBounds = vi.fn((next: typeof bounds) => {
      bounds = next;
      window.innerWidth = next.width;
    });
    const native = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isMaximized: () => false,
      isFullScreen: () => false,
      isSimpleFullScreen: () => false,
      getBounds: () => ({ ...bounds }),
      setBounds,
    } as unknown as BrowserWindow;
    const controller = new SidebarWindowExpansion();
    let nativeResized: () => void = () => undefined;
    window.innerWidth = bounds.width;
    window.electronAPI.onSidebarWindowUserResize = (callback) => {
      nativeResized = callback;
      return () => undefined;
    };
    window.electronAPI.windowSidebarExpansion = async (width, _shrink, _adopt, scope, scopeOnly) => {
      if (scopeOnly === true) {
        controller.setScope(native, scope ?? 'default');
        return 0;
      }
      return controller.update(native, width, { x: 0, y: 0, width: 3000, height: 1200 }, undefined, scope);
    };

    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      { fraction: 0.2, node: { type: 'pane', id: 'ghost-left', panelKind: 'ghost:left' } },
      { fraction: 0.4, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
      { fraction: 0.4, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ];
    currentLayout = layout;
    registerPanelKind({
      kind: 'ghost:left',
      collapseMemory: 'global',
      Component: () => (
        <div data-panel-drag-root="ghost:left">
          <WidthProbe kind="ghost:left" />
        </div>
      ),
    });

    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });

    writeRightTabsPreferredWidth('partner', 360);
    writeRightTabsPreferredWidth('group', 520);

    try {
      const rendered = render(renderScoped('group', true, 1252));
      const root = screen.getByTestId('layout-root-content');
      root.getBoundingClientRect = () => ({ width: bounds.width }) as DOMRect;
      const flushFrames = () => {
        act(() => {
          frames.splice(0).forEach((callback) => callback(0));
        });
      };

      await act(async () => {
        rendered.rerender(renderScoped('group', false, 1252));
      });
      flushFrames();
      expect(bounds.width).toBe(1252);

      await act(async () => {
        rendered.rerender(renderScoped('group', true, 1252));
      });
      flushFrames();
      expect(bounds.width).toBe(1252);

      await act(async () => {
        rendered.rerender(renderScoped('partner', false, 1252));
      });
      flushFrames();
      expect(bounds.width).toBe(1252);
      expect(screen.getByTestId('w-ghost:left').textContent).toBe(
        'clamp(120px, 250.4px, calc(100cqw - 400px))',
      );

      bounds = { ...bounds, width: 1452 };
      window.innerWidth = 1452;
      controller.recordUserResize(native);
      mockPaneWidth('ghost:left', 250.4);
      mockPaneWidth('chat-main', 639.6);
      mockPaneWidth('right-tabs', 560);
      act(() => nativeResized());
      flushFrames();

      expect(screen.getByTestId('w-ghost:left').textContent).toBe(
        'clamp(120px, 250.4px, calc(100cqw - 400px))',
      );

      await act(async () => {
        rendered.rerender(renderScoped('group', false, 1452));
      });
      expect(screen.getByTestId('w-ghost:left').textContent).toBe(
        'clamp(120px, 250.4px, calc(100cqw - 400px))',
      );

      await act(async () => {
        rendered.rerender(renderScoped('group', true, 1452));
      });
      flushFrames();
      expect(bounds.width).toBe(1452);

      await act(async () => {
        rendered.rerender(renderScoped('group', false, 1452));
      });
      flushFrames();
      expect(bounds.width).toBe(1452);
      expect(setCalls).toHaveLength(0);
      expect((currentLayout.content as SplitNode).children[0].fraction).toBe(0.2);
      expect(screen.getByTestId('w-ghost:left').textContent).toBe(
        'clamp(120px, 250.4px, calc(100cqw - 400px))',
      );
      expect(setBounds).not.toHaveBeenCalled();
    } finally {
      raf.mockRestore();
      window.innerWidth = viewport;
    }
  });

  it('原生窗口缩放通知后尚未执行下一帧就切换场景或收起，仍把实测宽度写入原场景桶而不丢弃或串台', async () => {
    let nativeResized: () => void = () => undefined;
    window.electronAPI.onSidebarWindowUserResize = (callback) => {
      nativeResized = callback;
      return () => undefined;
    };
    window.electronAPI.windowSidebarExpansion = vi.fn(async () => 0);

    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancelRaf = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    writeRightTabsPreferredWidth('group', 540);
    writeRightTabsPreferredWidth('partner', 360);

    try {
      const rendered = render(renderScoped('group', true, 1200));
      const root = screen.getByTestId('layout-root-content');
      mockElementWidth(root, 1200);

      await act(async () => {
        rendered.rerender(renderScoped('group', false, 1200));
      });

      mockElementWidth(root, 1400);
      mockPaneWidth('chat-main', 659);
      mockPaneWidth('right-tabs', 740);
      act(() => nativeResized());

      mockPaneWidth('chat-main', 1039);
      mockPaneWidth('right-tabs', 360);
      await act(async () => {
        rendered.rerender(renderScoped('partner', false, 1400));
      });

      expect(readRightTabsPreferredWidth('group')).toBe(740);
      expect(readRightTabsPreferredWidth('partner')).toBe(360);
      expect(cancelRaf).toHaveBeenCalled();

      act(() => {
        frames.splice(0).forEach((callback) => callback(0));
      });
      expect(readRightTabsPreferredWidth('group')).toBe(740);
      expect(readRightTabsPreferredWidth('partner')).toBe(360);

      mockPaneWidth('chat-main', 939);
      mockPaneWidth('right-tabs', 460);
      act(() => nativeResized());

      await act(async () => {
        rendered.rerender(renderScoped('partner', true, 1400));
      });
      expect(readRightTabsPreferredWidth('partner')).toBe(460);
    } finally {
      raf.mockRestore();
      cancelRaf.mockRestore();
    }
  });
});

describe('布局分割线拖动在失焦或按钮已松开时收尾', () => {
  it('根级横向分割线拖到一半窗口失焦就收尾，后续无按键移动不再改布局也不提交', () => {
    const { container } = renderLayoutRoot();
    const grab = container.querySelector('.layout-divider-v > div');
    expect(grab).not.toBeNull();
    fireEvent.pointerDown(grab!, { button: 0, pointerId: 1, clientX: 1000 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 950, buttons: 1 });
    expect(document.body.classList.contains('resizing-pane')).toBe(true);
    expect(document.documentElement.style.cursor).toBe('col-resize');

    fireEvent(window, new Event('blur'));

    expect(document.body.classList.contains('resizing-pane')).toBe(false);
    expect(document.body.style.userSelect).toBe('');
    expect(document.documentElement.style.cursor).toBe('');
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 700, buttons: 0 });
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 700 });
    expect(setCalls).toHaveLength(0);
  });

  it('根级横向分割线在页面切到后台时收尾', () => {
    const { container } = renderLayoutRoot();
    const grab = container.querySelector('.layout-divider-v > div');
    expect(grab).not.toBeNull();
    fireEvent.pointerDown(grab!, { button: 0, pointerId: 1, clientX: 1000 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 950, buttons: 1 });
    expect(document.body.classList.contains('resizing-pane')).toBe(true);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    try {
      fireEvent(document, new Event('visibilitychange'));
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    }

    expect(document.body.classList.contains('resizing-pane')).toBe(false);
    expect(document.documentElement.style.cursor).toBe('');
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 950 });
    expect(setCalls).toHaveLength(0);
  });

  it('根级横向分割线收到按钮已松开的移动时按取消收尾，不提交布局', () => {
    const { container } = renderLayoutRoot();
    const grab = container.querySelector('.layout-divider-v > div');
    expect(grab).not.toBeNull();
    fireEvent.pointerDown(grab!, { button: 0, pointerId: 1, clientX: 1000 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 950, buttons: 1 });
    expect(document.body.classList.contains('resizing-pane')).toBe(true);

    fireEvent.pointerMove(document, { pointerId: 1, clientX: 700, buttons: 0 });

    expect(document.body.classList.contains('resizing-pane')).toBe(false);
    expect(document.documentElement.style.cursor).toBe('');
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 700 });
    expect(setCalls).toHaveLength(0);
  });

  function renderColumnSplit() {
    const layout = createDefaultLayout();
    (layout.content as SplitNode).children = [
      {
        fraction: 0.5,
        node: {
          type: 'split',
          id: 'chat-col',
          direction: 'column',
          children: [
            { fraction: 0.6, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
            { fraction: 0.4, node: { type: 'pane', id: 'ghost-bottom', panelKind: 'ghost:bottom' } },
          ],
        },
      },
      { fraction: 0.5, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
    ];
    currentLayout = layout;
    registerPanelKind({
      kind: 'ghost:bottom',
      collapseMemory: 'global',
      Component: () => (
        <div data-panel-drag-root="ghost:bottom">
          <WidthProbe kind="ghost:bottom" />
        </div>
      ),
    });
    const rendered = renderLayoutRoot(1200);
    const colEl = rendered.container.querySelector('[data-layout-node-id="chat-col"]') as HTMLElement | null;
    expect(colEl).not.toBeNull();
    colEl!.getBoundingClientRect = () => ({ width: 840, height: 800 }) as DOMRect;
    const grab = rendered.container.querySelector('.layout-divider-h > div');
    expect(grab).not.toBeNull();
    return { rendered, grab: grab! };
  }

  it('纵向分割线拖到一半窗口失焦就收尾，后续无按键移动不再改布局也不提交', () => {
    const { grab } = renderColumnSplit();
    fireEvent.pointerDown(grab, { button: 0, pointerId: 1, clientY: 480 });
    fireEvent.pointerMove(document, { pointerId: 1, clientY: 520, buttons: 1 });
    expect(document.body.classList.contains('resizing-pane')).toBe(true);
    expect(document.documentElement.style.cursor).toBe('row-resize');

    fireEvent(window, new Event('blur'));

    expect(document.body.classList.contains('resizing-pane')).toBe(false);
    expect(document.body.style.userSelect).toBe('');
    expect(document.documentElement.style.cursor).toBe('');
    fireEvent.pointerMove(document, { pointerId: 1, clientY: 600, buttons: 0 });
    fireEvent.pointerUp(document, { pointerId: 1, clientY: 600 });
    expect(setCalls).toHaveLength(0);
  });

  it('纵向分割线收到按钮已松开的移动时按取消收尾，不提交布局', () => {
    const { grab } = renderColumnSplit();
    fireEvent.pointerDown(grab, { button: 0, pointerId: 1, clientY: 480 });
    fireEvent.pointerMove(document, { pointerId: 1, clientY: 520, buttons: 1 });
    expect(document.body.classList.contains('resizing-pane')).toBe(true);

    fireEvent.pointerMove(document, { pointerId: 1, clientY: 600, buttons: 0 });

    expect(document.body.classList.contains('resizing-pane')).toBe(false);
    expect(document.documentElement.style.cursor).toBe('');
    fireEvent.pointerUp(document, { pointerId: 1, clientY: 600 });
    expect(setCalls).toHaveLength(0);
  });
});
