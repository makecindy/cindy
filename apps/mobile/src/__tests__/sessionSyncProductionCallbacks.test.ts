import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRemoteSyncCoordinator, waitForCachedSubscription } from '@/device-link/remoteSyncTask';
import { createLowPriorityReadGate, type LatestReadHandle } from '@/device-link/lowPriorityReadGate';
import { createTransientTopicSubscriptionCoordinator } from '@/device-link/transientTopicSubscription';
import { SubscriptionAcknowledgements } from '@/device-link/subscriptionAcknowledgements';
import { runConnectionScopedSessionMetadataRead, runSessionPendingInteractionsSnapshotSingleFlight, waitForIndependentSnapshotReads } from '@/device-link/sessionSnapshotSingleFlight';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { createSessionMessageLifecycleController } from '@/session/sessionMessageLifecycle';
import { createAppForegroundStateController, type AppForegroundListener } from '@/platform/appForegroundState';
import { EMPTY_INPUT_PROJECTION } from '@/session/inputProjection';
import type { InputProjection, PendingInteraction, RemoteSession } from '@/session/types';
import { isExplicitRemoteNotFoundError } from '@/session/newSessionWorktree';
import { buildRemoteHistoryFreshnessKey } from '@/session/remoteHistoryViews';
import { readReplacementCoveringSends, syncSessionMessageWindow } from '@/session/sessionMessageWindowSync';
import { shouldClearOperationErrorAfterSync } from '@/session/sessionSyncErrorRecovery';
import { createLatestWriteGuard } from '@/session/swipeRowRegistry';
import { SESSION_CONTROL_FIELDS, SESSION_MODEL_SELECTION_FIELDS } from '@/session/sessionModelSwitchControl';
import { resolveEffectiveConnectionError } from '@/components/connectionBannerVisibility';
import {
  bridgeLatestMessagePage,
  hasOlderMessagesAfterReopen,
  shouldKeepOlderMessagesAffordance,
} from '@/session/messagePaging';
import { isTransientRemoteError } from '@/device-link/remoteRetry';
import { sessionOpenFor } from '@/debug/sessionOpen';
import { HistoryViewController, historyViewEndMs, isHistoryViewUnavailable, projectHistoryView } from '@cindy/maker-shared/message-window';
import { SESSION_SYNC_CHANNEL } from '@cindy/device-link';
import { callbackExpression } from './fixtures/callbackExpression';

vi.mock('react-native', () => ({ AppState: { currentState: 'unknown' } }));

