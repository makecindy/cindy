import { buildSessionActionMenu } from '../session/swipeRowRegistry';
import { withNewSessionCreationRemoval } from '@/session/newSessionCreation';
// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { sharedTaskHostPeer } from '@cindy/device-link';
import type { ForkRequest } from '@cindy/maker-shared/fork-request';
import { useSessionListActions } from '@/session/useSessionListActions';
import { loadSharedSessionScheduleIndex, resetScheduleIndexThrottleForTesting } from '@/session/scheduleIndex';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import type { RemoteSession } from '@/session/types';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import {
  getOptimisticallyReadMobileRunIds,
  hasMobilePendingRemoteReadsForDevice,
  markMobileScheduleRunsReadOptimistically,
  replayMobilePendingRemoteReadsForDevice,
  resetMobileRemoteReadReplayForTests,
  subscribeMobileReplayedScheduleReads,
} from '@/session/remoteReadReplay';
import { markDeviceAccessRevoked, clearDeviceAccessRevoked } from '@/device-link/accessRevoked';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getHomeDeviceDirectoryScopeKey } from '@/session/mobileHomeListCache';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import { useMobileRemoteReadRecovery } from '@/session/useMobileRemoteReadRecovery';
import {
  getMobileOfflineInboxIntent, getMobileOfflineInboxIntentsForDevice, hydrateMobileOfflineInboxIntents,
  queueMobileOfflineInboxComplete, queueMobileOfflineInboxSnooze, removeMobileOfflineInboxIntent, clearAllMobileOfflineInboxIntents,
  replayMobileOfflineInboxIntentsForDevice, __testing as inboxTesting,
} from '@/session/offlineInboxIntents';
import { notifyCacheWriteFailure } from '@/session/cacheWriteNotice';
import { projectSessionWithOfflineInboxIntent } from '@cindy/maker-shared/offline-inbox-intent';
import { HomePopupsDismissedContext } from '@/session/homePopupState';
import { collectGarbage, countAlive } from './fixtures/collectGarbage';

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  openLink: vi.fn(async (_deviceId: string) => undefined),
  playHaptic: vi.fn(),
  online: true,
  presenceEpochs: new Map<string, number>(),
}));
vi.mock('@/platform/haptics', () => ({ playHaptic: mocks.playHaptic }));
vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock('@react-native-async-storage/async-storage', () => {
  const values = new Map<string, string>();
  return { default: {
    getAllKeys: async () => [...values.keys()],
    multiRemove: async (keys: readonly string[]) => { for (const key of keys) values.delete(key); },
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => { values.set(key, value); },
    removeItem: async (key: string) => { values.delete(key); },
  } };
});
vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() }, Platform: { OS: 'ios' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('react-i18next', async (original) => {
  const translation = { t: (key: string) => key };
  return { ...await original<typeof import('react-i18next')>(), useTranslation: () => translation };
});
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({
  invoke: mocks.invoke,
  status: 'online',
  connectionEpoch: 12,
  getPresenceAvailability: () => mocks.online,
  getDevicePresenceEpoch: (deviceId: string) => mocks.presenceEpochs.get(deviceId) ?? 0,
}) }));
vi.mock('@/device-link/remoteStatus', () => ({ humanizeRemoteError: (error: Error) => error.message }));
vi.mock('@/session/cacheWriteNotice', () => ({ notifyCacheWriteFailure: vi.fn() }));
vi.mock('@/session/newSessionCreation', () => ({ withNewSessionCreationRemoval: vi.fn() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let actions: ReturnType<typeof useSessionListActions>;
const task = { id: 'task', deviceLinkDeviceId: 'old-shard', canonicalDeviceId: 'host' } as RemoteSession;
function mount(preferredRpcDeviceId?: string, hasActiveAutomation?: (session: RemoteSession) => boolean, userId?: string) {
  function Probe() {
    actions = useSessionListActions({ preferredRpcDeviceId, hasActiveAutomation, userId });
    return null;
  }
  act(() => root.render(createElement(Probe)));
}
async function markRead(session = task) {
  await act(async () => { actions.sessionSwipeControls.onMarkRead(session); });
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(Alert.alert).mockReset();
  mocks.online = true;
  mocks.presenceEpochs.clear();
  resetScheduleIndexThrottleForTesting();
  resetMobileRemoteReadReplayForTests();
  remoteSessionStore.clear();
  mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
    if (channel === 'maker:schedule:list') return [];
    if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
    return undefined;
  });
  root = createRoot(document.createElement('div'));
});
afterEach(() => { act(() => root.unmount()); setMobileAuthOwner(null); });

describe('fork from the task options sheet', () => {
  const row = { ...task, title: 'Original', status: 'active' as const, deviceLinkDeviceName: 'Mac' };
  const child = { ...row, id: 'branch', parentSessionId: row.id, title: 'Branch' };
  const open = vi.fn();
  function Probe({ scope }: { scope?: string }) {
    actions = useSessionListActions({ forkNavigation: scope ? { scope, open } : undefined });
    return null;
  }
  function render(scope?: string) {
    act(() => root.render(createElement(Probe, { scope })));
  }
  function choose(source: RemoteSession = row) {
    act(() => actions.showSessionOptions(source));
    expect(actions.allowMenuFork).toBe(true);
    act(() => actions.handleSessionSheetAction('fork'));
    act(() => actions.handleSessionSheetClosed());
    const alert = vi.mocked(Alert.alert).mock.lastCall;
    expect(alert?.[0]).toBe('session.menu.fork');
    return alert![2]![1]!.onPress!;
  }
  async function confirmFork(source: RemoteSession = row) {
    const confirm = choose(source);
    await act(async () => confirm());
  }
  function message(clientId: string, time: number, role = 'assistant') {
    return { id: 'db-' + clientId, sessionId: row.id, clientId, role, createdAt: new Date(time).toISOString() };
  }
  const completed = { state: 'complete', session: child };
  const list = vi.fn<(...args: unknown[]) => unknown>();
  const handleFork = vi.fn<(request: ForkRequest | string, clientId?: string) => unknown>();
  function writes() {
    return handleFork.mock.calls.map(([request]) => request);
  }
  beforeEach(async () => {
    setMobileAuthOwner('fork-account');
    await AsyncStorage.multiRemove(await AsyncStorage.getAllKeys());
    handleFork.mockReset().mockReturnValue(completed);
    list.mockReset().mockReturnValue([message('answer', 100)]);
    mocks.invoke.mockImplementation(async (_id: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:sessions:get') return row;
      if (channel === 'local-db:messages:list') return list(...args);
      if (channel === 'maker:fork') {
        if ((args[0] as { action?: string }).action === 'capabilities') return { forkRequestVersion: 1 };
        return handleFork(args[0] as ForkRequest | string, args[1] as string | undefined);
      }
      throw new Error('Unexpected channel ' + channel);
    });
    render('all');
  });

  it('waits for dismissal, takes the latest completed reply and opens the child once on its computer', async () => {
    list.mockReturnValueOnce([{ ...message('tool', 180, 'tool_result'), agentMeta: { remoteRowsTrimmed: true } }])
      .mockReturnValueOnce([{ ...message('removed', 110), rewindAt: 160 }, message('latest', 100), message('earlier', 100)]);
    act(() => actions.showSessionOptions(row));
    act(() => actions.handleSessionSheetAction('fork'));
    expect(Alert.alert).not.toHaveBeenCalled();
    act(() => actions.handleSessionSheetClosed());
    const confirm = vi.mocked(Alert.alert).mock.lastCall![2]![1]!.onPress!;
    await act(async () => { await Promise.all([confirm(), confirm()]); });
    expect(list.mock.calls[1]).toEqual([row.id, expect.objectContaining({ before: 'db-tool' })]);
    expect(writes()).toEqual([expect.objectContaining({ action: 'create', sourceSessionId: row.id, messageClientId: 'latest' })]);
    expect(mocks.invoke.mock.calls.every(([device]) => device === 'host')).toBe(true);
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: child.id, deviceLinkDeviceId: 'host' }));
    expect(remoteSessionStore.getSessions().find(item => item.id === child.id)).toMatchObject({ title: child.title });
  });

  it('recovers a lost create by its original ID after reopening even when a newer reply arrives', async () => {
    handleFork.mockImplementationOnce(() => { throw new Error('[INVOKE_TIMEOUT]'); })
      .mockReturnValueOnce({ state: 'pending' }).mockReturnValueOnce(completed);
    await confirmFork();
    expect(Alert.alert).toHaveBeenLastCalledWith('session.forkRecovery.pendingTitle', 'session.menu.forkPending', expect.any(Array));
    list.mockReturnValue([message('later', 200)]);
    await confirmFork();
    const first = writes()[0] as ForkRequest;
    expect(writes()).toEqual([first, { ...first, action: 'status' }, { ...first, action: 'status' }]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('opens the branch of a real home catalog row against the --mock computer', async () => {
    const { createVisualMockDeviceLinkContext, VISUAL_MOCK_DEVICE_ID: deviceId } = await import('@/debug/visualMock');
    const mockHost = createVisualMockDeviceLinkContext();
    mocks.invoke.mockImplementation(mockHost.invoke);
    const rows = await mockHost.invoke<RemoteSession[]>(deviceId, 'local-db:sessions:list', ['active']);
    const source = rows.find(session => session.id === 'ui-mock-rich-answer')!;
    await confirmFork({ ...source, deviceLinkDeviceId: deviceId });
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ parentSessionId: source.id, deviceLinkDeviceId: deviceId }));
    const child = open.mock.lastCall![0] as RemoteSession;
    const history = await mockHost.invoke<Array<{ clientId: string; role: string }>>(deviceId, 'local-db:messages:list', [child.id]);
    expect(history.at(-1)).toMatchObject({ role: 'assistant', clientId: child.forkedAtMessageId });
  });

  it.each(['account', 'device', 'revocation', 'focus', 'other-menu'] as const)(
    'ignores a late receipt after a change of %s, including a return to the original scope', async change => {
      let finish!: (receipt: typeof completed) => void;
      handleFork.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
      const confirm = choose();
      let pending: unknown;
      await act(async () => { pending = confirm(); });
      expect(writes()).toHaveLength(1);
      if (change === 'account') { setMobileAuthOwner('other'); setMobileAuthOwner('fork-account'); }
      if (change === 'device') { render('other'); render('all'); }
      if (change === 'focus') { render(); render('all'); }
      if (change === 'revocation') { markDeviceAccessRevoked('host'); clearDeviceAccessRevoked('host'); }
      if (change === 'other-menu') act(() => actions.showSessionOptions({ ...row, id: 'different' }));
      await act(async () => { finish(completed); await pending; });
      expect(open).not.toHaveBeenCalled();
      expect(remoteSessionStore.getSessions().some(item => item.id === child.id)).toBe(false);
      expect(Alert.alert).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps every row action stable when another task becomes the open one or the link reconnects', () => {
    render('["host","task-1"]');
    const { sessionSwipeControls, showSessionOptions } = actions;
    render('["host","task-2"]');
    expect(actions.showSessionOptions).toBe(showSessionOptions);
    expect(actions.sessionSwipeControls).toBe(sessionSwipeControls);
  });

  it('hides unsupported rows and an offline host, and rechecks connectivity at confirmation', async () => {
    for (const fields of [
      { status: 'archived' }, { remoteHostId: 'ssh' }, { source: 'bot' }, { source: 'side-chat' },
      { source: 'plugin-page' }, { source: 'review' }, { deviceLinkDeviceId: sharedTaskHostPeer('shared', 'host') },
      { _count: { messages: 0 } }, { cacheSeeded: true }, { pendingLocalCreation: true },
    ] as Partial<RemoteSession>[]) {
      act(() => actions.showSessionOptions({ ...row, ...fields }));
      expect(actions.allowMenuFork).toBe(false);
    }
    const confirm = choose();
    mocks.online = false;
    await act(async () => confirm());
    expect(Alert.alert).toHaveBeenLastCalledWith('session.menu.forkFailed', 'session.menu.aiRenameOffline');
    act(() => actions.showSessionOptions(row));
    expect(actions.allowMenuFork).toBe(false);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('stops at cleared history and ignores replies in the unfinished turn', async () => {
    const homeInvoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((id, channel, args) => channel === 'local-db:sessions:get'
      ? { ...row, clearedAt: new Date(100).toISOString(), activeTurnStartedAt: 200, lastTurnEndedAt: 150 }
      : homeInvoke(id, channel, args));
    list.mockReturnValue([message('cleared', 100), message('unfinished', 210)]);
    await confirmFork();
    expect(list).toHaveBeenCalledExactlyOnceWith(row.id, expect.objectContaining({ beforeTs: 151 }));
    expect(Alert.alert).toHaveBeenLastCalledWith('session.menu.forkFailed', 'session.menu.forkNoReply');
    expect(writes()).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  it.each(['confirmed', 'lost', 'prior-receipt'] as const)('uses legacy fork safely on an older host (%s)', async outcome => {
    if (outcome === 'prior-receipt') {
      handleFork.mockReturnValueOnce({ state: 'unknown' });
      await confirmFork();
    }
    const homeInvoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((id, channel, args) => {
      if (args[0]?.action === 'capabilities') throw new Error('[INVALID_PARAMS]');
      return homeInvoke(id, channel, args);
    });
    handleFork.mockImplementation(() => {
      if (outcome === 'lost') throw new Error('[TIMEOUT]');
      return child;
    });
    await confirmFork();
    if (outcome === 'confirmed') {
      expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: child.id }));
    } else {
      expect(open).not.toHaveBeenCalled();
      expect(vi.mocked(Alert.alert).mock.lastCall?.[1]).toBe('session.menu.forkCheckList');
    }
    const legacy = handleFork.mock.calls.filter(([value]) => typeof value === 'string');
    expect(legacy).toEqual(outcome === 'prior-receipt' ? [] : [[row.id, 'answer']]);
  });
});

