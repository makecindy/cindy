// @vitest-environment jsdom

import { sharedTaskHostPeer } from '@cindy/device-link';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createContext, useContext, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, values?: { name?: string; count?: number }) => values?.name ? `${key} ${values.name}` : values?.count !== undefined ? `${key} ${values.count}` : key }),
}));

const TooltipOpenContext = createContext<boolean | undefined>(undefined);

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: {
    Provider: ({ children }: { children: ReactNode }) => (
      <>
        <span data-testid="message-nav-tooltip-provider" hidden />
        {children}
      </>
    ),
    Root: ({ children, open }: { children: ReactNode; open?: boolean }) => (
      <TooltipOpenContext.Provider value={open}>{children}</TooltipOpenContext.Provider>
    ),
    Trigger: ({ children }: { children: ReactNode }) => <>{children}</>,
    Content: ({ children }: { children: ReactNode }) => {
      const open = useContext(TooltipOpenContext);
      return (
        <div role="tooltip" data-open={open === undefined ? undefined : String(open)}>
          {children}
        </div>
      );
    },
  },
}));

import { sessionsStore } from '@/lib/sessionsStore';
import * as sessionOrigin from '@/features/device-link/stickySessionOrigin';
import { _resetMessageNavRailOnlyOwnPreferenceForTests } from '@/hooks/useMessageNavRailOnlyOwnPreference';
import { MessageNavRail } from '../MessageNavRail';
import { deriveNavRailEntries, NAV_RAIL_ACTIVE_FUDGE_PX, type NavRailEntry } from '../messageNavRailModel';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function mockRect(el: HTMLElement, rect: Partial<DOMRect>) {
  el.getBoundingClientRect = () =>
    ({
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
      ...rect,
    }) as DOMRect;
}

function buildScrollContainer(
  containerWidth: number,
  anchors: Array<{ id: string; top: number }>,
): HTMLDivElement {
  const root = document.createElement('div');
  mockRect(root, { width: containerWidth, height: 700, top: 0, bottom: 700 });
  for (const a of anchors) {
    const el = document.createElement('div');
    el.setAttribute('data-message-client-id', a.id);
    mockRect(el, { top: a.top, bottom: a.top + 40 });
    root.appendChild(el);
  }
  document.body.appendChild(root);
  return root;
}

const ENTRIES: NavRailEntry[] = ['第一问', '第二问', '第三问', '第四问', '第五问'].map((preview, index) => ({
  id: `u${index + 1}`, preview, sender: {}, isOwn: true,
}));

const MIXED_ENTRIES = [...ENTRIES];
MIXED_ENTRIES[1] = {
  id: 'u2', preview: '其他任务提问', sender: { automationOrigin: { kind: 'session', senderSessionId: 'caller' } },
  isOwn: false,
};

