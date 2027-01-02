import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, type AgentKind, type Catalog, type ProviderView } from '@cindy/model-providers';

vi.mock('../../maker-host/model-context-limit-store.js', () => ({
  readModelContextLimit: () => null,
  readModelContextLimits: () => ({}),
  readModelCompactionPct: () => null,
}));

import { setActiveCatalog } from '../../maker-host/active-catalog.js';
import { clearSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { modelGroupCandidateKey } from '../../../shared/modelGroups.js';
import {
  createPendingAgentSwitchRegistry,
  performSessionAgentSwitch as realPerformSessionAgentSwitch,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../sessionAgentSwitchHandler.js';
import {
  clearSessionRuntimeControlState,
  getSessionRuntimeControlSnapshot,
  type FallbackRouteProfile,
} from '../sessionRuntimeControl.js';
import { createSharedTaskSettingGuard } from '../sharedTaskSetting.js';
import { createHandleSetModel, type SessionRuntimeSelectionPorts } from '../sessionRuntimeSelectionApply.js';
import { createSessionRuntimeFallback } from '../sessionRuntimeFallback.js';
import { isContextUsageUnknownError } from '../contextUsageUnknownError.js';
import { AgentInputCoordinator, type AgentInputCoordinatorDeps, type AgentInputSendOpts } from '../agent-input-coordinator.js';
import { AutoResumeBookkeeping } from '../autoResumeBookkeeping.js';
import { createInterruptedTurnAutoResumeHooks } from '../interruptedTurnAutoResumeHooks.js';
import { InterruptedTurnAutoResumeGuard, type InterruptedTurnErrorSignals } from '../interruptedTurnAutoResume.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';

type GroupAgentKind = 'codex' | 'claude-code';

const SESSION_PREFIX = 'zero-usage-group';

afterEach(() => {
  clearCurrentDbClient();
  for (const agentKind of ['codex', 'claude-code'] as const) {
    for (const suffix of ['unknown-window', 'known-usage', 'no-member', 'direct', 'cold-remote', 'cold-local']) {
      const id = `${SESSION_PREFIX}-${agentKind}-${suffix}`;
      clearSessionProvider(id);
      clearSessionRuntimeControlState(id);
    }
  }
  setActiveCatalog(BUNDLED_CATALOG);
});

function setupGatewayGroupFixture(options: {
  agentKind: GroupAgentKind;
  variant: 'unknown-window' | 'known-usage' | 'no-member' | 'direct' | 'cold-remote' | 'cold-local';
  contextTokens?: number;
  deviceLinkInvoke?: boolean;
}) {
  const { agentKind, variant } = options;
  const id = `${SESSION_PREFIX}-${agentKind}-${variant}`;
  const dbKind = agentKind === 'claude-code' ? 'cc' : 'codex';
  const unknownWindow = variant !== 'known-usage';
  const cold = variant === 'cold-remote' || variant === 'cold-local';
  const remoteHostId = variant === 'cold-remote' ? 'ssh-host-1' : null;
  const sshCodex = variant === 'cold-remote' && agentKind === 'codex';
  const currentProviderId = sshCodex ? 'openai' : 'gateway-a';
  const backupProviderId = sshCodex ? 'openai' : 'gateway-b';
  const knownWindow = 200_000;
  const defineModel = (modelId: string, name: string) => ({
    id: modelId,
    name,
    ...(unknownWindow ? {} : { contextWindow: knownWindow, contextWindowVerified: true }),
    efforts: ['high'],
    defaultEffort: 'high',
  });
  const defineProvider = (
    providerId: string,
    name: string,
    modelId: string,
    modelName: string,
    extraModels: Array<[string, string]> = [],
  ) => ({
    id: providerId,
    name,
    source: 'user' as const,
    connected: true,
    auth: { method: 'apiKey' as const },
    agents: [agentKind],
    routing: { [agentKind]: {} },
    models: { [agentKind]: [defineModel(modelId, modelName), ...extraModels.map(([id, label]) => defineModel(id, label))] },
  } as unknown as ProviderView);
  const providers = sshCodex
    ? [defineProvider('openai', 'OpenAI', 'model-a', 'Model A', [['model-b', 'Model B']])]
    : [
        defineProvider('gateway-a', 'Gateway A', 'model-a', 'Model A'),
        defineProvider('gateway-b', 'Gateway B', 'model-b', 'Model B'),
      ];
  const catalog = { providers } as unknown as Pick<Catalog, 'providers'>;
  setActiveCatalog(catalog as Catalog, { authorityCatalog: catalog as Catalog });
  const row = {
    id,
    source: 'desktop',
    status: 'active',
    agentKind: dbKind,
    agentDeviceId: null as string | null,
    model: 'model-a',
    providerId: currentProviderId,
    effort: 'high',
    fastMode: false,
    remoteHostId: remoteHostId as string | null,
    orcaRole: null as 'worker' | 'lead' | null,
    orcaRemoteLead: null as string | null,
    clearedAt: null as number | null,
    sdkSessionId: 'native-history-1' as string | null,
    contextTokens: options.contextTokens ?? 0,
    contextWindow: unknownWindow ? 0 : knownWindow,
    lastTurnEndedAt: 1_760_000_000_000,
    workingDir: '/tmp/zero-usage-group-work',
    scheduledModelBaseline: null,
  };
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const closed = vi.fn();
  const closeSession = vi.fn(async () => {
    closed();
    active = undefined;
  });
  let active: Record<string, unknown> | undefined;
  const live = {
    id,
    agentKind,
    model: row.model,
    remoteHostId: row.remoteHostId,
    isTurnRunning: () => false,
    getUsageSnapshot: () => ({ contextTokens: row.contextTokens, contextWindow: row.contextWindow }),
    setModel: vi.fn(async (next: string, opts?: { providerId?: string | null }) => {
      row.model = next;
      if (opts?.providerId !== undefined) row.providerId = opts.providerId ?? row.providerId;
      if (active) active.model = next;
    }),
    setEffort: vi.fn(async (effort: string) => { row.effort = effort ?? ''; }),
    setFastMode: vi.fn(async (fastMode: boolean) => { row.fastMode = fastMode === true; }),
    getEffort: () => 'high',
    getFastMode: () => false,
    requiresModelSwitchRebuild: vi.fn(async () => false),
  };
  active = cold ? undefined : live;
  const applyAgentSwitchToDb = vi.fn(async (_sid: string, patch: Record<string, unknown>) => {
    Object.assign(row, patch);
    if (typeof patch.providerId === 'string') setSessionProvider(id, patch.providerId);
  });
  const setPendingHandoff = vi.fn();
  const bootstrapSwitchedSession = vi.fn(async () => {});
  const insertBoundaryMessage = vi.fn(async () => 'boundary-1');
  const agentSwitchDeps = {
    getSessionRow: async () => row,
    getLiveSession: () => active as { agentKind: string; isTurnRunning?: () => boolean } | undefined,
    listMessagesForHandoff: async () => [
      { id: 'm1', clientId: 'u1', role: 'user', content: { text: 'Reply with OK' }, createdAt: '2026-12-23T00:00:00Z' },
    ],
    withCloseSuppressed: async <T,>(_sid: string, fn: () => Promise<T>) => fn(),
    closeSession,
    applyAgentSwitchToDb,
    setSessionProvider,
    insertBoundaryMessage,
    setPendingHandoff,
    bootstrapSwitchedSession,
    assertModelRouteUsable: vi.fn(async () => undefined),
    broadcastSessionPatched: vi.fn(),
    broadcastRuntimeProjection: vi.fn(async () => {}),
    log,
  } as unknown as MakerSessionAgentSwitchHandlerDeps;
  const pendingSwitches = createPendingAgentSwitchRegistry();
  const select = createHandleSetModel(() => ({
    maker: {
      getSession: () => active as never,
      getSessionMeta: async () => ({ id, agentKind, model: row.model }),
      closeSession,
      listActiveSessions: () => (active ? [active] : []) as never,
      requiresCodexThreadHostTransfer: async () => false,
    },
    needsSubscriptionAccountHandoff: vi.fn(async () => false),
    agentSwitchPending: pendingSwitches,
    broadcastSessionRuntimeProjection: vi.fn(async () => {}),
    assertReviewSettingsUnlocked: vi.fn(async () => {}),
    canApplyAutomaticRuntimeSelection: () => true,
    applyAgentDeviceRuntimeSelection: vi.fn(),
    assertModelRouteUsable: vi.fn(async () => undefined),
    agentSwitchDeps,
    resolvePendingRuntimeAxisPatch: vi.fn(async (_sid, patch) => patch),
    rehydrateColdPiRuntimeForWindowVerification: vi.fn(),
    updateScheduledPreference: vi.fn(async () => {}),
    reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
    log,
    localModelWindowSwitchErrorCode: (code: string) => options.deviceLinkInvoke ? 'PRECONDITION_FAILED' : code,
    wakeSessionInputAfterCredentialSwitch: vi.fn(),
    pendingCredentialSwitchHolder: null,
    clearPendingCredentialSwitchForSession: vi.fn(),
    isSessionInTurn: () => false,
    contextOverflowRolloverHolder: null,
    getPendingCredentialSwitchTarget: () => undefined,
    captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
    registerPendingCredentialSwitchForSession: vi.fn(async () => {}),
    agentInputCoordinatorHolder: null,
    getSessionDbAgentKind: () => dbKind,
    broadcastSessionPatched: vi.fn(),
    persistSessionFields: async (_sid: string, patch: Record<string, unknown>) => { Object.assign(row, patch); },
    markRemoteSettingPersistedInsideHandler: vi.fn(),
    getDesktopProviderService: () => ({ listProviders: async () => providers }),
    resolveConfiguredContextWindow: (
      _catalog: unknown, _kind: string, pid: string | null, modelId: string,
    ) => {
      if (unknownWindow) return null;
      const provider = providers.find(item => item.id === pid);
      if (!provider) return null;
      const models = provider.models[agentKind] ?? [];
      return models.some(model => model.id === modelId) ? knownWindow : null;
    },
    readStoredSessionContextWindowBudget: async () => null,
    listSshCodexProviders: async () => (sshCodex ? providers : []),
    getCodexProxyAuthInjectionState: () => null,
    recordSessionContextSnapshot: vi.fn(async () => {}),
  } as unknown as SessionRuntimeSelectionPorts));
  setCurrentDbClient({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({ limit: async () => [] }),
            limit: async () => [row],
            get: async () => row,
          }),
        }),
      }),
    },
  } as never, 'fixture-owner');
  setSessionProvider(id, currentProviderId);
  const backup: FallbackRouteProfile = {
    agentKind,
    agentDeviceId: null,
    providerId: backupProviderId,
    model: 'model-b',
    effort: 'high',
    fastMode: false,
  };
  const readModelGroupFallbackCandidate = vi.fn(async (
    _sessionId: string,
    current: FallbackRouteProfile,
    visited: readonly string[],
  ) => {
    if (variant === 'no-member') return { candidate: null };
    const currentKey = modelGroupCandidateKey({
      agentKind: current.agentKind as GroupAgentKind,
      providerId: current.providerId ?? '',
      model: current.model,
    });
    const backupKey = modelGroupCandidateKey({
      agentKind: backup.agentKind as GroupAgentKind,
      providerId: backup.providerId ?? '',
      model: backup.model,
    });
    if (visited.includes(currentKey) || visited.includes(backupKey)) return { candidate: null };
    return {
      candidate: backup,
      labels: { from: 'Model A · Gateway A', to: 'Model B · Gateway B' },
    };
  });
  const applySessionRuntimeSelection = vi.fn(async (
    sessionId: string,
    model: string,
    providerId: string | null | undefined,
    selection: { effort: FallbackRouteProfile['effort']; fastMode: boolean | 'ultrafast' },
    internalOptions: Record<string, unknown>,
  ) => select(sessionId, model, providerId, undefined, selection, internalOptions as never));
  const onCandidateFailed = vi.fn();
  const fallback = createSessionRuntimeFallback({
    maker: { getSession: () => active as { agentKind: string; remoteHostId?: string | null } | undefined, closeSession },
    readSessionRuntimeProfiles: async () => ({
      effective: {
        agentKind,
        agentDeviceId: null,
        model: row.model,
        providerId: row.providerId,
        effort: 'high',
        fastMode: false,
      },
      control: getSessionRuntimeControlSnapshot(id),
    }),
    canApplyAutomaticRuntimeSelection: () => true,
    readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
    readModelGroupFallbackCandidate,
    readSessionAgentDeviceId: async () => null,
    readSessionRuntimeFallbackSettings: () => ({ enabled: true }),
    getDesktopProviderService: vi.fn() as never,
    pendingSessionRuntimeFallbackRebuilds: new Map(),
    applySessionRuntimeSelection,
    getPendingCredentialSwitchTarget: () => null,
    clearPendingCredentialSwitchForSession: vi.fn(),
    broadcastSessionRuntimeProjection: vi.fn(async () => {}),
    agentSwitchDeps,
    performSessionAgentSwitch: realPerformSessionAgentSwitch,
    onCandidateFailed,
    runtimeSelectionRequiresModelWindowConfirmation: () => false,
    log,
  });
  return {
    id,
    row,
    live,
    log,
    closeSession,
    applyAgentSwitchToDb,
    setPendingHandoff,
    bootstrapSwitchedSession,
    insertBoundaryMessage,
    readModelGroupFallbackCandidate,
    applySessionRuntimeSelection,
    onCandidateFailed,
    fallback,
    select,
    backup,
  };
}

