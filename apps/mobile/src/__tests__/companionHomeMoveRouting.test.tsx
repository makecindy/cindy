// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  disk: new Map<string, string>(),
  route: {} as Record<string, string>,
  get: vi.fn(),
  cloudActors: vi.fn(),
  realm: 'global',
  invoke: vi.fn(),
  router: { replace: vi.fn(), setParams: vi.fn(), back: vi.fn(), dismiss: vi.fn(), canGoBack: () => true },
  auth: { user: { id: 'owner' }, accountGeneration: 1, isAuthenticated: true },
  translation: { t: (key: string) => key, i18n: { language: 'en' } },
  link: {
    openLink: async () => {}, invoke: (...args: unknown[]) => h.invoke(...args), connectionEpoch: 1, status: 'online',
    readDeviceList: async () => ({ devices: [] }), getPresenceAvailability: () => true, onRemoteResourceChanged: () => () => {}, subscribe: () => {}, unsubscribe: () => {},
  },
}));

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => h.disk.get(key) ?? null,
  setItem: async (key: string, value: string) => { h.disk.set(key, value); },
  removeItem: async (key: string) => { h.disk.delete(key); },
  getAllKeys: async () => [...h.disk.keys()],
  multiRemove: async (keys: string[]) => { keys.forEach(key => h.disk.delete(key)); },
} }));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
    Keyboard: { dismiss: vi.fn() },
    View: ({ children }: { children: React.ReactNode }) => createElement('div', null, children),
    StyleSheet: { create: (styles: unknown) => styles },
    Platform: { OS: 'ios' }, Alert: { alert: vi.fn() },
  };
});
vi.mock('expo-file-system', () => ({ File: class {}, Directory: class {}, Paths: { cache: {}, document: {} } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'uuid', getRandomBytes: (size: number) => new Uint8Array(size) }));
vi.mock('expo-secure-store', () => ({ getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} }));
vi.mock('@/platform/appForegroundState', () => ({ getEffectiveAppState: () => 'active', subscribeAppForegroundState: () => ({ remove: () => {} }) }));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return {
    useIsFocused: () => true,
    useFocusEffect: (effect: () => void | (() => void)) => useEffect(() => effect(), [effect]),
    useLocalSearchParams: () => h.route,
    usePathname: () => `/sessions/${h.route.sessionId}`,
    useNavigation: () => ({ replaceParams: vi.fn(), isFocused: () => true, getState: () => undefined }),
    useRouter: () => h.router,
  };
});
vi.mock('expo-router/react-navigation', () => ({ useIsFocused: () => true }));
vi.mock('@/chat/useChatServer', () => {
  const adapter = {
    userId: 'owner', get realm() { return h.realm; }, owner: 'owner', enabled: true,
    current: () => true, subscribeActorsChanged: () => () => undefined,
    client: { capabilities: async () => ({ companionHome: true }), actors: h.cloudActors,
      cindyCompanionIds: async () => [] },
  };
  return { useChatClient: () => adapter };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('react-i18next', () => ({ useTranslation: () => h.translation }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key, language: 'en' }, i18n: { t: (key: string) => key } }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/remoteResources', async original => ({
  ...await original<typeof import('@/device-link/remoteResources')>(),
  getRemoteResource: h.get, invokeRemoteResourceAction: vi.fn(),
}));
vi.mock('@/device-link/focusedTopicSubscription', () => ({ startFocusedTopicSubscription: () => () => {} }));
vi.mock('@/session/useSessionHeaderHeight', () => ({ useSessionHeaderHeight: () => 44 }));
vi.mock('@/session/PluginSessionPage', () => ({ PluginSessionPage: () => null }));
vi.mock('@/session/SideChatTaskBoundary', () => ({ SideChatTaskBoundary: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/session/CindyMakeSessionGate', () => ({
  CindyMakeSessionGate: ({ children }: { children: React.ReactNode }) => children,
  CompanionHomeEntryResolver: () => null,
}));
vi.mock('@/session/SessionTaskDrawer', () => ({ SessionTaskDrawerProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/session/SessionListDrawer', () => ({ SessionListDrawer: () => null }));
vi.mock('@/session/ResidentHomeList', () => ({
  useSessionSidebarWidthPreference: () => ({ width: null }),
  useSessionPaneLayout: () => ({ persistent: false, sidebarWidth: 0, detail: { x: 0, y: 0, width: 400, height: 800 } }),
}));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindowDimensions: () => ({ width: 400, height: 800, fontScale: 1 }),
  useAdaptiveWindow: () => ({ barEdge: 'bottom', width: 400, height: 800, insets: { top: 0, left: 0, right: 0, bottom: 0 }, regions: [], regularWidth: false, reservedRegionsSupported: false }),
  PaneViewportProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: { surface: 'white' } }) }));

