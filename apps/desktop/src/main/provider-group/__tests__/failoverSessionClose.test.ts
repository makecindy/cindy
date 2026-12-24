import type { SessionStatus } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import { CONTINUE_AFTER_ERROR_PROMPT } from '../../../shared/interruptedTurn';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue';
import type { ProviderGroupConfig, ProviderGroupMember } from '../../../shared/providerGroup';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps } from '../../maker-ipc/agent-input-coordinator.desktop';
import { createAutoResumeRuntime } from '../../maker-ipc/autoResumeRuntime';
import { contextRecoveryRebuilt } from '../../maker-ipc/contextRecoveryAssembly';
import {
  shouldPreservePreSendAutoResumeRebuild,
  shouldPreserveWaitingContinuationOnlyAutoResume,
} from '../../maker-ipc/interruptedTurnAutoResume';
import { createRehydrateCloseSuppression } from '../../maker-host/rehydrateCloseSuppression';
import { createSessionBindingLifecycle, runSessionCloseCleanup } from '../../maker-ipc/sessionBindingLifecycle';
import type { IpcHandler } from '../../maker-ipc/ipcHandlerRegistry';
import { registerStopSessionBackgroundTasksHandler } from '../../maker-ipc/stopSessionBackgroundTasksHandler';
import type { ProviderGroupBinding } from '../bindings.desktop';
import type { ProviderGroupDirectory, ResolvedMemberState, ResolvedProviderGroupMember } from '../directory';
import { createProviderGroupRouter } from '../router';
import { createProviderGroupGuestSwitch } from '../guestSwitch';
import {
  createProviderGroupService,
  type ProviderGroupServiceDeps,
  type ProviderGroupSessionRow,
} from '../service';

vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: vi.fn(async () => ({})) }));
vi.mock('../../localDb/ipc/sessions.js', () => ({ touchUserSendInDb: vi.fn(async () => {}) }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const SID = 'task-5880';
const MODEL = 'claude-opus-5-5';
const LOCAL: ProviderGroupMember = {
  key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false,
};
const MAC_B: ProviderGroupMember = {
  key: 'device:mac-b:anthropic-b', kind: 'device', agentDeviceId: 'mac-b', providerId: 'anthropic-b', limit: 4, weight: 1, paused: false,
};
const B_LOST = {
  reason: 'remote_agent_lost',
  message: '[REMOTE_AGENT_UNAVAILABLE] The computer running this agent is unreachable.',
};

function view(id: string): ProviderView {
  return {
    id,
    name: id,
    agents: ['claude-code'],
    connected: true,
    models: { 'claude-code': [{ id: MODEL, name: MODEL, efforts: [], defaultEffort: null }] },
    routing: { 'claude-code': {} },
  } as unknown as ProviderView;
}

function item(clientId: string, text: string): AgentInputQueuedMessage {
  const createOpts = {
    agentKind: 'claude-code',
    workingDir: '/repo',
    model: MODEL,
    effort: 'medium',
    permissionMode: 'default',
    userPrompt: '',
    makerMemoryEnabled: true,
    displayReasoning: 'summarized',
  } as AgentInputQueuedMessage['createOpts'];
  return {
    clientId,
    text,
    persistedContent: text,
    model: MODEL,
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/repo',
    chatMessage: { clientId, role: 'user', content: text, isStreaming: false, createdAt: '2026-10-12T08:26:00.000Z' },
    createOpts,
  } as AgentInputQueuedMessage;
}

const REGISTER_SOURCE = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const closeContextStart = REGISTER_SOURCE.indexOf('  captureCloseContext: (session: WiredSession) => {');
const closeContextEnd = REGISTER_SOURCE.indexOf('  cleanupClosedSession:', closeContextStart);
if (closeContextStart < 0 || closeContextEnd < closeContextStart) throw new Error('Session close context not found');
const compiledCloseContext = transpileModule(`return ({${REGISTER_SOURCE.slice(closeContextStart, closeContextEnd)}}).captureCloseContext;`, {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;
function createSessionCloseContextHarness<S>(bindings: Record<string, unknown>):
  (session: S) => { closeReason: string; preserveAutoResumeIntent: boolean; holdTurnEndForAutoResume: boolean } {
  return new Function(...Object.keys(bindings), compiledCloseContext)(...Object.values(bindings));
}

const userActionStart = REGISTER_SOURCE.indexOf('    onUserAction: (sessionId) => {');
const userActionEnd = REGISTER_SOURCE.indexOf('\n    onSchedulerQueueHeadRetryClaim:', userActionStart);
if (userActionStart < 0 || userActionEnd < userActionStart) throw new Error('User action callback not found');
const compiledUserAction = transpileModule('return ({' + REGISTER_SOURCE.slice(userActionStart, userActionEnd) + '}).onUserAction;', {
  compilerOptions: { target: ScriptTarget.ES2022 },
}).outputText;
function createUserActionHandler(bindings: Record<string, unknown>): (sessionId: string) => void {
  return new Function(...Object.keys(bindings), compiledUserAction)(...Object.values(bindings)) as (sessionId: string) => void;
}

const STOP_ALL_NOTE_SESSION_RESET = [
  'noteSessionReset: (sessionId) => {',
  'resetAutomaticRecoveryForExplicitStop(sessionId);',
  'providerGroupService?.noteUserAction(sessionId);',
  '},',
];
function stopAllRegistration(): string {
  const start = REGISTER_SOURCE.indexOf('registerStopSessionBackgroundTasksHandler(createElectronIpcHandlerRegistry(), {');
  const end = REGISTER_SOURCE.indexOf('\n  });', start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return REGISTER_SOURCE.slice(start, end);
}
function stopAllNoteSessionResetLines(): string[] {
  const registration = stopAllRegistration();
  const start = registration.indexOf('    noteSessionReset:');
  const end = registration.indexOf('\n    notifyGoalStop:', start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return registration
    .slice(start, end)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('//'));
}

async function flush() {
  for (let i = 0; i < 200; i++) await Promise.resolve();
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

interface FakeSession {
  id: string;
  closeReason: 'unexpected' | 'agent-switch' | 'requested' | 'runtime-refresh';
  listeners: Set<(status: SessionStatus) => void>;
  onStatusChange(listener: (status: SessionStatus) => void): () => void;
  setInteractionListener(listener: unknown): void;
  wasClosedByRuntime(): boolean;
}

function setup(options: {
  bComesBack?: boolean;
  scheduled?: boolean;
  shared?: boolean;
  pausedB?: boolean;
  prepareProviderGroupBeforeSend?: boolean;
} = {}) {
  let running = false;
  const config: ProviderGroupConfig = {
    strategy: 'order', autoSwitch: true, members: [options.pausedB ? { ...MAC_B, paused: true } : MAC_B, LOCAL],
  };
  const offline = new Set<string>([MAC_B.key]);
  const bindings = new Map<string, ProviderGroupBinding>([[SID, { providerId: 'anthropic', memberKey: MAC_B.key, at: 1 }]]);
  const row: ProviderGroupSessionRow = {
    agentKind: 'claude-code', model: MODEL, providerId: MAC_B.providerId, agentDeviceId: MAC_B.agentDeviceId,
    remoteHostId: null, sdkSessionId: 'native-on-b',
  };
  if (options.shared) row.agentDeviceId = 'share:group';
  const guestSwitch = createProviderGroupGuestSwitch(() => 1_000_000);

  const scheduledOriginsAtSend: Array<AgentInputQueuedMessage['origin']> = [];
  const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (_sid, _message, _createOpts, sendOpts) => {
    scheduledOriginsAtSend.push(coordinator.scheduledQuotaOrigin(_sid, sendOpts.persistUserMessage?.clientId));
    const persist = sendOpts.persistUserMessage;
    if (options.prepareProviderGroupBeforeSend) {
      await service.beforeSend(_sid, { clientId: persist?.clientId });
    }
    (persist as { onPersisting?: () => void } | undefined)?.onPersisting?.();
    await persist?.onPersisted?.();
    if (persist) persistedClientIds.push(persist.clientId);
    running = true;
    return { kind: 'session-dispatch', source: 'test', dispatched: true };
  });
  let service!: ReturnType<typeof createProviderGroupService>;
  const persistedClientIds: string[] = [];
  const pendingSchedulerAutoResumeRunBySession = new Map<string, {
    runId: string; usageLimitToken: number; providerGroupPending: boolean;
  }>();
  const providerGroupServicePort = {
    resetUserSendExclusions(sessionId: string) {
      const reset = (service as unknown as {
        resetUserSendExclusions?: (sessionId: string) => void;
      }).resetUserSendExclusions;
      reset?.(sessionId);
    },
  };
  const onUserAction = createUserActionHandler({
    cancelCoveredStartupContinuation: vi.fn(),
    providerGroupService: providerGroupServicePort,
    usageLimitAutoResume: { noteUserAction: vi.fn() },
    networkRecoveryAutoResume: { noteUserAction: vi.fn() },
    turnNotificationRegistry: { onUserAction: vi.fn() },
  });
  const coordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent,
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => {}),
    isTurnRunning: () => running,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'claude-code',
    getSdkSessionId: async () => 'native-on-b',
    hasAssistantProgressAfter: async () => true,
    emitProjection: () => {},
    isResumableTurnErrorCandidate: () => false,
    onResumableTurnError: () => null,
    onUserAction,
    providerGroupSwitchCandidate: (sessionId, signals) =>
      service.mayHandleTurnError(sessionId, signals) ? 'unavailable' : null,
    onUsageLimitedTurnError: (sessionId, signals, input, token) => {
      if (input.origin?.kind === 'scheduler') {
        pendingSchedulerAutoResumeRunBySession.set(sessionId, {
          runId: input.origin.runId!, usageLimitToken: token, providerGroupPending: true,
        });
      }
      turnError = service.onTurnError(sessionId, signals, token, hooks);
    },
  });
  let turnError: Promise<void> | null = null;
  const hooks = {
    beforeFallback: vi.fn(),
    resumed: vi.fn(),
    reconnecting: vi.fn(),
    switching: vi.fn(),
    continuing: vi.fn(),
  };

  const resetAutoResume = vi.fn(() => coordinator.abandonAutoResume(SID));
  const closeContexts: Array<{ closeReason: string; preserveAutoResumeIntent: boolean }> = [];
  const lifecycle = createSessionBindingLifecycle<FakeSession, { closeReason: string; preserveAutoResumeIntent: boolean }>({
    log: { warn: vi.fn() },
    restoreInteractionListener: () => {},
    beforeReplace: () => {},
    onBind: () => {},
    broadcastStatus: () => {},
    captureCloseContext: createSessionCloseContextHarness<FakeSession>({
      getWiredSessionCloseReason: (session: FakeSession) => session.closeReason,
      getDirectAbortBoundaryForClosingSession: () => null,
      agentInputCoordinatorHolder: coordinator,
      pendingSchedulerAutoResumeRunBySession,
      pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
      pendingRuntimeRebuildAutoResumes: new WeakMap(),
      shouldPreserveRuntimeRebuildAutoResume: () => false,
      shouldPreserveSessionRuntimeFallbackAutoResume: () => false,
      shouldPreservePreSendAutoResume: () => false,
      shouldPreservePreSendInMemoryAutoResume: () => false,
      shouldPreserveContinuationOnlyAutoResume: (session: FakeSession) => shouldPreserveWaitingContinuationOnlyAutoResume({
        closeReason: session.closeReason,
        leasedAttemptToken: undefined,
        guardIsCurrentAttempt: false,
        bookIsCurrentAttempt: false,
        coordinatorAttemptToken: coordinator.getAutoResumeAttemptToken(session.id),
        hasLiveSchedule: false,
        hasQueuedAutoResume: coordinator.hasQueuedAutoResume(session.id),
        isContinuationOnly: coordinator.isContinuationOnlyAutoResume(session.id),
      }),
    }),
    cleanupClosedSession: (session, context) => {
      closeContexts.push({ closeReason: context.closeReason, preserveAutoResumeIntent: context.preserveAutoResumeIntent });
      runSessionCloseCleanup(context.preserveAutoResumeIntent, {
        cleanupInteractions: () => {},
        preserveAutoResume: () => {},
        resetAutoResume,
        shouldPreserveInputBoundary: () => false,
        closeInputCoordinator: (closeOptions) => coordinator.onSessionClosed(session.id, closeOptions),
        cleanupRuntimeState: () => {},
      });
    },
    beforeCloseTeardown: () => {},
    finalizeClosedSession: () => {},
  });
  function openSession(): FakeSession {
    const session: FakeSession = {
      id: SID,
      closeReason: 'unexpected',
      listeners: new Set(),
      onStatusChange(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      setInteractionListener: () => {},
      wasClosedByRuntime: () => false,
    };
    const registration = lifecycle.beginBinding(session);
    if (registration) lifecycle.attachStatusListener(registration);
    return session;
  }
  function closeSession(session: FakeSession, reason: FakeSession['closeReason']) {
    session.closeReason = reason;
    for (const listener of [...session.listeners]) listener('closed');
  }
  let live = openSession();

  const probe = vi.fn(async (agentDeviceId: string): Promise<ResolvedMemberState> =>
    agentDeviceId === MAC_B.agentDeviceId && offline.has(MAC_B.key) ? 'offline' : 'ok');
  const directory: ProviderGroupDirectory = {
    async resolveMembers(_providerId, current) {
      return current.members.map((m): ResolvedProviderGroupMember => offline.has(m.key)
        ? { member: m, label: m.key, state: 'offline' }
        : { member: m, label: `${m.key}-name`, state: 'ok', view: view(m.providerId) });
    },
    async listCandidates() { return []; },
    async readDeviceCatalog() { return []; },
    probe,
    memberLabel: (m) => m.label ?? m.key,
    invalidate: vi.fn(),
  };
  const router = createProviderGroupRouter({
    directory,
    readGroup: (id) => (id === 'anthropic' ? config : null),
    listBindings: () => Object.fromEntries(bindings),
    isTurnRunning: () => false,
    now: () => 1_000_000,
  });
  let readRowGate: { opened: Promise<void>; open: () => void } | null = null;
  let probeGate: { opened: Promise<void>; open: () => void } | null = null;
  let writeBindingGate: { opened: Promise<void>; open: () => void } | null = null;
  let held: (() => void) | null = null;
  const leaseResults: Array<object | null> = [];
  const deps = {
    router,
    directory,
    readGroup: (id: string) => (id === 'anthropic' ? config : null),
    readBinding: (id: string) => options.shared ? null : bindings.get(id) ?? null,
    guestSwitch,
    writeBinding: vi.fn(async (id: string, binding: { providerId: string; memberKey: string } | null) => {
      const pending = writeBindingGate;
      writeBindingGate = null;
      if (pending) await pending.opened;
      if (binding) bindings.set(id, { ...binding, at: 2 });
      else bindings.delete(id);
    }),
    isReleased: () => false,
    markReleased: vi.fn(async () => {}),
    readSessionRow: vi.fn(async () => {
      const pending = readRowGate;
      readRowGate = null;
      if (pending) await pending.opened;
      return { ...row };
    }),
    resolveImplicitProvider: vi.fn(async () => 'anthropic'),
    persistRoute: vi.fn(async () => {}),
    hasAssistantHistory: vi.fn(async () => true),
    isFailoverEligible: vi.fn(async () => true),
    leaseRecovery: (sessionId: string, token: number) => {
      const lease = coordinator.leaseUsageLimitRecovery(sessionId, token);
      leaseResults.push(lease);
      return lease;
    },
    isLeaseCurrent: (sessionId: string, lease: object) => coordinator.isRecoveryLeaseCurrent(sessionId, lease),
    rearmContinue: (sessionId: string, lease: object, resumeAt: number | null) =>
      coordinator.rearmUsageLimitWait(sessionId, lease, resumeAt),
    cancelContinue: (sessionId: string, token: number) => {
      coordinator.cancelUsageLimitWait(sessionId, token);
    },
    switchAgentLocation: vi.fn(async (_id: string, route: { agentDeviceId: string | null; providerId: string | null }, switchOptions?: { isCurrent?: () => boolean }) => {
      if (switchOptions?.isCurrent && !switchOptions.isCurrent()) throw new Error('superseded');
      closeSession(live, 'agent-switch');
      if (switchOptions?.isCurrent && !switchOptions.isCurrent()) throw new Error('superseded');
      if (options.shared) {
        expect(guestSwitch.takeForOpen(SID)).toBe('synthetic-switch-offer');
        guestSwitch.release(SID);
      }
      row.agentDeviceId = route.agentDeviceId;
      row.providerId = route.providerId;
      row.sdkSessionId = null;
      live = openSession();
    }),
    isTurnRunning: vi.fn(() => false),
    hasLiveSession: vi.fn(() => true),
    continueSession: vi.fn(async (sessionId: string, token: number, info: Parameters<ProviderGroupServiceDeps['continueSession']>[2]) =>
      coordinator.continueAfterProviderGroupRecovery(sessionId, token, info)),
    fallback: vi.fn(),
    readResetAt: vi.fn(() => null),
    now: () => 1_000_000,
    sleep: vi.fn(async () => {
      if (options.bComesBack) offline.delete(MAC_B.key);
    }),
    log: { info: vi.fn(), warn: vi.fn() },
  } satisfies ProviderGroupServiceDeps;
  const originalProbe = probe.getMockImplementation()!;
  probe.mockImplementation(async (...args) => {
    const pending = probeGate;
    probeGate = null;
    if (pending) await pending.opened;
    return originalProbe(...args);
  });
  service = createProviderGroupService(deps);

  async function failOnB(failure: { message: string; signals: Record<string, unknown> } = {
    message: B_LOST.message,
    signals: { reason: B_LOST.reason },
  }) {
    const input = item('q-1', 'long running task');
    if (options.scheduled) input.origin = {
      kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Check', runId: 'scheduled-run',
    };
    coordinator.enqueue(SID, input);
    await flush();
    expect(sendToAgent).toHaveBeenCalledTimes(1);
    running = false;
    if (options.shared) guestSwitch.offer(SID, 'synthetic-switch-offer');
    coordinator.onTurnEvent(SID, 'error', failure.message, failure.signals);
  }

  const markTried = vi.spyOn(router, 'markTried');
  const noteSessionReset = vi.fn((_sessionId: string) => {});
  const resetAutomaticRecoveryForExplicitStop = noteSessionReset;
  const providerGroupService: { noteUserAction(sessionId: string): void } | null = service;
  let stopAllHandler: IpcHandler | null = null;
  registerStopSessionBackgroundTasksHandler({ handle: (_channel, handler) => { stopAllHandler = handler; } }, {
    closeSession: async () => closeSession(live, 'requested'),
    clearBackgroundActivity: () => {},
    noteSessionReset: (sessionId) => {
      resetAutomaticRecoveryForExplicitStop(sessionId);
      providerGroupService?.noteUserAction(sessionId);
    },
    notifyGoalStop: () => {},
  });
  return {
    coordinator,
    service,
    router,
    markTried,
    noteSessionReset,
    stopAll: () => stopAllHandler!({}, SID),
    deps,
    hooks,
    row,
    bindings,
    sendToAgent,
    scheduledOriginsAtSend,
    persistedClientIds,
    leaseResults,
    closeContexts,
    resetAutoResume,
    pendingSchedulerAutoResumeRunBySession,
    pauseNextReadSessionRow: () => {
      readRowGate = gate();
      held = readRowGate.open;
    },
    pauseNextWriteBinding: () => {
      writeBindingGate = gate();
      held = writeBindingGate.open;
    },
    pauseNextProbe: () => {
      probeGate = gate();
      held = probeGate.open;
    },
    release() {
      held?.();
      held = null;
    },
    async releaseAndSettle() {
      held?.();
      held = null;
      await flush();
      await turnError;
      await flush();
    },
    failOnB,
    drainTimeoutClose: () => closeSession(live, 'unexpected'),
  };
}

function expectSwitchedToLocalAndContinued(h: ReturnType<typeof setup>) {
  expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
  expect(h.deps.switchAgentLocation.mock.calls[0]?.[1]).toMatchObject({ agentDeviceId: null, providerId: 'anthropic' });
  expect(h.bindings.get(SID)?.memberKey).toBe(LOCAL.key);
  expect(h.row.agentDeviceId).toBeNull();
  expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
  expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  expect(h.sendToAgent.mock.calls[1]?.[1]).toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
  expect(h.hooks.resumed).toHaveBeenCalledTimes(1);
  expect(h.deps.fallback).not.toHaveBeenCalled();
}

describe('provider group failover vs. the terminal-error drain close (#5880)', () => {
  it.each(['switch', 'same-account', 'stopped', 'stale-run', 'stale-token', 'quota-wait'] as const)(
    'preserves only the live scheduled group relocation across source close: %s', async mode => {
      const h = setup({ scheduled: true, shared: mode !== 'same-account' });
      h.pauseNextReadSessionRow();
      await h.failOnB({ message: 'usage limit', signals: { codexErrorInfo: 'usageLimitExceeded' } });
      await flush();
      expect(h.coordinator.hasProviderGroupSwitchHold(SID)).toBe(false);
      const pending = h.pendingSchedulerAutoResumeRunBySession.get(SID)!;
      expect(pending).toMatchObject({ runId: 'scheduled-run', providerGroupPending: true });
      if (mode === 'stopped') await h.stopAll();
      if (mode === 'stale-run') pending.runId = 'another-run';
      if (mode === 'stale-token') pending.usageLimitToken += 1;
      if (mode === 'quota-wait') pending.providerGroupPending = false;
      await h.releaseAndSettle();
      if (mode === 'switch' || mode === 'same-account') {
        expect(h.closeContexts).toEqual([expect.objectContaining({ closeReason: 'agent-switch', preserveAutoResumeIntent: true })]);
        expect(h.resetAutoResume).not.toHaveBeenCalled();
        if (mode === 'same-account') expectSwitchedToLocalAndContinued(h);
        else {
          expect(h.row.agentDeviceId).toBe('share:group');
          expect(h.deps.switchAgentLocation).toHaveBeenCalledOnce();
          expect(h.deps.continueSession).toHaveBeenCalledOnce();
          expect(h.sendToAgent).toHaveBeenCalledTimes(2);
          expect(h.sendToAgent.mock.calls[1]![1]).toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
          expect(h.hooks.resumed).toHaveBeenCalledOnce();
          expect(h.deps.fallback).not.toHaveBeenCalled();
        }
        expect(h.scheduledOriginsAtSend[1]).toMatchObject({ runId: 'scheduled-run', scheduleId: 'schedule' });
      } else {
        expect(h.closeContexts).toEqual([expect.objectContaining({ preserveAutoResumeIntent: false })]);
        expect(h.sendToAgent).toHaveBeenCalledTimes(1);
        expect(h.deps.continueSession).not.toHaveBeenCalled();
      }
    },
  );

  it('the drain-timeout close does not preserve the auto-resume intent for this error', async () => {
    const h = setup();
    h.pauseNextReadSessionRow();
    await h.failOnB();
    await flush();
    h.drainTimeoutClose();
    expect(h.closeContexts).toEqual([{ closeReason: 'unexpected', preserveAutoResumeIntent: false }]);
    expect(h.resetAutoResume).toHaveBeenCalledTimes(1);
  });

  it('closes before the lease is taken: still switches to this computer and continues the turn', async () => {
    const h = setup();
    h.pauseNextReadSessionRow();
    await h.failOnB();
    await flush();
    expect(h.deps.readSessionRow).toHaveBeenCalledTimes(1);
    h.drainTimeoutClose();
    expect(h.coordinator.getProviderGroupSwitchHoldId(SID)).not.toBeNull();
    await h.releaseAndSettle();
    expect(h.leaseResults[0]).not.toBeNull();
    expectSwitchedToLocalAndContinued(h);
  });

  it('control: lease taken before the close (close lands while waiting for B) also switches and continues', async () => {
    const h = setup();
    h.pauseNextProbe();
    await h.failOnB();
    await flush();
    expect(h.leaseResults).toEqual([expect.any(Object)]);
    h.drainTimeoutClose();
    await h.releaseAndSettle();
    expectSwitchedToLocalAndContinued(h);
  });

  it('a short disconnect still continues on B when the close lands before the lease', async () => {
    const h = setup({ bComesBack: true });
    h.pauseNextReadSessionRow();
    await h.failOnB();
    await flush();
    h.drainTimeoutClose();
    await h.releaseAndSettle();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.get(SID)?.memberKey).toBe(MAC_B.key);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession.mock.calls[0]?.[2]).toMatchObject({ agentReconnect: { computer: MAC_B.key } });
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
  });

  it('does not continue after the user stops during the window, even though the session was closed first', async () => {
    const h = setup();
    h.pauseNextReadSessionRow();
    await h.failOnB();
    await flush();
    h.drainTimeoutClose();
    h.coordinator.stop(SID);
    await h.releaseAndSettle();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  it('does not continue the old error once the user sends a new message during the window', async () => {
    const h = setup();
    h.pauseNextReadSessionRow();
    await h.failOnB();
    await flush();
    h.drainTimeoutClose();
    h.coordinator.enqueue(SID, item('q-2', 'something else'));
    h.service.noteUserAction(SID);
    await flush();
    await h.releaseAndSettle();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).not.toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
  });

  const B_LIMITED = { message: "You've hit your session limit", signals: { sdkError: 'rate_limit' } };
  function expectNothingDoneFor(h: ReturnType<typeof setup>) {
    expect(h.router.coolingUntil('anthropic', MAC_B.key)).toBeNull();
    expect(h.markTried).not.toHaveBeenCalled();
    expect(h.deps.directory.invalidate).not.toHaveBeenCalled();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  }

  it('control: a usage limit on B cools B, marks it tried and switches to this computer', async () => {
    const h = setup();
    await h.failOnB(B_LIMITED);
    await h.releaseAndSettle();
    expect(h.router.coolingUntil('anthropic', MAC_B.key, MODEL)).not.toBeNull();
    expect(h.markTried).toHaveBeenCalledWith(SID, MAC_B.key);
    expectSwitchedToLocalAndContinued(h);
    expect(h.closeContexts.at(-1)).toEqual({ closeReason: 'agent-switch', preserveAutoResumeIntent: true });
  });

  it('a new message sent while the checks are pending stops before cooling or marking B tried', async () => {
    const h = setup();
    h.pauseNextReadSessionRow();
    await h.failOnB(B_LIMITED);
    await flush();
    h.service.noteUserAction(SID);
    h.coordinator.enqueue(SID, item('q-2', 'something else'));
    await flush();
    await h.releaseAndSettle();
    expectNothingDoneFor(h);
    expect(h.sendToAgent).toHaveBeenCalledTimes(2);
    expect(h.sendToAgent.mock.calls[1]?.[1]).not.toEqual({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT });
  });

  it('changing the model while the checks are pending stops the switch even though the error is still shown', async () => {
    const h = setup();
    h.pauseNextReadSessionRow();
    await h.failOnB(B_LIMITED);
    await flush();
    h.service.noteUserAction(SID);
    h.coordinator.cancelUsageLimitWait(SID);
    await h.releaseAndSettle();
    expectNothingDoneFor(h);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  });

  function expectStoppedByStopAll(h: ReturnType<typeof setup>) {
    expect(h.noteSessionReset).toHaveBeenCalledWith(SID);
    expect(h.closeContexts.at(-1)).toEqual({ closeReason: 'requested', preserveAutoResumeIntent: false });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.fallback).not.toHaveBeenCalled();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
  }

  it('stop all while the checks are pending stops the switch', async () => {
    const h = setup();
    h.pauseNextReadSessionRow();
    await h.failOnB();
    await flush();
    await h.stopAll();
    await h.releaseAndSettle();
    expectStoppedByStopAll(h);
  });

  it('stop all while waiting for B to come back stops the switch', async () => {
    const h = setup();
    h.pauseNextProbe();
    await h.failOnB();
    await flush();
    expect(h.leaseResults).toEqual([expect.any(Object)]);
    await h.stopAll();
    await h.releaseAndSettle();
    expectStoppedByStopAll(h);
  });

  it('register wires stop all to the provider group without changing the shared explicit-stop reset', () => {
    expect(stopAllNoteSessionResetLines()).toEqual(STOP_ALL_NOTE_SESSION_RESET);
    const start = REGISTER_SOURCE.indexOf('function resetAutomaticRecoveryForExplicitStop(');
    const end = REGISTER_SOURCE.indexOf('\n}\n', start);
    expect(start).toBeGreaterThan(0);
    expect(REGISTER_SOURCE.slice(start, end)).not.toContain('providerGroupService');
  });

  async function relocateBeforeSend(h: ReturnType<typeof setup>, signal?: AbortSignal) {
    const moving = h.service.beforeSend(SID, signal ? { signal } : undefined);
    await flush();
    return moving;
  }

  it('control: before sending, a task on an offline B moves to this computer', async () => {
    const h = setup();
    await relocateBeforeSend(h);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);
    expect(h.row.agentDeviceId).toBeNull();
    expect(h.bindings.get(SID)?.memberKey).toBe(LOCAL.key);
  });

  it('retries a previously rejected member before persisting a fresh user message', async () => {
    const h = setup({ pausedB: true, prepareProviderGroupBeforeSend: true });
    h.deps.switchAgentLocation.mockRejectedValueOnce(Object.assign(
      new Error('[MODEL_SELECTION_UNAVAILABLE] the selected model is unavailable for this connection'),
      { codexErrorInfo: 'modelNotFound' },
    ));

    await expect(h.service.beforeSend(SID)).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(1);

    h.coordinator.enqueue(SID, item('fresh-send', 'send again'));
    await flush();

    expect(h.deps.switchAgentLocation).toHaveBeenCalledTimes(2);
    expect(h.persistedClientIds).toEqual(['fresh-send']);
  });

  it('stop all while the task is being moved before sending keeps it on B', async () => {
    const h = setup();
    h.pauseNextWriteBinding();
    const moving = relocateBeforeSend(h);
    await flush();
    expect(h.deps.writeBinding).toHaveBeenCalledTimes(1);
    await h.stopAll();
    h.release();
    await moving;
    await flush();
    expect(h.row.agentDeviceId).toBe(MAC_B.agentDeviceId);
    expect(h.bindings.get(SID)?.memberKey).toBe(MAC_B.key);
    expect(h.markTried.mock.calls.map(([, key]) => key)).toEqual([MAC_B.key]);
  });

  it('stopping the send while the task is being moved before sending keeps it on B', async () => {
    const h = setup();
    const controller = new AbortController();
    h.pauseNextWriteBinding();
    const moving = relocateBeforeSend(h, controller.signal);
    await flush();
    expect(h.deps.writeBinding).toHaveBeenCalledTimes(1);
    controller.abort();
    h.release();
    await moving;
    await flush();
    expect(h.row.agentDeviceId).toBe(MAC_B.agentDeviceId);
    expect(h.bindings.get(SID)?.memberKey).toBe(MAC_B.key);
  });
});