function runFallback(fixture: ReturnType<typeof setupGatewayGroupFixture>) {
  return fixture.fallback(
    fixture.id,
    1,
    1,
    true,
    () => true,
    { retrySameSource: false, accountUnavailable: true, hasImages: false, failureReason: 'limited' },
    'usage-limit',
  );
}

describe('custom gateway model group first-turn 429 with unknown target window', () => {
  it.each(['codex', 'claude-code'] as const)(
    'switches to the next member through a handoff rebuild when first-turn usage is zero and windows are unknown (%s)',
    async agentKind => {
      const f = setupGatewayGroupFixture({ agentKind, variant: 'unknown-window' });
      const result = await runFallback(f);
      expect(result).toMatchObject({
        outcome: 'switched',
        sourceSwitch: { from: 'Model A · Gateway A', to: 'Model B · Gateway B' },
      });
      expect(f.applySessionRuntimeSelection).toHaveBeenCalledOnce();
      expect(f.applySessionRuntimeSelection.mock.calls[0]?.[4]).toMatchObject({
        source: 'fallback', sessionLockHeld: true, persistRoute: true,
      });
      expect(f.closeSession).toHaveBeenCalledOnce();
      expect(f.applyAgentSwitchToDb).toHaveBeenCalledOnce();
      expect(f.applyAgentSwitchToDb).toHaveBeenCalledWith(f.id, expect.objectContaining({
        agentKind: agentKind === 'claude-code' ? 'cc' : 'codex',
        model: 'model-b',
        providerId: 'gateway-b',
        sdkSessionId: null,
      }));
      expect(f.insertBoundaryMessage).toHaveBeenCalledOnce();
      expect(f.setPendingHandoff).toHaveBeenCalledOnce();
      expect(String(f.setPendingHandoff.mock.calls[0]?.[1])).toContain('Reply with OK');
      expect(f.bootstrapSwitchedSession).toHaveBeenCalledOnce();
      expect(f.readModelGroupFallbackCandidate).toHaveBeenCalledOnce();
      expect(f.row).toMatchObject({ model: 'model-b', providerId: 'gateway-b', sdkSessionId: null });
    },
  );

  it.each(['codex', 'claude-code'] as const)(
    'still rebuilds through handoff when DeviceLink invoke projects the marked usage-unknown error code to PRECONDITION_FAILED (%s)',
    async agentKind => {
      const f = setupGatewayGroupFixture({ agentKind, variant: 'unknown-window', deviceLinkInvoke: true });
      const result = await runFallback(f);
      expect(result).toMatchObject({
        outcome: 'switched',
        sourceSwitch: { from: 'Model A · Gateway A', to: 'Model B · Gateway B' },
      });
      expect(f.onCandidateFailed).not.toHaveBeenCalled();
      expect(f.closeSession).toHaveBeenCalledOnce();
      expect(f.setPendingHandoff).toHaveBeenCalledOnce();
      expect(f.bootstrapSwitchedSession).toHaveBeenCalledOnce();
      expect(f.row).toMatchObject({ model: 'model-b', providerId: 'gateway-b', sdkSessionId: null });
    },
  );

  it.each(['codex', 'claude-code'] as const)(
    'does not hand off a cold SSH session or record a candidate failure when windows are unknown (%s)',
    async agentKind => {
      const f = setupGatewayGroupFixture({ agentKind, variant: 'cold-remote' });
      const result = await runFallback(f);
      expect(result.outcome).toBe('failed');
      expect(f.onCandidateFailed).not.toHaveBeenCalled();
      expect(f.applyAgentSwitchToDb).not.toHaveBeenCalled();
      expect(f.setPendingHandoff).not.toHaveBeenCalled();
      expect(f.bootstrapSwitchedSession).not.toHaveBeenCalled();
      expect(f.closeSession).not.toHaveBeenCalled();
      expect(f.row).toMatchObject({
        model: 'model-a',
        providerId: agentKind === 'codex' ? 'openai' : 'gateway-a',
        sdkSessionId: 'native-history-1',
      });
    },
  );

  it.each(['codex', 'claude-code'] as const)(
    'hands off a cold local session through the persisted local route when windows are unknown (%s)',
    async agentKind => {
      const f = setupGatewayGroupFixture({ agentKind, variant: 'cold-local' });
      const result = await runFallback(f);
      expect(result).toMatchObject({
        outcome: 'switched',
        sourceSwitch: { from: 'Model A · Gateway A', to: 'Model B · Gateway B' },
      });
      expect(f.onCandidateFailed).not.toHaveBeenCalled();
      expect(f.applyAgentSwitchToDb).toHaveBeenCalledOnce();
      expect(f.setPendingHandoff).toHaveBeenCalledOnce();
      expect(f.bootstrapSwitchedSession).toHaveBeenCalledOnce();
      expect(f.row).toMatchObject({ model: 'model-b', providerId: 'gateway-b', sdkSessionId: null });
    },
  );

  it.each(['codex', 'claude-code'] as const)(
    'switches directly without a handoff rebuild when first-turn context usage is known (%s)',
    async agentKind => {
      const f = setupGatewayGroupFixture({ agentKind, variant: 'known-usage', contextTokens: 1_200 });
      const result = await runFallback(f);
      expect(result.outcome).toBe('switched');
      expect(f.applySessionRuntimeSelection).toHaveBeenCalledOnce();
      expect(f.live.setModel).toHaveBeenCalledWith('model-b', expect.objectContaining({ providerId: 'gateway-b' }));
      expect(f.closeSession).not.toHaveBeenCalled();
      expect(f.setPendingHandoff).not.toHaveBeenCalled();
      expect(f.bootstrapSwitchedSession).not.toHaveBeenCalled();
      expect(f.insertBoundaryMessage).not.toHaveBeenCalled();
      expect(f.row).toMatchObject({ model: 'model-b', providerId: 'gateway-b', sdkSessionId: 'native-history-1' });
    },
  );

  it.each(['codex', 'claude-code'] as const)(
    'keeps refusing a direct in-place switch with marked MODEL_CONTEXT_USAGE_UNKNOWN when usage is zero and the target window is unknown (%s)',
    async agentKind => {
      const f = setupGatewayGroupFixture({ agentKind, variant: 'direct' });
      const failed = await f.select(
        f.id,
        'model-b',
        'gateway-b',
        undefined,
        { effort: 'high', fastMode: false },
        {
          source: 'fallback',
          sessionLockHeld: true,
          expectedGeneration: 0,
          previousProfile: {
            agentKind,
            agentDeviceId: null,
            providerId: 'gateway-a',
            model: 'model-a',
            effort: 'high',
            fastMode: false,
          },
          effortExplicit: false,
          fastExplicit: false,
          persistRoute: true,
          routeChangeAttribution: { by: 'model-group', reason: 'usage-limit' },
        },
      ).then(() => undefined, (error: unknown) => error);
      expect(failed).toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
      expect(isContextUsageUnknownError(failed)).toBe(true);
      expect(f.row).toMatchObject({ model: 'model-a', providerId: 'gateway-a', sdkSessionId: 'native-history-1' });
      expect(f.live.setModel).not.toHaveBeenCalled();
    },
  );
});

