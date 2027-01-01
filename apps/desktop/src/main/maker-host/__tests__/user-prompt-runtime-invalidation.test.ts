import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Maker, Session } from '@cindy/maker-core';

import {
  listCodexSessionsWithProductPromptMarker,
  writeCodexHistoryHasProductPrompt,
} from '../session-storage.js';
import {
  invalidateLocalUserPromptRuntimes,
  resetColdCodexMarkerSweep,
  resetColdCodexMarkerSweepForTests,
  whenColdCodexMarkerSweepSettled,
  whenUserPromptInvalidationSettled,
} from '../user-prompt-runtime-invalidation.js';

vi.mock('../session-storage.js', () => ({
  listCodexSessionsWithProductPromptMarker: vi.fn(async () => []),
  writeCodexHistoryHasProductPrompt: vi.fn(async () => {}),
}));

const writeCodexMarker = vi.mocked(writeCodexHistoryHasProductPrompt);
const listCodexMarker = vi.mocked(listCodexSessionsWithProductPromptMarker);

type InvalidationMaker = Pick<
  Maker,
  | 'listActiveSessions'
  | 'getSessionMeta'
  | 'closeSessionIfCurrent'
  | 'isIsolatedBotSession'
>;

function fakeSession(
  id: string,
  agentKind: Session['agentKind'],
  pending: { backgroundTasks?: number; wakeContinuations?: number } = {},
  extras: Partial<Session> = {},
): Session {
  return {
    id,
    agentKind,
    listBackgroundTasks: () => Array.from({ length: pending.backgroundTasks ?? 0 }, () => ({})),
    countPendingWakeContinuations: () => pending.wakeContinuations ?? 0,
    ...extras,
  } as unknown as Session;
}

type MetaOverride = Record<string, unknown> | null | Promise<never>;

function fakeMaker(
  sessions: Session[],
  metaById: Record<string, MetaOverride> = {},
  closeOutcome: 'closed' | 'deferred' | Error = 'closed',
): InvalidationMaker & { closeCalls: Array<{ id: string; opts: unknown }> } {
  const closeCalls: Array<{ id: string; opts: unknown }> = [];
  return {
    listActiveSessions: () => sessions,
    getSessionMeta: async (id: string) =>
      id in metaById ? metaById[id] : { id, agentKind: sessions.find((session) => session.id === id)?.agentKind ?? 'codex' },
    closeSessionIfCurrent: (async (session: Session, _reason: string, opts?: unknown) => {
      if (closeOutcome instanceof Error) throw closeOutcome;
      closeCalls.push({ id: session.id, opts });
      return closeOutcome;
    }) as Maker['closeSessionIfCurrent'],
    isIsolatedBotSession: () => false,
    closeCalls,
  } as unknown as InvalidationMaker & { closeCalls: Array<{ id: string; opts: unknown }> };
}

