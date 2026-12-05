// @vitest-environment jsdom

/**
 * MessageNavRail 组件测试:显隐规则 / 刻度渲染与当前项标记 / 点击跳转回调。
 * 几何判定的分支矩阵在 messageNavRailModel.test.ts(纯函数);这里覆盖
 * 组件把 DOM 测量喂给纯函数后的端到端行为。
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, values?: { name?: string; count?: number }) => values?.name ? `${key} ${values.name}` : values?.count !== undefined ? `${key} ${values.count}` : key }),
}));

// 直接展示预览内容，省去 Radix 延时；Provider 放一个隐藏标记以断言实例数，
// 避免 Windows 全量 shard 高负载时 useEffect 挂载计数尚未刷新造成误报。
vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: {
    Provider: ({ children }: { children: ReactNode }) => (
      <>
        <span data-testid="message-nav-tooltip-provider" hidden />
        {children}
      </>
    ),
    Root: ({ children }: { children: ReactNode }) => <>{children}</>,
    Trigger: ({ children }: { children: ReactNode }) => <>{children}</>,
    Content: ({ children }: { children: ReactNode }) => <div role="tooltip">{children}</div>,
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

/** 造一个滚动容器 + 若干带 data-message-client-id 锚点的消息节点。 */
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
  id: 'u2', preview: '自动任务提问', sender: { automationOrigin: { kind: 'scheduler' } },
  isOwn: false, isAutomation: true,
};

