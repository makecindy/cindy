// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { parseRemoteResourceGetRequest } from '@cindy/device-link';
import { resolveBotChatIdentity } from '../botChatPresentation';
import type { BotChatBinding } from '../botChatPresentation';
import { PartnerTaskDoneVisit } from '../PartnerTaskDoneVisit';
import { getPartnerTaskDoneAckMap, resetPartnerTaskDoneAckForTests } from '../partnerTaskDoneAckStore';
import { partnerTaskDoneAckKey } from '@cindy/maker-shared/teammate-status';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { SplitPaneFocusContext } from '@/features/cc-agent/splitPaneFocus';
import { TabGroupHostProvider } from '@/features/right-sidebar/tabGroupHost';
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
  profileLoadState: 'ready' as 'pending' | 'ready' | 'error',
  cloud: { enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] } as import('../../../../shared/companionCloud').CompanionCloudSnapshot,
  cloudView: vi.fn(),
  taskDone: [] as string[],
}));
vi.mock('../companionCloudStore', () => ({
  useCompanionCloud: () => h.cloud,
  companionCloudApi: () => ({ getCompanionCloudState: h.readHome }),
}));
vi.mock('../botStore', () => ({ useBotProfilesLoadState: () => h.profileLoadState }));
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
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { CLOUD_HOME_GRACE_MS, RemoteBotSessionView } from '../RemoteBotSessionView';
import { FIRST_CONNECTION_WINDOW_MS, startDeviceLinkFirstConnectionWatch, useDeviceLinkFirstConnectionPending } from '@/features/device-link/deviceLinkFirstConnection';
type RelayState = { status: 'stopped' | 'connecting' | 'online' };
const relayListeners = new Set<(state: RelayState) => void>();
function emitRelayStatus(state: RelayState) {
  for (const listener of relayListeners) listener(state);
}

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
  h.profileLoadState = 'ready';
  unresponsiveDevicesStore.clearAll();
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
  window.electronAPI = { ghosts: { noteSessionFocused: h.noteFocus }, deviceLink: {
    invoke: h.invoke,
    getState: async () => ({ linkStatus: 'online' }),
    onStatusChanged: (listener: (state: RelayState) => void) => {
      relayListeners.add(listener);
      return () => { relayListeners.delete(listener); };
    },
  } } as unknown as Window['electronAPI'];
  startDeviceLinkFirstConnectionWatch();
  act(() => emitRelayStatus({ status: 'online' }));
  renderHook(() => useDeviceLinkFirstConnectionPending()).unmount();
});
afterEach(cleanup);

function migratedCompanion() {
  h.origin = 'former-home';
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
}

it.each(['partner-list', 'session-link'])('opens a migrated canonical chat from %s after verifying both the live home and the session', async entry => {
  migratedCompanion();
  if (entry === 'session-link') {
    h.requestedSessionId = 'new-canonical';
    h.rosterSessionId = 'new-canonical';
    h.search = '?companionChat=1';
  }
  h.readHome.mockImplementation(async () => {
    expect(h.pin).not.toHaveBeenCalled();
    expect(h.merge).not.toHaveBeenCalled();
    return h.cloud;
  });
  render(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  expect(h.readHome).toHaveBeenCalledTimes(2);
  expect(h.invoke).toHaveBeenCalledWith('home', 'local-db:sessions:get', ['new-canonical']);
  expect(h.rebind).toHaveBeenCalledExactlyOnceWith('home', 'Home', { id: 'new-canonical', source: 'bot', status: 'active' }, { merge: true, companionId: 'writer' });
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ sessionIdProp: 'new-canonical', readOnly: false }));
});

it.each(['disabled', 'missing-actor', 'other-bot', 'other-actor', 'other-home', 'other-account', 'unavailable'])(
  'keeps duplicate-id protection when the live cloud home is %s', async condition => {
    migratedCompanion();
    const live = { ...h.cloud, actors: h.cloud.actors.map(actor => ({ ...actor })) };
    if (condition === 'disabled') live.enabled = false;
    if (condition === 'missing-actor') live.actors = [];
    if (condition === 'other-bot') live.actors[0]!.externalId = 'other-bot';
    if (condition === 'other-actor') live.actors[0]!.id = 'other-actor';
    if (condition === 'other-home') live.actors[0]!.homeDeviceId = 'elsewhere';
    if (condition === 'other-account') live.humanActorId = 'other-human';
    h.readHome.mockResolvedValue(condition === 'unavailable' ? undefined : live);
    render(<RemoteBotSessionView />);
    await screen.findByText('bots.sessionLoadFailedDescription');
    expect(h.invoke).toHaveBeenCalledTimes(1);
    expect(h.pin).not.toHaveBeenCalled();
    expect(h.merge).not.toHaveBeenCalled();
    expect(h.view).not.toHaveBeenCalled();
  },
);

it.each(['no-cloud', 'historical-task'])( 'does not rebind a conflicting %s', async condition => {
  migratedCompanion();
  if (condition === 'no-cloud') h.cloud.enabled = false;
  else h.requestedSessionId = 'new-canonical';
  render(<RemoteBotSessionView />);
  await screen.findByText(condition === 'no-cloud' ? 'bots.sessionLoadFailedDescription' : 'original-task');
  expect(h.readHome).not.toHaveBeenCalled();
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.pin).not.toHaveBeenCalled();
  expect(h.merge).not.toHaveBeenCalled();
});

it.each([
  null,
  { id: 'other', source: 'bot', status: 'active' },
  { id: 'new-canonical', source: 'desktop', status: 'active' },
  { id: 'new-canonical', source: 'bot', status: 'archived' },
])('does not change a former origin for an invalid target session: %j', async session => {
  migratedCompanion();
  const invoke = h.invoke.getMockImplementation()!;
  h.invoke.mockImplementation((device, channel, args) => channel === 'local-db:sessions:get'
    ? Promise.resolve(session) : invoke(device, channel, args));
  render(<RemoteBotSessionView />);
  await screen.findByText('bots.sessionLoadFailedDescription');
  expect(h.pin).not.toHaveBeenCalled();
  expect(h.merge).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
});

it.each(['home-changed', 'origin-changed', 'read-invalidated', 'unmounted'])(
  'rejects a migrated session detail that becomes %s before home confirmation', async condition => {
    migratedCompanion();
    let finish!: (value: typeof h.cloud) => void;
    h.readHome.mockResolvedValueOnce(h.cloud).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<RemoteBotSessionView />);
    await waitFor(() => expect(h.readHome).toHaveBeenCalledTimes(2));
    expect(h.pin).not.toHaveBeenCalled();
    const live = { ...h.cloud, actors: h.cloud.actors.map(actor => ({ ...actor })) };
    if (condition === 'home-changed') live.actors[0]!.homeDeviceId = 'elsewhere';
    if (condition === 'origin-changed') h.origin = 'third-home';
    if (condition === 'read-invalidated') h.readCurrent = false;
    if (condition === 'unmounted') view.unmount();
    await act(async () => finish(live));
    if (condition !== 'unmounted') expect(screen.getByText('bots.sessionLoadFailedDescription')).toBeTruthy();
    expect(h.pin).not.toHaveBeenCalled();
    expect(h.merge).not.toHaveBeenCalled();
    expect(h.view).not.toHaveBeenCalled();
  },
);
it.each([true, false])('follows the current remote home with a former roster row: %s', async listed => {
  h.listed = listed;
  h.online = false;
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'next-home' }] };
  render(<RemoteBotSessionView />);
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
  expect(h.navigate).toHaveBeenLastCalledWith({
    to: '/bots/remote/next-home/writer?keep=1', state: { searchJump: { messageClientId: 'reply' } }, replace: true,
  });
  expect(h.cloudView).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});

