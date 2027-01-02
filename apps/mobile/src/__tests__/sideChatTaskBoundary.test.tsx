import { sessionSwipeReturnsToSource } from '@/session/sessionDrawerNavigation';
import { forwardNavigationLock } from '@/utils/navigationLock';
import { SessionDrawerNavigationContext } from '@/session/SessionDrawerNavigationContext';
// @vitest-environment jsdom
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SideChatTaskBoundary } from '../session/SideChatTaskBoundary';
import { createComposerDraftSource } from '../session/composerDraftSource';
import { textComposerDocument } from '../session/composerDocument';
import { useIncomingShareComposer } from '../session/useIncomingShareComposer';
import { SessionTaskLayout, type SessionTaskChrome } from '../session/SessionTaskLayout';
import { NewSessionLayout } from '../session/NewSessionLayout';
import type { ComponentProps } from 'react';
import type { SessionListDrawer } from '../session/SessionListDrawer';
import type { RemoteSessionListItem } from '../session/sessionList';
import { collectVisibleHomeSessionItems } from '../session/sessionRemovalNavigation';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import {
  __resetIncomingShareForTest,
  currentIncomingShareBatch,
  incomingShareDestination,
  selectIncomingShareDestination,
  stageIncomingShareBatch,
} from '@/session/incomingShare';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { peekRemoteCollectionReplies, readRemoteCollectionCache, writeRemoteCollectionCache } from '@/device-link/remoteResourceAvailability';
import { dedupeMigratedTeammateRows } from '@/session/companionHomeResolution';
import { teammateResourceRoute, teammateSessionPreview } from '@/session/teammateNavigation';
import { buildQueuedTextMessage, EMPTY_INPUT_PROJECTION } from '@/session/inputProjection';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { useRemoteResourceSession } from '@/session/useRemoteResourceSession';
import { useRemoteResourceList } from '@/session/useRemoteResourceList';
import { REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';

const state = vi.hoisted(() => ({
  link: { status: 'online', connectionEpoch: 4, getPresenceAvailability: () => true, openLink: vi.fn(),
    invoke: vi.fn(), onRemoteResourceChanged: () => () => {}, subscribe: async () => {}, unsubscribe: async () => {} },
  blockGate: false,
  focused: true,
  persistent: true,
  back: vi.fn(),
  dismiss: vi.fn(),
  canGoBack: true,
  navigationState: undefined as { index: number; routes: { name: string }[] } | undefined,
  replace: vi.fn(),
  setParams: vi.fn(),
  dismissKeyboard: vi.fn(),
  listeners: new Set<(deviceId: string, sessionId: string) => void>(),
  route: { deviceId: 'host', sessionId: 'child' } as Record<string, string>,
  sidebar: null as ComponentProps<typeof SessionListDrawer> | null,
  source: 'local',
  replaceParams: vi.fn(),
  outboxRecords: [] as DurableOutboxRecord[],
  outboxListeners: new Set<() => void>(),
  companionHomeTarget: null as { deviceId: string; deviceName?: string; botId: string; sessionId?: string } | null,
  canonicalDeviceMap: {} as Record<string, string>,
  sessions: [] as Array<{ id: string; deviceLinkDeviceId?: string; deviceLinkDeviceName?: string; canonicalDeviceId?: string; source?: string }>,
  gateCalls: [] as Array<{ sessionId: string; deviceId?: string }>,
  resolverCalls: [] as Array<{
    deviceId: string; deviceName: string; botId: string; onResolved: (sessionId: string) => void; onBack: () => void;
    sessionEntry?: string; taskListEntry?: string;
  }>,
}));
vi.mock('@/session/mobileDurableOutbox', () => ({
  mobileDurableOutbox: {
    getSnapshot: () => state.outboxRecords,
    subscribe: (listener: () => void) => {
      state.outboxListeners.add(listener);
      return () => { state.outboxListeners.delete(listener); };
    },
  },
}));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    Keyboard: { dismiss: state.dismissKeyboard },
    View: ({ children }: { children: React.ReactNode }) => createElement('div', null, children),
    StyleSheet: { create: (styles: unknown) => styles },
    Platform: { OS: 'ios' }, Alert: { alert: vi.fn() },
  };
});
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => state.link }));
vi.mock('@/platform/appForegroundState', () => ({ getEffectiveAppState: () => 'active', subscribeAppForegroundState: () => ({ remove() {} }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({
  isAuthenticated: true, accountGeneration: 1, user: { id: 'share-owner' }, getAccessToken: async () => 'token',
}) }));
vi.mock('expo-router', () => ({
  useFocusEffect: (effect: () => void | (() => void)) => React.useEffect(effect, [effect]),
  useIsFocused: () => state.focused,
  useLocalSearchParams: () => state.route,
  usePathname: () => `/sessions/${state.route.sessionId}`,
  useNavigation: () => ({
    replaceParams: state.replaceParams, isFocused: () => state.focused, getState: () => state.navigationState,
  }),
  useRouter: () => React.useMemo(() => ({
    back: state.back, dismiss: state.dismiss, canGoBack: () => state.canGoBack, replace: state.replace, setParams: state.setParams,
  }), []),
}));
vi.mock('expo-router/react-navigation', () => ({ useIsFocused: () => state.focused }));
vi.mock('@/session/useSessionHeaderHeight', () => ({ useSessionHeaderHeight: () => 44 }));
vi.mock('../session/remoteSessionStore', () => ({
  remoteSessionStore: {
    getSessions: () => state.sessions,
    getSessionDeviceId: (sessionId: string) =>
      state.sessions.find((item) => item.id === sessionId)?.deviceLinkDeviceId ?? state.route.deviceId,
    resolveCanonicalDeviceId: (deviceId: string | null | undefined) =>
      deviceId ? (state.canonicalDeviceMap[deviceId] ?? deviceId) : null,
    getCompanionHomeTarget: vi.fn(() => state.companionHomeTarget),
    getCompanionHomeDeviceId: () => state.companionHomeTarget?.deviceId ?? null,
    onSessionRemoved: (listener: (deviceId: string, sessionId: string) => void) => {
      state.listeners.add(listener);
      return () => { state.listeners.delete(listener); };
    },
  },
  useRemoteSessionLinkTarget: (id: string) => state.sessions.find(item => item.id === id) ?? null,
  useRemoteSessionDetail: () => ({ source: state.source }),
}));
vi.mock('../session/PluginSessionPage', () => ({ PluginSessionPage: () => null }));
vi.mock('../session/CindyMakeSessionGate', () => ({
  CindyMakeSessionGate: ({ sessionId, deviceId, children }: { sessionId: string; deviceId?: string; children: React.ReactNode }) => {
    state.gateCalls.push({ sessionId, deviceId });
    return state.blockGate ? null : children;
  },
  CompanionHomeEntryResolver: (props: typeof state.resolverCalls[number]) => {
    state.resolverCalls.push(props);
    return null;
  },
}));
vi.mock('../session/RecentMessageHistories', () => ({
  MessageHistoryOverlay: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../session/NativeResidentHistory', () => ({ NativeTaskDrawerHost: null, NativeHistoryHost: null, NativeHistorySlot: null }));
vi.mock('react-native-reanimated', () => ({ cancelAnimation: vi.fn() }));
vi.mock('../session/ResidentHomeList', () => ({ useSessionSidebarWidthPreference: () => ({ width: null }), useSessionPaneLayout: () => ({
  persistent: state.persistent, sidebarWidth: state.persistent ? 320 : 0, detail: { x: state.persistent ? 320 : 0, y: 0, width: state.persistent ? 680 : 1000, height: 800 },
}) }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindowDimensions: () => ({ width: 1000, height: 800, fontScale: 1 }),
  useAdaptiveWindow: () => ({ barEdge: 'left', width: 1000, height: 800, insets: { top: 0, left: 0, right: 0, bottom: 0 }, regions: [], regularWidth: true, reservedRegionsSupported: false }),
  PaneViewportProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: { surface: 'white' } }) }));
vi.mock('react-i18next', () => {
  const translation = { t: (key: string) => key, i18n: { language: 'en' } };
  return { useTranslation: () => translation };
});
vi.mock('@/i18n', () => {
  const i18n = { t: (key: string) => key, language: 'en' };
  return { default: i18n, i18n };
});
vi.mock('../session/SessionListDrawer', () => ({ SessionListDrawer: (props: ComponentProps<typeof SessionListDrawer>) => {
  state.sidebar = props;
  return <textarea aria-label="Sidebar search" />;
} }));

describe('side chat task lifecycle', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const render = (enabled = true, sessionId = 'child', deviceId = 'host') => act(() => root.render(
    <SideChatTaskBoundary key={JSON.stringify([deviceId, sessionId])} deviceId={deviceId} sessionId={sessionId} enabled={enabled}>
      <textarea aria-label="Message" />
    </SideChatTaskBoundary>,
  ));
  const remove = (deviceId = 'host', sessionId = 'child') => act(() => {
    state.listeners.forEach(listener => listener(deviceId, sessionId));
  });
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    state.focused = true;
    state.persistent = true;
    state.back.mockClear();
    state.dismiss.mockClear();
    state.canGoBack = true;
    state.navigationState = undefined;
    state.replace.mockClear();
    state.setParams.mockClear();
    state.dismissKeyboard.mockClear();
    state.source = 'local';
    state.route = { deviceId: 'host', sessionId: 'child' };
    state.replaceParams.mockReset();
    state.outboxRecords = [];
    state.companionHomeTarget = null;
    state.canonicalDeviceMap = {};
    state.sessions = [];
    state.gateCalls = [];
    state.blockGate = false;
    state.resolverCalls = [];
    __resetIncomingShareForTest();
    host = document.createElement('div');
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    __resetIncomingShareForTest();
    expect(state.listeners.size).toBe(0);
    expect(state.outboxListeners.size).toBe(0);
  });

  it('returns once from the task layout only after creation cancellation is confirmed', () => {
    const record: DurableOutboxRecord = {
      version: 1, accountId: getMobileAuthOwner().accountKey, deviceId: 'host', createdAt: 1,
      state: 'confirming', uploads: [], cancelRequested: true,
      item: buildOutboxItem({ clientId: 'cancelled-first-message', sessionId: 'child', text: 'Draft',
        permissionModeAtSend: 'auto', readyAttachments: [], claimedUploads: [] }),
      creation: { deviceName: 'PC', planModeArm: false, restorePermissionMode: null,
        draft: { agentKind: 'codex', workspaceKind: 'dialogue', model: 'model', effort: 'medium',
          permissionMode: 'auto', workingDir: '', providerId: 'openai', fastMode: false, firstMessage: 'Draft' } },
    };
    state.outboxRecords = [record];
    act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="Message" />}</SessionTaskLayout>));
    expect(state.outboxListeners.size).toBe(1);
    expect(state.back).not.toHaveBeenCalled();
    act(() => {
      state.outboxRecords = [{ ...record, cleanupOutcome: 'cancelled' }];
      state.outboxListeners.forEach(listener => listener());
    });
    expect(state.back).toHaveBeenCalledTimes(1);
    act(() => state.outboxListeners.forEach(listener => listener()));
    expect(state.back).toHaveBeenCalledTimes(1);
  });

  it.each([['local', true], ['bot', true], ['plugin-page', false]])('lets the sidebar wait for the conversation of a %s task: %s', (source, waits) => {
    state.source = source;
    act(() => root.render(<SessionTaskLayout>{() => null}</SessionTaskLayout>));
    expect(state.sidebar!.yieldsToBody).toBe(waits);
    act(() => root.render(<NewSessionLayout creatingRef={{ current: false }}>{null}</NewSessionLayout>));
    expect(state.sidebar!.yieldsToBody).toBeUndefined();
  });

  it('blocks new-task sidebar navigation until a pending creation returns to editing', () => {
    const creatingRef = { current: false };
    act(() => root.render(<NewSessionLayout creatingRef={creatingRef}><textarea aria-label="New task" /></NewSessionLayout>));
    const navigate = state.sidebar!.runNavigation;
    let route = 'new';
    navigate(() => { route = 'existing'; });
    expect(route).toBe('existing');
    route = 'new';
    creatingRef.current = true;
    navigate(() => { route = 'existing'; });
    expect(route).toBe('new');
    creatingRef.current = false;
    navigate(() => { route = 'existing'; });
    expect(route).toBe('existing');
  });

  it('unmounts only its own deleted task and returns immediately once', () => {
    render();
    remove('other-host');
    remove('host', 'other-child');
    expect(host.querySelector('textarea')).not.toBeNull();
    remove();
    expect(host.querySelector('textarea')).toBeNull();
    expect(state.dismissKeyboard).toHaveBeenCalled();
    expect(state.back).toHaveBeenCalledTimes(1);
    render(false);
    remove();
    expect(host.querySelector('textarea')).toBeNull();
    expect(state.back).toHaveBeenCalledTimes(1);
  });

  it('does not pop a different screen when the removed route is unfocused', () => {
    render();
    state.focused = false;
    render();
    remove();
    expect(host.querySelector('textarea')).toBeNull();
    expect(state.back).not.toHaveBeenCalled();
    state.focused = true;
    render();
    expect(state.back).toHaveBeenCalledTimes(1);
  });

  it('leaves ordinary task removal handling unchanged', () => {
    render(false);
    remove();
    expect(host.querySelector('textarea')).not.toBeNull();
    expect(state.back).not.toHaveBeenCalled();
  });

  it('returns to Home when the removed task has no navigation history', () => {
    state.canGoBack = false;
    render();
    remove();
    expect(state.back).not.toHaveBeenCalled();
    expect(state.replace).toHaveBeenCalledExactlyOnceWith('/');
  });

  it.each([false, true])('returns to the parent exactly once after a local close with persistent sidebar=%s', (persistent) => {
    state.persistent = persistent;
    state.source = 'side-chat';
    const returnToParent = vi.fn();
    let prepareRemoval!: Parameters<React.ComponentProps<typeof SessionTaskLayout>['children']>[0]['prepareSessionRemovalAdvance'];
    act(() => root.render(<SessionTaskLayout>{({ prepareSessionRemovalAdvance }) => {
      prepareRemoval = prepareSessionRemovalAdvance;
      return <textarea aria-label="Message" />;
    }}</SessionTaskLayout>));
    const close = prepareRemoval({ sessionId: 'child', deviceId: 'host', source: 'side-chat' }, { returnToParent });
    expect(close).not.toBeNull();
    remove();
    expect(close?.commit()).toBe(true);
    expect(close?.commit()).toBe(false);
    expect(returnToParent).toHaveBeenCalledOnce();
    expect(state.back).not.toHaveBeenCalled();
  });

  it('keeps sidebar measurement/search nodes while replacing tasks and computers', () => {
    const renderRoute = (sessionId: string, deviceId = 'host') => {
      state.route = { deviceId, sessionId };
      act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="Message" />}</SessionTaskLayout>));
    };
    renderRoute('child');
    const sidebar = host.querySelector('[aria-label="Sidebar search"]')!;
    let editor = host.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!;
    for (const [sessionId, deviceId] of [['next', 'host'], ['next', 'other-host'], ['child', 'host']] as const) {
      editor.value = 'old task search';
      renderRoute(sessionId, deviceId);
      expect(host.querySelector('[aria-label="Sidebar search"]')).toBe(sidebar);
      expect(host.querySelector('[aria-label="Message"]')).not.toBe(editor);
      editor = host.querySelector<HTMLTextAreaElement>('[aria-label="Message"]')!;
      expect(editor.value).toBe('');
    }
    expect(state.back).not.toHaveBeenCalled();
  });

  it('isolates busy/error completions when an old task settles after a new operation starts', async () => {
    const pending: { reject(error: Error): void }[] = [];
    function TaskContent() {
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      return <button disabled={busy} onClick={() => {
        setBusy(true);
        void new Promise<void>((_resolve, reject) => pending.push({ reject }))
          .catch(reason => setError(reason.message)).finally(() => setBusy(false));
      }}>{error || (busy ? 'pending' : 'ready')}</button>;
    }
    const renderLayout = () => act(() => root.render(
      <SessionTaskLayout>{() => <TaskContent />}</SessionTaskLayout>,
    ));
    renderLayout();
    act(() => host.querySelector('button')!.click());
    state.route = { deviceId: 'other-host', sessionId: 'child' };
    renderLayout();
    expect(host.querySelector('button')!.disabled).toBe(false);
    act(() => host.querySelector('button')!.click());
    await act(async () => pending[0]!.reject(new Error('old task failed')));
    expect(host.querySelector('button')!.disabled).toBe(true);
    expect(host.textContent).toBe('pending');
    await act(async () => pending[1]!.reject(new Error('current task failed')));
    expect(host.querySelector('button')!.disabled).toBe(false);
    expect(host.textContent).toBe('current task failed');
  });

  it.each([undefined, 'sidebar'])('normalizes old history links before mounting without losing entry=%s', (taskListEntry) => {
    state.route = { deviceId: 'host', sessionId: 'old', resourceHistorySessionId: 'old', resourceId: 'bot', resourceKind: 'bot', focusClientId: 'message' };
    if (taskListEntry) state.route.taskListEntry = taskListEntry;
    act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="Legacy history" />}</SessionTaskLayout>));
    expect(host.querySelector('textarea')).toBeNull();
    expect(state.replaceParams).toHaveBeenCalledWith({ deviceId: 'host', deviceName: '', sessionId: 'old', focusClientId: 'message', ...(taskListEntry ? { taskListEntry } : {}) });
  });

  it.each([false, true])('handles the current task selected from search=%s', (search) => {
    state.route = { deviceId: 'host', sessionId: 'child', resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'bot' };
    act(() => root.render(<SessionTaskLayout>{() => <textarea />}</SessionTaskLayout>));
    const target = {
      session: { id: 'child', canonicalDeviceId: 'host' },
      ...(search ? { searchLocallyCached: false } : {}),
    } as unknown as RemoteSessionListItem;
    act(() => state.sidebar!.onSelectSession!(target));
    if (search) expect(state.replaceParams).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'host', deviceName: 'Unnamed computer', sessionId: 'child', sessionEntry: 'taskList',
    });
    else expect(state.replaceParams).not.toHaveBeenCalled();
  });

  it('keeps the push lock on first mount and releases it after an in-place switch commits', () => {
    forwardNavigationLock.reset();
    expect(forwardNavigationLock.shouldAllow('first')).toBe(true);
    const renderLayout = () => act(() => root.render(<SessionTaskLayout>{() => <textarea />}</SessionTaskLayout>));
    renderLayout();
    expect(forwardNavigationLock.shouldAllow('duplicate')).toBe(false);
    state.route = { deviceId: 'host', sessionId: 'next' };
    renderLayout();
    expect(forwardNavigationLock.shouldAllow('next-intent')).toBe(true);
    forwardNavigationLock.reset();
  });

  it('reuses the conversation route for companion selection while retaining validation and settings', () => {
    const order: string[] = [];
    let dispatch: React.ContextType<typeof SessionDrawerNavigationContext>;
    function Probe() { dispatch = React.useContext(SessionDrawerNavigationContext); return <textarea />; }
    state.replaceParams.mockImplementation(() => order.push('navigate'));
    act(() => root.render(<SessionTaskLayout>{chrome => {
      chrome.beforeSessionSwitchRef.current = () => order.push('discard');
      return <Probe />;
    }}</SessionTaskLayout>));
    const sidebar = host.querySelector('[aria-label="Sidebar search"]');
    const params = { sessionId: 'companion-chat', deviceId: 'other-host', deviceName: 'Mac',
      resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'bot', companionSettings: 'capabilities' };
    act(() => expect(dispatch!({ pathname: '/sessions/[sessionId]', params })).toBe(true));
    expect(order).toEqual(['discard', 'navigate']);
    expect(state.replaceParams).toHaveBeenCalledExactlyOnceWith({ ...params, resourceHistorySessionId: undefined, sessionEntry: 'taskList' });
    state.route = params;
    act(() => root.render(<SessionTaskLayout>{() => <Probe />}</SessionTaskLayout>));
    expect(host.querySelector('[aria-label="Sidebar search"]')).toBe(sidebar);
    const { companionSettings: _settings, ...current } = params;
    expect(dispatch!({ pathname: '/sessions/[sessionId]', params: current })).toBe(true);
    expect(state.replaceParams).toHaveBeenCalledTimes(1);
    expect(dispatch!('/settings')).toBe(false);
    expect(dispatch!({ pathname: '/sessions/[sessionId]', params: { ...params, draft: 'new draft' } })).toBe(false);
    expect(state.replaceParams).toHaveBeenCalledTimes(1);
    expect(state.back).not.toHaveBeenCalled();
  });

  it('discards the outgoing attachment scope before sidebar navigation and preserves search focus', () => {
    const order: string[] = [];
    state.replaceParams.mockImplementation(() => order.push('navigate'));
    act(() => root.render(<SessionTaskLayout>{chrome => {
      chrome.beforeSessionSwitchRef.current = () => order.push('discard');
      return <textarea />;
    }}</SessionTaskLayout>));
    const target = {
      session: { id: 'next', canonicalDeviceId: 'canonical-host', deviceLinkDeviceId: 'old-host', deviceLinkDeviceName: 'Mac' },
      searchFocusClientId: 'message-42',
    } as unknown as RemoteSessionListItem;
    act(() => state.sidebar!.onSelectSession!(target));
    expect(order).toEqual(['discard', 'navigate']);
    expect(state.replaceParams).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'canonical-host', deviceName: 'Mac', sessionId: 'next', focusClientId: 'message-42', sessionEntry: 'taskList',
    });
    expect(sessionSwipeReturnsToSource({ routes: [
      { key: 'source', name: 'sessions/[sessionId]' },
      { key: 'selected', name: 'sessions/[sessionId]', params: state.replaceParams.mock.calls[0][0] },
    ] }, 'selected')).toBe(false);
  });

  it('defers persistent sidebar switches and sidebar routes until send handoff finishes', () => {
    const order: string[] = [];
    let pendingLeave: (() => void) | null = null;
    let handoffActive = true;
    let dispatch: React.ContextType<typeof SessionDrawerNavigationContext>;
    function Probe() { dispatch = React.useContext(SessionDrawerNavigationContext); return <textarea />; }
    state.replaceParams.mockImplementation(() => order.push('navigate'));
    act(() => root.render(<SessionTaskLayout>{chrome => {
      chrome.beforeSessionSwitchRef.current = () => order.push('discard');
      chrome.deferSendNavigationRef.current = (leave) => {
        if (!handoffActive) return false;
        pendingLeave ??= leave;
        return true;
      };
      return <Probe />;
    }}</SessionTaskLayout>));

    const target = {
      session: { id: 'next', canonicalDeviceId: 'canonical-host', deviceLinkDeviceId: 'old-host', deviceLinkDeviceName: 'Mac' },
    } as unknown as RemoteSessionListItem;
    act(() => state.sidebar!.onSelectSession!(target));
    expect(order).toEqual([]);
    expect(state.replaceParams).not.toHaveBeenCalled();

    act(() => {
      const release = pendingLeave;
      pendingLeave = null;
      release?.();
    });
    expect(order).toEqual(['discard', 'navigate']);
    expect(state.replaceParams).toHaveBeenCalledTimes(1);

    order.length = 0;
    const companionParams = {
      sessionId: 'companion-chat', deviceId: 'other-host', deviceName: 'Mac',
      resourceCollectionId: 'teammates', resourceKind: 'bot', resourceId: 'bot',
    };
    act(() => expect(dispatch!({ pathname: '/sessions/[sessionId]', params: companionParams })).toBe(true));
    expect(order).toEqual([]);
    act(() => {
      const release = pendingLeave;
      pendingLeave = null;
      release?.();
    });
    expect(order).toEqual(['discard', 'navigate']);
    expect(state.replaceParams).toHaveBeenCalledTimes(2);

    const routeAction = vi.fn();
    act(() => state.sidebar!.runNavigation!(routeAction));
    expect(routeAction).not.toHaveBeenCalled();
    act(() => {
      const release = pendingLeave;
      pendingLeave = null;
      release?.();
    });
    expect(routeAction).toHaveBeenCalledTimes(1);

    handoffActive = false;
    const immediateAction = vi.fn();
    act(() => state.sidebar!.runNavigation!(immediateAction));
    expect(immediateAction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['next', 'host'],
    ['child', 'other-host'],
  ])('does not carry a hidden deletion into %s on %s', (sessionId, deviceId) => {
    state.focused = false;
    render();
    remove();
    expect(host.querySelector('textarea')).toBeNull();
    state.focused = true;
    render(true, sessionId, deviceId);
    expect(host.querySelector('textarea')).not.toBeNull();
    expect(state.back).not.toHaveBeenCalled();
    remove(deviceId, sessionId);
    expect(host.querySelector('textarea')).toBeNull();
    expect(state.back).toHaveBeenCalledTimes(1);
  });

  it('returns once per removed task while ignoring a retired subscription callback', () => {
    render();
    const lateRemoval = [...state.listeners][0]!;
    remove();
    expect(state.back).toHaveBeenCalledTimes(1);
    render(true, 'next');
    const editor = host.querySelector('textarea');
    expect(editor).not.toBeNull();
    act(() => lateRemoval('host', 'child'));
    expect(host.querySelector('textarea')).toBe(editor);
    remove('host', 'next');
    remove('host', 'next');
    expect(state.back).toHaveBeenCalledTimes(2);
    expect(host.querySelector('textarea')).toBeNull();
  });

  it('advances in place to the next task in dual-pane mode and guards non-current / single-column transitions', () => {
    const order: string[] = [];
    state.replaceParams.mockImplementation(() => order.push('navigate'));
    let chromeRef!: Parameters<ComponentProps<typeof SessionTaskLayout>['children']>[0];
    const renderLayout = () => act(() => root.render(
      <SessionTaskLayout>{(chrome) => {
        chromeRef = chrome;
        chrome.beforeSessionSwitchRef.current = () => order.push('discard');
        return <textarea aria-label="Task body" />;
      }}</SessionTaskLayout>,
    ));
    const item = (id: string, deviceId = 'host') => ({
      session: { id, status: 'active', canonicalDeviceId: deviceId, deviceLinkDeviceId: deviceId, deviceLinkDeviceName: 'Mac' },
      title: id,
    }) as unknown as RemoteSessionListItem;

    state.route = { deviceId: 'host', sessionId: 'b' };
    renderLayout();

    const bridge = state.sidebar!.sessionRemovalBridgeRef!.current;
    let visible = [item('a'), item('b'), item('c')];
    let inboxPending = [item('a'), item('b'), item('c')];
    const prepareNextSelection = vi.fn((next: RemoteSessionListItem) => next);
    bridge.readSnapshot = () => ({ inboxPendingItems: inboxPending, visibleItems: visible });
    bridge.prepareNextSelection = prepareNextSelection;

    const otherAdvance = bridge.prepareAdvance!({ sessionId: 'a', deviceId: 'host' });
    expect(otherAdvance).toBeNull();
    expect(state.replaceParams).not.toHaveBeenCalled();

    const advance = chromeRef.prepareSessionRemovalAdvance({ sessionId: 'b', deviceId: 'host' });
    visible = [item('a'), item('c')];
    inboxPending = [item('a'), item('c')];
    expect(advance?.commit()).toBe(true);
    expect(advance?.commit()).toBe(false);
    expect(order).toEqual(['discard', 'navigate']);
    expect(prepareNextSelection).toHaveBeenCalledWith(expect.objectContaining({ title: 'c' }));
    expect(state.replaceParams).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'host', deviceName: 'Mac', sessionId: 'c', sessionEntry: 'taskList',
    });
    expect(state.back).not.toHaveBeenCalled();

    state.replaceParams.mockClear();
    state.route = { deviceId: 'host', sessionId: 'c' };
    renderLayout();
    const staleAdvance = bridge.prepareAdvance!({ sessionId: 'c', deviceId: 'host' }, { preferInboxPending: true });
    state.route = { deviceId: 'host', sessionId: 'a' };
    renderLayout();
    expect(staleAdvance?.commit()).toBe(false);
    expect(state.replaceParams).not.toHaveBeenCalled();

    const rotatingAdvance = chromeRef.prepareSessionRemovalAdvance({ sessionId: 'a', deviceId: 'host' });
    state.persistent = false;
    renderLayout();
    expect(rotatingAdvance?.commit()).toBe(false);
    expect(chromeRef.prepareSessionRemovalAdvance({ sessionId: 'a', deviceId: 'host' })).toBeNull();
    expect(state.replaceParams).not.toHaveBeenCalled();

    state.persistent = true;
    renderLayout();
    const project = { key: 'project', title: 'Project', sessions: [item('b'), item('a'), item('revealed')], sessionCount: 3 } as never;
    bridge.readSnapshot = (options) => collectVisibleHomeSessionItems({
      sections: [{ key: 'main', title: null, data: [{ key: 'project', kind: 'project', project }] }],
      projectPreviewLimit: 2,
      ...options,
    });
    expect(chromeRef.prepareSessionRemovalAdvance({ sessionId: 'a', deviceId: 'host' })?.commit()).toBe(true);
    expect(state.replaceParams).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'revealed' }));

    bridge.readSnapshot = () => ({ inboxPendingItems: [], visibleItems: [item('a')] });
    const onNoNext = vi.fn();
    const lastAdvance = chromeRef.prepareSessionRemovalAdvance({ sessionId: 'a', deviceId: 'host' }, { onNoNext });
    lastAdvance?.commit();
    lastAdvance?.commit();
    expect(onNoNext).toHaveBeenCalledOnce();
  });

  it('advances only for local side-chat removals and preserves external dismissal after focus returns', () => {
    let chromeRef!: Parameters<ComponentProps<typeof SessionTaskLayout>['children']>[0];
    const renderLayout = () => act(() => root.render(
      <SessionTaskLayout>{(chrome) => {
        chromeRef = chrome;
        return <textarea aria-label="Side chat body" />;
      }}</SessionTaskLayout>,
    ));
    const item = (id: string, deviceId = 'host') => ({
      session: { id, status: 'active', canonicalDeviceId: deviceId, deviceLinkDeviceId: deviceId, deviceLinkDeviceName: 'Mac' },
      title: id,
    }) as unknown as RemoteSessionListItem;

    state.source = 'side-chat';
    state.route = { deviceId: 'host', sessionId: 'child' };
    renderLayout();

    const bridge = state.sidebar!.sessionRemovalBridgeRef!.current;
    bridge.readSnapshot = () => ({ inboxPendingItems: [], visibleItems: [item('next-task'), item('second-task')] });

    const onNoNext = vi.fn();
    const handle = chromeRef.prepareSessionRemovalAdvance({
      sessionId: 'child', deviceId: 'host', source: 'side-chat',
    }, { onNoNext });
    expect(handle).not.toBeNull();
    remove('host', 'child');
    remove('host', 'child');
    expect(host.querySelector('[aria-label="Side chat body"]')).not.toBeNull();
    expect(state.back).not.toHaveBeenCalled();
    expect(state.replace).not.toHaveBeenCalled();
    expect(state.replaceParams).not.toHaveBeenCalled();

    expect(handle!.commit()).toBe(true);
    expect(state.replaceParams).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'host', deviceName: 'Mac', sessionId: 'next-task', sessionEntry: 'taskList',
    });
    expect(state.back).not.toHaveBeenCalled();
    expect(onNoNext).not.toHaveBeenCalled();

    state.replaceParams.mockClear();
    const first = chromeRef.prepareSessionRemovalAdvance({ sessionId: 'child', deviceId: 'host', source: 'side-chat' });
    const second = chromeRef.prepareSessionRemovalAdvance({ sessionId: 'child', deviceId: 'host', source: 'side-chat' });
    first!.cancel();
    remove('host', 'child');
    expect(host.querySelector('[aria-label="Side chat body"]')).not.toBeNull();
    expect(state.back).not.toHaveBeenCalled();
    expect(state.replaceParams).not.toHaveBeenCalled();

    second!.cancel();
    expect(host.querySelector('[aria-label="Side chat body"]')).not.toBeNull();
    expect(state.back).not.toHaveBeenCalled();
    expect(state.replaceParams).not.toHaveBeenCalled();

    state.focused = false;
    renderLayout();
    remove('host', 'child');
    expect(host.querySelector('[aria-label="Side chat body"]')).toBeNull();
    expect(state.back).not.toHaveBeenCalled();

    state.focused = true;
    renderLayout();
    remove('host', 'child');
    expect(state.dismissKeyboard).toHaveBeenCalledTimes(1);
    expect(state.back).toHaveBeenCalledTimes(1);
    expect(state.replaceParams).not.toHaveBeenCalled();
  });

  it.each([true, false])('only dismisses the last sidebar task if still focused after send handoff (%s)', (focused) => {
    state.source = 'side-chat';
    const pendingLeaves: (() => void)[] = [];
    const renderLayout = () => act(() => root.render(
      <SessionTaskLayout>{chrome => {
        chrome.deferSendNavigationRef.current = (leave) => {
          pendingLeaves.push(leave);
          return true;
        };
        return <textarea aria-label="Side chat body" />;
      }}</SessionTaskLayout>,
    ));
    renderLayout();
    const bridge = state.sidebar!.sessionRemovalBridgeRef!.current;
    bridge.readSnapshot = () => ({ inboxPendingItems: [], visibleItems: [] });
    const target = { sessionId: 'child', deviceId: 'host', source: 'side-chat' };

    const cancelled = bridge.prepareAdvance!(target)!;
    remove();
    cancelled.cancel();
    expect(pendingLeaves).toHaveLength(0);
    expect(host.querySelector('textarea')).not.toBeNull();

    const committed = bridge.prepareAdvance!(target)!;
    remove();
    expect(state.back).not.toHaveBeenCalled();
    committed.commit();
    committed.commit();
    expect(state.back).not.toHaveBeenCalled();
    expect(pendingLeaves).toHaveLength(1);

    state.focused = focused;
    renderLayout();
    act(() => pendingLeaves[0]!());
    expect(state.back).toHaveBeenCalledTimes(focused ? 1 : 0);
    expect(state.dismissKeyboard).toHaveBeenCalledTimes(focused ? 1 : 0);
    expect(state.replaceParams).not.toHaveBeenCalled();
  });

  it('resets SideChatTaskBoundary removed state when switching tasks in place without remounting', () => {
    const renderWithoutKey = (sessionId: string, deviceId = 'host', enabled = true) => act(() => root.render(
      <SideChatTaskBoundary deviceId={deviceId} sessionId={sessionId} enabled={enabled}>
        <textarea aria-label={`Body ${sessionId}`} />
      </SideChatTaskBoundary>,
    ));

    renderWithoutKey('child');
    expect(host.querySelector('[aria-label="Body child"]')).not.toBeNull();
    remove('host', 'child');
    expect(host.querySelector('textarea')).toBeNull();
    expect(state.back).toHaveBeenCalledTimes(1);

    renderWithoutKey('next');
    expect(host.querySelector('[aria-label="Body next"]')).not.toBeNull();
    expect(state.back).toHaveBeenCalledTimes(1);

    renderWithoutKey('child');
    expect(host.querySelector('[aria-label="Body child"]')).not.toBeNull();
    remove('host', 'child');
    expect(host.querySelector('textarea')).toBeNull();
    expect(state.back).toHaveBeenCalledTimes(2);
  });

  it.each<{ name: string; extra: Record<string, string> }>([
    { name: 'both thread root params', extra: { resourceThreadRootSessionId: 'old-main', resourceThreadRootClientId: 'root-1' } },
    { name: 'only resourceThreadRootSessionId', extra: { resourceThreadRootSessionId: 'old-main' } },
    { name: 'only resourceThreadRootClientId', extra: { resourceThreadRootClientId: 'root-1' } },
  ])('keeps companion threads on their creating computer in SessionTaskLayout when $name is present', ({ extra }) => {
    state.source = 'bot';
    state.companionHomeTarget = { deviceId: 'new-mini', deviceName: 'New Mini', botId: 'bot-1', sessionId: 'new-main' };
    state.route = {
      deviceId: 'old-mac',
      sessionId: 'topic-1',
      resourceCollectionId: 'teammates',
      resourceKind: 'bot',
      resourceId: 'bot-1',
      ...extra,
    };
    act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="Thread" />}</SessionTaskLayout>));
    expect(state.gateCalls).toEqual([{ deviceId: 'old-mac', sessionId: 'topic-1' }]);
    expect(state.resolverCalls).toEqual([]);
    expect(state.setParams).not.toHaveBeenCalled();
  });

  it('fills in the discovered device once without replacing the task or its message anchor', () => {
    state.route = { sessionId: 'linked', focusClientId: 'message' };
    const renderLayout = () => act(() => root.render(
      <SessionTaskLayout>{chrome => <span>{chrome.resolvedDeviceId}</span>}</SessionTaskLayout>,
    ));
    renderLayout();
    expect(state.setParams).not.toHaveBeenCalled();
    state.sessions = [{ id: 'linked', deviceLinkDeviceId: 'mac', deviceLinkDeviceName: 'Work Mac' }];
    renderLayout();
    expect(host.textContent).toContain('mac');
    expect(state.setParams).toHaveBeenCalledExactlyOnceWith({ deviceId: 'mac', deviceName: 'Work Mac' });
    Object.assign(state.route, state.setParams.mock.calls[0][0]);
    renderLayout();
    expect(state.setParams).toHaveBeenCalledOnce();
    expect(state.replaceParams).not.toHaveBeenCalled();
  });

  it.each([
    { timestamp: 100, priorRoster: false, share: false },
    { timestamp: 300, priorRoster: false, share: false },
    { timestamp: 300, priorRoster: true, share: false },
    { timestamp: 300, priorRoster: true, share: true },
  ])('keeps the responding host with cache $timestamp, previous roster $priorRoster and share $share', async ({ timestamp, priorRoster, share }) => {
    const { remoteSessionStore: store } = await vi.importActual<typeof import('../session/remoteSessionStore')>('../session/remoteSessionStore');
    const { remoteSessionStore: layoutStore } = await import('../session/remoteSessionStore');
    const owner = 'share-owner:1';
    const row = (deviceId: string, at: number) => ({
      key: deviceId, host: { deviceId, deviceName: deviceId }, item: {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' }, revision: '1',
        display: { title: 'Writer', timestamp: at },
        links: [{ rel: 'conversation', target: { kind: 'session' as const, sessionId: 'same' } }],
      },
    });
    const old = row('old-mac', timestamp);
    const live = row('new-mini', 200);
    setMobileAuthOwner('share-owner');
    store.setDeviceDirectory([old, live].map(({ host }) => ({ deviceId: host.deviceId, name: host.deviceName, online: true })), true);
    readRemoteCollectionCache(owner, 'teammates');
    writeRemoteCollectionCache(owner, 'teammates', [old]);
    state.link.invoke.mockReset().mockImplementation(async (id, channel) => {
      if (channel === REMOTE_RESOURCE_LIST_CHANNEL) {
        if (id === 'old-mac') {
          if (previousList) return { items: [old.item] };
          throw new Error('list unavailable');
        }
        return { items: [live.item] };
      }
      if (channel === 'maker:input:enqueue') return EMPTY_INPUT_PROJECTION;
      return { ...live.item, actions: [], blocks: [] };
    });
    let previousList = priorRoster;
    let list!: ReturnType<typeof useRemoteResourceList>;
    function Roster() {
      list = useRemoteResourceList('teammates', previousList ? [old.host] : [old.host, live.host]);
      return null;
    }
    function ShareFallback({ enabled }: { enabled: boolean }) {
      useRemoteResourceList('teammates', enabled ? [old.host] : [], enabled);
      return null;
    }
    const lookup = vi.mocked(layoutStore.getCompanionHomeTarget);
    lookup.mockImplementation(store.getCompanionHomeTarget.bind(store));
    let maker!: ReturnType<typeof createMobileMakerTransport>;
    function Conversation({ deviceId }: { deviceId: string }) {
      maker = createMobileMakerTransport({ deviceId, invoke: state.link.invoke });
      const resource = useRemoteResourceSession(deviceId, deviceId, 'same', false, true);
      return resource.canCompose ? <span>{deviceId}</span> : null;
    }
    try {
      if (previousList) {
        await act(async () => root.render(<Roster key="device" />));
        expect(list.isOnline(old.host)).toBe(true);
        previousList = false;
      }
      await act(async () => root.render(<Roster key="home" />));
      expect(list.items).toHaveLength(2);
      expect(list.isOnline(old.host)).toBe(false);
      const [chosen] = dedupeMigratedTeammateRows(list.items, list.isOnline);
      const route = teammateResourceRoute(chosen, 'en');
      expect(route.params.deviceId).toBe('new-mini');
      const cached = readRemoteCollectionCache(owner, 'teammates');
      writeRemoteCollectionCache(owner, 'teammates', [chosen, ...cached.filter(row => row.key !== chosen.key)], list.replyEpochs);
      if (share) {
        const requests = state.link.invoke.mock.calls.length;
        await act(async () => root.render(<ShareFallback enabled={false} />));
        expect(state.link.invoke).toHaveBeenCalledTimes(requests);
        expect(peekRemoteCollectionReplies(owner, 'teammates')?.get(chosen)).toBe(4);
        state.link.invoke.mockImplementationOnce(() => new Promise(() => {}));
        await act(async () => root.render(<ShareFallback enabled />));
        expect(state.link.invoke).toHaveBeenCalledTimes(requests + 1);
        expect(peekRemoteCollectionReplies(owner, 'teammates')?.get(chosen)).toBe(4);
      }
      state.route = route.params as Record<string, string>;
      state.source = 'bot';
      await act(async () => root.render(
        <SessionTaskLayout>{chrome => <Conversation deviceId={chrome.resolvedDeviceId} />}</SessionTaskLayout>,
      ));
      expect(state.gateCalls.map(call => call.deviceId)).toEqual(['new-mini']);
      expect(state.link.invoke.mock.calls.filter(([, channel]) => channel === REMOTE_RESOURCE_GET_CHANNEL).map(([id]) => id)).toEqual(['new-mini']);
      expect(host.textContent).toContain('new-mini');
      const session = teammateSessionPreview(chosen, 'share-owner', 'en')!;
      await maker.input.enqueue(session.id, buildQueuedTextMessage(session, 'hello', new Date(0), 'message-1'));
      expect(state.link.invoke.mock.calls.filter(([, channel]) => channel === 'maker:input:enqueue').map(([id]) => id)).toEqual(['new-mini']);
    } finally {
      act(() => root.render(null));
      lookup.mockReset();
      store.clear();
      setMobileAuthOwner(null);
      readRemoteCollectionCache('', 'teammates');
    }
  });

  it('passes both the new home device and new canonical session id to the gate before querying when both are cached', () => {
    state.source = 'bot';
    state.companionHomeTarget = { deviceId: 'new-mini', deviceName: 'New Mini', botId: 'bot-1', sessionId: 'new-main' };
    state.route = { deviceId: 'old-mac', sessionId: 'old-main' };
    let receivedResolvedSessionId: string | undefined;
    act(() => root.render(
      <SessionTaskLayout>{(chrome) => {
        receivedResolvedSessionId = chrome.resolvedSessionId;
        return <textarea aria-label="Companion" />;
      }}</SessionTaskLayout>,
    ));
    expect(state.gateCalls).toEqual([{ deviceId: 'new-mini', sessionId: 'new-main' }]);
    expect(state.resolverCalls).toEqual([]);
    expect(receivedResolvedSessionId).toBe('new-main');
    expect(state.setParams).toHaveBeenCalledWith({
      deviceId: 'new-mini',
      deviceName: 'New Mini',
      sessionId: 'new-main',
      resourceCollectionId: 'teammates',
      resourceKind: 'bot',
      resourceId: 'bot-1',
    });
  });

  it('resolves the canonical session id from the companion resource before mounting the gate when cache only has the new home device', () => {
    state.source = 'bot';
    state.companionHomeTarget = { deviceId: 'new-mini', deviceName: 'New Mini', botId: 'bot-1' };
    state.route = { deviceId: 'old-mac', sessionId: 'old-main', resourceKind: 'bot', resourceId: 'bot-1' };
    let receivedResolvedSessionId: string | undefined;
    act(() => root.render(
      <SessionTaskLayout>{(chrome) => {
        receivedResolvedSessionId = chrome.resolvedSessionId;
        return <textarea aria-label="Companion" />;
      }}</SessionTaskLayout>,
    ));
    expect(state.gateCalls).toEqual([]);
    expect(state.resolverCalls).toHaveLength(1);
    expect(state.resolverCalls[0]).toMatchObject({
      deviceId: 'new-mini',
      deviceName: 'New Mini',
      botId: 'bot-1',
    });
    expect(state.setParams).not.toHaveBeenCalled();

    act(() => state.resolverCalls[0]!.onResolved('new-main'));
    expect(state.gateCalls).toEqual([{ deviceId: 'new-mini', sessionId: 'new-main' }]);
    expect(receivedResolvedSessionId).toBe('new-main');
    expect(state.setParams).toHaveBeenCalledWith({
      deviceId: 'new-mini',
      deviceName: 'New Mini',
      sessionId: 'new-main',
      resourceCollectionId: 'teammates',
      resourceKind: 'bot',
      resourceId: 'bot-1',
    });
  });

  it.each([
    { sessionEntry: 'drillDown', backCalls: 1, dismissCalls: [] },
    { sessionEntry: 'taskList', backCalls: 0, dismissCalls: [[2]] },
  ])('honors $sessionEntry return while locating a moved companion', ({ sessionEntry, backCalls, dismissCalls }) => {
    state.source = 'bot';
    state.companionHomeTarget = { deviceId: 'new-mini', botId: 'bot-1' };
    state.route = { deviceId: 'old-mac', sessionId: 'old-main', sessionEntry };
    state.navigationState = {
      index: 2,
      routes: [{ name: 'index' }, { name: 'sessions/[sessionId]' }, { name: 'sessions/[sessionId]' }],
    };
    act(() => root.render(<SessionTaskLayout>{() => null}</SessionTaskLayout>));
    expect(state.resolverCalls).toHaveLength(1);
    expect(state.resolverCalls[0]!.sessionEntry).toBe(sessionEntry);

    act(() => state.resolverCalls[0]!.onBack());

    expect(state.back).toHaveBeenCalledTimes(backCalls);
    expect(state.dismiss.mock.calls).toEqual(dismissCalls);
  });

  it('does not revert a live canonical redirect back to a stale cached session id on the same home device', () => {
    state.source = 'bot';
    state.companionHomeTarget = { deviceId: 'new-mini', deviceName: 'New Mini', botId: 'bot-1', sessionId: 'stale-chat-v1' };
    state.route = {
      deviceId: 'new-mini',
      sessionId: 'live-chat-v2',
      resourceCollectionId: 'teammates',
      resourceKind: 'bot',
      resourceId: 'bot-1',
    };
    let receivedResolvedSessionId: string | undefined;
    act(() => root.render(
      <SessionTaskLayout>{(chrome) => {
        receivedResolvedSessionId = chrome.resolvedSessionId;
        return <textarea aria-label="LiveCompanion" />;
      }}</SessionTaskLayout>,
    ));
    expect(state.gateCalls).toEqual([{ deviceId: 'new-mini', sessionId: 'live-chat-v2' }]);
    expect(state.resolverCalls).toEqual([]);
    expect(receivedResolvedSessionId).toBeUndefined();
    expect(state.setParams).not.toHaveBeenCalled();
  });

  it('keeps a normalized legacy history route pinned to its original device instead of redirecting to the bot home', () => {
    state.source = 'bot';
    state.companionHomeTarget = { deviceId: 'new-mini', deviceName: 'New Mini', botId: 'bot-1', sessionId: 'new-main' };
    state.route = {
      deviceId: 'old-mac',
      sessionId: 'old-main',
      resourceHistorySessionId: 'old-main',
      resourceKind: 'bot',
      resourceId: 'bot-1',
    };
    act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="HistoryTranscript" />}</SessionTaskLayout>));
    expect(state.replaceParams).toHaveBeenCalledWith({
      deviceId: 'old-mac',
      deviceName: '',
      sessionId: 'old-main',
    });
    expect(state.gateCalls).toEqual([]);

    state.route = { deviceId: 'old-mac', sessionId: 'old-main' };
    act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="HistoryTranscript" />}</SessionTaskLayout>));
    expect(state.gateCalls).toEqual([{ deviceId: 'old-mac', sessionId: 'old-main' }]);
    expect(state.resolverCalls).toEqual([]);
    expect(state.setParams).not.toHaveBeenCalled();
  });

  it('skips router.setParams while unfocused and syncs once the screen regains focus', () => {
    state.source = 'bot';
    state.focused = false;
    state.companionHomeTarget = { deviceId: 'new-mini', deviceName: 'New Mini', botId: 'bot-1', sessionId: 'new-main' };
    state.route = { deviceId: 'old-mac', sessionId: 'old-main' };
    act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="BackgroundCompanion" />}</SessionTaskLayout>));
    expect(state.setParams).not.toHaveBeenCalled();

    state.focused = true;
    act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="BackgroundCompanion" />}</SessionTaskLayout>));
    expect(state.setParams).toHaveBeenCalledWith({
      deviceId: 'new-mini',
      deviceName: 'New Mini',
      sessionId: 'new-main',
      resourceCollectionId: 'teammates',
      resourceKind: 'bot',
      resourceId: 'bot-1',
    });
  });

  it('keeps message-targeted links with focusClientId pinned to their source device and session', () => {
    state.source = 'bot';
    state.companionHomeTarget = { deviceId: 'new-mini', deviceName: 'New Mini', botId: 'bot-1', sessionId: 'new-main' };
    state.route = { deviceId: 'old-mac', sessionId: 'old-main', focusClientId: 'msg-anchor-1' };
    act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="FocusedMessage" />}</SessionTaskLayout>));
    expect(state.gateCalls).toEqual([{ deviceId: 'old-mac', sessionId: 'old-main' }]);
    expect(state.resolverCalls).toEqual([]);
    expect(state.setParams).not.toHaveBeenCalled();
  });

  it('keeps requested sessionId when a desktop relink canonicalizes the origin device to the same home', () => {
    state.source = 'bot';
    state.canonicalDeviceMap = { 'retired-mac': 'relinked-mac' };
    state.companionHomeTarget = {
      deviceId: 'relinked-mac',
      deviceName: 'Mac Mini',
      botId: 'bot-1',
      sessionId: 'stale-old-main',
    };
    state.route = { deviceId: 'retired-mac', sessionId: 'live-main', resourceKind: 'bot', resourceId: 'bot-1' };
    let receivedResolvedSessionId: string | undefined;
    act(() => root.render(
      <SessionTaskLayout>
        {({ resolvedSessionId }) => {
          receivedResolvedSessionId = resolvedSessionId;
          return <textarea aria-label="RelinkedDesktop" />;
        }}
      </SessionTaskLayout>,
    ));
    expect(state.gateCalls).toEqual([{ deviceId: 'relinked-mac', sessionId: 'live-main' }]);
    expect(state.resolverCalls).toEqual([]);
    expect(receivedResolvedSessionId).toBeUndefined();
    expect(state.setParams).toHaveBeenCalledWith({
      deviceId: 'relinked-mac',
      deviceName: 'Mac Mini',
      resourceCollectionId: 'teammates',
      resourceKind: 'bot',
      resourceId: 'bot-1',
    });
  });

  function sessionComposer(source: 'bot' | 'desktop' = 'bot', ready: () => boolean = () => true) {
    const draftSource = createComposerDraftSource(textComposerDocument(''));
    const resource = { collectionId: 'teammates', kind: 'bot', id: 'bot-1' };
    const disposed = vi.fn();
    const work = { pending: 0, attached: 0, sending: false, recording: false, picking: false };
    const enqueueUploads = vi.fn(() => { work.pending = 1; });
    state.source = source;
    state.route = { sessionId: 'old', deviceId: 'a' };
    if (source === 'bot') Object.assign(state.route, { resourceKind: 'bot', resourceId: 'bot-1', resourceCollectionId: 'teammates' });
    let refresh!: () => void;
    let settled!: () => void;
    const unmounted = vi.fn();
    let transport = '';
    let preserving = false;
    function Receiver({ chrome }: { chrome: SessionTaskChrome }) {
      const [, update] = React.useReducer(n => n + 1, 0);
      refresh = update;
      const deviceId = chrome.resolvedDeviceId;
      const sessionId = chrome.resolvedSessionId ?? state.route.sessionId;
      transport = deviceId;
      preserving = chrome.preserveLocalDraftOnRebind;
      React.useEffect(() => () => { unmounted(); }, []);
      React.useEffect(() => () => disposed(deviceId, sessionId), [deviceId, sessionId]);
      settled = useIncomingShareComposer({
        destination: incomingShareDestination(deviceId, sessionId, source === 'bot' ? resource : undefined),
        shareRouteHandoff: chrome.shareRouteHandoff,
        sessionTarget: {
          deviceId, sessionId, draftSource, resumeHomeMove: chrome.resumeHomeMove,
          hasAttachmentInput: () => work.picking || work.pending > 0,
          hasPendingAction: () => work.attached > 0 || work.sending || work.recording,
        },
        ready: ready(), attachmentCount: work.attached, getPendingUploadCount: () => work.pending,
        appendText: text => draftSource.setDocument(textComposerDocument(text)),
        onError: vi.fn(), enqueueUploads,
      });
      return null;
    }
    const open = (deviceId: string, sessionId?: string) => {
      if (source === 'bot') state.companionHomeTarget = { deviceId, sessionId, botId: 'bot-1' };
      else state.sessions = [{ id: 'old', source, deviceLinkDeviceId: deviceId, canonicalDeviceId: deviceId }];
      act(() => root.render(<SessionTaskLayout>{chrome => <Receiver chrome={chrome} />}</SessionTaskLayout>));
    };
    return {
      draftSource, resource, disposed, unmounted, work, enqueueUploads, open,
      transport: () => transport, preserving: () => preserving, updateComposer: () => refresh(), settle: () => settled(),
    };
  }

  it.each(['draft', 'upload'])('follows the listed desktop transport with a pending %s without holding a companion home', kind => {
    const { draftSource, work, open, unmounted, transport, preserving } = sessionComposer('desktop');
    open('a');
    if (kind === 'draft') draftSource.setDocument(textComposerDocument('unsent'));
    else work.pending = 1;
    state.canonicalDeviceMap = { a: 'relinked' };
    open('relinked');
    expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'relinked', sessionId: 'old' });
    expect(transport()).toBe('relinked');
    expect(unmounted).not.toHaveBeenCalled();
    expect(preserving()).toBe(true);
    state.canonicalDeviceMap = {};
    open('different');
    expect(transport()).toBe('different');
    expect(unmounted).toHaveBeenCalledOnce();
    expect(preserving()).toBe(false);
    expect(state.setParams).not.toHaveBeenCalled();
    expect(state.resolverCalls).toEqual([]);
  });

  it.each(['draft', 'upload', 'idle'])('rebinds a live %s composer in place across consecutive aliases and route updates', kind => {
    const { draftSource, work, open, unmounted, transport, preserving, settle } = sessionComposer();
    open('a', 'old');
    if (kind === 'draft') draftSource.setDocument(textComposerDocument('not sent'));
    if (kind === 'upload') work.pending = 1;
    for (const [from, to] of [['a', 'b'], ['b', 'c']] as const) {
      state.canonicalDeviceMap = { [from]: to };
      state.setParams.mockClear();
      open(to, 'stale-cache');
      expect(state.gateCalls.at(-1)).toEqual({ deviceId: to, sessionId: 'old' });
      expect(transport()).toBe(to);
      expect(state.setParams).toHaveBeenCalledWith(expect.objectContaining({ deviceId: to }));
      expect(state.setParams.mock.calls.at(-1)![0]).not.toHaveProperty('sessionId');
      state.route = { ...state.route, ...state.setParams.mock.calls.at(-1)![0] };
      open(to, 'stale-cache');
      expect(preserving()).toBe(kind !== 'idle');
      expect(unmounted).not.toHaveBeenCalled();
    }
    expect(state.resolverCalls).toEqual([]);
    state.canonicalDeviceMap = {};
    open('another', 'old');
    expect(transport()).toBe(kind === 'idle' ? 'another' : 'c');
    expect(unmounted).toHaveBeenCalledTimes(kind === 'idle' ? 1 : 0);
    if (kind === 'upload') {
      work.pending = 0;
      act(() => settle());
      expect(transport()).toBe('another');
      expect(preserving()).toBe(false);
      expect(unmounted).toHaveBeenCalledOnce();
    }
  });

  it('uses the live alias of the held computer while a different home waits for the composer', () => {
    const { work, open, unmounted, transport, settle } = sessionComposer();
    open('a', 'old');
    work.picking = true;
    state.canonicalDeviceMap = { a: 'current-a' };
    open('b', 'new');
    expect(transport()).toBe('current-a');
    expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'current-a', sessionId: 'old' });
    expect(unmounted).not.toHaveBeenCalled();
    work.picking = false;
    act(() => settle());
    expect(transport()).toBe('b');
    expect(unmounted).toHaveBeenCalledOnce();
  });

  it.each(['cancel', 'upload'])('keeps the picker owner until %s settles', outcome => {
    const { work, open, disposed, settle, updateComposer } = sessionComposer();
    open('a', 'old');
    work.picking = true;
    open('b');
    expect(state.resolverCalls).toEqual([]);
    open('c', 'final');
    expect(disposed).not.toHaveBeenCalled();
    work.picking = false;
    if (outcome === 'upload') work.pending = 1;
    act(() => settle());
    if (work.pending) {
      expect(disposed).not.toHaveBeenCalled();
      work.pending = 0;
      act(() => updateComposer());
    }
    expect(disposed).toHaveBeenCalledExactlyOnceWith('a', 'old');
    expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'c', sessionId: 'final' });
  });

  it.each(['cancel', 'transcript'])('defers a move before the first voice draft and rechecks after %s', result => {
    vi.useFakeTimers();
    try {
      const { open, disposed, work, draftSource, settle } = sessionComposer();
      open('a', 'old');
      work.recording = true;
      open('b');
      expect(state.resolverCalls).toEqual([]);
      open('c', 'final');
      expect(disposed).not.toHaveBeenCalled();
      if (result === 'transcript') draftSource.setDocument(textComposerDocument('recognized'));
      work.recording = false;
      act(() => settle());
      if (result === 'transcript') {
        expect(disposed).not.toHaveBeenCalled();
        act(() => {
          draftSource.setDocument(textComposerDocument(''));
          vi.advanceTimersToNextFrame();
        });
      }
      expect(disposed).toHaveBeenCalledExactlyOnceWith('a', 'old');
      expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'c', sessionId: 'final' });
    } finally {
      act(() => root.render(null));
      vi.useRealTimers();
    }
  });

  it.each(['typed', 'quote', 'text', 'url', 'mixed'])('waits for the live %s draft before switching home', kind => {
    vi.useFakeTimers();
    setMobileAuthOwner('share-owner');
    try {
      const { draftSource, resource, disposed, work, open, updateComposer } = sessionComposer();
      const ack = vi.fn();
      const shared = kind === 'text' || kind === 'url';
      if (shared) {
        const batch = stageIncomingShareBatch([kind === 'url'
          ? { value: 'https://example.com', contentUri: 'https://example.com', shareType: 'url', contentType: 'website',
              contentMimeType: 'text/uri-list', originalName: 'example.com', contentSize: null }
          : { value: 'shared text', contentUri: null, shareType: 'text', contentType: 'text',
              contentMimeType: 'text/plain', originalName: null, contentSize: null },
        ], ack, 'shared-draft')!;
        expect(selectIncomingShareDestination(batch.id, incomingShareDestination('a', 'old', resource))).toBe(true);
      }
      open('a', 'old');
      if (kind === 'mixed') work.attached = 1;
      if (kind === 'typed' || kind === 'mixed') draftSource.setDocument(textComposerDocument('typing'));
      if (kind === 'quote') draftSource.setDocument({ version: 1, nodes: [{ type: 'quote', quote: { text: 'quoted' } }] });
      if (shared) {
        expect(currentIncomingShareBatch()).toBeNull();
        expect(draftSource.getSnapshot().draft).toBe(kind === 'url' ? 'https://example.com' : 'shared text');
      }
      state.setParams.mockClear();
      open('b', shared ? 'new' : undefined);
      expect(state.resolverCalls).toEqual([]);
      expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'a', sessionId: 'old' });
      open('c', 'final');
      const renders = state.gateCalls.length;
      act(() => {
        draftSource.setDocument(textComposerDocument(''));
        draftSource.setDocument(textComposerDocument('still editing'));
        vi.advanceTimersToNextFrame();
      });
      expect(state.gateCalls).toHaveLength(renders);
      expect(disposed).not.toHaveBeenCalled();
      expect(state.setParams).not.toHaveBeenCalled();
      act(() => {
        draftSource.setDocument(textComposerDocument(''));
        vi.advanceTimersToNextFrame();
      });
      if (kind === 'mixed') {
        expect(disposed).not.toHaveBeenCalled();
        work.attached = 0;
        act(() => updateComposer());
      }
      expect(disposed).toHaveBeenCalledExactlyOnceWith('a', 'old');
      expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'c', sessionId: 'final' });
      expect(ack).toHaveBeenCalledTimes(shared ? 1 : 0);
    } finally {
      act(() => root.render(null));
      setMobileAuthOwner(null);
      vi.useRealTimers();
    }
  });

  it.each(['known', 'lookup', 'switch'])('keeps a consumed upload on its composer until safe to move: %s', outcome => {
    setMobileAuthOwner('share-owner');
    try {
      const { resource, disposed, work, enqueueUploads, open, updateComposer } = sessionComposer();
      const ack = vi.fn();
      const batch = stageIncomingShareBatch([
        { value: 'file:///share/file.pdf', contentUri: 'file:///share/file.pdf', shareType: 'file', contentType: 'file',
          contentMimeType: 'application/pdf', originalName: 'file.pdf', contentSize: 5 },
      ], ack, 'in-flight-file', { hasNativeId: true })!;
      expect(selectIncomingShareDestination(batch.id, incomingShareDestination('a', 'old', resource))).toBe(true);
      open('a', 'old');
      expect(ack).toHaveBeenCalledOnce();
      expect(currentIncomingShareBatch()).toBeNull();
      state.setParams.mockClear();
      state.focused = false;
      open('b', outcome === 'lookup' ? undefined : 'new');
      state.focused = true;
      open('b', outcome === 'lookup' ? undefined : 'new');
      expect(disposed).not.toHaveBeenCalled();
      expect(state.resolverCalls).toEqual([]);
      expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'a', sessionId: 'old' });
      expect(state.setParams).not.toHaveBeenCalled();
      if (outcome === 'switch') {
        state.route = { deviceId: 'c', sessionId: 'other' };
        open('c', 'other');
        expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'c', sessionId: 'other' });
      } else {
        work.pending = 0;
        work.attached = 1;
        open('c', outcome === 'lookup' ? undefined : 'final');
        expect(disposed).not.toHaveBeenCalled();
        work.attached = 0;
        work.sending = true;
        act(() => updateComposer());
        expect(state.setParams).not.toHaveBeenCalled();
        work.sending = false;
        act(() => updateComposer());
        if (outcome === 'lookup') act(() => state.resolverCalls[0]!.onResolved('final'));
        expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'c', sessionId: 'final' });
        expect(state.setParams).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'c', sessionId: 'final' }));
      }
      expect(disposed).toHaveBeenCalledExactlyOnceWith('a', 'old');
      expect(enqueueUploads).toHaveBeenCalledOnce();
    } finally {
      act(() => root.render(null));
      setMobileAuthOwner(null);
    }
  });

  it.each([
    'resource', 'task', 'corrected', 'exit', 'switch',
    'background-resource', 'background-task', 'background-exit', 'background-switch',
    'background-corrected', 'background-multiple', 'background-resolver',
  ])('keeps an assigned share through a mounted composer transition: %s', outcome => {
    setMobileAuthOwner('share-owner');
    try {
      const ack = vi.fn();
      const discard = vi.fn();
      const enqueueUploads = vi.fn();
      const resource = outcome.endsWith('task') ? undefined : { collectionId: 'teammates', kind: 'bot', id: 'bot-1' };
      const dest = (device: string, session: string) => incomingShareDestination(device, session, resource);
      const batch = stageIncomingShareBatch([
        { value: 'file:///share/file.pdf', contentUri: 'file:///share/file.pdf', shareType: 'file', contentType: 'file',
          contentMimeType: 'application/pdf', originalName: 'file.pdf', contentSize: 5 },
      ], ack, 'assigned-file', { discard, hasNativeId: true })!;
      expect(selectIncomingShareDestination(batch.id, dest('a', 'old'))).toBe(true);
      state.source = 'bot';
      state.route = { sessionId: 'old', deviceId: 'a', resourceKind: 'bot', resourceId: 'bot-1', resourceCollectionId: 'teammates' };
      let ready = false;
      function Receiver({ chrome }: { chrome: SessionTaskChrome }) {
        useIncomingShareComposer({
          destination: dest(state.companionHomeTarget!.deviceId, chrome.resolvedSessionId ?? state.route.sessionId),
          shareRouteHandoff: chrome.shareRouteHandoff,
          ready, attachmentCount: 0, getPendingUploadCount: () => 0, onError: vi.fn(), appendText: vi.fn(), enqueueUploads,
        });
        return null;
      }
      const open = (deviceId: string, sessionId?: string) => {
        state.companionHomeTarget = { deviceId, sessionId, botId: 'bot-1' };
        act(() => root.render(<SessionTaskLayout>{chrome => <Receiver chrome={chrome} />}</SessionTaskLayout>));
      };
      open('a', 'old');
      expect(state.gateCalls).toHaveLength(1);
      state.setParams.mockClear();
      const background = outcome.startsWith('background-');
      if (background) {
        state.focused = false;
        open('a', 'old');
      }
      const lookup = !background || outcome === 'background-resolver';
      open('b', lookup ? undefined : 'new');
      expect(state.resolverCalls).toHaveLength(lookup ? 1 : 0);
      if (outcome === 'background-resolver') act(() => state.resolverCalls[0]!.onResolved('new'));
      if (outcome === 'background-multiple') open('c', 'final');
      expect(state.setParams).not.toHaveBeenCalled();
      expect(discard).not.toHaveBeenCalled();
      expect(ack).not.toHaveBeenCalled();
      expect(currentIncomingShareBatch()?.destination).toBe(dest('a', 'old'));
      if (outcome.endsWith('exit') || outcome.endsWith('switch')) {
        if (outcome.endsWith('exit')) act(() => root.render(null));
        else {
          state.route = { deviceId: 'c', sessionId: 'unrelated' };
          open('c', 'unrelated');
        }
        expect(discard).toHaveBeenCalledOnce();
        expect(currentIncomingShareBatch()).toBeNull();
        expect(enqueueUploads).not.toHaveBeenCalled();
        return;
      }
      ready = true;
      state.focused = true;
      if (outcome.endsWith('corrected')) open('a', 'old');
      else if (outcome === 'background-multiple') open('c', 'final');
      else if (background) open('b', 'new');
      else act(() => state.resolverCalls[0]!.onResolved('new'));
      expect(discard).not.toHaveBeenCalled();
      expect(ack).toHaveBeenCalledOnce();
      expect(enqueueUploads).toHaveBeenCalledOnce();
      expect(currentIncomingShareBatch()).toBeNull();
    } finally {
      act(() => root.render(null));
      setMobileAuthOwner(null);
    }
  });

  it.each(['exit', 'switch', 'normalized', 'receive', 'direct', 'again', 'again-task', 'corrected'])('owns the retargeted share while the destination gate is suspended: %s', outcome => {
    setMobileAuthOwner('share-owner');
    try {
      let ready = false;
      const { open, resource, draftSource } = sessionComposer('bot', () => ready);
      const ack = vi.fn();
      const discard = vi.fn();
      const batch = stageIncomingShareBatch([
        { value: 'shared', shareType: 'text', contentUri: null, contentType: 'text', contentMimeType: 'text/plain', originalName: null, contentSize: null },
      ], ack, 'gate-share', { discard })!;
      const ref = outcome === 'switch' || outcome === 'normalized' || outcome === 'again-task' ? undefined : resource;
      expect(selectIncomingShareDestination(batch.id, incomingShareDestination('a', 'old', ref))).toBe(true);
      open('a', 'old');
      state.blockGate = true;
      if (outcome === 'direct') open('b', 'new');
      else {
        open('b');
        act(() => state.resolverCalls.at(-1)!.onResolved('new'));
      }
      expect(currentIncomingShareBatch()?.destination).toBe(incomingShareDestination('b', 'new', ref));
      if (outcome.startsWith('again') || outcome === 'corrected') {
        const target = outcome === 'corrected' ? 'a' : 'c';
        const canonical = outcome === 'corrected' ? 'old' : 'final';
        open(target, canonical);
        expect(currentIncomingShareBatch()?.destination).toBe(incomingShareDestination(target, canonical, ref));
      }
      if (outcome === 'normalized' || outcome === 'receive') {
        state.route = { ...state.route, ...state.setParams.mock.calls.at(-1)![0] };
        open('b', 'new');
        expect(discard).not.toHaveBeenCalled();
      }
      if (outcome === 'receive') {
        ready = true;
        state.blockGate = false;
        open('b', 'new');
        expect(draftSource.getSnapshot().draft).toBe('shared');
        expect(ack).toHaveBeenCalledOnce();
        expect(discard).not.toHaveBeenCalled();
      } else {
        if (outcome === 'switch') {
          state.route = { deviceId: 'c', sessionId: 'unrelated' };
          open('c', 'unrelated');
        } else act(() => root.render(null));
        expect(discard).toHaveBeenCalledOnce();
        expect(ack).not.toHaveBeenCalled();
      }
      expect(currentIncomingShareBatch()).toBeNull();
    } finally {
      act(() => root.render(null));
      setMobileAuthOwner(null);
    }
  });

  it.each(['resource', 'task'])('holds a %s share on the source until cloud correction or lookup completion', kind => {
    state.source = 'bot';
    const resource = kind === 'resource' ? { collectionId: 'teammates', kind: 'bot', id: 'bot-1' } : undefined;
    const original = incomingShareDestination('online-b', 'live-b', resource);
    const batch = stageIncomingShareBatch(
      [{ value: 'hello', shareType: 'text', contentUri: null, contentType: 'text', contentMimeType: 'text/plain', originalName: null, contentSize: null }],
      vi.fn(), 'pending-' + kind,
    )!;
    expect(selectIncomingShareDestination(batch.id, original)).toBe(true);
    state.route = { deviceId: 'online-b', sessionId: 'live-b', resourceKind: 'bot', resourceId: 'bot-1', resourceCollectionId: 'teammates' };
    const open = (deviceId: string) => {
      state.companionHomeTarget = { deviceId, botId: 'bot-1' };
      act(() => root.render(<SessionTaskLayout>{() => <textarea />}</SessionTaskLayout>));
    };
    open('stale-a');
    expect(state.gateCalls).toEqual([]);
    expect(state.setParams).not.toHaveBeenCalled();
    expect(currentIncomingShareBatch()?.destination).toBe(original);
    const stale = state.resolverCalls[0]!;
    open('online-b');
    act(() => stale.onResolved('late-a'));
    expect(currentIncomingShareBatch()?.destination).toBe(original);
    expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'online-b', sessionId: 'live-b' });
    open('confirmed-c');
    expect(currentIncomingShareBatch()?.destination).toBe(original);
    act(() => state.resolverCalls.at(-1)!.onResolved('main-c'));
    expect(currentIncomingShareBatch()?.destination).toBe(incomingShareDestination('confirmed-c', 'main-c', resource));
    expect(state.gateCalls.at(-1)).toEqual({ deviceId: 'confirmed-c', sessionId: 'main-c' });
  });

  it('retargets a pending incoming share from the old companion host to the resolved home destination', () => {
    state.source = 'bot';
    const oldDest = incomingShareDestination('old-mac', 'old-main', {
      collectionId: 'teammates',
      kind: 'bot',
      id: 'bot-1',
    });
    const newDest = incomingShareDestination('new-mini', 'new-main', {
      collectionId: 'teammates',
      kind: 'bot',
      id: 'bot-1',
    });
    const batch = stageIncomingShareBatch(
      [{ value: 'https://example.com', shareType: 'url', contentUri: 'https://example.com', contentType: 'website', contentMimeType: 'text/uri-list', originalName: 'example.com', contentSize: null }],
      vi.fn(),
      'share-migrated-bot',
    )!;
    expect(selectIncomingShareDestination(batch.id, oldDest)).toBe(true);
    state.companionHomeTarget = { deviceId: 'new-mini', deviceName: 'New Mini', botId: 'bot-1', sessionId: 'new-main' };
    state.route = {
      deviceId: 'old-mac',
      sessionId: 'old-main',
      resourceCollectionId: 'teammates',
      resourceKind: 'bot',
      resourceId: 'bot-1',
    };
    act(() => root.render(<SessionTaskLayout>{() => <textarea aria-label="MigratedShare" />}</SessionTaskLayout>));
    expect(state.gateCalls).toEqual([{ deviceId: 'new-mini', sessionId: 'new-main' }]);
    expect(currentIncomingShareBatch()?.destination).toBe(newDest);
  });
});
