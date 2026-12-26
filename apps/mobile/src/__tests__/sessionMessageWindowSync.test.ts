import { describe, expect, it, vi } from 'vitest';
import { isSessionReadingTailFresh, syncSessionMessageWindow } from '@/session/sessionMessageWindowSync';
import { shouldKeepOlderMessagesAffordance, type MessagePageRetryResult } from '@/session/messagePaging';
import type { RemoteMessage, RemoteSession } from '@/session/types';
import { resolveSessionMessageEmptyState, type MessageHistoryRead, type SessionMessageEmptyStateInput } from '@/session/sessionEmptyState';
import { waitForIndependentSnapshotReads } from '@/device-link/sessionSnapshotSingleFlight';
import { createSessionMessageLifecycleController } from '@/session/sessionMessageLifecycle';
import zhMessages from '@/i18n/locales/zh-CN/message.json';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const session = { id: 's1', updatedAt: '2026-09-05T00:00:00Z', _count: { messages: 100 } } as RemoteSession;
const page: MessagePageRetryResult = {
  messages: [{ id: 'host-row', clientId: 'host-row', sessionId: 's1' } as RemoteMessage],
  limit: 1,
  reducedByPayloadTooLarge: true,
};

function fixture(isReopen = false) {
  return {
    isReopen,
    storedSession: session,
    readMetadata: vi.fn(async () => session),
    readLatest: vi.fn(async () => page),
    isCurrent: vi.fn(() => true),
    isWindowSynced: vi.fn(() => false),
    commit: vi.fn(),
  };
}

function historyFixture() {
  const state = { historyRead: null as MessageHistoryRead | null };
  const generationRef = { current: 1 };
  const input = {
    ...fixture(),
    historyConfirmation: {
      key: JSON.stringify(['d1', 's1', 1]), generation: 1, generationRef,
      detailGeneration: 1,
      commit: (read: MessageHistoryRead) => { state.historyRead = read; },
    },
  };
  input.readLatest.mockResolvedValue({ ...page, messages: [] });
  const presentation = (overrides: Partial<SessionMessageEmptyStateInput> = {}) => resolveSessionMessageEmptyState({
    subscriptionIdentity: input.historyConfirmation.key, historyRead: state.historyRead,
    historySnapshot: { ready: false, items: [] }, messageCount: 0,
    loading: false, showSyncingShell: false, remoteUnavailableReason: null,
    status: 'online', targetAvailable: true,
    historyNotCachedMessage: zhMessages.renderer.historyNotCached,
    ...overrides,
  });
  return { input, state, presentation };
}