describe('home AI rename', () => {
  const row = { ...task, title: 'Old title', status: 'active' as const };
  function choose(action: 'rename' | 'aiRename', session = row) {
    act(() => actions.showSessionOptions(session));
    act(() => actions.handleSessionSheetAction(action));
    act(() => actions.handleSessionSheetClosed());
  }
  it.each([false, true])('generates once and only fills a still-open draft (cancel=%s)', async cancel => {
    let finish!: (value: { title: string }) => void;
    mocks.invoke.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    mount();
    choose('rename');
    act(() => { actions.generateAiRename!(); actions.generateAiRename!(); });
    expect(actions.aiRenameBusy).toBe(true);
    expect(mocks.invoke.mock.calls.filter(([, channel]) => channel === 'maker:regenerate-title')).toHaveLength(1);
    if (cancel) act(() => actions.closeRenameSession());
    await act(async () => finish({ title: '  Draft title  ' }));
    expect(actions.renameSessionDraft).toBe(cancel ? 'Old title' : 'Draft title');
    expect(mocks.invoke.mock.calls.some(([, channel]) => channel === 'local-db:sessions:patch-meta')).toBe(false);
    expect(actions.aiRenameBusy).toBe(false);
  });
  it('keeps a newer draft active when the cancelled generation returns', async () => {
    const replies: ((value: { title: string }) => void)[] = [];
    mocks.invoke.mockImplementation(() => new Promise(resolve => replies.push(resolve)));
    mount();
    choose('rename');
    act(() => actions.generateAiRename!());
    act(() => actions.closeRenameSession());
    choose('rename');
    act(() => actions.generateAiRename!());
    await act(async () => replies[0]!({ title: 'Cancelled' }));
    expect(actions.renameSessionDraft).toBe(row.title);
    expect(actions.aiRenameBusy).toBe(true);
    await act(async () => replies[1]!({ title: 'Latest' }));
    expect(actions.renameSessionDraft).toBe('Latest');
  });
  it('closes every task popup and drops its draft when the drawer that owns it closes', async () => {
    let finish!: (value: { title: string }) => void;
    mocks.invoke.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    function Probe() {
      actions = useSessionListActions({});
      return null;
    }
    const show = (dismissed: boolean) => act(() => root.render(
      createElement(HomePopupsDismissedContext.Provider, { value: dismissed }, createElement(Probe)),
    ));
    const popups = () => [actions.actionSheetSession, actions.renameSessionTarget, actions.snoozeSessionTarget].map(item => item?.id ?? null);
    show(false);
    choose('rename');
    act(() => actions.generateAiRename!());
    act(() => actions.showSessionOptions(row));
    act(() => actions.handleSessionSheetAction('snooze'));
    act(() => actions.handleSessionSheetClosed());
    act(() => actions.showSessionOptions(row));
    expect(popups()).toEqual([row.id, row.id, row.id]);
    show(true);
    expect(popups()).toEqual([null, null, null]);
    expect(actions.aiRenameBusy).toBe(false);
    choose('rename');
    expect(popups()).toEqual([null, null, null]);
    await act(async () => finish({ title: 'Late draft' }));
    show(false);
    expect(popups()).toEqual([null, null, null]);
    choose('rename');
    expect(actions.renameSessionDraft).toBe(row.title);
  });
  it('writes the menu result to its host even while an unrelated task is edited', async () => {
    let finish!: (value: { title: string }) => void;
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    mocks.invoke.mockImplementation(async (_device, channel) => channel === 'maker:regenerate-title'
      ? new Promise(resolve => { finish = resolve; }) : { ...row, title: 'Generated title' });
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', row);
    mount();
    choose('aiRename');
    choose('rename', { ...row, id: 'second', title: 'Second title' });
    await act(async () => finish({ title: 'Generated title' }));
    expect(actions.renameSessionDraft).toBe('Second title');
    expect(mocks.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:patch-meta').map(call => call.slice(0, 3)))
      .toEqual([['host', 'local-db:sessions:patch-meta', ['task', { title: 'Generated title' }]]]);
    expect(remoteSessionStore.getSessions().find(item => item.id === 'task')?.title).toBe('Generated title');
  });
  it('uses the final title passed by the rename modal before the draft rerenders', async () => {
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    mocks.invoke.mockImplementation(async (_device, channel) => channel === 'local-db:sessions:patch-meta'
      ? { ...row, title: 'Final title' } : undefined);
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', row);
    mount();
    choose('rename');
    expect(actions.renameSessionTarget?.id).toBe(row.id);
    act(() => actions.confirmRenameSession('  Final title  '));
    await act(async () => {});
    expect(actions.renameSessionTarget).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:patch-meta').map(call => call.slice(0, 3)))
      .toEqual([['host', 'local-db:sessions:patch-meta', ['task', { title: 'Final title' }]]]);
  });
  it('ignores a stale rename confirmation after close and after another task opens', async () => {
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    mocks.invoke.mockImplementation(async (_device, channel, args) => channel === 'local-db:sessions:patch-meta'
      ? { ...row, id: (args as [string])[0], title: 'Changed' } : undefined);
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', row);
    mount();
    choose('rename');
    const staleConfirm = actions.confirmRenameSession;
    await act(async () => {
      actions.closeRenameSession();
      staleConfirm('  Old pane immediate  ');
    });
    expect(mocks.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:patch-meta')).toHaveLength(0);
    const other = { ...row, id: 'task-b', title: 'Task B' };
    choose('rename', other);
    expect(actions.renameSessionTarget?.id).toBe('task-b');
    await act(async () => staleConfirm('  Old pane late  '));
    expect(mocks.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:patch-meta')).toHaveLength(0);
    act(() => actions.confirmRenameSession('  Valid B title  '));
    await act(async () => {});
    expect(actions.renameSessionTarget).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:patch-meta').map(call => call.slice(0, 3)))
      .toEqual([['host', 'local-db:sessions:patch-meta', ['task-b', { title: 'Valid B title' }]]]);
  });
  it('confirms one rename when the same batch confirms twice', async () => {
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    mocks.invoke.mockImplementation(async (_device, channel, args) => channel === 'local-db:sessions:patch-meta'
      ? { ...row, id: (args as [string])[0], title: 'First title' } : undefined);
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', row);
    mount();
    choose('rename');
    act(() => {
      actions.confirmRenameSession('  First title  ');
      actions.confirmRenameSession('  Second title  ');
    });
    await act(async () => {});
    expect(actions.renameSessionTarget).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:patch-meta').map(call => call.slice(0, 3)))
      .toEqual([['host', 'local-db:sessions:patch-meta', ['task', { title: 'First title' }]]]);
  });
  it('keeps an offline task manually editable without offering a host generation', () => {
    mocks.online = false;
    mount();
    act(() => actions.showSessionOptions(row));
    expect(actions.allowMenuAiRename).toBe(false);
    choose('rename');
    expect(actions.renameSessionDraft).toBe(row.title);
    expect(actions.generateAiRename).toBeUndefined();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it.each(['CHANNEL_NOT_ALLOWED', 'VERSION_MISMATCH'])('keeps manual rename available after %s', async code => {
    mocks.invoke.mockRejectedValue(new Error(code));
    mount();
    choose('aiRename');
    await act(async () => {});
    expect(Alert.alert).toHaveBeenCalledWith('devices.list.alert.renameFailed', 'session.menu.aiRenameUnsupported');
    act(() => actions.showSessionOptions(row));
    expect(actions.allowMenuAiRename).toBe(false);
    choose('rename');
    expect(actions.renameSessionTarget?.id).toBe(row.id);
    expect(actions.generateAiRename).toBeUndefined();
  });
  it('restores AI rename only for the host that reconnects on the same relay', async () => {
    const other = { ...row, id: 'other-task', canonicalDeviceId: 'other-host' };
    mocks.invoke.mockRejectedValue(new Error('CHANNEL_NOT_ALLOWED'));
    mount();
    choose('aiRename');
    await act(async () => {});
    choose('aiRename', other);
    await act(async () => {});

    mocks.presenceEpochs.set('other-host', 1);
    act(() => actions.showSessionOptions(row));
    expect(actions.allowMenuAiRename).toBe(false);

    choose('aiRename', other);
    await act(async () => {});
    mocks.presenceEpochs.set('host', 2);
    act(() => actions.showSessionOptions(other));
    expect(actions.allowMenuAiRename).toBe(false);
    choose('rename');
    expect(actions.generateAiRename).toBeTypeOf('function');
    mocks.invoke.mockResolvedValueOnce({ title: 'Generated after upgrade' });
    await act(async () => actions.generateAiRename?.());
    expect(actions.renameSessionDraft).toBe('Generated after upgrade');
  });
});

describe('task list mark-read', () => {
  it.each(['unchanged', 'error', 'completed', 'restart-and-complete'])('checks queued attention against the swipe snapshot (%s)', async (change) => {
    remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'completed', attention: true, compactDetail: 'original' });
    const send = vi.fn();
    let flush!: () => void;
    mocks.invoke.mockImplementation((_device: string, channel: string, _args: unknown[], options?: { preSend?: () => void }) => {
      if (channel !== 'notification:clear-session-attention') {
        return Promise.resolve(channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : []);
      }
      return new Promise<void>((resolve, reject) => {
        flush = () => {
          try { options?.preSend?.(); send(); resolve(); } catch (error) { reject(error); }
        };
      });
    });
    mount();
    await markRead();
    if (change === 'restart-and-complete') {
      remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'running' });
      remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'completed', attention: true, compactDetail: 'original' });
    } else if (change !== 'unchanged') {
      remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: change, attention: true, compactDetail: 'new' });
    }
    const latest = remoteSessionStore.getSessionLiveActivity('task');
    await act(async () => flush());
    expect(send).toHaveBeenCalledTimes(change === 'unchanged' ? 1 : 0);
    expect(remoteSessionStore.getSessionLiveActivity('task')).toBe(latest);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it.each(['index', 'run-write', 'unchanged'])('fences automation reads across %s settling', async (stage) => {
    remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'completed', attention: true, compactDetail: 'old' });
    const sentRunIds: string[] = [];
    let settle!: () => void;
    mocks.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[], options?: { preSend?: () => void }) => {
      if (channel === 'notification:clear-session-attention') {
        options?.preSend?.();
        remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'completed', attention: false });
      }
      if (channel === 'maker:schedule:list') return [{ id: 'schedule', name: 'Daily', status: 'active' }];
      if (channel === 'maker:schedule:list-sidebar-index-runs') throw new Error('[CHANNEL_NOT_ALLOWED] legacy index');
      if (channel === 'maker:schedule:list-runs') {
        if (stage === 'index') await new Promise<void>((resolve) => { settle = resolve; });
        return [{ id: 'run', scheduleId: 'schedule', sessionId: 'task', status: 'success', firedAt: 1 }];
      }
      if (channel === 'maker:schedule:mark-run-read') {
        if (stage === 'run-write') await new Promise<void>((resolve) => { settle = resolve; });
        options?.preSend?.();
        sentRunIds.push(args[0] as string);
      }
    });
    mount();
    await markRead({ ...task, source: 'scheduler' });
    if (stage !== 'unchanged') {
      remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'error', attention: true, compactDetail: 'new' });
      await act(async () => settle());
      expect(remoteSessionStore.getSessionLiveActivity('task')).toMatchObject({ phase: 'error', attention: true });
    }
    expect(sentRunIds).toEqual(stage === 'unchanged' ? ['run'] : []);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it.each([undefined, 'route-host'])('writes ordinary task attention to the resolved Host (%s)', async (preferred) => {
    const host = preferred ?? 'host';
    await loadSharedSessionScheduleIndex(host, createMobileMakerTransport({ deviceId: host, invoke: mocks.invoke as RemoteInvoke }));
    mocks.invoke.mockClear();
    mount(preferred);
    await markRead();
    expect(mocks.invoke.mock.calls).toEqual([[host, 'notification:clear-session-attention', ['task', 'explicit'], { preSend: expect.any(Function), onRequestWritten: expect.any(Function) }]]);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it.each([false, true])('also marks only the task’s unread automation runs (legacy attention: %s)', async (legacyAttention) => {
    mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
      if (legacyAttention && channel === 'notification:clear-session-attention') {
        throw Object.assign(new Error('old Host'), { code: 'CHANNEL_NOT_ALLOWED' });
      }
      if (channel === 'maker:schedule:list') return [{ id: 'schedule', name: 'Daily', status: 'active' }];
      if (channel === 'maker:schedule:list-sidebar-index-runs') throw new Error('[CHANNEL_NOT_ALLOWED] old index');
      if (channel === 'maker:schedule:list-runs') return [
        { id: 'unread', scheduleId: 'schedule', sessionId: 'task', status: 'success', firedAt: 1 },
        { id: 'other', scheduleId: 'schedule', sessionId: 'another', status: 'success', firedAt: 2 },
      ];
    });
    mount();
    await markRead({ ...task, source: 'scheduler' });
    expect(mocks.invoke).toHaveBeenCalledWith('host', 'notification:clear-session-attention', ['task', 'explicit'], { preSend: expect.any(Function), onRequestWritten: expect.any(Function) });
    expect(mocks.invoke.mock.calls.filter((call) => call[1] === 'maker:schedule:mark-run-read'))
      .toEqual([['host', 'maker:schedule:mark-run-read', ['unread'], { preSend: expect.any(Function), onRequestWritten: expect.any(Function) }]]);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it.each([
    Object.assign(new Error('channel unavailable'), { code: 'CHANNEL_NOT_ALLOWED' }),
    new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] old Host'),
  ])('downgrades an unsupported attention channel without an alert (%s)', async (error) => {
    mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'notification:clear-session-attention') throw error;
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      return [];
    });
    mount();
    await markRead();
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(mocks.invoke).toHaveBeenCalledWith('host', 'maker:schedule:list', [null, { summaryOnly: true }]);
  });

  it('reports a missing Host before sending any request', async () => {
    mount();
    await markRead({ id: 'unknown' } as RemoteSession);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith('devices.list.alert.actionFailed', 'devices.list.error.sessionDeviceNotFound');
  });

  it('still reports real attention write failures', async () => {
    mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'notification:clear-session-attention') throw new Error('permission denied');
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      return [];
    });
    mount();
    await markRead();
    expect(Alert.alert).toHaveBeenCalledWith('devices.list.alert.actionFailed', 'permission denied');
  });

  it('reports schedule lookup failure while still clearing the unchanged attention', async () => {
    mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'maker:schedule:list') throw new Error('schedule unavailable');
    });
    mount();
    await markRead({ ...task, source: 'scheduler' });
    expect(mocks.invoke).toHaveBeenCalledWith('host', 'notification:clear-session-attention', ['task', 'explicit'], { preSend: expect.any(Function), onRequestWritten: expect.any(Function) });
    expect(Alert.alert).toHaveBeenCalledExactlyOnceWith('devices.list.alert.actionFailed', 'schedule unavailable');
  });

  it.each(['success', 'superseded', 'transient', 'denied'] as const)('settles the exact cached run after a swipe (%s)', async outcome => {
    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'task', phase: 'completed', attention: true, completionToken: 'previous-turn',
    });
    let finishRun!: () => void;
    const sentRuns: unknown[] = [];
    mocks.invoke.mockImplementation(async (
      _device: string, channel: string, args: unknown[], options?: { preSend?: () => void },
    ) => {
      if (channel !== 'maker:schedule:mark-run-read') {
        options?.preSend?.();
        return [];
      }
      await new Promise<void>((resolve) => { finishRun = resolve; });
      options?.preSend?.();
      sentRuns.push(args[0]);
      if (outcome === 'transient') throw Object.assign(new Error('Timed out'), { code: 'INVOKE_TIMEOUT' });
      if (outcome === 'denied') throw new Error('FORBIDDEN');
    });
    function Probe() {
      actions = useSessionListActions({ getCachedUnreadRunIds: () => ['cached-run'] });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    await markRead({ ...task, source: 'scheduler' });
    expect(getOptimisticallyReadMobileRunIds('host').has('cached-run')).toBe(true);
    expect(mocks.invoke.mock.calls.map(call => call[1])).toEqual(['maker:schedule:mark-run-read']);

    if (outcome === 'superseded') {
      remoteSessionStore.applySessionActivity('host', {
        sessionId: 'task', phase: 'completed', attention: true, completionToken: 'new-turn',
      });
    }
    await act(async () => finishRun());

    expect(sentRuns).toEqual(outcome === 'superseded' ? [] : ['cached-run']);
    expect(getOptimisticallyReadMobileRunIds('host').has('cached-run')).toBe(outcome === 'success' || outcome === 'transient');
    expect(hasMobilePendingRemoteReadsForDevice('host')).toBe(outcome === 'transient');
    if (outcome === 'superseded') {
      expect(remoteSessionStore.getSessionLiveActivity('task')).toMatchObject({ attention: true, completionToken: 'new-turn' });
      expect(Alert.alert).not.toHaveBeenCalled();
    }
  });

  it.each(['none', 'timeout', 'malformed'] as const)('replays offline attention and refreshes the cached run after reconnect (%s)', async failure => {
    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'task',
      phase: 'completed',
      attention: true,
      compactDetail: 'Turn 1',
      completionToken: 'tok-offline-1',
    });
    let offline = true;
    function Probe() {
      actions = useSessionListActions({
        isDeviceOffline: () => offline,
        getCachedUnreadRunIds: (id) => (id === 'task' ? ['run-offline-1'] : []),
      });
      return null;
    }
    act(() => root.render(createElement(Probe)));

    await markRead({ ...task, source: 'scheduler' });
    expect(remoteSessionStore.getSessionLiveActivity('task')).toBeNull();
    expect(getOptimisticallyReadMobileRunIds('host').has('run-offline-1')).toBe(true);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(Alert.alert).not.toHaveBeenCalled();

    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'task',
      phase: 'completed',
      attention: true,
      compactDetail: 'Turn 1',
      completionToken: 'tok-offline-1',
    });
    expect(remoteSessionStore.getSessionLiveActivity('task')).toBeNull();

    const getReadyGeneration = () => offline ? undefined : 'reconnected';
    function ConnectionOnly({ version }: { version: string }) {
      useMobileRemoteReadRecovery(mocks.invoke as RemoteInvoke, getReadyGeneration, version, mocks.openLink);
      return null;
    }
    act(() => root.render(createElement(ConnectionOnly, { version: 'offline' })));
    expect(mocks.invoke).not.toHaveBeenCalled();
    const refresh = vi.fn();
    const unsubscribe = subscribeMobileReplayedScheduleReads(refresh);
    let snapshotAttempts = 0;
    mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'maker:list-active') {
        snapshotAttempts += 1;
        if (snapshotAttempts === 1 && failure === 'timeout') throw new Error('INVOKE_TIMEOUT');
        if (snapshotAttempts === 1 && failure === 'malformed') return {};
        return { format: 'active-sessions-v2', sessions: [{ sessionId: 'task', isTurnRunning: false,
          activityPhase: 'completed', activityAttention: true, activityCompletionToken: 'tok-offline-1' }] };
      }
      return [];
    });
    vi.useFakeTimers();
    try {
      offline = false;
      await act(async () => root.render(createElement(ConnectionOnly, { version: 'reconnected' })));
      await act(() => vi.advanceTimersByTimeAsync(250));
    } finally {
      vi.useRealTimers();
      unsubscribe();
    }
    expect(snapshotAttempts).toBe(failure === 'none' ? 1 : 2);
    expect(mocks.invoke).toHaveBeenCalledWith('host', 'maker:schedule:mark-run-read', ['run-offline-1'], { preSend: expect.any(Function) });
    expect(mocks.invoke).toHaveBeenCalledWith('host', 'notification:clear-session-attention', ['task', 'explicit', 'tok-offline-1'], { preSend: expect.any(Function) });
    expect(refresh).toHaveBeenCalledExactlyOnceWith('host');
    expect(getOptimisticallyReadMobileRunIds('host').has('run-offline-1')).toBe(true);
    expect(hasMobilePendingRemoteReadsForDevice('host')).toBe(false);
  });

  it('cancels queued offline attention replay when a genuinely new completion arrives before reconnect', async () => {
    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'task',
      phase: 'completed',
      attention: true,
      compactDetail: 'Turn 1',
      completionToken: 'tok-1',
    });
    function Probe() {
      actions = useSessionListActions({ isDeviceOffline: () => true });
      return null;
    }
    act(() => root.render(createElement(Probe)));

    await markRead();
    expect(remoteSessionStore.getSessionLiveActivity('task')).toBeNull();

    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'task',
      phase: 'completed',
      attention: true,
      compactDetail: 'Turn 2',
      completionToken: 'tok-2',
    });
    expect(remoteSessionStore.getSessionLiveActivity('task')).toMatchObject({
      phase: 'completed',
      attention: true,
      completionToken: 'tok-2',
    });

    await replayMobilePendingRemoteReadsForDevice({
      deviceId: 'host',
      invoke: mocks.invoke as RemoteInvoke,
      isStillCurrent: () => true,
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('does not clear a newer tokenless completion discovered during reconnect with no home screen', async () => {
    const original = { ...task, deviceLinkDeviceId: 'host', updatedAt: '2026-12-07T00:01:00Z', _count: { messages: 2 } } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [original]);
    remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'completed', attention: true });
    function Probe() {
      actions = useSessionListActions({ isDeviceOffline: () => true });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    await markRead(original);
    expect(remoteSessionStore.getSessionLiveActivity('task')).toBeNull();

    mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
      if (channel === 'maker:list-active') return { format: 'active-sessions-v2', sessions: [
        { sessionId: 'task', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
      ] };
      if (channel === 'local-db:sessions:get') return { ...original, updatedAt: '2026-12-07T00:02:00Z', _count: { messages: 4 } };
      throw new Error('Unexpected replay write');
    });
    function ConnectionOnly() {
      useMobileRemoteReadRecovery(mocks.invoke as RemoteInvoke, () => 'reconnected', 'reconnected', mocks.openLink);
      return null;
    }
    await act(async () => root.render(createElement(ConnectionOnly)));
    expect(mocks.invoke.mock.calls.map(call => call[1])).toEqual(['maker:list-active', 'local-db:sessions:get']);
    expect(remoteSessionStore.getSessionLiveActivity('task')).toMatchObject({ attention: true });
    expect(hasMobilePendingRemoteReadsForDevice('host')).toBe(false);
  });

  it.each([false, true])('rolls back a permanently rejected replay only while its unread activity is still suppressed (host read: %s)', async hostRead => {
    const activity = { sessionId: 'task', phase: 'completed' as const, attention: true, completionToken: 'turn-1' };
    remoteSessionStore.applySessionActivity('host', activity);
    function Probe() {
      actions = useSessionListActions({ isDeviceOffline: () => true });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    await markRead();
    expect(remoteSessionStore.getSessionLiveActivity('task')).toBeNull();
    mocks.invoke.mockImplementation(async () => {
      if (hostRead) remoteSessionStore.applySessionActivity('host', { ...activity, attention: false });
      throw new Error('PERMISSION_DENIED');
    });
    await replayMobilePendingRemoteReadsForDevice({
      deviceId: 'host', invoke: mocks.invoke as RemoteInvoke, isStillCurrent: () => true, loadScheduleIndex: async () => new Map(),
    });
    if (hostRead) expect(remoteSessionStore.getSessionLiveActivity('task')).toBeNull();
    else expect(remoteSessionStore.getSessionLiveActivity('task')).toMatchObject(activity);
    expect(hasMobilePendingRemoteReadsForDevice('host')).toBe(false);
  });

  it.each(['success', 'permanent failure'] as const)('preserves a replacement schedule scan when an old lookup settles with %s', async outcome => {
    const enqueueScan = (completionToken: string) => {
      remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'completed', attention: true, completionToken });
      markMobileScheduleRunsReadOptimistically('host', 'task', [], {
        needsIndexScan: true,
        incomingEpoch: remoteSessionStore.getSessionActivityIncomingEpoch('task'),
      });
    };
    const index = (runId: string) => new Map([['task', { scheduleId: 'schedule', unreadRunIds: [runId] }]]);
    const firstLookup = Promise.withResolvers<ReturnType<typeof index>>();
    const loadScheduleIndex = vi.fn().mockReturnValueOnce(firstLookup.promise).mockResolvedValue(index('new-run'));
    mocks.invoke.mockResolvedValue(undefined);
    enqueueScan('turn-1');
    const replay = replayMobilePendingRemoteReadsForDevice({
      deviceId: 'host', invoke: mocks.invoke as RemoteInvoke, isStillCurrent: () => true, loadScheduleIndex,
    });
    expect(loadScheduleIndex).toHaveBeenCalledTimes(1);
    enqueueScan('turn-2');
    if (outcome === 'success') firstLookup.resolve(index('old-run'));
    else firstLookup.reject(new Error('PERMISSION_DENIED'));
    await replay;
    await vi.waitFor(() => expect(hasMobilePendingRemoteReadsForDevice('host')).toBe(false));
    expect(loadScheduleIndex).toHaveBeenCalledTimes(2);
    expect(mocks.invoke.mock.calls.map(call => call.slice(0, 3))).toEqual([
      ['host', 'maker:schedule:mark-run-read', ['new-run']],
    ]);
  });

  it.each([false, true])('replays a replacement receipt after the old invocation settles (old rejected: %s)', async rejectOld => {
    const applyCompletion = (completionToken: string) => remoteSessionStore.applySessionActivity('host', {
      sessionId: 'task', phase: 'completed', attention: true, completionToken,
    });
    applyCompletion('turn-1');
    function Probe() {
      actions = useSessionListActions({ isDeviceOffline: () => true });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    await markRead();
    let finishFirst!: () => void;
    mocks.invoke.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
      finishFirst = () => { if (rejectOld) reject(new Error('PERMISSION_DENIED')); else resolve(); };
    })).mockResolvedValue(undefined);
    const replay = replayMobilePendingRemoteReadsForDevice({
      deviceId: 'host', invoke: mocks.invoke as RemoteInvoke, isStillCurrent: () => true, loadScheduleIndex: async () => new Map(),
    });
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledTimes(1));
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    applyCompletion('turn-2');
    await markRead();
    finishFirst();
    await replay;
    await vi.waitFor(() => expect(hasMobilePendingRemoteReadsForDevice('host')).toBe(false));
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(remoteSessionStore.getSessionLiveActivity('task')).toBeNull();
  });

  it('queues swipe read on DEVICE_UNRESPONSIVE and waits until responsiveness clears before replaying', async () => {
    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'task',
      phase: 'completed',
      attention: true,
      compactDetail: 'Turn 1',
      completionToken: 'tok-unresp',
    });
    unresponsiveDevicesStore.markUnresponsive('host');
    mocks.invoke.mockRejectedValue(
      Object.assign(new Error('[DEVICE_UNRESPONSIVE] target device host is unresponsive (circuit open)'), {
        code: 'DEVICE_UNRESPONSIVE',
      }),
    );
    function Probe({ version }: { version: string }) {
      actions = useSessionListActions({
        getCachedUnreadRunIds: (id) => (id === 'task' ? ['run-unresp-1'] : []),
      });
      useMobileRemoteReadRecovery(
        mocks.invoke as RemoteInvoke,
        (deviceId) => (unresponsiveDevicesStore.has(deviceId) ? undefined : 'ready'),
        version,
        mocks.openLink,
      );
      return null;
    }
    try {
      act(() => root.render(createElement(Probe, { version: 'open' })));
      await markRead({ ...task, source: 'scheduler' });
      expect(Alert.alert).not.toHaveBeenCalled();
      expect(remoteSessionStore.getSessionLiveActivity('task')).toBeNull();
      expect(getOptimisticallyReadMobileRunIds('host').has('run-unresp-1')).toBe(true);
      expect(hasMobilePendingRemoteReadsForDevice('host')).toBe(true);
      expect(mocks.invoke).toHaveBeenCalledTimes(2);

      mocks.invoke.mockClear();
      mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
        if (channel === 'maker:list-active') {
          return {
            format: 'active-sessions-v2',
            sessions: [{
              sessionId: 'task',
              isTurnRunning: false,
              activityPhase: 'completed',
              activityAttention: true,
              activityCompletionToken: 'tok-unresp',
            }],
          };
        }
        return [];
      });
      unresponsiveDevicesStore.clearUnresponsive('host');
      await act(async () => root.render(createElement(Probe, { version: 'recovered' })));
      await vi.waitFor(() => expect(hasMobilePendingRemoteReadsForDevice('host')).toBe(false));
      expect(mocks.invoke).toHaveBeenCalledWith('host', 'maker:schedule:mark-run-read', ['run-unresp-1'], { preSend: expect.any(Function) });
      expect(mocks.invoke).toHaveBeenCalledWith('host', 'notification:clear-session-attention', ['task', 'explicit', 'tok-unresp'], { preSend: expect.any(Function) });
    } finally {
      unresponsiveDevicesStore.clearAll();
    }
  });

  it('recovers an unresponsive peer without cancelling an in-flight replay on another healthy peer', async () => {
    unresponsiveDevicesStore.markUnresponsive('peer-a');
    const deferredPeerB = Promise.withResolvers<void>();
    const markRunCalls: Array<{ deviceId: string; runId: string }> = [];
    mocks.invoke.mockImplementation((
      deviceId: string,
      channel: string,
      args: unknown[] = [],
      options?: { preSend?: () => void },
    ) => {
      options?.preSend?.();
      if (channel === 'maker:schedule:mark-run-read') {
        markRunCalls.push({ deviceId, runId: args[0] as string });
        if (deviceId === 'peer-b') return deferredPeerB.promise;
      }
      return Promise.resolve(undefined);
    });
    const getReadyGeneration = (deviceId: string) => (
      unresponsiveDevicesStore.has(deviceId) ? undefined : 'ready'
    );
    function RecoveryOnly() {
      useMobileRemoteReadRecovery(mocks.invoke as RemoteInvoke, getReadyGeneration, 'stable', mocks.openLink);
      return null;
    }
    try {
      act(() => root.render(createElement(RecoveryOnly)));
      act(() => {
        markMobileScheduleRunsReadOptimistically('peer-a', 'sess-a', ['run-a'], { pendingReplay: true });
        markMobileScheduleRunsReadOptimistically('peer-b', 'sess-b', ['run-b'], { pendingReplay: true });
      });

      await vi.waitFor(() => {
        expect(markRunCalls).toEqual([{ deviceId: 'peer-b', runId: 'run-b' }]);
      });
      expect(hasMobilePendingRemoteReadsForDevice('peer-a')).toBe(true);
      expect(hasMobilePendingRemoteReadsForDevice('peer-b')).toBe(true);

      act(() => {
        unresponsiveDevicesStore.clearUnresponsive('peer-a');
      });

      await vi.waitFor(() => expect(hasMobilePendingRemoteReadsForDevice('peer-a')).toBe(false));
      expect(markRunCalls).toEqual([
        { deviceId: 'peer-b', runId: 'run-b' },
        { deviceId: 'peer-a', runId: 'run-a' },
      ]);

      await act(async () => {
        deferredPeerB.resolve();
      });
      await vi.waitFor(() => expect(hasMobilePendingRemoteReadsForDevice('peer-b')).toBe(false));
      expect(markRunCalls).toEqual([
        { deviceId: 'peer-b', runId: 'run-b' },
        { deviceId: 'peer-a', runId: 'run-a' },
      ]);
    } finally {
      unresponsiveDevicesStore.clearAll();
    }
  });
});

