// @vitest-environment jsdom

/**
 * Private-chat topic panel resizing (#8751).
 *
 * 测试价值
 * - 生产入口与可观察结果：渲染真实的 `BotDmThreadHost` → `BotDmThreadPanel` → `ThreadPanel`，
 *   用 `useBotDmThreads().openThread` 打开话题（即「创建话题」按钮走的路径），再拖动
 *   `role="separator"` 手柄；可观察结果是面板 `<aside>` 的 inline width 与 maxWidth 变化、
 *   手柄的 aria 数值跟随，即宽表格不再被 28rem 上限裁切。
 * - Bug／规则依据：#8751；群聊话题在 #6721 已支持拖拽/方向键调宽，#7193 把两侧收敛到共享
 *   `ThreadPanel`，但私聊宿主从未传入 `resize`，因此手柄根本不渲染。
 * - 现有覆盖缺口：`BotGroupChatView.test.tsx` 只覆盖群聊分支；既有私聊用例
 *   （botSessionPresentation 等）把 `BotDmThreadHost` 整个 mock 掉了。
 * - 最小失败输入：修复前私聊面板没有 separator，`getByRole('separator')` 直接抛错。
 * - tier：unit（jsdom + 与群聊用例同款 geometry stub；无真实窗口、无网络）。
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useCallback, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getProfile: vi.fn(),
  profiles: [] as import('../botStore').BotProfile[],
  openTab: vi.fn(),
  ensure: vi.fn(),
  around: vi.fn(),
  list: vi.fn(),
  pushListeners: new Set<(payload: { sessionId: string }) => void>(),
  running: new Map(),
  params: new URLSearchParams(),
  snapshots: new Map<string, unknown>(),
  detached: false,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('react-router-dom', () => ({
  useSearchParams: () => [h.params, vi.fn()],
}));
vi.mock('@/features/right-sidebar/lib/openTopicTab', () => ({ openDmThreadTab: h.openTab }));
vi.mock('@/lib/messageService', () => ({ aroundClientId: h.around }));
vi.mock('@/lib/makerChatStore', () => ({
  mapServerMessages: (rows: unknown[]) => rows,
  makerChatStore: {
    getSnapshot: (sessionId: string) => h.snapshots.get(sessionId) ?? { messages: [] },
    subscribe: () => () => {},
    subscribeAll: () => () => {},
    getRunningSnapshot: () => h.running,
  },
}));
vi.mock('../botStore', () => ({ useBotProfiles: () => h.profiles }));
vi.mock('../botReadState', () => ({
  botDmThreadReadKey: () => 'dm-thread-read',
  markBotRead: vi.fn(),
  isBotDmThreadUnread: () => false,
  subscribeBotReadState: () => () => {},
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ hideRuntimeControls, messageStreamHeader }: { hideRuntimeControls?: boolean; messageStreamHeader?: ReactNode }) => <div data-thread-session="rendered">
    {messageStreamHeader}
    {!hideRuntimeControls && <button type="button">Switch model</button>}
  </div>,
}));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => h.detached }));
vi.mock('../BotGroupTimelineItem', () => ({
  BotGroupTimelineItem: ({ message }: { message: { content: string } }) => <p>{message.content}</p>,
}));

import { RightSidebarHostProvider } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { BotDmThreadsValue, useBotDmThreads } from '../botDmThreadsContext';
import { BotDmThreadHost } from '../BotDmThreadHost';
import { BotDmThreadPanel } from '../BotDmThreadViews';
import { useBotDmThreadList } from '../botDmThreads';

function SummaryProbe({ visible }: { visible: boolean }) {
  const { threads } = useBotDmThreadList('bot', 'chat', ['thread-1'], visible);
  return <span>{threads.get('c1')?.replyCount ?? 0} replies</span>;
}

/** The production entry the header's 创建话题 button uses. */
function OpenThreadButton({ rootClientId }: { rootClientId: string }) {
  const threads = useBotDmThreads() as BotDmThreadsValue;
  const open = useCallback(() => threads.openThread(rootClientId), [threads, rootClientId]);
  return <button type="button" onClick={open}>open topic</button>;
}

const AVAILABLE = 1200;
let restoreGeometry: (() => void) | undefined;

