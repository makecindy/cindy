// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('expo-crypto', () => ({ randomUUID: vi.fn(() => 'history-request') }));
const h = vi.hoisted(() => ({
  router: { replace: vi.fn(), push: vi.fn(), back: vi.fn(), canGoBack: () => true, dismiss: vi.fn() }, generation: 1,
  params: { collectionId: 'teammates', resourceId: 'bot-1', resourceKind: 'bot', deviceId: 'mac', deviceName: 'Mac', sessionEntry: undefined as string | undefined },
  platform: 'ios', addBackListener: vi.fn<(event: string, listener: () => boolean) => { remove(): void }>(() => ({ remove() {} })),
  translation: { t: (key: string) => key, i18n: { language: 'en' } },
  read: vi.fn(), action: vi.fn(), upsert: vi.fn(), push: null as null | ((device: string, payload: any) => void),
  link: { openLink: vi.fn(), connectionEpoch: 1, status: 'online', invoke: vi.fn(), onRemoteResourceChanged: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn() },
}));
vi.mock('expo-router/react-navigation', () => ({ useIsFocused: () => true }));
vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  const view = ({ children, testID }: any) => el('div', { 'data-testid': testID }, children);
  return { View: view, ActivityIndicator: () => null, Keyboard: { dismiss: vi.fn() }, Platform: { get OS() { return h.platform; } }, BackHandler: { addEventListener: h.addBackListener }, StyleSheet: { create: (s: any) => s }, AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) } };
});
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  const navigation = { getState: () => ({ index: 2, routes: [
    { name: 'index' }, { name: 'sessions/[sessionId]' }, { name: 'resources/[collectionId]/[resourceId]' },
  ] }) };
  return { Stack: { Screen: () => null }, Redirect: ({ href }: { href: string }) => { useEffect(() => h.router.replace(href), [href]); return null; }, useFocusEffect: (effect: () => void | (() => void)) => useEffect(effect, [effect]), useRouter: () => h.router, useNavigation: () => navigation, useLocalSearchParams: () => h.params };
});
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => h.translation }));
vi.mock('react-native-safe-area-context', async () => { const { createElement: el } = await import('react'); return { SafeAreaView: ({ children }: any) => el('div', {}, children) }; });
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('@/components/RemoteCompanionAvatar', () => ({ RemoteCompanionAvatar: () => null }));
vi.mock('@/session/CompanionProfileSheet', async () => {
  const { createElement: el } = await import('react');
  return { CompanionProfileSheet: ({ visible, resource, onClose, onClosed, onOpenSearch }: any) => visible
    ? el('div', {}, el('button', { 'data-testid': 'profile-settings', onClick: () => { onClose(); onClosed(); } }, resource.ref.id), onOpenSearch ? el('button', { 'data-testid': 'profile-history', onClick: () => { onOpenSearch(); onClosed(); } }, 'History') : null)
    : null };
});
vi.mock('@/components/MobilePrimitives', async () => {
  const { createElement: el } = await import('react');
  return { MainWindowEmptyState: ({ copy }: any) => el('span', {}, copy), MainWindowActionButton: ({ action }: any) => el('button', { onClick: action.onPress, 'data-testid': action.testID }, action.label) };
});
vi.mock('@/platform/chrome', async () => {
  const { createElement: el } = await import('react');
  return {
    SimpleStackHeader: ({ backTestID, onBack }: { backTestID: string; onBack(): void }) => el('button', { 'data-testid': backTestID, onClick: onBack }, 'Back'),
    simpleScreenSafeAreaEdges: () => [],
  };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: h.generation }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/remoteStatus', async () => ({ ...await vi.importActual<typeof import('@/device-link/remoteStatus')>('@/device-link/remoteStatus'), formatRemoteError: String }));
vi.mock('@/device-link/focusedTopicSubscription', () => ({ startFocusedTopicSubscription: () => () => {} }));
vi.mock('@/device-link/remoteResources', async (importOriginal) => ({ ...await importOriginal<typeof import('../device-link/remoteResources')>(), getRemoteResource: h.read, invokeRemoteResourceAction: h.action }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: { getSessionDeviceId: () => null, upsertDeviceSession: h.upsert } }));
vi.mock('@/theme', () => ({ useThemedStyles: () => ({}), useTheme: () => ({ colors: {} }) }));
import Screen from '../../app/resources/[collectionId]/[resourceId]';
import { beginPendingOpen } from '@/session/pendingOpen';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const resource = (stage: string) => ({ ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' }, display: { title: 'Mimi' }, revision: stage, links: stage === 'ready' ? [{ rel: 'conversation', target: { kind: 'session', sessionId: 'chat-1' } }] : [], blocks: [{ id: 'invitation', primitive: 'status', fallbackMarkdown: '', data: { stage } }], actions: stage === 'failed' ? [{ id: 'opaque-retry', label: 'Retry' }] : [] });
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.clearAllMocks(); h.link.openLink.mockResolvedValue(undefined); h.generation = 1; h.params.collectionId = 'teammates';
  h.params.sessionEntry = undefined;
  h.platform = 'ios';
  h.link.onRemoteResourceChanged.mockImplementation(callback => { h.push = callback; return () => { h.push = null; }; });
  h.link.invoke.mockResolvedValue({ id: 'chat-1', source: 'bot' });
  container = document.createElement('div'); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); });
