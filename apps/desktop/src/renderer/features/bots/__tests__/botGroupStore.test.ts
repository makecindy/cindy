// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotGroupChangedPayload, BotGroupSummary } from '../../../../shared/botGroupChat';
import { getBotGroupListSnapshot, refreshBotGroups, resetBotGroupStoreForTests, startBotGroupSync, subscribeBotGroups } from '../botGroupStore';
import { getAllDraftAttachmentUrls, getDraft, saveDraft } from '@/lib/composerDraftStore';
import { botGroupThreadDraftKey } from '../botGroupAttachments';
import { getBotLastReadAt, markBotRead, resetBotReadStateForTests, startBotReadStateSync, getBotReadStateSyncStatus } from '../botReadState';
import { botReadStateFixture } from './botReadStateFixture';

const dataOwner = vi.hoisted(() => ({ generation: 1 }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: dataOwner.generation }),
  isDataOwnerGenerationCurrent: (owner: { generation: number }) => owner.generation === dataOwner.generation,
  isDataOwnerPushCurrent: () => true,
}));

const summary = (name: string): BotGroupSummary => ({
  id: 'g1', name, replyMode: 'all', speakingMode: 'auto', members: [], organizerBotId: null, projectDir: null,
  lastMessage: null, speakingBotIds: [], planningBotId: null, openPlan: null, createdAt: 1, updatedAt: 1,
});

let push: (payload: BotGroupChangedPayload, stamp?: unknown) => void = () => {};
const listBotGroups = vi.fn();
const chatDisplayCache = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  dataOwner.generation = 1;
  resetBotGroupStoreForTests();
  listBotGroups.mockReset().mockResolvedValue({ ok: true, groups: [summary('周末出游')] });
  chatDisplayCache.mockReset().mockResolvedValue(null);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { maker: { listBotGroups, chatDisplayCache, onBotGroupChanged: (cb: typeof push) => { push = cb; return () => {}; } } },
  });
});

afterEach(() => {
  resetBotGroupStoreForTests();
  vi.useRealTimers();
});

describe('group list mirror', () => {
  // R3 / unit: a stale list and personal hide are not deletion authority for shared read positions.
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
  // #8084: a deletion observed while a different room is open must also release thread media.
  // Unit: real sync push entry, without mounting the deleted group's chat view.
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

  // Integration tier: disk and server can resolve in either order at cold startup.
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
  // Unit regression: the public sync entry must recover a completed companion's
  // sidebar state after its final push triggers a failed read. Previously only
  // successful push bursts were covered; no later push should be required.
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
    // Same list: no re-render for the sidebar or the Dock badge.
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
});

describe('row-level push refresh', () => {
  // The hosts the earlier suite simulates (no getBotGroupSummary on the bridge) keep the
  // whole-table path; these tests give the bridge the single-row read.
  const row = (id: string, name: string): BotGroupSummary => ({ ...summary(name), id });
  let getBotGroupSummary: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getBotGroupSummary = vi.fn();
    Object.assign(window.electronAPI.maker, { getBotGroupSummary });
    listBotGroups.mockReset().mockResolvedValue({ ok: true, groups: [row('g1', '周末出游'), row('g2', '读书会')] });
  });

  it('answers row-level pushes with one summary read per changed group, not a whole-table read', async () => {
    // Three listed rows, a burst touching two of them: fewer row reads than a whole-table read.
    listBotGroups.mockResolvedValueOnce({ ok: true, groups: [row('g1', '周末出游'), row('g2', '读书会'), row('g3', '夜跑团')] });
    const stop = startBotGroupSync();
    await vi.runAllTimersAsync();
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    getBotGroupSummary.mockImplementation(async (id: string) => ({
      ok: true,
      group: id === 'g1' ? { ...row('g1', '周末出游'), updatedAt: 5 } : row(id, id === 'g2' ? '读书会' : '夜跑团'),
    }));
    const listener = vi.fn();
    const unsubscribe = subscribeBotGroups(listener);
    for (let index = 0; index < 4; index += 1) push({ groupId: 'g1', change: 'messages' });
    push({ groupId: 'g1', change: 'round' });
    push({ groupId: 'g2', change: 'plan' });
    await vi.advanceTimersByTimeAsync(300);
    expect(getBotGroupSummary.mock.calls.map(([id]) => id).sort()).toEqual(['g1', 'g2']);
    expect(listBotGroups).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getBotGroupListSnapshot().groups.map(group => group.updatedAt)).toEqual([5, 1, 1]);
    unsubscribe();
    stop();
  });

  it('keeps the snapshot when the re-read rows are unchanged', async () => {
    const stop = startBotGroupSync();
    await vi.runAllTimersAsync();
    const first = getBotGroupListSnapshot();
    const listener = vi.fn();
    const unsubscribe = subscribeBotGroups(listener);
    getBotGroupSummary.mockResolvedValue({ ok: true, group: row('g1', '周末出游') });
    push({ groupId: 'g1', change: 'messages' });
    await vi.advanceTimersByTimeAsync(300);
    expect(getBotGroupSummary).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
    expect(getBotGroupListSnapshot()).toBe(first);
    unsubscribe();
    stop();
  });

  it.each([
    ['a group is created or deleted', ['created', 'deleted'] as const],
    ['the burst touches every listed row', ['messages', 'messages'] as const],
  ])('reads the whole list when %s', async (_label, changes) => {
    const stop = startBotGroupSync();
    await vi.runAllTimersAsync();
    push({ groupId: 'g1', change: changes[0] });
    push({ groupId: 'g2', change: changes[1] });
    await vi.advanceTimersByTimeAsync(300);
    expect(getBotGroupSummary).not.toHaveBeenCalled();
    expect(listBotGroups).toHaveBeenCalledTimes(2);
    stop();
  });

  it.each(['not found', 'failed'] as const)('answers a %s row read with the whole-table read', async failure => {
    const stop = startBotGroupSync();
    await vi.runAllTimersAsync();
    if (failure === 'not found') getBotGroupSummary.mockResolvedValueOnce({ ok: false, errorCode: 'NOT_FOUND', message: '群聊不存在' });
    else getBotGroupSummary.mockRejectedValueOnce(new Error('disconnected'));
    push({ groupId: 'g1', change: 'messages' });
    await vi.advanceTimersByTimeAsync(300);
    expect(getBotGroupSummary).toHaveBeenCalledTimes(1);
    expect(listBotGroups).toHaveBeenCalledTimes(2);
    stop();
  });
});
