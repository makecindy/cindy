import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createSourceFile, forEachChild, isBinaryExpression, isIdentifier, ScriptTarget, SyntaxKind, transpileModule,
  type Expression, type Node,
} from 'typescript';
import { registerProviderHandlers, type ProviderHandlerDeps } from '../providerHandlers.js';
import { IpcHarness } from './helpers/ipcHarness.js';
import { refreshActiveModelContextSettings } from '../runtimeSetModel.js';
import { createResolvePendingRuntimeAxisPatch } from '../pendingRuntimeAxisPatch';
import { recordUserSessionRuntimeAxisMutation } from '../sessionRuntimeControl';
import { ACP_SPEED_NOT_OFFERED_MESSAGE } from '@cindy/maker-shared/error-redaction';
import type { FastMode } from '@cindy/maker-shared/agent-capabilities';
import { openAcpSession, PiByomModelAbsentError, PiByomRouteAbsentError, type AcpLineTransport, type AgentEvent, type Maker, type Session } from '@cindy/maker-core';
import { Scheduler, type Notifier, type Schedule, type ScheduleRun, type ScheduleStorage } from '@cindy/maker-scheduler';
import { ScheduleNotifier } from '../../scheduler-host/notifier';
import { runSchedulerQueuedPreparation } from '../schedulerQueuedPreparation';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { BUNDLED_CATALOG, type Catalog, type CatalogModel, type ProviderView } from '@cindy/model-providers';
import { customProviders } from '../../localDb/schema.js';
import * as databaseSchema from '../../localDb/schema.js';
import { createMainI18n } from '../../i18n.js';
import { createSessionModelChoiceStore } from '../../localDb/sessionModelChoice.js';
import * as ownerContext from '../../ownerContext.js';
import { bindModelGroupSession, markModelGroupSessionTaskEffort, peekModelGroupSessionBinding } from '../../model-groups/sessionBindings.js';
import { recoveryContext } from '../../model-groups/recoveryPick.js';
import { ColdPiRehydrationError } from '../coldPiRehydrationFailure.js';
import { createContextOverflowRollover } from '../contextOverflowRollover.js';
import { _resetSessionLastLiveUsageForTests, forgetSessionLastLiveUsage, rememberSessionLastLiveUsage } from '../sessionLastLiveUsage.js';
import {
  getActiveCatalog, getActiveCatalogWithCodexModels, setActiveCatalog, setDiscoveredCodexModels,
} from '../../maker-host/active-catalog.js';
import { projectSubscriptionPoolCatalog } from '../../maker-host/subscriptionPoolCatalog.js';
import { createSessionContextBudget } from '../../maker-host/sessionContextBudgetCore.js';
import { createModelContextProviderResolver } from '../../maker-host/modelContextProvider.js';
import { clearSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  pendingModelGroupChoiceRevision,
  projectPendingAgentSwitchIntent,
  registerMakerSessionAgentSwitchHandler,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../sessionAgentSwitchHandler.js';
import { createSharedTaskSettingGuard } from '../sharedTaskSetting.js';
import {
  acceptSessionRuntimeMutation,
  clearOwnerScopedSessionRuntimeSelection,
  clearSessionRuntimeControlState,
  getPendingSessionRuntimeMutation,
  getSessionRuntimeControlSnapshot,
  recordUserSessionRuntimeMutation,
  projectSessionRuntimeControl,
} from '../sessionRuntimeControl.js';
import { createSessionRuntimeFallback, type FallbackRouteProfile } from '../sessionRuntimeFallback.js';
import { createPendingSessionRuntimeControlSettlement } from '../pendingSessionRuntimeControlSettlement.js';
import { createKeepSessionTaskChoice, createSessionControlRuntimeWriter } from '../sessionControlRuntimeWriter.js';
import {
  createCanApplyAutomaticRuntimeSelection,
  createReadSessionRuntimeProfiles,
  createSelectSameAgentModel,
} from '../sessionRuntimeSelectionLanding.js';
import { createSetSessionEffort, createSetSessionFastMode, createStagePendingUserRuntimeAxis } from '../sessionRuntimeAxisSettings.js';
import { callbacksFromSessionModule } from '../../../renderer/features/cc-agent/__tests__/loadSidebarCallback.js';
import { createEffortChangeCoordinator, enqueueEffortChange } from '../../../renderer/components/new-chat/effortChangeQueue.js';
import { MAKER_INVOKE } from '../channels.js';
import {
  createHandleSetModel, refreshPiModelSettingsUnderLock, piModelSelectionUnderLockOptions, type InternalRuntimeSelectionOptions, type SessionRuntimeSelectionPorts,
} from '../sessionRuntimeSelectionApply.js';
import { MakerScheduleRunner, type MakerScheduleRunnerDeps, type SchedulerRunnerRuntime } from '../../scheduler-host/runner.js';
import { PiModelWindowConfirmationError, ScheduledModelSelectionApplyError } from '../scheduledModelSelection.js';
import { runtimeSelectionRequiresModelWindowConfirmation } from '../scheduledRuntimeModelSelection.js';
import type { ModelWindowSwitchPreparationResult } from '../contextOverflowRollover.js';
import { testModelChoiceStore } from './helpers/modelChoiceStore.js';
import { createInputEnqueueHarness } from './inputEnqueueHarness.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke, runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { createIpcError } from '../../../shared/ipc-errors.js';

const limits = vi.hoisted(() => ({ target: 272_000 as number | null }));
vi.mock('../../maker-host/model-context-limit-store.js', () => ({
  readModelContextLimit: (_agent: string, _provider: string, model: string) =>
    model === 'chatgpt/gpt-pool-window-fixture' ? limits.target : null,
  readModelContextLimits: () => ({}),
}));

const target = 'chatgpt/gpt-pool-window-fixture';
const current = 'chatgpt/gpt-current-window-fixture';

afterEach(() => {
  clearCurrentDbClient();
  clearSessionProvider('pi-pool-window');
  clearSessionProvider('deleted-custom-session');
  clearSessionRuntimeControlState('pi-pool-window');
  clearSessionRuntimeControlState('acp-busy-session');
  clearSessionRuntimeControlState('deleted-custom-session');
  _resetSessionLastLiveUsageForTests();
  setDiscoveredCodexModels([]);
  setActiveCatalog(BUNDLED_CATALOG);
  limits.target = 272_000;
});

function pooledCatalog(): Catalog {
  const catalog = structuredClone(BUNDLED_CATALOG);
  const openai = catalog.providers.find(provider => provider.id === 'openai')!;
  openai.models.pi = [{ id: current, name: 'Current', contextWindow: 250_000,
    contextWindowVerified: true, efforts: [], defaultEffort: null, piApi: 'openai-responses' }];
  setDiscoveredCodexModels([]);
  setActiveCatalog(catalog, { authorityCatalog: catalog });
  const models: CatalogModel[] = [{ id: target.slice('chatgpt/'.length), name: 'Pool target',
    contextWindow: 500_000, contextWindowVerified: false, efforts: [], defaultEffort: null,
    discoveredMetadata: { contextWindow: 500_000 } }];
  return projectSubscriptionPoolCatalog(getActiveCatalog(), {
    readPool: () => null,
    codexAccountState: () => ({ authenticated: true }),
    readSubscriptionPoolCodexModels: () => models,
    getActiveCatalogWithCodexModels,
    readSubscriptionPoolClaudeModels: () => null,
    getActiveCatalogWithClaudeModels: () => { throw new Error('unexpected Claude projection'); },
    readMergedProviderAccount: () => undefined,
    accountProviderId: () => 'openai',
    readProviderBoundAccountIds: () => new Set(),
  }, true);
}

async function selectPoolModel(
  action: 'hot' | 'refresh' | 'rebuild',
  origin: 'owner' | 'local' = 'owner',
  options: { cold?: boolean; busy?: boolean; choices?: ReturnType<typeof testModelChoiceStore>;
    finalWindow?: number; switchBoundary?: object; sessionBudget?: number } = {},
) {
  const catalog = pooledCatalog();
  const id = 'pi-pool-window';
  const row = { id, status: 'active', agentKind: 'pi', sdkSessionId: 'native-history',
    model: current, providerId: 'openai', contextTokens: 147_988,
    contextWindow: 250_000, fastMode: false, effort: '', remoteHostId: null,
    orcaRole: null as 'lead' | 'worker' | null, orcaRemoteLead: null as string | null };
  const setModel = vi.fn(async (model: string) => { live.model = model; });
  const live = {
    id, agentKind: 'pi', model: current, isTurnRunning: () => false,
    getUsageSnapshot: () => ({ contextTokens: row.contextTokens,
      contextWindow: live.model === target ? options.finalWindow ?? 272_000 : 250_000 }),
    previewModelSwitch: vi.fn(async () => ({ action, targetContextWindow: 272_000,
      windowVerified: false, reason: 'Pi must load the changed native compaction settings' })),
    setModel, setEffort: vi.fn(), setFastMode: vi.fn(),
  };
  let active = options.cold ? undefined : live;
  const rehydrate = vi.fn(async () => { active = live; });
  const prepareModelWindowSwitch = vi.fn(async (_sessionId: string,
    _target: Parameters<ReturnType<typeof createContextOverflowRollover>['prepareModelWindowSwitch']>[1],
  ): Promise<ModelWindowSwitchPreparationResult> => 'not-needed');
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const budget = createSessionContextBudget({
    resolveContextProviderId: createModelContextProviderResolver({
      readGatewayKey: () => null, hasClaudeNativeLogin: () => false, hasCodexOAuthLogin: () => true,
    }),
    readSessionContextWindowBudget: () => null,
    logger: log,
  });
  const resolveWindow = vi.fn(budget.resolveConfiguredContextWindow);
  const closeSession = vi.fn(async () => { active = undefined; });
  const requiresCodexThreadHostTransfer = vi.fn(async () => false);
  const needsSubscriptionAccountHandoff = vi.fn(async () => false);
  const choices = options.choices ?? testModelChoiceStore(() => 'fixture-owner');
  const { createCanApplyAutomaticRuntimeSelection } = await import('../sessionRuntimeSelectionLanding.js');
  const pendingSwitches = createPendingAgentSwitchRegistry(choices);
  const agentSwitchDeps: Partial<MakerSessionAgentSwitchHandlerDeps> = {};
  const select = createHandleSetModel(() => ({
    markRemoteSettingPersistedInsideHandler: vi.fn(),
    maker: {
      getSession: () => active, getSessionMeta: async () => row, closeSession, requiresCodexThreadHostTransfer,
      listActiveSessions: () => active ? [active] : [],
    },
    needsSubscriptionAccountHandoff,
    agentSwitchPending: pendingSwitches, agentSwitchDeps, log,
    canApplyAutomaticRuntimeSelection: createCanApplyAutomaticRuntimeSelection({ agentSwitchPending: pendingSwitches }),
    assertReviewSettingsUnlocked: vi.fn(), assertModelRouteUsable: vi.fn(),
    captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
    getSessionDbAgentKind: () => row.agentKind, isSessionInTurn: () => options.busy === true,
    getCodexProxyAuthInjectionState: () => null,
    readStoredSessionContextWindowBudget: async () => options.sessionBudget ?? null,
    resolveConfiguredContextWindow: resolveWindow,
    getDesktopProviderService: () => ({ listProviders: async () => catalog.providers }),
    localModelWindowSwitchErrorCode: (code: string) => isDeviceLinkInvoke() ? 'PRECONDITION_FAILED' : code,
    clearPendingCredentialSwitchForSession: vi.fn(), wakeSessionInputAfterCredentialSwitch: vi.fn(),
    registerPendingCredentialSwitchForSession: vi.fn(async () => {}),
    getPendingCredentialSwitchTarget: vi.fn(), recordSessionContextSnapshot: vi.fn(async () => {}),
    rehydrateColdPiRuntimeForWindowVerification: rehydrate,
    contextOverflowRolloverHolder: { prepareModelWindowSwitch },
    persistSessionFields: async (_id: string, patch: object, commit?: { modelChoiceCommit?: Parameters<typeof choices.land>[1] }) => {
      if (commit?.modelChoiceCommit) await choices.land(_id, commit.modelChoiceCommit);
      Object.assign(row, patch);
    },
    updateScheduledPreference: vi.fn(async () => {}), broadcastSessionPatched: vi.fn(),
    broadcastSessionRuntimeProjection: vi.fn(async () => {}),
    reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
  } as unknown as SessionRuntimeSelectionPorts));
  setCurrentDbClient({ drizzle: { select: () => ({ from: () => ({ where: () => ({
    limit: async () => [row],
    orderBy: () => ({ limit: async () => options.switchBoundary ? [options.switchBoundary] : [] }),
  }) }) }) } } as never, 'fixture-owner');
  setSessionProvider(id, 'openai');
  return { select, pendingSwitches, agentSwitchDeps, needsSubscriptionAccountHandoff, requiresCodexThreadHostTransfer, getSession: () => active,
    releaseRuntime: () => { active = undefined; },
    catalog, row, live, log, resolveWindow, closeSession, rehydrate, prepareModelWindowSwitch, choices,
    stage: (configStaged: boolean) => select(id, target, 'openai', undefined, undefined,
      { source: 'user', configStaged }),
    applyStored: () => select(id, target, 'openai', undefined, undefined,
      { source: 'user', applyingUserSelectionOnSend: true, requireStoredLocalModel: true }),
    apply: () => select(id, target, 'openai', undefined, undefined,
      { source: 'user', applyingUserSelectionOnSend: true,
        ...(origin === 'owner' ? { deviceLinkModelSelectionOrigin: origin } : {}) }) };
}

function automaticFallbackHarness(
  fixture: Awaited<ReturnType<typeof selectPoolModel>>,
  candidate: FallbackRouteProfile,
) {
  const applySessionRuntimeSelection = vi.fn(async (
    sessionId: string,
    model: string,
    providerId: string | null | undefined,
    selection: { effort: string | null; fastMode: boolean | 'ultrafast' },
    options: Parameters<typeof fixture.select>[5],
  ) => fixture.select(sessionId, model, providerId, undefined, selection as never, options));
  const readBotFallbackCandidate = vi.fn()
    .mockResolvedValueOnce({ isBot: true, candidate })
    .mockResolvedValue({ isBot: true, candidate: null });
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const fallback = createSessionRuntimeFallback({
    maker: { getSession: () => undefined, closeSession: fixture.closeSession },
    readSessionRuntimeProfiles: async () => ({
      effective: {
        agentKind: 'pi', agentDeviceId: null, model: current, providerId: 'openai', effort: null, fastMode: false,
      },
      control: getSessionRuntimeControlSnapshot(fixture.row.id),
    }),
    canApplyAutomaticRuntimeSelection: () => true,
    readBotFallbackCandidate,
    readSessionAgentDeviceId: async () => null,
    readSessionRuntimeFallbackSettings: () => ({ enabled: false }),
    getDesktopProviderService: vi.fn() as never,
    pendingSessionRuntimeFallbackRebuilds: new Map(),
    applySessionRuntimeSelection: applySessionRuntimeSelection as never,
    getPendingCredentialSwitchTarget: () => null,
    clearPendingCredentialSwitchForSession: vi.fn(),
    broadcastSessionRuntimeProjection: vi.fn(async () => {}),
    agentSwitchDeps: {} as never,
    performSessionAgentSwitch: vi.fn() as never,
    runtimeSelectionRequiresModelWindowConfirmation: () => false,
    log,
  });
  return { fallback, applySessionRuntimeSelection, readBotFallbackCandidate };
}

describe('local Codex subscription changes before send', () => {
  it('reapplies a staged current model to the live Codex thread without reselecting its source', async () => {
    const f = await selectPoolModel('hot', 'local');
    const { id } = f.row;
    const model = 'gpt-5.4';
    Object.assign(f.row, { agentKind: 'codex', model, contextTokens: 100, effort: 'high' });
    Object.assign(f.live, { agentKind: 'codex', model });
    const provider: ProviderView = Object.assign(f.catalog.providers.find(item => item.id === 'openai')!, { connected: true });
    provider.models.codex = [{ id: model, name: model, contextWindow: 272_000, efforts: ['high'], defaultEffort: 'high' }];
    await f.select(id, model, 'openai', undefined, { effort: 'high', fastMode: false }, { source: 'user', configStaged: true });
    expect(f.pendingSwitches.get(id)).toMatchObject({ sameAgentSelection: true, model, providerId: 'openai' });
    expect(f.pendingSwitches.get(id)?.reselectBuiltinCodexSource).toBeUndefined();
    expect(f.live.setModel).not.toHaveBeenCalled();
    await applyPendingAgentSwitchIfIdle({
      pendingSwitches: f.pendingSwitches, getLiveSession: f.getSession, log: f.log,
      selectSameAgentModel: createSelectSameAgentModel({
        applySessionRuntimeSelection: (task, next, source, selection, options) =>
          f.select(task, next, source, undefined, selection, options),
      }),
    } as unknown as MakerSessionAgentSwitchHandlerDeps, id, { bootstrapAfterSwitch: true });
    expect(f.live.setModel).toHaveBeenCalledExactlyOnceWith(model, expect.objectContaining({ providerId: 'openai' }));
    expect(f.closeSession).not.toHaveBeenCalled();
    expect(f.pendingSwitches.get(id)).toBeUndefined();
  });

  it.each(['live', 'cold', 'unavailable', 'same-account'] as const)('handles a staged source change (%s)', async scenario => {
    const f = await selectPoolModel('hot', 'local', { cold: scenario === 'cold' || scenario === 'same-account' });
    const { id } = f.row;
    const model = 'gpt-5.4';
    const providerId = 'openai-second';
    Object.assign(f.row, { agentKind: 'codex', model, contextTokens: 100 });
    Object.assign(f.live, { agentKind: 'codex', model });
    const openai = f.catalog.providers.find(item => item.id === 'openai')!;
    const codex: CatalogModel[] = [{ id: model, name: model, contextWindow: 272_000, efforts: ['high'], defaultEffort: 'high' }];
    const provider = { ...openai, id: providerId, connected: true, models: { codex } };
    f.catalog.providers.push(provider);
    const handoff = scenario !== 'same-account';
    const probe = f.needsSubscriptionAccountHandoff.mockResolvedValue(handoff);
    if (scenario === 'unavailable') probe.mockRejectedValue(new Error('No subscription account is available'));
    const bootstrapSwitchedSession = vi.fn();
    const deps = {
      pendingSwitches: f.pendingSwitches, getLiveSession: f.getSession, log: f.log,
      selectSameAgentModel: createSelectSameAgentModel({
        applySessionRuntimeSelection: (task, next, source, selection, options) =>
          f.select(task, next, source, undefined, selection, options),
      }),
      bootstrapSwitchedSession,
    } as unknown as MakerSessionAgentSwitchHandlerDeps;
    await f.pendingSwitches.set(id, { targetAgentKind: 'codex', providerId, model,
      sameAgentSelection: true, configStaged: true, effort: 'high', fastMode: false });
    const apply = applyPendingAgentSwitchIfIdle(deps, id, { bootstrapAfterSwitch: true });
    if (scenario === 'unavailable') {
      await expect(apply).rejects.toThrow('No subscription account is available');
      expect(f.pendingSwitches.get(id)?.providerId).toBe(providerId);
      expect(f.row.providerId).toBe('openai');
      expect(f.closeSession).not.toHaveBeenCalled();
      expect(bootstrapSwitchedSession).not.toHaveBeenCalled();
      return;
    }
    await apply;
    expect(f.closeSession).toHaveBeenCalledTimes(scenario === 'live' ? 1 : 0);
    expect(bootstrapSwitchedSession).toHaveBeenCalledTimes(handoff ? 0 : 1);
    expect(probe).toHaveBeenCalledWith(id, expect.objectContaining({ providerId, model, sdkSessionId: 'native-history' }));
    expect(f.requiresCodexThreadHostTransfer).toHaveBeenCalledTimes(handoff ? 0 : 1);
    expect(f.pendingSwitches.get(id)).toBeUndefined();
    expect(f.row).toMatchObject({ providerId, sdkSessionId: 'native-history' });
  });
});

describe('Pi model changes under the session lock', () => {
  type ApplyScheduledPiSelection = NonNullable<MakerScheduleRunnerDeps['applyPiModelSelectionUnderLock']>;

  function loadDesktopPiSelection() {
    const file = fs.readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
    const source = createSourceFile('register.ts', file, ScriptTarget.Latest, true);
    function findSelection(node: Node): Expression | undefined {
      if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.EqualsToken &&
          isIdentifier(node.left) && node.left.text === 'applyPiImModelSelectionHolder') {
        return node.right;
      }
      return forEachChild(node, findSelection);
    }
    const selection = findSelection(source);
    if (!selection) throw new Error('Desktop Pi model selection callback is missing');
    const compiled = transpileModule(`return (${selection.getText(source)});`, {
      compilerOptions: { target: ScriptTarget.ES2022 },
    }).outputText;
    const i18n = createMainI18n(() => ['en']);
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    return (handleSetModel: ReturnType<typeof createHandleSetModel>): ApplyScheduledPiSelection => {
      const ports = {
        handleSetModel, piModelSelectionUnderLockOptions, runtimeSelectionRequiresModelWindowConfirmation,
        PiModelWindowConfirmationError, ScheduledModelSelectionApplyError, log,
        t: i18n.t, tCount: i18n.tCount, getMainClassicalStyle: i18n.getMainClassicalStyle,
        getResolvedMainLocale: i18n.getResolvedMainLocale, rawMainString: i18n.rawMainString,
        lookupWithFallbackForTest: i18n.lookupWithFallbackForTest,
      };
      return new Function(...Object.keys(ports), compiled)(...Object.values(ports)) as ApplyScheduledPiSelection;
    };
  }

  const createDesktopPiSelection = loadDesktopPiSelection();

  async function scheduledPiSession(providerId = 'openai', orcaRole: 'lead' | 'worker' | null = null) {
    const f = await selectPoolModel('hot', 'local');
    const { id, model, contextWindow } = f.row;
    f.row.providerId = providerId;
    f.row.orcaRole = orcaRole;
    setSessionProvider(id, providerId);
    f.row.contextTokens = 237_500;
    f.live.previewModelSwitch.mockResolvedValue({ action: 'hot', targetContextWindow: contextWindow, windowVerified: true, reason: '' });
    const rollover = createContextOverflowRollover({
      getSessionRow: async () => ({ ...f.row, clearedAt: null }),
      getLiveSession: f.getSession, closeSession: f.closeSession, log: f.log,
      drainPersistQueue: async () => {}, listMessages: vi.fn(), findLatestRebuildMeta: vi.fn(),
      withCloseSuppressed: async (_id, fn) => fn(), commitRebuild: vi.fn(),
      setPendingHandoff: vi.fn(), replayUserMessage: vi.fn(),
    });
    f.prepareModelWindowSwitch.mockImplementation(rollover.prepareModelWindowSwitch);
    const refresh = (overrides: Partial<InternalRuntimeSelectionOptions> = {}) =>
      f.select(id, model, providerId, undefined, undefined, {
        ...piModelSelectionUnderLockOptions({ model, providerId }, {
          source: 'agent', refreshPiConfiguration: true, routeChangeAttribution: { by: 'scheduler', reason: 'scheduled' },
        }),
        ...overrides,
      });
    return { ...f, refresh };
  }

  function createScheduledPiDispatch(
    f: Awaited<ReturnType<typeof scheduledPiSession>>,
    entry: 'direct' | 'queued' = 'direct',
    cold = false,
    dispatch?: {
      queue?: MakerScheduleRunnerDeps['schedulerQueue'];
      notify: Notifier['notify'];
      touchUserSendInDb?: () => Promise<void>;
    },
  ) {
    const { id } = f.row;
    const listeners = new Set<(event: AgentEvent) => void>();
    const send = vi.fn<Session['send']>(async (_message, options) => {
      await options?.onAccepted?.();
      await options?.resolveAutoReviewUserIntent?.();
      options?.onDispatching?.();
      for (const listener of listeners) listener({ type: 'done', data: {}, source: 'pi', turnOrigin: options?.origin });
      return { accepted: true };
    });
    Object.assign(f.live, {
      send, workDir: '/fixture', getStatus: () => 'active', hasStartedClosing: () => false,
      stablePermissionModeState: { mode: 'ask' }, stablePlanModeState: { enabled: false },
      onEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const notify = vi.fn(dispatch?.notify);
    const onRunnerNotified = vi.fn();
    const runner = new MakerScheduleRunner({
      maker: {
        getSession: f.getSession, getSessionMeta: async () => ({ ...f.row, workDir: '/fixture' }),
        createSession: async () => f.live, isSessionAlive: () => !!f.getSession(),
        listActiveSessions: () => f.getSession() ? [f.live] : [],
        getCapabilities: () => ({ availableModels: [] }), recyclePiRuntimeIfResourcesDrifted: async () => false,
      } as unknown as Maker,
      getDb: () => ({ update: () => ({ set: () => ({ where: vi.fn() }) }) }) as never,
      notifier: { notify }, logger: { ...f.log, error: vi.fn() },
      applyPiModelSelectionUnderLock: createDesktopPiSelection(f.select),
      schedulerQueue: dispatch ? dispatch.queue : entry === 'queued' ? {
        isSessionBusy: () => true, hasQueuedPrompt: () => false, isPromptTracked: () => true, removeQueuedPrompt: vi.fn(),
        enqueuePrompt: async request => {
          if (cold) f.releaseRuntime();
          await request.onPreparing?.();
          await request.onAccepted({ permissionMode: 'ask', planMode: false });
          await send(request.text, { origin: request.origin });
          return { clientId: request.origin.runId };
        },
      } : undefined,
    }, {
      getSessionRowSnapshot: async () => f.row, getSessionFsSnapshot: async () => ({ permissionMode: 'ask', planModeEnabled: false }),
      restoreScheduledTarget: vi.fn(), isSessionInTurn: () => false, wireSessionToIpc: vi.fn(), noteSilentStopUserSend: vi.fn(),
      createMessage: vi.fn(), touchUserSendInDb: dispatch?.touchUserSendInDb ?? vi.fn(async () => {}),
      agentHandoffPending: { peek: async () => null },
    } as unknown as SchedulerRunnerRuntime);
    const schedule: Schedule = {
      id: 'follow-pi', targetSessionId: id, name: 'Follow Pi', prompt: 'Continue', jobType: 'prompt',
      agentKind: 'pi', source: 'user', kind: 'cron', cronExpr: '* * * * *', timezone: 'UTC',
      recurring: true, manual: false, workspaceKind: 'project', workingDir: '', useWorktree: false,
      notify: { desktop: true, feishu: false }, status: 'active', createdAt: 1, updatedAt: 1,
    };
    const fire = (index: number) => {
      if (cold && entry === 'direct') f.releaseRuntime();
      return runner.fire(schedule, {
        runId: `run-${index}`, firedAt: Date.now(), signal: new AbortController().signal, onRunnerNotified,
      });
    };
    return { fire, send, notify, onRunnerNotified, runner, schedule };
  }

  it.each([
    { entry: 'direct', cold: false, orcaRole: null }, { entry: 'queued', cold: false, orcaRole: null },
    { entry: 'direct', cold: true, orcaRole: null }, { entry: 'queued', cold: true, orcaRole: null },
    { entry: 'direct', cold: false, orcaRole: 'lead' },
    { entry: 'queued', cold: true, orcaRole: 'lead' },
    { entry: 'direct', cold: false, orcaRole: 'worker' },
  ] as const)('dispatches repeated $entry runs following the Pi route across 90% usage (cold: $cold, orca: $orcaRole)', async ({ entry, cold, orcaRole }) => {
    const f = await scheduledPiSession('openai', orcaRole);
    const { id, model, providerId, contextWindow } = f.row;
    const { fire, send } = createScheduledPiDispatch(f, entry, cold);
    for (const [index, tokens] of [224_999, 225_000, 237_500, 237_500].entries()) {
      f.row.contextTokens = tokens;
      await expect(fire(index), `dispatch at ${tokens}/${contextWindow}`).resolves.toMatchObject({ sessionId: id });
      expect(f.live.setModel).toHaveBeenCalledTimes(index + 1);
      expect(f.live.setModel).toHaveBeenLastCalledWith(model, expect.objectContaining({ providerId }));
      expect(send).toHaveBeenCalledTimes(index + 1);
      expect(f.live.setModel.mock.invocationCallOrder[index]).toBeLessThan(send.mock.invocationCallOrder[index]!);
      expect(f.row.sdkSessionId).toBe('native-history');
    }
    expect(f.rehydrate).toHaveBeenCalledTimes(cold ? 4 : 0);
    expect(f.prepareModelWindowSwitch).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
  });

  async function scheduledPiCustomModel(targetContextWindow?: number) {
    const providerId = 'local-scheduled000000000000000001';
    const model = 'custom-local/deepseek-v4.1-flash';
    const contextWindow = 1_048_576;
    const f = await scheduledPiSession(providerId);
    const provider: ProviderView = {
      id: providerId, name: 'Local Pi Connection', source: 'user', connected: true,
      auth: { method: 'apiKey' }, agents: ['pi'],
      routing: { pi: { upstream: 'https://pi-model.example', authStrategy: 'api-key-header' } },
      models: { pi: [{
        id: model, name: 'DeepSeek', contextWindow: targetContextWindow ?? contextWindow, contextWindowVerified: true,
        efforts: [], defaultEffort: null, piApi: 'openai-completions',
      }] },
    };
    f.catalog.providers.push(provider);
    Object.assign(f.row, { model, contextWindow, contextTokens: 944_821 });
    f.live.model = model;
    f.live.getUsageSnapshot = () => ({ contextTokens: f.row.contextTokens, contextWindow });
    return { ...f, provider };
  }

  it.each([
    'direct-hot', 'queued-hot', 'direct-shrink', 'queued-shrink',
    'queued-high', 'queued-unknown', 'queued-cancel', 'direct-muted', 'queued-muted',
    'queued-late-pause', 'queued-owner-change', 'queued-delivery-error', 'queued-stale-route',
    'queued-once-touch', 'queued-once-mobile', 'queued-stale-pause', 'queued-stale-delete', 'queued-stale-stop',
  ] as const)('settles Pi timed dispatch after enqueue returns (%s)', async scenario => {
    const queued = scenario.startsWith('queued');
    const muted = scenario.endsWith('muted');
    const hot = scenario.endsWith('hot');
    const unknown = scenario.endsWith('unknown');
    const high = scenario.endsWith('high');
    const cancel = scenario.endsWith('cancel');
    const latePause = scenario === 'queued-late-pause';
    const ownerChange = scenario === 'queued-owner-change';
    const deliveryError = scenario === 'queued-delivery-error';
    const staleRoute = scenario === 'queued-stale-route';
    const onceTouch = scenario === 'queued-once-touch';
    const onceMobile = scenario === 'queued-once-mobile';
    const stalePause = scenario === 'queued-stale-pause';
    const staleDelete = scenario === 'queued-stale-delete';
    const staleStop = scenario === 'queued-stale-stop';
    const staleSchedule = stalePause || staleDelete || staleStop;
    const delayedMobile = latePause || ownerChange || deliveryError || onceMobile || staleSchedule;
    const shrink = !hot && !unknown && !high && !cancel;
    const f = await scheduledPiCustomModel(shrink ? 800_000 : undefined);
    if (unknown) { delete f.provider.models.pi![0]!.contextWindow; f.provider.models.pi![0]!.contextWindowVerified = false; }
    const window = shrink ? 800_000 : f.row.contextWindow;
    f.live.previewModelSwitch.mockResolvedValue({
      action: hot ? "hot" : unknown ? "unavailable" : shrink ? "rebuild" : "refresh",
      targetContextWindow: unknown ? undefined : window, windowVerified: hot, reason: unknown ? "Fixture cannot verify native settings" : "",
    });
    let request: Parameters<NonNullable<MakerScheduleRunnerDeps['schedulerQueue']>['enqueuePrompt']>[0] | undefined;
    let enqueueCount = 0;
    let resolveEnqueue!: () => void;
    let finishMobileLookup!: () => void;
    const mobileLookup = new Promise<void>(resolve => { finishMobileLookup = resolve; });
    const touchUserSendInDb = vi.fn(async () => { if (onceTouch) await mobileLookup; });
    let finishScheduleWrite!: () => void;
    const scheduleWrite = new Promise<void>(resolve => { finishScheduleWrite = resolve; });
    const resolveMobileTeammate = vi.fn(async () => {
      if (delayedMobile) await mobileLookup;
      return undefined;
    });
    const desktop: Array<{ sessionId: string; body?: string }> = [];
    const mobile: Array<{ sessionId: string; detail?: string; eventId: string }> = [];
    const notifications = new ScheduleNotifier({
      feishuIm: {} as never, logger: f.log, shouldNotifyDesktop: () => true, isRunAlertShownElsewhere: () => false,
    }, {
      getMobileNotifyGeneration: () => 1, isSessionNotificationsMutedSync: () => muted,
      formatFailureNotificationBody: run => run.errorMsg,
      showSessionNotification: payload => { desktop.push(payload); },
      resolveMobileTeammate,
      sendMobileSessionNotify: payload => {
        if (deliveryError) throw new Error('fixture mobile delivery failed');
        if (!muted) mobile.push(payload);
      },
    });
    const fixture = createScheduledPiDispatch(f, queued ? 'queued' : 'direct', false, {
      queue: queued ? {
        isSessionBusy: () => true, hasQueuedPrompt: () => false, isPromptTracked: () => !!request,
        removeQueuedPrompt: () => { request = undefined; },
        releasePrompt: () => { request = undefined; },
        enqueuePrompt: async item => {
          enqueueCount++;
          request = item;
          setImmediate(resolveEnqueue);
          return { clientId: item.origin.runId };
        },
      } : undefined,
      notify: (schedule, run, guard) => notifications.notify(schedule, run, guard),
      touchUserSendInDb,
    });
    if (hot) {
      const selectedModel = f.row.model;
      const originalModel = "fixture-previous-pi";
      f.provider.models.pi!.push({ ...f.provider.models.pi![0]!, id: originalModel, contextWindow: 1_200_000 });
      f.row.model = originalModel;
      f.live.model = originalModel;
      f.row.contextWindow = 1_200_000;
      f.row.contextTokens = 12_000;
      f.live.getUsageSnapshot = () => ({ contextTokens: f.row.contextTokens, contextWindow: f.row.contextWindow });
      const confirmation = { effort: null, fastMode: false, confirmedContextWindow: window } as const;
      await f.select(f.row.id, selectedModel, f.row.providerId, undefined, confirmation, { source: "user" });
      const intent = f.pendingSwitches.get(f.row.id)!;
      expect(intent.model).toBe(selectedModel);
      const landSelection = createSelectSameAgentModel({ applySessionRuntimeSelection: (_id, model, providerId, axes, options) => f.select(_id, model, providerId, undefined, axes, options) });
      const landed = await landSelection(f.row.id, intent, true);
      expect(landed.superseded).not.toBe(true);
      if (f.pendingSwitches.get(f.row.id) === intent) await f.pendingSwitches.clear(f.row.id);
      if (!f.getSession()) await f.rehydrate();
      expect(landed.deferred).toBe(false);
      expect(f.live.model).toBe(selectedModel);
      f.row.contextWindow = window;
      await fixture.send("interactive fixture");
      expect(fixture.send.mock.calls.length).toBe(1);
      fixture.send.mockClear();
      f.row.contextTokens = 944_821;
    }
    const base = Date.UTC(2026, 0, 1);
    let now = base;
    let schedule: Schedule = {
      ...fixture.schedule, recurring: !onceTouch && !onceMobile, silentWhenIdle: muted, nextFireAt: base + 60_000,
    };
    let deleted = false;
    const rows = new Map<string, ScheduleRun>();
    const storage = {
      listActive: async () => schedule.status === 'active' ? [schedule] : [],
      get: async (id: string) => !deleted && id === schedule.id ? schedule : null,
      update: async (_id: string, patch: Partial<Schedule>) => {
        if (onceMobile && patch.status === 'expired') await scheduleWrite;
        schedule = { ...schedule, ...patch };
        return schedule;
      },
      delete: async () => { deleted = true; },
      hasUnfinishedRuns: async () => false,
      claimDueFire: async (_id: string, expected: number) => {
        if (schedule.status !== 'active' || schedule.nextFireAt !== expected) return null;
        schedule = { ...schedule, nextFireAt: undefined, lastFiredAt: now };
        return schedule;
      },
      insertRun: async (run: ScheduleRun) => { rows.set(run.id, run); return run; },
      updateRun: async (id: string, patch: Partial<ScheduleRun>) => {
        const run = rows.get(id);
        if (!run) return null;
        const updated = { ...run, ...patch };
        rows.set(id, updated);
        return updated;
      },
      getRun: async (id: string) => rows.get(id) ?? null,
      listRuns: async () => [...rows.values()].reverse(),
      hasFreshRunningRuns: async () => false,
      hasRunningRuns: async () => false,
      markRunningAsInterrupted: async () => [],
      touchRunHeartbeats: async () => {},
    } satisfies Partial<ScheduleStorage>;
    let forced = 0;
    let failed = 0;
    let ownerCurrent = true;
    const scheduler = new Scheduler({
      storage: storage as ScheduleStorage, runner: fixture.runner, clock: { now: () => now },
      captureFireContext: () => () => { if (!ownerCurrent) throw new Error('fixture owner changed'); },
      generateId: () => `fixture-${rows.size + 1}`, maxConcurrentRuns: 1, maxConcurrentPrechecks: 1,
      createBackgroundInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
      notifyForcedFailure: async ({ runId }) => {
        forced++;
        const run = rows.get(runId);
        if (run) await notifications.notify(schedule, run);
      },
    });
    scheduler.on('failed', () => { failed++; });
    fixture.runner.attachScheduler(scheduler);
    await scheduler.start();
    try {
      const turns = hot ? 3 : 1;
      for (let index = 0; index < turns; index++) {
        now = schedule.nextFireAt!;
        expect(Number.isFinite(now)).toBe(true);
        const signal = new Promise<void>(resolve => { resolveEnqueue = resolve; });
        const tick = scheduler.tick();
        if (queued) {
          await Promise.race([signal, tick]);
          expect(enqueueCount).toBe(index + 1);
          expect(fixture.send.mock.calls.length).toBe(index);
          const item = request!;
          expect(item.origin.runId).toBe(`fixture-${index + 1}`);
          if (cancel) {
            await scheduler.pause(schedule.id);
          } else {
            item.onQueuedPermissions?.({ permissionMode: 'ask', planMode: false });
            const preparations = new Map([[item.origin.runId, {
              onPreparing: item.onPreparing!,
              onPreparationFailed: error => {
                if (staleRoute) recordUserSessionRuntimeMutation(f.row.id);
                item.onPreparationFailed?.(error);
                item.onPreparationFailed?.(error);
              },
            }]]);
            const prepared = await runSchedulerQueuedPreparation(item.origin.runId, preparations, () => { request = undefined; })
              .then(() => true, () => false);
            if (!unknown) expect(prepared).toBe(hot);
            if (prepared) {
              const accepted = await Promise.resolve(item.onAccepted({ permissionMode: "ask", planMode: false })).then(() => true, error => { if (unknown && error?.name === "AcceptedCallbackDispatchCancelled") return false; throw error; });
              if (accepted) await fixture.send(item.text, { origin: item.origin });
            }
          }
        }
        if (onceMobile) {
          await vi.waitFor(() => expect(resolveMobileTeammate).toHaveBeenCalledTimes(1));
          finishScheduleWrite();
        }
        await tick;
      }
      const last = [...rows.values()].at(-1)!;
      const history = last?.errorMsg ?? '';
      expect(rows.size).toBe(turns);
      expect(forced).toBe(0);
      expect(failed).toBe(hot ? 0 : 1);
      expect(last.status).toBe(hot ? 'success' : cancel ? 'aborted' : 'failed');
      expect(last.sessionId).toBe(f.row.id);
      expect(fixture.send.mock.calls.length).toBe(hot ? 3 : 0);
      expect(f.row.sdkSessionId).toBe('native-history');
      if (!hot && !cancel) {
        expect(history.length).toBeGreaterThan(0);
        expect(history.includes(f.row.providerId)).toBe(false);
        expect(history.includes(f.row.model)).toBe(false);
      }
      if (cancel) expect(request).toBeUndefined();
      if (scenario === 'queued-shrink') expect(history).toMatch(/requires confirmation/);
      if (high) expect(history).toMatch(/compact the session/);
      if (onceTouch || onceMobile) {
        expect(schedule.status).toBe('expired');
        expect(schedule.lastFiredAt).toBe(last.firedAt);
      }
      if (onceTouch) {
        expect(touchUserSendInDb).toHaveBeenCalledTimes(1);
        expect(desktop).toHaveLength(0);
        finishMobileLookup();
      }
      if (delayedMobile) {
        await vi.waitFor(() => expect(resolveMobileTeammate).toHaveBeenCalledTimes(1));
        expect(desktop).toHaveLength(1);
        if (latePause) await scheduler.pause(schedule.id);
        if (ownerChange) ownerCurrent = false;
        if (staleSchedule) {
          let returnSnapshot!: () => void;
          const heldSnapshot = new Promise<void>(resolve => { returnSnapshot = resolve; });
          const getSchedule = scheduler.get.bind(scheduler);
          const snapshot = vi.fn();
          const get = vi.spyOn(scheduler, 'get').mockImplementationOnce(async id => {
            const row = await getSchedule(id);
            snapshot(row?.status);
            await heldSnapshot;
            return row;
          });
          try {
            finishMobileLookup();
            await vi.waitFor(() => expect(snapshot).toHaveBeenCalledExactlyOnceWith('active'));
            if (stalePause) expect((await scheduler.pause(schedule.id)).status).toBe('paused');
            if (staleDelete) {
              await scheduler.delete(schedule.id);
              expect(await getSchedule(schedule.id)).toBeNull();
            }
            if (staleStop) await scheduler.stop();
            expect(mobile).toHaveLength(0);
          } finally {
            returnSnapshot();
            get.mockRestore();
          }
        } else {
          finishMobileLookup();
        }
      }
      const notices = hot ? turns : cancel || unknown || muted || staleRoute ? 0 : 1;
      const notifierCalls = muted ? 1 : notices;
      if (notifierCalls) await vi.waitFor(() => expect(fixture.notify).toHaveBeenCalledTimes(notifierCalls));
      await Promise.all(fixture.notify.mock.results.map(result => result.value));
      expect(fixture.notify).toHaveBeenCalledTimes(notifierCalls);
      expect(desktop).toHaveLength(notices);
      expect(mobile).toHaveLength(delayedMobile && !onceMobile ? 0 : notices);
      if (notices === 1) {
        expect(desktop[0]?.sessionId).toBe(f.row.id);
        expect(desktop[0]?.body).toBe(history);
        if (!delayedMobile || onceMobile) {
          expect(mobile[0]?.sessionId).toBe(f.row.id);
          expect(mobile[0]?.eventId).toBe(`schedule-run:${last.id}`);
          expect(mobile[0]?.detail).toBe(history);
        }
      }
    } finally {
      finishMobileLookup();
      finishScheduleWrite();
      await scheduler.stop();
    }
  }, 4_000);

  it('distinguishes high usage from a smaller window on a settings refresh', async () => {
    const f = await scheduledPiCustomModel();
    f.live.previewModelSwitch.mockResolvedValue({
      action: 'rebuild', targetContextWindow: f.row.contextWindow, windowVerified: false, reason: '',
    });
    await expect(refreshPiModelSettingsUnderLock(f.select, f.row.id, f.row.model, f.row.providerId))
      .rejects.toMatchObject({ code: 'MODEL_CONTEXT_LIMIT_HIGH_USAGE' });
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
  });

  it('protects a live Pi task during a context limit edit and allows retry after compaction', async () => {
    const store = await vi.importActual<typeof import('../../maker-host/model-context-limit-store.js')>('../../maker-host/model-context-limit-store.js');
    const f = await scheduledPiCustomModel(800_000);
    const { model, providerId } = f.row;
    const route = { modelId: model, providerId, agent: 'pi' as const };
    const stamp = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
    const harness = new IpcHarness();
    const broadcastChanged = vi.fn();
    const applyPiRefresh = refreshPiModelSettingsUnderLock.bind(null, f.select);
    const live = Object.assign(f.live, { agentKind: 'pi' as const, requiresModelSwitchRebuild: () => true });
    live.previewModelSwitch.mockResolvedValue({ action: 'rebuild', targetContextWindow: 800_000, windowVerified: false, reason: '' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-settings-'));
    const scoped = vi.spyOn(ownerContext, 'ownerScopedPath').mockImplementation((...parts) => path.join(dir, ...parts));
    onTestFinished(() => { scoped.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); });
    store.writeModelContextLimits([route], f.row.contextWindow);
    const deps: Partial<ProviderHandlerDeps> = {
      assertTrustedSender: vi.fn(), beginRouteMutation: () => () => {},
      currentOwnerSession: () => ({ dataOwnerId: stamp.dataOwnerId, generation: stamp.ownerGeneration }),
      listProviders: async () => [f.provider],
      broadcastChanged,
      readModelContextLimit: t => {
        const limit = store.readModelContextLimit(t.agent, t.providerId, t.modelId);
        return { limit, isCustomized: limit !== null };
      },
      writeModelContextLimit: (targets, limit) => store.writeModelContextLimitsWithRefresh(targets, limit, () =>
        refreshActiveModelContextSettings({
          targets, applyPiRefresh, inferProviderId: () => providerId, assertCurrent: () => {},
          withSessionLock: async (_id, run) => run(), hasPendingSelection: () => false,
          runtime: { maker: { getSession: () => live, listActiveSessions: () => [live], closeSession: f.closeSession } },
        })),
    };
    registerProviderHandlers(harness, deps as ProviderHandlerDeps);
    const save = () => harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, route, 800_000, stamp);
    const read = () => harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_GET, route);
    const error = await save().catch((reason: unknown) => reason);
    expect(f.prepareModelWindowSwitch).toHaveBeenCalledWith(f.row.id, expect.objectContaining({ contextWindow: 800_000 }));
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
    expect(broadcastChanged).not.toHaveBeenCalled();
    await expect(read()).resolves.toMatchObject({ limit: 1_048_576 });
    expect(error).toMatchObject({ code: 'MODEL_CONTEXT_LIMIT_SMALLER_WINDOW' });
    f.row.contextTokens = 10_000;
    await expect(save()).resolves.toMatchObject({ limit: 800_000 });
    await expect(read()).resolves.toMatchObject({ limit: 800_000 });
    expect(broadcastChanged).toHaveBeenCalledOnce();
  });

  it('dispatches successive runs following a verified third-party Pi route on both sides of 90%', async () => {
    const f = await scheduledPiCustomModel();
    f.live.previewModelSwitch.mockResolvedValue({
      action: 'hot', targetContextWindow: f.row.contextWindow, windowVerified: true, reason: '',
    });
    const { fire, send } = createScheduledPiDispatch(f);

    for (const [index, tokens] of [943_718, 943_719, 944_821, 944_821].entries()) {
      f.row.contextTokens = tokens;
      await expect(fire(index), `dispatch at ${tokens}/${f.row.contextWindow}`).resolves.toMatchObject({ sessionId: f.row.id });
      expect(send).toHaveBeenCalledTimes(index + 1);
      expect(f.row.sdkSessionId).toBe('native-history');
    }
  });

  it('explains how to recover a scheduled Pi run blocked by high usage in the same context window', async () => {
    const f = await scheduledPiCustomModel();
    f.live.previewModelSwitch.mockResolvedValue({
      action: 'refresh', targetContextWindow: f.row.contextWindow, windowVerified: false, reason: '',
    });
    const { fire, send, notify } = createScheduledPiDispatch(f);

    const error = await fire(0).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/schedule Pi route sync failed before dispatch/);
    expect(message).not.toMatch(/smaller context window/i);
    expect(message).toMatch(/compact|compress/i);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), expect.objectContaining({ sessionId: f.row.id, status: 'failed', errorMsg: message }),
    );
    expect(send).not.toHaveBeenCalled();
    expect(f.row.sdkSessionId).toBe('native-history');
  });

  it('explains high context usage when a queued Pi preparation needs a window refresh in the same window', async () => {
    const f = await scheduledPiCustomModel();
    f.live.previewModelSwitch.mockResolvedValue({
      action: 'hot', targetContextWindow: f.row.contextWindow, windowVerified: true, reason: '',
    });
    const direct = createScheduledPiDispatch(f);
    await expect(direct.fire(0)).resolves.toMatchObject({ sessionId: f.row.id });
    expect(direct.send).toHaveBeenCalledTimes(1);

    f.live.previewModelSwitch.mockResolvedValue({
      action: 'refresh', targetContextWindow: f.row.contextWindow, windowVerified: false, reason: '',
    });
    const queued = createScheduledPiDispatch(f, 'queued');
    const error = await queued.fire(1).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toMatch(/Scheduled model selection could not be applied/);
    expect(message).not.toMatch(/context window change requires confirmation/i);
    expect(message).not.toMatch(/smaller context window/i);
    expect(message).toMatch(/compact|compress/i);
    expect(queued.send).not.toHaveBeenCalled();
    expect(f.row.sdkSessionId).toBe('native-history');

    f.row.contextTokens = 850_000;
    await expect(queued.fire(2)).resolves.toMatchObject({ sessionId: f.row.id });
    expect(queued.send).toHaveBeenCalledTimes(1);
  });

  it('keeps the queued Pi window confirmation diagnostic when the target window really shrinks', async () => {
    const targetContextWindow = 800_000;
    const f = await scheduledPiCustomModel(targetContextWindow);
    f.live.previewModelSwitch.mockResolvedValue({
      action: 'rebuild', targetContextWindow, windowVerified: false, reason: '',
    });
    const { fire, send } = createScheduledPiDispatch(f, 'queued');

    const error = await fire(0).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/context window change requires confirmation/i);
    expect(send).not.toHaveBeenCalled();
    expect(f.row.sdkSessionId).toBe('native-history');
  });

  it('keeps a scheduled Pi message unsent when the target window really shrinks', async () => {
    const targetContextWindow = 800_000;
    const f = await scheduledPiCustomModel(targetContextWindow);
    f.live.previewModelSwitch.mockResolvedValue({
      action: 'rebuild', targetContextWindow, windowVerified: false, reason: '',
    });
    const { fire, send, notify, onRunnerNotified } = createScheduledPiDispatch(f);

    const error = await fire(0).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/smaller|shrink|reduce|less than/i);
    expect(send).not.toHaveBeenCalled();
    expect(f.row.sdkSessionId).toBe('native-history');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'follow-pi' }),
      expect.objectContaining({
        id: 'run-0', sessionId: f.row.id, status: 'failed', errorMsg: (error as Error).message,
      }),
    );
    expect((error as Error).message).not.toContain(f.row.model);
    expect((error as Error).message).not.toContain(f.row.providerId);
    expect(onRunnerNotified).toHaveBeenCalledExactlyOnceWith('failure');
  });

  it.each(['smaller', 'unverified', 'rebuild', 'provider', 'non-scheduler'] as const)(
    'keeps Pi confirmation for refresh scenario %s', async scenario => {
      for (const orcaRole of [null, 'lead'] as const) {
        const f = await scheduledPiSession('openai', orcaRole);
        const targetContextWindow = scenario === 'smaller' ? 200_000 : f.row.contextWindow;
        f.live.previewModelSwitch.mockResolvedValue({
          action: scenario === 'rebuild' ? 'rebuild' : 'hot',
          targetContextWindow, windowVerified: scenario !== 'unverified' && scenario !== 'rebuild', reason: '',
        });
        const result = await f.refresh({
          ...(scenario === 'provider' ? { previousPiRoute: { model: current, providerId: 'other' } } : {}),
          ...(scenario === 'non-scheduler' ? { routeChangeAttribution: undefined } : {}),
        });
        expect(result, orcaRole ?? 'local').toMatchObject({
          contextWindowConfirmationRequired: targetContextWindow, contextTokensForConfirmation: f.row.contextTokens,
        });
        expect(f.live.setModel, orcaRole ?? 'local').not.toHaveBeenCalled();
        expect(f.closeSession, orcaRole ?? 'local').not.toHaveBeenCalled();
      }
    },
  );

  it('keeps Pi confirmation for a scheduled refresh of an Orca remote lead session', async () => {
    const f = await scheduledPiSession();
    f.row.orcaRemoteLead = JSON.stringify({ leadDeviceId: 'lead-device', leadSessionId: 'lead-session', workerLabel: 'worker' });
    await expect(f.refresh()).resolves.toMatchObject({
      contextWindowConfirmationRequired: f.row.contextWindow, contextTokensForConfirmation: f.row.contextTokens,
    });
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
  });

  it.each([
    { concurrentStart: false, finalWindow: 200_000 },
    { concurrentStart: true, finalWindow: 200_000 },
    { concurrentStart: true, finalWindow: 0 },
  ])('checks the final Pi window $finalWindow after a verified refresh (concurrent start: $concurrentStart)', async ({
    concurrentStart, finalWindow,
  }) => {
    const f = await scheduledPiSession();
    if (concurrentStart) {
      f.releaseRuntime();
      const start = f.rehydrate.getMockImplementation()!;
      f.rehydrate.mockImplementationOnce(async () => {
        await start();
        throw new ColdPiRehydrationError('bootstrap-failed', 'another start won the race');
      });
    }
    f.live.setModel.mockImplementationOnce(async () => {
      f.live.getUsageSnapshot = () => ({ contextTokens: f.row.contextTokens, contextWindow: finalWindow });
    });
    if (finalWindow) {
      await expect(f.refresh()).resolves.toMatchObject({ contextWindowConfirmationRequired: finalWindow });
    } else {
      await expect(f.refresh()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    }
    expect(f.rehydrate).toHaveBeenCalledTimes(concurrentStart ? 1 : 0);
    expect(f.live.setModel).toHaveBeenCalledOnce();
    expect(f.closeSession).toHaveBeenCalledOnce();
    expect(f.row.sdkSessionId).toBe('native-history');
  });

  it.each([true, false])('checks the restored Pi window when live usage is initially zero (verified: %s)', async windowVerified => {
    const f = await scheduledPiSession();
    f.releaseRuntime();
    f.live.getUsageSnapshot = () => ({ contextTokens: 0, contextWindow: f.row.contextWindow });
    f.live.previewModelSwitch.mockResolvedValue({
      action: 'hot', targetContextWindow: f.row.contextWindow, windowVerified, reason: '',
    });
    const result = await f.refresh();
    expect(f.rehydrate).toHaveBeenCalledOnce();
    expect(result.contextWindowConfirmationRequired).toBe(windowVerified ? undefined : f.row.contextWindow);
    expect(f.live.setModel).toHaveBeenCalledTimes(windowVerified ? 1 : 0);
    expect(f.closeSession).toHaveBeenCalledTimes(windowVerified ? 0 : 1);
    expect(f.row.sdkSessionId).toBe('native-history');
  });

  it('stops before retiring Pi when a scheduled refresh becomes a rebuild at apply', async () => {
    const f = await scheduledPiSession();
    f.live.previewModelSwitch.mockResolvedValueOnce({
      action: 'hot', targetContextWindow: f.row.contextWindow, windowVerified: true, reason: '',
    }).mockResolvedValue({ action: 'rebuild', targetContextWindow: 200_000, windowVerified: false, reason: '' });
    await expect(f.refresh()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
  });

  it.each(['ssh', 'scoped'])('keeps the %s Pi route outside the local scheduler exception', async origin => {
    const f = await scheduledPiSession('remote-pi');
    if (origin === 'ssh') Object.assign(f.row, { remoteHostId: 'ssh-host' });
    await expect(f.refresh(origin === 'ssh' ? {} : { deviceLinkModelSelectionOrigin: 'scoped' }))
      .rejects.toMatchObject({ code: 'MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED' });
    expect(f.live.setModel).not.toHaveBeenCalled();
  });

  it('honors a saved Pi route override even when the live route already matches', async () => {
    const f = await scheduledPiSession();
    f.prepareModelWindowSwitch.mockResolvedValueOnce('not-needed');
    await f.refresh({ applyingUnattendedSelection: true });
    expect(f.prepareModelWindowSwitch).toHaveBeenCalledWith(f.row.id,
      expect.objectContaining({ confirmedTargetPressure: true, recheckTargetPressure: true }));
  });

  it.each([
    { options: { refreshPiConfiguration: true, source: 'agent', applyingUnattendedSelection: true,
      routeChangeAttribution: { by: 'scheduler', reason: 'scheduled' } }, by: 'scheduler', reason: 'scheduled' },
    { options: { refreshPiConfiguration: true, source: 'agent' }, by: 'agent', reason: 'pi-config-refresh' },
    { options: {}, by: 'user', reason: 'explicit' },
  ] as const)('records the committed route for $by', async ({ options, by, reason }) => {
    const { peekSessionRouteChange } = await import('../sessionRuntimeControl.js');
    const { select, row, live } = await selectPoolModel('hot');
    const previousRoute = { model: current, providerId: 'openai' };
    const result = await select(row.id, target, 'openai', undefined, undefined,
      piModelSelectionUnderLockOptions(previousRoute, options));
    expect(result.deferred).toBe(false);
    expect(live.model).toBe(target);
    expect(peekSessionRouteChange(row.id)).toMatchObject({
      by, reason, from: previousRoute, to: { model: target, providerId: 'openai' },
    });
  });

  it('records a scheduled model selection as coming from the scheduler', async () => {
    const { applyScheduledRuntimeModelSelection } = await import('../scheduledRuntimeModelSelection.js');
    const { peekSessionRouteChange } = await import('../sessionRuntimeControl.js');
    const { select, row, live, catalog } = await selectPoolModel('hot');
    Object.assign(catalog.providers.find(item => item.id === 'openai')!, { connected: true });
    const previousRoute = { model: current, providerId: 'openai' };
    const applyRuntimeSelection = (sessionId: string, model: string, providerId: string | null | undefined,
      selection: Parameters<typeof select>[4], options: Parameters<typeof select>[5]) =>
      select(sessionId, model, providerId, undefined, selection, options);
    const result = await applyScheduledRuntimeModelSelection(applyRuntimeSelection, row.id, {
      agentKind: 'pi', model: target, providerId: 'openai', effort: null, fastMode: false,
    });
    expect(result).toBeUndefined();
    expect(live.model).toBe(target);
    expect(peekSessionRouteChange(row.id)).toMatchObject({
      by: 'scheduler', reason: 'scheduled', from: previousRoute, to: { model: target, providerId: 'openai' },
    });
  });
});

