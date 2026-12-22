// @vitest-environment jsdom
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from "@/cindy-brain/PluginUiContributions";
import { act, cleanup, fireEvent, render as renderUI, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ChatReactionReads, createDesktopRecentGroupReactions, useChatReactions } from '../useChatReactions';
import { GroupReactionFixture } from './GroupReactionFixture';
import type { BotGroupMemberView, BotGroupMessageView, ChatReactor } from '../../../../shared/botGroupChat';

const mocks = vi.hoisted(() => ({ react: vi.fn(), reactors: vi.fn(), reactorsPage: vi.fn(), ownerCurrent: true }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' },
  t: (key: string, o?: Record<string, unknown>) => {
    const name = key.replace('bots.groupChat.server.', '');
    if (name === 'reactorSelf') return 'You';
    if (name === 'reactorFormer') return `${o?.name} (left)`;
    if (name === 'reactorsUnavailable') return `${o?.count} unavailable`;
    if (name === 'reactionTotal') return `${o?.emoji} · ${o?.count} reactions`;
    if (name === 'reactionCount') return `${o?.emoji} · ${o?.count}`;
    if (name === 'reactionPeople') return `${o?.count} reactions`;
    if (name === 'reactorsRemaining') return `and ${o?.count} more`;
    if (name === 'reactionWho') return `${o?.emoji} · ${o?.count}: ${o?.names}`;
    return name;
  } }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/contexts/dataOwnerGeneration', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/contexts/dataOwnerGeneration')>();
  return { ...original, isDataOwnerGenerationCurrent: (owner: ReturnType<typeof original.getDataOwnerGeneration>) =>
    mocks.ownerCurrent && original.isDataOwnerGenerationCurrent(owner) };
});

const reactor = (actorId: string, name: string | null, extra: Partial<ChatReactor> = {}): ChatReactor =>
  ({ actorId, name, isSelf: false, formerMember: false, ...extra });
const member = (actorId: string, name: string, avatarUrl: string | null = null) =>
  ({ actorId, botId: actorId, name, avatar: '', avatarUrl, avatarColor: 'violet', status: 'active' }) as BotGroupMemberView;
const members = [
  member('a', 'Dash', 'https://example.test/dash.png'),
  member('c1', 'Cindy (Chris)', 'https://example.test/cindy-chris.png'),
  member('c2', 'Cindy (Dana)', 'https://example.test/cindy-dana.png'),
  member('z2', 'Zoe', 'https://example.test/other-zoe.png'),
  member('z', 'Zoe'),
];
const message = (reactions: BotGroupMessageView['reactions']) =>
  ({ id: 'root', authorName: 'Human', content: 'Root', reactions }) as BotGroupMessageView;
const actions = (reactions: BotGroupMessageView['reactions'], props: {
  reactionReads?: ChatReactionReads; onChanged?: () => void; groupId?: string;
} = {}) =>
  <GroupReactionFixture pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} shareScope="group:room" groupId="room" message={message(reactions)} members={members} onChanged={vi.fn()} {...props} />;
const render = (ui: ReactNode) => {
  const view = renderUI(<Tooltip.Provider>{ui}</Tooltip.Provider>);
  return { ...view, rerender: (next: ReactNode) => view.rerender(<Tooltip.Provider>{next}</Tooltip.Provider>) };
};
const badge = () => screen.getByRole('button', { name: /^👍 · / });
const avatars = () => badge().querySelector('[data-testid="reaction-avatars"]');
const images = () => [...badge().querySelectorAll('img')].map(img => img.getAttribute('src'));