beforeEach(() => {
  h.params = new URLSearchParams();
  h.profiles = [];
  h.getProfile.mockReset().mockImplementation(async id => h.profiles.find(profile => profile.id === id));
  h.detached = false;
  h.ensure.mockReset().mockResolvedValue({ ok: true, sessionId: 'thread-1', created: true });
  h.around.mockReset().mockResolvedValue([]);
  h.list.mockReset().mockResolvedValue([]);
  h.snapshots.set('chat', { messages: [{ clientId: 'c1', role: 'user', content: 'root message' }] });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: {
      bots: { get: h.getProfile, dmThread: { ensure: h.ensure, list: h.list } },
      messages: { aroundClientId: h.around, onCreated: (listener: (payload: { sessionId: string }) => void) => {
        h.pushListeners.add(listener);
        return () => h.pushListeners.delete(listener);
      } },
    },
  } });

  const observed = new Map<Element, ResizeObserverCallback>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(element: Element) { observed.set(element, this.callback); }
    disconnect() { observed.clear(); }
  });
  vi.stubGlobal('PointerEvent', class extends MouseEvent {
    pointerId: number;
    isPrimary: boolean;
    constructor(type: string, init: PointerEventInit & { pointerId?: number } = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.isPrimary = init.isPrimary ?? true;
    }
  });
  const original = HTMLElement.prototype.getBoundingClientRect;
  const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      if (this.tagName === 'ASIDE') return new DOMRect(0, 0, Number.parseFloat(this.style.width) || 448, 800);
      if (this.querySelector(':scope > aside')) return new DOMRect(0, 0, AVAILABLE, 800);
      return original.call(this);
    },
  );
  restoreGeometry = () => geometry.mockRestore();
});

afterEach(() => {
  restoreGeometry?.();
  vi.unstubAllGlobals();
});

