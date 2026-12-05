import { registerEmbeddedGhostSessionFocus } from './sessionFocusIpc.js';
import { readGhostCardSupersededBy } from '@cindy/maker-shared/ghost-card-form';
import type { TaskArchiveSnapshot } from '@cindy/maker-shared/ghost-card-task-archive';
import { resolveDefaultInstallSubject } from '../plugin-market/defaultInstallSubject.js';
import { assertConfirmedGhostUninstallOwner, readConfirmedGhostUninstall } from './confirmedGhostUninstall.js';
import type { ConfirmedGhostUninstall } from '../../shared/ghost.js';
import { readGithubAppToken } from '../git-context/githubAppAuthorization.desktop.js';
import { createDesktopRuntimePluginHost } from './runtimePluginHost.desktop.js';
import { setRuntimePluginDefaultsFrom } from './runtimePluginHostCore.js';
import { callEvaluate, readEvaluationImageFile } from '../cindy-evaluate/runtime.js';
import { setPluginEnabled } from './pluginEnableService.js';
import { relocateCompanionPayloadPlugins, warmRuntimePluginSettings } from '../maker-host/runtime-plugin-settings.js';
import { getCachedPluginHarnessModels } from '../maker-host/pluginEngineModelCache.js';
import type { AgentDeps } from '@cindy/maker-core';
import { createGhostExecutionPipe } from './executionPipe.js';
import { GhostChangeChecksSlot } from './changeChecksSlot.js';
import { hasConversationChanges, readTaskArchiveHumanRevision } from '../localDb/historyChangeCheck.js';
import { createPluginFileAccess } from '../mcp-apps/pluginFileAccess.js';
import { ownsPersonalBuildMonitor } from '../personalBuildMonitor.js';
import { importPickedFiles } from './pickedFiles.js';
import { mediaTypeForLibraryPath } from './runtime/ghostFiles.js';
import { GHOST_UI_PROMPTS_CHANGED, pluginUiPromptDeclined, pluginUiPromptSuppressed, deferPluginUiPrompt, declinePluginUiPrompt } from './pluginUiPreferences.js';
import { ghostPermissionItems } from '../../shared/ghost.js';
import { refreshPluginApps, listPluginHostUi, readPluginHostUi } from '../mcp-integrations/plugin-app-registry.js';
import { configurePluginSettings } from '../app-settings/plugins.js';
import { notifyAppSettingsChanged } from '../app-settings/changes.js';
import { isGhostHostUiSettingValue, type PluginUsageOperationFact, type PluginUsageSource } from '@cindy/plugin-protocol';
import { hasActivePluginAppInstance, revokePluginAppServers, stopPluginAppInstance } from '../mcp-apps/runtime.js';
import { nativePluginUi, publishPluginUiControl } from '../mcp-apps/nativeRuntime.js';
import { releasePluginUiRegions } from '../mcp-apps/visibility.js';
import { releasePluginAppearance } from '../mcp-apps/appearance.js';
import { checkGhostSecret } from './runtime/ghostSecretCheck.js';
import { PluginDeviceSync } from './deviceSyncSlot.js';
import { executePluginSettings, type AgentPluginOperation } from './agentPluginManagement.js';
import { bindAgentPluginUninstall, createAgentPluginUninstallPreparer } from './agentPluginUninstall.js';
import { pluginAutomationHostKey } from '../../shared/pluginIdentity.js';
import { pluginAutomationAccount, type AutomationHostChoice } from '../device-link/pluginAutomationHost.desktop.js';
import { deviceSyncKeyStore } from '../device-sync-keys/keyStore.js';
import { RemotePluginPreferences } from './remotePluginPreferences.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import { isSharedTaskPeer, isProviderSharePeer } from '@cindy/device-link';
import { RemotePluginManagement, type RemotePluginManagementDeps } from './remotePluginManagement.js';
import { projectPluginWorkdir, resolvePluginWorkdir } from './remotePluginProjects.js';
import { takePeerAttachment } from '../device-link/peerAttachmentStore.js';
import { parsePeerAttachmentRef } from '@cindy/device-link';
import { capturePluginOauthPeer } from '../plugin-oauth/runtime.js';
import { projectPluginPublishingSource, projectPluginInstallationSource, projectPluginDefaultSidebarPlacement } from './pluginPublishingSource.js';
import { readMobilePreview } from './mobilePreview.js';
import { createMailReader, mailReaderRemoteProvider } from './mailReader.js';
import { resolveForgeInstallTarget, ghostInstallTargetContext } from './ghostInstallTarget.js';
import { assertRemoteBotInvocationAllowed } from '../device-link/remoteBotSessionBoundary.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { MobileTaskSettings } from './mobileTaskSettings.js';
import { MobilePluginPages } from './mobilePageService.js';
import { listMobilePageFiles, readMobilePageChunk } from './mobilePageAssets.js';
import { invokeGhostMobileRelay, fetchGhostMobilePage, fetchGhostSettings } from './runtime/electronSandboxAdapter.js';
import { remoteResourceRegistry } from '../device-link/remoteResourceRegistry.js';
import { REMOTE_RESOURCE_CHANGED_CHANNEL, PLUGIN_COLLECTION, type PluginPagePoll } from '@cindy/device-link';
import { tapWindowBroadcast, getSafeDataOwnerPushStamp, captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../device-link/broadcast-tap.js';
import {
  GhostPanelGuestRegistry,
  registerGhostPanelGuestRegistryIpc,
  type GhostPanelGuestWebContentsLike,
} from './ghostPanelGuestRegistry.js';

let mobilePluginPages: MobilePluginPages | null = null;
let remotePluginManagement: RemotePluginManagement | null = null;
export const remotePluginSettings = {
  bind: (action: import('@cindy/device-link').PluginOauthAction) => mobilePluginPages?.settingsBinding(action) ?? null,
  bindAuthorization: (action: import('@cindy/device-link').PluginOauthAction) => mobilePluginPages?.settingsAuthorizationBinding(action) ?? null,
  runAuthorization: (action: import('@cindy/device-link').PluginOauthAction) => mobilePluginPages?.runSettingsAuthorization(action) ?? false,
  request: (peer: string, request: import('@cindy/device-link').PluginSettingsRequest) =>
    mobilePluginPages?.settingsRequest(peer, request) ?? Promise.reject(new Error('PLUGIN_PAGE_UNAVAILABLE')),
};
interface RemotePluginManagementServices {
  isRelayOnline(): boolean;
  market: NonNullable<RemotePluginManagementDeps['market']>;
  installShare: NonNullable<RemotePluginManagementDeps['installShare']>;
  listProjects(): Promise<Array<{ path: string; exists: boolean }>>;
  sidebar: { read(id: string): boolean; write(id: string, visible: boolean, assertCurrent: () => void): Promise<void> };
}
let remotePluginManagementServices: RemotePluginManagementServices | null = null;
/** Bootstrap owns cross-host service wiring, keeping the plugin module import graph acyclic. */
export function setRemotePluginManagementServices(services: RemotePluginManagementServices): void {
  remotePluginManagementServices = services;
}
function requireRemotePluginManagementServices(): RemotePluginManagementServices {
  if (!remotePluginManagementServices) throwIpcError('PRECONDITION_FAILED', 'Remote plugin management unavailable');
  return remotePluginManagementServices!;
}
/** Dedicated Host permission presentation. The existing capability/write gates still own the decision and persistence. */
export async function showMobilePluginTaskPermission(pluginId: string, pageId: string, presentation: {
  title: string; message: string; detail: string; allow: string; cancel: string;
}): Promise<boolean> {
  const ghost = findGhostForPhysicalStoragePart(pluginId);
  if (!mobilePluginPages || !ghost?.enabled) return false;
  return mobilePluginPages.confirm(pageId, {
    ghostId: pluginId, ghostName: ghost.manifest.name, iconDataUrl: ghost.iconDataUrl,
    body: [presentation.title, presentation.message, presentation.detail].filter(Boolean).join('\n\n'),
    confirmText: presentation.allow, cancelText: presentation.cancel, danger: false,
  });
}

function notifyMobilePluginsChanged(): void {
  mobilePluginPages?.invalidate();
  remotePluginManagement?.invalidate();
  tapWindowBroadcast(REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: PLUGIN_COLLECTION }, getSafeDataOwnerPushStamp());
}

async function resolveMobilePluginMedia(instanceId: string, url: string, current: () => boolean) {
  const ghost = findGhostForPhysicalStoragePart(instanceId);
  if (!ghost?.enabled) return null;
  const result = await getGhostPreviewGate().request({ ghostId: ghost.manifest.id, instanceId, url, isPanelFocused: current });
  if (!result.ok || !current()) return null;
  const file = result.src.split('/').pop();
  return file && /^[a-f0-9]{64}\.[a-z0-9]+$/.test(file) ? { path: `/media/${file}`, mediaKind: result.kind } : null;
}
import { getModelVisibilityOverride, waitForModelVisibilityMirror } from '../maker-host/model-visibility-mirror.js';
import { makerStartupGate } from '../maker-host/startup-gate.js';
import {
  createGhostAgentModelsCache,
  projectGhostAgentModels,
  projectGhostModelGroups,
  withGhostModelDescriptions,
  type GhostAgentLocationsReadResult,
} from './ghostAgentModels.js';
import { createGhostModelPreferencesProvider } from './ghostModelPreferences.js';
import { applyHostModelFavorite, readHostModelPreferences } from '../maker-ipc/modelFavoritesSync.js';
import { modelDescriptionKey } from '../../shared/modelDescriptionKey.js';
import {
  GhostModelPicker,
  chooseModelPickerWindow,
  readPluginModelRouteCatalog,
  getPluginModelPickerAgents,
  getPluginModelPickerPluginEngines,
  isPluginEngineModelRouteAvailable,
  isPluginModelPickerRouteAvailable,
  isPluginRouteHarnessInstalled,
  type RemotePluginRouteAgentStatus,
} from './ghostModelPicker.js';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import { installGhostPageModelPicker } from './ghostPageModelPicker.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { readModelGroupsConfig } from '../model-groups/store.js';
import { localRouteCandidatesInPickOrder } from '../utility-model/auxiliaryRouteRefs.js';
import { PluginDownloadSlot } from './downloadSlot.js';
import { createDownloader } from '../downloader/index.js';
import { handlePluginTaskRequest, type PluginTaskHandler } from './taskSlot.js';
import { PluginTargetSlot, type PluginTargetAdapter } from './pluginTargetSlot.js';
import { handlePluginObserveRequest, type PluginObserveAdapter } from './pluginObserveSlot.js';
import { createCompanionWatchHub, handlePluginCompanionRequest, type CompanionWatchHub, type PluginCompanionAdapter } from './pluginCompanionSlot.js';
import { ensurePluginTaskApproval, hasPluginCompanionsApproval, hasPluginTaskApproval, hasPluginTargetApproval, hasPluginDelegationApproval, hasPluginObserveApproval, hasPluginHostToolGroupApproval, pluginCapabilityApproval, PluginTaskApprovalGate, type PluginTaskCapability } from './taskCapability.js';
import {
  readTaskArchiveButton,
  registerGhostCardRemoteProvider,
  persistGhostCardWithRemoteChange,
  findGhostForRemotePluginIdentity,
} from './cardRemoteResource.js';
import {
  openDeviceAuthorizationCard,
  openPluginAuthorizationCard,
} from '../plugin-oauth/deviceCard.js';
import { t as authorizationText } from '../i18n.desktop.js';
import { getBotAuthorizationService } from '../maker-ipc/botAuthorizationService.js';
import { isResidentBrowserGhost, spawnResidentGhost } from './residentGhost.js';
import { GhostIdleReaper } from './ghostIdleReaper.js';
import { PluginHostToolPollGuard } from './hostToolPollGuard.js';
import { handleRoutineRequest } from './routineSlot.js';
import {
  forgetPluginEventStatus,
  onSubscribedEventPluginsChanged,
  onPluginEventSubscriptionsChanged,
  pluginEventSourceStatus,
  setPluginRuntimeProbe,
  subscribedEventPluginIds,
} from '../scheduler-host/webhook/pluginEvents.js';
import { setGitlabPluginTokenResolver } from '../git-context/gitlabTokenChain.js';
import { glabCliTokenSource } from '../git-context/glabCliTokenSource.js';
import { onPowerMonitorEvent } from '../powerMonitorHub.js';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  nativeImage,
  safeStorage,
  session as electronSession,
  shell,
  webContents as electronWebContents,
  type Session,
  type WebContents,
} from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { GhostInstallConsentFacts } from '../../shared/ghostInstallConsent.js';

const taskApprovalGate = new PluginTaskApprovalGate();
function requestPluginTaskApproval(id: string, isCurrent: () => boolean, confirm: (facts: GhostInstallConsentFacts) => Promise<boolean>, explicit = false, capability: PluginTaskCapability = 'tasks'): Promise<boolean> {
  const ghost = findGhostForInstanceId(id);
  if (!isCurrent()) return Promise.resolve(false);
  if (pluginCapabilityApproval(capability)(ghost)) return Promise.resolve(true);
  const owner = getActiveDataOwnerPushStamp();
  const manager = getGhostManager();
  const revision = ghostInstallApprovalToken(ghost?.approval);
  const active = () => {
    const current = getActiveDataOwnerPushStamp();
    return isCurrent() && owner.dataOwnerId === current.dataOwnerId && owner.ownerGeneration === current.ownerGeneration &&
      ghostInstallApprovalToken(findGhostForInstanceId(id)?.approval) === revision;
  };
  return taskApprovalGate.request(`${capability}:${id}`, JSON.stringify([owner.dataOwnerId, owner.ownerGeneration, revision]), explicit, () => ensurePluginTaskApproval(id, {
    getGhost: findGhostForInstanceId, isCurrent: active, confirm,
    approve: (pluginId, expected, current) => manager.approveTaskCapability(pluginId, expected, current, capability),
  }, capability));
}

function findGhostHostToolTargetForInstanceId(id: string): PluginHostToolGhost | null {
  return findGhostTargetForInstanceIdIn({ getGhostManager, findGhostForInstanceId }, id);
}

const inFlightHostToolCalls = new Map<string, number>();
let hostToolPollGuardSingleton: PluginHostToolPollGuard | null = null;
function getHostToolPollGuard(): PluginHostToolPollGuard {
  return (hostToolPollGuardSingleton ??= new PluginHostToolPollGuard({
    isForegroundActive: (pluginId) =>
      errandSlotSingleton?.hasActiveUserGesture(pluginId) === true ||
      hasPendingGhostCalls(pluginId),
    warn: (message, meta) => log.warn(message, meta),
  }));
}

/** UI and Node requests share the installed group's authority and invocation guards. */
async function requestPluginHostToolCall(id: string, payload: unknown, current: () => boolean) {
  let idlePollRequest = false;
  return handlePluginHostToolRequest(id, payload, current, withPluginSchedulerApproval(id, {
    getGhost: findGhostHostToolTargetForInstanceId, owner: getActiveDataOwnerPushStamp,
    // 只暴露公开目录参考价正本（registry）：BYOK 自带价与 user-override 属用户配置，不出仓。
    modelRegistry: () => getActiveCatalog().modelRegistry ?? null,
    createRuntime: (server, caller, revision) => {
      const root = server === 'cindy_docs' || server === 'cindy_computer' ? ownerScopedUserDataPath('ghost-fs', caller.pluginId) : '';
      const runtime = createHostToolRuntime(
        server,
        caller,
        root,
        server === 'cindy_computer'
          ? (revision ?? ghostInstallApprovalToken(findGhostHostToolTargetForInstanceId(caller.pluginId)?.approval))
          : '',
      );
      if (!runtime) return runtime;
      return { describe: tool => runtime.describe(tool), close: () => runtime.close(), call: async (tool, args) => {
        // Only track real non-idle-poll executions as busy; pacing sleeps and background idle
        // polling must never keep GhostIdleReaper from reclaiming an idle plugin logic page.
        if (!idlePollRequest) inFlightHostToolCalls.set(id, (inFlightHostToolCalls.get(id) ?? 0) + 1);
        try {
          // Metadata inspection and denied requests must not touch disk. The
          // gateway invokes call only inside the current, approved caller scope.
          if (root) await fs.promises.mkdir(root, { recursive: true });
          return await runtime.call(tool, args);
        } finally {
          if (!idlePollRequest) {
            const remaining = (inFlightHostToolCalls.get(id) ?? 1) - 1;
            if (remaining <= 0) inFlightHostToolCalls.delete(id);
            else inFlightHostToolCalls.set(id, remaining);
          }
        }
      } };
    },
    paceIdlePoll: async (input) => {
      const res = await getHostToolPollGuard().pace(input);
      if (res.isIdlePoll) idlePollRequest = true;
      else noteGhostAutonomousActivity(input.pluginId);
      return res;
    },
    recordCall: (pluginId, server, tool) => log.info('plugin host tool returned', { source: `插件 ${pluginId}`, server, tool }),
  }));
}

/** Same Main approval boundary for local dialogs and negotiated remote management receipts. */
export async function requestPluginUiApproval(id: string, sender?: WebContents, explicit = false,
  remote?: { prompt: GhostInstallConsentPrompt; assertCurrent(): void }) {
  const ghost = findGhostForInstanceId(id);
  if (!ghost?.enabled || ghost.approval.state !== 'approved' || !pluginHasToolUi(ghost.manifest)) return { granted: false, state: 'unavailable' as const };
  if (ghost.uiCapabilityApproved === true) return { granted: true, state: 'enabled' as const };
  const revision = ghost.approval.revision;
  if (!explicit && pluginUiPromptDeclined(id, ghost.manifest.version)) return { granted: false, state: 'declined' as const };
  const mainWindow = getDeepLinkMainWindow();
  const target = sender ?? (mainWindow && isTrustedAppRendererWindow(mainWindow) ? mainWindow.webContents : undefined);
  if (!remote && (!target || target.isDestroyed())) return { granted: false, state: 'pending' as const };
  const owner = getActiveDataOwnerPushStamp();
  const manager = getGhostManager();
  const isCurrent = () => {
    const current = getActiveDataOwnerPushStamp();
    if (isGhostBoundaryPending() || owner.dataOwnerId !== current.dataOwnerId ||
      owner.ownerGeneration !== current.ownerGeneration || (!remote && (!target || target.isDestroyed()))) return false;
    try { remote?.assertCurrent(); } catch { return false; }
    const latest = findGhostForInstanceId(id);
    return latest?.enabled === true &&
      latest.approval.state === 'approved' && latest.approval.revision === revision;
  };
  let declined = false;
  const granted = await taskApprovalGate.request(`ui:${id}`, JSON.stringify([owner.dataOwnerId, owner.ownerGeneration, revision]), explicit, async () => {
    let declinedByUser = false;
    const confirm = remote ? async (request: Parameters<GhostInstallConsentPrompt>[0]) => {
      const accepted = await remote.prompt(request);
      declinedByUser = !accepted;
      return accepted;
    } : createWindowGhostInstallConsentPrompt(target!, confirmed => { declinedByUser = !confirmed; });
    const accepted = await confirm({
      installationSource: ghost.installationSource ?? { kind: 'unknown' }, trust: ghost.trust?.level, purpose: 'ui-capability', initiator: 'user', origin: 'local-file', facts: {
        kind: 'update', ghostId: id, name: ghost.manifest.name, version: ghost.manifest.version,
        previousVersion: ghost.manifest.version, added: ghostPermissionItems(ghost.manifest).filter(item => item.key === 'ui:pages'),
        removed: [], unchangedCount: 0, builtinOauthClientChanged: false,
      },
    });
    if (!isCurrent()) return false;
    if (!accepted) {
      if (declinedByUser) {
        await declinePluginUiPrompt(id, ghost.manifest.version, () => {
          if (!isCurrent()) throwIpcError('PRECONDITION_FAILED', 'Plugin UI approval expired');
        });
        if (isCurrent()) {
          declined = true;
          broadcastGhostsChanged(manager.list(), false, { projectionOnly: true });
        }
      }
      return false;
    }
    return manager.approveUiCapability(id, revision, isCurrent);
  });
  if (granted) { broadcastGhostsChanged(manager.list()); }
  return { granted, state: granted ? 'enabled' as const : declined ? 'declined' as const : 'pending' as const };
}

import { getPluginHostUi, isValidPluginNamespace, supportsCindyVersion, PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, pluginHasToolUi } from '@cindy/plugin-protocol';
import { buildGhostRecommendationSnapshot } from './ghostRecommendationSnapshot.js';
import { readGhostReadmeFromDir } from './ghostReadme.js';
import {
  readGhostRecommendationEntries,
  replaceGhostRecommendations,
  markGhostRecommendationInstalled,
  recordGhostAdded,
  consumeGhostRecommendationPriority,
  forgetGhostRecommendations,
  relocateGhostRecommendations,
} from './ghostRecommendationStore.js';

import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  type GhostAppRegion,
  GHOST_CARD_HEIGHT_DEFAULT,
  GHOST_CARD_HEIGHT_MAX,
  GHOST_CARD_HEIGHT_MIN,
  GHOST_INSTALL_MANIFEST_MAX_BYTES,
  GHOST_MEDIA_CAPABILITIES,
  GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL,
  GHOST_NOTIFY_MIN_INTERVAL_MS,
  ghostInstallApprovalToken,
  ghostNetworkAuthorizationWithinCap,
  ghostNodeSecretAuthorizationWithinCap,
  ghostSetupAuthorizationWithinCap,
  ghostSettingsUiWithinCap,
  ghostSubscribeAuthorizationWithinCap,
  ghostToolParametersWithinCap,
  ghostUnknownV3FieldsWithinCap,
  isGhostInstallApprovalToken,
  ghostAppContextLanguages,
  unreviewedGhostPermissionItems,
  ghostWebviewEntryPaths,
  ghostRequiresCindyAccount,
  isValidGhostId,
  isValidNewGhostId,
  type GhostHostNoticeKey,
  type GhostManifest,
  type GhostCindyPreferenceResult,
  type GhostMediaCapability,
  type GhostMediaModelsResult,
  type GhostMediaModelType,
  type GhostSetupAllowedAction,
  type GhostSetupAssessment,
  type GhostSetupReauthSuggest,
  type GhostVideoRefMode,
  type InstalledGhost,
  type GhostLibraryOverview,
  GHOST_HANDOFF_REF_RE,
} from '../../shared/ghost.js';
import { getAppCapabilities } from '../appCapabilities.js';
import { onQuit } from '../lifecycle.js';
import { getRemoteOauthContext } from '../plugin-oauth/context.js';
import { withGhostSkillProjectionReconcile } from '../authBoundaryQuarantine.js';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
  type ActiveAppSession,
  type AppSessionMode,
} from '../appSessionState.js';
import { relocateGhostUserDataResources } from './ghostUserDataRelocation.js';
import {
  GhostManager,
  canUseGithubHostCredentials,
  canUseGitlabHostCredentials,
  type GhostExclusiveMutation,
  isCindyOfficialTrustInfo,
  type GhostHostTrustOverride,
  type InstallRejection,
  type UninstallRejection,
} from './GhostManager.js';
import { exportGhostPackage } from './exportGhostPackage.js';
import { GhostMutationCoordinator } from './ghostMutationCoordinator.js';
import {
  bindForgePackStagingTempDir,
  invalidateForgePackTicketsForOwner,
} from './forgePackStaging.js';
import { withGhostInstallLock } from './ghostInstallLock.js';
import {
  createPluginLogicalIdentity,
  findConflictingGhostCommand,
  findInstalledGhostByIdentity,
  findInstalledGhostByInstanceId,
  findInstalledGhostForLocalUpdate,
  findInstalledGhostForDeliveryTarget,
  installedGhostLogicalIdentity,
  installedGhostPhysicalRelId,
  blockedInstanceRegistryMarketError,
  organizationMarketPlacementError,
  installedGhostStoragePart,
  installedGhostMutationTargetToken,
  isGhostInstanceId,
  resolvePluginLibraryStorageKey,
  parsePluginInstanceId,
  pluginStoragePart,
  pluginInstallStoragePart,
  pluginNewInstallRelId,
  isValidPluginInstallRelId,
  isPluginInstanceKey,
  resolveInstalledGhost,
  hasDeliveryNamespace,
  deliveryNamespaceFields,
  LOCAL_PLUGIN_NAMESPACE,
  isOrganizationPluginNamespace,
} from '../../shared/pluginIdentity.js';
import { projectInstalledOperationAttribution } from '../../shared/pluginMarket.js';
import { LEGACY_SIMULATOR_ID, validSimulatorMigration } from '../../shared/simulatorIdentityMigration.js';
import { isValidGhostSourceStateArchiveId, type GhostInstallReceipt } from './ghostInstallReceipt.js';
import { allocateArchiveInstanceKey, selectMarketPluginIdForInstance } from './pluginInstanceRegistry.js';
import {
  createNamespaceMigrationHost,
  type NamespaceMigrationHost,
} from './pluginNamespaceMigrationHost.js';
import {
  clearBuiltinTombstone,
  createTrustedBundledIdMatcher,
  listEligibleBuiltinCommands,
  listBuiltinSeedIds,
  listEnterpriseSeedIds,
  listRestorableBuiltinGhosts,
  isTrustedBuiltinSeedSource,
  provisionBuiltinGhosts,
  readBuiltinSeededIds,
  readBuiltinSeedVersion,
  readBuiltinTombstones,
  recordBuiltinTombstone,
  renameBuiltinTombstone,
  seedIsNewerThanStore,
  type ProvisionIdentity,
} from './builtinGhostProvisioner.js';
import { builtinSeedStoreInstall, isRetainedSeedMarketTarget } from './builtinSeedStoreInstall.js';
import { getAccessToken, getAuthState, getDeviceId, onAuthStateChange } from '../authManager.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { resolveBundledSystemSkillsRoot } from '../maker-host/built-in-skills.js';
import { PLUGIN_PAGE_MANUAL_SKILL_PATH } from '../../shared/pluginPageManual.mjs';
import { createMcpAppsManualResolver } from './mcpAppsManualHeaders.js';
import { createGhostOauthBrokerClient } from './ghostOauthBroker.js';
import { readRefImagesWithinBudget } from './refImageBudget.js';
import { resolveCachedGhostRepoRoot, type GhostRepoRootCacheEntry } from './repoRoot.js';
import { takePendingCindyInstall } from './openFileInstall.js';
import { GhostRuntime } from './runtime/GhostRuntime.js';
import { GhostFileOpenerSlot, type GhostFileOpenOutcome } from './fileOpenerSlot.js';
import { isPluginFileOpenerEnabled, setPluginFileOpenerEnabled } from './fileOpenerPrefs.js';
import {
  electronSandboxAdapter,
  ensureGhostProtocolRegistered,
  revokeLegacyGhostProtocolPartition,
  ghostIdForLogicWebContents,
  sendToGhostLogic,
  setGhostAppContextProvider,
  setGhostConnectionsHandler,
  setGhostKvStore,
  setGhostModelsHandler,
  setGhostHarnessesHandler,
  setGhostEngineSettingsHandler,
  setGhostMediaModelsProvider,
  setGhostAgentModelsProvider,
  setGhostModelPreferencesProvider,
  setGhostModelPickerProvider,
  setGhostOauthHandler,
  setGhostSandboxDevToolsDisabled,
  setGhostSecretsHandler,
  setGhostWakeHandler,
} from './runtime/electronSandboxAdapter.js';
import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { createGhostKvStore, type GhostKvStore } from './ghostKvStore.js';
import { createDesktopGhostUninstallDataCleanup } from './ghostUninstallData.desktop.js';
import { handleGhostModelsRequest } from './runtime/ghostModelsEndpoint.js';
import { handleGhostHarnessesRequest } from './runtime/ghostHarnessesEndpoint.js';
import { handleGhostEngineSettingsRequest } from './runtime/ghostEngineSettingsEndpoint.js';
import {
  configurePluginHarnessRegistry,
  getPluginHarnessRegistry,
  hasRunningPluginEngineTurn,
  onPluginEngineTurnActivity,
  PLUGIN_USAGE_WORKER_FAILURE,
  reconcilePluginHarnesses,
} from './pluginHarnesses.js';
import { pluginEngineAccountRoot } from '../plugin-engine-accounts/paths.js';
import {
  handleGhostSetupStatusRequest,
  parseOauthConnectSecretKey,
  type GhostSetupProbes,
} from './ghostSetupStatus.js';
import { mobilePluginConfiguration } from './mobilePluginConfiguration.js';
import { getGhostSetupChangeBus } from './ghostSetupChangeBus.js';
import { GhostSetupManifestTracker } from './ghostSetupManifestTracker.js';
import {
  getGhostSetupCoordinator,
  type GhostSetupActionResult,
  type GhostSetupInlineActionInput,
} from './ghostSetupCoordinator.js';
import {
  getGhostSetupInteractionBridge,
  type GhostSetupInteractionResponseTarget,
} from './ghostSetupInteractionBridge.js';
import { executeGhostSetupInlineSubmission } from './ghostSetupInlineExecutor.js';
import { requestNodeSecretSetup } from './nodeSecretSetup.js';
import { executeGhostSetupConnectionSubmission } from './ghostSetupConnectionExecutor.js';
import { handleGhostSecretsRequest } from './runtime/ghostSecretsEndpoint.js';
import { handleGhostOauthRequest } from './runtime/ghostOauthEndpoint.js';
import { handleGhostConnectionsRequest } from './runtime/ghostConnectionsEndpoint.js';
import { GhostOauthAccountManager, type GhostOauthDecl } from './ghostOauthAccounts.js';
import { GhostSavedCredentialManager } from './ghostSavedCredentials.js';
import { isReusableSavedSecret } from '../../shared/pluginAccountReuse.js';
import { withGhostOauthMutationLock } from './ghostOauthMutationLock.js';
import { createGhostOauthOwnerReconciliationGate } from './ghostOauthOwnerReconciliation.js';
import { cancelActiveGhostOauthFlow } from './ghostOauthFlow.js';
import { mapGhostOauthConnectError } from './ghostOauthSetupError.js';
import { reclaimLoopbackPort } from './portReclaim.js';
import { GhostConnectionManager, normalizeGhostConnectionHost } from './ghostConnections.js';
import { getResolvedMainLocale, rawMainString, t } from '../i18n.desktop.js';
import { refreshGhostLocalizationIfChanged } from './ghostLocalizationRefresh.js';
import type { SupportedLocale } from '../../shared/locale.js';
import { getDeepLinkMainWindow, openMainWindowPluginEngineSettings, openMainWindowSession } from '../deepLink.js';
import { reconcileGhostSkillLinks, removeGhostSkillLinksForRoots, ghostSkillPluginRoot } from './skillSlot.js';
import { diagnoseScheduleHookPlugin } from './scheduleHookPluginDiagnosis.js';
import type { PluginSkillProjectionRemapTarget } from '../scheduler-host/hookCommandCore.js';
import type { PreRunHookMissingPlugin } from '@cindy/maker-scheduler';
import {
  assertGhostSkillProjectionStableOwner,
  withSharedSkillRootsLock,
} from '../authBoundaryQuarantine.js';
import { type GhostOwnerScope } from './ghostOwnerScope.js';
// Shared with the Node Host (ghostAvailability.ts).
import {
  availableGhostsIn,
  findGhostForInstanceIdIn,
  findGhostTargetForInstanceIdIn,
  isGhostAvailableForSessionIn,
  listAvailableGhostsFrom,
  listInstalledGhostsForOwner,
} from './ghostAvailability.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
} from '../security/trustedAppRenderer.js';
import {
  LEGACY_JIRA_CONNECTION_FILE,
  LEGACY_JIRA_RT_FILE,
  XD_ATLASSIAN_GHOST_ID,
  XD_ATLASSIAN_SECRET_KEY,
  migrateAtlassianAccountsWithResult,
} from './atlassianAccountsMigration.js';
import {
  LEGACY_GITHUB_CONNECTION_FILE,
  LEGACY_GITHUB_TOKEN_FILE,
  CINDY_GITHUB_GHOST_ID,
  CINDY_GITHUB_SECRET_KEY,
  migrateGithubAccountsWithResult,
} from './githubAccountsMigration.js';
import {
  LEGACY_GITLAB_CONNECTION_FILE,
  LEGACY_GITLAB_TOKEN_FILE,
  CINDY_GITLAB_GHOST_ID,
  CINDY_GITLAB_CONNECTION_KEY,
  migrateGitlabAccountsWithResult,
} from './gitlabAccountsMigration.js';
import {
  LEGACY_MIGRATION_MISSING,
  LEGACY_MIGRATION_RETRYABLE_FAILURE,
  legacyMigrationAvailable,
  readLegacyEncryptedValue,
  type LegacyMigrationRead,
} from './legacyMigrationRead.js';
import {
  GHOST_SCHEME,
  ghostExternalLinkUrls,
  isGhostControlPointId,
  type GhostControlPointCandidate,
  type GhostEventSourceCandidate,
  type GhostPipeRoutineSubscriptions,
  type GhostControlPointId,
  type GhostModelRoute,
  type GhostPickerModel,
  type GhostStartTaskPointData,
  type GhostStartTaskRouteResult,
  type GhostControlPointInfo,
} from '../../shared/ghost.js';
import { GhostPipeDispatcher } from './pipeDispatcher.js';
import { GhostCardService, parseCardHeightReport } from './cardService.js';
import { MailCardService } from './mailCards.js';
import { prepareMailAttachmentSelection, prepareMailAttachmentUpload } from './mailAttachmentUpload.js';
import { GhostCardActionDispatcher } from './cardActionDispatch.js';
import { GhostSessionActivityTracker } from './ghostSessionActivity.js';
import { sanitizeGhostCardHtml } from './cardSanitizer.js';
import {
  getGhostCard,
  listGhostCardsBySession,
  listTaskArchiveCards,
  reassignGhostCards,
  RENAMED_BUILTIN_GHOSTS,
  updateGhostCardHeight,
  upsertGhostCard,
} from './cardStoreDb.js';
import { createMessage, updateMessageContent } from '../localDb/ipc/messages.js';
import { runAssistantReplyHook } from './assistantReplyHook.js';

import {
  deriveCindyMediaConfig,
  selectExecutableCoreMediaModels,
  type CindyCapabilityKind,
  type CindyMediaCatalogConfig,
} from './cindyMediaCatalog.js';
import { isXdGatewayProviderReady } from './cindyGatewayReadiness.js';
import {
  GhostCindySlot,
  type CindyImageCapabilities,
  type CindyVideoCapabilities,
} from './cindySlot.js';
import { GhostAgentSlot, type GhostAgentTurnRunner } from './agentSlot.js';
import { GhostErrandSlot, type GhostErrandRunner } from './errandSlot.js';
import { readPluginTaskConfig, writePluginTaskConfig, validatePluginTaskConfig, relocateGhostErrandPrefs } from './pluginTaskPrefsStore.js';
import {
  GhostNodeRuntimeBroker,
  type NodeRuntimeStartAttemptContext,
} from './nodeRuntimeBroker.desktop.js';
import { GhostPickSlot } from './pickSlot.js';
import { recordGhostPickedDir, relocateGhostPickedDirs, issueGhostPickedDirectory, getGhostPickedDirectory } from './pickGrantsStore.js';
import { GhostPreviewSlot } from './previewSlot.js';
import { GhostBrowserExtensionSlot } from './browserExtensionSlot.js';
import { createNativeBinding } from '../browser-extension/native-binding.js';
import { loadWindowsTaskbarNative } from '../windowsTaskbarNative.js';
import { broadcastTaskViewOpen, GhostTaskViewSlot } from './taskViewSlot.js';
import { GhostSessionStateSlot, readGhostSessionStateRows } from './sessionStateSlot.js';
import { LiveScreenHost } from './liveScreenHost.js';
import { PluginLiveScreenViews } from '../remote-desktop-viewer/pluginViews.js';
import { GhostScheduleSlot, isMainShellWindowUrl } from './scheduleSlot.js';
import { GhostWorkspaceSlot, type WorkspaceSessionService } from './workspaceSlot.js';
import type { GhostTrustRegistry } from './ghostSignature.js';
import { GhostNotifySlot, sanitizeGhostNoticeText } from './notifySlot.js';
import { GhostBadgeSlot } from './badgeSlot.js';
import {
  clearGhostUnread,
  loadGhostUnread,
  markGhostUnread,
  readGhostUnread,
  relocateGhostUnread,
  type GhostUnreadEntry,
} from './ghostUnreadStore.js';
import { projectVisibleGhostUnread, selectRevokedGhostUnreadIds } from './ghostUnreadProjection.js';
import {
  getGhostControlPointInfo,
  listGhostControlPointCandidates,
  listGhostEventSourceCandidates,
  listGhostPickerModels,
  listGhostUiPrompts,
  publishedRouteModelsForGhost,
} from './ghostRuntimeQueriesCore.js';
import { GhostConfirmSlot } from './confirmSlot.js';
import {
  getGhostConfirmDialogBridge,
  initGhostConfirmDialogBridge,
} from './ghostConfirmDialogBridge.js';
import { GhostFormSlot } from './formSlot.js';
import { getGhostFormDialogBridge, initGhostFormDialogBridge } from './ghostFormDialogBridge.js';
import {
  createForgeOidcInstallMainWindowSender,
  forgeOidcInstallConfirmFacts,
  forgeInstallOriginForMembership,
  getForgeOidcInstallConfirmBridge,
  initForgeOidcInstallConfirmBridge,
} from './forgeOidcInstallConfirmBridge.js';
import {
  abortAllGhostInstallConsentPrompts,
  assertGhostEngineInterruptionConsent,
  obtainGhostInstallConsent,
  verifyGhostPackageApproval,
  type GhostInstallConsentDecision,
  type GhostInstallConsentPrompt,
} from './ghostInstallConsent.js';
import { createDesktopGhostPackageInstaller } from './ghostPackageInstall.desktop.js';
import { applyPersonalPluginUpdates, personalPluginContentHash } from './personalPluginUpdates.js';
import { packGhostDirToFile } from './forge.js';
import { snapshotInstalledGhostPackage } from './exportGhostPackage.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { GhostInstallConsentWindowBridge } from './ghostInstallConsentWindowBridge.js';
import { GhostNetworkSlot } from './networkSlot.js';
import {
  type ConnectionAudienceResolution,
  isConnectionSecretReady,
  isReservedConnectionPluginSlug,
  loadConnectionAudienceResolver,
  type ConnectionAudienceResolver,
} from './connectionAudienceResolver.js';
import {
  bindPendingMarketRecordToInspectedPackage,
  loadGhostFirstPartyFactsLoader,
  type GhostFirstPartyFactsLoader,
  type GhostFirstPartyFactsLoad,
  type GhostFirstPartyFactsOverrides,
  type GhostFirstPartyPendingMarketRecord,
  type GhostFirstPartyFactsPurpose,
} from './ghostFirstPartyFacts.js';
import {
  authorizeGhostTokenBroker,
  enterpriseModelRelayOrganization,
  captureLegacyFirstPartyEligibility,
  isTrustedMivoSecretAlias,
  isTrustedPublicMarketPackage,
} from './ghostFirstPartyPrivilege.js';
import { isTrustedXdGhostForScriptTarget } from './ghostTrustedXdTarget.js';
import { classifyGhostLocalUpdateSource, type GhostLocalUpdateSourceDecision } from './ghostLocalUpdateSource.js';
import { ghostTokenBrokerInstallError } from './ghostTokenBrokerInstallError.js';
import { ghostBrokerRedirectPortInstallError } from './ghostBrokerRedirectPort.js';
import { ConnectionTokenProvider, type IssuedConnectionToken } from './connectionTokenProvider.js';
import { GhostFsSlot } from './fsSlot.js';
import { HostStorageService } from './storageService.js';
import { createHostStorageProviders } from './storageProviders.js';
import { GhostLibrarySlot, registerLibraryQuit } from './librarySlot.js';
import { LibraryBindingStore, assertLibraryMetaOwner, relocateLibraryMetaOwner, toLibraryValidationMessage, validateLibraryCandidateLocation } from './libraryBinding.js';
import {
  LibraryVault,
  statfsFreeBytes,
  DEFAULT_LIBRARY_LIMITS,
  readLibraryOverviewCold,
  readLibraryUsageSnapshot,
} from './libraryVault.js';
import { getGhostHandoffStore, isGhostHandoffBusy } from './handoffStore.desktop.js';
export { getGhostHandoffStore } from './handoffStore.desktop.js';
import { LibraryStagingStore, relocateLibraryStagingOwner } from './libraryStaging.js';
import { LibrarySqlService, defaultLibraryDbWorkerPath } from './librarySqlService.js';
import { trashGhostLibrary } from './libraryTrash.js';
import {
  finishLegacyLibraryReattach,
  LibrarySwapNeedsRestartError,
  readLegacyLibraryReattachJournal,
  relocateOrAdoptLibraryMeta,
  startLegacyLibraryReattach,
  withPluginHeldForLibrarySwap,
  type LegacyLibraryReattachDeps,
} from './libraryLegacyReattach.js';
import { migrateGhostLibrary } from './libraryMigrate.js';
import { setGhostLibraryFileResolver } from './runtime/electronSandboxAdapter.js';
import {
  createBetterSqliteDatabase,
  resolveBetterSqliteModuleEntry,
  resolveBetterSqliteNativeBinding,
} from '../localDb/betterSqliteFactory.js';
import { getGhostGrantConfirmBridge } from './ghostGrantConfirmBridge.js';
import { getSessionFsSnapshot, getSessionRowSnapshot } from '../localDb/ipc/sessions.js';
import { getTeamByWorkerSession } from '../localDb/orcaTeamStore.js';
import { getDirDepositVault, getSaveDepositVault, isPathInsideDir } from './dirDeposit.js';
import { readInstalledGhostManifestSnapshot } from '../installedGhostManifest.js';
import {
  clearStalePluginPageActivityOnKeyChange,
  resolvePluginSessionCleanupKey,
  resolvePluginSessionInstallationKey,
} from './pluginSessionInstallationKey.js';
import { registerPluginUsageIpc } from '../plugin-usage/ipc.js';
import {
  capturePluginUsageOperationReporter,
  currentPluginUsageService,
  initializePluginUsageForegroundAdmission,
  invalidatePluginUsageEnabledSample,
  sampleEnabledPluginsOnForegroundInput,
  shouldSamplePluginUsageForegroundInput,
} from '../plugin-usage/current.js';
import { installPluginUsageForegroundInput } from '../plugin-usage/foregroundInput.js';
import { parsePluginViewUsageActivation, type PluginUsageEntryKind, type PluginUsageHandle, type PluginUsageOutcome } from '../../shared/pluginUsage.js';
import { findFeatureRetirement } from '../../shared/featureRetirements.js';
import { PluginInvocations, type InvocationSource, type PluginInvocationObserver } from '../plugin-usage/invocations.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { collectEnabledPluginUsageSample, pluginUsageIdentity } from '../plugin-usage/identity.js';
import {
  ghostManifestDigest,
  PluginMarketLedger,
  type PluginMarketInstallationRecord,
} from '../plugin-market/ledger.js';
import {
  installedMarketManifestIdentity,
  type InstalledMarketManifestIdentity,
} from '../plugin-market/installedManifestIdentity.js';
import { createOrganizationPrefixStore } from '../plugin-market/organizationPrefixStore.js';
import {
  type GhostSubscriptionGateway,
  GhostActivityTracker,
  GhostTurnTranslator,
  createGhostPrimarySessionFocusTracker,
  createGhostSessionFocusTracker,
  GhostTapPendingQueue,
  GhostTurnOriginTracker,
  resolveGhostPrimarySessionId,
  type GhostInteractionActivityKind,
  type MinimalAgentEvent,
} from './subscriptionGateway.js';
import { GhostTaskEventIndex } from './taskEventIndex.js';
import {
  CINDY_GITHUB_PR_CARD_TOOL,
  TurnPrPublishTracker,
  isPrPublishFallbackTurnOrigin,
  runPublishedPrCardFallback,
} from './prPublishFallback.js';
import { classifyGhostVisibility } from './ghostVisibility.desktop.js';
import { workdirWriteVerdict } from './fsSlot.js';
import {
  buildGhostHostCapabilities,
  deriveGhostSessionContext,
  toGhostSessionContextSnapshot,
} from '../../shared/ghost.js';
import type { PrRef } from '../git-context/prRefExtractor.js';
import { trackCardPrRefs } from '../git-context/prRefsStore.js';
import { setTaskChangeListener } from '../localDb/taskEvents.js';
import {
  GhostExternalLinkGate,
  GhostPreviewGate,
  parseGhostPanelMediaUrl,
  resolveGhostPanelMedia,
} from './previewGate.js';
import { runGhostExternalLinkNavigation } from './ghostExternalLinkNavigation.js';
import { runGhostPreviewNavigation } from './ghostPreviewNavigation.js';
import { ownerScopedGhostPartitionForInstalledGhost, resolveGhostWebviewPartitionClaim } from './ghostWebviewPartition.js';
import { createGhostResourceUsageReader } from './ghostResourceUsage.js';
import {
  ghostSecretSaved,
  readGhostOauthManifestForUninstall,
  readGhostSecret,
  readGhostSecretStrict,
  getProviderSecretStore,
  readCustomProviderKey,
  readGhostSecretTail,
  removeGhostSecret,
  migrateGhostSecrets,
  removeGhostSecrets,
  listGhostAccountReferenceKeys,
  migrateInstalledGhostSecretAliases,
  storeGhostSecret,
} from '../secrets/providerSecretStore.js';
import { getActiveCatalog, getXdGatewayModels } from '../maker-host/active-catalog.js';
import {
  getGrokAccessToken,
  getGrokOAuthCredentialGeneration,
  hasGrokOAuthLogin,
} from '../maker-host/grok-oauth-login.desktop.js';
import { invalidateXaiBridgeAuth } from '../maker-host/xai-auth-invalidation-host.js';
import {
  isModelDisabled,
  isModelDisabledWithUniqueLegacyBasename,
  isProviderDisabled,
  type MediaCapability,
  type ProviderView,
  type Provider,
  type ProviderMediaModel,
  xaiApiOfficialRuntimeAgents,
  XAI_API_CUSTOM_PROVIDER_ID,
} from '@cindy/model-providers';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { isCatalogMediaModelVisible } from './mediaDisplayVisibility.js';
import { readProviderOrder } from '../maker-host/provider-order-store.js';
import { getGhostGithubReleaseRepository } from '@cindy/plugin-protocol';
import { GHOST_FEATURE_MODELS_PUBLIC_PRICES } from '@cindy/plugin-protocol';
import { GITHUB_PLUGIN_RELEASE_PROGRESS_CHANNEL, type GithubPluginReleaseInstallResult } from '../../shared/githubPluginRelease.js';
import { checkGithubPluginRelease, downloadGithubPluginRelease, findGithubPluginInstall, installCheckedGithubPluginRelease, parseGithubPluginReleaseSource } from './githubPluginRelease.js';
import { compareAppUpdateVersions } from '../updateVersionPolicy.js';
import { guardedOutboundFetch, outboundFetch, createOutboundHttpAgent } from '../maker-host/outbound-fetch.desktop.js';
import { setGhostToolApprovalResolver } from '../maker-host/mcp-tool-approval-policy.js';
import {
  createHostToolRuntime,
  disposePluginHostTools,
  hasPluginHostTools,
  hostServiceCatalog,
  reconcilePluginHostTools,
} from '../mcp-integrations/hostToolCaller.js';
import { getDesktopHostTerminalService } from '../terminal/terminalService.desktop.js';
import { handlePluginHostToolRequest, resolvePendingGhostCallSessionIds, type PluginHostToolGhost } from './hostToolSlot.js';
import { withPluginSchedulerApproval } from './pluginSchedulerApproval.js';
import { getSharedGhCliTokenSource, invalidateSharedGhCliTokenSource } from '../git-context/ghCliTokenSource.js';
import { openGithubSignIn, readLocalGithubToken } from '../git-context/githubSetupIpc.js';
import { connectGithubDevice, githubDeviceLoginAvailable, startGithubDeviceLogin } from '../git-context/githubDeviceLogin.js';
import { bindingStore } from '../im/binding.js';
import { copyPrivateDeviceCode } from '../plugin-oauth/deviceCodeClipboard.js';
import { hasCodexOAuthLoginReadOnly } from '../maker-host/codex-oauth-readiness.js';
import { getEffectiveAuxiliaryModelLabel } from '../utility-model/resolveAuxiliaryModelChain.js';
import { isKnownEmbeddingModel } from '@cindy/embedding-client';
import { resolveOneshotCatalogModel } from '../utility-model/textOneshotPinOptions.js';
import { hasOneshotProviderCredential } from '../utility-model/oneshotProviderUsability.js';
import { readGhostCindyInflightLimit, relocateGhostCindyPrefs } from './cindyPrefsStore.js';
import { createGhostComposerListHandler, withGhostComposerHostRead, type GhostComposerHostRead } from './ghostComposerIpc.js';
import { createGhostDisplayListHandler } from './ghostDisplayListIpc.js';
import { GHOST_COMPOSER_LIST_CHANNEL } from '../../shared/ghostComposer.js';
import {
  isGhostDisabledForWorkdir,
  listDisabledGhostIdsForWorkdir,
  normalizeWorkdirKey,
  relocateGhostWorkdirPrefs,
  setGhostDisabledForWorkdir,
} from './ghostWorkdirPrefs.js';
import {
  forgetGhostRecentUsage,
  loadGhostRecentIds,
  markGhostRecentlyUsed,
  relocateGhostRecentUsage,
} from './ghostRecentUsageStore.js';
import { createXaiImageChannel } from './xaiImageClient.js';
import {
  getCindyVideoProviderRegistry,
  withCindyMediaBillingSession,
} from '../mcp-integrations/cindyProxyMedia.js';
import { getCindyProxySearchService } from '../mcp-integrations/cindyProxySearch.js';
import { normalizeImageParameters } from '../cindy-media/imageParameters.js';
import { ImageChannelRegistry, decodeImageResponse } from './imageChannelRegistry.js';
import { getCustomProvider } from '../maker-host/custom-provider-store.js';
import { isProviderRouteMutationInProgress, getProviderRouteCredentialRevision } from '../maker-host/provider-route.js';
import { geminiImageAgent, geminiImageConnectionId, resolveGeminiImageKey, savedGeminiRouteMatches } from '../maker-host/gemini-image-connection.js';
import { createGeminiImageChannel } from './geminiImageClient.js';
import { createCodexImageChannel } from './codexImageClient.js';
import { codexImageAccountKind, createAccountCodexImageChannel, getCodexImageAuthBinding } from './codexImageAuthBinding.js';
import { createGatewayImageClient } from '../cindy-proxy-media/api/gatewayImageClient.js';
import {
  createByokImageChannel,
  pruneDynamicImageChannels,
  registerByokImageChannels,
} from './byokImageChannel.js';
import { createCustomImageChannel, registerCustomImageChannels } from './customImageChannel.js';
import { readByokCredential, readByokInferenceBase } from '../model-access/byokCredentials.js';
import type { AgentKind } from '@cindy/model-providers';
import { resolveCustomMediaConnection, isCustomVideoProvider, customMediaAgents as declaredCustomMediaAgents, customMediaGuideProtocol, mediaGuideScope, mediaGuideTarget, isCustomMediaGuideProvider } from './customMediaConnection.js';
import { videoConnectionRevision } from '../cindy-media/customVideoProtocol.js';
import { createXaiVideoProviders } from '../cindy-proxy-media/video/providers/xai.js';
import * as blobStore from '../cindy-media/blobStore.desktop.js';
import { callCindyMedia } from '../cindy-media/invocationService.js';
import { invokeLegacyMedia, legacyVideoReceipt } from '../cindy-media/legacyMediaInvocation.js';
import { createMediaDownloadContext } from '../cindy-media/mediaDownloadApproval.js';
import { probeImageSize } from './imageProbe.js';
import { canShareSubscriptionImage } from '../cindy-media/sharedSubscriptionImage.js';
import {
  configureProviderMediaRuntime,
  listProviderMediaModels,
  type ProviderMediaRuntimeModel,
  type ProviderVideoConnection,
} from '../cindy-media/providerMediaRuntime.js';
import { loadPluginMediaAvailability } from './pluginMediaCatalogFallback.js';
import * as ledger from '../cindy-media/ledger.js';
import { ingestMedia, supportedMime } from '../cindy-media/ingest.js';
import { captureMediaRefCompensationScope, withMediaRefCompensation } from '../cindy-media/refCompensationJournal.desktop.js';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime.js';
import { recordGhostCallMedia } from './ghostMediaLedger.js';
import { resolveGhostMediaHandoverTarget } from './ghostMediaHandoverTargetTracker.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { ghostSetupNavigationForAction } from './ghostSetupNavigation.js';
import { assessPluginSetup, pluginSetupProbes, pluginOauthReauthSuggestion } from './pluginSetupService.js';
import { resolveGatewayConnection } from '../model-access/gatewayConnection.js';
import { createPluginMediaRequester } from '../model-access/pluginMediaRequest.js';
import { isModelAccessReady, isModelAccessTransientlyUnavailable } from '../model-access/readiness.js';
import {
  fetchMediaInvocationGuide,
  filterEnabledGatewayMediaModels,
  isMediaModelExecutable,
  isMediaModelExecutableForLegacyInput,
  listExecutableMediaModels,
  supportsMediaCapability,
} from '../model-access/mediaModels.js';
// ⚠️ 下面三个依赖必须保持模块顶层静态 import,禁止改回函数内 await import():
// 运行时 import() 会被 Rollup 编译成跨 chunk 的 require(尤其 drizzle-orm 会拆独立
// chunk),而 bootstrap chunk 因 conf(electron-store 依赖)的模块副作用
// delete require.cache[__filename] 不在 CJS 缓存里——跨 chunk require 会把整个
// 主进程 bundle 重新求值,启动副作用全量重跑直至 IPC 二次注册抛错,反复触发即
// 主进程 OOM(2026-07-12 实事故,详见 bootstrap-electron.ts 末尾的缓存自愈注释)。
import { getCurrentDbClientUserId, getDbClient } from '../localDb/client/current.js';
import * as localDbSchema from '../localDb/schema.js';
import { eq } from 'drizzle-orm';
import { requireAppCapability } from '../appCapabilities.js';
import {
  acknowledgeRecoveredLegacyGhosts,
  getLegacyGhostRecoveryStatus,
  hasLegacyOwnerNamespaceClaim,
  listLegacyOwnerProjectionRoots,
  listLegacyGhostPluginSources,
  listLegacyGhostTombstoneRoots,
  recoverLegacyGhostPlugins,
} from '../ownerNamespaceMigration.js';
import {
  LEGACY_GHOST_RECOVERY_RETRY_CHANNEL,
  LEGACY_GHOST_RECOVERY_STATUS_CHANNEL,
  createLegacyGhostRecoveryIpcHandlers,
} from './legacyGhostRecoveryIpc.js';
import type { LegacyGhostRecoveryStatus } from '../../shared/legacyGhostRecovery.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';

/**
 * 意识仓库的进程级单例 + IPC 注册。
 *
 * channel 约定(前缀 ghosts:):
 * - list (sendSync):renderer 首帧同步拉已装意识清单 —— 意识面板要和内置
 *   面板同帧注册进布局引擎,禁止「先渲染缺面板的布局再补」(设计规范规则 7),
 *   与 layout:get 同模式。目录扫描极小,同步读不卡启动。
 * - install (invoke):装入本地 .cindy 文件;失败按分类 throwIpcError。
 * - uninstall (invoke):按 id 卸下。
 * - setup-status (invoke):按 id 判定配置就绪度(插件页「使用」前置门,
 *   判定真身 ghostSetupStatus.ts;未装 NOT_FOUND)。
 * - changed (main → renderer 广播):全量已装清单,多窗口热更新。
 */

const log = createLogger('brain');

/** Attach the main-owned data-owner boundary to ghost UI pushes. */
function getGhostOwnerPushStamp(): DataOwnerPushStamp | undefined {
  try {
    return getActiveDataOwnerPushStamp();
  } catch {
    // Tests and very early bootstrap may not have an app-session store yet.
    return undefined;
  }
}

function isSameGhostOwnerStamp(a: DataOwnerPushStamp, b: DataOwnerPushStamp): boolean {
  return a.dataOwnerId === b.dataOwnerId && a.ownerGeneration === b.ownerGeneration;
}

function isGhostOwnerStampCurrent(ownerStamp: DataOwnerPushStamp | undefined): boolean {
  if (ownerStamp === undefined) return true;
  const current = getGhostOwnerPushStamp();
  return current !== undefined && isSameGhostOwnerStamp(ownerStamp, current);
}

function sendGhostWindowPush(
  window: BrowserWindow,
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): void {
  sendGhostContentsPush(window.webContents, channel, payload, ownerStamp);
}

function sendGhostContentsPush(
  contents: WebContents,
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): void {
  if (ownerStamp !== undefined && !isGhostOwnerStampCurrent(ownerStamp)) return;
  const stamp = ownerStamp ?? getGhostOwnerPushStamp();
  // The initial pre-auth bootstrap has no meaningful boundary yet. Keep the
  // old Electron call shape there; every committed owner carries a stamp.
  if (stamp === undefined || (stamp.dataOwnerId === null && stamp.ownerGeneration === 0)) {
    contents.send(channel, payload);
  } else {
    contents.send(channel, payload, stamp);
  }
}

function broadcastGhostWindowPush(
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) sendGhostWindowPush(window, channel, payload, ownerStamp);
  }
}

function sendGhostTrustedWindowPush(
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): number {
  let sent = 0;
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed() || !isTrustedAppRendererWindow(window)) continue;
    sendGhostWindowPush(window, channel, payload, ownerStamp);
    sent += 1;
  }
  return sent;
}

/**
 * 电子脑管子与 settingsHtml `/app-context` 共用,避免 region / locale 两条口径漂移。
 * dev 区域(第三系统身份,2026-07-20)对意识映射为 'cn':意识契约
 * GhostAppRegion 维持 cn|global 两值(FORGE_GUIDE §4.1 不变),dev 的行为
 * 语义本就归 cn 系,意识按区域选公开配置时应与 cn 同待遇。
 */
function currentGhostAppContext() {
  const region: GhostAppRegion = CURRENT_CINDY_REGION === 'global' ? 'global' : 'cn';
  return {
    ok: true as const,
    context: { region, ...ghostAppContextLanguages(getResolvedMainLocale()) },
  };
}

let managerSingleton: GhostManager | null = null;
let ghostSetupManifestTrackerSingleton: GhostSetupManifestTracker | null = null;

function getGhostSetupManifestTracker(): GhostSetupManifestTracker {
  if (!ghostSetupManifestTrackerSingleton) {
    ghostSetupManifestTrackerSingleton = new GhostSetupManifestTracker(
      getGhostSetupChangeBus(),
      isGhostAvailableForActiveSession,
    );
  }
  return ghostSetupManifestTrackerSingleton;
}

const ghostMutationCoordinator = new GhostMutationCoordinator();

/**
 * Capture the stable owner before a mutation performs any asynchronous
 * preparation that cannot safely hold a lease (for example, user approval).
 */
function captureGhostMutationOwner(): ActiveAppSession {
  if (isAppSessionBoundaryPending()) {
    throw new Error('账号切换中，已取消本次 Plugin 操作');
  }
  return getActiveAppSession();
}

function isSameGhostMutationOwner(expectedOwner: ActiveAppSession): boolean {
  if (isAppSessionBoundaryPending()) return false;
  const currentOwner = getActiveAppSession();
  return (
    currentOwner.mode === expectedOwner.mode &&
    currentOwner.dataOwnerId === expectedOwner.dataOwnerId &&
    currentOwner.generation === expectedOwner.generation
  );
}

/**
 * Acquire a lease for a market/local Ghost filesystem mutation. When an owner
 * was captured before asynchronous preparation, generation equality prevents
 * a completed account switch from turning a stale approval into a mutation for
 * the new owner. New leases also fail closed while a boundary is still active.
 */
function beginGhostMutation(expectedOwner?: ActiveAppSession): () => void {
  if (isAppSessionBoundaryPending()) {
    throw new Error('账号切换中，已取消本次 Plugin 操作');
  }
  const currentOwner = getActiveAppSession();
  if (expectedOwner) {
    if (
      currentOwner.mode !== expectedOwner.mode ||
      currentOwner.dataOwnerId !== expectedOwner.dataOwnerId ||
      currentOwner.generation !== expectedOwner.generation
    ) {
      throw new Error('账号已切换，已取消本次 Plugin 操作');
    }
  }
  return ghostMutationCoordinator.acquire();
}

/** MCP calls hold the same owner lease across setup, grant confirmation, and dispatch. */
export function captureGhostMutationOwnerForMcp(): ActiveAppSession {
  return captureGhostMutationOwner();
}

export function acquireGhostMutationLeaseForMcp(expectedOwner: ActiveAppSession): () => void {
  return beginGhostMutation(expectedOwner);
}

/** Reuses the existing official gh-cli credential source; no plugin changes or token IPC. */
export async function connectGhostGithubAccount(input: {
  sessionId: string; reauthorize?: boolean; signal?: AbortSignal; assertCurrent(): void;
}): Promise<Record<string, unknown> | null> {
  const ghost = findAvailableGhost('cindy-github');
  if (!ghost || !isCindyOfficialTrustInfo(ghost.trust)
    || !ghost.manifest.network?.secrets?.some(secret => secret.source === 'gh-cli')) return null;
  const owner = captureGhostMutationOwner();
  return connectGithubDevice({ ...input, ghost: { id: ghost.manifest.id, name: ghost.manifest.name },
    assertCurrent: () => {
      input.assertCurrent();
      const current = findAvailableGhost('cindy-github');
      if (!ghostOwnerScope.isStable?.(owner) || !current || current.dir !== ghost.dir
        || !isCindyOfficialTrustInfo(current.trust) || JSON.stringify(current.approval) !== JSON.stringify(ghost.approval))
        throw new Error('AUTH_FAILED');
    } }, {
    available: githubDeviceLoginAvailable,
    probe: () => getSharedGhCliTokenSource().probeAvailability(),
    start: startGithubDeviceLogin,
    acquireCommitLease: () => beginGhostMutation(owner),
    invalidateTokenCache: invalidateSharedGhCliTokenSource,
    openCard: cardInput => {
      const bridge = getGhostSetupInteractionBridge();
      if (!bridge) throw new Error('AUTH_FAILED');
      return openDeviceAuthorizationCard(cardInput, { bridge,
        openExternal: url => shell.openExternal(url),
        copyDeviceCode: code => copyPrivateDeviceCode(clipboard, code),
        copy: { title: authorizationText('pluginDeviceAuthorization.githubTitle'),
          description: authorizationText('pluginDeviceAuthorization.githubDescription') } });
    },
  });
}

function isSameAppSession(a: ActiveAppSession, b: ActiveAppSession): boolean {
  return a.mode === b.mode && a.dataOwnerId === b.dataOwnerId && a.generation === b.generation;
}

const ghostOwnerScope: GhostOwnerScope = {
  capture: () => captureGhostMutationOwner(),
  isCurrent: (scope) =>
    !!scope && isSameAppSession(scope as ActiveAppSession, getActiveAppSession()),
  isStable: (scope) =>
    !!scope &&
    !isAppSessionBoundaryPending() &&
    isSameAppSession(scope as ActiveAppSession, getActiveAppSession()),
  onInvalidated: (ghostId) => {
    try {
      getGhostRuntime().stop(ghostId);
    } catch (error) {
      log.warn('stale Ghost owner runtime stop failed', {
        ghostId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
};

function currentLegacyGhostMigrationSession(): {
  mode: ActiveAppSession['mode'];
  dataOwnerId: string | null;
  user: { id: string } | null;
} {
  const session = getActiveAppSession();
  return {
    mode: session.mode,
    dataOwnerId: session.dataOwnerId,
    user: session.mode === 'cloud' && session.dataOwnerId ? { id: session.dataOwnerId } : null,
  };
}

function getLegacyGhostRecoveryStatusForActiveSession(): LegacyGhostRecoveryStatus {
  const ownerId = getActiveAppSession().dataOwnerId;
  const excludedBuiltinIds =
    ownerId === null
      ? new Set<string>()
      : new Set(
          listLegacyGhostTombstoneRoots(ownerId, app.getPath('userData')).flatMap((root) => {
            try {
              return readBuiltinTombstones(root);
            } catch (err) {
              // 一份损坏的 legacy .builtin-provisioning.json 不能打死整个恢复入口(状态查询
              // 与重试都经此)。降级为"该根无墓碑"并记录;漏掉的 builtin 排除仍由 backfill 的
              // isTrustedBundledId 闸兜底,不会因此把随包 id 误迁 —— 对齐 ghosts:builtin-status
              // 的降级语义,而不是让 recovery UI 整体不可用(§5 恢复入口必须可用)。
              log.warn(
                'legacy builtin tombstone root unreadable during recovery status; treated as empty',
                {
                  root,
                  error: err instanceof Error ? err.message : String(err),
                },
              );
              return [] as string[];
            }
          }),
        );
  const reservedBuiltinCommands = new Set(
    listEligibleBuiltinCommands(
      builtinSeedRootDirs(),
      currentProvisionIdentity(),
      excludedBuiltinIds,
      log,
    ),
  );
  return getLegacyGhostRecoveryStatus(
    currentLegacyGhostMigrationSession(),
    undefined,
    isAppSessionBoundaryPending(),
    {
      reservedCommands: reservedBuiltinCommands,
      rejectReservedIds: app.isPackaged,
    },
  );
}

async function retryLegacyGhostRecoveryForActiveSession(): Promise<LegacyGhostRecoveryStatus> {
  const expectedOwner = captureGhostMutationOwner();
  if (expectedOwner.mode !== 'cloud' || !expectedOwner.dataOwnerId) {
    return getLegacyGhostRecoveryStatusForActiveSession();
  }
  const initialStatus = getLegacyGhostRecoveryStatusForActiveSession();
  if (!initialStatus.canRetry) return initialStatus;
  if (initialStatus.deferredReason === 'legacy-discovery-incomplete') return initialStatus;

  const releaseMutation = beginGhostMutation(expectedOwner);
  try {
    const shouldAbort = (): boolean =>
      isAppSessionBoundaryPending() || !isSameAppSession(expectedOwner, getActiveAppSession());
    if (shouldAbort()) return getLegacyGhostRecoveryStatusForActiveSession();
    const authorizedStatus = getLegacyGhostRecoveryStatusForActiveSession();
    if (!authorizedStatus.canRetry) return authorizedStatus;
    if (authorizedStatus.deferredReason === 'legacy-discovery-incomplete') return authorizedStatus;

    const existingGhosts = getGhostManager().list();
    const existingGhostById = new Map(existingGhosts.map((ghost) => [installedGhostStoragePart(ghost), ghost]));
    const existingGhostDirs = new Map(
      existingGhosts.map((ghost) => [installedGhostStoragePart(ghost), ghost.dir]),
    );
    type StoppedActiveGhost = {
      ghost: InstalledGhost;
      browserRuntimeRunning: boolean;
      nodeRuntimeRunning: boolean;
    };
    const stoppedActiveGhosts = new Map<string, StoppedActiveGhost>();
    const legacySources = listLegacyGhostPluginSources(
      expectedOwner.dataOwnerId,
      app.getPath('userData'),
    );
    const excludedBuiltinIds = new Set(
      listLegacyGhostTombstoneRoots(expectedOwner.dataOwnerId, app.getPath('userData')).flatMap(
        (root) => readBuiltinTombstones(root),
      ),
    );
    const reservedBuiltinCommands = new Set(
      listEligibleBuiltinCommands(
        builtinSeedRootDirs(),
        currentProvisionIdentity(),
        excludedBuiltinIds,
        log,
      ),
    );
    for (const source of legacySources) {
      const activeDir = existingGhostDirs.get(source.id);
      if (activeDir !== undefined && path.resolve(activeDir) !== path.resolve(source.dir)) continue;
      const browserRuntimeRunning = getGhostRuntime().stateOf(source.id) === 'running';
      const nodeRuntimeRunning = getGhostNodeRuntimeBroker().stateOf(source.id) === 'running';
      getGhostRuntime().stop(source.id);
      getGhostNodeRuntimeBroker().stop(source.id);
      const activeGhost = existingGhostById.get(source.id);
      if (activeGhost) {
        stoppedActiveGhosts.set(source.id, {
          ghost: activeGhost,
          browserRuntimeRunning,
          nodeRuntimeRunning,
        });
      }
    }
    const restoreGhostRuntimes = (ghost: InstalledGhost, stopped: StoppedActiveGhost): void => {
      spawnIfResident(ghost);
      if (
        stopped.browserRuntimeRunning &&
        !isResidentBrowserGhost(ghost.manifest) &&
        isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)) &&
        ghost.enabled
      ) {
        void getGhostRuntime()
          .spawn(ghost)
          .catch((error) =>
            log.warn('recovery on-demand ghost spawn error', {
              id: ghost.manifest.id,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      }
      if (
        stopped.nodeRuntimeRunning &&
        ghost.manifest.node?.lifecycle !== 'resident' &&
        isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)) &&
        ghost.enabled
      ) {
        void getGhostNodeRuntimeBroker()
          .startForRecovery(ghost)
          .catch((error) =>
            log.warn('recovery on-demand ghost node spawn error', {
              id: ghost.manifest.id,
              error: error instanceof Error ? error.message : String(error),
            }),
          );
      }
    };
    const restartStoppedActiveGhosts = (): void => {
      for (const stopped of stoppedActiveGhosts.values()) {
        restoreGhostRuntimes(stopped.ghost, stopped);
      }
    };
    let result;
    try {
      result = await recoverLegacyGhostPlugins(
        {
          mode: 'cloud',
          dataOwnerId: expectedOwner.dataOwnerId,
          user: { id: expectedOwner.dataOwnerId },
        },
        undefined,
        {
          shouldAbort,
          reservedCommands: reservedBuiltinCommands,
          rejectReservedIds: app.isPackaged,
        },
      );
    } catch (error) {
      if (!shouldAbort()) restartStoppedActiveGhosts();
      throw error;
    }
    if (shouldAbort()) return getLegacyGhostRecoveryStatusForActiveSession();
    if (result.moved === 0 && !result.provisioningStateMoved && !result.recoveredIds?.length) {
      restartStoppedActiveGhosts();
      return getLegacyGhostRecoveryStatusForActiveSession();
    }
    if (result.moved > 0 || result.provisioningStateMoved || result.recoveredIds?.length) {
      brainRootCache = null;
      const restoredBeforeReconcile = getGhostManager().list();
      const movedGhostIds = new Set<string>();
      for (const ghost of restoredBeforeReconcile) {
        const instanceId = installedGhostStoragePart(ghost);
        const previousDir = existingGhostDirs.get(instanceId);
        if (previousDir !== undefined && path.resolve(previousDir) !== path.resolve(ghost.dir)) {
          movedGhostIds.add(instanceId);
          getGhostRuntime().stop(installedGhostStoragePart(ghost));
          getGhostNodeRuntimeBroker().stop(installedGhostStoragePart(ghost));
        }
      }
      // 只有 owner recovery 在 rename 前写入并在本轮确认的 durable marker 才能进入
      // receipt backfill。不能从安装根扫描结果推断“刚搬入”，否则同一时间窗内由其他
      // 写者放入的无 receipt 目录会被当成 legacy 事实自动铸造批准。
      const recoveredLegacyIds = [...(result.recoveredIds ?? [])];
      if (recoveredLegacyIds.length > 0) {
        try {
          const expectedApprovalProjectionSha256ById =
            result.recoveredApprovalProjectionSha256ById ?? {};
          const backfill = await getGhostManager().backfillRecoveredLegacyGhosts(
            recoveredLegacyIds,
            {
              includePending: true,
              expectedApprovalProjectionSha256ById,
            },
          );
          const pending = new Set(backfill.pending ?? []);
          const failed = new Set(backfill.failed);
          await acknowledgeRecoveredLegacyGhosts(
            expectedOwner.dataOwnerId,
            recoveredLegacyIds.filter((id) => !pending.has(id) && !failed.has(id)),
          );
        } catch (err) {
          log.warn('recovered legacy ghost backfill pass failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const builtinReconcileSucceeded =
        result.deferredReason !== 'concurrent-live-instances' &&
        (await scheduleBuiltinReconcile('legacy-recovery')) === 'completed';
      if (shouldAbort()) return getLegacyGhostRecoveryStatusForActiveSession();
      const ghosts = getGhostManager().list();
      for (const ghost of ghosts) {
        const instanceId = installedGhostStoragePart(ghost);
        const previousDir = existingGhostDirs.get(instanceId);
        const relocatedExistingGhost =
          movedGhostIds.has(instanceId) ||
          (previousDir !== undefined && path.resolve(previousDir) !== path.resolve(ghost.dir));
        if (relocatedExistingGhost) ensureGhostProtocolRegistered(ghost);
        const stopped = stoppedActiveGhosts.get(instanceId);
        if (relocatedExistingGhost && stopped) {
          restoreGhostRuntimes(ghost, stopped);
        } else if (builtinReconcileSucceeded && previousDir === undefined) {
          spawnIfResident(ghost);
        }
      }
      broadcastGhostsChanged(ghosts);
    }
    return getLegacyGhostRecoveryStatusForActiveSession();
  } finally {
    releaseMutation();
  }
}

/** Wait until all owner-bound Ghost filesystem mutations have finished. */
export function waitForGhostMutations(): Promise<void> {
  return ghostMutationCoordinator.waitForIdle();
}

/** Account-managed built-ins are unavailable outside a verified cloud session. */
export function isGhostAvailableForActiveSession(id: string): boolean {
  return isGhostAvailableForSessionIn(managerSingleton, id);
}

function availableGhosts(): InstalledGhost[] {
  return availableGhostsIn(getGhostManager);
}

function projectGhostForRenderer(ghost: InstalledGhost): InstalledGhost {
  try {
    const runtimeManifest = ghost.manifest;
    const storeId = installedGhostStoragePart(ghost);
    const oauthManager = getGhostOauthAccountManager();
    const expiredAccountCount = (runtimeManifest.network?.secrets ?? []).reduce(
      (count, secret) =>
        secret.source === 'oauth' && secret.oauth
          ? count +
            oauthManager.clientMigrationExpiredAccountCount(storeId, secret.key)
          : count,
      0,
    );
    const suggest = getGhostOauthReauthSuggest(runtimeManifest, storeId);
    return {
      ...ghost,
      ...(expiredAccountCount > 0 ? { oauthAuthorizationExpired: { expiredAccountCount } } : {}),
      ...(suggest
        ? {
            oauthScopeStale: {
              secretKey: suggest.secretKey,
              missingScopeCount: suggest.missingScopeCount,
            },
          }
        : {}),
    };
  } catch (error) {
    // OAuth 展示投影是提示面，保险库异常不能让插件清单整体消失。
    log.warn('ghost oauth renderer projection omitted', {
      ghostId: ghost.manifest.id,
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return ghost;
  }
}

function findAvailableGhost(id: string, namespace?: string | null): InstalledGhost | null {
  const resolved = resolveInstalledGhost(availableGhosts(), id, namespace);
  return resolved.status === 'unique' ? resolved.ghost : null;
}

export function findGhostForInstanceId(id: string, namespace?: string | null): InstalledGhost | null {
  return findGhostForInstanceIdIn({ getGhostManager, isGhostAvailableForActiveSession, availableGhosts }, id, namespace);
}

function libraryStorageKeyFor(id: string): string | null {
  return resolvePluginLibraryStorageKey(id, findGhostForInstanceId(id));
}

function findGhostForPhysicalStoragePart(id: string): InstalledGhost | null {
  return availableGhosts().find((ghost) => installedGhostStoragePart(ghost) === id) ?? null;
}

/**
 * The account the user connected for this GitLab instance in the official GitLab plugin.
 * Only for the host's read-only merge request status (same instance); a disabled,
 * unapproved or look-alike plugin is never borrowed from.
 */
export function resolveGitlabPluginToken(host: string): string | null {
  const ghost = findGhostForPhysicalStoragePart(CINDY_GITLAB_GHOST_ID);
  if (ghost?.manifest.id !== CINDY_GITLAB_GHOST_ID || !ghost.enabled || ghost.approval?.state !== 'approved') {
    return null;
  }
  if (!ghost.manifest.network?.connections?.some((decl) => decl.key === CINDY_GITLAB_CONNECTION_KEY)) return null;
  return getGhostConnectionManager().resolveTokenByHost(CINDY_GITLAB_GHOST_ID, CINDY_GITLAB_CONNECTION_KEY, host);
}

/** Runtime-authorized lookup for integrations outside this module. */
export function findAvailableGhostForAuthorization(
  id: string,
  namespace?: string | null,
): InstalledGhost | null {
  return findAvailableGhost(id, namespace);
}

export function listAvailableGhostsForAuthorization(): InstalledGhost[] {
  return availableGhosts();
}

let fileOpenerSlotSingleton: GhostFileOpenerSlot | null = null;
function getGhostFileOpenerSlot(): GhostFileOpenerSlot {
  if (!fileOpenerSlotSingleton) {
    fileOpenerSlotSingleton = new GhostFileOpenerSlot({
      listGhosts: availableGhosts,
      instanceId: installedGhostStoragePart,
      isEnabledByUser: isPluginFileOpenerEnabled,
      isRunning: (id) => getGhostRuntime().stateOf(id) === 'running',
      wake: async (ghost) => {
        const r = await getGhostRuntime().spawnForTool(ghost);
        if (!r.ok) throw new Error(r.reason);
      },
      isCurrent: (ghost) => {
        const id = installedGhostStoragePart(ghost);
        const current = findGhostForInstanceId(id);
        return current?.enabled === true && isPluginFileOpenerEnabled(id) &&
          ghostInstallApprovalToken(current.approval) === ghostInstallApprovalToken(ghost.approval);
      },
      send: (id, payload) => sendToGhostLogic(id, payload),
      log,
    });
  }
  return fileOpenerSlotSingleton;
}

/**
 * 「用系统默认应用打开」前先问声明了该扩展名的插件(`fileOpener`)。未处理时调用方照常
 * 交给系统默认应用;调用方负责只传本机原件(不传其它电脑文件的缓存副本)。
 */
export function openFileWithPluginFileOpener(
  filePath: string,
  requestIsCurrent: () => boolean,
): Promise<GhostFileOpenOutcome> {
  return getGhostFileOpenerSlot().open(filePath, requestIsCurrent);
}

/** Discovery may yield, but never carries an old owner's results into a new account. */
export async function listInstalledGhostsAsync(): Promise<InstalledGhost[]> {
  return listInstalledGhostsForOwner(ghostOwnerScope, getGhostManager);
}

export async function listAvailableGhostsAsync(): Promise<InstalledGhost[]> {
  return listAvailableGhostsFrom(listInstalledGhostsAsync);
}

/** Notification discovery is indexed; exact live approvals remain the delivery boundary. */
async function listGhostNotificationCandidates(): Promise<InstalledGhost[]> {
  const owner = ghostOwnerScope.capture();
  if (!ghostOwnerScope.isCurrent(owner) || !ghostOwnerScope.isStable(owner)) return [];
  const ghosts = await getGhostManager().listNotificationCandidatesAsync();
  if (!ghostOwnerScope.isCurrent(owner) || !ghostOwnerScope.isStable(owner)) return [];
  const accountServices = getAppCapabilities().canUseCindyAccountServices;
  return ghosts.filter(ghost => accountServices || !ghostRequiresCindyAccount(ghost.manifest));
}

function findGhostNotificationTarget(instanceKey: string): InstalledGhost | null {
  if (isAppSessionBoundaryPending()) return null;
  const ghost = getGhostManager().findInstalledInstance(instanceKey);
  if (!ghost || (!getAppCapabilities().canUseCindyAccountServices && ghostRequiresCindyAccount(ghost.manifest))) return null;
  return ghost;
}

export function findTrustedXdGhostForScript(id: string): InstalledGhost | null {
  const ghost = findAvailableGhostForAuthorization(id, 'xd') ?? findAvailableGhostForAuthorization(id);
  if (!ghost) return null;
  const storagePart = installedGhostStoragePart(ghost);
  const loaded = loadGhostFirstPartyFactsForGhost(storagePart, 'runtime');
  return isTrustedXdGhostForScriptTarget(ghost, loaded, getGhostManager().isPendingLegacyNamespace(storagePart))
    ? ghost : null;
}

/** Private settings projection; it carries no capability pins. */
export function getHostPluginPreferenceContext() {
  return availableGhosts().map(ghost => {
    const agent = !!ghost.manifest.workspace || ghost.manifest.agent?.errand === true || ghost.manifest.agent?.tasks === true;
    return { id: ghost.manifest.id, name: ghost.manifest.name, supported: {
      cindy: !!ghost.manifest.cindy, agent,
      model: ghost.manifest.showTaskPreferences !== false && (agent || (ghost.manifest.cindy?.text ?? []).includes('oneshot')),
      mainView: !!ghost.manifest.mainView,
    } };
  });
}

function requireGhostAvailableForActiveSession(id: string): void {
  if (!isGhostAvailableForActiveSession(id)) {
    if (isAppSessionBoundaryPending()) {
      throwIpcError(
        'PRECONDITION_FAILED',
        'Plugin owner is switching; retry after the boundary settles.',
      );
    }
    throwIpcError('PERMISSION_DENIED', 'This Plugin requires a Cindy account.');
  }
}

/** Stop any account-managed sandbox before an auth/data-owner boundary switch. */
export function suspendCindyAccountGhosts(): void {
  if (!runtimeSingleton) return;
  for (const ghost of managerSingleton?.list() ?? []) {
    if (!ghostRequiresCindyAccount(ghost.manifest)) continue;
    const key = installedGhostStoragePart(ghost);
    runtimeSingleton.stop(key);
    getGhostNodeRuntimeBroker().stop(key);
  }
}

/**
 * Cancel owner-bound calls before waiting for their mutation leases.
 *
 * The lease itself stays held until each call unwinds, so attachment grants,
 * setup writes, and post-dispatch cleanup cannot cross into the next owner.
 */
export async function interruptGhostCallsForAccountBoundary(): Promise<void> {
  taskEventIndex.replace([]);
  setTaskChangeListener(undefined);
  managerSingleton?.disposeNotificationIndex();
  await revokePluginAppServers();
  pluginDownloads.abortAll();
  cancelActiveGhostOauthFlow();
  await getBotAuthorizationService()?.dispose();
  getGhostSetupInteractionBridge()?.cleanupAll('session_aborted');
  getGhostGrantConfirmBridge()?.cleanupAll('session_aborted');
  getGhostConfirmDialogBridge()?.cancelAll();
  getGhostFormDialogBridge()?.cancelAll();
  modelPickerSingleton?.cancel();
  getForgeOidcInstallConfirmBridge()?.cancelAll();
  installConsentWindowBridge.cancelAll();
  abortAllGhostInstallConsentPrompts();
  runtimeSingleton?.destroyAll();
  fsSlotSingleton?.disposeAll();
  await networkSlotSingleton?.disposeAll();
  resetNodeRuntimeBrokerForAccountBoundary();
  // Drain in-flight staging.release (tombstone/fsync) before tearing Library
  // sessions. Owner mutation leases stay held until each call unwinds; waiting
  // for idle first would let marker-window teardown race the lease.
  pluginDeviceSync.reset();
  pluginLiveScreenViews.endAll();
  await getGhostLibrarySlot().disposeAll();
  panelGuestRegistrySingleton?.dispose();
  if (libraryExtraDirSync) {
    await libraryExtraDirSync(null).catch((error) => {
      log.warn('library extraDirs owner-boundary sync failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  await getGhostSetupCoordinator()?.waitForActionsIdle();
}

function listGhostOwnerProjectionRoots(): string[] {
  const activeOwnerRoot = ownerScopedUserDataPath();
  return [
    ...new Set([
      path.join(activeOwnerRoot, 'brain'),
      path.join(activeOwnerRoot, 'cindy-brain'),
      path.join(activeOwnerRoot, 'ghost-install-state'),
      ...listLegacyOwnerProjectionRoots(app.getPath('userData')),
    ]),
  ];
}

/** Stop every sandbox and revoke private and legacy skill projections before changing the active data owner. */
export async function suspendAllGhosts(): Promise<void> {
  await revokePluginAppServers();
  runtimeSingleton?.destroyAll();
  ghostIdleReaperSingleton?.reset();
  hostToolPollGuardSingleton?.clear();
  resetNodeRuntimeBrokerForAccountBoundary();
  liveScreenHostSingleton?.clearAll();
  ghostLastActivityAt.clear();
  brainRootCache = null;
  const roots = listGhostOwnerProjectionRoots();
  // Private revocation is protected by this instance's owner boundary. Only
  // an actual legacy shared-link removal needs the machine-wide writer lock.
  const skillCleanup = await removeGhostSkillLinksForRoots(roots, undefined,
    roots.map((root) => path.join(ghostSkillPluginRoot(root), 'skills')),
    withSharedSkillRootsLock);
  for (const warning of skillCleanup.warnings) {
    log.warn('ghost owner skill cleanup warning', { warning });
  }
  if (skillCleanup.blockers.length > 0) {
    for (const blocker of skillCleanup.blockers) {
      log.error('ghost owner skill cleanup blocked account boundary', { blocker });
    }
    throw new Error(`ghost owner skill cleanup incomplete (${skillCleanup.blockers.length})`);
  }
}
let ipcRegistered = false;
let panelGuestRegistrySingleton: GhostPanelGuestRegistry | null = null;
function getGhostPanelGuestRegistry(): GhostPanelGuestRegistry {
  if (!panelGuestRegistrySingleton) {
    panelGuestRegistrySingleton = new GhostPanelGuestRegistry({ log });
  }
  return panelGuestRegistrySingleton;
}

/** did-attach-webview 将实际附加的 guest WebContents 绑定到对应签发 token 的单活许可。 */
export function attachGhostPanelGuestWebContents(
  instanceKey: string,
  ownerId: number,
  guest: GhostPanelGuestWebContentsLike,
  options: { token?: string; scope?: string },
): void {
  panelGuestRegistrySingleton?.attachGuest(instanceKey, ownerId, guest, options);
}

/** 意识仓库根(userData/cindy-brain;旧 brain 目录首次解析时原地迁移)。 */
let brainRootCache: GhostRepoRootCacheEntry | null = null;
function brainRootDir(): string {
  brainRootCache = resolveCachedGhostRepoRoot(brainRootCache, activeOwnerScopeKey(), {
    userDataDir: ownerScopedUserDataPath(),
    exists: (p) => fs.existsSync(p),
    rename: (from, to) => fs.renameSync(from, to),
    log,
  });
  return brainRootCache.rootDir;
}

/**
 * 内置意识种子根目录列表(第一方可信通道,随包分发的源码目录形态):
 * - dev:仓库 apps/desktop/resources/builtin-ghosts(appPath = apps/desktop);
 * - packaged:process.resourcesPath/builtin-ghosts(forge extraResource 原样拷入)。
 * 2026-07-22 起种子源拆为两个 submodule 仓,分别挂载在 builtin-ghosts 下:
 * official(cindy-official-plugin)与 xd(cindy-xd-plugin),各自带一份
 * provisioning.json。submodule 未初始化 = 对应根为空,播种层按半初始化保护
 * 处理(见 builtinGhostProvisioner 头注释)。双平台无差异(纯 path.join)。
 */
function builtinSeedRootDirs(): string[] {
  const base = app.isPackaged
    ? path.join(process.resourcesPath, 'builtin-ghosts')
    : path.join(app.getAppPath(), 'resources', 'builtin-ghosts');
  return [path.join(base, 'official'), path.join(base, 'xd')];
}

function isTrustedBundledSource(id: string, sourceDir: string): boolean {
  return isTrustedBuiltinSeedSource(builtinSeedRootDirs(), id, sourceDir);
}

/**
 * Forge scaffold/pack 绝不允许写入的 Host 受管根:安装内容根 + 批准状态根(来自
 * `managedRootDirs()`)+ **随包 seed 根**。seed 根漏在外面时,把 `.cindy` 产物写进
 * seed 目录会翻转播种指纹,下次启动触发整目录重播种(B-4);seed 根与内容/状态根
 * 物理不相交,不在 `managedRootDirs()` 内,必须在此显式并入。
 */
export function ghostForgeForbiddenRootDirs(): string[] {
  return [...getGhostManager().managedRootDirs(), ...builtinSeedRootDirs()];
}

function hasDisabledMarker(dir: string): boolean {
  try {
    fs.lstatSync(path.join(dir, '.disabled'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
}

/** 当前登录身份 → 播种受众判定的输入(登出 = null)。 */
function currentProvisionIdentity(): ProvisionIdentity | null {
  const state = getAuthState();
  if (!state.isAuthenticated || !state.user) return null;
  return {
    userId: state.user.id,
    email: state.user.email,
  };
}

/**
 * 内置意识对账的串行链：统一由 stable-owner post-commit/ensure 入口调度，
 * 所有触发共用一条 promise 链，
 * 保证任意时刻只有一个 reconcile 在跑(登录抖动 / 快速切号不并发写盘)。
 * 单次失败吞掉并 warn(下次触发重试),链永不断。
 */
let builtinReconcileChain: Promise<void> = Promise.resolve();

type BuiltinReconcileOutcome = 'completed' | 'deferred' | 'failed' | 'retry-pending';
interface BuiltinReconcileScope {
  scopeKey: string;
  dataOwnerId: string | null;
}

let stableOwnerPostCommitTask:
  ((reason: string, scope: BuiltinReconcileScope) => Promise<BuiltinReconcileOutcome>) | null =
  null;

const HANDOFF_SWEEP_DELAY_MS = 30_000;
let handoffSweepTimer: ReturnType<typeof setTimeout> | null = null;
/** Startup and account switch: sweep the committed owner's handoff copies off the critical path. */
function scheduleHandoffSweep(scope: BuiltinReconcileScope): void {
  if (handoffSweepTimer) clearTimeout(handoffSweepTimer);
  handoffSweepTimer = null;
  // Copies live under an account; the signed-out scope has none to sweep.
  if (scope.dataOwnerId === null) return;
  handoffSweepTimer = setTimeout(() => {
    handoffSweepTimer = null;
    if (activeOwnerScopeKey() !== scope.scopeKey || isAppSessionBoundaryPending()) return;
    void getGhostHandoffStore().sweep().catch((err) => {
      log.warn('对话交接副本清理失败', { error: err instanceof Error ? err.message : String(err) });
    });
  }, HANDOFF_SWEEP_DELAY_MS);
  handoffSweepTimer.unref?.();
}

/** Run the Plugin post-commit pipeline registered during Ghost IPC bootstrap. */
export function runStableOwnerPostCommitTask(
  reason: string,
  scope: BuiltinReconcileScope,
): Promise<BuiltinReconcileOutcome> {
  return stableOwnerPostCommitTask?.(reason, scope) ?? Promise.resolve('deferred');
}

/**
 * 本会话内因「撤销陈旧批准」被熄灯的常驻随包插件 id。
 *
 * 撤销路径的四连熄灯会把正在跑的常驻实例停掉;后一轮对账把批准补回来时,原判
 * (#1080)是不自动重启 —— 那时缺少"用户此刻想让它跑"的信号。但对**本会话内被
 * 我们自己熄掉**的常驻声明插件,重启只是恢复熄灯前的既有状态,不是新决策;常驻
 * 声明本身就是"启用即应运行"的意思(启动扫描无条件点火)。范围刻意收窄:只记
 * 本会话、只记常驻声明、点火仍走 spawnIfResident(它自查启用态与会话可用性,
 * 停用的插件不会被点亮)。
 */
const quenchedResidentBuiltinIds = new Set<string>();

function scheduleBuiltinReconcile(
  reason: string,
  expectedScope: BuiltinReconcileScope = {
    scopeKey: activeOwnerScopeKey(),
    dataOwnerId: getActiveAppSession().dataOwnerId,
  },
): Promise<BuiltinReconcileOutcome> {
  const scheduled = builtinReconcileChain
    .catch((err) => {
      log.warn('builtin ghost activation error; reconcile chain resumed', {
        error: err instanceof Error ? err.message : String(err),
      });
    })
    .then(async () => {
      const activeSession = getActiveAppSession();
      if (
        activeOwnerScopeKey() !== expectedScope.scopeKey ||
        activeSession.dataOwnerId !== expectedScope.dataOwnerId
      ) {
        log.info('builtin ghost reconcile skipped: stale owner scope', { reason });
        return 'deferred' as const;
      }
      try {
        return await reconcileBuiltinGhosts(reason, expectedScope.dataOwnerId);
      } catch (err) {
        log.warn('builtin ghost reconcile error', {
          reason,
          error: err instanceof Error ? err.message : String(err),
        });
        return 'failed' as const;
      }
    });
  builtinReconcileChain = scheduled.then(() => undefined);
  return scheduled;
}

/**
 * 内置意识退役台账(整包下线、无接替 id)。种子目录删除后播种器的孤儿回收
 * 只负责"包收走",不清用户数据 —— 这里补上 uninstall 同款的三连清理:
 * safeStorage 凭证(OAuth 账号/refresh token)、ghost-kv 偏好、fs 槽私有
 * 目录。每轮对账幂等执行,长期保留(老设备可能隔很多版本才升级)。
 */
const RETIRED_BUILTIN_GHOSTS: readonly string[] = [
  'cindy-slack', // 2026-07-19 退役:Slack 能力并轨 hook 通道(cindy_slack 网关工具)
];

/** 退役意识的存量用户数据清理(uninstall 三连的对账版;全程 best-effort)。 */
function cleanupRetiredGhostData(id: string): void {
  try {
    removeGhostSecrets(id);
  } catch (err) {
    log.warn('retired ghost secret cleanup failed', {
      id,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  for (const target of [
    ownerScopedUserDataPath('ghost-kv', `${id}.json`),
    ownerScopedUserDataPath('ghost-fs', id),
  ]) {
    try {
      if (!fs.existsSync(target)) continue;
      fs.rmSync(target, { recursive: true, force: true });
      log.info('retired ghost data removed', { id, target });
    } catch (err) {
      log.warn('retired ghost data cleanup failed', {
        id,
        target,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * 改名 KV 搬家:userData/ghost-kv/<旧id>.json → <新id>.json(新 id 名下已有
 * 内容则不覆盖;旧文件保留作回滚余地)。文件级操作,best-effort。
 */
function migrateGhostKvOnRename(fromId: string, toId: string): void {
  try {
    const dir = ownerScopedUserDataPath('ghost-kv');
    const fromFile = path.join(dir, `${fromId}.json`);
    const toFile = path.join(dir, `${toId}.json`);
    if (!fs.existsSync(fromFile) || fs.existsSync(toFile)) return;
    fs.copyFileSync(fromFile, toFile);
    log.info('ghost kv migrated after builtin rename', { fromId, toId });
  } catch (err) {
    log.warn('ghost kv migrate failed', {
      fromId,
      toId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

function assertGhostRelocationDbReady(): void {
  const ownerId = getActiveAppSession().dataOwnerId;
  if (!ownerId || getCurrentDbClientUserId() !== ownerId) {
    throw new Error('Ghost relocation database owner is not ready');
  }
  getDbClient();
}

function assertGhostRelocationIdle(part: string): void {
  if (hasPendingGhostCalls(part) || hasRunningGhostErrand(part) ||
      hasRunningGhostCindyWork(part) || hasRunningPluginEngineTurn(part) ||
      fsSlotSingleton?.hasInFlightRequests(part) ||
      networkSlotSingleton?.hasInFlightRequests(part) || isGhostHandoffBusy(part)) {
    throw new Error('Ghost relocation is waiting for active work to finish');
  }
}

async function relocateGhostUserData(
  fromPart: string, toPart: string,
): Promise<void> {
  if (fromPart === toPart) return;
  // Blocked before the idle check: a call cannot store copies after it passed.
  const unblockHandoff = getGhostHandoffStore().blockForRelocation([fromPart, toPart]);
  try {
    await withActiveOwnerGhostOauthMutationLock(fromPart, () => relocateIdleGhostUserData(fromPart, toPart));
    // Never hold a source OAuth lock while acquiring consumers' locks.
    await relocateGhostAccountReuseReferences(fromPart, toPart);
  } finally {
    unblockHandoff();
  }
}

async function relocateIdleGhostUserData(
  fromPart: string, toPart: string,
): Promise<void> {
  assertGhostRelocationIdle(fromPart);
  const ownerKey = activeOwnerScopeKey();
  const assertCurrent = (): void => {
    if (activeOwnerScopeKey() !== ownerKey || isAppSessionBoundaryPending()) {
      throw new Error('Ghost relocation owner changed');
    }
    assertGhostRelocationDbReady();
  };
  assertCurrent();
  getGhostOauthAccountManager().invalidateGhost(fromPart);
  getGhostOauthAccountManager().invalidateGhost(toPart);
  getBotAuthorizationService()?.invalidatePlugin(fromPart);
  getBotAuthorizationService()?.invalidatePlugin(toPart);
  runtimePluginHost.dropGhost(fromPart);
  runtimePluginHost.dropGhost(toPart);
  const slot = getGhostLibrarySlot();
  slot.setRelocating(fromPart, true);
  slot.setRelocating(toPart, true);
  try {
    await slot.disposeGhost(fromPart);
    await slot.disposeGhost(toPart);
    await relocateGhostUserDataResources(fromPart, toPart, {
      userDataPath: ownerScopedUserDataPath,
      assertCurrent,
      tasks: (from, to) => {
        if (!pluginTaskRelocator) throw new Error('Plugin task storage is not ready for source archival');
        return pluginTaskRelocator(from, to);
      },
      secrets: (from, to) => { migrateGhostSecrets(from, to); },
      libraryBinding: (from, to) => getGhostLibraryBindingStore().relocateBinding(from, to),
      libraryMeta: async (from, to) => {
        const binding = await getGhostLibraryBindingStore().getBinding(to, { strict: true });
        assertCurrent();
        const root = binding ? path.join(binding.root, to) : ownerScopedUserDataPath('libraries', to);
        await relocateLibraryMetaOwner(root, from, to, assertCurrent);
        assertCurrent();
        await relocateLibraryStagingOwner(
          ownerScopedUserDataPath('library-staging', to), from, to, ownerKey, assertCurrent,
        );
      },
      workdirPreferences: relocateGhostWorkdirPrefs,
      cindyPreferences: relocateGhostCindyPrefs,
      companionPayloadPreferences: (from, to) => {
        const restore = isValidGhostSourceStateArchiveId(from);
        return relocateCompanionPayloadPlugins(restore ? to : from, restore ? from : to, restore, assertCurrent);
      },
      errandPreferences: relocateGhostErrandPrefs,
      pickedDirectories: relocateGhostPickedDirs,
      media: ledger.relocateGhostMediaRefs,
      cards: async (from, to) => {
        await getGhostCardService().relocateGhost(from, to);
        assertCurrent();
        await reassignGhostCards(from, to);
      },
      unread: relocateGhostUnread,
      recommendations: relocateGhostRecommendations,
      recentUsage: relocateGhostRecentUsage,
    });
  } finally {
    try {
      await slot.disposeGhost(fromPart);
      await slot.disposeGhost(toPart);
    } finally {
      slot.setRelocating(fromPart, false);
      slot.setRelocating(toPart, false);
    }
  }
}

/** 单轮对账:一次性 legacy 迁移 → 播种 → (有变化时)广播 + 首装停靠 + 常驻点火。 */
async function reconcileBuiltinGhosts(
  reason: string,
  dataOwnerId: string | null,
): Promise<BuiltinReconcileOutcome> {
  // 整轮对账(迁移 backfill + 播种换目录 + 批准 receipt 写入)都是 owner 绑定的
  // 文件系统写路径,但 GhostManager/ReceiptStore 的根目录是**每次调用现解析**的:
  // 异步 hash/copy 中途账号切换落定,后半段写入就会漏进新 owner 的状态根(拿 A 的
  // 安装目录字节给 B 的同 id 插件铸批准)。与市场装入同一套约束:开工前捕获 owner、
  // 全程持 mutation 租约(账号 teardown 会等租约),边界期一律整轮跳过 —— 对账是
  // 幂等的；下一次 stable-owner post-commit/ensure 会补上。
  let releaseMutation: () => void;
  try {
    releaseMutation = beginGhostMutation(captureGhostMutationOwner());
  } catch {
    log.info('builtin ghost reconcile skipped: app session boundary', { reason });
    return 'deferred';
  }
  let migrationNeedsRetry = false;
  try {
    const manager = getGhostManager();
    if (dataOwnerId !== null) {
      // 存量插件迁移必须先于播种与授权消费:#1080 之前装的插件没有 receipt,这里从旧安装
      // 布局 backfill 出等价批准,让它们升级后无感可用(docs §5 红线)。signed-out 的
      // no-session 根只承载本进程的 account-free bundled 投影,绝不扫描或确认 legacy
      // 安装事实。迁移自己取事务锁,因此必须在下面 runExclusiveMutation **之外**调用。
      try {
        const migration = await manager.migrateLegacyApprovalsOnce();
        migrationNeedsRetry =
          migration.retryPending.length > 0 || manager.hasPendingLegacyApprovalMigration();
      } catch (err) {
        migrationNeedsRetry = true;
        // 迁移整体失败(如状态根不可写)不能挡住播种与后续对账:随包插件仍要能装/更新,
        // 存量插件保持 fail-closed(列停用、走恢复 UI),下一轮启动再尝试迁移。
        log.warn('legacy ghost approval migration pass failed', {
          reason,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (dataOwnerId !== null) {
      for (const ghost of manager.list()) {
        const instanceKey = installedGhostStoragePart(ghost);
        if ((ghost.manifest.id !== 'cindy-web-search' && ghost.manifest.id !== 'xd-mivo') ||
          instanceKey !== ghost.manifest.id) continue;
        await withGhostInstallLock(ghost.manifest.id, async () => {
          const current = manager.findInstalledInstance(instanceKey);
          if (!current || current.approval.state !== 'approved') return;
          const loaded = loadGhostFirstPartyFactsForGhost(instanceKey, 'runtime');
          // The original bare storage key survives namespace confirmation. Fresh file/Forge
          // root and local copies use qualified keys and are excluded above.
          const originalSearch = current.manifest.id === 'cindy-web-search' &&
            (manager.isPendingLegacyNamespace(instanceKey) || current.namespaceState === 'confirmed');
          const eligible = originalSearch || (loaded.kind === 'ready' && (current.manifest.id === 'xd-mivo'
            ? isTrustedMivoSecretAlias(loaded.facts, manager.isPendingLegacyNamespace(instanceKey))
            : manager.readLegacyFirstPartyEligible(instanceKey) || isTrustedPublicMarketPackage(loaded.facts)));
          try {
            if (!migrateInstalledGhostSecretAliases({ instanceKey, ghostId: current.manifest.id, eligible })) migrationNeedsRetry = true;
          } catch {
            migrationNeedsRetry = true;
            log.warn('historical plugin credential migration deferred', { instanceKey });
          }
        });
      }
    }
    const approvalNeedsRetry = await manager.runExclusiveMutation((mutation) =>
      reconcileBuiltinGhostsLocked(reason, dataOwnerId, manager, mutation),
    );
    migrationNeedsRetry ||= approvalNeedsRetry;
  } finally {
    releaseMutation();
  }
  return migrationNeedsRetry ? 'retry-pending' : 'completed';
}

async function reconcileBuiltinGhostsLocked(
  reason: string,
  dataOwnerId: string | null,
  manager: GhostManager,
  mutation: GhostExclusiveMutation,
): Promise<boolean> {
  // Physical directories may move while runtime/storage keys remain retained.
  const instanceKeyFor = (relId: string): string =>
    manager.readInstanceForContent(relId)?.instanceKey ?? pluginInstallStoragePart(relId);
  // 改名前置:用户自主状态(墓碑=卸载过 / .disabled=停用)随改名带到新 id,
  // 不能让"明确卸载/停用过"的用户在升级后被以新 id 重新装上并点亮(播种器
  // "用户自主权豁免"支柱)。墓碑:旧 id 有 → 给新 id 记墓碑并清掉旧墓碑
  // (旧种子已不随包,旧墓碑是死数据;清掉也避免用户日后手动恢复新 id 时被
  // 本处反复重新盖墓)。停用态:抓在播种前(孤儿回收会删旧目录),装上后补。
  const renameDisabledCarry = new Map<string, boolean>();
  if (dataOwnerId !== null) {
    for (const [fromId, toId] of RENAMED_BUILTIN_GHOSTS) {
      if (renameBuiltinTombstone(brainRootDir(), fromId, toId, log)) {
        log.info('builtin ghost tombstone carried over rename', { fromId, toId });
      }
      renameDisabledCarry.set(toId, hasDisabledMarker(path.join(brainRootDir(), fromId)));
    }
  }
  // "播种进行中"胶囊提示:只在真的动手(装/覆盖/回收)时亮起,no-op 对账
  // 不闪(onApplyStart 整轮至多一次);结束广播放 finally,异常也不留悬挂提示。
  let tipShown = false;
  let outcome: Awaited<ReturnType<typeof provisionBuiltinGhosts>>;
  try {
    outcome = await provisionBuiltinGhosts({
      seedRootDirs: builtinSeedRootDirs(),
      repoRootDir: brainRootDir(),
      identity: currentProvisionIdentity(),
      // 回收先熄灯沙箱再删目录(Windows 文件锁:运行中的电子脑可能占着句柄)。
      beforeRemove: async (_id, installedRelId) => {
        const instanceKey = instanceKeyFor(installedRelId);
        getGhostRuntime().stop(instanceKey);
        getGhostNodeRuntimeBroker().stop(instanceKey);
        getGhostAgentSlot().clearGhost(instanceKey);
        getGhostErrandSlot().clearGhost(instanceKey);
        // 内置回收也必须走 Host 的 uninstall journal；只撤 receipt 再由
        // provisioner 直接 rm 会在 receipt 删除失败+崩溃时留下孤立批准。
        const removal = await mutation.uninstall(installedRelId, {
          notify: false,
          // Audience/orphan reconciliation is Host lifecycle cleanup, not a
          // durable user choice to keep this builtin uninstalled.
          recordBuiltinTombstone: false,
        });
        if ('rejection' in removal) {
          throw new Error(`builtin ghost uninstall failed: ${removal.rejection.reason}`);
        }
      },
      beforeReplace: async (id, installedRelId) => {
        // Revoke the old receipt before swapping mutable installed bytes. If a
        // crash occurs during provisioning, the new bytes cannot run under the
        // previous approval; the next reconcile mints a receipt from the
        // immutable seed after the swap is complete.
        if (!(await mutation.removeInstallApproval(installedRelId))) {
          throw new Error(`builtin ghost approval revoke failed: ${id}`);
        }
      },
      publishSeed: (id, seedDir, options) =>
        mutation.publishTrustedBundledSeed(id, seedDir, options),
      storeInstall: (id, installedDir, seedDir) => builtinSeedStoreInstall(id, installedDir, {
        rootDir: brainRootDir(), manager, ledger: getPluginMarketLedger(), seedDir,
      }),
      onApplyStart: () => {
        tipShown = true;
        broadcastGhostProvisioning(true);
      },
      log,
    });
  } finally {
    if (tipShown) broadcastGhostProvisioning(false);
  }
  // 内置意识改名的存量迁移(每轮无条件跑,两个操作都幂等:UPDATE 查无旧行
  // no-op、KV 有"目标已存在即跳过"守卫——不吃"改名落地那一轮"的一次性触发
  // 窗口,首轮失败/中途退出下轮自愈)。历史卡片在 localDb onReady 中等待迁移
  // 完成；这里仅搬 KV 偏好。密钥零迁移(官方别名
  // 映射到底层同一存储键);媒体账本旧引用保留(历史聊天图继续可读,新任务
  // 在新 id 名下重新记账)。
  if (dataOwnerId !== null) {
    for (const [fromId, toId] of RENAMED_BUILTIN_GHOSTS) {
      migrateGhostKvOnRename(fromId, toId);
    }
    // 退役插件的凭证、KV 与 fs 槽都是 owner 私有数据；signed-out 不得借
    // no-session 临时命名空间替任何真实 owner 做清理。
    for (const retiredId of RETIRED_BUILTIN_GHOSTS) {
      cleanupRetiredGhostData(retiredId);
    }
    // 改名停用态补挂:新 id 本轮首装且旧 id 此前处于停用 → 新目录补 .disabled
    // (播种首装默认启用,这里还原用户选择;放在广播/停靠之前,清单首帧即正确)。
    for (const manifest of outcome.installed) {
      if (!renameDisabledCarry.get(manifest.id)) continue;
      try {
        mutation.writeDisabledMarker(outcome.approvedInstallRelIds[manifest.id]);
        log.info('builtin ghost disabled state carried over rename', { id: manifest.id });
      } catch (err) {
        log.warn('builtin ghost disabled carry failed', {
          id: manifest.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  let approvalChanged = false;
  let approvalNeedsRetry = outcome.retryPending === true;
  const healedResidentIds: string[] = [];
  for (const manifest of outcome.approved) {
    const installedRelId = outcome.approvedInstallRelIds[manifest.id];
    const instanceKey = instanceKeyFor(installedRelId);
    try {
      approvalChanged =
        (await mutation.approveTrustedBundledInstall(
          manifest,
          // `.disabled` 镜像的读数只作停用方向的输入:receipt 已钉停用时,镜像被
          // 外部移除不会把插件翻回启用(合并规则见 approveTrustedBundledInstall
          // 头注释;重新启用只有用户显式 setEnabled 一条路)。
          !hasDisabledMarker(path.join(brainRootDir(), ...installedRelId.split('/'))),
          { sourceDir: outcome.approvedSourceDirs[manifest.id], installedRelId },
        )) || approvalChanged;
      // 本会话内被撤销熄灯的常驻实例,批准补回即恢复点火(隔离态下批准必然重写,
      // approvalChanged 已为 true,不会被下面的 no-op 早退拦住)。
      if (quenchedResidentBuiltinIds.delete(instanceKey)) {
        healedResidentIds.push(instanceKey);
      }
    } catch (err) {
      approvalNeedsRetry = true;
      // 走到这里内容目录可能已经换成新种子字节，旧 receipt 却还是授权事实 ——
      // 留着它就是拿旧批准跑新代码(新版删掉的 slot 仍被授予、版本与技能快照
      // 也停在旧 revision)。
      //
      // removeInstallApproval 的契约是"返回后该插件一定不再被授权运行":删得掉就
      // 删 receipt，删不掉(状态根不可写 —— 与这里写批准失败同一个成因)就转进程内
      // 隔离。所以这里不需要、也不应该再自己判断撤销成不成功:那正是上一版在
      // cleanup 失败时留下 fail-open 的地方。随包插件下一轮启动对账会重新补批准，
      // 自愈，不需要用户介入。
      await mutation.removeInstallApproval(installedRelId);
      // 撤销只让后续的 Host 能力调用与技能落链失效,不会自己结束已经跑起来的沙箱
      // 进程 —— 登录触发对账时插件可能正在运行。与 beforeRemove 同款四连熄灯
      // (含 errand slot:漏掉它会让节流状态与在途任务记录留到同会话的自愈之后,
      // 变成不必要的 rate-limit／"已有在途任务"阻塞),让"撤销后不再被授权运行"
      // 这句话对运行中的实例也成立。
      getGhostRuntime().stop(instanceKey);
      getGhostNodeRuntimeBroker().stop(instanceKey);
      getGhostAgentSlot().clearGhost(instanceKey);
      getGhostErrandSlot().clearGhost(instanceKey);
      // 常驻声明的实例被本次撤销熄掉:记下实例键,批准自愈那一轮补点火。
      if (isResidentBrowserGhost(manifest) || manifest.node?.lifecycle === 'resident') {
        quenchedResidentBuiltinIds.add(instanceKey);
      }
      approvalChanged = true;
      log.warn('builtin ghost approval receipt failed; approval revoked', {
        id: manifest.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (
    outcome.installed.length === 0 &&
    outcome.updated.length === 0 &&
    outcome.removed.length === 0 &&
    !approvalChanged
  ) {
    return approvalNeedsRetry;
  }
  log.info('builtin ghost reconcile applied changes', {
    reason,
    installed: outcome.installed.map((m) => m.id),
    updated: outcome.updated.map((m) => m.id),
    removed: outcome.removed,
    approvalChanged,
  });
  // 播种绕过 manager 写盘,广播由这里补上(renderer 首帧 sendSync 早于对账
  // 完成时,靠 ghosts:changed 热更新兜底,多窗口同一套通道)。
  // 对账跑完 = 一次完整扫描,清单权威(见 broadcastGhostsChanged 的说明)。
  broadcastGhostsChanged(manager.list(), true);
  for (const manifest of outcome.installed) {
    // 登录触发的对账装上常驻意识时,这里就是它的点火时机(启动那趟扫描早过了)。
    const ghost = manager.findInstalledInstance(instanceKeyFor(outcome.approvedInstallRelIds[manifest.id]));
    if (ghost) spawnIfResident(ghost);
  }
  // 本会话内被撤销熄灯、本轮批准自愈的常驻插件:恢复熄灯前的运行状态。
  // spawnIfResident 自查启用态与会话可用性,停用/不可用的不会被点亮。
  for (const id of healedResidentIds) {
    const ghost = manager.findInstalledInstance(id);
    if (ghost) spawnIfResident(ghost);
  }
  return approvalNeedsRetry;
}


let namespaceMigrationHost: NamespaceMigrationHost | null = null;
function getNamespaceMigrationHost(): NamespaceMigrationHost {
  if (!namespaceMigrationHost) {
    namespaceMigrationHost = createNamespaceMigrationHost({
      activeOwnerScopeKey,
      isAppSessionBoundaryPending,
      getGhostManager: () => getGhostManager(),
      getPluginMarketLedger,
      getAuthState,
      createOrganizationPrefixStore,
      ownerScopedUserDataPath,
      brainRootDir,
      readInstalledGhostManifestSnapshot,
      oauthLockExists: (ghostId) => fs.existsSync(ghostOauthMutationLockPath(ghostId)),
      hasPendingWork: (ghostId) => hasPendingGhostCalls(ghostId) || hasRunningGhostErrand(ghostId) ||
        hasRunningGhostCindyWork(ghostId) || hasRunningPluginEngineTurn(ghostId),
      runtimeState: (instanceKey) => runtimeSingleton?.stateOf(instanceKey),
      nodeRuntimeRunning: (instanceKey) => nodeRuntimeBrokerSingleton?.stateOf(instanceKey) === 'running',
      stopRuntime: (instanceKey) => { getGhostRuntime().stop(instanceKey); },
      stopNodeRuntime: async (instanceKey) => { await stopPluginAppInstance(instanceKey); await getGhostNodeRuntimeBroker().stopAndWait(instanceKey); },
      spawnIfResident: (ghostId) => {
        const ghost = managerSingleton?.list().find((candidate) =>
          candidate.namespaceState === 'pending' &&
          installedGhostPhysicalRelId(candidate) === ghostId);
        if (ghost) spawnIfResident(ghost, true);
      },
      captureGhostMutationOwner,
      beginGhostMutation,
      log,
    });
  }
  return namespaceMigrationHost;
}

export function getGhostManager(): GhostManager {
  if (!managerSingleton) {
    const trustedBundledIds = createTrustedBundledIdMatcher({
      getSeedRootDirs: () => builtinSeedRootDirs(),
      isPackaged: () => typeof app !== 'undefined' && app.isPackaged === true,
      getListIds: () => listBuiltinSeedIds,
    });
    managerSingleton = new GhostManager({
      getRootDir: brainRootDir,
      getStateDir: () => ownerScopedUserDataPath('ghost-install-state'),
      getOwnerContextKey: activeOwnerScopeKey,
      onChanged: broadcastGhostsChanged,
      getLocale: getResolvedMainLocale,
      trustRegistry: loadGhostTrustRegistry(),
      // 随包批准入口的 builtin-only 边界:id 必须对应一颗随包种子。该入口不经用户
      // 确认就铸出批准,不能只靠"唯一调用者是随包对账"这条纪律。
      isTrustedBundledId: trustedBundledIds.isTrusted,
      prepareTrustedBundledIds: trustedBundledIds.createScanMatcher,
      wasBuiltinSeeded: (id) => readBuiltinSeededIds(brainRootDir()).includes(id),
      isTokenBrokerAuthorized: (manifest) =>
        isGhostTokenBrokerAuthorized(manifest.id, 'install'),
      classifyPendingNamespace: (ghostId, marketSyncCompleted) =>
        getNamespaceMigrationHost().classifyPendingNamespaceForGhost(ghostId, marketSyncCompleted === true),
      captureLegacyFirstPartyEligibility: (ghostId, approvedPackageSha256) => {
        const records = getPluginMarketLedger().installationsForGhost(ghostId).filter((record) =>
          record.installed && record.source === 'market' && record.scope === 'public' &&
          record.organizationId === null && record.namespace == null && record.sha256 === approvedPackageSha256);
        return records.length === 1 && captureLegacyFirstPartyEligibility({
          legacyExistingInstall: true,
          ghostId,
          namespace: null,
          approved: true,
          approvedPackageSha256,
          marketRecord: { ...records[0]!, approvedPackageSha256 },
        });
      },
      readUnconfirmedConfirmationEvidence: (record) =>
        getNamespaceMigrationHost().readUnconfirmedConfirmationEvidence(record),
      canReclaimLegacyBareInstance: (input) =>
        getNamespaceMigrationHost().canReclaimLegacyBareInstance(input),
      isNamespaceMigrationBusy: (ghostId) => getNamespaceMigrationHost().isNamespaceMigrationBusy(ghostId),
      marketIdentityForScan: () => {
        try {
          const read = getPluginMarketLedger().createNamespaceMigrationLookup();
          return (instance) => {
            const lookup = read(instance.ghostId);
            if (lookup.kind !== 'found') return null;
            const pluginId = selectMarketPluginIdForInstance(instance, lookup.records ?? []);
            return pluginId ? { pluginId } : null;
          };
        } catch {
          return () => null;
        }
      },
      sourcesForInstance: (record, receipt) => {
        try {
          const snapshot = getPluginMarketLedger().createListingLookup();
          const lookup = snapshot.lookup({ ghostId: record.ghostId, namespace: record.namespace });
          const subject = resolveDefaultInstallSubject(getActiveAppSession());
          return {
            publishingSource: projectPluginPublishingSource(record, receipt, lookup),
            installationSource: projectPluginInstallationSource(record, receipt, lookup),
            defaultSidebarPlacement: subject === null ? undefined
              : projectPluginDefaultSidebarPlacement(record, receipt, lookup,
                id => snapshot.isDefaultInstallSuppressed(subject, id)),
          };
        } catch {
          return {
            publishingSource: projectPluginPublishingSource(record, receipt, { kind: 'invalid' }),
            installationSource: projectPluginInstallationSource(record, receipt, { kind: 'invalid' }),
          };
        }
      },
      prepareListingSources: () => {
        try {
          const snapshot = getPluginMarketLedger().createListingLookup();
          const subject = resolveDefaultInstallSubject(getActiveAppSession());
          return {
            project: (record, receipt) => {
              const lookup = snapshot.lookup({ ghostId: record.ghostId, namespace: record.namespace });
              return {
                publishingSource: projectPluginPublishingSource(record, receipt, lookup),
                installationSource: projectPluginInstallationSource(record, receipt, lookup),
                defaultSidebarPlacement: subject === null ? undefined
                  : projectPluginDefaultSidebarPlacement(record, receipt, lookup,
                    id => snapshot.isDefaultInstallSuppressed(subject, id)),
              };
            },
            isCurrent: snapshot.isCurrent,
          };
        } catch {
          return {
            project: (record, receipt) => ({
              publishingSource: projectPluginPublishingSource(record, receipt, { kind: 'invalid' }),
              installationSource: projectPluginInstallationSource(record, receipt, { kind: 'invalid' }),
            }),
            // A failed read is not a validated snapshot; let async scans retry.
            isCurrent: () => false,
          };
        }
      },
      canResumePendingResidentOffline: (ghostId) => getNamespaceMigrationHost().canResumePendingResidentOffline(ghostId),
      onResumePendingResidentOffline: (ghost) => {
        if (!isGhostAvailableForActiveSession(installedGhostStoragePart(ghost))) return;
        getNamespaceMigrationHost().rememberOfflineResident(ghost.manifest.id);
        spawnIfResident(ghost, true);
      },
      preparePendingResidentForMigration: (ghostId) =>
        getNamespaceMigrationHost().preparePendingResidentForMigration(ghostId),
      onPendingResidentMigrationDeferred: (ghostId) =>
        getNamespaceMigrationHost().schedulePendingResidentMigrationRetry(ghostId),
      onPendingResidentMigrationSettled: (ghostId, committed) =>
        getNamespaceMigrationHost().onPendingResidentMigrationSettled(ghostId, committed),
      beforeNamespaceCommit: (ghostId, namespace) => {
        const marketLedger = getPluginMarketLedger();
        if (!marketLedger.stampNamespaceIfAbsent(ghostId, namespace) &&
            marketLedger.hasInstalledRecordForGhostId(ghostId)) {
          throw new Error('Plugin market namespace migration could not stamp the installed record');
        }
      },
      onNamespaceCommitted: (ghostId, namespace) => {
        revokeLegacyGhostProtocolPartition(ghostId);
        getNamespaceMigrationHost().forgetOfflineResident(ghostId);
        getNamespaceMigrationHost().clearPendingResidentMigrationRetry(ghostId);
        const ownerKey = activeOwnerScopeKey();
        queueMicrotask(() => {
          if (activeOwnerScopeKey() !== ownerKey) return;
          const ghost = managerSingleton?.list().find((candidate) =>
            candidate.manifest.id === ghostId && candidate.namespace === namespace &&
            candidate.namespaceState !== 'pending');
          if (ghost) spawnIfResident(ghost);
        });
      },
      onArchiveSourceState: async (fromPart, archivePart) => {
        assertGhostRelocationDbReady();
        const releaseMutation = beginGhostMutation(captureGhostMutationOwner());
        try {
          await relocateGhostUserData(fromPart, archivePart);
        } finally {
          releaseMutation();
        }
      },
      onCommittedSourceArchive: async (archivePart) => {
        assertGhostRelocationDbReady();
        const owner = captureGhostMutationOwner();
        const releaseMutation = beginGhostMutation(owner);
        try {
          if (!isSameGhostMutationOwner(owner)) throw new Error('Ghost archive cleanup owner changed');
          if (!archivedPluginPageActivityCleaner) {
            throw new Error('Plugin task storage is not ready for archived page cleanup');
          }
          await archivedPluginPageActivityCleaner(archivePart);
        } finally {
          releaseMutation();
        }
      },
      onUninstallSourceState: async (fromPart, context) => {
        const owner = captureGhostMutationOwner();
        const releaseMutation = beginGhostMutation(owner);
        const assertCurrent = () => {
          if (!isSameGhostMutationOwner(owner)) throw new Error('Plugin uninstall owner changed');
          context.assertCurrent();
        };
        try {
          // Release the source lock before taking any consumer lock.
          await withActiveOwnerGhostOauthMutationLock(fromPart, assertCurrent);
          assertCurrent();
          await relocateGhostAccountReuseReferences(fromPart, null);
          assertCurrent();
          if (context.cleanupPrivateState) return await cleanupUninstalledGhostData(fromPart, assertCurrent);
        } finally { releaseMutation(); }
      },
      isTrustedBundledSource,
      recordBuiltinTombstone: (id) => recordBuiltinTombstone(brainRootDir(), id, log),
      clearBuiltinTombstone: (id) => clearBuiltinTombstone(brainRootDir(), id, log),
      log,
    });
    getGhostSetupManifestTracker().seed(managerSingleton.list());
  }
  return managerSingleton;
}

/**
 * 发布者/审核公钥信任表随 Cindy 版本发布，只有公钥没有私钥。坏文件降级为空表：
 * 发布者签名仍会验包完整性，但不会显示“已验证/已审核”。
 */
function loadGhostTrustRegistry(): GhostTrustRegistry {
  const trustPath = app.isPackaged
    ? path.join(process.resourcesPath, 'ghost-trust.json')
    : path.join(app.getAppPath(), 'resources', 'ghost-trust.json');
  try {
    const raw = JSON.parse(fs.readFileSync(trustPath, 'utf8')) as Record<string, unknown>;
    const readKeys = (value: unknown): NonNullable<GhostTrustRegistry['publishers']> => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      const out: NonNullable<GhostTrustRegistry['publishers']> = {};
      for (const [keyId, entry] of Object.entries(value as Record<string, unknown>)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const item = entry as Record<string, unknown>;
        if (typeof item.name !== 'string' || typeof item.publicKey !== 'string') continue;
        out[keyId] = { name: item.name, publicKey: item.publicKey };
      }
      return out;
    };
    return {
      publishers: readKeys(raw.publishers),
      reviewers: readKeys(raw.reviewers),
    };
  } catch (err) {
    log.warn('ghost trust registry unavailable; signed publishers stay unverified', {
      trustPath,
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

let runtimeSingleton: GhostRuntime | null = null;

/**
 * 意识运行时单例:芯片型意识的沙箱进程生命周期。
 * 熔断(60s 内 3 崩)→ 自动转沉睡(setEnabled false),用户在设置页看到
 * 唤醒开关被关掉,重新打开即 resetFuse 重获新生。
 */
type ActivePluginUsageService = NonNullable<ReturnType<typeof currentPluginUsageService>>;

function createPluginUsageObserver(
  service: ActivePluginUsageService,
  handle: PluginUsageHandle,
  id: string,
  revision: string,
  source: { operation?: string; sessionId?: string; origin?: PluginUsageSource },
) {
  return {
    isCurrent: () => {
      const current = service.captureBound(id, revision);
      return current?.subjectId === handle.subjectId && current.historyGeneration === handle.historyGeneration;
    },
    accepted: (callId: string, kind: PluginUsageEntryKind, at: number) =>
      service.accept(handle, callId, source.operation ?? kind, source.sessionId ?? null, at, kind,
        undefined, source.origin, kind === 'tool'),
    settled: (callId: string, outcome: PluginUsageOutcome) =>
      service.settle(handle, callId, outcome),
  };
}

type ApprovedUsageGhostTarget = Pick<InstalledGhost, 'dir' | 'manifest' | 'namespaceState' | 'namespace'> & {
  instanceKey?: string;
  approval: { state: 'approved'; revision: string };
};

/**
 * 核验插件用量归属所需的实时批准、启停、退休与会话/账号可用性事实：
 * 精确实例键直走 readInstalledInstanceTarget + readApprovedInstallReceipt + .disabled，
 * 跳过 sourcesForInstance（市场账本）、随包种子与本地化 UI 完整投影；
 * 未命中精确实例（如裸 id 或注册表未初扫）或替身缺少轻量入口时回退 findGhostForInstanceId。
 */
function readApprovedEnabledUsageTarget(id: string): ApprovedUsageGhostTarget | null {
  if (isAppSessionBoundaryPending()) return null;
  const manager = getGhostManager();
  if (
    typeof manager.readInstalledInstanceTarget === 'function' &&
    typeof manager.readApprovedInstallReceipt === 'function'
  ) {
    const target = manager.readInstalledInstanceTarget(id);
    if (target) {
      if (findFeatureRetirement(target.manifest) || hasDisabledMarker(target.dir)) return null;
      const receipt = manager.readApprovedInstallReceipt(id, target.approval.revision);
      if (!receipt?.enabled) return null;
      if (!isGhostAvailableForActiveSession(installedGhostStoragePart(target))) return null;
      return target;
    }
  }
  const ghost = findGhostForInstanceId(id);
  if (!ghost?.enabled || ghost.approval.state !== 'approved') return null;
  return ghost as ApprovedUsageGhostTarget;
}

function invocationScopeFor(
  id: string,
  revision: string,
  owner = getActiveDataOwnerPushStamp(),
): string {
  return JSON.stringify([activeOwnerScopeKey(), owner.ownerGeneration, getCurrentDbClientSnapshot()?.clientEpoch,
    revision, invocationRuntimeGenerations.get(id) ?? 0]);
}

function observePluginUsageForTarget(
  id: string,
  target: ApprovedUsageGhostTarget,
  owner: ReturnType<typeof getActiveDataOwnerPushStamp>,
  source: InvocationSource,
): PluginInvocationObserver | null {
  const service = currentPluginUsageService();
  if (!service) return null;
  const revision = target.approval.revision;
  const existing = service.captureBound(id, revision);
  if (existing) return createPluginUsageObserver(service, existing, id, revision, source);

  type QueuedUsage = { kind: 'accepted'; callId: string; eventKind: PluginUsageEntryKind; at: number; admission: number | null }
    | { kind: 'settled'; callId: string; outcome: PluginUsageOutcome };
  const queued: QueuedUsage[] = [];
  let handle: PluginUsageHandle | null = null;
  let failed = false;
  const flush = () => {
    if (!handle) return;
    const current = handle;
    for (const event of queued.splice(0)) {
      try {
        if (event.kind === 'accepted')
          service.accept(current, event.callId, source.operation ?? event.eventKind,
            source.sessionId ?? null, event.at, event.eventKind, event.admission, source.origin, event.eventKind === 'tool');
        else service.settle(current, event.callId, event.outcome);
      } catch { /* usage reporting is best-effort */ }
    }
  };
  const candidate = source.context as InstalledGhost | undefined;
  const matchedCandidate = candidate &&
    candidate.enabled &&
    candidate.approval.state === 'approved' &&
    candidate.approval.revision === revision &&
    candidate.dir === target.dir &&
    installedGhostStoragePart(candidate) === id
    ? candidate
    : null;
  void (async () => {
    const fullGhost = matchedCandidate ?? findGhostForInstanceId(id);
    if (!fullGhost?.enabled || fullGhost.approval.state !== 'approved' || fullGhost.approval.revision !== revision) {
      failed = true;
      queued.length = 0;
      return;
    }
    const identity = readPluginUsageIdentity(fullGhost);
    if (!identity) { failed = true; queued.length = 0; return; }
    const bound = await service.ensure(identity);
    if (!bound) { failed = true; queued.length = 0; return; }
    handle = bound;
    flush();
  })().catch(() => { failed = true; queued.length = 0; });
  return {
    isCurrent: () => {
      // Usage reporting is auxiliary; a binding failure must not invalidate the invocation.
      if (handle) {
        const current = service.captureBound(id, revision);
        return current?.subjectId === handle.subjectId &&
          current.historyGeneration === handle.historyGeneration;
      }
      const currentOwner = getActiveDataOwnerPushStamp();
      const currentTarget = readApprovedEnabledUsageTarget(id);
      return currentOwner.dataOwnerId === owner.dataOwnerId &&
        currentOwner.ownerGeneration === owner.ownerGeneration &&
        currentTarget !== null &&
        currentTarget.approval.revision === revision;
    },
    accepted: (callId, kind, at) => {
      if (failed) return;
      queued.push({ kind: 'accepted', callId, eventKind: kind, at, admission: service.captureReporting() });
      flush();
    },
    settled: (callId, outcome) => {
      if (failed) return;
      queued.push({ kind: 'settled', callId, outcome });
      flush();
    },
  };
}

const invocationRuntimeGenerations = new Map<string, number>();
const pluginInvocations = new PluginInvocations({
  scope: id => {
    const target = readApprovedEnabledUsageTarget(id);
    return target ? invocationScopeFor(id, target.approval.revision) : null;
  },
  resolve: id => {
    const target = readApprovedEnabledUsageTarget(id);
    if (!target) return null;
    const owner = getActiveDataOwnerPushStamp();
    return {
      scope: invocationScopeFor(id, target.approval.revision, owner),
      observe: source => observePluginUsageForTarget(id, target, owner, source),
    };
  },
  observe: (id, source) => {
    const target = readApprovedEnabledUsageTarget(id);
    if (!target) return null;
    return observePluginUsageForTarget(id, target, getActiveDataOwnerPushStamp(), source);
  },
});

/** Execution services pass only Host operation ids; this is not a plugin-facing counter. */
export function preparePluginInvocation(id: string, operationId: string, parentId?: string,
  operation?: string, sessionId?: string): string {
  try {
    return pluginInvocations.begin(id, 'execution', { id: operationId, parentId, operation, sessionId }).id;
  } catch {
    if (parentId !== undefined) throw Object.assign(new Error('INVALID_INVOCATION'), { code: 'INVALID_INVOCATION' });
    log.warn('plugin invocation bookkeeping unavailable');
    return operationId;
  }
}

export function acceptPluginInvocation(id: string, invocationId: string): void {
  try { pluginInvocations.acceptIdentity(id, invocationId); }
  catch { log.warn('plugin invocation acceptance bookkeeping unavailable'); }
}

export function recordAcceptedPluginUsage(
  id: string, kind: PluginUsageEntryKind, origin: PluginUsageSource, sessionId?: string | null, eventId?: string,
): void {
  try {
    pluginInvocations.recordAccepted(id, kind, { id: eventId, origin, sessionId: sessionId ?? undefined });
  } catch { /* Telemetry must not change the outcome of the accepted operation. */ }
}

function findGhostForUsageInstance(id: string): (ApprovedUsageGhostTarget & { enabled: true }) | null {
  const target = readApprovedEnabledUsageTarget(id);
  return target && installedGhostStoragePart(target) === id ? { ...target, enabled: true } : null;
}

/** A turn may be queued across a host/account change; hold the original instance and owner. */
export function observePluginEngineTurn(id: string, sessionId?: string): ((source: PluginUsageSource) => void) | undefined {
  const owner = getActiveDataOwnerPushStamp();
  const ghost = findGhostForUsageInstance(id);
  if (!ghost?.enabled || ghost.approval.state !== 'approved') return undefined;
  const revision = ghost.approval.revision;
  return source => {
    if (isAppSessionBoundaryPending() || !isGhostOwnerStampCurrent(owner)) return;
    const active = findGhostForUsageInstance(id);
    if (active?.approval.state !== 'approved' || active.approval.revision !== revision) return;
    recordAcceptedPluginUsage(id, 'engine-turn', source, sessionId);
  };
}

/** Both sandbox pages and Node workers release their Host-owned resources here. */
function disposePluginRuntimeHostServices(id: string): void {
  // 插件停用、卸载、崩溃或熔断:它的表单按取消结算并收起,不再占着全局唯一的表单位置。
  getGhostFormDialogBridge()?.cancelAll(id);
  networkSlotSingleton?.disposeGhost(id);
  fsSlotSingleton?.disposePlugin(id);
  liveScreenHostSingleton?.clearPlugin(id);
  getDesktopHostTerminalService(false)?.disposePlugin(id);
  disposePluginHostTools(id);
}

let ghostIdleReaperSingleton: GhostIdleReaper | null = null;
function getGhostIdleReaper(): GhostIdleReaper {
  return (ghostIdleReaperSingleton ??= new GhostIdleReaper({
    listRuntimeStates: () => runtimeSingleton?.listStates() ?? {},
    getGhost: findGhostForInstanceId,
    stopRuntime: (id) => { runtimeSingleton?.stop(id); },
    isEventSubscribed: (id) => subscribedEventPluginIds().has(id),
    hasActivePanel: (id) => panelGuestRegistrySingleton?.hasActiveHolderForInstance(id) === true,
    isBusy: (id) =>
      hasPendingGhostCalls(id) ||
      hasAdditionalGhostActivity(id) ||
      hasRunningGhostErrand(id) ||
      hasRunningGhostCindyWork(id),
    getLastActivityAt: getGhostLastActivityAt,
    log,
  }));
}

export function getGhostRuntime(): GhostRuntime {
  if (!runtimeSingleton) {
    runtimeSingleton = new GhostRuntime({
      adapter: electronSandboxAdapter,
      log,
      startBlockedReason: (id) => libraryRestartRequiredReason(
        isValidPluginInstallRelId(id) ? pluginInstallStoragePart(id) : id,
      ),
      // 熔断不再自动转沉睡(Lizi 2026-07-09 定案):面板原地显示错误状态,
      // 关闭(沉睡)/ 重载都由用户在面板上决定,主机只记日志。
      onFused: (id) => log.warn('ghost fused after repeated crashes', { id }),
      onStateChanged: (id, state) => {
        const storagePart = isValidPluginInstallRelId(id) ? pluginInstallStoragePart(id) : id;
        log.info('ghost runtime state', { id, state });
        getGhostIdleReaper().onRuntimeStateChanged(storagePart, state);
        if (state === 'running') noteGhostRuntimeActivity(storagePart);
        if (['off', 'stopping', 'crashed', 'fused'].includes(state)) {
          hostToolPollGuardSingleton?.clearPlugin(storagePart);
          pluginDeviceSync.invalidate(storagePart);
          pluginLiveScreenViews.invalidate(storagePart);
          releasePluginUiRegions(storagePart);
          releasePluginAppearance(storagePart);
        }
        // 崩溃/熄灯时把该意识名下的在途工具调用收掉(结构化失败给 agent)。
        getGhostPipeDispatcher().onRuntimeState(storagePart, state);
        if (state !== 'running') {
          if (state !== 'starting') disposePluginRuntimeHostServices(storagePart);
          modelPickerSingleton?.cancel(storagePart);
          pluginInvocations.invalidate(storagePart);
          invocationRuntimeGenerations.set(storagePart, (invocationRuntimeGenerations.get(storagePart) ?? 0) + 1);
        }
        broadcastGhostRuntimeStates();
      },
    });
  }
  return runtimeSingleton;
}

let primaryChoiceOpen = false;
function getLoadedPluginVersion(ghost: InstalledGhost): string | null {
  return runtimeSingleton?.isRunningInstall(ghost) || nodeRuntimeBrokerSingleton?.isRunningInstall(ghost)
    ? ghost.manifest.version
    : null;
}

export async function observeLoadedPluginVersion(ghost: InstalledGhost, current: () => boolean): Promise<string | null> {
  const resident = ghost.enabled && (ghost.manifest.launch === 'resident' || ghost.manifest.node?.lifecycle === 'resident');
  const deadline = performance.now() + 4_000;
  while (current()) {
    const version = getLoadedPluginVersion(ghost);
    if (version || !resident || performance.now() >= deadline) return version;
    await new Promise<void>(resolve => setTimeout(resolve, 100));
  }
  return null;
}

async function accessPluginAutomationHost(
  ghost: InstalledGhost,
  key: string,
  choice: { revision: number; useThisDevice: boolean } | null,
  current: () => boolean,
  confirm: boolean,
) {
    const account = pluginAutomationAccount(key, current);
    let role: AutomationHostChoice;
    try { role = await account.read(); }
    catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return { ok: false, errorCode: 'AUTOMATION_SERVICE_PENDING' };
      return { ok: false, errorCode: 'AUTOMATION_HOST_UNAVAILABLE' };
    }
    if (!current()) return { ok: false, errorCode: 'SYNC_OFFLINE' };
    const toHost = (selection: AutomationHostChoice) => ({
      ...selection,
      deviceId: selection.isPrimary ? getDeviceId() : selection.deviceId ?? null,
    });
    const previousHost = choice ? toHost(role) : undefined;
    if (choice) {
      if (choice.revision !== role.revision) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
      const parent = confirm ? getDeepLinkMainWindow() : null;
      if ((confirm && (!parent || parent.isDestroyed())) || primaryChoiceOpen) return { ok: false, errorCode: 'HOST_NOT_READY' };
      primaryChoiceOpen = true;
      try {
        if (confirm && parent) {
          const message = t(choice.useThisDevice ? 'settings.ghosts.detail.automationHostSelect' : 'settings.ghosts.detail.automationHostClear')
            .replaceAll('{{name}}', () => ghost.manifest.name);
          const answer = await dialog.showMessageBox(parent, { type: 'question', message,
            buttons: [t('commonUi.confirmDialog.confirm'), t('commonUi.confirmDialog.cancel')], defaultId: 1, cancelId: 1, noLink: true });
          if (answer.response !== 0) return { ok: false, errorCode: 'CANCELLED' };
        }
        if (!current()) return { ok: false, errorCode: 'SYNC_OFFLINE' };
        try { role = await account.select(choice.revision, choice.useThisDevice); }
        catch (err) {
          if ((err as { statusCode?: number }).statusCode === 409) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
          return { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' };
        }
        if (!confirm) {
          try {
            role = await account.read();
            if (!role.isPrimary) return { ok: false, errorCode: 'HOST_CHOICE_CHANGED' };
          } catch { return { ok: false, errorCode: 'AUTOMATION_HOST_RESULT_UNKNOWN' }; }
        }
      } finally { primaryChoiceOpen = false; }
    }
    if (!current()) return { ok: false, errorCode: 'SYNC_OFFLINE' };
    if (getCurrentDbClientUserId() !== getActiveAppSession().dataOwnerId) return { ok: false, errorCode: 'HOST_NOT_READY' };
    const schedules = localDbSchema.schedules;
    const rows = await getDbClient().drizzle.select({ id: schedules.id, name: schedules.name, status: schedules.status })
      .from(schedules).where(eq(schedules.primaryHostKey, key));
    const localSchedule = rows.some(r => r.status === 'active') ? 'active' : rows.some(r => r.status === 'paused') ? 'paused' : rows.length ? 'expired' : 'none';
    return { ok: true, ...toHost(role), localSchedule,
      ...(!confirm ? { schedules: rows, ...(previousHost ? { previousHost } : {}) } : {}) };
}

export async function executeAgentPluginOperation(
  ghost: InstalledGhost,
  operation: AgentPluginOperation,
  current: () => boolean,
  callSettingsTool?: Parameters<typeof executePluginSettings>[3],
): Promise<Record<string, unknown>> {
  const instanceId = installedGhostStoragePart(ghost);
  const approval = ghostInstallApprovalToken(ghost.approval);
  if (!current()) return { ok: false, errorCode: 'PERMISSION_DENIED' };
  if (operation.kind === 'inspect') {
    const stillInstalled = () => {
      if (!current()) return false;
      const latest = findGhostForInstanceId(instanceId);
      return Boolean(latest && latest.manifest.version === ghost.manifest.version &&
        ghostInstallApprovalToken(latest.approval) === approval);
    };
    const loadedVersion = operation.observeRuntime
      ? await observeLoadedPluginVersion(ghost, stillInstalled)
      : getLoadedPluginVersion(ghost);
    if (!stillInstalled()) return { ok: false, errorCode: 'PRECONDITION_FAILED' };
    return { ok: true, installed_version: ghost.manifest.version, loaded_version: loadedVersion };
  }
  const authorized = () => {
    if (!current()) return false;
    const latest = findGhostForInstanceId(instanceId);
    return Boolean(latest?.enabled && latest.approval.state === 'approved' &&
      ghostInstallApprovalToken(latest.approval) === approval && isGhostAvailableForActiveSession(instanceId));
  };
  if (!authorized()) return { ok: false, errorCode: 'PLUGIN_UNAVAILABLE' };
  if (operation.kind === 'settings') {
    return executePluginSettings(ghost, operation.operation, authorized,
      callSettingsTool ?? (request => getGhostPipeDispatcher().callGhostTool(request)));
  }
  if (ghost.namespaceState !== 'confirmed' || ghost.namespace === undefined ||
      ghost.manifest.deviceSync !== true || ghost.manifest.agent?.schedule !== true) {
    return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' };
  }
  return accessPluginAutomationHost(ghost, pluginAutomationHostKey(ghost.namespace, ghost.manifest.id),
    operation.operation.action === 'select' ? { revision: operation.operation.revision, useThisDevice: true } : null,
    authorized, false);
}

export const pluginDeviceSync = new PluginDeviceSync({
  automationHost: (ghost, key, choice, current) => accessPluginAutomationHost(ghost, key, choice, current, true),
  scope: activeOwnerScopeKey,
  keys: deviceSyncKeyStore,
  getGhost: findGhostForInstanceId,
  listGhosts: () => getGhostManager().list(),
  log: { warn: (message, meta) => log.warn(message, meta) },
  deliver: async (ghost, message, isCurrent) => {
    if (!isCurrent()) return false;
    const scope = activeOwnerScopeKey();
    const id = installedGhostStoragePart(ghost);
    const runtime = getGhostRuntime();
    const started = await runtime.spawn(ghost);
    if (!started.ok || !await runtime.waitUntilRunning(id)) return false;
    return started.ok && isCurrent() && scope === activeOwnerScopeKey() &&
      ghostInstallApprovalToken(findGhostForInstanceId(id)?.approval) === ghostInstallApprovalToken(ghost.approval) && sendToGhostLogic(id, message);
  },
});

/** A live screen plugin's own view of its screens on the account's other computers. */
export const pluginLiveScreenViews = new PluginLiveScreenViews({
  available: () => getAppCapabilities().canUseDeviceLink && !isAppSessionBoundaryPending(),
  identity: (instance) => {
    const ghost = findGhostForInstanceId(instance);
    return ghost && ghost.enabled && ghost.manifest.liveScreen === true && ghost.manifest.node
      ? pluginStoragePart(installedGhostLogicalIdentity(ghost)) : null;
  },
});

let dispatcherSingleton: GhostPipeDispatcher | null = null;

/**
 * 返回当前阻塞在指定插件在途工具调用上的宿主已验身 sessionId 列表。
 * 仅用于 cindy_scheduler 的 schedule_delete / schedule_pause 豁免发起方 run，
 * 不向插件暴露 session 身份或改变插件权限边界。
 *
 * - 携带 callId 时仅按该条在途调用精确匹配（不回退）；
 * - 存量插件未传 callId 时，排除正在处理手动卡片点击（card-action）或刚有面板点击手势的场景，
 *   确保用户手动点停止/暂停时不会错误豁免当前轮次。
 */
export function getPendingGhostCallSessionIds(pluginId: string, callId?: string): string[] {
  if (!dispatcherSingleton) return [];
  return resolvePendingGhostCallSessionIds(pluginId, callId, {
    pendingCallSessionIdFor: (id, cid) => dispatcherSingleton!.pendingCallSessionIdFor(id, cid),
    pendingCallSessionIdsFor: (id) => dispatcherSingleton!.pendingCallSessionIdsFor(id),
    hasActiveUserGesture: (id) => errandSlotSingleton?.hasActiveUserGesture(id) === true,
    isSessionCardActionBusy: (sid) => sessionActivityTrackerSingleton?.isSessionBusy(sid) === true,
  });
}

/**
 * 管子工具派发器单例:ghost 总机(cindy-tools)的 callGhostTool 真身。
 * deps 全部懒取现查——装/卸/唤醒/沉睡即时反映(网关模式的"现查现报"承诺
 * 从总机一路贯穿到派发器)。
 */
export function getGhostPipeDispatcher(): GhostPipeDispatcher {
  if (!dispatcherSingleton) {
    dispatcherSingleton = new GhostPipeDispatcher({
      getGhost: findGhostForInstanceId,
      ownerScope: ghostOwnerScope,
      runtimeStateOf: (id) => getGhostRuntime().stateOf(id),
      spawn: (ghost) => getGhostRuntime().spawnForTool(ghost),
      sendToGhost: (ghostId, payload) => sendToGhostLogic(ghostId, payload),
      onActivity: noteGhostInteractiveActivity,
      prepareUsage: (ghost, callId, toolName, sessionId) => {
        const invocation = pluginInvocations.begin(installedGhostStoragePart(ghost), 'tool',
          { id: callId, operation: toolName, sessionId, context: ghost });
        return {
          accepted: () => pluginInvocations.accept(invocation),
          settled: outcome => pluginInvocations.settle(invocation, outcome),
        };
      },
      log,
    });
  }
  return dispatcherSingleton;
}

const ghostLastActivityAt = new Map<string, number>();
const ghostLastInteractiveActivityAt = new Map<string, number>();
const ghostLastAutonomousActivityAt = new Map<string, number>();

export function noteGhostRuntimeActivity(ghostId: string, at = Date.now()): void {
  const prev = ghostLastActivityAt.get(ghostId) ?? 0;
  if (at >= prev) ghostLastActivityAt.set(ghostId, at);
}

/** Records user/agent/engine-driven plugin interaction for idle-upgrade cooldown. */
export function noteGhostInteractiveActivity(ghostId: string, at = Date.now()): void {
  noteGhostRuntimeActivity(ghostId, at);
  const prev = ghostLastInteractiveActivityAt.get(ghostId) ?? 0;
  if (at >= prev) ghostLastInteractiveActivityAt.set(ghostId, at);
}

/** Records plugin-initiated autonomous work (short burst-gap grace, does not reset full cooldown). */
export function noteGhostAutonomousActivity(ghostId: string, at = Date.now()): void {
  noteGhostRuntimeActivity(ghostId, at);
  const prev = ghostLastAutonomousActivityAt.get(ghostId) ?? 0;
  if (at >= prev) ghostLastAutonomousActivityAt.set(ghostId, at);
}

export function getGhostLastActivityAt(ghostId: string): number | null {
  return ghostLastActivityAt.get(ghostId) ?? null;
}

export function getGhostLastUpgradeActivityAt(ghostId: string): number | null {
  return ghostLastInteractiveActivityAt.get(ghostId) ?? null;
}

export function getGhostLastAutonomousActivityAt(ghostId: string): number | null {
  return ghostLastAutonomousActivityAt.get(ghostId) ?? null;
}

onPluginEngineTurnActivity((ghostId) => {
  noteGhostInteractiveActivity(ghostId);
});

/** Additional in-flight plugin runtime activity beyond pipe/errand/cindy/engine probes. */
export function hasAdditionalGhostActivity(ghostId: string): boolean {
  return (
    (inFlightHostToolCalls.get(ghostId) ?? 0) > 0 ||
    fsSlotSingleton?.hasInFlightRequests(ghostId) === true ||
    networkSlotSingleton?.hasInFlightRequests(ghostId) === true ||
    isGhostHandoffBusy(ghostId) ||
    sessionActivityTrackerSingleton?.hasActivityForRuntime(ghostId) === true ||
    nodeRuntimeBrokerSingleton?.hasPendingRequestsFor(ghostId) === true ||
    hasActivePluginAppInstance(ghostId) ||
    liveScreenHostSingleton?.hasActiveScreenFor(ghostId) === true ||
    pluginLiveScreenViews.hasActiveViewsFor(ghostId)
  );
}

export function hasPendingGhostCalls(ghostId: string): boolean {
  return getGhostPipeDispatcher().hasPendingCallsFor(ghostId);
}

let agentSlotSingleton: GhostAgentSlot | null = null;

/** Agent 新回合槽单例：一次性点击票、后台权限与模板替换的统一守门点。 */
export function getGhostAgentSlot(): GhostAgentSlot {
  if (!agentSlotSingleton) {
    agentSlotSingleton = new GhostAgentSlot({
      getGhost: findGhostForInstanceId,
      log,
    });
  }
  return agentSlotSingleton;
}

/** maker-ipc 完成初始化后注入真实会话 runner；保持 cindy-brain 不反向依赖它。 */
export function setGhostAgentTurnRunner(runner: GhostAgentTurnRunner | null): void {
  getGhostAgentSlot().setRunner(runner);
}

const ghostAgentModelsCache = createGhostAgentModelsCache({ accessRevision: id => ghostPeerAccessRevision?.(id) });
let listGhostAgentLocations: (() => Promise<GhostAgentLocationsReadResult>) | null = null;
let ghostPeerAccessRevision: ((deviceId?: string) => string) | undefined;
let readGhostAgentRemoteViews: ((agentDeviceId: string) => Promise<ProviderView[]>) | null = null;
let readGhostAgentRemotePluginEngines: ((agentDeviceId: string) => Promise<readonly PluginEngineView[]>) | null = null;
let readGhostAgentRemoteStatus: RemotePluginRouteAgentStatus | null = null;

/** maker-ipc 注入设备列表与跨设备目录读取；静态 import device-link 会成环。 */
export function setGhostAgentModelLocationSources(sources: {
  peerAccessRevision: (deviceId?: string) => string;
  listLocations: () => Promise<GhostAgentLocationsReadResult>;
  readRemoteViews: (agentDeviceId: string) => Promise<ProviderView[]>;
  readRemotePluginEngines?: (agentDeviceId: string) => Promise<readonly PluginEngineView[]>;
  readRemoteStatus?: RemotePluginRouteAgentStatus;
} | null): void {
  listGhostAgentLocations = sources?.listLocations ?? null;
  ghostPeerAccessRevision = sources?.peerAccessRevision;
  readGhostAgentRemoteViews = sources?.readRemoteViews ?? null;
  readGhostAgentRemotePluginEngines = sources?.readRemotePluginEngines ?? null;
  readGhostAgentRemoteStatus = sources?.readRemoteStatus ?? null;
}

/** maker-ipc 完成初始化后注入「切到这条可见任务」；保持 cindy-brain 不反向依赖 deepLink。 */
export function setGhostSessionRevealer(reveal: ((sessionId: string) => void) | null): void {
  getGhostAgentSlot().setRevealSession(reveal);
  getGhostErrandSlot().setRevealSession(reveal);
  getGhostTaskViewSlot().setRevealSession(reveal);
}

const pluginTargetSlot = new PluginTargetSlot();
export function setPluginTargetAdapter(adapter: PluginTargetAdapter): void { pluginTargetSlot.adapter = adapter; }
let pluginObserveAdapter: PluginObserveAdapter | null = null;
export function setPluginObserveAdapter(adapter: PluginObserveAdapter | null): void { pluginObserveAdapter = adapter; }
let pluginCompanionAdapter: PluginCompanionAdapter | null = null;
let pluginCompanionHub: CompanionWatchHub | null = null;
/**
 * Install the data behind `cindy.companions`. Returns the watch hub the caller feeds with changes
 * (island activity, companion homes, pushes from the computers companions run on).
 */
export function setPluginCompanionAdapter(adapter: PluginCompanionAdapter | null): CompanionWatchHub | null {
  pluginCompanionHub?.dispose();
  pluginCompanionAdapter = adapter;
  pluginCompanionHub = adapter ? createCompanionWatchHub({
    send: sendToGhostLogic,
    approved: id => hasPluginCompanionsApproval(findGhostForInstanceId(id)),
  }) : null;
  return pluginCompanionHub;
}
export async function assertPluginTargetQueuedDelivery(taskId: string, clientId: string): Promise<void> {
  await pluginTargetSlot.assertQueuedDelivery(taskId, clientId);
}

let pluginTaskHandler: PluginTaskHandler | null = null;
export function setPluginTaskHandler(handler: PluginTaskHandler | null): void { pluginTaskHandler = handler; }
let pluginTaskUninstaller: ((pluginId: string, remove: () => Promise<void>, sourceKey?: string) => Promise<void>) | null = null;
export function setPluginTaskUninstaller(handler: typeof pluginTaskUninstaller): void { pluginTaskUninstaller = handler; }
let pluginPageActivityCleaner: ((pluginId: string, sourceKey: string) => Promise<void>) | null = null;
export function setPluginPageActivityCleaner(handler: typeof pluginPageActivityCleaner): void { pluginPageActivityCleaner = handler; }
let archivedPluginPageActivityCleaner: ((archivePluginId: string) => Promise<void>) | null = null;
export function setArchivedPluginPageActivityCleaner(handler: typeof archivedPluginPageActivityCleaner): void {
  archivedPluginPageActivityCleaner = handler;
  if (handler && pluginTaskRelocator) {
    void managerSingleton?.retryInterruptedMutationsAfterDbReady().catch((error) => {
      log.warn('ghost mutation recovery after archived page cleaner readiness failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}
let pluginTaskRelocator: ((from: string, to: string) => Promise<void>) | null = null;
export function setPluginTaskRelocator(handler: typeof pluginTaskRelocator): void {
  pluginTaskRelocator = handler;
  if (handler) {
    void managerSingleton?.retryInterruptedMutationsAfterDbReady().catch((error) => {
      log.warn('ghost mutation recovery after task storage readiness failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
}

/** Approval revision participates in Auto decision cache identity (including reinstall/update). */
export function pluginTaskAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return ghost?.enabled && ghost.manifest.agent?.tasks && ghost.approval.state === 'approved'
    ? ghost.approval.revision : null;
}

export function pluginTargetAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginTargetApproval(ghost) ? pluginTaskAuthorizationRevision(id) : null;
}

function pluginObserveAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginObserveApproval(ghost) ? ghostInstallApprovalToken(ghost?.approval) : null;
}

function pluginCompanionAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginCompanionsApproval(ghost) ? ghostInstallApprovalToken(ghost?.approval) : null;
}

export function pluginDelegationAuthorizationRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginDelegationApproval(ghost) ? pluginTaskAuthorizationRevision(id) : null;
}

// Undefined means this plugin opted out of its Host task card. Saved settings
// remain on disk, but are neither read nor used for that plugin at runtime.
export function getPluginTaskDefaults(id: string) {
  const ghost = findGhostForInstanceId(id);
  return ghost && ghost.manifest.showTaskPreferences !== false ? readPluginTaskConfig(id) : undefined;
}

export function isPluginTaskAuthorized(id: string): boolean {
  const ghost = findGhostForInstanceId(id);
  return hasPluginTaskApproval(ghost);
}

let errandSlotSingleton: GhostErrandSlot | null = null;

/** Only the Host's active same-plugin call can supply model context. Not an authority grant. */
export function getPluginTaskSourceSessionId(ghostId: string, callId?: string): string | undefined {
  if (!callId) return undefined;
  const call = getGhostCardService().inFlightCallInfoOf(callId);
  return call?.ghostId === ghostId && !call.remoteHostId ? call.sessionId ?? undefined : undefined;
}

/** Legacy result-returning adapter; does not own ordinary task configuration. */
export function getGhostErrandSlot(): GhostErrandSlot {
  if (!errandSlotSingleton) {
    errandSlotSingleton = new GhostErrandSlot({
      resolveSourceSessionId: getPluginTaskSourceSessionId,
      getGhost: findGhostForInstanceId,
      // wait 模式的署名单在途期间替管子那头的 tool-call 续命(同 cindy 槽契约)。
      holdPipeCall: (ghostId, callId, budgetMs) =>
        getGhostPipeDispatcher().holdCall(ghostId, callId, budgetMs),
      releasePipeCall: (ghostId, callId) => getGhostPipeDispatcher().releaseCall(ghostId, callId),
      consumeUserActionToken: (token, ghostId) =>
        getGhostAgentSlot().consumeUserActionToken(token, ghostId),
      log,
    });
  }
  return errandSlotSingleton;
}

export function hasRunningGhostErrand(ghostId: string): boolean {
  return getGhostErrandSlot().hasActiveErrandFor(ghostId);
}

export function hasRunningGhostCindyWork(ghostId: string): boolean {
  return getGhostCindySlot().hasInflightWorkFor(ghostId);
}

/** maker-ipc 完成初始化后注入真实派活 runner;传 null 用于退出清理。 */
export function setGhostErrandRunner(runner: GhostErrandRunner | null): void {
  getGhostErrandSlot().setRunner(runner);
}

/** 宿主确认的面板/卡片点击。派活只在这之后才切任务。 */
export function noteGhostUserGesture(ghostId: string): void {
  noteGhostInteractiveActivity(ghostId);
  getGhostErrandSlot().noteUserGesture(ghostId);
}

/** 插件展示名(errand 会话默认标题等宿主侧使用;未装返回 null)。 */
export function getInstalledGhostName(id: string): string | null {
  return findGhostForInstanceId(id)?.manifest.name ?? null;
}

/** Host-only identity for permission attempts; never a plugin-provided revision. */
export function getPluginTaskInstallRevision(id: string): string | null {
  const ghost = findGhostForInstanceId(id);
  return hasPluginTaskApproval(ghost) ? ghostInstallApprovalToken(ghost?.approval) : null;
}

let nodeRuntimeBrokerSingleton: GhostNodeRuntimeBroker | null = null;
let nodeRuntimeStartAttemptContextReader: (() => NodeRuntimeStartAttemptContext) | null = null;
const nodeRuntimeAppRunId = (() => {
  try {
    return randomUUID().replaceAll('-', '');
  } catch {
    return 'unknown';
  }
})();

/** Desktop bootstrap 注入主窗/系统的粗粒度只读快照；不注册额外全局监听。 */
export function setGhostNodeRuntimeStartAttemptContextReader(
  reader: (() => NodeRuntimeStartAttemptContext) | null,
): void {
  nodeRuntimeStartAttemptContextReader = reader;
}

/**
 * `GhostNodeRuntimeBroker.destroyAll()` is a terminal host-exit operation. An
 * account boundary still needs the old broker terminally stopped so delayed
 * retries cannot cross owners, but the singleton slot must then be cleared so
 * the next owner gets a fresh, startable broker.
 */
function resetNodeRuntimeBrokerForAccountBoundary(): void {
  const broker = nodeRuntimeBrokerSingleton;
  if (!broker) return;
  broker.destroyAll();
  if (nodeRuntimeBrokerSingleton === broker) nodeRuntimeBrokerSingleton = null;
}

/**
 * Read-only peek of currently live ACP plugin harness OS PIDs (dedicated per-task
 * child processes only; never lazily instantiates the broker).
 */
export function peekLivePluginHarnessPids(): number[] {
  return nodeRuntimeBrokerSingleton ? nodeRuntimeBrokerSingleton.listHarnessProcessPids() : [];
}

/** 随包 Node 工作进程单例：每个活跃插件一个进程，main.js 经主机中继调用。 */
export function getGhostNodeRuntimeBroker(): GhostNodeRuntimeBroker {
  if (!nodeRuntimeBrokerSingleton) {
    nodeRuntimeBrokerSingleton = new GhostNodeRuntimeBroker({
      getGhost: findGhostForInstanceId,
      onActivity: noteGhostInteractiveActivity,
      onAutonomousActivity: noteGhostAutonomousActivity,
      startBlockedReason: libraryRestartRequiredReason,
      // 更新/卸载等因旧进程迟迟不退而失败：旧版本仍在原位，进程真正退出后回到它该在的状态。
      onStopSettledLate: (instanceId) => {
        const ghost = findGhostForInstanceId(instanceId);
        if (!ghost) return;
        log.info('plugin processes exited after a timed-out stop; restoring presence', { instanceId });
        spawnIfResident(ghost);
      },
      getCallSignal: (ghostId, callId) =>
        getGhostPipeDispatcher().getPendingCallSignal(ghostId, callId),
      getCallSessionId: (ghostId, callId) =>
        getGhostPipeDispatcher().getPendingCallSessionId(ghostId, callId),
      openSecretInput: (input) => {
        const bridge = getGhostSetupInteractionBridge();
        if (!bridge) throw new Error('NODE_SECRET_INPUT_UNAVAILABLE');
        return requestNodeSecretSetup(
          {
            bridge,
            changeBus: getGhostSetupChangeBus(),
            getManifest: (ghostId) => findGhostForInstanceId(ghostId)?.manifest ?? null,
            secretSaved: ghostSecretSaved,
            storeSecret: storeGhostSecret,
          },
          input,
        );
      },
      openDeviceAuthorization: (input) => {
        const bridge = getGhostSetupInteractionBridge();
        if (!bridge) throw new Error('DEVICE_AUTHORIZATION_UNAVAILABLE');
        return openDeviceAuthorizationCard(input, {
          bridge,
          openExternal: (url) => shell.openExternal(url),
          copy: {
            title: authorizationText('pluginDeviceAuthorization.title'),
            description: authorizationText('pluginDeviceAuthorization.description'),
          },
        });
      },
      openAuthorization: (input) => {
        const bridge = getGhostSetupInteractionBridge();
        if (!bridge) throw new Error('PLUGIN_AUTHORIZATION_UNAVAILABLE');
        return openPluginAuthorizationCard(input, {
          bridge,
          openExternal: (url) => shell.openExternal(url),
          copyDeviceCode: (code) => copyPrivateDeviceCode(clipboard, code),
          copy: {
            title: authorizationText('pluginDeviceAuthorization.title'),
            description: authorizationText('pluginDeviceAuthorization.description'),
          },
        });
      },
      ownerScope: ghostOwnerScope,
      readSecret: (ghostId, secretKey) => readGhostSecret(ghostId, secretKey),
      secretSaved: ghostSecretSaved,
      authenticatedFetch: (ghostId, request, authorization, assertCurrent, signal) =>
        getGhostNetworkSlot().handleAuthenticatedNodeFetch(ghostId, request, authorization, assertCurrent, signal),
      hostToolRequest: requestPluginHostToolCall,
      onStopped: disposePluginRuntimeHostServices,
      networkRequest: (id, request) => request.op === 'fetch'
        ? getGhostNetworkSlot().handleFetchRequest(id, request)
        : getGhostNetworkSlot().handleNetworkRequest(id, request),
      resolveOauthSecret: async (ghostId, secretKey, accountId) => {
        const ghost = findGhostForInstanceId(ghostId);
        const source = ghost
          ? ghost.manifest.network?.secrets?.find(
              (s) => s.key === secretKey,
            )
          : undefined;
        if (source?.source !== 'oauth' || !source.oauth)
          return { ok: false, error: 'INVALID_DECLARATION' };
        return getGhostOauthAccountManager().getNodeAccessToken(
          ghostId,
          secretKey,
          source.oauth,
          accountId,
        );
      },
      sendToGhost: (ghostId, payload) => {
        sendToGhostLogic(ghostId, payload);
      },
      getStartAttemptContext: () =>
        nodeRuntimeStartAttemptContextReader?.() ?? {
          observedMainWindowState: 'unknown',
          observedScreenState: 'unknown',
        },
      appRunId: nodeRuntimeAppRunId,
      log,
    });
  }
  return nodeRuntimeBrokerSingleton;
}

let liveScreenHostSingleton: LiveScreenHost | null = null;

/** Remote desktop's way to the device screens plugins declare with `liveScreen`. */
export function getLiveScreenHost(): LiveScreenHost {
  liveScreenHostSingleton ??= new LiveScreenHost({
    plugins: availableGhosts,
    request: (instanceId, method, params, timeoutMs) =>
      getGhostNodeRuntimeBroker().handleRequest(
        instanceId,
        {
          type: 'node-request',
          method,
          params,
          timeoutMs,
        },
        // Background 15s liveScreen.list discovery polls must not reset the plugin's
        // idle-update cooldown; active open/input/control/close operations still do.
        { recordActivity: method !== 'liveScreen.list' },
      ),
    locale: () => (currentGhostAppContext().context.locale === 'zh-CN' ? 'zh-CN' : 'en'),
  });
  return liveScreenHostSingleton;
}

/** 意识聊天卡片更新推送通道(main → 全窗口 renderer;ghostCardStore 消费)。 */
export const GHOST_CARD_UPDATED_CHANNEL = 'ghosts:card-updated';

/** 意识后台活动(会话呼吸)推送通道(main → 全窗口 renderer;
 *  ghostSessionActivityStore 消费,载荷 { sessionId, busy })。 */
export const GHOST_SESSION_ACTIVITY_CHANNEL = 'ghosts:session-activity';

let sessionActivityTrackerSingleton: GhostSessionActivityTracker | null = null;

/**
 * 意识后台活动跟踪器单例:card-action 派发即亮呼吸,card-update 的 state
 * 声明 / TTL 静默超时熄呼吸(0↔1 转变才广播)。
 */
export function getGhostSessionActivityTracker(): GhostSessionActivityTracker {
  if (!sessionActivityTrackerSingleton) {
    sessionActivityTrackerSingleton = new GhostSessionActivityTracker({
      broadcast: (sessionId, busy) => {
        broadcastGhostWindowPush(GHOST_SESSION_ACTIVITY_CHANNEL, { sessionId, busy });
      },
      log,
    });
  }
  return sessionActivityTrackerSingleton;
}

let cardServiceSingleton: GhostCardService | null = null;

/**
 * 卡片供片服务单例(卡槽③):校验链 + 净化 + 落库 + 推送的装配点。
 * deps 全部懒取现查(与派发器同纪律):卸载/沉睡后的供片即时被拒。
 */
export function getGhostCardService(): GhostCardService {
  if (!cardServiceSingleton) {
    cardServiceSingleton = new GhostCardService({
      hasCardSlot: (ghostId) => {
        const g = findGhostForPhysicalStoragePart(ghostId);
        return !!g && g.enabled && g.manifest.card !== undefined;
      },
      sanitize: sanitizeGhostCardHtml,
      persist: persistGhostCardWithRemoteChange,
      broadcast: (payload) => {
        broadcastGhostWindowPush(GHOST_CARD_UPDATED_CHANNEL, payload);
      },
      // 重开态(card-action 后台干活)的供片驱动会话呼吸:working/未声明续期,
      // done 熄灭(TTL 兜底在跟踪器内)。
      onActivity: ({ callId, ghostId, sessionId, state }) =>
        getGhostSessionActivityTracker().noteCardUpdate(callId, sessionId, state, ghostId),
      log,
    });
  }
  return cardServiceSingleton;
}

let cardActionDispatcherSingleton: GhostCardActionDispatcher | null = null;
let mailCardServiceSingleton: MailCardService | null = null;
function getMailCardService(): MailCardService {
  return mailCardServiceSingleton ??= new MailCardService({
    cards: getGhostCardService(), read: getGhostCard, list: listGhostCardsBySession,
    persist: persistGhostCardWithRemoteChange,
    broadcast: payload => broadcastGhostWindowPush(GHOST_CARD_UPDATED_CHANNEL, payload),
  });
}

/** 交互卡(v2)按钮点击派发器单例:归属查证(内存卡服务→持久卡库兜底)+
 *  唤醒 + 管子下发 card-action。wake/sendToGhost/isRunning 与订阅网关同源。 */
export function getGhostCardActionDispatcher(): GhostCardActionDispatcher {
  if (!cardActionDispatcherSingleton) {
    cardActionDispatcherSingleton = new GhostCardActionDispatcher({
      resolveLiveInfo: (callId) => getGhostCardService().callInfoOf(callId),
      resolvePersistedCard: async (callId) => {
        const c = await getGhostCard(callId);
        return c ? { ghostId: c.ghostId, sessionId: c.sessionId ?? null, html: c.html } : null;
      },
      reopenForAction: (callId, info) => getGhostCardService().reopenForAction(callId, info),
      getGhost: findGhostForPhysicalStoragePart,
      isRunning: (id) => {
        const ghost = findGhostForPhysicalStoragePart(id);
        return !!ghost && getGhostRuntime().stateOf(installedGhostStoragePart(ghost)) === 'running';
      },
      wake: async (ghost) => {
        const r = await getGhostRuntime().spawn(ghost);
        if (!r.ok) throw new Error(r.reason);
      },
      sendToGhost: (ghostId, payload) => {
        const ghost = findGhostForPhysicalStoragePart(ghostId);
        if (!ghost || !sendToGhostLogic(installedGhostStoragePart(ghost), payload)) {
          throw new Error('ghost pipe send failed');
        }
      },
      issueUserActionToken: (ghostId, sessionId) =>
        getGhostAgentSlot().issueUserActionToken(ghostId, sessionId),
      onDelivered: (ghostId, sessionId) => recordAcceptedPluginUsage(ghostId, 'card-action', 'user', sessionId),
      pickMailAttachment: async (inline, sessionId) => {
        const result = await dialog.showOpenDialog({ properties: ['openFile'],
          ...(inline ? { filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] } : {}) });
        if (result.canceled || !result.filePaths[0]) return null;
        return prepareMailAttachmentSelection(result.filePaths[0], sessionId, inline);
      },
      prepareMailUpload: prepareMailAttachmentUpload,
      isModelRouteAvailable: isPluginModelRouteAvailableNow,
      // 呼吸起点:点击成功投递即把该会话标为"意识活动中"(结束由 card-update
      // state / TTL 收口)。
      onActivityStart: (key, sessionId, ghostId) => getGhostSessionActivityTracker().begin(key, sessionId, ghostId),
      now: () => Date.now(),
      ownerScope: ghostOwnerScope,
      log,
    });
  }
  return cardActionDispatcherSingleton;
}

/* ── 订阅槽①(旁听 + 拦截)装配点 ──────────────────────────────────── */

/** 钩子熔断通知通道(main → 全窗口 renderer;toast 提示用)。 */
export { GHOST_HOOK_FUSED_CHANNEL } from './runtimePluginHostCore.js';
export { setRuntimePluginDefaultsFrom } from './runtimePluginHostCore.js';
/** 用户消息被拦通知通道(main → 全窗口 renderer;气泡原地降级用)。 */
export const GHOST_MESSAGE_BLOCKED_CHANNEL = 'ghosts:user-message-blocked';
/** 用户消息被意识钩子改写通知通道(main → 全窗口 renderer;气泡静默换文本,v1 无留痕标记)。 */
export const GHOST_MESSAGE_REWRITTEN_CHANNEL = 'ghosts:user-message-rewritten';
/** AI 回复被 will-assistant-message 出口钩子改写通知(main → renderer;气泡静默换文本)。 */
export const GHOST_ASSISTANT_REWRITTEN_CHANNEL = 'ghosts:assistant-message-rewritten';
/** 出口钩子后台处理中/完成的轻指示(main → renderer;回复已显示、意识还在跑那段)。
 *  render(自绘卡)不另设通道:卡片经 GHOST_CARD_UPDATED_CHANNEL(callId = 该
 *  assistant 消息 clientId)推达,renderer 见 byCallId 出现该键即判定气泡被自绘替换。 */
export const GHOST_ASSISTANT_PENDING_CHANNEL = 'ghosts:assistant-message-pending';

const taskEventIndex = new GhostTaskEventIndex();
let changeChecksSingleton: GhostChangeChecksSlot | null = null;
function getGhostChangeChecks(): GhostChangeChecksSlot {
  return changeChecksSingleton ??= new GhostChangeChecksSlot({
    owner: () => {
      if (isAppSessionBoundaryPending()) return null;
      const stamp = getGhostOwnerPushStamp();
      return stamp ? JSON.stringify([stamp.dataOwnerId, stamp.ownerGeneration]) : null;
    },
    list: availableGhosts,
    conversationChanges: hasConversationChanges,
    readTool: (providerId, tool, args, signal) => getGhostPipeDispatcher().callGhostTool({
      ghostId: providerId, tool, args, signal, timeoutMs: 4_000,
    }),
    wake: async ghost => {
      const result = await getGhostRuntime().spawn(ghost);
      if (!result.ok) throw new Error(result.reason);
    },
    send: sendToGhostLogic,
  });
}


/**
 * 订阅网关单例(卡槽①):did- 旁听扇出与 will- 拦截裁决的装配点。
 * deps 全部懒取现查(与派发器同纪律):装卸/启停即时反映。
 */
const runtimePluginHost = createDesktopRuntimePluginHost({
  availableGhosts, listGhostNotificationCandidates, findGhostNotificationTarget, getGhostRuntime,
  isRunningInstall: (ghost) => runtimeSingleton?.isRunningInstall(ghost) === true
    && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(ghost.manifest)),
  sendToGhostLogic, broadcastGhostWindowPush, ghostOwnerScope, log, getGhostOwnerPushStamp,
  isGhostOwnerStampCurrent, findGhostForInstanceId,
  onRuntimeControlApplied: (id, sessionId) => recordAcceptedPluginUsage(id, 'control-point', 'automatic', sessionId),
  warmNodeWorker: (ghost) => getGhostNodeRuntimeBroker().warmOnDemand(ghost),
  remoteSources: () => ({
    locations: listGhostAgentLocations,
    remoteViews: readGhostAgentRemoteViews,
    remotePluginEngines: readGhostAgentRemotePluginEngines,
  }),
});
const { isGhostEligibleSession } = runtimePluginHost;
export const { getGhostSubscriptionGateway, hasEnabledUserMessageHookGhost, screenGhostUserMessage,
  getGhostRuntimePluginControl, ghostToolLifecycleControl, composeGhostRuntimeContext, ghostTaskSystemPrompt,
  searchGhostRuntimeMemories, screenGhostControlPoint, resolveGhostControlPointPlugin, isPluginModelRouteAvailableNow } = runtimePluginHost;

type PendingActivityRequest = {
  kind: GhostInteractionActivityKind;
  requestId: string;
};

/**
 * 会话事件 tap 工厂(register.ts wireSessionToIpc 对每个新会话叠加一个
 * onEvent 监听):把 AgentEvent 折叠成 did-turn-* 发进网关。
 * - 只投用户主会话(desktop、非 orca;资格 DB 现查,判定期事件小缓冲回放);
 * - 自动化轮次(turnOrigin 非 user)不投——hook-control 后台会话由此天然滤除;
 * - interaction 侧同样只投用户 Desktop 面(见 GhostTurnOriginTracker):非 desktop
 *   route 直接挡掉,route 缺省时按事件流上记下的轮次来源挡掉 goal / scheduler。
 *
 * 拆线必须调 `dispose()`:register.ts 的 disposer 一跑,事件源就没了,turn 在场时
 * 只有这里能给插件补上缺失的 did-turn-end(见 GhostTurnTranslator.dispose)。
 */
export function createGhostSessionTap(sessionId: string): {
  handleEvent(ev: MinimalAgentEvent & { turnOrigin?: { kind?: string } }): void;
  interactionObserver: {
    onStart(request: PendingActivityRequest, route?: { origin?: { kind?: string } }): void;
    onEnd(request: PendingActivityRequest, route?: { origin?: { kind?: string } }): void;
  };
  dispose(): void;
} {
  let translator: GhostTurnTranslator | null = null;
  let activity: GhostActivityTracker | null = null;
  let prPublishTranslator: GhostTurnTranslator | null = null;
  let prPublishTracker: TurnPrPublishTracker | null = null;
  /** 拆线不可逆:资格判定是异步的,回调必须知道自己已经没有归属会话了。 */
  let disposed = false;
  // 资格判定**惰性化 + 可重试**:接线发生在启动重连期,DbClient 可能还没
  // 就绪——判定挪到第一个事件到达时(用户已在交互,DB 必然可用);暂时性
  // 失败(retry)不定性,下个事件再试,封顶后放弃(防怪会话反复打 DB)。
  let state: 'unknown' | 'resolving' | 'eligible' | 'pr-fallback-only' | 'ineligible' = 'unknown';
  // 轮次来源:interaction 侧只靠 route 判断不住 goal / scheduler(它们没 route),
  // 得从事件流上记。语义与理由见 GhostTurnOriginTracker。资格无关,恒记。
  const origin = new GhostTurnOriginTracker();
  let attempts = 0;
  const MAX_ATTEMPTS = 5;
  const MAX_PENDING = 32;
  // 有界缓冲,溢出丢最旧(留下的是到达序后缀,不留孤儿 start),语义见 GhostTapPendingQueue。
  const pending = new GhostTapPendingQueue(MAX_PENDING, () => {
    log.warn('ghost session tap pending overflow while resolving eligibility', {
      sessionId,
      cap: MAX_PENDING,
    });
  });
  const prPending: MinimalAgentEvent[] = [];
  const pushPrPending = (ev: MinimalAgentEvent): void => {
    if (prPending.length >= MAX_PENDING) prPending.shift();
    prPending.push(ev);
  };
  const dispatchPrPublishEvent = (ev: MinimalAgentEvent): void => {
    if (!prPublishTranslator || !prPublishTracker) return;
    // On `done`, let TurnPrPublishTracker observe `done.data.result` BEFORE
    // GhostTurnTranslator invokes `turnEnd` -> `finishTurn()`.
    if (ev.type === 'done') {
      prPublishTracker.handleEvent(ev);
      prPublishTranslator.handleEvent(ev);
      return;
    }
    prPublishTranslator.handleEvent(ev);
    prPublishTracker.handleEvent(ev);
  };
  const initPrPublishFallback = (agentKind: string | undefined): void => {
    prPublishTracker = new TurnPrPublishTracker();
    prPublishTranslator = new GhostTurnTranslator({
      sessionId,
      agent: agentKind ?? 'unknown',
      now: () => Date.now(),
      sink: {
        turnStart: () => {
          prPublishTracker?.beginTurn();
        },
        turnEnd: (d) => {
          const unhandledPrs = prPublishTracker?.finishTurn(d.endReason === 'completed') ?? [];
          if (unhandledPrs.length > 0) {
            runGhostPrPublishFallback(sessionId, unhandledPrs);
          }
        },
      },
    });
  };

  const applyActivity = (phase: 'start' | 'end', request: PendingActivityRequest): void => {
    if (!activity) {
      pending.push({ type: 'activity', phase, request });
      return;
    }
    if (phase === 'start') activity.startInteraction(request.kind, request.requestId);
    else activity.endInteraction(request.kind, request.requestId);
  };

  const kickResolve = (): void => {
    if (state !== 'unknown') return;
    if (attempts >= MAX_ATTEMPTS) {
      state = 'ineligible';
      pending.clear();
      prPending.length = 0;
      return;
    }
    state = 'resolving';
    attempts += 1;
    void isGhostEligibleSession(sessionId).then((info) => {
      // 判定期间会话已拆线:不建 translator、不回放,否则会向已经没人配对的
      // topic 发出一条永远等不到 end 的 did-turn-start。
      if (disposed) return;
      if (info.outcome === 'retry') {
        state = 'unknown'; // 暂时态:留着 pending,下个事件再试
        return;
      }
      if (info.outcome === 'ineligible') {
        pending.clear();
        if (info.prPublishFallbackEligible) {
          initPrPublishFallback(info.agentKind);
          state = 'pr-fallback-only';
          const replayPr = prPending.splice(0);
          for (const ev of replayPr) dispatchPrPublishEvent(ev);
          return;
        }
        prPending.length = 0;
        state = 'ineligible';
        return;
      }
      const gw = getGhostSubscriptionGateway();
      activity = new GhostActivityTracker({
        sessionId,
        sink: { activity: (name, data) => gw.publish('activity', name, data) },
      });
      initPrPublishFallback(info.agentKind);
      translator = new GhostTurnTranslator({
        sessionId,
        agent: info.agentKind ?? 'unknown',
        now: () => Date.now(),
        sink: {
          turnStart: (d) => {
            gw.publish('turn', 'did-turn-start', d);
            activity?.beginTurn();
          },
          turnEnd: (d) => {
            activity?.finishTurn();
            gw.publish('turn', 'did-turn-end', d);
          },
        },
      });
      state = 'eligible';
      // 先取快照再回放:applyActivity 在 activity 已就绪后直投,不会再回队。
      const replay = pending.drain();
      const replayPr = prPending.splice(0);
      log.debug('ghost session tap eligible', {
        sessionId,
        replay: replay.length,
        ...(pending.dropped > 0 ? { droppedPending: pending.dropped } : {}),
      });
      for (const item of replay) {
        if (item.type === 'event') {
          activity.handleEvent(item.event);
          translator.handleEvent(item.event);
        } else {
          applyActivity(item.phase, item.request);
        }
      }
      for (const ev of replayPr) dispatchPrPublishEvent(ev);
    });
  };

  return {
    handleEvent(ev) {
      if (disposed) return;
      // Tool observers cover all tasks, independently of the legacy primary-task metadata filter.
      if (taskEventIndex.wantsToolEvent(ev.type)) {
        const owner = getGhostOwnerPushStamp();
        try { if (owner) taskEventIndex.publishTool(sessionId, ev, owner, getGhostSubscriptionGateway); }
        catch { log.warn('tool observation projection failed'); }
      }
      // 记来源要在过滤**之前**:自动化轮次的事件正是"当前轮次不是用户发起"的唯一线索。
      origin.noteEvent(ev);
      const isUserTurn = !ev.turnOrigin?.kind || ev.turnOrigin.kind === 'user';
      const isPrTurn = isPrPublishFallbackTurnOrigin(ev.turnOrigin?.kind);
      if (!isUserTurn && !isPrTurn) return;
      if (state === 'ineligible') return;
      if (state === 'eligible') {
        if (isUserTurn) {
          activity?.handleEvent(ev);
          translator?.handleEvent(ev);
        }
        if (isPrTurn) dispatchPrPublishEvent(ev);
        return;
      }
      if (state === 'pr-fallback-only') {
        if (isPrTurn) dispatchPrPublishEvent(ev);
        return;
      }
      const snapshot: MinimalAgentEvent = {
        type: ev.type,
        data: ev.data,
        source: ev.source,
        ...(ev.turnContinuationId !== undefined
          ? { turnContinuationId: ev.turnContinuationId }
          : {}),
      };
      if (isUserTurn) {
        pending.push({ type: 'event', event: snapshot });
      }
      if (isPrTurn) {
        pushPrPending(snapshot);
      }
      kickResolve();
    },
    interactionObserver: {
      onStart(request, route) {
        if (state === 'ineligible' || state === 'pr-fallback-only') return;
        if (!origin.acceptsInteraction(route)) return;
        applyActivity('start', request);
        if (state !== 'eligible') kickResolve();
      },
      onEnd(request, route) {
        if (state === 'ineligible' || state === 'pr-fallback-only') return;
        void route; // 见 acceptsInteraction 注释:end 只按 requestId 配对,不过滤来源
        applyActivity('end', request);
        if (state !== 'eligible') kickResolve();
      },
    },
    dispose() {
      if (disposed) return; // 两条 disposer 路径都可能跑到,补发只做一次
      disposed = true;
      // 补发都会走插件分发链路,它们的异常不能打断 register.ts 的 disposer 队列
      // (实例替换路径是裸调用,后面还排着 onEvent 退订),也不能让 activity 侧的
      // 失败吃掉 turn 侧的补发,所以两段各自兜住。
      const guard = (stage: string, fn: () => void): void => {
        try {
          fn();
        } catch (err) {
          log.warn('ghost session tap dispose failed', {
            sessionId,
            stage,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };
      // 先收口 activity 再收口 turn:会话关闭 / Session 实例替换时,router 里可能还有
      // interaction 等在 finally 前,而 observer 马上就会被摘掉——不补发 end 插件就会
      // 永久停在"等待审批 / 等待用户输入"。顺序也是契约:未收口的 thinking end 必须
      // 排在 did-turn-end 之前(回合边界只收口 thinking——审批可以跨回合终态,
      // 见 GhostActivityTracker)。
      guard('activity', () => activity?.finishAll());
      guard('turn', () => translator?.dispose());
      guard('prPublish', () => prPublishTranslator?.dispose());
      activity?.reset();
      translator = null;
      activity = null;
      prPublishTranslator = null;
      prPublishTracker = null;
      pending.clear();
      prPending.length = 0;
      state = 'ineligible';
    },
  };
}

/**
 * 用户消息拦截筛查(input coordinator 的 screenUserMessage 依赖真身)。
 * 快路径:没有任何启用意识声明钩子 → 零开销放行(不查 DB 不进网关),
 * 绝大多数用户走这条。任何异常收敛为放行(fail-open),绝不卡发送热路径。
 */
export const ghostNativeRecoveryObserver: NonNullable<AgentDeps['nativeRecoveryObserver']> = sessionId => {
  if (!taskEventIndex.wantsNativeRecovery()) return undefined;
  const owner = getGhostOwnerPushStamp();
  if (!owner) return undefined;
  return {
    publish(engine, nativeEvent, metadata) {
      if (!taskEventIndex.wantsNativeRecovery() || !isGhostOwnerStampCurrent(owner) || isAppSessionBoundaryPending()) return;
      try { taskEventIndex.publishNativeRecovery({ sessionId, engine, nativeEvent, metadata }, owner, getGhostSubscriptionGateway); }
      catch { log.warn('native recovery event delivery failed'); }
    },
  };
};
/** 插件发布的模型单独成文件：不进插件自己的 /kv，插件不能绕过校验改它，卸载时一起清。 */
const publishedModelsStore = () => createGhostKvStore({
  getRootDir: () => ownerScopedUserDataPath('ghost-published-models'),
  log,
});

/**
 * 插件发布的执行引擎可用状态(`PUT /harnesses`)：同 /models 单独成文件、按 owner 隔离；
 * 停用时保留(注册表不列停用插件)，卸载时一起清。读时按当前清单重新校验。
 */
const publishedHarnessesStore = () => createGhostKvStore({
  getRootDir: () => ownerScopedUserDataPath('ghost-published-harnesses'),
  log,
});

/** 插件当前可用的已发布模型。读落盘内容时重新校验，坏数据只让这个插件的模型不显示。 */
function publishedRouteModels(ghost: InstalledGhost) {
  return publishedRouteModelsForGhost(ghost, (instanceId) => publishedModelsStore().read(instanceId));
}

/** 新任务模型选择器里的插件模型：只读落盘的列表，不调用插件。 */
export function ghostPickerModels(): GhostPickerModel[] {
  const { uiLocale } = currentGhostAppContext().context;
  return listGhostPickerModels(availableGhosts(), (instanceId) => publishedModelsStore().read(instanceId), uiLocale);
}

/** 某插件看到的控制节点目录(只读；不含其它插件信息)。 */
export function ghostControlPointInfo(ghostId: string): GhostControlPointInfo[] {
  return getGhostControlPointInfo(availableGhosts(), ghostId);
}

/**
 * 新任务「让插件选」：第一条消息发出前问一次用户选定的插件。插件回的模型必须是用户此刻
 * 已连接、可新建任务的路由(与插件模型选择器同一校验)；推理强度不合法时去掉强度再查一次。
 * 插件没回应、不可用或给了用不了的模型，都返回 kept，由界面照常用用户原来的模型。
 */
export async function routeGhostNewTask(pluginId: string, data: GhostStartTaskPointData): Promise<GhostStartTaskRouteResult> {
  const owner = activeOwnerScopeKey();
  const ghost = findInstalledGhostByInstanceId(availableGhosts(), pluginId);
  const pluginName = ghost?.manifest.name ?? pluginId;
  // 用 block 作出错哨兵：本节点出错一律保留原模型，这里只为区分「没回应」与「没意见」。
  // 选中的模型已被插件撤下时不问：没有人能替一个不存在的模型作答，沿用原模型。
  const published = !!ghost && publishedRouteModels(ghost).some((model) => model.id === data.modelId);
  const result = published
    ? await screenGhostControlPoint('will-start-task', data, { pluginId, onFailure: 'block' })
    : { action: 'block' as const };
  const localViews = await getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true });
  const catalog = await readPluginModelRouteCatalog(result.action === 'route' ? result.route : {}, {
    local: async () => localViews, remote: readGhostAgentRemoteViews, localAgents: getPluginModelPickerAgents,
  }).catch(() => ({ views: [] as ProviderView[], agents: [] as readonly string[] }));
  const { views, agents } = catalog;
  const nameOf = (route: GhostModelRoute, catalog = views) => {
    const agent = route.agentKind === 'cc' ? 'claude-code' : route.agentKind;
    return catalog.find((view) => view.id === route.providerId)?.models[agent]?.find((m) => m.id === route.model)?.name ?? route.model;
  };
  const kept = (why: 'no-opinion' | 'failed' | 'unavailable-route'): GhostStartTaskRouteResult =>
    ({ outcome: 'kept', pluginName, why, modelName: nameOf(data.route, localViews) });
  if (owner !== activeOwnerScopeKey()) return kept('failed');
  if (result.action === 'block') return kept('failed');
  if (result.action !== 'route') return kept('no-opinion');
  const base = { ...result.route, fastMode: false as const };
  const modelName = nameOf(result.route);
  if (!await isPluginRouteHarnessInstalled(
    base.agentKind === 'cc' ? 'claude-code' : base.agentKind, base.agentDeviceId, readGhostAgentRemoteStatus,
  )) {
    log.warn('plugin chose a Harness that is not installed', { pluginId, agentKind: base.agentKind });
    return kept('unavailable-route');
  }
  if (owner !== activeOwnerScopeKey()) return kept('failed');
  const routed = (route: GhostModelRoute): GhostStartTaskRouteResult => {
    if (ghost?.approval.state === 'approved') {
      const id = installedGhostStoragePart(ghost);
      const approval = findGhostForUsageInstance(id)?.approval;
      if (approval?.state === 'approved' && approval.revision === ghost.approval.revision)
        recordAcceptedPluginUsage(id, 'control-point', 'user');
    }
    return { outcome: 'routed', pluginName: result.ghostName, route, modelName, reason: result.reason };
  };
  if (result.route.effort && isPluginModelPickerRouteAvailable({ ...base, effort: result.route.effort }, views, agents)) {
    return routed(result.route);
  }
  if (isPluginModelPickerRouteAvailable({ ...base, effort: '' }, views, agents)) {
    const { effort: _dropped, ...route } = result.route;
    return routed(route);
  }
  log.warn('plugin chose an unavailable model route', { pluginId, agentKind: base.agentKind, model: base.model });
  return kept('unavailable-route');
}

/** 自动化事件触发可选的插件：本机已启用、声明了事件的插件，附监听状态。 */
export function ghostEventSourceCandidates(): GhostEventSourceCandidate[] {
  return listGhostEventSourceCandidates(availableGhosts(), (plugin) => pluginEventSourceStatus(plugin).state);
}

/** 任务「前置检查」里可选的插件:已启用、声明了该节点且用户已批准。 */
export function ghostControlPointCandidates(point: GhostControlPointId): GhostControlPointCandidate[] {
  return listGhostControlPointCandidates(availableGhosts(), point);
}

/** 被拦通知广播(register.ts 的 onUserMessageBlocked 依赖真身)。
 *  text = 被拦原文:会话忙时消息只以队列灰字存在、没有乐观气泡,renderer
 *  找不到既有 clientId 就得靠它补渲一条被拦气泡——否则排队消息被拦就是
 *  "凭空蒸发"。 */
export function broadcastGhostMessageBlocked(payload: {
  sessionId: string;
  clientId: string;
  ghostId: string;
  ghostName: string;
  reason: string;
  text: string;
}): void {
  broadcastGhostWindowPush(GHOST_MESSAGE_BLOCKED_CHANNEL, payload);
}

/** 改写通知广播(register.ts 的 onUserMessageRewritten 依赖真身)。
 *  renderer 据此把气泡正文静默换成改写版(v1 无留痕标记,所见即送给 AI 的);
 *  text = 改写后正文,originalText = 用户原文(v1 renderer 不消费,留给
 *  后续留痕迭代,广播协议先带上避免届时改协议)。 */
export function broadcastGhostMessageRewritten(payload: {
  sessionId: string;
  clientId: string;
  ghostId: string;
  ghostName: string;
  text: string;
  originalText: string;
}): void {
  broadcastGhostWindowPush(GHOST_MESSAGE_REWRITTEN_CHANNEL, payload);
}

/** 是否有启用的意识声明了 will-assistant-message(出口钩子快路径同步守卫)。 */
export function hasEnabledGhostAssistantHook(): boolean {
  return availableGhosts().some(
    (g) => g.enabled && g.manifest.subscribe?.hooks?.includes('will-assistant-message'),
  );
}

/** 广播:AI 回复被出口钩子改写(renderer 气泡静默换文本)。 */
function broadcastGhostAssistantRewritten(
  payload: {
    sessionId: string;
    clientId: string;
    ghostId: string;
    ghostName: string;
    text: string;
  },
  ownerStamp?: DataOwnerPushStamp,
): void {
  broadcastGhostWindowPush(GHOST_ASSISTANT_REWRITTEN_CHANNEL, payload, ownerStamp);
}

/** 广播:出口钩子后台处理中/完成的轻指示。 */
function broadcastGhostAssistantPending(
  sessionId: string,
  clientId: string,
  pending: boolean,
  ownerStamp?: DataOwnerPushStamp,
): void {
  broadcastGhostWindowPush(
    GHOST_ASSISTANT_PENDING_CHANNEL,
    { sessionId, clientId, pending },
    ownerStamp,
  );
}

/**
 * render 裁决落地:净化(同 card 槽海报规则)+ height clamp + 持久化(按 assistant
 * 消息 clientId 当 callId 存,复用 ghost_cards 与 renderer 的 byCallId 寻址)+ 广播
 * 卡片推送。原文已在库里,不动;renderer 据 GHOST_ASSISTANT_RENDERED_CHANNEL 切卡。
 */
async function applyGhostAssistantRenderCard(
  sessionId: string,
  clientId: string,
  card: { ghostId: string; ghostName: string; html: string; height?: number },
  ownerStamp?: DataOwnerPushStamp,
): Promise<void> {
  if (ownerStamp !== undefined && !isGhostOwnerStampCurrent(ownerStamp)) return;
  const sanitized = sanitizeGhostCardHtml(card.html);
  if (!sanitized.ok) {
    log.warn('ghost assistant render card rejected by sanitizer', {
      sessionId,
      reason: sanitized.reason,
    });
    return;
  }
  const heightRaw =
    typeof card.height === 'number' && Number.isFinite(card.height)
      ? Math.round(card.height)
      : GHOST_CARD_HEIGHT_DEFAULT;
  const height = Math.min(GHOST_CARD_HEIGHT_MAX, Math.max(GHOST_CARD_HEIGHT_MIN, heightRaw));
  const now = Date.now();
  // 落库失败不阻断广播(活卡先见;历史回放缺卡 renderer missing 降级)。
  await upsertGhostCard({
    callId: clientId,
    ghostId: card.ghostId,
    sessionId,
    html: sanitized.html,
    height,
    v: 1,
    updatedAt: now,
  }).catch((err) => {
    log.warn('ghost assistant render card persist failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
  if (ownerStamp !== undefined && !isGhostOwnerStampCurrent(ownerStamp)) return;
  // 出口钩子卡在 assistant 消息落库之后才写,消息那次登记看不到它,这里补登卡片声明的 PR。
  trackCardPrRefs({ sessionId, html: sanitized.html });
  broadcastGhostWindowPush(
    GHOST_CARD_UPDATED_CHANNEL,
    {
      callId: clientId,
      sessionId,
      ghostId: card.ghostId,
      toolUseId: null,
      html: sanitized.html,
      // 出口钩子自绘卡不含 running 动画版语义(turn 已结束),静态版即最终。
      animatedHtml: null,
      height,
      // turn 级自绘卡标记:renderer 只入卡库(byCallId,AssistantMessage 按消息
      // clientId 直取),**不进 liveCards 锚定池**——否则 toolUseId:null 的条目会
      // 被同意识进行中 ghost_call 的启发式锚定抢走(review P1,2026-07-13)。
      turnCard: true,
    },
    ownerStamp,
  );
}

/**
 * will-assistant-message 出口钩子入口(register.ts done 边界 fire-and-forget 调)。
 * 快路径 + eligibility + 网关裁决 + 落地(rewrite/render)全在独立续跑里,绝不
 * 阻塞 turn 结束记账;真实 deps 装配在此,核心编排在 assistantReplyHook.ts。
 * clientId = 本轮 assistant 消息持久化 id(consumeLastAssistantPersistId 取得)。
 */
export function runGhostAssistantReplyHook(
  sessionId: string,
  clientId: string,
  text: string,
): void {
  const ownerStamp = getGhostOwnerPushStamp();
  const isCurrent = () => isGhostOwnerStampCurrent(ownerStamp);
  void runAssistantReplyHook(
    {
      isCurrent,
      ownerScope: activeOwnerScopeKey,
      hasHook: hasEnabledGhostAssistantHook,
      isEligible: async (sid) =>
        isCurrent() && (await isGhostEligibleSession(sid)).outcome === 'eligible',
      screen: async (sid, t) => {
        if (!isCurrent()) return { action: 'allow' as const };
        const result = await getGhostSubscriptionGateway().screenAssistantMessage(
          { sessionId: sid, text: t },
          ownerStamp,
        );
        return isCurrent() ? result : { action: 'allow' as const };
      },
      persistRewrite: async (sid, cid, t) => {
        if (!isCurrent()) return;
        await updateMessageContent(sid, cid, t);
      },
      applyRenderCard: (sid, cid, cardArg) =>
        applyGhostAssistantRenderCard(sid, cid, cardArg, ownerStamp),
      broadcastRewritten: (payload) => broadcastGhostAssistantRewritten(payload, ownerStamp),
      setPending: (sid, cid, pending) =>
        broadcastGhostAssistantPending(sid, cid, pending, ownerStamp),
      log,
    },
    sessionId,
    clientId,
    text,
  );
}

let prPublishFallbackGoalActiveProvider: ((sessionId: string) => Promise<boolean> | boolean) | null = null;

/** 注入活跃 /goal 只读查询，供 PR 发布兜底构造 session_context 时复用（避免反向 import goal-host）。 */
export function setPrPublishFallbackGoalActiveProvider(
  provider: ((sessionId: string) => Promise<boolean> | boolean) | null,
): void {
  prPublishFallbackGoalActiveProvider = provider;
}

/**
 * Turn-end fallback for user turns that created a GitHub PR via `gh pr create`
 * without calling `cindy-github` `pr_card`. Runs asynchronously and fail-open,
 * reusing `cindy-github`'s own `pr_card(published: true)` settings/ownership/scheduler path.
 */
function runGhostPrPublishFallback(sessionId: string, prs: readonly PrRef[]): void {
  const ownerStamp = getGhostOwnerPushStamp();
  const ownerScope = captureDataOwnerBroadcastScope();
  const isCurrent = () =>
    isGhostOwnerStampCurrent(ownerStamp) && !isAppSessionBoundaryPending();
  void runPublishedPrCardFallback(
    {
      isCurrent,
      getSessionSnapshot: async (sid) => {
        const [snapshot, goalActive] = await Promise.all([
          getSessionFsSnapshot(sid),
          prPublishFallbackGoalActiveProvider
            ? Promise.resolve(prPublishFallbackGoalActiveProvider(sid)).catch(() => false)
            : Promise.resolve(false),
        ]);
        if (!snapshot) return null;
        return toGhostSessionContextSnapshot(snapshot, {
          workdirIsReadOnly:
            workdirWriteVerdict(snapshot.permissionMode, snapshot.planModeEnabled) === 'deny',
          goalActive,
        });
      },
      resolveGithubTarget: async (workingDir) => {
        const installed = await listInstalledGhostsAsync();
        if (!isCurrent()) return null;
        const visibility = classifyGhostVisibility(CINDY_GITHUB_GHOST_ID, workingDir, {
          listGhosts: () => installed,
          isAvailableForActiveSession: isGhostAvailableForActiveSession,
          isDisabledForWorkdir: isGhostDisabledForWorkdir,
        });
        if (!visibility.ok) return null;
        const ghost = visibility.ghost;
        if (!(ghost.manifest.tools ?? []).some((tool) => tool.name === CINDY_GITHUB_PR_CARD_TOOL)) {
          return null;
        }
        const instanceId = installedGhostStoragePart(ghost);
        // Never open an interactive setup prompt from a turn-end fallback.
        if (getGhostSetupAssessment(instanceId).state !== 'ready') return null;
        return {
          instanceId,
          logicalGhostId: pluginStoragePart(installedGhostLogicalIdentity(ghost)),
          wantsSessionContext: ghost.manifest.sessionContext === true,
        };
      },
      buildSessionContext: (sid, snapshot) =>
        deriveGhostSessionContext(sid, snapshot.workingDir, snapshot) as unknown as Record<string, unknown>,
      registerCardCall: (callId, target, sid) => {
        getGhostCardService().registerCall(callId, {
          ghostId: target.instanceId,
          logicalGhostId: target.logicalGhostId,
          tool: CINDY_GITHUB_PR_CARD_TOOL,
          toolUseId: null,
          sessionId: sid,
          remoteHostId: null,
        });
      },
      finalizeCardCall: (callId) => getGhostCardService().finalizeCall(callId),
      anchorFallbackCard: async ({ sessionId: sid, callId, repo, prNumber, result }) => {
        if (!isCurrent()) return;
        await getGhostCardService().flushWrites();
        if (!isCurrent()) return;
        const row = await getSessionRowSnapshot(sid);
        if (!row || !isCurrent()) return;
        const toolUseId = `pr-fallback-${callId}`;
        const now = Date.now();
        await createMessage(
          sid,
          {
            clientId: `pr-fallback-use-${callId}`,
            role: 'tool_use',
            toolUseId,
            content: {
              toolUseId,
              toolName: 'mcp:cindy:ghost_call',
              input: {
                ghost_id: CINDY_GITHUB_GHOST_ID,
                namespace: null,
                tool: CINDY_GITHUB_PR_CARD_TOOL,
                args: { repo, pr: String(prNumber), published: true },
              },
            },
            createdAt: now,
          },
          { shouldBroadcast: isCurrent, broadcastOwnerScope: ownerScope },
        );
        if (!isCurrent()) return;
        await createMessage(
          sid,
          {
            clientId: `pr-fallback-result-${callId}`,
            role: 'tool_result',
            toolUseId,
            content: JSON.stringify({ ok: true, result, xdt_card_id: callId }),
            createdAt: now + 1,
          },
          { shouldBroadcast: isCurrent, broadcastOwnerScope: ownerScope },
        );
      },
      callPrCard: ({ instanceId, callId, sessionId: sid, args }) =>
        getGhostPipeDispatcher().callGhostTool({
          ghostId: instanceId,
          tool: CINDY_GITHUB_PR_CARD_TOOL,
          args,
          callId,
          sessionId: sid,
          recordUsage: false,
        }),
      log,
    },
    sessionId,
    prs,
  );
}

/**
 * 会话生命周期事件入口(created/archived 由 localDb sessions handler 处
 * fire-and-forget 调;switched 由下方 noteGhostSessionFocused 去重后调):
 * → did-session-*。任何异常吞掉,绝不影响会话主流程。
 */
export function notifyGhostSessionEvent(
  kind: 'created' | 'archived' | 'switched',
  data: { sessionId: string; workdir?: string },
  shouldPublish: () => boolean | Promise<boolean> = () => true,
  onRetry: (resetPrimary?: boolean) => void = () => {},
): void {
  void (async () => {
    try {
      const owner = ghostOwnerScope.capture();
      let publishSessionEvent: Awaited<ReturnType<GhostSubscriptionGateway['preparePublish']>>;
      try {
        publishSessionEvent = await getGhostSubscriptionGateway().preparePublish('session');
      } catch {
        // Discovery did not establish a delivery target. Release both markers:
        // the same focus may retry, and returning to the previous focus is new.
        onRetry(true);
        return;
      }
      if (!publishSessionEvent) {
        // Even without listeners, advance the focus tracker's deduplication state.
        // Otherwise disabling at A, visiting B, then enabling and returning to A
        // suppresses a real switch. The claim retains generation/Lead rechecks;
        // no eligibility lookup, plugin wake, or notification is needed here.
        if (ghostOwnerScope.isCurrent(owner) && ghostOwnerScope.isStable(owner)) {
          await shouldPublish();
        }
        return;
      }
      // created / archived 与 turn 事件同口径；switched 额外允许归一后的 Orca Lead。
      // retry 视为不投，生命周期事件不值得引入重试机制。
      const info = await isGhostEligibleSession(
        data.sessionId,
        kind === 'switched' ? 'session-switch' : 'default',
      );
      if (info.outcome !== 'eligible') {
        if (info.outcome === 'retry') onRetry();
        return;
      }
      // switched 的调用方(renderer 路由上报)只有 sessionId,workdir 从资格
      // 查询顺手补上,与 created/archived 的载荷形状对齐。
      const payload =
        data.workdir === undefined && info.workdir !== undefined
          ? { ...data, workdir: info.workdir }
          : data;
      // switched 在异步归一、资格查询完成后再确认一次焦点代次；确认与去重在同一步完成。
      if (!(await shouldPublish())) return;
      if (!ghostOwnerScope.isCurrent(owner) || !ghostOwnerScope.isStable(owner)) return;
      publishSessionEvent(
        kind === 'created'
          ? 'did-session-created'
          : kind === 'archived'
            ? 'did-session-archived'
            : 'did-session-switched',
        payload,
      );
    } catch {
      /* 订阅事件是旁路,静默 */
    }
  })();
}

/**
 * 会话切换上报入口(renderer MainLayout 路由 effect 经 'ghosts:session-focused'
 * 调,平台无关):Worker 归一到 Lead 后发 did-session-switched。连续指向同一主任务 / 非会话页
 * (null)不发；切走再切回算新切换。原始焦点仍单独保留给旧 preview 缺省落点。
 */
const ghostPrimarySessionFocusTracker = createGhostPrimarySessionFocusTracker(
  (sessionId) =>
    resolveGhostPrimarySessionId(
      sessionId,
      getSessionRowSnapshot,
      async (workerSessionId) =>
        (await getTeamByWorkerSession(workerSessionId))?.leadSessionId ?? null,
    ),
  (sessionId, claim, releaseRaw) =>
    notifyGhostSessionEvent('switched', { sessionId }, claim, releaseRaw),
);
// 原始焦点只供 preview 使用；不能用它的 raw-id 去重阻断 primary tracker 的重试。
const ghostSessionFocusTracker = createGhostSessionFocusTracker(() => {});
export function noteGhostSessionFocused(sessionId: string | null): void {
  // 两个 tracker 都必须收到每次上报：raw tracker 负责 preview，primary tracker
  // 负责 Worker → Lead 归一、异步乱序和失败后的重试。
  ghostPrimarySessionFocusTracker.note(sessionId);
  ghostSessionFocusTracker.note(sessionId);
  void refreshMivoLibraryExtraDirGrant().catch((error) => {
    log.warn('library extraDirs focus sync failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

const ghostSessionFocusByWebContents = new Map<number, string | null>();
const ghostSessionFocusTrackedWebContents = new Set<number>();

export function noteHostDelegatedGhostWindowFocus(sender: WebContents, input: unknown): void {
  ghostSessionFocusTracker.note(recordGhostWindowSessionFocus(sender, input));
}

function recordGhostWindowSessionFocus(sender: WebContents, input: unknown): string | null {
  const sessionId = typeof input === 'string' && input.trim().length > 0 && input.trim().length <= 128
    ? input.trim()
    : null;
  // Renderer route reports are not an authorization source. They may only
  // pause a stale active mutation grant when the window family moves away;
  // retained Viewer grants require Main/Host confirmation or focus to become
  // active again.
  const previous = ghostSessionFocusByWebContents.get(sender.id);
  if (previous !== sessionId) {
    ghostSessionFocusByWebContents.set(sender.id, sessionId);
    if (!ghostSessionFocusTrackedWebContents.has(sender.id)) {
      ghostSessionFocusTrackedWebContents.add(sender.id);
      sender.once('destroyed', () => {
        ghostSessionFocusByWebContents.delete(sender.id);
        ghostSessionFocusTrackedWebContents.delete(sender.id);
      });
    }
  }
  return sessionId;
}

function mainShellWindows(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter(
    (window) => !window.isDestroyed() && isMainShellWindowUrl(window.webContents.getURL()),
  );
}

let cindySlotSingleton: GhostCindySlot | null = null;
// Capture only roots actually used without an owner; login before quit must not
// redirect cleanup into the newly active account's persistent cache.
const anonymousDownloadRoots = new Map<string, { root: string; scope: string }>();
const pluginDownloads = new PluginDownloadSlot({
  guardedFetch: (...args) => guardedOutboundFetch(...args),
  getGhost: findGhostForInstanceId, root: id => {
    const root = ownerScopedUserDataPath('plugin-downloads', id);
    if (!getActiveAppSession().dataOwnerId) anonymousDownloadRoots.set(id, { root, scope: activeOwnerScopeKey() });
    return root;
  },
  scope: activeOwnerScopeKey, send: sendToGhostLogic, download: createDownloader(),
});
let networkSlotSingleton: GhostNetworkSlot | null = null;
let notifySlotSingleton: GhostNotifySlot | null = null;
let connectionAudienceResolverSingleton: ConnectionAudienceResolver | null = null;
let connectionTokenProviderSingleton: ConnectionTokenProvider | null = null;
let pluginMarketLedgerSingleton: PluginMarketLedger | null = null;
let ghostFirstPartyFactsLoaderSingleton: GhostFirstPartyFactsLoader | null = null;

function getPluginMarketLedger(): PluginMarketLedger {
  if (!pluginMarketLedgerSingleton) {
    pluginMarketLedgerSingleton = new PluginMarketLedger(() =>
      ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
    );
  }
  return pluginMarketLedgerSingleton;
}

/** Private binding identity for a page task. Reuse the verified installation source and ledger. */
export function getPluginSessionInstallationKey(ghost: InstalledGhost): string | undefined {
  return resolvePluginSessionInstallationKey(
    ghost,
    (target) => getPluginMarketLedger().lookupInstallationForAuthorization(target),
    (dir) => {
      const snapshot = readInstalledGhostManifestSnapshot(dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      return snapshot.ok ? snapshot.snapshot.rawManifestSha256 : null;
    },
  );
}

/** Host-only cleanup scope for page activity on update/disable/uninstall; never use for access checks. */
export function getPluginSessionCleanupKey(ghost: InstalledGhost): string | undefined {
  return resolvePluginSessionCleanupKey(
    ghost,
    (target) => getPluginMarketLedger().lookupInstallationForAuthorization(target),
    (dir) => {
      const snapshot = readInstalledGhostManifestSnapshot(dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
      return snapshot.ok ? snapshot.snapshot.rawManifestSha256 : null;
    },
  );
}

function pluginMarketAuthorizationTargetFor(ghostId: string): { ghostId: string; namespace?: string | null } {
  const ghost = findGhostForInstanceId(ghostId);
  if (ghost) return { ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) };
  const identity = parsePluginInstanceId(ghostId);
  return identity ?? { ghostId };
}

/** 市场详情只用来补显示名；慢或失败时不拖住失败记录。 */
const SCHEDULE_HOOK_MARKET_NAME_TIMEOUT_MS = 5_000;

function nameWithin(lookup: Promise<string | undefined>, ms: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    void lookup.catch(() => undefined).then((name) => {
      clearTimeout(timer);
      resolve(name);
    });
  });
}

/**
 * 返回当前已登录账号的插件技能投影目标（投影目录 + 注册表已确认逻辑身份查找）；
 * 账号切换中或插件管理器尚未就绪时返回 undefined。
 */
export function getActiveOwnerPluginSkillProjection(): PluginSkillProjectionRemapTarget | undefined {
  if (isAppSessionBoundaryPending()) return undefined;
  try {
    const ownerScope = activeOwnerScopeKey();
    const manager = getGhostManager();
    return {
      skillsRoot: path.join(ghostSkillPluginRoot(manager.approvalStateRoot()), 'skills'),
      resolveStoragePart: (identity) => {
        if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) return null;
        try {
          return manager.resolveConfirmedSkillProjectionStoragePart(identity);
        } catch {
          return null;
        }
      },
    };
  } catch {
    return undefined;
  }
}

/**
 * 定时任务检查脚本失败时识别「所属插件未安装或未启用」。marketName 由调用方注入，
 * 避免本模块依赖市场服务；它失败或超时都只是少一个显示名。
 */
export async function diagnoseScheduleHookPluginForActiveOwner(
  command: string,
  marketName?: (pluginId: string) => Promise<string | undefined>,
): Promise<PreRunHookMissingPlugin | undefined> {
  if (isAppSessionBoundaryPending()) return undefined;
  const manager = getGhostManager();
  return diagnoseScheduleHookPlugin(command, {
    skillsRoot: path.join(ghostSkillPluginRoot(manager.approvalStateRoot()), 'skills'),
    findInstalled: (ghostId, namespace) => {
      const resolved = resolveInstalledGhost(manager.list(), ghostId, namespace);
      return resolved.status === 'unique'
        ? { name: resolved.ghost.manifest.name, enabled: resolved.ghost.enabled }
        : null;
    },
    lookupMarket: async (ghostId, namespace) => {
      const pluginId = getPluginMarketLedger().installationForPlugin({ ghostId, namespace })?.pluginId;
      if (!pluginId) return null;
      const name = marketName ? await nameWithin(marketName(pluginId), SCHEDULE_HOOK_MARKET_NAME_TIMEOUT_MS) : undefined;
      return { pluginId, ...(name ? { name } : {}) };
    },
  });
}

/** Reuse the verified install ledger; an official label never establishes distribution identity. */
function readPluginUsageIdentity(ghost: InstalledGhost) {
  try {
    const result = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    return pluginUsageIdentity(ghost, getPluginMarketLedger().installationForPlugin({ ghostId: ghost.manifest.id, ...deliveryNamespaceFields(ghost) }),
      result.ok ? installedMarketManifestIdentity(result.snapshot) : null,
      pluginUsageServerRoot());
  } catch { return null; }
}

function captureManagedPluginOperation(ghost: InstalledGhost) {
  const report = capturePluginUsageOperationReporter();
  const identity = report && readPluginUsageIdentity(ghost);
  if (!report || !identity) return undefined;
  return (fact: PluginUsageOperationFact) => report(identity, fact);
}

export function bindPluginUsageForegroundInput(win: BrowserWindow): void {
  initializePluginUsageForegroundAdmission();
  installPluginUsageForegroundInput(win, observePluginUsageForegroundInput, shouldSamplePluginUsageForegroundInput);
}

function observePluginUsageForegroundInput(): void {
  sampleEnabledPluginsOnForegroundInput(async current => {
    const ghosts = await listAvailableGhostsAsync();
    if (!current()) return { identities: [], complete: false };
    const ledger = getPluginMarketLedger().createListingLookup();
    return collectEnabledPluginUsageSample(ghosts, ledger.lookup, pluginUsageServerRoot());
  });
}

function pluginUsageServerRoot(): string {
  try { return getClientEndpoint('pluginApiBaseUrl').replace(/\/+$/, ''); }
  catch { return ''; }
}

async function bindPluginUsage(ghost: InstalledGhost, previousRevision?: string, force = false): Promise<void> {
  const scope = activeOwnerScopeKey();
  const service = currentPluginUsageService();
  if (!service) return;
  const instanceKey = installedGhostStoragePart(ghost);
  const existing = ghost.approval.state === 'approved' && typeof service.captureBound === 'function'
    ? service.captureBound(instanceKey, ghost.approval.revision)
    : null;
  if (!force && previousRevision === undefined && existing) return;
  try {
    await withGhostInstallLock(ghost.manifest.id, async () => {
      if (activeOwnerScopeKey() !== scope || isAppSessionBoundaryPending()) return;
      // A fallback bind can wait behind update/uninstall. Read the final committed identity.
      const manager = getGhostManager();
      const installed = manager.findInstalledInstance(instanceKey)
        ?? findInstalledGhostByInstanceId(manager.list(), instanceKey);
      const identity = installed && readPluginUsageIdentity(installed);
      if (identity) await service.bind(identity, previousRevision);
    });
  }
  catch { log.warn('plugin usage binding unavailable'); }
}

/** Initialize generations before normal tool traffic; no old call is buffered for later replay. */
export async function refreshPluginUsageBindings(force = false): Promise<void> {
  const scope = activeOwnerScopeKey();
  for (const ghost of getGhostManager().list()) {
    if (activeOwnerScopeKey() !== scope || isAppSessionBoundaryPending()) return;
    await bindPluginUsage(ghost, undefined, force);
  }
}

/** Read Manifest and byte identity together from one installed ghost.json snapshot. */
function readInstalledGhostManifestIdentity(
  ghostId: string,
): InstalledMarketManifestIdentity | null {
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost) return null;
  const result = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
  return result.ok ? installedMarketManifestIdentity(result.snapshot) : null;
}

/** Resolve Connection metadata from trusted organization installs or explicit Forge receipts. */
function getConnectionAudienceResolver(): ConnectionAudienceResolver {
  if (!connectionAudienceResolverSingleton) {
    connectionAudienceResolverSingleton = loadConnectionAudienceResolver({
      readInstalledManifestIdentity: readInstalledGhostManifestIdentity,
      readMarketInstallation: (ghostId) =>
        getPluginMarketLedger().lookupInstallationForOidc(pluginMarketAuthorizationTargetFor(ghostId)),
      readApprovedPackageSha256: (ghostId) =>
        getGhostManager().approvedInstallEvidence(ghostId)?.packageSha256 ?? null,
      readInstallOrigin: (ghostId) => getGhostManager().readEffectiveInstallOrigin(ghostId),
      readInstallNamespace: (ghostId) => getGhostManager().readDeliveryNamespace(ghostId),
      readNamespaceState: (ghostId) => getGhostManager().readNamespaceState(ghostId),
      isPendingLegacyNamespace: (ghostId) => getGhostManager().isPendingLegacyNamespace(ghostId),
      isPendingLegacyForge: (ghostId) => getGhostManager().isPendingLegacyForge(ghostId),
      lookupOrganizationPrefix: (orgId) =>
        createOrganizationPrefixStore(
          ownerScopedUserDataPath('plugin-market', 'organization.v1.json'),
        ).lookup(orgId),
      log,
    });
  }
  return connectionAudienceResolverSingleton;
}

function resolveConnectionAudienceForGhost(ghostId: string): ConnectionAudienceResolution | null {
  const state = getAuthState();
  const user = state.isAuthenticated ? state.user : null;
  if (!user) return null;
  return getConnectionAudienceResolver().resolve(ghostId, {
    membershipId: user.id,
    membershipKind: user.membershipKind,
    orgId: user.orgId,
    orgSlug: user.orgSlug,
  });
}

function getGhostFirstPartyFactsLoader(): GhostFirstPartyFactsLoader {
  if (!ghostFirstPartyFactsLoaderSingleton) {
    ghostFirstPartyFactsLoaderSingleton = loadGhostFirstPartyFactsLoader({
      readInstalledBuiltin: (ghostId) => findGhostForInstanceId(ghostId)?.builtin === true,
      readMarketInstallation: (ghostId) =>
        getPluginMarketLedger().installationForAuthorization(pluginMarketAuthorizationTargetFor(ghostId)),
      readApprovedPackageSha256: (ghostId) =>
        getGhostManager().approvedInstallEvidence(ghostId)?.packageSha256 ?? null,
      lookupOrganizationPrefix: (orgId) =>
        createOrganizationPrefixStore(
          ownerScopedUserDataPath('plugin-market', 'organization.v1.json'),
        ).lookup(orgId),
      readInstallOrigin: (ghostId) => getGhostManager().readEffectiveInstallOrigin(ghostId),
      readInstallNamespace: (ghostId) => getGhostManager().readDeliveryNamespace(ghostId),
      readNamespaceState: (ghostId) => getGhostManager().readNamespaceState(ghostId),
      isPendingLegacyForge: (ghostId) => getGhostManager().isPendingLegacyForge(ghostId),
      isPendingLegacyNamespace: (ghostId) => getGhostManager().isPendingLegacyNamespace(ghostId),
      readLegacyFirstPartyEligible: (ghostId) => getGhostManager().readLegacyFirstPartyEligible(ghostId),
      readTrustedSource: (ghostId) => {
        // loadGhostFirstPartyFactsLoader 传入 installRelId（如 `_ns/xd/foo`）；先按规范实例键
        // 直查单实例并核对物理目录一致，避免命名空间插件退化为全量 scanInstalled()，同时保留
        // 非规范 instanceKey（如模拟器迁移）回退到原 findGhostForInstanceId(ghostId) 的精确语义。
        const lookupId = isValidPluginInstallRelId(ghostId)
          ? pluginInstallStoragePart(ghostId)
          : ghostId;
        const exact = lookupId !== ghostId ? getGhostManager().findInstalledInstance(lookupId) : undefined;
        const ghost = exact && installedGhostPhysicalRelId(exact) === ghostId
          ? (isGhostAvailableForActiveSession(installedGhostStoragePart(exact)) ? exact : null)
          : findGhostForInstanceId(ghostId);
        if (!ghost?.builtin || ghost.trust?.level !== 'cindy-official') return null;
        const evidence = getGhostManager().approvedInstallEvidence(ghostId);
        if (!evidence?.packageSha256) return null;
        return {
          kind: 'builtin-official',
          ghostId: ghost.manifest.id,
          namespace: ghost.namespace ?? null,
          packageSha256: evidence.packageSha256,
        };
      },
    });
  }
  return ghostFirstPartyFactsLoaderSingleton;
}

/**
 * 每次调用都重新求值，不做任何缓存或作废——身份变更靠重新求值生效，
 * 不要在这里造平行的失效状态机（AGENTS.md 硬规则）。
 *
 * **为什么不需要额外检查 `isAppSessionBoundaryPending()`**：切身份的窗口期里
 * `getAuthState()` 与 owner 分域路径可能短暂不同步，但前缀缓存是「owner 分域的文件
 * ×  文件内按 orgId 分键」的双键结构，任一侧不同步的结果都是查不到那个键
 * （`absent`）而不是查到别人的前缀——方向是 fail-closed。同账号内切组织时文件同一份、
 * 键各自独立，落后一拍只会拿到旧组织的前缀，随后被判据要求「台账 organizationId 与
 * 当前组织一致」挡掉。所以这里刻意不加闸，别补。
 */
export function loadGhostFirstPartyFactsForGhost(
  ghostId: string,
  purpose: GhostFirstPartyFactsPurpose,
  overrides?: GhostFirstPartyFactsOverrides,
): GhostFirstPartyFactsLoad {
  const state = getAuthState();
  const user = state.isAuthenticated ? state.user : null;
  return getGhostFirstPartyFactsLoader().load(
    ghostId,
    purpose,
    {
      membershipKind: user?.membershipKind ?? 'personal',
      orgId: user?.orgId ?? null,
      orgSlug: user?.orgSlug ?? null,
    },
    overrides,
  );
}


export function readEnterpriseModelRelayOrganization(ghostId: string): string | null {
  const loaded = loadGhostFirstPartyFactsForGhost(ghostId, 'runtime');
  return loaded.kind === 'ready' ? enterpriseModelRelayOrganization(loaded.facts) : null;
}

function isGhostTokenBrokerAuthorized(
  ghostId: string,
  purpose: GhostFirstPartyFactsPurpose,
  overrides?: GhostFirstPartyFactsOverrides,
): boolean {
  return authorizeGhostTokenBroker(
    ghostId,
    loadGhostFirstPartyFactsForGhost(ghostId, purpose, overrides),
  );
}

/** Main-memory-only Connection token issuer/cache. */
export function getConnectionTokenProvider(): ConnectionTokenProvider {
  if (!connectionTokenProviderSingleton) {
    connectionTokenProviderSingleton = new ConnectionTokenProvider({
      issue: (audience) =>
        serverApiFetch<IssuedConnectionToken>('/api/auth/connections/token', {
          method: 'POST',
          body: { audience },
          baseUrl: () => getClientEndpoint('authApiBaseUrl'),
          timeoutMs: 15_000,
          redactErrorDetails: true,
        }),
    });
  }
  return connectionTokenProviderSingleton;
}

/** 意识系统提示通道(main → 全窗口 renderer;宿主 Toast 渲染,带意识身份头)。 */
export const GHOST_NOTIFY_CHANNEL = 'ghosts:notify';

/** 主机代言提示的每意识限速账本(见 broadcastGhostHostNotice)。 */
const hostNoticeLastAt = new Map<string, number>();

/**
 * 主机代言提示(host-origin notice):凭证入库 / 授权成功等**主机权威事件**
 * 的 tips。与意识自发的 notify 槽同通道同渲染(带意识身份头),但不经意识
 * 代码、不占意识 notify 槽限速、不要求声明 notify 槽——事件判定者是主机,
 * 提示资格随事件来。载荷带 textKey/textArgs 而非 text:文案要跟用户语言走,
 * 由 renderer 按 GHOST_HOST_NOTICE_KEYS 白名单翻译(shared/ghost.ts 注释详述)。
 * 自带同款每意识频控(GHOST_NOTIFY_MIN_INTERVAL_MS,超发静默丢):事件虽由
 * 主机判定,但触发权在意识设置页手里(循环 PUT /secrets 就是循环入库成功),
 * 不设闸等于给了绕过 notify 限速的旁路;连续保存多个 key 时后续提示被并掉,
 * 设置页自己的就地反馈仍在,不损知情。
 */
export function broadcastGhostHostNotice(
  ghostId: string,
  notice: {
    textKey: GhostHostNoticeKey;
    textArgs?: Record<string, string>;
    tone?: 'info' | 'success' | 'warning' | 'error';
  },
): void {
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost) return; // 卸载竞态:意识已不在,提示无从署名,静默丢
  const now = Date.now();
  const last = hostNoticeLastAt.get(ghostId);
  if (last !== undefined && now - last < GHOST_NOTIFY_MIN_INTERVAL_MS) return;
  hostNoticeLastAt.set(ghostId, now);
  // textArgs 净化收口:manifest label(装入只验长度)与 OAuth 身份标签
  // (来自意识自声明域名的响应,内容完全作者可控)都可能带控制字符——
  // 与 notify 槽同款剥除,换行坍缩成空格(插值片段没有正当的换行用途),
  // 再兜一道 200 字上限。
  const textArgs = notice.textArgs
    ? Object.fromEntries(
        Object.entries(notice.textArgs).map(([k, v]) => [
          k,
          sanitizeGhostNoticeText(v).replace(/\n+/g, ' ').slice(0, 200),
        ]),
      )
    : undefined;
  const payload = {
    ghostId,
    name: ghost.manifest.name,
    ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
    tone: notice.tone ?? 'success',
    textKey: notice.textKey,
    ...(textArgs ? { textArgs } : {}),
  };
  broadcastGhostWindowPush(GHOST_NOTIFY_CHANNEL, payload);
  log.info('ghost host notice shown', { ghostId, textKey: notice.textKey });
}

/**
 * 系统提示槽单例(notify):资格审/净化/限速在 GhostNotifySlot,这里只装配
 * 取意识与广播(全窗口推送,与 hook-fused 同模式)。
 */
export function getGhostNotifySlot(): GhostNotifySlot {
  if (!notifySlotSingleton) {
    notifySlotSingleton = new GhostNotifySlot({
      getGhost: findGhostForInstanceId,
      broadcast: (payload) => {
        broadcastGhostWindowPush(GHOST_NOTIFY_CHANNEL, payload);
      },
      deliverMobile: (pageId, payload) => mobilePluginPages?.notify(pageId, payload.ghostId, payload.text) ?? false,
      log,
    });
  }
  return notifySlotSingleton;
}

let badgeSlotSingleton: GhostBadgeSlot | null = null;

/** 意识未读角标通道(main → 全窗口 renderer;插件入口与插件卡上的绿点)。 */
export const GHOST_BADGE_CHANNEL = 'ghosts:badge';

/**
 * 未读全量快照通道(main → 全窗口 renderer)。逐条的 GHOST_BADGE_CHANNEL 只表达
 * 增量,**换账号**必须整表替换:未读账本按 owner 分文件(ownerScopedUserDataPath),
 * 切到账号 B 后 renderer 手上还攥着账号 A 的点和摘要,不推一次快照就是跨账号残留。
 */
export const GHOST_UNREAD_SNAPSHOT_CHANNEL = 'ghosts:unread-snapshot';

/**
 * 未读推送的收口:**只发给可信的 Cindy 自有顶层页面**。
 *
 * 载荷里的 summary 是插件正文(工单标题、邮件主题、任务名)。无条件
 * `getAllWindows().send()` 会把它发给所有窗口,包括已经导航到别处的那些——
 * 出站推送与入站 IPC 是同一道授权边界,不能只守一边(codex review)。
 * 判据复用 `isTrustedAppRendererWindow`,与 `ghosts:unread` 同步读那道闸同源。
 */
export function sendToTrustedAppWindows(channel: string, payload: unknown): number {
  return sendGhostTrustedWindowPush(channel, payload);
}

function broadcastGhostBadge(payload: {
  ghostId: string;
  unread: boolean;
  summary?: string;
  at?: number;
}): void {
  sendToTrustedAppWindows(GHOST_BADGE_CHANNEL, payload);
  notifyMobilePluginsChanged();
}

/**
 * 推一份当前 owner 的未读全量快照(登录 / 登出 / 换账号后由 onAuthStateChange 调)。
 * 由 main 主动推而不是让 renderer 自己重读:owner 是否已经切完只有 main 说了算,
 * renderer 猜时机就可能读到旧账号的账本。读失败按空表推——宁可少一颗点,不可
 * 把账号 A 的未读留在账号 B 的界面上。
 */
function broadcastGhostUnreadSnapshot(): void {
  const entries = visibleGhostUnread();
  sendToTrustedAppWindows(GHOST_UNREAD_SNAPSHOT_CHANNEL, { entries });
}

/**
 * 可投影的未读 = 账本里还亮着 **且** 意识当前可用且已启用。
 *
 * 停用**保留记录、只停投影**(不是删记录):用户把插件按沉睡是"先别烦我",
 * 不是"这条我读过了";重新启用时那颗点应该回来。已卸载的残留条目也在这里
 * 被滤掉——包都没了的点用户既点不开也清不掉。
 * 读失败按空表:宁可少一颗点,不可让损坏的账本挡住插件页首屏。
 */
function visibleGhostUnread(): GhostUnreadEntry[] {
  try {
    const entries = loadGhostUnread();
    if (entries.length === 0) return [];
    // 一次快照建索引，供同步 ghosts:unread 首屏渲染路径复用，避免 O(未读 × 已装) 次磁盘扫描。
    return projectVisibleGhostUnread(entries, availableGhosts());
  } catch (error) {
    log.warn('ghost unread 读取失败', {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * 未读角标槽单例(badge 槽):资格审/净化/限速在 GhostBadgeSlot,这里只装配
 * 取意识、落盘与广播。落盘失败**不吞成静默**——账本写不进去时角标只在本次
 * 运行期有效,如实记日志,但仍然推给 renderer(用户当下看得见比事后可靠更重要)。
 */
export function getGhostBadgeSlot(): GhostBadgeSlot {
  if (!badgeSlotSingleton) {
    badgeSlotSingleton = new GhostBadgeSlot({
      getGhost: findGhostForInstanceId,
      mark: (ghostId, summary, at) => {
        try {
          // 触到上限被挤掉的条目要补一条熄灭广播,否则 renderer 表里留着账本
          // 已经删掉的点(卡片与聚合入口一直亮到重启)。
          for (const evictedId of markGhostUnread(ghostId, summary, at).evicted) {
            broadcastGhostBadge({ ghostId: evictedId, unread: false });
          }
          return true;
        } catch (error) {
          // 写不进去就**如实回 false**,由槽决定不广播。此前这里吞掉异常后
          // 照常广播,renderer 会留下一颗账本里根本不存在的点;而后续熄灭
          // 路径查不到记录 → 不广播 → 那颗点再也清不掉(codex review)。
          log.warn('ghost unread 落盘失败', {
            ghostId,
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        }
      },
      clear: (ghostId) => {
        try {
          return clearGhostUnread(ghostId) !== null;
        } catch (error) {
          log.warn('ghost unread 清除失败', {
            ghostId,
            error: error instanceof Error ? error.message : String(error),
          });
          // 落盘清不掉时仍回 true:让广播照发,界面上的点先灭掉,
          // 否则用户点开了面板却看到点还亮着,属于更可见的错。
          return true;
        }
      },
      broadcast: broadcastGhostBadge,
      log,
    });
  }
  return badgeSlotSingleton;
}

/**
 * 主机侧熄灭未读(用户打开面板 / 停用 / 卸载)。与意识自发的 badge 熄灭同
 * 通道同落盘,但不经意识代码、不占限速——判定者是主机。
 */
function extinguishGhostUnread(ghostId: string, seenAt?: number): void {
  try {
    // null = 没发生变化(本来就没亮,或账本比 seenAt 新)——免掉一轮广播,
    // 也别把仍然亮着的那条误报成已熄灭。
    if (clearGhostUnread(ghostId, seenAt) === null) return;
  } catch (error) {
    log.warn('ghost unread 清除失败', {
      ghostId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  broadcastGhostBadge({ ghostId, unread: false });
}

/**
 * 停用:只停投影,**不删记录**——沉睡是"先别烦我",不是"这条我读过了"。
 * 限速记账一并抹掉,重新唤醒后的第一条不该被上一世的时刻挡住。
 */
function suspendGhostUnreadProjection(ghostId: string): void {
  badgeSlotSingleton?.forget(ghostId);
  broadcastGhostBadge({ ghostId, unread: false });
}

/**
 * 撤销扫尾:插件更新后身份卡不再声明 badge 卡槽时,
 * 既有未读**立即清除**——权限撤了还留一颗点,等于把已收回的能力继续兑现。
 * 挂在 broadcastGhostsChanged 上:装入 / 更新 / 卸载 / 对账都从这一处过,
 * 不用在每条清单变更路径上各补一遍。
 */
function sweepRevokedGhostUnread(ghosts: InstalledGhost[], rosterAuthoritative: boolean): void {
  let entries: GhostUnreadEntry[];
  try {
    entries = loadGhostUnread();
  } catch {
    return; // 账本读不出来时不做任何猜测,交给下一次变更
  }
  for (const id of selectRevokedGhostUnreadIds(entries, ghosts, rosterAuthoritative)) {
    extinguishGhostUnread(id);
  }
}

/** 重新启用:账本里还留着的那颗点要回来(与 suspend 成对)。 */
function resumeGhostUnreadProjection(ghostId: string): void {
  let entry: GhostUnreadEntry | null = null;
  try {
    entry = readGhostUnread(ghostId);
  } catch (error) {
    log.warn('ghost unread 读取失败', {
      ghostId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (!entry) return;
  broadcastGhostBadge({
    ghostId,
    unread: true,
    ...(entry.summary ? { summary: entry.summary } : {}),
    at: entry.at,
  });
}

let confirmSlotSingleton: GhostConfirmSlot | null = null;

/** 意识确认弹窗通道(main → **单个**窗口;renderer 用主机同款 ConfirmDialog 渲染)。 */
export const GHOST_CONFIRM_CHANNEL = 'ghosts:confirm-request';
export const FORGE_OIDC_INSTALL_CONFIRM_CHANNEL = 'forge-oidc-install:confirm-request';
/** 用户在窗口里发起安装时的确认请求与收起通知(main → 发起安装的那个窗口)。 */
export const GHOST_INSTALL_CONSENT_REQUEST_CHANNEL = 'ghosts:install-consent:request';
export const GHOST_INSTALL_CONSENT_DISMISSED_CHANNEL = 'ghosts:install-consent:dismissed';

const installConsentWindowBridge = new GhostInstallConsentWindowBridge();
const trackedInstallConsentRequesters = new WeakSet<WebContents>();

function trackInstallConsentRequester(contents: WebContents): void {
  if (trackedInstallConsentRequesters.has(contents)) return;
  trackedInstallConsentRequesters.add(contents);
  const requesterId = contents.id;
  const cancelPending = (): void => installConsentWindowBridge.cancelRequester(requesterId);
  contents.once('destroyed', cancelPending);
  contents.on('render-process-gone', cancelPending);
  contents.on('did-start-navigation', (_event, _url, isSameDocument, isMainFrame) => {
    if (isMainFrame && !isSameDocument) cancelPending();
  });
}

/**
 * 发起安装的受信窗口上的确认提示。确认框只投给这个窗口，也只接受它的回答；
 * 调用方必须已经用 assertTrustedAppRendererEvent 核验过该 webContents。
 */
export function createWindowGhostInstallConsentPrompt(
  contents: WebContents,
  onDecision?: (confirmed: boolean) => void,
): GhostInstallConsentPrompt {
  const buildTarget = () => {
    trackInstallConsentRequester(contents);
    const ownerStamp = getGhostOwnerPushStamp();
    return {
      id: contents.id,
      send: (payload: Parameters<typeof sendGhostContentsPush>[2]) => {
        if (contents.isDestroyed()) return false;
        sendGhostContentsPush(
          contents,
          GHOST_INSTALL_CONSENT_REQUEST_CHANNEL,
          payload,
          ownerStamp,
        );
        return true;
      },
      dismiss: (requestId: string) => {
        if (contents.isDestroyed()) return;
        sendGhostContentsPush(contents, GHOST_INSTALL_CONSENT_DISMISSED_CHANNEL, { requestId });
      },
    };
  };
  const prompt: GhostInstallConsentPrompt = (request) => {
    if (contents.isDestroyed()) return Promise.reject(new Error('窗口已关闭'));
    return installConsentWindowBridge.request(buildTarget(), request, { onDecision });
  };
  prompt.requestOutcome = (request) => {
    if (contents.isDestroyed()) return Promise.reject(new Error('窗口已关闭'));
    return installConsentWindowBridge.requestOutcome(buildTarget(), request, { onDecision });
  };
  return prompt;
}

function ensureForgeOidcInstallConfirmBridge() {
  return (
    getForgeOidcInstallConfirmBridge() ??
    initForgeOidcInstallConfirmBridge({
      sendToWindow: createForgeOidcInstallMainWindowSender<BrowserWindow>({
        getMainWindow: getDeepLinkMainWindow,
        isTrustedMainWindow: isTrustedAppRendererWindow,
        send: (window, payload) =>
          sendGhostWindowPush(window, FORGE_OIDC_INSTALL_CONFIRM_CHANNEL, payload),
      }),
      log,
    })
  );
}

/**
 * 确认弹窗槽单例(confirm):资格审/净化/限速/单飞在 GhostConfirmSlot,往返与
 * 超时兜底在 GhostConfirmDialogBridge,这里只组装"投给哪个窗口"。
 *
 * 只投**一个**窗口(focused ?? 第一个),不像 notify 那样广播:模态确认框广播
 * 出去会在每个窗口各弹一个、收回多份答案。没有可投窗口时 sendToWindow 回
 * false → 桥 reject → 槽回 UNAVAILABLE(明确区别于"用户拒绝")。
 */
export function getGhostConfirmSlot(): GhostConfirmSlot {
  if (!confirmSlotSingleton) {
    const bridge =
      getGhostConfirmDialogBridge() ??
      initGhostConfirmDialogBridge({
        sendToWindow: (payload) => {
          const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
          if (!win || win.isDestroyed()) return false;
          sendGhostWindowPush(win, GHOST_CONFIRM_CHANNEL, payload);
          return true;
        },
        log,
      });
    confirmSlotSingleton = new GhostConfirmSlot({
      getGhost: findGhostForInstanceId,
      showConfirm: (params) => params.mobilePageId
        ? (mobilePluginPages?.confirm(params.mobilePageId, params) ?? Promise.reject(new Error('PLUGIN_PAGE_UNAVAILABLE')))
        : bridge.request({
          ghostId: params.ghostId,
          ghostName: params.ghostName,
          ...(params.iconDataUrl ? { iconDataUrl: params.iconDataUrl } : {}),
          body: params.body,
          confirmText: params.confirmText,
          cancelText: params.cancelText,
          danger: params.danger,
        }),
      log,
    });
  }
  return confirmSlotSingleton;
}

let formSlotSingleton: GhostFormSlot | null = null;

/** 表单弹窗通道(main → 获得焦点的**单个**窗口);超时/切账号时再发 dismissed 收起。 */
export const GHOST_FORM_CHANNEL = 'ghosts:form-request';
export const GHOST_FORM_DISMISSED_CHANNEL = 'ghosts:form-dismissed';

/** 获得焦点的受信 Cindy 窗口;没有就是用户没在看 Cindy。 */
function focusedTrustedWindow(): BrowserWindow | null {
  const win = BrowserWindow.getFocusedWindow();
  return win && !win.isDestroyed() && isTrustedAppRendererWindow(win) ? win : null;
}

/**
 * 表单弹窗槽单例(form):资格审/净化/限速/单飞/前台判断在 GhostFormSlot,往返、超时、
 * 窗口关闭收尾在 GhostFormDialogBridge,这里只组装"投给哪个窗口"。
 * 只投获得焦点的那个窗口:用户正在那里点的按钮,表单就该弹在那里。
 */
export function getGhostFormSlot(): GhostFormSlot {
  if (!formSlotSingleton) {
    const bridge =
      getGhostFormDialogBridge() ??
      initGhostFormDialogBridge({
        deliver: (payload) => {
          const win = focusedTrustedWindow();
          if (!win) return null;
          const contents = win.webContents;
          const ownerStamp = getGhostOwnerPushStamp();
          sendGhostContentsPush(contents, GHOST_FORM_CHANNEL, payload, ownerStamp);
          return {
            windowId: contents.id,
            dismiss: (requestId) => {
              if (!contents.isDestroyed()) sendGhostContentsPush(contents, GHOST_FORM_DISMISSED_CHANNEL, { requestId }, ownerStamp);
            },
            onClosed: (callback) => {
              const onGone = () => callback();
              const onNavigate = (_event: unknown, _url: string, isSameDocument: boolean, isMainFrame: boolean) => {
                if (isMainFrame && !isSameDocument) callback();
              };
              contents.once('destroyed', onGone);
              contents.on('render-process-gone', onGone);
              contents.on('did-start-navigation', onNavigate);
              return () => {
                if (contents.isDestroyed()) return;
                contents.removeListener('destroyed', onGone);
                contents.removeListener('render-process-gone', onGone);
                contents.removeListener('did-start-navigation', onNavigate);
              };
            },
          };
        },
        log,
      });
    formSlotSingleton = new GhostFormSlot({
      getGhost: findGhostForInstanceId,
      hasFocusedWindow: () => focusedTrustedWindow() !== null,
      showForm: (params) => bridge.request(params),
      log,
    });
  }
  return formSlotSingleton;
}

let modelPickerSingleton: GhostModelPicker | null = null;
/** Only called after the Main-owned webview attach gate has approved this guest. */
export function attachGhostPageModelPicker(host: WebContents, guest: WebContents, instanceId: string, isCurrent: () => boolean): void {
  const ownerStamp = getGhostOwnerPushStamp();
  installGhostPageModelPicker({
    host, guest, instanceId,
    isCurrent: () => {
      const win = !host.isDestroyed() ? BrowserWindow.fromWebContents(host) : null;
      return isCurrent() && isGhostOwnerStampCurrent(ownerStamp) && !!win && isTrustedAppRendererWindow(win);
    },
    picker: getGhostModelPicker,
    push: (channel, payload) => sendGhostContentsPush(host, channel, payload, ownerStamp),
  });
}
export function getGhostModelPicker(): GhostModelPicker {
  return modelPickerSingleton ??= new GhostModelPicker({
    getGhost: findGhostForInstanceId,
    installation: ghostInstallMutationTargetFor,
    target: (ghostId, mobilePageId) => {
      if (mobilePageId) return mobilePluginPages?.modelPickerTarget(mobilePageId, ghostId) ?? null;
      const win = chooseModelPickerWindow(BrowserWindow.getFocusedWindow(), BrowserWindow.getAllWindows(),
        (w) => !w.isDestroyed() && w.isVisible() && !w.isMinimized() && isTrustedAppRendererWindow(w));
      if (!win || win.isDestroyed()) return null;
      const contents = win.webContents, ownerStamp = getGhostOwnerPushStamp();
      let cleanup = () => {};
      return {
        id: contents.id,
        supportsRemoteRoutes: true,
        send: (request, cancel) => {
          if (contents.isDestroyed()) return false;
          const navigation = (_event: unknown, _url: string, sameDocument: boolean, mainFrame: boolean) => {
            if (mainFrame && !sameDocument) cancel();
          };
          contents.once('destroyed', cancel);
          contents.once('render-process-gone', cancel);
          contents.on('did-start-navigation', navigation);
          cleanup = () => {
            contents.removeListener('destroyed', cancel);
            contents.removeListener('render-process-gone', cancel);
            contents.removeListener('did-start-navigation', navigation);
          };
          sendGhostContentsPush(contents, 'ghosts:model-picker:request', request, ownerStamp);
          return true;
        },
        dismiss: (requestId) => {
          cleanup();
          if (!contents.isDestroyed()) sendGhostContentsPush(contents, 'ghosts:model-picker:dismissed', { requestId }, ownerStamp);
        },
      };
    },
    available: async route => {
      const owner = activeOwnerScopeKey();
      if (route.agentKind === 'acp') {
        const engines = route.agentDeviceId
          ? await readGhostAgentRemotePluginEngines?.(route.agentDeviceId).catch(() => []) ?? []
          : getPluginModelPickerPluginEngines();
        return owner === activeOwnerScopeKey() && isPluginEngineModelRouteAvailable(route, engines);
      }
      const { views, agents } = await readPluginModelRouteCatalog(route, {
        local: () => getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true }),
        remote: readGhostAgentRemoteViews, localAgents: getPluginModelPickerAgents,
      });
      return owner === activeOwnerScopeKey() && isPluginModelPickerRouteAvailable(route, views, agents);
    },
  });
}

function createGhostFileTransferProgress(id: string, callId?: string) {
  const report = getGhostPipeDispatcher().createHostProgress(id, callId);
  const keys: Record<string, string> = {
    '正在读取文件': 'reading', '正在上传': 'uploading', '正在保存文件': 'saving',
    '正在导入文件': 'importing', '文件处理结束': 'finished', '文件导入结束': 'importFinished',
  };
  return (bytes: number | undefined, total: number | undefined, message: string) =>
    report(bytes, total, keys[message] ? t(`settings.ghosts.fileTransfer.${keys[message]}`) : message);
}

let pickSlotSingleton: GhostPickSlot | null = null;

/**
 * 目录选择槽单例(pick):资格审/限速/分档发结果在 GhostPickSlot,这里只
 * 组装 Electron 系统对话框与目录过户票据库。对话框必须挂靠 Cindy 自有窗口
 * (无窗口 = 失败关闭,不弹无主对话框);标题/正文由主机拼装并带插件名。
 */
export function getGhostPickSlot(): GhostPickSlot {
  if (!pickSlotSingleton) {
    pickSlotSingleton = new GhostPickSlot({
      getPendingCallSignal: (id, callId) => getGhostPipeDispatcher().getPendingCallSignal(id, callId),
      holdCall: (id, callId, budget) => getGhostPipeDispatcher().holdCall(id, callId, budget),
      releaseCall: (id, callId) => getGhostPipeDispatcher().releaseCall(id, callId),
      getGhost: findGhostForInstanceId,
      getMutationTarget: ghostInstallMutationTargetFor,
      issueDirectory: async (id, selected, assertCurrent) => {
        const directory = await fs.promises.realpath(selected), managed = await fs.promises.realpath(app.getPath('userData'));
        const overlaps = (a: string, b: string) => { const relative = path.relative(a, b); return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)); };
        if (overlaps(directory, managed) || overlaps(managed, directory)) throw new Error('HOST_STORAGE_PROTECTED');
        return issueGhostPickedDirectory(id, directory, assertCurrent);
      },
      showDirectoryDialog: async ({ ghostName, purpose, ghostId, mobilePageId, fileAccess }) => {
        if (mobilePageId) {
          if (!mobilePluginPages) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
          return mobilePluginPages.chooseDirectory(mobilePageId, ghostId, purpose);
        }
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) throw new Error('没有可挂靠的宿主窗口');
        // main 侧 t() 只插值 {{appName}},插件名在调用点替换(与 bootstrap 菜单同做法)。
        const message = t(fileAccess ? 'settings.ghosts.perm.filesPickMessage' : 'settings.ghosts.pick.dialogMessage').replaceAll('{{name}}', () => ghostName);
        const result = await dialog.showOpenDialog(win, {
          title: t('settings.ghosts.pick.dialogTitle'),
          message: purpose ? `${message}\n${purpose}` : message,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled || result.filePaths.length === 0) return null;
        // Record and return the selected target, never a retargetable alias.
        return fs.promises.realpath(result.filePaths[0]);
      },
      showFileDialog: async ({ ghostName, purpose, multiple, accept }) => {
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) throw new Error('没有可挂靠的宿主窗口');
        const extensions = accept.flatMap(value => value.startsWith('.') ? [value.slice(1)] :
          value === 'image/*' ? ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif'] :
          value === 'video/*' ? ['mp4', 'webm', 'mov'] : value === 'audio/*' ? ['mp3', 'wav', 'ogg', 'm4a'] :
          blobStore.extForMime(value) ? [blobStore.extForMime(value)!.slice(1)] :
          value === 'application/pdf' ? ['pdf'] : value === 'text/plain' ? ['txt'] : value === 'application/zip' ? ['zip'] : []);
        const result = await dialog.showOpenDialog(win, {
          title: ghostName, message: purpose ?? ghostName,
          properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
          ...(extensions.length ? { filters: [{ name: ghostName, extensions }] } : {}),
        });
        if (result.canceled) return null;
        return Promise.all(result.filePaths.map(file => fs.promises.realpath(file)));
      },
      importFiles: (ghostId, paths, input) => importPickedFiles({
        tempRoot: app.getPath('temp'),
        usageBytes: id => ledger.ghostDepositUsageBytes(id),
        progress: createGhostFileTransferProgress,
        importLibrary: (id, options) => getGhostLibrarySlot().importStream(id, options),
        deposit: async (id, filePath, mimeType, assertCurrent) => {
          const owner = activeOwnerScopeKey();
          const assertStillValid = () => {
            assertCurrent();
            if (isGhostBoundaryPending() || activeOwnerScopeKey() !== owner) throw new Error('FILE_SELECTION_CANCELLED');
          };
          assertStillValid();
          return ingestMedia({ filePath, mimeType, isCache: false,
            refs: [{ refKind: 'ghost-deposit', refId: id, originKind: 'user' }],
            assertStillValid, refCompensationScope: captureMediaRefCompensationScope(owner),
          }, getDbClient().drizzle);
        },
      }, ghostId, paths, input),
      // userGranted=true 的授权事实 = 用户刚在系统对话框里亲手选中了这个目录
      // (与确认卡点允许同强度;dirDeposit 注释的授权语义包含本通道)。
      depositDir: (ghostId, dirAbs) =>
        getDirDepositVault().deposit({ ghostId, dirAbs, workdirAbs: null, userGranted: true }),
      // 亲选事实进台账:errand 的 workingDir 转述据此对账(pickGrantsStore)。
      recordPickedDir: recordGhostPickedDir,
      log,
    });
  }
  return pickSlotSingleton;
}

let workspaceSlotSingleton: GhostWorkspaceSlot | null = null;

/**
 * 工作区会话槽单例(workspace):资格审/限速/目录授权/判重在 GhostWorkspaceSlot,
 * 这里只组装 Electron 系统对话框、确认卡桥(lane='workspace')、在途 callId
 * 反查(cardService)与会话目录快照;真实的判重/创建/聚焦服务由 maker-ipc
 * 初始化完成后经 setGhostWorkspaceSessionService 注入(保持 cindy-brain 不
 * 反向依赖 maker-ipc)。
 */
export function getGhostWorkspaceSlot(): GhostWorkspaceSlot {
  if (!workspaceSlotSingleton) {
    workspaceSlotSingleton = new GhostWorkspaceSlot({
      getGhost: findGhostForInstanceId,
      getMutationTarget: ghostInstallMutationTargetFor,
      showDirectoryDialog: async ({ ghostName, purpose, ghostId, mobilePageId }) => {
        if (mobilePageId) {
          if (!mobilePluginPages) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
          return mobilePluginPages.chooseDirectory(mobilePageId, ghostId, purpose);
        }
        const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        if (!win || win.isDestroyed()) throw new Error('没有可挂靠的宿主窗口');
        // main 侧 t() 只插值 {{appName}},插件名在调用点替换(与 pick 槽同做法)。
        const message = t('settings.ghosts.workspace.dialogMessage').replaceAll(
          '{{name}}',
          ghostName,
        );
        const result = await dialog.showOpenDialog(win, {
          title: t('settings.ghosts.workspace.dialogTitle'),
          message: purpose ? `${message}\n${purpose}` : message,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (result.canceled || result.filePaths.length === 0) return null;
        return result.filePaths[0];
      },
      // 严格在途:交卷/重开后的 callId 不再是有效的目录授权上下文凭证。
      resolveCallContext: (callId) => getGhostCardService().inFlightCallInfoOf(callId),
      getSessionDirInfo: async (sessionId) => {
        const snapshot = await getSessionFsSnapshot(sessionId);
        if (!snapshot) return null;
        return { workingDir: snapshot.workingDir, remoteHostId: snapshot.remoteHostId };
      },
      statDir: async (dirAbs) => {
        try {
          const stat = await fs.promises.stat(dirAbs);
          return stat.isDirectory() ? 'ok' : 'not-directory';
        } catch (error) {
          // ENOTDIR = 路径中间某段不是目录,语义上更接近"不是目录"而非"不存在"。
          return (error as NodeJS.ErrnoException)?.code === 'ENOTDIR'
            ? 'not-directory'
            : 'not-found';
        }
      },
      isInsideWorkdir: (dirAbs, workdirAbs) => {
        try {
          return isPathInsideDir(
            fs.realpathSync.native(workdirAbs),
            fs.realpathSync.native(dirAbs),
          );
        } catch {
          return false;
        }
      },
      confirmDir: async ({ ghostId, sessionId, dirAbs }) => {
        const bridge = getGhostGrantConfirmBridge();
        if (!bridge) {
          throw new Error('确认通道未就绪');
        }
        const decision = await bridge.request(sessionId, {
          ghostId,
          ghostName: findGhostForInstanceId(ghostId)?.manifest.name ?? ghostId,
          lane: 'workspace',
          items: [{ name: path.basename(dirAbs), absPath: dirAbs, size: 0, isDirectory: true }],
        });
        if (decision.confirmed) return { ok: true };
        return {
          ok: false,
          message:
            decision.reason === 'timeout'
              ? '确认超时:用户未在时限内响应,本次工作区会话请求已取消'
              : '用户拒绝了本次工作区会话请求,不要重试;如确有需要请先与用户沟通',
        };
      },
      log,
    });
  }
  return workspaceSlotSingleton;
}

/** maker-ipc 完成初始化后注入判重/创建/聚焦服务;保持 cindy-brain 不反向依赖它。 */
export function setGhostWorkspaceSessionService(service: WorkspaceSessionService | null): void {
  getGhostWorkspaceSlot().setSessionService(service);
}

export type LibraryExtraDirSyncResult = 'granted' | 'not-granted' | 'superseded';
type LibraryExtraDirSyncFn = (root: string | null) => Promise<LibraryExtraDirSyncResult>;
let libraryExtraDirSync: LibraryExtraDirSyncFn | null = null;
/** 最近一次成功把库根写入 extraDirs 的插件;焦点刷新只复用它,不抓清单第一个。 */
let libraryExtraDirOwnerGhostId: string | null = null;

/** maker-ipc 注入:把 library 根同步进当前 Mivo 会话 extraDirs。cindy-brain 不反向依赖 register。 */
export function setGhostLibraryExtraDirSync(sync: LibraryExtraDirSyncFn | null): void {
  libraryExtraDirSync = sync;
}

export function getFocusedGhostSessionId(): string | null {
  return ghostSessionFocusTracker.current();
}

/** 已启用且声明 library 能力。不得用写死的 xd-mivo/cindy-mivo 白名单顶替。 */
function isLibraryCapableGhost(ghost: InstalledGhost | null | undefined): ghost is InstalledGhost {
  return Boolean(ghost && ghost.enabled !== false && ghost.manifest.library === true);
}

async function resolveLibraryCapableRoot(ghostId: string): Promise<string | null> {
  if (!isLibraryCapableGhost(findGhostForInstanceId(ghostId))) return null;
  const resolution = await getGhostLibraryBindingStore().resolveLibraryRoot(ghostId);
  if (resolution.kind === 'custom' && resolution.root === null) return null;
  return resolution.kind === 'custom' && resolution.root !== null
    ? resolution.root
    : ownerScopedUserDataPath('libraries', ghostId);
}

async function refreshMivoLibraryExtraDirGrant(): Promise<void> {
  if (!libraryExtraDirSync) return;
  const focused = ghostSessionFocusTracker.current();
  if (!focused) {
    await libraryExtraDirSync(null);
    return;
  }
  const ownerId = libraryExtraDirOwnerGhostId;
  const root = ownerId ? await resolveLibraryCapableRoot(ownerId) : null;
  if (!root) {
    libraryExtraDirOwnerGhostId = null;
    await libraryExtraDirSync(null);
    return;
  }
  await libraryExtraDirSync(root);
}

/**
 * 槽侧同步:认发起 open 的那个 ghost,不抓清单里第一个 library 插件。
 * root 非空时必须 library 资格审过,否则不得 no-op 成功。
 * 撤槽(root=null)只允许当前 owner;别人撤槽不得把唯一槽拆了。
 * granted = 已把该库根写入 extraDirs;not-granted = 确定没挂上;
 * superseded = 被更新一轮取代,不等于把已挂上的槽拆了。
 */
async function syncMivoLibraryExtraDirFromSlot(
  ghostId: string,
  root: string | null,
): Promise<LibraryExtraDirSyncResult> {
  if (!libraryExtraDirSync) return 'not-granted';
  if (root !== null && !isLibraryCapableGhost(findGhostForInstanceId(ghostId))) {
    return 'not-granted';
  }
  if (root === null) {
    if (libraryExtraDirOwnerGhostId !== null && libraryExtraDirOwnerGhostId !== ghostId) {
      return 'not-granted';
    }
    const result = await libraryExtraDirSync(null);
    if (result !== 'superseded') libraryExtraDirOwnerGhostId = null;
    return result === 'superseded' ? 'superseded' : 'not-granted';
  }
  const result = await libraryExtraDirSync(root);
  if (result === 'granted') libraryExtraDirOwnerGhostId = ghostId;
  return result;
}

let browserExtensionSlotSingleton: GhostBrowserExtensionSlot | null = null;

/**
 * 浏览器扩展槽单例(browserExtension):桥接启停、转交、策略缓存都在
 * GhostBrowserExtensionSlot;这里只注入 ghost 查询、管子投递、拉起与 owner 私有目录。
 * 装/卸/启停/换版经 broadcastGhostsChanged 触发 reconcile。
 */
export function getGhostBrowserExtensionSlot(): GhostBrowserExtensionSlot {
  if (!browserExtensionSlotSingleton) {
    browserExtensionSlotSingleton = new GhostBrowserExtensionSlot({
      assertAdmission: () => { captureGhostMutationOwner(); },
      createNativeBinding: options => createNativeBinding({
        ...options,
        loadWindowsManifestReader: async () => {
          const native = await loadWindowsTaskbarNative().catch(() => null);
          return native?.readBrowserManifest?.bind(native);
        },
      }),
      getGhost: findGhostForInstanceId,
      sendToGhost: (ghostId, payload) => sendToGhostLogic(ghostId, payload),
      wake: async (ghostId) => {
        const ghost = findGhostForInstanceId(ghostId);
        if (!ghost) return false;
        return (await getGhostRuntime().spawn(ghost)).ok;
      },
      // Unpacked builds are developer builds and count as official, like the reserved-id rule; a packaged
      // build needs public-market source evidence (the manifest id alone is self-reported).
      isVerifiedOfficial: (ghost) => {
        if (!app.isPackaged) return true;
        const load = loadGhostFirstPartyFactsForGhost(installedGhostStoragePart(ghost), 'runtime');
        return load.kind === 'ready' && isTrustedPublicMarketPackage(load.facts);
      },
      confirmNativeTakeover: async (ghost) => {
        const parent = getDeepLinkMainWindow();
        if (!parent || parent.isDestroyed() || !isTrustedAppRendererWindow(parent)) return false;
        const owner = activeOwnerScopeKey();
        const instanceId = installedGhostStoragePart(ghost);
        const approval = ghostInstallApprovalToken(ghost.approval);
        const decision = await dialog.showMessageBox(parent, {
          type: 'question', title: t('settings.ghosts.detail.browserSwitchTitle'),
          message: t('settings.ghosts.detail.browserSwitchMessage').replaceAll('{{name}}', () => ghost.manifest.name),
          detail: t('settings.ghosts.detail.browserSwitchDetail')
            .replaceAll('{{instance}}', () => instanceId)
            .replaceAll('{{host}}', () => ghost.manifest.browserExtension!.nativeHost!.name),
          buttons: [t('commonUi.confirmDialog.confirm'), t('commonUi.confirmDialog.cancel')], defaultId: 1, cancelId: 1, noLink: true,
        });
        const current = findGhostForInstanceId(instanceId);
        return decision.response === 0 && activeOwnerScopeKey() === owner && current?.enabled === true &&
          ghostInstallApprovalToken(current.approval) === approval;
      },
      policyDir: () => ownerScopedUserDataPath('browser-extension'),
      ownerScopeKey: () => activeOwnerScopeKey(),
      onOpenTask: (sessionId) => {
        if (!getDeepLinkMainWindow()) return false;
        openMainWindowSession(sessionId, { focus: true });
        return true;
      },
      log,
    });
  }
  return browserExtensionSlotSingleton;
}

let previewSlotSingleton: GhostPreviewSlot | null = null;

/** 插件预览开页通道(main → 全窗口 renderer;右侧栏开 web-browser 标签)。 */
export const GHOST_PREVIEW_OPEN_CHANNEL = 'ghosts:preview-open';

/**
 * 面板预览槽单例(preview):URL 白名单守门/限速在 GhostPreviewSlot,这里只
 * 组装全窗口广播(与 notify 同模式;renderer 在右侧栏落地标签页)。
 */
export function getGhostPreviewSlot(): GhostPreviewSlot {
  if (!previewSlotSingleton) {
    previewSlotSingleton = new GhostPreviewSlot({
      getGhost: findGhostForInstanceId,
      focusedSessionId: () => ghostSessionFocusTracker.current(),
      openMobile: (pageId, ghostId, url) => mobilePluginPages?.present(pageId, ghostId, { kind: 'preview', url }) ?? false,
      broadcast: (payload) => {
        const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
        windows.forEach((window) => {
          sendGhostWindowPush(window, GHOST_PREVIEW_OPEN_CHANNEL, payload);
        });
        return windows.length > 0;
      },
      log,
    });
  }
  return previewSlotSingleton;
}

let taskViewSlotSingleton: GhostTaskViewSlot | null = null;

/** 插件任务页开页通道(main → 主窗口 renderer;在指定任务的右侧栏开 / 聚焦任务页页签)。 */
export const GHOST_TASK_VIEW_OPEN_CHANNEL = 'ghosts:task-view-open';

/** 任务页开页槽单例(taskView):资格审与落点解析在 GhostTaskViewSlot,这里只组装广播。 */
export function getGhostTaskViewSlot(): GhostTaskViewSlot {
  if (!taskViewSlotSingleton) {
    taskViewSlotSingleton = new GhostTaskViewSlot({
      getGhost: findGhostForInstanceId,
      focusedSessionId: () => ghostSessionFocusTracker.current(),
      consumeUserGesture: (id) => getGhostErrandSlot().consumeUserGesture(id),
      broadcast: (payload) => broadcastTaskViewOpen(
        BrowserWindow.getAllWindows(), payload,
        (window, push) => sendGhostWindowPush(window, GHOST_TASK_VIEW_OPEN_CHANNEL, push),
      ),
      usageActivation: (ghost, instanceId, source) => {
        const owner = getGhostOwnerPushStamp();
        if (!owner || ghost.approval.state !== 'approved') return undefined;
        return { eventId: randomUUID(), instanceId, kind: 'task-view', source, revision: ghost.approval.revision, owner };
      },
      log,
    });
  }
  return taskViewSlotSingleton;
}

let scheduleSlotSingleton: GhostScheduleSlot | null = null;

/** 插件自动化草稿通道(main → **单个**窗口;renderer 开自动化创建面板并预填)。 */
export const GHOST_SCHEDULE_DRAFT_CHANNEL = 'ghosts:schedule-draft';

/**
 * 自动化草稿槽单例(agent 槽的 schedule 加档):资格审/净化/频率钳制/限速在
 * GhostScheduleSlot,这里只组装"投给哪个窗口"。
 *
 * 只投**一个**窗口(focused ?? 第一个),与 confirm / pick 同纪律,**不像 notify /
 * preview 那样广播**:本操作是打断式的 —— renderer 收到会把该窗口导航到自动化页
 * 并弹出创建面板。"在新窗口打开"的会话副窗同样挂载完整 MainLayout、各自持有独立
 * 的 requestId 去重状态,所以广播会让主窗与每个副窗同时跳页弹表单:打断其它窗口
 * 里没保存的内容,还让同一份草稿被重复保存成多条自动化(#1715 review:Greptile P1 /
 * Codex P2 / Copilot 同根因)。状态同步类事件(notify / badge / preview 开标签)才
 * 适合广播,打断式的模态入口一律单投。
 *
 * 没有可投窗口(全部销毁 / 一个都没有)→ 返回 false → 槽回 HOST_NOT_READY,
 * 插件收到明确失败而不是静默丢弃。
 *
 * ⚠️ deps 里**刻意不注入任何建任务的能力** —— 本槽只能开面板,任务必须由用户
 * 在面板上选模型后亲手保存。别为了"省一步"给它接 schedule storage。
 */
export function getGhostScheduleSlot(): GhostScheduleSlot {
  if (!scheduleSlotSingleton) {
    scheduleSlotSingleton = new GhostScheduleSlot({
      getGhost: findGhostForInstanceId,
      sendToMobile: (pageId, payload, instanceId) => mobilePluginPages?.present(pageId, instanceId, {
        kind: 'schedule', name: payload.name, prompt: payload.prompt, intervalMs: payload.intervalMs,
        ...(payload.preRunPlugin ? { preRunPlugin: payload.preRunPlugin } : {}),
      }) ?? false,
      sendToWindow: (payload) => {
        // 候选只取**挂了完整主壳**的窗口:独立的插件面板窗 / 右侧栏窗与 MainLayout
        // 平级,没有这个订阅也去不了自动化页(判据见 isMainShellWindowUrl)。
        // isDestroyed 两路都兜:getFocusedWindow 理论上不返回已销毁的窗,但窗口关闭
        // 与本次投递之间存在时序窗口。
        const candidates = BrowserWindow.getAllWindows().filter(
          (window) => !window.isDestroyed() && isMainShellWindowUrl(window.webContents.getURL()),
        );
        const focused = BrowserWindow.getFocusedWindow();
        // 用户正在插件面板独立窗里点「提醒我」时 focused 不在候选里 —— 回落到第一个
        // 主壳窗(通常就是主窗口),用户会在那里看到弹出的创建面板,而不是什么都没发生。
        const win =
          focused && !focused.isDestroyed() && candidates.includes(focused)
            ? focused
            : candidates[0];
        if (!win) return false;
        win.webContents.send(GHOST_SCHEDULE_DRAFT_CHANNEL, payload);
        return true;
      },
      log,
    });
  }
  return scheduleSlotSingleton;
}

/**
 * 模型槽单例:意识借主机 AI 出图的代办窗口。
 * 生成走主机统一图片通道(art 底层客户端,与聊天画图同一条付费链路);
 * 产物落媒体总仓(blob + 账本,出生=该意识),意识只拿到指纹字符串。
 */
function getVideoProviderRegistry() {
  const registry = getCindyVideoProviderRegistry();
  if (!registry) return null;
  const xaiCatalogProvider = getActiveCatalog().providers.find((provider) => provider.id === 'xai');
  const xaiCatalogProviderId = xaiCatalogProvider?.id;
  const xaiAliases = xaiCatalogProvider?.videoModels?.map((model) => model.id) ?? [];
  const routableXaiAliases = xaiCatalogProviderId
    ? xaiAliases.filter(
        (alias) => !registry.hasAlias(alias) || registry.hasAlias(alias, xaiCatalogProviderId),
      )
    : [];
  if (xaiCatalogProviderId && routableXaiAliases.some((alias) => !registry.hasAlias(alias))) {
    const providers = createXaiVideoProviders({
      modelAliases: routableXaiAliases,
      hasOAuthLogin: () => hasGrokOAuthLogin(),
      getAccessToken: () => getGrokAccessToken(),
      getCredentialGeneration: () => getGrokOAuthCredentialGeneration(),
      getOwnerScopeKey: () => activeOwnerScopeKey(),
      isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
      fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
      beforeDispatch: (model) => assertMediaModelStillEnabled('video', model),
      onAuthRejected: (failure) => invalidateXaiBridgeAuth(failure),
    });
    for (const provider of providers) registry.registerOrExtend(provider, xaiCatalogProviderId);
  }
  return registry;
}

/** 视频目录的 provider 级就绪判据；未知来源绝不投影成可选型号。 */
function isVideoCatalogProviderReady(providerId: string): boolean {
  if (providerId === 'xd') return isXdGatewayProviderReady(providerId);
  if (providerId === 'xai') {
    return !isAppSessionBoundaryPending() && hasGrokOAuthLogin();
  }
  return false;
}

type LegacyCindyMediaAction = 'generate' | 'edit';

/** 旧 cindy-request 类目清单只保留其固定通道对当前动作真正可执行的 XD 模型。 */
function isXdMediaModelExecutableForCatalog(
  kind: CindyCapabilityKind,
  modelId: string,
  action?: LegacyCindyMediaAction,
): boolean {
  if (kind === 'image') {
    if (action) {
      return isMediaModelExecutableForLegacyInput(
        modelId,
        action === 'edit' ? 'image.edit' : 'image.generate',
      );
    }
    return (
      isMediaModelExecutableForLegacyInput(
        modelId,
        'image.generate',
      ) ||
      isMediaModelExecutableForLegacyInput(modelId, 'image.edit')
    );
  }
  if (kind === 'video') {
    if (action) {
      return isMediaModelExecutableForLegacyInput(
        modelId,
        action === 'edit' ? 'video.image_to_video' : 'video.generate',
      );
    }
    return (
      isMediaModelExecutableForLegacyInput(modelId, 'video.generate') ||
      isMediaModelExecutableForLegacyInput(modelId, 'video.image_to_video')
    );
  }
  return true;
}

/**
 * 当前媒体能力配置(图像/视频同一套推导)——与会话模型列表**同一获取
 * 来源**:active catalog。XD 媒体由 Gateway `/models` 动态投影，第三方媒体
 * 保留各 Provider 的 imageModels/imageDefaults 或 videoModels/videoDefaults。
 * 清单与默认/档位选型全部来自目录,主机代码零
 * 模型字面量;派生规则见 cindyMediaCatalog.ts。
 *
 * 目录里没有该类目的任何模型(极端:远端目录带了 xd 段却不带媒体清单)→
 * `{ models: [], defaults: null }` = 该能力**暂不可用**,不拿打包常量冒充
 * (与聊天侧「无可用性证明不展示」同口径)。下游如实降级:详情页那几行显示
 * 灰字而不是下拉,cindySlot 早拒而不是拿不在册的型号下单。
 */
function getCatalogMediaConfig(
  kind: CindyCapabilityKind,
  action?: LegacyCindyMediaAction,
  selectedProviderId?: string,
): CindyMediaCatalogConfig {
  try {
    const imageRegistry = kind === 'image' ? getImageChannelRegistry() : null;
    // 停用过滤:用户在 设置 → 模型供应商 停用的媒体模型 / 供应商不进候选清单
    // (与对话模型的准入口径同源,见 model-disable-store)。
    const access = readModelDisableOverrides();
    const catalog = getActiveCatalog();
    const xdMediaModelIds = getXdGatewayModels()
      .filter((model) => model.mode === 'image_generation' || model.mode === 'video_generation')
      .map((model) => model.id);
    // 旧 cindy-request 偏好不携带 providerId；同一完整 modelId 同时来自 XD 与
    // 第三方时必须让托管默认来源先参与 first-wins，避免静默改用第三方凭证计费。
    const orderedProviders =
      kind === 'embed'
        ? catalog.providers
        : [
            ...catalog.providers.filter((provider) => provider.id === 'xd'),
            ...catalog.providers.filter((provider) => provider.id !== 'xd'),
          ];
    const providers = selectedProviderId
      ? orderedProviders.filter((provider) => provider.id === selectedProviderId)
      : orderedProviders;
    const videoRegistry = kind === 'video' ? getVideoProviderRegistry() : null;
    return deriveCindyMediaConfig(
      providers,
      kind,
      (providerId, modelId) =>
        isProviderDisabled(access, providerId) ||
        (providerId === 'xd' && kind !== 'embed'
          ? isModelDisabledWithUniqueLegacyBasename(access, providerId, modelId, xdMediaModelIds)
          : isModelDisabled(access, providerId, modelId)) ||
        // active catalog 保留 Gateway 原始媒体事实源；旧 cindy-request 的同步目录
        // 必须在消费边界复用已缓存的 Guide 预检结果，不能暴露这版客户端不可执行的型号。
        (providerId === 'xd' && !isXdMediaModelExecutableForCatalog(kind, modelId, action)) ||
        // 向量:目录是热更的,可能给出客户端还不认识的型号 id(比 EmbeddingModelId
        // 这个静态联合更新)。不在这里滤掉的话,它会照常展示、可被钉选、甚至成为
        // 目录默认 —— 而执行侧 isKnownEmbeddingModel 那道纵深防御会把每一次请求
        // 变成 INTERNAL。UI 先宣称可用、下单才失败是最难排查的一种坏体验
        // (PR #1707 review)。滤掉后按既有语义降级:被滤条目不占 first-wins,
        // 目录默认指向它时回落清单首项;整份清单都不认识才是空清单 → NO_CANDIDATE。
        // 执行侧那道防御保留 —— 它管的是这里与执行层之间的窗口。
        (kind === 'embed' && !isKnownEmbeddingModel(modelId)) ||
        // A ready provider may contain image models owned by an unready runtime.
        (kind === 'image' && providerId !== 'xd' && !imageRegistry?.isProviderReady(providerId, modelId)) ||
        // 视频目录可能比当前客户端通道先热更。执行 registry 不认识的型号
        // 必须先过滤，不能把“目录有”冒充成“这版客户端能下单”。
        (kind === 'video' && !(videoRegistry?.hasAlias(modelId, providerId) ?? false)),
      // 执行通道凭证就绪过滤(未就绪的来源整段不进白名单,见 imageChannelRegistry
      // 头注)。视频按目录 provider 归属分别检查：xd 要求账号网关能力与 endpoint
      // 同时在场，xai 要求 SuperGrok OAuth 已连接；未知来源 fail closed。
      // 向量仍只有 xd 一家执行通道。Standalone custom Images use Core media's
      // managed URL/base64 handling; keep new sources out of the frozen legacy API.
      kind === 'image'
        ? (providerId) =>
            providerId === 'xd' ? isXdGatewayProviderReady(providerId)
              : imageRegistry?.isProviderLegacyReady(providerId) ?? false
        : kind === 'video'
          ? isVideoCatalogProviderReady
          : isXdGatewayProviderReady,
      // 编辑就绪过滤:仅支持生成的来源(supportsEdit: false)的模型不进编辑清单,
      // 防用户把该型号钉到 image.edit 偏好后在 editImage 路径拿到确定性 400。
      kind === 'image'
        ? (providerId) => providerId === 'xd' || (imageRegistry?.isProviderEditReady(providerId) ?? false)
        : undefined,
      kind === 'image' || kind === 'video'
        ? (providerId, modelId, defaultEnabled) =>
            isCatalogMediaModelVisible(providerId, modelId, defaultEnabled, undefined, kind)
        : undefined,
    );
  } catch (err) {
    // 目录读取异常 = 拿不到可用性证明,同「空清单」处理(不静默顶一份旧名单)。
    log.warn(`read catalog ${kind} config failed, treating capability as unavailable`, {
      error: err instanceof Error ? err.message : String(err),
    });
    return { models: [], defaults: null };
  }
}

const getCatalogImageConfig = (
  action?: LegacyCindyMediaAction,
): ReturnType<typeof getCatalogMediaConfig> => getCatalogMediaConfig('image', action);
const getCatalogVideoConfig = (
  action?: LegacyCindyMediaAction,
): ReturnType<typeof getCatalogMediaConfig> => getCatalogMediaConfig('video', action);
const getCatalogEmbedConfig = (): ReturnType<typeof getCatalogMediaConfig> =>
  getCatalogMediaConfig('embed');

const MEDIA_PREFERENCE_PREFIX = 'media:';

function encodeMediaPreference(providerId: string, modelId: string): string {
  return `${MEDIA_PREFERENCE_PREFIX}${encodeURIComponent(providerId)}:${encodeURIComponent(modelId)}`;
}

function decodeMediaPreference(value: string): { providerId: string; modelId: string } | null {
  if (!value.startsWith(MEDIA_PREFERENCE_PREFIX)) return null;
  const encoded = value.slice(MEDIA_PREFERENCE_PREFIX.length);
  const separator = encoded.indexOf(':');
  if (separator <= 0 || separator === encoded.length - 1) return null;
  try {
    const providerId = decodeURIComponent(encoded.slice(0, separator));
    const modelId = decodeURIComponent(encoded.slice(separator + 1));
    return providerId && modelId ? { providerId, modelId } : null;
  } catch {
    return null;
  }
}

type CindyMediaPreferenceModel = CindyMediaCatalogConfig['models'][number] & {
  modelId: string;
  modelName: string;
  providerName: string;
  group: string;
  routing?: import('@cindy/model-providers').Provider['routing'];
};

interface CindyMediaPreferenceConfig {
  models: CindyMediaPreferenceModel[];
  defaults: { standard: string; draft: string; best: string } | null;
}

/** Art 等插件的媒体偏好统一合并已就绪 Provider 与 Gateway 可执行模型。 */
function getMediaPreferenceConfig(capability: GhostMediaCapability): CindyMediaPreferenceConfig {
  const kind = capability.startsWith('image.') ? 'image' : 'video';
  const coreCapability: MediaCapability =
    capability === 'video.edit' ? 'video.image_to_video' : capability;
  const providers = new Map(
    getActiveCatalog().providers.map((provider) => [provider.id, provider] as const),
  );
  const providerModels: CindyMediaPreferenceModel[] = selectExecutableCoreMediaModels(
    kind === 'video' ? listLocalProviderVideoModels(true) : listProviderMediaModels(),
    kind,
    (model) => supportsMediaCapability(model.modalities, coreCapability),
  ).map((model) => {
    const provider = providers.get(model.providerId);
    const providerName = provider?.name ?? model.providerId;
    return {
      id: encodeMediaPreference(model.providerId, model.id),
      modelId: model.id,
      label: model.name,
      modelName: model.name,
      providerId: model.providerId,
      providerName,
      group: providerName,
      ...(provider?.routing ? { routing: provider.routing } : {}),
      supportsEdit: supportsMediaCapability(model.modalities, kind === 'image' ? 'image.edit' : 'video.image_to_video'),
    };
  });
  const gatewayModels: CindyMediaPreferenceModel[] = selectExecutableCoreMediaModels(
    filterEnabledGatewayMediaModels(
      getXdGatewayModels(),
      coreCapability,
      readModelDisableOverrides(),
    ).filter((model) =>
      isCatalogMediaModelVisible(
        'xd',
        model.id,
        'defaultEnabled' in model ? model.defaultEnabled : undefined,
        undefined,
        kind,
      ),
    ),
    kind,
    (model) => isMediaModelExecutable(model.id, coreCapability),
  ).map((model) => {
    const provider = providers.get('xd');
    const providerName = provider?.name ?? 'Cindy AI';
    const modelName = model.name ?? model.id;
    return {
      id: encodeMediaPreference('xd', model.id),
      modelId: model.id,
      label: modelName,
      modelName,
      providerId: 'xd',
      providerName,
      group: providerName,
      ...(provider?.routing ? { routing: provider.routing } : {}),
      supportsEdit: isMediaModelExecutable(
        model.id,
        kind === 'image' ? 'image.edit' : 'video.image_to_video',
      ),
    };
  });
  const models = [...gatewayModels, ...providerModels];
  const standard = gatewayModels[0]?.id ?? providerModels[0]?.id;
  return {
    models,
    defaults: standard ? { standard, draft: standard, best: standard } : null,
  };
}

function resolveMediaPreferenceModel(
  config: CindyMediaPreferenceConfig,
  preference: string | undefined,
): CindyMediaPreferenceModel | null {
  if (!preference) return null;
  const exact = config.models.find((model) => model.id === preference);
  if (exact) return exact;
  if (decodeMediaPreference(preference)) return null;
  if (!preference.includes('/')) {
    const legacyXdMatches = config.models.filter(
      (model) =>
        model.providerId === 'xd' &&
        model.modelId.slice(model.modelId.lastIndexOf('/') + 1) === preference,
    );
    if (legacyXdMatches.length === 1) return legacyXdMatches[0]!;
  }
  return (
    config.models.find((model) => model.providerId === 'xd' && model.modelId === preference) ??
    config.models.find((model) => model.modelId === preference) ??
    null
  );
}

function resolveMediaPreferenceOrDefault(
  config: CindyMediaPreferenceConfig,
  preference: string | undefined,
): CindyMediaPreferenceModel | null {
  return (
    resolveMediaPreferenceModel(config, preference) ??
    resolveMediaPreferenceModel(config, config.defaults?.standard)
  );
}

/**
 * Art 1.12.5–1.13.2 已经走 Core media，但还不会在 prepare 时传
 * providerId。这段兼容窗口对同名模型选择一个可用来源并优先 Cindy AI；
 * 1.13.3 起插件会传完整来源，恢复全部 Provider 选择。
 */
function isProviderBlindCoreArt(ghost: InstalledGhost): boolean {
  return (
    ghost.manifest.id === 'cindy-art' &&
    supportsCindyVersion(ghost.manifest.version, '1.12.5') &&
    !supportsCindyVersion(ghost.manifest.version, '1.13.3')
  );
}

/** 旧插件无法区分同 modelId 的来源：冲突时优先 XD，否则保留第一个可用来源。 */
function collapseProviderBlindMediaModels<T extends { providerId: string }>(
  models: readonly T[],
  modelId: (model: T) => string,
): T[] {
  const grouped = new Map<string, T[]>();
  for (const model of models) {
    const id = modelId(model);
    const group = grouped.get(id) ?? [];
    group.push(model);
    grouped.set(id, group);
  }
  const selected: T[] = [];
  for (const group of grouped.values()) {
    const xd = group.find((model) => model.providerId === 'xd');
    selected.push(xd ?? group[0]!);
  }
  return selected;
}

function getGhostMediaPreferenceConfig(
  ghostId: string,
  capability: GhostMediaCapability,
): CindyMediaPreferenceConfig {
  const config = getMediaPreferenceConfig(capability);
  const ghost = getGhostManager()
    .list()
    .find((candidate) => candidate.manifest.id === ghostId);
  if (!ghost || !isProviderBlindCoreArt(ghost)) return config;
  const models = collapseProviderBlindMediaModels(config.models, (model) => model.modelId);
  const standard = models[0]?.id;
  return {
    models,
    defaults: standard ? { standard, draft: standard, best: standard } : null,
  };
}

/**
 * 插件配置页的模型目录；这里只读目录，不提供任何生成入口。Host 只按 Gateway mode
 * 切图片/视频大类并透传 modalities，具体动作支持度由插件自行解释。
 */
async function getGhostConfigurableMediaModels(
  ghostId: string,
  type: GhostMediaModelType,
): Promise<GhostMediaModelsResult> {
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost || !ghost.enabled) {
    return { ok: false, errorCode: 'NOT_AVAILABLE', message: '插件当前不可用' };
  }
  const declared = ghost.manifest.cindy?.[type] ?? [];
  if (declared.length === 0) {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: `插件未声明 Cindy ${type} 能力`,
    };
  }
  try {
    // 类型目录返回该大类所有至少有一种可执行操作的模型；具体支持动作由
    // Gateway modalities 透传给插件判断，不能把插件声明的多个动作取交集。
    // The generic media-access snapshot is Gateway-first and historically only
    // carried image-provider models. Video providers are host-owned (the video
    // registry executes them), so add their local projection explicitly and do
    // not let an unavailable Gateway snapshot hide an otherwise ready xAI list.
    const localVideoModels = type === 'video' ? listLocalProviderVideoModels(true) : [];
    const availability = await loadPluginMediaAvailability(type, localVideoModels.length, () =>
      listExecutableMediaModels([], { skipGateway: !getAppCapabilities().canUseCindyGateway, includeSharedImages: type === 'image' }),
    );
    const candidates = selectExecutableCoreMediaModels([...availability.models, ...localVideoModels], type)
      .filter((model) =>
        isCatalogMediaModelVisible(
          model.providerId,
          model.id,
          'defaultEnabled' in model ? model.defaultEnabled : undefined,
          undefined,
          type,
        ),
      );
    const models = isProviderBlindCoreArt(ghost)
      ? collapseProviderBlindMediaModels(candidates, (model) => model.id)
      : candidates;
    if (models.length === 0 && availability.unavailable.some((model) => model.retryable)) {
      return {
        ok: false,
        errorCode: 'NOT_AVAILABLE',
        message: '媒体调用说明暂时无法读取，请稍后重试',
      };
    }
    if (availability.unavailable.length > 0) {
      log.warn('plugin media catalog skipped unavailable models', {
        ghostId,
        type,
        unavailableModelCount: availability.unavailable.length,
      });
    }
    return {
      ok: true,
      type,
      models: models.map((model) => ({
        id: model.id,
        name: model.name ?? model.id,
        providerId: model.providerId,
        ...(model.modalities
          ? {
              modalities: {
                input: [...model.modalities.input],
                output: [...model.modalities.output],
              },
            }
          : {}),
      })),
      defaultModelId:
        models.find((model) => model.providerId === 'xd')?.id ?? models[0]?.id ?? null,
      defaultProviderId:
        models.find((model) => model.providerId === 'xd')?.providerId ??
        models[0]?.providerId ??
        null,
    };
  } catch (error) {
    log.warn('read plugin media model catalog failed', {
      ghostId,
      type,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, errorCode: 'NOT_AVAILABLE', message: '媒体模型目录暂不可用' };
  }
}

/**
 * 读取插件当前会用到的媒体选型。插件没有逐项媒体覆盖(2026-10 起详情页只有
 * 一个「模型」字段,只管快问快答与新建任务),这里始终返回系统默认选型;
 * 旧插件无法表达完整来源时同样按兼容规则收敛到一个可用来源。
 */
function getGhostConfiguredMediaModel(
  ghostId: string,
  capability: unknown,
): GhostCindyPreferenceResult {
  if (
    typeof capability !== 'string' ||
    !(GHOST_MEDIA_CAPABILITIES as readonly string[]).includes(capability)
  ) {
    return { ok: false, errorCode: 'INVALID_REQUEST', message: '未知的 Cindy 媒体能力' };
  }
  const mediaCapability = capability as GhostMediaCapability;
  const [type, action] = mediaCapability.split('.') as ['image' | 'video', 'generate' | 'edit'];
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost || !ghost.enabled) {
    return { ok: false, errorCode: 'NOT_AVAILABLE', message: '插件当前不可用' };
  }
  const declared = ghost.manifest.cindy?.[type] ?? [];
  if (!declared.includes(action)) {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: `插件未声明 Cindy ${mediaCapability} 能力`,
    };
  }

  const config = getGhostMediaPreferenceConfig(ghostId, mediaCapability);
  const selected = resolveMediaPreferenceOrDefault(config, undefined);
  if (!selected) {
    return {
      ok: false,
      errorCode: 'NOT_AVAILABLE',
      message: '当前没有可用的媒体模型',
    };
  }
  return {
    ok: true,
    capability: mediaCapability,
    modelId: selected.modelId,
    providerId: selected.providerId,
  };
}

/**
 * 派发前重查(PR #744 review 第二十轮):cindySlot 从白名单校验到实际下单之间隔着
 * 归属查账、参考图准备等长 await,期间该媒体模型 / 供应商可能被用户停用 —— 在
 * generateImage / editImage / 视频提交边界按**当前** override 重算启用候选再验一次,
 * 不在册即拒,这次付费请求不发出(与 scheduler 派发前重裁决同语义)。
 */
function assertMediaModelStillEnabled(
  kind: 'image' | 'video',
  model: string,
  providerId?: string,
  action: LegacyCindyMediaAction = 'generate',
): void {
  const capability: GhostMediaCapability = `${kind}.${action}`;
  const available =
    providerId && kind === 'image' && providerId !== 'xd'
      ? getMediaPreferenceConfig(capability).models.some(
          (candidate) => candidate.providerId === providerId && candidate.modelId === model,
        )
      : getCatalogMediaConfig(kind, action, providerId).models.some(
          (candidate) =>
            candidate.id === model && (!providerId || candidate.providerId === providerId),
        );
  if (!available) {
    throw new Error(
      kind === 'image'
        ? '图像模型不可用(可能已停用或来源凭证未就绪),本次生成已取消'
        : '视频模型不可用(可能已停用或来源凭证未就绪),本次生成已取消',
    );
  }
}

/**
 * 把图片通道的底层报错翻译成用户可行动的话术(意识交卷失败时 AI 会原样
 * 转述给用户,裸网关英文错误没人看得懂)。
 */
function humanizeImageChannelError(err: unknown): never {
  const raw = err instanceof Error ? err.message : String(err);
  if (/api key not found/i.test(raw)) {
    throw new Error('图像能力不可用:尚未获得模型额度,请先在「设置 → 账号」登录飞书后重试');
  }
  throw err instanceof Error ? err : new Error(raw);
}

/** 参考图扩展名 → data URI 的 mime(视频 provider 收 base64 data URI)。 */
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** 磁盘图片 → base64 data URI(edit_video 参考图注入用;意识只经手指纹,路径在主机侧)。 */
async function readImageFileAsDataUri(absPath: string): Promise<string> {
  const mime = IMAGE_MIME_BY_EXT[path.extname(absPath).toLowerCase()];
  if (!mime) throw new Error(`参考图格式不支持:${path.extname(absPath) || '(无扩展名)'}`);
  const bytes = await fs.promises.readFile(absPath);
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

/**
 * 某视频型号的画面参数支持集(cindySlot 按型号二次校验用)。registry 缺席
 * 或 alias 查无 → null,cindySlot 据此跳过按型号校验(值仍会被执行器兜底拦下)。
 */
function getGhostVideoCapabilities(
  model: string,
  providerId?: string,
): CindyVideoCapabilities | null {
  try {
    if (providerId) {
      const available = getMediaPreferenceConfig('video.generate').models.some(
        (candidate) => candidate.providerId === providerId && candidate.modelId === model,
      );
      if (!available) return null;
    }
    const registry = getVideoProviderRegistry();
    if (!registry || !registry.hasAny()) return null;
    if (providerId && !registry.hasAlias(model, providerId)) return null;
    const caps = registry.resolveByAlias(model).provider.capabilities;
    return {
      durations: caps.supportedDurations,
      resolutions: caps.supportedResolutions,
      ratios: caps.supportedRatios,
      fps: caps.supportedFps,
      maxImagesByRefMode: caps.maxImagesByRefMode,
      supportsAudio: caps.supportsAudio,
    };
  } catch {
    return null;
  }
}

/** 图像 provider 的型号级编辑上限；slot 用它在文件 IO / 凭证读取前早拒。 */
function getGhostImageCapabilities(
  model: string,
  providerId?: string,
): CindyImageCapabilities | null {
  try {
    if (providerId === 'xd') return {};
    return {
      maxEditImages: resolveImageChannelForModel(model, 'edit', providerId).maxEditImages,
    };
  } catch {
    return null;
  }
}

/**
 * 原生图片来源的执行适配器。XD 请求按 Server Guide 由 Core 发送，
 * 不再为旧插件单独注册固定 OpenAI 图片通道。
 */
const registeredCodexImageAccounts = new Set<string>();
const registeredByokImageAccounts = new Set<string>();
const registeredCustomImageAccounts = new Set<string>();
let imageChannelRegistrySingleton: ImageChannelRegistry | null = null;
function getImageChannelRegistry(): ImageChannelRegistry {
  if (!imageChannelRegistrySingleton) {
    const registry = new ImageChannelRegistry();
    const readXaiApiImageKey = (): string | null => {
      // 图片凭证只取路由命中官方 api.x.ai 端点的 runtime:代理 runtime 的密钥
      // 不得发往官方图片端点(避免 401/403 与凭证披露,见 PR #3875 review)。
      const provider = getActiveCatalog().providers.find(
        (candidate) => candidate.id === XAI_API_CUSTOM_PROVIDER_ID,
      );
      for (const agent of xaiApiOfficialRuntimeAgents(provider)) {
        const value = readCustomProviderKey(XAI_API_CUSTOM_PROVIDER_ID, agent)?.trim();
        if (value) return value;
      }
      return null;
    };
    const hasXaiApiImageKey = (): boolean =>
      getActiveCatalog().providers.some((provider) => provider.id === XAI_API_CUSTOM_PROVIDER_ID) &&
      readXaiApiImageKey() !== null;
    registry.register(
      'xai-api',
      createXaiImageChannel({
        hasApiKey: hasXaiApiImageKey,
        getApiKey: readXaiApiImageKey,
        hasOAuthLogin: () => false,
        getCredentialGeneration: () => 0,
        getOwnerScopeKey: () => activeOwnerScopeKey(),
        isOwnerBoundaryPending: () => isGhostBoundaryPending(),
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, 'xai-api'),
      }),
    );
    registry.register(
      'xai',
      createXaiImageChannel({
        hasOAuthLogin: () => hasGrokOAuthLogin(),
        getAccessToken: () => getGrokAccessToken(),
        getCredentialGeneration: () => getGrokOAuthCredentialGeneration(),
        getOwnerScopeKey: () => activeOwnerScopeKey(),
        isOwnerBoundaryPending: () => isGhostBoundaryPending(),
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', model),
        onAuthRejected: (failure) => invalidateXaiBridgeAuth(failure),
      }),
    );
    // Gemini(BYO API key,generateContent wire):ready = key 已配置。停用轴
    // 派发前重查经 beforeDispatch 注入(与 xd 通道的 cindyProxyMedia beforeDispatch
    // 同语义 —— xd 的挂在网关客户端装配处,gemini 的挂在这里)。
    registry.register(
      'gemini',
      createGeminiImageChannel({
        credentialScope: () => {
          const id = geminiImageConnectionId();
          return JSON.stringify([activeOwnerScopeKey(), id, id && getProviderRouteCredentialRevision(id)]);
        },
        getApiKey: () => resolveGeminiImageKey(
          geminiImageConnectionId(),
          id => isProviderRouteMutationInProgress(id) || isProviderDisabled(readModelDisableOverrides(), id) ? undefined
            : getActiveCatalog().providers.find(provider => provider.id === id),
          readCustomProviderKey,
          () => getProviderSecretStore().get('gemini'),
        ),
        // googleapis 境外端点经 outboundFetch 吃系统代理:main 的裸 fetch 不读系统
        // 代理设置,代理软件非 TUN 模式下会直连失败(xd 网关域名境内直连,不注)。
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: model => {
          assertMediaModelStillEnabled('image', model);
          const id = geminiImageConnectionId();
          if (!id) return;
          const agent = geminiImageAgent(getActiveCatalog().providers.find(provider => provider.id === id));
          return getCustomProvider(id).then(config => {
            if (!savedGeminiRouteMatches(config, agent)) throw new Error('Gemini API 连接已变更，请重新选择连接');
            assertMediaModelStillEnabled('image', model);
          });
        },
      }),
    );
    // OpenAI public Images API(BYO 平台 key):与 xd 网关同 wire,整个客户端复用,
    // 只换 baseUrl/品牌话术/凭证读取。ChatGPT/Codex 订阅走下方独立的 hosted-tool
    // 通道;目录 id 带 openai/ 前缀,public API 适配层剥前缀。
    const openaiImagesClient = createGatewayImageClient({
      getApiKey: () => getProviderSecretStore().get('openai-images'),
      logger: log,
      // 境外端点吃系统代理(outboundFetch):main 的裸 fetch 不读系统代理设置,
      // 代理软件非 TUN 模式下会直连失败(2026-07 review;xd 网关通道不注 ——
      // 网关域名境内直连,与现状一致)。
      fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
      proxy: {
        baseUrl: 'https://api.openai.com',
        generatePath: '/v1/images/generations',
        editPath: '/v1/images/edits',
      },
      brandLabel: 'OpenAI',
      missingKeyMessage: 'OpenAI 图像 API key 未配置,请到「设置 → 模型供应商 → OpenAI」填入后重试',
      beforeDispatch: (model) => assertMediaModelStillEnabled('image', `openai/${model}`, 'openai'),
    });
    const stripOpenaiPrefix = (id: string) =>
      id.startsWith('openai/') ? id.slice('openai/'.length) : id;
    const hasOpenaiPlatformKey = () =>
      (getProviderSecretStore().get('openai-images')?.trim() ?? '') !== '';
    const codexImagesClient = createCodexImageChannel({
      hasOAuthLogin: hasCodexOAuthLoginReadOnly,
      getAuth: () => getCodexImageAuthBinding().getAuth(),
      onAuthFailure: async (failure) => {
        await getCodexImageAuthBinding().onAuthFailure(failure);
      },
      fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
      beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, 'openai'),
    });
    registry.register('openai', {
      imageProtocol: 'openai',
      // 用户明确配置 Platform key 时优先走确定性的 public Images API；否则复用
      // 已连接的 ChatGPT/Codex 订阅 OAuth hosted tool，不要求再付一份 API 费。
      ready: () => hasOpenaiPlatformKey() || codexImagesClient.ready(),
      generateImage: (params) =>
        hasOpenaiPlatformKey()
          ? openaiImagesClient.generateImage(
              {
                model: stripOpenaiPrefix(params.model),
                prompt: params.prompt,
                ...normalizeImageParameters('openai', params.model, params),
              },
              params.signal,
            )
          : codexImagesClient.generateImage(params),
      editImage: (params) =>
        hasOpenaiPlatformKey()
          ? openaiImagesClient.editImage(
              {
                model: stripOpenaiPrefix(params.model),
                prompt: params.prompt,
                imagePaths: params.imagePaths,
                ...normalizeImageParameters('openai', params.model, params),
              },
              params.signal,
            )
          : codexImagesClient.editImage(params),
    });
    imageChannelRegistrySingleton = registry;
  }
  const imageProviders = getActiveCatalog().providers;
  pruneDynamicImageChannels(
    imageChannelRegistrySingleton,
    imageProviders,
    registeredCodexImageAccounts,
    registeredByokImageAccounts,
    registeredCustomImageAccounts,
  );
  for (const provider of imageProviders) {
    if (!codexImageAccountKind(provider) || registeredCodexImageAccounts.has(provider.id)) continue;
    const providerId = provider.id;
    imageChannelRegistrySingleton.register(
      providerId,
      createAccountCodexImageChannel(providerId, () => getActiveCatalog().providers.find(p => p.id === providerId), {
        fetchImplementation: outboundFetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, providerId),
      }),
    );
    registeredCodexImageAccounts.add(providerId);
  }
  // Organization BYOK image models get their own channel. Do not reuse xd /
  // openai / gemini / xai: those stay personal or gateway routes. Chat-only
  // BYOK is skipped until the catalog grows imageModels. Closures read the
  // live member key and inference origin so rotate/logout flip ready().
  registerByokImageChannels(
    imageChannelRegistrySingleton,
    imageProviders,
    registeredByokImageAccounts,
    (provider) => {
      const providerId = provider.id;
      return createByokImageChannel({
        brandLabel: provider.name,
        getApiKey: () => readByokCredential(providerId, 'image'),
        getBaseUrl: () => readByokInferenceBase(providerId),
        getSupportsEdit: () => {
          const current = getActiveCatalog().providers.find(
            (candidate) => candidate.id === providerId,
          );
          return (current?.imageModels ?? []).some(
            (model) => model.modalities?.input.includes('image') === true,
          );
        },
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: (model) => assertMediaModelStillEnabled('image', model, providerId),
        logger: log,
      });
    },
  );
  registerCustomImageChannels(
    imageChannelRegistrySingleton,
    imageProviders,
    registeredCustomImageAccounts,
    (providerId) => createCustomImageChannel({
      getProvider: () => getActiveCatalog().providers.find(provider => provider.id === providerId),
      readApiKey: agent => readCustomProviderKey(providerId, agent),
      getOwnerScopeKey: activeOwnerScopeKey,
      isOwnerBoundaryPending: isGhostBoundaryPending,
      fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
      beforeDispatch: model => assertMediaModelStillEnabled('image', model, providerId),
      logger: log,
    }),
  );
  return imageChannelRegistrySingleton;
}

/**
 * 按解析出的模型定位归属来源并取执行通道。归属 = 白名单条目的 providerId
 * (cindyMediaCatalog first-wins 定格);白名单查无该模型时视同已停用
 * (assertMediaModelStillEnabled 同窗口语义)。
 */
function resolveImageChannelForModel(
  model: string,
  operation: 'generate' | 'edit' = 'generate',
  providerId?: string,
) {
  if (providerId) {
    const capability: MediaCapability = operation === 'edit' ? 'image.edit' : 'image.generate';
    const exact = getMediaPreferenceConfig(capability).models.find(
      (candidate) => candidate.providerId === providerId && candidate.modelId === model,
    );
    if (!exact) throw new Error('图像模型或来源不可用,本次生成已取消');
    if (operation === 'edit' && !exact.supportsEdit) {
      throw new Error(`图像来源 ${providerId} 不支持图像编辑,请在设置中选择支持编辑的来源`);
    }
    return getImageChannelRegistry().resolve(providerId, model);
  }
  const entry = getCatalogMediaConfig('image').models.find((m) => m.id === model);
  if (!entry) {
    const slash = model.indexOf('/');
    if (slash > 0) getImageChannelRegistry().resolve(model.slice(0, slash));
    throw new Error('图像模型不可用,本次生成已取消');
  }
  if (operation === 'edit' && !entry.supportsEdit) {
    throw new Error(`图像来源 ${entry.providerId} 不支持图像编辑,请在设置中选择支持编辑的来源`);
  }
  return getImageChannelRegistry().resolve(entry.providerId, model);
}

function customMediaAgents(provider: Provider, model: ProviderMediaModel, respectDisplaySwitch: boolean, capabilities: readonly MediaCapability[] = []): AgentKind[] {
  return declaredCustomMediaAgents(provider, model, capabilities).filter(agent => !respectDisplaySwitch ||
    isCatalogMediaModelVisible(provider.id, model.id, provider.models[agent]?.find(member => member.id === model.id && member.mode === model.mode)?.defaultEnabled, agent, model.mode === 'video_generation' ? 'video' : 'image'));
}

function listLocalProviderMediaModels(respectDisplaySwitch = false, capabilities: readonly MediaCapability[] = []) {
  const access = readModelDisableOverrides();
  return getActiveCatalog().providers.flatMap((provider) => {
    if (!provider.imageModels?.length || provider.id === 'xd' || isProviderDisabled(access, provider.id)) {
      return [];
    }
    const guideDriven = provider.source === 'user' && !provider.auth.native && ['apiKey', 'none'].includes(provider.auth.method);
    const channel = getImageChannelRegistry().readyChannel(provider.id);
    if (!guideDriven && !channel) return [];
    return provider.imageModels.flatMap((model) => {
      if (isModelDisabled(access, provider.id, model.id)) return [];
      const sourceAgents = guideDriven ? customMediaAgents(provider, model, respectDisplaySwitch, capabilities) : [];
      if (guideDriven && !sourceAgents.length) return [];
      const modelReady = channel !== undefined && channel.isModelReady?.(model.id) !== false;
      if (
        (!guideDriven && !modelReady) ||
        (respectDisplaySwitch && !guideDriven &&
          !isCatalogMediaModelVisible(provider.id, model.id, model.defaultEnabled, undefined, 'image'))
      ) {
        return [];
      }
      const supportsEdit = guideDriven ? sourceAgents.some(agent => provider.models[agent]?.find(candidate => candidate.id === model.id)?.modalities?.input.includes('image')) : channel?.supportsEdit !== false;
      // Legacy/provider catalogs may only carry id/name. The channel registry is
      // the executable capability source in that case: every registered image
      // channel accepts text generation, and editable channels additionally
      // accept an image input. Without this normalization, xAI's valid image
      // models are visible in Settings but disappear from Art's media catalog.
      const modalities = guideDriven ? {
        input: [...new Set(sourceAgents.flatMap(agent => provider.models[agent]?.find(candidate => candidate.id === model.id)?.modalities?.input ?? ['text']))],
        output: ['image'],
      } : model.modalities ?? {
        input: supportsEdit ? ['text', 'image'] : ['text'],
        output: ['image'],
      };
      if (!modalities.output.includes('image')) return [];
      const input = supportsEdit
        ? [...modalities.input]
        : modalities.input.filter((modality) => modality !== 'image');
      return [
        {
          id: model.id,
          name: model.name,
          providerId: provider.id,
          mode: 'image_generation' as const,
          ...(guideDriven ? { guideDriven, sourceAgent: model.sourceAgent && sourceAgents.includes(model.sourceAgent) ? model.sourceAgent : sourceAgents.length === 1 ? sourceAgents[0] : undefined, sourceAgents } : {}),
          imageProtocol: modelReady ? channel.imageProtocol : undefined,
          modalities: { input, output: [...modalities.output] },
          ...(model.officialDocs ? { officialDocs: model.officialDocs } : {}),
        },
      ];
    });
  });
}

/**
 * Video models are executed by the host video registry rather than the image
 * provider runtime. Keep their catalog projection beside the image projection
 * so Art can read the same provider-owned models that Settings displays.
 */
function listLocalProviderVideoModels(respectDisplaySwitch = false, capabilities: readonly MediaCapability[] = []): ProviderMediaRuntimeModel[] {
  const access = readModelDisableOverrides();
  const registry = getVideoProviderRegistry();
  return getActiveCatalog().providers.flatMap((provider) => {
    if (
      provider.id === 'xd' ||
      isProviderDisabled(access, provider.id) ||
      (!isVideoCatalogProviderReady(provider.id) &&
        !(provider.source === 'user' && !provider.auth.native && ['apiKey', 'none'].includes(provider.auth.method)))
    ) {
      return [];
    }
    return (provider.videoModels ?? []).flatMap((model) => {
      const guideDriven = provider.source === 'user' && !provider.auth.native && ['apiKey', 'none'].includes(provider.auth.method);
      const sourceAgents = guideDriven ? customMediaAgents(provider, model, respectDisplaySwitch, capabilities) : [];
      if (
        (guideDriven && !sourceAgents.length) ||
        isModelDisabled(access, provider.id, model.id) ||
        (!guideDriven && (isCustomVideoProvider(provider)
          ? !resolveCustomVideoConnection(provider.id, model.id)
          : !registry?.hasAlias(model.id, provider.id))) ||
        (respectDisplaySwitch && !guideDriven &&
          !isCatalogMediaModelVisible(provider.id, model.id, model.defaultEnabled, undefined, 'video'))
      ) {
        return [];
      }
      const modalities = guideDriven ? {
        input: [...new Set(sourceAgents.flatMap(agent => provider.models[agent]?.find(candidate => candidate.id === model.id)?.modalities?.input ?? ['text']))],
        output: ['video'],
      } : model.modalities ?? {
        input: ['text', 'image'],
        output: ['video'],
      };
      if (!modalities.output.includes('video')) return [];
      return [
        {
          id: model.id,
          name: model.name,
          providerId: provider.id,
          mode: 'video_generation' as const,
          ...(guideDriven ? { guideDriven, sourceAgent: model.sourceAgent && sourceAgents.includes(model.sourceAgent) ? model.sourceAgent : sourceAgents.length === 1 ? sourceAgents[0] : undefined, sourceAgents } : {}),
          ...(isCustomVideoProvider(provider) && model.sourceAgent
            ? { videoProtocol: provider.routing[model.sourceAgent]?.videoApi }
            : provider.id === 'xai' ? { videoProtocol: 'xai-videos' as const } : {}),
          modalities: { input: [...modalities.input], output: [...modalities.output] },
          ...(model.officialDocs ? { officialDocs: model.officialDocs } : {}),
        },
      ];
    });
  });
}

async function resolveNativeVideoConnection(providerId: string, modelId: string): Promise<ProviderVideoConnection | null> {
  const registry = getVideoProviderRegistry();
  if (providerId !== 'xai' || !registry?.hasAlias(modelId, providerId) || !isVideoCatalogProviderReady(providerId)) return null;
  const owner = activeOwnerScopeKey();
  const generation = getGrokOAuthCredentialGeneration();
  const assertCurrent = () => {
    if (isGhostBoundaryPending() || activeOwnerScopeKey() !== owner ||
        getGrokOAuthCredentialGeneration() !== generation || !hasGrokOAuthLogin()) {
      throw new Error('视频来源或账号已改变，本次操作已停止；不要重新生成');
    }
  };
  let token = await getGrokAccessToken();
  assertCurrent();
  const headers = { Authorization: `Bearer ${token}` };
  return {
    baseUrl: 'https://api.x.ai/v1', headers,
    revision: createHash('sha256').update(JSON.stringify([providerId, modelId, owner, generation])).digest('hex'),
    requestModelId: registry.resolveByAlias(modelId).internalModel,
    assertCurrent,
    onAuthRejected: async failure => {
      const failedAccessToken = token;
      await invalidateXaiBridgeAuth({ ...failure, failedAccessToken });
      assertCurrent();
      token = await getGrokAccessToken();
      assertCurrent();
      headers.Authorization = `Bearer ${token}`;
      return token !== failedAccessToken;
    },
  };
}

function resolveCustomVideoConnection(providerId: string, modelId: string, agent?: AgentKind): ProviderVideoConnection | null {
  const options = {
    getProvider: () => getActiveCatalog().providers.find(provider => provider.id === providerId),
    readApiKey: (agent: AgentKind) => readCustomProviderKey(providerId, agent),
    isOwnerBoundaryPending: () => isGhostBoundaryPending(),
  };
  const selection = agent ? { agent } : undefined;
  const binding = resolveCustomMediaConnection(options, modelId, 'video', selection);
  if (!binding) return null;
  const owner = activeOwnerScopeKey();
  const revision = videoConnectionRevision(providerId, modelId, binding);
  return {
    baseUrl: binding.baseUrl,
    headers: binding.headers,
    revision,
    assertCurrent: () => {
      const current = resolveCustomMediaConnection(options, modelId, 'video', selection);
      if (isGhostBoundaryPending() || owner !== activeOwnerScopeKey() || !current ||
          revision !== videoConnectionRevision(providerId, modelId, current)) {
        throw new Error('视频连接或账号已改变，本次操作已停止；请恢复原连接后查询原任务');
      }
    },
  };
}

configureProviderMediaRuntime({
  async generateSharedSubscriptionImage(request, assertAllowed, signal) {
    const { providerId, model, prompt, size, aspectRatio, quality, resolution, nativeParameters } = request;
    const beforeDispatch = () => {
      assertAllowed();
      const provider = getActiveCatalog().providers.find(candidate => candidate.id === providerId);
      if (!provider || !canShareSubscriptionImage(provider, model)
        || !listLocalProviderMediaModels(false, ['image.generate']).some(candidate =>
          candidate.providerId === providerId && candidate.id === model)) {
        throw new Error('SHARED_IMAGE_UNAVAILABLE');
      }
    };
    beforeDispatch();
    const remoteAuth = await getCodexImageAuthBinding().acquireAuth?.(providerId, model, true);
    if (!remoteAuth) throw new Error('SHARED_IMAGE_UNAVAILABLE');
    try {
      const channel = createCodexImageChannel({
        providerId,
        hasOAuthLogin: () => true,
        getAuth: remoteAuth.getAuth,
        onAuthFailure: async failure => { await remoteAuth.onAuthFailure(failure); },
        fetchImplementation: ((url, init) => outboundFetch(url as string, init)) as typeof fetch,
        beforeDispatch: () => { beforeDispatch(); remoteAuth.assertDispatchable(); },
      });
      return decodeImageResponse(await channel.generateImage({ model, prompt, size, aspectRatio, quality, resolution, nativeParameters, signal }));
    } finally {
      remoteAuth.release();
    }
  },
  guideTarget: target => mediaGuideTarget(getActiveCatalog().providers.find(provider => provider.id === target.providerId), target),
  guideProtocol: target => {
    const provider = getActiveCatalog().providers.find(provider => provider.id === target.providerId);
    if (provider && isCustomMediaGuideProvider(provider)) return customMediaGuideProtocol(provider, target.modelId, target.agent);
    return customMediaGuideProtocol(provider, target.modelId, target.agent) ??
      (provider?.imageModels?.some(model => model.id === target.modelId)
        ? getImageChannelRegistry().protocolForProvider(target.providerId)
        : target.providerId === 'xai' ? 'xai-videos' : undefined);
  },
  resolveHttpConnection: (providerId, modelId, capability, agent) => {
    const kind = capability.startsWith('image.') ? 'image' : 'video';
    const options = {
      getProvider: () => getActiveCatalog().providers.find(provider => provider.id === providerId),
      readApiKey: (runtime: AgentKind) => readCustomProviderKey(providerId, runtime),
      isOwnerBoundaryPending: () => isGhostBoundaryPending(),
    };
    const declaration = options.getProvider()?.models[agent]?.find(model => model.id === modelId);
    if (!declaration || !supportsMediaCapability(declaration.modalities ?? { input: ['text'], output: [kind] }, capability)) return null;
    const binding = resolveCustomMediaConnection(options, modelId, kind, { guideDriven: true, agent });
    if (!binding) return null;
    const owner = activeOwnerScopeKey();
    const revision = videoConnectionRevision(providerId, modelId, binding);
    return { baseUrl: binding.baseUrl, headers: binding.headers, revision, imageProtocol: binding.imageProtocol,
      assertCurrent: () => {
        const current = resolveCustomMediaConnection(options, modelId, kind, { guideDriven: true, agent });
        if (isGhostBoundaryPending() || owner !== activeOwnerScopeKey() || !current ||
            revision !== videoConnectionRevision(providerId, modelId, current)) throw new Error('媒体连接或账号已改变，请恢复原连接后查询原任务；不要重新生成');
      },
    };
  },
  guideScope: target => {
    const provider = getActiveCatalog().providers.find(provider => provider.id === target.providerId);
    return mediaGuideScope(provider, target);
  },
  resolveVideoConnection: (providerId, modelId, agent) => providerId === 'xai'
    ? resolveNativeVideoConnection(providerId, modelId)
    : resolveCustomVideoConnection(providerId, modelId, agent),
  listModels: capabilities => listLocalProviderMediaModels(true, capabilities),
  listVideoModels: capabilities => listLocalProviderVideoModels(true, capabilities),
  listExecutableModels: () => listLocalProviderMediaModels(false),
  listExecutableVideoModels: () => listLocalProviderVideoModels(false),
  invoke: async (request) => {
    if (request.capability !== 'image.generate' && request.capability !== 'image.edit') {
      throw new Error('当前第三方 Provider 执行通道不支持该媒体能力');
    }
    const operation = request.capability === 'image.edit' ? 'edit' : 'generate';
    const channel = resolveImageChannelForModel(request.modelId, operation, request.providerId);
    if (
      operation === 'edit' &&
      channel.maxEditImages !== undefined &&
      request.imagePaths.length > channel.maxEditImages
    ) {
      throw new Error(`当前图像来源最多支持 ${channel.maxEditImages} 张参考图`);
    }
    const response =
      operation === 'edit'
        ? await channel.editImage({
            model: request.modelId,
            prompt: request.prompt,
            imagePaths: request.imagePaths,
            ...normalizeImageParameters(channel.imageProtocol, request.modelId, request),
            signal: request.signal,
          })
        : await channel.generateImage({
            model: request.modelId,
            prompt: request.prompt,
            ...normalizeImageParameters(channel.imageProtocol, request.modelId, request),
            signal: request.signal,
          });
    const first = response.data[0];
    if (!first?.b64_json && first?.url) return { url: first.url };
    return decodeImageResponse(response);
  },
});

/**
 * 插件详情「模型」字段(与插件新建任务共用 pluginTaskPrefsStore)→ 快问快答的
 * 供应商×agent×模型。每单现读;未选 = null = 跟随身份卡声明/系统辅助模型链。
 * 选的是其他电脑或分享来的模型时同样返回 null:快问快答是本机直发的一次性请求,
 * 跑不到那台电脑上,也绝不借本机同名供应商执行计费。
 */
function getPluginOneshotModelSelection(
  ghostId: string,
): { providerId?: string; agentKind: AgentKind; model: string } | null {
  const config = getPluginTaskDefaults(ghostId) ?? {};
  if (config.modelGroup) {
    for (const candidate of localRouteCandidatesInPickOrder(config.modelGroup)) {
      if (candidate.agentKind === 'pi') {
        const resolved = resolveOneshotCatalogModel(
          getActiveCatalog(),
          readModelDisableOverrides(),
          candidate.model,
          [candidate.providerId, ...readProviderOrder()],
          hasOneshotProviderCredential,
        );
        if (resolved && resolved.providerId === candidate.providerId) return resolved;
        continue;
      }
      return {
        agentKind: candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind,
        model: candidate.model,
        providerId: candidate.providerId,
      };
    }
  }
  // 插件引擎任务与远程任务一样不用于本机一次性快问快答：快问快答回落系统辅助模型链。
  if (config.agentKind === 'acp') return null;
  if (!config.model || config.agentDeviceId) return null;
  if (!config.agentKind || config.agentKind === 'pi') {
    // 两种情况按目录解析一条快问快答可路由的 供应商×agent×模型:
    // - 手改文件只写了 model;
    // - 用户给插件选的是 Pi 路线(快问快答只有 codex / claude-code 通道):同一
    //   供应商×模型换成可用通道执行。
    // 用户显式选了供应商时钉死该供应商:解析结果落到别家(该供应商不可用/无通道)
    // 一律不采用,绝不换另一家同名模型执行计费。解析不到或不一致都按用户显式选择
    // 原样返回(执行侧推断不出即如实失败),不悄悄换回系统链。
    const resolved = resolveOneshotCatalogModel(
      getActiveCatalog(),
      readModelDisableOverrides(),
      config.model,
      config.providerId ? [config.providerId, ...readProviderOrder()] : readProviderOrder(),
      hasOneshotProviderCredential,
    );
    if (resolved && (!config.providerId || resolved.providerId === config.providerId)) return resolved;
  }
  return {
    agentKind: config.agentKind === 'cc' ? 'claude-code' : (config.agentKind ?? 'codex'),
    model: config.model,
    ...(config.providerId ? { providerId: config.providerId } : {}),
  };
}

/**
 * Plugin media and storage use the same process-local AppSession owner
 * boundary as the rest of the owner-scoped runtime.
 */
function isGhostBoundaryPending(): boolean {
  return isAppSessionBoundaryPending();
}

export function getGhostCindySlot(): GhostCindySlot {
  if (!cindySlotSingleton) {
    cindySlotSingleton = new GhostCindySlot({
      getGhost: findGhostForInstanceId,
      getOwnerScopeKey: () => activeOwnerScopeKey(),
      isOwnerBoundaryPending: () => isGhostBoundaryPending(),
      dispatchMediaRequest: createPluginMediaRequester({
        getConnection: () => resolveGatewayConnection('xd'),
        allowsModel: (model, operation) => {
          const models = getXdGatewayModels();
          const access = readModelDisableOverrides();
          if (operation === 'audio.speech' || operation === 'audio.transcribe') {
            const mode = operation === 'audio.speech' ? 'audio_speech' : 'audio_transcription';
            const audioModels = models.filter(candidate => candidate.mode === mode);
            return !isProviderDisabled(access, 'xd')
              && audioModels.some(candidate => candidate.id === model && candidate.availability === 'available')
              && !isModelDisabledWithUniqueLegacyBasename(access, 'xd', model, audioModels.map(candidate => candidate.id));
          }
          const kind = operation === 'image.generate' ? 'image' : 'video';
          const capability = kind === 'image' ? 'image.generate' : 'video.generate';
          return filterEnabledGatewayMediaModels(models, capability, access).some(candidate =>
            candidate.id === model && isCatalogMediaModelVisible('xd', model, candidate.defaultEnabled, undefined, kind));
        },
        getGuide: model => fetchMediaInvocationGuide(model),
        prepareBilling: async input => (await import('../usage/gatewayMediaBilling.js')).prepareGatewayMediaBilling(input),
        send: outboundFetch,
      }),
      // 旧协议只适配参数/结果；付费提交、轮询和入仓全部复用 Core。
      evaluate: (...args) => callEvaluate(...args),
      readEvaluationImage: (...args) => readEvaluationImageFile(...args),
      invokeMedia: async ({ imagePaths, imageRefs, sessionId, assertCurrent, ...request }) => {
        assertCurrent();
        const maker = sessionId ? (await import('../maker-host/index.js')).getMakerIfReady() : undefined;
        assertCurrent();
        const session = sessionId ? maker?.getSession(sessionId) : undefined;
        const turnGeneration = session?.getTurnGeneration();
        const video = request.kind.endsWith('video');
        assertMediaModelStillEnabled(video ? 'video' : 'image', request.model,
          request.providerId, request.kind.startsWith('edit_') ? 'edit' : 'generate');
        const images = video
          ? await readRefImagesWithinBudget(imagePaths, readImageFileAsDataUri, request.refMode ?? 'first_and_last_frame')
          : imageRefs;
        assertCurrent();
        const source = video ? getVideoProviderRegistry()?.resolveByAlias(request.model) : undefined;
        const defaults = source ? { ...source.provider.capabilities.defaults,
          audioDefault: source.provider.capabilities.audioDefault } : undefined;
        const input = { ...request, ...(images.length ? { images } : {}),
          ...(defaults ? { videoDefaults: defaults } : {}) };
        let response: unknown;
        const downloadContext = session ? createMediaDownloadContext(session, () =>
          maker?.getSession(session.id) === session && session.getTurnGeneration() === turnGeneration) : undefined;
        const result = await invokeLegacyMedia(input, {
          callCore: (operation, context) => callCindyMedia(operation, context, sessionId, value => { response = value; }),
          downloadContext,
          assertCurrent, timeoutMs: (source ? source.expectedSeconds * 3 : 600) * 1000,
        }).catch(humanizeImageChannelError).finally(() => downloadContext?.dispose?.());
        assertCurrent();
        const parsed = blobStore.parseBlobUrl(result.url);
        if (!parsed) throw new Error('Core 媒体结果地址不合法');
        const info = await ledger.getBlobInfo(parsed.hash, getDbClient().drizzle);
        assertCurrent();
        if (!info || info.ext !== parsed.ext) throw new Error('Core 媒体结果缺少入仓记录');
        const dims = video ? null : probeImageSize(await fs.promises.readFile(blobStore.resolveSafe(result.url).absPath));
        assertCurrent();
        return { url: result.url, hash: parsed.hash, ...info, ...(dims ?? {}),
          ...(defaults ? { videoParams: legacyVideoReceipt(input, defaults, response) } : {}) };
      },
      // 画面参数按型号二次校验的数据源(registry capabilities)。
      imageCapabilities: getGhostImageCapabilities,
      videoCapabilities: getGhostVideoCapabilities,
      // 插件详情「模型」字段(与插件新建任务共用 pluginTaskPrefsStore);每单现读,
      // 未选 = null = 跟随身份卡声明/系统辅助模型链,辅助模型改动后自动跟随。
      getOneshotModelSelection: getPluginOneshotModelSelection,
      getImageConfig: getCatalogImageConfig,
      getVideoConfig: getCatalogVideoConfig,
      getEmbedConfig: getCatalogEmbedConfig,
      // 文本转向量(embed.text):走主机统一 embedding 通道(与聊天历史语义检索
      // 同一条付费链路)。只生成不存储 —— embedSync 明确不入队、不写 vec 表,
      // 向量原样返回给意识自己保管。
      //
      // 动态 import 同 oneshotText,且**只对 embedding-host 一家**:它的传递依赖会
      // 拽起 localDb → runtime-configs,静态引入会让所有 import 本模块的单测炸在
      // electron mock 上(PR #1707 review 实测:collabSendOutcome.test.ts 报
      // app.getAppPath is not a function)。@cindy/embedding-client 是零运行依赖的
      // 纯包,已改为顶层静态 import,不必陪着动态化。
      embedText: async ({ texts, model, inputType, dimensions, timeoutMs }) => {
        // ensureEmbeddingServiceForPluginVector 而不是 getEmbeddingService:host 的启停
        // 不归「聊天嵌入」开关独占 —— 那个开关关着时 host 不启动,直接取 service 必抛
        // not-started,已授权的 embed_text 全变 INTERNAL(PR #1707 review)。这里打标
        // 成"插件向量 consumer 在用"并按需懒启动。
        const { ensureEmbeddingServiceForPluginVector } =
          await import('../embedding-host/index.js');
        // 白名单已在 slot 层校验过,这里是纵深防御:目录里出现了 embedding catalog
        // 不认识的 id(两边不同步)时早失败,而不是把不认识的 id 发去网关。
        if (!isKnownEmbeddingModel(model)) {
          throw new Error(`未知的向量模型 ${model}(不在 embedding catalog 内)`);
        }
        const res = await ensureEmbeddingServiceForPluginVector().embedSync(texts, {
          modelId: model,
          ...(inputType !== undefined ? { inputType } : {}),
          ...(dimensions !== undefined ? { dimensions } : {}),
          // slot 层给的时间预算必须原样递到 client —— 中间任何一层吞掉它,
          // 插件那侧就又变成"网关不返数据即永久挂住一格在途额度"。
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return { embeddings: res.embeddings, modelUsed: res.modelUsed };
      },
      // 上下文化嵌入(voyage-context-* 索引侧):同上,只是 input 按文档分组。
      embedDocuments: async ({ documents, model, inputType, dimensions, timeoutMs }) => {
        const { ensureEmbeddingServiceForPluginVector } =
          await import('../embedding-host/index.js');
        if (!isKnownEmbeddingModel(model)) {
          throw new Error(`未知的向量模型 ${model}(不在 embedding catalog 内)`);
        }
        const res = await ensureEmbeddingServiceForPluginVector().embedDocumentsSync(documents, {
          modelId: model,
          ...(inputType !== undefined ? { inputType } : {}),
          ...(dimensions !== undefined ? { dimensions } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        return { embeddings: res.embeddings, modelUsed: res.modelUsed };
      },
      // 在途并发上限:用户级隐藏配置(ghost-cindy-prefs.json 的 inflightLimits),
      // 缺省 null = 不限并发;每单现读,改配置即生效。
      getInflightLimit: (ghostId) => readGhostCindyInflightLimit(ghostId),
      // Web Search:固定走主机托管的 LiteLLM /v1/messages。endpoint/key 与
      // model-access 下发值同源，模型别名和 Claude 原生 Web Search 工具定义
      // 留在主机侧，意识只拿规范化结果。
      searchWeb: (params) => getCindyProxySearchService().search(params),
      isModelAccessReady,
      isModelAccessTransientlyUnavailable,
      // 快问快答(text.oneshot):走轻量任务模型链(与会话起标题/任务摘要
      // 同一条,用户在设置里配置)。动态 import:utility-model 的传递依赖在
      // 模块顶层读 electron app 路径,静态引入会把这条链拽进所有 import 本
      // 模块的单测(hook-script-generator 同款做法)。失败面折叠成 slot 层
      // 的三档 reason;attempts 细节只进日志,不给沙箱探测面。
      oneshotText: async ({ prompt, maxTokens, timeoutMs, route, signal }) => {
        signal?.throwIfAborted();
        const ownerScope = activeOwnerScopeKey();
        const deadline = performance.now() + timeoutMs;
        const ready = await makerStartupGate.wait(timeoutMs, signal);
        signal?.throwIfAborted();
        if (!ready) {
          return { ok: false, reason: 'timeout', message: '快问快答超时,请稍后再试' };
        }
        const [{ requestUtilityText }, { getMaker }] = await Promise.all([
          import('../utility-model/oneShotCandidates.js'),
          import('../maker-host/index.js'),
        ]);
        const remainingMs = Math.floor(deadline - performance.now());
        signal?.throwIfAborted();
        if (remainingMs <= 0) return { ok: false, reason: 'timeout', message: '快问快答超时,请稍后再试' };
        if (isAppSessionBoundaryPending() || ownerScope !== activeOwnerScopeKey()) {
          return { ok: false, reason: 'failed', message: 'ACCOUNT_CHANGED' };
        }
        const r = await requestUtilityText(getMaker(), prompt, {
          source: 'plugin-text',
          maxTokens,
          timeoutMs: remainingMs,
          ...(signal ? { signal } : {}),
          // 用户选的模型 / 身份卡声明走显式供应商路径(钉死,不回落);
          // 缺省 route = 系统辅助模型链。
          ...(route
            ? {
                ...(route.providerId ? { providerId: route.providerId } : {}),
                agentKind: route.agentKind,
                model: route.model,
                disableReasoning: true,
              }
            : {}),
        });
        if (r.ok) {
          // 快问快答不设输出 token 上限:与宿主会话一致,用户主动使用插件的
          // 成本由用户承担,宿主不额外钳制(2026-08-07 决策:全部限制拿掉)。
          return { ok: true, text: r.text, model: `${r.providerId}/${r.model}` };
        }
        log.warn('ghost oneshot_text utility chain failed', {
          reason: r.reason,
          attempts: r.attempts.map((a) => `${a.providerId}/${a.model}:${a.reason}`),
        });
        if (r.reason === 'no_candidate') {
          return {
            ok: false,
            reason: 'no_candidate',
            providerId: r.attempts[0]?.providerId,
            message: '当前没有可用的快速通道模型(用户未配置或凭证不可用),请如实告知用户并优雅降级',
          };
        }
        if (r.reason === 'timeout') {
          return { ok: false, reason: 'timeout', message: '快问快答超时,请稍后再试' };
        }
        return { ok: false, reason: 'failed', message: '快速通道各候选均失败,请稍后再试' };
      },
      // 身份卡声明的偏好模型(cindy.oneshotModel)→ 当前目录里可路由且有凭证的
      // 条目;目录没有/已停用/不可路由/未配置 = null,slot 层按未声明回落系统默认链。
      resolveOneshotModel: (modelId) =>
        resolveOneshotCatalogModel(
          getActiveCatalog(),
          readModelDisableOverrides(),
          modelId,
          readProviderOrder(),
          hasOneshotProviderCredential,
        ),
      getPendingCallSignal: (ghostId, callId) => getGhostPipeDispatcher().getPendingCallSignal(ghostId, callId),
      // 管子续命挂钩:同步视频代办(署名单)在途期间替 tool-call 续命,
      // 免得分钟级生成被管子 330s 基础窗口掐掉(任务后台继续烧钱、结果作废)。
      // ghostId 由派发器配对验身:冒用他人在途 callId 不能续命/收短别人的卷。
      holdPipeCall: (ghostId, callId, budgetMs) =>
        getGhostPipeDispatcher().holdCall(ghostId, callId, budgetMs),
      releasePipeCall: (ghostId, callId) => getGhostPipeDispatcher().releaseCall(ghostId, callId),
      claimPipeCall: (ghostId, callId, callerTool, binding, requestKey) =>
        getGhostPipeDispatcher().claimPendingCall(ghostId, callId, callerTool, binding, requestKey),
      settlePipeCallClaim: (ghostId, callId, callerTool, binding, requestKey, allowRetry) =>
        getGhostPipeDispatcher().settlePendingCallClaim(
          ghostId,
          callId,
          callerTool,
          binding,
          requestKey,
          allowRetry,
        ),
      // 视频型号预期耗时(registry 登记值;hold 预算与异步受理返回共用)。
      // registry 缺席/型号查无 → null,cindySlot 用自己的缺省。
      videoExpectedSeconds: (model) => {
        try {
          const registry = getVideoProviderRegistry();
          if (!registry || !registry.hasAny()) return null;
          return registry.resolveByAlias(model).expectedSeconds;
        } catch {
          return null;
        }
      },
      resolveOwnedMedia: async (ghostId, hash, ownerScopeKey) => {
        const assertOwnerScopeCurrent = (): void => {
          if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
            throw new Error('媒体任务期间账号已切换,本次结果已丢弃');
          }
        };
        // 归属(账本)→ 落盘元数据(账本)→ 磁盘路径(指纹仓校验),
        // 任一环查无即 null;modelSlot 对外统一话术不泄露差异。defaultDb
        // 会随账号动态变化，因此先在稳定 scope 下捕获一次 DB，并让两次查询
        // 始终复用它；每个 await 后再 fail closed，绝不读取新账号账本。
        assertOwnerScopeCurrent();
        const db = getDbClient().drizzle;
        const canRead = await ledger.ghostCanRead(hash, ghostId, db);
        assertOwnerScopeCurrent();
        if (!canRead) return null;
        const info = await ledger.getBlobInfo(hash, db);
        assertOwnerScopeCurrent();
        if (!info) return null;
        let absPath: string;
        try {
          absPath = blobStore.resolveHashRef(hash, info.ext).absPath;
        } catch {
          return null;
        }
        assertOwnerScopeCurrent();
        return { absPath, url: blobStore.blobUrl(hash, info.ext) };
      },
      saveGhostMedia: async ({ ghostId, media, ownerScopeKey, label, callId }) => {
        const assertOwnerScopeCurrent = (): void => {
          if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
            throw new Error('媒体任务期间账号已切换,本次结果已丢弃');
          }
        };
        // defaultDb 会在每次 ledger 调用时现取当前账号 DB。先在稳定 scope 下
        // 捕获同一个句柄，再把失效断言交给统一入库助手覆盖所有 await 边界，
        // 防止旧账号产物在切号窗口被登记到新账号画廊。
        assertOwnerScopeCurrent();
        const db = getDbClient().drizzle;
        const refId = randomUUID();
        await withMediaRefCompensation({
          scope: captureMediaRefCompensationScope(ownerScopeKey), refIds: [refId],
          perform: async () => {
            assertOwnerScopeCurrent();
            await ledger.addRef({
              id: refId, hash: media.hash, refKind: 'ghost-gallery', refId: ghostId,
              originKind: 'ghost', originId: ghostId, ...(label ? { label } : {}),
            }, db);
            assertOwnerScopeCurrent();
          },
          compensate: id => ledger.removeRefById(id, db),
        });
        assertOwnerScopeCurrent();
        recordGhostCallMedia(ghostId, callId, media.url);
        return { url: media.url, hash: media.hash, ext: media.ext };
      },
      // ── deposit_media 接线(#784)────────────────────────────────────────
      // 真实类型只认字节:与 network as:'media' 同一魔数实现,再过一道 blobStore
      // 白名单(识别范围与白名单可能不同步时以白名单为准)。
      sniffDepositMime: (buffer) => {
        const sniffed = sniffMediaMime(buffer);
        return sniffed && supportedMime(sniffed) ? sniffed : null;
      },
      // 寄存落仓:走统一入库助手(规则 25),挂 ghost-deposit 引用。
      // originKind 记 'user' 而非 'ghost'——字节是用户的(粘贴/拖入),意识只是
      // 管道;记成 'ghost' 会让 ghostCanRead 的 origin 分支把它当作该意识的
      // 出生物,与"作品"混为一谈。引用方(refId)才是意识,归属由此成立。
      depositMedia: async ({ ghostId, buffer, mimeType, label }) => {
        // 与 saveGhostMedia 同口径的应用会话守卫:寄存器引用按 ghostId
        // 落到 owner 作用域账本,落盘窗口切换账号时必须 fail closed。
        const ownerScopeKey = activeOwnerScopeKey();
        const assertOwnerScopeCurrent = (): void => {
          if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
            throw new Error('媒体任务期间账号已切换,本次结果已丢弃');
          }
        };
        assertOwnerScopeCurrent();
        const db = getDbClient().drizzle;
        const r = await ingestMedia(
          {
            buffer,
            mimeType,
            isCache: false,
            refs: [
              {
                refKind: 'ghost-deposit',
                refId: ghostId,
                originKind: 'user',
                ...(label ? { label } : {}),
              },
            ],
            assertStillValid: assertOwnerScopeCurrent,
            refCompensationScope: captureMediaRefCompensationScope(ownerScopeKey),
          },
          db,
        );
        return {
          url: r.url,
          hash: r.hash,
          ext: r.ext,
          bytes: r.bytes,
          deduplicated: r.deduplicated,
        };
      },
      depositUsageBytes: (ghostId) => ledger.ghostDepositUsageBytes(ghostId),
      releaseDeposit: ({ ghostId, hash }) => ledger.removeGhostDepositRef({ hash, ghostId }),
      log,
    });
  }
  return cindySlotSingleton;
}

/**
 * OAuth 账号与令牌管理器单例(source:'oauth' 凭证的主机侧真身):授权流程、
 * refresh token 保管续期、access token 内存缓存全在这里;networkSlot 出网
 * 注入与 /oauth 设置页端点共用同一实例(缓存与单飞不分家)。保险库真身 =
 * providerSecretStore(safeStorage;派生键共享 ghost_secret_ 前缀,卸载时
 * removeGhostSecrets 的前缀清扫天然连带)。
 */
let ghostOauthManagerSingleton: GhostOauthAccountManager | null = null;
const ghostOauthOwnerReconciliationGate = createGhostOauthOwnerReconciliationGate();

function ghostOauthMutationLockPath(ghostId: string): string {
  return ownerScopedUserDataPath('ghost-install-state', '.oauth-locks', `${ghostId}.lock`);
}

function withActiveOwnerGhostOauthMutationLock<T>(
  ghostId: string,
  task: () => Promise<T> | T,
): Promise<T> {
  const ownerScope = activeOwnerScopeKey();
  return withGhostOauthMutationLock(
    ownerScope,
    ghostId,
    ghostOauthMutationLockPath(ghostId),
    async () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) {
        throw new Error('Plugin OAuth owner boundary changed before mutation');
      }
      return task();
    },
  );
}

async function relocateGhostAccountReuseReferences(from: string, to: string | null): Promise<void> {
  const release = beginGhostMutation();
  try {
    const targets = listGhostAccountReferenceKeys(getGhostManager().list().map(installedGhostStoragePart));
    await getGhostSavedCredentialManager().relocateSourceReferences(from, to, targets);
    await getGhostOauthAccountManager().relocateSourceReferences(from, to, targets);
  } catch {
    throwIpcError('INTERNAL', 'Unable to update Plugin account reuse references');
  } finally { release(); }
}

/** Reconcile migration markers once for every committed owner scope. */
export async function reconcileGhostOauthAccountsForActiveOwner(): Promise<boolean> {
  const ownerScope = activeOwnerScopeKey();
  return ghostOauthOwnerReconciliationGate.run(ownerScope, async () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) return false;
    const oauthManager = getGhostOauthAccountManager();
    let retryPending = false;
    for (const ghost of getGhostManager().list()) {
      const vaultId = installedGhostStoragePart(ghost);
      await withActiveOwnerGhostOauthMutationLock(vaultId, () => {
        if (activeOwnerScopeKey() !== ownerScope) {
          throw new Error('Plugin OAuth owner changed during reconciliation');
        }
        const reconciliation = oauthManager.reconcileAccountsForInstalledManifestWithResult(
          ghost.manifest,
          vaultId,
        );
        if (reconciliation.retryPending) retryPending = true;
      });
    }
    return !retryPending && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScope;
  });
}

function ghostReusableConnectionSource(instanceKey: string) {
  if (isGhostBoundaryPending()) return null;
  const ghost = findGhostForInstanceId(instanceKey);
  return ghost?.enabled && ghost.approval?.state === 'approved' && isGhostAvailableForActiveSession(instanceKey)
    ? { instanceKey, name: ghost.manifest.name, manifest: ghost.manifest } : null;
}

function ghostReusableConnectionSources() {
  return isGhostBoundaryPending() ? [] : getGhostManager().list().flatMap(installed => {
    const source = ghostReusableConnectionSource(installedGhostStoragePart(installed));
    return source ? [source] : [];
  });
}

let ghostSavedCredentialManagerSingleton: GhostSavedCredentialManager | null = null;
function getGhostSavedCredentialManager(): GhostSavedCredentialManager {
  return ghostSavedCredentialManagerSingleton ??= new GhostSavedCredentialManager({
    vault: { read: readGhostSecret, readStrict: readGhostSecretStrict, store: storeGhostSecret, remove: removeGhostSecret },
    connections: getGhostConnectionManager(), connectionSources: ghostReusableConnectionSources, connectionSource: ghostReusableConnectionSource,
    captureTarget: ghostInstallMutationTargetFor,
    withMutationLock: withActiveOwnerGhostOauthMutationLock,
  });
}

function getGhostOauthAccountManager(): GhostOauthAccountManager {
  if (!ghostOauthManagerSingleton) {
    ghostOauthManagerSingleton = new GhostOauthAccountManager({
      connectionSources: ghostReusableConnectionSources,
      connectionSource: ghostReusableConnectionSource,
      vault: {
        read: (ghostId, storageKey) => readGhostSecret(ghostId, storageKey),
        readStrict: (ghostId, storageKey) => readGhostSecretStrict(ghostId, storageKey),
        readForUninstall: (ghostId, storageKey) => readGhostOauthManifestForUninstall(ghostId, storageKey),
        store: (ghostId, storageKey, value) => storeGhostSecret(ghostId, storageKey, value),
        remove: (ghostId, storageKey) => removeGhostSecret(ghostId, storageKey),
      },
      // 与 networkSlot 同选型:Node 侧 undici fetch(Chromium 栈的 manual redirect 给
      // opaqueredirect,守不住逐跳白名单),但经 outboundFetch 拿到系统代理 ——
      // 意识 OAuth 的 token 端点(Google / Atlassian 等)多在境外。
      fetchImpl: (url, init) => outboundFetch(url, init as RequestInit),
      openExternal: (url) => shell.openExternal(url),
      // 设备码登录只给了通用确认页时,把验证码放进剪贴板供用户粘贴(与随包 CLI
      // 设备码卡片的本机行为一致);本单结束时只撤掉仍属于本单的验证码。
      presentDeviceUserCode: (prompt) => copyPrivateDeviceCode(clipboard, prompt.userCode),
      // tokenBroker 资格按可信安装事实判定，名称前缀不放行。
      // 校验层保持纯函数不感知装入语境，门控在装入闸与连接闸。经独立 oauth-broker
      // 服务换/刷 token:serverApiFetch 自带登录 JWT 注入与
      // TOKEN_EXPIRED 自动刷新。基地址来自运行期端点清单;当前 region 提供该
      // 服务时恒指 broker,**不再回退主 server 老路由**
      // (2026-07 apiBaseUrl 清理:旧"编译期注入可能为空 → 回退"的分支随
      // 清单机制成为死代码;配错清单时明确 404 暴露,不静默落主 server)。
      broker: createGhostOauthBrokerClient({
        apiPost: (path, body) => {
          requireAppCapability(
            'canUseCindyOAuthBroker',
            'Cindy OAuth broker requires a Cindy account.',
          );
          return serverApiFetch(path, {
            method: 'POST',
            body,
            baseUrl: () => getClientEndpoint('oauthBrokerApiBaseUrl'),
          });
        },
        hasLoginToken: () => getAccessToken() !== null,
        logger: log,
      }),
      // brokerBounce 声明的公网弹跳地址:broker 基地址(端点清单)
      // + 声明路径现拼。不回退主 server——弹跳路由只存在于独立 oauth-broker
      // (slack provider 同款约束:绝不跨服务回退)。
      resolveBrokerPublicUrl: (path) => {
        const base = getClientEndpoint('oauthBrokerApiBaseUrl');
        return `${base.replace(/\/+$/, '')}${path}`;
      },
      logger: log,
      // 固定回调端口被占用时，主窗口先展示进程，再经确认与身份复核回收。
      reclaimPort: (port, instanceId, isCurrent) => {
        const owner = activeOwnerScopeKey();
        const current = () => isCurrent() && activeOwnerScopeKey() === owner;
        return reclaimLoopbackPort(port, log, async owners => {
          const parent = getDeepLinkMainWindow();
          const ghost = findGhostForInstanceId(instanceId);
          if (!current() || !parent || parent.isDestroyed() || !isTrustedAppRendererWindow(parent) || !ghost) return false;
          const decision = await dialog.showMessageBox(parent, {
            type: 'warning', title: t('settings.ghosts.detail.portReclaimTitle'),
            message: t('settings.ghosts.detail.portReclaimMessage')
              .replaceAll('{{name}}', () => ghost.manifest.name).replaceAll('{{port}}', () => String(port)),
            detail: owners.map(process => `${process.name} (PID ${process.pid})`).join('\n') + '\n\n' + t('settings.ghosts.detail.portReclaimDetail'),
            buttons: [t('commonUi.confirmDialog.confirm'), t('commonUi.confirmDialog.cancel')], defaultId: 1, cancelId: 1, noLink: true,
          });
          return decision.response === 0 && current();
        }, current);
      },
      // 授权成功(新连/同身份重连)→ 主机代言 tips(带意识身份头;账号有
      // 展示标签时报"已连接 xxx",没有时报通用授权成功)。
      onAccountConnected: ({ ghostId, label }) => {
        getGhostSetupChangeBus().emit(ghostId, { source: 'oauth' });
        broadcastGhostsChanged(getGhostManager().list(), false, { projectionOnly: true });
        broadcastGhostHostNotice(
          ghostId,
          label
            ? { textKey: 'oauthConnected', textArgs: { label } }
            : { textKey: 'oauthConnectedNoLabel' },
        );
      },
      onAccountStatusChanged: ({ ghostId, secretKey }) => {
        getGhostSetupChangeBus().emit(ghostId, {
          source: 'oauth',
          ref: secretKey,
        });
        broadcastGhostsChanged(getGhostManager().list(), false, { projectionOnly: true });
      },
      captureConnectTarget: ghostInstallMutationTargetFor,
      isConnectTargetCurrent: (ghostId, secretKey, decl, expectedConnectTarget) => {
        if (isAppSessionBoundaryPending()) return false;
        const manager = getGhostManager();
        const fastTarget = typeof manager.readInstalledInstanceTarget === 'function'
          ? manager.readInstalledInstanceTarget(ghostId)
          : undefined;
        const ghost = fastTarget
          ? (isGhostAvailableForActiveSession(installedGhostStoragePart(fastTarget)) ? fastTarget : null)
          : findGhostForInstanceId(ghostId);
        if (expectedConnectTarget !== undefined &&
            (!ghost || installedGhostMutationTargetToken(ghost, activeOwnerScopeKey()) !== expectedConnectTarget)) return false;
        const currentDecl = ghost
          ? ghost.manifest.network?.secrets?.find(
              (secret) => secret.key === secretKey && secret.source === 'oauth',
            )?.oauth
          : undefined;
        return currentDecl !== undefined && isDeepStrictEqual(currentDecl, decl);
      },
      withMutationLock: withActiveOwnerGhostOauthMutationLock,
      isTokenBrokerAuthorized: (ghostId) => isGhostTokenBrokerAuthorized(ghostId, 'runtime'),
      fetchAvatarHop: (url, init) => guardedOutboundFetch(url, { ...init, credentials: 'omit' }, () => {}),
    });
  }
  return ghostOauthManagerSingleton;
}

export function ghostInstallMutationTargetFor(ghostId: string): string | null {
  if (isAppSessionBoundaryPending()) return null;
  const manager = getGhostManager();
  const target = typeof manager.readInstalledInstanceTarget === 'function'
    ? manager.readInstalledInstanceTarget(ghostId)
    : undefined;
  if (target) {
    return isGhostAvailableForActiveSession(installedGhostStoragePart(target))
      ? installedGhostMutationTargetToken(target, activeOwnerScopeKey())
      : null;
  }
  const ghost = findGhostForInstanceId(ghostId);
  return ghost ? installedGhostMutationTargetToken(ghost, activeOwnerScopeKey()) : null;
}

/**
 * 多连接(network.connections)管理器单例:连接清单与 token 的主机侧真身,
 * /connections 设置页端点与 networkSlot 出网注入共用同一实例。保险库真身 =
 * providerSecretStore(safeStorage;派生键共享 ghost_secret_ 前缀,卸载时
 * removeGhostSecrets 的前缀清扫天然连带,无需专门清理代码)。
 */
let ghostConnectionManagerSingleton: GhostConnectionManager | null = null;
function getGhostConnectionManager(): GhostConnectionManager {
  if (!ghostConnectionManagerSingleton) {
    ghostConnectionManagerSingleton = new GhostConnectionManager({
      vault: {
        read: (ghostId, storageKey) => readGhostSecret(ghostId, storageKey),
        store: (ghostId, storageKey, value) => storeGhostSecret(ghostId, storageKey, value),
        remove: (ghostId, storageKey) => removeGhostSecret(ghostId, storageKey),
        readTail: (ghostId, storageKey) => readGhostSecretTail(ghostId, storageKey),
      },
    });
  }
  return ghostConnectionManagerSingleton;
}

/** The status service may use only the approved public plugin's matching instance. */
export function readGitlabPluginToken(host: string): string | null {
  if (isGhostBoundaryPending()) return null;
  const manager = getGhostManager();
  const identity = createPluginLogicalIdentity(null, CINDY_GITLAB_GHOST_ID);
  const storage = pluginInstallStoragePart(pluginNewInstallRelId(identity));
  const known = [manager.findInstalledInstance(storage), manager.findInstalledInstance(CINDY_GITLAB_GHOST_ID)]
    .filter((ghost): ghost is InstalledGhost => !!ghost);
  const plugin = findInstalledGhostByIdentity(known, identity) ?? findInstalledGhostByIdentity(manager.list(), identity);
  if (!plugin || !plugin.enabled || plugin.approval.state !== 'approved') return null;
  const instance = installedGhostStoragePart(plugin);
  if (!isGhostAvailableForActiveSession(instance)) return null;
  return getGhostConnectionManager().resolveTokenByHost(instance, CINDY_GITLAB_CONNECTION_KEY, host);
}

let ghostSetupKvStore: GhostKvStore | null = null;

/** 默认 OAuth 账号的授权面陈旧建议；只返回首个凭证槽，保持 envelope 有界。 */
function getGhostOauthReauthSuggest(
  runtimeManifest: GhostManifest,
  storeId: string,
): GhostSetupReauthSuggest | undefined {
  return pluginOauthReauthSuggestion(getGhostOauthAccountManager(), storeId, runtimeManifest);
}

/**
 * Runtime-authoritative setup assessment used by ghost_info, ghost_list and
 * ghost_call. Discovery callers treat assessment failures as best-effort and
 * omit setup; ghost_call preflight is strict, so storage or manifest drift
 * errors block dispatch.
 */
function getGhostSetupProbes(storeId: string, runtimeManifest: GhostManifest): GhostSetupProbes {
  if (!ghostSetupKvStore) throw new Error('ghost setup unavailable: ' + storeId);
  return pluginSetupProbes({
    secretSaved: ghostSecretSaved,
    oauth: getGhostOauthAccountManager(),
    connections: getGhostConnectionManager(),
    kv: ghostSetupKvStore,
  }, storeId, runtimeManifest);
}

/**
 * Keys a person types for this plugin (API Key / PAT): user network secrets and node bindings that
 * are not OAuth. OAuth sign-ins, login-derived and host-managed credentials are never listed.
 */
function ghostUserSecretKeys(manifest: GhostManifest): string[] {
  const network = (manifest.network?.secrets ?? [])
    .filter((secret) => (!secret.source || secret.source === 'user') && !secret.oauth)
    .map((secret) => secret.key);
  const node = (manifest.node?.secretBindings ?? [])
    .filter((binding) => !binding.oauthSecret)
    .map((binding) => binding.key);
  return [...new Set([...network, ...node])];
}

/** Snapshot hint only: check declared user-key presence without decrypting before consent. */
export function hasGhostUserSecretsForSetup(instanceKey: string): boolean {
  const ghost = findGhostForInstanceId(instanceKey);
  if (!ghost) return false;
  const storeId = installedGhostStoragePart(ghost);
  return ghostUserSecretKeys(ghost.manifest).some((key) => ghostSecretSaved(storeId, key));
}

/** Target-side check: true when every declared user key of this installed plugin is already saved here. */
export function hasAllGhostUserSecretsForSetup(instanceKey: string): boolean {
  const ghost = findGhostForInstanceId(instanceKey);
  if (!ghost) return false;
  const keys = ghostUserSecretKeys(ghost.manifest);
  if (keys.length === 0) return false;
  const storeId = installedGhostStoragePart(ghost);
  return keys.every((key) => ghostSecretSaved(storeId, key));
}

/**
 * New-computer setup, other computer (docs/product-rules/new-device-setup-migration.md): the saved
 * user keys of one installed plugin, after a person allowed the copy there.
 */
export function readGhostUserSecretsForSetup(instanceKey: string): Record<string, string> {
  const ghost = findGhostForInstanceId(instanceKey);
  if (!ghost) return {};
  const storeId = installedGhostStoragePart(ghost);
  const out: Record<string, string> = {};
  for (const key of ghostUserSecretKeys(ghost.manifest)) {
    const value = readGhostSecretStrict(storeId, key);
    if (value) out[key] = value;
  }
  return out;
}

/**
 * New-computer setup, this computer: writes copied keys the installed plugin declares and this
 * computer has not saved yet; a key already saved here is kept. Returns how many were written.
 */
export function storeGhostUserSecretsForSetup(instanceKey: string, values: Record<string, string>): number {
  const ghost = findGhostForInstanceId(instanceKey);
  if (!ghost) return 0;
  const storeId = installedGhostStoragePart(ghost);
  const declared = new Set(ghostUserSecretKeys(ghost.manifest));
  let written = 0;
  for (const [key, value] of Object.entries(values)) {
    if (!declared.has(key) || ghostSecretSaved(storeId, key)) continue;
    if (!storeGhostSecret(storeId, key, value)) continue;
    getGhostSetupChangeBus().emit(storeId, { source: 'secret', ref: key });
    written += 1;
  }
  return written;
}

export function getGhostSetupAssessment(ghostId: string): GhostSetupAssessment {
  const ghost = findGhostForInstanceId(ghostId);
  if (!ghost || !ghostSetupKvStore) {
    throw new Error('ghost setup unavailable: ' + ghostId);
  }
  const storeId = installedGhostStoragePart(ghost);
  const runtimeManifest = ghost.manifest;
  return assessPluginSetup({
    manifest: runtimeManifest,
    probes: getGhostSetupProbes(storeId, runtimeManifest),
    revision: getGhostSetupChangeBus().currentRevision(storeId),
    reauthSuggestion: () => getGhostOauthReauthSuggest(runtimeManifest, storeId),
  });
}

/**
 * Executes only Host-generated setup actions. The action id is revalidated by
 * the coordinator against a fresh assessment before this entry is called.
 */
export async function executeGhostSetupAction(args: {
  sessionId: string;
  ghostId: string;
  action: GhostSetupAllowedAction;
  responseTarget?: GhostSetupInteractionResponseTarget;
  onAuthorizationUrl?: (url: string) => void;
  assertCurrent?: () => void;
  beforeCommit?: () => Promise<void>;
}): Promise<GhostSetupActionResult> {
  const ghost = findGhostForInstanceId(args.ghostId);
  if (!ghost) {
    return {
      ok: false,
      errorCode: 'TARGET_UNAVAILABLE',
      message: t('newChat.pluginSetup.pluginUnavailable'),
    };
  }
  const storeId = installedGhostStoragePart(ghost);
  if (args.action.kind === 'oauth_connect') {
    const secretKey = parseOauthConnectSecretKey(args.action.id);
    if (!secretKey) {
      return { ok: false, errorCode: 'ACTION_STALE', message: '授权动作已失效' };
    }
    const runtimeManifest = ghost.manifest;
    const decl = runtimeManifest.network?.secrets?.find(
      (secret) => secret.key === secretKey && secret.source === 'oauth',
    )?.oauth;
    if (!decl) {
      return {
        ok: false,
        errorCode: 'ACTION_STALE',
        message: '授权声明已变更，请重新尝试',
      };
    }
    if (decl.tokenBroker !== undefined && !isGhostTokenBrokerAuthorized(storeId, 'runtime')) {
      return {
        ok: false,
        errorCode: 'AUTH_FAILED',
        message: '当前安装来源或组织身份无权使用授权 broker',
      };
    }
    const remote = getRemoteOauthContext();
    try {
      remote?.assertCurrent();
      const connected = await getGhostOauthAccountManager().connectAccount(
        storeId,
        secretKey,
        decl,
        {
          deliveryHosts: runtimeManifest.network?.hosts,
          remote,
          onAuthorizationUrl: remote ? undefined : args.onAuthorizationUrl,
          assertCurrent: args.assertCurrent,
          beforeCommit: args.beforeCommit,
        },
      );
      remote?.finish(connected.ok);
      return connected.ok
        ? { ok: true }
        : {
            ok: false,
            errorCode: mapGhostOauthConnectError(connected.error),
            // interaction snapshot 只传稳定 errorCode；detail 可能含服务路径或
            // 上游诊断，留在 Main，不下放 Renderer。
            message: connected.detail ?? connected.error,
          };
    } catch (error) {
      remote?.finish(false);
      if (remote)
        return { ok: false, errorCode: 'AUTH_FAILED', message: 'Remote authorization unavailable' };
      throw error;
    }
  }

  const navigation = ghostSetupNavigationForAction(storeId, args.action);
  if (!navigation) {
    return { ok: false, errorCode: 'ACTION_STALE', message: '不支持的插件设置动作' };
  }
  if (!args.responseTarget || args.responseTarget.isDestroyed()) {
    return {
      ok: false,
      errorCode: 'WINDOW_CLOSED',
      message: '发起设置的窗口已关闭，请重新尝试',
    };
  }
  // Settings are rendered by the trusted Desktop Renderer. Main sends only a
  // fixed local route target after validating the action against this ghost;
  // no URL or route supplied by Agent/plugin is accepted. The response target
  // is captured from the trusted RESOLVE_INTERACTION sender, so another window
  // observing the globally-broadcast snapshot is never navigated by this action.
  args.responseTarget.send(MAKER_PUSH.PLUGIN_SETUP_NAVIGATE, {
    sessionId: args.sessionId,
    ...navigation,
  });
  return { ok: true, waitingExternal: true };
}

/**
 * 仅供 trusted Desktop inline-setup IPC 调用。Secret 值不经过通用
 * InteractionDecision，也不进入 assessment、snapshot 或日志。
 */
export async function executeGhostSetupInlineAction(
  args: GhostSetupInlineActionInput,
): Promise<GhostSetupActionResult> {
  return executeGhostSetupInlineSubmission(
    {
      getAssessment: getGhostSetupAssessment,
      getManifest: (ghostId) => {
        const ghost = findGhostForInstanceId(ghostId);
        return ghost ? ghost.manifest : null;
      },
      storeSecret: (ghostId, secretKey, value) => {
        const ghost = findGhostForInstanceId(ghostId);
        return storeGhostSecret(
          ghost ? installedGhostStoragePart(ghost) : ghostId,
          secretKey,
          value,
        );
      },
      emitChange: (ghostId, secretKey) => {
        const ghost = findGhostForInstanceId(ghostId);
        getGhostSetupChangeBus().emit(ghost ? installedGhostStoragePart(ghost) : ghostId, {
          source: 'secret',
          ref: secretKey,
        });
      },
      onSaved: (ghostId, label) => {
        broadcastGhostHostNotice(ghostId, {
          textKey: 'secretSaved',
          textArgs: { name: label },
        });
      },
      logger: log,
    },
    args,
  );
}

/** Only called under the authenticated remote connection-card context. */
export function bindGhostSetupConnectionAction(args: { ghostId: string; actionId: string; onCommitted(): void }):
  ((value: import('@cindy/device-link').PluginConnectionInput) => boolean) | null {
  const ghost = findGhostForInstanceId(args.ghostId);
  const manifest = ghost?.manifest;
  if (!manifest || !ghost) return null;
  const expectedManifest = JSON.stringify(manifest);
  const storagePart = installedGhostStoragePart(ghost);
  const expectedTarget = ghostInstallMutationTargetFor(storagePart);
  return value => {
    if (expectedTarget === null || ghostInstallMutationTargetFor(storagePart) !== expectedTarget) return false;
    return executeGhostSetupConnectionSubmission({
      getAssessment: getGhostSetupAssessment,
      getManifest: ghostId => findGhostForInstanceId(ghostId)?.manifest ?? null,
      manager: getGhostConnectionManager(),
      emitChange: (ghostId, key) => {
        const instance = findGhostForInstanceId(ghostId);
        getGhostSetupChangeBus().emit(
          instance ? installedGhostStoragePart(instance) : ghostId,
          { source: 'connection', ref: key },
        );
      },
    }, { ...args, ghostId: storagePart, value, expectedManifest });
  };
}

/**
 * network 槽单例:deps 全部懒取现查——意识清单实扫、凭证保险库现读,
 * 用户填/改 key 后下一单即生效,无需任何重启。
 */
function captureGhostNetworkRequestGuard(ghostId: string): () => void {
  const ownerScopeKey = activeOwnerScopeKey();
  const expectedTarget = ghostInstallMutationTargetFor(ghostId);
  return () => {
    if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey ||
        expectedTarget === null || ghostInstallMutationTargetFor(ghostId) !== expectedTarget) {
      throw new Error('插件安装或账号已变化，本次网络结果已丢弃');
    }
  };
}

// 内置《Cindy MCP Apps 页面生成手册》的 CDN 引用(cindy.fetch 自动带给业务后端)；
// 开发版 0.0.0 与找不到手册时为 null。
const bundledMcpAppsManual = createMcpAppsManualResolver({
  appVersion: () => app.getVersion(),
  readManual: () => {
    try {
      return fs.readFileSync(path.join(resolveBundledSystemSkillsRoot({
        isPackaged: app.isPackaged,
        appPath: app.getAppPath(),
        resourcesPath: process.resourcesPath,
      }), PLUGIN_PAGE_MANUAL_SKILL_PATH));
    } catch (error) {
      // 构建里没有手册是确定结果；其它读取错误交给 resolver 下次重试。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  },
  cdnBaseUrl: () => getClientEndpoint('cdnBaseUrl'),
});

export function getGhostNetworkSlot(): GhostNetworkSlot {
  if (!networkSlotSingleton) {
    networkSlotSingleton = new GhostNetworkSlot({
      captureRequestGuard: captureGhostNetworkRequestGuard,
      getCallSignal: (id, callId) => getGhostPipeDispatcher().getPendingCallSignal(id, callId) ?? undefined,
      resolveWebSocketAgent: createOutboundHttpAgent,
      createTransferProgress: createGhostFileTransferProgress,
      saveLibraryStream: (id, input) => getGhostLibrarySlot().importStream(id, input),
      uploadFileSize: async (id, value, library) => {
        if (!library) {
          if (!(await ledger.ghostCanRead(value, id))) return undefined;
          return (await ledger.getBlobInfo(value))?.bytes;
        }
        return (await createPluginFileAccess({
          libraryPath: (instance, file) => getGhostLibrarySlot().resolvePanelFilePath(instance, file),
          libraryMime: mediaTypeForLibraryPath,
        }).describe(id, `library:${value}`))?.size;
      },
      readLibraryFile: (id, relativePath, signal) => createPluginFileAccess({
        libraryPath: (instance, file) => getGhostLibrarySlot().resolvePanelFilePath(instance, file),
        libraryMime: mediaTypeForLibraryPath,
      }).read(id, `library:${relativePath}`, new Request('https://cindy.invalid/', { signal })),
      readHandoffFile: async (id, ref, signal) => {
        signal.throwIfAborted();
        return getGhostHandoffStore().read(id, ref);
      },
      touchHandoffFiles: (id, refs) => getGhostHandoffStore().touch(id, refs),
      getGhost: (id) => {
        const ghost = findGhostForInstanceId(id);
        return ghost;
      },
      inFlightCallInfo: (callId) => getGhostCardService().inFlightCallInfoOf(callId),
      mcpAppsManual: bundledMcpAppsManual,
      readSecret: (ghostId, secretKey) => readGhostSecret(ghostId, secretKey),
      resolveSavedCredential: (ghostId, secretKey) => getGhostSavedCredentialManager().resolve(ghostId, secretKey),
      readGhCliToken: () => getSharedGhCliTokenSource().readToken(),
      invalidateGhCliToken: () => getSharedGhCliTokenSource().invalidate(),
      readGithubAppToken,
      // source:'login-email' 凭证的值来源:现读登录态(切号/登出下一单即生效)。
      getLoginEmail: () => getAuthState().user?.email ?? null,
      // 用 Node 侧 undici fetch 而非 Electron net.fetch:redirect:'manual' 在 undici
      // 下如实返回 3xx + Location,本槽据此逐跳校验白名单;Chromium 栈的 manual 会给
      // opaqueredirect(读不到 Location),无法逐跳守门。系统代理由 outboundFetch 补上
      // (意识声明的域名大量在境外,裸 undici 直连在「系统代理」模式下出不去)。
      // init 收窄:body 的 Uint8Array 在 lib.dom 的 BodyInit 泛型下对不齐,
      // 运行时 undici 原生支持,按 RequestInit 交给 fetch。
      fetchImpl: (url, init) => outboundFetch(url, init as RequestInit),
      // 未在 manifest / 连接白名单声明的 Agent 在途目标不能复用普通
      // outboundFetch：它会重新解析 hostname，留下 DNS rebinding 窗口。
      // 这里每跳都以复核后的 DNS 地址建立 pinned dispatcher。
      fetchPublicImpl: (url, init, beforeDispatch) =>
        guardedOutboundFetch(url, init as RequestInit, beforeDispatch),
      // 媒体模式(as:'media'):字节直落总仓 + ghost-gallery 记账(出生=该
      // 意识,与 cindy 槽产物同一记账口径),走统一入库助手 ingestMedia
      // (规则 25)。mime 白名单同一来源(blobStore),槽内归一化后再判。
      isSupportedMediaMime: (mime) => supportedMime(mime),
      saveGhostMedia: async ({ ghostId, buffer, mimeType, label, callId, assertStillValid }) => {
        // 与 cindy 槽 saveGhostMedia 同口径的应用会话守卫:落盘前与
        // ingestMedia 每个 await 边界都复查,防止当前进程在 fetch 读取窗口切换
        // 账号后,字节仍被登记为 ghost-gallery 作品。
        const ownerScopeKey = activeOwnerScopeKey();
        const assertOwnerScopeCurrent = (): void => {
          assertStillValid?.();
          if (isGhostBoundaryPending() || activeOwnerScopeKey() !== ownerScopeKey) {
            throw new Error('媒体任务期间账号已切换,本次结果已丢弃');
          }
        };
        assertOwnerScopeCurrent();
        const db = getDbClient().drizzle;
        const r = await ingestMedia(
          {
            buffer,
            mimeType,
            isCache: false,
            refs: [
              {
                refKind: 'ghost-gallery',
                refId: ghostId,
                originKind: 'ghost',
                originId: ghostId,
                ...(label ? { label } : {}),
              },
            ],
            assertStillValid: assertOwnerScopeCurrent,
            refCompensationScope: captureMediaRefCompensationScope(ownerScopeKey),
          },
          db,
        );
        recordGhostCallMedia(ghostId, callId, r.url);
        return { url: r.url, hash: r.hash, ext: r.ext };
      },
      // 上传通道:归属(ghostCanRead)→ 元数据(账本)→ 读盘,三段式与
      // modelSlot 的 resolveOwnedMedia 同口径;任一环查无即 null,槽侧统一
      // 话术不泄露"不存在 vs 不属于你"的差异。
      readGhostMedia: async (ghostId, hash) => {
        if (!(await ledger.ghostCanRead(hash, ghostId))) return null;
        const info = await ledger.getBlobInfo(hash);
        if (!info) return null;
        try {
          const { buffer } = await blobStore.readFile(blobStore.blobUrl(hash, info.ext));
          return { buffer, mimeType: info.mimeType, ext: info.ext };
        } catch {
          return null;
        }
      },
      // 目录上传:凭 ghost_call 目录过户发放的一次性票据取货(dirDeposit
      // 票据库单例,与过户端同一本账)。
      takeDirDeposit: (ghostId, token, callId) => getDirDepositVault().take(ghostId, token, callId),
      // 下行落盘(as:'file'):凭 save 票据把响应字节写进主 agent 过户的
      // workdir 目录(saveDeposit 票据库单例,与过户端同一本账)。
      writeSaveDeposit: (ghostId, token, fileName, bytes) =>
        getSaveDepositVault().write(ghostId, token, fileName, bytes),
      // OAuth 凭证(source:'oauth'):出网现取新鲜 access token 注入,401
      // 作废重刷整链重试一次;账号/令牌真身在管理器单例。
      oauthTokens: {
        getFreshAccessToken: (ghostId, secretKey, decl, accountId) =>
          getGhostOauthAccountManager().getFreshAccessToken(ghostId, secretKey, decl, accountId),
        invalidateAccessToken: (ghostId, secretKey, accountId) =>
          getGhostOauthAccountManager().invalidateAccessToken(ghostId, secretKey, accountId),
      },
      // Cindy Connection JWT:audience 只由 Host 根据组织和插件 id 推导，令牌只留在
      // Main 内存并由 networkSlot 直接注入，插件与 Node Worker 都拿不到。
      connectionTokens: {
        resolve: resolveConnectionAudienceForGhost,
        getToken: (input) => getConnectionTokenProvider().getToken(input),
        invalidate: (input) => getConnectionTokenProvider().invalidate(input),
      },
      // 多连接凭证(network.connections):按在装清单逐 decl 查连接管理器——
      // 用户添加的地址并入动态白名单(hostsFor),出网时按 hostname 精确
      // 匹配注入那条连接自己的 token(tokenFor;同一 hostname 命中多个 decl
      // 时取第一个)。每单现查现读,设置页增删下一单即生效。
      connections: {
        hostsFor: async (ghostId) => {
          const ghost = findGhostForInstanceId(ghostId);
          const decls = ghost?.manifest.network?.connections ?? [];
          const mgr = getGhostConnectionManager();
          const hosts: string[] = [];
          for (const decl of decls) {
            for (const host of mgr.hostsOf(ghostId, decl.key)) {
              if (!hosts.includes(host)) hosts.push(host);
            }
          }
          if (ghost && canUseGitlabHostCredentials(ghost) && decls.some((decl) => decl.source === 'glab-cli')) {
            for (const host of await glabCliTokenSource.listLoggedInHosts()) {
              const normalized = normalizeGhostConnectionHost(host);
              if (normalized && !hosts.includes(normalized)) hosts.push(normalized);
            }
          }
          return hosts;
        },
        tokenFor: (ghostId, hostname) => {
          const ghost = findGhostForInstanceId(ghostId);
          const decls = ghost?.manifest.network?.connections ?? [];
          const mgr = getGhostConnectionManager();
          for (const decl of decls) {
            const token = mgr.resolveTokenByHost(ghostId, decl.key, hostname);
            if (token !== null) {
              return { value: token, header: decl.inject.header, format: decl.inject.format };
            }
          }
          const normalized = normalizeGhostConnectionHost(hostname);
          if (
            normalized &&
            ghost &&
            canUseGitlabHostCredentials(ghost) &&
            decls.some((decl) => decl.source === 'glab-cli')
          ) {
            return glabCliTokenSource.readTokenDetailed(normalized).then((glab) =>
              glab.ok
                ? { value: glab.token, header: 'Authorization', format: 'Bearer {value}', hostManaged: true }
                : null,
            );
          }
          return null;
        },
      },
      log,
    });
  }
  return networkSlotSingleton;
}

let fsSlotSingleton: GhostFsSlot | null = null;
let storageServiceSingleton: HostStorageService | null = null;

export function getGhostStorageService(): HostStorageService {
  storageServiceSingleton ??= new HostStorageService({
    ownerKey: () => JSON.stringify(getActiveDataOwnerPushStamp()), getGhost: findGhostForInstanceId,
    listGhosts: () => getGhostManager().list(),
    handoff: getGhostHandoffStore(),
    providers: createHostStorageProviders({
      kv: {
        readStrict: id => { if (!ghostSetupKvStore) throw new Error('HOST_NOT_READY'); return ghostSetupKvStore.readStrict(id); },
        write: (id, value) => { if (!ghostSetupKvStore) throw new Error('HOST_NOT_READY'); ghostSetupKvStore.write(id, value); },
      }, kvChanged: id => getGhostSetupChangeBus().emit(id, { source: 'kv' }),
      files: getGhostFsSlot(), library: getGhostLibrarySlot(), handoff: getGhostHandoffStore(),
      media: createPluginFileAccess({ libraryPath: (id, relative) => getGhostLibrarySlot().resolvePanelFilePath(id, relative),
        libraryMime: mediaTypeForLibraryPath, openHandoff: (id, ref) => getGhostHandoffStore().openForPage(id, ref) }),
    }),
  });
  return storageServiceSingleton;
}

/**
 * fs 槽单例(写文件,2026-07-14):deps 全部懒取现查——意识清单实扫、
 * 会话权限由 Maker 注入的活跃 Session 读取器现查、
 * 确认卡桥现取(未初始化时按"确认通道未就绪"拒,不抛)。
 */
export function getGhostFsSlot(): GhostFsSlot {
  if (!fsSlotSingleton) {
    fsSlotSingleton = new GhostFsSlot({
      getGhost: findGhostForInstanceId,
      dataRootDir: () => ownerScopedUserDataPath('ghost-fs'),
      ownerKey: () => JSON.stringify(getActiveDataOwnerPushStamp()),
      resolvePickedDirectory: getGhostPickedDirectory,
      getCallSignal: (id, callId) => getGhostPipeDispatcher().getPendingCallSignal(id, callId),
      watchDirectory: async (root, changed, failed) => {
        const { watcherHostClient } = await import('../watcher-host/index.js');
        if (watcherHostClient.isDegraded) throw new Error('FILE_WATCH_UNAVAILABLE');
        const subscription = await watcherHostClient.subscribe(root, [], events => {
          for (const event of events) {
            const relative = path.relative(root, event.path).split(path.sep).join('/');
            changed({ type: event.type, path: relative });
          }
        }, failed);
        if (watcherHostClient.isDegraded) { await subscription.unsubscribe(); throw new Error('FILE_WATCH_UNAVAILABLE'); }
        return () => subscription.unsubscribe();
      },
      // callId → 归属/会话反查:与卡片供片同一本账(ghost_call 派单时
      // cardService.registerCall 登记),不信意识自报。
      callInfo: (callId) => getGhostCardService().callInfoOf(callId),
      // 严格在途反查:所有 workdir 写盘授权走它——交卷即失效,
      // 不享宽限窗(目录授权上下文用完即废,与 workspace 槽同一判据)。
      inFlightCallInfo: (callId) => getGhostCardService().inFlightCallInfoOf(callId),
      // Maker 未装配实时权限读取器前不能用数据库中的旧 Full Access 放行。
      getSessionSnapshot: async () => null,
      requestWriteConfirm: async (sessionId, payload) => {
        const bridge = getGhostGrantConfirmBridge();
        if (!bridge) return { confirmed: false, reason: 'session_closed' };
        return bridge.request(sessionId, payload);
      },
      writeSaveDeposit: (ghostId, token, fileName, bytes) =>
        getSaveDepositVault().write(ghostId, token, fileName, bytes),
      log,
    });
  }
  return fsSlotSingleton;
}

let librarySlotSingleton: GhostLibrarySlot | null = null;

/**
 * library 能力单例(持久作品库,2026-08-20):与 fs 能力同款懒取现查——根目录经
 * binding store 解析(默认 = ownerScopedUserDataPath('libraries', id);自定义
 * 位置带漂移判定),owner scope 每请求比对(切换后旧会话作废重解)。SQL 执行
 * 在 per-plugin worker(语句门见 libraryDbCore);本进程只组包与映射结果。
 */
export function getGhostLibrarySlot(): GhostLibrarySlot {
  if (!librarySlotSingleton) {
    const bindingStore = new LibraryBindingStore({
      getFile: () => ownerScopedUserDataPath('libraries-binding.json'),
      // 受管根 = 整个 userData(owners 树/cindy-brain/ghost-* 都在其内),
      // 自定义库根不得落在宿主数据区里。
      getManagedRoots: () => [app.getPath('userData')],
      getDefaultRoot: (ghostId) => ownerScopedUserDataPath('libraries', ghostId),
      log,
    });
    librarySlotSingleton = new GhostLibrarySlot({
      getGhost: findGhostForInstanceId,
      prepareRequest: finishPendingLegacyLibraryReattach,
      bindingStore,
      getDefaultRoot: (ghostId) => ownerScopedUserDataPath('libraries', ghostId),
      getStagingRoot: (ghostId) => ownerScopedUserDataPath('library-staging', ghostId),
      createStagingStore: (deps) => new LibraryStagingStore(deps),
      captureMutationOwner: () => captureGhostMutationOwner(),
      beginMutation: (expected) => beginGhostMutation(expected as ActiveAppSession | undefined),
      captureOwnerScope: () => activeOwnerScopeKey(),
      createVault: (deps) => new LibraryVault(deps),
      createSqlService: (deps) => new LibrarySqlService(deps),
      getDiskFreeBytes: (root) => statfsFreeBytes(root),
      workerScriptPath: defaultLibraryDbWorkerPath,
      betterSqliteModulePath: () => resolveBetterSqliteModuleEntry() ?? 'better-sqlite3',
      betterSqliteNativeBinding: resolveBetterSqliteNativeBinding,
      log,
      syncAgentReadonlyExtraDir: syncMivoLibraryExtraDirFromSlot,
      showItemInFolder: (absPath) => {
        shell.showItemInFolder(absPath);
      },
      showSaveDialog: async (opts) => {
        // 另存为由插件自主发起,必须挂可见主壳窗。不能 `getAllWindows()[0]`:
        // 语音 overlay 是 hidden + focusable:false 的 prewarm 窗,经常排在 [0]
        // (bootstrap-electron.ts / authManager.ts 已踩过);macOS sheet 挂上去
        // 用户看不见,saveAsDialogInFlight 却一直占着。无主壳窗 = 失败关闭。
        const candidates = mainShellWindows().filter(
          (window) => window.isVisible() && !window.isMinimized(),
        );
        const focused = BrowserWindow.getFocusedWindow();
        const win =
          focused && !focused.isDestroyed() && candidates.includes(focused)
            ? focused
            : candidates[0];
        if (!win) throw new Error('没有可挂靠的宿主窗口');
        // main 侧 t() 只插值 {{appName}},插件名在调用点替换(与 pick 槽同做法)。
        // Electron SaveDialogOptions.message 仅 macOS;Windows 只看 title,
        // 已核验插件名必须进跨平台标题,否则用户看不到是谁在另存为。
        const title = t('settings.ghosts.saveAs.dialogTitle').replaceAll(
          '{{name}}',
          opts.ghostName,
        );
        const message = t('settings.ghosts.saveAs.dialogMessage').replaceAll(
          '{{name}}',
          opts.ghostName,
        );
        const picked = await dialog.showSaveDialog(win, {
          title,
          message,
          defaultPath: opts.defaultPath,
        });
        return { canceled: picked.canceled, filePath: picked.filePath };
      },
      writeClipboardPng: async (pngBytes) => {
        // 插件要的是外部应用能粘的图像位图,不是 Finder 文件列表。
        // 禁止复用 media:copy-to-clipboard 的 Set-Clipboard / osascript POSIX file 通道。
        const candidates = mainShellWindows().filter(
          (window) => window.isVisible() && !window.isMinimized(),
        );
        if (candidates.length === 0) {
          throw new Error('没有可挂靠的宿主窗口');
        }
        const image = nativeImage.createFromBuffer(pngBytes);
        if (image.isEmpty()) {
          throw new Error('无法把 PNG 字节写成剪贴板位图');
        }
        clipboard.writeImage(image);
      },
    });
    // 面板只读投影(cindy-ghost://<id>/library/<relPath>)的解析器:与电子脑
    // read 同源校验(binding 根 + vault 路径纪律),失败折叠 404。
    setGhostLibraryFileResolver((ghostId, relPath) =>
      librarySlotSingleton
        ? librarySlotSingleton.resolvePanelFilePath(ghostId, relPath)
        : Promise.resolve(null),
    );
  }
  return librarySlotSingleton;
}

/**
 * 迁移执行体(relocate / revert-default 共用):置迁移只读闸 → dispose 会话 →
 * 无数据直改 binding / 有数据走完整状态机 → 再 dispose 让下一请求用新根。
 * 全程持 owner mutation 租约(账号切换在途即抛,不跨 owner 写 binding)。
 */
async function relocateGhostLibraryTo(
  id: string,
  candidate: string,
  opts?: { allowInsideManagedRoot?: boolean },
): Promise<{ ok: boolean; message?: string }> {
  return withGhostLibraryMutation(id, () => relocateGhostLibraryToLocked(id, candidate, opts));
}

async function withGhostLibraryMutation<T>(id: string, operation: () => Promise<T>): Promise<T> {
  const expectedTarget = ghostLibraryDeleteTargetFor(id);
  return getGhostManager().runExclusiveMutation(async () => {
    if (expectedTarget === null || ghostLibraryDeleteTargetFor(id) !== expectedTarget) {
      throwIpcError('PRECONDITION_FAILED', 'Library 对应的 Plugin 或账号已变化，请重试');
    }
    const releaseMutation = beginGhostMutation();
    try {
      return await operation();
    } finally {
      releaseMutation();
    }
  });
}

async function relocateGhostLibraryToLocked(
  id: string,
  candidate: string,
  opts?: { allowInsideManagedRoot?: boolean },
): Promise<{ ok: boolean; message?: string }> {
  const storagePart = libraryStorageKeyFor(id);
  if (!storagePart) return { ok: false, message: '非法插件 id' };
  id = storagePart;
  const slot = getGhostLibrarySlot();
  slot.setRelocating(id, true);
  try {
    await slot.disposeGhost(id);
    const resolution = await getGhostLibraryBindingStore().resolveLibraryRoot(id);
    const fromRoot =
      resolution.kind === 'custom' && resolution.root !== null
        ? resolution.root
        : ownerScopedUserDataPath('libraries', id);
    let fromExists = true;
    try {
      await fs.promises.stat(fromRoot);
    } catch {
      fromExists = false;
    }
    if (!fromExists) {
      // 无数据迁移:直接改 binding(等价 bind)。
      const set = await getGhostLibraryBindingStore().setBinding(
        id,
        candidate,
        (root) => statfsFreeBytes(root),
        {
          allowInsideManagedRoot: opts?.allowInsideManagedRoot,
        },
      );
      await slot.disposeGhost(id);
      await refreshMivoLibraryExtraDirGrant();
      return set.ok ? { ok: true } : { ok: false, message: set.message };
    }
    try {
      await assertLibraryMetaOwner(fromRoot, id);
    } catch {
      return { ok: false, message: 'Library 归属无法确认，请先恢复原位置' };
    }
    const result = await migrateGhostLibrary({
      ghostId: id,
      fromRoot,
      candidate,
      deps: {
        getFile: () => ownerScopedUserDataPath('libraries-binding.json'),
        getManagedRoots: () => [app.getPath('userData')],
        getDefaultRoot: (gid) => ownerScopedUserDataPath('libraries', gid),
        getDiskFreeBytes: (root) => statfsFreeBytes(root),
        // sqlite 走在线 backup/quick_check(主进程受控打开,只读)。
        copySqlite: async (from, to) => {
          const db = createBetterSqliteDatabase(from, { readonly: true });
          try {
            await db.backup(to);
          } finally {
            db.close();
          }
        },
        checkSqliteHealthy: async (abs) => {
          const db = createBetterSqliteDatabase(abs, { readonly: true });
          try {
            const row = db.prepare('PRAGMA quick_check').get() as
              { quick_check?: string } | undefined;
            return row?.quick_check === 'ok';
          } finally {
            db.close();
          }
        },
        log,
      },
      applyBinding: async (c) => {
        const set = await getGhostLibraryBindingStore().setBinding(id, c, undefined, {
          allowInsideManagedRoot: opts?.allowInsideManagedRoot,
        });
        return set.ok ? { ok: true } : { ok: false, message: set.message };
      },
      allowInsideManagedRoot: opts?.allowInsideManagedRoot,
    });
    await slot.disposeGhost(id);
    await refreshMivoLibraryExtraDirGrant();
    return result.ok ? { ok: true } : { ok: false, message: result.message };
  } finally {
    slot.setRelocating(id, false);
  }
}

/**
 * Library 概览(设置页插件详情的数据源):轻量直读 meta/usage(不建会话、
 * 不触发 open 的目录创建),漂移/未声明都给结构化结果,渲染层据此出横幅。
 */
export async function getGhostLibraryOverview(ghostId: string): Promise<GhostLibraryOverview> {
  const ghost = findGhostForInstanceId(ghostId);
  const storagePart = libraryStorageKeyFor(ghostId);
  const supported = ghost?.manifest.library === true;
  if (!storagePart) {
    return {
      supported,
      state: 'unavailable',
      reason: '非法插件 id',
      location: 'default',
      customCandidate: null,
      usedBytes: 0,
      fileCount: 0,
      diskFreeBytes: null,
      softLimitBytes: DEFAULT_LIBRARY_LIMITS.softLimitBytes,
      softLimitExceeded: false,
      orphaned: false,
      legacyLibrary: null,
      legacyLibraryInUse: false,
    };
  }
  await finishPendingLegacyLibraryReattach()?.catch((error: unknown) => {
    log.warn('library reattach recovery failed', { error: error instanceof Error ? error.message : String(error) });
  });
  const store = getGhostLibraryBindingStore();
  const binding = await store.getBinding(storagePart);
  const resolution = await store.resolveLibraryRoot(storagePart);
  const root = resolution.kind === 'custom' && resolution.root !== null
    ? resolution.root
    : ownerScopedUserDataPath('libraries', storagePart);
  let usedBytes = 0;
  let fileCount = 0;
  let orphaned = false;
  let state: GhostLibraryOverview['state'] = 'ready';
  let reason: string | null = null;
  if (resolution.kind === 'custom' && resolution.root === null) {
    state = 'unavailable';
    reason = resolution.drift;
  } else {
    // 已打开的库经 vault 串行链读取 meta/usage，避免 Windows 上设置页裸读与写盘撞锁；
    // 未开会话时走冷读并在瞬时锁冲突时安全降级为暂不可用。
    const liveOverview = await librarySlotSingleton?.readOverviewSnapshot(storagePart, root);
    if (liveOverview) {
      if (liveOverview.meta) {
        if (liveOverview.meta.ghostId !== storagePart) {
          state = 'unavailable';
          reason = 'corrupt';
        } else {
          orphaned = liveOverview.meta.orphaned !== undefined;
          usedBytes = liveOverview.usage?.usedBytes ?? 0;
          fileCount = liveOverview.usage?.fileCount ?? 0;
          state = liveOverview.state;
          reason = liveOverview.reason ?? (liveOverview.usage?.dirty ? 'usage-checkpoint-dirty' : null);
        }
      } else {
        state = 'unavailable';
        reason = liveOverview.reason ?? 'corrupt';
      }
    } else {
      const cold = await readLibraryOverviewCold(root, storagePart);
      state = cold.state;
      reason = cold.reason;
      orphaned = cold.orphaned;
      usedBytes = cold.usedBytes;
      fileCount = cold.fileCount;
    }
  }
  let diskFreeBytes: number | null = null;
  try {
    diskFreeBytes = await statfsFreeBytes(root);
  } catch {
    diskFreeBytes = null;
  }
  return {
    supported,
    state,
    reason,
    location: binding !== null ? 'custom' : 'default',
    customCandidate: binding?.root ?? null,
    usedBytes,
    fileCount,
    diskFreeBytes,
    softLimitBytes: DEFAULT_LIBRARY_LIMITS.softLimitBytes,
    softLimitExceeded: usedBytes > DEFAULT_LIBRARY_LIMITS.softLimitBytes,
    orphaned,
    ...(supported && ghost
      ? await findLegacyLibraryUsage(ghost)
      : { legacyLibrary: null, legacyLibraryInUse: false }),
  };
}

interface LegacyLibraryCandidate {
  kind: 'candidate';
  fromId: string;
  toId: string;
  oldLocation: 'default' | 'custom';
  /** uninstalled = 宿主卸载时留下的库；unknown = 没有宿主身份文件、来源无法证明。 */
  provenance: 'uninstalled' | 'unknown';
  usedBytes: number;
  fileCount: number;
}

/** 一个目录树的文件数与字节数；只用于展示，数到上限即停。 */
async function countLibraryFiles(root: string, limit = 20000): Promise<{ usedBytes: number; fileCount: number }> {
  let usedBytes = 0;
  let fileCount = 0;
  const stack = [root];
  while (stack.length > 0 && fileCount < limit) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) {
        fileCount += 1;
        usedBytes += (await fs.promises.stat(full).catch(() => null))?.size ?? 0;
      }
    }
  }
  return { usedBytes, fileCount };
}

/**
 * An installed instance under a namespaced key may have an older library left
 * under the bare id by an earlier install. A library the host marked as left
 * by an uninstall counts; so does a directory without any host identity
 * (copied in by hand or by a migration script), whose source is unknown. A
 * library with an identity of another owner never counts. The current
 * instance must still use the default location. GhostManager decides whether
 * the bare id is free; `in-use` means another install still runs on it.
 */
async function findLegacyLibraryCandidate(
  ghost: InstalledGhost,
): Promise<LegacyLibraryCandidate | { kind: 'in-use' } | null> {
  const fromId = ghost.manifest.id;
  const toId = installedGhostStoragePart(ghost);
  if (fromId === toId || ghost.manifest.library !== true || !isValidGhostId(fromId)) return null;
  const offer = getGhostManager().bareLibraryOffer(fromId, ghost.namespace ?? null);
  if (offer === 'unavailable') return null;
  const store = getGhostLibraryBindingStore();
  if (await store.getBinding(toId) !== null) return null;
  let oldLocation: 'default' | 'custom' = 'default';
  let root = ownerScopedUserDataPath('libraries', fromId);
  if (await store.getBinding(fromId) !== null) {
    const resolution = await store.resolveLibraryRoot(fromId);
    if (resolution.kind !== 'custom' || resolution.root === null) return null;
    oldLocation = 'custom';
    root = resolution.root;
  }
  const rootStat = await fs.promises.lstat(root).catch(() => null);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) return null;
  if (offer === 'in-use') return { kind: 'in-use' };
  const hostDir = path.join(root, '.cindy-library');
  if (!(await fs.promises.lstat(hostDir).catch(() => null))) {
    const usage = await countLibraryFiles(root);
    if (usage.fileCount === 0) return null;
    return { kind: 'candidate', fromId, toId, oldLocation, provenance: 'unknown', ...usage };
  }
  let meta: { ghostId?: unknown };
  try {
    meta = JSON.parse(await fs.promises.readFile(path.join(hostDir, 'meta.json'), 'utf8')) as typeof meta;
  } catch {
    return null;
  }
  // Nothing runs under the bare id (offer is available), so a library still
  // owned by it was left behind. The uninstall marker is not required: for a
  // custom location it lands under the default root instead.
  if (meta.ghostId !== fromId) return null;
  let usedBytes = 0;
  let fileCount = 0;
  try {
    const usage = await readLibraryUsageSnapshot(root);
    usedBytes = usage?.bytes ?? 0;
    fileCount = usage?.files ?? 0;
  } catch {
    /* 账本缺失按 0 计 */
  }
  return { kind: 'candidate', fromId, toId, oldLocation, provenance: 'uninstalled', usedBytes, fileCount };
}

async function findLegacyLibraryUsage(
  ghost: InstalledGhost,
): Promise<Pick<GhostLibraryOverview, 'legacyLibrary' | 'legacyLibraryInUse'>> {
  try {
    const found = await findLegacyLibraryCandidate(ghost);
    if (found?.kind === 'in-use') return { legacyLibrary: null, legacyLibraryInUse: true };
    return {
      legacyLibrary: found
        ? { usedBytes: found.usedBytes, fileCount: found.fileCount, provenance: found.provenance }
        : null,
      legacyLibraryInUse: false,
    };
  } catch (error) {
    log.warn('legacy library lookup failed', { error: error instanceof Error ? error.message : String(error) });
    return { legacyLibrary: null, legacyLibraryInUse: false };
  }
}

function legacyLibraryReattachDeps(assertCurrent: () => void): LegacyLibraryReattachDeps {
  const ownerKey = activeOwnerScopeKey();
  const store = getGhostLibraryBindingStore();
  return {
    journalFile: () => ownerScopedUserDataPath('library-reattach.json'),
    defaultRoot: (id) => ownerScopedUserDataPath('libraries', id),
    stagingRoot: (id) => ownerScopedUserDataPath('library-staging', id),
    trashRoot: () => ownerScopedUserDataPath('libraries-trash'),
    relocateCustomBinding: (fromId, toId) => store.relocateBinding(fromId, toId),
    assertCustomBindingRelocatable: (fromId, toId) => store.assertCanRelocateBinding(fromId, toId),
    customRoot: async (id) => {
      const binding = await store.getBinding(id, { strict: true });
      return binding ? path.join(binding.root, id) : null;
    },
    relocateMeta: async (root, fromId, toId) => {
      assertCurrent();
      // 接回的目标实例已装好，顺手清掉卸载时留的 orphaned，设置页不用等插件首次打开才自愈。
      await relocateOrAdoptLibraryMeta(root, fromId, toId, async (dir, from, to) => {
        await relocateLibraryMetaOwner(dir, from, to, assertCurrent, { clearOrphaned: true });
      });
    },
    relocateStaging: (root, fromId, toId) =>
      relocateLibraryStagingOwner(root, fromId, toId, ownerKey, assertCurrent),
    assertCurrent,
  };
}

/**
 * Holds the plugin out of the way while both library directories move: the
 * runtime and panels share an in-memory partition whose cache would otherwise
 * be written back over the swapped library.
 */
/**
 * Instances whose partition cache could not be cleared after a library swap.
 * They stay stopped until Cindy restarts, which empties the in-memory
 * partition; panel attach and both runtimes check this before starting.
 */
const libraryRestartRequired = new Set<string>();

function libraryRestartRequiredKey(id: string): string {
  return `${activeOwnerScopeKey()}\0${id}`;
}

function libraryRestartRequiredReason(id: string): string | null {
  return libraryRestartRequired.has(libraryRestartRequiredKey(id))
    ? t('settings.ghosts.library.legacyReattachNeedsRestart')
    : null;
}

/** Close every page still open in a plugin partition and wait until each is gone. */
async function closePartitionPages(partitionSession: Session, timeoutMs = 5_000): Promise<void> {
  const pages = electronWebContents.getAllWebContents()
    .filter((page) => !page.isDestroyed() && page.session === partitionSession);
  await Promise.all(pages.map((page) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('plugin page did not close')), timeoutMs);
    page.once('destroyed', () => {
      clearTimeout(timer);
      resolve();
    });
    page.close();
  })));
}

async function withLibrariesHeld<T>(fromId: string, toId: string, run: () => Promise<T>): Promise<T> {
  const slot = getGhostLibrarySlot();
  const ids = [fromId, toId];
  const ghostBefore = findGhostForInstanceId(toId);
  const swapOwner = getActiveAppSession();
  const partition = ghostBefore
    ? ownerScopedGhostPartitionForInstalledGhost(ghostBefore, swapOwner)
    : null;
  return withPluginHeldForLibrarySwap({
    stopRuntime: async () => {
      const running = {
        browser: getGhostRuntime().stateOf(toId) === 'running',
        node: getGhostNodeRuntimeBroker().stateOf(toId) === 'running',
      };
      getGhostRuntime().stop(toId);
      await stopPluginAppInstance(toId);
      if (ghostBefore) await stopGhostNodeRuntimeForUpdate(ghostBefore, swapOwner);
      else await getGhostNodeRuntimeBroker().stopAndWait(toId);
      return running;
    },
    notifyPanels: (phase) => broadcastGhostWindowPush('ghosts:library-replaced', { id: toId, phase }),
    closePages: async () => {
      if (partition) await closePartitionPages(electronSession.fromPartition(partition));
    },
    holdLibraries: (on) => {
      for (const id of ids) slot.setRelocating(id, on);
    },
    disposeLibraries: async () => {
      for (const id of ids) await slot.disposeGhost(id);
    },
    clearPartitionStorage: async () => {
      if (partition) await electronSession.fromPartition(partition).clearStorageData();
    },
    restartRuntime: (running) => {
      const ghost = findGhostForInstanceId(toId);
      if (!ghost?.enabled || !isGhostAvailableForActiveSession(installedGhostStoragePart(ghost))) return;
      spawnIfResident(ghost);
      const warn = (error: unknown) => log.warn('plugin restart after library reattach failed', {
        id: toId, error: error instanceof Error ? error.message : String(error),
      });
      if (running.browser && !isResidentBrowserGhost(ghost.manifest)) {
        void getGhostRuntime().spawn(ghost).catch(warn);
      }
      if (running.node && ghost.manifest.node?.lifecycle !== 'resident') {
        void getGhostNodeRuntimeBroker().startForRecovery(ghost).catch(warn);
      }
    },
    warn: (message, error) => log.warn(message, {
      id: toId, error: error instanceof Error ? error.message : String(error),
    }),
  }, run).catch((error: unknown) => {
    if (error instanceof LibrarySwapNeedsRestartError) libraryRestartRequired.add(libraryRestartRequiredKey(toId));
    throw error;
  });
}

let pendingLegacyLibraryReattach: Promise<void> | null = null;
/** Owner whose journal is known to be absent; library requests then skip the file read. */
let legacyLibraryReattachClearOwner: string | null = null;
/** The two libraries named by the unfinished journal, once it has been read. */
let legacyLibraryReattachIds: { owner: string; ids: readonly string[] } | null = null;

/**
 * A reattach that stopped midway leaves its journal. Finish it before a
 * library request runs, so neither end is opened half moved. When recovery
 * fails, only the two libraries it names stay closed; with a ghostId, other
 * plugins' requests go on.
 */
function finishPendingLegacyLibraryReattach(ghostId?: string): Promise<void> | undefined {
  if (ghostId !== undefined && isOutsideFailedLegacyLibraryReattach(ghostId)) return undefined;
  const running = runPendingLegacyLibraryReattach();
  if (!running || ghostId === undefined) return running;
  return running.catch((error: unknown) => {
    if (!isOutsideFailedLegacyLibraryReattach(ghostId)) throw error;
  });
}

/** A recovery that failed is retried only by the two libraries it names. */
function isOutsideFailedLegacyLibraryReattach(ghostId: string): boolean {
  const known = legacyLibraryReattachIds;
  if (known === null || known.owner !== activeOwnerScopeKey()) return false;
  return !known.ids.includes(ghostId) && !known.ids.includes(libraryStorageKeyFor(ghostId) ?? ghostId);
}

function runPendingLegacyLibraryReattach(): Promise<void> | undefined {
  if (isAppSessionBoundaryPending()) return undefined;
  if (legacyLibraryReattachClearOwner === activeOwnerScopeKey()) return undefined;
  pendingLegacyLibraryReattach ??= (async () => {
    try {
      const ownerKey = activeOwnerScopeKey();
      const assertCurrent = (): void => {
        if (activeOwnerScopeKey() !== ownerKey || isAppSessionBoundaryPending()) {
          throw new Error('Library reattach owner changed');
        }
      };
      const deps = legacyLibraryReattachDeps(assertCurrent);
      legacyLibraryReattachIds = null;
      const journal = await readLegacyLibraryReattachJournal(deps.journalFile());
      if (journal) {
        legacyLibraryReattachIds = { owner: ownerKey, ids: [journal.fromId, journal.toId] };
        await getGhostManager().runExclusiveMutation(() =>
          withLibrariesHeld(journal.fromId, journal.toId, () => finishLegacyLibraryReattach(journal, deps)));
        await refreshMivoLibraryExtraDirGrant().catch(() => undefined);
      }
      legacyLibraryReattachClearOwner = ownerKey;
      legacyLibraryReattachIds = null;
    } finally {
      pendingLegacyLibraryReattach = null;
    }
  })();
  return pendingLegacyLibraryReattach;
}

/**
 * Settings-page reattach, run after the Main confirmation. The current
 * library goes to the library trash; the old one takes its place.
 */
export async function reattachLegacyLibraryForActiveOwner(
  ghostId: string,
  expectedTarget: string | null,
): Promise<{ ok: boolean; message?: string }> {
  await finishPendingLegacyLibraryReattach();
  return getGhostManager().runExclusiveMutation(async () => {
    const assertCurrent = (): void => {
      if (expectedTarget === null || ghostLibraryDeleteTargetFor(ghostId) !== expectedTarget) {
        throw new Error('Library 对应的 Plugin 或账号已变化，请重新操作');
      }
    };
    assertCurrent();
    const ghost = findGhostForInstanceId(ghostId);
    const found = ghost ? await findLegacyLibraryCandidate(ghost) : null;
    if (found?.kind !== 'candidate') return { ok: false, message: '没有可以接回的作品数据' };
    const candidate = found;
    assertCurrent();
    // A failure midway leaves the journal; the next library request finishes it.
    legacyLibraryReattachClearOwner = null;
    await withLibrariesHeld(candidate.fromId, candidate.toId, () =>
      startLegacyLibraryReattach(
        { fromId: candidate.fromId, toId: candidate.toId, oldLocation: candidate.oldLocation, now: Date.now() },
        legacyLibraryReattachDeps(assertCurrent),
      ));
    legacyLibraryReattachClearOwner = activeOwnerScopeKey();
    await refreshMivoLibraryExtraDirGrant().catch((error) => {
      log.warn('library extraDirs reattach sync failed', {
        ghostId: candidate.toId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return { ok: true };
  });
}

function ghostLibraryDeleteTargetFor(ghostId: string): string | null {
  if (isAppSessionBoundaryPending()) return null;
  const approvedTarget = ghostInstallMutationTargetFor(ghostId);
  if (approvedTarget !== null) return approvedTarget;
  const ghost = findGhostForInstanceId(ghostId);
  return JSON.stringify([
    activeOwnerScopeKey(),
    ghost?.dir ?? null,
    ghost?.manifest.id ?? null,
    ghostInstallApprovalToken(ghost?.approval),
    ghost ? deliveryNamespaceFields(ghost) : null,
  ]);
}

/**
 * 删除 Library(设置页独立确认后的执行体;与卸载是两个操作):作废运行会话,
 * 库根 rename 进 owner 级回收站(30 天回滚窗),撤销 binding。调用方(设置页
 * IPC,后续 commit 接线)必须先取得用户对「删除作品数据」的独立破坏性确认。
 */
export async function deleteGhostLibraryForActiveOwner(
  ghostId: string,
  expectedTarget = ghostLibraryDeleteTargetFor(ghostId),
): Promise<{ ok: boolean; message?: string }> {
  return getGhostManager().runExclusiveMutation(() =>
    deleteGhostLibraryLocked(ghostId, expectedTarget),
  );
}

async function deleteGhostLibraryLocked(
  ghostId: string,
  expectedTarget: string | null,
): Promise<{ ok: boolean; message?: string }> {
  const storagePart = libraryStorageKeyFor(ghostId);
  if (!storagePart) return { ok: false, message: '非法插件 id' };
  const assertCurrent = (): void => {
    if (expectedTarget === null || ghostLibraryDeleteTargetFor(ghostId) !== expectedTarget) {
      throw new Error('Library 对应的 Plugin 或账号已变化，请重新确认删除');
    }
  };
  assertCurrent();
  const slot = getGhostLibrarySlot();
  slot.setRelocating(storagePart, true);
  try {
    await slot.disposeGhost(storagePart);
    assertCurrent();
    const result = await trashGhostLibrary(storagePart, {
      // 默认根与自定义根都经 binding store 的解析口径(漂移时返回 null → 上层
      // 引导恢复位置,不误删)。
      resolveLibraryRoot: async (id) => {
        const resolution = await getGhostLibraryBindingStore().resolveLibraryRoot(id);
        assertCurrent();
        const root = resolution.kind === 'custom' ? resolution.root : ownerScopedUserDataPath('libraries', id);
        if (!root) return null;
        try {
          await assertLibraryMetaOwner(root, id);
        } catch {
          return null;
        }
        assertCurrent();
        return root;
      },
      trashRoot: () => {
        assertCurrent();
        return ownerScopedUserDataPath('libraries-trash');
      },
      removeBinding: async (id) => {
        assertCurrent();
        await getGhostLibraryBindingStore().removeBinding(id);
      },
      log,
    });
    if (result.ok) {
      await refreshMivoLibraryExtraDirGrant().catch((error) => {
        log.warn('library extraDirs delete sync failed', {
          ghostId: storagePart,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return { ok: true };
    }
    return { ok: false, message: result.message };
  } finally {
    slot.setRelocating(storagePart, false);
  }
}

let libraryBindingStoreSingleton: LibraryBindingStore | null = null;

/** library 能力的 binding store(单例:读-改-写互斥要落在同一实例链上)。 */
export function getGhostLibraryBindingStore(): LibraryBindingStore {
  if (!libraryBindingStoreSingleton) {
    libraryBindingStoreSingleton = new LibraryBindingStore({
      getFile: () => ownerScopedUserDataPath('libraries-binding.json'),
      getManagedRoots: () => [app.getPath('userData')],
      getDefaultRoot: (ghostId) => ownerScopedUserDataPath('libraries', ghostId),
      log,
    });
  }
  return libraryBindingStoreSingleton;
}

/** Member-publisher slugs are host identities; plugin name prefixes grant nothing. */
function rejectReservedPublisherSlug(id: string): void {
  if (!isReservedConnectionPluginSlug(id)) return;
  throwIpcError('GHOST_ID_RESERVED', `id "${id}" 是主机保留的发布者身份,不可装入`);
}

function rejectReservedGhostId(id: string): void {
  rejectReservedPublisherSlug(id);
}

/**
 * 自定义市场（Git / 本地源）装入前的保留前缀闸。与服务端市场不同，自定义源
 * 的包字节未经 plugin-server 绑定，不享受官方前缀豁免，语义同本地 .cindy 装入。
 */
export function rejectReservedGhostIdForCustomMarket(id: string): void {
  rejectReservedGhostId(id);
}

/**
 * tokenBroker 企业凭据·装入闸。按企业绑定的安装事实判定，名称不授予资格。
 * 不区分 dev/packaged:broker 是服务端资产,dev 也不豁免。
 */
function rejectUnauthorizedTokenBroker(
  manifest: GhostManifest,
  overrides?: GhostFirstPartyFactsOverrides,
): void {
  const brokered = (manifest.network?.secrets ?? []).some(
    (s) => s.oauth?.tokenBroker !== undefined,
  );
  if (!brokered) return;
  if (isGhostTokenBrokerAuthorized(manifest.id, 'install', overrides)) return;
  const authorizationError = ghostTokenBrokerInstallError();
  throwIpcError(
    authorizationError.code,
    `id "${manifest.id}" 声明了 oauth.tokenBroker——${authorizationError.reason}`,
  );
}

/** 新包装入准入；批准 receipt / 已装目录回读不经过这里。 */
function rejectBrokerWithoutDeclaredRedirectPort(manifest: GhostManifest): void {
  const error = ghostBrokerRedirectPortInstallError(manifest);
  if (error) throwIpcError(error.code, error.reason);
}

/** install 失败分类 → IPC 错误码。 */
function throwInstallError(rejection: InstallRejection): never {
  switch (rejection.code) {
    case 'source-not-found':
      throwIpcError('NOT_FOUND', rejection.reason);
    case 'file-invalid':
      throwIpcError('GHOST_FILE_INVALID', rejection.reason);
    case 'host-unsupported':
      throwIpcError('GHOST_HOST_UNSUPPORTED', rejection.reason);
    case 'already-installed':
      throwIpcError('ALREADY_EXISTS', rejection.reason);
    case 'not-installed':
      throwIpcError('NOT_FOUND', rejection.reason);
    case 'command-conflict':
      throwIpcError('GHOST_COMMAND_CONFLICT', rejection.reason);
    case 'state-changed':
      throwIpcError('PRECONDITION_FAILED', rejection.reason);
    case 'namespace-migration-pending':
      throwIpcError('PRECONDITION_FAILED', rejection.reason);
    case 'uninstall-cleanup-pending':
      throwIpcError('GHOST_REINSTALL_CLEANUP_PENDING', rejection.reason);
    case 'uninstall-startup-cleanup-pending':
      throwIpcError('GHOST_REINSTALL_STARTUP_CLEANUP_PENDING', rejection.reason);
    default:
      throwIpcError('INTERNAL', rejection.reason);
  }
}

/** uninstall 失败分类 → IPC 错误码。 */
function throwUninstallError(rejection: UninstallRejection): never {
  switch (rejection.code) {
    case 'invalid-id':
      throwIpcError('INVALID_PARAMS', rejection.reason);
    case 'not-installed':
      throwIpcError('NOT_FOUND', rejection.reason);
    case 'feature-retired':
    case 'approval-required':
      throwIpcError('PRECONDITION_FAILED', rejection.reason);
    default:
      throwIpcError('INTERNAL', rejection.reason);
  }
}

/** All desktop deliveries use the same package commit and instance lock. */
export const installAndDock = createDesktopGhostPackageInstaller({
  reject: rejection => throwInstallError(rejection),
  rememberAddition: instanceKey => recordGhostAdded(instanceKey),
  startIfResident: ghost => spawnIfResident(ghost),
  bindUsage: ghost => bindPluginUsage(ghost),
  warn: message => log.warn(message),
});

type InspectedGhostPackage = Exclude<
  Awaited<ReturnType<GhostManager['inspect']>>,
  { rejection: InstallRejection }
>;

function ghostSourceStateArchiveId(_ghost: InstalledGhost): string {
  return allocateArchiveInstanceKey();
}

function readLocalGhostUpdateSource(
  manager: GhostManager,
  previousGhost: InstalledGhost,
  inspected: InspectedGhostPackage,
  installOrigin?: 'agent-forge',
): GhostLocalUpdateSourceDecision & {
  marketRecord: PluginMarketInstallationRecord | null;
  authorizationOverrides: GhostFirstPartyFactsOverrides;
} {
  const pendingUninstall = manager.startupUninstallRejection(installedGhostPhysicalRelId(previousGhost));
  if (pendingUninstall) throwInstallError(pendingUninstall);
  const instanceId = installedGhostStoragePart(previousGhost);
  const receipt = previousGhost.approval.state === 'approved'
    ? manager.readApprovedInstallReceipt(instanceId, previousGhost.approval.revision)
    : null;
  let marketRecord: PluginMarketInstallationRecord | null;
  try {
    marketRecord = getPluginMarketLedger().bind(
      ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
    ).installationForPlugin({
      ghostId: previousGhost.manifest.id,
      ...deliveryNamespaceFields(previousGhost),
    });
  } catch {
    throwIpcError('INTERNAL', 'Unable to verify the installed Plugin source');
  }
  if (previousGhost.namespace === null && marketRecord?.installed && marketRecord.source === 'market')
    throwIpcError('PRECONDITION_FAILED', '市场版不能被本地开发包覆盖，请安装 local 开发副本');
  const nextOrigin = installOrigin ?? 'manual';
  const decision = classifyGhostLocalUpdateSource({
    existingSourceChanged: Boolean(marketRecord?.installed),
    nextInstallOrigin: nextOrigin,
    previousApprovedReceipt: receipt,
    inspectedPackage: {
      ghostId: inspected.manifest.id,
      namespace: hasDeliveryNamespace(previousGhost) ? previousGhost.namespace : null,
      packageSha256: inspected.packageSha256,
      trust: inspected.trust,
    },
  });
  return {
    ...decision,
    marketRecord,
    authorizationOverrides: {
      ...(hasDeliveryNamespace(previousGhost) ? { namespace: previousGhost.namespace } : {}),
      installOrigin: nextOrigin,
      marketRecord: null,
      trustedSource: null,
      legacyFirstPartyEligible: decision.legacyFirstPartyEligible,
    },
  };
}

/**
 * 原位更新前停止旧插件的 Node 进程。等不到退出时更新放弃、旧版本原样留着；此时不能马上恢复
 * (旧进程可能仍在，会出现两份后台进程)，但也不能让插件一直停着：等这些进程真正退出后，
 * 若装着的仍是同一份旧版本，就走「该在场了」的统一入口恢复它，并解除任务引擎的启动闸。
 */
async function stopGhostNodeRuntimeForUpdate(
  previousGhost: InstalledGhost,
  expectedOwner = getActiveAppSession(),
  reason?: 'plugin-update',
): Promise<void> {
  const instanceId = installedGhostStoragePart(previousGhost);
  const broker = getGhostNodeRuntimeBroker();
  try {
    await broker.stopAndWait(instanceId, reason);
  } catch (error) {
    broker.whenProcessesExited(instanceId, () => {
      if (!isSameGhostMutationOwner(expectedOwner)) return;
      const current = findGhostForInstanceId(instanceId);
      if (!current?.enabled ||
          current.dir !== previousGhost.dir ||
          current.manifest.version !== previousGhost.manifest.version ||
          ghostInstallApprovalToken(current.approval) !== ghostInstallApprovalToken(previousGhost.approval)) {
        return;
      }
      log.info('restoring plugin after its processes exited following a failed update stop', { ghostId: instanceId });
      spawnIfResident(current);
    });
    throw error;
  }
}

/**
 * 本地包原位更新的共享事务。调用方必须已经持有 owner lease 和对应 ghostId
 * 的安装锁；Renderer 导入与 Forge 显式安装共用，避免两条路径在运行时、OAuth、
 * 市场来源解绑和失败恢复上产生漂移。
 */
async function updateLocalGhostPackageLocked(
  manager: GhostManager,
  cindyFilePath: string,
  inspected: InspectedGhostPackage,
  expectedPackageSha256: string,
  expectedInstalledApproval: string,
  expectedInstalledInstanceId: string,
  consent: GhostInstallConsentDecision,
  installOrigin?: 'agent-forge',
  isCurrent?: () => boolean,
  expectedSourceChanged?: boolean,
  manifestSource?: 'stored-release',
): Promise<InstalledGhost> {
  if (isCurrent?.() === false) {
    throwIpcError(
      'PRECONDITION_FAILED',
      '任务权限已变化，这次插件安装授权已失效。请用当前任务权限重试。',
    );
  }
  const mutationOwner = captureGhostMutationOwner();
  const runtime = getGhostRuntime();
  const marketLedger = getPluginMarketLedger().bind(
    ownerScopedUserDataPath('plugin-market', 'ledger.v1.json'),
  );
  const previousGhost = findInstalledGhostForLocalUpdate(
    manager.list(), inspected.manifest.id, expectedInstalledInstanceId, expectedInstalledApproval,
  );
  if (!previousGhost) throwIpcError('PRECONDITION_FAILED', '目标插件实例已变化，请刷新后重试');
  if (installOrigin !== 'agent-forge' && isOrganizationPluginNamespace(previousGhost.namespace)) {
    throwIpcError('PRECONDITION_FAILED', '本地文件不能更新企业插件实例，请安装 local 开发副本');
  }
  const instanceId = installedGhostStoragePart(previousGhost);
  // 锁内按真实包与现读受体复核锁外求得的确认；熄灯之前拒绝，不打断正在用的旧版本。
  const approval = verifyGhostPackageApproval(consent, previousGhost, inspected.manifest, expectedPackageSha256);
  const { marketRecord, sourceChanged, authorizationOverrides } = readLocalGhostUpdateSource(
    manager, previousGhost, inspected, installOrigin,
  );
  if (expectedSourceChanged !== undefined && sourceChanged !== expectedSourceChanged)
    throwIpcError('PRECONDITION_FAILED', '插件来源在确认后已变化，请重新选择');
  if (sourceChanged) assertGhostRelocationIdle(instanceId);
  rejectUnauthorizedTokenBroker(inspected.canonicalManifest, authorizationOverrides);
  const releaseSync = pluginDeviceSync.beginMutation(instanceId);
  let releaseBrowserUpdate: (() => void) | undefined;
  try {
    releaseBrowserUpdate = await getGhostBrowserExtensionSlot().prepareUpdate(instanceId);
    const recheckOwner = beginGhostMutation(mutationOwner);
    recheckOwner();
    if (isCurrent?.() === false) throwIpcError('PRECONDITION_FAILED', 'Plugin install authorization changed');
    assertGhostEngineInterruptionConsent(consent, previousGhost);
    runtime.stop(instanceId);
    // 等待失败表示旧进程仍可能存活；此时不能立即恢复 resident，否则会产生
    // 两份后台进程。待全部旧进程真实 exit 且本插件未再被停用/变更时自动解除启动闸。
    await stopGhostNodeRuntimeForUpdate(previousGhost, mutationOwner, 'plugin-update');
    try {
      await stopPluginAppInstance(instanceId);
    } catch (error) {
      spawnIfResident(previousGhost);
      throw error;
    }
    // 用户已明确选择了这份本地真实包：同 id 可以原位替换，市场来源不是永久所有权。
    // 替换前先切断旧市场更新路由；用户状态由安装事务隔离归档，落位失败再恢复。
    const previousPageSourceKey = getPluginSessionCleanupKey(previousGhost);
    const detachMarketRecord = Boolean(marketRecord?.installed);
    const restoreMarketRecord = (): void => {
      if (!detachMarketRecord || !marketRecord) return;
      try {
        // 来源解绑不触碰 opt-out，失败恢复同样只恢复旧路由；用户过去的显式
        // 卸载决定因此既不会被新增，也不会被清除。
        marketLedger.restoreInstallation(marketRecord);
      } catch (error) {
        // 恢复失败时保持路由失效是安全降级：不能让旧市场自动覆盖用户明确选择的本地包。
        log.error('failed to restore Plugin market provenance after local update failure', {
          ghostId: inspected.manifest.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    if (detachMarketRecord && marketRecord) {
      try {
        // 先持久化切断自动更新路由，再改真实包。普通本地/Forge 换源不是
        // 用户显式卸载，不得产生 default-install opt-out。
        marketLedger.markRemovedRecord(marketRecord, null);
      } catch (error) {
        restoreMarketRecord();
        spawnIfResident(previousGhost);
        log.warn('failed to detach Plugin market provenance before local update', {
          ghostId: inspected.manifest.id,
          error: error instanceof Error ? error.message : String(error),
        });
        throwIpcError('INTERNAL', 'Unable to detach the installed Plugin source');
      }
    }
    getGhostAgentSlot().clearGhost(instanceId);
    getGhostErrandSlot().clearGhost(instanceId);
    const archiveUpdateOption = sourceChanged ? { sourceStateArchiveId: ghostSourceStateArchiveId(previousGhost) } : {};
    let result: Awaited<ReturnType<typeof manager.update>>;
    let packagePlaced = false;
    try {
      result = await manager.update(cindyFilePath, {
          withCredentialMutation: sourceChanged ? undefined : run => withActiveOwnerGhostOauthMutationLock(instanceId, run),
          manifestSource,
          ...approval,
          expectedInstalledApproval,
          expectedInstalledInstanceId: instanceId,
          installOrigin: installOrigin ?? 'manual',
          ...archiveUpdateOption,
          ...deliveryNamespaceFields(previousGhost),
          beforePackageCommit: () => {
            if (isCurrent?.() === false) throwIpcError('PRECONDITION_FAILED', 'Plugin operation is no longer current');
            return getGhostOauthAccountManager().prepareAccountsForChangedClients(
              previousGhost.manifest, inspected.canonicalManifest, instanceId,
            );
          },
          onPackagePlaced: () => {
            packagePlaced = true;
          },
        });
    } catch (err) {
      if (!packagePlaced) {
        restoreMarketRecord();
        spawnIfResident(previousGhost);
        throw err;
      }
      const placed = findInstalledGhostByInstanceId(manager.list(), instanceId) ??
        manager.list().find((ghost) => ghost.dir === previousGhost.dir);
      if (!placed) throw err;
      log.warn('local ghost post-placement notification failed', {
        ghostId: inspected.manifest.id,
        error: err instanceof Error ? err.message : String(err),
      });
      result = { ghost: placed };
    }
    if ('rejection' in result) {
      // 回滚失败时安装目录可能已是新字节或缺失，不能恢复旧 runtime 或旧市场来源路由。
      if (!(result.rejection.code === 'io' && result.rejection.rollbackFailed)) {
        restoreMarketRecord();
        spawnIfResident(previousGhost);
      }
      throwInstallError(result.rejection);
    }
    runtime.resetFuse(instanceId);
    if (result.ghost.namespaceState === 'unconfirmed') {
      recheckOwner();
      result = { ghost: await manager.confirmUpdatedInstanceNamespace(result.ghost) };
    }
    try {
      await clearStalePluginPageActivityOnKeyChange(
        {
          pluginId: instanceId,
          sourceKey: previousPageSourceKey,
          ...(archiveUpdateOption.sourceStateArchiveId
            ? { archivedPluginId: archiveUpdateOption.sourceStateArchiveId }
            : {}),
        },
        {
          pluginId: installedGhostStoragePart(result.ghost),
          sourceKey: getPluginSessionInstallationKey(result.ghost),
          approvalRevision: result.ghost.approval.state === 'approved' ? result.ghost.approval.revision : undefined,
        },
        pluginPageActivityCleaner,
      );
    } catch {
      log.warn('Could not clear stale activity for updated plugin pages', { id: archiveUpdateOption.sourceStateArchiveId ?? instanceId });
    }
    spawnIfResident(result.ghost);
    await bindPluginUsage(result.ghost,
      !detachMarketRecord && previousGhost?.approval.state === 'approved' ? previousGhost.approval.revision : undefined);
    return result.ghost;
  } finally {
    releaseBrowserUpdate?.();
    try { broadcastGhostsChanged(manager.list()); }
    finally { releaseSync(); }
  }
}

/** Developer supervisor post-promotion only. Never updates a public/org copy. */
export async function updatePersonalLocalPlugins() {
  if (app.isPackaged || !ownsPersonalBuildMonitor())
    throw new Error('Personal plugin updates require the developer supervisor');
  const owner = captureGhostMutationOwner();
  const scope = activeOwnerScopeKey();
  const isCurrent = () => activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending();
  if (!owner.dataOwnerId) return { state: 'deferred', reason: 'No active data owner' };
  const manager = getGhostManager();
  return applyPersonalPluginUpdates(path.join(app.getAppPath(), 'resources', 'personal-plugins'), {
    isCurrent,
    findLocal: id => findInstalledGhostForDeliveryTarget(manager.list(), { ghostId: id, namespace: LOCAL_PLUGIN_NAMESPACE }),
    update: async (target, source, entry) => {
      const release = beginGhostMutation(owner);
      let temp: string | undefined;
      try {
        const recordFile = ownerScopedUserDataPath('personal-plugins', 'applied', `${entry.id}.json`);
        let previous: { sourceHash?: string; revision?: string; installedHash?: string } = {};
        try { previous = JSON.parse(await fs.promises.readFile(recordFile, 'utf8')); } catch { /* First use or incomplete report: verify through the installer. */ }
        if (previous.sourceHash === entry.contentHash && previous.revision === ghostInstallApprovalToken(target.approval) &&
            previous.installedHash === await personalPluginContentHash(target.dir)) return target;
        temp = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'cindy-personal-plugin-'));
        const approval = ghostInstallApprovalToken(target.approval), instance = installedGhostStoragePart(target);
        const file = path.join(temp, 'update.cindy');
        const packed = await packGhostDirToFile(source, file, source);
        if (!packed.ok) throw new Error(packed.message);
        if (await personalPluginContentHash(source) !== entry.contentHash) throw new Error('Personal plugin source changed while packing');
        const inspected = await manager.inspect(file);
        if ('rejection' in inspected) throwInstallError(inspected.rejection);
        if (inspected.manifest.id !== entry.id || inspected.manifest.version !== entry.version) throw new Error('Personal plugin package identity changed');
        return await withGhostInstallLock(entry.id, async () => {
          if (!isCurrent()) throw new Error('Personal plugin owner changed');
          const current = findInstalledGhostForLocalUpdate(manager.list(), entry.id, instance, approval);
          if (!current || current.namespace !== LOCAL_PLUGIN_NAMESPACE || current.namespaceState !== 'confirmed') throw new Error('Personal local installation changed');
          assertGhostRelocationIdle(instance);
          const receipt = current.approval.state === 'approved' ? manager.readApprovedInstallReceipt(instance, current.approval.revision) : null;
          const origin = receipt?.installOrigin === 'agent-forge' ? 'agent-forge' as const : undefined;
          const updateSource = readLocalGhostUpdateSource(manager, current, inspected, origin);
          if (updateSource.sourceChanged) throw new Error('Personal plugin update requires explicit source-change confirmation');
          const consent = await obtainGhostInstallConsent({ mode: 'automatic' }, current, inspected.manifest, inspected.packageSha256);
          // Preserve a verified code-only recovery package; credentials and data
          // remain owned by the existing installer/instance and are not copied.
          const backup = await snapshotInstalledGhostPackage(instance, { listInstalled: () => [current] });
          if (backup.status !== 'prepared') throw new Error('Unable to preserve the previous local plugin package');
          const backupHash = createHash('sha256').update(backup.bytes).digest('hex');
          const backupFile = ownerScopedUserDataPath('personal-plugins', 'backups', `${entry.id}-${backupHash}.cindy`);
          await fs.promises.mkdir(path.dirname(backupFile), { recursive: true, mode: 0o700 });
          try { await fs.promises.writeFile(backupFile, backup.bytes, { flag: 'wx', mode: 0o600, flush: true }); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
          if (createHash('sha256').update(await fs.promises.readFile(backupFile)).digest('hex') !== backupHash)
            throw new Error('Previous personal plugin backup verification failed');
          const backupInspection = await manager.inspect(backupFile);
          if ('rejection' in backupInspection) throwInstallError({
            ...backupInspection.rejection,
            reason: `Previous plugin backup cannot be imported; keeping the current installation: ${backupInspection.rejection.reason}`,
          });
          if (!isCurrent()) throw new Error('Personal plugin owner changed');
          assertGhostRelocationIdle(instance);
          const updated = await updateLocalGhostPackageLocked(manager, file, inspected, inspected.packageSha256,
            approval, instance, consent, origin, isCurrent, false);
          const actual = findInstalledGhostByInstanceId(manager.list(), instance);
          const installedReceipt = actual?.approval.state === 'approved' ? manager.readApprovedInstallReceipt(instance, actual.approval.revision) : null;
          if (!actual || installedReceipt?.packageSha256 !== inspected.packageSha256) throw new Error('Personal plugin installed package verification failed');
          const installedHash = await personalPluginContentHash(actual.dir);
          await fs.promises.mkdir(path.dirname(recordFile), { recursive: true, mode: 0o700 });
          atomicWriteFileSync(recordFile, JSON.stringify({ version: 1, sourceHash: entry.contentHash,
            revision: ghostInstallApprovalToken(actual.approval), installedHash, backupFile,
            packageSha256: inspected.packageSha256, at: Date.now() }));
          return updated;
        });
      } finally {
        try { if (temp) await fs.promises.rm(temp, { recursive: true, force: true }); }
        finally { release(); }
      }
    },
  });
}

/**
 * Forge 的显式安装入口。确认在 owner 租约外求得；落位前再取安装锁，并与
 * Renderer 本地导入共用相同安装/更新事务。调用方必须先复核精确包哈希。
 */
export async function installOrUpdateLocalGhostPackageFromForge(
  cindyFilePath: string,
  expected: {
    ghostId: string;
    packageSha256: string;
    /** 向发起安装的任务投确认卡；Agent 安装无论任务权限档都要用户确认。 */
    consentPrompt: GhostInstallConsentPrompt;
    /** packing 租约内捕获的 owner；确认与等锁都不持租约，落位前用这份身份取新租约。 */
    mutationOwner: ActiveAppSession;
    isCurrent?: () => boolean;
    targetInstanceId?: string;
    installCopy?: boolean;
    namespace?: string | null;
  },
): Promise<{ ghost: InstalledGhost; action: 'installed' | 'updated'; sourceChanged?: boolean }> {
  const manager = getGhostManager();
  const inspected = await manager.inspect(cindyFilePath);
  if ('rejection' in inspected) throwInstallError(inspected.rejection);
  if (
    inspected.manifest.id !== expected.ghostId ||
    inspected.packageSha256 !== expected.packageSha256
  ) {
    throwIpcError('GHOST_FILE_INVALID', '插件文件在打包后发生了变化，请重新安装');
  }
  rejectReservedGhostId(inspected.manifest.id);
  rejectBrokerWithoutDeclaredRedirectPort(inspected.manifest);

  // Revalidate the packing owner before exposing installed-instance choices.
  // Release immediately: no lease may span the user's confirmation.
  const releaseInspection = beginGhostMutation(expected.mutationOwner);
  releaseInspection();
  if (expected.isCurrent?.() === false) throwIpcError('PRECONDITION_FAILED', 'Plugin operation is no longer current');
  const authState = getAuthState();
  const user = authState.isAuthenticated ? authState.user : null;
  const membershipKind = user?.membershipKind ?? 'personal';
  const installOrigin = forgeInstallOriginForMembership(membershipKind);
  const currentNamespace = membershipKind === 'org' && user?.orgSlug && isValidPluginNamespace(user.orgSlug) ? user.orgSlug : null;
  const target = resolveForgeInstallTarget(manager.list(), inspected.manifest.id, currentNamespace, expected);
  const forgeNamespace = target.namespace;
  const existingForForge = target.installed;
  const receiverApproval = existingForForge ? ghostInstallApprovalToken(existingForForge.approval) : null;
  const updateSource = existingForForge ? readLocalGhostUpdateSource(manager, existingForForge, inspected, installOrigin) : null;
  const targetContext = ghostInstallTargetContext(manager.list(), inspected.manifest.id, forgeNamespace, existingForForge, updateSource?.sourceChanged === true);
  // A same-id install in another namespace is a new instance, not an update.
  if (!existingForForge && !isValidNewGhostId(inspected.manifest.id)) {
    throwIpcError('GHOST_FILE_INVALID', '新建插件 id 必须以小写字母开头，只能包含小写字母、数字和连字符，最长 32 个字符');
  }
  rejectUnauthorizedTokenBroker(inspected.canonicalManifest, updateSource
    ? updateSource.authorizationOverrides
    : {
    ...(installOrigin ? { installOrigin } : {}),
    namespace: forgeNamespace ?? null,
  });
  // 首装与扩权更新先在任务里请用户确认；权限没变多的更新不打扰。
  const consent = await obtainGhostInstallConsent(
    { mode: 'prompt', prompt: expected.consentPrompt, initiator: 'agent', origin: 'forge', trust: inspected.trust.level,
      force: targetContext.sourceChanged,
      target: targetContext },
    existingForForge,
    inspected.manifest,
    inspected.packageSha256,
  );
  const confirmFacts = forgeOidcInstallConfirmFacts(inspected.manifest, forgeNamespace === null || forgeNamespace === LOCAL_PLUGIN_NAMESPACE ? 'personal' : membershipKind);
  if (confirmFacts) {
    let confirmed = false;
    try {
      confirmed = await ensureForgeOidcInstallConfirmBridge().request(confirmFacts);
    } catch {
      throwIpcError('PRECONDITION_FAILED', '当前无法显示企业身份使用确认，请稍后重试');
    }
    if (!confirmed) {
      throwIpcError('MUTATION_CANCELLED', '用户取消了企业身份插件安装');
    }
  }
  if (expected.isCurrent?.() === false) {
    throwIpcError(
      'PRECONDITION_FAILED',
      '任务权限已变化，这次插件安装授权已失效。请用当前任务权限重试。',
    );
  }

  return withGhostInstallLock(inspected.manifest.id, async () => {
    if (expected.isCurrent?.() === false) {
      throwIpcError(
        'PRECONDITION_FAILED',
        '任务权限已变化，这次插件安装授权已失效。请用当前任务权限重试。',
      );
    }
    // 确认已在 owner 租约外完成；落位再用 packing 时钉住的 owner 取租约。
    const releaseMutation = beginGhostMutation(expected.mutationOwner);
    try {
      const installed = findInstalledGhostForDeliveryTarget(
        manager.list(),
        { ghostId: inspected.manifest.id, namespace: forgeNamespace },
      );
      if ((installed ? ghostInstallApprovalToken(installed.approval) : null) !== receiverApproval ||
          (installed && existingForForge && installedGhostStoragePart(installed) !== installedGhostStoragePart(existingForForge))) {
        throwIpcError('PRECONDITION_FAILED', '目标插件在确认后已变化，请重新选择');
      }
      if (!installed) {
        return {
          ghost: await installAndDock(manager, cindyFilePath, {
            ghostId: inspected.manifest.id,
            enable: true,
            expectedPackageSha256: expected.packageSha256,
            consent: { decision: consent, manifest: inspected.manifest },
            ...(installOrigin ? { installOrigin } : {}),
            namespace: forgeNamespace,
          }).then((ghost) => {
            try {
              markGhostRecommendationInstalled(installedGhostStoragePart(ghost));
            } catch {
              log.warn('ghost recommendation install history unavailable');
            }
            return ghost;
          }),
          action: 'installed',
        };
      }
      return {
        ghost: await updateLocalGhostPackageLocked(
          manager,
          cindyFilePath,
          inspected,
          expected.packageSha256,
          ghostInstallApprovalToken(installed.approval),
          installedGhostStoragePart(installed),
          consent,
          installOrigin,
          expected.isCurrent,
          updateSource?.sourceChanged,
        ),
        action: 'updated',
        sourceChanged: updateSource?.sourceChanged === true,
      };
    } finally {
      releaseMutation();
    }
  });
}

/**
 * Plugin 市场专用装入入口。市场包已由 plugin-server 绑定到稳定 Plugin ID，
 * 因而允许官方保留前缀；本地与市场入口都只保留发布者身份 slug 校验。
 * tokenBroker 门控、原子换目录、布局停靠与运行时重启保持和本地安装一致。
 */
export interface MarketGhostPackageCommitEvidence {
  /** SHA-256 of the exact ghost.json entry bytes bound to the accepted package. */
  rawManifestSha256: string;
  /** Digest format read by released clients; derived from the same package entry. */
  legacyManifestDigest: string;
  /** Locale-independent Manifest parsed from those same package entry bytes. */
  canonicalManifest: GhostManifest;
}

/**
 * An organization market install may find a library left under the bare id by
 * an earlier install whose source cannot be proven, such as a local package.
 * Ask before reattaching it. Market evidence reattaches without asking.
 */
export async function confirmLegacyLibraryReattach(plugin: {
  ghostId: string;
  namespace: string | null;
  pluginId: string;
  name: string;
}): Promise<boolean> {
  const { ghostId, namespace, pluginId } = plugin;
  if (namespace === null || !isValidGhostId(ghostId)) return false;
  if (!getGhostManager().canOfferBareReclaim(ghostId, namespace, pluginId)) return false;
  if (getNamespaceMigrationHost().canReclaimLegacyBareInstance({ ghostId, namespace, pluginId })) return false;
  const leftover = fs.existsSync(ownerScopedUserDataPath('libraries', ghostId)) ||
    (await getGhostLibraryBindingStore().getBinding(ghostId)) !== null;
  if (!leftover) return false;
  const options = {
    type: 'question' as const,
    title: t('settings.ghosts.library.reattachTitle'),
    message: t('settings.ghosts.library.reattachTitle'),
    detail: `${plugin.name}\n\n${t('settings.ghosts.library.reattachDescription')}`,
    buttons: [
      t('settings.ghosts.library.reattachConfirm'),
      t('settings.ghosts.library.reattachSkip'),
    ],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  };
  const parent = mainShellWindows().find((window) => window.isVisible() && !window.isMinimized());
  const decision = parent
    ? await dialog.showMessageBox(parent, options)
    : await dialog.showMessageBox(options);
  return decision.response === 0;
}

export async function installOrUpdateMarketGhostPackage(
  cindyFilePath: string,
  expected: {
    ghostId: string;
    simulatorPreviousRelId?: string;
    simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
    version: string;
    namespace?: string | null;
    sourceChanged?: boolean;
    /** receipt 模型并发护栏:更新分支比对 receipt 派生 token(与 main 硬化叠加,决策 A)。 */
    expectedInstalledApproval?: string;
    /**
     * Organization server-market packages pass this Host-built fact because the
     * ledger row is written after install/update. Not "first install only": the
     * same commitDownloadedPackage path covers org server-market install, update,
     * defaultInstall, and source replacement.
     */
    pendingMarketRecord?: GhostFirstPartyPendingMarketRecord;
    /** Server-market resource id. Recorded on the instance so another market does not reuse it. */
    pluginId?: string;
    /** The user agreed to reattach the library left under the bare id. */
    reclaimLegacyBareInstance?: boolean;
    /** 自定义 Git/本地市场在打包前读取的 Manifest，用于防止打包窗口内能力扩张。 */
    manifestCap?: GhostManifest;
    beforeCommitInLock?: () => void;
    /** Automatic updates recheck activity immediately before stopping the runtime. */
    beforeRuntimeStopInLock?: () => void;
    /** Caller owner/peer/cancellation guard, valid after the directory swap. */
    assertCurrent?: () => void;
    /** 新包已经原子换位；后续异常不能再按落位失败回滚来源路由。 */
    onPackagePlacedInLock?: () => void;
    /** 包与 receipt 已提交，仍持 owner mutation lease；用于原子写入来源账本。 */
    afterCommitInLock?: (
      installed: InstalledGhost,
      evidence: MarketGhostPackageCommitEvidence,
    ) => void | Promise<void>;
    /** 仅 server-market 主机路径可传；custom/local 不传。 */
    officialCindyGithub?: boolean;
    /**
     * 调用方在锁外求得的用户确认结论(ghostInstallConsent.ts)。必填:市场首装、
     * 手动更新、后台更新与服务端默认安装都必须显式交出,本函数在锁内按真实包复核。
     */
    consent: GhostInstallConsentDecision;
  },
): Promise<InstalledGhost> {
  // 卡点:按 ghostId 上锁,覆盖 inspect → 落位整段。服务端与自定义两条市场路径
  // 都经此出口,调用方漏取锁也被兜住;调用方已持有时按可重入 no-op(它们会把
  // 复核与账本写入一起纳入同一把锁,范围比这里更大)。
  return withGhostInstallLock(expected.ghostId, () =>
    expected.simulatorPreviousRelId
      ? withGhostInstallLock(LEGACY_SIMULATOR_ID, () => installOrUpdateMarketGhostPackageLocked(cindyFilePath, expected))
      : installOrUpdateMarketGhostPackageLocked(cindyFilePath, expected),
  );
}

async function installOrUpdateMarketGhostPackageLocked(
  cindyFilePath: string,
  expected: {
    ghostId: string;
    simulatorPreviousRelId?: string;
    simulatorMarketRelease?: GhostInstallReceipt['simulatorMarketRelease'];
    version: string;
    namespace?: string | null;
    sourceChanged?: boolean;
    expectedInstalledApproval?: string;
    /** Same Host-built org server-market fact as the exported entry; not first-install only. */
    pendingMarketRecord?: GhostFirstPartyPendingMarketRecord;
    /** Server-market resource id. Recorded on the instance so another market does not reuse it. */
    pluginId?: string;
    /** The user agreed to reattach the library left under the bare id. */
    reclaimLegacyBareInstance?: boolean;
    manifestCap?: GhostManifest;
    beforeCommitInLock?: () => void;
    beforeRuntimeStopInLock?: () => void;
    assertCurrent?: () => void;
    /** 新包已经原子换位；后续异常不能再按落位失败回滚来源路由。 */
    onPackagePlacedInLock?: () => void;
    /** 包与 receipt 已提交，仍持 owner mutation lease；用于原子写入来源账本。 */
    afterCommitInLock?: (
      installed: InstalledGhost,
      evidence: MarketGhostPackageCommitEvidence,
    ) => void | Promise<void>;
    officialCindyGithub?: boolean;
    consent: GhostInstallConsentDecision;
  },
): Promise<InstalledGhost> {
  const mutationOwner = captureGhostMutationOwner();
  let releaseMutation: (() => void) | null = null;
  let releaseBrowserUpdate: (() => void) | undefined;
  let releaseSync: (() => void) | undefined;
  try {
    const manager = getGhostManager();
    const registryError = blockedInstanceRegistryMarketError(manager.isInstanceRegistryBlocked());
    if (registryError) throwIpcError('PRECONDITION_FAILED', registryError);
    const inspected = await manager.inspect(cindyFilePath, expected.pendingMarketRecord?.source === 'market' ? 'stored-release' : undefined);
    if ('rejection' in inspected) throwInstallError(inspected.rejection);
    const commitEvidence: MarketGhostPackageCommitEvidence = {
      rawManifestSha256: inspected.rawManifestSha256,
      legacyManifestDigest: ghostManifestDigest(inspected.releasedLegacyDigestFormat),
      canonicalManifest: inspected.canonicalManifest,
    };
    // Publisher identity slugs stay reserved even on the market path.
    // Official reserved prefixes from shared/ghost.ts remain exempt here; publisher slugs do not.
    rejectReservedPublisherSlug(inspected.canonicalManifest.id);
    if (
      inspected.canonicalManifest.id !== expected.ghostId ||
      inspected.canonicalManifest.version !== expected.version
    ) {
      throwIpcError('GHOST_FILE_INVALID', '下载包清单与市场 Release 不一致');
    }
    const trustOverride: GhostHostTrustOverride | undefined =
      expected.officialCindyGithub === true && expected.ghostId === 'cindy-github' &&
      expected.namespace == null
        ? 'cindy-official'
        : undefined;
    requireGhostAvailableForActiveSession(expected.ghostId);
    // 自定义 Git/本地市场的活目录可能在发现后、打包前变化；它们传入发现时的
    // Manifest 作为 TOCTOU 上限。官方市场由服务端 Release SHA 绑定真实包，目录
    // Manifest 只用于展示，不参与这里的安装准入。
    const marketNamespace: string | null = hasDeliveryNamespace(expected) ? expected.namespace : null;
    const installIdentity = createPluginLogicalIdentity(marketNamespace, expected.ghostId);
    const allInstalled = manager.list();
    const directInstalled = findInstalledGhostByIdentity(allInstalled, installIdentity);
    const previousRelId = expected.simulatorPreviousRelId;
    if (previousRelId !== undefined && (!validSimulatorMigration(previousRelId, expected.ghostId, marketNamespace) ||
        expected.pendingMarketRecord?.scope !== 'public' || !expected.pluginId || expected.sourceChanged || directInstalled ||
        expected.simulatorMarketRelease?.pluginId !== expected.pluginId)) {
      throwIpcError('PRECONDITION_FAILED', 'Simulator migration target changed');
    }
    const installed = previousRelId
      ? allInstalled.find(ghost => installedGhostPhysicalRelId(ghost) === previousRelId && ghost.namespace == null)
      : directInstalled;
    const retainedMarketRecord = installed && expected.pendingMarketRecord?.source === 'market' &&
      installed.namespaceState === 'unconfirmed' && typeof marketNamespace === 'string'
      ? getPluginMarketLedger().installationForAuthorization({ ghostId: expected.ghostId, namespace: marketNamespace })
      : null;
    const recoverySource = installed && retainedMarketRecord &&
      retainedMarketRecord.pluginId === expected.pluginId && !expected.sourceChanged &&
      isRetainedSeedMarketTarget(installed, retainedMarketRecord, manager) &&
      builtinSeedYieldsToStoreVersion(expected.ghostId, expected.version)
      ? builtinSeedRootDirs().map(root => path.join(root, expected.ghostId))
        .find(source => isTrustedBuiltinSeedSource(builtinSeedRootDirs(), expected.ghostId, source))
      : undefined;
    const seededMarketRecovery = recoverySource && expected.pluginId
      ? { pluginId: expected.pluginId, sourceDir: recoverySource } : undefined;
    if (previousRelId && !installed) throwIpcError('PRECONDITION_FAILED', 'Simulator migration source disappeared');
    const placementError = organizationMarketPlacementError({
      scope: expected.pendingMarketRecord?.scope ?? null,
      requestedNamespace: marketNamespace,
      installedRelId: installed ? installedGhostPhysicalRelId(installed) : null,
    });
    if (placementError) {
      throwIpcError('PRECONDITION_FAILED', placementError);
    }
    if (expected.manifestCap) {
      const undeclaredCapabilities = unreviewedGhostPermissionItems(
        expected.manifestCap,
        undefined,
        inspected.canonicalManifest,
      );
      if (
        undeclaredCapabilities.length > 0 ||
        !ghostNetworkAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostNodeSecretAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostSetupAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostSettingsUiWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostSubscribeAuthorizationWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostToolParametersWithinCap(expected.manifestCap, inspected.canonicalManifest) ||
        !ghostUnknownV3FieldsWithinCap(expected.manifestCap, inspected.canonicalManifest)
      ) {
        log.warn('custom market package exceeds discovered manifest capabilities', {
          ghostId: expected.ghostId,
          keys: undeclaredCapabilities.map((item) => item.key),
        });
        throwIpcError(
          'GHOST_FILE_INVALID',
          'Downloaded Plugin package capabilities exceed the market manifest',
        );
      }
    }
    rejectUnauthorizedTokenBroker(inspected.canonicalManifest, {
      namespace: marketNamespace,
      legacyFirstPartyEligible: !expected.sourceChanged && installed != null &&
        manager.readLegacyFirstPartyEligible(installedGhostStoragePart(installed)),
      ...(expected.pendingMarketRecord !== undefined
        ? {
            marketRecord: bindPendingMarketRecordToInspectedPackage(
              expected.pendingMarketRecord,
              inspected.packageSha256,
            ),
          }
        : {}),
    });

    // 用户确认在锁外求得；这里用即将落位的真实包与锁内现读的受体复核，确认后
    // 包内容或已装版本变了就拒绝，后台更新遇到需要确认的扩权直接放弃本轮。
    const approval = verifyGhostPackageApproval(expected.consent, installed, inspected.manifest, inspected.packageSha256);
    // Hold the owner-stability lease only for the actual Ghost filesystem
    // mutation.
    releaseMutation = beginGhostMutation(mutationOwner);
    if (!installed) {
      // 市场首装一律装完即开(defaultInstall 与手动安装归一)，用户不必再手动
      // 点一次开关。市场包走服务端校验 + sha256 下载校验；自定义 Git/本地市场
      // 额外受发现 Manifest 上限约束。本地 .cindy 由明确的文件选择、拖入或双击
      // 动作直接装入。
      // expectedPackageSha256 把"检查过的字节"与"落位的字节"钉死为同一份:
      // inspect 与 install 各自重读磁盘,临时 .cindy 在两读之间被替换时,
      // 所有前置校验(保留前缀/能力上限/签名/解压上限)都会作用在旧字节上。
      // 本地 .cindy 装入通道已强制此对账,市场通道同一口径。
      const installedGhost = await installAndDock(manager, cindyFilePath, {
        notify: false,
        manifestSource: expected.pendingMarketRecord?.source === 'market' ? 'stored-release' : undefined,
        ghostId: expected.ghostId,
        enable: true,
        registrySource: 'market',
        ...(expected.pluginId ? { pluginId: expected.pluginId } : {}),
        ...(expected.reclaimLegacyBareInstance ? { reclaimLegacyBareInstance: true } : {}),
        expectedPackageSha256: inspected.packageSha256,
        consent: { decision: expected.consent, manifest: inspected.manifest },
        beforePackagePlacement: () => {
          expected.assertCurrent?.();
          expected.beforeCommitInLock?.();
        },
        deferUsageBinding: true,
        ...(trustOverride ? { trustOverride } : {}),
        namespace: marketNamespace,
      });
      await expected.afterCommitInLock?.(installedGhost, commitEvidence);
      await bindPluginUsage(installedGhost);
      return installedGhost;
    }

    const previousPageSourceKey = getPluginSessionCleanupKey(installed);
    const previousStoragePart = installedGhostStoragePart(installed);
    expected.beforeCommitInLock?.();
    if (expected.sourceChanged) assertGhostRelocationIdle(installedGhostStoragePart(installed));
    releaseBrowserUpdate = await getGhostBrowserExtensionSlot().prepareUpdate(installedGhostStoragePart(installed));
    const recheckOwner = beginGhostMutation(mutationOwner);
    recheckOwner();
    expected.assertCurrent?.();
    const runtime = getGhostRuntime();
    releaseSync = pluginDeviceSync.beginMutation(installedGhostStoragePart(installed));
    // No await between this last activity check and stopping the engine. A turn
    // accepted while prepareUpdate waited must defer an automatic update.
    expected.beforeRuntimeStopInLock?.();
    assertGhostEngineInterruptionConsent(expected.consent, installed);
    runtime.stop(installedGhostStoragePart(installed));
    await stopGhostNodeRuntimeForUpdate(installed, mutationOwner, 'plugin-update');
    // 无法确认旧进程已退出时保持停止态，不能启动第二份 resident。只有旧进程
    // 已确认退出、后续目录更新失败时，才恢复原版本。
    try {
      await stopPluginAppInstance(installedGhostStoragePart(installed));
    } catch (error) {
      spawnIfResident(installed);
      throw error;
    }
    const archiveUpdateOption = expected.sourceChanged ? { sourceStateArchiveId: ghostSourceStateArchiveId(installed) } : {};
    let result: Awaited<ReturnType<typeof manager.update>>;
    let packagePlaced = false;
    try {
      // 市场更新同样会原位 rename 插件目录。Windows 上不能只发停止信号，
      // 必须确认旧 utilityProcess 已离开，否则入口文件仍可能被占用而报 EPERM。
      getGhostAgentSlot().clearGhost(installedGhostStoragePart(installed));
      getGhostErrandSlot().clearGhost(installedGhostStoragePart(installed));
      // receipt 模型下更新必须绑定 receipt token(决策 A:与 main 的 sha 钉扎叠加),
      // 否则并发批准变更绕不过去。
      if (!expected.expectedInstalledApproval) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'Plugin approval state was not bound to the market update',
        );
      }
      // Enter the manager lane before any credential lock. Source archival
      // releases its own lock before it acquires consumers' credential locks.
      result = await manager.update(cindyFilePath, {
          notify: false,
          withCredentialMutation: expected.sourceChanged ? undefined
            : run => withActiveOwnerGhostOauthMutationLock(installedGhostStoragePart(installed), run),
          manifestSource: expected.pendingMarketRecord?.source === 'market' ? 'stored-release' : undefined,
          ...approval,
          expectedInstalledApproval: expected.expectedInstalledApproval!,
          ...(seededMarketRecovery ? { seededMarketRecovery } : {}),
          ...(!previousRelId ? { expectedInstalledInstanceId: installedGhostStoragePart(installed) } : {}),
          ...(previousRelId ? { simulatorPreviousRelId: previousRelId } : {}),
          ...(previousRelId ? { simulatorMarketRelease: expected.simulatorMarketRelease } : {}),
          ...archiveUpdateOption,
          ...(trustOverride ? { trustOverride } : {}),
          namespace: marketNamespace,
          beforePackageCommit: () => {
            expected.assertCurrent?.();
            return getGhostOauthAccountManager().prepareAccountsForChangedClients(
              installed.manifest,
              inspected.canonicalManifest,
              installedGhostStoragePart(installed),
            );
          },
          onPackagePlaced: () => {
            packagePlaced = true;
            expected.onPackagePlacedInLock?.();
          },
        });
    } catch (error) {
      if (!packagePlaced) {
        spawnIfResident(installed);
        throw error;
      }
      const placed = findInstalledGhostByIdentity(manager.list(), installIdentity);
      if (!placed) throw error;
      log.warn('market ghost post-placement notification failed', {
        ghostId: expected.ghostId,
        error: error instanceof Error ? error.message : String(error),
      });
      result = { ghost: placed };
    }
    if ('rejection' in result) {
      // 回滚失败 = 安装目录可能已是新字节或缺失,"旧版本还在"不成立,不得按旧
      // InstalledGhost 重启运行时(P1:那会拿旧批准跑未知字节)。
      if (!(result.rejection.code === 'io' && result.rejection.rollbackFailed)) {
        spawnIfResident(installed);
      }
      throwInstallError(result.rejection);
    }
    runtime.resetFuse(installedGhostStoragePart(result.ghost));
    let resumedAfterCommit = false;
    let clearedStaleActivity = false;
    try {
      await expected.afterCommitInLock?.(result.ghost, commitEvidence);
      if (result.ghost.namespaceState === 'unconfirmed') {
        recheckOwner();
        result = { ghost: await manager.confirmUpdatedInstanceNamespace(result.ghost,
          expected.sourceChanged && expected.pendingMarketRecord?.source === 'market' ? expected.pluginId : undefined) };
      }
      try {
        clearedStaleActivity = true;
        await clearStalePluginPageActivityOnKeyChange(
          {
            pluginId: previousStoragePart,
            sourceKey: previousPageSourceKey,
            ...(archiveUpdateOption.sourceStateArchiveId
              ? { archivedPluginId: archiveUpdateOption.sourceStateArchiveId }
              : {}),
          },
          {
            pluginId: installedGhostStoragePart(result.ghost),
            sourceKey: getPluginSessionInstallationKey(result.ghost),
            approvalRevision: result.ghost.approval.state === 'approved' ? result.ghost.approval.revision : undefined,
          },
          pluginPageActivityCleaner,
        );
      } catch {
        log.warn('Could not clear stale activity for updated plugin pages', { id: archiveUpdateOption.sourceStateArchiveId ?? previousStoragePart });
      }
      spawnIfResident(result.ghost);
      resumedAfterCommit = true;
      await bindPluginUsage(result.ghost);
      return result.ghost;
    } catch (error) {
      if (!resumedAfterCommit && isSameGhostMutationOwner(mutationOwner)) {
        if (!clearedStaleActivity && !archiveUpdateOption.sourceStateArchiveId) {
          try {
            await clearStalePluginPageActivityOnKeyChange(
              { pluginId: previousStoragePart, sourceKey: previousPageSourceKey },
              {
                pluginId: installedGhostStoragePart(result.ghost),
                sourceKey: undefined,
                approvalRevision: result.ghost.approval.state === 'approved' ? result.ghost.approval.revision : undefined,
              },
              pluginPageActivityCleaner,
            );
          } catch {
            log.warn('Could not clear stale activity for updated plugin pages', { id: previousStoragePart });
          }
        }
        if (result.ghost.namespaceState !== 'unconfirmed') {
          spawnIfResident(result.ghost);
        }
      }
      throw error;
    }
  } finally {
    releaseBrowserUpdate?.();
    // Publish the package and its committed ledger together, or the actual roster
    // after a failure/rollback. Keep the owner lease until publication finishes.
    try { if (releaseMutation) broadcastGhostsChanged(getGhostManager().list()); }
    finally {
      releaseSync?.();
      releaseMutation?.();
    }
  }
}

type GhostUninstallLedgerCompletion = () => Promise<void>;
type GhostUninstallLedgerPreparer = (target: string | InstalledGhost) => GhostUninstallLedgerCompletion | null;

let prepareGhostUninstallLedgerCompletion: GhostUninstallLedgerPreparer | null = null;

/**
 * 由 Plugin Market 在 IPC 注册期注入账本桥接，保持 cindy-brain 不反向依赖
 * 市场服务。preparer 在卸载开始前捕获 owner，返回的 completion 只在卸载成功后执行。
 */
export function setGhostUninstallLedgerPreparer(preparer: GhostUninstallLedgerPreparer): void {
  prepareGhostUninstallLedgerCompletion = preparer;
}

/**
 * 卸载一张意识并清理其宿主侧凭证、KV、私有文件与最近使用记录。
 * Plugin 市场和本地插件页共用；本地入口还会在成功后同步市场账本。
 */
export async function uninstallGhostAndCleanup(
  id: string,
  options?: { skipMarketLedger?: boolean; assertCurrent?: () => void; confirmed?: ConfirmedGhostUninstall },
): Promise<void> {
  // Install lock is the catalog ghostId so public and org instances of the
  // same name stay serial. OAuth/vault lock is the storage part, never a
  // slashy `_ns/acme/helper.lock` path.
  const identity = parsePluginInstanceId(id);
  if (!identity) {
    throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
  }
  return withGhostInstallLock(identity.ghostId, async () => {
    options?.assertCurrent?.();
    const { confirmed } = options ?? {};
    if (confirmed) assertConfirmedGhostUninstallOwner(confirmed);
    const ghost = findGhostForInstanceId(id);
    if (!ghost) throwIpcError('NOT_FOUND', '目标插件实例已不存在');
    if (confirmed && (installedGhostPhysicalRelId(ghost) !== confirmed.physicalId ||
        ghostInstallApprovalToken(ghost.approval) !== confirmed.approval || ghost.manifest.version !== confirmed.version)) {
      throwIpcError('PRECONDITION_FAILED', 'The confirmed plugin installation changed');
    }
    const release = beginGhostMutation();
    try {
      await uninstallGhostAndCleanupLocked(id, options);
    } finally { release(); }
  });
}

export const prepareAgentPluginUninstall = createAgentPluginUninstallPreparer(
  () => availableGhostsIn(getGhostManager, { readOnly: true }),
  ghost => {
    const owner = getActiveDataOwnerPushStamp();
    const physicalId = installedGhostPhysicalRelId(ghost);
    const version = ghost.manifest.version;
    return bindAgentPluginUninstall(ghost, findGhostForInstanceId, (id, approval, assertCurrent) =>
      uninstallGhostAndCleanup(id, { assertCurrent, confirmed: { owner, physicalId, approval, version } }));
  },
);

const cleanupUninstalledGhostData = createDesktopGhostUninstallDataCleanup({
  withCredentialMutation: (id, remove) => withActiveOwnerGhostOauthMutationLock(id, remove),
  publishedModels: () => publishedModelsStore(),
  publishedHarnesses: () => publishedHarnessesStore(),
  removeDownloads: (id, assertCurrent) => pluginDownloads.removePlugin(id, undefined, undefined, assertCurrent),
  removeHandoff: (id, assertCurrent) => getGhostHandoffStore().removeInstance(id, assertCurrent),
  log,
});

async function uninstallGhostAndCleanupLocked(
  id: string,
  options?: { skipMarketLedger?: boolean; assertCurrent?: () => void },
): Promise<void> {
  const releaseMutation = beginGhostMutation();
  let releaseSync: (() => void) | undefined;
  try {
    options?.assertCurrent?.();
    requireGhostAvailableForActiveSession(id);
    const ghost = findGhostForInstanceId(id);
    if (!ghost) throwIpcError('NOT_FOUND', '目标插件实例已不存在');
    // In-place migrated org plugins keep the original directory. Physical keys
    // must follow that directory, not the namespaced logical identity.
    const relId = installedGhostPhysicalRelId(ghost);
    const storagePart = installedGhostStoragePart(ghost);
    const reportRemoval = captureManagedPluginOperation(ghost);
    getBotAuthorizationService()?.invalidatePlugin(storagePart);
    const completeLedger =
      options?.skipMarketLedger === true
        ? null
        : (prepareGhostUninstallLedgerCompletion?.(ghost) ?? null);
    const manager = getGhostManager();
    const runtime = getGhostRuntime();
    // Library 的 orphaned 标记要在 uninstall 之前取显示名(收走后 list 里就没了)。
    const libraryDisplayName = ghost.manifest.name;
    releaseSync = pluginDeviceSync.beginMutation(storagePart);
    runtime.stop(storagePart);
    await stopPluginAppInstance(storagePart);
    await getGhostNodeRuntimeBroker().stopAndWait(storagePart);
    getGhostAgentSlot().clearGhost(storagePart);
    getGhostErrandSlot().clearGhost(storagePart);
    getGhostSubscriptionGateway().dropGhost(storagePart);
    const uninstallTasks = pluginTaskUninstaller;
    if (!uninstallTasks) throw new Error('Plugin task storage is not ready for uninstall');
    const pageSourceKey = getPluginSessionCleanupKey(ghost);
    await manager.runExclusiveMutation(mutation => uninstallTasks(storagePart, async () => {
      options?.assertCurrent?.();
      const result = await mutation.uninstall(relId, { notify: false, cleanupPrivateState: true });
      if ('rejection' in result) throwUninstallError(result.rejection);
      reportRemoval?.({ kind: 'uninstall' });
    }, pageSourceKey));
    try { await currentPluginUsageService()?.detach(storagePart); }
    catch { log.warn('plugin usage uninstall binding unavailable'); }
    // Library(持久作品库)与 ghost-fs 语义相反:**卸载不删**。只标 orphaned
    // (设置页可见、重装自动重挂)并作废运行会话;删除必须走设置页独立确认
    // (deleteGhostLibraryForActiveOwner)。binding 同样保留——用户亲选的
    // 存储位置不因重装消失(对齐 pick-grants 先例)。best-effort:失败只
    // warn,不把卸载报成失败(与上面清账同纪律)。
    try {
      await getGhostLibrarySlot().disposeGhost(storagePart);
      await refreshMivoLibraryExtraDirGrant();
      const vault = new LibraryVault({
        rootDir: () => ownerScopedUserDataPath('libraries', storagePart),
        ghostId: storagePart,
        log,
      });
      await vault.open();
      const orphanFailure = await vault.markOrphaned(libraryDisplayName);
      if (orphanFailure) {
        log.warn('library 卸载标记失败', { id, errorCode: orphanFailure.errorCode });
      }
    } catch (err) {
      log.warn('library 卸载收口失败(数据不受影响)', {
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // 寄存物(#784)随意识回收:删掉本意识的 ghost-deposit 引用行,字节由
    // recycler 按"引用归零"统一处理(用户已发进聊天的那几张有 message ref
    // 兜着,不会被连带清掉)。只清寄存这一类——画廊/引渡的留存语义是既有
    // 产品行为,不在本改动的范围内改。
    // 包已经收走，媒体引用清理失败只记日志。
    try {
      const removed = await ledger.removeRefs({ refKind: 'ghost-deposit', refId: storagePart });
      if (removed > 0) log.info('ghost deposit media refs removed', { id, removed });
    } catch (err) {
      log.warn('ghost deposit media refs 清理失败', {
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    let recentIds: string[] | null = null;
    try {
      recentIds = forgetGhostRecentUsage(storagePart);
    } catch (error) {
      log.warn('ghost recent usage 清理失败', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      forgetGhostRecommendations(storagePart);
    } catch {
      log.warn('ghost recommendation cleanup unavailable', { id });
    }
    // 未读随意识一起走:包都没了还留一颗点,用户既点不开也清不掉。
    // 限速记账一并抹掉,重装后的第一条不该被上一世的时刻挡住。
    extinguishGhostUnread(storagePart);
    badgeSlotSingleton?.forget(storagePart);
    // 卸载刚落地,manager.list() 就是当下的全部事实(哪怕是空表)——标权威,
    // 好让「卸掉最后一个插件」也能把账本里的孤儿记录一并清掉。
    broadcastGhostsChanged(manager.list(), true);
    if (recentIds) broadcastGhostRecentUsageChanged(recentIds);
    try {
      await completeLedger?.();
    } catch (error) {
      // The package is already gone; a session switch must not report uninstall
      // as failed. The next market snapshot reconciles the ledger conservatively.
      log.warn('market ledger uninstall reconciliation deferred', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    releaseSync?.();
    releaseMutation();
  }
}

/** 市场默认安装必须尊重用户对内置插件的显式卸载选择。 */
export function isBuiltinGhostRemovedByUser(id: string): boolean {
  return readBuiltinTombstones(brainRootDir()).includes(id);
}

/**
 * 商店 Release 能否把内置播种管理的实例(seeded 台账内)换回商店包:种子已撤,或当前种子
 * 不比该 Release 新(相同取商店)。不归播种管理、台账读不了时都不放行。
 */
export function builtinSeedYieldsToStoreVersion(id: string, storeVersion: string): boolean {
  try {
    if (!readBuiltinSeededIds(brainRootDir()).includes(id)) return false;
  } catch {
    return false;
  }
  const seedVersion = readBuiltinSeedVersion(builtinSeedRootDirs(), id);
  return seedVersion === null || !seedIsNewerThanStore(seedVersion, storeVersion);
}

let pluginEventListenersActive = false;

/**
 * Automations that chose a plugin's events keep that plugin listening; registered once per process.
 * Removing the last subscription does not stop a running plugin (the user may also be using it);
 * it is simply not started again on the next launch.
 */
function activatePluginEventListeners(): void {
  if (pluginEventListenersActive) return;
  pluginEventListenersActive = true;
  // GitLab MR status falls back to the GitLab plugin's connection for the same instance.
  setGitlabPluginTokenResolver(resolveGitlabPluginToken);
  setPluginRuntimeProbe((plugin) => {
    const state = getGhostRuntime().stateOf(plugin);
    if (state !== 'running' && state !== 'starting') {
      // A stopped plugin's last "listening" report is stale.
      if (state === 'off' || state === 'fused' || state === 'crashed') forgetPluginEventStatus(plugin);
      return false;
    }
    return true;
  });
  const spawnSubscribed = (plugins: ReadonlySet<string>) => {
    for (const plugin of plugins) {
      const ghost = findGhostForPhysicalStoragePart(plugin);
      if (ghost) spawnIfResident(ghost);
    }
  };
  onSubscribedEventPluginsChanged(spawnSubscribed);
  // Running plugins learn about subscription changes right away (routine-subscriptions); they read them
  // once at start (routine-request subscriptions) and never need to keep asking.
  onPluginEventSubscriptionsChanged((plugin, subscriptions) => {
    const ghost = findGhostForPhysicalStoragePart(plugin);
    if (!ghost?.enabled || !ghost.manifest.routineEvents) return;
    const message: GhostPipeRoutineSubscriptions = { type: 'routine-subscriptions', subscriptions };
    sendToGhostLogic(plugin, message);
  });
  spawnSubscribed(subscribedEventPluginIds());
}

/**
 * launch: 'resident' 的意识在"唤醒且在场"时保持电子脑常驻——本函数是所有
 * "该在场了"时机的统一入口(应用启动扫描 / 装入即开 / 唤醒 / 更新换代后)。
 * spawn 幂等,重复调用零成本;失败走熔断记账,不抛出(fire-and-forget)。
 */
function spawnIfResident(ghost: InstalledGhost, allowPendingLegacy = false): void {
  // 同一「该在场了」入口解除 stop() 留下的执行引擎启动闸：停用、更新、卸载进行中不起引擎，
  // 启用、更新／回滚完成后才放行(回滚失败的路径不会走到这里，闸保持关闭)。
  const storagePart = installedGhostStoragePart(ghost);
  if (ghost.enabled && isGhostAvailableForActiveSession(storagePart)) {
    nodeRuntimeBrokerSingleton?.resumeHarnesses(storagePart);
  }
  spawnResidentGhost(ghost, {
    isAvailable: isGhostAvailableForActiveSession,
    allowPendingLegacy,
    eventSubscribed: subscribedEventPluginIds().has(storagePart),
    startNode: (installed) => getGhostNodeRuntimeBroker().startResident(installed),
    spawnBrowser: (installed) => getGhostRuntime().spawn(installed),
    warn: (message, fields) => log.warn(message, fields),
  });
}

function readLegacyJson<T>(
  file: string,
  parse: (raw: unknown) => T | null,
): LegacyMigrationRead<T> {
  try {
    const parsed = parse(JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown);
    return parsed === null ? LEGACY_MIGRATION_RETRYABLE_FAILURE : legacyMigrationAvailable(parsed);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? LEGACY_MIGRATION_MISSING
      : LEGACY_MIGRATION_RETRYABLE_FAILURE;
  }
}

function readLegacyEncryptedSecret(file: string): LegacyMigrationRead<string> {
  return readLegacyEncryptedValue(
    () => fs.readFileSync(file, 'utf-8'),
    () => safeStorage.isEncryptionAvailable(),
    (encoded) => safeStorage.decryptString(Buffer.from(encoded, 'base64')),
  );
}


/** Same path as the plugin page switch (runtime stop, receipt write, owner lease). */
export async function setGhostEnabledForUser(id: string, enabled: boolean, expectedInstalledApproval?: string, assertCurrent?: () => void) {
  return setPluginEnabled({
    find: findGhostForPhysicalStoragePart,
    requireAvailable: requireGhostAvailableForActiveSession,
    notFound: message => throwIpcError('NOT_FOUND', message),
    acquire: storagePart => {
      const releaseMutation = beginGhostMutation(captureGhostMutationOwner());
      try {
        const releaseSync = pluginDeviceSync.beginMutation(storagePart);
        return () => { try { releaseMutation(); } finally { releaseSync(); } };
      } catch (error) { releaseMutation(); throw error; }
    },
    stop: async storagePart => {
      modelPickerSingleton?.cancel(storagePart);
      getGhostRuntime().stop(storagePart);
      getGhostNodeRuntimeBroker().stop(storagePart);
      getGhostSubscriptionGateway().dropGhost(storagePart);
      getGhostAgentSlot().clearGhost(storagePart);
      getGhostErrandSlot().clearGhost(storagePart);
      await getGhostLibrarySlot().disposeGhost(storagePart);
    },
    persist: async (relId, next, approval, check) => {
      const manager = getGhostManager();
      let checked = false;
      let reportDisable: ReturnType<typeof captureManagedPluginOperation>;
      const checkBeforeWrite = () => {
        check?.();
        // Called inside the manager's exclusive mutation lane. Concurrent no-op
        // disables must observe the new disabled state, not the earlier UI read.
        if (next || checked) return;
        checked = true;
        try {
          const ghost = findGhostForPhysicalStoragePart(id);
          if (ghost?.enabled) reportDisable = captureManagedPluginOperation(ghost);
        } catch { /* Telemetry must not interrupt the receipt write. */ }
      };
      const result = await manager.setEnabled(relId, next, approval, checkBeforeWrite, async () => {
        try {
          if (reportDisable && manager.readApprovedInstallReceipt(relId)?.enabled === false) {
            reportDisable({ kind: 'disable' });
          }
        } catch { /* The feature remains disabled if telemetry is unavailable. */ }
        try {
          const ghost = findGhostForPhysicalStoragePart(id);
          if (!ghost) return;
          const sourceKey = getPluginSessionCleanupKey(ghost);
          if (!sourceKey || !pluginPageActivityCleaner) return;
          // Hold the installation mutation lane through cleanup so enable cannot
          // race it and lose a fresh report. The disabled receipt already fences calls.
          if (getPluginHostUi(ghost.manifest)?.views?.some(view => view.scope === 'task')) {
            await stopPluginAppInstance(id);
            if (ghost.manifest.node) await getGhostNodeRuntimeBroker().stopAndWait(id);
          }
          await pluginPageActivityCleaner(id, sourceKey);
        } catch { log.warn('Could not clear activity for stopped plugin pages', { id }); }
      });
      if ('rejection' in result) throwUninstallError(result.rejection);
    },
    start: storagePart => {
      getGhostRuntime().resetFuse(storagePart);
      const ghost = findGhostForPhysicalStoragePart(storagePart);
      if (ghost) spawnIfResident(ghost);
    },
    didChange: async (id, next) => {
      if (next) resumeGhostUnreadProjection(id);
      else suspendGhostUnreadProjection(id);
      await refreshMivoLibraryExtraDirGrant().catch(error => {
        log.warn(`library extraDirs ${next ? 'enable' : 'disable'} sync failed`, {
          id, error: error instanceof Error ? error.message : String(error),
        });
      });
    },
  }, id, enabled, expectedInstalledApproval, assertCurrent);
}

/** A fixed local share uses the same root/manual consent and durable install/update transactions. */
export async function installLocalPluginSharePackage(file: string, options: {
  ghostId: string; version: string; sha256: string;
  prompt: GhostInstallConsentPrompt; assertCurrent: () => void;
}): Promise<InstalledGhost> {
  const owner = captureGhostMutationOwner();
  options.assertCurrent();
  const manager = getGhostManager();
  const inspected = await manager.inspect(file, 'stored-release');
  options.assertCurrent();
  if ('rejection' in inspected) throwInstallError(inspected.rejection);
  if (inspected.packageSha256 !== options.sha256 || inspected.canonicalManifest.id !== options.ghostId ||
      inspected.canonicalManifest.version !== options.version)
    throwIpcError('GHOST_FILE_INVALID', 'The downloaded package does not match this share');
  rejectReservedGhostId(inspected.manifest.id);
  rejectBrokerWithoutDeclaredRedirectPort(inspected.manifest);
  const existing = findInstalledGhostForDeliveryTarget(manager.list(), { ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE });
  const updateSource = existing ? readLocalGhostUpdateSource(manager, existing, inspected) : undefined;
  rejectUnauthorizedTokenBroker(inspected.canonicalManifest, updateSource?.authorizationOverrides ?? { namespace: LOCAL_PLUGIN_NAMESPACE });
  const approval = existing ? ghostInstallApprovalToken(existing.approval) : undefined;
  const consent = await obtainGhostInstallConsent({ mode: 'prompt',
    prompt: Object.assign((request: Parameters<GhostInstallConsentPrompt>[0]) =>
      options.prompt(existing ? { ...request, purpose: 'share-replace' } : request), options.prompt),
    initiator: 'user', origin: 'local-file', force: Boolean(existing),
    target: ghostInstallTargetContext(manager.list(), inspected.manifest.id, LOCAL_PLUGIN_NAMESPACE, existing, updateSource?.sourceChanged === true) },
    existing, inspected.manifest, inspected.packageSha256);
  options.assertCurrent();
  const release = beginGhostMutation(owner);
  try {
    if (existing) return await withGhostInstallLock(inspected.manifest.id, () => updateLocalGhostPackageLocked(
      manager, file, inspected, options.sha256, approval!, installedGhostStoragePart(existing), consent, undefined,
      () => { options.assertCurrent(); return true; }, updateSource?.sourceChanged, 'stored-release'));
    return await installAndDock(manager, file, { ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: true,
      registrySource: 'manual', manifestSource: 'stored-release', expectedPackageSha256: options.sha256,
      consent: { decision: consent, manifest: inspected.manifest }, beforePackagePlacement: options.assertCurrent });
  } finally { release(); }
}

/** Materialize only an authenticated peer inbox ticket, then reuse ordinary file install/update. */
async function installRemoteGhostFile(peer: string, attachment: string, target: string | undefined,
  expectedApproval: string | undefined, prompt: GhostInstallConsentPrompt, assertCurrent: () => void): Promise<void> {
  const ref = parsePeerAttachmentRef(attachment);
  if (!ref || ref.size > PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES) throwIpcError('INVALID_PARAMS', 'Invalid plugin attachment');
  const owner = captureGhostMutationOwner();
  assertCurrent();
  const dir = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'cindy-remote-plugin-'));
  const file = path.join(dir, 'package.cindy');
  try {
    await takePeerAttachment(peer, ref, file);
    assertCurrent();
    const manager = getGhostManager();
    const inspected = await manager.inspect(file);
    if ('rejection' in inspected) throwInstallError(inspected.rejection);
    rejectReservedGhostId(inspected.manifest.id);
    rejectBrokerWithoutDeclaredRedirectPort(inspected.manifest);
    const existing = target ? findInstalledGhostForLocalUpdate(manager.list(), inspected.manifest.id, target, expectedApproval!) :
      findInstalledGhostForDeliveryTarget(manager.list(), { ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE });
    if (target && !existing) throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
    if (existing && isOrganizationPluginNamespace(existing.namespace)) throwIpcError('PRECONDITION_FAILED', 'Use the organization marketplace to update this plugin');
    const updateSource = existing ? readLocalGhostUpdateSource(manager, existing, inspected) : undefined;
    rejectUnauthorizedTokenBroker(inspected.canonicalManifest, updateSource?.authorizationOverrides ?? { namespace: LOCAL_PLUGIN_NAMESPACE });
    const token = existing ? ghostInstallApprovalToken(existing.approval) : undefined;
    const consent = await obtainGhostInstallConsent({ mode: 'prompt', prompt, initiator: 'user', origin: 'local-file', trust: inspected.trust.level,
      force: updateSource?.sourceChanged,
      target: ghostInstallTargetContext(manager.list(), inspected.manifest.id, LOCAL_PLUGIN_NAMESPACE, existing, updateSource?.sourceChanged === true) },
      existing, inspected.manifest, inspected.packageSha256);
    assertCurrent();
    const release = beginGhostMutation(owner);
    try {
      const current = () => { assertCurrent(); return true; };
      if (existing) await withGhostInstallLock(inspected.manifest.id, () => updateLocalGhostPackageLocked(
        manager, file, inspected, inspected.packageSha256, token!, installedGhostStoragePart(existing), consent, undefined, current, updateSource?.sourceChanged));
      else await installAndDock(manager, file, { ghostId: inspected.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE, enable: true,
        expectedPackageSha256: inspected.packageSha256, consent: { decision: consent, manifest: inspected.manifest }, beforePackagePlacement: assertCurrent });
    } finally { release(); }
  } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
}

async function readTaskArchiveStatus(sessionId: string): Promise<TaskArchiveSnapshot> {
  const scope = captureDataOwnerBroadcastScope();
  const current = () => isDataOwnerBroadcastScopeCurrent(scope);
  if (getDeviceLinkInvokeContext()?.sharedTask || bindingStore.findByTarget(sessionId)) return { status: 'disabled' };
  const rows = await listTaskArchiveCards(sessionId);
  const keys = new Set<string>();
  for (const { html } of rows) {
    const button = readTaskArchiveButton(html);
    if (button?.auto && !readGhostCardSupersededBy(html)) keys.add(button.key);
  }
  if (!current() || bindingStore.findByTarget(sessionId)) return { status: 'disabled' };
  if (!keys.size) return { status: 'disabled', optedOut: true };
  const humanRevision = await readTaskArchiveHumanRevision(sessionId);
  const git = await loadGitContextIpc();
  if (humanRevision === undefined || !current()) return { status: 'disabled' };
  const snapshot = await git.readOptedInTaskArchiveStatus(sessionId, keys);
  return current() && !bindingStore.findByTarget(sessionId) && snapshot.status !== 'disabled' ? { ...snapshot, humanRevision } : { status: 'disabled' };
}

/** Lazy on purpose: git-context/ipc.ts -> scheduler-host -> script-capability-broker -> this module is a real import cycle. */
const loadGitContextIpc = () => import('../git-context/ipc.js');

export function registerGhostIpc(
  getHostComposerRead?: () => GhostComposerHostRead | undefined,
  { sessionFocusDelegated = false, hostClientMode = false } = {},
): void {
  warmRuntimePluginSettings();
  registerGhostCardRemoteProvider((id) => {
    const ghost = findGhostForRemotePluginIdentity(availableGhosts(), id);
    return ghost ? { name: ghost.manifest.name, iconDataUrl: ghost.iconDataUrl } : undefined;
  }, {
    externalLinks: id => findGhostForPhysicalStoragePart(id)?.manifest.card?.externalLinks === true,
    dispatch: async (callId, actionId, prompt, pageId, ghostId, controllerId, formValues, formChange, mailUpload, modelSelection) => {
      if (!mobilePluginPages) return false;
      mobilePluginPages.assertInteraction(pageId, ghostId, controllerId);
      return (await getGhostCardActionDispatcher().dispatch(callId, actionId, prompt, pageId, formValues, formChange, mailUpload, modelSelection)).ok;
    },
  }, async (sessionId, key, options) => (await loadGitContextIpc()).readSessionPrStatus(sessionId, key, {
    nonBlocking: true,
    onWarmed: options?.onWarmed,
  }), async (sessionId, options) => {
    const allMerged = await (await loadGitContextIpc()).readSessionPrsAllMerged(sessionId, {
      nonBlocking: true,
      onWarmed: options?.onWarmed,
    });
    return { allMerged, attached: !!bindingStore.findByTarget(sessionId) };
  }, readTaskArchiveStatus);
  if (ipcRegistered) return;
  ipcRegistered = true;
  registerGhostPanelGuestRegistryIpc({
    ipcMain,
    assertTrustedSender: assertTrustedAppRendererEvent,
    registry: getGhostPanelGuestRegistry(),
  });
  // 插件工具审批按真实已装实例与 receipt 判定，调用参数里的名字只用来定位。
  setGhostToolApprovalResolver(runtimePluginHost.resolveToolApproval, runtimePluginHost.resolveStartupToolApproval);
  const readMail = createMailReader({
    plugins: () => availableGhosts().flatMap(g => {
      if (!g.enabled || g.approval.state !== 'approved' || g.manifest.mail !== true || !g.manifest.mailReader ||
          !g.manifest.tools?.some(t => t.name === g.manifest.mailReader!.tool)) return [];
      let ready = false;
      try { ready = getGhostSetupAssessment(installedGhostStoragePart(g)).state === 'ready'; }
      catch { /* Unknown setup must not outrank a configured instance or hide every reader. */ }
      return [{ id: g.instanceKey || g.manifest.id, namespace: g.namespace, name: g.manifest.name, enabled: true, ready, reader: g.manifest.mailReader }];
    }),
    authorize: async sessionId => {
      // A shared task does not grant access to the owner's mailbox.
      if (getDeviceLinkInvokeContext()?.sharedTask || !await getSessionRowSnapshot(sessionId))
        throwIpcError('NOT_FOUND', 'Mail preview unavailable');
      await assertRemoteBotInvocationAllowed([sessionId]);
    },
    captureScope: () => { const scope = captureDataOwnerBroadcastScope(); return () => isDataOwnerBroadcastScopeCurrent(scope); },
    call: async (plugin, sessionId, url, opened) => {
      const ghost = findGhostForInstanceId(plugin.id);
      if (!ghost?.enabled || ghost.approval.state !== 'approved') return { ok: false };
      const sender = installedGhostStoragePart(ghost), cards = getGhostCardService();
      const callId = randomUUID(), scope = captureDataOwnerBroadcastScope(), approval = ghostInstallApprovalToken(ghost.approval);
      const current = () => {
        const installed = findGhostForInstanceId(plugin.id);
        return isDataOwnerBroadcastScopeCurrent(scope) && !!installed?.enabled &&
          installed.approval.state === 'approved' && ghostInstallApprovalToken(installed.approval) === approval;
      };
      // Native opens use the existing card ownership/transport, just like a tool
      // draft read. Background reads never acquire a card publication window.
      if (opened) cards.registerCall(callId, { ghostId: sender, sessionId, toolUseId: null,
        logicalGhostId: pluginStoragePart(installedGhostLogicalIdentity(ghost)), remoteHostId: null });
      try {
        // Already selected an exact installation; namespace is only for logical-name queries.
        const result = await getGhostPipeDispatcher().callGhostTool({ ghostId: plugin.id,
          tool: plugin.reader.tool, args: { url }, sessionId, callId, ...(opened ? { mailReaderOpened: true as const } : {}) });
        if (!opened || !result.ok || !current()) return result;
        const mail = result.result as { accountId?: unknown; draftId?: unknown } | undefined;
        const draftCallId = await getMailCardService().resolveLink(sender, sessionId, callId, mail?.accountId, mail?.draftId, current);
        return { ...result, ...(draftCallId ? { draftCallId } : {}) };
      } finally {
        // Closing the call's capability window must also happen after owner or
        // installation invalidation. current() controls editor binding, not cleanup.
        if (opened) cards.finalizeCall(callId);
      }
    },
  });
  remoteResourceRegistry.register(mailReaderRemoteProvider(readMail));
  ipcMain.handle('ghosts:mail-preview', (event, sessionId: unknown, url: unknown, read: unknown, opened: unknown = false, providerId: unknown = undefined) => {
    assertTrustedAppRendererEvent(event);
    return readMail(sessionId, url, read, opened, providerId);
  });
  const manager = getGhostManager();
  const runtime = getGhostRuntime();
  const taskSettings = new MobileTaskSettings({
      read: readPluginTaskConfig, write: writePluginTaskConfig, validate: validatePluginTaskConfig,
      providers: () => getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true }),
      agents: async () => { const { getMakerIfReady } = await import('../maker-host/index.js'); return getMakerIfReady()?.listAvailableAgents() ?? []; },
      pluginEngines: getPluginModelPickerPluginEngines,
    });
  remotePluginManagement = new RemotePluginManagement({
    list: availableGhosts,
    // 契约 V2.10：目录、推荐、详情只为本控制端的 'self' 候选按实例键读当前批准令牌与版本：只读该实例的注册表项与
    // 批准记录，不做完整实例投影（不读安装来源和市场账本），不重扫全部安装。会话与账号门禁与 availableGhosts()
    // 同一口径。读不到即 undefined，按未证实处理。
    instance: (instanceKey) => {
      try {
        if (isAppSessionBoundaryPending()) return undefined;
        const facts = getGhostManager().readInstalledInstanceApproval(instanceKey);
        if (!facts) return undefined;
        if (!getAppCapabilities().canUseCindyAccountServices && ghostRequiresCindyAccount(facts.manifest)) return undefined;
        return {
          storagePart: instanceKey,
          approval: ghostInstallApprovalToken({ state: 'approved', revision: facts.revision }),
          version: facts.manifest.version,
        };
      } catch {
        // 读不到（换号中、根目录或批准记录异常）就按未证实处理，不让整次读取失败。
        return undefined;
      }
    },
    agentOperation: executeAgentPluginOperation,
    prepareAgentPluginUninstall,
    publication: {
      prepare: async (id, expected) => {
        const host = await import('../plugin-contributions/host.js');
        return host.prepareContribution(id, 'manual', expected).catch(host.mapContributionError);
      },
      submit: async (id, assertCaller) => {
        const host = await import('../plugin-contributions/host.js');
        return host.submitContribution(id, assertCaller).catch(host.mapContributionError);
      },
      status: async id => (await import('../plugin-contributions/host.js')).contributionTransferStatus(id),
      discard: async id => (await import('../plugin-contributions/host.js')).discardContribution(id),
    },
    settingsPage: true,
    ui: {
      suppressed: ghost => pluginUiPromptSuppressed(installedGhostStoragePart(ghost), ghost.manifest.version),
      approve: async (id, prompt, assertCurrent) => {
        assertCurrent();
        return (await requestPluginUiApproval(id, undefined, true, { prompt, assertCurrent })).granted;
      },
      defer: (id, assertCurrent) => {
        assertCurrent();
        const ghost = findGhostForInstanceId(id);
        if (!ghost?.enabled || ghost.approval.state !== 'approved' || !pluginHasToolUi(ghost.manifest))
          throwIpcError('PRECONDITION_FAILED', 'Interactive pages unavailable');
        deferPluginUiPrompt(id, ghost.manifest.version);
        broadcastGhostsChanged(manager.list(), false, { projectionOnly: true });
      },
    },
    preferences: new RemotePluginPreferences({
      auxiliaryModelLabel: getEffectiveAuxiliaryModelLabel,
      tasks: taskSettings,
      sidebar: {
        read: id => requireRemotePluginManagementServices().sidebar.read(id),
        write: (id, visible, assertCurrent) => requireRemotePluginManagementServices().sidebar.write(id, visible, assertCurrent),
      },
    }),
    projects: {
      list: async () => {
        const entries = await requireRemotePluginManagementServices().listProjects();
        return [...new Map(entries.map((entry) => {
          const project = projectPluginWorkdir(entry.path);
          return [project.id, project] as const;
        })).values()];
      },
      resolve: resolvePluginWorkdir,
      disabled: listDisabledGhostIdsForWorkdir,
      setDisabled: (workdir, instance, disabled, assertCurrent) => {
        assertCurrent();
        setGhostWorkdirDisabledAndNotify(workdir, instance, disabled);
      },
    },
    capture: peer => {
      const scope = captureDataOwnerBroadcastScope(), checkPeer = capturePluginOauthPeer(peer);
      return () => { try { checkPeer(); const settings = readDeviceLinkSettings(); return !isSharedTaskPeer(peer) && !isProviderSharePeer(peer) && remotePluginManagementServices?.isRelayOnline() === true && settings.remoteControlEnabled && !settings.revokedControllers.includes(peer) && isDataOwnerBroadcastScopeCurrent(scope); } catch { return false; } };
    },
    captureReceipt: peer => {
      const scope = captureDataOwnerBroadcastScope();
      return () => { const settings = readDeviceLinkSettings(); return !isSharedTaskPeer(peer) && !isProviderSharePeer(peer) && settings.remoteControlEnabled && !settings.revokedControllers.includes(peer) && isDataOwnerBroadcastScopeCurrent(scope); };
    },
    market: {
      installSource: true,
      snapshot: legacy => requireRemotePluginManagementServices().market.snapshot(legacy),
      query: input => requireRemotePluginManagementServices().market.query!(input),
      recommendations: publishers => requireRemotePluginManagementServices().market.recommendations!(publishers),
      detail: id => requireRemotePluginManagementServices().market.detail(id),
      install: (id, options, prompt, assertCurrent, assertScope, remoteOperation) =>
        requireRemotePluginManagementServices().market.install(id, options, prompt, assertCurrent, assertScope, remoteOperation),
      installedOperations: (items, controller, live) => {
        const services = requireRemotePluginManagementServices();
        return services.market.installedOperations ? services.market.installedOperations(items, controller, live)
          // 服务层不支持归属：已装条目一律 'unattributed'，不把条目上可能带着的字段原样放出。
          : Promise.resolve(items.map((item) => projectInstalledOperationAttribution(item, null)));
      },
    },
    setEnabled: async (id, enabled, approval, assertCurrent) => { await setGhostEnabledForUser(id, enabled, approval, assertCurrent); },
    uninstall: async (id, _approval, assertCurrent) => { assertCurrent(); await uninstallGhostAndCleanup(id, { assertCurrent }); },
    installFile: installRemoteGhostFile,
    installShare: (snapshot, prompt, assertScope) => requireRemotePluginManagementServices().installShare(snapshot, prompt, assertScope),
  });
  mobilePluginPages = new MobilePluginPages({
    answerModelPicker: (pageId, requestId, route) => getGhostModelPicker().resolve(pageId, requestId, route),
    management: remotePluginManagement,
    list: availableGhosts,
    listOrder: () => {
      const order = new Map<string, { addedAt?: number; recentIndex?: number }>();
      try {
        for (const entry of readGhostRecommendationEntries()) {
          if (entry.addedAt !== undefined) order.set(entry.id, { addedAt: entry.addedAt });
        }
      } catch { log.warn('ghost addition history unavailable'); }
      try {
        loadGhostRecentIds().forEach((id, recentIndex) => order.set(id, { ...order.get(id), recentIndex }));
      } catch { log.warn('ghost recent usage unavailable'); }
      return order;
    },
    setupAssessment: getGhostSetupAssessment,
    configuration: (id, assessment) => {
      const ghost = findGhostForInstanceId(id);
      if (!ghost) throw new Error('PLUGIN_UNAVAILABLE');
      const storeId = installedGhostStoragePart(ghost);
      return mobilePluginConfiguration(ghost.manifest, getGhostSetupProbes(storeId, ghost.manifest), assessment);
    },
    runtimeState: (id) => {
      const ghost = findGhostForInstanceId(id);
      return runtime.stateOf(ghost ? installedGhostStoragePart(ghost) : id);
    },
    revision: ghost => JSON.stringify([ghost.manifest.version, ghostInstallApprovalToken(ghost.approval)]),
    captureOwner: () => { const scope = captureDataOwnerBroadcastScope(); return () => isDataOwnerBroadcastScopeCurrent(scope); },
    captureController: id => {
      const assertCurrent = capturePluginOauthPeer(id);
      return () => { try {
        assertCurrent();
        const settings = readDeviceLinkSettings();
        return !isSharedTaskPeer(id) && !isProviderSharePeer(id) &&
          remotePluginManagementServices?.isRelayOnline() === true && settings.remoteControlEnabled &&
          !settings.revokedControllers.includes(id);
      } catch { return false; } };
    },
    unread: id => visibleGhostUnread().find(entry => entry.ghostId === id) ?? null,
    clearUnread: extinguishGhostUnread,
    setEnabled: async (id, enabled) => { await setGhostEnabledForUser(id, enabled); },
    settingsFetch: fetchGhostSettings,
    bundle: listMobilePageFiles,
    asset: readMobilePageChunk,
    connect: async (ghost, pageId, channels) => {
      await runtime.spawn(ghost);
      await invokeGhostMobileRelay(ghost, { op: 'connect', pageId, channels });
    },
    post: async (ghost, pageId, channel, data, sourceId) => { await invokeGhostMobileRelay(ghost, { op: 'post', pageId, channel, data, sourceId }); },
    poll: async (ghost, pageId, after) => await invokeGhostMobileRelay(ghost, { op: 'poll', pageId, after }) as PluginPagePoll['events'],
    disconnect: async (id, pageId) => {
      const ghost = findGhostForPhysicalStoragePart(id);
      if (ghost) await invokeGhostMobileRelay(ghost, { op: 'disconnect', pageId });
    },
    fetch: fetchGhostMobilePage,
    fetchPreview: readMobilePreview,
    resolveMedia: resolveMobilePluginMedia,
    validateDirectory: async input => {
      if (!path.isAbsolute(input)) throw new Error('INVALID_DIRECTORY');
      const real = await fs.promises.realpath(input);
      if (!(await fs.promises.stat(real)).isDirectory()) throw new Error('INVALID_DIRECTORY');
      return real;
    },
    taskSettings,
  });
  remoteResourceRegistry.register(mobilePluginPages.provider());
  // 启动即对账一次 skill 槽链接:上次会话崩溃/异常退出留下的悬空链接、
  // 换账号后的期望态变化,都在这里自愈(后续变更由 ghosts:changed 广播驱动)。
  scheduleGhostSkillReconcile();
  const legacyRecoveryIpc = createLegacyGhostRecoveryIpcHandlers({
    assertTrusted: assertTrustedAppRendererEvent,
    invalid: (message) => throwIpcError('INVALID_PARAMS', message),
    failure: () => throwIpcError('INTERNAL', 'Legacy Plugin recovery failed.'),
    getStatus: getLegacyGhostRecoveryStatusForActiveSession,
    retry: retryLegacyGhostRecoveryForActiveSession,
  });
  ipcMain.handle(LEGACY_GHOST_RECOVERY_STATUS_CHANNEL, legacyRecoveryIpc.status);
  ipcMain.handle(LEGACY_GHOST_RECOVERY_RETRY_CHANNEL, legacyRecoveryIpc.retry);
  setGhostSandboxDevToolsDisabled(app.isPackaged);
  setGhostAppContextProvider(currentGhostAppContext);
  setGhostModelPickerProvider((id, options, current, signal) => getGhostModelPicker().request(id, options, current, signal));
  setGhostMediaModelsProvider(getGhostConfigurableMediaModels);
  // Same localized blurb as the picker row (`localizedModelDescription`), in the Main UI language.
  const describeGhostModel = (model: { id: string; group?: string }): string | undefined => {
    const key = modelDescriptionKey(model);
    return (key && rawMainString(`modelDescriptions.${key}`)) || undefined;
  };
  setGhostAgentModelsProvider(async (instanceId, agentDeviceId) => {
    const owner = activeOwnerScopeKey();
    const revision = ghostPeerAccessRevision?.(agentDeviceId);
    if (!findGhostForInstanceId(instanceId)?.enabled) {
      return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
    }
    if (agentDeviceId !== undefined) {
      const readRemote = readGhostAgentRemoteViews;
      if (!readRemote) {
        return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model catalog unavailable' };
      }
      const catalog = await ghostAgentModelsCache.catalog(owner, agentDeviceId, () => readRemote(agentDeviceId));
      if (owner !== activeOwnerScopeKey() || revision !== ghostPeerAccessRevision?.(agentDeviceId) || !findGhostForInstanceId(instanceId)?.enabled) {
        return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
      }
      return withGhostModelDescriptions(catalog, describeGhostModel);
    }
    const views = await getDesktopProviderService({ allowSideEffects: false }).listProviders({ allowSideEffects: false, snapshotOnly: true });
    if (owner !== activeOwnerScopeKey() || !findGhostForInstanceId(instanceId)?.enabled) {
      return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
    }
    await waitForModelVisibilityMirror();
    if (owner !== activeOwnerScopeKey() || !findGhostForInstanceId(instanceId)?.enabled) return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
    // Do not initialize runtimes as a side effect of a plugin's read-only GET.
    const { getMakerIfReady } = await import('../maker-host/index.js');
    const maker = getMakerIfReady();
    if (owner !== activeOwnerScopeKey() || !findGhostForInstanceId(instanceId)?.enabled || !maker) {
      return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Model runtimes unavailable' };
    }
    const projected = withGhostModelDescriptions(
      projectGhostAgentModels(views, maker.listAvailableAgents(), getModelVisibilityOverride), describeGhostModel);
    if (!projected.ok) return projected;
    let modelGroupsSummary: ReturnType<typeof projectGhostModelGroups> = [];
    try {
      modelGroupsSummary = projectGhostModelGroups(readModelGroupsConfig().routes);
    } catch {
      modelGroupsSummary = [];
    }
    const withGroups = modelGroupsSummary.length > 0 ? { modelGroups: modelGroupsSummary } : {};
    if (!listGhostAgentLocations) return { ...projected, supportsRemoteRoutes: true, ...withGroups };
    const locations = await ghostAgentModelsCache.locations(owner, listGhostAgentLocations);
    if (owner !== activeOwnerScopeKey() || !findGhostForInstanceId(instanceId)?.enabled) {
      return { ok: false, errorCode: 'NOT_AVAILABLE', message: 'Plugin unavailable' };
    }
    return { ...projected, supportsRemoteRoutes: true, ...withGroups, ...(locations && revision === ghostPeerAccessRevision?.() ? { locations } : {}) };
  });
  // agent.modelPreferences:收藏读写/最近使用只读,复用 device-link 同一条 owner 围栏的
  // renderer 收藏桥(maker-ipc/modelFavoritesSync),不建第二份收藏或最近使用存储。
  setGhostModelPreferencesProvider(createGhostModelPreferencesProvider({
    getGhost: findGhostForInstanceId,
    ownerKey: activeOwnerScopeKey,
    read: readHostModelPreferences,
    apply: applyHostModelFavorite,
  }));
  // 面板唤醒电子脑(cindy-ghost://<id>/wake 供片分支):面板零桥,唤醒经它
  // 自己的协议通道进来。只对"已装且唤醒"的意识放行;熔断态不清账(重载 /
  // 重新唤醒才 resetFuse),spawn 幂等所以重复唤醒零成本。
  setGhostWakeHandler(async (ghostId) => {
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost || !ghost.enabled) return { state: 'off' };
    const runtimeId = installedGhostStoragePart(ghost);
    if (runtime.stateOf(runtimeId) === 'fused') return { state: 'fused' };
    noteGhostInteractiveActivity(runtimeId);
    const spawned = await runtime.spawn(ghost);
    return { state: spawned.ok ? spawned.state : runtime.stateOf(runtimeId) };
  });
  // 意识自定义参数 KV(/kv 协议端点的存储接线,FORGE_GUIDE §4.8):
  // 真身单意识单文件落 userData/ghost-kv/;注入 adapter 的是带"在装态守卫"
  // 的包装——分区协议 handler 终身注册,卸下后残留页面的写请求不许复活
  // 出新文件(读也一并挡,统一"卸下即不存在"语义)。
  const ghostKv = createGhostKvStore({
    getRootDir: () => ownerScopedUserDataPath('ghost-kv'),
    log,
    validate: (instance, value) => (readPluginHostUi(instance)?.host.settings ?? [])
      .every(field => !Object.hasOwn(value, field.id) || isGhostHostUiSettingValue(field, value[field.id])),
    onWrite: instance => {
      if (readPluginHostUi(instance)?.host.settings?.length) notifyAppSettingsChanged(`plugins.${instance}`);
    },
  });
  ghostSetupKvStore = ghostKv;
  configurePluginSettings({
    entries: () => [...listPluginHostUi()].flatMap(entry => entry.host.settings?.length ? [{
      instance: entry.config.plugin!.instance, title: entry.ghost.manifest.name, settings: entry.host.settings,
      assertCurrent: () => {
        entry.config.plugin!.assertCurrent();
        if (readPluginHostUi(entry.config.plugin!.instance) !== entry) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
      },
    }] : []),
    read: instance => ghostKv.read(instance),
    write: (instance, value) => {
      ghostKv.write(instance, value);
      getGhostSetupChangeBus().emit(instance, { source: 'kv' });
    },
  });
  const ghostInstalled = (ghostId: string): boolean => {
    if (isAppSessionBoundaryPending()) return false;
    const manager = getGhostManager();
    const target = typeof manager.readInstalledInstanceTarget === 'function'
      ? manager.readInstalledInstanceTarget(ghostId)
      : undefined;
    if (target) return isGhostAvailableForActiveSession(installedGhostStoragePart(target));
    return findGhostForInstanceId(ghostId) !== null;
  };
  setGhostKvStore({
    captureTarget: ghostInstallMutationTargetFor,
    isTargetCurrent: (ghostId, expectedTarget) => expectedTarget != null &&
      ghostInstallMutationTargetFor(ghostId) === expectedTarget,
    read: (ghostId) => (ghostInstalled(ghostId) ? ghostKv.read(ghostId) : {}),
    write: (ghostId, value) => {
      if (!ghostInstalled(ghostId)) return; // 幽灵写静默丢弃,不留文件
      ghostKv.write(ghostId, value);
      getGhostSetupChangeBus().emit(ghostId, { source: 'kv' });
    },
  });
  setGhostModelsHandler(({ ghostId, method, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    return handleGhostModelsRequest({
      ghostId, method, readBodyText, isCurrent,
      needs: () => (ghost ? ghost.manifest.models : null),
      store: publishedModelsStore(),
      onChanged: () => broadcastGhostsChanged(getGhostManager().list()),
    });
  });
  // /harnesses：执行引擎可用状态。内容变化只重算执行引擎注册表，不触发花名册侧效应。
  setGhostHarnessesHandler(({ ghostId, method, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    return handleGhostHarnessesRequest({
      ghostId, method, readBodyText, isCurrent,
      declared: () => (ghost ? ghost.manifest.harnesses : null),
      store: publishedHarnessesStore(),
      onChanged: () => reconcilePluginHarnesses(),
    });
  });
  // /harnesses/open-settings：页面在用户点击后请宿主打开自己某个引擎的供应商设置页。引擎须在当前
  // 注册表里(已启用、已批准、已声明)；只导航，不改任何设置。
  setGhostEngineSettingsHandler(({ ghostId, method, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    return handleGhostEngineSettingsRequest({
      method, readBodyText, isCurrent,
      declared: () => (ghost ? ghost.manifest.harnesses : null),
      registeredEngine: (harnessId) => {
        const engine = getPluginHarnessRegistry().list()
          .find((harness) => harness.ghostId === ghostId && harness.harnessId === harnessId);
        return engine && { ...engine, models: engine.models?.length ? engine.models : getCachedPluginHarnessModels(engine.key) };
      },
      consumeUserGesture: () => getGhostErrandSlot().consumeUserGesture(ghostId),
      open: (harnessId) => {
        const engine = getPluginHarnessRegistry().list()
          .find((harness) => harness.ghostId === ghostId && harness.harnessId === harnessId);
        if (!engine || !isCurrent()) return false;
        return openMainWindowPluginEngineSettings(engine.key);
      },
    });
  });
  configurePluginHarnessRegistry({
    listGhosts: availableGhosts,
    canRelayEnterpriseModels: (ghostId) => readEnterpriseModelRelayOrganization(ghostId) !== null,
    isAvailable: isGhostAvailableForActiveSession,
    readAvailability: (ghostId) => publishedHarnessesStore().read(ghostId),
    uiLocale: () => currentGhostAppContext().context.uiLocale,
    ownerScopeKey: () => JSON.stringify({
      ...captureDataOwnerBroadcastScope(),
      boundaryPending: isAppSessionBoundaryPending(),
    }),
    spawn: (ghostId, harnessId, options) => getGhostNodeRuntimeBroker().spawnHarness(ghostId, harnessId, options),
    requestRefresh: (ghostId) => sendToGhostLogic(ghostId, { type: 'harnesses-refresh-requested' }),
    readUsage: async (ghostId, harnessId, accountDir) => {
      const owner = captureDataOwnerBroadcastScope();
      const response = await getGhostNodeRuntimeBroker().handleRequest(ghostId, {
        type: 'node-request', method: 'usage',
        params: { harnessId, ...(accountDir !== undefined ? { accountDir } : {}) }, timeoutMs: 26000,
      });
      if (!isDataOwnerBroadcastScopeCurrent(owner)) return null;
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
    // 引擎账号(plugin-harnesses.md 引擎账号)：方法名与参数由注册表固定，回包按协议校验后才用。
    callAccount: async (ghostId, method, params, timing) => {
      const owner = captureDataOwnerBroadcastScope();
      const response = await getGhostNodeRuntimeBroker().handleRequest(ghostId, {
        type: 'node-request', method, params, ...timing,
      });
      return response.ok && isDataOwnerBroadcastScopeCurrent(owner) ? response.result : null;
    },
    accountRoot: pluginEngineAccountRoot,
    log,
  });
  // /secrets 只写通道(network user 与 node.secretBindings 凭证一律由意识
  // settingsHtml 收单入库——宿主凭证渲染 2026-07-13 整体退役):现查在装
  // 清单拿收单键集(意识更新后立即以新清单为准,不吃分区 handler 闭包里的
  // 旧快照);login-email 派生凭证没有收单动作,不在键集内。保险库真身 =
  // providerSecretStore(safeStorage 键名与官方别名同一套)。卸下后的残留
  // 请求查无此意识,统一 404。
  setGhostSecretsHandler(async ({ ghostId, method, pathname, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost) return { status: 404 };
    const networkSecretDecls = ghost.manifest.network?.secrets ?? [];
    const nodeSecretDecls = (ghost.manifest.node?.secretBindings ?? []).filter(
      (s) => !s.oauthSecret,
    );
    const userSecretKeys = networkSecretDecls
      // Host 派生与 oauth(主机托管授权)都没有"用户填值"这回事,
      // 不进 /secrets 收单键集(oauth 的 client 凭证走 /oauth 端点)。
      .filter(
        (s) => s.source !== 'login-email' && s.source !== 'oauth' && s.source !== 'oidc-token',
      )
      .map((s) => s.key)
      .concat(nodeSecretDecls.map((s) => s.key));
    // login-email 派生身份:GET 状态回查附 identity(= 当前登录邮箱,设置页
    // 只读展示"用的是哪个身份")。回给意识不算新增泄露面——插件详情已
    // 披露"将使用你的登录邮箱",且注入时它自己的服务端本就可见。写/删 405。
    const identitySecretKeys = networkSecretDecls
      .filter((s) => s.source === 'login-email')
      .map((s) => s.key);
    const managedSecretDecls = networkSecretDecls.filter((s) => s.source === 'oidc-token');
    const connectionResolution =
      managedSecretDecls.length > 0
        ? (() => {
            try {
              return resolveConnectionAudienceForGhost(ghostId);
            } catch {
              return null;
            }
          })()
        : null;
    const managedSecretStates = managedSecretDecls.map((s) => ({
      key: s.key,
      saved: isConnectionSecretReady(s.inject.hosts ?? [], connectionResolution),
    }));
    const ghCliSecretDecls = canUseGithubHostCredentials(ghost)
      ? networkSecretDecls.filter((s) => s.source === 'gh-cli')
      : [];
    const ghCliAvailable =
      method === 'GET' && pathname === '/secrets' && ghCliSecretDecls.length > 0
        ? await getSharedGhCliTokenSource().probeAvailability() || Boolean(await readGithubAppToken().catch(() => null))
        : false;
    return handleGhostSecretsRequest({
      method,
      pathname,
      readBodyText,
      isCurrent,
      userSecretKeys,
      checkSecretKeys: networkSecretDecls.filter((s) => s.check && (!s.source || s.source === 'user')).map((s) => s.key),
      checkSecret: (key, value) => {
        const secret = networkSecretDecls.find((s) => s.key === key)!;
        return checkGhostSecret({ instanceKey: ghostId, secret, value, isCurrent,
          fetch: (url, init) => outboundFetch(url, init) });
      },
      identitySecretKeys,
      managedSecretStates,
      hostCredentialStates: ghCliSecretDecls.map((s) => ({
        key: s.key,
        source: 'gh-cli' as const,
        available: ghCliAvailable,
        managedSetup: true,
      })),
      getLoginEmail: () => getAuthState().user?.email ?? null,
      ghostId,
      vault: {
        saved: (id, key) => readGhostSecret(id, key) !== null,
        tail: (id, key) => readGhostSecretTail(id, key),
        store: (id, key, value) => {
          const stored = storeGhostSecret(id, key, value);
          if (stored) getGhostSetupChangeBus().emit(id, { source: 'secret', ref: key });
          return stored;
        },
        remove: (id, key) => {
          removeGhostSecret(id, key);
          getGhostSetupChangeBus().emit(id, { source: 'secret', ref: key });
        },
      },
      // 入库成功 → 主机代言 tips("凭证「xxx」已保存",带意识身份头);
      // 文案里的名字用清单声明的 label(给用户看的名称),兜底裸 key。
      onStored: (secretKey) => {
        const label =
          networkSecretDecls.find((s) => s.key === secretKey)?.label ??
          nodeSecretDecls.find((s) => s.key === secretKey)?.label ??
          secretKey;
        broadcastGhostHostNotice(ghostId, { textKey: 'secretSaved', textArgs: { name: label } });
      },
      log,
    });
  });
  // /oauth 通道(source:'oauth' 凭证的设置页动作面,FORGE_GUIDE §4.7):
  // client 凭证只写入库、连接/断开/默认账号由主机代办。同 /secrets 模式
  // 现查在装清单(意识更新立即以新声明为准);卸下后残留请求统一 404。
  setGhostOauthHandler(async ({ ghostId, method, pathname, readBodyText, isCurrent }) => {
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost) return { status: 404 };
    const runtimeManifest = ghost.manifest;
    const oauthSecrets = new Map<string, GhostOauthDecl>();
    for (const s of runtimeManifest.network?.secrets ?? []) {
      if (s.source === 'oauth' && s.oauth) oauthSecrets.set(s.key, s.oauth);
    }
    return handleGhostOauthRequest({
      method,
      pathname,
      readBodyText,
      isCurrent,
      oauthSecrets,
      networkHosts: runtimeManifest.network?.hosts,
      manager: getGhostOauthAccountManager(),
      ghostId,
      isTokenBrokerAuthorized: (id) => isGhostTokenBrokerAuthorized(id, 'runtime'),
      withMutationLock: withActiveOwnerGhostOauthMutationLock,
      onChanged: (secretKey) => {
        getGhostSetupChangeBus().emit(ghostId, { source: 'oauth', ref: secretKey });
        broadcastGhostsChanged(getGhostManager().list(), false, { projectionOnly: true });
      },
      log,
    });
  });
  // /connections 通道(network.connections 多连接的设置页动作面,FORGE_GUIDE
  // §4.7):地址 + token 成对入库、回查状态、删除、设默认。同 /secrets 模式
  // 现查在装清单(意识更新立即以新声明为准);卸下后残留请求统一 404。
  // 关键闸:**新增地址必须过 main 侧受信确认弹窗**——意识设置页是意识自绘
  // 的不可信界面,动态白名单扩张必须由主机模态拿到用户点头(规则 9:用代码
  // 保证,不靠意识自觉)。
  setGhostConnectionsHandler(async ({ ghostId, method, pathname, readBodyText, isCurrent, confirmConnection }) => {
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost) return { status: 404 };
    const connectionDecls = ghost.manifest.network?.connections ?? [];
    const decls = new Map<string, { label: string; maxConnections: number; source?: 'glab-cli' }>();
    for (const c of connectionDecls) {
      decls.set(c.key, {
        label: c.label,
        maxConnections: c.maxConnections ?? GHOST_NETWORK_MAX_CONNECTIONS_PER_DECL,
        ...(c.source === 'glab-cli' ? { source: 'glab-cli' as const } : {}),
      });
    }
    const allowGlab = connectionDecls.some((c) => c.source === 'glab-cli') && canUseGitlabHostCredentials(ghost);
    return handleGhostConnectionsRequest({
      method,
      pathname,
      readBodyText,
      isCurrent,
      decls,
      manager: getGhostConnectionManager(),
      ...(allowGlab ? { readGlabHosts: () => glabCliTokenSource.listLoggedInHosts() } : {}),
      ghostId,
      // 受信确认:main 侧系统模态(对照 bootstrap 的 moveToApplications 弹窗
      // 用法),默认落在「取消」上防误触;意识名从在装清单现查。
      confirmAddHost: async (declLabel, host) => {
        if (confirmConnection) return confirmConnection(declLabel, host);
        const ghostName = (findGhostForInstanceId(ghostId))?.manifest.name ?? ghostId;
        // main 迷你 i18n 只内置 {{appName}} 插值,其余变量按其约定在调用点
        // 自行 replace(对照 bootstrap 菜单的用法)。
        const { response } = await dialog.showMessageBox({
          type: 'question',
          title: t('settings.ghosts.connections.confirmTitle'),
          message: t('settings.ghosts.connections.confirmMessage')
            .replaceAll('{{name}}', ghostName)
            .replaceAll('{{host}}', host),
          detail: t('settings.ghosts.connections.confirmDetail').replaceAll('{{label}}', declLabel),
          buttons: [
            t('settings.ghosts.connections.confirmAllow'),
            t('settings.ghosts.connections.confirmCancel'),
          ],
          defaultId: 1,
          cancelId: 1,
        });
        return response === 0;
      },
      onChanged: (declKey) => {
        getGhostSetupChangeBus().emit(ghostId, { source: 'connection', ref: declKey });
      },
      // 新连接添加成功 → 主机代言 tips(带意识身份头;与 secretSaved 同接法)。
      onAdded: (declKey) => {
        const label = connectionDecls.find((c) => c.key === declKey)?.label ?? declKey;
        broadcastGhostHostNotice(ghostId, { textKey: 'connectionAdded', textArgs: { label } });
      },
      log,
    });
  });
  // 主机正常退出:逐个销毁沙箱(docs/dev-rules/plugin-security-and-authoring.md 的"关完才走";
  // 主进程被强杀时 Chromium 会级联回收渲染子进程,无孤儿)。
  app.on('before-quit', () => {
    ghostIdleReaperSingleton?.dispose();
    hostToolPollGuardSingleton?.clear();
    runtime.destroyAll();
    getGhostNodeRuntimeBroker().destroyAll();
    changeChecksSingleton?.dispose();
    void getGhostBrowserExtensionSlot().dispose();
  });
  const suspendPluginApps = () => { void revokePluginAppServers().catch(() => log.warn('plugin page revocation on suspend failed')); };
  const stopSuspendPluginApps = onPowerMonitorEvent('suspend', suspendPluginApps);
  onQuit('plugin-ui', async () => { stopSuspendPluginApps(); await revokePluginAppServers(); }, 'async');
  registerLibraryQuit(onQuit, () => librarySlotSingleton);
  onQuit('plugin-downloads', async () => {
    await pluginDownloads.stopAndWait();
    await Promise.all([...anonymousDownloadRoots].map(async ([id, { root, scope }]) => {
      await stopPluginAppInstance(id);
      await getGhostNodeRuntimeBroker().stopAndWait(id);
      await pluginDownloads.removePlugin(id, root, scope);
    }));
  }, 'async');

  // Stable-owner 后处理序列：先完成内置插件对账，再恢复常驻插件和旧账号凭证。
  // 旧凭证迁移保持 best-effort，不阻塞其他插件；任一迁移异常会把本 owner scope
  // 保持为 retry-pending，避免被 coordinator 误记为完成。
  const activateGhostsAndMigrateLegacyAccounts = (): 'completed' | 'retry-pending' => {
    const ghosts = manager.list();
    // 内置插件无变更时 builtinReconcile 会跳过 broadcastGhostsChanged；这里主动对账一次，
    // 确保重启后已安装的插件引擎立刻注册到 Maker，避免恢复中的 ACP 任务命中启动空窗。
    reconcilePluginHarnesses(ghosts);
    for (const ghost of ghosts) spawnIfResident(ghost);
    void manager.reconcilePendingRootNamespaces(false).catch((error) => {
      log.warn('namespace migration reconcile failed', {
        err: error instanceof Error ? error.message : String(error),
      });
    });
    let legacyMigrationNeedsRetry = false;
    const activeOwnerId = getActiveAppSession().dataOwnerId;
    const canMigrateLegacyAccounts =
      getAppCapabilities().canUseCindyAccountServices &&
      activeOwnerId !== null &&
      hasLegacyOwnerNamespaceClaim(activeOwnerId);
    const canMigrateLegacyAccountTarget = (id: string): boolean => {
      if (!canMigrateLegacyAccounts) return false;
      const ghost = findGhostForPhysicalStoragePart(id);
      if (ghost?.manifest.id !== id || ghost.approval?.state !== 'approved') return false;
      const receipt = manager.readApprovedInstallReceipt(id, ghost.approval.revision);
      return receipt !== null && (receipt.legacyFirstPartyEligible === true ||
        (ghost.builtin === true && isCindyOfficialTrustInfo(receipt.trust)));
    };
    const canMigrateLegacyOauthTarget = (id: string, secretKey: string): boolean => {
      if (!canMigrateLegacyAccountTarget(id)) return false;
      const decl = findGhostForPhysicalStoragePart(id)?.manifest.network?.secrets?.find(
        (secret) => secret.key === secretKey && secret.source === 'oauth',
      )?.oauth;
      if (!decl) return false;
      if (id === XD_ATLASSIAN_GHOST_ID) return decl.tokenBroker === 'jira';
      return decl.tokenBroker === undefined && typeof decl.clientId === 'string' &&
        decl.clientId.trim().length > 0 && [
          'https://oauth2.googleapis.com/token',
          'https://accounts.google.com/o/oauth2/token',
          'https://www.googleapis.com/oauth2/v4/token',
        ].includes(decl.tokenUrl);
    };
    // 老 Jira/Confluence 集成 → XD Atlassian 意识的一次性搬账(lizi_jira /
    // lizi_confluence 退役配套):老 rt 与 server broker 同一 Atlassian 应用,
    // tokenBroker 模式走同一 broker 刷新,令牌通用;幂等语义同上。
    if (
      canMigrateLegacyOauthTarget(XD_ATLASSIAN_GHOST_ID, XD_ATLASSIAN_SECRET_KEY)
    ) {
      try {
        const legacyDir = path.join(app.getPath('userData'), 'safe-storage');
        const migration = migrateAtlassianAccountsWithResult({
          readLegacyRefreshToken: () =>
            readLegacyEncryptedSecret(path.join(legacyDir, LEGACY_JIRA_RT_FILE)),
          readLegacyConnection: () =>
            readLegacyJson(path.join(legacyDir, LEGACY_JIRA_CONNECTION_FILE), (raw) => {
              if (!raw || typeof raw !== 'object') return null;
              const candidate = raw as { email?: unknown };
              return { email: typeof candidate.email === 'string' ? candidate.email : null };
            }),
          vault: {
            read: (ghostId, storageKey) => readGhostSecret(ghostId, storageKey),
            store: (ghostId, storageKey, value) => storeGhostSecret(ghostId, storageKey, value),
            remove: (ghostId, storageKey) => removeGhostSecret(ghostId, storageKey),
          },
          log,
        });
        if (migration.retryPending) legacyMigrationNeedsRetry = true;
        if (migration.migrated > 0) {
          getGhostSetupChangeBus().emit(XD_ATLASSIAN_GHOST_ID, {
            source: 'oauth',
            ref: XD_ATLASSIAN_SECRET_KEY,
          });
        }
      } catch (err) {
        legacyMigrationNeedsRetry = true;
        log.warn('xd-atlassian 搬账意外失败(不阻断启动)', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // 老 Slack 官方 MCP → cindy-slack 意识的搬账已随意识退役删除
    // (2026-07-19 Slack 能力并轨 hook 通道;存量意识凭证由
    // RETIRED_BUILTIN_GHOSTS 对账清理)。
    // 老 GitHub 集成 → GitHub 意识(cindy-github)的一次性搬账(lizi_github 退役配套):
    // PAT 直接迁入意识 user 凭证槽;仅迁 github.com 连接(意识白名单静态
    // 钉死 github.com,GHE token 迁了也只会 401);幂等语义同上。
    if (
      canMigrateLegacyAccountTarget(CINDY_GITHUB_GHOST_ID)
    ) {
      try {
        const legacyDir = path.join(app.getPath('userData'), 'safe-storage');
        const migration = migrateGithubAccountsWithResult({
          readLegacyToken: () =>
            readLegacyEncryptedSecret(path.join(legacyDir, LEGACY_GITHUB_TOKEN_FILE)),
          readLegacyConnection: () =>
            readLegacyJson(path.join(legacyDir, LEGACY_GITHUB_CONNECTION_FILE), (raw) => {
              if (!raw || typeof raw !== 'object') return null;
              const candidate = raw as { host?: unknown };
              return { host: typeof candidate.host === 'string' ? candidate.host : null };
            }),
          vault: {
            read: (ghostId, storageKey) => readGhostSecret(ghostId, storageKey),
            store: (ghostId, storageKey, value) => storeGhostSecret(ghostId, storageKey, value),
          },
          log,
        });
        if (migration.retryPending) legacyMigrationNeedsRetry = true;
        if (migration.migrated > 0) {
          getGhostSetupChangeBus().emit(CINDY_GITHUB_GHOST_ID, {
            source: 'secret',
            ref: CINDY_GITHUB_SECRET_KEY,
          });
        }
      } catch (err) {
        legacyMigrationNeedsRetry = true;
        log.warn('cindy-github 搬账意外失败(不阻断启动)', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // 老 GitLab 集成 → Cindy GitLab 意识(cindy-gitlab)的一次性搬账
    // (lizi_gitlab 退役配套):PAT + 实例地址迁入意识多连接声明
    // (gitlab_conn)并设为默认;仅迁 https 且不带端口的实例(意识出网
    // 仅 https、连接白名单只认裸域,迁了也打不通);幂等语义同上。
    if (
      canMigrateLegacyAccountTarget(CINDY_GITLAB_GHOST_ID)
    ) {
      try {
        const legacyDir = path.join(app.getPath('userData'), 'safe-storage');
        const migration = migrateGitlabAccountsWithResult({
          readLegacyToken: () =>
            readLegacyEncryptedSecret(path.join(legacyDir, LEGACY_GITLAB_TOKEN_FILE)),
          legacyTokenExists: () => {
            try {
              return fs.existsSync(path.join(legacyDir, LEGACY_GITLAB_TOKEN_FILE));
            } catch {
              return false;
            }
          },
          readLegacyConnection: () =>
            readLegacyJson(path.join(legacyDir, LEGACY_GITLAB_CONNECTION_FILE), (raw) => {
              if (!raw || typeof raw !== 'object') return null;
              const candidate = raw as { baseUrl?: unknown; username?: unknown };
              return {
                baseUrl: typeof candidate.baseUrl === 'string' ? candidate.baseUrl : null,
                username: typeof candidate.username === 'string' ? candidate.username : null,
              };
            }),
          manager: getGhostConnectionManager(),
          log,
        });
        if (migration.retryPending) legacyMigrationNeedsRetry = true;
        if (migration.migrated > 0) {
          getGhostSetupChangeBus().emit(CINDY_GITLAB_GHOST_ID, {
            source: 'connection',
            ref: CINDY_GITLAB_CONNECTION_KEY,
          });
        }
      } catch (err) {
        legacyMigrationNeedsRetry = true;
        log.warn('cindy-gitlab 搬账意外失败(不阻断启动)', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return legacyMigrationNeedsRetry ? 'retry-pending' : 'completed';
  };

  void app.whenReady().then(() => {
    bindForgePackStagingTempDir(() => app.getPath('temp'));
    onAuthStateChange(() => {
      // Warm before publishing this owner; optional provisioning may still wait.
      if (!isAppSessionBoundaryPending()) warmRuntimePluginSettings();
      // Login/logout, Membership switches, and refresh integration all cross
      // an auth notification boundary. Discard every short-lived Connection
      // assertion so a late request can never reuse the previous identity.
      connectionTokenProviderSingleton?.clearAll();
      invalidateForgePackTicketsForOwner(getActiveAppSession());
      // 当前任务绑定属于窗口内的 owner 上下文，切账号/会员身份后不得沿用旧快照。
      ghostSessionFocusByWebContents.clear();
      if (!getAppCapabilities().canUseCindyAccountServices) suspendCindyAccountGhosts();
      // Even when provisioning itself is a no-op, the renderer and agent
      // roster must immediately reflect the new session capability set.
      broadcastGhostsChanged(manager.list());
      // 未读账本按 owner 分文件,换账号后必须整表替换,否则账号 A 的绿点与摘要
      // 会留在账号 B 的插件入口与卡片上(跨账号残留)。
      broadcastGhostUnreadSnapshot();
    });
  });

  stableOwnerPostCommitTask = async (reason, scope) => {
    warmRuntimePluginSettings();
    scheduleHandoffSweep(scope);
    const outcome = await scheduleBuiltinReconcile(reason, scope);
    if (outcome === 'deferred') return outcome;
    if (
      activeOwnerScopeKey() !== scope.scopeKey ||
      getActiveAppSession().dataOwnerId !== scope.dataOwnerId
    ) {
      return 'deferred';
    }
    // Resident activation is account-free for audience:"all" bundled plugins.
    // The migration body has its own committed-owner gate, so signed-out runs
    // the common activation phase without touching legacy account data.
    const activationOutcome = activateGhostsAndMigrateLegacyAccounts();
    // Plugins chosen by automation event triggers start listening once the owner's plugins are active.
    activatePluginEventListeners();
    if (
      activeOwnerScopeKey() !== scope.scopeKey ||
      getActiveAppSession().dataOwnerId !== scope.dataOwnerId
    ) {
      return 'deferred';
    }
    return outcome === 'failed'
      ? 'failed'
      : outcome === 'retry-pending' || activationOutcome === 'retry-pending'
        ? 'retry-pending'
        : 'completed';
  };

  // ── 管子(脑机接口)main 侧 handler(docs/dev-rules/plugin-security-and-authoring.md)──────────────
  // 身份不信任 sender 自报,一律按 webContents id 反查绑定表验身。
  // 上行白名单:tool-result(交卷,派发器配对验身)/ tool-progress(长任务
  // 心跳续命,派发器配对验身)/ host-request(公开宿主上下文)/ cindy-request(cindy 槽
  // 代办,返回值即结果)/ card-update(卡槽③供片,cardService 校验链)/
  // notify(系统提示,notifySlot 资格审+限速)/ fs-request(fs 槽代写文件,
  // fsSlot 三档守门)/ agent-request(Agent 新回合,一次性用户票或后台权限
  // 守门)/ agent-errand-request(派活取件,agent.errand 加档 + 频控守门)/
  // node-request(随包 Node JSON-RPC/MCP stdio 中继)/ pick-request
  // (系统级选文件夹,用户亲选即授权)/ preview-request(右侧栏开预览标签,
  // preview.hosts 白名单守门)/ workspace-request(工作区会话入口,亲选或
  // 确认卡授权,判重/创建在 workspaceSlot)。其它类型一律拒。
  ipcMain.handle('ghost-pipe:ping', (event) => {
    const id = ghostIdForLogicWebContents(event.sender.id);
    if (!id) throwIpcError('PERMISSION_DENIED', '非意识电子脑上下文');
    requireGhostAvailableForActiveSession(id);
    const consumers = nativePluginUi.consumers(id);
    return { ok: true, id, ...(consumers ? { nativeUiConsumers: consumers } : {}) };
  });
  const executionPipe = createGhostExecutionPipe({
    dispatcher: () => getGhostPipeDispatcher(),
    fetch: (id, payload) => getGhostNetworkSlot().handleFetchRequest(id, payload),
    network: (id, payload) => getGhostNetworkSlot().handleNetworkRequest(id, payload),
    files: (id, payload, current) => getGhostFsSlot().handleFsRequest(id, payload, current),
    library: (id, payload) => getGhostLibrarySlot().handleLibraryRequest(id, payload),
    download: (id, payload, current) => pluginDownloads.handle(id, payload, current),
    node: (id, payload, current) => pluginDownloads.withNodeDownloads(id, payload as Record<string, unknown>,
      request => getGhostNodeRuntimeBroker().handleRequest(id, request), current),
    hostTools: requestPluginHostToolCall,
    warn: (message, details) => log.warn(message, details),
  });
  const readGhostResourceUsage = createGhostResourceUsageReader({
    findGhost: findGhostForInstanceId,
    readOwner: getActiveAppSession,
    ghostIdForLogicWebContents,
  });
  const sessionStateSlot = new GhostSessionStateSlot({
    getGhost: findGhostForInstanceId,
    readSessions: (sessionIds) => readGhostSessionStateRows(getDbClient(), sessionIds),
  });
  ipcMain.handle('ghost-pipe:send', async (event, payload: unknown) => {
    const id = ghostIdForLogicWebContents(event.sender.id);
    if (!id) throwIpcError('PERMISSION_DENIED', '非意识电子脑上下文');
    requireGhostAvailableForActiveSession(id);
    const type = (payload as { type?: unknown } | null)?.type;
    if (type !== 'host-tool-request') {
      if (
        type === 'ui-state-update' ||
        type === 'recommendations-update' ||
        type === 'host-request' ||
        type === 'session-state-request' ||
        type === 'change-checks-request' ||
        type === 'change-check-result'
      ) {
        noteGhostRuntimeActivity(id);
      } else {
        noteGhostAutonomousActivity(id);
      }
    }
    const coreResult = executionPipe(id, payload, () => !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id);
    if (coreResult !== undefined) return coreResult;
    if (type === 'session-state-request') {
      const owner = ghostOwnerScope.capture();
      const ownerId = getActiveAppSession().dataOwnerId;
      return sessionStateSlot.handleRequest(id, payload, () =>
        ownerId != null && getCurrentDbClientUserId() === ownerId &&
        ghostOwnerScope.isCurrent(owner) && ghostOwnerScope.isStable(owner) &&
        !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id);
    }
    if (type === 'ui-state-update') return publishPluginUiControl(id, payload);
    if (type === 'recommendations-update') {
      const ghost = findGhostForInstanceId(id);
      if (!ghost || !ghost.enabled) return { ok: false, errorCode: 'GHOST_ASLEEP' };
      return replaceGhostRecommendations(id, (payload as { items?: unknown }).items);
    }

    // tool-progress = 长任务心跳续命(配对/验身/天花板都在派发器;
    // 拒因只进日志,恒回 ok,与 tool-result 同纪律不给沙箱探测面)。

    // host-request = 读取宿主只读信息。app-context 不要求卡槽；cindy-preference
    // 只返回调用插件自己已声明能力的当前选型，不返回其它插件配置或凭证。
    // resource-usage 只返回本机及同 owner × 安装实例的进程合计。
    // 未知 kind 明确拒绝，避免接口悄悄扩面。
    if (type === 'change-checks-request') return getGhostChangeChecks().request(id, payload);
    if (type === 'change-check-result') {
      getGhostChangeChecks().result(id, payload);
      return { ok: true };
    }
    if (type === 'host-request') {
      const kind = (payload as { kind?: unknown } | null)?.kind;
      if (kind === 'app-context') return currentGhostAppContext();
      if (kind === 'capabilities') {
        const ghost = findGhostForInstanceId(id);
        return buildGhostHostCapabilities({
          hostVersion: app.getVersion(),
          hostKind: 'desktop',
          surfaces: {
            card: true,
            mcpApps: true,
            nativeUi: true,
            pick: true,
            form: true,
            mobileRelay: true,
          },
          features: {
            'task.autoRenameGuard': true,
            'task.contextSnapshot': true,
            'scheduler.dedicatedSession': true,
            'scheduler.modelGroup': true,
            'scheduler.prTrigger': true,
            'models.remoteRoutes': true,
            // Same source the `model-prices` dispatch reads (`getActiveCatalog().modelRegistry`),
            // so the capability bit never claims support the call would deny.
            [GHOST_FEATURE_MODELS_PUBLIC_PRICES]: Boolean(getActiveCatalog().modelRegistry),
            'models.enterprisePluginRelay': true,
            'tasks.hiddenTasks': true,
            'tasks.pluginDefaultModel': true,
            'card.liveSlots': true,
            'card.taskArchive': true,
            'card.copyLink': true,
          },
          manifest: ghost?.manifest ?? null,
          catalogServices: hostServiceCatalog.projectForCapabilities(),
        });
      }
      if (kind === 'control-points') return { ok: true, points: ghostControlPointInfo(id) };
      if (kind === 'cindy-preference') {
        return getGhostConfiguredMediaModel(
          id,
          (payload as { capability?: unknown } | null)?.capability,
        );
      }
      return readGhostResourceUsage(id, kind, () => !event.sender.isDestroyed() &&
        ghostIdForLogicWebContents(event.sender.id) === id && isGhostAvailableForActiveSession(id));
    }
    // cindy-request = 请 Cindy 本体代办;旧名 model-request 静默兼容(更名前的老包)。
    if (type === 'cindy-request' || type === 'model-request') {
      const callId = (payload as { callId?: unknown } | null)?.callId;
      const sessionId = getPluginTaskSourceSessionId(id, typeof callId === 'string' ? callId : undefined);
      return withCindyMediaBillingSession(sessionId, () =>
        getGhostCindySlot().handleModelRequest(id, payload, sessionId),
      );
    }
    // fetch-request = network 槽代理 HTTP(invoke 返回值即响应,机制同上)。


    // fs-request = fs 槽代写文件(私有目录/workdir/save 票据三档守门在 fsSlot;
    // invoke 返回值即结构化结果,失败带人话原因供意识作者调试)。

    // library-request = library 持久作品库(资格审/binding 根解析/owner scope
    // 复核/SQL 语句门在 librarySlot;结果结构化 errorCode,永不 reject)。
    if (type === 'device-sync-request') return pluginDeviceSync.handle(id, payload);
    // live-screen-view-request = 提供设备画面的插件，在自己的页面里查看本账号另一台电脑上
    // 同一插件的画面（资格、目标绑定和输入校验都在 pluginViews）。
    if (type === 'live-screen-view-request') return pluginLiveScreenViews.handle(id, payload);

    // agent-request = 让 Cindy Agent 开始一个普通 user 回合；插件文本绝不
    // 进入 system prompt。票据、会话归属、模板和后台权限都在 agentSlot。
    if (type === 'agent-request') {
      return getGhostAgentSlot().handleRequest(id, payload);
    }
    // agent-errand-request = 派活取件(agent 槽 errand 加档):任务进插件
    // 专属 errand 会话跑一轮,最终回复文字取回给插件;任务文本同样只进
    // 普通 user 消息。资格审/频控/任务表在 errandSlot,会话与收口在注入
    // 的 runner(maker-ipc)。
    // observe-request = 只读查看项目任务元数据并打开任务;独立于 tasks,仅本机逻辑页。
    if (type === 'observe-request') {
      if (findGhostForInstanceId(id)?.manifest.agent?.observe !== true) {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      if ((payload as { mobilePageId?: unknown } | null)?.mobilePageId !== undefined) {
        return { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', message: 'UNSUPPORTED_CAPABILITY', retryable: false } };
      }
      const owner = getActiveDataOwnerPushStamp();
      const isCurrent = () => {
        const current = getActiveDataOwnerPushStamp();
        return owner.dataOwnerId === current.dataOwnerId && owner.ownerGeneration === current.ownerGeneration &&
          !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id;
      };
      const confirmCapability = (facts: GhostInstallConsentFacts) => {
        const window = getDeepLinkMainWindow();
        if (!window || !isTrustedAppRendererWindow(window)) return Promise.resolve(false);
        return createWindowGhostInstallConsentPrompt(window.webContents)({ purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts });
      };
      try {
        if (!await requestPluginTaskApproval(id, isCurrent, confirmCapability, false, 'observe')) {
          return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
        }
      } catch {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      const revision = pluginObserveAuthorizationRevision(id);
      return handlePluginObserveRequest(pluginObserveAdapter, payload, () => {
        if (isAppSessionBoundaryPending() || !isCurrent() || !revision || pluginObserveAuthorizationRevision(id) !== revision)
          throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' });
      }, () => hasPluginHostToolGroupApproval(findGhostForInstanceId(id), 'history'));
    }
    if (type === 'companions-request') {
      if (findGhostForInstanceId(id)?.manifest.agent?.companions !== true) {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      if ((payload as { mobilePageId?: unknown } | null)?.mobilePageId !== undefined) {
        return { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', message: 'UNSUPPORTED_CAPABILITY', retryable: false } };
      }
      const owner = getActiveDataOwnerPushStamp();
      const isCurrent = () => {
        const current = getActiveDataOwnerPushStamp();
        return owner.dataOwnerId === current.dataOwnerId && owner.ownerGeneration === current.ownerGeneration &&
          !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id;
      };
      const confirmCapability = (facts: GhostInstallConsentFacts) => {
        const window = getDeepLinkMainWindow();
        if (!window || !isTrustedAppRendererWindow(window)) return Promise.resolve(false);
        return createWindowGhostInstallConsentPrompt(window.webContents)({ purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts });
      };
      // Answering a companion's request is delivering the owner's words to it: agent.targets as well.
      const answering = (payload as { kind?: unknown } | null)?.kind === 'answer';
      if (answering && findGhostForInstanceId(id)?.manifest.agent?.targets !== true) {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      try {
        const capabilities: PluginTaskCapability[] = answering ? ['companions', 'tasks', 'targets'] : ['companions'];
        for (const capability of capabilities) {
          if (!await requestPluginTaskApproval(id, isCurrent, confirmCapability, false, capability)) {
            return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
          }
        }
      } catch {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      const revision = pluginCompanionAuthorizationRevision(id);
      const targetRevision = answering ? pluginTargetAuthorizationRevision(id) : null;
      return handlePluginCompanionRequest(pluginCompanionAdapter, pluginCompanionHub, payload, {
        ghostId: id,
        assertAuthorized: () => {
          if (!isCurrent() || !revision || pluginCompanionAuthorizationRevision(id) !== revision ||
              (answering && (!targetRevision || pluginTargetAuthorizationRevision(id) !== targetRevision)))
            throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' });
        },
      });
    }
    if (type === 'tasks-request' || type === 'targets-request') {
      const owner = getActiveDataOwnerPushStamp();
      const pageId = (payload as { mobilePageId?: unknown }).mobilePageId;
      const pageCurrent = pageId === undefined ? undefined : mobilePluginPages?.captureSource(pageId, id);
      if (pageId !== undefined && !pageCurrent) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      const isCurrent = () => {
        const current = getActiveDataOwnerPushStamp();
        return owner.dataOwnerId === current.dataOwnerId && owner.ownerGeneration === current.ownerGeneration &&
          !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id && (!pageCurrent || pageCurrent());
      };
      if (type === 'targets-request' && pageId !== undefined) throw new Error('UNSUPPORTED_CAPABILITY');
      if (type === 'targets-request' && findGhostForInstanceId(id)?.manifest.agent?.targets !== true) {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      const wantsDelegation = type === 'targets-request' &&
        (payload as { kind?: unknown })?.kind === 'send' &&
        (payload as { delegation?: unknown })?.delegation !== undefined;
      // Do not ask for task/target grants for an execution path this build cannot run.
      if (wantsDelegation && !pluginTargetSlot.supportsDelegationExecution()) {
        return { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', message: 'UNSUPPORTED_CAPABILITY', retryable: false } };
      }
      const confirmCapability = (facts: GhostInstallConsentFacts) => {
        const pageId = (payload as { mobilePageId?: string }).mobilePageId;
        if (pageId) {
          const permissions = facts.kind === 'update' ? facts.added : facts.permissions;
          const interpolate = (key: string, args: Record<string, string> = {}) => Object.entries(args).reduce((value, [name, replacement]) => value.replaceAll(`{{${name}}}`, replacement), t(key));
          return showMobilePluginTaskPermission(id, pageId, {
            title: t('settings.ghosts.installConsent.addedTitle'), message: '',
            detail: permissions.map(item => [interpolate(`settings.ghosts.perm.${item.labelKey}`, item.labelArgs), item.detailKey ? interpolate(`settings.ghosts.perm.${item.detailKey}`, item.detailArgs) : item.detail].filter(Boolean).join('\n')).join('\n\n'),
            allow: t('settings.ghosts.connections.confirmAllow'), cancel: t('settings.ghosts.installConsent.cancel'),
          });
        }
        const window = getDeepLinkMainWindow();
        if (!window || !isTrustedAppRendererWindow(window)) return Promise.resolve(false);
        return createWindowGhostInstallConsentPrompt(window.webContents)({ purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts });
      };
      const result = await handlePluginTaskRequest(id, type === 'targets-request' ? { type: 'tasks-request', kind: 'capabilities' } : payload, {
        getGhost: findGhostForInstanceId, handler: pluginTaskHandler, isCurrent,
        ensureAuthorized: () => requestPluginTaskApproval(id, isCurrent, confirmCapability),
        ensureTargetsAuthorized: () => requestPluginTaskApproval(id, isCurrent, confirmCapability, false, 'targets'),
      });
      if (type !== 'targets-request' || !result.ok) return result;
      try {
        if (!await requestPluginTaskApproval(id, isCurrent, confirmCapability, false, 'targets')) {
          return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
        }
      } catch {
        return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
      }
      if (wantsDelegation) {
        try {
          if (!await requestPluginTaskApproval(id, isCurrent, confirmCapability, false, 'delegation')) {
            return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
          }
        } catch {
          return { ok: false, error: { code: 'PERMISSION_DENIED', message: 'PERMISSION_DENIED', retryable: false } };
        }
      }
      const revision = pluginTargetAuthorizationRevision(id);
      const assertAuthorized = () => {
        if (!isCurrent() || !revision || pluginTargetAuthorizationRevision(id) !== revision)
          throw Object.assign(new Error('PERMISSION_DENIED'), { code: 'PERMISSION_DENIED' });
      };
      try { return { ok: true, data: await pluginTargetSlot.handle(id, payload, assertAuthorized) }; }
      catch (error) {
        const rawCode = (error as { code?: unknown })?.code ?? (error instanceof Error ? error.message : '');
        const code = ['PERMISSION_DENIED', 'UNSUPPORTED_CAPABILITY', 'HOST_NOT_READY', 'INVALID_PARAMS', 'INVALID_ATTACHMENTS', 'INVALID_INVOCATION', 'TASK_BUSY', 'TARGET_UNAVAILABLE', 'SUPERSEDED', 'REQUEST_KEY_CONFLICT', 'DELIVERY_UNCERTAIN', 'DELIVERY_REJECTED', 'STALE_REVISION', 'ROUTE_UNAVAILABLE'].includes(String(rawCode)) ? String(rawCode) : 'HOST_NOT_READY';
        return { ok: false, error: { code, message: code, retryable: code === 'TASK_BUSY' } };
      }
    }
    if (type === 'agent-errand-request') {
      return getGhostErrandSlot().handleRequest(id, payload);
    }
    // node-request 只在 main.js → contextBridge → 主机方向开放。子进程反向
    // JSON-RPC 请求恒被 broker 拒绝，因此 Node 不能绕过 main.js 控制 Cindy。

    // pick-request = 系统级选文件夹(pick 槽):用户亲手选中即授权,取消即拒;
    // 限速/单发/结果分档在 pickSlot。
    if (type === 'pick-request') {
      const source = (payload as { mobilePageId?: unknown }).mobilePageId;
      const current = source === undefined ? undefined : mobilePluginPages?.captureSource(source, id);
      if (source !== undefined && !current) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      return getGhostPickSlot().handleRequest(id, payload, current);
    }
    // workspace-request = 工作区会话入口(workspace 槽):目录亲选或确认卡
    // 授权,已有 active 会话复用;限速/判重/创建守门在 workspaceSlot。
    if (type === 'workspace-request') {
      const source = (payload as { mobilePageId?: unknown }).mobilePageId;
      const current = source === undefined ? undefined : mobilePluginPages?.captureSource(source, id);
      if (source !== undefined && !current) throw new Error('PLUGIN_PAGE_UNAVAILABLE');
      const request = payload as Record<string, unknown>;
      const result = await getGhostWorkspaceSlot().handleRequest(id, source === undefined ? payload : { ...request, focus: false }, current);
      if (source !== undefined && request.focus === true && result.ok && current?.()) mobilePluginPages?.present(source as string, id, { kind: 'task', taskId: result.sessionId });
      return result;
    }
    // preview-request = 右侧栏开预览标签(preview 槽):URL 必须命中身份卡
    // preview.hosts 白名单;守门/限速在 previewSlot,落地在 renderer。
    if (type === 'preview-request') {
      return getGhostPreviewSlot().handleRequest(id, payload);
    }
    // browser-extension-request = 浏览器扩展槽(browserExtension):插件向自己的扩展
    // 投递作业、推送配对身份、回传转交结果;资格审与桥接在 browserExtensionSlot。
    if (type === 'browser-extension-request') {
      return getGhostBrowserExtensionSlot().handleRequest(id, payload);
    }
    // task-view-request = 在任务右侧栏打开 / 聚焦插件自己的任务页(taskView 槽):
    // 只承载包内页面,不收网址;落点解析在 taskViewSlot,落地在 renderer。
    if (type === 'task-view-request') {
      return getGhostTaskViewSlot().handleRequest(id, payload);
    }
    // schedule-request = 打开自动化创建面板并预填(agent 槽的 schedule 加档):
    // 只开面板,任务由用户选模型后亲手保存才落库——本槽全程不碰 schedule storage。
    // 资格审/净化/频率钳制/限速在 scheduleSlot,落地在 renderer。
    if (type === 'routine-request') {
      // Teammate routines were removed: validated and answered as a no-op (routineSlot.ts).
      const owner = activeOwnerScopeKey();
      const ghost = findGhostForInstanceId(id);
      return handleRoutineRequest(ghost ?? undefined, payload, () => {
        if (activeOwnerScopeKey() !== owner || !ghost) return false;
        const current = findGhostForInstanceId(id);
        return Boolean(
          current?.enabled &&
            ghostInstallApprovalToken(current.approval) ===
              ghostInstallApprovalToken(ghost.approval),
        );
      });
    }
    if (type === 'schedule-request') {
      return getGhostScheduleSlot().handleRequest(id, payload);
    }
    if (type === 'mail-draft-update' || type === 'mail-draft-read') {
      const scope = captureDataOwnerBroadcastScope();
      const current = () => isDataOwnerBroadcastScopeCurrent(scope) && ghostIdForLogicWebContents(event.sender.id) === id;
      const ghost = findGhostForInstanceId(id);
      if (!ghost?.enabled || (ghost.manifest as { mail?: unknown }).mail !== true) return { ok: false };
      return type === 'mail-draft-read' ? getMailCardService().restore(id, payload, current) : getMailCardService().handle(id, payload, current);
    }
    if (type === 'card-update') {
      // 卡槽③供片:校验链(归属/卡槽/限速/净化)在 cardService,拒绝原因
      // 只进日志,恒回 { ok: true }(与 tool-result 同纪律,不给沙箱探测面)。
      const card = payload as { callId?: unknown; sourceCallId?: unknown };
      if (card.sourceCallId !== undefined) {
        if (typeof card.sourceCallId !== 'string' || typeof card.callId !== 'string') return { ok: true };
        const scope = captureDataOwnerBroadcastScope();
        const service = getGhostCardService();
        const target = service.callInfoOf(card.callId) ?? await getGhostCard(card.callId);
        if (!target || !isDataOwnerBroadcastScopeCurrent(scope) || ghostIdForLogicWebContents(event.sender.id) !== id ||
            !service.reopenForTool(id, card.callId, card.sourceCallId, { ghostId: target.ghostId, sessionId: target.sessionId ?? null })) return { ok: true };
      }
      getGhostCardService().handleCardUpdate(id, payload);
      return { ok: true };
    }
    if (type === 'event-verdict') {
      // 卡槽①钩子裁决:归属/形状校验在网关,冒名/过期静默丢,恒回 ok
      // (不给沙箱探测面)。
      getGhostSubscriptionGateway().handleVerdict(id, payload);
      return { ok: true };
    }
    if (type === 'file-open-result') {
      // open-file 回执:只认被问的同一实例,冒名/过期静默丢,恒回 ok。
      getGhostFileOpenerSlot().handleResult(id, payload);
      return { ok: true };
    }
    // notify = 系统提示(notify 槽):资格审/净化/限速在 notifySlot,
    // invoke 返回值即结构化结果(失败带人话原因,供意识作者调试)。
    if (type === 'notify') {
      return getGhostNotifySlot().handleNotify(id, payload);
    }
    // badge = 未读角标(badge 槽):资格审看 badge 卡槽、
    // 净化/限速/落盘在 badgeSlot。与 notify 的分工是"持久状态"对"一次性 toast"。
    if (type === 'badge') {
      return getGhostBadgeSlot().handleBadge(id, payload);
    }
    // confirm-request = 确认弹窗(confirm 槽):资格审/净化/限速/单飞在
    // confirmSlot,往返与超时兜底在 ghostConfirmDialogBridge。invoke 返回值即
    // 结构化结果:ok:true 只代表问到了,答案看 confirmed。
    if (type === 'confirm-request') {
      return getGhostConfirmSlot().handleRequest(id, payload);
    }
    // form-request = 表单弹窗(form 槽):校验/限速/单飞/前台判断在 formSlot,往返在
    // ghostFormDialogBridge。ok:true 只代表问到了,答案看 outcome。
    if (type === 'form-request') {
      return getGhostFormSlot().handleRequest(id, payload);
    }
    if (type === 'model-picker-request') {
      const target = ghostInstallMutationTargetFor(id);
      return getGhostModelPicker().request(id, payload, () =>
        !event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id &&
        target !== null && ghostInstallMutationTargetFor(id) === target);
    }
    throwIpcError('INVALID_PARAMS', '未知的管子消息类型');
  });

  ipcMain.handle('ghosts:model-picker:resolve', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const p = raw as { requestId?: unknown; route?: unknown; cleared?: unknown } | null;
    if (!p || typeof p.requestId !== 'string' || !p.requestId || p.requestId.length > 128)
      throwIpcError('INVALID_PARAMS', 'Invalid model picker response');
    return getGhostModelPicker().resolve(
      event.sender.id,
      p.requestId,
      p.route,
      p.cleared === true ? { cleared: true } : undefined,
    );
  });

  // ── 确认弹窗回包(confirm 槽)────────────────────────────────────────
  // renderer 上的确认框被用户点掉之后,把答案送回 main 结算那条挂起的管子请求。
  // 不校验 sender 归属:requestId 是 main 自己铸的 randomUUID,只在本机 renderer
  // 手里;陌生/重复的 id 由桥直接忽略(返回 handled:false),没有可利用面。
  // 非布尔的 confirmed 在桥里一律按"没同意"兜底,不给靠畸形回包骗到同意的路。
  ipcMain.handle('ghosts:confirm:resolve', async (_event, raw: unknown) => {
    const p = raw as { requestId?: unknown; confirmed?: unknown } | null;
    if (
      !p ||
      typeof p.requestId !== 'string' ||
      p.requestId.length === 0 ||
      p.requestId.length > 128
    ) {
      throwIpcError('INVALID_PARAMS', 'requestId must be a non-empty string');
    }
    const bridge = getGhostConfirmDialogBridge();
    if (!bridge) return { handled: false };
    return { handled: bridge.resolve(p.requestId, p.confirmed) };
  });

  // ── 表单弹窗回包(form 槽)──────────────────────────────────────────
  // 只认投递目标那个窗口的回包(桥按 webContents id 比对);answer 的形状与值由桥和槽
  // 按原表单收口,畸形回包一律按取消结算。
  ipcMain.handle('ghosts:form:resolve', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const p = raw as { requestId?: unknown; answer?: unknown } | null;
    if (!p || typeof p.requestId !== 'string' || p.requestId.length === 0 || p.requestId.length > 128) {
      throwIpcError('INVALID_PARAMS', 'requestId must be a non-empty string');
    }
    const bridge = getGhostFormDialogBridge();
    if (!bridge) return { handled: false };
    return { handled: bridge.resolve(event.sender.id, p.requestId, p.answer) };
  });

  ipcMain.handle('forge-oidc-install:resolve-confirm', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const p = raw as { requestId?: unknown; confirmed?: unknown } | null;
    if (
      !p ||
      typeof p.requestId !== 'string' ||
      p.requestId.length === 0 ||
      p.requestId.length > 128 ||
      typeof p.confirmed !== 'boolean'
    ) {
      throwIpcError('INVALID_PARAMS', 'invalid Forge OIDC install confirmation');
    }
    const bridge = getForgeOidcInstallConfirmBridge();
    if (!bridge) return { handled: false };
    return { handled: bridge.resolve(p.requestId, p.confirmed) };
  });

  // 安装／更新确认框的回答只认发起安装的那个窗口(按 webContents id 绑定)。
  ipcMain.handle('ghosts:install-consent:resolve', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const p = raw as { requestId?: unknown; confirmed?: unknown; deferAfterEngineTurns?: unknown } | null;
    if (
      !p ||
      typeof p.requestId !== 'string' ||
      p.requestId.length === 0 ||
      p.requestId.length > 128 ||
      typeof p.confirmed !== 'boolean' ||
      (p.deferAfterEngineTurns !== undefined && typeof p.deferAfterEngineTurns !== 'boolean')
    ) {
      throwIpcError('INVALID_PARAMS', 'invalid plugin install confirmation');
    }
    return {
      handled: installConsentWindowBridge.resolve(
        event.sender.id,
        p.requestId,
        p.confirmed,
        p.deferAfterEngineTurns ? { deferAfterEngineTurns: true } : undefined,
      ),
    };
  });

  // ── 意识聊天卡片取件(卡槽③;宿主 renderer 历史回放用)──────────────
  // 查询型 handler:无卡返回 { card: null },renderer 据此降级为通用媒体
  // 渲染(远程会话/被 GC 的历史卡都走这条),不抛 NOT_FOUND——规则 13 的
  // 显式例外(失败面需要 fallback 语义才能正确显示)。
  ipcMain.handle('ghosts:card:get', async (_event, callId: unknown) => {
    if (typeof callId !== 'string' || callId.length === 0 || callId.length > 128) {
      throwIpcError('INVALID_PARAMS', 'callId must be a non-empty string');
    }
    try {
      return { card: await getGhostCard(callId) };
    } catch (err) {
      // DB 未就绪等基建失败:按无卡降级(renderer 走 generic),只记日志。
      log.warn('ghosts:card:get failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { card: null };
    }
  });

  // A card of a task on another computer: read through that computer and sanitized again here.
  // Older hosts and unavailable links answer null, and the task keeps its plain tool rows.
  ipcMain.handle('ghosts:card:get-remote', async (event, deviceId: unknown, sessionId: unknown, callId: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const [{ remoteInvoke }, { fetchRemoteGhostCard }] = await Promise.all([
        import('../device-link/index.js'), import('./remoteCardFetch.js'),
      ]);
      return await fetchRemoteGhostCard(remoteInvoke, deviceId, sessionId, callId);
    } catch (err) {
      log.warn('ghosts:card:get-remote failed', { error: err instanceof Error ? err.message : String(err) });
      return { card: null, failed: true };
    }
  });

  // Attachment for a mail card of a task on another computer: chosen and uploaded here; only the
  // transfer reference and file name go to that computer, as with a phone upload.
  ipcMain.handle('ghosts:card:remote-mail-attachment', async (event, deviceId: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const [{ uploadRemoteMailAttachment }, { uploadLocalFile, mimeOf }, { withAgentNetMediaTarget }, { readDeviceLinkSettings }] = await Promise.all([
        import('./remoteMailAttachment.js'), import('../device-link/mediaTransfer.desktop.js'),
        import('../device-link/agentNetMediaRouting.js'),
        import('../device-link/settings-store.desktop.js'),
      ]);
      if (typeof deviceId !== 'string' || !/^[a-f0-9]{64}$/.test(deviceId)) throw new Error('INVALID_DEVICE_ID');
      const target = deviceId;
      const assertTarget = () => {
        if (readDeviceLinkSettings().disabledControlDeviceIds.includes(target)) throw new Error('DEVICE_LINK_CONTROL_DISABLED');
      };
      assertTarget();
      const { attachment } = await withAgentNetMediaTarget(target, () => uploadRemoteMailAttachment({
        pick: async () => {
          const result = await dialog.showOpenDialog({ properties: ['openFile'] });
          return result.canceled ? null : result.filePaths[0] ?? null;
        },
        upload: (file, options) => { assertTarget(); return uploadLocalFile(file, { ...options, assertCurrent: assertTarget }); },
        mimeOf,
      }));
      return { ok: true, attachment };
    } catch (err) {
      // Transfer errors can quote the chosen file's path; keep only known codes in the log.
      const code = err instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(err.message) ? err.message : 'UPLOAD_FAILED';
      log.warn('ghosts:card:remote-mail-attachment failed', { error: code });
      return { ok: false, attachment: null };
    }
  });

  registerEmbeddedGhostSessionFocus({
    hostOwnsFocus: sessionFocusDelegated,
    on: (channel, listener) => { ipcMain.on(channel, listener); },
    admit: guardTrustedAppRendererIpcOnEvent,
    record: recordGhostWindowSessionFocus,
    dispatch: noteGhostSessionFocused,
  });

  ipcMain.handle('ghosts:task-archive-status', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !id || id.length > 128) throwIpcError('INVALID_PARAMS', 'Invalid task');
    return readTaskArchiveStatus(id);
  });
  // 会话批量取卡(卡槽③;宿主 renderer 会话打开时一次性灌 byCallId)。查询型
  // handler:失败返回 { cards: [] } 让 renderer 照常渲染(缺历史卡自动降级),
  // 不抛(规则 13 显式例外)。含 turn 级自绘卡(callId = assistant 消息 clientId)。
  ipcMain.handle('ghosts:card:list-by-session', async (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 128) {
      throwIpcError('INVALID_PARAMS', 'sessionId must be a non-empty string');
    }
    try {
      return { cards: await listGhostCardsBySession(sessionId) };
    } catch (err) {
      log.warn('ghosts:card:list-by-session failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { cards: [] };
    }
  });

  // 权威实测高回填(宿主 renderer 量高后调;可信应用层,意识面板碰不到):
  // 历史回放据此零动画首帧贴合。clamp 与供片同一对常量;行不存在静默跳过。
  ipcMain.handle('ghosts:card:report-height', async (_event, callId: unknown, height: unknown) => {
    const parsed = parseCardHeightReport(callId, height);
    if (!parsed.ok) {
      throwIpcError('INVALID_PARAMS', parsed.error);
    }
    try {
      await updateGhostCardHeight(parsed.callId, parsed.height);
    } catch (err) {
      log.warn('ghosts:card:report-height failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return { ok: true };
  });

  // 交互卡(v2)按钮点击回传(宿主受信桥 → 校验归属 → 唤醒意识 → 管子下发
  // card-action)。fire-and-forget:恒回 { ok } 给 renderer(reason 仅日志),
  // 派发器内部永不抛;意识随后自绘 card-update 换新卡走既有回放路径。
  ipcMain.handle(
    'ghosts:card:action',
    async (event, callId: unknown, actionId: unknown, prompt?: unknown, formValues?: unknown, formChange?: unknown, modelSelection?: unknown) => {
      assertTrustedAppRendererEvent(event);
      const r = await getGhostCardActionDispatcher().dispatch(callId, actionId, prompt, undefined, formValues, formChange === true, undefined, modelSelection);
      return { ok: r.ok };
    },
  );

  // The detached sidebar keeps its shell; retirement details always open in a main window.
  ipcMain.handle('ghosts:activate-browser', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!mainShellWindows().some(window => window.webContents === event.sender))
      throwIpcError('PERMISSION_DENIED', 'Use the main window to choose a browser plugin');
    if (typeof id !== 'string' || !isGhostInstanceId(id))
      throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    requireGhostAvailableForActiveSession(id);
    const owner = captureGhostMutationOwner();
    return { ok: await getGhostBrowserExtensionSlot().activate(id, () => {
      if (!isSameGhostMutationOwner(owner) || !mainShellWindows().some(window => window.webContents === event.sender))
        throw new Error('BROWSER_ACTIVATION_STALE');
      assertTrustedAppRendererEvent(event);
      requireGhostAvailableForActiveSession(id);
    }) };
  });

  ipcMain.handle('ghosts:open-retirement', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isValidGhostId(id))
      throwIpcError('INVALID_PARAMS', 'Invalid plugin id');
    requireGhostAvailableForActiveSession(id);
    if (
      !getGhostManager()
        .list()
        .some((ghost) => ghost.manifest.id === id && ghost.retirement)
    ) {
      throwIpcError('NOT_FOUND', 'Retired plugin is not installed');
    }
    const windows = mainShellWindows();
    const target = windows.find((window) => window.isFocused()) ?? windows[0];
    if (!target) throwIpcError('PRECONDITION_FAILED', 'Main window is unavailable');
    target.webContents.send('ghosts:retirement-open', id);
    if (target.isMinimized()) target.restore();
    target.show();
    target.focus();
    return { ok: true };
  });

  ipcMain.handle('ghosts:acknowledge-retirement', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isPluginInstanceKey(id))
      throwIpcError('INVALID_PARAMS', 'Invalid plugin id');
    requireGhostAvailableForActiveSession(id);
    try {
      getGhostManager().acknowledgeRetirement(id);
    } catch (error) {
      throwIpcError('INTERNAL', error instanceof Error ? error.message : String(error));
    }
    return { ok: true };
  });

  const displayList = createGhostDisplayListHandler({
    scopeKey: activeOwnerScopeKey,
    isBoundaryPending: isAppSessionBoundaryPending,
    list: () => availableGhosts().map(projectGhostForRenderer),
    isScanComplete: () => getGhostManager().isInstallationScanComplete(),
    warn: () => log.warn('plugin display roster scan unavailable; retaining last owner projection'),
  });
  ipcMain.on('ghosts:list', (event) => {
    event.returnValue = displayList();
  });
  ipcMain.handle(GHOST_COMPOSER_LIST_CHANNEL, withGhostComposerHostRead(createGhostComposerListHandler({
    list: availableGhosts,
    disabledIds: listDisabledGhostIdsForWorkdir,
  }), getHostComposerRead));
  // Author tasks may contain private context: local trusted application UI only.
  ipcMain.on('ghosts:recommendations', (event) => {
    const empty = { ownerId: null, sources: [], recentIds: [], newlyInstalledId: null };
    if (!isTrustedAppRendererEvent(event)) {
      event.returnValue = empty;
      return;
    }
    try {
      event.returnValue = buildGhostRecommendationSnapshot(
        getActiveAppSession().dataOwnerId,
        availableGhosts(),
        readGhostRecommendationEntries(),
        loadGhostRecentIds(),
      );
    } catch {
      log.warn('ghost recommendation snapshot unavailable');
      event.returnValue = empty;
    }
  });

  // Plugin 页的已安装快捷行按最近成功使用排序。历史是主机 UI 状态，不写入
  // publisher-owned manifest；同步读保证列表首帧不先按扫描序再跳成最近序。
  ipcMain.on('ghosts:recent-usage', (event) => {
    try {
      event.returnValue = { ids: loadGhostRecentIds() };
    } catch (error) {
      // 最近使用只是快捷行排序元数据，不得因配置文件损坏 /
      // 权限异常阻断 Plugin 页首屏。main 记录后空历史降级。
      log.warn('ghost recent usage 读取失败', {
        error: error instanceof Error ? error.message : String(error),
      });
      event.returnValue = { ids: [] };
    }
  });
  ipcMain.handle('ghosts:mark-used', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) {
      throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
    }
    if (!findGhostForInstanceId(id)) {
      throwIpcError('NOT_FOUND', `意识 ${id} 未安装`);
    }
    try {
      consumeGhostRecommendationPriority(id);
    } catch {
      log.warn('ghost recommendation priority cleanup unavailable', { id });
    }
    try {
      const ids = markGhostRecentlyUsed(id);
      broadcastGhostRecentUsageChanged(ids);
      return { ids };
    } catch (error) {
      // 记录 MRU 失败不应把一次已成功的消息发送变成用户错误。
      log.warn('ghost recent usage 写入失败', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ids: [] };
    }
  });

  // 未读角标快照(badge 槽)。同步读的理由与 recent-usage 同款:插件入口
  // 与插件卡的绿点必须**首帧就对**,先渲染成"全无未读"再跳出一颗点是可见跳变。
  // 账本损坏 / 权限异常一律降级成空,不阻断首屏。
  // 来源闸:未读 summary 是**插件正文**(工单标题、邮件主题、任务名),
  // 泄给导航到别处的 renderer / WebView / 插件页就是内容泄漏。
  // 这里用非抛出的判据而不是 assert:sendSync 里抛错会在 renderer 侧变成同步
  // 异常炸掉调用点,而未读只是提醒——不可信来源降级成空表即可(codex review)。
  ipcMain.on('ghosts:unread', (event) => {
    event.returnValue = { entries: isTrustedAppRendererEvent(event) ? visibleGhostUnread() : [] };
  });

  // 用户侧熄灭未读(打开面板 = 明确已读)。不要求意识仍在装:卸载残留的
  // 陈旧条目也该能被清掉,否则界面上会留一颗永远点不掉的点。
  // 来源闸同上:它会改写 owner 作用域的账本,不能让非可信 frame 拿任意合法
  // 插件 id 把别人的未读清掉(codex review)。
  ipcMain.handle('ghosts:clear-unread', (event, id: unknown, seenAt: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) {
      throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
    }
    if (seenAt !== undefined && (typeof seenAt !== 'number' || !Number.isFinite(seenAt))) {
      throwIpcError('INVALID_PARAMS', 'seenAt must be a finite number when provided');
    }
    // seenAt = renderer 当时**实际看到的那条**的点亮时刻。清除请求与插件的新点亮
    // 走两条独立 IPC,「新点亮先到、旧清除后到」完全可能发生;按它做条件删除,
    // 陈旧清除不会把用户还没看到的新摘要一并抹掉(codex review)。
    extinguishGhostUnread(id, seenAt as number | undefined);
    return { ok: true };
  });

  // ── 配置就绪检查(使用前置门,判定与 handler 主体在 ghostSetupStatus.ts)──
  ipcMain.handle('ghosts:reusable-accounts', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    requireGhostAvailableForActiveSession(id);
    const ghost = findGhostForInstanceId(id);
    if (!ghost) throwIpcError('NOT_FOUND', 'Plugin not found');
    return (ghost.manifest.network?.secrets ?? []).flatMap(secret => {
      if (isReusableSavedSecret(secret)) return [{ ...getGhostSavedCredentialManager().list(id, secret.key), label: secret.label }];
      if (secret.source !== 'oauth' || !secret.oauth) return [];
      const manager = getGhostOauthAccountManager();
      return [{ key: secret.key, label: secret.label,
        options: ghost.enabled && ghost.approval?.state === 'approved' ? manager.listReusableAccounts(id, secret.key, secret.oauth) : [],
        accounts: manager.listAccounts(id, secret.key, secret.oauth).filter(account => account.reused)
          .map(({ id, label, status }) => ({ id, label, status })),
      }];
    });
  });
  ipcMain.handle('ghosts:reuse-account', async (event, id: unknown, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id) || !payload || typeof payload !== 'object' || Array.isArray(payload)) throwIpcError('INVALID_PARAMS', 'Invalid account reuse request');
    requireGhostAvailableForActiveSession(id);
    const request = payload as Record<string, unknown>;
    const ghost = findGhostForInstanceId(id);
    const secret = ghost?.manifest.network?.secrets?.find(item => item.key === request.secretKey);
    if (!ghost || !secret) throwIpcError('NOT_FOUND', 'Credential declaration not found');
    if (isReusableSavedSecret(secret)) {
      const manager = getGhostSavedCredentialManager();
      if (request.kind === 'disconnect' && typeof request.accountId === 'string') {
        return withActiveOwnerGhostOauthMutationLock(id, () => {
          const result = manager.disconnect(id, secret.key, request.accountId as string);
          if (result.ok) getGhostSetupChangeBus().emit(id, { source: 'secret', ref: secret.key });
          return result;
        });
      }
      const source = request.source as Record<string, unknown> | null;
      if (request.kind !== 'connect' || !source || typeof source !== 'object' || Array.isArray(source) ||
          (source.kind !== 'secret' && source.kind !== 'connection') ||
          !['instanceKey', 'secretKey', 'accountId'].every(key => typeof source[key] === 'string' && source[key].length > 0 && source[key].length <= 512)) throwIpcError('INVALID_PARAMS', 'Invalid saved credential reference');
      if (!ghost.enabled || ghost.approval?.state !== 'approved') throwIpcError('PERMISSION_DENIED', 'Plugin is not enabled and approved');
      const result = await manager.reuse(id, secret.key, { kind: source.kind,
        instanceKey: source.instanceKey as string, secretKey: source.secretKey as string, accountId: source.accountId as string });
      if (result.ok) getGhostSetupChangeBus().emit(id, { source: 'secret', ref: secret.key });
      return result;
    }
    if (secret.source !== 'oauth' || !secret.oauth) throwIpcError('NOT_FOUND', 'OAuth declaration not found');
    const manager = getGhostOauthAccountManager();
    if (request.kind === 'disconnect' && typeof request.accountId === 'string') {
      return withActiveOwnerGhostOauthMutationLock(id, () => {
        const currentSecret = findGhostForInstanceId(id)?.manifest.network?.secrets?.find(item => item.source === 'oauth' && item.key === secret.key);
        if (!currentSecret?.oauth || !manager.listAccounts(id, secret.key, currentSecret.oauth).some(account => account.id === request.accountId && account.reused)) throwIpcError('NOT_FOUND', 'Reused account not found');
        if (!manager.disconnectAccount(id, secret.key, request.accountId as string)) return { ok: false, error: 'VAULT_WRITE_FAILED' };
        getGhostSetupChangeBus().emit(id, { source: 'oauth', ref: secret.key });
        return { ok: true };
      });
    }
    const source = request.source as Record<string, unknown> | null;
    if (request.kind !== 'connect' || !source || typeof source !== 'object' || Array.isArray(source) ||
        !['instanceKey', 'secretKey', 'accountId'].every(key => typeof source[key] === 'string' && source[key].length > 0 && source[key].length <= 512)) throwIpcError('INVALID_PARAMS', 'Invalid account reference');
    if (!ghost.enabled || ghost.approval?.state !== 'approved') throwIpcError('PERMISSION_DENIED', 'Plugin is not enabled and approved');
    const result = await manager.reuseAccount(id, secret.key, secret.oauth, {
      instanceKey: source.instanceKey as string, secretKey: source.secretKey as string, accountId: source.accountId as string,
    });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  });
  // 插件页点「使用」时现查:清单推导需求(有 setup 声明按声明,无则启发式),
  // 逐项核对保险库 / OAuth 账号 / 连接 / kv。全同步毫秒级、不缓存、不唤沙箱;
  // oauth 判定用运行时清单(filo-google 的内置 client 是运行时注入的,读原始
  // 清单会把「开箱即用」误判成未配置)。判定只管存在性:user 凭证只查加密
  // 文件存在(不解密);key 有效性仍由运行期 networkSlot 出网 fail-fast 兜底。
  // 探针意外抛错不捕获——invoke reject 后 renderer 放行(fail-open),
  // 不把「查询失败」折叠成「未配置」误拦。
  ipcMain.handle('ghosts:setup-status', (_event, id: unknown) =>
    handleGhostSetupStatusRequest({
      id,
      getRuntimeManifest: (ghostId) => {
        const ghost = findGhostForInstanceId(ghostId);
        return ghost ? ghost.manifest : null;
      },
      probesFor: (runtimeManifest) => {
        const ghost = findGhostForInstanceId(typeof id === 'string' ? id : runtimeManifest.id);
        const ghostId = ghost ? installedGhostStoragePart(ghost) : runtimeManifest.id;
        const oauthManager = getGhostOauthAccountManager();
        const connectionManager = getGhostConnectionManager();
        // kv 单意识单文件,同一次判定内最多读一次(多条 kv 需求不重复开盘);
        // 走 readStrict:IO 异常 / 文件损坏上抛 → invoke reject → renderer
        // fail-open,不折叠成「未配置」。secrets 探针同口径(statSync 区分
        // ENOENT 与真 IO 错误)。oauth / connections 沿用与 /oauth、
        // /connections 设置页端点完全相同的读取真身(保险库读取失败折叠为
        // 「无账号 / 无连接」)——有意保持两处口径一致:即便极端情况下保险
        // 库损坏,引导弹窗指向的设置页展示的也是同一状态,不产生自相矛盾的
        // 界面;且这类故障下运行期注入同样不可用,引导去设置页重连本就是
        // 正确动作。
        let kvSnapshot: Record<string, unknown> | null = null;
        return {
          secretSaved: (key) => ghostSecretSaved(ghostId, key),
          oauthStatus: (key) => {
            const decl = runtimeManifest.network?.secrets?.find((s) => s.key === key)?.oauth;
            const accounts = oauthManager.listAccounts(ghostId, key);
            return {
              clientConfigured: oauthManager.clientConfigured(ghostId, key, decl),
              connected: accounts.filter((a) => a.status === 'connected').length,
              expired: accounts.filter((a) => a.status === 'expired').length,
            };
          },
          // Count manifest rows only; list() reads token tails (and lazily writes
          // a missing tail back), which a held profile must never do.
          connectionCount: (key) => connectionManager.count(ghostId, key),
          kvValue: (key) => {
            if (kvSnapshot === null) kvSnapshot = ghostKv.readStrict(ghostId);
            return kvSnapshot[key];
          },
        };
      },
    }),
  );

  // ── 面板媒体换发(拖拽引渡 + 右键菜单)──────────────────────────────
  // 只由宿主 renderer(可信应用层)调用——意识面板零桥碰不到 IPC。
  // 校验链与 preview 闸同纪律(纯逻辑在 previewGate.resolveGhostPanelMedia):
  // 形状严校验 → 账本归属绑定 URL 里声明的意识 id → mime 以账本为准。
  // 图片 / 视频都放行:图片换发 cindy-media:// 地址(引渡侧走会话缓存复制的
  // 图片附件链路);视频附带指纹仓磁盘路径 + 体积(不复制字节,引渡侧落成与
  // 「从系统拖 .mp4 进聊天」同款的 file 类别路径附件)。失败统一 NOT_FOUND
  // (调用方 toast / 静默即可,无需区分原因)。
  ipcMain.handle('ghosts:resolve-panel-media', async (_event, uri: unknown, purpose: unknown, instanceId: unknown, sourceToken: unknown) => {
    if (typeof uri !== 'string') throwIpcError('INVALID_PARAMS', 'uri must be a string');
    if (instanceId !== undefined && (typeof instanceId !== 'string' || !isGhostInstanceId(instanceId))) {
      throwIpcError('INVALID_PARAMS', 'instanceId must be a valid Plugin instance');
    }
    const handoverTarget = sourceToken === undefined ? null : resolveGhostMediaHandoverTarget(sourceToken, uri);
    if (sourceToken !== undefined && (!handoverTarget || purpose === 'menu' ||
        (instanceId !== undefined && instanceId !== handoverTarget.instanceId))) {
      throwIpcError('NOT_FOUND', '媒体拖拽来源已失效，请从当前插件面板重新拖拽');
    }
    const requestedInstanceId = handoverTarget?.instanceId ?? instanceId;
    const parsed = parseGhostPanelMediaUrl(uri);
    const ghost = requestedInstanceId === undefined
      ? parsed ? findAvailableGhostForAuthorization(parsed.ghostId) : null
      : findGhostForInstanceId(requestedInstanceId as string);
    if (!ghost) throwIpcError('NOT_FOUND', '目标插件实例已变化，请刷新后重试');
    const expectedTarget = ghostInstallMutationTargetFor(installedGhostStoragePart(ghost));
    if (expectedTarget === null) throwIpcError('NOT_FOUND', '目标插件实例暂不可用，请稍后重试');
    const resolved = await resolveGhostPanelMedia(uri, purpose === 'menu' ? 'menu' : 'attach', {
      ghostCanRead: (hash, ghostId) => ledger.ghostCanRead(hash, ghostId),
      getBlobInfo: (hash) => ledger.getBlobInfo(hash),
      blobUrl: (hash, ext) => blobStore.blobUrl(hash, ext),
      blobAbsPath: (hash, ext) => blobStore.resolveHashRef(hash, ext).absPath,
      statSize: (absPath) => fs.promises.stat(absPath).then((s) => s.size),
    }, { ghostId: ghost.manifest.id, instanceId: installedGhostStoragePart(ghost) });
    if (!resolved) throwIpcError('NOT_FOUND', '不是本意识名下的可用媒体');
    if (ghostInstallMutationTargetFor(installedGhostStoragePart(ghost)) !== expectedTarget ||
        (sourceToken !== undefined && !resolveGhostMediaHandoverTarget(sourceToken, uri))) {
      throwIpcError('NOT_FOUND', '媒体来源已变化，请从当前插件面板重试');
    }
    return resolved;
  });

  // ── 目录级禁用(ghostWorkdirPrefs;插件页的项目范围视图)──
  // 读走 sendSync:切换范围时禁用清单要与卡片同帧渲染(规则 7 无跳变),
  // 文件读取极小且带 mtime 缓存。写走 invoke；仅广播目录策略，多窗口同步。
  ipcMain.on('ghosts:workdir-prefs', (event, workdir: unknown) => {
    event.returnValue = {
      disabled: typeof workdir === 'string' ? listDisabledGhostIdsForWorkdir(workdir) : [],
      workdirKey: typeof workdir === 'string' ? normalizeWorkdirKey(workdir) : '',
    };
  });
  ipcMain.handle('ghosts:workdir-prefs', (event, workdir: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof workdir !== 'string') throwIpcError('INVALID_PARAMS', 'workdir must be a string');
    return { disabled: listDisabledGhostIdsForWorkdir(workdir), workdirKey: normalizeWorkdirKey(workdir) };
  });
  ipcMain.handle(
    'ghosts:workdir-prefs:set',
    (_event, workdir: unknown, ghostId: unknown, disabled: unknown) => {
      if (typeof workdir !== 'string' || workdir.trim().length === 0) {
        throwIpcError('INVALID_PARAMS', 'workdir must be a non-empty string');
      }
      if (typeof ghostId !== 'string' || ghostId.trim().length === 0) {
        throwIpcError('INVALID_PARAMS', 'ghostId must be a non-empty string');
      }
      if (typeof disabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'disabled must be a boolean');
      }
      const target = findGhostForInstanceId(ghostId);
      const storedId = target ? installedGhostStoragePart(target) : ghostId;
      return { disabled: setGhostWorkdirDisabledAndNotify(workdir, storedId, disabled) };
    },
  );

  // Plugin task preferences: ordinary tasks and the legacy errand adapter share
  // this configuration. Keep existing IPC names for renderer compatibility.
  // Save validates the current route; creation/execution revalidate independently.
  // The same model fields also drive the plugin's quick answers (cindy.text.oneshot);
  // auxiliaryModelLabel names the system auxiliary model the "follow default" row uses.
  ipcMain.on('ghosts:errand-prefs', (event, ghostId: unknown) => {
    event.returnValue = {
      config: typeof ghostId === 'string' ? readPluginTaskConfig(ghostId) : {},
      auxiliaryModelLabel: getEffectiveAuxiliaryModelLabel(),
    };
  });
  ipcMain.handle('ghosts:errand-prefs:set', async (event, ghostId: unknown, config: unknown) => {
    assertTrustedAppRendererEvent(event);
    const owner = captureGhostMutationOwner();
    if (typeof ghostId !== 'string' || ghostId.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'ghostId must be a non-empty string');
    }
    if (config !== null && (typeof config !== 'object' || Array.isArray(config))) {
      throwIpcError('INVALID_PARAMS', 'config must be an object or null');
    }
    try { await validatePluginTaskConfig(config); }
    catch (error) { throwIpcError('INVALID_PARAMS', error instanceof Error ? error.message : '任务配置不可用'); }
    const release = beginGhostMutation(owner);
    try {
      const ghost = findGhostForInstanceId(ghostId);
      if (!ghost) throwIpcError('NOT_FOUND', '插件实例已变化，请刷新后重试');
      return { config: writePluginTaskConfig(installedGhostStoragePart(ghost), config) };
    }
    finally { release(); }
  });

  // 「用插件打开文件」开关:声明 fileOpener 的插件默认接管,这里只记用户关掉的实例。
  ipcMain.handle('ghosts:file-opener:get', (event, ghostId: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof ghostId !== 'string' || ghostId.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'ghostId must be a non-empty string');
    }
    const ghost = findGhostForInstanceId(ghostId);
    if (!ghost?.approvedFileOpenerExtensions?.length) return { declared: false, enabled: false };
    return { declared: true, enabled: isPluginFileOpenerEnabled(installedGhostStoragePart(ghost)) };
  });
  ipcMain.handle('ghosts:file-opener:set', (event, ghostId: unknown, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    const owner = captureGhostMutationOwner();
    if (typeof ghostId !== 'string' || ghostId.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'ghostId must be a non-empty string');
    }
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
    const release = beginGhostMutation(owner);
    try {
      const ghost = findGhostForInstanceId(ghostId);
      if (!ghost?.approvedFileOpenerExtensions?.length) throwIpcError('NOT_FOUND', '插件实例已变化，请刷新后重试');
      setPluginFileOpenerEnabled(installedGhostStoragePart(ghost), enabled);
      return { declared: true, enabled };
    } finally {
      release();
    }
  });

  const installLocalFile = async (
    sender: Parameters<typeof createWindowGhostInstallConsentPrompt>[0],
    mutationOwner: ActiveAppSession,
    lizFilePath: unknown,
    opts: unknown,
    releaseTarget?: { pluginId: string; version: string; repository: string },
  ) => {
    // 与市场路径同款 owner 租约:入口处同步捕获 owner,异步 inspect 之后、真正动
    // 文件系统之前取租约并核对 owner 未变 —— manager 的内容根/状态根都是调用时
    // 现解析的,异步窗口里账号切换落定会让后半段写进新 owner 的命名空间。
    if (typeof lizFilePath !== 'string' || lizFilePath.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
    }
    const installOpts = opts as
      | {
          enable?: unknown;
          expectedPackageSha256?: unknown;
        }
      | undefined;
    const expectedPackageSha256 = installOpts?.expectedPackageSha256;
    if (
      typeof expectedPackageSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(expectedPackageSha256)
    ) {
      throwIpcError('INVALID_PARAMS', 'expectedPackageSha256 must come from ghosts:inspect');
    }
    const probe = await manager.inspect(lizFilePath);
    if ('rejection' in probe) throwInstallError(probe.rejection);
    if (probe.packageSha256 !== expectedPackageSha256) {
      throwIpcError('GHOST_FILE_INVALID', '插件文件在检查后发生了变化，请重新选择');
    }
    if (releaseTarget) {
      const repository = getGhostGithubReleaseRepository(probe.manifest);
      if (probe.manifest.id !== releaseTarget.pluginId || probe.manifest.version !== releaseTarget.version ||
          (probe.manifest.githubRelease !== undefined && repository !== releaseTarget.repository)) {
        throwIpcError('GHOST_FILE_INVALID', 'Plugin ID, version or declared repository does not match the GitHub release');
      }
      if (!ghostOwnerScope.isStable(mutationOwner)) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    }
    rejectReservedGhostId(probe.manifest.id);
    rejectBrokerWithoutDeclaredRedirectPort(probe.manifest);
    rejectUnauthorizedTokenBroker(probe.manifest, { namespace: LOCAL_PLUGIN_NAMESPACE });
    // 首装一律先在发起安装的窗口里请用户确认插件权限；确认在任何锁与 owner 租约
    // 之外等待，落位前由 installAndDock 在锁内按同一份包复核。
    const existing = findInstalledGhostForDeliveryTarget(manager.list(), { ghostId: probe.manifest.id, namespace: LOCAL_PLUGIN_NAMESPACE });
    if (releaseTarget && existing) throwIpcError('ALREADY_EXISTS', 'Update the plugin from its settings');
    const consent = await obtainGhostInstallConsent(
      {
        mode: 'prompt',
        prompt: createWindowGhostInstallConsentPrompt(sender),
        initiator: 'user',
        origin: 'local-file',
        trust: probe.trust.level,
        target: ghostInstallTargetContext(manager.list(), probe.manifest.id, LOCAL_PLUGIN_NAMESPACE, undefined, false),
      },
      existing,
      probe.manifest,
      probe.packageSha256,
    );
    const enable = installOpts?.enable === true;
    // owner 租约在锁外整段持有(防中途 owner 切换把落位写进新 owner);按 ghostId 的
    // 互斥锁由 installAndDock 自动获取(卡点),这里传 id 即可。二者语义不同,叠加保留。
    const releaseMutation = beginGhostMutation(mutationOwner);
    try {
      return {
        ghost: await installAndDock(manager, lizFilePath, {
          ghostId: probe.manifest.id,
          enable,
          expectedPackageSha256,
          consent: { decision: consent, manifest: probe.manifest },
          namespace: LOCAL_PLUGIN_NAMESPACE,
        }).then((ghost) => {
          try {
            markGhostRecommendationInstalled(installedGhostStoragePart(ghost));
          } catch {
            log.warn('ghost recommendation install history unavailable');
          }
          return ghost;
        }),
      };
    } finally {
      releaseMutation();
    }
  };

  ipcMain.handle('ghosts:install', (event, lizFilePath: unknown, opts: unknown) => {
    assertTrustedAppRendererEvent(event);
    return installLocalFile(event.sender, captureGhostMutationOwner(), lizFilePath, opts);
  });

  const githubReleaseInstalls = new Set<string>();
  ipcMain.handle('ghosts:install-github-release', async (event, action: unknown, url: unknown, requestId: unknown): Promise<GithubPluginReleaseInstallResult | boolean> => {
    assertTrustedAppRendererEvent(event);
    const owner = captureGhostMutationOwner();
    if (action === 'sign-in') return openGithubSignIn();
    const source = action === 'install' ? parseGithubPluginReleaseSource(url) : undefined;
    if (!source || typeof requestId !== 'string' || !/^install:[a-f0-9-]{36}$/.test(requestId)) return { status: 'invalid' };
    const token = await readLocalGithubToken();
    if (!ghostOwnerScope.isStable(owner)) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    const check = await findGithubPluginInstall(outboundFetch as typeof fetch, token, source);
    if (check.status !== 'available') return { status: check.status };
    if (!ghostOwnerScope.isStable(owner)) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    const release = check.release;
    const ownerStamp = getGhostOwnerPushStamp();
    let instanceId: string | undefined;
    const result = await installCheckedGithubPluginRelease({
      check,
      expectedAssetId: release.assetId,
      pending: githubReleaseInstalls,
      updateKey: activeOwnerScopeKey(),
      tempRoot: app.getPath('temp'),
      isCurrentOwner: () => ghostOwnerScope.isStable(owner),
      download: (file, _asset, callbacks) => downloadGithubPluginRelease(
        outboundFetch as typeof fetch, check.authenticated ? token : null, source.repository,
        release, file, callbacks,
      ),
      install: async file => {
        const { ghost } = await installLocalFile(event.sender, owner, file, {
          enable: true, expectedPackageSha256: release.sha256,
        }, { pluginId: release.pluginId, version: release.version, repository: source.repository });
        instanceId = installedGhostStoragePart(ghost);
        return ghost.manifest.version;
      },
      emit(progress) {
        if (!event.sender.isDestroyed() && ghostOwnerScope.isStable(owner)) {
          sendGhostContentsPush(event.sender, GITHUB_PLUGIN_RELEASE_PROGRESS_CHANNEL, { instanceId: requestId, progress }, ownerStamp);
        }
      },
    });
    return result.status === 'updated' && instanceId
      ? { status: 'installed', instanceId, version: result.version }
      : { status: 'unavailable' };
  });

  // 原位更新(同 id 换版):先熄灯沙箱(新代码由下一次派活/面板重挂拉起),
  // 再换目录;唤醒状态与布局位置由 manager.update 保证延续。更新后走一次
  // 停靠(新版本首次声明面板时补位;已停靠则不动树)。
  const updateLocalFile = async (
    sender: Parameters<typeof createWindowGhostInstallConsentPrompt>[0],
    mutationOwner: ActiveAppSession,
    lizFilePath: unknown,
    opts: unknown,
    releaseTarget?: { pluginId: string; version: string; repository: string },
  ) => {
    if (typeof lizFilePath !== 'string' || lizFilePath.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
    }
    const updateOptions = opts as
      | {
          expectedPackageSha256?: unknown;
          expectedInstalledApproval?: unknown;
          expectedInstalledInstanceId?: unknown;
        }
      | undefined;
    const expectedPackageSha256 = updateOptions?.expectedPackageSha256;
    const expectedInstalledApproval = updateOptions?.expectedInstalledApproval;
    const expectedInstalledInstanceId = updateOptions?.expectedInstalledInstanceId;
    if (
      typeof expectedPackageSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(expectedPackageSha256)
    ) {
      throwIpcError('INVALID_PARAMS', 'expectedPackageSha256 must come from ghosts:inspect');
    }
    if (!isGhostInstallApprovalToken(expectedInstalledApproval)) {
      throwIpcError('INVALID_PARAMS', 'expectedInstalledApproval must come from ghosts:list');
    }
    if (typeof expectedInstalledInstanceId !== 'string') {
      throwIpcError('INVALID_PARAMS', 'expectedInstalledInstanceId must come from ghosts:list');
    }
    const inspected = await manager.inspect(lizFilePath);
    if ('rejection' in inspected) throwInstallError(inspected.rejection);
    if (inspected.packageSha256 !== expectedPackageSha256) {
      throwIpcError('GHOST_FILE_INVALID', '插件文件在检查后发生了变化，请重新选择');
    }
    if (releaseTarget && (inspected.manifest.id !== releaseTarget.pluginId ||
        inspected.manifest.version !== releaseTarget.version ||
        getGhostGithubReleaseRepository(inspected.manifest) !== releaseTarget.repository)) {
      throwIpcError('GHOST_FILE_INVALID', 'Plugin ID, version or repository does not match the GitHub release');
    }
    if (!ghostOwnerScope.isStable(mutationOwner)) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    rejectReservedGhostId(inspected.manifest.id);
    rejectBrokerWithoutDeclaredRedirectPort(inspected.manifest);
    // 新版本权限变多时先请用户确认；权限没变多的更新不打扰。
    const existingForUpdate = findInstalledGhostForLocalUpdate(
      manager.list(), inspected.manifest.id, expectedInstalledInstanceId, expectedInstalledApproval,
    );
    if (!existingForUpdate) throwIpcError('PRECONDITION_FAILED', '目标插件实例已变化，请刷新后重试');
    if (releaseTarget && (existingForUpdate.namespace !== LOCAL_PLUGIN_NAMESPACE ||
        getGhostGithubReleaseRepository(existingForUpdate.manifest) !== releaseTarget.repository ||
        compareAppUpdateVersions(releaseTarget.version, existingForUpdate.manifest.version) !== 'newer')) {
      throwIpcError('PRECONDITION_FAILED', 'The installed plugin or its update source changed');
    }
    if (isOrganizationPluginNamespace(existingForUpdate.namespace)) {
      throwIpcError('PRECONDITION_FAILED', '本地文件不能更新企业插件实例，请安装 local 开发副本');
    }
    const previousReceipt = releaseTarget && existingForUpdate.approval.state === 'approved'
      ? manager.readApprovedInstallReceipt(expectedInstalledInstanceId, existingForUpdate.approval.revision)
      : null;
    const installOrigin = previousReceipt?.installOrigin === 'agent-forge' ? 'agent-forge' : undefined;
    const updateSource = readLocalGhostUpdateSource(manager, existingForUpdate, inspected, installOrigin);
    if (releaseTarget && updateSource.sourceChanged) {
      throwIpcError('PRECONDITION_FAILED', 'GitHub release cannot replace the existing installation source');
    }
    rejectUnauthorizedTokenBroker(inspected.canonicalManifest, updateSource.authorizationOverrides);
    const consent = await obtainGhostInstallConsent(
      {
        mode: 'prompt',
        prompt: createWindowGhostInstallConsentPrompt(sender),
        initiator: 'user',
        origin: 'local-file',
        trust: inspected.trust.level,
        force: updateSource.sourceChanged,
        target: ghostInstallTargetContext(manager.list(), inspected.manifest.id, existingForUpdate.namespace ?? null, existingForUpdate, updateSource.sourceChanged),
      },
      existingForUpdate,
      inspected.manifest,
      inspected.packageSha256,
    );
    // 从熄灯到换版收尾整段持 owner 租约:熄灯之后每一步都在改"当前 owner"的插件世界,
    // 中途 owner 切换落定会把后半段(update 落盘/停靠/点火)写进新 owner。租约在锁外,
    // 与市场/本地装入/卸载共用的按 ghostId 互斥叠加(二者语义不同,决策 A 都保留)。
    // 锁序不变量(违反即死锁):owner lease → per-id lock。
    const releaseMutation = beginGhostMutation(mutationOwner);
    try {
      return {
        ghost: await withGhostInstallLock(inspected.manifest.id, () =>
          updateLocalGhostPackageLocked(
            manager,
            lizFilePath,
            inspected,
            expectedPackageSha256,
            expectedInstalledApproval,
            expectedInstalledInstanceId,
            consent,
            installOrigin,
            undefined,
            updateSource.sourceChanged,
          ),
        ),
      };
    } finally {
      releaseMutation();
    }
  };
  ipcMain.handle('ghosts:update', async (event, lizFilePath: unknown, opts: unknown) => {
    assertTrustedAppRendererEvent(event);
    return updateLocalFile(event.sender, captureGhostMutationOwner(), lizFilePath, opts);
  });

  // Host-rendered settings only. Neither the plugin guest nor the renderer supplies a repository URL.
  const githubReleaseUpdates = new Set<string>();
  ipcMain.handle('ghosts:github-release', async (event, action: unknown, instanceId: unknown, expectedAssetId?: unknown) => {
    assertTrustedAppRendererEvent(event);
    const owner = captureGhostMutationOwner();
    const target = typeof instanceId === 'string'
      ? manager.findInstalledInstance(instanceId) ?? findInstalledGhostByInstanceId(await manager.listAsync(), instanceId)
      : null;
    const repository = target && getGhostGithubReleaseRepository(target.manifest);
    if (!target || !repository || target.namespace !== LOCAL_PLUGIN_NAMESPACE ||
        target.namespaceState !== 'confirmed') {
      throwIpcError('PRECONDITION_FAILED', 'Local plugin with a GitHub release source not found');
    }
    if (action !== 'check' && action !== 'update' && action !== 'sign-in') {
      throwIpcError('INVALID_PARAMS', 'Unknown release action');
    }
    if (action === 'update' && (typeof expectedAssetId !== 'number' ||
        !Number.isSafeInteger(expectedAssetId) || expectedAssetId <= 0)) {
      throwIpcError('INVALID_PARAMS', 'Select a checked GitHub release first');
    }
    if (!ghostOwnerScope.isStable(owner)) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    if (action === 'sign-in') return openGithubSignIn();
    const token = await readLocalGithubToken();
    const { check, authenticated } = await checkGithubPluginRelease(
      outboundFetch as typeof fetch, token, repository, target.manifest.id, target.manifest.version,
    );
    if (!ghostOwnerScope.isStable(owner)) throwIpcError('PRECONDITION_FAILED', 'Plugin owner changed');
    if (action === 'check' || typeof expectedAssetId !== 'number') return check;
    const instance = installedGhostStoragePart(target);
    const approval = ghostInstallApprovalToken(target.approval);
    const ownerStamp = getGhostOwnerPushStamp();
    return installCheckedGithubPluginRelease({
      check,
      expectedAssetId,
      pending: githubReleaseUpdates,
      updateKey: JSON.stringify([activeOwnerScopeKey(), instance]),
      tempRoot: app.getPath('temp'),
      isCurrentOwner: () => ghostOwnerScope.isStable(owner),
      emit(progress) {
        if (!event.sender.isDestroyed() && ghostOwnerScope.isStable(owner)) {
          sendGhostContentsPush(event.sender, GITHUB_PLUGIN_RELEASE_PROGRESS_CHANNEL, { instanceId: instance, progress }, ownerStamp);
        }
      },
      download: (file, release, callbacks) => downloadGithubPluginRelease(
        outboundFetch as typeof fetch, authenticated ? token : null, repository,
        { ...release, pluginId: target.manifest.id }, file, callbacks,
      ),
      async install(file, release) {
        const updated = await updateLocalFile(event.sender, owner, file, {
          expectedPackageSha256: release.sha256,
          expectedInstalledApproval: approval,
          expectedInstalledInstanceId: instance,
        }, { pluginId: target.manifest.id, version: release.version, repository });
        return updated.ghost.manifest.version;
      },
    });
  });

  // 设置页「装入意识…」第一步:系统文件选择框(按 .cindy 过滤),只选不装。
  // 后续 inspect → install 由 renderer 编排；取消选择返回 { canceled: true },不算错误。
  ipcMain.handle('ghosts:pick-file', async (event) => {
    assertTrustedAppRendererEvent(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts = {
      filters: [{ name: 'Cindy Ghost', extensions: ['cindy'] }],
      properties: ['openFile' as const],
    };
    const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (picked.canceled || picked.filePaths.length === 0) return { canceled: true };
    return { filePath: picked.filePaths[0] };
  });

  // 双击 .cindy 的待装路径:renderer 在 install-requested 信号或挂载时原子
  // 取走(取即清空),随后走与按钮/拖入完全相同的装入编排。
  ipcMain.handle('ghosts:take-pending-install', (event) => {
    assertTrustedAppRendererEvent(event);
    return { filePath: takePendingCindyInstall() };
  });

  // 只验不装:读出 .cindy 的真实清单，供兼容性判断与安装摘要使用，零副作用。
  ipcMain.handle('ghosts:inspect', async (event, lizFilePath: unknown, opts: unknown) => {
    assertTrustedAppRendererEvent(event);
    const inspectionOwner = captureGhostMutationOwner();
    if (typeof lizFilePath !== 'string' || lizFilePath.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
    }
    const result = await manager.inspect(lizFilePath);
    if ('rejection' in result) throwInstallError(result.rejection);
    if (!ghostOwnerScope.isStable(inspectionOwner)) {
      throwIpcError('PRECONDITION_FAILED', '账号已切换，请重新检查插件');
    }
    let target: InstalledGhost | undefined;
    if (opts !== undefined) {
      const options = opts as {
        expectedInstalledInstanceId?: unknown;
        expectedInstalledApproval?: unknown;
      } | null;
      if (!options || typeof options !== 'object' ||
          typeof options.expectedInstalledInstanceId !== 'string' ||
          !isGhostInstanceId(options.expectedInstalledInstanceId) ||
          !isGhostInstallApprovalToken(options.expectedInstalledApproval)) {
        throwIpcError('INVALID_PARAMS', 'inspect target must come from ghosts:list');
      }
      target = findInstalledGhostForLocalUpdate(
        manager.list(), result.manifest.id,
        options.expectedInstalledInstanceId, options.expectedInstalledApproval,
      );
      if (!target) throwIpcError('PRECONDITION_FAILED', '目标插件实例已变化，请刷新后重试');
    }
    // 官方前缀在 inspect 就拒，install/update 双保险再拦。
    rejectReservedGhostId(result.manifest.id);
    rejectBrokerWithoutDeclaredRedirectPort(result.manifest);
    rejectUnauthorizedTokenBroker(result.canonicalManifest, target
      ? readLocalGhostUpdateSource(manager, target, result).authorizationOverrides
      : undefined);
    return {
      manifest: result.manifest,
      trust: result.trust,
      packageSha256: result.packageSha256,
      unsupportedSlots: result.unsupportedLegacySlots,
      ...(result.iconDataUrl !== undefined ? { iconDataUrl: result.iconDataUrl } : {}),
    };
  });

  ipcMain.handle('ghosts:uninstall', async (event, id: unknown, target?: unknown) => {
    // 卸载会停运行时、撤 receipt 批准、清凭证/KV/ghost-fs 并删安装目录 —— 与
    // install/update/set-enabled/export 同级的高权限写路径,来源判定必须由 Main
    // 按真实顶层 frame 完成,不可信任页面自报;不受信 Ghost/WebView 页面若能
    // invoke 此 channel 即可卸载任意插件(评审 P1)。
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || id.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    }
    await uninstallGhostAndCleanup(id, { confirmed: readConfirmedGhostUninstall(target) });
    return { ok: true };
  });

  // 详情页「导出 .cindy」:把已装插件的安装目录重新打成 zip 包,经系统
  // 保存对话框写到用户选定的位置。取消选择返回 { status: 'canceled' },
  // 不算错误;导出失败抛 IPC 错误(renderer 映射 toast)。
  // 快照是一致性快照(签名包逐文件 sha256 比对 statement;未签名包
  // 第二遍重读重哈希比对),导出与更新/卸载并发也不会产出混合版本
  // 的坏包。
  ipcMain.handle('ghosts:export', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    const exportOwner = captureGhostMutationOwner();
    const exportedGhost = typeof id === 'string'
      ? findInstalledGhostByInstanceId(manager.list(), id) : undefined;
    const exportedInstanceId = exportedGhost ? installedGhostStoragePart(exportedGhost) : null;
    const exportedApproval = exportedGhost ? ghostInstallApprovalToken(exportedGhost.approval) : null;
    let exportedPackageSha256: string | null = null;
    // 官方保留前缀在本地装入链路被拒,导出产物装不回——renderer 菜单
    // 只是隐藏,handler 才是真正的强制边界(评审 P1)。
    if (typeof id === 'string') rejectReservedGhostId(id);
    const win = BrowserWindow.fromWebContents(event.sender);
    const result = await exportGhostPackage(id, {
      listInstalled: () => exportedGhost ? [exportedGhost] : [],
      showSaveDialog: (opts) =>
        win ? dialog.showSaveDialog(win, opts) : dialog.showSaveDialog(opts),
      getDownloadsDir: () => app.getPath('downloads'),
      fileTypeLabel: t('settings.ghosts.detail.exportFileType'),
      writeFile: async (filePath, data) => {
        exportedPackageSha256 = createHash('sha256').update(data).digest('hex');
        await fs.promises.writeFile(filePath, data);
      },
      // 装入校验本尊 + 装入侧不变量:manager.inspect 带真实 trust
      // registry;指令查重与 tokenBroker 门控只存在于 install/update,
      // inspect 不覆盖,这里按同一口径补齐(评审 P1)。
      inspectPackage: async (filePath) => {
        const probe = await manager.inspect(filePath, 'stored-release');
        if ('rejection' in probe) return false;
        if (!ghostOwnerScope.isStable(exportOwner) || !exportedGhost ||
            exportedInstanceId === null || exportedApproval === null ||
            probe.packageSha256 !== exportedPackageSha256 ||
            probe.manifest.id !== exportedGhost.manifest.id ||
            probe.manifest.version !== exportedGhost.manifest.version) return false;
        const current = findInstalledGhostForLocalUpdate(
          manager.list(), exportedGhost.manifest.id, exportedInstanceId, exportedApproval,
        );
        if (!current || current.dir !== exportedGhost.dir) return false;
        // tokenBroker 门控(同 rejectUnauthorizedTokenBroker):按可信安装事实判定，
        // 名称前缀不放行。
        const brokered = (probe.manifest.network?.secrets ?? []).some(
          (s) => s.oauth?.tokenBroker !== undefined,
        );
        if (brokered && (current.approval.state !== 'approved' ||
            !isGhostTokenBrokerAuthorized(exportedInstanceId, 'runtime'))) {
          return false;
        }
        // 指令查重(同 install/update):与当前已装撞名即拒,排除自身。
        if (probe.manifest.command === undefined) return true;
        return !findConflictingGhostCommand(manager.list(), probe.manifest.command, {
          incomingNamespace: current && hasDeliveryNamespace(current) ? current.namespace : null,
          exemptPhysicalRelId: current ? installedGhostPhysicalRelId(current) : undefined,
        });
      },
    });
    switch (result.status) {
      case 'saved':
        log.info('ghost exported', { id: String(id) });
        return { status: 'saved' as const, savedPath: result.savedPath };
      case 'canceled':
        return { status: 'canceled' as const };
      case 'invalid_id':
        return throwIpcError('INVALID_PARAMS', 'id must be a valid Ghost id');
      case 'not_installed':
        return throwIpcError('NOT_FOUND', `意识 ${String(id)} 未安装`);
      case 'error':
        return throwIpcError('INTERNAL', `导出插件失败(${result.code})`);
    }
  });

  // 内置意识状态(sendSync:设置页与已装清单同帧渲染,规则 7 无跳变)——
  // builtinIds 给列表分组/打"内置"标,enterpriseIds(其子集)把企业档单列
  // 一组,restorable 给"已抽离可恢复"灰态行。
  ipcMain.on('ghosts:builtin-status', (event) => {
    try {
      event.returnValue = {
        builtinIds: listBuiltinSeedIds(builtinSeedRootDirs()).filter(
          isGhostAvailableForActiveSession,
        ),
        enterpriseIds: listEnterpriseSeedIds(builtinSeedRootDirs(), log).filter(
          isGhostAvailableForActiveSession,
        ),
        restorable: listRestorableBuiltinGhosts({
          seedRootDirs: builtinSeedRootDirs(),
          repoRootDir: brainRootDir(),
          identity: currentProvisionIdentity(),
          log,
        }).filter((ghost) => isGhostAvailableForActiveSession(ghost.id)),
      };
    } catch (err) {
      // sendSync 必须回值,否则 renderer 卡死;失败降级空态(fallback data 例外,规则 13)。
      log.warn('ghosts:builtin-status failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      event.returnValue = { builtinIds: [], enterpriseIds: [], restorable: [] };
    }
  });

  // 恢复被抽离的内置意识:清墓碑 + 立即对账(串行链上排队,装回原位)。
  ipcMain.handle('ghosts:restore-builtin', async (event, id: unknown) => {
    // 恢复内置意识会清墓碑并触发对账装回,同属改写插件世界的写路径,来源判定
    // 与其它写通道对齐,不信任页面自报(评审 P1)。
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || id.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    }
    requireGhostAvailableForActiveSession(id);
    if (!listBuiltinSeedIds(builtinSeedRootDirs()).includes(id)) {
      throwIpcError('NOT_FOUND', `意识 ${id} 不是内置种子`);
    }
    const expectedOwner = captureGhostMutationOwner();
    const releaseMutation = beginGhostMutation(expectedOwner);
    try {
      clearBuiltinTombstone(brainRootDir(), id, log);
      void scheduleBuiltinReconcile('restore');
      await builtinReconcileChain; // 等本轮装完再返回,renderer 拿到结果时列表已就位
      if (!isSameAppSession(expectedOwner, getActiveAppSession())) {
        throw new Error('账号已切换，已取消本次 Plugin 操作');
      }
      return { ok: true };
    } finally {
      releaseMutation();
    }
  });

  // 启用 / 停用(停用 = 面板休眠,布局位置保留;详见 GhostManager.setEnabled)。
  // Local UI entry; remote controllers use the negotiated plugins management transaction.
  ipcMain.handle('ghosts:request-ui-approval', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !id.trim()) throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    requireGhostAvailableForActiveSession(id);
    return requestPluginUiApproval(id, event.sender, true);
  });
  ipcMain.handle('ghosts:ui-prompts', event => {
    assertTrustedAppRendererEvent(event);
    return listGhostUiPrompts(getGhostManager().list(), pluginUiPromptSuppressed);
  });
  ipcMain.handle('ghosts:defer-ui-prompt', (event, id: unknown, version: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string') throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    const ghost = findInstalledGhostByInstanceId(availableGhostsIn(getGhostManager, { readOnly: true }), id);
    if (ghost?.approval.state === 'approved' && ghost.manifest.version === version) {
      deferPluginUiPrompt(installedGhostStoragePart(ghost), ghost.manifest.version);
      sendGhostTrustedWindowPush(GHOST_UI_PROMPTS_CHANGED, {});
      if (!hostClientMode) notifyMobilePluginsChanged();
    }
  });

  // 详情页「运行前检查」：只列本插件声明的节点与生效状态；哪个任务用它由任务自己选。
  ipcMain.handle('ghosts:control-points:get', (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !id.trim()) throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    requireGhostAvailableForActiveSession(id);
    return ghostControlPointInfo(id).filter((point) => point.declared);
  });

  // 新任务「让插件选」：第一条消息发出前问一次。
  ipcMain.handle('ghosts:start-task:route', async (event, pluginId: unknown, data: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof pluginId !== 'string' || !pluginId.trim()) throwIpcError('INVALID_PARAMS', 'pluginId must be a non-empty string');
    const d = (data ?? {}) as Record<string, unknown>;
    const route = d.route as Record<string, unknown> | undefined;
    if (typeof d.modelId !== 'string' || !d.modelId || typeof d.text !== 'string' || !route || typeof route.model !== 'string' || typeof route.providerId !== 'string'
      || (route.agentKind !== 'cc' && route.agentKind !== 'codex' && route.agentKind !== 'pi')) {
      throwIpcError('INVALID_PARAMS', 'invalid new task data');
    }
    return routeGhostNewTask(pluginId, {
      modelId: d.modelId,
      text: d.text.slice(0, 20_000),
      attachmentCount: typeof d.attachmentCount === 'number' && d.attachmentCount >= 0 ? Math.floor(d.attachmentCount) : 0,
      route: {
        agentKind: route.agentKind,
        model: route.model,
        providerId: route.providerId,
        ...(typeof route.effort === 'string' && route.effort ? { effort: route.effort } : {}),
      },
    });
  });

  // 新任务模型选择器里的插件模型。
  ipcMain.handle('ghosts:models:list', (event) => {
    assertTrustedAppRendererEvent(event);
    return ghostPickerModels();
  });

  // 自动化「事件」触发的插件来源(仅本机窗口,不进 device-link)。
  ipcMain.handle('ghosts:event-sources', (event) => {
    assertTrustedAppRendererEvent(event);
    return ghostEventSourceCandidates();
  });

  // 定时任务 / 例行任务编辑页的插件下拉。
  ipcMain.handle('ghosts:control-points:candidates', (event, point: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!isGhostControlPointId(point)) throwIpcError('INVALID_PARAMS', 'unknown control point');
    return ghostControlPointCandidates(point);
  });

  ipcMain.handle('ghosts:request-task-approval', async (event, id: unknown, capability: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !id.trim()) throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    if (capability !== undefined && capability !== 'observe' && capability !== 'companions' && capability !== 'checks') {
      throwIpcError('INVALID_PARAMS', 'capability must be observe, companions or checks when provided');
    }
    requireGhostAvailableForActiveSession(id);
    const isCurrent = () => {
      try { assertTrustedAppRendererEvent(event); return !event.sender.isDestroyed(); } catch { return false; }
    };
    const granted = await requestPluginTaskApproval(id, isCurrent, facts =>
      createWindowGhostInstallConsentPrompt(event.sender)({ purpose: 'task-capability', initiator: 'user', origin: 'local-file', facts }), true,
      capability ?? 'tasks');
    if (granted) broadcastGhostsChanged(getGhostManager().list());
    return { granted };
  });

  ipcMain.handle('ghosts:set-enabled', async (event, id: unknown, enabled: unknown, expectedInstalledApproval: unknown) => {
    // 启用 Node 插件会获得本机进程能力；即使按钮在 Renderer 里，来源判定也
    // 必须由 Main 按真实顶层 frame 完成，不能信任页面自报。
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || id.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    }
    requireGhostAvailableForActiveSession(id);
    if (typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
    }
    if (expectedInstalledApproval !== undefined && !isGhostInstallApprovalToken(expectedInstalledApproval)) {
      throwIpcError('INVALID_PARAMS', 'expectedInstalledApproval must be an install approval token');
    }
    return setGhostEnabledForUser(id, enabled, expectedInstalledApproval);
  });

  // 运行时状态快照(面板错误接管态的首帧数据源;广播只覆盖后续变化)。
  ipcMain.handle('ghosts:runtime-states', () => ({ states: runtime.listStates() }));

  /* ── Library(持久作品库)设置面 IPC ─────────────────────────────────
   * 目录选择永远由**宿主**弹(pick 同款),插件无权发起;装入确认与设置页
   * 共用同一裁决链(原生选择器 → 候选校验 → binding/迁移)。 */
  // 详细介绍:详情页打开时按需读取,不随 ghosts:list 广播;不进 device-link 白名单
  // (手机端经 mobilePageService 的插件详情资源单独投影)。
  // locale 由界面语言传入(主进程语言同步可能晚于界面切换);只用来在已声明的介绍文件里选择。
  ipcMain.handle('ghosts:readme', async (event, id: unknown, locale: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    const ghost = findGhostForInstanceId(id);
    if (!ghost?.manifest.readme) return null;
    const uiLocale = typeof locale === 'string' && locale.length <= 32 ? locale : getResolvedMainLocale();
    return readGhostReadmeFromDir(ghost.dir, ghost.manifest, uiLocale);
  });
  ipcMain.handle('ghosts:library-overview', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    return getGhostLibraryOverview(id);
  });
  // 对话交接副本:本机设置页查看/逐个删除;不进 device-link 白名单。
  // Same instance-key canonicalization as the Library section (rel ids map to storage parts).
  const handoffStorageKey = (id: unknown): string => {
    const key = typeof id === 'string' && isGhostInstanceId(id) ? libraryStorageKeyFor(id) : null;
    if (!key) throwIpcError('INVALID_PARAMS', '非法插件 id');
    return key;
  };
  ipcMain.handle('ghosts:handoff-list', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    return getGhostHandoffStore().list(handoffStorageKey(id));
  });
  ipcMain.handle('ghosts:handoff-folder', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    return getGhostHandoffStore().folder(handoffStorageKey(id));
  });
  ipcMain.handle('ghosts:handoff-delete', async (event, id: unknown, ref: unknown) => {
    assertTrustedAppRendererEvent(event);
    const key = handoffStorageKey(id);
    if (typeof ref !== 'string' || !GHOST_HANDOFF_REF_RE.test(ref)) throwIpcError('INVALID_PARAMS', '非法文件引用');
    // Held like a call: a source change waits for the delete and refuses one that starts during it.
    const release = getGhostHandoffStore().hold(key);
    if (!release) throwIpcError('PRECONDITION_FAILED', '插件正在更换来源,请稍后再删除');
    try {
      return { existed: await getGhostHandoffStore().delete(key, ref) };
    } finally {
      release();
    }
  });
  registerPluginUsageIpc({
    ipcMain, assertTrusted: assertTrustedAppRendererEvent, service: currentPluginUsageService,
    lockId: id => findGhostForInstanceId(id)?.manifest.id ?? id,
    identity: id => {
      requireGhostAvailableForActiveSession(id);
      const ghost = findGhostForInstanceId(id);
      return ghost ? readPluginUsageIdentity(ghost) : null;
    },
    warn: () => log.warn('plugin usage IPC unavailable'),
  });
  ipcMain.handle('ghosts:record-view-activation', (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const activation = parsePluginViewUsageActivation(raw);
    if (!activation || !isGhostOwnerStampCurrent(activation.owner) || isAppSessionBoundaryPending()) return;
    const { eventId, instanceId, kind, source, revision } = activation;
    const ghost = findGhostForUsageInstance(instanceId);
    if (!ghost?.enabled || ghost.approval.state !== 'approved' || ghost.approval.revision !== revision) return;
    const { manifest } = ghost;
    if (kind === 'main-view' ? !manifest.mainView
      : kind === 'panel' ? !manifest.panel && !manifest.mainView
      : !manifest.taskView) return;
    recordAcceptedPluginUsage(instanceId, kind, source, null, eventId);
  });
  ipcMain.handle('ghosts:library-pick-location', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    const win = BrowserWindow.fromWebContents(event.sender);
    const picked = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { ok: false as const, cancelled: true as const };
    }
    const candidate = picked.filePaths[0];
    const validation = await validateLibraryCandidateLocation({
      candidate,
      ghostId: id,
      deps: {
        getFile: () => ownerScopedUserDataPath('libraries-binding.json'),
        getManagedRoots: () => [app.getPath('userData')],
        getDefaultRoot: (gid) => ownerScopedUserDataPath('libraries', gid),
      },
      getDiskFreeBytes: (root) => statfsFreeBytes(root),
    });
    if (!validation.ok)
      return { ok: false as const, cancelled: false as const, message: toLibraryValidationMessage(validation, t) };
    return { ok: true as const, candidate, warnings: validation.warnings };
  });
  // 装入确认时的「更改位置」:空库(或首次启用),直接记 binding,无需迁移。
  // 持 owner 租约:binding 写的是 owner-scoped 文件,切换在途不得跨 owner。
  ipcMain.handle('ghosts:library-bind', async (event, id: unknown, candidate: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id) || typeof candidate !== 'string') {
      throwIpcError('INVALID_PARAMS', '参数非法');
    }
    return withGhostLibraryMutation(id, async () => {
      const slot = getGhostLibrarySlot();
      try {
        slot.setRelocating(id, true);
        await slot.disposeGhost(id);
        const set = await getGhostLibraryBindingStore().setBinding(id, candidate, (root) =>
          statfsFreeBytes(root),
        );
        if (!set.ok) return { ok: false as const, message: toLibraryValidationMessage(set, t) };
        await slot.disposeGhost(id);
        await refreshMivoLibraryExtraDirGrant();
        return { ok: true as const, warnings: set.warnings };
      } finally {
        slot.setRelocating(id, false);
      }
    });
  });
  // 设置页「更改位置」(带数据迁移):precheck→copying→verifying→switching→grace。
  ipcMain.handle('ghosts:library-relocate', async (event, id: unknown, candidate: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id) || typeof candidate !== 'string') {
      throwIpcError('INVALID_PARAMS', '参数非法');
    }
    return relocateGhostLibraryTo(id, candidate);
  });
  // 撤销自定义位置:迁回系统默认并清 binding(反向同一状态机)。
  ipcMain.handle('ghosts:library-revert-default', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    return withGhostLibraryMutation(id, async () => {
      const defaultParent = path.dirname(ownerScopedUserDataPath('libraries', id));
      try {
        await fs.promises.mkdir(defaultParent, { recursive: true });
      } catch {
        /* 校验阶段会再探 */
      }
      const res = await relocateGhostLibraryToLocked(id, defaultParent, { allowInsideManagedRoot: true });
      if (!res.ok) return res;
      await getGhostLibraryBindingStore().removeBinding(id);
      await getGhostLibrarySlot().disposeGhost(id);
      await refreshMivoLibraryExtraDirGrant();
      return { ok: true as const };
    });
  });
  // 漂移恢复(位置失效):解除 binding 回默认(原自定义目录数据原样保留,
  // 用户可手工找回;不自动猜测)。
  ipcMain.handle('ghosts:library-unbind', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    return withGhostLibraryMutation(id, async () => {
      const slot = getGhostLibrarySlot();
      try {
        slot.setRelocating(id, true);
        await slot.disposeGhost(id);
        await getGhostLibraryBindingStore().removeBinding(id);
        await slot.disposeGhost(id);
        await refreshMivoLibraryExtraDirGrant();
        return { ok: true as const };
      } finally {
        slot.setRelocating(id, false);
      }
    });
  });
  ipcMain.handle('ghosts:library-delete', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    const expectedOwner = captureGhostMutationOwner();
    const expectedTarget = ghostLibraryDeleteTargetFor(id);
    // **唯一有效的删除确认在 Main**:preload 即使被其它 trusted renderer
    // 调用也绕不过用户点击(review:Renderer 确认可被内部调用方绕过)。文案走
    // main i18n(与 Renderer 五语同一资源),壳由系统绘制；取消不取得 mutation
    // 租约、不触碰 binding/数据。
    const parent = BrowserWindow.fromWebContents(event.sender);
    const ghostName = findGhostForInstanceId(id)?.manifest.name ?? id;
    const options = {
      type: 'warning' as const,
      title: t('settings.ghosts.library.deleteConfirmTitle'),
      message: t('settings.ghosts.library.deleteConfirmTitle'),
      detail: `${ghostName}\n\n${t('settings.ghosts.library.deleteConfirmDescription')}`,
      buttons: [
        t('settings.ghosts.library.deleteConfirmText'),
        t('settings.ghosts.library.cancel'),
      ],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const decision = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    if (decision.response !== 0) return { ok: false as const, cancelled: true as const };
    const releaseMutation = beginGhostMutation(expectedOwner);
    try {
      const res = await deleteGhostLibraryForActiveOwner(id, expectedTarget);
      return res.ok
        ? { ok: true as const }
        : { ok: false as const, cancelled: false as const, message: res.message };
    } finally {
      releaseMutation();
    }
  });
  ipcMain.handle('ghosts:library-reattach-legacy', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || !isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', '非法插件 id');
    const expectedOwner = captureGhostMutationOwner();
    const expectedTarget = ghostLibraryDeleteTargetFor(id);
    // 换掉当前作品数据是破坏性操作，唯一有效的确认在 Main(与删除同口径)。
    const parent = BrowserWindow.fromWebContents(event.sender);
    const ghost = findGhostForInstanceId(id);
    const ghostName = ghost?.manifest.name ?? id;
    const found = ghost ? await findLegacyLibraryCandidate(ghost).catch(() => null) : null;
    const unknownSource = found?.kind === 'candidate' && found.provenance === 'unknown'
      ? `\n\n${t('settings.ghosts.library.legacyReattachUnknownSource')}`
      : '';
    const options = {
      type: 'question' as const,
      title: t('settings.ghosts.library.legacyReattachConfirmTitle'),
      message: t('settings.ghosts.library.legacyReattachConfirmTitle'),
      detail: `${ghostName}\n\n${t('settings.ghosts.library.legacyReattachConfirmDescription')}${unknownSource}`,
      buttons: [
        t('settings.ghosts.library.legacyReattachConfirmText'),
        t('settings.ghosts.library.cancel'),
      ],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const decision = parent
      ? await dialog.showMessageBox(parent, options)
      : await dialog.showMessageBox(options);
    if (decision.response !== 0) return { ok: false as const, cancelled: true as const };
    const releaseMutation = beginGhostMutation(expectedOwner);
    try {
      const res = await reattachLegacyLibraryForActiveOwner(id, expectedTarget);
      return res.ok
        ? { ok: true as const }
        : { ok: false as const, cancelled: false as const, message: res.message };
    } catch (error) {
      // The raw error can name absolute paths; it stays in the Main log.
      log.warn('legacy library reattach failed', { id, error: error instanceof Error ? error.message : String(error) });
      return error instanceof LibrarySwapNeedsRestartError
        ? { ok: false as const, cancelled: false as const, message: t('settings.ghosts.library.legacyReattachNeedsRestart') }
        : { ok: false as const, cancelled: false as const };
    } finally {
      releaseMutation();
    }
  });

  // 面板错误态的「重载意识」:清熔断记账 + 重新拉起沙箱。
  ipcMain.handle('ghosts:reload', async (event, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof id !== 'string' || id.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
    }
    requireGhostAvailableForActiveSession(id);
    const ghost = findGhostForInstanceId(id);
    if (!ghost) throwIpcError('NOT_FOUND', `未装入意识 ${id}`);
    if (!ghost.enabled) throwIpcError('INVALID_PARAMS', `意识 ${id} 处于沉睡态`);
    runtime.resetFuse(installedGhostStoragePart(ghost));
    const result = await runtime.spawn(ghost);
    if (!result.ok) throwIpcError('INTERNAL', result.reason);
    return { state: result.state };
  });

  // dev-only 运行时控制通道(QA:能起 / 能停 / 能崩 / 能看状态)。
  // packaged 版不注册;正式的按需拉起 / 闲置熄灯由上层自动策略负责。
  if (!app.isPackaged) {
    ipcMain.handle(
      'ghosts:dev-runtime',
      async (event, action: unknown, id: unknown, payload: unknown) => {
        assertTrustedAppRendererEvent(event);
        if (action === 'status') return { states: runtime.listStates() };
        if (typeof id !== 'string' || id.trim().length === 0) {
          throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
        }
        switch (action) {
          case 'spawn': {
            requireGhostAvailableForActiveSession(id);
            const ghost = findGhostForInstanceId(id);
            if (!ghost) throwIpcError('NOT_FOUND', `未装入意识 ${id}`);
            if (!ghost.enabled) throwIpcError('INVALID_PARAMS', `意识 ${id} 处于沉睡态,先唤醒`);
            const result = await runtime.spawn(ghost);
            if (!result.ok) throwIpcError('INTERNAL', result.reason);
            return { state: result.state };
          }
          case 'stop': {
            const target = findGhostForInstanceId(id);
            const runtimeId = target ? installedGhostStoragePart(target) : id;
            runtime.stop(runtimeId);
            return { state: runtime.stateOf(runtimeId) };
          }
          case 'crash': {
            const target = findGhostForInstanceId(id);
            const runtimeId = target ? installedGhostStoragePart(target) : id;
            if (!runtime.crashForTest(runtimeId)) throwIpcError('INVALID_PARAMS', `意识 ${id} 不在运行中`);
            return { state: runtime.stateOf(runtimeId) };
          }
          case 'call': {
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
              throwIpcError('INVALID_PARAMS', 'call payload must be an object');
            }
            const request = payload as { tool?: unknown; args?: unknown };
            if (typeof request.tool !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(request.tool)) {
              throwIpcError('INVALID_PARAMS', 'tool must be a valid plugin tool name');
            }
            const args = request.args ?? {};
            if (!args || typeof args !== 'object' || Array.isArray(args)) {
              throwIpcError('INVALID_PARAMS', 'args must be an object');
            }
            let encodedArgs: string;
            try {
              encodedArgs = JSON.stringify(args);
            } catch {
              throwIpcError('INVALID_PARAMS', 'args must be JSON serializable');
            }
            if (encodedArgs.length > 256 * 1024) {
              throwIpcError('INVALID_PARAMS', 'args are too large');
            }
            requireGhostAvailableForActiveSession(id);
            return getGhostPipeDispatcher().callGhostTool({
              ghostId: id,
              recordUsage: false,
              tool: request.tool,
              args: args as Record<string, unknown>,
            });
          }
          default:
            throwIpcError('INVALID_PARAMS', `未知 action ${JSON.stringify(action)}`);
        }
      },
    );
  }
}

/** 面板「点图看大图」推送通道(main → 宿主窗口 renderer;GhostMediaLightboxHost 消费)。 */
export const GHOST_PREVIEW_MEDIA_CHANNEL = 'ghosts:preview-media';

let previewGateSingleton: GhostPreviewGate | null = null;

function getGhostPreviewGate(): GhostPreviewGate {
  if (!previewGateSingleton) {
    previewGateSingleton = new GhostPreviewGate({
      ghostCanRead: (hash, ghostId) => ledger.ghostCanRead(hash, ghostId),
      getBlobInfo: (hash) => ledger.getBlobInfo(hash),
      blobUrl: (hash, ext) => blobStore.blobUrl(hash, ext),
    });
  }
  return previewGateSingleton;
}

/**
 * 面板预览导航的主机侧处理(webview-security 拦下 /preview/ 导航后调用):
 * 过闸(形状/焦点/限速/归属/mime,见 previewGate.ts)→ 把主机拼装的
 * cindy-media:// 地址推给宿主窗口 renderer 弹 ImageLightbox。
 * 一切失败静默(仅 debug 日志),不给沙箱探测面。
 */
export function handleGhostPreviewNavigation(
  ghostId: string,
  url: string,
  hostContents: WebContents,
  guestContents: WebContents,
  isOwnerActive: () => boolean,
  instanceId?: string,
): void {
  void runGhostPreviewNavigation(
    { ghostId, url, hostContents, guestContents },
    {
      request: (request) => getGhostPreviewGate().request({
        ...request,
        ...(instanceId !== undefined ? { instanceId } : {}),
      }),
      isOwnerActive,
      send: (outcome) => {
        sendGhostContentsPush(hostContents, GHOST_PREVIEW_MEDIA_CHANNEL, {
          ghostId,
          src: outcome.src,
          kind: outcome.kind,
        });
      },
      logger: log,
    },
  );
}

let externalLinkGateSingleton: GhostExternalLinkGate | null = null;

function getGhostExternalLinkGate(): GhostExternalLinkGate {
  if (!externalLinkGateSingleton) {
    externalLinkGateSingleton = new GhostExternalLinkGate({
      declaredExternalUrls: (ghostId) => {
        const ghost = findGhostForInstanceId(ghostId);
        return ghost && ghost.enabled ? ghostExternalLinkUrls(ghost.manifest) : null;
      },
    });
  }
  return externalLinkGateSingleton;
}

/**
 * 意识 webview 外链导航的主机侧处理(webview-security 拦下 https 导航后调用):
 * 过外链闸(合法 HTTPS / 焦点 / 限速 / 声明或授信直开 / 其余确认,见
 * previewGate.ts 的 GhostExternalLinkGate)→ 转系统浏览器打开。
 * 一切失败静默(仅 debug 日志),不给沙箱探测面。
 */
export function handleGhostExternalLinkNavigation(
  ghostId: string,
  url: string,
  hostContents: WebContents,
  guestContents: WebContents,
  isOwnerActive: () => boolean,
  instanceId?: string,
): void {
  void runGhostExternalLinkNavigation(
    { ghostId: instanceId ?? ghostId, url, hostContents, guestContents },
    {
      gate: getGhostExternalLinkGate(),
      resolveOwner: (contents) => BrowserWindow.fromWebContents(contents),
      showMessageBox: (owner, options) => dialog.showMessageBox(owner, options),
      openExternal: (targetUrl) => shell.openExternal(targetUrl),
      translate: t,
      logger: log,
      isOwnerActive,
    },
  );
}

/**
 * 意识 webview 附加验证(webview-security 的意识分区白名单口子):
 * renderer 声明了意识分区的 <webview> 想要附加时,这里验明正身——
 * 分区 id 合法、意识已装且唤醒、src 指向它自己协议下的自绘入口白名单
 * (面板 panel.html、主视图 mainView.html 或设置区 settingsHtml，声明哪个放行哪个；白名单真身
 * 是 shared 的 ghostWebviewEntryPaths,纯函数已单测)。全过才放行,顺手
 * 把协议 handler 挂好(必须先于 webview 首次加载)。任何一条不满足返回
 * null(闸口拒附加)。
 */
export function resolveGhostWebviewAttach(
  partitionClaim: unknown,
  src: unknown,
): {
  ghost: InstalledGhost;
  partition: string;
  owner: { mode: AppSessionMode; dataOwnerId: string };
} | null {
  if (typeof src !== 'string') return null;
  const owner = getActiveAppSession();
  const resolvedPartition = resolveGhostWebviewPartitionClaim(partitionClaim, owner);
  if (!resolvedPartition) return null;
  if (!isPluginInstanceKey(resolvedPartition.ghostId)) return null;
  // Panels recheck this on every click and key press; an exact instance key
  // reads only that instance.
  const ghost = findGhostForInstanceId(resolvedPartition.ghostId);
  if (!ghost || !ghost.enabled) return null;
  if (libraryRestartRequiredReason(resolvedPartition.ghostId) !== null) return null;
  if (resolvedPartition.ghostId !== installedGhostStoragePart(ghost)) return null;
  const partition = ownerScopedGhostPartitionForInstalledGhost(ghost, owner);
  if (!partition) return null;
  const allowedPaths = ghostWebviewEntryPaths(ghost.manifest);
  if (allowedPaths.length === 0) return null;
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return null;
  }
  if (url.protocol !== `${GHOST_SCHEME}:` || url.host !== ghost.manifest.id) return null;
  if (!allowedPaths.includes(url.pathname)) return null;
  ensureGhostProtocolRegistered(ghost, owner);
  return {
    ghost,
    partition,
    owner: { mode: owner.mode, dataOwnerId: owner.dataOwnerId! },
  };
}

/** Local and remote project controls share persistence and scoped policy invalidation. */
function setGhostWorkdirDisabledAndNotify(workdir: string, storedId: string, disabled: boolean): string[] {
  const wasDisabled = isGhostDisabledForWorkdir(storedId, workdir);
  const next = setGhostDisabledForWorkdir(workdir, storedId, disabled);
  if (wasDisabled !== disabled) {
    getGhostSetupChangeBus().emit(storedId, { source: 'workdir_policy' });
    broadcastGhostWindowPush('ghosts:workdir-prefs-changed', {
      workdirKey: normalizeWorkdirKey(workdir), disabled: next,
    });
    // Remote clients keep their existing resource invalidation contract.
    notifyMobilePluginsChanged();
  }
  return next;
}

/** 播种进行中提示广播(renderer 显示/收起非阻塞胶囊;与退出 overlay 同款视觉)。 */
function broadcastGhostProvisioning(active: boolean): void {
  broadcastGhostWindowPush('ghosts:provisioning', { active });
}

/**
 * `rosterAuthoritative` = 传进来的这份清单是否来自**刚做完的完整扫描**。
 * 只影响未读孤儿扫尾:权威的空表意味着"插件真的一个都没有了",要清账本;
 * 非权威的空表(账号切换窗口里 manager 尚未重扫)必须当作"还不知道",
 * 否则会把用户的未读整批误清。缺省 false = 保守。
 */
/** Re-publish the roster after a ledger-only change (a failed source replacement restoring its route). */
export function republishGhostRoster(opts?: { projectionOnly?: boolean }): void {
  broadcastGhostsChanged(getGhostManager().list(), false, opts);
}

function broadcastGhostsChanged(
  ghosts: InstalledGhost[],
  rosterAuthoritative = false,
  opts?: {
    /**
     * true = 花名册没变,只是 renderer 投影字段(OAuth 陈旧角标)需要刷新。
     * 跳过清单指纹、未读扫尾与 skill 链接对账这些只对装/卸/启停/换版有
     * 意义的花名册侧效应,OAuth 账号操作不再连带两趟全量磁盘扫描。
     */
    projectionOnly?: boolean;
  },
): void {
  if (!opts?.projectionOnly) {
    invalidatePluginUsageEnabledSample();
    setRuntimePluginDefaultsFrom(ghosts);
    if (hasPluginHostTools()) reconcilePluginHostTools(new Map(ghosts.filter(ghost => hasPluginHostToolGroupApproval(ghost, 'computer'))
      .map(ghost => [installedGhostStoragePart(ghost), ghostInstallApprovalToken(ghost.approval)])));
    taskEventIndex.replace(ghosts, getGhostOwnerPushStamp());
    setTaskChangeListener((event, owner) => {
      if (isGhostOwnerStampCurrent(owner)) taskEventIndex.publish(event, owner, getGhostSubscriptionGateway);
    }, taskEventIndex.subscribedKinds());
    managerSingleton?.invalidateNotificationCandidates();
    refreshPluginApps(ghosts, { find: findGhostForInstanceId,
      evidence: id => getGhostManager().approvedInstallEvidence(id), available: () => !isGhostBoundaryPending(),
      ...(typeof getGhostManager().readInstalledInstanceAppAuth === 'function' ? {
        verify: id => {
          const auth = getGhostManager().readInstalledInstanceAppAuth(id);
          if (auth === undefined) return undefined;
          return auth && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(auth.manifest)) ? auth : null;
        },
      } : {}) });
    getGhostSetupManifestTracker().note(ghosts);
    sweepRevokedGhostUnread(ghosts, rosterAuthoritative);
    // 浏览器扩展桥接跟着花名册走:启用即开、停用/卸载/换版即关。
    getGhostBrowserExtensionSlot().reconcile(ghosts);
    // 执行引擎注册表同一对账点:启停、装卸、换版与批准变化后重算,内容不变不通知。
    reconcilePluginHarnesses(ghosts);
  }
  const visible = ghosts
    .filter((ghost) => isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)))
    .map(projectGhostForRenderer);
  broadcastGhostWindowPush('ghosts:changed', { ghosts: visible });
  notifyMobilePluginsChanged();
  // 与 renderer 同一份可见清单喂给观察者(独立窗口 controller reconcile 等);
  // 观察者异常不拖垮广播本体。
  if (ghostsChangedObserver) {
    try {
      ghostsChangedObserver(visible);
    } catch (err) {
      log.warn('ghosts-changed observer failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  // skill 槽共享链接对账:装/卸/启停/换版全走本广播,一处挂接全覆盖。
  // 异步合并执行,不阻塞广播;用全量 list() 而非 per-session 过滤后的 visible
  // (链接对账关心"装了什么",与当前会话可见性无关)。
  if (!opts?.projectionOnly) scheduleGhostSkillReconcile();
}

// —— skill 槽链接对账调度:合并突发广播(in-flight + pending 双标志),
//    永不并发两趟 fs 对账;失败仅 warn,幂等设计靠下一次广播/启动自愈。
let skillReconcileInFlight = false;
let skillReconcilePending = false;
let skillReconcileRetryTimer: ReturnType<typeof setTimeout> | null = null;
const SKILL_RECONCILE_RETRY_MS = 1_000;

function scheduleGhostSkillReconcileRetry(): void {
  skillReconcilePending = true;
  if (skillReconcileRetryTimer) return;
  skillReconcileRetryTimer = setTimeout(() => {
    skillReconcileRetryTimer = null;
    scheduleGhostSkillReconcile();
  }, SKILL_RECONCILE_RETRY_MS);
  skillReconcileRetryTimer.unref?.();
}

function scheduleGhostSkillReconcile(): void {
  skillReconcilePending = true;
  if (skillReconcileInFlight) return;
  skillReconcileInFlight = true;
  void (async () => {
    try {
      while (skillReconcilePending) {
        skillReconcilePending = false;
        // 每轮 capture owner + 持租约到本轮全部校验/删/建/扇出完成:全局技能根写的是
        // owner-scoped 受管根的投影,不持租约时账号切换可以落在"A 的快照校验通过后、
        // 链接创建前",把全局 ~/.agents/skills 指向 A 的批准快照 —— B 生效后主 Agent
        // 有跨 owner 读取窗口。租约让 session teardown 的 waitForIdle 等本轮收尾;
        // 边界期开轮直接抛,pending 保留,换号完成后的 ghosts:changed 广播重跑。
        let releaseLease: (() => void) | null = null;
        try {
          const owner = captureGhostMutationOwner();
          // 已登出/无 owner 时不建全局技能投影：全局 ~/.agents/skills 中的旧链接
          // 在账号 teardown 时已由 removeGhostSkillLinksForRoots 撤销，这里空跑只会
          // 因为 ownerId 为空被 withGhostSkillProjectionReconcile 拒绝，且错误消息
          // 不命中任何重试条件导致 pending 被清掉（永久不复跑），不如直接跳过。
          if (!owner.dataOwnerId) {
            skillReconcileInFlight = false;
            return;
          }
          const result = await withGhostSkillProjectionReconcile(owner.dataOwnerId, async () => {
            releaseLease = beginGhostMutation(owner);
            return reconcileGhostSkillLinks({
              ghosts: getGhostManager().list(),
              brainRoot: brainRootDir(),
              approvalStateRoot: getGhostManager().approvalStateRoot(),
              assertOwnerStable: () => assertGhostSkillProjectionStableOwner(owner.dataOwnerId!),
              validateApprovedSkillSnapshot: (ghost) =>
                getGhostManager().verifyApprovedSkillSnapshot(ghost),
            });
          });
          if (result.warnings.length > 0) {
            log.warn('ghost skill reconcile warnings', { warnings: result.warnings });
          }
          if (result.changed) {
            log.info('ghost skill links reconciled', {
              actions: result.actions.filter((a) => a.op !== 'kept'),
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (
            isAppSessionBoundaryPending() ||
            message.includes('projection is not stable') ||
            message.includes('boundary lock is busy or unavailable')
          ) {
            // 账号边界期:本轮不动盘,保留 pending 等换号完成后的广播重跑。
            scheduleGhostSkillReconcileRetry();
            break;
          }
          log.warn('ghost skill reconcile failed', {
            error: message,
          });
        } finally {
          const release = releaseLease as (() => void) | null;
          release?.();
        }
      }
    } finally {
      skillReconcileInFlight = false;
    }
  })();
}

let ghostsChangedObserver: ((ghosts: InstalledGhost[]) => void) | null = null;

/**
 * bootstrap 注入:装/卸/启停/换版广播的 main 侧同步观察者(当前消费方:插件面板
 * 独立窗口 controller 的 reconcile)。保持 cindy-brain 不反向依赖窗口模块
 * (与 setGhostAgentTurnRunner 同款倒置)。
 */
export function setGhostsChangedObserver(
  observer: ((ghosts: InstalledGhost[]) => void) | null,
): void {
  ghostsChangedObserver = observer;
}

/**
 * 宿主语言切换后的插件刷新入口：插件可见的 app-context 没变时不做任何事；
 * 变了才重新按当前语言解析 manifest 并广播；
 * 已运行的逻辑页收到同一份 app-context 变化，可经自身 BroadcastChannel
 * 通知设置页/面板。未运行插件下次启动时直接读取最新语言。
 */
export function refreshGhostLocalization(previousLocale: SupportedLocale): void {
  if (!managerSingleton) return;
  const manager = managerSingleton;
  refreshGhostLocalizationIfChanged({
    region: currentGhostAppContext().context.region,
    previousLocale,
    currentLocale: getResolvedMainLocale(),
    list: () => manager.list(),
    broadcastChanged: (ghosts) => {
      // App configs retain localized titles/tool descriptions used by newly published cards.
      refreshPluginApps(ghosts, { find: findGhostForInstanceId,
        evidence: id => manager.approvedInstallEvidence(id), available: () => !isGhostBoundaryPending(),
        ...(typeof manager.readInstalledInstanceAppAuth === 'function' ? {
          verify: id => {
            const auth = manager.readInstalledInstanceAppAuth(id);
            if (auth === undefined) return undefined;
            return auth && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(auth.manifest)) ? auth : null;
          },
        } : {}) });
      // 执行引擎名称按界面语言选取，语言变了要重算(只重投影，不是花名册对账)。
      reconcilePluginHarnesses(ghosts);
      broadcastGhostsChanged(ghosts, false, { projectionOnly: true });
    },
    sendContextChanged: (ghost, message) => sendToGhostLogic(installedGhostStoragePart(ghost), message),
  });
}

/** Plugin 顶部快捷行的 host-owned MRU 快照，多窗口同步。 */
function broadcastGhostRecentUsageChanged(ids: string[]): void {
  broadcastGhostWindowPush('ghosts:recent-usage-changed', { ids });
}

/** 运行时状态广播(→ 意识面板的错误接管态:crashed / fused 原地显示)。 */
function broadcastGhostRuntimeStates(): void {
  const states = runtimeSingleton?.listStates() ?? {};
  broadcastGhostWindowPush('ghosts:runtime-changed', { states });
}

/** 只读快照当前账号插件页面运行态(供宿主诊断读取)。 */
export function getGhostRuntimeStates(): ReturnType<GhostRuntime['listStates']> {
  return runtimeSingleton?.listStates() ?? {};
}

export function refreshInstalledPluginApps(): void {
  const manager = getGhostManager();
  refreshPluginApps(manager.list(), { find: findGhostForInstanceId,
    evidence: id => manager.approvedInstallEvidence(id), available: () => !isGhostBoundaryPending(),
    ...(typeof manager.readInstalledInstanceAppAuth === 'function' ? {
      verify: id => {
        const auth = manager.readInstalledInstanceAppAuth(id);
        if (auth === undefined) return undefined;
        return auth && (getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(auth.manifest)) ? auth : null;
      },
    } : {}) });
}