describe('remembering a local model', () => {
  it.each([
    ...(['explicit', 'model-group', 'fallback'] as const).flatMap(reason =>
      (['tracker', 'native', 'late-native'] as const).map(busy => ({ reason, busy, axis: undefined as 'effort' | 'fast' | undefined, productionCallback: false, coldAxis: false, activeOverride: false, uiAxis: false }))),
    ...(['explicit', 'model-group'] as const).flatMap(reason =>
      (['effort', 'fast'] as const).flatMap(axis => [false, true].map(coldAxis => ({ reason, busy: 'tracker' as const, axis, productionCallback: false, coldAxis, activeOverride: false, uiAxis: false })))),
    ...(['explicit', 'model-group'] as const).flatMap(reason => [false, true].flatMap(activeOverride =>
      (activeOverride ? [undefined, 'effort', 'fast'] as const : [undefined]).map(axis =>
        ({ reason, busy: 'tracker' as const, axis, productionCallback: true, coldAxis: false, activeOverride, uiAxis: false })))),
    ...(['explicit', 'model-group'] as const).flatMap(reason =>
      (['effort', 'fast'] as const).flatMap(axis => [false, true].map(coldAxis =>
        ({ reason, busy: 'tracker' as const, axis, productionCallback: true, coldAxis, activeOverride: !coldAxis, uiAxis: true })))),
    { engine: 'pi' as const, reason: 'explicit' as const, busy: 'tracker' as const, axis: undefined,
      productionCallback: false, coldAxis: false, activeOverride: false, uiAxis: false },
    ...[true, false].flatMap(targetFastAllowed => [false, true].map(coldAxis =>
      ({ targetFastAllowed, reason: 'model-group' as const, busy: 'tracker' as const, axis: 'fast' as const,
        productionCallback: true, coldAxis, activeOverride: !coldAxis, uiAxis: true }))),
    ...(['deterministic', 'unavailable', 'window-unknown', 'transient', 'new-generation', 'owner-change', 'unrelated'] as const).map(rejection =>
      ({ rejection, reason: 'explicit' as const, busy: 'tracker' as const, axis: undefined,
        productionCallback: true, coldAxis: false, activeOverride: true, uiAxis: false })),
  ].map(test => ({ engine: 'codex' as 'codex' | 'pi', targetFastAllowed: undefined as boolean | undefined,
    rejection: undefined as 'deterministic' | 'unavailable' | 'window-unknown' | 'transient' | 'new-generation' | 'owner-change' | 'unrelated' | undefined, ...test })))(
    'restores a busy $engine tool choice only when explicit ($reason, $busy, $axis, callback=$productionCallback, cold-axis=$coldAxis, override=$activeOverride, ui=$uiAxis, target-fast=$targetFastAllowed, rejection=$rejection)', async ({ reason, busy, axis, productionCallback, coldAxis, activeOverride, uiAxis, engine, targetFastAllowed, rejection }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-pending-restart-'));
    const file = path.join(directory, 'sessions.db');
    let sqlite = new Database(file);
    onTestFinished(() => { sqlite.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    sqlite.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, pending_model_choice TEXT, scheduled_model_baseline TEXT); INSERT INTO sessions (id, status) VALUES ('pi-pool-window', 'active')");
    const store = createSessionModelChoiceStore(() => ({ drizzle: drizzle(sqlite, { schema: databaseSchema }) }));
    const choices = { ...store, scopeKey: () => 'fixture-owner', land: store.commit };
    if (reason === 'model-group' || productionCallback || coldAxis) {
      const owner = vi.spyOn(ownerContext, 'activeDataOwnerId').mockReturnValue('fixture-owner');
      const ownerPath = vi.spyOn(ownerContext, 'ownerScopedPath').mockImplementation((...parts) => path.join(directory, ...parts));
      onTestFinished(() => { owner.mockRestore(); ownerPath.mockRestore(); });
    }
    const options = { busy: busy === 'tracker', choices };
    const f = await selectPoolModel('hot', 'local', options);
    const nativeBusy = vi.spyOn(f.live, 'isTurnRunning').mockReturnValue(busy !== 'tracker');
    if (busy === 'late-native') nativeBusy.mockReturnValueOnce(false);
    const { id } = f.row;
    if (productionCallback) {
      const source = fs.readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
      const start = source.indexOf('    onPendingSwitchChanged:', source.indexOf('const agentSwitchDeps:'));
      const end = source.indexOf('    onUserRouteSelectionLanded:', start);
      const compiled = transpileModule(`return ({${source.slice(start, end)}}).onPendingSwitchChanged;`, {
        compilerOptions: { target: ScriptTarget.ES2022 },
      }).outputText;
      f.agentSwitchDeps.onPendingSwitchChanged = new Function('recordUserSessionRuntimeMutation',
        'broadcastSessionPatched', 'peekModelGroupSessionBinding', 'broadcastSessionRuntimeProjection', compiled)(
        recordUserSessionRuntimeMutation, vi.fn(), peekModelGroupSessionBinding, vi.fn(async () => {}));
    }
    const model = 'gpt-5.4';
    Object.assign(f.row, { agentKind: engine, model, contextTokens: 100 });
    Object.assign(f.live, { agentKind: engine, model });
    const provider = f.catalog.providers.find(item => item.id === 'openai')!;
    Object.assign(provider, { connected: true });
    provider.models[engine] = [{ id: model, name: model, contextWindow: 250_000, efforts: ['low', 'high'], defaultEffort: 'high', supportsFastMode: true }];
    f.catalog.providers.push({ ...provider, id: 'codex-target' });
    const pickedKey = [engine, 'codex-target', model].join('\0');
    const baseline = { agentKind: engine, model, providerId: 'openai', effort: 'high' as const, fastMode: false };
    const expectedFast = axis === 'fast' && targetFastAllowed !== false;
    const effectiveOverride = { ...baseline, providerId: 'active-override' };
    const previousGeneration = activeOverride ? acceptSessionRuntimeMutation({
      sessionId: id, source: 'agent', profile: effectiveOverride, deferred: false,
    }) : 0;
    const applySessionRuntimeSelection: Parameters<typeof createSessionControlRuntimeWriter>[0]['applySessionRuntimeSelection'] =
      (task, next, providerId, selection, internalOptions) =>
        f.select(task, next, providerId, undefined, selection, internalOptions);
    const selectSameAgentModel = createSelectSameAgentModel({ applySessionRuntimeSelection });
    const writer = createSessionControlRuntimeWriter({
      agentSwitchPending: f.pendingSwitches, agentSwitchDeps: {
        ...f.agentSwitchDeps, getSessionRow: async () => f.row, getLiveSession: f.getSession,
        pendingSwitches: f.pendingSwitches, selectSameAgentModel, log: f.log,
      },
      assertModelRouteUsable: vi.fn(async () => undefined),
      getDesktopProviderService: () => ({ listProviders: async () => f.catalog.providers }),
      readUsableAgentDeviceProviders: vi.fn(async () => []),
      shouldApplyExclusiveProviderRerouteLive: () => false,
      keepSessionTaskChoice: vi.fn(async () => {}),
      readSessionRuntimeProfiles: async () => ({
        effective: getSessionRuntimeControlSnapshot(id).effectiveOverride ?? baseline,
        control: getSessionRuntimeControlSnapshot(id),
      }),
      applySessionRuntimeSelection,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
    } as unknown as Parameters<typeof createSessionControlRuntimeWriter>[0]);
    if (reason === 'fallback') {
      await expect(f.select(id, model, 'codex-target', undefined, { effort: 'high', fastMode: false }, {
        source: 'fallback', deferWhileRunning: true, routeExplicit: true,
        routeChangeAttribution: { by: 'agent', reason: 'fallback' },
      })).resolves.toMatchObject({ deferred: true, generation: 1 });
    } else {
      const result = await writer({ targetSessionId: id, expectedGeneration: previousGeneration,
        patch: { model, providerId: 'codex-target', effort: 'high', fastMode: false },
        ...(reason === 'model-group' ? { preserveModelGroupBinding: true, modelGroupPickedKey: pickedKey } : {}),
      });
      expect(result).toMatchObject({ ok: true, status: 'deferred', generation: previousGeneration + (productionCallback ? 2 : 1),
        pendingMutation: { profile: { providerId: 'codex-target' } } });
      if (productionCallback && result.ok) {
        expect(result.generation).toBe(getSessionRuntimeControlSnapshot(id).generation);
        expect(getSessionRuntimeControlSnapshot(id).pending).toMatchObject({ profile: { providerId: 'codex-target' } });
        if (activeOverride) {
          expect(projectSessionRuntimeControl(id, baseline).runtimeEffective).toEqual(effectiveOverride);
          expect(result.effectiveProfile).toEqual(effectiveOverride);
        }
        expect(result).toMatchObject({ effectiveBoundary: 'next_send' });
        if (!rejection) {
          const followup = await writer({ targetSessionId: id, expectedGeneration: result.generation,
            patch: { effort: 'high' } });
          expect(followup).toMatchObject({ ok: true, status: 'deferred', pendingMutation: { profile: { providerId: 'codex-target' } } });
          if (followup.ok) expect(followup.generation).toBe(getSessionRuntimeControlSnapshot(id).generation);
          if (activeOverride) expect(projectSessionRuntimeControl(id, baseline).runtimeEffective).toEqual(effectiveOverride);
        }
      }
    }
    expect(f.row.providerId).toBe('openai');
    if (reason === 'model-group') {
      expect(bindModelGroupSession(id, { type: 'route', id: 'fixture-route' }, pickedKey, Date.now(), {
        manualChoiceRevision: pendingModelGroupChoiceRevision(f.pendingSwitches.get(id), pickedKey),
        taskEffort: true, taskEffortLevel: 'high',
      })).toBe(true);
    }
    if (axis) {
      if (coldAxis) {
        sqlite.close();
        sqlite = new Database(file);
        clearSessionRuntimeControlState(id);
        f.pendingSwitches.forget(id);
        expect(f.pendingSwitches.get(id)).toBeUndefined();
      }
      const axisPorts = {
        maker: { getSession: () => undefined },
        agentSwitchPending: f.pendingSwitches,
        stagePendingUserRuntimeAxis: createStagePendingUserRuntimeAxis({
          agentSwitchDeps: { getSessionRow: async () => f.row, selectSameAgentModel } as unknown as MakerSessionAgentSwitchHandlerDeps,
          agentSwitchPending: f.pendingSwitches,
          readUsableAgentDeviceProviders: vi.fn(async () => []),
          getDesktopProviderService: () => ({ listProviders: async () => f.catalog.providers }) as never,
          persistSessionFields: vi.fn(async () => {}), wakeSessionInputAfterCredentialSwitch: vi.fn(),
        }),
        assertReviewSettingsUnlocked: vi.fn(), broadcastSessionRuntimeProjection: vi.fn(async () => {}),
        captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
        updateScheduledPreference: vi.fn(), updateSavedScheduledAxis: vi.fn(async () => false),
        resolvePendingRuntimeAxisPatch: async (_id: string, patch: object) => patch,
        readSessionRuntimeProfiles: async () => ({ baseline, effective: {
          agentKind: engine, model, providerId: 'openai', effort: 'high', fastMode: false,
        } }),
        markRemoteSettingPersistedInsideHandler: vi.fn(),
        persistSessionFields: async (_id: string, patch: object) => { Object.assign(f.row, patch); },
        getPendingCredentialSwitchHolder: () => null,
        rememberTaskEffort: vi.fn(async (sessionId: string, effort: string) => {
          if (reason === 'model-group') markModelGroupSessionTaskEffort(sessionId, effort);
        }),
        createSubscriptionFastPolicy: (_sid: string, getProviderId: () => string | null | undefined) => ({
          isAllowed: () => targetFastAllowed === undefined ||
            (getProviderId() === 'codex-target' ? targetFastAllowed : !targetFastAllowed),
        }),
        log: f.log,
      };
      if (uiAxis) {
        await f.pendingSwitches.restore?.(id);
        const loadCallback = callbacksFromSessionModule('../../components/new-chat/ChatInput.tsx');
        let switchHandler!: (...args: unknown[]) => Promise<unknown>;
        registerMakerSessionAgentSwitchHandler({ handle: (channel: string, handler: unknown) => {
          if (channel === MAKER_INVOKE.SWITCH_SESSION_AGENT) switchHandler = handler as typeof switchHandler;
        } } as Parameters<typeof registerMakerSessionAgentSwitchHandler>[0], {
          ...f.agentSwitchDeps, getSessionRow: async () => f.row, getLiveSession: f.getSession,
          pendingSwitches: f.pendingSwitches, selectSameAgentModel, log: f.log,
        } as unknown as MakerSessionAgentSwitchHandlerDeps, vi.fn());
        const switchAgent = vi.fn(async (target: string, nextModel: string, providerId: string | null,
          overrides: { effort?: string; fastMode?: boolean; thinking?: boolean }) => {
          await switchHandler(undefined, id, target, nextModel, providerId, overrides.effort, overrides.fastMode, undefined, overrides.thinking);
          return true;
        });
        const setEffort = createSetSessionEffort(axisPorts as never);
        const setFast = createSetSessionFastMode(axisPorts as never);
        const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
        Object.defineProperty(globalThis, 'window', { configurable: true,
          value: { electronAPI: { maker: { setEffort: (sid: string, effort: string) => setEffort(sid, effort, true) } } } });
        onTestFinished(() => {
          if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
          else Reflect.deleteProperty(globalThis, 'window');
        });
        const bindings = {
          sessionId: id, settingsLocked: false, runtimeAgentKind: engine, agentDeviceId: null,
          activeModel: model, activeEffort: 'high', effectiveSourceId: 'codex-target', selectedProviderId: 'codex-target',
          modelGroups: { managedMeta: { pendingSwitch: true, isSourceRoute: true } }, fastMode: false,
          makerChatStore: { getAgentSwitchIntent: () => {
            const projected = projectPendingAgentSwitchIntent(f.pendingSwitches.get(id));
            return projected ? { ...projected, target: projected.targetAgentKind } : null;
          } },
          builtinAgentSwitchIntent: (intent: unknown) => intent, performAgentSwitch: switchAgent, performAgentSwitchRef: { current: switchAgent },
          deviceLinkDeviceId: undefined, getSessionDeviceId: () => undefined,
          enqueueEffortChange, effortChangeCoordinatorRef: { current: createEffortChangeCoordinator() },
          modelMemory: null, currentModelAgentKind: engine, getDataOwnerGeneration: () => 0, isDataOwnerGenerationCurrent: () => true,
          syncSessionDraftModelPrefs: vi.fn(), setRememberedEffort: vi.fn(), onEffortDidChange: vi.fn(), rememberProviderChoice: vi.fn(),
          onFastModeChange: (enabled: boolean) => setFast(id, enabled), log: f.log, t: (key: string) => key, toast: { error: vi.fn() },
        };
        const persistFastModeChange = loadCallback('persistFastModeChange', bindings);
        const edit = loadCallback(axis === 'effort' ? 'handleEffortChange' : 'handleFastModeChange', { ...bindings, persistFastModeChange }) as
          (value: string | boolean) => Promise<boolean>;
        expect(await edit(axis === 'effort' ? 'low' : true)).toBe(true);
      } else if (axis === 'effort') await createSetSessionEffort(axisPorts as never)(id, 'low', true);
      else await createSetSessionFastMode(axisPorts as never)(id, true);
      if (!coldAxis) expect(f.pendingSwitches.get(id)).toMatchObject(axis === 'effort' ? { effort: 'low' } : { fastMode: expectedFast });
      if (axis === 'effort') expect(axisPorts.rememberTaskEffort).toHaveBeenCalledExactlyOnceWith(id, 'low');
      if (axis === 'effort' && reason === 'model-group') expect(peekModelGroupSessionBinding(id)?.taskEffortLevel).toBe('low');
      if (activeOverride) expect(projectSessionRuntimeControl(id, baseline).runtimeEffective).toEqual(effectiveOverride);
    }
    if (rejection) {
      options.busy = false;
      nativeBusy.mockReturnValue(false);
      const replacement = { ...baseline, providerId: 'newer-choice' };
      const replacePending = () => acceptSessionRuntimeMutation({ sessionId: id,
        source: 'agent', profile: replacement, deferred: true });
      if (rejection === 'unrelated') replacePending();
      const initialPending = getPendingSessionRuntimeMutation(id);
      expect(initialPending?.profile.providerId).toBe(rejection === 'unrelated' ? 'newer-choice' : 'codex-target');
      const clear = f.pendingSwitches.clearIfRevision!.bind(f.pendingSwitches);
      f.pendingSwitches.clearIfRevision = async (...args) => {
        const result = await clear(...args);
        if (rejection === 'owner-change') {
          clearSessionRuntimeControlState(id);
          for (let generation = 1; generation < initialPending!.generation; generation++) replacePending();
        }
        if (rejection === 'new-generation' || rejection === 'owner-change') replacePending();
        return result;
      };
      const code = rejection === 'transient' ? 'HARNESS_SWITCH_NOT_READY'
        : rejection === 'unavailable' ? 'MODEL_SELECTION_UNAVAILABLE'
        : rejection === 'window-unknown' ? 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' : 'MODEL_CONTEXT_USAGE_UNKNOWN';
      await expect(applyPendingAgentSwitchIfIdle({ ...f.agentSwitchDeps,
        pendingSwitches: f.pendingSwitches, getLiveSession: f.getSession, log: f.log,
        selectSameAgentModel: vi.fn(async () => { throw createIpcError(code, 'fixture selection refused'); }),
      } as unknown as MakerSessionAgentSwitchHandlerDeps, id)).rejects.toMatchObject({ code });
      const profiles = await createReadSessionRuntimeProfiles({
        maker: { getSessionMeta: async () => f.row, getSession: f.getSession },
        agentSwitchPending: f.pendingSwitches, log: f.log,
      } as unknown as Parameters<typeof createReadSessionRuntimeProfiles>[0])(id);
      if (rejection === 'transient') {
        expect(f.pendingSwitches.get(id)).toBeDefined();
        expect((await f.choices.read(id))?.choice.kind).toBe('manual');
        expect(getPendingSessionRuntimeMutation(id)).toBe(initialPending);
      } else {
        expect(f.pendingSwitches.get(id)).toBeUndefined();
        expect(await f.choices.read(id)).toBeNull();
        if (rejection === 'deterministic' || rejection === 'unavailable' || rejection === 'window-unknown') {
          const selection = vi.fn(applySessionRuntimeSelection);
          const work: Promise<void>[] = [];
          createPendingSessionRuntimeControlSettlement({ applySessionRuntimeSelection: selection,
            runtimeSelectionRequiresModelWindowConfirmation: () => false,
            onSettlementWork: (_id, task) => { work.push(task); },
            broadcastSessionRuntimeProjection: vi.fn(), onTurnErrorEvent: vi.fn(),
            getSessionDbAgentKind: () => engine, broadcastToAllWindows: vi.fn(), log: f.log,
          })(id, 'after-rejected-selection');
          await Promise.all(work);
          expect(selection).not.toHaveBeenCalled();
          expect(profiles?.pendingMutation).toBeNull();
          expect(profiles?.effective).toMatchObject(effectiveOverride);
        } else {
          expect(profiles?.pendingMutation?.profile).toEqual(replacement);
        }
      }
      expect(f.row.providerId).toBe('openai');
      return;
    }
    const saved = await f.choices.read(id);
    sqlite.close();
    sqlite = new Database(file);
    clearSessionRuntimeControlState(id);
    f.pendingSwitches.forget(id);
    await f.pendingSwitches.restore?.(id);
    if (reason === 'fallback' || engine === 'pi') {
      expect(saved).toBeNull();
      expect(f.pendingSwitches.get(id)).toBeUndefined();
    } else {
      expect(f.pendingSwitches.get(id)).toMatchObject({ model, providerId: 'codex-target', runtimeSource: 'agent' });
      if (reason === 'model-group') expect(f.pendingSwitches.get(id)?.modelGroupPickedKey).toBe(pickedKey);
      options.busy = false;
      nativeBusy.mockReturnValue(false);
      await applyPendingAgentSwitchIfIdle({ pendingSwitches: f.pendingSwitches, getLiveSession: f.getSession,
        selectSameAgentModel, log: f.log } as unknown as MakerSessionAgentSwitchHandlerDeps, id);
      expect(f.pendingSwitches.get(id)).toBeUndefined();
      expect(f.row).toMatchObject({ model, providerId: 'codex-target', sdkSessionId: 'native-history' });
      if (axis) expect(f.row).toMatchObject({ effort: axis === 'effort' ? 'low' : 'high', fastMode: expectedFast });
      expect(saved).toMatchObject({ choice: { kind: 'manual', intent: {
        targetAgentKind: engine, targetAgentDeviceId: null, model, providerId: 'codex-target', runtimeSource: 'agent',
        effort: axis === 'effort' ? 'low' : 'high', fastMode: expectedFast,
      } } });
      expect((await f.choices.read(id))?.choice.kind).toBe('applied');
      if (reason === 'model-group') expect((await f.choices.read(id))?.choice).toMatchObject({
        binding: { selection: { type: 'route', id: 'fixture-route' }, pickedKey,
          options: { taskEffort: true, taskEffortLevel: axis === 'effort' ? 'low' : 'high' } },
      });
      if (axis === 'effort' && reason === 'model-group') {
        expect(recoveryContext(peekModelGroupSessionBinding(id), { effort: 'high' })).toMatchObject({ effort: 'low', taskEffort: true });
      }
    }
  });

  it.each((['effort', 'fast'] as const).flatMap(axis =>
    (['owner-change', 'read-failure'] as const).map(failure => ({ axis, failure }))))(
    'does not edit axes when pending-choice restore fails ($axis, $failure)', async ({ axis, failure }) => {
      const f = await selectPoolModel('hot', 'local');
      const restore = vi.fn(async (_sessionId: string) => {
        if (failure === 'owner-change') clearOwnerScopedSessionRuntimeSelection();
        else throw new Error('fixture choice read failed');
      });
      const persistSessionFields = vi.fn();
      const stagePendingUserRuntimeAxis = vi.fn();
      const rememberTaskEffort = vi.fn();
      const ports = {
        agentSwitchPending: { ...f.pendingSwitches, restore }, persistSessionFields, stagePendingUserRuntimeAxis, rememberTaskEffort,
        assertReviewSettingsUnlocked: vi.fn(), broadcastSessionRuntimeProjection: vi.fn(async () => {}),
        captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, f.row.id, { admitted: false }),
      };
      const result = axis === 'effort'
        ? createSetSessionEffort(ports as never)(f.row.id, 'low', true)
        : createSetSessionFastMode(ports as never)(f.row.id, true);
      await expect(result).rejects.toThrow(failure === 'owner-change' ? '[PRECONDITION_FAILED]' : 'fixture choice read failed');
      expect(restore).toHaveBeenCalledExactlyOnceWith(f.row.id);
      expect(persistSessionFields).not.toHaveBeenCalled();
      expect(stagePendingUserRuntimeAxis).not.toHaveBeenCalled();
      expect(rememberTaskEffort).not.toHaveBeenCalled();
    });

  it.each(['explicit', 'fallback'] as const)('remembers a same-provider Claude model only for an applied tool choice (%s)', async reason => {
    const f = await selectPoolModel('hot', 'local');
    const { id } = f.row;
    const providerId = 'anthropic';
    const before = 'claude-sonnet-4-6';
    const after = 'claude-opus-4-6';
    const provider: ProviderView = Object.assign(f.catalog.providers.find(item => item.id === providerId)!, { connected: true });
    provider.models['claude-code'] = [before, after].map(model => ({
      id: model, name: model, contextWindow: 250_000, contextWindowVerified: true,
      efforts: ['high'], defaultEffort: 'high',
    }));
    Object.assign(f.row, { agentKind: 'cc', providerId, model: before, effort: 'high' });
    Object.assign(f.live, { agentKind: 'claude-code', model: before });
    setSessionProvider(id, providerId);
    const result = await f.select(id, after, providerId, undefined, { effort: 'high', fastMode: false }, {
      source: 'agent', routeExplicit: true, routeChangeAttribution: { by: 'agent', reason },
    });
    expect(result).toMatchObject({ deferred: false, superseded: false });
    expect(f.live.model).toBe(after);
    clearSessionRuntimeControlState(id);
    clearSessionProvider(id);
    expect(f.row).toMatchObject({ providerId, model: reason === 'explicit' ? after : before });
  });

  it.each([
    { mode: 'hot' as const, reason: 'explicit' as const },
    { mode: 'rebuild' as const, reason: 'explicit' as const },
    { mode: 'rebuild' as const, reason: 'fallback' as const },
  ])('remembers a same-provider Codex model only for an applied explicit tool choice ($mode / $reason)', async ({ mode, reason }) => {
    const f = await selectPoolModel('hot', 'local');
    const { id } = f.row;
    const providerId = 'openai';
    const before = 'antdigital/deepseek-v4.1-flash-1214';
    const after = 'auto/deepseek-v4.1-flash-1214';
    const provider: ProviderView = Object.assign(f.catalog.providers.find(item => item.id === providerId)!, { connected: true });
    provider.models.codex = [before, after].map(model => ({
      id: model, name: model, contextWindow: 250_000, contextWindowVerified: true,
      efforts: ['high'], defaultEffort: 'high',
    }));
    Object.assign(f.row, { agentKind: 'codex', providerId, model: before, effort: 'high' });
    Object.assign(f.live, {
      agentKind: 'codex',
      model: before,
      requiresModelSwitchRebuild: vi.fn(async () => mode === 'rebuild'),
    });
    setSessionProvider(id, providerId);
    const result = await f.select(id, after, providerId, undefined, { effort: 'high', fastMode: false }, {
      source: 'agent', routeExplicit: true, routeChangeAttribution: { by: 'agent', reason },
    });
    expect(result).toMatchObject({ deferred: false, superseded: false });
    if (mode === 'rebuild') {
      expect(f.closeSession).toHaveBeenCalledTimes(1);
    } else {
      expect(f.live.model).toBe(after);
    }
    clearSessionRuntimeControlState(id);
    clearSessionProvider(id);
    expect(f.row).toMatchObject({ providerId, model: reason === 'explicit' ? after : before });
  });

  it.each([false, true])('persists only an explicit choice (configStaged: %s)', async configStaged => {
    const fixture = await selectPoolModel('hot');
    await expect(fixture.stage(configStaged)).resolves.toMatchObject({ deferred: true });
    const saved = await fixture.choices.read(fixture.row.id);
    if (configStaged) {
      expect(saved).toBeNull();
    } else {
      expect(saved).toMatchObject({ choice: { kind: 'manual', intent: {
        sameAgentSelection: true, targetAgentKind: 'pi', targetAgentDeviceId: null, providerId: 'openai', model: target,
        credentialSelectionAxes: { effort: false, fastMode: false },
      } } });
    }
    expect(fixture.live.setModel).not.toHaveBeenCalled();
  });

  it.each(['explicit', 'fallback'] as const)('saves a model staged by a tool only when it was requested (%s)', async reason => {
    const fixture = await selectPoolModel('hot');
    const { id } = fixture.row;
    await expect(fixture.select(id, target, 'openai', undefined, undefined, {
      source: 'user', runtimeSource: 'agent', routeChangeAttribution: { by: 'agent', reason },
    })).resolves.toMatchObject({ deferred: true });
    const saved = await fixture.choices.read(id);
    if (reason === 'fallback') {
      expect(saved).toBeNull();
    } else {
      expect(saved).toMatchObject({ choice: { kind: 'manual', intent: {
        sameAgentSelection: true, runtimeSource: 'agent', targetAgentDeviceId: null, providerId: 'openai', model: target,
      } } });
    }
  });

  describe('on an archived task', () => {
    const explicit = { by: 'agent', reason: 'explicit' } as const;
    const toolPick = { source: 'agent', deferWhileRunning: true, routeExplicit: true, routeChangeAttribution: explicit } as const;

    it.each(['pi', 'codex', 'claude-code'] as const)('keeps a %s model requested by a tool for the next message', async engine => {
      const fixture = await selectPoolModel('hot', 'local', { cold: true });
      const { id } = fixture.row;
      const provider = fixture.catalog.providers.find(item => item.id === 'openai')!;
      Object.assign(provider, { connected: true });
      provider.models[engine] = ['before', 'after'].map(model => ({
        id: model, name: model, contextWindow: 250_000, efforts: model === 'after' ? ['low', 'high'] : ['max'], defaultEffort: null,
      }));
      fixture.catalog.providers.push({ ...provider, id: 'other-source' });
      Object.assign(fixture.row, { status: 'archived', agentKind: engine === 'claude-code' ? 'cc' : engine, model: 'before', effort: 'max' });
      await expect(fixture.select(id, 'after', 'other-source', undefined, { effort: 'max', fastMode: false }, toolPick))
        .resolves.toMatchObject({ deferred: true, superseded: false, pendingUntilSend: true });
      expect(fixture.row).toMatchObject({ status: 'archived', model: 'before', providerId: 'openai' });
      expect(getPendingSessionRuntimeMutation(id)).toBeNull();
      const staged = fixture.pendingSwitches.get(id);
      expect(staged).toMatchObject({
        runtimeSource: 'agent', sameAgentSelection: true, targetAgentKind: engine, model: 'after', providerId: 'other-source',
      });
      expect(staged?.effort).not.toBe('max');
      expect((await fixture.choices.read(id))?.choice).toMatchObject({ kind: 'manual', intent: { model: 'after', providerId: 'other-source' } });
      expect(fixture.rehydrate).not.toHaveBeenCalled();

      await expect(fixture.select(id, 'before', 'openai', undefined, { effort: 'max', fastMode: false }, toolPick))
        .resolves.toMatchObject({ superseded: true });
      expect(fixture.pendingSwitches.get(id)).toBe(staged);
    });

    it.each([
      { source: 'fallback', deferWhileRunning: true, routeChangeAttribution: { by: 'agent', reason: 'fallback' } },
      { source: 'agent', deferWhileRunning: true, routeChangeAttribution: { by: 'scheduler', reason: 'scheduled' } },
      { source: 'agent', routeChangeAttribution: explicit },
      { source: 'agent' },
    ] as InternalRuntimeSelectionOptions[])('still refuses a change nobody asked for: %j', async options => {
      const fixture = await selectPoolModel('hot', 'local', { cold: true });
      fixture.row.status = 'archived';
      await expect(fixture.select(fixture.row.id, target, 'openai', undefined, undefined, options))
        .resolves.toEqual({ deferred: false, superseded: true });
      expect(fixture.pendingSwitches.get(fixture.row.id)).toBeUndefined();
      expect(fixture.row.model).toBe(current);
    });

    async function sshTask(status: 'archived' | 'active', engine: 'pi' | 'claude-code' = 'pi') {
      const fixture = await selectPoolModel('hot', 'local', { cold: true });
      const { id } = fixture.row;
      const models = [...['before', 'first', 'second'].map(model => ({
        id: model, name: model, contextWindow: 250_000, efforts: ['low', 'high'], defaultEffort: 'low', supportsFastMode: true,
      })), { id: 'plain', name: 'plain', contextWindow: 250_000, efforts: ['low'], defaultEffort: 'low' }];
      const sources = ['ssh-source', 'other-source'].map(source => ({
        ...fixture.catalog.providers.find(item => item.id === 'openai')!,
        id: source, connected: true, auth: { method: 'apiKey' }, models: { [engine]: models },
      })) as unknown as Catalog['providers'];
      fixture.catalog.providers.push(...sources);
      setActiveCatalog({ ...getActiveCatalog(), providers: [...getActiveCatalog().providers, ...sources] });
      setSessionProvider(id, 'ssh-source');
      Object.assign(fixture.row, {
        status: 'archived', remoteHostId: 'ssh-host', agentKind: engine === 'claude-code' ? 'cc' : engine,
        model: 'before', providerId: 'ssh-source', effort: 'low', sdkSessionId: null,
      });
      const applySessionRuntimeSelection: Parameters<typeof createSessionControlRuntimeWriter>[0]['applySessionRuntimeSelection'] =
        (task, model, providerId, selection, options) => fixture.select(task, model, providerId, undefined, selection, options);
      const selectSameAgentModel = createSelectSameAgentModel({ applySessionRuntimeSelection });
      const deps = {
        ...fixture.agentSwitchDeps, getSessionRow: async () => fixture.row, getLiveSession: fixture.getSession,
        pendingSwitches: fixture.pendingSwitches, selectSameAgentModel, log: fixture.log,
      } as unknown as MakerSessionAgentSwitchHandlerDeps;
      const write = createSessionControlRuntimeWriter({
        agentSwitchPending: fixture.pendingSwitches, agentSwitchDeps: deps,
        assertModelRouteUsable: vi.fn(async () => undefined),
        getDesktopProviderService: () => ({ listProviders: async () => fixture.catalog.providers }),
        readUsableAgentDeviceProviders: vi.fn(async () => []),
        shouldApplyExclusiveProviderRerouteLive: () => false,
        keepSessionTaskChoice: vi.fn(async () => {}),
        readSessionRuntimeProfiles: createReadSessionRuntimeProfiles({
          maker: { getSessionMeta: async () => ({ ...fixture.row, agentKind: engine }), getSession: fixture.getSession },
          agentSwitchPending: fixture.pendingSwitches, log: fixture.log,
        } as unknown as Parameters<typeof createReadSessionRuntimeProfiles>[0]),
        applySessionRuntimeSelection, runtimeSelectionRequiresModelWindowConfirmation,
      } as unknown as Parameters<typeof createSessionControlRuntimeWriter>[0]);
      const pick = (patch: Parameters<typeof write>[0]['patch'], generation = getSessionRuntimeControlSnapshot(id).generation) =>
        write({ targetSessionId: id, expectedGeneration: generation, patch });
      const userPick = (model: string) => fixture.select(id, model, 'ssh-source', undefined, { effort: 'low', fastMode: false }, { source: 'user' });
      return { ...fixture, id, deps, pick, userPick, restoreTask: () => { fixture.row.status = status; } };
    }

    it.each(['pi', 'claude-code'] as const)('lets a tool revise the waiting model of an SSH %s task before its next message', async engine => {
      const task = await sshTask('active', engine);
      await expect(task.pick({ model: 'first' })).resolves.toMatchObject({
        ok: true, status: 'deferred', effectiveBoundary: 'next_send', pendingMutation: { source: 'agent', profile: { model: 'first' } },
      });
      await expect(task.pick({ model: 'second', providerId: 'other-source' })).resolves.toMatchObject({
        ok: true, status: 'deferred', effectiveBoundary: 'next_send', effectiveProfile: { model: 'before' },
        pendingMutation: { source: 'agent', profile: { model: 'second', providerId: 'other-source' } },
      });
      await expect(task.pick({ effort: 'high' })).resolves.toMatchObject({
        ok: true, status: 'deferred', pendingMutation: { profile: { model: 'second', providerId: 'other-source', effort: 'high' } },
      });
      expect(task.row).toMatchObject({ status: 'archived', model: 'before', providerId: 'ssh-source' });

      task.restoreTask();
      await applyPendingAgentSwitchIfIdle(task.deps, task.id);
      expect(task.row).toMatchObject({ status: 'active', model: 'second', providerId: 'other-source', effort: 'high' });
      expect(task.pendingSwitches.get(task.id)).toBeUndefined();
    });

    it('keeps a waiting SSH pick made by the user as the user\'s when a tool revises it', async () => {
      const task = await sshTask('archived');
      await task.userPick('first');
      await expect(task.pick({ model: 'second' })).resolves.toMatchObject({
        ok: true, status: 'deferred', pendingMutation: { source: 'user', profile: { model: 'second', providerId: 'ssh-source' } },
      });
      expect(task.pendingSwitches.get(task.id)).toMatchObject({ model: 'second', sameAgentSelection: true });
      expect(task.pendingSwitches.get(task.id)?.runtimeSource).toBeUndefined();
    });

    it('applies a revision at once when the SSH task was restored before its next message', async () => {
      const task = await sshTask('active');
      await task.pick({ model: 'first' });
      task.restoreTask();
      await expect(task.pick({ model: 'second' })).resolves.toMatchObject({
        ok: true, status: 'applied', effectiveProfile: { model: 'second' }, pendingMutation: null,
      });
      expect(task.row).toMatchObject({ status: 'active', model: 'second' });
      expect(task.pendingSwitches.get(task.id)).toBeUndefined();
    });

    it('reports the settings a restored SSH task really uses when the new model lacks the waiting effort and Fast', async () => {
      const task = await sshTask('active');
      await expect(task.pick({ model: 'first', effort: 'high', fastMode: true })).resolves.toMatchObject({
        ok: true, status: 'deferred', pendingMutation: { profile: { model: 'first', effort: 'high', fastMode: true } },
      });
      task.restoreTask();
      await expect(task.pick({ model: 'plain' })).resolves.toMatchObject({
        ok: true, status: 'applied', effectiveProfile: { model: 'plain', providerId: 'ssh-source', effort: 'low', fastMode: false },
      });
      expect(task.row).toMatchObject({ model: 'plain', providerId: 'ssh-source', effort: 'low', fastMode: false });
    });

    it('keeps the waiting SSH pick when a revision is stale, unavailable or changes the harness', async () => {
      const task = await sshTask('archived');
      await task.pick({ model: 'first' });
      const staged = task.pendingSwitches.get(task.id);
      const generation = getSessionRuntimeControlSnapshot(task.id).generation;
      await expect(task.pick({ model: 'second' }, generation + 1)).resolves.toMatchObject({ ok: false, errorCode: 'CONFLICT' });
      await expect(task.pick({ model: 'missing' })).resolves.toMatchObject({ ok: false, errorCode: 'ROUTE_UNAVAILABLE' });
      await expect(task.pick({ harness: 'claude-code', model: 'second' })).resolves.toMatchObject({ ok: false, errorCode: 'ROUTE_UNAVAILABLE' });
      expect(task.pendingSwitches.get(task.id)).toBe(staged);
      expect(task.row.model).toBe('before');
    });

    it('still refuses a tool pick on a deleted task', async () => {
      const fixture = await selectPoolModel('hot', 'local', { cold: true });
      fixture.row.status = 'deleted';
      await expect(fixture.select(fixture.row.id, target, 'openai', undefined, undefined, toolPick))
        .resolves.toEqual({ deferred: false, superseded: true });
      expect(fixture.pendingSwitches.get(fixture.row.id)).toBeUndefined();
    });
  });

  it.each(['provider-removed', 'provider-suspended', 'account-disconnected', 'model-removed', 'model-disabled'] as const)(
    'refuses a saved choice without borrowing the model from another source (%s)', async reason => {
      const fixture = await selectPoolModel('hot');
      const provider = fixture.catalog.providers.find(item => item.id === 'openai')!;
      fixture.catalog.providers.push({ ...provider, id: 'other-account', models: structuredClone(provider.models) });
      const model = provider.models.pi!.find(item => item.id === target)!;
      switch (reason) {
        case 'provider-removed': fixture.catalog.providers.splice(fixture.catalog.providers.indexOf(provider), 1); break;
        case 'provider-suspended': Object.assign(provider, { suspended: true }); break;
        case 'account-disconnected': Object.assign(provider, { connected: false }); break;
        case 'model-removed': provider.models.pi = provider.models.pi!.filter(item => item !== model); break;
        case 'model-disabled': model.disabled = true; break;
      }
      await expect(fixture.applyStored()).rejects.toMatchObject({ code: 'MODEL_SELECTION_UNAVAILABLE' });
      expect(fixture.live.setModel).not.toHaveBeenCalled();
      expect(fixture.row.model).toBe(current);
    },
  );
});

