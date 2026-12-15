// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { RightSidebarHostProvider, type RightSidebarHostBridge } from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { _resetStore, getBucket, patchTabState } from '@/features/right-sidebar/store';
import { hydrateDmThreadTabState } from '../botGroupSidebarSession';
import { setRemoteBotsSnapshot } from '../remoteBotsSnapshot';

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  i18n: { language: 'en' },
  emptySnapshot: { messages: [] as Array<{ clientId: string; role: 'user' | 'assistant'; content: string; createdAt?: string }> },
  invoke: vi.fn(),
  localList: vi.fn(),
  localEnsure: vi.fn(),
  localAround: vi.fn(),
  remotePushes: new Set<(push: { deviceId: string; channel: string; payload: unknown }, stamp?: unknown) => void>(),
  relayStatusListeners: new Set<(state: { status: 'stopped' | 'connecting' | 'online' }) => void>(),
  peerReopenedListeners: new Set<(payload: { deviceId: string }) => void>(),
  snapshots: new Map<string, { messages: Array<{ clientId: string; role: 'user' | 'assistant'; content: string; createdAt?: string }> }>(),
  running: new Map<string, { isRunning?: boolean }>(),
  online: true,
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t, i18n: h.i18n }), initReactI18next: { type: '3rdParty', init: () => {} } }));
vi.mock('@/lib/messageService', () => ({ aroundClientId: h.localAround }));
vi.mock('@/lib/makerChatStore', () => ({
  mapServerMessages: (rows: unknown[]) => rows,
  makerChatStore: { getSnapshot: (sessionId: string) => h.snapshots.get(sessionId) ?? h.emptySnapshot, subscribe: () => () => {}, subscribeAll: () => () => {}, getRunningSnapshot: () => h.running },
}));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => false }));
vi.mock('@/lib/sidebarTabWindow', () => ({ isSidebarTabWindow: () => false }));
vi.mock('@/lib/sidebarTabWindowState', () => ({ ensureSidebarTabWindowsStateReady: async () => undefined, findPoppedOutTabIdByTopicKey: () => null, isTabPoppedOut: () => false }));
vi.mock('../botStore', () => ({
  ensureBotProfilesLoaded: vi.fn(async () => []), hasLoadedBotProfiles: () => true,
  useBotProfiles: () => [{ id: 'local-bot', name: 'Local Only', status: 'active', enabled: true, sessions: [] }], useBotProfilesLoadState: () => 'ready',
}));
vi.mock('../companionCloudStore', () => ({
  useCompanionCloud: () => ({ enabled: false, selfDeviceId: null, humanActorId: null, actors: [], demotedBotIds: [] }),
  companionCloudApi: () => ({ getCompanionCloudState: vi.fn() }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  retryDeviceLinkDeviceList: vi.fn(), useDeviceLinkDeviceList: () => null,
  useDeviceLinkDeviceListRequestState: () => ({ status: 'ready', error: null }), useDeviceLinkDeviceListAuthoritative: () => true,
}));
vi.mock('../useRemoteBots', () => ({ markRemoteBotRead: vi.fn(), readRemoteBots: () => [], retryRemoteBotRoster: vi.fn(), useRemoteBots: () => [remoteBotRow(h.online)] }));
vi.mock('../botReadState', () => ({ botDmThreadReadKey: (id: string) => `dm-thread:${id}`, markBotRead: vi.fn(), isBotDmThreadUnread: () => false, subscribeBotReadState: () => () => {} }));
vi.mock('../BotGroupTimelineItem', () => ({ BotGroupTimelineItem: ({ message }: { message: { content: string } }) => <p data-testid="thread-root-content">{message.content}</p> }));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: (props: Record<string, unknown>) => {
    const sid = props.sessionIdProp as string;
    if (sid === 'remote-canonical') return <MainRemoteChatProbe />;
    return <div data-testid="remote-thread-session" data-session-id={sid} data-device-id={remoteProjectsStore.getSessionDeviceId(sid) ?? ''} data-readonly={String(Boolean(props.readOnly))} data-mentions-count={String(Array.isArray(props.botMentions) ? props.botMentions.length : -1)}>{props.messageStreamHeader as ReactNode}</div>;
  },
}));

import { useBotDmThreadForMessage, useBotDmThreads } from '../botDmThreadsContext';
import { ensureBotDmThread, hydrateRemoteDmThreadSession } from '../botDmThreads';
import { BotDmThreadPanel } from '../BotDmThreadViews';
import { RemoteBotSessionView } from '../RemoteBotSessionView';
import { DmThreadTabBody } from '@/features/right-sidebar/plugins/dm-thread/DmThreadTabBody';