describe('task snooze writes', () => {
  it.each([true, false])('settles the authoritative pair or rolls back unsupported hosts (%s)', async supported => {
    const original = { ...task, status: 'active', updatedAt: '2026-11-12T00:00:00.000Z', snoozedUntil: null, snoozedAt: null } as RemoteSession;
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', original);
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    const until = new Date(Date.now() + 3600000).toISOString();
    const at = new Date().toISOString();
    mocks.invoke.mockImplementation(async (host, channel, args) => {
      expect(host).toBe('host');
      expect(channel).toBe('local-db:sessions:patch-meta');
      expect(args).toEqual(['task', { snoozedUntil: until }]);
      return supported ? { ...original, snoozedUntil: until, snoozedAt: at } : original;
    });
    mount();
    await act(async () => {
      const write = actions.patchSession(original, { snoozedUntil: until });
      if (supported) await write;
      else await expect(write).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    });
    expect(remoteSessionStore.getSessions().find(s => s.id === task.id)).toMatchObject({
      snoozedUntil: supported ? until : null, snoozedAt: supported ? at : null,
    });
  });
});

it('opens snooze without writing, cancels cleanly, and saves the selected instant after dismissal', async () => {
  const original = { ...task, status: 'active', snoozedUntil: null, snoozedAt: null } as RemoteSession;
  remoteSessionStore.upsertDeviceSession('old-shard', 'Host', original);
  vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
  mount();
  act(() => actions.sessionSwipeControls.onSnooze?.(original));
  expect(actions.snoozeSessionTarget?.id).toBe('task');
  expect(mocks.invoke).not.toHaveBeenCalled();
  act(() => actions.closeSnooze());
  act(() => actions.handleSnoozeClosed());
  expect(mocks.invoke).not.toHaveBeenCalled();
  act(() => actions.sessionSwipeControls.onSnooze?.(original));
  const until = new Date(Date.now() + 3600000).toISOString();
  mocks.invoke.mockResolvedValue({ ...original, snoozedUntil: until, snoozedAt: new Date().toISOString() });
  act(() => actions.confirmSnooze(until));
  expect(mocks.invoke).not.toHaveBeenCalled();
  await act(async () => actions.handleSnoozeClosed());
  expect(mocks.invoke).toHaveBeenCalledWith('host', 'local-db:sessions:patch-meta', ['task', { snoozedUntil: until }], expect.any(Object));
  expect(remoteSessionStore.getSessions().find(s => s.id === 'task')?.snoozedUntil).toBe(until);
  mocks.invoke.mockClear();
  mocks.invoke.mockResolvedValue({ ...original, snoozedUntil: null, snoozedAt: null });
  await act(async () => actions.sessionSwipeControls.onSnooze?.({ ...original, snoozedUntil: until }));
  expect(mocks.invoke).toHaveBeenCalledWith('host', 'local-db:sessions:patch-meta', ['task', { snoozedUntil: null }], expect.any(Object));
});

it('archives with one tap from inbox Done, while ordinary archive still reminds about automations', async () => {
  const original = { ...task, status: 'active' } as RemoteSession;
  remoteSessionStore.upsertDeviceSession('old-shard', 'Host', original);
  vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
  mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
    if (channel === 'maker:schedule:list') {
      return [{ id: 'routine', name: 'Routine', status: 'active', targetSessionId: 'task', cronExpr: '0 * * * *', manual: false }];
    }
    if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
    if (channel === 'local-db:sessions:patch-meta') return { ...original, status: 'archived' };
    return undefined;
  });
  mount();
  await act(async () => actions.sessionSwipeControls.onArchive(original));
  expect(Alert.alert).toHaveBeenCalledTimes(1);
  expect(mocks.invoke).not.toHaveBeenCalledWith('host', 'local-db:sessions:patch-meta', expect.anything(), expect.anything());

  vi.mocked(Alert.alert).mockClear();
  remoteSessionStore.upsertDeviceSession('old-shard', 'Host', original);
  await act(async () => actions.sessionSwipeControls.onComplete?.(original));
  expect(Alert.alert).not.toHaveBeenCalled();
  expect(mocks.invoke).toHaveBeenCalledWith('host', 'local-db:sessions:patch-meta',
    ['task', expect.objectContaining({ status: 'archived' })], expect.any(Object));
  expect(mocks.invoke.mock.calls.filter(([, channel]) => channel === 'maker:schedule:list')).toHaveLength(1);
});

it.each(['pinned', 'automation'])('only marks the %s task read from inbox Done', async reason => {
  const original = { ...task, status: 'active', pinnedAt: reason === 'pinned' ? '2026-11-25T00:00:00Z' : null } as RemoteSession;
  remoteSessionStore.upsertDeviceSession('old-shard', 'Host', original);
  mount(undefined, (session) => reason === 'automation' && session.id === 'task');
  await act(async () => actions.sessionSwipeControls.onComplete?.(original));
  expect(mocks.invoke).not.toHaveBeenCalledWith('host', 'local-db:sessions:patch-meta', expect.anything(), expect.anything());
  expect(mocks.invoke).toHaveBeenCalledWith('host', 'notification:clear-session-attention',
    expect.arrayContaining(['task']), expect.anything());
  expect(Alert.alert).not.toHaveBeenCalled();
});

it('refreshes a stale inbox swipe without clearing the newer reply or retrying Done against it', async () => {
  const stale = { ...task, id: 'stale-im', source: 'telegram', title: 'Telegram', status: 'active' as const, imInboxBound: true,
    lastActivityAt: '2026-12-18T00:54:51.000Z', inboxHandledAt: null };
  const fresh = { ...stale, lastActivityAt: '2026-12-18T00:56:27.486Z', preview: 'New reply' };
  const handledAt = '2026-12-18T01:03:41.000Z';
  const reload = vi.fn(() => remoteSessionStore.setDeviceSessions('old-shard', 'Host', [fresh]));
  const unregister = remoteSessionStore.registerReseedHandler('old-shard', reload);
  const notice = vi.fn();
  const advance = { commit: vi.fn(() => true), cancel: vi.fn() };
  function Probe() {
    actions = useSessionListActions({ inboxMode: true, onInboxActivityChanged: notice, prepareSessionRemovalAdvance: () => advance });
    return null;
  }
  remoteSessionStore.setDeviceSessions('old-shard', 'Host', [stale]);
  remoteSessionStore.applySessionActivity('old-shard', {
    sessionId: stale.id, phase: 'completed', attention: true, completionToken: 'second-turn',
  });
  const attempts: string[] = [];
  mocks.invoke.mockImplementation(async (_host, channel, args) => {
    if (channel === 'local-db:sessions:patch-meta') {
      attempts.push(args[1].inboxHandled);
      if (args[1].inboxHandled !== fresh.lastActivityAt) {
        throw Object.assign(new Error('[PRECONDITION_FAILED] Inbox activity changed before completion'), { code: 'IPC_ERROR' });
      }
      return { ...fresh, inboxHandledAt: handledAt };
    }
    if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
    return [];
  });
  try {
    act(() => root.render(createElement(Probe)));
    await act(async () => actions.sessionSwipeControls.onComplete?.(stale));
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
    expect(notice).toHaveBeenCalledWith(stale);
    expect(attempts).toEqual([stale.lastActivityAt]);
    expect(mocks.invoke.mock.calls.map(call => call[1])).toEqual(['local-db:sessions:patch-meta']);
    expect(remoteSessionStore.getSessionLiveActivity(stale.id)?.attention).toBe(true);
    expect(remoteSessionStore.getInboxCompletePreviewIds().has(stale.id)).toBe(false);
    expect(advance.cancel).toHaveBeenCalledOnce();
    expect(advance.commit).not.toHaveBeenCalled();
    const refreshed = remoteSessionStore.getHomeSessions()[0]!;
    expect(refreshed.preview).toBe(fresh.preview);
    await act(async () => actions.sessionSwipeControls.onComplete?.(refreshed));
    expect(attempts).toEqual([stale.lastActivityAt, fresh.lastActivityAt]);
    expect(remoteSessionStore.getSessions()[0]?.inboxHandledAt).toBe(handledAt);
    expect(advance.commit).toHaveBeenCalledOnce();
    expect(Alert.alert).not.toHaveBeenCalled();
  } finally {
    unregister();
  }
});

it.each(['new-turn', 'new-message', 'unrelated-refusal', 'account-change'])('protects a pending Done receipt on %s', async reason => {
  const row = { ...task, id: 'pending-inbox', status: 'active' as const, inboxHandledAt: null, pinnedAt: '2026-12-18T00:00:00Z' };
  remoteSessionStore.setDeviceSessions('old-shard', 'Host', [row]);
  const reload = vi.fn();
  const unregister = remoteSessionStore.registerReseedHandler('old-shard', reload);
  const other = '[PRECONDITION_FAILED] Session owner changed';
  mocks.invoke.mockImplementation(async () => {
    if (reason === 'unrelated-refusal') throw new Error(other);
    if (reason === 'account-change') {
      setMobileAuthOwner('different-account');
      throw new Error('[PRECONDITION_FAILED] Inbox activity changed before completion');
    }
    if (reason === 'new-message') {
      remoteSessionStore.applySessionPatch('old-shard', row.id, { lastActivityAt: '2026-12-18T01:03:42.000Z' });
    } else {
      remoteSessionStore.applySessionActivity('old-shard', {
        sessionId: row.id, phase: 'completed', attention: true, completionToken: 'next',
      });
    }
    return { ...row, inboxHandledAt: '2026-12-18T01:03:41.000Z' };
  });
  try {
    mount();
    await act(async () => actions.sessionSwipeControls.onComplete?.(row));
    expect(mocks.invoke.mock.calls.map(call => call[1])).toEqual(['local-db:sessions:patch-meta']);
    expect(reload).not.toHaveBeenCalled();
    if (reason === 'new-turn') expect(remoteSessionStore.getSessionLiveActivity(row.id)?.attention).toBe(true);
    if (reason === 'unrelated-refusal') expect(Alert.alert).toHaveBeenCalledExactlyOnceWith('devices.list.alert.actionFailed', other);
    else expect(Alert.alert).not.toHaveBeenCalled();
  } finally {
    unregister();
  }
});

it.each([
  { reason: 'pinned', reply: '2026-12-05T08:00:00.000Z' },
  { reason: 'automation', reply: '2026-12-05T08:00:00.000Z' },
  { reason: 'bound-im', reply: '2026-12-05T08:00:00.000Z' },
  { reason: 'automation', reply: undefined },
])('records the handled time for a $reason task on Done (host reply: $reply)', async ({ reason, reply }) => {
  const original = { ...task, id: 'inbox-handled-task', status: 'active', inboxHandledAt: null,
    imInboxBound: reason === 'bound-im',
    pinnedAt: reason === 'pinned' ? '2026-11-25T00:00:00Z' : null } as RemoteSession;
  remoteSessionStore.upsertDeviceSession('old-shard', 'Host', original);
  expect(remoteSessionStore.getSessions().find(s => s.id === original.id)?.inboxHandledAt).toBeNull();
  mocks.invoke.mockImplementation(async (_device: string, channel: string) => {
    if (channel === 'local-db:sessions:patch-meta') return { ...original, inboxHandledAt: reply };
    if (channel === 'maker:schedule:list') return [];
    if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
    return undefined;
  });
  mount(undefined, (session) => reason === 'automation' && session.id === original.id);
  await act(async () => actions.sessionSwipeControls.onComplete?.(original));
  await act(async () => { await vi.dynamicImportSettled(); });
  const writes = mocks.invoke.mock.calls.filter(([, channel]) => channel === 'local-db:sessions:patch-meta');
  expect(writes.map(call => call.slice(0, 3))).toEqual([['host', 'local-db:sessions:patch-meta', [original.id, { inboxHandled: null }]]]);
  const row = remoteSessionStore.getSessions().find(s => s.id === original.id);
  expect(row?.status).toBe('active');
  expect(row?.inboxHandledAt).toBe(reply ?? null);
  if (reason === 'bound-im') {
    const menu = buildSessionActionMenu(row?.pinnedAt, row?.status, row);
    expect(menu.map(item => item.action)).toContain('archive');
    expect(menu.map(item => item.action)).not.toContain('restore');
  }
  if (reply) expect(Alert.alert).not.toHaveBeenCalled();
  else expect(Alert.alert).toHaveBeenCalledTimes(1);
});

it.each([
  { label: 'modern host', hostArchivedAt: '2026-11-27T10:00:00.000Z', expected: '2026-11-27T10:00:00.000Z' },
  { label: 'legacy host', hostArchivedAt: undefined, expected: null },
])('reconciles archivedAt on archive and clears it on restore ($label)', async ({ hostArchivedAt, expected }) => {
  const original = { ...task, id: 'archive-task', status: 'active', archivedAt: null } as RemoteSession;
  remoteSessionStore.upsertDeviceSession('old-shard', 'Host', original);
  vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
  let resolvePatch: ((value: unknown) => void) | undefined;
  mocks.invoke.mockImplementation((_device: string, channel: string) => {
    if (channel === 'local-db:sessions:patch-meta') {
      return new Promise((resolve) => { resolvePatch = resolve; });
    }
    return Promise.resolve(channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : []);
  });
  const applyPatchSpy = vi.spyOn(remoteSessionStore, 'applySessionPatch');
  mount();
  let pending!: Promise<void>;
  act(() => {
    pending = actions.patchSession(original, { status: 'archived' });
  });
  await vi.waitFor(() => expect(resolvePatch).toBeDefined());
  expect(applyPatchSpy).toHaveBeenCalledWith('old-shard', 'archive-task', {
    status: 'archived',
    archivedAt: expect.any(String),
    snoozedUntil: null,
    snoozedAt: null,
  });
  applyPatchSpy.mockClear();
  await act(async () => {
    resolvePatch!(
      hostArchivedAt === undefined
        ? { ...original, status: 'archived' }
        : { ...original, status: 'archived', archivedAt: hostArchivedAt },
    );
    await pending;
  });
  expect(applyPatchSpy).toHaveBeenCalledWith(
    'old-shard',
    'archive-task',
    expect.objectContaining({ status: 'archived', archivedAt: expected }),
  );
  applyPatchSpy.mockRestore();

  const archived = { ...original, status: 'archived' as const, archivedAt: '2026-11-27T10:00:00.000Z' };
  remoteSessionStore.upsertDeviceSession('old-shard', 'Host', archived);
  mocks.invoke.mockResolvedValue({ ...archived, status: 'active', archivedAt: null });
  await act(async () => {
    await actions.patchSession(archived, { status: 'active' });
  });
  expect(remoteSessionStore.getSessions().find(s => s.id === 'archive-task')).toMatchObject({
    status: 'active',
    archivedAt: null,
  });
});

it.each([
  { lastRow: true, status: 'deleted' }, { lastRow: false, status: 'deleted' },
  { lastRow: true, status: 'archived' },
] as const)('reopens the saved inbox after $status (last row: $lastRow)', async ({ lastRow, status }) => {
  const { cacheHomeListSnapshot, getCachedHomeListSnapshot } = await import('@/session/mobileHomeListCache');
  const original = { ...task, id: 'cold-row', status: 'active', createdAt: '2026-11-01T00:00:00Z' } as RemoteSession;
  const sibling = { ...original, id: 'untouched' };
  setMobileAuthOwner('owner');
  const ownerScope = getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey);
  const secondOwnerScope = getHomeDeviceDirectoryScopeKey('global:second-owner');
  await cacheHomeListSnapshot('owner', lastRow ? [original] : [original, sibling], ownerScope);
  await cacheHomeListSnapshot('second-owner', [original], secondOwnerScope);
  expect((await getCachedHomeListSnapshot('owner', ownerScope))[0].sessions.map(row => row.id)).toContain(original.id);
  remoteSessionStore.upsertDeviceSession('old-shard', 'Computer', original);
  vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
  mocks.invoke.mockRejectedValue(new Error('[NOT_FOUND] Session 不存在'));
  mount();
  await act(async () => { await actions.patchSession(original, { status }); });
  remoteSessionStore.clear();
  for (const device of await getCachedHomeListSnapshot('owner', ownerScope)) {
    remoteSessionStore.hydrateDeviceSessionsIfEmpty(device.deviceId, device.deviceName, device.sessions);
  }
  expect(remoteSessionStore.getSessions().map(row => row.id)).toEqual(lastRow ? [] : [sibling.id]);
  expect((await getCachedHomeListSnapshot('second-owner', secondOwnerScope))[0].sessions[0].id).toBe(original.id);
});

