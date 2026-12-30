// @vitest-environment jsdom

import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useCallback, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  getProfile: vi.fn(),
  clearAttention: vi.fn(),
  publishActivity: undefined as ((rows: Partial<import('../../../../shared/agentIsland').AgentIslandSessionActivity>[]) => void) | undefined,
  profiles: [] as import('../botStore').BotProfile[],
  openTab: vi.fn(),
  ensure: vi.fn(),
  around: vi.fn(),
  list: vi.fn(),
  pushListeners: new Set<(payload: { sessionId: string; message?: { clientId: string } }) => void>(),
  running: new Map(),
  locationKey: 'default',
  jump: null as unknown,
  params: new URLSearchParams(),
  snapshots: new Map<string, unknown>(),
  detached: false,
  readThrough: undefined as ((at: number) => void) | undefined,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: h.t, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('react-router-dom', () => ({
  useLocation: () => ({ key: h.locationKey, state: { searchJump: h.jump } }),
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
vi.mock('../botStore', () => ({ useBotProfiles: () => h.profiles, hasLoadedBotProfiles: () => true }));
vi.mock('../companionCloudStore', () => ({ useCompanionCloud: () => ({ enabled: false, demotedBotIds: [] }) }));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ sessionIdProp, dmThreadRootSessionId, searchJumpProp, onSearchJumpConsumed, hideRuntimeControls, messageStreamHeader, onBotReadThrough }: {
    sessionIdProp: string;
    dmThreadRootSessionId?: string;
    searchJumpProp?: { messageClientId: string } | null;
    onSearchJumpConsumed?: () => void;
    hideRuntimeControls?: boolean;
    messageStreamHeader?: ReactNode;
    onBotReadThrough?: (at: number) => void;
  }) => {
    h.readThrough = onBotReadThrough;
    return <div data-thread-session={sessionIdProp} data-root={dmThreadRootSessionId} data-focus={searchJumpProp?.messageClientId}>
      {messageStreamHeader}
      {searchJumpProp && <button type="button" onClick={onSearchJumpConsumed}>Finish jump</button>}
      {!hideRuntimeControls && <button type="button">Switch model</button>}
    </div>;
  },
}));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => h.detached }));
vi.mock('../BotGroupTimelineItem', () => ({
  BotGroupTimelineItem: ({ message, ownBubble }: { message: { content: string }; ownBubble?: boolean }) => (
    <p data-own-bubble={String(ownBubble)}>{message.content}</p>
  ),
}));

import { RightSidebarHostProvider } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createIpcError } from '../../../../shared/ipc-errors';
import { BotDmThreadsValue, useBotDmThreads } from '../botDmThreadsContext';
import { DmThreadTabBody } from '@/features/right-sidebar/plugins/dm-thread/DmThreadTabBody';
import { botDmThreadReadKey, getBotLastReadAtMap, isBotDmThreadUnread, markBotRead, resetBotReadStateForTests } from '../botReadState';
import { BotDmThreadHost } from '../BotDmThreadHost';
import { useDmThreadModelRefresh } from '@/features/cc-agent/lib/useDmThreadModelRefresh';
import { BotDmThreadPanel } from '../BotDmThreadViews';
import { useBotDmThreadList } from '../botDmThreads';

function SummaryProbe({ visible }: { visible: boolean }) {
  const { threads } = useBotDmThreadList('bot', 'chat', ['thread-1'], visible);
  return <span>{threads.get('c1')?.replyCount ?? 0} replies</span>;
}

function IndexToggle() {
  const topics = useBotDmThreads();
  return <button type="button" onClick={topics?.toggleIndex}>Topics</button>;
}

function OpenThreadButton({ rootClientId }: { rootClientId: string }) {
  const threads = useBotDmThreads() as BotDmThreadsValue;
  const open = useCallback(() => threads.openThread(rootClientId), [threads, rootClientId]);
  return <button type="button" onClick={open}>open topic</button>;
}

const AVAILABLE = 1200;
let restoreGeometry: (() => void) | undefined;