const remoteBotRow = (online: boolean) => ({
  id: 'writer', deviceId: 'home-mac', deviceName: 'Home Mac', name: 'Writer', avatar: 'writer-avatar', avatarColor: '',
  description: '', preview: '', followingSessionIds: [], activityAt: 0, sessionId: 'remote-canonical', online, lastReplyAt: 0,
});
const makeSession = (id: string, title: string): Session => ({
  id, title, source: 'bot', status: 'active', workingDir: '/remote/work', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
} as Session);
const makeTabCtx = (tabId: string, patchState: (patch: unknown) => void = vi.fn()) => ({
  tabId, sessionId: 'remote-canonical', workdir: '', remoteHostId: null, deviceLinkDeviceId: 'home-mac', patchState, onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
});
const sidebarHost: RightSidebarHostBridge = {
  isCollapsed: () => false, isDetached: () => false, subscribeCollapsed: () => () => {}, getVisibleTabId: () => null,
  subscribeVisibleTab: () => () => {}, getTabAvailabilityInput: () => null, setAvailable: vi.fn(), setSessionId: vi.fn(), setWorkdir: vi.fn(),
};
const summaryRow = (replyCount: number) => ({
  sessionId: 'remote-thread-existing', rootSessionId: 'remote-canonical', rootClientId: 'msg-existing',
  replyCount, lastReplyAt: 1700000000000, lastAssistantAt: 1700000000000, createdAt: 1699999999000,
});

function MainRemoteChatProbe() {
  const ctx = useBotDmThreads();
  const existing = useBotDmThreadForMessage('remote-canonical', 'msg-existing');
  const fresh = useBotDmThreadForMessage('remote-canonical', 'msg-new');
  return (
    <div data-testid="main-remote-chat" data-threads-enabled={String(Boolean(ctx))}>
      {existing?.thread ? <button type="button" onClick={existing.open}>{`existing-replies:${existing.thread.replyCount}`}</button> : null}
      {fresh ? <button type="button" onClick={fresh.open}>start-new-thread</button> : null}
    </div>
  );
}

let ownerCounter = 0;
function renderRemoteRoute(withSidebarHost = false) {
  const tree = <MemoryRouter initialEntries={['/bots/remote/home-mac/writer']}><Routes><Route path="/bots/remote/:deviceId/:botId" element={<RemoteBotSessionView />} /></Routes></MemoryRouter>;
  return render(withSidebarHost ? <RightSidebarHostProvider value={sidebarHost}>{tree}</RightSidebarHostProvider> : tree);
}

