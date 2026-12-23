import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AgentKind, Effort, EngineKind, Maker, Session } from '@cindy/maker-core';
import {
  effectiveSourceIdForModel,
  findCatalogModel,
  isModelSelectableForNewRoute,
  type ProviderView,
} from '@cindy/model-providers';
import { captureMessageDispatchRoute } from '@cindy/maker-shared/message-source';
import { resolvePermissionModeForOptions } from '@cindy/maker-shared/permission-mode';
import { dbToMakerEngineKind } from '../../../desktop/src/shared/agentKindConversion.js';
import {
  applyPendingAgentSwitchIfIdle,
  createPendingAgentSwitchRegistry,
  isUserPendingAgentSwitchIntent,
  performSessionAgentSwitch,
  prepareCleanSafetyRebuildForSession,
  projectPendingAgentSwitchIntent,
  projectPendingModelGroupTarget,
  settleSystemRouteSwitchIntent,
  type MakerSessionAgentSwitchHandlerDeps,
  type PendingAgentSwitchIntent,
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
  findParkedEngineSession,
  rebroadcastAgentSwitchBoundaryWith,
} from '../../../desktop/src/main/localDb/agentSwitchRows.ts';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readAgentHandoffHistoryPage } from '../../../desktop/src/main/localDb/agentHandoffHistory.ts';
import { listBotRecallSessionIds } from '../../../desktop/src/main/localDb/botHistoryScope.ts';
import { readContextRecoverySessionWithPorts } from '../../../desktop/src/main/maker-ipc/contextRecoveryAssembly.ts';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import {
  assertModelChoiceCurrent,
  createSessionModelChoiceStore,
  parseSessionModelChoice,
  type SessionModelChoice,
  type SessionModelChoiceCommit,
} from '../../../desktop/src/main/localDb/sessionModelChoice.ts';
import { invalidateSessionGetFlight } from '../../../desktop/src/main/localDb/ipc/sessionGetSingleFlight.ts';
import { sanitizePendingManualModelChoice } from '../../../desktop/src/main/maker-ipc/pendingRemoteModelChoice.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  createHandleSetModel,
  piModelSelectionUnderLockOptions,
  type InternalRuntimeSelectionOptions,
  type SessionRuntimeSelectionPorts,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeSelectionApply.ts';
import { createAgentDeviceRuntimeSelection } from '../../../desktop/src/main/maker-ipc/agentDeviceRuntimeSelection.js';
import { resolveDeviceHandoffWindow } from '../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { isScheduledDeviceAgentTask } from './send-preflight.js';
import { holdError, type ProfileHold } from './profile-hold.js';
import { storedSessionOptions } from './input-queue.mjs';
import type { createHostScheduleAgentLocation } from './scheduler-agent-location.js';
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
  createRetireScheduledBaseline,
  createSessionRuntimeCleanup,
  createSessionRuntimeProjection,
  createSessionRuntimeProjector,
  createUpdateScheduledPreference,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeProjection.ts';
import { setSessionRuntimeProjector, type SessionRuntimeProjector } from '../../../desktop/src/main/localDb/mapper.ts';
import { setSessionRuntimeCleanup } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.ts';
import { createResolvePendingRuntimeAxisPatch } from '../../../desktop/src/main/maker-ipc/pendingRuntimeAxisPatch.ts';
import { assertModelRouteUsableWith, assertStoredLocalModelAvailable } from '../../../desktop/src/main/maker-ipc/modelRouteAdmission.ts';
import { createBotModelRouteApplier, createBotModelRouteReconciler } from '../../../desktop/src/main/maker-ipc/botModelRouteReconciler.ts';
import { createBotRouteAppliedStore } from '../../../desktop/src/main/maker-ipc/botRouteAppliedStore.ts';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import {
  pinExclusiveSessionProviderWithProviders,
  resolveLenientSessionRouteWithProviders,
  verdictForModelRouteWithProviders,
} from '../../../desktop/src/main/maker-host/model-route-guard-catalog.ts';
import { createLocalRouteAdmission } from '../../../desktop/src/main/maker-ipc/localRouteAdmission.ts';
import { hostManagedLocalModelNotReady, type HostManagedModelPreflight } from './pi-native-providers.ts';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.ts';
import { getSessionRowSnapshot, readSessionSource } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.ts';
import {
  clearOwnerScopedSessionRuntimeSelection,
  getPendingSessionRuntimeMutation,
  getSessionRuntimeControlSnapshot,
  isPendingSessionRuntimeRouteExplicit,
  recordUserSessionRuntimeMutation,
  startSessionRuntimeFallbackTurn,
  type SessionRuntimeProfile,
} from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.ts';
import { createSharedTaskSettingGuard } from '../../../desktop/src/main/maker-ipc/sharedTaskSetting.ts';
import { withSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.ts';
import { withRehydrateCloseSuppressed } from '../../../desktop/src/main/maker-host/rehydrateCloseSuppression.ts';
import { clearSessionProvider, getSessionProvider, hasSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath, setAppSessionCommitBoundaryHook } from '../../../desktop/src/main/appSessionState.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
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
import { publishAgentEvent } from './turn-executor.mjs';
import { createHostTurnSettlement } from './turn-settlement.ts';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getSessionEffort, getSessionFastMode, setSessionEffort as restoreEffort, setSessionFastMode as restoreFastMode } from '../../../desktop/src/main/maker-host/session-effort-store.js';
import { readRuntimePluginSettings } from '../../../desktop/src/main/maker-host/runtime-plugin-settings.js';
import { RuntimePluginControlError } from '../../../desktop/src/main/cindy-brain/runtimeControl.js';
import {
  closeRejectedRuntimeAndRestoreControlStores,
  refreshActiveModelContextSettings,
} from '../../../desktop/src/main/maker-ipc/runtimeSetModel.js';
import { modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.js';
import { isNoopScheduledModelBaseline, parseScheduledModelBaseline } from '../../../desktop/src/shared/scheduledModelBaseline.js';
import { clearNoopScheduledModelBaseline } from '../../../desktop/src/main/maker-ipc/scheduledModelSelection.js';
import { workerModelGroupRouteAxes } from '../../../desktop/src/main/maker-ipc/sessionRuntimeHarnessSelection.js';
import { bindModelGroupSession } from '../../../desktop/src/main/model-groups/sessionBindings.js';
import { getModelGroupStartBridge } from '../../../desktop/src/main/model-groups/startBridge.js';
import { createKeepSessionTaskChoice, createSessionControlRuntimeWriter } from '../../../desktop/src/main/maker-ipc/sessionControlRuntimeWriter.js';
import { shouldApplyExclusiveProviderRerouteLive } from '../../../desktop/src/main/maker-host/model-route-guard-catalog.js';
import { admitLocalPluginEngineSwitchTarget } from '../../../desktop/src/main/maker-ipc/pluginEngineLocalAdmission.js';
import { listPluginEngineViews } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { getPluginEngineHandoffWindow, getPluginEngineResumeSupport } from '../../../desktop/src/main/maker-host/pluginEngineModelCache.js';
import { isPluginEngineEffort, PLUGIN_ENGINE_DEFAULT_MODEL, pluginEngineKeyFromProviderId } from '../../../desktop/src/shared/pluginEngines.js';
import type { GhostModelRoute } from '../../../desktop/src/shared/ghost.js';
import type { ModelGroupSessionBindingView } from '../../../desktop/src/shared/modelGroups.js';
import {
  getDeviceLinkInvokeContext,
  isDeviceLinkInvoke,
  readDeviceLinkModelSelectionOrigin,
  runOutsideDeviceLinkInvokeContext,
} from '../../../desktop/src/main/device-link/invoke-context.js';
import { makerToDbEngineKind } from '../../../desktop/src/shared/agentKindConversion.js';
import { modelGroupFailureCooldown } from '../../../desktop/src/main/maker-ipc/botCandidateRecovery.js';
import {
  runModelGroupBeforeSend,
  type RunModelGroupBeforeSendPorts,
  type RunModelGroupBeforeSendSessionRow,
} from '../../../desktop/src/main/model-groups/applyTurnRouting.js';
import { markModelGroupSessionTaskEffort, peekModelGroupSessionBinding } from '../../../desktop/src/main/model-groups/sessionBindings.js';
import { recordRouteSourceFailure } from '../../../desktop/src/main/model-groups/sourceCooldown.js';
import { explicitPorts } from './explicit-ports.ts';

interface HostPendingSwitchOptions {
  signal?: AbortSignal;
  scheduled?: boolean;
  clientId?: string;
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
  llamaCppPreflight?: HostManagedModelPreflight;
  agentLocation?: Pick<ReturnType<typeof createHostScheduleAgentLocation>, 'captureAccess' | 'readRuntimeCatalog'>;
  getMaker(): Maker;
  getMakerIfReady(): Maker | null;
  publish(event: Record<string, unknown>): void;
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
  };
  listProviderViews(): Promise<ProviderView[]>;
  getSshCodex?(): { listProviders(hostId: string): Promise<ProviderView[]> } | undefined;
  userDataDir: string;
  resolveConfiguredContextWindow: SessionRuntimeSelectionPorts['resolveConfiguredContextWindow'];
  readStoredSessionContextWindowBudget: SessionRuntimeSelectionPorts['readStoredSessionContextWindowBudget'];
  contextWindowBudgetChangesEffectiveWindow: SessionContextWindowBudgetReconcilePorts['contextWindowBudgetChangesEffectiveWindow'];
  codexProxyAuthInjectionState(): ReturnType<SessionRuntimeSelectionPorts['getCodexProxyAuthInjectionState']>;
  inputQueue: {
    contextRecoveryRollover(): SessionRuntimeSelectionPorts['contextOverflowRolloverHolder'];
    sessionDbAgentKind(sessionId: string): 'cc' | 'codex' | 'pi' | null;
    recordRuntimeControlError(sessionId: string, data: { message: string; reason: string }): void;
    isTurnRunning(sessionId: string): boolean;
    canSettleTurnControls(): boolean;
    isHeldForDesktop(): boolean;
    profileHoldReason?(): ProfileHold | null;
    profileRouteStartupSignal(): AbortSignal;
    retryTurnSettlement(sessionId: string): void;
    accountSelectionReplay: AgentInputCoordinator['accountSelectionReplay'];
    wakeSession: AgentInputCoordinator['wakeSession'];
    refreshQueuedRoute: AgentInputCoordinator['refreshQueuedRoute'];
    cancelUsageLimitWait(sessionId: string): void;
    cancelDeferredQuietArchive(sessionId: string): void;
    discardWorkingDirectoryRecovery(sessionId: string): void;
    startPorts(): HostRuntimeStartPorts;
  };
  readProviderGroupBinding: Parameters<typeof createSubscriptionFastPolicies>[0]['readProviderGroupBinding'];
  readProviderGroup: Parameters<typeof createSubscriptionFastPolicies>[0]['readProviderGroup'];
  modelGroups?: {
    projectBinding(
      sessionId: string,
      target: { agentKind?: string | null; providerId?: string | null; model?: string | null; agentDeviceId?: string | null; sdkSessionId?: string | null },
    ): ModelGroupSessionBindingView | null;
    readAutoSwitchMode?(sessionId: string): Promise<'enabled' | 'disabled' | null>;
    readFallbackCandidate: NonNullable<Parameters<typeof createSessionRuntimeFallback<Session>>[0]['readModelGroupFallbackCandidate']>;
    readBeforeSendSessionRow(sessionId: string): Promise<RunModelGroupBeforeSendSessionRow | null>;
    evaluateTurnRouting: RunModelGroupBeforeSendPorts['evaluateTurnRouting'];
    describeTurnSwitchCause: NonNullable<RunModelGroupBeforeSendPorts['describeCause']>;
    commitTurnRoutePick: RunModelGroupBeforeSendPorts['commitRoutePick'];
  };
  botModelChain?: {
    readEffectiveBotModelSelection(config: unknown): Promise<{ chain: BotModelRoute[]; followsCindyDefault: boolean }>;
    isShadowed?: (botId: string) => boolean;
  };
  log: Logger;
}

export const HOST_RUNTIME_SELECTION_QUEUE_MEMBERS = [
  'contextRecoveryRollover', 'sessionDbAgentKind', 'isTurnRunning', 'wakeSession', 'refreshQueuedRoute',
  'cancelUsageLimitWait', 'cancelDeferredQuietArchive', 'discardWorkingDirectoryRecovery', 'startPorts', 'recordRuntimeControlError', 'canSettleTurnControls', 'retryTurnSettlement', 'isHeldForDesktop', 'profileHoldReason',
  'profileRouteStartupSignal', 'accountSelectionReplay',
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
    options?: { suppressMissingBroadcast?: boolean },
  ): Promise<boolean>;
  synthesizeOrcaVendorOptionsFromDb(sessionId: string, opts: object): Promise<unknown>;
  readSessionExtraDirsFromDb(sessionId: string): Promise<string[]>;
  readSessionWritableDirsFromDb(sessionId: string): Promise<string[]>;
  ensureRemoteReadyForSessionStart(params: { createOpts?: unknown }): Promise<unknown>;
  bootstrapSession(opts: object, assertAccess?: () => void, nativeHistoryResume?: boolean, routeStartupSignal?: AbortSignal): Promise<{ session: Session }>;
  broadcastSessionCreated(sessionId: string): void;
}

type OwnerScope = ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope> | null;

interface HostPendingDefaultSwitchRecord {
  targetAgentKind: AgentKind;
  model: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  thinking?: boolean;
  baseline: {
    agentKind: string;
    model: string | null;
    providerId: string | null;
    updatedAt: number;
  };
}

const HOST_PENDING_DEFAULT_SWITCH_DIR = 'host-pending-default-switches.v1';
const HOST_PENDING_DEFAULT_SWITCH_MAX_ENTRIES = 512;

type HostPendingDefaultTransitionRecord =
  | {
      kind: 'to-sqlite';
      targetSqlRaw: string;
      prevRecord: HostPendingDefaultSwitchRecord;
    }
  | {
      kind: 'from-sqlite';
      clearedSqlRaw: string;
      targetRecord: HostPendingDefaultSwitchRecord;
    };

interface HostPendingDefaultSessionFile {
  version: 1;
  sessionId: string;
  committed?: HostPendingDefaultSwitchRecord;
  transition?: HostPendingDefaultTransitionRecord;
}

function sanitizeHostPendingDefaultSwitchRecord(raw: unknown): HostPendingDefaultSwitchRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const { targetAgentKind, model, effort, fastMode, thinking, baseline } = value;
  if (targetAgentKind !== 'claude-code' && targetAgentKind !== 'codex' && targetAgentKind !== 'pi') return null;
  if (typeof model !== 'string' || !model || model.length > 256) return null;
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) return null;
  const base = baseline as Record<string, unknown>;
  if (
    typeof base.agentKind !== 'string' || !base.agentKind
    || (base.model !== null && typeof base.model !== 'string')
    || (base.providerId !== null && typeof base.providerId !== 'string')
    || typeof base.updatedAt !== 'number' || !Number.isFinite(base.updatedAt)
  ) {
    return null;
  }
  return {
    targetAgentKind,
    model,
    ...(typeof effort === 'string' && effort.length > 0 && effort.length <= 64 ? { effort } : {}),
    ...(typeof fastMode === 'boolean' || fastMode === 'ultrafast' ? { fastMode } : {}),
    ...(typeof thinking === 'boolean' ? { thinking } : {}),
    baseline: {
      agentKind: base.agentKind,
      model: base.model as string | null,
      providerId: base.providerId as string | null,
      updatedAt: base.updatedAt,
    },
  };
}

