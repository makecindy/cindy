// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shareSelectionStore } from '@/components/chat/shareSelectionStore';
import { buildMessageStreamRenderProjection, MessageStream } from '@/components/chat/MessageStream';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { BotDmThreadsProvider } from '@/features/bots/botDmThreadsContext';
import { projectSilentTurns } from '@/features/bots/silentTurnPresentation';
import { createSilentTurnGate } from '@cindy/maker-shared/silent-turn-fold';
import { HistoryViewController, projectHistoryView } from '@cindy/maker-shared/message-window';
import { __test_internals as memory } from '@/hooks/useExpandedBlockMemory';
import { mapServerMessages, type ChatMessage, type HistoryChatMessage } from '@/lib/makerChatStore';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string, values?: { count?: number }) => values?.count === undefined ? key : `${key}:${values.count}`,
    i18n: { language: 'en' } }),
}));

const turn = (id: string, silenced = true): ChatMessage[] => [
  { clientId: `${id}-letter`, role: 'user', content: `Letter ${id}`, createdAt: '2026-12-01T09:00:00.000Z',
    automationOrigin: { kind: 'session', senderSessionId: 'worker' }, ...(silenced ? { turnSilenced: true } : {}) },
  { clientId: `${id}-reply`, role: 'assistant', content: `Filed ${id}`, turnCompleted: true, createdAt: '2026-12-01T09:01:00.000Z' },
];
const ask: ChatMessage[] = [
  { clientId: 'ask', role: 'user', content: 'Ready?', createdAt: '2026-12-01T08:00:00.000Z' },
  { clientId: 'answer', role: 'assistant', content: 'Yes', turnCompleted: true, createdAt: '2026-12-01T08:01:00.000Z' },
];

function stream(messages: ChatMessage[], props: Partial<React.ComponentProps<typeof MessageStream>> = {}) {
  return <MemoryRouter><Tooltip.Provider><ConfirmDialogProvider>
    <MessageStream sessionId="silent" agentKind="pi" workingDir="/synthetic" messages={messages}
      historyLoaded isSessionStreaming={false} isPlanTurnWorking={false} simplifiedBotConversation foldsSilentTurns {...props} />
  </ConfirmDialogProvider></Tooltip.Provider></MemoryRouter>;
}

const at = (second: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, second)).toISOString();
const person = (extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ clientId: 'person', role: 'user', content: 'Sort the demo notes', createdAt: at(0), turnSilenced: true, ...extra });
const said = (clientId: string, content: string, second: number, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ clientId, role: 'assistant', content, createdAt: at(second), ...extra });
const call = (id: string, name: string, result: unknown, second: number): ChatMessage[] => [
  { clientId: id, role: 'tool_use', content: '', toolUseId: id, toolName: 'mcp__cindy_helper__call_tool', toolInput: { name, args: {} }, createdAt: at(second) },
  { clientId: `${id}-result`, role: 'tool_result', toolUseId: id, content: JSON.stringify(result), createdAt: at(second + 1) },
];
const sentTo = (target: string, wake = 'resumed', id = `send-${target}`) =>
  call(id, 'send_to_session', { ok: true, target_session_id: target, target_title: target, wake_kind: wake }, 6);
const silence = call('silence', 'silence_current_turn', { ok: true }, 12);
const refused = call('lost', 'send_to_session', { ok: false, errorCode: 'NOT_FOUND', data: { hint: 'Not delivered' } }, 8);
const ANCHOR = 'bot-topic-anchor:demo';

function streamWithTopics(messages: ChatMessage[], topics: Record<string, string>) {
  const threads = new Map(Object.entries(topics).map(([rootClientId, sessionId]) => [rootClientId,
    { sessionId, rootSessionId: 'silent', rootClientId, replyCount: 1, lastReplyAt: null, lastAssistantAt: null, createdAt: 0 }]));
  return <BotDmThreadsProvider value={{ botId: 'demo', botName: 'Demo', bot: { name: 'Demo' } as never, rootSessionId: 'silent',
    threads, openRootClientId: null, isUnread: () => false, openThread: () => undefined }}>{stream(messages)}</BotDmThreadsProvider>;
}
const topicEntry = (id: string) => document.querySelector(`[data-dm-thread-preview="${id}"]`);
const taskCards = () => document.querySelectorAll('[data-testid="bot-started-tasks"]').length;
const processRows = () => document.querySelectorAll('[data-render-item-key^="work-"]').length;

const row = (id: string) => document.querySelector<HTMLElement>(`[data-message-client-id="${id}"]`);
const bars = () => [...document.querySelectorAll<HTMLButtonElement>('[data-silent-turns] button[data-scroll-disclosure-header]')];