const source = ts.createSourceFile('screen.tsx', readFileSync(
  resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const compiledCallbacks = new Map<string, string>();
function pageCallback(name: string, bindings: Record<string, unknown>): (...args: any[]) => Promise<void> {
  const cached = compiledCallbacks.get(name);
  if (cached) return new Function(...Object.keys(bindings), `${cached}\nreturn callback;`)(...Object.values(bindings));
  let expression: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) {
      expression = callbackExpression(node.initializer) ?? expression;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'useEffect') {
      const callback = node.arguments[0];
      if (callback && ts.isFunctionExpression(callback) && callback.name?.text === name) expression = callback;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!expression) throw new Error(`Missing production callback ${name}`);
  const compiled = ts.transpileModule(`const callback = ${expression.getText(source)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  compiledCallbacks.set(name, compiled);
  return new Function(...Object.keys(bindings), `${compiled}\nreturn callback;`)(...Object.values(bindings));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function historyAvailable(status: string, presence: boolean | null, sideChatPending = false): boolean {
  let expression: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'remoteHistoryAvailable') {
      expression = node.initializer;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!expression) throw new Error('Missing production history availability gate');
  return new Function('status', 'getPresenceAvailability', 'deviceId', 'sideChatPending',
    `return ${expression.getText(source)};`)(status, () => presence, 'd1', sideChatPending);
}
const tick = () => new Promise((done) => setTimeout(done, 0));
afterEach(() => vi.useRealTimers());
const session = { id: 's1', updatedAt: '2026-09-06T00:00:00Z', _count: { messages: 100 } };
const page = {
  messages: [{ id: 'm1' }] as { id: string; clientId?: string }[], limit: 1, reducedByPayloadTooLarge: false,
};

function fixture(reopen = false, remoteHistoryAvailable = true) {
  const state = {
    rows: reopen ? [{ id: 'cached', clientId: 'cached' }] : [] as { id: string; clientId?: string }[],
    older: false, loading: false, historyLoading: false,
    syncError: null as string | null, historyError: null as string | null,
    operation: null as { message: string } | null,
    hold: { deviceId: 'd1', error: null } as { deviceId: string; error: string | null } | null,
    synced: null as number | null, readAck: null as string | null,
  };
  const operationErrorRef = { current: state.operation };
  const setError = vi.fn((message: string | null) => {
    state.operation = message === null ? null : { message };
    operationErrorRef.current = state.operation;
  });
  const store = {
    captureSessionMessageAuthority: () => ({ generation: 1 }),
    trackMessageReplacement: remoteSessionStore.trackMessageReplacement,
    isSessionMessageAuthorityCurrent: () => true,
    upsertDeviceSession: vi.fn(),
    getSessionDeviceId: vi.fn((): string | undefined => undefined),
    getMessages: () => state.rows,
    getSessions: () => reopen ? [session] : [],
    captureActiveSessionSnapshotEpoch: () => 0,
    captureInputProjectionAuthorityEpoch: () => 0,
    syncPendingInteractions: remoteSessionStore.syncPendingInteractions.bind(remoteSessionStore),
    isSessionMessageWindowSynced: vi.fn(() => false),
    setMessages: vi.fn((_id, rows) => { state.rows = rows; }),
    setLatestMessageWindow: vi.fn((_id, rows) => { state.rows = rows; }),
    latestMessageWindowNeedsBridge: vi.fn(() => false),
    markSessionMessagesSynced: vi.fn(),
    setInputProjectionIfCurrent: vi.fn(),
    setActiveSessionSnapshots: vi.fn(),
    mergeEarlierMessages: vi.fn((_id, rows) => { state.rows = [...rows, ...state.rows]; return true; }),
  };
  const maker = {
    getSession: vi.fn(async () => session),
    listMessages: vi.fn(async () => page),
    input: { getProjection: vi.fn(async () => ({})) },
    getPendingInteractions: vi.fn(async (): Promise<PendingInteraction[]> => []),
    listActiveSessions: vi.fn(async () => []),
  };
  const leavingMissingSession = { current: false };
  const isRestoringSession = vi.fn(() => false);
  const bindings = {
    leavingMissingSession, isExplicitRemoteNotFoundError, isRestoringSession, confirmRestoredSession: vi.fn(),
    returnFromMissingSession: vi.fn(() => { leavingMissingSession.current = isRestoringSession(); }),
    params: { resourceKind: '' }, readRouteParam: (value: string) => value, t: (key: string) => key,
    mobileDebugLog: vi.fn(), sessionOpenFor, historyViewEndMs, isTransientRemoteError,
    getMobileAuthOwner: () => ({ accountId: 'u1', accountKey: 'global:u1', generation: 1 }),
    buildRemoteHistoryFreshnessKey,
    remoteHistoryAvailable,
    deviceId: 'd1', deviceName: 'test', sessionId: 's1',
    historyView: { snapshot: { ready: false }, view: { refreshLatest: async (): Promise<unknown> => undefined, getSnapshot: (): { ready: boolean; error: unknown } => ({ ready: false, error: new Error('[CHANNEL_NOT_ALLOWED] legacy host') }) } },
    remoteSessionStore: store, sessionMetaWriteGuard: createLatestWriteGuard(), SESSION_CONTROL_FIELDS, SESSION_MODEL_SELECTION_FIELDS, maker, isHistoryViewUnavailable, shouldBlockSessionSync: () => false,
    readAckEpochRef: { current: 1 }, readAckGateGenRef: { current: 1 },
    messageReloadRevisionRef: { current: 0 }, completedMessageReloadRevisionRef: { current: 0 },
    sessionSubscriptionIdentityRef: { current: JSON.stringify(['d1', 's1', 1]) },
    createRemoteSyncReopenCoordinator: () => ({ captureVersion: () => 0 }),
    watchHistorySession: undefined as undefined | ((peer: string, id: string, ready: () => void) => () => void),
    beginTaskSync: vi.fn((_device: string, _session: string): LatestReadHandle | undefined => undefined),
    reopenLink: async () => undefined, openLink: async () => undefined,
    subscribe: async () => undefined,
    sessionsSubscriptionCoordinatorRef: { current: createTransientTopicSubscriptionCoordinator() },
    waitForCachedSubscription: (async () => undefined) as typeof waitForCachedSubscription,
    retryRemoteSyncRead: (_run: unknown, read: () => unknown) => read(),
    runConnectionScopedSessionMetadataRead, waitForIndependentSnapshotReads, syncSessionMessageWindow,
    readReplacementCoveringSends,
    runSessionProjectionSnapshotSingleFlight: (_scope: unknown, _epoch: unknown, read: () => unknown) => read(),
    runSessionPendingInteractionsSnapshotSingleFlight,
    runSessionMessagesSnapshotSingleFlight: (_scope: unknown, _limit: unknown, _fence: unknown, read: () => unknown) => read(),
    listMessagesWithPayloadRetry: (read: (limit: number) => unknown) => read(20),
    withTransientRemoteRetry: (read: () => unknown) => read(),
    REOPEN_MESSAGE_WINDOW_LIMITS: [20],
    getSubscriptionIdentity: (): number | null => null, notificationResponse: null as string | null,
    syncedNotificationResponseRef: { current: null },
    shouldKeepOlderMessagesAffordance, hasOlderMessagesAfterReopen,
    bridgeLatestMessagePage,
    messageWindowReconciledRef: { current: false },
    setHasOlderMessages: (value: boolean) => { state.older = value; },
    setLoading: (value: boolean) => { state.loading = value; },
    setSyncError: (value: string | null) => { state.syncError = value; },
    setError, operationErrorRef, shouldClearOperationErrorAfterSync,
    setOutboxTransportHold: (update: (value: typeof state.hold) => typeof state.hold) => { state.hold = update(state.hold); },
    latchOutboxTransportHold: (error: string) => { state.hold = { deviceId: 'd1', error }; },
    setLastSyncedAt: (value: number) => { state.synced = value; },
    setMessageHistoryRead: vi.fn(),
    setContentSyncedKey: vi.fn(), contentRecoveryKeyRef: { current: null as string | null },
    setSessionMetadataSyncedKey: vi.fn(),
    setReadAckSyncedKey: (value: string) => { state.readAck = value; },
    formatRemoteError: (error: Error) => error.message,
    isScheduleDetail: false, loadingEarlier: false, hasOlderMessages: true,
    oldestLoadedMessageCursor: 'before-m1', abandonInFlightBackfill: vi.fn(), exitQuestionReading: vi.fn(),
    historyRequestSeqRef: { current: 0 }, historyRequestInFlightRef: { current: null as number | null },
    setLoadingEarlier: (value: boolean) => { state.historyLoading = value; },
    setHistoryError: (value: string | null) => { state.historyError = value; },
  };
  const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', bindings));
  coordinator.setContext('d1:s1:1');
  return { state, maker, store, bindings, coordinator, setError,
    sync: () => coordinator.request({ reason: 'manual' }),
    earlier: pageCallback('loadEarlierMessages', bindings),
  };
}

function mountDetail(initial: 'unknown' | 'active' | 'background') {
  const f = fixture(true, false);
  const lifecycle = createSessionMessageLifecycleController();
  const listeners = new Set<AppForegroundListener>();
  let raw = initial;
  const foreground = createAppForegroundStateController({
    getRawState: () => raw,
    addRawListener: listener => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
    readNativeForegroundState: async () => null,
  });
  Object.assign(f.store, {
    enterSessionMessageDetail: lifecycle.enter, leaveSessionMessageDetail: lifecycle.leave,
    captureSessionMessageAuthority: lifecycle.capture, isSessionMessageAuthorityCurrent: lifecycle.canCommit,
  });
  let focus!: () => () => void;
  let subscribe!: () => () => void;
  let revision = 0;
  let active: boolean | undefined;
  const setActive = vi.fn();
  const { completedMessageReloadRevisionRef: _completedRef, messageReloadRevisionRef: _reloadRef, ...mountBindings } = f.bindings;
  const hooks = {
    ...mountBindings, focusRecoverySession: () => () => {}, findRemoteHistoryView: () => ({ setActive }),
    getEffectiveAppState: foreground.getEffectiveState, subscribeAppForegroundState: foreground.subscribe,
    useCallback: (callback: unknown) => callback, useRef: (current: unknown) => ({ current }),
    useState: (value: boolean | number) => {
      if (typeof value === 'boolean') active = value;
      return [value, (next: boolean | ((current: number) => number)) => {
        if (typeof next === 'boolean') active = next;
        else revision = next(revision);
      }];
    },
    useFocusEffect: (effect: typeof focus) => { focus = effect; },
    useEffect: (effect: typeof subscribe) => { subscribe = effect; },
  };
  const start = source.text.indexOf('const messageAuthorityRef =');
  const end = source.text.indexOf('const auth = useAuth()', start);
  const body = ts.transpileModule(source.text.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const refs = new Function(...Object.keys(hooks),
    `${body}\nreturn { messageScreenFocusedRef, messageAppActiveRef };`)(...Object.values(hooks));
  return {
    ...f, focus, subscribe, lifecycle, setActive, refs,
    snapshot: () => ({ active, revision, visible: lifecycle.isVisible('s1') }),
    change(next: typeof raw) {
      raw = next;
      for (const listener of listeners) listener(next);
    },
  };
}

describe('production session recovery callbacks', () => {
  it.each(['unknown', 'background', 'active'] as const)('syncs a cached detail active at focus after rendering %s', async initial => {
    const f = mountDetail(initial);
    f.change('active');
    const blur = f.focus();
    expect(f.lifecycle.isVisible('s1')).toBe(true);
    const unsubscribe = f.subscribe();
    expect(f.snapshot()).toEqual({ active: true, visible: true, revision: 1 });
    await f.sync();
    expect(f.maker.listMessages).not.toHaveBeenCalled();
    expect(f.state.rows).toEqual([{ id: 'cached', clientId: 'cached' }]);
    const completed = { ...session, lastTurnEndedAt: Date.parse(session.updatedAt) };
    f.maker.getSession.mockResolvedValue(completed);
    f.bindings.remoteHistoryAvailable = true;
    f.bindings.getSubscriptionIdentity = () => 7;
    const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
    coordinator.setContext('d1:s1:online');
    const requestSync = vi.fn(coordinator.request);
    await pageCallback('syncAfterSubscription', {
      ...f.refs,
      appStateActive: f.snapshot().active,
      contentRecoveryKey: 'd1:s1:7',
      contentSyncedKey: null,
      recoveryLoadCommitRef: { current: false },
      remoteHistoryAvailable: f.bindings.remoteHistoryAvailable,
      sessionSyncBlocked: false,
      status: 'online',
      requestSync,
    })();
    expect(requestSync).toHaveBeenCalledTimes(1);
    await requestSync.mock.results[0].value;
    expect(f.maker.listMessages).toHaveBeenCalledTimes(1);
    expect(f.state.rows).toEqual(page.messages);
    expect(f.store.upsertDeviceSession).toHaveBeenCalledWith('d1', 'test', completed, undefined);
    expect(f.store.setActiveSessionSnapshots).toHaveBeenCalledWith('d1', [], 0);
    blur();
    unsubscribe();
  });

  it('rechecks foreground at subscription and revokes stale reads across background and blur', () => {
    const f = mountDetail('unknown');
    const blur = f.focus();
    f.change('active');
    const unsubscribe = f.subscribe();
    expect(f.snapshot()).toEqual({ active: true, visible: true, revision: 1 });
    expect(f.setActive).toHaveBeenCalledWith(true);
    const initial = f.lifecycle.capture('s1');
    f.change('background');
    expect(f.snapshot()).toEqual({ active: false, visible: false, revision: 1 });
    expect(f.setActive).toHaveBeenLastCalledWith(false);
    f.change('active');
    f.change('active');
    expect(f.snapshot()).toEqual({ active: true, visible: true, revision: 2 });
    expect(f.lifecycle.canCommit(initial)).toBe(false);
    const resumed = f.lifecycle.capture('s1');
    blur();
    f.change('background');
    f.change('active');
    expect(f.snapshot()).toEqual({ active: true, visible: false, revision: 2 });
    const leave = f.focus();
    expect(f.snapshot()).toEqual({ active: true, visible: true, revision: 3 });
    expect(f.lifecycle.canCommit(resumed)).toBe(false);
    leave();
    unsubscribe();
  });

  it('does not enter from a stale active render when focus lands in the background', () => {
    const f = mountDetail('active');
    f.change('background');
    const blur = f.focus();
    const unsubscribe = f.subscribe();
    expect(f.snapshot()).toEqual({ active: false, visible: false, revision: 0 });
    f.change('active');
    expect(f.snapshot()).toEqual({ active: true, visible: true, revision: 1 });
    blur();
    unsubscribe();
  });

  it('keeps a pushed question when detail and recovery share an older empty list', async () => {
    remoteSessionStore.clear();
    const f = fixture();
    const started = deferred<void>();
    const result = deferred<PendingInteraction[]>();
    f.maker.getPendingInteractions.mockImplementationOnce(() => {
      started.resolve();
      return result.promise;
    });
    const detail = f.sync();
    await started.promise;
    const duplicate = vi.fn(async () => []);
    const recovery = remoteSessionStore.syncPendingInteractions('s1', 'd1', version =>
      runSessionPendingInteractionsSnapshotSingleFlight(
        { deviceId: 'd1', sessionId: 's1', connectionEpoch: 1 }, version, duplicate,
      ), () => true, { finalizeStreaming: true });
    result.resolve([]);
    remoteSessionStore.applyRemotePush('d1', 'maker:interaction-request', {
      sessionId: 's1', request: { kind: 'ask_user_question', requestId: 'q' },
    });
    await Promise.all([detail, recovery]);
    expect(f.state.syncError).toBeNull();
    expect(duplicate).not.toHaveBeenCalled();
    expect(remoteSessionStore.getVisiblePendingInteractions('s1')).toMatchObject([{ request: { requestId: 'q' } }]);
    await f.sync();
    expect(f.maker.getPendingInteractions).toHaveBeenCalledTimes(2);
    expect(remoteSessionStore.getVisiblePendingInteractions('s1')).toEqual([]);
  });

  it('starts a fresh pending read after resolving a revision while an earlier read is in flight', async () => {
    remoteSessionStore.clear();
    const setup = (revision: number): PendingInteraction => ({
      request: { kind: 'plugin_setup', requestId: 'setup-1', revision },
    });
    remoteSessionStore.setPendingInteractions('s1', [setup(3)]);
    const f = fixture();
    const started = deferred<void>();
    const firstRead = deferred<PendingInteraction[]>();
    f.maker.getPendingInteractions.mockImplementationOnce(() => {
      started.resolve();
      return firstRead.promise;
    });
    const detail = f.sync();
    await started.promise;
    remoteSessionStore.markInteractionRevisionResolved('s1', 'setup-1', 3);
    expect(remoteSessionStore.getPendingInteractions('s1')).toEqual([]);
    const recoveryRead = vi.fn(async () => [setup(4)]);
    const recovery = remoteSessionStore.syncPendingInteractions('s1', 'd1', version =>
      runSessionPendingInteractionsSnapshotSingleFlight(
        { deviceId: 'd1', sessionId: 's1', connectionEpoch: 1 }, version, recoveryRead,
      ), () => true, { finalizeStreaming: true });
    firstRead.resolve([setup(3)]);
    await Promise.all([detail, recovery]);
    expect(recoveryRead).toHaveBeenCalledOnce();
    expect(remoteSessionStore.getPendingInteractions('s1')).toEqual([setup(4)]);
  });

  it.each([null, 'create-failed', 'enqueue-failed'] as const)(
    'loads existing host history after running creation transitions to %s', async status => {
      const f = fixture();
      const reads: Promise<unknown>[] = [];
      const bindings = {
        prevCreationStatusRef: { current: 'running' }, creationTask: status ? { status } : null,
        pendingHostCreationStatus: null,
        sessionId: 's1', deviceId: 'd1', setError: f.setError,
        load: () => reads.push(f.sync()),
        remoteHistoryAvailable: true, appStateActive: true,
        messageScreenFocusedRef: { current: true }, messageAppActiveRef: { current: true },
        recoveryLoadCommitRef: { current: false },
        connectionEpoch: 1,
        syncedConnectionEpochRef: { current: 1 },
        targetAvailableForDispatch: true as boolean | null,
        targetAvailableDeviceRef: { current: 'd1' as string | null },
        targetAvailableRef: { current: true as boolean | null },
        latchOutboxTransportHold: vi.fn(),
        setMessageReloadRevision: vi.fn(),
        getCurrentMobileOutboxRecords: () => [{ deviceId: 'd1', item: { sessionId: 's1' }, creation: {} }],
        mobileDurableOutbox: { update: async () => {} }, getMobileAuthOwner: () => 'owner',
        isMobileAuthOwnerCurrent: () => true, dismissNewSessionCreation: vi.fn(),
      };
      await pageCallback('syncAfterCreationTransition', bindings)();
      await Promise.resolve();
      await Promise.all(reads);
      expect(f.state.rows).toEqual(status === 'create-failed' ? [] : page.messages);
      expect(f.maker.getSession).toHaveBeenCalledTimes(status === 'create-failed' ? 0 : 1);
    },
  );

  it('defers reload after transient task dismissal until pending host creation succeeds', async () => {
    const f = fixture();
    const reads: Promise<unknown>[] = [];
    const prevCreationStatusRef = { current: 'running' as string | null };
    const run = (pendingHostCreationStatus: 'running' | 'create-failed' | null) => pageCallback('syncAfterCreationTransition', {
      prevCreationStatusRef, creationTask: null, pendingHostCreationStatus,
      sessionId: 's1', deviceId: 'd1', setError: f.setError,
      load: () => reads.push(f.sync()),
      remoteHistoryAvailable: true, appStateActive: true,
      messageScreenFocusedRef: { current: true }, messageAppActiveRef: { current: true },
      recoveryLoadCommitRef: { current: false },
      connectionEpoch: 1,
      syncedConnectionEpochRef: { current: 1 },
      targetAvailableForDispatch: true as boolean | null,
      targetAvailableDeviceRef: { current: 'd1' as string | null },
      targetAvailableRef: { current: true as boolean | null },
      latchOutboxTransportHold: vi.fn(),
      setMessageReloadRevision: vi.fn(),
      getCurrentMobileOutboxRecords: () => [],
      mobileDurableOutbox: { update: async () => {} }, getMobileAuthOwner: () => 'owner',
      isMobileAuthOwnerCurrent: () => true, dismissNewSessionCreation: vi.fn(),
    })();
    await run('running');
    await Promise.all(reads);
    expect(f.maker.getSession).not.toHaveBeenCalled();
    await run('create-failed');
    await Promise.all(reads);
    expect(f.maker.getSession).not.toHaveBeenCalled();
    await run('running');
    await run(null);
    await Promise.all(reads);
    expect(f.maker.getSession).toHaveBeenCalledTimes(1);
    expect(f.state.rows).toEqual(page.messages);
  });

  it.each([
    { signal: 'ready-loading', ack: false }, { signal: 'early-failure', ack: false }, { signal: 'peer-reset', ack: false },
    { signal: 'ready-during-open', ack: false }, { signal: 'ready-during-open', ack: true },
    { signal: 'slow-open', ack: false }, { signal: 'slow-open', ack: true },
    { signal: 'active', ack: true }, { signal: 'active', ack: false },
    { signal: 'sent', ack: true }, { signal: 'sent', ack: false },
    { signal: 'quick', ack: true }, { signal: 'same', ack: true }, { signal: 'invalid', ack: true }, { signal: 'metadata', ack: true },
  ])('rechecks stale history during slow recovery or with evidence of a newer message ($signal, ack=$ack)', async ({ signal, ack }) => {
    vi.useFakeTimers();
    const f = fixture(true);
    const start = Date.parse(session.updatedAt) + 5000;
    const loading = signal === 'ready-loading';
    const failure = signal === 'early-failure' || signal === 'peer-reset';
    const duringOpen = signal === 'ready-during-open' || loading || failure;
    const slowOpen = signal === 'slow-open' || duringOpen;
    const unsubscribe = vi.fn();
    if (duringOpen) f.bindings.watchHistorySession = (_peer, _id, ready) => {
      setTimeout(() => { ready(); ready(); }, 400);
      return unsubscribe;
    };
    if (slowOpen) f.bindings.openLink = () => new Promise<undefined>(done => setTimeout(() => done(undefined), 25_000));
    const early = signal === 'active' || signal === 'sent' || slowOpen;
    const sentTimes: Record<string, string> = {
      sent: new Date(start).toISOString(), quick: new Date(start).toISOString(), same: session.updatedAt, invalid: 'unknown',
    };
    f.store.getSessions = () => [{
      ...session, updatedAt: new Date(start).toISOString(), userSendAt: sentTimes[signal],
      activeTurnStartedAt: signal === 'active' ? start : null,
    }];
    const read = vi.fn(async () => ({ version: 1 as const, items: projectHistoryView([
      { id: 'new', clientId: 'new', role: 'user', content: 'new', createdAt: new Date(start).toISOString() },
    ], false), hasMore: false, nextCursor: null }));
    const view = new HistoryViewController({ page: read, refreshOnResume: false,
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    await view.restoreCachedView(async () => ({
      ...view.getSnapshot(), ready: true, items: projectHistoryView([
        { id: 'old', clientId: 'old', role: 'user', content: 'old', createdAt: session.updatedAt },
      ], false),
    }));
    if (failure) read.mockRejectedValueOnce(signal === 'peer-reset'
      ? Object.assign(new Error('session closed'), { code: 'PEER_RESET' })
      : new Error('[INVOKE_TIMEOUT] page'));
    if (loading) {
      const snapshot = view.getSnapshot;
      let busy = true;
      vi.spyOn(view, 'getSnapshot').mockImplementation(() => ({ ...snapshot(), loading: busy }));
      vi.spyOn(view, 'subscribe').mockImplementation(listener => {
        const timer = setTimeout(() => { busy = false; listener(); }, 250);
        return () => clearTimeout(timer);
      });
    }
    f.bindings.historyView.view = view;
    let identity: number | null = null;
    f.bindings.waitForCachedSubscription = waitForCachedSubscription;
    f.bindings.getSubscriptionIdentity = () => identity;
    const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
    coordinator.setContext('d1:s1:open');
    const refresh = coordinator.request({ reason: 'passive-refresh' });
    if (duringOpen) {
      await vi.advanceTimersByTimeAsync(400);
      if (loading) {
        expect(read).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(250);
      }
      expect(read).toHaveBeenCalledOnce();
      if (failure) expect(view.getSnapshot().error).toBeTruthy();
      else expect(historyViewEndMs(view.getSnapshot())).toBe(start);
      expect(unsubscribe).not.toHaveBeenCalled();
    }
    await vi.advanceTimersByTimeAsync(duringOpen ? 24_800 : slowOpen ? 25_200 : 200);
    if (duringOpen) expect(unsubscribe).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(signal === 'active' || duringOpen ? 1 : 0);
    if (signal !== 'quick') await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(early ? 1 : 0);
    expect(historyViewEndMs(view.getSnapshot())).toBe(early && !failure ? start : Date.parse(session.updatedAt));
    expect(f.maker.getSession).not.toHaveBeenCalled();
    expect(f.state.readAck).toBeNull();
    if (ack) identity = 12;
    await vi.advanceTimersByTimeAsync(2000);
    await refresh;
    expect(read).toHaveBeenCalledTimes((early && ack) || failure ? 2 : 1);
    expect(f.bindings.setContentSyncedKey).toHaveBeenCalledWith(ack ? JSON.stringify(['d1', 's1', 1, 12]) : null);
  });

  it.each([
    { openMs: 8_000, ackMs: 1_200, replyMs: 1_250, cellular: false },
    { openMs: 12_000, ackMs: 1_200, replyMs: 1_250, cellular: false },
    { openMs: 14_000, ackMs: 1_200, replyMs: 1_250, cellular: true },
    { openMs: 8_000, ackMs: 3_500, replyMs: 1_250, cellular: false },
    { openMs: 0, ackMs: 12_000, replyMs: 10_000, cellular: false },
  ])('keeps lists behind the committed page through a $openMs ms open and $ackMs ms ACK', async ({ openMs, ackMs, replyMs, cellular }) => {
    vi.useFakeTimers();
    const gate = createLowPriorityReadGate();
    const f = fixture(true);
    const start = vi.fn(async () => true);
    const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
    let opening = false;
    let ack = false;
    f.bindings.openLink = async () => { opening = true; await sleep(openMs); opening = false; };
    f.bindings.subscribe = async () => { await sleep(ackMs); ack = true; };
    f.bindings.getSubscriptionIdentity = () => ack ? 1 : null;
    f.bindings.waitForCachedSubscription = waitForCachedSubscription;
    f.bindings.beginTaskSync.mockImplementation(device => gate.beginTaskSync(device, () => true));
    f.maker.listMessages.mockImplementationOnce(async () => {
      const response = gate.captureLatestRead();
      response?.sending();
      await sleep(replyMs);
      response?.();
      return page;
    });
    const pending = deferred<PendingInteraction[]>();
    f.maker.getPendingInteractions.mockReturnValueOnce(pending.promise);
    const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
    coordinator.setContext('d1:s1:open');
    if (cellular) gate.beginCellularRecovery(() => true);
    gate.noteTaskFocus('d1', () => true, () => opening);
    const list = gate.run('pr', start, { deviceId: 'other', channel: 'git-context:pr-refs:list-all' });
    const sync = coordinator.request({ reason: 'passive-refresh' });
    try {
      await vi.advanceTimersByTimeAsync(openMs + Math.min(ackMs, 2_000) - 1);
      expect(f.maker.listMessages).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.maker.listMessages).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(replyMs + 249);
      expect(f.state.rows).toEqual(page.messages);
      expect(start).not.toHaveBeenCalled();
      expect(f.bindings.beginTaskSync).toHaveBeenCalledExactlyOnceWith('d1', 's1');
      await vi.advanceTimersByTimeAsync(1);
      expect(start).toHaveBeenCalledOnce();
      expect(f.state.synced).toBeNull();
    } finally {
      pending.resolve([]);
      await vi.advanceTimersByTimeAsync(45_000);
      await Promise.all([list, sync]);
      gate.dispose();
    }
  });

  it('waits for current detail ACK before the cached reconnect read', async () => {
    vi.useFakeTimers();
    const f = fixture(true);
    const acks = new SubscriptionAcknowledgements(() => {});
    const topics = ['sessions', 'session:s1'] as const;
    acks.set('d1', new Set(topics));
    acks.delete('d1');
    acks.set('d1', new Set(['sessions']));
    f.bindings.waitForCachedSubscription = waitForCachedSubscription;
    f.bindings.getSubscriptionIdentity = () => acks.identity('d1', topics);
    const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
    coordinator.setContext('d1:s1:reconnect');
    const sync = coordinator.request({ reason: 'connection' });
    await vi.advanceTimersByTimeAsync(500);
    expect(f.state.rows).toEqual([{ id: 'cached', clientId: 'cached' }]);
    expect(f.maker.listMessages).not.toHaveBeenCalled();
    acks.set('d1', new Set(topics));
    await vi.advanceTimersByTimeAsync(50);
    await sync;
    expect(f.maker.listMessages).toHaveBeenCalledTimes(1);
    expect(f.state.rows).toEqual(page.messages);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([null, true])('recovers cached history with an online relay and presence=%s', async (presence) => {
    const f = fixture(true, historyAvailable('online', presence));
    await f.sync();
    expect(f.maker.getSession).toHaveBeenCalledTimes(1);
    expect(f.maker.listMessages).toHaveBeenCalledTimes(1);
    expect(f.state.rows).toEqual(page.messages);
    expect(f.state.readAck).not.toBeNull();
  });

  it('keeps remote history reads paused until side chat creation is confirmed', async () => {
    const pending = fixture(false, historyAvailable('online', true, true));
    await pending.sync();
    await pending.earlier();
    expect(pending.maker.getSession).not.toHaveBeenCalled();
    expect(pending.maker.listMessages).not.toHaveBeenCalled();
    expect(pending.maker.input.getProjection).not.toHaveBeenCalled();

    const ready = fixture(false, historyAvailable('online', true, false));
    await ready.sync();
    expect(ready.maker.listMessages).toHaveBeenCalledOnce();
  });

  it.each([
    ['online', false], ['connecting', null], ['connecting', true],
    ['stopped', null], ['stopped', true],
  ] as const)('preserves cached history without remote reads when status=%s presence=%s', async (status, presence) => {
    const f = fixture(true, historyAvailable(status, presence));
    const rows = f.state.rows;
    await f.sync();
    await f.earlier();
    expect(f.state.rows).toBe(rows);
    expect(f.maker.getSession).not.toHaveBeenCalled();
    expect(f.maker.listMessages).not.toHaveBeenCalled();
    expect(f.state.readAck).toBeNull();
  });

  it('leaves a deleted restored task without publishing the missing-row error', async () => {
    const f = fixture();
    f.bindings.isRestoringSession.mockReturnValue(true);
    f.maker.getSession.mockRejectedValueOnce(new Error('[NOT_FOUND] task removed'));
    await f.sync();
    expect(f.bindings.returnFromMissingSession).toHaveBeenCalledOnce();
    expect(f.state.syncError).toBeNull();
    expect(f.store.upsertDeviceSession).not.toHaveBeenCalled();
  });
  it.each(['id', 'source', 'host'])('rejects a roster-linked task with the wrong %s before authorizing controls', async (mismatch) => {
    const f = fixture(); f.bindings.params.resourceKind = 'bot';
    f.maker.getSession.mockResolvedValue({ ...session, id: mismatch === 'id' ? 'other' : 's1', source: mismatch === 'source' ? 'manual' : 'bot' } as typeof session);
    if (mismatch === 'host') f.store.getSessionDeviceId.mockReturnValue('another-device');
    await expect(f.sync()).rejects.toThrow('devices.resources.noConversation');
    expect(f.store.upsertDeviceSession).not.toHaveBeenCalled();
    expect(f.bindings.setSessionMetadataSyncedKey).not.toHaveBeenCalled();
    expect(f.state.syncError).toContain('devices.resources.noConversation');
  });
  it('keeps cached rows offline without fetching metadata, projection, history or earlier pages', async () => {
    const f = fixture(true, false);
    const rows = f.state.rows;
    await f.sync();
    await f.earlier();
    expect(f.state.rows).toBe(rows);
    expect(f.state.loading).toBe(false);
    expect(f.maker.getSession).not.toHaveBeenCalled();
    expect(f.maker.listMessages).not.toHaveBeenCalled();
    expect(f.maker.input.getProjection).not.toHaveBeenCalled();
    expect(f.state.readAck).toBeNull();
  });
  it('reads after ACK when restored history is ready but the captured snapshot is not', async () => {
    const f = fixture(true);
    f.store.isSessionMessageWindowSynced.mockReturnValue(true);
    const read = vi.fn(async () => ({ version: 1 as const, items: [], hasMore: false, nextCursor: null }));
    const view = new HistoryViewController({ page: read,
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    await view.refresh();
    f.bindings.historyView.view = view;
    f.bindings.getSubscriptionIdentity = () => 7;
    const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
    coordinator.setContext('d1:s1:ack');
    await coordinator.request({ reason: 'subscription-acked' });
    expect(read).toHaveBeenCalledTimes(2);
    expect(f.state.synced).not.toBeNull();
  });

  it('waits for a page begun after subscription ACK even when an initial page is pending', async () => {
    const f = fixture();
    const pending = deferred<{ version: 1; items: []; hasMore: false; nextCursor: null }>();
    const read = vi.fn(async () => ({ version: 1 as const, items: [], hasMore: false, nextCursor: null }));
    read.mockImplementationOnce(() => pending.promise);
    const view = new HistoryViewController({ page: read,
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    const initial = view.refresh();
    f.bindings.historyView.view = view;
    f.bindings.getSubscriptionIdentity = () => 7;
    const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
    coordinator.setContext('d1:s1:ack');
    const recovery = coordinator.request({ reason: 'subscription-acked' });
    await tick();
    expect(read).toHaveBeenCalledTimes(1);
    pending.resolve({ version: 1, items: [], hasMore: false, nextCursor: null });
    await Promise.all([initial, recovery]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(f.state.synced).not.toBeNull();
  });

  it('commits raw history after a previously ready projection loses Host support', async () => {
    const f = fixture(true);
    const read = vi.fn(async () => ({ version: 1 as const, items: projectHistoryView([
      { id: 'old', clientId: 'old', role: 'user', content: 'old', createdAt: session.updatedAt },
    ], false), hasMore: false, nextCursor: null }));
    const view = new HistoryViewController({ page: read,
      details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    await view.refresh();
    f.bindings.historyView.snapshot.ready = true;
    f.bindings.historyView.view = view;
    read.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] downgraded Host'));
    const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
    coordinator.setContext('d1:s1:2');
    await coordinator.request({ reason: 'manual' });
    expect(view.getSnapshot().ready).toBe(false);
    expect(f.store.setLatestMessageWindow).toHaveBeenCalled();
    expect(f.state.rows).toEqual(page.messages);
    expect(f.store.markSessionMessagesSynced).toHaveBeenCalled();
  });
  it('reads before the latest page until it joins the verified window, then commits once', async () => {
    const f = fixture(true);
    f.store.latestMessageWindowNeedsBridge.mockReturnValueOnce(true).mockReturnValue(false);
    f.maker.listMessages
      .mockResolvedValueOnce({ ...page, messages: [{ id: 'm2', clientId: 'm2' }], limit: 1 })
      .mockResolvedValueOnce({ ...page, messages: [{ id: 'm1', clientId: 'm1' }], limit: 1 });
    await f.sync();
    expect(f.maker.listMessages.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { limit: 20 },
      { limit: 20, before: 'm2' },
    ]);
    expect(f.store.setLatestMessageWindow).toHaveBeenCalledTimes(1);
    expect(f.state.rows.map((row) => row.id)).toEqual(['m1', 'm2']);
  });

  it('does not commit an unbridged window when a bridge read fails', async () => {
    const f = fixture(true);
    const cached = f.state.rows;
    f.store.latestMessageWindowNeedsBridge.mockReturnValue(true);
    f.maker.listMessages
      .mockResolvedValueOnce({ ...page, messages: [{ id: 'm2', clientId: 'm2' }], limit: 1 })
      .mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'));
    await f.sync().catch(() => undefined);
    expect(f.store.setLatestMessageWindow).not.toHaveBeenCalled();
    expect(f.state.rows).toBe(cached);
    expect(f.state.syncError).not.toBeNull();
  });

  it('does not accept a ready history snapshot until a new tail page is committed', async () => {
    const f = fixture();
    f.bindings.historyView.view.getSnapshot = () => ({ ready: true, error: null });
    await f.sync();
    expect(f.maker.listMessages).toHaveBeenCalledOnce();
    expect(f.store.setMessages).not.toHaveBeenCalled();
    expect(f.store.setLatestMessageWindow).toHaveBeenCalledOnce();
    expect(f.store.markSessionMessagesSynced).toHaveBeenCalledOnce();
    expect(f.state.synced).not.toBeNull();
  });

  it('keeps a deletion received during a manual raw window read without a second request', async () => {
    const { coordinator, maker, store, state } = fixture();
    const kept = { id: 'kept', clientId: 'live' };
    maker.listMessages.mockImplementationOnce(async () => {
      remoteSessionStore.removeMessages('s1', ['deleted'], 'd1');
      return { ...page, messages: [{ id: 'old', clientId: 'deleted' }, kept] };
    });
    await coordinator.request({ reason: 'manual', replaceMessages: true });
    expect(maker.listMessages).toHaveBeenCalledOnce();
    expect(store.setMessages).toHaveBeenCalledOnce();
    expect(state.rows).toEqual([kept]);
  });

  it.each(['raw', 'outline'] as const)('confirms %s after replacing a ready cache with an old latest request pending', async (source) => {
    const { bindings, coordinator, maker, store } = fixture(true);
    const tailPage = { version: 1 as const, items: [], hasMore: false, nextCursor: null };
    const oldPage = deferred<typeof tailPage>();
    const currentPage = deferred<typeof tailPage>();
    const currentStarted = deferred<void>();
    const reset = deferred<void>();
    const read = vi.fn(() => { currentStarted.resolve(); return currentPage.promise; })
      .mockImplementationOnce(() => oldPage.promise);
    const view = new HistoryViewController({ page: read,
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const cached = { ...view.getSnapshot(), ready: true, readReceipt: { run: 'previous-run', order: 4 } };
    await view.restoreCachedView(async () => cached);
    const oldRead = view.refresh();
    bindings.historyView.view = view;
    const unsubscribe = view.subscribe(() => { if (!view.getSnapshot().ready) reset.resolve(); });
    const sync = coordinator.request({ reason: 'manual', replaceMessages: true });
    await reset.promise;
    unsubscribe();
    expect(view.getSnapshot().readReceipt).toBeUndefined();
    await view.restoreCachedView(async () => ({ ...cached, readReceipt: { run: 'other-cache-run', order: 9 } }));
    if (source === 'raw') view.setNetworkAvailable(false);
    oldPage.resolve(tailPage);
    await oldRead;
    expect(view.getSnapshot().readReceipt).toEqual({ run: 'other-cache-run', order: 9 });
    if (source === 'outline') {
      await currentStarted.promise;
      expect(bindings.setMessageHistoryRead).not.toHaveBeenCalled();
      currentPage.resolve(tailPage);
    }
    await sync;
    expect(bindings.setMessageHistoryRead).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source, synced: true }));
    expect(read).toHaveBeenCalledTimes(source === 'raw' ? 1 : 2);
    expect(maker.listMessages).toHaveBeenCalledTimes(source === 'raw' ? 1 : 0);
    expect(store.setMessages).toHaveBeenCalledTimes(source === 'raw' ? 1 : 0);
  });

  it('discards a latest page reset after continuous history resolves but before publish', async () => {
    const tailPage = { version: 1 as const, items: [], hasMore: false, nextCursor: null };
    const oldPage = deferred<typeof tailPage>();
    const newPage = deferred<typeof tailPage>();
    const view = new HistoryViewController({ page: vi.fn(() => newPage.promise).mockImplementationOnce(() => oldPage.promise),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
    const oldRead = view.refreshLatest();
    const reset = oldPage.promise.then(() => view.reset());
    oldPage.resolve(tailPage);
    await reset;
    expect(await oldRead).toBeUndefined();
    expect(view.getSnapshot().readReceipt).toBeUndefined();
    const currentRead = view.refreshLatest();
    newPage.resolve(tailPage);
    expect(await currentRead).toBe(view.getSnapshot().readReceipt);
    expect(view.getSnapshot().ready).toBe(true);
  });


  it('routes the visible history retry to pagination rather than full sync', () => {
    const values = new Map<string, ts.Expression>();
    const props = new Map<string, ts.Expression>();
    let onSync: ts.Expression | undefined;
    const find = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.initializer) values.set(node.name.getText(source), node.initializer);
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'ConnectionBanner') {
        for (const prop of node.attributes.properties) {
          if (ts.isJsxAttribute(prop) && prop.initializer && ts.isJsxExpression(prop.initializer) && prop.initializer.expression) {
            props.set(prop.name.getText(source), prop.initializer.expression);
          }
        }
        onSync = props.get('onSync');
      }
      ts.forEachChild(node, find);
    };
    find(source); if (!onSync) throw new Error('Missing banner retry');
    const loadEarlierReading = vi.fn(), requestSync = vi.fn(), retry = vi.fn();
    const run = new Function('bannerRetriesHistory', 'companionEntry', 'loadEarlierReading', 'requestSync', `return (${onSync.getText(source)})();`);
    run(true, { error: null, retry }, loadEarlierReading, requestSync);
    expect(loadEarlierReading).toHaveBeenCalledOnce(); expect(requestSync).not.toHaveBeenCalled(); expect(retry).not.toHaveBeenCalled();
    run(false, { error: 'lookup failed', retry }, loadEarlierReading, requestSync);
    expect(retry).toHaveBeenCalledOnce(); expect(requestSync).toHaveBeenCalledExactlyOnceWith({ reason: 'manual', replaceMessages: false });
    function evaluate(expression: ts.Expression | undefined, bindings: Record<string, unknown>) {
      if (!expression) throw new Error('Missing production banner expression');
      return new Function(...Object.keys(bindings), `return (${expression.getText(source)});`)(...Object.values(bindings));
    }
    for (const historyError of [null, 'earlier page failed']) {
      for (const connectionFailure of [null, 'connection failed']) {
        const connectionError = evaluate(values.get('connectionError'), { historyError, isDeviceAccessRevoked: false, syncError: connectionFailure, error: null, isDeviceUnresponsive: false, resolveEffectiveConnectionError });
        expect(connectionError).toBe(connectionFailure);
        const connectionRecoveryError = evaluate(values.get('connectionRecoveryError'), { companionEntry: { error: null }, activeOutboxTransportError: null, connectionError });
        const bannerError = evaluate(values.get('bannerError'), { connectionRecoveryError, historyError });
        const bannerRetriesHistory = evaluate(values.get('bannerRetriesHistory'), { connectionRecoveryError, historyError });
        expect(bannerError).toBe(connectionFailure ?? historyError);
        expect(bannerRetriesHistory).toBe(connectionFailure === null && historyError !== null);
        expect(evaluate(props.get('requestErrorAutoRecovering'), { bannerRetriesHistory })).toBe(bannerRetriesHistory ? false : undefined);
      }
    }
    for (const loading of [false, true]) for (const loadingEarlier of [false, true]) {
      expect(evaluate(props.get('loading'), { loading, loadingEarlier })).toBe(loading || loadingEarlier);
    }
  });

  it.each(['rebuild-first', 'sync-first', 'shared-task'] as const)(
    'coalesces foreground recovery and syncSession history reads into one RPC without raw fallback (%s)',
    async (mode) => {
      const f = fixture();
      const deviceId = mode === 'shared-task' ? 'shared-task:st-1' : 'd1';
      f.bindings.deviceId = deviceId;
      f.bindings.sessionSubscriptionIdentityRef.current = JSON.stringify([deviceId, 's1', 1]);
      f.bindings.getSubscriptionIdentity = () => 10;
      const tailPage = {
        version: 1 as const,
        items: [{
          type: 'messages' as const,
          key: 'm-1',
          messages: [{ id: '1', clientId: 'c1', sessionId: 's1', role: 'assistant' as const, content: 'fresh', createdAt: '2026-12-22T00:00:00Z' }],
        }],
        hasMore: false,
        nextCursor: null,
      };
      const inFlight = deferred<typeof tailPage>();
      const read = vi.fn(() => inFlight.promise);
      const view = new HistoryViewController({
        page: read,
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => undefined,
        refreshOnResume: false,
      });
      f.bindings.historyView.view = view;
      const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
      coordinator.setContext(`${deviceId}:s1:1`);
      const freshKey = buildRemoteHistoryFreshnessKey({
        ownerAccountKey: 'global:u1',
        ownerGeneration: 1,
        deviceId,
        sessionId: 's1',
        connectionEpoch: 1,
        subscriptionIdentity: 10,
      });

      let syncPromise: Promise<void>;
      let recoveryPromise: Promise<void>;
      if (mode === 'sync-first') {
        syncPromise = coordinator.request({ reason: 'passive-refresh', replaceMessages: false });
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
        recoveryPromise = view.refresh(false, freshKey);
      } else {
        recoveryPromise = view.refresh(false, freshKey);
        syncPromise = coordinator.request({ reason: 'subscription-acked', replaceMessages: false });
      }
      inFlight.resolve(tailPage);
      await Promise.all([recoveryPromise, syncPromise]);

      expect(read).toHaveBeenCalledTimes(1);
      expect(f.maker.listMessages).not.toHaveBeenCalled();
      expect(f.bindings.setMessageHistoryRead).toHaveBeenCalledWith(expect.objectContaining({ source: 'outline', synced: true }));
      expect(view.getSnapshot()).toMatchObject({ ready: true, stale: false, error: null });
    },
  );

  it('isolates single-party cancellation so cancelling syncSession does not fail a coalesced recovery read', async () => {
    const f = fixture();
    f.bindings.getSubscriptionIdentity = () => 10;
    const tailPage = { version: 1 as const, items: [], hasMore: false, nextCursor: null };
    const inFlight = deferred<typeof tailPage>();
    const read = vi.fn(() => inFlight.promise);
    const view = new HistoryViewController({
      page: read,
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
      refreshOnResume: false,
    });
    f.bindings.historyView.view = view;
    const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
    coordinator.setContext('d1:s1:1');
    const freshKey = buildRemoteHistoryFreshnessKey({
      ownerAccountKey: 'global:u1',
      ownerGeneration: 1,
      deviceId: 'd1',
      sessionId: 's1',
      connectionEpoch: 1,
      subscriptionIdentity: 10,
    });

    const recovery = view.refresh(false, freshKey);
    const sync = coordinator.request({ reason: 'passive-refresh', replaceMessages: false });
    coordinator.setContext('d1:s1:2');
    inFlight.resolve(tailPage);
    await Promise.all([recovery, sync]);

    expect(read).toHaveBeenCalledTimes(1);
    expect(view.getSnapshot()).toMatchObject({ ready: true, stale: false, error: null });
  });

  it.each(['manual', 'pushRefresh', 'replaceMessages', 'rewind-commit'] as const)(
    'exempts explicit force refresh (%s) from coalescing onto an older in-flight read',
    async (kind) => {
      const f = fixture();
      f.bindings.getSubscriptionIdentity = () => 10;
      if (kind === 'pushRefresh') f.bindings.notificationResponse = 'notif-1';
      const first = deferred<{ version: 1; items: []; hasMore: false; nextCursor: null }>();
      const second = deferred<{ version: 1; items: []; hasMore: false; nextCursor: null }>();
      const read = vi.fn()
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise);
      const view = new HistoryViewController({
        page: read,
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => undefined,
        refreshOnResume: false,
      });
      f.bindings.historyView.view = view;
      const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
      coordinator.setContext('d1:s1:1');
      const freshKey = buildRemoteHistoryFreshnessKey({
        ownerAccountKey: 'global:u1',
        ownerGeneration: 1,
        deviceId: 'd1',
        sessionId: 's1',
        connectionEpoch: 1,
        subscriptionIdentity: 10,
      });

      const recovery = view.refresh(false, freshKey);
      const forced = coordinator.request({
        reason: kind === 'manual' ? 'manual' : kind === 'rewind-commit' ? 'rewind-commit' : 'passive-refresh',
        replaceMessages: kind === 'replaceMessages' || kind === 'rewind-commit',
      });
      first.resolve({ version: 1, items: [], hasMore: false, nextCursor: null });
      await recovery;
      second.resolve({ version: 1, items: [], hasMore: false, nextCursor: null });
      await forced;

      expect(read).toHaveBeenCalledTimes(2);
      expect(f.maker.listMessages).not.toHaveBeenCalled();
    },
  );

  it('isolates owner identity, switching state, and revoked subscriptions in buildRemoteHistoryFreshnessKey', () => {
    const base = {
      ownerAccountKey: 'global:u1',
      ownerGeneration: 1,
      deviceId: 'shared-task:st-1',
      sessionId: 's1',
      connectionEpoch: 1,
      subscriptionIdentity: 10 as number | null,
    };
    const a = buildRemoteHistoryFreshnessKey(base);
    const otherOwner = buildRemoteHistoryFreshnessKey({ ...base, ownerAccountKey: 'global:u2' });
    const nextGen = buildRemoteHistoryFreshnessKey({ ...base, ownerGeneration: 2 });
    const nextEpoch = buildRemoteHistoryFreshnessKey({ ...base, connectionEpoch: 2 });
    const nextSub = buildRemoteHistoryFreshnessKey({ ...base, subscriptionIdentity: 11 });
    expect(typeof a).toBe('string');
    expect(a).not.toBe(otherOwner);
    expect(a).not.toBe(nextGen);
    expect(a).not.toBe(nextEpoch);
    expect(a).not.toBe(nextSub);
    expect(buildRemoteHistoryFreshnessKey({ ...base, ownerSwitching: true })).toBe(false);
    expect(buildRemoteHistoryFreshnessKey({ ...base, subscriptionIdentity: null })).toBe(false);
  });

  it.each([false, true])('keeps late history and pagination after projection rejects (reopen=%s)', async (reopen) => {
    const f = fixture(reopen);
    const history = deferred<typeof page>();
    f.maker.listMessages.mockReturnValue(history.promise);
    f.maker.input.getProjection.mockRejectedValue(new Error('[INVOKE_TIMEOUT] projection'));
    const result = f.sync();
    const rejected = expect(result).rejects.toThrow('projection');
    await tick();
    expect(f.state.loading).toBe(true);
    history.resolve(page);
    await rejected;
    expect(f.state.rows).toEqual(page.messages);
    expect(f.state.older).toBe(true);
    expect(f.state.syncError).toContain('projection');
    expect(f.state.readAck).toBeNull();
    expect(f.state.hold).not.toBeNull();
    f.maker.input.getProjection.mockResolvedValue({});
    await f.sync();
    expect(f.state.syncError).toBeNull();
    expect(f.state.hold).toBeNull();
    expect(f.state.readAck).toBe('s1:1');
  });

  it('shows a fetched cold page and its pagination even if metadata fails first', async () => {
    const f = fixture();
    const history = deferred<typeof page>();
    f.maker.listMessages.mockReturnValue(history.promise);
    f.maker.getSession.mockRejectedValue(new Error('[INVOKE_TIMEOUT] metadata'));
    const rejected = expect(f.sync()).rejects.toThrow('metadata');
    await tick();
    history.resolve(page);
    await rejected;
    expect(f.state.rows).toEqual(page.messages);
    expect(f.state.older).toBe(true);
    expect(f.store.markSessionMessagesSynced).not.toHaveBeenCalled();
  });

  it('publishes an unverified cached window replacement without waiting for metadata', async () => {
    vi.useFakeTimers();
    const f = fixture(true);
    const metadata = deferred<typeof session>();
    f.maker.getSession.mockReturnValueOnce(metadata.promise);
    const refresh = f.sync();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.state.rows).toEqual(page.messages);
    expect(f.state.readAck).toBeNull();
    expect(f.store.markSessionMessagesSynced).not.toHaveBeenCalled();
    metadata.resolve(session);
    await refresh;
    expect(f.maker.listMessages).toHaveBeenCalledOnce();
    expect(f.store.markSessionMessagesSynced).toHaveBeenCalledOnce();
  });

  it('restores pagination on unchanged reopen without waiting for a failed projection', async () => {
    const f = fixture(true);
    f.store.isSessionMessageWindowSynced.mockReturnValue(true);
    f.maker.input.getProjection.mockRejectedValue(new Error('[INVOKE_TIMEOUT] projection'));
    await expect(f.sync()).rejects.toThrow('projection');
    expect(f.state.older).toBe(true);
    expect(f.maker.listMessages).not.toHaveBeenCalled();
    expect(f.state.rows).toEqual([{ id: 'cached', clientId: 'cached' }]);
    expect(f.state.hold).not.toBeNull();
  });

  it('reports failed history without clearing the read-receipt barrier', async () => {
    const f = fixture();
    const error = new Error('history unavailable');
    f.maker.listMessages.mockRejectedValue(error);
    await expect(f.sync()).rejects.toBe(error);
    expect(f.bindings.mobileDebugLog).toHaveBeenCalledWith('debug', 'recovery', 'detail sync phase',
      expect.objectContaining({ phase: 'history', outcome: 'failed', connection: 1 }));
    expect(f.state.readAck).toBeNull();
    expect(f.state.hold).not.toBeNull();
  });

  it('retains early progressive display while control state is pending', async () => {
    const f = fixture();
    const projection = deferred<object>();
    f.maker.input.getProjection.mockReturnValue(projection.promise);
    const result = f.sync();
    await tick();
    expect(f.state.rows).toEqual(page.messages);
    expect(f.state.older).toBe(true);
    expect(f.state.hold).not.toBeNull();
    expect(f.state.readAck).toBeNull();
    projection.resolve({});
    await result;
    expect(f.state.hold).toBeNull();
  });

  it.each(['clear-old', 'keep-new-identical', 'keep-deterministic'])('clears operation errors by occurrence: %s', async (scenario) => {
    const f = fixture();
    const message = scenario === 'keep-deterministic' ? '[NOT_FOUND] item' : '[INVOKE_TIMEOUT] send';
    f.setError(message);
    const projection = deferred<object>();
    f.maker.input.getProjection.mockReturnValue(projection.promise);
    const result = f.sync();
    await tick();
    expect(f.state.operation?.message).toBe(message);
    if (scenario === 'keep-new-identical') f.setError(message);
    projection.resolve({});
    await result;
    expect(f.state.operation?.message ?? null).toBe(scenario === 'clear-old' ? null : message);
  });

  it('does not commit a late page after coordinator context changes', async () => {
    const f = fixture();
    const history = deferred<typeof page>();
    f.maker.listMessages.mockReturnValue(history.promise);
    const result = f.sync();
    await tick();
    f.coordinator.setContext('d1:s2:1');
    history.resolve(page);
    await result;
    await tick();
    expect(f.state.rows).toEqual([]);
    expect(f.state.readAck).toBeNull();
  });

  it('retries a failed page locally without changing sync/operation errors or the hold', async () => {
    const f = fixture();
    f.state.hold = null;
    f.setError('[NOT_FOUND] unrelated operation');
    f.maker.listMessages.mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] history'));
    await f.earlier();
    expect(f.state.historyError).toContain('history');
    expect(f.state.operation?.message).toContain('unrelated');
    expect(f.state.syncError).toBeNull();
    expect(f.state.hold).toBeNull();
    const retry = deferred<typeof page>();
    f.maker.listMessages.mockReturnValue(retry.promise);
    const result = f.earlier();
    await f.earlier();
    expect(f.state.historyLoading).toBe(true);
    expect(f.state.historyError).toContain('history');
    expect(f.maker.listMessages).toHaveBeenCalledTimes(2);
    retry.resolve(page);
    await result;
    expect(f.state.historyError).toBeNull();
    expect(f.state.historyLoading).toBe(false);
    expect(f.maker.getSession).not.toHaveBeenCalled();
    expect(f.maker.input.getProjection).not.toHaveBeenCalled();
    expect(f.maker.listMessages).toHaveBeenLastCalledWith('s1', { limit: 20, before: 'before-m1' });
  });

  describe('earlier pages of the history view', () => {
    const open = async () => {
      const f = fixture(true);
      const viewPage = (id: number, hasMore = true) => ({ version: 1 as const, hasMore, nextCursor: hasMore ? `m${id}` : null,
        items: projectHistoryView([{ id: `m${id}`, clientId: `m${id}`, role: 'user', content: `m${id}`,
          createdAt: new Date(Date.parse(session.updatedAt) + id * 1000).toISOString() }], false) });
      const read = vi.fn(async (before?: string) => before ? viewPage(1, false) : viewPage(2));
      const view = new HistoryViewController({ page: read, refreshOnResume: false,
        details: async () => ({ version: 1 as const, messages: [], hasMore: false, nextCursor: null }), expanded: async () => undefined });
      await view.refresh();
      const requestSync = vi.fn(async () => undefined);
      const earlier = pageCallback('loadEarlierMessages', { ...f.bindings, requestSync,
        historyView: { snapshot: view.getSnapshot(), view }, findRemoteHistoryView: () => view });
      return { f, read, view, requestSync, earlier };
    };

    it('keeps the loaded messages when the computer cannot page further back, and loads them on retry', async () => {
      const { f, read, view, requestSync, earlier } = await open();
      const loaded = view.getSnapshot().items;
      read.mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] History page would split tool context'));
      await earlier();
      expect(view.getSnapshot().items).toBe(loaded);
      expect(view.getSnapshot().ready).toBe(true);
      expect(f.state.historyError).toContain('UNSUPPORTED_CAPABILITY');
      expect(requestSync).not.toHaveBeenCalled();
      await earlier();
      expect(view.getSnapshot().items).toHaveLength(2);
      expect(f.state.historyError).toBeNull();
      expect(requestSync).not.toHaveBeenCalled();
    });

    it('switches to plain messages when the latest read finds the view unavailable', async () => {
      const { f, read, view, requestSync, earlier } = await open();
      read.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable'));
      const latest = view.refresh();
      await earlier();
      await latest;
      expect(f.state.historyError).toBeNull();
      expect(requestSync).toHaveBeenCalledExactlyOnceWith({ reason: 'manual', replaceMessages: true });
    });
  });

  it('does not let an old page failure clear a new request loading state', async () => {
    const f = fixture();
    const old = deferred<typeof page>();
    f.maker.listMessages.mockReturnValue(old.promise);
    const result = f.earlier();
    f.bindings.historyRequestSeqRef.current += 1;
    f.bindings.historyRequestInFlightRef.current = null;
    const next = deferred<typeof page>();
    f.maker.listMessages.mockReturnValue(next.promise);
    const newer = f.earlier();
    old.reject(new Error('[INVOKE_TIMEOUT] old page'));
    await result;
    expect(f.state.historyLoading).toBe(true);
    expect(f.state.historyError).toBeNull();
    next.resolve(page);
    await newer;
    expect(f.state.historyLoading).toBe(false);
    expect(f.store.mergeEarlierMessages).toHaveBeenCalledTimes(1);
  });

  it('fences stale in-flight getSession metadata against model writes started before or during metadata loading', async () => {
    const f = fixture();
    const pendingMeta = deferred<typeof session>();
    f.maker.getSession.mockReturnValueOnce(pendingMeta.promise);
    const run = f.sync();
    await tick();
    f.bindings.sessionMetaWriteGuard.begin('s1', ['model', 'providerId', 'modelGroupBinding']);
    pendingMeta.resolve(session);
    await run;
    expect(f.store.upsertDeviceSession).toHaveBeenCalledWith(
      'd1',
      'test',
      session,
      { preserveFields: ['model', 'providerId', 'modelGroupBinding'] },
    );

    f.store.upsertDeviceSession.mockClear();
    const writeGuard = f.bindings.sessionMetaWriteGuard.begin('s1', ['model', 'providerId', 'modelGroupBinding']);
    const overlappingMeta = deferred<typeof session>();
    f.maker.getSession.mockReturnValueOnce(overlappingMeta.promise);
    const overlappingRun = f.sync();
    await tick();
    writeGuard.markSettled();
    overlappingMeta.resolve(session);
    await overlappingRun;
    expect(f.store.upsertDeviceSession).toHaveBeenCalledWith(
      'd1',
      'test',
      session,
      { preserveFields: ['model', 'providerId', 'modelGroupBinding'] },
    );
  });

  it('invalidates keyed history reuse before consuming a resync-required pending refresh', () => {
    const invalidate = vi.fn();
    const consumePendingRefresh = vi.fn(() => true);
    const load = vi.fn();
    const refreshPendingHistory = pageCallback('refreshPendingHistory', {
      hasPendingRefresh: true,
      loading: false,
      deviceId: 'd1',
      sessionId: 's1',
      historyView: { view: { invalidate } },
      remoteSessionStore: { consumePendingRefresh },
      load,
    });

    refreshPendingHistory();

    expect(consumePendingRefresh).toHaveBeenCalledWith('s1');
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('fences stale in-flight getSession metadata against permission, plan mode, and extraDirs writes', async () => {
    const f = fixture();
    const pendingMeta = deferred<typeof session>();
    f.maker.getSession.mockReturnValueOnce(pendingMeta.promise);
    const run = f.sync();
    await tick();
    f.bindings.sessionMetaWriteGuard.begin('s1', ['permissionMode', 'planModeEnabled', 'extraDirs']).markSettled();
    pendingMeta.resolve(session);
    await run;
    expect(f.store.upsertDeviceSession).toHaveBeenCalledWith(
      'd1',
      'test',
      session,
      { preserveFields: ['permissionMode', 'planModeEnabled', 'extraDirs'] },
    );
  });

  it('keeps a task name that changes while its metadata is being read', async () => {
    const f = fixture();
    const pendingMeta = deferred<typeof session>();
    f.maker.getSession.mockReturnValueOnce(pendingMeta.promise);
    const run = f.sync();
    await tick();
    f.bindings.sessionMetaWriteGuard.advanceSnapshotFences('s1', ['title']);
    pendingMeta.resolve(session);
    await run;
    expect(f.store.upsertDeviceSession).toHaveBeenCalledWith('d1', 'test', session, { preserveFields: ['title'] });
  });

  it('applies consecutive setting changes at once, sends them in order, and keeps the later one when an earlier one fails', async () => {
    const { recoverOptimisticControlPatch } = await import('@/session/sessionModelSwitchControl');
    const store = await import('@/session/remoteSessionStore');
    const row = { ...session, id: 's-order', permissionMode: 'ask', planModeEnabled: false } as unknown as RemoteSession;
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('d-order', 'Mac', [row]);
    const shown = () => remoteSessionStore.getSessions().find((item) => item.id === 's-order');
    const firstWrite = deferred<void>();
    const sent: string[] = [];
    const maker = {
      getSession: vi.fn(async () => ({ ...row, permissionMode: 'ask' })),
      setPermissionMode: vi.fn(async (_id: string, mode: string) => { sent.push(mode); if (sent.length === 1) await firstWrite.promise; }),
      setPlanMode: vi.fn(async () => { sent.push('plan'); }),
    };
    const requestPostSettleModelSync = vi.fn();
    const bindings = () => ({
      ...store, canUseRemoteSessionControls: true, currentSession: shown(), deviceId: 'd-order', formatRemoteError: String, maker,
      outboxConnectionDispatchBlocked: false, recoverOptimisticControlPatch, requestPostSettleModelSync,
      sessionId: 's-order', setControlBusy: vi.fn(), setError: vi.fn(),
    });
    const change = (name: string, value: unknown) => pageCallback(name, {
      ...bindings(), planModeCapability: true, runControlAction: pageCallback('runControlAction', bindings()),
    })(value);
    change('selectSessionPermissionMode', 'acceptEdits');
    change('selectSessionPermissionMode', 'bypassPermissions');
    change('togglePlanMode', true);
    await tick();
    expect(shown()).toMatchObject({ permissionMode: 'bypassPermissions', planModeEnabled: true });
    expect(sent).toEqual(['acceptEdits']);
    const messageMaySend = store.whenSessionControlsWritten('s-order').then(() => { sent.push('message'); });
    firstWrite.reject(new Error('refused'));
    await messageMaySend;
    expect(sent).toEqual(['acceptEdits', 'bypassPermissions', 'plan', 'message']);
    expect(shown()).toMatchObject({ permissionMode: 'bypassPermissions', planModeEnabled: true });
    expect(requestPostSettleModelSync).toHaveBeenCalledWith('d-order', 's-order', ['permissionMode']);
    remoteSessionStore.clear();
  });

  it.each([
    ['resumeQueue', [], { queuePaused: false }],
    ['moveQueueItem', ['b', 'up'], { order: 'ba' }],
    ['steerQueueItem', [{ clientId: 'a' }], { steering: ['a'] }],
    ['clearQueueError', [], { error: null }],
    ['retryQueueErrorWithRecovery', [], { error: null }],
  ] as const)('%s changes the queue before the computer answers and restores it when refused', async (name, args, changed) => {
    const queue = await import('@/session/optimisticInputProjection');
    const shared = await import('@cindy/maker-shared/queue');
    const { buildQueueRowPresentation } = await import('@/session/inputProjection');
    const message = (clientId: string) => ({
      clientId, text: clientId, persistedContent: clientId, model: 'm', workingDir: '/work', createOpts: {}, chatMessage: { role: 'user' },
    });
    const before = {
      ...EMPTY_INPUT_PROJECTION, sessionId: 's-queue', queuePaused: true, error: 'failed', errorRetryText: 'again',
      pendingQueue: [message('a'), message('b')],
    } as unknown as InputProjection;
    remoteSessionStore.clear();
    remoteSessionStore.setInputProjection('s-queue', before);
    const shown = () => {
      const now = remoteSessionStore.getInputProjection('s-queue');
      return {
        queuePaused: now.queuePaused, error: now.error, steering: now.steeringQueueClientIds,
        order: now.pendingQueue.map((item) => item.clientId).join(''),
      };
    };
    const original = shown();
    expect(original.order).toBe('ab');
    const answer = deferred<InputProjection>();
    const refuse = vi.fn(() => answer.promise);
    const setError = vi.fn();
    const bindings = {
      ...queue, ...shared, buildQueueRowPresentation, currentRecoveryClientId: null, deviceId: 'd1', findErrorTailClientId: () => null,
      formatRemoteError: String, inputProjection: before, invalidateHistoryRecoveryNavigation: vi.fn(), invoke: vi.fn(),
      isHiddenPendingQueueClientId: () => false, isHistoryRecoveryPending: () => false, isInputHeldByHost: () => false,
      maker: { input: { resume: refuse, steer: refuse, clearError: refuse, retryLastError: refuse } }, messages: [], moveQueuedInput: refuse,
      outboxConnectionDispatchBlocked: false, prepareMobileQueuedSessionReferencesForSteer: async (item: unknown) => item,
      queueAvailabilityReason: null, queueBusy: false, remoteSessionStore, sessionId: 's-queue',
      sessionStopRequests: { cancel: vi.fn(), arriving: () => [], begin: vi.fn(), track: async (_target: unknown, run: () => unknown) => run() }, setError, setQueueBusy: vi.fn(), setQueueSelectedClientId: vi.fn(),
      setRetryHiddenTailClientId: vi.fn(), showTransientNotice: vi.fn(), t: (key: string) => key,
      trackSessionStart: (_id: string, _clientId: string, run: () => unknown) => run(),
    };
    const runOptimisticQueueAction = pageCallback('runOptimisticQueueAction', bindings);
    const clearFailureWhile = pageCallback('clearFailureWhile', { ...bindings, runOptimisticQueueAction });
    pageCallback(name, { ...bindings, runOptimisticQueueAction, clearFailureWhile })(...args);
    await tick();
    expect(shown()).toEqual({ ...original, ...changed });
    expect(refuse).toHaveBeenCalledOnce();
    answer.reject(new Error('offline'));
    await vi.waitFor(() => expect(setError).toHaveBeenCalledWith('Error: offline'));
    expect(shown()).toEqual(original);
    remoteSessionStore.clear();
  });

  it('does not overwrite a newer queue projection from the computer when an optimistic queue action is refused', async () => {
    const queue = await import('@/session/optimisticInputProjection');
    const message = (clientId: string) => ({
      clientId, text: clientId, persistedContent: clientId, model: 'm', workingDir: '/work', createOpts: {}, chatMessage: { role: 'user' },
    });
    const before = {
      ...EMPTY_INPUT_PROJECTION, sessionId: 's-stale', queuePaused: true, pendingQueue: [message('a')],
    } as unknown as InputProjection;
    remoteSessionStore.clear();
    remoteSessionStore.setInputProjection('s-stale', before);
    const answer = deferred<InputProjection>();
    const setError = vi.fn();
    const bindings = {
      deviceId: 'd1', formatRemoteError: String, outboxConnectionDispatchBlocked: false, queueBusy: false,
      remoteSessionStore, sessionId: 's-stale', setError, setQueueBusy: vi.fn(), applyProjectionIfCurrent: vi.fn(),
    };
    const run = pageCallback('runOptimisticQueueAction', bindings)({
      ...queue.resumedQueue(before), action: () => answer.promise,
    });
    await tick();
    expect(remoteSessionStore.getInputProjection('s-stale').queuePaused).toBe(false);
    remoteSessionStore.setInputProjection('s-stale', {
      ...before, queuePaused: false, pendingQueue: [message('a'), message('b')],
    });
    answer.reject(new Error('offline'));
    await run;
    expect(setError).toHaveBeenCalledWith('Error: offline');
    const shown = remoteSessionStore.getInputProjection('s-stale');
    expect(shown.queuePaused).toBe(false);
    expect(shown.pendingQueue.map((item) => item.clientId)).toEqual(['a', 'b']);
    remoteSessionStore.clear();
  });

  it('still rolls back a refused optimistic queue action after a terminal running event or local client withdrawal', async () => {
    const queue = await import('@/session/optimisticInputProjection');
    const message = (clientId: string) => ({
      clientId, text: clientId, persistedContent: clientId, model: 'm', workingDir: '/work', createOpts: {}, chatMessage: { role: 'user' },
    });
    const before = {
      ...EMPTY_INPUT_PROJECTION, sessionId: 's-term', queuePaused: true, pendingQueue: [message('a'), message('b')],
    } as unknown as InputProjection;
    remoteSessionStore.clear();
    remoteSessionStore.setInputProjection('s-term', before);
    const answer = deferred<InputProjection>();
    const setError = vi.fn();
    const bindings = {
      deviceId: 'd1', formatRemoteError: String, outboxConnectionDispatchBlocked: false, queueBusy: false,
      remoteSessionStore, sessionId: 's-term', setError, setQueueBusy: vi.fn(), applyProjectionIfCurrent: vi.fn(),
    };
    const run = pageCallback('runOptimisticQueueAction', bindings)({
      ...queue.resumedQueue(before), action: () => answer.promise,
    });
    await tick();
    expect(remoteSessionStore.getInputProjection('s-term').queuePaused).toBe(false);
    remoteSessionStore.setSessionRunning('s-term', false);
    remoteSessionStore.withdrawInputProjectionClientId('s-term', 'b');
    const afterWithdraw = remoteSessionStore.getInputProjection('s-term');
    remoteSessionStore.setInputProjectionOptimistically('s-term', {
      ...afterWithdraw,
      pendingQueue: [...afterWithdraw.pendingQueue, message('failed-send')],
    });
    const afterFailedSend = remoteSessionStore.getInputProjection('s-term');
    remoteSessionStore.setInputProjectionOptimistically('s-term', {
      ...afterFailedSend,
      pendingQueue: afterFailedSend.pendingQueue.filter((item) => item.clientId !== 'failed-send'),
    });
    answer.reject(new Error('rejected'));
    await run;
    expect(setError).toHaveBeenCalledWith('Error: rejected');
    const shown = remoteSessionStore.getInputProjection('s-term');
    expect(shown.queuePaused).toBe(true);
    expect(shown.pendingQueue.map((item) => item.clientId)).toEqual(['a']);
    remoteSessionStore.clear();
  });

  it('clears locallyRemovedQueueClientIds on failed deletion even when a newer projection skips rollback', async () => {
    const message = (clientId: string) => ({
      clientId, text: clientId, persistedContent: clientId, model: 'm', workingDir: '/work', createOpts: {}, chatMessage: { role: 'user' },
    });
    const before = {
      ...EMPTY_INPUT_PROJECTION, sessionId: 's-rm', pendingQueue: [message('a'), message('b')],
    } as unknown as InputProjection;
    remoteSessionStore.clear();
    remoteSessionStore.setInputProjection('s-rm', before);
    const answer = deferred<InputProjection>();
    let locallyRemoved = new Set<string>();
    const setLocallyRemovedQueueClientIds = (updater: (current: Set<string>) => Set<string>) => {
      locallyRemoved = updater(locallyRemoved);
    };
    const runOptimisticQueueAction = pageCallback('runOptimisticQueueAction', {
      deviceId: 'd1', formatRemoteError: String, outboxConnectionDispatchBlocked: false, queueBusy: false,
      remoteSessionStore, sessionId: 's-rm', setError: vi.fn(), setQueueBusy: vi.fn(), applyProjectionIfCurrent: vi.fn(),
    });
    const removeQueueItem = pageCallback('removeQueueItem', {
      remoteSessionStore, sessionId: 's-rm', setLocallyRemovedQueueClientIds,
      runQueueAction: vi.fn(), runOptimisticQueueAction,
      maker: { input: { remove: () => answer.promise } },
    });
    removeQueueItem('a');
    await tick();
    expect(locallyRemoved.has('a')).toBe(true);
    remoteSessionStore.setInputProjection('s-rm', {
      ...before, pendingQueue: [message('a'), message('b'), message('c')],
    });
    answer.reject(new Error('cannot delete'));
    await tick();
    expect(locallyRemoved.has('a')).toBe(false);
    expect(remoteSessionStore.getInputProjection('s-rm').pendingQueue.map((item) => item.clientId)).toEqual(['a', 'b', 'c']);
    remoteSessionStore.clear();
  });

  it('does not reinsert a queue item withdrawn while its deletion was in flight', async () => {
    const message = (clientId: string) => ({
      clientId, text: clientId, persistedContent: clientId, model: 'm', workingDir: '/work', createOpts: {}, chatMessage: { role: 'user' },
    });
    const before = {
      ...EMPTY_INPUT_PROJECTION, sessionId: 's-rm-wd', pendingQueue: [message('a'), message('b')],
    } as unknown as InputProjection;
    remoteSessionStore.clear();
    remoteSessionStore.setInputProjection('s-rm-wd', before);
    const answer = deferred<InputProjection>();
    let locallyRemoved = new Set<string>();
    const setLocallyRemovedQueueClientIds = (updater: (current: Set<string>) => Set<string>) => {
      locallyRemoved = updater(locallyRemoved);
    };
    const runOptimisticQueueAction = pageCallback('runOptimisticQueueAction', {
      deviceId: 'd1', formatRemoteError: String, outboxConnectionDispatchBlocked: false, queueBusy: false,
      remoteSessionStore, sessionId: 's-rm-wd', setError: vi.fn(), setQueueBusy: vi.fn(), applyProjectionIfCurrent: vi.fn(),
    });
    const removeQueueItem = pageCallback('removeQueueItem', {
      remoteSessionStore, sessionId: 's-rm-wd', setLocallyRemovedQueueClientIds,
      runQueueAction: vi.fn(), runOptimisticQueueAction,
      maker: { input: { remove: () => answer.promise } },
    });
    removeQueueItem('a');
    await tick();
    remoteSessionStore.withdrawInputProjectionClientId('s-rm-wd', 'a');
    answer.reject(new Error('already removed'));
    await tick();
    expect(locallyRemoved.has('a')).toBe(false);
    expect(remoteSessionStore.getInputProjection('s-rm-wd').pendingQueue.map((item) => item.clientId)).toEqual(['b']);
    remoteSessionStore.clear();
  });

  it('protects permission mode and plan mode writes against stale snapshots and recovers authoritative state on rejection', async () => {
    const {
      recoverOptimisticControlPatch,
      refreshAuthoritativeSessionModelState,
    } = await import('@/session/sessionModelSwitchControl');
    const {
      sessionMetaWriteGuard,
      sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    } = await import('@/session/remoteSessionStore');
    const baseRow: RemoteSession = {
      id: 's-perm',
      userId: 'u-1',
      title: 'Task',
      status: 'active',
      workingDir: '/work',
      workspaceKind: 'project',
      agentKind: 'codex',
      model: 'gpt-5.4',
      effort: 'medium',
      fastMode: false,
      createdAt: '2026-09-06T00:00:00Z',
      updatedAt: '2026-09-06T00:00:00Z',
      userSendAt: null,
      permissionMode: 'bypassPermissions',
      planModeEnabled: false,
      extraDirs: [],
    };
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('d-perm', 'Mac', [baseRow]);
    const setPerm = deferred<void>();
    const pendingPermRefetch = deferred<RemoteSession>();
    const maker = {
      setPermissionMode: vi.fn(() => setPerm.promise),
      setPlanMode: vi.fn<() => Promise<void>>(async () => undefined),
      getSession: vi.fn<() => Promise<RemoteSession>>(() => pendingPermRefetch.promise),
      getSessionAgentSwitchIntent: vi.fn(async () => null),
    };
    const setError = vi.fn();
    let busy = false;
    const baseBindings = {
      controlBusy: false,
      canUseRemoteSessionControls: true,
      setControlBusy: (next: boolean) => { busy = next; },
      outboxConnectionDispatchBlocked: false,
      setError,
      deviceId: 'd-perm',
      sessionId: 's-perm',
      currentSession: baseRow,
      maker,
      remoteSessionStore,
      sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
      sessionMetaWriteGuard,
      recoverOptimisticControlPatch,
      requestPostSettleModelSync: vi.fn((deviceId: string, sessionId: string, extraFields?: readonly string[]) => {
        remoteSessionStore.requestReseed(deviceId);
        void refreshAuthoritativeSessionModelState({
          deviceId,
          sessionId,
          maker,
          store: remoteSessionStore,
          guard: sessionMetaWriteGuard,
          pendingWrites: sessionPendingWrites,
          extraFields,
        });
      }),
      formatRemoteError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    };
    const runControlAction = pageCallback('runControlAction', baseBindings);
    const selectSessionPermissionMode = pageCallback('selectSessionPermissionMode', {
      currentSession: baseRow,
      maker,
      runControlAction,
      sessionId: 's-perm',
    });

    const epochBefore = remoteSessionStore.captureDeviceSessionListMutationEpoch('d-perm');
    selectSessionPermissionMode('acceptEdits');
    await tick();

    expect(busy).toBe(true);
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.permissionMode).toBe('acceptEdits');
    expect(remoteSessionStore.isDeviceSessionListMutationEpochCurrent('d-perm', epochBefore)).toBe(false);

    remoteSessionStore.setDeviceSessions('d-perm', 'Mac', [{ ...baseRow, permissionMode: 'bypassPermissions' }]);
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.permissionMode).toBe('acceptEdits');

    setPerm.reject(new Error('permission policy denied'));
    await vi.waitFor(() => {
      expect(busy).toBe(false);
    });
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.permissionMode).toBe('bypassPermissions');
    expect(setError).toHaveBeenCalledWith('permission policy denied');
    expect(maker.getSession).toHaveBeenCalledWith('s-perm');

    pendingPermRefetch.resolve({ ...baseRow, permissionMode: 'ask' });
    await vi.waitFor(() => {
      expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.permissionMode).toBe('ask');
    });

    const fallbackRow = { ...baseRow, permissionMode: 'ask' };
    const setPlan = deferred<void>();
    const pendingPlanRefetch = deferred<RemoteSession>();
    maker.setPlanMode.mockReturnValueOnce(setPlan.promise);
    maker.getSession.mockReturnValueOnce(pendingPlanRefetch.promise);
    const runPlan = pageCallback('runControlAction', { ...baseBindings, currentSession: fallbackRow });
    const togglePlanMode = pageCallback('togglePlanMode', {
      canUseRemoteSessionControls: true,
      currentSession: fallbackRow,
      maker,
      planModeCapability: true,
      prePlanPermissionModeRef: { current: null },
      runControlAction: runPlan,
      runtimeOptions: { permissionOptions: [{ id: 'ask' }, { id: 'plan' }] },
      sessionId: 's-perm',
    });
    togglePlanMode(true);
    await tick();
    expect(busy).toBe(true);
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.planModeEnabled).toBe(true);
    remoteSessionStore.setDeviceSessions('d-perm', 'Mac', [{ ...fallbackRow, planModeEnabled: false }]);
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.planModeEnabled).toBe(true);

    setPlan.reject(new Error('plan mode rejected'));
    await vi.waitFor(() => {
      expect(busy).toBe(false);
    });
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.planModeEnabled).toBe(false);
    expect(setError).toHaveBeenCalledWith('plan mode rejected');

    pendingPlanRefetch.resolve({ ...fallbackRow, planModeEnabled: true });
    await vi.waitFor(() => {
      expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.planModeEnabled).toBe(true);
    });

    const setLegacyPlan = deferred<void>();
    const pendingLegacyPlanRefetch = deferred<RemoteSession>();
    maker.setPermissionMode.mockReturnValueOnce(setLegacyPlan.promise);
    maker.getSession.mockReturnValueOnce(pendingLegacyPlanRefetch.promise);
    const runLegacyPlan = pageCallback('runControlAction', { ...baseBindings, currentSession: fallbackRow });
    const toggleLegacyPlan = pageCallback('togglePlanMode', {
      canUseRemoteSessionControls: true,
      currentSession: fallbackRow,
      maker,
      planModeCapability: false,
      prePlanPermissionModeRef: { current: null },
      runControlAction: runLegacyPlan,
      runtimeOptions: { permissionOptions: [{ id: 'ask' }, { id: 'plan' }] },
      sessionId: 's-perm',
    });
    toggleLegacyPlan(true);
    await tick();
    expect(busy).toBe(true);
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.permissionMode).toBe('plan');
    remoteSessionStore.setDeviceSessions('d-perm', 'Mac', [{ ...fallbackRow, permissionMode: 'ask' }]);
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.permissionMode).toBe('plan');

    setLegacyPlan.reject(new Error('legacy plan rejected'));
    await vi.waitFor(() => {
      expect(busy).toBe(false);
    });
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.permissionMode).toBe('ask');
    expect(setError).toHaveBeenCalledWith('legacy plan rejected');

    pendingLegacyPlanRefetch.resolve({ ...fallbackRow, permissionMode: 'plan' });
    await vi.waitFor(() => {
      expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.permissionMode).toBe('plan');
    });

    maker.getSession.mockClear();
    maker.setPermissionMode.mockResolvedValueOnce(undefined);
    const okRow = { ...fallbackRow, permissionMode: 'plan' };
    const runOk = pageCallback('runControlAction', { ...baseBindings, currentSession: okRow });
    const selectOk = pageCallback('selectSessionPermissionMode', {
      currentSession: okRow,
      maker,
      runControlAction: runOk,
      sessionId: 's-perm',
    });
    selectOk('default');
    await tick();
    expect(remoteSessionStore.getSessions().find((row) => row.id === 's-perm')?.permissionMode).toBe('default');
    expect(maker.getSession).not.toHaveBeenCalled();

    remoteSessionStore.clear();
  });
});

describe('destructive remote history pushes', () => {
  it.each(['clear', 'archive'])('retires old pages on %s without an unrelated activity event', async (operation) => {
    const context = readFileSync(resolve(process.cwd(), 'src/device-link/DeviceLinkContext.tsx'), 'utf8');
    const parsed = ts.createSourceFile('context.tsx', context, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const routeFunction = parsed.statements.find((node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === 'routeFrame');
    if (!routeFunction?.body) throw new Error('Missing production routeFrame body');
    const routeBody = routeFunction.body.getText(parsed).slice(1, -1);
    const historyStart = routeBody.indexOf('  const historySessionId =');
    if (historyStart < 0) throw new Error('Missing production history routing');
    const body = routeBody.slice(historyStart);
    const stale = { id: 'old', clientId: 'old', role: 'user', content: 'old', createdAt: '2026-09-08T00:00:00Z' };
    const oldPage = { version: 1 as const, items: projectHistoryView([stale], false), hasMore: false, nextCursor: null };
    let reads = 0;
    const view = new HistoryViewController({
      page: async () => ++reads === 1 ? oldPage
        : { ...oldPage, items: [] },
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => undefined,
    });
    const first = view.refresh();
    await first;
    let raw = [stale];
    const store = {
      applyRemotePush: vi.fn(() => { if (operation !== 'clear') raw = []; }),
      invalidateSessionMessageWindow: vi.fn(() => { raw = []; }),
    };
    const push = { channel: 'local-db:sessions:patched', payload: { sessionId: 's', patch: operation === 'clear'
      ? { clearedAt: '2026-09-08T01:00:00Z' } : { status: 'archived' } } };
    const compiled = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const route = new Function('push', 'env', 'findRemoteHistoryView', 'remoteSessionStore', 'remoteBotChangedListeners', 'SESSION_SYNC_CHANNEL', compiled);
    const changed = vi.fn();
    route(push, { src: 'device-a' }, (device: string, session: string) => device === 'device-a' && session === 's' ? view : undefined, store, [changed], SESSION_SYNC_CHANNEL);
    expect(changed).toHaveBeenCalledExactlyOnceWith('device-a', push.channel, push.payload);
    expect(raw).toEqual([]);
    expect(view.getSnapshot().items).toEqual([]);
    expect(view.getSnapshot().details.size).toBe(0);
    await first; await tick();
    expect(view.getSnapshot().items).toEqual([]);
    expect(view.isActive()).toBe(operation !== 'archive');
    if (operation === 'clear') expect(store.invalidateSessionMessageWindow).toHaveBeenCalledWith('s', 'device-a');
    view.setActive(false);
  });

  it('re-fetches instead of swallowing cold-start messages:created after in-flight coalescing and stays idle when dormant', async () => {
    vi.useFakeTimers();
    try {
      const context = readFileSync(resolve(process.cwd(), 'src/device-link/DeviceLinkContext.tsx'), 'utf8');
      const parsed = ts.createSourceFile('context.tsx', context, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const routeFunction = parsed.statements.find((node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) && node.name?.text === 'routeFrame');
      if (!routeFunction?.body) throw new Error('Missing production routeFrame body');
      const routeBody = routeFunction.body.getText(parsed).slice(1, -1);
      const historyStart = routeBody.indexOf('  const historySessionId =');
      if (historyStart < 0) throw new Error('Missing production history routing');
      const compiled = ts.transpileModule(routeBody.slice(historyStart), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
      const route = new Function(
        'push',
        'env',
        'findRemoteHistoryView',
        'remoteSessionStore',
        'BOT_DM_THREAD_ANCHOR_PREFIX',
        'remoteBotChangedListeners',
        'SESSION_SYNC_CHANNEL',
        compiled,
      );
      const oldMsg = { id: 'm1', clientId: 'm1', role: 'user', content: 'old', createdAt: '2026-09-08T00:00:00Z' };
      const liveMsg = { id: 'm2', clientId: 'm2', role: 'assistant', content: 'live', createdAt: '2026-09-08T00:00:05Z' };
      const oldPage = { version: 1 as const, items: projectHistoryView([oldMsg], false), hasMore: false, nextCursor: null };
      const freshPage = { version: 1 as const, items: projectHistoryView([oldMsg, liveMsg], false), hasMore: false, nextCursor: null };
      const createdPush = { channel: 'local-db:messages:created', payload: { sessionId: 's', message: liveMsg } };
      const store = { applyRemotePush: vi.fn(), invalidateSessionMessageWindow: vi.fn() };
      const freshKey = 'owner:1:device-a:s:1:10';
      const idsOf = (v: HistoryViewController<typeof oldMsg>) =>
        v.getSnapshot().items.flatMap((item) => item.type === 'messages' ? item.messages.map((m) => m.id) : []);
      const invokeRoute = (
        view: HistoryViewController<typeof oldMsg>,
        push: { channel: string; payload: unknown } = createdPush,
      ) => route(
        push,
        { src: 'device-a' },
        (device: string, session: string) => device === 'device-a' && session === 's' ? view : undefined,
        store,
        'bot-dm-thread:',
        [],
        SESSION_SYNC_CHANNEL,
      );

      const firstJoined = deferred<typeof oldPage>();
      const secondJoined = deferred<typeof freshPage>();
      const joinedPage = vi.fn()
        .mockImplementationOnce(() => firstJoined.promise)
        .mockImplementationOnce(() => secondJoined.promise);
      const joinedView = new HistoryViewController({
        page: joinedPage,
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => undefined,
      });
      const readOne = joinedView.refresh(false, freshKey);
      const readTwo = joinedView.refreshLatest(freshKey);
      expect(joinedView.getSnapshot().ready).toBe(false);
      expect(joinedPage).toHaveBeenCalledTimes(1);
      invokeRoute(joinedView);
      firstJoined.resolve(oldPage);
      await readOne;
      await Promise.resolve();
      expect(joinedPage).toHaveBeenCalledTimes(2);
      secondJoined.resolve(freshPage);
      const joinedReceipt = await readTwo;
      expect(joinedReceipt).toBe(joinedView.getSnapshot().readReceipt);
      expect(idsOf(joinedView)).toEqual(['m1', 'm2']);
      await vi.advanceTimersByTimeAsync(1000);
      expect(joinedPage).toHaveBeenCalledTimes(2);
      joinedView.setActive(false);

      const firstSingle = deferred<typeof oldPage>();
      const singlePage = vi.fn()
        .mockImplementationOnce(() => firstSingle.promise)
        .mockResolvedValueOnce(freshPage);
      const singleView = new HistoryViewController({
        page: singlePage,
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => undefined,
      });
      const singleRead = singleView.refresh(false, freshKey);
      expect(singleView.getSnapshot().ready).toBe(false);
      invokeRoute(singleView);
      firstSingle.resolve(oldPage);
      await singleRead;
      await vi.advanceTimersByTimeAsync(600);
      expect(singlePage).toHaveBeenCalledTimes(2);
      expect(idsOf(singleView)).toEqual(['m1', 'm2']);
      singleView.setActive(false);

      const dormantPage = vi.fn().mockResolvedValue(freshPage);
      const dormantView = new HistoryViewController({
        page: dormantPage,
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => undefined,
      });
      invokeRoute(dormantView);
      await vi.advanceTimersByTimeAsync(1000);
      expect(dormantPage).not.toHaveBeenCalled();
      dormantView.setActive(false);

      const resyncPage = vi.fn()
        .mockResolvedValueOnce(oldPage)
        .mockResolvedValueOnce(freshPage);
      const resyncView = new HistoryViewController({
        page: resyncPage,
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => undefined,
      });
      await resyncView.refreshLatest(freshKey);
      expect(resyncPage).toHaveBeenCalledTimes(1);
      invokeRoute(resyncView, { channel: SESSION_SYNC_CHANNEL, payload: { sessionId: 's', resyncRequired: true } });
      await resyncView.refreshLatest(freshKey);
      expect(resyncPage).toHaveBeenCalledTimes(2);
      expect(idsOf(resyncView)).toEqual(['m1', 'm2']);
      resyncView.setActive(false);

      const unchangedPage = vi.fn().mockResolvedValue(oldPage);
      const unchangedView = new HistoryViewController({
        page: unchangedPage,
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => undefined,
      });
      await unchangedView.refreshLatest(freshKey);
      await unchangedView.refreshLatest(freshKey);
      expect(unchangedPage).toHaveBeenCalledTimes(1);
      unchangedView.setActive(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a pending foreground reload until remoteHistoryAvailable and creation unblock, then syncs once', async () => {
    const f = fixture();
    const handledMessageReloadRevisionRef = { current: 0 };
    const attemptedMessageReloadKeyRef = { current: null as string | null };
    const recoveryLoadCommitRef = { current: false };
    let messageReloadRevision = 1;
    let appStateActive = true;
    let remoteHistoryAvailable = false;
    let sessionSyncBlocked = true;
    let remoteSyncContextKey = 'd1:s1:rev1:offline';
    const messageScreenFocusedRef = { current: true };
    const messageAppActiveRef = { current: true };
    const load = vi.fn(() => {
      f.bindings.messageReloadRevisionRef.current = messageReloadRevision;
      return f.sync();
    });
    const runReload = () => pageCallback('syncOnPendingReload', {
      messageReloadRevision,
      handledMessageReloadRevisionRef,
      completedMessageReloadRevisionRef: f.bindings.completedMessageReloadRevisionRef,
      appStateActive,
      messageScreenFocusedRef,
      messageAppActiveRef,
      remoteHistoryAvailable,
      sessionSyncBlocked,
      remoteSyncContextKey,
      attemptedMessageReloadKeyRef,
      recoveryLoadCommitRef,
      load,
    })();

    recoveryLoadCommitRef.current = false;
    await runReload();
    expect(load).not.toHaveBeenCalled();
    expect(handledMessageReloadRevisionRef.current).toBe(0);

    remoteHistoryAvailable = true;
    remoteSyncContextKey = 'd1:s1:rev1:online-blocked';
    recoveryLoadCommitRef.current = false;
    await runReload();
    expect(load).not.toHaveBeenCalled();
    expect(handledMessageReloadRevisionRef.current).toBe(0);

    sessionSyncBlocked = false;
    remoteSyncContextKey = 'd1:s1:rev1:ready';
    f.coordinator.setContext(remoteSyncContextKey);
    recoveryLoadCommitRef.current = false;
    await runReload();
    await tick();
    expect(load).toHaveBeenCalledTimes(1);
    expect(f.bindings.completedMessageReloadRevisionRef.current).toBe(1);

    remoteSyncContextKey = 'd1:s1:rev1:presence-updated';
    recoveryLoadCommitRef.current = false;
    await runReload();
    expect(load).toHaveBeenCalledTimes(1);

    appStateActive = false;
    messageAppActiveRef.current = false;
    messageReloadRevision = 2;
    remoteSyncContextKey = 'd1:s1:rev2:background';
    recoveryLoadCommitRef.current = false;
    await runReload();
    expect(load).toHaveBeenCalledTimes(1);
    expect(handledMessageReloadRevisionRef.current).toBe(1);
  });

  it('re-triggers a foreground reload if an in-flight sync is aborted by remoteSyncContextKey changing, without spinning on errors', async () => {
    const f = fixture();
    const firstStarted = deferred<void>();
    const firstMeta = deferred<typeof session>();
    f.maker.getSession
      .mockImplementationOnce(() => {
        firstStarted.resolve();
        return firstMeta.promise;
      })
      .mockRejectedValueOnce(new Error('temporary offline'))
      .mockResolvedValueOnce(session);

    const handledMessageReloadRevisionRef = { current: 0 };
    const attemptedMessageReloadKeyRef = { current: null as string | null };
    const syncedConnectionEpochRef = { current: 1 };
    const targetAvailableDeviceRef = { current: 'd1' as string | null };
    const targetAvailableRef = { current: true as boolean | null };
    const latchOutboxTransportHold = vi.fn();
    const messageReloadRevision = 2;
    f.bindings.messageReloadRevisionRef.current = messageReloadRevision;
    let remoteSyncContextKey = 'd1:s1:rev2:ctx1';
    f.coordinator.setContext(remoteSyncContextKey);
    const load = vi.fn(() => f.coordinator.request({ reason: 'passive-refresh' }));
    const runReload = () => pageCallback('syncOnPendingReload', {
      deviceId: 'd1',
      messageReloadRevision,
      handledMessageReloadRevisionRef,
      completedMessageReloadRevisionRef: f.bindings.completedMessageReloadRevisionRef,
      appStateActive: true,
      messageScreenFocusedRef: { current: true },
      messageAppActiveRef: { current: true },
      remoteHistoryAvailable: true,
      sessionSyncBlocked: false,
      remoteSyncContextKey,
      attemptedMessageReloadKeyRef,
      recoveryLoadCommitRef: { current: false },
      syncedConnectionEpochRef,
      connectionEpoch: 1,
      targetAvailableForDispatch: true as boolean | null,
      targetAvailableDeviceRef,
      targetAvailableRef,
      latchOutboxTransportHold,
      load,
    })();

    await runReload();
    await firstStarted.promise;
    expect(load).toHaveBeenCalledTimes(1);

    remoteSyncContextKey = 'd1:s1:rev2:ctx2';
    f.coordinator.setContext(remoteSyncContextKey);
    firstMeta.resolve(session);
    await tick();
    expect(f.bindings.completedMessageReloadRevisionRef.current).toBe(0);

    await runReload();
    await tick();
    expect(load).toHaveBeenCalledTimes(2);
    expect(f.bindings.completedMessageReloadRevisionRef.current).toBe(0);

    await runReload();
    expect(load).toHaveBeenCalledTimes(2);

    remoteSyncContextKey = 'd1:s1:rev2:ctx3';
    f.coordinator.setContext(remoteSyncContextKey);
    await runReload();
    await tick();
    expect(load).toHaveBeenCalledTimes(3);
    expect(f.bindings.completedMessageReloadRevisionRef.current).toBe(2);

    remoteSyncContextKey = 'd1:s1:rev2:ctx4';
    await runReload();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('queues a reload revision when creation finishes while backgrounded or offline and coalesces duplicate post-creation loads', async () => {
    const setError = vi.fn();
    const load = vi.fn();
    let reloadRevision = 1;
    const setMessageReloadRevision = vi.fn((update: (value: number) => number) => {
      reloadRevision = update(reloadRevision);
    });
    const prevCreationStatusRef = { current: 'running' as string | null };
    const recoveryLoadCommitRef = { current: false };

    await pageCallback('syncAfterCreationTransition', {
      prevCreationStatusRef,
      creationTask: null,
      pendingHostCreationStatus: null,
      sessionId: 's1',
      deviceId: 'd1',
      setError,
      load,
      remoteHistoryAvailable: true,
      appStateActive: false,
      messageScreenFocusedRef: { current: true },
      messageAppActiveRef: { current: false },
      recoveryLoadCommitRef,
      setMessageReloadRevision,
      getCurrentMobileOutboxRecords: () => [],
      mobileDurableOutbox: { update: async () => {} },
      getMobileAuthOwner: () => 'owner',
      isMobileAuthOwnerCurrent: () => true,
      dismissNewSessionCreation: vi.fn(),
    })();
    expect(load).not.toHaveBeenCalled();
    expect(setMessageReloadRevision).toHaveBeenCalledTimes(1);
    expect(reloadRevision).toBe(2);

    prevCreationStatusRef.current = 'running';
    recoveryLoadCommitRef.current = true;
    await pageCallback('syncAfterCreationTransition', {
      prevCreationStatusRef,
      creationTask: null,
      pendingHostCreationStatus: null,
      sessionId: 's1',
      deviceId: 'd1',
      setError,
      load,
      remoteHistoryAvailable: true,
      appStateActive: true,
      messageScreenFocusedRef: { current: true },
      messageAppActiveRef: { current: true },
      recoveryLoadCommitRef,
      setMessageReloadRevision,
      getCurrentMobileOutboxRecords: () => [],
      mobileDurableOutbox: { update: async () => {} },
      getMobileAuthOwner: () => 'owner',
      isMobileAuthOwnerCurrent: () => true,
      dismissNewSessionCreation: vi.fn(),
    })();
    expect(load).not.toHaveBeenCalled();
    expect(setMessageReloadRevision).toHaveBeenCalledTimes(1);

    prevCreationStatusRef.current = 'running';
    recoveryLoadCommitRef.current = false;
    await pageCallback('syncAfterCreationTransition', {
      prevCreationStatusRef,
      creationTask: null,
      pendingHostCreationStatus: null,
      sessionId: 's1',
      deviceId: 'd1',
      setError,
      load,
      remoteHistoryAvailable: true,
      appStateActive: true,
      messageScreenFocusedRef: { current: true },
      messageAppActiveRef: { current: true },
      recoveryLoadCommitRef,
      setMessageReloadRevision,
      getCurrentMobileOutboxRecords: () => [],
      mobileDurableOutbox: { update: async () => {} },
      getMobileAuthOwner: () => 'owner',
      isMobileAuthOwnerCurrent: () => true,
      dismissNewSessionCreation: vi.fn(),
    })();
    expect(load).toHaveBeenCalledTimes(1);
    expect(recoveryLoadCommitRef.current).toBe(true);
  });

  it('deduplicates pending foreground reload with same-commit device availability recovery so syncSession runs once', async () => {
    const f = fixture();
    const firstMeta = deferred<typeof session>();
    const firstStarted = deferred<void>();
    f.maker.getSession
      .mockImplementationOnce(() => {
        firstStarted.resolve();
        return firstMeta.promise;
      })
      .mockResolvedValue(session);

    const handledMessageReloadRevisionRef = { current: 1 };
    const attemptedMessageReloadKeyRef = { current: '1:d1:s1:rev1:prev' as string | null };
    const recoveryLoadCommitRef = { current: false };
    const syncedConnectionEpochRef = { current: 1 };
    const targetAvailableDeviceRef = { current: 'd1' as string | null };
    const targetAvailableRef = { current: false as boolean | null };
    const latchOutboxTransportHold = vi.fn();
    let targetAvailableForDispatch: boolean | null = false;
    let remoteHistoryAvailable = false;
    let remoteSyncContextKey = 'd1:s1:rev2:presence-false';
    const messageReloadRevision = 2;
    f.bindings.messageReloadRevisionRef.current = messageReloadRevision;
    f.coordinator.setContext(remoteSyncContextKey);
    const load = vi.fn(() => f.coordinator.request({ reason: 'passive-refresh' }));

    const runPresenceEffect = () => pageCallback('syncOnTargetAvailabilityRecovered', {
      deviceId: 'd1',
      targetAvailableDeviceRef,
      targetAvailableRef,
      targetAvailableForDispatch,
      status: 'online',
      latchOutboxTransportHold,
      recoveryLoadCommitRef,
      load,
    })();

    const runReload = () => pageCallback('syncOnPendingReload', {
      deviceId: 'd1',
      messageReloadRevision,
      handledMessageReloadRevisionRef,
      completedMessageReloadRevisionRef: f.bindings.completedMessageReloadRevisionRef,
      appStateActive: true,
      messageScreenFocusedRef: { current: true },
      messageAppActiveRef: { current: true },
      remoteHistoryAvailable,
      sessionSyncBlocked: false,
      remoteSyncContextKey,
      attemptedMessageReloadKeyRef,
      recoveryLoadCommitRef,
      syncedConnectionEpochRef,
      connectionEpoch: 1,
      targetAvailableForDispatch,
      targetAvailableDeviceRef,
      targetAvailableRef,
      latchOutboxTransportHold,
      load,
    })();

    recoveryLoadCommitRef.current = false;
    await runReload();
    runPresenceEffect();
    expect(load).not.toHaveBeenCalled();

    targetAvailableForDispatch = true;
    remoteHistoryAvailable = true;
    remoteSyncContextKey = 'd1:s1:rev2:presence-true';
    f.coordinator.setContext(remoteSyncContextKey);

    recoveryLoadCommitRef.current = false;
    await runReload();
    await firstStarted.promise;
    runPresenceEffect();

    expect(load).toHaveBeenCalledTimes(1);
    expect(latchOutboxTransportHold).toHaveBeenCalledWith(null);
    expect(targetAvailableRef.current).toBe(true);

    firstMeta.resolve(session);
    await tick();
    await tick();

    expect(f.maker.getSession).toHaveBeenCalledTimes(1);
    expect(f.bindings.completedMessageReloadRevisionRef.current).toBe(2);
  });

  it('coalesces side-chat completion and breaker recovery with same-commit foreground reload without dropping side-chat prewarm or next-commit recovery', async () => {
    const f = fixture();
    const firstMeta = deferred<typeof session>();
    const firstStarted = deferred<void>();
    f.maker.getSession
      .mockImplementationOnce(() => {
        firstStarted.resolve();
        return firstMeta.promise;
      })
      .mockResolvedValue(session);

    const handledMessageReloadRevisionRef = { current: 0 };
    const attemptedMessageReloadKeyRef = { current: null as string | null };
    const recoveryLoadCommitRef = { current: false };
    const syncedConnectionEpochRef = { current: 1 };
    const targetAvailableDeviceRef = { current: 'd1' as string | null };
    const targetAvailableRef = { current: true as boolean | null };
    const pendingSideChatIdRef = { current: null as string | null };
    const pendingSideChatTypingRef = { current: 's1' as string | null };
    const prevBreakerStateRef = { current: { deviceId: 'd1', unresponsive: true } };
    const prewarmAgentOnTyping = vi.fn();
    const latchOutboxTransportHold = vi.fn();
    let sideChatPending = true;
    let remoteHistoryAvailable = false;
    let sessionSyncBlocked = true;
    let isDeviceUnresponsive = true;
    let remoteSyncContextKey = 'd1:s1:rev1:side-chat-pending';
    const messageReloadRevision = 1;
    f.bindings.messageReloadRevisionRef.current = messageReloadRevision;
    f.coordinator.setContext(remoteSyncContextKey);
    const load = vi.fn(() => f.coordinator.request({ reason: 'passive-refresh' }));

    const runReload = () => pageCallback('syncOnPendingReload', {
      deviceId: 'd1',
      messageReloadRevision,
      handledMessageReloadRevisionRef,
      completedMessageReloadRevisionRef: f.bindings.completedMessageReloadRevisionRef,
      appStateActive: true,
      messageScreenFocusedRef: { current: true },
      messageAppActiveRef: { current: true },
      remoteHistoryAvailable,
      sessionSyncBlocked,
      remoteSyncContextKey,
      attemptedMessageReloadKeyRef,
      recoveryLoadCommitRef,
      syncedConnectionEpochRef,
      connectionEpoch: 1,
      targetAvailableForDispatch: true as boolean | null,
      targetAvailableDeviceRef,
      targetAvailableRef,
      latchOutboxTransportHold,
      load,
    })();

    const runSideChatReady = () => pageCallback('syncOnSideChatReady', {
      pendingSideChatIdRef,
      sessionId: 's1',
      sideChatPending,
      messageScreenFocusedRef: { current: true },
      messageAppActiveRef: { current: true },
      recoveryLoadCommitRef,
      remoteHistoryAvailable,
      sessionSyncBlocked,
      syncedConnectionEpochRef,
      connectionEpoch: 1,
      targetAvailableForDispatch: true as boolean | null,
      targetAvailableDeviceRef,
      targetAvailableRef,
      deviceId: 'd1',
      latchOutboxTransportHold,
      load,
      pendingSideChatTypingRef,
      composerDocumentHasContent: () => true,
      composerDocumentRef: { current: { text: 'hello' } },
      prewarmAgentOnTyping,
    })();

    const runBreakerRecovered = () => pageCallback('syncOnDeviceBreakerRecovered', {
      prevBreakerStateRef,
      deviceId: 'd1',
      sessionId: 's1',
      isDeviceUnresponsive,
      status: 'online',
      recoveryLoadCommitRef,
      load,
    })();

    recoveryLoadCommitRef.current = false;
    await runReload();
    await runSideChatReady();
    await runBreakerRecovered();
    expect(load).not.toHaveBeenCalled();
    expect(pendingSideChatIdRef.current).toBe('s1');
    expect(prewarmAgentOnTyping).not.toHaveBeenCalled();

    sideChatPending = false;
    remoteHistoryAvailable = true;
    sessionSyncBlocked = false;
    isDeviceUnresponsive = false;
    remoteSyncContextKey = 'd1:s1:rev1:side-chat-ready';
    f.coordinator.setContext(remoteSyncContextKey);

    recoveryLoadCommitRef.current = false;
    await runReload();
    await firstStarted.promise;
    await runSideChatReady();
    await runBreakerRecovered();

    expect(load).toHaveBeenCalledTimes(1);
    expect(prewarmAgentOnTyping).toHaveBeenCalledTimes(1);

    firstMeta.resolve(session);
    await tick();
    await tick();

    expect(f.maker.getSession).toHaveBeenCalledTimes(1);
    expect(f.bindings.completedMessageReloadRevisionRef.current).toBe(1);

    isDeviceUnresponsive = true;
    recoveryLoadCommitRef.current = false;
    await runBreakerRecovered();
    isDeviceUnresponsive = false;
    recoveryLoadCommitRef.current = false;
    await runBreakerRecovered();
    await tick();
    await tick();
    expect(load).toHaveBeenCalledTimes(2);
    expect(f.maker.getSession).toHaveBeenCalledTimes(2);
  });

  it('defers subscription-acked recovery while backgrounded or blocked by creation and coalesces same-commit recovery triggers into one syncSession', async () => {
    expect(source.text.indexOf('function syncOnPendingReload()'))
      .toBeLessThan(source.text.indexOf('function syncAfterSubscription()'));

    const f = fixture();
    const firstMeta = deferred<typeof session>();
    const firstStarted = deferred<void>();
    f.maker.getSession
      .mockImplementationOnce(() => {
        firstStarted.resolve();
        return firstMeta.promise;
      })
      .mockResolvedValue(session);

    const latchOutboxTransportHold = vi.fn();
    const handledMessageReloadRevisionRef = { current: 0 };
    const attemptedMessageReloadKeyRef = { current: null as string | null };
    const recoveryLoadCommitRef = { current: false };
    const syncedConnectionEpochRef = { current: 1 };
    const targetAvailableDeviceRef = { current: 'd1' as string | null };
    const targetAvailableRef = { current: false as boolean | null };
    const prevBreakerStateRef = { current: { deviceId: 'd1', unresponsive: false } };
    let appStateActive = false;
    let remoteHistoryAvailable = false;
    let sessionSyncBlocked = true;
    let targetAvailableForDispatch: boolean | null = false;
    let connectionEpoch = 2;
    let isDeviceUnresponsive = false;
    let contentSyncedKey: string | null = null;
    const contentRecoveryKey = '["d1","s1",2,10]';
    f.bindings.readAckEpochRef.current = 2;
    f.bindings.getSubscriptionIdentity = () => 10;
    f.bindings.contentRecoveryKeyRef.current = contentRecoveryKey;
    f.bindings.setContentSyncedKey.mockImplementation((key: string | null) => { contentSyncedKey = key; });
    const coordinator = createRemoteSyncCoordinator(pageCallback('syncSession', f.bindings));
    const requestSync = vi.fn(coordinator.request);
    const load = vi.fn(() => requestSync({ reason: 'passive-refresh' }));
    const messageScreenFocusedRef = { current: true };
    const messageAppActiveRef = { current: false };
    const messageReloadRevision = 1;
    f.bindings.messageReloadRevisionRef.current = messageReloadRevision;
    let remoteSyncContextKey = 'd1:s1:rev1:sub-blocked';
    coordinator.setContext(remoteSyncContextKey);

    const runReload = () => pageCallback('syncOnPendingReload', {
      messageReloadRevision,
      handledMessageReloadRevisionRef,
      completedMessageReloadRevisionRef: f.bindings.completedMessageReloadRevisionRef,
      appStateActive,
      messageScreenFocusedRef,
      messageAppActiveRef,
      remoteHistoryAvailable,
      sessionSyncBlocked,
      remoteSyncContextKey,
      attemptedMessageReloadKeyRef,
      recoveryLoadCommitRef,
      load,
    })();
    const runAck = () => pageCallback('syncAfterSubscription', {
      contentRecoveryKey,
      contentSyncedKey,
      status: 'online',
      appStateActive,
      messageScreenFocusedRef,
      messageAppActiveRef,
      remoteHistoryAvailable,
      sessionSyncBlocked,
      recoveryLoadCommitRef,
      requestSync,
    })();
    const runEpoch = () => pageCallback('syncOnConnectionEpochChange', {
      status: 'online',
      syncedConnectionEpochRef,
      connectionEpoch,
      latchOutboxTransportHold,
      appStateActive,
      messageScreenFocusedRef,
      messageAppActiveRef,
      remoteHistoryAvailable,
      sessionSyncBlocked,
      recoveryLoadCommitRef,
      load,
    })();
    const runPresence = () => pageCallback('syncOnTargetAvailabilityRecovered', {
      deviceId: 'd1',
      targetAvailableDeviceRef,
      targetAvailableRef,
      targetAvailableForDispatch,
      status: 'online',
      latchOutboxTransportHold,
      recoveryLoadCommitRef,
      load,
    })();
    const runBreaker = () => pageCallback('syncOnDeviceBreakerRecovered', {
      prevBreakerStateRef,
      deviceId: 'd1',
      sessionId: 's1',
      isDeviceUnresponsive,
      status: 'online',
      recoveryLoadCommitRef,
      load,
    })();

    recoveryLoadCommitRef.current = false;
    await runAck();
    expect(requestSync).not.toHaveBeenCalled();

    appStateActive = true;
    messageAppActiveRef.current = true;
    remoteHistoryAvailable = true;
    await runAck();
    expect(requestSync).not.toHaveBeenCalled();

    sessionSyncBlocked = false;
    targetAvailableForDispatch = true;
    remoteSyncContextKey = 'd1:s1:rev1:sub-ready';
    coordinator.setContext(remoteSyncContextKey);

    recoveryLoadCommitRef.current = false;
    await runReload();
    await firstStarted.promise;
    await runAck();
    await runEpoch();
    runPresence();

    expect(requestSync).toHaveBeenCalledTimes(1);
    expect(syncedConnectionEpochRef.current).toBe(2);
    expect(targetAvailableRef.current).toBe(true);
    expect(latchOutboxTransportHold).toHaveBeenCalledWith(null);

    firstMeta.resolve(session);
    await tick();
    await tick();

    expect(f.maker.getSession).toHaveBeenCalledTimes(1);
    expect(f.bindings.completedMessageReloadRevisionRef.current).toBe(1);
    expect(contentSyncedKey).toBe(contentRecoveryKey);

    contentSyncedKey = null;
    targetAvailableRef.current = false;
    prevBreakerStateRef.current = { deviceId: 'd1', unresponsive: true };
    isDeviceUnresponsive = false;
    recoveryLoadCommitRef.current = false;
    await runAck();
    runPresence();
    await runBreaker();
    await tick();
    await tick();

    expect(requestSync).toHaveBeenCalledTimes(2);
    expect(requestSync).toHaveBeenLastCalledWith({ reason: 'subscription-acked', replaceMessages: false });
    expect(f.maker.getSession).toHaveBeenCalledTimes(2);
    expect(targetAvailableRef.current).toBe(true);
  });
});