it.each(['disabled', 'unknown', 'same', 'local-pending'] as const)('does not guess a different remote home when %s', condition => {
  h.online = false;
  const home = condition === 'unknown' ? null : condition === 'same' ? 'home' : condition === 'local-pending' ? 'desk' : 'next-home';
  h.cloud = { enabled: condition !== 'disabled', selfDeviceId: 'desk', humanActorId: 'human',
    demotedBotIds: condition === 'local-pending' ? ['writer'] : [], actors: [
      { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: home }] };
  render(<RemoteBotSessionView />);
  expect(h.navigate).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});

it('disposes a former-home lookup when the confirmed home changes while it is in flight', async () => {
  let finish!: (value: unknown) => void;
  h.invoke.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const view = render(<RemoteBotSessionView />);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'next-home' }] };
  view.rerender(<RemoteBotSessionView />);
  expect(h.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ to: '/bots/remote/next-home/writer?keep=1' }));
  await act(async () => finish({
    ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' }, display: { title: 'Writer' },
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'old-canonical' } }],
  }));
  expect(h.pin).not.toHaveBeenCalled();
  expect(h.merge).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
  expect(h.invoke).toHaveBeenCalledTimes(1);
});

it('keeps a pinned task on its original computer after its companion moves', async () => {
  h.requestedSessionId = 'old-canonical';
  h.online = false;
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'next-home' }] };
  render(<RemoteBotSessionView />);
  expect(h.navigate).toHaveBeenLastCalledWith({ to: '/cc-agent/old-canonical?keep=1&device=home',
    state: { searchJump: { messageClientId: 'reply' } }, replace: true });
  expect(h.invoke).not.toHaveBeenCalled();
});

it.each([true, false])('opens read-only local installation recovery with a stale listed row: %s', async listed => {
  h.listed = listed;
  h.cached = listed;
  h.cloud = { enabled: true, selfDeviceId: 'home', humanActorId: 'human', demotedBotIds: ['writer'], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const view = render(<RemoteBotSessionView />);
  await screen.findByText('cloud-offline-view');
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ botId: 'writer', deviceId: 'home' }));
  expect(h.view).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.navigate).not.toHaveBeenCalled();
  h.cloud = { ...h.cloud, demotedBotIds: [] };
  view.rerender(<RemoteBotSessionView />);
  expect(h.navigate).toHaveBeenLastCalledWith({ to: '/bots/writer', replace: true });
});

it('keeps the recovered buddy mounted until local profiles are hydrated', async () => {
  h.profileLoadState = 'pending';
  h.cloud = { enabled: true, selfDeviceId: 'home', humanActorId: 'human', demotedBotIds: ['writer'], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const view = render(<RemoteBotSessionView />);
  await screen.findByText('cloud-offline-view');

  h.cloud = { ...h.cloud, demotedBotIds: [] };
  view.rerender(<RemoteBotSessionView />);
  expect(h.navigate).not.toHaveBeenCalled();
  expect(screen.getByText('cloud-offline-view')).toBeTruthy();

  h.profileLoadState = 'ready';
  view.rerender(<RemoteBotSessionView />);
  expect(h.navigate).toHaveBeenLastCalledWith({ to: '/bots/writer', replace: true });
});

it.each([true, false])('keeps rejected local source editing open until recovery (demoted: %s)', async demoted => {
  h.listed = false;
  const failure = { field: 'identitySource' as const, maxLength: 12000 };
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: demoted ? ['writer'] : [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'desk', profileFailure: failure }] };
  const view = render(<RemoteBotSessionView />);
  await screen.findByText('cloud-offline-view');
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ botId: 'writer', profileFailure: failure }));
  expect(h.view).not.toHaveBeenCalled();
  expect(h.navigate).not.toHaveBeenCalled();
  h.cloud = { ...h.cloud, demotedBotIds: [], actors: h.cloud.actors.map(({ profileFailure: _, ...actor }) => actor) };
  view.rerender(<RemoteBotSessionView />);
  expect(h.navigate).toHaveBeenLastCalledWith({ to: '/bots/writer', replace: true });
});
it.each(['changed', 'offline', 'failed'] as const)('preserves the original task when the companion is %s', async (reason) => {
  h.requestedSessionId = 'old-canonical';
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  if (reason === 'offline') h.online = false;
  if (reason === 'failed') h.invoke.mockRejectedValue(new Error('Unavailable'));
  render(<RemoteBotSessionView />);
  await screen.findByText('original-task');
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
  expect(h.navigate).toHaveBeenLastCalledWith({
    to: '/cc-agent/old-canonical?keep=1&device=home',
    state: { searchJump: { messageClientId: 'reply' } }, replace: true,
  });
  expect(h.view).not.toHaveBeenCalled();
  expect(h.cloudView).not.toHaveBeenCalled();
  expect(h.markRead).not.toHaveBeenCalled();
});
it('resolves the latest canonical task and passes its verified identity to writable chat', async () => {
  const { rerender } = render(<RemoteBotSessionView />);
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
  await screen.findByText('remote-conversation');
  await waitFor(() => expect(h.noteFocus).toHaveBeenLastCalledWith('new-canonical'));
  expect(h.markCompanion).toHaveBeenCalledWith('home', 'new-canonical', 'writer');
  expect(h.merge).toHaveBeenCalledWith('home', 'Home', [
    expect.objectContaining({ id: 'new-canonical' }),
  ]);
  expect(h.view).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sessionIdProp: 'new-canonical', routeOwner: true, readOnly: false,
      botIdentity: expect.objectContaining({ id: 'writer', sessionId: 'new-canonical', canonicalChat: true }),
    }),
  );
  expect(h.markRead).not.toHaveBeenCalled();
  const identity = h.view.mock.lastCall![0].botIdentity;
  expect(resolveBotChatIdentity(identity as BotChatBinding, 'new-canonical')?.canonicalChat).toBe(true);
  const requestCount = h.invoke.mock.calls.length;
  h.lastReplyAt = 123;
  rerender(<RemoteBotSessionView />);
  expect(h.view.mock.lastCall![0].botIdentity).toBe(identity);
  expect(h.invoke).toHaveBeenCalledTimes(requestCount);
  act(() => h.view.mock.lastCall![0].onBotReadThrough(100));
  expect(h.markRead).toHaveBeenLastCalledWith('home', 'writer', 100);
  h.online = false;
  rerender(<RemoteBotSessionView />);
  await waitFor(() =>
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true })),
  );
  expect(h.view.mock.lastCall![0].botIdentity).toBe(identity);
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
});
it('releases the verified remote task when its route unmounts', async () => {
  const view = render(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  await waitFor(() => expect(h.noteFocus).toHaveBeenLastCalledWith('new-canonical'));
  view.unmount();
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
});
it('never mounts a task with a mismatched authoritative source', async () => {
  h.invoke
    .mockImplementationOnce(async () => ({
      ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
      display: { title: 'Writer' },
      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'new-canonical' } }],
    }))
    .mockResolvedValueOnce({ id: 'new-canonical', source: 'desktop' });
  await act(async () => {
    render(<RemoteBotSessionView />);
  });
  await screen.findByText('bots.sessionLoadFailedDescription');
  expect(h.view).not.toHaveBeenCalled();
});
it('keeps the open chat through a brief drop, then shows the cloud conversation when the main computer stays offline', async () => {
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const { rerender } = render(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  vi.useFakeTimers();
  try {
    h.online = false;
    rerender(<RemoteBotSessionView />);
    act(() => { vi.advanceTimersByTime(CLOUD_HOME_GRACE_MS - 1); });
    expect(screen.queryByText('cloud-offline-view')).toBeNull();
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    h.online = true;
    rerender(<RemoteBotSessionView />);
    h.online = false;
    rerender(<RemoteBotSessionView />);
    act(() => { vi.advanceTimersByTime(CLOUD_HOME_GRACE_MS - 1); });
    expect(screen.queryByText('cloud-offline-view')).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
  } finally {
    vi.useRealTimers();
  }
  expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ botId: 'writer', deviceId: 'home', name: 'Writer', deviceName: 'Home' }));
  h.cloud = { ...h.cloud, actors: [{ ...h.cloud.actors[0]!, homeDeviceId: 'elsewhere' }] };
  rerender(<RemoteBotSessionView />);
  expect(h.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ to: '/bots/remote/elsewhere/writer?keep=1' }));
});

