import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_CATALOG, type AgentKind, type Catalog, type ProviderView } from '@cindy/model-providers';

vi.mock('../../maker-host/model-context-limit-store.js', () => ({
  readModelContextLimit: () => null,
  readModelContextLimits: () => ({}),
  readModelCompactionPct: () => null,
}));

import { createSessionContextBudget } from '../../maker-host/sessionContextBudgetCore.js';
import { clearSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';
import { setActiveCatalog } from '../../maker-host/active-catalog.js';
import { createPendingAgentSwitchRegistry } from '../sessionAgentSwitchHandler.js';
import { createSharedTaskSettingGuard } from '../sharedTaskSetting.js';
import { createContextOverflowRollover } from '../contextOverflowRollover.js';
import { clearSessionRuntimeControlState } from '../sessionRuntimeControl.js';
import { createHandleSetModel, type SessionRuntimeSelectionPorts } from '../sessionRuntimeSelectionApply.js';
import { setCurrentDbClient } from '../../localDb/client/current.js';

afterEach(() => {
  clearSessionProvider('budget-switch-session');
  clearSessionRuntimeControlState('budget-switch-session');
  setActiveCatalog(BUNDLED_CATALOG);
});

function setupBudgetedSwitchFixture(options: {
  sessionBudget?: number | null;
  targetVerified?: boolean;
  targetWindow?: number;
  targetMax?: number;
  contextTokens?: number;
  orcaRole?: 'worker' | 'lead' | null;
} = {}) {
  const id = 'budget-switch-session';
  const agentKind: AgentKind = 'claude-code';
  const targetWindow = options.targetWindow ?? 500_000;
  const targetVerified = options.targetVerified ?? false;
  const row = {
    id,
    source: 'desktop',
    status: 'active',
    agentKind: 'cc',
    agentDeviceId: null as string | null,
    model: 'old-model',
    providerId: 'old-source',
    effort: '',
    fastMode: false,
    remoteHostId: null as string | null,
    orcaRole: options.orcaRole ?? null,
    orcaRemoteLead: null as string | null,
    clearedAt: null as number | null,
    sdkSessionId: 'native-history-1' as string | null,
    contextTokens: options.contextTokens ?? 600_000,
    contextWindow: 1_000_000,
    lastTurnEndedAt: Date.now(),
    workingDir: '/tmp/budget-switch-work',
    scheduledModelBaseline: null,
  };
  const oldProvider = {
    id: 'old-source',
    name: 'Old Source',
    source: 'user' as const,
    connected: true,
    auth: { method: 'apiKey' as const },
    agents: [agentKind],
    routing: { [agentKind]: {} },
    models: {
      [agentKind]: [{
        id: 'old-model', name: 'Old Model', contextWindow: 1_000_000, contextWindowMax: 1_000_000,
        contextWindowVerified: true, efforts: [], defaultEffort: null,
      }],
    },
  };
  const targetProvider = {
    id: 'custom-source',
    name: 'Custom Source',
    source: 'user' as const,
    connected: true,
    auth: { method: 'apiKey' as const },
    agents: [agentKind],
    routing: { [agentKind]: {} },
    models: {
      [agentKind]: [{
        id: 'custom-model', name: 'Custom Model', contextWindow: targetWindow,
        ...(options.targetMax !== undefined ? { contextWindowMax: options.targetMax } : {}),
        contextWindowVerified: targetVerified, efforts: [], defaultEffort: null,
      }],
    },
  };
  const providers = [oldProvider, targetProvider] as unknown as ProviderView[];
  const catalog = { providers } as unknown as Pick<Catalog, 'providers'>;
  setActiveCatalog(catalog as Catalog, { authorityCatalog: catalog as Catalog });
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const resolveBudget = createSessionContextBudget({
    resolveContextProviderId: (_catalog, _agent, providerId) => providerId ?? null,
    readSessionContextWindowBudget: () => options.sessionBudget ?? null,
    logger: log,
  });
  const commitRebuild = vi.fn(async () => {
    row.sdkSessionId = null;
    row.contextTokens = 0;
  });
  const rollover = createContextOverflowRollover({
    getSessionRow: async () => row,
    listMessages: async () => [{ role: 'user', content: 'Continue implementing feature X', clientId: 'u1', createdAt: 1 }],
    findLatestRebuildMeta: async () => null,
    getLiveSession: () => undefined,
    rehydrateColdPiRuntimeForWindowVerification: vi.fn(),
    closeSession: vi.fn(async () => {}),
    drainPersistQueue: async () => {},
    commitRebuild,
    setPendingHandoff: vi.fn(),
    replayUserMessage: vi.fn(async () => ({ accepted: true })),
    withCloseSuppressed: async <T>(_sid: string, fn: () => Promise<T>): Promise<T> => fn(),
    log,
  });
  const pendingSwitches = createPendingAgentSwitchRegistry();
  const select = createHandleSetModel(() => ({
    maker: {
      getSession: () => undefined,
      getSessionMeta: async () => ({ id, agentKind, model: row.model }),
      closeSession: vi.fn(async () => {}),
      listActiveSessions: () => [],
      requiresCodexThreadHostTransfer: async () => false,
    },
    needsSubscriptionAccountHandoff: vi.fn(async () => false),
    agentSwitchPending: pendingSwitches,
    agentSwitchDeps: {},
    log,
    canApplyAutomaticRuntimeSelection: () => true,
    assertReviewSettingsUnlocked: vi.fn(async () => {}),
    assertModelRouteUsable: vi.fn(async () => undefined),
    captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
    getSessionDbAgentKind: () => 'cc',
    isSessionInTurn: () => false,
    getCodexProxyAuthInjectionState: () => null,
    readStoredSessionContextWindowBudget: async () => options.sessionBudget ?? null,
    resolveConfiguredContextWindow: (
      _catalog: unknown, kind: string, pid: string | null, modelId: string,
      budget?: number | null, verification?: 'required',
    ) => resolveBudget.resolveConfiguredContextWindow(
      catalog, kind as AgentKind, pid, modelId, budget, verification,
    ),
    getDesktopProviderService: () => ({ listProviders: async () => providers }),
    localModelWindowSwitchErrorCode: (code: string) => code,
    clearPendingCredentialSwitchForSession: vi.fn(),
    wakeSessionInputAfterCredentialSwitch: vi.fn(),
    getPendingCredentialSwitchTarget: vi.fn(),
    recordSessionContextSnapshot: vi.fn(async () => {}),
    rehydrateColdPiRuntimeForWindowVerification: vi.fn(),
    contextOverflowRolloverHolder: rollover,
    persistSessionFields: async (_sid: string, patch: Record<string, unknown>) => { Object.assign(row, patch); },
    updateScheduledPreference: vi.fn(async () => {}),
    broadcastSessionPatched: vi.fn(),
    broadcastSessionRuntimeProjection: vi.fn(async () => {}),
    reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
  } as unknown as SessionRuntimeSelectionPorts));
  setCurrentDbClient({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [row],
            get: async () => row,
          }),
        }),
      }),
    },
  } as never, 'fixture-owner');
  setSessionProvider(id, 'old-source');
  return {
    row,
    commitRebuild,
    apply: (confirmedContextWindow?: number) => select(
      id, 'custom-model', 'custom-source', undefined,
      { effort: null, fastMode: false, ...(confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}) },
      { source: 'user', applyingUserSelectionOnSend: true },
    ),
  };
}