describe('pending selection with unknown usage at send', () => {
  const automatic = { targetAgentKind: 'pi' as const, providerId: 'openai', model: target,
    sameAgentSelection: true, fastMode: false, configStaged: true };

  async function usageFixture(origin: 'automatic' | 'user' | 'agent' | 'tool' = 'automatic') {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', { finalWindow: 240_000 });
    const { id } = f.row;
    Object.assign(f.catalog.providers.find(item => item.id === 'openai')!, { connected: true });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    const { configStaged: _automatic, ...explicit } = automatic;
    if (origin === 'tool') {
      await f.select(id, target, 'openai', undefined, { effort: null, fastMode: false }, {
        source: 'user', runtimeSource: 'agent', routeChangeAttribution: { by: 'agent', reason: 'explicit' },
      });
    } else {
      await f.pendingSwitches.set(id, origin === 'automatic' ? { ...automatic }
        : origin === 'agent' ? { ...explicit, runtimeSource: 'agent' } : explicit);
    }
    const selectSameAgentModel = vi.fn(createSelectSameAgentModel({
      applySessionRuntimeSelection: (task, next, source, selection, options) =>
        f.select(task, next, source, undefined, selection, options),
    }));
    const onPendingSwitchChanged = vi.fn();
    const deps = { pendingSwitches: f.pendingSwitches, getLiveSession: f.getSession, log: f.log,
      selectSameAgentModel, onPendingSwitchChanged } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const phone = <T,>(run: () => T) => runDeviceLinkInvokeContext({
      controllerDeviceId: 'phone', channel: 'maker:input:enqueue', controllerPlatform: 'ios' }, run);
    return { ...f, id, deps, selectSameAgentModel, onPendingSwitchChanged, phone,
      send: () => phone(() => applyPendingAgentSwitchIfIdle(deps, id)) };
  }

  it.each(['phone', 'desktop'] as const)('delivers a retried %s input once on the original model after rejecting a switch', async entry => {
    const mobile = entry === 'phone';
    const f = await usageFixture(mobile ? 'automatic' : 'tool');
    const invoke = mobile ? f.phone : <T,>(run: () => T) => run();
    if (!mobile) {
      expect((await f.choices.read(f.id))?.choice.kind).toBe('manual');
      f.pendingSwitches.forget(f.id);
    }
    const outcomes: { controller: string | undefined; error: unknown }[] = [];
    const delivered = vi.fn();
    const coordinator = new AgentInputCoordinator({
      closeSessionForRebuild: async () => {},
      sendToAgent: async (_id, _message, _opts, sendOpts) => {
        const outcome = { controller: getDeviceLinkInvokeContext()?.controllerDeviceId, error: null as unknown };
        outcomes.push(outcome);
        try {
          await applyPendingAgentSwitchIfIdle(f.deps, f.id);
        } catch (error) {
          outcome.error = error;
          throw error;
        }
        delivered(sendOpts.persistUserMessage?.clientId);
        await sendOpts.persistUserMessage?.onPersisted?.();
        return { kind: 'session-dispatch', source: 'fixture', dispatched: true };
      },
      isTurnRunning: () => false, hasPendingInteraction: () => false, getAgentKind: () => 'pi',
      getSdkSessionId: async () => 'native-history', emitProjection: vi.fn(), touchUserSend: async () => {},
      createUserMessage: vi.fn(), steerToAgent: vi.fn(), abortSession: vi.fn(),
    });
    const { enqueue } = createInputEnqueueHarness(coordinator, mobile ? { mobile, controllerDeviceId: 'phone' } : { remote: false });
    const clientId = `${entry}-input`;
    await invoke(() => enqueue({}, f.id, { clientId, text: 'hello', persistedContent: 'hello', model: current,
      effort: '', permissionMode: 'default', workingDir: '/fixture',
      chatMessage: { clientId, role: 'user', content: 'hello', createdAt: new Date(0).toISOString() },
      createOpts: { agentKind: 'pi', model: current, workingDir: '/fixture' },
    } as Parameters<typeof enqueue>[2]));
    await vi.waitFor(() => expect(coordinator.getProjection(f.id).recovery).toMatchObject({ kind: 'queue-head', clientId }));
    expect(outcomes).toEqual([{ controller: mobile ? 'phone' : undefined, error: expect.objectContaining(mobile
      ? { code: 'PRECONDITION_FAILED',
        message: '[PRECONDITION_FAILED] current context usage is unknown and the target window cannot be verified to retain it' }
      : { code: 'MODEL_CONTEXT_USAGE_UNKNOWN' }) }]);
    expect(Reflect.ownKeys(outcomes[0]!.error as object).sort()).toEqual(['code', 'message', 'stack']);
    expect(f.pendingSwitches.get(f.id)).toBeUndefined();
    expect(await f.choices.read(f.id)).toBeNull();
    expect(f.onPendingSwitchChanged).toHaveBeenLastCalledWith(f.id, null);
    expect(delivered).not.toHaveBeenCalled();

    await invoke(() => coordinator.retryLastError(f.id, clientId));
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledExactlyOnceWith(clientId));
    expect(outcomes).toHaveLength(2);
    expect(f.selectSameAgentModel).toHaveBeenCalledOnce();
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
    expect(f.row).toMatchObject({ model: current, sdkSessionId: 'native-history' });
  });

  it.each(['user', 'agent', 'tool'] as const)('keeps the %s choice when phone usage is unknown', async origin => {
    const f = await usageFixture(origin);
    const staged = f.pendingSwitches.get(f.id);
    await expect(f.send()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(f.pendingSwitches.get(f.id)).toBe(staged);
    expect(staged?.requiresModelReselection).toBeUndefined();
  });

  it.each([
    'app session changed during runtime selection; request dropped',
    'current context usage is unknown and the target window cannot be verified to retain it',
  ])('keeps an automatic choice after an unidentified precondition failure (%s)', async message => {
    const f = await usageFixture();
    const staged = f.pendingSwitches.get(f.id);
    f.selectSameAgentModel.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', message));
    await expect(f.send()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(f.pendingSwitches.get(f.id)).toBe(staged);
  });

  it.each(['phone', 'desktop', 'desktop-tool'] as const)('keeps a user choice still being saved when a %s send fails', async entry => {
    const f = await usageFixture(entry === 'desktop-tool' ? 'tool' : 'automatic');
    const select = f.selectSameAgentModel.getMockImplementation()!;
    const next = { targetAgentKind: 'pi' as const, providerId: 'openai', model: current, sameAgentSelection: true,
      targetAgentDeviceId: null, rememberLocalSelection: true as const };
    let saving: void | Promise<void> = undefined;
    f.selectSameAgentModel.mockImplementationOnce(async (...args) => {
      try {
        return await select(...args);
      } catch (error) {
        saving = f.pendingSwitches.set(f.id, next);
        throw error;
      }
    });
    const send = entry === 'phone' ? f.send() : applyPendingAgentSwitchIfIdle(f.deps, f.id);
    await expect(send).rejects.toMatchObject({
      code: entry === 'phone' ? 'PRECONDITION_FAILED' : 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    await saving;
    await f.pendingSwitches.restore?.(f.id);
    expect(f.pendingSwitches.get(f.id)).toMatchObject({ model: current, rememberLocalSelection: true });
    expect((await f.choices.read(f.id))?.choice.kind).toBe('manual');
    expect(f.onPendingSwitchChanged).not.toHaveBeenCalledWith(f.id, null);
  });

  it('still applies an automatic choice when earlier usage is available', async () => {
    const f = await usageFixture();
    Object.assign(f.row, { contextTokens: 147_988 });
    await f.send();
    expect(f.pendingSwitches.get(f.id)).toBeUndefined();
    expect(f.row.model).toBe(target);
  });
});

describe('Claude model window selection before the first turn', () => {
  it.each([false, true])('sizes the pending handoff using target verification %s', async contextWindowVerified => {
    const providerId = 'xd';
    const previousModel = 'claude-wide-fixture';
    const discoveredModel = 'claude-discovered-fixture';
    const f = await selectPoolModel('hot', 'local', {
      sessionBudget: 1_000_000,
      switchBoundary: { role: 'agent_switch', content: JSON.stringify({
        fromAgentKind: 'acp', toAgentKind: 'cc', resumed: false, consumed: false,
      }) },
    });
    const catalog = structuredClone(BUNDLED_CATALOG);
    const provider = catalog.providers.find(provider => provider.id === providerId)!;
    provider.models['claude-code'] = [
      { id: previousModel, name: 'Wide', contextWindow: 1_000_000, contextWindowVerified: true,
        efforts: [], defaultEffort: null },
      { id: discoveredModel, name: 'Discovered', contextWindow: contextWindowVerified ? 400_000 : 100_000,
        contextWindowMax: 400_000, contextWindowVerified, efforts: [], defaultEffort: null },
    ];
    f.catalog.providers.splice(f.catalog.providers.findIndex(item => item.id === providerId), 1, provider);
    const resolveWindow = f.resolveWindow.getMockImplementation()!;
    f.resolveWindow.mockImplementation((_catalog, ...args) => resolveWindow(catalog, ...args));
    f.prepareModelWindowSwitch.mockResolvedValue('rebuilt');
    setSessionProvider(f.row.id, providerId);
    Object.assign(f.row, { agentKind: 'cc', model: previousModel, providerId, contextWindow: 1_000_000,
      contextTokens: 0, lastTurnEndedAt: 100 });
    Object.assign(f.live, { agentKind: 'claude-code', model: previousModel });

    const result = await f.select(f.row.id, discoveredModel, providerId, undefined, undefined,
      { source: 'user', applyingUserSelectionOnSend: true });
    expect(result).toMatchObject({ deferred: false });
    expect(f.prepareModelWindowSwitch).toHaveBeenCalledExactlyOnceWith(f.row.id, expect.objectContaining({
      contextWindow: 400_000,
      verifiedHandoffWindow: contextWindowVerified ? 400_000 : null,
      rebuildFreshSwitchHandoff: true,
    }));
    expect(f.row.model).toBe(discoveredModel);
  });
});

describe('Pi account-pool model window selection', () => {
  it('rebuilds the pending cross-engine handoff for the smaller window before the first turn', async () => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', {
      finalWindow: 240_000,
      switchBoundary: { role: 'agent_switch', content: JSON.stringify({
        fromAgentKind: 'acp', toAgentKind: 'pi', resumed: false, consumed: false,
      }) },
    });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: 100 });
    await expect(f.apply()).resolves.toMatchObject({ deferred: false });
    expect(f.prepareModelWindowSwitch).toHaveBeenCalledWith(f.row.id, expect.objectContaining({
      contextWindow: 240_000, rebuildFreshSwitchHandoff: true,
    }));
    expect(f.row.model).toBe(target);
  });

  it('rebuilds the pending handoff again after an earlier model-window rebuild', async () => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', {
      finalWindow: 240_000,
      switchBoundary: { role: 'context_rebuild', content: JSON.stringify({
        reason: 'model-window-switch', consumed: false, handoff: 'previous rebuilt handoff', sourceAgentKind: 'pi',
      }) },
    });
    f.prepareModelWindowSwitch.mockResolvedValue('rebuilt');
    Object.assign(f.row, { sdkSessionId: null, contextTokens: 0, lastTurnEndedAt: 100 });
    await expect(f.apply()).resolves.toMatchObject({ deferred: false });
    expect(f.prepareModelWindowSwitch).toHaveBeenCalledWith(f.row.id, expect.objectContaining({
      contextWindow: 240_000, rebuildFreshSwitchHandoff: true,
    }));
    expect(f.row.model).toBe(target);
  });

  it.each([
    { resumed: true, consumed: false },
    { resumed: false, consumed: true },
  ])('keeps protecting native history after a switch with boundary state %j', async boundary => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', {
      finalWindow: 240_000,
      switchBoundary: { role: 'agent_switch', content: JSON.stringify({
        fromAgentKind: 'acp', toAgentKind: 'pi', ...boundary,
      }) },
    });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: 100 });
    await expect(f.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    expect(f.prepareModelWindowSwitch).not.toHaveBeenCalled();
    expect(f.row.model).toBe(current);
  });

  it('checks live Pi usage before sending to a smaller window after a failed first turn', async () => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', { finalWindow: 240_000 });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    const getContextUsage = vi.fn(async () => ({ totalTokens: 1200 }));
    Object.assign(f.live, { getContextUsage });
    await expect(f.apply()).resolves.toMatchObject({ deferred: false });
    expect(getContextUsage).toHaveBeenCalledOnce();
    expect(f.live.setModel).toHaveBeenCalledOnce();
    expect(f.row).toMatchObject({ model: target, sdkSessionId: 'native-history' });
    expect(f.closeSession).not.toHaveBeenCalled();
  });

  it('checks the recovered usage against the final Pi window before accepting the switch', async () => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', { finalWindow: 100_000 });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    Object.assign(f.live, { getContextUsage: async () => ({ totalTokens: 110_000 }) });
    await expect(f.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    expect(f.live.setModel).toHaveBeenCalledOnce();
    expect(f.closeSession).toHaveBeenCalledOnce();
    expect(f.row).toMatchObject({ model: current, sdkSessionId: 'native-history' });
  });

  it.each(['hot', 'rebuild'] as const)('protects Pi history if a %s preview requires a rebuild at apply', async firstAction => {
    limits.target = 240_000;
    const f = await selectPoolModel('rebuild', 'local', { finalWindow: 100_000 });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    f.live.previewModelSwitch.mockResolvedValueOnce({
      action: firstAction, targetContextWindow: 240_000, windowVerified: true, reason: '',
    });
    const getContextUsage = vi.fn(async () => ({ totalTokens: 110_000 }));
    Object.assign(f.live, { getContextUsage });
    await expect(f.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    expect(getContextUsage).toHaveBeenCalledOnce();
    expect(f.closeSession).not.toHaveBeenCalled();
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.row).toMatchObject({ model: current, sdkSessionId: 'native-history' });
  });

  it.each([
    ['PI_RPC_TIMEOUT', 'PI_RPC_TIMEOUT'],
    ['untrusted-rpc-code', 'PI_USAGE_READ_FAILED'],
  ])('logs one controlled diagnostic when the Pi usage probe rejects with %s', async (code, diagnostic) => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local');
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    const failure = Object.assign(new Error('private RPC response'), { code });
    Object.assign(f.live, { getContextUsage: vi.fn().mockRejectedValue(failure) });
    await expect(f.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    expect(f.log.warn.mock.calls).toEqual([['set-model: Pi context usage read failed', { diagnostic }]]);
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
  });

  it('identifies the live and requested models without applying a staged choice on unknown usage', async () => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local');
    Object.assign(f.row, { model: target, contextTokens: 0, lastTurnEndedAt: Date.now() });
    Object.assign(f.live, { getContextUsage: async () => { throw new Error('private RPC response'); } });
    await expect(f.apply()).rejects.toMatchObject({
      code: 'MODEL_CONTEXT_USAGE_UNKNOWN',
      message: expect.stringContaining('models=["Current","Pool target"]'),
    });
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.getSession()?.model).toBe(current);
  });

  it.each([0, Number.NaN, 220_000])('keeps Pi history protected when live usage is %s', async totalTokens => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', { finalWindow: 240_000 });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    const getContextUsage = vi.fn(async () => ({ totalTokens }));
    Object.assign(f.live, { getContextUsage });
    await expect(f.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    expect(getContextUsage).toHaveBeenCalledOnce();
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
  });

  it.each(['hot', 'rebuild'] as const)('prepares a handoff for recovered oversized Pi usage with a %s preview', async action => {
    limits.target = 32_768;
    const f = await selectPoolModel(action, 'local', { finalWindow: 32_768 });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    Object.assign(f.live, { getContextUsage: vi.fn(async () => {
      f.live.getUsageSnapshot = () => ({ contextTokens: 180_000, contextWindow: 250_000 });
      return { totalTokens: 180_000 };
    }) });
    const commitRebuild = vi.fn(async () => { Object.assign(f.row, { sdkSessionId: null, contextTokens: 0 }); });
    const setPendingHandoff = vi.fn();
    const rollover = createContextOverflowRollover({
      getSessionRow: async () => ({ ...f.row, clearedAt: null }),
      listMessages: async () => [{ role: 'user', content: 'Keep the original task and continue', clientId: 'u1', createdAt: 1, rowid: 1 }],
      findLatestRebuildMeta: async () => null,
      getLiveSession: () => f.getSession(), closeSession: f.closeSession,
      withCloseSuppressed: async (_id, fn) => fn(), commitRebuild, setPendingHandoff,
      drainPersistQueue: async () => {}, replayUserMessage: vi.fn(async () => ({ accepted: true })), log: f.log,
    });
    f.prepareModelWindowSwitch.mockImplementation(rollover.prepareModelWindowSwitch);
    await expect(f.apply()).resolves.toMatchObject({ deferred: false });
    expect(f.prepareModelWindowSwitch).toHaveBeenCalledExactlyOnceWith(f.row.id, expect.objectContaining({
      contextWindow: 32_768, verifiedHandoffWindow: 32_768, recheckTargetPressure: true,
    }));
    expect(f.row.model).toBe(target);
    expect(commitRebuild).toHaveBeenCalledWith(f.row.id, expect.stringContaining('Keep the original task and continue'),
      expect.objectContaining({ reason: 'model-window-switch' }));
    expect(setPendingHandoff).toHaveBeenCalledOnce();
    expect(f.live.setModel).not.toHaveBeenCalled();
  });

  it('uses the account-pool row and its override before reporting a rebuild refusal', async () => {
    const fixture = await selectPoolModel('rebuild');
    expect(getActiveCatalog().providers.find(provider => provider.id === 'openai')!.models.pi?.some(model => model.id === target)).toBe(false);
    expect(fixture.catalog.providers.find(provider => provider.id === 'openai')!.models.pi?.some(model => model.id === target)).toBe(true);
    await expect(fixture.apply()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('pi-preview-rebuild') });
    expect(fixture.log.warn).toHaveBeenCalledWith(expect.stringContaining('model window gate refused'),
      expect.objectContaining({ targetContextWindow: 272_000, category: 'pi-preview-rebuild' }));
    expect(fixture.live.setModel).not.toHaveBeenCalled();
    expect(fixture.closeSession).not.toHaveBeenCalled();
    expect(fixture.row.sdkSessionId).toBe('native-history');
  });

  it.each(['owner', 'local'] as const)('retains history on a hot switch through the %s entry', async origin => {
    const fixture = await selectPoolModel('hot', origin);
    await expect(fixture.apply()).resolves.toMatchObject({ deferred: false });
    expect(fixture.live.setModel).toHaveBeenCalled();
    const targetResults = fixture.resolveWindow.mock.calls.flatMap(([, agent, , model], index) =>
      agent === 'pi' && model === target ? [fixture.resolveWindow.mock.results[index]!.value] : []);
    expect(targetResults.length).toBeGreaterThan(0);
    for (const window of targetResults) {
      expect(window).toBe(272_000);
    }
    expect(fixture.row.sdkSessionId).toBe('native-history');
    expect(fixture.closeSession).not.toHaveBeenCalled();
  });

  it('uses the pool model window before rehydrating a cold Pi session', async () => {
    const fixture = await selectPoolModel('hot', 'owner', { cold: true });
    await expect(fixture.apply()).resolves.toMatchObject({ deferred: false });
    expect(fixture.rehydrate).toHaveBeenCalledOnce();
    expect(fixture.resolveWindow.mock.results[0]!.value).toBe(272_000);
    expect(fixture.live.model).toBe(target);
    expect(fixture.row.sdkSessionId).toBe('native-history');
  });

  it('uses the pool catalog when protecting a smaller final runtime window', async () => {
    const fixture = await selectPoolModel('hot', 'owner', { finalWindow: 200_000 });
    await expect(fixture.apply()).resolves.toMatchObject({ deferred: false });
    expect(fixture.prepareModelWindowSwitch).toHaveBeenCalledWith('pi-pool-window',
      expect.objectContaining({ contextWindow: 200_000, verifiedHandoffWindow: 200_000 }));
    expect(fixture.row.sdkSessionId).toBe('native-history');
  });

  it('does not borrow another connection\'s model row to verify the target window', async () => {
    const fixture = await selectPoolModel('rebuild');
    const openai = fixture.catalog.providers.find(provider => provider.id === 'openai')!;
    fixture.catalog.providers.push({ ...openai, id: 'other-account', models: { pi: openai.models.pi } });
    openai.models = { ...openai.models, pi: openai.models.pi!.filter(model => model.id !== target) };
    await expect(fixture.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(fixture.live.setModel).not.toHaveBeenCalled();
    expect(fixture.closeSession).not.toHaveBeenCalled();
  });

  it('still rejects a pool model without a verified window or explicit model limit', async () => {
    const fixture = await selectPoolModel('rebuild');
    const model = fixture.catalog.providers.find(provider => provider.id === 'openai')!.models.pi!
      .find(model => model.id === target)!;
    model.contextWindowVerified = false;
    limits.target = null;
    await expect(fixture.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(fixture.live.setModel).not.toHaveBeenCalled();
    expect(fixture.closeSession).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'automatic fallback', options: { source: 'fallback' as const } },
    { label: 'config-staged model-group fallback', options: {
      source: 'fallback' as const, configStaged: true, applyingUnattendedSelection: true,
    } },
  ])('probes live Pi usage for $label after a failed first turn and leaves truly unknown usage refused', async ({ options }) => {
    limits.target = 240_000;
    const selection = { effort: null, fastMode: false };
    const f = await selectPoolModel('hot', 'local', { finalWindow: 240_000 });
    Object.assign(f.catalog.providers.find(item => item.id === 'openai')!, { connected: true });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    const getContextUsage = vi.fn(async () => ({ totalTokens: 1545 }));
    Object.assign(f.live, { getContextUsage });
    await expect(f.select(f.row.id, target, 'openai', undefined, selection, options))
      .resolves.toMatchObject({ deferred: false });
    expect(getContextUsage).toHaveBeenCalledOnce();
    expect(f.live.setModel).toHaveBeenCalledOnce();
    expect(f.row).toMatchObject({ model: target, sdkSessionId: 'native-history' });
    expect(f.closeSession).not.toHaveBeenCalled();

    const unknown = await selectPoolModel('hot', 'local', { finalWindow: 240_000 });
    Object.assign(unknown.catalog.providers.find(item => item.id === 'openai')!, { connected: true });
    Object.assign(unknown.row, { contextTokens: null, lastTurnEndedAt: Date.now() });
    const unknownProbe = vi.fn(async () => ({ totalTokens: 1545 }));
    Object.assign(unknown.live, { getContextUsage: unknownProbe });
    await expect(unknown.select(unknown.row.id, target, 'openai', undefined, selection, options))
      .rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    expect(unknownProbe).not.toHaveBeenCalled();
    expect(unknown.live.setModel).not.toHaveBeenCalled();
    expect(unknown.closeSession).not.toHaveBeenCalled();
    expect(unknown.row).toMatchObject({ model: current, sdkSessionId: 'native-history' });
  });

  it.each([
    { label: 'zero', totalTokens: 0, readFailure: false },
    { label: 'NaN', totalTokens: Number.NaN, readFailure: false },
    { label: 'above the target threshold', totalTokens: 220_000, readFailure: false },
    { label: 'read failure', totalTokens: 0, readFailure: true },
  ])('refuses automatic Pi selection when live usage is $label', async ({ totalTokens, readFailure }) => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', { finalWindow: 240_000 });
    Object.assign(f.catalog.providers.find(item => item.id === 'openai')!, { connected: true });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    const getContextUsage = readFailure
      ? vi.fn().mockRejectedValue(Object.assign(new Error('private RPC response'), { code: 'PI_RPC_TIMEOUT' }))
      : vi.fn(async () => ({ totalTokens }));
    Object.assign(f.live, { getContextUsage });
    await expect(f.select(f.row.id, target, 'openai', undefined, { effort: null, fastMode: false },
      { source: 'fallback', configStaged: true }))
      .rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    expect(getContextUsage).toHaveBeenCalledOnce();
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
    expect(f.row).toMatchObject({ model: current, sdkSessionId: 'native-history' });
  });

  it('completes a smaller-window automatic fallback through createSessionRuntimeFallback when live Pi usage fits', async () => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', { finalWindow: 240_000 });
    Object.assign(f.catalog.providers.find(item => item.id === 'openai')!, { connected: true });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    const getContextUsage = vi.fn(async () => ({ totalTokens: 1545 }));
    Object.assign(f.live, { getContextUsage });
    const { fallback, applySessionRuntimeSelection, readBotFallbackCandidate } = automaticFallbackHarness(f, {
      agentKind: 'pi', agentDeviceId: null, model: target, providerId: 'openai', effort: null, fastMode: false,
    });
    const result = await fallback(f.row.id, 1, 1, true, () => true);
    expect(result).toMatchObject({ outcome: 'switched' });
    expect(getContextUsage).toHaveBeenCalledOnce();
    expect(applySessionRuntimeSelection).toHaveBeenCalledOnce();
    expect(applySessionRuntimeSelection.mock.calls[0]?.[4]).toMatchObject({ source: 'fallback', sessionLockHeld: true });
    expect(readBotFallbackCandidate).toHaveBeenCalledOnce();
    expect(f.live.setModel).toHaveBeenCalledOnce();
    expect(f.row).toMatchObject({ model: target, sdkSessionId: 'native-history' });
    expect(f.closeSession).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'zero', totalTokens: 0, readFailure: false },
    { label: 'NaN', totalTokens: Number.NaN, readFailure: false },
    { label: 'above the target threshold', totalTokens: 220_000, readFailure: false },
    { label: 'read failure', totalTokens: 0, readFailure: true },
  ])('rejects automatic fallback when live Pi usage is $label without changing the model or runtime', async ({ totalTokens, readFailure }) => {
    limits.target = 240_000;
    const f = await selectPoolModel('hot', 'local', { finalWindow: 240_000 });
    Object.assign(f.catalog.providers.find(item => item.id === 'openai')!, { connected: true });
    Object.assign(f.row, { contextTokens: 0, lastTurnEndedAt: Date.now() });
    const getContextUsage = readFailure
      ? vi.fn().mockRejectedValue(new Error('read failed'))
      : vi.fn(async () => ({ totalTokens }));
    Object.assign(f.live, { getContextUsage });
    const { fallback, readBotFallbackCandidate } = automaticFallbackHarness(f, {
      agentKind: 'pi', agentDeviceId: null, model: target, providerId: 'openai', effort: null, fastMode: false,
    });
    const result = await fallback(f.row.id, 1, 1, true, () => true);
    expect(result.outcome).toBe('failed');
    expect(getContextUsage).toHaveBeenCalledOnce();
    expect(readBotFallbackCandidate).toHaveBeenCalledOnce();
    expect(getSessionRuntimeControlSnapshot(f.row.id).visitedRoutes).toEqual([]);
    expect(f.live.setModel).not.toHaveBeenCalled();
    expect(f.closeSession).not.toHaveBeenCalled();
    expect(f.row).toMatchObject({ model: current, sdkSessionId: 'native-history' });
  });
});

