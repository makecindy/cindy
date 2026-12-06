import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Maker, Session } from '@cindy/maker-core';

import {
  listCodexSessionsWithProductPromptMarker,
  writeCodexHistoryHasProductPrompt,
} from '../session-storage.js';
import {
  invalidateLocalUserPromptRuntimes,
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
  | 'advanceLocalUserPromptRuntimeGeneration'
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
    listCodexMarker.mockClear();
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
    // 元数据读取失败不得静默略过：无法安全跨界就不退役，但必须随结果上报
    // （评审 PRRT_kwDOTgdRUs6_2xCh），否则栅栏盲区里的会话一直用旧提示词。
    expect(result.failedSessionIds).toEqual(['meta-throw']);
  });

  it('registers retirement intent for background-busy sessions and lets the Session gate decide', async () => {
    const maker = fakeMaker([
      fakeSession('with-task', 'pi', { backgroundTasks: 1 }),
      fakeSession('with-wake', 'codex', { wakeContinuations: 2 }),
      fakeSession('clean', 'claude-code'),
    ]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    // codex 标记写入在资格判定内 await，完成顺序不再稳定：按集合比较。
    expect([...result.requestedSessionIds].sort()).toEqual(['clean', 'with-task', 'with-wake']);
    expect(maker.closeCalls.map((call) => call.id).sort()).toEqual([
      'clean',
      'with-task',
      'with-wake',
    ]);
    for (const call of maker.closeCalls) {
      expect(call.opts).toEqual({ afterCurrentTurn: true, soft: true });
    }
    // codex 的标记清理照常先行：退役意图登记后，由 Session 层在回合收口时按
    // 后台实况决定是否立即关闭，真有跨回合工作就留给空闲回收通道。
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

  it('skips retiring a codex session when the marker write fails and reports it', async () => {
    // 两次都失败（含重试）才放弃退役；瞬时失败由重试治愈，不在此场景内
    writeCodexMarker
      .mockRejectedValueOnce(new Error('marker write failed'))
      .mockRejectedValueOnce(new Error('marker write failed again'));
    const maker = fakeMaker([fakeSession('cx-1', 'codex')]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    // 关闭一个 resume 会跳过指令的 codex 运行时等于白关 —— 不退役并如实计数。
    expect(maker.closeCalls.map((call) => call.id)).toEqual([]);
    expect(result.failedSessionIds).toEqual(['cx-1']);
    expect(writeCodexMarker).toHaveBeenCalledTimes(2);
  });

  it('retries a transient codex marker write failure and retires normally', async () => {
    writeCodexMarker.mockRejectedValueOnce(new Error('marker write failed'));
    const maker = fakeMaker([fakeSession('cx-1', 'codex')]);
    const result = await invalidateLocalUserPromptRuntimes(maker);
    // 首次失败后重试成功：退役照常，不计失败（评审 PRRT_kwDOTgdRUs6__59Q）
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
    // still-live 由退役路径清；cold-local 由清扫清；remote-one / gone 边界排除。
    const clearedIds = writeCodexMarker.mock.calls.map((call) => call[0]).sort();
    expect(clearedIds).toEqual(['cold-local', 'still-live']);
    expect(result.coldMarkersCleared).toBe(1);
  });

  it('发布清扫 promise 早于元数据批次：admit 边界等待到的是本轮清扫', async () => {
    const previous = await whenColdCodexMarkerSweepSettled();
    const maker = fakeMaker([fakeSession('live', 'pi')]);
    const runPromise = invalidateLocalUserPromptRuntimes(maker);
    const during = whenColdCodexMarkerSweepSettled();
    // 同一调用周期内，admit 拿到的必须是本轮清扫 promise 而不是上一轮已落定的。
    expect(during).not.toBe(previous);
    await runPromise;
    await during;
  });

  it('发布失效落定信号早于元数据扫描：派发侧等到的是本轮整轮失效（评审 PRRT_kwDOTgdRUs7AAR8A）', async () => {
    const previous = await whenUserPromptInvalidationSettled();
    const maker = fakeMaker([fakeSession('live', 'pi')]);
    // 元数据读取挂起：此窗口内活退役标记尚未发布，派发侧必须等到本轮信号。
    let releaseMeta!: () => void;
    const metaGate = new Promise<null>((resolve) => {
      releaseMeta = () => resolve(null);
    });
    (maker as unknown as { getSessionMeta: () => Promise<null> }).getSessionMeta = () => metaGate;
    const runPromise = invalidateLocalUserPromptRuntimes(maker);
    const during = whenUserPromptInvalidationSettled();
    expect(during).not.toBe(previous);
    // 信号未落定时，派发侧的 await 不会提前返回。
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
    // 冷清扫卡在标记清单读取上：主路径（无活运行时）先跑完，旧实现在此
    // 时刻已复制 markerFailures 快照；随后释放清扫让其写入失败 —— 失败仍须
    // 进 failedSessionIds，否则该会话被误退役、下次原生 resume 静默沿用旧指令。
    let releaseMarkerList!: (ids: string[]) => void;
    const markerListGate = new Promise<string[]>((resolve) => {
      releaseMarkerList = resolve;
    });
    listCodexMarker.mockImplementationOnce(() => markerListGate);
    writeCodexMarker.mockRejectedValueOnce(new Error('late marker write failed'));
    const runPromise = invalidateLocalUserPromptRuntimes(fakeMaker([]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseMarkerList(['cold-1']);
    const result = await runPromise;
    expect(result.failedSessionIds).toEqual(['cold-1']);
  });

  it('清单读取失败时上报 coldSweepFailed，不当成功收尾（评审 Codex P2）', async () => {
    listCodexMarker.mockRejectedValueOnce(new Error('marker list unavailable'));
    const result = await invalidateLocalUserPromptRuntimes(fakeMaker([]));
    expect(result.coldSweepFailed).toBe(true);
  });

  it('清单读取正常时 coldSweepFailed 为 false', async () => {
    const result = await invalidateLocalUserPromptRuntimes(fakeMaker([]));
    expect(result.coldSweepFailed).toBe(false);
  });
});