describe('pre-send native-session rebuild during scheduled auto-resume', () => {
  const SCHED_SID = 'task-presend-rebuild';
  const OVERLOAD = {
    message: 'Selected model is at capacity. Please try a different model.',
    reason: 'upstream-overload',
  };

  function setupPreSendRebuild(
    mode: 'success' | 'rebuild-send-failed' | 'explicit-close' | 'outside-presend-scope',
    closeReason: FakeSession['closeReason'] = 'runtime-refresh',
  ) {
    let running = false;
    let sendCall = 0;
    let preSendRebuildActive = false;
    const suppression = createRehydrateCloseSuppression({ debug: vi.fn(), warn: vi.fn() });
    const persistSuppressedError = vi.fn();
    const surfaceSuppressedError = vi.fn();
    const onAutoResumeFailed = vi.fn();
    const resetWireNotes = vi.fn();
    const pendingSchedulerAutoResumeRunBySession = new Map<string, { runId: string; attemptToken: number }>();

    let coordinator!: AgentInputCoordinator;
    const runtime = createAutoResumeRuntime({
      isSilentStopAutoResumeEnabled: () => false,
      isInterruptedTurnAutoResumeEnabled: () => true,
      guardLog: { debug: vi.fn(), warn: vi.fn() },
      bookkeeping: {
        persistSuppressedError,
        surfaceSuppressedError,
        markOutcome: vi.fn(),
        abandonTakeover: (sessionId, message, attemptToken) =>
          coordinator.abandonAutoResume(sessionId, message, attemptToken),
        onAutoResumeFailed: (sessionId, attemptToken) => {
          const current = pendingSchedulerAutoResumeRunBySession.get(sessionId);
          if (current && (attemptToken === undefined || current.attemptToken === attemptToken)) {
            pendingSchedulerAutoResumeRunBySession.delete(sessionId);
            onAutoResumeFailed(sessionId, current.runId, attemptToken);
          }
        },
        log: vi.fn(),
      },
      restoreAutoResumeRecovery: (sessionId, clientId, attemptToken) =>
        coordinator.restoreAutoResumeRecovery(sessionId, clientId, attemptToken),
      finishScheduledUsageLimitWait: vi.fn(),
      settleProviderGroupContinuation: vi.fn(),
    });

    const closeContexts: Array<{ closeReason: string; preserveAutoResumeIntent: boolean }> = [];
    let midSendInFlightFlag: boolean | null = null;
    let midSendAutoResumeFailedCalls: number | null = null;

    const lifecycle = createSessionBindingLifecycle<FakeSession, { closeReason: string; preserveAutoResumeIntent: boolean }>({
      log: { warn: vi.fn() },
      restoreInteractionListener: () => {},
      beforeReplace: () => {},
      onBind: () => {},
      broadcastStatus: () => {},
      captureCloseContext: createSessionCloseContextHarness<FakeSession>({
        getWiredSessionCloseReason: (session: FakeSession) => session.closeReason,
        getDirectAbortBoundaryForClosingSession: () => null,
        agentInputCoordinatorHolder: coordinator,
        pendingSchedulerAutoResumeRunBySession,
        pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
        pendingRuntimeRebuildAutoResumes: new WeakMap(),
        shouldPreserveRuntimeRebuildAutoResume: () => false,
        shouldPreserveSessionRuntimeFallbackAutoResume: () => false,
        shouldPreservePreSendAutoResume: (session: FakeSession, reason: string) =>
          shouldPreservePreSendAutoResumeRebuild({
            closeReason: reason,
            isRehydrateCloseSuppressed: suppression.isSuppressed(session.id),
            isPreSendAutoResumeRebuild: preSendRebuildActive,
            hasInFlightPreSendAutoResume: coordinator.hasInFlightPreSendAutoResume(session.id),
          }),
        shouldPreservePreSendInMemoryAutoResume: (session: FakeSession, reason: string) =>
          shouldPreservePreSendAutoResumeRebuild({
            closeReason: reason,
            isRehydrateCloseSuppressed: suppression.isSuppressed(session.id),
            isPreSendAutoResumeRebuild: preSendRebuildActive,
            hasInFlightPreSendAutoResume: coordinator.hasInFlightPreSendInMemoryAutoResume(session.id),
          }),
        shouldPreserveContinuationOnlyAutoResume: () => false,
      }),
      cleanupClosedSession: (session, context) => {
        closeContexts.push({
          closeReason: context.closeReason,
          preserveAutoResumeIntent: context.preserveAutoResumeIntent,
        });
        runSessionCloseCleanup(context.preserveAutoResumeIntent, {
          cleanupInteractions: () => {},
          preserveAutoResume: () => {},
          resetAutoResume: () => {
            runtime.interruptedTurnAutoResumeGuard.noteSessionReset(session.id);
            runtime.autoResumeBookkeeping.teardown(session.id);
          },
          shouldPreserveInputBoundary: () =>
            suppression.isSuppressed(session.id) || context.closeReason === 'runtime-refresh',
          closeInputCoordinator: (closeOptions) => coordinator.onSessionClosed(session.id, closeOptions),
          cleanupRuntimeState: () => {},
        });
      },
      beforeCloseTeardown: () => {},
      finalizeClosedSession: () => {},
    });

    function openSession(): FakeSession {
      const session: FakeSession = {
        id: SCHED_SID,
        closeReason: 'unexpected',
        listeners: new Set(),
        onStatusChange(listener) {
          this.listeners.add(listener);
          return () => this.listeners.delete(listener);
        },
        setInteractionListener: () => {},
        wasClosedByRuntime: () => false,
      };
      const registration = lifecycle.beginBinding(session);
      if (registration) lifecycle.attachStatusListener(registration);
      return session;
    }

    function closeSession(session: FakeSession, reason: FakeSession['closeReason']) {
      session.closeReason = reason;
      for (const listener of [...session.listeners]) listener('closed');
    }

    let live = openSession();

    const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (sessionId, _message, _createOpts, sendOpts) => {
      sendCall += 1;
      if (sendCall === 1) {
        const persist = sendOpts.persistUserMessage;
        (persist as { onPersisting?: () => void } | undefined)?.onPersisting?.();
        await persist?.onPersisted?.();
        sendOpts.onVendorTurnReserved?.(1);
        running = true;
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      }

      if (mode !== 'outside-presend-scope') preSendRebuildActive = true;
      try {
        if (mode === 'explicit-close') {
          closeSession(live, 'requested');
        } else {
          await suppression.withSuppressed(sessionId, async () => {
            closeSession(live, closeReason);
            contextRecoveryRebuilt({
              getCoordinator: () => coordinator,
              resetWireNotes,
            }, sessionId);
          });
        }

        midSendInFlightFlag = coordinator.hasInFlightPreSendAutoResume(sessionId);
        midSendAutoResumeFailedCalls = onAutoResumeFailed.mock.calls.length;

        if (mode === 'rebuild-send-failed' || mode === 'explicit-close' || mode === 'outside-presend-scope') {
          return {
            kind: 'host-send',
            accepted: false,
            code: 'LAZY_CREATE_FAILED',
            message: 'replacement startup failed',
          };
        }

        live = openSession();
        const persist = sendOpts.persistUserMessage;
        (persist as { onPersisting?: () => void } | undefined)?.onPersisting?.();
        await persist?.onPersisted?.();
        sendOpts.onVendorTurnReserved?.(2);
        running = true;
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      } finally {
        preSendRebuildActive = false;
      }
    });

    let retryAttemptToken = 0;
    coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent,
      steerToAgent: vi.fn(async () => {}),
      abortSession: vi.fn(async () => {}),
      isTurnRunning: () => running,
      hasPendingInteraction: () => false,
      getAgentKind: () => 'codex',
      getSdkSessionId: async () => 'native-codex-1',
      hasAssistantProgressAfter: async () => true,
      emitProjection: () => {},
      isResumableTurnErrorCandidate: () => true,
      onResumableTurnError: (sessionId, signals, queued) => {
        const decision = runtime.interruptedTurnAutoResumeGuard.onInterruptedTurn(sessionId, Date.now());
        if (decision.action !== 'resume') return null;
        retryAttemptToken = decision.attemptToken;
        runtime.autoResumeBookkeeping.beginAttempt(sessionId, decision.attemptToken);
        runtime.autoResumeBookkeeping.stashSuppressedError(sessionId, signals, decision.attemptToken);
        if (queued.origin?.kind === 'scheduler' && queued.origin.runId) {
          pendingSchedulerAutoResumeRunBySession.set(sessionId, {
            runId: queued.origin.runId,
            attemptToken: decision.attemptToken,
          });
        }
        return {
          error: signals.message,
          reason: signals.reason,
          attempt: decision.attempt,
          maxAttempts: decision.maxAttempts,
          sessionTotal: decision.sessionTotal,
        };
      },
      onUiRetry: (sessionId, clientId, source, attemptToken) => {
        runtime.autoResumeBookkeeping.claimSuppressedErrorForRetry(sessionId, clientId, source);
        if (source === 'auto' && attemptToken !== undefined) {
          runtime.autoResumeBookkeeping.bindSuppressedErrorToClient(sessionId, attemptToken, clientId);
        }
      },
      onDispatchedUserTurn: (sessionId, dispatchedItem) => {
        const token = runtime.autoResumeAttemptToken(dispatchedItem);
        if (token !== null) {
          runtime.autoResumeBookkeeping.discardSuppressedError(sessionId, token);
          const current = pendingSchedulerAutoResumeRunBySession.get(sessionId);
          if (current?.attemptToken === token) {
            pendingSchedulerAutoResumeRunBySession.delete(sessionId);
          }
        }
      },
      onDiscardedQueuedMessage: (sessionId, discardedItem) => {
        if (discardedItem.autoResume) {
          runtime.settleUndispatchedInterruptedAutoResume(sessionId, discardedItem);
        }
      },
      onUndispatchedUserTurn: (sessionId, undispatchedItem) => {
        if (undispatchedItem.autoResume) {
          runtime.settleUndispatchedInterruptedAutoResume(sessionId, undispatchedItem);
        }
      },
    });

    return {
      coordinator,
      runtime,
      sendToAgent,
      closeContexts,
      persistSuppressedError,
      surfaceSuppressedError,
      onAutoResumeFailed,
      resetWireNotes,
      pendingSchedulerAutoResumeRunBySession,
      getRetryAttemptToken: () => retryAttemptToken,
      getMidSendInFlightFlag: () => midSendInFlightFlag,
      getMidSendAutoResumeFailedCalls: () => midSendAutoResumeFailedCalls,
      setRunning: (next: boolean) => { running = next; },
    };
  }

  it.each(['runtime-refresh', 'requested'] as const)(
    'preserves scheduler auto-resume across pre-send %s rebuild and settles cleanly on dispatch',
    async (closeReason) => {
      const h = setupPreSendRebuild('success', closeReason);
      const scheduled = {
        ...item('sched-input-1', 'Follow PR #14122'),
        origin: { kind: 'scheduler' as const, scheduleId: 'sched-14122', scheduleName: 'PR #14122', runId: 'run-14122' },
      };
      h.coordinator.enqueue(SCHED_SID, scheduled);
      await flush();
      expect(h.sendToAgent).toHaveBeenCalledTimes(1);

      h.setRunning(false);
      h.coordinator.onTurnEvent(SCHED_SID, 'error', OVERLOAD.message, OVERLOAD);
      await flush();
      const token = h.getRetryAttemptToken();
      expect(token).toBeGreaterThan(0);
      expect(h.pendingSchedulerAutoResumeRunBySession.get(SCHED_SID)).toEqual({ runId: 'run-14122', attemptToken: token });

      const outcome = await h.coordinator.autoRetryLastError(SCHED_SID, token);
      expect(outcome).toBe('resumed');
      await flush();

      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(h.closeContexts).toEqual([{ closeReason, preserveAutoResumeIntent: true }]);
      expect(h.getMidSendInFlightFlag()).toBe(true);
      expect(h.getMidSendAutoResumeFailedCalls()).toBe(0);
      expect(h.resetWireNotes).toHaveBeenCalledWith(SCHED_SID);
      expect(h.onAutoResumeFailed).not.toHaveBeenCalled();
      expect(h.persistSuppressedError).not.toHaveBeenCalled();

      h.setRunning(false);
      h.coordinator.onTurnEvent(SCHED_SID, 'done');
      await flush();
      expect(h.coordinator.getProjection(SCHED_SID).error).toBeNull();
      expect(h.pendingSchedulerAutoResumeRunBySession.has(SCHED_SID)).toBe(false);
    },
  );

  it.each(['scheduled', 'interactive'] as const)(
    'keeps pre-vendor recovery intact across contextRecoveryRebuilt so a later replacement send failure restores error surfacing (%s)',
    async (originKind) => {
      const h = setupPreSendRebuild('rebuild-send-failed');
      const input = originKind === 'scheduled'
        ? {
            ...item('sched-input-2', 'Follow PR #14094'),
            origin: { kind: 'scheduler' as const, scheduleId: 'sched-14094', scheduleName: 'PR #14094', runId: 'run-14094' },
          }
        : item('user-input-2', 'Continue fixing the bug');
      h.coordinator.enqueue(SCHED_SID, input);
      await flush();

      h.setRunning(false);
      h.coordinator.onTurnEvent(SCHED_SID, 'error', OVERLOAD.message, OVERLOAD);
      await flush();
      const token = h.getRetryAttemptToken();

      expect(await h.coordinator.autoRetryLastError(SCHED_SID, token)).toBe('resumed');
      await flush();

      expect(h.closeContexts).toEqual([{ closeReason: 'runtime-refresh', preserveAutoResumeIntent: true }]);
      expect(h.getMidSendAutoResumeFailedCalls()).toBe(0);
      expect(h.resetWireNotes).toHaveBeenCalledWith(SCHED_SID);
      expect(h.persistSuppressedError).toHaveBeenCalledTimes(1);
      expect(h.surfaceSuppressedError).toHaveBeenCalledTimes(1);
      if (originKind === 'scheduled') {
        expect(h.onAutoResumeFailed).toHaveBeenCalledTimes(1);
        expect(h.onAutoResumeFailed).toHaveBeenCalledWith(SCHED_SID, 'run-14094', token);
        expect(h.coordinator.getProjection(SCHED_SID)).toMatchObject({
          error: OVERLOAD.message,
          recovery: null,
        });
      } else {
        expect(h.onAutoResumeFailed).not.toHaveBeenCalled();
        expect(h.coordinator.getProjection(SCHED_SID)).toMatchObject({
          error: OVERLOAD.message,
          recovery: { kind: 'active-turn' },
        });
      }
    },
  );

  it.each([
    ['explicit-close', 'requested'] as const,
    ['outside-presend-scope', 'runtime-refresh'] as const,
  ])(
    'still tears down auto-resume on %s (%s)',
    async (mode, expectedCloseReason) => {
      const h = setupPreSendRebuild(mode, expectedCloseReason);
      const scheduled = {
        ...item('sched-input-3', 'Follow PR #14070'),
        origin: { kind: 'scheduler' as const, scheduleId: 'sched-14070', scheduleName: 'PR #14070', runId: 'run-14070' },
      };
      h.coordinator.enqueue(SCHED_SID, scheduled);
      await flush();

      h.setRunning(false);
      h.coordinator.onTurnEvent(SCHED_SID, 'error', OVERLOAD.message, OVERLOAD);
      await flush();
      const token = h.getRetryAttemptToken();

      expect(await h.coordinator.autoRetryLastError(SCHED_SID, token)).toBe('resumed');
      await flush();

      expect(h.closeContexts).toEqual([{ closeReason: expectedCloseReason, preserveAutoResumeIntent: false }]);
      expect(h.getMidSendAutoResumeFailedCalls()).toBe(1);
      expect(h.onAutoResumeFailed).toHaveBeenCalledTimes(1);
    },
  );
});