describe('private topic panel resize', () => {
  it.each([true, false])('browses only this companion chat and resumes the original session (native sidebar=%s)', async native => {
    const topic = (id: string, rootSessionId: string) => ({ id, title: id, role: 'thread', status: 'active', updatedAt: 1000,
      threadRoot: { rootSessionId, rootClientId: 'old-message' } });
    h.snapshots.set('previous', { messages: [] });
    h.profiles = [
      { id: 'bot', sessions: [topic('Trip budget', 'previous'), topic('Current topic', 'chat'), { ...topic('Archived', 'chat'), status: 'archived' },
        { ...topic('Unlinked', 'previous'), threadLinkArchived: true }] },
      { id: 'other-bot', sessions: [topic('Other companion', 'chat')] },
    ] as unknown as typeof h.profiles;
    h.getProfile.mockResolvedValue(h.profiles[0]);
    // The long-lived Host roster omits the local detail reader's archive marker.
    h.profiles = h.profiles.map(profile => ({ ...profile, sessions: profile.sessions.map(({ threadLinkArchived: _marker, ...row }) => row) }));
    function HeaderAction() {
      const topics = useBotDmThreads();
      return <button onClick={topics?.toggleIndex}>Topics</button>;
    }
    const view = render(<RightSidebarHostProvider value={native ? { isCollapsed: () => true, setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn() } : null}>
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}>
      <HeaderAction />
    </BotDmThreadHost></RightSidebarHostProvider>);
    fireEvent.click(screen.getByText('Topics'));
    expect(await screen.findByText('Current topic')).toBeTruthy();
    expect(screen.queryByText('Archived')).toBeNull();
    expect(screen.queryByText('Unlinked')).toBeNull();
    expect(screen.queryByText('Other companion')).toBeNull();
    fireEvent.click(await screen.findByText('Trip budget'));
    expect(h.list).toHaveBeenCalledWith({ botId: 'bot', rootSessionId: 'chat' });
    if (native) {
      expect(h.openTab).toHaveBeenCalledWith({ botId: 'bot', sidebarSessionId: 'chat', rootSessionId: 'previous', rootClientId: 'old-message',
        threadSessionId: 'Trip budget', title: 'Trip budget' });
    } else {
      await waitFor(() => expect(view.container.querySelector('[data-thread-session]')).not.toBeNull());
      expect(h.around).toHaveBeenCalledWith('previous', 'old-message', { radius: 0 });
    }
    expect(h.ensure).not.toHaveBeenCalled();
  });

  it('keeps the existing main-chat deep link behavior for archived topic projections', async () => {
    h.params.set('thread', 'archived');
    h.profiles = [{ id: 'bot', sessions: [{ id: 'archived', role: 'thread', status: 'archived',
      threadRoot: { rootSessionId: 'chat', rootClientId: 'c1' } }] }] as unknown as typeof h.profiles;
    render(<BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}>
      <span>Chat</span>
    </BotDmThreadHost>);
    await waitFor(() => expect(h.ensure).toHaveBeenCalledWith(expect.objectContaining({
      botId: 'bot', rootSessionId: 'chat', rootClientId: 'c1',
    })));
  });

  it('fetches just the old root when a detached topic becomes visible', async () => {
    h.detached = true;
    h.around.mockResolvedValue([{ clientId: 'older', role: 'assistant', content: 'old root message' }]);
    const panel = (visible: boolean) => <BotDmThreadPanel embedded visible={visible}
      bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" rootClientId="older"
      state={{ kind: 'ready', sessionId: 'thread-1' }} mentions={[]} lastAssistantAt={null}
      onClose={vi.fn()} onRetry={vi.fn()} />;
    const view = render(panel(false));
    expect(h.around).not.toHaveBeenCalled();
    view.rerender(panel(true));
    expect(h.around).toHaveBeenCalledExactlyOnceWith('chat', 'older', { radius: 0 });
    expect(await screen.findByText('old root message')).toBeTruthy();
  });

  it('shares a single summary with visible consumers and stops when the last hides', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      h.list.mockResolvedValue([{ rootClientId: 'c1', replyCount: 1 }]);
      const topics = (visible: boolean) => <><SummaryProbe visible={visible} /><SummaryProbe visible={visible} /></>;
      const view = render(topics(true));
      await act(async () => {});
      expect(h.list).toHaveBeenCalledTimes(1);
      expect(h.pushListeners.size).toBe(1);
      expect(screen.getAllByText('1 replies')).toHaveLength(2);

      h.list.mockResolvedValue([{ rootClientId: 'c1', replyCount: 2 }]);
      await act(async () => {
        for (const listener of h.pushListeners) listener({ sessionId: 'unrelated' });
        vi.advanceTimersByTime(120);
        expect(h.list).toHaveBeenCalledTimes(1);
        for (const listener of h.pushListeners) {
          listener({ sessionId: 'thread-1' });
          listener({ sessionId: 'thread-1' });
        }
        vi.advanceTimersByTime(120);
      });
      expect(h.list).toHaveBeenCalledTimes(2);
      expect(screen.getAllByText('2 replies')).toHaveLength(2);

      const pending = Promise.withResolvers<{ rootClientId: string; replyCount: number }[]>();
      h.list.mockReturnValueOnce(pending.promise);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        vi.advanceTimersByTime(120);
      });
      expect(h.list).toHaveBeenCalledTimes(3);
      view.rerender(topics(false));
      expect(h.pushListeners.size).toBe(0);
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        vi.advanceTimersByTime(120);
      });
      expect(h.list).toHaveBeenCalledTimes(3);
      view.rerender(topics(true));
      expect(h.list).toHaveBeenCalledTimes(3);
      h.list.mockResolvedValue([{ rootClientId: 'c1', replyCount: 3 }]);
      await act(async () => pending.resolve([{ rootClientId: 'c1', replyCount: 99 }]));
      expect(h.list).toHaveBeenCalledTimes(4);
      expect(screen.getAllByText('3 replies')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([false, true])('preserves embedded replies and only hides model switching in the detached window (%s)', async (detached) => {
    h.detached = detached;
    const view = render(
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' } as never} rootSessionId="chat" mentions={[]}>
        <OpenThreadButton rootClientId="c1" />
      </BotDmThreadHost>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'open topic' }));
    await waitFor(() => expect(view.container.querySelector('[data-thread-session]')).not.toBeNull());
    expect(Boolean(screen.queryByRole('button', { name: 'Switch model' }))).toBe(!detached);
  });
  it('renders a drag handle that widens the panel past its CSS cap', async () => {
    render(
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' } as never} rootSessionId="chat"
        mentions={[]}>
        <OpenThreadButton rootClientId="c1" />
      </BotDmThreadHost>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'open topic' }));
    await waitFor(() => expect(h.ensure).toHaveBeenCalled());
    const panel = await screen.findByRole('complementary');
    const handle = within(panel).getByRole('separator', { name: 'diffPanel.shell.resizeHandleAria' });
    Object.assign(handle, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });

    // Before the first drag the shared panel keeps its CSS default.
    expect(panel.style.width).toBe('');
    expect(panel.style.maxWidth).toBe('');

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 752 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 100 });
    expect(panel.style.width).toBe('');
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 552 });
    expect(panel.style.width).toBe('648px');
    expect(panel.style.maxWidth).toBe('none');
    expect(handle.getAttribute('aria-valuenow')).toBe('648');
    fireEvent.pointerUp(handle, { pointerId: 1 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 100 });
    expect(panel.style.width).toBe('648px');
  });

  it('sizes the panel with the arrow keys on the same handle', async () => {
    render(
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' } as never} rootSessionId="chat"
        mentions={[]}>
        <OpenThreadButton rootClientId="c1" />
      </BotDmThreadHost>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'open topic' }));
    const panel = await screen.findByRole('complementary');
    const handle = within(panel).getByRole('separator', { name: 'diffPanel.shell.resizeHandleAria' });

    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(panel.style.width).toBe('464px');
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(panel.style.width).toBe('448px');
  });
});
