// @vitest-environment jsdom
import { Profiler, act, createElement, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CindyMakeSessionGate,
  CompanionHomeEntryResolver,
  SESSION_ENTRY_LOOKUP_TIMEOUT_MS,
} from '@/session/CindyMakeSessionGate';
import { SESSION_DEVICE_PROBE_TIMEOUT_MS } from '@/session/coldStartSessionDeviceResolver';
import { clearRememberedCompanionSessions } from '@/session/companionHomeResolution';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import {
  BACKGROUND_TOUCH_SETTLE_MS,
  getEffectiveAppState,
  noteUserForegroundInteraction,
  reconcileForegroundStateFromNative,
  resetAppForegroundStateForTests,
} from '@/platform/appForegroundState';
import type { NewSessionCreationTask } from '@/session/newSessionCreation';
import type { MainWindowAction } from '@/components/MobilePrimitives';
import { createDurableOutbox, isPendingHostDialogueCreation, type DurableOutboxRecord, type DurableOutboxStore } from '@/session/durableOutbox';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { getHomeDeviceDirectoryScopeKey } from '@/session/mobileHomeListCache';
import { useConfirmedCreationCancellation } from '@/session/useConfirmedCreationCancellation';
import { usePendingOutboxActions } from '@/session/usePendingSendActions';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { createDurableOutboxDelivery } from '@/session/durableOutboxDelivery';
import { deferred } from './fixtures/newSession';

const state = vi.hoisted(() => ({
  cachedCompanion: false,
  cachedHistory: false,
  forgetCachedSessionHistory: vi.fn(),
  sessions: [] as Array<{ id: string; source?: string | null; deviceLinkDeviceId?: string; deviceLinkDeviceName?: string; canonicalDeviceId?: string }>,
  listeners: new Set<() => void>(),
  findCachedHomeSession: vi.fn(),
  readDeviceList: vi.fn(),
  maker: { getSession: vi.fn() },
  invoke: vi.fn(),
  getRemoteResource: vi.fn(),
  refreshCloudHome: vi.fn(),
  cloudHomeEnabled: [] as boolean[],
  openLink: vi.fn(),
  unsubscribe: vi.fn(),
  connectionEpoch: 0,
  availabilityVersion: 0,
  rosterVersion: 0,
  status: 'online',
  presence: null as boolean | null,
  presenceByDevice: new Map<string, boolean | null>(),
  getPresenceAvailability: (deviceId: string): boolean | null =>
    state.presenceByDevice.has(deviceId) ? (state.presenceByDevice.get(deviceId) ?? null) : state.presence,
  focused: true,
  appState: 'active',
  readNativeForegroundState: vi.fn(),
  appListeners: new Set<(value: string) => void>(),
  accountGeneration: 1,
  task: null as NewSessionCreationTask | null,
  pendingDialogueCreation: false,
  pendingRecords: [] as DurableOutboxRecord[],
  outbox: null as DurableOutboxStore | null,
  confirm: null as (() => void) | null,
  router: { canGoBack: vi.fn(() => true), back: vi.fn(), replace: vi.fn() },
  screenOptions: [] as Array<Record<string, unknown>>,
  deletedHomeDevices: new Set<string>(),
}));
vi.mock('@/session/useCachedCompanionSession', () => ({ useCachedCompanionSession: () => state.cachedCompanion ? { ref: { id: 'bot-a' } } : null }));
vi.mock('@/session/useCachedSessionHistory', () => ({
  useCachedSessionHistory: (_deviceId: string, _sessionId: string, enabled = true) => enabled && state.cachedHistory,
  forgetCachedSessionHistory: (...args: unknown[]) => state.forgetCachedSessionHistory(...args),
}));
vi.mock('@/device-link/remoteResourceCache', () => ({
  forgetRemoteResource: vi.fn(),
  peekCachedCloudHome: () => null,
  peekRemoteResourceSnapshot: () => undefined,
}));
vi.mock('@/device-link/remoteResources', () => ({
  getRemoteResource: (...args: unknown[]) => state.getRemoteResource(...args),
}));
vi.mock('@/chat/useCloudCompanion', () => ({
  useCloudCompanionHome: (enabled: boolean) => {
    state.cloudHomeEnabled.push(enabled);
    return { refresh: state.refreshCloudHome };
  },
}));
vi.mock('@/session/newSessionCreation', () => ({
  useNewSessionCreationTask: () => state.task,
  usePendingHostDialogueCreation: (sessionId: string, deviceId: string) => useSyncExternalStore(state.outbox!.subscribe,
    () => state.pendingDialogueCreation || [...state.pendingRecords, ...state.outbox!.getSnapshot()].some(record =>
      record.accountId === getMobileAuthOwner().accountKey && record.deviceId === deviceId
      && record.item.sessionId === sessionId && isPendingHostDialogueCreation(record))),
}));
vi.mock('@/session/mobileDurableOutbox', () => ({
  mobileDurableOutbox: {
    getSnapshot: () => state.outbox!.getSnapshot(),
    subscribe: (callback: () => void) => state.outbox!.subscribe(callback),
    update: (...args: Parameters<DurableOutboxStore['update']>) => state.outbox!.update(...args),
  },
  getCurrentMobileOutboxRecords: () => state.outbox!.getSnapshot().filter(record =>
    record.accountId === getMobileAuthOwner().accountKey && !record.cleanupOutcome),
  isDurableOutboxCreationHeld: () => false,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/i18n', () => ({ default: { t: (key: string) => key, language: 'en' } }));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: (error: Error) => error.message }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('react-native', () => ({
  Alert: { alert: (_title: string, _body: string, buttons: Array<{ onPress?: () => void }>) => {
    state.confirm = buttons[1]?.onPress ?? null;
  } },
  View: ({ children }: { children?: ReactNode }) => createElement('div', {}, children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', {}, children),
  AppState: {
    get currentState() { return state.appState; },
    addEventListener: (_event: string, listener: (value: string) => void) => {
      state.appListeners.add(listener);
      return { remove: () => state.appListeners.delete(listener) };
    },
  },
  ActivityIndicator: () => createElement('span', { role: 'progressbar' }),
  StyleSheet: { create: (styles: unknown) => styles },
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => createElement('div', {}, children),
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => name === 'CindyBackgroundWork'
    ? { getForegroundState: state.readNativeForegroundState } : null,
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowEmptyState: ({ title, copy, children }: { title: string; copy: string; children?: ReactNode }) => createElement('section', {}, title, copy, children),
  MainWindowActionButton: ({ action }: { action: MainWindowAction }) => createElement('button', {
    'data-testid': action.testID, disabled: action.disabled || action.busy, onClick: action.onPress,
  }, action.label),
}));
vi.mock('@/session/mobileHomeListCache', () => ({
  findCachedHomeSession: (...args: unknown[]) => state.findCachedHomeSession(...args),
  getHomeDeviceDeletions: () => new Map([...state.deletedHomeDevices].map(deviceId => [deviceId, Symbol()])),
  getHomeDeviceDirectoryScopeKey: (accountKey: string) => JSON.stringify([accountKey, 'official']),
}));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: {
    getSessions: () => state.sessions,
    getSessionDeviceId: (sessionId: string) => state.sessions.find(session => session.id === sessionId)?.deviceLinkDeviceId,
    upsertDeviceSession: (
      deviceId: string,
      deviceName: string,
      session: { id: string; source?: string | null },
    ) => {
      state.sessions = [
        ...state.sessions.filter(item => !(item.id === session.id && item.deviceLinkDeviceId === deviceId)),
        { ...session, deviceLinkDeviceId: deviceId, deviceLinkDeviceName: deviceName },
      ];
      for (const listener of state.listeners) listener();
    },
    subscribe: (listener: () => void) => { state.listeners.add(listener); return () => { state.listeners.delete(listener); }; },
  },
  useRemoteSessionDetail: (deviceId: string, sessionId: string) =>
    state.sessions.find(session => session.id === sessionId && session.deviceLinkDeviceId === deviceId),
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: state.accountGeneration,
  user: { id: getMobileAuthOwner().accountId } }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({
  openLink: state.openLink,
  invoke: state.invoke,
  readDeviceList: state.readDeviceList,
  unsubscribe: state.unsubscribe,
  connectionEpoch: state.connectionEpoch,
  availabilityVersion: state.availabilityVersion,
  rosterVersion: state.rosterVersion,
  status: state.status,
  getPresenceAvailability: state.getPresenceAvailability,
}) }));
vi.mock('@/device-link/useMobileMakerTransport', () => ({ useMobileMakerTransport: () => state.maker }));
vi.mock('expo-router', () => ({
  useIsFocused: () => state.focused,
  Redirect: ({ href }: { href: string }) => createElement('span', {}, `redirect:${href}`),
  useRouter: () => state.router,
  Stack: {
    Screen: ({ options }: { options?: Record<string, unknown> }) => {
      if (options) state.screenOptions.push(options);
      return null;
    },
  },
}));