beforeEach(() => {
  vi.clearAllMocks(); mocks.ownerCurrent = true;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  mocks.react.mockResolvedValue({ ok: true });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { chatServer: mocks } } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('puts the latest addition first and keeps that order through timeline echoes', async () => {
  const initial = ['👍', '❤️'].map(emoji => ({ emoji, count: 1, me: false }));
  const reads = new ChatReactionReads();
  const { result, rerender } = renderHook(({ row }) => useChatReactions('room', row, vi.fn(), reads),
    { initialProps: { row: message(initial) } });
  const order = () => result.current.reactions.map(r => r.emoji);
  await act(() => result.current.toggle('🎉'));
  await act(() => result.current.toggle('😂'));
  expect(order()).toEqual(['😂', '🎉', '👍', '❤️']);
  const synced = message([...initial, ...['🎉', '😂'].map(emoji => ({ emoji, count: 1, me: true }))]);
  act(() => { rerender({ row: synced }); reads.beginRead()([synced]); });
  expect(order()).toEqual(['😂', '🎉', '👍', '❤️']);
  await act(() => result.current.toggle('❤️'));
  expect(order()).toEqual(['❤️', '😂', '🎉', '👍']);
  await act(() => result.current.toggle('😂'));
  expect(order()).toEqual(['❤️', '🎉', '👍']);
  rerender({ row: message([...synced.reactions!, { emoji: '🔥', count: 1, me: false }]) });
  expect(order()).toEqual(['🔥', '❤️', '🎉', '👍']);
  expect(mocks.react).toHaveBeenCalledTimes(4);
});

it('orders six quick reactions after a clock rollback, even when writes finish out of order', async () => {
  const key = 'cindy.group-reactions.recent.v1.quick-reaction-owner';
  const ahead = Date.now() + 86_400_000;
  localStorage.setItem(key, JSON.stringify(['👍', '❤️', '😂', '🎉', '👀', '🙏'].map((emoji, i) => ({ emoji, usedAt: ahead - i }))));
  setDataOwnerGeneration('quick-reaction-owner');
  try {
    render(<>{actions([])}{actions([], { groupId: 'other-room' })}</>);
    const triggers = screen.getAllByRole('button', { name: 'addReaction' });
    const select = (index: number, emoji: string) => {
      fireEvent.click(triggers[index]!);
      fireEvent.click(screen.getByRole('button', { name: emoji }));
    };
    let finishFirst!: (result: { ok: true }) => void;
    mocks.react.mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }));
    select(0, '🎉');
    select(1, '👀');
    await act(async () => finishFirst({ ok: true }));
    mocks.react.mockResolvedValueOnce({ ok: false });
    select(0, '🙏');
    await act(async () => {});
    fireEvent.click(triggers[1]!);
    const order = () => Array.from(screen.getByRole('dialog').querySelectorAll('button[aria-pressed]'),
      button => button.getAttribute('aria-label'));
    await waitFor(() => expect(order()).toEqual(['👀', '🎉', '👍', '❤️', '😂', '🙏']));
    act(() => setDataOwnerGeneration('another-quick-reaction-owner'));
    expect(order()).toEqual(['👍', '❤️', '😂', '🎉', '👀', '🙏']);
  } finally {
    localStorage.removeItem(key);
    act(() => setDataOwnerGeneration(null));
  }
});

it.each(['in order', 'reversed', 'concurrent'])('restores cross-window tap order after a clock rollback with %s receipts', async receipts => {
  const locks = new Map<string, Promise<unknown>>();
  vi.stubGlobal('navigator', { locks: { request<T>(key: string, write: () => Promise<T>) {
    const operation = (locks.get(key) ?? Promise.resolve()).then(write);
    locks.set(key, operation);
    return operation;
  } } });
  const firstWindow = createDesktopRecentGroupReactions();
  const secondWindow = createDesktopRecentGroupReactions();
  const owner = 'quick-reaction-windows-' + receipts;
  const key = 'cindy.group-reactions.recent.v1.' + encodeURIComponent(owner);
  localStorage.setItem(key, JSON.stringify([{ emoji: '💯', usedAt: 2000 }]));
  await Promise.all([firstWindow.load(owner), secondWindow.load(owner)]);
  const now = vi.spyOn(Date, 'now');
  try {
    now.mockReturnValue(1000);
    const first = firstWindow.addition(owner, '🌱');
    now.mockReturnValue(1100);
    const second = secondWindow.addition(owner, '🚀');
    if (receipts === 'concurrent') await Promise.all([first(), second()]);
    else {
      for (const accept of receipts === 'reversed' ? [second, first] : [first, second]) await accept();
    }
    const reopened = createDesktopRecentGroupReactions();
    await reopened.load(owner);
    expect(reopened.choices(owner).slice(0, 3)).toEqual(['🚀', '🌱', '💯']);
  } finally {
    now.mockRestore();
    localStorage.removeItem(key);
    localStorage.removeItem(key + '/order');
  }
});