interface HostDefaultOwnerIdentity {
  scope: string;
  generation: number;
  db: CurrentDbClientSnapshot | null;
  dir: string;
}

interface HostExplicitDefaultLineage {
  intentId: string;
  version: number;
  baseline: HostPendingDefaultSwitchRecord['baseline'];
  targetAgentKind: AgentKind;
  model: string;
}

const HOST_EXPLICIT_DEFAULT_LINEAGE = Symbol('hostExplicitDefaultLineage');
type TaggedPendingIntent = PendingAgentSwitchIntent & {
  [HOST_EXPLICIT_DEFAULT_LINEAGE]?: HostExplicitDefaultLineage;
};

function readExplicitDefaultLineage(intent: PendingAgentSwitchIntent | undefined): HostExplicitDefaultLineage | undefined {
  return intent ? (intent as TaggedPendingIntent)[HOST_EXPLICIT_DEFAULT_LINEAGE] : undefined;
}

function sameHostPendingDefaultSwitchRecord(
  left: HostPendingDefaultSwitchRecord | null | undefined,
  right: HostPendingDefaultSwitchRecord | null | undefined,
): boolean {
  if (!left || !right) return (left ?? null) === (right ?? null);
  return left.targetAgentKind === right.targetAgentKind
    && left.model === right.model
    && left.effort === right.effort
    && left.fastMode === right.fastMode
    && left.thinking === right.thinking
    && left.baseline.agentKind === right.baseline.agentKind
    && left.baseline.model === right.baseline.model
    && left.baseline.providerId === right.baseline.providerId
    && left.baseline.updatedAt === right.baseline.updatedAt;
}

function sameHostPendingDefaultTransition(
  left: HostPendingDefaultTransitionRecord | undefined,
  right: HostPendingDefaultTransitionRecord | undefined,
): boolean {
  if (!left || !right) return left === right;
  if (left.kind !== right.kind) return false;
  if (left.kind === 'to-sqlite' && right.kind === 'to-sqlite') {
    return left.targetSqlRaw === right.targetSqlRaw && sameHostPendingDefaultSwitchRecord(left.prevRecord, right.prevRecord);
  }
  if (left.kind === 'from-sqlite' && right.kind === 'from-sqlite') {
    return left.clearedSqlRaw === right.clearedSqlRaw && sameHostPendingDefaultSwitchRecord(left.targetRecord, right.targetRecord);
  }
  return false;
}

function sameHostPendingDefaultSessionFile(
  left: HostPendingDefaultSessionFile | null,
  right: HostPendingDefaultSessionFile | null,
): boolean {
  if (!left || !right) return left === right;
  return left.version === right.version
    && left.sessionId === right.sessionId
    && sameHostPendingDefaultSwitchRecord(left.committed, right.committed)
    && sameHostPendingDefaultTransition(left.transition, right.transition);
}

function sanitizeHostPendingDefaultSessionFile(
  raw: unknown,
  expectedSessionId: string,
): HostPendingDefaultSessionFile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const container = raw as Record<string, unknown>;
  if (container.version !== 1 || container.sessionId !== expectedSessionId) return null;
  let committed: HostPendingDefaultSwitchRecord | undefined;
  if (container.committed !== undefined) {
    const parsedCommitted = sanitizeHostPendingDefaultSwitchRecord(container.committed);
    if (!parsedCommitted) return null;
    committed = parsedCommitted;
  }
  let transition: HostPendingDefaultTransitionRecord | undefined;
  if (container.transition !== undefined) {
    if (!container.transition || typeof container.transition !== 'object' || Array.isArray(container.transition)) {
      return null;
    }
    const rawTx = container.transition as Record<string, unknown>;
    if (rawTx.kind === 'to-sqlite') {
      if (typeof rawTx.targetSqlRaw !== 'string' || !rawTx.targetSqlRaw || parseSessionModelChoice(rawTx.targetSqlRaw) === null) {
        return null;
      }
      const prevRecord = sanitizeHostPendingDefaultSwitchRecord(rawTx.prevRecord);
      if (!prevRecord || !committed || !sameHostPendingDefaultSwitchRecord(committed, prevRecord)) return null;
      transition = { kind: 'to-sqlite', targetSqlRaw: rawTx.targetSqlRaw, prevRecord };
    } else if (rawTx.kind === 'from-sqlite') {
      if (typeof rawTx.clearedSqlRaw !== 'string' || !rawTx.clearedSqlRaw || parseSessionModelChoice(rawTx.clearedSqlRaw) === null) {
        return null;
      }
      const targetRecord = sanitizeHostPendingDefaultSwitchRecord(rawTx.targetRecord);
      if (!targetRecord || committed !== undefined) return null;
      transition = { kind: 'from-sqlite', clearedSqlRaw: rawTx.clearedSqlRaw, targetRecord };
    } else {
      return null;
    }
  }
  if (!committed && !transition) return null;
  return {
    version: 1,
    sessionId: expectedSessionId,
    ...(committed ? { committed } : {}),
    ...(transition ? { transition } : {}),
  };
}

function hostPendingDefaultSessionFilePath(dir: string, sessionId: string): string {
  const digest = createHash('sha256').update(sessionId).digest('hex');
  return path.join(dir, `${digest}.json`);
}

function captureHostDefaultOwnerIdentity(): HostDefaultOwnerIdentity | null {
  if (isAppSessionBoundaryPending()) return null;
  const active = getActiveAppSession();
  if (!active.dataOwnerId) return null;
  const scope = activeOwnerScopeKey();
  if (!scope) return null;
  return {
    scope,
    generation: active.generation,
    db: getCurrentDbClientSnapshot(),
    dir: path.join(ownerScopedUserDataPath(), HOST_PENDING_DEFAULT_SWITCH_DIR),
  };
}

function sameHostDefaultOwnerIdentity(expected: HostDefaultOwnerIdentity | null): boolean {
  if (!expected) return false;
  const now = captureHostDefaultOwnerIdentity();
  return Boolean(
    now
    && now.scope === expected.scope
    && now.generation === expected.generation
    && now.db === expected.db
    && now.dir === expected.dir,
  );
}

type HostSidecarErrorKind = 'corrupt' | 'io-error' | 'in-doubt';

type HostSidecarReadResult =
  | { kind: 'ok'; file: HostPendingDefaultSessionFile }
  | { kind: 'absent' }
  | { kind: 'corrupt'; error: Error }
  | { kind: 'io-error'; error: Error };

function createHostSidecarError(kind: HostSidecarErrorKind, detail: string, cause: unknown): Error {
  const code = kind === 'io-error' ? 'INTERNAL' : 'PRECONDITION_FAILED';
  const prefix = kind === 'corrupt'
    ? 'Host pending default switch store is corrupt'
    : kind === 'in-doubt'
      ? 'Host pending default switch transition is unconfirmed after interruption'
      : 'Host pending default switch store I/O error';
  return Object.assign(
    createIpcError(code, `${prefix} (${detail})`, { cause }),
    { hostSidecarErrorKind: kind },
  );
}

function encodeSessionModelChoiceRaw(choice: SessionModelChoice, expected?: string | null): string {
  const intent = choice.kind === 'manual' ? sanitizePendingManualModelChoice(choice.intent) : undefined;
  if (choice.kind === 'manual' && !intent) {
    throwIpcError('INVALID_PARAMS', 'Invalid pending model choice');
  }
  const blocked = intent?.blockedLocalInputClientId && choice.kind === 'manual'
    && expected && choice.intent.persistedModelChoice === expected ? parseSessionModelChoice(expected) : null;
  const revision = blocked?.choice.kind === 'manual' ? blocked.revision : randomUUID();
  const payload = intent ? { kind: 'manual' as const, intent } : choice;
  return JSON.stringify({ schema: 1, revision, ...payload });
}

function isClearableStoredSessionModelChoice(raw: string | null): boolean {
  const saved = parseSessionModelChoice(raw);
  return Boolean(
    saved
    && (saved.choice.kind === 'manual' || (saved.choice.kind === 'applied' && saved.choice.codexSourceReselection)),
  );
}