describe('runtime self-close preserves active provider-group switch hold', () => {
  it('preserves provider-group recovery when terminal error drain self-closes before agent-switch', () => {
    const coordinator = {
      hasUsageLimitRecovery: () => false,
      hasProviderGroupSwitchHold: () => true,
    };
    const capture = createSessionCloseContextHarness<FakeSession>({
      getWiredSessionCloseReason: (session: FakeSession) => session.closeReason,
      getDirectAbortBoundaryForClosingSession: () => null,
      agentInputCoordinatorHolder: coordinator,
      pendingSchedulerAutoResumeRunBySession: new Map(),
      pendingContinuationOnlyAutoResumeRebuilds: new WeakMap(),
      pendingRuntimeRebuildAutoResumes: new WeakMap(),
      shouldPreserveRuntimeRebuildAutoResume: () => false,
      shouldPreserveSessionRuntimeFallbackAutoResume: () => false,
      shouldPreservePreSendAutoResume: () => false,
      shouldPreservePreSendInMemoryAutoResume: () => false,
      shouldPreserveContinuationOnlyAutoResume: () => false,
    });

    const runtimeClosed: FakeSession = {
      id: SID,
      closeReason: 'unexpected',
      listeners: new Set(),
      onStatusChange: () => () => {},
      setInteractionListener: () => {},
      wasClosedByRuntime: () => true,
    };
    const explicitClosed: FakeSession = {
      ...runtimeClosed,
      closeReason: 'requested',
      wasClosedByRuntime: () => false,
    };

    const runtimeContext = capture(runtimeClosed);
    const explicitContext = capture(explicitClosed);
    expect(runtimeContext.preserveAutoResumeIntent).toBe(true);
    expect(runtimeContext.holdTurnEndForAutoResume).toBe(true);
    expect(explicitContext.preserveAutoResumeIntent).toBe(false);
    expect(explicitContext.holdTurnEndForAutoResume).toBe(false);
  });
});
