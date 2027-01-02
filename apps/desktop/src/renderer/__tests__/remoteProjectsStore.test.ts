import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  remoteProjectsStore,
  getSessionDeviceId,
  retryRemoteSessionBootstrap,
  retryRemoteSessionStatus,
  requestRemoteSessionStatus,
  setRemoteReseedImpl,
  setRemoteSessionBootstrapRetryImpl,
  subscribeRemoteSessionRemoval,
} from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { commitRemoteSessionHandoff, previewRemoteCreation } from '@/features/cc-agent/remoteSessionHandoff';
import * as remoteRefresh from '@/features/device-link/refreshRemoteSessions';
import * as offlineInbox from '@/features/device-link/offlineInboxIntentsStore';
import { clearSessionStarting } from '@/lib/sessionStartingStore';
import type { Session } from '@/lib/ccAgent.types';

function mk(id: string, partial: Partial<Session> = {}): Session {
  return {
    id,
    userId: 'u',
    source: partial.source,
    title: partial.title ?? id,
    workingDir: partial.workingDir ?? `/proj/${id}`,
    workspaceKind: 'project',
    model: partial.model ?? 'gpt-5.4',
    effort: (partial.effort ?? 'medium') as Session['effort'],
    permissionMode: (partial.permissionMode ?? 'default') as Session['permissionMode'],
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: partial.fastMode ?? false,
    clearedAt: null,
    pinnedAt: partial.pinnedAt ?? null,
    userSendAt: '2026-01-01T00:00:00.000Z',
    status: partial.status ?? 'active',
    agentKind: partial.agentKind ?? 'cc',
    parentSessionId: partial.parentSessionId ?? null,
    extraDirs: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('remoteProjectsStore', () => {
  it('keeps a single visible task across snapshots without putting the pending task in the host mirror', async () => {
    const id = 'creating';
    const createdAt = '2026-11-18T00:00:00.000Z';
    const message = { clientId: 'first', role: 'user' as const, content: 'First message', createdAt };
    const creation = {
      deviceId: 'host', deviceName: 'Host', remoteSessionId: id, nowIso: createdAt, logTag: 'test',
      createArgs: { id, agentKind: 'codex', workspaceKind: 'project', model: 'fixture',
        effort: 'medium', permissionMode: 'default', fastMode: false, workingDir: '/repo' },
    } as const;
    const refresh = vi.spyOn(remoteRefresh, 'refreshRemoteDeviceSessions').mockResolvedValue('ok');
    try {
      vi.stubGlobal('window', { electronAPI: { remoteOutbox: { list: async () => [], upsert: async () => {}, remove: async () => {}, removeSession: async () => {} } } });
      await previewRemoteCreation(creation, message.content, message);
      remoteProjectsStore.setDeviceSessions('host', 'Host', []);
      expect(remoteProjectsStore.getDeviceSessions('host')).toEqual([]);
      expect(remoteProjectsStore.getVisibleMergedRemoteSessions())
        .toMatchObject([{ id, title: message.content, userSendAt: createdAt, projectDir: '/repo' }]);
      remoteProjectsStore.setDeviceSessions('host', 'Host', [mk(id, { title: 'Host title' })]);
      commitRemoteSessionHandoff({ ...creation, workDir: '/repo' });
      expect(refresh).not.toHaveBeenCalled();
      expect(remoteProjectsStore.getCreationPreview(id)?.message.clientId).toBe(message.clientId);
      remoteProjectsStore.clearCreationPreview(id);
      expect(remoteProjectsStore.getVisibleMergedRemoteSessions().map(s => [s.id, s.title])).toEqual([[id, 'Host title']]);
    } finally {
      vi.unstubAllGlobals();
      refresh.mockRestore();
      clearSessionStarting(id);
    }
  });

  it('reuses unchanged visible rows without reusing authoritative snapshot identities', () => {
    remoteProjectsStore.setDeviceSessions('host', 'Host', [mk('same'), mk('changed')]);
    remoteProjectsStore.setDeviceSessions('other', 'Other', [mk('same')]);
    const before = remoteProjectsStore.getVisibleMergedRemoteSessions();
    const rawBefore = remoteProjectsStore.getDeviceSessions('host');
    const read = remoteProjectsStore.captureSessionRead('host', 'same');

    remoteProjectsStore.setDeviceSessions('host', 'Host', [
      mk('changed', { title: 'Updated title' }), mk('same'),
    ]);

    const visible = remoteProjectsStore.getVisibleMergedRemoteSessions();
    expect(visible.map(row => [row.deviceLinkDeviceId, row.id, row.title])).toEqual([
      ['host', 'changed', 'Updated title'], ['host', 'same', 'same'], ['other', 'same', 'same'],
    ]);
    expect(visible[0]).not.toBe(before[1]);
    expect(visible[1]).toBe(before[0]);
    expect(visible[2]).toBe(before[2]);
    expect(remoteProjectsStore.getDeviceSessions('host')[1]).not.toBe(rawBefore[0]);
    expect(read()).toBe(false);
    const freshRead = remoteProjectsStore.captureSessionRead('host', 'same');
    expect(freshRead()).toBe(true);
    remoteProjectsStore.applyPatch('host', 'same', { lastActivityAt: '2026-01-02T00:00:00.000Z' });
    expect(freshRead()).toBe(true);
    expect(freshRead.mergeActivity(mk('same')).lastActivityAt).toBe('2026-01-02T00:00:00.000Z');
  });

  it('refreshes only the matching device when session positions are unchanged and invalidates stale detail reads', () => {
    const store = remoteProjectsStore;
    const rows = [mk('hidden', { source: 'cindy-make' }), mk('same'), mk('changed')];
    store.setDeviceSessions('other', 'Other', [mk('unrelated')]);
    store.setDeviceSessions('host', 'Host', rows);
    const prior = store.getVisibleMergedRemoteSessions();
    const raw = store.getMergedRemoteSessions();
    const read = store.captureSessionRead('host', 'same');
    const changed = [rows[0], rows[1], mk('changed', { title: 'new' })];
    const lookup = vi.spyOn(offlineInbox, 'getOfflineInboxIntent');
    const notified = vi.fn(() => store.getSessionTitle('changed'));
    const unsubscribe = store.subscribe(notified);
    try {
      store.setDeviceSessions('host', 'Host', changed);
      expect(lookup).not.toHaveBeenCalledWith('other', 'unrelated');
    } finally {
      lookup.mockRestore();
      unsubscribe();
    }
    expect(notified).toHaveBeenCalledTimes(1);
    expect(notified).toHaveReturnedWith('new');
    expect(read()).toBe(false);
    expect(raw[3].title).toBe('changed');
    expect(store.getMergedRemoteSessions()[2]).not.toBe(raw[2]);
    const next = store.getVisibleMergedRemoteSessions();
    expect(next.map(row => row.title)).toEqual(['unrelated', 'same', 'new']);
    expect(next[0]).toBe(prior[0]);
    expect(next[1]).toBe(prior[1]);
    store.setDeviceSessions('host', 'Host', [mk('hidden'), changed[1], changed[2]]);
    store.applyPatch('host', 'same', { title: 'different' });
    expect(store.getVisibleMergedRemoteSessions().map(row => row.title))
      .toEqual(['unrelated', 'hidden', 'different', 'new']);
  });

  it('reuses a previously compared visible row without encoding it on the next patch', () => {
    const hidden = mk('hidden', { source: 'cindy-make' });
    remoteProjectsStore.setDeviceSessions('host', 'Host', [hidden, mk('stable'), mk('changing')]);
    const stableVisible = remoteProjectsStore.getVisibleMergedRemoteSessions().find(row => row.id === 'stable');
    remoteProjectsStore.setDeviceSessions('host', 'Host', [
      hidden, mk('stable'), mk('changing', { title: 'From snapshot' }),
    ]);
    const stableMirror = remoteProjectsStore.getDeviceSessions('host').find(row => row.id === 'stable');
    expect(stableVisible).toBeDefined();
    expect(stableMirror).toBeDefined();
    expect(stableMirror).not.toBe(stableVisible);

    const stringify = vi.spyOn(JSON, 'stringify');
    let encodedStableRow: boolean;
    try {
      remoteProjectsStore.applyPatch('host', 'changing', { extraDirs: ['/from-patch'] });
      encodedStableRow = stringify.mock.calls.some(([value]) => value === stableVisible || value === stableMirror);
    } finally {
      stringify.mockRestore();
    }

    const visible = remoteProjectsStore.getVisibleMergedRemoteSessions();
    expect(visible.find(row => row.id === 'stable')).toBe(stableVisible);
    expect(visible.find(row => row.id === 'changing')).toMatchObject({
      title: 'From snapshot', extraDirs: ['/from-patch'],
    });
    expect(encodedStableRow).toBe(false);
  });

  it('updates nested visible data and retires rows on disconnect, deletion and clear', () => {
    const row = { ...mk('a'), extraDirs: ['/first'] };
    remoteProjectsStore.setDeviceSessions('host', 'Host', [row, mk('b')]);
    const before = remoteProjectsStore.getVisibleMergedRemoteSessions();
    remoteProjectsStore.setDeviceSessions('host', 'Host', [
      { ...row, extraDirs: ['/second'] }, mk('b'),
    ]);
    const changed = remoteProjectsStore.getVisibleMergedRemoteSessions();
    expect(changed[0]?.extraDirs).toEqual(['/second']);
    expect(changed[0]).not.toBe(before[0]);
    expect(changed[1]).toBe(before[1]);
    remoteProjectsStore.markDeviceDisconnected('host');
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions().map(s => s.deviceLinkConnectionStatus))
      .toEqual(['disconnected', 'disconnected']);
    remoteProjectsStore.setDeviceSessions('host', 'Renamed host', [row]);
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toMatchObject([
      { id: 'a', deviceLinkDeviceName: 'Renamed host', deviceLinkConnectionStatus: 'connected' },
    ]);
    remoteProjectsStore.applyPatch('host', 'a', { status: 'deleted' });
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toEqual([]);
    remoteProjectsStore.setDeviceSessions('host', 'Host', [row]);
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions()[0]).not.toBe(before[0]);
    remoteProjectsStore.clear();
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toEqual([]);
  });

  it('preserves an activity push while accepting an in-flight detail read', () => {
    const session = mk('handoff');
    remoteProjectsStore.setDeviceSessions('host', 'Host', [session]);
    const read = remoteProjectsStore.captureSessionRead('host', session.id);
    const lastActivityAt = '2026-01-02T00:00:00.000Z';
    remoteProjectsStore.applyPatch('host', session.id, { lastActivityAt });
    expect(read()).toBe(true);
    expect(read.mergeActivity(session)).toMatchObject({
      lastActivityAt,
      userSendAt: session.userSendAt,
    });
  });
  it('retains a hidden side chat across ordinary snapshots until an explicit deletion', () => {
    remoteProjectsStore.mergeDeviceSessions('host', 'Host', [mk('parent'), mk('child', { source: 'side-chat', parentSessionId: 'parent' })]);
    remoteProjectsStore.setDeviceSessions('host', 'Host', [mk('parent')]);
    expect(remoteProjectsStore.getDeviceSessions('host').map(row => row.id)).toEqual(['parent', 'child']);
    remoteProjectsStore.applyPatch('host', 'child', { model: 'new-model' });
    expect(remoteProjectsStore.getDeviceSessions('host').find(row => row.id === 'child')?.model).toBe('new-model');
    remoteProjectsStore.applyPatch('host', 'child', { status: 'deleted' });
    expect(remoteProjectsStore.getDeviceSessions('host').map(row => row.id)).toEqual(['parent']);
  });
  it('hides Make tasks from visible snapshots while preserving raw mirrors and origins', () => {
    remoteProjectsStore.clear();
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [
      mk('make', { source: 'cindy-make' }),
      mk('merge', { source: 'cindy-make-merge' }),
      mk('ordinary', { source: 'desktop' }),
    ]);
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(3);
    expect(getSessionDeviceId('make')).toBe('dev-B');
    const visible = remoteProjectsStore.getVisibleMergedRemoteSessions();
    expect(visible.map(session => session.id)).toEqual(['ordinary']);
    remoteProjectsStore.applyPatch('dev-B', 'make', { title: 'Hidden update' });
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toBe(visible);
    remoteProjectsStore.applyPatch('dev-B', 'ordinary', { source: 'cindy-make' });
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toEqual([]);
    remoteProjectsStore.clear();
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toEqual([]);
  });
  beforeEach(() => {
    setRemoteReseedImpl(null);
    setRemoteSessionBootstrapRetryImpl(null);
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPendingTitlePreviewForTest();
    remoteProjectsStore.__resetPinnedOriginsForTest();
  });

  it('invalidates and reloads the first snapshot when a tag catalog push arrives first', () => {
    const reseed = vi.fn();
    setRemoteReseedImpl(reseed);
    const epoch = remoteProjectsStore.nextSnapshotEpoch('dev-A');
    const otherEpoch = remoteProjectsStore.nextSnapshotEpoch('dev-B');
    remoteProjectsStore.applyTagCatalog('dev-A', []);
    expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-A', epoch)).toBe(false);
    expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-B', otherEpoch)).toBe(true);
    expect(reseed.mock.calls).toEqual([['dev-A', 'active']]);
    const replacementEpoch = remoteProjectsStore.nextSnapshotEpoch('dev-A');
    expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-A', replacementEpoch)).toBe(true);
  });

  it('reloads an in-flight first archived snapshot without loading untouched history', () => {
    const reseed = vi.fn();
    setRemoteReseedImpl(reseed);
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    remoteProjectsStore.applyTagCatalog('dev-A', []);
    expect(reseed.mock.calls).toEqual([['dev-A', 'active']]);
    reseed.mockClear();
    remoteProjectsStore.markSessionStatusLoading('dev-A', 'archived');
    const epoch = remoteProjectsStore.nextSnapshotEpoch('dev-A', 'archived');
    remoteProjectsStore.applyTagCatalog('dev-A', []);
    expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-A', epoch, 'archived')).toBe(false);
    expect(reseed.mock.calls).toEqual([['dev-A', 'active'], ['dev-A', 'archived']]);
  });

  it('loads a newly linked side chat missing from the controller task list', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('parent')]);
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('unrelated')]);
    const reseed = vi.fn((deviceId: string) => {
      remoteProjectsStore.setDeviceSessions(deviceId, 'A', [mk('parent'), mk('child', { source: 'desktop', parentSessionId: 'parent' })]);
    });
    setRemoteReseedImpl(reseed);
    remoteProjectsStore.applyPatch('dev-A', 'child', { source: 'desktop', sideChatPromoted: true });
    expect(reseed).toHaveBeenCalledExactlyOnceWith('dev-A', 'active');
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toContainEqual(expect.objectContaining({
      id: 'child', parentSessionId: 'parent', deviceLinkDeviceId: 'dev-A',
    }));
  });

  it('requeues both loaded buckets after invalidating a refresh that may contain new tasks', () => {
    const reseed = vi.fn();
    setRemoteReseedImpl(reseed);
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('archived', { status: 'archived' })], 'archived');
    const activeEpoch = remoteProjectsStore.nextSnapshotEpoch('dev-A');
    const archivedEpoch = remoteProjectsStore.nextSnapshotEpoch('dev-A', 'archived');
    remoteProjectsStore.applyTagCatalog('dev-A', []);
    expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-A', activeEpoch)).toBe(false);
    expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-A', archivedEpoch, 'archived')).toBe(false);
    expect(reseed.mock.calls).toEqual([['dev-A', 'active'], ['dev-A', 'archived']]);
  });

  it('把用户的任务重试动作交给 listing tier 注册的 bootstrap 实现', () => {
    const retry = vi.fn();
    setRemoteSessionBootstrapRetryImpl(retry);

    retryRemoteSessionBootstrap('dev-B');

    expect(retry).toHaveBeenCalledWith('dev-B');
    expect(retry).toHaveBeenCalledTimes(1);
  });

  describe('origin 钉子(pinSessionOrigin)', () => {
    it('keeps an explicit origin ahead of same-id snapshots from another computer', () => {
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('same', { title: 'B task' })]);
      remoteProjectsStore.setDeviceSessions('dev-C', 'C', [mk('same', { title: 'C task' })]);
      remoteProjectsStore.pinSessionOrigin('dev-B', 'same');
      expect(getSessionDeviceId('same')).toBe('dev-B');
      expect(remoteProjectsStore.getSessionTitle('same')).toBe('B task');
      remoteProjectsStore.setDeviceSessions('dev-C', 'C', [mk('same', { title: 'C changed' })]);
      expect(getSessionDeviceId('same')).toBe('dev-B');
      expect(remoteProjectsStore.getSessionTitle('same')).toBe('B task');
      remoteProjectsStore.pinSessionOrigin('dev-C', 'same');
      expect(getSessionDeviceId('same')).toBe('dev-C');
      expect(remoteProjectsStore.getSessionTitle('same')).toBe('C changed');
    });

    it('does not borrow another computer\'s title while the pinned snapshot is unavailable', () => {
      remoteProjectsStore.setDeviceSessions('dev-C', 'C', [mk('same', { title: 'C task' })]);
      remoteProjectsStore.pinSessionOrigin('dev-B', 'same');
      expect(getSessionDeviceId('same')).toBe('dev-B');
      expect(remoteProjectsStore.getSessionTitle('same')).toBeNull();
    });

    it('远程新建会话后 origin 立刻可判定,即使权威快照还没到', () => {
      remoteProjectsStore.pinSessionOrigin('dev-B', 'new-1');
      expect(getSessionDeviceId('new-1')).toBe('dev-B');
    });

    it('钉子只影响 origin 判定,不伪造会话行', () => {
      remoteProjectsStore.pinSessionOrigin('dev-B', 'new-1');
      expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);
      expect(remoteProjectsStore.getDeviceSessions('dev-B')).toHaveLength(0);
    });

    it('权威快照到达后归属不变,且该会话正常进入列表', () => {
      remoteProjectsStore.pinSessionOrigin('dev-B', 'new-1');
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('new-1'), mk('s2')]);
      expect(getSessionDeviceId('new-1')).toBe('dev-B');
      expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(2);
    });

    it('钉子跨 clear() 存活:relay 瞬时重连不该让远程会话看起来像本机会话', () => {
      remoteProjectsStore.pinSessionOrigin('dev-B', 'new-1');
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('new-1')]);
      remoteProjectsStore.clear();
      expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);
      expect(getSessionDeviceId('new-1')).toBe('dev-B');
    });

    it('重复钉同一条是幂等的', () => {
      remoteProjectsStore.pinSessionOrigin('dev-B', 'new-1');
      const before = remoteProjectsStore.getMergedRemoteSessions();
      remoteProjectsStore.pinSessionOrigin('dev-B', 'new-1');
      expect(remoteProjectsStore.getMergedRemoteSessions()).toBe(before);
      expect(getSessionDeviceId('new-1')).toBe('dev-B');
    });
  });

  it('stamps device-link origin, merges sessions, and registers sessionId→deviceId', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'Bob Mac', [mk('s1'), mk('s2')]);
    const merged = remoteProjectsStore.getMergedRemoteSessions();
    expect(merged).toHaveLength(2);
    for (const s of merged) {
      expect(s.deviceLinkDeviceId).toBe('dev-B');
      expect(s.deviceLinkDeviceName).toBe('Bob Mac');
      expect(s.deviceLinkConnectionStatus).toBe('connected');
    }
    expect(getSessionDeviceId('s1')).toBe('dev-B');
    expect(getSessionDeviceId('unknown')).toBeUndefined();
  });

  it('merges multiple devices and keeps origin per device', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1')]);
    remoteProjectsStore.setDeviceSessions('dev-C', 'C', [mk('s2')]);
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(2);
    expect(getSessionDeviceId('s1')).toBe('dev-B');
    expect(getSessionDeviceId('s2')).toBe('dev-C');
  });

  it('active / archived 权威快照只替换自己的状态桶', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('active-1')], 'active');
    remoteProjectsStore.setDeviceSessions(
      'dev-B',
      'B',
      [mk('archived-1', { status: 'archived' })],
      'archived',
    );

    expect(remoteProjectsStore.hasLoadedSessionStatus('dev-B', 'active')).toBe(true);
    expect(remoteProjectsStore.hasLoadedSessionStatus('dev-B', 'archived')).toBe(true);
    expect([...remoteProjectsStore.getArchivedLoadedDeviceIds()]).toEqual(['dev-B']);
    expect(remoteProjectsStore.getDeviceSessions('dev-B', 'active').map((s) => s.id)).toEqual([
      'active-1',
    ]);
    expect(remoteProjectsStore.getDeviceSessions('dev-B', 'archived').map((s) => s.id)).toEqual([
      'archived-1',
    ]);

    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('active-2')], 'active');
    expect(remoteProjectsStore.getMergedRemoteSessions().map((s) => s.id)).toEqual([
      'active-2',
      'archived-1',
    ]);
  });

  it('归档桶按设备+状态去重，active 在途不拦请求且成功只清 archived loading', () => {
    const reseed = vi.fn();
    setRemoteReseedImpl(reseed);
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('active-1')]);
    remoteProjectsStore.markBootstrapLoading('dev-B');

    requestRemoteSessionStatus('dev-B', 'archived');
    requestRemoteSessionStatus('dev-B', 'archived');
    expect(reseed).toHaveBeenCalledTimes(1);
    expect(reseed).toHaveBeenCalledWith('dev-B', 'archived');
    expect(remoteProjectsStore.isSessionStatusLoading('dev-B', 'active')).toBe(true);
    expect(remoteProjectsStore.isSessionStatusLoading('dev-B', 'archived')).toBe(true);
    expect([...remoteProjectsStore.getBootstrapLoadingDeviceIds()]).toEqual(['dev-B']);

    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [], 'archived');
    expect(remoteProjectsStore.isSessionStatusLoading('dev-B', 'active')).toBe(true);
    expect(remoteProjectsStore.isSessionStatusLoading('dev-B', 'archived')).toBe(false);
    expect([...remoteProjectsStore.getBootstrapLoadingDeviceIds()]).toEqual(['dev-B']);
    requestRemoteSessionStatus('dev-B', 'archived');
    expect(reseed).toHaveBeenCalledTimes(1);
  });

  it('归档桶失败后显示失败态，并允许下一次按需请求自动重试', () => {
    const reseed = vi.fn();
    setRemoteReseedImpl(reseed);
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('active-1')]);

    requestRemoteSessionStatus('dev-B', 'archived');
    remoteProjectsStore.markSessionStatusFailed('dev-B', 'archived');

    expect(remoteProjectsStore.isSessionStatusLoading('dev-B', 'archived')).toBe(false);
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().size).toBe(0);
    expect([...remoteProjectsStore.getArchivedFailedDeviceIds()]).toEqual(['dev-B']);

    requestRemoteSessionStatus('dev-B', 'archived');

    expect(reseed).toHaveBeenCalledTimes(2);
    expect(remoteProjectsStore.isSessionStatusLoading('dev-B', 'archived')).toBe(true);
    expect(remoteProjectsStore.getArchivedFailedDeviceIds().size).toBe(0);
  });

  it('已加载过 archived 桶后，失败恢复仍会强制重新拉取', () => {
    const reseed = vi.fn();
    setRemoteReseedImpl(reseed);
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [], 'archived');
    remoteProjectsStore.markSessionStatusFailed('dev-B', 'archived');

    retryRemoteSessionStatus('dev-B', 'archived');

    expect(reseed).toHaveBeenCalledWith('dev-B', 'archived');
    expect(remoteProjectsStore.isSessionStatusLoading('dev-B', 'archived')).toBe(true);
    expect(remoteProjectsStore.getArchivedFailedDeviceIds().size).toBe(0);
  });

  it('snapshot reference is stable across no-op (useSyncExternalStore safety)', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1')]);
    const a = remoteProjectsStore.getMergedRemoteSessions();
    const b = remoteProjectsStore.getMergedRemoteSessions();
    expect(a).toBe(b);
  });

  it('tracks connection changes even when subscribers read the same online state before and after', () => {
    const store = remoteProjectsStore;
    store.setDeviceSessions('dev-B', 'B', []);
    const connected = store.getDeviceConnectionGeneration('dev-B');
    store.renameDevice('dev-B', 'Renamed B');
    expect(store.getDeviceConnectionGeneration('dev-B')).toBe(connected);
    store.markDeviceDisconnected('dev-B');
    store.setDeviceSessions('dev-B', 'Renamed B', []);
    expect(store.getDeviceConnectionGeneration('dev-B')).toBeGreaterThan(connected);
    store.removeDevice('dev-B');
    expect(store.getDeviceConnectionGeneration('dev-B')).toBe(0);
  });

  describe('applyPatch(push 驱动镜像)', () => {
    it('publishes a single activity update atomically without projecting unrelated rows', () => {
      const store = remoteProjectsStore;
      store.setDeviceSessions('A', 'A', Array.from({ length: 500 }, (_, i) => mk('other-' + i)));
      store.setDeviceSessions('B', 'B', [mk('hidden', { source: 'cindy-make' }), mk('target'), mk('tail')]);
      const raw = store.getMergedRemoteSessions();
      const visible = store.getVisibleMergedRemoteSessions();
      const local = store.getDeviceSessions('B');
      const read = store.captureSessionRead('B', 'target');
      const devices = store.getDeviceList();
      const notifications: string[][] = [];
      const unsubscribe = store.subscribe(() => {
        notifications.push([
          store.getDeviceSessions('B')[1].title,
          store.getMergedRemoteSessions()[501].title,
          store.getVisibleMergedRemoteSessions()[500].title,
          store.getSessionTitle('target')!,
        ]);
      });
      const lookups = vi.spyOn(offlineInbox, 'getOfflineInboxIntent');
      const stringify = vi.spyOn(JSON, 'stringify');
      try {
        store.applyPatch('B', 'target', { title: 'renamed', preview: 'latest', totalTokenUsage: 33, updatedAt: 1234 });
        expect(stringify.mock.calls.some(([value]) => value === visible[500])).toBe(false);
        expect(lookups).toHaveBeenCalledExactlyOnceWith('B', 'target');
      } finally {
        stringify.mockRestore();
        lookups.mockRestore();
        unsubscribe();
      }
      expect(notifications).toEqual([Array(4).fill('renamed')]);
      expect([raw[501].title, visible[500].title, local[1].title]).toEqual(Array(3).fill('target'));
      expect(store.getDeviceList()).toBe(devices);
      expect(store.getVisibleMergedRemoteSessions()[501]).toBe(visible[501]);
      expect(store.getMergedRemoteSessions()[0]).toBe(raw[0]);
      expect(read()).toBe(true);
      expect(read.mergeActivity(mk('target'))).toMatchObject({
        title: 'renamed', preview: 'latest', totalTokenUsage: 33, updatedAt: new Date(1234).toISOString(),
      });
      const unchanged = store.getVisibleMergedRemoteSessions();
      store.applyPatch('B', 'target', { title: 'renamed' });
      store.applyPatch('B', 'hidden', { title: 'invisible' });
      expect(store.getVisibleMergedRemoteSessions()).toBe(unchanged);
      expect(store.getSessionTitle('hidden')).toBe('invisible');
      store.applyPatch('B', 'target', { title: '' });
      expect(store.getSessionTitle('target')).toBeNull();
    });

    it('keeps subscribers idle when a patch changes nothing they can show', () => {
      const store = remoteProjectsStore;
      store.setDeviceSessions('B', 'B', [
        { ...mk('busy'), _count: { messages: 5 }, tags: [] },
        { ...mk('empty'), _count: { messages: 0 } },
      ]);
      const read = store.captureSessionRead('B', 'busy');
      const merged = store.getMergedRemoteSessions();
      const visible = store.getVisibleMergedRemoteSessions();
      const notify = vi.fn();
      const unsubscribe = store.subscribe(notify);
      try {
        store.applyPatch('B', 'busy', { title: 'busy' });
        expect(read.mergeActivity(mk('busy', { title: 'stale' })).title).toBe('busy');
        store.applyPatch('B', 'busy', { ...store.getDeviceSessions('B')[0], _count: { messages: 6 }, tags: [] });
        expect(notify).not.toHaveBeenCalled();
        expect(store.getMergedRemoteSessions()).toBe(merged);
        expect(store.getVisibleMergedRemoteSessions()).toBe(visible);
        expect(store.getDeviceSessions('B')[0]._count).toEqual({ messages: 6 });

        store.applyPatch('B', 'empty', { _count: { messages: 1 } });
        expect(notify).toHaveBeenCalledTimes(1);
        expect(store.getVisibleMergedRemoteSessions()[1]._count).toEqual({ messages: 1 });
      } finally {
        unsubscribe();
      }
    });

    it('tracks positions across replacement, duplicate ownership, deletion and nested patches', () => {
      const store = remoteProjectsStore;
      store.setDeviceSessions('A', 'A', [mk('one'), mk('two')]);
      store.setDeviceSessions('B', 'B', [mk('two'), mk('three')]);
      store.applyPatch('A', 'two', { userSendAt: '2026-09-01T00:00:00Z', title: 'fresh' });
      expect(getSessionDeviceId('two')).toBe('A');
      expect(store.getSessionTitle('two')).toBe('fresh');
      store.pinSessionOrigin('B', 'two');
      store.applyPatch('A', 'two', { title: 'old' });
      expect(store.getSessionTitle('two')).toBe('two');
      store.removeDevice('A');
      store.setDeviceSessions('B', 'B', [mk('three'), mk('two')]);
      const unsubscribe = store.subscribePatches((_device, id) => {
        if (id === 'two') store.applyPatch('B', 'three', { status: 'deleted' });
      });
      try {
        store.applyPatch('B', 'two', { title: 'after deletion' });
      } finally {
        unsubscribe();
      }
      expect(store.getVisibleMergedRemoteSessions().map(row => row.title)).toEqual(['after deletion']);
      expect(store.getMergedRemoteSessions().map(row => row.title)).toEqual(['after deletion']);
      expect(store.getSessionTitle('two')).toBe('after deletion');
    });

    it('就地幂等合并字段(title / pinnedAt / model)', () => {
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { model: 'gpt-5.4' })]);
      remoteProjectsStore.applyPatch('dev-B', 's1', { title: 'New', model: 'opus-4-8' });
      const s = remoteProjectsStore.getMergedRemoteSessions().find((x) => x.id === 's1')!;
      expect(s.title).toBe('New');
      expect(s.model).toBe('opus-4-8');
      expect(getSessionDeviceId('s1')).toBe('dev-B');
    });

    it('合并被控端运行时模型投影并同步有效设置轴', () => {
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1')]);
      remoteProjectsStore.applyPatch('dev-B', 's1', {
        model: 'gpt-runtime',
        providerId: 'openai',
        effort: 'xhigh',
        fastMode: true,
        runtimeGeneration: 3,
        runtimeBaseline: {
          agentKind: 'codex',
          model: 'gpt-baseline',
          providerId: 'xd',
          effort: 'high',
          fastMode: false,
        },
        runtimeEffective: {
          agentKind: 'codex',
          model: 'gpt-runtime',
          providerId: 'openai',
          effort: 'xhigh',
          fastMode: true,
        },
        runtimePending: null,
      });

      expect(remoteProjectsStore.getMergedRemoteSessions()[0]).toMatchObject({
        model: 'gpt-runtime',
        providerId: 'openai',
        effort: 'xhigh',
        fastMode: true,
        runtimeGeneration: 3,
        runtimeEffective: { model: 'gpt-runtime', providerId: 'openai' },
      });
    });

    it('固定强度运行时模型显式清除旧 effort', () => {
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { effort: 'high' })]);
      remoteProjectsStore.applyPatch('dev-B', 's1', {
        model: 'fixed-strength-model',
        providerId: 'openai',
        effort: '',
        runtimeEffective: {
          agentKind: 'codex',
          model: 'fixed-strength-model',
          providerId: 'openai',
          effort: null,
          fastMode: false,
        },
      });

      expect(remoteProjectsStore.getMergedRemoteSessions()[0]).toMatchObject({
        model: 'fixed-strength-model',
        effort: '',
        runtimeEffective: { effort: null },
      });
    });

    it('status=deleted 移出分片，archived 保留完整行供归档筛选展示', () => {
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1'), mk('s2')]);
      remoteProjectsStore.applyPatch('dev-B', 's1', { status: 'deleted' });
      expect(remoteProjectsStore.getMergedRemoteSessions().map((x) => x.id)).toEqual(['s2']);
      remoteProjectsStore.applyPatch('dev-B', 's2', { status: 'archived' });
      expect(remoteProjectsStore.getDeviceSessions('dev-B', 'active')).toHaveLength(0);
      expect(remoteProjectsStore.getDeviceSessions('dev-B', 'archived')).toEqual([
        expect.objectContaining({ id: 's2', status: 'archived' }),
      ]);
      expect(getSessionDeviceId('s1')).toBeUndefined();
      expect(getSessionDeviceId('s2')).toBe('dev-B');
    });

    it('通知只在意 sessionId 的旁路状态，包含不在任何分片里的会话', () => {
      const removed: string[] = [];
      const off = subscribeRemoteSessionRemoval((id) => removed.push(id));
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1')]);

      remoteProjectsStore.applyPatch('dev-B', 's1', { status: 'deleted' });
      remoteProjectsStore.applyPatch('dev-gone', 's9', { status: 'deleted' });
      remoteProjectsStore.applyPatch('dev-B', 's2', { status: 'archived' });

      off();
      remoteProjectsStore.applyPatch('dev-B', 's3', { status: 'deleted' });
      expect(removed).toEqual(['s1', 's9']);
    });

    it('unpin 后触发 reseed,让仅因 includePinned 补入的旧会话被后续 snapshot 剔除', () => {
      const reseed = vi.fn();
      setRemoteReseedImpl(reseed);
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [
        mk('old-pinned', { pinnedAt: '2026-01-02T00:00:00.000Z' }),
      ]);

      remoteProjectsStore.applyPatch('dev-B', 'old-pinned', { pinnedAt: null });

      expect(remoteProjectsStore.getMergedRemoteSessions()[0].pinnedAt).toBeNull();
      expect(reseed).toHaveBeenCalledWith('dev-B', 'active');
      expect(reseed).toHaveBeenCalledTimes(1);
    });

    it('落到未知 session 丢弃(不造壳)', () => {
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1')]);
      remoteProjectsStore.applyPatch('dev-B', 'ghost', { title: 'X' });
      expect(remoteProjectsStore.getMergedRemoteSessions().map((x) => x.id)).toEqual(['s1']);
    });

    it('未知设备 no-op', () => {
      remoteProjectsStore.applyPatch('dev-Z', 's1', { title: 'X' });
      expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);
    });
  });

  describe('snapshot epoch(乱序保护)', () => {
    it('旧 snapshot 不覆盖新 snapshot', () => {
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { model: 'old' })]);
      const e1 = remoteProjectsStore.nextSnapshotEpoch('dev-B');
      const e2 = remoteProjectsStore.nextSnapshotEpoch('dev-B');
      expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-B', e2)).toBe(true);
      if (remoteProjectsStore.isLatestSnapshotEpoch('dev-B', e2)) {
        remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { model: 'new' })]);
      }
      expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-B', e1)).toBe(false);
      const s = remoteProjectsStore.getMergedRemoteSessions().find((x) => x.id === 's1')!;
      expect(s.model).toBe('new');
    });

    it('removeDevice 即使无 shard 也失效 epoch:在途 refresh 不会把已移除设备会话加回', () => {
      const e = remoteProjectsStore.nextSnapshotEpoch('dev-X');
      remoteProjectsStore.removeDevice('dev-X');
      expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-X', e)).toBe(false);
    });

    it('clear() 即使无 shard 也清 epoch:断连时在途首拉不会把会话加回', () => {
      const e = remoteProjectsStore.nextSnapshotEpoch('dev-Y');
      remoteProjectsStore.clear();
      expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-Y', e)).toBe(false);
    });

    it('[ABA] removeDevice 后重新 bootstrap 的 epoch 不复用旧值,断连前的在途响应永久失效', () => {
      const e1 = remoteProjectsStore.nextSnapshotEpoch('dev-A');
      remoteProjectsStore.removeDevice('dev-A');
      const e2 = remoteProjectsStore.nextSnapshotEpoch('dev-A');
      expect(e2).not.toBe(e1);
      expect(e2).toBeGreaterThan(e1);
      expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-A', e1)).toBe(false);
      expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-A', e2)).toBe(true);
    });

    it('[ABA] clear() 后重新 bootstrap 的 epoch 不复用旧值', () => {
      const e1 = remoteProjectsStore.nextSnapshotEpoch('dev-A');
      remoteProjectsStore.clear();
      const e2 = remoteProjectsStore.nextSnapshotEpoch('dev-A');
      expect(e2).not.toBe(e1);
      expect(e2).toBeGreaterThan(e1);
      expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-A', e1)).toBe(false);
    });
  });

  it('removeDevice clears shard + registry', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1')]);
    remoteProjectsStore.removeDevice('dev-B');
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);
    expect(getSessionDeviceId('s1')).toBeUndefined();
    expect(remoteProjectsStore.getDeviceIds()).toHaveLength(0);
  });

  it.each(['creating', 'handed-off', 'dispatching', 'failed'] as const)(
    'keeps the %s creation preview separate from removed device data until explicit cleanup', (phase) => {
      remoteProjectsStore.clear();
      const row = { ...mk('pending'), deviceLinkDeviceId: 'dev-B', deviceLinkConnectionStatus: 'connected' as const };
      const editAfterFailure = phase === 'failed' ? vi.fn() : undefined;
      remoteProjectsStore.setCreationPreview({
        row, message: { role: 'user', clientId: 'first', content: 'Unsent draft' },
        ...(phase === 'handed-off' ? { handedOff: true } : {}),
        ...(phase === 'dispatching' ? { handedOff: true, dispatching: true } : {}),
        ...(editAfterFailure ? { editAfterFailure, failureMessage: 'Access denied' } : {}),
      });
      remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('existing')]);
      remoteProjectsStore.removeDevice('dev-B');
      const preview = remoteProjectsStore.getCreationPreview('pending');
      expect(preview).toMatchObject({ row: { deviceLinkConnectionStatus: 'disconnected' }, message: { content: 'Unsent draft' } });
      expect(preview?.editAfterFailure).toBe(editAfterFailure);
      expect(remoteProjectsStore.getVisibleMergedRemoteSessions().map(session => session.id)).toEqual(['pending']);
      expect(remoteProjectsStore.getMergedRemoteSessions()).toEqual([]);
      expect(remoteProjectsStore.getDeviceList()).toEqual([]);
      remoteProjectsStore.setCreationPreview({ ...preview!, failureMessage: 'Updated failure' });
      expect(remoteProjectsStore.wasDeviceExplicitlyRemoved('dev-B')).toBe(true);
      remoteProjectsStore.removeDevice('dev-B');
      expect(remoteProjectsStore.getCreationPreview('pending')?.failureMessage).toBe('Updated failure');
      remoteProjectsStore.clearCreationPreview('pending');
      expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toEqual([]);
      expect(remoteProjectsStore.getCreationPreview('pending')).toBeUndefined();
    },
  );

  it.each(['device-scope', 'owner', 'deleted-session'] as const)('clears retained previews on %s cleanup', (reason) => {
    remoteProjectsStore.clear();
    remoteProjectsStore.setCreationPreview({
      row: { ...mk('pending'), deviceLinkDeviceId: 'dev-B' },
      message: { role: 'user', clientId: 'first', content: 'Unsent draft' },
    });
    remoteProjectsStore.removeDevice('dev-B');
    if (reason === 'device-scope') remoteProjectsStore.clear(deviceId => deviceId === 'dev-B');
    else if (reason === 'owner') remoteProjectsStore.clear();
    else remoteProjectsStore.applyPatch('dev-B', 'pending', { status: 'deleted' });
    expect(remoteProjectsStore.getCreationPreview('pending')).toBeUndefined();
    expect(remoteProjectsStore.getVisibleMergedRemoteSessions()).toEqual([]);
  });

  it('markDeviceDisconnected keeps sessions visible but removes the device from the online index', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1'), mk('s2')]);
    remoteProjectsStore.setDeviceSessions(
      'dev-B',
      'B',
      [mk('archived-1', { status: 'archived' })],
      'archived',
    );
    remoteProjectsStore.markDeviceDisconnected('dev-B');

    const merged = remoteProjectsStore.getMergedRemoteSessions();
    expect(merged.map((s) => s.id)).toEqual(['s1', 's2', 'archived-1']);
    expect(merged.every((s) => s.deviceLinkConnectionStatus === 'disconnected')).toBe(true);
    expect(remoteProjectsStore.getArchivedLoadedDeviceIds().size).toBe(0);
    expect(getSessionDeviceId('s1')).toBe('dev-B');
    expect(remoteProjectsStore.getDeviceIds()).toEqual([]);
    expect(remoteProjectsStore.getDeviceList()).toEqual([
      { deviceId: 'dev-B', deviceName: 'B', sessionCount: 3, connected: false },
    ]);
  });

  it('markAllDisconnected invalidates archived authority for every cached device', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [], 'archived');
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [], 'archived');
    expect([...remoteProjectsStore.getArchivedLoadedDeviceIds()]).toEqual(['dev-A', 'dev-B']);

    remoteProjectsStore.markAllDisconnected();

    expect(remoteProjectsStore.getArchivedLoadedDeviceIds().size).toBe(0);
  });

  it.each(['disconnect', 'clear'] as const)('scopes %s to matching in-flight devices without shards', (operation) => {
    const primaryEpoch = remoteProjectsStore.nextSnapshotEpoch('primary-pending');
    const otherEpoch = remoteProjectsStore.nextSnapshotEpoch('other-pending');
    remoteProjectsStore.markSessionStatusLoading('primary-pending', 'active');
    remoteProjectsStore.markSessionStatusLoading('other-pending', 'active');
    const matches = (id: string) => id === 'primary-pending';
    if (operation === 'disconnect') remoteProjectsStore.markAllDisconnected(matches);
    else remoteProjectsStore.clear(matches);
    expect(remoteProjectsStore.isLatestSnapshotEpoch('primary-pending', primaryEpoch)).toBe(false);
    expect(remoteProjectsStore.isLatestSnapshotEpoch('other-pending', otherEpoch)).toBe(true);
    expect(remoteProjectsStore.isSessionStatusLoading('primary-pending', 'active')).toBe(false);
    expect(remoteProjectsStore.isSessionStatusLoading('other-pending', 'active')).toBe(true);
  });

  it('setDeviceSessions reconnects a disconnected cached shard', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1')]);
    remoteProjectsStore.markDeviceDisconnected('dev-B');
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1')]);

    expect(remoteProjectsStore.getMergedRemoteSessions()[0].deviceLinkConnectionStatus).toBe(
      'connected',
    );
    expect(remoteProjectsStore.getDeviceIds()).toEqual(['dev-B']);
    expect(remoteProjectsStore.getDeviceList()).toEqual([
      { deviceId: 'dev-B', deviceName: 'B', sessionCount: 1, connected: true },
    ]);
  });

  it('tracks loading/error independently from an existing shard and clears both after a successful snapshot', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('old')]);
    remoteProjectsStore.markBootstrapLoading('dev-B');
    expect([...remoteProjectsStore.getBootstrapLoadingDeviceIds()]).toEqual(['dev-B']);
    expect(remoteProjectsStore.getDeviceSessions('dev-B').map((session) => session.id)).toEqual([
      'old',
    ]);

    const before = remoteProjectsStore.getBootstrapFailedDeviceIds();
    remoteProjectsStore.markBootstrapFailed('dev-B');
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().size).toBe(0);
    const failed = remoteProjectsStore.getBootstrapFailedDeviceIds();
    expect(failed).not.toBe(before);
    expect([...failed]).toEqual(['dev-B']);

    remoteProjectsStore.markBootstrapFailed('dev-B');
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds()).toBe(failed);

    remoteProjectsStore.setDeviceSessions('dev-B', 'B', []);
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().size).toBe(0);
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().size).toBe(0);
  });

  it('disconnect, removeDevice and clear discard active / archived activity before a shard exists', () => {
    remoteProjectsStore.markBootstrapLoading('dev-loading');
    remoteProjectsStore.markSessionStatusLoading('dev-loading', 'archived');
    remoteProjectsStore.markDeviceDisconnected('dev-loading');
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().size).toBe(0);
    expect(remoteProjectsStore.getArchivedLoadingDeviceIds().size).toBe(0);

    remoteProjectsStore.markBootstrapFailed('dev-A');
    remoteProjectsStore.markSessionStatusFailed('dev-A', 'archived');
    remoteProjectsStore.removeDevice('dev-A');
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().size).toBe(0);
    expect(remoteProjectsStore.getArchivedFailedDeviceIds().size).toBe(0);

    remoteProjectsStore.setDeviceSessions('dev-loaded', 'Loaded', [], 'archived');
    remoteProjectsStore.removeDevice('dev-loaded');
    expect(remoteProjectsStore.getArchivedLoadedDeviceIds().size).toBe(0);

    remoteProjectsStore.markBootstrapLoading('dev-A');
    remoteProjectsStore.markBootstrapFailed('dev-B');
    remoteProjectsStore.markSessionStatusLoading('dev-C', 'archived');
    remoteProjectsStore.markSessionStatusFailed('dev-D', 'archived');
    remoteProjectsStore.clear();
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().size).toBe(0);
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().size).toBe(0);
    expect(remoteProjectsStore.getArchivedLoadingDeviceIds().size).toBe(0);
    expect(remoteProjectsStore.getArchivedFailedDeviceIds().size).toBe(0);
    expect(remoteProjectsStore.getArchivedLoadedDeviceIds().size).toBe(0);
  });

  it('clears only a superseded bootstrap loading state', () => {
    remoteProjectsStore.markBootstrapLoading('dev-loading');
    remoteProjectsStore.clearBootstrapLoading('dev-loading');
    expect(remoteProjectsStore.getBootstrapLoadingDeviceIds().size).toBe(0);
    expect(remoteProjectsStore.getBootstrapFailedDeviceIds().size).toBe(0);

    remoteProjectsStore.markBootstrapFailed('dev-failed');
    remoteProjectsStore.clearBootstrapLoading('dev-failed');
    expect([...remoteProjectsStore.getBootstrapFailedDeviceIds()]).toEqual(['dev-failed']);
  });

  it('clear resets everything', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1'), mk('s2')]);
    remoteProjectsStore.clear();
    expect(remoteProjectsStore.getMergedRemoteSessions()).toHaveLength(0);
    expect(getSessionDeviceId('s1')).toBeUndefined();
    expect(remoteProjectsStore.getDeviceIds()).toHaveLength(0);
  });

  it('applyPatch 只换被 patch 设备的会话对象引用,其它设备会话引用稳定(防级联重渲染)', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a1'), mk('a2')]);
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('b1')]);
    const before = remoteProjectsStore.getMergedRemoteSessions();
    const a1Before = before.find((x) => x.id === 'a1')!;
    const a2Before = before.find((x) => x.id === 'a2')!;

    remoteProjectsStore.applyPatch('dev-B', 'b1', { title: 'B1!' });

    const after = remoteProjectsStore.getMergedRemoteSessions();
    expect(after).not.toBe(before);
    expect(after.find((x) => x.id === 'a1')).toBe(a1Before);
    expect(after.find((x) => x.id === 'a2')).toBe(a2Before);
    expect(after.find((x) => x.id === 'b1')!.title).toBe('B1!');
  });

  it('renameDevice:重打 deviceLinkDeviceName + 通知 subscribeRename;同名时不重算(引用稳定)', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'Old', [mk('s1')]);
    const seen: Array<[string, string]> = [];
    const off = remoteProjectsStore.subscribeRename((id, name) => seen.push([id, name]));

    remoteProjectsStore.renameDevice('dev-B', 'New');
    expect(
      remoteProjectsStore.getMergedRemoteSessions().find((x) => x.id === 's1')!
        .deviceLinkDeviceName,
    ).toBe('New');
    expect(seen).toEqual([['dev-B', 'New']]);

    const beforeSameName = remoteProjectsStore.getMergedRemoteSessions();
    remoteProjectsStore.renameDevice('dev-B', 'New');
    expect(remoteProjectsStore.getMergedRemoteSessions()).toBe(beforeSameName);
    off();
  });
});

