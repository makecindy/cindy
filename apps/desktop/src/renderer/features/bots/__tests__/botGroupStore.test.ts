// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotGroupChangedPayload, BotGroupDetail, BotGroupSummary, BotGroupThreadSummary } from '../../../../shared/botGroupChat';
import { applyOptimisticBotGroupMainRead, applyOptimisticBotGroupThreadRead, getBotGroupListSnapshot, refreshBotGroups, resetBotGroupStoreForTests, startBotGroupSync, subscribeBotGroups, subscribeOptimisticBotGroupThreadRead, syncBotGroupSummaryFromDetail } from '../botGroupStore';
import { beginBotGroupDetailRead, cachedBotGroupDetail } from '../botGroupDetailCache';
import { getAllDraftAttachmentUrls, getDraft, saveDraft } from '@/lib/composerDraftStore';
import { botGroupThreadDraftKey } from '../botGroupAttachments';
import { getBotLastReadAt, markBotRead, resetBotReadStateForTests, startBotReadStateSync, getBotReadStateSyncStatus } from '../botReadState';
import { botReadStateFixture } from './botReadStateFixture';

const dataOwner = vi.hoisted(() => ({ generation: 1 }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: dataOwner.generation }),
  isDataOwnerGenerationCurrent: (owner: { generation: number }) => owner.generation === dataOwner.generation,
  isDataOwnerPushCurrent: () => true,
  subscribeDataOwnerGeneration: () => () => {},
}));

const summary = (name: string): BotGroupSummary => ({
  id: 'g1', name, replyMode: 'all', speakingMode: 'auto', members: [], organizerBotId: null, projectDir: null,
  lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
});

let push: (payload: BotGroupChangedPayload, stamp?: unknown) => void = () => {};
let authChanged: ((state: { isAuthenticated: boolean; dataOwnerId?: string | null; ownerGeneration?: number }) => void) | undefined;
const listBotGroups = vi.fn();
const chatDisplayCache = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  dataOwner.generation = 1;
  authChanged = undefined;
  resetBotGroupStoreForTests();
  listBotGroups.mockReset().mockResolvedValue({ ok: true, groups: [summary('周末出游')] });
  chatDisplayCache.mockReset().mockResolvedValue(null);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onAuthStateChange: (cb: NonNullable<typeof authChanged>) => {
        authChanged = cb;
        return () => {
          if (authChanged === cb) authChanged = undefined;
        };
      },
      maker: { listBotGroups, chatDisplayCache, onBotGroupChanged: (cb: typeof push) => { push = cb; return () => {}; } },
    },
  });
});

afterEach(() => {
  resetBotGroupStoreForTests();
  vi.useRealTimers();
});