describe('invalidateLocalUserPromptRuntimes', () => {
  beforeEach(() => {
    resetColdCodexMarkerSweepForTests();
    listCodexMarker.mockReset().mockResolvedValue([]);
    writeCodexMarker.mockReset().mockResolvedValue(undefined);
  });

  it('excludes internal runtimes marked startupUserPromptRevision null from retirement candidates', async () => {
    const maker = fakeMaker([
      fakeSession('learn-1', 'pi', {}, { startupUserPromptRevision: null }),
      fakeSession('tidy-1', 'codex', {}, { startupUserPromptRevision: null }),
      fakeSession('plain-1', 'pi'),
    ]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.requestedSessionIds).toEqual(['plain-1']);
  });

  it('skips runtimes already started from the saved revision', async () => {
    const maker = fakeMaker([
      fakeSession('same-1', 'pi', {}, { startupUserPromptRevision: 'rev-2' }),
      fakeSession('stale-1', 'pi', {}, { startupUserPromptRevision: 'rev-1' }),
    ]);
    const result = await invalidateLocalUserPromptRuntimes(maker, undefined, 'rev-2');
    expect(result.requestedSessionIds).toEqual(['stale-1']);
  });

  it('closes eligible local ordinary runtimes of every user-prompt harness with deferred-after-turn semantics', async () => {
    const maker = fakeMaker([
      fakeSession('pi-1', 'pi'),
      fakeSession('cc-1', 'claude-code'),
      fakeSession('cx-1', 'codex'),
    ]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.requestedSessionIds).toEqual(['pi-1', 'cc-1', 'cx-1']);
    expect(result.deferredSessionIds).toEqual([]);
    expect(result.failedSessionIds).toEqual([]);
    expect(maker.closeCalls.map((call) => call.id)).toEqual(['pi-1', 'cc-1', 'cx-1']);
    for (const call of maker.closeCalls) {
      expect(call.opts).toEqual({ afterCurrentTurn: true, soft: true });
    }
  });

  it('excludes isolated bot sessions from retirement and cold marker sweeps', async () => {
    const maker = {
      ...fakeMaker([fakeSession('pi-1', 'pi'), fakeSession('bot-1', 'pi')]),
      isIsolatedBotSession: (id: string) => id === 'bot-1',
    } as unknown as InvalidationMaker & { closeCalls: Array<{ id: string; opts: unknown }> };
    listCodexMarker.mockResolvedValueOnce(['bot-1']);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.requestedSessionIds).toEqual(['pi-1']);
    expect(result.deferredSessionIds).toEqual([]);
    expect(result.failedSessionIds).toEqual([]);
    expect(maker.closeCalls.map((call) => call.id)).toEqual(['pi-1']);
    expect(writeCodexMarker).not.toHaveBeenCalled();
    expect(result.coldMarkersCleared).toBe(0);
  });

  it('counts deferred runtimes (mid-turn) without treating them as failures', async () => {
    const maker = fakeMaker([fakeSession('busy-1', 'pi')], {}, 'deferred');
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.requestedSessionIds).toEqual(['busy-1']);
    expect(result.deferredSessionIds).toEqual(['busy-1']);
    expect(result.failedSessionIds).toEqual([]);
  });

  it('excludes remote-hosted, agent-device, review, acp and unknown-meta sessions', async () => {
    const maker = fakeMaker(
      [
        fakeSession('remote', 'pi'),
        fakeSession('device', 'pi'),
        fakeSession('review', 'pi'),
        fakeSession('acp', 'acp'),
        fakeSession('meta-null', 'pi'),
        fakeSession('meta-throw', 'pi'),
        fakeSession('ok', 'pi'),
      ],
      {
        remote: { id: 'remote', remoteHostId: 'host-1' },
        device: { id: 'device', agentDeviceId: 'dev-1' },
        review: { id: 'review', reviewMode: true },
        'meta-null': null,
        'meta-throw': Promise.reject(new Error('meta lookup failed')),
        ok: { id: 'ok' },
      },
    );
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.requestedSessionIds).toEqual(['ok']);
    expect(maker.closeCalls.map((call) => call.id)).toEqual(['ok']);
    expect(result.failedSessionIds).toEqual(['meta-throw']);
  });

  it('registers retirement intent for background-busy sessions and lets the Session gate decide', async () => {
    const maker = fakeMaker([
      fakeSession('with-task', 'pi', { backgroundTasks: 1 }),
      fakeSession('with-wake', 'codex', { wakeContinuations: 2 }),
      fakeSession('clean', 'claude-code'),
    ]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect([...result.requestedSessionIds].sort()).toEqual(['clean', 'with-task', 'with-wake']);
    expect(maker.closeCalls.map((call) => call.id).sort()).toEqual([
      'clean',
      'with-task',
      'with-wake',
    ]);
    for (const call of maker.closeCalls) {
      expect(call.opts).toEqual({ afterCurrentTurn: true, soft: true });
    }
    expect(writeCodexMarker).toHaveBeenCalledWith('with-wake', false);
  });

  it('clears the codex product-prompt marker so the next resume delivers fresh instructions', async () => {
    const maker = fakeMaker([fakeSession('cx-1', 'codex'), fakeSession('pi-1', 'pi')]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(writeCodexMarker).toHaveBeenCalledTimes(1);
    expect(writeCodexMarker).toHaveBeenCalledWith('cx-1', false);
    expect(result.failedSessionIds).toEqual([]);
    expect([...maker.closeCalls.map((call) => call.id)].sort()).toEqual(['cx-1', 'pi-1']);
  });

  it('skips retiring a codex session when the marker write fails, reports it, and keeps the barrier unconfirmed until the retried marker clears', async () => {
    writeCodexMarker
      .mockRejectedValueOnce(new Error('marker write failed'))
      .mockRejectedValueOnce(new Error('marker write failed again'))
      .mockResolvedValueOnce(undefined);
    const maker = fakeMaker([fakeSession('cx-1', 'codex')]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(maker.closeCalls.map((call) => call.id)).toEqual([]);
    expect(result.failedSessionIds).toEqual(['cx-1']);
    expect(result.coldSweepFailed).toBe(true);
    expect(writeCodexMarker).toHaveBeenCalledTimes(2);
    await expect(whenColdCodexMarkerSweepSettled()).resolves.toBeUndefined();
    expect(writeCodexMarker).toHaveBeenCalledTimes(3);
  });

  it('leaves the barrier unconfirmed when the retried live marker write keeps failing (Codex P2)', async () => {
    writeCodexMarker.mockRejectedValue(new Error('marker write failed'));
    const maker = fakeMaker([fakeSession('cx-1', 'codex')]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.failedSessionIds).toEqual(['cx-1']);
    expect(result.coldSweepFailed).toBe(true);
    await expect(whenColdCodexMarkerSweepSettled()).rejects.toThrow('marker write failed');
  });

  it('retries a transient codex marker write failure and retires normally', async () => {
    writeCodexMarker.mockRejectedValueOnce(new Error('marker write failed'));
    const maker = fakeMaker([fakeSession('cx-1', 'codex')]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(writeCodexMarker).toHaveBeenCalledTimes(2);
    expect(result.failedSessionIds).toEqual([]);
    expect(maker.closeCalls.map((call) => call.id)).toEqual(['cx-1']);
  });

  it('collects per-session close failures without aborting the sweep', async () => {
    const maker = fakeMaker(
      [fakeSession('a', 'pi'), fakeSession('b', 'pi')],
      { a: { id: 'a' }, b: { id: 'b' } },
      new Error('close failed'),
    );
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.requestedSessionIds).toEqual(['a', 'b']);
    expect(result.failedSessionIds).toEqual(['a', 'b']);
  });

  it('does nothing when no ordinary runtimes are live', async () => {
    const maker = fakeMaker([]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result).toEqual({
      requestedSessionIds: [],
      deferredSessionIds: [],
      failedSessionIds: [],
      coldMarkersCleared: 0,
      coldSweepFailed: false,
    });
    expect(maker.closeCalls).toEqual([]);
  });

  it('clears stale product-prompt markers on cold local codex sessions but skips live, remote and unknown boundaries', async () => {
    listCodexMarker.mockResolvedValueOnce(['cold-local', 'still-live', 'remote-one', 'gone']);
    const maker = fakeMaker(
      [fakeSession('still-live', 'codex')],
      {
        'remote-one': { id: 'remote-one', remoteHostId: 'other-box' },
        gone: null,
      },
    );
    const result = await invalidateLocalUserPromptRuntimes(maker);
    const clearedIds = writeCodexMarker.mock.calls.map((call) => call[0]).sort();
    expect(clearedIds).toEqual(['cold-local', 'still-live']);
    expect(result.coldMarkersCleared).toBe(1);
  });

  it('发布清扫 promise 早于元数据批次：admit 边界等待到的是本轮清扫', async () => {
    const maker = fakeMaker([fakeSession('live', 'pi')]);
    const previous = whenColdCodexMarkerSweepSettled();
    const runPromise = invalidateLocalUserPromptRuntimes(maker);
    const during = whenColdCodexMarkerSweepSettled();
    expect(during).not.toBe(previous);
    await runPromise;
    await during;
  });

  it('发布失效落定信号早于元数据扫描：派发侧等到的是本轮整轮失效（评审 PRRT_kwDOTgdRUs7AAR8A）', async () => {
    const previous = await whenUserPromptInvalidationSettled();
    const maker = fakeMaker([fakeSession('live', 'pi')]);
    let releaseMeta!: () => void;
    const metaGate = new Promise<null>((resolve) => {
      releaseMeta = () => resolve(null);
    });
    (maker as unknown as { getSessionMeta: () => Promise<null> }).getSessionMeta = () => metaGate;
    const runPromise = invalidateLocalUserPromptRuntimes(maker);
    const during = whenUserPromptInvalidationSettled();
    expect(during).not.toBe(previous);
    let settled = false;
    void during.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    releaseMeta();
    await runPromise;
    await during;
    expect(settled).toBe(true);
  });

  it('清扫落定后再快照失败集合：晚到的冷清扫失败不被漏报（评审 Greptile P2）', async () => {
    let releaseMarkerList!: (ids: string[]) => void;
    const markerListGate = new Promise<string[]>((resolve) => {
      releaseMarkerList = resolve;
    });
    listCodexMarker.mockImplementationOnce(() => markerListGate);
    writeCodexMarker.mockRejectedValue(new Error('late marker write failed'));
    const maker = fakeMaker([]);
    const runPromise = invalidateLocalUserPromptRuntimes(maker);
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseMarkerList(['cold-1']);
    const result = await runPromise;
    expect(result.failedSessionIds).toEqual(['cold-1']);
    expect(result.coldSweepFailed).toBe(true);
    writeCodexMarker.mockResolvedValue(undefined);
    await expect(whenColdCodexMarkerSweepSettled()).resolves.toBeUndefined();
    expect(listCodexMarker).toHaveBeenCalledTimes(2);
  });

  it('冷会话 marker 清扫重试后仍失败时，门禁不确认，准入重跑仍失败则阻塞冷恢复并上报失败（Codex P2）', async () => {
    listCodexMarker.mockResolvedValue(['cold-1']);
    writeCodexMarker.mockRejectedValue(new Error('marker write failed'));
    const maker = fakeMaker([]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.failedSessionIds).toEqual(['cold-1']);
    expect(result.coldMarkersCleared).toBe(0);
    expect(result.coldSweepFailed).toBe(true);
    await expect(whenColdCodexMarkerSweepSettled()).rejects.toThrow('marker write failed');
    expect(writeCodexMarker).toHaveBeenCalledWith('cold-1', false);
    expect(writeCodexMarker.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it('存储恢复后，准入时的重跑确认清扫干净并放行冷恢复', async () => {
    listCodexMarker.mockResolvedValue(['cold-1']);
    writeCodexMarker.mockRejectedValue(new Error('marker write failed'));
    const maker = fakeMaker([]);
    await invalidateLocalUserPromptRuntimes(maker);
    writeCodexMarker.mockResolvedValue(undefined);
    await expect(whenColdCodexMarkerSweepSettled()).resolves.toBeUndefined();
    expect(writeCodexMarker).toHaveBeenCalledWith('cold-1', false);
  });

  it('冷会话 marker 清扫瞬时失败后重试成功时，放行冷恢复（Codex P2）', async () => {
    listCodexMarker.mockResolvedValueOnce(['cold-1']);
    writeCodexMarker
      .mockRejectedValueOnce(new Error('transient marker write failed'))
      .mockResolvedValueOnce(undefined);
    const maker = fakeMaker([]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.failedSessionIds).toEqual([]);
    expect(result.coldMarkersCleared).toBe(1);
    await expect(whenColdCodexMarkerSweepSettled()).resolves.toBeUndefined();
    expect(listCodexMarker).toHaveBeenCalledTimes(1);
  });

  it('清单读取失败时清扫未确认：上报 coldSweepFailed，准入重跑确认后才放行（Codex P2）', async () => {
    listCodexMarker.mockRejectedValueOnce(new Error('marker list unavailable'));
    const maker = fakeMaker([]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.coldSweepFailed).toBe(true);
    await expect(whenColdCodexMarkerSweepSettled()).resolves.toBeUndefined();
    expect(listCodexMarker).toHaveBeenCalledTimes(2);
  });

  it('清单持续读取失败时，准入重跑仍无法确认，阻塞冷恢复', async () => {
    listCodexMarker.mockRejectedValue(new Error('marker list unavailable'));
    const maker = fakeMaker([]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.coldSweepFailed).toBe(true);
    await expect(whenColdCodexMarkerSweepSettled()).rejects.toThrow('marker list unavailable');
  });

  it('marker 候选的元数据读取失败同样不确认清扫', async () => {
    listCodexMarker.mockResolvedValue(['cold-1']);
    const maker = fakeMaker([], { 'cold-1': Promise.reject(new Error('meta lookup failed')) });
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.coldSweepFailed).toBe(true);
    expect(writeCodexMarker).not.toHaveBeenCalled();
    await expect(whenColdCodexMarkerSweepSettled()).rejects.toThrow('meta lookup failed');
  });

  it('账号切换后旧 owner 的清扫失败不阻塞新 owner 的冷恢复（Codex P2）', async () => {
    listCodexMarker.mockRejectedValue(new Error('account A storage unavailable'));
    const accountA = fakeMaker([]);
    const accountB = fakeMaker([]);
    const result = await invalidateLocalUserPromptRuntimes(accountA);
    expect(result.coldSweepFailed).toBe(true);
    await expect(whenColdCodexMarkerSweepSettled()).rejects.toThrow('account A storage unavailable');
    resetColdCodexMarkerSweep();
    listCodexMarker.mockResolvedValue([]);
    await expect(whenColdCodexMarkerSweepSettled()).resolves.toBeUndefined();
    expect(listCodexMarker).toHaveBeenCalledTimes(2);
  });

  it('清单读取正常时 coldSweepFailed 为 false', async () => {
    const result = await invalidateLocalUserPromptRuntimes(fakeMaker([]));
    expect(result.coldSweepFailed).toBe(false);
  });

  it('barrier covers a live marker clear still inside its built-in retry window (Codex P2)', async () => {
    writeCodexMarker.mockRejectedValueOnce(new Error('marker write failed'));
    const maker = fakeMaker([fakeSession('cx-1', 'codex')]);
    let settled = false;
    void whenColdCodexMarkerSweepSettled().then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.coldSweepFailed).toBe(false);
    await Promise.resolve();
    await vi.waitFor(() => {
      expect(settled).toBe(true);
    });
    expect(writeCodexMarker).toHaveBeenCalledTimes(2);
    expect(maker.closeCalls.map((call) => call.id)).toEqual(['cx-1']);
  });

  it('a failed live marker write stays in the ledger across owner boundaries until retried clear confirms it (Codex P2)', async () => {
    writeCodexMarker.mockRejectedValue(new Error('marker write failed'));
    const accountA = fakeMaker([fakeSession('cx-1', 'codex')]);
    const resultA = await invalidateLocalUserPromptRuntimes(accountA);
    expect(resultA.failedSessionIds).toEqual(['cx-1']);
    expect(resultA.coldSweepFailed).toBe(true);
    await expect(whenColdCodexMarkerSweepSettled()).rejects.toThrow('marker write failed');
    resetColdCodexMarkerSweep();
    writeCodexMarker.mockResolvedValue(undefined);
    const accountB = fakeMaker([]);
    const resultB = await invalidateLocalUserPromptRuntimes(accountB);
    expect(resultB.coldSweepFailed).toBe(false);
    expect(resultB.failedSessionIds).toEqual([]);
    expect(writeCodexMarker).toHaveBeenLastCalledWith('cx-1', false);
    expect(accountB.closeCalls).toEqual([]);
  });

  it('superseded sweeps reject waiting admissions instead of resolving against the previous owner (Codex P2)', async () => {
    listCodexMarker.mockRejectedValue(new Error('account A storage unavailable'));
    const accountA = fakeMaker([]);
    await invalidateLocalUserPromptRuntimes(accountA);
    const waiting = whenColdCodexMarkerSweepSettled();
    resetColdCodexMarkerSweep();
    listCodexMarker.mockResolvedValue([]);
    await invalidateLocalUserPromptRuntimes(fakeMaker([]));
    await expect(waiting).rejects.toThrow('superseded');
  });

  it('a superseded cold scan never issues a stale marker clear after its metadata gate resolves (Codex P2)', async () => {
    let releaseOld: (() => void) | undefined;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    listCodexMarker
      .mockImplementationOnce(() => oldGate.then(() => ['cold-1']))
      .mockResolvedValue(['cold-1']);
    const oldRun = invalidateLocalUserPromptRuntimes(fakeMaker([]));
    void oldRun.catch(() => undefined);
    resetColdCodexMarkerSweep();

    let releaseNew: (() => void) | undefined;
    const newGate = new Promise<void>((resolve) => {
      releaseNew = resolve;
    });
    listCodexMarker.mockImplementationOnce(() => newGate.then(() => ['cold-1']));
    const newRun = invalidateLocalUserPromptRuntimes(fakeMaker([]));
    await vi.waitFor(() => {
      expect(listCodexMarker).toHaveBeenCalledTimes(2);
    });

    releaseOld?.();
    await expect(oldRun).resolves.toMatchObject({ coldSweepFailed: true });
    expect(writeCodexMarker).not.toHaveBeenCalled();

    releaseNew?.();
    await expect(newRun).resolves.toMatchObject({ coldSweepFailed: false });
    expect(writeCodexMarker).toHaveBeenCalledTimes(1);
    expect(writeCodexMarker).toHaveBeenCalledWith('cold-1', false);
  });
});
