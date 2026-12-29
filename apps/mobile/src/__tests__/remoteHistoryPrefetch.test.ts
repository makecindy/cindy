import { afterEach, describe, expect, it, vi } from 'vitest';
import { HistoryViewController, projectHistoryView, type HistoryViewPage, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { DeviceLinkInvokeOptions } from '@/device-link/DeviceLinkContext';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { clearHistoryDisk, fitsHistoryDisk, historyDiskAuthority, readHistoryDisk, writeHistoryDisk } from '@/session/remoteHistoryDiskCache';
import { historyPrefetchInvoke, prefetchRemoteHistories, clearRemoteHistoryPrefetchDeviceCapability, clearRemoteHistoryPrefetchNegativeCache } from '@/session/remoteHistoryPrefetch';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { clearRemoteHistoryViews, findRemoteHistoryView, getRemoteHistoryView, mountRemoteHistoryView } from '@/session/remoteHistoryViews';
import { rememberRecentTask } from '@/session/recentTasks';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteMessage, RemoteSession } from '@/session/types';

const files = vi.hoisted(() => new Map<string, string>());
vi.mock('@/session/historyDiskStoreExpo', () => ({ createHistoryDiskIO: () => ({
  read: async (name: string) => files.get(name) ?? null,
  write: async (name: string, value: string) => { files.set(name, value); },
  remove: async (name: string) => { files.delete(name); },
  files: async () => [...files.keys()],
}) }));
vi.mock('@/config/env', () => ({ getActiveMobileSessionRealm: () => 'global' }));

const DEVICE = 'host-1';
const row = (id: string, second: number, content = id): RemoteMessage => ({
  id, clientId: id, sessionId: 's', role: 'assistant', content, toolUseId: null, agentMeta: null,
  createdAt: `2026-10-11T00:00:${String(second).padStart(2, '0')}.000Z`,
});
const page = (rows: RemoteMessage[]): HistoryViewPage<RemoteMessage> => ({
  version: 1, items: projectHistoryView(rows, false), hasMore: false, nextCursor: null,
});
const snapshotOf = (rows: RemoteMessage[]): HistoryViewSnapshot<RemoteMessage> => ({
  ...page(rows), details: new Map(), expanded: new Set(), loading: false, ready: true, error: null,
});
function session(id: string, updatedAt: string, patch: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id, userId: 'user-1', title: id, workingDir: '/repo', workspaceKind: 'project', model: 'claude',
    effort: 'medium', permissionMode: 'default', fastMode: false, status: 'active', agentKind: 'cc',
    pinnedAt: null, userSendAt: null, createdAt: '2026-10-01T00:00:00.000Z', updatedAt, ...patch,
  } as RemoteSession;
}

afterEach(async () => {
  clearRemoteHistoryViews();
  await clearHistoryDisk();
  remoteSessionStore.clear();
  setMobileAuthOwner(null);
});

