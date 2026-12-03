import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Maker, Session } from '@cindy/maker-core';

import { writeCodexHistoryHasProductPrompt } from '../session-storage.js';
import { invalidateLocalUserPromptRuntimes } from '../user-prompt-runtime-invalidation.js';

vi.mock('../session-storage.js', () => ({
  writeCodexHistoryHasProductPrompt: vi.fn(async () => {}),
}));

const writeCodexMarker = vi.mocked(writeCodexHistoryHasProductPrompt);

type InvalidationMaker = Pick<
  Maker,
  'listActiveSessions' | 'getSessionMeta' | 'closeSessionIfCurrent'
>;

function fakeSession(
  id: string,
  agentKind: Session['agentKind'],
  pending: { backgroundTasks?: number; wakeContinuations?: number } = {},
): Session {
  return {
    id,
    agentKind,
    listBackgroundTasks: () => Array.from({ length: pending.backgroundTasks ?? 0 }, () => ({})),
    countPendingWakeContinuations: () => pending.wakeContinuations ?? 0,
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
    advanceLocalUserPromptRuntimeGeneration: () => {},
    listActiveSessions: () => sessions,
    getSessionMeta: async (id: string) =>
      // 未覆盖的 id 返回普通 meta（本地普通会话的常态）；null 与 rejected
      // promise 分别模拟「meta 缺失」与「meta 查询异常」两条排除分支。
      id in metaById ? metaById[id] : { id },
    closeSessionIfCurrent: (async (session: Session, _reason: string, opts?: unknown) => {
      if (closeOutcome instanceof Error) throw closeOutcome;
      closeCalls.push({ id: session.id, opts });
      return closeOutcome;
    }) as Maker['closeSessionIfCurrent'],
    closeCalls,
  } as unknown as InvalidationMaker & { closeCalls: Array<{ id: string; opts: unknown }> };
}

describe('invalidateLocalUserPromptRuntimes', () => {
  beforeEach(() => {
    writeCodexMarker.mockClear();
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
      expect(call.opts).toEqual({ afterCurrentTurn: true });
    }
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
  });

  it('skips sessions with in-flight background work or pending wake continuations', async () => {
    const maker = fakeMaker([
      fakeSession('with-task', 'pi', { backgroundTasks: 1 }),
      fakeSession('with-wake', 'codex', { wakeContinuations: 2 }),
      fakeSession('clean', 'claude-code'),
    ]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(result.requestedSessionIds).toEqual(['clean']);
    expect(maker.closeCalls.map((call) => call.id)).toEqual(['clean']);
    // 未退役的 codex 会话也不清标记（保持「历史已含指令」的事实）。
    expect(writeCodexMarker).not.toHaveBeenCalledWith('with-wake', false);
  });

  it('clears the codex product-prompt marker so the next resume delivers fresh instructions', async () => {
    const maker = fakeMaker([fakeSession('cx-1', 'codex'), fakeSession('pi-1', 'pi')]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(writeCodexMarker).toHaveBeenCalledTimes(1);
    expect(writeCodexMarker).toHaveBeenCalledWith('cx-1', false);
    expect(result.failedSessionIds).toEqual([]);
    expect([...maker.closeCalls.map((call) => call.id)].sort()).toEqual(['cx-1', 'pi-1']);
  });

  it('keeps retiring the session when the codex marker write fails and reports it', async () => {
    writeCodexMarker.mockRejectedValueOnce(new Error('marker write failed'));
    const maker = fakeMaker([fakeSession('cx-1', 'codex')]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    expect(maker.closeCalls.map((call) => call.id)).toEqual(['cx-1']);
    expect(result.failedSessionIds).toEqual(['cx-1']);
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
    });
    expect(maker.closeCalls).toEqual([]);
  });
});