it.each(['confirmed', 'missing', 'wrong host', 'hidden', 'unknown', 'timeout', 'revoked'] as const)('keeps one delete and shows the outcome (%s)', async outcome => {
  const original = { ...task, id: 'delete-fixture', title: 'Fixture', status: 'active' } as RemoteSession;
  remoteSessionStore.upsertDeviceSession('old-shard', 'Computer', original);
  vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
  mocks.invoke.mockImplementation(async (_host, channel) => {
    if (channel !== 'local-db:sessions:patch-meta') return;
    if (outcome === 'revoked') {
      markDeviceAccessRevoked('host');
      clearDeviceAccessRevoked('host');
    }
    if (outcome === 'unknown' || outcome === 'revoked') {
      throw new Error('[REMOTE_RESULT_UNKNOWN] Task deletion could not be confirmed');
    }
    if (outcome === 'timeout') throw new Error('[INVOKE_TIMEOUT] original response lost');
    if (outcome === 'missing' || outcome === 'wrong host') throw new Error('[NOT_FOUND] Session 不存在');
    if (outcome === 'hidden') throw new Error('[NOT_FOUND] Session does not exist');
    return { id: original.id, status: 'deleted' };
  });
  mount(outcome === 'wrong host' ? 'other-host' : undefined);
  await act(async () => { actions.showSessionOptions(original); });
  await act(async () => { actions.handleSessionSheetAction('delete'); });
  await act(async () => { actions.handleSessionSheetClosed(); });
  const confirm = vi.mocked(Alert.alert).mock.calls[0]?.[2]?.find(button => button.style === 'destructive');
  vi.mocked(Alert.alert).mockClear();
  const reseed = vi.spyOn(remoteSessionStore, 'requestReseed');
  try {
    await act(async () => { confirm?.onPress?.(); });
    if (outcome === 'unknown') expect(reseed).not.toHaveBeenCalled();
  } finally {
    reseed.mockRestore();
  }
  const writes = mocks.invoke.mock.calls.filter(call => call[1] === 'local-db:sessions:patch-meta');
  expect(writes).toHaveLength(1);
  if (outcome === 'unknown') {
    expect(Alert.alert).toHaveBeenCalledExactlyOnceWith('session.screen.deleteUnconfirmed');
  } else if (outcome === 'timeout' || outcome === 'wrong host' || outcome === 'hidden') {
    expect(Alert.alert).toHaveBeenCalledOnce();
    expect(remoteSessionStore.getSessions().map(s => s.id)).toContain(original.id);
  } else {
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(remoteSessionStore.getSessions().some(s => s.id === original.id)).toBe(false);
  }
});

