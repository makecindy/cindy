// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commandNeedsRemoteSession, parseMobileLocalSystemCommand } from '@/session/systemCard';
import { parseMobileDesktopCommand } from '@/session/desktopSlashCommands';
import { hasUncreatedHostSession } from '@/session/durableOutbox';
import { createDeviceLinkStateStore, DeviceLinkStateStoreContext, type DeviceLinkStateSnapshot, type DeviceLinkStateStore } from '@/device-link/deviceLinkStateStore';

const h = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  get: vi.fn(),
  language: "en", focused: true,
  appState: 'active' as 'active' | 'background' | 'inactive',
  appStateListeners: new Set<(state: 'active' | 'background' | 'inactive') => void>(),
  t: (key: string) => key, metadataVerified: true,
  resourceId: 'bot-1', sessionId: 'task-1', openSearch: '', resourceHistorySessionId: '', resourceThreadRootSessionId: '', resourceThreadRootClientId: '',
  entry: {} as Record<string, string | undefined>, io: {} as { hold?: Promise<void>; failRead?: boolean },
  markRead: vi.fn(), forget: vi.fn(), reportRead: vi.fn(),
  store: { getInputClearBoundary: vi.fn(), getSessionDeviceId: vi.fn(), upsertDeviceSession: vi.fn(), rebindCompanionSessionDevice: vi.fn(() => true) },
  router: { replace: vi.fn(), setParams: vi.fn() },
  onCanonicalRedirect: vi.fn(),
  auth: { user: { id: 'owner' }, accountGeneration: 1 },
  link: { openLink: vi.fn(), invoke: vi.fn(), connectionEpoch: 1, status: 'online', onRemoteResourceChanged: vi.fn(() => () => {}), subscribe: vi.fn(), unsubscribe: vi.fn() },
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => {
    const saved = h.disk.get(key) ?? null;
    await h.io.hold;
    if (h.io.failRead) throw new Error('disk');
    return saved;
  },
  setItem: async (key: string, value: string) => { h.disk.set(key, value); },
  removeItem: async (key: string) => { h.disk.delete(key); },
} }));
vi.mock('@/session/useCachedCompanionSession', () => ({ useCachedCompanionSession: () => null }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t, i18n: { language: h.language } }) }));
vi.mock('react-native', () => ({
  AppState: {
    get currentState() { return h.appState; },
    addEventListener: (_event: string, listener: (state: 'active' | 'background' | 'inactive') => void) => {
      h.appStateListeners.add(listener);
      return { remove: () => { h.appStateListeners.delete(listener); } };
    },
  },
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useIsFocused: () => h.focused,
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => h.focused ? effect() : undefined, [effect, h.focused]),
    useLocalSearchParams: () => ({ resourceCollectionId: 'teammates', resourceId: h.resourceId, resourceKind: 'bot', openSearch: h.openSearch, resourceHistorySessionId: h.resourceHistorySessionId, resourceThreadRootSessionId: h.resourceThreadRootSessionId, resourceThreadRootClientId: h.resourceThreadRootClientId, ...h.entry }),
    useRouter: () => h.router,
  };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/remoteStatus', async () => ({ ...await vi.importActual<typeof import('@/device-link/remoteStatus')>('@/device-link/remoteStatus'), formatRemoteError: String }));
vi.mock('@/device-link/remoteResources', () => ({ getRemoteResource: h.get, invokeRemoteResourceAction: h.reportRead }));
vi.mock('@/device-link/remoteResourceCache', async () => {
  const { getActiveSelfHostedRelay } = await import('@/device-link/selfHostedRelayRouting');
  return { markRemoteResourceRead: h.markRead, forgetRemoteResource: h.forget,
    remoteResourceStorageKey: (userId: string) => `cache.${userId}.${getActiveSelfHostedRelay()?.relayId ?? ''}` };
});
vi.mock('@/device-link/focusedTopicSubscription', () => ({ startFocusedTopicSubscription: () => () => {} }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: h.store }));
import { useRemoteResourceSession } from '@/session/useRemoteResourceSession';
import { companionReadThrough } from '@/session/teammateUnread';
import { sessionReturnsToTaskList } from '@/session/sessionDrawerNavigation';
import { captureRemoteInputStop } from '@/session/remoteInputStop';
import { createSessionStopRequests } from '@/session/sessionStopRequest';
const screen = ts.createSourceFile('screen.tsx', readFileSync(
  resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function screenReadGate(contentRecoveryKey: string | null, contentSyncedKey: string | null): boolean {
  let argument: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(screen) === 'useRemoteResourceSession') argument = node.arguments[3];
    ts.forEachChild(node, visit);
  };
  visit(screen);
  if (!argument) throw new Error('Missing production companion read gate');
  const compiled = ts.transpileModule(`const gate = ${argument.getText(screen)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function('contentRecoveryKey', 'contentSyncedKey', `
    const currentSession = { id: 'task-1' }, sessionId = 'task-1', connectionEpoch = 1;
    const hasRenderedMessages = true, readAckSyncedKey = 'task-1:1', outboxRecoverySyncHeld = false, loading = false;
    ${compiled}
    return gate;
  `)(contentRecoveryKey, contentSyncedKey);
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let result: ReturnType<typeof useRemoteResourceSession>;
let root: Root | undefined;
let container: HTMLDivElement;
function Probe({ canMarkRead }: { canMarkRead: boolean }) {
  result = useRemoteResourceSession('mac', 'My Mac', h.sessionId, canMarkRead, h.metadataVerified, h.onCanonicalRedirect);
  const { resource } = result;
  return typeof resource?.display.title === 'string' ? resource.display.title : null;
}
async function render(canMarkRead = false, store?: DeviceLinkStateStore) {
  if (!root) { container = document.createElement('div'); root = createRoot(container); }
  const probe = createElement(Probe, { canMarkRead });
  await act(async () => root!.render(store ? createElement(DeviceLinkStateStoreContext.Provider, { value: store }, probe) : probe));
  result.markReadThrough(200);
}
function peerSnapshot(
  status: DeviceLinkStateSnapshot['status'],
  targetStatus: DeviceLinkStateSnapshot['status'],
  targetEpoch: number,
  available: boolean | null = true,
): DeviceLinkStateSnapshot {
  return {
    status, connectionEpoch: 1,
    getConnectionState: (id) => id === 'mac'
      ? { status: targetStatus, connectionEpoch: targetEpoch, connectionIssue: null }
      : { status, connectionEpoch: 1, connectionIssue: null },
    getPresenceAvailability: (id) => id === 'mac' ? available : null,
  };
}
beforeEach(() => { vi.clearAllMocks(); h.io = {}; h.disk.clear(); h.reportRead.mockReset(); h.entry = {}; h.link.openLink.mockResolvedValue(undefined); h.openSearch = ''; h.resourceHistorySessionId = ''; h.resourceThreadRootSessionId = ''; h.resourceThreadRootClientId = ''; h.auth.accountGeneration = 1; h.metadataVerified = true; h.focused = true; h.language = "en"; h.resourceId = 'bot-1'; h.sessionId = 'task-1'; h.link.status = 'online'; h.link.connectionEpoch = 1; h.store.getSessionDeviceId.mockReturnValue(undefined); });
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.useRealTimers(); });

describe('companion task visibility refresh', () => {
  it('acknowledges only the rendered reply, even when the profile snapshot lags behind it', async () => {
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { lastReplyAt: 200 } });
    container = document.createElement('div'); root = createRoot(container);
    await act(async () => root!.render(createElement(Probe, { canMarkRead: true })));
    expect(h.markRead).not.toHaveBeenCalled();
    result.markReadThrough(100);
    expect(h.markRead).toHaveBeenLastCalledWith('owner', 'mac', 'bot-1', 100);
    result.markReadThrough(300);
    expect(h.markRead).toHaveBeenLastCalledWith('owner', 'mac', 'bot-1', 300);
  });
  it('does not mark read until the entered task has rendered its synchronized history', async () => {
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { lastReplyAt: 200 } });
    await render(false);
    expect(h.markRead).not.toHaveBeenCalled();
    await render(true);
    expect(h.markRead).toHaveBeenCalledWith('owner', 'mac', 'bot-1', 200);
  });
  it('keeps the gap reply unread until the snapshot after the exact subscription ACK is applied', async () => {
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { lastReplyAt: 200 } });
    await render(screenReadGate(null, null));
    expect(h.markRead).not.toHaveBeenCalled();
    const ack = JSON.stringify(['mac', 'task-1', 1, 7]);
    await render(screenReadGate(ack, null));
    expect(h.markRead).not.toHaveBeenCalled();
    await render(screenReadGate(ack, JSON.stringify(['mac', 'task-1', 1, 6])));
    expect(h.markRead).not.toHaveBeenCalled();
    await render(screenReadGate(ack, ack));
    expect(h.markRead).toHaveBeenCalledExactlyOnceWith('owner', 'mac', 'bot-1', 200);
  });
  it.each(['resource', 'link', 'session', 'disconnect'])('preserves unread when opening fails at %s', async (stage) => {
    h.get.mockResolvedValue({ links: stage === 'link' ? [] : [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-2' } }], display: { lastReplyAt: 200 } });
    if (stage === 'resource') h.get.mockRejectedValue(new Error('[NOT_FOUND] missing'));
    h.link.invoke.mockRejectedValue(new Error(stage === 'disconnect' ? 'NOT_CONNECTED' : '[NOT_FOUND] missing task'));
    await render(true);
    expect(h.markRead).not.toHaveBeenCalled();
    expect(h.onCanonicalRedirect).not.toHaveBeenCalled();
  });
  it('waits for the replacement task to enter instead of clearing unread on navigation', async () => {
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-2' } }], display: { lastReplyAt: 200 } });
    h.link.invoke.mockResolvedValue({ id: 'task-2', source: 'bot' });
    await render(true);
    expect(h.onCanonicalRedirect).toHaveBeenCalledExactlyOnceWith({ collectionId: 'teammates', kind: 'bot', id: 'bot-1' });
    expect(h.onCanonicalRedirect).toHaveBeenCalledBefore(h.router.setParams);
    expect(h.router.setParams).toHaveBeenCalledWith({ sessionId: 'task-2' });
    expect(h.markRead).not.toHaveBeenCalled();
  });
  it.each([Object.assign(new Error('gone'), { code: 'NOT_FOUND' }), new Error('[NOT_FOUND] resource missing'),
    Object.assign(new Error('revoked'), { code: 'ACCESS_REVOKED' }), new Error('[PERMISSION_DENIED] resource revoked')])('leaves the cached task when the host rejects the resource', async (error) => {
    h.get.mockRejectedValue(error);
    await render();
    expect(h.router.replace).toHaveBeenCalledWith({ pathname: '/resources/[collectionId]/[resourceId]', params: {
      collectionId: 'teammates', resourceId: 'bot-1', resourceKind: 'bot', deviceId: 'mac', deviceName: 'My Mac',
    } });
    expect(h.forget).toHaveBeenCalledWith('owner', 'bot-1', 'mac');
  });
  it.each(['NOT_FOUND', 'ACCESS_REVOKED'])('keeps the drill-down entry when resource access fails with %s', async (code) => {
    h.entry = { sessionEntry: 'drillDown' };
    h.get.mockRejectedValue(Object.assign(new Error('Resource unavailable'), { code }));
    await render();
    expect(h.router.replace).toHaveBeenCalledExactlyOnceWith({ pathname: '/resources/[collectionId]/[resourceId]', params: {
      collectionId: 'teammates', resourceId: 'bot-1', resourceKind: 'bot', deviceId: 'mac', deviceName: 'My Mac',
      sessionEntry: 'drillDown',
    } });
  });
  it('keeps the deletion settings mounted until the Host responds', async () => {
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Test buddy' } });
    await render();
    const finish = result.beginDeletion?.();
    h.get.mockRejectedValue(Object.assign(new Error('[NOT_FOUND] resource missing'), { code: 'IPC_ERROR' }));
    await act(async () => result.retry());
    expect(h.router.replace).not.toHaveBeenCalled();
    expect(result.resource?.display.title).toBe('Test buddy');
    expect(result.ready).toBe(false);
    expect(result.canCompose).toBe(false);
    expect(result.error).toBeNull();
    await act(async () => finish?.());
    expect(h.router.replace).toHaveBeenCalledOnce();
  });
  it('retains recovery for a transient connection failure', async () => {
    h.get.mockRejectedValue(new Error('NOT_CONNECTED'));
    await render();
    expect(h.router.replace).not.toHaveBeenCalled();
    expect(h.forget).not.toHaveBeenCalled();
  });
  it('ignores a visibility rejection belonging to the previous account', async () => {
    let reject!: (error: Error) => void;
    h.get.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    await render();
    h.get.mockReturnValueOnce(new Promise(() => {}));
    h.auth.accountGeneration = 2;
    await render();
    await act(async () => reject(new Error('[NOT_FOUND] old owner')));
    expect(h.router.replace).not.toHaveBeenCalled();
  });
});

it.each(['zh-CN', 'zh-TW', 'en', 'ja', 'ko', "es", "fr", "de", "pt-PT", "pt-BR"])('sends the viewing locale %s and reloads when it changes', async (locale) => {
  h.get.mockImplementation(async () => ({ revision: 'same', links: [], display: { title: h.language } }));
  h.language = locale;
  await render();
  expect(h.get).toHaveBeenLastCalledWith(h.link.invoke, { deviceId: 'mac', deviceName: 'My Mac' },
    { collectionId: 'teammates', id: 'bot-1', kind: 'bot' }, locale);
  h.language = locale === 'en' ? 'ja' : 'en';
  await render();
  expect(h.get.mock.calls.at(-1)?.[3]).toBe(h.language);
  expect(container.textContent).toBe(h.language);
});

it('shows the clicked identity immediately but waits for resource and session validation before read/control readiness', async () => {
  const { readRemoteCollectionCache, writeRemoteCollectionCache } = await import('@/device-link/remoteResourceAvailability');
  const owner = 'owner:1';
  readRemoteCollectionCache(owner, 'teammates');
  writeRemoteCollectionCache(owner, 'teammates', [{ key: 'fixture', host: { deviceId: 'mac', deviceName: 'My Mac' }, item: {
    ref: { collectionId: 'teammates', id: 'bot-1', kind: 'bot' }, revision: 'cached', display: { title: 'Cached teammate' },
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }],
  } }]);
  let finish!: (value: unknown) => void;
  h.metadataVerified = false;
  h.get.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  await render(true);
  expect(container.textContent).toBe('Cached teammate');
  expect(result.ready).toBe(false);
  expect(h.markRead).not.toHaveBeenCalled();
  await act(async () => finish({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Cached teammate', lastReplyAt: 42 } }));
  expect(result.ready).toBe(false);
  h.metadataVerified = true; await render(true);
  expect(result.ready).toBe(true);
  expect(h.markRead).toHaveBeenCalledExactlyOnceWith('owner', 'mac', 'bot-1', 200);
  expect(h.get).toHaveBeenCalledTimes(1);
  expect(h.link.invoke).not.toHaveBeenCalled();
});
it('does not refetch the profile when history becomes readable', async () => {
  h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Teammate', lastReplyAt: 12 } });
  await render(false); await render(true);
  expect(h.get).toHaveBeenCalledTimes(1);
});
it('keeps dispatch unavailable on a transient lookup error and retries in place', async () => {
  vi.useFakeTimers();
  h.get.mockRejectedValue(new Error('NOT_CONNECTED'));
  await render(true);
  await act(async () => vi.advanceTimersByTimeAsync(7750));
  expect(result.ready).toBe(false); expect(result.error).toContain('NOT_CONNECTED');
  h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Teammate' } });
  await act(async () => result.retry());
  expect(result.ready).toBe(true); expect(result.error).toBe(null);
  expect(h.router.replace).not.toHaveBeenCalled();
});
it('does not allow a changed canonical link to authorize the old conversation', async () => {
  h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-2' } }], display: { title: 'Teammate' } });
  h.link.invoke.mockResolvedValue({ id: 'task-2', source: 'bot' });
  await render(true);
  expect(result.ready).toBe(false);
  expect(h.router.setParams).toHaveBeenCalledWith({ sessionId: 'task-2' });
  expect(h.markRead).not.toHaveBeenCalled();
});

it('revalidates on refocus without blanking the identity and keeps controls closed during the read', async () => {
  h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Teammate' } });
  await render(false); expect(result.ready).toBe(true);
  h.focused = false; await render(false); expect(result.ready).toBe(false);
  h.get.mockReturnValue(new Promise(() => {}));
  h.focused = true; await render(false);
  expect(container.textContent).toBe('Teammate'); expect(result.ready).toBe(false);
  expect(h.get).toHaveBeenCalledTimes(2);
});
it('never exposes a cached prior-account identity while the new account lookup is pending', async () => {
  h.get.mockResolvedValue({ links: [], display: { title: 'Old account' } });
  await render(false);
  h.auth.accountGeneration++; h.get.mockReturnValue(new Promise(() => {}));
  await render(false);
  expect(container.textContent).toBe(''); expect(result.ready).toBe(false);
});
it('keeps invitation preparation in its existing recovery screen, with no controls or read receipt', async () => {
  h.entry = { sessionEntry: 'taskList', taskListEntry: 'sidebar' };
  h.get.mockResolvedValue({ links: [], display: { title: 'Preparing' }, blocks: [{ id: 'invitation', primitive: 'status', data: { stage: 'skills' } }] });
  await render(true);
  expect(result.ready).toBe(false); expect(h.markRead).not.toHaveBeenCalled();
  expect(h.router.replace).toHaveBeenCalledWith({ pathname: '/resources/[collectionId]/[resourceId]', params: {
    collectionId: 'teammates', resourceId: 'bot-1', resourceKind: 'bot', deviceId: 'mac', deviceName: 'My Mac',
    sessionEntry: 'taskList', taskListEntry: 'sidebar',
  } });
});

it('drops a late response when switching companions and fences a disconnected/reconnected entry', async () => {
  let finish!: (value: unknown) => void;
  h.get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await render(true);
  h.resourceId = 'bot-2'; h.sessionId = 'task-2';
  h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-2' } }], display: { title: 'Second' } });
  await render(true); expect(container.textContent).toBe('Second'); expect(result.ready).toBe(true);
  await act(async () => finish({ links: [], display: { title: 'First' } }));
  expect(container.textContent).toBe('Second'); expect(h.router.replace).not.toHaveBeenCalled();
  h.link.status = 'offline'; await render(true);
  expect(container.textContent).toBe('Second'); expect(result.ready).toBe(false);
  h.link.status = 'online'; h.link.connectionEpoch++; h.get.mockReturnValue(new Promise(() => {}));
  await render(true); expect(result.ready).toBe(false);
});

it('validates the companion through its retained target path when relay signaling is offline', async () => {
  const store = createDeviceLinkStateStore(peerSnapshot('connecting', 'online', 7));
  h.reportRead.mockResolvedValue({ effects: [] });
  h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Direct', lastReadAt: 100 } });
  await render(true, store);
  expect(result.ready).toBe(true);
  expect(h.link.openLink).toHaveBeenCalledExactlyOnceWith('mac');
  expect(h.markRead).toHaveBeenCalledExactlyOnceWith('owner', 'mac', 'bot-1', 200);
  await act(async () => store.publish({ ...peerSnapshot('online', 'online', 7), connectionEpoch: 2 }));
  expect(h.get).toHaveBeenCalledTimes(1);
});

it('preserves offline drafts and rejects late read receipts when only the companion target becomes unavailable', async () => {
  const store = createDeviceLinkStateStore(peerSnapshot('online', 'online', 7));
  const profile = { links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Last known companion', lastReadAt: 100 } };
  h.get.mockResolvedValue(profile);
  h.reportRead.mockResolvedValue({ effects: [] });
  await render(true, store);
  const delayedRead = result.markReadThrough;
  h.markRead.mockClear();
  h.reportRead.mockClear();
  await act(async () => store.publish(peerSnapshot('online', 'online', 7, false)));
  expect(result.ready).toBe(false);
  expect(result.canCompose).toBe(true);
  expect(container.textContent).toBe('Last known companion');
  delayedRead(250);
  expect(h.markRead).not.toHaveBeenCalled();
  expect(h.reportRead).not.toHaveBeenCalled();
  let resolveProfile!: (value: typeof profile) => void;
  h.get.mockReturnValueOnce(new Promise(resolve => { resolveProfile = resolve; }));
  await act(async () => store.publish(peerSnapshot('online', 'online', 7)));
  expect(result.ready).toBe(false);
  delayedRead(260);
  expect(h.markRead).not.toHaveBeenCalled();
  expect(h.get).toHaveBeenCalledTimes(2);
  await act(async () => resolveProfile(profile));
  expect(result.ready).toBe(true);
  result.markReadThrough(300);
  expect(h.markRead).toHaveBeenCalledExactlyOnceWith('owner', 'mac', 'bot-1', 300);
});

it('revalidates companion readiness when just the target connection epoch changes', async () => {
  const store = createDeviceLinkStateStore(peerSnapshot('online', 'online', 7));
  const profile = { links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Companion' } };
  let resolveOldProfile!: (value: typeof profile) => void;
  h.get.mockReturnValueOnce(new Promise(resolve => { resolveOldProfile = resolve; }));
  await render(false, store);
  h.get.mockResolvedValue({ ...profile, display: { title: 'Reconnected companion' } });
  await act(async () => store.publish(peerSnapshot('online', 'online', 8)));
  await act(async () => resolveOldProfile(profile));
  expect(result.ready).toBe(true);
  expect(h.get).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('Reconnected companion');
});

it.each([false, true].flatMap(ready => [false, true].flatMap(cancelling =>
  [undefined, 'running', 'create-failed'].map(status => ({ ready, status, cancelling })))))(
  'keeps composing for dispatch readiness=$ready except during failed creation handoff ($status, cancelling=$cancelling)', ({ ready, status, cancelling }) => {
  const expressions = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) expressions.set(node.name.getText(screen), node.initializer.getText(screen));
    ts.forEachChild(node, visit);
  };
  visit(screen);
  const names = ['canUseComposer', 'remoteTransportUnavailable', 'remoteRealtimeControlsUnavailable', 'outboxConnectionState'];
  const code = names.map(name => `const ${name} = ${expressions.get(name)};`).join('\n');
  const gates = new Function('ready', 'creationTask', 'cancellingCreation', `
    const useMemo = compute => compute();
    const companionEntry = { ready, canCompose: true }, sessionOperationLayout = { canUseComposer: true }, sessionResourceCards = { blocked: false };
    const status = 'online', targetAvailableForDispatch = true, isDeviceUnresponsive = false, outboxRecoverySyncHeld = false, loading = false;
    ${ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText}
    return { canUseComposer, remoteRealtimeControlsUnavailable, outboxConnectionState };
  `)(ready, status ? { status } : undefined, cancelling);
  expect(gates.canUseComposer).toBe(!cancelling && status !== 'create-failed');
  expect(gates.remoteRealtimeControlsUnavailable).toBe(!ready);
  expect(gates.outboxConnectionState.autoRecoveringError).toBe(!ready);
});

it.each(['confirming', 'failed'])('keeps new input untouched when send races a restored %s cancellation', async state => {
  let sendNode: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'send') sendNode = node;
    ts.forEachChild(node, visit);
  };
  visit(screen);
  const code = ts.transpileModule(sendNode!.getText(screen), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  const setSending = vi.fn();
  const acquireSessionMessageWork = vi.fn(() => { throw new Error('send-handoff-started'); });
  const record = { deviceId: 'host', item: { sessionId: 'task' }, state, cancelRequested: true, creation: {} };
  let records = [record];
  const scope = {
    deviceId: 'host', sessionId: 'task', getCurrentMobileOutboxRecords: () => records,
    hasUncreatedHostSession, messageEditSubmittingRef: { current: false }, composerDraftHydrated: true, boundByokNeedsReselection: false,
    voiceState: 'idle', messageEditingRef: { current: null }, sendInFlightRef: { current: false },
    sending: false, setSending, sendingClientIdRef: { current: null }, setSendingMessage: vi.fn(), sessionStopRequests: createSessionStopRequests(),
    createOutboxClientId: () => 'follow-up', queueEditingRef: { current: null }, remoteSessionStore: { acquireSessionMessageWork },
  };
  const send = new Function(...Object.keys(scope), `${code}; return send;`)(...Object.values(scope));
  await expect(send({ independentText: 'Keep this input' })).resolves.toBeUndefined();
  expect(setSending).not.toHaveBeenCalled();
  expect(acquireSessionMessageWork).not.toHaveBeenCalled();
  records = [{ ...record, deviceId: 'another-host' }];
  await expect(send({ independentText: 'Allowed input' })).rejects.toThrow('send-handoff-started');
  expect(acquireSessionMessageWork).toHaveBeenCalledTimes(1);
});

it('keeps the composer document when cancellation begins during the native input flush', async () => {
  let sendNode: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'send') sendNode = node;
    ts.forEachChild(node, visit);
  };
  visit(screen);
  const code = ts.transpileModule(sendNode!.getText(screen), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  let finishFlush!: (document: object) => void;
  const input = { flushDocument: vi.fn(() => new Promise<object>(resolve => { finishFlush = resolve; })) };
  let records: object[] = [];
  const release = vi.fn(), handoff = vi.fn(), setSending = vi.fn(), releaseBackgroundSend = vi.fn();
  const scope = {
    deviceId: 'host', sessionId: 'task', getCurrentMobileOutboxRecords: () => records,
    hasUncreatedHostSession, messageEditSubmittingRef: { current: false }, composerDraftHydrated: true, boundByokNeedsReselection: false,
    canUseComposer: true, currentSession: { id: 'task' }, status: 'online',
    holdBackgroundConnection: vi.fn(), beginBackgroundWork: vi.fn(),
    beginOutboxBackgroundSend: vi.fn(() => releaseBackgroundSend), createOutboxClientId: () => 'follow-up',
    voiceState: 'idle', messageEditingRef: { current: null }, sendInFlightRef: { current: false },
    sending: false, setSending, sendingClientIdRef: { current: null }, setSendingMessage: vi.fn(), sessionStopRequests: createSessionStopRequests(),
    composerDocumentRef: { current: {} }, composerDocumentProjectedText: () => 'Keep this input',
    remoteSessionStore: { acquireSessionMessageWork: () => ({ release }) },
    getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: () => true, beginSendHandoff: () => handoff,
    composerInputRef: { current: input }, queueEditingRef: { current: null },
    params: {}, readRouteParam: () => undefined,
    outboxSessionAliveRef: { current: 'task' }, deviceIdRef: { current: 'host' },
  };
  const send = new Function(...Object.keys(scope), `${code}; return send;`)(...Object.values(scope));
  const sending = send();
  expect(input.flushDocument).toHaveBeenCalledOnce();
  records = [{ deviceId: 'host', item: { sessionId: 'task' }, state: 'confirming', cancelRequested: true, creation: {} }];
  finishFlush({ version: 1, nodes: [{ type: 'text', text: 'Keep this input' }] });
  await expect(sending).resolves.toBeUndefined();
  expect(releaseBackgroundSend).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(setSending).toHaveBeenLastCalledWith(false);
  expect(scope.sendInFlightRef.current).toBe(false);
});

it('does not save or clear a follow-up when cancellation starts during message reference hydration', async () => {
  let sendNode: ts.FunctionDeclaration | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'send') sendNode = node;
    ts.forEachChild(node, visit);
  };
  visit(screen);
  const code = ts.transpileModule(sendNode!.getText(screen), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  const document = { version: 1, nodes: [{ type: 'session-link', messageClientId: 'quoted-message' }] };
  let finishHydration!: (document: object) => void;
  const hydrate = vi.fn(() => new Promise<object>(resolve => { finishHydration = resolve; }));
  let records: object[] = [];
  const release = vi.fn(), applyComposerDocument = vi.fn(), add = vi.fn(), releaseBackgroundSend = vi.fn();
  const scope = {
    deviceId: 'host', sessionId: 'task', getCurrentMobileOutboxRecords: () => records,
    hasUncreatedHostSession, messageEditSubmittingRef: { current: false }, composerDraftHydrated: true, boundByokNeedsReselection: false,
    voiceState: 'idle', messageEditingRef: { current: null }, sendInFlightRef: { current: false },
    sending: false, setSending: vi.fn(), sendingClientIdRef: { current: null }, setSendingMessage: vi.fn(), sessionStopRequests: createSessionStopRequests(),
    remoteSessionStore: { acquireSessionMessageWork: () => ({ release }) },
    getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: () => true, beginSendHandoff: () => vi.fn(() => false),
    composerInputRef: { current: { blur: vi.fn() } }, queueEditingRef: { current: null }, composerDocumentRef: { current: document },
    outboxSessionAliveRef: { current: 'task' }, deviceIdRef: { current: 'host' }, slashCommandsRef: { current: [] },
    params: {}, readRouteParam: () => undefined,
    composerDocumentProjectedText: () => 'Keep this quoted follow-up',
    serializeComposerDocument: () => ({ text: 'Keep this quoted follow-up' }),
    voiceDictationScope: () => 'scope', voiceDictationMarks: { has: () => false }, canUseComposer: true,
    attachments: [], pendingUploads: [], currentSession: { id: 'task', permissionMode: 'auto' },
    status: 'online', holdBackgroundConnection: vi.fn(), beginBackgroundWork: vi.fn(),
    beginOutboxBackgroundSend: vi.fn(() => releaseBackgroundSend),
    outboxConnectionBlockedNow: () => true, invalidateHistoryRecoveryNavigation: vi.fn(),
    getPendingCompanionReplyQuote: () => null, pendingReplyScope: 'scope', getPendingUploadCount: () => 0,
    attachmentsRef: { current: [] }, pendingSkillSelectionRef: { current: null },
    parseMobileLocalSystemCommand: () => null, parseMobileDesktopCommand: () => null, hasPastePlaceholders: () => false,
    readSessionRowNow: () => null, canConfigureSessionModel: false, commandNeedsRemoteSession: () => false,
    extractMobileSessionReferences: () => [], outboxDispatchBlockedNow: () => true, runtimeOptions: null,
    permissionModeOrAsk: () => 'auto', setComposerVoiceHoldArmed: vi.fn(), Keyboard: { dismiss: vi.fn() },
    createOutboxClientId: () => 'follow-up', dismissPromptRecommendation: vi.fn(), taskAutoArchive: { cancelPending: vi.fn() },
    emptyComposerDocument: () => ({ version: 1, nodes: [] }), hydrateComposerMessageReferenceBodies: hydrate,
    composerDocumentsEqual: (left: unknown, right: unknown) => left === right,
    resolvePastedSessionLinkLabel: vi.fn(), applyComposerDocument, mobileDurableOutbox: { add },
    exitQuestionReading: vi.fn(),
    cancelRouteFocusJump: vi.fn(),
    requestMessageListFollowLatest: () => { throw new Error('send-continued-after-cancellation'); },
  };
  const send = new Function(...Object.keys(scope), `${code}; return send;`)(...Object.values(scope));
  const sending = send({ documentOverride: document });
  expect(hydrate).toHaveBeenCalledOnce();
  records = [{ deviceId: 'host', item: { sessionId: 'task' }, state: 'confirming', cancelRequested: true, creation: {} }];
  finishHydration(document);
  await expect(sending).resolves.toBeUndefined();
  expect(add).not.toHaveBeenCalled();
  expect(applyComposerDocument).not.toHaveBeenCalled();
  expect(releaseBackgroundSend).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(scope.sendInFlightRef.current).toBe(false);
});

const companionChange = { collectionId: 'teammates', resourceRefs: [{ collectionId: 'teammates', kind: 'bot', id: 'bot-1' }] };
const messageChange = { ...companionChange, activity: { kind: 'message', sessionId: 'task-1' } };
const profile = { links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Teammate', lastReadAt: 100 } };
function pushChange(payload: object) {
  const [changed] = h.link.onRemoteResourceChanged.mock.calls.at(-1) as unknown as [(device: string, payload: object) => void];
  act(() => changed('mac', payload));
}

function screenStop(stop: ReturnType<typeof vi.fn>) {
  const names = ['remoteTransportUnavailable', 'hostStopUnavailable', 'remoteStopUnavailable', 'composerStopDisabled', 'stopSession'];
  const declarations = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(screen))) {
      declarations.set(node.name.getText(screen), node.getText(screen));
    }
    ts.forEachChild(node, visit);
  };
  visit(screen);
  const code = names.map(name => `const ${declarations.get(name)};`).join('\n');
  const scope = {
    companionEntry: result, deviceId: 'mac', sessionId: h.sessionId, status: 'online', targetAvailableForDispatch: true,
    isDeviceUnresponsive: false, outboxRecoverySyncHeld: false, canUseComposer: result.canCompose, sessionSettingsLocked: false,
    composerLayout: { stop: { disabled: false } }, Platform: { OS: 'ios' }, queueBusy: false,
    maker: { input: { stop } }, captureRemoteInputStop, playHaptic: vi.fn(), setError: vi.fn(),
    canStopBeforeArrival: false, canStopQueue: false, canStopCurrentRun: true, sendInFlightRef: { current: false },
    outboxConnectionDispatchBlocked: false, sessionStopRequests: createSessionStopRequests(),
    remoteSessionStore: { captureInputProjectionAuthorityEpoch: () => 1 }, applyProjectionIfCurrent: vi.fn(),
  };
  return new Function(...Object.keys(scope), `${code} return { disabled: composerStopDisabled, press: stopSession };`)(...Object.values(scope));
}

it('keeps the iOS stop entry usable through continuous message and read updates without releasing sends or reads', async () => {
  vi.useFakeTimers();
  h.get.mockResolvedValueOnce(profile).mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(profile), 200)));
  h.reportRead.mockResolvedValue({ effects: [] });
  await render(true);
  h.markRead.mockClear();
  h.reportRead.mockClear();
  const stop = vi.fn().mockResolvedValue(true);
  for (let i = 0; i < 5; i++) {
    pushChange(messageChange);
    expect(result.stopReady).toBe(true);
    pushChange({ ...companionChange, activity: { kind: 'read-position' } });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(result.ready).toBe(false);
    expect(result.stopReady).toBe(true);
    result.markReadThrough(300);
  }
  expect(h.get).toHaveBeenCalledTimes(6);
  expect(h.markRead).not.toHaveBeenCalled();
  expect(h.reportRead).not.toHaveBeenCalled();
  const button = screenStop(stop);
  expect(button.disabled).toBe(false);
  button.press();
  expect(stop).toHaveBeenCalledExactlyOnceWith('task-1', { keepQueue: true, pauseQueue: true, stopTrigger: 'stop-button' });
  await act(async () => vi.advanceTimersByTimeAsync(100));
  expect(result.ready).toBe(true);
});

it('keeps the main chat stop entry usable while topics of the same teammate keep receiving messages', async () => {
  vi.useFakeTimers();
  h.get.mockResolvedValueOnce(profile).mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(profile), 200)));
  await render();
  for (let i = 0; i < 5; i++) {
    pushChange({ ...companionChange, activity: { kind: 'topic-message' } });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(result.ready).toBe(false);
    expect(result.stopReady).toBe(true);
  }
  pushChange(companionChange);
  expect(result.stopReady).toBe(false);
  pushChange({ ...companionChange, activity: { kind: 'topic-message' } });
  expect(result.stopReady).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(result.ready).toBe(true);
});

it.each(['topic-message', 'read-position'])('keeps an open topic writable through %s updates until its binding is in doubt', async kind => {
  vi.useFakeTimers();
  h.resourceThreadRootSessionId = 'main-chat';
  h.resourceThreadRootClientId = 'root';
  const topics = (status: string) => ({ dmThreadsSupported: true, sessions: [{ id: 'task-1', role: 'thread', status,
    threadRoot: { rootSessionId: 'main-chat', rootClientId: 'root' } }] });
  h.get.mockResolvedValue(profile);
  h.link.invoke.mockResolvedValue(topics('active'));
  await render();
  expect(result).toMatchObject({ ready: true, stopReady: true, canCompose: true });
  pushChange({ ...companionChange, activity: { kind } });
  expect(result).toMatchObject({ ready: false, stopReady: true, canCompose: true });
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(result).toMatchObject({ ready: true, stopReady: true, canCompose: true });
  pushChange({ ...companionChange, activity: { kind } });
  pushChange(companionChange);
  expect(result).toMatchObject({ ready: false, stopReady: false, canCompose: false });
  h.link.invoke.mockResolvedValue(topics('archived'));
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(result).toMatchObject({ ready: false, stopReady: false, canCompose: false });
});

it('keeps an open topic verified when its parent main chat receives a message while still revalidating and rejecting unrelated sessions', async () => {
  vi.useFakeTimers();
  h.resourceThreadRootSessionId = 'main-chat';
  h.resourceThreadRootClientId = 'root';
  const topics = (status: string) => ({ dmThreadsSupported: true, sessions: [{ id: 'task-1', role: 'thread', status,
    threadRoot: { rootSessionId: 'main-chat', rootClientId: 'root' } }] });
  h.get.mockResolvedValue(profile);
  h.link.invoke.mockResolvedValue(topics('active'));
  await render();
  expect(result).toMatchObject({ ready: true, stopReady: true, canCompose: true });
  expect(h.get).toHaveBeenCalledTimes(1);

  pushChange({ ...companionChange, activity: { kind: 'message', sessionId: 'main-chat' } });
  expect(result).toMatchObject({ ready: false, stopReady: true, canCompose: true });
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(h.get).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ ready: true, stopReady: true, canCompose: true });

  pushChange({ ...companionChange, activity: { kind: 'message', sessionId: 'unrelated-chat' } });
  expect(result).toMatchObject({ ready: false, stopReady: false, canCompose: false });
  h.link.invoke.mockResolvedValue(topics('archived'));
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(h.get).toHaveBeenCalledTimes(3);
  expect(result).toMatchObject({ ready: false, stopReady: false, canCompose: false });
});

it('keeps the session screen companionThreadRoot memoized across ready blips and marks non-recoverable errors revoked', async () => {
  const { useMemo } = await import('react');
  const { isAutoRecoveringRemoteError } = await import('@/device-link/remoteStatus');
  const names = ['companionThreadRootRevoked', 'companionThreadRoot'];
  const declarations = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(screen))) {
      declarations.set(node.name.getText(screen), node.getText(screen));
    }
    ts.forEachChild(node, visit);
  };
  visit(screen);
  const body = names.map((name) => `const ${declarations.get(name)};`).join('\n');
  const compiled = ts.transpileModule(
    `function ScreenRootProbe({ companionEntry, isDeviceAccessRevoked, companionName, onCapture }) {
      const deviceId = 'mac';
      ${body}
      onCapture(companionThreadRoot);
      return companionThreadRoot ?? null;
    }`,
    { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const renderedProps: Array<Record<string, unknown>> = [];
  const capturedElements: unknown[] = [];
  function FakeCompanionThreadRoot(props: Record<string, unknown>) {
    renderedProps.push(props);
    return null;
  }
  const ScreenRootProbe = new Function(
    'React', 'useMemo', 'isAutoRecoveringRemoteError', 'CompanionThreadRoot',
    `${compiled}\nreturn ScreenRootProbe;`,
  )({ createElement }, useMemo, isAutoRecoveringRemoteError, FakeCompanionThreadRoot);

  const probeContainer = document.createElement('div');
  const probeRoot = createRoot(probeContainer);
  const baseEntry = {
    ready: true,
    stopReady: true,
    threadRootSessionId: 'main-chat',
    threadRootClientId: 'root-1',
    error: null as string | null,
  };
  try {
    await act(async () => probeRoot.render(createElement(ScreenRootProbe, {
      companionEntry: baseEntry,
      isDeviceAccessRevoked: false,
      companionName: 'Design Bot',
      onCapture: (el: unknown) => capturedElements.push(el),
    })));
    await act(async () => probeRoot.render(createElement(ScreenRootProbe, {
      companionEntry: { ...baseEntry, ready: false },
      isDeviceAccessRevoked: false,
      companionName: 'Design Bot',
      onCapture: (el: unknown) => capturedElements.push(el),
    })));
    expect(capturedElements[1]).toBe(capturedElements[0]);
    expect(renderedProps.at(-1)).toMatchObject({ enabled: true, revoked: false });

    await act(async () => probeRoot.render(createElement(ScreenRootProbe, {
      companionEntry: { ...baseEntry, ready: false, stopReady: false, error: 'NOT_CONNECTED' },
      isDeviceAccessRevoked: false,
      companionName: 'Design Bot',
      onCapture: (el: unknown) => capturedElements.push(el),
    })));
    expect(renderedProps.at(-1)).toMatchObject({ enabled: false, revoked: false });

    await act(async () => probeRoot.render(createElement(ScreenRootProbe, {
      companionEntry: { ...baseEntry, ready: false, stopReady: false, error: '[ACCESS_REVOKED]' },
      isDeviceAccessRevoked: false,
      companionName: 'Design Bot',
      onCapture: (el: unknown) => capturedElements.push(el),
    })));
    expect(renderedProps.at(-1)).toMatchObject({ enabled: false, revoked: true });

    await act(async () => probeRoot.render(createElement(ScreenRootProbe, {
      companionEntry: { ...baseEntry, ready: false, stopReady: false, error: null },
      isDeviceAccessRevoked: true,
      companionName: 'Design Bot',
      onCapture: (el: unknown) => capturedElements.push(el),
    })));
    expect(renderedProps.at(-1)).toMatchObject({ enabled: false, revoked: true });
  } finally {
    act(() => probeRoot.unmount());
  }
});

it('can finish binding verification during activity but ignores a late response after switching sessions', async () => {
  vi.useFakeTimers();
  let verify!: (value: typeof profile) => void;
  let late!: (value: typeof profile) => void;
  h.get.mockReturnValueOnce(new Promise(resolve => { verify = resolve; }))
    .mockReturnValueOnce(new Promise(resolve => { late = resolve; }))
    .mockReturnValueOnce(new Promise(() => {}));
  await render();
  pushChange(messageChange);
  expect(result.stopReady).toBe(false);
  await act(async () => verify(profile));
  expect(result.stopReady).toBe(true);
  expect(result.ready).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(300));
  h.sessionId = 'task-2';
  await render();
  await act(async () => late(profile));
  const stop = vi.fn();
  const button = screenStop(stop);
  expect(button.disabled).toBe(true);
  button.press();
  expect(stop).not.toHaveBeenCalled();
  expect(h.router.setParams).not.toHaveBeenCalled();
});

it.each([
  { ...messageChange, activity: { kind: 'message', sessionId: 'other' } },
  { ...messageChange, resourceRefs: [] },
  { ...messageChange, resourceRefs: [...companionChange.resourceRefs, { ...companionChange.resourceRefs[0], id: 'other' }] },
  { ...companionChange, activity: { kind: 'unknown' } },
])('requires fresh verification for ambiguous or mismatched activity %#', async change => {
  vi.useFakeTimers();
  h.get.mockResolvedValue(profile);
  await render();
  expect(result.stopReady).toBe(true);
  pushChange(change);
  expect(result.stopReady).toBe(false);
  pushChange(messageChange);
  expect(result.stopReady).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(result.ready).toBe(true);
  expect(h.get).toHaveBeenCalledTimes(2);
});

it('invalidates an in-flight activity read on a generic push inside the same timer and handles revocation', async () => {
  vi.useFakeTimers();
  let finish!: (value: typeof profile) => void;
  h.get.mockResolvedValueOnce(profile).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(Object.assign(new Error('revoked'), { code: 'ACCESS_REVOKED' }));
  await render();
  pushChange(messageChange);
  await act(async () => vi.advanceTimersByTimeAsync(300));
  pushChange(messageChange);
  pushChange(companionChange);
  expect(result.stopReady).toBe(false);
  await act(async () => finish(profile));
  expect(result.stopReady).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(h.get).toHaveBeenCalledTimes(3);
  expect(h.router.replace).toHaveBeenCalledOnce();
  const stop = vi.fn();
  const button = screenStop(stop);
  expect(button.disabled).toBe(true);
  button.press();
  expect(stop).not.toHaveBeenCalled();
});

it('closes controls immediately on a resource push, keeps the title, and coalesces revalidation', async () => {
  vi.useFakeTimers();
  try {
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Teammate' } });
    await render();
    expect(result.ready).toBe(true);
    const changed = (h.link.onRemoteResourceChanged.mock.calls as unknown as Array<[(device: string, payload: object) => void]>)[0][0];
    let finish!: (resource: unknown) => void;
    h.get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    act(() => {
      changed('mac', { collectionId: 'teammates' });
      changed('mac', { collectionId: 'teammates' });
    });
    expect(result.ready).toBe(false);
    expect(container.textContent).toBe('Teammate');
    expect(h.get).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTime(300));
    expect(h.get).toHaveBeenCalledTimes(2);
    expect(result.ready).toBe(false);
    await act(async () => finish({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Teammate' } }));
    expect(result.ready).toBe(true);
  } finally { vi.useRealTimers(); }
});


it.each(['failed', 'identity'])('keeps %s invitation history visible without enabling writes', async stage => {
  h.openSearch = '1';
  h.get.mockResolvedValue({
    blocks: [{ id: 'invitation', primitive: 'status', data: { stage } }],
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }],
    display: { title: 'Recovering teammate', lastReplyAt: 200 },
  });
  await render(true);
  expect(h.router.replace).not.toHaveBeenCalled();
  expect(container.textContent).toBe('Recovering teammate');
  expect(result.ready).toBe(false);
  expect(h.markRead).not.toHaveBeenCalled();

  h.openSearch = '';
  h.resourceHistorySessionId = '';
  await render(true);
  expect(h.router.replace).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/resources/[collectionId]/[resourceId]' }));
});

it('validates the canonical task in failed invitation history and restores controls after recovery', async () => {
  h.openSearch = '1';
  const resource = {
    blocks: [{ id: 'invitation', primitive: 'status', data: { stage: 'failed' } }],
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-2' } }],
    display: { title: 'Recovering teammate' },
  };
  h.get.mockResolvedValue(resource);
  h.link.invoke.mockResolvedValue({ id: 'task-2', source: 'bot' });
  await render();
  expect(h.router.setParams).toHaveBeenCalledWith({ sessionId: 'task-2' });
  expect(result.ready).toBe(false);
  h.sessionId = 'task-2';
  await render();
  expect(result.ready).toBe(false);
  h.get.mockResolvedValue({ ...resource, blocks: [{ id: 'invitation', primitive: 'status', data: { stage: 'ready' } }] });
  await act(async () => result.retry());
  expect(result.ready).toBe(true);
});

it('still leaves failed invitation history when the host revokes the resource', async () => {
  h.openSearch = '1';
  h.get.mockRejectedValue(new Error('[NOT_FOUND] resource missing'));
  await render();
  expect(result.ready).toBe(false);
  expect(h.router.replace).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/resources/[collectionId]/[resourceId]' }));
});

it('keeps local editing and durable queuing available offline, and reopens only the target on recovery', async () => {
  const { readRemoteCollectionCache, writeRemoteCollectionCache } = await import('@/device-link/remoteResourceAvailability');
  readRemoteCollectionCache('owner:1', 'teammates');
  writeRemoteCollectionCache('owner:1', 'teammates', [{ key: 'offline', host: { deviceId: 'mac', deviceName: 'My Mac' }, item: {
    ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' }, revision: 'cached', display: { title: 'Cached teammate' },
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }],
  } }]);
  h.link.status = 'offline'; await render();
  expect(container.textContent).toBe('Cached teammate');
  expect(result.canCompose).toBe(true); expect(result.ready).toBe(false);
  expect(h.get).not.toHaveBeenCalled(); expect(h.link.openLink).not.toHaveBeenCalled();
  h.link.status = 'online'; h.link.connectionEpoch++;
  h.get.mockResolvedValue({ display: { title: 'Recovered teammate' }, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }] });
  await render();
  expect(h.link.openLink).toHaveBeenCalledExactlyOnceWith('mac');
  expect(result.ready).toBe(true); expect(container.textContent).toBe('Recovered teammate');
  expect(h.link.invoke).not.toHaveBeenCalled(); expect(h.markRead).not.toHaveBeenCalled();
});

it.each(['ACCESS_REVOKED', 'REMOTE_DISABLED', 'NOT_FOUND'])('closes local queuing and dispatch on explicit rejection %s without retrying', async code => {
  vi.useFakeTimers(); h.get.mockRejectedValue(Object.assign(new Error(code), { code }));
  await render(); expect(result.canCompose).toBe(false); expect(result.ready).toBe(false);
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(h.get).toHaveBeenCalledTimes(1);
});

it('rebinds a canonical bot redirect when the session was previously cached on another computer, and rejects non-bot conflicts', async () => {
  h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-2' } }], display: { title: 'Moved bot' } });
  h.link.invoke.mockResolvedValue({ id: 'task-2', source: 'bot' });
  h.store.getSessionDeviceId.mockReturnValue('old-mac');
  h.store.rebindCompanionSessionDevice.mockReturnValueOnce(true);
  await render(true);
  expect(h.store.rebindCompanionSessionDevice).toHaveBeenCalledExactlyOnceWith('mac', 'My Mac', { id: 'task-2', source: 'bot' });
  expect(h.router.setParams).toHaveBeenCalledWith({ sessionId: 'task-2' });

  h.router.setParams.mockClear();
  h.store.rebindCompanionSessionDevice.mockReturnValueOnce(false);
  await act(async () => result.retry());
  expect(h.router.setParams).not.toHaveBeenCalled();
  expect(result.error).toContain('devices.resources.noConversation');
});

it.each(['/context', '/learn keep this', '/help', 'keep this message'])('preserves offline command drafts without blocking local text: %s', draft => {
  let guard: ts.IfStatement | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isIfStatement(node) && node.expression.getText(screen).includes('commandNeedsRemoteSession(')) guard = node;
    ts.forEachChild(node, visit);
  };
  visit(screen);
  if (!guard) throw new Error('Missing production remote-command guard');
  const error = vi.fn();
  const consume = vi.fn();
  const run = new Function('args', `
    const { earlyLocalCommand, earlyDesktopCommand, commandNeedsRemoteSession, connectionDispatchBlockedAtSend,
      companionEntry, setError, consume } = args;
    const readSessionRowNow = () => ({ id: 'existing' });
    const isRemoteSessionMissing = () => false;
    const t = key => key, sendInFlightRef = { current: true }, setSending = () => {};
    ${guard!.getText(screen)}
    consume();
  `);
  for (const [ready, blocked] of [[false, false], [true, true]]) {
    error.mockClear(); consume.mockClear();
    run({ earlyLocalCommand: parseMobileLocalSystemCommand(draft), earlyDesktopCommand: parseMobileDesktopCommand(draft),
      commandNeedsRemoteSession, connectionDispatchBlockedAtSend: blocked, companionEntry: { ready }, setError: error, consume });
    const remote = draft.startsWith('/context') || draft.startsWith('/learn');
    expect(consume).toHaveBeenCalledTimes(remote ? 0 : 1);
    expect(error).toHaveBeenCalledTimes(remote ? 1 : 0);
  }
});

it.each([true, false])('keeps a searched historical transcript read-only after verifying ownership (%s)', async owned => {
  h.resourceHistorySessionId = 'task-1';
  h.get.mockResolvedValue({ display: { title: 'Melody' }, links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'current-chat' } }] });
  h.link.invoke.mockResolvedValue({ sessions: [{ id: owned ? 'task-1' : 'unrelated', role: 'history', status: 'archived' }] });
  await render(true);
  expect(result.canCompose).toBe(false);
  expect(result.ready).toBe(false);
  expect(result.error === null).toBe(owned);
  expect(h.router.setParams).not.toHaveBeenCalled();
  expect(h.markRead).not.toHaveBeenCalled();
});

it.each([true, false])('verifies the exact private-topic binding before enabling replies (%s)', async (matches) => {
  h.sessionId = 'topic-1'; h.resourceThreadRootSessionId = 'old-main'; h.resourceThreadRootClientId = 'root-1';
  h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { lastReplyAt: 200 } });
  h.link.invoke.mockResolvedValue({ dmThreadsSupported: true, sessions: [{ id: 'topic-1', role: 'thread', status: 'active',
    threadRoot: { rootSessionId: 'old-main', rootClientId: matches ? 'root-1' : 'somebody-else' } }] });
  await render(true);
  expect(result.ready).toBe(matches);
  expect(result.canCompose).toBe(matches);
  expect(h.router.setParams).not.toHaveBeenCalled();
  expect(h.markRead).not.toHaveBeenCalled();
  h.link.connectionEpoch += 1;
  let resolve!: (value: unknown) => void;
  h.link.invoke.mockReturnValue(new Promise(r => { resolve = r; }));
  await render(true);
  expect(result.ready).toBe(false);
  expect(result.canCompose).toBe(false);
  await act(async () => resolve({ dmThreadsSupported: false }));
  expect(result.ready).toBe(false);
});

describe('reporting reads to the computer', () => {
  const readRequest = (input: Record<string, unknown>) => [expect.anything(), { deviceId: 'mac', deviceName: 'My Mac' },
    { collectionId: 'teammates', actionId: 'read', resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' }, input }, 'en'];
  it('reports the shown reply once, retries after a failure, and stays quiet for older hosts', async () => {
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { lastReplyAt: 300, lastReadAt: 100 } });
    h.reportRead.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ effects: [] });
    container = document.createElement('div'); root = createRoot(container);
    await act(async () => root!.render(createElement(Probe, { canMarkRead: true })));
    await act(async () => result.markReadThrough(200));
    expect(h.reportRead).toHaveBeenLastCalledWith(...readRequest({ at: 200 }));
    await act(async () => result.markReadThrough(200));
    expect(h.reportRead).toHaveBeenCalledTimes(2);
    await act(async () => result.markReadThrough(200));
    await act(async () => result.markReadThrough(50));
    expect(h.reportRead).toHaveBeenCalledTimes(2);
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { lastReplyAt: 300 } });
    h.reportRead.mockClear();
    await act(async () => root!.unmount()); root = undefined; container = document.createElement('div'); root = createRoot(container);
    await act(async () => root!.render(createElement(Probe, { canMarkRead: true })));
    await act(async () => result.markReadThrough(300));
    expect(h.markRead).toHaveBeenLastCalledWith('owner', 'mac', 'bot-1', 300);
    expect(h.reportRead).not.toHaveBeenCalled();
  });
  it('reports a topic read with the topic session and keeps the main chat position untouched', async () => {
    h.sessionId = 'topic-1'; h.resourceThreadRootSessionId = 'task-1'; h.resourceThreadRootClientId = 'root-1';
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { lastReplyAt: 400, lastReadAt: 400 } });
    h.link.invoke.mockResolvedValue({ dmThreadsSupported: true, sessions: [{ id: 'topic-1', role: 'thread', status: 'active',
      threadRoot: { rootSessionId: 'task-1', rootClientId: 'root-1' } }] });
    h.reportRead.mockResolvedValue({ effects: [] });
    container = document.createElement('div'); root = createRoot(container);
    await act(async () => root!.render(createElement(Probe, { canMarkRead: true })));
    await act(async () => result.markReadThrough(250));
    expect(h.reportRead).toHaveBeenLastCalledWith(...readRequest({ at: 250, threadSessionId: 'topic-1' }));
    expect(h.markRead).not.toHaveBeenCalled();
  });

  const enterTopic = (id = 'topic-1') => {
    h.sessionId = id; h.resourceThreadRootSessionId = 'task-1'; h.resourceThreadRootClientId = 'root-1';
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { lastReplyAt: 400, lastReadAt: 400 } });
    h.link.invoke.mockResolvedValue({ dmThreadsSupported: true, sessions: ['topic-1', 'topic-2'].map(topic => ({ id: topic, role: 'thread', status: 'active',
      threadRoot: { rootSessionId: 'task-1', rootClientId: 'root-1' } })) });
  };
  const open = async (canMarkRead = true) => {
    if (root) await act(async () => root!.unmount());
    container = document.createElement('div'); root = createRoot(container);
    await act(async () => root!.render(createElement(Probe, { canMarkRead })));
    await act(async () => {});
  };
  const sent = () => h.reportRead.mock.calls.map(call => call[2].input);

  it('sends an undelivered topic read again once the connection returns, without seeing the reply again', async () => {
    enterTopic();
    h.reportRead.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ effects: [] });
    await open();
    await act(async () => result.markReadThrough(250));
    expect(sent()).toEqual([{ at: 250, threadSessionId: 'topic-1' }]);
    h.link.connectionEpoch = 2;
    await act(async () => root!.render(createElement(Probe, { canMarkRead: false })));
    await act(async () => {});
    expect(sent()).toEqual([{ at: 250, threadSessionId: 'topic-1' }, { at: 250, threadSessionId: 'topic-1' }]);
    h.link.connectionEpoch = 3;
    await act(async () => root!.render(createElement(Probe, { canMarkRead: false })));
    await act(async () => {});
    expect(sent()).toHaveLength(2);
    expect(h.markRead).not.toHaveBeenCalled();
  });

  it('sends an undelivered read the next time that same topic opens and never for another chat', async () => {
    enterTopic();
    h.reportRead.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ effects: [] });
    await open();
    await act(async () => result.markReadThrough(250));
    h.reportRead.mockClear();
    enterTopic('topic-2'); await open();
    expect(sent()).toEqual([]);
    h.sessionId = 'task-1'; h.resourceThreadRootSessionId = ''; h.resourceThreadRootClientId = ''; await open();
    expect(sent()).toEqual([]);
    enterTopic(); await open(false);
    expect(sent()).toEqual([{ at: 250, threadSessionId: 'topic-1' }]);
    h.reportRead.mockClear();
    await open(false);
    expect(sent()).toEqual([]);
  });

  it('keeps a newer undelivered read when an earlier one is confirmed late', async () => {
    enterTopic();
    let confirm!: (value: unknown) => void;
    h.reportRead.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; })).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ effects: [] });
    await open();
    await act(async () => result.markReadThrough(250));
    await act(async () => result.markReadThrough(350));
    await act(async () => confirm({ effects: [] }));
    h.reportRead.mockClear();
    await open(false);
    expect(sent()).toEqual([{ at: 350, threadSessionId: 'topic-1' }]);
  });

  it('settles an undelivered main chat read from the computer’s own later position', async () => {
    const main = (lastReadAt: number) => h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { lastReplyAt: 300, lastReadAt } });
    main(100);
    h.reportRead.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ effects: [] });
    await open();
    await act(async () => result.markReadThrough(200));
    h.reportRead.mockClear();
    main(300); await open(false);
    expect(sent()).toEqual([]);
    main(100); await open(false);
    expect(sent()).toEqual([]);
  });

  it('counts a partly accepted read only up to the computer’s answer and clears it the next time the end is seen', async () => {
    enterTopic();
    h.reportRead.mockResolvedValueOnce({ effects: [], lastReadAt: 249 }).mockResolvedValue({ effects: [], lastReadAt: 350 });
    await open();
    await act(async () => result.markReadThrough(350));
    await act(async () => {});
    expect(sent()).toEqual([{ at: 350, threadSessionId: 'topic-1' }]);
    expect(h.disk.size).toBe(0);
    await act(async () => result.markReadThrough(350));
    expect(sent()).toEqual([{ at: 350, threadSessionId: 'topic-1' }, { at: 350, threadSessionId: 'topic-1' }]);
    await act(async () => result.markReadThrough(350));
    expect(sent()).toHaveLength(2);
  });

  it('leaves the rest of a partly accepted read alone until the end is seen again', async () => {
    enterTopic();
    h.reportRead.mockResolvedValueOnce({ effects: [], lastReadAt: 249 }).mockResolvedValue({ effects: [], lastReadAt: 350 });
    await open();
    await act(async () => result.markReadThrough(350));
    await act(async () => result.retry());
    await act(async () => {});
    expect(result.ready).toBe(true);
    expect(sent()).toHaveLength(1);
    await open(false);
    await act(async () => {});
    expect(result.ready).toBe(true);
    expect(sent()).toHaveLength(1);
    await act(async () => root!.render(createElement(Probe, { canMarkRead: true })));
    expect(sent()).toHaveLength(1);
    await act(async () => result.markReadThrough(350));
    expect(sent()).toHaveLength(2);
  });

  it('never repeats a read on its own while the computer keeps answering with an earlier position', async () => {
    enterTopic();
    vi.useFakeTimers();
    try {
      h.reportRead.mockResolvedValue({ effects: [], lastReadAt: 100 });
      await open();
      await act(async () => { result.markReadThrough(350); result.markReadThrough(350); });
      expect(sent()).toHaveLength(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(sent()).toHaveLength(1);
      await act(async () => result.markReadThrough(350));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(sent()).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it('does not let a late partial answer replace a newer read', async () => {
    enterTopic();
    let answer!: (value: unknown) => void;
    h.reportRead.mockReturnValueOnce(new Promise(resolve => { answer = resolve; })).mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ effects: [], lastReadAt: 450 });
    await open();
    await act(async () => result.markReadThrough(350));
    await act(async () => result.markReadThrough(450));
    await act(async () => answer({ effects: [], lastReadAt: 249 }));
    h.reportRead.mockClear();
    await open(false);
    expect(sent()).toEqual([{ at: 450, threadSessionId: 'topic-1' }]);
  });

  describe('when the relay changes', () => {
    const relay = async (relayId: string | null) => {
      const { setActiveSelfHostedRelay } = await import('@/device-link/selfHostedRelayRouting');
      await act(async () => setActiveSelfHostedRelay(relayId ? { relayId, name: relayId, baseUrl: `https://${relayId}.test`, credential: 'c', signing: null } as never : null));
    };
    const pendingOn = (relayId: string) => h.disk.get(`cache.owner.${relayId}.pendingReads`);
    afterEach(() => relay(null));

    it('settles an answer that was under way only where it was asked', async () => {
      await relay('b'); enterTopic();
      h.reportRead.mockRejectedValueOnce(new Error('offline'));
      await open();
      await act(async () => result.markReadThrough(200));
      await relay('a');
      let answer!: (value: unknown) => void;
      h.reportRead.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
      h.link.connectionEpoch += 1;
      await open();
      await act(async () => result.markReadThrough(250));
      expect(pendingOn('a')).toContain('250');
      h.get.mockReturnValue(new Promise(() => {}));
      await relay('b');
      await act(async () => answer({ effects: [], lastReadAt: 250 }));
      expect(pendingOn('a')).toBeUndefined();
      expect(pendingOn('b')).toContain('200');
    });

    it('does not send a stored read to the relay that was switched to while it loaded', async () => {
      await relay('a'); enterTopic();
      h.reportRead.mockRejectedValueOnce(new Error('offline'));
      await open();
      await act(async () => result.markReadThrough(250));
      h.reportRead.mockClear();
      let load!: () => void;
      h.io.hold = new Promise(resolve => { load = resolve; });
      await open(false);
      await relay('b');
      h.io.hold = undefined;
      await act(async () => load());
      await act(async () => {});
      expect(h.reportRead).not.toHaveBeenCalled();
      expect(pendingOn('a')).toContain('250');
    });
  });

  it('keeps the other undelivered reads when the saved list cannot be loaded', async () => {
    enterTopic();
    h.reportRead.mockRejectedValue(new Error('offline'));
    await open();
    await act(async () => result.markReadThrough(250));
    const saved = [...h.disk.values()];
    enterTopic('topic-2'); await open();
    h.io.failRead = true;
    await act(async () => result.markReadThrough(300));
    expect(sent()).toHaveLength(2);
    expect([...h.disk.values()]).toEqual(saved);
  });

  it.each(['background', 'loading'])('does not count a topic as read while it is %s', async reason => {
    enterTopic();
    h.reportRead.mockResolvedValue({ effects: [] });
    await open(reason !== 'loading');
    if (reason === 'background') h.appState = 'background';
    try {
      await act(async () => {
        if (reason === 'background') h.appStateListeners.forEach(listener => listener('background'));
        result.markReadThrough(250);
      });
      expect(h.reportRead).not.toHaveBeenCalled();
      expect(h.disk.size).toBe(0);
    } finally { h.appState = 'active'; }
  });

  it('re-verifies companion readiness when appForegroundState reconciles active while raw AppState stays background', async () => {
    vi.useFakeTimers();
    const { noteUserForegroundInteraction, resetAppForegroundStateForTests } = await import('@/platform/appForegroundState');
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: { title: 'Max' } });
    try {
      await render(true);
      expect(result.ready).toBe(true);
      expect(h.get).toHaveBeenCalledTimes(1);

      await act(async () => {
        h.appState = 'background';
        for (const listener of [...h.appStateListeners]) listener('background');
      });
      expect(result.ready).toBe(false);

      await act(async () => {
        vi.advanceTimersByTime(600);
        expect(noteUserForegroundInteraction('touch')).toBe(true);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(h.appState).toBe('background');
      expect(h.get).toHaveBeenCalledTimes(2);
      expect(result.ready).toBe(true);
    } finally {
      h.appState = 'active';
      h.appStateListeners.clear();
      resetAppForegroundStateForTests();
    }
  });
});

