// @vitest-environment jsdom
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import type { RenderOptions } from '@testing-library/react';
import { act, cleanup, fireEvent, render as testingRender, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Sortable, { type SortableEvent } from 'sortablejs';
import type { ComponentProps } from 'react';

const render = (ui: ReactElement, options?: RenderOptions) =>
  testingRender(ui, { wrapper: MemoryRouter, ...options });

const installedGhostsMock = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => installedGhostsMock.list,
  readInstalledGhostsSnapshot: () => installedGhostsMock.list,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/features/bots/botStore', () => ({ useBotProfiles: () => [] }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { subscribe: () => () => {}, findById: () => null } }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ useRemoteProjectSessions: () => [] }));
vi.mock('../lib/openSideChatTab', () => ({ canOpenSideChat: () => false, openSideChatTab: vi.fn() }));

import { TabStrip } from '../TabBar';
import {
  applyBrowserAutomationFeedback,
  resetBrowserAutomationFeedback,
} from '../lib/browserAutomationFeedback';
import { requestRevealSessionTab } from '../globalTabs';
import { TabGroupHostProvider } from '../tabGroupHost';
import { unregisterTabKind } from '../registry';
import { _resetStore, getBucket, importTabSnapshot, removeTabLocally } from '../store';
import { useTabCreationMenu } from '../lib/useTabCreationMenu';
import type { TabState } from '../types';

function StripWithMenu(props: Omit<ComponentProps<typeof TabStrip>, 'creationMenu'>) {
  const menu = useTabCreationMenu({ sessionId: 'task-1', subagentsAvailable: false, onSelect: vi.fn() });
  return <TabStrip {...props} creationMenu={menu} />;
}

const TABS: TabState[] = [
  { id: 'tab-file', kind: 'file-browser', state: null },
  { id: 'tab-web', kind: 'web-browser', state: null },
  { id: 'tab-orca', kind: 'orca-workers', state: null },
];
const LABEL_FILE = 'rightSidebar.tabs.kinds.fileBrowser';
const LABEL_WEB = 'rightSidebar.tabs.kinds.browser';
const LABEL_ORCA = 'rightSidebar.tabs.kinds.collaboration';

function pillFor(labelKey: string): HTMLElement {
  const pill = screen.getByText(labelKey).closest('.group');
  if (!pill) throw new Error(`未找到 label=${labelKey} 对应的 tab pill`);
  return pill as HTMLElement;
}

function fireAux(el: HTMLElement, button: number): void {
  fireEvent(el, new MouseEvent('auxclick', { button, bubbles: true, cancelable: true }));
}

function renderStrip(overrides?: {
  onClose?: () => void;
  onActivate?: () => void;
  onReorder?: (orderedIds: string[]) => void;
}) {
  const onClose = vi.fn(overrides?.onClose);
  const onActivate = vi.fn(overrides?.onActivate);
  const onReorder = vi.fn(overrides?.onReorder);
  render(
    <StripWithMenu
      tabs={TABS}
      activeTabId={null}
      onActivate={onActivate}
      onClose={onClose}
      onReorder={onReorder}
    />,
  );
  return { onClose, onActivate, onReorder };
}

describe('TabStrip Cindy Make menu visibility', () => {
  it('keeps Cindy Make out of the add menu', () => {
    renderStrip();
    const addButton = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
    vi.spyOn(addButton.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      x: 20,
      y: 20,
      top: 20,
      right: 44,
      bottom: 44,
      left: 20,
      width: 24,
      height: 24,
      toJSON: () => ({}),
    });
    fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
    expect(screen.queryByText('settings.cindyMake.title')).toBeNull();
  });
});