it('keeps the accepted addition when leaving a group discards a queued undo', async () => {
  setDataOwnerGeneration('quick-reaction-navigation');
  try {
    let accept!: () => void;
    mocks.react.mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve({ ok: true }); }));
    const view = render(actions([]));
    fireEvent.click(screen.getByRole('button', { name: 'addReaction' }));
    fireEvent.click(screen.getByRole('button', { name: '🎉' }));
    fireEvent.click(screen.getByRole('button', { name: '🎉 · 1' }));
    view.unmount();
    await act(async () => accept());
    expect(mocks.react.mock.calls.map(([request]) => request.present)).toEqual([true]);
    render(actions([], { groupId: 'next-room' }));
    fireEvent.click(screen.getByRole('button', { name: 'addReaction' }));
    expect(screen.getByRole('dialog').querySelector('button[aria-pressed]')?.getAttribute('aria-label')).toBe('🎉');
  } finally {
    act(() => setDataOwnerGeneration(null));
  }
});

describe('reaction avatars', () => {
  it('shows a few reactors as avatars without hovering, matched to members by actor ID', async () => {
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [
      reactor('c2', 'Cindy (Dana)'), reactor('a', 'Dash', { isSelf: true }), reactor('c1', 'Cindy (Chris)'),
    ] });
    render(actions([{ emoji: '👍', count: 3, me: true }]));
    expect(mocks.reactorsPage).toHaveBeenCalledWith({ groupId: 'room', messageId: 'root', emoji: '👍' });
    await waitFor(() => expect(images()).toEqual([
      'https://example.test/dash.png', 'https://example.test/cindy-chris.png', 'https://example.test/cindy-dana.png',
    ]));
    expect(badge().getAttribute('aria-label')).toBe('👍 · 3: You, Cindy (Chris), and Cindy (Dana)');
    expect(badge().textContent).not.toContain('3');
    expect(mocks.react).not.toHaveBeenCalled();
  });

  it('reads only once a badge is near the viewport, and not again for an unchanged reaction', async () => {
    const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) { observers.push(callback); }
      observe() {} disconnect() {}
    });
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [reactor('z', 'Zoe')] });
    render(actions([{ emoji: '👍', count: 1, me: false }]));
    expect(avatars()?.children).toHaveLength(1);
    expect(mocks.reactorsPage).not.toHaveBeenCalled();
    act(() => observers.forEach(notify => notify([{ isIntersecting: true }])));
    await waitFor(() => expect(badge().getAttribute('aria-label')).toBe('👍 · 1: Zoe'));
    act(() => observers.forEach(notify => notify([{ isIntersecting: false }])));
    act(() => observers.forEach(notify => notify([{ isIntersecting: true }])));
    expect(mocks.reactorsPage).toHaveBeenCalledTimes(1);
  });

  it('keeps the count above the avatar limit and reads nothing', () => {
    render(actions([{ emoji: '👍', count: 4, me: false }]));
    expect(badge().textContent).toBe('👍4');
    expect(avatars()).toBeNull();
    expect(mocks.reactorsPage).not.toHaveBeenCalled();
  });

  it('reserves one slot per reactor while loading and falls back to the count if the read fails', async () => {
    let resolve!: (value: unknown) => void;
    mocks.reactorsPage.mockImplementation(() => new Promise(r => { resolve = r; }));
    render(actions([{ emoji: '👍', count: 2, me: false }]));
    expect(avatars()?.children).toHaveLength(2);
    await act(async () => { resolve({ ok: false, errorCode: 'REQUEST_FAILED' }); });
    expect(avatars()).toBeNull();
    expect(badge().textContent).toBe('👍2');
    expect(badge().getAttribute('aria-label')).toBe('👍 · 2');
  });

  it('keeps the count while the list disagrees with it, never showing a partial set of faces', async () => {
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [reactor('z', 'Zoe')] });
    render(actions([{ emoji: '👍', count: 2, me: false }]));
    await waitFor(() => expect(badge().textContent).toBe('👍2'));
    expect(images()).toEqual([]);
  });

  it('shows plain names for former members and counts unresolved names', async () => {
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [reactor('x', null), reactor('f', 'Ada', { formerMember: true }), reactor('z', 'Zoe')] });
    render(actions([{ emoji: '👍', count: 3, me: false }]));
    await waitFor(() => expect(badge().getAttribute('aria-label')).toBe('👍 · 3: Zoe, Ada, and 1 unavailable'));
    expect(images()).toEqual([]);
    expect(avatars()?.textContent).toBe('ZA?');
  });

  it('re-reads after a live change and never shows reactors from an earlier state', async () => {
    let resolveFirst!: (value: unknown) => void;
    mocks.reactorsPage.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ ok: true, reactors: [reactor('a', 'Dash', { isSelf: true }), reactor('z', 'Zoe')] });
    const view = render(actions([{ emoji: '👍', count: 1, me: false }]));
    view.rerender(actions([{ emoji: '👍', count: 2, me: true }]));
    await waitFor(() => expect(badge().getAttribute('aria-label')).toBe('👍 · 2: You and Zoe'));
    await act(async () => { resolveFirst({ ok: true, reactors: [reactor('z', 'Zoe')] }); });
    expect(badge().getAttribute('aria-label')).toBe('👍 · 2: You and Zoe');
    expect(mocks.reactorsPage).toHaveBeenCalledTimes(2);
  });

  it('re-reads when who reacted changes but the count does not', async () => {
    mocks.reactorsPage.mockResolvedValueOnce({ ok: true, reactors: [reactor('z', 'Zoe')] })
      .mockResolvedValueOnce({ ok: true, reactors: [reactor('c1', 'Cindy (Chris)')] });
    const view = render(<GroupReactionFixture pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} shareScope="group:room" groupId="room" members={members} onChanged={vi.fn()}
      reactionRevision={3} message={message([{ emoji: '👍', count: 1, me: false }])} />);
    await waitFor(() => expect(badge().getAttribute('aria-label')).toBe('👍 · 1: Zoe'));
    view.rerender(<GroupReactionFixture pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} shareScope="group:room" groupId="room" members={members} onChanged={vi.fn()}
      reactionRevision={4} message={message([{ emoji: '👍', count: 1, me: false }])} />);
    await waitFor(() => expect(badge().getAttribute('aria-label')).toBe('👍 · 1: Cindy (Chris)'));
    expect(images()).toEqual(['https://example.test/cindy-chris.png']);
  });

  it('keeps the name of a reactor who left after the read, without another read', async () => {
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [reactor('z', 'Zoe')] });
    const view = render(actions([{ emoji: '👍', count: 1, me: false }]));
    await waitFor(() => expect(badge().getAttribute('aria-label')).toBe('👍 · 1: Zoe'));
    view.rerender(<GroupReactionFixture pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} shareScope="group:room" groupId="room" members={members.filter(m => m.actorId !== 'z')}
      onChanged={vi.fn()} message={message([{ emoji: '👍', count: 1, me: false }])} />);
    expect(badge().getAttribute('aria-label')).toBe('👍 · 1: Zoe');
    expect(mocks.reactorsPage).toHaveBeenCalledTimes(1);
  });

  it('follows member renames without another read', async () => {
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [reactor('z', 'Zoe')] });
    const view = render(actions([{ emoji: '👍', count: 1, me: false }]));
    await waitFor(() => expect(badge().getAttribute('aria-label')).toBe('👍 · 1: Zoe'));
    const renamed = members.map(m => m.actorId === 'z' ? { ...m, name: 'Zoey' } : m);
    view.rerender(<GroupReactionFixture pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} shareScope="group:room" groupId="room" members={renamed} onChanged={vi.fn()}
      message={message([{ emoji: '👍', count: 1, me: false }])} />);
    expect(badge().getAttribute('aria-label')).toBe('👍 · 1: Zoey');
    expect(mocks.reactorsPage).toHaveBeenCalledTimes(1);
  });

  it('keeps click as the toggle', async () => {
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [reactor('a', 'Dash', { isSelf: true })] });
    render(actions([{ emoji: '👍', count: 1, me: true }]));
    await waitFor(() => expect(images()).toHaveLength(1));
    fireEvent.click(badge());
    await waitFor(() => expect(mocks.react).toHaveBeenCalledWith({ groupId: 'room', messageId: 'root', emoji: '👍', present: false }));
  });

  it.each(['rejection', 'error response'])('keeps a failed choice until a later read of that message (%s)', async failure => {
    const reads = new ChatReactionReads();
    const props = { reactionReads: reads, onChanged: vi.fn() };
    let fail!: () => void;
    mocks.react.mockImplementationOnce(() => new Promise((resolve, reject) => {
      fail = failure === 'rejection' ? () => reject(new Error('offline')) : () => resolve({ ok: false, errorCode: 'SERVICE_ERROR' });
    }));
    const view = render(actions([{ emoji: '👍', count: 4, me: false }], props));
    fireEvent.click(badge());
    expect(badge().textContent).toBe('👍5');
    const olderRead = reads.beginRead();
    view.rerender(actions([{ emoji: '👍', count: 5, me: false }], props));
    await act(async () => fail());
    vi.useFakeTimers();
    try {
      act(() => {
        vi.advanceTimersByTime(60_000);
        olderRead([{ id: 'root' }]);
        reads.beginRead()([{ id: 'another-message' }]);
      });
      expect(badge().getAttribute('aria-pressed')).toBe('true');
      expect(badge().textContent).toBe('👍6');
      act(() => reads.beginRead()([{ id: 'root' }]));
      expect(badge().getAttribute('aria-pressed')).toBe('false');
      expect(badge().textContent).toBe('👍5');
      expect(mocks.react).toHaveBeenCalledTimes(1);
      expect(props.onChanged).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each([2, 3])('sends only the latest distinct choice after %i quick taps during an outage', async taps => {
    let fail!: () => void;
    mocks.react.mockImplementationOnce(() => new Promise(resolve => { fail = () => resolve({ ok: false }); }))
      .mockResolvedValue({ ok: false });
    const props = { reactionReads: new ChatReactionReads(), onChanged: vi.fn() };
    render(actions([{ emoji: '👍', count: 4, me: false }], props));
    for (let tap = 0; tap < taps; tap++) fireEvent.click(badge());
    expect(mocks.react).toHaveBeenCalledTimes(1);
    await act(async () => fail());
    expect(mocks.react.mock.calls.map(([request]) => request.present)).toEqual(taps === 2 ? [true, false] : [true]);
    expect(badge().getAttribute('aria-pressed')).toBe(String(taps === 3));
    expect(props.onChanged).not.toHaveBeenCalled();
  });

  it('discards queued writes when switching rooms before a receipt', async () => {
    let finish!: () => void;
    mocks.react.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ ok: false }); }));
    const reactions = [{ emoji: '👍', count: 4, me: false }];
    const props = { reactionReads: new ChatReactionReads(), onChanged: vi.fn() };
    const view = render(actions(reactions, props));
    fireEvent.click(badge());
    fireEvent.click(badge());
    view.rerender(actions(reactions, { ...props, groupId: 'another-room' }));
    await act(async () => finish());
    expect(mocks.react).toHaveBeenCalledTimes(1);
    expect(props.onChanged).not.toHaveBeenCalled();
    expect(badge().getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps my acknowledged choice through an older refresh and releases it once the server catches up', async () => {
    const view = render(actions([{ emoji: '👍', count: 4, me: false }]));
    await act(async () => fireEvent.click(badge()));
    view.rerender(actions([{ emoji: '👍', count: 5, me: false }]));
    expect(badge().textContent).toBe('👍6');
    view.rerender(actions([{ emoji: '👍', count: 6, me: true }]));
    expect(badge().textContent).toBe('👍6');
    view.rerender(actions([{ emoji: '👍', count: 5, me: false }]));
    expect(badge().getAttribute('aria-pressed')).toBe('false');
  });

  it('shares the last choice across the timeline and thread while a write is pending', async () => {
    let acknowledge!: () => void;
    mocks.react.mockImplementationOnce(() => new Promise(resolve => { acknowledge = () => resolve({ ok: true }); }));
    const row = message([]);
    const timelineReads = new ChatReactionReads();
    const threadReads = new ChatReactionReads();
    const refreshTimeline = vi.fn();
    const refreshThread = vi.fn();
    const timeline = renderHook(() => useChatReactions('room', row, refreshTimeline, timelineReads));
    act(() => { void timeline.result.current.toggle('👍'); });
    const thread = renderHook(() => useChatReactions('room', row, refreshThread, threadReads));
    expect(thread.result.current.reactions).toEqual([{ emoji: '👍', me: true, count: 1 }]);
    act(() => { void timeline.result.current.toggle('👍'); });
    expect(thread.result.current.reactions).toEqual([]);
    act(() => { void thread.result.current.toggle('👍'); });
    expect(timeline.result.current.reactions).toEqual(thread.result.current.reactions);
    timeline.unmount();
    await act(async () => acknowledge());
    expect(mocks.react.mock.calls.map(([request]) => request.present)).toEqual([true]);
    expect(refreshTimeline).not.toHaveBeenCalled();
    expect(refreshThread).toHaveBeenCalledOnce();
  });

  it('allows undo from the new badge while its picker write is pending and serializes the final choice', async () => {
    let acknowledge!: () => void;
    mocks.react.mockImplementationOnce(() => new Promise(resolve => { acknowledge = () => resolve({ ok: true }); }));
    render(actions([]));
    fireEvent.click(screen.getByRole('button', { name: 'addReaction' }));
    fireEvent.click(screen.getByRole('button', { name: '🎉' }));
    const selected = screen.getByRole('button', { name: '🎉 · 1' });
    expect(selected.getAttribute('aria-pressed')).toBe('true');
    expect(mocks.reactorsPage).not.toHaveBeenCalled();
    fireEvent.click(selected);
    expect(screen.queryByRole('button', { name: '🎉 · 1' })).toBeNull();
    expect(mocks.react).toHaveBeenCalledTimes(1);
    await act(async () => acknowledge());
    expect(mocks.react.mock.calls.map(([request]) => request.present)).toEqual([true, false]);
  });

  it('reuses pending and completed reactor reads when the stacked badge reopens', async () => {
    let resolve!: (value: unknown) => void;
    const pending = new Promise(r => { resolve = r; });
    mocks.reactorsPage.mockReturnValue(pending);
    render(actions([{ emoji: '👍', count: 1, me: false }, { emoji: '❤️', count: 1, me: false }]));
    const toggle = screen.getByRole('button', { name: '👍 ❤️ · 2 reactions' });
    expect(mocks.reactorsPage).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(mocks.reactorsPage).toHaveBeenCalledTimes(2);
    fireEvent.click(toggle);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(toggle);
    await act(async () => resolve({ ok: true, reactors: [reactor('z', 'Zoe')] }));
    expect(badge().getAttribute('aria-label')).toContain('Zoe');
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    await waitFor(() => expect(badge().getAttribute('aria-label')).toContain('Zoe'));
    expect(mocks.reactorsPage).toHaveBeenCalledTimes(2);
  });

  it('retries only the failed roster when the stacked badge is reopened', async () => {
    const zoe = { ok: true, reactors: [reactor('z', 'Zoe')] };
    mocks.reactorsPage.mockResolvedValueOnce({ ok: false }).mockResolvedValue(zoe);
    render(actions([{ emoji: '👍', count: 1, me: false }, { emoji: '❤️', count: 1, me: false }]));
    const toggle = screen.getByRole('button', { name: '👍 ❤️ · 2 reactions' });
    await act(async () => fireEvent.click(toggle));
    expect(badge().getAttribute('aria-label')).toBe('👍 · 1');
    expect(mocks.reactorsPage).toHaveBeenCalledTimes(2);
    fireEvent.click(toggle);
    await act(async () => fireEvent.click(toggle));
    expect(badge().getAttribute('aria-label')).toContain('Zoe');
    expect(mocks.reactorsPage.mock.calls.map(([r]) => r.emoji)).toEqual(['👍', '❤️', '👍']);
  });

  it('shows the reactor name when the compact badge receives keyboard focus', async () => {
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [reactor('z', 'Zoe')] });
    render(actions([{ emoji: '👍', count: 1, me: false }]));
    await waitFor(() => expect(badge().getAttribute('aria-label')).toContain('Zoe'));
    act(() => badge().focus());
    const tip = await screen.findByRole('tooltip');
    expect(tip.textContent).toContain('Zoe');
    expect(badge().getAttribute('aria-pressed')).toBe('false');
  });

  it('loads a large badge only after sustained hover and shows the remainder without another read', async () => {
    const loaded = Array.from({ length: 100 }, (_, i) => reactor(String(i), `Person ${i}`));
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: loaded });
    const view = render(actions([{ emoji: '👍', count: 128, me: false }]));
    vi.useFakeTimers();
    try {
      fireEvent.pointerEnter(badge());
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      fireEvent.pointerLeave(badge());
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(mocks.reactorsPage).not.toHaveBeenCalled();

      fireEvent.pointerEnter(badge());
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      const card = screen.getByRole('region', { name: '128 reactions' });
      expect(card.textContent).toContain('Person 99');
      expect(card.textContent).toContain('and 28 more');
      expect(badge().getAttribute('aria-expanded')).toBeNull();
      expect(badge().getAttribute('aria-describedby')).toBe(card.id);
      fireEvent.pointerLeave(badge());
      fireEvent.pointerEnter(card);
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(screen.getByRole('region', { name: '128 reactions' })).toBe(card);

      fireEvent.keyDown(badge(), { key: 'Escape' });
      expect(screen.queryByRole('region', { name: '128 reactions' })).toBeNull();
      fireEvent.pointerEnter(badge());
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(mocks.reactorsPage).toHaveBeenCalledExactlyOnceWith({ groupId: 'room', messageId: 'root', emoji: '👍' });
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('keeps the stacked dialog open when Escape dismisses the names card', async () => {
    mocks.reactorsPage.mockResolvedValue({ ok: true, reactors: [reactor('a', 'Dash')] });
    render(actions([{ emoji: '👍', count: 4, me: false }, { emoji: '❤️', count: 5, me: false }]));
    fireEvent.click(screen.getByRole('button', { name: '👍 ❤️ · 9 reactions' }));
    const details = screen.getByRole('dialog');
    expect(details.hasAttribute('data-share-exclude')).toBe(true);
    fireEvent.pointerEnter(badge());
    const card = await screen.findByRole('tooltip');
    expect(card.textContent).toContain('Dash');
    expect(card.hasAttribute('data-share-exclude')).toBe(true);
    fireEvent.keyDown(badge(), { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getByRole('dialog')).toBe(details);
    fireEvent.keyDown(badge(), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('honors a retry deadline and only retries a failed hover on a later opening', async () => {
    vi.useFakeTimers();
    try {
      mocks.reactorsPage.mockResolvedValueOnce({ ok: false, errorCode: 'RATE_LIMITED', retryAt: Date.now() + 2_000 });
      mocks.reactorsPage.mockResolvedValueOnce({ ok: true, reactors: [reactor('a', 'Dash')] });
      render(actions([{ emoji: '👍', count: 4, me: false }]));
      const open = async () => {
        fireEvent.pointerEnter(badge());
        await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      };
      await open();
      expect(screen.getByRole('tooltip').textContent).toContain('reactorsLoadFailed');
      fireEvent.keyDown(badge(), { key: 'Escape' });
      await open();
      expect(mocks.reactorsPage).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(badge(), { key: 'Escape' });
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(mocks.reactorsPage).toHaveBeenCalledTimes(1);
      await open();
      expect(screen.getByRole('tooltip').textContent).toContain('Dash');
      expect(mocks.reactorsPage).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it.each(['channel_unknown', '[UNSUPPORTED_CAPABILITY] Capability is not supported in host client mode'])(
    'keeps the count when the connection does not support a single-page roster (%s)', async error => {
    mocks.reactorsPage.mockRejectedValueOnce(new Error(error));
    render(actions([{ emoji: '👍', count: 4, me: false }]));
    act(() => badge().focus());
    const card = await screen.findByRole('tooltip');
    expect(card.textContent).toContain('4 reactions');
    expect(card.textContent).not.toContain('reactorsLoadFailed');
    expect(mocks.reactorsPage).toHaveBeenCalledTimes(1);
    expect(mocks.reactors).not.toHaveBeenCalled();
  });

  it('holds an acknowledged undo until a read started after that write confirms it', async () => {
    const reads = new ChatReactionReads();
    const props = { reactionReads: reads };
    const initial = [{ emoji: '👍', count: 4, me: false }];
    const added = [{ emoji: '👍', count: 5, me: true }];
    let acknowledge!: () => void;
    mocks.react.mockImplementationOnce(() => new Promise(r => { acknowledge = () => r({ ok: true }); }));
    const view = render(actions(initial, props));
    fireEvent.click(badge());
    const stale = reads.beginRead();
    fireEvent.click(badge());
    await act(async () => acknowledge());
    act(() => stale([message(added)]));
    view.rerender(actions(added, props));
    expect(badge().getAttribute('aria-pressed')).toBe('false');
    act(() => reads.beginRead()([message(added)]));
    expect(badge().getAttribute('aria-pressed')).toBe('false');
    act(() => reads.beginRead()([message(initial)]));
    view.rerender(actions(initial, props));
    view.rerender(actions(added, props));
    expect(badge().getAttribute('aria-pressed')).toBe('true');
    expect(mocks.react).toHaveBeenCalledTimes(2);
  });

  it('accepts a new click when the same owner advances generation with the row still mounted', async () => {
    setDataOwnerGeneration('owner', 1);
    render(actions([{ emoji: '👍', count: 4, me: false }]));
    act(() => setDataOwnerGeneration('owner', 2));
    await act(async () => fireEvent.click(badge()));
    expect(badge().getAttribute('aria-pressed')).toBe('true');
    expect(mocks.react).toHaveBeenCalledTimes(1);
  });

  it('drops a read that settles after the account changed', async () => {
    let resolve!: (value: unknown) => void;
    mocks.reactorsPage.mockImplementation(() => new Promise(r => { resolve = r; }));
    render(actions([{ emoji: '👍', count: 1, me: false }]));
    mocks.ownerCurrent = false;
    await act(async () => { resolve({ ok: true, reactors: [reactor('z', 'Zoe')] }); });
    expect(badge().getAttribute('aria-label')).toBe('👍 · 1');
  });
});