describe('MessageNavRail', () => {
  beforeEach(() => {
    _resetMessageNavRailOnlyOwnPreferenceForTests();
    localStorage.removeItem('chat.messageNavRail.onlyOwn');
    document.body.innerHTML = '';
    vi.stubGlobal('ResizeObserver', ResizeObserverStub);
    // jsdom 没有 CSS.escape(真实渲染器 Chromium 提供);测试 id 都是安全字符。
    vi.stubGlobal('CSS', { escape: (s: string) => s });
  });

  it('宽容器 + ≥4 条提问:渲染全部刻度,当前项 = 最后一条越过阈值线的提问', async () => {
    // 容器宽 1000,内容列 880 → 两侧留白 60 ≥ 44,有空间。
    // 阈值线 = top(0) + NAV_RAIL_ACTIVE_FUDGE_PX:u1 / u2 已越过,
    // u3(400) 起还在下方 → 当前项 u2。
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

  // Unit / DESIGN.md「Desktop 提问导航条」：原用例只看刻度。
  // 同一张导轨混入一条非本人输入时，只有本人的预览正文可使用用户气泡底框。
  it('只有本人提问使用用户气泡底框，其他来源展示聊天的署名', async () => {
    const hostId = 'remote-receiver';
    const hostDevice = vi.spyOn(sessionOrigin, 'getStickySessionDeviceId').mockImplementation(
      (id) => id === hostId ? 'remote-device' : undefined,
    );
    const localTitle = vi.spyOn(sessionsStore, 'getTitleById').mockReturnValue('本机同 ID 的任务');
    const row = { role: 'user' as const, createdAt: '2026-11-24T10:30:00' };
    const entries = deriveNavRailEntries([
      { ...row, clientId: 'me', content: '我的问题', sourceDevice: { deviceId: 'phone', platform: 'mobile', name: 'iPhone' } },
      // Orca 标题只写角色，聊天在它前面另有发送方任务的来源标签，预览同样保留。
      { ...row, clientId: 'worker', content: JSON.stringify({ orcaSource: 'worker', content: '进展' }),
        automationOrigin: { kind: 'session', senderSessionId: 'lead', senderSessionTitle: 'Lead 任务' } },
      // 发送方和设备是聊天里两个独立标签，非本人来源也要保留设备。
      { ...row, clientId: 'plugin', content: '插件来信', sourcePlugin: { pluginId: 'plugin' },
        sourceDevice: { deviceId: 'tablet', platform: 'mobile', name: 'iPad' } },
      { ...row, clientId: 'task', content: '其他任务', automationOrigin: { kind: 'session', senderSessionId: 'origin', senderSessionTitle: '远端任务标题' } },
      { ...row, clientId: 'timer', content: '定时任务', automationOrigin: { kind: 'scheduler' } },
      { ...row, clientId: 'im', content: '群消息', hookSource: {
        im: 'slack', origin: { sender: { name: 'Lee', isOwner: false } },
      } },
    ]);
    const root = buildScrollContainer(1000, []);
    render(<MemoryRouter><MessageNavRail sessionId={hostId} resetKey="view-1" entries={entries} scrollRef={{ current: root }}
      contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>);
    const allCards = await screen.findAllByRole('tooltip');
    const cards = allCards.filter(card => !card.textContent?.includes('chat.messageNavRail.onlyMine'));
    expect(cards[0].textContent).toContain('iPhone');
    expect(cards[0].querySelector('time')?.dateTime).toBe(row.createdAt);
    expect(cards[1].textContent).toContain('Lead 任务');
    expect(cards[2].textContent).toContain('iPad');
    expect(cards[3].textContent).toContain('远端任务标题');
    localTitle.mockRestore();
    hostDevice.mockRestore();
    const labels = ['chat.messageNavRail.you', 'chat.userMessage.orcaFromWorker', 'chat.userMessage.pluginSent',
      'chat.userMessage.sessionSent', 'chat.userMessage.automationSent', 'chat.threadContext.memberFromPlatform'];
    cards.forEach((card, i) => {
      expect(card.textContent).toContain(labels[i]);
      const question = screen.getByText(entries[i].preview);
      const frame = question.closest('[class*="rounded"]');
      if (i === 0) expect(frame?.className).toContain('--msg-user-bg');
      else expect(frame).toBeNull();
    });
    expect(cards).toHaveLength(labels.length);
  });

  // 测试价值：组件入口的过滤结果、吸附目标与跨任务持久化均可直接观察。
  // 依据：DESIGN.md「Desktop 提问导航条」；旧行为在任务切换/单一来源时误清选择。
  // 缺口：原用例只覆盖单任务切换与重置，没有验证跨任务、单一来源和模拟重启。
  // 最小失败输入：混合任务打开筛选，再切另一混合任务、单一来源任务，最后回混合任务。
  // tier：unit（真实组件与 jsdom localStorage）；单文件耗时记录随定向测试结果回报。
  // 最小混合输入是一条他人提问夹在本人提问之间；过滤时保持所有刻度槽位。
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

    // 模拟重启：丢弃模块级内存，再挂载时必须从 localStorage 恢复。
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

  // Unit. Basis: cross-window updates must reflect the current shared preference;
  // queued storage events can arrive after this renderer's own write. The old
  // event payload must not undo that write. Minimal failure: stale "true" event
  // after the mounted rail has removed the key. Production entry: real rail hook.
  it('旧的 storage 事件不会覆盖本窗口较新的选择', async () => {
    localStorage.setItem('chat.messageNavRail.onlyOwn', 'true');
    const root = buildScrollContainer(1000, []);
    render(<MemoryRouter><MessageNavRail entries={MIXED_ENTRIES}
      scrollRef={{ current: root }} contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>);
    const toggle = await screen.findByRole('button', { name: 'chat.messageNavRail.showAll' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    // Another window's writes queue a true event; this window then turns the
    // filter off before that older event is delivered.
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

    // 模拟另一窗口在本窗口没有消费者时关闭筛选；本窗口没有收到 storage 事件。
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

  // Unit / PR #15435 review：共享视觉预览不再由各个刻度的 Tooltip.Trigger 关联。
  // 最小混合输入含两条不同回答的本人提问；原过滤测试未检查聚焦按钮的读屏描述。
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
    // 共用预览被指针移到另一条提问时，聚焦按钮仍描述自己的回答。
    fireEvent.mouseEnter(ticks[2]);
    expect(screen.getByRole('button', { description: '第一条回答' })).toBe(ticks[0]);
    expect(screen.getByRole('button', { description: '第三条回答' })).toBe(ticks[2]);
    expect(ticks[1].hasAttribute('aria-describedby')).toBe(false);
  });

  // Unit / 未过滤应保留原有在屏范围语义：旧测试只覆盖稳定的锚点。
  // 重渲染时移除已测得的范围起点、保留终点；在下一次测量之前不能误亮其他刻度。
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

  // Unit / DESIGN.md「Desktop 提问导航条」：窗口占位在过滤时仍占原来的槽位；旧测试只有短对话。
  // 最小区分输入是窗外有本人提问和窗外全为他人提问，当前窗口均有本人提问。
  it.each([2, 0])('过滤时较早提问占位只提示 %i 条本人提问，零条不显示提示', async (ownEarlier) => {
    const entries = Array.from({ length: 60 }, (_, i): NavRailEntry => ({
      id: `long-${i}`, preview: `问题 ${i}`, sender: {}, isOwn: i < ownEarlier || i === 59,
    }));
    const root = buildScrollContainer(1000, []);
    const { container } = render(<MemoryRouter><MessageNavRail entries={entries} scrollRef={{ current: root }}
      contentMaxWidth={880} bottomOffset={200} onJump={vi.fn()} /></MemoryRouter>);
    const toggle = await screen.findByRole('button', { name: 'chat.messageNavRail.onlyMine' });
    const ticks = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[data-message-nav-index]'));
    const slots = () => ticks().map(tick => [tick.dataset.messageNavIndex, tick.style.height]);
    const before = slots();
    const hiddenBefore = Number(ticks()[0].dataset.messageNavIndex);
    const markerHeight = screen.getByText('⋯').parentElement?.style.height;
    expect(hiddenBefore).toBeGreaterThan(ownEarlier);
    expect(screen.getByText(`chat.messageNavRail.hiddenEarlier ${hiddenBefore}`)).toBeTruthy();
    fireEvent.click(toggle);
    expect(slots()).toEqual(before);
    expect(screen.getByText('⋯').parentElement?.style.height).toBe(markerHeight);
    expect(screen.queryByText(`chat.messageNavRail.hiddenEarlier ${hiddenBefore}`)).toBeNull();
    if (ownEarlier) {
      expect(screen.getByText(`chat.messageNavRail.hiddenEarlierOwn ${ownEarlier}`)).toBeTruthy();
    } else {
      expect(screen.getByText('⋯').style.opacity).toBe('0.4');
      expect(screen.queryByText(/^chat.messageNavRail.hiddenEarlierOwn/)).toBeNull();
    }
  });

  it('整条导轨只挂一个 TooltipProvider(而不是每根刻度一个)', async () => {
    // skipDelayDuration 是 Provider 级状态:每根刻度各自一个 Provider 时,
    // 相邻刻度之间跨 Provider,新 Provider 没有"刚刚开过"的记忆,鼠标竖着
    // 划过去会看到预览卡反复消失再冒出(刻度纵距只有 9px)。这条守的就是
    // 「别退回每刻度一个 Provider」——闪断本身依赖 Radix 真实计时,在 jsdom
    // 里测不稳,所以断言结构不断言时序。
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

  it('自动化提问使用更短的刻度,但保留相同点击定位入口', async () => {
    const root = buildScrollContainer(1000, [
      { id: 'u1', top: -400 },
      { id: 'u2', top: 50 },
      { id: 'u3', top: 400 },
      { id: 'u4', top: 600 },
      { id: 'u5', top: 900 },
    ]);
    render(
      <MemoryRouter><MessageNavRail
        entries={MIXED_ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={vi.fn()}
      /></MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getAllByRole('button')).toHaveLength(6);
    });
    const buttons = screen.getAllByRole('button').slice(1);
    expect(buttons[1].getAttribute('data-message-nav-automation')).toBe('true');
    expect(buttons[0].getAttribute('data-message-nav-automation')).toBeNull();
    expect(buttons[1].querySelector('span')?.className).toContain('w-[26px]');
    expect(buttons[0].querySelector('span')?.className).toContain('w-[26px]');
  });

  it('渲染窗口外的锚点(DOM 缺失)视作已越过阈值', async () => {
    // 只有 u4 / u5 挂载且都在阈值下方 → 当前项 = 未挂载里最晚的 u3。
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
    // 等一帧让 measure 跑完,仍不应出现任何刻度。
    await waitFor(() => {
      expect(container.querySelector('nav')).toBeNull();
    });
  });

  it('窄容器(内容列左侧留白不足)不渲染', async () => {
    // 容器 900,内容列 880 → 留白 10 < 44。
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
    render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={onJump}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(5));
    const buttons = screen.getAllByRole('button');
    buttons.forEach((button, index) => mockRect(button, { top: index * 20, height: 10 }));
    fireEvent.pointerDown(buttons[1], { pointerId: 7, button: 0, clientY: 25 });
    fireEvent.pointerMove(buttons[1], { pointerId: 7, clientY: 87 });
    expect(onJump).toHaveBeenCalledWith('u5');
    fireEvent.pointerUp(buttons[1], { pointerId: 7, clientY: 87 });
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
    render(
      <MessageNavRail
        entries={ENTRIES}
        scrollRef={{ current: root }}
        contentMaxWidth={880}
        bottomOffset={200}
        onJump={onJump}
      />,
    );
    await waitFor(() => expect(screen.getAllByRole('button')).toHaveLength(5));
    const buttons = screen.getAllByRole('button');
    buttons.forEach((button, index) => mockRect(button, { top: index * 20, height: 10 }));
    fireEvent.pointerDown(buttons[1], { pointerId: 7, button: 0, clientY: 25 });
    fireEvent.pointerMove(buttons[1], { pointerId: 7, clientY: 87 });
    expect(onJump).toHaveBeenCalledWith('u5');
    fireEvent.pointerCancel(buttons[1], { pointerId: 7, clientY: 87 });
    fireEvent.click(buttons[2]);
    expect(onJump).toHaveBeenLastCalledWith('u3');
    expect(onJump).toHaveBeenCalledTimes(2);
  });
});
