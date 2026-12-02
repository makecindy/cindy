import { stackState, reduceStack } from './navigationFixture';
// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileUser } from '@/auth/AuthContext';
const h = vi.hoisted(() => ({
  disk: new Map<string, string>(), push: vi.fn(), replace: vi.fn(), dismissTo: vi.fn(), dismiss: vi.fn(), reset: vi.fn(), accountGeneration: 1,
  user: { id: 'account', passportId: 'passport', membershipKind: 'personal', orgId: null } as MobileUser,
  sessions: [] as import('@/session/types').RemoteSession[], upsert: vi.fn(), get: vi.fn(), set: vi.fn(), routes: [] as Array<{ name: string; params?: unknown }>,
}));
vi.mock('expo-router', () => ({ useRouter: () => ({ dismissTo: h.dismissTo, dismiss: h.dismiss, replace: h.replace }), useNavigation: () => ({ reset: h.reset, getState: () => ({ key: 'test-stack', routeKeySeq: 10, stale: false, type: 'stack', routeNames: ['resources/[collectionId]', 'sessions/[sessionId]', 'devices/index'], routes: h.routes, index: h.routes.length - 1 }) }) }));
vi.mock('react-native', () => ({ Keyboard: { dismiss() {} } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' } }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: h.user, accountGeneration: h.accountGeneration, initialized: true, isAuthenticated: true }) }));
vi.mock('@/utils/useGuardedPush', () => ({ useGuardedPush: () => h.push }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: h.get, setItem: h.set } }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: { getSessions: () => h.sessions, getSessionDeviceId: () => undefined, upsertDeviceSession: h.upsert } }));
import { useTeammateNavigation } from '@/session/useTeammateNavigation';
import { homeNavigationOwner, useHomeMode, useHomeStartupSplashRelease } from '@/session/useHomeMode';
import { readHomeNavigationPreferences, saveHomeNavigationPreferences } from '@/session/homeViewPreferenceStore';
import { teammateIdentity } from '@/session/teammateNavigation';
import { StackRouter, StackActions } from 'expo-router/build/react-navigation/routers/StackRouter';
const teammate = { key: 'mac:writer', host: { deviceId: 'mac', deviceName: 'My Mac' }, item: {
  ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' }, revision: '1', display: { title: 'Writer' }, links: [],
} };
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let result: ReturnType<typeof useTeammateNavigation>;
function Probe({ push }: { push?: ReturnType<typeof import('@/utils/useGuardedPush').useGuardedPush> }) { result = useTeammateNavigation(push); return null; }
async function render(push?: ReturnType<typeof import('@/utils/useGuardedPush').useGuardedPush>) { root ??= createRoot(document.createElement('div')); await act(async () => root!.render(createElement(Probe, { push }))); }
let serial = 0;
beforeEach(() => {
  vi.clearAllMocks(); h.sessions = []; h.routes = []; h.disk.clear(); h.accountGeneration = ++serial;
  h.user = { id: `account-${serial}`, passportId: 'passport', membershipKind: 'personal', orgId: null } as MobileUser;
  h.get.mockImplementation(async (key: string) => h.disk.get(key) ?? null);
  h.set.mockImplementation(async (key: string, value: string) => { h.disk.set(key, value); });
});
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.useRealTimers(); });
describe('header/home shared navigation', () => {
  // Behavior tier: selecting a teammate updates shared preferences, but must not render the
  // root navigator again just because its startup gate subscribed to unrelated preferences.
  it('keeps the startup gate idle while teammate navigation and home preferences change', async () => {
    const releaseSplash = vi.fn();
    let gateRenders = 0;
    function StartupGate() {
      gateRenders += 1;
      useHomeStartupSplashRelease(releaseSplash);
      return createElement(Probe, {});
    }
    root = createRoot(document.createElement('div'));
    await act(async () => root!.render(createElement(StartupGate)));
    expect(releaseSplash).toHaveBeenCalledTimes(1);
    const hydratedRenders = gateRenders;
    await act(async () => result.openTeammate(teammate));
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(result.lastTeammate).toEqual(teammateIdentity(teammate));
    expect(gateRenders - hydratedRenders).toBe(0);
    await act(async () => result.setTeammatesCollapsed(true));
    await act(async () => result.setShowCollapsedTeammateAvatars(false));
    expect(result.teammatesCollapsed).toBe(true);
    expect(result.showCollapsedTeammateAvatars).toBe(false);
    expect(gateRenders - hydratedRenders).toBe(0);
    expect(releaseSplash).toHaveBeenCalledTimes(1);
  });
  // Behavior tier: narrowing the startup subscription must still start the read itself and
  // wait for each account's stored state, without relying on a mounted home/navigation hook.
  it('releases the splash only after the current account preferences finish loading', async () => {
    const releaseSplash = vi.fn();
    const reads: Array<(raw: string | null) => void> = [];
    h.get.mockImplementation(() => new Promise<string | null>(resolve => reads.push(resolve)));
    function StartupGate() { useHomeStartupSplashRelease(releaseSplash); return null; }
    root = createRoot(document.createElement('div'));
    await act(async () => root!.render(createElement(StartupGate)));
    expect(reads).toHaveLength(1);
    expect(releaseSplash).not.toHaveBeenCalled();
    h.user = { ...h.user, id: 'startup-new-account' };
    await act(async () => root!.render(createElement(StartupGate)));
    expect(reads).toHaveLength(2);
    await act(async () => reads[0](null));
    expect(releaseSplash).not.toHaveBeenCalled();
    await act(async () => reads[1](JSON.stringify({ teammatesCollapsed: true })));
    expect(releaseSplash).toHaveBeenCalledTimes(1);
  });
  // PR #7079: the drawer must unmount before routing. Existing tests only covered immediate home
  // pushes; one teammate or creation receipt with a deferred host push reproduces the regression.
  // Unit tier, real navigation hook; the queued route must survive the source hook's unmount.
  it.each(['existing', 'created'] as const)('waits for the drawer to close before opening an %s teammate', async (kind) => {
    let routeAfterClose: (() => void) | undefined;
    await render(href => { routeAfterClose = () => h.push(href); });
    await act(async () => kind === 'existing' ? result.openTeammate(teammate) : result.openCreatedTeammate(teammate.host, teammate.item.ref));
    expect(h.push).not.toHaveBeenCalled();
    expect(result.lastTeammate).toEqual(teammateIdentity(teammate));
    await act(async () => root!.unmount()); root = undefined;
    routeAfterClose?.();
    expect(h.push).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pathname: '/resources/[collectionId]/[resourceId]' }));
  });
  // Unit: #7929 changed the existing default. An old fold-only record must show avatars
  // without writing an override; explicit false must survive remounts and account switches.
  it('restores the ordinary avatar choice after toggling the inbox choice during a late read', async () => {
    vi.useFakeTimers();
    let finish!: (raw: string) => void;
    const owner = homeNavigationOwner(h.user);
    await saveHomeNavigationPreferences(owner, { showCollapsedTeammateAvatars: false });
    h.get.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    function AvatarProbe({ mode }: { mode: 'inbox' | 'tasks' }) {
      preferences = useHomeMode(mode);
      return null;
    }
    let preferences!: ReturnType<typeof useHomeMode>;
    root = createRoot(document.createElement('div'));
    const show = (mode: 'inbox' | 'tasks') => act(async () => root!.render(createElement(AvatarProbe, { mode })));
    await show('inbox');
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    await act(async () => preferences.setShowCollapsedTeammateAvatars(true));
    await act(async () => finish(JSON.stringify({ showCollapsedTeammateAvatars: false })));
    expect(preferences.showCollapsedTeammateAvatars).toBe(true);
    await show('tasks');
    expect(preferences.showCollapsedTeammateAvatars).toBe(false);
    expect(await readHomeNavigationPreferences(owner)).toMatchObject({
      showCollapsedTeammateAvatars: false, inboxShowCollapsedTeammateAvatars: true,
    });
  });

  it('defaults avatars on without saving, retains an explicit off choice, and isolates accounts', async () => {
    const originalUser = h.user;
    await saveHomeNavigationPreferences(homeNavigationOwner(h.user), { teammatesCollapsed: true });
    h.set.mockClear();
    await render();
    expect(result.showCollapsedTeammateAvatars).toBe(true);
    expect(result.teammatesViewMode).toBe('list');
    expect(result.teammatesCollapsed).toBe(true);
    expect(h.set).not.toHaveBeenCalled();
    expect(await readHomeNavigationPreferences(result.owner)).toEqual({ teammatesCollapsed: true });
    await act(async () => result.setTeammatesViewMode('icons'));
    expect(result.teammatesViewMode).toBe('icons');
    await act(async () => result.setShowCollapsedTeammateAvatars(false));
    expect(result.teammatesCollapsed).toBe(true);
    await act(async () => root!.unmount()); root = undefined;
    await render();
    expect(result.showCollapsedTeammateAvatars).toBe(false);
    expect(result.teammatesViewMode).toBe('icons');
    h.user = { ...h.user, id: 'avatar-other-account' }; await render();
    expect(result.showCollapsedTeammateAvatars).toBe(true);
    expect(result.teammatesViewMode).toBe('list');
    expect(result.teammatesCollapsed).toBe(false);
    expect(await readHomeNavigationPreferences(result.owner)).toEqual({});
    h.user = originalUser; await render();
    expect(result.showCollapsedTeammateAvatars).toBe(false);
    expect(result.teammatesViewMode).toBe('icons');
    expect(await readHomeNavigationPreferences(result.owner)).toEqual({
      teammatesCollapsed: true,
      teammatesViewMode: 'icons',
      showCollapsedTeammateAvatars: false,
    });
    await act(async () => result.setShowCollapsedTeammateAvatars(true));
    expect(result.showCollapsedTeammateAvatars).toBe(true);
    expect(result.teammatesCollapsed).toBe(true);
  });
  // Unit, #11396: verify the home hook saves the dismissal without losing main's teammate
  // layout, and does not apply that account's choice to a different account.
  it('saves the footer dismissal alongside teammate layout for the current account', async () => {
    const originalUser = h.user;
    await render();
    await act(async () => result.setTeammatesViewMode('icons'));
    await act(async () => result.dismissTaskSuggestionFooter());
    expect(result.taskSuggestionFooterDismissed).toBe(true);
    expect(await readHomeNavigationPreferences(result.owner)).toEqual({
      teammatesViewMode: 'icons', taskSuggestionFooterDismissed: true,
    });
    h.user = { ...h.user, id: 'footer-other-account' };
    await render();
    expect(result.taskSuggestionFooterDismissed).toBeUndefined();
    expect(result.teammatesViewMode).toBe('list');
    h.user = originalUser;
    await render();
    expect(result.taskSuggestionFooterDismissed).toBe(true);
    expect(result.teammatesViewMode).toBe('icons');
  });
  // Unit: a rejected storage read has no user override and must retain the original default.
  it('keeps avatars on without writing an override when reading preferences fails', async () => {
    h.get.mockRejectedValueOnce(new Error('storage unavailable'));
    await render();
    expect(result.hydrated).toBe(true);
    expect(result.showCollapsedTeammateAvatars).toBe(true);
    expect(h.set).not.toHaveBeenCalled();
  });
  it('restores the remembered teammate and section fold, and returning home keeps them', async () => {
    const owner = homeNavigationOwner(h.user);
    await saveHomeNavigationPreferences(owner, { teammatesCollapsed: true, lastTeammate: teammateIdentity(teammate) });
    await render(); expect(result.teammatesCollapsed).toBe(true); expect(result.lastTeammate?.resourceId).toBe('writer');
    await act(async () => result.returnHome());
    expect(h.dismissTo).toHaveBeenCalledWith('/devices');
    expect(await readHomeNavigationPreferences(owner)).toEqual({ teammatesCollapsed: true, lastTeammate: teammateIdentity(teammate) });
  });
  it('only pushes a resource resolver and records identity; never replaces or resets the current composer', async () => {
    await render(); await act(async () => result.openTeammate(teammate));
    expect(h.push).toHaveBeenCalledExactlyOnceWith({ pathname: '/resources/[collectionId]/[resourceId]', params: {
      collectionId: 'teammates', resourceId: 'writer', resourceKind: 'bot', deviceId: 'mac', deviceName: 'My Mac', title: 'Writer',
    } });
    expect(result.lastTeammate).toEqual(teammateIdentity(teammate));
    expect(await readHomeNavigationPreferences(result.owner)).toEqual({ lastTeammate: teammateIdentity(teammate) });
    expect(h.set).toHaveBeenCalledTimes(1);
  });
  // Tier: behavior. After "continue on another computer" the cloud view replaced itself with the new chat, but the old
  // computer's chat it was opened from stayed underneath, so back showed it ("Computer not connected") before the list.
  it('handing over from the cloud view also drops the old computer\'s chat, so back goes to the list', async () => {
    const moved = { ...teammate, key: 'win:writer', host: { deviceId: 'win', deviceName: 'Studio' } };
    const old = { name: 'resources/[collectionId]/[resourceId]', key: 'old', params: { resourceId: 'writer', deviceId: 'mac' } };
    const list = { name: 'devices/index', key: 'list' }; const cloud = { name: 'companions/cloud/[actorId]', key: 'cloud' };
    h.routes = [list, old, cloud];
    await render(); await act(async () => result.openTeammate(moved, { replace: true, leaving: { botId: 'writer', deviceId: 'mac' } }));
    expect(h.reset).toHaveBeenCalledExactlyOnceWith({ key: 'test-stack', routeKeySeq: 10, stale: false, type: 'stack', routeNames: ['resources/[collectionId]', 'sessions/[sessionId]', 'devices/index'], index: 1, routes: [list, { name: 'resources/[collectionId]/[resourceId]', params: {
      collectionId: 'teammates', resourceId: 'writer', resourceKind: 'bot', deviceId: 'win', deviceName: 'Studio', title: 'Writer',
    } }] });
    expect(h.replace).not.toHaveBeenCalled();
    // Opened straight from the list: only the cloud view is replaced.
    h.reset.mockClear(); h.routes = [list, cloud];
    await act(async () => result.openTeammate(moved, { replace: true, leaving: { botId: 'writer', deviceId: 'mac' } }));
    expect(h.reset).not.toHaveBeenCalled(); expect(h.replace).toHaveBeenCalledTimes(1);
  });
  it('keeps the section fold when a teammate is opened from it', async () => {
    await render(); await act(async () => result.setTeammatesCollapsed(true));
    await act(async () => result.openTeammate(teammate));
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(await readHomeNavigationPreferences(result.owner)).toEqual({ teammatesCollapsed: true, lastTeammate: teammateIdentity(teammate) });
  });
  it('opens a creation receipt through the canonical resolver with one atomic preference update', async () => {
    await render(); await act(async () => result.openCreatedTeammate(teammate.host, teammate.item.ref));
    expect(h.push).toHaveBeenCalledExactlyOnceWith({ pathname: '/resources/[collectionId]/[resourceId]', params: {
      collectionId: 'teammates', resourceId: 'writer', resourceKind: 'bot', deviceId: 'mac', deviceName: 'My Mac',
    } });
    expect(result.lastTeammate).toEqual(teammateIdentity(teammate));
    expect(h.set).toHaveBeenCalledTimes(1);
  });
  it('ignores a stale creation callback after switching accounts', async () => {
    await render(); const oldCreate = result.openCreatedTeammate;
    h.accountGeneration++; h.user = { ...h.user, id: 'new-create-owner' }; await render();
    await act(async () => oldCreate(teammate.host, teammate.item.ref));
    expect(h.set).not.toHaveBeenCalled(); expect(h.push).not.toHaveBeenCalled();
  });
  it('rejects invalid creation receipts without writing preferences or navigating', async () => {
    await render(); await act(async () => result.openCreatedTeammate(teammate.host, { ...teammate.item.ref, kind: 'session' }));
    expect(h.set).not.toHaveBeenCalled(); expect(h.push).not.toHaveBeenCalled();
  });
  it('does not block navigation on disk writes or carry a last teammate into a different membership', async () => {
    await render(); const previousOwner = result.owner;
    let finish!: () => void;
    h.set.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    let selection!: Promise<void>;
    await act(async () => { selection = result.openTeammate(teammate); });
    expect(h.push).toHaveBeenCalledTimes(1);
    h.accountGeneration += 1; h.user = { ...h.user, membershipKind: 'org', orgId: 'different-org' };
    await render();
    expect(result.owner).not.toBe(previousOwner); expect(result.lastTeammate).toBeNull();
    await act(async () => { finish(); await selection; });
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(result.lastTeammate).toBeNull();
  });
  it('fences an old selection still waiting for hydration when the account changes', async () => {
    let finish!: (raw: string | null) => void;
    h.get.mockImplementationOnce(() => new Promise<string | null>((resolve) => { finish = resolve; }));
    await render();
    let selection!: Promise<void>;
    await act(async () => { selection = result.openTeammate(teammate); });
    h.accountGeneration += 1; h.user = { ...h.user, id: 'new-owner-during-read' };
    await render();
    await act(async () => { finish(null); await selection; });
    expect(h.push).not.toHaveBeenCalled(); expect(result.lastTeammate).toBeNull();
  });
  it('hydrates a prior identity before applying a fold chosen during the read', async () => {
    let finish!: (raw: string) => void;
    h.get.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    await render();
    let change!: Promise<void>;
    await act(async () => { change = result.setTeammatesCollapsed(true); });
    expect(result.hydrated).toBe(false);
    await act(async () => { finish(JSON.stringify({ teammatesCollapsed: false, lastTeammate: teammateIdentity(teammate) })); await change; });
    expect(result.teammatesCollapsed).toBe(true); expect(result.lastTeammate).toEqual(teammateIdentity(teammate));
  });
  it.each([undefined, false, true])('keeps avatars on during a hung read, then restores the late override %s', async (showCollapsedTeammateAvatars) => {
    vi.useFakeTimers();
    let finish!: (raw: string) => void;
    h.get.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    await render(); expect(result.hydrated).toBe(false);
    expect(result.showCollapsedTeammateAvatars).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(result.hydrated).toBe(true); expect(result.teammatesCollapsed).toBe(false);
    expect(result.showCollapsedTeammateAvatars).toBe(true);
    await act(async () => finish(JSON.stringify({ teammatesCollapsed: true, lastTeammate: teammateIdentity(teammate), showCollapsedTeammateAvatars })));
    expect(result.teammatesCollapsed).toBe(true); expect(result.lastTeammate).toEqual(teammateIdentity(teammate));
    expect(result.showCollapsedTeammateAvatars).toBe(showCollapsedTeammateAvatars ?? true);
    expect(h.set).not.toHaveBeenCalled(); expect(h.push).not.toHaveBeenCalled();
  });
  it('fences rapid selections before asynchronous storage so the remembered identity matches the opened route', async () => {
    await render();
    const second = { ...teammate, item: { ...teammate.item, ref: { ...teammate.item.ref, id: 'different' } } };
    await act(async () => Promise.all([result.openTeammate(teammate), result.openTeammate(second)]));
    expect(h.push).toHaveBeenCalledTimes(1); expect(result.lastTeammate?.resourceId).toBe('writer');
  });
  it('keeps the chosen fold for this run when it cannot be saved', async () => {
    await render(); h.set.mockRejectedValueOnce(new Error('storage full'));
    await act(async () => result.setTeammatesCollapsed(true));
    expect(result.teammatesCollapsed).toBe(true); expect(h.push).not.toHaveBeenCalled();
  });
});