beforeEach(() => {
  h.clearAttention.mockReset().mockResolvedValue(undefined);
  h.locationKey = 'default';
  h.jump = null;
  h.params = new URLSearchParams();
  h.profiles = [];
  h.openTab.mockClear();
  h.getProfile.mockReset().mockImplementation(async id => h.profiles.find(profile => profile.id === id));
  h.detached = false;
  h.ensure.mockReset().mockResolvedValue({ ok: true, sessionId: 'thread-1', created: true });
  h.around.mockReset().mockResolvedValue([]);
  h.list.mockReset().mockResolvedValue([]);
  h.snapshots.set('chat', { messages: [{ clientId: 'c1', role: 'user', content: 'root message' }] });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    agentIsland: { onSessionActivity: (listener: typeof h.publishActivity) => { h.publishActivity = listener; } },
    notificationClearSessionAttention: h.clearAttention,
    localDb: {
      bots: { get: h.getProfile, dmThread: { ensure: h.ensure, list: h.list } },
      messages: { aroundClientId: h.around, onCreated: (listener: (payload: { sessionId: string; message?: { clientId: string } }) => void) => {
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

describe('private topic read positions', () => {
  beforeEach(() => {
    setDataOwnerGeneration('topic-owner');
    resetBotReadStateForTests();
    h.readThrough = undefined;
    h.profiles = [{ id: 'bot', sessions: [{ id: 'thread-1', role: 'thread',
      threadRoot: { rootSessionId: 'chat', rootClientId: 'c1' } }] }] as unknown as typeof h.profiles;
    markBotRead(botDmThreadReadKey('thread-1'), 100);
  });

  afterEach(() => {
    act(() => h.publishActivity?.([]));
    vi.restoreAllMocks();
    resetBotReadStateForTests();
    setDataOwnerGeneration(null);
  });

  it('refreshes one visible topic on its own root model changes and defers hidden updates', async () => {
    type Listener = Parameters<typeof window.electronAPI.localDb.sessionsPush.onPatched>[0];
    const listeners = new Set<Listener>();
    Object.assign(window.electronAPI.localDb, { sessionsPush: { onPatched: (listener: Listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } } });
    const send: Listener = (payload, stamp) => listeners.forEach(listener => listener(payload, stamp));
    const refresh = vi.fn(async () => {});
    const view = renderHook(({ root, ready }: { root?: string; ready: boolean }) =>
      useDmThreadModelRefresh('thread-1', root, ready, refresh),
    { initialProps: { root: 'chat', ready: true } });
    await act(async () => {
      send({ sessionId: 'other', patch: { model: 'b' } });
      send({ sessionId: 'chat', patch: { title: 'message' } });
      send({ sessionId: 'chat', patch: { model: 'b' } }, { dataOwnerId: 'old', ownerGeneration: 0 });
    });
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => {
      send({ sessionId: 'chat', patch: { model: 'b' } });
      send({ sessionId: 'chat', patch: { providerId: 'new' } });
    });
    expect(refresh).toHaveBeenCalledExactlyOnceWith('thread-model');
    view.rerender({ root: 'chat', ready: false });
    send({ sessionId: 'chat', patch: { fastMode: true } });
    send({ sessionId: 'chat', patch: { modelGroupBinding: null } });
    expect(refresh).toHaveBeenCalledTimes(1);
    view.rerender({ root: 'chat', ready: true });
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(async () => {
      send({ sessionId: 'thread-1', patch: { lastTurnEndedAt: 100 } });
    });
    expect(refresh).toHaveBeenCalledTimes(3);
    await act(async () => {
      send({ sessionId: 'thread-1', patch: { lastTurnEndedAt: 200 } });
    });
    expect(refresh).toHaveBeenCalledTimes(3);
    view.rerender({ root: 'chat', ready: false });
    send({ sessionId: 'chat', patch: { agentDeviceId: 'new-device' } });
    setDataOwnerGeneration('other-owner');
    view.rerender({ root: 'chat', ready: true });
    expect(refresh).toHaveBeenCalledTimes(3);
    view.unmount();
    expect(listeners.size).toBe(0);
  });

  const completion = { sessionId: 'thread-1', phase: 'completed', attention: true, startedAtMs: 120, completionToken: 'turn-1' } as const;

  const sidebar = (active: boolean, shellVisible = true, threadSessionId = 'thread-1') =>
    <DmThreadTabBody active={active} shellVisible={shellVisible}
      ctx={{ sessionId: 'chat', tabId: 'tab', workdir: '', remoteHostId: null,
        patchState: vi.fn(), onVisibilityChange: () => () => {}, setCloseInterceptor: () => () => {} }}
      state={{ botId: 'bot', rootSessionId: 'chat', rootClientId: 'c1', threadSessionId }} />;

  it.each(['inline', 'sidebar'])('keeps background replies unread until the %s stream reports them', async entry => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const thread = { rootClientId: 'c1', sessionId: 'thread-1', lastAssistantAt: 200, replyCount: 2 };
    const view = render(entry === 'sidebar' ? sidebar(true) :
      <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}>
        <OpenThreadButton rootClientId="c1" />
      </BotDmThreadHost>);
    if (entry === 'inline') fireEvent.click(screen.getByText('open topic'));
    await screen.findByText('bots.groupChat.server.replies');
    act(() => h.publishActivity?.([completion]));
    h.list.mockResolvedValue([thread]);
    act(() => { for (const listener of h.pushListeners) listener({ sessionId: thread.sessionId }); });
    await screen.findByText('bots.groupChat.server.replyCount');
    expect(isBotDmThreadUnread(thread)).toBe(true);
    await act(async () => { h.readThrough!(200); });
    expect(getBotLastReadAtMap()).toEqual({ 'thread:thread-1': 100 });

    focus.mockReturnValue(true);
    fireEvent.focus(window);
    expect(isBotDmThreadUnread(thread)).toBe(true);
    act(() => h.readThrough!(150));
    expect(isBotDmThreadUnread(thread)).toBe(true);
    expect(h.clearAttention).not.toHaveBeenCalled();
    await act(async () => { h.readThrough!(200); });
    expect(isBotDmThreadUnread(thread)).toBe(false);
    expect(h.clearAttention).toHaveBeenCalledExactlyOnceWith('thread-1', 'passive', 'turn-1');
    act(() => h.readThrough!(150));
    expect(h.clearAttention).toHaveBeenCalledTimes(1);
    act(() => h.publishActivity?.([{ ...completion, startedAtMs: 210, lastActivityAtMs: 210, completionToken: 'restored' }]));
    await act(async () => { h.readThrough!(200); });
    expect(h.clearAttention).toHaveBeenLastCalledWith('thread-1', 'passive', 'restored');
    expect(getBotLastReadAtMap()).toEqual({ 'thread:thread-1': 200 });
    expect(isBotDmThreadUnread({ ...thread, lastAssistantAt: 201 })).toBe(true);
    view.unmount();
  });

  it.each(['loading', 'stale', 'restored'])('requires a fresh reply position when the topic summary is %s', async phase => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const row = { rootClientId: 'c1', sessionId: 'thread-1', lastAssistantAt: 160, replyCount: 1 };
    const initial = Promise.withResolvers<typeof row[]>();
    h.list.mockReturnValueOnce(initial.promise);
    const view = render(sidebar(true));
    if (phase !== 'loading') await act(async () => initial.resolve([row]));
    const fresh = Promise.withResolvers<typeof row[]>();
    h.list.mockReturnValue(fresh.promise);
    const activity = phase === 'restored' ? { ...completion, startedAtMs: 310, lastActivityAtMs: 310 } : completion;
    act(() => h.publishActivity?.([activity]));
    act(() => h.readThrough!(160));
    expect(getBotLastReadAtMap()).toEqual({ 'thread:thread-1': 160 });
    expect(h.clearAttention).not.toHaveBeenCalled();
    await act(async () => fresh.resolve([{ ...row, lastAssistantAt: 280, replyCount: 2 }]));
    expect(h.clearAttention).not.toHaveBeenCalled();
    await act(async () => { h.readThrough!(280); });
    expect(h.clearAttention).toHaveBeenCalledExactlyOnceWith('thread-1', 'passive', 'turn-1');
    view.unmount();
    initial.resolve([]);
  });

  it('leaves the completion unread if verification fails, lacks a matching reply or outlives the panel', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const view = render(sidebar(true));
    const row = { rootClientId: 'c1', sessionId: 'thread-1', lastAssistantAt: 280, replyCount: 1 };
    act(() => h.publishActivity?.([completion]));
    h.list.mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce([{ ...row, lastAssistantAt: null }])
      .mockResolvedValueOnce([{ ...row, sessionId: 'thread-2' }]);
    for (let i = 0; i < 3; i++) {
      await act(async () => { h.readThrough!(280); });
      expect(h.clearAttention).not.toHaveBeenCalled();
    }
    const pending = Promise.withResolvers<typeof row[]>();
    h.list.mockReturnValue(pending.promise);
    act(() => h.readThrough!(280));
    view.unmount();
    await act(async () => pending.resolve([row]));
    expect(h.clearAttention).not.toHaveBeenCalled();
  });

  it('rechecks an already read topic when its completion arrives and ignores an older turn', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const view = render(sidebar(true));
    const row = { rootClientId: 'c1', sessionId: 'thread-1', lastAssistantAt: 200, replyCount: 1 };
    h.list.mockResolvedValue([row]);
    const beforeCompletion = h.readThrough!;
    act(() => beforeCompletion(200));
    act(() => h.publishActivity?.([{ ...completion, phase: 'error' }]));
    await act(async () => { h.readThrough!(200); });
    expect(h.clearAttention).not.toHaveBeenCalled();
    act(() => h.publishActivity?.([completion]));
    expect(h.readThrough).not.toBe(beforeCompletion);
    await act(async () => { h.readThrough!(200); });
    expect(h.clearAttention).toHaveBeenCalledExactlyOnceWith('thread-1', 'passive', 'turn-1');
    act(() => h.publishActivity?.([{ ...completion, startedAtMs: 250, completionToken: 'turn-2' }]));
    await act(async () => { h.readThrough!(200); });
    expect(h.clearAttention).toHaveBeenCalledTimes(1);
    h.list.mockResolvedValue([{ ...row, lastAssistantAt: 300 }]);
    await act(async () => { h.readThrough!(300); });
    expect(h.clearAttention).toHaveBeenLastCalledWith('thread-1', 'passive', 'turn-2');
    view.unmount();
  });

  it('suspends reads during a reply jump and does not replay it when the panel returns', () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const panel = (visible: boolean, focusNonce?: number) =>
      <BotDmThreadPanel embedded visible={visible} bot={{ id: 'bot', name: 'Cindy' }}
        rootSessionId="chat" rootClientId="c1" state={{ kind: 'ready', sessionId: 'thread-1' }}
        focusMessageId={focusNonce ? 'reply' : undefined} focusNonce={focusNonce}
        mentions={[]} onClose={vi.fn()} onRetry={vi.fn()} />;
    const view = render(panel(true));
    const beforeJump = h.readThrough!;
    view.rerender(panel(true, 1));
    expect(h.readThrough).toBeUndefined();
    act(() => beforeJump(200));
    fireEvent.click(screen.getByText('Finish jump'));
    view.rerender(panel(false, 1));
    expect(h.readThrough).toBeUndefined();
    view.rerender(panel(true, 1));
    expect(screen.queryByText('Finish jump')).toBeNull();
    expect(getBotLastReadAtMap()).toEqual({ 'thread:thread-1': 100 });
    act(() => h.readThrough!(150));
    expect(getBotLastReadAtMap()).toEqual({ 'thread:thread-1': 150 });
    view.rerender(panel(true, 2));
    expect(screen.getByText('Finish jump')).toBeTruthy();
    expect(h.readThrough).toBeUndefined();
    view.unmount();
  });

  it('rejects delayed reads after hiding, switching topics or changing accounts', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const view = render(sidebar(true));
    act(() => h.publishActivity?.([completion]));
    const first = h.readThrough!;
    visibility.mockReturnValue('hidden');
    act(() => first(200));
    visibility.mockReturnValue('visible');
    view.rerender(sidebar(false));
    expect(h.readThrough).toBeUndefined();
    act(() => first(200));
    view.rerender(sidebar(true, false));
    expect(h.readThrough).toBeUndefined();
    await act(async () => view.rerender(sidebar(true, true, 'thread-2')));
    act(() => { first(200); h.readThrough!(300); });
    expect(getBotLastReadAtMap()).toEqual({ 'thread:thread-1': 100, 'thread:thread-2': 300 });
    const previousOwner = h.readThrough!;
    await act(async () => {
      setDataOwnerGeneration('other-owner');
      previousOwner(400);
      expect(getBotLastReadAtMap()).toEqual({});
    });
    const currentOwner = h.readThrough!;
    view.unmount();
    act(() => currentOwner(500));
    expect(h.clearAttention).not.toHaveBeenCalled();
    expect(getBotLastReadAtMap()).toEqual({});
  });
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

  it('does not read local topic history for a Host client or resolve its historical deep link', async () => {
    Object.assign(window.electronAPI, { hostClientMode: true });
    h.params.set('thread', 'old-topic');
    function HistoryAction() {
      return useBotDmThreads()?.toggleIndex ? <button>Topic history</button> : null;
    }
    render(<BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}>
      <HistoryAction />
    </BotDmThreadHost>);
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Topic history' })).toBeNull();
    expect(h.getProfile).not.toHaveBeenCalled();
    expect(h.ensure).not.toHaveBeenCalled();
    expect(h.openTab).not.toHaveBeenCalled();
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

  it('lists unread topics first with their count and last sentence, and keeps the rows while refreshing', async () => {
    const topic = (id: string, lastMessageAt: number | null, unreadCount?: number, lastMessagePreview?: string) => ({
      id, title: id, role: 'thread', status: 'active', updatedAt: 1_000, unreadCount, lastMessageAt, lastMessagePreview,
      threadRoot: { rootSessionId: 'chat', rootClientId: id } });
    const sessions = [topic('Read recently', 9_000, 0, 'seen'), topic('Unread older', 2_000, 120, 'older reply'),
      topic('Unread newer', 3_000, 2, 'newer reply'), topic('Never answered', null)];
    h.profiles = [{ id: 'bot', sessions }] as unknown as typeof h.profiles;
    const host = <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}><IndexToggle /></BotDmThreadHost>;
    const view = render(host);
    fireEvent.click(screen.getByText('Topics'));
    await screen.findByText('Unread newer');
    const rows = () => [...view.container.querySelectorAll('[data-topic-session]')].map(row => row.getAttribute('data-topic-session'));
    const unread = () => [...view.container.querySelectorAll('[data-topic-unread]')].map(row => row.textContent);
    expect(rows()).toEqual(['Unread newer', 'Unread older', 'Read recently', 'Never answered']);
    expect(unread()).toEqual(['2', '99+']);
    expect(screen.getByText('newer reply')).toBeTruthy();

    const refreshed = Promise.withResolvers<unknown>();
    h.getProfile.mockReturnValueOnce(refreshed.promise);
    h.profiles = [{ id: 'bot', sessions: [...sessions] }] as unknown as typeof h.profiles;
    view.rerender(<BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}><IndexToggle /></BotDmThreadHost>);
    expect(rows()).toHaveLength(4);
    await act(async () => refreshed.resolve({ id: 'bot', sessions: sessions.map(row => ({ ...row, unreadCount: 0 })) }));
    expect(unread()).toEqual([]);
    expect(rows()[0]).toBe('Read recently');
    expect(getBotLastReadAtMap()).toEqual({});
  });

  function restoredTopic() {
    return <BotDmThreadPanel embedded visible bot={{ id: 'bot', name: 'Cindy' }}
      rootSessionId="chat" rootClientId="older" state={{ kind: 'ready', sessionId: 'thread-1' }}
      mentions={[]} onClose={vi.fn()} onRetry={vi.fn()} />;
  }

  it('waits for a cold root after remount and ignores an obsolete owner response', async () => {
    const pending = () => Promise.withResolvers<{ clientId: string; role: string; content: string }[]>();
    const first = pending();
    const second = pending();
    const third = pending();
    h.around.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    render(restoredTopic()).unmount();
    const view = render(restoredTopic());
    try {
      expect(screen.queryByText('bots.dmThread.rootNotLoaded')).toBeNull();
      act(() => setDataOwnerGeneration('next-owner'));
      const row = (content: string) => [{ clientId: 'older', role: 'user', content }];
      await act(async () => third.resolve(row('current root')));
      await act(async () => { first.resolve(row('unmounted root')); second.resolve(row('previous owner')); });
      expect(await screen.findByText('current root')).toBeTruthy();
      expect(screen.queryByText('previous owner')).toBeNull();
      expect(screen.queryByText('unmounted root')).toBeNull();
    } finally {
      view.unmount();
      setDataOwnerGeneration(null);
    }
  });

  it('recovers a visible cold root after the first read fails', async () => {
    h.around.mockRejectedValueOnce(new Error('temporarily unavailable')).mockResolvedValueOnce([
      { clientId: 'older', role: 'user', content: 'recovered original' },
    ]);
    render(restoredTopic());
    expect(await screen.findByText('recovered original', {}, { timeout: 2000 })).toBeTruthy();
    expect(h.around).toHaveBeenCalledTimes(2);
    expect(h.around).toHaveBeenLastCalledWith('chat', 'older', { radius: 0 });
  });

  it('offers manual recovery after bounded retries and treats a missing root as terminal', async () => {
    h.around.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('still busy')).mockResolvedValueOnce([]);
    render(restoredTopic());
    fireEvent.click(await screen.findByRole('button', { name: 'bots.retry' }));
    expect(await screen.findByText('bots.dmThread.rootNotLoaded')).toBeTruthy();
    expect(h.around).toHaveBeenCalledTimes(3);
  });

  it('fetches just the old root when a detached topic becomes visible', async () => {
    h.detached = true;
    h.around.mockResolvedValue([{ clientId: 'older', role: 'assistant', content: 'old root message' }]);
    const panel = (visible: boolean) => <BotDmThreadPanel embedded visible={visible}
      bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" rootClientId="older"
      state={{ kind: 'ready', sessionId: 'thread-1' }} mentions={[]}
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

      h.list.mockResolvedValue([{ rootClientId: 'c1', replyCount: 4 }]);
      await act(async () => {
        for (const listener of h.pushListeners) {
          listener({ sessionId: 'different-chat', message: { clientId: `${BOT_DM_THREAD_ANCHOR_PREFIX}other` } });
          listener({ sessionId: 'chat', message: { clientId: 'ordinary-message' } });
        }
        vi.advanceTimersByTime(120);
      });
      expect(h.list).toHaveBeenCalledTimes(4);
      await act(async () => {
        for (const listener of h.pushListeners) {
          listener({ sessionId: 'chat', message: { clientId: `${BOT_DM_THREAD_ANCHOR_PREFIX}one` } });
          listener({ sessionId: 'chat', message: { clientId: `${BOT_DM_THREAD_ANCHOR_PREFIX}two` } });
        }
        vi.advanceTimersByTime(120);
      });
      expect(h.list).toHaveBeenCalledTimes(5);
      expect(screen.getAllByText('4 replies')).toHaveLength(2);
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
    expect(view.container.querySelector('[data-thread-session]')?.getAttribute('data-root')).toBe('chat');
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

  it('passes ownBubble only for personal user topic roots and excludes plugin-origin roots', () => {
    h.snapshots.set('chat', {
      messages: [
        { clientId: 'personal', role: 'user', content: 'Personal question' },
        { clientId: 'plugin-root', role: 'user', content: 'From plugin', sourcePlugin: { pluginId: 'ext-im' } },
        { clientId: 'assistant-root', role: 'assistant', content: 'Bot reply' },
      ],
    });
    const renderRoot = (rootClientId: string) => render(
      <BotDmThreadPanel
        embedded
        visible
        bot={{ id: 'bot', name: 'Cindy' }}
        rootSessionId="chat"
        rootClientId={rootClientId}
        state={{ kind: 'ready', sessionId: 'thread-1' }}
        mentions={[]}
        onRetry={() => undefined}
        onClose={() => undefined}
      />,
    );

    const personal = renderRoot('personal');
    expect(personal.container.querySelector('[data-own-bubble]')?.getAttribute('data-own-bubble')).toBe('true');
    personal.unmount();

    const pluginOrigin = renderRoot('plugin-root');
    expect(pluginOrigin.container.querySelector('[data-own-bubble]')?.getAttribute('data-own-bubble')).toBe('false');
    pluginOrigin.unmount();

    const assistantRoot = renderRoot('assistant-root');
    expect(assistantRoot.container.querySelector('[data-own-bubble]')?.getAttribute('data-own-bubble')).toBe('false');
  });
});