describe('TabStrip add menu · plugins group', () => {
  it('lists panel plugins and pins the chosen one as a global tab', async () => {
    const { __resetGlobalTabsForTest, getGlobalTabs } = await import('../globalTabs');
    __resetGlobalTabsForTest();
    window.localStorage.clear();
    installedGhostsMock.list = [
      { manifest: { id: 'xd-mivo', name: 'XD Mivo', panel: { html: 'panel.html', title: 'Mivo 资产库' } }, enabled: true },
      { manifest: { id: 'tool-only', name: 'Tool Only' }, enabled: true },
    ];
    renderStrip();
    const addButton = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
    vi.spyOn(addButton.parentElement as HTMLElement, 'getBoundingClientRect').mockReturnValue({
      x: 20, y: 20, top: 20, right: 44, bottom: 44, left: 20, width: 24, height: 24, toJSON: () => ({}),
    });
    fireEvent.pointerDown(addButton, { button: 0, ctrlKey: false });
    expect(screen.getByText('rightSidebar.tabs.menu.pluginsLabel')).toBeTruthy();
    expect(screen.queryByText('Tool Only')).toBeNull();
    fireEvent.click(screen.getByText('Mivo 资产库'));
    expect(getGlobalTabs().map((tab) => (tab.state as { instanceId: string }).instanceId)).toEqual(['xd-mivo']);
    installedGhostsMock.list = [];
    __resetGlobalTabsForTest();
    window.localStorage.clear();
  });
});

describe('TabStrip context menu · move to group', () => {
  it('lists the other three groups and reports the chosen target', () => {
    const onMoveTab = vi.fn();
    render(
      <TabStrip
        tabs={TABS}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
        groupId="right"
        onMoveTab={onMoveTab}
      />,
    );
    fireEvent.contextMenu(pillFor(LABEL_WEB));
    expect(screen.queryByTestId('right-sidebar-tab-move-right')).toBeNull();
    expect(screen.getByTestId('right-sidebar-tab-move-top')).toBeTruthy();
    expect(screen.getByTestId('right-sidebar-tab-move-bottom')).toBeTruthy();
    fireEvent.click(screen.getByTestId('right-sidebar-tab-move-left'));
    expect(onMoveTab).toHaveBeenCalledWith('tab-web', 'left');
  });

  it('offers no move items when the host does not support moving (popped-out window)', () => {
    renderStrip();
    fireEvent.contextMenu(pillFor(LABEL_FILE));
    expect(screen.getByText('rightSidebar.tabs.contextMenu.close')).toBeTruthy();
    expect(screen.queryByTestId('right-sidebar-tab-move-left')).toBeNull();
  });
});

describe('TabStrip context menu · popped-out windows', () => {
  it('offers existing popped-out windows as move targets and merge-back inside a window', () => {
    const onDetachTab = vi.fn();
    const onMergeBackTab = vi.fn();
    render(
      <TabStrip
        tabs={TABS}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
        onDetachTab={onDetachTab}
        popoutWindows={[{ windowId: 'w7', label: <span>Docs</span> }]}
        onMergeBackTab={onMergeBackTab}
      />,
    );
    fireEvent.contextMenu(pillFor(LABEL_FILE));
    fireEvent.click(screen.getByTestId('right-sidebar-tab-move-window-w7'));
    expect(onDetachTab).toHaveBeenCalledWith('tab-file', 'w7');
    fireEvent.contextMenu(pillFor(LABEL_ORCA));
    fireEvent.click(screen.getByTestId('right-sidebar-tab-merge-back'));
    expect(onMergeBackTab).toHaveBeenCalledWith('tab-orca');
  });
});

afterEach(() => cleanup());