it('clears the tapped companion as soon as its page is shown', async () => {
  h.read.mockResolvedValue(resource('skills'));
  const request = beginPendingOpen({ kind: 'companion', id: 'bot-1', deviceId: 'mac' })!;
  await act(async () => { request.go(() => {}); await new Promise(requestAnimationFrame); });
  expect([request.sent, request.live]).toEqual([true, true]);
  await act(async () => root.render(createElement(Screen)));
  expect(request.live).toBe(false);
});
it('keeps preparation in place and opens the canonical chat only after the host is ready', async () => {
  h.read.mockResolvedValue(resource('skills'));
  await act(async () => root.render(createElement(Screen)));
  expect(container.textContent).toContain('devices.companions.invitation.skills');
  expect(h.router.replace).not.toHaveBeenCalled();
  h.read.mockResolvedValue(resource('ready'));
  await act(async () => h.push!('mac', { collectionId: 'teammates' }));
  expect(h.upsert).toHaveBeenCalledWith('mac', 'Mac', { id: 'chat-1', source: 'bot' });
  expect(h.router.replace).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/sessions/[sessionId]' }));
});
it.each([
  { sessionEntry: 'drillDown', backCalls: 1, dismissCalls: [] },
  { sessionEntry: 'taskList', backCalls: 0, dismissCalls: [[2]] },
])('keeps $sessionEntry when leaving an unavailable resource', async ({ sessionEntry, backCalls, dismissCalls }) => {
  h.params.sessionEntry = sessionEntry;
  h.read.mockRejectedValue(new Error('Resource unavailable'));
  await act(async () => root.render(createElement(Screen)));

  act(() => container.querySelector<HTMLButtonElement>('[data-testid="remoteResourceResolver.backButton"]')!.click());

  expect(h.router.back).toHaveBeenCalledTimes(backCalls);
  expect(h.router.dismiss.mock.calls).toEqual(dismissCalls);
});

it('lets Android return natively from a drill-down resource and dismisses a task list entry to Home', async () => {
  h.platform = 'android';
  h.params.sessionEntry = 'drillDown';
  h.read.mockRejectedValue(new Error('Resource unavailable'));
  await act(async () => root.render(createElement(Screen)));
  expect(h.addBackListener).not.toHaveBeenCalled();

  h.params.sessionEntry = 'taskList';
  await act(async () => root.render(createElement(Screen)));
  expect(h.addBackListener).toHaveBeenCalledWith('hardwareBackPress', expect.any(Function));
  expect(h.addBackListener.mock.lastCall![1]()).toBe(true);
  expect(h.router.dismiss).toHaveBeenCalledExactlyOnceWith(2);
});

it('keeps the drill-down source when retry opens the recovered conversation', async () => {
  h.params.sessionEntry = 'drillDown';
  h.read.mockRejectedValue(new Error('Resource unavailable'));
  await act(async () => root.render(createElement(Screen)));
  h.read.mockResolvedValue(resource('ready'));
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteResourceResolver.retry"]')!.click());
  expect(h.router.replace).toHaveBeenCalledExactlyOnceWith({ pathname: '/sessions/[sessionId]', params: {
    deviceId: 'mac', deviceName: 'Mac', sessionId: 'chat-1', resourceCollectionId: 'teammates',
    resourceId: 'bot-1', resourceKind: 'bot', sessionEntry: 'drillDown',
  } });
});

