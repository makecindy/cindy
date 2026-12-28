// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseRemoteResourceGetRequest } from '@cindy/device-link';
import { PartnerTaskDoneVisit } from '../PartnerTaskDoneVisit';
import { resetPartnerTaskDoneAckForTests } from '../partnerTaskDoneAckStore';
import { ensureBotProfilesLoaded, getBotProfiles } from '../botStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  markRead: vi.fn(),
  noteFocus: vi.fn(),
  retryRoster: vi.fn(),
  retryDirectory: vi.fn(),
  pin: vi.fn(),
  markCompanion: vi.fn(),
  canRebind: vi.fn(() => false),
  rebind: vi.fn(() => false),
  readHome: vi.fn(),
  origin: undefined as string | undefined,
  readCurrent: true,
  merge: vi.fn(),
  view: vi.fn(),
  navigate: vi.fn(),
  search: '?keep=1',
  requestedSessionId: undefined as string | undefined,
  online: true,
  connectionKnown: undefined as boolean | undefined,
  listed: true,
  rosterSessionId: 'old-canonical',
  extraBots: [] as Array<Record<string, unknown>>,
  existingOrigin: undefined as string | undefined,
  localOrigin: false,
  cached: false,
  lastReplyAt: 0,
  devices: null as Array<{ deviceId: string; online: boolean; remoteControlEnabled: boolean; controlEnabled?: boolean }> | null,
  deviceListStatus: 'ready' as 'loading' | 'ready' | 'error',
  deviceListAuthoritative: true,
  list: vi.fn(),
  writeModel: vi.fn(),
  cloud: { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] } as import('../../../../shared/companionCloud').CompanionCloudSnapshot,
  cloudView: vi.fn(),
  taskDone: [] as string[],
  relayStatus: null as ((state: { status: 'stopped' | 'connecting' | 'online' }) => void) | null,
}));
vi.mock('../companionCloudStore', () => ({
  useCompanionCloud: () => h.cloud,
  companionCloudApi: () => ({ getCompanionCloudState: h.readHome }),
}));
vi.mock('../useCompanionNestedTasks', () => ({ useCompanionNestedTasks: () => ({ nestedTasksByPartner: new Map([
  ['visit', { initialSnapshotReady: true, unreadDoneKeys: h.taskDone }],
]) }) }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  retryDeviceLinkDeviceList: h.retryDirectory,
  useDeviceLinkDeviceList: () => h.devices,
  useDeviceLinkDeviceListRequestState: () => ({ status: h.deviceListStatus, error: null }),
  useDeviceLinkDeviceListAuthoritative: () => h.deviceListAuthoritative,
}));
vi.mock('../CloudCompanionOfflineView', () => ({
  CloudCompanionOfflineView: (props: { botId: string; deviceId: string }) => { h.cloudView(props); return <>
    <PartnerTaskDoneVisit bot={{ id: props.botId, deviceId: props.deviceId, name: 'Writer', sessionId: null, canonicalChat: true }} />
    <div>cloud-offline-view</div></>; },
}));
vi.mock('react-router-dom', () => ({
  useLocation: () => ({ search: h.search, state: { searchJump: { messageClientId: 'reply' } } }),
  useNavigate: () => h.navigate,
  Navigate: (props: unknown) => { h.navigate(props); return <div>original-task</div>; },
  useParams: () => ({ deviceId: 'home', botId: 'writer', sessionId: h.requestedSessionId }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../useRemoteBots', () => ({
  useRemoteCindyIds: () => new Set<string>(),
  markRemoteBotRead: h.markRead,
  readRemoteBots: () => h.extraBots,
  retryRemoteBotRoster: h.retryRoster,
  useRemoteBots: () => [
    ...(!h.listed ? [] : [
      {
        id: 'writer',
        deviceId: 'home',
        deviceName: 'Home',
        name: 'Writer',
        avatar: '',
        avatarColor: '',
        sessionId: h.rosterSessionId,
        online: h.online,
        connectionKnown: h.connectionKnown,
        lastReplyAt: h.lastReplyAt,
      },
    ]),
    ...h.extraBots,
  ],
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    pinSessionOrigin: h.pin,
    markCompanionSessionOrigin: h.markCompanion,
    hasLocalCompanionSessionOrigin: () => h.localOrigin,
    canRebindCompanionSessionOrigin: h.canRebind,
    rebindCompanionSessionOrigin: h.rebind,
    getSessionDeviceId: (id: string) => h.existingOrigin ?? (id === 'new-canonical' ? h.origin : undefined) ?? (h.cached && id === 'old-canonical' ? 'home' : undefined),
    mergeDeviceSessions: h.merge,
    getDeviceSessions: () => h.cached ? [{ id: 'old-canonical', source: 'bot', status: 'active' }] : [],
    captureSessionRead: () => Object.assign(() => h.readCurrent, { mergeActivity: <T,>(detail: T) => detail }),
  },
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: (props: { botIdentity: import('../BotSessionContentHeader').BotChatIdentity }) => {
    h.view(props);
    return <><PartnerTaskDoneVisit bot={props.botIdentity} /><div>remote-conversation</div></>;
  },
}));
import { RemoteBotSessionView } from '../RemoteBotSessionView';
import { startDeviceLinkFirstConnectionWatch, useDeviceLinkFirstConnectionPending } from '@/features/device-link/deviceLinkFirstConnection';
beforeEach(() => {
  window.localStorage.clear();
  h.taskDone = [];
  setDataOwnerGeneration('remote-visit-owner');
  resetPartnerTaskDoneAckForTests();
  h.markRead.mockClear();
  h.noteFocus.mockClear();
  h.retryRoster.mockClear();
  h.retryDirectory.mockClear();
  h.navigate.mockReset();
  h.search = '?keep=1';
  h.requestedSessionId = undefined;
  h.online = true;
  h.connectionKnown = undefined;
  h.listed = true;
  h.rosterSessionId = 'old-canonical';
  h.extraBots = [];
  h.existingOrigin = undefined;
  h.localOrigin = false;
  h.cached = false;
  h.origin = undefined;
  h.readCurrent = true;
  h.readHome.mockReset().mockImplementation(async () => h.cloud);
  h.lastReplyAt = 0;
  h.cloud = { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] };
  h.devices = null;
  h.deviceListStatus = 'ready';
  h.deviceListAuthoritative = true;
  h.list.mockReset();
  h.writeModel.mockReset();
  h.cloudView.mockReset();
  h.pin.mockReset();
  h.markCompanion.mockReset();
  h.canRebind.mockReset().mockReturnValue(true);
  h.rebind.mockReset().mockReturnValue(true);
  h.merge.mockReset();
  h.view.mockReset();
  h.invoke.mockReset().mockImplementation(async (_device, channel, args) => {
    if (channel === 'maker:remote-resources:get') {
      expect(parseRemoteResourceGetRequest(args[0])).not.toBeNull();
      return {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
        display: { title: 'Writer' },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'new-canonical' } }],
      };
    }
    if (channel === 'local-db:bots:get') {
      return { id: 'writer', name: 'Writer', dmThreadsSupported: false, canonicalSessionId: 'new-canonical', sessions: [] };
    }
    if (!h.origin) expect(h.pin).toHaveBeenCalledWith('home', 'new-canonical');
    expect(args).toEqual(['new-canonical']);
    return { id: 'new-canonical', source: 'bot', status: 'active' };
  });
  window.electronAPI = { localDb: { bots: {
    list: h.list,
    getModelChainSettings: async () => ({ modelChain: [], isCustomized: false }),
    setModelChainSettings: h.writeModel,
  } }, ghosts: { noteSessionFocused: h.noteFocus }, deviceLink: {
    invoke: h.invoke,
    getState: async () => ({ linkStatus: 'online' }),
    onStatusChanged: (fn: NonNullable<typeof h.relayStatus>) => { h.relayStatus = fn; return () => undefined; },
  } } as unknown as Window['electronAPI'];
  startDeviceLinkFirstConnectionWatch();
  act(() => h.relayStatus?.({ status: 'online' }));
  renderHook(() => useDeviceLinkFirstConnectionPending()).unmount();
});
afterEach(cleanup);