describe('TabStrip scrolling and pinning', () => {
  it('uses the wheel and arrows only when the tab row overflows', () => {
    renderStrip();
    const row = pillFor(LABEL_FILE).closest<HTMLElement>('.overflow-x-auto')!;
    const left = 'rightSidebar.tabs.scrollLeft';
    const right = 'rightSidebar.tabs.scrollRight';
    expect(screen.queryByLabelText(left)).toBeNull();
    expect(fireEvent.wheel(row, { deltaY: 40 })).toBe(true);
    Object.defineProperties(row, {
      clientWidth: { configurable: true, value: 200 },
      scrollWidth: { value: 500 },
    });
    row.scrollBy = vi.fn();
    fireEvent.scroll(row);
    expect(screen.getByLabelText(left).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByLabelText(right));
    expect(row.scrollBy).toHaveBeenCalledWith(expect.objectContaining({ left: 160 }));
    expect(fireEvent.wheel(row, { deltaY: 40 })).toBe(false);
    expect(row.scrollLeft).toBe(40);
    fireEvent.click(screen.getByLabelText(left));
    expect(row.scrollBy).toHaveBeenCalledWith(expect.objectContaining({ left: -160 }));
    expect(fireEvent.wheel(row, { deltaX: 30, deltaY: 1 })).toBe(true);
    expect(fireEvent.wheel(row, { deltaY: 15, ctrlKey: true })).toBe(true);
    expect(row.scrollLeft).toBe(40);
    row.scrollLeft = 300;
    fireEvent.scroll(row);
    expect(screen.getByLabelText(right).hasAttribute('disabled')).toBe(true);
    row.scrollLeft = 0;
    Object.defineProperty(row, 'clientWidth', { value: 500 });
    fireEvent.scroll(row);
    expect(screen.queryByLabelText(right)).toBeNull();
  });

  it('keeps a pinned tab outside the sortable row and restores it only for its task', () => {
    const onClose = vi.fn();
    const strip = (sessionId: string) => (
      <TabStrip
        sessionId={sessionId}
        tabs={TABS}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={onClose}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
      />
    );
    const view = render(strip('task-a'));
    fireEvent.contextMenu(pillFor(LABEL_WEB));
    fireEvent.click(screen.getByText('rightSidebar.tabs.pin'));
    expect(screen.getByTestId('right-sidebar-fixed-tabs').contains(pillFor(LABEL_WEB))).toBe(true);
    expect(pillFor(LABEL_WEB).closest('[data-sortable-id]')).toBeNull();
    fireAux(pillFor(LABEL_WEB), 1);
    expect(onClose).not.toHaveBeenCalled();
    view.rerender(strip('task-b'));
    expect(screen.queryByTestId('right-sidebar-fixed-tabs')).toBeNull();
    view.rerender(strip('task-a'));
    fireEvent.contextMenu(pillFor(LABEL_WEB));
    const close = screen.getByText('rightSidebar.tabs.contextMenu.close').closest('[role="menuitem"]')!;
    expect(close.hasAttribute('data-disabled')).toBe(true);
    fireEvent.click(screen.getByText('rightSidebar.tabs.unpin'));
    expect(screen.queryByTestId('right-sidebar-fixed-tabs')).toBeNull();
    fireAux(pillFor(LABEL_WEB), 1);
    expect(onClose).toHaveBeenCalledWith('tab-web');
  });
});

