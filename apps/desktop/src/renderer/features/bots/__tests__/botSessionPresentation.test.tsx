// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveBotChatIdentity, type BotChatBinding } from '../botChatPresentation';
import { remoteProjectsStore, useRemoteProjectSessions } from '@/features/device-link/remoteProjectsStore';

const h = vi.hoisted(() => ({
  params: { botId: 'bot', sessionId: 'chat', deviceId: undefined as string | undefined },
  location: { key: '', state: null as null | { companionShortcut: true } },
  redirect: vi.fn(),
  get: vi.fn(), list: vi.fn(), history: vi.fn(), invoke: vi.fn(),
  profiles: [] as Array<{ id: string; name: string; avatar: string; avatarColor: string; invitation?: { stage: string } }>,
  profileListeners: new Set<() => void>(),
  cloud: null as null | import('../../../../shared/companionCloud').CompanionCloudSnapshot,
}));
vi.mock('../companionCloudStore', async (importOriginal) => {
  const original = await importOriginal<typeof import('../companionCloudStore')>();
  return { ...original, useCompanionCloud: () => h.cloud ?? original.useCompanionCloud() };
});
vi.mock('../botStore', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    getBotProfiles: () => h.profiles,
    ensureBotProfilesLoaded: async () => h.profiles,
    hasLoadedBotProfiles: () => true,
    getBotUnreadCounts: () => ({}),
    useBotProfiles: () => useSyncExternalStore((listener) => {
      h.profileListeners.add(listener);
      return () => h.profileListeners.delete(listener);
    }, () => h.profiles),
  };
});
vi.mock('react-router-dom', () => ({
  useParams: () => h.params,
  useLocation: () => h.location,
  useNavigate: () => vi.fn(),
  Navigate: (props: unknown) => { h.redirect(props); return <div>unavailable</div>; },
}));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../useBotIslandVisibleSession', () => ({ useBotIslandVisibleSession: () => {} }));
vi.mock('../BotDmThreadHost', () => ({ BotDmThreadHost: ({ children }: { children: import('react').ReactNode }) => <>{children}</> }));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ botIdentity, botInvitationStage, readOnly, botMentions, shortcutFocusKey }: { shortcutFocusKey?: string; botIdentity?: BotChatBinding; botInvitationStage?: string; readOnly?: boolean; botMentions?: Array<{ id: string }> }) => {
    const sessions = useRemoteProjectSessions();
    const identity = resolveBotChatIdentity(botIdentity, h.params.sessionId);
    if (h.params.deviceId && !sessions.some(row => row.id === h.params.sessionId)) return <div>metadata-loading</div>;
    return <div data-shortcut-focus={shortcutFocusKey} data-name={identity?.name} data-avatar={identity?.avatar} data-device-id={identity?.deviceId} data-read-only={readOnly} data-invitation-stage={botInvitationStage ?? ''} data-mentions={(botMentions ?? []).map(item => item.id).join(',')}>{identity ? `companion:${identity.id}` : 'task controls'}</div>;
  },
}));
import { BotSessionView } from '../BotSessionView';
import { useBotPluginFocusedSession } from '../useBotPluginFocusedSession';
import { SplitPaneFocusContext } from '@/features/cc-agent/splitPaneFocus';
import { TabGroupHostProvider } from '@/features/right-sidebar/tabGroupHost';
import { BotHistorySessionView } from '../BotHistorySessionView';

beforeEach(() => {
  h.params = { botId: 'bot', sessionId: 'chat', deviceId: undefined };
  h.location = { key: '', state: null };
  h.redirect.mockClear();
  h.get.mockReset(); h.list.mockReset().mockResolvedValue([]); h.history.mockReset();
  h.invoke.mockReset(); remoteProjectsStore.clear(); remoteProjectsStore.__resetPinnedOriginsForTest();
  h.profiles = []; h.profileListeners.clear(); h.cloud = null;
  window.electronAPI = { localDb: { bots: { get: h.get, list: h.list, history: h.history } }, deviceLink: { invoke: h.invoke } } as unknown as Window['electronAPI'];
});
afterEach(() => { cleanup(); remoteProjectsStore.clear(); remoteProjectsStore.__resetPinnedOriginsForTest(); });
it('mounts the simplified chat only after verifying the durable link, without another session GET', async () => {
  let resolve!: (value: unknown) => void;
  h.get.mockReturnValue(new Promise((done) => { resolve = done; }));
  render(<BotSessionView />);
  expect(screen.queryByText('task controls')).toBeNull();
  await act(async () => resolve({ id: 'bot', name: 'Melody', status: 'active', sessions: [
    { id: 'chat', kind: 'chat', status: 'active', role: 'canonical' },
  ] }));
  expect(screen.getByText('companion:bot')).toBeTruthy();
});
it('keeps a cached companion read-only while the layout waits for verification', async () => {
  const profile = { id: 'bot', name: 'Melody', avatar: '', avatarColor: '', status: 'active',
    sessions: [{ id: 'chat', kind: 'chat', status: 'active', role: 'canonical' }] };
  h.profiles = [profile];
  let finish!: (value: unknown) => void;
  h.get.mockReturnValue(new Promise(done => { finish = done; }));
  const setCompanionVerificationPending = vi.fn();
  render(<TabGroupHostProvider value={{
    sessionId: null, workdir: '', remoteHostId: null, isMac: true, sidebarCollapsed: false,
    hasRailChromeActions: false, setCompanionVerificationPending,
  }}><BotSessionView /></TabGroupHostProvider>);
  expect(screen.getByText('companion:bot').getAttribute('data-read-only')).toBe('true');
  expect(setCompanionVerificationPending).toHaveBeenLastCalledWith(true);
  await act(async () => { finish(profile); });
  expect(setCompanionVerificationPending).toHaveBeenLastCalledWith(false);
  expect(screen.getByText('companion:bot').getAttribute('data-read-only')).toBeNull();
});