describe('remoteProjectsStore pending title preview', () => {
  beforeEach(() => {
    setRemoteReseedImpl(null);
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPendingTitlePreviewForTest();
  });

  it('shows the preview while the authoritative title is still the default placeholder', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);

    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('帮我排查登录失败');
    expect(remoteProjectsStore.getDeviceSessions('dev-B')[0]?.title).toBe('New Maker');
  });

  it('yields to the authoritative title as soon as the controlled device writes one', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '帮我排查登录失败' });
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('帮我排查登录失败');

    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '登录失败排查' });
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('登录失败排查');
  });

  it('previews over a synthesized placeholder the controller itself registered', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '设计稿-v3.png', false);
    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '设计稿-v3.png' });
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('设计稿-v3.png');

    remoteProjectsStore.setPendingTitlePreview('s1', '这个报错怎么修');

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('这个报错怎么修');
    expect(remoteProjectsStore.getDeviceSessions('dev-B')[0]?.title).toBe('设计稿-v3.png');

    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '报错排查' });
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('报错排查');
    remoteProjectsStore.setPendingTitlePreview('s1', '又一条消息');
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('报错排查');
  });

  it('previews over a fork placeholder (system-owned, parentSessionId present)', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [
      mk('s1', { title: '[Fork] 源会话标题', parentSessionId: 'src-1' }),
    ]);

    remoteProjectsStore.setPendingTitlePreview('s1', '这个报错怎么修');

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('这个报错怎么修');
  });

  it('treats a user-named "[Fork] ..." session without parentSessionId as manual', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [
      mk('s1', { title: '[Fork] 我自己起的名' }),
    ]);

    remoteProjectsStore.setPendingTitlePreview('s1', '这个报错怎么修');

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('[Fork] 我自己起的名');
  });

  it('drops synthesized-title provenance together with the session (archive / device removal)', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '设计稿-v3.png', false);
    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '设计稿-v3.png' });
    remoteProjectsStore.applyPatch('dev-B', 's1', { status: 'archived' });

    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: '设计稿-v3.png' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '这个报错怎么修');

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('设计稿-v3.png');
  });

  it('does not claim provenance for a prose title that the host settles on', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败', true);
    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '帮我排查登录失败' });

    remoteProjectsStore.setPendingTitlePreview('s1', '第二条消息', true);

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('帮我排查登录失败');
  });

  it('keeps the newer prose preview when an older synthesized patch lands late', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '设计稿-v3.png', false);
    remoteProjectsStore.setPendingTitlePreview('s1', '这个报错怎么修', true);

    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '设计稿-v3.png' });
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('这个报错怎么修');

    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '这个报错怎么修' });
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('这个报错怎么修');
    remoteProjectsStore.setPendingTitlePreview('s1', '又一条消息', true);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('这个报错怎么修');
  });

  it('never treats a manual rename arriving mid-preview as a synthesized confirmation', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '设计稿-v3.png', false);

    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '我自己起的名字' });
    remoteProjectsStore.setPendingTitlePreview('s1', '这个报错怎么修', true);

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('我自己起的名字');
  });

  it('跨语种占位登记不上时只丢失即时预览,不影响权威改名', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', 'Image', false);
    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '图片' });

    remoteProjectsStore.setPendingTitlePreview('s1', '这个报错怎么修', true);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('图片');

    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '这个报错怎么修' });
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('这个报错怎么修');
  });

  it('drops overlays for sessions a full snapshot no longer contains', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [
      mk('s1', { title: 'New Maker' }),
      mk('s2', { title: 'New Maker' }),
    ]);
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s2', { title: 'New Maker' })]);
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [
      mk('s1', { title: 'New Maker' }),
      mk('s2', { title: 'New Maker' }),
    ]);

    expect(remoteProjectsStore.getMergedRemoteSessions().find((s) => s.id === 's1')?.title).toBe(
      'New Maker',
    );
  });

  it('keeps overlays for sessions merged back by a partial anti-entropy window', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [
      mk('s1', { title: 'New Maker' }),
      mk('s2', { title: 'New Maker' }),
    ]);
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    remoteProjectsStore.mergeDeviceSessions('dev-B', 'B', [mk('s2', { title: 'New Maker' })]);

    expect(remoteProjectsStore.getMergedRemoteSessions().find((s) => s.id === 's1')?.title).toBe(
      '帮我排查登录失败',
    );
  });

  it('clears stale synthesized provenance once a prose preview is confirmed', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '设计稿-v3.png', false);
    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '设计稿-v3.png' });
    remoteProjectsStore.setPendingTitlePreview('s1', '这个报错怎么修', true);
    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '这个报错怎么修' });

    remoteProjectsStore.applyPatch('dev-B', 's1', { title: '设计稿-v3.png' });
    remoteProjectsStore.setPendingTitlePreview('s1', '又一条消息', true);

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('设计稿-v3.png');
  });

  it('never overrides a title the user already renamed on the controlled device', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: '我自己起的名字' })]);

    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('我自己起的名字');
  });

  it('can explicitly drop a preview when first-message handoff fails', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');
    remoteProjectsStore.clearPendingTitlePreview('s1');
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('New Maker');
  });

  it('survives a snapshot rebuild while the authoritative title stays default', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('帮我排查登录失败');
  });

  it('drops previews for a removed device (revoke / stop control)', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    remoteProjectsStore.removeDevice('dev-B');
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('New Maker');
  });

  it('drops previews on clear() (logout / device-link stopped)', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    remoteProjectsStore.clear();
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('New Maker');
  });

  it('drops the preview when the session leaves the shard (archive / delete)', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    remoteProjectsStore.applyPatch('dev-B', 's1', { status: 'archived' });
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);

    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('New Maker');
  });

  it('no-ops when the authoritative title is already set (avoids write/recompute churn)', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: '登录失败排查' })]);
    const before = remoteProjectsStore.getMergedRemoteSessions();

    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');

    expect(remoteProjectsStore.getMergedRemoteSessions()).toBe(before);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('登录失败排查');
  });

  it('ignores empty previews and keeps the snapshot reference stable on repeat calls', () => {
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [mk('s1', { title: 'New Maker' })]);
    remoteProjectsStore.setPendingTitlePreview('s1', '   ');
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.title).toBe('New Maker');

    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');
    const first = remoteProjectsStore.getMergedRemoteSessions();
    remoteProjectsStore.setPendingTitlePreview('s1', '帮我排查登录失败');
    expect(remoteProjectsStore.getMergedRemoteSessions()).toBe(first);
  });
});