describe('history confirmation and empty presentation', () => {
  it.each([
    ['downgraded outline', true],
    ['offline raw cache', false],
  ] as const)('checks the reading tail only after a raw window is confirmed (%s)', async (_entry, stale) => {
    const f = historyFixture();
    let source: 'raw' | 'outline' = 'outline';
    const input = { ...f.input, historyConfirmation: { ...f.input.historyConfirmation, source: () => source } };
    const rawSnapshot = { ready: false, stale };
    const fresh = (snapshot = rawSnapshot, cacheRestoring = false) => isSessionReadingTailFresh({
      snapshot, cacheRestoring,
      historyRead: f.state.historyRead, subscriptionIdentity: input.historyConfirmation.key,
      detailGeneration: input.historyConfirmation.detailGeneration,
    });
    expect(fresh()).toBe(false);
    expect(fresh({ ready: true, stale: true })).toBe(false);
    await syncSessionMessageWindow(input);
    expect(fresh({ ready: true, stale: false })).toBe(true);
    expect(fresh()).toBe(false);
    source = 'raw';
    f.input.readLatest.mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] raw history'));
    await expect(syncSessionMessageWindow(input)).rejects.toThrow('raw history');
    expect(fresh()).toBe(false);
    const rawPage = deferred<MessagePageRetryResult>();
    f.input.readLatest.mockReturnValueOnce(rawPage.promise);
    const reconnected = syncSessionMessageWindow(input);
    expect(fresh()).toBe(false);
    rawPage.resolve(page);
    await reconnected;
    expect(fresh()).toBe(true);
    expect(fresh(rawSnapshot, true)).toBe(false);
    input.historyConfirmation.key = JSON.stringify(['d1', 's1', 2]);
    expect(fresh()).toBe(false);
  });

  it('preserves invalidation across reconnect and a failed history read', async () => {
    const f = historyFixture();
    await syncSessionMessageWindow(f.input);
    f.state.historyRead = { key: f.input.historyConfirmation.key, synced: false };
    f.input.historyConfirmation.key = JSON.stringify(['d1', 's1', 2]);
    const cached = { historySnapshot: { ready: true, items: [] } };
    expect(f.presentation({ ...cached, status: 'connecting', targetAvailable: null }))
      .toEqual({ syncingWhileEmpty: true, emptyMessage: undefined });
    f.input.readLatest.mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] history'));
    await expect(syncSessionMessageWindow(f.input)).rejects.toThrow('history');
    expect(f.presentation(cached)).toEqual({ syncingWhileEmpty: true, emptyMessage: undefined });
    expect(f.presentation({ ...cached, status: 'online', targetAvailable: false })).toEqual({
      syncingWhileEmpty: false, emptyMessage: '历史消息尚未缓存，连接电脑后同步',
    });
    await syncSessionMessageWindow(f.input);
    expect(f.presentation(cached)).toEqual({ syncingWhileEmpty: false, emptyMessage: undefined });
  });

  it.each(['detail-blur', 'app-background'] as const)('does not reuse raw confirmation after %s', async (reason) => {
    const f = historyFixture();
    const lifecycle = createSessionMessageLifecycleController();
    const first = lifecycle.enter('s1');
    const read = (authority: typeof first) => syncSessionMessageWindow({
      ...f.input,
      isCurrent: () => lifecycle.canCommit(authority),
      historyConfirmation: { ...f.input.historyConfirmation, detailGeneration: authority.generation, source: () => 'raw' },
    });
    const fresh = (detailGeneration?: number) => detailGeneration !== undefined && isSessionReadingTailFresh({
      snapshot: { ready: false, stale: false }, cacheRestoring: false,
      historyRead: f.state.historyRead, subscriptionIdentity: f.input.historyConfirmation.key, detailGeneration,
    });
    await read(first);
    expect(fresh(first.generation)).toBe(true);

    const latePage = deferred<MessagePageRetryResult>();
    f.input.readLatest.mockReturnValueOnce(latePage.promise);
    const lateRead = read(first);
    lifecycle.leave('s1', reason, first);
    expect(fresh()).toBe(false);
    const next = lifecycle.enter('s1');
    expect(fresh(next.generation)).toBe(false);
    latePage.resolve(page);
    await lateRead;
    expect(fresh(next.generation)).toBe(false);
    await read(next);
    expect(fresh(next.generation)).toBe(true);
  });

  it('requires an uncached task to read its own history after a different task synced', async () => {
    const f = historyFixture();
    await syncSessionMessageWindow(f.input);
    expect(f.presentation()).toEqual({ syncingWhileEmpty: false, emptyMessage: undefined });
    f.input.historyConfirmation.key = JSON.stringify(['d1', 's2', 2]);
    expect(f.presentation({ status: 'online', targetAvailable: false })).toEqual({
      syncingWhileEmpty: false, emptyMessage: '历史消息尚未缓存，连接电脑后同步',
    });
    expect(f.presentation()).toEqual({ syncingWhileEmpty: true, emptyMessage: undefined });
    f.input.readMetadata.mockResolvedValue({ ...session, id: 's2' });
    await syncSessionMessageWindow(f.input);
    expect(f.presentation()).toEqual({ syncingWhileEmpty: false, emptyMessage: undefined });
  });

  it.each(['metadata', 'projection'])('recognizes fetched empty history even if %s fails', async (failedRead) => {
    const f = historyFixture();
    const failure = new Error(`[INVOKE_TIMEOUT] ${failedRead}`);
    if (failedRead === 'metadata') f.input.readMetadata.mockRejectedValue(failure);
    await expect(waitForIndependentSnapshotReads([
      syncSessionMessageWindow(f.input),
      failedRead === 'projection' ? Promise.reject(failure) : Promise.resolve(),
    ])).rejects.toThrow(failedRead);
    expect(f.presentation()).toEqual({ syncingWhileEmpty: false, emptyMessage: undefined });
  });

  it.each(['visit', 'connection'])('does not let a late empty read certify a later %s', async (change) => {
    const f = historyFixture();
    const history = deferred<MessagePageRetryResult>();
    f.input.readLatest.mockReturnValueOnce(history.promise);
    const result = syncSessionMessageWindow(f.input);
    if (change === 'visit') f.input.historyConfirmation.generationRef.current += 1;
    else f.input.isCurrent.mockReturnValue(false);
    history.resolve({ ...page, messages: [] });
    await result;
    expect(f.presentation({ status: 'online', targetAvailable: false })).toEqual({
      syncingWhileEmpty: false, emptyMessage: '历史消息尚未缓存，连接电脑后同步',
    });
  });

  it('confirms a verified unchanged cached window without fetching another page', async () => {
    const f = historyFixture();
    const emptySession = { ...session, _count: { messages: 0 } };
    f.input.isReopen = true;
    f.input.storedSession = emptySession;
    f.input.readMetadata.mockResolvedValue(emptySession);
    f.input.isWindowSynced.mockReturnValue(true);
    await syncSessionMessageWindow({
      ...f.input, historyConfirmation: { ...f.input.historyConfirmation, source: () => 'raw' },
    });
    expect(f.input.readLatest).not.toHaveBeenCalled();
    expect(isSessionReadingTailFresh({
      snapshot: { ready: false, stale: false }, cacheRestoring: false,
      historyRead: f.state.historyRead, subscriptionIdentity: f.input.historyConfirmation.key,
      detailGeneration: f.input.historyConfirmation.detailGeneration,
    })).toBe(true);
    expect(f.presentation({ status: 'stopped' })).toEqual({ syncingWhileEmpty: false, emptyMessage: undefined });
  });
});

