// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  getMany: vi.fn(),
  update: vi.fn(),
  getProfile: vi.fn(),
  toastError: vi.fn(),
  openTab: vi.fn(),
  profiles: [] as unknown[],
  patched: new Set<(payload: unknown, stamp?: unknown) => void>(),
  hidden: new Set<(hidden: boolean) => void>(),
  t: (key: string) => key,
  threadList: { threads: new Map(), unavailable: false, reload: () => undefined, readVersion: 0 },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: h.t, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('react-router-dom', () => ({
  useLocation: () => ({ key: 'default', state: null }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));
vi.mock('@/lib/toast', () => ({ toast: { error: h.toastError, warning: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/makerTransport', () => ({ regenerateSessionTitleFor: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { getSnapshot: () => ({ messages: [] }) } }));
vi.mock('@/features/right-sidebar/lib/openTopicTab', () => ({ openDmThreadTab: h.openTab }));
vi.mock('../botStore', () => ({ useBotProfiles: () => h.profiles, hasLoadedBotProfiles: () => true }));
vi.mock('../botDmThreads', () => ({
  isBotDmThreadUnread: () => false,
  isDmThreadUnavailable: () => false,
  useBotDmThreadList: () => h.threadList,
}));
vi.mock('../BotDmThreadViews', () => ({ BotDmThreadPanel: () => null }));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { RightSidebarHostProvider } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { BotDmPinnedTopics } from '../BotDmPinnedTopics';
import { BotDmThreadHost } from '../BotDmThreadHost';
import { useBotDmThreads } from '../botDmThreadsContext';

const PIN = 'ccAgent.sidebar.sessionMenu.pin';
const UNPIN = 'ccAgent.sidebar.sessionMenu.unpin';
const at = (day: string) => `2026-12-${day}T00:00:00.000Z`;
let owner = 0;
let pins: Record<string, string | null>;
let topics: Array<Record<string, unknown>>;

const topic = (id: string, title: string, updatedAt: number, extra: Record<string, unknown> = {}) => ({
  id, title, role: 'thread', status: 'active', updatedAt, threadRoot: { rootSessionId: 'chat', rootClientId: `root-${id}` }, ...extra,
});
const row = (id: string) => ({
  id, title: String(topics.find((entry) => entry.id === id)?.title ?? id), workingDir: null, model: 'model', status: 'active',
  agentKind: 'codex', createdAt: at('01'), updatedAt: at('01'), pinnedAt: pins[id] ?? null,
});

function publish(next: Array<Record<string, unknown>>) {
  topics = next;
  h.profiles = [{ id: 'bot', sessions: next }];
  h.getProfile.mockResolvedValue({ id: 'bot', sessions: next });
}
function push(sessionId: string, patch: Record<string, unknown>) {
  act(() => h.patched.forEach((listener) => listener({ sessionId, patch })));
}
function Chat() {
  const threads = useBotDmThreads();
  return <>
    <button type="button" onClick={threads?.toggleIndex}>Topics</button>
    {threads?.pinned && threads.pinned.topics.length > 0
      ? <BotDmPinnedTopics pinned={threads.pinned} openRootClientId={threads.openRootClientId} /> : null}
  </>;
}
const view = () => (
  <RightSidebarHostProvider value={{ isCollapsed: () => true, setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn() }}>
    <BotDmThreadHost enabled bot={{ id: 'bot', name: 'Cindy' }} rootSessionId="chat" mentions={[]}><Chat /></BotDmThreadHost>
  </RightSidebarHostProvider>
);
const settle = () => act(async () => { for (let turn = 0; turn < 40; turn += 1) await Promise.resolve(); });
const pills = () => screen.queryAllByTestId('bot-pinned-topic').map((pill) => pill.textContent);
const rows = () => [...document.querySelectorAll('[data-topic-session]')].map((entry) => entry.getAttribute('data-topic-session'));
const pinButton = (id: string) => document.querySelector<HTMLButtonElement>(`[data-topic-pin="${id}"]`)!;
const openList = async () => {
  fireEvent.click(screen.getByText('Topics'));
  await waitFor(() => expect(rows().length).toBeGreaterThan(0));
};

beforeEach(() => {
  owner += 1;
  setDataOwnerGeneration(`pin-owner-${owner}`);
  pins = {};
  for (const mock of [h.toastError, h.openTab, h.getProfile]) mock.mockReset();
  h.patched.clear();
  h.hidden.clear();
  publish([topic('a', 'First', 1000), topic('b', 'Second', 2000), topic('c', 'Third', 3000, { unreadCount: 2 })]);
  h.getMany.mockReset().mockImplementation(async (ids: string[]) => ids.map(row));
  h.update.mockReset().mockImplementation(async (id: string, patch: { pinnedAt: string | null }) => {
    pins[id] = patch.pinnedAt;
    return { ...row(id), ...patch };
  });
  const subscribe = <T,>(set: Set<T>) => (listener: T) => { set.add(listener); return () => set.delete(listener); };
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    localDb: {
      sessions: { getMany: h.getMany, update: h.update },
      sessionsPush: { onPatched: subscribe(h.patched) },
      bots: { get: h.getProfile },
    },
    onWindowHiddenChange: subscribe(h.hidden),
  } });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('pinned topics beside the companion name', () => {
  it('shows them without opening the list and reads each topic once across messages and renames', async () => {
    pins = { a: at('05'), b: at('06') };
    const chat = render(view());
    await waitFor(() => expect(pills()).toEqual(['Second', 'First']));
    expect(h.getMany.mock.calls).toEqual([[['a', 'b', 'c']]]);
    publish([topic('a', 'Renamed', 9000, { unreadCount: 1 }), topic('b', 'Second', 2000), topic('c', 'Third', 3000)]);
    chat.rerender(view());
    expect(pills()).toEqual(['Second', 'Renamed']);
    const renamed = screen.getAllByTestId('bot-pinned-topic')[1]!;
    expect(within(renamed).getByRole('img', { name: 'bots.dmThread.newReply' })).toBeTruthy();
    await settle();
    expect(h.getMany).toHaveBeenCalledTimes(1);
    publish([...topics, topic('d', 'Fourth', 10_000)]);
    chat.rerender(view());
    await settle();
    expect(h.getMany.mock.calls.at(-1)).toEqual([['d']]);
    expect(h.getMany).toHaveBeenCalledTimes(2);
  });

  it('takes no space without a pin and leaves out topics that ended or belong to another chat', async () => {
    pins = { gone: at('05'), closed: at('05'), other: at('05') };
    publish([
      topic('gone', 'Gone', 1, { status: 'archived' }),
      topic('closed', 'Closed', 1, { threadLinkArchived: true }),
      topic('other', 'Other', 1, { threadRoot: { rootSessionId: 'elsewhere', rootClientId: 'root' } }),
      topic('a', 'First', 1),
    ]);
    render(view());
    await settle();
    expect(h.getMany.mock.calls).toEqual([[['a']]]);
    expect(screen.queryByTestId('bot-pinned-topics')).toBeNull();
  });

  it('opens the pinned topic itself', async () => {
    pins = { a: at('05') };
    render(view());
    fireEvent.click(await screen.findByRole('button', { name: 'First' }));
    expect(h.openTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sidebarSessionId: 'chat', rootSessionId: 'chat', rootClientId: 'root-a', threadSessionId: 'a', title: 'First',
    }));
  });

  it('follows a pin changed elsewhere and reads again when the window is shown', async () => {
    render(view());
    await settle();
    push('a', { pinnedAt: at('05') });
    expect(pills()).toEqual(['First']);
    push('a', { pinnedAt: null });
    expect(pills()).toEqual([]);
    expect(h.getMany).toHaveBeenCalledTimes(1);
    act(() => h.hidden.forEach((listener) => listener(true)));
    pins = { b: at('06') };
    act(() => h.hidden.forEach((listener) => listener(false)));
    await waitFor(() => expect(pills()).toEqual(['Second']));
    expect(h.getMany).toHaveBeenCalledTimes(2);
  });

  const showCollapsed = async () => {
    pins = { a: at('04'), b: at('05'), c: at('06') };
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.pinnedTopic && this.dataset.pinnedTopic !== 'c' ? 28 : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(100);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(60);
    render(view());
    return screen.findByRole('button', { name: 'ccAgent.sidebar.pinned · 2' });
  };

  it('collapses topics that do not fit and still opens them', async () => {
    const more = await showCollapsed();
    expect(screen.getAllByTestId('bot-pinned-topic').map((pill) => pill.classList.contains('invisible'))).toEqual([false, true, true]);
    fireEvent.keyDown(more, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'First' }));
    expect(h.openTab).toHaveBeenCalledWith(expect.objectContaining({ threadSessionId: 'a' }));
  });

  it('unpins a collapsed topic with a right click without opening any topic', async () => {
    const more = await showCollapsed();
    fireEvent.keyDown(more, { key: 'Enter' });
    const item = await screen.findByRole('menuitem', { name: 'First' });
    fireEvent.pointerDown(item, { button: 2 });
    fireEvent.contextMenu(item, { button: 2, clientX: 20, clientY: 20 });
    const unpin = await screen.findByRole('menuitem', { name: UNPIN });
    fireEvent.pointerUp(unpin, { button: 2 });
    expect(h.update).not.toHaveBeenCalled();
    expect(more.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(unpin);
    await settle();
    expect(h.update).toHaveBeenCalledExactlyOnceWith('a', { pinnedAt: null });
    expect(pills()).toEqual(['Third', 'Second']);
    expect(h.openTab).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByTestId('bot-pinned-topics-more'), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Second' }));
    expect(h.openTab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadSessionId: 'b' }));
  });

  it('opens no collapsed topic when a right press is released on another one', async () => {
    fireEvent.keyDown(await showCollapsed(), { key: 'Enter' });
    const first = await screen.findByRole('menuitem', { name: 'First' });
    fireEvent.pointerDown(first, { button: 2 });
    fireEvent.pointerUp(screen.getByRole('menuitem', { name: 'Second' }), { button: 2 });
    fireEvent.click(first, { ctrlKey: true });
    expect(h.openTab).not.toHaveBeenCalled();
  });
});