it('retries failed preparation through the advertised action without creating another teammate', async () => {
  h.read.mockResolvedValue(resource('failed'));
  h.action.mockImplementation(async () => { h.read.mockResolvedValue(resource('skills')); return { effects: [] }; });
  await act(async () => root.render(createElement(Screen)));
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteResourceResolver.retryInvitation"]')!.click());
  expect(h.action).toHaveBeenCalledWith(h.link.invoke, { deviceId: 'mac', deviceName: 'Mac' }, expect.objectContaining({ actionId: 'opaque-retry', resourceRef: resource('failed').ref }), 'en');
  expect(container.textContent).toContain('devices.companions.invitation.skills');
});
it.each(['welcome', 'failed'])('opens settings while preparation is %s and defers navigation until editing ends', async stage => {
  h.read.mockResolvedValue(resource(stage));
  await act(async () => root.render(createElement(Screen)));
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteResourceResolver.settings"]')!.click());
  expect(container.querySelector('[data-testid="profile-settings"]')?.textContent).toBe('bot-1');
  h.read.mockResolvedValue(resource('ready'));
  await act(async () => h.push!('mac', { collectionId: 'teammates' }));
  expect(h.router.replace).not.toHaveBeenCalled();
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="profile-settings"]')!.click());
  expect(h.router.replace).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/sessions/[sessionId]' }));
  expect(h.action).not.toHaveBeenCalled();
});
it('ignores a late ready response from the previous account', async () => {
  let finish!: (value: unknown) => void;
  h.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(resource('failed'));
  await act(async () => root.render(createElement(Screen)));
  h.generation = 2;
  await act(async () => root.render(createElement(Screen)));
  await act(async () => finish(resource('ready')));
  expect(h.router.replace).not.toHaveBeenCalled();
  expect(h.upsert).not.toHaveBeenCalled();
});
it('keeps settings open when a ready chat finishes loading during a model edit', async () => {
  h.read.mockResolvedValue(resource('failed'));
  await act(async () => root.render(createElement(Screen)));
  let finish!: (value: unknown) => void;
  h.link.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  h.read.mockResolvedValue(resource('ready'));
  await act(async () => h.push!('mac', { collectionId: 'teammates' }));
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteResourceResolver.settings"]')!.click());
  await act(async () => finish({ id: 'chat-1', source: 'bot' }));
  expect(h.router.replace).not.toHaveBeenCalled();
  expect(container.querySelector('[data-testid="profile-settings"]')).not.toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="profile-settings"]')!.click());
  expect(h.router.replace).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/sessions/[sessionId]' }));
});
it('keeps a failed preparation on screen with an inline notice when its retry fails', async () => {
  h.read.mockResolvedValue(resource('failed'));
  h.action.mockRejectedValue(new Error('[DEVICE_UNRESPONSIVE] mac'));
  await act(async () => root.render(createElement(Screen)));
  expect(container.textContent).toContain('devices.companions.invitation.failed');
  expect(container.textContent).not.toContain('devices.companions.invitation.background');
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteResourceResolver.retryInvitation"]')!.click());
  expect(container.querySelector('[data-testid="remoteResourceResolver.preparation"]')).not.toBeNull();
  expect(container.textContent).toContain('devices.companions.invitation.retryFailed');
  expect(container.textContent).not.toContain('DEVICE_UNRESPONSIVE');
});
it.each(['before progress', 'after progress', 'after a new failure'] as const)('clears an Android retry failure when the host resumes preparation (%s)', async order => {
  h.platform = 'android';
  h.read.mockResolvedValue(resource('failed'));
  let rejectRetry!: (reason: Error) => void;
  h.action.mockImplementationOnce(() => new Promise((_, reject) => { rejectRetry = reject; }));
  await act(async () => root.render(createElement(Screen)));
  const showsFailure = () => container.textContent?.includes('devices.companions.invitation.retryFailed');
  const stage = (value: string) => act(async () => {
    h.read.mockResolvedValue(resource(value));
    h.push!('mac', { collectionId: 'teammates' });
  });
  const reject = () => act(async () => rejectRetry(new Error('connection interrupted')));
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteResourceResolver.retryInvitation"]')!.click());
  if (order === 'before progress') {
    await reject();
    expect(showsFailure()).toBe(true);
    await stage('failed');
    expect(showsFailure()).toBe(true);
  }
  await stage('skills');
  if (order === 'after progress') await reject();
  expect(container.querySelector('[data-testid="remoteResourceResolver.preparationStage"]')?.textContent).toBe('devices.companions.invitation.skills');
  expect(showsFailure()).toBe(false);
  await stage('failed');
  if (order === 'after a new failure') await reject();
  expect(container.querySelector('[data-testid="remoteResourceResolver.retryInvitation"]')).not.toBeNull();
  expect(showsFailure()).toBe(false);
  expect(h.action).toHaveBeenCalledTimes(1);
  h.action.mockRejectedValueOnce(new Error('new retry failed'));
  await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteResourceResolver.retryInvitation"]')!.click());
  expect(showsFailure()).toBe(true);
  expect(h.action).toHaveBeenCalledTimes(2);
  expect(h.router.replace).not.toHaveBeenCalled();
});