describe('busy ACP session runtime deferral and settlement', () => {
  function setupBusyAcp(options: {
    providerId: string;
    initialModel: string;
    remote?: { offered: readonly FastMode[]; live?: true };
    onLiveSetModel?: (model: string, opts?: { effort?: unknown }) => Promise<void>;
    onLiveSetFastMode?: (fastMode: FastMode) => Promise<void>;
  }) {
    const id = 'acp-busy-session';
    let inTurn = true;
    const row = {
      id,
      source: 'desktop',
      status: 'active',
      agentKind: 'acp',
      agentDeviceId: (options.remote ? 'studio' : null) as string | null,
      model: options.initialModel,
      providerId: options.providerId,
      effort: 'medium',
      fastMode: false,
      remoteHostId: null as string | null,
      orcaRole: null as string | null,
      sdkSessionId: 'native-acp-busy-1',
      scheduledModelBaseline: null,
    };
    const setModel = vi.fn(async (model: string, opts?: { effort?: unknown }) => {
      if (options.onLiveSetModel) await options.onLiveSetModel(model, opts);
      live.model = model;
    });
    let liveFastMode: FastMode = false;
    const setFastMode = vi.fn(async (next: FastMode) => {
      if (options.onLiveSetFastMode) await options.onLiveSetFastMode(next);
      liveFastMode = next;
    });
    const live = {
      id,
      agentKind: 'acp' as const,
      model: options.initialModel,
      isTurnRunning: () => inTurn,
      setModel,
      setEffort: vi.fn(async () => {}),
      getEffort: () => row.effort,
      getFastMode: () => liveFastMode,
      setFastMode,
    };
    const closeSessionIfCurrent = vi.fn(async () => true);
    const persistSessionFields = vi.fn(async (_sid: string, patch: Partial<typeof row>) => {
      Object.assign(row, patch);
    });
    const admitPluginEngineTarget = vi.fn((target: { providerId: string; model: string; effort?: unknown; fastMode?: FastMode; carriedFastMode?: FastMode }) => ({
      model: target.model,
      effort: typeof target.effort === 'string' ? target.effort : '',
      fastMode: target.fastMode ?? target.carriedFastMode ?? false,
      permissionMode: 'ask',
      engineName: 'Plugin Engine',
    }));
    const pendingSwitches = createPendingAgentSwitchRegistry();
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const switchDeps = {
      getSessionRow: vi.fn(async () => ({ ...row })),
      getLiveSession: () => live,
      admitPluginEngineTarget,
      admitRemotePluginEngineTarget: vi.fn(async (_deviceId: string, target: { fastMode?: FastMode; carriedFastMode?: FastMode }) => {
        if (target.fastMode && !options.remote?.offered.includes(target.fastMode)) throw new Error('[ACP_SPEED_UNAVAILABLE]');
        const speed = target.fastMode ?? target.carriedFastMode ?? false;
        return { fastMode: options.remote?.offered.includes(speed) ? speed : false };
      }),
      pendingSwitches,
      onPendingSwitchChanged: vi.fn(),
      closeSession: vi.fn(),
      applyAgentSwitchToDb: vi.fn(),
      supersedePendingCredentialSwitch: vi.fn(),
      log,
    } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const handleSetModel = createHandleSetModel(() => ({
      maker: {
        getSession: () => options.remote && !options.remote.live ? undefined : live,
        getSessionMeta: async () => row,
        closeSession: vi.fn(),
        closeSessionIfCurrent,
      },
      agentSwitchPending: pendingSwitches,
      agentSwitchDeps: switchDeps,
      canApplyAutomaticRuntimeSelection: createCanApplyAutomaticRuntimeSelection({
        agentSwitchPending: pendingSwitches,
      }),
      log,
      assertReviewSettingsUnlocked: vi.fn(),
      assertModelRouteUsable: vi.fn(),
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      getSessionDbAgentKind: () => 'acp',
      isSessionInTurn: () => inTurn,
      getCodexProxyAuthInjectionState: () => null,
      readStoredSessionContextWindowBudget: async () => null,
      resolveConfiguredContextWindow: () => null,
      getDesktopProviderService: () => ({ listProviders: async () => [] }),
      localModelWindowSwitchErrorCode: (code: string) => code,
      clearPendingCredentialSwitchForSession: vi.fn(),
      wakeSessionInputAfterCredentialSwitch: vi.fn(),
      getPendingCredentialSwitchTarget: vi.fn(),
      recordSessionContextSnapshot: vi.fn(async () => {}),
      contextOverflowRolloverHolder: { prepareModelWindowSwitch: vi.fn(async () => 'not-needed' as const) },
      persistSessionFields,
      updateScheduledPreference: vi.fn(async () => true),
      broadcastSessionPatched: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
    } as unknown as SessionRuntimeSelectionPorts));
    const applySessionRuntimeSelection: Parameters<typeof createSessionControlRuntimeWriter>[0]['applySessionRuntimeSelection'] =
      (sessionId, model, providerId, selection, internalOptions) =>
        handleSetModel(sessionId, model, providerId, undefined, selection, internalOptions);
    switchDeps.selectSameAgentModel = createSelectSameAgentModel({ applySessionRuntimeSelection });
    const settlementWorks: Promise<void>[] = [];
    const settlePendingSessionRuntimeControl = createPendingSessionRuntimeControlSettlement({
      onSettlementWork: (_sid, work) => { settlementWorks.push(work); },
      applySessionRuntimeSelection,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      onTurnErrorEvent: vi.fn(),
      getSessionDbAgentKind: () => 'acp',
      broadcastToAllWindows: vi.fn(),
      log,
    });
    const writer = createSessionControlRuntimeWriter({
      agentSwitchPending: pendingSwitches,
      agentSwitchDeps: switchDeps,
      assertModelRouteUsable: vi.fn(async () => undefined),
      getDesktopProviderService: () => ({ listProviders: vi.fn(async () => [] as never) }),
      keepSessionTaskChoice: createKeepSessionTaskChoice({
        reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => undefined) },
        updateScheduledPreference: vi.fn(async () => true),
      }),
      readSessionRuntimeProfiles: vi.fn(async () => null),
      readAcpSessionRuntimeProfiles: vi.fn(async () => ({
        effective: {
          agentKind: 'acp' as const,
          agentDeviceId: row.agentDeviceId,
          model: row.model,
          providerId: row.providerId,
          effort: (row.effort || null) as 'medium' | 'high' | null,
          fastMode: row.fastMode,
        },
      })),
      readUsableAgentDeviceProviders: vi.fn(async () => [] as never),
      shouldApplyExclusiveProviderRerouteLive: () => false,
      applySessionRuntimeSelection,
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      settlePendingRuntimeControlIfIdle: (sid) => {
        if (!inTurn) settlePendingSessionRuntimeControl(sid, 'agent-change-after-turn-end');
      },
    });
    setCurrentDbClient({
      drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ ...row }] }) }) }) },
    } as never, 'fixture-owner');
    return {
      id,
      row,
      live,
      setModel,
      setFastMode,
      closeSessionIfCurrent,
      persistSessionFields,
      admitPluginEngineTarget,
      pendingSwitches,
      switchDeps,
      writer,
      log,
      applySelection: (model: string, selection: { effort: 'high'; fastMode: FastMode; taskChoice?: true }, source: 'user' | 'fallback' = 'user') =>
        handleSetModel(id, model, options.providerId, undefined, selection, source === 'user' ? { source } : { source, fastExplicit: false }),
      applySessionRuntimeSelection,
      setBusy: (busy: boolean) => { inTurn = busy; },
      settleTurnEnd: async () => {
        settlePendingSessionRuntimeControl(id, 'event:done');
        await Promise.all(settlementWorks.splice(0));
      },
    };
  }

  it.each(['', 'medium'] as const)(
    'returns the persisted effectiveEffort for immediate ACP model switches: %j',
    async (resolvedEffort) => {
      const f = setupBusyAcp({
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        initialModel: 'gemini-4-neon',
      });
      f.setBusy(false);
      f.admitPluginEngineTarget.mockReturnValueOnce({
        model: 'gemini-4-carbon',
        effort: resolvedEffort,
        fastMode: false,
        permissionMode: 'ask',
        engineName: 'Plugin Engine',
      });

      const result = await f.applySessionRuntimeSelection(
        f.id,
        'gemini-4-carbon',
        'acp-plugin:_root__cindy-antigravity-acp:agy',
        { effort: null, fastMode: false },
        { source: 'user', routeExplicit: true, effortExplicit: true, fastExplicit: true },
      );

      expect(result).toMatchObject({
        deferred: false,
        superseded: false,
        effectiveModelId: 'gemini-4-carbon',
        effectiveEffort: resolvedEffort,
      });
      expect(f.persistSessionFields).toHaveBeenCalledWith(
        f.id,
        { model: 'gemini-4-carbon', effort: resolvedEffort, fastMode: false },
        expect.any(Object),
      );
    },
  );

  it('defers local ACP model and effort updates while busy and applies exactly once at turn end', async () => {
    const f = setupBusyAcp({
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      initialModel: 'gemini-4-neon',
    });

    const deferred = await f.writer({
      targetSessionId: f.id,
      expectedGeneration: 0,
      patch: { model: 'gemini-4-carbon', effort: 'high' },
    });
    expect(deferred).toMatchObject({
      ok: true,
      status: 'deferred',
      generation: 1,
      effectiveProfile: { agentKind: 'acp', model: 'gemini-4-neon', effort: 'medium' },
      pendingMutation: {
        generation: 1,
        source: 'agent',
        profile: {
          agentKind: 'acp',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          model: 'gemini-4-carbon',
          effort: 'high',
          fastMode: false,
        },
      },
    });
    expect(f.setModel).not.toHaveBeenCalled();
    expect(f.persistSessionFields).not.toHaveBeenCalled();
    expect(f.closeSessionIfCurrent).not.toHaveBeenCalled();
    expect(f.row.model).toBe('gemini-4-neon');

    f.setBusy(false);
    await f.settleTurnEnd();
    await f.settleTurnEnd();

    expect(f.setModel).toHaveBeenCalledTimes(1);
    expect(f.setModel).toHaveBeenCalledWith('gemini-4-carbon', { effort: 'high' });
    expect(f.persistSessionFields).toHaveBeenCalledTimes(1);
    expect(f.persistSessionFields).toHaveBeenCalledWith(f.id, { model: 'gemini-4-carbon', effort: 'high', fastMode: false }, expect.any(Object));
    expect(f.closeSessionIfCurrent).not.toHaveBeenCalled();
    expect(getPendingSessionRuntimeMutation(f.id)).toBeNull();
  });

  it.each([true, 'ultrafast'] as const)('applies a deferred ACP model before its %s speed and saves both', async (fastMode) => {
    const f = setupBusyAcp({ providerId: 'acp-plugin:example:engine', initialModel: 'model-a' });
    expect(await f.writer({
      targetSessionId: f.id, expectedGeneration: 0, patch: { model: 'model-b', fastMode },
    })).toMatchObject({ ok: true, status: 'deferred', pendingMutation: { profile: { model: 'model-b', fastMode } } });

    f.setBusy(false);
    await f.settleTurnEnd();

    expect(f.setFastMode).toHaveBeenCalledExactlyOnceWith(fastMode);
    expect(f.setModel.mock.invocationCallOrder[0]!).toBeLessThan(f.setFastMode.mock.invocationCallOrder[0]!);
    expect(f.row).toMatchObject({ model: 'model-b', fastMode });
  });

  it('restores the previous ACP model and saves nothing when the engine rejects the speed', async () => {
    const f = setupBusyAcp({
      providerId: 'acp-plugin:example:engine',
      initialModel: 'model-a',
      onLiveSetFastMode: async () => { throw new Error('[ACP_SPEED_UNAVAILABLE] rejected'); },
    });
    f.setBusy(false);
    await expect(f.applySelection('model-b', { effort: 'high', fastMode: true }))
      .rejects.toThrow('[ACP_SPEED_UNAVAILABLE] rejected');
    expect(f.setModel.mock.calls.map(([model]) => model)).toEqual(['model-b', 'model-a']);
    expect(f.persistSessionFields).not.toHaveBeenCalled();
    expect(f.row).toMatchObject({ model: 'model-a', fastMode: false });
  });

  it('keeps the saved speed when a phone changes only the thinking level', async () => {
    const f = setupBusyAcp({ providerId: 'acp-plugin:example:engine', initialModel: 'model-a' });
    f.setBusy(false);
    await f.live.setFastMode('ultrafast');
    f.row.fastMode = 'ultrafast' as never;
    await f.applySelection('model-a', { effort: 'high', fastMode: false, taskChoice: true });
    expect(f.row).toMatchObject({ effort: 'high', fastMode: 'ultrafast' });
    expect(f.live.getFastMode()).toBe('ultrafast');
  });

  it('keeps a speed changed while a model switch waits for the turn to end', async () => {
    const f = setupBusyAcp({ providerId: 'acp-plugin:example:engine', initialModel: 'model-a' });
    await f.live.setFastMode(true);
    f.row.fastMode = true as never;
    expect(await f.writer({ targetSessionId: f.id, expectedGeneration: 0, patch: { model: 'model-b' } }))
      .toMatchObject({ status: 'deferred', pendingMutation: { profile: { fastMode: true } } });
    const resolvePending = createResolvePendingRuntimeAxisPatch({ log: f.log } as unknown as Parameters<typeof createResolvePendingRuntimeAxisPatch>[0]);
    const pendingPatch = await resolvePending(f.id, { fastMode: false });
    expect(pendingPatch).toEqual({ fastMode: false });
    recordUserSessionRuntimeAxisMutation(f.id, { fastMode: false }, pendingPatch);
    await f.live.setFastMode(false);
    f.row.fastMode = false;
    f.setBusy(false);
    await f.settleTurnEnd();
    expect(f.row).toMatchObject({ model: 'model-b', fastMode: false });
    expect(f.live.getFastMode()).toBe(false);
  });

  it('switches a running remote task to a model without its carried speed', async () => {
    const f = setupBusyAcp({
      providerId: 'acp-plugin:example:engine', initialModel: 'model-a', remote: { offered: [false], live: true },
      onLiveSetFastMode: async () => { throw new Error(`${ACP_SPEED_NOT_OFFERED_MESSAGE} Fast speed for the selected model.`); },
    });
    f.setBusy(false);
    await f.applySelection('model-b', { effort: 'high', fastMode: true }, 'fallback');
    expect(f.row).toMatchObject({ model: 'model-b', fastMode: false });
    await expect(f.applySelection('model-c', { effort: 'high', fastMode: true })).rejects.toThrow('[ACP_SPEED_UNAVAILABLE]');
    expect(f.row).toMatchObject({ model: 'model-b', fastMode: false });
  });

  it('checks a speed with the engine computer before saving it on a task that is not running', async () => {
    const f = setupBusyAcp({ providerId: 'acp-plugin:example:engine', initialModel: 'model-a', remote: { offered: [false, true] } });
    f.setBusy(false);
    await f.applySelection('model-b', { effort: 'high', fastMode: true });
    expect(f.row).toMatchObject({ model: 'model-b', fastMode: true });
    await expect(f.applySelection('model-c', { effort: 'high', fastMode: 'ultrafast' })).rejects.toThrow('[ACP_SPEED_UNAVAILABLE]');
    expect(f.row).toMatchObject({ model: 'model-b', fastMode: true });
  });

  it('defers host-routed ACP model updates while busy without closing the live session and closes once at turn end', async () => {
    const f = setupBusyAcp({
      providerId: 'acp-plugin:_root__grok-acp:grok@byok-example',
      initialModel: 'grok-4',
    });

    const deferred = await f.writer({
      targetSessionId: f.id,
      expectedGeneration: 0,
      patch: { model: 'grok-4-fast' },
    });
    expect(deferred).toMatchObject({
      ok: true,
      status: 'deferred',
      generation: 1,
      effectiveProfile: { agentKind: 'acp', model: 'grok-4' },
      pendingMutation: {
        generation: 1,
        profile: {
          agentKind: 'acp',
          providerId: 'acp-plugin:_root__grok-acp:grok@byok-example',
          model: 'grok-4-fast',
        },
      },
    });
    expect(f.setModel).not.toHaveBeenCalled();
    expect(f.persistSessionFields).not.toHaveBeenCalled();
    expect(f.closeSessionIfCurrent).not.toHaveBeenCalled();

    f.setBusy(false);
    await f.settleTurnEnd();
    await f.settleTurnEnd();

    expect(f.setModel).not.toHaveBeenCalled();
    expect(f.persistSessionFields).toHaveBeenCalledTimes(1);
    expect(f.closeSessionIfCurrent).toHaveBeenCalledTimes(1);
    expect(f.row.model).toBe('grok-4-fast');
    expect(getPendingSessionRuntimeMutation(f.id)).toBeNull();
  });

  it('stages explicit same-ACP harness selection (including host-routed @provider) until next send and applies once when idle', async () => {
    const f = setupBusyAcp({
      providerId: 'acp-plugin:_root__grok-acp:grok@byok-example',
      initialModel: 'grok-4',
    });

    const staged = await f.writer({
      targetSessionId: f.id,
      expectedGeneration: 0,
      patch: {
        harness: 'acp',
        providerId: 'acp-plugin:_root__grok-acp:grok@byok-example',
        model: 'grok-4-fast',
      },
    });
    expect(staged).toMatchObject({
      ok: true,
      status: 'deferred',
      effectiveBoundary: 'next_send',
      effectiveProfile: { agentKind: 'acp', model: 'grok-4' },
      pendingMutation: {
        source: 'agent',
        profile: {
          agentKind: 'acp',
          providerId: 'acp-plugin:_root__grok-acp:grok@byok-example',
          model: 'grok-4-fast',
          fastMode: false,
        },
      },
    });
    expect(f.setModel).not.toHaveBeenCalled();
    expect(f.persistSessionFields).not.toHaveBeenCalled();
    expect(f.closeSessionIfCurrent).not.toHaveBeenCalled();

    await applyPendingAgentSwitchIfIdle(f.switchDeps, f.id);
    expect(f.persistSessionFields).not.toHaveBeenCalled();
    expect(f.closeSessionIfCurrent).not.toHaveBeenCalled();

    f.setBusy(false);
    await applyPendingAgentSwitchIfIdle(f.switchDeps, f.id);
    await applyPendingAgentSwitchIfIdle(f.switchDeps, f.id);

    expect(f.persistSessionFields).toHaveBeenCalledTimes(1);
    expect(f.closeSessionIfCurrent).toHaveBeenCalledTimes(1);
    expect(f.row.model).toBe('grok-4-fast');
    expect(f.pendingSwitches.get(f.id)).toBeUndefined();
  });

  it('settles omitted-model same-ACP set_session_runtime once on next send against a concrete-only live AcpSession', async () => {
    const lines = new Set<(line: string) => void>();
    const setConfigCalls: Array<{ configId: string; value: string }> = [];
    let currentValue = 'gemini-4-carbon';
    let offeredModels = [
      { value: 'gemini-4-carbon', name: 'Carbon' },
      { value: 'gemini-4-neon', name: 'Neon' },
    ];
    const makeConfigOptions = () => [{
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue,
      options: offeredModels,
    }];
    const toClient = (message: Record<string, unknown>) => {
      for (const listener of [...lines]) listener(JSON.stringify({ jsonrpc: '2.0', ...message }));
    };
    const transport: AcpLineTransport = {
      write(line) {
        const msg = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        if (msg.id === undefined || !msg.method) return;
        queueMicrotask(() => {
          if (msg.method === 'initialize') {
            toClient({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
          } else if (msg.method === 'session/new') {
            toClient({ id: msg.id, result: { sessionId: 'acp-concrete-1', configOptions: makeConfigOptions() } });
          } else if (msg.method === 'session/set_config_option') {
            const configId = String(msg.params?.configId ?? '');
            const value = String(msg.params?.value ?? '');
            setConfigCalls.push({ configId, value });
            if (configId === 'model') currentValue = value;
            toClient({ id: msg.id, result: { configOptions: makeConfigOptions() } });
          } else {
            toClient({ id: msg.id, error: { code: -32601, message: 'Method not found' } });
          }
        });
      },
      onLine(listener) { lines.add(listener); return () => lines.delete(listener); },
      onClose() { return () => {}; },
      async close() {},
    };
    const acp = await openAcpSession({ transport, cwd: '/unused', clientInfo: { name: 'cindy', version: 'test' } });
    await acp.setModel('gemini-4-neon');
    setConfigCalls.length = 0;

    const providerId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const f = setupBusyAcp({
      providerId,
      initialModel: 'gemini-4-neon',
      onLiveSetModel: (model, opts) => acp.setModel(model, opts as { effort?: never }),
    });
    f.setBusy(false);
    const server = createXdtHelperMcpServer(
      { sessionControl: { setSessionRuntime: f.writer } as never },
      { agentKind: 'codex', workingDir: '/unused', sessionId: f.id },
    );
    try {
      const response = await server.hostTools.call('set_session_runtime', {
        harness: 'acp',
        provider_id: providerId,
        expected_generation: 0,
      });
      const firstPart = response.content[0];
      expect(JSON.parse(firstPart?.type === 'text' ? firstPart.text : '{}')).toMatchObject({
        ok: true,
        status: 'deferred',
        effective_boundary: 'next_send',
        pending: { profile: { harness: 'acp', provider_id: providerId, model: 'default' } },
      });

      await applyPendingAgentSwitchIfIdle(f.switchDeps, f.id);
      await applyPendingAgentSwitchIfIdle(f.switchDeps, f.id);

      expect(setConfigCalls).toEqual([{ configId: 'model', value: 'gemini-4-carbon' }]);
      expect(acp.model).toBe('gemini-4-carbon');
      expect(f.persistSessionFields).toHaveBeenCalledTimes(1);
      expect(f.row.model).toBe('default');
      expect(f.pendingSwitches.get(f.id)).toBeUndefined();

      currentValue = 'gemini-4-pro';
      offeredModels = [
        { value: 'gemini-4-pro', name: 'Pro' },
        { value: 'gemini-4-next', name: 'Next' },
      ];
      toClient({
        method: 'session/update',
        params: {
          sessionId: 'acp-concrete-1',
          update: { sessionUpdate: 'config_option_update', configOptions: makeConfigOptions() },
        },
      });
      expect(acp.model).toBe('gemini-4-pro');

      const secondDeferred = await server.hostTools.call('set_session_runtime', {
        harness: 'acp',
        provider_id: providerId,
        expected_generation: 1,
      });
      const secondPart = secondDeferred.content[0];
      expect(JSON.parse(secondPart?.type === 'text' ? secondPart.text : '{}')).toMatchObject({
        ok: true,
        status: 'deferred',
        effective_boundary: 'next_send',
        pending: { profile: { harness: 'acp', provider_id: providerId, model: 'default' } },
      });

      await applyPendingAgentSwitchIfIdle(f.switchDeps, f.id);
      await applyPendingAgentSwitchIfIdle(f.switchDeps, f.id);

      expect(setConfigCalls).toEqual([{ configId: 'model', value: 'gemini-4-carbon' }]);
      expect(acp.model).toBe('gemini-4-pro');
      expect(f.persistSessionFields).toHaveBeenCalledTimes(2);
      expect(f.pendingSwitches.get(f.id)).toBeUndefined();
    } finally {
      await server.close();
      await acp.close();
    }
  });
});