describe('快照完整度(completeStatuses)', () => {
  it('周期对账在完整快照上先 merge 再落同一份列表时，不额外通知订阅者', () => {
    remoteProjectsStore.setDeviceSessions('dev-C', 'C', [mk('c1'), mk('c2')]);
    expect(remoteProjectsStore.hasCompleteSessionSnapshot('dev-C', 'active')).toBe(true);

    const listener = vi.fn();
    const unsubscribe = remoteProjectsStore.subscribe(listener);
    remoteProjectsStore.mergeDeviceSessions('dev-C', 'C', [mk('c1')]);
    remoteProjectsStore.setDeviceSessions('dev-C', 'C', [mk('c1'), mk('c2')], 'active', true);
    unsubscribe();

    expect(listener).not.toHaveBeenCalled();
    expect(remoteProjectsStore.hasCompleteSessionSnapshot('dev-C', 'active')).toBe(true);
  });

  it('满窗列表把状态桶标为不完整，之后的权威完整快照再恢复', () => {
    remoteProjectsStore.setDeviceSessions('dev-D', 'D', [mk('d1')]);
    expect(remoteProjectsStore.hasCompleteSessionSnapshot('dev-D', 'active')).toBe(true);

    remoteProjectsStore.setDeviceSessions('dev-D', 'D', [mk('d1'), mk('d2')], 'active', false);
    expect(remoteProjectsStore.hasCompleteSessionSnapshot('dev-D', 'active')).toBe(false);
    remoteProjectsStore.mergeDeviceSessions('dev-D', 'D', [mk('d1')]);
    expect(remoteProjectsStore.hasCompleteSessionSnapshot('dev-D', 'active')).toBe(false);

    remoteProjectsStore.setDeviceSessions('dev-D', 'D', [mk('d1')], 'active', true);
    expect(remoteProjectsStore.hasCompleteSessionSnapshot('dev-D', 'active')).toBe(true);
  });
});

