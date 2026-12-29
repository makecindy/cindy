// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createDefaultLayout,
  ensureTabGroupPane,
  swapRootSplitChildrenByKind,
  tabGroupPanelKind,
  type Layout,
  type TabGroupId,
} from '../../../shared/layoutTree';
import {
  BuiltinPanelBridgeProvider,
  type BuiltinPanelBridge,
} from '../../panels/BuiltinPanelBridge';
import { __resetBuiltinPanelsForTest } from '../../panels/builtinPanels';
import { __resetPanelRegistryForTest, registerPanelKind } from '../../panels/registry';
import { LayoutRoot } from '../LayoutRoot';
import { usePanelMaximize } from '../panelMaximize';
import { usePaneAtWindowLeft, usePaneAtWindowTop, usePaneFill } from '../panePlacement';

const ghostPanelSyncMock = vi.hoisted(() => ({ version: 0 }));

vi.mock('../../cindy-brain/ghostPanels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../cindy-brain/ghostPanels')>();
  return {
    ...actual,
    useGhostPanelsSync: () => ghostPanelSyncMock.version,
  };
});

let currentLayout: Layout;
let changedListeners: Array<(payload: { layout: Layout }) => void>;
const setLayoutMock = vi.fn<(layout: Layout) => Promise<void>>(async (next) => {
  currentLayout = next;
});

function stubElectronLayoutApi(): void {
  changedListeners = [];
  setLayoutMock.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    layout: {
      getStateSync: () => ({ layout: currentLayout }),
      onChanged: (cb: (payload: { layout: Layout }) => void) => {
        changedListeners.push(cb);
        return () => {
          changedListeners = changedListeners.filter((l) => l !== cb);
        };
      },
      set: setLayoutMock,
    },
  };
}

interface ProbeCounts {
  mounts: Record<string, number>;
  unmounts: Record<string, number>;
}

function createCounts(): ProbeCounts {
  return { mounts: {}, unmounts: {} };
}

function StatefulPaneProbe({
  name,
  counts,
  withEditor = false,
}: {
  name: string;
  counts: ProbeCounts;
  withEditor?: boolean;
}) {
  const [draft, setDraft] = useState('initial');
  const atWindowLeft = usePaneAtWindowLeft();
  const atWindowTop = usePaneAtWindowTop();

  useEffect(() => {
    counts.mounts[name] = (counts.mounts[name] ?? 0) + 1;
    return () => {
      counts.unmounts[name] = (counts.unmounts[name] ?? 0) + 1;
    };
  }, [counts, name]);

  return (
    <div
      data-testid={`pane-${name}`}
      data-window-left={String(atWindowLeft)}
      data-window-top={String(atWindowTop)}
      className={
        name === 'chat'
          ? 'relative flex flex-1 flex-col overflow-hidden'
          : 'relative flex shrink flex-col min-w-0 max-w-full overflow-hidden'
      }
    >
      {withEditor && (
        <textarea
          aria-label={`${name}-editor`}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
      )}
    </div>
  );
}

function registerMaximizableTabGroup(
  groupId: Exclude<TabGroupId, 'right'>,
  counts: ProbeCounts,
): void {
  const kind = tabGroupPanelKind(groupId);
  registerPanelKind({
    kind,
    Component: function MaximizableGroupProbe() {
      const maximize = usePanelMaximize();
      const fill = usePaneFill();
      const atWindowLeft = usePaneAtWindowLeft();
      const atWindowTop = usePaneAtWindowTop();
      const isMaximized = maximize?.maximizedKind === kind;

      useEffect(() => {
        counts.mounts[groupId] = (counts.mounts[groupId] ?? 0) + 1;
        return () => {
          counts.unmounts[groupId] = (counts.unmounts[groupId] ?? 0) + 1;
        };
      }, []);

      return (
        <section
          data-testid={`group-${groupId}`}
          data-maximized={String(isMaximized)}
          data-fill={String(fill)}
          data-window-left={String(atWindowLeft)}
          data-window-top={String(atWindowTop)}
          className={
            fill || isMaximized
              ? 'relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden'
              : 'relative flex h-full min-h-0 min-w-0 shrink flex-col overflow-hidden'
          }
        >
          <button
            type="button"
            data-testid={`toggle-max-${groupId}`}
            onClick={() => maximize?.toggle(kind)}
          >
            {isMaximized ? 'restore' : 'maximize'}
          </button>
        </section>
      );
    },
    collapseMemory: 'none',
  });
}

function renderWithProbes(
  counts: ProbeCounts,
  rightTabsCollapsed = false,
  rightTabsMaximized = false,
) {
  const bridge: BuiltinPanelBridge = {
    sessionList: <div data-testid="p-sessions" />,
    chatMain: <StatefulPaneProbe name="chat" counts={counts} withEditor />,
    rightTabs: <StatefulPaneProbe name="right" counts={counts} withEditor />,
  };
  const renderTree = (collapsed: boolean, maximized: boolean) => (
    <BuiltinPanelBridgeProvider value={bridge}>
      <LayoutRoot rightTabsCollapsed={collapsed} rightTabsMaximized={maximized} />
    </BuiltinPanelBridgeProvider>
  );
  const rendered = render(renderTree(rightTabsCollapsed, rightTabsMaximized));
  return {
    ...rendered,
    rerenderCollapsed: (collapsed: boolean) => rendered.rerender(renderTree(collapsed, rightTabsMaximized)),
    rerenderState: (collapsed: boolean, maximized: boolean) =>
      rendered.rerender(renderTree(collapsed, maximized)),
  };
}