describe('cold Pi recovery when saved custom connection is missing', () => {
  const deletedProviderId = 'local-deleted0000000000000000000001';
  const healthyProviderId = 'local-healthy0000000000000000000002';
  const sharedModelId = 'custom-local/same-model';

  function createMissingConnectionFixture(options: {
    origin: 'owner' | 'local';
    contextTokens?: number | null;
    contextWindow?: number;
    lastTurnEndedAt?: number;
    targetContextWindow?: number | null;
    customProviderRowExists?: boolean | 'throw';
    rehydrateError?: Error;
    configStaged?: boolean;
  }) {
    const id = 'cold-pi-deleted-connection';
    const row = {
      id,
      status: 'active',
      agentKind: 'pi',
      sdkSessionId: 'native-pi-history',
      model: sharedModelId,
      providerId: deletedProviderId,
      contextTokens: options.contextTokens === undefined ? 50_000 : options.contextTokens,
      contextWindow: options.contextWindow ?? 200_000,
      lastTurnEndedAt: options.lastTurnEndedAt ?? 0,
      fastMode: false,
      effort: '',
      remoteHostId: null,
      clearedAt: null,
    };
    const healthyProvider = {
      id: healthyProviderId,
      name: 'Local Healthy',
      source: 'user' as const,
      connected: true,
      agents: ['pi' as const],
      routing: { pi: {} },
      models: {
        pi: [
          {
            id: sharedModelId,
            name: 'Same Local Model',
            contextWindow: options.targetContextWindow ?? 0,
            ...(typeof options.targetContextWindow === 'number' && options.targetContextWindow > 0
              ? { contextWindowVerified: true }
              : {}),
            efforts: [],
            defaultEffort: null,
            piApi: 'openai-completions' as const,
          },
        ],
      },
    };
    const providers = [healthyProvider];
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const rehydrateError =
      options.rehydrateError ??
      new ColdPiRehydrationError(
        'bootstrap-failed',
        `session ${id} bootstrap failed: missing connection`,
        { cause: new PiByomRouteAbsentError(deletedProviderId, 'BYOM route absent') },
      );
    const rehydrate = vi.fn(async () => {
      throw rehydrateError;
    });
    const commitRebuild = vi.fn(async () => {
      row.sdkSessionId = null as unknown as string;
      row.contextTokens = 0;
    });
    const setPendingHandoff = vi.fn();
    const rollover = createContextOverflowRollover({
      getSessionRow: async () => row,
      listMessages: async () => [
        { role: 'user', content: 'Continue work on healthy connection', clientId: 'u-1', createdAt: 1, rowid: 1 },
      ],
      findLatestRebuildMeta: async () => null,
      getLiveSession: () => undefined,
      closeSession: vi.fn(async () => {}),
      withCloseSuppressed: async (_sessionId, fn) => fn(),
      commitRebuild,
      setPendingHandoff,
      drainPersistQueue: async () => {},
      replayUserMessage: vi.fn(async () => ({ accepted: true })),
      rehydrateColdPiRuntimeForWindowVerification: rehydrate,
      log,
    });
    const prepareModelWindowSwitch = vi.spyOn(rollover, 'prepareModelWindowSwitch');
    const budget = createSessionContextBudget({
      resolveContextProviderId: createModelContextProviderResolver({
        readGatewayKey: () => null,
        hasClaudeNativeLogin: () => false,
        hasCodexOAuthLogin: () => false,
      }),
      readSessionContextWindowBudget: () => null,
      logger: log,
    });
    const choices = testModelChoiceStore(() => 'fixture-owner');
    const pendingSwitches = createPendingAgentSwitchRegistry(choices);
    const persistSessionFields = vi.fn(async (_sessionId: string, patch: Record<string, unknown>) => {
      Object.assign(row, patch);
    });
    const select = createHandleSetModel(() => ({
      markRemoteSettingPersistedInsideHandler: vi.fn(),
      maker: {
        getSession: () => undefined,
        getSessionMeta: async () => row,
        closeSession: vi.fn(async () => {}),
        requiresCodexThreadHostTransfer: vi.fn(async () => false),
        listActiveSessions: () => [],
      },
      needsSubscriptionAccountHandoff: vi.fn(async () => false),
      agentSwitchPending: pendingSwitches,
      agentSwitchDeps: {},
      log,
      canApplyAutomaticRuntimeSelection: createCanApplyAutomaticRuntimeSelection({ agentSwitchPending: pendingSwitches }),
      assertReviewSettingsUnlocked: vi.fn(),
      assertModelRouteUsable: vi.fn(async () => undefined),
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      getSessionDbAgentKind: () => 'pi',
      isSessionInTurn: () => false,
      getCodexProxyAuthInjectionState: () => null,
      readStoredSessionContextWindowBudget: async () => null,
      resolveConfiguredContextWindow: budget.resolveConfiguredContextWindow,
      getDesktopProviderService: () => ({ listProviders: async () => providers }),
      localModelWindowSwitchErrorCode: (code: string) => isDeviceLinkInvoke() ? 'PRECONDITION_FAILED' : code,
      clearPendingCredentialSwitchForSession: vi.fn(),
      wakeSessionInputAfterCredentialSwitch: vi.fn(),
      getPendingCredentialSwitchTarget: vi.fn(),
      recordSessionContextSnapshot: vi.fn(async () => {}),
      rehydrateColdPiRuntimeForWindowVerification: rehydrate,
      contextOverflowRolloverHolder: rollover,
      persistSessionFields,
      updateScheduledPreference: vi.fn(async () => {}),
      broadcastSessionPatched: vi.fn(),
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
    } as unknown as SessionRuntimeSelectionPorts));

    const db = {
      drizzle: {
        select: () => ({
          from: (table: unknown) => ({
            where: () => ({
              limit: async () => [row],
              orderBy: () => ({ limit: async () => [] }),
              get: async () => {
                if (table === customProviders) {
                  if (options.customProviderRowExists === 'throw') throw new Error('db busy');
                  if (options.customProviderRowExists === true) {
                    return { id: deletedProviderId, name: 'Still Here', runtimes: '{}', auth: null };
                  }
                  return undefined;
                }
                return row;
              },
            }),
          }),
        }),
      },
    };
    setCurrentDbClient(db as never, 'fixture-owner');
    setSessionProvider(id, deletedProviderId);

    const cleanup = () => {
      forgetSessionLastLiveUsage(id);
      clearSessionProvider(id);
      clearSessionRuntimeControlState(id);
    };
    const apply = () => select(id, sharedModelId, healthyProviderId, undefined, undefined, {
      source: 'user',
      applyingUserSelectionOnSend: true,
      ...(options.configStaged ? { configStaged: true } : {}),
      ...(options.origin === 'owner' ? { deviceLinkModelSelectionOrigin: 'owner' } : {}),
    });
    return { id, row, log, rehydrate, commitRebuild, setPendingHandoff, prepareModelWindowSwitch, persistSessionFields, apply, cleanup };
  }

  it.each(['owner', 'local'] as const)(
    'switches a cold Pi task with headroom to the healthy connection under %s without rebuilding',
    async origin => {
      const f = createMissingConnectionFixture({
        origin,
        contextTokens: 50_000,
        contextWindow: 200_000,
        targetContextWindow: 200_000,
      });
      try {
        await expect(f.apply()).resolves.toMatchObject({ deferred: false, superseded: false });
        expect(f.rehydrate).toHaveBeenCalledOnce();
        expect(f.prepareModelWindowSwitch).not.toHaveBeenCalled();
        expect(f.commitRebuild).not.toHaveBeenCalled();
        expect(f.row).toMatchObject({
          model: sharedModelId,
          providerId: healthyProviderId,
          sdkSessionId: 'native-pi-history',
        });
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(['owner', 'local'] as const)(
    'rebuilds from persisted history instead of failing with unknown-context when the healthy target window is pressured (%s)',
    async origin => {
      const f = createMissingConnectionFixture({
        origin,
        contextTokens: 190_000,
        contextWindow: 200_000,
        targetContextWindow: 128_000,
      });
      try {
        await expect(f.apply()).resolves.toMatchObject({ deferred: false, superseded: false });
        expect(f.rehydrate).toHaveBeenCalledOnce();
        expect(f.prepareModelWindowSwitch).toHaveBeenCalledWith(
          f.id,
          expect.objectContaining({
            contextWindow: 128_000,
            allowPersistedColdPiHandoff: true,
          }),
        );
        expect(f.commitRebuild).toHaveBeenCalledOnce();
        expect(f.setPendingHandoff).toHaveBeenCalledOnce();
        expect(f.row).toMatchObject({
          model: sharedModelId,
          providerId: healthyProviderId,
          contextWindow: 128_000,
        });
      } finally {
        f.cleanup();
      }
    },
  );

  it.each(['owner', 'local'] as const)(
    'rebuilds cleanly when lastTurnEndedAt > 0 and contextTokens is 0 for a missing custom connection (%s)',
    async origin => {
      const f = createMissingConnectionFixture({
        origin,
        contextTokens: 0,
        contextWindow: 200_000,
        lastTurnEndedAt: Date.now(),
        targetContextWindow: 128_000,
      });
      rememberSessionLastLiveUsage(f.id, { contextTokens: 0, contextWindow: 200_000 });
      try {
        await expect(f.apply()).resolves.toMatchObject({ deferred: false, superseded: false });
        expect(f.rehydrate).toHaveBeenCalledOnce();
        expect(f.prepareModelWindowSwitch).toHaveBeenCalledWith(
          f.id,
          expect.objectContaining({
            contextWindow: 128_000,
            allowPersistedColdPiHandoff: true,
            forceRebuildWhenUsageUnknown: true,
          }),
        );
        expect(f.commitRebuild).toHaveBeenCalledOnce();
        expect(f.row).toMatchObject({
          model: sharedModelId,
          providerId: healthyProviderId,
          contextWindow: 128_000,
        });
      } finally {
        f.cleanup();
      }
    },
  );

  it('reports MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN without suggesting the deleted model when the target window is unverified', async () => {
    const ownerFixture = createMissingConnectionFixture({
      origin: 'owner',
      contextTokens: 50_000,
      contextWindow: 200_000,
      targetContextWindow: null,
    });
    try {
      await expect(ownerFixture.apply()).rejects.toSatisfy((error: unknown) => {
        const err = error as { code?: string; message?: string };
        return err.code === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' &&
          !err.message?.includes('Switch back to the previous model');
      });
      expect(ownerFixture.row.providerId).toBe(deletedProviderId);
    } finally {
      ownerFixture.cleanup();
    }

    const zeroUsageFixture = createMissingConnectionFixture({
      origin: 'local',
      contextTokens: 0,
      contextWindow: 200_000,
      lastTurnEndedAt: Date.now(),
      targetContextWindow: null,
    });
    try {
      await expect(zeroUsageFixture.apply()).rejects.toSatisfy((error: unknown) => {
        const err = error as { code?: string; message?: string };
        return err.code === 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' &&
          !err.message?.includes('Switch back to the previous model');
      });
      expect(zeroUsageFixture.row.providerId).toBe(deletedProviderId);
    } finally {
      zeroUsageFixture.cleanup();
    }
  });

  it('omits misleading switch-back guidance when owner recovery still lacks context usage', async () => {
    const f = createMissingConnectionFixture({
      origin: 'owner',
      contextTokens: null,
      contextWindow: 200_000,
      targetContextWindow: 200_000,
    });
    try {
      await expect(f.apply()).rejects.toSatisfy((error: unknown) => {
        const err = error as { code?: string; message?: string };
        return err.code === 'PRECONDITION_FAILED' &&
          err.message?.includes(deletedProviderId) === true &&
          !err.message?.includes('Switch back to the previous model');
      });
      expect(f.row.providerId).toBe(deletedProviderId);
    } finally {
      f.cleanup();
    }
  });

  it.each([
    { label: 'saved connection still exists', customProviderRowExists: true as const },
    { label: 'provider existence check throws', customProviderRowExists: 'throw' as const },
    {
      label: 'non-missing-provider rehydration failure',
      customProviderRowExists: false as const,
      rehydrateError: new ColdPiRehydrationError('working-dir-missing', 'working directory missing'),
    },
    { label: 'automatic config-staged switch', customProviderRowExists: false as const, configStaged: true },
  ])('stays fail-closed when $label', async scenario => {
    const ownerFixture = createMissingConnectionFixture({
      origin: 'owner',
      contextTokens: 50_000,
      contextWindow: 200_000,
      targetContextWindow: 200_000,
      customProviderRowExists: scenario.customProviderRowExists,
      rehydrateError: scenario.rehydrateError,
      configStaged: scenario.configStaged,
    });
    try {
      await expect(ownerFixture.apply()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(ownerFixture.row.providerId).toBe(deletedProviderId);
      expect(ownerFixture.persistSessionFields).not.toHaveBeenCalled();
    } finally {
      ownerFixture.cleanup();
    }

    const localRebuildFixture = createMissingConnectionFixture({
      origin: 'local',
      contextTokens: 190_000,
      contextWindow: 200_000,
      targetContextWindow: 128_000,
      customProviderRowExists: scenario.customProviderRowExists,
      rehydrateError: scenario.rehydrateError,
      configStaged: scenario.configStaged,
    });
    try {
      await expect(localRebuildFixture.apply()).rejects.toMatchObject({
        code: 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN',
      });
      expect(localRebuildFixture.row.providerId).toBe(deletedProviderId);
      expect(localRebuildFixture.commitRebuild).not.toHaveBeenCalled();
    } finally {
      localRebuildFixture.cleanup();
    }
  });
});

describe('switching away from a deleted custom provider connection', () => {
  function setupDeletedCustomFixture(options: {
    agentKind?: 'pi' | 'cc' | 'codex';
    currentProviderId?: string;
    targetProviderId?: string;
    contextTokens?: number | null;
    contextWindow?: number;
    lastTurnEndedAt?: number;
    targetWindow?: number | null;
    customProviderStillStored?: boolean;
    customProviderLookupError?: Error;
    rehydrateError?: Error;
    remoteHostId?: string | null;
    orcaRole?: 'worker' | 'lead' | null;
    liveSession?: boolean;
    piPreviewAction?: 'hot' | 'refresh' | 'rebuild';
    sessionBudget?: number | null;
    targetWindowVerified?: boolean;
  } = {}) {
    const id = 'deleted-custom-session';
    const dbAgentKind = options.agentKind ?? 'pi';
    const makerAgentKind = dbAgentKind === 'cc' ? 'claude-code' : dbAgentKind;
    const oldProviderId = options.currentProviderId ?? 'old-custom-conn';
    const nextProviderId = options.targetProviderId ?? 'healthy-custom-conn';
    const targetWindow = options.targetWindow === undefined ? 200_000 : options.targetWindow;
    const row = {
      id,
      source: 'desktop',
      status: 'active',
      agentKind: dbAgentKind,
      agentDeviceId: null as string | null,
      model: 'old-custom-model',
      providerId: oldProviderId,
      effort: '',
      fastMode: false,
      remoteHostId: options.remoteHostId ?? null,
      orcaRole: options.orcaRole ?? null,
      orcaRemoteLead: null as string | null,
      clearedAt: null as number | null,
      sdkSessionId: 'native-history-1' as string | null,
      contextTokens: options.contextTokens === undefined ? 50_000 : options.contextTokens,
      contextWindow: options.contextWindow ?? 500_000,
      lastTurnEndedAt: options.lastTurnEndedAt ?? Date.now(),
      workingDir: '/tmp/deleted-custom-work',
      scheduledModelBaseline: null,
    };
    const healthyProvider: ProviderView = {
      id: nextProviderId,
      name: 'Healthy Custom',
      source: 'user',
      connected: true,
      agents: [makerAgentKind],
      routing: { [makerAgentKind]: {} },
      models: {
        [makerAgentKind]: [
          {
            id: 'healthy-model',
            name: 'Healthy Model',
            contextWindow: targetWindow ?? undefined,
            contextWindowVerified: targetWindow !== null,
            efforts: [],
            defaultEffort: null,
            ...(makerAgentKind === 'pi' ? { piApi: 'openai-responses' as const } : {}),
          },
        ],
      },
    } as unknown as ProviderView;
    const providers = [healthyProvider];
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const closeSession = vi.fn(async () => { active = undefined; });
    let active: Record<string, unknown> | undefined = options.liveSession
      ? {
          id,
          agentKind: makerAgentKind,
          model: row.model,
          remoteHostId: row.remoteHostId,
          isTurnRunning: () => false,
          getUsageSnapshot: () => ({ contextTokens: row.contextTokens ?? 0, contextWindow: row.contextWindow }),
          previewModelSwitch: vi.fn(async () => ({
            action: options.piPreviewAction ?? 'rebuild',
            targetContextWindow: targetWindow,
            windowVerified: targetWindow !== null,
            reason: 'auth changed',
          })),
          setModel: vi.fn(async (next: string) => { if (active) active.model = next; }),
          setEffort: vi.fn(async () => {}),
          setFastMode: vi.fn(async () => {}),
          getEffort: () => null,
          getFastMode: () => false,
        }
      : undefined;
    const rehydrate = vi.fn(async () => {
      throw options.rehydrateError ?? new ColdPiRehydrationError(
        'bootstrap-failed',
        `session ${id} bootstrap failed`,
        { cause: new PiByomRouteAbsentError(oldProviderId, `BYOM provider '${oldProviderId}' absent`) },
      );
    });
    const commitRebuild = vi.fn(async (_sid: string, handoff: string) => {
      row.sdkSessionId = null;
      row.contextTokens = 0;
      handoffs.push(handoff);
    });
    const handoffs: string[] = [];
    const rollover = createContextOverflowRollover({
      getSessionRow: async () => row,
      listMessages: async () => [{ role: 'user', content: 'Continue implementing feature X', clientId: 'u1', createdAt: 1 }],
      findLatestRebuildMeta: async () => null,
      getLiveSession: () => active as never,
      rehydrateColdPiRuntimeForWindowVerification: rehydrate,
      closeSession,
      drainPersistQueue: async () => {},
      commitRebuild,
      setPendingHandoff: vi.fn(),
      replayUserMessage: vi.fn(async () => ({ accepted: true })),
      withCloseSuppressed: async (_sid, fn) => fn(),
      log,
    });
    const pendingSwitches = createPendingAgentSwitchRegistry();
    const select = createHandleSetModel(() => ({
      maker: {
        getSession: () => active,
        getSessionMeta: async () => ({ id, agentKind: makerAgentKind, model: row.model }),
        closeSession,
        listActiveSessions: () => (active ? [active] : []),
        requiresCodexThreadHostTransfer: async () => false,
      },
      needsSubscriptionAccountHandoff: undefined,
      agentSwitchPending: pendingSwitches,
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      assertReviewSettingsUnlocked: vi.fn(async () => {}),
      canApplyAutomaticRuntimeSelection: () => true,
      applyAgentDeviceRuntimeSelection: vi.fn(),
      assertModelRouteUsable: vi.fn(async () => undefined),
      agentSwitchDeps: {},
      resolvePendingRuntimeAxisPatch: vi.fn(async (_sid, patch) => patch),
      rehydrateColdPiRuntimeForWindowVerification: rehydrate,
      updateScheduledPreference: vi.fn(async () => {}),
      reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
      log,
      localModelWindowSwitchErrorCode: (code: string) => (isDeviceLinkInvoke() ? 'PRECONDITION_FAILED' : code),
      wakeSessionInputAfterCredentialSwitch: vi.fn(),
      pendingCredentialSwitchHolder: null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      isSessionInTurn: () => false,
      contextOverflowRolloverHolder: rollover,
      getPendingCredentialSwitchTarget: () => undefined,
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      registerPendingCredentialSwitchForSession: vi.fn(async () => {}),
      agentInputCoordinatorHolder: null,
      getSessionDbAgentKind: () => dbAgentKind,
      broadcastSessionPatched: vi.fn(),
      persistSessionFields: async (_sid: string, patch: Record<string, unknown>) => { Object.assign(row, patch); },
      markRemoteSettingPersistedInsideHandler: vi.fn(),
      getDesktopProviderService: () => ({ listProviders: async () => providers }),
      resolveConfiguredContextWindow: (
        _catalog: unknown, _kind: string, pid: string | null, modelId: string,
        budget?: number | null, verification?: 'required',
      ) => {
        if (pid !== nextProviderId || modelId !== 'healthy-model') return null;
        if (options.targetWindowVerified === false) {
          return verification === 'required' ? null : (budget ?? null);
        }
        return targetWindow;
      },
      readStoredSessionContextWindowBudget: async () => options.sessionBudget ?? null,
      listSshCodexProviders: async () => [],
      getCodexProxyAuthInjectionState: () => null,
      recordSessionContextSnapshot: vi.fn(async () => {}),
    } as unknown as SessionRuntimeSelectionPorts));
    setCurrentDbClient({
      drizzle: {
        select: () => ({
          from: (table: unknown) => ({
            where: () => ({
              orderBy: () => ({ limit: async () => [] }),
              limit: async () => [row],
              get: async () => {
                if (table === customProviders) {
                  if (options.customProviderLookupError) throw options.customProviderLookupError;
                  return options.customProviderStillStored
                    ? { id: oldProviderId, name: 'Still Stored', runtimes: '{}', auth: null, sortOrder: 0, createdAt: 1, updatedAt: 1 }
                    : undefined;
                }
                return row;
              },
            }),
          }),
        }),
      },
    } as never, 'fixture-owner');
    setSessionProvider(id, oldProviderId);
    return {
      id,
      row,
      rehydrate,
      commitRebuild,
      handoffs,
      closeSession,
      apply: (
        opts: {
          source?: 'user' | 'agent' | 'fallback';
          configStaged?: boolean;
          runtimeSource?: 'agent';
          origin?: 'owner' | 'scoped';
          deviceLink?: boolean;
          confirmedContextWindow?: number;
        } = {},
      ) => {
        const selection = opts.confirmedContextWindow !== undefined
          ? { effort: null, fastMode: false, confirmedContextWindow: opts.confirmedContextWindow }
          : undefined;
        const run = () => select(id, 'healthy-model', nextProviderId, undefined, selection, {
          source: opts.source ?? 'user',
          applyingUserSelectionOnSend: true,
          ...(opts.configStaged ? { configStaged: true } : {}),
          ...(opts.runtimeSource ? { runtimeSource: opts.runtimeSource } : {}),
          ...(opts.origin ? { deviceLinkModelSelectionOrigin: opts.origin } : {}),
        });
        return opts.deviceLink
          ? runDeviceLinkInvokeContext({ channel: 'maker:set-model', controllerId: 'phone-1',
              modelSelectionOrigin: opts.origin } as never, run)
          : run();
      },
    };
  }

  it.each(['local', 'owner'] as const)(
    'commits a cold Pi switch away from a deleted custom provider when %s target window has headroom',
    async (entry) => {
      const f = setupDeletedCustomFixture({ contextTokens: 50_000, targetWindow: 200_000 });
      await expect(f.apply(entry === 'owner' ? { origin: 'owner', deviceLink: true } : {}))
        .resolves.toMatchObject({ deferred: false });
      expect(f.rehydrate).toHaveBeenCalledOnce();
      expect(f.commitRebuild).not.toHaveBeenCalled();
      expect(f.row).toMatchObject({ model: 'healthy-model', providerId: 'healthy-custom-conn', sdkSessionId: 'native-history-1' });
    },
  );

  it.each(['local', 'owner'] as const)(
    'rebuilds via persisted history for a pressured cold Pi task whose old custom connection was deleted (%s)',
    async (entry) => {
      const f = setupDeletedCustomFixture({ contextTokens: 190_000, targetWindow: 200_000 });
      await expect(f.apply(entry === 'owner' ? { origin: 'owner', deviceLink: true } : {}))
        .resolves.toMatchObject({ deferred: false });
      expect(f.rehydrate).toHaveBeenCalledOnce();
      expect(f.commitRebuild).toHaveBeenCalledOnce();
      expect(f.handoffs[0]).toContain('Continue implementing feature X');
      expect(f.row).toMatchObject({
        model: 'healthy-model',
        providerId: 'healthy-custom-conn',
        sdkSessionId: null,
        contextWindow: 200_000,
      });
    },
  );

  it.each(['local', 'owner'] as const)(
    'probes and rebuilds a zero-usage completed cold Pi task even when cached last live usage was placeholder 0 or small positive (%s)',
    async (entry) => {
      for (const cachedTokens of [0, 10_000]) {
        const f = setupDeletedCustomFixture({ contextTokens: 0, contextWindow: 500_000, targetWindow: 200_000 });
        rememberSessionLastLiveUsage(f.id, { contextTokens: cachedTokens, contextWindow: 500_000 });
        await expect(f.apply(entry === 'owner' ? { origin: 'owner', deviceLink: true } : {}))
          .resolves.toMatchObject({ deferred: false });
        expect(f.rehydrate).toHaveBeenCalledOnce();
        expect(f.commitRebuild).toHaveBeenCalledOnce();
        expect(f.row).toMatchObject({
          model: 'healthy-model',
          providerId: 'healthy-custom-conn',
          sdkSessionId: null,
          contextWindow: 200_000,
        });
      }
    },
  );

  it.each(['local', 'owner'] as const)(
    'returns MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN instead of suggesting the deleted previous model when target lacks a verified window (%s)',
    async (entry) => {
      const f = setupDeletedCustomFixture({ contextTokens: 50_000, targetWindow: null });
      await expect(f.apply(entry === 'owner' ? { origin: 'owner', deviceLink: true } : {}))
        .rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
      expect(f.commitRebuild).not.toHaveBeenCalled();
      expect(f.row.providerId).toBe('old-custom-conn');
    },
  );

  it('does not let an unverified session budget or confirmedContextWindow bypass strict target verification during recovery', async () => {
    const withBudget = setupDeletedCustomFixture({
      contextTokens: 50_000,
      targetWindow: null,
      targetWindowVerified: false,
      sessionBudget: 200_000,
    });
    await expect(withBudget.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(withBudget.row.providerId).toBe('old-custom-conn');

    const withConfirmed = setupDeletedCustomFixture({
      contextTokens: 50_000,
      targetWindow: null,
      targetWindowVerified: false,
    });
    await expect(withConfirmed.apply({ confirmedContextWindow: 200_000 }))
      .rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(withConfirmed.row.providerId).toBe('old-custom-conn');
  });

  it.each(['cc', 'codex'] as const)(
    'rebuilds a zero-usage completed %s task via persisted history when switching away from a deleted custom provider',
    async (agentKind) => {
      const f = setupDeletedCustomFixture({ agentKind, contextTokens: 0, contextWindow: 500_000, targetWindow: 200_000 });
      await expect(f.apply()).resolves.toMatchObject({ deferred: false });
      expect(f.commitRebuild).toHaveBeenCalledOnce();
      expect(f.handoffs[0]).toContain('Continue implementing feature X');
      expect(f.row).toMatchObject({
        model: 'healthy-model',
        providerId: 'healthy-custom-conn',
        sdkSessionId: null,
        contextWindow: 200_000,
      });
    },
  );

  it('rebuilds a cold Pi task switching away from a deleted legacy xAI custom connection', async () => {
    for (const contextTokens of [190_000, 0]) {
      const f = setupDeletedCustomFixture({
        currentProviderId: 'custom:xai',
        contextTokens,
        contextWindow: 500_000,
        targetWindow: 200_000,
      });
      await expect(f.apply()).resolves.toMatchObject({ deferred: false });
      expect(f.commitRebuild).toHaveBeenCalledOnce();
      expect(f.handoffs[0]).toContain('Continue implementing feature X');
      expect(f.row).toMatchObject({
        model: 'healthy-model',
        providerId: 'healthy-custom-conn',
        sdkSessionId: null,
        contextWindow: 200_000,
      });
    }
  });

  it.each([
    { entry: 'local' as const, contextTokens: 0, expectRebuild: true },
    { entry: 'owner' as const, contextTokens: 50_000, expectRebuild: false },
    { entry: 'owner' as const, contextTokens: 190_000, expectRebuild: true },
    { entry: 'owner' as const, contextTokens: 0, expectRebuild: true },
  ])(
    'recovers a live Pi task with rebuild preview when the previous custom provider was deleted ($entry, tokens=$contextTokens)',
    async ({ entry, contextTokens, expectRebuild }) => {
      const f = setupDeletedCustomFixture({
        agentKind: 'pi',
        liveSession: true,
        piPreviewAction: 'rebuild',
        contextTokens,
        contextWindow: 500_000,
        targetWindow: 200_000,
      });
      await expect(f.apply(entry === 'owner' ? { origin: 'owner', deviceLink: true } : {}))
        .resolves.toMatchObject({ deferred: false });
      expect(f.closeSession).toHaveBeenCalledOnce();
      expect(f.commitRebuild).toHaveBeenCalledTimes(expectRebuild ? 1 : 0);
      expect(f.row).toMatchObject({
        model: 'healthy-model',
        providerId: 'healthy-custom-conn',
        sdkSessionId: expectRebuild ? null : 'native-history-1',
      });
    },
  );

  it('keeps fail-closed refusal when old connection still exists, DB lookup fails, rehydration fails for another reason, or switch is non-user/remote/Orca/scoped', async () => {
    const stillExists = setupDeletedCustomFixture({ contextTokens: 190_000, customProviderStillStored: true });
    await expect(stillExists.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN' });

    const dbError = setupDeletedCustomFixture({ contextTokens: 190_000, customProviderLookupError: new Error('sqlite busy') });
    await expect(dbError.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN' });

    const workDirMissing = setupDeletedCustomFixture({
      contextTokens: 190_000,
      rehydrateError: new ColdPiRehydrationError('working-dir-missing', 'working directory missing'),
    });
    await expect(workDirMissing.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN' });

    const automaticSwitch = setupDeletedCustomFixture({ contextTokens: 190_000 });
    await expect(automaticSwitch.apply({ source: 'agent' })).rejects.toMatchObject({ code: 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN' });

    const configStaged = setupDeletedCustomFixture({ contextTokens: 190_000 });
    await expect(configStaged.apply({ configStaged: true })).rejects.toMatchObject({ code: 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN' });

    const agentRuntimeSource = setupDeletedCustomFixture({ contextTokens: 190_000 });
    await expect(agentRuntimeSource.apply({ runtimeSource: 'agent' })).rejects.toMatchObject({ code: 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN' });

    const remoteSsh = setupDeletedCustomFixture({ contextTokens: 190_000, remoteHostId: 'ssh-box' });
    await expect(remoteSsh.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });

    const orcaWorker = setupDeletedCustomFixture({ contextTokens: 190_000, orcaRole: 'worker' });
    await expect(orcaWorker.apply({ origin: 'owner', deviceLink: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    const scopedDeviceLink = setupDeletedCustomFixture({ contextTokens: 190_000 });
    await expect(scopedDeviceLink.apply({ origin: 'scoped', deviceLink: true })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });
});

describe('missing custom model recovery on explicit user switch (#25261)', () => {
  function setupRenamedCustomModelFixture(options: {
    agentKind?: 'pi' | 'cc' | 'codex';
    liveSession?: boolean;
    piPreviewAction?: 'hot' | 'refresh' | 'rebuild' | 'unavailable';
    contextTokens?: number | null;
    contextWindow?: number;
    liveContextWindow?: number;
    targetWindow?: number | null;
    targetWindowVerified?: boolean;
    targetProviderId?: string;
    oldModel?: string;
    liveGetContextUsage?: () => Promise<{ totalTokens: number }>;
    storedModels?: string[];
    customProviderConnected?: boolean;
    customProviderSuspended?: boolean;
    customProviderLookupError?: Error;
    rehydrateError?: unknown;
    remoteHostId?: string | null;
    orcaRole?: 'lead' | 'worker' | null;
  } = {}) {
    const dbAgentKind = options.agentKind ?? 'pi';
    const makerAgentKind = dbAgentKind === 'cc' ? 'claude-code' : dbAgentKind;
    const id = `renamed-custom-model-${Math.random().toString(36).slice(2, 10)}`;
    const providerId = 'custom-gateway';
    const oldModel = options.oldModel ?? 'deepseek-v4.1-flash-1214';
    const newModel = '百炼-deepseek-v4.1-flash-1214';
    const nextProviderId = options.targetProviderId ?? providerId;
    const targetWindow = options.targetWindow === undefined ? 128_000 : options.targetWindow;
    const row = {
      id,
      status: 'active',
      agentKind: dbAgentKind,
      model: oldModel,
      providerId,
      effort: '',
      fastMode: false,
      remoteHostId: options.remoteHostId ?? null,
      orcaRole: options.orcaRole ?? null,
      orcaRemoteLead: null as string | null,
      clearedAt: null as number | null,
      sdkSessionId: 'native-history-1' as string | null,
      contextTokens: options.contextTokens === undefined ? 0 : options.contextTokens,
      contextWindow: options.contextWindow ?? 200_000,
      lastTurnEndedAt: Date.now(),
      workingDir: '/tmp/renamed-custom-model-work',
      scheduledModelBaseline: null,
    };
    const activeCustomProvider: ProviderView = {
      id: providerId,
      name: 'Custom Gateway',
      source: 'user',
      auth: { method: 'apiKey' },
      connected: options.customProviderConnected ?? true,
      ...(options.customProviderSuspended ? { suspended: true } : {}),
      agents: [makerAgentKind],
      routing: { [makerAgentKind]: {} },
      models: {
        [makerAgentKind]: [
          {
            id: newModel,
            name: newModel,
            contextWindow: targetWindow ?? 0,
            ...(targetWindow && options.targetWindowVerified !== false ? { contextWindowVerified: true } : {}),
            efforts: [],
            defaultEffort: null,
            ...(makerAgentKind === 'pi' ? { piApi: 'openai-completions' as const } : {}),
          },
        ],
      },
    };
    const otherHealthyProvider: ProviderView = {
      id: 'healthy-other-custom',
      name: 'Healthy Other Custom',
      source: 'user',
      auth: { method: 'apiKey' },
      connected: true,
      agents: [makerAgentKind],
      routing: { [makerAgentKind]: {} },
      models: {
        [makerAgentKind]: [
          {
            id: newModel,
            name: newModel,
            contextWindow: targetWindow ?? 0,
            ...(targetWindow && options.targetWindowVerified !== false ? { contextWindowVerified: true } : {}),
            efforts: [],
            defaultEffort: null,
            ...(makerAgentKind === 'pi' ? { piApi: 'openai-completions' as const } : {}),
          },
        ],
      },
    };
    const providers = [activeCustomProvider, otherHealthyProvider];
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const closeSession = vi.fn(async () => { active = undefined; });
    let active = options.liveSession
      ? {
          id,
          agentKind: makerAgentKind,
          model: oldModel,
          isTurnRunning: () => false,
          getUsageSnapshot: () => ({
            contextTokens: row.contextTokens ?? 0,
            contextWindow: options.liveContextWindow ?? row.contextWindow,
          }),
          ...(options.liveGetContextUsage ? { getContextUsage: options.liveGetContextUsage } : {}),
          previewModelSwitch: vi.fn(async () => ({
            action: options.piPreviewAction ?? 'refresh',
            targetContextWindow: targetWindow,
            windowVerified: targetWindow !== null && options.targetWindowVerified !== false,
            reason: 'provider models updated',
          })),
          setModel: vi.fn(async (next: string) => { if (active) active.model = next; }),
          setEffort: vi.fn(async () => {}),
          setFastMode: vi.fn(async () => {}),
          getEffort: () => null,
          getFastMode: () => false,
        }
      : undefined;
    const rehydrate = vi.fn(async () => {
      throw options.rehydrateError ?? new ColdPiRehydrationError(
        'bootstrap-failed',
        `session ${id} bootstrap failed`,
        { cause: new PiByomModelAbsentError(providerId, oldModel, `BYOM provider '${providerId}' cannot serve model '${oldModel}'`) },
      );
    });
    const handoffs: string[] = [];
    const commitRebuild = vi.fn(async (_sid: string, handoff: string) => {
      row.sdkSessionId = null;
      row.contextTokens = 0;
      handoffs.push(handoff);
    });
    const rollover = createContextOverflowRollover({
      getSessionRow: async () => row,
      listMessages: async () => [{ role: 'user', content: 'Keep previous task context', clientId: 'u1', createdAt: 1 }],
      findLatestRebuildMeta: async () => null,
      getLiveSession: () => active as never,
      rehydrateColdPiRuntimeForWindowVerification: rehydrate,
      closeSession,
      drainPersistQueue: async () => {},
      commitRebuild,
      setPendingHandoff: vi.fn(),
      replayUserMessage: vi.fn(async () => ({ accepted: true })),
      withCloseSuppressed: async (_sid, fn) => fn(),
      log,
    });
    const pendingSwitches = createPendingAgentSwitchRegistry();
    const select = createHandleSetModel(() => ({
      maker: {
        getSession: () => active,
        getSessionMeta: async () => ({ id, agentKind: makerAgentKind, model: row.model }),
        closeSession,
        listActiveSessions: () => (active ? [active] : []),
        requiresCodexThreadHostTransfer: async () => false,
      },
      needsSubscriptionAccountHandoff: undefined,
      agentSwitchPending: pendingSwitches,
      broadcastSessionRuntimeProjection: vi.fn(async () => {}),
      assertReviewSettingsUnlocked: vi.fn(async () => {}),
      canApplyAutomaticRuntimeSelection: () => true,
      applyAgentDeviceRuntimeSelection: vi.fn(),
      assertModelRouteUsable: vi.fn(async () => undefined),
      agentSwitchDeps: {},
      resolvePendingRuntimeAxisPatch: vi.fn(async (_sid, patch) => patch),
      rehydrateColdPiRuntimeForWindowVerification: rehydrate,
      updateScheduledPreference: vi.fn(async () => {}),
      reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
      log,
      localModelWindowSwitchErrorCode: (code: string) => (isDeviceLinkInvoke() ? 'PRECONDITION_FAILED' : code),
      wakeSessionInputAfterCredentialSwitch: vi.fn(),
      pendingCredentialSwitchHolder: null,
      clearPendingCredentialSwitchForSession: vi.fn(),
      isSessionInTurn: () => false,
      contextOverflowRolloverHolder: rollover,
      getPendingCredentialSwitchTarget: () => undefined,
      captureSharedTaskSettingGuard: () => createSharedTaskSettingGuard(undefined, id, { admitted: false }),
      registerPendingCredentialSwitchForSession: vi.fn(async () => {}),
      agentInputCoordinatorHolder: null,
      getSessionDbAgentKind: () => dbAgentKind,
      broadcastSessionPatched: vi.fn(),
      persistSessionFields: async (_sid: string, patch: Record<string, unknown>) => { Object.assign(row, patch); },
      markRemoteSettingPersistedInsideHandler: vi.fn(),
      getDesktopProviderService: () => ({ listProviders: async () => providers }),
      resolveConfiguredContextWindow: (
        _catalog: unknown, _kind: string, pid: string | null, modelId: string,
        _budget?: number | null, verification?: 'required',
      ) => {
        if (pid !== nextProviderId || modelId !== newModel) return null;
        if (options.targetWindowVerified === false) {
          return verification === 'required' ? null : targetWindow;
        }
        return targetWindow;
      },
      readStoredSessionContextWindowBudget: async () => null,
      listSshCodexProviders: async () => [],
      getCodexProxyAuthInjectionState: () => null,
      recordSessionContextSnapshot: vi.fn(async () => {}),
    } as unknown as SessionRuntimeSelectionPorts));
    const storedModels = options.storedModels ?? [newModel];
    setCurrentDbClient({
      drizzle: {
        select: () => ({
          from: (table: unknown) => ({
            where: () => ({
              orderBy: () => ({ limit: async () => [] }),
              limit: async () => [row],
              get: async () => {
                if (table === customProviders) {
                  if (options.customProviderLookupError) throw options.customProviderLookupError;
                  return {
                    id: providerId,
                    name: 'Custom Gateway',
                    runtimes: JSON.stringify({
                      [makerAgentKind]: {
                        baseUrl: 'https://gw.example.invalid/v1',
                        models: storedModels.map(modelId => ({ id: modelId, name: modelId })),
                      },
                    }),
                    auth: null,
                    sortOrder: 0,
                    createdAt: 1,
                    updatedAt: 1,
                  };
                }
                return row;
              },
            }),
          }),
        }),
      },
    } as never, 'fixture-owner');
    setSessionProvider(id, providerId);
    return {
      id,
      row,
      rehydrate,
      commitRebuild,
      handoffs,
      closeSession,
      apply: (opts: {
        source?: 'user' | 'agent' | 'fallback';
        configStaged?: boolean;
        runtimeSource?: 'agent';
        origin?: 'owner' | 'scoped';
        deviceLink?: boolean;
        applyingUserSelectionOnSend?: boolean;
      } = {}) => {
        const run = () => select(id, newModel, nextProviderId, undefined, undefined, {
          source: opts.source ?? 'user',
          applyingUserSelectionOnSend: opts.applyingUserSelectionOnSend ?? true,
          ...(opts.configStaged ? { configStaged: true } : {}),
          ...(opts.runtimeSource ? { runtimeSource: opts.runtimeSource } : {}),
          ...(opts.origin ? { deviceLinkModelSelectionOrigin: opts.origin } : {}),
        });
        return opts.deviceLink
          ? runDeviceLinkInvokeContext({
              channel: 'maker:set-model',
              controllerId: 'phone-1',
              modelSelectionOrigin: opts.origin,
            } as never, run)
          : run();
      },
    };
  }

  it.each([
    { entry: 'local' as const, targetProviderId: 'custom-gateway' },
    { entry: 'owner' as const, targetProviderId: 'custom-gateway' },
    { entry: 'local' as const, targetProviderId: 'healthy-other-custom' },
  ])(
    'rebuilds via persisted history when switching a cold Pi task away from a renamed model ($entry -> $targetProviderId)',
    async ({ entry, targetProviderId }) => {
      const f = setupRenamedCustomModelFixture({ contextTokens: 0, targetProviderId });
      await expect(f.apply(entry === 'owner' ? { origin: 'owner', deviceLink: true } : {}))
        .resolves.toMatchObject({ deferred: false });
      expect(f.rehydrate).toHaveBeenCalledOnce();
      expect(f.commitRebuild).toHaveBeenCalledOnce();
      expect(f.handoffs[0]).toContain('Keep previous task context');
      expect(f.row).toMatchObject({
        model: '百炼-deepseek-v4.1-flash-1214',
        providerId: targetProviderId,
        sdkSessionId: null,
        contextWindow: 128_000,
      });
    },
  );

  it.each([
    { entry: 'local' as const, piPreviewAction: 'refresh' as const },
    { entry: 'local' as const, piPreviewAction: 'hot' as const },
    { entry: 'local' as const, piPreviewAction: 'rebuild' as const },
    { entry: 'owner' as const, piPreviewAction: 'refresh' as const },
    { entry: 'owner' as const, piPreviewAction: 'rebuild' as const },
  ])(
    'recovers a live zero-usage Pi task switching to a renamed model on the same custom provider ($entry, preview=$piPreviewAction)',
    async ({ entry, piPreviewAction }) => {
      const f = setupRenamedCustomModelFixture({
        liveSession: true,
        piPreviewAction,
        contextTokens: 0,
        contextWindow: 200_000,
        targetWindow: 128_000,
      });
      await expect(f.apply(entry === 'owner' ? { origin: 'owner', deviceLink: true } : {}))
        .resolves.toMatchObject({ deferred: false });
      expect(f.closeSession).toHaveBeenCalledOnce();
      expect(f.commitRebuild).toHaveBeenCalledOnce();
      expect(f.row).toMatchObject({
        model: '百炼-deepseek-v4.1-flash-1214',
        providerId: 'custom-gateway',
        sdkSessionId: null,
        contextWindow: 128_000,
      });
    },
  );

  it.each(['cc', 'codex'] as const)(
    'rebuilds a zero-usage completed %s task when switching away from a removed custom model',
    async (agentKind) => {
      const f = setupRenamedCustomModelFixture({ agentKind, contextTokens: 0, contextWindow: 200_000, targetWindow: 128_000 });
      await expect(f.apply()).resolves.toMatchObject({ deferred: false });
      expect(f.commitRebuild).toHaveBeenCalledOnce();
      expect(f.row).toMatchObject({
        model: '百炼-deepseek-v4.1-flash-1214',
        providerId: 'custom-gateway',
        sdkSessionId: null,
        contextWindow: 128_000,
      });
    },
  );

  it('rejects unverified target windows, owner unknown usage with non-misleading guidance, and fail-closed boundaries', async () => {
    const unverifiedTarget = setupRenamedCustomModelFixture({ contextTokens: 0, targetWindow: null });
    await expect(unverifiedTarget.apply()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(unverifiedTarget.row.model).toBe('deepseek-v4.1-flash-1214');

    const ownerNullUsage = setupRenamedCustomModelFixture({ contextTokens: null, targetWindow: 128_000 });
    await expect(ownerNullUsage.apply({ origin: 'owner', deviceLink: true })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringMatching(/Choose an available model with a known context window/),
    });
    expect(ownerNullUsage.row.model).toBe('deepseek-v4.1-flash-1214');

    const stillStoredInDb = setupRenamedCustomModelFixture({
      contextTokens: 0,
      storedModels: ['deepseek-v4.1-flash-1214', '百炼-deepseek-v4.1-flash-1214'],
    });
    await expect(stillStoredInDb.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });

    const dbError = setupRenamedCustomModelFixture({
      contextTokens: 0,
      customProviderLookupError: new Error('sqlite busy'),
    });
    await expect(dbError.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });

    const disconnected = setupRenamedCustomModelFixture({ contextTokens: 0, customProviderConnected: false });
    await expect(disconnected.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });

    const suspended = setupRenamedCustomModelFixture({ contextTokens: 0, customProviderSuspended: true });
    await expect(suspended.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });

    const configStaged = setupRenamedCustomModelFixture({ contextTokens: 0 });
    await expect(configStaged.apply({ configStaged: true })).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });

    const agentSource = setupRenamedCustomModelFixture({ contextTokens: 0 });
    await expect(agentSource.apply({ source: 'agent' })).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });

    const agentRuntimeSource = setupRenamedCustomModelFixture({ contextTokens: 0 });
    await expect(agentRuntimeSource.apply({ runtimeSource: 'agent' })).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
  });

  it('rebuilds a live zero-usage Pi task on send when preview is rebuild even if getContextUsage reports small positive tokens', async () => {
    const getContextUsage = vi.fn(async () => ({ totalTokens: 1_200 }));
    const f = setupRenamedCustomModelFixture({
      liveSession: true,
      piPreviewAction: 'rebuild',
      contextTokens: 0,
      contextWindow: 200_000,
      targetWindow: 128_000,
      liveGetContextUsage: getContextUsage,
    });
    await expect(f.apply({ applyingUserSelectionOnSend: true })).resolves.toMatchObject({ deferred: false });
    expect(getContextUsage).not.toHaveBeenCalled();
    expect(f.closeSession).toHaveBeenCalledOnce();
    expect(f.commitRebuild).toHaveBeenCalledOnce();
    expect(f.row).toMatchObject({
      model: '百炼-deepseek-v4.1-flash-1214',
      providerId: 'custom-gateway',
      sdkSessionId: null,
      contextWindow: 128_000,
    });
  });

  it('keeps fail-closed refusal for Claude Code [1m] suffix when bare model ID is still saved on the custom provider', async () => {
    const f = setupRenamedCustomModelFixture({
      agentKind: 'cc',
      oldModel: 'glm-5.3[1m]',
      storedModels: ['glm-5.3', '百炼-deepseek-v4.1-flash-1214'],
      contextTokens: 0,
      contextWindow: 200_000,
      targetWindow: 128_000,
    });
    await expect(f.apply()).rejects.toMatchObject({ code: 'MODEL_CONTEXT_USAGE_UNKNOWN' });
    expect(f.commitRebuild).not.toHaveBeenCalled();
    expect(f.row.model).toBe('glm-5.3[1m]');
  });
});