it('keeps verification with the focused companion across local and remote pane switches', async () => {
  let finish!: (value: unknown) => void;
  h.get.mockReturnValue(new Promise(done => { finish = done; }));
  const pending = vi.fn();
  function RemotePane() {
    useBotPluginFocusedSession(null, true);
    return null;
  }
  const panes = (localFocused: boolean) => <TabGroupHostProvider value={{
    sessionId: null, workdir: '', remoteHostId: null, isMac: true, sidebarCollapsed: false,
    hasRailChromeActions: false, setCompanionVerificationPending: pending,
  }}>
    <SplitPaneFocusContext.Provider value={localFocused}><BotSessionView /></SplitPaneFocusContext.Provider>
    <SplitPaneFocusContext.Provider value={!localFocused}><RemotePane /></SplitPaneFocusContext.Provider>
  </TabGroupHostProvider>;
  const view = render(panes(true));
  expect(pending).toHaveBeenLastCalledWith(true);
  view.rerender(panes(false));
  expect(pending).toHaveBeenLastCalledWith(true);
  view.rerender(panes(true));
  expect(pending).toHaveBeenLastCalledWith(true);
  view.rerender(panes(false));
  await act(async () => finish({ id: 'bot', status: 'active', sessions: [
    { id: 'chat', kind: 'chat', status: 'active', role: 'canonical' },
  ] }));
  expect(screen.getByText('companion:bot')).toBeTruthy();
  expect(pending).toHaveBeenLastCalledWith(true);
  view.rerender(panes(true));
  expect(pending).toHaveBeenLastCalledWith(false);
});

it('arms focus only for the last shortcut after its canonical link is verified', async () => {
  const result = (id: string) => ({ id, status: 'active', sessions: [
    { id: 'main-' + id, kind: 'chat', status: 'active', role: 'canonical' },
  ] });
  let finishFirst!: (value: unknown) => void;
  let finishSecond!: (value: unknown) => void;
  h.get.mockReturnValueOnce(new Promise(done => { finishFirst = done; }))
    .mockReturnValueOnce(new Promise(done => { finishSecond = done; }));
  h.params = { botId: 'a', sessionId: 'main-a', deviceId: undefined };
  h.location = { key: 'entry-a', state: { companionShortcut: true } };
  const view = render(<BotSessionView />);
  h.params = { botId: 'b', sessionId: 'main-b', deviceId: undefined };
  h.location = { key: 'entry-b', state: { companionShortcut: true } };
  view.rerender(<BotSessionView />);
  await act(async () => finishFirst(result('a')));
  expect(view.container.querySelector('[data-shortcut-focus]')).toBeNull();
  await act(async () => finishSecond(result('b')));
  expect(screen.getByText('companion:b').getAttribute('data-shortcut-focus')).toBe('entry-b');
});

it('does not accept an arbitrary task id from a Bot URL', async () => {
  h.get.mockResolvedValue({ id: 'bot', status: 'active', sessions: [
    { id: 'different', kind: 'chat', status: 'active' },
  ] });
  await act(async () => { render(<BotSessionView />); });
  expect(screen.queryByText('companion:bot')).toBeNull();
  expect(screen.queryByText('task controls')).toBeNull();
});