function createHostPendingDefaultSwitchStore(assertWritable: () => void) {
  const readSessionFileDetailedSync = (dir: string, sessionId: string): HostSidecarReadResult => {
    const filePath = hostPendingDefaultSessionFilePath(dir, sessionId);
    let rawText: string;
    try {
      rawText = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno?.code === 'ENOENT') {
        return { kind: 'absent' };
      }
      return {
        kind: 'io-error',
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (error) {
      return {
        kind: 'corrupt',
        error: error instanceof Error ? error : new Error(String(error)),
      };
    }
    const sanitized = sanitizeHostPendingDefaultSessionFile(parsed, sessionId);
    if (!sanitized) {
      return { kind: 'corrupt', error: new Error('INVALID_SESSION_RECORD') };
    }
    return { kind: 'ok', file: sanitized };
  };

  const readSessionFileStrictSync = (
    expectedOwner: HostDefaultOwnerIdentity,
    sessionId: string,
  ): HostPendingDefaultSessionFile | null => {
    if (!sameHostDefaultOwnerIdentity(expectedOwner)) return null;
    const result = readSessionFileDetailedSync(expectedOwner.dir, sessionId);
    if (result.kind === 'io-error') {
      const code = (result.error as NodeJS.ErrnoException)?.code;
      throw createHostSidecarError('io-error', typeof code === 'string' && code ? code : 'READ_FAILED', result.error);
    }
    if (result.kind === 'corrupt') {
      throw createHostSidecarError('corrupt', result.error.message || 'INVALID_JSON', result.error);
    }
    return result.kind === 'ok' ? result.file : null;
  };

  const assertSessionSlotAvailableSync = (expectedOwner: HostDefaultOwnerIdentity): void => {
    let entries: string[];
    try {
      entries = fs.readdirSync(expectedOwner.dir);
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno?.code === 'ENOENT') return;
      throw createHostSidecarError('io-error', typeof errno?.code === 'string' && errno.code ? errno.code : 'READDIR_FAILED', error);
    }
    let count = 0;
    for (const name of entries) {
      if (name.endsWith('.json')) count += 1;
    }
    if (count >= HOST_PENDING_DEFAULT_SWITCH_MAX_ENTRIES) {
      throwIpcError('PRECONDITION_FAILED', `Host pending default switch limit reached (${HOST_PENDING_DEFAULT_SWITCH_MAX_ENTRIES})`);
    }
  };

  const writeSessionFileAtomicSync = (
    expectedOwner: HostDefaultOwnerIdentity,
    sessionId: string,
    payload: HostPendingDefaultSessionFile,
    assertExtra?: () => void,
  ): void => {
    const assertCurrent = () => {
      assertWritable();
      assertExtra?.();
      if (!sameHostDefaultOwnerIdentity(expectedOwner)) {
        throwIpcError('PRECONDITION_FAILED', 'Account changed while saving default provider switch');
      }
    };
    assertCurrent();
    fs.mkdirSync(expectedOwner.dir, { recursive: true });
    const filePath = hostPendingDefaultSessionFilePath(expectedOwner.dir, sessionId);
    const temp = `${filePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
      const fd = fs.openSync(temp, 'r+');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      assertCurrent();
      fs.renameSync(temp, filePath);
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {}
      throw error;
    }
  };

  const unlinkSessionFileSync = (
    expectedOwner: HostDefaultOwnerIdentity,
    sessionId: string,
    assertExtra?: () => void,
  ): boolean => {
    assertWritable();
    assertExtra?.();
    if (!sameHostDefaultOwnerIdentity(expectedOwner)) {
      throwIpcError('PRECONDITION_FAILED', 'Account changed while saving default provider switch');
    }
    const filePath = hostPendingDefaultSessionFilePath(expectedOwner.dir, sessionId);
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch (error) {
      const errno = error as NodeJS.ErrnoException;
      if (errno?.code === 'ENOENT') return false;
      throw error;
    }
  };

  return {
    readStrictSessionFileSync: readSessionFileStrictSync,
    assertSessionSlotAvailableSync,
    writeCommittedSync(
      expectedOwner: HostDefaultOwnerIdentity,
      sessionId: string,
      record: HostPendingDefaultSwitchRecord,
      existingFile: HostPendingDefaultSessionFile | null,
      assertExtra?: () => void,
    ): void {
      if (existingFile === null) assertSessionSlotAvailableSync(expectedOwner);
      writeSessionFileAtomicSync(expectedOwner, sessionId, { version: 1, sessionId, committed: record }, assertExtra);
    },
    writeSessionFileSync(
      expectedOwner: HostDefaultOwnerIdentity,
      sessionId: string,
      payload: HostPendingDefaultSessionFile,
      checkSlot: boolean,
      assertExtra?: () => void,
    ): void {
      if (checkSlot) assertSessionSlotAvailableSync(expectedOwner);
      writeSessionFileAtomicSync(expectedOwner, sessionId, payload, assertExtra);
    },
    unlinkSessionFileSync,
    commitClearIfFileMatchesSync(
      expectedOwner: HostDefaultOwnerIdentity,
      sessionId: string,
      expectedFile: HostPendingDefaultSessionFile,
      assertExtra?: () => void,
    ): boolean {
      if (!sameHostDefaultOwnerIdentity(expectedOwner)) return false;
      const current = readSessionFileStrictSync(expectedOwner, sessionId);
      if (!current || !sameHostPendingDefaultSessionFile(current, expectedFile)) return false;
      return unlinkSessionFileSync(expectedOwner, sessionId, assertExtra);
    },
    commitClearIfCommittedMatchesSync(
      expectedOwner: HostDefaultOwnerIdentity,
      sessionId: string,
      expectedRecord: HostPendingDefaultSwitchRecord,
      assertExtra?: () => void,
    ): boolean {
      if (!sameHostDefaultOwnerIdentity(expectedOwner)) return false;
      const current = readSessionFileStrictSync(expectedOwner, sessionId);
      if (!current || current.transition || !sameHostPendingDefaultSwitchRecord(current.committed, expectedRecord)) {
        return false;
      }
      return unlinkSessionFileSync(expectedOwner, sessionId, assertExtra);
    },
  };
}

function assertHostDynamicDefaultModelAvailable(
  providers: readonly ProviderView[],
  agent: AgentKind,
  model: string,
): void {
  const resolvedProviderId = effectiveSourceIdForModel([...providers], null, model, agent);
  const provider = resolvedProviderId ? providers.find(candidate => candidate.id === resolvedProviderId) : undefined;
  const copy = findCatalogModel(provider, model, agent, { exact: true });
  if (!provider?.connected || provider.suspended || !copy || copy.disabled ||
      !isModelSelectableForNewRoute(copy, { userProvider: provider.source === 'user' })) {
    throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The selected model is unavailable; select a model again before sending');
  }
}

interface HostSwitchStagingContext {
  sessionId: string;
  explicitDefault: boolean;
  allowUserReselectOverInDoubt: boolean;
  beforeRow: {
    agentKind: string;
    model: string | null;
    providerId: string | null;
    updatedAt: number;
  } | null;
  params: Parameters<typeof performSessionAgentSwitch>[1];
  assertSelectionCurrent: () => void;
  owner: HostDefaultOwnerIdentity | null;
}

export function createHostRuntimeSelection(deps: HostRuntimeSelectionDeps) {
  const maker = () => deps.getMaker();
  const rawModelChoiceStore = createSessionModelChoiceStore(getDbClient);
  const assertNotHeldForChoiceWrite = () => {
    const held = deps.inputQueue.profileHoldReason?.();
    if (held) throw holdError(held);
    if (deps.inputQueue.isHeldForDesktop()) {
      throwIpcError('PRECONDITION_FAILED', 'Host profile is held by Desktop');
    }
  };
  type HostSqliteChoiceOp =
    | { kind: 'none' }
    | { kind: 'verify-null' }
    | { kind: 'write'; choice: SessionModelChoice; expected: string | null | undefined }
    | { kind: 'clear'; expected: string }
    | { kind: 'clear-if-present' };

  type HostSidecarOp =
    | { kind: 'none' }
    | { kind: 'write'; record: HostPendingDefaultSwitchRecord }
    | { kind: 'clear' };

  interface HostDualCommitContext {
    sessionId: string;
    owner: HostDefaultOwnerIdentity;
    sidecarOp: HostSidecarOp;
    assertAllowed: () => void;
    allowResolveInDoubt?: boolean;
    committed: boolean;
    partialSqliteCleared?: boolean;
    inMemoryOnly?: boolean;
  }

  interface HostClearedScheduledBaselineEntry {
    owner: HostDefaultOwnerIdentity;
    ownerScope: OwnerScope;
    previousBaselineRaw: string;
    expectedPendingChoice: string;
  }

  interface HostModelChoiceLandingContext extends HostClearedScheduledBaselineEntry {
    sessionId: string;
    published: boolean;
    assertAllowed?: () => void;
  }

  interface HostSqliteSessionRowSnapshot {
    status: string;
    agentKind: string;
    model: string | null;
    providerId: string | null;
    updatedAt: number;
    pendingModelChoice: string | null;
  }

  const hostPendingDefaultStore = createHostPendingDefaultSwitchStore(assertNotHeldForChoiceWrite);
  const activeHostSwitchContext = new AsyncLocalStorage<HostSwitchStagingContext | null>();
  const activeDualCommit = new AsyncLocalStorage<HostDualCommitContext | null>();
  const activeModelChoiceLanding = new AsyncLocalStorage<HostModelChoiceLandingContext | null>();
  const activeRowRoutePublishGuard = new AsyncLocalStorage<(() => boolean) | null>();
  const activeUserSetModelReselect = new AsyncLocalStorage<string | null>();

  const readSqliteSessionRowSync = (
    sqlite: { prepare(sql: string): { get(id: string): unknown } },
    sessionId: string,
  ): HostSqliteSessionRowSnapshot | null => {
    const row = sqlite.prepare(
      'SELECT status, agent_kind, model, provider_id, updated_at, pending_model_choice FROM sessions WHERE id = ?',
    ).get(sessionId) as {
      status: string;
      agent_kind: string;
      model: string | null;
      provider_id: string | null;
      updated_at: number;
      pending_model_choice: string | null;
    } | undefined;
    if (!row) return null;
    return {
      status: row.status,
      agentKind: row.agent_kind,
      model: row.model ?? null,
      providerId: row.provider_id ?? null,
      updatedAt: row.updated_at,
      pendingModelChoice: row.pending_model_choice ?? null,
    };
  };

  const baselineMatchesRow = (
    baseline: HostPendingDefaultSwitchRecord['baseline'],
    row: HostSqliteSessionRowSnapshot,
  ): boolean => (
    row.agentKind === baseline.agentKind
    && row.model === baseline.model
    && row.providerId === baseline.providerId
    && row.updatedAt === baseline.updatedAt
  );

  const resolveSessionSidecarWithSqliteSync = (
    expectedOwner: HostDefaultOwnerIdentity,
    sessionId: string,
    file: HostPendingDefaultSessionFile | null,
    sqliteRow: HostSqliteSessionRowSnapshot | null,
    opts: { allowCleanup: boolean; allowInDoubt?: boolean },
  ): { kind: 'absent' } | { kind: 'committed'; record: HostPendingDefaultSwitchRecord } | { kind: 'in-doubt'; detail: string } => {
    if (!file) return { kind: 'absent' };
    const failOrReturnInDoubt = (detail: string): { kind: 'in-doubt'; detail: string } => {
      if (opts.allowInDoubt) return { kind: 'in-doubt', detail };
      throw createHostSidecarError('in-doubt', detail, undefined);
    };
    const cleanup = () => {
      if (
        !opts.allowCleanup
        || !sameHostDefaultOwnerIdentity(expectedOwner)
        || deps.inputQueue.isHeldForDesktop()
        || Boolean(deps.inputQueue.profileHoldReason?.())
      ) {
        return;
      }
      try {
        hostPendingDefaultStore.commitClearIfFileMatchesSync(expectedOwner, sessionId, file);
      } catch (error) {
        deps.log.warn('host pending default switch stale cleanup failed', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    if (file.transition) {
      if (!sqliteRow || sqliteRow.status === 'deleted') {
        cleanup();
        return { kind: 'absent' };
      }
      if (file.transition.kind === 'from-sqlite') {
        if (sqliteRow.pendingModelChoice === file.transition.clearedSqlRaw) {
          cleanup();
          return { kind: 'absent' };
        }
        if (sqliteRow.pendingModelChoice !== null) {
          if (parseSessionModelChoice(sqliteRow.pendingModelChoice) !== null) {
            cleanup();
            return { kind: 'absent' };
          }
          return failOrReturnInDoubt('from-sqlite-unparseable-choice');
        }
        if (!baselineMatchesRow(file.transition.targetRecord.baseline, sqliteRow)) {
          cleanup();
          return { kind: 'absent' };
        }
        return failOrReturnInDoubt('from-sqlite-unconfirmed');
      }
      if (sqliteRow.pendingModelChoice === file.transition.targetSqlRaw) {
        cleanup();
        return { kind: 'absent' };
      }
      if (sqliteRow.pendingModelChoice !== null) {
        if (parseSessionModelChoice(sqliteRow.pendingModelChoice) !== null) {
          cleanup();
          return { kind: 'absent' };
        }
        return failOrReturnInDoubt('to-sqlite-unparseable-choice');
      }
      if (!baselineMatchesRow(file.transition.prevRecord.baseline, sqliteRow)) {
        cleanup();
        return { kind: 'absent' };
      }
      return failOrReturnInDoubt('to-sqlite-unconfirmed');
    }
    const committed = file.committed!;
    if (!sqliteRow || sqliteRow.status === 'deleted') {
      cleanup();
      return { kind: 'absent' };
    }
    if (sqliteRow.pendingModelChoice !== null) {
      if (parseSessionModelChoice(sqliteRow.pendingModelChoice) === null) {
        return failOrReturnInDoubt('committed-with-unparseable-choice');
      }
      cleanup();
      return { kind: 'absent' };
    }
    if (!baselineMatchesRow(committed.baseline, sqliteRow)) {
      cleanup();
      return { kind: 'absent' };
    }
    return { kind: 'committed', record: committed };
  };

  const commitHostPendingSwitchStorageSync = (input: {
    expectedOwner: HostDefaultOwnerIdentity;
    sessionId: string;
    sqliteOp: HostSqliteChoiceOp;
    sidecarOp: HostSidecarOp;
    assertAllowed: () => void;
    allowResolveInDoubt?: boolean;
    onPartialSqliteCleared?: () => void;
  }): { writtenRaw?: string; sqliteCleared: boolean; sidecarChanged: boolean } => {
    const { expectedOwner, sessionId, sqliteOp, sidecarOp, assertAllowed, allowResolveInDoubt, onPartialSqliteCleared } = input;
    assertAllowed();
    if (!sameHostDefaultOwnerIdentity(expectedOwner)) {
      throwIpcError('PRECONDITION_FAILED', 'Account changed while saving default provider switch');
    }
    const encodedRaw = sqliteOp.kind === 'write'
      ? encodeSessionModelChoiceRaw(sqliteOp.choice, sqliteOp.expected)
      : undefined;

    const existingFile = hostPendingDefaultStore.readStrictSessionFileSync(expectedOwner, sessionId);

    if (sqliteOp.kind === 'none') {
      if (existingFile?.transition && !allowResolveInDoubt) {
        throw createHostSidecarError('in-doubt', `${existingFile.transition.kind}-unconfirmed`, undefined);
      }
      if (sidecarOp.kind === 'none') {
        return { sqliteCleared: false, sidecarChanged: false };
      }
      if (sidecarOp.kind === 'write') {
        hostPendingDefaultStore.writeCommittedSync(expectedOwner, sessionId, sidecarOp.record, existingFile, assertAllowed);
        return { sqliteCleared: false, sidecarChanged: true };
      }
      if (!existingFile) {
        return { sqliteCleared: false, sidecarChanged: false };
      }
      const unlinked = hostPendingDefaultStore.unlinkSessionFileSync(expectedOwner, sessionId, assertAllowed);
      return { sqliteCleared: false, sidecarChanged: unlinked };
    }

    const withMemberDatabase = expectedOwner.db?.client.withMemberDatabase;
    if (!withMemberDatabase) {
      throwIpcError('PRECONDITION_FAILED', 'Atomic model choice writer unavailable');
    }

    const mutatesSqlite = sqliteOp.kind === 'write' || sqliteOp.kind === 'clear' || sqliteOp.kind === 'clear-if-present';
    if (mutatesSqlite) invalidateSessionGetFlight(sessionId);
    try {
      return withMemberDatabase(sqlite => {
        const currentFile = hostPendingDefaultStore.readStrictSessionFileSync(expectedOwner, sessionId);
        const touchesSidecar = sidecarOp.kind === 'write' || (sidecarOp.kind === 'clear' && currentFile !== null) || currentFile !== null;
        if (sqlite.inTransaction && touchesSidecar) {
          throwIpcError('PRECONDITION_FAILED', 'Host pending default switch cannot commit inside an active outer SQLite transaction');
        }

        const preRow = readSqliteSessionRowSync(sqlite, sessionId);
        const resolvedExisting = resolveSessionSidecarWithSqliteSync(expectedOwner, sessionId, currentFile, preRow, {
          allowCleanup: false,
          allowInDoubt: allowResolveInDoubt === true,
        });
        const committedBefore = resolvedExisting.kind === 'committed' ? resolvedExisting.record : null;

        if (sidecarOp.kind === 'write' && currentFile === null) {
          hostPendingDefaultStore.assertSessionSlotAvailableSync(expectedOwner);
        }

        const preparedState: {
          action:
            | null
            | { kind: 'to-sqlite'; prevRecord: HostPendingDefaultSwitchRecord; targetSqlRaw: string }
            | { kind: 'from-sqlite'; clearedSqlRaw: string; targetRecord: HostPendingDefaultSwitchRecord };
        } = { action: null };

        const txBody = (): { writtenRaw?: string; sqliteCleared: boolean; sidecarChanged: boolean } => {
          assertAllowed();
          if (!sameHostDefaultOwnerIdentity(expectedOwner)) {
            throwIpcError('PRECONDITION_FAILED', 'Account changed while saving default provider switch');
          }
          const liveRow = readSqliteSessionRowSync(sqlite, sessionId);
          const liveResolved = resolveSessionSidecarWithSqliteSync(expectedOwner, sessionId, currentFile, liveRow, {
            allowCleanup: false,
            allowInDoubt: allowResolveInDoubt === true,
          });
          const liveCommitted = liveResolved.kind === 'committed' ? liveResolved.record : null;
          let writtenRaw: string | undefined;
          let sqliteCleared = false;
          let sidecarChanged = false;

          if (sqliteOp.kind === 'write') {
            let changes = 0;
            if (sqliteOp.expected === null) {
              changes = sqlite.prepare(
                "UPDATE sessions SET pending_model_choice = ? WHERE id = ? AND status IN ('active', 'archived') AND pending_model_choice IS NULL",
              ).run(encodedRaw!, sessionId).changes;
            } else if (sqliteOp.expected === undefined) {
              changes = sqlite.prepare(
                "UPDATE sessions SET pending_model_choice = ? WHERE id = ? AND status IN ('active', 'archived')",
              ).run(encodedRaw!, sessionId).changes;
            } else {
              changes = sqlite.prepare(
                "UPDATE sessions SET pending_model_choice = ? WHERE id = ? AND status IN ('active', 'archived') AND pending_model_choice = ?",
              ).run(encodedRaw!, sessionId, sqliteOp.expected).changes;
            }
            if (changes !== 1) {
              const statusRow = sqlite.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId) as { status: string } | undefined;
              if (!statusRow || statusRow.status === 'deleted') {
                throwIpcError('NOT_FOUND', 'Task not found');
              }
              assertModelChoiceCurrent(false);
            }
            writtenRaw = encodedRaw;
            if (sidecarOp.kind === 'clear' && liveCommitted) {
              assertAllowed();
              hostPendingDefaultStore.writeSessionFileSync(
                expectedOwner,
                sessionId,
                {
                  version: 1,
                  sessionId,
                  committed: liveCommitted,
                  transition: {
                    kind: 'to-sqlite',
                    targetSqlRaw: encodedRaw!,
                    prevRecord: liveCommitted,
                  },
                },
                false,
                assertAllowed,
              );
              preparedState.action = { kind: 'to-sqlite', prevRecord: liveCommitted, targetSqlRaw: encodedRaw! };
              sidecarChanged = true;
            }
          } else if (sqliteOp.kind === 'clear') {
            const changes = sqlite.prepare(
              "UPDATE sessions SET pending_model_choice = NULL WHERE id = ? AND status IN ('active', 'archived') AND pending_model_choice = ?",
            ).run(sessionId, sqliteOp.expected).changes;
            if (changes === 1) {
              sqliteCleared = true;
              if (sidecarOp.kind === 'write') {
                assertAllowed();
                hostPendingDefaultStore.writeSessionFileSync(
                  expectedOwner,
                  sessionId,
                  {
                    version: 1,
                    sessionId,
                    transition: {
                      kind: 'from-sqlite',
                      clearedSqlRaw: sqliteOp.expected,
                      targetRecord: sidecarOp.record,
                    },
                  },
                  currentFile === null,
                  assertAllowed,
                );
                preparedState.action = { kind: 'from-sqlite', clearedSqlRaw: sqliteOp.expected, targetRecord: sidecarOp.record };
                sidecarChanged = true;
              }
            } else if (sidecarOp.kind === 'write') {
              const row = sqlite.prepare('SELECT status, pending_model_choice FROM sessions WHERE id = ?').get(sessionId) as {
                status: string;
                pending_model_choice: string | null;
              } | undefined;
              if (!row || row.status === 'deleted') {
                throwIpcError('NOT_FOUND', 'Task not found');
              }
              if (row.pending_model_choice !== null) {
                assertModelChoiceCurrent(false);
              }
              sqliteCleared = true;
              assertAllowed();
              hostPendingDefaultStore.writeCommittedSync(expectedOwner, sessionId, sidecarOp.record, currentFile, assertAllowed);
              sidecarChanged = true;
            }
          } else if (sqliteOp.kind === 'clear-if-present') {
            if (
              liveRow
              && (liveRow.status === 'active' || liveRow.status === 'archived')
              && isClearableStoredSessionModelChoice(liveRow.pendingModelChoice)
            ) {
              const changes = sqlite.prepare(
                "UPDATE sessions SET pending_model_choice = NULL WHERE id = ? AND status IN ('active', 'archived') AND pending_model_choice = ?",
              ).run(sessionId, liveRow.pendingModelChoice).changes;
              if (changes !== 1) {
                throwIpcError('PRECONDITION_FAILED', 'Model selection changed while canceling');
              }
              sqliteCleared = true;
            } else if (sidecarOp.kind === 'clear' && currentFile !== null) {
              sidecarChanged = hostPendingDefaultStore.unlinkSessionFileSync(expectedOwner, sessionId, assertAllowed);
            }
          } else if (sqliteOp.kind === 'verify-null') {
            if (!liveRow || liveRow.status === 'deleted') {
              throwIpcError('NOT_FOUND', 'Task not found');
            }
            if (liveRow.pendingModelChoice !== null && parseSessionModelChoice(liveRow.pendingModelChoice) !== null) {
              assertModelChoiceCurrent(false);
            }
            if (sidecarOp.kind === 'write') {
              assertAllowed();
              hostPendingDefaultStore.writeCommittedSync(expectedOwner, sessionId, sidecarOp.record, currentFile, assertAllowed);
              sidecarChanged = true;
            } else if (sidecarOp.kind === 'clear' && currentFile !== null) {
              sidecarChanged = hostPendingDefaultStore.unlinkSessionFileSync(expectedOwner, sessionId, assertAllowed);
            }
          }

          return { writtenRaw, sqliteCleared, sidecarChanged };
        };

        let txResult: { writtenRaw?: string; sqliteCleared: boolean; sidecarChanged: boolean };
        try {
          txResult = sqlite.inTransaction ? sqlite.transaction(txBody)() : sqlite.transaction(txBody).immediate();
        } catch (error) {
          const rollbackAction = preparedState.action;
          if (
            rollbackAction
            && !deps.inputQueue.isHeldForDesktop()
            && !deps.inputQueue.profileHoldReason?.()
            && sameHostDefaultOwnerIdentity(expectedOwner)
          ) {
            try {
              if (rollbackAction.kind === 'to-sqlite') {
                hostPendingDefaultStore.writeSessionFileSync(
                  expectedOwner,
                  sessionId,
                  { version: 1, sessionId, committed: rollbackAction.prevRecord },
                  false,
                );
              } else {
                hostPendingDefaultStore.unlinkSessionFileSync(expectedOwner, sessionId);
              }
            } catch (compError) {
              deps.log.warn('host pending default switch compensation failed after sqlite rollback', {
                sessionId,
                error: compError instanceof Error ? compError.message : String(compError),
              });
            }
          }
          throw error;
        }

        const committedAction = preparedState.action;
        if (committedAction?.kind === 'to-sqlite') {
          if (!deps.inputQueue.isHeldForDesktop() && !deps.inputQueue.profileHoldReason?.() && sameHostDefaultOwnerIdentity(expectedOwner)) {
            try {
              hostPendingDefaultStore.unlinkSessionFileSync(expectedOwner, sessionId);
            } catch (finalizeError) {
              deps.log.warn('host pending default switch post-commit finalize unlink failed', {
                sessionId,
                error: finalizeError instanceof Error ? finalizeError.message : String(finalizeError),
              });
            }
          }
        } else if (committedAction?.kind === 'from-sqlite') {
          try {
            hostPendingDefaultStore.writeSessionFileSync(
              expectedOwner,
              sessionId,
              { version: 1, sessionId, committed: committedAction.targetRecord },
              false,
              assertAllowed,
            );
          } catch (finalizeError) {
            onPartialSqliteCleared?.();
            throw finalizeError;
          }
        } else if (
          (sqliteOp.kind === 'clear' || sqliteOp.kind === 'clear-if-present')
          && txResult.sqliteCleared
          && sidecarOp.kind === 'clear'
          && currentFile !== null
          && !committedBefore
        ) {
          if (!deps.inputQueue.isHeldForDesktop() && !deps.inputQueue.profileHoldReason?.() && sameHostDefaultOwnerIdentity(expectedOwner)) {
            try {
              hostPendingDefaultStore.unlinkSessionFileSync(expectedOwner, sessionId);
              txResult.sidecarChanged = true;
            } catch {}
          }
        } else if (
          sqliteOp.kind === 'write'
          && sidecarOp.kind === 'clear'
          && currentFile !== null
          && !committedAction
        ) {
          if (!deps.inputQueue.isHeldForDesktop() && !deps.inputQueue.profileHoldReason?.() && sameHostDefaultOwnerIdentity(expectedOwner)) {
            try {
              hostPendingDefaultStore.unlinkSessionFileSync(expectedOwner, sessionId);
              txResult.sidecarChanged = true;
            } catch {}
          }
        }

        return txResult;
      });
    } finally {
      if (mutatesSqlite) invalidateSessionGetFlight(sessionId);
    }
  };

  interface HostDefaultRegistryState {
    scope: string | null;
    generation: number;
    db: CurrentDbClientSnapshot | null;
    lineages: Map<string, HostExplicitDefaultLineage>;
    sessionVersions: Map<string, number>;
    publicRevisions: Map<string, number>;
    stagingLocks: Map<string, Promise<unknown>>;
    stagingVisibleOverride: Map<string, PendingAgentSwitchIntent | undefined>;
    stagingRevisionOverride: Map<string, number>;
    clearedScheduledBaselinePublish: Map<string, HostClearedScheduledBaselineEntry>;
  }
  const createDefaultRegistryState = (
    scope: string | null,
    generation: number,
    db: CurrentDbClientSnapshot | null,
  ): HostDefaultRegistryState => ({
    scope,
    generation,
    db,
    lineages: new Map(),
    sessionVersions: new Map(),
    publicRevisions: new Map(),
    stagingLocks: new Map(),
    stagingVisibleOverride: new Map(),
    stagingRevisionOverride: new Map(),
    clearedScheduledBaselinePublish: new Map(),
  });
  let activeDefaultState = createDefaultRegistryState(null, -1, null);
  const ownerState = (): HostDefaultRegistryState => {
    const scope = !isAppSessionBoundaryPending() && getActiveAppSession().dataOwnerId ? activeOwnerScopeKey() : null;
    const generation = getActiveAppSession().generation;
    const db = getCurrentDbClientSnapshot();
    if (
      activeDefaultState.scope !== scope
      || activeDefaultState.generation !== generation
      || activeDefaultState.db !== db
    ) {
      activeDefaultState = createDefaultRegistryState(scope, generation, db);
    }
    return activeDefaultState;
  };
  const bumpPublicRevision = (st: HostDefaultRegistryState, sessionId: string): number => {
    const next = (st.publicRevisions.get(sessionId) ?? 0) + 1;
    st.publicRevisions.set(sessionId, next);
    return next;
  };
  const runSerializedHostSwitch = <T>(sessionId: string, work: () => Promise<T>): Promise<T> => {
    const st = ownerState();
    const prev = st.stagingLocks.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(work);
    const settled = next.then(() => undefined, () => undefined);
    st.stagingLocks.set(sessionId, settled);
    void settled.then(() => {
      if (st.stagingLocks.get(sessionId) === settled) st.stagingLocks.delete(sessionId);
    });
    return next;
  };
  const isHostExplicitDefaultIntent = (
    sessionId: string,
    intent: PendingAgentSwitchIntent | undefined,
  ): boolean => {
    if (!intent || intent.providerId !== null || intent.targetAgentKind === 'acp' || intent.sameAgentSelection === true) {
      return false;
    }
    const carried = readExplicitDefaultLineage(intent);
    const live = ownerState().lineages.get(sessionId);
    return Boolean(
      carried
      && live
      && carried.intentId === live.intentId
      && intent.targetAgentKind === live.targetAgentKind
      && intent.model === live.model,
    );
  };
  const clearSidecarOnSessionCleanup = (sessionId: string): void => {
    const st = ownerState();
    st.lineages.delete(sessionId);
    st.clearedScheduledBaselinePublish.delete(sessionId);
    st.sessionVersions.set(sessionId, (st.sessionVersions.get(sessionId) ?? 0) + 1);
    const owner = captureHostDefaultOwnerIdentity();
    if (!owner || deps.inputQueue.isHeldForDesktop() || deps.inputQueue.profileHoldReason?.()) return;
    try {
      const existing = hostPendingDefaultStore.readStrictSessionFileSync(owner, sessionId);
      if (existing && !existing.transition) {
        hostPendingDefaultStore.unlinkSessionFileSync(owner, sessionId);
      }
    } catch (error) {
      deps.log.warn('host pending default switch cleanup failed during session forget', {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const basePendingSwitches = createPendingAgentSwitchRegistry({
    read: async (sessionId) => {
      const dual = activeDualCommit.getStore();
      if (dual?.inMemoryOnly && dual.sessionId === sessionId) return null;
      const result = getCurrentDbClientSnapshot() ? await rawModelChoiceStore.read(sessionId) : null;
      if (dual && dual.sessionId === sessionId) dual.assertAllowed();
      return result;
    },
    write: async (sessionId, choice, expected) => {
      const dual = activeDualCommit.getStore();
      if (dual && dual.sessionId === sessionId) {
        if (dual.owner.db?.client.withMemberDatabase) {
          const committed = commitHostPendingSwitchStorageSync({
            expectedOwner: dual.owner,
            sessionId,
            sqliteOp: { kind: 'write', choice, expected },
            sidecarOp: dual.sidecarOp,
            assertAllowed: dual.assertAllowed,
            allowResolveInDoubt: dual.allowResolveInDoubt,
            onPartialSqliteCleared: () => { dual.partialSqliteCleared = true; },
          });
          dual.committed = true;
          return committed.writtenRaw!;
        }
        if (dual.sidecarOp.kind !== 'none') {
          throwIpcError('PRECONDITION_FAILED', 'Atomic model choice writer unavailable');
        }
        dual.assertAllowed();
        const raw = await rawModelChoiceStore.write(sessionId, choice, expected);
        dual.committed = true;
        return raw;
      }
      assertNotHeldForChoiceWrite();
      return getCurrentDbClientSnapshot() ? rawModelChoiceStore.write(sessionId, choice, expected) : '';
    },
    clear: async (sessionId, expected) => {
      const dual = activeDualCommit.getStore();
      if (dual && dual.sessionId === sessionId) {
        if (dual.owner.db?.client.withMemberDatabase) {
          const committed = commitHostPendingSwitchStorageSync({
            expectedOwner: dual.owner,
            sessionId,
            sqliteOp: { kind: 'clear', expected },
            sidecarOp: dual.sidecarOp,
            assertAllowed: dual.assertAllowed,
            allowResolveInDoubt: dual.allowResolveInDoubt,
            onPartialSqliteCleared: () => { dual.partialSqliteCleared = true; },
          });
          if (committed.sqliteCleared) {
            dual.committed = true;
          }
          return committed.sqliteCleared;
        }
        if (dual.sidecarOp.kind !== 'none') {
          throwIpcError('PRECONDITION_FAILED', 'Atomic model choice writer unavailable');
        }
        dual.assertAllowed();
        const cleared = await rawModelChoiceStore.clear(sessionId, expected);
        if (cleared) dual.committed = true;
        return cleared;
      }
      assertNotHeldForChoiceWrite();
      return getCurrentDbClientSnapshot() ? rawModelChoiceStore.clear(sessionId, expected) : true;
    },
    scopeKey: () => !isAppSessionBoundaryPending() && getActiveAppSession().dataOwnerId ? activeOwnerScopeKey() : null,
    onDeferredRouteCleared: (sessionId) => { void broadcastSessionRuntimeProjection(sessionId).catch(() => {}); },
  });

  const rollbackInMemoryBasePendingSwitch = async (
    sessionId: string,
    prevBaseIntent: PendingAgentSwitchIntent | undefined,
    opState: HostDefaultRegistryState,
    opOwner: HostDefaultOwnerIdentity | null,
  ): Promise<void> => {
    if (opState !== ownerState()) return;
    if (!prevBaseIntent) {
      basePendingSwitches.forget(sessionId);
      return;
    }
    if (!opOwner) {
      basePendingSwitches.forget(sessionId);
      return;
    }
    try {
      const res = activeDualCommit.run(
        {
          sessionId,
          owner: opOwner,
          sidecarOp: { kind: 'none' },
          assertAllowed: () => {},
          committed: false,
          inMemoryOnly: true,
        },
        () => basePendingSwitches.set(sessionId, prevBaseIntent),
      );
      if (res instanceof Promise) await res;
    } catch {
      basePendingSwitches.forget(sessionId);
    }
  };

  const restorePendingSwitch = async (
    sessionId: string,
    opts?: { allowUserReselectOverInDoubt?: boolean },
  ): Promise<void> => {
    const opState = ownerState();
    const opOwner = captureHostDefaultOwnerIdentity();
    if (!opOwner || !opOwner.db) return;
    const startSessionVersion = opState.sessionVersions.get(sessionId) ?? 0;
    const startPublicRevision = opState.publicRevisions.get(sessionId) ?? 0;
    const isRestoreStillCurrent = (): boolean => (
      opState === ownerState()
      && sameHostDefaultOwnerIdentity(opOwner)
      && (opState.sessionVersions.get(sessionId) ?? 0) === startSessionVersion
      && (opState.publicRevisions.get(sessionId) ?? 0) === startPublicRevision
      && !opState.stagingVisibleOverride.has(sessionId)
      && !basePendingSwitches.get(sessionId)
    );

    const beforeBaseRev = basePendingSwitches.revision?.(sessionId) ?? 0;
    await basePendingSwitches.restore?.(sessionId);
    const afterBaseRev = basePendingSwitches.revision?.(sessionId) ?? 0;
    if (opState === ownerState() && sameHostDefaultOwnerIdentity(opOwner) && afterBaseRev !== beforeBaseRev) {
      bumpPublicRevision(opState, sessionId);
    }

    const savedFile = hostPendingDefaultStore.readStrictSessionFileSync(opOwner, sessionId);
    if (!savedFile) return;

    const [row] = await opOwner.db.client.drizzle
      .select({
        status: sessions.status,
        agentKind: sessions.agentKind,
        model: sessions.model,
        providerId: sessions.providerId,
        updatedAt: sessions.updatedAt,
        pendingModelChoice: sessions.pendingModelChoice,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);

    if (opState !== ownerState() || !sameHostDefaultOwnerIdentity(opOwner)) return;
    if ((opState.sessionVersions.get(sessionId) ?? 0) !== startSessionVersion) return;

    const sqliteRow: HostSqliteSessionRowSnapshot | null = row
      ? {
          status: row.status,
          agentKind: row.agentKind,
          model: row.model ?? null,
          providerId: row.providerId ?? null,
          updatedAt: row.updatedAt,
          pendingModelChoice: row.pendingModelChoice ?? null,
        }
      : null;

    const switchCtxForRestore = activeHostSwitchContext.getStore();
    const allowInDoubt = opts?.allowUserReselectOverInDoubt === true
      || activeUserSetModelReselect.getStore() === sessionId
      || (switchCtxForRestore?.sessionId === sessionId && switchCtxForRestore.allowUserReselectOverInDoubt === true);
    const resolved = resolveSessionSidecarWithSqliteSync(opOwner, sessionId, savedFile, sqliteRow, {
      allowCleanup: !opState.stagingVisibleOverride.has(sessionId),
      allowInDoubt,
    });
    if (resolved.kind !== 'committed') return;
    if (!isRestoreStillCurrent()) return;

    const saved = resolved.record;
    await runSerializedHostSwitch(sessionId, async () => {
      if (!isRestoreStillCurrent()) return;
      const diskFileNow = hostPendingDefaultStore.readStrictSessionFileSync(opOwner, sessionId);
      if (!sameHostPendingDefaultSessionFile(diskFileNow, savedFile)) return;
      if (opOwner.db?.client.withMemberDatabase) {
        const freshRow = opOwner.db.client.withMemberDatabase(sqlite => readSqliteSessionRowSync(sqlite, sessionId));
        const freshResolved = resolveSessionSidecarWithSqliteSync(opOwner, sessionId, diskFileNow, freshRow, { allowCleanup: true });
        if (freshResolved.kind !== 'committed' || !sameHostPendingDefaultSwitchRecord(freshResolved.record, saved)) {
          return;
        }
      }
      const nextVersion = startSessionVersion + 1;
      const lineage: HostExplicitDefaultLineage = {
        intentId: randomUUID(),
        version: nextVersion,
        baseline: saved.baseline,
        targetAgentKind: saved.targetAgentKind,
        model: saved.model,
      };
      const restoredIntent: TaggedPendingIntent = {
        targetAgentKind: saved.targetAgentKind,
        targetAgentDeviceId: null,
        model: saved.model,
        providerId: null,
        ...(saved.effort ? { effort: saved.effort } : {}),
        ...(saved.fastMode !== undefined ? { fastMode: saved.fastMode } : {}),
        ...(typeof saved.thinking === 'boolean' ? { thinking: saved.thinking } : {}),
        [HOST_EXPLICIT_DEFAULT_LINEAGE]: lineage,
      };
      const prevRestoreRev = opState.publicRevisions.get(sessionId) ?? 0;
      opState.stagingVisibleOverride.set(sessionId, undefined);
      opState.stagingRevisionOverride.set(sessionId, prevRestoreRev);
      try {
        const res = activeDualCommit.run(
          {
            sessionId,
            owner: opOwner,
            sidecarOp: { kind: 'none' },
            assertAllowed: () => {},
            committed: false,
            inMemoryOnly: true,
          },
          () => basePendingSwitches.set(sessionId, restoredIntent),
        );
        if (res instanceof Promise) await res;
        if (opState !== ownerState() || !sameHostDefaultOwnerIdentity(opOwner)) {
          if (basePendingSwitches.get(sessionId) === restoredIntent) {
            basePendingSwitches.forget(sessionId);
          }
          return;
        }
        opState.sessionVersions.set(sessionId, nextVersion);
        opState.lineages.set(sessionId, lineage);
        bumpPublicRevision(opState, sessionId);
      } finally {
        opState.stagingVisibleOverride.delete(sessionId);
        opState.stagingRevisionOverride.delete(sessionId);
      }
    });
  };

  const executeClearForSessionSync = (
    sessionId: string,
    opState: HostDefaultRegistryState,
    opOwner: HostDefaultOwnerIdentity | null,
    opts?: { allowResolveInDoubt?: boolean },
  ): void | Promise<void> => {
    const currentBase = basePendingSwitches.get(sessionId);
    const hadLineage = opState.lineages.has(sessionId);
    const controllerAccess = getDeviceLinkInvokeContext()?.assertSessionModelSelectionAccess;
    if (!opOwner) {
      opState.lineages.delete(sessionId);
      opState.sessionVersions.set(sessionId, (opState.sessionVersions.get(sessionId) ?? 0) + 1);
      bumpPublicRevision(opState, sessionId);
      return basePendingSwitches.clear(sessionId);
    }
    const assertClearAllowed = () => {
      if (opState !== ownerState() || !sameHostDefaultOwnerIdentity(opOwner)) {
        throwIpcError('PRECONDITION_FAILED', 'Account changed while clearing pending model switch');
      }
      controllerAccess?.();
      assertNotHeldForChoiceWrite();
    };
    const diskFile = hostPendingDefaultStore.readStrictSessionFileSync(opOwner, sessionId);
    const withMemberDatabase = opOwner.db?.client.withMemberDatabase;
    if (withMemberDatabase) {
      const sqliteRow = withMemberDatabase(sqlite => readSqliteSessionRowSync(sqlite, sessionId));
      const sqliteHasClearable = Boolean(
        sqliteRow
        && (sqliteRow.status === 'active' || sqliteRow.status === 'archived')
        && isClearableStoredSessionModelChoice(sqliteRow.pendingModelChoice),
      );
      if (diskFile !== null || sqliteHasClearable || hadLineage || currentBase?.persistedModelChoice) {
        commitHostPendingSwitchStorageSync({
          expectedOwner: opOwner,
          sessionId,
          sqliteOp: { kind: 'clear-if-present' },
          sidecarOp: diskFile !== null ? { kind: 'clear' } : { kind: 'none' },
          assertAllowed: assertClearAllowed,
          allowResolveInDoubt: opts?.allowResolveInDoubt === true,
        });
      }
      opState.lineages.delete(sessionId);
      opState.sessionVersions.set(sessionId, (opState.sessionVersions.get(sessionId) ?? 0) + 1);
      bumpPublicRevision(opState, sessionId);
      if (basePendingSwitches.get(sessionId)) {
        basePendingSwitches.forget(sessionId);
      }
      return undefined;
    }
    if (diskFile !== null) {
      if (diskFile.transition && !opts?.allowResolveInDoubt) {
        throw createHostSidecarError('in-doubt', `${diskFile.transition.kind}-unconfirmed`, undefined);
      }
      hostPendingDefaultStore.unlinkSessionFileSync(opOwner, sessionId, assertClearAllowed);
    } else if (hadLineage) {
      assertClearAllowed();
    }
    opState.lineages.delete(sessionId);
    opState.sessionVersions.set(sessionId, (opState.sessionVersions.get(sessionId) ?? 0) + 1);
    bumpPublicRevision(opState, sessionId);
    if (currentBase && !currentBase.persistedModelChoice) {
      basePendingSwitches.forget(sessionId);
    }
    return basePendingSwitches.clear(sessionId);
  };

  type SelectionWriteGuard = Parameters<ReturnType<typeof createPendingAgentSwitchRegistry>['set']>[2];
  const pendingSwitches: ReturnType<typeof createPendingAgentSwitchRegistry> = {
    restore: restorePendingSwitch,
    canRememberRemoteSelection: basePendingSwitches.canRememberRemoteSelection,
    get: (sessionId: string) => {
      const st = ownerState();
      if (st.stagingVisibleOverride.has(sessionId)) {
        return st.stagingVisibleOverride.get(sessionId);
      }
      return basePendingSwitches.get(sessionId);
    },
    forget: (sessionId: string) => {
      const st = ownerState();
      st.lineages.delete(sessionId);
      st.clearedScheduledBaselinePublish.delete(sessionId);
      st.sessionVersions.set(sessionId, (st.sessionVersions.get(sessionId) ?? 0) + 1);
      bumpPublicRevision(st, sessionId);
      basePendingSwitches.forget(sessionId);
    },
    markModelGroupPick: (sessionId: string, pickedKey: string) => {
      basePendingSwitches.markModelGroupPick(sessionId, pickedKey);
    },
    clearDeferredRoute: async (sessionId: string) => {
      const cleared = await basePendingSwitches.clearDeferredRoute?.(sessionId) ?? false;
      if (cleared) bumpPublicRevision(ownerState(), sessionId);
      return cleared;
    },
    revision: (sessionId: string) => {
      const st = ownerState();
      if (st.stagingRevisionOverride.has(sessionId)) {
        return st.stagingRevisionOverride.get(sessionId)!;
      }
      return st.publicRevisions.get(sessionId) ?? 0;
    },
    rememberBlockedLocalInput: async (sessionId, intent, clientId) => {
      const st = ownerState();
      const before = basePendingSwitches.revision?.(sessionId) ?? 0;
      await basePendingSwitches.rememberBlockedLocalInput?.(sessionId, intent, clientId);
      const after = basePendingSwitches.revision?.(sessionId) ?? 0;
      if (st === ownerState() && after !== before) {
        bumpPublicRevision(st, sessionId);
      }
    },
    set: (sessionId: string, intent: PendingAgentSwitchIntent, guard?: SelectionWriteGuard) =>
      runSerializedHostSwitch(sessionId, async () => {
        const opState = ownerState();
        const opOwner = captureHostDefaultOwnerIdentity();
        const ctx = activeHostSwitchContext.getStore();
        const switchCtx = ctx && ctx.sessionId === sessionId ? ctx : null;
        const controllerAccess = getDeviceLinkInvokeContext()?.assertSessionModelSelectionAccess;

        const assertSetAllowed = () => {
          if (opState !== ownerState()) {
            throwIpcError('PRECONDITION_FAILED', 'Account changed while saving default provider switch');
          }
          if (opOwner && !sameHostDefaultOwnerIdentity(opOwner)) {
            throwIpcError('PRECONDITION_FAILED', 'Account changed while saving default provider switch');
          }
          switchCtx?.assertSelectionCurrent();
          guard?.assertSelectionCurrent?.();
          controllerAccess?.();
          assertNotHeldForChoiceWrite();
        };

        const existingLineage = opState.lineages.get(sessionId);
        const carriedLineage = readExplicitDefaultLineage(intent);
        const isNewExplicitDefault = Boolean(
          switchCtx
          && switchCtx.explicitDefault
          && switchCtx.beforeRow
          && intent.providerId === null
          && intent.sameAgentSelection !== true
          && intent.targetAgentKind !== 'acp'
          && (intent.targetAgentDeviceId === undefined || intent.targetAgentDeviceId === null)
          && !intent.rememberRemoteSelection
          && !intent.rememberLocalSelection
          && isUserPendingAgentSwitchIntent(intent)
          && !switchCtx.params.scheduledModelSwitch
          && !switchCtx.params.providerGroupRelocation
          && !switchCtx.params.preserveModelGroupBinding
          && !switchCtx.params.modelGroupPickedKey
          && !intent.localAutomationSwitch
          && (!switchCtx.params.routeChangeAttribution || switchCtx.params.routeChangeAttribution.by === 'user')
          && (!isDeviceLinkInvoke() || readDeviceLinkModelSelectionOrigin() === 'owner'),
        );
        const isAxisUpdateOfExplicitDefault = Boolean(
          !switchCtx
          && carriedLineage
          && existingLineage
          && carriedLineage.intentId === existingLineage.intentId
          && intent.providerId === null
          && intent.sameAgentSelection !== true
          && intent.targetAgentKind !== 'acp'
          && intent.targetAgentKind === existingLineage.targetAgentKind
          && intent.model === existingLineage.model
          && (intent.targetAgentDeviceId === undefined || intent.targetAgentDeviceId === null)
          && !intent.rememberRemoteSelection
          && !intent.rememberLocalSelection
          && isUserPendingAgentSwitchIntent(intent)
          && !intent.localAutomationSwitch,
        );
        const persistExplicitDefault = isNewExplicitDefault || isAxisUpdateOfExplicitDefault;
        const prevBaseIntent = basePendingSwitches.get(sessionId);

        if (persistExplicitDefault || switchCtx || intent.configStaged !== true) {
          if (persistExplicitDefault || switchCtx) {
            assertSetAllowed();
          }
        }

        const nextVersion = (opState.sessionVersions.get(sessionId) ?? 0) + 1;
        let nextLineage: HostExplicitDefaultLineage | null = null;
        let intentToStore: TaggedPendingIntent = intent;
        let sidecarOp: HostSidecarOp = { kind: 'none' };

        if (persistExplicitDefault) {
          if (!opOwner) {
            throwIpcError('PRECONDITION_FAILED', 'Account session unavailable while saving default provider switch');
          }
          const baseline = isNewExplicitDefault
            ? {
                agentKind: switchCtx!.beforeRow!.agentKind,
                model: switchCtx!.beforeRow!.model ?? null,
                providerId: switchCtx!.beforeRow!.providerId ?? null,
                updatedAt: switchCtx!.beforeRow!.updatedAt,
              }
            : existingLineage!.baseline;
          nextLineage = {
            intentId: isAxisUpdateOfExplicitDefault ? existingLineage!.intentId : randomUUID(),
            version: nextVersion,
            baseline,
            targetAgentKind: intent.targetAgentKind as AgentKind,
            model: intent.model,
          };
          intentToStore = Object.assign(intent, { [HOST_EXPLICIT_DEFAULT_LINEAGE]: nextLineage });
          sidecarOp = {
            kind: 'write',
            record: {
              targetAgentKind: nextLineage.targetAgentKind,
              model: nextLineage.model,
              ...(intentToStore.effort ? { effort: intentToStore.effort } : {}),
              ...(intentToStore.fastMode !== undefined ? { fastMode: intentToStore.fastMode } : {}),
              ...(typeof intentToStore.thinking === 'boolean' ? { thinking: intentToStore.thinking } : {}),
              baseline: nextLineage.baseline,
            },
          };
        } else {
          if (carriedLineage) {
            delete (intent as TaggedPendingIntent)[HOST_EXPLICIT_DEFAULT_LINEAGE];
          }
          if (opOwner && intent.configStaged !== true) {
            sidecarOp = { kind: 'clear' };
          }
        }

        const allowResolveInDoubt = Boolean(
          (
            switchCtx
            && isUserPendingAgentSwitchIntent(intent)
            && !switchCtx.params.configStaged
            && !switchCtx.params.scheduledModelSwitch
            && !switchCtx.params.providerGroupRelocation
            && !intent.localAutomationSwitch
            && (!switchCtx.params.routeChangeAttribution || switchCtx.params.routeChangeAttribution.by === 'user')
          )
          || (
            activeUserSetModelReselect.getStore() === sessionId
            && isUserPendingAgentSwitchIntent(intent)
            && !intent.localAutomationSwitch
          ),
        );
        const dualContext: HostDualCommitContext | null = opOwner
          ? {
              sessionId,
              owner: opOwner,
              sidecarOp,
              assertAllowed: assertSetAllowed,
              allowResolveInDoubt,
              committed: false,
            }
          : null;

        const prevRevision = opState.publicRevisions.get(sessionId) ?? 0;
        opState.stagingVisibleOverride.set(sessionId, prevBaseIntent);
        opState.stagingRevisionOverride.set(sessionId, prevRevision);
        let baseMutated = false;
        try {
          const baseRes = activeDualCommit.run(
            dualContext,
            () => basePendingSwitches.set(sessionId, intentToStore, guard),
          );
          if (baseRes instanceof Promise) await baseRes;
          baseMutated = true;

          if (dualContext && !dualContext.committed) {
            if (dualContext.sidecarOp.kind !== 'none') {
              const sqliteOp: HostSqliteChoiceOp = dualContext.sidecarOp.kind === 'write'
                && dualContext.owner.db?.client.withMemberDatabase
                ? { kind: 'verify-null' }
                : { kind: 'none' };
              commitHostPendingSwitchStorageSync({
                expectedOwner: dualContext.owner,
                sessionId,
                sqliteOp,
                sidecarOp: dualContext.sidecarOp,
                assertAllowed: assertSetAllowed,
                allowResolveInDoubt: dualContext.allowResolveInDoubt,
                onPartialSqliteCleared: () => { dualContext.partialSqliteCleared = true; },
              });
              dualContext.committed = true;
            } else if (switchCtx) {
              assertSetAllowed();
            }
          }

          if (opState === ownerState()) {
            opState.sessionVersions.set(sessionId, nextVersion);
            opState.clearedScheduledBaselinePublish.delete(sessionId);
            if (nextLineage) opState.lineages.set(sessionId, nextLineage);
            else opState.lineages.delete(sessionId);
            bumpPublicRevision(opState, sessionId);
          }
        } catch (error) {
          if (dualContext?.partialSqliteCleared) {
            if (opState === ownerState()) {
              basePendingSwitches.forget(sessionId);
              opState.lineages.delete(sessionId);
              opState.sessionVersions.set(sessionId, (opState.sessionVersions.get(sessionId) ?? 0) + 1);
              bumpPublicRevision(opState, sessionId);
            }
          } else {
            if (baseMutated && !dualContext?.committed) {
              await rollbackInMemoryBasePendingSwitch(sessionId, prevBaseIntent, opState, opOwner);
            }
            if (opState === ownerState()) {
              if (existingLineage) opState.lineages.set(sessionId, existingLineage);
              else opState.lineages.delete(sessionId);
            }
          }
          throw error;
        } finally {
          opState.stagingVisibleOverride.delete(sessionId);
          opState.stagingRevisionOverride.delete(sessionId);
        }
      }),
    clear: (sessionId: string) => {
      const opState = ownerState();
      const opOwner = captureHostDefaultOwnerIdentity();
      const allowResolveInDoubt = activeUserSetModelReselect.getStore() === sessionId;
      if (!opState.stagingLocks.has(sessionId)) {
        return executeClearForSessionSync(sessionId, opState, opOwner, { allowResolveInDoubt });
      }
      return runSerializedHostSwitch(sessionId, async () => {
        const res = executeClearForSessionSync(sessionId, ownerState(), captureHostDefaultOwnerIdentity(), { allowResolveInDoubt });
        if (res instanceof Promise) await res;
      });
    },
    clearIfRevision: (sessionId: string, expectedRevision: number) =>
      runSerializedHostSwitch(sessionId, async () => {
        const opState = ownerState();
        const opOwner = captureHostDefaultOwnerIdentity();
        if ((opState.publicRevisions.get(sessionId) ?? 0) !== expectedRevision) return null;
        const currentBaseRev = basePendingSwitches.revision?.(sessionId) ?? 0;
        const prevBaseIntent = basePendingSwitches.get(sessionId);
        const prevLineage = opState.lineages.get(sessionId);
        if (!opOwner) {
          const clearedRev = await basePendingSwitches.clearIfRevision?.(sessionId, currentBaseRev) ?? null;
          if (clearedRev !== null) {
            opState.lineages.delete(sessionId);
            opState.sessionVersions.set(sessionId, (opState.sessionVersions.get(sessionId) ?? 0) + 1);
            return bumpPublicRevision(opState, sessionId);
          }
          return null;
        }
        const assertClearAllowed = () => {
          if (opState !== ownerState() || !sameHostDefaultOwnerIdentity(opOwner)) {
            throwIpcError('PRECONDITION_FAILED', 'Account changed while clearing pending model switch');
          }
          assertNotHeldForChoiceWrite();
        };
        const prevDiskFile = hostPendingDefaultStore.readStrictSessionFileSync(opOwner, sessionId);
        if (prevDiskFile?.transition) {
          const sqliteRow = opOwner.db?.client.withMemberDatabase
            ? opOwner.db.client.withMemberDatabase(sqlite => readSqliteSessionRowSync(sqlite, sessionId))
            : null;
          resolveSessionSidecarWithSqliteSync(opOwner, sessionId, prevDiskFile, sqliteRow, { allowCleanup: false });
        }
        const sidecarOp: HostSidecarOp = prevDiskFile !== null ? { kind: 'clear' } : { kind: 'none' };
        const dualContext: HostDualCommitContext = {
          sessionId,
          owner: opOwner,
          sidecarOp,
          assertAllowed: assertClearAllowed,
          committed: false,
        };
        opState.stagingVisibleOverride.set(sessionId, prevBaseIntent);
        opState.stagingRevisionOverride.set(sessionId, expectedRevision);
        let clearedRev: number | null = null;
        try {
          if (!prevBaseIntent?.persistedModelChoice && prevDiskFile !== null) {
            commitHostPendingSwitchStorageSync({
              expectedOwner: opOwner,
              sessionId,
              sqliteOp: { kind: 'none' },
              sidecarOp,
              assertAllowed: assertClearAllowed,
            });
            dualContext.committed = true;
          }
          const res = activeDualCommit.run(
            dualContext,
            () => basePendingSwitches.clearIfRevision?.(sessionId, currentBaseRev) ?? null,
          );
          clearedRev = res instanceof Promise ? await res : res;
          if (clearedRev === null) {
            if (
              dualContext.committed
              && prevDiskFile !== null
              && !deps.inputQueue.isHeldForDesktop()
              && !deps.inputQueue.profileHoldReason?.()
              && sameHostDefaultOwnerIdentity(opOwner)
            ) {
              try {
                hostPendingDefaultStore.writeSessionFileSync(opOwner, sessionId, prevDiskFile, false);
              } catch {}
            }
            return null;
          }
          if (opState === ownerState()) {
            opState.lineages.delete(sessionId);
            opState.sessionVersions.set(sessionId, (opState.sessionVersions.get(sessionId) ?? 0) + 1);
            return bumpPublicRevision(opState, sessionId);
          }
          return clearedRev;
        } catch (error) {
          if (
            dualContext.committed
            && !prevBaseIntent?.persistedModelChoice
            && prevDiskFile !== null
            && !deps.inputQueue.isHeldForDesktop()
            && !deps.inputQueue.profileHoldReason?.()
            && sameHostDefaultOwnerIdentity(opOwner)
          ) {
            try {
              hostPendingDefaultStore.writeSessionFileSync(opOwner, sessionId, prevDiskFile, false);
            } catch {}
          }
          if (opState === ownerState() && prevLineage) {
            opState.lineages.set(sessionId, prevLineage);
          }
          throw error;
        } finally {
          opState.stagingVisibleOverride.delete(sessionId);
          opState.stagingRevisionOverride.delete(sessionId);
        }
      }),
  };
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
    const publishGuard = activeRowRoutePublishGuard.getStore();
    if (publishGuard && !publishGuard()) return;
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
    forgetPendingModelSelection: (sessionId) => {
      pendingSwitches.forget(sessionId);
      clearSidecarOnSessionCleanup(sessionId);
    },
    clearDeferredCredentialSelection: sessionId => pendingCredentialSwitchService.clearDeferredSelection(sessionId),
    cancelPendingRemoteStart: () => {},
    cancelWorktreeProvisioning: sessionId => deps.cancelWorktreeProvisioning?.(sessionId),
    discardWorkingDirectoryRecovery: sessionId => deps.inputQueue.discardWorkingDirectoryRecovery(sessionId),
    broadcastSessionRuntimeProjection,
    log: deps.log,
  }));
  const rawUpdateScheduledPreference = createUpdateScheduledPreference(explicitPorts<Parameters<typeof createUpdateScheduledPreference>[0]>({
    broadcastSessionRuntimeProjection,
    onBaselineCleared: undefined,
  }));
  const readParseableScheduledBaselineRaw = async (sessionId: string): Promise<string | null> => {
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot) return null;
    const [row] = await snapshot.client.drizzle
      .select({ baseline: sessions.scheduledModelBaseline })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    const raw = row?.baseline ?? null;
    return raw && parseScheduledModelBaseline(raw) ? raw : null;
  };
  const isLandedChoiceConsistent = (
    currentPendingChoice: string | null,
    expectedPendingChoice: string,
  ): boolean => {
    const parsedPost = parseSessionModelChoice(currentPendingChoice);
    if (!parsedPost) return true;
    if (parsedPost.choice.kind !== 'applied') return false;
    const parsedExpected = parseSessionModelChoice(expectedPendingChoice);
    return !parsedExpected || parsedPost.revision === parsedExpected.revision;
  };
  const recordClearedScheduledBaselineIfLanded = async (
    opState: HostDefaultRegistryState,
    sessionId: string,
    candidate: HostClearedScheduledBaselineEntry,
  ): Promise<void> => {
    if (
      opState !== ownerState()
      || !sameHostDefaultOwnerIdentity(candidate.owner)
      || !isOwnerScopeCurrent(candidate.ownerScope)
      || deps.inputQueue.isHeldForDesktop()
      || Boolean(deps.inputQueue.profileHoldReason?.())
    ) {
      return;
    }
    const dbSnapshot = getCurrentDbClientSnapshot();
    if (!dbSnapshot || dbSnapshot !== candidate.owner.db) return;
    const [row] = await dbSnapshot.client.drizzle
      .select({
        status: sessions.status,
        scheduledModelBaseline: sessions.scheduledModelBaseline,
        pendingModelChoice: sessions.pendingModelChoice,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!row || row.status === 'deleted' || row.scheduledModelBaseline !== null) return;
    if (!isLandedChoiceConsistent(row.pendingModelChoice, candidate.expectedPendingChoice)) return;
    if (opState !== ownerState() || !sameHostDefaultOwnerIdentity(candidate.owner)) return;
    opState.clearedScheduledBaselinePublish.set(sessionId, {
      owner: candidate.owner,
      ownerScope: candidate.ownerScope,
      previousBaselineRaw: candidate.previousBaselineRaw,
      expectedPendingChoice: candidate.expectedPendingChoice,
    });
  };
  const runModelChoiceCommitTrackingScheduledBaseline = async <T>(
    sessionId: string,
    commit: SessionModelChoiceCommit | undefined,
    work: () => Promise<T>,
  ): Promise<T> => {
    if (!commit || commit.scheduledBaseline === null) return work();
    const opState = ownerState();
    const opOwner = captureHostDefaultOwnerIdentity();
    const ownerScope = captureOwnerScope();
    if (!opOwner?.db) return work();
    const previousBaselineRaw = await readParseableScheduledBaselineRaw(sessionId);
    if (!previousBaselineRaw) return work();
    const result = await work();
    await recordClearedScheduledBaselineIfLanded(opState, sessionId, {
      owner: opOwner,
      ownerScope,
      previousBaselineRaw,
      expectedPendingChoice: commit.expected,
    });
    return result;
  };
  const withModelChoiceLandingTracking = async <T>(
    sessionId: string,
    commit: SessionModelChoiceCommit | undefined,
    assertAllowed: (() => void) | undefined,
    work: () => Promise<T>,
  ): Promise<T> => {
    if (!commit || commit.scheduledBaseline === null) return work();
    const opState = ownerState();
    const opOwner = captureHostDefaultOwnerIdentity();
    const ownerScope = captureOwnerScope();
    if (!opOwner?.db) return work();
    const previousBaselineRaw = await readParseableScheduledBaselineRaw(sessionId);
    if (!previousBaselineRaw) return work();
    const landingContext: HostModelChoiceLandingContext = {
      sessionId,
      owner: opOwner,
      ownerScope,
      previousBaselineRaw,
      expectedPendingChoice: commit.expected,
      published: false,
      assertAllowed,
    };
    const result = await activeModelChoiceLanding.run(landingContext, work);
    if (!landingContext.published) {
      await recordClearedScheduledBaselineIfLanded(opState, sessionId, landingContext);
    }
    return result;
  };
  const updateScheduledPreference: typeof rawUpdateScheduledPreference = async (
    sessionId,
    patch,
    expectedBaseline,
  ) => {
    const opState = ownerState();
    const pendingPublish =
      patch === null && expectedBaseline === undefined
        ? opState.clearedScheduledBaselinePublish.get(sessionId) ?? null
        : null;
    const storeLanding =
      patch === null && expectedBaseline === undefined
        ? activeModelChoiceLanding.getStore()
        : null;
    const matchingLanding =
      storeLanding && storeLanding.sessionId === sessionId && !storeLanding.published
        ? storeLanding
        : null;
    const landingCandidate = pendingPublish ?? matchingLanding;
    const hadParseableBaselineBefore = landingCandidate
      ? Boolean(await readParseableScheduledBaselineRaw(sessionId))
      : false;
    const updated = await rawUpdateScheduledPreference(sessionId, patch, expectedBaseline);
    if (pendingPublish && opState.clearedScheduledBaselinePublish.get(sessionId) === pendingPublish) {
      opState.clearedScheduledBaselinePublish.delete(sessionId);
    }
    if (!updated || hadParseableBaselineBefore || !landingCandidate) {
      return updated;
    }
    const assertLandingAllowed = matchingLanding?.assertAllowed;
    const canPublishRowRoute = (): boolean => {
      if (
        opState !== ownerState()
        || !sameHostDefaultOwnerIdentity(landingCandidate.owner)
        || !isOwnerScopeCurrent(landingCandidate.ownerScope)
        || deps.inputQueue.isHeldForDesktop()
        || Boolean(deps.inputQueue.profileHoldReason?.())
      ) {
        return false;
      }
      const snapshot = getCurrentDbClientSnapshot();
      if (!snapshot || snapshot !== landingCandidate.owner.db) return false;
      try {
        assertLandingAllowed?.();
        getDeviceLinkInvokeContext()?.assertSessionModelSelectionAccess?.();
      } catch {
        return false;
      }
      return true;
    };
    if (!canPublishRowRoute()) return updated;
    const [postRow] = await landingCandidate.owner.db!.client.drizzle
      .select({
        status: sessions.status,
        scheduledModelBaseline: sessions.scheduledModelBaseline,
        pendingModelChoice: sessions.pendingModelChoice,
      })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (!postRow || postRow.status === 'deleted' || postRow.scheduledModelBaseline !== null) {
      return updated;
    }
    if (!isLandedChoiceConsistent(postRow.pendingModelChoice, landingCandidate.expectedPendingChoice)) {
      return updated;
    }
    if (!canPublishRowRoute()) return updated;
    if (matchingLanding) matchingLanding.published = true;
    opState.clearedScheduledBaselinePublish.delete(sessionId);
    await activeRowRoutePublishGuard.run(
      canPublishRowRoute,
      () => broadcastSessionRuntimeProjection(sessionId, undefined, { publishRowRoute: true }),
    );
    return updated;
  };
  const retireScheduledBaseline = createRetireScheduledBaseline(explicitPorts<Parameters<typeof createRetireScheduledBaseline>[0]>({
    broadcastSessionRuntimeProjection,
    resolvePermissionMode: (target, savedMode) => {
      const agent = dbToMakerEngineKind(target.agentKind);
      if (agent === 'acp') return undefined;
      return resolvePermissionModeForOptions(savedMode, maker().getCapabilities(agent).permissionModes.map(({ id }) => id));
    },
    getLiveSession: (sid) => maker().getSession(sid),
    closeSession: (sid) => maker().closeSession(sid, 'runtime-refresh'),
    onBaselineCleared: undefined,
  }));
  const resolvePendingRuntimeAxisPatch = createResolvePendingRuntimeAxisPatch(explicitPorts<Parameters<typeof createResolvePendingRuntimeAxisPatch>[0]>({
    getDesktopProviderService: providerService,
    readAgentDeviceProviders: undefined,
    log: deps.log,
  }));
  const applySessionRuntimeSelection: Parameters<typeof createSelectSameAgentModel>[0]['applySessionRuntimeSelection'] =
    (sessionId, model, providerId, selection, options) =>
      withModelChoiceLandingTracking(
        sessionId,
        options?.modelChoiceCommit,
        options?.assertSelectionCurrent,
        () => handleSetModel(sessionId, model, providerId, undefined, selection, options),
      );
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
    broadcastToAllWindows: (channel, payload) => deps.publish({ type: 'plugin_push', channel, payload }),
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
  const agentSwitchDeps: MakerSessionAgentSwitchHandlerDeps = explicitPorts<MakerSessionAgentSwitchHandlerDeps>({
    resolveProviderGroupTarget: undefined,
    clearProviderGroupBinding: undefined,
    assertStoredLocalModelAvailable: async (agent, model, providerId) =>
      assertStoredLocalModelAvailable(await deps.listProviderViews(), agent, model, providerId),
    assertAgentDeviceRouteUsable: undefined,
    describeAgentDevice: undefined,
    cancelPendingRemoteStart: undefined,
    canSwitchCompletedAutomationSession: undefined,
    resolveBuiltinPermissionMode: undefined,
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
    relocateNativeHistory: undefined,
    readOwnerGeneration: () => getActiveAppSession().generation,
    peekPendingHandoff: deps.pendingHandoff.peek ? sessionId => deps.pendingHandoff.peek!(sessionId) : undefined,
    hasCleanSafetyRebuild: deps.pendingHandoff.hasCleanSafetyRebuild
      ? sessionId => deps.pendingHandoff.hasCleanSafetyRebuild!(sessionId)
      : undefined,
    withSessionLock: withSendToSessionLock,
    assertModelRouteUsable: async (agent, model, providerId, _sessionId, _targetAgentDeviceId, remoteHostId) =>
      assertModelRouteUsable(agent, model, providerId, remoteHostId),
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
      (sessionId, patch, commit, admission) =>
        runModelChoiceCommitTrackingScheduledBaseline(
          sessionId,
          commit,
          () => applyAgentSwitchToSessionRowWithPorts(sessionId, patch,
            { captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched }, commit, admission),
        ),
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
      applyAgentSwitchResumeFallbackAtomicallyWithPorts(sessionId, boundaryClientId, content, {
        captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched,
        rebroadcastAgentSwitchBoundary: (sessionId, boundaryClientId, ownerScope) =>
          rebroadcastAgentSwitchBoundaryWith(explicitPorts<Parameters<typeof rebroadcastAgentSwitchBoundaryWith>[0]>({
            isOwnerBroadcastScopeCurrent: scope => isOwnerScopeCurrent(scope ?? null),
            broadcastMessageRow: (rowSessionId, message) =>
              deps.publish({ type: 'message_created', sessionId: rowSessionId, messageId: message.id, message }),
          }), sessionId, boundaryClientId, ownerScope ?? null),
        log: deps.log,
      }, admission),
    setPendingHandoff: (sessionId, handoff, expectedGeneration, replay, opts) =>
      deps.pendingHandoff.set(sessionId, handoff, expectedGeneration, replay, opts),
    readPendingHandoffGeneration: sessionId => deps.pendingHandoff.readGeneration(sessionId),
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
      prepareWorkingDirForStart: (sessionId, workingDir, agentKind, remoteHostId) =>
        deps.inputQueue.startPorts().checkWorkDirExists(sessionId, workingDir, agentKind, remoteHostId, { suppressMissingBroadcast: true }),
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
  };
  const captureSharedTaskSettingGuard: SessionRuntimeSelectionPorts['captureSharedTaskSettingGuard'] =
    sessionId => createSharedTaskSettingGuard(undefined, sessionId, { admitted: false });
  const contextWindowBudgetReconcile = createSessionContextWindowBudgetReconcile(explicitPorts<Parameters<typeof createSessionContextWindowBudgetReconcile>[0]>({
    getMakerIfReady: deps.getMakerIfReady,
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
  const persistSessionFields: SessionRuntimeSelectionPorts['persistSessionFields'] = (sessionId, patch, options) =>
    runModelChoiceCommitTrackingScheduledBaseline(
      sessionId,
      options?.modelChoiceCommit,
      () => persistSessionFieldsWith(explicitPorts<Parameters<typeof persistSessionFieldsWith>[0]>({
        captureOwnerScope, isOwnerScopeCurrent, broadcastSessionPatched,
        applyContextWindowBudget: () => contextWindowBudgetReconcile.sessionContextWindowBudgetApplier,
      }), sessionId, patch, options),
    );
  function readUsableAgentDeviceCatalog(deviceId: string, agent: AgentKind, model: string, providerId: string | null) {
    if (!deps.agentLocation) throwIpcError('UNSUPPORTED_CAPABILITY', 'Host does not yet support remote execution');
    return deps.agentLocation.readRuntimeCatalog(deviceId, agent, model, providerId, true);
  }
  async function assertAgentDeviceRouteUsable(deviceId: string, agent: AgentKind, model: string, providerId: string | null) {
    const catalog = await readUsableAgentDeviceCatalog(deviceId, agent, model, providerId);
    return resolveDeviceHandoffWindow(catalog, deviceId, agent, model, providerId);
  }
  const wakeAfterSelection = (sessionId: string) => wakeSessionInputAfterCredentialSwitchWith(accessPorts(), sessionId);
  const captureBotRouteOwnerEpoch = () => {
    const active = getActiveAppSession();
    return `${active.dataOwnerId ?? ''}:${active.generation}`;
  };
  const isSessionIdleForBotRoute = (sessionId: string) =>
    !deps.inputQueue.isTurnRunning(sessionId) && deps.getMakerIfReady()?.getSession(sessionId)?.isTurnRunning() !== true;
  const botModelReconciler = deps.botModelChain
    ? createBotModelRouteReconciler({
        ownerEpoch: captureBotRouteOwnerEpoch,
        applied: createBotRouteAppliedStore(() => ownerScopedUserDataPath(), {
          ownerEpoch: captureBotRouteOwnerEpoch,
        }),
        onSelectionAccepted: (sessionId, expectedBaseline) => updateScheduledPreference(sessionId, null, expectedBaseline),
        withSessionLock: withSendToSessionLock,
        read: async (sessionId, purpose) => {
          const snapshot = getCurrentDbClientSnapshot();
          if (!snapshot) return null;
          const [row] = await snapshot.client.drizzle.select({
            capabilitiesJson: botProfileVersions.capabilitiesJson,
            botId: botSessionLinks.botId,
            role: botSessionLinks.role,
            agentKind: sessions.agentKind,
            agentDeviceId: sessions.agentDeviceId,
            model: sessions.model,
            providerId: sessions.providerId,
            effort: sessions.effort,
            fastMode: sessions.fastMode,
            scheduledModelBaseline: sessions.scheduledModelBaseline,
          }).from(botSessionLinks)
            .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
            .innerJoin(botProfileVersions, and(
              eq(botProfileVersions.botId, botProfiles.id),
              eq(botProfileVersions.version, botProfiles.currentVersion),
            ))
            .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
            .where(and(
              eq(botSessionLinks.sessionId, sessionId),
              inArray(botSessionLinks.role, ['canonical', 'group', 'channel', 'thread', 'routine']),
              isNull(botSessionLinks.archivedAt),
              purpose === 'preview'
                ? inArray(botProfiles.status, ['active', 'paused'])
                : eq(botProfiles.status, 'active'),
              eq(sessions.source, 'bot'),
              eq(sessions.status, 'active'),
            )).limit(1);
          if (!row) return null;
          const shadowed = () => deps.botModelChain?.isShadowed?.(row.botId) === true;
          if (purpose === 'apply' && shadowed()) return null;
          let parsedConfig: unknown = {};
          try {
            parsedConfig = JSON.parse(row.capabilitiesJson);
          } catch {
            parsedConfig = {};
          }
          const selection = await deps.botModelChain!.readEffectiveBotModelSelection(parsedConfig);
          await restorePendingSwitch(sessionId);
          const control = getSessionRuntimeControlSnapshot(sessionId);
          const intent = pendingSwitches.get(sessionId);
          const live = deps.getMakerIfReady()?.getSession(sessionId);
          const currentAgentKind = live?.agentKind ?? dbToMakerEngineKind(row.agentKind);
          const isPluginEngine = currentAgentKind === 'acp';
          return {
            chain: selection.chain,
            scheduledModelBaseline: row.scheduledModelBaseline,
            followsCindyDefault: selection.followsCindyDefault,
            localOnly: true,
            isReadOnlyCopy: shadowed,
            current: {
              agentDeviceId: row.agentDeviceId,
              agentKind: currentAgentKind,
              model: isPluginEngine && row.model === PLUGIN_ENGINE_DEFAULT_MODEL ? row.model : live?.model ?? row.model ?? '',
              providerId: !isPluginEngine && live && hasSessionProvider(sessionId)
                ? getSessionProvider(sessionId) ?? null : row.providerId,
              effort: (!isPluginEngine && live ? getSessionEffort(sessionId) : row.effort) ?? null,
              fastMode: isPluginEngine ? false : (live ? getSessionFastMode(sessionId) : (row.fastMode ?? false)),
            },
            hasRuntimeOverride: control.effectiveOverride !== null || control.pending !== null || !!intent,
            hasTaskChoice: (!!intent && intent.configStaged !== true && !intent.localAutomationSwitch)
              || control.pending?.source === 'agent',
            next: intent ? {
              agentDeviceId: intent.targetAgentDeviceId === undefined ? row.agentDeviceId : intent.targetAgentDeviceId,
              agentKind: intent.targetAgentKind,
              model: intent.model,
              providerId: intent.providerId ?? null,
              effort: intent.effort ?? null,
              fastMode: intent.fastMode ?? false,
            } : control.pending?.profile ?? control.effectiveOverride ?? undefined,
          };
        },
        apply: createBotModelRouteApplier({
          stage: async (sessionId, route, current) => {
            if (route.agentDeviceId) throwIpcError('UNSUPPORTED_CAPABILITY', 'Host does not yet support remote execution');
            const crossEngine = route.agentKind !== current.agentKind
              || (route.agentKind === 'acp' && route.providerId !== current.providerId);
            if (crossEngine) {
              const switched = await performSessionAgentSwitch(agentSwitchDeps, {
                sessionId,
                targetAgentKind: route.agentKind,
                agentDeviceId: null,
                model: route.model,
                providerId: route.providerId,
                effort: route.effort,
                fastMode: route.fastMode,
                configStaged: true,
              });
              if (switched.sameEngineSuperseded) throw new Error('The model selection was superseded');
            } else {
              await applyWithVerifiedModelWindow(confirmedContextWindow =>
                applySessionRuntimeSelection(
                  sessionId,
                  route.model,
                  route.providerId,
                  {
                    effort: route.effort as SessionRuntimeProfile['effort'],
                    fastMode: route.fastMode,
                    ...(confirmedContextWindow === undefined ? {} : { confirmedContextWindow }),
                  },
                  { source: 'user', deferWhileRunning: true, sessionLockHeld: true, configStaged: true },
                ));
            }
          },
          isIdle: isSessionIdleForBotRoute,
          applyPendingSwitch: async (sessionId) => {
            const staged = pendingSwitches.get(sessionId);
            try {
              await applyPendingPick(sessionId, { routeLockHeld: true }, undefined, pendingSwitches.revision?.(sessionId), true);
            } catch (error) {
              if (staged?.configStaged && pendingSwitches.get(sessionId) === staged) {
                await pendingSwitches.clear(sessionId);
                void broadcastSessionRuntimeProjection(sessionId).catch(() => {});
              }
              throw error;
            }
          },
          hasPendingSwitch: (sessionId) => !!pendingSwitches.get(sessionId),
          onApplied: async (sessionId) => { await updateScheduledPreference(sessionId, null); },
        }),
      })
    : null;
  const reconcileBotModelRoute = botModelReconciler ?? Object.assign(
    async (_sessionId: string) => {},
    {
      acceptTaskChoice: async () => {},
      invalidate: () => {},
      profileChanged: async () => {},
    },
  );
  const applyAgentDeviceRuntimeSelection = createAgentDeviceRuntimeSelection(() => ({
    maker: maker(), agentSwitchPending: pendingSwitches, assertAgentDeviceRouteUsable, readUsableAgentDeviceCatalog,
    agentSwitchDeps, wakeSessionInputAfterCredentialSwitch: wakeAfterSelection,
    markRemoteSettingPersistedInsideHandler: () => {},
    isSessionInTurn, contextOverflowRolloverHolder: deps.inputQueue.contextRecoveryRollover(),
    resolveHandoffWindow: async (_id, route) => route.agentDeviceId && route.model && route.agentKind !== 'acp'
      ? assertAgentDeviceRouteUsable(route.agentDeviceId, route.agentKind, route.model, route.providerId) : null,
    persistSessionFields, updateScheduledPreference, reconcileBotModelRoute,
    broadcastSessionPatched, broadcastSessionRuntimeProjection, log: deps.log, verifyExecutionRouteOnApply: true,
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
    needsSubscriptionAccountHandoff: undefined,
    maker: maker(),
    updateRouteEffort: undefined,
    agentSwitchPending: pendingSwitches,
    broadcastSessionRuntimeProjection,
    assertReviewSettingsUnlocked,
    canApplyAutomaticRuntimeSelection,
    applyAgentDeviceRuntimeSelection: (input) => {
      const { agentDeviceId } = input.runtimeStatus;
      if (!agentDeviceId || !isScheduledDeviceAgentTask(input.runtimeStatus) || !deps.agentLocation)
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Host does not yet support remote execution');
      const assertAccess = deps.agentLocation.captureAccess(agentDeviceId);
      return applyAgentDeviceRuntimeSelection({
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
    listSshCodexProviders: async () => throwIpcError('UNSUPPORTED_CAPABILITY', 'Host does not yet support remote execution'),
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
  async function applyPendingPick(
    sessionId: string,
    options: HostPendingSwitchOptions | undefined,
    assertAdmission?: () => void,
    expectedRevision?: number,
    bootstrapAfterSwitch?: boolean,
  ) {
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
    const selectionDeps: MakerSessionAgentSwitchHandlerDeps = {
      ...agentSwitchDeps,
      selectSameAgentModel: createSelectSameAgentModel({
        applySessionRuntimeSelection: (id, model, provider, selection, selectionOptions) =>
          recoverRejectedRoute(id, sameOwner, check, bindRehydrated => {
            const select = createHandleSetModel(() => ({
              ...ports(), rehydrateColdPiRuntimeForWindowVerification: bindColdPiRehydration(bindRehydrated, check, routeSignal),
            }));
            return withModelChoiceLandingTracking(
              id,
              selectionOptions?.modelChoiceCommit,
              () => { check(); selectionOptions?.assertSelectionCurrent?.(); },
              () => select(id, model, provider, undefined, selection, {
                ...selectionOptions,
                assertSelectionCurrent: () => { check(); selectionOptions?.assertSelectionCurrent?.(); },
                beforeMutation: async () => { await selectionOptions?.beforeMutation?.(); check(); },
              }),
            );
          }, options?.routeLockHeld),
      }),
      closeSession: (...args) => { check(); return agentSwitchDeps.closeSession(...args); },
      applyAgentSwitchToDb: (...args) => { check(); return agentSwitchDeps.applyAgentSwitchToDb(...args); },
    };
    const stagedBeforeApply = pendingSwitches.get(sessionId);
    const stagedBeforeApplyIsHostDefault = isHostExplicitDefaultIntent(sessionId, stagedBeforeApply);
    if (
      stagedBeforeApply
      && stagedBeforeApplyIsHostDefault
      && stagedBeforeApply.providerId === null
      && stagedBeforeApply.targetAgentKind !== 'acp'
      && (expectedRevision === undefined || (pendingSwitches.revision?.(sessionId) ?? 0) === expectedRevision)
    ) {
      check();
      const providers = await deps.listProviderViews();
      check();
      if (pendingSwitches.get(sessionId) === stagedBeforeApply) {
        try {
          assertHostDynamicDefaultModelAvailable(providers, stagedBeforeApply.targetAgentKind, stagedBeforeApply.model);
        } catch (error) {
          stagedBeforeApply.preparation = 'failed';
          stagedBeforeApply.preparationError = error instanceof Error ? error.message : String(error);
          broadcastSessionPatched(sessionId, { agentSwitchIntent: projectPendingAgentSwitchIntent(stagedBeforeApply) });
          throw error;
        }
      }
    }
    try {
      await applyPendingAgentSwitchIfIdle(selectionDeps, sessionId, {
        signal: options?.signal, nextInputChars: options?.nextInputChars, expectedRevision, bootstrapAfterSwitch,
        scheduled: options?.scheduled,
        accountReplay: deps.inputQueue.accountSelectionReplay(sessionId, options?.clientId),
        ...(options?.cleanSafetyRebuild ? { cleanSafetyRebuild: options.cleanSafetyRebuild } : {}),
      });
    } catch (error) {
      if (!(error instanceof RuntimePluginControlError)) {
        if (rejected) throw rejected.cause;
        routeSignal.throwIfAborted();
      }
      throw error;
    }
    if (rejected) throw rejected.cause;
    if (stagedBeforeApply && stagedBeforeApplyIsHostDefault && !pendingSwitches.get(sessionId)) {
      const carried = readExplicitDefaultLineage(stagedBeforeApply);
      const curOwner = captureHostDefaultOwnerIdentity();
      if (carried && curOwner && !deps.inputQueue.isHeldForDesktop() && !deps.inputQueue.profileHoldReason?.()) {
        try {
          hostPendingDefaultStore.commitClearIfCommittedMatchesSync(curOwner, sessionId, {
            targetAgentKind: carried.targetAgentKind,
            model: carried.model,
            ...(stagedBeforeApply.effort ? { effort: stagedBeforeApply.effort } : {}),
            ...(stagedBeforeApply.fastMode !== undefined ? { fastMode: stagedBeforeApply.fastMode } : {}),
            ...(typeof stagedBeforeApply.thinking === 'boolean' ? { thinking: stagedBeforeApply.thinking } : {}),
            baseline: carried.baseline,
          });
        } catch (error) {
          deps.log.warn('host pending default switch post-apply cleanup failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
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
  const rawReadSessionRuntimeProfiles = createReadSessionRuntimeProfiles(explicitPorts<Parameters<typeof createReadSessionRuntimeProfiles>[0]>({
    maker: { getSessionMeta: sessionId => maker().getSessionMeta(sessionId), getSession: sessionId => maker().getSession(sessionId) },
    agentSwitchPending: pendingSwitches,
    log: deps.log,
  }));
  const readSessionRuntimeProfiles: typeof rawReadSessionRuntimeProfiles = async sessionId => {
    await restorePendingSwitch(sessionId);
    return rawReadSessionRuntimeProfiles(sessionId);
  };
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
    admitPluginEngineTarget: undefined,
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
  }));
  const setSessionThinkingEnabled = createSetSessionThinkingEnabled(explicitPorts<Parameters<typeof createSetSessionThinkingEnabled>[0]>({
    maker: axisMaker, assertReviewSettingsUnlocked, captureSharedTaskSettingGuard,
  }));
  const permissionMaker = { getSession: (sessionId: string) => maker().getSession(sessionId) };
  const botPermissionSync = createBotPermissionSync(explicitPorts<Parameters<typeof createBotPermissionSync>[0]>({
    getMakerIfReady: () => deps.getMakerIfReady(),
    broadcastSessionPatched: (sessionId, patch) => broadcastSessionPatched(sessionId, patch),
  }));
  const commitSessionPermissionMode = (sessionId: string, mode: string, remote = false, beforeMutation?: () => Promise<void>) =>
    commitSessionPermissionModeWith(explicitPorts<Parameters<typeof commitSessionPermissionModeWith>[0]>({
      maker: permissionMaker, assertPermissionSettingsEditable: assertReviewSettingsUnlocked,
      broadcastSessionPatched: (patchedSessionId, patch) => broadcastSessionPatched(patchedSessionId, patch),
      syncBotLinkedLanePermissions: botPermissionSync.syncBotLinkedLanePermissions,
      markRemoteSettingPersistedInsideHandler: () => {},
      log: deps.log,
    }), sessionId, mode, remote, beforeMutation);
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
    readSessionAgentDeviceId: async () => null,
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
    onCandidateFailed: (failed, error) => {
      const cooldown = modelGroupFailureCooldown(error);
      if (!cooldown) return;
      recordRouteSourceFailure(activeOwnerScopeKey(), {
        agentKind: makerToDbEngineKind(failed.agentKind),
        providerId: failed.providerId,
        model: failed.model,
        agentDeviceId: failed.agentDeviceId,
        accountId: failed.accountId,
      }, cooldown.kind, { ...(cooldown.providerWide ? { providerWide: true } : {}) });
    },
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
      pendingSwitches.clear(id);
      void broadcastSessionRuntimeProjection(id).catch(() => {});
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
    reconcileBotModelRoute,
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
            if (resolvedIsAcp && requestedFastMode !== undefined && requestedFastMode !== false) {
              return {
                ok: false,
                errorCode: 'INVALID_ARGS',
                message: 'Fast is unavailable for plugin engines.',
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
                ...(!resolvedIsAcp
                  ? (requestedFastMode !== undefined
                      ? { fastMode: requestedFastMode }
                      : resolved.route.fastMode !== undefined
                        ? { fastMode: resolved.route.fastMode }
                        : {})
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
        retireScheduledBaseline,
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
        performCrossSwitch: async ({ sessionId: sid, targetAgentKind, agentDeviceId, model, providerId, effort, fastMode, skipBootstrap, routeChangeAttribution }) => {
          assertRoute?.();
          if (targetAgentKind === 'acp') return { switched: false };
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
            configStaged: true,
            preserveModelGroupBinding: true,
            assertSelectionCurrent: assertRoute,
            routeChangeAttribution,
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
          });
        },
        commitRoutePick: (decisionId) => modelGroups.commitTurnRoutePick(decisionId),
        runAsOwner: (work) => runOutsideDeviceLinkInvokeContext(work),
      },
      sessionId,
      options,
    );
  }

  return {
    imSessionControl,
    readSessionRuntimeProfiles,
    readSessionRuntimeFallbackSettings: () => fallbackSettings.read(),
    setSessionRuntimeForControl(input: Parameters<ReturnType<typeof createSessionControlRuntimeWriter>>[0], check: () => void) {
      return writeTaskRuntime(input, captureRouteOwner(), check,
        id => readAcpSessionRuntimeProfiles(id, sid => maker().getSession(sid), pendingSwitches.get(id)));
    },
    commitSessionPermissionModeForControl: (sessionId: string, mode: string, beforeMutation?: () => Promise<void>) =>
      commitSessionPermissionMode(sessionId, mode, false, beforeMutation),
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
      return writeTaskRuntime({ ...input, builtinSourceOnly: true }, captureRouteOwner(), check);
    },
    pendingSwitches,
    agentSwitchDeps,
    sessionRuntimeProjector,
    sessionRuntimeCleanup,
    maybeApplySessionRuntimeFallback,
    pendingSessionRuntimeFallbackRebuilds,
    admitLocalRoute,
    projectIntent: (sessionId: string) =>
      projectPendingAgentSwitchIntent(pendingSwitches.get(sessionId)) ?? projectCredentialSwitch(sessionId),
    async restoreAndProjectIntent(sessionId: string) {
      await restorePendingSwitch(sessionId);
      return projectPendingAgentSwitchIntent(pendingSwitches.get(sessionId)) ?? projectCredentialSwitch(sessionId);
    },
    restorePendingSwitch,
    invalidateBotModelRoute: (sessionId: string) => reconcileBotModelRoute.invalidate(sessionId),
    refreshBotModelRoute: async (sessionId: string) => {
      if (deps.inputQueue.isHeldForDesktop() || deps.inputQueue.profileHoldReason?.()) return;
      await reconcileBotModelRoute(sessionId);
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
      if (typeof sessionId === 'string' && sessionId) await restorePendingSwitch(sessionId);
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
      if (typeof sessionId === 'string' && sessionId) await restorePendingSwitch(sessionId);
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
    async setModel(sessionId: string, model: unknown, providerId: unknown, revision: unknown, selection: unknown,
      settings?: Pick<InternalRuntimeSelectionOptions, 'useStoredRoute'>) {
      deps.inputQueue.cancelUsageLimitWait(sessionId);
      const controllerAccess = getDeviceLinkInvokeContext()?.assertSessionModelSelectionAccess;
      const options: InternalRuntimeSelectionOptions = {
        source: 'user', useStoredRoute: settings?.useStoredRoute,
        assertSelectionCurrent: () => {
          controllerAccess?.();
          assertNotHeldForChoiceWrite();
        },
      };
      if (revision === undefined) {
        controllerAccess?.();
        assertNotHeldForChoiceWrite();
        return activeUserSetModelReselect.run(
          sessionId,
          () => handleSetModel(sessionId, model, providerId, revision, selection, options),
        );
      }
      return handleSetModel(sessionId, model, providerId, revision, selection, options);
    },
    switchAgent(params: Parameters<typeof performSessionAgentSwitch>[1]) {
      const controllerAccess = getDeviceLinkInvokeContext()?.assertSessionModelSelectionAccess;
      const guard = createSharedTaskSettingGuard(undefined, String(params.sessionId), { admitted: false });
      const initialOwner = captureHostDefaultOwnerIdentity();
      const assertSelectionCurrent = () => {
        controllerAccess?.();
        assertNotHeldForChoiceWrite();
        guard.admit();
        if (initialOwner && !sameHostDefaultOwnerIdentity(initialOwner)) {
          throwIpcError('PRECONDITION_FAILED', 'Host account changed; runtime selection was not changed');
        }
      };
      const run = async () => {
        assertSelectionCurrent();
        const sid = typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : null;
        const isExplicitUserReselect = Boolean(
          !params.configStaged
          && !params.scheduledModelSwitch
          && !params.providerGroupRelocation
          && (!params.routeChangeAttribution || params.routeChangeAttribution.by === 'user'),
        );
        if (sid) await restorePendingSwitch(sid, { allowUserReselectOverInDoubt: isExplicitUserReselect });
        assertSelectionCurrent();
        const snapshot = sid ? getCurrentDbClientSnapshot() : null;
        const [beforeRow] = sid && snapshot
          ? await snapshot.client.drizzle
              .select({
                agentKind: sessions.agentKind,
                model: sessions.model,
                providerId: sessions.providerId,
                updatedAt: sessions.updatedAt,
              })
              .from(sessions)
              .where(eq(sessions.id, sid))
              .limit(1)
          : [];
        assertSelectionCurrent();
        const explicitDefault =
          params.providerId === null
          || (typeof params.providerId === 'string' && params.providerId.trim() === '')
          || (beforeRow?.agentKind === 'acp' && params.providerId === undefined);
        return activeHostSwitchContext.run(
          sid
            ? {
                sessionId: sid,
                explicitDefault,
                allowUserReselectOverInDoubt: isExplicitUserReselect,
                beforeRow: beforeRow ?? null,
                params,
                assertSelectionCurrent,
                owner: initialOwner,
              }
            : null,
          () => performSessionAgentSwitch(agentSwitchDeps, { ...params, assertSelectionCurrent }),
        );
      };
      return typeof params.sessionId === 'string' && params.sessionId ? withSendToSessionLock(params.sessionId, run) : run();
    },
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
      await restorePendingSwitch(sessionId);
      assertCurrent();
      if (!options.modelOverride && !isSessionInTurn(sessionId)) {
        const db = getDbClient();
        const row = await getSessionRowSnapshot(sessionId);
        assertCurrent();
        const raw = row?.scheduledModelBaseline;
        const baseline = parseScheduledModelBaseline(raw);
        if (row?.status === 'active' && raw && baseline && isNoopScheduledModelBaseline(baseline, {
          ...row, agentKind: dbToMakerEngineKind(row.agentKind),
        })) {
          const cleared = await clearNoopScheduledModelBaseline(db, sessionId, raw, baseline);
          assertCurrent();
          if (cleared) await broadcastSessionRuntimeProjection(sessionId, undefined, { publishRowRoute: true });
        }
      }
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
    async recoverBoundScheduleModelGroup(sessionId: string, modelGroupId: string, options: {
      signal?: AbortSignal; assertCurrent(): void;
    }): Promise<boolean> {
      const profileSignal = deps.inputQueue.profileRouteStartupSignal();
      const assertCurrent = () => {
        options.assertCurrent();
        options.signal?.throwIfAborted();
        profileSignal.throwIfAborted();
      };
      return withSendToSessionLock(sessionId, async () => {
        assertCurrent();
        const result = await runHostModelGroupBeforeSend(sessionId, {
          scheduled: true,
          bootstrapAfterSwitch: false,
          fallbackSelection: { type: 'route', id: modelGroupId },
          forceCurrentUnavailable: true,
          signal: options.signal,
        }, assertCurrent);
        return result.switched;
      });
    },
    async applyPendingAgentSwitch(sessionId: string, options?: HostPendingSwitchOptions) {
      await restorePendingSwitch(sessionId);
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
      if (intent && !deps.inputQueue.isHeldForDesktop()) {
        await applyPendingPick(sessionId, options, assertRoute);
      } else if (!intent && !deps.inputQueue.isHeldForDesktop() && !options?.scheduled && botModelReconciler) {
        await botModelReconciler(sessionId, true);
      }
      assertRoute?.();
      if (!deps.inputQueue.isHeldForDesktop() && !options?.scheduled) await recoverRenamedSessionModelOnSend(sessionId, assertRoute);
      assertRoute?.();
      await contextWindowBudgetReconcile.replayPendingSessionContextWindowBudgetUnderLock(sessionId, assertRoute);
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
            applyPiRefresh: async (sessionId, model, providerId) => {
              const generation = getSessionRuntimeControlSnapshot(sessionId).generation;
              const result = await handleSetModel(sessionId, model, providerId, undefined, undefined, {
                source: 'agent',
                sessionLockHeld: true,
                applyingUserSelectionOnSend: true,
                expectedGeneration: generation,
                refreshPiConfiguration: true,
              });
              if (result.contextWindowConfirmationRequired) {
                throw new Error('Pi model settings need a smaller context window; confirm the switch before continuing');
              }
            },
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
      const opState = ownerState();
      const opOwner = captureHostDefaultOwnerIdentity();
      if (!opState.stagingLocks.has(sessionId)) {
        return executeClearForSessionSync(sessionId, opState, opOwner, { allowResolveInDoubt: true });
      }
      return runSerializedHostSwitch(sessionId, async () => {
        const res = executeClearForSessionSync(sessionId, ownerState(), captureHostDefaultOwnerIdentity(), { allowResolveInDoubt: true });
        if (res instanceof Promise) await res;
      });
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
    & Partial<Pick<HostRuntimeSelection, 'prepareCleanSafetyRebuild'>>,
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

