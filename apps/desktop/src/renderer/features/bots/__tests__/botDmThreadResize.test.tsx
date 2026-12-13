// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useCallback, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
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
vi.mock('../botStore', () => ({ useBotProfiles: () => [] }));
vi.mock('../botReadState', () => ({
  botDmThreadReadKey: () => 'dm-thread-read',
  markBotRead: vi.fn(),
  isBotDmThreadUnread: () => false,
  subscribeBotReadState: () => () => {},
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ hideRuntimeControls, messageStreamHeader, sessionIdProp }: { hideRuntimeControls?: boolean; messageStreamHeader?: ReactNode; sessionIdProp: string }) => {
    const sharing = useShareSelectionActive(sessionIdProp);
    return <div data-thread-session="rendered">
      {messageStreamHeader}
      {!hideRuntimeControls && <button type="button">Switch model</button>}
      {sharing && <ShareSelectionBar sessionId={sessionIdProp} barWidth={400} getContentWidth={() => 400} />}
    </div>;
  },
}));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => h.detached }));
vi.mock('../BotGroupTimelineItem', () => ({
  BotGroupTimelineItem: ({ message }: { message: { content: string } }) => <p>{message.content}</p>,
}));

import { createIpcError } from '../../../../shared/ipc-errors';
import { BotDmThreadsValue, useBotDmThreads } from '../botDmThreadsContext';
import { BotDmThreadHost } from '../BotDmThreadHost';
import { ShareSelectionBar } from '@/components/chat/ShareSelectionBar';
import { shareSelectionStore, useShareSelectionActive } from '@/components/chat/shareSelectionStore';
import { TodoListCard } from '@/components/chat/TodoListCard';
import { isForegroundComposerEscapeLayer, registerComposerEscapeLayer } from '@/components/chat/composerEscapeLayers';
import { BotDmThreadPanel } from '../BotDmThreadViews';
import { useBotDmThreadList } from '../botDmThreads';

function SummaryProbe({ visible }: { visible: boolean }) {
  const { threads } = useBotDmThreadList('bot', 'chat', ['thread-1'], visible);
  return <span>{threads.get('c1')?.replyCount ?? 0} replies</span>;
}

function OpenThreadButton({ rootClientId }: { rootClientId: string }) {
  const threads = useBotDmThreads() as BotDmThreadsValue;
  const open = useCallback(() => threads.openThread(rootClientId), [threads, rootClientId]);
  return <button type="button" onClick={open}>open topic</button>;
}

const AVAILABLE = 1200;
let restoreGeometry: (() => void) | undefined;

