import { describe, expect, it, vi } from 'vitest';

vi.mock('../botDelegationHistory.js', () => ({
  hasExplicitSessionTaskModel: vi.fn(async () => false),
}));
vi.mock('../../maker-host/active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: [{ id: 'gateway-a', auth: { method: 'apiKey' } }] }),
}));
vi.mock('../../usageBroadcaster.js', () => ({}));
vi.mock('../../usage/subscriptionAccountUsage.js', () => ({}));

import { classifyCodexError } from '../../../../../../packages/maker-core/src/agents/codex/translator.js';
import { subscriptionFamilyOf } from '../../usage/accountUsageLimit.js';
import { readTerminalTurnErrorSignals } from '../terminalTurnErrorSignals.js';
import { resolveSessionUsageReset } from '../sessionUsageReset.js';
import { UsageLimitAutoResume, USAGE_LIMIT_RESUME_BUFFER_MS } from '../usageLimitAutoResume.js';
import {
  modelGroupCandidateKey,
  type ModelGroupCandidate,
  type ModelGroupRoute,
} from '../../../shared/modelGroups.js';
import { computeModelGroupSwitchOffer } from '../../model-groups/switchOffer.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps, type AgentInputSendOpts } from '../agent-input-coordinator.js';
import { AutoResumeBookkeeping } from '../autoResumeBookkeeping.js';
import { classifyChildTaskTerminalEventFailure, classifyChildTaskTerminalFailure } from '../childTaskFailureReceiptCore.js';
import { createInterruptedTurnAutoResumeHooks } from '../interruptedTurnAutoResumeHooks.js';
import { InterruptedTurnAutoResumeGuard, type InterruptedTurnErrorSignals } from '../interruptedTurnAutoResume.js';
import { modelGroupFailureScope, modelGroupSwitchCause } from '../botCandidateRecovery.js';
import {
  createSessionRuntimeFallback,
  type FallbackRouteProfile,
  type ModelGroupRecovery,
} from '../sessionRuntimeFallback.js';
import type { SessionRuntimeProfile } from '../sessionRuntimeControl.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';

const SESSION_ID = 'child-task-session';
const ORIGINAL_INPUT = 'inspect fixtures and report the result';
const FIXED_REPLY = 'B fixed reply';
const ERROR_MESSAGE = '429 usage_limit_reached: The usage limit has been reached. Try again at 5:30 PM.';
const ERROR_SIGNALS: InterruptedTurnErrorSignals = {
  errorStatus: 429,
  codexErrorInfo: 'usageLimitExceeded',
  usageLimit: true,
  message: ERROR_MESSAGE,
};

const flush = async () => {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
};

function contentOf(message: Parameters<AgentInputCoordinatorDeps['sendToAgent']>[1]): string {
  if (typeof message === 'string') return message;
  return typeof message.content === 'string'
    ? message.content
    : message.content.flatMap(block => typeof block.text === 'string' ? [block.text] : []).join('');
}

function makeChildInput(route: Pick<ModelGroupCandidate, 'providerId' | 'model'>): AgentInputQueuedMessage {
  return {
    clientId: 'child-original-input',
    text: ORIGINAL_INPUT,
    persistedContent: ORIGINAL_INPUT,
    model: route.model,
    effort: 'high',
    permissionMode: 'auto',
    workingDir: '/repo',
    origin: { kind: 'session', senderSessionId: 'parent-session', displayText: ORIGINAL_INPUT },
    autoReviewUserText: { kind: 'agent-request' },
    chatMessage: {
      clientId: 'child-original-input',
      role: 'user',
      content: ORIGINAL_INPUT,
      isStreaming: false,
      createdAt: '2026-12-23T00:00:00.000Z',
    },
    createOpts: {
      agentKind: 'codex',
      workingDir: '/repo',
      model: route.model,
      providerId: route.providerId,
      effort: 'high',
      permissionMode: 'auto',
    },
  };
}