const flush = async () => {
  for (let index = 0; index < 16; index += 1) await Promise.resolve();
};

const ERROR_MESSAGE = '429 usage_limit_reached: The usage limit has been reached. Try again at 7:50 PM.';
const ORIGINAL_INPUT = 'Reply with OK';
const ERROR_SIGNALS: InterruptedTurnErrorSignals = {
  errorStatus: 429,
  codexErrorInfo: 'usageLimitExceeded',
  usageLimit: true,
  message: ERROR_MESSAGE,
};

function contentOf(message: Parameters<AgentInputCoordinatorDeps['sendToAgent']>[1]): string {
  if (typeof message === 'string') return message;
  return typeof message.content === 'string'
    ? message.content
    : message.content.flatMap(block => typeof block.text === 'string' ? [block.text] : []).join('');
}

function setupAutoResumeHarness(fixture: ReturnType<typeof setupGatewayGroupFixture>, agentKind: GroupAgentKind) {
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
  }> = [];
  const projections: unknown[] = [];
  const autoRetryCalls: Array<{ sessionId: string; attemptToken: number; resumeExtra?: unknown }> = [];
  const resumeQuotaWait = vi.fn();
  const resumeNetworkWait = vi.fn();
  const persistSuppressedError = vi.fn();
  const surfaceSuppressedError = vi.fn();
  const abandonTakeover = vi.fn();
  const onUsageLimitedTurnError = vi.fn();
  const onRejectedUserTurn = vi.fn();
  const onUndispatchedInputFailure = vi.fn();
  const modelGroupInputs = new WeakMap<object, 'enabled' | 'disabled'>();
  const makeChildInput = (): AgentInputQueuedMessage => ({
    clientId: 'child-original-input',
    text: ORIGINAL_INPUT,
    persistedContent: ORIGINAL_INPUT,
    model: 'model-a',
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
      agentKind,
      workingDir: '/repo',
      model: 'model-a',
      providerId: 'gateway-a',
      effort: 'high',
      permissionMode: 'auto',
    },
  });
  let resumableCandidate: NonNullable<AgentInputCoordinatorDeps['isResumableTurnErrorCandidate']> = () => false;
  let resumableTurnError: NonNullable<AgentInputCoordinatorDeps['onResumableTurnError']> = () => null;
  const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async (
    sessionId,
    message,
    _createOpts,
    sendOpts: AgentInputSendOpts,
  ) => {
    dispatches.push({
      sessionId,
      providerId: fixture.row.providerId,
      model: fixture.row.model,
      content: contentOf(message),
      autoResume: sendOpts.persistUserMessage?.autoResume === true,
      ...(sendOpts.turnAttemptToken !== undefined ? { attemptToken: sendOpts.turnAttemptToken } : {}),
      ...(sendOpts.persistUserMessage?.autoResumeInfo
        ? { autoResumeInfo: sendOpts.persistUserMessage.autoResumeInfo }
        : {}),
    });
    sendOpts.onVendorTurnReserved?.(turnGeneration);
    sendOpts.persistUserMessage?.onPersisting?.();
    await sendOpts.persistUserMessage?.onPersisted?.();
    running = true;
    return { kind: 'session-dispatch', source: agentKind, dispatched: true } as const;
  });
  const coordinator = new AgentInputCoordinator({
    sendToAgent,
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => { running = false; }),
    isTurnRunning: () => running,
    hasPendingInteraction: () => false,
    getAgentKind: () => agentKind,
    getSdkSessionId: async () => 'native-history-1',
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
    onDispatchedUserTurn: vi.fn(),
    resolveSessionReferences: async () => [],
    refreshAgentReferencesBeforeDispatch: async () => {},
    screenUserMessage: async () => ({ action: 'allow' as const }),
    getObservedCurrentTurnTerminal: () => ({ kind: 'none' }),
  });
  const guard = new InterruptedTurnAutoResumeGuard({ isEnabled: () => true, log: fixture.log, random: () => 0.5 });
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
    maybeApplySessionRuntimeFallback: fixture.fallback,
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
    log: fixture.log,
  });
  resumableCandidate = hooks.canRecoverTurn;
  resumableTurnError = hooks.onResumableTurnError;
  const startInput = async () => {
    const item = makeChildInput();
    modelGroupInputs.set(item.createOpts, 'enabled');
    await coordinator.ensureQueueRestored(fixture.id);
    coordinator.enqueue(fixture.id, item);
    await flush();
    return item;
  };
  return {
    coordinator,
    guard,
    bookkeeping,
    startInput,
    dispatches,
    projections,
    autoRetryCalls,
    resumeQuotaWait,
    resumeNetworkWait,
    persistSuppressedError,
    surfaceSuppressedError,
    abandonTakeover,
    onUsageLimitedTurnError,
    onRejectedUserTurn,
    onUndispatchedInputFailure,
    setRunning: (value: boolean) => { running = value; },
  };
}