it.each([true, false])('retargets replies without creating a new thread (native %s)', async native => {
  h.profiles = [{ id: 'bot', sessions: ['one', 'two'].map((id, i) => ({ id, role: 'thread', status: 'active',
    threadRoot: { rootSessionId: 'chat', rootClientId: 'c' + (i + 1) } })) }] as unknown as typeof h.profiles;
  const host = () => <RightSidebarHostProvider value={native ? { isCollapsed: () => true, setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn() } : null}>
    <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}>chat</BotDmThreadHost>
  </RightSidebarHostProvider>;
  const view = render(host());
  for (const [sessionId, messageClientId] of [['one', 'second'], ['one', 'third'], ['two', 'fourth']] as const) {
    h.params.set('thread', sessionId);
    h.jump = { kind: 'conversation-search', sessionId, messageClientId, messageId: messageClientId, messageIdKind: 'clientId' };
    await act(async () => view.rerender(host()));
    if (native) expect(h.openTab).toHaveBeenLastCalledWith(expect.objectContaining({ threadSessionId: sessionId, focusMessageId: messageClientId }));
    else {
      const target = () => view.container.querySelector(`[data-thread-session="${sessionId}"][data-focus="${messageClientId}"]`);
      await waitFor(() => expect(target()).toBeTruthy());
      fireEvent.click(screen.getByText('Finish jump'));
      view.rerender(host());
      expect(target()).toBeNull();
      h.locationKey = 'repeat-' + messageClientId;
      await act(async () => view.rerender(host()));
      expect(target()).toBeTruthy();
    }
  }
  expect(h.ensure).not.toHaveBeenCalled();
});

it('keeps an inline topic the user opened while an older topic link was still loading', async () => {
  const detail = Promise.withResolvers<unknown>();
  h.getProfile.mockReturnValue(detail.promise);
  h.params.set('thread', 'history');
  const view = render(<BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}>
    <OpenThreadButton rootClientId="c1" />
  </BotDmThreadHost>);
  fireEvent.click(screen.getByRole('button', { name: 'open topic' }));
  const shown = () => view.container.querySelector('[data-thread-session]')?.getAttribute('data-thread-session');
  await waitFor(() => expect(shown()).toBe('thread-1'));
  await act(async () => detail.resolve({ id: 'bot', sessions: [{ id: 'history', role: 'thread', status: 'active',
    threadRoot: { rootSessionId: 'previous', rootClientId: 'old' } }] }));
  expect(shown()).toBe('thread-1');
});