beforeEach(() => {
  ghostPanelSyncMock.version = 0;
  currentLayout = createDefaultLayout();
  stubElectronLayoutApi();
});

afterEach(() => {
  cleanup();
  document.body.classList.remove('resizing-pane');
  __resetPanelRegistryForTest();
  __resetBuiltinPanelsForTest();
});

describe('LayoutRoot · 最大化停靠标签组时保留其他面板实例与未保存编辑状态', () => {
  it.each(['top', 'bottom'] as const)(
    '右侧栏最大化时收起含 %s 标签组的整个聊天列，还原后保留布局与编辑状态',
    (groupId) => {
      const counts = createCounts();
      registerMaximizableTabGroup(groupId, counts);
      const group = {
        fraction: 0.35,
        node: { type: 'pane' as const, id: `tab-group-${groupId}`, panelKind: tabGroupPanelKind(groupId) },
      };
      const chat = {
        fraction: 0.65,
        node: { type: 'pane' as const, id: 'chat', panelKind: 'chat-main', minWidth: 400 },
      };
      currentLayout = {
        ...createDefaultLayout(),
        content: {
          type: 'split',
          id: 'root',
          direction: 'row',
          children: [
            {
              fraction: 0.7,
              node: {
                type: 'split',
                id: 'chat-column',
                direction: 'column',
                children: groupId === 'top' ? [group, chat] : [chat, group],
              },
            },
            { fraction: 0.3, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
          ],
        },
      };

      const { rerenderState } = renderWithProbes(counts);
      const chatPane = screen.getByTestId('pane-chat');
      const groupPane = screen.getByTestId(`group-${groupId}`);
      const editor = screen.getByLabelText<HTMLTextAreaElement>('right-editor');
      const chatColumn = chatPane.closest('[data-layout-root-child-id="chat-column"]')!;
      const rightColumn = editor.closest('[data-layout-root-child-id="right"]')!;
      const chatCell = chatPane.closest<HTMLElement>('[data-layout-node-id="chat"]')!;
      expect(chatCell.style.flexBasis).toBe('65%');
      fireEvent.change(editor, { target: { value: 'unsaved edit' } });

      rerenderState(false, true);

      expect(chatColumn.getAttribute('aria-hidden')).toBe('true');
      expect(chatColumn.hasAttribute('inert')).toBe(true);
      expect(chatColumn.classList.contains('w-0')).toBe(true);
      expect(rightColumn.classList.contains('flex-1')).toBe(true);
      expect(rightColumn.hasAttribute('inert')).toBe(false);

      rerenderState(false, false);

      expect(chatColumn.hasAttribute('inert')).toBe(false);
      expect(chatColumn.hasAttribute('aria-hidden')).toBe(false);
      expect(chatCell.style.flexBasis).toBe('65%');
      expect(rightColumn.className).toBe('contents');
      expect(screen.getByTestId('pane-chat')).toBe(chatPane);
      expect(screen.getByTestId(`group-${groupId}`)).toBe(groupPane);
      expect(screen.getByLabelText('right-editor')).toBe(editor);
      expect(editor.value).toBe('unsaved edit');
      expect(counts.unmounts).toEqual({});
    },
  );

  it.each([
    { bottom: false, swapped: false },
    { bottom: false, swapped: true },
    { bottom: true, swapped: false },
    { bottom: true, swapped: true },
  ])('横向根布局中右栏最大化独占内容区，恢复时保留草稿与布局（底栏 $bottom，换边 $swapped）', ({ bottom, swapped }) => {
    const counts = createCounts();
    if (bottom) {
      registerMaximizableTabGroup('bottom', counts);
      currentLayout = ensureTabGroupPane(currentLayout, 'bottom').layout;
    }
    if (swapped) {
      currentLayout = swapRootSplitChildrenByKind(currentLayout, 'chat-main', 'right-tabs').layout;
    }
    const { rerenderState } = renderWithProbes(counts);
    const root = screen.getByTestId('layout-root-content');
    const chat = screen.getByTestId('pane-chat').closest<HTMLElement>('[data-layout-root-child-id]')!;
    const right = screen.getByTestId('pane-right').closest<HTMLElement>('[data-layout-root-child-id]')!;
    const draft = screen.getByLabelText<HTMLTextAreaElement>('chat-editor');
    const editor = screen.getByLabelText<HTMLTextAreaElement>('right-editor');
    const initialClass = chat.className;
    const chatBasis = () => chat.querySelector<HTMLElement>('[data-layout-node-id="chat"]')?.style.flexBasis;
    const initialBasis = chatBasis();
    if (bottom) expect(initialBasis).toMatch(/%$/);
    expect(root.firstElementChild).toBe(swapped ? right : chat);
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(bottom ? 2 : 1);
    fireEvent.change(draft, { target: { value: 'unsent' } });
    fireEvent.change(editor, { target: { value: 'unsaved' } });

    rerenderState(false, true);

    expect(root.querySelector(':scope > [data-testid="layout-divider"]')).toBeNull();
    expect(chat.getAttribute('aria-hidden')).toBe('true');
    expect(chat.hasAttribute('inert')).toBe(true);
    expect(chat.classList.contains('w-0')).toBe(true);
    expect(right.classList.contains('flex-1')).toBe(true);
    expect(right.hasAttribute('inert')).toBe(false);
    expect(screen.getByTestId('pane-right').getAttribute('data-window-left')).toBe('true');
    if (bottom) expect(chat.contains(screen.getByTestId('group-bottom'))).toBe(true);

    rerenderState(false, false);

    expect(chat.hasAttribute('inert')).toBe(false);
    expect(chat.hasAttribute('aria-hidden')).toBe(false);
    expect(chat.className).toBe(initialClass);
    expect(chatBasis()).toBe(initialBasis);
    expect(right.className).toBe('contents');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(bottom ? 2 : 1);
    expect(screen.getByLabelText('chat-editor')).toBe(draft);
    expect(screen.getByLabelText('right-editor')).toBe(editor);
    expect(draft.value).toBe('unsent');
    expect(editor.value).toBe('unsaved');
    expect(counts.unmounts).toEqual({});
    expect(setLayoutMock).not.toHaveBeenCalled();
  });

  it('右栏收起时忽略残留的最大化请求，已最大化的停靠组优先于右栏', () => {
    const counts = createCounts();
    registerMaximizableTabGroup('left', counts);
    currentLayout = ensureTabGroupPane(currentLayout, 'left').layout;
    const { rerenderState } = renderWithProbes(counts, true, true);
    const chat = screen.getByTestId('pane-chat');
    const left = screen.getByTestId('group-left');
    const right = screen.getByTestId('pane-right');
    expect(chat.closest('[inert]')).toBeNull();
    expect(left.closest('[inert]')).toBeNull();

    fireEvent.click(screen.getByTestId('toggle-max-left'));
    rerenderState(false, true);
    expect(left.closest('[inert]')).toBeNull();
    expect(right.closest('[inert]')).not.toBeNull();
    fireEvent.click(screen.getByTestId('toggle-max-left'));
    expect(left.closest('[inert]')).not.toBeNull();
    expect(right.closest('[inert]')).toBeNull();
    expect(counts.unmounts).toEqual({});
  });

  it('最大化并还原左侧标签组时，右侧栏与聊天面板零卸载且保留未保存编辑，收起态带 aria-hidden 与 inert', () => {
    const counts = createCounts();
    registerMaximizableTabGroup('left', counts);
    currentLayout = {
      ...createDefaultLayout(),
      content: {
        type: 'split',
        id: 'root',
        direction: 'row',
        children: [
          { fraction: 0.25, node: { type: 'pane', id: 'tab-group-left', panelKind: 'tab-group:left' } },
          { fraction: 0.45, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
          { fraction: 0.3, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
        ],
      },
    };

    renderWithProbes(counts);
    const chatEl = screen.getByTestId('pane-chat');
    const rightEl = screen.getByTestId('pane-right');
    const editor = screen.getByLabelText<HTMLTextAreaElement>('right-editor');
    fireEvent.change(editor, { target: { value: 'unsaved-left-edit' } });
    expect(editor.value).toBe('unsaved-left-edit');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);

    act(() => {
      fireEvent.click(screen.getByTestId('toggle-max-left'));
    });

    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
    expect(counts.mounts.left).toBe(1);
    expect(counts.unmounts.left ?? 0).toBe(0);
    expect(screen.getByTestId('pane-chat')).toBe(chatEl);
    expect(screen.getByTestId('pane-right')).toBe(rightEl);
    expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe('unsaved-left-edit');

    expect(screen.queryAllByTestId('layout-divider')).toHaveLength(0);
    const leftWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="tab-group-left"]')!;
    const chatWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="chat"]')!;
    const rightWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="right"]')!;
    expect(leftWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(leftWrapper.hasAttribute('inert')).toBe(false);
    expect(leftWrapper.className).toContain('flex-1');
    for (const hidden of [chatWrapper, rightWrapper]) {
      expect(hidden.getAttribute('aria-hidden')).toBe('true');
      expect(hidden.hasAttribute('inert')).toBe(true);
      expect(hidden.className).toContain('w-0');
      expect(hidden.className).toContain('flex-none');
      expect(hidden.className).toContain('overflow-hidden');
    }

    act(() => {
      fireEvent.click(screen.getByTestId('toggle-max-left'));
    });

    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
    expect(counts.mounts.left).toBe(1);
    expect(counts.unmounts.left ?? 0).toBe(0);
    expect(screen.getByTestId('pane-chat')).toBe(chatEl);
    expect(screen.getByTestId('pane-right')).toBe(rightEl);
    expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe('unsaved-left-edit');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);
    for (const restored of [leftWrapper, chatWrapper, rightWrapper]) {
      expect(restored.getAttribute('aria-hidden')).toBeNull();
      expect(restored.hasAttribute('inert')).toBe(false);
      expect(restored.className).toBe('contents');
    }
  });

  it.each(['top', 'bottom'] as const)(
    '最大化并还原 %s 标签组时，右侧栏与聊天面板零卸载且保留未保存编辑，收起面板带 aria-hidden 与 inert',
    (groupId) => {
      const counts = createCounts();
      registerMaximizableTabGroup(groupId, counts);
      const groupNode = {
        fraction: 0.35,
        node: {
          type: 'pane' as const,
          id: `tab-group-${groupId}`,
          panelKind: tabGroupPanelKind(groupId),
        },
      };
      const chatNode = {
        fraction: 0.65,
        node: { type: 'pane' as const, id: 'chat', panelKind: 'chat-main', minWidth: 400 },
      };
      currentLayout = {
        ...createDefaultLayout(),
        content: {
          type: 'split',
          id: 'root',
          direction: 'row',
          children: [
            {
              fraction: 0.7,
              node: {
                type: 'split',
                id: 'chat-column',
                direction: 'column',
                children: groupId === 'top' ? [groupNode, chatNode] : [chatNode, groupNode],
              },
            },
            { fraction: 0.3, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
          ],
        },
      };

      renderWithProbes(counts);
      const chatEl = screen.getByTestId('pane-chat');
      const rightEl = screen.getByTestId('pane-right');
      const editor = screen.getByLabelText<HTMLTextAreaElement>('right-editor');
      fireEvent.change(editor, { target: { value: `unsaved-${groupId}-edit` } });
      expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);

      act(() => {
        fireEvent.click(screen.getByTestId(`toggle-max-${groupId}`));
      });

      expect(counts.mounts.chat).toBe(1);
      expect(counts.unmounts.chat ?? 0).toBe(0);
      expect(counts.mounts.right).toBe(1);
      expect(counts.unmounts.right ?? 0).toBe(0);
      expect(counts.mounts[groupId]).toBe(1);
      expect(counts.unmounts[groupId] ?? 0).toBe(0);
      expect(screen.getByTestId('pane-chat')).toBe(chatEl);
      expect(screen.getByTestId('pane-right')).toBe(rightEl);
      expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
        `unsaved-${groupId}-edit`,
      );

      expect(screen.queryAllByTestId('layout-divider')).toHaveLength(0);
      const columnWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="chat-column"]')!;
      const rightWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="right"]')!;
      const chatCell = document.querySelector<HTMLElement>('[data-layout-node-id="chat"]')!;
      const groupCell = document.querySelector<HTMLElement>(`[data-layout-node-id="tab-group-${groupId}"]`)!;
      expect(columnWrapper.getAttribute('aria-hidden')).toBeNull();
      expect(columnWrapper.hasAttribute('inert')).toBe(false);
      expect(columnWrapper.className).toContain('flex-1');
      expect(rightWrapper.getAttribute('aria-hidden')).toBe('true');
      expect(rightWrapper.hasAttribute('inert')).toBe(true);
      expect(rightWrapper.className).toContain('w-0');
      expect(rightWrapper.className).toContain('flex-none');
      expect(rightWrapper.className).toContain('overflow-hidden');
      expect(chatCell.getAttribute('aria-hidden')).toBe('true');
      expect(chatCell.hasAttribute('inert')).toBe(true);
      expect(chatCell.style.height).toBe('0px');
      expect(groupCell.getAttribute('aria-hidden')).toBeNull();
      expect(groupCell.hasAttribute('inert')).toBe(false);
      expect(groupCell.className).toContain('flex-1');
      expect(screen.getByTestId(`group-${groupId}`).getAttribute('data-window-top')).toBe('true');
      expect(screen.getByTestId(`group-${groupId}`).getAttribute('data-window-left')).toBe('true');

      act(() => {
        fireEvent.click(screen.getByTestId(`toggle-max-${groupId}`));
      });

      expect(counts.mounts.chat).toBe(1);
      expect(counts.unmounts.chat ?? 0).toBe(0);
      expect(counts.mounts.right).toBe(1);
      expect(counts.unmounts.right ?? 0).toBe(0);
      expect(counts.mounts[groupId]).toBe(1);
      expect(counts.unmounts[groupId] ?? 0).toBe(0);
      expect(screen.getByTestId('pane-chat')).toBe(chatEl);
      expect(screen.getByTestId('pane-right')).toBe(rightEl);
      expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
        `unsaved-${groupId}-edit`,
      );
      expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);
      expect(rightWrapper.getAttribute('aria-hidden')).toBeNull();
      expect(rightWrapper.hasAttribute('inert')).toBe(false);
      expect(rightWrapper.className).toBe('contents');
      expect(chatCell.getAttribute('aria-hidden')).toBeNull();
      expect(chatCell.hasAttribute('inert')).toBe(false);
      expect(chatCell.style.height).toBe('');
      expect(chatCell.style.flexBasis).toBe('65%');
    },
  );

  it('同时存在左侧与下方标签组时，最大化左侧标签组不卸载聊天列和右侧栏，还原后恢复正常布局', () => {
    const counts = createCounts();
    registerMaximizableTabGroup('left', counts);
    registerMaximizableTabGroup('bottom', counts);
    currentLayout = {
      ...createDefaultLayout(),
      content: {
        type: 'split',
        id: 'root',
        direction: 'row',
        children: [
          { fraction: 0.2, node: { type: 'pane', id: 'tab-group-left', panelKind: 'tab-group:left' } },
          {
            fraction: 0.5,
            node: {
              type: 'split',
              id: 'chat-column',
              direction: 'column',
              children: [
                { fraction: 0.65, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
                { fraction: 0.35, node: { type: 'pane', id: 'tab-group-bottom', panelKind: 'tab-group:bottom' } },
              ],
            },
          },
          { fraction: 0.3, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
        ],
      },
    };

    renderWithProbes(counts);
    const editor = screen.getByLabelText<HTMLTextAreaElement>('right-editor');
    fireEvent.change(editor, { target: { value: 'unsaved-multi-group' } });

    act(() => {
      fireEvent.click(screen.getByTestId('toggle-max-left'));
    });

    const columnWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="chat-column"]')!;
    const rightWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="right"]')!;
    expect(columnWrapper.getAttribute('aria-hidden')).toBe('true');
    expect(columnWrapper.hasAttribute('inert')).toBe(true);
    expect(columnWrapper.className).toContain('w-0');
    expect(rightWrapper.getAttribute('aria-hidden')).toBe('true');
    expect(rightWrapper.hasAttribute('inert')).toBe(true);
    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.bottom).toBe(1);
    expect(counts.unmounts.bottom ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);

    act(() => {
      fireEvent.click(screen.getByTestId('toggle-max-left'));
    });

    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.bottom).toBe(1);
    expect(counts.unmounts.bottom ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
    expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe('unsaved-multi-group');
    expect(columnWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(columnWrapper.hasAttribute('inert')).toBe(false);
    expect(columnWrapper.className).toContain('flex-1');
    expect(rightWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(rightWrapper.hasAttribute('inert')).toBe(false);
  });

  it('根 split 为 column 方向时，非最大化态按比例分配有界高度并传递 fillPane，最大化与还原按列轴收起且不卸载其他面板', () => {
    const counts = createCounts();
    registerMaximizableTabGroup('bottom', counts);
    currentLayout = {
      ...createDefaultLayout(),
      content: {
        type: 'split',
        id: 'root',
        direction: 'column',
        children: [
          { fraction: 0.45, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
          { fraction: 0.3, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
          { fraction: 0.25, node: { type: 'pane', id: 'tab-group-bottom', panelKind: 'tab-group:bottom' } },
        ],
      },
    };

    renderWithProbes(counts);
    const rootContent = screen.getByTestId('layout-root-content');
    expect(rootContent.className).toContain('flex-col');
    const chatEl = screen.getByTestId('pane-chat');
    const rightEl = screen.getByTestId('pane-right');
    const bottomSection = screen.getByTestId('group-bottom');
    const chatWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="chat"]')!;
    const rightWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="right"]')!;
    const bottomWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="tab-group-bottom"]')!;
    expect(chatWrapper.className).not.toBe('contents');
    expect(rightWrapper.className).not.toBe('contents');
    expect(bottomWrapper.className).not.toBe('contents');
    expect(chatWrapper.style.flexBasis).toBe('45%');
    expect(rightWrapper.style.flexBasis).toBe('30%');
    expect(bottomWrapper.style.flexBasis).toBe('25%');
    for (const cell of [chatWrapper, rightWrapper, bottomWrapper]) {
      expect(cell.className).toContain('w-full');
      expect(cell.className).toContain('min-h-0');
      expect(cell.className).toContain('overflow-hidden');
    }
    expect(bottomSection.getAttribute('data-fill')).toBe('true');
    expect(bottomSection.className).toContain('flex-1');
    expect(bottomSection.className).toContain('w-full');
    expect(chatEl.getAttribute('data-window-top')).toBe('true');
    expect(bottomSection.getAttribute('data-window-top')).toBe('false');
    expect(bottomSection.getAttribute('data-window-left')).toBe('true');
    const editor = screen.getByLabelText<HTMLTextAreaElement>('right-editor');
    fireEvent.change(editor, { target: { value: 'unsaved-column-root-edit' } });
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);

    act(() => {
      fireEvent.click(screen.getByTestId('toggle-max-bottom'));
    });

    expect(rootContent.className).toContain('flex-col');
    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
    expect(counts.mounts.bottom).toBe(1);
    expect(counts.unmounts.bottom ?? 0).toBe(0);
    expect(screen.getByTestId('pane-chat')).toBe(chatEl);
    expect(screen.getByTestId('pane-right')).toBe(rightEl);
    expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
      'unsaved-column-root-edit',
    );
    expect(screen.queryAllByTestId('layout-divider')).toHaveLength(0);

    expect(bottomWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(bottomWrapper.hasAttribute('inert')).toBe(false);
    expect(bottomWrapper.className).toContain('flex-1');
    expect(bottomWrapper.className).toContain('w-full');
    expect(bottomWrapper.style.flexBasis).toBe('');
    expect(screen.getByTestId('group-bottom').getAttribute('data-window-top')).toBe('true');
    expect(screen.getByTestId('group-bottom').getAttribute('data-window-left')).toBe('true');
    for (const hidden of [chatWrapper, rightWrapper]) {
      expect(hidden.getAttribute('aria-hidden')).toBe('true');
      expect(hidden.hasAttribute('inert')).toBe(true);
      expect(hidden.className).toContain('h-0');
      expect(hidden.className).toContain('flex-none');
      expect(hidden.className).toContain('overflow-hidden');
      expect(hidden.style.flexBasis).toBe('');
    }

    act(() => {
      fireEvent.click(screen.getByTestId('toggle-max-bottom'));
    });

    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
    expect(counts.mounts.bottom).toBe(1);
    expect(counts.unmounts.bottom ?? 0).toBe(0);
    expect(screen.getByTestId('pane-chat')).toBe(chatEl);
    expect(screen.getByTestId('pane-right')).toBe(rightEl);
    expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
      'unsaved-column-root-edit',
    );
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);
    expect(screen.getByTestId('pane-chat').getAttribute('data-window-top')).toBe('true');
    expect(screen.getByTestId('group-bottom').getAttribute('data-window-top')).toBe('false');
    expect(screen.getByTestId('group-bottom').getAttribute('data-fill')).toBe('true');
    expect(screen.getByTestId('group-bottom').className).toContain('flex-1');
    expect(chatWrapper.style.flexBasis).toBe('45%');
    expect(rightWrapper.style.flexBasis).toBe('30%');
    expect(bottomWrapper.style.flexBasis).toBe('25%');
    for (const restored of [chatWrapper, rightWrapper, bottomWrapper]) {
      expect(restored.getAttribute('aria-hidden')).toBeNull();
      expect(restored.hasAttribute('inert')).toBe(false);
      expect(restored.className).not.toBe('contents');
      expect(restored.className).toContain('w-full');
      expect(restored.className).toContain('min-h-0');
      expect(restored.className).toContain('overflow-hidden');
    }
  });

  it('根 split 为 column 方向时，收起右侧栏按列轴归还高度给聊天区，展开后恢复且零卸载', () => {
    const counts = createCounts();
    currentLayout = {
      ...createDefaultLayout(),
      content: {
        type: 'split',
        id: 'root',
        direction: 'column',
        children: [
          { fraction: 0.5, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
          { fraction: 0.5, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
        ],
      },
    };

    const { rerenderCollapsed } = renderWithProbes(counts, false);
    const chatEl = screen.getByTestId('pane-chat');
    const rightEl = screen.getByTestId('pane-right');
    const chatWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="chat"]')!;
    const rightWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="right"]')!;
    fireEvent.change(screen.getByLabelText<HTMLTextAreaElement>('right-editor'), {
      target: { value: 'unsaved-column-collapse' },
    });
    expect(chatWrapper.style.flexBasis).toBe('50%');
    expect(rightWrapper.style.flexBasis).toBe('50%');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(1);

    rerenderCollapsed(true);

    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
    expect(screen.getByTestId('pane-chat')).toBe(chatEl);
    expect(screen.getByTestId('pane-right')).toBe(rightEl);
    expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
      'unsaved-column-collapse',
    );
    expect(rightWrapper.getAttribute('aria-hidden')).toBe('true');
    expect(rightWrapper.hasAttribute('inert')).toBe(true);
    expect(rightWrapper.className).toContain('h-0');
    expect(rightWrapper.className).toContain('flex-none');
    expect(rightWrapper.className).toContain('overflow-hidden');
    expect(rightWrapper.style.flexBasis).toBe('');
    expect(chatWrapper.className).toContain('flex-1');
    expect(chatWrapper.style.flexBasis).toBe('');
    expect(screen.queryAllByTestId('layout-divider')).toHaveLength(0);

    rerenderCollapsed(false);

    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
    expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
      'unsaved-column-collapse',
    );
    expect(rightWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(rightWrapper.hasAttribute('inert')).toBe(false);
    expect(chatWrapper.style.flexBasis).toBe('50%');
    expect(rightWrapper.style.flexBasis).toBe('50%');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(1);
  });

  it('根 split 为 column 方向且含多面板时，收起顶部右侧栏按剩余份额重分配高度并将顶边交给聊天区', () => {
    const counts = createCounts();
    registerMaximizableTabGroup('bottom', counts);
    currentLayout = {
      ...createDefaultLayout(),
      content: {
        type: 'split',
        id: 'root',
        direction: 'column',
        children: [
          { fraction: 0.3, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
          { fraction: 0.45, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
          { fraction: 0.25, node: { type: 'pane', id: 'tab-group-bottom', panelKind: 'tab-group:bottom' } },
        ],
      },
    };

    const { rerenderCollapsed } = renderWithProbes(counts, false);
    const rightWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="right"]')!;
    const chatWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="chat"]')!;
    const bottomWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="tab-group-bottom"]')!;
    expect(screen.getByTestId('pane-right').getAttribute('data-window-top')).toBe('true');
    expect(screen.getByTestId('pane-chat').getAttribute('data-window-top')).toBe('false');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);

    rerenderCollapsed(true);

    expect(rightWrapper.getAttribute('aria-hidden')).toBe('true');
    expect(rightWrapper.hasAttribute('inert')).toBe(true);
    expect(rightWrapper.className).toContain('h-0');
    expect(rightWrapper.style.flexBasis).toBe('');
    expect(parseFloat(chatWrapper.style.flexBasis)).toBeCloseTo((0.45 / 0.7) * 100, 4);
    expect(parseFloat(bottomWrapper.style.flexBasis)).toBeCloseTo((0.25 / 0.7) * 100, 4);
    expect(screen.getByTestId('pane-chat').getAttribute('data-window-top')).toBe('true');
    expect(screen.getByTestId('group-bottom').getAttribute('data-window-top')).toBe('false');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(1);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);

    rerenderCollapsed(false);

    expect(rightWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(rightWrapper.hasAttribute('inert')).toBe(false);
    expect(rightWrapper.style.flexBasis).toBe('30%');
    expect(chatWrapper.style.flexBasis).toBe('45%');
    expect(bottomWrapper.style.flexBasis).toBe('25%');
    expect(screen.getByTestId('pane-right').getAttribute('data-window-top')).toBe('true');
    expect(screen.getByTestId('pane-chat').getAttribute('data-window-top')).toBe('false');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
  });

  it('根 split 为 column 方向时，右侧栏自身最大化占满整列并按列轴收起聊天区，还原后恢复比例且零卸载', () => {
    const counts = createCounts();
    currentLayout = {
      ...createDefaultLayout(),
      content: {
        type: 'split',
        id: 'root',
        direction: 'column',
        children: [
          { fraction: 0.5, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
          { fraction: 0.5, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
        ],
      },
    };

    const { rerenderState } = renderWithProbes(counts, false, false);
    const chatEl = screen.getByTestId('pane-chat');
    const rightEl = screen.getByTestId('pane-right');
    const chatWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="chat"]')!;
    const rightWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="right"]')!;
    fireEvent.change(screen.getByLabelText<HTMLTextAreaElement>('right-editor'), {
      target: { value: 'unsaved-right-max-column' },
    });
    expect(chatWrapper.style.flexBasis).toBe('50%');
    expect(rightWrapper.style.flexBasis).toBe('50%');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(1);

    rerenderState(false, true);

    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
    expect(screen.getByTestId('pane-chat')).toBe(chatEl);
    expect(screen.getByTestId('pane-right')).toBe(rightEl);
    expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
      'unsaved-right-max-column',
    );
    expect(rightWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(rightWrapper.hasAttribute('inert')).toBe(false);
    expect(rightWrapper.className).toContain('flex-1');
    expect(rightWrapper.className).toContain('w-full');
    expect(rightWrapper.style.flexBasis).toBe('');
    expect(screen.getByTestId('pane-right').getAttribute('data-window-top')).toBe('true');
    expect(screen.getByTestId('pane-right').getAttribute('data-window-left')).toBe('true');
    expect(chatWrapper.getAttribute('aria-hidden')).toBe('true');
    expect(chatWrapper.hasAttribute('inert')).toBe(true);
    expect(chatWrapper.className).toContain('h-0');
    expect(chatWrapper.className).toContain('flex-none');
    expect(chatWrapper.className).toContain('overflow-hidden');
    expect(chatWrapper.style.flexBasis).toBe('');
    expect(screen.queryAllByTestId('layout-divider')).toHaveLength(0);

    rerenderState(false, false);

    expect(counts.mounts.chat).toBe(1);
    expect(counts.unmounts.chat ?? 0).toBe(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
    expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
      'unsaved-right-max-column',
    );
    expect(chatWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(chatWrapper.hasAttribute('inert')).toBe(false);
    expect(chatWrapper.style.flexBasis).toBe('50%');
    expect(rightWrapper.style.flexBasis).toBe('50%');
    expect(screen.getByTestId('pane-chat').getAttribute('data-window-top')).toBe('true');
    expect(screen.getByTestId('pane-right').getAttribute('data-window-top')).toBe('false');
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(1);
  });

  it.each(['column', 'row'] as const)(
    '嵌套 %s split 中的 right-tabs 收起时按主轴折叠并归还空间，展开后恢复且零卸载',
    (nestedDirection) => {
      const counts = createCounts();
      registerMaximizableTabGroup('bottom', counts);
      currentLayout = {
        ...createDefaultLayout(),
        content: {
          type: 'split',
          id: 'root',
          direction: 'row',
          children: [
            { fraction: 0.5, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
            {
              fraction: 0.5,
              node: {
                type: 'split',
                id: 'nested-right',
                direction: nestedDirection,
                children: [
                  { fraction: 0.6, node: { type: 'pane', id: 'tab-group-bottom', panelKind: 'tab-group:bottom' } },
                  { fraction: 0.4, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
                ],
              },
            },
          ],
        },
      };

      const { rerenderCollapsed } = renderWithProbes(counts, false);
      const rightEl = screen.getByTestId('pane-right');
      const bottomCell = document.querySelector<HTMLElement>('[data-layout-node-id="tab-group-bottom"]')!;
      const rightCell = document.querySelector<HTMLElement>('[data-layout-node-id="right"]')!;
      fireEvent.change(screen.getByLabelText<HTMLTextAreaElement>('right-editor'), {
        target: { value: `unsaved-nested-${nestedDirection}` },
      });
      expect(bottomCell.style.flexBasis).toBe('60%');
      expect(rightCell.style.flexBasis).toBe('40%');
      expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);

      rerenderCollapsed(true);

      expect(counts.mounts.right).toBe(1);
      expect(counts.unmounts.right ?? 0).toBe(0);
      expect(screen.getByTestId('pane-right')).toBe(rightEl);
      expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
        `unsaved-nested-${nestedDirection}`,
      );
      expect(rightCell.getAttribute('aria-hidden')).toBe('true');
      expect(rightCell.hasAttribute('inert')).toBe(true);
      expect(rightCell.className).toContain('flex-none');
      expect(rightCell.className).toContain('overflow-hidden');
      if (nestedDirection === 'column') {
        expect(rightCell.style.height).toBe('0px');
      } else {
        expect(rightCell.style.width).toBe('0px');
      }
      expect(bottomCell.className).toContain('flex-1');
      expect(bottomCell.style.flexBasis).toBe('');
      expect(screen.getAllByTestId('layout-divider')).toHaveLength(1);

      rerenderCollapsed(false);

      expect(counts.mounts.right).toBe(1);
      expect(counts.unmounts.right ?? 0).toBe(0);
      expect(screen.getByLabelText<HTMLTextAreaElement>('right-editor').value).toBe(
        `unsaved-nested-${nestedDirection}`,
      );
      expect(rightCell.getAttribute('aria-hidden')).toBeNull();
      expect(rightCell.hasAttribute('inert')).toBe(false);
      expect(bottomCell.style.flexBasis).toBe('60%');
      expect(rightCell.style.flexBasis).toBe('40%');
      expect(screen.getAllByTestId('layout-divider')).toHaveLength(2);
    },
  );

  it('row 根 split 下仅包含 right-tabs 的嵌套 split 收起时同步折叠外层容器并隐藏分割线', () => {
    const counts = createCounts();
    currentLayout = {
      ...createDefaultLayout(),
      content: {
        type: 'split',
        id: 'root',
        direction: 'row',
        children: [
          { fraction: 0.6, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
          {
            fraction: 0.4,
            node: {
              type: 'split',
              id: 'nested-only-right',
              direction: 'column',
              children: [{ fraction: 1, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } }],
            },
          },
        ],
      },
    };

    const { rerenderCollapsed } = renderWithProbes(counts, false);
    const outerWrapper = document.querySelector<HTMLElement>('[data-layout-root-child-id="nested-only-right"]')!;
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(1);

    rerenderCollapsed(true);

    expect(outerWrapper.getAttribute('aria-hidden')).toBe('true');
    expect(outerWrapper.hasAttribute('inert')).toBe(true);
    expect(outerWrapper.className).toContain('w-0');
    expect(outerWrapper.className).toContain('flex-none');
    expect(screen.queryAllByTestId('layout-divider')).toHaveLength(0);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);

    rerenderCollapsed(false);

    expect(outerWrapper.getAttribute('aria-hidden')).toBeNull();
    expect(outerWrapper.hasAttribute('inert')).toBe(false);
    expect(outerWrapper.classList.contains('w-0')).toBe(false);
    expect(screen.getAllByTestId('layout-divider')).toHaveLength(1);
    expect(counts.mounts.right).toBe(1);
    expect(counts.unmounts.right ?? 0).toBe(0);
  });

  it('嵌套 column split 收起右侧栏后拖动分割线，使用归一化份额避免留白并保留收起面板份额', () => {
    const counts = createCounts();
    registerMaximizableTabGroup('left', counts);
    registerMaximizableTabGroup('bottom', counts);
    currentLayout = {
      ...createDefaultLayout(),
      content: {
        type: 'split',
        id: 'root',
        direction: 'row',
        children: [
          { fraction: 0.25, node: { type: 'pane', id: 'tab-group-left', panelKind: 'tab-group:left' } },
          {
            fraction: 0.75,
            node: {
              type: 'split',
              id: 'chat-column',
              direction: 'column',
              children: [
                { fraction: 0.5, node: { type: 'pane', id: 'chat', panelKind: 'chat-main', minWidth: 400 } },
                { fraction: 0.3, node: { type: 'pane', id: 'tab-group-bottom', panelKind: 'tab-group:bottom' } },
                { fraction: 0.2, node: { type: 'pane', id: 'right', panelKind: 'right-tabs' } },
              ],
            },
          },
        ],
      },
    };

    const { container } = renderWithProbes(counts, true);
    const columnEl = document.querySelector<HTMLElement>('[data-layout-node-id="chat-column"]')!;
    columnEl.getBoundingClientRect = () =>
      ({
        width: 800,
        height: 800,
        top: 0,
        right: 800,
        bottom: 800,
        left: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    const chatCell = document.querySelector<HTMLElement>('[data-layout-node-id="chat"]')!;
    const bottomCell = document.querySelector<HTMLElement>('[data-layout-node-id="tab-group-bottom"]')!;
    const rightCell = document.querySelector<HTMLElement>('[data-layout-node-id="right"]')!;
    expect(parseFloat(chatCell.style.flexBasis)).toBeCloseTo(62.5, 4);
    expect(parseFloat(bottomCell.style.flexBasis)).toBeCloseTo(37.5, 4);
    expect(rightCell.style.height).toBe('0px');

    const grab = container.querySelector<HTMLElement>('.layout-divider-h > div')!;
    act(() => {
      fireEvent.pointerDown(grab, { button: 0, clientY: 500 });
      document.dispatchEvent(new MouseEvent('pointermove', { clientY: 501, buttons: 1 }));
    });

    expect(parseFloat(chatCell.style.flexBasis)).toBeCloseTo(62.625, 4);
    expect(parseFloat(bottomCell.style.flexBasis)).toBeCloseTo(37.375, 4);

    act(() => {
      document.dispatchEvent(new MouseEvent('pointerup', { clientY: 501, buttons: 0 }));
    });

    expect(setLayoutMock).toHaveBeenCalledTimes(1);
    const committed = setLayoutMock.mock.calls[0][0];
    if (committed.content.type !== 'split' || committed.content.children[1].node.type !== 'split') {
      throw new Error('expected nested split');
    }
    const afterDrag = committed.content.children[1].node.children;
    expect(afterDrag[0].fraction).toBeCloseTo(0.501, 5);
    expect(afterDrag[1].fraction).toBeCloseTo(0.299, 5);
    expect(afterDrag[2].fraction).toBeCloseTo(0.2, 5);

    act(() => {
      fireEvent.doubleClick(grab);
    });

    expect(setLayoutMock).toHaveBeenCalledTimes(2);
    const equalized = setLayoutMock.mock.calls[1][0];
    if (equalized.content.type !== 'split' || equalized.content.children[1].node.type !== 'split') {
      throw new Error('expected nested split');
    }
    const afterDblClick = equalized.content.children[1].node.children;
    expect(afterDblClick[0].fraction).toBeCloseTo(0.4, 5);
    expect(afterDblClick[1].fraction).toBeCloseTo(0.4, 5);
    expect(afterDblClick[2].fraction).toBeCloseTo(0.2, 5);
  });
});