describe('custom gateway model group auto-resume after the first-turn 429', () => {
  it.each(['codex', 'claude-code'] as const)(
    'hands off to the remaining group member and replays the original input once (%s)',
    async agentKind => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.UTC(2026, 11, 23, 2, 0, 0));
      try {
        const fixture = setupGatewayGroupFixture({ agentKind, variant: 'unknown-window' });
        const h = setupAutoResumeHarness(fixture, agentKind);
        await h.startInput();
        expect(h.dispatches).toHaveLength(1);
        expect(h.dispatches[0]).toMatchObject({
          sessionId: fixture.id,
          providerId: 'gateway-a',
          model: 'model-a',
          content: ORIGINAL_INPUT,
          autoResume: false,
        });
        h.setRunning(false);
        h.coordinator.onTurnEvent(fixture.id, 'error', ERROR_MESSAGE, ERROR_SIGNALS, {
          sessionInstanceId: 'child-runtime',
          sessionTurnGeneration: 1,
        });
        expect(h.coordinator.isAutoResumePending(fixture.id)).toBe(true);
        expect(h.coordinator.getProjection(fixture.id).error).toBeNull();
        if (h.coordinator.isAutoResumePending(fixture.id)) {
          h.bookkeeping.stashSuppressedError(
            fixture.id,
            { ...ERROR_SIGNALS },
            h.coordinator.getAutoResumeAttemptToken(fixture.id),
          );
        }
        const scheduled = fixture.log.info.mock.calls.find(call => call[0] === 'interrupted-turn auto-resume scheduled');
        expect(scheduled?.[1]).toMatchObject({ sessionId: fixture.id, attemptToken: 1, delayMs: 0 });

        await vi.advanceTimersByTimeAsync(0);
        await flush();

        expect(h.autoRetryCalls).toEqual([{
          sessionId: fixture.id,
          attemptToken: 1,
          resumeExtra: { agentSwitch: { from: 'Model A · Gateway A', to: 'Model B · Gateway B', cause: 'usage-limit' } },
        }]);
        expect(h.dispatches).toHaveLength(2);
        expect(h.dispatches[1]).toMatchObject({
          sessionId: fixture.id,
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
        expect(fixture.applySessionRuntimeSelection).toHaveBeenCalledOnce();
        expect(fixture.applySessionRuntimeSelection.mock.calls[0]?.[4]).toMatchObject({
          source: 'fallback', sessionLockHeld: true, persistRoute: true,
        });
        expect(fixture.closeSession).toHaveBeenCalledOnce();
        expect(fixture.applyAgentSwitchToDb).toHaveBeenCalledOnce();
        expect(fixture.applyAgentSwitchToDb).toHaveBeenCalledWith(fixture.id, expect.objectContaining({
          model: 'model-b', providerId: 'gateway-b', sdkSessionId: null,
        }));
        expect(fixture.setPendingHandoff).toHaveBeenCalledOnce();
        expect(fixture.bootstrapSwitchedSession).toHaveBeenCalledOnce();
        expect(h.resumeQuotaWait).not.toHaveBeenCalled();
        expect(h.resumeNetworkWait).not.toHaveBeenCalled();
        expect(h.onUsageLimitedTurnError).not.toHaveBeenCalled();
        expect(h.surfaceSuppressedError).not.toHaveBeenCalled();
        expect(h.abandonTakeover).not.toHaveBeenCalled();

        h.setRunning(false);
        h.coordinator.onTurnEvent(fixture.id, 'done');
        await flush();
        expect(h.coordinator.getProjection(fixture.id)).toMatchObject({
          error: null,
          recovery: null,
          pendingQueue: [],
        });
        expect(fixture.row).toMatchObject({ model: 'model-b', providerId: 'gateway-b', sdkSessionId: null });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['codex', 'claude-code'] as const)(
    'does not loop or auto-retry when the group has no other usable member (%s)',
    async agentKind => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.UTC(2026, 11, 23, 2, 0, 0));
      try {
        const fixture = setupGatewayGroupFixture({ agentKind, variant: 'no-member' });
        const h = setupAutoResumeHarness(fixture, agentKind);
        await h.startInput();
        h.setRunning(false);
        h.coordinator.onTurnEvent(fixture.id, 'error', ERROR_MESSAGE, ERROR_SIGNALS, {
          sessionInstanceId: 'child-runtime',
          sessionTurnGeneration: 1,
        });
        if (h.coordinator.isAutoResumePending(fixture.id)) {
          h.bookkeeping.stashSuppressedError(
            fixture.id,
            { ...ERROR_SIGNALS },
            h.coordinator.getAutoResumeAttemptToken(fixture.id),
          );
        }
        await vi.advanceTimersByTimeAsync(0);
        await flush();

        expect(h.autoRetryCalls).toEqual([]);
        expect(h.dispatches).toHaveLength(1);
        expect(fixture.applySessionRuntimeSelection).not.toHaveBeenCalled();
        expect(fixture.closeSession).not.toHaveBeenCalled();
        expect(fixture.applyAgentSwitchToDb).not.toHaveBeenCalled();
        expect(fixture.setPendingHandoff).not.toHaveBeenCalled();
        expect(fixture.bootstrapSwitchedSession).not.toHaveBeenCalled();
        expect(fixture.readModelGroupFallbackCandidate).toHaveBeenCalledOnce();
        expect(fixture.row).toMatchObject({ model: 'model-a', providerId: 'gateway-a' });
        expect(h.coordinator.isAutoResumePending(fixture.id)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