describe('pinning from the topic list', () => {
  it('puts a read pinned topic before unread ones without opening it', async () => {
    render(view());
    await openList();
    expect(rows()).toEqual(['c', 'b', 'a']);
    expect(pinButton('a').getAttribute('aria-label')).toBe(PIN);
    fireEvent.click(pinButton('a'));
    expect(rows()).toEqual(['a', 'c', 'b']);
    expect(pinButton('a').getAttribute('aria-label')).toBe(UNPIN);
    await settle();
    expect(pills()).toEqual(['First']);
    expect(h.update).toHaveBeenCalledExactlyOnceWith('a', { pinnedAt: expect.any(String) });
    expect(h.openTab).not.toHaveBeenCalled();
    expect(document.querySelector('[data-topic-unread]')?.textContent).toBe('2');
  });

  it('orders by the time the owner answers rather than the time it was pressed', async () => {
    pins = { b: at('10') };
    h.update.mockImplementation(async (id: string) => ({ ...row(id), pinnedAt: at('09') }));
    render(view());
    await openList();
    fireEvent.click(pinButton('a'));
    await settle();
    expect(rows()).toEqual(['b', 'a', 'c']);
  });

  it('keeps rename beside pin in the row menu and unpins from it', async () => {
    pins = { a: at('05') };
    render(view());
    await openList();
    await waitFor(() => expect(rows()[0]).toBe('a'));
    fireEvent.contextMenu(document.querySelector('[data-topic-session="a"]')!, { clientX: 20, clientY: 20 });
    expect(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.rename' })).toBeTruthy();
    fireEvent.click(screen.getByRole('menuitem', { name: UNPIN }));
    await settle();
    expect(rows()).toEqual(['c', 'b', 'a']);
    expect(h.update).toHaveBeenCalledExactlyOnceWith('a', { pinnedAt: null });
  });

  it('goes back and says so when saving fails', async () => {
    h.update.mockRejectedValue(new Error('refused'));
    render(view());
    await openList();
    fireEvent.click(pinButton('a'));
    expect(rows()[0]).toBe('a');
    await settle();
    expect(rows()).toEqual(['c', 'b', 'a']);
    expect(pills()).toEqual([]);
    expect(h.toastError).toHaveBeenCalledExactlyOnceWith('ccAgent.sidebar.pinFailed');
  });

  it('saves quick presses one at a time and ends on the last one', async () => {
    const first = Promise.withResolvers<void>();
    h.update.mockImplementationOnce(async (id: string, patch: { pinnedAt: string }) => {
      await first.promise;
      pins[id] = patch.pinnedAt;
      return row(id);
    });
    render(view());
    await openList();
    fireEvent.click(pinButton('a'));
    fireEvent.click(pinButton('a'));
    fireEvent.click(pinButton('a'));
    fireEvent.click(pinButton('a'));
    expect(pinButton('a').getAttribute('aria-label')).toBe(PIN);
    expect(h.update).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve());
    await settle();
    expect(h.update.mock.calls.map(([, patch]) => (patch as { pinnedAt: string | null }).pinnedAt === null)).toEqual([false, true]);
    expect(rows()).toEqual(['c', 'b', 'a']);
  });

  it('checks the owner again when someone else changed the pin while it was being saved', async () => {
    const answer = Promise.withResolvers<unknown>();
    h.update.mockReturnValue(answer.promise);
    render(view());
    await openList();
    await settle();
    fireEvent.click(pinButton('a'));
    push('a', { pinnedAt: at('05') });
    push('a', { pinnedAt: null });
    await act(async () => answer.resolve({ ...row('a'), pinnedAt: at('05') }));
    await settle();
    expect(rows()).toEqual(['c', 'b', 'a']);
    expect(pills()).toEqual([]);
  });

  it('ignores a list read that started before the pin was saved', async () => {
    const early = Promise.withResolvers<unknown[]>();
    h.getMany.mockReturnValueOnce(early.promise);
    render(view());
    await openList();
    fireEvent.click(pinButton('a'));
    await settle();
    await act(async () => early.resolve(['a', 'b', 'c'].map((id) => ({ ...row(id), pinnedAt: null }))));
    await settle();
    expect(rows()).toEqual(['a', 'c', 'b']);
    expect(pills()).toEqual(['First']);
  });
});