beforeEach(() => {
  h.detached = false;
  h.ensure.mockReset().mockResolvedValue({ ok: true, sessionId: 'thread-1', created: true });
  h.around.mockReset().mockResolvedValue([]);
  h.list.mockReset().mockResolvedValue([]);
  h.snapshots.set('chat', { messages: [{ clientId: 'c1', role: 'user', content: 'root message' }] });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: {
      bots: { dmThread: { ensure: h.ensure, list: h.list } },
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
  it('distinguishes an unavailable topic list from a successful empty list', async () => {
    h.list.mockRejectedValueOnce(createIpcError('UNSUPPORTED_CAPABILITY', 'topic list'));
    const view = render(<BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }}
      rootSessionId="chat" mentions={[]}>chat</BotDmThreadHost>);
    await screen.findByText('bots.dmThread.clientUnavailable');
    expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
    view.unmount();
    render(<BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }}
      rootSessionId="chat" mentions={[]}>chat</BotDmThreadHost>);
    await act(async () => {});
    expect(h.list).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('bots.dmThread.clientUnavailable')).toBeNull();
  });

  it.each([true, false])('offers a topic retry only for a temporary failure (unsupported=%s)', async unsupported => {
    h.ensure.mockRejectedValueOnce(createIpcError(unsupported ? 'UNSUPPORTED_CAPABILITY' : 'CONNECTION_FAILED', 'open topic'));
    const view = render(<BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }}
      rootSessionId="chat" mentions={[]}><OpenThreadButton rootClientId="c1" /></BotDmThreadHost>);
    fireEvent.click(screen.getByRole('button', { name: 'open topic' }));
    await screen.findByText(unsupported ? 'bots.dmThread.clientUnavailable' : 'bots.dmThread.openFailed');
    const retry = screen.queryByRole('button', { name: 'bots.retry' });
    if (unsupported) {
      expect(retry).toBeNull();
      expect(h.ensure).toHaveBeenCalledTimes(1);
    } else {
      fireEvent.click(retry!);
      await waitFor(() => expect(view.container.querySelector('[data-thread-session]')).not.toBeNull());
      expect(h.ensure).toHaveBeenCalledTimes(2);
    }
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

  it('closes the keyboard-opened topic before the parent plan', async () => {
    const { container } = render(
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' } as never} rootSessionId="chat"
        mentions={[]}>
        <TodoListCard todos={[{ content: 'Check topic', status: 'in_progress' }]} />
        <OpenThreadButton rootClientId="c1" />
      </BotDmThreadHost>,
    );
    const plan = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    fireEvent.click(plan, { detail: 0 });
    fireEvent.click(screen.getByRole('button', { name: 'open topic' }), { detail: 0 });
    const panel = await screen.findByRole('complementary');
    const close = within(panel).getByRole('button', { name: 'bots.close' });
    close.focus();

    fireEvent.keyDown(close, { key: 'Escape' });

    expect(screen.queryByRole('complementary')).toBeNull();
    expect(plan.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(plan, { key: 'Escape' });
    expect(plan.getAttribute('aria-expanded')).toBe('false');
  });

  it('lets an already-open topic handle Escape when focus returns after pinning the parent plan', async () => {
    const { container } = render(
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' } as never} rootSessionId="chat"
        mentions={[]}>
        <TodoListCard todos={[{ content: 'Check topic', status: 'in_progress' }]} />
        <OpenThreadButton rootClientId="c1" />
      </BotDmThreadHost>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'open topic' }), { detail: 0 });
    const close = within(await screen.findByRole('complementary')).getByRole('button', { name: 'bots.close' });
    close.focus();
    const plan = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    plan.focus();
    fireEvent.click(plan, { detail: 0 });
    close.focus();

    fireEvent.keyDown(close, { key: 'Escape', repeat: true });
    expect(screen.getByRole('complementary')).toBeTruthy();
    fireEvent.keyDown(close, { key: 'Escape' });

    expect(screen.queryByRole('complementary')).toBeNull();
    expect(plan.getAttribute('aria-expanded')).toBe('true');
    plan.focus();
    fireEvent.keyDown(plan, { key: 'Escape' });
    expect(plan.getAttribute('aria-expanded')).toBe('false');
  });

  it('exits topic sharing before closing the topic when focus returns to the sharing bar', async () => {
    render(
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' } as never} rootSessionId="chat"
        mentions={[]}>
        <OpenThreadButton rootClientId="c1" />
      </BotDmThreadHost>,
    );
    const open = screen.getByRole('button', { name: 'open topic' });
    fireEvent.click(open, { detail: 0 });
    const panel = await screen.findByRole('complementary');
    await within(panel).findByRole('button', { name: 'Switch model' });
    act(() => shareSelectionStore.enter('thread-1'));
    try {
      const cancel = within(panel).getByRole('button', { name: 'chat.shareImage.cancel' });
      act(() => cancel.focus());
      act(() => open.focus());
      act(() => cancel.focus());
      fireEvent.keyDown(cancel, { key: 'Escape' });

      expect(shareSelectionStore.isActive('thread-1')).toBe(false);
      expect(screen.getByRole('complementary')).toBe(panel);
      const close = within(panel).getByRole('button', { name: 'bots.close' });
      close.focus();
      fireEvent.keyDown(close, { key: 'Escape' });
      expect(screen.queryByRole('complementary')).toBeNull();
    } finally {
      act(() => shareSelectionStore.exit());
    }
  });

  it('gives a focused private topic Escape before an older sidebar rail', async () => {
    render(
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' } as never} rootSessionId="chat"
        mentions={[]}>
        <button type="button">sidebar rail</button>
        <OpenThreadButton rootClientId="c1" />
      </BotDmThreadHost>,
    );
    const rail = screen.getByRole('button', { name: 'sidebar rail' });
    const unregister = registerComposerEscapeLayer(rail);
    const railEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isForegroundComposerEscapeLayer(rail)) event.preventDefault();
    };
    window.addEventListener('keydown', railEscape);
    try {
      fireEvent.click(screen.getByRole('button', { name: 'open topic' }), { detail: 0 });
      const panel = await screen.findByRole('complementary');
      rail.focus();
      expect(isForegroundComposerEscapeLayer(rail)).toBe(true);
      const close = within(panel).getByRole('button', { name: 'bots.close' });
      close.focus();
      fireEvent.keyDown(close, { key: 'Escape' });
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(isForegroundComposerEscapeLayer(rail)).toBe(true);
    } finally {
      window.removeEventListener('keydown', railEscape);
      unregister();
    }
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