const SESSION = 'main-s';
const AIR = { deviceId: 'air', deviceName: 'MacBook Air' };
const PRO = { deviceId: 'pro', deviceName: 'MacBook Pro' };
const row = (host: typeof AIR, timestamp: number) => ({
  key: JSON.stringify([host.deviceId, 'teammates', 'bot', 'bot-1']),
  host,
  item: {
    ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' }, revision: '1',
    display: { title: 'Buddy', timestamp },
    links: [{ rel: 'conversation', target: { kind: 'session' as const, sessionId: SESSION } }],
  },
});

async function coldStartApp() {
  // reset-modules: app cold restart keeps AsyncStorage and drops every in-memory store
  vi.resetModules();
  const [auth, cache, store, sessions, layout, links, transport, resourceSession] = await Promise.all([
    import('@/auth/authOwnerGeneration'), import('@/device-link/remoteResourceCache'),
    import('@/session/remoteSessionStore'), import('@/session/teammateNavigation'),
    import('@/session/SessionTaskLayout'), import('@/session/sessionLinks'),
    import('@/device-link/mobileMakerTransport'), import('@/session/useRemoteResourceSession'),
  ]);
  const { getActiveMobileSessionRealm } = await import('@/config/env');
  h.realm = getActiveMobileSessionRealm();
  auth.setMobileAuthOwner('owner', getActiveMobileSessionRealm());
  await cache.readRemoteResourceSnapshot('owner');
  return { realm: getActiveMobileSessionRealm(), cache, store: store.remoteSessionStore, sessions, layout, links, transport, resourceSession };
}

let root: Root | undefined;
const mount = async (node: React.ReactNode) => {
  act(() => root?.unmount());
  root = createRoot(document.createElement('div'));
  await act(async () => { root!.render(node); });
};
const settle = () => act(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });

const flushCacheWrites = (app: Awaited<ReturnType<typeof coldStartApp>>) =>
  app.cache.markRemoteResourceRead('owner', 'unrelated', 'unrelated', 1);

async function openAirFromListAndGetNotFound(app: Awaited<ReturnType<typeof coldStartApp>>) {
  h.get.mockRejectedValue(Object.assign(new Error('gone'), { code: 'NOT_FOUND' }));
  const preview = app.sessions.teammateSessionPreview(row(AIR, 100), 'owner', 'en')!;
  app.store.upsertDeviceSession(AIR.deviceId, AIR.deviceName, preview);
  h.route = { ...app.sessions.teammateResourceRoute(row(AIR, 100), 'en').params } as Record<string, string>;
  function Probe() {
    app.resourceSession.useRemoteResourceSession(AIR.deviceId, AIR.deviceName, SESSION, false);
    return null;
  }
  await mount(<Probe />);
  await settle();
  await flushCacheWrites(app);
}

async function coldLinkSend(link: string) {
  const app = await coldStartApp();
  app.store.setDeviceSessions(AIR.deviceId, AIR.deviceName, [
    { ...app.sessions.teammateSessionPreview(row(AIR, 100), 'owner', 'en')!, companion: { id: 'bot-1', role: 'canonical' } },
  ]);
  const target = app.links.parseSessionDeepLinkUrl(link)!;
  h.route = { sessionId: target.sessionId, deviceId: target.deviceId!,
    ...(target.messageClientId ? { focusClientId: target.messageClientId } : {}) };
  let routed = '';
  let blocked = false;
  const { useCloudCompanionHome } = await import('@/chat/useCloudCompanion');
  function ReadOwnership() {
    useCloudCompanionHome(true);
    return null;
  }
  await mount(<app.layout.SessionTaskLayout>{chrome => {
    routed = chrome.resolvedDeviceId;
    blocked = Boolean(chrome.companionSendNeedsConfirmation);
    return <ReadOwnership />;
  }}</app.layout.SessionTaskLayout>);
  await settle();
  expect(blocked).toBe(false);
  await app.transport.createMobileMakerTransport({ deviceId: routed, invoke: h.invoke })
    .input.enqueue(SESSION, { clientId: 'message-1', text: 'ping' } as never, {} as never);
  return h.invoke.mock.calls.filter(call => call[1] === 'maker:input:enqueue').map(call => call[0]);
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  h.disk.clear();
  h.route = {};
  h.invoke.mockResolvedValue({});
  h.cloudActors.mockRejectedValue(new Error('fixture offline'));
  h.auth.user.id = 'owner';
  h.link.connectionEpoch = 1;
});
afterEach(() => { act(() => root?.unmount()); root = undefined; });