describe('remote session title index', () => {
  beforeEach(() => remoteProjectsStore.clear());

  it('resolves titles by id and follows renames pushed by the device', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a', { title: 'Release checklist' })]);
    expect(remoteProjectsStore.getSessionTitle('a')).toBe('Release checklist');
    expect(remoteProjectsStore.getSessionTitle('missing')).toBeNull();

    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a', { title: 'Renamed' })]);
    expect(remoteProjectsStore.getSessionTitle('a')).toBe('Renamed');

    remoteProjectsStore.removeDevice('dev-A');
    expect(remoteProjectsStore.getSessionTitle('a')).toBeNull();
  });
});

describe('remoteProjectsStore pending first send', () => {
  const SENT_AT = '2026-10-05T03:41:49.000Z';
  const unsent = (id: string): Session => ({ ...mk(id, { title: 'New Maker' }), userSendAt: null });

  beforeEach(() => {
    setRemoteReseedImpl(null);
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPendingTitlePreviewForTest();
  });

  it('keeps the send time across a list refresh that still reports the host row as unsent', () => {
    remoteProjectsStore.setPendingFirstSend('s1', SENT_AT);
    remoteProjectsStore.mergeDeviceSessions('dev-B', 'B', [unsent('s1')]);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.userSendAt).toBe(SENT_AT);

    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [unsent('s1')]);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.userSendAt).toBe(SENT_AT);
    expect(remoteProjectsStore.getDeviceSessions('dev-B')[0]?.userSendAt).toBeNull();
  });

  it('yields to the host value and retires once the host records the first send', () => {
    remoteProjectsStore.setPendingFirstSend('s1', SENT_AT);
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [unsent('s1')]);

    const hostSentAt = '2026-10-05T03:41:50.123Z';
    remoteProjectsStore.applyPatch('dev-B', 's1', { userSendAt: hostSentAt });
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.userSendAt).toBe(hostSentAt);

    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [unsent('s1')]);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.userSendAt).toBe(hostSentAt);
  });

  it('lets an undelivered first message fall back to the honest empty state', () => {
    remoteProjectsStore.setPendingFirstSend('s1', SENT_AT);
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [unsent('s1')]);

    remoteProjectsStore.clearPendingFirstSend('s1');
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.userSendAt).toBeNull();
  });

  it('drops the overlay when the session leaves the mirror', () => {
    remoteProjectsStore.setPendingFirstSend('s1', SENT_AT);
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [unsent('s1')]);
    remoteProjectsStore.applyPatch('dev-B', 's1', { status: 'deleted' });

    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [unsent('s1')]);
    expect(remoteProjectsStore.getMergedRemoteSessions()[0]?.userSendAt).toBeNull();
  });
});