const homeOfflineActor = () => {
  h.online = false;
  h.devices = [{ deviceId: 'home', online: false, remoteControlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
};
it.each([['stopped', true], ['connecting', true], ['connecting', false]] as const)(
  'shows connecting, not offline or takeover, while the relay is %s right after a drop (row listed: %s)', async (status, listed) => {
    homeOfflineActor();
    h.listed = listed;
    vi.useFakeTimers();
    try {
      act(() => emitRelayStatus({ status }));
      const view = render(<RemoteBotSessionView />);
      expect(screen.getByText('ccAgent.sidebar.machineSwitcher.connecting')).toBeTruthy();
      expect(view.container.querySelector('.animate-spinner')).toBeTruthy();
      act(() => { vi.advanceTimersByTime(FIRST_CONNECTION_WINDOW_MS - 1); });
      expect(h.cloudView).not.toHaveBeenCalled();
      expect(screen.queryByText('bots.remote.offlineDescription')).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
    } finally {
      vi.useRealTimers();
    }
    expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
  });

it.each([['one minute', 60_000], ['a night', 8 * 60 * 60_000]] as const)('gives the connection after waking its own window when the computer slept for %s during one', async (_label, sleptMs) => {
  homeOfflineActor();
  vi.useFakeTimers();
  try {
    act(() => emitRelayStatus({ status: 'connecting' }));
    render(<RemoteBotSessionView />);
    act(() => { vi.setSystemTime(Date.now() + sleptMs); });
    act(() => { vi.advanceTimersByTime(FIRST_CONNECTION_WINDOW_MS); });
    expect(screen.getByText('ccAgent.sidebar.machineSwitcher.connecting')).toBeTruthy();
    expect(h.cloudView).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(FIRST_CONNECTION_WINDOW_MS); });
  } finally {
    vi.useRealTimers();
  }
  expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
});

it('keeps connecting while the relay is online but the directory is only a stale fallback', async () => {
  homeOfflineActor();
  h.deviceListAuthoritative = false;
  act(() => emitRelayStatus({ status: 'connecting' }));
  const view = render(<RemoteBotSessionView />);
  act(() => emitRelayStatus({ status: 'online' }));
  expect(screen.getByText('ccAgent.sidebar.machineSwitcher.connecting')).toBeTruthy();
  expect(h.cloudView).not.toHaveBeenCalled();
  h.deviceListAuthoritative = true;
  view.rerender(<RemoteBotSessionView />);
  expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
});

it('counts the window from the drop, not from opening the chat', async () => {
  homeOfflineActor();
  vi.useFakeTimers();
  try {
    act(() => emitRelayStatus({ status: 'connecting' }));
    act(() => { vi.advanceTimersByTime(FIRST_CONNECTION_WINDOW_MS - 1); });
    render(<RemoteBotSessionView />);
    expect(screen.getByText('ccAgent.sidebar.machineSwitcher.connecting')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
  } finally {
    vi.useRealTimers();
  }
  expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
});

it('restores the original judgment when the window ends, so an unknown home is still not offline', () => {
  homeOfflineActor();
  h.connectionKnown = false;
  vi.useFakeTimers();
  try {
    act(() => emitRelayStatus({ status: 'connecting' }));
    render(<RemoteBotSessionView />);
    act(() => { vi.advanceTimersByTime(FIRST_CONNECTION_WINDOW_MS); });
    expect(h.cloudView).not.toHaveBeenCalled();
    expect(screen.queryByText('ccAgent.sidebar.machineSwitcher.connecting')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps later completions unacknowledged across the real online offline and reconnect view replacements', async () => {
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  h.taskDone = ['initial'];
  const acknowledged = (key: string) => Boolean(getPartnerTaskDoneAckMap('remote-visit-owner')[
    partnerTaskDoneAckKey(JSON.stringify(['companion', 'writer']), key)]);
  const view = render(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  await waitFor(() => expect(acknowledged('initial')).toBe(true));
  h.taskDone = ['initial', 'later'];
  vi.useFakeTimers();
  try {
    h.online = false;
    h.devices = [{ deviceId: 'home', online: false, remoteControlEnabled: true, controlEnabled: true }];
    act(() => emitRelayStatus({ status: 'connecting' }));
    view.rerender(<RemoteBotSessionView />);
    act(() => { vi.advanceTimersByTime(CLOUD_HOME_GRACE_MS); });
  } finally { vi.useRealTimers(); }
  await screen.findByText('cloud-offline-view');
  expect(acknowledged('later')).toBe(false);
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  act(() => emitRelayStatus({ status: 'online' }));
  view.rerender(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  await waitFor(() => expect(h.view.mock.lastCall?.[0].botIdentity.canonicalChat).toBe(true));
  expect(acknowledged('later')).toBe(false);
});

it('moves an open chat to the cloud conversation after 15 s when the home and this relay drop together', async () => {
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const { rerender } = render(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  vi.useFakeTimers();
  try {
    h.online = false;
    act(() => emitRelayStatus({ status: 'connecting' }));
    rerender(<RemoteBotSessionView />);
    act(() => { vi.advanceTimersByTime(CLOUD_HOME_GRACE_MS - 1); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
  } finally {
    vi.useRealTimers();
  }
  expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
});

it('shows a confirmed offline home once the relay is back and the directory settles, and keeps it through later refreshes', async () => {
  homeOfflineActor();
  act(() => emitRelayStatus({ status: 'connecting' }));
  const view = render(<RemoteBotSessionView />);
  expect(screen.getByText('ccAgent.sidebar.machineSwitcher.connecting')).toBeTruthy();
  act(() => emitRelayStatus({ status: 'online' }));
  expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
  h.deviceListStatus = 'loading';
  view.rerender(<RemoteBotSessionView />);
  expect(screen.getByText('cloud-offline-view')).toBeTruthy();
});

it('calls a main computer that is not listed offline, and "control off" only when it reports remote control off', async () => {
  h.listed = false;
  const home = { deviceId: 'home', name: 'Home', online: true, isSelf: false };
  h.devices = [{ deviceId: 'home', online: false, remoteControlEnabled: true }];
  const actor = { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home', homeDevice: home };
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [actor] };
  const { rerender } = render(<RemoteBotSessionView />);
  await screen.findByText('cloud-offline-view');
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ controlOff: false }));
  h.cloud = { ...h.cloud, actors: [{ ...actor, homeDevice: { ...home, remoteControlEnabled: true } }] };
  rerender(<RemoteBotSessionView />);
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ controlOff: false }));
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: false }];
  h.cloud = { ...h.cloud, actors: [{ ...actor, homeDevice: { ...home, remoteControlEnabled: false } }] };
  rerender(<RemoteBotSessionView />);
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ controlOff: true }));
});

