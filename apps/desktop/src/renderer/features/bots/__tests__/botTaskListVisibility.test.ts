// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useCCSessions } from '@/hooks/useCCSessions';
import type { ListStatusFilter } from '@/lib/sessionService';
import { sessionsStore, __sessionsStoreTesting } from '@/lib/sessionsStore';
import { ensureBotProfilesLoaded, setBotHidden, setBotPinned } from '../botStore';
import { useBotUnreadSync } from '../useBotUnreadSync';

vi.mock('../botGroupStore', () => ({ startBotGroupSync: () => () => {} }));
vi.mock('@/lib/makerChatStore', () => {
  const running = new Map();
  return { makerChatStore: { subscribeAll: () => () => {}, getRunningSnapshot: () => running } };
});

const ordinary = { id: 'ordinary', source: 'desktop', status: 'active' };
const group = { id: 'group', source: 'bot', status: 'active', pinnedAt: 10, companion: { id: 'bot', role: 'group' } };
const channel = { id: 'channel', source: 'bot', status: 'archived', companion: { id: 'bot', role: 'channel' } };

function setup() {
  const bot = { id: 'bot', name: 'Buddy', hiddenAt: 0, pinnedAt: 0 };
  const update = vi.fn(async ({ hidden, pinned }: { hidden?: boolean; pinned?: boolean }) => {
    if (hidden !== undefined) bot.hiddenAt = hidden ? Date.now() : 0;
    if (pinned !== undefined) bot.pinnedAt = pinned ? Date.now() : 0;
    return { ...bot };
  });
  const list = vi.fn(async (_limit: number, filter: ListStatusFilter) =>
    (bot.hiddenAt ? [ordinary] : [group, channel, ordinary]).filter(row => filter === 'all' || row.status === filter));
  let profileChanged!: () => void;
  vi.stubGlobal('electronAPI', {
    localDb: { bots: { list: async () => [{ ...bot }], update }, sessions: { list } },
    maker: { onBotProfileChanged: (listener: () => void) => { profileChanged = listener; } },
  });
  const { result } = renderHook(() => {
    useBotUnreadSync();
    const active = useCCSessions();
    const archived = useCCSessions({ includeArchived: 'archived' });
    return { active: active.sessions, archived: archived.sessions };
  });
  return { result, bot, update, list, push: () => profileChanged() };
}

beforeEach(() => {
  vi.useFakeTimers();
  setDataOwnerGeneration('owner-a');
});

afterEach(() => {
  cleanup();
  sessionsStore.reset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('refreshes loaded task lists only when a known buddy changes visibility, including other windows', async () => {
  const { result, bot, list, push, update } = setup();
  await act(async () => { await ensureBotProfilesLoaded(); });
  expect(result.current).toEqual({ active: [group, ordinary], archived: [channel] });
  await act(async () => { await setBotPinned(bot.id, true); });
  update.mockRejectedValueOnce(new Error('write failed'));
  await act(async () => { await expect(setBotHidden(bot.id, true)).rejects.toThrow('write failed'); });
  expect(list).toHaveBeenCalledTimes(2);

  await act(async () => { await setBotHidden(bot.id, true); });
  expect(result.current).toEqual({ active: [ordinary], archived: [] });
  expect(list).toHaveBeenCalledTimes(4);
  await act(async () => { push(); await vi.advanceTimersByTimeAsync(500); });
  await act(async () => { await setBotHidden(bot.id, true); });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(list).toHaveBeenCalledTimes(4);

  await act(async () => {
    bot.hiddenAt = 0;
    push();
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(result.current).toEqual({ active: [group, ordinary], archived: [channel] });
  expect(list).toHaveBeenCalledTimes(6);
});

it('rechecks a restore during an in-flight hide and discards results after an account switch', async () => {
  const { result, bot, list } = setup();
  await act(async () => { await ensureBotProfilesLoaded(); });
  const delayed = Promise.withResolvers<typeof ordinary[]>();
  list.mockReturnValueOnce(delayed.promise);
  await act(async () => { await setBotHidden(bot.id, true); });
  await act(async () => { await setBotHidden(bot.id, false); });
  await act(async () => {
    delayed.resolve([ordinary]);
    await vi.advanceTimersByTimeAsync(__sessionsStoreTesting.getCooldownMs());
  });
  expect(list).toHaveBeenCalledTimes(6);
  expect(result.current).toEqual({ active: [group, ordinary], archived: [channel] });

  const oldAccount = Promise.withResolvers<typeof ordinary[]>();
  list.mockReturnValueOnce(oldAccount.promise);
  await act(async () => { await setBotHidden(bot.id, true); });
  expect(list).toHaveBeenNthCalledWith(7, expect.any(Number), 'active', { fresh: true });
  const other = { ...ordinary, id: 'other' };
  await act(async () => {
    setDataOwnerGeneration('owner-b');
    list.mockResolvedValueOnce([other]).mockResolvedValueOnce([]);
    sessionsStore.reset();
  });
  await act(async () => { oldAccount.resolve([ordinary]); });
  expect(result.current).toEqual({ active: [other], archived: [] });
});