describe('TabStrip 本机项目 PDF', () => {
  beforeAll(async () => {
    await import('../plugins/file-browser');
  });
  afterAll(() => unregisterTabKind('file-browser'));
  afterEach(() => _resetStore());

  const host = {
    sessionId: 's', workdir: '/project', isMac: false, sidebarCollapsed: false, hasRailChromeActions: false,
  };
  const pdfTab = (id: string, selectedFilePath: string): TabState => ({
    id, kind: 'file-browser', state: { selectedFilePath },
  });
  const pdfStrip = (tabs: TabState[], activeTabId: string | null, remoteHostId: string | null = null) => (
    <TabGroupHostProvider value={{ ...host, remoteHostId }}>
      <TabStrip
        sessionId={host.sessionId}
        tabs={tabs}
        activeTabId={activeTabId}
        onActivate={vi.fn()}
        onClose={(id) => removeTabLocally(host.sessionId, id)}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
      />
    </TabGroupHostProvider>
  );

  it('同名 PDF 显示各自目录，关闭另一签后去掉目录，根目录文件始终无后缀', () => {
    const east = pdfTab('east', '东段/A.pdf');
    const setTabs = (tabs: TabState[]) => {
      importTabSnapshot({ sessionId: host.sessionId, tabs, activeTabId: null, persistable: false });
    };
    const strip = () => {
      const { tabs, activeTabId } = getBucket(host.sessionId);
      return pdfStrip(tabs, activeTabId);
    };
    setTabs([east, pdfTab('west', '西段/A.pdf')]);
    const view = render(strip());
    expect(screen.getAllByText('A.pdf')).toHaveLength(2);
    expect(pillFor('东段').dataset.tabPill).toBe('east');
    expect(pillFor('西段').dataset.tabPill).toBe('west');

    fireAux(pillFor('西段'), 1);
    view.rerender(strip());
    expect(pillFor('A.pdf').dataset.tabPill).toBe('east');
    expect(screen.queryByText('东段')).toBeNull();
    expect(screen.queryByText('西段')).toBeNull();

    setTabs([east, pdfTab('root', 'A.pdf')]);
    view.rerender(strip());
    expect(pillFor('东段').dataset.tabPill).toBe('east');
    const rootTitle = screen.getByRole('button', { name: 'A.pdf' });
    expect(rootTitle.closest<HTMLElement>('[data-tab-pill]')?.dataset.tabPill).toBe('root');
    expect(screen.queryByTitle('A.pdf')).toBeNull();
  });

  function trackResizes() {
    const resize = new Map<Element, () => void>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private readonly notify: () => void) {}
      observe(element: Element) { resize.set(element, this.notify); }
      unobserve(element: Element) { resize.delete(element); }
      disconnect() {
        for (const [element, notify] of resize) if (notify === this.notify) resize.delete(element);
      }
    });
    return resize;
  }

  it('目录展开时即使栏宽和当前签不变也重新定位，手动滚动不回拉', () => {
    const resize = trackResizes();
    const strip = (path: string, activeTabId: string | null) => {
      const tabs = [pdfTab('east', '东段/A.pdf'), pdfTab('west', path)];
      importTabSnapshot({ sessionId: host.sessionId, tabs, activeTabId, persistable: false });
      return pdfStrip(tabs, activeTabId);
    };
    try {
      const view = render(strip('西段/B.pdf', null));
      const container = screen.getByTestId('right-sidebar-tab-strip').querySelector<HTMLElement>('.overflow-x-auto')!;
      const list = container.lastElementChild!;
      const scrollTo = vi.fn();
      let contentWidth = 400;
      Object.defineProperties(container, {
        clientWidth: { value: 300 },
        scrollWidth: { get: () => contentWidth },
        scrollTo: { value: scrollTo },
      });
      vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 30));
      const bounds = vi.spyOn(pillFor('B.pdf'), 'getBoundingClientRect');
      bounds.mockReturnValue(new DOMRect(160, 0, 120, 30));
      act(() => resize.get(container)!());
      view.rerender(strip('西段/B.pdf', 'west'));
      expect(scrollTo).not.toHaveBeenCalled();

      view.rerender(strip('西段/A.pdf', 'west'));
      expect(pillFor('西段').dataset.tabPill).toBe('west');
      contentWidth = 480;
      bounds.mockReturnValue(new DOMRect(200, 0, 160, 30));
      act(() => resize.get(list)?.());
      expect(scrollTo).toHaveBeenCalledWith({ left: 76, behavior: 'instant' });
      fireEvent.scroll(container);
      act(() => resize.get(list)?.());
      expect(scrollTo).toHaveBeenCalledTimes(1);
      view.unmount();
      expect(resize.has(list)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('缩窄或再次打开时显示当前标签，不干扰手动滚动、其他任务或远程文件', () => {
    const resize = trackResizes();
    const strip = (active: string | null, path = 'A.pdf', remoteHostId: string | null = null) =>
      pdfStrip([pdfTab('a', path)], active, remoteHostId);
    try {
      const view = render(strip(null));
      const container = screen.getByTestId('right-sidebar-tab-strip').querySelector<HTMLElement>('.overflow-x-auto')!;
      const pill = pillFor('A.pdf');
      let width = 500;
      const scrollTo = vi.fn();
      Object.defineProperties(container, {
        clientWidth: { get: () => width },
        scrollWidth: { value: 480 },
        scrollTo: { value: scrollTo },
      });
      vi.spyOn(container, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, width, 30));
      vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue(new DOMRect(320, 0, 140, 30));
      const measure = (next: number) => act(() => {
        width = next;
        resize.get(container)!();
      });
      measure(500);
      view.rerender(strip('a'));
      measure(320);
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ left: 156 }));
      scrollTo.mockClear();
      fireEvent.scroll(container);
      measure(320);
      measure(330);
      requestRevealSessionTab('other', 'a');
      requestRevealSessionTab('s', 'other');
      expect(scrollTo).not.toHaveBeenCalled();
      requestRevealSessionTab('s', 'a');
      expect(scrollTo).toHaveBeenCalledTimes(1);
      scrollTo.mockClear();
      view.rerender(strip('a', 'A.pdf', 'remote'));
      measure(310);
      view.rerender(strip('a', 'A.txt'));
      measure(300);
      view.rerender(strip(null));
      measure(290);
      expect(scrollTo).not.toHaveBeenCalled();
      view.unmount();
      expect(resize.has(container)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('TabStrip 中键关闭 tab', () => {
  it('renders the collaboration tab fallback label when the plugin is not registered', () => {
    renderStrip();
    expect(screen.getByText(LABEL_ORCA)).toBeTruthy();
  });

  it('中键(button === 1)关闭被点击的 tab,并传入正确的 tab id', () => {
    const { onClose, onActivate } = renderStrip();
    fireAux(pillFor(LABEL_FILE), 1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('tab-file');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('中键关闭第二个 tab 时传入的是它自己的 id(而非首个)', () => {
    const { onClose } = renderStrip();
    fireAux(pillFor(LABEL_WEB), 1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('tab-web');
  });

  it('右键(button === 2)不关闭 tab —— 右键仍归右键菜单', () => {
    const { onClose } = renderStrip();
    fireAux(pillFor(LABEL_FILE), 2);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('TabStrip 拖拽重排', () => {
  it('activates a group topic after slight pointer movement but not after a drag', () => {
    vi.useFakeTimers();
    try {
      const onActivate = vi.fn();
      const topic = { id: 'topic', kind: 'group-thread', state: null } as const;
      render(
        <StripWithMenu
          tabs={[...TABS, topic]}
          activeTabId={null}
          onActivate={onActivate}
          onClose={vi.fn()}
          onReorder={vi.fn()}
        />,
      );
      const button = screen.getByRole('button', { name: 'bots.groupChat.server.topic' });
      const sortable = Sortable.get(button.closest('[data-sortable-id]')!.parentElement!);
      const pointer = (type: string, clientX: number, buttons: number) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, buttons });
        Object.defineProperty(event, 'pointerType', { value: 'mouse' });
        fireEvent(button, event);
      };
      const gesture = (movement: number) => {
        pointer('pointerdown', 100, 1);
        pointer('pointermove', 100 + movement, 1);
        act(() => vi.advanceTimersByTime(1));
        const dragging = Sortable.active === sortable;
        pointer('pointerup', 100 + movement, 0);
        fireEvent.click(button);
        return dragging;
      };

      expect(gesture(5)).toBe(false);
      expect(onActivate).toHaveBeenCalledExactlyOnceWith('topic');
      expect(gesture(12)).toBe(true);
      expect(onActivate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drop 后按新顺序上报全部 tab id,并让 React 保持 DOM 唯一写入者', () => {
    const { onReorder } = renderStrip();
    const firstRow = document.querySelector<HTMLElement>('[data-sortable-id="tab-file"]');
    const list = firstRow?.parentElement;
    if (!firstRow || !list) throw new Error('sortable tab list not found');

    const sortable = Sortable.get(list);
    const onEnd = sortable?.option('onEnd') as ((evt: SortableEvent) => void) | undefined;
    if (!onEnd) throw new Error('Sortable onEnd handler not found');

    list.appendChild(firstRow);
    act(() => {
      onEnd({ item: firstRow, from: list, oldIndex: 0, newIndex: 2 } as SortableEvent);
    });

    expect(onReorder).toHaveBeenCalledWith(['tab-web', 'tab-orca', 'tab-file']);
    expect(Array.from(list.children).map((row) => row.getAttribute('data-sortable-id'))).toEqual([
      'tab-file',
      'tab-web',
      'tab-orca',
    ]);
  });

  it('关闭按钮不作为拖拽起点', () => {
    renderStrip();
    const close = screen.getAllByRole('button', {
      name: 'rightSidebar.tabs.tabCloseAria',
    })[0];
    expect(close?.hasAttribute('data-no-drag')).toBe(true);
  });
});

describe('TabStrip 未知 kind 前向兼容(2026-07-09 React #130 事故回归)', () => {
  const UNKNOWN_TAB = {
    id: 'tab-future',
    kind: 'kind-from-future-version',
    state: null,
  } as unknown as TabState;
  const LABEL_UNKNOWN = 'rightSidebar.tabs.kinds.unknown';

  it('未知 kind 的 tab 正常渲染为「未知标签页」pill,不抛 React #130', () => {
    render(
      <TabStrip
        tabs={[...TABS, UNKNOWN_TAB]}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
      />,
    );
    expect(screen.getByText(LABEL_FILE)).toBeTruthy();
    expect(screen.getByText(LABEL_UNKNOWN)).toBeTruthy();
  });

  it('未知 kind 的 tab 可以被关闭(用户能自行清掉新版本留下的 tab)', () => {
    const onClose = vi.fn();
    render(
      <TabStrip
        tabs={[UNKNOWN_TAB]}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={onClose}
        onReorder={vi.fn()}
        creationMenu={{ items: [], select: vi.fn() }}
      />,
    );
    fireAux(pillFor(LABEL_UNKNOWN), 1);
    expect(onClose).toHaveBeenCalledWith('tab-future');
  });
});

describe('TabStrip browser agent-controlling inner glow', () => {
  afterEach(() => {
    resetBrowserAutomationFeedback();
  });

  it('highlights only controlled web-browser tab pills and clears when control ends', () => {
    renderStrip();
    const webPill = pillFor(LABEL_WEB);
    const filePill = pillFor(LABEL_FILE);

    expect(webPill.getAttribute('data-agent-controlling')).toBeNull();
    expect(webPill.className).not.toContain('rsb-browser-tab-pill-controlling');

    act(() => {
      applyBrowserAutomationFeedback({ kind: 'control-state', tabId: 'tab-web', active: true });
      applyBrowserAutomationFeedback({ kind: 'control-state', tabId: 'tab-file', active: true });
    });

    expect(webPill.getAttribute('data-agent-controlling')).toBe('true');
    expect(webPill.className).toContain('rsb-browser-tab-pill-controlling');
    expect(filePill.getAttribute('data-agent-controlling')).toBeNull();
    expect(filePill.className).not.toContain('rsb-browser-tab-pill-controlling');

    act(() => {
      applyBrowserAutomationFeedback({ kind: 'control-state', tabId: 'tab-web', active: false });
    });

    expect(webPill.getAttribute('data-agent-controlling')).toBeNull();
    expect(webPill.className).not.toContain('rsb-browser-tab-pill-controlling');
  });
});