describe('MessageNavRail', () => {
  beforeEach(() => {
    _resetMessageNavRailOnlyOwnPreferenceForTests();
    localStorage.removeItem('chat.messageNavRail.onlyOwn');
    document.body.innerHTML = '';
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    vi.stubGlobal('CSS', { escape: (s: string) => s });
  });

  it('宽容器 + ≥4 条提问:渲染全部刻度,当前项 = 最后一条越过阈值线的提问', async () => {
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 },
      { id: 'u2', top: NAV_RAIL_ACTIVE_FUDGE_PX - 10 },
      { id: 'u3', top: 400 },
      { id: 'u4', top: 600 },
      { id: 'u5', top: 900 },
    ]);
    render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getAllByRole('button')).toHaveLength(5);
    });
    const buttons = screen.getAllByRole('button');
    expect(buttons[1].getAttribute('aria-current')).toBe('true');
    expect(buttons[0].getAttribute('aria-current')).toBeNull();
    expect(buttons[2].getAttribute('aria-current')).toBeNull();
  });

  it('只有本人提问使用用户气泡底框，其他来源展示聊天的署名', async () => {
    const hostId = 'remote-receiver';
    const hostDevice = vi.spyOn(sessionOrigin, 'getStickySessionDeviceId').mockImplementation(
      (id) => id === hostId ? 'remote-device' : undefined,
    );
    const localTitle = vi.spyOn(sessionsStore, 'getTitleById').mockReturnValue('本机同 ID 的任务');
    const row = { role: 'user' as const, createdAt: '2026-11-24T10:30:00' };
    const entries = deriveNavRailEntries([
      { ...row, clientId: 'me', content: '我的问题', sourceDevice: { deviceId: 'phone', platform: 'mobile', name: 'iPhone' } },
      { ...row, clientId: 'worker', content: JSON.stringify({ orcaSource: 'worker', content: '进展' }),
        automationOrigin: { kind: 'session', senderSessionId: 'lead', senderSessionTitle: 'Lead 任务' } },
      { ...row, clientId: 'plugin', content: '插件来信', sourcePlugin: { pluginId: 'plugin' },
        sourceDevice: { deviceId: 'tablet', platform: 'mobile', name: 'iPad' } },
      { ...row, clientId: 'task', content: '其他任务', automationOrigin: { kind: 'session', senderSessionId: 'origin', senderSessionTitle: '远端任务标题' } },
      { ...row, clientId: 'timer', content: '定时任务', automationOrigin: { kind: 'scheduler' } },
      { ...row, clientId: 'im', content: '群消息', hookSource: {
        im: 'slack', origin: { sender: { name: 'Lee', isOwner: false } },
      } },
    ]);
    const root = buildScrollContainer(1000, []);
    const { container } = render(<MemoryRouter><MessageNavRail sessionId={hostId} resetKey="view-1" entries={entries} scrollRef={{ current: root }}
      contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>);
    await waitFor(() => expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(5));
    const ticks = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-message-nav-index]'));
    const labels = ['chat.messageNavRail.you', 'chat.userMessage.orcaFromWorker', 'chat.userMessage.pluginSent',
      'chat.userMessage.sessionSent', 'chat.threadContext.memberFromPlatform'];
    expect(entries.map((entry) => entry.id)).toEqual(['me', 'worker', 'plugin', 'task', 'im']);

    const checkCard = (index: number) => {
      fireEvent.mouseEnter(ticks[index]);
      const cards = screen.getAllByRole('tooltip').filter(card => !card.textContent?.includes('chat.messageNavRail.onlyMine'));
      expect(cards).toHaveLength(1);
      return cards[0];
    };
    const card0 = checkCard(0);
    expect(card0.textContent).toContain('iPhone');
    expect(card0.querySelector('time')?.dateTime).toBe(row.createdAt);
    expect(card0.textContent).toContain(labels[0]);
    expect(screen.getByText(entries[0].preview).closest('[class*="rounded"]')?.className).toContain('--msg-user-bg');

    const card1 = checkCard(1);
    expect(card1.textContent).toContain('Lead 任务');
    expect(card1.textContent).toContain(labels[1]);
    expect(screen.getByText(entries[1].preview).closest('[class*="rounded"]')).toBeNull();

    const card2 = checkCard(2);
    expect(card2.textContent).toContain('iPad');
    expect(card2.textContent).toContain(labels[2]);
    expect(screen.getByText(entries[2].preview).closest('[class*="rounded"]')).toBeNull();

    const card3 = checkCard(3);
    expect(card3.textContent).toContain('远端任务标题');
    expect(card3.textContent).toContain(labels[3]);
    expect(screen.getByText(entries[3].preview).closest('[class*="rounded"]')).toBeNull();

    const card4 = checkCard(4);
    expect(card4.textContent).toContain(labels[4]);
    expect(screen.getByText(entries[4].preview).closest('[class*="rounded"]')).toBeNull();

    localTitle.mockRestore();
    hostDevice.mockRestore();
  });

  it('混合任务过滤跨任务和单一来源保留，重启后恢复；关闭会删除存储', async () => {
    const onJump = vi.fn();
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 }, { id: 'u2', top: 20 }, { id: 'u3', top: 300 },
      { id: 'u4', top: 500 }, { id: 'u5', top: 700 },
    ]);
    const renderRail = (entries: NavRailEntry[], resetKey: string) => (
      <MemoryRouter><MessageNavRail entries={entries} resetKey={resetKey} scrollRef={{ current: root }}
        contentMaxWidth={880} bottomOffset={200} onJump={onJump} /></MemoryRouter>
    );
    const { rerender, container, unmount } = render(renderRail(MIXED_ENTRIES, 'one'));
    const toggle = await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' });
    const ticks = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-message-nav-index]'));
    const slots = () => ticks().map(t => [t.dataset.messageNavIndex, t.style.height]);
    const before = slots();
    fireEvent.mouseEnter(toggle);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(slots()).toEqual(before);
    expect(ticks()[1].tabIndex).toBe(-1);
    expect(ticks()[0].getAttribute('aria-current')).toBe('true');
    fireEvent.click(ticks()[1]);
    expect(onJump).toHaveBeenLastCalledWith('u1');
    rerender(renderRail([...MIXED_ENTRIES], 'one'));
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    rerender(renderRail(MIXED_ENTRIES, 'two'));
    rerender(renderRail(ENTRIES, 'two'));
    expect(screen.queryByRole('button', { name: 'chat.messageNavRail.showAll' })).toBeNull();
    expect(ticks()).toHaveLength(5);
    rerender(renderRail(MIXED_ENTRIES, 'two'));
    expect(screen.getByRole('button', { name: 'chat.messageNavRail.showAll' }).getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem('chat.messageNavRail.onlyOwn')).toBe('true');

    unmount();
    _resetMessageNavRailOnlyOwnPreferenceForTests();
    const restarted = render(<MemoryRouter><MessageNavRail entries={MIXED_ENTRIES} resetKey="restart"
      scrollRef={{ current: root }} contentMaxWidth={880} bottomOffset={200} onJump={onJump} /></MemoryRouter>);
    const restartedToggle = await screen.findByRole('button', { name: 'chat.messageNavRail.showAll' });
    expect(restartedToggle.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(restartedToggle);
    expect(localStorage.getItem('chat.messageNavRail.onlyOwn')).toBeNull();
    restarted.unmount();
  });

  it('筛选开着时开关空闲常显，关闭后未悬停隐藏；存储报错时仍能切换', async () => {
    const root = buildScrollContainer(1000, []);
    render(<MemoryRouter><MessageNavRail entries={MIXED_ENTRIES}
      scrollRef={{ current: root }} contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>);
    const toggle = await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' });
    expect(toggle.className).toContain('opacity-0');
    fireEvent.click(toggle);
    fireEvent.mouseLeave(toggle.parentElement!.parentElement!);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.className).toContain('opacity-100');
    fireEvent.click(toggle);
    fireEvent.mouseLeave(toggle.parentElement!.parentElement!);
    expect(toggle.className).toContain('opacity-0');

    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    fireEvent.mouseEnter(toggle.parentElement!.parentElement!);
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    setItem.mockRestore();
    removeItem.mockRestore();
  });

  it('收到其他窗口的 storage 事件后同步筛选选择', async () => {
    const root = buildScrollContainer(1000, []);
    render(<MemoryRouter><MessageNavRail entries={MIXED_ENTRIES}
      scrollRef={{ current: root }} contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>);
    const toggle = await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' });
    act(() => {
      localStorage.setItem('chat.messageNavRail.onlyOwn', 'true');
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'chat.messageNavRail.onlyOwn',
        newValue: 'true',
      }));
    });
    expect((await screen.findByRole('button', { name: 'chat.messageNavRail.showAll' })).getAttribute('aria-pressed')).toBe('true');
    expect(toggle.isConnected).toBe(true);
  });

  it('旧的 storage 事件不会覆盖本窗口较新的选择', async () => {
    localStorage.setItem('chat.messageNavRail.onlyOwn', 'true');
    const root = buildScrollContainer(1000, []);
    render(<MemoryRouter><MessageNavRail entries={MIXED_ENTRIES}
      scrollRef={{ current: root }} contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>);
    const toggle = await screen.findByRole('button', { name: 'chat.messageNavRail.showAll' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    localStorage.setItem('chat.messageNavRail.onlyOwn', 'false');
    localStorage.setItem('chat.messageNavRail.onlyOwn', 'true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem('chat.messageNavRail.onlyOwn')).toBeNull();

    act(() => {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'chat.messageNavRail.onlyOwn',
        newValue: 'true',
      }));
    });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(localStorage.getItem('chat.messageNavRail.onlyOwn')).toBeNull();
  });

  it('没有导航条监听期间会从存储补读变化；存储不可用时仍保留内存选择', async () => {
    const root = buildScrollContainer(1000, []);
    const renderRail = () => <MemoryRouter><MessageNavRail entries={MIXED_ENTRIES}
      scrollRef={{ current: root }} contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>;
    const first = render(renderRail());
    const firstToggle = await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' });
    fireEvent.click(firstToggle);
    expect(firstToggle.getAttribute('aria-pressed')).toBe('true');
    first.unmount();

    localStorage.removeItem('chat.messageNavRail.onlyOwn');
    const second = render(renderRail());
    const secondToggle = await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' });
    expect(secondToggle.getAttribute('aria-pressed')).toBe('false');
    second.unmount();

    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('blocked'); });
    const unavailable = render(renderRail());
    const unavailableToggle = await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' });
    fireEvent.click(unavailableToggle);
    expect(unavailableToggle.getAttribute('aria-pressed')).toBe('true');
    unavailable.unmount();
    const remounted = render(renderRail());
    const remountedToggle = await screen.findByRole('button', { name: 'chat.messageNavRail.showAll' });
    expect(remountedToggle.getAttribute('aria-pressed')).toBe('true');
    remounted.unmount();
    getItem.mockRestore();
    setItem.mockRestore();
    removeItem.mockRestore();
  });

  it('偏好写入失败但存储仍可读时，重挂载不会用旧值覆盖内存选择', async () => {
    const root = buildScrollContainer(1000, []);
    const renderRail = () => <MemoryRouter><MessageNavRail entries={MIXED_ENTRIES}
      scrollRef={{ current: root }} contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('read-only'); });
    try {
      const first = render(renderRail());
      const firstToggle = await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' });
      fireEvent.click(firstToggle);
      expect(firstToggle.getAttribute('aria-pressed')).toBe('true');
      expect(localStorage.getItem('chat.messageNavRail.onlyOwn')).toBeNull();
      first.unmount();

      const remounted = render(renderRail());
      const remountedToggle = await screen.findByRole('button', { name: 'chat.messageNavRail.showAll' });
      expect(remountedToggle.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(remountedToggle);
      expect(remountedToggle.getAttribute('aria-pressed')).toBe('false');
      expect(localStorage.getItem('chat.messageNavRail.onlyOwn')).toBeNull();
      remounted.unmount();
    } finally {
      setItem.mockRestore();
    }
  });

  it('过滤后本人刻度保留各自回答摘要的无障碍描述', async () => {
    const entries = MIXED_ENTRIES.map((entry, index) => ({
      ...entry, answerExcerpt: index === 0 ? '第一条回答' : index === 2 ? '第三条回答' : undefined,
    }));
    const root = buildScrollContainer(1000, []);
    const { container } = render(<MemoryRouter><MessageNavRail entries={entries}
      scrollRef={{ current: root }} contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' }));
    const ticks = container.querySelectorAll<HTMLButtonElement>('[data-message-nav-index]');
    fireEvent.focus(ticks[0]);
    expect(screen.getByRole('button', { description: '第一条回答' })).toBe(ticks[0]);
    fireEvent.mouseEnter(ticks[2]);
    expect(screen.getByRole('button', { description: '第一条回答' })).toBe(ticks[0]);
    expect(screen.getByRole('button', { description: '第三条回答' })).toBe(ticks[2]);
    expect(ticks[1].hasAttribute('aria-describedby')).toBe(false);
  });

  it('未过滤时范围起点失效不提亮其余刻度', async () => {
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 }, { id: 'u2', top: 20 }, { id: 'u3', top: 300 },
      { id: 'u4', top: 500 }, { id: 'u5', top: 750 },
    ]);
    const scrollRef = { current: root };
    const rail = (entries: NavRailEntry[]) => (
      <MemoryRouter><MessageNavRail entries={entries} scrollRef={scrollRef}
        contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>
    );
    const { rerender, container } = render(rail(MIXED_ENTRIES));
    const stroke = (index: number) => container.querySelector(`[data-message-nav-index="${index}"] span`);
    await waitFor(() => expect(stroke(2)?.className).toContain('bg-[var(--text-primary)]'));
    rerender(rail(MIXED_ENTRIES.filter(entry => entry.id !== 'u2')));
    expect(stroke(1)?.className).toContain('bg-[var(--text-secondary)]');
  });

  it('长会话按可见窗口虚拟化渲染并复用单个浮层，导轨高度上限 70% 且无折叠省略号，过滤保持槽位对齐', async () => {
    const entries = Array.from({ length: 200 }, (_, i): NavRailEntry => ({
      id: `long-${i}`, preview: `问题 ${i}`, sender: {}, isOwn: i < 2 || i === 199,
    }));
    const root = buildScrollContainer(1000, []);
    const { container } = render(<MemoryRouter><MessageNavRail entries={entries} scrollRef={{ current: root }}
      contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>);
    const toggle = await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' });
    const list = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]')!;
    const track = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-track"]')!;
    expect(list.dataset.scrollable).toBe('true');
    expect(list.style.maxHeight).toBe('301px');
    expect(track.style.height).toBe(`${200 * 9}px`);
    expect(screen.queryByText('⋯')).toBeNull();
    const ticks = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-message-nav-index]'));
    expect(ticks().length).toBeGreaterThan(20);
    expect(ticks().length).toBeLessThan(60);
    const before = ticks().map(tick => [tick.dataset.messageNavIndex, tick.style.top, tick.style.height]);
    fireEvent.click(toggle);
    expect(ticks().map(tick => [tick.dataset.messageNavIndex, tick.style.top, tick.style.height])).toEqual(before);
    expect(ticks().find(t => t.dataset.messageNavIndex === '10')?.tabIndex).toBe(-1);

    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 301 });
    list.scrollTop = 1499;
    fireEvent.scroll(list);
    expect(ticks().some(t => t.dataset.messageNavIndex === '199')).toBe(true);
    expect(ticks().find(t => t.dataset.messageNavIndex === '199')?.tabIndex).toBe(0);
    expect(ticks().some(t => t.dataset.messageNavIndex === '0')).toBe(false);
    expect(
      screen.queryAllByRole('tooltip').filter(card => !card.textContent?.includes('chat.messageNavRail.showAll')).length,
    ).toBeLessThanOrEqual(1);
  });

  it('导轨溢出时滚轮由导轨内部接管不转发给聊天区，未溢出时转发给聊天区', async () => {
    const shortRoot = buildScrollContainer(1000, []);
    const shortScrollBy = vi.fn();
    shortRoot.scrollBy = shortScrollBy;
    const shortRender = render(
      <MessageNavRail entries={ENTRIES} scrollRef={{ current: shortRoot }}
        contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} />,
    );
    const shortList = await waitFor(() => {
      const el = shortRender.container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]');
      expect(el?.dataset.scrollable).toBe('false');
      return el!;
    });
    fireEvent.wheel(shortList, { deltaY: 120 });
    expect(shortScrollBy).toHaveBeenCalledWith({ left: 0, top: 120 });
    shortRender.unmount();

    const longEntries = Array.from({ length: 80 }, (_, i): NavRailEntry => ({
      id: `l-${i}`, preview: `问题 ${i}`, sender: {}, isOwn: true,
    }));
    const longRoot = buildScrollContainer(1000, []);
    const longScrollBy = vi.fn();
    longRoot.scrollBy = longScrollBy;
    const longRender = render(
      <MessageNavRail entries={longEntries} scrollRef={{ current: longRoot }}
        contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} />,
    );
    const longList = await waitFor(() => {
      const el = longRender.container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]');
      expect(el?.dataset.scrollable).toBe('true');
      return el!;
    });
    fireEvent.wheel(longList, { deltaY: 120 });
    expect(longScrollBy).not.toHaveBeenCalled();
    longRender.unmount();
  });

  it('拖动经过未加载历史条目时不在途中触发跳转，列表头部前置插入后仍按稳定 clientId 跳转且 window 兜底语义一致', async () => {
    const onJump = vi.fn();
    const root = buildScrollContainer(1000, [{ id: 'u5', top: 200 }]);
    const { container, rerender } = render(
      <MessageNavRail
        entries={ENTRIES}
        loadedEntryIds={new Set(['u5'])}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={onJump}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(5));
    const list = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]')!;
    mockRect(list, { top: 0, bottom: 45, height: 45 });
    const buttons = screen.getAllByRole('button');
    fireEvent.pointerDown(buttons[4], { pointerId: 9, button: 0, clientY: 40 });
    fireEvent.pointerMove(buttons[4], { pointerId: 9, clientY: 13 });
    expect(onJump).not.toHaveBeenCalled();

    const prepended: NavRailEntry[] = [
      { id: 'u0', preview: '第零问', sender: {}, isOwn: true },
      ...ENTRIES,
    ];
    rerender(
      <MessageNavRail
        entries={prepended}
        loadedEntryIds={new Set(['u5'])}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={onJump}
      />,
    );
    fireEvent.pointerUp(window, { pointerId: 9, clientY: 13 });
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith('u2');

    fireEvent.pointerDown(buttons[4], { pointerId: 10, button: 0, clientY: 40 });
    fireEvent.pointerMove(buttons[4], { pointerId: 10, clientY: 13 });
    fireEvent.pointerCancel(window, { pointerId: 10, clientY: 13 });
    expect(onJump).toHaveBeenCalledTimes(1);

    fireEvent.mouseEnter(screen.getAllByRole('button')[4]);
    expect(screen.getByText('第四问').closest('[role="tooltip"]')?.getAttribute('data-open')).toBe('true');
  });

  it('按住拖动到溢出导轨边缘时自动滚动并限制命中不越过可见裁切区', async () => {
    const onJump = vi.fn();
    const entries = Array.from({ length: 80 }, (_, i): NavRailEntry => ({
      id: `edge-${i}`,
      preview: `问题 ${i}`,
      sender: {},
      isOwn: true,
    }));
    const root = buildScrollContainer(1000, [{ id: 'edge-0', top: 100 }]);
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    try {
      const { container } = render(
        <MessageNavRail
          entries={entries}
          scrollRef={{ current: root }}
          contentMaxWidth={880}
          bottomOffset={200}
          onJump={onJump}
        />,
      );
      await act(async () => {
        while (rafQueue.length > 0) rafQueue.shift()?.(0);
      });
      const list = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]')!;
      expect(list.dataset.scrollable).toBe('true');
      Object.defineProperty(list, 'clientHeight', { configurable: true, value: 301 });
      mockRect(list, { top: 100, bottom: 401, height: 301 });
      list.scrollTop = 0;

      const firstBtn = container.querySelector<HTMLButtonElement>('[data-message-nav-index="0"]')!;
      fireEvent.pointerDown(firstBtn, { pointerId: 3, button: 0, clientY: 105 });
      fireEvent.pointerMove(firstBtn, { pointerId: 3, clientY: 500 });
      expect(onJump).toHaveBeenLastCalledWith('edge-33');
      expect(list.scrollTop).toBe(0);

      await act(async () => {
        rafQueue.shift()?.(16);
      });
      expect(list.scrollTop).toBeGreaterThan(0);
      fireEvent.pointerUp(window, { pointerId: 3, clientY: 500 });
    } finally {
      window.requestAnimationFrame = origRaf;
    }
  });

  it('整条导轨只挂一个 TooltipProvider(而不是每根刻度一个)', async () => {
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 },
      { id: 'u2', top: 50 },
      { id: 'u3', top: 400 },
      { id: 'u4', top: 600 },
      { id: 'u5', top: 900 },
    ]);
    render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getAllByRole('button')).toHaveLength(5);
    });
    expect(screen.getAllByTestId('message-nav-tooltip-provider')).toHaveLength(1);
  });

  it('点击刻度回调 onJump(clientId),且点击项乐观标记为当前项', async () => {
    const onJump = vi.fn();
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 },
      { id: 'u2', top: 50 },
      { id: 'u3', top: 400 },
      { id: 'u4', top: 600 },
      { id: 'u5', top: 900 },
    ]);
    render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={onJump}
      />,
    );
    await waitFor(() => {
      expect(screen.getAllByRole('button')).toHaveLength(5);
    });
    fireEvent.click(screen.getAllByRole('button')[4]);
    expect(onJump).toHaveBeenCalledWith('u5');
    expect(screen.getAllByRole('button')[4].getAttribute('aria-current')).toBe('true');
  });

  it('定时自动化消息不计入提问导航门槛，也不渲染对应刻度', async () => {
    const row = { role: 'user' as const };
    const withFourManual = deriveNavRailEntries([
      { ...row, clientId: 'u1', content: '第一问' },
      { ...row, clientId: 'a1', content: '巡检 1', automationOrigin: { kind: 'scheduler', scheduleId: 's1' } },
      { ...row, clientId: 'u2', content: '第二问' },
      { ...row, clientId: 'u3', content: '第三问' },
      { ...row, clientId: 'u4', content: '第四问' },
    ]);
    const belowThreshold = deriveNavRailEntries([
      { ...row, clientId: 'u1', content: '第一问' },
      { ...row, clientId: 'a1', content: '巡检 1', automationOrigin: { kind: 'scheduler', scheduleId: 's1' } },
      { ...row, clientId: 'u2', content: '第二问' },
      { ...row, clientId: 'a2', content: '巡检 2', automationOrigin: { kind: 'scheduler', scheduleId: 's1' } },
      { ...row, clientId: 'u3', content: '第三问' },
    ]);
    expect(belowThreshold).toHaveLength(3);
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 },
      { id: 'u2', top: 50 },
      { id: 'u3', top: 400 },
      { id: 'u4', top: 600 },
    ]);
    const { container, rerender } = render(
      <MemoryRouter><MessageNavRail
        entries={withFourManual}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={vi.fn()}
      /></MemoryRouter>,
    );
    await waitFor(() => {
      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(4);
    });
    expect(screen.queryByRole('button', { name: 'chat.messageNavRail.onlyMine' })).toBeNull();
    expect(screen.queryByText('巡检 1')).toBeNull();
    rerender(
      <MemoryRouter><MessageNavRail
        entries={belowThreshold}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={vi.fn()}
      /></MemoryRouter>,
    );
    expect(container.querySelector('nav')).toBeNull();
  });

  it('渲染窗口外的锚点(DOM 缺失)视作已越过阈值', async () => {
    const root = buildScrollContainer(1000, [
      { id: 'u4', top: 300 },
      { id: 'u5', top: 600 },
    ]);
    render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getAllByRole('button')[2].getAttribute('aria-current')).toBe('true');
    });
  });

  it('提问少于 4 条不渲染', async () => {
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: 100 },
      { id: 'u2', top: 300 },
      { id: 'u3', top: 500 },
    ]);
    const { container } = render(
      <MessageNavRail
        entries={ENTRIES.slice(0, 3)}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector('nav')).toBeNull();
    });
  });

  it('窄容器(内容列左侧留白不足)不渲染', async () => {
    const root = buildScrollContainer(900, [
      { id: 'u1', top: -400 },
      { id: 'u2', top: 50 },
      { id: 'u3', top: 400 },
      { id: 'u4', top: 600 },
      { id: 'u5', top: 900 },
    ]);
    const { container } = render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector('nav')).toBeNull();
    });
  });

  it('hover 目标周围的刻度按距离渐进伸缩', async () => {
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 },
      { id: 'u2', top: 50 },
      { id: 'u3', top: 400 },
      { id: 'u4', top: 600 },
      { id: 'u5', top: 900 },
    ]);
    render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(5));
    const buttons = screen.getAllByRole('button');
    fireEvent.mouseEnter(buttons[2]);
    expect(buttons[2].querySelector('span')?.className).toContain('w-[26px]');
    expect(buttons[1].querySelector('span')?.className).toContain('w-[26px]');
    expect(buttons[0].querySelector('span')?.className).toContain('w-[26px]');
    expect(buttons[4].querySelector('span')?.className).toContain('w-[26px]');
  });

  it('按住刻度纵向拖动时连续跳转，并抑制结束后的重复 click', async () => {
    const onJump = vi.fn();
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 },
      { id: 'u2', top: 50 },
      { id: 'u3', top: 400 },
      { id: 'u4', top: 600 },
      { id: 'u5', top: 900 },
    ]);
    const { container } = render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={onJump}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(5));
    const list = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]')!;
    mockRect(list, { top: 0, bottom: 45, height: 45 });
    const buttons = screen.getAllByRole('button');
    fireEvent.pointerDown(buttons[1], { pointerId: 7, button: 0, clientY: 13 });
    fireEvent.pointerMove(buttons[1], { pointerId: 7, clientY: 40 });
    expect(onJump).toHaveBeenCalledWith('u5');
    fireEvent.pointerUp(buttons[1], { pointerId: 7, clientY: 40 });
    fireEvent.click(buttons[1]);
    expect(onJump).toHaveBeenCalledTimes(1);
  });

  it('拖动被取消后不抑制下一次正常 click', async () => {
    const onJump = vi.fn();
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 },
      { id: 'u2', top: 50 },
      { id: 'u3', top: 400 },
      { id: 'u4', top: 600 },
      { id: 'u5', top: 900 },
    ]);
    const { container } = render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={onJump}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(5));
    const list = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]')!;
    mockRect(list, { top: 0, bottom: 45, height: 45 });
    const buttons = screen.getAllByRole('button');
    fireEvent.pointerDown(buttons[1], { pointerId: 7, button: 0, clientY: 13 });
    fireEvent.pointerMove(buttons[1], { pointerId: 7, clientY: 40 });
    expect(onJump).toHaveBeenCalledWith('u5');
    fireEvent.pointerCancel(buttons[1], { pointerId: 7, clientY: 40 });
    fireEvent.click(buttons[2]);
    expect(onJump).toHaveBeenLastCalledWith('u3');
    expect(onJump).toHaveBeenCalledTimes(2);
  });

  it('预览气泡上色与主聊天共用归属判定：共享访客看房主不染、看自己染、本人 IM Hook 不染', async () => {
    const sharedPeer = sharedTaskHostPeer('host-device-1', 'task-share-1');
    const row = { role: 'user' as const, createdAt: '2026-12-15T10:30:00Z' };
    const entries = deriveNavRailEntries([
      { ...row, clientId: 'host-q', content: '房主提问' },
      { ...row, clientId: 'guest-self', content: '访客自己的提问', sharedAuthorName: 'Me', sharedAuthorAccountId: 'acct-guest' },
      { ...row, clientId: 'guest-other', content: '其他访客提问', sharedAuthorName: 'Other', sharedAuthorAccountId: 'acct-other' },
      { ...row, clientId: 'own-im', content: '本人飞书消息', hookSource: { im: 'feishu', origin: { sender: { name: 'Me', isOwner: true } } } },
    ]);
    const root = buildScrollContainer(1000, []);
    const { container } = render(
      <MemoryRouter>
        <MessageNavRail
          entries={entries}
          scrollRef={{ current: root }}
          contentMaxWidth={880}
          bottomOffset={200}
          onJump={vi.fn()}
          viewerAccountId="acct-guest"
          remoteDeviceId={sharedPeer}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(4));
    const ticks = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-message-nav-index]'));

    fireEvent.mouseEnter(ticks[0]);
    const hostPreview = screen.getByText('房主提问').closest('[class*="rounded"]');
    expect(hostPreview?.className).toContain('--msg-user-bg');
    expect(hostPreview?.className).not.toContain('chat-own-bubble');

    fireEvent.mouseEnter(ticks[1]);
    const guestSelfPreview = screen.getByText('访客自己的提问').closest('[class*="rounded"]');
    expect(guestSelfPreview?.className).toContain('--msg-user-bg');
    expect(guestSelfPreview?.className).toContain('chat-own-bubble');

    fireEvent.mouseEnter(ticks[2]);
    const guestOtherPreview = screen.getByText('其他访客提问').closest('[class*="rounded"]');
    expect(guestOtherPreview).toBeNull();

    fireEvent.mouseEnter(ticks[3]);
    const ownImPreview = screen.getByText('本人飞书消息').closest('[class*="rounded"]');
    expect(ownImPreview?.className).toContain('--msg-user-bg');
    expect(ownImPreview?.className).not.toContain('chat-own-bubble');
  });

  it('本人排队回答提问的预览气泡也应用 chat-own-bubble，但不染已回答的 ask_user 卡片和访客看到的房主回答', async () => {
    const sharedPeer = sharedTaskHostPeer('host-device-1', 'task-share-1');
    const row = { role: 'user' as const, createdAt: '2026-12-15T10:30:00Z' };
    const entries = deriveNavRailEntries([
      {
        role: 'ask_user',
        clientId: 'ask-card-1',
        askUserStatus: 'answered',
        askUserRequestId: 'req-card-1',
        content: '要继续吗？',
        askUserReply: '继续',
        createdAt: '2026-12-15T10:29:00Z',
      },
      {
        ...row,
        clientId: 'question-reply:req-queued-1:1',
        content: '选方案 B',
      },
      {
        ...row,
        clientId: 'question-reply:req-im-1:1',
        content: '飞书回答方案 A',
        hookSource: { im: 'feishu', origin: { sender: { name: 'Me', isOwner: true } } },
      },
      {
        ...row,
        clientId: 'question-reply:req-guest-1:1',
        content: '访客回答方案 C',
        sharedAuthorName: 'Guest',
        sharedAuthorAccountId: 'acct-guest',
      },
    ]);
    expect(entries.map((entry) => ({ id: entry.id, isOwn: Boolean(entry.isOwn), isAnswer: Boolean(entry.isAnswer) }))).toEqual([
      { id: 'ask-card-1', isOwn: true, isAnswer: true },
      { id: 'question-reply:req-queued-1:1', isOwn: true, isAnswer: true },
      { id: 'question-reply:req-im-1:1', isOwn: true, isAnswer: true },
      { id: 'question-reply:req-guest-1:1', isOwn: false, isAnswer: true },
    ]);

    const root = buildScrollContainer(1000, []);
    const ownerView = render(
      <MemoryRouter>
        <MessageNavRail
          entries={entries}
          scrollRef={{ current: root }}
          contentMaxWidth={880}
          bottomOffset={200}
          onJump={vi.fn()}
          viewerAccountId="acct-owner"
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(ownerView.container.querySelectorAll('[data-message-nav-index]')).toHaveLength(4));
    const ownerTicks = Array.from(ownerView.container.querySelectorAll<HTMLButtonElement>('[data-message-nav-index]'));

    fireEvent.mouseEnter(ownerTicks[0]);
    const cardPreview = screen.getByText('继续').closest('[class*="rounded"]');
    expect(cardPreview?.className).toContain('--msg-user-bg');
    expect(cardPreview?.className).not.toContain('chat-own-bubble');

    fireEvent.mouseEnter(ownerTicks[1]);
    const ownReplyPreview = screen.getByText('选方案 B').closest('[class*="rounded"]');
    expect(ownReplyPreview?.className).toContain('--msg-user-bg');
    expect(ownReplyPreview?.className).toContain('chat-own-bubble');

    fireEvent.mouseEnter(ownerTicks[2]);
    const imReplyPreview = screen.getByText('飞书回答方案 A').closest('[class*="rounded"]');
    expect(imReplyPreview?.className).toContain('--msg-user-bg');
    expect(imReplyPreview?.className).not.toContain('chat-own-bubble');

    fireEvent.mouseEnter(ownerTicks[3]);
    expect(screen.getByText('访客回答方案 C').closest('[class*="rounded"]')).toBeNull();
    ownerView.unmount();

    const guestView = render(
      <MemoryRouter>
        <MessageNavRail
          entries={entries}
          scrollRef={{ current: root }}
          contentMaxWidth={880}
          bottomOffset={200}
          onJump={vi.fn()}
          viewerAccountId="acct-guest"
          remoteDeviceId={sharedPeer}
        />
      </MemoryRouter>,
    );
    await waitFor(() => expect(guestView.container.querySelectorAll('[data-message-nav-index]')).toHaveLength(4));
    const guestTicks = Array.from(guestView.container.querySelectorAll<HTMLButtonElement>('[data-message-nav-index]'));

    fireEvent.mouseEnter(guestTicks[1]);
    const hostReplyPreview = screen.getByText('选方案 B').closest('[class*="rounded"]');
    expect(hostReplyPreview?.className).toContain('--msg-user-bg');
    expect(hostReplyPreview?.className).not.toContain('chat-own-bubble');

    fireEvent.mouseEnter(guestTicks[3]);
    const guestOwnReplyPreview = screen.getByText('访客回答方案 C').closest('[class*="rounded"]');
    expect(guestOwnReplyPreview?.className).toContain('--msg-user-bg');
    expect(guestOwnReplyPreview?.className).toContain('chat-own-bubble');
    guestView.unmount();
  });

  it('长导轨按住拖动滚出虚拟窗口时保活起手刻度按钮，松手后释放捕获、正常跳转并清理起手节点', async () => {
    const onJump = vi.fn();
    const longEntries: NavRailEntry[] = Array.from({ length: 80 }, (_, idx) => ({
      id: `q-${idx + 1}`,
      sender: {},
      isOwn: true,
      preview: `第 ${idx + 1} 问`,
    }));
    const root = buildScrollContainer(1000, [
      { id: 'q-80', top: 100 },
    ]);
    const { container } = render(
      <MessageNavRail
        entries={longEntries}
        loadedEntryIds={new Set(['q-80'])}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={onJump}
      />,
    );
    await waitFor(() => {
      const list = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]');
      expect(list?.getAttribute('data-scrollable')).toBe('true');
      expect(list?.scrollTop).toBeGreaterThan(0);
    });
    const list = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]')!;
    mockRect(list, { top: 0, bottom: 180, height: 180 });
    Object.defineProperty(list, 'clientHeight', { value: 180, configurable: true });
    list.scrollTop = 0;
    fireEvent.scroll(list);

    const firstTick = container.querySelector<HTMLButtonElement>('[data-message-nav-index="0"]')!;
    expect(firstTick).toBeTruthy();
    const setCapture = vi.fn();
    const hasCapture = vi.fn(() => true);
    const releaseCapture = vi.fn();
    firstTick.setPointerCapture = setCapture;
    firstTick.hasPointerCapture = hasCapture;
    firstTick.releasePointerCapture = releaseCapture;

    fireEvent.pointerDown(firstTick, { pointerId: 19, button: 0, clientY: 4 });
    expect(setCapture).toHaveBeenCalledWith(19);

    list.scrollTop = 450;
    fireEvent.scroll(list);
    expect(container.querySelector('[data-message-nav-index="0"]')).toBe(firstTick);

    fireEvent.pointerMove(window, { pointerId: 19, clientY: 94 });
    expect(onJump).not.toHaveBeenCalled();

    fireEvent.pointerUp(firstTick, { pointerId: 19, clientY: 94 });
    expect(releaseCapture).toHaveBeenCalledWith(19);
    expect(onJump).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith('q-61');
    expect(container.querySelector('[data-message-nav-index="0"]')).toBeNull();
  });

  it('滚近顶部续拉前置更早刻度后补偿 scrollTop 且不因 activeIndex 顺移跳回底部', async () => {
    const olderEntries: NavRailEntry[] = Array.from({ length: 40 }, (_, idx) => ({
      id: `q-${idx + 1}`,
      sender: {},
      isOwn: true,
      preview: `第 ${idx + 1} 问`,
    }));
    const initialEntries: NavRailEntry[] = Array.from({ length: 200 }, (_, idx) => ({
      id: `q-${idx + 41}`,
      sender: {},
      isOwn: true,
      preview: `第 ${idx + 41} 问`,
    }));
    const root = buildScrollContainer(1000, [{ id: 'q-240', top: 100 }]);
    const onLoadOlder = vi.fn();
    const { container, rerender } = render(
      <MessageNavRail
        entries={initialEntries}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        hasMoreOlder
        onLoadOlder={onLoadOlder}
        onJump={vi.fn()}
      />,
    );
    await waitFor(() => {
      const list = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]');
      expect(list?.getAttribute('data-scrollable')).toBe('true');
      expect(list?.scrollTop).toBeGreaterThan(0);
    });
    const list = container.querySelector<HTMLElement>('[data-testid="message-nav-rail-list"]')!;
    Object.defineProperty(list, 'clientHeight', { value: 360, configurable: true });
    list.scrollTop = 24;
    fireEvent.scroll(list);
    expect(onLoadOlder).toHaveBeenCalled();

    rerender(
      <MessageNavRail
        entries={[...olderEntries, ...initialEntries]}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        hasMoreOlder={false}
        onLoadOlder={onLoadOlder}
        onJump={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(list.scrollTop).toBe(24 + 40 * 9);
    });
  });
});