it.each(['loading', 'error'] as const)('does not confirm offline when the target row is missing and the device directory is %s', async status => {
  h.listed = false;
  h.deviceListStatus = status;
  const home = { deviceId: 'home', name: 'Home', online: true, isSelf: false, remoteControlEnabled: true };
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home', homeDevice: home }] };
  render(<RemoteBotSessionView />);
  await waitFor(() => expect(h.cloudView).not.toHaveBeenCalled());
  expect(screen.queryByText('cloud-offline-view')).toBeNull();
  expect(screen.getByText('bots.remote.preparing')).toBeTruthy();
});

it('does not confirm offline when an online home is missing its target row', async () => {
  h.listed = false;
  h.deviceListStatus = 'ready';
  const home = { deviceId: 'home', name: 'Home', online: true, isSelf: false, remoteControlEnabled: true };
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home', homeDevice: home }] };
  render(<RemoteBotSessionView />);
  await waitFor(() => expect(h.cloudView).not.toHaveBeenCalled());
  expect(screen.queryByText('cloud-offline-view')).toBeNull();
});

it('shows preparation instead of offline recovery for an online home with a stale roster row', async () => {
  h.online = false;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const { rerender } = render(<RemoteBotSessionView />);
  expect(screen.getByText('bots.remote.preparing')).toBeTruthy();
  expect(h.cloudView).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();

  h.devices = [{ deviceId: 'home', online: false, remoteControlEnabled: true, controlEnabled: true }];
  rerender(<RemoteBotSessionView />);
  await screen.findByText('cloud-offline-view');
});

it.each(['missing', 'cached', 'disappears'])('allows roster retry after the home responds with a %s roster row', async scenario => {
  h.listed = scenario !== 'missing';
  h.online = scenario === 'disappears';
  h.connectionKnown = false;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  unresponsiveDevicesStore.apply('home', true);
  vi.useFakeTimers();
  try {
    const view = render(<RemoteBotSessionView />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('cloud-offline-view')).toBeTruthy();
    if (scenario === 'disappears') {
      h.listed = h.online = false;
      view.rerender(<RemoteBotSessionView />);
    }
    act(() => { unresponsiveDevicesStore.apply('home', false); });
    expect(screen.getByText('bots.remote.preparing')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(screen.getByText('bots.sessionLoadFailedDescription')).toBeTruthy();
    act(() => screen.getByRole('button', { name: 'bots.retry' }).click());
    expect(h.retryRoster.mock.calls).toEqual([['home']]);
    expect(h.invoke).not.toHaveBeenCalled();

    const defaultInvoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 4_000));
      return defaultInvoke(...args);
    });
    h.listed = h.online = true;
    view.rerender(<RemoteBotSessionView />);
    expect(screen.getByText('ccAgent.common.loading')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(7_000); });
    expect(screen.getByText('ccAgent.common.loading')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['online-listed', 'online-missing', 'unknown-listed'] as const)('recovers from a roster timeout: %s', async scenario => {
  h.listed = scenario !== 'online-missing';
  h.online = false;
  if (scenario === 'unknown-listed') h.connectionKnown = false;
  else h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  vi.useFakeTimers();
  try {
    if (scenario === 'unknown-listed') act(() => emitRelayStatus({ status: 'connecting' }));
    const view = render(<RemoteBotSessionView />);
    if (scenario === 'unknown-listed') {
      expect(screen.getByText('ccAgent.sidebar.machineSwitcher.connecting')).toBeTruthy();
      act(() => { vi.advanceTimersByTime(FIRST_CONNECTION_WINDOW_MS); });
    }
    act(() => { vi.advanceTimersByTime(29_999); });
    expect(screen.getByText('bots.remote.preparing')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.getByText('bots.sessionLoadFailedDescription')).toBeTruthy();
    expect(h.cloudView).not.toHaveBeenCalled();
    act(() => screen.getByRole('button', { name: 'bots.retry' }).click());
    expect(h.retryDirectory).toHaveBeenCalledTimes(scenario === 'unknown-listed' ? 1 : 0);
    expect(h.retryRoster.mock.calls).toEqual(scenario === 'unknown-listed' ? [] : [['home']]);
    expect(screen.getByText('bots.remote.preparing')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(screen.getByRole('button', { name: 'bots.retry' })).toBeTruthy();
    h.listed = h.online = true;
    h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
    await act(async () => view.rerender(<RemoteBotSessionView />));
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view.mock.lastCall?.[0]).toMatchObject({ sessionIdProp: 'new-canonical', readOnly: false });
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the preparation copy inside the window when the directory already confirms the home online', () => {
  h.online = false;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  act(() => emitRelayStatus({ status: 'connecting' }));
  render(<RemoteBotSessionView />);
  expect(screen.getByText('bots.remote.preparing')).toBeTruthy();
  expect(screen.queryByText('ccAgent.sidebar.machineSwitcher.connecting')).toBeNull();
  expect(h.cloudView).not.toHaveBeenCalled();
});

it('returns to canonical remote chat when the missing target row recovers', async () => {
  h.listed = false;
  h.deviceListStatus = 'ready';
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home',
      homeDevice: { deviceId: 'home', name: 'Home', online: true, isSelf: false, remoteControlEnabled: true } }] };
  const view = render(<RemoteBotSessionView />);
  expect(screen.queryByText('cloud-offline-view')).toBeNull();
  h.listed = true;
  view.rerender(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false,
    sessionIdProp: 'new-canonical', botIdentity: expect.objectContaining({ canonicalChat: true }) }));
});