it('drops the previous binding synchronously when navigating to a different Bot task', async () => {
  h.get.mockResolvedValue({ id: 'bot', status: 'active', sessions: [
    { id: 'chat', kind: 'chat', status: 'active', role: 'canonical' },
  ] });
  const view = render(<BotSessionView />);
  await screen.findByText('companion:bot');
  h.get.mockReturnValue(new Promise(() => {}));
  h.params = { botId: 'other', sessionId: 'other-chat', deviceId: undefined };
  view.rerender(<BotSessionView />);
  expect(screen.queryByText('companion:bot')).toBeNull();
  expect(screen.queryByText('task controls')).toBeNull();
});
it('opens the original task when a stale bot URL rejects with NOT_FOUND, without adopting a bot', async () => {
  h.get.mockRejectedValue(new Error('[NOT_FOUND] Bot 不存在'));
  render(<BotSessionView />);
  await act(async () => {});
  expect(h.redirect).toHaveBeenCalledWith({ to: '/cc-agent/chat', state: null, replace: true });
  expect(screen.queryByText('companion:bot')).toBeNull();
});
it('follows a rename saved from settings while the chat stays open', async () => {
  h.get.mockResolvedValue({ id: 'bot', name: 'Melody', status: 'active', sessions: [
    { id: 'chat', kind: 'chat', status: 'active', role: 'canonical' },
  ] });
  render(<BotSessionView />);
  const chat = await screen.findByText('companion:bot');
  expect(chat.getAttribute('data-name')).toBe('Melody');
  await act(async () => {
    h.profiles = [{ id: 'bot', name: 'Melody Two', avatar: '🎵', avatarColor: 'violet' }];
    for (const listener of h.profileListeners) listener();
  });
  expect(screen.getByText('companion:bot').getAttribute('data-name')).toBe('Melody Two');
});
it('hands the live invitation stage to the canonical chat only, and follows it until the opening is stored', async () => {
  h.get.mockResolvedValue({ id: 'bot', name: 'Melody', status: 'active', sessions: [
    { id: 'chat', kind: 'chat', status: 'active', role: 'canonical' },
  ] });
  h.profiles = [{ id: 'bot', name: 'Melody', avatar: '🎵', avatarColor: 'violet', invitation: { stage: 'welcome' } }];
  render(<BotSessionView />);
  expect((await screen.findByText('companion:bot')).getAttribute('data-invitation-stage')).toBe('welcome');
  await act(async () => {
    h.profiles = [{ ...h.profiles[0]!, invitation: { stage: 'ready' } }];
    for (const listener of h.profileListeners) listener();
  });
  expect(screen.getByText('companion:bot').getAttribute('data-invitation-stage')).toBe('ready');
});
it('never shows the first-hello wait in a channel-routed (non-canonical) task of the same teammate', async () => {
  h.get.mockResolvedValue({ id: 'bot', name: 'Melody', status: 'active', sessions: [
    { id: 'chat', kind: 'chat', status: 'active', role: 'channel' },
  ] });
  h.profiles = [{ id: 'bot', name: 'Melody', avatar: '🎵', avatarColor: 'violet', invitation: { stage: 'welcome' } }];
  render(<BotSessionView />);
  await act(async () => {});
  expect(h.redirect).toHaveBeenCalledWith({ to: '/cc-agent/chat', state: null, replace: true });
  expect(screen.queryByText('companion:bot')).toBeNull();
});

it.each([undefined, 'remote computer'])('redirects history to the ordinary task page (%s)', async deviceId => {
  h.params = { botId: 'bot', sessionId: 'old/task', deviceId };
  await act(async () => { render(<BotHistorySessionView />); });
  expect(h.redirect).toHaveBeenCalledWith({ to: `/cc-agent/old%2Ftask${deviceId ? '?device=remote+computer' : ''}`, state: null, replace: true });
  expect(h.get).not.toHaveBeenCalled();
  expect(h.history).not.toHaveBeenCalled();
  expect(h.invoke).not.toHaveBeenCalled();
});
it('offers only teammates that run here to send to or delegate to, not copies that run elsewhere or were retired there', async () => {
  h.get.mockResolvedValue({ id: 'bot', name: 'Melody', status: 'active', sessions: [{ id: 'chat', kind: 'chat', status: 'active', role: 'canonical' }] });
  h.profiles = [{ id: 'bot', name: 'Melody' }, { id: 'kept', name: 'Kept' }, { id: 'retired', name: 'Retired' }, { id: 'away', name: 'Away' }] as typeof h.profiles;
  h.cloud = { enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: ['retired'], actors: [
    { id: 'a-away', externalId: 'away', name: 'Away', avatar: null, homeDeviceId: 'laptop' }] };
  render(<BotSessionView />);
  const chat = await screen.findByText('companion:bot');
  expect(chat.getAttribute('data-mentions')).toBe('kept');
  expect(h.list).not.toHaveBeenCalled();
});
