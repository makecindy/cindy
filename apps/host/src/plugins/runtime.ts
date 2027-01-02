import { createHostPluginEvents } from './pluginEventsCore.js';
import { createPluginTaskOrigins } from './pluginTaskOriginCore.js';
import { createCardDelivery } from '../agent/wave4/plugin43/cardDelivery.js';
import { getHostWorkspacePrefsStore } from '../../../desktop/src/main/hook-control/workspacePrefsStore.js';
import { getImProjectPorts } from '../../../desktop/src/main/im/shared/imProjectPorts.js';
import { bindPluginRuntimeWindowPrompts, type HostPluginWindowPrompts } from '../agent/wave4/pluginConfirmationsCore.js';
import type { HostPluginWindowOpens } from '../agent/wave4/pluginWindowOpensCore.js';
import { createMarketDeferredInstalls, MarketEngineBusy } from './market-deferred-install.js';
import { projectGhostRoster, provideGhostReconnectLookup } from './roster-changed.js';
import { createHostAssistantReplies } from './assistantReplyCore.js';
import { maintenanceRetryMessage, type MaintenanceDrain } from '../maintenance-drain.js';
import { PluginLifecycleInvalidated, PluginRetirement } from '../../../desktop/src/main/cindy-brain/pluginRetirement.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { holdError, holdRefusal, releaseFailure, type ProfileHold } from '../agent/profile-hold.js';
import { createRequire } from 'node:module';
import { setMaxListeners } from 'node:events';
import type { GhostManager, GhostUninstallStateContext } from '../../../desktop/src/main/cindy-brain/GhostManager.js';
import { createGhostUninstallDataCleanup } from '../../../desktop/src/main/cindy-brain/ghostUninstallDataCore.js';
import { createPluginImUninstallRevoker } from '../../../desktop/src/main/im/shared/pluginImConnectionStoreCore.js';
import { matchesGhostUninstallApproval } from '../../../desktop/src/main/cindy-brain/ghostUninstallCore.js';
import { GhostBrowserExtensionSlot } from '../../../desktop/src/main/cindy-brain/browserExtensionSlot.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { GhostRuntime } from '../../../desktop/src/main/cindy-brain/runtime/GhostRuntime.js';
import { GhostPipeDispatcher } from '../../../desktop/src/main/cindy-brain/pipeDispatcher.js';
import { createGhostExecutionPipe } from '../../../desktop/src/main/cindy-brain/executionPipe.js';
import { createGhostKvStore, removeGhostKvBestEffort } from '../../../desktop/src/main/cindy-brain/ghostKvStore.js';
import { createGhostPageHandler } from '../../../desktop/src/main/cindy-brain/runtime/ghostPageHandler.js';
import { handleGhostSecretsRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostSecretsEndpoint.js';
import { isConnectionSecretReady } from '../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import { handleGhostModelsRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostModelsEndpoint.js';
import { handleGhostHarnessesRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostHarnessesEndpoint.js';
import { configurePluginHarnessRegistry, countAllRunningPluginEngineTurns, countPendingRevokedByokEngineStops, countRunningPluginEngineTurns, onPluginEngineTurnActivity, onPluginEngineTurnIdle, PLUGIN_USAGE_WORKER_FAILURE, reconcilePluginHarnesses } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { createPluginHarnessUsagePersistence } from '../../../desktop/src/main/usage/usageSnapshotPersistenceCore.js';
import { pluginEngineAccountRoot } from '../../../desktop/src/main/plugin-engine-accounts/paths.js';
import { forgetPluginEngineAccountsOfPlugin } from '../../../desktop/src/main/plugin-engine-accounts/store.js';
import { checkGhostSecret } from '../../../desktop/src/main/cindy-brain/runtime/ghostSecretCheck.js';
import { mediaTypeForLibraryPath } from '../../../desktop/src/main/cindy-brain/runtime/ghostFiles.js';
import { GhostLibrarySlot } from '../../../desktop/src/main/cindy-brain/librarySlot.js';
import { LibraryBindingStore } from '../../../desktop/src/main/cindy-brain/libraryBinding.js';
import { LibraryVault, statfsFreeBytes } from '../../../desktop/src/main/cindy-brain/libraryVault.js';
import { LibrarySqlService } from '../../../desktop/src/main/cindy-brain/librarySqlService.js';
import { LibraryStagingStore } from '../../../desktop/src/main/cindy-brain/libraryStaging.js';
import { GhostNetworkSlot } from '../../../desktop/src/main/cindy-brain/networkSlot.js';
import { GhostCardService, type GhostCardRow } from '../../../desktop/src/main/cindy-brain/cardService.js';
import { MailCardService } from '../../../desktop/src/main/cindy-brain/mailCards.js';
import { createMailDraftRecordStore } from '../../../desktop/src/main/cindy-brain/mailRecordStore.js';
import { sanitizeGhostCardHtml } from '../../../desktop/src/main/cindy-brain/cardSanitizer.js';
import { getGhostCard, listGhostCardsBySession, upsertGhostCard, upsertReplyCard } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { trackCardPrRefs } from '../../../desktop/src/main/git-context/prRefsStore.js';
import { resolveGhostFsSessionSnapshot } from '../../../desktop/src/main/maker-ipc/ghostFsSessionSnapshot.js';
import { recordGhostCallMedia } from '../../../desktop/src/main/cindy-brain/ghostMediaLedger.js';
import type { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import type { Session } from '@cindy/maker-core';
import { GhostFsSlot } from '../../../desktop/src/main/cindy-brain/fsSlot.js';
import { getGhostPickedDirectory, recordGhostPickedDir } from '../../../desktop/src/main/cindy-brain/pickGrantsStore.js';
import { issueHostPickedDirectory, type HostPluginPickDialogs } from '../agent/wave4/pluginPickDialogsCore.js';
import type { HostPluginWorkspaceRequests } from '../agent/wave4/pluginWorkspaceRequestsCore.js';
import { HostStorageService } from '../../../desktop/src/main/cindy-brain/storageService.js';
import { createHostStorageProviders } from '../../../desktop/src/main/cindy-brain/storageProviders.js';
import { GhostNotifySlot } from '../../../desktop/src/main/cindy-brain/notifySlot.js';
import { GhostBadgeSlot } from '../../../desktop/src/main/cindy-brain/badgeSlot.js';
import { forgetGhostRecentUsage } from '../../../desktop/src/main/cindy-brain/ghostRecentUsageStore.js';
import { clearGhostUnread, loadGhostUnread, markGhostUnread, readGhostUnread } from '../../../desktop/src/main/cindy-brain/ghostUnreadStore.js';
import { forgetGhostRecommendations, markGhostRecommendationInstalled, recordGhostUpdated, replaceGhostRecommendations } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
import { revokeForgeInstallAutoConsentForUninstall } from '../../../desktop/src/main/cindy-brain/ghostInstallAutoConsent.js';
import { setPluginRuntimeProbe } from '../../../desktop/src/main/scheduler-host/webhook/pluginEvents.js';
import { createHostPluginRoutineEvents } from './pluginRoutineEventsCore.js';
import {
  DIR_DEPOSIT_PATH_CHANGED_MESSAGE,
  getDirDepositVault,
  getSaveDepositVault,
} from '../../../desktop/src/main/cindy-brain/dirDeposit.js';
import { PluginDownloadSlot } from '../../../desktop/src/main/cindy-brain/downloadSlot.js';
import { createDownloader } from '../../../desktop/src/main/downloader/service.js';
import { createPluginFileAccessCore } from '../../../desktop/src/main/mcp-apps/pluginFileAccessCore.js';
import { GhostMutationCoordinator } from '../../../desktop/src/main/cindy-brain/ghostMutationCoordinator.js';
import { ghostDeclaresBadge, isGhostUnreadProjectable, selectRevokedGhostUnreadIds } from '../../../desktop/src/main/cindy-brain/ghostUnreadProjection.js';
import { PostUninstallSupersededError, runPostUninstallSteps, type PostUninstallStep } from './post-uninstall-cleanup.js';
import { bindAgentPluginUninstall, createAgentPluginUninstallPreparer } from '../../../desktop/src/main/cindy-brain/agentPluginUninstall.js';
import { GhostHandoffStore } from '../../../desktop/src/main/cindy-brain/handoffStore.js';
import { readBoundedHandleRange } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { spawnResidentGhost } from '../../../desktop/src/main/cindy-brain/residentGhost.js';
import { setPluginEnabled } from '../../../desktop/src/main/cindy-brain/pluginEnableService.js';
import { APP_SETTINGS_CHANGED } from '../../../desktop/src/shared/appPreferenceControl.js';
import { getApprovedGhostHostUi, ghostInstallApprovalToken, ghostRequiresCindyAccount, ghostSecretExplicitInjectHosts, type InstalledGhost, type GhostAppContextResult } from '../../../desktop/src/shared/ghost.js';
import type { SupportedLocale } from '../../../desktop/src/shared/locale.js';
import { installedGhostStoragePart, installedGhostPhysicalRelId, findInstalledGhostByInstanceId, findInstalledGhostByIdentity, createPluginLogicalIdentity, deliveryNamespaceFields, isOrganizationPluginNamespace, LOCAL_PLUGIN_NAMESPACE, pluginStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import type { HostPluginObserveDeviceLink } from './pluginObserveRemoteStatusCore.js';
import { activeOwnerScopeKey, getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, LOCAL_DATA_OWNER_ID, onAppSessionInvalidated, type ActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import {
  availableGhostsIn,
  findGhostForInstanceIdIn,
  isGhostAvailableForSessionIn,
  listAvailableGhostsFrom,
  listInstalledGhostsForOwner,
} from '../../../desktop/src/main/cindy-brain/ghostAvailability.js';
import type { ApprovedPluginSkillSnapshot } from '../../../desktop/src/main/cindy-brain/ghostInstallReceipt.js';
import { createManagedSkills } from '../../../desktop/src/main/maker-host/managedSkillsCore.js';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createLogger, type Logger } from '../../../desktop/src/main/logger.js';
import { hostBlobStore, hostMediaIngest, hostMediaJournal } from '../media-store.js';
import * as ledger from '../../../desktop/src/main/cindy-media/ledger.js';
import { createHeadlessPluginSandbox } from './chromium-sandbox.js';
import type { HostChromiumReadiness } from './chromium-readiness.js';
import type {
  GhostHostCapabilitiesResult,
  GhostHostCatalogServiceEntry,
} from '@cindy/plugin-protocol';
import { isGhostHostUiSettingValue } from '@cindy/plugin-protocol';
import { createHostNodeRuntimeBroker } from './node-process.js';
import { createHostPluginSecrets } from './secrets.js';
import { createHostPluginDeviceSync } from './pluginDeviceSyncCore.js';
import { createPluginAutomationHostAccess } from '../../../desktop/src/main/cindy-brain/pluginAutomationHostAccessCore.js';
import type { PluginAutomationAccountFactory } from '../../../desktop/src/main/device-link/pluginAutomationHostCore.js';
import { attachHostPluginDeviceSync } from './pluginDeviceSyncAssembly.js';
import { DEVICE_SYNC_KEY_FILE_NAME } from '../../../desktop/src/main/device-sync-keys/keyStoreCore.js';
import { createHostPluginIdentity } from './identity.js';
import { createHostPluginAuthorization, type PluginAccountPorts } from './authorization.js';
import { handleGhostOauthRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostOauthEndpoint.js';
import { handleGhostConnectionsRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostConnectionsEndpoint.js';
import type { User } from '../../../desktop/src/shared/authUser.js';
import { hostOutbound } from '../outbound.mjs';
import { githubConnection } from '../../../desktop/src/main/git-context/githubConnection.js';
import { createGithubSetup, type GithubDeviceFlowResult } from '../../../desktop/src/main/git-context/githubSetup.js';
import { getSharedGhCliTokenSource } from '../../../desktop/src/main/git-context/ghCliTokenSource.js';
import type { GithubConnectionState, GithubSetupStartOptions } from '../../../desktop/src/shared/githubSetup.js';
import { prepareHostPluginAssets } from './assets.mjs';
import type { GhostNodeRuntimeBrokerDeps } from '../../../desktop/src/main/cindy-brain/nodeRuntimeBroker.js';

import { createRuntimePluginHost, setRuntimePluginDefaultsFrom, type RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { summarizeLegacyPluginApprovals, type LegacyPluginApprovals } from './legacy-approvals.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { withGhostInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { assertGhostEngineInterruptionConsent, verifyGhostPackageApproval, type GhostInstallConsentDecision } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { marketRouteDigest, type MarketRouteChange } from '../../../desktop/src/main/plugin-market/ledger.js';
import { LEGACY_SIMULATOR_ID, validSimulatorMigration } from '../../../desktop/src/shared/simulatorIdentityMigration.js';
import { sourceArchiveOptions } from '../../../desktop/src/main/cindy-brain/pluginSourceReplacementCore.js';
import { authorizeGhostTokenBroker } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyPrivilege.js';
import { ghostTokenBrokerInstallError } from '../../../desktop/src/main/cindy-brain/ghostTokenBrokerInstallError.js';
import { classifyGhostLocalUpdateSource } from '../../../desktop/src/main/cindy-brain/ghostLocalUpdateSource.js';
import { throwHostPluginInstallError, throwHostPluginMutationError } from './remote-mutation-errors.js';
import { revealAllPluginHiddenTasks, revokePluginTaskOwnership } from '../../../desktop/src/main/maker-ipc/pluginHiddenTasks.js';
import { createSetSessionHidden } from '../../../desktop/src/main/localDb/ipc/sessionHiddenCore.js';
import { createHostPluginChangeChecks } from './pluginChangeChecksCore.js';
import { createHostPluginCindyRequests } from './pluginCindyRequestCore.js';
import type { HostPluginOneshotTextPorts } from './pluginOneshotTextCore.js';
import { pluginTaskSourceSessionId, type HostPluginCindyImagePorts } from './pluginCindyImageCore.js';
import type { HostPluginCindyEmbedPorts } from './pluginCindyEmbedCore.js';
import type { HostPluginEvaluation } from './pluginCindyEvaluateCore.js';
import type { HostPluginCindySearchPorts } from './pluginCindySearchCore.js';
import type { HostPluginCindyVideoService } from './pluginCindyVideoCore.js';
import { createHostPluginPipeCore, createHostPluginSessionStateReader } from './pluginPipeCore.js';
import { createHostPluginAgentTaskSessions, type HostPluginAgentHandoff } from '../assembly/plugin-agent-sessions.js';
import { createHostPluginAgentRequests } from './pluginAgentRequestCore.js';
import { drainPendingLibraryGrantRevocations } from '../agent/wave4/plugin43/libraryGrantRevocationCore.js';
import { createHostForgeInstallService } from './forgeInstallCore.js';
import { marketSeedRoots } from '../plugins-installed.js';
import { createHostPluginNativeUi } from './pluginNativeUiCore.js';
import type { HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';
import type { PluginPageBinding } from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import type { HostPluginTaskControlPorts } from './pluginTaskControlsCore.js';
import type { HostPluginTaskFocus } from '../agent/wave4/pluginTaskFocusCore.js';
import { createHostPluginPipeQueries } from './pluginPipeQueryAssembly.js';
import { pluginTaskApprovalGate } from './pluginTaskApprovalGates.js';
import { readLocalMachineStatusCore } from '../../../desktop/src/main/machines/localStatusCore.js';
import { currentCallStore, initializeCallStore } from '../../../desktop/src/main/cindy-brain/pluginCallStore.js';
import { getCurrentDbClientSnapshot, getCurrentDbClientUserId, getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sniffMediaMime } from '../../../desktop/src/main/cindy-media/sniffMediaMime.js';
import type { HostPluginPipeInteractions } from './pluginPipeQueryAssembly.js';
import {
  createHostPluginInvocationSlot, type HostPluginInvocationRuntimeCarrier, type HostPluginRecordedUsage,
} from './pluginInvocationLedgerCore.js';
import { provideHostPluginTargetReview } from '../agent/review-context.js';

type InspectedPackage = Exclude<Awaited<ReturnType<GhostManager['inspect']>>, { rejection: unknown }>;
let activeRuntimeProbe: ((id: string) => boolean) | null = null;

interface PluginRuntimeOptions {
  maintenance?: Pick<MaintenanceDrain, 'closed' | 'assertAccepting'>;
  modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
  agentTaskHandoff?(): HostPluginAgentHandoff | null;
  isProfileHeld?(): boolean;
  assertWritable?(): void;
  profileDir: string;
  ownerId: string;
  manager: GhostManager;
  credentials: Parameters<typeof createHostPluginSecrets>[2] & { encrypt?(value: string): string; decrypt?(value: string): string };
  getLoginEmail(): string | null;
  getUser?(): User | null;
  account?: PluginAccountPorts;
  confirmConnectionHost?(id: string, label: string, host: string): Promise<boolean>;
  appContext(): GhostAppContextResult;
  hostCapabilities?(ghost: InstalledGhost): GhostHostCapabilitiesResult;
  hostVersion?: string;
  catalogServicesForCapabilities?(): readonly GhostHostCatalogServiceEntry[];
  hasScheduler?: boolean;
  hasModelRegistry?: boolean | (() => boolean);
  getSession(id: string): Session | undefined;
  requestFileConfirmation: GhostGrantConfirmBridge['request'];
  hasPendingFileConfirmation?: GhostGrantConfirmBridge['hasPendingForGhost'];
  invalidateFileConfirmations: GhostGrantConfirmBridge['invalidate'];
  pipeInteractions?: HostPluginPipeInteractions;
  deviceLink?(): HostPluginObserveDeviceLink | null;
  pluginWindowPrompts?: HostPluginWindowPrompts & {
    readonly windowOpens?: HostPluginWindowOpens;
    readonly pickDialogs?: HostPluginPickDialogs;
    readonly workspaceRequests?: HostPluginWorkspaceRequests;
    readonly taskFocus?: HostPluginTaskFocus;
  };
  taskControls?: HostPluginTaskControlPorts;
  automationAccount?: PluginAutomationAccountFactory;
  publish(channel: string, payload: unknown, ownerStamp: HostIpcOwnerStamp): void;
  hostToolRequest?: GhostNodeRuntimeBrokerDeps['hostToolRequest'];
  onPluginStopped?(id: string): void;
  onTaskRevealed?(id: string, time: string, status: string): void;
  log?: Logger;
  chromium?: HostChromiumReadiness;
  chromiumExecutable?: string;
  createSandbox?: typeof createHeadlessPluginSandbox;
  assets?: Awaited<ReturnType<typeof prepareHostPluginAssets>>;
  scheduleDeferredRestartCheck?(check: () => void): () => void;
  oneshotText?: Omit<HostPluginOneshotTextPorts, 'pendingCallSignal'>;
  cindyImages?: HostPluginCindyImagePorts;
  cindyTextModels?: { embed: HostPluginCindyEmbedPorts; evaluation: HostPluginEvaluation };
  cindyVideos?: HostPluginCindyVideoService;
  cindySearch?: Omit<HostPluginCindySearchPorts, 'claims'>;
}

const DEFERRED_RESTART_CHECK_MS = 5_000;

function scheduleDeferredRestartCheckEvery(check: () => void): () => void {
  const timer = setInterval(check, DEFERRED_RESTART_CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export async function createHostPluginRuntime(options: PluginRuntimeOptions) {
  const owner = activeOwnerScopeKey();
  const runtimeOwner = getActiveDataOwnerPushStamp();
  const assets = options.assets ?? await prepareHostPluginAssets();
  if (activeOwnerScopeKey() !== owner) {
    if (!options.assets) await assets.close();
    throw new Error('PLUGIN_OWNER_CHANGED');
  }
  const log = options.log ?? createLogger('host-plugins');
  const root = (...parts: string[]) => ownerScopedPath(options.profileDir, options.ownerId, ...parts);
  const revokeImBindings = createPluginImUninstallRevoker(root, activeOwnerScopeKey, log);
  const mutation = new GhostMutationCoordinator();
  const handoff = new GhostHandoffStore({ root: () => root('ghost-handoff') });
  const stopSignal = new AbortController();
  const pending = new Set<Promise<unknown>>();
  const known = new Map<string, string>();
  const suspended = new Set<string>();
  const activeControlChecks = new Set<{ key: string }>();
  const deferredRestarts = new Set<string>();
  const resumeListeners = new Set<() => void>();
  const marketInstalls = createMarketDeferredInstalls(tick => {
    const gated = () => {
      if (!options.maintenance?.closed) tick();
    };
    const cancelPoll = (options.scheduleDeferredRestartCheck ?? scheduleDeferredRestartCheckEvery)(gated);
    const cancelIdle = onPluginEngineTurnIdle(gated);
    return () => { cancelIdle(); cancelPoll(); };
  });
  const hostToolsInFlight = new Map<string, number>();
  const lastInteractiveActivityAt = new Map<string, number>();
  const lastAutonomousActivityAt = new Map<string, number>();
  const noteInteractiveActivity = (id: string, at = Date.now()) => {
    const prev = lastInteractiveActivityAt.get(id) ?? 0;
    if (at >= prev) lastInteractiveActivityAt.set(id, at);
  };
  const noteAutonomousActivity = (id: string, at = Date.now()) => {
    const prev = lastAutonomousActivityAt.get(id) ?? 0;
    if (at >= prev) lastAutonomousActivityAt.set(id, at);
  };
  const stopPluginEngineActivity = onPluginEngineTurnActivity(id => {
    if (!closed) noteInteractiveActivity(id);
  });
  let reconciliationInFlight = 0;
  let installationChangesInFlight = 0;
  let githubOpsInFlight = 0;
  let closeSettled = false;
  let stopDeferredRestartCheck: (() => void) | null = null;
  let deferredRestartQueued = false;
  const newDeliveryController = () => {
    const controller = new AbortController();
    setMaxListeners(0, controller.signal);
    return controller;
  };
  let delivery = newDeliveryController();
  type CleanupJob = { id: string; kind: 'retirement' | 'node' | 'library' | 'sandbox'; run(): Promise<void> };
  type Pause = { reason: ProfileHold; cleanup: Promise<CleanupJob[]>; resuming: boolean; signal: AbortSignal };
  let desktopPause: Pause | null = null;
  const unknownDelivery = {
    ok: false as const, errorCode: 'PLUGIN_DELIVERY_UNKNOWN',
    message: 'This tool call was running when the plugin paused and may have taken effect. Check the outcome before retrying.',
  };
  let closed = false;
  let closing: Promise<void> | undefined;
  let reconciliation: Promise<void> = Promise.resolve();
  let legacyApprovals: LegacyPluginApprovals | null = null;
  let installationChanges: Promise<unknown> = Promise.resolve();
  const current = () => !closed && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
  const assertCurrent = () => { if (!current()) throw new Error('PLUGIN_OWNER_CHANGED'); };
  const ghTokenSource = getSharedGhCliTokenSource();
  const githubSetup = createGithubSetup(() => ghTokenSource.invalidate());
  let restoring: Pause | null = null;
  const uninstallRecovery = new AsyncLocalStorage<Pause>();
  const pausedReason = () => desktopPause?.reason ?? restoring?.reason;
  const profileLeaseHeld = () => options.isProfileHeld?.() === true;
  const profileLeaseHoldReason = 'HOST_PROFILE_IN_USE_BY_DESKTOP: profile is held';
  const canWritePluginProjection = () => current() && !pausedReason() && !profileLeaseHeld();
  function pauseForHeldLease(): void {
    if (profileLeaseHeld() && current() && !desktopPause) pauseForDesktop(profileLeaseHoldReason);
  }
  const profileHoldMessage = () => {
    const held = pausedReason();
    return held ? holdRefusal(held).message : null;
  };
  const pluginPauseFailure = () => {
    const reason = pausedReason();
    if (!reason) return null;
    const { code: errorCode, ...detail } = holdRefusal(reason);
    return { ok: false as const, errorCode, ...detail };
  };
  const assertPluginAvailable = () => {
    assertCurrent();
    const held = pausedReason();
    if (held) throw holdError(held);
  };
  const publish = (channel: string, payload: unknown, ownerStamp = runtimeOwner) => {
    if (current() && !pausedReason() && matchesHostIpcOwnerStamp(ownerStamp, getActiveDataOwnerPushStamp())) {
      options.publish(channel, payload, ownerStamp);
    }
  };
  let nextRosterWarningAt = 0;
  const refreshRoster = (admitted: () => void) => {
    try { admitted(); } catch { return; }
    try {
      if (canWritePluginProjection()) publish('ghosts:changed', { ghosts: projectGhostRoster(options.manager.list()) });
    } catch {
      const now = Date.now();
      if (now < nextRosterWarningAt) return;
      nextRosterWarningAt = now + 60_000;
      try { log.warn('plugin roster refresh failed after history write'); } catch {}
    }
  };
  const findGhost = (id: string) => current() ? options.manager.findInstalledInstance(id)
    ?? findInstalledGhostByInstanceId(options.manager.list(), id) ?? null : null;
  const getGhost = (id: string) => {
    const ghost = findGhost(id);
    return ghost && suspended.has(installedGhostStoragePart(ghost)) ? { ...ghost, enabled: false } : ghost;
  };
  const readOnlyRoster = (locale?: SupportedLocale) => {
    const roster = current() ? options.manager.readOnlyRoster(locale) : null;
    return {
      ghosts: roster?.ghosts ?? [],
      lookup: (id: string): InstalledGhost | null => {
        if (!current() || !roster) return null;
        const ghost = findInstalledGhostByInstanceId(roster.ghosts, id);
        return ghost ? withSuspension(ghost) : null;
      },
      readFacts: <T>(run: () => T): T => {
        if (!roster) throw new Error('PLUGIN_OWNER_CHANGED');
        return roster.readFacts(run);
      },
    };
  };
  const readOnlyGhostLookup = () => readOnlyRoster().lookup;
  const getGhostReadOnly = (id: string) => readOnlyGhostLookup()(id);
  const getHostToolGhost = (id: string) => {
    if (!current()) return null;
    const target = options.manager.readInstalledInstanceTarget?.(id);
    if (target === null) return null;
    if (target) {
      return suspended.has(target.instanceKey) ? { ...target, enabled: false } : target;
    }
    return getGhost(id);
  };
  const verifyPluginApp = typeof options.manager.readInstalledInstanceAppAuth === 'function'
    ? (id: string) => {
        if (!current()) return null;
        const auth = options.manager.readInstalledInstanceAppAuth(id);
        if (auth === undefined) return undefined;
        if (!auth) return null;
        return suspended.has(id) ? { ...auth, enabled: false } : auth;
      }
    : undefined;
  const revision = (ghost: InstalledGhost | null) => ghost
    ? JSON.stringify([ghost.dir, ghost.manifest.version, ghost.enabled, ghostInstallApprovalToken(ghost.approval)]) : '';
  const isCurrent = (ghost: InstalledGhost) => current() && ghost.enabled && revision(getGhost(installedGhostStoragePart(ghost))) === revision(ghost);
  const guard = (id: string) => {
    const ghost = getGhost(id);
    const signal = delivery.signal;
    return () => {
      const held = pausedReason();
      if (held) throw holdError(held);
      if (signal.aborted || !ghost || !isCurrent(ghost)) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
    };
  };
  const track = <T>(job: Promise<T>) => {
    pending.add(job);
    void job.then(() => pending.delete(job), () => pending.delete(job));
    return job;
  };
  const secret = createHostPluginSecrets(options.profileDir, options.ownerId, options.credentials);
  const settingFields = (id: string) => { const ghost = getGhost(id); return ghost && getApprovedGhostHostUi(ghost)?.settings || []; };
  const kv = createGhostKvStore({ getRootDir: () => root('ghost-kv'), log,
    validate: (id, value) => settingFields(id).every(field => !Object.hasOwn(value, field.id) || isGhostHostUiSettingValue(field, value[field.id])),
    onWrite: id => { if (settingFields(id).length) publish(APP_SETTINGS_CHANGED, { section: `plugins.${id}`, ownerStamp: runtimeOwner }); },
  });
  const models = createGhostKvStore({ getRootDir: () => root('ghost-published-models'), log });
  const harnesses = createGhostKvStore({ getRootDir: () => root('ghost-published-harnesses'), log });
  const mailRecords = createMailDraftRecordStore({ getRootDir: () => root('ghost-mail-records'), log });
  const identityLookup = {
    getGhostManager: () => options.manager,
    isGhostAvailableForActiveSession: (id: string) => isGhostAvailableForSessionIn(options.manager, id),
    availableGhosts: () => availableGhostsIn(() => options.manager),
  };
  const identity = createHostPluginIdentity({ manager: options.manager, root,
    findGhost: id => (current() ? findGhostForInstanceIdIn(identityLookup, id) : null),
    getUser: options.getUser ?? (() => null), assertCurrent });
  const invocations = createHostPluginInvocationSlot();
  const recordPluginCall: typeof invocations.recordPluginCall = (...args) => {
    if (current() && !pausedReason()) invocations.recordPluginCall(...args);
  };
  const sameAppSession = (a: ActiveAppSession, b: ActiveAppSession) =>
    a.mode === b.mode && a.dataOwnerId === b.dataOwnerId && a.generation === b.generation;
  const listingScope = {
    capture: () => {
      if (isAppSessionBoundaryPending()) throw new Error('账号切换中，已取消本次 Plugin 操作');
      return getActiveAppSession();
    },
    isCurrent: (scope: unknown) => current() && !!scope && sameAppSession(scope as ActiveAppSession, getActiveAppSession()),
    isStable: (scope: unknown) => current() && !!scope && !isAppSessionBoundaryPending()
      && sameAppSession(scope as ActiveAppSession, getActiveAppSession()),
  };
  const listAvailableGhosts = () => listAvailableGhostsFrom(() => listInstalledGhostsForOwner(listingScope, () => options.manager));
  const listApprovedPluginSkills = async (expected?: ApprovedPluginSkillSnapshot) => {
    const ownerScope = listingScope.capture();
    if (!listingScope.isStable(ownerScope)) return [];
    const skills = await options.manager.listApprovedSkillSnapshotsReadOnly(
      manifest => getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(manifest), expected);
    return listingScope.isStable(ownerScope) ? skills : [];
  };
  const managedSkills = createManagedSkills({
    listApprovedPluginSkills,
    listAvailableGhosts,
    getGhostManager: () => options.manager,
    loadGhostFirstPartyFactsForGhost: (id, purpose) => identity.loadFirstPartyFacts(id, purpose),
  });
  const unavailable = () => { throw new Error('PLUGIN_ACCOUNT_SERVICE_UNAVAILABLE'); };
  const managedAudience = (id: string) => { try { return identity.connectionAudience(id); } catch { return null; } };
  const authorization = createHostPluginAuthorization({ owner, root, current, assertCurrent,
    getGhost, list: () => options.manager.list(), secret, kv, identity, isProfileHeld: options.isProfileHeld,
    account: options.account ?? { hasLogin: () => false, post: unavailable, endpoint: unavailable,
      openExternal: unavailable },
    publish, signal: stopSignal.signal });
  const require = createRequire(import.meta.url);
  const bindingStore = new LibraryBindingStore({ getFile: () => root('libraries-binding.json'),
      getManagedRoots: () => [options.profileDir], getDefaultRoot: id => root('libraries', id), log });
  const library = new GhostLibrarySlot({
    getGhost, captureOwnerScope: () => current() ? owner : null,
    bindingStore,
    getDefaultRoot: id => root('libraries', id), getStagingRoot: id => root('library-staging', id),
    createVault: deps => new LibraryVault(deps), createSqlService: deps => new LibrarySqlService(deps),
    createStagingStore: deps => new LibraryStagingStore(deps), getDiskFreeBytes: statfsFreeBytes,
    workerScriptPath: () => assets.libraryWorker!, betterSqliteModulePath: () => require.resolve('better-sqlite3'),
    captureMutationOwner: () => owner,
    beginMutation: expected => { assertCurrent(); if (expected !== owner) throw new Error('PLUGIN_OWNER_CHANGED'); return mutation.acquire(); }, log,
  });
  const files = createPluginFileAccessCore(hostBlobStore, {
    openHandoff: (id, ref) => handoff.openForPage(id, ref),
    libraryPath: (id, file) => library.resolvePanelFilePath(id, file), libraryMime: mediaTypeForLibraryPath,
  });
  const isHostWritable = () => {
    try {
      options.assertWritable?.();
      return true;
    } catch {
      return false;
    }
  };
  const canPersistCardFor = (ghostId: string) =>
    canWritePluginProjection()
    && !options.maintenance?.closed
    && retirement.admit(ghostId) === null
    && isHostWritable();
  const cardWriteJobs = new Set<Promise<unknown>>();
  const cardWriteJobsByGhost = new Map<string, Set<Promise<unknown>>>();
  const trackCardWrite = <T>(ghostId: string, work: Promise<T>): Promise<T> => {
    let bucket = cardWriteJobsByGhost.get(ghostId);
    if (!bucket) {
      bucket = new Set();
      cardWriteJobsByGhost.set(ghostId, bucket);
    }
    cardWriteJobs.add(work);
    bucket.add(work);
    const cleanup = () => {
      cardWriteJobs.delete(work);
      bucket.delete(work);
      if (bucket.size === 0 && cardWriteJobsByGhost.get(ghostId) === bucket) {
        cardWriteJobsByGhost.delete(ghostId);
      }
    };
    void work.then(cleanup, cleanup);
    return work;
  };
  const persistCardWith = <T>(row: GhostCardRow, write: () => Promise<T>): Promise<T> => {
    if (activeOwnerScopeKey() !== owner) return Promise.reject(new Error('PLUGIN_OWNER_CHANGED'));
    if (!canPersistCardFor(row.ghostId)) return Promise.reject(new Error('PLUGIN_CARD_WRITE_BLOCKED'));
    return trackCardWrite(row.ghostId, (async () => {
      const saved = await write();
      if (saved !== false && canPersistCardFor(row.ghostId)) trackCardPrRefs(row);
      return saved;
    })());
  };
  const persistCard = (row: GhostCardRow) => persistCardWith(row, () => upsertGhostCard(row));
  const cards = new GhostCardService({
      accepted: (id, callId) => dispatcher.acceptEvidence(id,callId),
    hasCardSlot: id => { const ghost = getGhost(id); return Boolean(ghost?.enabled && ghost.manifest.card); },
    sanitize: sanitizeGhostCardHtml, persist: persistCard,
    broadcast: payload => { if (canPersistCardFor(payload.ghostId)) publish('ghosts:card-updated', payload); },
    onActivity: activity => cardDelivery.noteCardUpdate(activity), log,
  });
  const mailCards = new MailCardService({
    cards,
    read: async callId => (activeOwnerScopeKey() === owner ? getGhostCard(callId) : null),
    list: async sessionId => (activeOwnerScopeKey() === owner ? listGhostCardsBySession(sessionId) : []),
    persist: row => {
      if (activeOwnerScopeKey() !== owner) return Promise.reject(new Error('PLUGIN_OWNER_CHANGED'));
      if (!canPersistCardFor(row.ghostId)) return Promise.reject(new Error('PLUGIN_CARD_WRITE_BLOCKED'));
      return trackCardWrite(row.ghostId, upsertGhostCard(row));
    },
    broadcast: payload => { if (canPersistCardFor(payload.ghostId)) publish('ghosts:card-updated', payload); },
    records: mailRecords,
    legacyKv: kv,
    log,
  });
  const fsSlot = new GhostFsSlot({ beginOperation: id => retirement.begin(id), getGhost, dataRootDir: () => root('ghost-fs'),
    ownerKey: () => owner, resolvePickedDirectory: getGhostPickedDirectory,
    callInfo: id => current() ? cards.callInfoOf(id) : null,
    inFlightCallInfo: id => current() ? cards.inFlightCallInfoOf(id) : null,
    getSessionSnapshot: async (id, instance) => current() ? resolveGhostFsSessionSnapshot(options.getSession, id, instance) : null,
    requestWriteConfirm: (id, payload) => { assertCurrent(); return options.requestFileConfirmation(id, payload); },
    writeSaveDeposit: (id, token, name, bytes) => getSaveDepositVault().write(id, token, name, bytes), log });
  const storage = new HostStorageService({ ownerKey: () => owner, getGhost, handoff, listGhosts: () => options.manager.list(),
    providers: createHostStorageProviders({ kv, files: fsSlot, library, handoff, media: files,
      kvChanged: id => authorization.changes.emit(id, { source: 'kv' }) }),
  });
  const network = new GhostNetworkSlot({ getGhost, captureRequestGuard: guard,
    inFlightCallInfo: id => current() ? cards.inFlightCallInfoOf(id) : null,
    getCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId) ?? undefined,
    resolveWebSocketAgent: hostOutbound.createOutboundHttpAgent,
    readSecret: secret.readGhostSecret, getLoginEmail: options.getLoginEmail,
    readGhCliToken: () => ghTokenSource.readToken(),
    invalidateGhCliToken: () => ghTokenSource.invalidate(),
    resolveSavedCredential: (id, key) => authorization.resolveSavedCredential(id, key),
    fetchImpl: (url, init) => hostOutbound.outboundFetch(url, { ...init, signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), stopSignal.signal]) } as RequestInit),
    fetchPublicImpl: (url, init, before) => hostOutbound.guardedOutboundFetch(url, { ...init, signal: AbortSignal.any([...(init?.signal ? [init.signal] : []), stopSignal.signal]) } as RequestInit, before),
    readHandoffFile: (id, ref) => { assertCurrent(); return handoff.read(id, ref); },
    readHandoffFileRange: (id, ref, offset, length, maxBytes) => { assertCurrent(); return handoff.readRange(id, ref, offset, length, maxBytes); },
    touchHandoffFiles: (id, refs) => handoff.touch(id, refs),
    readLibraryFile: (id, file, signal, rangeHeader) => files.read(id, `library:${file}`, new Request('https://cindy.invalid/', {
      signal,
      ...(rangeHeader ? { headers: { Range: rangeHeader } } : {}),
    })),
    saveLibraryStream: (id, input) => {
      options.maintenance?.assertAccepting();
      return library.importStream(id, input);
    },
    isSupportedMediaMime: hostBlobStore.supportedMime,
    readGhostMedia: async (id, hash) => {
      const check = guard(id); check();
      if (!await ledger.ghostCanRead(hash, id)) return null;
      const info = await ledger.getBlobInfo(hash); if (!info) return null;
      const { buffer } = await hostBlobStore.readFile(hostBlobStore.blobUrl(hash, info.ext));
      check(); return { buffer, mimeType: info.mimeType, ext: info.ext };
    },
    readGhostMediaRange: async (id, hash, offset, length, maxBytes, signal) => {
      const check = guard(id); check(); signal.throwIfAborted();
      if (!await ledger.ghostCanRead(hash, id)) return null;
      const info = await ledger.getBlobInfo(hash); if (!info) return null;
      check(); signal.throwIfAborted();
      let opened: Awaited<ReturnType<typeof hostBlobStore.openBlobFile>>;
      try {
        opened = await hostBlobStore.openBlobFile(hostBlobStore.blobUrl(hash, info.ext));
      } catch {
        return null;
      }
      try {
        const result = await readBoundedHandleRange(opened.file, opened.totalSize, offset, length, maxBytes);
        check();
        if (typeof result === 'string') return result;
        return { bytes: result.bytes, totalSize: result.totalSize, mimeType: info.mimeType || opened.mimeType };
      } finally {
        await opened.file.close();
      }
    },
    saveGhostMedia: async ({ ghostId, buffer, mimeType, label, callId, assertStillValid }) => {
      const check = guard(ghostId);
      const result = await hostMediaIngest.ingestMedia({ buffer, mimeType, isCache: false,
        refs: [{ refKind: 'ghost-gallery', refId: ghostId, originKind: 'ghost', originId: ghostId, ...(label ? { label } : {}) }],
        assertStillValid: () => { check(); assertStillValid?.(); } });
      recordGhostCallMedia(ghostId, callId, result.url);
      return { url: result.url, hash: result.hash, ext: result.ext };
    },
    takeDirDeposit: (id, token, callId) => getDirDepositVault().take(id, token, callId),
    writeSaveDeposit: (id, token, name, bytes) => getSaveDepositVault().write(id, token, name, bytes), log,
    oauthTokens: {
      getFreshAccessToken: (...args) => authorization.oauth.getFreshAccessToken(...args),
      invalidateAccessToken: (...args) => authorization.oauth.invalidateAccessToken(...args),
    },
    connectionTokens: {
      resolve: identity.connectionAudience,
      explain: identity.connectionAudienceRejection,
      getToken: input => authorization.connectionTokens.getToken(input),
      invalidate: input => authorization.connectionTokens.invalidate(input),
    },
    connections: {
      hostsFor: id => [...new Set((getGhost(id)?.manifest.network?.connections ?? [])
        .flatMap(decl => authorization.connections.hostsOf(id, decl.key)))],
      tokenFor: (id, hostname) => {
        for (const decl of getGhost(id)?.manifest.network?.connections ?? []) {
          const value = authorization.connections.resolveTokenByHost(id, decl.key, hostname);
          if (value !== null) return { value, header: decl.inject.header, format: decl.inject.format };
        }
        return null;
      },
    },
  });
  const browserExtensions = new GhostBrowserExtensionSlot({
    onRelayDelivered: id => recordPluginCall(id, 'interaction'),
    getGhost, policyDir: () => root('browser-extension'), ownerScopeKey: () => owner,
    assertAdmission: () => {
      assertPluginAvailable();
      options.maintenance?.assertAccepting();
      if (!matchesHostIpcOwnerStamp(runtimeOwner, getActiveDataOwnerPushStamp())) throw new Error('PLUGIN_OWNER_CHANGED');
      if (options.isProfileHeld?.()) throwIpcError('PRECONDITION_FAILED', 'Plugin profile is held');
    },
    isVerifiedOfficial: ghost => !hostRuntimeLayout().packaged || identity.isVerifiedPublicMarket(installedGhostStoragePart(ghost)),
    sendToGhost: async (id, payload) => { assertPluginAvailable(); return sandbox.deliver(id, payload, { failOnUncertain: true }); },
    wake: async id => { assertPluginAvailable(); const ghost = getGhost(id); return Boolean(ghost?.enabled && (await runtime.spawn(ghost)).ok); },
    confirmNativeTakeover: async () => false,
    log,
  });
  const ownerScope = { capture: () => owner, isCurrent: (value: unknown) => value === owner && current(), isStable: (value: unknown) => value === owner && current() };
  const retirement = new PluginRetirement({
    log,
    scopeOwner: () => current() ? owner : null,
    identity: id => { const ghost = getGhost(id); return current() && !pausedReason() && !suspended.has(id) && ghost?.approval.state === 'approved'
      ? { owner, revision: ghost.approval.revision } : null; },
    invalidate: id => {
      changeChecks.cancelFor(id);
      pipeQueries.cancelMediaPreferences(id);
      pipeQueries.invalidatePlugin(id);
      options.invalidateFileConfirmations(id);
      options.pluginWindowPrompts?.invalidatePlugin(id);
      agentRequests.invalidatePlugin(id);
    },
    revoke: async (id, reason) => { runtime.stop(id); await node.stopAndWait(id, reason); },
  });
  const unbindWindowPrompts = options.pluginWindowPrompts
    ? bindPluginRuntimeWindowPrompts(options.pluginWindowPrompts, {
        beginOperation: id => retirement.begin(id),
        getGhost,
        modelRouteSources: options.modelRouteSources,
        ownerScopeKey: () => current() ? owner : null,
        isAvailable: () => canWritePluginProjection(),
      })
    : undefined;
  const disposeRuntimeHostServices = (id: string) => {
    options.pluginWindowPrompts?.liveScreens?.invalidate(id);
    network.disposeGhost(id); fsSlot.disposePlugin(id);
    if (!desktopPause || closed) options.onPluginStopped?.(id);
  };
  const hostToolRequest = options.hostToolRequest;
  const requestHostTool: PluginRuntimeOptions['hostToolRequest'] = hostToolRequest && ((id, payload, isPageCurrent) => {
    const refusal = pluginPauseFailure();
    if (refusal) return Promise.resolve(refusal);
    const signal = delivery.signal;
    noteInteractiveActivity(id);
    hostToolsInFlight.set(id, (hostToolsInFlight.get(id) ?? 0) + 1);
    return retirement.run(id, () => !signal.aborted && isPageCurrent(), valid => hostToolRequest(id, payload, valid)).catch(error => {
      if (!(error instanceof PluginLifecycleInvalidated)) throw error;
      return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, errorCode: 'PERMISSION_DENIED' }) }] };
    }).finally(() => {
      noteInteractiveActivity(id);
      const left = (hostToolsInFlight.get(id) ?? 1) - 1;
      if (left > 0) hostToolsInFlight.set(id, left);
      else hostToolsInFlight.delete(id);
    });
  });
  const node = createHostNodeRuntimeBroker(assets.nodeWorker!, { getGhost, ownerScope, startBlockedReason: id =>
    options.maintenance?.closed ? maintenanceRetryMessage : profileHoldMessage() ?? retirement.admit(id),
    hostToolRequest: requestHostTool, onStopped: disposeRuntimeHostServices,
    onActivity: noteInteractiveActivity,
    onAutonomousActivity: noteAutonomousActivity,
    onStopSettledLate: () => { void reconcile().catch(error => log.warn('plugin reconcile after late stop failed', { error: String(error) })); },
    readSecret: secret.readGhostSecret, secretSaved: secret.ghostSecretSaved,
    resolveOauthSecret: async (id, key, accountId) => {
      const decl = getGhost(id)?.manifest.network?.secrets?.find(item => item.key === key && item.source === 'oauth')?.oauth;
      if (!decl) return { ok: false, error: 'NO_ACCOUNT' };
      return authorization.oauth.getNodeAccessToken(id, key, decl, accountId);
    },
    getCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId),
    getCallSessionId: (id, callId) => dispatcher.getPendingCallSessionId(id, callId),
    authenticatedFetch: async (id, request, authorization, check, signal) => {
      if (options.maintenance?.closed) return { ok: false as const, errorCode: 'PRECONDITION_FAILED', message: maintenanceRetryMessage };
      return pluginPauseFailure() ?? network.handleAuthenticatedNodeFetch(id, request, authorization, check, signal);
    },
    networkRequest: async (id, request) => {
      if (options.maintenance?.closed) return { ok: false as const, errorCode: 'PRECONDITION_FAILED', message: maintenanceRetryMessage };
      return pluginPauseFailure() ?? (request.op === 'fetch'
        ? network.handleFetchRequest(id, request) : network.handleNetworkRequest(id, request));
    },
    sendToGhost: (id, payload) => { void sandbox.deliver(id, payload); }, log,
  }, options.maintenance?.assertAccepting);
  const download = new PluginDownloadSlot({ getGhost, root: id => root('plugin-downloads', id), scope: () => owner,
    send: (id, event) => { void sandbox.deliver(id, event); }, download: createDownloader(), guardedFetch: hostOutbound.guardedOutboundFetch });
  const cleanupUninstalledData = createGhostUninstallDataCleanup({
    withCredentialMutation: (id, remove) => authorization.withMutationLock(id, remove),
    removeSecrets: id => secret.removeGhostSecrets(id, { requireRemoved: true }),
    stores: () => ({ kv, 'published-models': models, 'published-harnesses': harnesses, 'mail-records': mailRecords }),
    removeDownloads: (id, check) => download.removePlugin(id, undefined, undefined, check),
    privateFiles: id => root('ghost-fs', id),
    removeHandoff: (id, check) => handoff.removeInstance(id, check),
    removeEngineAccounts: (id, check) => forgetPluginEngineAccountsOfPlugin(id, check),
    warn: (message, details) => log.warn(message, details),
  });
  const notify = new GhostNotifySlot({ onAccepted: id => recordPluginCall(id, 'interaction'), getGhost, broadcast: payload => publish('ghosts:notify', payload), log });
  const badge = new GhostBadgeSlot({
    getGhost,
    mark: ({ ghostId, summary, at, needsAction }) => {
      if (!canWritePluginProjection()) return false;
      try {
        for (const evictedId of markGhostUnread(ghostId, summary, at, needsAction).evicted) {
          publish('ghosts:badge', { ghostId: evictedId, unread: false });
        }
        return true;
      } catch (error) {
        log.warn('ghost unread persist failed', {
          ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    clear: (ghostId) => {
      if (!canWritePluginProjection()) return false;
      try {
        return clearGhostUnread(ghostId) !== null;
      } catch (error) {
        log.warn('ghost unread clear failed', {
          ghostId,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
    },
    broadcast: payload => publish('ghosts:badge', payload),
    log,
  });
  const pipe = createGhostExecutionPipe({ dispatcher: () => dispatcher,
    hostTools: requestHostTool,
    fetch: (id, payload) => network.handleFetchRequest(id, payload), files: (id, payload, check) => fsSlot.handleFsRequest(id, payload, check),
    network: (id, payload) => network.handleNetworkRequest(id, payload),
    library: (id, payload) => library.handleLibraryRequest(id, payload),
    download: (id, payload, check) => download.handle(id, payload, check),
    node: (id, payload, check) => download.withNodeDownloads(id, payload as Record<string, unknown>, request => node.handleRequest(id, request), check),
    warn: (message, details) => log.warn(message, details),
  });
  const chromiumFailure = options.chromium?.available === false ? options.chromium : undefined;
  const cardDelivery = createCardDelivery({
    cards, getGhostReadOnly, isCurrent, signal: () => delivery.signal,
    current: () => current() && matchesHostIpcOwnerStamp(runtimeOwner, getActiveDataOwnerPushStamp()),
    paused: () => !!pluginPauseFailure(), held: profileLeaseHeld,
    admit(id) {
      options.assertWritable?.();
      return !options.maintenance?.closed && retirement.admit(id) === null;
    },
    spawn: async ghost => (await runtime.spawnForTool(ghost)).ok,
    accept: (id, payload) => sandbox.acceptGatewayDelivery(id, payload), publish,
    userActionIssued: (id, session) => agentRequests.userActionIssued(id, session),
  });
  const readSessionStateRows = createHostPluginSessionStateReader(getDbClient);
  const nativeUi = createHostPluginNativeUi({
    owner: () => (current() && !pausedReason() ? getActiveDataOwnerPushStamp() : null),
    ghost: id => getGhost(id) ?? undefined,
    deliver: (id, message) => { void sandbox.deliver(id, message).catch(() => false); },
  });
  const cindyRequests = createHostPluginCindyRequests({
    getGhost,
    owner: () => {
      if (!current() || pausedReason() || !matchesHostIpcOwnerStamp(runtimeOwner, getActiveDataOwnerPushStamp())) return null;
      const db = getCurrentDbClientSnapshot();
      return db?.userId === options.ownerId ? { key: `${db.userId}:${db.clientEpoch}`, db: db.client.drizzle } : null;
    },
    ingest: (params, db) => hostMediaIngest.ingestMedia(params, db),
    compensationScope: ownerKey => hostMediaJournal.captureMediaRefCompensationScope(ownerKey),
    sniff: buffer => {
      const sniffed = sniffMediaMime(buffer);
      return sniffed && hostBlobStore.supportedMime(sniffed) ? sniffed : null;
    },
    ...(options.oneshotText ? { oneshot: {
      ...options.oneshotText,
      pendingCallSignal: (id: string, callId: string) => dispatcher.getPendingCallSignal(id, callId),
    } } : {}),
    ...(options.cindyImages ? { images: {
      ...options.cindyImages,
      sessionIdFor: (id: string, callId: string) => pluginTaskSourceSessionId(id, callId, {
        pendingSession: (ghostId, pendingCallId) => dispatcher.pendingCallSessionIdFor(ghostId, pendingCallId),
        callInfo: pendingCallId => cards.inFlightCallInfoOf(pendingCallId),
      }),
    } } : {}),
    ...(options.cindyTextModels ? {
      embed: options.cindyTextModels.embed,
      evaluation: {
        service: options.cindyTextModels.evaluation,
        inflightLimit: options.cindyTextModels.embed.inflightLimit,
        sessionIdFor: (id: string, callId: string) => pluginTaskSourceSessionId(id, callId, {
          pendingSession: (ghostId, pendingCallId) => dispatcher.pendingCallSessionIdFor(ghostId, pendingCallId),
          callInfo: pendingCallId => cards.inFlightCallInfoOf(pendingCallId),
        }),
      },
    } : {}),
    ...(options.cindyVideos ? { videos: {
      ...options.cindyVideos,
      holdCall: (id: string, callId: string, budgetMs: number) => dispatcher.holdCall(id, callId, budgetMs),
      releaseCall: (id: string, callId: string) => dispatcher.releaseCall(id, callId),
    } } : {}),
    ...(options.cindyVideos?.mediaRequests ? { mediaRequests: options.cindyVideos.mediaRequests } : {}),
    ...(options.cindySearch ? { search: {
      ...options.cindySearch,
      claims: {
        claim: (...call: Parameters<GhostPipeDispatcher['claimPendingCall']>) => dispatcher.claimPendingCall(...call),
        settle: (...call: Parameters<GhostPipeDispatcher['settlePendingCallClaim']>) => dispatcher.settlePendingCallClaim(...call),
      },
      pendingCallSignal: (id: string, callId: string) => dispatcher.getPendingCallSignal(id, callId),
    } } : {}),
    log,
  });
  let taskExecution: HostPluginTaskExecutionPorts | undefined;
  let hasActivePanel: ((id: string) => boolean) | undefined;
  let pageViews: {
    resolve(pluginId: string, viewId: string): PluginPageBinding;
    active(id: string): boolean;
  } | undefined;
  let releaseTargetReview: (() => void) | undefined;
  let releaseReconnectLookup: (() => void) | undefined;
  const agentRequests = createHostPluginAgentRequests({
    onAccepted: (id, source) => recordPluginCall(id, 'interaction', source),
    getGhost: id => (current() ? getGhost(id) ?? null : null),
    userActions: cardDelivery.userActions,
    execution: () => taskExecution,
    ...(options.agentTaskHandoff ? { taskSessions: createHostPluginAgentTaskSessions({ handoff: options.agentTaskHandoff }) } : {}),
    getSession: id => (current() ? options.getSession(id) : undefined),
    modelRouteSources: options.modelRouteSources,
    callSession: (id, callId) => pluginTaskSourceSessionId(id, callId, {
      pendingSession: (ghostId, pendingCallId) => dispatcher.pendingCallSessionIdFor(ghostId, pendingCallId),
      callInfo: pendingCallId => cards.inFlightCallInfoOf(pendingCallId),
    }),
    holdCall: (id, callId, budgetMs) => dispatcher.holdCall(id, callId, budgetMs),
    releaseCall: (id, callId) => dispatcher.releaseCall(id, callId),
    log,
  });
  const taskOrigins = createPluginTaskOrigins();
  taskOrigins.reset(true);
  const pipeQueries = createHostPluginPipeQueries({
    taskOrigins,
    canRecover: () => canWritePluginProjection() && isHostWritable() && !options.maintenance?.closed,
    execution: () => taskExecution,
    taskControls: () => options.taskControls,
    taskWindow: () => options.pluginWindowPrompts?.taskFocus,
    imProjects: {
      projects: () => (getHostWorkspacePrefsStore().inspect().status === 'ready' ? getImProjectPorts() : null),
      t: authorization.i18n.t,
      confirm: (id, dialog, isCurrent) => {
        const ghost = getGhost(id);
        return ghost ? options.pluginWindowPrompts?.confirmInMainWindow(ghost, dialog, isCurrent) ?? Promise.resolve(null) : Promise.resolve(null);
      },
    },
    ...(options.deviceLink ? { remoteDevices: { link: options.deviceLink, canUseDeviceLink: () => getAppCapabilities().canUseDeviceLink } } : {}),
    modelRouteSources: options.modelRouteSources,
    ownerId: options.ownerId,
    ownerRoot: () => root(),
    getGhost,
    availableGhosts: () => (current() ? identityLookup.availableGhosts().map(withSuspension) : []),
    getSession: sessionId => options.getSession(sessionId),
    setSessionHidden: input => setSessionHidden(input),
    sendToPlugin: (id, payload) => {
      try {
        return sandbox.acceptGatewayDelivery(id, payload);
      } catch (error) {
        if (error instanceof Error && error.message === 'PLUGIN_PAGE_UNAVAILABLE') return false;
        throw error;
      }
    },
    interactions: () => options.pipeInteractions,
    invocations,
    confirmCompanionAllow: (id, prompt, isCurrent) => {
      if (!options.pluginWindowPrompts?.confirmCompanionAllow) throw Object.assign(new Error('HOST_NOT_READY'), { code: 'HOST_NOT_READY' });
      return options.pluginWindowPrompts.confirmCompanionAllow(id, prompt, isCurrent);
    },
    pageViews: () => (current() ? pageViews?.resolve : undefined),
    hostRequests: {
      media: type => (type === 'image' ? options.cindyImages : options.cindyVideos) ?? null,
      machineStatus: () => readLocalMachineStatusCore({ readRunningTasks: () => null }),
      warn: (message, meta) => log.warn(message, meta),
    },
    capabilityConsent: {
      owner: getActiveDataOwnerPushStamp,
      gate: () => pluginTaskApprovalGate(options.manager),
      canPrompt: id => options.pluginWindowPrompts?.canRequestTaskCapability?.(id) ?? false,
      prompt: (id, facts, isCurrent) => options.pluginWindowPrompts?.requestTaskCapability?.(id, facts, isCurrent) ?? Promise.resolve('withdrawn' as const),
      approve: (id, revision, isCurrent, capability) => options.manager.approveTaskCapability(id, revision, isCurrent, capability),
      approved: () => refreshRoster(() => {}),
    },
  });
  const changeChecks = createHostPluginChangeChecks({
    owner: () => {
      const stamp = getActiveDataOwnerPushStamp();
      return current() && !pausedReason() && !isAppSessionBoundaryPending() && matchesHostIpcOwnerStamp(runtimeOwner, stamp)
        ? stamp : null;
    },
    list: () => (current() ? identityLookup.availableGhosts().map(withSuspension) : []),
    isDbOwnerCurrent: () => getCurrentDbClientUserId() === options.ownerId,
    wake: async ghost => {
      assertPluginAvailable();
      return (await runtime.spawnForTool(ghost)).ok;
    },
    deliver: (id, payload) => sandbox.deliver(id, payload),
    readTool: (providerId, tool, args, signal) => dispatcher.callGhostTool({ ghostId: providerId, tool, args, signal, timeoutMs: 4_000, recordUsage: false }),
  });

  const documentFocus = new Map<string, string | null>();
  const noteDocumentFocus = (document: string, sessionId: string | null) => {
    if (!document || closed || !current()) return;
    documentFocus.delete(document);
    if (documentFocus.size >= 128) documentFocus.delete(documentFocus.keys().next().value!);
    documentFocus.set(document, sessionId);
  };
  const routineEvents = createHostPluginRoutineEvents({
    onAccepted: id => recordPluginCall(id, 'interaction', 'automatic'),
    getGhost: id => (current() ? getGhost(id) : null),
    isCurrent: ghost => isCurrent(ghost) && canStartResident(ghost),
    isRunning: id => runtimeProbe(id),
    deliver: (id, message) => sandbox.acceptGatewayDelivery(id, message),
    startResident: ghost => startResident(ghost),
  });
  const { encrypt, decrypt } = options.credentials;
  const automationAccount = options.automationAccount;
  const accessAutomationHost = automationAccount && createPluginAutomationHostAccess({
    account: automationAccount,
    confirm: (ghost, dialog, isCurrent) => options.pluginWindowPrompts?.confirmInMainWindow(ghost, dialog, isCurrent) ?? Promise.resolve(null),
    t: authorization.i18n.t,
  });
  const deviceSync = createHostPluginDeviceSync({
    ...(accessAutomationHost ? {
      automationHost: (ghost, key, choice, isCurrent) =>
        accessAutomationHost(ghost, key, choice, () => isCurrent() && canWritePluginProjection(), true),
    } : {}),
    scope: activeOwnerScopeKey,
    active: canWritePluginProjection,
    keyFile: () => root(DEVICE_SYNC_KEY_FILE_NAME),
    codec: encrypt && decrypt ? { encrypt: value => encrypt(value), decrypt: value => decrypt(value) } : null,
    getGhost: id => (canWritePluginProjection() ? getGhost(id) : null),
    listGhosts: () => (canWritePluginProjection()
      ? options.manager.list().map(ghost => getGhost(installedGhostStoragePart(ghost)) ?? { ...ghost, enabled: false }) : []),
    deliver: async (ghost, message, isCurrent) => {
      if (!isCurrent() || !canWritePluginProjection() || !(await runtime.spawnForTool(ghost)).ok) return false;
      return isCurrent() && canWritePluginProjection() && await sandbox.deliver(installedGhostStoragePart(ghost), message);
    },
    log,
  });
  const detachDeviceSync = attachHostPluginDeviceSync(deviceSync);
  const pluginPipe = createHostPluginPipeCore({
    ownerId: options.ownerId,
    signal: () => delivery.signal,
    isClosed: () => closed,
    maintenanceClosed: () => options.maintenance?.closed === true,
    pauseFailure: pluginPauseFailure,
    canWriteProjection: canWritePluginProjection,
    isWritable: isHostWritable,
    hasCardDeliveryReceiver: () => cardDelivery.hasReceiver(),
    flushCardWrites: id => {
      const jobs = id === undefined ? [...cardWriteJobs] : [...(cardWriteJobsByGhost.get(id) ?? [])];
      if (jobs.length === 0) return null;
      return Promise.allSettled(jobs).then(() => cards.flushWrites());
    },
    isCurrent,
    isAvailableForSession: id => current() && identityLookup.isGhostAvailableForActiveSession(id),
    admit: id => retirement.admit(id),
    getGhost,
    getHostToolGhost,
    receiveCardDelivery: (ghost, payload) => {
      const result = cardDelivery.receive(ghost, payload);
      if (result && (result as { ok?: unknown }).ok === true) {
        noteAutonomousActivity(installedGhostStoragePart(ghost));
      }
      return result;
    },
    executeCore: (id, payload, check) => {
      const result = pipe(id, payload, check);
      if (result !== undefined) noteAutonomousActivity(id);
      return result;
    },
    handleBrowserExtension: (id, payload) => {
      noteAutonomousActivity(id);
      return browserExtensions.handleRequest(id, payload);
    },
    handleEventVerdict: (id, payload) => {
      noteAutonomousActivity(id);
      taskPlugins.getGhostSubscriptionGateway().handleVerdict(id, payload);
    },
    mailCards: {
      restore: (id, payload, isMailCurrent) => {
        if (isMailCurrent()) noteAutonomousActivity(id);
        return mailCards.restore(id, payload, isMailCurrent);
      },
      handleRecords: (id, payload, isMailCurrent) => {
        if (isMailCurrent()) noteAutonomousActivity(id);
        return mailCards.handleRecords(id, payload, isMailCurrent);
      },
      handle: async (ghost, payload, isMailCurrent) => {
        const id = installedGhostStoragePart(ghost);
        if (isMailCurrent()) noteAutonomousActivity(id);
        const confirm = cardDelivery.captureMailUpdate(ghost, payload);
        const result = await mailCards.handle(id, payload, isMailCurrent);
        if (confirm && result.ok && isMailCurrent()) {
          await confirm().catch(() => log.warn('mail attachment confirmation read failed'));
        }
        return result;
      },
    },
    cards: {
      callInfoOf: callId => cards.callInfoOf(callId),
      reopenForTool: (sender, callId, sourceCallId, target) => cards.reopenForTool(sender, callId, sourceCallId, target),
      handleCardUpdate: (id, payload) => {
        const result = cards.handleCardUpdate(id, payload);
        if (!result || result.accepted) noteAutonomousActivity(id);
        return result;
      },
    },
    readCard: callId => activeOwnerScopeKey() === owner ? getGhostCard(callId) : Promise.resolve(null),
    boundCallSession: (id, callId) => dispatcher.pendingCallSessionIdFor(id, callId),
    getSession: sessionId => options.getSession(sessionId),
    readDbSessionRows: readSessionStateRows,
    isDbOwnerCurrent: () => getCurrentDbClientUserId() === options.ownerId,
    isBoundaryPending: isAppSessionBoundaryPending,
    queries: pipeQueries,
    appContext: options.appContext,
    hostCapabilities: options.hostCapabilities,
    hostVersion: options.hostVersion,
    hasScheduler: options.hasScheduler,
    hasModelRegistry: options.hasModelRegistry,
    catalogServicesForCapabilities: options.catalogServicesForCapabilities,
    pluginWindowPrompts: options.pluginWindowPrompts,
    windowOpens: options.pluginWindowPrompts?.windowOpens,
    pickDialogs: options.pluginWindowPrompts?.pickDialogs && {
      dialogs: options.pluginWindowPrompts.pickDialogs,
      call: {
        protectedRoot: options.profileDir,
        getMutationTarget: id => (current() ? revision(getGhost(id)) || null : null),
        getPendingCallSignal: (id, callId) => dispatcher.getPendingCallSignal(id, callId),
        holdCall: (id, callId, budgetMs) => dispatcher.holdCall(id, callId, budgetMs),
        releaseCall: (id, callId) => dispatcher.releaseCall(id, callId),
        depositDir: (id, dirAbs, expectedRealPath) => {
          const result = getDirDepositVault().deposit({
            ghostId: id,
            dirAbs,
            workdirAbs: null,
            userGranted: true,
            ...(expectedRealPath ? { expectedRealPath } : {}),
          });
          if (!result.ok && result.message === DIR_DEPOSIT_PATH_CHANGED_MESSAGE) {
            return { ...result, reason: 'PATH_CHANGED' as const };
          }
          return result;
        },
        discardDeposit: (id, token) => { getDirDepositVault().take(id, token); },
        recordPickedDir: recordGhostPickedDir,
        issueDirectory: (id, dirAbs, assertCurrent) => issueHostPickedDirectory(
          options.profileDir,
          id,
          dirAbs,
          assertCurrent,
          { skipSyncReverify: true },
        ),
      },
    },
    workspaceRequests: options.pluginWindowPrompts?.workspaceRequests && {
      requests: options.pluginWindowPrompts.workspaceRequests,
      call: {
        getMutationTarget: id => (current() ? revision(getGhost(id)) || null : null),
        callInfo: callId => (current() ? cards.inFlightCallInfoOf(callId) : null),
        captureSessionAuthorization: (sessionId, instanceId) => {
          const snapshot = current() ? resolveGhostFsSessionSnapshot(options.getSession, sessionId, instanceId) : null;
          return snapshot && !snapshot.planModeEnabled && snapshot.permissionMode !== 'plan' ? snapshot.isCurrent ?? null : null;
        },
        reviewPermissionAction: async (sessionId, instanceId, action) => {
          const session = current() ? options.getSession(sessionId) : undefined;
          if (!session || session.instanceId !== instanceId) {
            return { verdict: 'block', reason: 'The originating task instance is no longer active.' };
          }
          const decision = await session.reviewHostPermissionAction(action);
          return current() && options.getSession(sessionId) === session
            ? decision
            : { verdict: 'block', reason: 'The task instance changed during review.' };
        },
        requestConfirmation: (sessionId, payload) => {
          assertCurrent();
          return options.requestFileConfirmation(sessionId, payload);
        },
      },
    },
    cindyRequests,
    agentRequests,
    routineEvents,
    deviceSync,
    focusedSessionOf: document => (current() ? documentFocus.get(document) ?? null : null),
    nativeUi,
    changeChecks,
    handleNotify: (id, payload) => notify.handleNotify(id, payload),
    handleBadge: (id, payload) => badge.handleBadge(id, payload),
    replaceRecommendations: (id, items) => replaceGhostRecommendations(id, items),
    publishRecommendationsChanged: () => publish('ghosts:recommendations-changed', {}),
    track,
  });
  const sandbox: ReturnType<typeof createHeadlessPluginSandbox> = (options.createSandbox ?? createHeadlessPluginSandbox)({
    ...assets, executablePath: options.chromiumExecutable ?? assets.executablePath ?? undefined, ownerKey: () => owner,
    isCurrent: ghost => isCurrent(ghost), profileHoldMessage,
    maintenanceClosed: () => options.maintenance?.closed === true,
    log,
    ping: ghost => pluginPipe.ping(ghost),
    send: (ghost, payload) => pluginPipe.send(ghost, payload),
    pageHandler: (ghost, origin, pageCurrent) => createGhostPageHandler({ ghost, origin, isCurrent: () => !pausedReason() && pageCurrent(),
      ghostKvStore: { read: id => { guard(id)(); return kv.read(id); }, write: (id, value) => { guard(id)(); kv.write(id, value); authorization.changes.emit(id, { source: 'kv' }); },
        captureTarget: id => revision(getGhost(id)), isTargetCurrent: (id, target) => !pausedReason() && current() && target === revision(getGhost(id)) },
      ghostWakeHandler: async id => { assertPluginAvailable(); const item = getGhost(id); if (!item) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
        const spawned = await runtime.spawn(item); return { state: spawned.ok ? spawned.state : runtime.stateOf(id) }; },
      ghostAppContextProvider: options.appContext,
      ghostModelsHandler: input => handleGhostModelsRequest({ ...input, needs: () => getGhost(input.ghostId)?.manifest.models ?? null,
        store: models, onChanged: () => publish('ghosts:changed', { ghosts: projectGhostRoster(options.manager.list()) }) }),
      ghostHarnessesHandler: input => handleGhostHarnessesRequest({
        ...input,
        declared: () => { const item = getGhost(input.ghostId); return item ? item.manifest.harnesses : null; },
        store: harnesses,
        onChanged: () => reconcilePluginHarnesses(),
      }),
      ghostSecretsHandler: async input => {
        const item = getGhost(input.ghostId); if (!item) return { status: 404 };
        const declared = item.manifest.network?.secrets ?? [];
        return handleGhostSecretsRequest({ ...input, userSecretKeys: declared.filter(s => !['login-email', 'oauth', 'oidc-token'].includes(s.source ?? 'user')).map(s => s.key)
          .concat((item.manifest.node?.secretBindings ?? []).filter(s => !s.oauthSecret).map(s => s.key)),
          identitySecretKeys: declared.filter(s => s.source === 'login-email').map(s => s.key), getLoginEmail: options.getLoginEmail,
          managedSecretStates: declared.filter(s => s.source === 'oidc-token').map(s => ({ key: s.key,
            saved: isConnectionSecretReady(ghostSecretExplicitInjectHosts(s.inject), managedAudience(input.ghostId)) })),
          checkSecretKeys: declared.filter(s => s.check && (!s.source || s.source === 'user')).map(s => s.key),
          checkSecret: (key, value) => checkGhostSecret({ instanceKey: input.ghostId, secret: declared.find(s => s.key === key)!, value,
            isCurrent: input.isCurrent, fetch: hostOutbound.outboundFetch }),
          vault: { saved: secret.ghostSecretSaved, tail: secret.readGhostSecretTail,
            store: (id, key, value) => { const saved = secret.storeGhostSecret(id, key, value); if (saved) authorization.changed(id, 'secret', key); return saved; },
            remove: (id, key) => { secret.removeGhostSecret(id, key, { strict: true }); authorization.changed(id, 'secret', key); } }, log });
      },
      ghostOauthHandler: input => {
        const ghost = getGhost(input.ghostId); if (!ghost) return Promise.resolve({ status: 404 });
        return handleGhostOauthRequest({ ...input, manager: authorization.oauth,
          oauthSecrets: new Map((ghost.manifest.network?.secrets ?? []).flatMap(item => item.source === 'oauth' && item.oauth ? [[item.key, item.oauth]] : [])),
          networkHosts: ghost.manifest.network?.hosts, isTokenBrokerAuthorized: identity.brokerAuthorized,
          withMutationLock: authorization.withMutationLock,
          onChanged: key => authorization.changed(input.ghostId, 'oauth', key), log });
      },
      ghostConnectionsHandler: input => {
        const ghost = getGhost(input.ghostId); if (!ghost) return Promise.resolve({ status: 404 });
        return handleGhostConnectionsRequest({ ...input, manager: authorization.connections,
          decls: new Map((ghost.manifest.network?.connections ?? []).map(decl => [decl.key,
            { label: decl.label, maxConnections: decl.maxConnections ?? 8 }])),
          confirmAddHost: async (label, host) => options.confirmConnectionHost?.(input.ghostId, label, host) ?? false,
          onChanged: key => authorization.changed(input.ghostId, 'connection', key), log });
      },
      ghostModelPickerProvider: options.pluginWindowPrompts
        ? (id, pickerOptions, pageCurrent, pageSignal) => options.pluginWindowPrompts!.handleModelPickerRequest(
            id, pickerOptions, () => !pausedReason() && pageCurrent(), pageSignal)
        : null,
      ghostAgentModelsProvider: null, ghostModelPreferencesProvider: null, ghostMediaModelsProvider: null,
      serveGhostMedia: (id, file, range) => files.read(id, `cindy-media://blobs/${file}`, new Request(origin, { headers: range ? { range } : {} })),
      serveGhostLibraryFile: (id, file, range) => files.read(id, `library:${file}`, new Request(origin, { headers: range ? { range } : {} })),
      serveGhostGallery: async id => {
        const items = await ledger.listGhostGallery(id); guard(id)();
        return Response.json(items.map(item => ({ src: `${origin}/media/${item.hash}${item.ext}`, caption: item.label ?? '' })),
          { headers: { 'Cache-Control': 'no-cache' } });
      }, log,
    }),
  });
  const runtime: GhostRuntime = new GhostRuntime({ adapter: {
    create: ghost => sandbox.adapter.create(cardDelivery.starting(ghost)),
  }, log,
    isInstallCurrent: isCurrent,
    startBlockedReason: id => {
      if (options.maintenance?.closed) return maintenanceRetryMessage;
      return profileHoldMessage() ?? chromiumFailure?.message ?? retirement.admit(id);
    },
    onStateChanged: (id, state) => {
      cardDelivery.stateChanged(id, state);
      if (state !== 'running' && state !== 'starting') {
        changeChecks.cancelFor(id);
        pipeQueries.cancelMediaPreferences(id);
        disposeRuntimeHostServices(id);
      }
      routineEvents.stateChanged(id, state);
      dispatcher?.onRuntimeState(id, state); publish('ghosts:runtime-changed', { states: runtime.listStates() });
      invocations.runtimeState(id, state);
    } });
  const runtimeProbe = (id: string) => {
    if (!current()) return false;
    const state = runtime.stateOf(id);
    return state === 'running' || state === 'starting';
  };
  activeRuntimeProbe = runtimeProbe;
  setPluginRuntimeProbe(runtimeProbe);
  const withSuspension = (ghost: InstalledGhost) =>
    suspended.has(installedGhostStoragePart(ghost)) ? { ...ghost, enabled: false } : ghost;
  const refreshRuntimePluginDefaults = () => {
    try {
      setRuntimePluginDefaultsFrom((current() ? identityLookup.availableGhosts() : []).map(withSuspension));
    } catch { }
  };
  const stampCurrent: RuntimePluginHostPorts['isGhostOwnerStampCurrent'] = stamp => {
    if (!current() || !stamp) return false;
    return matchesHostIpcOwnerStamp(stamp, getActiveDataOwnerPushStamp());
  };
  const taskPlugins = createRuntimePluginHost({
    getGhostRuntime: () => runtime,
    isRunningInstall: ghost => runtime.isRunningInstall(ghost)
      && identityLookup.isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)),
    availableGhosts: () => current() ? identityLookup.availableGhosts().map(withSuspension) : [],
    listGhostNotificationCandidates: () => track(listAvailableGhostsFrom(() => listInstalledGhostsForOwner(listingScope,
      () => ({ listAsync: () => options.manager.listNotificationCandidatesAsync() })))).then(items => items.map(withSuspension)),
    findGhostNotificationTarget: id => {
      if (!current()) return null;
      const ghost = options.manager.findInstalledInstance(id);
      return ghost && identityLookup.isGhostAvailableForActiveSession(id) ? withSuspension(ghost) : null;
    },
    findGhostForInstanceId: (id, namespace) => {
      const ghost = current() ? findGhostForInstanceIdIn(identityLookup, id, namespace) : null;
      return ghost ? withSuspension(ghost) : null;
    },
    sendToGhostLogic: sandbox.acceptGatewayDelivery,
    onHookDelivered: (id, source) => recordPluginCall(id, 'control-point', source),
    hookDeliveryPauseSignal: () => (desktopPause ?? restoring)?.signal ?? delivery.signal,
    ghostOwnerScope: { ...listingScope, onInvalidated: id => runtime.stop(id) },
    getGhostOwnerPushStamp: () => runtimeOwner,
    isGhostOwnerStampCurrent: stampCurrent,
    broadcastGhostWindowPush: (channel, payload, stamp) => {
      publish(channel, payload, stamp);
    },
    warmNodeWorker: ghost => node.warmOnDemand(ghost),
    modelRouteSources: options.modelRouteSources,
    log,
  });
  const taskEvents = createHostPluginEvents({
    taskPlugins, ownerScope: listingScope, log,
    ownerStamp: () => current() ? getActiveDataOwnerPushStamp() : undefined,
    plugins: () => identityLookup.availableGhosts(), tracksActivity: options.ownerId === LOCAL_DATA_OWNER_ID,
  });
  const replyFinished = createHostAssistantReplies({
    taskPlugins, track, saveCard: row => persistCardWith(row, () => upsertReplyCard(row)), publish: options.publish, log,
    plugins: () => current() ? identityLookup.availableGhosts().map(withSuspension) : [],
    deliverySignal: () => (desktopPause ?? restoring)?.signal ?? delivery.signal,
    assertWritable() {
      if (!canWritePluginProjection()) throw new Error('PLUGIN_REPLY_WRITE_BLOCKED');
      options.assertWritable?.();
    },
  });
  refreshRuntimePluginDefaults();
  class HostGhostPipeDispatcher extends GhostPipeDispatcher {
    readonly isSessionCardActionBusy?: (sessionId: string) => boolean = cardDelivery.sessionBusy;
    override async callGhostTool(request: Parameters<GhostPipeDispatcher['callGhostTool']>[0]) {
      if (options.maintenance?.closed) {
        return { ok: false as const, errorCode: 'PRECONDITION_FAILED', message: maintenanceRetryMessage };
      }
      const refusal = pluginPauseFailure();
      if (refusal) return refusal;
      const signal = delivery.signal;
      const result = await super.callGhostTool(request);
      return !result.ok && signal.aborted && current() ? unknownDelivery : result;
    }
  }
  function captureReceiptWriter() {
    const signal = delivery.signal;
    const check = () => {
      if (signal.aborted || !canWritePluginProjection() || options.maintenance?.closed ||
          getCurrentDbClientSnapshot()?.userId !== options.ownerId) throw new Error('PLUGIN_RECEIPT_WRITE_BLOCKED');
      options.assertWritable?.();
    };
    return check;
  }
  function initializeReceiptGeneration() {
    if (canWritePluginProjection() && !options.maintenance?.closed &&
        getCurrentDbClientSnapshot()?.userId === options.ownerId && isHostWritable()) {
      initializeCallStore(captureReceiptWriter(), delivery.signal);
    }
  }
  initializeReceiptGeneration();
  const dispatcher: HostGhostPipeDispatcher = new HostGhostPipeDispatcher({ getGhost, runtimeStateOf: id => runtime.stateOf(id),
    records: () => {
      const check = captureReceiptWriter();
      check();
      initializeCallStore(check, delivery.signal);
      const store = currentCallStore();
      return { register: data => store.register(data, check) };
    },
    spawn: ghost => runtime.spawnForTool(ghost), ownerScope, onActivity: noteInteractiveActivity, log,
    prepareUsage: invocations.prepareTool,
    sendToGhost(id, payload, tracked) {
      if (payload.type === 'tool-call') taskOrigins.sent(dispatcher, id, payload.callId);
      return sandbox.deliver(id, payload, {failOnUncertain:tracked});
    },
  });
  configurePluginHarnessRegistry({
    listGhosts: () => (current() ? identityLookup.availableGhosts().map(withSuspension) : []),
    isAvailable: id => current() && identityLookup.isGhostAvailableForActiveSession(id) && !suspended.has(id),
    readAvailability: id => (current() ? harnesses.read(id) : {}),
    uiLocale: () => {
      const result = options.appContext();
      const ctx = result.ok ? (result.context as { uiLocale?: string; locale?: string }) : undefined;
      return ctx?.uiLocale ?? ctx?.locale ?? 'en';
    },
    spawn: async (ghostId, harnessId, spawnOptions) => {
      assertPluginAvailable();
      options.maintenance?.assertAccepting();
      return node.spawnHarness(ghostId, harnessId, spawnOptions);
    },
    requestRefresh: ghostId => {
      if (!current() || pausedReason() || options.maintenance?.closed) return false;
      try { return sandbox.acceptGatewayDelivery(ghostId, { type: 'harnesses-refresh-requested' }); }
      catch { return false; }
    },
    readUsage: async (ghostId, harnessId, accountDir) => {
      if (!current() || pausedReason() || options.maintenance?.closed) return null;
      const response = await node.handleRequest(ghostId, {
        type: 'node-request', method: 'usage',
        params: { harnessId, ...(accountDir !== undefined ? { accountDir } : {}) },
        timeoutMs: 26_000,
      });
      if (!current()) return null;
      if (response.ok) return response.result;
      switch (response.errorCode) {
        case 'TIMEOUT':
        case 'RATE_LIMITED':
        case 'PROCESS_START_FAILED':
        case 'PROCESS_EXITED':
        case 'PROTOCOL_ERROR':
        case 'INTERNAL':
          return PLUGIN_USAGE_WORKER_FAILURE;
        default:
          return null;
      }
    },
    callAccount: async (ghostId, method, params, timing) => {
      if (!current() || pausedReason() || options.maintenance?.closed) return null;
      const response = await node.handleRequest(ghostId, {
        type: 'node-request', method, params, ...timing,
      });
      if (!current()) return null;
      if (response.ok) return response.result;
      if (method === 'accountLogin' && response.errorCode === 'TIMEOUT') return { ok: false, error: 'timeout' };
      return null;
    },
    accountRoot: (ghostId, harnessId) => (current() ? pluginEngineAccountRoot(ghostId, harnessId) : null),
    ownerScopeKey: activeOwnerScopeKey,
    usagePersistence: createPluginHarnessUsagePersistence(() => current() && !pausedReason()),
    log,
  });
  function canStartResident(ghost: InstalledGhost): boolean {
    return !pausedReason() && !options.maintenance?.closed && isCurrent(ghost)
      && identityLookup.isGhostAvailableForActiveSession(installedGhostStoragePart(ghost));
  }
  function startResident(ghost: InstalledGhost) {
    const storagePart = installedGhostStoragePart(ghost);
    if (canStartResident(ghost)) {
      node.resumeHarnesses(storagePart);
    }
    spawnResidentGhost(ghost, {
      isAvailable: () => canStartResident(ghost),
      eventSubscribed: routineEvents.isSubscribed(storagePart),
      startNode: item => track(node.startResident(item)),
      spawnBrowser: item => track(runtime.spawn(item)),
      warn: (message, fields) => log.warn(message, fields),
    });
  }
  const canSweepRevokedUnread = () =>
    canWritePluginProjection() &&
    matchesHostIpcOwnerStamp(runtimeOwner, getActiveDataOwnerPushStamp());
  function sweepRevokedUnread(ghosts: readonly InstalledGhost[], isolated?: ReadonlySet<string>): void {
    if (!canSweepRevokedUnread()) return;
    if (options.manager.hasPendingMutationRecovery?.()) return;
    let entries;
    try {
      entries = loadGhostUnread();
    } catch (error) {
      log.warn('ghost unread sweep read failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const id of selectRevokedGhostUnreadIds(entries, ghosts, true)) {
      if (!canSweepRevokedUnread()) return;
      if (isolated?.has(id)) continue;
      badge.forget(id);
      try {
        if (clearGhostUnread(id) !== null) {
          publish('ghosts:badge', { ghostId: id, unread: false });
        }
      } catch (error) {
        log.warn('ghost unread revoke failed', {
          ghostId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  function isPluginBusy(id: string): boolean {
    return retirement.hasOperations(id) || pluginPipe.isBusy(id)
      || taskPlugins.getGhostSubscriptionGateway().hasPendingHook(id)
      || options.hasPendingFileConfirmation?.(id) === true
      || authorization.bridge.hasPendingForGhost(id)
      || hasActivePanel?.(id) === true
      || pageViews?.active(id) === true
      || options.pluginWindowPrompts?.liveScreens?.busy(id) === true
      || cardDelivery.busy(id) || dispatcher.hasPendingCallsFor(id)
      || countRunningPluginEngineTurns(id) > 0
      || node.hasPendingRequestsFor(id)
      || network.hasInFlightRequests(id)
      || fsSlot.hasInFlightRequests(id)
      || handoff.isBusy(id)
      || agentRequests.busy(id)
      || (hostToolsInFlight.get(id) ?? 0) > 0;
  }
  function shouldDeferRestart(id: string): boolean {
    const next = getGhost(id);
    return !!next && next.approval.state === 'approved' && canStartResident(next)
      && node.stateOf(id) === 'running' && runtime.stateOf(id) === 'off'
      && isPluginBusy(id);
  }
  function syncDeferredRestartCheck(): void {
    if (deferredRestarts.size === 0) {
      stopDeferredRestartCheck?.();
      stopDeferredRestartCheck = null;
      return;
    }
    stopDeferredRestartCheck ??= (options.scheduleDeferredRestartCheck ?? scheduleDeferredRestartCheckEvery)(() => {
      if (options.maintenance?.closed || deferredRestartQueued || [...deferredRestarts].every(id => shouldDeferRestart(id))) return;
      deferredRestartQueued = true;
      void reconcile()
        .catch(error => log.warn('plugin restart after busy deferral failed', { error: String(error) }))
        .finally(() => { deferredRestartQueued = false; });
    });
  }
  function clearDeferredRestarts(): void {
    deferredRestarts.clear();
    syncDeferredRestartCheck();
  }
  async function reconcileInstalled(snapshot?: NonNullable<ReturnType<GhostManager['captureSettledRoster']>>) {
    assertCurrent();
    if (desktopPause) return;
    const ghosts = snapshot?.ghosts ?? await options.manager.listAsync(); assertCurrent();
    if (desktopPause) return;
    if (snapshot && !snapshot.current()) return;
    const approvals = summarizeLegacyPluginApprovals(ghosts);
    if (legacyApprovals === null) log.info('legacy plugin approval census: %j', approvals);
    legacyApprovals = approvals;
    sweepRevokedUnread(ghosts, snapshot?.isolated);
    const effectiveGhosts = snapshot ? ghosts.map(withSuspension) : ghosts.map(ghost => getGhost(installedGhostStoragePart(ghost)) ?? { ...ghost, enabled: false });
    const versions = snapshot && new Map(effectiveGhosts.map(ghost => [installedGhostStoragePart(ghost), revision(ghost)]));
    browserExtensions.reconcile(effectiveGhosts);
    reconcilePluginHarnesses(effectiveGhosts);
    pipeQueries.revalidate();
    for (const [id, previous] of known) {
      if (desktopPause) return;
      if (snapshot?.isolated.has(id)) {
        deferredRestarts.delete(id);
        continue;
      }
      const nextRevision = versions ? versions.get(id) ?? '' : revision(getGhost(id));
      if (previous === nextRevision) {
        deferredRestarts.delete(id);
        continue;
      }
      if (shouldDeferRestart(id)) {
        if (!deferredRestarts.has(id)) log.info('plugin restart deferred while busy', { id });
        deferredRestarts.add(id);
        continue;
      }
      if (snapshot && !snapshot.current()) return;
      deferredRestarts.delete(id);
      authorization.changes.emit(id, { source: 'manifest' });
      taskPlugins.dropGhost(id); runtime.stop(id); await retirement.retire(id); await node.stopAndWait(id); await library.disposeGhost(id); known.delete(id);
      assertCurrent();
    }
    syncDeferredRestartCheck();
    if (snapshot && !snapshot.current()) return;
    await sandbox.revokeStale();
    assertCurrent();
    if (snapshot && !snapshot.current()) return;
    for (const ghost of ghosts) {
      const id = installedGhostStoragePart(ghost);
      if (desktopPause) return;
      if (deferredRestarts.has(id)) continue;
      if (!known.has(id)) {
        await authorization.reconcile(ghost);
        if (snapshot && !snapshot.current()) return;
      }
      assertCurrent(); known.set(id, revision(ghost));
      if (!restoring) startResident(ghost);
    }
    return ghosts;
  }
  function reconcile() {
    reconciliationInFlight += 1;
    const next = reconciliation.then(async () => {
      if (canWritePluginProjection()) {
        try { await identity.recoverMarketLedger(); }
        catch (error) { log.warn('market ledger recovery deferred', { error: String(error) }); }
      }
      return reconcileInstalled();
    }).then(() => {}).finally(() => {
      reconciliationInFlight -= 1;
    });
    reconciliation = next.catch(() => {});
    return next;
  }
  function reconcileRoster(admitted: () => boolean) {
    reconciliationInFlight += 1;
    const next = reconciliation.then(async () => {
      if (!admitted()) return;
      const snapshot = options.manager.captureSettledRoster();
      if (!snapshot) return;
      const current = () => admitted() && snapshot.current();
      const ghosts = await reconcileInstalled({ ...snapshot, current });
      if (current()) return ghosts;
    }).finally(() => {
      reconciliationInFlight -= 1;
    });
    reconciliation = next.then(() => {}, () => {});
    return next;
  }
  async function cleanPausedPlugins(jobs: CleanupJob[]): Promise<CleanupJob[]> {
    const results = await Promise.all(jobs.map(async job => {
      try {
        await job.run();
        return null;
      } catch (error) {
        log.warn('paused plugin cleanup failed', {
          id: job.id, kind: job.kind, error: error instanceof Error ? error.message : String(error),
        });
        return job;
      }
    }));
    return results.filter(job => job !== null);
  }
  function pauseForDesktop(reason: ProfileHold): void {
    if (closed) return;
    if (desktopPause) {
      desktopPause.reason = reason;
      return;
    }
    const ids = new Set([...known.keys(), ...Object.keys(runtime.listStates())]);
    const pause = { reason, signal: delivery.signal, cleanup: Promise.resolve<CleanupJob[]>([]), resuming: false };
    desktopPause = pause;
    options.cindyVideos?.settlement.stop();
    invocations.invalidateReporting();
    taskOrigins.reset(false);
    track(marketInstalls.clear());
    clearDeferredRestarts();
    changeChecks.dispose();
    pluginPipe.pause();
    deviceSync.refresh();
    delivery.abort();
    options.pluginWindowPrompts?.invalidateAll();
    for (const id of ids) runtime.stop(id);
    download.abortAll();
    pause.cleanup = cleanPausedPlugins([
      { id: 'profile', kind: 'retirement', run: () => retirement.retireAllForAccountBoundary() },
      { id: 'sandbox', kind: 'sandbox', run: async () => {
        await sandbox.revokeStale();
        if (!await pluginPipe.drain(undefined, 3_000)) throw new Error('PLUGIN_PIPE_DRAIN_TIMEOUT');
      } },
      ...[...ids].map(id => ({ id, kind: 'node' as const, run: () => node.stopAndWait(id) })),
      ...[...ids].map(id => ({ id, kind: 'library' as const, run: () => library.disposeGhost(id) })),
    ]);
    track(pause.cleanup);
  }
  async function resumeAfterDesktop(): Promise<boolean> {
    const pause = desktopPause;
    const canResume = () => current() && !profileLeaseHeld();
    if (!pause || pause.resuming || !canResume()) return false;
    pause.resuming = true;
    try {
      const failed = await pause.cleanup;
      if (!canResume()) return false;
      if (failed.length) {
        pause.cleanup = track(cleanPausedPlugins(failed));
        if ((await pause.cleanup).length) {
          if (canResume()) pause.reason = releaseFailure();
          return false;
        }
        if (!canResume()) return false;
      }
      delivery = newDeliveryController();
      const resumedSignal = delivery.signal;
      restoring = pause;
      desktopPause = null;
      try {
        if (options.manager.hasPendingMutationRecovery()) {
          await uninstallRecovery.run(pause, () => options.manager.retryInterruptedMutationsAfterDbReady());
          assertCurrent();
          if (options.manager.hasPendingMutationRecovery()) {
            log.warn('some plugin mutations remain isolated after recovery');
          }
        }
        await reconcile();
        await installationChanges.catch(() => {});
        try {
          await flushDeferredUninstallCleanup(pause);
        } catch (error) {
          log.warn('plugin deferred post-uninstall cleanup failed', { error: String(error) });
        }
        const ghosts = await options.manager.listAsync();
        if (resumedSignal.aborted) return false;
        if (!canResume()) {
          pauseForDesktop(pause.reason);
          return false;
        }
        restoring = null;
        initializeReceiptGeneration();
        taskOrigins.reset(true);
        options.cindyVideos?.settlement.start();
        pipeQueries.resume();
        deviceSync.refresh();
        for (const push of recoveryCleanupPushes.splice(0)) {
          if (!isInstanceInstalled(push.id)) publish(push.channel, push.payload);
        }
        sweepRevokedUnread(ghosts);
        for (const ghost of ghosts) {
          if (known.get(installedGhostStoragePart(ghost)) === revision(ghost)) startResident(ghost);
        }
        publish('ghosts:changed', { ghosts: projectGhostRoster(ghosts) });
        refreshRuntimePluginDefaults();
        publish('ghosts:runtime-changed', { states: runtime.listStates() });
        for (const listener of [...resumeListeners]) {
          try { listener(); } catch {}
        }
        return true;
      } catch (error) {
        if (current() && !resumedSignal.aborted) pauseForDesktop(releaseFailure());
        throw error;
      }
    } finally {
      if (restoring === pause) restoring = null;
      pause.resuming = false;
    }
  }
  const setSessionHidden = createSetSessionHidden((sessionId, hidden, time, status) => {
    if (!hidden) options.onTaskRevealed?.(sessionId, time, status);
  });
  function captureManagementMutation() {
    const check = () => { assertPluginAvailable(); options.maintenance?.assertAccepting(); options.assertWritable?.(); };
    check();
    const signal = delivery.signal;
    return () => {
      check();
      if (signal.aborted) throwIpcError('PRECONDITION_FAILED', 'Plugin management authorization expired');
    };
  }
  function scheduleInstallationChange<T>(run: () => Promise<T>) {
    installationChangesInFlight += 1;
    const next = installationChanges.then(run).finally(() => {
      installationChangesInFlight -= 1;
    });
    installationChanges = next.catch(() => {});
    return next;
  }
  async function stopInstallation(key: string, reason?: 'plugin-update') {
    for (const check of activeControlChecks) {
      if (check.key === key) activeControlChecks.delete(check);
    }
    suspended.add(key);
    deviceSync.invalidate(key);
    cardDelivery.retire(key);
    agentRequests.invalidatePlugin(key);
    await retirement.retire(key, reason);
    taskPlugins.dropGhost(key);
    network.disposeGhost(key);
    const effectiveGhosts = options.manager.list().map(ghost => getGhost(installedGhostStoragePart(ghost)) ?? { ...ghost, enabled: false });
    browserExtensions.reconcile(effectiveGhosts);
    reconcilePluginHarnesses(effectiveGhosts);
    runtime.stop(key);
    await node.stopAndWait(key, reason);
    await library.disposeGhost(key);
    await sandbox.revokeStale();
    await pluginPipe.drain(key);
  }
  async function restoreAfterRejectedChange(id: string) {
    if (!current() || pausedReason() || options.isProfileHeld?.()) return;
    const ghost = findGhost(id);
    if (!ghost?.enabled || ghost.approval.state !== 'approved') return;
    suspended.delete(id);
    runtime.resetFuse(id);
    await reconcile().catch(() => log.warn('plugin runtime recovery after rejected management change failed'));
  }
  async function setEnabled(id: string, enabled: boolean, approval?: string, checkPeer?: () => void) {
    const available = captureManagementMutation();
    const check = () => { available(); checkPeer?.(); };
    return scheduleInstallationChange(async () => {
      let stopped: string | undefined;
      let targetStoragePart: string | undefined;
      let committed = false;
      try {
        return await setPluginEnabled({
          find: findGhost, requireAvailable: assertPluginAvailable,
          notFound: message => { throw new Error(message); },
          acquire: key => { targetStoragePart = key; check(); return mutation.acquire(); },
          stop: async key => { stopped = key; await stopInstallation(key); },
          persist: async (relId, next, token, check) => {
            const result = await options.manager.setEnabled(relId, next, token, check);
            if ('rejection' in result) {
              if (checkPeer) throwHostPluginMutationError(result.rejection);
              throw new Error(`PLUGIN_ENABLE_REJECTED: ${result.rejection.code}`);
            }
            committed = true;
          },
          start: key => { suspended.delete(key); runtime.resetFuse(key); },
          didChange: async (_targetId, nextEnabled) => {
            pauseForHeldLease();
            if (targetStoragePart && canWritePluginProjection()) {
              if (!nextEnabled) {
                badge.forget(targetStoragePart);
                publish('ghosts:badge', { ghostId: targetStoragePart, unread: false });
              } else {
                const target = getGhost(targetStoragePart);
                if (isGhostUnreadProjectable(target)) {
                  try {
                    const entry = readGhostUnread(targetStoragePart);
                    if (entry) {
                      publish('ghosts:badge', { ...entry, unread: true });
                    }
                  } catch (error) {
                    log.warn('ghost unread resume failed', {
                      ghostId: targetStoragePart,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                } else if (target && !ghostDeclaresBadge(target)) {
                  badge.forget(targetStoragePart);
                  try {
                    if (clearGhostUnread(targetStoragePart) !== null)
                      publish('ghosts:badge', { ghostId: targetStoragePart, unread: false });
                  } catch (error) {
                    log.warn('ghost unread revoke failed', {
                      ghostId: targetStoragePart,
                      error: error instanceof Error ? error.message : String(error),
                    });
                  }
                }
              }
            }
            try { await reconcile(); }
            catch (error) {
              if (!checkPeer) throw error;
              log.warn('plugin runtime reconciliation after enable change failed');
            }
          },
        }, id, enabled, approval, check);
      } finally {
        if (stopped && !committed) await restoreAfterRejectedChange(stopped);
      }
    });
  }
  interface DeferredUninstallEntry {
    ghostId: string;
    generation: number;
    steps: readonly PostUninstallStep[];
  }
  const deferredUninstallCleanup = new Map<string, DeferredUninstallEntry>();
  const recoveryCleanupPushes: Array<{ id: string; channel: string; payload: unknown }> = [];
  const isInstanceInstalled = (id: string) =>
    options.manager.findInstalledInstance?.(id) != null ||
    options.manager.list().some(ghost => installedGhostStoragePart(ghost) === id);
  const publishUninstallStep = (id: string, channel: string, payload: unknown) => {
    if (restoring) {
      recoveryCleanupPushes.push({ id, channel, payload });
      return;
    }
    publish(channel, payload);
  };
  async function settleUninstallCleanup(id: string, entry: DeferredUninstallEntry, recoveryPause?: Pause): Promise<number> {
    const canContinueInPhase = () => !desktopPause && restoring === (recoveryPause ?? null);
    let steps = entry.steps;
    for (;;) {
      let leaseInterrupted = false;
      const assertStepCurrent = () => {
        if (!current() || getActiveAppSession().generation !== entry.generation) {
          throw new PostUninstallSupersededError('PLUGIN_OWNER_CHANGED');
        }
        if (deferredUninstallCleanup.get(id) !== entry) {
          throw new PostUninstallSupersededError('PLUGIN_UNINSTALL_SUPERSEDED');
        }
        if (isInstanceInstalled(id)) {
          throw new PostUninstallSupersededError('PLUGIN_REINSTALLED');
        }
        leaseInterrupted ||= profileLeaseHeld();
        if (leaseInterrupted || !canContinueInPhase()) throw holdError(pausedReason() ?? profileLeaseHoldReason);
      };
      const outcome = await runPostUninstallSteps(steps, { assertCurrent: assertStepCurrent, log });
      if (deferredUninstallCleanup.get(id) !== entry) return 0;
      if (outcome.superseded || !outcome.pending.length) {
        deferredUninstallCleanup.delete(id);
        return 0;
      }
      if (leaseInterrupted && !profileLeaseHeld() && canContinueInPhase()) {
        steps = outcome.pending;
        continue;
      }
      deferredUninstallCleanup.set(id, { ...entry, steps: outcome.pending });
      if (leaseInterrupted) pauseForHeldLease();
      return outcome.pending.length;
    }
  }
  function uninstallCleanupSteps(id: string, name: string): PostUninstallStep[] {
    return [
      { name: 'deposit-ledger', run: () => ledger.removeRefs({ refKind: 'ghost-deposit', refId: id }) },
      { name: 'recent-usage', run: (assertStepCurrent) => {
          assertStepCurrent();
          const ids = forgetGhostRecentUsage(id);
          publishUninstallStep(id, 'ghosts:recent-usage-changed', { ids });
        } },
      { name: 'recommendations', run: (assertStepCurrent) => {
          assertStepCurrent();
          forgetGhostRecommendations(id);
          publishUninstallStep(id, 'ghosts:recommendations-changed', {});
        } },
      { name: 'unread', run: (assertStepCurrent) => {
          assertStepCurrent();
          badge.forget(id);
          if (clearGhostUnread(id) !== null) publishUninstallStep(id, 'ghosts:badge', { ghostId: id, unread: false });
        } },
      { name: 'library-orphan', run: async (assertStepCurrent) => {
          const vault = new LibraryVault({ rootDir: () => root('libraries', id), ghostId: id, log });
          const failure = await vault.markExistingOrphaned(name, { assertCurrent: assertStepCurrent });
          if (failure) log.warn('plugin library orphan marker unavailable', { id, errorCode: failure.errorCode });
        } },
    ];
  }
  async function runUninstallCleanup(
    id: string, ghostId: string, name: string, generation: number,
  ): Promise<void> {
    const entry = { ghostId, generation, steps: uninstallCleanupSteps(id, name) };
    deferredUninstallCleanup.set(id, entry);
    const pending = await settleUninstallCleanup(id, entry);
    if (pending) {
      log.warn('plugin post-uninstall cleanup deferred until resume', { id, pending });
      if (canWritePluginProjection()) {
        void flushDeferredUninstallCleanup().catch(error => {
          log.warn('plugin deferred post-uninstall cleanup failed', { error: String(error) });
        });
      }
    }
  }
  async function flushDeferredUninstallCleanup(recoveryPause?: Pause): Promise<void> {
    for (const [id, entry] of [...deferredUninstallCleanup]) {
      await scheduleInstallationChange(() => withGhostInstallLock(entry.ghostId, async () => {
        if (deferredUninstallCleanup.get(id) !== entry) return;
        await settleUninstallCleanup(id, entry, recoveryPause);
      }));
    }
  }
  function requireInstallation(id: string, approval: string, fingerprint?: string, lockedTargetDir?: string) {
    const ghost = lockedTargetDir === undefined ? findGhost(id) : current()
      ? findInstalledGhostByInstanceId(options.manager.readUninstallRoster() ?? [], id) : undefined;
    if (!ghost || installedGhostStoragePart(ghost) !== id ||
        (lockedTargetDir !== undefined && ghost.dir !== lockedTargetDir) ||
        !matchesGhostUninstallApproval(ghost.approval, approval, fingerprint))
      throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
    return ghost;
  }
  async function uninstall(id: string, approval: string, checkPeer: () => void, fingerprint?: string,
    confirmedMarketRemoval?: NonNullable<ReturnType<typeof identity.prepareLocalUninstall>>) {
    const available = captureManagementMutation();
    const generation = getActiveAppSession().generation;
    const check = () => { checkPeer(); available(); };
    const ghost = requireInstallation(id, approval, fingerprint);
    await scheduleInstallationChange(() => withGhostInstallLock(ghost.manifest.id, async () => {
      check();
      const target = requireInstallation(id, approval, fingerprint);
      const release = mutation.acquire();
      let stopped = false;
      let committed = false;
      let removalFailure: { error: unknown } | undefined;
      try {
        await options.manager.runExclusiveMutation(async manager => {
          check();
          if (requireInstallation(id, approval, fingerprint).dir !== target.dir)
            throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
          const remove = async (commitMarketRemoval?: () => void) => {
            const checkTarget = () => {
              check();
              requireInstallation(id, approval, fingerprint, target.dir);
            };
            const logicalPart = pluginStoragePart({ namespace: target.namespace ?? null, ghostId: target.manifest.id });
            await revokeForgeInstallAutoConsentForUninstall(id, logicalPart, checkTarget);
            checkTarget();
            stopped = true;
            await stopInstallation(id);
            check();
            const db = getDbClient();
            await revealAllPluginHiddenTasks(db, id, sessionId =>
              setSessionHidden({ sessionId, db, hidden: false, assertCurrent: check }));
            check();
            await revokePluginTaskOwnership(db, id);
            const result = await manager.uninstall(installedGhostPhysicalRelId(target), {
              notify: false, cleanupPrivateState: true, assertCurrent: check, confirmedPackage: { approval, fingerprint, assertCurrent: check },
            });
            if ('rejection' in result) throwHostPluginMutationError(result.rejection);
            committed = true;
            suspended.delete(id);
            commitMarketRemoval?.();
          };
          try {
            await options.manager.withInstallApprovalLock(installedGhostPhysicalRelId(target), async () => {
              check();
              requireInstallation(id, approval, fingerprint, target.dir);
              const withMarketRemoval = confirmedMarketRemoval ?? identity.prepareLocalUninstall(target, options.ownerId);
              return withMarketRemoval ? withMarketRemoval(check, remove) : remove();
            });
          } catch (error) {
            removalFailure = { error };
          }
          if (committed) {
            try { options.manager.notifyRosterChanged(); }
            catch (error) {
              if (!removalFailure) throw error;
              log.warn('plugin roster notification failed after uninstall', { id });
            }
          }
          if (removalFailure) throw removalFailure.error;
        });
      } catch (error) {
        removalFailure ??= { error };
        throw removalFailure.error;
      } finally {
        try {
          if (committed) await runUninstallCleanup(id, target.manifest.id, target.manifest.name, generation);
          else if (stopped) await restoreAfterRejectedChange(id);
        } catch (error) {
          if (!removalFailure) throw error;
          log.warn('plugin uninstall cleanup failed after removal error', { id });
        } finally { release(); }
      }
    }));
  }
  const prepareAgentPluginUninstall = createAgentPluginUninstallPreparer(
    () => {
      assertPluginAvailable();
      return availableGhostsIn(() => options.manager, { readOnly: true });
    },
    ghost => {
      const checkOwner = captureManagementMutation();
      const fingerprint = ghost.approval.state === 'invalid' ? ghost.approval.fingerprint : undefined;
      return bindAgentPluginUninstall(ghost, id => findGhostForInstanceIdIn(identityLookup, id),
        (id, approval, assertCurrent) => uninstall(id, approval, () => { checkOwner(); assertCurrent(); }, fingerprint));
    },
  );
  function localUpdateSource(
    ghost: InstalledGhost,
    inspected: InspectedPackage,
    nextInstallOrigin: 'manual' | 'agent-forge' = 'manual',
  ) {
    const pending = options.manager.startupUninstallRejection(installedGhostPhysicalRelId(ghost));
    if (pending) throwHostPluginInstallError(pending);
    const receipt = ghost.approval.state === 'approved'
      ? options.manager.readApprovedInstallReceipt(installedGhostStoragePart(ghost), ghost.approval.revision) : null;
    const market = identity.marketInstallation(ghost);
    if ((nextInstallOrigin !== 'agent-forge' && isOrganizationPluginNamespace(ghost.namespace))
      || (ghost.namespace === null && market?.installed && market.source === 'market'))
      throwIpcError('PRECONDITION_FAILED', 'Use the original source to update this plugin');
    const decision = classifyGhostLocalUpdateSource({ existingSourceChanged: Boolean(market?.installed), nextInstallOrigin,
      previousApprovedReceipt: receipt, inspectedPackage: { ghostId: inspected.manifest.id, namespace: ghost.namespace ?? null,
        packageSha256: inspected.packageSha256, trust: inspected.trust } });
    const brokerSlugs = (inspected.canonicalManifest.network?.secrets ?? [])
      .map(secret => secret.oauth?.tokenBroker)
      .filter((slug): slug is string => slug !== undefined);
    if (brokerSlugs.length > 0) {
      const facts = identity.loadFirstPartyFacts(inspected.manifest.id, 'install', {
        ...deliveryNamespaceFields(ghost), installOrigin: nextInstallOrigin, marketRecord: null, trustedSource: null,
        legacyFirstPartyEligible: decision.legacyFirstPartyEligible,
      });
      if (brokerSlugs.some(slug => !authorizeGhostTokenBroker(inspected.manifest.id, facts, slug))) {
        const error = ghostTokenBrokerInstallError();
        throwIpcError(error.code, error.reason);
      }
    }
    return { ...decision, market };
  }
  function assertLocalPackageUpdate(ghost: InstalledGhost, inspected: InspectedPackage) {
    const decision = localUpdateSource(ghost, inspected);
    if (ghost.namespace !== LOCAL_PLUGIN_NAMESPACE || ghost.builtin || decision.sourceChanged)
      throwIpcError('PRECONDITION_FAILED', 'Use the original source to update this plugin');
  }
  async function updateLocalPackageLocked(
    file: string, existing: InstalledGhost, inspected: InspectedPackage,
    consent: GhostInstallConsentDecision, check: () => void, stage5?: {
      assertMutationCurrent(): void;
      reviewed?: ReturnType<typeof localUpdateSource>;
      manifestSource?: 'stored-release';
      forge?: {
        installOrigin: 'agent-forge';
        expectedLegacyForgePackageSha256?: string;
        beforeStart?(ghost: InstalledGhost): void;
      };
      market?: { change?: MarketRouteChange; sourceChanged: boolean; checkDeferredTarget?(): void; trustOverride?: 'cindy-official';
        publishLocked?(run: () => ReturnType<typeof options.manager.update>): ReturnType<typeof options.manager.update>;
        seededMarketRecovery?: { pluginId: string; sourceDir: string };
        simulator?: { previousRelId: string; previousPackageSha256: string };
        simulatorRelease?: { pluginId: string; releaseId: string; previousPackageSha256: string };
        beforeRuntimeStop?(): void;
        beforeCommit?(): void;
        onPackagePlaced?(): void;
      };
    },
  ) {
    const id = installedGhostStoragePart(existing);
    const token = ghostInstallApprovalToken(existing.approval);
    const market = stage5?.market;
    const forge = stage5?.forge;
    const simulator = market?.simulator;
    const simulatorRelease = market?.simulatorRelease ?? (simulator && market?.change?.next
      ? { pluginId: market.change.next.pluginId, releaseId: market.change.next.releaseId, previousPackageSha256: simulator.previousPackageSha256 }
      : undefined);
    const updateOrigin = forge?.installOrigin ?? 'manual';
    check();
    const previous = requireInstallation(id, token);
    if (simulator && (installedGhostPhysicalRelId(previous) !== simulator.previousRelId ||
        !validSimulatorMigration(simulator.previousRelId, inspected.manifest.id, market?.change?.next?.namespace ?? null)))
      throwIpcError('PRECONDITION_FAILED', 'Simulator migration target changed');
    const source = stage5?.market ?? (stage5 && localUpdateSource(previous, inspected, updateOrigin));
    if (!stage5) assertLocalPackageUpdate(previous, inspected);
    else if ((!stage5.market && JSON.stringify(source) !== JSON.stringify(stage5.reviewed)) || (source?.sourceChanged && isPluginBusy(id)))
      throwIpcError('PRECONDITION_FAILED', 'Plugin source or active work changed after confirmation');
    if (market?.checkDeferredTarget) {
      market.checkDeferredTarget();
      if (countRunningPluginEngineTurns(id) > 0) throw new MarketEngineBusy();
    }
    const approval = verifyGhostPackageApproval(consent, previous, inspected.manifest, inspected.packageSha256);
    assertGhostEngineInterruptionConsent(consent, previous);
    const release = mutation.acquire();
    let committed = false;
    let safeToResume = true;
    try {
      market?.beforeRuntimeStop?.();
      await stopInstallation(id, 'plugin-update');
      check();
      if (requireInstallation(id, token).dir !== previous.dir)
        throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
      if (stage5 && !stage5.market && JSON.stringify(localUpdateSource(previous, inspected, updateOrigin)) !== JSON.stringify(stage5.reviewed))
        throwIpcError('PRECONDITION_FAILED', 'Plugin installation source changed');
      let beforeCommitError: unknown;
      const apply = () => options.manager.update(file, {
        ...approval,
        ...(stage5 ? { assertMutationCurrent: stage5.assertMutationCurrent, manifestSource: stage5.manifestSource } : {}),
        expectedInstalledApproval: token, expectedInstalledInstanceId: simulator ? undefined : id,
        ...(forge?.expectedLegacyForgePackageSha256 !== undefined
          ? { expectedLegacyForgePackageSha256: forge.expectedLegacyForgePackageSha256 }
          : {}),
        ...(market?.seededMarketRecovery ? { seededMarketRecovery: market.seededMarketRecovery } : {}),
        expectedPackageSha256: inspected.packageSha256, ...deliveryNamespaceFields(previous),
        ...(simulator && simulatorRelease ? { namespace: null, simulatorPreviousRelId: simulator.previousRelId,
          simulatorMarketRelease: simulatorRelease } : {}),
        ...sourceArchiveOptions(source?.sourceChanged),
        marketRouteChange: stage5?.market?.change ?? (stage5?.reviewed?.market?.installed
          ? { previous: marketRouteDigest(stage5.reviewed.market), next: null } : undefined),
        ...(stage5?.market ? { trustOverride: stage5.market.trustOverride } : { installOrigin: updateOrigin }),
        withCredentialMutation: source?.sourceChanged ? undefined : run => authorization.withMutationLock(id, run),
        beforePackageCommit: () => {
          try {
            check();
            market?.beforeCommit?.();
          } catch (error) {
            beforeCommitError = error;
            throw error;
          }
          return authorization.oauth.prepareAccountsForChangedClients(previous.manifest, inspected.canonicalManifest, id);
        },
        ...(market?.onPackagePlaced ? { onPackagePlaced: market.onPackagePlaced } : {}),
      });
      let result = market?.publishLocked ? await market.publishLocked(apply) : await apply();
      if (beforeCommitError !== undefined) throw beforeCommitError;
      if ('rejection' in result) {
        safeToResume = !(result.rejection.code === 'io' && result.rejection.rollbackFailed);
        throwHostPluginInstallError(result.rejection);
      }
      committed = true;
      if (updateOrigin !== 'agent-forge' || source?.sourceChanged) {
        try {
          const revokeCheck = stage5?.assertMutationCurrent ?? check;
          await forgeInstall.revokeAutoConsent(id, revokeCheck);
          const logicalPart = pluginStoragePart({ namespace: existing.namespace ?? null, ghostId: existing.manifest.id });
          if (logicalPart !== id) await forgeInstall.revokeAutoConsent(logicalPart, revokeCheck);
        } catch { log.warn('plugin forge auto consent cleanup unavailable'); }
      }
      try { recordGhostUpdated(installedGhostStoragePart(result.ghost)); refreshRoster(stage5?.assertMutationCurrent ?? check); }
      catch { log.warn('ghost update history unavailable'); }
      if (result.ghost.namespaceState === 'unconfirmed') {
        check();
        result = { ghost: await options.manager.confirmUpdatedInstanceNamespace(result.ghost) };
      }
      forge?.beforeStart?.(result.ghost);
      suspended.delete(id);
      runtime.resetFuse(id);
      await reconcile().catch(() => log.warn('plugin runtime reconciliation after update failed'));
      publish('ghosts:recommendations-changed', {});
      return result.ghost;
    } finally {
      try { if (!committed && safeToResume) await restoreAfterRejectedChange(id); }
      finally { release(); }
    }
  }
  async function updateLocalPackage(
    file: string, existing: InstalledGhost, inspected: InspectedPackage,
    consent: GhostInstallConsentDecision, check: () => void, stage5?: Parameters<typeof updateLocalPackageLocked>[5],
  ) {
    const simulator = stage5?.market?.simulator;
    return scheduleInstallationChange(() => withGhostInstallLock(inspected.manifest.id, () =>
      simulator
        ? withGhostInstallLock(LEGACY_SIMULATOR_ID, () => updateLocalPackageLocked(file, existing, inspected, consent, check, stage5))
        : updateLocalPackageLocked(file, existing, inspected, consent, check, stage5)));
  }
  const forgeInstall = createHostForgeInstallService({
    manager: options.manager,
    identity,
    trustedSeedRoots: marketSeedRoots(options.manager),
    root,
    translate: authorization.i18n.t,
    assertWritable: () => {
      assertPluginAvailable();
      options.assertWritable?.();
    },
    acquireMutationLease(expectedOwner) {
      assertPluginAvailable();
      const active = getActiveAppSession();
      if (active.mode !== expectedOwner.mode || active.dataOwnerId !== expectedOwner.dataOwnerId || active.generation !== expectedOwner.generation) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
      }
      return mutation.acquire();
    },
    requestForgeOidcConfirm: options.pluginWindowPrompts
      ? (facts, guard) => options.pluginWindowPrompts!.requestForgeOidcInstallConfirm(facts, guard)
      : undefined,
    readLocalUpdateSource: (ghost, inspected, origin) => localUpdateSource(ghost, inspected, origin),
    runInstallLocked: (ghostId, run) => scheduleInstallationChange(() => withGhostInstallLock(ghostId, run)),
    updateLocalPackageLocked: (file, existing, inspected, consent, check, forgeOptions) =>
      updateLocalPackageLocked(file, existing, inspected, consent, check, {
        assertMutationCurrent: forgeOptions.assertMutationCurrent,
        reviewed: forgeOptions.reviewed,
        forge: forgeOptions.forge,
      }),
    onNewInstallCommitted: async (ghost, check) => {
      const part = installedGhostStoragePart(ghost);
      try { markGhostRecommendationInstalled(part); refreshRoster(check); }
      catch { log.warn('ghost recommendation install history unavailable'); }
      suspended.delete(part);
      runtime.resetFuse(part);
      await reconcile().catch(() => log.warn('plugin runtime reconciliation after forge install failed'));
      publish('ghosts:recommendations-changed', {});
    },
    log,
  });
  async function dispose() {
    closed = true;
    options.cindyVideos?.settlement.stop();
    releaseTargetReview?.();
    const errors: unknown[] = [];
    const finish = async (work: () => Promise<unknown>) => { try { await work(); } catch (error) { errors.push(error); } };
    const invocationsClosed = finish(() => invocations.close());
    releaseReconnectLookup?.();
    taskOrigins.reset(false);
    changeChecks.dispose();
    taskEvents.dispose();
    detachDeviceSync();
    pluginPipe.close();
    nativeUi.close();
    unbindWindowPrompts?.();
    stopPluginEngineActivity();
    lastInteractiveActivityAt.clear();
    lastAutonomousActivityAt.clear();
    resumeListeners.clear();
    cardDelivery.close();
    agentRequests.close();
    delivery.abort();
    stopSignal.abort();
    const marketCleanup = marketInstalls.clear();
    const retiring = retirement.retireAllForAccountBoundary();
    runtime.destroyAll();
    clearDeferredRestarts();
    stopGithubSetupOnOwnerChange();
    routineEvents.close();
    if (activeRuntimeProbe === runtimeProbe) {
      activeRuntimeProbe = null;
      setPluginRuntimeProbe(null);
    }
    reconcilePluginHarnesses([]);
    fsSlot.disposeAll();
    await finish(() => marketCleanup);
    await finish(() => retiring);
    await invocationsClosed;
    await finish(() => githubSetup.cancel());
    await finish(() => network.disposeAll());
    await finish(() => browserExtensions.dispose());
    await finish(() => authorization.close());
    await finish(() => installationChanges);
    await finish(() => reconciliation);
    await finish(() => download.stopAndWait());
    await finish(() => sandbox.close());
    await finish(() => pluginPipe.drain(undefined, 3_000));
    await Promise.all([...known.keys()].map(id => finish(() => node.stopAndWait(id))));
    node.destroyAll();
    while (pending.size) await Promise.allSettled([...pending]);
    await finish(() => cards.flushWrites());
    await finish(() => mutation.waitForIdle());
    await finish(() => library.disposeAll());
    await finish(() => assets.close());
    closeSettled = errors.length === 0;
    if (errors.length) throw new AggregateError(errors, 'Plugin runtime cleanup failed');
  }
  const stopGithubSetupOnOwnerChange = onAppSessionInvalidated(() => {
    options.pluginWindowPrompts?.invalidateAll();
    changeChecks.dispose();
    track(marketInstalls.clear());
    void retirement.retireAllForAccountBoundary().catch(() => log.warn('plugin account-boundary retirement remains unknown'));
    void githubSetup.cancel();
  });
  const gitlabIdentity = createPluginLogicalIdentity(null, 'cindy-gitlab');
  const gitlabConnection = 'gitlab_conn';
  const readGitlabPlugin = () => {
    if (!current()) return null;
    const plugin = findInstalledGhostByIdentity(options.manager.listReadOnly(), gitlabIdentity);
    if (!plugin?.enabled || plugin.approval?.state !== 'approved'
      || suspended.has(installedGhostStoragePart(plugin))
      || (!getAppCapabilities().canUseCindyAccountServices && ghostRequiresCindyAccount(plugin.manifest))
      || !plugin.manifest.network?.connections?.some(declaration => declaration.key === gitlabConnection)) return null;
    return plugin;
  };
  const captureGitlabCredentialReader = () => {
    const plugin = readGitlabPlugin();
    if (!plugin) return null;
    const instance = installedGhostStoragePart(plugin);
    const isTargetCurrent = () => current() && !suspended.has(instance)
      && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(plugin.manifest))
      && options.manager.isReadOnlyRosterTargetCurrent(plugin);
    return (host: string) => {
      if (!isTargetCurrent()) return null;
      const credential = authorization.connections.captureTokenByHost(instance, gitlabConnection, host);
      if (!credential) return null;
      return { token: credential.token, isCurrent: () => isTargetCurrent() && credential.isCurrent() };
    };
  };
  if (canWritePluginProjection() && getCurrentDbClientSnapshot()?.userId === options.ownerId) {
    try {
      await drainPendingLibraryGrantRevocations({
        profileDir: options.profileDir,
        ownerId: options.ownerId,
        signal: stopSignal.signal,
        lockGhost: (ghostId, work) => withGhostInstallLock(ghostId, () => options.manager.runExclusiveMutation(work)),
        assertWritable() {
          assertPluginAvailable();
          if (profileLeaseHeld()) throw holdError(profileLeaseHoldReason);
          options.assertWritable?.();
        },
        session: key => options.getSession(key),
        active: () => [],
        terminateIfCurrent: async session => {
          const closable = session as { close?: () => Promise<unknown> };
          if (typeof closable.close === 'function') await closable.close();
        },
        changed: () => {},
        report: event => log.warn('plugin library grant revocation recovery warning', event),
      });
    } catch (error) {
      log.warn('plugin library grant revocation recovery deferred', {
        ownerId: options.ownerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  routineEvents.start();
  releaseReconnectLookup = provideGhostReconnectLookup(ghost => current()
    ? authorization.oauth.reconnectSuggestion(installedGhostStoragePart(ghost), ghost.manifest) : undefined);
  const targetReview = { attach: () => pipeQueries.targetReview.attach() };
  releaseTargetReview = provideHostPluginTargetReview(targetReview);
  options.cindyVideos?.settlement.start();
  return {
    recordPluginCall,
    flushPluginCalls: invocations.flushOnExit,
    noteDocumentFocus,
    nativeUi: { subscribe: nativeUi.subscribe, snapshot: nativeUi.snapshot },
    mountCardDelivery: cardDelivery.mount,
    list: () => options.manager.listAsync(), refreshRoster, listAvailableGhosts, reconcile, reconcileRoster, isPluginBusy,
    readPluginLastActivityAt: (id: string) => (closed ? null : (lastInteractiveActivityAt.get(id) ?? null)),
    readPluginLastAutonomousActivityAt: (id: string) => (closed ? null : (lastAutonomousActivityAt.get(id) ?? null)),
    cards, mailCards, library, fsSlot, storage, network, secret, node, authorization,
    evaluation: options.cindyTextModels?.evaluation ?? null,
    archiveServices: { bindingStore, handoff, taskPlugins },
    captureGitlabCredentialReader,
    async readGithubConnection(fallback?: { instanceId: string; key: string }): Promise<GithubConnectionState> {
      assertCurrent();
      options.maintenance?.assertAccepting();
      githubOpsInFlight += 1;
      try {
        ghTokenSource.invalidate();
        const gh = await ghTokenSource.readTokenDetailed();
        assertCurrent();
        const result = await githubConnection({
          readGh: async () => gh.ok ? gh.token : null,
          readFallback: () => current() && fallback ? secret.readGhostSecret(fallback.instanceId, fallback.key) : null,
          fetch: (url, init) => hostOutbound.outboundFetch(url, {
            ...init, signal: AbortSignal.any([stopSignal.signal, ...(init?.signal ? [init.signal] : [])]),
          }),
        });
        assertCurrent();
        if (result.status === 'missing' && !gh.ok && (gh.reason === 'gh-timeout' || gh.reason === 'gh-exec-failed')) {
          return { status: 'network', source: 'gh-cli' };
        }
        return result;
      } finally {
        githubOpsInFlight -= 1;
      }
    },
    async startGithubDeviceFlow(flowOptions?: GithubSetupStartOptions, signal?: AbortSignal): Promise<GithubDeviceFlowResult> {
      if (!current() || signal?.aborted || options.maintenance?.closed) return { status: 'cancelled' };
      githubOpsInFlight += 1;
      try {
        const result = await githubSetup.startDeviceFlow(flowOptions, signal);
        return current() ? result : { status: 'cancelled' };
      } finally {
        githubOpsInFlight -= 1;
      }
    },
    browserExtensions, taskPlugins: { ...taskPlugins, replyFinished }, taskEvents, kv,
    readPublishedModels: (id: string) => (current() ? models.read(id) : {}),
    availableGhosts: () => (current() ? identityLookup.availableGhosts().map(withSuspension) : []),
    availableGhostsReadOnly: (projection: { roster?: readonly InstalledGhost[]; locale?: SupportedLocale } = {}) => (current()
      ? availableGhostsIn(() => options.manager, { readOnly: true, ...projection }).map(withSuspension) : []),
    isAvailableForSession: (id: string) => current() && identityLookup.isGhostAvailableForActiveSession(id),
    isAvailableForSessionReadOnly: (id: string, roster?: readonly InstalledGhost[]) => current()
      && isGhostAvailableForSessionIn(options.manager, id, { readOnly: true, roster }),
    ownerId: options.ownerId,
    reportRecordedUsage(usage: HostPluginRecordedUsage) {
      if (current() && !pausedReason()) invocations.reportRecorded(usage);
    },
    readScheduleGhosts() {
      if (!current()) return null;
      const states = options.manager.readRegisteredGhostStates();
      return current() ? states : null;
    },
    profileDir: options.profileDir,
    marketUser: () => options.getUser?.(),
    root,
    appContext: options.appContext,
    publish,
    async reload(id: string): Promise<{ state: string }> {
      const assertRunEpoch = captureManagementMutation();
      if (!identityLookup.isGhostAvailableForActiveSession(id)) {
        throwIpcError('NOT_FOUND', `未装入意识 ${id}`);
      }
      const ghost = getGhost(id);
      if (!ghost) throwIpcError('NOT_FOUND', `未装入意识 ${id}`);
      if (!ghost.enabled) throwIpcError('INVALID_PARAMS', `意识 ${id} 处于沉睡态`);
      const storagePart = installedGhostStoragePart(ghost);
      const expectedRevision = revision(ghost);
      runtime.resetFuse(storagePart);
      const result = await runtime.spawn(ghost);
      assertRunEpoch();
      if (revision(getGhost(storagePart)) !== expectedRevision) {
        throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
      }
      if (!result.ok) throwIpcError('INTERNAL', result.reason);
      const state = runtime.stateOf(storagePart);
      if (state !== 'running' && state !== 'starting') throwIpcError('INTERNAL', '意识未能启动');
      return { state };
    },
    taskOrigins: { begin: taskOrigins.begin, claimOrigin: taskOrigins.claimOrigin },
    legacyPluginApprovals: () => current() ? legacyApprovals : null,
    recoverTaskWriteAccess: (...args: Parameters<typeof pipeQueries.recoverTaskWriteAccess>) =>
      pipeQueries.recoverTaskWriteAccess(...args),
    targetReview,
    bindInvocations: (carrier: HostPluginInvocationRuntimeCarrier) => current() && invocations.bind(carrier),
    bindTaskExecutionPorts(ports: HostPluginTaskExecutionPorts) {
      assertCurrent();
      pipeQueries.bindTaskQueue(ports);
      taskExecution = ports;
    },
    bindPanelActivity(active: (id: string) => boolean) {
      hasActivePanel = active;
    },
    bindPluginPageViews(resolve: (pluginId: string, viewId: string) => PluginPageBinding, active: (id: string) => boolean) {
      assertCurrent();
      const binding = { resolve, active };
      pageViews = binding;
      return () => { if (pageViews === binding) pageViews = undefined; };
    },
    manager: options.manager, getGhost, getGhostReadOnly, readOnlyGhostLookup, readOnlyRoster, getHostToolGhost, verifyPluginApp, current, assertCurrent, assertPluginAvailable, pluginPauseFailure, dispatcher, handoff, files,
    listManagedSkills: () => managedSkills.listCindyManagedSkills(),
    verifySkillSnapshot: async (expected: ApprovedPluginSkillSnapshot) => (await listApprovedPluginSkills(expected)).length === 1,
    identity,
    async cleanupUninstalledSource(part: string, context: GhostUninstallStateContext) {
      const pause = uninstallRecovery.getStore();
      const check = () => {
        if (pause) {
          assertCurrent();
          if (desktopPause) throw holdError(desktopPause.reason);
          if (pause !== restoring || options.isProfileHeld?.()) throw new Error('Plugin recovery was superseded');
        } else {
          assertPluginAvailable();
        }
        context.assertCurrent();
      };
      check();
      const release = mutation.acquire();
      try {
        await authorization.cleanupSourceReferences(part, check);
        check();
        if (context.cleanupPrivateState) {
          const complete = await cleanupUninstalledData(part, check);
          await revokeImBindings(part, check);
          return complete;
        }
        removeGhostKvBestEffort(harnesses, part, log);
        await forgetPluginEngineAccountsOfPlugin(part, check).catch(error =>
          log.warn('plugin engine account cleanup failed', { part, error: error instanceof Error ? error.message : String(error) }));
        check();
        await revokeImBindings(part, check);
      } finally { release(); }
    },
    captureMutationOwner() { assertPluginAvailable(); return getActiveAppSession(); },
    acquireMutationLease(expected: ActiveAppSession) {
      assertPluginAvailable();
      const active = getActiveAppSession();
      if (active.mode !== expected.mode || active.dataOwnerId !== expected.dataOwnerId || active.generation !== expected.generation)
        throw new Error('PLUGIN_OWNER_CHANGED');
      return mutation.acquire();
    },
    runtimeStates: () => ({ states: runtime.listStates() }),
    pendingMailAttachmentPaths(): Set<string> | null {
      try {
        return mailRecords.listPendingAttachmentPaths?.() ?? new Set();
      } catch {
        return null;
      }
    },
    mailAttachmentOwnerKey: dataOwnerStorageKey(options.ownerId),
    mailAttachmentProfileKey: dataOwnerStorageKey(path.resolve(options.profileDir)),
    callTool(request: Parameters<GhostPipeDispatcher['callGhostTool']>[0]) {
      assertCurrent();
      return track(dispatcher.callGhostTool(request));
    },
    async openPage(id: string, file: string) {
      assertPluginAvailable();
      options.maintenance?.assertAccepting();
      if (chromiumFailure) throwIpcError('UNSUPPORTED_CAPABILITY', chromiumFailure.message);
      const ghost = getGhost(id);
      if (!ghost?.enabled) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      return sandbox.openPage(ghost, file);
    },
    readUnread(id: string): { at: number; summary?: string } | null {
      if (!current() || pausedReason()) return null;
      const ghost = getGhost(id);
      if (!ghost || !isGhostUnreadProjectable(ghost)) return null;
      const entry = readGhostUnread(id);
      return entry ? { at: entry.at, ...(entry.summary ? { summary: entry.summary } : {}) } : null;
    },
    clearUnread(id: string, seenAt: number): void {
      if (!canWritePluginProjection() || options.maintenance?.closed) return;
      if (clearGhostUnread(id, seenAt) !== null) {
        publish('ghosts:badge', { ghostId: id, unread: false });
      }
    },
    noteMobilePageOpened(id: string, surface: 'mainView' | 'panel'): void {
      recordPluginCall(id, surface === 'mainView' ? 'main-view' : 'panel');
    },
    async connectMobilePage(ghost: InstalledGhost, pageId: string, channels: string[]): Promise<void> {
      assertPluginAvailable();
      options.maintenance?.assertAccepting();
      if (chromiumFailure) throwIpcError('UNSUPPORTED_CAPABILITY', chromiumFailure.message);
      const spawned = await runtime.spawn(ghost);
      if (!spawned.ok) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      await sandbox.invokeMobileRelay(ghost, { op: 'connect', pageId, channels });
    },
    async postMobilePage(ghost: InstalledGhost, pageId: string, channel: string, data: unknown, sourceId?: string): Promise<void> {
      assertPluginAvailable();
      options.maintenance?.assertAccepting();
      recordPluginCall(installedGhostStoragePart(ghost), 'interaction');
      await sandbox.invokeMobileRelay(ghost, { op: 'post', pageId, channel, data, sourceId });
    },
    async pollMobilePage(ghost: InstalledGhost, pageId: string, after: number) {
      assertPluginAvailable();
      return await sandbox.invokeMobileRelay(ghost, { op: 'poll', pageId, after }) as import('@cindy/device-link').PluginPagePoll['events'];
    },
    async disconnectMobilePage(id: string, pageId: string): Promise<void> {
      const ghost = getGhost(id) ?? findGhost(id);
      if (!ghost) return;
      await sandbox.invokeMobileRelay(ghost, { op: 'disconnect', pageId }).catch(() => undefined);
    },
    fetchMobilePage(
      ghost: InstalledGhost,
      pathname: string,
      method: string,
      body?: string,
      offset?: number,
      expectedRevision?: string,
    ) {
      assertPluginAvailable();
      if (method !== 'GET') options.maintenance?.assertAccepting();
      if (chromiumFailure) throwIpcError('UNSUPPORTED_CAPABILITY', chromiumFailure.message);
      return sandbox.fetchMobilePage(ghost, pathname, method, body, offset, expectedRevision);
    },
    anySessionBusy: cardDelivery.anySessionBusy,
    anyCindyRequestRunning: cindyRequests.anyInflightWork,
    maintenanceActivity(): { ownerStamp: HostIpcOwnerStamp; ghost: number | null; slot: number | null; settled: boolean } {
      if (closed) {
        return closeSettled
          ? { ownerStamp: runtimeOwner, ghost: 0, slot: 0, settled: true }
          : { ownerStamp: runtimeOwner, ghost: null, slot: null, settled: false };
      }
      if (
        !current()
        || !matchesHostIpcOwnerStamp(runtimeOwner, getActiveDataOwnerPushStamp())
        || desktopPause !== null
        || restoring !== null
        || profileLeaseHeld()
        || retirement.hasFailed()
      ) {
        return { ownerStamp: runtimeOwner, ghost: null, slot: null, settled: false };
      }
      const libraryActive = library.maintenanceActiveCount();
      const slot = libraryActive === null
        ? null
        : fsSlot.inFlightCount()
          + network.inFlightCount()
          + libraryActive
          + download.activeCount()
          + browserExtensions.inFlightCount()
          + handoff.activeCount();
      const sandboxActive = typeof sandbox.inFlightCount === 'function' ? sandbox.inFlightCount() : null;
      let hostToolsActive = 0;
      for (const count of hostToolsInFlight.values()) hostToolsActive += count;
      let transitioningRuntimes = 0;
      for (const state of Object.values(runtime.listStates())) {
        if (state === 'starting' || state === 'stopping') transitioningRuntimes += 1;
      }
      const ghost = sandboxActive === null
        ? null
        : pluginPipe.inFlightCount()
          + dispatcher.pendingCount()
          + cardDelivery.activeCount()
          + cardWriteJobs.size
          + cards.pendingWriteCount()
          + hostToolsActive
          + node.maintenanceActiveCount()
          + countAllRunningPluginEngineTurns()
          + countPendingRevokedByokEngineStops()
          + transitioningRuntimes
          + sandboxActive
          + retirement.activeCount()
          + mutation.activeCount()
          + reconciliationInFlight
          + installationChangesInFlight
          + pending.size
          + marketInstalls.activeCount()
          + deferredUninstallCleanup.size
          + authorization.activeCount()
          + githubOpsInFlight;
      return { ownerStamp: runtimeOwner, ghost, slot, settled: false };
    },
    pauseForDesktop, resumeAfterDesktop,
    controlPointReadiness(id: string) {
      const signal = delivery.signal;
      const readyKey = () => {
        const ghost = findGhost(id);
        const key = ghost ? installedGhostStoragePart(ghost) : id;
        const turnedOff = ghost?.approval.state === 'approved' && !ghost.enabled;
        return canWritePluginProjection() && (turnedOff || !suspended.has(key)) ? key : null;
      };
      const key = readyKey();
      if (key === null) return null;
      const check = { key };
      activeControlChecks.add(check);
      return {
        isCurrent: () => !signal.aborted && activeControlChecks.has(check) && readyKey() === key,
        release: () => { activeControlChecks.delete(check); },
      };
    },
    reconcileAfterMarketChange: () => reconcile(),
    noteModelAccessChanged() {
      if (!closed && !desktopPause && !restoring) options.cindyVideos?.settlement.start();
    },
    onResumeAfterDesktop(listener: () => void) {
      if (closed) return () => {};
      resumeListeners.add(listener);
      return () => { resumeListeners.delete(listener); };
    },
    builtinChanges: {
      hold: (id: string) => retirement.holdAdmission(id),
      stop: (id: string) => stopInstallation(id, 'plugin-update'),
      resume: (ghost: InstalledGhost) => suspended.delete(installedGhostStoragePart(ghost)),
    },
    marketInstalls, forgeInstall, setEnabled, uninstall, prepareAgentPluginUninstall, captureManagementMutation, localUpdateSource, assertLocalPackageUpdate, updateLocalPackage, setSessionHidden,
    close() { return closing ??= dispose(); },
  };
}