const cloudAt = (homeDeviceId: string) => ({ enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [],
  actors: [{ id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId }] });
const deferred = () => {
  let resolve!: (rows: unknown[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown[]>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const localWriter = [{ id: 'writer', name: 'Local Writer' }];
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const retryButton = () => screen.queryByRole('button', { name: 'bots.retry' });
async function failLocalLoad() {
  h.list.mockRejectedValueOnce(new Error('synthetic read failure'));
  await act(async () => { await ensureBotProfilesLoaded(true); });
  h.list.mockClear();
}
function formerHomeRoute(listed: boolean, online = false) {
  h.listed = listed;
  h.online = online;
  h.devices = [{ deviceId: 'home', online, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = cloudAt('desk');
}
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it.each([[true, false], [false, false], [true, true]] as const)(
  'reloads failed local profiles on retry and opens the local companion (listed: %s, former home online: %s)',
  async (listed, online) => {
    await failLocalLoad();
    formerHomeRoute(listed, online);
    render(<RemoteBotSessionView />);
    await flush();
    expect(screen.getByText('bots.sessionLoadFailedDescription')).toBeTruthy();
    expect(screen.queryByText('remote-conversation')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(h.list).not.toHaveBeenCalled();
    const read = deferred();
    h.list.mockReturnValue(read.promise);
    act(() => { const button = retryButton()!; button.click(); button.click(); });
    await flush();
    expect(h.list).toHaveBeenCalledTimes(1);
    expect(retryButton()).toBeNull();
    expect(screen.getByText('ccAgent.common.loading')).toBeTruthy();
    expect(screen.queryByText('bots.remote.offlineDescription')).toBeNull();
    await act(async () => { read.resolve(localWriter); });
    await flush();
    expect(h.navigate.mock.lastCall?.[0]).toMatchObject({ to: '/bots/writer', replace: true });
    expect(h.invoke).not.toHaveBeenCalled();
    expect(h.pin).not.toHaveBeenCalled();
    expect(h.retryRoster).not.toHaveBeenCalled();
    expect(h.retryDirectory).not.toHaveBeenCalled();
    expect(h.writeModel).not.toHaveBeenCalled();
  });

it('offers retry again when the local reload fails', async () => {
  await failLocalLoad();
  formerHomeRoute(true);
  render(<RemoteBotSessionView />);
  h.list.mockRejectedValueOnce(new Error('synthetic read failure')).mockResolvedValueOnce(localWriter);
  act(() => retryButton()!.click());
  await flush();
  expect(h.list).toHaveBeenCalledTimes(1);
  expect(h.navigate).not.toHaveBeenCalled();
  act(() => retryButton()!.click());
  await flush();
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(h.navigate.mock.lastCall?.[0]).toMatchObject({ to: '/bots/writer' });
});

it('keeps the former-home retry on that computer while the companion still lives there', async () => {
  await failLocalLoad();
  formerHomeRoute(false, true);
  h.cloud = cloudAt('home');
  render(<RemoteBotSessionView />);
  expect(screen.getByText('bots.remote.preparing')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  act(() => retryButton()!.click());
  await flush();
  expect(h.retryRoster.mock.calls).toEqual([['home']]);
  expect(h.list).not.toHaveBeenCalled();
  expect(h.navigate).not.toHaveBeenCalled();
});

it.each(['resolve', 'reject'] as const)('ignores a late local %s after the account changes', async outcome => {
  await failLocalLoad();
  formerHomeRoute(true);
  const view = render(<RemoteBotSessionView />);
  const old = deferred();
  h.list.mockReturnValue(old.promise);
  act(() => retryButton()!.click());
  await flush();
  h.list.mockReset().mockResolvedValue([{ id: 'other', name: 'Other Owner' }]);
  act(() => setDataOwnerGeneration('next-owner'));
  h.cloud = { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] };
  h.listed = false;
  view.rerender(<RemoteBotSessionView />);
  await act(async () => { await ensureBotProfilesLoaded(true); });
  await act(async () => { if (outcome === 'resolve') old.resolve(localWriter); else old.reject(new Error('late')); });
  await flush();
  expect(getBotProfiles().map(bot => bot.id)).toEqual(['other']);
  expect(h.navigate).not.toHaveBeenCalled();
});

it('does not read for a stale click after the account changed', async () => {
  await failLocalLoad();
  formerHomeRoute(true);
  render(<RemoteBotSessionView />);
  act(() => {
    const button = retryButton()!;
    setDataOwnerGeneration('next-owner');
    button.click();
  });
  await flush();
  expect(h.list).not.toHaveBeenCalled();
});

it('does not navigate after the former-home page closes during a reload', async () => {
  await failLocalLoad();
  formerHomeRoute(true);
  const view = render(<RemoteBotSessionView />);
  const read = deferred();
  h.list.mockReturnValue(read.promise);
  act(() => retryButton()!.click());
  await flush();
  view.unmount();
  await act(async () => { read.resolve(localWriter); });
  await flush();
  expect(h.navigate).not.toHaveBeenCalled();
  expect(h.list).toHaveBeenCalledTimes(1);
});