describe('dual-pane session removal advance in useSessionListActions', () => {
  it('advances on archive, skips restore, and respects schedule confirmation cancel', async () => {
    const activeTask = { ...task, id: 'task-active', status: 'active' } as RemoteSession;
    const archivedTask = { ...task, id: 'task-archived', status: 'archived' } as RemoteSession;
    remoteSessionStore.upsertDeviceSession('old-shard', 'Computer', activeTask);
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    mocks.invoke.mockImplementation(async (_host, channel) => {
      if (channel === 'local-db:sessions:patch-meta') return { ...activeTask, status: 'archived' };
      return [];
    });
    const commit = vi.fn(() => true);
    const cancel = vi.fn();
    const prepare = vi.fn(() => ({ commit, cancel }));
    function Probe() {
      actions = useSessionListActions({ prepareSessionRemovalAdvance: prepare });
      return null;
    }
    act(() => root.render(createElement(Probe)));

    await act(async () => { actions.archiveSession(activeTask); });
    expect(prepare).toHaveBeenCalledWith(activeTask, { preferInboxPending: false, includeArchived: false });
    expect(commit).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();

    prepare.mockClear();
    commit.mockClear();
    cancel.mockClear();
    await act(async () => { actions.archiveSession(archivedTask); });
    expect(prepare).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();

    const scheduledTask = { ...task, id: 'task-sched', status: 'active', source: 'scheduler' } as RemoteSession;
    remoteSessionStore.upsertDeviceSession('old-shard', 'Computer', scheduledTask);
    mocks.invoke.mockImplementation(async (_host, channel) => {
      if (channel === 'maker:schedule:list') return [{ id: 's1', name: 'Nightly', status: 'active', targetSessionId: 'task-sched' }];
      if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
      return [];
    });
    vi.mocked(Alert.alert).mockImplementation((_title, _msg, buttons) => {
      buttons?.find((button) => button.style === 'cancel')?.onPress?.();
    });
    await act(async () => { actions.archiveSession(scheduledTask); });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(['online-archive', 'online-archive-failed', 'pinned-mark-read', 'automation-mark-read', 'mark-read-failed', 'offline-queue'] as const)(
    'inbox complete handles %s advance semantics',
    async (mode) => {
      const target = {
        ...task,
        id: `inbox-${mode}`,
        status: 'active',
        ...(mode === 'pinned-mark-read' ? { pinnedAt: '2026-12-01T00:00:00Z' } : {}),
      } as RemoteSession;
      remoteSessionStore.upsertDeviceSession('old-shard', 'Computer', target);
      vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
      mocks.invoke.mockImplementation(async (_host, channel) => {
        if (channel === 'notification:clear-session-attention' && mode === 'mark-read-failed') {
          throw new Error('permission denied');
        }
        if (channel === 'maker:schedule:list-sidebar-index-runs') return { runs: [] };
        if (channel === 'local-db:sessions:patch-meta') {
          if (mode === 'online-archive-failed') throw new Error('permission denied');
          return { ...target, status: 'archived' };
        }
        return [];
      });
      const commit = vi.fn(() => true);
      const cancel = vi.fn();
      const prepare = vi.fn(() => ({ commit, cancel }));
      function InboxProbe() {
        actions = useSessionListActions({
          inboxMode: true,
          userId: 'user-1',
          hasActiveAutomation: () => mode === 'automation-mark-read' || mode === 'mark-read-failed',
          isDeviceOffline: () => mode === 'offline-queue',
          prepareSessionRemovalAdvance: prepare,
        });
        return null;
      }
      act(() => root.render(createElement(InboxProbe)));
      await act(async () => { actions.sessionSwipeControls.onComplete?.(target); });
      expect(prepare).toHaveBeenCalledWith(target, { preferInboxPending: true });
      if (mode === 'mark-read-failed' || mode === 'online-archive-failed') {
        if (mode === 'online-archive-failed') {
          await vi.waitFor(() => expect(Alert.alert).toHaveBeenCalled());
          expect(remoteSessionStore.getSessions().find(session => session.id === target.id)?.status).toBe('active');
        }
        expect(commit).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      } else {
        await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
        expect(cancel).not.toHaveBeenCalled();
      }
    },
  );
});

describe('swipe action dispatch haptics', () => {
  it('plays read haptic immediately on onRequestWritten without double-playing, and stays silent on pre-send errors or superseding', async () => {
    remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'completed', attention: true, compactDetail: 'old' });
    let resolveRead!: () => void;
    let triggerWritten!: () => void;
    mocks.invoke.mockImplementation((
      _device: string,
      channel: string,
      _args: unknown[],
      options?: { preSend?: () => void; onRequestWritten?: () => void },
    ) => {
      if (channel !== 'notification:clear-session-attention') {
        return Promise.resolve(channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : []);
      }
      return new Promise<void>((resolve, reject) => {
        triggerWritten = () => {
          try {
            options?.preSend?.();
            options?.onRequestWritten?.();
          } catch (error) {
            reject(error);
          }
        };
        resolveRead = resolve;
      });
    });
    mount();
    await markRead();
    expect(mocks.playHaptic).not.toHaveBeenCalled();
    act(() => triggerWritten());
    expect(mocks.playHaptic.mock.calls).toEqual([['read']]);
    await act(async () => resolveRead());
    expect(mocks.playHaptic).toHaveBeenCalledTimes(1);

    mocks.playHaptic.mockClear();
    mocks.invoke.mockImplementationOnce(async () => { throw new Error('NOT_CONNECTED'); });
    await markRead();
    expect(mocks.playHaptic).not.toHaveBeenCalled();

    resetScheduleIndexThrottleForTesting();
    mocks.invoke.mockImplementation(async (
      _device: string,
      channel: string,
      _args: unknown[],
      options?: { onRequestWritten?: () => void },
    ) => {
      if (channel === 'maker:schedule:list') throw new Error('schedule unavailable');
      if (channel === 'notification:clear-session-attention') options?.onRequestWritten?.();
      return [];
    });
    await markRead({ ...task, source: 'scheduler' });
    expect(Alert.alert).toHaveBeenCalledWith('devices.list.alert.actionFailed', 'schedule unavailable');
    expect(mocks.playHaptic).not.toHaveBeenCalled();

    resetScheduleIndexThrottleForTesting();
    let flush!: () => void;
    mocks.invoke.mockImplementation((
      _device: string,
      channel: string,
      _args: unknown[],
      options?: { preSend?: () => void; onRequestWritten?: () => void },
    ) => {
      if (channel !== 'notification:clear-session-attention') {
        return Promise.resolve(channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : []);
      }
      return new Promise<void>((resolve, reject) => {
        flush = () => {
          try {
            options?.preSend?.();
            options?.onRequestWritten?.();
            resolve();
          } catch (error) {
            reject(error);
          }
        };
      });
    });
    await markRead();
    expect(mocks.playHaptic).not.toHaveBeenCalled();
    remoteSessionStore.applySessionActivity('host', { sessionId: 'task', phase: 'running' });
    await act(async () => flush());
    expect(mocks.playHaptic).not.toHaveBeenCalled();
  });

  it('plays commit haptic on swipe-archive onRequestWritten once, never on cancelled alert, pre-send failure, or sheet archive', async () => {
    const active = { ...task, id: 'archive-haptic', status: 'active' } as RemoteSession;
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', active);
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    let resolvePatch: ((value: RemoteSession) => void) | undefined;
    let triggerWritten: (() => void) | undefined;
    mocks.invoke.mockImplementation((
      _host,
      channel,
      _args,
      options?: { preSend?: () => void; onRequestWritten?: () => void },
    ) => {
      if (channel === 'local-db:sessions:patch-meta') {
        return new Promise<RemoteSession>((resolve) => {
          triggerWritten = () => {
            options?.preSend?.();
            options?.onRequestWritten?.();
          };
          resolvePatch = resolve;
        });
      }
      return Promise.resolve([]);
    });
    mount();
    await act(async () => { actions.sessionSwipeControls.onArchive(active); });
    await vi.waitFor(() => expect(triggerWritten).toBeDefined());
    expect(mocks.playHaptic).not.toHaveBeenCalled();
    act(() => triggerWritten!());
    expect(mocks.playHaptic.mock.calls).toEqual([['commit']]);
    await act(async () => { resolvePatch!({ ...active, status: 'archived' }); });
    expect(mocks.playHaptic).toHaveBeenCalledTimes(1);

    mocks.playHaptic.mockClear();
    const scheduled = { ...task, id: 'sched-archive', status: 'active' } as RemoteSession;
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', scheduled);
    mocks.invoke.mockImplementation(async (
      _host,
      channel,
      _args,
      options?: { onRequestWritten?: () => void },
    ) => {
      if (channel === 'maker:schedule:list') {
        return [{ id: 's1', name: 'Hourly', status: 'active', targetSessionId: 'sched-archive', cronExpr: '0 * * * *', manual: false }];
      }
      if (channel === 'local-db:sessions:patch-meta') {
        options?.onRequestWritten?.();
        return { ...scheduled, status: 'archived' };
      }
      return [];
    });
    await act(async () => { actions.sessionSwipeControls.onArchive(scheduled); });
    const cancelBtn = vi.mocked(Alert.alert).mock.calls.at(-1)?.[2]?.find((b) => b.style === 'cancel');
    await act(async () => { cancelBtn?.onPress?.(); });
    expect(mocks.playHaptic).not.toHaveBeenCalled();

    vi.useFakeTimers();
    try {
      await act(async () => { actions.sessionSwipeControls.onArchive(scheduled); });
      const confirmBtn = vi.mocked(Alert.alert).mock.calls.at(-1)?.[2]?.find((b) => b.style !== 'cancel');
      vi.advanceTimersByTime(10_000);
      await act(async () => { confirmBtn?.onPress?.(); });
      expect(mocks.playHaptic.mock.calls).toEqual([['commit']]);
    } finally {
      vi.useRealTimers();
    }

    mocks.playHaptic.mockClear();
    const sheetTask = { ...task, id: 'sheet-archive', status: 'active' } as RemoteSession;
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', sheetTask);
    mocks.invoke.mockImplementation(async (
      _host,
      channel,
      _args,
      options?: { onRequestWritten?: () => void },
    ) => {
      options?.onRequestWritten?.();
      return channel === 'local-db:sessions:patch-meta' ? { ...sheetTask, status: 'archived' } : [];
    });
    await act(async () => { actions.showSessionOptions(sheetTask); });
    await act(async () => { actions.handleSessionSheetAction('archive'); });
    await act(async () => { actions.handleSessionSheetClosed(); });
    expect(mocks.playHaptic).not.toHaveBeenCalled();

    mocks.invoke.mockImplementation(async (_host, channel) => {
      if (channel === 'local-db:sessions:patch-meta') throw new Error('NOT_CONNECTED');
      return [];
    });
    await act(async () => { actions.sessionSwipeControls.onArchive(active); });
    expect(mocks.playHaptic).not.toHaveBeenCalled();
  });

  it('plays selection haptic on pin dispatch success from swipe and sheet, never on failure', async () => {
    const active = { ...task, id: 'pin-haptic', status: 'active' } as RemoteSession;
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', active);
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    let resolvePatch: ((value: RemoteSession) => void) | undefined;
    let triggerWritten: (() => void) | undefined;
    mocks.invoke.mockImplementation((
      _host,
      channel,
      _args,
      options?: { preSend?: () => void; onRequestWritten?: () => void },
    ) => {
      if (channel === 'local-db:sessions:patch-meta') {
        return new Promise<RemoteSession>((resolve) => {
          triggerWritten = () => {
            options?.preSend?.();
            options?.onRequestWritten?.();
          };
          resolvePatch = resolve;
        });
      }
      return Promise.resolve([]);
    });
    mount();
    await act(async () => { actions.sessionSwipeControls.onTogglePin(active); });
    await vi.waitFor(() => expect(triggerWritten).toBeDefined());
    expect(mocks.playHaptic).not.toHaveBeenCalled();
    act(() => triggerWritten!());
    expect(mocks.playHaptic.mock.calls).toEqual([['selection']]);
    await act(async () => { resolvePatch!({ ...active, pinnedAt: '2026-12-20T00:00:00.000Z' }); });
    expect(mocks.playHaptic).toHaveBeenCalledTimes(1);

    mocks.playHaptic.mockClear();
    const failing = { ...task, id: 'pin-fail', status: 'active', pinnedAt: '2026-12-20T00:00:00.000Z' } as RemoteSession;
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', failing);
    mocks.invoke.mockImplementation(async (_host, channel) => {
      if (channel === 'local-db:sessions:patch-meta') throw new Error('CHANNEL_NOT_ALLOWED');
      return [];
    });
    await act(async () => { actions.sessionSwipeControls.onTogglePin(failing); });
    await vi.waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('devices.list.alert.actionFailed', 'CHANNEL_NOT_ALLOWED'));
    expect(mocks.playHaptic).not.toHaveBeenCalled();

    mocks.playHaptic.mockClear();
    mocks.invoke.mockImplementation(async (
      _host,
      channel,
      _args,
      options?: { onRequestWritten?: () => void },
    ) => {
      options?.onRequestWritten?.();
      return channel === 'local-db:sessions:patch-meta' ? { ...active, pinnedAt: '2026-12-20T00:00:00.000Z' } : [];
    });
    await act(async () => { actions.showSessionOptions(active); });
    await act(async () => { actions.handleSessionSheetAction('pin'); });
    await vi.waitFor(() => expect(mocks.playHaptic).toHaveBeenCalled());
    expect(mocks.playHaptic.mock.calls).toEqual([['selection']]);
  });

  it('plays commit haptic once on inbox swipe-complete dispatch across online, offline, pinned/automation, and failure paths', async () => {
    const onlineTask = { ...task, id: 'inbox-ok', status: 'active' } as RemoteSession;
    const pinnedTask = { ...task, id: 'inbox-pin', status: 'active', pinnedAt: '2026-12-01T00:00:00Z' } as RemoteSession;
    const failedTask = { ...task, id: 'inbox-err', status: 'active' } as RemoteSession;
    const offlineTask = { ...task, id: 'inbox-off', status: 'active' } as RemoteSession;
    for (const item of [onlineTask, pinnedTask, failedTask, offlineTask]) {
      remoteSessionStore.upsertDeviceSession('old-shard', 'Host', item);
    }
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    let deviceOffline = false;
    function InboxHapticProbe() {
      actions = useSessionListActions({
        inboxMode: true,
        userId: 'user-1',
        isDeviceOffline: () => deviceOffline,
      });
      return null;
    }
    act(() => root.render(createElement(InboxHapticProbe)));

    let resolvePatch!: (value: RemoteSession) => void;
    let triggerPatchWritten!: () => void;
    let resolvePinnedRead!: () => void;
    let triggerPinnedWritten!: () => void;
    mocks.invoke.mockImplementation((
      _host,
      channel,
      args,
      options?: { preSend?: () => void; onRequestWritten?: () => void },
    ) => {
      if (channel === 'local-db:sessions:patch-meta') {
        if (args[0] === 'inbox-err') return Promise.reject(new Error('WRITE_FAILED'));
        return new Promise<RemoteSession>((resolve) => {
          triggerPatchWritten = () => {
            options?.preSend?.();
            options?.onRequestWritten?.();
          };
          resolvePatch = resolve;
        });
      }
      if (channel === 'notification:clear-session-attention') {
        return new Promise<void>((resolve) => {
          triggerPinnedWritten = () => {
            options?.preSend?.();
            options?.onRequestWritten?.();
          };
          resolvePinnedRead = resolve;
        });
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') return Promise.resolve({ runs: [] });
      return Promise.resolve([]);
    });
    await act(async () => { actions.sessionSwipeControls.onComplete?.(onlineTask); });
    await vi.waitFor(() => expect(triggerPatchWritten).toBeDefined());
    expect(mocks.playHaptic).not.toHaveBeenCalled();
    act(() => triggerPatchWritten());
    expect(mocks.playHaptic.mock.calls).toEqual([['commit']]);
    await act(async () => { resolvePatch({ ...onlineTask, status: 'archived' }); });
    expect(mocks.playHaptic).toHaveBeenCalledTimes(1);

    mocks.playHaptic.mockClear();
    await act(async () => { actions.sessionSwipeControls.onComplete?.(pinnedTask); });
    await vi.waitFor(() => expect(triggerPinnedWritten).toBeDefined());
    act(() => triggerPinnedWritten());
    expect(mocks.playHaptic.mock.calls).toEqual([['commit']]);
    await act(async () => resolvePinnedRead());
    expect(mocks.playHaptic).toHaveBeenCalledTimes(1);

    mocks.playHaptic.mockClear();
    await act(async () => { actions.sessionSwipeControls.onComplete?.(failedTask); });
    expect(mocks.playHaptic).not.toHaveBeenCalled();

    deviceOffline = true;
    await act(async () => { actions.sessionSwipeControls.onComplete?.(offlineTask); });
    expect(mocks.playHaptic.mock.calls).toEqual([['commit']]);

    mocks.playHaptic.mockClear();
    await act(async () => {
      actions.sessionSwipeControls.onArchive({ ...offlineTask, status: 'archived' });
    });
    expect(mocks.playHaptic.mock.calls).toEqual([['commit']]);
  });

  it.each(['archive', 'pinned'] as const)('keeps inbox clear silent after a late %s Done receipt', async (mode) => {
    vi.useFakeTimers();
    try {
      const activeTask = {
        ...task, id: 'inbox-late', status: 'active' as const,
        ...(mode === 'pinned' ? { pinnedAt: '2026-12-01T00:00:00Z' } : {}),
      };
      remoteSessionStore.upsertDeviceSession('old-shard', 'Host', activeTask);
      vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
      const archiveChannel = 'local-db:sessions:patch-meta';
      const writeChannel = mode === 'archive' ? archiveChannel : 'notification:clear-session-attention';
      let write!: () => void;
      let finish!: () => void;
      mocks.invoke.mockImplementation((_host, channel, _args, options?: { preSend?: () => void; onRequestWritten?: () => void }) => {
        if (channel === 'maker:schedule:list-sidebar-index-runs') return Promise.resolve({ runs: [] });
        if (channel !== writeChannel) return Promise.resolve([]);
        return new Promise((resolve) => {
          write = () => { options?.preSend?.(); options?.onRequestWritten?.(); };
          finish = () => resolve(mode === 'archive' ? { ...activeTask, status: 'archived' } : undefined);
        });
      });
      mount();
      await act(async () => { actions.sessionSwipeControls.onComplete?.(activeTask); });

      vi.advanceTimersByTime(5_000);
      act(() => write());
      vi.advanceTimersByTime(1_000);
      await act(async () => { finish(); });
      expect(mocks.playHaptic).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('suppresses phantom swipe haptics when dispatch occurs after unmount or past the freshness window', async () => {
    vi.useFakeTimers();
    try {
      const staleTask = { ...task, id: 'stale-read', status: 'active' } as RemoteSession;
      let finishRead!: () => void;
      let triggerWritten!: () => void;
      mocks.invoke.mockImplementation((
        _host,
        channel,
        _args,
        options?: { onRequestWritten?: () => void },
      ) => {
        if (channel === 'notification:clear-session-attention') {
          return new Promise<void>((resolve) => {
            triggerWritten = () => options?.onRequestWritten?.();
            finishRead = resolve;
          });
        }
        if (channel === 'maker:schedule:list-sidebar-index-runs') return Promise.resolve({ runs: [] });
        return Promise.resolve([]);
      });
      mount();
      await markRead(staleTask);
      vi.advanceTimersByTime(5_000);
      act(() => triggerWritten());
      await act(async () => { finishRead(); });
      expect(mocks.playHaptic).not.toHaveBeenCalled();

      await markRead(staleTask);
      act(() => root.unmount());
      act(() => triggerWritten());
      await act(async () => { finishRead(); });
      expect(mocks.playHaptic).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('delete confirmation for a collaboration lead', () => {
  const row = { id: 'lead-delete', deviceLinkDeviceId: 'lead-shard', title: 'Lead', status: 'active' as const, deviceLinkDeviceName: 'Mac' } as RemoteSession;
  const plain = 'devices.list.alert.deleteMessage';
  const hinted = `${plain}\n\nsession.menu.deleteCollabHint`;
  const seed = (orcaRole?: string | null) => remoteSessionStore.setDeviceSessions('lead-shard', 'Mac', [{ ...row, orcaRole }]);
  function ask(source: RemoteSession, between?: () => void) {
    act(() => actions.showSessionOptions(source));
    act(() => actions.handleSessionSheetAction('delete'));
    between?.();
    act(() => actions.handleSessionSheetClosed());
    return vi.mocked(Alert.alert).mock.lastCall!;
  }

  it('is backed by a store row', () => {
    seed('lead');
    expect(remoteSessionStore.getSessions().map(item => item.id)).toContain(row.id);
  });

  it.each([['lead', hinted], ['worker', plain], [null, plain], [undefined, plain]] as const)(
    'mentions collaboration only for an explicit lead (%s)', (orcaRole, message) => {
      seed(orcaRole);
      mount();
      const [title, body, buttons] = ask({ ...row, orcaRole });
      expect([title, body]).toEqual(['devices.list.alert.deleteTitle', message]);
      expect(buttons!.map(button => [button.style, button.text])).toEqual([
        ['cancel', 'devices.common.cancel'], ['destructive', 'devices.common.delete'],
      ]);
      expect(mocks.invoke).not.toHaveBeenCalled();
    });

  it.each([[null, 'lead', hinted], ['lead', null, plain]] as const)(
    'follows the role when it changes from %s to %s while the options are open', (before, after, message) => {
      seed(before);
      mount();
      const [, body] = ask({ ...row, orcaRole: before }, () => act(() => {
        remoteSessionStore.applySessionPatch('lead-shard', row.id, { orcaRole: after });
      }));
      expect(body).toBe(message);
    });

  it('keeps the captured role when the row has left the store', () => {
    mount();
    expect(ask({ ...row, orcaRole: 'lead' })[1]).toBe(hinted);
  });

  it.each([[null, 'lead', plain], ['lead', null, hinted]] as const)(
    'ignores a newer peer row sharing the same session id (%s vs %s)', (targetRole, peerRole, message) => {
      const targetRow = { ...row, orcaRole: targetRole, updatedAt: '2026-12-20T00:00:00.000Z' };
      const peerRow = {
        ...row,
        deviceLinkDeviceId: 'peer-shard',
        deviceLinkDeviceName: 'Mini',
        orcaRole: peerRole,
        updatedAt: '2026-12-21T00:00:00.000Z',
      };
      remoteSessionStore.setDeviceSessions('lead-shard', 'Mac', [targetRow]);
      remoteSessionStore.setDeviceSessions('peer-shard', 'Mini', [peerRow]);
      expect(remoteSessionStore.getSessions().find(item => item.id === row.id)?.deviceLinkDeviceId).toBe('peer-shard');
      mount();
      const [, body] = ask(targetRow, () => act(() => {
        remoteSessionStore.setDeviceSessions('peer-shard', 'Mini', [{
          ...peerRow,
          orcaRole: peerRole,
          updatedAt: '2026-12-22T00:00:00.000Z',
        }]);
      }));
      expect(body).toBe(message);
    });

  it('keeps the captured role when the target row leaves while a peer row remains', () => {
    const targetRow = { ...row, orcaRole: null, updatedAt: '2026-12-20T00:00:00.000Z' };
    const peerRow = {
      ...row,
      deviceLinkDeviceId: 'peer-shard',
      deviceLinkDeviceName: 'Mini',
      orcaRole: 'lead',
      updatedAt: '2026-12-21T00:00:00.000Z',
    };
    remoteSessionStore.setDeviceSessions('lead-shard', 'Mac', [targetRow]);
    remoteSessionStore.setDeviceSessions('peer-shard', 'Mini', [peerRow]);
    mount();
    const [, body] = ask(targetRow, () => act(() => {
      remoteSessionStore.setDeviceSessions('lead-shard', 'Mac', []);
    }));
    expect(body).toBe(plain);
  });

  it('uses preferredRpcDeviceId when resolving the live row for the write target', () => {
    remoteSessionStore.setDeviceSessions('preferred-shard', 'Preferred', [{
      ...row,
      deviceLinkDeviceId: 'preferred-shard',
      deviceLinkDeviceName: 'Preferred',
      orcaRole: null,
      updatedAt: '2026-12-20T00:00:00.000Z',
    }]);
    remoteSessionStore.setDeviceSessions('peer-shard', 'Mini', [{
      ...row,
      deviceLinkDeviceId: 'peer-shard',
      deviceLinkDeviceName: 'Mini',
      orcaRole: 'lead',
      updatedAt: '2026-12-21T00:00:00.000Z',
    }]);
    mount('preferred-shard');
    const [, body] = ask({
      ...row,
      deviceLinkDeviceId: 'peer-shard',
      canonicalDeviceId: 'peer-shard',
      orcaRole: 'lead',
    });
    expect(body).toBe(plain);
  });

  it('resolves a retired shard alias mapped to the canonical write target', () => {
    remoteSessionStore.setDeviceDirectory([{ deviceId: 'canonical-mac', name: 'Studio', online: true }], true);
    remoteSessionStore.setDeviceSessions('retired-mac', 'Studio', [{
      ...row,
      deviceLinkDeviceId: 'retired-mac',
      deviceLinkDeviceName: 'Studio',
      orcaRole: 'lead',
      updatedAt: '2026-12-20T00:00:00.000Z',
    }]);
    remoteSessionStore.setDeviceSessions('peer-shard', 'Mini', [{
      ...row,
      deviceLinkDeviceId: 'peer-shard',
      deviceLinkDeviceName: 'Mini',
      orcaRole: null,
      updatedAt: '2026-12-21T00:00:00.000Z',
    }]);
    mount();
    const [, body] = ask({
      ...row,
      deviceLinkDeviceId: 'retired-mac',
      canonicalDeviceId: 'canonical-mac',
      orcaRole: null,
    });
    expect(body).toBe(hinted);
  });
});

describe('inbox Done in-place removal (no bounce-back)', () => {
  it('hides pinned and active-automation inbox rows optimistically in place without closing back, clears local attention on settle, and rolls back cleanly on error', async () => {
    const pinnedTask = {
      ...task,
      id: 'pinned-done',
      status: 'active',
      pinnedAt: '2026-12-01T00:00:00Z',
    } as RemoteSession;
    const onMarkedRead = vi.fn();
    const closeRow = vi.fn();
    let resolveRead: (() => void) | undefined;
    let rejectRead: ((err: Error) => void) | undefined;
    mocks.invoke.mockImplementation((_host, channel) => {
      if (channel === 'notification:clear-session-attention') {
        return new Promise<void>((resolve, reject) => {
          resolveRead = resolve;
          rejectRead = reject;
        });
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') return Promise.resolve({ runs: [] });
      return Promise.resolve([]);
    });

    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', pinnedTask);
    remoteSessionStore.applySessionActivity('old-shard', {
      sessionId: 'pinned-done',
      phase: 'completed',
      attention: true,
    });
    expect(remoteSessionStore.getSessionLiveActivity('pinned-done')?.attention).toBe(true);

    function Probe() {
      actions = useSessionListActions({
        inboxMode: true,
        onMarkedRead,
      });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    actions.swipeRegistry.onRowOpen('row:pinned-done', closeRow, 'pinned-done');

    act(() => {
      actions.sessionSwipeControls.onComplete?.(pinnedTask);
    });

    expect(closeRow).not.toHaveBeenCalled();
    expect(remoteSessionStore.getInboxCompletePreviewIds().has('pinned-done')).toBe(true);

    await vi.waitFor(() => expect(resolveRead).toBeDefined());
    await act(async () => {
      resolveRead?.();
    });
    expect(closeRow).not.toHaveBeenCalled();
    expect(remoteSessionStore.getInboxCompletePreviewIds().has('pinned-done')).toBe(false);
    expect(remoteSessionStore.getSessionLiveActivity('pinned-done')).toBeNull();
    expect(onMarkedRead).not.toHaveBeenCalled();

    resolveRead = undefined;
    rejectRead = undefined;
    remoteSessionStore.applySessionActivity('old-shard', {
      sessionId: 'pinned-done',
      phase: 'completed',
      attention: true,
    });
    expect(remoteSessionStore.getSessionLiveActivity('pinned-done')?.attention).toBe(true);
    actions.swipeRegistry.onRowOpen('row:pinned-done', closeRow, 'pinned-done');
    act(() => {
      actions.sessionSwipeControls.onComplete?.(pinnedTask);
    });
    expect(closeRow).not.toHaveBeenCalled();
    expect(remoteSessionStore.getInboxCompletePreviewIds().has('pinned-done')).toBe(true);

    await vi.waitFor(() => expect(rejectRead).toBeDefined());
    await act(async () => {
      rejectRead?.(new Error('network boom'));
    });
    expect(remoteSessionStore.getInboxCompletePreviewIds().has('pinned-done')).toBe(false);
    expect(closeRow).toHaveBeenCalledOnce();
    expect(remoteSessionStore.getSessionLiveActivity('pinned-done')?.attention).toBe(true);
  });

  it('keeps Orca lead rows hidden in place while checking active schedules before archiving', async () => {
    const leadTask = {
      ...task,
      id: 'lead-done',
      status: 'active',
      orcaRole: 'lead',
    } as RemoteSession;
    const closeRow = vi.fn();
    let resolveSchedules: ((list: unknown[]) => void) | undefined;
    mocks.invoke.mockImplementation((_host, channel) => {
      if (channel === 'maker:schedule:list') {
        return new Promise<unknown[]>((resolve) => {
          resolveSchedules = resolve;
        });
      }
      if (channel === 'local-db:sessions:patch-meta') {
        return Promise.resolve({ ...leadTask, status: 'archived' });
      }
      return Promise.resolve([]);
    });

    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', leadTask);
    function Probe() {
      actions = useSessionListActions({ inboxMode: true });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    actions.swipeRegistry.onRowOpen('row:lead-done', closeRow, 'lead-done');

    act(() => {
      actions.sessionSwipeControls.onComplete?.(leadTask);
    });

    expect(closeRow).not.toHaveBeenCalled();
    expect(remoteSessionStore.getInboxCompletePreviewIds().has('lead-done')).toBe(true);

    await vi.waitFor(() => {
      expect(resolveSchedules).toBeDefined();
    });
    await act(async () => {
      resolveSchedules?.([]);
    });
    await vi.waitFor(() => {
      expect(remoteSessionStore.getSessions().some((s) => s.id === 'lead-done')).toBe(false);
    });
    expect(closeRow).not.toHaveBeenCalled();
    expect(remoteSessionStore.getInboxCompletePreviewIds().has('lead-done')).toBe(false);
  });

  it.each([true, false])('only reports confirmed reads when the relay echo clears liveActivity (run succeeds: %s)', async (runSucceeds) => {
    const autoTask = {
      ...task,
      id: 'auto-echo-done',
      status: 'active',
      source: 'scheduler',
    } as RemoteSession;
    const onMarkedRead = vi.fn();
    const closeRow = vi.fn();
    let resolveRead: (() => void) | undefined;
    mocks.invoke.mockImplementation((_host, channel, args) => {
      if (channel === 'notification:clear-session-attention') {
        return new Promise<void>((resolve) => {
          resolveRead = resolve;
        });
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') return Promise.resolve({ runs: [
        { runId: 'report', scheduleId: 'daily', scheduleName: 'Daily', sessionId: autoTask.id, status: 'success', firedAt: 1 },
        { runId: 'failed-report', scheduleId: 'daily', scheduleName: 'Daily', sessionId: autoTask.id, status: 'failed', firedAt: 2 },
      ] });
      if (channel === 'maker:schedule:mark-run-read' && (!runSucceeds || args[0] === 'failed-report')) {
        return Promise.reject(new Error('read denied'));
      }
      return Promise.resolve([]);
    });

    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', autoTask);
    remoteSessionStore.applySessionActivity('old-shard', {
      sessionId: 'auto-echo-done',
      phase: 'completed',
      attention: true,
    });

    function Probe() {
      actions = useSessionListActions({
        inboxMode: true,
        hasActiveAutomation: () => true,
        onMarkedRead,
      });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    actions.swipeRegistry.onRowOpen('row:auto-echo-done', closeRow, 'auto-echo-done');

    act(() => {
      actions.sessionSwipeControls.onComplete?.(autoTask);
    });
    await vi.waitFor(() => expect(resolveRead).toBeDefined());

    act(() => {
      remoteSessionStore.applySessionActivity('old-shard', {
        sessionId: 'auto-echo-done',
        phase: 'completed',
        attention: false,
      });
    });
    expect(remoteSessionStore.getSessionLiveActivity('auto-echo-done')).toBeNull();

    await act(async () => {
      resolveRead?.();
    });
    expect(mocks.invoke).toHaveBeenCalledWith('host', 'maker:schedule:mark-run-read', ['failed-report'], expect.anything());
    if (runSucceeds) expect(onMarkedRead).toHaveBeenCalledExactlyOnceWith('auto-echo-done', ['report']);
    else expect(onMarkedRead).not.toHaveBeenCalled();
    expect(closeRow).not.toHaveBeenCalled();
    expect(remoteSessionStore.getInboxCompletePreviewIds().has('auto-echo-done')).toBe(false);
  });

  it('closes snoozed pinned rows on Done and avoids closing needs-interaction Orca leads that archive', async () => {
    const snoozedPinned = {
      ...task,
      id: 'snoozed-pinned',
      status: 'active',
      pinnedAt: '2026-12-01T00:00:00Z',
      snoozedUntil: '2099-01-01T00:00:00.000Z',
    } as RemoteSession;
    const waitingLead = {
      ...task,
      id: 'waiting-lead',
      status: 'active',
      orcaRole: 'lead',
    } as RemoteSession;
    const closeSnoozed = vi.fn();
    const closeLead = vi.fn();

    mocks.invoke.mockImplementation((_host, channel, args) => {
      if (channel === 'maker:schedule:list') return Promise.resolve([]);
      if (channel === 'local-db:sessions:patch-meta') {
        const [sessionId] = args as [string];
        return Promise.resolve({ id: sessionId, status: 'archived' });
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') return Promise.resolve({ runs: [] });
      return Promise.resolve(undefined);
    });

    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', snoozedPinned);
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', waitingLead);
    remoteSessionStore.applySessionActivity('old-shard', {
      sessionId: 'waiting-lead',
      phase: 'needs-interaction',
      attention: true,
    });

    function Probe() {
      actions = useSessionListActions({ inboxMode: true });
      return null;
    }
    act(() => root.render(createElement(Probe)));

    actions.swipeRegistry.onRowOpen('row:snoozed-pinned', closeSnoozed, 'snoozed-pinned');
    act(() => {
      actions.sessionSwipeControls.onComplete?.(snoozedPinned);
    });
    expect(remoteSessionStore.getInboxCompletePreviewIds().has('snoozed-pinned')).toBe(false);
    await vi.waitFor(() => expect(closeSnoozed).toHaveBeenCalledOnce());

    actions.swipeRegistry.onRowOpen('row:waiting-lead', closeLead, 'waiting-lead');
    act(() => {
      actions.sessionSwipeControls.onComplete?.(waitingLead);
    });
    await vi.waitFor(() => {
      expect(remoteSessionStore.getSessions().some((s) => s.id === 'waiting-lead')).toBe(false);
    });
    expect(closeLead).not.toHaveBeenCalled();
  });

  it('closes the held row when archive confirmation is cancelled (non-throwing false return)', async () => {
    const confirmTask = {
      ...task,
      id: 'confirm-cancel',
      status: 'active',
      source: 'scheduler',
    } as RemoteSession;
    const closeRow = vi.fn();
    mocks.invoke.mockImplementation((_host, channel) => {
      if (channel === 'maker:schedule:list') {
        return Promise.resolve([{ id: 'sch-1', name: 'Daily', status: 'active', targetSessionId: 'confirm-cancel' }]);
      }
      if (channel === 'maker:schedule:list-sidebar-index-runs') return Promise.resolve({ runs: [] });
      return Promise.resolve([]);
    });
    vi.mocked(Alert.alert).mockImplementation((_title, _msg, buttons) => {
      const cancel = buttons?.find((b) => b.style === 'cancel');
      cancel?.onPress?.();
    });

    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', confirmTask);
    function Probe() {
      actions = useSessionListActions({ inboxMode: false });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    actions.swipeRegistry.onRowOpen('row:confirm-cancel', closeRow, 'confirm-cancel');

    act(() => {
      actions.sessionSwipeControls.onArchive(confirmTask);
    });

    await vi.waitFor(() => expect(closeRow).toHaveBeenCalledOnce());
    expect(remoteSessionStore.getSessions().some((s) => s.id === 'confirm-cancel')).toBe(true);
  });

  it('does not close a newer swipe while a restore request settles', async () => {
    const archived = { ...task, status: 'archived' } as RemoteSession;
    const closeRestoring = vi.fn();
    const closeOther = vi.fn();
    const reply = Promise.withResolvers<RemoteSession>();
    mocks.invoke.mockImplementation(async (_host, channel) => (
      channel === 'local-db:sessions:patch-meta' ? reply.promise : []
    ));
    remoteSessionStore.upsertDeviceSession('old-shard', 'Host', archived);
    mount();
    actions.swipeRegistry.onRowOpen('restoring', closeRestoring, archived.id);
    await act(async () => actions.sessionSwipeControls.onArchive(archived));
    expect(mocks.invoke).toHaveBeenCalledWith('host', 'local-db:sessions:patch-meta', expect.anything(), expect.anything());
    actions.swipeRegistry.onRowClose('restoring');
    actions.swipeRegistry.onRowOpen('other', closeOther, 'another-session');
    await act(async () => reply.resolve({ ...archived, status: 'active' }));
    expect(closeOther).not.toHaveBeenCalled();
    expect(actions.swipeRegistry.closeOpenRow()).toBe(true);
  });

  it('captures unread completionToken for online mark-read and offline replay and clears newer manual unread after seeing it', async () => {
    const target = { ...task, id: 'tok-task', deviceLinkDeviceId: 'host' } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [target]);
    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'tok-task',
      phase: 'completed',
      attention: true,
      compactDetail: 'Turn 1',
      completionToken: 'turn-1',
    });

    const delayed = Promise.withResolvers<void>();
    const sentArgs: unknown[][] = [];
    mocks.invoke.mockImplementation((_device: string, channel: string, args: unknown[]) => {
      if (channel === 'notification:clear-session-attention') {
        sentArgs.push([...args]);
        return delayed.promise;
      }
      return Promise.resolve([]);
    });

    function OnlineProbe() {
      actions = useSessionListActions({ isDeviceOffline: () => false });
      return null;
    }
    act(() => root.render(createElement(OnlineProbe)));

    const firstMark = markRead(target);
    await vi.waitFor(() => expect(sentArgs).toHaveLength(1));
    expect(sentArgs[0]).toEqual(['tok-task', 'explicit', 'turn-1']);
    delayed.resolve();
    await firstMark;

    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'tok-task',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: 'manual:tok-2',
      completionNotification: 'silent',
    });
    function OfflineProbe() {
      actions = useSessionListActions({ isDeviceOffline: () => true });
      return null;
    }
    act(() => root.render(createElement(OfflineProbe)));
    await markRead(target);

    mocks.invoke.mockReset();
    const replayedArgs: unknown[][] = [];
    mocks.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'notification:clear-session-attention') {
        replayedArgs.push([...args]);
      }
      return undefined;
    });
    await replayMobilePendingRemoteReadsForDevice({
      deviceId: 'host',
      invoke: mocks.invoke as RemoteInvoke,
      isStillCurrent: () => true,
    });
    expect(replayedArgs).toEqual([['tok-task', 'explicit', 'manual:tok-2']]);
  });

  it('captures the target device completionToken when queuing an offline inbox complete', async () => {
    const pinned = {
      ...task,
      id: 'offline-complete-tok',
      deviceLinkDeviceId: 'host',
      pinnedAt: '2026-12-01T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [pinned]);
    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'offline-complete-tok',
      phase: 'completed',
      attention: true,
      compactDetail: 'Turn 1',
      completionToken: 'turn-before-offline',
    });

    function OfflineCompleteProbe() {
      actions = useSessionListActions({ inboxMode: true, isDeviceOffline: () => true });
      return null;
    }
    act(() => root.render(createElement(OfflineCompleteProbe)));

    act(() => {
      actions.sessionSwipeControls.onComplete?.(pinned);
    });
    await vi.waitFor(() => {
      expect(getMobileOfflineInboxIntent('host', 'offline-complete-tok')?.expectedCompletionToken).toBe(
        'turn-before-offline',
      );
    });
  });

  it('marks an eligible read session unread via notification:mark-session-unread and stores its completionToken', async () => {
    mount('host');
    const readSession = {
      ...task,
      id: 'manual-unread-1',
      deviceLinkDeviceId: 'host',
      canonicalDeviceId: 'host',
      status: 'active',
      title: 'Finished review',
      userSendAt: '2026-12-10T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [readSession]);

    mocks.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
      if (channel === 'notification:mark-session-unread') {
        expect(args).toEqual(['manual-unread-1']);
        return { marked: true, completionToken: 'manual:tok-99' };
      }
      return undefined;
    });

    act(() => {
      actions.showSessionOptions(readSession);
    });
    expect(actions.allowMenuMarkUnread).toBe(true);

    act(() => {
      actions.handleSessionSheetAction('markUnread');
    });

    await vi.waitFor(() => {
      expect(remoteSessionStore.getSessionLiveActivity('manual-unread-1')).toMatchObject({
        sessionId: 'manual-unread-1',
        phase: 'completed',
        attention: true,
        completionToken: 'manual:tok-99',
      });
    });

    act(() => {
      actions.showSessionOptions(readSession);
    });
    expect(actions.allowMenuMarkUnread).toBe(false);
  });

  it('hides mark-as-unread when a session is running, offline, archived, empty draft, or guest-shared', async () => {
    mount('host');
    const baseSession = {
      ...task,
      id: 'elig-session',
      deviceLinkDeviceId: 'host',
      canonicalDeviceId: 'host',
      status: 'active',
      title: 'Done task',
      userSendAt: '2026-12-10T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [baseSession]);

    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'elig-session',
      phase: 'running',
      compactDetail: 'Working',
      attention: false,
    });
    act(() => {
      actions.showSessionOptions(baseSession);
    });
    expect(actions.allowMenuMarkUnread).toBe(false);

    act(() => {
      actions.showSessionOptions({ ...baseSession, id: 'elig-archived', status: 'archived' });
    });
    expect(actions.allowMenuMarkUnread).toBe(false);

    act(() => {
      actions.showSessionOptions({
        ...baseSession,
        id: 'elig-draft',
        title: 'New Maker',
        userSendAt: null,
        lastTurnEndedAt: null,
        _count: { messages: 0 },
      });
    });
    expect(actions.allowMenuMarkUnread).toBe(false);

    act(() => {
      const guestPeer = sharedTaskHostPeer('task-1', 'host');
      actions.showSessionOptions({
        ...baseSession,
        id: 'elig-guest',
        deviceLinkDeviceId: guestPeer,
        canonicalDeviceId: guestPeer,
      });
    });
    expect(actions.allowMenuMarkUnread).toBe(false);
  });

  it('alerts with markUnreadUnsupported when an older host rejects notification:mark-session-unread', async () => {
    mount('host');
    const oldHostSession = {
      ...task,
      id: 'old-host-unread',
      deviceLinkDeviceId: 'host',
      canonicalDeviceId: 'host',
      status: 'active',
      title: 'Old host task',
      userSendAt: '2026-12-10T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [oldHostSession]);
    mocks.invoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] notification:mark-session-unread'));

    const ok = await actions.markSessionUnread(oldHostSession);
    expect(ok).toBe(false);
    expect(remoteSessionStore.getSessionLiveActivity('old-host-unread')).toBeNull();
    expect(Alert.alert).toHaveBeenCalledWith(
      'devices.list.alert.actionFailed',
      'session.menu.markUnreadUnsupported',
    );
  });

  it('holds manual unread while the task is currently viewed and releases the hold on leave or RPC failure', async () => {
    mount('host');
    const viewedSession = {
      ...task,
      id: 'unread-viewed',
      deviceLinkDeviceId: 'host',
      canonicalDeviceId: 'host',
      status: 'active',
      title: 'Currently open task',
      userSendAt: '2026-12-10T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [viewedSession]);
    const unregisterViewed = remoteSessionStore.registerViewedSession('unread-viewed', 'host');

    let resolveRpc!: (value: { marked: boolean; completionToken?: string }) => void;
    mocks.invoke.mockImplementationOnce(
      () => new Promise<{ marked: boolean; completionToken?: string }>((resolve) => { resolveRpc = resolve; }),
    );
    const pendingMark = actions.markSessionUnread(viewedSession);
    expect(remoteSessionStore.isManualUnreadHeld('unread-viewed', 'host')).toBe(true);

    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'unread-viewed',
      phase: 'completed',
      attention: true,
      completionToken: 'viewed-tok-1',
    });
    resolveRpc({ marked: true, completionToken: 'viewed-tok-1' });
    await expect(pendingMark).resolves.toBe(true);
    expect(remoteSessionStore.isManualUnreadHeld('unread-viewed', 'host')).toBe(true);
    expect(remoteSessionStore.getSessionLiveActivity('unread-viewed', 'host')?.completionToken).toBe('viewed-tok-1');

    unregisterViewed();
    expect(remoteSessionStore.isManualUnreadHeld('unread-viewed', 'host')).toBe(false);
    expect(remoteSessionStore.getSessionLiveActivity('unread-viewed', 'host')?.attention).toBe(true);

    const unregisterAgain = remoteSessionStore.registerViewedSession('unread-viewed', 'host');
    mocks.invoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] notification:mark-session-unread'));
    await expect(actions.markSessionUnread(viewedSession)).resolves.toBe(false);
    expect(remoteSessionStore.isManualUnreadHeld('unread-viewed', 'host')).toBe(false);
    unregisterAgain();
  });

  it('rejects manual unread results from a displaced device source after recomputeSessions switches hosts', async () => {
    mount('old-host');
    const oldCopy = {
      ...task,
      id: 'displaced-unread',
      deviceLinkDeviceId: 'old-host',
      canonicalDeviceId: 'old-host',
      status: 'active',
      title: 'Migrated task',
      updatedAt: '2026-12-10T00:00:00.000Z',
      userSendAt: '2026-12-10T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('old-host', 'Old Host', [oldCopy]);

    let resolveRpc!: (value: { marked: boolean; completionToken?: string }) => void;
    mocks.invoke.mockImplementationOnce(
      () => new Promise<{ marked: boolean; completionToken?: string }>((resolve) => { resolveRpc = resolve; }),
    );
    const pendingMark = actions.markSessionUnread(oldCopy);

    const newCopy = {
      ...oldCopy,
      deviceLinkDeviceId: 'new-host',
      canonicalDeviceId: 'new-host',
      updatedAt: '2026-12-15T00:00:00.000Z',
      userSendAt: '2026-12-15T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('new-host', 'New Host', [newCopy]);

    resolveRpc({ marked: true, completionToken: 'old-host-tok' });
    await expect(pendingMark).resolves.toBe(false);
    expect(remoteSessionStore.getSessionLiveActivity('displaced-unread', 'new-host')).toBeNull();
    expect(remoteSessionStore.getSessionLiveActivity('displaced-unread')).toBeNull();
  });

  it('preserves bound manual-unread hold across offline sweep and releases it when reconnect snapshots replace the token', async () => {
    mount('host');
    const reconnectedSession = {
      ...task,
      id: 'unread-reconnect',
      deviceLinkDeviceId: 'host',
      canonicalDeviceId: 'host',
      status: 'active',
      title: 'Viewed during reconnect',
      userSendAt: '2026-12-10T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [reconnectedSession]);
    const unregisterViewed = remoteSessionStore.registerViewedSession('unread-reconnect', 'host');

    mocks.invoke.mockResolvedValueOnce({ marked: true, completionToken: 'manual-tok-1' });
    await expect(actions.markSessionUnread(reconnectedSession)).resolves.toBe(true);
    expect(remoteSessionStore.isManualUnreadHeld('unread-reconnect', 'host')).toBe(true);

    remoteSessionStore.markDeviceOffline('host');
    expect(remoteSessionStore.getSessionLiveActivity('unread-reconnect', 'host')).toBeNull();

    remoteSessionStore.setActiveSessionSnapshots('host', [{
      sessionId: 'unread-reconnect',
      isTurnRunning: false,
      activityPhase: 'completed',
      activityAttention: true,
      activityCompletionToken: 'manual-tok-1',
    }]);
    expect(remoteSessionStore.isManualUnreadHeld('unread-reconnect', 'host')).toBe(true);

    remoteSessionStore.setActiveSessionSnapshots('host', [{
      sessionId: 'unread-reconnect',
      isTurnRunning: false,
      activityPhase: 'completed',
      activityAttention: true,
      activityCompletionToken: 'new-turn-tok-2',
    }]);
    expect(remoteSessionStore.getSessionLiveActivity('unread-reconnect', 'host')?.completionToken).toBe('new-turn-tok-2');
    expect(remoteSessionStore.isManualUnreadHeld('unread-reconnect', 'host')).toBe(false);

    remoteSessionStore.setActiveSessionSnapshots('host', [{
      sessionId: 'unread-reconnect',
      isTurnRunning: false,
      activityPhase: 'idle',
      activityAttention: false,
    }]);
    mocks.invoke.mockResolvedValueOnce({ marked: true, completionToken: 'manual-tok-2' });
    await expect(actions.markSessionUnread(reconnectedSession)).resolves.toBe(true);
    expect(remoteSessionStore.isManualUnreadHeld('unread-reconnect', 'host')).toBe(true);

    remoteSessionStore.setActiveSessionSnapshots('host', [{
      sessionId: 'unread-reconnect',
      isTurnRunning: true,
      activityPhase: 'running',
      activityAttention: false,
    }]);
    expect(remoteSessionStore.isManualUnreadHeld('unread-reconnect', 'host')).toBe(false);

    remoteSessionStore.setActiveSessionSnapshots('host', [{
      sessionId: 'unread-reconnect',
      isTurnRunning: false,
      activityPhase: 'completed',
      activityAttention: true,
      activityCompletionToken: 'new-turn-tok-3',
    }]);
    expect(remoteSessionStore.isManualUnreadHeld('unread-reconnect', 'host')).toBe(false);
    unregisterViewed();
  });

  it('preserves manual unread marker and viewed hold across empty active-sessions-v2 snapshots and interleaved reconnect replay', async () => {
    mount('host');
    const coldSession = {
      ...task,
      id: 'unread-cold',
      deviceLinkDeviceId: 'host',
      canonicalDeviceId: 'host',
      status: 'active',
      title: 'Cold task without live runtime',
      userSendAt: '2026-12-10T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [coldSession]);
    const unregisterViewed = remoteSessionStore.registerViewedSession('unread-cold', 'host');

    mocks.invoke.mockResolvedValueOnce({ marked: true, completionToken: 'manual:cold-1' });
    await expect(actions.markSessionUnread(coldSession)).resolves.toBe(true);
    expect(remoteSessionStore.getSessionLiveActivity('unread-cold', 'host')?.completionToken).toBe('manual:cold-1');
    expect(remoteSessionStore.isManualUnreadHeld('unread-cold', 'host')).toBe(true);

    const homeSyncEpoch = remoteSessionStore.captureActiveSessionSnapshotEpoch();
    remoteSessionStore.setActiveSessionSnapshots('host', { format: 'active-sessions-v2', sessions: [] }, homeSyncEpoch);
    expect(remoteSessionStore.getSessionLiveActivity('unread-cold', 'host')).toMatchObject({
      phase: 'completed',
      attention: true,
      completionToken: 'manual:cold-1',
    });
    expect(remoteSessionStore.isManualUnreadHeld('unread-cold', 'host')).toBe(true);

    remoteSessionStore.markDeviceOffline('host');
    expect(remoteSessionStore.getSessionLiveActivity('unread-cold', 'host')).toBeNull();

    const reconnectEpoch = remoteSessionStore.captureActiveSessionSnapshotEpoch();
    remoteSessionStore.setActiveSessionSnapshots('host', { format: 'active-sessions-v2', sessions: [] }, reconnectEpoch);

    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'unread-cold',
      phase: 'completed',
      attention: true,
      completionToken: 'manual:cold-1',
    });
    expect(remoteSessionStore.getSessionLiveActivity('unread-cold', 'host')).toMatchObject({
      phase: 'completed',
      attention: true,
      completionToken: 'manual:cold-1',
    });
    expect(remoteSessionStore.isManualUnreadHeld('unread-cold', 'host')).toBe(true);

    remoteSessionStore.applySessionActivity('host', {
      sessionId: 'unread-cold',
      phase: 'completed',
      attention: true,
      completionToken: 'turn:replacement-2',
    });
    expect(remoteSessionStore.isManualUnreadHeld('unread-cold', 'host')).toBe(false);
    unregisterViewed();
  });

  it('hides mark-as-unread and rejects manual unread apply when a session has pending interactions without liveActivity', async () => {
    mount('host');
    const waitingSession = {
      ...task,
      id: 'unread-pending-interaction',
      deviceLinkDeviceId: 'host',
      canonicalDeviceId: 'host',
      status: 'active',
      title: 'Waiting for answer',
      userSendAt: '2026-12-10T00:00:00.000Z',
    } as RemoteSession;
    remoteSessionStore.setDeviceSessions('host', 'Host', [waitingSession]);
    remoteSessionStore.setPendingInteractions('unread-pending-interaction', [{
      request: { kind: 'ask_user_question', requestId: 'ask-1' },
    }], { deviceId: 'host' });

    act(() => {
      actions.showSessionOptions(waitingSession);
    });
    expect(actions.allowMenuMarkUnread).toBe(false);

    mocks.invoke.mockResolvedValueOnce({ marked: true, completionToken: 'manual:pending-1' });
    await expect(actions.markSessionUnread(waitingSession)).resolves.toBe(false);
    expect(remoteSessionStore.getSessionLiveActivity('unread-pending-interaction', 'host')).toBeNull();
  });
});

it('does not keep earlier renders of the list alive through the actions it returns', async () => {
  const renders: WeakRef<object>[] = [];
  let currentTask = '';
  let animateListChange = (apply: () => void) => apply();
  function List({ turn }: { turn: number }) {
    const list = { turn };
    renders.push(new WeakRef(list));
    const listActions: ReturnType<typeof useSessionListActions> = useSessionListActions({
      animateListChange,
      forkNavigation: { scope: currentTask, open: () => undefined },
      hasActiveAutomation: () => list.turn < 0 && listActions !== null,
    });
    actions = listActions;
    return null;
  }
  const refreshOneInput = [
    (turn: number) => { currentTask = `task-${turn}`; },
    () => { animateListChange = (apply) => apply(); },
  ];
  for (let turn = 0; turn < 12; turn += 1) {
    refreshOneInput[turn % refreshOneInput.length]!(turn);
    act(() => root.render(createElement(List, { turn })));
  }
  await collectGarbage();
  expect(countAlive(renders)).toBeLessThanOrEqual(3);
});

describe('online actions after an offline inbox decision', () => {
  const row = { ...task, deviceLinkDeviceId: 'host', status: 'active', imAttached: false } as RemoteSession;
  const scope = ['user-1', 'host', row.id] as const;
  const pending = () => getMobileOfflineInboxIntent('host', row.id);
  const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();
  const patchMeta = vi.fn(async () => row);
  const applyPatchedSession = vi.fn();
  function replay(fresh: RemoteSession, cached = false, preflight = async () => 'clean' as const) {
    return replayMobileOfflineInboxIntentsForDevice({
      userId: scope[0], deviceId: scope[1],
      getIntents: getMobileOfflineInboxIntentsForDevice, getCurrentIntent: getMobileOfflineInboxIntent,
      removeIntent: removeMobileOfflineInboxIntent, isStillCurrent: () => true,
      getCachedFreshSession: () => cached ? fresh : undefined, fetchFreshSession: async () => ({ ...fresh }),
      isRunning: () => false, checkActiveBoundAutomation: async () => 'none',
      checkActiveOwnedSharedTask: async () => 'inactive', preflightWorktree: preflight,
      patchMeta, applyPatchedSession, markAutomationTaskRead: vi.fn(),
      notifyRejected: vi.fn(), notifySnoozeFailed: vi.fn(),
    });
  }

  beforeEach(async () => {
    inboxTesting.reset();
    await AsyncStorage.multiRemove(await AsyncStorage.getAllKeys());
    setMobileAuthOwner(scope[0]);
    vi.mocked(withNewSessionCreationRemoval).mockImplementation(async (_id, _host, _status, run) => run());
    remoteSessionStore.upsertDeviceSession('host', 'Computer', row);
    mount('host', undefined, scope[0]);
  });
  afterEach(() => inboxTesting.reset());

  it('records a reminder that was already sent when a timed-out change is queued', async () => {
    function Probe() {
      actions = useSessionListActions({ preferredRpcDeviceId: 'host', userId: scope[0], inboxMode: true });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    const until = tomorrow();
    mocks.invoke.mockRejectedValue(Object.assign(new Error('[INVOKE_TIMEOUT]'), { code: 'INVOKE_TIMEOUT' }));
    act(() => actions.sessionSwipeControls.onSnooze?.(row));
    act(() => actions.confirmSnooze(until));
    vi.useFakeTimers();
    try {
      await act(async () => actions.handleSnoozeClosed());
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(pending()?.sentSnoozedUntil).toEqual([until]));
  });

  it.each(['signed out', 'switched'] as const)('drops an offline choice whose list animation runs after the account is %s', async how => {
    const held: (() => void)[] = [];
    function Probe() {
      actions = useSessionListActions({
        preferredRpcDeviceId: 'host', userId: scope[0], inboxMode: true, isDeviceOffline: () => true,
        animateListChange: apply => { held.push(apply); },
      });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    act(() => actions.sessionSwipeControls.onSnooze?.(row));
    act(() => actions.confirmSnooze(tomorrow()));
    await act(async () => actions.handleSnoozeClosed());
    expect(held).toHaveLength(1);
    await clearAllMobileOfflineInboxIntents();
    setMobileAuthOwner(how === 'switched' ? 'user-2' : null);
    if (how === 'switched') await hydrateMobileOfflineInboxIntents('user-2');
    await act(async () => held[0]!());
    expect(pending()).toBeUndefined();
    expect(await AsyncStorage.getAllKeys()).toEqual([]);
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  describe('changes made offline while an online reminder is still waiting for a reply', () => {
    const id = 'task-awaiting-reply';
    const queuedHere = () => getMobileOfflineInboxIntent('host', id);
    async function inFlight(change: 'cancel' | 'complete' | 'reschedule' | 'none', { lostFirst = false, head = false, fromComputerPage = false, heldChange = false, online = false } = {}) {
      const first = tomorrow();
      const later = new Date(Date.now() + 172_800_000).toISOString();
      const listed = { ...row, id, title: 'Task', pinnedAt: null, snoozedUntil: null, snoozedAt: null,
        lastActivityAt: '2026-11-26T10:00:00.000Z', userSendAt: '2026-11-26T09:55:00.000Z', updatedAt: '2026-11-26T10:00:00.000Z' };
      remoteSessionStore.upsertDeviceSession('host', 'Computer', listed);
      let host: RemoteSession = { ...listed };
      let offline = false;
      let calls = 0;
      let answer!: () => void;
      let deny!: () => void; let lose!: () => void;
      let holding = false;
      const held: (() => void)[] = [];
      const animateListChange = (apply: () => void) => { if (holding) held.push(apply); else apply(); };
      const apply = (patch: Partial<RemoteSession>) => {
        host = patch.status
          ? { ...host, status: patch.status, snoozedUntil: null, snoozedAt: null }
          : { ...host, ...patch, snoozedAt: patch.snoozedUntil ? new Date(Date.now() + 5_000).toISOString() : null };
        return { ...host };
      };
      mocks.invoke.mockImplementation((_device: string, channel: string, args: unknown[]) => {
        if (channel !== 'local-db:sessions:patch-meta') return Promise.resolve(undefined);
        const patch = (args as [string, Partial<RemoteSession>])[1];
        calls += 1;
        const reply = apply(patch);
        const timeout = () => Object.assign(new Error('[INVOKE_TIMEOUT]'), { code: 'INVOKE_TIMEOUT' });
        if (lostFirst && calls === 1) return Promise.reject(timeout());
        if (calls > (lostFirst ? 2 : 1)) return Promise.resolve(reply);
        return new Promise((resolve, reject) => {
          answer = () => resolve(reply);
          deny = () => reject(new Error('UNSUPPORTED_CAPABILITY')); lose = () => reject(timeout());
        });
      });
      await hydrateMobileOfflineInboxIntents(scope[0]);
      function Probe({ userId }: { userId?: string }) {
        actions = useSessionListActions({ preferredRpcDeviceId: 'host', userId, inboxMode: true, isDeviceOffline: () => offline, animateListChange });
        return null;
      }
      const page = (userId?: string) => act(() => root.render(createElement(Probe, { key: userId ?? 'computer', userId })));
      page(fromComputerPage ? undefined : scope[0]);
      const current = () => remoteSessionStore.getSessions().find(item => item.id === id)!;
      const view = () => projectSessionWithOfflineInboxIntent(current(), queuedHere());
      const snooze = async (until: string) => {
        act(() => actions.sessionSwipeControls.onSnooze?.(view()));
        act(() => actions.confirmSnooze(until));
        await act(async () => actions.handleSnoozeClosed());
      };
      vi.useFakeTimers();
      await snooze(first);
      await act(async () => { await vi.advanceTimersByTimeAsync(lostFirst ? 10_000 : 1_000); });
      expect(calls).toBe(lostFirst ? 2 : 1);
      if (fromComputerPage) page(scope[0]);
      offline = !online;
      holding = heldChange;
      const ahead = { ...listed, id: 'head' };
      if (head) await queueMobileOfflineInboxComplete(scope[0], scope[1], 'head', ahead);
      if (change === 'complete') await act(async () => { actions.sessionSwipeControls.onComplete?.(view()); });
      else if (change === 'reschedule' && heldChange) {
        act(() => actions.showSessionOptions(view()));
        act(() => actions.handleSessionSheetAction('snooze'));
        act(() => actions.handleSessionSheetClosed());
        act(() => actions.confirmSnooze(later));
        await act(async () => actions.handleSnoozeClosed());
      } else if (change !== 'none') {
        await act(async () => { actions.sessionSwipeControls.onSnooze?.(view()); });
        if (change === 'reschedule') await snooze(later);
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      let headDone!: () => void;
      const headRead = new Promise<null>(resolve => { headDone = () => resolve(null); });
      const reads = vi.fn(async () => ({ ...host }));
      const sent = vi.fn(async (_device: string, _id: string, patch: Record<string, unknown>) => apply(patch as Partial<RemoteSession>));
      const replay = () => replayMobileOfflineInboxIntentsForDevice({
        userId: scope[0], deviceId: scope[1],
        getIntents: getMobileOfflineInboxIntentsForDevice, getCurrentIntent: getMobileOfflineInboxIntent,
        removeIntent: removeMobileOfflineInboxIntent, isStillCurrent: () => true,
        getCachedFreshSession: (_device, sessionId) => sessionId === id ? current() : undefined,
        fetchFreshSession: async (_device, sessionId) => sessionId === 'head' ? headRead : reads(),
        isRunning: () => false, checkActiveBoundAutomation: async () => 'none',
        checkActiveOwnedSharedTask: async () => 'inactive', preflightWorktree: async () => 'clean',
        patchMeta: sent, applyPatchedSession, markAutomationTaskRead: vi.fn(),
        notifyRejected: vi.fn(), notifySnoozeFailed: vi.fn(),
      });
      const reply = async (how: 'late' | 'retry' | 'denied' = 'late') => {
        await act(async () => { if (how === 'late') answer(); else if (how === 'denied') deny(); else lose(); });
        await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        vi.useRealTimers();
        offline = false;
      };
      return {
        first, later, host: () => host, current, reads, sent, replay, reply, headDone,
        wake: async () => { await act(async () => { actions.sessionSwipeControls.onSnooze?.(view()); }); },
        goOffline: () => { offline = true; },
        holdListChanges: () => { holding = true; },
        releaseListChanges: async () => {
          holding = false;
          await act(async () => { held.splice(0).forEach(run => run()); });
        },
        syncFromComputer: (patch: Partial<RemoteSession>, via: 'list' | 'push') => {
          host = { ...host, ...patch };
          if (via === 'list') remoteSessionStore.setDeviceSessions('host', 'Computer', [host]);
          else remoteSessionStore.applyRemotePushPayload('host', 'local-db:sessions:patched', { sessionId: id, patch });
        },
        changeOnComputer: (until: string, via: 'patch' | 'list' | 'push' = 'patch') => {
          const changed = { snoozedUntil: until, snoozedAt: new Date(Date.now() + 60_000).toISOString() };
          host = { ...host, ...changed };
          if (via === 'patch') remoteSessionStore.applySessionPatch('host', id, changed);
          else if (via === 'list') remoteSessionStore.setDeviceSessions('host', 'Computer', [host]);
          else remoteSessionStore.applyRemotePushPayload('host', 'local-db:sessions:patched', { sessionId: id, patch: changed });
          if (via !== 'patch') expect(current().snoozedUntil).toBe(first);
        },
        settle: async (how: 'late' | 'retry', between?: () => void) => {
          await reply(how);
          between?.();
          await replay();
        },
      };
    }
    afterEach(() => vi.useRealTimers());

    it.each(([
      ['cancel', 'late'], ['cancel', 'retry'], ['complete', 'late'],
      ['complete', 'retry'], ['reschedule', 'late'], ['reschedule', 'retry'],
    ] as const))('applies the queued %s after a %s success', async (change, how) => {
      const flow = await inFlight(change);
      await flow.settle(how);
      if (change === 'complete') expect(flow.host().status).toBe('archived');
      else expect(flow.host().snoozedUntil).toBe(change === 'cancel' ? null : flow.later);
      expect(queuedHere()).toBeUndefined();
    });

    it.each(([
      ['cancel', 'late'], ['cancel', 'retry'], ['complete', 'late'],
      ['complete', 'retry'], ['reschedule', 'late'], ['reschedule', 'retry'],
    ] as const))('applies the queued %s after a %s reply to a reminder set on the computer page', async (change, how) => {
      const flow = await inFlight(change, { fromComputerPage: true });
      await flow.settle(how);
      if (change === 'complete') expect(flow.host().status).toBe('archived');
      else expect(flow.host().snoozedUntil).toBe(change === 'cancel' ? null : flow.later);
      expect(queuedHere()).toBeUndefined();
    });

    it('keeps another reminder set on the computer after the earlier reschedule was accepted', async () => {
      const flow = await inFlight('reschedule', { heldChange: true });
      const other = new Date(Date.now() + 259_200_000).toISOString();
      await flow.reply();
      flow.goOffline();
      await flow.releaseListChanges();
      flow.changeOnComputer(other);
      await flow.replay();
      expect(flow.sent).not.toHaveBeenCalled();
      expect(flow.host().snoozedUntil).toBe(other);
      expect(queuedHere()).toBeUndefined();
    });

    it('keeps the same reminder time set again on the computer after the earlier reschedule was accepted', async () => {
      const flow = await inFlight('reschedule', { heldChange: true });
      await flow.reply();
      flow.goOffline();
      await flow.releaseListChanges();
      flow.changeOnComputer(flow.first);
      await flow.replay();
      expect(flow.sent).not.toHaveBeenCalled();
      expect(flow.host().snoozedUntil).toBe(flow.first);
      expect(queuedHere()).toBeUndefined();
    });

    it('keeps the same reminder time set on the computer after the earlier reschedule was rejected', async () => {
      const flow = await inFlight('reschedule', { heldChange: true });
      flow.syncFromComputer({ snoozedUntil: null, snoozedAt: null }, 'list');
      await flow.reply('denied');
      flow.goOffline();
      await flow.releaseListChanges();
      flow.changeOnComputer(flow.first);
      await flow.replay();
      expect(flow.sent).not.toHaveBeenCalled();
      expect(flow.host().snoozedUntil).toBe(flow.first);
      expect(queuedHere()).toBeUndefined();
    });

    it('applies the queued reschedule after the earlier one was rejected', async () => {
      const flow = await inFlight('reschedule', { heldChange: true });
      flow.syncFromComputer({ snoozedUntil: null, snoozedAt: null }, 'list');
      await flow.reply('denied');
      flow.goOffline();
      await flow.releaseListChanges();
      await flow.replay();
      expect(flow.sent).toHaveBeenCalledOnce();
      expect(flow.host().snoozedUntil).toBe(flow.later);
      expect(queuedHere()).toBeUndefined();
    });

    it('applies the latest offline reschedule after the earlier one was accepted', async () => {
      const flow = await inFlight('reschedule', { heldChange: true });
      const third = new Date(Date.now() + 345_600_000).toISOString();
      await flow.reply();
      flow.goOffline();
      await flow.releaseListChanges();
      act(() => actions.showSessionOptions(projectSessionWithOfflineInboxIntent(flow.current(), queuedHere())));
      act(() => actions.handleSessionSheetAction('snooze'));
      act(() => actions.handleSessionSheetClosed());
      act(() => actions.confirmSnooze(third));
      await act(async () => actions.handleSnoozeClosed());
      expect(queuedHere()?.snoozedUntil).toBe(third);
      await flow.replay();
      expect(flow.host().snoozedUntil).toBe(third);
      expect(queuedHere()).toBeUndefined();
    });

    it('applies the queued reschedule when the earlier accepted reply arrives after it was queued', async () => {
      const flow = await inFlight('reschedule', { heldChange: true });
      await flow.releaseListChanges();
      await flow.reply();
      await flow.replay();
      expect(flow.sent).toHaveBeenCalledOnce();
      expect(flow.host().snoozedUntil).toBe(flow.later);
      expect(queuedHere()).toBeUndefined();
    });
    it.each(['cancel', 'complete', 'reschedule'] as const)('keeps the queued %s when the reply lands before the list animation runs it', async change => {
      const flow = await inFlight(change, { heldChange: true });
      expect(queuedHere()).toBeUndefined();
      await flow.reply();
      await flow.releaseListChanges();
      await flow.replay();
      if (change === 'complete') expect(flow.host().status).toBe('archived');
      else expect(flow.host().snoozedUntil).toBe(change === 'cancel' ? null : flow.later);
      expect(queuedHere()).toBeUndefined();
    });

    it('keeps the cancel when the reply lands before the list shows it and that request never arrives', async () => {
      const flow = await inFlight('none', { online: true });
      mocks.invoke.mockImplementation((_device: string, channel: string) => channel === 'local-db:sessions:patch-meta'
        ? Promise.reject(Object.assign(new Error('[INVOKE_TIMEOUT]'), { code: 'INVOKE_TIMEOUT' }))
        : Promise.resolve(undefined));
      flow.holdListChanges();
      await flow.wake();
      await flow.reply();
      flow.goOffline();
      vi.useFakeTimers();
      await flow.releaseListChanges();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      vi.useRealTimers();
      await vi.waitFor(() => expect(queuedHere()?.snoozedUntil).toBeNull());
      flow.syncFromComputer({}, 'list');
      await flow.replay();
      expect(flow.host().snoozedUntil).toBeNull();
      expect(queuedHere()).toBeUndefined();
    });

    it.each(['cancel', 'complete', 'reschedule'] as const)('keeps a newer computer reminder over the queued %s', async change => {
      const flow = await inFlight(change);
      const theirs = new Date(Date.now() + 259_200_000).toISOString();
      await flow.settle('late', () => flow.changeOnComputer(theirs));
      expect(flow.host()).toMatchObject({ status: 'active', snoozedUntil: theirs });
      expect(queuedHere()).toBeUndefined();
    });

    it.each((['cancel', 'complete', 'reschedule'] as const).flatMap(change =>
      (['list', 'push', 'queued', 'retry'] as const).map(timing => [change, timing] as const)))(
      'keeps the computer reminder over the queued %s when the old reply comes after it (%s)', async (change, timing) => {
        const flow = await inFlight(change, { lostFirst: timing === 'retry', head: timing === 'queued' });
        const theirs = new Date(Date.now() + 259_200_000).toISOString();
        flow.changeOnComputer(theirs, timing === 'list' || timing === 'queued' ? 'list' : 'push');
        const waiting = timing === 'queued' ? flow.replay() : undefined;
        await flow.reply();
        flow.headDone();
        await (waiting ?? flow.replay());
        expect(flow.sent).not.toHaveBeenCalled();
        expect(flow.host()).toMatchObject({ status: 'active', snoozedUntil: theirs });
        expect(queuedHere()).toBeUndefined();
      });

    it.each([
      ['cancel', 'list'], ['cancel', 'push'], ['message', 'list'], ['message', 'push'],
      ['archive', 'list'], ['archive', 'push'], ['reschedule', 'push'],
    ] as const)('respects a computer %s during a reminder read via %s', async (change, via) => {
      const flow = await inFlight('reschedule', { head: true });
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      flow.reads.mockImplementationOnce(async () => {
        const snapshot = { ...flow.host() };
        started.resolve();
        await release.promise;
        return snapshot;
      });
      const running = flow.replay();
      await flow.reply();
      flow.headDone();
      await Promise.race([started.promise, running]);
      const updatedAt = new Date(Date.now() + 60_000).toISOString();
      const snoozedUntil = change === 'reschedule' ? new Date(Date.now() + 259_200_000).toISOString() : null;
      flow.syncFromComputer({
        snoozedUntil, snoozedAt: snoozedUntil ? updatedAt : null, updatedAt,
        ...(change === 'message' ? { userSendAt: updatedAt, lastActivityAt: updatedAt } : {}),
        ...(change === 'archive' ? { status: 'archived' as const } : {}),
      }, via);
      const current = flow.current();
      release.resolve();
      await running;
      expect(flow.sent).not.toHaveBeenCalled();
      expect(flow.host().snoozedUntil).toBe(snoozedUntil);
      if (change === 'archive' && via === 'push') {
        expect(current).toBeUndefined();
        if (flow.reads.mock.calls.length) expect(queuedHere()?.snoozedUntil).toBe(flow.later);
        await flow.replay();
        expect(flow.sent).not.toHaveBeenCalled();
      } else {
        expect(current.snoozedUntil).toBe(snoozedUntil);
        if (change === 'message') expect(current.userSendAt).toBe(updatedAt);
        if (change === 'archive') expect(current.status).toBe('archived');
      }
      expect(queuedHere()).toBeUndefined();
    });

    it.each(['cancel', 'reschedule'] as const)('sends the queued %s when only the old reply arrived while it waited its turn', async change => {
      const flow = await inFlight(change, { head: true });
      const waiting = flow.replay();
      await flow.reply();
      flow.headDone();
      await waiting;
      expect(flow.host().snoozedUntil).toBe(change === 'cancel' ? null : flow.later);
      expect(queuedHere()).toBeUndefined();
    });

    it.each((['cancel', 'reschedule'] as const).flatMap(change =>
      ['[INVOKE_TIMEOUT]', 'read failed'].map(failure => [change, failure] as const)))(
      'holds the queued %s while the computer cannot be read (%s)', async (change, failure) => {
        const flow = await inFlight(change);
        await flow.reply();
        flow.reads.mockRejectedValueOnce(new Error(failure));
        await flow.replay();
        expect(flow.sent).not.toHaveBeenCalled();
        expect(queuedHere()).toBeDefined();
        await flow.replay();
        expect(flow.host().snoozedUntil).toBe(change === 'cancel' ? null : flow.later);
        expect(queuedHere()).toBeUndefined();
      });

    it.each(['the account signs out', 'the user picks another time'] as const)('does not send the old choice when %s during the read', async what => {
      const flow = await inFlight('reschedule');
      await flow.reply();
      let answerRead!: () => void;
      const read = new Promise<void>(resolve => { answerRead = resolve; });
      flow.reads.mockImplementationOnce(async () => { await read; return { ...flow.host() }; });
      const run = flow.replay();
      await vi.waitFor(() => expect(flow.reads).toHaveBeenCalled());
      if (what === 'the account signs out') await clearAllMobileOfflineInboxIntents();
      else await queueMobileOfflineInboxSnooze(scope[0], scope[1], id, flow.host(), new Date(Date.now() + 345_600_000).toISOString());
      answerRead();
      await run;
      expect(flow.sent).not.toHaveBeenCalled();
    });

    it('does not read the computer for a reminder this phone never sent', async () => {
      const flow = await inFlight('reschedule');
      await flow.reply();
      await removeMobileOfflineInboxIntent(scope[0], scope[1], id);
      const plain = remoteSessionStore.getSessions().find(item => item.id === id)!;
      await queueMobileOfflineInboxSnooze(scope[0], scope[1], id, plain, flow.later);
      await flow.replay();
      expect(flow.reads).not.toHaveBeenCalled();
      expect(flow.host().snoozedUntil).toBe(flow.later);
    });
  });

  it('cancels a pending archive even when its preflight is still running', async () => {
    await queueMobileOfflineInboxComplete(...scope, row);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const check = vi.fn(async () => { await gate; return 'clean' as const; });
    const running = replay(row, false, check);
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    mocks.invoke.mockResolvedValueOnce(row);
    await actions.patchSession(row, { status: 'active' });
    release();
    await running;
    expect(patchMeta).not.toHaveBeenCalled();
    inboxTesting.reset();
    await hydrateMobileOfflineInboxIntents(scope[0]);
    expect(pending()).toBeUndefined();
  });

  it.each(['wake', 'reschedule'])('ignores a late replay reply after %s', async action => {
    const until = tomorrow();
    await queueMobileOfflineInboxSnooze(...scope, row, until);
    let release!: () => void;
    patchMeta.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ ...row, snoozedUntil: until });
    }));
    const running = replay(row, true);
    await vi.waitFor(() => expect(patchMeta).toHaveBeenCalledOnce());
    const snoozedUntil = action === 'wake' ? null : new Date(Date.now() + 172_800_000).toISOString();
    mocks.invoke.mockResolvedValueOnce({ ...row, snoozedUntil });
    await actions.patchSession(row, { snoozedUntil });
    release();
    await running;
    expect(applyPatchedSession).not.toHaveBeenCalled();
    expect(pending()).toBeUndefined();
  });

  it('pauses replay during a wake and preserves a replacement queued before the reply', async () => {
    await queueMobileOfflineInboxSnooze(...scope, row, tomorrow());
    let release!: () => void;
    mocks.invoke.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ ...row, snoozedUntil: null });
    }));
    const wake = actions.patchSession(row, { snoozedUntil: null });
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledOnce());
    await replay(row, true);
    await queueMobileOfflineInboxComplete(...scope, row);
    release();
    await wake;
    expect(patchMeta).not.toHaveBeenCalled();
    expect(pending()?.kind).toBe('complete');
  });

  it('keeps the queued reminder when the online wake fails', async () => {
    const until = tomorrow();
    await queueMobileOfflineInboxSnooze(...scope, row, until);
    mocks.invoke.mockRejectedValueOnce(new Error('PERMISSION_DENIED'));
    await expect(actions.patchSession(row, { snoozedUntil: null })).rejects.toThrow('PERMISSION_DENIED');
    expect(pending()?.snoozedUntil).toBe(until);
    patchMeta.mockResolvedValueOnce({ ...row, snoozedUntil: until });
    await replay(row);
    expect(patchMeta).toHaveBeenCalledOnce();
    expect(pending()).toBeUndefined();
  });

  const wakeCases = [
    { outcome: 'accepted', reload: false },
    { outcome: 'rejected', reload: false },
    { outcome: 'accepted', reload: true },
    { outcome: 'rejected', reload: true },
  ];

  function mountWakeList() {
    let offline = false;
    function Probe() {
      actions = useSessionListActions({ preferredRpcDeviceId: 'host', userId: scope[0], inboxMode: true, isDeviceOffline: () => offline });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    return async (target: RemoteSession) => {
      offline = true;
      await act(async () => { actions.sessionSwipeControls.onComplete?.(target); });
      expect(getMobileOfflineInboxIntent('host', target.id)?.kind).toBe('complete');
      offline = false;
    };
  }

  async function checkLaterReminder(changed: RemoteSession, reload: boolean) {
    if (reload) {
      inboxTesting.reset();
      await hydrateMobileOfflineInboxIntents(scope[0]);
    }
    expect(getMobileOfflineInboxIntent('host', changed.id)?.kind).toBe('complete');
    remoteSessionStore.setDeviceSessions('host', 'Computer', [changed]);
    await replay(changed, true);
    expect(patchMeta).not.toHaveBeenCalled();
    expect(getMobileOfflineInboxIntent('host', changed.id)).toBeUndefined();
  }

  it.each(wakeCases)('ignores the phone clock when waking during a pending reminder change ($outcome, reload=$reload)', async ({ outcome, reload }) => {
    const id = 'pending-reminder-change';
    const now = Date.now();
    const at = (offset: number) => new Date(now + offset).toISOString();
    const original = { ...row, id, pinnedAt: null, snoozedAt: null, snoozedUntil: null };
    remoteSessionStore.setDeviceSessions('host', 'Computer', [original]);
    const read = () => remoteSessionStore.getDeviceSessions('host').find(item => item.id === id)!;
    const change = Promise.withResolvers<RemoteSession>();
    const wake = Promise.withResolvers<RemoteSession>();
    const completeOffline = mountWakeList();
    mocks.invoke.mockImplementationOnce(() => change.promise).mockImplementationOnce(() => wake.promise);
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      act(() => actions.sessionSwipeControls.onSnooze?.(read()));
      act(() => actions.confirmSnooze(at(86_400_000)));
      await act(async () => actions.handleSnoozeClosed());
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(read().snoozedAt).toBe(at(0));
      await act(async () => { actions.sessionSwipeControls.onSnooze?.(read()); });
      expect(read().snoozedAt).toBeNull();
      await completeOffline(read());
      await act(async () => {
        if (outcome === 'accepted') change.resolve({ ...original, snoozedAt: at(-30_000), snoozedUntil: at(86_400_000) });
        else change.reject(new Error('UNSUPPORTED_CAPABILITY'));
      });
      expect(mocks.invoke).toHaveBeenCalledWith('host', 'local-db:sessions:patch-meta', [id, { snoozedUntil: null }], expect.anything());
      await act(async () => { wake.reject(new Error('UNSUPPORTED_CAPABILITY')); });
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      await checkLaterReminder({ ...original, snoozedAt: at(-27_000), snoozedUntil: at(172_800_000) }, reload);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(wakeCases)('isolates a wake from another computer with the same task ID ($outcome, reload=$reload)', async ({ outcome, reload }) => {
    const id = 'same-task';
    const now = Date.now();
    const host = { ...row, id, pinnedAt: null, snoozedAt: new Date(now - 60_000).toISOString(), snoozedUntil: tomorrow() };
    const other = { ...host, canonicalDeviceId: 'other', deviceLinkDeviceId: 'other', snoozedAt: new Date(now + 60_000).toISOString() };
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('other', 'Other', [other]);
    remoteSessionStore.setDeviceSessions('host', 'Computer', [host]);
    const read = () => remoteSessionStore.getDeviceSessions('host').find(item => item.id === id)!;
    expect(remoteSessionStore.getSessions().find(item => item.id === id)?.deviceLinkDeviceId).toBe('other');
    const wake = Promise.withResolvers<RemoteSession>();
    const completeOffline = mountWakeList();
    mocks.invoke.mockImplementationOnce(() => wake.promise);
    await act(async () => { actions.sessionSwipeControls.onSnooze?.(read()); });
    expect(mocks.invoke).toHaveBeenCalledWith('host', 'local-db:sessions:patch-meta', [id, { snoozedUntil: null }], expect.anything());
    remoteSessionStore.setDeviceSessions('other', 'Other', []);
    expect(read().snoozedAt).toBeNull();
    await completeOffline(read());
    await act(async () => {
      if (outcome === 'accepted') wake.resolve({ ...host, snoozedAt: null, snoozedUntil: null });
      else wake.reject(new Error('UNSUPPORTED_CAPABILITY'));
    });
    await checkLaterReminder({
      ...host, snoozedAt: new Date(now + 10_000).toISOString(), snoozedUntil: new Date(now + 172_800_000).toISOString(),
    }, reload);
  });

  it('uses the selected computer for offline completion even if the other row remains first', async () => {
    const host = { ...row, id: 'same-visible', pinnedAt: null, snoozedAt: null, snoozedUntil: null };
    const other = { ...host, deviceLinkDeviceId: 'other', canonicalDeviceId: 'other', snoozedAt: tomorrow(), snoozedUntil: tomorrow() };
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('other', 'Other', [other]);
    remoteSessionStore.setDeviceSessions('host', 'Computer', [host]);
    expect(remoteSessionStore.getSessions().find(item => item.id === host.id)?.deviceLinkDeviceId).toBe('other');
    const completeOffline = mountWakeList();
    await completeOffline(host);
    expect(getMobileOfflineInboxIntent('host', host.id)?.basedOnSnoozedAt).toBeNull();
  });

  it.each(['unchanged', 'replaced'])('checks the computer reminder after a failed online wake (%s)', async mode => {
    const id = 'wake-before-complete-' + mode;
    const original = { ...row, id, title: 'Wake', pinnedAt: null, snoozedAt: new Date(Date.now() - 60_000).toISOString(), snoozedUntil: tomorrow() };
    remoteSessionStore.upsertDeviceSession('host', 'Computer', original);
    const read = () => remoteSessionStore.getSessions().find(item => item.id === id)!;
    const wake = Promise.withResolvers<RemoteSession>();
    let offline = false;
    function Probe() {
      actions = useSessionListActions({ preferredRpcDeviceId: 'host', userId: scope[0], inboxMode: true, isDeviceOffline: () => offline });
      return null;
    }
    act(() => root.render(createElement(Probe)));
    mocks.invoke.mockImplementationOnce(() => wake.promise);
    await act(async () => { actions.sessionSwipeControls.onSnooze?.(read()); });
    expect(read().snoozedAt).toBeNull();
    expect(mocks.invoke).toHaveBeenCalledWith('host', 'local-db:sessions:patch-meta', [id, { snoozedUntil: null }], expect.anything());
    offline = true;
    await act(async () => { actions.sessionSwipeControls.onComplete?.(read()); });
    expect(getMobileOfflineInboxIntent('host', id)?.kind).toBe('complete');
    await act(async () => { wake.reject(new Error('UNSUPPORTED_CAPABILITY')); });
    expect(read().snoozedAt).toBe(original.snoozedAt);
    offline = false;
    await replay(mode === 'unchanged' ? original : {
      ...original, snoozedAt: new Date().toISOString(), snoozedUntil: new Date(Date.now() + 172_800_000).toISOString(),
    });
    if (mode === 'unchanged') expect(patchMeta).toHaveBeenCalledExactlyOnceWith('host', id, { status: 'archived' });
    else expect(patchMeta).not.toHaveBeenCalled();
    expect(getMobileOfflineInboxIntent('host', id)).toBeUndefined();
  });

  describe('reminder baseline while an online change awaits its reply', () => {
    const id = 'baseline-task';
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    const read = () => remoteSessionStore.getSessions().find(item => item.id === id)!;
    const queued = () => getMobileOfflineInboxIntent('host', id);
    const lost = () => Object.assign(new Error('[INVOKE_TIMEOUT]'), { code: 'INVOKE_TIMEOUT' });
    const rejected = () => new Error('UNSUPPORTED_CAPABILITY');

    function setup(snoozedAt = at(-60_000)) {
      const original = { ...row, id, title: 'Baseline', pinnedAt: null, snoozedAt, snoozedUntil: at(86_400_000) };
      remoteSessionStore.upsertDeviceSession('host', 'Computer', original);
      const net = { offline: false };
      function Probe() {
        actions = useSessionListActions({ preferredRpcDeviceId: 'host', userId: scope[0], inboxMode: true, isDeviceOffline: () => net.offline });
        return null;
      }
      act(() => root.render(createElement(Probe)));
      return { original, net };
    }
    function reply() {
      const pendingReply = Promise.withResolvers<RemoteSession>();
      mocks.invoke.mockImplementationOnce(() => pendingReply.promise);
      return pendingReply;
    }
    const wake = () => act(async () => { actions.sessionSwipeControls.onSnooze?.(read()); });
    async function reschedule(until: string) {
      act(() => actions.sessionSwipeControls.onSnooze?.({ ...read(), snoozedUntil: null, snoozedAt: null }));
      act(() => actions.confirmSnooze(until));
      await act(async () => actions.handleSnoozeClosed());
    }
    async function loseReply(pendingReply: ReturnType<typeof reply>) {
      await act(async () => { pendingReply.reject(lost()); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    }
    const expectSent = (snoozedUntil: string) => expect(patchMeta).toHaveBeenCalledExactlyOnceWith('host', id, { snoozedUntil });

    it('keeps an offline reschedule made while a wake that is then rejected was pending', async () => {
      const { original, net } = setup();
      const waking = reply();
      await wake();
      net.offline = true;
      const until = at(172_800_000);
      await reschedule(until);
      await act(async () => { waking.reject(rejected()); });
      await replay(original);
      expectSent(until);
    });

    it('keeps a reschedule queued after both the wake and the reschedule lost their replies', async () => {
      const { original } = setup();
      const waking = reply();
      const changing = reply();
      await wake();
      const until = at(172_800_000);
      await reschedule(until);
      vi.useFakeTimers();
      try {
        mocks.invoke.mockRejectedValue(lost());
        await loseReply(waking);
        await loseReply(changing);
      } finally {
        vi.useRealTimers();
      }
      expect(queued()?.basedOnSnoozedAt).toBe(original.snoozedAt);
      expect(read().snoozedAt).toBe(original.snoozedAt);
      await replay(original);
      expectSent(until);
    });

    it('does not use the phone clock as the baseline when the computer clock is two minutes ahead', async () => {
      const { original, net } = setup(at(60_000));
      const changing = reply();
      await reschedule(at(172_800_000));
      net.offline = true;
      const until = at(259_200_000);
      await reschedule(until);
      await act(async () => { changing.reject(rejected()); });
      await replay(original);
      expectSent(until);
    });

    it('moves the baseline forward when an earlier reschedule is accepted', async () => {
      const { original, net } = setup(at(60_000));
      const first = reply();
      const second = reply();
      const firstUntil = at(172_800_000);
      await reschedule(firstUntil);
      await reschedule(at(200_000_000));
      const accepted = { ...original, snoozedAt: at(120_000), snoozedUntil: firstUntil };
      await act(async () => { first.resolve(accepted); });
      net.offline = true;
      const until = at(259_200_000);
      await reschedule(until);
      await act(async () => { second.reject(rejected()); });
      await replay(accepted);
      expectSent(until);
    });

    it.each(['reschedule', 'complete'] as const)(
      'keeps an offline %s when the computer stamped a lost reschedule 200 ms after the phone did', async (kind) => {
        const { original, net } = setup();
        const first = reply();
        const second = reply();
        const firstUntil = at(172_800_000);
        vi.useFakeTimers();
        try {
          await reschedule(firstUntil);
          const applied = { ...original, snoozedAt: at(200), snoozedUntil: firstUntil };
          await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
          await reschedule(at(200_000_000));
          await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
          await loseReply(first);
          net.offline = true;
          const until = at(259_200_000);
          if (kind === 'reschedule') await reschedule(until);
          else await act(async () => { actions.sessionSwipeControls.onComplete?.(read()); });
          expect(queued()?.kind).toBe(kind === 'reschedule' ? 'snooze' : 'complete');
          await replay(applied);
          if (kind === 'reschedule') expectSent(until);
          else expect(patchMeta).toHaveBeenCalledExactlyOnceWith('host', id, { status: 'archived' });
          expect(queued()).toBeUndefined();
        } finally {
          await act(async () => { second.reject(rejected()); });
          vi.useRealTimers();
        }
      });

    it.each([
      ['had reached the computer', true, -60_000],
      ['never arrived at a computer whose clock is ahead', false, 60_000],
    ] as const)('keeps the offline reschedule when an earlier one that lost its reply %s', async (_case, arrived, offset) => {
      const { original, net } = setup(at(offset));
      const first = reply();
      const second = reply();
      const firstUntil = at(172_800_000);
      vi.useFakeTimers();
      try {
        await reschedule(firstUntil);
        const applied = { ...original, snoozedAt: read().snoozedAt, snoozedUntil: firstUntil };
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        await reschedule(at(200_000_000));
        await loseReply(first);
        net.offline = true;
        const until = at(259_200_000);
        await reschedule(until);
        await replay(arrived ? applied : original);
        expectSent(until);
      } finally {
        await act(async () => { second.reject(rejected()); });
        vi.useRealTimers();
      }
    });

    it('still drops the phone change when the computer set a newer reminder', async () => {
      const { original, net } = setup();
      const changing = reply();
      await reschedule(at(172_800_000));
      net.offline = true;
      await reschedule(at(259_200_000));
      await act(async () => { changing.reject(rejected()); });
      await replay({ ...original, snoozedAt: at(1_000), snoozedUntil: at(300_000_000) });
      expect(patchMeta).not.toHaveBeenCalled();
      expect(queued()).toBeUndefined();
    });

    it('sends one offline reschedule unchanged when nothing is awaiting a reply', async () => {
      const { original, net } = setup();
      net.offline = true;
      const until = at(172_800_000);
      await reschedule(until);
      expect(mocks.invoke).not.toHaveBeenCalled();
      expect(queued()?.basedOnSnoozedAt).toBe(original.snoozedAt);
      await replay(original);
      expectSent(until);
    });

    it('logs a failed cleanup of the offline record once, without the storage error', async () => {
      const { net } = setup();
      net.offline = true;
      await reschedule(at(172_800_000));
      net.offline = false;
      mocks.invoke.mockImplementation(async (_device, _channel, args) => ({ ...read(), ...(args as [string, object])[1] }));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const write = vi.spyOn(AsyncStorage, 'setItem').mockRejectedValue(new Error('private-storage-detail'));
      const erase = vi.spyOn(AsyncStorage, 'removeItem').mockRejectedValue(new Error('private-storage-detail'));
      try {
        await reschedule(at(200_000_000));
        net.offline = true;
        write.mockResolvedValueOnce(undefined);
        await reschedule(at(210_000_000));
        net.offline = false;
        await reschedule(at(220_000_000));
        expect(notifyCacheWriteFailure).toHaveBeenCalledTimes(2);
        expect(warn.mock.calls).toEqual([['[offline-inbox] replay', { phase: 'clear-superseded-intent', code: 'STORAGE_WRITE_FAILED' }]]);
      } finally {
        warn.mockRestore();
        write.mockRestore();
        erase.mockRestore();
      }
    });
  });

  describe('the computer page, which does not pass an account', () => {
    const storageKey = (userId: string) => `cindy.offlineInboxIntents.v1.${userId}`;
    const stored = async (userId: string) =>
      (JSON.parse(await AsyncStorage.getItem(storageKey(userId)) ?? '{"intents":[]}') as { intents: { sessionId: string }[] })
        .intents.map(intent => intent.sessionId).sort();
    function ComputerPage({ offline }: { offline: boolean }) {
      actions = useSessionListActions({ preferredRpcDeviceId: 'host', isDeviceOffline: () => offline });
      return null;
    }

    it('saves an offline change for the signed-in account without dropping the saved queue', async () => {
      await queueMobileOfflineInboxComplete(...scope.slice(0, 2) as [string, string], 'saved-earlier', row);
      inboxTesting.reset();
      await act(async () => root.render(createElement(ComputerPage, { offline: true })));
      await act(async () => { actions.sessionSwipeControls.onComplete?.(row); });
      await vi.waitFor(async () => expect(await stored(scope[0])).toEqual(['saved-earlier', row.id].sort()));
    });

    it('clears the superseded offline record once an online change is confirmed', async () => {
      await hydrateMobileOfflineInboxIntents(scope[0]);
      await queueMobileOfflineInboxComplete(...scope, row);
      inboxTesting.reset();
      const until = tomorrow();
      mocks.invoke.mockImplementation(async (_device: string, channel: string) =>
        channel === 'local-db:sessions:patch-meta' ? { ...row, snoozedUntil: until } : undefined);
      await act(async () => root.render(createElement(ComputerPage, { offline: false })));
      act(() => actions.sessionSwipeControls.onSnooze?.(row));
      act(() => actions.confirmSnooze(until));
      await act(async () => actions.handleSnoozeClosed());
      await vi.waitFor(() => expect(pending()).toBeUndefined());
      expect(await stored(scope[0])).toEqual([]);
    });

    it.each([
      ['snooze', 'wake', { snoozedUntil: null }],
      ['snooze', 'archive', { status: 'archived' }],
      ['snooze', 'delete', { status: 'deleted' }],
      ['complete', 'restore', { status: 'active' }],
      ['complete', 'reminder', { snoozedUntil: new Date(Date.now() + 172_800_000).toISOString() }],
    ] as const)('does not replay a queued %s over a later confirmed %s', async (queuedKind, _name, patch) => {
      await hydrateMobileOfflineInboxIntents(scope[0]);
      if (queuedKind === 'complete') await queueMobileOfflineInboxComplete(...scope, row);
      else await queueMobileOfflineInboxSnooze(...scope, row, tomorrow());
      let host: RemoteSession = { ...row };
      mocks.invoke.mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
        if (channel !== 'local-db:sessions:patch-meta') return undefined;
        host = { ...host, ...(args as [string, Partial<RemoteSession>])[1] };
        return { ...host };
      });
      remoteSessionStore.upsertDeviceSession('host', 'Computer', row);
      act(() => root.render(createElement(ComputerPage, { offline: false })));
      await act(async () => { await actions.patchSession(row, patch); });
      await replay(host);
      expect(patchMeta).not.toHaveBeenCalled();
      expect(pending()).toBeUndefined();
      expect(await stored(scope[0])).toEqual([]);
    });

    it('does not queue an offline change for an account that signed in meanwhile', async () => {
      inboxTesting.reset();
      act(() => root.render(createElement(ComputerPage, { offline: true })));
      await act(async () => {
        actions.sessionSwipeControls.onComplete?.(row);
        setMobileAuthOwner('user-2');
        await hydrateMobileOfflineInboxIntents('user-2');
      });
      await act(async () => {});
      expect(pending()).toBeUndefined();
      expect(await stored('user-2')).toEqual([]);
    });

    it('does not record a reminder still being sent against an account that signed in meanwhile', async () => {
      act(() => root.render(createElement(ComputerPage, { offline: false })));
      await hydrateMobileOfflineInboxIntents(scope[0]);
      let answer!: (value: unknown) => void;
      mocks.invoke.mockImplementation((_device: string, channel: string) => channel === 'local-db:sessions:patch-meta'
        ? new Promise(resolve => { answer = resolve; }) : Promise.resolve(undefined));
      const until = tomorrow();
      act(() => actions.sessionSwipeControls.onSnooze?.(row));
      act(() => actions.confirmSnooze(until));
      await act(async () => actions.handleSnoozeClosed());
      setMobileAuthOwner('user-2');
      await hydrateMobileOfflineInboxIntents('user-2');
      await queueMobileOfflineInboxComplete('user-2', scope[1], row.id, row);
      expect(pending()?.sentSnoozedUntil).toBeUndefined();
      await act(async () => { answer({ ...row, snoozedUntil: until }); });
      expect(pending()?.sentSnoozedUntil).toBeUndefined();
      expect(await stored('user-2')).toEqual([row.id]);
    });
  });

  it('checks for a computer reminder received during archive preflight', async () => {
    const cached = { ...row };
    await queueMobileOfflineInboxComplete(...scope, row);
    await replay(cached, true, async () => {
      cached.snoozedAt = new Date(Date.now() + 1000).toISOString();
      cached.snoozedUntil = tomorrow();
      return 'clean';
    });
    expect(patchMeta).not.toHaveBeenCalled();
    expect(pending()).toBeUndefined();
  });

  it.each(['cached', 'fetched', 'archive', 'wake'])('respects a later computer reminder (%s)', async source => {
    if (source === 'archive') await queueMobileOfflineInboxComplete(...scope, row);
    else if (source === 'wake') await queueMobileOfflineInboxSnooze(...scope, { ...row, snoozedUntil: tomorrow() }, null);
    else await queueMobileOfflineInboxSnooze(...scope, row, tomorrow());
    expect(pending()).toBeDefined();
    await replay({
      ...row, snoozedUntil: new Date(Date.now() + 172_800_000).toISOString(),
      snoozedAt: new Date(Date.now() + 1000).toISOString(),
    }, source === 'cached');
    expect(patchMeta).not.toHaveBeenCalled();
    expect(pending()).toBeUndefined();
  });
});