describe('companion home move with the same main task on both computers', { timeout: 30_000 }, () => {
  it.each([
    ['old computer first', [row(AIR, 100), row(PRO, 100)]],
    ['new computer first', [row(PRO, 100), row(AIR, 100)]],
  ])('keeps the other computer after the old one answers NOT_FOUND, %s', async (_order, rows) => {
    const app = await coldStartApp();
    await app.cache.cacheRemoteResourceItems('owner', 'teammates', rows);
    await app.cache.markRemoteResourceRead('owner', PRO.deviceId, 'bot-1', 500);

    await openAirFromListAndGetNotFound(app);

    expect(app.cache.peekRemoteResourceSnapshot('owner')!.items.teammates!.map(item => item.host.deviceId)).toEqual(['pro']);
    expect(app.cache.peekRemoteResourceReadAt('owner', PRO.deviceId, 'bot-1')).toBe(500);
    expect(app.cache.peekRemoteResourceReadAt('owner', AIR.deviceId, 'bot-1')).toBeNull();
    expect(h.get).toHaveBeenCalledTimes(1);
    expect(h.router.replace).toHaveBeenCalledTimes(1);
  });

  it('sends to the linked new computer once after a cold restart', async () => {
    const app = await coldStartApp();
    await app.cache.cacheRemoteResourceItems('owner', 'teammates', [row(AIR, 100), row(PRO, 100)]);
    await openAirFromListAndGetNotFound(app);

    expect(await coldLinkSend(`cindy://session/${SESSION}?device=pro`)).toEqual(['pro']);
  });

  it.each([
    ['canonical companion', 'bot', 'canonical', false, true],
    ['canonical history anchor', 'bot', 'canonical', true, false],
    ['unidentified bot', 'bot', undefined, false, false],
    ['ordinary task', 'desktop', undefined, false, false],
  ] as const)('preserves browsing and guards a conflicting explicit link for %s', async (_case, source, role, anchored, blocked) => {
    const app = await coldStartApp();
    const preview = app.sessions.teammateSessionPreview(row(AIR, 100), 'owner', 'en')!;
    app.store.setDeviceSessions(AIR.deviceId, AIR.deviceName, [{
      ...preview, source, companion: role ? { id: 'bot-1', role } : undefined,
    }]);
    h.route = { sessionId: SESSION, deviceId: PRO.deviceId, ...(anchored ? { focusClientId: 'message-1' } : {}) };
    const { useCloudCompanionHome } = await import('@/chat/useCloudCompanion');
    let refresh: (() => Promise<void>) | undefined;
    function Probe() {
      refresh = useCloudCompanionHome(true).refresh;
      return null;
    }
    let chrome: import('@/session/SessionTaskLayout').SessionTaskChrome | undefined;
    await mount(<app.layout.SessionTaskLayout>{value => { chrome = value; return <Probe />; }}</app.layout.SessionTaskLayout>);
    expect(chrome?.resolvedDeviceId).toBe(anchored ? PRO.deviceId : AIR.deviceId);
    expect(chrome?.companionSendNeedsConfirmation).toBe(blocked);

    if (blocked) {
      await act(async () => {
        await app.cache.cacheRemoteResourceItems('owner', 'teammates', [row(PRO, 100)]);
        await app.cache.cacheCloudHome('owner', app.realm, {
          supported: true, deviceNames: [],
          actors: [{ id: 'actor-1', kind: 'bot', externalId: 'bot-1', name: 'Buddy', homeDeviceId: 'pro', avatar: null } as never],
        });
      });
      expect(chrome?.resolvedDeviceId).toBe(PRO.deviceId);
      expect(chrome?.companionSendNeedsConfirmation).toBe(true);
      h.cloudActors.mockResolvedValue([{ id: 'actor-1', kind: 'bot', externalId: 'bot-1', name: 'Buddy', homeDeviceId: 'pro', avatar: null }]);
      await act(async () => { await refresh!(); });
      expect(chrome?.companionSendNeedsConfirmation).toBe(false);
    }
  });

  it('does not rewrite an explicit link using restored cloud ownership', async () => {
    const warm = await coldStartApp();
    await warm.cache.cacheRemoteResourceItems('owner', 'teammates', [row(AIR, 100)]);
    await warm.cache.cacheCloudHome('owner', warm.realm, {
      supported: true, deviceNames: [],
      actors: [{ id: 'actor-1', kind: 'bot', externalId: 'bot-1', name: 'Buddy', homeDeviceId: 'air', avatar: null } as never],
    });
    const app = await coldStartApp();
    const preview = app.sessions.teammateSessionPreview(row(AIR, 100), 'owner', 'en')!;
    app.store.setDeviceSessions(AIR.deviceId, AIR.deviceName, [{ ...preview, companion: { id: 'bot-1', role: 'canonical' } }]);
    h.route = { sessionId: SESSION, deviceId: PRO.deviceId };
    let chrome: import('@/session/SessionTaskLayout').SessionTaskChrome | undefined;
    await mount(<app.layout.SessionTaskLayout>{value => { chrome = value; return null; }}</app.layout.SessionTaskLayout>);
    expect(chrome?.resolvedDeviceId).toBe(AIR.deviceId);
    expect(chrome?.companionSendNeedsConfirmation).toBe(true);
    expect(h.router.setParams).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps a mounted draft during ownership change, attachment=%s', async attachment => {
    const app = await coldStartApp();
    const { useIncomingShareComposer } = await import('@/session/useIncomingShareComposer');
    const { createComposerDraftSource } = await import('@/session/composerDraftSource');
    const { textComposerDocument } = await import('@/session/composerDocument');
    const { useCloudCompanionHome } = await import('@/chat/useCloudCompanion');
    const preview = app.sessions.teammateSessionPreview(row(AIR, 100), 'owner', 'en')!;
    app.store.setDeviceSessions(AIR.deviceId, AIR.deviceName, [{ ...preview, companion: { id: 'bot-1', role: 'canonical' } }]);
    h.route = { sessionId: SESSION, deviceId: PRO.deviceId };
    h.cloudActors.mockRejectedValue(new Error('fixture pending'));
    type Chrome = import('@/session/SessionTaskLayout').SessionTaskChrome;
    let chrome: Chrome | undefined;
    let refresh: (() => Promise<void>) | undefined;
    let draft: ReturnType<typeof createComposerDraftSource> | undefined;
    function Probe({ value }: {value: Chrome}) {
      const [source] = React.useState(() => createComposerDraftSource(textComposerDocument('keep synthetic draft')));
      draft = source;
      const cloud = useCloudCompanionHome(true);
      refresh = cloud.refresh;
      useIncomingShareComposer({ destination: '', ready: false, shareRouteHandoff: value.shareRouteHandoff,
        sessionTarget: { deviceId: value.resolvedDeviceId, sessionId: SESSION, draftSource: source,
          hasAttachmentInput: () => attachment, hasPendingAction: () => false, resumeHomeMove: value.resumeHomeMove },
        appendText: () => undefined, attachmentCount: Number(attachment), enqueueUploads: vi.fn(), getPendingUploadCount: () => 0,
        onError: () => undefined });
      return null;
    }
    await mount(<app.layout.SessionTaskLayout>{value => { chrome = value; return <Probe value={value} />; }}</app.layout.SessionTaskLayout>);
    const originalDraft = draft!;
    await act(async () => {
      await app.cache.cacheRemoteResourceItems('owner', 'teammates', [row(PRO, 100)]);
      h.cloudActors.mockResolvedValue([{ id: 'actor-1', kind: 'bot', externalId: 'bot-1', name: 'Buddy', homeDeviceId: 'pro', avatar: null }]);
      await refresh!();
    });
    expect(chrome?.resolvedDeviceId).toBe(AIR.deviceId);
    expect(chrome?.companionSendNeedsConfirmation).toBe(true);
    expect(chrome?.confirmedCompanionDraftMove).toBeDefined();
    if (!attachment) {
      await act(async () => { expect(chrome?.confirmedCompanionDraftMove?.continue()).toBe(true); });
      expect(chrome?.resolvedDeviceId).toBe(PRO.deviceId);
      expect(draft).toBe(originalDraft);
      expect(draft?.getSnapshot().draft).toBe('keep synthetic draft');
    } else {
      expect(chrome?.confirmedCompanionDraftMove?.continue()).toBe(false);
      expect(chrome?.resolvedDeviceId).toBe(AIR.deviceId);
      expect(draft).toBe(originalDraft);
    }
  });

  it('keeps the confirmation gate after normalizing a conflicting link', async () => {
    const app = await coldStartApp();
    const { useCloudCompanionHome } = await import('@/chat/useCloudCompanion');
    const preview = app.sessions.teammateSessionPreview(row(AIR, 100), 'owner', 'en')!;
    app.store.setDeviceSessions(AIR.deviceId, AIR.deviceName, [{ ...preview, companion: { id: 'bot-1', role: 'canonical' } }]);
    await app.cache.cacheRemoteResourceItems('owner', 'teammates', [row(AIR, 100), row(PRO, 100)]);
    h.route = { sessionId: SESSION, deviceId: AIR.deviceId };
    h.router.setParams.mockImplementation(params => { Object.assign(h.route, params); });
    h.cloudActors.mockResolvedValue([{ id: 'actor-1', kind: 'bot', externalId: 'bot-1', name: 'Buddy', homeDeviceId: 'pro', avatar: null }]);
    let chrome: import('@/session/SessionTaskLayout').SessionTaskChrome | undefined;
    let refresh: (() => Promise<void>) | undefined;
    function Probe() {
      refresh = useCloudCompanionHome(true).refresh;
      return null;
    }
    function Page() {
      return <app.layout.SessionTaskLayout>{value => { chrome = value; return <Probe />; }}</app.layout.SessionTaskLayout>;
    }
    await mount(<Page />);
    await act(async () => { await refresh!(); root!.render(<Page />); });
    expect(h.route).toMatchObject({ deviceId: PRO.deviceId, resourceKind: 'bot' });
    expect(chrome?.companionSendHomeBinding).toBe('bot-1');
    expect(chrome?.canSubmitCompanionDraft?.()).toBe(true);

    h.cloudActors.mockRejectedValue(new Error('fixture reconnecting'));
    await act(async () => { await refresh!(); });
    expect(chrome?.companionSendHomeBinding).toBe('bot-1');
    expect(chrome?.canSubmitCompanionDraft?.()).toBe(false);
    h.router.setParams.mockReset();
  });

  it('does not reuse a different account or connection’s ownership reply', async () => {
    const app = await coldStartApp();
    const auth = await import('@/auth/authOwnerGeneration');
    const { useCloudCompanionHome } = await import('@/chat/useCloudCompanion');
    const { useConfirmedCloudCompanionActors } = await import('@/chat/confirmedCloudCompanion');
    let homes: readonly import('@/chat/chatServerClient').ChatActor[] = [];
    let refresh: (() => Promise<void>) | undefined;
    function Probe() {
      homes = useConfirmedCloudCompanionActors(h.link.connectionEpoch);
      refresh = useCloudCompanionHome(true).refresh;
      return null;
    }
    h.cloudActors.mockResolvedValue([{ id: 'actor-1', kind: 'bot', externalId: 'bot-1', name: 'Buddy', homeDeviceId: 'pro', avatar: null }]);
    await mount(<Probe />);
    await act(async () => { await refresh!(); });
    expect(homes.map(actor => actor.homeDeviceId)).toEqual([PRO.deviceId]);
    h.cloudActors.mockRejectedValue(new Error('fixture offline'));
    await act(async () => { h.link.connectionEpoch += 1; root!.render(<Probe />); });
    expect(homes).toEqual([]);
    await act(async () => { auth.setMobileAuthOwner('other', app.realm); root!.render(<Probe />); });
    expect(homes).toEqual([]);
  });

  it('keeps a message link on the computer that created it', async () => {
    const app = await coldStartApp();
    await app.cache.cacheRemoteResourceItems('owner', 'teammates', [row(AIR, 100), row(PRO, 100)]);
    await openAirFromListAndGetNotFound(app);

    expect(await coldLinkSend(`cindy://session/${SESSION}?message=m1&device=air`)).toEqual(['air']);
  });

  it('sends to the computer confirmed by the cloud over an older link', async () => {
    const app = await coldStartApp();
    await app.cache.cacheRemoteResourceItems('owner', 'teammates', [row(AIR, 200), row(PRO, 100)]);
    await app.cache.cacheCloudHome('owner', app.realm, {
      supported: true, deviceNames: [],
      actors: [{ id: 'actor-1', kind: 'bot', externalId: 'bot-1', name: 'Buddy', homeDeviceId: 'pro', avatar: null } as never],
    });

    h.cloudActors.mockResolvedValue([{ id: 'actor-1', kind: 'bot', externalId: 'bot-1', name: 'Buddy', homeDeviceId: 'pro', avatar: null }]);
    expect(await coldLinkSend(`cindy://session/${SESSION}?device=air`)).toEqual(['pro']);
  });
});