it.each([
  { routes: [{ name: 'index' }, { name: 'sessions/[sessionId]' }], href: '/' },
  { routes: [{ name: 'devices/index' }, { name: 'sessions/[sessionId]' }], href: '/devices' },
])('returns to the mounted list at $href instead of replacing the chat with a new home', async ({ routes, href }) => {
  h.routes = routes;
  await render();
  await act(async () => result.returnHome());
  expect(h.dismiss).toHaveBeenCalledExactlyOnceWith(1);
  expect(h.dismissTo).not.toHaveBeenCalled();
  expect(h.reset).not.toHaveBeenCalled();
});
it('removes the retired teammate list from the stack before returning home', async () => {
  const router = StackRouter({ initialRouteName: 'resources/[collectionId]' });
  const options = { routeNames: ['resources/[collectionId]', 'sessions/[sessionId]', 'devices/index'],
    routeParamList: { 'resources/[collectionId]': { collectionId: 'teammates' } }, routeGetIdList: {}, routeKeyChanges: [] };
  let state = stackState(options, 'resources/[collectionId]');
  state = reduceStack(router, state, StackActions.push('sessions/[sessionId]'), options);
  h.routes = state.routes;
  h.reset.mockImplementationOnce(next => { state = reduceStack(router, state, { type: 'RESET', payload: next }, options); });
  await render();
  await act(async () => result.returnHome());
  expect(h.dismiss).not.toHaveBeenCalled();
  expect(h.dismissTo).not.toHaveBeenCalled();
  expect(state.routes.map(route => route.name)).toEqual(['devices/index']);
  expect(router.getStateForAction(state, StackActions.pop(), options)).toBe('UNHANDLED');
});
it('preserves earlier unrelated routes when removing multiple retired entries', async () => {
  const prior = { name: 'resources/[collectionId]', params: { collectionId: 'tools', targets: 'hosts' } };
  h.routes = [prior,
    { name: 'resources/[collectionId]', params: { collectionId: 'teammates' } },
    { name: 'sessions/[sessionId]' },
    { name: 'resources/[collectionId]', params: { collectionId: 'teammates' } },
    { name: 'sessions/[sessionId]' },
  ];
  await render();
  await act(async () => result.returnHome());
  expect(h.reset).toHaveBeenCalledExactlyOnceWith({ key: 'test-stack', routeKeySeq: 10, stale: false, type: 'stack', routeNames: ['resources/[collectionId]', 'sessions/[sessionId]', 'devices/index'], index: 1, routes: [prior, { name: 'devices/index' }] });
  expect(h.dismissTo).not.toHaveBeenCalled();
});
it('opens a known conversation directly and seeds its first-frame identity', async () => {
  const { readRemoteCollectionCache } = await import('@/device-link/remoteResourceAvailability');
  const linked = { ...teammate, item: { ...teammate.item, links: [{ rel: 'conversation', target: { kind: 'session' as const, sessionId: 'chat' } }] } };
  await render();
  await act(async () => result.openTeammate(linked));
  expect(h.push).toHaveBeenCalledExactlyOnceWith({ pathname: '/sessions/[sessionId]', params: {
    sessionId: 'chat', deviceId: 'mac', deviceName: 'My Mac', resourceCollectionId: 'teammates', resourceId: 'writer', resourceKind: 'bot',
  } });
  expect(readRemoteCollectionCache(`${h.user.id}:${h.accountGeneration}`, 'teammates')[0]).toBe(linked);
});

it('opens a disk-cached canonical chat without a task row, seeds presentation once, and preserves real metadata', async () => {
  const linked = { ...teammate, item: { ...teammate.item, links: [{ rel: 'conversation', target: { kind: 'session' as const, sessionId: 'canonical' } }] } };
  h.upsert.mockImplementation((_device, _name, session) => { h.sessions.push(session); });
  await render();
  await act(async () => Promise.all([result.openTeammate(linked), result.openTeammate(linked)]));
  expect(h.push).toHaveBeenCalledTimes(1);
  expect(h.upsert).toHaveBeenCalledExactlyOnceWith('mac', 'My Mac', expect.objectContaining({ id: 'canonical', source: 'bot', cacheSeeded: true, workingDir: null }));
  expect(h.push.mock.calls[0][0].pathname).toBe('/sessions/[sessionId]');
  h.sessions[0] = { ...h.sessions[0], cacheSeeded: undefined, model: 'real-model', workingDir: '/real' };
  await act(async () => result.openTeammate(linked));
  expect(h.upsert).toHaveBeenCalledTimes(1);
  expect(h.sessions[0].model).toBe('real-model');
});
