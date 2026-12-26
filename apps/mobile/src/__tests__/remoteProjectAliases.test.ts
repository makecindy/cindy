import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acceptRemoteProjectAliasesChanged,
  applyRemoteProjectAliases,
  nextRemoteProjectAliasesWriteSequence,
  refreshRemoteProjectAliases,
  remoteProjectAliasesSnapshot,
  removeRemoteProjectAliases,
  setRemoteProjectAliasesAccount,
  suspendRemoteProjectAliases,
  suspendRemoteProjectAliasesForReleasedTopics,
} from '@/session/remoteProjectAliases';
import { DeviceLinkTopicRegistry } from '@/device-link/topicRegistry';

let generation = 0;
const snapshot = (alias: string, owner = 'user-a', ownerGeneration = 1) => ({
  aliases: [{ projectKey: 'local:/repo/app', alias }],
  platform: 'darwin',
  ownerStamp: { dataOwnerId: owner, ownerGeneration },
});

describe('mobile project alias ownership', () => {
  beforeEach(() => setRemoteProjectAliasesAccount('user-a', ++generation));

  it('discards an account-switched response and clears the previous account before the next read', async () => {
    await refreshRemoteProjectAliases('desktop', async () => snapshot('旧账号'));
    let finish!: (value: unknown) => void;
    const pending = refreshRemoteProjectAliases('desktop', () => new Promise((resolve) => { finish = resolve; }));
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    setRemoteProjectAliasesAccount('user-b', ++generation);
    expect(remoteProjectAliasesSnapshot().size).toBe(0);
    finish(snapshot('迟到旧账号'));
    await pending;
    expect(remoteProjectAliasesSnapshot().size).toBe(0);
    await refreshRemoteProjectAliases('desktop', async () => snapshot('新账号', 'user-b'));
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('新账号');
  });

  it('accepts only current-account, nonobsolete notifications and snapshots', async () => {
    expect(acceptRemoteProjectAliasesChanged('desktop', undefined)).toBe(false);
    expect(acceptRemoteProjectAliasesChanged('desktop', { dataOwnerId: 'user-b', ownerGeneration: 2 })).toBe(false);
    expect(acceptRemoteProjectAliasesChanged('desktop', { dataOwnerId: 'user-a', ownerGeneration: 3 })).toBe(true);
    expect(acceptRemoteProjectAliasesChanged('desktop', { dataOwnerId: 'user-a', ownerGeneration: 2 })).toBe(false);
    await refreshRemoteProjectAliases('desktop', async () => ({
      aliases: [{ projectKey: 'local:/repo/app', alias: '缺少归属' }],
      platform: 'darwin',
    }));
    expect(remoteProjectAliasesSnapshot().has('desktop')).toBe(false);
    await refreshRemoteProjectAliases('desktop', async () => snapshot('其他账号', 'user-b', 3));
    expect(remoteProjectAliasesSnapshot().has('desktop')).toBe(false);
    await refreshRemoteProjectAliases('desktop', async () => snapshot('旧代', 'user-a', 2));
    expect(remoteProjectAliasesSnapshot().has('desktop')).toBe(false);
    await refreshRemoteProjectAliases('desktop', async () => snapshot('当前代', 'user-a', 3));
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('当前代');
  });

  it('keeps a newer notification watermark after rejecting an older read over an existing mirror', async () => {
    await refreshRemoteProjectAliases('desktop', async () => snapshot('已知名称', 'user-a', 1));
    expect(acceptRemoteProjectAliasesChanged('desktop', snapshot('新通知', 'user-a', 3).ownerStamp)).toBe(true);
    await refreshRemoteProjectAliases('desktop', async () => snapshot('迟到读取', 'user-a', 2));
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('已知名称');
    expect(acceptRemoteProjectAliasesChanged('desktop', snapshot('旧通知', 'user-a', 2).ownerStamp)).toBe(false);
    await refreshRemoteProjectAliases('desktop', async () => snapshot('旧代重试', 'user-a', 2));
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('已知名称');
  });

  it('retains names during a disconnect, rejects late reads, and permits a restarted host generation', async () => {
    await refreshRemoteProjectAliases('desktop', async () => snapshot('已知名称', 'user-a', 5));
    let finish!: (value: unknown) => void;
    const pending = refreshRemoteProjectAliases('desktop', () => new Promise((resolve) => { finish = resolve; }));
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    suspendRemoteProjectAliases('desktop');
    expect(acceptRemoteProjectAliasesChanged('desktop', snapshot('迟到通知', 'user-a', 5).ownerStamp, () => false)).toBe(false);
    finish(snapshot('迟到', 'user-a', 5));
    await pending;
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('已知名称');
    await refreshRemoteProjectAliases('desktop', async () => snapshot('重启后名称', 'user-a', 1));
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('重启后名称');
  });

  it('accepts a restarted host after the first reconnect read fails while retaining its old display name', async () => {
    await refreshRemoteProjectAliases('desktop', async () => snapshot('重启前名称', 'user-a', 8));
    suspendRemoteProjectAliases('desktop');
    await refreshRemoteProjectAliases('desktop', async () => { throw new Error('temporary network failure'); });
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('重启前名称');
    await refreshRemoteProjectAliases('desktop', async () => snapshot('重启后名称', 'user-a', 1));
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('重启后名称');
  });

  it('does not start metadata reads outside an active subscription and removes revoked device data only', async () => {
    const read = vi.fn(async () => snapshot('当前项目'));
    await refreshRemoteProjectAliases('desktop-a', read, () => false);
    expect(read).not.toHaveBeenCalled();
    await refreshRemoteProjectAliases('desktop-a', read);
    await refreshRemoteProjectAliases('desktop-b', read);
    removeRemoteProjectAliases('desktop-a');
    expect([...remoteProjectAliasesSnapshot().keys()]).toEqual(['desktop-b']);
  });

  it('keeps other owners reads alive and starts a fresh read after the last owner leaves and reenters', async () => {
    const registry = new DeviceLinkTopicRegistry();
    registry.trackSubscribe('home', 'desktop', ['sessions']);
    registry.trackSubscribe('drawer', 'desktop', ['sessions']);
    const isCurrent = () => registry.hasTopic('desktop', 'sessions');
    let finish!: (value: unknown) => void;
    const pending = refreshRemoteProjectAliases('desktop', () => new Promise((resolve) => { finish = resolve; }), isCurrent);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    suspendRemoteProjectAliasesForReleasedTopics('desktop', registry.untrackSubscribe('drawer', 'desktop', ['sessions']));
    finish(snapshot('仍被首页订阅'));
    await pending;
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('仍被首页订阅');

    let finishOldRead!: (value: unknown) => void;
    const oldRead = refreshRemoteProjectAliases('desktop', () => new Promise((resolve) => { finishOldRead = resolve; }), isCurrent);
    await vi.waitFor(() => expect(finishOldRead).toBeTypeOf('function'));
    suspendRemoteProjectAliasesForReleasedTopics('desktop', registry.untrackSubscribe('home', 'desktop', ['sessions']));
    registry.trackSubscribe('home', 'desktop', ['sessions']);
    const newRead = vi.fn(async () => snapshot('重新进入后的名称'));
    await refreshRemoteProjectAliases('desktop', newRead, isCurrent);
    expect(newRead).toHaveBeenCalledOnce();
    finishOldRead(snapshot('离开前迟到的旧名称'));
    await oldRead;
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('重新进入后的名称');
  });

  it('starts a fresh foreground read even when background suspension interrupted the first snapshot', async () => {
    let finish!: (value: unknown) => void;
    const backgroundRead = refreshRemoteProjectAliases('desktop', () => new Promise((resolve) => { finish = resolve; }));
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    suspendRemoteProjectAliases();
    await refreshRemoteProjectAliases('desktop', async () => snapshot('回前台后的名称'));
    finish(snapshot('后台迟到名称'));
    await backgroundRead;
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('回前台后的名称');
  });

  it('applies save snapshots immediately even when all 6 read slots are occupied and invalidates earlier reads', async () => {
    let finishOldRead!: (value: unknown) => void;
    const oldRead = refreshRemoteProjectAliases(
      'desktop',
      () => new Promise((resolve) => { finishOldRead = resolve; }),
    );
    await vi.waitFor(() => expect(finishOldRead).toBeTypeOf('function'));

    const blockers: Array<(value: unknown) => void> = [];
    const slotReads = Array.from({ length: 6 }, (_, index) =>
      refreshRemoteProjectAliases(
        `slot-${index}`,
        () => new Promise((resolve) => { blockers.push(resolve); }),
      ),
    );
    await vi.waitFor(() => expect(blockers.length).toBeGreaterThanOrEqual(5));

    const seq = nextRemoteProjectAliasesWriteSequence();
    expect(applyRemoteProjectAliases('desktop', snapshot('保存直写'), () => true, seq)).toBe('applied');
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('保存直写');

    finishOldRead(snapshot('更早读取'));
    await oldRead;
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('保存直写');

    for (const resolve of blockers) resolve(snapshot('slot-done'));
    await Promise.all(slotReads);
  });

  it('enforces ownership, owner generation, and monotonic write sequence in applyRemoteProjectAliases', async () => {
    await refreshRemoteProjectAliases('desktop', async () => snapshot('初始名称', 'user-a', 2));

    expect(applyRemoteProjectAliases('desktop', {})).toBe('refresh');
    expect(applyRemoteProjectAliases('desktop', { aliases: [{ projectKey: 'local:/repo/app', alias: '缺戳' }], platform: 'darwin' })).toBe('refresh');
    expect(applyRemoteProjectAliases('desktop', snapshot('旧代', 'user-a', 1))).toBe('refresh');
    expect(applyRemoteProjectAliases('desktop', snapshot('他号', 'user-b', 2))).toBe('ignored');
    expect(applyRemoteProjectAliases('desktop', snapshot('失活', 'user-a', 2), () => false)).toBe('ignored');

    const seq1 = nextRemoteProjectAliasesWriteSequence();
    const seq2 = nextRemoteProjectAliasesWriteSequence();
    expect(applyRemoteProjectAliases('desktop', snapshot('第二次保存', 'user-a', 2), () => true, seq2)).toBe('applied');
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('第二次保存');
    expect(applyRemoteProjectAliases('desktop', snapshot('第一次晚到', 'user-a', 2), () => true, seq1)).toBe('refresh');
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('第二次保存');

    const seq3 = nextRemoteProjectAliasesWriteSequence();
    expect(applyRemoteProjectAliases('desktop', snapshot('第三次保存', 'user-a', 2), () => true, seq3)).toBe('applied');
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('第三次保存');

    const staleBeforeRemove = nextRemoteProjectAliasesWriteSequence();
    removeRemoteProjectAliases('desktop');
    expect(applyRemoteProjectAliases('desktop', snapshot('移除前晚到', 'user-a', 2), () => true, staleBeforeRemove)).toBe('refresh');
    expect(remoteProjectAliasesSnapshot().has('desktop')).toBe(false);

    setRemoteProjectAliasesAccount(null, ++generation);
    expect(applyRemoteProjectAliases('desktop-b', snapshot('未登录', 'user-a', 1))).toBe('ignored');
  });

  it('applies a new save after a removed device reconnects while rejecting a late pre-removal save', async () => {
    await refreshRemoteProjectAliases('desktop', async () => snapshot('移除前', 'user-a', 2));
    const preRemovalSeq = nextRemoteProjectAliasesWriteSequence();
    removeRemoteProjectAliases('desktop');
    expect(remoteProjectAliasesSnapshot().has('desktop')).toBe(false);

    await refreshRemoteProjectAliases('desktop', async () => snapshot('重连后初始', 'user-a', 2));
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('重连后初始');

    expect(applyRemoteProjectAliases('desktop', snapshot('移除前旧保存', 'user-a', 2), () => true, preRemovalSeq)).toBe('refresh');
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('重连后初始');

    const postReconnectSeq = nextRemoteProjectAliasesWriteSequence();
    expect(applyRemoteProjectAliases('desktop', snapshot('重连后新保存', 'user-a', 2), () => true, postReconnectSeq)).toBe('applied');
    expect(remoteProjectAliasesSnapshot().get('desktop')?.aliases[0].alias).toBe('重连后新保存');
  });
});