it('shows the cloud conversation when the missing target row is explicitly offline', async () => {
  h.listed = false;
  h.deviceListStatus = 'ready';
  h.devices = [{ deviceId: 'home', online: false, remoteControlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  render(<RemoteBotSessionView />);
  await screen.findByText('cloud-offline-view');
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ controlOff: false }));
});

it('reads "control off" from the live device list, so a stale snapshot neither hides it nor invents it', async () => {
  h.listed = false;
  const home = { deviceId: 'home', name: 'Home', online: false, isSelf: false };
  const actor = { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home', homeDevice: home };
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [actor] };
  const { rerender } = render(<RemoteBotSessionView />);
  await screen.findByText('cloud-offline-view');
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: false }];
  rerender(<RemoteBotSessionView />);
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ controlOff: true }));
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true }];
  rerender(<RemoteBotSessionView />);
  expect(screen.queryByText('cloud-offline-view')).toBeNull();
  h.devices = [{ deviceId: 'home', online: false, remoteControlEnabled: false }];
  rerender(<RemoteBotSessionView />);
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ controlOff: false }));
});

function remotePane(setCompanionVerificationPending: (pending: boolean) => void, focused = true) {
  return <SplitPaneFocusContext.Provider value={focused}>
    <TabGroupHostProvider value={{
      sessionId: null, workdir: '', remoteHostId: null, isMac: true, sidebarCollapsed: false,
      hasRailChromeActions: false, setCompanionVerificationPending,
    }}><RemoteBotSessionView /></TabGroupHostProvider>
  </SplitPaneFocusContext.Provider>;
}

it.each([false, true])('holds the dock before the first remote read until verification completes (cached=%s)', async cached => {
  h.cached = cached;
  const pending = vi.fn();
  const invoke = h.invoke.getMockImplementation()!;
  let finish!: () => void;
  h.invoke.mockImplementationOnce((...args) => new Promise(resolve => {
    finish = () => resolve(invoke(...args));
  }));
  render(remotePane(pending));
  expect(pending.mock.calls).toEqual([[true]]);
  expect(pending).toHaveBeenCalledBefore(h.invoke);
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
  if (cached) expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
  else expect(h.view).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(pending.mock.calls).toEqual([[true], [false]]);
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ sessionIdProp: 'new-canonical', readOnly: false }));
  expect(h.noteFocus).toHaveBeenLastCalledWith('new-canonical');
});

it('releases the dock on disconnect and unmount even if verification never settles', () => {
  h.invoke.mockImplementation(() => new Promise(() => {}));
  const pending = vi.fn();
  const view = render(remotePane(pending));
  expect(pending).toHaveBeenLastCalledWith(true);
  h.online = false;
  view.rerender(remotePane(pending));
  expect(pending).toHaveBeenLastCalledWith(false);
  h.online = true;
  view.rerender(remotePane(pending));
  expect(pending).toHaveBeenLastCalledWith(true);
  view.unmount();
  expect(pending).toHaveBeenLastCalledWith(false);
});

it('ignores a late rejection from the previous route and releases the dock on task redirect', async () => {
  const invoke = h.invoke.getMockImplementation()!;
  let rejectFirst!: (error: Error) => void;
  let finishSecond!: () => void;
  h.invoke.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
    .mockImplementationOnce((...args) => new Promise(resolve => { finishSecond = () => resolve(invoke(...args)); }));
  const pending = vi.fn();
  const view = render(remotePane(pending));
  h.requestedSessionId = h.rosterSessionId;
  view.rerender(remotePane(pending));
  await act(async () => rejectFirst(new Error('stale')));
  expect(pending).toHaveBeenLastCalledWith(true);
  await act(async () => finishSecond());
  expect(screen.getByText('original-task')).toBeTruthy();
  expect(pending).toHaveBeenLastCalledWith(false);
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
});

it('retains the dock only for the focused pane while the remote chat is read-only pending verification', async () => {
  h.cached = true;
  const pending = vi.fn();
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const invoke = h.invoke.getMockImplementation()!;
  h.invoke.mockImplementationOnce(async (...args) => {
    await wait;
    return invoke(...args);
  });
  const view = render(remotePane(pending, false));
  expect(pending).not.toHaveBeenCalled();
  view.rerender(remotePane(pending));
  expect(pending).toHaveBeenLastCalledWith(true);
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
  view.rerender(remotePane(pending, false));
  expect(pending).toHaveBeenLastCalledWith(false);
  view.rerender(remotePane(pending));
  expect(pending).toHaveBeenLastCalledWith(true);
  await act(async () => { finish(); });
  await waitFor(() => expect(h.noteFocus).toHaveBeenLastCalledWith('new-canonical'));
  expect(pending).toHaveBeenLastCalledWith(false);
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
});

it('does not retain a dock for a cached offline companion', () => {
  h.cached = true;
  h.online = false;
  const pending = vi.fn();
  render(remotePane(pending));
  expect(pending).not.toHaveBeenCalled();
  expect(h.noteFocus).toHaveBeenLastCalledWith(null);
});

it.each(['missing', 'ACCESS_REVOKED'])('mounts the cached remote task read-only and closes it on %s', async rejection => {
  h.cached = true;
  let finish!: (value: unknown) => void;
  let fail!: (error: Error) => void;
  h.invoke.mockImplementation(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
  const pending = vi.fn();
  render(remotePane(pending));
  expect(pending).toHaveBeenLastCalledWith(true);
  expect(screen.getByText('remote-conversation')).toBeTruthy();
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ sessionIdProp: 'old-canonical', readOnly: true,
    botIdentity: expect.objectContaining({ canonicalChat: false }) }));
  await act(async () => {
    if (rejection === 'missing') finish(null);
    else fail(Object.assign(new Error('revoked'), { code: rejection }));
  });
  expect(pending).toHaveBeenLastCalledWith(false);
  expect(screen.queryByText('remote-conversation')).toBeNull();
});