describe('independent session history sync', () => {
  it.each([false, true])('commits history and preserves pagination when projection fails (reopen=%s)', async (isReopen) => {
    const input = fixture(isReopen);
    const history = deferred<MessagePageRetryResult>();
    input.readLatest.mockReturnValue(history.promise);
    const projectionError = new Error('[INVOKE_TIMEOUT] projection');
    const result = Promise.allSettled([
      syncSessionMessageWindow(input),
      Promise.reject(projectionError),
    ]);
    await Promise.resolve();
    expect(input.commit).not.toHaveBeenCalled();
    history.resolve(page);
    const outcomes = await result;
    expect(input.commit).toHaveBeenCalledWith(session, page);
    expect(shouldKeepOlderMessagesAffordance(input.commit.mock.calls[0][1])).toBe(true);
    expect(outcomes[0].status).toBe('fulfilled');
    expect(outcomes[1]).toEqual({ status: 'rejected', reason: projectionError });
  });

  it('starts cold metadata and history concurrently', async () => {
    const input = fixture();
    const metadata = deferred<RemoteSession>();
    input.readMetadata.mockReturnValue(metadata.promise);
    const result = syncSessionMessageWindow(input);
    expect(input.readLatest).toHaveBeenCalledOnce();
    expect(input.commit).not.toHaveBeenCalled();
    metadata.resolve(session);
    await result;
    expect(input.commit).toHaveBeenCalledWith(session, page);
  });

  it('reconciles cached pagination without refetching unchanged, synced history', async () => {
    const input = fixture(true);
    input.isWindowSynced.mockReturnValue(true);
    await syncSessionMessageWindow(input);
    expect(input.readLatest).not.toHaveBeenCalled();
    expect(input.commit).toHaveBeenCalledWith(session, null);
  });


  it('reads latest history on explicit refresh even with unchanged metadata and a synced raw window', async () => {
    const input = fixture(true);
    input.isWindowSynced.mockReturnValue(true);
    await syncSessionMessageWindow({ ...input, eager: false, forceLatest: true });
    expect(input.readLatest).toHaveBeenCalledOnce();
    expect(input.commit).toHaveBeenCalledWith(session, page);
  });

  it('preserves an explicit history failure instead of accepting the cached window', async () => {
    const f = historyFixture();
    f.input.isReopen = true;
    f.input.isWindowSynced.mockReturnValue(true);
    f.input.readLatest.mockRejectedValue(new Error('[INVOKE_TIMEOUT] history'));
    await expect(syncSessionMessageWindow({ ...f.input, eager: false, forceLatest: true })).rejects.toThrow('history');
    expect(f.state.historyRead).toBeNull();
    expect(f.input.commit).not.toHaveBeenCalled();
  });


  it('does not read or certify history after an explicit metadata refresh fails', async () => {
    const f = historyFixture();
    f.input.isReopen = true;
    f.input.isWindowSynced.mockReturnValue(true);
    f.input.readMetadata.mockRejectedValue(new Error('[INVOKE_TIMEOUT] metadata'));
    await expect(syncSessionMessageWindow({ ...f.input, eager: false, forceLatest: true })).rejects.toThrow('metadata');
    expect(f.input.readLatest).not.toHaveBeenCalled();
    expect(f.input.commit).not.toHaveBeenCalled();
    expect(f.state.historyRead).toBeNull();
  });

  it('does not fetch or mark history from an explicit refresh after metadata loses authority', async () => {
    const input = fixture(true);
    input.isWindowSynced.mockReturnValue(true);
    const metadata = deferred<RemoteSession>();
    input.readMetadata.mockReturnValue(metadata.promise);
    const result = syncSessionMessageWindow({ ...input, eager: false, forceLatest: true });
    input.isCurrent.mockReturnValue(false);
    metadata.resolve(session);
    await result;
    expect(input.readLatest).not.toHaveBeenCalled();
    expect(input.commit).not.toHaveBeenCalled();
  });

  it('does not commit an explicit refresh that completed after losing authority', async () => {
    const input = fixture(true);
    input.isWindowSynced.mockReturnValue(true);
    const started = deferred<void>();
    const history = deferred<MessagePageRetryResult>();
    input.readLatest.mockImplementation(() => {
      started.resolve(undefined);
      return history.promise;
    });
    const result = syncSessionMessageWindow({ ...input, eager: false, forceLatest: true });
    await Promise.race([result, started.promise]);
    expect(input.readLatest).toHaveBeenCalledOnce();
    input.isCurrent.mockReturnValue(false);
    history.resolve(page);
    await result;
    expect(input.commit).not.toHaveBeenCalled();
  });

  it('does not duplicate an already eager latest history read on explicit refresh', async () => {
    const input = fixture(true);
    input.isWindowSynced.mockReturnValue(true);
    await syncSessionMessageWindow({ ...input, eager: true, forceLatest: true });
    expect(input.readLatest).toHaveBeenCalledOnce();
    expect(input.commit).toHaveBeenCalledWith(session, page);
  });

  it('refreshes running history when the host metadata changes', async () => {
    const input = fixture(true);
    const updated = { ...session, updatedAt: '2026-09-05T00:01:00Z' };
    input.isWindowSynced.mockReturnValue(true);
    input.readMetadata.mockResolvedValue(updated);
    await syncSessionMessageWindow(input);
    expect(input.commit).toHaveBeenCalledWith(updated, page);
  });

  it.each([false, true])('does not commit a late page after authority or page identity changes (reopen=%s)', async (isReopen) => {
    const input = fixture(isReopen);
    const history = deferred<MessagePageRetryResult>();
    input.readLatest.mockReturnValue(history.promise);
    const result = syncSessionMessageWindow(input);
    await Promise.resolve();
    input.isCurrent.mockReturnValue(false);
    history.resolve(page);
    await result;
    expect(input.commit).not.toHaveBeenCalled();
  });

  it('does not start a reopened history request after metadata loses authority', async () => {
    const input = fixture(true);
    input.isCurrent.mockReturnValue(false);
    await syncSessionMessageWindow(input);
    expect(input.readLatest).not.toHaveBeenCalled();
    expect(input.commit).not.toHaveBeenCalled();
  });

  it('keeps a real history failure visible without marking the window synced', async () => {
    const input = fixture();
    const error = new Error('[INVOKE_TIMEOUT] history');
    input.readLatest.mockRejectedValue(error);
    await expect(syncSessionMessageWindow(input)).rejects.toBe(error);
    expect(input.commit).not.toHaveBeenCalled();
  });
});
