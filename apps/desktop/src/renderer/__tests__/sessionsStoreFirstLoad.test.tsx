// @vitest-environment jsdom

import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';

const mocks = vi.hoisted(() => ({ list: vi.fn(), navigate: vi.fn(), logError: vi.fn() }));
vi.mock('@/lib/sessionService', () => ({ list: mocks.list, create: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: mocks.logError, fatal: vi.fn(),
  }),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-router-dom')>(),
  useNavigate: () => mocks.navigate,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CCAgentIndexRedirect } from '@/features/cc-agent/CCAgentIndexRedirect';
import { clearLastView, saveLastChatView } from '@/features/cc-agent/lib/lastViewStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useCCSessions } from '@/hooks/useCCSessions';
import { emitRefresh } from '@/lib/sessionsBus';
import type { ListStatusFilter } from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';

const task = (id: string): Session => ({
  id, title: id, status: 'active', source: 'desktop', updatedAt: '2026-12-20T00:00:00.000Z',
} as Session);

function queueRead() {
  const read = Promise.withResolvers<Session[]>();
  mocks.list.mockReturnValueOnce(read.promise);
  return {
    succeed: (rows: Session[]) => act(async () => read.resolve(rows)),
    fail: (message: string) => act(async () => read.reject(new Error(message))),
  };
}

function openList() {
  const states: Array<{ loading: boolean; error: string | null; rows: string[] }> = [];
  const view = renderHook(({ filter }: { filter: ListStatusFilter }) => {
    const { isLoading, error, sessions } = useCCSessions({ includeArchived: filter });
    states.push({ loading: isLoading, error: error?.message ?? null, rows: sessions.map(({ id }) => id) });
  }, { initialProps: { filter: 'active' } });
  return { states, current: () => states.at(-1), show: (filter: ListStatusFilter) => view.rerender({ filter }) };
}