it.each(['remote', 'local'])('rebinds a migrated companion from a %s origin after verifying the new home', async origin => {
  h.localOrigin = origin === 'local';
  h.existingOrigin = h.localOrigin ? undefined : 'old-mac';
  h.cloud = {
    enabled: true, selfDeviceId: 'this-mac', humanActorId: 'human', demotedBotIds: [],
    actors: [{ id: 'actor', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }],
  };
  h.canRebind.mockReturnValue(true);
  h.rebind.mockReturnValue(true);
  h.invoke.mockImplementation(async (_device, channel) => {
    if (channel === 'maker:remote-resources:get') {
      return {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
        display: { title: 'Writer' },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'old-canonical' } }],
      };
    }
    expect(h.pin).not.toHaveBeenCalled();
    return { id: 'old-canonical', source: 'bot', status: 'active' };
  });
  render(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  expect(h.canRebind).toHaveBeenCalledWith('old-canonical', 'home');
  expect(h.rebind).toHaveBeenCalledWith(
    'home',
    'Home',
    expect.objectContaining({ id: 'old-canonical', source: 'bot', status: 'active' }),
    { merge: true, companionId: 'writer' },
  );
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({
    sessionIdProp: 'old-canonical',
    readOnly: false,
  }));
});

it('rejects a conflicting non-bot session owner without reading or rebinding', async () => {
  h.existingOrigin = 'old-mac';
  h.canRebind.mockReturnValue(false);
  h.invoke.mockImplementation(async (_device, channel) => {
    if (channel === 'maker:remote-resources:get') {
      return {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
        display: { title: 'Writer' },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'old-canonical' } }],
      };
    }
    throw new Error('must not read session detail for rejected conflict');
  });
  render(<RemoteBotSessionView />);
  await screen.findByText('bots.sessionLoadFailedDescription');
  expect(h.canRebind).toHaveBeenCalledWith('old-canonical', 'home');
  expect(h.rebind).not.toHaveBeenCalled();
  expect(h.pin).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
});

it('redirects an offline former companion route to the unique online migrated copy when cloud is disabled', () => {
  h.online = false;
  h.extraBots = [{
    id: 'writer',
    deviceId: 'new-mini',
    deviceName: 'New Mini',
    name: 'Writer',
    avatar: '',
    avatarColor: '',
    sessionId: 'old-canonical',
    online: true,
    connectionKnown: true,
  }];
  render(<RemoteBotSessionView />);
  expect(h.navigate).toHaveBeenLastCalledWith({
    to: '/bots/remote/new-mini/writer?keep=1',
    state: { searchJump: { messageClientId: 'reply' } },
    replace: true,
  });
});

it('redirects a stale remote route to the local companion when cloud confirms it already runs here', () => {
  h.online = false;
  h.cloud = {
    enabled: true,
    selfDeviceId: 'desk',
    humanActorId: 'human',
    demotedBotIds: [],
    actors: [{ id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'desk' }],
  };
  render(<RemoteBotSessionView />);
  expect(h.navigate).toHaveBeenLastCalledWith({ to: '/bots/writer', replace: true });
});

it('shows cloud recovery when the companion home device is unresponsive while its directory row still says online', async () => {
  h.online = false;
  h.connectionKnown = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  unresponsiveDevicesStore.apply('home', true);
  render(<RemoteBotSessionView />);
  expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
  expect(h.cloudView).toHaveBeenLastCalledWith(expect.objectContaining({ botId: 'writer', deviceId: 'home' }));
});

it('shows cloud recovery when reading the companion fails because the home device is unreachable', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  h.invoke.mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device home is unresponsive'));
  render(<RemoteBotSessionView />);
  expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
  expect(screen.queryByText('bots.sessionLoadFailedDescription')).toBeNull();
});

it('returns to chat after the companion home becomes responsive again', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  unresponsiveDevicesStore.apply('home', true);
  render(<RemoteBotSessionView />);
  expect(await screen.findByText('cloud-offline-view')).toBeTruthy();
  expect(h.invoke).not.toHaveBeenCalled();
  act(() => { unresponsiveDevicesStore.apply('home', false); });
  expect(await screen.findByText('remote-conversation')).toBeTruthy();
  expect(h.invoke).toHaveBeenCalled();
});

it('leaves cloud recovery and opens chat after a transient unreachable read error recovers', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  h.invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
  vi.useFakeTimers();
  try {
    render(<RemoteBotSessionView />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('cloud-offline-view')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  } finally {
    vi.useRealTimers();
  }
});