describe('group list mirror', () => {
  it.each([6, 99])('updates read markers without guessing the group count from a partial thread and a count of %s', async count => {
    const group = { ...summary('Group'), serverUnread: { count, mentioned: true } };
    const thread: BotGroupThreadSummary = {
      rootId: 'thread', rootAuthorName: 'Peer', rootAuthorBotId: null, rootText: 'Topic',
      replyCount: 10, unread: { count: 10, mentioned: true }, following: false, lastReply: null,
    };
    const detail: BotGroupDetail = { ...group, messages: [], hasMoreBefore: true, readSequence: '1',
      round: { status: 'idle', speakers: [], canContinue: false }, plans: [], threads: [thread] };
    listBotGroups.mockResolvedValue({ ok: true, groups: [group] });
    refreshBotGroups();
    await vi.advanceTimersByTimeAsync(0);
    beginBotGroupDetailRead({ dataOwnerId: 'owner', generation: 1 }, 'g1', false)(detail);
    const cleared = vi.fn();
    const stop = subscribeOptimisticBotGroupThreadRead(cleared);
    try {
      const settle = applyOptimisticBotGroupMainRead('g1', '3');
      expect(cachedBotGroupDetail('g1', false)?.readSequence).toBe('3');
      expect(getBotGroupListSnapshot().groups[0]?.serverUnread).toEqual(group.serverUnread);
      settle(false);
      expect(cachedBotGroupDetail('g1', false)?.readSequence).toBe('1');
      applyOptimisticBotGroupThreadRead('g1', 'thread');
      expect(cleared).toHaveBeenCalledExactlyOnceWith('g1', 'thread');
      expect(cachedBotGroupDetail('g1', false)?.threads?.[0]?.unread).toEqual({ count: 0, mentioned: false });
      expect(getBotGroupListSnapshot().groups[0]?.serverUnread).toEqual(group.serverUnread);
      const projected = { count: count === 99 ? 99 : 5, mentioned: false };
      listBotGroups.mockResolvedValue({ ok: true, groups: [{ ...group, serverUnread: projected }] });
      refreshBotGroups();
      await vi.advanceTimersByTimeAsync(0);
      expect(getBotGroupListSnapshot().groups[0]?.serverUnread).toEqual(projected);
    } finally { stop(); }
  });

  it('retains a newly discovered group acknowledgement across a stale list and hiding another group', async () => {
    resetBotReadStateForTests();
    const reads = botReadStateFixture();
    Object.assign(window.electronAPI.maker, reads.bridge);
    const stopReads = startBotReadStateSync();
    const stopGroups = startBotGroupSync();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(getBotReadStateSyncStatus().phase).toBe('ready');
      let finish!: (value: unknown) => void;
      listBotGroups.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      refreshBotGroups();
      markBotRead('group:new', 300); markBotRead('group:g1', 200);
      finish({ ok: true, groups: [] });
      await vi.advanceTimersByTimeAsync(0);
      push({ groupId: 'g1', change: 'list', listState: { hidden: true, revision: 1 } });
      expect(getBotLastReadAt('group:new')).toBe(300);
      expect(getBotLastReadAt('group:g1')).toBe(200);
      expect(getBotGroupListSnapshot().groups).toEqual([]);
    } finally {
      stopGroups(); stopReads(); resetBotReadStateForTests();
      await reads.bridge.botReadState({ owner: { dataOwnerId: 'owner', generation: 1 }, action: 'snapshot' });
      reads.dispose();
    }
  });
  it('loads and updates a secondary group mirror without replacing the shared display cache', async () => {
    window.history.replaceState({}, '', '/?secondaryWindow=1');
    const stop = startBotGroupSync();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(getBotGroupListSnapshot().groups[0]?.id).toBe('g1');
      listBotGroups.mockResolvedValue({ ok: true, groups: [summary('Renamed')] });
      push({ groupId: 'g1', change: 'updated' }); await vi.advanceTimersByTimeAsync(300);
      expect(getBotGroupListSnapshot().groups[0]?.name).toBe('Renamed');
      expect(chatDisplayCache.mock.calls.every(([request]) => request.action === 'read')).toBe(true);
    } finally { stop(); window.history.replaceState({}, '', '/'); }
  });
  it.each(['deleted', 'hidden'] as const)('discards closed thread drafts on an authoritative %s push', async boundary => {
    const scope = botGroupThreadDraftKey('g1', 'closed-root');
    const url = 'cindy-media://blobs/closed-thread.png';
    saveDraft(scope, { text: null, attachments: [{ id: 'closed-photo', name: 'photo.png', ext: '.png',
      category: 'image', mimeType: 'image/png', size: 12, path: '', url }] });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    push(boundary === 'deleted' ? { groupId: 'g1', change: 'deleted' }
      : { groupId: 'g1', change: 'list', listState: { hidden: true, revision: 1 } });
    expect(getDraft(scope)).toBeUndefined();
    expect(getAllDraftAttachmentUrls()).not.toContain(url);
    stop();
  });

  it('shows saved groups during a pending refresh and does not resurrect a fresh deletion', async () => {
    let finish!: (value: unknown) => void;
    listBotGroups.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    chatDisplayCache.mockResolvedValueOnce([summary('Saved group')]);
    refreshBotGroups();
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupListSnapshot().groups[0]?.name).toBe('Saved group');
    finish({ ok: true, groups: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupListSnapshot().groups).toEqual([]);
    resetBotGroupStoreForTests();
    let disk!: (value: unknown) => void;
    chatDisplayCache.mockImplementationOnce(() => new Promise(resolve => { disk = resolve; }));
    listBotGroups.mockResolvedValueOnce({ ok: true, groups: [] });
    refreshBotGroups();
    await vi.advanceTimersByTimeAsync(0);
    disk([summary('Deleted group')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupListSnapshot().groups).toEqual([]);
  });
  it.each(['response', 'exception'])('recovers a stale running row after a failed %s without another push', async failure => {
    const running: BotGroupSummary = { ...summary('工作测试群'), speakingBotIds: ['Lucky'],
      openPlan: { id: 'plan', status: 'running', currentStep: 3, stepCount: 4, currentBotName: 'Lucky', currentStepStatus: 'running' } };
    listBotGroups.mockResolvedValueOnce({ ok: true, groups: [running] });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    if (failure === 'response') listBotGroups.mockResolvedValueOnce({ ok: false });
    else listBotGroups.mockRejectedValueOnce(new Error('disconnected'));
    push({ groupId: 'g1', change: 'messages' });
    await vi.advanceTimersByTimeAsync(300);
    expect(getBotGroupListSnapshot().groups[0]!.speakingBotIds).toEqual(['Lucky']);
    listBotGroups.mockResolvedValue({ ok: true, groups: [{ ...running, speakingBotIds: [], openPlan: null }] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(getBotGroupListSnapshot().groups[0]!.speakingBotIds).toEqual([]);
    expect(getBotGroupListSnapshot().groups[0]!.openPlan).toBeNull();
    expect(listBotGroups).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60000);
    expect(listBotGroups).toHaveBeenCalledTimes(3);
    stop();
  });

  it('reads once per burst of pushes and keeps the snapshot when nothing changed', async () => {
    const stop = startBotGroupSync();
    await vi.runAllTimersAsync();
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    const first = getBotGroupListSnapshot();
    const listener = vi.fn();
    const unsubscribe = subscribeBotGroups(listener);
    for (let index = 0; index < 5; index += 1) push({ groupId: 'g1', change: 'messages' });
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(listBotGroups).toHaveBeenCalledTimes(2);
    expect(listener).not.toHaveBeenCalled();
    expect(getBotGroupListSnapshot()).toBe(first);
    listBotGroups.mockResolvedValue({ ok: true, groups: [summary('读书会')] });
    push({ groupId: 'g1', change: 'updated' });
    await vi.advanceTimersByTimeAsync(300);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getBotGroupListSnapshot().groups[0]!.name).toBe('读书会');
    unsubscribe();
    stop();
  });

  it('backs off repeated failures and resets the delay after an unchanged successful read', async () => {
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    listBotGroups.mockResolvedValue({ ok: false });
    push({ groupId: 'g1', change: 'plan' });
    await vi.advanceTimersByTimeAsync(300);
    for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
      const calls = listBotGroups.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(listBotGroups).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(listBotGroups).toHaveBeenCalledTimes(calls + 1);
    }
    listBotGroups.mockResolvedValue({ ok: true, groups: [summary('周末出游')] });
    await vi.advanceTimersByTimeAsync(30000);
    const recovered = getBotGroupListSnapshot();
    listBotGroups.mockRejectedValueOnce(new Error('disconnected again'));
    refreshBotGroups();
    await vi.advanceTimersByTimeAsync(0);
    const calls = listBotGroups.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(listBotGroups).toHaveBeenCalledTimes(calls + 1);
    expect(getBotGroupListSnapshot().groups).toEqual(recovered.groups);
    stop();
  });

  it('lets a new push recover immediately and cancels the pending retry', async () => {
    listBotGroups.mockResolvedValueOnce({ ok: false });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    push({ groupId: 'g1', change: 'messages' });
    await vi.advanceTimersByTimeAsync(300);
    expect(getBotGroupListSnapshot().groups[0]!.name).toBe('周末出游');
    await vi.advanceTimersByTimeAsync(60000);
    expect(listBotGroups).toHaveBeenCalledTimes(2);
    stop();
  });

  it('ignores attachment-only pushes so image downloads do not re-fetch the full group list', async () => {
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    push({ groupId: 'g1', change: 'attachments' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    stop();
  });

  it('coalesces pushes during a retry and never overlaps list requests', async () => {
    let finish!: (result: unknown) => void;
    listBotGroups.mockResolvedValueOnce({ ok: false })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < 5; i++) push({ groupId: 'g1', change: 'messages' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(listBotGroups).toHaveBeenCalledTimes(2);
    finish({ ok: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupListSnapshot().groups[0]!.name).toBe('周末出游');
    await vi.advanceTimersByTimeAsync(60000);
    expect(listBotGroups).toHaveBeenCalledTimes(3);
    stop();
  });

  it.each(['pending retry', 'in-flight failure'])('stops retrying after the last surface unmounts (%s)', async stage => {
    let fail!: (error: Error) => void;
    if (stage === 'in-flight failure') listBotGroups.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    else listBotGroups.mockResolvedValueOnce({ ok: false });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    stop();
    if (stage === 'in-flight failure') fail(new Error('disconnected'));
    await vi.advanceTimersByTimeAsync(60000);
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    expect(getBotGroupListSnapshot().groups).toEqual([]);
  });

  it('keeps the shared retry until the last surface unmounts', async () => {
    listBotGroups.mockResolvedValue({ ok: false });
    const stopFirst = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    const stopSecond = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    stopFirst();
    listBotGroups.mockResolvedValue({ ok: true, groups: [summary('已恢复')] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(getBotGroupListSnapshot().groups[0]!.name).toBe('已恢复');
    stopSecond();
  });

  it.each(['pending retry', 'in-flight failure'])('discards old-owner retries and late failures (%s)', async stage => {
    let fail!: (error: Error) => void;
    if (stage === 'in-flight failure') listBotGroups.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    else listBotGroups.mockResolvedValueOnce({ ok: false });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    dataOwner.generation = 2;
    if (stage === 'in-flight failure') fail(new Error('old owner disconnected'));
    await vi.advanceTimersByTimeAsync(60000);
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    expect(getBotGroupListSnapshot().groups).toEqual([]);
    refreshBotGroups();
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupListSnapshot().groups[0]!.name).toBe('周末出游');
    stop();
  });

  it('waits until retryAt when listBotGroups fails with a rate-limit deadline', async () => {
    const retryAt = Date.now() + 60_000;
    listBotGroups
      .mockResolvedValueOnce({ ok: false, errorCode: 'CHAT_UNAVAILABLE', message: '', retryAt })
      .mockResolvedValueOnce({ ok: true, groups: [summary('恢复后群聊')] });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    push({ groupId: 'g1', change: 'messages' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(54_999);
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(listBotGroups).toHaveBeenCalledTimes(2);
    expect(getBotGroupListSnapshot().groups[0]!.name).toBe('恢复后群聊');
    stop();
  });

  it.each([false, true])('keeps concurrent detail across an older list (summary present: %s)', async warm => {
    const old = { ...summary('Atlas'), serverBacked: true, revision: 5 };
    const detail: BotGroupDetail = { ...old, revision: 6, archived: true, members: [{
      botId: 'self', name: 'Robin', avatar: '', avatarColor: 'gray', status: 'active',
    }], messages: [], plans: [], hasMoreBefore: false, round: { status: 'idle', speakers: [], canContinue: false } };
    if (warm) {
      listBotGroups.mockResolvedValueOnce({ ok: true, groups: [old] });
      refreshBotGroups();
      await vi.advanceTimersByTimeAsync(0);
    }
    let finish!: (value: unknown) => void;
    listBotGroups.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    refreshBotGroups();
    syncBotGroupSummaryFromDetail(detail);
    const other = { ...old, id: 'other' };
    finish({ ok: true, groups: [old, other] });
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupListSnapshot().groups).toEqual([
      expect.objectContaining({ revision: 6, archived: true, members: detail.members }), other,
    ]);
    const restored = { ...old, revision: 7, archived: false };
    listBotGroups.mockResolvedValueOnce({ ok: true, groups: [restored] });
    refreshBotGroups();
    syncBotGroupSummaryFromDetail(detail);
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupListSnapshot().groups).toEqual([restored]);
  });

  it('discards a pending room projection across owner generations', async () => {
    let finish!: (value: unknown) => void;
    listBotGroups.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    refreshBotGroups();
    const old = summary('First account');
    syncBotGroupSummaryFromDetail({ ...old, serverBacked: true, revision: 9, archived: true,
      messages: [], plans: [], hasMoreBefore: false, round: { status: 'idle', speakers: [], canContinue: false } });
    dataOwner.generation++;
    const next = { ...old, name: 'Second account', revision: 1 };
    listBotGroups.mockResolvedValueOnce({ ok: true, groups: [next] });
    refreshBotGroups();
    finish({ ok: true, groups: [old] });
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupListSnapshot().groups).toEqual([next]);
  });

  it('hydrates an archived group summary from loaded detail without leaking detail-only fields', async () => {
    listBotGroups.mockResolvedValueOnce({
      ok: true,
      groups: [{ ...summary('已归档群'), serverBacked: true, archived: true, members: [] }],
    });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupListSnapshot().groups[0]!.members).toEqual([]);

    const detail: BotGroupDetail = {
      ...summary('已归档群'),
      serverBacked: true,
      archived: true,
      selfActorId: 'self-1',
      members: [{
        botId: 'self-1', actorId: 'self-1', actorKind: 'human', isSelf: true, role: 'owner',
        name: 'Me', avatar: '', avatarColor: 'violet', status: 'active',
      }],
      messages: [],
      hasMoreBefore: false,
      plans: [],
      round: { status: 'idle', speakers: [], canContinue: false },
    };
    syncBotGroupSummaryFromDetail(detail);

    const hydrated = getBotGroupListSnapshot().groups[0]!;
    expect(hydrated.members).toHaveLength(1);
    expect(hydrated.members[0]!.role).toBe('owner');
    expect('messages' in hydrated).toBe(false);
    expect('plans' in hydrated).toBe(false);
    expect('round' in hydrated).toBe(false);
    stop();
  });

  it.each(['pushTimer pending before failure', 'passive refresh queued before failure'] as const)(
    'does not break retryAt cooldown when a passive push races an in-flight failure (%s)',
    async mode => {
      let finishFirst!: (value: { ok: false; errorCode: string; message: string; retryAt: number }) => void;
      listBotGroups
        .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
        .mockResolvedValueOnce({ ok: true, groups: [summary('冷却结束后恢复')] });
      const stop = startBotGroupSync();
      expect(listBotGroups).toHaveBeenCalledTimes(1);

      push({ groupId: 'g1', change: 'messages' });
      if (mode === 'passive refresh queued before failure') {
        await vi.advanceTimersByTimeAsync(300);
      }

      const retryAt = Date.now() + 60_000;
      finishFirst({ ok: false, errorCode: 'CHAT_UNAVAILABLE', message: '', retryAt });
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(listBotGroups).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(55_000);
      expect(listBotGroups).toHaveBeenCalledTimes(2);
      expect(getBotGroupListSnapshot().groups[0]!.name).toBe('冷却结束后恢复');
      stop();
    },
  );

  it('preserves persisted archived-group members when cold-start listBotGroups returns empty members', async () => {
    const persistedMember = {
      botId: 'alice-1', actorId: 'alice-1', actorKind: 'human' as const, isSelf: false, role: 'member' as const,
      name: 'Alice', avatar: '', avatarColor: 'violet', status: 'active' as const,
    };
    const persistedArchived = { ...summary('已归档群'), serverBacked: true, archived: true, members: [persistedMember] };
    let resolveCache!: (value: unknown) => void;
    const chatDisplayCache = vi.fn((req: { action: string; value?: unknown }) =>
      req.action === 'read' ? new Promise(resolve => { resolveCache = resolve; }) : Promise.resolve(null),
    );
    (window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI.maker.chatDisplayCache = chatDisplayCache;

    listBotGroups.mockResolvedValueOnce({
      ok: true,
      groups: [{ ...summary('已归档群（新名）'), serverBacked: true, archived: true, members: [] }],
    });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    resolveCache([persistedArchived]);
    await vi.advanceTimersByTimeAsync(0);

    const group = getBotGroupListSnapshot().groups[0]!;
    expect(group.name).toBe('已归档群（新名）');
    expect(group.members).toEqual([persistedMember]);
    const writes = chatDisplayCache.mock.calls.filter(([req]) => req.action === 'write');
    expect(writes.at(-1)?.[0]).toMatchObject({
      action: 'write',
      value: [expect.objectContaining({ id: 'g1', members: [persistedMember] })],
    });
    stop();
  });

  it.each(['AUTH_REQUIRED', 'PERMISSION_DENIED'] as const)(
    'stops automatic timed retries on non-retryable %s responses and IPC rejections',
    async errorCode => {
      listBotGroups.mockResolvedValue({ ok: false, errorCode, message: errorCode });
      const stop = startBotGroupSync();
      await vi.advanceTimersByTimeAsync(0);
      expect(listBotGroups).toHaveBeenCalledTimes(1);
      expect(getBotGroupListSnapshot()).toEqual({ groups: [], loaded: true });

      await vi.advanceTimersByTimeAsync(600_000);
      expect(listBotGroups).toHaveBeenCalledTimes(1);
      stop();

      listBotGroups.mockClear();
      const rejection = errorCode === 'PERMISSION_DENIED'
        ? new Error("Error invoking remote method 'maker:bot-group:list': Error: [PERMISSION_DENIED] denied")
        : new Error("Error invoking remote method 'maker:bot-group:list': Error: [ACCOUNT_REAUTH_REQUIRED] reauth");
      listBotGroups.mockRejectedValue(rejection);
      const stop2 = startBotGroupSync();
      await vi.advanceTimersByTimeAsync(0);
      expect(listBotGroups).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(listBotGroups).toHaveBeenCalledTimes(1);
      stop2();
    },
  );

  it('keeps exponential backoff retries for transient error codes without retryAt', async () => {
    listBotGroups
      .mockResolvedValueOnce({ ok: false, errorCode: 'CHAT_UNAVAILABLE', message: 'CHAT_UNAVAILABLE' })
      .mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_TIMEOUT', message: 'REQUEST_TIMEOUT' })
      .mockResolvedValueOnce({ ok: true, groups: [summary('瞬态恢复群')] });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(listBotGroups).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(listBotGroups).toHaveBeenCalledTimes(3);
    expect(getBotGroupListSnapshot().groups[0]?.name).toBe('瞬态恢复群');
    stop();
  });

  it('recovers from AUTH_REQUIRED on same-owner auth restore, push, owner switch, or explicit refresh', async () => {
    listBotGroups.mockResolvedValue({ ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' });
    const stop = startBotGroupSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(1);

    authChanged?.({ isAuthenticated: true, dataOwnerId: 'other-owner', ownerGeneration: 1 });
    authChanged?.({ isAuthenticated: true, dataOwnerId: 'owner', ownerGeneration: 2 });
    authChanged?.({ isAuthenticated: false, dataOwnerId: 'owner', ownerGeneration: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listBotGroups).toHaveBeenCalledTimes(1);

    listBotGroups.mockResolvedValueOnce({ ok: true, groups: [summary('登录后群聊')] });
    authChanged?.({ isAuthenticated: true, dataOwnerId: 'owner', ownerGeneration: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(2);
    expect(getBotGroupListSnapshot().groups[0]?.name).toBe('登录后群聊');

    authChanged?.({ isAuthenticated: true, dataOwnerId: 'owner', ownerGeneration: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(2);

    let settleStale!: (value: unknown) => void;
    listBotGroups
      .mockImplementationOnce(() => new Promise(resolve => { settleStale = resolve; }))
      .mockResolvedValueOnce({ ok: true, groups: [summary('竞态恢复群')] });
    refreshBotGroups();
    expect(listBotGroups).toHaveBeenCalledTimes(3);
    authChanged?.({ isAuthenticated: true, dataOwnerId: 'owner', ownerGeneration: 1 });
    settleStale({ ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' });
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(4);
    expect(getBotGroupListSnapshot().groups[0]?.name).toBe('竞态恢复群');

    listBotGroups.mockResolvedValue({ ok: false, errorCode: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED' });
    refreshBotGroups();
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(5);
    authChanged?.({ isAuthenticated: true, dataOwnerId: 'owner', ownerGeneration: 1 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listBotGroups).toHaveBeenCalledTimes(5);

    listBotGroups.mockResolvedValueOnce({ ok: true, groups: [summary('推送恢复群')] });
    push({ groupId: 'g1', change: 'updated' });
    await vi.advanceTimersByTimeAsync(300);
    expect(listBotGroups).toHaveBeenCalledTimes(6);
    expect(getBotGroupListSnapshot().groups[0]?.name).toBe('推送恢复群');

    listBotGroups.mockResolvedValueOnce({ ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' });
    refreshBotGroups();
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(7);
    dataOwner.generation = 2;
    listBotGroups.mockResolvedValueOnce({ ok: true, groups: [summary('新账号群')] });
    refreshBotGroups();
    await vi.advanceTimersByTimeAsync(0);
    expect(listBotGroups).toHaveBeenCalledTimes(8);
    expect(getBotGroupListSnapshot().groups[0]?.name).toBe('新账号群');

    stop();
    expect(authChanged).toBeUndefined();
  });

  it('preserves newer delta-pushed messages in detail cache when an older read of the same historyRevision commits', () => {
    const owner = { dataOwnerId: 'owner', generation: 1 };
    const m1 = {
      id: 'm1', sequence: 1, kind: 'message' as const, authorKind: 'user' as const, isSelf: true,
      authorBotId: null, authorName: 'Me', content: 'old', mentions: { all: false, botIds: [] },
      noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1,
    };
    const m2 = { ...m1, id: 'm2', sequence: 2, content: 'just sent', createdAt: 2 };
    const baseDetail: BotGroupDetail = {
      ...summary('Group'),
      historyRevision: 'rev-1',
      messages: [m1],
      hasMoreBefore: false,
      round: { status: 'idle', speakers: [], canContinue: false },
      plans: [],
    };
    beginBotGroupDetailRead(owner, 'g1', false)(baseDetail);
    push({ groupId: 'g1', change: 'messages', historyRevision: 'rev-1', messages: [m2] });
    expect(cachedBotGroupDetail('g1', false)?.messages.map(message => message.id)).toEqual(['m1', 'm2']);

    beginBotGroupDetailRead(owner, 'g1', false)(baseDetail);
    expect(cachedBotGroupDetail('g1', false)?.messages.map(message => message.id)).toEqual(['m1', 'm2']);

    beginBotGroupDetailRead(owner, 'g1', false)({ ...baseDetail, historyRevision: 'rev-2' });
    expect(cachedBotGroupDetail('g1', false)?.messages.map(message => message.id)).toEqual(['m1']);
  });

  it('preserves plan records referenced by retained newer-tail messages in detail cache when an older same-revision read commits', () => {
    const owner = { dataOwnerId: 'owner', generation: 1 };
    const m1 = {
      id: 'm1', sequence: 1, kind: 'message' as const, authorKind: 'user' as const, isSelf: true,
      authorBotId: null, authorName: 'Me', content: 'old', mentions: { all: false, botIds: [] },
      noticeCode: null, planId: null, files: [], attachments: [], createdAt: 1,
    };
    const completedPlan = {
      id: 'plan-done', status: 'done' as const, organizerBotId: 'mimi', organizerName: '咪咪',
      currentStep: 0, workDir: null, branch: null, createdAt: 1, updatedAt: 2,
      steps: [{ position: 0, botId: 'mimi', botName: '咪咪', task: '完成任务', status: 'done' as const }],
    };
    const planMessage = { ...m1, id: 'm2', sequence: 2, kind: 'plan' as const, planId: completedPlan.id, content: '', createdAt: 2 };
    const newerDetail: BotGroupDetail = {
      ...summary('Group'),
      historyRevision: 'rev-1',
      messages: [m1, planMessage],
      hasMoreBefore: false,
      round: { status: 'idle', speakers: [], canContinue: false },
      plans: [completedPlan],
    };
    const staleDetail: BotGroupDetail = {
      ...newerDetail,
      messages: [m1],
      plans: [],
    };
    beginBotGroupDetailRead(owner, 'g1', false)(newerDetail);
    beginBotGroupDetailRead(owner, 'g1', false)(staleDetail);
    expect(cachedBotGroupDetail('g1', false)?.messages.map(message => message.id)).toEqual(['m1', 'm2']);
    expect(cachedBotGroupDetail('g1', false)?.plans).toEqual([completedPlan]);

    beginBotGroupDetailRead(owner, 'g1', false)({ ...staleDetail, historyRevision: 'rev-2' });
    expect(cachedBotGroupDetail('g1', false)?.plans).toEqual([]);
  });

  it('preserves the previous coherent page in detail cache instead of joining disjoint stale ranges while merging plan updates', () => {
    const owner = { dataOwnerId: 'owner', generation: 1 };
    const makeMsg = (seq: number) => ({
      id: `m${seq}`, sequence: seq, kind: 'message' as const, authorKind: 'user' as const, isSelf: true,
      authorBotId: null, authorName: 'Me', content: `msg ${seq}`, mentions: { all: false, botIds: [] },
      noticeCode: null, planId: null, files: [], attachments: [], createdAt: seq,
    });
    const completedPlan = {
      id: 'plan-done', status: 'done' as const, organizerBotId: 'mimi', organizerName: '咪咪',
      currentStep: 0, workDir: null, branch: null, createdAt: 1, updatedAt: 1,
      steps: [{ position: 0, botId: 'mimi', botName: '咪咪', task: '完成', status: 'done' as const }],
    };
    const proposedOpenPlan = {
      ...completedPlan, id: 'plan-open', status: 'proposed' as const, updatedAt: 2,
      steps: [{ position: 0, botId: 'mimi', botName: '咪咪', task: '执行', status: 'pending' as const }],
    };
    const runningOpenPlan = {
      ...proposedOpenPlan, status: 'running' as const, updatedAt: 3,
      steps: [{ position: 0, botId: 'mimi', botName: '咪咪', task: '执行', status: 'running' as const }],
    };
    const newerDetail: BotGroupDetail = {
      ...summary('Group'),
      historyRevision: 'rev-1',
      messages: [makeMsg(201), makeMsg(202), makeMsg(203)],
      hasMoreBefore: true,
      pageOldestSequence: 201,
      pageNewestSequence: 203,
      openPlan: { id: 'plan-open', status: 'proposed', currentStep: 0, stepCount: 1, currentBotName: '咪咪', currentStepStatus: 'pending' },
      round: { status: 'idle', speakers: [], canContinue: false },
      plans: [completedPlan, proposedOpenPlan],
    };
    const disjointStale: BotGroupDetail = {
      ...newerDetail,
      messages: [makeMsg(1), makeMsg(2), makeMsg(3)],
      hasMoreBefore: false,
      pageOldestSequence: 1,
      pageNewestSequence: 3,
      openPlan: { id: 'plan-open', status: 'running', currentStep: 0, stepCount: 1, currentBotName: '咪咪', currentStepStatus: 'running' },
      plans: [runningOpenPlan],
    };
    beginBotGroupDetailRead(owner, 'g1', false)(newerDetail);
    beginBotGroupDetailRead(owner, 'g1', false)(disjointStale);
    const cached = cachedBotGroupDetail('g1', false);
    expect(cached?.messages.map(message => message.id)).toEqual(['m201', 'm202', 'm203']);
    expect(cached?.plans).toEqual([completedPlan, runningOpenPlan]);
    expect(cached?.hasMoreBefore).toBe(true);
    expect(cached?.pageOldestSequence).toBe(201);
    expect(cached?.pageNewestSequence).toBe(203);
  });
});