function createModelGroupRecoveryHarness(candidates: ModelGroupCandidate[], current: ModelGroupCandidate,
  strategy: ModelGroupRoute['strategy'] = 'expiring') {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const currentRoute = { ...current, effort: 'high', fastMode: false as const };
  let running = false;
  let turnGeneration = 1;
  const runtime = { instanceId: 'child-runtime' };
  const dispatches: Array<{
    sessionId: string;
    providerId: string;
    model: string;
    content: string;
    autoResume: boolean;
    attemptToken?: number;
    autoResumeInfo?: unknown;
    agentSwitch?: unknown;
  }> = [];
  const replies: string[] = [];
  const projections: unknown[] = [];
  const applied: Array<{ sessionId: string; model: string; providerId: string | null | undefined; options: Record<string, unknown> }> = [];
  const binding = {
    selection: { type: 'route' as const, id: 'custom-gateway' },
    pickedKey: modelGroupCandidateKey(current),
    at: 1,
  };
  const visited = new Set<string>();
  const bindingCommits: string[] = [];
  let profiles: {
    effective: SessionRuntimeProfile;
    control: { pending: unknown; generation: number; visitedRoutes: string[]; coolingRoutes: string[]; fallbackHop: number };
  } = {
    effective: { agentKind: 'codex', model: current.model, providerId: current.providerId, effort: 'high', fastMode: false },
    control: { pending: null, generation: 0, visitedRoutes: [], coolingRoutes: [], fallbackHop: 0 },
  };
  const config = {
    routes: [{
      id: 'custom-gateway',
      name: 'Custom Gateway',
      strategy,
      candidates,
    }],
  };
  const modelGroupInputs = new WeakMap<object, 'enabled' | 'disabled'>();
  const autoRetryCalls: Array<{ sessionId: string; attemptToken: number; resumeExtra?: unknown }> = [];
  const resumeQuotaWait = vi.fn();
  const resumeNetworkWait = vi.fn();
  const persistSuppressedError = vi.fn();
  const surfaceSuppressedError = vi.fn();
  const abandonTakeover = vi.fn();
  const onUsageLimitedTurnError = vi.fn();
  const onRejectedUserTurn = vi.fn();
  const onUndispatchedInputFailure = vi.fn();

  const readModelGroupFallbackCandidate = vi.fn(async (
    sessionId: string,
    profile: FallbackRouteProfile,
    visitedRoutes: readonly string[],
    recovery: Omit<ModelGroupRecovery, 'locationUnavailable'> & { unavailableDeviceId?: string },
  ) => {
    const mergedVisited = new Set([...visitedRoutes, ...visited]);
    const offer = await computeModelGroupSwitchOffer({
      readBinding: () => binding,
      readSession: async () => ({
        source: 'desktop', agentKind: 'codex', providerId: profile.providerId, model: profile.model,
        remoteHostId: null, agentDeviceId: null, orcaRole: null, contextTokens: null, effort: 'high', fastMode: false,
      }),
      isShared: () => false,
      hasGoal: async () => false,
      now: () => Date.now(),
      config: () => config,
      candidateFacts: async (route: ModelGroupRoute) => route.candidates.map(candidate => ({
        available: true,
        modelName: candidate.model === 'model-a' ? 'Model A' : 'Model B',
        sourceName: candidate.providerId === 'gateway-a' ? 'Gateway A' : candidate.providerId === 'gateway-b' ? 'Gateway B' : 'Custom Gateway',
        windows: null,
        effort: 'high',
      })),
    }, sessionId, {
      ...recovery,
      current: { agentKind: 'codex', providerId: profile.providerId ?? '', model: profile.model, effort: 'high', fastMode: false },
      visited: mergedVisited,
      recordUnavailable: (candidate: ModelGroupCandidate) => {
        const key = modelGroupCandidateKey(candidate);
        visited.add(key);
        profiles.control.visitedRoutes = [...visited];
      },
    } as never);
    if (!offer) return { candidate: null };
    return {
      candidate: {
        agentKind: offer.agentKind === 'cc' ? 'claude-code' as const : offer.agentKind,
        providerId: offer.providerId,
        model: offer.model,
        agentDeviceId: offer.agentDeviceId ?? null,
        accountId: offer.accountId,
        effort: (offer.effort as SessionRuntimeProfile['effort']) ?? null,
        fastMode: offer.fastMode ?? false,
      } as FallbackRouteProfile,
      labels: { from: offer.fromLabel ?? profile.model, to: `${offer.modelName} · ${offer.sourceName}` },
      bindCommittedRoute: (committed: FallbackRouteProfile) => {
        if (!committed.providerId) return;
        binding.pickedKey = modelGroupCandidateKey({
          agentKind: 'codex',
          providerId: committed.providerId,
          model: committed.model,
          agentDeviceId: committed.agentDeviceId || undefined,
          accountId: committed.accountId,
        });
        bindingCommits.push(binding.pickedKey);
      },
    };
  });

  const applySessionRuntimeSelection = vi.fn(async (
    sessionId: string,
    model: string,
    providerId: string | null | undefined,
    selection: { effort: FallbackRouteProfile['effort']; fastMode: boolean | 'ultrafast' },
    options: Record<string, unknown>,
  ) => {
    applied.push({ sessionId, model, providerId, options: { ...options, selection } });
    currentRoute.model = model;
    currentRoute.providerId = providerId ?? '';
    currentRoute.effort = selection.effort as 'high';
    currentRoute.fastMode = selection.fastMode as false;
    profiles = {
      effective: { agentKind: 'codex', model, providerId: providerId ?? null, effort: selection.effort, fastMode: selection.fastMode },
      control: { ...profiles.control, pending: null, generation: profiles.control.generation + 1 },
    };
    return {
      deferred: false,
      superseded: false,
      persistedRoute: true as const,
      generation: profiles.control.generation,
      effectiveModelId: model,
      effectiveProviderId: providerId ?? null,
    };
  });

  const fallback = createSessionRuntimeFallback<{ agentKind: string }>({
    maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
    readSessionRuntimeProfiles: async () => profiles,
    canApplyAutomaticRuntimeSelection: () => true,
    readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
    readModelGroupFallbackCandidate,
    readSessionAgentDeviceId: async () => null,
    readSessionRuntimeFallbackSettings: () => ({ enabled: true }),
    getDesktopProviderService: vi.fn() as never,
    pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
    applySessionRuntimeSelection,
    getPendingCredentialSwitchTarget: () => null,
    clearPendingCredentialSwitchForSession: vi.fn(),
    broadcastSessionRuntimeProjection: vi.fn(async () => {}),
    agentSwitchDeps: {} as never,
    performSessionAgentSwitch: vi.fn() as never,
    runtimeSelectionRequiresModelWindowConfirmation: () => false,
    log,
  });

  let resumableCandidate: NonNullable<AgentInputCoordinatorDeps['isResumableTurnErrorCandidate']> = () => false;
  let resumableTurnError: NonNullable<AgentInputCoordinatorDeps['onResumableTurnError']> = () => null;
  const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (
    sessionId,
    message,
    _createOpts,
    sendOpts: AgentInputSendOpts,
  ) => {
    const content = contentOf(message);
    dispatches.push({
      sessionId,
      providerId: currentRoute.providerId,
      model: currentRoute.model,
      content,
      autoResume: sendOpts.persistUserMessage?.autoResume === true,
      ...(sendOpts.turnAttemptToken !== undefined ? { attemptToken: sendOpts.turnAttemptToken } : {}),
      ...(sendOpts.persistUserMessage?.autoResumeInfo ? { autoResumeInfo: sendOpts.persistUserMessage.autoResumeInfo } : {}),
      ...(sendOpts.persistUserMessage?.autoResumeInfo?.agentSwitch
        ? { agentSwitch: sendOpts.persistUserMessage.autoResumeInfo.agentSwitch } : {}),
    });
    sendOpts.onVendorTurnReserved?.(turnGeneration);
    sendOpts.persistUserMessage?.onPersisting?.();
    await sendOpts.persistUserMessage?.onPersisted?.();
    running = true;
    if (currentRoute.model === 'model-b') replies.push(FIXED_REPLY);
    return { kind: 'session-dispatch', source: 'codex', dispatched: true } as const;
  });

  const coordinator = new AgentInputCoordinator({
    sendToAgent,
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => { running = false; }),
    isTurnRunning: () => running,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex',
    getSdkSessionId: async () => 'native-session',
    getTurnSessionIdentity: () => runtime,
    closeSessionForRebuild: vi.fn(async () => {}),
    createUserMessage: vi.fn(async () => ({}) as never),
    touchUserSend: vi.fn(async () => {}),
    hasAssistantProgressAfter: async () => false,
    isResumableTurnErrorCandidate: (signals, item) => resumableCandidate(signals, item),
    onResumableTurnError: (sessionId, signals, item) => resumableTurnError(sessionId, signals, item),
    onUsageLimitedTurnError,
    onRejectedUserTurn,
    onUndispatchedInputFailure,
    onResumableTurnErrorDiscarded: vi.fn(),
    onPersistedSendRejected: vi.fn(),
    emitProjection: projection => { projections.push(projection); },
    beforeDispatchUserTurn: vi.fn(),
    onDispatchedUserTurn: vi.fn((sessionId, item) => {
      const token = item.autoResume ? (item.autoResumeInfo?.sessionTotal ?? null) : null;
      if (token !== null) bookkeeping.discardSuppressedError(sessionId, token);
    }),
    resolveSessionReferences: async () => [],
    refreshAgentReferencesBeforeDispatch: async () => {},
    screenUserMessage: async () => ({ action: 'allow' as const }),
    getObservedCurrentTurnTerminal: () => ({ kind: 'none' }),
  });
  const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log, random: () => 0.5 });
  const bookkeeping = new AutoResumeBookkeeping({
    persistSuppressedError,
    surfaceSuppressedError,
    markOutcome: vi.fn(),
    rollbackGuardPendingResume: (sessionId, attemptToken) => {
      if (attemptToken !== undefined) guard.noteResumeSendFailed(sessionId, attemptToken);
    },
    abandonTakeover: (sessionId, message, attemptToken, persistId) => {
      abandonTakeover(sessionId, message, attemptToken, persistId);
      coordinator.abandonAutoResume(sessionId, message, attemptToken, persistId);
    },
  });
  const hooks = createInterruptedTurnAutoResumeHooks<{ agentKind: string; remoteHostId?: string | null }>({
    inputCoordinator: {
      isExecutionPaused: sessionId => coordinator.isExecutionPaused(sessionId),
      isAutoResumeAttemptCurrent: (sessionId, attemptToken) => coordinator.isAutoResumeAttemptCurrent(sessionId, attemptToken),
      autoRetryLastError: async (sessionId, attemptToken, resumeExtra) => {
        autoRetryCalls.push({ sessionId, attemptToken, ...(resumeExtra ? { resumeExtra } : {}) });
        return coordinator.autoRetryLastError(sessionId, attemptToken, resumeExtra);
      },
    },
    interruptedTurnAutoResumeGuard: guard,
    autoResumeBookkeeping: bookkeeping,
    resumeQuotaWait,
    resumeNetworkWait,
    saveTurnStartedAtForDeferred: vi.fn(),
    beginSchedulerAutoResume: vi.fn(),
    getStableSessionForTurnBoundary: () => null,
    pendingContinuationOnlyAutoResumeRebuilds: new Map(),
    maybeApplySessionRuntimeFallback: fallback,
    pendingSessionRuntimeFallbackRebuilds: new WeakMap(),
    providerGroupHeldErrors: { stash: vi.fn() },
    providerGroupHeldTerminals: { stash: vi.fn() },
    pendingSchedulerAutoResumeRunBySession: new Map(),
    notifySchedulerAutoResumeFailed: vi.fn(),
    autoResumeAttemptToken: item => item.autoResumeInfo?.sessionTotal ?? null,
    botFallbackInputs: new WeakSet(),
    modelGroupInputs: {
      get: opts => modelGroupInputs.get(opts),
      isInterruptedTurnAutoResumeEnabled: () => true,
    },
    log,
  });
  resumableCandidate = hooks.canRecoverTurn;
  resumableTurnError = hooks.onResumableTurnError;

  const startInput = async () => {
    const item = makeChildInput(current);
    modelGroupInputs.set(item.createOpts, 'enabled');
    await coordinator.ensureQueueRestored(SESSION_ID);
    coordinator.enqueue(SESSION_ID, item);
    await flush();
    return item;
  };

  const startDirectInput = () => {
    const item = makeChildInput(current);
    modelGroupInputs.set(item.createOpts, 'enabled');
    dispatches.push({
      sessionId: SESSION_ID,
      providerId: currentRoute.providerId,
      model: currentRoute.model,
      content: ORIGINAL_INPUT,
      autoResume: false,
    });
    coordinator.rememberDirectSessionInput(runtime, 1, item, coordinator.getInputAbortSignal(SESSION_ID), {
      permissionMode: 'auto', planMode: false,
    });
    return item;
  };

  return {
    coordinator,
    hooks,
    guard,
    bookkeeping,
    startInput,
    startDirectInput,
    dispatches,
    replies,
    projections,
    applied,
    binding,
    visited,
    bindingCommits,
    autoRetryCalls,
    resumeQuotaWait,
    resumeNetworkWait,
    persistSuppressedError,
    surfaceSuppressedError,
    abandonTakeover,
    onUsageLimitedTurnError,
    onRejectedUserTurn,
    onUndispatchedInputFailure,
    log,
    setRunning: (value: boolean) => { running = value; },
  };
}

