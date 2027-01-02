import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { AgentKind, Effort, EngineKind, Maker, Session } from '@cindy/maker-core';
import { effectiveSourceIdForModel, type Catalog, type ProviderView } from '@cindy/model-providers';
import { captureMessageDispatchRoute } from '@cindy/maker-shared/message-source';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { dbToMakerEngineKind } from '../../../desktop/src/shared/agentKindConversion.js';
import {
  applyPendingAgentSwitchIfIdle,
  capturePendingAgentSwitchForClear,
  clearPendingAgentSwitchIfUnchanged,
  createPendingAgentSwitchRegistry,
  performSessionAgentSwitch,
  prepareCleanSafetyRebuildForSession,
  projectPendingAgentSwitchIntent,
  projectPendingModelGroupTarget,
  isUserPendingAgentSwitchIntent,
  settleSystemRouteSwitchIntent,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../../../desktop/src/main/maker-ipc/sessionAgentSwitchHandler.ts';
import {
  createSwitchedSessionBootstrap,
  createAgentSwitchBoundaryInsert,
  createAgentSwitchDbApply,
  createRememberThinkingIntent,
  readAgentSwitchSessionRow,
} from '../../../desktop/src/main/maker-ipc/agentSwitchDepsCore.ts';
import {
  applyAgentSwitchResumeFallbackAtomicallyWithPorts,
  applyAgentSwitchToSessionRowWithPorts,
  type AgentSwitchFallbackPorts,
  findParkedEngineSession,
  rebroadcastAgentSwitchBoundaryWith,
} from '../../../desktop/src/main/localDb/agentSwitchRows.ts';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { guardHostGroupRelocationCommit, hostGroupRelocationCommit } from './group-relocation-commit.ts';
import { readAgentHandoffHistoryPage } from '../../../desktop/src/main/localDb/agentHandoffHistory.ts';
import { listBotRecallSessionIds } from '../../../desktop/src/main/localDb/botHistoryScope.ts';
import { readContextRecoverySessionWithPorts } from '../../../desktop/src/main/maker-ipc/contextRecoveryAssembly.ts';
import { botProfiles, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import {
  createHandleSetModel,
  refreshPiModelSettingsUnderLock,
  piModelSelectionUnderLockOptions,
  type InternalRuntimeSelectionOptions,
  type SessionRuntimeSelectionPorts,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeSelectionApply.ts';
import { createAgentDeviceRuntimeSelection } from '../../../desktop/src/main/maker-ipc/agentDeviceRuntimeSelection.js';
import { resolveProviderShareClientBudget } from '../../../desktop/src/main/maker-host/sessionContextBudgetCore.js';
import { resolveDeviceHandoffWindow } from '../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { assertNoProviderGroupBinding, isDeviceAgentTask } from './send-preflight.js';
import { REMOTE_EXECUTION_UNSUPPORTED, remoteTargetKindOf, throwRemoteTargetUnavailable } from './remoteTargetCore.js';
import { storedSessionOptions } from './input-queue.mjs';
import { activeHostSubscriptionAccounts } from './subscriptionAccountsCore.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import type { HostAgentLocation } from './agent-location.js';
import {
  isProvablyStaleLocalProviderGroupBinding,
  type ProviderGroupBindingClear,
} from './wave4/providerGroup/bindingClearCore.js';
import {
  createCanApplyAutomaticRuntimeSelection,
  createReadSessionRuntimeProfiles,
  createRecoverRenamedSessionModelOnSend,
  createSelectSameAgentModel,
  readAcpSessionRuntimeProfiles,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeSelectionLanding.ts';
import {
  createApplyPiPendingSelection,
  createPendingCredentialSwitchRouteReader,
  createPendingCredentialSwitchService,
} from '../../../desktop/src/main/maker-ipc/pendingCredentialSwitchAssembly.ts';
import {
  clearPendingCredentialSwitchWith,
  getPendingCredentialSwitchTargetWith,
  registerPendingCredentialSwitchWith,
  wakeSessionInputAfterCredentialSwitchWith,
  type PendingCredentialSwitchAccessPorts,
} from '../../../desktop/src/main/maker-ipc/pendingCredentialSwitchAccess.ts';
import { createColdPiRehydrationBinding } from '../../../desktop/src/main/maker-ipc/coldPiRehydrationBinding.ts';
import { createBotPermissionSync } from '../../../desktop/src/main/maker-ipc/botPermissionSyncCore.ts';
import {
  commitSessionPermissionModeWith,
  createSetSessionPermissionMode,
  createSetSessionPlanMode,
  persistAgentPlanModeChangeWith,
} from '../../../desktop/src/main/maker-ipc/sessionPermissionSettings.ts';
import { projectDeferredCredentialSwitchIntent } from '../../../desktop/src/main/maker-ipc/pendingCredentialSwitch.ts';
import { createDeferredRestartQueueGate } from '../../../desktop/src/main/maker-ipc/deferredRestartQueueWiring.ts';
import {
  createRecoverRemoteRuntimeAxisPersistence,
  createSetSessionEffort,
  createSetSessionFastMode,
  createSetSessionThinkingEnabled,
  createStagePendingUserRuntimeAxis,
  createUpdateSavedScheduledAxis,
  type ReadUsableAgentDeviceProviders,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeAxisSettings.ts';
import { createSubscriptionFastPolicies } from '../../../desktop/src/main/maker-host/subscriptionFastPolicyCore.ts';
import { directoryGrantsForRuntime } from '../../../desktop/src/main/maker-ipc/extraDirsValidator.ts';
import { setPendingCredentialSwitchReader } from '../../../desktop/src/main/maker-host/provider-route.ts';
import type { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.desktop.ts';
import {
  createRetargetScheduledBaseline,
  createRetireScheduledBaseline,
  createSessionRuntimeCleanup,
  createSessionRuntimeProjection,
  createSessionRuntimeProjector,
  createUpdateScheduledPreference,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeProjection.ts';
import { setSessionRuntimeProjector, type SessionRuntimeProjector } from '../../../desktop/src/main/localDb/mapper.ts';
import { setSessionRuntimeCleanup } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.ts';
import { createResolvePendingRuntimeAxisPatch } from '../../../desktop/src/main/maker-ipc/pendingRuntimeAxisPatch.ts';
import { assertModelRouteUsableWith } from '../../../desktop/src/main/maker-ipc/modelRouteAdmission.ts';
import {
  pinExclusiveSessionProviderWithProviders,
  resolveLenientSessionRouteWithProviders,
  verdictForModelRouteWithProviders,
} from '../../../desktop/src/main/maker-host/model-route-guard-catalog.ts';
import { createLocalRouteAdmission } from '../../../desktop/src/main/maker-ipc/localRouteAdmission.ts';
import { hostManagedLocalModelNotReady, type HostManagedModelPreflight } from './pi-native-providers.ts';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.ts';
import {
  createSessionModelChoiceStore,
  finalizeAppliedSessionModelChoice,
  parseSessionModelChoice,
  type StoredSessionModelChoice,
} from '../../../desktop/src/main/localDb/sessionModelChoice.ts';
import { getSessionRowSnapshot, readSessionSource } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import {
  captureSessionRuntimeControlOwnerEpoch,
  sessionRuntimeControlOwnerEpochMatches,
  clearOwnerScopedSessionRuntimeSelection,
  sessionRuntimeControlOwnerEpochMatches,
  getPendingSessionRuntimeMutation,
  getSessionRuntimeControlSnapshot,
  isPendingSessionRuntimeRouteExplicit,
  recordUserSessionRuntimeMutation,
  startSessionRuntimeFallbackTurn,
  type SessionRuntimeProfile,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { createSharedTaskSettingGuard } from '../../../desktop/src/main/maker-ipc/sharedTaskSetting.ts';
import { providerGroupSessionSwitch } from './wave4/providerGroup/relocateSourceCore.js';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { withRehydrateCloseSuppressed } from '../../../desktop/src/main/maker-host/rehydrateCloseSuppression.ts';
import { clearSessionProvider, getSessionProvider, hasSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { getActiveAppSession, isAppSessionBoundaryPending, setAppSessionCommitBoundaryHook } from '../../../desktop/src/main/appSessionState.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { applyWithVerifiedModelWindow } from '../../../desktop/src/shared/runtimeModelSwitchGate.js';
import type { ImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.js';
import { markImSessionManualRouteOverride } from '../../../desktop/src/main/im/shared/manualRouteOverride.js';
import * as broadcastTap from '../../../desktop/src/main/device-link/broadcast-tap.js';
import type { Logger } from '../../../desktop/src/main/logger.ts';
import { recordHostContextSnapshot } from './context-usage.ts';
import { rememberSessionLastLiveUsage } from '../../../desktop/src/main/maker-ipc/sessionLastLiveUsage.ts';
import { createSessionContextWindowBudgetReconcile, type SessionContextWindowBudgetReconcilePorts } from '../../../desktop/src/main/maker-ipc/sessionContextWindowBudgetReconcile.js';
import { appliedContextWindowBudgets, pendingSessionContextWindowBudgetReconciles } from '../../../desktop/src/main/maker-ipc/sessionContextWindowBudgetState.js';
import { createSessionRuntimeFallback } from '../../../desktop/src/main/maker-ipc/sessionRuntimeFallback.ts';
import { createChannelModelGroupOverloadFallback } from '../../../desktop/src/main/maker-ipc/channelModelGroupFallback.ts';
import { hasExplicitSessionTaskModel } from '../../../desktop/src/main/maker-ipc/botDelegationHistory.ts';
import { COMPANION_SESSION_IDS_LIMIT, type AgentHandoffPendingRegistry } from '../../../desktop/src/main/maker-ipc/agentHandoff.ts';
import { createSessionRuntimeFallbackSettingsFile } from '../../../desktop/src/main/maker-host/sessionRuntimeFallbackSettingsCore.ts';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createPendingSessionRuntimeControlSettlement } from '../../../desktop/src/main/maker-ipc/pendingSessionRuntimeControlSettlement.ts';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { publishAgentEvent } from './turn-executor.mjs';
import { createHostTurnSettlement } from './turn-settlement.ts';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getSessionEffort, getSessionFastMode, setSessionEffort as restoreEffort, setSessionFastMode as restoreFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
import { readRuntimePluginSettings } from '../../../desktop/src/main/maker-host/runtime-plugin-settings.js';
import { RuntimePluginControlError } from '../../../desktop/src/main/cindy-brain/runtimeControl.js';
import {
  closeRejectedRuntimeAndRestoreControlStores,
  refreshActiveModelContextSettings,
} from '../../../desktop/src/main/maker-ipc/runtimeSetModel.js';
import { expandMergedSources, findModelGroupRoute, modelGroupCandidateAccountId, modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.js';
import { readSessionBoundPluginEngineAccount } from '../../../desktop/src/main/plugin-engine-accounts/runtime.js';
import {
  clearSessionSubscriptionAccount,
  hasConflictingSessionSubscriptionAccounts,
  readSessionBoundSubscriptionAccount,
} from '../../../desktop/src/main/subscription-accounts/taskAccount.js';
import { resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../../desktop/src/shared/scheduledModelBaseline.js';
import {
  createScheduledModelSelectionResolver,
  resolveScheduledModelSelection,
  type ScheduledModelSelection,
} from '../../../desktop/src/main/maker-ipc/scheduledModelSelection.js';
import { createSameEngineModelChoicePreparer, createScheduledModelBaselineStore } from '../../../desktop/src/main/maker-ipc/scheduledModelBaselineStore.js';
import { createScheduledTaskAccounts } from '../../../desktop/src/main/maker-ipc/scheduledTaskAccounts.js';
import { applyScheduledRuntimeModelSelection } from '../../../desktop/src/main/maker-ipc/scheduledRuntimeModelSelection.js';
import { createScheduledBoundModel } from './scheduledBoundModelCore.js';
import { readHostModelGroupNativeAccount, readHostModelGroupTaskAccount } from './model-groups.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { isLocalWorkerAcpExit, workerModelGroupRouteAxes } from '../../../desktop/src/main/maker-ipc/sessionRuntimeHarnessSelection.js';
import { persistAppliedModelGroupBinding } from '../../../desktop/src/main/model-groups/sessionBindings.js';
import { getModelGroupStartBridge } from '../../../desktop/src/main/model-groups/startBridge.js';
import { createKeepSessionTaskChoice, createSessionControlRuntimeWriter } from '../../../desktop/src/main/maker-ipc/sessionControlRuntimeWriter.js';
import { shouldApplyExclusiveProviderRerouteLive } from '../../../desktop/src/main/maker-host/model-route-guard-catalog.js';
import { admitLocalPluginEngineSwitchTarget } from '../../../desktop/src/main/maker-ipc/pluginEngineLocalAdmission.js';
import { listPluginEngineViews } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { getPluginEngineHandoffWindow, getPluginEngineResumeSupport } from '../../../desktop/src/main/maker-host/pluginEngineModelCache.js';
import { isPluginEngineEffort, pluginEngineKeyFromProviderId } from '../../../desktop/src/shared/pluginEngines.js';
import type { GhostModelRoute } from '../../../desktop/src/shared/ghost.js';
import type { ModelGroupSessionBindingView } from '../../../desktop/src/shared/modelGroups.js';
import { getDeviceLinkInvokeContext, runOutsideDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { makerToDbEngineKind } from '../../../desktop/src/shared/agentKindConversion.js';
import { modelGroupCooldownTrigger, modelGroupFailureCooldown, recordModelGroupCandidateFailure } from '../../../desktop/src/main/maker-ipc/botCandidateRecovery.js';
import {
  recoverScheduledGroupBeforeSend,
  runModelGroupBeforeSend,
  type ScheduledGroupRecovery,
  type RunModelGroupBeforeSendPorts,
  type RunModelGroupBeforeSendSessionRow,
} from '../../../desktop/src/main/model-groups/applyTurnRouting.js';
import { bindModelGroupSession, markModelGroupSessionTaskEffort, peekModelGroupSessionBinding, targetMatchesPickedKey } from '../../../desktop/src/main/model-groups/sessionBindings.js';
import { reconcileAlignmentOptions, reconcileScheduledBindingTarget, recoverScheduledCommittedBinding } from '../../../desktop/src/main/model-groups/scheduledBindingRecovery.js';
import { readModelGroupsConfigForSelected } from '../../../desktop/src/main/model-groups/store.js';
import { recordRouteSourceFailure } from '../../../desktop/src/main/model-groups/sourceCooldown.js';
import { explicitPorts } from './explicit-ports.ts';
import { assertRequestCurrent } from './profile-hold.ts';

interface HostPendingSwitchOptions {
  signal?: AbortSignal;
  scheduled?: boolean;
  clientId?: string;
  retryClientId?: string;
  nextInputChars?: number;
  hasImages?: boolean;
  autoResume?: boolean;
  cleanSafetyRebuild?: {
    retryClientId?: string;
    refusedTurnClientId?: string;
    onlyIfTrailingRefusal?: boolean;
  };
  expectedPiModel?: string;
  assertPreparationCurrent?: () => void;
  assertRouteCurrent?: () => void;
  routeLockHeld?: true;
}

export interface HostRuntimeSelectionDeps {
  nativeHistoryRelocation?(): import('./wave4/nativeHistoryRelocateCore.js').HostNativeHistoryRelocation['relocate'] | undefined;
  llamaCppPreflight?: HostManagedModelPreflight;
  agentLocation?: HostAgentLocation;
  describeAgentDevice?(agentDeviceId: string | null): string | null;
  getMaker(): Maker;
  getMakerIfReady(): Maker | null;
  publish(event: Record<string, unknown>): void;
  readOwnerStamp?(): HostIpcOwnerStamp | undefined;
  cancelWorktreeProvisioning?(sessionId: string): void;
  createDbMessage(
    sessionId: string,
    body: Record<string, unknown>,
    opts?: { assertCommit?: () => void; shouldBroadcast?: () => boolean },
  ): Promise<unknown>;
  pendingHandoff: {
    set(
      sessionId: string,
      handoff: string,
      expectedGeneration?: number,
      replay?: Parameters<AgentHandoffPendingRegistry['set']>[3],
      opts?: Parameters<AgentHandoffPendingRegistry['set']>[4],
    ): void;
    readGeneration(sessionId: string): number;
    peek?(sessionId: string, retryClientId?: string): Promise<string | null>;
    hasCleanSafetyRebuild?(sessionId: string): boolean;
    reload(sessionId: string): void;
  };
  listProviderViews(): Promise<ProviderView[]>;
  getSshCodex?(): { listProviders(hostId: string): Promise<ProviderView[]> } | undefined;
  userDataDir: string;
  resolveConfiguredContextWindow: SessionRuntimeSelectionPorts['resolveConfiguredContextWindow'];
  readStoredSessionContextWindowBudget: SessionRuntimeSelectionPorts['readStoredSessionContextWindowBudget'];
  contextWindowBudgetChangesEffectiveWindow: SessionContextWindowBudgetReconcilePorts['contextWindowBudgetChangesEffectiveWindow'];
  getContextWindowCatalog?(): Pick<Catalog, 'providers'>;
  codexProxyAuthInjectionState(): ReturnType<SessionRuntimeSelectionPorts['getCodexProxyAuthInjectionState']>;
  inputQueue: {
    contextRecoveryRollover(): SessionRuntimeSelectionPorts['contextOverflowRolloverHolder'];
    sessionDbAgentKind(sessionId: string): 'cc' | 'codex' | 'pi' | null;
    recordRuntimeControlError(sessionId: string, data: { message: string; reason: string }): void;
    isTurnRunning(sessionId: string): boolean;
    canSettleTurnControls(): boolean;
    isHeldForDesktop(): boolean;
    profileRouteStartupSignal(): AbortSignal;
    retryTurnSettlement(sessionId: string): void;
    accountSelectionReplay: AgentInputCoordinator['accountSelectionReplay'];
    scheduledQuotaOrigin: AgentInputCoordinator['scheduledQuotaOrigin'];
    wakeSession: AgentInputCoordinator['wakeSession'];
    refreshQueuedRoute: AgentInputCoordinator['refreshQueuedRoute'];
    cancelUsageLimitWait(sessionId: string): void;
    cancelDeferredQuietArchive(sessionId: string): void;
    discardWorkingDirectoryRecovery(sessionId: string): void;
    onSessionArchived?(sessionId: string): void;
    startPorts(): HostRuntimeStartPorts;
  };
  readProviderGroupBinding: Parameters<typeof createSubscriptionFastPolicies>[0]['readProviderGroupBinding'];
  readProviderGroup: Parameters<typeof createSubscriptionFastPolicies>[0]['readProviderGroup'];
  clearProviderGroupBinding?: ProviderGroupBindingClear;
  modelGroups?: {
    projectBinding(
      sessionId: string,
      target: { agentKind?: string | null; providerId?: string | null; model?: string | null; agentDeviceId?: string | null; sdkSessionId?: string | null },
    ): ModelGroupSessionBindingView | null;
    isChannelBoundSourceDisabled?(sessionId: string): Promise<boolean>;
    readAutoSwitchMode?(sessionId: string): Promise<'enabled' | 'disabled' | null>;
    readFallbackCandidate: NonNullable<Parameters<typeof createSessionRuntimeFallback<Session>>[0]['readModelGroupFallbackCandidate']>;
    readBeforeSendSessionRow(sessionId: string): Promise<RunModelGroupBeforeSendSessionRow | null>;
    evaluateTurnRouting: RunModelGroupBeforeSendPorts['evaluateTurnRouting'];
    describeTurnSwitchCause: NonNullable<RunModelGroupBeforeSendPorts['describeCause']>;
    commitTurnRoutePick: RunModelGroupBeforeSendPorts['commitRoutePick'];
  };
  log: Logger;
}

export const HOST_RUNTIME_SELECTION_QUEUE_MEMBERS = [
  'contextRecoveryRollover', 'sessionDbAgentKind', 'isTurnRunning', 'wakeSession', 'refreshQueuedRoute',
  'cancelUsageLimitWait', 'cancelDeferredQuietArchive', 'discardWorkingDirectoryRecovery', 'onSessionArchived', 'startPorts', 'recordRuntimeControlError', 'canSettleTurnControls', 'retryTurnSettlement', 'isHeldForDesktop',
  'profileRouteStartupSignal', 'accountSelectionReplay', 'scheduledQuotaOrigin',
] as const satisfies readonly (keyof HostRuntimeSelectionDeps['inputQueue'])[];
type UnlistedQueueMembers = Exclude<keyof HostRuntimeSelectionDeps['inputQueue'], typeof HOST_RUNTIME_SELECTION_QUEUE_MEMBERS[number]>;
const everyQueueMemberListed: [UnlistedQueueMembers] extends [never] ? true : never = true;
void everyQueueMemberListed;
export const HOST_RUNTIME_START_PORTS = [
  'buildCreateOptsWithStderr', 'checkWorkDirExists', 'synthesizeOrcaVendorOptionsFromDb', 'readSessionExtraDirsFromDb',
  'readSessionWritableDirsFromDb', 'ensureRemoteReadyForSessionStart', 'bootstrapSession', 'broadcastSessionCreated',
] as const satisfies readonly (keyof HostRuntimeStartPorts)[];
type UnlistedStartPorts = Exclude<keyof HostRuntimeStartPorts, typeof HOST_RUNTIME_START_PORTS[number]>;
const everyStartPortListed: [UnlistedStartPorts] extends [never] ? true : never = true;
void everyStartPortListed;

export interface HostRuntimeStartPorts {
  buildCreateOptsWithStderr<O extends object>(opts: O): O & { remoteHostId?: string | null };
  checkWorkDirExists(
    sessionId: string,
    workingDir: string | undefined,
    agentKind: string,
    remoteHostId: string | null | undefined,
    options?: {
      suppressMissingBroadcast?: boolean;
      allowMissingRecovery?: boolean;
      preferFallbackOnMissing?: boolean;
      assertWritable?: () => void;
    },
  ): Promise<boolean>;
  synthesizeOrcaVendorOptionsFromDb(sessionId: string, opts: object): Promise<unknown>;
  readSessionExtraDirsFromDb(sessionId: string): Promise<string[]>;
  readSessionWritableDirsFromDb(sessionId: string): Promise<string[]>;
  ensureRemoteReadyForSessionStart(params: { createOpts?: unknown }): Promise<unknown>;
  bootstrapSession(opts: object, assertAccess?: () => void, nativeHistoryResume?: boolean, routeStartupSignal?: AbortSignal): Promise<{ session: Session }>;
  broadcastSessionCreated(sessionId: string): void;
}

type OwnerScope = ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null;

export function createHostRuntimeSelection(deps: HostRuntimeSelectionDeps) {
  const maker = () => deps.getMaker();
  const choiceScope = () => {
    const db = getCurrentDbClientSnapshot();
    return db && db.userId === getActiveAppSession().dataOwnerId && !isAppSessionBoundaryPending()
      ? `${activeOwnerScopeKey()}:${db.clientEpoch}` : null;
  };
  const modelChoices = createSessionModelChoiceStore(() => {
    if (!choiceScope() || deps.inputQueue.isHeldForDesktop()) {
      throwIpcError('PRECONDITION_FAILED', 'The Host cannot access the current model choice');
    }
    return getDbClient();
  });
  const settleAppliedModelChoice = async (
    sessionId: string,
    knownChoice?: StoredSessionModelChoice,
    assertCurrent?: () => void,
  ) => {
    const owner = captureSessionRuntimeControlOwnerEpoch();
    await finalizeAppliedSessionModelChoice(modelChoices, sessionId, binding => {
      if (!sessionRuntimeControlOwnerEpochMatches(owner)) {
        throwIpcError('PRECONDITION_FAILED', 'Host account changed while applying the route');
      }
      assertCurrent?.();
      persistAppliedModelGroupBinding(sessionId, binding);
    }, knownChoice);
  };
  const pendingSwitches = createPendingAgentSwitchRegistry({
    ...modelChoices,
    limitToLocalModels: task => task.source === 'desktop' && !task.orcaRole && !task.scheduledModelBaseline,
    scopeKey: choiceScope,
    async read(id) {
      const saved = await modelChoices.read(id);
      if (saved?.choice.kind === 'applied') return saved;
      if (saved?.choice.kind !== 'manual') return null;
      const { intent } = saved.choice;
      return intent.sameAgentSelection && intent.targetAgentDeviceId === null && !intent.runtimeSource ? saved : null;
    },
  });
  const restoreIntent = async (sessionId: string) => {
    const current = captureRouteOwner();
    const signal = deps.inputQueue.profileRouteStartupSignal();
    await pendingSwitches.restore?.(sessionId);
    signal.throwIfAborted();
    if (!current() || isAppSessionBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'Host account changed');
  };
  const projectIntent = (sessionId: string) =>
    projectPendingAgentSwitchIntent(pendingSwitches.get(sessionId)) ?? projectCredentialSwitch(sessionId);
  const imVendorOptions = new Set<(id: string) => Record<string, unknown> | undefined>();
  const settlement: ReturnType<typeof createHostTurnSettlement> = createHostTurnSettlement({
    open: () => deps.inputQueue.canSettleTurnControls(),
    busy: id => deps.inputQueue.isTurnRunning(id) || maker().getSession(id)?.isTurnRunning() === true,
    retry: id => deps.inputQueue.retryTurnSettlement(id),
    credentials: () => pendingCredentialSwitchService,
    applyControl: id => settleRuntimeControl(id, 'host-turn-settled'),
    onControlError: (sessionId, error) => deps.log.warn('runtime settlement delivery failed', { sessionId, error }),
  });
  const captureOwnerScope = (): OwnerScope => broadcastTap.captureDataOwnerBroadcastScope?.() ?? null;
  const isOwnerScopeCurrent = (scope: OwnerScope) =>
    scope === null || broadcastTap.isDataOwnerBroadcastScopeCurrent?.(scope) !== false;
  const broadcastSessionPatched: SessionRuntimeSelectionPorts['broadcastSessionPatched'] = (sessionId, patch, ownerScope) => {
    if (ownerScope !== undefined && !isOwnerScopeCurrent(ownerScope ?? null)) return;
    deps.publish({ type: 'session_changed', sessionId, patch });
  };
  const providerService: SessionRuntimeSelectionPorts['getDesktopProviderService'] =
    () => ({ listProviders: () => deps.listProviderViews() });
  const verdictForModelRoute = (agent: AgentKind, model: string, providerId: string | null) =>
    verdictForModelRouteWithProviders(() => deps.listProviderViews(), agent, model, providerId);
  const listSshCodexProviders = async (hostId: string) => {
    if (!deps.getSshCodex) throwIpcError('UNSUPPORTED_CAPABILITY', 'SSH Codex catalog is unavailable');
    const codex = deps.getSshCodex();
    if (!codex) throwIpcError('PRECONDITION_FAILED', 'Host SSH runtime is not ready');
    return codex.listProviders(hostId);
  };
  const assertModelRouteUsable: SessionRuntimeSelectionPorts['assertModelRouteUsable'] =
    (agent, model, providerId, remoteHostId, unavailableCode) => assertModelRouteUsableWith(explicitPorts<Parameters<typeof assertModelRouteUsableWith>[0]>({
      listSshCodexProviders,
      verdictForModelRoute,
    }), agent, model, providerId, remoteHostId, unavailableCode);
  const admitLocalRoute = createLocalRouteAdmission(explicitPorts<Parameters<typeof createLocalRouteAdmission>[0]>({
    ensureManagedOllamaReadyForSession: input =>
      hostManagedLocalModelNotReady({ providerId: input.providerId ?? '', remoteHostId: input.remoteHostId ?? null }, deps.llamaCppPreflight),
    getUserDataDir: () => deps.userDataDir,
    assertModelRouteUsable,
    pinExclusiveSessionProvider: (agent, model, providerId) =>
      pinExclusiveSessionProviderWithProviders(() => deps.listProviderViews(), agent, model, providerId),
  }));
  const { modelGroups } = deps;
  const projectModelGroupBinding: Parameters<typeof createSessionRuntimeProjection>[0]['projectModelGroupBinding'] = modelGroups
    ? (sessionId, target) => ({
        modelGroupBinding: modelGroups.projectBinding(sessionId, target),
        modelGroupCurrentBinding: null,
      })
    : undefined;
  const { broadcastSessionRuntimeProjection: publishProjection, projectScheduledPreferences } = createSessionRuntimeProjection(explicitPorts<Parameters<typeof createSessionRuntimeProjection>[0]>({
    broadcastSessionPatched,
    projectModelGroupBinding,
  }));
  const broadcastSessionRuntimeProjection: typeof publishProjection = (id, baseline, opts) => {
    settlement.observeControl(id);
    return publishProjection(id, baseline, opts);
  };
  const sessionRuntimeProjector = createSessionRuntimeProjector(explicitPorts<Parameters<typeof createSessionRuntimeProjector>[0]>({
    projectScheduledPreferences,
    runtimePluginsSelected: id => !!readRuntimePluginSettings(id),
    pendingWorkerQuestion: undefined,
    projectModelGroupBinding: (sessionId, target) => {
      const binding = projectModelGroupBinding?.(sessionId, target);
      return binding?.modelGroupBinding ? binding : undefined;
    },
  }));
  const sessionRuntimeCleanup = createSessionRuntimeCleanup(explicitPorts<Parameters<typeof createSessionRuntimeCleanup>[0]>({
    cancelDeferredQuietArchive: sessionId => deps.inputQueue.cancelDeferredQuietArchive(sessionId),
    forgetPendingModelSelection: (sessionId) => pendingSwitches.forget(sessionId),
    clearDeferredCredentialSelection: sessionId => pendingCredentialSwitchService.clearDeferredSelection(sessionId),
    cancelPendingRemoteStart: () => {},
    cancelWorktreeProvisioning: sessionId => deps.cancelWorktreeProvisioning?.(sessionId),
    discardWorkingDirectoryRecovery: sessionId => deps.inputQueue.discardWorkingDirectoryRecovery(sessionId),
    onSessionArchived: sessionId => deps.inputQueue.onSessionArchived?.(sessionId),
    broadcastSessionRuntimeProjection,
    log: deps.log,
  }));
  const scheduledAccounts = createScheduledTaskAccounts({ getDb: getDbClient, readTaskAccount: readHostModelGroupTaskAccount });
  const onBaselineCleared = (sessionId: string, baseline: ScheduledModelBaseline) =>
    scheduledAccounts.restore(sessionId, baseline, { skipCurrentRowProvider: true });
  const resolveBuiltinPermissionMode: NonNullable<MakerSessionAgentSwitchHandlerDeps['resolveBuiltinPermissionMode']> = (agent, mode) =>
    resolvePermissionModeForOptions(mode, maker().getCapabilities(agent).permissionModes.map(({ id }) => id));
  const prepareSameEngineModelChoice = createSameEngineModelChoicePreparer({
    resolveBuiltinPermissionMode,
    admitPluginEngineTarget: admitLocalPluginEngineSwitchTarget,
    admitRemotePluginEngineTarget: async () => throwRemoteTargetUnavailable('device', REMOTE_EXECUTION_UNSUPPORTED),
  });
  const updateScheduledPreference = createUpdateScheduledPreference(explicitPorts<Parameters<typeof createUpdateScheduledPreference>[0]>({
    broadcastSessionRuntimeProjection,
    releaseRemovedAccount: scheduledAccounts.releaseRemoved,
    onBaselineCleared,
  }));
  const retireScheduledBaseline = createRetireScheduledBaseline(explicitPorts<Parameters<typeof createRetireScheduledBaseline>[0]>({
    broadcastSessionRuntimeProjection,
    resolvePermissionMode: (target, savedMode) => {
      const agent = dbToMakerEngineKind(target.agentKind);
      return agent === 'acp' ? undefined : resolveBuiltinPermissionMode(agent, savedMode);
    },
    getLiveSession: (sid) => maker().getSession(sid),
    closeSession: (sid) => maker().closeSession(sid, 'runtime-refresh'),
    onBaselineCleared,
  }));
  const retargetScheduledBaseline = createRetargetScheduledBaseline({
    broadcastSessionRuntimeProjection,
  });
  const resolvePendingRuntimeAxisPatch = createResolvePendingRuntimeAxisPatch(explicitPorts<Parameters<typeof createResolvePendingRuntimeAxisPatch>[0]>({
    getDesktopProviderService: providerService,
    readAgentDeviceProviders: undefined,
    log: deps.log,
  }));
  const applySessionRuntimeSelection: Parameters<typeof createSelectSameAgentModel>[0]['applySessionRuntimeSelection'] =
    (sessionId, model, providerId, selection, options) =>
      handleSetModel(sessionId, model, providerId, undefined, selection, options);
  const canApplyAutomaticRuntimeSelection = createCanApplyAutomaticRuntimeSelection(explicitPorts<Parameters<typeof createCanApplyAutomaticRuntimeSelection>[0]>({ agentSwitchPending: pendingSwitches }));
  const coordinatorRoute: Pick<AgentInputCoordinator, 'refreshQueuedRoute'> = {
    refreshQueuedRoute: (...args) => deps.inputQueue.refreshQueuedRoute(...args),
  };
  const coordinatorWake: Pick<AgentInputCoordinator, 'wakeSession'> = {
    wakeSession: (...args) => deps.inputQueue.wakeSession(...args),
  };
  const pendingSwitchMaker = {
    listActiveSessions: () => maker().listActiveSessions(),
    closeSession: (sessionId: string, reason?: 'runtime-refresh') => maker().closeSession(sessionId, reason),
  };
  let applyPiPendingSelection: ReturnType<typeof createApplyPiPendingSelection> | null = null;
  const pendingCredentialSwitchService = createPendingCredentialSwitchService(explicitPorts<Parameters<typeof createPendingCredentialSwitchService>[0]>({
    settlementPermit: settlement.permit,
    maker: pendingSwitchMaker,
    isSessionInTurn: sessionId => isSessionInTurn(sessionId),
    applyPiPendingSelection: (sessionId, target, resolved, isCurrent) => {
      if (!applyPiPendingSelection) throw new Error('Pi model selection is not ready');
      return applyPiPendingSelection(sessionId, target, resolved, isCurrent);
    },
    broadcastToAllWindows: (channel, payload) => {
      const ownerStamp = deps.readOwnerStamp ? deps.readOwnerStamp() : getActiveDataOwnerPushStamp();
      deps.publish({
        type: 'plugin_push',
        channel,
        payload,
        ...(ownerStamp !== undefined ? { ownerStamp } : {}),
      });
    },
    inputCoordinator: {
      wakeSession(id, reason) {
        coordinatorWake.wakeSession(id, reason);
        settlement.credentialApplied(id);
      },
    },
    resolveLenientSessionRoute: (agent, model, providerId, opts) =>
      resolveLenientSessionRouteWithProviders(() => deps.listProviderViews(), agent, model, providerId, opts),
    getSessionDbAgentKind: sessionId => deps.inputQueue.sessionDbAgentKind(sessionId) ?? settlement.deferredDbKind(sessionId),
    getDesktopProviderService: providerService,
    resolveConfiguredContextWindow: deps.resolveConfiguredContextWindow,
    agentInputCoordinatorHolder: coordinatorRoute,
    broadcastSessionPatched,
    log: deps.log,
  }));
  setPendingCredentialSwitchReader(createPendingCredentialSwitchRouteReader(pendingCredentialSwitchService));
  const accessPorts = (): PendingCredentialSwitchAccessPorts => explicitPorts<PendingCredentialSwitchAccessPorts>({
    pendingCredentialSwitchHolder: pendingCredentialSwitchService,
    agentInputCoordinatorHolder: coordinatorWake,
    getSessionDbAgentKind: sessionId => deps.inputQueue.sessionDbAgentKind(sessionId),
    getMaker: maker,
  });
  const isSessionInTurn = (sessionId: string) => maker().getSession(sessionId)?.isTurnRunning?.() === true;
  const bindColdPiRehydration = (onRehydrated?: (session: Session) => void, assertAccess?: () => void, signal?: AbortSignal) => createColdPiRehydrationBinding(explicitPorts<Parameters<typeof createColdPiRehydrationBinding>[0]>({
    maker: { getSession: sessionId => maker().getSession(sessionId) },
    buildCreateOptsWithStderr: opts => deps.inputQueue.startPorts().buildCreateOptsWithStderr(opts),
    checkWorkDirExists: (sessionId, workingDir, agentKind, remoteHostId) =>
      deps.inputQueue.startPorts().checkWorkDirExists(sessionId, workingDir, agentKind, remoteHostId),
    synthesizeOrcaVendorOptionsFromDb: (sessionId, opts) =>
      deps.inputQueue.startPorts().synthesizeOrcaVendorOptionsFromDb(sessionId, opts),
    readSessionExtraDirsFromDb: sessionId => deps.inputQueue.startPorts().readSessionExtraDirsFromDb(sessionId),
    bootstrapSession: opts => {
      const work = deps.inputQueue.startPorts().bootstrapSession(opts, assertAccess, false, signal);
      return onRehydrated ? work.then(result => {
        onRehydrated(result.session);
        return result;
      }) : work;
    },
  }));
  const rehydrateColdPiRuntimeForWindowVerification = bindColdPiRehydration();

  const projectCredentialSwitch = (sessionId: string) =>
    projectDeferredCredentialSwitchIntent(getPendingCredentialSwitchTargetWith(accessPorts(), sessionId));
  const describePluginEngine = (providerId: string | null): string | null => {
    const key = pluginEngineKeyFromProviderId(providerId);
    return key ? listPluginEngineViews().find((engine) => engine.key === key)?.name ?? null : null;
  };
  const boundaryWritePorts: AgentSwitchFallbackPorts<OwnerScope> = {
    captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched,
    rebroadcastAgentSwitchBoundary: (sessionId, boundaryClientId, ownerScope) =>
      rebroadcastAgentSwitchBoundaryWith(explicitPorts<Parameters<typeof rebroadcastAgentSwitchBoundaryWith>[0]>({
        isOwnerBroadcastScopeCurrent: scope => isOwnerScopeCurrent(scope ?? null),
        broadcastMessageRow: (rowSessionId, message) =>
          deps.publish({ type: 'message_created', sessionId: rowSessionId, messageId: message.id, message }),
      }), sessionId, boundaryClientId, ownerScope ?? null),
    log: deps.log,
  };
  const assertMayLeaveGroup = (sessionId: string) => {
    if (!deps.clearProviderGroupBinding) assertNoProviderGroupBinding(deps, sessionId);
  };
  const agentSwitchDeps: MakerSessionAgentSwitchHandlerDeps = explicitPorts<MakerSessionAgentSwitchHandlerDeps>({
    enableFailedSwitchWithdrawal: false,
    resolveProviderGroupTarget: undefined,
    clearProviderGroupBinding: deps.clearProviderGroupBinding,
    assertStoredLocalModelAvailable: undefined,
    assertAgentDeviceRouteUsable: (deviceId, agent, model, providerId) =>
      readAgentDeviceHandoffWindow(deviceId, agent, model, providerId, false),
    describeAgentDevice: deviceId => deps.describeAgentDevice?.(deviceId) ?? null,
    cancelPendingRemoteStart: undefined,
    canSwitchCompletedAutomationSession: undefined,
    resolveBuiltinPermissionMode,
    admitPluginEngineTarget: admitLocalPluginEngineSwitchTarget,
    admitRemotePluginEngineTarget: undefined,
    describePluginEngine,
    resolveHandoffWindow: async ({ sessionId, agent, model, providerId, agentDeviceId }) => {
      if (agentDeviceId) return null;
      const budget = await deps.readStoredSessionContextWindowBudget(sessionId);
      return deps.resolveConfiguredContextWindow(getActiveCatalog(), agent, providerId, model, budget, 'required');
    },
    resolveLocalPluginHandoffWindow: (providerId, modelId) => getPluginEngineHandoffWindow(providerId, modelId),
    resolveLocalPluginResumeSupport: (providerId) => getPluginEngineResumeSupport(providerId),
    listCompanionSessionIds: async (sessionId) => {
      const row = await readContextRecoverySessionWithPorts({
        getDbClient,
        sessions,
        botSessionLinks,
        botProfiles,
        eq: (left, right) => eq(left, right),
      }, sessionId);
      if (row?.botRole !== 'canonical') return undefined;
      try {
        return await listBotRecallSessionIds(sessionId, COMPANION_SESSION_IDS_LIMIT);
      } catch {
        return { sessionIds: [], chatsTruncated: false };
      }
    },
    get relocateNativeHistory() { return deps.nativeHistoryRelocation?.(); },
    readOwnerGeneration: () => getActiveAppSession().generation,
    peekPendingHandoff: deps.pendingHandoff.peek ? sessionId => deps.pendingHandoff.peek!(sessionId) : undefined,
    hasCleanSafetyRebuild: deps.pendingHandoff.hasCleanSafetyRebuild
      ? sessionId => deps.pendingHandoff.hasCleanSafetyRebuild!(sessionId)
      : undefined,
    withSessionLock: withSendToSessionLock,
    assertModelRouteUsable: async (agent, model, providerId, sessionId, targetAgentDeviceId, remoteHostId) => {
      const agentDeviceId = targetAgentDeviceId !== undefined
        ? targetAgentDeviceId
        : sessionId ? await readSessionAgentDeviceId(sessionId) : null;
      return agentDeviceId ? undefined : assertModelRouteUsable(agent, model, providerId, remoteHostId);
    },
    getSessionRow: readAgentSwitchSessionRow,
    getLiveSession: sessionId => maker().getSession(sessionId),
    hasCindyHelper: (sessionId, target) => {
      if (target.agentKind !== 'acp') return undefined;
      const live = maker().getSession(sessionId);
      if (live?.agentKind === 'acp' && getSessionProvider(sessionId) === target.providerId) {
        return live.hasAcceptedMcpServer('cindy_helper');
      }
      return undefined;
    },
    closeSession: sessionId => maker().closeSession(sessionId, 'agent-switch'),
    listMessagesForHandoff: async (sessionId, after) => {
      const page = await readAgentHandoffHistoryPage(sessionId, {
        limit: 2000,
        after,
        role: 'replay',
        detectTruncation: true,
      });
      return { messages: page.messages, truncated: !page.complete, overflowCursor: page.overflowCursor };
    },
    findParkedEngineSession: (sessionId, targetDbKind, fromAgentDeviceId, targetProviderId) =>
      findParkedEngineSession(sessionId, targetDbKind, fromAgentDeviceId, targetProviderId),
    applyAgentSwitchToDb: createAgentSwitchDbApply(
      (sessionId, patch, commit, admission) => applyAgentSwitchToSessionRowWithPorts(sessionId, patch,
        { captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched }, commit, admission),
      deps.resolveConfiguredContextWindow,
    ),
    setSessionProvider,
    insertBoundaryMessage: createAgentSwitchBoundaryInsert((sessionId, body, _publication, admission) =>
      admission?.assertCurrent
        ? deps.createDbMessage(sessionId, body, {
            assertCommit: admission.assertCurrent,
            shouldBroadcast: () => {
              try { (admission.assertDeliveryCurrent ?? admission.assertCurrent)?.(); return true; }
              catch { return false; }
            },
          })
        : deps.createDbMessage(sessionId, body)),
    applyResumeFallbackAtomically: (sessionId, boundaryClientId, content, admission) =>
      applyAgentSwitchResumeFallbackAtomicallyWithPorts(sessionId, boundaryClientId, content, boundaryWritePorts, admission),
    groupRelocationCommit: hostGroupRelocationCommit(boundaryWritePorts, deps.pendingHandoff, deps.resolveConfiguredContextWindow),
    setPendingHandoff: (sessionId, handoff, expectedGeneration, replay, opts) =>
      deps.pendingHandoff.set(sessionId, handoff, expectedGeneration, replay, opts),
    readPendingHandoffGeneration: sessionId => deps.pendingHandoff.readGeneration(sessionId),
    prepareWorkingDirForStart: (sessionId, workingDir, agentKind, remoteHostId, preflightOpts) =>
      deps.inputQueue.startPorts().checkWorkDirExists(sessionId, workingDir, agentKind, remoteHostId, {
        suppressMissingBroadcast: true,
        allowMissingRecovery: true,
        ...(preflightOpts?.preferFallbackOnMissing ? { preferFallbackOnMissing: true } : {}),
        ...(preflightOpts?.assertWritable ? { assertWritable: preflightOpts.assertWritable } : {}),
      }),
    bootstrapSwitchedSession: createSwitchedSessionBootstrap(explicitPorts<Parameters<typeof createSwitchedSessionBootstrap>[0]>({
      getActiveAppSession,
      buildCreateOptsWithStderr: opts => deps.inputQueue.startPorts().buildCreateOptsWithStderr(opts),
      resolveSwitchedSessionVendorOptions: sessionId => {
        for (const resolve of imVendorOptions) {
          const options = resolve(sessionId);
          if (options) return options;
        }
        return undefined;
      },
      synthesizeOrcaVendorOptionsFromDb: (sessionId, opts) => deps.inputQueue.startPorts().synthesizeOrcaVendorOptionsFromDb(sessionId, opts),
      readSessionExtraDirsFromDb: sessionId => deps.inputQueue.startPorts().readSessionExtraDirsFromDb(sessionId),
      directoryGrantsForRuntime,
      readSessionWritableDirsFromDb: sessionId => deps.inputQueue.startPorts().readSessionWritableDirsFromDb(sessionId),
      prepareWorkingDirForStart: (sessionId, workingDir, agentKind, remoteHostId, preflightOpts) =>
        deps.inputQueue.startPorts().checkWorkDirExists(sessionId, workingDir, agentKind, remoteHostId, {
          suppressMissingBroadcast: true,
          allowMissingRecovery: true,
          ...(preflightOpts?.preferFallbackOnMissing ? { preferFallbackOnMissing: true } : {}),
          ...(preflightOpts?.assertWritable ? { assertWritable: preflightOpts.assertWritable } : {}),
        }),
      ensureRemoteReadyForSessionStart: params => deps.inputQueue.startPorts().ensureRemoteReadyForSessionStart(params),
      bootstrapSession: (opts, assertAccess, nativeHistoryResume) =>
        deps.inputQueue.startPorts().bootstrapSession(opts, assertAccess, nativeHistoryResume),
      broadcastSessionCreated: sessionId => deps.inputQueue.startPorts().broadcastSessionCreated(sessionId),
      log: deps.log,
    })),
    supersedePendingCredentialSwitch: sessionId => clearPendingCredentialSwitchWith(accessPorts(), sessionId),
    projectDeferredCredentialSwitchIntent: projectCredentialSwitch,
    rememberThinkingIntent: createRememberThinkingIntent(explicitPorts<Parameters<typeof createRememberThinkingIntent>[0]>({
      broadcastToAllWindows: (channel, payload) => deps.publish({ type: 'plugin_push', channel, payload }),
    })),
    withCloseSuppressed: withRehydrateCloseSuppressed,
    pendingSwitches,
    selectSameAgentModel: createSelectSameAgentModel(explicitPorts<Parameters<typeof createSelectSameAgentModel>[0]>({ applySessionRuntimeSelection })),
    onPendingSwitchChanged: (sessionId, intent) => {
      if (intent && !intent.preparation) recordUserSessionRuntimeMutation(sessionId);
      broadcastSessionPatched(sessionId, { agentSwitchIntent: intent });
      if (peekModelGroupSessionBinding(sessionId)) {
        void broadcastSessionRuntimeProjection(sessionId).catch(() => {});
      }
    },
    onUserRouteSelectionLanded: async sessionId => {
      await updateScheduledPreference(sessionId, null);
      await markImSessionManualRouteOverride(sessionId);
    },
    log: deps.log,
  });

  const assertReviewSettingsUnlocked: SessionRuntimeSelectionPorts['assertReviewSettingsUnlocked'] = async sessionId => {
    if ((await readSessionSource(sessionId)) === 'review') {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Review task settings are fixed to the source task');
    }
    assertRequestCurrent();
  };
  const captureSharedTaskSettingGuard: SessionRuntimeSelectionPorts['captureSharedTaskSettingGuard'] =
    sessionId => createSharedTaskSettingGuard(undefined, sessionId, { admitted: false });
  const contextWindowBudgetReconcile = createSessionContextWindowBudgetReconcile(explicitPorts<Parameters<typeof createSessionContextWindowBudgetReconcile>[0]>({
    getMakerIfReady: deps.getMakerIfReady,
    getCatalog: () => deps.getContextWindowCatalog ? deps.getContextWindowCatalog() : getActiveCatalog(),
    readStoredSessionContextWindowBudget: deps.readStoredSessionContextWindowBudget,
    contextWindowBudgetChangesEffectiveWindow: deps.contextWindowBudgetChangesEffectiveWindow,
    getPendingCredentialSwitchTarget: sessionId => getPendingCredentialSwitchTargetWith(accessPorts(), sessionId),
    registerPendingCredentialSwitchForSession: (sessionId, target) =>
      registerPendingCredentialSwitchWith(accessPorts(), sessionId, target),
    runtimeMutationDeps: () => ({
      maker: maker(), isSessionInTurn,
      registerPendingCredentialSwitch: (sessionId, target) => registerPendingCredentialSwitchWith(accessPorts(), sessionId, target),
      clearPendingCredentialSwitch: (sessionId, opts) => clearPendingCredentialSwitchWith(accessPorts(), sessionId, opts),
      wakeSessionInputQueue: sessionId => wakeSessionInputAfterCredentialSwitchWith(accessPorts(), sessionId),
      getPendingCredentialSwitch: sessionId => getPendingCredentialSwitchTargetWith(accessPorts(), sessionId),
      codexAuthInjection: deps.codexProxyAuthInjectionState(), logger: deps.log,
    }),
    log: deps.log,
  }));
  const persistSessionFields: SessionRuntimeSelectionPorts['persistSessionFields'] = (sessionId, patch, options) => persistSessionFieldsWith(explicitPorts<Parameters<typeof persistSessionFieldsWith>[0]>({
    captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched,
    applyContextWindowBudget: () => contextWindowBudgetReconcile.sessionContextWindowBudgetApplier,
  }), sessionId, patch, options);
  function readUsableAgentDeviceCatalog(deviceId: string, agent: AgentKind, model: string, providerId: string | null, runtimeSelection = true) {
    if (!deps.agentLocation) throwRemoteTargetUnavailable(remoteTargetKindOf({ agentDeviceId: deviceId }) ?? 'device', REMOTE_EXECUTION_UNSUPPORTED);
    return deps.agentLocation.readRuntimeCatalog(deviceId, agent, model, providerId, runtimeSelection);
  }
  async function readAgentDeviceHandoffWindow(deviceId: string, agent: AgentKind, model: string, providerId: string | null, runtimeSelection: boolean) {
    const catalog = await readUsableAgentDeviceCatalog(deviceId, agent, model, providerId, runtimeSelection);
    return resolveDeviceHandoffWindow(catalog, deviceId, agent, model, providerId);
  }
  function assertAgentDeviceRouteUsable(deviceId: string, agent: AgentKind, model: string, providerId: string | null) {
    return readAgentDeviceHandoffWindow(deviceId, agent, model, providerId, true);
  }
  async function readSessionAgentDeviceId(sessionId: string): Promise<string | null> {
    return (await getSessionRowSnapshot(sessionId))?.agentDeviceId ?? null;
  }
  const wakeAfterSelection = (sessionId: string) => wakeSessionInputAfterCredentialSwitchWith(accessPorts(), sessionId);
  const reconcileBotModelRoute = { acceptTaskChoice: async () => {} };
  const agentDeviceSelectionPorts = () => ({
    maker: maker(), agentSwitchPending: pendingSwitches, assertAgentDeviceRouteUsable, readUsableAgentDeviceCatalog,
    agentSwitchDeps, wakeSessionInputAfterCredentialSwitch: wakeAfterSelection,
    markRemoteSettingPersistedInsideHandler: () => {},
    isSessionInTurn, contextOverflowRolloverHolder: deps.inputQueue.contextRecoveryRollover(),
    resolveHandoffWindow: async (sessionId, route) => {
      if (!route.agentDeviceId || !route.model || route.agentKind === 'acp') return null;
      const catalog = await readUsableAgentDeviceCatalog(route.agentDeviceId, route.agentKind, route.model, route.providerId);
      const effectiveProviderId = route.providerId ?? effectiveSourceIdForModel(catalog.views, null, route.model, route.agentKind);
      const shareBudget = resolveProviderShareClientBudget({
        agentDeviceId: route.agentDeviceId,
        agentKind: route.agentKind,
        providerId: effectiveProviderId,
        model: route.model,
        sessionBudget: await deps.readStoredSessionContextWindowBudget(sessionId),
      });
      return resolveDeviceHandoffWindow(catalog, route.agentDeviceId, route.agentKind, route.model, route.providerId, shareBudget);
    },
    persistSessionFields, updateScheduledPreference, reconcileBotModelRoute,
    broadcastSessionPatched, broadcastSessionRuntimeProjection, log: deps.log, verifyExecutionRouteOnApply: true,
  }) satisfies ReturnType<Parameters<typeof createAgentDeviceRuntimeSelection>[0]>;
  const applyShareRuntimeSelection = createAgentDeviceRuntimeSelection(agentDeviceSelectionPorts);
  const applyAgentDeviceRuntimeSelection = createAgentDeviceRuntimeSelection(() => ({
    ...agentDeviceSelectionPorts(),
    async startSelectedDeviceRuntime(sessionId, profile, assertCurrent, wireModelId) {
      const row = await getSessionRowSnapshot(sessionId);
      assertCurrent();
      if (!row || row.status !== 'active' && row.status !== 'archived' ||
          row.agentDeviceId !== profile.agentDeviceId || !row.workingDir) {
        throwIpcError('PRECONDITION_FAILED', 'The task changed before the execution computer accepted the runtime settings');
      }
      const opts = {
        ...storedSessionOptions(row), id: sessionId, ...profile,
        effort: profile.effort ?? undefined, requireRemoteRuntimeSelection: true,
        remoteRuntimeWireModelId: wireModelId,
      };
      const prior = { providerId: getSessionProvider(sessionId), effort: getSessionEffort(sessionId), fastMode: getSessionFastMode(sessionId) };
      const sameOwner = captureRouteOwner();
      const runtime = maker();
      try {
        await deps.inputQueue.startPorts().bootstrapSession(opts, assertCurrent, true,
          deps.inputQueue.profileRouteStartupSignal());
        assertCurrent();
      } catch (error) {
        const started = runtime.getSession(sessionId);
        if (started) await withRehydrateCloseSuppressed(sessionId, () => runtime.closeSessionIfCurrent(started, 'runtime-refresh'));
        if (sameOwner()) {
          setSessionProvider(sessionId, prior.providerId);
          restoreEffort(sessionId, prior.effort);
          restoreFastMode(sessionId, prior.fastMode);
        }
        throw error;
      }
    },
  }));
  const ports = (): SessionRuntimeSelectionPorts => explicitPorts<SessionRuntimeSelectionPorts>({
    needsSubscriptionAccountHandoff: async (sessionId, row) => await activeHostSubscriptionAccounts()?.needsNewSession(sessionId, row) ?? false,
    maker: maker(),
    updateRouteEffort: undefined,
    agentSwitchPending: pendingSwitches,
    broadcastSessionRuntimeProjection,
    assertReviewSettingsUnlocked,
    canApplyAutomaticRuntimeSelection,
    applyAgentDeviceRuntimeSelection: async (input) => {
      const { agentDeviceId } = input.runtimeStatus;
      if (!agentDeviceId || !isDeviceAgentTask(input.runtimeStatus) || !deps.agentLocation)
        throwRemoteTargetUnavailable(remoteTargetKindOf({ agentDeviceId }) ?? 'device', REMOTE_EXECUTION_UNSUPPORTED);
      assertMayLeaveGroup(input.sessionId);
      const assertAccess = await deps.agentLocation.prepareAccess(agentDeviceId);
      input.assertRuntimeOwnerCurrent();
      const apply = isProviderShareAgentDeviceId(agentDeviceId) ? applyShareRuntimeSelection : applyAgentDeviceRuntimeSelection;
      return apply({
        ...input,
        assertRuntimeOwnerCurrent: () => { input.assertRuntimeOwnerCurrent(); assertAccess(); },
      });
    },
    assertModelRouteUsable,
    readUsableAgentDeviceProviders: (...args) => readUsableAgentDeviceProviders(...args),
    agentSwitchDeps,
    resolvePendingRuntimeAxisPatch,
    rehydrateColdPiRuntimeForWindowVerification,
    updateScheduledPreference,
    reconcileBotModelRoute,
    log: deps.log,
    localModelWindowSwitchErrorCode: code => code,
    wakeSessionInputAfterCredentialSwitch: wakeAfterSelection,
    pendingCredentialSwitchHolder: pendingCredentialSwitchService,
    clearPendingCredentialSwitchForSession: (sessionId, opts) => clearPendingCredentialSwitchWith(accessPorts(), sessionId, opts),
    isSessionInTurn,
    contextOverflowRolloverHolder: deps.inputQueue.contextRecoveryRollover(),
    getPendingCredentialSwitchTarget: sessionId => getPendingCredentialSwitchTargetWith(accessPorts(), sessionId),
    captureSharedTaskSettingGuard,
    registerPendingCredentialSwitchForSession: (sessionId, target) =>
      registerPendingCredentialSwitchWith(accessPorts(), sessionId, target),
    agentInputCoordinatorHolder: coordinatorRoute,
    getSessionDbAgentKind: sessionId => deps.inputQueue.sessionDbAgentKind(sessionId),
    broadcastSessionPatched,
    persistSessionFields,
    markRemoteSettingPersistedInsideHandler: () => {},
    getDesktopProviderService: providerService,
    resolveConfiguredContextWindow: deps.resolveConfiguredContextWindow,
    readStoredSessionContextWindowBudget: deps.readStoredSessionContextWindowBudget,
    listSshCodexProviders: async () => throwRemoteTargetUnavailable('ssh', REMOTE_EXECUTION_UNSUPPORTED),
    getCodexProxyAuthInjectionState: () => deps.codexProxyAuthInjectionState(),
    recordSessionContextSnapshot: recordHostContextSnapshot,
  });
  const handleSetModel = createHandleSetModel(ports);

  function captureRouteOwner() {
    const generation = getActiveAppSession().generation;
    const db = getCurrentDbClientSnapshot();
    return () => db === getCurrentDbClientSnapshot() && generation === getActiveAppSession().generation;
  }

  class HostRouteAdmissionError extends Error {}

  async function recoverRejectedRoute<T>(
    id: string,
    sameOwner: () => boolean,
    assertTurnAdmission: () => void,
    run: (bindRehydrated: (session: Session) => void) => Promise<T>,
    routeLockHeld?: true,
  ): Promise<T> {
    const apply = async () => {
      assertTurnAdmission();
      const ownerMaker = maker();
      const initialInstance = ownerMaker.getSession(id);
      let instance = initialInstance;
      const hadProvider = hasSessionProvider(id);
      const provider = getSessionProvider(id);
      const effort = getSessionEffort(id);
      const fastMode = getSessionFastMode(id);
      const pendingCredential = pendingCredentialSwitchService.get(id);
      const generation = getSessionRuntimeControlSnapshot(id).generation;
      let originalModel = instance?.model;
      try {
        return await run(session => {
          if (!instance) {
            instance = session;
            originalModel = session.model;
          }
        });
      } catch (error) {
        if (!(error instanceof HostRouteAdmissionError)) throw error;
        const ownsInstance = () => !!instance && ownerMaker.getSession(id) === instance;
        const modelChanged = ownsInstance() && instance?.model !== originalModel;
        const routeChanged = hadProvider !== hasSessionProvider(id) || provider !== getSessionProvider(id);
        const axesChanged = effort !== getSessionEffort(id) || fastMode !== getSessionFastMode(id);
        const credentialCleared = !!pendingCredential && !pendingCredentialSwitchService.has(id);
        const accountChanged = !sameOwner() || isAppSessionBoundaryPending();
        if (modelChanged || instance !== initialInstance || routeChanged || axesChanged || credentialCleared || accountChanged) {
          try {
            await closeRejectedRuntimeAndRestoreControlStores({
              closeRuntime: async () => {
                const rejected = instance;
                if (!rejected || !ownsInstance()) return;
                await withRehydrateCloseSuppressed(id, async () => {
                  await ownerMaker.closeSessionIfCurrent(rejected, 'runtime-refresh');
                });
              },
              restoreControlStores() {
                const live = ownerMaker.getSession(id);
                if (!sameOwner() || isAppSessionBoundaryPending() || (live && live !== instance) ||
                    getSessionRuntimeControlSnapshot(id).generation !== generation) return;
                if (hadProvider) setSessionProvider(id, provider);
                else clearSessionProvider(id);
                restoreEffort(id, effort);
                restoreFastMode(id, fastMode);
                if (pendingCredential && !pendingCredentialSwitchService.has(id))
                  pendingCredentialSwitchService.register(id, pendingCredential);
              },
              reportCloseError: closeError => deps.log.warn('rejected Host route could not retire its runtime', {
                sessionId: id, error: closeError instanceof Error ? closeError.message : String(closeError),
              }),
              assertRuntimeClosed() {
                if (ownsInstance()) throw new Error('Rejected runtime is still registered');
              },
            });
          } catch (cleanupError) {
            deps.log.error('rejected Host route left its runtime registered', { sessionId: id, error: cleanupError });
            throw new RuntimePluginControlError('block', '', true, 'rejected-route-still-live');
          }
        }
        throw error;
      }
    };
    return routeLockHeld ? apply() : withSendToSessionLock(id, apply);
  }
  function captureRouteGuard(assertAdmission?: () => void, routeLockHeld?: true) {
    const sameOwner = captureRouteOwner();
    const routeSignal = deps.inputQueue.profileRouteStartupSignal();
    let rejected: HostRouteAdmissionError | undefined;
    const check = () => {
      if (rejected) throw rejected;
      try {
        routeSignal.throwIfAborted();
        assertAdmission?.();
        if (!sameOwner() || isAppSessionBoundaryPending()) {
          throwIpcError('PRECONDITION_FAILED', 'Host account changed; runtime selection was not changed');
        }
      }
      catch (error) {
        rejected = new HostRouteAdmissionError(error instanceof Error ? error.message : String(error), { cause: error });
        throw rejected;
      }
    };
    const applySelection: typeof applySessionRuntimeSelection = (id, model, provider, selection, selectionOptions) =>
      recoverRejectedRoute(id, sameOwner, check, async bindRehydrated => {
        const select = createHandleSetModel(() => ({
          ...ports(), rehydrateColdPiRuntimeForWindowVerification: bindColdPiRehydration(bindRehydrated, check, routeSignal),
        }));
        return select(id, model, provider, undefined, selection, {
          ...selectionOptions,
          ...(selectionOptions?.modelChoiceCommit && {
            modelChoiceCommit: await prepareSameEngineModelChoice(id, model, provider, selectionOptions.modelChoiceCommit),
          }),
          assertSelectionCurrent: () => { check(); selectionOptions?.assertSelectionCurrent?.(); },
          beforeMutation: async () => { await selectionOptions?.beforeMutation?.(); check(); },
        });
      }, routeLockHeld);
    const switchDeps: MakerSessionAgentSwitchHandlerDeps = {
      ...agentSwitchDeps,
      selectSameAgentModel: createSelectSameAgentModel({ applySessionRuntimeSelection: applySelection }),
      closeSession: (...args) => { check(); return agentSwitchDeps.closeSession(...args); },
      applyAgentSwitchToDb: (...args) => { check(); return agentSwitchDeps.applyAgentSwitchToDb(...args); },
      groupRelocationCommit: guardHostGroupRelocationCommit(agentSwitchDeps.groupRelocationCommit, check),
    };
    return {
      check, applySelection, switchDeps,
      async run<T>(work: () => Promise<T>): Promise<T> {
        let result: T;
        try {
          result = await work();
        } catch (error) {
          if (!(error instanceof RuntimePluginControlError)) {
            if (rejected) throw rejected.cause;
            routeSignal.throwIfAborted();
          }
          throw error;
        }
        if (rejected) throw rejected.cause;
        return result;
      },
    };
  }
  async function applyPendingPick(
    sessionId: string,
    options: HostPendingSwitchOptions | undefined,
    assertAdmission?: () => void,
    expectedRevision?: number,
    bootstrapAfterSwitch?: boolean,
  ) {
    const { check, switchDeps, run } = captureRouteGuard(assertAdmission, options?.routeLockHeld);
    const savedChoice = pendingSwitches.get(sessionId)?.persistedModelChoice;
    await run(async () => {
      await applyPendingAgentSwitchIfIdle(switchDeps, sessionId, {
        signal: options?.signal, nextInputChars: options?.nextInputChars, expectedRevision, bootstrapAfterSwitch,
        scheduled: options?.scheduled, inputClientId: options?.clientId,
        ...(options?.retryClientId ? { retryClientId: options.retryClientId } : {}),
        accountReplay: deps.inputQueue.accountSelectionReplay(sessionId, options?.clientId),
        ...(options?.cleanSafetyRebuild ? { cleanSafetyRebuild: options.cleanSafetyRebuild } : {}),
      });
      if (savedChoice) {
        check();
        const landed = await modelChoices.read(sessionId);
        check();
        if (landed?.choice.kind === 'applied' && landed.revision === parseSessionModelChoice(savedChoice)?.revision) {
          await settleAppliedModelChoice(sessionId, landed, check);
        }
      }
    });
  }

  const settleRuntimeControl = createPendingSessionRuntimeControlSettlement(explicitPorts<Parameters<typeof createPendingSessionRuntimeControlSettlement>[0]>({
    canSettle: settlement.allowedControl,
    onSettlementWork: settlement.onControlWork,
    applySessionRuntimeSelection: (id, model, provider, selection, options) => {
      const generation = options.applyingPendingGeneration!;
      const check = () => settlement.assertControl(id, generation);
      check();
      return applySessionRuntimeSelection(id, model, provider, selection, { ...options, assertSelectionCurrent: check });
    },
    runtimeSelectionRequiresModelWindowConfirmation: result =>
      result.contextWindowConfirmationRequired !== undefined || result.contextTokensForConfirmation !== undefined,
    broadcastSessionRuntimeProjection,
    getSessionDbAgentKind: id => deps.inputQueue.sessionDbAgentKind(id) ?? settlement.deferredDbKind(id),
    onTurnErrorEvent: (id, error) => deps.inputQueue.recordRuntimeControlError(id, error),
    broadcastToAllWindows: (_channel, { sessionId, event }) => publishAgentEvent({ publish: deps.publish }, sessionId, event, {}),
    log: deps.log,
  }));
  applyPiPendingSelection = createApplyPiPendingSelection(explicitPorts<Parameters<typeof createApplyPiPendingSelection>[0]>({ handleSetModel }));
  const readSessionRuntimeProfiles = createReadSessionRuntimeProfiles(explicitPorts<Parameters<typeof createReadSessionRuntimeProfiles>[0]>({
    maker: { getSessionMeta: sessionId => maker().getSessionMeta(sessionId), getSession: sessionId => maker().getSession(sessionId) },
    agentSwitchPending: pendingSwitches,
    log: deps.log,
  }));
  const recoverRenamedSessionModelOnSend = createRecoverRenamedSessionModelOnSend(explicitPorts<Parameters<typeof createRecoverRenamedSessionModelOnSend>[0]>({
    agentSwitchPending: pendingSwitches, getDesktopProviderService: providerService, readSessionRuntimeProfiles, handleSetModel,
  }));
  const readUsableAgentDeviceProviders: ReadUsableAgentDeviceProviders = async (deviceId, agent, model, providerId) =>
    (await readUsableAgentDeviceCatalog(deviceId, agent, model, providerId)).views;
  const axisMaker = {
    getSession: (sessionId: string) => maker().getSession(sessionId),
    closeSession: (...args: Parameters<Maker['closeSession']>) => maker().closeSession(...args),
    closeSessionIfCurrent: (...args: Parameters<Maker['closeSessionIfCurrent']>) => maker().closeSessionIfCurrent(...args),
  };
  const { createSubscriptionFastPolicy } = createSubscriptionFastPolicies(explicitPorts<Parameters<typeof createSubscriptionFastPolicies>[0]>({
    readProviderGroupBinding: deps.readProviderGroupBinding,
    readProviderGroup: deps.readProviderGroup,
  }));
  const updateSavedScheduledAxis = createUpdateSavedScheduledAxis(explicitPorts<Parameters<typeof createUpdateSavedScheduledAxis>[0]>({
    readUsableAgentDeviceProviders, updateScheduledPreference, getDesktopProviderService: providerService,
    admitPluginEngineTarget: admitLocalPluginEngineSwitchTarget,
    admitRemotePluginEngineTarget: undefined,
  }));
  const recoverRemoteRuntimeAxisPersistence = createRecoverRemoteRuntimeAxisPersistence(explicitPorts<Parameters<typeof createRecoverRemoteRuntimeAxisPersistence>[0]>({
    maker: axisMaker, broadcastSessionRuntimeProjection, log: deps.log,
  }));
  const stagePendingUserRuntimeAxis = createStagePendingUserRuntimeAxis(explicitPorts<Parameters<typeof createStagePendingUserRuntimeAxis>[0]>({
    agentSwitchDeps, readUsableAgentDeviceProviders, agentSwitchPending: pendingSwitches,
    getDesktopProviderService: providerService, persistSessionFields,
    wakeSessionInputAfterCredentialSwitch: sessionId => wakeSessionInputAfterCredentialSwitchWith(accessPorts(), sessionId),
  }));
  const axisPorts = {
    maker: axisMaker, updateScheduledPreference, agentSwitchPending: pendingSwitches, stagePendingUserRuntimeAxis,
    updateSavedScheduledAxis, resolvePendingRuntimeAxisPatch, readSessionRuntimeProfiles, recoverRemoteRuntimeAxisPersistence,
    assertReviewSettingsUnlocked, broadcastSessionRuntimeProjection, captureSharedTaskSettingGuard,
    markRemoteSettingPersistedInsideHandler: () => {},
    persistSessionFields,
    getPendingCredentialSwitchHolder: () => pendingCredentialSwitchService,
    log: deps.log,
  };
  const setSessionEffort = createSetSessionEffort(explicitPorts<Parameters<typeof createSetSessionEffort>[0]>({
    ...axisPorts, updateRouteEffort: undefined, rememberTaskEffort: undefined,
  }));
  const setSessionFastMode = createSetSessionFastMode(explicitPorts<Parameters<typeof createSetSessionFastMode>[0]>({
    ...axisPorts, readUsableAgentDeviceProviders, getDesktopProviderService: providerService, createSubscriptionFastPolicy,
    updateDeferredRouteFastMode: undefined,
    admitPluginEngineTarget: admitLocalPluginEngineSwitchTarget,
    admitRemotePluginEngineTarget: undefined,
  }));
  const setSessionThinkingEnabled = createSetSessionThinkingEnabled(explicitPorts<Parameters<typeof createSetSessionThinkingEnabled>[0]>({
    maker: axisMaker, assertReviewSettingsUnlocked, captureSharedTaskSettingGuard,
  }));
  const permissionMaker = { getSession: (sessionId: string) => maker().getSession(sessionId) };
  const botPermissionSync = createBotPermissionSync(explicitPorts<Parameters<typeof createBotPermissionSync>[0]>({
    getMakerIfReady: () => deps.getMakerIfReady(),
    broadcastSessionPatched: (sessionId, patch) => broadcastSessionPatched(sessionId, patch),
  }));
  const commitSessionPermissionMode = (
    sessionId: string, mode: string, remote = false, beforeMutation?: () => Promise<void>, reportUnsupportedPiPermissionMode?: true,
  ) =>
    commitSessionPermissionModeWith(explicitPorts<Parameters<typeof commitSessionPermissionModeWith>[0]>({
      maker: permissionMaker, assertPermissionSettingsEditable: assertReviewSettingsUnlocked,
      broadcastSessionPatched: (patchedSessionId, patch) => broadcastSessionPatched(patchedSessionId, patch),
      syncBotLinkedLanePermissions: botPermissionSync.syncBotLinkedLanePermissions,
      onBotPermissionChanged: botId => deps.publish({
        type: 'plugin_push', channel: MAKER_PUSH.BOT_PROFILE_CHANGED, payload: { botId, change: 'updated' },
        ownerStamp: deps.readOwnerStamp ? deps.readOwnerStamp() : getActiveDataOwnerPushStamp(),
      }),
      markRemoteSettingPersistedInsideHandler: () => {},
      log: deps.log,
    }), sessionId, mode, remote, beforeMutation, reportUnsupportedPiPermissionMode);
  const setSessionPermissionMode = createSetSessionPermissionMode(explicitPorts<Parameters<typeof createSetSessionPermissionMode>[0]>({ commitSessionPermissionMode }));
  const setSessionPlanMode = createSetSessionPlanMode(explicitPorts<Parameters<typeof createSetSessionPlanMode>[0]>({
    maker: permissionMaker, assertPermissionSettingsEditable: assertReviewSettingsUnlocked, persistSessionFields,
    markRemoteSettingPersistedInsideHandler: () => {}, log: deps.log,
  }));
  const onSessionClosed = (sessionId: string, session: Pick<Session, 'getUsageSnapshot'>) => {
    rememberSessionLastLiveUsage(sessionId, session.getUsageSnapshot());
    if (deps.inputQueue.canSettleTurnControls()) pendingCredentialSwitchService.onSessionClosed(sessionId);
    appliedContextWindowBudgets.delete(sessionId);
    pendingSessionContextWindowBudgetReconciles.delete(sessionId);
  };

  const pendingSessionRuntimeFallbackRebuilds = new WeakMap<Session, number>();
  const fallbackSettings = createSessionRuntimeFallbackSettingsFile(() => getUserDataDir());
  const maybeApplySessionRuntimeFallback = createSessionRuntimeFallback<Session>(explicitPorts<Parameters<typeof createSessionRuntimeFallback<Session>>[0]>({
    maker: { getSession: sessionId => maker().getSession(sessionId), closeSession: sessionId => maker().closeSession(sessionId) },
    readSessionRuntimeProfiles, canApplyAutomaticRuntimeSelection,
    readBotFallbackCandidate: async () => ({ isBot: false, candidate: null }),
    readModelGroupFallbackCandidate: deps.modelGroups?.readFallbackCandidate,
    readSessionAgentDeviceId,
    readSessionRuntimeFallbackSettings: () => fallbackSettings.read(),
    getDesktopProviderService: providerService as Parameters<typeof createSessionRuntimeFallback<Session>>[0]['getDesktopProviderService'],
    pendingSessionRuntimeFallbackRebuilds,
    applySessionRuntimeSelection,
    getPendingCredentialSwitchTarget: sessionId => getPendingCredentialSwitchTargetWith(accessPorts(), sessionId),
    clearPendingCredentialSwitchForSession: (sessionId, options) => clearPendingCredentialSwitchWith(accessPorts(), sessionId, options),
    broadcastSessionRuntimeProjection,
    agentSwitchDeps,
    performSessionAgentSwitch,
    releaseProviderGroup: undefined,
    onCandidateFailed: (failed, error) => recordModelGroupCandidateFailure(activeOwnerScopeKey(), failed, error),
    runtimeSelectionRequiresModelWindowConfirmation: result =>
      result.contextWindowConfirmationRequired !== undefined || result.contextTokensForConfirmation !== undefined,
    log: deps.log,
  }));

  const hasActiveScheduledModelBaseline = (raw: string | null | undefined): boolean => {
    if (!raw) return false;
    const parsed = parseScheduledModelBaseline(raw);
    return !parsed || !parsed.pendingBotProfileVersion;
  };
  const readPendingBotProfileBaseline = async (sessionId: string): Promise<string | null> => {
    const row = await getSessionRowSnapshot(sessionId);
    const raw = row?.scheduledModelBaseline ?? null;
    if (!raw) return null;
    return parseScheduledModelBaseline(raw)?.pendingBotProfileVersion ? raw : null;
  };
  const canUseModelGroupOverloadFallback = async (sessionId: string): Promise<boolean> => {
    if (!deps.modelGroups?.readAutoSwitchMode) return false;
    const row = await getSessionRowSnapshot(sessionId);
    if (!row || row.status !== 'active' || hasActiveScheduledModelBaseline(row.scheduledModelBaseline)) return false;
    if (await hasExplicitSessionTaskModel(sessionId)) return false;
    return (await deps.modelGroups.readAutoSwitchMode(sessionId)) === 'enabled';
  };
  const tryChannelModelGroupOverloadFallback = createChannelModelGroupOverloadFallback({
    canUseModelGroupOverloadFallback,
    isSessionBusy: (sessionId) => deps.inputQueue.isTurnRunning(sessionId) || maker().getSession(sessionId)?.isTurnRunning() === true,
    maybeApplySessionRuntimeFallback,
    pendingSessionRuntimeFallbackRebuilds,
    readPreSwitchToken: async (sessionId) => {
      const staged = pendingSwitches.get(sessionId);
      return {
        pendingBotProfileBaseline: await readPendingBotProfileBaseline(sessionId),
        configStagedIntent: staged?.configStaged ? staged : undefined,
      };
    },
    onSwitched: async (sessionId, preSwitch) => {
      if (preSwitch.configStagedIntent && pendingSwitches.get(sessionId) === preSwitch.configStagedIntent) {
        await pendingSwitches.clear(sessionId);
      }
      if (preSwitch.pendingBotProfileBaseline) {
        await updateScheduledPreference(sessionId, null, preSwitch.pendingBotProfileBaseline).catch(() => false);
      }
    },
    log: deps.log,
  });

  const imSessionControl = {
    async isChannelBoundSourceDisabled(sessionId: string): Promise<boolean> {
      if (deps.inputQueue.isHeldForDesktop() || await hasExplicitSessionTaskModel(sessionId)) return false;
      return await deps.modelGroups?.isChannelBoundSourceDisabled?.(sessionId) ?? false;
    },
    startSessionRuntimeFallbackTurn,
    canUseModelGroupOverloadFallback,
    canUseBotRuntimeFallback: async () => false,
    tryChannelModelGroupOverloadFallback,
    registerSwitchedSessionVendorOptionsResolver(resolve) {
      imVendorOptions.add(resolve);
      return () => { imVendorOptions.delete(resolve); };
    },
    readPendingAgentSwitchRoute(id) {
      const pick = pendingSwitches.get(id);
      return pick && {
        agentKind: pick.targetAgentKind, model: pick.model, providerId: pick.providerId ?? null,
        agentDeviceId: pick.targetAgentDeviceId, effort: pick.effort ?? null, rev: pendingSwitches.revision?.(id),
      };
    },
    cancelPendingAgentSwitchForSession(id) {
      void Promise.resolve(pendingSwitches.clear(id)).then(() => broadcastSessionRuntimeProjection(id))
        .catch(() => deps.log.warn('Pending model choice could not be cleared'));
    },
    async applySessionRouteUnderSendLock(id, route, currentAgent, currentProvider) {
      let staged = pendingSwitches.get(id);
      const idle = () => !deps.inputQueue.isTurnRunning(id) && maker().getSession(id)?.isTurnRunning() !== true;
      try {
        if (route?.agentDeviceId) throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote execution is unavailable');
        if (route) {
          const crossEngine = route.agentKind !== currentAgent
            || (route.agentKind === 'acp' && route.providerId !== currentProvider);
          if (crossEngine) {
            const switched = await performSessionAgentSwitch(agentSwitchDeps, {
              sessionId: id, targetAgentKind: route.agentKind, model: route.model, providerId: route.providerId,
              effort: route.effort, fastMode: route.fastMode, configStaged: true,
            });
            if (switched.sameEngineSuperseded) throw new Error('The model selection was superseded');
          } else {
            await applyWithVerifiedModelWindow(confirmedContextWindow =>
              applySessionRuntimeSelection(id, route.model, route.providerId,
                { effort: route.effort as SessionRuntimeProfile['effort'], fastMode: route.fastMode,
                  ...(confirmedContextWindow === undefined ? {} : { confirmedContextWindow }) },
                { source: 'user', deferWhileRunning: true, sessionLockHeld: true, configStaged: true }));
          }
          staged = pendingSwitches.get(id);
        }
        if (!staged) return 'applied';
        if (!idle()) return 'staged';
        await applyPendingPick(id, undefined, undefined, pendingSwitches.revision?.(id), true);
        const settled = settleSystemRouteSwitchIntent({ stagedIntent: staged, remainingIntent: pendingSwitches.get(id), sessionIdle: idle() });
        if (settled === 'failed') throw new Error('The model selection could not be applied');
        return settled;
      } catch (error) {
        if (staged && pendingSwitches.get(id) === staged) imSessionControl.cancelPendingAgentSwitchForSession(id);
        throw error;
      }
    },
    async applyPiImModelSelectionUnderLock(id, model, providerId, previousRoute, options?:
      Parameters<ImRuntimePorts['sessionControl']['applyPiImModelSelectionUnderLock']>[4] & {
        assertSelectionCurrent?: () => void;
      }) {
      const result = await handleSetModel(id, model, providerId, undefined, undefined, {
        ...piModelSelectionUnderLockOptions(previousRoute, options),
        assertSelectionCurrent: options?.assertSelectionCurrent,
      });
      if (result.superseded || result.contextWindowConfirmationRequired) {
        throw new Error('Pi model selection needs confirmation or was superseded');
      }
      return { status: result.deferred ? 'deferred' : 'applied', generation: result.generation,
        effectiveProviderId: result.effectiveProviderId, effectiveModelId: result.effectiveModelId };
    },
    registerPendingCredentialSwitchForSession: (id, target) => registerPendingCredentialSwitchWith(accessPorts(), id, target),
    clearPendingCredentialSwitchForSession: (id, options) => clearPendingCredentialSwitchWith(accessPorts(), id, options),
    getPendingCredentialSwitchTarget: id => getPendingCredentialSwitchTargetWith(accessPorts(), id),
    wakeSessionInputAfterCredentialSwitch: id => wakeSessionInputAfterCredentialSwitchWith(accessPorts(), id),
  } satisfies Partial<ImRuntimePorts['sessionControl']>;

  const keepSessionTaskChoice = createKeepSessionTaskChoice({
    reconcileBotModelRoute: { acceptTaskChoice: async () => {} },
    updateScheduledPreference,
    onExplicitRouteSelected: sessionId => deps.inputQueue.cancelUsageLimitWait(sessionId),
  });
  function writeTaskRuntime<Kind extends EngineKind = AgentKind>(
    input: Parameters<ReturnType<typeof createSessionControlRuntimeWriter>>[0],
    sameOwner: () => boolean,
    check: () => void,
    readAcpProfile?: Parameters<typeof createSessionControlRuntimeWriter<Kind>>[0]['readAcpSessionRuntimeProfiles'],
  ) {
    return recoverRejectedRoute(input.targetSessionId, sameOwner, check, async bindRehydrated => {
        const applyRuntimeModel = createHandleSetModel(() => ({
          ...ports(), rehydrateColdPiRuntimeForWindowVerification: bindColdPiRehydration(bindRehydrated),
        }));
        const write = createSessionControlRuntimeWriter<Kind>(explicitPorts<Parameters<typeof createSessionControlRuntimeWriter<Kind>>[0]>({
          agentSwitchPending: pendingSwitches, agentSwitchDeps, assertModelRouteUsable, getDesktopProviderService: providerService,
          keepSessionTaskChoice, readSessionRuntimeProfiles,
          readAcpSessionRuntimeProfiles: readAcpProfile,
          readUsableAgentDeviceProviders, shouldApplyExclusiveProviderRerouteLive,
          applySessionRuntimeSelection: async (sessionId, model, provider, selection, options) => {
            const result = await applyRuntimeModel(sessionId, model, provider, undefined, selection, { ...options, assertSelectionCurrent: check });
            if (result.superseded && !sameOwner()) throw new HostRouteAdmissionError('Host account changed during plugin route selection');
            return result;
          },
          runtimeSelectionRequiresModelWindowConfirmation: result =>
            result.contextWindowConfirmationRequired !== undefined || result.contextTokensForConfirmation !== undefined,
          isSelfDeviceId: () => false,
          settlePendingRuntimeControlIfIdle: undefined,
          applyModelGroup: async ({ targetSessionId, modelGroup, expectedGeneration, beforeMutation, builtinSourceOnly, effort: requestedEffort, fastMode: requestedFastMode, writeConcrete }) => {
            const bridge = getModelGroupStartBridge();
            if (!bridge) {
              return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Model groups are unavailable on this Host.' };
            }
            await bridge.refresh?.();
            await beforeMutation?.();
            const resolved = await bridge.resolve({
              selection: { type: 'route', id: modelGroup },
              location: { agentDeviceId: null },
              context: {
                ...(typeof requestedEffort === 'string' && requestedEffort
                  ? { effort: requestedEffort, taskEffort: true as const }
                  : {}),
                ...(requestedFastMode ? { fastMode: requestedFastMode } : {}),
              },
            });
            await beforeMutation?.();
            if (resolved.outcome !== 'routed') {
              return {
                ok: false,
                errorCode: 'ROUTE_UNAVAILABLE',
                message: `Model group "${modelGroup}" has no available route right now.`,
              };
            }
            const resolvedIsAcp = resolved.route.agentKind === 'acp';
            if (resolvedIsAcp && builtinSourceOnly) {
              return {
                ok: false,
                errorCode: 'UNSUPPORTED_CAPABILITY',
                message: 'Plugin engine candidates in a model group cannot be applied to built-in-only runtime controls.',
              };
            }
            const resolvedHarness: EngineKind = resolved.route.agentKind === 'cc' ? 'claude-code' : resolved.route.agentKind;
            const currentProfiles = await readSessionRuntimeProfiles(targetSessionId)
              ?? (readAcpProfile ? await readAcpProfile(targetSessionId) : null);
            await beforeMutation?.();
            const result = await writeConcrete({
              targetSessionId,
              expectedGeneration,
              beforeMutation,
              preserveModelGroupBinding: true,
              patch: {
                ...workerModelGroupRouteAxes(
                  { agentKind: resolvedHarness, agentDeviceId: null },
                  currentProfiles?.effective,
                  Boolean(pendingSwitches.get(targetSessionId)),
                ),
                model: resolved.route.model,
                providerId: resolved.route.providerId,
                ...(requestedEffort === null
                  ? { effort: null }
                  : resolvedIsAcp
                    ? (isPluginEngineEffort(resolved.route.effort) ? { effort: resolved.route.effort as Effort } : {})
                    : resolved.route.effort
                      ? { effort: resolved.route.effort as Effort }
                      : {}),
                ...(requestedFastMode !== undefined
                  ? { fastMode: requestedFastMode }
                  : resolved.route.fastMode !== undefined
                    ? { fastMode: resolved.route.fastMode }
                    : {}),
              },
            });
            if (!result.ok) return result;
            try {
              if (resolved.decisionId) bridge.commit?.(resolved.decisionId);
            } catch {}
            bindModelGroupSession(
              targetSessionId,
              { type: 'route', id: modelGroup },
              modelGroupCandidateKey(resolved.route),
              Date.now(),
              requestedEffort !== undefined
                ? { taskEffort: true, ...(typeof requestedEffort === 'string' ? { taskEffortLevel: requestedEffort } : {}) }
                : {},
            );
            return { ...result, modelGroup };
          },
        }));
      return write(input);
    });
  }
  async function runHostModelGroupBeforeSend(
    sessionId: string,
    options: Parameters<typeof runModelGroupBeforeSend>[2],
    assertRoute?: () => void,
  ): Promise<{ switched: boolean }> {
    if (deps.inputQueue.isHeldForDesktop() || !deps.modelGroups) return { switched: false };
    const modelGroups = deps.modelGroups;
    return runModelGroupBeforeSend(
      {
        readSession: (sid) => modelGroups.readBeforeSendSessionRow(sid),
        evaluateTurnRouting: (sid, current, turn) => modelGroups.evaluateTurnRouting(sid, current, turn),
        readDeferredChoice: modelChoices.read,
        clearDeferredChoice: modelChoices.clear,
        settleAppliedChoice: (sid) => settleAppliedModelChoice(sid, undefined, assertRoute),
        retireScheduledBaseline,
        retargetScheduledBaseline,
        readNativeAccount: (providerId, nativeSessionId) => readHostModelGroupNativeAccount(providerId, nativeSessionId),
        readTaskAccount: (sessionId, providerId, nativeSessionId) => pluginEngineKeyFromProviderId(providerId)
          ? (nativeSessionId
            ? readSessionBoundPluginEngineAccount(sessionId, providerId, nativeSessionId)
            : readSessionBoundPluginEngineAccount(sessionId, providerId))
          : (nativeSessionId
            ? readSessionBoundSubscriptionAccount(sessionId, providerId, nativeSessionId)
            : readSessionBoundSubscriptionAccount(sessionId, providerId)),
        providerAccountSlot: (providerId) => {
          const pluginKey = pluginEngineKeyFromProviderId(providerId);
          if (pluginKey) return `acp:${pluginKey}`;
          const subRef = resolveSubscriptionPoolProvider(providerId);
          return subRef ? `sub:${subRef.kind}` : null;
        },
        clearPreparedTaskAccount: (sid, providerId) => clearSessionSubscriptionAccount(sid, providerId, assertRoute),
        applySameEngineRoute: ({ sessionId: sid, model, providerId, effort, fastMode, effortExplicit, fastExplicit, applyingUnattendedSelection, routeChangeAttribution }) =>
          applySessionRuntimeSelection(
            sid,
            model,
            providerId,
            { effort: (effort || null) as SessionRuntimeProfile['effort'], fastMode },
            {
              source: 'fallback',
              applyingUnattendedSelection,
              sessionLockHeld: true,
              configStaged: true,
              persistRoute: true,
              preserveModelGroupBinding: true,
              assertSelectionCurrent: assertRoute,
              effortExplicit: effortExplicit ?? Boolean(effort),
              fastExplicit: fastExplicit ?? Boolean(fastMode),
              routeChangeAttribution,
            },
          ),
        usesLocalSubscriptionAccounts: providerId => activeHostSubscriptionAccounts()?.serves(providerId) ?? false,
        performCrossSwitch: async ({ sessionId: sid, targetAgentKind, agentDeviceId, model, providerId, effort, fastMode, skipBootstrap,
          routeChangeAttribution, accountId, accountChanges, commitLocalRoute }) => {
          assertRoute?.();
          if (targetAgentKind === 'acp') return { switched: false };
          const localSubscriptionAccount = accountChanges
            ? activeHostSubscriptionAccounts()?.routedChange(sid, providerId, accountId, commitLocalRoute) : undefined;
          return performSessionAgentSwitch(agentSwitchDeps, {
            sessionId: sid,
            targetAgentKind,
            agentDeviceId,
            model,
            providerId,
            effort,
            fastMode,
            applyNow: true,
            skipBootstrap,
            ...(options?.scheduled ? { preferFallbackOnMissing: true } : {}),
            configStaged: true,
            preserveModelGroupBinding: true,
            assertSelectionCurrent: assertRoute,
            routeChangeAttribution,
            ...(localSubscriptionAccount ? { localSubscriptionAccount } : {}),
          });
        },
        writeSwitchNote: async (sid, note, clientId) => {
          assertRoute?.();
          await deps.createDbMessage(sid, {
            clientId,
            role: 'assistant',
            content: '',
            agentMeta: { pluginModelRoute: note },
          });
        },
        describeCause: (cause, detail) => modelGroups.describeTurnSwitchCause(cause, detail),
        onSwitchCandidateFailed: (target, error) => {
          const message = error instanceof Error ? error.message : String(error);
          const cooldown = modelGroupFailureCooldown({ reason: 'LAZY_CREATE_FAILED', message });
          if (!cooldown) return;
          recordRouteSourceFailure(activeOwnerScopeKey(), target, cooldown.kind, {
            ...(cooldown.providerWide ? { providerWide: true } : {}),
            diagnostic: {
              origin: 'before-send-candidate',
              trigger: modelGroupCooldownTrigger({ reason: 'LAZY_CREATE_FAILED', message }),
            },
          });
        },
        commitRoutePick: (decisionId) => modelGroups.commitTurnRoutePick(decisionId),
        runAsOwner: (work) => runOutsideDeviceLinkInvokeContext(work),
        bootstrapSwitchedSession: (sid) => agentSwitchDeps.bootstrapSwitchedSession(sid, assertRoute ? { assertCurrent: assertRoute } : undefined),
        assertRouteCurrent: assertRoute,
      },
      sessionId,
      options,
    );
  }

  const scheduledModel = createScheduledBoundModel({
    store: createScheduledModelBaselineStore({ broadcastSessionRuntimeProjection }),
    async readTask(sessionId) {
      const row = await readAgentSwitchSessionRow(sessionId);
      if (!row) return null;
      const accountId = !row.agentDeviceId && row.providerId ? readHostModelGroupTaskAccount(sessionId, row.providerId) : undefined;
      return { ...row, agentKind: dbToMakerEngineKind(row.agentKind), ...(accountId ? { accountId } : {}) };
    },
    isTurnRunning: isSessionInTurn,
    hasOpenTurn: sessionId => deps.inputQueue.isTurnRunning(sessionId),
    accounts: scheduledAccounts,
    hasUserPick: sessionId => isUserPendingAgentSwitchIntent(pendingSwitches.get(sessionId)),
    hasPendingRoute: sessionId => !!pendingSwitches.get(sessionId) || !!getPendingSessionRuntimeMutation(sessionId),
    bindingMatchesBaseline: (sessionId, baseline, profile, sdkSessionId) => {
      if (profile.providerId && hasConflictingSessionSubscriptionAccounts(sessionId, profile.providerId, sdkSessionId)) return false;
      const binding = peekModelGroupSessionBinding(sessionId);
      return !binding || (targetMatchesPickedKey(binding.pickedKey, {
        agentKind: profile.agentKind,
        providerId: baseline.providerId,
        model: baseline.model,
        agentDeviceId: baseline.agentDeviceId ?? profile.agentDeviceId ?? null,
        ...(baseline.accountId ? { accountId: baseline.accountId } : {}),
      }) && (baseline.accountId !== null || modelGroupCandidateAccountId(binding.pickedKey) === undefined));
    },
    reconcileBinding: (sessionId, baseline, profile) => {
      const binding = peekModelGroupSessionBinding(sessionId);
      const key = reconcileScheduledBindingTarget({
        binding,
        baseline,
        profile,
        candidates: () => {
          const config = readModelGroupsConfigForSelected();
          const route = binding ? findModelGroupRoute(config, binding.selection) : null;
          return route ? expandMergedSources(route, config).candidates : [];
        },
      });
      if (!key || !binding) return true;
      return bindModelGroupSession(sessionId, binding.selection, key, Date.now(), {
        ...(binding.taskEffort ? { taskEffort: true, taskEffortLevel: binding.taskEffortLevel } : {}),
        ...reconcileAlignmentOptions(binding, key),
      });
    },
    recoverCommittedBinding: (sessionId, _baseline, rawBaseline, profile, sdkSessionId, assertCurrent) =>
      recoverScheduledCommittedBinding({
        sessionId,
        rawBaseline,
        profile,
        binding: peekModelGroupSessionBinding(sessionId),
        nativeSessionId: sdkSessionId,
        readTaskAccount: (providerId, nativeSessionId) => readHostModelGroupTaskAccount(sessionId, providerId, nativeSessionId),
        readNativeAccount: (providerId, nativeSessionId) => readHostModelGroupNativeAccount(providerId, nativeSessionId),
        retire: retireScheduledBaseline,
        assertCurrent,
        readBinding: () => peekModelGroupSessionBinding(sessionId),
        bind: bindModelGroupSession,
        captureOwner: captureSessionRuntimeControlOwnerEpoch,
        ownerMatches: sessionRuntimeControlOwnerEpochMatches,
        logWarn: (message, detail) => deps.log.warn(message, detail),
      }),
    resolveSelection: createScheduledModelSelectionResolver({
      readRemoteProviders: readUsableAgentDeviceProviders,
      readSshCodexProviders: async () => throwRemoteTargetUnavailable('ssh', REMOTE_EXECUTION_UNSUPPORTED),
      resolveLocalSelection: async route => resolveScheduledModelSelection(route, await deps.listProviderViews()),
      async resolvePluginEngineSelection(route) {
        if (route.agentDeviceId) return throwRemoteTargetUnavailable('device', REMOTE_EXECUTION_UNSUPPORTED);
        const { fastMode: carriedFastMode, ...target } = route;
        const { model, effort, fastMode } = await admitLocalPluginEngineSwitchTarget({ ...target, carriedFastMode, providerId: route.providerId ?? '' });
        return { ...route, model, effort: (effort || null) as ScheduledModelSelection['effort'], fastMode };
      },
    }),
    async switchHarness(sessionId, route, { signal, restoring, check: assertCurrent }) {
      const localSubscriptionAccount = scheduledAccounts.switchTo(sessionId, route, restoring);
      const task = await getSessionRowSnapshot(sessionId);
      const { check, switchDeps, run } = captureRouteGuard(assertCurrent, true);
      return run(async () => {
        const result = await performSessionAgentSwitch({ ...switchDeps, pendingSwitches: undefined, onPendingSwitchChanged: undefined }, {
          sessionId, targetAgentKind: route.agentKind, model: route.model, agentDeviceId: route.agentDeviceId,
          providerId: route.providerId, effort: route.effort, fastMode: route.fastMode,
          ...(route.agentKind === 'pi' && route.thinking !== undefined ? { thinking: route.thinking } : {}),
          ...(route.permissionMode ? { permissionMode: route.permissionMode } : {}),
          ...(localSubscriptionAccount ? { localSubscriptionAccount } : {}),
          applyNow: true, configStaged: true, scheduledModelSwitch: true, signal,
          assertSelectionCurrent: check, beforeMutation: async () => check(),
        });
        if (task?.planModeEnabled && route.agentKind !== 'acp') {
          check();
          await persistSessionFields(sessionId, { planModeEnabled: true });
          await maker().getSession(sessionId)?.setPlanMode(true);
        }
        return result;
      });
    },
    async applyModel(sessionId, route, { signal, check: assertCurrent, restoring }) {
      const { check, applySelection, run } = captureRouteGuard(assertCurrent, true);
      await run(async () => {
        const thinking = await applyScheduledRuntimeModelSelection(applySelection, sessionId, route, signal, check, { restoring });
        if (thinking !== undefined && !maker().getSession(sessionId))
          agentSwitchDeps.rememberThinkingIntent?.({ agentKind: 'pi', model: route.model, providerId: route.providerId, thinking });
        if (!route.permissionMode) return;
        check();
        const live = maker().getSession(sessionId);
        if (live && live.stablePermissionModeState?.mode !== route.permissionMode) await live.setPermissionMode(route.permissionMode);
        const task = await getSessionRowSnapshot(sessionId);
        check();
        if (task?.permissionMode !== route.permissionMode) await persistSessionFields(sessionId, { permissionMode: route.permissionMode });
      });
    },
    async recoverDisabledBaseline(sessionId, expectedScheduledBaseline, options, check) {
      if (pendingSwitches.get(sessionId)) return false;
      return (await runHostModelGroupBeforeSend(sessionId, { ...options, expectedScheduledBaseline, hardDisabledOnly: true }, check)).switched;
    },
    createId: randomUUID,
    ownerEpoch: captureSessionRuntimeControlOwnerEpoch,
    onRestoreDeferred: (sessionId, error) => deps.log.warn('scheduled model baseline kept; sending on the current route', {
      sessionId, code: isIpcError(error) ? error.code : error instanceof Error ? error.name : 'unknown',
    }),
    refusal: reason => createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]).t(`logic.errors.${reason}`),
  });
  async function restoreScheduledModel(sessionId: string, options: { signal?: AbortSignal; assertRouteCurrent?: () => void } = {}) {
    if (deps.inputQueue.isHeldForDesktop()) return;
    const signal = deps.inputQueue.profileRouteStartupSignal();
    await scheduledModel.restoreBeforeSend(sessionId, options, () => { signal.throwIfAborted(); options.assertRouteCurrent?.(); });
  }

  async function reconcileStaleProviderGroupBinding(sessionId: string, check?: () => void): Promise<void> {
    if (!deps.clearProviderGroupBinding || deps.inputQueue.isHeldForDesktop() || isAppSessionBoundaryPending()) return;
    check?.();
    const binding = deps.readProviderGroupBinding(sessionId);
    if (!binding || binding.groupDeviceId) return;
    const row = await getSessionRowSnapshot(sessionId);
    check?.();
    if (!row || row.remoteHostId) return;
    const location = { agentDeviceId: row.agentDeviceId ?? null, providerId: row.providerId ?? null };
    if (!isProvablyStaleLocalProviderGroupBinding(binding, location, deps.readProviderGroup)) return;
    try {
      await deps.clearProviderGroupBinding(sessionId, { expectedBinding: binding });
    } catch (error) {
      check?.();
      deps.log.warn('runtime-selection: stale provider group binding reconcile failed', {
        sessionId,
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    imSessionControl,
    restoreScheduledModel,
    useScheduledModel: scheduledModel.use,
    prepareScheduledModelPreferences: (sessionId: string, override: boolean, modelGroupId: string | null, check: () => void) => override
      ? scheduledModel.begin(sessionId, modelGroupId, check)
      : scheduledModel.restoreBeforeSend(sessionId, { scheduled: true }, check),
    async readSessionRuntimeProfiles(sessionId: string) {
      await restoreIntent(sessionId);
      return readSessionRuntimeProfiles(sessionId);
    },
    readSessionRuntimeFallbackSettings: () => fallbackSettings.read(),
    async setSessionRuntimeForControl(input: Parameters<ReturnType<typeof createSessionControlRuntimeWriter>>[0], check: () => void) {
      const sameOwner = captureRouteOwner();
      const result = await writeTaskRuntime(input, sameOwner, check,
        id => readAcpSessionRuntimeProfiles(id, sid => maker().getSession(sid), pendingSwitches.get(id)));
      if (result.ok && sameOwner()) {
        const ownerCheck = () => {
          if (!sameOwner()) throwIpcError('PRECONDITION_FAILED', 'Host account changed');
          check();
        };
        await withSendToSessionLock(input.targetSessionId, () =>
          sameOwner() ? reconcileStaleProviderGroupBinding(input.targetSessionId, ownerCheck) : Promise.resolve());
      }
      return result;
    },
    commitSessionPermissionModeForControl: (
      sessionId: string, mode: string, beforeMutation?: () => Promise<void>, reportUnsupportedPiPermissionMode?: true,
    ) => commitSessionPermissionMode(sessionId, mode, false, beforeMutation, reportUnsupportedPiPermissionMode),
    assertReviewSettingsUnlocked,
    async applyPluginRoute(id: string, route: GhostModelRoute, assertVerdict: () => void, assertTurn: () => void) {
      const sameOwner = captureRouteOwner();
      const check = () => {
        try { assertTurn(); }
        catch (error) { throw new HostRouteAdmissionError('The originating Host turn changed', { cause: error }); }
        if (!sameOwner() || isAppSessionBoundaryPending() || deps.inputQueue.isHeldForDesktop())
          throw new HostRouteAdmissionError('The Host cannot persist a route for this turn');
        assertVerdict();
      };
      check();
      if (route.agentDeviceId) throw new Error('Host does not support remote execution');
      const generation = getSessionRuntimeControlSnapshot(id).generation;
      const profiles = await readSessionRuntimeProfiles(id);
      if (!profiles) throw new Error('Task runtime unavailable');
      check();
      const effective = profiles.pendingMutation?.profile ?? profiles.effective;
      const targetAgent = route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
      const selectHarness = targetAgent !== effective.agentKind || !!effective.agentDeviceId;
      const result = await writeTaskRuntime({ targetSessionId: id, expectedGeneration: generation,
          beforeMutation: async () => check(),
          patch: { ...(selectHarness ? { harness: targetAgent, agentDeviceId: null } : {}),
            model: route.model, providerId: route.providerId,
            ...(route.effort !== undefined ? { effort: route.effort as Effort } : {}),
            ...(route.fastMode !== undefined ? { fastMode: route.fastMode } : {}),
          },
      }, sameOwner, check);
      if (!result.ok) throw new Error(result.errorCode);
    },
    setOrcaWorkerRuntime(input: Parameters<ReturnType<typeof createSessionControlRuntimeWriter>>[0], check: () => void) {
      const sameOwner = captureRouteOwner();
      if (!input.builtinSourceOnly && isLocalWorkerAcpExit(input.patch)) {
        return writeTaskRuntime<EngineKind>(input, sameOwner, check,
          id => readAcpSessionRuntimeProfiles(id, sid => maker().getSession(sid), pendingSwitches.get(id)));
      }
      return writeTaskRuntime({ ...input, builtinSourceOnly: true }, sameOwner, check);
    },
    pendingSwitches,
    agentSwitchDeps,
    sessionRuntimeProjector,
    sessionRuntimeCleanup,
    maybeApplySessionRuntimeFallback,
    pendingSessionRuntimeFallbackRebuilds,
    admitLocalRoute,
    projectIntent,
    async readIntent(sessionId: string) {
      await restoreIntent(sessionId);
      return projectIntent(sessionId);
    },
    readDispatchRoute: (session: Pick<Session, 'id' | 'agentKind' | 'agentDeviceId'> & { readonly model?: string }) => {
      const intent = pendingSwitches.get(session.id);
      if (!intent) return undefined;
      const actualProviderId = getSessionProvider(session.id);
      const actualDeviceId = session.agentDeviceId ?? null;
      const targetProviderId = intent.providerId ?? null;
      const targetDeviceId = intent.targetAgentDeviceId === undefined ? actualDeviceId : intent.targetAgentDeviceId;
      return captureMessageDispatchRoute(
        {
          agentKind: session.agentKind,
          model: session.model ?? '',
          providerId: actualProviderId,
          agentDeviceId: actualDeviceId,
          ...(session.agentKind === 'acp' && !actualDeviceId ? { engineName: describePluginEngine(actualProviderId) ?? undefined } : {}),
        },
        {
          agentKind: intent.targetAgentKind,
          model: intent.model,
          providerId: targetProviderId,
          agentDeviceId: targetDeviceId,
          ...(intent.targetAgentKind === 'acp' && !targetDeviceId ? { engineName: describePluginEngine(targetProviderId) ?? undefined } : {}),
        },
        intent.preparationError,
      );
    },
    setEffort: async (sessionId: unknown, effort: unknown, options?: unknown) => {
      if (typeof sessionId === 'string' && sessionId && typeof effort === 'string'
          && !deps.inputQueue.isHeldForDesktop()) {
        await restoreIntent(sessionId);
      }
      const result = await setSessionEffort(sessionId, effort);
      if (
        typeof sessionId === 'string' && typeof effort === 'string'
        && options && typeof options === 'object'
        && (options as { taskChoice?: unknown }).taskChoice === true
      ) {
        markModelGroupSessionTaskEffort(sessionId, effort);
      }
      return result;
    },
    setFastMode: async (sessionId: unknown, requestedSpeed: unknown) => {
      if (typeof sessionId === 'string' && sessionId
          && (typeof requestedSpeed === 'boolean' || requestedSpeed === 'ultrafast')
          && !deps.inputQueue.isHeldForDesktop()) {
        await restoreIntent(sessionId);
      }
      return setSessionFastMode(sessionId, requestedSpeed);
    },
    setThinkingEnabled: (sessionId: unknown, enabled: unknown) => setSessionThinkingEnabled(sessionId, enabled),
    setPermissionMode: (sessionId: unknown, mode: unknown) => setSessionPermissionMode(sessionId, mode),
    setPlanMode: (sessionId: unknown, enabled: unknown) => setSessionPlanMode(sessionId, enabled),
    persistAgentPlanModeChange: (
      ports: Pick<Parameters<typeof persistAgentPlanModeChangeWith>[0], 'ownerDb' | 'sessionBindings'>,
      session: Parameters<typeof persistAgentPlanModeChangeWith>[1],
      event: Parameters<typeof persistAgentPlanModeChangeWith>[2],
    ) => persistAgentPlanModeChangeWith(explicitPorts<Parameters<typeof persistAgentPlanModeChangeWith>[0]>({ ...ports, persistSessionFields, log: deps.log }), session, event),
    setModel(sessionId: string, model: unknown, providerId: unknown, revision: unknown, selection: unknown,
      settings?: Pick<InternalRuntimeSelectionOptions, 'useStoredRoute'>) {
      deps.inputQueue.cancelUsageLimitWait(sessionId);
      const signal = deps.inputQueue.profileRouteStartupSignal();
      const scope = choiceScope();
      const assertAccess = getDeviceLinkInvokeContext()?.assertSessionModelSelectionAccess;
      const options: InternalRuntimeSelectionOptions = {
        source: 'user', useStoredRoute: settings?.useStoredRoute,
        assertSelectionCurrent: () => {
          signal.throwIfAborted();
          if (!scope || choiceScope() !== scope) throwIpcError('PRECONDITION_FAILED', 'Host account changed');
          assertAccess?.();
        },
      };
      return handleSetModel(sessionId, model, providerId, revision, selection, options);
    },
    switchAgent(params: Parameters<typeof performSessionAgentSwitch>[1]) {
      const guard = createSharedTaskSettingGuard(undefined, String(params.sessionId), { admitted: false });
      const assertSelectionCurrent = () => { assertRequestCurrent(); guard.admit(); };
      const run = async () => {
        const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
        const agentDeviceId = params.agentDeviceId === undefined && sessionId
          ? await readSessionAgentDeviceId(sessionId) : params.agentDeviceId;
        if (agentDeviceId) assertMayLeaveGroup(sessionId);
        return performSessionAgentSwitch(agentSwitchDeps, { ...params, assertSelectionCurrent });
      };
      return typeof params.sessionId === 'string' && params.sessionId ? withSendToSessionLock(params.sessionId, run) : run();
    },
    providerGroupSessionSwitch: providerGroupSessionSwitch(params => performSessionAgentSwitch({
      ...agentSwitchDeps,
      assertAgentDeviceRouteUsable: undefined,
      assertModelRouteUsable: async (agent, model, providerId, sessionId, targetAgentDeviceId, remoteHostId) => {
        if (targetAgentDeviceId) return undefined;
        return agentSwitchDeps.assertModelRouteUsable?.(agent, model, providerId, sessionId, targetAgentDeviceId, remoteHostId);
      },
    }, params)),
    async prepareBoundScheduleForSend(sessionId: string, options: {
      signal?: AbortSignal; modelOverride: boolean; assertCurrent(): void;
    }) {
      const profileSignal = deps.inputQueue.profileRouteStartupSignal();
      const assertCurrent = () => {
        options.assertCurrent();
        options.signal?.throwIfAborted();
        profileSignal.throwIfAborted();
      };
      assertCurrent();
      if (!options.modelOverride)
        await scheduledModel.restoreBeforeFire(sessionId, { scheduled: true, signal: options.signal }, assertCurrent);
      if (pendingSwitches.get(sessionId)) {
        await applyPendingPick(sessionId, { scheduled: true, signal: options.signal, routeLockHeld: true },
          assertCurrent, pendingSwitches.revision?.(sessionId));
      }
      if (!options.modelOverride) {
        await recoverRenamedSessionModelOnSend(sessionId, assertCurrent);
        assertCurrent();
        if (!pendingSwitches.get(sessionId)) {
          await runHostModelGroupBeforeSend(sessionId, {
            bootstrapAfterSwitch: true,
            scheduled: true,
            signal: options.signal,
          }, assertCurrent);
        }
      }
      assertCurrent();
    },
    async recoverBoundScheduleModelGroup(sessionId: string, recovery: ScheduledGroupRecovery, options: {
      signal?: AbortSignal; assertCurrent(): void;
    }): Promise<boolean> {
      const profileSignal = deps.inputQueue.profileRouteStartupSignal();
      const assertCurrent = () => {
        options.assertCurrent();
        options.signal?.throwIfAborted();
        profileSignal.throwIfAborted();
      };
      return recoverScheduledGroupBeforeSend(sessionId, recovery, options.signal, routeOptions => {
        assertCurrent();
        return runHostModelGroupBeforeSend(sessionId, routeOptions, assertCurrent);
      });
    },
    applyPendingAgentSwitchForControl: (sessionId: string, assertCurrent: () => void) =>
      applyPendingPick(sessionId, undefined, assertCurrent, pendingSwitches.revision?.(sessionId), true),
    async applyPendingAgentSwitch(sessionId: string, options?: HostPendingSwitchOptions) {
      if (options?.clientId && !options.scheduled && deps.inputQueue.scheduledQuotaOrigin(sessionId, options.clientId))
        options = { ...options, scheduled: true };
      if (!deps.inputQueue.isHeldForDesktop()) {
        const previous = pendingSwitches.get(sessionId);
        if (previous?.reselectionFailureCode === 'MODEL_SELECTION_UNAVAILABLE' && previous.blockedLocalInputClientId &&
            options?.clientId && previous.blockedLocalInputClientId !== options.clientId) {
          pendingSwitches.forget(sessionId);
        }
        await restoreIntent(sessionId);
      }
      const intent = pendingSwitches.get(sessionId);
      const assertPreparation = options?.assertPreparationCurrent;
      if (options && assertPreparation) {
        assertPreparation();
        if (!intent || intent.targetAgentKind !== 'pi' || intent.model !== options.expectedPiModel || intent.targetAgentDeviceId) {
          throwIpcError('PRECONDITION_FAILED', 'The selected Pi route is not ready');
        }
        const originalRuntime = maker().getSession(sessionId);
        await applyPendingPick(sessionId, options, assertPreparation, pendingSwitches.revision?.(sessionId));
        assertPreparation();
        if (pendingSwitches.get(sessionId)) {
          throwIpcError('PRECONDITION_FAILED', 'The selected Pi route is not ready');
        }
        const live = maker().getSession(sessionId);
        if (intent.deviceLinkModelSelectionOrigin !== 'owner' && live && live === originalRuntime && live.agentKind !== 'pi') {
          await maker().closeSessionIfCurrent(live, 'runtime-refresh');
          assertPreparation();
        }
        return;
      }
      const assertRoute = options?.assertRouteCurrent;
      assertRoute?.();
      if (!options?.scheduled) await restoreScheduledModel(sessionId, options);
      assertRoute?.();
      if (intent && !deps.inputQueue.isHeldForDesktop()) {
        await applyPendingPick(sessionId, options, assertRoute);
      }
      assertRoute?.();
      if (!deps.inputQueue.isHeldForDesktop() && !options?.scheduled) await recoverRenamedSessionModelOnSend(sessionId, assertRoute);
      assertRoute?.();
      await contextWindowBudgetReconcile.replayPendingSessionContextWindowBudgetUnderLock(sessionId, assertRoute);
      assertRoute?.();
      await reconcileStaleProviderGroupBinding(sessionId, assertRoute);
      assertRoute?.();
      if (!intent && !deps.inputQueue.isHeldForDesktop() && deps.modelGroups) {
        await runHostModelGroupBeforeSend(
          sessionId,
          {
            hasImages: options?.hasImages,
            autoResume: options?.autoResume,
            scheduled: options?.scheduled,
            signal: options?.signal,
          },
          assertRoute,
        );
      }
    },
    async prepareCleanSafetyRebuild(
      sessionId: string,
      options?: Parameters<typeof prepareCleanSafetyRebuildForSession>[2],
    ) {
      if (deps.inputQueue.isHeldForDesktop()) return false;
      return prepareCleanSafetyRebuildForSession(agentSwitchDeps, sessionId, options);
    },
    readPendingTarget: (sessionId: string) => projectPendingModelGroupTarget(pendingSwitches.get(sessionId)),
    getPendingSwitchIntent: (sessionId: string) => pendingSwitches.get(sessionId),
    markPendingModelGroupPick: (sessionId: string, pickedKey: string) => pendingSwitches.markModelGroupPick(sessionId, pickedKey),
    broadcastBindingProjection(sessionId: string): void {
      void broadcastSessionRuntimeProjection(sessionId).catch(() => undefined);
    },
    persistSessionFields,
    refreshContextSettings: (() => {
      let contextRefresh: Promise<void> = Promise.resolve();
      return (
        targets: readonly { agent: AgentKind; providerId: string; modelId: string }[] | undefined,
        inferProviderId: (model: string, agent: AgentKind) => string | null,
      ): Promise<void> => {
        const owner = getActiveAppSession();
        const assertCurrent = () => {
          const now = getActiveAppSession();
          if (isAppSessionBoundaryPending() || now.dataOwnerId !== owner.dataOwnerId || now.generation !== owner.generation) {
            throw new Error('OWNER_CHANGED');
          }
        };
        const next = contextRefresh.catch(() => undefined).then(() => {
          assertCurrent();
          const activeMaker = deps.getMakerIfReady();
          if (!activeMaker) return;
          return refreshActiveModelContextSettings({
            targets,
            inferProviderId,
            withSessionLock: withSendToSessionLock,
            applyPiRefresh: (sessionId, model, providerId) =>
              refreshPiModelSettingsUnderLock(handleSetModel, sessionId, model, providerId),
            hasPendingSelection: (sessionId) => {
              const pending = getPendingSessionRuntimeMutation(sessionId);
              return !!pendingSwitches.get(sessionId) ||
                (!!pending && isPendingSessionRuntimeRouteExplicit(sessionId, pending.generation));
            },
            assertCurrent,
            runtime: {
              maker: activeMaker,
              isSessionInTurn,
              registerPendingCredentialSwitch: (sessionId, target) => registerPendingCredentialSwitchWith(accessPorts(), sessionId, target),
              clearPendingCredentialSwitch: (sessionId, opts) => clearPendingCredentialSwitchWith(accessPorts(), sessionId, opts),
              wakeSessionInputQueue: sessionId => wakeSessionInputAfterCredentialSwitchWith(accessPorts(), sessionId),
              getPendingCredentialSwitch: sessionId => getPendingCredentialSwitchTargetWith(accessPorts(), sessionId),
              codexAuthInjection: deps.codexProxyAuthInjectionState(),
              logger: deps.log,
            },
          });
        });
        contextRefresh = next.catch(() => undefined);
        return next;
      };
    })(),
    onTurnSettled: settlement.settle,
    disposeTurnSettlements: settlement.dispose,
    holdTurnSettlements: settlement.hold,
    deferredTurnSettlements: settlement.pendingIds,
    registerPendingCredentialSwitch: (
      sessionId: string,
      target: Parameters<typeof registerPendingCredentialSwitchWith>[2],
    ) => registerPendingCredentialSwitchWith(accessPorts(), sessionId, target),
    hasPendingCredentialSwitch: (sessionId: string) => pendingCredentialSwitchService.has(sessionId),
    clearIntent(sessionId: string) {
      pendingSwitches.forget(sessionId);
    },
    capturePendingSwitchForRestart(sessionId: string) {
      return capturePendingAgentSwitchForClear(pendingSwitches, sessionId);
    },
    clearPendingSwitchForRestart(sessionId: string, captured: unknown) {
      return clearPendingAgentSwitchIfUnchanged(
        pendingSwitches,
        sessionId,
        captured as Awaited<ReturnType<typeof capturePendingAgentSwitchForClear>>,
      );
    },
    publishPendingSwitchCleared(sessionId: string) {
      appliedContextWindowBudgets.delete(sessionId);
      broadcastSessionPatched(sessionId, { agentSwitchIntent: null, agentSwitchIntentCanceled: true });
      if (peekModelGroupSessionBinding(sessionId)) {
        void broadcastSessionRuntimeProjection(sessionId).catch(error => {
          if (error instanceof Error && error.name === 'AbortError') return;
          deps.log.warn('IM lane reset runtime projection failed', { code: 'RUNTIME_PROJECTION_FAILED' });
        });
      }
    },
    onSessionClosed,
    rehydrateColdPiRuntimeForWindowVerification,
    attachMaker(target: Pick<Maker, 'on'>): () => void {
      return target.on(event => {
        if (event.type === 'session:closed') onSessionClosed(event.sessionId, event.session);
      });
    },
  };
}

type HostRuntimeSelection = ReturnType<typeof createHostRuntimeSelection>;

export function bindHostSessionRuntimeHooks(selection: {
  sessionRuntimeProjector: SessionRuntimeProjector;
  sessionRuntimeCleanup(sessionId: string): void;
}): () => void {
  setAppSessionCommitBoundaryHook(() => clearOwnerScopedSessionRuntimeSelection());
  setSessionRuntimeProjector(selection.sessionRuntimeProjector);
  setSessionRuntimeCleanup(selection.sessionRuntimeCleanup);
  return () => {
    setAppSessionCommitBoundaryHook(null);
    setSessionRuntimeProjector(null);
    setSessionRuntimeCleanup(null);
  };
}

export function hostRuntimeSelectionQueueHooks(
  getSelection: () => Pick<HostRuntimeSelection,
    'applyPendingAgentSwitch' | 'hasPendingCredentialSwitch' | 'onTurnSettled' | 'deferredTurnSettlements' | 'holdTurnSettlements' | 'disposeTurnSettlements' | 'persistAgentPlanModeChange'
    | 'maybeApplySessionRuntimeFallback' | 'pendingSessionRuntimeFallbackRebuilds' | 'admitLocalRoute' | 'readDispatchRoute'>
    & Partial<Pick<HostRuntimeSelection, 'prepareCleanSafetyRebuild' | 'getPendingSwitchIntent'>>,
  ports: { isSessionRestarting(sessionId: string): boolean; afterTurnSettled?(sessionId: string): void },
) {
  return {
    applyPendingAgentSwitch: (sessionId: string, options?: HostPendingSwitchOptions) =>
      getSelection().applyPendingAgentSwitch(sessionId, options),
    prepareCleanSafetyRebuild: (
      sessionId: string,
      options?: Parameters<typeof prepareCleanSafetyRebuildForSession>[2],
    ) => getSelection().prepareCleanSafetyRebuild?.(sessionId, options) ?? Promise.resolve(false),
    readDispatchRoute: (...args: Parameters<HostRuntimeSelection['readDispatchRoute']>) =>
      getSelection().readDispatchRoute(...args),
    hasPendingCredentialSwitch: createDeferredRestartQueueGate(explicitPorts<Parameters<typeof createDeferredRestartQueueGate>[0]>({
      hasPendingCredentialSwitchEntry: (sessionId: string) => getSelection().hasPendingCredentialSwitch(sessionId),
      isSessionRestarting: (sessionId: string) => ports.isSessionRestarting(sessionId),
    })),
    hasPendingCredentialSwitchEntry: (sessionId: string) => getSelection().hasPendingCredentialSwitch(sessionId),
    hasPendingAgentSwitch: (sessionId: string) => Boolean(getSelection().getPendingSwitchIntent?.(sessionId)),
    disposeTurnSettlements: () => getSelection().disposeTurnSettlements(),
    holdTurnSettlements: (tasks: Iterable<string>) => getSelection().holdTurnSettlements(tasks),
    deferredTurnSettlements: () => getSelection().deferredTurnSettlements(),
    onSessionSettled: (sessionId: string) => getSelection().onTurnSettled(sessionId),
    afterTurnSettled: ports.afterTurnSettled,
    persistAgentPlanModeChange: (...args: Parameters<HostRuntimeSelection['persistAgentPlanModeChange']>) =>
      getSelection().persistAgentPlanModeChange(...args),
    maybeApplySessionRuntimeFallback: (...args: Parameters<HostRuntimeSelection['maybeApplySessionRuntimeFallback']>) =>
      getSelection().maybeApplySessionRuntimeFallback(...args),
    pendingSessionRuntimeFallbackRebuilds: {
      set: (session: Session, attemptToken: number) => getSelection().pendingSessionRuntimeFallbackRebuilds.set(session, attemptToken),
      delete: (session: Session) => getSelection().pendingSessionRuntimeFallbackRebuilds.delete(session),
    },
    admitLocalRoute: (...args: Parameters<HostRuntimeSelection['admitLocalRoute']>) => getSelection().admitLocalRoute(...args),
  };
}