describe('silenced background turns in the companion main chat', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', { value: vi.fn(), configurable: true });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
    }));
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('CSS', { escape: (value: string) => value, supports: () => false });
    vi.stubGlobal('electronAPI', {
      onSelectionContextMenuAddToChat: () => () => undefined,
      onWindowFocusChange: () => () => undefined,
    });
  });
  afterEach(() => {
    cleanup();
    shareSelectionStore.exit();
    memory.reset();
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['pending', 'expired'] as const)('keeps a turn open around its unanswered %s question', (askUserStatus) => {
    const [letter, reply] = turn('one');
    const question: ChatMessage = { clientId: 'q', role: 'ask_user', content: '', askUserRequestId: 'r', askUserStatus,
      askUserQuestions: [{ question: 'Continue?' }] as never, createdAt: '2026-12-01T09:00:30.000Z' };
    render(stream([...ask, letter!, question, reply!, ...turn('two')], { pendingAskUserRequestIds: new Set(['r']) }));
    expect(bars().map(bar => bar.textContent)).toEqual([expect.stringContaining('chat.silentTurns.title:1')]);
    expect(row('one-letter')).toBeTruthy();
    expect(row('one-reply')).toBeTruthy();
    expect(row('two-letter')).toBeNull();
  });

  it('keeps an earlier turn open when only the history snapshot still holds its unanswered question', async () => {
    const [letter, reply] = turn('one');
    const question = { clientId: 'q', role: 'ask_user', content: '', askUserRequestId: 'r', askUserStatus: 'expired',
      askUserQuestions: [{ question: 'Continue?' }], createdAt: '2026-12-01T09:00:30.000Z' } as unknown as ChatMessage;
    const loaded = turn('two');
    const rows = [letter!, question, reply!, ...loaded].map((message, index) => ({ ...message, id: `${index + 1}` })) as HistoryChatMessage[];
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: projectHistoryView(rows, false), hasMore: false, nextCursor: null }),
      details: vi.fn(), expanded: async () => undefined,
    });
    await view.refresh();
    const { items } = buildMessageStreamRenderProjection({
      historyView: view, historySnapshot: view.getSnapshot(), historyLiveMessages: loaded as HistoryChatMessage[], isSessionStreaming: false,
      generatedFilesItemCache: new Map(), renderOptions: { sessionId: 'silent', botSessionId: 'silent', pendingAskUserRequestIds: new Set(['r']) },
      buildRaw: () => ({ items: [], singleResultMap: new Map() }),
    });
    const folded = projectSilentTurns(items, new Set(), createSilentTurnGate()).items;
    expect(folded.map(item => item.key)).toEqual(['msg-one-letter', 'msg-one-reply', 'silent-turns-two-letter']);
    view.setActive(false);
  });

  it('shows one row for neighbouring turns and opens every original row in place', async () => {
    render(stream([...ask, ...turn('one'), ...turn('two')]));
    expect(bars().map(bar => bar.textContent)).toEqual([expect.stringContaining('chat.silentTurns.title:2')]);
    expect(bars()[0]!.textContent).toContain('Filed two');
    expect(row('answer')).toBeTruthy();
    expect(row('one-letter')).toBeNull();
    fireEvent.click(bars()[0]!);
    for (const id of ['one-letter', 'one-reply', 'two-letter', 'two-reply']) expect(row(id)).toBeTruthy();
    expect(bars()[0]!.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(bars()[0]!);
    await waitFor(() => expect(row('one-letter')).toBeNull());
  });

  it('stays open when older and newer turns join the row', () => {
    const view = render(stream([...ask, ...turn('two')]));
    fireEvent.click(bars()[0]!);
    view.rerender(stream([...ask, ...turn('one'), ...turn('two'), ...turn('three')]));
    expect(bars()).toHaveLength(1);
    expect(bars()[0]!.getAttribute('aria-expanded')).toBe('true');
    for (const id of ['one-reply', 'two-reply', 'three-reply']) expect(row(id)).toBeTruthy();
  });

  it('opens the row for a jump to a message inside it', () => {
    const messages = [...ask, ...turn('one'), ...turn('two')];
    const view = render(stream(messages));
    expect(row('one-reply')).toBeNull();
    view.rerender(stream(messages, { focusMessageClientId: 'one-reply', focusMessageRequestId: 1 }));
    expect(row('one-reply')).toBeTruthy();
    expect(bars()[0]!.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(bars()[0]!);
    expect(bars()[0]!.getAttribute('aria-expanded')).toBe('false');
  });

  it('folds a turn that finished on screen once its silence arrives', async () => {
    const view = render(stream([...ask, ...turn('one', false)]));
    expect(row('one-reply')).toBeTruthy();
    expect(bars()).toHaveLength(0);
    await act(async () => { view.rerender(stream([...ask, ...turn('one')])); });
    await waitFor(() => expect(row('one-reply')).toBeNull());
    expect(bars()).toHaveLength(1);
  });

  it('leaves a letter alone while it is being read and folds the turn once the letter is closed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const view = render(stream([...ask, ...turn('one', false)]));
      const toggle = () => fireEvent.click(row('one-letter')!.querySelector('button[aria-expanded]')!);
      toggle();
      await act(async () => { view.rerender(stream([...ask, ...turn('one')])); });
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(bars()).toHaveLength(0);
      expect(row('one-letter')).toBeTruthy();
      toggle();
      await act(async () => { vi.advanceTimersByTime(1000); });
      await act(() => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); }));
      expect(bars()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves only the user message and its topic when the companion answered in the topic', () => {
    render(streamWithTopics([...ask, person(), ...sentTo('topic'), ...silence], { person: 'topic' }));
    expect(row('person')!.textContent).toContain('Sort the demo notes');
    expect(topicEntry('person')).toBeTruthy();
    expect(taskCards()).toBe(0);
    expect(processRows()).toBe(0);
    expect(bars()).toHaveLength(1);
    fireEvent.click(bars()[0]!);
    expect(taskCards()).toBe(1);
    expect(processRows()).toBe(1);
  });

  it('folds the same turn when it is read back from saved messages', () => {
    const saved = mapServerMessages([{ id: 'person', clientId: 'person', sessionId: 'silent', role: 'user', content: 'Sort the demo notes',
      toolUseId: null, agentMeta: { turnSilenced: true, delivery: 'turn' }, createdAt: at(0) } as never]);
    render(streamWithTopics([...ask, ...saved, ...sentTo('topic'), ...silence], { person: 'topic' }));
    expect(topicEntry('person')).toBeTruthy();
    expect(bars()).toHaveLength(1);
    expect(taskCards()).toBe(0);
  });

  it('renders without topics or a session', () => {
    render(stream(ask, { sessionId: undefined, foldsSilentTurns: false }));
    expect(row('answer')).toBeTruthy();
  });

  it('shows a background turn whose message to a task was refused', () => {
    render(stream([...ask, turn('one')[0]!, ...refused, ...silence]));
    expect(bars()).toHaveLength(0);
  });

  it('keeps the entry of a topic the companion opened itself', () => {
    render(streamWithTopics([...ask, person(), said(ANCHOR, 'Demo notes', 3, { turnCompleted: true }), ...sentTo('topic'), ...silence], { [ANCHOR]: 'topic' }));
    expect(row('person')).toBeTruthy();
    expect(row(ANCHOR)!.textContent).toContain('Demo notes');
    expect(topicEntry(ANCHOR)).toBeTruthy();
    expect(taskCards()).toBe(0);
    expect(processRows()).toBe(0);
    expect(bars()).toHaveLength(1);
  });

  it.each<[string, ChatMessage[], Record<string, string>]>([
    ['an answer before the silence', [person(), ...sentTo('topic'), said('text', 'It is on Friday.', 9), ...silence], { person: 'topic' }],
    ['a finished answer', [person(), ...sentTo('topic'), ...silence, said('text', 'It is on Friday.', 15, { turnCompleted: true })], { person: 'topic' }],
    ['a real task', [person(), ...sentTo('topic'), ...sentTo('other', 'created'), ...silence], { person: 'topic' }],
    ['a dispatch that did not arrive', [person(), ...sentTo('topic'), ...refused, ...silence], { person: 'topic' }],
    ['a topic whose entry is missing', [person(), ...sentTo('topic'), ...silence], {}],
    ['a topic of an earlier message', [person(), ...sentTo('topic'), ...silence], { ask: 'topic' }],
    ['an error', [person(), ...sentTo('topic'), { clientId: 'text', role: 'error', content: 'Connection lost', createdAt: at(15) }], { person: 'topic' }],
  ])('shows a turn of the user in full with %s', (_name, messages, topics) => {
    render(streamWithTopics([...ask, ...messages], topics));
    expect(bars()).toHaveLength(0);
    expect(row('person')).toBeTruthy();
    if (messages.some(message => message.clientId === 'text')) {
      expect(document.body.textContent).toMatch(/It is on Friday|errorBanner/);
    } else expect(taskCards()).toBe(1);
  });

  it.each([
    ['passing a letter on', sentTo('existing'), 1],
    ['starting a new task', sentTo('fresh', 'created'), 0],
  ])('treats a silenced background turn %s', (_name, sent, expected) => {
    render(stream([...ask, turn('one')[0]!, ...sent, ...silence]));
    expect(bars()).toHaveLength(expected);
    expect(taskCards()).toBe(1 - expected);
  });

  it('keeps a topic entry that a background turn posted', () => {
    render(streamWithTopics([...ask, turn('one')[0]!, said(ANCHOR, 'Demo notes', 3, { turnCompleted: true }), ...sentTo('topic'), ...silence], { [ANCHOR]: 'topic' }));
    expect(topicEntry(ANCHOR)).toBeTruthy();
    expect(bars()).toHaveLength(1);
    expect(taskCards()).toBe(0);
  });

  it.each([
    ['a topic or ordinary chat', { foldsSilentTurns: false }],
    ['a task view', { simplifiedBotConversation: false }],
  ])('shows every turn in %s', (_name, props) => {
    render(stream([...ask, ...turn('one')], props));
    expect(bars()).toHaveLength(0);
    expect(row('one-letter')).toBeTruthy();
  });

  it('shows every turn while messages are being picked for sharing', async () => {
    render(stream([...ask, ...turn('one')]));
    expect(bars()).toHaveLength(1);
    await act(async () => { shareSelectionStore.enter('silent'); });
    expect(bars()).toHaveLength(0);
    expect(row('one-reply')).toBeTruthy();
  });
});