describe('first session list load interrupted by a change notification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.list.mockReset();
    sessionsStore.reset();
    setDataOwnerGeneration('first-owner', 1);
    remoteProjectsStore.clear();
    clearLastView();
  });
  afterEach(() => {
    cleanup();
    clearLastView();
  });

  it('stays loading until the follow-up read succeeds', async () => {
    const first = queueRead();
    const followUp = queueRead();
    const list = openList();
    act(() => emitRefresh());
    await first.fail('first failed');
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(list.current()).toEqual({ loading: true, error: null, rows: [] });
    await followUp.succeed([task('last')]);
    expect(list.current()).toEqual({ loading: false, error: null, rows: ['last'] });
    expect(list.states.filter(({ error }) => error)).toEqual([]);
  });

  it('reports only the final error when both reads fail', async () => {
    const first = queueRead();
    const followUp = queueRead();
    const list = openList();
    act(() => emitRefresh());
    await first.fail('first failed');
    await followUp.fail('follow-up failed');
    expect(list.current()).toEqual({ loading: false, error: 'follow-up failed', rows: [] });
    expect(new Set(list.states.map(({ error }) => error))).toEqual(new Set([null, 'follow-up failed']));
    expect(mocks.logError.mock.calls.map((call) => call.at(-1).message)).toEqual(['first failed', 'follow-up failed']);
  });

  it('keeps every waiter loading through repeated failures and logs each failure once', async () => {
    const first = queueRead();
    const second = queueRead();
    const third = queueRead();
    const lists = [openList(), openList()];
    act(() => emitRefresh());
    await first.fail('first failed');
    act(() => emitRefresh());
    await second.fail('second failed');
    expect(mocks.list).toHaveBeenCalledTimes(3);
    for (const list of lists) expect(list.current()).toEqual({ loading: true, error: null, rows: [] });
    await third.fail('third failed');
    for (const list of lists) expect(list.current()).toEqual({ loading: false, error: 'third failed', rows: [] });
    expect(mocks.logError.mock.calls.map((call) => call.at(-1).message))
      .toEqual(['first failed', 'second failed', 'third failed']);
  });

  it('never shows an earlier error once the latest list has loaded', async () => {
    const first = queueRead();
    const second = queueRead();
    const third = queueRead();
    const lists = [openList(), openList()];
    act(() => emitRefresh());
    await first.fail('first failed');
    act(() => emitRefresh());
    await second.fail('second failed');
    await third.succeed([task('latest')]);
    for (const list of lists) {
      expect(list.current()).toEqual({ loading: false, error: null, rows: ['latest'] });
      expect(list.states.filter(({ error }) => error)).toEqual([]);
    }
  });

  it('keeps waiting through two failed reads after a notification replaces the first one', async () => {
    const replaced = queueRead();
    const second = queueRead();
    const third = queueRead();
    const latest = queueRead();
    const list = openList();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    act(() => emitRefresh());
    expect(mocks.list).toHaveBeenCalledTimes(2);
    act(() => emitRefresh());
    await second.fail('second failed');
    act(() => emitRefresh());
    await third.fail('third failed');
    expect(list.current()).toEqual({ loading: true, error: null, rows: [] });
    await latest.succeed([task('latest')]);
    await replaced.fail('replaced failed');
    clock.mockRestore();
    expect(list.current()).toEqual({ loading: false, error: null, rows: ['latest'] });
    expect(list.states.filter(({ error }) => error)).toEqual([]);
  });

  it('ignores a replaced read that fails after the latest list has loaded', async () => {
    const first = queueRead();
    const replaced = queueRead();
    const latest = queueRead();
    const list = openList();
    act(() => emitRefresh());
    await first.fail('first failed');
    act(() => sessionsStore.refreshInBackground('active', 'test'));
    await latest.succeed([task('latest')]);
    await replaced.fail('replaced failed');
    expect(list.current()).toEqual({ loading: false, error: null, rows: ['latest'] });
    expect(list.states.filter(({ error }) => error)).toEqual([]);
  });

  it('ignores failures of the previous filter after switching filters', async () => {
    const active = queueRead();
    const list = openList();
    const archived = queueRead();
    list.show('archived');
    await active.fail('active failed');
    expect(list.current()).toEqual({ loading: true, error: null, rows: [] });
    await archived.succeed([task('archived')]);
    expect(list.current()).toEqual({ loading: false, error: null, rows: ['archived'] });
    expect(list.states.filter(({ error }) => error)).toEqual([]);
  });

  it.each(['before the first read fails', 'during the follow-up read'])(
    'reports the first error when the account changes without a reset %s',
    async (moment) => {
      const first = queueRead();
      const followUp = queueRead();
      const list = openList();
      const changeAccount = () => setDataOwnerGeneration('next-owner', 2);
      act(() => emitRefresh());
      if (moment === 'before the first read fails') changeAccount();
      await first.fail('first failed');
      if (moment === 'during the follow-up read') {
        expect(list.current()).toEqual({ loading: true, error: null, rows: [] });
        changeAccount();
        await followUp.succeed([task('previous-account')]);
      }
      expect(list.current()).toEqual({ loading: false, error: 'first failed', rows: [] });
      expect(sessionsStore.getByFilter('active')).toBeNull();
      expect(mocks.list).toHaveBeenCalledTimes(moment === 'during the follow-up read' ? 2 : 1);
    },
  );

  it('follows a newer read when the follow-up belongs to the previous account', async () => {
    const first = queueRead();
    const followUp = queueRead();
    const newer = queueRead();
    const list = openList();
    act(() => emitRefresh());
    await first.fail('first failed');
    setDataOwnerGeneration('next-owner', 2);
    act(() => emitRefresh());
    await followUp.succeed([task('previous-account')]);
    expect(list.current()).toEqual({ loading: true, error: null, rows: [] });
    await newer.fail('newer failed');
    expect(list.current()).toEqual({ loading: false, error: 'newer failed', rows: [] });
    expect(sessionsStore.getByFilter('active')).toBeNull();
  });

  it('reports a failed first read immediately when no follow-up is needed', async () => {
    const first = queueRead();
    const list = openList();
    await first.fail('first failed');
    expect(mocks.list).toHaveBeenCalledOnce();
    expect(list.current()).toEqual({ loading: false, error: 'first failed', rows: [] });
  });

  it('ignores reads left over from the previous account', async () => {
    const first = queueRead();
    const followUp = queueRead();
    const nextAccount = queueRead();
    const list = openList();
    act(() => emitRefresh());
    await first.fail('first failed');
    act(() => {
      setDataOwnerGeneration('next-owner', 2);
      sessionsStore.reset();
    });
    await followUp.succeed([task('previous-account')]);
    expect(list.current()).toEqual({ loading: true, error: null, rows: [] });
    await nextAccount.succeed([task('next-account')]);
    expect(list.current()).toEqual({ loading: false, error: null, rows: ['next-account'] });
    expect(list.states.flatMap(({ rows }) => rows)).not.toContain('previous-account');
  });

  it('opens the last task instead of a new one when the follow-up read recovers', async () => {
    saveLastChatView({ kind: 'session', sessionId: 'last' });
    const first = queueRead();
    const followUp = queueRead();
    render(<CCAgentIndexRedirect />);
    act(() => emitRefresh());
    await first.fail('first failed');
    expect(mocks.navigate).not.toHaveBeenCalled();
    await followUp.succeed([task('last')]);
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/last', { replace: true });
  });
});