let root: Root;
let container: HTMLDivElement;
const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let originalActEnvironment: boolean | undefined;
beforeEach(async () => {
  originalActEnvironment = reactActEnvironment.IS_REACT_ACT_ENVIRONMENT;
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  state.sessions = []; state.cachedCompanion = false; state.cachedHistory = false;
  state.screenOptions = [];
  state.forgetCachedSessionHistory.mockReset();
  state.findCachedHomeSession.mockReset().mockResolvedValue(null);
  state.readDeviceList.mockReset().mockResolvedValue({ devices: [] });
  state.maker.getSession.mockReset().mockResolvedValue(null);
  state.invoke.mockReset().mockResolvedValue(null);
  state.getRemoteResource.mockReset().mockResolvedValue(null);
  state.refreshCloudHome.mockReset().mockResolvedValue(undefined);
  state.cloudHomeEnabled = [];
  state.openLink.mockReset().mockResolvedValue(undefined);
  state.unsubscribe.mockReset().mockResolvedValue(undefined);
  clearRememberedCompanionSessions();
  revokedDevicesStore.clearAll();
  unresponsiveDevicesStore.clearAll();
  resetAppForegroundStateForTests();
  state.connectionEpoch = 0;
  state.availabilityVersion = 0;
  state.rosterVersion = 0;
  state.status = 'online';
  state.presence = null;
  state.presenceByDevice.clear();
  state.focused = true;
  state.appState = 'active';
  state.readNativeForegroundState.mockReset().mockResolvedValue(null);
  state.appListeners.clear();
  state.accountGeneration = 1;
  state.task = null;
  state.pendingDialogueCreation = false;
  state.pendingRecords = [];
  state.confirm = null;
  state.deletedHomeDevices.clear();
  setMobileAuthOwner('alice', 'global');
  const data = new Map<string, string>();
  state.outbox = createDurableOutbox({
    getAllKeys: async () => [...data.keys()], getItem: async key => data.get(key) ?? null,
    setItem: async (key, value) => { data.set(key, value); }, removeItem: async key => { data.delete(key); },
  });
  await state.outbox.activate(getMobileAuthOwner().accountKey);
  state.router.canGoBack.mockReset().mockReturnValue(true);
  state.router.back.mockReset();
  state.router.replace.mockReset();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  resetAppForegroundStateForTests();
  vi.useRealTimers();
  container.remove(); state.listeners.clear();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
});