describe('local non-Pi switch uses the configured target window', () => {
  it('switches a budgeted task to an unverified custom model on a manual send when the effective window fits', async () => {
    const f = setupBudgetedSwitchFixture({
      sessionBudget: 1_000_000,
      targetVerified: false,
      targetWindow: 500_000,
      contextTokens: 600_000,
    });
    await expect(f.apply()).resolves.toMatchObject({ deferred: false, superseded: false });
    expect(f.row).toMatchObject({ model: 'custom-model', providerId: 'custom-source' });
    expect(f.commitRebuild).not.toHaveBeenCalled();
  });

  it('accepts the renderer-confirmed effective window on an Orca preselect send', async () => {
    const f = setupBudgetedSwitchFixture({
      sessionBudget: 1_000_000,
      targetVerified: false,
      targetWindow: 500_000,
      contextTokens: 600_000,
      orcaRole: 'worker',
    });
    await expect(f.apply(1_000_000)).resolves.toMatchObject({ deferred: false, superseded: false });
    expect(f.row).toMatchObject({ model: 'custom-model', providerId: 'custom-source' });
    expect(f.commitRebuild).not.toHaveBeenCalled();
  });

  it('uses the budgeted effective max for a verified default window on an Orca preselect send', async () => {
    const f = setupBudgetedSwitchFixture({
      sessionBudget: 1_000_000,
      targetVerified: true,
      targetWindow: 200_000,
      targetMax: 1_000_000,
      contextTokens: 600_000,
      orcaRole: 'worker',
    });
    await expect(f.apply(1_000_000)).resolves.toMatchObject({ deferred: false, superseded: false });
    expect(f.row).toMatchObject({ model: 'custom-model', providerId: 'custom-source' });
    expect(f.commitRebuild).not.toHaveBeenCalled();
  });

  it('rejects a default-window confirmation that does not match the budgeted effective window', async () => {
    const f = setupBudgetedSwitchFixture({
      sessionBudget: 1_000_000,
      targetVerified: true,
      targetWindow: 200_000,
      targetMax: 1_000_000,
      contextTokens: 600_000,
      orcaRole: 'worker',
    });
    await expect(f.apply(200_000)).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(f.row).toMatchObject({ model: 'old-model', providerId: 'old-source' });
  });

  it('still rejects a confirmed window that does not match the verified target', async () => {
    const f = setupBudgetedSwitchFixture({
      sessionBudget: 1_000_000,
      targetVerified: false,
      targetWindow: 500_000,
      contextTokens: 600_000,
      orcaRole: 'worker',
    });
    await expect(f.apply(500_000)).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(f.row).toMatchObject({ model: 'old-model', providerId: 'old-source' });
  });

  it('asks for confirmation when a smaller verified window is pressured and accepts the confirmed retry', async () => {
    const f = setupBudgetedSwitchFixture({
      sessionBudget: 1_000_000,
      targetVerified: true,
      targetWindow: 200_000,
      contextTokens: 240_000,
      orcaRole: 'worker',
    });
    await expect(f.apply()).resolves.toMatchObject({
      deferred: false,
      superseded: false,
      contextWindowConfirmationRequired: 200_000,
      contextTokensForConfirmation: 240_000,
    });
    expect(f.row.model).toBe('old-model');
    await expect(f.apply(200_000)).resolves.toMatchObject({ deferred: false, superseded: false });
    expect(f.commitRebuild).toHaveBeenCalledOnce();
    expect(f.row).toMatchObject({ model: 'custom-model', providerId: 'custom-source' });
  });

  it('keeps rejecting a confirmed placeholder when the target window is unknown', async () => {
    const f = setupBudgetedSwitchFixture({
      sessionBudget: null,
      targetVerified: false,
      targetWindow: 500_000,
      contextTokens: 50_000,
    });
    await expect(f.apply(500_000)).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(f.row).toMatchObject({ model: 'old-model', providerId: 'old-source' });
  });
});