it('keeps an open chat through a transient unreachable read error and returns it writable after retry', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const { rerender } = render(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  const invoke = h.invoke.getMockImplementation()!;
  h.invoke.mockImplementation(async (device, channel, args) => {
    if (device === 'home' && channel === 'maker:remote-resources:get') {
      h.invoke.mockImplementation(invoke);
      throw new Error('[DEVICE_LINK_TIMEOUT] timed out');
    }
    return invoke(device, channel, args);
  });
  vi.useFakeTimers();
  try {
    h.rosterSessionId = 'new-canonical';
    rerender(<RemoteBotSessionView />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.cloudView).not.toHaveBeenCalled();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
    expect(h.cloudView).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('moves an open chat to cloud recovery when the home stays unreachable and returns after a later retry succeeds', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const { rerender } = render(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  const invoke = h.invoke.getMockImplementation()!;
  h.invoke.mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device home is unresponsive'));
  vi.useFakeTimers();
  try {
    h.rosterSessionId = 'new-canonical';
    rerender(<RemoteBotSessionView />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_HOME_GRACE_MS); });
    expect(screen.getByText('cloud-offline-view')).toBeTruthy();
    h.invoke.mockImplementation(invoke);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  } finally {
    vi.useRealTimers();
  }
});

it('preserves the original task when reading it fails because the home is unreachable', async () => {
  h.requestedSessionId = 'old-canonical';
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  h.invoke.mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device home is unresponsive'));
  render(<RemoteBotSessionView />);
  expect(await screen.findByText('original-task')).toBeTruthy();
  expect(h.navigate).toHaveBeenLastCalledWith({
    to: '/cc-agent/old-canonical?keep=1&device=home',
    state: { searchJump: { messageClientId: 'reply' } }, replace: true,
  });
  expect(h.cloudView).not.toHaveBeenCalled();
  expect(h.view).not.toHaveBeenCalled();
});

it('preserves the original task when the companion home is unresponsive while the task route is open', async () => {
  h.requestedSessionId = 'old-canonical';
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  unresponsiveDevicesStore.apply('home', true);
  render(<RemoteBotSessionView />);
  expect(await screen.findByText('original-task')).toBeTruthy();
  expect(h.navigate).toHaveBeenLastCalledWith({
    to: '/cc-agent/old-canonical?keep=1&device=home',
    state: { searchJump: { messageClientId: 'reply' } }, replace: true,
  });
  expect(h.cloudView).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});

it.each(['recovers', 'stays unresponsive'])('keeps a validated cloud task chat during the grace period when the home %s', async outcome => {
  h.requestedSessionId = 'new-canonical';
  h.rosterSessionId = 'new-canonical';
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  render(<RemoteBotSessionView />);
  const conversation = await screen.findByText('remote-conversation');
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  vi.useFakeTimers();
  try {
    act(() => { unresponsiveDevicesStore.apply('home', true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_HOME_GRACE_MS - 1); });
    expect(screen.getByText('remote-conversation')).toBe(conversation);
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
    expect(h.navigate).not.toHaveBeenCalled();
    if (outcome === 'recovers') {
      act(() => { unresponsiveDevicesStore.apply('home', false); });
      await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_HOME_GRACE_MS); });
      expect(screen.getByText('remote-conversation')).toBe(conversation);
      expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
      expect(h.navigate).not.toHaveBeenCalled();
    } else {
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(screen.getByText('original-task')).toBeTruthy();
      expect(h.navigate).toHaveBeenLastCalledWith({
        to: '/cc-agent/new-canonical?keep=1&device=home',
        state: { searchJump: { messageClientId: 'reply' } }, replace: true,
      });
    }
    expect(h.cloudView).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps a validated cloud task chat during grace when the recovery read times out and recovers on retry', async () => {
  h.requestedSessionId = 'new-canonical';
  h.rosterSessionId = 'new-canonical';
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  render(<RemoteBotSessionView />);
  const conversation = await screen.findByText('remote-conversation');
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  const defaultInvoke = h.invoke.getMockImplementation()!;
  let resourceAttempts = 0;
  h.invoke.mockImplementation((device, channel, args) => {
    if (channel === 'maker:remote-resources:get') {
      resourceAttempts += 1;
      if (resourceAttempts === 1) return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
    }
    return defaultInvoke(device, channel, args);
  });
  vi.useFakeTimers();
  try {
    act(() => { unresponsiveDevicesStore.apply('home', true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByText('remote-conversation')).toBe(conversation);
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
    expect(h.navigate).not.toHaveBeenCalled();

    act(() => { unresponsiveDevicesStore.apply('home', false); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(resourceAttempts).toBe(1);
    expect(screen.getByText('remote-conversation')).toBe(conversation);
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
    expect(h.navigate).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(resourceAttempts).toBe(2);
    expect(screen.getByText('remote-conversation')).toBe(conversation);
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.cloudView).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('keeps a validated cloud task chat during grace when the home turns unresponsive again mid-recovery and redirects at the original deadline', async () => {
  h.requestedSessionId = 'new-canonical';
  h.rosterSessionId = 'new-canonical';
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  render(<RemoteBotSessionView />);
  const conversation = await screen.findByText('remote-conversation');
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  h.invoke.mockImplementation(() => new Promise(() => undefined));
  vi.useFakeTimers();
  try {
    act(() => { unresponsiveDevicesStore.apply('home', true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByText('remote-conversation')).toBe(conversation);
    expect(h.navigate).not.toHaveBeenCalled();

    act(() => { unresponsiveDevicesStore.apply('home', false); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    act(() => { unresponsiveDevicesStore.apply('home', true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('remote-conversation')).toBe(conversation);
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
    expect(h.navigate).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_HOME_GRACE_MS - 4_001); });
    expect(screen.getByText('remote-conversation')).toBe(conversation);
    expect(h.navigate).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByText('original-task')).toBeTruthy();
    expect(h.navigate).toHaveBeenLastCalledWith({
      to: '/cc-agent/new-canonical?keep=1&device=home',
      state: { searchJump: { messageClientId: 'reply' } }, replace: true,
    });
    expect(h.cloudView).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('redirects a validated cloud task chat at the original grace deadline when recovery reads keep timing out', async () => {
  h.requestedSessionId = 'new-canonical';
  h.rosterSessionId = 'new-canonical';
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  render(<RemoteBotSessionView />);
  const conversation = await screen.findByText('remote-conversation');
  h.invoke.mockRejectedValue(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
  vi.useFakeTimers();
  try {
    act(() => { unresponsiveDevicesStore.apply('home', true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    act(() => { unresponsiveDevicesStore.apply('home', false); });
    await act(async () => { await vi.advanceTimersByTimeAsync(CLOUD_HOME_GRACE_MS - 3_001); });
    expect(screen.getByText('remote-conversation')).toBe(conversation);
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: true }));
    expect(h.navigate).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByText('original-task')).toBeTruthy();
    expect(h.navigate).toHaveBeenLastCalledWith({
      to: '/cc-agent/new-canonical?keep=1&device=home',
      state: { searchJump: { messageClientId: 'reply' } }, replace: true,
    });
    expect(h.cloudView).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['offline', 'revoked'])('redirects a validated cloud task chat immediately when the home becomes %s during grace', async reason => {
  h.requestedSessionId = 'new-canonical';
  h.rosterSessionId = 'new-canonical';
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const { rerender } = render(<RemoteBotSessionView />);
  await screen.findByText('remote-conversation');
  vi.useFakeTimers();
  try {
    act(() => { unresponsiveDevicesStore.apply('home', true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.navigate).not.toHaveBeenCalled();

    if (reason === 'offline') {
      h.online = false;
      rerender(<RemoteBotSessionView />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    } else {
      h.invoke.mockRejectedValueOnce(Object.assign(new Error('revoked'), { code: 'ACCESS_REVOKED' }));
      act(() => { unresponsiveDevicesStore.apply('home', false); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    }

    expect(screen.getByText('original-task')).toBeTruthy();
    expect(h.navigate).toHaveBeenLastCalledWith({
      to: '/cc-agent/new-canonical?keep=1&device=home',
      state: { searchJump: { messageClientId: 'reply' } }, replace: true,
    });
    expect(h.cloudView).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('waits for an in-flight unreachable retry to settle before scheduling the next retry', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const defaultInvoke = h.invoke.getMockImplementation()!;
  let rejectSecond!: (error: Error) => void;
  let resolveThird!: (value: unknown) => void;
  let resourceAttempt = 0;
  h.invoke.mockImplementation((device, channel, args) => {
    if (channel === 'maker:remote-resources:get') {
      resourceAttempt += 1;
      if (resourceAttempt === 1) return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
      if (resourceAttempt === 2) return new Promise((_, reject) => { rejectSecond = reject; });
      if (resourceAttempt === 3) return new Promise((resolve) => { resolveThird = resolve; });
    }
    return defaultInvoke(device, channel, args);
  });
  vi.useFakeTimers();
  try {
    render(<RemoteBotSessionView />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('cloud-offline-view')).toBeTruthy();
    expect(resourceAttempt).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(resourceAttempt).toBe(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(resourceAttempt).toBe(2);

    await act(async () => {
      rejectSecond(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(resourceAttempt).toBe(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(resourceAttempt).toBe(3);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(resourceAttempt).toBe(3);

    await act(async () => {
      resolveThird({
        ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
        display: { title: 'Writer' },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'new-canonical' } }],
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  } finally {
    vi.useRealTimers();
  }
});

it('does not interrupt a recovery read with the unreachable retry timer when the home becomes responsive again', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const defaultInvoke = h.invoke.getMockImplementation()!;
  let resolveRecovery!: (value: unknown) => void;
  let resourceAttempt = 0;
  h.invoke.mockImplementation((device, channel, args) => {
    if (channel === 'maker:remote-resources:get') {
      resourceAttempt += 1;
      if (resourceAttempt === 1) return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
      if (resourceAttempt === 2) return new Promise((resolve) => { resolveRecovery = resolve; });
    }
    return defaultInvoke(device, channel, args);
  });
  vi.useFakeTimers();
  try {
    render(<RemoteBotSessionView />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('cloud-offline-view')).toBeTruthy();
    expect(resourceAttempt).toBe(1);

    act(() => { unresponsiveDevicesStore.apply('home', true); });
    act(() => { unresponsiveDevicesStore.apply('home', false); });
    expect(resourceAttempt).toBe(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(resourceAttempt).toBe(2);

    await act(async () => {
      resolveRecovery({
        ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
        display: { title: 'Writer' },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'new-canonical' } }],
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  } finally {
    vi.useRealTimers();
  }
});

it('pauses unreachable retries while the window is hidden and resumes when shown', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  let notifyWindowHidden: ((hidden: boolean) => void) | null = null;
  (window.electronAPI as unknown as {
    onWindowHiddenChange?: (cb: (hidden: boolean) => void) => () => void;
  }).onWindowHiddenChange = (cb) => {
    notifyWindowHidden = cb;
    return () => {
      if (notifyWindowHidden === cb) notifyWindowHidden = null;
    };
  };
  let visibilityState: DocumentVisibilityState = 'visible';
  const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState);
  h.invoke.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
  vi.useFakeTimers();
  try {
    render(<RemoteBotSessionView />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('cloud-offline-view')).toBeTruthy();
    expect(h.invoke).toHaveBeenCalledTimes(1);

    act(() => { notifyWindowHidden?.(true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(h.invoke).toHaveBeenCalledTimes(1);

    act(() => { notifyWindowHidden?.(false); });
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
    expect(h.invoke).toHaveBeenCalledTimes(1);

    act(() => {
      visibilityState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(h.invoke).toHaveBeenCalledTimes(1);

    act(() => {
      visibilityState = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  } finally {
    visibilitySpy.mockRestore();
    vi.useRealTimers();
  }
});

it('keeps cloud recovery mounted until local-db:sessions:get finishes during an unreachable retry', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const defaultInvoke = h.invoke.getMockImplementation()!;
  let rejectSessionRead!: (error: Error) => void;
  let resourceAttempt = 0;
  let sessionAttempt = 0;
  h.invoke.mockImplementation((device, channel, args) => {
    if (channel === 'maker:remote-resources:get') {
      resourceAttempt += 1;
      if (resourceAttempt === 1) return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
    }
    if (channel === 'local-db:sessions:get') {
      sessionAttempt += 1;
      if (sessionAttempt === 1) return new Promise((_, reject) => { rejectSessionRead = reject; });
    }
    return defaultInvoke(device, channel, args);
  });
  vi.useFakeTimers();
  try {
    render(<RemoteBotSessionView />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const offlineNode = screen.getByText('cloud-offline-view');
    expect(offlineNode.isConnected).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(resourceAttempt).toBe(2);
    expect(sessionAttempt).toBe(1);
    expect(screen.getByText('cloud-offline-view')).toBe(offlineNode);
    expect(offlineNode.isConnected).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(resourceAttempt).toBe(2);
    expect(offlineNode.isConnected).toBe(true);

    await act(async () => {
      rejectSessionRead(new Error('[DEVICE_LINK_TIMEOUT] session read timed out'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('cloud-offline-view')).toBe(offlineNode);
    expect(offlineNode.isConnected).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  } finally {
    vi.useRealTimers();
  }
});

it('keeps store-driven cloud recovery mounted until validation completes after the home responds again', async () => {
  h.online = true;
  h.devices = [{ deviceId: 'home', online: true, remoteControlEnabled: true, controlEnabled: true }];
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [], actors: [
    { id: 'a-writer', externalId: 'writer', name: 'Writer', avatar: null, homeDeviceId: 'home' }] };
  const defaultInvoke = h.invoke.getMockImplementation()!;
  let resolveResource!: (value: unknown) => void;
  let rejectSession!: (error: Error) => void;
  let resourceAttempt = 0;
  let sessionAttempt = 0;
  h.invoke.mockImplementation((device, channel, args) => {
    if (channel === 'maker:remote-resources:get') {
      resourceAttempt += 1;
      if (resourceAttempt === 1) return new Promise((resolve) => { resolveResource = resolve; });
    }
    if (channel === 'local-db:sessions:get') {
      sessionAttempt += 1;
      if (sessionAttempt === 1) return new Promise((_, reject) => { rejectSession = reject; });
    }
    return defaultInvoke(device, channel, args);
  });
  unresponsiveDevicesStore.apply('home', true);
  vi.useFakeTimers();
  try {
    render(<RemoteBotSessionView />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const offlineNode = screen.getByText('cloud-offline-view');
    expect(offlineNode.isConnected).toBe(true);
    expect(resourceAttempt).toBe(0);

    act(() => { unresponsiveDevicesStore.apply('home', false); });
    expect(resourceAttempt).toBe(1);
    expect(screen.getByText('cloud-offline-view')).toBe(offlineNode);
    expect(offlineNode.isConnected).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(resourceAttempt).toBe(1);
    expect(offlineNode.isConnected).toBe(true);

    await act(async () => {
      resolveResource({
        ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
        display: { title: 'Writer' },
        links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'new-canonical' } }],
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(sessionAttempt).toBe(1);
    expect(screen.getByText('cloud-offline-view')).toBe(offlineNode);
    expect(offlineNode.isConnected).toBe(true);

    await act(async () => {
      rejectSession(new Error('[DEVICE_LINK_TIMEOUT] session read timed out'));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('cloud-offline-view')).toBe(offlineNode);
    expect(offlineNode.isConnected).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  } finally {
    vi.useRealTimers();
  }
});

it.each([undefined, 'new-canonical'])('ignores unresponsive changes for an open non-cloud companion route (requestedSessionId=%s)', async requestedSessionId => {
  h.online = true;
  h.rosterSessionId = 'new-canonical';
  h.requestedSessionId = requestedSessionId;
  render(<RemoteBotSessionView />);
  await waitFor(() => {
    expect(h.invoke).toHaveBeenCalledWith('home', 'local-db:bots:get', ['writer']);
    expect(screen.getByText('remote-conversation')).toBeTruthy();
  });
  expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
  const initialInvokeCount = h.invoke.mock.calls.length;
  h.invoke.mockRejectedValue(new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device home is unresponsive'));
  vi.useFakeTimers();
  try {
    act(() => { unresponsiveDevicesStore.apply('home', true); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
    expect(h.invoke).toHaveBeenCalledTimes(initialInvokeCount);
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.cloudView).not.toHaveBeenCalled();

    act(() => { unresponsiveDevicesStore.apply('home', false); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('remote-conversation')).toBeTruthy();
    expect(h.view).toHaveBeenLastCalledWith(expect.objectContaining({ readOnly: false }));
    expect(h.invoke).toHaveBeenCalledTimes(initialInvokeCount);
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.cloudView).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