describe('mobile Cindy Make links', () => {
  const Content = vi.fn(() => createElement('span', {}, 'Composer'));
  const renderGate = () => act(async () => root.render(
    <CindyMakeSessionGate sessionId="new-task" deviceId="device-a" ownsSessionSubscription><Content /></CindyMakeSessionGate>,
  ));
  const click = (id: string) => act(async () => {
    const button = container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    expect(button).not.toBeNull();
    button!.click();
  });
  const failedCreation = (): NewSessionCreationTask => ({
    sessionId: 'new-task', deviceId: 'device-a', deviceName: 'PC', status: 'create-failed',
    startedAt: 1, phase: 'creating', error: 'REMOTE_AGENT_GROUP_UNAVAILABLE',
    firstMessageClientId: 'first-message', attachments: [],
    draft: { agentKind: 'codex', workspaceKind: 'dialogue', model: 'model', effort: 'medium',
      permissionMode: 'auto', workingDir: '', providerId: 'openai', fastMode: false, firstMessage: 'Keep my draft' },
  });

  const cancellationRecord = (): DurableOutboxRecord => ({
    version: 1, accountId: getMobileAuthOwner().accountKey, deviceId: 'device-a', createdAt: 1, state: 'failed', uploads: [],
    item: buildOutboxItem({ clientId: 'first-message', sessionId: 'new-task', text: 'Keep my draft',
      permissionModeAtSend: 'auto', readyAttachments: [], claimedUploads: [] }),
    creation: { deviceName: 'PC', draft: failedCreation().draft, needsHostCreation: true,
      planModeArm: false, restorePermissionMode: null, hostCreateStarted: true },
  });
  function CancellationContent({ entry }: { entry: 'detail' | 'failure-card' }) {
    const alive = useRef<string | null>('new-task');
    const actions = usePendingOutboxActions({ deviceId: 'device-a', deviceName: 'PC', sessionId: 'new-task',
      router: { push: vi.fn() }, outboxSessionAliveRef: alive, setError: vi.fn(),
      setQueueSelectedClientId: vi.fn(), t: ((key: string) => key) as never });
    return <button data-testid="cancelCreation" onClick={() => entry === 'detail'
      ? actions.deleteConfirmedSession('first-message', vi.fn()) : actions.removeOutboxItem('first-message')}>Cancel creation</button>;
  }
  function CancellationRoute({ entry, sessionId = 'new-task', deviceId = 'device-a', leave }: {
    entry: 'detail' | 'failure-card'; sessionId?: string; deviceId?: string; leave(): void;
  }) {
    useConfirmedCreationCancellation(sessionId, deviceId, () => state.focused, leave);
    return <CindyMakeSessionGate sessionId={sessionId} deviceId={deviceId} ownsSessionSubscription>
      <CancellationContent entry={entry} />
    </CindyMakeSessionGate>;
  }

  it.each(['detail', 'failure-card'] as const)('preserves %s content until host confirmation and consumes confirmation after the gate closes', async entry => {
    await state.outbox!.add(cancellationRecord());
    const leave = vi.fn();
    const mount = () => act(async () => root.render(<CancellationRoute entry={entry} leave={leave} />));
    await mount();
    await click('cancelCreation');
    if (entry === 'failure-card') {
      expect(state.confirm).not.toBeNull();
      await act(async () => state.confirm!());
    }
    expect(state.outbox!.getSnapshot()[0]).toMatchObject({ state: 'confirming', cancelRequested: true });
    expect(state.outbox!.getSnapshot()[0].creation?.needsHostCreation).toBeUndefined();
    expect(container.textContent).toContain('Cancel creation');
    expect(leave).not.toHaveBeenCalled();
    const ack = deferred<boolean>();
    const requested = deferred<void>();
    const delivery = createDurableOutboxDelivery({
      store: state.outbox!, isCurrent: () => true, canRun: () => true,
      cancelUncreatedSession: async () => { requested.resolve(); return ack.promise; },
      session: vi.fn(), prepare: vi.fn(), upload: vi.fn(), enqueue: vi.fn(), projection: vi.fn(),
      cancel: vi.fn(), history: vi.fn(), bindProjection: vi.fn(), cleanup: vi.fn(), discardUploads: vi.fn(),
      retryable: () => false, describe: String, confirmationMessage: '', clearedMessage: '',
    });
    let sending!: Promise<void>;
    await act(async () => { sending = delivery.run(); await requested.promise; });
    expect(container.textContent).toContain('Cancel creation');
    expect(leave).not.toHaveBeenCalled();
    await act(async () => { ack.resolve(true); await sending; });
    expect(leave).toHaveBeenCalledTimes(1);
    expect(state.outbox!.getSnapshot()).toEqual([]);
    expect(container.textContent).not.toContain('Cancel creation');
    await mount();
    expect(leave).toHaveBeenCalledTimes(1);
  });

  it.each(['session', 'device', 'account', 'blur', 'unmount'] as const)('does not navigate on late confirmation after %s changes', async change => {
    const record = { ...cancellationRecord(), state: 'confirming' as const, cancelRequested: true };
    await state.outbox!.add(record);
    const leave = vi.fn();
    await act(async () => root.render(<CancellationRoute entry="detail" leave={leave} />));
    await act(async () => {
      if (change === 'account') setMobileAuthOwner('bob', 'global');
      if (change === 'blur') state.focused = false;
      root.render(change === 'unmount' ? null : <CancellationRoute entry="detail" leave={leave}
        sessionId={change === 'session' ? 'another-task' : 'new-task'} deviceId={change === 'device' ? 'another-device' : 'device-a'} />);
    });
    await act(async () => { await state.outbox!.update(state.outbox!.getSnapshot()[0], { cleanupOutcome: 'cancelled' }); });
    expect(leave).not.toHaveBeenCalled();
  });

  it.each(['confirming', 'failed'] as const)('keeps cancellation content mounted while host cleanup is %s', async status => {
    const record = cancellationRecord();
    state.pendingRecords = [{
      ...record, state: status, cancelRequested: true,
      creation: { ...record.creation!, needsHostCreation: undefined },
    }];
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(state.maker.getSession).not.toHaveBeenCalled();
  });

  it.each(['missing', 'ACCESS_REVOKED'])('mounts a saved companion chat during startup, then removes it on %s', async rejection => {
    state.cachedCompanion = true;
    state.status = 'stopped';
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(state.maker.getSession).not.toHaveBeenCalled();
    state.status = 'online';
    if (rejection === 'missing') state.maker.getSession.mockResolvedValue(null);
    else state.maker.getSession.mockRejectedValue(Object.assign(new Error('revoked'), { code: rejection }));
    await renderGate();
    expect(container.textContent).toContain('session.entry.missing');
    expect(container.textContent).not.toContain('Composer');
  });

  it('does not use a saved companion to open file routes before source verification', async () => {
    state.cachedCompanion = true; state.status = 'stopped';
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task" deviceId="device-a"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');
  });

  it('mounts a previously cached task immediately while offline or verifying, without showing the entry gate', async () => {
    vi.useFakeTimers();
    state.cachedHistory = true;
    state.presence = false;
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(state.maker.getSession).not.toHaveBeenCalled();

    await act(async () => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(container.textContent).toBe('Composer');

    state.presence = true;
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(state.maker.getSession).toHaveBeenCalledWith('new-task');
  });

  it.each(['missing', 'ACCESS_REVOKED'] as const)('blocks and forgets cached history when background verification returns %s', async rejection => {
    state.cachedHistory = true;
    state.status = 'stopped';
    await renderGate();
    expect(container.textContent).toBe('Composer');

    state.status = 'online';
    if (rejection === 'missing') state.maker.getSession.mockResolvedValue(null);
    else state.maker.getSession.mockRejectedValue(Object.assign(new Error('revoked'), { code: rejection }));
    await renderGate();
    expect(container.textContent).toContain('session.entry.missing');
    expect(container.textContent).not.toContain('Composer');
    expect(state.forgetCachedSessionHistory).toHaveBeenCalledExactlyOnceWith('device-a', 'new-task');
  });

  it('redirects and forgets cached history if background verification discovers a hidden Make source', async () => {
    state.cachedHistory = true;
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'cindy-make' });
    await renderGate();
    expect(container.textContent).toBe('redirect:/');
    expect(state.forgetCachedSessionHistory).toHaveBeenCalledExactlyOnceWith('device-a', 'new-task');
  });

  it.each(['missing', 'FORBIDDEN', 'cindy-make'] as const)('evicts history when %s arrives before the local cache result', async result => {
    if (result === 'FORBIDDEN') state.maker.getSession.mockRejectedValue(new Error('[FORBIDDEN]'));
    else state.maker.getSession.mockResolvedValue(result === 'missing' ? null : { id: 'new-task', source: result });

    await renderGate();
    expect(state.forgetCachedSessionHistory).toHaveBeenCalledExactlyOnceWith('device-a', 'new-task');
    state.cachedHistory = true;
    await renderGate();
    expect(container.textContent).not.toContain('Composer');
  });

  it('does not use cached history to unlock file routes before source verification', async () => {
    state.cachedHistory = true;
    state.status = 'stopped';
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task" deviceId="device-a"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');
  });

  it('recognizes confirmed ordinary tasks via canonicalDeviceId and source: null without blocking', async () => {
    state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'stale-shard', canonicalDeviceId: 'device-a', source: null }];
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(state.maker.getSession).not.toHaveBeenCalled();

    state.sessions = [{ id: 'page-task', deviceLinkDeviceId: 'stale-shard', canonicalDeviceId: 'device-a', source: 'plugin-page' }];
    state.maker.getSession.mockReturnValue(new Promise(() => {}));
    await act(async () => root.render(
      <CindyMakeSessionGate sessionId="page-task" deviceId="device-a" ownsSessionSubscription><Content /></CindyMakeSessionGate>,
    ));
    expect(container.textContent).toContain('session.entry.loading');
  });

  it('waits for cold startup and recovers a transient metadata read in the same connection', async () => {
    vi.useFakeTimers();
    state.status = 'stopped';
    state.openLink.mockRejectedValueOnce(Object.assign(new Error('not ready'), { code: 'NOT_CONNECTED' }))
      .mockResolvedValue(undefined);
    state.maker.getSession.mockRejectedValueOnce(Object.assign(new Error('cold database'), { code: 'NOT_CONNECTED' }))
      .mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await renderGate();
    expect(container.textContent).toContain('session.entry.loading');
    expect(state.openLink).not.toHaveBeenCalled();
    state.status = 'connecting';
    await renderGate();
    expect(state.openLink).not.toHaveBeenCalled();
    state.status = 'online';
    await renderGate();
    expect(container.textContent).toContain('session.entry.loading');
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(container.textContent).toBe('Composer');
    expect(state.connectionEpoch).toBe(0);
  });

  it('waits for the target host and resumes after a timed out startup without manual retry', async () => {
    vi.useFakeTimers();
    state.presence = false;
    await renderGate();
    expect(state.openLink).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(container.textContent).toContain('session.entry.timedOut');
    state.presence = true;
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await renderGate();
    expect(container.textContent).toBe('Composer');
  });

  it('opens an authorized shared-task link before its readiness becomes available', async () => {
    state.presence = false;
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    const peer = sharedTaskHostPeer('shared-task', 'device-a');
    await act(async () => root.render(
      <CindyMakeSessionGate sessionId="new-task" deviceId={peer}><Content /></CindyMakeSessionGate>,
    ));
    expect(state.openLink).toHaveBeenCalledExactlyOnceWith(peer);
    expect(container.textContent).toBe('Composer');
  });

  it('bounds repeated transient errors and preserves the manual recovery action', async () => {
    vi.useFakeTimers();
    state.openLink.mockRejectedValue(Object.assign(new Error('not ready'), { code: 'NOT_CONNECTED' }));
    await renderGate();
    await act(async () => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(container.textContent).toContain('session.entry.failed');
    const attempts = state.openLink.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(state.openLink).toHaveBeenCalledTimes(attempts);
    state.openLink.mockResolvedValue(undefined);
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await click('session.entryRetry');
    expect(container.textContent).toBe('Composer');
  });

  it('explains at the task entry that the app on the other computer is not running', async () => {
    vi.useFakeTimers();
    state.maker.getSession.mockRejectedValue(new Error('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED'));
    await renderGate();
    await act(async () => vi.advanceTimersByTimeAsync(7_000));
    expect(state.maker.getSession).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('deviceLink.remoteError.appNotRunning');
    expect(container.textContent).not.toContain('session.entry.failed');
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await click('session.entryRetry');
    expect(container.textContent).toBe('Composer');
  });

  it('explains at the buddy entry that the app on the other computer is not running', async () => {
    vi.useFakeTimers();
    state.getRemoteResource.mockRejectedValue(new Error('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED'));
    await act(async () => root.render(createElement(CompanionHomeEntryResolver, {
      deviceId: 'new-mini', deviceName: 'New Mini', botId: 'bot-1', onResolved: vi.fn(),
    })));
    await act(async () => vi.advanceTimersByTimeAsync(7_000));
    expect(container.textContent).toContain('deviceLink.remoteError.appNotRunning');
  });

  it.each(['background', 'blur', 'unmount'])('stops cold entry work on %s and fences a late link accept', async change => {
    let accept!: () => void;
    state.openLink.mockReturnValueOnce(new Promise<void>(resolve => { accept = resolve; }));
    await renderGate();
    if (change === 'background') {
      await act(async () => {
        state.appState = 'background';
        state.appListeners.forEach(listener => listener('background'));
      });
    } else if (change === 'blur') {
      state.focused = false;
      await renderGate();
    } else await act(async () => root.render(null));
    await act(async () => accept());
    expect(state.maker.getSession).not.toHaveBeenCalled();
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    state.focused = true;
    await act(async () => {
      state.appState = 'active';
      state.appListeners.forEach(listener => listener('active'));
    });
    await renderGate();
    expect(container.textContent).toBe('Composer');
  });

  it('cancels pending transient retry when the account changes', async () => {
    vi.useFakeTimers();
    state.openLink.mockRejectedValueOnce(Object.assign(new Error('not ready'), { code: 'NOT_CONNECTED' }));
    await renderGate();
    state.accountGeneration += 1;
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'cindy-make' });
    await renderGate();
    await act(async () => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(container.textContent).toBe('redirect:/');
    expect(state.openLink).toHaveBeenCalledTimes(2);
    expect(state.maker.getSession).toHaveBeenCalledOnce();
  });

  it.each(['ACCESS_REVOKED', 'REMOTE_DISABLED', 'CHANNEL_NOT_ALLOWED'])('does not retry permanent %s errors', async code => {
    vi.useFakeTimers();
    state.openLink.mockRejectedValue(Object.assign(new Error(code), { code }));
    await renderGate();
    await act(async () => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(container.textContent).toContain(code === 'ACCESS_REVOKED' ? 'session.entry.missing' : 'session.entry.failed');
    expect(state.openLink).toHaveBeenCalledOnce();
    expect(state.maker.getSession).not.toHaveBeenCalled();
  });

  it.each(['running', 'create-failed'] as const)('releases pipeline subscriptions when leaving the %s recovery page', async status => {
    state.task = { ...failedCreation(), status };
    await renderGate();
    expect(state.unsubscribe).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    expect(state.unsubscribe).toHaveBeenCalledExactlyOnceWith(
      'session:new-task', 'device-a', ['sessions', 'session:new-task'],
    );
  });

  it('keeps subscriptions through the recovery-to-content handoff and releases them on exit', async () => {
    state.task = failedCreation();
    await renderGate();
    state.task = null;
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(state.unsubscribe).not.toHaveBeenCalled();
    await act(async () => root.render(null));
    expect(state.unsubscribe).toHaveBeenCalledExactlyOnceWith(
      'session:new-task', 'device-a', ['sessions', 'session:new-task'],
    );
  });

  it('does not release the task route subscription when a file route using the gate exits', async () => {
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(
      <CindyMakeSessionGate sessionId="new-task" deviceId="device-a"><Content /></CindyMakeSessionGate>,
    ));
    await act(async () => root.render(null));
    expect(state.unsubscribe).not.toHaveBeenCalled();
  });

  it('offers a manual metadata retry after an empty response without reconnecting', async () => {
    await renderGate();
    expect(container.textContent).toContain('session.entry.missing');
    expect(container.textContent).not.toContain('Composer');
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await click('session.entryRetry');
    expect(state.connectionEpoch).toBe(0);
    expect(state.maker.getSession).toHaveBeenCalledTimes(2);
    expect(container.textContent).toBe('Composer');
  });

  it.each(['memory', 'durable'] as const)('mounts the recovery owner for a prepared %s draft without a choice screen', async readyForEdit => {
    state.task = { ...failedCreation(), readyForEdit };
    await renderGate();
    await act(async () => root.render(null));
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(container.querySelector('button')).toBeNull();
    expect(state.maker.getSession).not.toHaveBeenCalled();
  });

  it('shows link failures and returns home when a cold link has no back stack', async () => {
    state.openLink.mockRejectedValue(new Error('offline'));
    state.router.canGoBack.mockReturnValue(false);
    await renderGate();
    expect(container.textContent).toContain('session.entry.failed');
    expect(state.maker.getSession).not.toHaveBeenCalled();
    await click('session.entryBack');
    expect(state.router.replace).toHaveBeenCalledWith('/');
  });

  it.each(['link', 'metadata'])('times out a hanging %s read, ignores its late result and allows retry', async (stage) => {
    vi.useFakeTimers();
    let resolve!: (value: unknown) => void;
    const pending = new Promise(r => { resolve = r; });
    if (stage === 'link') state.openLink.mockReturnValueOnce(pending);
    else state.maker.getSession.mockReturnValueOnce(pending);
    await renderGate();
    expect(container.textContent).toContain('session.entry.loading');
    await click('session.entryBack');
    expect(state.router.back).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTime(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(container.textContent).toContain('session.entry.timedOut');
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await click('session.entryRetry');
    expect(container.textContent).toBe('Composer');
    await act(async () => resolve({ id: 'new-task', source: 'cindy-make' }));
    expect(container.textContent).toBe('Composer');
  });

  it('ignores a pending response from the previous account', async () => {
    let resolve!: (value: unknown) => void;
    state.maker.getSession.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    await renderGate();
    state.accountGeneration += 1;
    await renderGate();
    await act(async () => resolve({ id: 'new-task', source: 'desktop' }));
    expect(container.textContent).toContain('session.entry.missing');
    expect(container.textContent).not.toContain('Composer');
  });

  it('keeps confirmed content mounted while reconnecting without mirror metadata', async () => {
    state.maker.getSession.mockResolvedValueOnce({ id: 'new-task', source: 'desktop' });
    await renderGate();
    expect(container.textContent).toBe('Composer');
    state.connectionEpoch += 1;
    state.maker.getSession.mockReturnValueOnce(new Promise(() => {}));
    await renderGate();
    expect(container.textContent).toBe('Composer');
  });

  it.each(['pending', 'missing', 'failed', 'timeout'])('preserves mirror-confirmed content and its draft during a %s reconnect read', async result => {
    vi.useFakeTimers();
    const unmounted = vi.fn();
    const Composer = () => {
      useEffect(() => unmounted, []);
      return <input defaultValue="unsent draft" />;
    };
    const render = () => act(async () => root.render(
      <CindyMakeSessionGate sessionId="new-task" deviceId="device-a"><Composer /></CindyMakeSessionGate>,
    ));
    state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'device-a', source: 'desktop' }];
    await render();
    expect(state.maker.getSession).not.toHaveBeenCalled();
    const input = container.querySelector('input')!;
    input.value = 'draft edited before reconnect';
    state.sessions = []; state.cachedCompanion = false;
    state.connectionEpoch += 1;
    if (result === 'missing') state.maker.getSession.mockResolvedValue(null);
    else if (result === 'failed') state.maker.getSession.mockRejectedValue(new Error('offline'));
    else state.maker.getSession.mockReturnValue(new Promise(() => {}));
    await render();
    if (result === 'timeout') await act(async () => vi.advanceTimersByTime(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(unmounted).not.toHaveBeenCalled();
    expect(container.querySelector('input')).toBe(input);
    expect(input.value).toBe('draft edited before reconnect');
  });

  it.each(['confirmed', 'cached'])('keeps a %s companion mounted during alias verification but honors revocation', async mode => {
    const render = (deviceId: string) => act(async () => root.render(
      <CindyMakeSessionGate sessionId="new-task" deviceId={deviceId} ownsSessionSubscription
        preserveMountedCompanion={deviceId === 'current'}>
        <input defaultValue="draft" />
      </CindyMakeSessionGate>,
    ));
    state.status = 'stopped';
    if (mode === 'cached') state.cachedCompanion = true;
    else state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'retired', source: 'bot' }];
    await render('retired');
    const input = container.querySelector('input')!;
    input.value = 'unsent';
    state.sessions = [];
    state.cachedCompanion = false;
    state.status = 'online';
    let reject!: (reason: Error) => void;
    state.maker.getSession.mockReturnValue(new Promise((_, fail) => { reject = fail; }));
    await render('current');
    expect(state.openLink).toHaveBeenCalledWith('current');
    expect(container.querySelector('input')).toBe(input);
    expect(input.value).toBe('unsent');
    await act(async () => reject(new Error('[ACCESS_REVOKED]')));
    expect(container.textContent).toContain('session.entry.missing');
    expect(container.querySelector('input')).toBeNull();
  });

  it.each(['account', 'device', 'task'])('does not reuse a mirror confirmation after switching %s', async changed => {
    state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'device-a', source: 'desktop' }];
    await renderGate();
    expect(container.textContent).toBe('Composer');
    state.sessions = []; state.cachedCompanion = false;
    if (changed === 'account') state.accountGeneration += 1;
    state.maker.getSession.mockReturnValue(new Promise(() => {}));
    await act(async () => root.render(
      <CindyMakeSessionGate sessionId={changed === 'task' ? 'next-task' : 'new-task'}
        deviceId={changed === 'device' ? 'device-b' : 'device-a'} ownsSessionSubscription>
        <Content />
      </CindyMakeSessionGate>,
    ));
    expect(container.textContent).toContain('session.entry.loading');
    expect(container.textContent).not.toContain('Composer');
  });

  it('remembers a newer Make mirror source over an earlier ordinary lookup', async () => {
    state.maker.getSession.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await renderGate();
    expect(container.textContent).toBe('Composer');
    state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'device-a', source: 'cindy-make' }];
    await renderGate();
    expect(container.textContent).toBe('redirect:/');
    state.sessions = []; state.cachedCompanion = false;
    state.connectionEpoch += 1;
    state.maker.getSession.mockReturnValue(new Promise(() => {}));
    await renderGate();
    expect(container.textContent).toBe('redirect:/');
  });

  it.each(['running', 'create-failed'] as const)('keeps the optimistic task mounted during %s without remote metadata', async status => {
    state.task = { ...failedCreation(), status };
    state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'device-a' }];
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(container.querySelector('button')).toBeNull();
    expect(state.maker.getSession).not.toHaveBeenCalled();
    state.connectionEpoch += 1;
    await renderGate();
    expect(container.textContent).toBe('Composer');
  });

  it('keeps the task mounted while durable outbox owns pending dialogue creation across reconnect', async () => {
    state.task = { ...failedCreation(), status: 'running' };
    state.pendingDialogueCreation = true;
    state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'device-a' }];
    state.status = 'disconnected';
    await renderGate();
    expect(container.textContent).toBe('Composer');

    state.task = null;
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(state.maker.getSession).not.toHaveBeenCalled();

    state.status = 'online';
    state.connectionEpoch += 1;
    state.maker.getSession.mockRejectedValue(Object.assign(new Error('[NOT_FOUND]'), { code: 'NOT_FOUND' }));
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(state.maker.getSession).not.toHaveBeenCalled();

    state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'device-a', source: null as unknown as string }];
    state.pendingDialogueCreation = false;
    await renderGate();
    expect(container.textContent).toBe('Composer');
    expect(state.maker.getSession).not.toHaveBeenCalled();
  });

  it('does not extend durable pending dialogue entry to file routes or known Make sessions', async () => {
    state.pendingDialogueCreation = true;
    await act(async () => root.render(
      <CindyMakeSessionGate sessionId="new-task" deviceId="device-a"><span>Files</span></CindyMakeSessionGate>,
    ));
    expect(container.textContent).not.toContain('Files');
    expect(state.maker.getSession).not.toHaveBeenCalled();

    state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'device-a', source: 'cindy-make' }];
    await renderGate();
    expect(container.textContent).toBe('redirect:/');
  });

  it('does not extend optimistic entry to file routes', async () => {
    state.task = { ...failedCreation(), status: 'running' };
    await act(async () => root.render(
      <CindyMakeSessionGate sessionId="new-task" deviceId="device-a"><span>Files</span></CindyMakeSessionGate>,
    ));
    expect(container.textContent).not.toContain('Files');
  });

  it('does not show another device creation recovery or bypass a known Make source', async () => {
    state.task = { ...failedCreation(), deviceId: 'device-b' };
    await renderGate();
    expect(container.textContent).not.toContain('Composer');
    state.task = failedCreation();
    state.sessions = [{ id: 'new-task', deviceLinkDeviceId: 'device-a', source: 'cindy-make' }];
    await renderGate();
    expect(container.textContent).toBe('redirect:/');
  });

  it('resolves mirrored tasks whose source is missing before mounting the screen', async () => {
    state.sessions = [{ id: 'old-task', deviceLinkDeviceId: 'device-a' }];
    let resolveSession!: (session: { id: string; source: string }) => void;
    state.maker.getSession.mockReturnValue(new Promise(resolve => { resolveSession = resolve; }));
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');
    expect(Content).not.toHaveBeenCalled();
    expect(state.maker.getSession).toHaveBeenCalledWith('old-task');
    await act(async () => resolveSession({ id: 'old-task', source: 'desktop' }));
    expect(container.textContent).toBe('Composer');
  });

  it.each(['cindy-make', 'cindy-make-merge'])('redirects %s to Home before mounting the task screen', (source) => {
    state.sessions = [{ id: 'old-task', source }];
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    act(() => root.render(<CindyMakeSessionGate sessionId="old-task"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toBe('redirect:/');
    expect(Content).not.toHaveBeenCalled();
  });

  it('waits for mirror metadata without mounting the task screen while cold discovery is pending', () => {
    state.status = 'connecting';
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    act(() => root.render(<CindyMakeSessionGate sessionId="old-task"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');
    expect(Content).not.toHaveBeenCalled();
    act(() => {
      state.sessions = [{ id: 'old-task', source: 'cindy-make' }];
      for (const listener of state.listeners) listener();
    });
    expect(container.textContent).toBe('redirect:/');
    act(() => {
      state.sessions = [{ id: 'old-task', source: 'desktop' }];
      for (const listener of state.listeners) listener();
    });
    expect(container.textContent).toBe('Composer');
  });

  const makeDesktopDevice = (
    deviceId: string,
    overrides: Partial<{
      name: string;
      online: boolean;
      busy: boolean;
      remoteControlEnabled: boolean;
      isSelf: boolean;
      platform: string | null;
      lastSeenAt: string | null;
    }> = {},
  ) => ({
    deviceId,
    name: overrides.name ?? `Desktop ${deviceId}`,
    online: overrides.online ?? true,
    busy: overrides.busy ?? false,
    remoteControlEnabled: overrides.remoteControlEnabled ?? true,
    isSelf: overrides.isSelf ?? false,
    platform: overrides.platform ?? 'darwin',
    lastSeenAt: overrides.lastSeenAt ?? '2026-12-15T15:46:00.000Z',
  });

  it('resolves a cold link without deviceId from home cache on a single desktop without listing devices', async () => {
    state.findCachedHomeSession.mockResolvedValueOnce({
      deviceId: 'mac-home',
      deviceName: 'Test Mac',
      session: { id: 'cold-task', source: 'desktop' },
    });
    state.invoke.mockResolvedValueOnce({ id: 'cold-task', source: 'desktop' });
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="cold-task"><Content /></CindyMakeSessionGate>));
    expect(state.findCachedHomeSession).toHaveBeenCalledWith(
      'alice', 'cold-task', getHomeDeviceDirectoryScopeKey(getMobileAuthOwner().accountKey),
    );
    expect(state.readDeviceList).not.toHaveBeenCalled();
    expect(state.openLink).toHaveBeenCalledExactlyOnceWith('mac-home');
    expect(state.invoke).toHaveBeenCalledExactlyOnceWith(
      'mac-home',
      'local-db:sessions:get',
      ['cold-task'],
      expect.objectContaining({ preSend: expect.any(Function) }),
    );
    expect(state.sessions).toContainEqual(expect.objectContaining({
      id: 'cold-task',
      deviceLinkDeviceId: 'mac-home',
      deviceLinkDeviceName: 'Test Mac',
      source: 'desktop',
    }));
    expect(container.textContent).toBe('Composer');
  });

  it('redirects a cold cindy-make link without deviceId without storing it in remoteSessionStore', async () => {
    state.findCachedHomeSession.mockResolvedValueOnce({
      deviceId: 'mac-home',
      deviceName: 'Test Mac',
      session: { id: 'make-task', source: 'cindy-make' },
    });
    state.invoke.mockResolvedValueOnce({ id: 'make-task', source: 'cindy-make' });
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="make-task"><Content /></CindyMakeSessionGate>));
    expect(state.sessions).toEqual([]);
    expect(state.forgetCachedSessionHistory).toHaveBeenCalledWith('mac-home', 'make-task');
    expect(container.textContent).toBe('redirect:/');
    expect(Content).not.toHaveBeenCalled();
  });

  it('probes online desktops concurrently on cache miss and unlocks immediately on first match', async () => {
    state.status = 'connecting';
    const slowPeer = deferred<{ id: string; source: string } | null>();
    const fastPeer = deferred<{ id: string; source: string } | null>();
    state.readDeviceList.mockResolvedValue({
      devices: [
        makeDesktopDevice('mac-slow', { name: 'SlowMac' }),
        makeDesktopDevice('mac-fast', { name: 'FastMac' }),
        makeDesktopDevice('iphone-self', { isSelf: true, platform: 'ios' }),
      ],
    });
    state.invoke.mockImplementation((deviceId: string) => {
      if (deviceId === 'mac-slow') return slowPeer.promise;
      if (deviceId === 'mac-fast') return fastPeer.promise;
      return Promise.resolve(null);
    });
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="brand-new"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');
    expect(state.openLink).not.toHaveBeenCalled();

    state.status = 'online';
    await act(async () => root.render(<CindyMakeSessionGate sessionId="brand-new"><Content /></CindyMakeSessionGate>));
    expect(state.readDeviceList).toHaveBeenCalledTimes(1);
    expect(state.openLink).toHaveBeenCalledWith('mac-slow');
    expect(state.openLink).toHaveBeenCalledWith('mac-fast');
    expect(state.openLink).not.toHaveBeenCalledWith('iphone-self');

    await act(async () => fastPeer.resolve({ id: 'brand-new', source: 'desktop' }));
    expect(container.textContent).toBe('Composer');
    expect(state.sessions).toContainEqual(expect.objectContaining({
      id: 'brand-new',
      deviceLinkDeviceId: 'mac-fast',
      deviceLinkDeviceName: 'FastMac',
    }));
    expect(state.maker.getSession).not.toHaveBeenCalled();
  });

  it('does not probe a desktop deleted in the requested Home scope', async () => {
    state.deletedHomeDevices.add('deleted-desktop');
    state.readDeviceList.mockResolvedValue({ devices: [makeDesktopDevice('deleted-desktop')] });
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));

    await act(async () => root.render(<CindyMakeSessionGate sessionId="deleted-task"><Content /></CindyMakeSessionGate>));

    expect(state.openLink).not.toHaveBeenCalledWith('deleted-desktop');
    expect(state.invoke).not.toHaveBeenCalledWith('deleted-desktop', expect.anything(), expect.anything(), expect.anything());
  });

  it('falls back to other online desktops when the cached desktop reports NOT_FOUND', async () => {
    state.findCachedHomeSession.mockResolvedValueOnce({
      deviceId: 'mac-old',
      deviceName: 'OldMac',
      session: { id: 'moved-task', source: 'desktop' },
    });
    state.readDeviceList.mockResolvedValueOnce({
      devices: [
        makeDesktopDevice('mac-old', { name: 'OldMac' }),
        makeDesktopDevice('mac-new', { name: 'NewMac' }),
      ],
    });
    state.invoke.mockImplementation((deviceId: string) => {
      if (deviceId === 'mac-old') {
        return Promise.reject(Object.assign(new Error('[NOT_FOUND] missing'), { code: 'NOT_FOUND' }));
      }
      if (deviceId === 'mac-new') {
        return Promise.resolve({ id: 'moved-task', source: undefined });
      }
      return Promise.resolve(null);
    });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="moved-task"><span>Composer</span></CindyMakeSessionGate>));
    expect(state.openLink).toHaveBeenCalledWith('mac-old');
    expect(state.openLink).toHaveBeenCalledWith('mac-new');
    expect(state.openLink).toHaveBeenCalledTimes(2);
    expect(state.maker.getSession).not.toHaveBeenCalled();
    expect(container.textContent).toBe('Composer');
  });

  it.each([
    ['the only computer', { 'mac-a': 'closed' }, 'deviceLink.remoteError.appNotRunning'],
    ['every computer', { 'mac-a': 'closed', 'mac-b': 'closed' }, 'deviceLink.remoteError.appNotRunning'],
    ['one computer while another fails differently', { 'mac-a': 'closed', 'mac-b': 'failed' }, 'session.entry.failed'],
    ['one computer while another does not answer', { 'mac-a': 'closed', 'mac-b': 'silent' }, 'session.entry.failed'],
  ] as const)('opens a link without a computer when Cindy is closed on %s', async (_name, computers, copy) => {
    vi.useFakeTimers();
    state.readDeviceList.mockResolvedValue({ devices: Object.keys(computers).map((id) => makeDesktopDevice(id)) });
    state.invoke.mockImplementation((deviceId: string) => {
      const kind = (computers as Record<string, string>)[deviceId];
      if (kind === 'silent') return new Promise(() => undefined);
      return Promise.reject(new Error(kind === 'closed' ? '[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED' : '[INTERNAL] failed'));
    });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="closed-task"><span>Composer</span></CindyMakeSessionGate>));
    await act(async () => vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS));
    expect(container.textContent).toContain(copy);
    state.invoke.mockResolvedValue({ id: 'closed-task', source: 'desktop' });
    await click('session.entryRetry');
    expect(container.textContent).toBe('Composer');
  });

  it('bounds slow single-device probes with the short timeout and lets retry recover', async () => {
    vi.useFakeTimers();
    const slowPeer = deferred<{ id: string; source: string } | null>();
    state.readDeviceList.mockResolvedValue({
      devices: [
        makeDesktopDevice('mac-fast'),
        makeDesktopDevice('mac-slow'),
      ],
    });
    state.invoke.mockImplementation((deviceId: string) => {
      if (deviceId === 'mac-fast') return Promise.resolve(null);
      return slowPeer.promise;
    });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="waking-task"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS);
    });
    expect(container.textContent).toContain('session.entry.failed');
    expect(container.textContent).not.toContain('session.entry.missing');
    const lateRequest = state.invoke.mock.calls.find(([id]) => id === 'mac-slow')!;
    expect(lateRequest[3].preSend).toThrow();

    state.invoke.mockImplementation((deviceId: string) =>
      deviceId === 'mac-slow' ? Promise.resolve({ id: 'waking-task', source: 'desktop' }) : Promise.resolve(null));
    const retry = container.querySelector('[data-testid="session.entryRetry"]') as HTMLButtonElement | null;
    expect(retry).not.toBeNull();
    await act(async () => retry!.click());
    expect(container.textContent).toBe('Composer');
  });

  it('does not issue a late read when the cached link opens after its probe has expired', async () => {
    vi.useFakeTimers();
    const lateLink = deferred<void>();
    const roster = deferred<{ devices: ReturnType<typeof makeDesktopDevice>[] }>();
    state.findCachedHomeSession.mockResolvedValue({ deviceId: 'old', deviceName: 'Old' });
    state.readDeviceList.mockReturnValue(roster.promise);
    state.openLink.mockReturnValueOnce(lateLink.promise);
    state.invoke.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS));
    expect(state.readDeviceList).toHaveBeenCalledOnce();
    await act(async () => lateLink.resolve());
    expect(state.invoke).not.toHaveBeenCalled();
    await act(async () => roster.resolve({ devices: [makeDesktopDevice('old'), makeDesktopDevice('new')] }));
    expect(state.openLink.mock.calls).toEqual([['old'], ['new']]);
    expect(container.textContent).toBe('Composer');
  });

  it('runs at most four probes and cancels remaining reads on a match', async () => {
    const pending = deferred<void>();
    state.readDeviceList.mockResolvedValue({ devices: ['a', 'b', 'c', 'd', 'e', 'f'].map(id => makeDesktopDevice(id)) });
    state.openLink.mockReturnValue(pending.promise);
    state.openLink.mockResolvedValueOnce(undefined);
    const first = deferred<null>();
    state.invoke.mockReturnValueOnce(first.promise).mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    expect(state.openLink).toHaveBeenCalledTimes(4);
    state.openLink.mockResolvedValueOnce(undefined);
    await act(async () => first.resolve(null));
    expect(state.openLink).toHaveBeenCalledTimes(5);
    expect(container.textContent).toBe('Composer');
    await act(async () => pending.resolve());
    expect(state.invoke).toHaveBeenCalledTimes(2);
    expect(state.sessions).toHaveLength(1);
  });

  it('retries a transient device directory failure before probing a cold start session', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockRejectedValueOnce({ status: 503 }).mockResolvedValue({ devices: [makeDesktopDevice('mac')] });
    state.invoke.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    expect(state.readDeviceList).toHaveBeenCalledOnce();
    expect(state.openLink).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS));
    expect(state.readDeviceList).toHaveBeenCalledTimes(2);
    expect(state.openLink).toHaveBeenCalledExactlyOnceWith('mac');
    expect(container.textContent).toBe('Composer');
  });

  it('locates the desktop after a stale offline snapshot without a presence event', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockResolvedValueOnce({ stale: true, devices: [makeDesktopDevice('mac', { online: false })] })
      .mockResolvedValue({ devices: [makeDesktopDevice('mac')] });
    state.invoke.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS));
    expect(state.readDeviceList).toHaveBeenLastCalledWith({ waitForRefresh: true });
    expect(state.openLink).toHaveBeenCalledExactlyOnceWith('mac');
    expect(container.textContent).toBe('Composer');
  });

  it('uses an already connected desktop before waiting for the directory refresh', async () => {
    state.readDeviceList.mockResolvedValue({ stale: true, devices: [makeDesktopDevice('mac')] });
    state.invoke.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    expect(state.readDeviceList).toHaveBeenCalledOnce();
    expect(container.textContent).toBe('Composer');
  });

  it('probes only newly available desktops when the directory refreshes', async () => {
    state.readDeviceList.mockResolvedValueOnce({ stale: true, devices: [makeDesktopDevice('other')] })
      .mockResolvedValue({ devices: [makeDesktopDevice('other'), makeDesktopDevice('mac')] });
    state.invoke.mockResolvedValueOnce(null).mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    expect(state.openLink.mock.calls.map(([id]) => id)).toEqual(['other', 'mac']);
    expect(container.textContent).toBe('Composer');
  });

  it('ignores a directory refresh that finishes after the original lookup deadline', async () => {
    vi.useFakeTimers();
    const refresh = deferred<{ devices: ReturnType<typeof makeDesktopDevice>[] }>();
    state.readDeviceList.mockResolvedValueOnce({ stale: true, devices: [] }).mockReturnValue(refresh.promise);
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(state.readDeviceList).toHaveBeenCalledTimes(2);
    await act(async () => refresh.resolve({ devices: [makeDesktopDevice('mac')] }));
    expect(state.openLink).not.toHaveBeenCalled();
    expect(container.textContent).toContain('session.entry.timedOut');
  });

  it('retries a partial directory without a presence event and probes only new desktops', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockResolvedValueOnce({ partial: true, devices: [makeDesktopDevice('other')] })
      .mockResolvedValue({ devices: [makeDesktopDevice('other'), makeDesktopDevice('mac')] });
    state.invoke.mockResolvedValueOnce(null).mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    expect(state.readDeviceList).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS));
    expect(state.readDeviceList).toHaveBeenCalledTimes(2);
    expect(state.openLink.mock.calls.map(([id]) => id)).toEqual(['other', 'mac']);
    expect(container.textContent).toBe('Composer');
  });

  it('preserves a failed probe when a partial directory also contains an offline desktop', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockResolvedValueOnce({ partial: true, devices: [makeDesktopDevice('mac'), makeDesktopDevice('old', { online: false })] })
      .mockResolvedValue({ devices: [makeDesktopDevice('mac')] });
    state.invoke.mockResolvedValue({ id: 'another-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS));
    expect(state.openLink).toHaveBeenCalledExactlyOnceWith('mac');
    expect(container.textContent).toContain('session.entry.failed');
  });

  it('bounds partial directory retries and never treats incomplete results as missing', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockResolvedValue({ partial: true, devices: [] });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS - 1));
    expect(state.readDeviceList).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('session.entry.loading');
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(container.textContent).toContain('session.entry.timedOut');
  });

  it('cancels a partial directory retry at the original deadline', async () => {
    vi.useFakeTimers();
    const directory = deferred<{ partial: true; devices: [] }>();
    state.readDeviceList.mockReturnValueOnce(directory.promise);
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS - 1));
    await act(async () => directory.resolve({ partial: true, devices: [] }));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS));
    expect(state.readDeviceList).toHaveBeenCalledOnce();
    expect(container.textContent).toContain('session.entry.timedOut');
  });

  it('bounds retries when the device directory stays unavailable', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockRejectedValue({ statusCode: 503 });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(state.readDeviceList).toHaveBeenCalledTimes(3);
    expect(state.openLink).not.toHaveBeenCalled();
    expect(container.textContent).toContain('session.entry.failed');
  });

  it('does not retry a denied device directory read even with a transient status', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockRejectedValue({ code: 'ACCESS_REVOKED', statusCode: 503 });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.failed');
    await act(() => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS));
    expect(state.readDeviceList).toHaveBeenCalledOnce();
    expect(state.openLink).not.toHaveBeenCalled();
  });

  it('cancels a pending device directory retry at the original lookup deadline', async () => {
    vi.useFakeTimers();
    const directory = deferred<{ devices: ReturnType<typeof makeDesktopDevice>[] }>();
    state.readDeviceList.mockReturnValueOnce(directory.promise);
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS - 1));
    await act(async () => directory.reject(Object.assign(new Error('Unavailable'), { statusCode: 503 })));
    expect(container.textContent).toContain('session.entry.loading');
    await act(() => vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS));
    expect(container.textContent).toContain('session.entry.timedOut');
    expect(state.readDeviceList).toHaveBeenCalledOnce();
    expect(state.openLink).not.toHaveBeenCalled();
  });

  it('retries a transient session read within the original device probe', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockResolvedValue({ devices: [makeDesktopDevice('mac')] });
    state.invoke.mockRejectedValueOnce(new Error('[BACKPRESSURE]')).mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await act(() => vi.advanceTimersByTimeAsync(SESSION_DEVICE_PROBE_TIMEOUT_MS - 1));
    expect(state.invoke).toHaveBeenCalledTimes(2);
    expect(state.readDeviceList).toHaveBeenCalledOnce();
    expect(container.textContent).toBe('Composer');
  });

  it('resumes discovery when a device recovers without a presence or roster change', async () => {
    unresponsiveDevicesStore.markUnresponsive('mac');
    state.readDeviceList.mockResolvedValue({ devices: [makeDesktopDevice('mac')] });
    state.invoke.mockResolvedValue({ id: 'new-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    expect(state.openLink).not.toHaveBeenCalled();
    await act(async () => unresponsiveDevicesStore.clearUnresponsive('mac'));
    expect(state.openLink).toHaveBeenCalledExactlyOnceWith('mac');
    expect(container.textContent).toBe('Composer');
  });

  it('skips unavailable devices and ignores a reply after access is revoked during a probe', async () => {
    const pending = deferred<{ id: string; source: string }>();
    revokedDevicesStore.markRevoked('old');
    unresponsiveDevicesStore.markUnresponsive('silent');
    state.presenceByDevice.set('offline', false);
    state.findCachedHomeSession.mockResolvedValue({ deviceId: 'old', deviceName: 'Old' });
    state.readDeviceList.mockResolvedValue({ devices: ['old', 'silent', 'offline', 'mac'].map(id => makeDesktopDevice(id)) });
    state.invoke.mockReturnValueOnce(pending.promise);
    await act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    expect(state.openLink).toHaveBeenCalledExactlyOnceWith('mac');
    revokedDevicesStore.markRevoked('mac');
    await act(async () => pending.resolve({ id: 'new-task', source: 'desktop' }));
    expect(state.sessions).toEqual([]);
    expect(container.textContent).toContain('session.entry.loading');
  });

  it.each(['stale', 'partial'])('keeps the original timeout when the relay connects with a %s roster', async (flag) => {
    vi.useFakeTimers();
    state.status = 'connecting';
    const render = () => act(async () => root.render(<CindyMakeSessionGate sessionId="new-task"><Content /></CindyMakeSessionGate>));
    await render();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    state.status = 'online';
    state.connectionEpoch++;
    state.readDeviceList.mockResolvedValue({ devices: [makeDesktopDevice('mac')], [flag]: true });
    await render();
    expect(container.textContent).toContain('session.entry.loading');
    await act(() => vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS - 5000));
    expect(container.textContent).toContain('session.entry.timedOut');
  });

  it('reports missing when all online desktops confirm absence, and waits then recovers when an offline desktop comes online', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockResolvedValueOnce({
      devices: [makeDesktopDevice('mac-only')],
    });
    state.invoke.mockResolvedValueOnce(null);
    await act(async () => root.render(<CindyMakeSessionGate sessionId="deleted-task"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.missing');

    state.readDeviceList.mockResolvedValueOnce({
      devices: [
        makeDesktopDevice('mac-online'),
        makeDesktopDevice('mac-offline', { online: false }),
      ],
    });
    state.invoke.mockResolvedValueOnce(null);
    await act(async () => root.render(<CindyMakeSessionGate sessionId="offline-task"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');

    state.readDeviceList.mockResolvedValueOnce({
      devices: [
        makeDesktopDevice('mac-online'),
        makeDesktopDevice('mac-offline', { online: true }),
      ],
    });
    state.invoke.mockImplementation((deviceId: string) =>
      deviceId === 'mac-offline' ? Promise.resolve({ id: 'offline-task', source: 'desktop' }) : Promise.resolve(null));
    state.availabilityVersion += 1;
    await act(async () => root.render(<CindyMakeSessionGate sessionId="offline-task"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toBe('Composer');
  });

  it('enforces the overall lookup timeout across offline waiting retries without resetting the budget', async () => {
    vi.useFakeTimers();
    state.readDeviceList.mockResolvedValue({
      devices: [makeDesktopDevice('mac-offline', { online: false })],
    });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="always-offline"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS / 2);
    });
    state.availabilityVersion += 1;
    await act(async () => root.render(<CindyMakeSessionGate sessionId="always-offline"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_ENTRY_LOOKUP_TIMEOUT_MS / 2);
    });
    expect(container.textContent).toContain('session.entry.timedOut');
  });

  it('discards late cold-start discovery responses after switching accounts and fails immediately on empty sessionId', async () => {
    const pendingSession = deferred<{ id: string; source: string } | null>();
    state.readDeviceList.mockResolvedValue({
      devices: [makeDesktopDevice('mac-a')],
    });
    state.invoke.mockReturnValueOnce(pendingSession.promise);
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="acct-task"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');

    setMobileAuthOwner('bob', 'global');
    state.accountGeneration += 1;
    state.invoke.mockReturnValueOnce(new Promise(() => {}));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="acct-task"><Content /></CindyMakeSessionGate>));
    await act(async () => pendingSession.resolve({ id: 'acct-task', source: 'desktop' }));
    expect(state.sessions).toEqual([]);
    expect(container.textContent).toContain('session.entry.loading');
    expect(Content).not.toHaveBeenCalled();

    await act(async () => root.render(<CindyMakeSessionGate sessionId=""><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.failed');
  });

  it.each(['scene', 'touch'])('wakes cold lookup on %s reconciliation while raw AppState stays background', async (trigger) => {
    vi.useFakeTimers();
    expect(getEffectiveAppState()).toBe('active');
    state.appState = 'background';
    state.maker.getSession.mockResolvedValueOnce({ id: 'uiscene-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="uiscene-task" deviceId="device-a"><span>Composer</span></CindyMakeSessionGate>));
    expect(state.maker.getSession).not.toHaveBeenCalled();
    expect(container.textContent).toContain('session.entry.loading');

    if (trigger === 'scene') {
      state.readNativeForegroundState.mockResolvedValue({
        appState: 'active', windowSceneState: 'foregroundActive', hasVisibleWindow: true, hasKeyWindow: true,
      });
      await act(async () => {
        expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
      });
    } else {
      expect(noteUserForegroundInteraction('touch')).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(BACKGROUND_TOUCH_SETTLE_MS);
        expect(noteUserForegroundInteraction('touch')).toBe(true);
      });
    }
    expect(state.appState).toBe('background');
    expect(state.maker.getSession).toHaveBeenCalledExactlyOnceWith('uiscene-task');
    expect(container.textContent).toBe('Composer');
  });

  it.each(['cindy-make', 'cindy-make-merge'])('resolves a cold %s link directly without waiting for the list', async (source) => {
    let resolveSession!: (session: { id: string; source: string }) => void;
    state.maker.getSession.mockReturnValue(new Promise(resolve => { resolveSession = resolve; }));
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><Content /></CindyMakeSessionGate>));
    expect(state.openLink).toHaveBeenCalledWith('device-a');
    expect(state.maker.getSession).toHaveBeenCalledWith('old-task');
    expect(container.textContent).toContain('session.entry.loading');
    expect(Content).not.toHaveBeenCalled();
    await act(async () => resolveSession({ id: 'old-task', source }));
    expect(state.sessions).toEqual([]);
    expect(container.textContent).toBe('redirect:/');
    expect(Content).not.toHaveBeenCalled();
  });

  it.each(['desktop', undefined])('opens an ordinary cold link only after confirming source %s', async (source) => {
    state.maker.getSession.mockResolvedValue({ id: 'old-task', source });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toBe('Composer');
  });

  it.each([null, { id: 'another-task', source: 'desktop' }])('keeps unresolved or mismatched metadata closed: %s', async (session) => {
    state.maker.getSession.mockResolvedValue(session);
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.missing');
    expect(Content).not.toHaveBeenCalled();
  });

  it('keeps a failed metadata lookup closed and retries after reconnecting', async () => {
    state.maker.getSession.mockRejectedValueOnce(new Error('metadata unavailable'));
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    const gate = <CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><Content /></CindyMakeSessionGate>;
    await act(async () => root.render(gate));
    expect(container.textContent).toContain('session.entry.failed');
    expect(Content).not.toHaveBeenCalled();
    state.connectionEpoch += 1;
    state.maker.getSession.mockResolvedValue({ id: 'old-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toBe('Composer');
    expect(state.maker.getSession).toHaveBeenCalledTimes(2);
  });

  it('ignores a late lookup after mirror metadata has identified a hidden task', async () => {
    let resolveSession!: (session: { id: string; source: string }) => void;
    state.maker.getSession.mockReturnValue(new Promise(resolve => { resolveSession = resolve; }));
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><Content /></CindyMakeSessionGate>));
    act(() => {
      state.sessions = [{ id: 'old-task', source: 'cindy-make', deviceLinkDeviceId: 'device-a' }];
      for (const listener of state.listeners) listener();
    });
    await act(async () => resolveSession({ id: 'old-task', source: 'desktop' }));
    expect(container.textContent).toBe('redirect:/');
    expect(Content).not.toHaveBeenCalled();
  });

  it('does not reuse confirmed metadata after switching tasks or accounts', async () => {
    state.maker.getSession.mockResolvedValueOnce({ id: 'old-task', source: 'desktop' });
    await act(async () => root.render(<CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toBe('Composer');
    state.accountGeneration += 1;
    state.maker.getSession.mockReturnValue(new Promise(() => {}));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');
    await act(async () => root.render(<CindyMakeSessionGate sessionId="next-task" deviceId="device-a"><span>Composer</span></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');
    expect(state.maker.getSession).toHaveBeenLastCalledWith('next-task');
  });

  it('does not use another device mirror or late response to unlock a switched route', async () => {
    state.sessions = [{ id: 'old-task', source: 'desktop', deviceLinkDeviceId: 'device-b' }];
    let resolveSession!: (session: { id: string; source: string }) => void;
    state.maker.getSession.mockReturnValueOnce(new Promise(resolve => { resolveSession = resolve; }))
      .mockReturnValueOnce(new Promise(() => {}));
    const Content = vi.fn(() => createElement('span', {}, 'Composer'));
    await act(async () => root.render(<CindyMakeSessionGate sessionId="old-task" deviceId="device-a"><Content /></CindyMakeSessionGate>));
    expect(container.textContent).toContain('session.entry.loading');
    await act(async () => root.render(<CindyMakeSessionGate sessionId="next-task" deviceId="device-a"><Content /></CindyMakeSessionGate>));
    await act(async () => resolveSession({ id: 'old-task', source: 'desktop' }));
    expect(container.textContent).toContain('session.entry.loading');
    expect(Content).not.toHaveBeenCalled();
  });

  it('clears stale native headerTitle options whenever falling back to SessionEntryStatus', async () => {
    state.cachedHistory = true;
    let rejectSession!: (error: Error) => void;
    state.maker.getSession.mockReturnValueOnce(new Promise((_, reject) => { rejectSession = reject; }));
    await act(async () => root.render(
      <CindyMakeSessionGate sessionId="cached-task" deviceId="device-a" ownsSessionSubscription>
        <span>Composer</span>
      </CindyMakeSessionGate>,
    ));
    expect(container.textContent).toBe('Composer');
    expect(state.screenOptions).toEqual([]);

    await act(async () => rejectSession(Object.assign(new Error('[ACCESS_REVOKED] denied'), { code: 'ACCESS_REVOKED' })));
    expect(container.textContent).toContain('session.entry.missing');
    expect(state.screenOptions).toEqual([{ title: '', headerTitle: '', headerRight: undefined }]);
  });
});

it('ignores unrelated task updates while still enforcing own source changes', () => {
  state.sessions = [{ id: 'current', deviceLinkDeviceId: 'device-a', source: 'desktop' }];
  const commit = vi.fn();
  act(() => root.render(<Profiler id="entry" onRender={commit}>
    <CindyMakeSessionGate sessionId="current" deviceId="device-a"><span>Composer</span></CindyMakeSessionGate>
  </Profiler>));
  commit.mockClear();
  for (let index = 0; index < 10; index++) act(() => {
    state.sessions = [state.sessions[0]!, { id: `other-${index}`, deviceLinkDeviceId: 'device-a', source: 'desktop' }];
    state.listeners.forEach(listener => listener());
  });
  expect(commit).not.toHaveBeenCalled();
  expect(container.textContent).toBe('Composer');
  act(() => {
    state.sessions = [{ id: 'current', deviceLinkDeviceId: 'device-a', source: 'cindy-make' }];
    state.listeners.forEach(listener => listener());
  });
  expect(container.textContent).toBe('redirect:/');
  expect(commit).toHaveBeenCalled();
});

it('fetches the companion canonical session id before querying the gate when cache only knows the new home device', async () => {
  const resourceDeferred = deferred<{
    links: Array<{ rel: string; target: { kind: string; sessionId: string } }>;
    blocks: Array<{ id: string; primitive: string; data?: Record<string, unknown> }>;
  }>();
  state.getRemoteResource.mockReturnValueOnce(resourceDeferred.promise);
  state.maker.getSession.mockResolvedValue({ id: 'new-main', source: 'bot' });

  function EntryFlow() {
    const [resolvedSessionId, setResolvedSessionId] = useState<string | null>(null);
    if (!resolvedSessionId) {
      return createElement(CompanionHomeEntryResolver, {
        deviceId: 'new-mini',
        deviceName: 'New Mini',
        botId: 'bot-1',
        onResolved: setResolvedSessionId,
      });
    }
    return (
      <CindyMakeSessionGate sessionId={resolvedSessionId} deviceId="new-mini" ownsSessionSubscription>
        <span>{`Mounted:${resolvedSessionId}`}</span>
      </CindyMakeSessionGate>
    );
  }

  await act(async () => root.render(createElement(EntryFlow)));
  expect(state.openLink).toHaveBeenCalledWith('new-mini');
  expect(state.getRemoteResource).toHaveBeenCalledWith(
    state.invoke,
    { deviceId: 'new-mini', deviceName: 'New Mini' },
    { collectionId: 'teammates', id: 'bot-1', kind: 'bot' },
    undefined,
  );
  expect(state.maker.getSession).not.toHaveBeenCalled();
  expect(container.textContent).toContain('session.entry.loading');

  await act(async () => resourceDeferred.resolve({
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'new-main' } }],
    blocks: [],
  }));
  expect(state.maker.getSession).toHaveBeenCalledTimes(1);
  expect(state.maker.getSession).toHaveBeenCalledWith('new-main');
  expect(container.textContent).toBe('Mounted:new-main');
});