beforeEach(() => {
  setDataOwnerGeneration(`remote-dm-owner-${++ownerCounter}`, ownerCounter);
  setRemoteBotsSnapshot([remoteBotRow(true)]);
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  __resetStickySessionOriginForTest();
  _resetStore();
  h.online = true;
  h.remotePushes.clear();
  h.relayStatusListeners.clear();
  h.peerReopenedListeners.clear();
  h.snapshots.clear();
  h.snapshots.set('remote-canonical', { messages: [{ clientId: 'msg-new', role: 'user', content: 'New root message', createdAt: '2026-12-01T00:00:00Z' }] });
  h.localList.mockReset().mockResolvedValue([]);
  h.localEnsure.mockReset().mockResolvedValue({ ok: true, sessionId: 'local-should-not-happen', created: true });
  h.localAround.mockReset().mockResolvedValue([]);
  h.invoke.mockReset().mockImplementation(async (_device: string, channel: string, args: unknown[]) => {
    if (channel === 'maker:remote-resources:get') return { ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' }, display: { title: 'Writer' }, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'remote-canonical' } }] };
    if (channel === 'local-db:sessions:get') return ['remote-canonical', 'remote-thread-new', 'remote-thread-existing'].includes(args[0] as string) ? makeSession(args[0] as string, args[0] as string) : null;
    if (channel === 'local-db:bots:get') return { id: 'writer', name: 'Writer', dmThreadsSupported: true, canonicalSessionId: 'remote-canonical', sessions: [{ id: 'remote-thread-existing', role: 'thread', status: 'active', threadRoot: { rootSessionId: 'remote-canonical', rootClientId: 'msg-existing' } }] };
    if (channel === 'local-db:bots:dm-thread:list') return [summaryRow(2)];
    if (channel === 'local-db:bots:dm-thread:ensure') {
      const body = args[0] as { rootClientId: string };
      return { ok: true, sessionId: body.rootClientId === 'msg-existing' ? 'remote-thread-existing' : 'remote-thread-new', created: body.rootClientId !== 'msg-existing' };
    }
    if (channel === 'local-db:messages:around-client-id') return [{ clientId: 'msg-existing', role: 'assistant', content: 'Fetched remote root', createdAt: '2026-12-01T00:00:00Z' }];
    return null;
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true, writable: true,
    value: {
      ghosts: { noteSessionFocused: vi.fn() },
      localDb: { bots: { dmThread: { list: h.localList, ensure: h.localEnsure } }, messages: { aroundClientId: h.localAround, onCreated: () => () => {} } },
      deviceLink: {
        invoke: h.invoke, getState: async () => ({ linkStatus: 'online' }),
        onStatusChanged: (fn: (s: { status: 'stopped' | 'connecting' | 'online' }) => void) => { h.relayStatusListeners.add(fn); return () => h.relayStatusListeners.delete(fn); },
        onPeerLinkReopened: (fn: (p: { deviceId: string }) => void) => { h.peerReopenedListeners.add(fn); return () => h.peerReopenedListeners.delete(fn); },
        onRemotePush: (fn: (p: { deviceId: string; channel: string; payload: unknown }, s?: unknown) => void) => { h.remotePushes.add(fn); return () => h.remotePushes.delete(fn); },
      },
    },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  _resetStore();
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  __resetStickySessionOriginForTest();
  vi.unstubAllGlobals();
});

describe('remote companion DM threads', () => {
  it('lists remote threads and opens a new remote thread inline via deviceLink without touching local DB', async () => {
    renderRemoteRoute(false);
    await screen.findByRole('button', { name: 'existing-replies:2' });
    expect(h.invoke).toHaveBeenCalledWith('home-mac', 'local-db:bots:get', ['writer']);
    expect(h.invoke).toHaveBeenCalledWith('home-mac', 'local-db:bots:dm-thread:list', [{ botId: 'writer', rootSessionId: 'remote-canonical' }]);
    expect(h.localList).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'start-new-thread' }));
    const threadEl = await screen.findByTestId('remote-thread-session');
    expect(threadEl.dataset.sessionId).toBe('remote-thread-new');
    expect(threadEl.dataset.deviceId).toBe('home-mac');
    expect(h.invoke).toHaveBeenCalledWith('home-mac', 'local-db:bots:dm-thread:ensure', [{ botId: 'writer', rootSessionId: 'remote-canonical', rootClientId: 'msg-new', title: 'New root message' }]);
    expect(h.invoke).toHaveBeenCalledWith('home-mac', 'local-db:sessions:get', ['remote-thread-new']);
    expect(h.localEnsure).not.toHaveBeenCalled();
    expect(remoteProjectsStore.getSessionDeviceId('remote-thread-new')).toBe('home-mac');
    expect(remoteProjectsStore.getDeviceSessions('home-mac').some(row => row.id === 'remote-thread-new')).toBe(true);
  });

  it('opens remote threads in the native right sidebar tab, hydrates remote session & root, and keeps local bots out of mentions', async () => {
    renderRemoteRoute(true);
    await screen.findByRole('button', { name: 'existing-replies:2' });
    fireEvent.click(screen.getByRole('button', { name: 'start-new-thread' }));

    await waitFor(() => expect(getBucket('remote-canonical').tabs).toHaveLength(1));
    const newTab = getBucket('remote-canonical').tabs[0]!;
    expect(newTab.kind).toBe('dm-thread');
    const newState = hydrateDmThreadTabState(newTab.state);
    expect(newState).toMatchObject({ botId: 'writer', rootSessionId: 'remote-canonical', rootClientId: 'msg-new', deviceId: 'home-mac', deviceName: 'Home Mac', botName: 'Writer' });

    const newCtx = makeTabCtx(newTab.id, patch => { void patchTabState('remote-canonical', newTab.id, prev => ({ ...(prev as Record<string, unknown>), ...(patch as Record<string, unknown>) })); });
    const newTabView = render(<DmThreadTabBody state={newState} ctx={newCtx} />);
    const renderedNew = await newTabView.findByTestId('remote-thread-session');
    expect(renderedNew.dataset.sessionId).toBe('remote-thread-new');
    expect(renderedNew.dataset.deviceId).toBe('home-mac');
    expect(renderedNew.dataset.mentionsCount).toBe('0');
    expect(h.localEnsure).not.toHaveBeenCalled();

    const getNewCallsBefore = h.invoke.mock.calls.filter(c => c[1] === 'local-db:sessions:get' && (c[2] as unknown[])[0] === 'remote-thread-new').length;
    newTabView.rerender(<DmThreadTabBody state={hydrateDmThreadTabState({ ...newState, threadSessionId: 'remote-thread-new' })} ctx={newCtx} />);
    await act(async () => {});
    expect(h.invoke.mock.calls.filter(c => c[1] === 'local-db:sessions:get' && (c[2] as unknown[])[0] === 'remote-thread-new').length).toBe(getNewCallsBefore);
    newTabView.unmount();

    fireEvent.click(screen.getByRole('button', { name: 'existing-replies:2' }));
    await waitFor(() => expect(getBucket('remote-canonical').tabs).toHaveLength(2));
    const existingTab = getBucket('remote-canonical').tabs[1]!;
    const existingState = hydrateDmThreadTabState(existingTab.state);
    expect(existingState.threadSessionId).toBe('remote-thread-existing');
    expect(existingState.deviceId).toBe('home-mac');

    const existingTabView = render(<DmThreadTabBody state={existingState} ctx={makeTabCtx(existingTab.id)} />);
    const renderedExisting = await existingTabView.findByTestId('remote-thread-session');
    expect(renderedExisting.dataset.sessionId).toBe('remote-thread-existing');
    expect(renderedExisting.dataset.deviceId).toBe('home-mac');
    expect(await existingTabView.findByText('Fetched remote root')).toBeTruthy();
    expect(h.invoke).toHaveBeenCalledWith('home-mac', 'local-db:messages:around-client-id', ['remote-canonical', 'msg-existing', { radius: 0 }]);
    expect(h.localAround).not.toHaveBeenCalled();

    h.online = false;
    act(() => setRemoteBotsSnapshot([remoteBotRow(false)]));
    expect(existingTabView.getByTestId('remote-thread-session').dataset.readonly).toBe('true');
  });

  it('hides remote threads cleanly when the host does not advertise dmThreadsSupported, mismatches canonicalSessionId, or goes offline', async () => {
    const baseInvoke = h.invoke.getMockImplementation()!;
    for (const profile of [{ id: 'writer', name: 'Writer', canonicalSessionId: 'remote-canonical' }, { id: 'writer', name: 'Writer', dmThreadsSupported: true, canonicalSessionId: 'different-session' }]) {
      h.invoke.mockClear();
      h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => channel === 'local-db:bots:get' ? profile : baseInvoke(device, channel, args));
      const view = renderRemoteRoute(false);
      await screen.findByTestId('main-remote-chat');
      await waitFor(() => expect(h.invoke).toHaveBeenCalledWith('home-mac', 'local-db:bots:get', ['writer']));
      expect(screen.getByTestId('main-remote-chat').dataset.threadsEnabled).toBe('false');
      expect(screen.queryByRole('button', { name: 'start-new-thread' })).toBeNull();
      expect(screen.queryByText('bots.dmThread.clientUnavailable')).toBeNull();
      expect(h.invoke.mock.calls.some(c => c[1] === 'local-db:bots:dm-thread:list')).toBe(false);
      view.unmount();
    }

    h.invoke.mockClear();
    h.invoke.mockImplementation(baseInvoke);
    h.online = false;
    const offlineView = renderRemoteRoute(false);
    await screen.findByTestId('main-remote-chat');
    expect(screen.getByTestId('main-remote-chat').dataset.threadsEnabled).toBe('false');
    expect(screen.queryByRole('button', { name: 'start-new-thread' })).toBeNull();
    expect(h.invoke.mock.calls.some(c => c[1] === 'local-db:bots:get' || c[1] === 'local-db:bots:dm-thread:list')).toBe(false);
    offlineView.unmount();
    expect(h.remotePushes.size).toBe(0);
    expect(h.peerReopenedListeners.size).toBe(0);
  });

  it('refreshes remote thread summaries on remote message pushes, handles channel-not-allowed, rejects conflicting origins, and cleans up listeners', async () => {
    let replyCount = 2;
    let channelNotAllowed = false;
    const baseInvoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:bots:dm-thread:list') return [summaryRow(replyCount)];
      if (channel === 'local-db:bots:dm-thread:ensure' && channelNotAllowed) throw new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'local-db:bots:dm-thread:ensure' not allowed remotely");
      return baseInvoke(device, channel, args);
    });

    const view = renderRemoteRoute(false);
    await screen.findByRole('button', { name: 'existing-replies:2' });
    expect(h.remotePushes.size).toBe(1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      replyCount = 3;
      await act(async () => { for (const fn of h.remotePushes) fn({ deviceId: 'other-mac', channel: 'local-db:messages:created', payload: { sessionId: 'remote-thread-existing' } }); vi.advanceTimersByTime(120); });
      expect(screen.getByRole('button', { name: 'existing-replies:2' })).toBeTruthy();
      await act(async () => { for (const fn of h.remotePushes) fn({ deviceId: 'home-mac', channel: 'local-db:messages:created', payload: { sessionId: 'remote-thread-existing' } }); vi.advanceTimersByTime(120); });
      expect(screen.getByRole('button', { name: 'existing-replies:3' })).toBeTruthy();
    } finally { vi.useRealTimers(); }

    remoteProjectsStore.pinSessionOrigin('other-mac', 'remote-thread-new');
    fireEvent.click(screen.getByRole('button', { name: 'start-new-thread' }));
    await screen.findByText('bots.dmThread.openFailed');
    expect(screen.queryByTestId('remote-thread-session')).toBeNull();
    expect(remoteProjectsStore.getSessionDeviceId('remote-thread-new')).toBe('other-mac');

    channelNotAllowed = true;
    fireEvent.click(screen.getByRole('button', { name: 'bots.retry' }));
    await screen.findByText('bots.dmThread.clientUnavailable');
    expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();

    view.unmount();
    expect(h.remotePushes.size).toBe(0);
    expect(h.peerReopenedListeners.size).toBe(0);
  });

  it('clears a pending inline open when the remote host disconnects so reconnecting does not leave a stuck spinner', async () => {
    const firstEnsure = Promise.withResolvers<{ ok: true; sessionId: string; created: boolean }>();
    let ensureCalls = 0;
    const baseInvoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:bots:dm-thread:ensure') {
        ensureCalls += 1;
        if (ensureCalls === 1) return firstEnsure.promise;
      }
      return baseInvoke(device, channel, args);
    });

    const view = renderRemoteRoute(false);
    await screen.findByRole('button', { name: 'start-new-thread' });

    fireEvent.click(screen.getByRole('button', { name: 'start-new-thread' }));
    expect(await screen.findByRole('status')).toBeTruthy();
    expect(ensureCalls).toBe(1);

    h.online = false;
    act(() => {
      setRemoteBotsSnapshot([remoteBotRow(false)]);
      view.rerender(<MemoryRouter initialEntries={['/bots/remote/home-mac/writer']}><Routes><Route path="/bots/remote/:deviceId/:botId" element={<RemoteBotSessionView />} /></Routes></MemoryRouter>);
    });
    await waitFor(() => expect(screen.getByTestId('main-remote-chat').dataset.threadsEnabled).toBe('false'));

    h.online = true;
    act(() => {
      setRemoteBotsSnapshot([remoteBotRow(true)]);
      view.rerender(<MemoryRouter initialEntries={['/bots/remote/home-mac/writer']}><Routes><Route path="/bots/remote/:deviceId/:botId" element={<RemoteBotSessionView />} /></Routes></MemoryRouter>);
    });
    await screen.findByRole('button', { name: 'start-new-thread' });

    await act(async () => {
      firstEnsure.resolve({ ok: true, sessionId: 'remote-thread-new', created: true });
    });
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByTestId('remote-thread-session')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'start-new-thread' }));
    const threadEl = await screen.findByTestId('remote-thread-session');
    expect(threadEl.dataset.sessionId).toBe('remote-thread-new');
    expect(ensureCalls).toBe(2);
  });

  it('aborts hydration and avoids mutating remoteProjectsStore when data-owner generation changes while ensure or sessions:get is pending', async () => {
    const pendingEnsure = Promise.withResolvers<{ ok: true; sessionId: string; created: boolean }>();
    const pendingSessionGet = Promise.withResolvers<Session | null>();
    const baseInvoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:bots:dm-thread:ensure') return pendingEnsure.promise;
      if (channel === 'local-db:sessions:get' && args[0] === 'remote-thread-existing') return pendingSessionGet.promise;
      return baseInvoke(device, channel, args);
    });

    const ensurePromise = ensureBotDmThread({
      botId: 'writer',
      rootSessionId: 'remote-canonical',
      rootClientId: 'msg-new',
      title: 'New root message',
      deviceId: 'home-mac',
      deviceName: 'Home Mac',
    });

    setDataOwnerGeneration(`remote-dm-owner-${++ownerCounter}`, ownerCounter);
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPinnedOriginsForTest();

    pendingEnsure.resolve({ ok: true, sessionId: 'remote-thread-new', created: true });
    await expect(ensurePromise).resolves.toEqual({ ok: false });
    expect(h.invoke.mock.calls.some(c => c[1] === 'local-db:sessions:get' && (c[2] as unknown[])[0] === 'remote-thread-new')).toBe(false);
    expect(remoteProjectsStore.getSessionDeviceId('remote-thread-new')).toBeUndefined();
    expect(remoteProjectsStore.getDeviceSessions('home-mac').some(row => row.id === 'remote-thread-new')).toBe(false);

    const hydratePromise = hydrateRemoteDmThreadSession('home-mac', 'Home Mac', 'remote-thread-existing');
    setDataOwnerGeneration(`remote-dm-owner-${++ownerCounter}`, ownerCounter);
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPinnedOriginsForTest();

    pendingSessionGet.resolve(makeSession('remote-thread-existing', 'remote-thread-existing'));
    await expect(hydratePromise).resolves.toBeNull();
    expect(remoteProjectsStore.getSessionDeviceId('remote-thread-existing')).toBeUndefined();
    expect(remoteProjectsStore.getDeviceSessions('home-mac').some(row => row.id === 'remote-thread-existing')).toBe(false);
  });

  it('preserves archived status in remoteProjectsStore when hydrating an archived remote topic session', async () => {
    const baseInvoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:sessions:get' && args[0] === 'remote-thread-archived') {
        return { ...makeSession('remote-thread-archived', 'Archived topic'), status: 'archived' as const };
      }
      return baseInvoke(device, channel, args);
    });

    remoteProjectsStore.mergeDeviceSessions('home-mac', 'Home Mac', [
      makeSession('remote-thread-archived', 'Archived topic'),
    ]);
    const snapshot = await hydrateRemoteDmThreadSession('home-mac', 'Home Mac', 'remote-thread-archived');
    expect(snapshot?.status).toBe('archived');
    const mirrored = remoteProjectsStore.getDeviceSessions('home-mac').find(row => row.id === 'remote-thread-archived');
    expect(mirrored?.status).toBe('archived');
  });

  it('classifies remote IPC NOT_FOUND root reads as missing without retrying while keeping transient errors retryable', async () => {
    let aroundCalls = 0;
    let mode: 'not-found' | 'transient' | 'recover' = 'not-found';
    const baseInvoke = h.invoke.getMockImplementation()!;
    h.invoke.mockImplementation(async (device: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:messages:around-client-id') {
        aroundCalls += 1;
        if (mode === 'not-found') {
          throw new Error("Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] Message not found");
        }
        if (mode === 'transient') {
          throw new Error('temporarily unavailable');
        }
        return [{ clientId: 'msg-transient', role: 'assistant', content: 'Recovered remote root', createdAt: '2026-12-01T00:00:00Z' }];
      }
      return baseInvoke(device, channel, args);
    });

    const notFoundView = render(
      <BotDmThreadPanel
        embedded
        visible
        bot={{ id: 'writer', name: 'Writer' }}
        rootSessionId="remote-canonical"
        rootClientId="msg-deleted"
        deviceId="home-mac"
        state={{ kind: 'ready', sessionId: 'remote-thread-existing' }}
        mentions={[]}
        lastAssistantAt={null}
        onRetry={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(await screen.findByText('bots.dmThread.rootNotLoaded')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.retry' })).toBeNull();
    expect(aroundCalls).toBe(1);
    notFoundView.unmount();

    aroundCalls = 0;
    mode = 'transient';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      render(
        <BotDmThreadPanel
          embedded
          visible
          bot={{ id: 'writer', name: 'Writer' }}
          rootSessionId="remote-canonical"
          rootClientId="msg-transient"
          deviceId="home-mac"
          state={{ kind: 'ready', sessionId: 'remote-thread-existing' }}
          mentions={[]}
          lastAssistantAt={null}
          onRetry={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });
      expect(aroundCalls).toBe(2);
      const retryBtn = screen.getByRole('button', { name: 'bots.retry' });
      mode = 'recover';
      fireEvent.click(retryBtn);
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByText('Recovered remote root')).toBeTruthy();
      expect(aroundCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
