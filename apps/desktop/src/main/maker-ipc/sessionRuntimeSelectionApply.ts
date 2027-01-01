import { isAcpSpeedNotOfferedError } from '@cindy/maker-shared/error-redaction';
import { assertStandardSpeedHonored, pluginEngineSelectionSpeed } from './pluginEngineSessionAdmission.js';
import { landedModelChoice, type SessionModelChoiceCommit } from '../localDb/sessionModelChoice.js';
import { acpHarnessKeyFromProviderId, acpHostProviderIdFromProviderId, type AgentKind, type Maker, type Session, type SessionMeta } from '@cindy/maker-core';
import { throwIpcError } from '../utils/ipcValidate.js';
import { modelSwitchNamesSuffix } from '../../shared/modelSwitchNames.js';
import { throwContextUsageUnknownError } from './contextUsageUnknownError.js';
import { sessions } from '../localDb/schema.js';
import { hasFreshPendingHandoff } from '../localDb/agentHandoffPendingQueries.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin, deviceLinkInvokeControllerSupports } from '../device-link/invoke-context.js';
import { normalizeSessionProviderId, getSessionProvider, hasSessionProvider, setSessionProvider, hydrateSessionProvider, clearSessionProvider } from '../maker-host/session-provider-store.js';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL, isPluginEngineEffort } from '../../shared/pluginEngines.js';
import { syncPluginEngineLiveModel } from '../plugin-engine-accounts/agent.js';
import { preparePluginEngineModelSwitch } from '../plugin-engine-accounts/failover.js';
import { getSessionFastMode, getSessionEffort, setSessionEffort, setSessionFastMode } from '../maker-host/session-effort-store.js';
import { customProviderExists, getCustomProvider } from '../maker-host/custom-provider-store.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { sessionRuntimeControlOwnerEpochMatches, acceptSessionRuntimeMutation, getSessionRuntimeControlSnapshot, captureSessionRuntimeControlOwnerEpoch, resolveSessionRuntimeRefreshEffort, resolveSessionRuntimeAxes, deferSessionRuntimeAxisMutation, recordRecoveredSessionRuntimeMutation, recordRecoveredSessionRuntimeAxisMutation, recordUserSessionRuntimeMutation, settlePendingSessionRuntimeMutation, acceptSessionRuntimeAxisMutation, recordSessionRuntimeRouteChange } from './sessionRuntimeControl.js';
import { withRehydrateCloseSuppressed } from '../maker-host/rehydrateCloseSuppression.js';
import { eq } from 'drizzle-orm';
import { buildDeferredRuntimeSelectionProfile, shouldSkipColdPiWindowRehydration, planUserRuntimeModelSwitch } from '../../shared/runtimeModelSwitchGate.js';
import { modelSwitchPreservesContextWindow } from '../../shared/modelSwitchAssessment.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { findCatalogModel, effectiveSourceIdForModel, uniqueRenamedSessionModelId, actualSourceIdForModel, isLocalOnlyProviderForAgent } from '@cindy/model-providers';
import { parseOrcaRemoteLead } from '../../shared/orcaRemoteWorker.js';
import { isSupportedRuntimeEffort, resolveRetainedRuntimeEffort, applyRuntimeSelectionAxesWithRecovery } from './runtimeSelectionAxes.js';
import { lookupVerifiedContextWindow, hasModelWindowContextToProtect } from './contextOverflowRollover.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import { normalizeDeviceLinkSetModelWireArgs } from './setModelWireArgs.js';
import { CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1 } from '@cindy/device-link';
import { resolveCurrentSetModelProviderId, resolveSetModelGuardProviderId, resolveExclusiveSetModelReroute } from '../maker-host/model-route-guard.js';
import { readSshCodexModelList, assertSshCodexModel } from '../remote-ssh/codex-model-list.js';
import { isExplicitAgentSwitchIntent, projectPendingAgentSwitchIntent, rememberExplicitAgentSelection } from './sessionAgentSwitchHandler.js';
import { assertStoredLocalModelAvailable } from './modelRouteAdmission.js';
import { closeRejectedRuntimeAndRestoreControlStores, applyRuntimeSetModelChange } from './runtimeSetModel.js';
import { getSessionLastLiveUsage } from './sessionLastLiveUsage.js';
import { describeMissingColdPiConnection, describeMissingColdPiModel, isMissingSavedCustomModel, isMissingSavedCustomProvider, logColdPiRehydrationFailure, reportColdPiRehydrationFailure, ColdPiRehydrationError } from './coldPiRehydrationFailure.js';
import { classifyColdPiRehydrationOutcome } from './coldPiRehydration.js';
import { resolveVerifiedContextWindow } from '../maker-host/catalog-to-descriptors.js';
import { resolveModelSwitchWindows, resolveFinalPiSwitchWindow, resolveModelSwitchContextTokens, describeModelWindowGateFailure } from './modelSwitchGateInput.js';
import { codexThreadTransferSourcePredicate, relinkCodexProviderThread, commitCodexThreadTransfer } from './codexProviderThreadRelink.js';
import { CredentialModeSwitchBusyError } from '../maker-host/codex-credential-switch.js';
import { withSendToSessionLock } from './sendToSessionLock.js';
import type { ModelWindowSwitchPreparationResult } from './contextOverflowRollover.js';
import { rebuildForAccountChange, type createContextOverflowRollover } from './contextOverflowRollover.js';
import type { FallbackRouteProfile, SessionRuntimeAxisPatch, SessionRuntimeMutationSource, SessionRuntimeProfile, SessionRuntimeRouteChangeActor, SessionRuntimeRouteChangeAttribution } from './sessionRuntimeControl.js';
import type { MakerSessionAgentSwitchHandlerDeps, PendingAgentSwitchIntent, PendingAgentSwitchRegistry } from './sessionAgentSwitchHandler.js';
import type { createSharedTaskSettingGuard } from './sharedTaskSetting.js';
import {
  projectDeferredCredentialSwitchIntent,
  type PendingCredentialSwitch,
  type PendingCredentialSwitchService,
  type PendingCredentialSwitchTarget,
} from './pendingCredentialSwitch.js';
import type { AgentInputCoordinator } from './agent-input-coordinator.desktop.js';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import type { Logger } from '../logger.js';
import type { createColdPiRehydrationForWindowVerification } from './coldPiRehydration.js';
import type { createBotModelRouteReconciler } from './botModelRouteReconciler.js';
import { markModelGroupSessionTaskEffort, unbindModelGroupSession } from '../model-groups/sessionBindings.js';
import { applyScheduledBaselineSelection } from './scheduledBaselineSelection.js';
import { captureCodexSourceReselection, clearCodexSourceReselection, codexSourceReselectionReceipt, readCodexSourceReselection, recordCodexSourceReselection } from '../subscription-accounts/codexSourceReselection.js';
import type { ReadUsableAgentDeviceProviders } from './sessionRuntimeAxisSettings.js';
import type { ScheduledModelPreferencePatch } from './scheduledModelSelection.js';

export type InternalRuntimeSelectionOptions = {
  switchOfferAdmission?: import('./sessionRuntimeFallback.js').SwitchOfferAdmission;
  source: 'user' | SessionRuntimeMutationSource;
  pendingSelectionAccess?: ReturnType<typeof createSharedTaskSettingGuard>;
  runtimeSource?: 'agent';
  configStaged?: boolean;
  assertSelectionCurrent?: () => void;
  assertScheduledModelCurrent?: () => void;
  beforeMutation?: () => Promise<void>;
  sessionLockHeld?: boolean;
  useStoredRoute?: boolean;
  applyingUserSelectionOnSend?: boolean;
  reselectBuiltinCodexSource?: true;
  modelChoiceCommit?: SessionModelChoiceCommit;
  requireStoredLocalModel?: true;
  deviceLinkModelSelectionOrigin?: 'owner' | 'scoped';
  nextInputChars?: number;
  refreshPiConfiguration?: boolean;
  applyingUnattendedSelection?: boolean;
  applyingPiCredentialPending?: boolean;
  previousPiRoute?: { model: string; providerId: string | null };
  expectedGeneration?: number;
  deferWhileRunning?: boolean;
  applyingPendingGeneration?: number;
  previousProfile?: FallbackRouteProfile;
  effectiveProfile?: SessionRuntimeProfile;
  credentialSelectionAxes?: { effort: boolean; fastMode: boolean };
  effortExplicit?: boolean;
  fastExplicit?: boolean;
  routeExplicit?: boolean;
  persistRenamedSessionModel?: boolean;
  persistRoute?: boolean;
  preserveModelGroupBinding?: boolean;
  modelGroupPickedKey?: string;
  routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
};

export interface PiModelSelectionOptions {
  source?: 'user' | 'agent';
  refreshPiConfiguration?: boolean;
  applyingUnattendedSelection?: boolean;
  routeChangeAttribution?: SessionRuntimeRouteChangeAttribution;
}

export function piModelSelectionUnderLockOptions(
  previousRoute: { model: string; providerId: string | null } | null,
  options?: PiModelSelectionOptions,
): InternalRuntimeSelectionOptions {
  return {
    source: options?.source ?? 'user', sessionLockHeld: true, applyingUserSelectionOnSend: true,
    ...(previousRoute ? { previousPiRoute: previousRoute } : {}),
    ...(options?.refreshPiConfiguration ? { refreshPiConfiguration: true } : {}),
    ...(options?.applyingUnattendedSelection ? { applyingUnattendedSelection: true } : {}),
    ...(options?.routeChangeAttribution ? { routeChangeAttribution: options.routeChangeAttribution } : {}),
  };
}

export type ApplySessionRuntimeSelection = (
  sessionId: string,
  model: string,
  providerId: string | null | undefined,
  selection: {
    effort: SessionRuntimeProfile['effort'];
    fastMode: boolean | 'ultrafast';
    confirmedContextWindow?: number;
    thinking?: boolean;
  },
  options: InternalRuntimeSelectionOptions,
) => Promise<{
  deferred: boolean;
  superseded: boolean;
  generation?: number;
  pendingUntilSend?: boolean;
  persistedRoute?: true;
  effectiveProviderId?: string | null;
  effectiveModelId?: string;
  effectiveEffort?: string;
  contextWindowConfirmationRequired?: number;
  contextTokensForConfirmation?: number;
  currentContextWindowForConfirmation?: number;
  deferForAccountHandoff?: true;
  commitSubscriptionHandoff?: () => boolean;
}>;

export interface SessionRuntimeSelectionPorts {
  maker: Maker;
  needsSubscriptionAccountHandoff: typeof import('../subscription-accounts/runtime.js').needsSubscriptionAccountHandoff | undefined;
  agentSwitchPending: PendingAgentSwitchRegistry;
  broadcastSessionRuntimeProjection: (sessionId: string, baselineOverride?: SessionRuntimeProfile) => Promise<void>;
  assertReviewSettingsUnlocked: (sessionId: string, sendLockHeld?: boolean) => Promise<void>;
  canApplyAutomaticRuntimeSelection: (sessionId: string, expectedGeneration?: number) => boolean;
  applyAgentDeviceRuntimeSelection: (input: AgentDeviceRuntimeSelectionInput) => ReturnType<ApplySessionRuntimeSelection>;
  assertModelRouteUsable: (agent: AgentKind, model: string, providerId: string | null, remoteHostId?: string | null, unavailableCode?: 'MODEL_SELECTION_UNAVAILABLE') => Promise<string | undefined>;
  readUsableAgentDeviceProviders?: ReadUsableAgentDeviceProviders;
  agentSwitchDeps: MakerSessionAgentSwitchHandlerDeps;
  resolvePendingRuntimeAxisPatch: (sessionId: string, patch: SessionRuntimeAxisPatch) => Promise<SessionRuntimeAxisPatch>;
  rehydrateColdPiRuntimeForWindowVerification: ReturnType<typeof createColdPiRehydrationForWindowVerification>;
  updateScheduledPreference: (sessionId: string, patch: ScheduledModelPreferencePatch | null, expectedBaseline?: string | null, repicked?: boolean) => Promise<unknown>;
  updateRouteEffort?: (sessionId: string, effort: string, assertCurrent: () => void) => Promise<boolean>;
  reconcileBotModelRoute: Pick<ReturnType<typeof createBotModelRouteReconciler>, 'acceptTaskChoice'>;
  log: Logger;
  localModelWindowSwitchErrorCode: (code: IpcErrorCode) => IpcErrorCode;
  wakeSessionInputAfterCredentialSwitch: (sessionId: string) => void;
  pendingCredentialSwitchHolder: PendingCredentialSwitchService | null;
  clearPendingCredentialSwitchForSession: (sessionId: string, opts?: { wake?: boolean }) => void;
  isSessionInTurn: (sessionId: string) => boolean;
  contextOverflowRolloverHolder: ReturnType<typeof createContextOverflowRollover> | null;
  getPendingCredentialSwitchTarget: (sessionId: string) => PendingCredentialSwitchTarget | undefined;
  captureSharedTaskSettingGuard: (sessionId: string) => ReturnType<typeof createSharedTaskSettingGuard>;
  registerPendingCredentialSwitchForSession: (sessionId: string, target: PendingCredentialSwitchTarget) => Promise<void>;
  agentInputCoordinatorHolder: Pick<AgentInputCoordinator, 'refreshQueuedRoute' | 'accountSelectionReplay'> | null;
  getSessionDbAgentKind: typeof import('../messagePersistBroadcaster.desktop.js').getSessionDbAgentKind;
  broadcastSessionPatched: typeof import('../localDb/ipc/sessions.js').broadcastSessionPatched;
  persistSessionFields: typeof import('../localDb/ipc/sessions.js').persistSessionFields;
  markRemoteSettingPersistedInsideHandler: typeof import('../device-link/dispatch.desktop.js').markRemoteSettingPersistedInsideHandler;
  getDesktopProviderService: () => Pick<ReturnType<typeof import('../maker-host/createDesktopProviderService.js').getDesktopProviderService>, 'listProviders'>;
  resolveConfiguredContextWindow: typeof import('../maker-host/model-context-settings.js').resolveConfiguredContextWindow;
  readStoredSessionContextWindowBudget: typeof import('../maker-host/model-context-settings.js').readStoredSessionContextWindowBudget;
  listSshCodexProviders: typeof import('../maker-host/index.js').listSshCodexProviders;
  getCodexProxyAuthInjectionState: typeof import('../maker-host/codex-proxy-host.desktop.js').getCodexProxyAuthInjectionState;
  recordSessionContextSnapshot: typeof import('../sessionSpendBroadcaster.js').recordSessionContextSnapshot;
}

export interface AgentDeviceRuntimeSelectionInput {
  sessionId: string;
  model: string;
  providerId: unknown;
  atomicSelection: { effort: SessionRuntimeProfile['effort']; fastMode: boolean | 'ultrafast'; thinking?: boolean } | undefined;
  confirmedContextWindow?: number;
  internalOptions: InternalRuntimeSelectionOptions;
  runtimeStatus: {
    source: string | null;
    orcaRole: string | null;
    agentKind: string;
    providerId: string | null;
    effort: string | null;
    fastMode: boolean | 'ultrafast';
    agentDeviceId: string | null;
    model: string | null;
    sdkSessionId: string | null;
    scheduledModelBaseline?: string | null;
  };
  assertRuntimeOwnerCurrent(): void;
  assertSharedTaskCurrent: { admit(): void };
  applyModelChoicePermission?(): Promise<void>;
  supersededByOwnerBoundary(): boolean;
}

type BuiltinSessionsMaker = {
  getSession(sessionId: string): (Session & { agentKind: AgentKind }) | undefined;
  getSessionMeta(sessionId: string): Promise<(SessionMeta & { agentKind: AgentKind }) | null>;
} & Maker;