describe('remoteProjectsStore pending status (remote archive / unarchive)', () => {
  const PINNED_AT = '2026-01-02T00:00:00.000Z';
  const projected = (id: string) =>
    remoteProjectsStore.getMergedRemoteSessions().find((session) => session.id === id);
  const stored = (id: string) =>
    remoteProjectsStore.getDeviceSessions('dev-A').find((session) => session.id === id);

  beforeEach(() => {
    setRemoteReseedImpl(null);
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPendingTitlePreviewForTest();
  });

  it('moves an archived row out of the active bucket at once without rewriting the shard', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a', { pinnedAt: PINNED_AT }), mk('b')]);
    const before = remoteProjectsStore.getMergedRemoteSessions();

    remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'archived');

    expect(remoteProjectsStore.getMergedRemoteSessions()).not.toBe(before);
    expect(projected('a')).toMatchObject({ status: 'archived', pinnedAt: null });
    expect(projected('b')?.status).toBe('active');
    expect(stored('a')).toMatchObject({ status: 'active', pinnedAt: PINNED_AT });
    expect(getSessionDeviceId('a')).toBe('dev-A');
  });

  it('restores the row on rollback, and only the latest token can settle a session', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    const first = remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'archived');
    const second = remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'archived');
    expect(remoteProjectsStore.isPendingStatusCurrent(first)).toBe(false);
    expect(remoteProjectsStore.isPendingStatusCurrent(second)).toBe(true);

    expect(remoteProjectsStore.rollbackPendingStatus(first)).toBe(false);
    expect(remoteProjectsStore.completePendingStatus(first, { status: 'archived' })).toBe(false);
    expect(projected('a')?.status).toBe('archived');
    expect(stored('a')?.status).toBe('active');

    expect(remoteProjectsStore.rollbackPendingStatus(second)).toBe(true);
    expect(projected('a')?.status).toBe('active');
  });

  it('keeps the row hidden while stale snapshots and patches land during the write', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'archived');

    remoteProjectsStore.nextSnapshotEpoch('dev-A');
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a', { title: 'renamed' })]);
    remoteProjectsStore.applyPatch('dev-A', 'a', { status: 'active' });

    expect(projected('a')).toMatchObject({ status: 'archived', title: 'renamed' });
    expect(stored('a')?.status).toBe('active');
  });

  it('applies the persisted row on success and survives a list that started before the write', () => {
    const reseed = vi.fn();
    setRemoteReseedImpl(reseed);
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a', { pinnedAt: PINNED_AT })]);
    const staleEpoch = remoteProjectsStore.nextSnapshotEpoch('dev-A');
    const token = remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'archived');

    expect(
      remoteProjectsStore.completePendingStatus(token, {
        id: 'a',
        status: 'archived',
        pinnedAt: null,
        updatedAt: '2026-02-01T00:00:00.000Z',
      }),
    ).toBe(true);
    expect(stored('a')).toMatchObject({
      status: 'archived',
      pinnedAt: null,
      updatedAt: '2026-02-01T00:00:00.000Z',
    });
    expect(remoteProjectsStore.isLatestSnapshotEpoch('dev-A', staleEpoch)).toBe(true);

    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    expect(stored('a')?.status).toBe('active');
    expect(projected('a')?.status).toBe('archived');

    remoteProjectsStore.applyPatch('dev-A', 'a', { status: 'archived' });
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    expect(projected('a')?.status).toBe('archived');

    remoteProjectsStore.nextSnapshotEpoch('dev-A');
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', []);
    expect(projected('a')).toBeUndefined();
    remoteProjectsStore.nextSnapshotEpoch('dev-A');
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    expect(projected('a')?.status).toBe('active');
  });

  it('settles on a confirming snapshot even when the shard is already byte-identical', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    const token = remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'archived');
    remoteProjectsStore.completePendingStatus(token, { status: 'archived', pinnedAt: null });

    const listener = vi.fn();
    const unsubscribe = remoteProjectsStore.subscribe(listener);
    remoteProjectsStore.nextSnapshotEpoch('dev-A');
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', []);
    unsubscribe();
    expect(listener).toHaveBeenCalled();
    expect(projected('a')?.status).toBe('archived');

    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    expect(projected('a')?.status).toBe('active');
  });

  it('brings an unarchived row back into the active bucket immediately', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', []);
    remoteProjectsStore.setDeviceSessions(
      'dev-A',
      'A',
      [mk('a', { status: 'archived' })],
      'archived',
    );
    const token = remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'active');
    expect(projected('a')?.status).toBe('active');
    expect(stored('a')?.status).toBe('archived');

    remoteProjectsStore.completePendingStatus(token, { id: 'a', status: 'active' });
    expect(stored('a')?.status).toBe('active');
    expect(projected('a')?.status).toBe('active');
  });

  it('ignores late status pushes after the write and a post-write list that still carries old data', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    const token = remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'archived');
    remoteProjectsStore.completePendingStatus(token, {
      id: 'a',
      status: 'archived',
      updatedAt: '2026-02-01T00:00:00.000Z',
    });

    remoteProjectsStore.applyPatch('dev-A', 'a', { status: 'active' });
    expect(projected('a')?.status).toBe('archived');

    remoteProjectsStore.nextSnapshotEpoch('dev-A');
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    expect(projected('a')?.status).toBe('archived');

    remoteProjectsStore.nextSnapshotEpoch('dev-A');
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', []);
    remoteProjectsStore.nextSnapshotEpoch('dev-A');
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a')]);
    expect(projected('a')?.status).toBe('active');
  });

  it('yields to a later change by another controller on the second post-write list', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', []);
    remoteProjectsStore.setDeviceSessions(
      'dev-A',
      'A',
      [mk('a', { status: 'archived' })],
      'archived',
    );
    const token = remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'active');
    remoteProjectsStore.completePendingStatus(token, { id: 'a', status: 'active' });

    remoteProjectsStore.applyPatch('dev-A', 'a', { status: 'archived' });
    expect(projected('a')?.status).toBe('active');
    const archivedList = () => {
      remoteProjectsStore.nextSnapshotEpoch('dev-A', 'archived');
      remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a', { status: 'archived' })], 'archived');
    };
    archivedList();
    expect(projected('a')?.status).toBe('active');
    archivedList();
    expect(projected('a')?.status).toBe('archived');
  });

  it('drops the overlay on deletion, device removal and clear', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('a'), mk('b'), mk('c')]);
    const deleted = remoteProjectsStore.beginPendingStatus('dev-A', 'a', 'archived');
    remoteProjectsStore.applyPatch('dev-A', 'a', { status: 'deleted' });
    expect(projected('a')).toBeUndefined();
    expect(remoteProjectsStore.completePendingStatus(deleted, { status: 'archived' })).toBe(false);

    const removed = remoteProjectsStore.beginPendingStatus('dev-A', 'b', 'archived');
    remoteProjectsStore.removeDevice('dev-A');
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('b')]);
    expect(projected('b')?.status).toBe('active');
    expect(remoteProjectsStore.rollbackPendingStatus(removed)).toBe(false);

    remoteProjectsStore.beginPendingStatus('dev-A', 'b', 'archived');
    remoteProjectsStore.clear();
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [mk('b')]);
    expect(projected('b')?.status).toBe('active');
  });

  it('computes latest visible session activity per device and ignores deleted sessions', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [
      { ...mk('a1'), userSendAt: null, updatedAt: '2026-11-25T10:00:00.000Z' },
      { ...mk('a2'), updatedAt: '2026-11-26T08:00:00.000Z', userSendAt: '2026-11-26T09:30:00.000Z' },
      { ...mk('a3'), userSendAt: '2026-11-26T12:00:00.000Z', updatedAt: '2026-11-26T12:00:00.000Z' },
    ]);
    remoteProjectsStore.applyPatch('dev-A', 'a3', { status: 'deleted' });
    remoteProjectsStore.setDeviceSessions('dev-B', 'B', [
      { ...mk('b1'), userSendAt: null, updatedAt: '2026-11-24T05:00:00.000Z' },
    ]);

    expect(remoteProjectsStore.getDeviceLatestActivityAt()).toEqual({
      'dev-A': Date.parse('2026-11-26T09:30:00.000Z'),
      'dev-B': Date.parse('2026-11-24T05:00:00.000Z'),
    });

    remoteProjectsStore.removeDevice('dev-A');
    expect(remoteProjectsStore.getDeviceLatestActivityAt()).toEqual({
      'dev-B': Date.parse('2026-11-24T05:00:00.000Z'),
    });
  });

  describe('migrated companion origin rebinding and shard ranking', () => {
    it('releases only the main chat when the verified companion returns to this computer', () => {
      const main = mk('returning-chat', { source: 'bot' });
      const history = mk('old-history', { source: 'bot', parentSessionId: main.id });
      const ordinary = mk('old-task', { source: 'desktop' });
      const device = 'old-mac';
      remoteProjectsStore.setDeviceSessions(device, 'Old Mac', [main, history, ordinary]);
      remoteProjectsStore.markCompanionSessionOrigin(device, main.id);
      remoteProjectsStore.pinSessionOrigin(device, history.id);
      remoteProjectsStore.pinSessionOrigin(device, ordinary.id);
      expect(getStickySessionDeviceId(main.id)).toBe(device);
      const oldRead = remoteProjectsStore.captureSessionRead(device, main.id);

      remoteProjectsStore.claimLocalCompanionSessionOrigin(main.id);
      remoteProjectsStore.claimLocalCompanionSessionOrigin(ordinary.id);
      expect(oldRead()).toBe(false);
      expect(getStickySessionDeviceId(main.id)).toBeUndefined();
      expect(getSessionDeviceId(history.id)).toBe(device);
      expect(getSessionDeviceId(ordinary.id)).toBe(device);

      remoteProjectsStore.removeDevice(device);
      remoteProjectsStore.hydrateFromCache([{ deviceId: device, deviceName: 'Old Mac', sessions: [main] }]);
      remoteProjectsStore.setDeviceSessions(device, 'Old Mac', [main]);
      remoteProjectsStore.addSessionDetail(device, main);
      expect(remoteProjectsStore.getDeviceSessions(device)).toEqual([]);
      expect(getStickySessionDeviceId(main.id)).toBeUndefined();

      expect(remoteProjectsStore.rebindCompanionSessionOrigin('new-mac', 'New Mac', main)).toBe(true);
      expect(getStickySessionDeviceId(main.id)).toBe('new-mac');
    });

    it('rebinds a migrated bot session from an offline shard or companion pin and blocks late cache resurrection', () => {
      const staleBot = { ...mk('bot-main', { title: 'Old Mac Bot' }), source: 'bot' as const, updatedAt: '2026-12-08T10:00:00.000Z' };
      const freshBot = { ...mk('bot-main', { title: 'New Mini Bot' }), source: 'bot' as const, updatedAt: '2026-12-11T08:00:00.000Z' };
      remoteProjectsStore.hydrateFromCache([{ deviceId: 'old-mac', deviceName: 'Old Mac', sessions: [staleBot] }]);
      remoteProjectsStore.markDeviceDisconnected('old-mac');
      remoteProjectsStore.pinSessionOrigin('old-mac', 'bot-main');
      remoteProjectsStore.markCompanionSessionOrigin('old-mac', 'bot-main');

      expect(remoteProjectsStore.canRebindCompanionSessionOrigin('bot-main', 'new-mini')).toBe(true);
      expect(remoteProjectsStore.rebindCompanionSessionOrigin('new-mini', 'New Mini', freshBot)).toBe(true);
      expect(getSessionDeviceId('bot-main')).toBe('new-mini');
      expect(remoteProjectsStore.getDeviceSessions('old-mac').some((s) => s.id === 'bot-main')).toBe(false);
      expect(remoteProjectsStore.getDeviceSessions('new-mini').find((s) => s.id === 'bot-main')?.title).toBe('New Mini Bot');
      expect(remoteProjectsStore.getVisibleMergedRemoteSessions().filter((s) => s.id === 'bot-main')).toHaveLength(1);

      remoteProjectsStore.removeDevice('old-mac');
      remoteProjectsStore.hydrateFromCache([{ deviceId: 'old-mac', deviceName: 'Old Mac', sessions: [staleBot] }]);
      expect(remoteProjectsStore.getDeviceSessions('old-mac').some((s) => s.id === 'bot-main')).toBe(false);
      expect(getSessionDeviceId('bot-main')).toBe('new-mini');
    });

    it('strictly refuses to rebind non-bot tasks or ordinary pinned sessions', () => {
      const ordinary = { ...mk('ordinary-1', { title: 'Work Task' }), source: 'desktop' as const };
      remoteProjectsStore.setDeviceSessions('old-mac', 'Old Mac', [ordinary]);
      remoteProjectsStore.markDeviceDisconnected('old-mac');

      expect(remoteProjectsStore.canRebindCompanionSessionOrigin('ordinary-1', 'new-mini')).toBe(false);
      expect(remoteProjectsStore.rebindCompanionSessionOrigin('new-mini', 'New Mini', { ...ordinary, source: 'bot' })).toBe(false);
      expect(getSessionDeviceId('ordinary-1')).toBe('old-mac');
      expect(remoteProjectsStore.getDeviceSessions('old-mac').some((s) => s.id === 'ordinary-1')).toBe(true);

      remoteProjectsStore.pinSessionOrigin('old-mac', 'pinned-ordinary');
      expect(remoteProjectsStore.canRebindCompanionSessionOrigin('pinned-ordinary', 'new-mini')).toBe(false);
      expect(remoteProjectsStore.rebindCompanionSessionOrigin('new-mini', 'New Mini', { ...mk('pinned-ordinary'), source: 'bot' })).toBe(false);
      expect(getSessionDeviceId('pinned-ordinary')).toBe('old-mac');

      const bot = { ...mk('bot-only'), source: 'bot' as const };
      remoteProjectsStore.setDeviceSessions('old-mac', 'Old Mac', [bot]);
      expect(remoteProjectsStore.rebindCompanionSessionOrigin('new-mini', 'New Mini', { ...bot, source: 'desktop' })).toBe(false);
      expect(getSessionDeviceId('bot-only')).toBe('old-mac');
    });

    it('prefers connected and fresher shards over disconnected cached shards for duplicate unpinned session ids', () => {
      const oldCopy = { ...mk('dup-migrated', { title: 'Old Copy' }), source: 'bot' as const, updatedAt: '2026-12-08T10:00:00.000Z' };
      const newCopy = { ...mk('dup-migrated', { title: 'New Copy' }), source: 'bot' as const, updatedAt: '2026-12-11T08:00:00.000Z' };
      remoteProjectsStore.setDeviceSessions('new-mini', 'New Mini', [newCopy]);
      remoteProjectsStore.hydrateFromCache([{ deviceId: 'old-mac', deviceName: 'Old Mac', sessions: [oldCopy] }]);
      remoteProjectsStore.markDeviceDisconnected('old-mac');

      expect(getSessionDeviceId('dup-migrated')).toBe('new-mini');
      expect(remoteProjectsStore.getSessionTitle('dup-migrated')).toBe('New Copy');
    });
  });
});