it('gives the main chat no way to mark replies as read while the topic list covers it', () => {
  const mark = vi.fn();
  expect(companionReadThrough(true, false, mark)).toBe(mark);
  expect(companionReadThrough(true, true, mark)).toBeUndefined();
  expect(companionReadThrough(false, false, mark)).toBeUndefined();
});

describe('opening a topic from a notification', () => {
  const thread = (patch: Record<string, unknown> = {}) => ({ id: 'topic-1', role: 'thread', status: 'active',
    threadRoot: { rootSessionId: 'task-1', rootClientId: 'root-1' }, ...patch });
  const plainTask = { resourceCollectionId: undefined, resourceKind: undefined, resourceId: undefined,
    resourceThreadRootSessionId: undefined, resourceThreadRootClientId: undefined, sessionEntry: 'drillDown' };
  const openTopic = async (notified: boolean) => {
    h.sessionId = 'topic-1'; h.resourceThreadRootSessionId = 'task-1'; h.resourceThreadRootClientId = 'root-1';
    h.entry = notified ? { notificationResponse: 'id:1' } : {};
    container = document.createElement('div'); root = createRoot(container);
    await act(async () => root!.render(createElement(Probe, { canMarkRead: true })));
    await act(async () => {});
  };
  beforeEach(() => {
    h.get.mockResolvedValue({ links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'task-1' } }], display: {} });
  });

  it.each([
    ['archived', [thread({ status: 'archived' })]],
    ['deleted', []],
    ['left without its first message', [thread({ threadRoot: null })]],
  ])('shows the ordinary task when the topic was %s', async (_name, sessions) => {
    h.link.invoke.mockResolvedValue({ dmThreadsSupported: true, sessions });
    await openTopic(true);
    expect(h.router.setParams).toHaveBeenCalledExactlyOnceWith(plainTask);
    expect(result.error).toBeNull();
    h.entry = { ...h.entry, ...plainTask };
    await act(async () => root!.render(createElement(Probe, { canMarkRead: true })));
    expect(result).toMatchObject({ ready: true, canCompose: true, error: null, threadRootSessionId: '' });
    expect(sessionReturnsToTaskList({ ...h.entry, taskListEntry: 'sidebar' }, false, false)).toBe(false);
    expect(h.router.replace).not.toHaveBeenCalled();
  });

  it('shows the ordinary task when the teammate itself is gone', async () => {
    h.get.mockRejectedValue(Object.assign(new Error('gone'), { code: 'NOT_FOUND' }));
    await openTopic(true);
    expect(h.router.setParams).toHaveBeenCalledExactlyOnceWith(plainTask);
    expect(h.router.replace).not.toHaveBeenCalled();
  });

  it('keeps today’s error for an unavailable topic opened inside the app', async () => {
    h.link.invoke.mockResolvedValue({ dmThreadsSupported: true, sessions: [] });
    await openTopic(false);
    expect(result.error).toContain('devices.resources.noConversation');
    expect(h.router.setParams).not.toHaveBeenCalled();
  });

  it.each([
    ['the connection drops', () => h.link.invoke.mockRejectedValue(new Error('NOT_CONNECTED'))],
    ['the profile fails to load', () => h.link.invoke.mockRejectedValue(new Error('timeout'))],
    ['the profile comes back empty', () => h.link.invoke.mockResolvedValue(null)],
    ['access is revoked', () => h.get.mockRejectedValue(Object.assign(new Error('revoked'), { code: 'ACCESS_REVOKED' }))],
  ])('does not mistake a topic for an unavailable one when %s', async (_name, fail) => {
    fail();
    await openTopic(true);
    expect(h.router.setParams).not.toHaveBeenCalled();
    expect(result.ready).toBe(false);
  });

  it('stays on a topic that was already open when it is archived later', async () => {
    h.link.invoke.mockResolvedValue({ dmThreadsSupported: true, sessions: [thread()] });
    await openTopic(true);
    expect(result.ready).toBe(true);
    h.link.invoke.mockResolvedValue({ dmThreadsSupported: true, sessions: [thread({ status: 'archived' })] });
    await act(async () => result.retry());
    await act(async () => {});
    expect(h.router.setParams).not.toHaveBeenCalled();
    expect(result.error).toContain('devices.resources.noConversation');
  });
});