describe('names of pinned topics', () => {
  const longName = '冬日萝卜排骨汤的食材清单和分步做法，包含火候、调味和保存时间';
  const rename = async (id: string, title: string) => {
    fireEvent.contextMenu(document.querySelector(`[data-topic-session="${id}"]`)!, { clientX: 20, clientY: 20 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'ccAgent.sidebar.sessionMenu.rename' }));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: title } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.save' }));
  };
  const answerRename = (answer: (id: string, title: string) => unknown) => {
    const save = h.update.getMockImplementation()!;
    h.update.mockImplementation(async (id: string, patch: { title?: string }) =>
      patch.title === undefined ? save(id, patch) : answer(id, patch.title));
  };
  const pinAll = async () => {
    for (const id of ['c', 'b', 'a']) {
      fireEvent.click(pinButton(id));
      await settle();
    }
  };

  it('shows a topic renamed in the list and pinned last under its new name, also after coming back', async () => {
    answerRename((id, title) => ({ ...row(id), title }));
    const chat = render(view());
    await openList();
    await rename('a', longName);
    await settle();
    await pinAll();
    fireEvent.click(screen.getByText('Topics'));
    await settle();
    expect(rows()).toEqual([]);
    expect(pills().sort()).toEqual(['Second', 'Third', longName].sort());
    chat.unmount();
    render(view());
    await waitFor(() => expect(pills().sort()).toEqual(['Second', 'Third', longName].sort()));
    expect(h.getMany.mock.calls.every(([ids]) => (ids as string[]).length === 3)).toBe(true);
  });

  it('follows a later rename and is not taken back by an earlier copy of the companion', async () => {
    pins = { a: at('05') };
    const chat = render(view());
    await waitFor(() => expect(pills()).toEqual(['First']));
    push('a', { title: 'Second name' });
    push('a', { title: 'Third name' });
    expect(pills()).toEqual(['Third name']);
    publish(topics.map((entry) => entry.id === 'a' ? { ...entry, title: 'Second name' } : entry));
    chat.rerender(view());
    await settle();
    expect(pills()).toEqual(['Third name']);
  });

  it.each(['saved', 'refused'])('pins a topic whose new name is still being saved and settles once it is %s', async (outcome) => {
    const answer = Promise.withResolvers<unknown>();
    answerRename(() => answer.promise);
    render(view());
    await openList();
    await rename('a', longName);
    fireEvent.click(pinButton('a'));
    await settle();
    expect(pills()).toEqual([longName]);
    await act(async () => {
      if (outcome === 'saved') answer.resolve({ ...row('a'), title: longName });
      else answer.reject(new Error('refused'));
    });
    await settle();
    expect(pills()).toEqual([outcome === 'saved' ? longName : 'First']);
  });

  it('remembers a new name among many topics when another one is started', async () => {
    const many = Array.from({ length: 70 }, (_, index) => topic(`t${index}`, `Topic ${index}`, index));
    publish(many);
    const chat = render(view());
    await settle();
    push('t0', { title: longName });
    publish([...many, topic('started', 'Started', 100)]);
    chat.rerender(view());
    await settle();
    push('t0', { pinnedAt: at('05') });
    expect(pills()).toEqual([longName]);
  });
});