it('reassures the user while preparing and shows the live stage beside the spinner', async () => {
  h.read.mockResolvedValue(resource('profile'));
  await act(async () => root.render(createElement(Screen)));
  expect(container.textContent).toContain('devices.companions.invitation.background');
  expect(container.querySelector('[data-testid="remoteResourceResolver.preparationStage"]')?.textContent).toBe('devices.companions.invitation.profile');
});

it('redirects stale routine links without reading or subscribing to the host', async () => {
  h.params.collectionId = 'routines';
  await act(async () => root.render(createElement(Screen)));
  expect(h.router.replace).toHaveBeenCalledWith('/devices');
  expect(h.read).not.toHaveBeenCalled();
  expect(h.action).not.toHaveBeenCalled();
  expect(h.link.onRemoteResourceChanged).not.toHaveBeenCalled();
});

it('opens existing history after the failed teammate settings close', async () => {
  h.read.mockResolvedValue({ ...resource('failed'), links: resource('ready').links });
  await act(async () => root.render(createElement(Screen)));
  await act(async () => (container.querySelector('[data-testid="remoteResourceResolver.settings"]') as HTMLButtonElement).click());
  expect(h.router.push).not.toHaveBeenCalled();
  await act(async () => (container.querySelector('[data-testid="profile-history"]') as HTMLButtonElement).click());
  expect(h.router.push).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/sessions/[sessionId]', params: expect.objectContaining({ sessionId: 'chat-1', deviceId: 'mac', openSearch: '1', openSearchRequest: 'history-request' }) }));
});

it.each(['resource', 'device', 'account', 'epoch', 'late-success', 'return-to-resource'] as const)('keeps retry feedback and its lock on the original %s', async boundary => {
  h.platform = 'android';
  const previous = { ...h.params }, previousAccount = h.generation, previousEpoch = h.link.connectionEpoch;
  h.read.mockImplementation(async (_invoke, _host, key) => ({ ...resource('failed'), ref: { ...resource('failed').ref, id: key.id } }));
  const settle: Array<(ok?: boolean) => void> = [];
  h.action.mockImplementation(() => new Promise<void>((done, fail) => { settle.push(ok => ok ? done() : fail(new Error('retry failed'))); }));
  const tapRetry = () => act(async () => container.querySelector<HTMLButtonElement>('[data-testid="remoteResourceResolver.retryInvitation"]')!.click());
  try {
    await act(async () => root.render(createElement(Screen)));
    await tapRetry();
    if (boundary === 'resource' || boundary === 'late-success' || boundary === 'return-to-resource') h.params.resourceId = 'bot-2';
    if (boundary === 'device') h.params.deviceId = 'pc-2';
    if (boundary === 'account') h.generation += 1;
    if (boundary === 'epoch') h.link.connectionEpoch += 1;
    await act(async () => root.render(createElement(Screen)));
    if (boundary === 'return-to-resource') {
      h.params.resourceId = previous.resourceId;
      await act(async () => root.render(createElement(Screen)));
    }
    const readCount = h.read.mock.calls.length;
    await tapRetry();
    expect(h.action).toHaveBeenCalledTimes(2);
    await act(async () => settle[0](boundary === 'late-success'));
    expect(h.read).toHaveBeenCalledTimes(readCount);
    expect(container.textContent).not.toContain('devices.companions.invitation.retryFailed');
    await tapRetry();
    expect(h.action).toHaveBeenCalledTimes(2);
    await act(async () => settle[1]());
    expect(container.textContent).toContain('devices.companions.invitation.retryFailed');
  } finally {
    Object.assign(h.params, previous); h.generation = previousAccount; h.link.connectionEpoch = previousEpoch;
    h.action.mockReset();
  }
});