describe('history read ahead after a list refresh', () => {
  it('leaves a task opened during an earlier read to the foreground and still prefetches the next task', async () => {
    setMobileAuthOwner('user-1');
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
      session('first', '2026-10-11T00:00:03Z'), session('opened', '2026-10-11T00:00:02Z'),
      session('last', '2026-10-11T00:00:01Z'),
    ]);
    const source = {
      readHistoryView: vi.fn(async () => page([row('fresh', 9)])),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    const entry = getRemoteHistoryView(DEVICE, 'opened', source);
    let release: (() => void) | undefined;
    const reader = { readHistoryView: vi.fn(async (id: string) => {
      if (id === 'first') {
        release = mountRemoteHistoryView(entry, source, true);
        await entry.view.refresh();
      }
      return page([row(id, 5)]);
    }) };
    try {
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      expect(reader.readHistoryView.mock.calls).toEqual([['first'], ['last']]);
      expect(source.readHistoryView).toHaveBeenCalledTimes(1);
      expect(entry.view.getSnapshot().items[0]?.key).toBe('fresh');
    } finally { release?.(); }
  });

  it.each(['cancelled', 'failed'])('allows a later prefetch after a foreground read was %s', async (outcome) => {
    setMobileAuthOwner('user-1');
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
      session('queued', '2026-10-11T00:00:02Z'), session('next', '2026-10-11T00:00:01Z'),
    ]);
    const foreground = createMobileMakerTransport({
      deviceId: DEVICE,
      invoke: async () => { throw new Error('foreground timeout'); },
    });
    const entry = getRemoteHistoryView(DEVICE, 'queued', foreground);
    const dispatched: string[] = [];
    const queued: [string, string, boolean | undefined][] = [];
    let release: (() => void) | undefined;
    let refresh: Promise<void> | undefined;
    const reader = createMobileMakerTransport({
      deviceId: DEVICE,
      invoke: historyPrefetchInvoke(async <T>(_device: string, channel: string, args?: unknown[], options?: DeviceLinkInvokeOptions) => {
        const id = String(args?.[0]);
        queued.push([channel, id, options?.background]);
        if (queued.length === 1) {
          release = mountRemoteHistoryView(entry, foreground, true);
          refresh = entry.view.refresh();
          if (outcome === 'failed') await refresh;
          else entry.view.setActive(false);
        }
        options?.preSend?.();
        dispatched.push(id);
        return page([row(id, 9)]) as T;
      }, () => true),
    });
    try {
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      await refresh;
      expect(queued).toEqual([['local-db:messages:view', 'queued', true], ['local-db:messages:view', 'next', true]]);
      expect(dispatched).toEqual(['next']);
      if (outcome === 'failed') expect(entry.view.getSnapshot().error).toBeInstanceOf(Error);
      else expect(entry.view.getSnapshot()).toMatchObject({ ready: false, error: null });
    } finally { release?.(); }
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    expect(dispatched).toEqual(['next', 'queued']);
  });

  it('does not let a disposed bridge swallow the next refresh for the same device', async () => {
    setMobileAuthOwner('user-1');
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('same', '2026-10-11T00:00:01Z')]);
    let current = true;
    const next = { readHistoryView: vi.fn(async () => page([row('new', 9)])) };
    await prefetchRemoteHistories(DEVICE, { readHistoryView: async () => {
      current = false;
      await prefetchRemoteHistories(DEVICE, next, () => true);
      return page([row('stale', 9)]);
    } }, () => current);
    expect(next.readHistoryView).toHaveBeenCalledTimes(1);
    expect((await readHistoryDisk(historyDiskAuthority(DEVICE, 'same')))?.items[0]?.key).toBe('new');
  });

  it('bridges bounded gaps to keep multi-page offline history, falls back to latest on mid-gap error, and trims >8 MiB tasks precisely', async () => {
    setMobileAuthOwner('user-1');
    const rows: RemoteMessage[] = Array.from({ length: 8 }, (_, index) => ({ ...row(String(index + 1), index + 1), role: 'user' }));
    const authority = historyDiskAuthority(DEVICE, 's');
    const previous = snapshotOf(rows.slice(0, 3));
    await writeHistoryDisk(authority, previous);
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('s', rows[7].createdAt)]);
    const reader = { readHistoryView: vi.fn(async (_id: string, before?: string) => {
      if (!before) return { ...page(rows.slice(6)), hasMore: true, nextCursor: '7' };
      if (before === '7') return { ...page(rows.slice(3, 6)), hasMore: true, nextCursor: '4' };
      return { ...page(rows.slice(0, 3)), hasMore: false, nextCursor: null };
    }) };
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    expect(reader.readHistoryView.mock.calls).toEqual([['s'], ['s', '7'], ['s', '4']]);
    const cached = await readHistoryDisk(authority);
    expect(cached?.items).toEqual(page(rows).items);
    expect(cached?.hasMore).toBe(false);
    expect(cached?.nextCursor).toBeNull();

    const errAuth = historyDiskAuthority(DEVICE, 'err-gap');
    await writeHistoryDisk(errAuth, snapshotOf(rows.slice(0, 3)));
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('err-gap', rows[7].createdAt)]);
    let shouldFailGap = true;
    const flakyReader = { readHistoryView: vi.fn(async (_id: string, before?: string) => {
      if (!before) return { ...page(rows.slice(6)), hasMore: true, nextCursor: '7' };
      if (shouldFailGap) throw new Error('[INVOKE_TIMEOUT] transient gap timeout');
      if (before === '7') return { ...page(rows.slice(3, 6)), hasMore: true, nextCursor: '4' };
      return { ...page(rows.slice(0, 3)), hasMore: false, nextCursor: null };
    }) };
    await prefetchRemoteHistories(DEVICE, flakyReader, () => true);
    const intactAfterFailure = await readHistoryDisk(errAuth);
    expect(intactAfterFailure?.items).toEqual(page(rows.slice(0, 3)).items);
    shouldFailGap = false;
    await prefetchRemoteHistories(DEVICE, flakyReader, () => true);
    const retriedCached = await readHistoryDisk(errAuth);
    expect(retriedCached?.items).toEqual(page(rows).items);

    const bigRows: RemoteMessage[] = Array.from({ length: 100 }, (_, i) => ({
      id: `m-${i}`, clientId: `m-${i}`, sessionId: 'big', role: 'user' as const,
      content: 'a'.repeat(100 * 1024), toolUseId: null, agentMeta: null,
      createdAt: `2026-10-11T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
    }));
    const bigAuth = historyDiskAuthority(DEVICE, 'big');
    await writeHistoryDisk(bigAuth, snapshotOf(bigRows.slice(0, 50)));
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: DEVICE, deviceName: 'Mac', sessionId: 'big' } });
    const bigSource = {
      readHistoryView: vi.fn(async () => page(bigRows.slice(0, 50))),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    const bigEntry = getRemoteHistoryView(DEVICE, 'big', bigSource);
    const releaseBig = mountRemoteHistoryView(bigEntry, bigSource, true);
    await bigEntry.view.refresh();
    releaseBig();
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('big', bigRows[99].createdAt)]);
    const bigReader = { readHistoryView: vi.fn(async (_id: string, before?: string) => {
      if (!before) return { ...page(bigRows.slice(98)), hasMore: true, nextCursor: 'm-98' };
      if (before === 'm-98') return { ...page(bigRows.slice(49, 98)), hasMore: true, nextCursor: 'm-49' };
      return page(bigRows.slice(0, 49));
    }) };
    await prefetchRemoteHistories(DEVICE, bigReader, () => true);
    const bigCached = await readHistoryDisk(bigAuth);
    expect(bigCached).not.toBeNull();
    expect(fitsHistoryDisk(bigCached!)).toBe(true);
    expect(bigCached!.items.length).toBeGreaterThanOrEqual(75);
    expect(bigCached!.items.at(-1)?.key).toBe('m-99');
    expect(bigCached!.hasMore).toBe(true);
    expect(bigCached!.nextCursor).toBe(bigCached!.items[0].key);
    expect(findRemoteHistoryView(DEVICE, 'big')?.getSnapshot().items).toHaveLength(100);
  });
  it('keeps history already read on the phone when a completed task ran too far ahead', async () => {
    setMobileAuthOwner('user-1');
    const rows: RemoteMessage[] = Array.from({ length: 9 }, (_, index) => ({ ...row(String(index + 1), index + 1), role: 'user' }));
    const authority = historyDiskAuthority(DEVICE, 's');
    await writeHistoryDisk(authority, snapshotOf(rows.slice(0, 2)));
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('s', rows[8].createdAt)]);
    const reader = { readHistoryView: vi.fn(async (_id: string, before?: string) => {
      const end = before ? Number(before) - 1 : rows.length;
      return { ...page(rows.slice(end - 1, end)), hasMore: true, nextCursor: String(end) };
    }) };
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    const cached = await readHistoryDisk(authority);
    expect(cached?.items).toEqual(page(rows.slice(4)).items);
    expect(cached?.earlier?.windows.map(window => window.items)).toEqual([page(rows.slice(0, 2)).items]);
  });
  it.each([false, true])('retains completion targets alongside a queued reconnect (recent first=%s)', async (recentFirst) => {
    setMobileAuthOwner('user-1');
    const running = Array.from({ length: 5 }, (_, i) => session(`running-${i}`, '2026-10-11T00:00:09Z', { activeTurnStartedAt: 100 }));
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
      session('held', '2026-10-11T00:00:01Z'), session('done', '2026-10-11T00:00:02Z', { lastTurnEndedAt: 100 }), ...running,
    ]);
    let release!: () => void;
    const reader = { readHistoryView: vi.fn(async (id: string) => {
      if (id === 'held') await new Promise<void>(resolve => { release = resolve; });
      return page([row(id, 9)]);
    }) };
    const first = prefetchRemoteHistories(DEVICE, reader, () => true, new Set(['held']));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const reconnect = () => prefetchRemoteHistories(DEVICE, reader, () => true);
    const completion = () => prefetchRemoteHistories(DEVICE, reader, () => true, new Set(['done']));
    if (recentFirst) { await reconnect(); await completion(); }
    else { await completion(); await reconnect(); }
    release();
    await first;
    expect(reader.readHistoryView.mock.calls.map(([id]) => id)).toEqual(expect.arrayContaining(['done', ...running.map(s => s.id)]));
    expect((await readHistoryDisk(historyDiskAuthority(DEVICE, 'done')))?.items).toEqual(page([row('done', 9)]).items);
  });

  it('reads only the completed task and ignores repeated completion and preview patches', async () => {
    setMobileAuthOwner('user-1');
    const start = Date.parse('2026-10-11T00:00:01Z');
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
      session('s', '2026-10-11T00:00:01Z', { activeTurnStartedAt: start }),
      session('running', '2026-10-11T00:00:09Z', { activeTurnStartedAt: start }),
    ]);
    const reader = { readHistoryView: vi.fn(async () => page([row('reply', 9)])) };
    const reads: Promise<void>[] = [];
    const off = remoteSessionStore.onSessionHistoryPrefetchRequested((device, id) => {
      reads.push(prefetchRemoteHistories(device, reader, () => true, id ? new Set([id]) : undefined));
    });
    try {
      remoteSessionStore.applySessionPatch(DEVICE, 's', { preview: 'still running' });
      expect(reader.readHistoryView).not.toHaveBeenCalled();
      remoteSessionStore.applySessionPatch(DEVICE, 's', { lastTurnEndedAt: start + 10_000 });
      await Promise.all(reads);
      expect(reader.readHistoryView.mock.calls).toEqual([['s']]);
      expect((await readHistoryDisk(historyDiskAuthority(DEVICE, 's')))?.items).toEqual(page([row('reply', 9)]).items);
      remoteSessionStore.applySessionPatch(DEVICE, 's', { lastTurnEndedAt: start + 10_000 });
      remoteSessionStore.applySessionPatch(DEVICE, 's', { preview: 'final reply' });
      await Promise.all(reads);
      expect(reader.readHistoryView).toHaveBeenCalledTimes(1);
    } finally { off(); }
  });

  it.each(['prefix', 'collapsed', 'latest', 'gap'] as const)('handles an oversized %s without losing the offline cache', async (kind) => {
    setMobileAuthOwner('user-1');
    const old = row('old', 1, 'x'.repeat(7_500_000));
    const anchor = row('anchor', 2);
    const previous = snapshotOf([old, anchor]);
    if (kind === 'collapsed') {
      previous.items = [{ type: 'work', key: 'work', summary: {
        key: 'work', firstMessageId: old.id, lastMessageId: old.id, revision: 'r1',
        startedAtMs: Date.parse(old.createdAt), endedAtMs: Date.parse(old.createdAt),
        messageCount: 1, toolCount: 1, isStreaming: false,
      } }, ...page([anchor]).items];
      previous.details = new Map([['work', { messages: [old], revision: 'r1', lastMessageId: old.id,
        complete: true, loading: false, error: null }]]);
    }
    const authority = historyDiskAuthority(DEVICE, 's');
    expect(await writeHistoryDisk(authority, previous)).toBe(true);
    const reply = row('new', 9, 'y'.repeat(kind === 'latest' ? 9_000_000 : 1_200_000));
    const latest = { ...page(kind === 'gap' ? [reply] : [anchor, reply]), hasMore: true,
      nextCursor: kind === 'gap' ? reply.id : anchor.id };
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('s', reply.createdAt)]);
    const reader = { readHistoryView: vi.fn(async () => latest) };
    if (kind === 'gap') reader.readHistoryView.mockResolvedValueOnce(latest).mockResolvedValueOnce({
      ...page([anchor, row('gap', 5, 'z'.repeat(9_000_000))]), hasMore: true, nextCursor: anchor.id,
    });
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    const cached = await readHistoryDisk(authority);
    expect(cached).not.toBeNull();
    expect(fitsHistoryDisk(cached!)).toBe(true);
    if (kind === 'latest') {
      expect(cached?.items).toEqual(previous.items);
      reader.readHistoryView.mockResolvedValueOnce({ ...page([anchor, row('small', 9)]), hasMore: true, nextCursor: anchor.id });
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      expect(reader.readHistoryView).toHaveBeenCalledTimes(2);
      expect((await readHistoryDisk(authority))?.items.at(-1)?.key).toBe('small');
    } else {
      expect(cached?.items.at(-1)?.key).toBe(reply.id);
      expect(cached?.details.size).toBe(0);
      expect(cached).toMatchObject(kind === 'prefix' || kind === 'gap'
        ? { hasMore: true, nextCursor: latest.nextCursor } : { hasMore: false, nextCursor: null });
      expect(cached?.items[0].key).toBe(kind === 'prefix' || kind === 'gap' ? latest.items[0].key : 'work');
      if (kind === 'gap') {
        await prefetchRemoteHistories(DEVICE, reader, () => true);
        expect(reader.readHistoryView).toHaveBeenCalledTimes(2);
      }
    }
  });

  it('fires on the first list and on a reconnect reseed, not on ordinary refreshes', () => {
    const seen: string[] = [];
    const off = remoteSessionStore.onSessionHistoryPrefetchRequested((deviceId) => seen.push(deviceId));
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('s', '2026-10-11T00:00:01.000Z')]);
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('s', '2026-10-11T00:00:02.000Z')]);
    remoteSessionStore.requestReseed(DEVICE);
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('s', '2026-10-11T00:00:02.000Z')]);
    off();
    expect(seen).toEqual([DEVICE, DEVICE]);
  });

  it('writes the latest page of a changed task so opening it restores the new reply', async () => {
    setMobileAuthOwner('user-1');
    const authority = historyDiskAuthority(DEVICE, 's');
    expect(await writeHistoryDisk(authority, snapshotOf([row('a1', 1)]))).toBe(true);
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
      session('s', '2026-10-11T00:00:09.000Z'),
      session('covered', '2026-10-11T00:00:00.000Z'),
      session('scheduled', '2026-10-11T00:00:09.000Z', { source: 'scheduler' }),
    ]);
    await writeHistoryDisk(historyDiskAuthority(DEVICE, 'covered'), snapshotOf([{ ...row('c1', 0), sessionId: 'covered' }]));
    const reader = { readHistoryView: vi.fn(async (sessionId: string) => page(
      sessionId === 's' ? [row('a1', 1), row('a2', 9, 'reply written while the phone was away')] : [])) };
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    expect(reader.readHistoryView.mock.calls.map(([sessionId]) => sessionId)).toEqual(['s']);
    const cached = await readHistoryDisk(historyDiskAuthority(DEVICE, 's'));
    expect(cached?.items).toEqual(page([row('a1', 1), row('a2', 9, 'reply written while the phone was away')]).items);

    await prefetchRemoteHistories(DEVICE, reader, () => true);
    expect(reader.readHistoryView).toHaveBeenCalledTimes(1);
    await clearHistoryDisk();
    reader.readHistoryView.mockClear();
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    expect(reader.readHistoryView.mock.calls.map(([sessionId]) => sessionId)).toContain('s');
    expect(await readHistoryDisk(historyDiskAuthority(DEVICE, 's'))).not.toBeNull();
    reader.readHistoryView.mockClear();
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('s', '2026-10-11T00:00:20.000Z')]);
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    expect(reader.readHistoryView.mock.calls.map(([sessionId]) => sessionId)).toEqual(['s']);
  });

  it('leaves a mounted task to its own view and stops on a Host without history view', async () => {
    setMobileAuthOwner('user-1');
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
      session('open', '2026-10-11T00:00:09.000Z'), session('other', '2026-10-11T00:00:08.000Z'),
    ]);
    const source = { readHistoryView: vi.fn(async () => page([])),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined) };
    const release = mountRemoteHistoryView(getRemoteHistoryView(DEVICE, 'open', source), source, false);
    const reader = { readHistoryView: vi.fn(async (_sessionId: string): Promise<HistoryViewPage<RemoteMessage>> => {
      throw new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable');
    }) };
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    release();
    expect(reader.readHistoryView.mock.calls.map(([sessionId]) => sessionId)).toEqual(['other']);
  });

  it('restores previously read history offline after background read ahead saves a newer page', async () => {
    setMobileAuthOwner('user-1');
    const earlier: RemoteMessage = { ...row('u1', 1), role: 'user' };
    const answer = row('a1', 2);
    const latest: RemoteMessage = { ...row('u2', 3), role: 'user' };
    const reply = row('a2', 9);
    await writeHistoryDisk(historyDiskAuthority(DEVICE, 's'), snapshotOf([earlier, answer, latest]));
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('s', reply.createdAt)]);
    const reader = { readHistoryView: vi.fn(async () => ({
      ...page([latest, reply]), hasMore: true, nextCursor: latest.id,
    })) };
    await prefetchRemoteHistories(DEVICE, reader, () => true);

    const transport = { page: vi.fn(), details: vi.fn(), expanded: vi.fn() };
    const offline = new HistoryViewController<RemoteMessage>(transport);
    offline.setNetworkAvailable(false);
    await offline.restoreCachedView(() => readHistoryDisk(historyDiskAuthority(DEVICE, 's')));
    expect(offline.getSnapshot().items).toEqual(page([earlier, answer, latest, reply]).items);
    expect(offline.getSnapshot()).toMatchObject({ hasMore: false, nextCursor: null });
    expect(await offline.locate(earlier.clientId, earlier.createdAt)).toEqual(earlier);
    expect(transport.page).not.toHaveBeenCalled();
  });

  it('updates a detached retained controller in place instead of dropping it back to an empty view', async () => {
    setMobileAuthOwner('user-1');
    const first: RemoteMessage = { ...row('u1', 1, 'initial'), role: 'user' };
    const second = row('a2', 9, 'prefetched reply');
    const source = {
      readHistoryView: vi.fn(async () => page([first])),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: DEVICE, deviceName: 'Mac', sessionId: 's' } });
    const entry = getRemoteHistoryView(DEVICE, 's', source);
    const release = mountRemoteHistoryView(entry, source, true);
    await entry.view.refresh();
    const firstItemRef = entry.view.getSnapshot().items[0];
    release();

    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [session('s', second.createdAt)]);
    const prefetchReader = { readHistoryView: vi.fn(async () => page([first, second])) };
    await prefetchRemoteHistories(DEVICE, prefetchReader, () => true);

    expect(findRemoteHistoryView(DEVICE, 's')).toBe(entry.view);
    const reopened = getRemoteHistoryView(DEVICE, 's', source);
    expect(reopened.view).toBe(entry.view);
    expect(reopened.view.getSnapshot()).toMatchObject({ ready: true, stale: true, loading: false });
    expect(reopened.view.getSnapshot().items).toHaveLength(2);
    expect(reopened.view.getSnapshot().items[0]).toBe(firstItemRef);
  });

  it('skips hidden Make and plugin-page tasks during background history prefetch', async () => {
    setMobileAuthOwner('user-1');
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
      session('ordinary', '2026-10-11T00:00:09.000Z', { source: 'desktop' }),
      session('make', '2026-10-11T00:00:10.000Z', { source: 'cindy-make' }),
      session('make-merge', '2026-10-11T00:00:11.000Z', { source: 'cindy-make-merge' }),
      session('plugin', '2026-10-11T00:00:12.000Z', { source: 'plugin-page' }),
    ]);
    const reader = { readHistoryView: vi.fn(async (_sessionId: string) => page([row('a1', 9)])) };
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    expect(reader.readHistoryView.mock.calls.map(([sessionId]) => sessionId)).toEqual(['ordinary']);
  });

  it('isolates a scan-budget session failure from healthy siblings and suppresses repeated reads within cooldown', async () => {
    setMobileAuthOwner('user-1');
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
      session('huge', '2026-10-11T00:00:10.000Z'),
      session('healthy', '2026-10-11T00:00:09.000Z'),
    ]);
    const reader = {
      readHistoryView: vi.fn(async (sessionId: string) => {
        if (sessionId === 'huge') {
          throw new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded');
        }
        return page([row('h1', 9, 'healthy mobile reply')]);
      }),
    };
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    expect(reader.readHistoryView.mock.calls.map(([sessionId]) => sessionId)).toEqual(['huge', 'healthy']);
    expect((await readHistoryDisk(historyDiskAuthority(DEVICE, 'healthy')))?.items).toHaveLength(1);
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    await prefetchRemoteHistories(DEVICE, reader, () => true);
    expect(reader.readHistoryView.mock.calls.filter(([sessionId]) => sessionId === 'huge')).toHaveLength(1);
  });

  it('handles mid-gap terminal and structured device-unsupported errors through negative cache and controlled warn logs', async () => {
    setMobileAuthOwner('user-1');
    const warnings: Array<{ level: string; scope: string; args: unknown[] }> = [];
    setMobileDebugSink((level, scope, args) => {
      if (level === 'warn') warnings.push({ level, scope, args });
    });
    try {
      const rows: RemoteMessage[] = Array.from({ length: 6 }, (_, index) => ({
        ...row(String(index + 1), index + 1),
        role: 'user',
      }));
      await writeHistoryDisk(historyDiskAuthority(DEVICE, 'gap-missing'), snapshotOf(rows.slice(0, 2)));
      remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
        session('gap-missing', rows[5].createdAt),
        session('sibling-ok', '2026-10-11T00:00:05.000Z'),
      ]);
      const reader = {
        readHistoryView: vi.fn(async (sessionId: string, before?: string) => {
          if (sessionId === 'gap-missing') {
            if (!before) return { ...page(rows.slice(4)), hasMore: true, nextCursor: '5' };
            throw new Error('[NOT_FOUND] History is unavailable');
          }
          return page([row('ok-1', 5, 'sibling reply')]);
        }),
      };
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      expect(reader.readHistoryView.mock.calls.map(([id]) => id)).toEqual(['gap-missing', 'gap-missing', 'sibling-ok']);
      expect((await readHistoryDisk(historyDiskAuthority(DEVICE, 'sibling-ok')))?.items).toHaveLength(1);
      expect(warnings).toHaveLength(1);

      await prefetchRemoteHistories(DEVICE, reader, () => true);
      expect(reader.readHistoryView.mock.calls.filter(([id]) => id === 'gap-missing')).toHaveLength(2);

      const unsupportedDevice = 'legacy-host';
      await writeHistoryDisk(historyDiskAuthority(unsupportedDevice, 'gap-legacy'), snapshotOf(rows.slice(0, 2)));
      remoteSessionStore.setDeviceSessions(unsupportedDevice, 'Old Mac', [
        session('gap-legacy', rows[5].createdAt),
        session('other-legacy', '2026-10-11T00:00:05.000Z'),
      ]);
      const structuredChannelErr = Object.assign(
        new Error("channel 'local-db:messages:view' not allowed remotely"),
        { code: 'CHANNEL_NOT_ALLOWED' },
      );
      const legacyReader = {
        readHistoryView: vi.fn(async (_sessionId: string, before?: string) => {
          if (!before) return { ...page(rows.slice(4)), hasMore: true, nextCursor: '5' };
          throw structuredChannelErr;
        }),
      };
      await prefetchRemoteHistories(unsupportedDevice, legacyReader, () => true);
      expect(legacyReader.readHistoryView.mock.calls.map(([id]) => id)).toEqual(['gap-legacy', 'gap-legacy']);
      await prefetchRemoteHistories(unsupportedDevice, legacyReader, () => true);
      expect(legacyReader.readHistoryView).toHaveBeenCalledTimes(2);

      clearRemoteHistoryPrefetchDeviceCapability(unsupportedDevice);
      await prefetchRemoteHistories(unsupportedDevice, legacyReader, () => true);
      expect(legacyReader.readHistoryView).toHaveBeenCalledTimes(4);
      expect(reader.readHistoryView.mock.calls.filter(([id]) => id === 'gap-missing')).toHaveLength(2);
    } finally {
      setMobileDebugSink(undefined);
      clearRemoteHistoryPrefetchNegativeCache();
    }
  });

  it('keeps reading healthy siblings when one session fails a non-terminal gap fill', async () => {
    setMobileAuthOwner('user-1');
    try {
      const rows: RemoteMessage[] = Array.from({ length: 6 }, (_, index) => ({
        ...row(String(index + 1), index + 1),
        role: 'user',
      }));
      await writeHistoryDisk(historyDiskAuthority(DEVICE, 'gap-flaky'), snapshotOf(rows.slice(0, 2)));
      remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
        session('gap-flaky', rows[5].createdAt),
        session('sibling-after-gap', '2026-10-11T00:00:05.000Z'),
      ]);
      const reader = {
        readHistoryView: vi.fn(async (sessionId: string, before?: string) => {
          if (sessionId === 'gap-flaky') {
            if (!before) return { ...page(rows.slice(4)), hasMore: true, nextCursor: '5' };
            throw new Error('[INVOKE_TIMEOUT] gap page timeout');
          }
          return page([row('ok-1', 5, 'sibling reply')]);
        }),
      };
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      expect(reader.readHistoryView.mock.calls.map(([id]) => id)).toEqual(['gap-flaky', 'gap-flaky', 'sibling-after-gap']);
      expect((await readHistoryDisk(historyDiskAuthority(DEVICE, 'sibling-after-gap')))?.items).toHaveLength(1);
    } finally {
      clearRemoteHistoryPrefetchNegativeCache();
    }
  });

  it('does not let a stale foreground read from a previous auth owner clear the active owner negative cache', async () => {
    setMobileAuthOwner('user-1');
    const pendingOldOwner = Promise.withResolvers<HistoryViewPage<RemoteMessage>>();
    const staleSource = {
      readHistoryView: vi.fn(() => pendingOldOwner.promise),
      readWorkDetails: vi.fn(async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null })),
      setHistoryExpanded: vi.fn(async () => undefined),
    };
    const oldEntry = getRemoteHistoryView(DEVICE, 'shared-id', staleSource);
    const releaseOld = mountRemoteHistoryView(oldEntry, staleSource, true);
    const oldRefresh = oldEntry.view.refresh();
    releaseOld();

    setMobileAuthOwner('user-2');
    clearRemoteHistoryViews();
    remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
      session('shared-id', '2026-10-11T00:00:10.000Z'),
    ]);
    const failingReader = {
      readHistoryView: vi.fn(async () => {
        throw new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded');
      }),
    };
    await prefetchRemoteHistories(DEVICE, failingReader, () => true);
    expect(failingReader.readHistoryView).toHaveBeenCalledTimes(1);

    pendingOldOwner.resolve(page([row('stale', 1)]));
    await oldRefresh;

    await prefetchRemoteHistories(DEVICE, failingReader, () => true);
    expect(failingReader.readHistoryView).toHaveBeenCalledTimes(1);
    clearRemoteHistoryPrefetchNegativeCache();
  });

  it('suppresses consecutive identical transient abort warnings until error code changes or prefetch recovers', async () => {
    setMobileAuthOwner('user-1');
    const warnings: Array<{ message: unknown; details: unknown }> = [];
    setMobileDebugSink((level, _scope, args) => {
      if (level === 'warn' && args[0] === 'history prefetch aborted') {
        warnings.push({ message: args[0], details: args[1] });
      }
    });
    try {
      remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
        session('s-transient', '2026-10-11T00:00:10.000Z'),
      ]);
      let mode: 'timeout' | 'offline' | 'ok' = 'timeout';
      const reader = {
        readHistoryView: vi.fn(async () => {
          if (mode === 'timeout') throw new Error('[INVOKE_TIMEOUT] timed out');
          if (mode === 'offline') throw new Error('[PEER_OFFLINE] offline');
          return page([row('ok-1', 10, 'ok')]);
        }),
      };
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      expect(warnings).toHaveLength(1);

      mode = 'offline';
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      expect(warnings).toHaveLength(2);

      mode = 'ok';
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      remoteSessionStore.setDeviceSessions(DEVICE, 'Mac', [
        session('s-transient', '2026-10-11T00:00:20.000Z'),
      ]);
      mode = 'timeout';
      await prefetchRemoteHistories(DEVICE, reader, () => true);
      expect(warnings).toHaveLength(3);
    } finally {
      setMobileDebugSink(undefined);
      clearRemoteHistoryPrefetchNegativeCache();
    }
  });
});