describe('custom gateway model group running child task recovery', () => {
  it('waits for the Codex gateway clock and retries once when the group has no independent backup', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 23, 19, 40));
    try {
      const current: ModelGroupCandidate = { agentKind: 'codex', providerId: 'gateway-a', model: 'model-a' };
      const h = createModelGroupRecoveryHarness([current, { ...current, model: 'model-b' }], current, 'weighted');
      const { coordinator } = h;
      const readLocalLimit = vi.fn();
      const readPoolReset = vi.fn();
      const usage = new UsageLimitAutoResume({
        now: Date.now, random: () => 0, setTimer: setTimeout,
        clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
        isEligible: async () => true,
        resolveResetAt: (sessionId, signals) => resolveSessionUsageReset({
          sessionId, agentKind: 'codex', providerId: current.providerId, modelId: current.model,
          agentDeviceId: null, remoteHostId: null, sdkSessionId: 'native-session',
        }, signals, {
          now: Date.now, scopeKey: () => 'owner', localFamilyOf: subscriptionFamilyOf,
          readLocalLimit, readPoolReset, readRemoteProviders: vi.fn(), readRemoteLimit: vi.fn(), unavailable: vi.fn(),
        }),
        arm: (id, token, at) => coordinator.armUsageLimitWait(id, token, at),
        isCurrent: (id, token) => coordinator.isUsageLimitWaitCurrent(id, token),
        cancel: (id, token) => coordinator.cancelUsageLimitWait(id, token),
        continueSession: (id, token, info) => coordinator.continueAfterUsageLimitReset(id, token, info),
        log: h.log.info,
      });
      h.resumeQuotaWait.mockImplementation(coordinator.resumeModelGroupQuotaWait.bind(coordinator));
      h.onUsageLimitedTurnError.mockImplementation((id, signals, _item, token) => usage.onTurnError(id, signals, token));
      await h.startInput();
      h.setRunning(false);
      const { data } = classifyCodexError({
        message: 'HTTP 429 usage_limit_reached: try again at 7:50 PM', codexErrorInfo: 'usageLimitExceeded',
      });
      const event = { type: 'error' as const, source: 'codex' as const, data };
      const { message, signals } = readTerminalTurnErrorSignals(event, event, { providerId: current.providerId });
      coordinator.onTurnEvent(SESSION_ID, 'error', message, signals, {
        sessionInstanceId: 'child-runtime', sessionTurnGeneration: 1,
      });
      expect(coordinator.isAutoResumePending(SESSION_ID)).toBe(true);
      h.bookkeeping.stashSuppressedError(SESSION_ID, { message, ...signals }, coordinator.getAutoResumeAttemptToken(SESSION_ID));
      await vi.advanceTimersByTimeAsync(0);
      expect(h.resumeQuotaWait).toHaveBeenCalledOnce();
      expect(h.onUsageLimitedTurnError).toHaveBeenCalledOnce();
      const resumeAt = new Date(2026, 11, 23, 19, 50).getTime() + USAGE_LIMIT_RESUME_BUFFER_MS;
      expect(coordinator.getProjection(SESSION_ID).usageLimitWait).toEqual({ resumeAt });
      expect(readLocalLimit).not.toHaveBeenCalled();
      expect(readPoolReset).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(resumeAt - Date.now() - 1);
      expect(h.dispatches).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.dispatches).toHaveLength(2);
      expect(h.dispatches[1]).toMatchObject({ providerId: current.providerId, content: ORIGINAL_INPUT });
    } finally {
      vi.useRealTimers();
    }
  });

  it('switches to an independent gateway B on the 429 without a reset time and replays the original input once', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 23, 2, 0, 0));
    try {
      const current: ModelGroupCandidate = { agentKind: 'codex', providerId: 'gateway-a', model: 'model-a' };
      const backup: ModelGroupCandidate = { agentKind: 'codex', providerId: 'gateway-b', model: 'model-b' };
      const h = createModelGroupRecoveryHarness([current, backup], current);
      await h.startInput();
      expect(h.dispatches).toHaveLength(1);
      expect(h.dispatches[0]).toMatchObject({
        sessionId: SESSION_ID, providerId: 'gateway-a', model: 'model-a',
        content: ORIGINAL_INPUT, autoResume: false,
      });
      h.setRunning(false);
      const event = { type: 'error' as const, source: 'codex', data: { ...ERROR_SIGNALS, isTerminal: true } };
      expect(classifyChildTaskTerminalEventFailure(event as never)).toBe('quota-exceeded');
      h.coordinator.onTurnEvent(SESSION_ID, 'error', ERROR_MESSAGE, ERROR_SIGNALS, {
        sessionInstanceId: 'child-runtime', sessionTurnGeneration: 1,
      });
      if (h.coordinator.isAutoResumePending(SESSION_ID)) {
        h.bookkeeping.stashSuppressedError(SESSION_ID, { ...ERROR_SIGNALS }, h.coordinator.getAutoResumeAttemptToken(SESSION_ID));
      }
      expect(modelGroupFailureScope(ERROR_SIGNALS)).toBe('connection');
      expect(modelGroupSwitchCause(ERROR_SIGNALS, 'connection')).toBe('usage-limit');
      expect(classifyChildTaskTerminalFailure({ ...ERROR_SIGNALS, isTerminal: true })).toBe('quota-exceeded');
      expect(h.coordinator.isAutoResumePending(SESSION_ID)).toBe(true);
      expect(h.coordinator.getProjection(SESSION_ID).error).toBeNull();
      const scheduled = h.log.info.mock.calls.find(call => call[0] === 'interrupted-turn auto-resume scheduled');
      expect(scheduled?.[1]).toMatchObject({
        sessionId: SESSION_ID, attemptToken: 1, delayMs: 0,
      });

      await vi.advanceTimersByTimeAsync(0);
      await flush();

      expect(h.autoRetryCalls).toEqual([{
        sessionId: SESSION_ID,
        attemptToken: 1,
        resumeExtra: { agentSwitch: { from: 'Model A · Gateway A', to: 'Model B · Gateway B', cause: 'usage-limit' } },
      }]);
      expect(h.dispatches).toHaveLength(2);
      expect(h.dispatches[1]).toMatchObject({
        sessionId: SESSION_ID,
        providerId: 'gateway-b',
        model: 'model-b',
        content: ORIGINAL_INPUT,
        autoResume: true,
        attemptToken: 1,
        autoResumeInfo: {
          recoveryAction: 'switch-source',
          attempt: 1,
          sessionTotal: 1,
          agentSwitch: { from: 'Model A · Gateway A', to: 'Model B · Gateway B', cause: 'usage-limit' },
        },
      });
      expect(h.applied).toHaveLength(1);
      expect(h.applied[0]).toMatchObject({
        sessionId: SESSION_ID,
        providerId: 'gateway-b',
        model: 'model-b',
      });
      expect(h.binding.selection).toEqual({ type: 'route', id: 'custom-gateway' });
      expect(h.binding.pickedKey).toBe(modelGroupCandidateKey(backup));
      expect(h.bindingCommits).toEqual([modelGroupCandidateKey(backup)]);
      expect(h.visited.has(modelGroupCandidateKey(current))).toBe(true);
      expect(h.visited.has(modelGroupCandidateKey(backup))).toBe(false);
      expect(h.resumeQuotaWait).not.toHaveBeenCalled();
      expect(h.resumeNetworkWait).not.toHaveBeenCalled();
      expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
      expect(h.surfaceSuppressedError).not.toHaveBeenCalled();
      expect(h.abandonTakeover).not.toHaveBeenCalled();
      expect(h.log.info.mock.calls.some(call => call[0] === 'usage-limit auto-resume scheduled')).toBe(false);
      expect(h.replies).toEqual([FIXED_REPLY]);

      h.setRunning(false);
      h.coordinator.onTurnEvent(SESSION_ID, 'done');
      await flush();
      const completed = h.coordinator.getProjection(SESSION_ID);
      expect(completed).toMatchObject({
        error: null,
        recovery: null,
        pendingQueue: [],
      });
      expect(completed.autoResumePending).toBeUndefined();
      expect(h.bookkeeping.hasSuppressedError(SESSION_ID)).toBe(false);
      expect(h.dispatches).toHaveLength(2);
      expect(h.persistSuppressedError).not.toHaveBeenCalled();
      expect(h.surfaceSuppressedError).not.toHaveBeenCalled();
      expect(h.onRejectedUserTurn).not.toHaveBeenCalled();
      expect(h.onUndispatchedInputFailure).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('replays a directly sent child task input once on B after the A 429 without surfacing a child failure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 23, 2, 0, 0));
    try {
      const current: ModelGroupCandidate = { agentKind: 'codex', providerId: 'gateway-a', model: 'model-a' };
      const backup: ModelGroupCandidate = { agentKind: 'codex', providerId: 'gateway-b', model: 'model-b' };
      const h = createModelGroupRecoveryHarness([current, backup], current);
      h.startDirectInput();
      expect(h.dispatches).toHaveLength(1);
      expect(h.dispatches[0]).toMatchObject({
        sessionId: SESSION_ID, providerId: 'gateway-a', model: 'model-a', content: ORIGINAL_INPUT,
      });
      h.coordinator.onTurnEvent(SESSION_ID, 'error', ERROR_MESSAGE, ERROR_SIGNALS, {
        sessionInstanceId: 'child-runtime', sessionTurnGeneration: 1,
      });
      expect(h.coordinator.isAutoResumePending(SESSION_ID)).toBe(true);
      expect(h.coordinator.getProjection(SESSION_ID).error).toBeNull();
      expect(h.coordinator.hasUsageLimitRecovery(SESSION_ID)).toBe(false);
      expect(h.coordinator.getProviderGroupSwitchHoldId(SESSION_ID)).toBeNull();
      h.bookkeeping.stashSuppressedError(SESSION_ID, { ...ERROR_SIGNALS }, h.coordinator.getAutoResumeAttemptToken(SESSION_ID));

      await vi.advanceTimersByTimeAsync(0);
      await flush();

      expect(h.autoRetryCalls).toEqual([{
        sessionId: SESSION_ID,
        attemptToken: 1,
        resumeExtra: { agentSwitch: { from: 'Model A · Gateway A', to: 'Model B · Gateway B', cause: 'usage-limit' } },
      }]);
      expect(h.dispatches).toHaveLength(2);
      expect(h.dispatches[1]).toMatchObject({
        sessionId: SESSION_ID,
        providerId: 'gateway-b',
        model: 'model-b',
        content: ORIGINAL_INPUT,
        autoResume: true,
        attemptToken: 1,
      });
      expect(h.applied).toHaveLength(1);
      expect(h.binding.pickedKey).toBe(modelGroupCandidateKey(backup));
      expect(h.resumeQuotaWait).not.toHaveBeenCalled();
      expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
      expect(h.surfaceSuppressedError).not.toHaveBeenCalled();
      expect(h.bookkeeping.hasSuppressedError(SESSION_ID)).toBe(false);
      expect(h.replies).toEqual([FIXED_REPLY]);

      h.setRunning(false);
      h.coordinator.onTurnEvent(SESSION_ID, 'done');
      await flush();
      const completed = h.coordinator.getProjection(SESSION_ID);
      expect(completed).toMatchObject({ error: null, recovery: null, pendingQueue: [] });
      expect(completed.autoResumePending).toBeUndefined();
      expect(h.dispatches).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the same-gateway backup model excluded by the shared-quota rule and never treats the policy log as a switch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 23, 2, 0, 0));
    try {
      const current: ModelGroupCandidate = { agentKind: 'codex', providerId: 'gateway-a', model: 'model-a' };
      const backup: ModelGroupCandidate = { agentKind: 'codex', providerId: 'gateway-a', model: 'model-b' };
      const h = createModelGroupRecoveryHarness([current, backup], current);
      await h.startInput();
      expect(h.dispatches).toHaveLength(1);
      h.setRunning(false);
      h.coordinator.onTurnEvent(SESSION_ID, 'error', ERROR_MESSAGE, ERROR_SIGNALS, {
        sessionInstanceId: 'child-runtime', sessionTurnGeneration: 1,
      });
      if (h.coordinator.isAutoResumePending(SESSION_ID)) {
        h.bookkeeping.stashSuppressedError(SESSION_ID, { ...ERROR_SIGNALS }, h.coordinator.getAutoResumeAttemptToken(SESSION_ID));
      }
      await vi.advanceTimersByTimeAsync(0);
      await flush();

      expect(h.autoRetryCalls).toEqual([]);
      expect(h.applied).toEqual([]);
      expect(h.dispatches).toHaveLength(1);
      expect(h.binding.pickedKey).toBe(modelGroupCandidateKey(current));
      expect(h.visited.has(modelGroupCandidateKey(current))).toBe(true);
      expect(h.visited.has(modelGroupCandidateKey(backup))).toBe(true);
      expect(h.resumeQuotaWait).toHaveBeenCalledTimes(1);
      expect(h.resumeQuotaWait).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({ clientId: 'child-original-input' }),
        expect.objectContaining(ERROR_SIGNALS),
      );
      expect(h.surfaceSuppressedError).toHaveBeenCalledTimes(1);
      expect(h.abandonTakeover).toHaveBeenCalledTimes(1);
      expect(h.coordinator.isAutoResumePending(SESSION_ID)).toBe(false);
      expect(h.coordinator.getProjection(SESSION_ID).error).toBe(ERROR_MESSAGE);
      expect(h.log.info.mock.calls.some(call => call[0] === 'automatic session runtime fallback evaluated')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