it('keeps an unverified old session id out of the gate on CHANNEL_NOT_ALLOWED and resolves after retry', async () => {
  state.getRemoteResource
    .mockRejectedValueOnce(new Error('temporary disconnect'))
    .mockRejectedValueOnce(Object.assign(new Error('[CHANNEL_NOT_ALLOWED] unsupported'), { code: 'CHANNEL_NOT_ALLOWED' }))
    .mockResolvedValueOnce({
      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'new-main' } }],
      blocks: [],
    });
  state.maker.getSession.mockResolvedValue({ id: 'new-main', source: 'bot' });

  function EntryFlow() {
    const [resolvedSessionId, setResolvedSessionId] = useState<string | null>(null);
    if (!resolvedSessionId) {
      return createElement(CompanionHomeEntryResolver, {
        deviceId: 'new-mini',
        deviceName: 'New Mini',
        botId: 'bot-1',
        onResolved: setResolvedSessionId,
      });
    }
    return (
      <CindyMakeSessionGate sessionId={resolvedSessionId} deviceId="new-mini" ownsSessionSubscription>
        <span>{`Mounted:${resolvedSessionId}`}</span>
      </CindyMakeSessionGate>
    );
  }

  await act(async () => root.render(createElement(EntryFlow)));
  expect(state.cloudHomeEnabled).toContain(true);
  expect(container.textContent).toContain('session.entry.failed');
  expect(state.maker.getSession).not.toHaveBeenCalled();

  const firstRetry = container.querySelector('[data-testid="session.entryRetry"]') as HTMLButtonElement | null;
  expect(firstRetry).not.toBeNull();
  await act(async () => firstRetry!.click());
  expect(state.refreshCloudHome).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('session.entry.missing');
  expect(state.maker.getSession).not.toHaveBeenCalled();

  const secondRetry = container.querySelector('[data-testid="session.entryRetry"]') as HTMLButtonElement | null;
  expect(secondRetry).not.toBeNull();
  await act(async () => secondRetry!.click());
  expect(state.maker.getSession).toHaveBeenCalledTimes(1);
  expect(state.maker.getSession).toHaveBeenCalledWith('new-main');
  expect(container.textContent).toBe('Mounted:new-main');
});

it('keeps the drill-down entry when a moved companion is still waiting for invitation', async () => {
  state.getRemoteResource.mockResolvedValue({
    ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
    display: { title: 'Mimi' },
    links: [],
    blocks: [{ id: 'invitation', primitive: 'status', fallbackMarkdown: '', data: { stage: 'skills' } }],
    actions: [],
  });
  const onResolved = vi.fn();
  await act(async () => root.render(createElement(CompanionHomeEntryResolver, {
    deviceId: 'new-mini',
    deviceName: 'New Mini',
    botId: 'bot-1',
    sessionEntry: 'drillDown',
    taskListEntry: 'sidebar',
    onResolved,
  })));
  await act(async () => {});
  expect(onResolved).not.toHaveBeenCalled();
  expect(state.router.replace).toHaveBeenCalledExactlyOnceWith({
    pathname: '/resources/[collectionId]/[resourceId]',
    params: {
      collectionId: 'teammates',
      resourceId: 'bot-1',
      resourceKind: 'bot',
      deviceId: 'new-mini',
      deviceName: 'New Mini',
      sessionEntry: 'drillDown',
      taskListEntry: 'sidebar',
    },
  });
});