export async function refreshPiModelSettingsUnderLock(
  handleSetModel: ReturnType<typeof createHandleSetModel>,
  sessionId: string,
  model: string,
  providerId: string | null,
): Promise<void> {
  const result = await handleSetModel(sessionId, model, providerId, undefined, undefined, {
    source: 'agent', sessionLockHeld: true, applyingUserSelectionOnSend: true,
    expectedGeneration: getSessionRuntimeControlSnapshot(sessionId).generation, refreshPiConfiguration: true,
  });
  const target = result.contextWindowConfirmationRequired;
  if (!target) return;
  const current = result.currentContextWindowForConfirmation;
  if (current && target < current) {
    throwIpcError('MODEL_CONTEXT_LIMIT_SMALLER_WINDOW', 'A task needs confirmation for a smaller context window');
  }
  if (result.contextTokensForConfirmation && result.contextTokensForConfirmation > 0) {
    throwIpcError('MODEL_CONTEXT_LIMIT_HIGH_USAGE', 'A task needs confirmation due to high context usage');
  }
  throwIpcError('PRECONDITION_FAILED', 'Model settings refresh requires context window confirmation');
}

export function createHandleSetModel(bindPorts: () => SessionRuntimeSelectionPorts) {
  const handleSetModel = async (
    sessionId: unknown,
    model: unknown,
    providerId: unknown,
    expectedAgentSwitchRevision: unknown,
    selection: unknown,
    internalOptions: InternalRuntimeSelectionOptions,
  ): ReturnType<ApplySessionRuntimeSelection> => {
    const {
      maker: makerPort,
      needsSubscriptionAccountHandoff,
      agentSwitchPending,
      broadcastSessionRuntimeProjection: publishProjection,
      assertReviewSettingsUnlocked,
      canApplyAutomaticRuntimeSelection,
      applyAgentDeviceRuntimeSelection,
      assertModelRouteUsable,
      readUsableAgentDeviceProviders,
      agentSwitchDeps,
      resolvePendingRuntimeAxisPatch,
      rehydrateColdPiRuntimeForWindowVerification,
      updateScheduledPreference,
      updateRouteEffort,
      reconcileBotModelRoute,
      log,
      localModelWindowSwitchErrorCode,
      wakeSessionInputAfterCredentialSwitch,
      pendingCredentialSwitchHolder,
      clearPendingCredentialSwitchForSession,
      isSessionInTurn,
      contextOverflowRolloverHolder,
      getPendingCredentialSwitchTarget,
      captureSharedTaskSettingGuard,
      registerPendingCredentialSwitchForSession,
      agentInputCoordinatorHolder,
      getSessionDbAgentKind,
      broadcastSessionPatched: publishPatch,
      persistSessionFields: persistFields,
      markRemoteSettingPersistedInsideHandler,
      getDesktopProviderService,
      resolveConfiguredContextWindow,
      readStoredSessionContextWindowBudget,
      listSshCodexProviders,
      getCodexProxyAuthInjectionState,
      recordSessionContextSnapshot,
    } = bindPorts();
    const admission = internalOptions.switchOfferAdmission;
    const assertDelivery = admission?.assertDeliveryCurrent ?? admission?.assertCurrent;
    const broadcastSessionRuntimeProjection = admission?.publishProjection ?? publishProjection;
    const broadcastSessionPatched: typeof publishPatch = admission ? (...args) => {
      assertDelivery?.();
      publishPatch(...args);
    } : publishPatch;
    const persistSessionFields: typeof persistFields = admission
      ? (id, patch, options) => persistFields(id, patch, {
          ...options,
          assertCurrent: admission.assertCurrent,
          assertDeliveryCurrent: assertDelivery,
        })
      : persistFields;
    if (typeof sessionId !== 'string' || typeof model !== 'string') {
      throwIpcError('INVALID_PARAMS', 'sessionId + model required');
    }
    if (agentSwitchPending.restore) {
      const owner = captureSessionRuntimeControlOwnerEpoch();
      await agentSwitchPending.restore(sessionId);
      if (!sessionRuntimeControlOwnerEpochMatches(owner)) return { deferred: false, superseded: true };
    }
    const requestedModelId = model;
    const normalizedWireArgs =
      internalOptions.source === 'user'
        ? normalizeDeviceLinkSetModelWireArgs(
            isDeviceLinkInvoke(),
            deviceLinkInvokeControllerSupports(
              CONTROLLER_CAPABILITY_SET_MODEL_EXPLICIT_PROVIDER_NULL_V1,
            ),
            providerId,
            expectedAgentSwitchRevision,
            selection,
          )
        : { providerId, expectedAgentSwitchRevision, selection };
    providerId = normalizedWireArgs.providerId;
    expectedAgentSwitchRevision = normalizedWireArgs.expectedAgentSwitchRevision;
    selection = normalizedWireArgs.selection;
    if (providerId !== undefined && providerId !== null && typeof providerId !== 'string') {
      throwIpcError('INVALID_PARAMS', 'providerId must be string, null, or undefined');
    }
    if (
      expectedAgentSwitchRevision !== undefined &&
      (typeof expectedAgentSwitchRevision !== 'number' ||
        !Number.isSafeInteger(expectedAgentSwitchRevision) ||
        expectedAgentSwitchRevision < 0)
    ) {
      throwIpcError('INVALID_PARAMS', 'expectedAgentSwitchRevision must be a non-negative integer');
    }
    const confirmedContextWindow = (selection as { confirmedContextWindow?: unknown } | undefined)
      ?.confirmedContextWindow;
    const selectionEffort = (selection as { effort?: unknown } | undefined)?.effort;
    const selectionThinking = (selection as { thinking?: unknown } | undefined)?.thinking;
    if (selectionThinking !== undefined && typeof selectionThinking !== 'boolean') {
      delete (selection as { thinking?: unknown }).thinking;
    }
    if (
      selection !== undefined &&
      (selection === null ||
        typeof selection !== 'object' ||
        Array.isArray(selection) ||
        (!isSupportedRuntimeEffort(selectionEffort) &&
          selectionEffort !== null) ||
        (typeof (selection as { fastMode?: unknown }).fastMode !== 'boolean' &&
          (selection as { fastMode?: unknown }).fastMode !== 'ultrafast'))
    ) {
      throwIpcError('INVALID_PARAMS', 'selection must contain effort + fastMode');
    }
    if (
      confirmedContextWindow !== undefined &&
      (typeof confirmedContextWindow !== 'number' ||
        !Number.isSafeInteger(confirmedContextWindow) ||
        confirmedContextWindow <= 0)
    ) {
      throwIpcError('INVALID_PARAMS', 'confirmedContextWindow must be a positive integer');
    }
    if (isDeviceLinkInvoke() && confirmedContextWindow !== undefined) {
      throwIpcError(
        'PRECONDITION_FAILED',
        'remote model-window confirmation is unsupported; runtime selection was not changed',
      );
    }
    let atomicSelection = selection as
      { effort: SessionRuntimeProfile['effort']; fastMode: boolean | 'ultrafast'; thinking?: boolean; taskChoice?: true } | undefined;
    const reselectBuiltinCodexSource = providerId === 'openai' && internalOptions.source === 'user'
      && !isDeviceLinkInvoke() && !internalOptions.configStaged && !internalOptions.runtimeSource
      && !internalOptions.preserveModelGroupBinding && !internalOptions.modelGroupPickedKey
      && (internalOptions.reselectBuiltinCodexSource === true || atomicSelection?.taskChoice === true);
    const credentialSelectionAxes = internalOptions.credentialSelectionAxes ?? {
      effort: atomicSelection !== undefined && internalOptions.configStaged !== true,
      fastMode: atomicSelection !== undefined && internalOptions.configStaged !== true,
    };
    const runtimeOwnerEpoch = captureSessionRuntimeControlOwnerEpoch();
    const assertSharedTaskCurrent = internalOptions.pendingSelectionAccess ?? captureSharedTaskSettingGuard(sessionId);
    const assertRuntimeOwnerCurrent = (): void => {
      assertSharedTaskCurrent();
      internalOptions.assertSelectionCurrent?.();
      if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'app session changed during runtime selection; request dropped',
        );
      }
    };
    const assertPostCommitOwnerCurrent = (): void => {
      assertSharedTaskCurrent();
      if (assertDelivery) assertDelivery();
      else internalOptions.assertSelectionCurrent?.();
      if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'app session changed during runtime selection; request dropped',
        );
      }
    };
    const supersededByOwnerBoundary = (committed = false): boolean => {
      if (committed) assertDelivery?.();
      else admission?.assertCurrent();
      assertSharedTaskCurrent();
      if (sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) return false;
      if (internalOptions.source === 'user') {
        if (committed) assertPostCommitOwnerCurrent();
        else assertRuntimeOwnerCurrent();
      }
      return true;
    };
    const applyLocked = async () => {
      let model = requestedModelId;
      await assertReviewSettingsUnlocked(sessionId, true);
      if (supersededByOwnerBoundary()) {
        return { deferred: false, superseded: true };
      }
      const [runtimeStatus] = await getDbClient()
        .drizzle.select({
          status: sessions.status,
          source: sessions.source,
          orcaRole: sessions.orcaRole,
          orcaRemoteLead: sessions.orcaRemoteLead,
          agentKind: sessions.agentKind,
          remoteHostId: sessions.remoteHostId,
          agentDeviceId: sessions.agentDeviceId,
          sdkSessionId: sessions.sdkSessionId,
          model: sessions.model,
          providerId: sessions.providerId,
          effort: sessions.effort,
          fastMode: sessions.fastMode,
          updatedAt: sessions.updatedAt,
          workingDir: sessions.workingDir,
          contextTokens: sessions.contextTokens,
          contextWindow: sessions.contextWindow,
          lastTurnEndedAt: sessions.lastTurnEndedAt,
          clearedAt: sessions.clearedAt,
          scheduledModelBaseline: sessions.scheduledModelBaseline,
        })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      if (!runtimeStatus) {
        return { deferred: false, superseded: true };
      }
      if (internalOptions.source !== 'user' && !internalOptions.modelChoiceCommit) {
        await agentSwitchPending.restore?.(sessionId);
        if (supersededByOwnerBoundary()) return { deferred: false, superseded: true };
      }
      const explicitAgentSelection = internalOptions.source === 'agent' && internalOptions.deferWhileRunning === true &&
        isExplicitAgentSwitchIntent({
          runtimeSource: 'agent', configStaged: internalOptions.configStaged,
          routeChangeAttribution: internalOptions.routeChangeAttribution,
        });
      const canStageArchivedSelection = runtimeStatus.status === 'archived' &&
        (internalOptions.source === 'user' || explicitAgentSelection) && !internalOptions.applyingUserSelectionOnSend;
      if (runtimeStatus.status !== 'active' && !canStageArchivedSelection) {
        if (internalOptions.source === 'user') {
          throwIpcError(
            'PRECONDITION_FAILED',
            'archived or deleted task cannot change runtime selection',
          );
        }
        return { deferred: false, superseded: true };
      }
      if (
        internalOptions.source !== 'user' &&
        !canApplyAutomaticRuntimeSelection(sessionId, internalOptions.expectedGeneration)
      ) {
        return { deferred: false, superseded: true };
      }
      const routeExplicit = internalOptions.routeExplicit !== false;
      if (
        typeof expectedAgentSwitchRevision === 'number' &&
        agentSwitchPending.revision?.(sessionId) !== expectedAgentSwitchRevision
      ) {
        return { deferred: false, superseded: true };
      }
      const live = makerPort.getSession(sessionId);
      const parsedScheduledBaseline = parseScheduledModelBaseline(runtimeStatus.scheduledModelBaseline);
      const activeScheduledBaseline =
        internalOptions.source === 'user'
        && !internalOptions.applyingUserSelectionOnSend
        && !internalOptions.configStaged
        && !internalOptions.useStoredRoute
        && !internalOptions.modelChoiceCommit
        && parsedScheduledBaseline
        && !parsedScheduledBaseline.pendingBotProfileVersion
          ? parsedScheduledBaseline
          : null;
      if (activeScheduledBaseline) {
        return applyScheduledBaselineSelection({
          sessionId,
          model,
          providerId,
          atomicSelection,
          routeExplicit,
          remoteHostId: runtimeStatus.remoteHostId,
          currentAgentDeviceId: runtimeStatus.agentDeviceId,
          rawScheduledModelBaseline: runtimeStatus.scheduledModelBaseline,
          baseline: activeScheduledBaseline,
          internalOptions,
          ports: {
            agentSwitchPending,
            agentSwitchDeps,
            assertModelRouteUsable,
            readUsableAgentDeviceProviders,
            updateScheduledPreference,
            reconcileBotModelRoute,
            broadcastSessionPatched,
            broadcastSessionRuntimeProjection,
            markRemoteSettingPersistedInsideHandler,
            getDesktopProviderService,
            listSshCodexProviders,
            log,
          },
          assertRuntimeOwnerCurrent,
          assertSharedTaskCurrent,
          supersededByOwnerBoundary,
        });
      }
      const applyModelChoicePermission = async () => {
        const permissionMode = internalOptions.modelChoiceCommit?.permissionMode;
        const currentLive = permissionMode ? makerPort.getSession(sessionId) : undefined;
        if (!currentLive || !permissionMode || currentLive.stablePermissionModeState?.mode === permissionMode) return;
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
        await currentLive.setPermissionMode(permissionMode);
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
      };
      if (runtimeStatus.agentKind === 'acp') {
        if (
          (internalOptions.source !== 'user' && internalOptions.source !== 'fallback' && internalOptions.source !== 'agent')
          || (live && live.agentKind !== 'acp')
        ) {
          return { deferred: false, superseded: true };
        }
        if (!runtimeStatus.providerId || !acpHarnessKeyFromProviderId(runtimeStatus.providerId)
          || (providerId != null && providerId !== runtimeStatus.providerId)) {
          throwIpcError('PRECONDITION_FAILED', 'a plugin engine task cannot switch to another engine or model source');
        }
        const engineElsewhere = !!runtimeStatus.agentDeviceId && !runtimeStatus.remoteHostId;
        if (!engineElsewhere && !agentSwitchDeps.admitPluginEngineTarget) {
          throwIpcError('UNSUPPORTED_CAPABILITY', 'plugin engines are not available here');
        }
        if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
        const invokeContext = getDeviceLinkInvokeContext();
        const byokEffort = invokeContext?.channel === 'maker:set-model'
          ? invokeContext.admitMobileBoundByokSelection?.({
              providerId: runtimeStatus.providerId, model, effort: atomicSelection?.effort,
              agentDeviceId: runtimeStatus.agentDeviceId, remoteHostId: runtimeStatus.remoteHostId,
            })
          : undefined;
        const { explicit: speedExplicit, fastMode: requestedFastMode } = pluginEngineSelectionSpeed({
          selection: atomicSelection, stored: runtimeStatus.fastMode ?? false, sameModel: model === runtimeStatus.model,
          explicit: internalOptions.fastExplicit
            ?? (internalOptions.source === 'user' && internalOptions.configStaged !== true ? undefined : false),
        });
        const speed = speedExplicit ? { fastMode: requestedFastMode } : { carriedFastMode: requestedFastMode };
        const settleColdRemoteSpeed = async () => {
          const admitRemote = agentSwitchDeps.admitRemotePluginEngineTarget;
          if (!requestedFastMode || !admitRemote || (live && runtimeStatus.status === 'active')) return requestedFastMode;
          try {
            return (await admitRemote(runtimeStatus.agentDeviceId!, { providerId: runtimeStatus.providerId!, model, ...speed })).fastMode;
          } catch (error) {
            if (speedExplicit) throw error;
            log.warn('plugin engine carried speed admission failed', { sessionId, stage: 'remote-admission', code: 'ACP_SPEED_ADMISSION_FAILED' });
            return model === runtimeStatus.model && requestedFastMode;
          }
        };
        const target = engineElsewhere
          ? ((internalOptions.source === 'agent' || internalOptions.runtimeSource === 'agent') && agentSwitchDeps.admitRemotePluginEngineTarget
              ? await agentSwitchDeps.admitRemotePluginEngineTarget(runtimeStatus.agentDeviceId!, {
                  providerId: runtimeStatus.providerId,
                  model,
                  effort: atomicSelection?.effort,
                  ...speed,
                })
              : {
                  model: model.trim() ? model : PLUGIN_ENGINE_DEFAULT_MODEL,
                  effort: isPluginEngineEffort(atomicSelection?.effort) ? atomicSelection.effort : '',
                  fastMode: await settleColdRemoteSpeed(),
                })
          : await agentSwitchDeps.admitPluginEngineTarget!({
              providerId: runtimeStatus.providerId,
              model,
              effort: byokEffort ?? atomicSelection?.effort,
              ...speed,
            });
        if (speedExplicit) assertStandardSpeedHonored(requestedFastMode, target.fastMode);
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
        const effort = isPluginEngineEffort(target.effort) ? target.effort : undefined;
        if (internalOptions.deferWhileRunning && isSessionInTurn(sessionId)) {
          const generation = acceptSessionRuntimeMutation({
            sessionId,
            source: internalOptions.source === 'fallback' ? 'fallback' : 'agent',
            deferred: true,
            previousProfile: internalOptions.previousProfile,
            ...(internalOptions.routeChangeAttribution
              ? { routeChangeAttribution: internalOptions.routeChangeAttribution }
              : {}),
            profile: {
              agentKind: 'acp',
              agentDeviceId: runtimeStatus.agentDeviceId ?? null,
              providerId: runtimeStatus.providerId,
              model: target.model,
              effort: effort ?? null,
              fastMode: target.fastMode,
            },
          });
          await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
            log.debug('deferred acp runtime projection broadcast failed', {
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
          return {
            deferred: true,
            superseded: false,
            generation,
            effectiveModelId: target.model,
            effectiveProviderId: runtimeStatus.providerId,
          };
        }
        const sameAcpModelOnly = atomicSelection?.taskChoice === true && target.model === runtimeStatus.model
          && (providerId == null || providerId === runtimeStatus.providerId);
        const userSelection = internalOptions.source === 'user' && internalOptions.configStaged !== true && internalOptions.runtimeSource !== 'agent';
        const detachModelGroup = userSelection && !sameAcpModelOnly && !internalOptions.preserveModelGroupBinding;
        if (userSelection && sameAcpModelOnly && effort && await updateRouteEffort?.(sessionId, effort, () => {
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
        })) {
          const response = { deferred: true, superseded: false };
          if (isDeviceLinkInvoke()) markRemoteSettingPersistedInsideHandler(response);
          await broadcastSessionRuntimeProjection(sessionId);
          return response;
        }
        const hostRoutedAcpModelChanged =
          Boolean(acpHostProviderIdFromProviderId(runtimeStatus.providerId))
          && target.model !== runtimeStatus.model;
        const accountChanged = !hostRoutedAcpModelChanged &&
          await preparePluginEngineModelSwitch(sessionId, runtimeStatus, target.model, {
            detachModelGroup,
            isRunning: isSessionInTurn,
            assertSelectionCurrent: () => {
              assertRuntimeOwnerCurrent();
              assertSharedTaskCurrent.admit();
            },
            rebuild: async (id, assertCurrent) => {
              if (!live && !runtimeStatus.sdkSessionId) return;
              if (!contextOverflowRolloverHolder) throwIpcError('PRECONDITION_FAILED', 'Session recovery is unavailable');
              await rebuildForAccountChange(contextOverflowRolloverHolder, id, assertCurrent, agentInputCoordinatorHolder?.accountSelectionReplay(id));
            },
          });
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
        const skippedDefaultModelSwitch = Boolean(
          live && runtimeStatus.status === 'active' && !hostRoutedAcpModelChanged && !accountChanged
          && target.model === PLUGIN_ENGINE_DEFAULT_MODEL && live.capabilities?.switchModel?.supported === false,
        );
        if (live && runtimeStatus.status === 'active' && !hostRoutedAcpModelChanged && !accountChanged) {
          const previous = { model: live.model, effort: live.getEffort(), fastMode: live.getFastMode() ?? false };
          if (skippedDefaultModelSwitch) {
            if (effort && live.capabilities.effort?.supported) await live.setEffort(effort);
          } else {
            await live.setModel(target.model, effort ? { effort } : undefined);
          }
          if ((live.getFastMode() ?? false) !== target.fastMode) {
            try {
              await live.setFastMode(target.fastMode).catch((error: unknown) => {
                if (speedExplicit || !isAcpSpeedNotOfferedError(error instanceof Error ? error.message : String(error))) throw error;
                log.warn('plugin engine carried speed is not offered', { sessionId, stage: 'live-speed', code: 'ACP_SPEED_NOT_OFFERED' });
                target.fastMode = live.getFastMode() ?? false;
              });
            } catch (error) {
              try {
                if (previous.model && live.model !== previous.model) {
                  await live.setModel(previous.model, previous.effort ? { effort: previous.effort } : undefined);
                } else if (previous.effort && live.getEffort() !== previous.effort) {
                  await live.setEffort(previous.effort);
                }
                if ((live.getFastMode() ?? false) !== previous.fastMode) await live.setFastMode(previous.fastMode);
                if (!skippedDefaultModelSwitch && !runtimeStatus.remoteHostId && !runtimeStatus.agentDeviceId && runtimeStatus.model) {
                  syncPluginEngineLiveModel(sessionId, runtimeStatus.model, live.sdkSessionId);
                }
              } catch {
                log.warn('plugin engine selection rollback failed', { sessionId, stage: 'speed-rollback', code: 'ACP_SELECTION_ROLLBACK_FAILED' });
                await withRehydrateCloseSuppressed(sessionId, () => makerPort.closeSessionIfCurrent(live, 'runtime-refresh'));
              }
              throw error;
            }
          }
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
        }
        try {
          if (!hostRoutedAcpModelChanged) {
            await applyModelChoicePermission();
          }
          await persistSessionFields(sessionId, { model: target.model, effort: effort ?? '', fastMode: target.fastMode }, {
            allowEmptyEffort: true, modelChoiceCommit: internalOptions.modelChoiceCommit,
          });
          if (skippedDefaultModelSwitch && !runtimeStatus.remoteHostId && !runtimeStatus.agentDeviceId) {
            syncPluginEngineLiveModel(sessionId, target.model, live?.sdkSessionId);
          }
          if (hostRoutedAcpModelChanged && live) {
            await withRehydrateCloseSuppressed(sessionId, () => makerPort.closeSessionIfCurrent(live, 'runtime-refresh'));
          }
        } catch (error) {
          if (internalOptions.modelChoiceCommit && live) {
            await withRehydrateCloseSuppressed(sessionId, () => makerPort.closeSessionIfCurrent(live, 'runtime-refresh'));
          }
          throw error;
        }
        if (userSelection) {
          await updateScheduledPreference(sessionId, null);
          await reconcileBotModelRoute.acceptTaskChoice(sessionId);
          if (sameAcpModelOnly) {
            if (effort) markModelGroupSessionTaskEffort(sessionId, effort);
          } else if (detachModelGroup) {
            unbindModelGroupSession(sessionId);
            if (await agentSwitchPending.clearDeferredRoute?.(sessionId)) {
              await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
                log.debug('acp runtime projection broadcast failed', {
                  sessionId,
                  error: error instanceof Error ? error.message : String(error),
                });
              });
            }
          }
        }
        assertPostCommitOwnerCurrent();
        const generation = (() => {
          if (internalOptions.applyingPendingGeneration !== undefined) {
            settlePendingSessionRuntimeMutation(sessionId, internalOptions.applyingPendingGeneration);
            return getSessionRuntimeControlSnapshot(sessionId).generation;
          }
          if (internalOptions.source === 'fallback') {
            return acceptSessionRuntimeMutation({
              sessionId, source: 'fallback', deferred: false, previousProfile: internalOptions.previousProfile,
              profile: { agentKind: 'acp', agentDeviceId: runtimeStatus.agentDeviceId, providerId: runtimeStatus.providerId,
                model: target.model, effort: effort ?? null, fastMode: target.fastMode },
            });
          }
          return recordUserSessionRuntimeMutation(sessionId);
        })();
        recordSessionRuntimeRouteChange(sessionId, {
          by:
            internalOptions.routeChangeAttribution?.by ??
            (internalOptions.source === 'fallback'
              ? 'fallback'
              : internalOptions.source === 'agent' || internalOptions.runtimeSource === 'agent'
                ? 'agent'
                : internalOptions.configStaged
                  ? 'config-sync'
                  : 'user'),
          reason:
            internalOptions.routeChangeAttribution?.reason ??
            (internalOptions.source === 'fallback'
              ? 'fallback'
              : internalOptions.configStaged
                ? 'config-sync'
                : 'explicit'),
          from: {
            agentKind: 'acp',
            model: runtimeStatus.model,
            providerId: runtimeStatus.providerId,
            agentDeviceId: runtimeStatus.agentDeviceId ?? null,
          },
          to: {
            agentKind: 'acp',
            model: target.model,
            providerId: runtimeStatus.providerId,
            agentDeviceId: runtimeStatus.agentDeviceId ?? null,
          },
        });
        const response = {
          deferred: false,
          superseded: false,
          generation,
          persistedRoute: true as const,
          effectiveModelId: target.model,
          effectiveProviderId: runtimeStatus.providerId,
          effectiveEffort: effort ?? '',
        };
        if (internalOptions.modelChoiceCommit || internalOptions.source === 'agent') await broadcastSessionRuntimeProjection(sessionId);
        if (isDeviceLinkInvoke()) markRemoteSettingPersistedInsideHandler(response);
        return response;
      }
      if (live?.agentKind === 'acp') return { deferred: false, superseded: true };
      if (canStageArchivedSelection && explicitAgentSelection) {
        internalOptions = {
          ...internalOptions, source: 'user', runtimeSource: 'agent', useStoredRoute: true,
          effortExplicit: internalOptions.effortExplicit === true, fastExplicit: internalOptions.fastExplicit === true,
        };
      }
      const maker = makerPort as BuiltinSessionsMaker;
      if (runtimeStatus.agentDeviceId && !runtimeStatus.remoteHostId) {
        return applyAgentDeviceRuntimeSelection({
          sessionId, model, providerId, atomicSelection, internalOptions, runtimeStatus,
          assertRuntimeOwnerCurrent, assertSharedTaskCurrent, supersededByOwnerBoundary,
          ...(internalOptions.modelChoiceCommit ? { applyModelChoicePermission } : {}),
          ...(typeof confirmedContextWindow === 'number' ? { confirmedContextWindow } : {}),
        });
      }
      const requestedProviderId = normalizeSessionProviderId(
        typeof providerId === 'string' || providerId === null
          ? providerId
          : internalOptions.source === 'user' && agentSwitchPending.get(sessionId)?.sameAgentSelection
            ? agentSwitchPending.get(sessionId)?.providerId
            : undefined,
      );
      let persistedProviderId: string | null = null;
      let persistedProviderKnown = true;
      if (!hasSessionProvider(sessionId)) {
        try {
          const db = getDbClient().drizzle;
          const [row] = await db
            .select({ providerId: sessions.providerId })
            .from(sessions)
            .where(eq(sessions.id, sessionId))
            .limit(1);
          persistedProviderId = row?.providerId?.trim() || null;
          hydrateSessionProvider(sessionId, persistedProviderId);
        } catch (err) {
          persistedProviderKnown = false;
          log.debug('set-model persisted provider lookup failed (non-fatal)', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const currentProviderId = internalOptions.previousPiRoute
        ? internalOptions.previousPiRoute.providerId
        : resolveCurrentSetModelProviderId(
            hasSessionProvider(sessionId),
            getSessionProvider(sessionId),
            persistedProviderId,
          );
      const guardProviderId = resolveSetModelGuardProviderId(
        requestedProviderId,
        currentProviderId,
      );
      let effectiveProviderId = requestedProviderId;
      const sshCodexProviders = runtimeStatus.remoteHostId && runtimeStatus.agentKind === 'codex'
        ? await readSshCodexModelList({ id: runtimeStatus.remoteHostId }, listSshCodexProviders)
        : null;
      const currentRuntimeProfile = getSessionRuntimeControlSnapshot(sessionId).effectiveOverride;
      const currentLiveSession = maker.getSession(sessionId);
      const currentAgentKind = currentLiveSession?.agentKind ?? dbToMakerAgentKind(runtimeStatus.agentKind);
      const currentModelId = currentLiveSession?.model ?? internalOptions.previousPiRoute?.model ?? runtimeStatus.model;
      const runtimeProviders = sshCodexProviders ?? await getDesktopProviderService().listProviders({
        allowSideEffects: false,
        catalog: getActiveCatalog(),
      });
      const runtimeCatalog = { providers: runtimeProviders };
      if (!internalOptions.requireStoredLocalModel && routeExplicit && model === runtimeStatus.model && currentProviderId &&
          guardProviderId === currentProviderId && !sshCodexProviders) {
        const sourceProvider = runtimeProviders.find(p => p.id === currentProviderId);
        const replacement = uniqueRenamedSessionModelId(sourceProvider, model, currentAgentKind);
        if (replacement) model = replacement;
      }
      const currentSourceId = currentProviderId ?? actualSourceIdForModel(
        runtimeProviders, null, currentModelId, currentAgentKind,
      );
      const currentEffort = currentRuntimeProfile
        ? currentRuntimeProfile.effort
        : resolveSessionRuntimeRefreshEffort({
            model: findCatalogModel(runtimeProviders.find(p => p.id === currentSourceId),
              currentModelId, currentAgentKind, { exact: true }) ?? null,
            storedEffort: getSessionEffort(sessionId) as SessionRuntimeProfile['effort'],
            persistedEffort: runtimeStatus.effort ?? null,
          });
      if (internalOptions.requireStoredLocalModel) {
        assertStoredLocalModelAvailable(runtimeProviders, currentAgentKind, model, requestedProviderId);
      } else if (sshCodexProviders) {
        assertSshCodexModel(sshCodexProviders, model, guardProviderId);
      } else if (routeExplicit) {
        const dbAgentKind = getSessionDbAgentKind(sessionId);
        if (dbAgentKind) {
          const reroute = await assertModelRouteUsable(
            dbToMakerAgentKind(dbAgentKind),
            model,
            guardProviderId,
          );
          effectiveProviderId = resolveExclusiveSetModelReroute(
            requestedProviderId,
            currentProviderId,
            reroute,
            persistedProviderKnown,
            getActiveCatalog().providers,
          );
        }
      }
      if (runtimeStatus.remoteHostId) {
        const targetId = effectiveProviderId === undefined ? currentProviderId : effectiveProviderId;
        const target = (sshCodexProviders ?? getActiveCatalog().providers).find((provider) => provider.id === targetId);
        if (target && isLocalOnlyProviderForAgent(target, dbToMakerAgentKind(runtimeStatus.agentKind))) {
          throwIpcError('INVALID_PARAMS', 'This provider requires local execution');
        }
      }
      if (atomicSelection) {
        const meta = await maker.getSessionMeta(sessionId);
        const runtimeAgentKind =
          maker.getSession(sessionId)?.agentKind ??
          (getSessionDbAgentKind(sessionId)
            ? dbToMakerAgentKind(getSessionDbAgentKind(sessionId))
            : meta?.agentKind);
        if (!runtimeAgentKind) {
          throwIpcError('INVALID_PARAMS', `session ${sessionId} has no runtime agent`);
        }
        const selectedProviderId =
          effectiveProviderId === null
            ? null
            : (normalizeSessionProviderId(effectiveProviderId) ?? currentProviderId);
        const actualProviderId =
          selectedProviderId ??
          effectiveSourceIdForModel(runtimeProviders, null, model, runtimeAgentKind);
        const provider = runtimeProviders.find((candidate) => candidate.id === actualProviderId);
        const catalogModel = findCatalogModel(provider, model, runtimeAgentKind, {
          exact: true,
        });
        if ((!provider?.connected && routeExplicit) || !catalogModel) {
          throwIpcError(
            runtimeAgentKind === 'pi' && provider?.connected && !catalogModel
              ? 'MODEL_SELECTION_UNAVAILABLE' : 'INVALID_PARAMS',
            `model "${model}" is unavailable from provider "${actualProviderId ?? 'default'}"`,
          );
        }
        const axes = resolveSessionRuntimeAxes({
          model: catalogModel,
          effort: atomicSelection.effort,
          fastMode: atomicSelection.fastMode,
          effortExplicit: internalOptions.effortExplicit
            ?? (internalOptions.source === 'user' && internalOptions.configStaged !== true),
          fastExplicit: internalOptions.fastExplicit
            ?? (internalOptions.source === 'user' && internalOptions.configStaged !== true),
          allowFixedEffortPlaceholder: internalOptions.source === 'user',
        });
        if (!axes.ok && axes.reason === 'effort-unavailable') {
          throwIpcError(
            'INVALID_PARAMS',
            `effort "${atomicSelection.effort}" is unavailable for model "${model}"`,
          );
        }
        if (!axes.ok) {
          throwIpcError('INVALID_PARAMS', `Fast is unavailable for model "${model}"`);
        }
        const retainedThinking = atomicSelection.thinking;
        atomicSelection = {
          effort: axes.effort,
          fastMode: axes.fastMode,
          ...(retainedThinking !== undefined ? { thinking: retainedThinking } : {}),
        };
      }
      const stageExplicitAgentSelection = currentAgentKind === 'codex' && internalOptions.source === 'agent' && routeExplicit &&
        internalOptions.deferWhileRunning === true &&
        agentSwitchPending.canRememberRemoteSelection?.() === true &&
        !runtimeStatus.remoteHostId && !runtimeStatus.agentDeviceId &&
        isExplicitAgentSwitchIntent({
          runtimeSource: 'agent', configStaged: internalOptions.configStaged,
          routeChangeAttribution: internalOptions.routeChangeAttribution,
        });
      const stagePendingSelection = async () => {
        if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
        assertRuntimeOwnerCurrent();
        assertSharedTaskCurrent.admit();
        clearPendingCredentialSwitchForSession(sessionId, { wake: false });
        const previousIntent = agentSwitchPending.get(sessionId);
        const selectedProviderId = effectiveProviderId === undefined ? currentProviderId : effectiveProviderId;
        const acknowledgedWindow = confirmedContextWindow ?? (
          previousIntent?.sameAgentSelection && previousIntent.model === model &&
          previousIntent.targetAgentKind === dbToMakerAgentKind(runtimeStatus.agentKind) &&
          previousIntent.providerId === selectedProviderId ? previousIntent.confirmedContextWindow : undefined);
        const deviceLinkModelSelectionOrigin = readDeviceLinkModelSelectionOrigin();
        const currentAgentDeviceId = runtimeStatus.agentDeviceId ?? null;
        const projectedAgentDeviceId =
          parsedScheduledBaseline?.agentDeviceId !== undefined
            ? parsedScheduledBaseline.agentDeviceId
            : currentAgentDeviceId;
        const localProviderId = selectedProviderId
          ?? effectiveSourceIdForModel(runtimeProviders, null, model, currentAgentKind);
        const rememberLocalSelection = !!localProviderId && agentSwitchPending.canRememberLocalModel?.(runtimeStatus)
          && !runtimeStatus.remoteHostId && !runtimeStatus.agentDeviceId
          && !internalOptions.configStaged && !internalOptions.runtimeSource
          && !internalOptions.preserveModelGroupBinding && !internalOptions.modelGroupPickedKey
          && !internalOptions.applyingUnattendedSelection
          && (!internalOptions.routeChangeAttribution || internalOptions.routeChangeAttribution.by === 'user')
          && (!isDeviceLinkInvoke() || deviceLinkModelSelectionOrigin === 'owner');
        const intent: PendingAgentSwitchIntent = {
          ...(deviceLinkModelSelectionOrigin ? { deviceLinkModelSelectionOrigin } : {}),
          ...(stageExplicitAgentSelection ? { runtimeSource: 'agent' as const }
            : internalOptions.runtimeSource ? { runtimeSource: internalOptions.runtimeSource } : {}),
          ...(internalOptions.configStaged === true ? { configStaged: true } : {}),
          ...(internalOptions.preserveModelGroupBinding ? { preserveModelGroupBinding: true } : {}),
          ...(internalOptions.modelGroupPickedKey ? { modelGroupPickedKey: internalOptions.modelGroupPickedKey } : {}),
          ...(internalOptions.routeChangeAttribution ? { routeChangeAttribution: internalOptions.routeChangeAttribution } : {}),
          sameAgentSelection: true,
          ...(reselectBuiltinCodexSource && selectedProviderId === 'openai' &&
            !runtimeStatus.remoteHostId && !currentAgentDeviceId && runtimeStatus.agentKind === 'codex'
            ? { reselectBuiltinCodexSource: true as const } : {}),
          credentialSelectionAxes,
          targetAgentKind: dbToMakerAgentKind(runtimeStatus.agentKind),
          model,
          providerId: effectiveProviderId === undefined ? currentProviderId : effectiveProviderId,
          effort: atomicSelection ? atomicSelection.effort ?? undefined : runtimeStatus.effort ?? undefined,
          fastMode: atomicSelection?.fastMode ?? runtimeStatus.fastMode,
          ...(currentAgentDeviceId !== projectedAgentDeviceId ? { targetAgentDeviceId: currentAgentDeviceId } : {}),
          ...(atomicSelection?.thinking !== undefined ? { thinking: atomicSelection.thinking } : {}),
          ...(acknowledgedWindow !== undefined ? { confirmedContextWindow: acknowledgedWindow } : {}),
          ...(rememberLocalSelection ? { targetAgentDeviceId: null, providerId: localProviderId, rememberLocalSelection: true as const } : {}),
        };
        if (!runtimeStatus.remoteHostId) rememberExplicitAgentSelection(agentSwitchPending, intent, currentAgentDeviceId);
        await agentSwitchPending.set(sessionId, intent, {
          beforeMutation: internalOptions.beforeMutation, assertSelectionCurrent: assertRuntimeOwnerCurrent,
        });
        if (supersededByOwnerBoundary() || agentSwitchPending.get(sessionId) !== intent) {
          return { deferred: false, superseded: true };
        }
        const projectedIntent = projectPendingAgentSwitchIntent(intent);
        if (intent.rememberAgentSelection) {
          agentSwitchDeps.onPendingSwitchChanged?.(sessionId, projectedIntent, { preserveEffective: true });
        } else {
          agentSwitchDeps.onPendingSwitchChanged?.(sessionId, projectedIntent);
        }
        const generation = stageExplicitAgentSelection ? acceptSessionRuntimeMutation({
          sessionId, source: 'agent', deferred: true,
          profile: buildDeferredRuntimeSelectionProfile({
            agentKind: currentAgentKind, model, providerId: intent.providerId ?? null,
            atomicSelection, currentEffort, currentFastMode: getSessionFastMode(sessionId),
          }),
          ...(internalOptions.routeChangeAttribution ? { routeChangeAttribution: internalOptions.routeChangeAttribution } : {}),
        }) : undefined;
        wakeSessionInputAfterCredentialSwitch(sessionId);
        const response = { deferred: true, superseded: false, pendingUntilSend: true,
          ...(generation !== undefined ? { generation } : {}) };
        if (isDeviceLinkInvoke()) markRemoteSettingPersistedInsideHandler(response);
        return response;
      };
      if ((internalOptions.source === 'user' || (stageExplicitAgentSelection &&
          (isSessionInTurn(sessionId) || currentLiveSession?.isTurnRunning()))) &&
          !internalOptions.applyingUserSelectionOnSend && (!runtimeStatus.remoteHostId || canStageArchivedSelection)) {
        return stagePendingSelection();
      }
      const axisPatch: SessionRuntimeAxisPatch = {
        ...(internalOptions.effortExplicit === true && atomicSelection
          ? { effort: atomicSelection.effort }
          : {}),
        ...(internalOptions.fastExplicit === true && atomicSelection
          ? { fastMode: atomicSelection.fastMode }
          : {}),
      };
      const pendingAxisPatch = routeExplicit
        ? axisPatch
        : await resolvePendingRuntimeAxisPatch(sessionId, axisPatch);
      const deferLockedSelection = async () => {
        if (stageExplicitAgentSelection) return stagePendingSelection();
        const meta = await maker.getSessionMeta(sessionId);
        if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
        if (!meta) return { deferred: false, superseded: true };
        if (supersededByOwnerBoundary()) {
          return { deferred: false, superseded: true };
        }
        assertSharedTaskCurrent.admit();
        const generation = routeExplicit
          ? acceptSessionRuntimeMutation({
              sessionId,
              source: internalOptions.source === 'fallback' ? 'fallback' : 'agent',
              previousProfile: internalOptions.previousProfile,
              deferred: true,
              ...(atomicSelection?.thinking !== undefined
                ? { thinking: atomicSelection.thinking }
                : {}),
              ...(internalOptions.routeChangeAttribution
                ? { routeChangeAttribution: internalOptions.routeChangeAttribution }
                : {}),
              profile: buildDeferredRuntimeSelectionProfile({
                agentKind: maker.getSession(sessionId)?.agentKind ?? meta.agentKind,
                model,
                providerId:
                  effectiveProviderId === undefined
                    ? getSessionProvider(sessionId)
                    : (normalizeSessionProviderId(effectiveProviderId) ?? null),
                atomicSelection,
                currentEffort,
                currentFastMode: getSessionFastMode(sessionId),
              }),
            })
          : deferSessionRuntimeAxisMutation({
              sessionId,
              source: internalOptions.source === 'fallback' ? 'fallback' : 'agent',
              effectiveProfile: internalOptions.effectiveProfile ?? {
                agentKind: maker.getSession(sessionId)?.agentKind ?? meta.agentKind,
                model,
                providerId: currentProviderId,
                effort: getSessionEffort(sessionId) as SessionRuntimeProfile['effort'],
                fastMode: getSessionFastMode(sessionId),
              },
              pendingPatch: pendingAxisPatch,
              ...(atomicSelection?.thinking !== undefined
                ? { thinking: atomicSelection.thinking }
                : {}),
              ...(internalOptions.routeChangeAttribution
                ? { routeChangeAttribution: internalOptions.routeChangeAttribution }
                : {}),
            });
        if (routeExplicit && getPendingCredentialSwitchTarget(sessionId)?.forceSessionRebuild) {
          clearPendingCredentialSwitchForSession(sessionId, { wake: false });
        }
        await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
          log.debug('deferred session runtime projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        return {
          deferred: true,
          superseded: false,
          generation,
          effectiveModelId: model,
          effectiveProviderId: effectiveProviderId === undefined
            ? currentProviderId : normalizeSessionProviderId(effectiveProviderId) ?? null,
        };
      };
      if (runtimeStatus.remoteHostId && isSessionInTurn(sessionId)) {
        return deferLockedSelection();
      }
      if (internalOptions.deferWhileRunning && isSessionInTurn(sessionId)) {
        return deferLockedSelection();
      }
      if (internalOptions.previousPiRoute && !maker.getSession(sessionId)) {
        setSessionProvider(sessionId, internalOptions.previousPiRoute.providerId);
      }
      const previousRuntime = {
        hadProviderRoute: hasSessionProvider(sessionId),
        providerId: getSessionProvider(sessionId),
        effort: getSessionEffort(sessionId) as SessionRuntimeProfile['effort'],
        fastMode: getSessionFastMode(sessionId),
        pendingCredentialSwitch: pendingCredentialSwitchHolder?.get(sessionId),
        hadLiveSession: maker.getSession(sessionId) !== undefined,
      };
      let liveSessionBeforeRouteChange = maker.getSession(sessionId);
      let coldPiRecoveryError: unknown;
      let rehydratedColdPiRuntime: typeof liveSessionBeforeRouteChange = undefined;
      let coldPiRouteWithoutLiveWindowCheck = false;
      const targetProviderId =
        effectiveProviderId === undefined
          ? (previousRuntime.pendingCredentialSwitch?.providerId ?? currentProviderId)
          : (normalizeSessionProviderId(effectiveProviderId) ?? null);
      const rebuildLiveOrcaWorker =
        routeExplicit &&
        runtimeStatus.orcaRole === 'worker' &&
        liveSessionBeforeRouteChange !== undefined &&
        (liveSessionBeforeRouteChange.model !== model || currentProviderId !== targetProviderId);
      const restoreControlStores = () => {
        admission?.assertCurrent();
        if (previousRuntime.hadProviderRoute) {
          setSessionProvider(sessionId, previousRuntime.providerId);
        } else {
          clearSessionProvider(sessionId);
        }
        setSessionEffort(sessionId, previousRuntime.effort);
        setSessionFastMode(sessionId, previousRuntime.fastMode);
      };
      const closeRejectedPiRuntime = (reason: string): Promise<void> =>
        closeRejectedRuntimeAndRestoreControlStores({
          closeRuntime: () =>
            withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId)),
          restoreControlStores,
          reportCloseError: (error) => {
            log.warn('failed to close Pi after rejected final-window selection', {
              sessionId,
              reason,
              error: error instanceof Error ? error.message : String(error),
            });
          },
          assertRuntimeClosed: () => {
            if (maker.getSession(sessionId)) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'rejected Pi runtime could not be closed; runtime selection was not changed',
              );
            }
          },
        });
      const persistedSessionMeta = liveSessionBeforeRouteChange
        ? null
        : await maker.getSessionMeta(sessionId);
      const runtimeAgentKind =
        liveSessionBeforeRouteChange?.agentKind ??
        (getSessionDbAgentKind(sessionId)
          ? dbToMakerAgentKind(getSessionDbAgentKind(sessionId))
          : persistedSessionMeta?.agentKind);
      const configuredCredentialSelection = internalOptions.source === 'user' &&
        internalOptions.configStaged === true &&
        (runtimeAgentKind === 'claude-code' || runtimeAgentKind === 'codex');
      const targetRouteProviderId = targetProviderId;
      let currentRuntimeModel = liveSessionBeforeRouteChange?.model ??
        internalOptions.previousPiRoute?.model ?? persistedSessionMeta?.model;
      const rejectUnknownUsage: (message: string) => never = (message) => {
        const code = localModelWindowSwitchErrorCode('MODEL_CONTEXT_USAGE_UNKNOWN');
        if (code !== 'MODEL_CONTEXT_USAGE_UNKNOWN') throwContextUsageUnknownError(code, message);
        const nameFor = (id: string | undefined | null, provider: string | null) => {
          if (!id) return undefined;
          const source = provider ?? actualSourceIdForModel(runtimeProviders, null, id, currentAgentKind);
          return findCatalogModel(runtimeProviders.find(p => p.id === source), id, currentAgentKind, { exact: true })?.name;
        };
        const names = modelSwitchNamesSuffix(
          internalOptions.configStaged && !liveSessionBeforeRouteChange && !internalOptions.previousPiRoute
            ? undefined
            : nameFor(currentRuntimeModel, currentProviderId),
          nameFor(model, targetRouteProviderId),
        );
        throwContextUsageUnknownError(code, message + names);
      };
      let runtimeRouteChanged =
        currentRuntimeModel !== undefined &&
        (currentRuntimeModel !== model || currentProviderId !== targetRouteProviderId);
      const sessionContextWindowBudget = await readStoredSessionContextWindowBudget(sessionId);
      const piConfigurationRefresh = runtimeAgentKind === 'pi' && internalOptions.refreshPiConfiguration === true;
      const modelSelectionOrigin = internalOptions.deviceLinkModelSelectionOrigin;
      const localWindowRebuild = modelSelectionOrigin === undefined &&
        !runtimeStatus.orcaRole && !parseOrcaRemoteLead(runtimeStatus.orcaRemoteLead);
      const followingLocalPiRoute = piConfigurationRefresh && modelSelectionOrigin === undefined &&
        !parseOrcaRemoteLead(runtimeStatus.orcaRemoteLead) &&
        internalOptions.routeChangeAttribution?.by === 'scheduler' && !internalOptions.applyingUnattendedSelection &&
        !runtimeStatus.remoteHostId && !runtimeStatus.agentDeviceId && !isDeviceLinkInvoke();
      let piPreview = runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh) && liveSessionBeforeRouteChange
        ? await liveSessionBeforeRouteChange.previewModelSwitch?.(model, {
            providerId: targetRouteProviderId,
          })
        : undefined;
      if (internalOptions.beforeMutation) await internalOptions.beforeMutation();
      if (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh) && liveSessionBeforeRouteChange) {
        if (!piPreview || piPreview.action === 'unavailable') {
          throwIpcError(
            piPreview?.modelNotOffered ? 'MODEL_SELECTION_UNAVAILABLE' : 'PRECONDITION_FAILED',
            piPreview?.reason ?? 'Pi target route cannot be previewed; runtime selection was not changed',
          );
        }
      }
      if (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh)) {
        if (isSessionInTurn(sessionId)) {
          return deferLockedSelection();
        }
        if (!liveSessionBeforeRouteChange && !runtimeStatus.sdkSessionId) {
          coldPiRouteWithoutLiveWindowCheck = true;
        }
        if (!liveSessionBeforeRouteChange && runtimeStatus.remoteHostId && runtimeStatus.sdkSessionId) {
          throwIpcError(
            localModelWindowSwitchErrorCode('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'),
            'cold remote Pi runtime cannot verify the target window; runtime selection was not changed',
          );
        }
        if (!liveSessionBeforeRouteChange && runtimeStatus.sdkSessionId) {
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
          const coldPiLastLiveUsage = getSessionLastLiveUsage(sessionId);
          const coldPiTargetContextWindow = lookupVerifiedContextWindow(
            (_agentKind, modelId, pid) =>
              resolveConfiguredContextWindow(
                runtimeCatalog, 'pi', pid, modelId, sessionContextWindowBudget,
              ),
            model,
            targetRouteProviderId,
            'pi',
          );
          const persistedColdPiContextTokens =
            typeof runtimeStatus.contextTokens === 'number' &&
            Number.isFinite(runtimeStatus.contextTokens) &&
            runtimeStatus.contextTokens > 0
              ? runtimeStatus.contextTokens
              : 0;
          const coldPiLastLiveContextTokens =
            coldPiLastLiveUsage &&
            (persistedColdPiContextTokens > 0 || (runtimeStatus.lastTurnEndedAt ?? 0) <= 0)
              ? Math.max(coldPiLastLiveUsage.contextTokens, persistedColdPiContextTokens)
              : null;
          const coldPiNeedsUnknownUsageCheck =
            (runtimeStatus.lastTurnEndedAt ?? 0) > 0 &&
            (coldPiLastLiveContextTokens ?? 0) <= 0 &&
            !modelSwitchPreservesContextWindow(runtimeStatus.contextWindow, coldPiTargetContextWindow);
          const skipColdPiWindowVerification =
            !!runtimeStatus.sdkSessionId &&
            internalOptions.deviceLinkModelSelectionOrigin !== 'owner' &&
            !coldPiNeedsUnknownUsageCheck &&
            shouldSkipColdPiWindowRehydration({
              contextTokens: coldPiLastLiveContextTokens,
              targetContextWindow: coldPiTargetContextWindow,
            });
          if (skipColdPiWindowVerification) {
            coldPiRouteWithoutLiveWindowCheck = true;
            log.info('set-model: skipped cold Pi window verification', {
              sessionId,
              reason: 'target-window-has-headroom',
              contextTokens: coldPiLastLiveUsage?.contextTokens ?? null,
              contextWindow: coldPiLastLiveUsage?.contextWindow ?? null,
              capturedAtMs: coldPiLastLiveUsage?.capturedAtMs ?? null,
              targetContextWindow: coldPiTargetContextWindow,
              sessionContextWindowBudget,
              fromModel: currentRuntimeModel ?? null,
              toModel: model,
              currentProviderId,
              nextProviderId: targetRouteProviderId,
            });
          } else {
            const coldPiFailureContext = {
              sessionId,
              fromModel: currentRuntimeModel ?? null,
              toModel: model,
              currentProviderId,
              nextProviderId: targetRouteProviderId,
            };
            let coldPiRehydrationFailed = false;
            try {
              await rehydrateColdPiRuntimeForWindowVerification(sessionId);
            } catch (error) {
              logColdPiRehydrationFailure({ log }, coldPiFailureContext, error);
              coldPiRecoveryError = error;
              coldPiRehydrationFailed = true;
            }
            liveSessionBeforeRouteChange = maker.getSession(sessionId);
            const coldPiRehydrationOutcome = classifyColdPiRehydrationOutcome({
              rehydrationFailed: coldPiRehydrationFailed,
              liveAfterBootstrap: !!liveSessionBeforeRouteChange,
            });
            coldPiRouteWithoutLiveWindowCheck = coldPiRehydrationOutcome === 'degraded';
            if (coldPiRehydrationOutcome === 'fail-closed') {
              reportColdPiRehydrationFailure(
                {
                  log,
                  throwIpcError,
                  errorCode: localModelWindowSwitchErrorCode('MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN'),
                },
                coldPiFailureContext,
                new ColdPiRehydrationError('runtime-not-live', 'rehydrated Pi runtime is not live after bootstrap'),
              );
            }
            if (coldPiRehydrationOutcome === 'verified' && liveSessionBeforeRouteChange) {
              rehydratedColdPiRuntime = liveSessionBeforeRouteChange;
              currentRuntimeModel = liveSessionBeforeRouteChange.model;
              runtimeRouteChanged =
                currentRuntimeModel !== model || currentProviderId !== targetRouteProviderId;
              if ((modelSelectionOrigin === 'owner' && runtimeRouteChanged) ||
                  (followingLocalPiRoute && !runtimeRouteChanged)) {
                piPreview = await liveSessionBeforeRouteChange.previewModelSwitch?.(model, { providerId: targetRouteProviderId });
                assertRuntimeOwnerCurrent();
              }
            }
          }
        }
      }
      let targetContextWindow: number | undefined;
      let verifiedCurrentWindow: number | undefined;
      let budgetCompareWindow: number | undefined;
      let verifiedPiContextTokens: number | undefined;
      let modelWindowContextNeedsProtection = false;
      let modelWindowRebuilt = false;
      let verifiedScheduledPiRefresh = false;
      let ownerPiFinalWindow = false;
      const ownerWindowRebuild = modelSelectionOrigin === 'owner' && !runtimeStatus.remoteHostId;
      const allowRuntimeTargetWindow = ownerWindowRebuild && !runtimeStatus.orcaRole &&
        !parseOrcaRemoteLead(runtimeStatus.orcaRemoteLead);
      const unattendedWindowRebuild = internalOptions.applyingUnattendedSelection === true && localWindowRebuild;
      const resolveWindowForRoute = (
        agentKind: AgentKind,
        routeModelId: string,
        pid: string | null,
        verification = ownerWindowRebuild ? 'required' as const : undefined,
      ): number | null => {
        const subscription = agentKind === 'claude-code' && pid
          ? runtimeProviders.find(provider => provider.id === pid && provider.subscriptionPool === 'anthropic')
          : undefined;
        return resolveConfiguredContextWindow(
          agentKind === 'pi' ? runtimeCatalog : subscription ? { providers: [subscription] } : getActiveCatalog(),
          agentKind, pid, routeModelId, sessionContextWindowBudget, verification,
        );
      };
      if (runtimeAgentKind && (runtimeRouteChanged || piConfigurationRefresh || confirmedContextWindow !== undefined)) {
        const resolveRouteWindow = (_agentKind: string, modelId: string, pid: string | null) =>
          sshCodexProviders
            ? resolveVerifiedContextWindow({ providers: sshCodexProviders }, runtimeAgentKind, pid ?? 'openai', modelId)
            : resolveWindowForRoute(runtimeAgentKind, modelId, pid);
        const liveCurrentWindow = liveSessionBeforeRouteChange?.getUsageSnapshot?.().contextWindow;
        const switchWindows = resolveModelSwitchWindows({
          runtimeAgentKind, resolveRouteWindow, model, targetRouteProviderId,
          currentRuntimeModel, currentProviderId, piPreview, liveCurrentWindow,
        });
        const verifiedTargetWindow = switchWindows.verifiedTargetWindow;
        verifiedCurrentWindow = switchWindows.verifiedCurrentWindow;
        const resolvedCurrentWindow = currentRuntimeModel
          ? resolveWindowForRoute(runtimeAgentKind, currentRuntimeModel, currentProviderId ?? null)
          : null;
        budgetCompareWindow = verifiedCurrentWindow
          ?? (typeof resolvedCurrentWindow === 'number' && Number.isFinite(resolvedCurrentWindow)
            && resolvedCurrentWindow > 0
            ? resolvedCurrentWindow
            : undefined);
        targetContextWindow = verifiedTargetWindow ?? undefined;
        if (
          confirmedContextWindow !== undefined &&
          runtimeAgentKind !== 'pi' &&
          confirmedContextWindow !== targetContextWindow
        ) {
          throwIpcError(
            'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN',
            `confirmed context window ${confirmedContextWindow} does not match the verified target window ${targetContextWindow ?? 'unknown'} for model "${model}"`,
          );
        }
        if (!isDeviceLinkInvoke() && runtimeAgentKind === 'pi' &&
            !runtimeStatus.orcaRole && !parseOrcaRemoteLead(runtimeStatus.orcaRemoteLead)) {
          targetContextWindow = confirmedContextWindow ?? targetContextWindow;
        }
        const liveContextTokens = liveSessionBeforeRouteChange?.getUsageSnapshot?.().contextTokens;
        const { contextTokensKnown, contextTokens } = resolveModelSwitchContextTokens(runtimeStatus, liveContextTokens);
        modelWindowContextNeedsProtection = hasModelWindowContextToProtect(
          contextTokensKnown,
          contextTokens,
        );
        if (runtimeStatus.remoteHostId && localWindowRebuild && runtimeAgentKind === 'pi' &&
            runtimeRouteChanged && piPreview?.action === 'rebuild' &&
            runtimeStatus.sdkSessionId && modelWindowContextNeedsProtection &&
            resolveWindowForRoute('pi', model, targetRouteProviderId, 'required') === null) {
          throwIpcError(localModelWindowSwitchErrorCode('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'),
            'Pi cannot rebuild this task with an unverified target context window');
        }
        const readStrictTargetWindow = (): number | null =>
          lookupVerifiedContextWindow(
            (_agentKind, modelId, pid) =>
              sshCodexProviders
                ? resolveVerifiedContextWindow({ providers: sshCodexProviders }, runtimeAgentKind, pid ?? 'openai', modelId)
                : resolveWindowForRoute(runtimeAgentKind, modelId, pid, 'required'),
            model,
            targetRouteProviderId,
            runtimeAgentKind,
          );
        const canRecoverMissingCustomSource =
          internalOptions.source === 'user' &&
          internalOptions.configStaged !== true &&
          internalOptions.runtimeSource !== 'agent' &&
          internalOptions.applyingUnattendedSelection !== true &&
          !runtimeStatus.remoteHostId &&
          !runtimeStatus.orcaRole &&
          !parseOrcaRemoteLead(runtimeStatus.orcaRemoteLead) &&
          !rebuildLiveOrcaWorker &&
          (localWindowRebuild || ownerWindowRebuild) &&
          runtimeRouteChanged &&
          !!runtimeStatus.sdkSessionId &&
          typeof currentProviderId === 'string' &&
          currentProviderId.length > 0;
        const canRecoverMissingCustomConnection =
          canRecoverMissingCustomSource &&
          currentProviderId !== targetRouteProviderId;
        const canRecoverMissingCustomModel =
          canRecoverMissingCustomSource &&
          typeof currentRuntimeModel === 'string' &&
          currentRuntimeModel.length > 0 &&
          (currentProviderId !== targetRouteProviderId || currentRuntimeModel !== model);
        let missingCurrentColdPiSource: { category: string; detail: string } | null = null;
        if (
          runtimeAgentKind === 'pi' &&
          !liveSessionBeforeRouteChange &&
          !runtimeStatus.remoteHostId &&
          !!runtimeStatus.sdkSessionId &&
          coldPiRecoveryError
        ) {
          missingCurrentColdPiSource =
            await describeMissingColdPiConnection({
              error: coldPiRecoveryError,
              currentProviderId,
              providers: runtimeProviders,
              providerExists: customProviderExists,
              applyingOnSend: internalOptions.applyingUserSelectionOnSend,
            }) ??
            await describeMissingColdPiModel({
              error: coldPiRecoveryError,
              currentProviderId,
              currentModelId: currentRuntimeModel,
              providers: runtimeProviders,
              getCustomProvider,
              log,
              applyingOnSend: internalOptions.applyingUserSelectionOnSend,
            });
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
          if (isSessionInTurn(sessionId)) return deferLockedSelection();
        }
        let recoveringMissingCustomSource =
          missingCurrentColdPiSource !== null && (
            missingCurrentColdPiSource.category === 'current-provider-missing'
              ? canRecoverMissingCustomConnection
              : canRecoverMissingCustomModel
          );
        const livePiCanRecoverMissingSource =
          runtimeAgentKind === 'pi' &&
          liveSessionBeforeRouteChange !== undefined &&
          (piPreview?.action === 'rebuild' ||
            (ownerWindowRebuild &&
              !verifiedCurrentWindow &&
              (piPreview?.action === 'hot' || piPreview?.action === 'refresh')));
        if (
          !recoveringMissingCustomSource &&
          (canRecoverMissingCustomConnection || canRecoverMissingCustomModel) &&
          livePiCanRecoverMissingSource
        ) {
          recoveringMissingCustomSource =
            (canRecoverMissingCustomConnection && await isMissingSavedCustomProvider({
              providerId: currentProviderId,
              providers: runtimeProviders,
              providerExists: customProviderExists,
            })) ||
            (canRecoverMissingCustomModel && await isMissingSavedCustomModel({
              providerId: currentProviderId,
              modelId: currentRuntimeModel,
              agentKind: runtimeAgentKind,
              providers: runtimeProviders,
              getCustomProvider,
              log,
            }));
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
          if (isSessionInTurn(sessionId)) return deferLockedSelection();
        }
        let strictRecoveryTargetWindow: number | null = recoveringMissingCustomSource
          ? readStrictTargetWindow()
          : null;
        if (recoveringMissingCustomSource) {
          targetContextWindow = strictRecoveryTargetWindow ?? undefined;
        }
        ownerPiFinalWindow = ownerWindowRebuild && runtimeAgentKind === 'pi' &&
          !!runtimeStatus.sdkSessionId && modelWindowContextNeedsProtection &&
          !recoveringMissingCustomSource;
        const windowGateFailure = ownerWindowRebuild && runtimeAgentKind !== 'codex' &&
            runtimeStatus.sdkSessionId && modelWindowContextNeedsProtection
          ? describeModelWindowGateFailure({
              contextTokensKnown, verifiedCurrentWindow, targetContextWindow, runtimeAgentKind,
              model, targetRouteProviderId, rebuildLiveOrcaWorker, piPreview, allowRuntimeTargetWindow,
              missingCurrentColdPiConnection: recoveringMissingCustomSource,
            })
          : null;
        if (windowGateFailure) {
          if (rehydratedColdPiRuntime) await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
          if (windowGateFailure.category === 'current-window-unverified' && missingCurrentColdPiSource) {
            windowGateFailure.category = missingCurrentColdPiSource.category;
            windowGateFailure.detail = `${missingCurrentColdPiSource.detail}, ${windowGateFailure.detail}`;
          } else if (missingCurrentColdPiSource && windowGateFailure.category !== 'target-window-unverified') {
            windowGateFailure.detail = `${missingCurrentColdPiSource.detail}, ${windowGateFailure.detail}`;
          }
          log.warn('set-model: model window gate refused the runtime selection', {
            sessionId, ...windowGateFailure, model, targetRouteProviderId,
            contextTokens, verifiedCurrentWindow, targetContextWindow,
            piPreviewAction: piPreview?.action ?? null,
            ...(missingCurrentColdPiSource ? { missingCurrentColdPiConnection: missingCurrentColdPiSource.category } : {}),
          });
          const prefix = runtimeAgentKind === 'pi'
            ? 'Pi final context window could not be verified'
            : 'target context window or current usage could not be verified';
          const message = `${prefix} (${windowGateFailure.category}: ${windowGateFailure.detail}); runtime selection was not changed`;
          if (windowGateFailure.category === 'target-window-unverified') {
            throwIpcError('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN',
              `${message}. Choose a model with a known window, or configure its window on the task computer and select it again.`);
          }
          const recoveryGuidance = missingCurrentColdPiSource?.category === 'current-provider-missing'
            ? 'Choose a healthy model connection with a known context window, or start a new task.'
            : missingCurrentColdPiSource || recoveringMissingCustomSource
              ? 'Choose an available model with a known context window, or start a new task.'
              : 'Switch back to the previous model or switch models on the computer running this task.';
          throwIpcError('PRECONDITION_FAILED', `${message}. ${recoveryGuidance}`);
        }
        const shrinkingWithUnknownUsage = runtimeRouteChanged && (runtimeStatus.lastTurnEndedAt ?? 0) > 0 &&
          contextTokens <= 0 && !modelSwitchPreservesContextWindow(
            budgetCompareWindow ?? runtimeStatus.contextWindow, targetContextWindow,
          );
        let rebuildFreshSwitchHandoff = false;
        if (shrinkingWithUnknownUsage && verifiedTargetWindow && !runtimeStatus.remoteHostId &&
            !runtimeStatus.agentDeviceId && !runtimeStatus.orcaRole && !parseOrcaRemoteLead(runtimeStatus.orcaRemoteLead)) {
          rebuildFreshSwitchHandoff = await hasFreshPendingHandoff(
            sessionId,
            runtimeStatus.agentKind,
            Math.max(runtimeStatus.lastTurnEndedAt ?? 0, runtimeStatus.clearedAt ?? 0),
          );
          assertRuntimeOwnerCurrent();
          if (isSessionInTurn(sessionId)) return deferLockedSelection();
        }
        const inTurn = isSessionInTurn(sessionId);
        verifiedScheduledPiRefresh = followingLocalPiRoute && !runtimeRouteChanged && !inTurn &&
          piPreview?.action === 'hot' && piPreview.windowVerified &&
          modelSwitchPreservesContextWindow(verifiedCurrentWindow, piPreview.targetContextWindow) &&
          modelSwitchPreservesContextWindow(verifiedCurrentWindow, verifiedTargetWindow);
        const modelSwitchPlan = planUserRuntimeModelSwitch({
          agentKind: runtimeAgentKind ?? 'claude-code',
          model,
          providerId: targetRouteProviderId ?? null,
          currentFastMode: getSessionFastMode(sessionId),
          gate: {
            inTurn,
            isRemote: !!runtimeStatus.remoteHostId || modelSelectionOrigin === 'scoped' ||
              (!ownerWindowRebuild && !internalOptions.applyingUserSelectionOnSend && isDeviceLinkInvoke()),
            agentKind: runtimeAgentKind,
            runtimeRouteChanged: runtimeRouteChanged || (piConfigurationRefresh && !verifiedScheduledPiRefresh),
            verifiedTargetWindow: recoveringMissingCustomSource ? strictRecoveryTargetWindow : verifiedTargetWindow,
            verifiedCurrentWindow,
            contextTokensKnown,
            contextTokens,
          },
          ...(atomicSelection ? { selection: atomicSelection } : {}),
        });
        if (modelSwitchPlan.outcome === 'defer') {
          return deferLockedSelection();
        }
        const zeroUsageWindowUnverified =
          runtimeRouteChanged &&
          !!runtimeStatus.sdkSessionId &&
          (runtimeStatus.lastTurnEndedAt ?? 0) > 0 &&
          contextTokens <= 0 &&
          !modelSwitchPreservesContextWindow(budgetCompareWindow ?? runtimeStatus.contextWindow, targetContextWindow);
        if (
          !recoveringMissingCustomSource &&
          (canRecoverMissingCustomConnection || canRecoverMissingCustomModel) &&
          zeroUsageWindowUnverified &&
          (runtimeAgentKind !== 'pi' ||
            (liveSessionBeforeRouteChange !== undefined && piPreview?.action !== 'unavailable'))
        ) {
          recoveringMissingCustomSource =
            (canRecoverMissingCustomConnection && await isMissingSavedCustomProvider({
              providerId: currentProviderId,
              providers: runtimeProviders,
              providerExists: customProviderExists,
            })) ||
            (canRecoverMissingCustomModel && await isMissingSavedCustomModel({
              providerId: currentProviderId,
              modelId: currentRuntimeModel,
              agentKind: runtimeAgentKind,
              providers: runtimeProviders,
              getCustomProvider,
              log,
            }));
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
          if (isSessionInTurn(sessionId)) return deferLockedSelection();
          if (recoveringMissingCustomSource) {
            strictRecoveryTargetWindow = readStrictTargetWindow();
            targetContextWindow = strictRecoveryTargetWindow ?? undefined;
            ownerPiFinalWindow = false;
          }
        }
        const hasVerifiedTargetWindow =
          typeof strictRecoveryTargetWindow === 'number' && strictRecoveryTargetWindow > 0;
        if (
          recoveringMissingCustomSource &&
          !hasVerifiedTargetWindow &&
          (modelWindowContextNeedsProtection || zeroUsageWindowUnverified)
        ) {
          const detailPrefix = missingCurrentColdPiSource
            ? `${missingCurrentColdPiSource.detail}; `
            : '';
          throwIpcError(
            'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN',
            `${detailPrefix}target model has no verified context window. Choose a model with a known window, or configure its window and select it again.`,
          );
        }
        let forceMissingCustomSourceRebuild = false;
        let recoveredPiUsageRequiresRebuild = false;
        if (zeroUsageWindowUnverified && !rebuildFreshSwitchHandoff) {
          const canProbePiLiveUsage =
            internalOptions.applyingUserSelectionOnSend === true ||
            internalOptions.source === 'fallback' ||
            internalOptions.configStaged === true;
          const probeTargetWindow = recoveringMissingCustomSource
            ? strictRecoveryTargetWindow
            : verifiedTargetWindow;
          if (runtimeAgentKind === 'pi' && canProbePiLiveUsage &&
              (piPreview?.action === 'hot' || piPreview?.action === 'refresh' ||
                (piPreview?.action === 'rebuild' && internalOptions.source === 'user' && !recoveringMissingCustomSource)) &&
              localWindowRebuild && !runtimeStatus.remoteHostId && !isDeviceLinkInvoke() &&
              contextTokensKnown && contextTokens === 0 && liveContextTokens === 0 && probeTargetWindow &&
              liveSessionBeforeRouteChange?.getContextUsage) {
            const usage = await liveSessionBeforeRouteChange.getContextUsage().catch((error: unknown) => {
              const diagnostic = error instanceof Error && 'code' in error && error.code === 'PI_RPC_TIMEOUT'
                ? 'PI_RPC_TIMEOUT' : 'PI_USAGE_READ_FAILED';
              log.warn('set-model: Pi context usage read failed', { diagnostic });
              return undefined;
            });
            assertRuntimeOwnerCurrent();
            if (isSessionInTurn(sessionId)) return deferLockedSelection();
            if (maker.getSession(sessionId) === liveSessionBeforeRouteChange && usage &&
                Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) {
              if (shouldSkipColdPiWindowRehydration({ contextTokens: usage.totalTokens, targetContextWindow: probeTargetWindow })) {
                verifiedPiContextTokens = usage.totalTokens;
              } else if (internalOptions.source === 'user' && internalOptions.applyingUserSelectionOnSend === true) {
                recoveredPiUsageRequiresRebuild = true;
              }
            }
          }
          if (verifiedPiContextTokens === undefined && !recoveredPiUsageRequiresRebuild) {
            if (recoveringMissingCustomSource && hasVerifiedTargetWindow) {
              forceMissingCustomSourceRebuild = true;
            } else {
              rejectUnknownUsage('current context usage is unknown and the target window cannot be verified to retain it');
            }
          }
        }
        if (modelSwitchPlan.outcome === 'reject') {
          throwIpcError(
            localModelWindowSwitchErrorCode('MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED'),
            'remote model-window rebuild is unsupported; runtime selection was not changed',
          );
        }
        if (
          !ownerPiFinalWindow &&
          (rebuildFreshSwitchHandoff || !modelSwitchPlan.skipRebuild || forceMissingCustomSourceRebuild || recoveredPiUsageRequiresRebuild) &&
          typeof targetContextWindow === 'number' &&
          targetContextWindow > 0
        ) {
          if (!contextOverflowRolloverHolder) {
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_PROTECTION_UNAVAILABLE'),
              'model window switch protection is unavailable; runtime selection was not changed',
            );
          }
          let pendingClearedForWindowRebuild = false;
          let confirmationContextTokens: number | undefined;
          let preparation: ModelWindowSwitchPreparationResult;
          try {
            preparation = await contextOverflowRolloverHolder.prepareModelWindowSwitch(sessionId, {
              contextWindow: targetContextWindow!,
              verifiedHandoffWindow: resolveWindowForRoute(
                runtimeAgentKind, model, targetRouteProviderId, 'required',
              ),
              nextInputChars: internalOptions.nextInputChars,
              recheckTargetPressure: true,
              ...(rebuildFreshSwitchHandoff ? { rebuildFreshSwitchHandoff: true } : {}),
              confirmedTargetPressure:
                (internalOptions.source === 'user' &&
                  (ownerWindowRebuild || localWindowRebuild)) || unattendedWindowRebuild ||
                (modelSelectionOrigin === undefined && !isDeviceLinkInvoke() && confirmedContextWindow === targetContextWindow),
              ...(recoveringMissingCustomSource && runtimeAgentKind === 'pi' && !liveSessionBeforeRouteChange
                ? { allowPersistedColdPiHandoff: true }
                : {}),
              ...(forceMissingCustomSourceRebuild
                ? { forceRebuildWhenUsageUnknown: true }
                : {}),
              onConfirmationRequired: (contextTokens) => {
                confirmationContextTokens = contextTokens;
              },
              assertCanCommit: () => { assertRuntimeOwnerCurrent(); assertSharedTaskCurrent.admit(); },
              beforeClose: () => {
                if (!internalOptions.applyingPiCredentialPending) {
                  clearPendingCredentialSwitchForSession(sessionId, { wake: false });
                  pendingClearedForWindowRebuild = true;
                }
              },
            });
          } catch (error) {
            if (
              pendingClearedForWindowRebuild &&
              sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)
            ) {
              if (previousRuntime.pendingCredentialSwitch) {
                pendingCredentialSwitchHolder?.register(
                  sessionId,
                  previousRuntime.pendingCredentialSwitch,
                );
              } else {
                wakeSessionInputAfterCredentialSwitch(sessionId);
              }
            }
            throw error;
          }
          if (preparation === 'confirmation-required') {
            if (!previousRuntime.hadLiveSession && maker.getSession(sessionId)) {
              await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
            }
            restoreControlStores();
            if (isDeviceLinkInvoke()) {
              throwIpcError(
                'PRECONDITION_FAILED',
                'remote model-window confirmation is unsupported; runtime selection was not changed',
              );
            }
            if (!confirmationContextTokens || confirmationContextTokens <= 0) {
              rejectUnknownUsage('verified model-window confirmation usage is unavailable');
            }
            return {
              deferred: false,
              superseded: false,
              contextWindowConfirmationRequired: targetContextWindow,
              contextTokensForConfirmation: confirmationContextTokens,
              currentContextWindowForConfirmation: verifiedCurrentWindow,
            };
          }
          if (preparation === 'not-needed' && recoveredPiUsageRequiresRebuild) {
            rejectUnknownUsage('recovered Pi usage requires a model-window handoff before switching');
          }
          if (preparation === 'busy') {
            return deferLockedSelection();
          }
          if (preparation === 'remote-unsupported') {
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED'),
              'this remote task cannot safely rebuild context for the smaller model window',
            );
          }
          if (preparation === 'unknown-context') {
            if (!previousRuntime.hadLiveSession && maker.getSession(sessionId)) {
              await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
            }
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN'),
              'current context window is unknown; runtime selection was not changed',
            );
          }
          if (preparation === 'in-flight') {
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_PREPARATION_IN_PROGRESS'),
              'context preparation is already running; retry the model switch after it finishes',
            );
          }
          assertRuntimeOwnerCurrent();
          modelWindowRebuilt = preparation === 'rebuilt';
          if (
            modelWindowRebuilt &&
            effectiveProviderId === undefined &&
            previousRuntime.pendingCredentialSwitch
          ) {
            effectiveProviderId = targetRouteProviderId;
          }
        }
      }
      const reconcileRetainedLiveProfile = async (): Promise<void> => {
        const retainedSession = maker.getSession(sessionId);
        if (!retainedSession || !sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
          return;
        }
        const retainedProviderId =
          effectiveProviderId === undefined
            ? (previousRuntime.providerId ?? null)
            : (normalizeSessionProviderId(effectiveProviderId) ?? null);
        let targetModelHasFixedEffort = atomicSelection?.effort === null;
        if (!targetModelHasFixedEffort) {
          try {
            const retainedProviders = await getDesktopProviderService().listProviders({
              allowSideEffects: false,
              catalog: getActiveCatalog(),
            });
            const actualRetainedProviderId =
              retainedProviderId ??
              effectiveSourceIdForModel(
                retainedProviders,
                null,
                retainedSession.model,
                retainedSession.agentKind,
              );
            const retainedProvider = retainedProviders.find(
              (provider) => provider.id === actualRetainedProviderId,
            );
            targetModelHasFixedEffort =
              findCatalogModel(retainedProvider, retainedSession.model, retainedSession.agentKind, {
                exact: true,
              })?.efforts.length === 0;
          } catch (error) {
            log.debug('retained runtime model capability lookup failed', {
              sessionId,
              model: retainedSession.model,
              providerId: retainedProviderId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (!sessionRuntimeControlOwnerEpochMatches(runtimeOwnerEpoch)) {
          return;
        }
        const retainedProfile: SessionRuntimeProfile = {
          agentKind: retainedSession.agentKind,
          model: retainedSession.model,
          providerId: retainedProviderId,
          effort: resolveRetainedRuntimeEffort({
            targetModelHasFixedEffort,
            requestedEffort: atomicSelection?.effort,
            liveEffort: retainedSession.getEffort(),
            previousEffort: previousRuntime.effort,
          }),
          fastMode: retainedSession.getFastMode() ?? previousRuntime.fastMode,
        };
        if (effectiveProviderId !== undefined) {
          setSessionProvider(sessionId, retainedProfile.providerId);
        }
        setSessionEffort(sessionId, retainedProfile.effort);
        setSessionFastMode(sessionId, retainedProfile.fastMode);
        if (!internalOptions.applyingPiCredentialPending) pendingCredentialSwitchHolder?.clear(sessionId);
        if (internalOptions.source === 'user') {
          recordRecoveredSessionRuntimeMutation(sessionId, retainedProfile);
        } else if (!routeExplicit) {
          recordRecoveredSessionRuntimeAxisMutation(sessionId, retainedProfile);
        } else {
          acceptSessionRuntimeMutation({
            sessionId,
            source: internalOptions.source,
            previousProfile: internalOptions.previousProfile,
            profile: retainedProfile,
            deferred: false,
          });
        }
        if (!internalOptions.applyingUserSelectionOnSend) {
          await agentSwitchPending.clear(sessionId);
          broadcastSessionPatched(sessionId, {
            agentSwitchIntent: null,
            agentSwitchIntentCanceled: true,
          });
        }
        wakeSessionInputAfterCredentialSwitch(sessionId);
        await broadcastSessionRuntimeProjection(sessionId).catch((error) => {
          log.debug('recovered runtime projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      };
      try {
        const transferDb = getCurrentDbClientSnapshot();
        const transferOwner = captureDataOwnerBroadcastScope();
        const transferStatus = modelWindowRebuilt && runtimeAgentKind === 'codex'
          ? (await transferDb!.client.drizzle.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1))[0]
          : runtimeStatus;
        assertRuntimeOwnerCurrent();
        if (!transferStatus || transferStatus.status !== 'active') {
          throw new Error('Codex writer transfer task changed');
        }
        const transferMeta = runtimeAgentKind === 'codex' ? await maker.getSessionMeta(sessionId) : null;
        const transferTarget = {
          sessionId,
          model,
          providerId: targetRouteProviderId,
          remoteHostId: transferStatus.remoteHostId ?? undefined,
          ...(transferMeta?.reviewMode ? { reviewMode: true as const } : {}),
        };
        const codexReselection = reselectBuiltinCodexSource && routeExplicit && currentProviderId === 'openai'
          && runtimeAgentKind === 'codex' && targetRouteProviderId === 'openai'
          && !transferStatus.remoteHostId && !transferStatus.agentDeviceId
          ? captureCodexSourceReselection(sessionId, model, transferStatus.sdkSessionId) : undefined;
        const pendingCommit = internalOptions.modelChoiceCommit;
        const reselectionReceipt = pendingCommit && codexReselection && internalOptions.applyingUserSelectionOnSend
          ? codexSourceReselectionReceipt(codexReselection) : undefined;
        const modelChoiceCommit = pendingCommit && reselectionReceipt
          ? { ...pendingCommit, codexSourceReselection: reselectionReceipt } : pendingCommit;
        const retainedCodexThread = !codexReselection && routeExplicit && runtimeAgentKind === 'codex' &&
          !transferStatus.remoteHostId && !!transferStatus.sdkSessionId;
        const deferForAccountHandoff = retainedCodexThread && internalOptions.applyingUserSelectionOnSend &&
          !transferStatus.agentDeviceId && await needsSubscriptionAccountHandoff?.(sessionId, {
            agentKind: 'codex', providerId: targetRouteProviderId, model, sdkSessionId: transferStatus.sdkSessionId,
          });
        const canTransferThread = retainedCodexThread && !deferForAccountHandoff;
        const assertTransferOwner = () => {
          assertRuntimeOwnerCurrent();
          if (!transferDb || !isDataOwnerBroadcastScopeCurrent(transferOwner) ||
              getCurrentDbClientSnapshot()?.clientEpoch !== transferDb.clientEpoch) {
            throw new Error('Codex writer transfer owner changed');
          }
        };
        const relinkCodexThread = async () => {
          assertTransferOwner();
          const sourceSnapshot = { ...transferStatus, id: sessionId };
          const sourcePredicate = codexThreadTransferSourcePredicate(sourceSnapshot);
          const transferred = await relinkCodexProviderThread({
            readSource: async () => {
              assertTransferOwner();
              const [source] = await transferDb!.client.drizzle.select({ id: sessions.id })
                .from(sessions).where(sourcePredicate).limit(1);
              assertTransferOwner();
              if (!source) throw new Error('Codex writer transfer source changed');
              return {
                sdkSessionId: transferStatus.sdkSessionId,
                model: transferStatus.model ?? currentRuntimeModel ?? model,
                providerId: transferStatus.providerId,
                effort: transferStatus.effort,
                fastMode: transferStatus.fastMode,
                workingDir: transferStatus.workingDir,
              };
            },
            needsFork: async (threadId) => {
              assertTransferOwner();
              return maker.requiresCodexThreadHostTransfer({ ...transferTarget, threadId });
            },
            fork: async ({ sourceSdkSessionId, workingDir }) => {
              assertTransferOwner();
              return maker.forkSdkSession('codex', {
                sourceSdkSessionId, workingDir, model,
                upToMessageId: undefined,
                providerId: targetRouteProviderId,
                stripEncryptedReasoning: false,
              });
            },
            commit: async ({ newSdkSessionId, target }) => {
              assertTransferOwner();
              return commitCodexThreadTransfer(transferDb!.client, sourceSnapshot, {
                sdkSessionId: newSdkSessionId,
                model: target.model,
                providerId: target.providerId,
                ...(target.effort !== null && isSupportedRuntimeEffort(target.effort) ? { effort: target.effort } : {}),
                fastMode: target.fastMode,
                ...(modelWindowRebuilt && targetContextWindow ? { contextWindow: targetContextWindow } : {}),
              }, internalOptions.modelChoiceCommit);
            },
          }, {
            sessionId,
            target: {
              model, providerId: targetRouteProviderId,
              effort: atomicSelection ? atomicSelection.effort : transferStatus.effort,
              fastMode: atomicSelection ? atomicSelection.fastMode : transferStatus.fastMode,
            },
          });
          assertTransferOwner();
          if (transferred) {
            try {
              broadcastSessionPatched(sessionId, {
                sdkSessionId: transferred.newSdkSessionId,
                model, providerId: targetRouteProviderId,
                ...(internalOptions.modelChoiceCommit?.permissionMode !== undefined
                  ? { permissionMode: internalOptions.modelChoiceCommit.permissionMode } : {}),
              }, transferOwner);
            } catch (error) {
              log.warn('Codex writer transfer projection failed after commit', {
                sessionId, error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        };
        assertRuntimeOwnerCurrent();
        const deferredSelection: PendingCredentialSwitch['deferredSelection'] = internalOptions.source === 'user' &&
          !configuredCredentialSelection &&
          (runtimeAgentKind === 'claude-code' || runtimeAgentKind === 'codex') &&
          dbToMakerAgentKind(runtimeStatus.agentKind) === runtimeAgentKind
          ? {
              agentKind: runtimeAgentKind,
              explicitAxes: credentialSelectionAxes,
              effort: atomicSelection ? atomicSelection.effort : currentEffort ?? runtimeStatus.effort,
              fastMode: atomicSelection?.fastMode ?? runtimeStatus.fastMode ?? false,
              clearScheduledBaseline: true,
              onCommitted: () => reconcileBotModelRoute.acceptTaskChoice(sessionId),
            }
          : undefined;
        const result: Awaited<ReturnType<typeof applyRuntimeSetModelChange>> = routeExplicit
          ? await applyRuntimeSetModelChange({
              maker,
              beforeMutation: internalOptions.beforeMutation,
              admit: () => { assertRuntimeOwnerCurrent(); assertSharedTaskCurrent.admit(); },
              sessionId,
              model,
              providerId: effectiveProviderId,
              ...(piConfigurationRefresh ? { refreshPiConfiguration: true } : {}),
              assertSessionCloseSupported: (piTargetWindow) => {
                if (verifiedPiContextTokens !== undefined || verifiedScheduledPiRefresh) {
                  rejectUnknownUsage('Pi cannot verify the replacement window before retiring the current runtime');
                }
                if (runtimeAgentKind !== 'pi' || runtimeRouteChanged || piConfigurationRefresh || !runtimeStatus.sdkSessionId) return;
                const usage = liveSessionBeforeRouteChange?.getUsageSnapshot?.();
                const { contextTokensKnown, contextTokens } = resolveModelSwitchContextTokens(runtimeStatus, usage?.contextTokens);
                if (!hasModelWindowContextToProtect(contextTokensKnown, contextTokens)) return;
                if (!localWindowRebuild || runtimeStatus.remoteHostId) {
                  throwIpcError('PRECONDITION_FAILED', 'Pi cannot reload this task outside the model-window transaction');
                }
                const verifiedWindow = resolveWindowForRoute('pi', model, targetRouteProviderId, 'required');
                if (!modelSwitchPreservesContextWindow(usage?.contextWindow, piTargetWindow) ||
                    !modelSwitchPreservesContextWindow(usage?.contextWindow, verifiedWindow)) {
                  throwIpcError(localModelWindowSwitchErrorCode('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'),
                    'Pi cannot reload this task without preserving its current context window');
                }
              },
              ...(canTransferThread ? {
                requiresCodexThreadRelink: () => maker.requiresCodexThreadHostTransfer({
                  ...transferTarget, threadId: transferStatus.sdkSessionId!,
                }),
                relinkCodexThread,
              } : {}),
              ...(atomicSelection?.effort
                ? {
                    effort: atomicSelection.effort as
                      'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent',
                  }
                : {}),
              ...(runtimeAgentKind === 'pi' && atomicSelection?.thinking !== undefined
                ? { thinkingEnabled: atomicSelection.thinking }
                : {}),
              forceSessionRebuild:
                !!codexReselection || deferForAccountHandoff || rebuildLiveOrcaWorker ||
                (atomicSelection?.effort === null && runtimeAgentKind !== 'pi') ||
                (runtimeAgentKind !== 'pi' &&
                  sessionContextWindowBudget !== null &&
                  targetContextWindow !== undefined &&
                  targetContextWindow !== budgetCompareWindow),
              ...(sessionContextWindowBudget !== null && targetContextWindow !== undefined
                ? { contextWindowBudget: targetContextWindow }
                : {}),
              isSessionInTurn,
              registerPendingCredentialSwitch: registerPendingCredentialSwitchForSession,
              ...(codexReselection || configuredCredentialSelection ? { deferBusyCredentialSwitch: false } : {}),
              deferredSelection,
              clearPendingCredentialSwitch: internalOptions.applyingPiCredentialPending
                ? () => {}
                : atomicSelection ||
                (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh))
                ? (pendingSessionId) =>
                    clearPendingCredentialSwitchForSession(pendingSessionId, { wake: false })
                : clearPendingCredentialSwitchForSession,
              ...(!rebuildLiveOrcaWorker && !atomicSelection &&
                !(runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh))
                ? { wakeSessionInputQueue: wakeSessionInputAfterCredentialSwitch }
                : {}),
              getPendingCredentialSwitch: getPendingCredentialSwitchTarget,
              codexAuthInjection: getCodexProxyAuthInjectionState(),
              logger: log,
            })
          : { status: 'applied' };
        const response = {
          deferred: result.status === 'deferred',
          superseded: false,
        };
        if (supersededByOwnerBoundary()) {
          return { deferred: false, superseded: true };
        }
        if (response.deferred && stageExplicitAgentSelection) return stagePendingSelection();
        if (response.deferred && deferredSelection) {
          if (isDeviceLinkInvoke()) markRemoteSettingPersistedInsideHandler(response);
          const generation = recordUserSessionRuntimeMutation(sessionId, { preserveEffective: true });
          await agentSwitchPending.clear(sessionId);
          broadcastSessionPatched(sessionId, {
            agentSwitchIntent: projectDeferredCredentialSwitchIntent(getPendingCredentialSwitchTarget(sessionId)),
          });
          return Object.assign(response, { generation });
        }
        if (result.persistedRoute === true && isDeviceLinkInvoke()) {
          markRemoteSettingPersistedInsideHandler(response);
        }
        const piSessionAfterRouteChange = maker.getSession(sessionId);
        if (ownerPiFinalWindow && result.status === 'applied' && result.retiredRuntime) {
          restoreControlStores();
          throwIpcError('PRECONDITION_FAILED', 'Pi final context window could not be verified (runtime-retired: the Pi runtime was retired before its final window could be read); runtime selection was not changed');
        }
        if (
          runtimeAgentKind === 'pi' &&
          (runtimeRouteChanged || piConfigurationRefresh) &&
          result.status !== 'deferred' &&
          result.retiredRuntime !== true &&
          !modelWindowRebuilt &&
          !coldPiRouteWithoutLiveWindowCheck
        ) {
          if (!piSessionAfterRouteChange) {
            restoreControlStores();
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'),
              'Pi target runtime could not be verified; runtime selection was not accepted',
            );
          }
          const reportedPiWindow = piSessionAfterRouteChange.getUsageSnapshot?.().contextWindow;
          const verifiedPiWindow = resolveWindowForRoute('pi', model, targetRouteProviderId);
          const finalPiWindow = resolveFinalPiSwitchWindow(
            reportedPiWindow, verifiedPiWindow, ownerPiFinalWindow && !allowRuntimeTargetWindow,
          );
          if (finalPiWindow === undefined || (verifiedPiContextTokens !== undefined &&
              !shouldSkipColdPiWindowRehydration({ contextTokens: verifiedPiContextTokens, targetContextWindow: finalPiWindow }))) {
            await closeRejectedPiRuntime('final context window could not be verified to retain the current context');
            if (finalPiWindow !== undefined) {
              rejectUnknownUsage('the final Pi window cannot safely retain the current context');
            }
            throwIpcError(
              localModelWindowSwitchErrorCode('MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN'),
              'Pi did not expose its verified final context window; runtime selection was not accepted',
            );
          }
          targetContextWindow = finalPiWindow;
          if (
            modelWindowContextNeedsProtection &&
            typeof verifiedCurrentWindow === 'number' &&
            finalPiWindow < verifiedCurrentWindow!
          ) {
            if (!contextOverflowRolloverHolder) {
              await closeRejectedPiRuntime('model-window protection was unavailable');
              throwIpcError(
                localModelWindowSwitchErrorCode('MODEL_WINDOW_PROTECTION_UNAVAILABLE'),
                'model window switch protection is unavailable; runtime selection was not changed',
              );
            }
            let finalPressureContextTokens: number | undefined;
            let finalPreparation: ModelWindowSwitchPreparationResult;
            try {
              finalPreparation = await contextOverflowRolloverHolder.prepareModelWindowSwitch(
                sessionId,
                {
                  contextWindow: finalPiWindow,
                  verifiedHandoffWindow: resolveConfiguredContextWindow(
                    runtimeCatalog, 'pi', targetRouteProviderId, model,
                    Math.min(sessionContextWindowBudget ?? finalPiWindow, finalPiWindow), 'required',
                  ),
                  nextInputChars: internalOptions.nextInputChars,
                  recheckTargetPressure: true,
                  confirmedTargetPressure:
                    (internalOptions.source === 'user' && internalOptions.applyingUserSelectionOnSend === true &&
                      ((ownerWindowRebuild && verifiedPiWindow !== null) || localWindowRebuild)) || unattendedWindowRebuild ||
                    (modelSelectionOrigin === undefined && !isDeviceLinkInvoke() && confirmedContextWindow === finalPiWindow),
                  onConfirmationRequired: (contextTokens) => {
                    finalPressureContextTokens = contextTokens;
                  },
                  assertCanCommit: assertRuntimeOwnerCurrent,
                },
              );
            } catch (error) {
              await closeRejectedPiRuntime('final-window preparation threw');
              throw error;
            }
            if (finalPreparation === 'confirmation-required') {
              assertRuntimeOwnerCurrent();
              await closeRejectedPiRuntime('final-window confirmation was required');
              if (isDeviceLinkInvoke()) {
                throwIpcError(
                  'PRECONDITION_FAILED',
                  'remote model-window confirmation is unsupported; runtime selection was not changed',
                );
              }
              return {
                ...response,
                contextWindowConfirmationRequired: finalPiWindow,
                contextTokensForConfirmation: finalPressureContextTokens,
                currentContextWindowForConfirmation: verifiedCurrentWindow,
              };
            }
            if (finalPreparation === 'rebuilt') {
              modelWindowRebuilt = true;
              targetContextWindow = finalPiWindow;
            } else if (finalPreparation !== 'not-needed') {
              await closeRejectedPiRuntime(`final-window preparation returned ${finalPreparation}`);
              const finalPreparationCode =
                finalPreparation === 'remote-unsupported'
                  ? 'MODEL_WINDOW_REMOTE_REBUILD_UNSUPPORTED'
                  : finalPreparation === 'busy'
                    ? 'MODEL_SWITCH_TASK_RUNNING'
                    : finalPreparation === 'in-flight'
                      ? 'MODEL_WINDOW_PREPARATION_IN_PROGRESS'
                      : 'MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN';
              throwIpcError(
                localModelWindowSwitchErrorCode(finalPreparationCode),
                finalPreparation === 'remote-unsupported'
                  ? 'remote model-window rebuild is unsupported; runtime selection was not changed'
                  : `Pi final-window context preparation failed: ${finalPreparation}`,
              );
            }
          }
        }
        if (atomicSelection) {
          const selectionToCommit = atomicSelection;
          assertRuntimeOwnerCurrent();
          assertSharedTaskCurrent.admit();
          const commitControlStores = () => {
            setSessionEffort(sessionId, selectionToCommit.effort);
            setSessionFastMode(sessionId, selectionToCommit.fastMode);
          };
          const sess = maker.getSession(sessionId);
          if (
            sess &&
            result.status !== 'deferred' &&
            !pendingCredentialSwitchHolder?.has(sessionId)
          ) {
            await applyRuntimeSelectionAxesWithRecovery({
              session: sess,
              effort: selectionToCommit.effort,
              fastMode: selectionToCommit.fastMode,
              applyEffort:
                runtimeAgentKind !== 'pi' &&
                (routeExplicit || internalOptions.effortExplicit === true),
              applyFastMode: routeExplicit || internalOptions.fastExplicit === true,
              assertCanCommit: assertRuntimeOwnerCurrent,
              commitControlStores,
              restoreControlStores,
              terminateSession: () =>
                withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId)),
              recoverLiveProfileAfterTerminationFailure: reconcileRetainedLiveProfile,
            });
          } else {
            commitControlStores();
          }
        }
        if (result.status === 'deferred' && internalOptions.modelChoiceCommit) return response;
        const appliedToolModelChoice = result.status === 'applied' && internalOptions.source === 'agent' &&
          routeExplicit && (runtimeAgentKind === 'claude-code' || runtimeAgentKind === 'codex') &&
          !runtimeStatus.remoteHostId &&
          currentProviderId === targetRouteProviderId && runtimeStatus.model !== model &&
          isExplicitAgentSwitchIntent({
            runtimeSource: internalOptions.source,
            configStaged: internalOptions.configStaged,
            routeChangeAttribution: internalOptions.routeChangeAttribution,
          });
        let persistedRoute = result.persistedRoute === true;
        if (
          !persistedRoute &&
          (modelWindowRebuilt ||
            (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh)) ||
            appliedToolModelChoice ||
            internalOptions.persistRenamedSessionModel === true ||
            internalOptions.persistRoute === true ||
            (internalOptions.source === 'user' && (isDeviceLinkInvoke() || atomicSelection)))
        ) {
          const patch: Record<string, unknown> = { model };
          if (effectiveProviderId !== undefined) {
            patch.providerId = normalizeSessionProviderId(
              typeof effectiveProviderId === 'string' ? effectiveProviderId : null,
            );
          }
          if (atomicSelection) {
            if (atomicSelection.effort !== null) {
              patch.effort = atomicSelection.effort;
            }
            patch.fastMode = atomicSelection.fastMode;
          }
          if (modelWindowRebuilt && targetContextWindow) {
            patch.contextWindow = targetContextWindow;
          }
          const routeProjectionOwnerScope = captureDataOwnerBroadcastScope();
          try {
            assertRuntimeOwnerCurrent();
            assertSharedTaskCurrent.admit();
            await applyModelChoicePermission();
            await persistSessionFields(sessionId, patch, modelChoiceCommit ? { modelChoiceCommit } : undefined);
            persistedRoute = true;
          } catch (persistenceError) {
            admission?.assertCurrent();
            if (!internalOptions.applyingPiCredentialPending) pendingCredentialSwitchHolder?.clear(sessionId);
            restoreControlStores();
            let recoveryError: unknown;
            const shouldCloseRuntimeAfterPersistenceFailure =
              (result.status !== 'deferred' && previousRuntime.hadLiveSession) ||
              rehydratedColdPiRuntime !== undefined;
            if (
              shouldCloseRuntimeAfterPersistenceFailure &&
              maker.getSession(sessionId)
            ) {
              try {
                await withRehydrateCloseSuppressed(sessionId, () => maker.closeSession(sessionId));
              } catch (error) {
                recoveryError = error;
              }
            }
            if (previousRuntime.pendingCredentialSwitch) {
              pendingCredentialSwitchHolder?.register(
                sessionId,
                previousRuntime.pendingCredentialSwitch,
              );
            } else if (!recoveryError && !internalOptions.applyingPiCredentialPending) {
              wakeSessionInputAfterCredentialSwitch(sessionId);
            }
            if (recoveryError) {
              await reconcileRetainedLiveProfile();
              throw new AggregateError(
                [persistenceError, recoveryError],
                'runtime selection persistence and session recovery both failed',
              );
            }
            throw persistenceError;
          }
          if (modelWindowRebuilt && targetContextWindow) {
            broadcastSessionPatched(
              sessionId,
              {
                contextTokens: 0,
                contextWindow: targetContextWindow,
              },
              routeProjectionOwnerScope,
            );
          }
          if (isDeviceLinkInvoke()) {
            markRemoteSettingPersistedInsideHandler(response);
          }
        }
        if (!internalOptions.applyingUserSelectionOnSend) {
          await agentSwitchPending.clear(sessionId);
          broadcastSessionPatched(sessionId, {
            agentSwitchIntent: null,
            agentSwitchIntentCanceled: true,
          });
        }
        if (supersededByOwnerBoundary(persistedRoute)) {
          return { deferred: false, superseded: true };
        }
        let generation: number;
        if (internalOptions.source === 'user') {
          if (!internalOptions.configStaged) {
            await updateScheduledPreference(sessionId, null);
            await reconcileBotModelRoute.acceptTaskChoice(sessionId).catch(() => {});
            if (!internalOptions.preserveModelGroupBinding) {
              unbindModelGroupSession(sessionId);
              await agentSwitchPending.clearDeferredRoute?.(sessionId);
            }
          }
          generation = recordUserSessionRuntimeMutation(sessionId);
        } else if (internalOptions.applyingPendingGeneration !== undefined) {
          if (!response.deferred) {
            settlePendingSessionRuntimeMutation(
              sessionId,
              internalOptions.applyingPendingGeneration,
            );
          }
          generation = getSessionRuntimeControlSnapshot(sessionId).generation;
        } else if (!routeExplicit) {
          const meta = await maker.getSessionMeta(sessionId);
          generation = acceptSessionRuntimeAxisMutation({
            sessionId,
            source: internalOptions.source,
            profile: buildDeferredRuntimeSelectionProfile({
              agentKind: maker.getSession(sessionId)?.agentKind ?? meta?.agentKind ?? 'claude-code',
              model,
              providerId: getSessionProvider(sessionId),
              atomicSelection,
              currentEffort,
              currentFastMode: previousRuntime.fastMode,
            }),
            pendingPatch: pendingAxisPatch,
          });
        } else {
          const meta = await maker.getSessionMeta(sessionId);
          generation = acceptSessionRuntimeMutation({
            sessionId,
            source: internalOptions.source,
            previousProfile: internalOptions.previousProfile,
            deferred: response.deferred,
            ...(atomicSelection?.thinking !== undefined
              ? { thinking: atomicSelection.thinking }
              : {}),
            profile: buildDeferredRuntimeSelectionProfile({
              agentKind: maker.getSession(sessionId)?.agentKind ?? meta?.agentKind ?? 'claude-code',
              model,
              providerId:
                effectiveProviderId === undefined
                  ? getSessionProvider(sessionId)
                  : (normalizeSessionProviderId(effectiveProviderId) ?? null),
              atomicSelection,
              currentEffort,
              currentFastMode: getSessionFastMode(sessionId),
            }),
          });
        }
        if (!response.deferred) {
          const committedProviderId =
            effectiveProviderId === undefined
              ? currentProviderId
              : normalizeSessionProviderId(effectiveProviderId) ?? null;
          const commitActor: SessionRuntimeRouteChangeActor =
            internalOptions.routeChangeAttribution?.by ??
            (internalOptions.source === 'fallback'
              ? 'fallback'
              : internalOptions.source === 'agent'
                ? (internalOptions.persistRenamedSessionModel ? 'config-sync' : 'agent')
                : internalOptions.runtimeSource === 'agent'
                  ? 'agent'
                  : internalOptions.configStaged
                    ? 'config-sync'
                    : 'user');
          const commitReason =
            internalOptions.routeChangeAttribution?.reason ??
            (internalOptions.source === 'fallback'
              ? 'fallback'
              : internalOptions.persistRenamedSessionModel
                ? 'model-renamed'
                : internalOptions.refreshPiConfiguration
                  ? 'pi-config-refresh'
                  : internalOptions.configStaged
                    ? 'config-sync'
                    : 'explicit');
          recordSessionRuntimeRouteChange(sessionId, {
            by: commitActor,
            reason: commitReason,
            from: {
              agentKind: currentAgentKind,
              model: currentModelId,
              providerId: currentProviderId,
              agentDeviceId: runtimeStatus.agentDeviceId ?? null,
            },
            to: {
              agentKind: currentAgentKind,
              model,
              providerId: committedProviderId,
              agentDeviceId: runtimeStatus.agentDeviceId ?? null,
            },
          });
        }
        if (!internalOptions.applyingPiCredentialPending && (rebuildLiveOrcaWorker || modelWindowRebuilt || atomicSelection ||
          (runtimeAgentKind === 'pi' && (runtimeRouteChanged || piConfigurationRefresh))) && !response.deferred) {
          wakeSessionInputAfterCredentialSwitch(sessionId);
        }
        if (!response.deferred) {
          try {
            const currentAgentKind =
              maker.getSession(sessionId)?.agentKind ??
              dbToMakerAgentKind(getSessionDbAgentKind(sessionId));
            const verifiedWindow = lookupVerifiedContextWindow(
              (agentKind, modelId, pid) =>
                resolveWindowForRoute(dbToMakerAgentKind(agentKind), modelId, pid),
              model,
              targetRouteProviderId,
              currentAgentKind,
            );
            const piRuntimeWindow = maker.getSession(sessionId)?.getUsageSnapshot?.().contextWindow;
            const snapshotWindow =
              currentAgentKind === 'pi'
                ? typeof piRuntimeWindow === 'number' && piRuntimeWindow > 0
                  ? piRuntimeWindow
                  : null
                : verifiedWindow;
            if (snapshotWindow) {
              const [usage] = await getDbClient()
                .drizzle.select({ contextTokens: sessions.contextTokens })
                .from(sessions)
                .where(eq(sessions.id, sessionId))
                .limit(1);
              await recordSessionContextSnapshot(
                sessionId,
                usage?.contextTokens ?? 0,
                snapshotWindow,
              );
            }
          } catch (error) {
            log.debug('runtime model context snapshot refresh failed', {
              sessionId,
              model,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        const projectionMeta = await maker.getSessionMeta(sessionId);
        const userBaselineOverride =
          internalOptions.source === 'user'
            ? buildDeferredRuntimeSelectionProfile({
                agentKind:
                  maker.getSession(sessionId)?.agentKind ??
                  projectionMeta?.agentKind ??
                  'claude-code',
                model,
                providerId:
                  effectiveProviderId === undefined
                    ? getSessionProvider(sessionId)
                    : (normalizeSessionProviderId(effectiveProviderId) ?? null),
                atomicSelection,
                currentEffort,
                currentFastMode: getSessionFastMode(sessionId),
              })
            : undefined;
        if (result.status !== 'deferred') {
          agentInputCoordinatorHolder?.refreshQueuedRoute(sessionId, {
            model,
            providerId: getSessionProvider(sessionId),
            effort: getSessionEffort(sessionId) ?? undefined,
            fastMode: getSessionFastMode(sessionId),
          });
          wakeSessionInputAfterCredentialSwitch(sessionId);
        }
        await broadcastSessionRuntimeProjection(sessionId, userBaselineOverride).catch((error) => {
          log.debug('session runtime projection broadcast failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
        let commitSubscriptionHandoff: (() => boolean) | undefined;
        if (!response.deferred && internalOptions.applyingUserSelectionOnSend &&
          !internalOptions.runtimeSource && !internalOptions.configStaged && !internalOptions.preserveModelGroupBinding) {
          if (codexReselection && persistedRoute) {
            assertRuntimeOwnerCurrent();
            const receipt = modelChoiceCommit?.codexSourceReselection ? landedModelChoice(modelChoiceCommit) : undefined;
            commitSubscriptionHandoff = () => recordCodexSourceReselection(sessionId, codexReselection, receipt);
          } else if ((targetRouteProviderId !== currentProviderId || model !== currentModelId) &&
            readCodexSourceReselection(sessionId)) {
            assertRuntimeOwnerCurrent();
            clearCodexSourceReselection(sessionId);
          }
        }
        return Object.assign(response, {
          generation,
          ...(deferForAccountHandoff ? { deferForAccountHandoff: true as const } : {}),
          ...(commitSubscriptionHandoff ? { commitSubscriptionHandoff } : {}),
          ...(internalOptions.source === 'fallback' && persistedRoute ? { persistedRoute: true as const } : {}),
          effectiveModelId: model,
          effectiveProviderId: effectiveProviderId === undefined
            ? currentProviderId : normalizeSessionProviderId(effectiveProviderId) ?? null,
        });
      } catch (err) {
        if (atomicSelection) {
          wakeSessionInputAfterCredentialSwitch(sessionId);
        }
        if (err instanceof CredentialModeSwitchBusyError) {
          if (configuredCredentialSelection) throw err;
          throwIpcError('CREDENTIAL_SWITCH_BUSY', err.message);
        }
        throw err;
      }
    };
    return internalOptions.sessionLockHeld ? applyLocked() : withSendToSessionLock(sessionId, applyLocked);
  };
  return handleSetModel;
}
