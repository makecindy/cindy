import { runHostChatAttachmentsClear } from './cindy-media/chatAttachmentClearProxyCore.js';
import { createFileCallerCapture } from './cindy-files/localFileActionsCore.js';
import {
  collectVerifiedLibraryManagedRoots,
  installHostLibraryPickWindow,
} from './host-window-adapters/hostLibraryPickWindowCore.js';
import { linuxCutoverPaths } from './linuxCutoverBinding.js';
import { onceWebContentsEvent, onWebContentsEvent } from './webContentsEventHubCore.js';
import {
  consumeStaleMacLoginSessionNotice,
  hasManagedRetirement,
  hasStaleMacLoginSessionNotice,
  managedSwitchPostponed,
  managedSwitchPostponedReason,
  pendingManagedRetirement,
} from './profileHandoverLauncher.js';
import { installedHandoverSwitch } from './hostHandoverSwitchCore.js';
import { registerHandoverSwitchIpc, reopenAfterFailedSwitch } from './hostHandoverSwitchIpc.js';
import { prepareCustomVersionForHandoverWithRollback } from './profileHandoverCustomVersion.js';
import { createDesktopRoutineHandover } from './maker-ipc/v1RoutineHandover.js';
import { authenticatedHostAttachment } from './host-cutover-launch.js';
import { authenticatedClientSingleton, retireDesktopTransports } from './host-cutover-launch.js';
import {
  acquireScopedSingleInstanceLock,
  buildPreReadyRelaunchArgs,
  getActiveAttachedClientData,
  renameClientDataAfterLock,
  resolveAttachedServiceProfile,
  resolveBusinessUserDataDir,
} from './attachedClientDataCore.js';
import { captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';
import {
  cleanupLegacyDevShortcutOnce,
  createAppDisplayVersionCache,
  readGitTextAsyncDefault,
  type AppDisplayVersionInfo,
} from './startupHotpathCore.js';
import { PLUGIN_RETIREMENT_TIMEOUT_MS } from './cindy-brain/pluginRetirement.js';
import { createOrcaMemberRefresh, deliverOrcaMemberRead } from './orcaMemberReadCore.js';
import { deliverCloudDirectoryRead, isCloudDirectoryRead } from './cloud-settings-client/directoryDelivery.js';
import { deliverPluginRead, isAccountScopedPluginRead } from './plugin-usage/historyDelivery.js';
import { runHostSkillhubUninstallRequest, runNativeSkillUninstall } from './skillhub/nativeTrash.js';
import { runNativeSkillDestinationPicker, runNativeSkillPicker } from './skillhub/nativeLocalPick.js';
import { configureUndiciHttp1GlobalDispatcher } from './maker-host/undiciHttp1Policy.js';
import { createCompanyTokenReporting } from './usage/companyTokenReporting.desktop.js';
import { registerLiveProjection, restoreHiddenWindowVisibility } from './live-projection-window.js';
import { LOCKED_SECURE_WEB_PREFERENCES } from './security/secureWebPreferences.js';
import { APP_SETTINGS_CHANGED } from '../shared/appPreferenceControl.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from './profile/profileRegistryModel.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../shared/dataOwnerPush.js';
import { deliverHostComposerDraftPush, isHostComposerDraftPush } from './hostComposerDraftPush.js';
import { deliverHostDeviceLinkPush, isHostDeviceLinkPush } from './hostDeviceLinkPush.js';
import type { HostConnectionState } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_ROUTE_DOCUMENT_POLICY } from '@cindy/maker-shared/host-ipc-native-internal';
import { findHostIpcEntry, type HostIpcEntry, HOST_IPC_ENTRIES, isHostGhostMirrorPush, isOwnerLocationChooser, matchesHostIpcOwnerStamp, REMOTE_DESKTOP_SERVICE_IPC } from '@cindy/maker-shared/host-ipc-registry';
import { hostLocalAgentControl, hostLocalAgentControls, superviseLocalAgentWindow } from './local-agent/attached.js';
import { configureHostRosterNotifications } from './cindy-brain/hostRosterNotifications.js';
import { createHostRosterSync } from './host-roster-sync.js';
import { registerHostGhostMirrors, selectHostGhostMirrors, type HostGhostMirrorsHandle } from './host-ghost-mirrors.js';
import { applyMacWindowBackdrop, setMacSidebarWidth } from './macosDesktopBlur';
import { createPersonalBuildMonitor, createPersonalRendererProbe, personalMonitorEnvironment } from './personalBuildMonitor.js';
import { handoffFolders, bindPluginUsageForegroundInput, setPrPublishFallbackGoalActiveProvider, updatePersonalLocalPlugins } from './cindy-brain/index.js';
import { withoutReconnectSuggestions } from './cindy-brain/ghostOauthReconnectHints.js';
import type { InstalledGhost } from '../shared/ghost.js';
import { taskPrPlugins } from '../shared/ghostCardTaskPr.js';
import { getActiveGhostPanelGuestRegistry } from './cindy-brain/ghostPanelGuestRegistry.js';
import { resolveGhostMediaHandoverTarget } from './cindy-brain/ghostMediaHandoverTargetTracker.js';
import { getGhostHandoffStore } from './cindy-brain/handoffStore.desktop.js';
import {
  createHostHandoffClient,
  createHostPanelSlotClient,
  invokeHostOpenRetirement,
  invokeHostResolvePanelMedia,
} from './cindy-brain/hostPluginPanelsClientCore.js';
import { observeDesktopStartupResult } from './devStartupStatus.js';
import { getClaudeSessionBackgroundActivity } from './maker-host/claude-session-background-activity';
import { registerRuntimeSettingsSection } from './app-settings/runtime.js';
import type { AppSettingsWriteGuard } from './app-settings/service.js';
import { z as settingsSchema } from 'zod';
import { configurePluginRosterBriefModel, flushPluginUsageLifecycle } from './plugin-usage/current.js';
import { requestUtilityText } from './utility-model/oneShotCandidates.js';
import { flushProviderShareUsageStore } from './device-link/providerShareUsageStore.js';
import { scheduleNativeHistoryBackupCleanup } from './remote-agent/controller/nativeHistoryBackup.js';
import { flushSessionPiTurnUsage, retryPendingPiUsageReceipts } from './maker-ipc/piUsageReceipts.js';
import { onUsagePricingChanged } from './usage/pricingChanges.js';
import { registerAccessibilitySupportIpc } from './accessibility-support-ipc.js';
import { registerComposerClipboardIpc } from './composerClipboardIpc.js';
import { registerWorkerPrefsOwnerScopeIpc } from './workerPrefsOwnerScopeIpc.js';
import { randomUUID } from 'node:crypto';
import { registerMcpAppProtocol } from './mcp-apps/sandboxProtocol.js';
import { createHostPluginViews } from './mcp-apps/hostPluginViews.js';
import { PLUGIN_UI_ACTIONS, PLUGIN_UI_VIEWS } from '../../../../packages/maker-shared/src/hostIpcEntries/pluginUi.js';
import { listWorktreeRecycleStatus, controlWorktreeRecycle } from './worktree/recycleControls';
import { registerFilePeerIpc } from './device-link/filePeer';
import { configureHostRtcTrafficBridge } from './device-link/linkTraffic.desktop';
import {
  DEVICE_TRAFFIC_HOST_CHANNELS,
  createDesktopHostTrafficBridge,
  isDeviceTrafficHostChannel,
} from './host-window-adapters/deviceTrafficHostBridgeCore.js';
import { recoverTaskMoveArrivals, registerTaskMigrationIpc } from './task-migration/service';
import { installTaskMoveHost } from './task-migration/moveHost.desktop';
import { hostSetupPluginEnable } from './setup-migration/apply.js';
import { registerSetupMigration, type RegisterSetupMigrationOptions } from './setup-migration/register';
import { registerLoginItemIpc } from './login-item-ipc.js';
import { registerMenubarIpc } from './menubar/ipc.js';
import { initMenubarDeviceIconPrefs } from './menubar/deviceIconsIpc.js';
import { initMenubarService, stopMenubarService } from './menubar/service.js';
import { WindowsQuotaPanel } from './quota-overview/windowsPanel.js';
import { startDesktopWidgets } from './quota-overview/desktopWidgets.js';
import { refreshQuotaPanelsControlState } from './quota-overview/panelController.js';
import { getQuotaOverviewService, readUsageWidgetSnapshot } from './quota-overview/service.js';
import {
  createLatestSourceVersionReader,
  sourceChannel,
} from './cindy-make/latestSourceVersion.js';
import { refreshCindySourceStatus } from './cindy-make/sourceStatusRefresh.js';
import {
  configureUpstreamMerge,
  actUpstreamMerge,
  refreshUpstreamMergeProjection,
} from './cindy-make/upstreamMergeRuntime.js';
import {
  configurePersonalRemote,
  actPersonalRemote,
  actCindyMakeContribution,
} from './cindy-make/personalRemoteRuntime.js';
import { configurePersonalSync, actPersonalSync } from './cindy-make/personalSyncRuntime.js';
import {
  configureMakeHistory,
  getCindyMakeHistory,
  actCindyMakeHistory,
  generateHistoryPersonalVersion,
  cancelHistoryPersonalVersion,
  openHistoryPersonalBuild,
  stopMakeHistoryBuild,
} from './cindy-make/historyRuntime.js';
import {
  readCindyMakeSettings,
  writeCindyMakeSyncLatestBeforeBuild,
} from './cindy-make/settingsStore.js';
import { cloudManagementProviderRegistry, isCloudManagementInvocation, cloudManagementExecution, registerBuiltinApiKeyCall, registerCloudDomainCall } from './host-settings/managementCalls.js';
import { presentManagementDeviceCode } from './host-settings/managementAuthorization.js';
import { configureAdditionalSettingsRuntime } from './host-settings/additionalRuntime.js';
import { initializeCloudDeviceLinkDefaults } from './instance-runtime/device-link-defaults.js';
import { syncRemoteProviderAccess } from './maker-host/remote-provider-access-store.js';
import { retainProviderPresentationAfterAuthChange } from './maker-host/provider-presentation-store.js';
import { codexAccountState } from './maker-host/codex-account-auth.desktop.js';
import { syncSubscriptionAccountUsage } from './usage/subscriptionAccountUsage.js';
import {
  clearSubscriptionAccountDiscoveredModels,
  setSubscriptionAccountInvalidatedHandler,
} from './maker-host/subscription-account-auth.js';
import {
  startWorktreeRecycleMaintenance,
  stopWorktreeRecycleMaintenance,
  auditRegisteredWorktrees,
} from './worktree/recycleMaintenance';
import { requestWorktreeRecycle } from './worktree/managedRecycle';
import {
  broadcastWorktreeChanged,
  getSessionRowSnapshot,
  broadcastSessionPatched,
  patchSessionMetaInDb,
  recycleSessionWorktreeForStatusChange,
} from './localDb/ipc/sessions';
import { isProjectProtectedFromHibernation } from './task-management/service.js';
import { desktopHibernationPorts } from './mcp-integrations/hibernateTaskWorktree.js';
import { startIdleWorktreeMaintenance } from './mcp-integrations/idleImWorktrees.js';
import { broadcastBotProfileChanged } from './localDb/ipc/bots.js';
import { scheduleReplyOrigins } from './scheduler-host/replyOriginFilesCore.js';
import { readHostCollaborationSettings } from './maker-host/collaborationSettingsCore.js';
import { getUserDataDir } from './userDataPath.js';
import { startBotCanonicalRotationMaintenance } from './localDb/ipc/botCanonicalRotationCore.js';
import { agentHandoffPending } from './maker-ipc/agentHandoffPendingSingleton.js';
import { hasActiveHookBinding } from './hook-control/inboxBinding.js';
import { getWorktreeAutoCleanupPolicy } from './worktree/autoCleanupPolicyCore.js';
import { tryGetDbClient } from './localDb/client/current';
import { ensureSessionFlagRegistryLoaded } from './localDb/sessionFlagRegistry.js';
import {
  app,
  BaseWindow,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
  webContents,
} from 'electron';
import { AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL } from '../shared/agentIsland.js';
import {
  fitMacBackdropToWindow,
  fitWindowsBackdropToWindow,
  isMacTransparentWindow,
  isWindowsTransparentWindow,
  markMacTransparentWindow,
  markWindowsTransparentWindow,
  needsMacTransparentWindow,
  needsWindowsTransparentWindow,
  resolveMacWindowTransparent,
  resolveVibrancyConfig,
  resolveWindowVibrancyConfig,
  resolveWindowsWindowTransparent,
  setWindowDesktopBlur,
  setWindowWallpaperCovered,
} from './vibrancyConfig';
import { getSessionThinkingSnapshots, getHistoryToolName, drainPersistQueue } from './messagePersistBroadcaster.desktop';
import { applyVibrancyToSecondaryWindows, NARROW_CHAT_WINDOW_MIN_WIDTH } from './secondary-windows';
import { rememberResolvedAppTheme, resolveAppThemeIsDark } from './resolved-app-theme';
import {
  parseWindowThemeVibrancyPayload,
  readWindowThemeSnapshot,
  writeWindowThemeSnapshot,
  writeWindowTransparencyHint,
} from './window-theme-mode-store';
import {
  createGpuFallbackArgument,
  createAttachedThemeModeArgument,
  createWindowBackdropMaterialArgument,
  WINDOW_BACKDROP_MATERIAL_CHANGED_CHANNEL,
} from '../shared/windowBackdrop.js';
import {
  createVoiceGlobalShortcutSupportedArgument,
  supportsGlobalVoiceShortcut,
} from '../shared/voiceInputData.js';
import { isHardwareAccelerationDisabled } from './gpuRenderingPolicy.js';
import { isAllowedBillingMailtoRequest } from '../shared/billing.js';
import { parseDesktopQrHandoffId } from '../shared/authIpc';
import path from 'node:path';
import fs from 'node:fs';
import { textFilePreviewResult, TEXT_PREVIEW_LIMIT_MB } from './text-file-preview';
import os from 'node:os';
import { pipeline } from 'node:stream/promises';
import { execFile, execFileSync, spawn } from 'node:child_process';
import windowStateKeeper from 'electron-window-state';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import { assertCindyMakeEnabled } from './cindy-make/featureGate.js';
import {
  shouldRequestSingleInstanceLock,
  resolveSingleInstanceLockUserDataDir,
} from './devCliFlags.js';
import {
  recordDesktopDevAuthStartupResult,
  markDesktopDevStartupFailed,
  markDesktopDevWindowReady,
  enableDesktopDevQuitRequests,
} from './devStartupStatus';
import {
  installWindowFullscreenStateBroadcast,
  readWindowFullscreenState,
  showMainWindowAndRestoreFullscreen,
} from './mainWindowFullscreenStartup';
import {
  createStartupReveal,
  type StartupRevealTrigger,
} from './mainWindowStartupReveal';
import { installMacFullscreenDesyncRecovery } from './macFullscreenRecovery';
import { readPluginUiRegions } from './mcp-apps/visibility';
import {
  installMainWindowMaximizeRecovery,
  installMainWindowNativeRestoreIntent,
  readPersistedWindowMaximized,
  type MainWindowMaximizeRecoveryController,
} from './mainWindowMaximizeRecovery';
import { installWindowsTransparentTitleBar } from './windowsTransparentTitleBar';
import {
  commitReplacedNormalBounds,
  fitReplacementStartupBounds,
  manageWindowStatePreservingNormalBounds,
  planWindowRestore,
} from './mainWindowWorkAreaBounds';
import { prewarmMacComputerPermissionGuideHelper } from './computer-permission-guide/MacComputerPermissionGuideNativeHost.js';
import { handleOpenChatGPTApp } from './chatgpt-app.js';
import { captureDataOwnerBroadcastScope, tapWindowBroadcast } from './device-link/broadcast-tap.js';
import { notifyLocalProvidersChanged } from './provider-sync/localProviderChanges.js';
import {
  setTurnChangeSetWindowBroadcast,
  waitForTurnChangeSetActions,
  waitForTurnChangeSetPersistence,
} from './turn-change-set/store.js';

let retryPiRuntimeAfterNetworkRecovery: (() => void) | null = null;
let disposePiRuntimeRecovery: (() => void) | null = null;
configureUndiciHttp1GlobalDispatcher();

const PI_AGENT_INSTALL_STARTUP_DEADLINE_MS = 60_000;

function throwAuthAccountIpcError(error: unknown): never {
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : null;
  const message = error instanceof Error ? error.message : 'Saved account operation failed';
  switch (code) {
    case 'RUNNING_TURNS_CONFIRMATION_REQUIRED':
    case 'INVALID_AUTH_ACTION':
    case 'PASSIVE_AUTH_MUTATION_BLOCKED':
    case 'ACCOUNT_NOT_FOUND':
    case 'ACCOUNT_REAUTH_REQUIRED':
    case 'REGION_MISMATCH':
    case 'CREDENTIAL_STORE_UNAVAILABLE':
    case 'SUBAGENT_BOUNDARY_BLOCKED':
    case 'AUTH_FLOW_SUPERSEDED':
      throwIpcError(code, message);
    default:
      throwIpcError('INTERNAL', 'Saved account operation failed');
  }
}

if (
  process.platform === 'linux' &&
  !app.isPackaged &&
  process.env.XDT_DEV_SAFE_STORAGE_BASIC === '1'
) {
  app.commandLine.appendSwitch('password-store', 'basic');
  safeStorage.setUsePlainTextEncryption(true);
}

async function shutdownMaker(): Promise<{ piSessionFailures: number }> {
  await disposeLocalAgentHost();
  stopIdleImMaintenance?.();
  stopIdleImMaintenance = undefined;
  stopBotCanonicalRotation?.();
  stopBotCanonicalRotation = undefined;
  stopWorktreeRecycleMaintenance();
  stopMultiboxAutoUpdate();
  await waitForTurnChangeSetActions();
  rehydrateCloseSuppression.suppressAllForShutdown();
  let piSessionFailures = 0;
  try {
    const m = getMakerCore();
    const report = await m.shutdown({ reason: 'app-quit' });
    piSessionFailures = report.sessionFailures.filter((f) => f.agentKind === 'pi').length;
  } catch (err) {
    console.error('[main] maker.shutdown failed (or not ready):', err);
  }
  await waitForTurnChangeSetPersistence();
  WorktreePool.parkAll();
  return { piSessionFailures };
}

function readGitText(args: readonly string[]): string | null {
  try {
    const value = execFileSync('git', [...args], {
      cwd: app.getAppPath(),
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return value || null;
  } catch {
    return null;
  }
}

const appDisplayVersionCache = createAppDisplayVersionCache({
  isPackaged: () => app.isPackaged,
  getVersion: () => app.getVersion(),
  readGitTextSync: (args) => readGitText(args),
  readGitTextAsync: (args) => readGitTextAsyncDefault(app.getAppPath(), args),
});

function getAppDisplayVersionInfo(): AppDisplayVersionInfo {
  return appDisplayVersionCache.get();
}

import {
  initUpdateService,
  getUpdateLockPath,
  notifyUpdateAutoRelaunchBusyStateChanged,
  setUpdateAutoRelaunchBusyProbe,
} from './updateService';
import {
  createUpdatePresentationRecoveryController,
  decideUpdateRelaunchBusyTransition,
  hasUpdateRelaunchBusyActivity,
  isMacOSUpdateRelaunch,
  readUpdateRelaunchScheduleBusy,
} from './updateRelaunchSafety';
import {
  cleanupObsoleteVersions as cleanupObsoleteAgentBinaryVersions,
  hasResidualManagedCliFiles,
  installManagedCli,
  isManagedCliDisabled,
  isManagedCliEnvDisabled,
  prepare as binaryPrepare,
  setManagedCliDisabled,
  uninstallManagedCli,
} from './agent-binaries';
import { fetchManifest, getCachedManifest } from './manifestService.js';
import { RendererBootGuard } from './renderer-boot-guard';
import yaml from 'js-yaml';
import { parseFrontmatterDocument } from '@cindy/frontmatter';
import type { Maker } from '@cindy/maker-core';
import { shouldPruneSkillScanDirectory } from '@cindy/maker-core/skill-scan-limits';
import {
  im,
  feishuIm,
  telegramIm,
  prepareImDefaultSettingsChange,
  registerBotImConnectionIpc,
  registerTelegramBotConfigIpc,
  enableRegionalClientHandoff,
  startRegionalLocal,
  startImOrchestrators,
  startImConnection,
  stopImConnection,
} from './im';
import { buildBotImConnectionListPayload, configureTeammateIMessageGroup, listTeammateIMessageGroups } from './im/shared/botImConnectionRuntime.js';
import { readWechatChannelSettings } from './im/wechat/channelSettings.js';
import { readXCompanionAssignment } from './hook-control/ipc.js';
import type { BotControlState } from '@cindy/mcps';
import { configureClientImBindingReader, configureClientImControl, createClientImBindingReader, createClientImControl, createClientImStatusRelay } from './im/clientImControl.js';
import { HOST_IM_STATUS_INVALIDATED, IM_BINDING_CHANGED } from '../shared/imClientControl.js';
import { setTelegramRemoteSource } from './device-link/telegramRemoteControl';
import * as authManager from './authManager';
import { createAuthCredentialRecovery } from './authCredentialRecovery';
import {
  evaluateRelaunchBusyActivity,
  evaluateUnattendedRelaunchBusyActivity,
  readNonResumableScheduleBusy,
  type RelaunchBusyActivitySources,
} from './relaunchBusyActivity';
import { hasPersistedSessionHint } from './authSessionHint';
import { registerAuthStartupHintsIpc } from './orgSplashCache';
import { AUTH_STARTUP_HINTS_SYNC_CHANNEL } from '../shared/orgSplash';
import {
  hasExclusiveSharedLegacyUserDataAccess,
  warmStaleProcessProvenance,
} from './ownerNamespaceMigration.js';
import { createAccountDeletionIpcHandlers } from './accountDeletionIpc';
import { createAccountContactChangeHandlers } from './accountContactChange';
import * as profileEdit from './profileEdit';
import { uploadPublicAsset } from './ossPublicUpload';
import { toSdrAvatarImage } from './hdrAvatarToSdr';
import { removeRefs as removeMediaRefs } from './cindy-media/ledger';
import {
  installWebviewHardener,
  setLoginCaptchaOriginResolver,
  setRsbPopupHostResolver,
  setRsbPopupOpenerReportSubscriber,
  setRsbPopupOpenerResolver,
} from './webview-security';
import { configureRsbBrowserWebAuthn } from './rsb-browser-webauthn.js';
import {
  installSelectionContextMenu,
  setSelectionContextMenuLocale,
} from './selection-context-menu.js';
import { installContentSecurityPolicy, parseOrigin } from './security/csp';
import {
  getRsbBrowserBridge,
  registerRsbBrowserBridgeIpc,
  registerTabOpResultHandler,
} from './rsb-browser-bridge';
import {
  getRsbNativePopupOwnerWebContents,
  hasActiveRsbNativePopupSurfaces,
  registerRsbNativePopupSurfaceIpc,
} from './rsb-browser-bridge/native-popup-surfaces.js';
import { disposeAndroidAdb } from './mcp-integrations/android.js';
import { shutdownCodexEnvironment } from './mcp-integrations/codexEnvironment.desktop.js';
import { countLiveBridgeMcpSessions } from './mcp-integrations/codexHttpBridge.desktop.js';
import {
  invalidatePiEnvironment,
  shutdownPiEnvironment,
} from './mcp-integrations/piEnvironment.desktop.js';
import { fetchRemoteMediaImageBytes, openRemoteMediaForSave } from './device-link/remoteMediaProtocol';
import { saveMediaStream } from './mediaSaveStream';
import * as imageCacheStore from './imageCacheStore.desktop';
import { readCachedImage, readPreviewSize } from './cindy-media/readCachedImage';
import { forwardAttachment, isAttachmentTransfer } from './cindy-media/attachmentTransferCore.js';
import { captureSessionImageOwner, forwardSessionImage } from './cindy-media/sessionImageClient.js';
import { openNoFollowLocalSaveSource, registerLightboxMediaIpc } from './lightboxMediaIpc';
import { collectStreamWithLimit, REMOTE_IMAGE_MAX_BYTES } from './lightboxMediaActions';
import { createChatAttachmentSaveHandler } from './chatAttachmentSave';
import { createChatAttachmentStageHandler } from './chatAttachmentStage';
import {
  cleanupOwnedUnpersistedStagedChatAttachments,
  getChatAttachmentCacheRoot,
  getChatAttachmentOwnerCacheRoot,
  getChatFileRevealCacheRoots,
  getRemoteFileCacheRoot,
  stageLocalFileToCache,
} from './file-browser/remote-file-cache';
import { sweepLegacyDialogueWorkingDirs } from './localDb/dialogueWorkdirSelfHeal';
import { BRAND_IDENTITY, legacyDialogueUserDataDirNames } from '@cindy/maker-shared/brand-identity';
import * as videoCacheStore from './videoCacheStore';
import { registerImageProtocolHandler } from './imageProtocol';
import { registerVideoProtocolHandler } from './videoProtocol';
import { registerModelProtocolHandler } from './modelProtocol';
import {
  registerCindyMediaProtocolHandler,
} from './cindy-media/cindyMediaProtocol';
import * as cindyMediaBlobStore from './cindy-media/blobStore.desktop';
import * as cindyChatAttachments from './cindy-media/chatAttachments';
import { getFixedDirectoryStats, openOrCreateFixedDirectory } from './cindy-media/fixedDirectory';
import { openMakeSourceDirectory, openMakeToolsDirectory } from './cindy-make/toolsDirectory';
import {
  cancelCindySourcePreparation,
  makeSourceRoot,
  readCurrentCindySourceStatus,
  subscribeCindySourceStatus,
} from './cindy-make/sourcePreparation.js';
import { broadcastCindyMakeSourceStatus } from './cindy-make/sourceStatusBroadcast.js';
import { broadcastCindyMakeHistoryChanged } from './cindy-make/historyBroadcast.js';
import { cindyMakeManager } from './cindy-make/manager.js';
import { broadcastCindyMakeState } from './cindy-make/stateBroadcast.js';
import {
  createMakeToolchainEnvironment,
  resolveMakeToolEnvironment,
} from './cindy-make/toolchainEnvironment.js';
import {
  CINDY_MAKE_RUN_ID_PATTERN,
  isCindyMakeManagedWorktreePath,
} from './cindy-make/sourcePaths.js';
import { prepareCindyMakeWorkspace } from './cindy-make/taskWorkspace.js';
import { restoreCindyMakeTaskState, startCindyMakeTask, configureCindyMakeEditingGuard } from './cindy-make/taskRuntime.js';
import { registerMakeRemoteResources } from './cindy-make/remoteRuntime.js';
import {
  configureCindyMakeTaskManagement,
  manageCindyMakeTask,
  refreshCindyMakeTaskIntegration,
} from './cindy-make/taskManagement.js';
import {
  actCindyMakeTest,
  cindyMakeTestController,
  configureCindyMakeTestRuntime,
} from './cindy-make/testRuntime.js';
import {
  actCindyVersion,
  configureCindyVersions,
  getCindyVersions,
} from './cindy-make/versionService.js';
import {
  deliverCindyVersionOpenEvents,
  finishCindyVersionStartup,
  isCindyVersionLaunchPending,
  isCindyVersionSwitching,
  watchCindyVersionStartupResult,
} from './cindy-make/versionStartup.js';
import {
  getCindyVersionLockScope,
  isCindyPersonalRuntime,
} from './cindy-make/versionRuntimeIdentity.js';
import { isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import { enrollDesktopOutboxRootOnLockAcquired } from './cindy-media/outboxEnrollmentCore.js';
import { describeErrorChain } from './utils/errorChain.js';
import { clearLegacyImagesFromWindow, createStorageIpcHandlers } from './cindy-media/storageIpc';
import { registerLocalAgentConfirmationIpc, cancelLocalAgentConfirmations } from './local-agent/confirmation.js';
import {
  confirmInWindow,
  isMainConfirmationHostWindow,
  onMainConfirmationHostReady,
  registerMainConfirmationIpc,
  showNoticeInWindow,
} from './mainConfirmation.js';
import { registerUnsentWorkIpc } from './unsentWorkQuery.js';
import { disposeLocalAgentHost, localAgentConnections, localAgentDeveloperConnection, revokeLocalAgentConnections, setLocalAgentCreateVisibleSessions } from './local-agent/service.js';
import { clearLocalEntries, remoteMediaMemoryCounters } from './device-link/remoteMediaCacheStore';
import {
  collectDatabaseSizeWarningStatus,
  type DatabaseSizeWarningStatus,
} from './database-size-warning-status';
import {
  draftProtectionRevision,
  getAllRegisteredDraftUrls,
  reportDraftUrls as registerWindowDraftUrls,
} from './cindy-media/draftUrlRegistry';
import { getDesktopComposerDraft, getDesktopProtectedComposerMediaUrlsSync } from './maker-ipc/composerDraftSync';
import { loadAllQueueSnapshotPayloads } from './localDb/agentInputQueueSnapshots';
import {
  registerRemoteMediaProtocolHandler,
} from './device-link/remoteMediaProtocol';
import { registerLocalFileProtocolHandler } from './localFileProtocol';
import { networkFileKeyArguments } from './networkFileKey';
import { formatRendererConsoleMessage } from './rendererConsoleMessage';
import { registerAudioFileProtocolHandler } from './audioFileProtocol';
import {
  buildSystemPathBlocklist,
  getSensitiveMediaBlocklist,
  isPathAllowedAgainst,
} from './filePathPolicy';
import { resolveExistingLocalPathWithPercentFallback } from './percentEncodedPathCore.js';
import { readFileThumbnail } from './fileThumbnail';
import { createOpenWithHandlers, decodeRegOutput, parseChcpCodepage } from './openWithApps';
import {
  openTaskDirectoryInEditor,
  resolveChatFileForReveal,
  resolveLocalCindyPackageForOpen,
  resolveLocalOriginalForPluginOpen,
  resolveShellOpenPathTarget,
} from './shellOpenPath';
import { isCindyPackageFilePath } from '../shared/cindyFile';
import { posixDrivePathToWin32 } from '../shared/pathText';
import { handleOpenFileInBrowser } from './openFileInBrowser';
import { revealRemoteProgramCopy } from './remoteProgramCopy';
import { createWindowsFileUrlOpener } from './windowsFileUrlOpener';
import { createDesktopReadyInitializer, showStartupErrorBox } from './desktopStartupLifecycle.js';
import { isUnattendedCloudGuest } from './unattendedCloudGuest.js';
import { ensureCloudKeepalive } from './cloudKeepalive.js';
import { fetchReleaseNotes, fetchReleaseNotesIndex } from './releaseNotesService';
import { resolveWorkspacePathCached, resolveWorkspacePathBatchCached } from './pathResolver';
import { registerLocalDbIpc } from './localDb/ipc/registerAll';
import { pickHostGrokBotExport } from './bot-import/registration.js';
import { requestWindowLocalMode, type LocalModeHost } from './host-window-adapters/m8LocalModeRequest.js';
import './localDb/orcaTeamStore.desktop.js';
import {
  claimProxiedChannels,
  createHostClient,
  createHostGhostComposerRead,
  installUnsupportedMakerFallbacks,
  HOST_CLIENT_CAPABILITIES,
  createHostRelaunchActivityClientDelegate,
  registerHostDelegatedIpc,
  registerHostDelegatedSync,
  forwardScheduleEvent,
  announceHostWindowKey,
  resolveHostDelegation,
  startHostEventBridge,
  type HostClient,
  type HostDelegationConfig,
  type HostDelegatedIpcDeps,
  type HostDelegatedSyncHandle,
} from './host-delegation';
import { requestHostLocalDbEnsureReady, type HostGuestAdoptionProgress, type HostLocalDbEnsureResult } from './hostGuestAdoptionClientCore.js';
import { hostClientUiCapabilities } from '../shared/hostRemoteTargets.js';
import { deliverHostPluginPush, deliverHostSkillhubRefresh, deliverHostPreferencePush, isHostActiveOwnerPush, isHostPreferencePush } from './hostPluginPushDelivery.js';
import { deliverCompanionWallpaperHostPush } from './companionWallpaperCommandsCore.js';
import { COMPANION_WALLPAPERS_CHANGED_CHANNEL } from '../shared/companionWallpapers.js';
import type { InstallResult } from './skillhub/installService.js';
import { createNativeInstallProgress } from './skillhub/nativeInstallProgress.js';
import { configureProjectionBoundaryOwnerCommit } from './authBoundaryQuarantine';
import { SKILLHUB_LOCAL_STATE_CHANGED, SKILLHUB_PUBLISH_PROGRESS } from '@cindy/maker-shared/host-channel-contract';
import { runOwnerLocationPicker } from './owner-location-picker.js';
import { openManagementAuthorization } from './host-settings/managementAuthorization.js';
import { REGIONAL_PUSH_CHANNELS, WECHAT_AUTHORIZATION_PUSH_CHANNEL } from './im/regionalPushDelivery.js';
import { createFeishuRegistrationPushDelivery, isDocumentScopedImPushChannel } from './im/feishuRegistrationPushDelivery.js';
import { createHostWechatAuthorizationDelivery } from './im/hostWechatAuthorization.js';
import { assertTrustedOfficialActionSender, openHostOfficialProviderAction } from './im/hostOfficialActionOpen.js';
import { openHostOfficialAuthorization } from './im/hostOfficialAuthorizationOpen.js';
import { HOOK_AUTHORIZATION_OPEN_CHANNEL } from '../shared/hookControlIpc.js';
import { regionalClientGate } from './im/regionalClientHandoff.js';
import { createDesktopRegionalClientCoordinator, isRegionalClientCall } from './im/regionalClientProduction.js';
import { createRegionalClientKeeper } from './im/regionalClientKeeperCore.js';
import { attachConsentWriter, invokeHostConsent } from './analyticsSettingsService.js';
import { isConsentChannel } from './privacyConsentCore.js';
import { createHostWindowRoles, nativeWindowPublicKey, type CaptureTrafficWindowInput } from './hostWindowRoleCore.js';
import { createHostPluginConfirmationsBridge } from './host-window-adapters/hostPluginConfirmationsCore.js';
import { HOST_PLUGIN_UI_ALIAS, createHostPluginUiWindowRelay } from './host-window-adapters/hostPluginUiWindowCore.js';
import { createHostPluginWindowOpenRelay } from './host-window-adapters/hostPluginWindowOpenCore.js';
import { createHostPluginPickDialog } from './host-window-adapters/hostPluginPickDialogCore.js';
import { createHostPluginTaskFocus } from './host-window-adapters/hostPluginTaskFocusCore.js';
import { createHostIpcProxy, registerHostIpcProxies, type HostIpcProxy } from './host-ipc-proxy';
import { openGithubSignIn } from './git-context/githubSetupIpc.js';
import { createSetupHostApplyPort } from './setup-migration/setupHostApplyPort';
import { createHostSetupSkillPorts } from './setup-migration/setupHostSkillPortsCore';
import { installSetupHostApply } from './setup-migration/setupWindowCore';
import { createHostGitWatchClient } from './host-git-watch';
import { createPinnedCardModeRelay, SET_PINNED_CARD_SUMMARIES_CHANNEL } from './hostPinnedCardModeRelay.js';
import type { IpcHandlerRegistry } from './maker-ipc/ipcHandlerRegistry.js';
import { createIpcChannelUsage, registeredIpcChannels, tapIpcChannelUsage } from './ipcChannelUsage';
import { registerHostTerminalLifecycle, registerHostTerminalClient } from './terminal/hostTerminalClient.js';
import { hasRecentWorkdir, listRecentWorkdirs } from './localDb/ipc/recentWorkdirs';
import { getActiveCatalog } from './maker-host/active-catalog';
import { resolveSessionContextWindow } from '../shared/sessionContextWindow';
import { resumeDeletedPiSubagentCleanup, setStartupAutoResumeCoveredReader, setStartupAutoResumeSummaryReader, setWorktreePathInDb } from './localDb/ipc/sessions';
import { setHostAutoContinuePendingRegistry } from './localDb/sessionInterruptionBoot';
import {
  didMigrateLegacyDataForUser,
  registerLegacyMigrationIpc,
  runLegacyUserDataMigrationForUser,
} from './legacyUserDataMigration';
import {
  adoptLocalProfileDatabase,
  createProductionLocalProfileDataMigrationDeps,
  inspectPassiveLocalProfileAdoption,
} from './localProfileDataMigration';
import { resolveGuestAdoptionBeforeEnsure, setGuestAdoptionOwnerDbProbe } from './guestAdoption';
import { acquireWindowsPackagedInstanceBarrier } from './windowsPackagedInstanceBarrier';
import { openSystemPreview } from './file-browser/system-preview';
import { registerFsBrowseIpc } from './fsBrowse/ipc';
import {
  ensureReady as localDbEnsureReady,
  getRawDb as localDbGetRawDb,
  closeDb as localDbCloseDb,
  getCurrentDbPath as localDbGetCurrentDbPath,
  getCurrentUserId as localDbGetCurrentUserId,
  markRuntimeDbCorrupt as localDbMarkRuntimeDbCorrupt,
  getDbPathForUser,
} from './localDb/index';
import { notifyRuntimeDbCorruption } from './localDb/fatalDetailsClipboard';
import { createDbClient, createInprocDbClient } from './localDb/client/DbClient';
import { createLifecycleDbClientManager } from './localDb/client/lifecycleDbClient';
import { deliverPendingAgentAppUpdateResult } from './agent-app-update/index';
import {
  clearCurrentDbClient,
  getCurrentDbClientUserId,
  getDbClient,
  setCurrentDbClient,
} from './localDb/client/current';
import {
  readDatabaseSizeWarningSettingsState,
  parseDatabaseSizeWarningSettingsPatch,
  writeDatabaseSizeWarningSettings,
  resetDatabaseSizeWarningSettings,
  DEFAULT_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
  getDatabaseSizeWarningSettingsFilePath,
} from './database-size-warning-settings';
import { createDatabaseSizeWarningSettingsWatcher } from './database-size-warning-settings-watcher.js';
import { registerHostSettingsIpc } from './host-settings/ipc.js';
import { markCloudLoginWindow } from './cloud-settings-client/login-window-registry.js';
import { cloudInstancesEnabled, cloudWindowArguments } from './cloud-settings-client/enabled.js';
import { cloudLoginWindowLifecycle, registerCloudSettingsClientIpc } from './cloud-settings-client/runtime.js';
import {
  createHostCloudLoginRuntimeHooks,
  invokeHostCloudLoginWindow,
  isHostCloudLoginChannel,
} from './host-window-adapters/cloudLoginWindow.desktop.js';
import { runDbSlimmingScanInWorker } from './localDb/dbSlimmingWorkerClient';
import { createDbMaintenanceCommands } from './localDb/ipc/maintenance';
import {
  registerAttachedMaintenancePickerGuard,
  registerAttachedMaintenanceWriteGuard,
} from './localDb/maintenanceAttachedGuard.js';
import {
  createDialogueWorkspaceHandlers,
  checkDialogueDirectoryWritable,
  customDialogueWorkspaceRoot,
} from './dialogue-workspace-ipc.js';
import {
  readDialogueWorkspaceSettings,
  writeDialogueWorkspaceDirectory,
} from './dialogue-workspace-settings.js';
import {
  checkBuddyWorkspaceDirectoryWritable,
  customBuddyWorkspaceRoot,
  readBuddyWorkspaceSettings,
  writeBuddyWorkspaceDirectory,
} from './buddy-workspace-settings.js';
import { writeDbSlimmingDevRelaunchSignal } from './localDb/devDbSlimmingRelaunch';
import {
  getDbSlimmingStartupProgress,
  subscribeDbSlimmingStartupProgress,
} from './localDb/dbSlimmingStartupState';
import {
  getDbMigrationStartupProgress,
  subscribeDbMigrationStartupProgress,
} from './localDb/dbMigrationStartupState';
import { DB_SLIMMING_STARTUP_PROGRESS_CHANGED_CHANNEL } from '../shared/localDbMaintenance';
import { DB_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL } from '../shared/localDbMigration';
import { WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL } from '../shared/workspaceMigration';
import { createWorkspaceMigrationCommands } from './workspace-migration/ipc';
import {
  subscribeWorkspaceMigrationStartupProgress,
} from './workspace-migration/startupState';
import { companionHomes, isCompanionShadowed } from './companion-cloud/homes';
import { botProfiles } from './localDb/schema';
import { eq } from 'drizzle-orm';
import {
  resolveBetterSqliteModuleEntry,
  resolveBetterSqliteNativeBinding,
} from './localDb/betterSqliteFactory';
import {
  beginSessionTurnEndedSuppression,
  freezeSessionActiveTurnMarkers,
} from './localDb/sessionActiveTurn';
import { configureMigrationRuntime } from './localDb/migrationRuntime';
import {
  configureBetaRecovery, isBetaRecoveryAvailable, launchStartupBetaRecovery, registerBetaRecovery,
} from './betaRecovery';
import { configureLocalDbHostUi, localDbHostUi } from './localDb/hostUi';
import { configureUiText } from './uiText';
import { runPendingDbSlimmingAtStartup } from './localDb/dbSlimmingStartup';
import { shouldShowNativeFatalDialog } from './localDb/fatalDialogPolicy';
import { loadSqliteVec } from './localDb/sqliteVecLoader';
import { getDrizzleDir, resolveDesktopDrizzleDir } from './localDb/migrate';
import {
  configureSqliteVecExtPath,
  resolveDesktopSqliteVecExtPath,
  resolveSqliteVecExtPath,
} from './localDb/sqliteVecLoader';
import {
  startEmbeddingHost,
  stopEmbeddingHost,
  stopEmbeddingHostIfNoPluginVectorConsumer,
  isEmbeddingHostStarted,
  getEmbeddingService,
  isPluginVectorConsumerActive,
  registerEmbeddingHostLazyStart,
  setEmbeddingSourceSuspended,
  type EmbeddingService,
} from './embedding-host';
import { readClaudeApiKey } from './maker-host/auth-adapters';
import { outboundFetch } from './maker-host/outbound-fetch.desktop';
import { registerDevEmbeddingIpc } from './ipc/dev/embedding';
import {
  acquirePiSubagentLaunchFence,
  clearStalePiSubagentLaunchFence,
  hasActivePiSubagentRuns,
  hasActivePiSubagentRunsSync,
  stopAllPiSubagentRunsForExit,
} from '@cindy/maker-core/pi-subagent-runs';

import { onQuit, installQuitHandler, trackMainWindow } from './lifecycle';
import { handOffCompletedUnread } from './agent-island/completedUnreadHandoff.js';
import { getPreviousRunReports, initStartupDiagnostics, noteSystemResume, noteSystemSuspend } from './startup-diagnostics';
import { createEventLoopLagMonitor } from './diagnostics/eventLoopLagMonitorCore';
import { runSingleInstanceStartupGate } from './singleInstanceStartupGate';
import { isRunningUnderArm64Translation } from './arm64Translation';
import { createStartupGateStallReporter } from './startupGateStallReport';
import { STARTUP_GATE_STALL_CHANNEL } from '../shared/startupGateStall';
import {
  installPowerEventDiagnostics,
  installWindowResponsivenessDiagnostics,
} from './powerWakeDiagnostics';
import { onPowerMonitorEvent } from './powerMonitorHub.js';
import { observeSendDiagnostic, sendDiagnosticPowerContext } from './remote-agent/sendDiagnostics.js';
import { getPowerSleepTime, installSleepAware, REMOTE_AGENT_WAKE_GATE, resolveSleepAwareMode, subscribeSleepState } from './sleepAware.js';
import {
  broadcastVoiceInputPowerState,
  installVoiceInputPowerRelease,
} from './voice-input/powerReleaseNotifier';
import { reapClaudeOrphansSync, reapHistoricalClaudeOrphans } from './claude-orphan-reaper';
import { reapCodexToolTreesSync } from './codex-tool-tree-reaper';
import { registerEngineRootMarkers } from './agent-process-priority';
import { startDesktopAgentProcessPriorityWatcher } from './agent-process-priority.desktop.js';
import {
  listRegisteredLocalAgentProcesses,
  listDetachedCommandGroups,
  listTaskExecutorProcesses,
  resolveAgentProcessRegistration,
  type RegisteredLocalAgentProcess,
} from './process-monitor/codex-process-registry.js';
import { registerProcessMonitorIpc } from './process-monitor/ipc.js';
import { readMainHeapSamplingFlag, startMainHeapSampling } from './process-monitor/heap-sampling.js';
import { readMainRegexpDiagnosticsFlag, startMainRegexpDiagnostics } from './process-monitor/regexp-diagnostics.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { createEventLoopDelayCounters, startMemoryLog } from './process-monitor/memory-log.js';
import {
  formatMainWindowMemorySample,
  registerMainWindowMemorySampleIpc,
} from './process-monitor/main-window-memory.js';
import { disposeWindowsProcessScanWorkers } from './process-monitor/windowsProcessScanWorkerClient.js';
import {
  initAppBadgeService,
  clearAllSessionAttention,
  clearLinuxAttentionFlash,
  refreshWindowsAppBadge,
} from './appBadgeService';
import { dismissReadCompletions, initNotificationService, showDeviceSessionDesktopEvent, showPrivacyScreenNotification, showSettingsNotification } from './notificationService';
import {
  configureSessionNotificationPreviewHostReader,
  type HostNotificationBotSnapshot,
  type HostNotificationMessageSnapshot,
  type HostNotificationSessionSnapshot,
} from './localDb/sessionNotificationPreview.js';
import { initWecomGroupNotificationIpc } from './wecomGroupNotification';
import { getAgentIslandService, initAgentIslandService } from './agent-island/service.js';
import { startAgentIslandQuota } from './agent-island/quota.js';
import { setCompanionAvatarResolver } from './agent-island/companionIdentity.js';
import { companionAvatarCache } from './companion-cloud/avatarCacheHost.js';
import { attachWorkLouderCodexWindowReveal } from './worklouder-codex/index.js';
import {
  disposeInputDevices,
  resumeInputDeviceTaskSlots,
  startInputDeviceRuntime,
  startInputDevices,
  suspendInputDeviceTaskSlots,
  updateInputDeviceSessionActivity,
} from './input-devices/index.js';
import {
  isAppContentWindow,
  isFocusedAppContentWindow,
  markAppContentWindow,
} from './windowFocusClassifier.js';
import { guardAppWindowNavigation, openExternalLink } from './security/appWindowNavigation.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererEvent,
  isTrustedAppRendererWindow,
  isTrustedCindyRendererWindow,
  isTrustedTopLevelCindyRendererEvent,
} from './security/trustedAppRenderer.js';

import { isIpcError } from '../shared/ipc-errors';
import { readFileBytesForPreview } from './fileReadBytes.js';
import { readDocxPreview } from './docxPreview.js';
import { readSpreadsheetPreview } from './spreadsheetPreview.js';
import {
  READ_DOCX_PREVIEW_CHANNEL,
  type DocxPreviewData,
  type ReadDocxPreviewParams,
} from '../shared/docxPreview.js';
import {
  READ_SPREADSHEET_PREVIEW_CHANNEL,
  type ReadSpreadsheetPreviewParams,
  type SpreadsheetPreviewData,
} from '../shared/spreadsheetPreview.js';
import { copyPngToClipboard, readImageFromClipboard } from './pngClipboard.js';
import {
  COPY_PNG_TO_CLIPBOARD_CHANNEL,
  READ_IMAGE_FROM_CLIPBOARD_CHANNEL,
} from '../shared/pngClipboard.js';
import { copyTextToClipboard } from './textClipboard.js';
import {
  copyFileToClipboardLinux,
  copyFileToClipboardMacOS,
  copyFileToClipboardWindows,
} from './fileClipboard.js';
import { COPY_TEXT_TO_CLIPBOARD_CHANNEL } from '../shared/textClipboard.js';
import {
  readLinuxClipboardSnapshot,
  supportsHyprlandClipboard,
  writeLinuxClipboard,
} from './remote-desktop/linuxClipboardNative';
import { initHeartbeatService } from './heartbeatService';
import { markStartupMilestone } from './startupTimeline';
import { launchUnattendedAssistant } from './unattendedAssistant.js';
import { usesDefaultDesktop } from './unattendedHostCore.js';
import { getInstanceConfig } from './instance-runtime/config.js';
import { instanceAuthReady, instanceLoginRequired, instanceLoginRecovered } from './instance-runtime/host.js';
import { startAuthRecoveryControl } from './instance-runtime/auth-recovery.js';
import { instanceLoginRecoveryHandlers } from './instance-runtime/login-recovery.js';
import { startInstanceStatus } from './instance-runtime/status.js';
import { registerCloudProviderSettings, registerRemoteDeviceSettings } from './instance-runtime/providerSettingsRegistration.js';
import { publishedPluginOauthIdentity } from './plugin-oauth/runtime.js';
import { startCloudSettingsSnapshotPublisher } from './host-settings/snapshotRuntime.js';
import { startCloudSettingsWebTransport } from './host-settings/webRuntime.js';
import { runDeviceLinkInvokeContext } from './device-link/invoke-context.js';
import { loadDesktopIceServers, loadDesktopVideoIceConfig } from './remote-desktop/iceConfig.js';

let instanceBinariesReady = false;
import {
  isLinuxAwayCoverUp,
  registerRemoteDesktopIpc,
  setHostRemoteDesktopService,
  showMacStandbyPermissions,
  syncControlledOverlay,
  requestRemoteDesktop,
  setAwayCaptureExcludedWindows,
  startLinuxAwayCover,
} from './remote-desktop';
import { registerAiVirtualDisplayIpc } from './ai-virtual-display';
import { registerLocalNetworkIpc } from './local-network/index.js';
import { resolveAwayGuardCover } from './awayGuardImage';
import { isAwayCoverUp, registerAwayGuardIpc, startAwayGuard } from './remote-desktop/awayGuardService';
import { DisplayDemand } from './remote-desktop/displayDemand';
import {
  autoUpdateComputerDriver,
  hasActiveComputerDriverOperations,
  isDesktopScreenLocked,
  seedDesktopScreenLocked,
  msSinceForeignDesktopInput,
  setPhysicalInputShielded,
} from './mcp-integrations/computer.desktop.js';
import { startComputerDriverAutoUpdate } from './mcp-integrations/computerDriverAutoUpdate.js';
import { isComputerPermissionGuideActive } from './computer-permission-guide/window.js';
import {
  beginComputerDriverMaintenance,
  countActiveComputerDriverMaintenance,
  hasActiveComputerDriverMaintenance,
  isComputerDriverMaintenancePaused,
} from './host-platform/computer-maintenance-lease.js';
import * as usageReporting from './product-token-usage/reporting.js';
import { invokeAnalyticsPreference, initAnalyticsSettingsService, noteAuthColdStartState, onAnalyticsPermissionChange } from './analyticsSettingsService';
import { initCrashDiagnosisService } from './crash-diagnosis';
import {
  initLogUploadService,
  initStructuredDiagnosticsService,
  noteStructuredDiagnosticsAuthSettled,
  scheduleStartupBackfill,
} from './log-upload';
import { initPerformanceTraceService } from './performance-trace';
import { createOpenLogsMenuItem, openLogsDirectory, openSubagentRunsDirectory } from './logSupport';
import { sidebarWindowExpansion } from './sidebarWindowExpansion';
import { registerSidebarWindowExpansionIpc } from './sidebarWindowExpansionIpc';
import { registerWindowMaximizedStateIpc } from './windowMaximizedStateIpc';
import { WindowManualDragController } from './windowManualDrag';
import { registerWindowManualDragIpc } from './windowManualDragIpc';
import { loadPackagedWindowsShellNative, loadWindowsTaskbarNative } from './windowsTaskbarNative';
import { createWindowsDeepLinkHandoff, deepLinkRequestData } from './windowsDeepLinkHandoff';
import { setWindowsWindowDarkMode } from './windowsWindowDarkMode';
import { pickSessionShareDirectory } from './session-share/sessionShareWindowCore.js';
import {
  consumeWritableDirectoryPickerGrants,
  issueWritableDirectoryPickerGrant,
  WritableDirectoryPickerGrantError,
} from './maker-ipc/writableDirectoryPickerGrant.js';
import {
  authorizeRecentWritablePick,
  captureClientWritablePick,
  recordClientWritablePick,
  type ClientPickerWindow,
} from './maker-ipc/clientWritableDirectoryPickCore.js';
import { inspectProjectFolder } from './projectCreation.js';
import { projectDirectoryGrantScope } from './projectInfoAuthorization.js';
import { abortAllProjectImports, hasActiveProjectImports } from './projectImportCore.js';
import { configureProjectDirectoryProbe } from './projectDirectoryValidation.js';
import {
  initDeviceLinkService,
  buildDesktopRemoteDaemonEdgeConfig,
  getDeviceLinkStatus,
  getDeviceLinkConnectionIssue,
  setDeviceLinkDelegatedToDaemon,
  updateRemoteDaemonEdgeState,
  handleDaemonInboundLinkAccepted,
  handleDaemonInboundLinkClosed,
  handleDaemonPeerPresence,
  handleDaemonRemotePush,
  handleDaemonRemoteLinkClose,
  rejoinThisDevice,
  restartDeviceLinkForRelayChange,
  isSharedTaskAvailable,
  isSharedTaskRelayOnline,
  waitForSharedTaskRelay,
  releaseDeviceLinkOwnershipBeforeLogout,
  handleDeviceLinkSystemResume,
  onDeviceLinkConnectivitySignal,
  handleDeviceLinkSystemSuspend,
  installDeviceLinkUserActiveReconnect,
  getControllerName,
  hasDirectDesktopFilePath,
  notifyRemoteDesktopEnabledChanged,
  notifyRemoteDesktopSessionChanged,
  onRemotePushChannel,
  onRemoteVoiceCallEvent,
  remoteBackgroundInvoke,
  remoteInvoke,
  revokeFromRemoteDesktop,
} from './device-link';
import { findReceivedShare, getReceivedShares, wakeReceivedShareRefresh } from './device-link/providerShareGuest.js';
import { getPeerAccessRevision, isAccessRevokedByPeer, getSelfDeviceId, getPeerControlState, hasOfflineDirectPath } from './device-link/index.js';
import { observeDesktopDeviceControl, onDeviceLinkSettingChanged, readDeviceLinkSettings, writeDeviceLinkSetting } from './device-link/settings-store.desktop.js';
import { createDesktopSettingsObservationSource } from './device-link/settingsObservationSourceCore.js';
import { agentNetIdentityRefused, agentNetReenrollmentApprovalRequired, agentNetSelectionKey } from './device-link/agentNetRuntime.js';
import { createDesktopTurnProvisioner } from './remote-daemon-bridge/desktopTurn.js';
import { consumeDesktopStop, startDesktopStandby } from './remote-daemon-bridge/standby.js';
import {
  ensureAndAttachIndependentRemoteDaemon,
  isIndependentRemoteDaemonOptIn,
  isRemoteDesktopDelegatedToDaemon,
  registerActiveViewerTargetProvider,
  restoreViewerResumeAfterUpgrade,
} from './remote-daemon-bridge/index.desktop.js';
import { createViewerUpgradeResumeAttempt } from './remote-daemon-bridge/viewerUpgradeResume.js';
import { configureSharedImageAccess } from './cindy-media/sharedImageCatalog.js';
import { configureRemoteDecisionsAccess, type RemoteDecisionsAccess } from './cindy-evaluate/remoteDecisions.js';
import { configureRemoteUtilityTextAccess } from './utility-model/remoteUtilityText.js';
import { createProviderShareDesktopCutover } from './host-window-adapters/providerShareCutover.desktop.js';
import { createProviderGroupDesktopCutover } from './provider-group/providerGroupCutover.desktop.js';
import { listWorkerAgentLocations } from './maker-ipc/workerAgentLocations.js';
import { closeSharedTasksBeforeLogout } from './device-link/sharedTaskRuntime.js';
import { closeSharedTasksBeforeAccountHandover } from './device-link/sharedTaskAccountBoundary.js';
import { registerSharedTaskIpc } from './device-link/sharedTaskIpc.js';
import { registerProviderShareIpc } from './device-link/providerShareRuntime.js';
import { agentNetSwitchRemoteHandler, registerSelfHostedRelayIpc, setLocalPeerAppUpdateHandler } from './device-link/selfHostedRelayRuntime.js';
import { selfHostedRelayHostControls, superviseSelfHostedRelayHost } from './device-link/selfHostedRelayHostRoute.js';
import { getDesktopPeerAppUpdateHandler } from './device-link/peerAppUpdate.desktop.js';
import { registerProviderGroupIpc } from './provider-group/ipc.js';
import { registerSubscriptionAccountsIpc } from './subscription-accounts/ipc.js';
import { startUpgradeSplitRepair } from './subscription-accounts/upgradeSplitRepair.desktop.js';
import { acquireSubscriptionAccount, attachDefaultSubscriptionPool, disconnectSubscriptionPool, hasCreatedOpenAiImageAuth, readSubscriptionAccountReserveHold } from './subscription-accounts/runtime.js';
import { resolveSubscriptionPoolProvider } from './subscription-accounts/placement.js';
import { registerProviderGroupRemoteHandler } from './provider-group/remoteRegistration.js';
import { providerGroupReshare, registerProviderGroupReshare } from './provider-group/reshareRuntime.js';
import {
  dispatchDaemonBusinessInvoke,
  sameAccountCapabilities,
  getUpdateRelaunchControllers,
  hasInFlightRemoteInvokes,
  setHistoryToolNameReader,
  setRemoteDesktopDelegatedCheck,
  setUsageWidgetSnapshotReader,
  publishHostTaskActivity,
  pushSessionActivityToController,
  setSessionsSubscribedListener,
  setAgentNetSwitchRemoteHandler,
  setPeerAppUpdateRemoteHandler,
  getCloudPrivateInvokeHandler,
  getProviderGroupRemoteHandler,
} from './device-link/dispatch.desktop';
import {
  registerDeviceLinkIpc,
  defaultDeps as deviceLinkIpcDeps,
  handleInvoke as deviceLinkHandleInvoke,
  setMirrorCacheReadGate,
  registerMirrorCacheDeviceClearListener,
} from './device-link/ipc';
import { setProjectIconCacheResolver } from './localDb/ipc/projectAliases';
import { getMirrorCache, MirrorCachePurgeError } from './device-link/mirrorCacheStore';
import { remotePluginIconCache } from './device-link/remotePluginIconCache';
import { projectIconCache } from './projectIconCacheHost';
import { getOfflineInboxIntentStore } from './device-link/offlineInboxIntentStore';
import { drainPurgeQueue, enqueuePurge } from './device-link/mirrorCachePurgeQueue';
import { assertCaptureHealthy, dispatchLocalInvoke } from './device-link/invoke-registry';
import { registerSettingsNavigationIpc } from './settingsNavigationIpc';
import { registerRemoteResourcesIpc } from './device-link/remoteResourcesIpc';
import {
  registerWorktreeIpc,
  runIdleWorktreeAutoCleanupIfEnabled,
  configureWorktreeStoreDbSync,
  WorktreeManager,
  WorktreePool,
  reconcilePendingSafeDirectoryCleanups,
  startMultiboxAutoUpdate,
  stopMultiboxAutoUpdate,
  worktreeStore,
} from './worktree';
import { reconcileSavepointRefsForDeletedSessions } from './git-snapshot/savepointCleanup';
import {
  disposeGitContext,
  readCachedPrMergedAt,
  readPrMergedAt,
  refreshSchedulePr,
  registerGitContextIpc,
} from './git-context';
import { registerGitReviewDeviceOp, registerGitReviewIpc } from './git-review';
import { createHostClientOpenFile } from './git-review/hostClientOpenFile.js';
import { registerProjectOrderIpc } from './projectOrderStore';
import { broadcastSidebarSettingsFromFile, registerSidebarSettingsIpc, loadSidebarSettingsSnapshot, setLocalMainViewHidden } from './sidebarSettingsStore';
import { registerTaskManagementIpc } from './task-management/ipc.desktop.js';
import { registerAgentPowerNotice } from './resource-governor/ipc.desktop.js';
import { setLagSource } from './resource-governor/index.js';
import { registerModelVisibilityOwnerClaimIpc } from './maker-host/model-visibility-owner-claim.js';
import { registerRemotePrecreatedWorktreeLedgerIpc } from './remotePrecreatedWorktreeLedger';
import { registerTerminalHandlers } from './maker-ipc/terminal-handlers';
import { registerLocalThemesIpc } from './local-themes/register';
import { disposePathWatchHost } from './path-watch-host/index.js';
import { registerCindyFileIpc } from './cindy-files/register';
import {
  registerRemoteSshIpc,
  registerRemoteSshInstallCommandIpc,
  probeRemoteWorkingDirectory,
  disposeRemoteSshPool,
  startAutoConnectHostsBackground,
  isCcMgrUpgradeInFlight,
} from './remote-ssh';
import {
  registerHookControlIpc,
  registerClientHookControlIpc,
  startHookControlAccount,
  stopHookControlAccount,
  resetHookControlOwnerBoundary,
  disposeHookControl,
} from './hook-control';
import { startAccountIntegrationsAfterOwnerDbReady } from './accountIntegrationStartup';
import { startVideoSettlementRecovery, stopVideoSettlementRecovery, reopenVideoSettlementForSession, gatewayVideoSettlementObserver } from './usage/gatewayVideoSettlementService.js';
import { bindVideoSettlementObserver } from './usage/gatewayVideoSettlementObservation.js';
import { registerSkillhubIpc } from './skillhub/registerIpc';
import { listAllowedSkillhubProjectRoots } from './skillhub/allowedProjectRoots';
import { createDesktopSkillhubMarketService } from './skillhub/marketService.desktop';
import { skillhubAutoSyncService } from './skillhub/autoSyncService';
import { closeIdleDesktopSessionForMove } from './localDb/ipc/sessionWorkingDirMove.desktop.js';
import { rehydrateCloseSuppression } from './maker-host/rehydrateCloseSuppression.js';
import {
  builtInSkillDescriptors,
} from './maker-host/built-in-skills.js';
import { isCindyLearnSkillEnabled, isCindyLearnSkillEnabledForCommandListing } from './skillhub/activationPreferences';
import { setHostClientMode } from './host-client-mode.js';
import {
  desktopClaudeAuthAdapter,
  getMaker as getMakerCore,
  setMakerClientMode,
  getMakerIfReady,
  resetMaker,
  shutdownLspServerPool,
  prepareCodexForAuthModeChange,
  cancelCodexAuthModeChange,
  finalizeCodexAfterAuthModeChange,
  readCodexRuntimeRoute,
  broadcastClaudeAuthStateChanged,
  broadcastCodexAuthStateChanged,
  stopLocalManagedCliRuntime,
  refreshSelectableModelsAndBroadcast,
  broadcastXaiAuthStateChanged,
  refreshProviderAccessAfterAuthChange,
  setProviderAccessRuntimeRefreshListener,
  restartCodexAfterAuthModeChange,
  waitForInitialCustomMcpRefresh,
  registerPiAgentIfAvailable,
  setBotConversationConnectionsReader,
  listSshCodexProviders,
} from './maker-host/index.js';
import { createPiRuntimeRecovery } from './agent-binaries/pi-runtime-recovery.js';
import { createDesktopEngineStartup } from './agent-binaries/desktop-engine-startup.js';
import { createDynamicMaker } from './maker-host/dynamic-maker.js';
import { makerStartupGate } from './maker-host/startup-gate.js';
import { ensureBundledRipgrepReady } from './maker-host/runtime-configs.js';
import {
  ensureActiveCatalogLoaded,
  getDesktopSelectableCatalog,
  refreshCustomProvidersIntoCatalog,
} from './maker-host/createDesktopProviderService.js';
import { isCindyEmbeddingModelAvailable } from './maker-host/provider-access-policy.js';
import { setCustomProviders } from './maker-host/active-catalog.js';
import { clearModelVisibilityMirror } from './maker-host/model-visibility-mirror.js';
import { setClaudeSupportedModelsListener } from '@cindy/maker-core';
import {
  noteAnthropicSdkSupportedModels,
  clearAnthropicDiscoveredModels,
  requestAnthropicModelProbe,
  syncAnthropicModelsWithClaudeLogin,
} from './maker-host/model-discovery/anthropic.js';
import {
  clearXaiDiscoveredModels,
  discardXaiModelsDiskCache,
  refreshXaiModelsFromHttp,
} from './maker-host/model-discovery/xai.js';
import { loadAccountXaiModelsFromDiskCache } from './maker-host/subscription-account-models.js';
import { notifyOpenAiMediaCredentialChanged } from './maker-host/model-discovery/openai-media.js';
import { refreshCustomMcpProviders } from './mcp-integrations/custom-mcp-registry.desktop.js';
import {
  clearXaiRateLimitSnapshot,
  clearXaiSubscriptionUsageSnapshot,
} from './usageBroadcaster.js';
import {
  ensureAnthropicCompatProxyReady,
  disposeAnthropicCompatProxy,
} from './maker-host/anthropic-compat-proxy-host.js';
import {
  onClaudeSessionRouteChange,
  readClaudeSessionRoute,
} from './maker-host/claude-session-route-registry.js';
import {
  disposeCodexProxy,
  getCodexProxyAuthInjectionState,
} from './maker-host/codex-proxy-host.desktop.js';
import {
  disposeBrowserRuntime,
  registerBrowserBackendIpc,
  setAdditionalListHostsAccessorForBackend,
  setBrowserSessionUploadRootResolver,
  setMainWindowAccessorForBackend,
  setEnsureHostForBackend,
  setIsDetachedForBackend,
  setUserBrowserPageControlProvider,
} from './mcp-integrations/browser.desktop.js';
import { setPageControlGhostProvider, setSessionGoalActiveProvider } from './mcp-integrations/ghost.desktop.js';
import { broadcastRsbWindowState, RsbWindowController } from './right-sidebar-window/controller.js';
import { resolveRsbHostContextFromSession } from './right-sidebar-window/resolveHostContext.js';
import { createRightSidebarWindow } from './right-sidebar-window/window.js';
import { registerRsbWindowIpc } from './right-sidebar-window/ipc.js';
import { createPluginScreenRelay } from './remote-desktop-viewer/pluginHostRelayCore.js';
import { createViewerRelay } from './remote-desktop-viewer/hostRelayCore.js';
import { setViewerHostConnected } from './remote-desktop-viewer/credentials.js';
import { createHostStandbyView } from './remote-desktop/hostStandbyCore.js';
import { RemoteDesktopViewerWindows } from './remote-desktop-viewer/windows.js';
import { DeviceTerminalWindows } from './device-terminal-window/windows.js';
import { ResourceUsageWindowController } from './resource-usage-window/controller.js';
import { createResourceUsageWindow } from './resource-usage-window/window.js';
import { registerResourceUsageWindowIpc } from './resource-usage-window/ipc.js';
import { isResourceUsageOpenSender } from './resource-usage-window/open-sender.js';
import { SidebarTabWindowsController } from './sidebar-tab-window/controller.js';
import { resolveWindowBoundsNearPoint } from './windowBounds.js';
import { createSidebarTabWindow } from './sidebar-tab-window/window.js';
import { registerSidebarTabWindowIpc } from './sidebar-tab-window/ipc.js';
import { setRightSidebarTabsChangeBroadcaster } from './localDb/ipc/rightSidebarTabs.desktop.js';
import {
  readRsbWindowSettings,
  resetRsbWindowSettingsForStartup,
  writeRsbWindowSettingsPatch,
} from './right-sidebar-window/settings-store.js';
import {
  anySessionInTurn,
  listInTurnSessionIds,
  applyCodexSpawnConfigChangeWithRestart,
  clearDeferredCodexRestartForOwnerBoundary,
  restoreUsageLimitWaits,
  suspendUsageLimitWaits,
  flushUsageLimitWaits,
  reconcileScheduledUsageLimitWaits,
  resumeStartupQueuedSessionsForCurrentOwner,
  cancelStartupQueuedSessionResumes,
  restoreNetworkRecoveryWaits,
  suspendNetworkRecoveryWaits,
  flushNetworkRecoveryWaits,
  reconcileScheduledNetworkRecoveryWaits,
  snapshotPendingAutoResumesForQuit,
  notifyNetworkRecoveryConnectivityChange,
  notifyNetworkRecoverySleepHeld,
  notifyNetworkRecoveryRemoteWake,
  notifyNetworkRecoveryRemoteDeviceOnline,
  runStartupInterruptedAutoResumeForActiveOwner,
  cancelStartupInterruptedAutoResume,
  getStartupInterruptedAutoResumeSummary,
  listStartupAutoResumeCoveredSessionIds,
  readStartupInterruptedActivity,
  startupAutoContinuePending,
  clearWorkingDirectoryRecoveryForOwnerBoundary,
  disposeRemoteStartupRecoveriesForOwnerBoundary,
  resetAgentPrewarmerForOwnerBoundary,
  collectAgentInputQueueScanTexts,
  flushPluginTaskLifecycle,
  createAutomationUserTurnGitBaselineHooks,
  registerModelVisibilitySyncIpc,
  registerComposerDraftSyncIpc,
  registerMakerIpc as registerMakerCoreIpc,
  registerComputerUseIpc,
  restoreOrcaRemoteWorkersForCurrentOwner,
  retryOrcaRemoteWorkerReleases,
  stopOrcaRemoteWorkersForOwnerBoundary,
  isSessionTurnPendingCompletion,
  isSessionInTurn,
  ensureSchedulerQueueRestored,
  hasPendingSchedulerTargetInput,
  stopOrcaIdleWatcher,
  applySessionContextWindowBudgetChange,
  stopPiIdleReleaseWatcher,
  setGoalClearObserver,
  setGoalDeferredResumeCancelObserver,
  setGoalIdleObserver,
  setGoalOwnsUsageLimitProbe,
  setGoalStartupResumeObserver,
  setGoalStopObserver,
  setGoalAskAnswerObserver,
  withSendToSessionLock,
  pendingRequestForAlert,
  tryGetBotGroupChatService,
  checkHostOutboundConnectivity,
} from './maker-ipc/register.js';
import { acceptBotReadStateHostPush } from './maker-ipc/botReadStateHostPush.js';
import { buildPermissionAlert, buildQuestionAlert } from './device-link/mobileNotify.js';
import { getPermissionAlertQuestion } from './sessionNotificationCopy.js';
import { moveSessionProjectFromHost } from './mcp-integrations/moveSession.js';
import {
  createLocalProjectFromTaskHandlers,
  createProjectsRootSettingsHandlers,
} from './createProjectFromTaskHost.js';
import { createTaskExportDirectoryHandlers } from './task-export-settings.js';
import { createSshProjectWindow, isSshProjectDirectory } from './host-window-adapters/sshProjectWindow.desktop.js';
import { createSshKeyActionWindow, isSshKeyAction } from './host-window-adapters/sshKeyActionWindow.desktop.js';
import { windowReviewStart } from './reviewer/windowReviewStart.js';
import { cleanupActiveReviewArtifactSnapshots } from './reviewer/reviewArtifactSnapshot.js';
import { MAKER_INVOKE as MAKER_IPC_INVOKE, MAKER_PUSH, MAKER_SEND } from './maker-ipc/channels.js';
import { registerDesktopMemoryBootstrap } from './maker-host/memory-settings-bootstrap.js';
import {
  createAppFocusAutoRefreshTracker,
  refreshProviderModelsManually,
  requestProviderModelAutoRefresh,
  resetProviderModelAutoRefreshCooldowns,
  stopProviderModelBackgroundCatalogChecks,
} from './maker-host/provider-model-auto-refresh.js';
import {
  discoverAccountProviderModels,
  resetAccountProviderRuntimes,
} from './maker-host/account-provider-model-refresh.js';
import { createReadinessStageTimings } from './maker-host/readiness-stage-timings.js';
import {
  accountProviderReadinessBarrier,
  shouldClearCatalogAfterJoiningPreviousScope,
} from './maker-host/account-provider-readiness-barrier.js';
import {
  accountProviderReadinessArm,
  shouldFirePendingReadinessStart,
  shouldKeepPendingReadinessStart,
} from './maker-host/account-provider-readiness-arm.js';
import {
  ensureCurrentAccountProviderReadiness,
  setAccountProviderReadinessReadyHandler,
  shouldStartReadinessConsumers,
} from './maker-host/account-provider-readiness-ensure.js';
import {
  previewImDefaultSettingsPatch,
  readImDefaultSettingsState,
  resetImDefaultSettings,
  resetImDefaultSettingsGlobal,
  resetImDefaultSettingsChannel,
  writeImDefaultSettingsPatch,
} from './im/defaultSettingsStore.js';
import { readImDefaultSettingsFingerprint, projectImDefaultSettings } from './im/defaultSessionSettings.js';
import { usesAutomaticImModel } from '../shared/imAutomaticModel.js';
import { fingerprintImDefaultSettings } from './im/shared/channelDefaultRoute.js';
import { IM_DEFAULT_SETTINGS } from '../shared/imDefaultSettings.js';
import { assertOwnerScopeSettledForWrite } from './im/ownerScopedStorage.js';
import { hasClaudeNativeLogin } from './maker-host/claude-native-auth.js';
import {
  connectClaudeNativeLogin,
  disconnectClaudeNativeLogin,
} from './maker-host/claude-native-connection.js';
import {
  beginClaudeCliLogin,
  cancelClaudeCliLogin,
  onClaudeCliLoginStatusChange,
  readClaudeCliLoginStatus,
  runClaudeCliLogin,
} from './maker-host/claude-native-cli.desktop.js';
import { closeCliProxyBridge } from './maker-host/cli-proxy-bridge.js';
import { startLegacyClaudeConfigMigration } from './maker-host/claude-legacy-config-migration.js';
import { isNativeProviderAuthBound, isNativeProviderAuthRevoked } from './maker-host/nativeProviderAuthBinding.js';
import {
  runGrokOAuthLogin,
  logoutGrok,
  hasGrokOAuthLogin,
  setGrokLoginReplacedHandler,
} from './maker-host/grok-oauth-login.desktop.js';
import { setGrokDeviceLoginConnectedHandler } from './maker-host/grok-device-login-service.js';
import { setXaiAuthInvalidatedHandler } from './maker-host/xai-auth-invalidation-host.js';
import { clearXaiMediaModels } from './maker-host/model-discovery/xai-media.js';
import {
  getChatgptBridgeAuth,
  getChatgptBridgeAuthForDispatch,
  invalidateChatgptBridgeAuth,
} from './maker-host/anthropic-responses-bridge-host.js';
import {
  readSilentEncryptedRetrySettingsState,
  resetSilentEncryptedRetrySettings,
  writeSilentEncryptedRetryEnabled,
} from './maker-host/silent-encrypted-retry-store.js';
import {
  readSessionRuntimeFallbackSettingsState,
  resetSessionRuntimeFallbackSettings,
  writeSessionRuntimeFallbackEnabled,
} from './maker-host/session-runtime-fallback-store.js';
import { clearOwnerScopedSessionRuntimeSelection } from './maker-ipc/sessionRuntimeControl.js';
import {
  resolveOwnerScopedSecretStorageKey,
  getProviderSecretStore,
} from './secrets/providerSecretStore.js';
import {
  builtinApiKeyHas,
  builtinApiKeyRemove,
  builtinApiKeyStore,
  builtinApiKeyPresentationId,
  type BuiltinApiKeyBridgeDeps,
} from './secrets/builtinApiKeyBridge.js';
import {
  isCustomProviderRuntimeKeyStorageKey,
  isRendererSafeStorageOperationAllowed,
  type ProviderSecretId,
  type RendererSafeStorageOperation,
} from '../shared/providerSecrets.js';
import {
  readCodexCompactionState,
  writeCodexServerCompaction,
  readCompactionPct,
  readCompactionState,
  resetCompactionPct,
  writeCompactionPct,
  readPiCompactionPct,
  readPiCompactionState,
  resetPiCompactionPct,
  writePiCompactionPct,
} from './maker-host/compaction-settings-store.js';
import {
  readSubagentModelSettings,
  readSubagentModelSettingsState,
  resetSubagentModelSettings,
  writeSubagentModelSettingsPatch,
} from './maker-host/subagent-model-settings-store.js';
import { createNativeOAuthWindow, isNativeOAuthAction } from './host-window-adapters/nativeOAuthWindowCore.js';
import { createCredentialFiles, createNativeOAuthCommands, type NativeProvider } from './stage5CredentialsCore.js';
import { withCrossProcessLock } from './device-link/crossProcessLock.js';
import { readLspModeSettings, writeLspModeEnabled } from './maker-host/lsp-mode-store.js';
import { chatEmbeddingSettingsStore, readChatEmbeddingSettings } from './maker-host/chat-embedding-settings-store.js';
import { createChatEmbeddingControl } from './maker-host/chatEmbeddingSettingsCore.js';
import {
  isChatEmbeddingOwnerStampCurrent,
  parseChatEmbeddingOwnerStamp,
} from './maker-host/chat-embedding-owner-stamp.js';
import { createChatEmbeddingSettingsWatcher } from './maker-host/chat-embedding-settings-watcher.js';
import {
  readGitSafetySettingsState,
  resetGitSafetySettings,
  writeGitSafetyMode,
  type GitSafetyMode,
} from './maker-host/git-safety-settings-store.js';
import {
  CHAT_EMBED_MODEL_ID,
  setupChatHistoryEmbedder,
  setChatEmbeddingEnabled,
  resetCacheForNewDb as resetChatEmbedderCache,
} from './embedders/chat-history-embedder.js';
import { registerWorkingStatusIpc } from './maker-ipc/workingStatus.js';
import { registerMakerTitleIpc } from './maker-ipc/title.js';
import { registerAuxiliaryModelSettingsIpc } from './maker-ipc/auxiliary-model-settings.js';
import { setAuxiliaryModelHealthBroadcaster } from './utility-model/auxiliary-model-health.js';
import { registerMakerHelpIpc } from './maker-ipc/help.js';
import { registerHelpFeedbackIpc } from './maker-ipc/help-feedback.js';
import { registerMyIssuesIpc } from './maker-ipc/my-issues.js';
import { registerMakerPlanWriteIpc } from './maker-ipc/plan-write.js';
import { registerMakerRewindIpc } from './maker-ipc/rewind.js';
import { registerMakerForkIpc } from './maker-ipc/fork.js';
import { registerMakerAuthIpc } from './maker-ipc/auth.js';
import { registerMakerStatusIpc } from './maker-ipc/status.js';
import {
  registerMakerUsageIpc,
  syncClaudeSubscriptionUsageForAuthChange,
  syncXaiSubscriptionUsageForAuthChange,
  triggerXaiSubscriptionUsageRefresh,
} from './maker-ipc/usage.js';
import { prewarmModelPricing } from './usage/modelPricing.js';
import { hydrateUsdCnyRate } from './usage/usdCnyRateStore.js';
import { clearBinaryVersionCache, registerMakerBinaryVersionIpc } from './maker-ipc/binary-version.js';
import {
  configuredEngineRoot, engineRoot, needsInitialEngineChoice, saveEngineRoot, selectInitialEngineRoot,
} from './agent-binaries/managed-root.js';
import { isManagedCliKind } from './agent-binaries/disabledEnginesCore.js';
import { createManagedCliOperations } from './agent-binaries/managedCliOperationsCore.js';
import { createInitialEngineChoiceRunner } from './agent-binaries/initialEngineChoiceCore.js';
import {
  openInitialEngineRootDialog,
  showInitialEngineChoicePrompt,
  showInitialEngineChoiceWarning,
} from './agent-binaries/initialEngineChoiceDialog.desktop.js';
import { localEngine, localEngineErrorCode, windowsSource } from './agent-binaries/windows-local.js';
import {
  abortBinaryBackgroundUpdate,
  startBinaryBackgroundUpdates,
  stopBinaryBackgroundUpdates,
} from './agent-binaries/background-update.js';
import { registerCrossAgentConvertIpc } from './cross-agent-convert/ipc.js';
import { registerFileBrowserIpc, registerFileBrowserTreeIpc } from './file-browser/index.js';
import { disposeHtmlPreviews } from './file-browser/html-preview-ipc.js';
import { disposeRemoteFileBrowser } from './file-browser/remote-deps.js';
import { registerFileBrowserDeviceOp } from './file-browser/device-op.js';
import { registerHostProjectSearch } from './file-browser/search/hostProjectSearch.js';
import { registerSearchIpc } from './file-browser/search/index.js';
import { registerVoiceInputIpc } from './voice-input/index.js';
import { registerGlobalAppShortcuts } from './app-shortcuts/registerGlobalAppShortcuts.js';
import { initRegionScreenshot, setRegionScreenshotLocale, startRegionScreenshot, stopRegionScreenshot } from './region-screenshot/index.js';
import { installWallpaperOcclusion } from './wallpaperOcclusion.js';
import { installWindowHiddenBroadcast } from './windowHiddenBroadcast.js';
import { installScreenLockedBroadcast } from './screenLockedBroadcast.js';
import { installWindowNavigationGestures } from './windowNavigationGestures.js';
import { getRenderWatchdogContext } from './renderWatchdogContext.js';
import {
  destroySecondaryWindowSpare,
  disposeSecondaryWindowSpare,
  isSecondaryAppWindow,
  openSessionInNewWindow,
  openSessionInNewWindowIfDroppedOutside,
  registerSecondaryWindowIpc,
} from './secondary-windows.js';
import { isPrewarmedSecondaryWindow } from './secondaryWindowRegistry.js';
import {
  beginSessionDragPreview,
  beginSidebarTabDragPreview,
  consumeNativeSessionDragOpenResult,
  disposeSessionDragPreview,
  endSessionDragPreview,
  endSidebarTabDragPreview,
  prewarmSessionDragReleaseHelper,
} from './session-drag-preview.js';
import {
  parseSessionDragPreviewPalette,
  truncateSessionDragPreviewLabel,
} from './sessionDragPreviewHtml.js';
import {
  isGlobalVoiceInputOverlayVisible,
  isGlobalVoiceInputOverlaySender,
  releaseActiveGlobalVoiceInputShortcut,
  registerGlobalVoiceInputIpc,
} from './voice-input/global.js';
import { ensureMainAppPresence } from './appPresence.js';
import {
  mayRegisterWithOs,
  registerDeepLinkProtocol,
  handleIncomingDeepLink,
  handleIncomingOpenFolder,
  handleIncomingShareFile,
  findDeepLinkInArgv,
  redactConsumedDeepLinkInArgv,
  setDeepLinkMainWindow,
  openMainWindowSettingsNavigation,
  openMainWindowSession,
  focusAppWindow,
  focusMainWindow as activateMainWindow,
  takePendingDeepLinkFromRenderer,
} from './deepLink.js';
import { resolveDesktopLaunchAction } from './desktopLaunchArgv.js';
import { createMakeTestWindowBehavior } from './cindy-make/testWindowBehavior.js';
import { registerFolderContextMenu } from './folderContextMenu.js';
import { healWindowsShortcuts } from './windowsShortcutSelfHeal.js';
import { CURRENT_APP_ID, CURRENT_CINDY_REGION } from '../shared/brandRegion.js';
import {
  readWindowBehaviorSettings,
  writeLinuxCloseBehavior,
  writeAwayGuard,
  writeAwayGuardAppearance,
  writeAwayGuardCustomImage,
  writeAwayGuardDelay,
  writeSwallowActivationClick,
  writeWindowsCloseBehavior,
} from './window-behavior-settings-store.js';
import {
  hideWindowToWindowsTray,
  popUpWindowsTrayMenu,
  requestWindowsTrayQuit,
  type WindowsTrayMenuAnchor,
} from './windowsTrayLifecycle.js';
import {
  createLinuxQuotaPanelLifecycle,
  createLinuxTrayHostRecovery,
  createLinuxTrayController,
} from './linuxTrayLifecycle.js';
import {
  isLinuxStatusNotifierAvailable,
  isLinuxStatusNotifierTrayAllowed,
  linuxSessionHasXEmbedTrayFallback,
  probeLinuxStatusNotifierState,
  probeLinuxStatusNotifierWatcher,
} from './linuxStatusNotifier.js';
import {
  applyCloseOnce,
  applyLinuxMainWindowCloseBehavior,
  cancelPendingWindowHide,
  createCloseBehaviorPromptFallbackController,
  minimizeDesktopWindow,
  requestMainWindowCloseBehavior,
} from './mainWindowCloseBehavior.js';
import {
  isLinuxCloseBehavior,
  isWindowsCloseBehavior,
  WINDOW_BEHAVIOR_GET_LINUX_CLOSE_BEHAVIOR_CHANNEL,
  WINDOW_BEHAVIOR_GET_WINDOWS_CLOSE_BEHAVIOR_CHANNEL,
  WINDOW_BEHAVIOR_LINUX_CLOSE_BEHAVIOR_REQUESTED_CHANNEL,
  WINDOW_BEHAVIOR_LINUX_CLOSE_BEHAVIOR_SHOWN_CHANNEL,
  WINDOW_BEHAVIOR_SET_LINUX_CLOSE_BEHAVIOR_CHANNEL,
  WINDOW_BEHAVIOR_SET_SWALLOW_ACTIVATION_CLICK_CHANNEL,
  WINDOW_BEHAVIOR_SET_WINDOWS_CLOSE_BEHAVIOR_CHANNEL,
  WINDOW_BEHAVIOR_WINDOWS_CLOSE_BEHAVIOR_REQUESTED_CHANNEL,
  WINDOW_BEHAVIOR_WINDOWS_CLOSE_BEHAVIOR_SHOWN_CHANNEL,
  type LinuxCloseBehavior,
  type WindowsCloseBehavior,
} from '../shared/windowBehavior.js';
import { getDesktopCommandRegistry, registerBuiltinDesktopCommands } from './commands/index.js';
import { FIRST_SERVICE_CONNECTION_ARGUMENT, HOST_CLIENT_MODE_ARGUMENT, HOST_SWITCH_ARGUMENT, SERVICE_SETUP_ARGUMENT, SERVICE_ACTIVE_ARGUMENT } from '../shared/windowSlashCommands.js';
import { MCP_APP_RETENTION_V2_ARGUMENT } from '../shared/mcpAppRetentionFlag.js';
import { mcpAppRetentionV2Enabled } from './mcp-apps/retentionV2Flag.js';
import { registerAtContextListIpc } from './maker-ipc/atContextListIpc.js';
import { registerChatDisplayCacheIpc } from './maker-ipc/chatDisplayCacheIpc.js';
import { registerClientDesktopCommands } from './commands/clientIpc.js';
import { registerRemoteCmdIpc } from './commands/remoteCmdIpc.js';
import { readDisplayLanguagePreference, registerDisplayLanguagePreference } from './display-language-preference.js';
import { resolvePreferredSystemLocale, resolveSystemLocale } from '../shared/locale.js';
import {
  isImDefaultSettingsChannel,
  type ImDefaultSettingsChannel,
} from '../shared/imDefaultSettings.js';
import { parseImDefaultSettingsPatch } from './im/parseDefaultSettingsPatch.js';
import {
  SUBAGENT_MODEL_SETTINGS_DEFAULTS,
  codexSpawnConfigChanged,
  isValidSubagentModelIdInput,
  normalizeSubagentModelId,
  reconcileSubagentModelSettingsPatch,
  type SubagentModelSettingsPatch,
} from '../shared/subagentModelSettings.js';
import { isBrowserOpenablePath } from '../shared/browserOpenableExts.js';
import { resolveConsoleExternalUrlForDesktop } from './consoleHandoff.js';
import {
  getClientEndpoint,
  getClientEndpointForRealm,
  initClientEndpoints,
  registerClientEndpointsIpc,
} from './clientEndpointsService.js';
import {
  applyAppearanceToWindow,
  applyAppearanceToWindows,
  getPersistedWindowZoom,
  installWindowZoomRestoration,
  publishAppearanceFromOwner,
  publishHostAppearanceChanged,
  registerAppearanceSettingsIpc,
  setAttachedAppearancePushGate,
  setAttachedWindowZoomHandler,
  updatePersistedWindowZoom,
  type WindowZoomUpdateOptions,
} from './appearance-settings-ipc.js';
import { appearanceService, inspectAppearanceSettings, invalidateAppearanceStoresForHost, readAppearanceSettings } from './appearance-settings-store.js';
import { prepareLocalThemePackage } from './appearance/themes.js';
import { createHostThemeSelectionController, runHostCompanionWallpaperImport, runHostGlobalWallpaperImport, runHostResetAppearanceFields } from './attachedAppearanceClientCore.js';
import {
  createHostWindowZoomController,
  type AuthoritativeAppearanceState,
  type HostWindowZoomBinding,
} from './attachedWindowZoomCore.js';
import { pickAndPrepareCustomWallpaper } from './custom-wallpaper.js';
import { normalizeAppearanceSettings, type AppearanceSettings } from '../shared/appearanceSettings.js';
import type { CompanionWallpaperMap } from '../shared/companionWallpapers.js';
import { applyDockIcon } from './app-icon.js';
import { admitBillingMainWindowFrame } from './billing/admission.js';
import { isOrcaTeamModeEnabled } from '../shared/orcaTeamMode.js';
import { registerOrcaPeerCollabIpc } from './maker-ipc/orcaPeerCollabIpc.desktop.js';
import { getDesktopOrcaPeerCollabHub } from './maker-ipc/register.js';
import { getDesktopOrcaPeerCollabSettingsService } from './maker-host/orca-peer-collab-settings-store.js';
import { registerOrcaSavedTeamsIpc } from './maker-ipc/orcaSavedTeamsIpc.desktop.js';
import { registerOrcaWorkerLabelIpc } from './maker-ipc/orcaWorkerLabelIpc.desktop.js';
import { openHostBillingPortal, registerBillingIpc } from './billing/index.js';
import {
  initModelAccess,
  noteModelAccessAgentBinariesReady,
  noteManualXdKeySaved,
  noteManualXdKeyRemoved,
  refreshXdGatewayModels,
  requestByokPickerRefresh,
} from './model-access/index.js';
import { effectiveXdGatewayBaseUrl } from './model-access/effectiveEndpoint.js';
import { installEvaluationRuntime } from './cindy-evaluate/runtime.js';
import { callEvaluate, readEvaluationImageFile } from './cindy-evaluate/service.js';
import { withCindyGatewayKeyRejectionReport, noteCindyGatewayKeyReplaced } from './model-access/gatewayKeyRejection.js';
import { isLocalDbOwnerCurrent } from './appSessionPolicy.js';
import { saveMarkdownFileWithDialog } from './sessionMarkdownSave.js';
import { getAppCapabilities, requireAppCapability } from './appCapabilities.js';
import { refreshHostToolProviderOwner } from './mcp-integrations/hostToolCaller.js';
import { createAccountLeaveGuard } from './device-link/accountLeaveCore.js';
import { hasSharedExecution, holdSharedExecution } from './device-link/deviceShareRuntime.js';
import {
  activeOwnerScopeKey,
  beginAppSessionBoundary,
  getActiveAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
  onAppSessionStable,
  getPersistedAppSessionMode,
  ownerScopedUserDataPath,
  setAppSessionCommitBoundaryHook,
} from './appSessionState.js';
import {
  resolveNewMakerMenuCommand,
  type ApplicationMenuCommand,
} from '../shared/applicationMenuCommands.js';
import {
  comboToElectronAccelerator,
  matchesElectronInput,
  type AppShortcutId,
} from '../shared/appShortcuts.js';
import {
  getAppShortcutStore,
  isAppShortcutRecordingActive,
  registerAppShortcutIpc,
  subscribeAppShortcutRecording,
} from './app-shortcuts/index.js';
import { installNewMakerWindowShortcut } from './app-shortcuts/new-maker-window-shortcut.js';
import { registerLayoutIpc } from './layout/index.js';
import { filterDeferredPluginUiPrompts } from './cindy-brain/pluginUiPreferences.js';
import type { GhostUiPromptSummary } from './cindy-brain/ghostRuntimeQueriesCore.js';
import {
  getGhostCindySlot,
  getGhostManager,
  getGhostSessionActivityTracker,
  interruptGhostCallsForAccountBoundary,
  reconcileGhostOauthAccountsForActiveOwner,
  readGitlabPluginToken,
  refreshGhostLocalization,
  registerGhostIpc,
  noteHostDelegatedGhostWindowFocus,
  setRemotePluginManagementServices,
  runStableOwnerPostCommitTask,
  setGhostNodeRuntimeStartAttemptContextReader,
  suspendAllGhosts,
  waitForGhostMutations,
  getGhostBrowserExtensionSlot,
  screenGhostControlPoint,
  recordAcceptedPluginUsage,
  resolveGhostControlPointPlugin,
  diagnoseScheduleHookPluginForActiveOwner,
  getActiveOwnerPluginSkillProjection,
  getLiveScreenHost,
  getGhostLastAutonomousActivityAt,
  getGhostLastUpgradeActivityAt,
  pluginLiveScreenViews,
  listPluginFileOpeners,
  openFileWithPluginFileOpener,
  peekLivePluginHarnessPids,
  resolveWindowGhostInstallConsent,
  tryResolveLocalPluginWindowReply,
} from './cindy-brain/index.js';
import { readDesktopProviderInfo } from './cindy-brain/providerInfoDesktop.js';
import { readModelPriceOverridesSnapshot } from './usage/modelPriceOverrideStore.js';
import { displayPricingProvider } from './usage/referenceModelPricing.js';
import { createCodexImageAuthAcquirer, setCodexImageAuthBinding } from './cindy-brain/codexImageAuthBinding.js';
import { readHostProviderShareReserve } from './device-link/providerShareReserveRuntime.js';
import { configureMailAttachmentHost } from './cindy-brain/mailAttachmentUpload.js';
import { writeTempFile, materializeDirectSendOssAttachments } from './maker-ipc/normalizeAttachments.desktop.js';
import { listActiveClaudeBackgroundActivitySessions } from './maker-host/claude-session-background-activity.js';
import {
  readRelaunchBlockingActivity,
  registerRelaunchBusyActivityIpc,
  setRelaunchActivityClientDelegate,
} from './relaunchBusyActivityIpc.js';
import { describeRelaunchTurns } from './relaunchTurnFacts.js';
import { getGhostSetupChangeBus } from './cindy-brain/ghostSetupChangeBus.js';
import { getGhostSetupInteractionBridge } from './cindy-brain/ghostSetupInteractionBridge.js';
import {
  configurePluginIdleUpgradeGate,
  disposePluginIdleUpgradeGate,
  notifyPluginEngineIdle,
  notifyPluginIdleOwnerChanged,
  notifyPluginIdleScreenLocked,
  notifyPluginIdleSystemResume,
  registerPluginMarketIpc,
  syncDefaultMarketPlugins,
  refreshForegroundMarketPlugins,
} from './plugin-market/registerIpc.js';
import { onPluginEngineTurnIdle } from './cindy-brain/pluginHarnesses.js';
import {
  PluginMarketBackgroundSyncScheduler,
  PLUGIN_MARKET_PERIODIC_SYNC_MS,
  PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS,
} from './plugin-market/backgroundSyncScheduler.js';
import type { PluginMarketRateLimitEvent } from './plugin-market/rateLimit.js';
import { getPluginMarketService } from './plugin-market/service.js';
import { installLocalPluginShare } from './plugin-market/localSharing.js';
import { StableOwnerPostCommitStep } from './stableOwnerPostCommit.js';
import { contributionHandoffClient } from './plugin-contributions/host.js';
import { registerPluginContributionsIpc } from './plugin-contributions/registerIpc.js';
import { registerPluginPublisherIpc } from './plugin-publisher/registerIpc.js';
import { registerPluginAuthorIpc } from './plugin-author/registerIpc.js';
import { attachStartupCindyInstallWindow, notifyPendingCindyInstall, queueOsCindyInstall, queuePendingCindyInstall } from './cindy-brain/openFileInstall.js';
import { isMainShellWindowUrl } from './cindy-brain/scheduleSlot.js';
import { registerCindyFileAssociation } from './cindy-brain/fileAssociation.js';
import { runPluginStorageSmoke } from './smoke/pluginStorageSmoke.js';
import { runComputerUseSmokeIfRequested } from './smoke/computerUseSmoke.js';
import { getResolvedMainLocale, setMainClassicalStyle, setMainLocale, t } from './i18n.desktop.js';
import { isClassicalReplyStyle } from '@cindy/maker-shared/classical-reply';
import { registerModelGroupDecisionIpc } from './model-groups/decisionIpc.js';
import { registerDesktopSshCodexProvidersReader } from './model-groups/desktopResolver.js';
import { registerModelGroupsIpc } from './model-groups/ipc.js';
import { registerImChatSettingsIpc } from './im/shared/chatSettingsIpc.js';
import { registerImExistingTasksIpc } from './im/shared/existingTasksIpc.js';
import { wireFeishuGroupProjectPorts } from './im/feishu/groupProjectPortsWiring.js';
import { isGhostInstanceId } from '../shared/pluginIdentity.js';
import { requireObject, requireString, throwIpcError } from './utils/ipcValidate.js';
import { pickNativeAtResource } from './nativeAtResourcePicker.js';
import {
  startScheduler,
  resetScheduler,
  getSchedulerIfInitialized,
  getScheduleStorage,
  getScheduleStorageIfInitialized,
  getProjectAutomationLoader,
} from './scheduler-host/index.desktop.js';
import { createSchedulerStartupRetry } from './scheduler-host/scheduler-startup-lifecycle.js';
import { voiceCallCoordinator } from './voice-conversation/callCoordinator.js';
import { configureDesktopRemoteVoiceTransport } from './voice-conversation/index.js';
import { hasVoiceConversationLease } from './voice-conversation/lease.js';
import {
  registerScheduleHandlers,
  awaitAccountSchedulerReady,
  attachSchedulerEventListeners,
  resetSchedulerReady,
} from './maker-ipc/schedule.js';
import { reconcileRenamedBuiltinGhostCards } from './cindy-brain/cardStoreDb.js';
import { attachProjectAutomationEventListeners, registerProjectAutomationIpc } from './maker-ipc/project-automation.js';
import {
  startGoalController,
  getGoalController,
  notifyGoalConnectivityRecovered,
  resetGoalController,
  getGoalTeardownGeneration,
} from './goal-host/index.js';
import { GoalStorage } from './goal-host/storage.js';
import { startLearnHost, getLearnController, resetLearnController } from './learn-host/index.js';
import { admitLocalPluginEngineSwitchTarget } from './maker-ipc/pluginEngineLocalAdmission.js';
import { readModelDisableOverrides } from './maker-host/model-disable-store.js';
import { fetchHubSkillReference } from './learn-host/hubReference.js';
import { registerLearnIpc, broadcastLearnEvent } from './learn-host/registerIpc.js';
import { registerGoalHandlers, broadcastGoalStatus } from './maker-ipc/goal.js';
import { createLogger as createSchedulerLogger } from './logger.js';
import { forwardProjectWrite } from './host-platform/project-writes.desktop.js';
import { EventEmitter, once } from 'node:events';
import { bindDelegatedMigrationAttachmentAuth, delegatedHostAuth, isRepeatedSignedOutAttachment, readDelegatedMigrationScope, readDelegatedWorkspaceMigrationScope, refreshDelegatedMigrationAuth, shouldResetMigrationAttachment } from './delegatedHostAuth.js';
import { registerMigrationWindow } from './localDb/migrationWindow.js';
import { registerWorkspaceMigrationWindow } from './workspace-migration/startupWindow.js';
import { registerDbSlimmingStartupWindow, type DbSlimmingStartupWindow } from './localDb/dbSlimmingStartupWindow.js';
import { registerWindowImTaskDefaults } from './im/taskDefaultsAdmission.js';
import { createSessionPreferenceWindow } from './host-platform/session-model-preference.desktop.js';
import { createWindowImTaskDefaults } from '../shared/imTaskDefaultsCore.js';
import { connectHostPlatformClient } from './host-platform/client.desktop.js';
import {
  createMaintenanceWindowPickerBridge,
  isMaintenanceDirectoryPickerChannel,
  maintenanceDirectoryPickerPurpose,
} from './localDb/maintenanceWindowPickerAdapterCore.js';
import { prewarmSshPassphraseWindow } from './host-platform/ssh-window.desktop.js';

let makerProviderRefreshConfigured = false;

const migrationConfirmations = new EventEmitter();
let migrationAttachment = new AbortController();
let confirmedMigrationClient: (() => HostClient | undefined) | undefined;
let sidebarHostAttachment: AbortSignal | undefined;
let hostDelegationConfig: HostDelegationConfig | null | undefined;
function hostDelegation(): HostDelegationConfig | null {
  if (hostDelegationConfig === undefined) {
    const resolved = resolveHostDelegation({
      env: process.env,
      userDataDir: resolveBusinessUserDataDir(app.getPath('userData')),
    });
    const attached = authenticatedHostAttachment();
    hostDelegationConfig = resolved && attached?.release && attached.instanceId === resolved.instanceId
      ? { ...resolved, expectedRelease: attached.release }
      : resolved;
  }
  return hostDelegationConfig;
}

const hostClientMode = hostDelegation() !== null;
const serviceAttached = hostClientMode && getActiveAttachedClientData()?.unattendedService === true;
const serviceSetupAvailable = serviceAttached || (!hostClientMode && usesDefaultDesktop({
  packaged: app.isPackaged, customInstance: !!getInstanceConfig(), platform: process.platform,
  region: CURRENT_CINDY_REGION, env: process.env, argv: process.argv,
}));
const hostSwitchOffered = registerHandoverSwitchIpc(!hostClientMode && !getInstanceConfig());
announceHostWindowKey(hostDelegation());
let terminalStream: import('@cindy/maker-shared/host-event-stream').HostWallpaperStream | undefined;
let capturePickerDocument: ((sender: Electron.WebContents, event?: Electron.IpcMainInvokeEvent) => { id: string; signal: AbortSignal }) | undefined;
let dbSlimmingStartupWindow: DbSlimmingStartupWindow | undefined;
let localModeHost: LocalModeHost & {
  apply(auth: authManager.AuthState): Promise<void>;
} | undefined;
let ensureHostLocalDbReady: ((
  userId: string,
  guestAdoption: import('../shared/guestAdoption.js').GuestAdoptionRequest | undefined,
  onProgress: (progress: HostGuestAdoptionProgress) => void,
) => Promise<HostLocalDbEnsureResult>) | undefined;
let localModeWindow: ((document: { id: string; signal: AbortSignal }) => Promise<{ instance: string; stream: string } | null>) | undefined;
const windowDocuments = new WeakMap<Electron.WebContents, AbortController>();
function embeddedDocument(sender: Electron.WebContents) {
  let current = windowDocuments.get(sender);
  if (!current) {
    current = new AbortController();
    windowDocuments.set(sender, current);
    const revoke = () => windowDocuments.get(sender)?.abort();
    onceWebContentsEvent(sender, 'destroyed', revoke);
    onWebContentsEvent(sender, 'render-process-gone', revoke);
    onWebContentsEvent(sender, 'did-start-navigation', (details, _url, inPlace, main) => {
      if ((details.isMainFrame ?? main) && !(details.isSameDocument ?? inPlace)) revoke();
    });
    onWebContentsEvent(sender, 'did-navigate', () => { revoke(); windowDocuments.set(sender, new AbortController()); });
    onWebContentsEvent(sender, 'did-stop-loading', () => {
      if (windowDocuments.get(sender)?.signal.aborted) windowDocuments.set(sender, new AbortController());
    });
  }
  return current.signal;
}
function embeddedDocumentCurrent(event: Electron.IpcMainInvokeEvent) {
  const signal = embeddedDocument(event.sender);
  const frame = event.senderFrame;
  return () => !signal.aborted && event.senderFrame === frame;
}
if (!hostClientMode) app.on('web-contents-created', (_event, sender) => embeddedDocument(sender));
let sessionLifetime = new AbortController();
onAppSessionInvalidated(() => {
  sessionLifetime.abort();
  sessionLifetime = new AbortController();
});
const windowOwners = new WeakMap<AbortSignal, { lifetime: AbortSignal; owner: string; sender?: Electron.WebContents }>();
function captureWindowAction(raw: unknown, expected?: unknown) {
  const event = raw as Electron.IpcMainInvokeEvent;
  const management = isCloudManagementInvocation(raw) ? cloudManagementExecution() : undefined;
  if (!management) assertTrustedAppRendererEvent(event);
  const frame = management ? undefined : event.senderFrame;
  const tracked = !management && hostClientMode ? capturePickerDocument?.(event.sender) : undefined;
  const origin = management?.signal ?? (hostClientMode ? tracked?.signal : embeddedDocument(event.sender));
  if (!origin) throwIpcError('PRECONDITION_FAILED', 'Window unavailable');
  const ownerScope = projectWindowOwnerStamp();
  const ownerKey = () => JSON.stringify([activeOwnerScopeKey(), authManager.getActiveAuthRealm(), projectWindowOwnerStamp()]);
  const lifetime = sessionLifetime.signal;
  const owner = ownerKey();
  let document = windowOwners.get(origin);
  if (!document || document.lifetime !== lifetime || document.owner !== owner) {
    document = { lifetime, owner, sender: management ? undefined : event.sender };
    windowOwners.set(origin, document);
  }
  const signal = AbortSignal.any([origin, lifetime]);
  const assertCurrent = () => {
    if (signal.aborted || windowOwners.get(origin) !== document || isAppSessionBoundaryPending() ||
        authManager.getAuthState().ownerBoundaryPending || owner !== ownerKey())
      throwIpcError('PRECONDITION_FAILED', 'Window or account changed');
    if (management) management.assertCurrent();
    else {
      assertTrustedAppRendererEvent(event);
      if (frame !== event.senderFrame) throwIpcError('CONNECTION_CANCELLED', 'Window changed');
    }
  };
  assertCurrent();
  if (expected != null && !matchesHostIpcOwnerStamp(expected, ownerScope))
    throwIpcError('INVALID_PARAMS', 'Provider owner changed');
  return { assertCurrent, assertDelivery: assertCurrent, signal, document, ownerScope, id: tracked?.id,
    caller: management ? 'management' as const : 'window' as const };
}

async function changeHostMode(event: Electron.IpcMainInvokeEvent, action: 'enter-local' | 'exit-local') {
  const host = localModeHost;
  const document = capturePickerDocument?.(event.sender);
  if (!host || !document)
    throwIpcError('PRECONDITION_FAILED', 'Host local mode unavailable');
  const frame = event.senderFrame;
  const instance = host.instance();
  const window = { ...document, assertCurrent() {
    assertTrustedAppRendererEvent(event);
    if (document.signal.aborted || event.senderFrame !== frame || isAppSessionBoundaryPending() ||
        authManager.getAuthState().ownerBoundaryPending || host.instance() !== instance)
      throwIpcError('PRECONDITION_FAILED', 'Host document changed');
  } };
  const reply = await requestWindowLocalMode(
    event, action, window, host, authManager.getAuthState, localModeWindow,
  ) as unknown as authManager.AuthState;
  const current = projectWindowOwnerStamp();
  window.assertCurrent();
  const enter = action === 'enter-local';
  if (!isDataOwnerPushStamp(reply) || reply.ownerBoundaryPending || reply.mode !== (enter ? 'local' : 'signed-out') ||
      reply.dataOwnerId !== (enter ? LOCAL_PROFILE_DATA_OWNER_ID : null) || reply.ownerGeneration < current.ownerGeneration ||
      (reply.ownerGeneration === current.ownerGeneration && reply.dataOwnerId !== current.dataOwnerId))
    throwIpcError('PRECONDITION_FAILED', 'Local mode change not confirmed');
  if (!matchesHostIpcOwnerStamp(reply, current)) {
    await host.apply(reply);
    window.assertCurrent();
    if (!matchesHostIpcOwnerStamp(reply, projectWindowOwnerStamp()))
      throwIpcError('PRECONDITION_FAILED', 'Local mode change not confirmed');
  }
  return reply;
}

const memberProjectPicks = new WeakMap<AbortSignal, {
  owner: ReturnType<typeof projectWindowOwnerStamp>; root: ProjectRootIdentity;
}>();
const taskProjectPicks = new WeakMap<AbortSignal, {
  owner: ReturnType<typeof projectWindowOwnerStamp>; root: ProjectRootIdentity;
}>();
let syncHostMirrorOwner: ((auth: authManager.AuthState) => void) | null = null;
let hostSessionAliveReader: ((sessionId: string) => Promise<boolean>) | null = null;
let hostGhostComposerRead: ReturnType<typeof createHostGhostComposerRead> | undefined;
function sendStampedSessionEvent(channel: string, payload: unknown, stamp: unknown) {
  if (!isDataOwnerPushStamp(stamp) || !stamp.dataOwnerId || isAppSessionBoundaryPending()
    || authManager.getAuthState().ownerBoundaryPending || !matchesHostIpcOwnerStamp(stamp, projectWindowOwnerStamp())) return;
  for (const win of BrowserWindow.getAllWindows()) {
    if (isTrustedAppRendererWindow(win)) win.webContents.send(channel, payload, stamp);
  }
}

function projectWindowOwnerStamp() {
  if (!hostClientMode) return getActiveDataOwnerPushStamp();
  const { dataOwnerId, ownerGeneration } = authManager.getAuthState();
  return { dataOwnerId, ownerGeneration };
}
const providerShare = createProviderShareDesktopCutover({
  hostClientMode,
  currentOwner: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending ? null : projectWindowOwnerStamp(),
});
const providerGroup = createProviderGroupDesktopCutover({
  hostClientMode,
  currentOwner: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending ? null : projectWindowOwnerStamp(),
});
if (hostClientMode) {
  console.log('[bootstrap-electron] client mode requested at startup');
}

const ipcUsageReportFile = app.isPackaged ? undefined : process.env.CINDY_IPC_USAGE_FILE?.trim() || undefined;

configurePluginRosterBriefModel(async (prompt, signal) => {
  const maker = getMakerIfReady();
  if (!maker) return undefined;
  const result = await requestUtilityText(maker, prompt, {
    source: 'plugin-roster-brief', maxTokens: 80, timeoutMs: 15_000, disableReasoning: true, signal,
  });
  return result.ok ? result.text : undefined;
});

const hostWindowRoles = createHostWindowRoles({
  main: () => mainWindowRef, fromSender: sender => BrowserWindow.fromWebContents(sender),
  secondary: isSecondaryAppWindow, trusted: isTrustedAppRendererWindow, shell: isMainShellWindowUrl,
});

let hostManagementIpcProxy: HostIpcProxy | undefined;
let vaultWindow: import('./vaultWindowCore.js').VaultWindow | undefined;

export function openRegionalClientWindow(sender: Electron.WebContents) {
  const document = capturePickerDocument?.(sender);
  const trusted = () => !sender.isDestroyed() && isTrustedAppRendererWindow(BrowserWindow.fromWebContents(sender));
  if (!document || !trusted() || !hostManagementIpcProxy?.openRegional) throwIpcError('PERMISSION_DENIED', 'Window unavailable');
  const frame = sender.mainFrame;
  return hostManagementIpcProxy.openRegional(document, {
    contents: sender, frame,
    pageGeneration() {
      if (!trusted() || sender.mainFrame !== frame || capturePickerDocument?.(sender).signal !== document.signal)
        throwIpcError('PERMISSION_DENIED', 'Window changed');
      return frame.routingId;
    },
    watchGone(retire) {
      document.signal.addEventListener('abort', retire, { once: true });
      return () => document.signal.removeEventListener('abort', retire);
    },
  });
}

let scanHostSkillsForSetup: RegisterSetupMigrationOptions['scanHostSkills'];
let installHostSkillForImport: RegisterSetupMigrationOptions['installHostSkill'];
let setHostSkillEnabledForImport: RegisterSetupMigrationOptions['setHostSkillEnabled'];
let setHostPluginEnabledForImport: RegisterSetupMigrationOptions['setHostPluginEnabled'];

const ownerLocationPickerTitles = {
  'dialogue-workspace:choose': 'settings.about.storage.dialogueDirectoryChoose',
  'buddy-workspace:choose': 'settings.about.storage.buddyWorkspaceDirectoryChoose',
  'projects-root:choose': 'settings.about.storage.projectsRootChoose',
} as const;

async function chooseOwnerLocation(channel: keyof typeof ownerLocationPickerTitles, parent: BrowserWindow | null) {
  const options: Electron.OpenDialogOptions = {
    title: t(ownerLocationPickerTitles[channel]),
    properties: ['openDirectory', 'createDirectory'],
  };
  const result = parent && !parent.isDestroyed()
    ? await dialog.showOpenDialog(parent, options)
    : await dialog.showOpenDialog(options);
  return result.canceled ? null : result.filePaths[0] ?? null;
}

let nativeOAuthWindow: ReturnType<typeof createNativeOAuthWindow> | undefined;

function installHostClientMode(): boolean {
  const delegation = hostDelegation();
  if (!delegation) return false;
  setMakerClientMode(true);
  setHostClientMode(true);
  configureProjectionBoundaryOwnerCommit(() => false);
  const hostClient = createHostClient(delegation);
  setHostPluginEnabledForImport = hostSetupPluginEnable(hostClient);
  const rosterSync = createHostRosterSync({ root: app.getPath('userData'), owner: projectWindowOwnerStamp,
    pending: isAppSessionBoundaryPending, client: hostClient,
    warn: () => console.warn('[host] plugin roster notification could not be persisted') });
  configureHostRosterNotifications(rosterSync.changed);
  registerClientHookControlIpc();
  const readImOwner = () => authManager.getAuthState().canEnterApp && !isAppSessionBoundaryPending()
    ? projectWindowOwnerStamp() : null;
  const imControl = createClientImControl(hostClient, readImOwner);
  configureClientImControl(imControl);
  configureClientImBindingReader(createClientImBindingReader(hostClient, readImOwner));
  configureSessionNotificationPreviewHostReader({
    async readSession(sessionId) {
      const result = await hostClient.request('/api/sessions/get', { sessionId }, AbortSignal.timeout(2_000));
      return result && typeof result === 'object' ? result as HostNotificationSessionSnapshot : null;
    },
    async readBot(botId) {
      const result = await hostClient.request('/api/bots/get', { botId }, AbortSignal.timeout(2_000));
      return result && typeof result === 'object' ? result as HostNotificationBotSnapshot : null;
    },
    async listBots() {
      const result = await hostClient.request('/api/bots/list', {}, AbortSignal.timeout(2_000));
      return Array.isArray(result) ? result as HostNotificationBotSnapshot[] : [];
    },
    async listMessages(sessionId, limit) {
      const result = await hostClient.request('/api/messages/list', { sessionId, limit }, AbortSignal.timeout(2_000));
      return Array.isArray(result) ? result as HostNotificationMessageSnapshot[] : [];
    },
  });
  hostSessionAliveReader = async (sessionId) => {
    try {
      const result = await hostClient.request('/api/sessions/get', { sessionId }, AbortSignal.timeout(2_000));
      return Boolean(result && typeof result === 'object' && (result as { status?: unknown }).status !== 'deleted');
    } catch {
      return false;
    }
  };
  const notifyImStatus = createClientImStatusRelay(imControl, readImOwner, (channel, snapshot) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (isTrustedAppRendererWindow(win)) win.webContents.send(channel, snapshot);
    }
  });
  const projectSearch = registerHostProjectSearch({
    ipc: ipcMain,
    owner: () => isAppSessionBoundaryPending() ? null : projectWindowOwnerStamp(),
    assertTrusted: assertTrustedAppRendererEvent,
    trusted: sender => !sender.isDestroyed() && isTrustedAppRendererWindow(BrowserWindow.fromWebContents(sender)),
    reconnect: () => eventBridge.reconnect(),
  });
  const hostTerminalClient = registerHostTerminalClient({
    client: hostClient,
    ipcMain,
    owner: projectWindowOwnerStamp,
    assertTrusted: assertTrustedAppRendererEvent,
    isTrustedWindow: sender => isTrustedAppRendererWindow(BrowserWindow.fromWebContents(sender)),
  });
  const hostTerminalLifecycle = registerHostTerminalLifecycle({
    client: hostClient,
    instanceId: delegation.instanceId,
    userDataDir: app.getPath('userData'),
    onDesktopQuit: stop => onQuit('host-terminal-events', stop),
    stopEvents: () => eventBridge(),
  });
  let modelConnection: import('../shared/officialModelPaging.js').ModelPageConnection | undefined;
  const hostPluginConfirmations = createHostPluginConfirmationsBridge<BrowserWindow, Electron.WebContents>({
    readStream: () => modelConnection,
    readOwner: () => (isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
      ? null
      : projectWindowOwnerStamp()),
    findDocumentWindow: (documentId) => BrowserWindow.getAllWindows().find(win => {
      if (!isTrustedAppRendererWindow(win)) return false;
      const doc = capturePickerDocument?.(win.webContents);
      return Boolean(doc && !doc.signal.aborted && doc.id === documentId);
    }),
    getFallbackWindow: () => {
      const focused = BrowserWindow.getFocusedWindow();
      return isTrustedAppRendererWindow(focused) ? focused : mainWindowRef;
    },
    isTrustedWindow: (win): win is BrowserWindow => isTrustedAppRendererWindow(win ?? null),
    isWindowDestroyed: (win) => win.isDestroyed(),
    matchesSender: (win, sender) => win.webContents === sender,
    currentDocumentIdForSender: (sender) => {
      const doc = capturePickerDocument?.(sender);
      return doc && !doc.signal.aborted ? doc.id : null;
    },
    sendToWindow: (win, channel, payload, ownerStamp) => {
      if (ownerStamp !== undefined) win.webContents.send(channel, payload, ownerStamp);
      else win.webContents.send(channel, payload);
    },
    watchWindow: (win, onCancel) => {
      win.once('closed', onCancel);
      onWebContentsEvent(win.webContents, 'did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
        if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) onCancel();
      });
      onWebContentsEvent(win.webContents, 'render-process-gone', onCancel);
    },
    cancelHostPrompt: (path, body, headers) => {
      void hostClient.request(path, body, undefined, headers).catch(() => {});
    },
  });
  const dismissAllPluginConfirmations = () => hostPluginConfirmations.dismissAll();
  const relayLiveScreen = createPluginScreenRelay(pluginLiveScreenViews,
    sender => capturePickerDocument?.(sender), () => hostManagementIpcProxy);
  const relayPluginWindowOpen = createHostPluginWindowOpenRelay<BrowserWindow>({
    readStream: () => modelConnection,
    readOwner: () => (isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
      ? null : projectWindowOwnerStamp()),
    findDocumentWindow: documentId => BrowserWindow.getAllWindows().find(win => {
      if (!isTrustedAppRendererWindow(win)) return false;
      const doc = capturePickerDocument?.(win.webContents);
      return Boolean(doc && !doc.signal.aborted && doc.id === documentId);
    }),
    isTrustedWindow: (win): win is BrowserWindow => isTrustedAppRendererWindow(win ?? null),
    isWindowDestroyed: win => win.isDestroyed() || win.webContents.isDestroyed(),
    isMainShellWindow: win => isMainShellWindowUrl(win.webContents.getURL()),
    sendToWindow: (win, channel, payload, ownerStamp) => {
      if (channel === 'ghosts:live-screen-view') {
        void relayLiveScreen(win.webContents, payload, modelConnection?.signal).catch(() => {});
        return;
      }
      win.webContents.send(channel, payload, ownerStamp);
    },
  });
  const relayPluginUiState = createHostPluginUiWindowRelay<BrowserWindow>({
    readStream: () => modelConnection,
    readOwner: () => (isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
      ? null : projectWindowOwnerStamp()),
    findDocumentWindow: documentId => BrowserWindow.getAllWindows().find(win => {
      if (!isTrustedAppRendererWindow(win)) return false;
      const doc = capturePickerDocument?.(win.webContents);
      return Boolean(doc && !doc.signal.aborted && doc.id === documentId);
    }),
    isTrustedWindow: (win): win is BrowserWindow => isTrustedAppRendererWindow(win ?? null),
    isWindowDestroyed: win => win.isDestroyed() || win.webContents.isDestroyed(),
    sendToWindow: (win, channel, payload) => { win.webContents.send(channel, payload); },
  });
  let pluginViews: ReturnType<typeof createHostPluginViews> | undefined;
  let ghostsSync: HostDelegatedSyncHandle | null = null;
  let ghostMirrors: HostGhostMirrorsHandle | null = null;
  let modelVisibilitySync: HostDelegatedSyncHandle | null = null;
  let lastHostAuthOwner: string | null = null;
  let applyHostAuthStateImpl: (auth: authManager.AuthState) => Promise<void> = async (auth) => {
    authManager.receiveHostAuthState(auth);
  };
  const relaunchActivityPolicy = {
    isLocalBusy: () =>
      hasActiveComputerDriverMaintenance()
      || hasActiveComputerDriverOperations()
      || isComputerPermissionGuideActive(),
  };
  setRelaunchActivityClientDelegate(
    createHostRelaunchActivityClientDelegate(hostClient, relaunchActivityPolicy),
  );
  setUpdateAutoRelaunchBusyProbe(async (ignoredViewerDeviceId) => hasUpdateRelaunchBusyActivity({
    readSynchronousBusy: () =>
      getUpdateRelaunchControllers(ignoredViewerDeviceId).length > 0
      || hasInFlightRemoteInvokes()
      || relaunchActivityPolicy.isLocalBusy(),
    readScheduleBusy: async () => (await readRelaunchBlockingActivity()).busy,
  }));
  const negotiatedChannels = ['ghosts:composer-list'];
  const delegatedIpcDeps: HostDelegatedIpcDeps = { client: hostClient, ipcMain,
    openAccountWindow: async event => {
      const document = capturePickerDocument?.(event.sender, event);
      const frame = event.senderFrame;
      if (!document || !frame || frame !== event.sender.mainFrame) return null;
      const window = await localModeWindow?.(document);
      assertTrustedAppRendererEvent(event);
      if (!window || event.senderFrame !== frame || authManager.getAuthState().ownerBoundaryPending) return null;
      return { ...document, stream: window.stream };
    },
    readTaskPrPlugins: async () => {
      const roster = await ghostsSync?.readCurrent() as { ghosts: InstalledGhost[] } | undefined;
      return taskPrPlugins(roster?.ghosts ?? []);
    },
    readOwner: () => { const state = authManager.getAuthState(); return { dataOwnerId: state.dataOwnerId, ownerGeneration: state.ownerGeneration }; },
    forwardProjectWrite: (client, event, input) => forwardProjectWrite(client, event, input, projectWindowOwnerStamp),
    createWindowTask: async (event, body) => {
      const entry = findHostIpcEntry('local-db:sessions:create:v2');
      const document = capturePickerDocument?.(event.sender, event);
      if (!entry || !document) throwIpcError('PRECONDITION_FAILED', 'Task creation requires an active window');
      return invokeWithWorktreeProgress(event, entry, [body], document);
    },
    assertTrusted: assertTrustedAppRendererEvent,
    readOwnerStamp: () => isAppSessionBoundaryPending() ? null : projectWindowOwnerStamp(),
    relaunchActivity: relaunchActivityPolicy,
    deferChannels: negotiatedChannels,
    resolveLocalPluginInstallConsent: resolveWindowGhostInstallConsent,
    authorizePluginApproval: (event, channel, args) => {
      if (!isTrustedAppRendererEvent(event)) return false;
      if (channel === 'ghosts:request-task-approval') return true;
      if (channel !== 'ghosts:confirm:resolve' && channel !== 'ghosts:install-consent:resolve') return false;
      return hostPluginConfirmations.authorizeResolve(event.sender, channel, args).authorized;
    },
    pluginApprovalHeaders: (event, channel, args) => {
      if (channel !== 'ghosts:confirm:resolve' && channel !== 'ghosts:install-consent:resolve') return undefined;
      const decision = hostPluginConfirmations.authorizeResolve(event.sender, channel, args);
      return decision.authorized ? decision.headers : undefined;
    },
  };
  const installed = registerHostDelegatedIpc(delegatedIpcDeps);
  const hostIpcLog = createLogger('host-ipc');
  const settingsObservation = createDesktopSettingsObservationSource({
    enabled: true,
    profile: () => resolveAttachedServiceProfile(app.getPath('userData')),
    observe: observeDesktopDeviceControl,
  });
  app.once('will-quit', settingsObservation.dispose);
  const ipcProxy = createHostIpcProxy({
    windows: hostWindowRoles,
    settingsObservation,
    contributionHandoff: contributionHandoffClient,
    documentPolicy: HOST_IPC_ROUTE_DOCUMENT_POLICY,
    waitForGuideConnection: signal => once(migrationConfirmations, 'guide-ready', { signal }).then(([stream]) => stream),
    readClientVersion: () => app.getVersion(), modelConnection: () => modelConnection, reconnectModelStream: () => eventBridge.reconnect(),
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
    preconditionMessage: () => t('ipcError.PRECONDITION_FAILED'),
    readUiLocale: getResolvedMainLocale,
    baseUrl: delegation.baseUrl,
    token: delegation.token,
    instanceId: delegation.instanceId,
    expectedRelease: delegation.expectedRelease,
    readOwner: () => {
      const state = authManager.getAuthState();
      return { dataOwnerId: state.dataOwnerId, ownerGeneration: state.ownerGeneration, canEnterApp: state.canEnterApp };
    },
    applyAuthState: (state) => {
      void applyHostAuthStateImpl(state as authManager.AuthState)
        .catch(() => console.warn('[host-platform] owner transition unavailable'));
    },
    log: (message, meta) => hostIpcLog.warn(message, meta ?? {}),
  });
  scanHostSkillsForSetup = async () => {
    const entry = findHostIpcEntry('skillhub:scan');
    const window = mainWindowRef;
    if (!entry || !window || !isTrustedAppRendererWindow(window)) {
      throwIpcError('PRECONDITION_FAILED', 'Migration skill scan requires an active window');
    }
    const document = capturePickerDocument?.(window.webContents);
    if (!document) throwIpcError('PRECONDITION_FAILED', 'Migration skill scan requires an active document');
    const owner = projectWindowOwnerStamp();
    const check = () => {
      document.signal.throwIfAborted();
      if (!owner.dataOwnerId || isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending ||
        !matchesHostIpcOwnerStamp(owner, projectWindowOwnerStamp())) {
        throwIpcError('OWNER_CHANGED', 'Migration skill scan account changed');
      }
    };
    check();
    const migrationScanDocument = { ...document, id: document.id + '-setup' };
    const result = await ipcProxy.invoke(entry, [{ projects: [] }], migrationScanDocument);
    check();
    return result;
  };
  const hostSetupSkillPorts = createHostSetupSkillPorts({
    findEntry: channel => findHostIpcEntry(channel),
    readWindow: () => mainWindowRef,
    isTrustedWindow: window => !window.isDestroyed() && isTrustedAppRendererWindow(window),
    readDocument: window => capturePickerDocument?.(window.webContents) ?? null,
    readOwner: () => projectWindowOwnerStamp(),
    boundaryPending: () => isAppSessionBoundaryPending(),
    ownerBoundaryPending: () => authManager.getAuthState().ownerBoundaryPending === true,
    matchesOwner: (expected, current) => matchesHostIpcOwnerStamp(expected, current),
    invoke: (entry, args, document) => ipcProxy.invoke(entry, args, document),
  });
  installHostSkillForImport = hostSetupSkillPorts.installHostSkill;
  setHostSkillEnabledForImport = hostSetupSkillPorts.setHostSkillEnabled;
  hostManagementIpcProxy = ipcProxy;
  const hostRemoteDesktop = createHostStandbyView({
    invoke: async action => {
      const document = mainWindowRef && capturePickerDocument?.(mainWindowRef.webContents);
      if (!document) throw new Error('REMOTE_DAEMON_NOT_CONNECTED');
      return ipcProxy.invoke(REMOTE_DESKTOP_SERVICE_IPC, [action], document);
    },
    owner: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending ? null : projectWindowOwnerStamp(),
    changed: syncControlledOverlay,
    permissionsNeeded: () => { void showMacStandbyPermissions(); },
    turnOff: () => writeDeviceLinkSetting('remoteDesktopEnabled', false),
  });
  setHostRemoteDesktopService(hostRemoteDesktop.service);
  const gitWatchClient = createHostGitWatchClient(ipcProxy, projectWindowOwnerStamp, () => eventBridge.reconnect());
  const pinnedCardMode = createPinnedCardModeRelay({
    send: async enabled => {
      const entry = findHostIpcEntry(SET_PINNED_CARD_SUMMARIES_CHANNEL);
      if (!entry) throw new Error('Pinned card summaries entry is not registered');
      return ipcProxy.invoke(entry, [enabled]);
    },
  });
  const forwardSkillhubRefresh = (
    channel: typeof SKILLHUB_LOCAL_STATE_CHANGED | 'skillhub:usage-analytics-refreshed',
    ownerStamp: unknown,
  ) => deliverHostSkillhubRefresh({
    channel,
    ownerStamp,
    windows: BrowserWindow.getAllWindows(),
    isTrusted: isTrustedAppRendererWindow,
    activeOwner: projectWindowOwnerStamp(),
    boundaryPending: isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
  });
  const skillInstallProgress = createNativeInstallProgress({
    readOwner: projectWindowOwnerStamp,
    boundaryPending: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
  });
  const worktreeCreates = new Map<string, { sender: Electron.WebContents; signal: AbortSignal; count: number }>();
  const invokeWithWorktreeProgress = async (event: Electron.IpcMainInvokeEvent, entry: HostIpcEntry, args: readonly unknown[],
    document: { id: string; signal: AbortSignal }) => {
    const waiting = worktreeCreates.get(document.id) ?? { sender: event.sender, signal: document.signal, count: 0 };
    waiting.count++;
    worktreeCreates.set(document.id, waiting);
    try {
      return await ipcProxy.invoke(entry, args, document);
    } finally {
      if (--waiting.count === 0) worktreeCreates.delete(document.id);
    }
  };
  let hostAppearanceConnectionId = 0;
  const hostThemeSelection = createHostThemeSelectionController();
  const hostWindowZoom = createHostWindowZoomController();
  const resetHostAppearanceProjection = () => {
    hostAppearanceConnectionId += 1;
    hostThemeSelection.reset();
    hostWindowZoom.reset();
    appearanceService.setClientThemeProjection(undefined);
    invalidateAppearanceStoresForHost();
  };
  const readMemberOwner = () => {
    const auth = authManager.getAuthState();
    return auth.canEnterApp && !isAppSessionBoundaryPending() && !auth.ownerBoundaryPending ? projectWindowOwnerStamp() : null;
  };
  const sshProjectWindow = createSshProjectWindow({
    owner: readMemberOwner, connection: () => modelConnection,
    invoke: (entry, args, document) => ipcProxy.invoke(entry, args, document),
  });
  const sshKeyActionWindow = createSshKeyActionWindow({
    owner: readMemberOwner, connection: () => modelConnection, auth: () => authManager.getAuthState(),
    invoke: (entry, args, document) => ipcProxy.invoke(entry, args, document),
  });
  const memberRefresh = createOrcaMemberRefresh(readMemberOwner, (leads, owner) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (isTrustedAppRendererWindow(win)) win.webContents.send('host-client:orca-members-changed', leads, owner);
    }
  });
  const readPluginPanelOwner = () =>
    isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending ? null : projectWindowOwnerStamp();
  const hostPanelSlots = createHostPanelSlotClient({
    registry: getActiveGhostPanelGuestRegistry,
    readOwner: readPluginPanelOwner,
  });
  const hostHandoffs = createHostHandoffClient({
    readOwner: readPluginPanelOwner,
    store: getGhostHandoffStore,
    openPath: dir => shell.openPath(dir),
  });
  const feishuRegistrationPush = createFeishuRegistrationPushDelivery({
    currentStream: () => modelConnection,
    boundaryPending: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
    owner: readMemberOwner,
    isTrustedWindow: contents => {
      const win = BrowserWindow.fromWebContents(contents as Electron.WebContents);
      return Boolean(win && isTrustedAppRendererWindow(win));
    },
  });
  const hostWechatAuthorization = createHostWechatAuthorizationDelivery({
    currentStream: () => modelConnection,
    boundaryPending: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
    owner: readMemberOwner,
    isTrustedWindow: contents => {
      const win = BrowserWindow.fromWebContents(contents as Electron.WebContents);
      return Boolean(win && isTrustedAppRendererWindow(win));
    },
    openExternal: url => openManagementAuthorization(url, target => shell.openExternal(target)),
  });
  const regionalClient = createDesktopRegionalClientCoordinator({
    gate: regionalClientGate,
    profileDir: () => resolveAttachedServiceProfile(app.getPath('userData')),
    publicKey: nativeWindowPublicKey,
    readOwner: () => ({ ...projectWindowOwnerStamp(), canEnterApp: authManager.getAuthState().canEnterApp }),
    readRealm: () => authManager.getActiveAuthRealm(),
    isOwnerBoundaryPending: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
    currentStream: () => modelConnection ?? null,
    captureDocument: sender => capturePickerDocument?.(sender as Electron.WebContents) ?? null,
    openWindow: sender => openRegionalClientWindow(sender as Electron.WebContents),
    isTrusted: sender => {
      const contents = sender as Electron.WebContents;
      const win = BrowserWindow.fromWebContents(contents);
      return !contents.isDestroyed() && Boolean(win && isTrustedAppRendererWindow(win));
    },
    frameOf: sender => (sender as Electron.WebContents).mainFrame ?? null,
    wechatAuthorization: hostWechatAuthorization,
    invokeHost: (channel, args, document) => {
      const target = findHostIpcEntry(channel);
      if (!target) throwIpcError('UNSUPPORTED_CAPABILITY', `Unknown Host IPC channel: ${channel}`);
      return ipcProxy.invoke(target, args, document);
    },
    receiveRegionalPush: (channel, payload, ownerStamp) => ipcProxy.receiveRegional?.(channel, payload, ownerStamp) === true,
    enableHandoff: enableRegionalClientHandoff,
    startLocal: startRegionalLocal,
  });
  const selectMainShellWindow = () => {
    const windows = BrowserWindow.getAllWindows().filter(
      win => !win.isDestroyed() && isMainShellWindowUrl(win.webContents.getURL()),
    );
    return windows.find(win => win.isFocused()) ?? windows[0] ?? null;
  };
  const regionalKeeper = createRegionalClientKeeper({
    ready: () => Boolean(modelConnection && !modelConnection.signal.aborted) && authManager.getAuthState().canEnterApp
      && !isAppSessionBoundaryPending() && authManager.getAuthState().ownerBoundaryPending !== true,
    driver: () => {
      const win = selectMainShellWindow();
      if (!win || !isTrustedAppRendererWindow(win)) return null;
      const document = capturePickerDocument?.(win.webContents);
      return document ? { sender: win.webContents, document } : null;
    },
    isHostServing: () => regionalClient.isHostServing(),
    hostSignal: () => regionalClient.hostSignal(),
    probeHost: () => regionalClient.probeHost(),
    ensureServed: ({ sender, document }) => regionalClient.ensureServed(sender, document),
    serveWithoutDriver: () => regionalClient.serveLocally(),
    schedule: (run, delayMs) => {
      const timer = setTimeout(run, delayMs);
      timer.unref?.();
      return () => clearTimeout(timer);
    },
    warn: message => console.warn(`[host] ${message}`),
  });
  app.on('browser-window-created', (_event, win) => {
    win.webContents.on('did-finish-load', () => regionalKeeper.kick());
  });
  let captureTrafficDocument:
    | ((event: Electron.IpcMainInvokeEvent, input: CaptureTrafficWindowInput) => { id: string; signal: AbortSignal })
    | undefined;
  const maintenanceDirectoryPicker = createMaintenanceWindowPickerBridge<BrowserWindow>({
    readOwner: () => {
      const stamp = projectWindowOwnerStamp();
      return stamp.dataOwnerId
        ? { ownerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration }
        : null;
    },
    isBoundaryPending: () =>
      isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
    resolveMainWindow: () => mainWindowRef,
    isSecondaryWindow: isSecondaryAppWindow,
    isTrustedWindow: isTrustedAppRendererWindow,
    isMainShellUrl: isMainShellWindowUrl,
    windowFromSender: (sender) => BrowserWindow.fromWebContents(sender),
    showOpenDialog: (win, options) => dialog.showOpenDialog(win, options),
    resolveTitle: purpose => purpose === 'database-backup'
      ? t('settings.about.storage.dbSlimmingBackupDirectoryDialogTitle')
      : t('bots.homeFolder.workspaceLocation.chooseDialogTitle'),
  });
  const pluginWindowAccess = {
    readOwner: () => {
      const stamp = projectWindowOwnerStamp();
      return stamp.dataOwnerId ? { ownerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration } : null;
    },
    isBoundaryPending: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
    findDocumentWindow: (documentId: string) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!isTrustedAppRendererWindow(win) || win.isDestroyed() || win.webContents.isDestroyed()) continue;
        const doc = capturePickerDocument?.(win.webContents);
        if (doc && !doc.signal.aborted && doc.id === documentId) return { window: win, signal: doc.signal };
      }
      return undefined;
    },
    isMainWindow: (win: BrowserWindow) => win === mainWindowRef && !isSecondaryAppWindow(win) && !win.isDestroyed()
      && !win.webContents.isDestroyed() && isMainShellWindowUrl(win.webContents.getURL()),
  };
  const pluginPickDialog = createHostPluginPickDialog<BrowserWindow>({
    ...pluginWindowAccess,
    dialogText: ({ fileAccess, lane }) => lane === 'workspace'
      ? { title: t('settings.ghosts.workspace.dialogTitle'), message: t('settings.ghosts.workspace.dialogMessage') }
      : { title: t('settings.ghosts.pick.dialogTitle'),
          message: t(fileAccess ? 'settings.ghosts.perm.filesPickMessage' : 'settings.ghosts.pick.dialogMessage') },
    showOpenDialog: (win, options) => dialog.showOpenDialog(win, options),
  });
  const pluginTaskFocus = createHostPluginTaskFocus<BrowserWindow>({
    ...pluginWindowAccess,
    openSession: (_win, sessionId) => openMainWindowSession(sessionId, { focus: 'if-active' }),
  });
  attachConsentWriter();
  const captureLibraryPickerCaller = createFileCallerCapture(() => {
    const owner = readPluginPanelOwner();
    return owner?.dataOwnerId ? `${owner.ownerGeneration}\0${owner.dataOwnerId}` : null;
  }, onAppSessionInvalidated);
  installHostLibraryPickWindow({
    capture: captureLibraryPickerCaller,
    managedRoots: () => collectVerifiedLibraryManagedRoots(app.getPath('userData')),
    async pickDirectory(event, signal) {
      const parent = BrowserWindow.fromWebContents(event.sender);
      if (!parent || parent.webContents !== event.sender || parent.isDestroyed()) {
        throwIpcError('PRECONDITION_FAILED', 'Original library location picker unavailable');
      }
      signal.throwIfAborted();
      const picked = await dialog.showOpenDialog(parent, { properties: ['openDirectory', 'createDirectory'] });
      return picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0];
    },
  });
  const localAgentControl = hostLocalAgentControl(HOST_IPC_ENTRIES);
  const localAgentControls = hostLocalAgentControls(HOST_IPC_ENTRIES);
  const relayHostControls = selfHostedRelayHostControls(HOST_IPC_ENTRIES);
  const pluginAppEntry = findHostIpcEntry(PLUGIN_UI_VIEWS)!, pluginActionEntry = findHostIpcEntry(PLUGIN_UI_ACTIONS)!;
  pluginViews = createHostPluginViews({
    readStream: () => modelConnection,
    readOwner: () => (isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
      ? null : projectWindowOwnerStamp()),
    invoke: (request, document) => ipcProxy.invoke(request.action === 'plugin-action' ? pluginActionEntry : pluginAppEntry, [request], document),
  });
  const routed = registerHostIpcProxies({
    vault: () => vaultWindow,
    ipcMain,
    openGithubSignIn,
    nativeControls: [pluginAppEntry, pluginActionEntry, ...localAgentControls, ...relayHostControls, ...HOST_IPC_ENTRIES.filter(entry => entry.channel.startsWith('device-terminal:'))],
    aliases: [{ ...HOST_PLUGIN_UI_ALIAS, invoke: pluginViews.invoke },
      { ...HOST_PLUGIN_UI_ALIAS, channel: 'maker:redeem-composer-attachment-drag', invoke: pluginViews.redeemDrag }],
    observeEvent: (channel, event, [sessionId]) => {
      if (channel === 'ghosts:session-focused') noteHostDelegatedGhostWindowFocus(event.sender, sessionId);
    },
    trackWebContents(track) {
      capturePickerDocument = track;
      app.on('web-contents-created', (_event, contents) => track(contents));
      for (const win of BrowserWindow.getAllWindows()) track(win.webContents);
    },
    trackCaptureDocument(track) {
      captureTrafficDocument = track;
    },
    proxy: ipcProxy,
    async invoke(event, entry, args, document) {
      if (isAccountScopedPluginRead(entry.channel)) {
        return deliverPluginRead(document.signal, () =>
          isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending ? null : projectWindowOwnerStamp(),
        () => ipcProxy.invoke(entry, args, document));
      }
      if (providerShare.handles(entry.channel)) {
        return providerShare.proxy.invoke(event, entry.channel, args, document, wireArgs => ipcProxy.invoke(entry, wireArgs, document));
      }
      if (entry.channel === 'analytics:settings-set-enabled' || entry.channel === 'analytics:settings-reset-enabled') {
        return invokeAnalyticsPreference(
          { scope: readMemberOwner, connection: () => modelConnection, refreshOwner: () => ipcProxy.refreshOwner?.() ?? Promise.resolve(false) },
          document.signal, entry.channel, args, body => ipcProxy.invoke(entry, [body], document),
        );
      }
      if (isSshProjectDirectory(entry.channel)) return sshProjectWindow(event, entry, args, document);
      if (isNativeOAuthAction(entry.channel)) {
        if (!nativeOAuthWindow) throwIpcError('PRECONDITION_FAILED', 'Native authorization not ready');
        return nativeOAuthWindow(ipcProxy, document, captureWindowAction(event), entry.channel, args);
      }
      if (isSshKeyAction(entry.channel)) return sshKeyActionWindow(event, entry, args, document);
      if (entry.channel === 'local-db:maintenance:cancel-startup' && dbSlimmingStartupWindow) {
        return dbSlimmingStartupWindow.cancel(event, () => ipcProxy.invoke(entry, args, document));
      }
      if (isMaintenanceDirectoryPickerChannel(entry.channel)) {
        return maintenanceDirectoryPicker.withDocumentWindow(event, document, () =>
          ipcProxy.invoke(entry, args, document),
        maintenanceDirectoryPickerPurpose(entry.channel));
      }
      if (isConsentChannel(entry.channel)) {
        const accept = hostWindowRoles.consent(event, document, entry.channel, {
          instance: delegation.instanceId,
          profile: () => resolveAttachedServiceProfile(app.getPath('userData')),
          owner() {
            const auth = authManager.getAuthState();
            return isAppSessionBoundaryPending() || auth.ownerBoundaryPending ? null : auth;
          },
        });
        return invokeHostConsent(entry.channel, accept, body => ipcProxy.invoke(entry, [body], document));
      }
      if (isHostCloudLoginChannel(entry.channel)) {
        return invokeHostCloudLoginWindow(event, entry.channel, args, document, (key, body, caller) =>
          ipcProxy.invoke(findHostIpcEntry(key)!, [body], caller));
      }
      if (isRegionalClientCall(entry.channel, args)) {
        return regionalClient.invokeWindowCall(event, entry.channel, args, document);
      }
      if (isCloudDirectoryRead(entry.channel)) {
        return deliverCloudDirectoryRead(document.signal, readMemberOwner, () => authManager.getActiveAuthRealm(),
          () => ipcProxy.invoke(entry, args, document));
      }
      if (entry.channel === 'maker:orca:execution-devices') {
        return deliverOrcaMemberRead(readMemberOwner, document.signal, async () => {
          const revision = getPeerAccessRevision();
          const self = getSelfDeviceId();
          const result = await ipcProxy.invoke(entry, args, document) as { devices: import('@cindy/device-link').OrcaExecutionDeviceView[] };
          if (revision !== getPeerAccessRevision() || self !== getSelfDeviceId())
            throwIpcError('PRECONDITION_FAILED', 'Device directory changed');
          const disabled = readDeviceLinkSettings().disabledControlDeviceIds;
          return { devices: result.devices.filter(({ deviceId }) => {
            const state = getPeerControlState(deviceId);
            return deviceId !== self && !disabled.includes(deviceId) && !isAccessRevokedByPeer(deviceId)
              && !state.disabled && (state.online !== false || hasOfflineDirectPath(deviceId)) && state.available !== false;
          }) };
        });
      }
      if (entry.channel === 'maker:review:start') {
        const peer = platformClient?.id;
        if (!peer) throw new Error('[PRECONDITION_FAILED] Review window unavailable');
        return windowReviewStart(event, document, readMemberOwner, args[0], request => ipcProxy.invoke(entry, [{ ...request, peer }], document), () => platformClient?.id);
      }
      if (entry.channel === 'maker:worker:project-context' || entry.channel === 'maker:worker:project-label'
        || entry.channel === 'maker:worker:switch-focus' || entry.channel === 'maker:worker:update'
        || entry.channel === 'maker:mark-orca-role' || entry.channel === 'maker:worker:create') {
        const pick = (entry.channel === 'maker:worker:project-context' || entry.channel === 'maker:worker:create')
          ? memberProjectPicks.get(document.signal) : undefined;
        const requestedDir = entry.channel === 'maker:worker:create' && args[0] && typeof args[0] === 'object'
          ? ((args[0] as { workingDir?: unknown; projectPath?: unknown }).workingDir
            ?? (args[0] as { projectPath?: unknown }).projectPath)
          : args[1];
        const pickedProject = pick && requestedDir === pick.root.path && matchesHostIpcOwnerStamp(pick.owner, projectWindowOwnerStamp())
          ? pick.root : undefined;
        return deliverOrcaMemberRead(readMemberOwner, document.signal, () => ipcProxy.invoke(entry, args, { ...document, pickedProject }));
      }
      if (entry.channel === 'maker:session:enable-orca') {
        const pick = memberProjectPicks.get(document.signal);
        const opts = args[1] && typeof args[1] === 'object' ? (args[1] as { workingDir?: unknown; projectPath?: unknown }) : undefined;
        const requested = opts?.workingDir ?? opts?.projectPath;
        const pickedProject = pick && typeof requested === 'string' && requested === pick.root.path
          && matchesHostIpcOwnerStamp(pick.owner, projectWindowOwnerStamp())
          ? pick.root : undefined;
        return ipcProxy.invoke(entry, args, { ...document, pickedProject });
      }
      if (entry.channel === 'create-project-from-task:create') {
        const pick = taskProjectPicks.get(document.signal);
        const parentDir = args[0] && typeof args[0] === 'object' ? (args[0] as { parentDir?: unknown }).parentDir : undefined;
        const sameParent = pick && typeof parentDir === 'string' && (process.platform === 'win32'
          ? path.normalize(parentDir).toLowerCase() === path.normalize(pick.root.path).toLowerCase()
          : path.normalize(parentDir) === path.normalize(pick.root.path));
        const pickedProject = sameParent && matchesHostIpcOwnerStamp(pick.owner, projectWindowOwnerStamp())
          ? pick.root : undefined;
        return ipcProxy.invoke(entry, args, { ...document, pickedProject });
      }
      if (entry.channel === 'ghosts:handoff-list') {
        return hostHandoffs.list(document, args, wireArgs => ipcProxy.invoke(entry, wireArgs, document));
      }
      if (entry.channel === 'ghosts:handoff-folder') {
        return hostHandoffs.folder(
          document,
          args,
          (id, key, identity) => ipcProxy.invoke(entry, [id, key, identity], document),
          () => {
            if (!isGhostInstanceId(args[0])) throwIpcError('INVALID_PARAMS', '非法插件 id');
            return handoffFolders.folder(event.sender, args[0], args[1], args[2] === true,
              (key, identity) => ipcProxy.invoke(entry, [args[0], key, identity], document));
          },
        );
      }
      if (entry.channel === 'ghosts:acquire-panel-slot') {
        return hostPanelSlots.acquire(event.sender, document, args, wireArgs => ipcProxy.invoke(entry, wireArgs, document));
      }
      if (entry.channel === 'ghosts:release-panel-slot') {
        return hostPanelSlots.release(event.sender, document, args, wireArgs => ipcProxy.invoke(entry, wireArgs, document));
      }
      if (entry.channel === 'ghosts:resolve-panel-media') {
        return invokeHostResolvePanelMedia(document, args, {
          readOwner: readPluginPanelOwner,
          resolveHandoverTarget: resolveGhostMediaHandoverTarget,
          invoke: wireArgs => ipcProxy.invoke(entry, wireArgs, document),
        });
      }
      if (entry.channel === 'ghosts:open-retirement') {
        return invokeHostOpenRetirement(document, args, {
          readOwner: readPluginPanelOwner,
          selectMainWindow: selectMainShellWindow,
          invoke: id => ipcProxy.invoke(entry, [id], document),
        });
      }
      if (entry.channel === SET_PINNED_CARD_SUMMARIES_CHANNEL) {
        pinnedCardMode.remember(args[0]);
        return ipcProxy.invoke(entry, args, document);
      }
      if (entry.channel === 'local-db:orca-workflows:get-by-worker-session'
        || entry.channel === 'local-db:orca-workflows:get-by-lead'
        || entry.channel === 'local-db:orca-workflows:list-workers-by-lead' || entry.channel === 'local-db:orca-workflows:list-workers-by-leads') {
        if (entry.channel === 'local-db:orca-workflows:list-workers-by-lead' || entry.channel === 'local-db:orca-workflows:list-workers-by-leads') {
          const { sender } = event;
          memberRefresh.observeListRead(args[0], document.signal, (leads, owner) => {
            if (!sender.isDestroyed() && isTrustedAppRendererWindow(BrowserWindow.fromWebContents(sender))) {
              sender.send('host-client:orca-members-changed', leads, owner);
            }
          });
        }
        return deliverOrcaMemberRead(readMemberOwner, document.signal, () => ipcProxy.invoke(entry, args, document));
      }
      if (isAttachmentTransfer(entry.channel)) {
        return forwardAttachment(entry.channel, args, {
          document, readOwner: readMemberOwner, profileDir: resolveBusinessUserDataDir(app.getPath('userData')),
          invoke: input => ipcProxy.invoke(entry, [input], document),
        });
      }
      if (entry.channel === 'appearance-settings:import-wallpaper'
        || entry.channel === 'companion-wallpapers:import-wallpaper'
        || entry.channel === 'appearance-settings:reset-fields'
        || entry.channel === 'appearance-settings:select-theme') {
        const owner = projectWindowOwnerStamp();
        const parent = BrowserWindow.fromWebContents(event.sender);
        const checkWindow = () => {
          document.signal.throwIfAborted();
          assertTrustedAppRendererEvent(event);
          if (!matchesHostIpcOwnerStamp(owner, projectWindowOwnerStamp())) throwIpcError('OWNER_CHANGED', 'Appearance account changed');
          if (!owner.dataOwnerId || isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending) {
            throwIpcError('PRECONDITION_FAILED', 'Appearance authority unavailable');
          }
        };
        const checkPicker = () => {
          checkWindow();
          if (!parent || parent.isDestroyed()) throwIpcError('INVALID_PARAMS', 'Wallpaper picker requires an application window');
        };
        const publish = (settings: AppearanceSettings) => {
          invalidateAppearanceStoresForHost();
          publishAppearanceFromOwner(settings);
        };
        if (entry.channel === 'appearance-settings:import-wallpaper') {
          return runHostGlobalWallpaperImport({
            check: checkPicker, checkDelivery: checkWindow,
            pickAndPrepare: () => pickAndPrepareCustomWallpaper(parent!),
            invoke: payload => ipcProxy.invoke(entry, [payload], document) as Promise<AppearanceSettings>,
            publish,
          });
        }
        if (entry.channel === 'companion-wallpapers:import-wallpaper') {
          return runHostCompanionWallpaperImport(args[0], {
            check: checkPicker, checkDelivery: checkWindow,
            pickAndPrepare: () => pickAndPrepareCustomWallpaper(parent!),
            invoke: (validKey, payload) => ipcProxy.invoke(entry, [validKey, payload], document) as Promise<CompanionWallpaperMap>,
          });
        }
        if (entry.channel === 'appearance-settings:reset-fields') {
          return runHostResetAppearanceFields(args[0], {
            check: checkWindow, checkDelivery: checkWindow,
            invoke: fields => ipcProxy.invoke(entry, [fields], document) as Promise<AppearanceSettings>,
            publish,
          });
        }
        return hostThemeSelection.select(args[0], {
          check: checkWindow, checkDelivery: checkWindow,
          prepareTheme: selection => prepareLocalThemePackage(selection),
          invoke: payload => ipcProxy.invoke(entry, [payload], document) as Promise<AppearanceSettings>,
          commitProjection: (selection, values) => appearanceService.setClientThemeProjection(selection, values),
          readCurrent: () => readAppearanceSettings(),
          publish,
        });
      }
      if (entry.channel === 'media:cache-for-session') {
        return forwardSessionImage(args, {
          check: captureSessionImageOwner(() => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
            ? null : projectWindowOwnerStamp(), document.signal),
          profileDir: resolveBusinessUserDataDir(app.getPath('userData')), resolveLegacy: url => imageCacheStore.resolveSafe(url).absPath,
          fetchRemoteImage: fetchLightboxImage, fetchRemoteMediaImage: fetchRemoteMediaImageBytes, now: Date.now,
          invoke: input => ipcProxy.invoke(entry, [input], document),
        });
      }
      if (entry.channel === 'billing:open-subscription-portal') {
        return openHostBillingPortal({
          request: () => ipcProxy.invoke(entry, args, document),
          readOwner: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
            ? null : projectWindowOwnerStamp(),
          admit: () => admitBillingMainWindowFrame(() => mainWindowRef)(event),
          signal: document.signal, openExternal: url => shell.openExternal(url),
        });
      }
      if (entry.channel === 'feishuBot:registration-begin') {
        return feishuRegistrationPush.invokeBegin(event, document, () => ipcProxy.invoke(entry, args, document));
      }
      if (entry.channel === 'maker:hook-control:provider-open-action') {
        return openHostOfficialProviderAction({
          request: () => ipcProxy.invoke(entry, args, document),
          readOwner: readMemberOwner,
          admit: () => assertTrustedOfficialActionSender(event, contents => {
            const win = BrowserWindow.fromWebContents(contents as Electron.WebContents);
            return Boolean(win && isTrustedAppRendererWindow(win));
          }),
          signal: document.signal,
          openExternal: url => shell.openExternal(url),
        });
      }
      if (entry.channel === 'ghosts:model-picker:resolve' || entry.channel === 'ghosts:form:resolve') {
        const localReply = tryResolveLocalPluginWindowReply(entry.channel, event, args[0]);
        if (localReply) return localReply;
        return ipcProxy.invoke(entry, args, document);
      }
      if (entry.channel === 'ghosts:ui-prompts') {
        const owner = projectWindowOwnerStamp();
        const result = await ipcProxy.invoke(entry, args, document);
        document.signal.throwIfAborted();
        if (isAppSessionBoundaryPending() || !matchesHostIpcOwnerStamp(owner, projectWindowOwnerStamp())) {
          throwIpcError('OWNER_CHANGED', 'Plugin prompt account changed');
        }
        return filterDeferredPluginUiPrompts(result as GhostUiPromptSummary[]);
      }
      if (entry.channel === 'git-context:watch' || entry.channel === 'git-context:unwatch') {
        if (args.length !== 2) throwIpcError('INVALID_PARAMS', 'Expected a workdir and watch consumer');
        return gitWatchClient.change(document, args[0], args[1], entry.channel === 'git-context:watch');
      }
      if (isOwnerLocationChooser(entry.channel)) {
        const channel = entry.channel;
        const owner = projectWindowOwnerStamp();
        const parent = BrowserWindow.fromWebContents(event.sender);
        return runOwnerLocationPicker(channel, args, {
          check() {
            document.signal.throwIfAborted();
            assertTrustedAppRendererEvent(event);
            if (!matchesHostIpcOwnerStamp(owner, projectWindowOwnerStamp())) {
              throwIpcError('OWNER_CHANGED', 'Directory picker account changed');
            }
            if (!owner.dataOwnerId || !parent || parent.isDestroyed() || isAppSessionBoundaryPending()
              || authManager.getAuthState().ownerBoundaryPending) {
              throwIpcError('PRECONDITION_FAILED', 'Directory picker expired');
            }
          },
          pick: () => chooseOwnerLocation(channel, parent),
          invoke: (channelEntry, input) => ipcProxy.invoke(channelEntry, input, document),
        });
      }
      if (entry.channel === 'cindy-media:chat-attachments-clear') {
        const owner = projectWindowOwnerStamp();
        const parent = BrowserWindow.fromWebContents(event.sender);
        const frame = event.senderFrame;
        return runHostChatAttachmentsClear(args, {
          check() {
            document.signal.throwIfAborted();
            assertTrustedAppRendererEvent(event);
            if (frame !== event.senderFrame) throwIpcError('CONNECTION_CANCELLED', 'Window changed');
            if (!parent || parent.isDestroyed() || event.sender.isDestroyed()) {
              throwIpcError('PRECONDITION_FAILED', 'fixed directory cleanup requires a live owner window');
            }
            if (!owner.dataOwnerId) {
              throwIpcError('PRECONDITION_FAILED', 'chat attachment directory requires a stable data owner');
            }
            if (!matchesHostIpcOwnerStamp(owner, projectWindowOwnerStamp())) {
              throwIpcError('OWNER_CHANGED', 'chat attachment directory owner changed before cleanup');
            }
            const current = authManager.getAuthState();
            if (!current.canEnterApp || isAppSessionBoundaryPending() || current.ownerBoundaryPending) {
              throwIpcError('PRECONDITION_FAILED', 'chat attachment directory requires a stable data owner');
            }
          },
          confirm() {
            return confirmInWindow(parent!, {
              title: t('settings.about.storage.chatAttachmentsClearConfirmTitle'),
              message: t('settings.about.storage.chatAttachmentsClearConfirmDescription'),
              confirmText: t('settings.about.storage.chatAttachmentsClearConfirmButton'),
              cancelText: t('settings.about.storage.cancelButton'),
              confirmVariant: 'destructive',
            });
          },
          invoke: () => ipcProxy.invoke(entry, [], document) as Promise<{ cleared: boolean }>,
          onError: (error) => hostIpcLog.warn('fixed directory IPC action failed', {
            action: 'chat-attachments-clear',
            error: error instanceof Error ? error.message : String(error),
          }),
        });
      }
      if (entry.channel === 'companion-import:pick-grok-bot-file') {
        return pickHostGrokBotExport(event, input => ipcProxy.invoke(entry, [input], document));
      }
      if (entry.channel === 'skillhub:pick-destination') {
        const parent = BrowserWindow.fromWebContents(event.sender);
        const owner = projectWindowOwnerStamp();
        return runNativeSkillDestinationPicker(args, {
          check() {
            document.signal.throwIfAborted();
            assertTrustedAppRendererEvent(event);
            if (!matchesHostIpcOwnerStamp(owner, projectWindowOwnerStamp())) {
              throwIpcError('OWNER_CHANGED', 'Skill picker account changed');
            }
            if (!owner.dataOwnerId || !parent || parent.isDestroyed() || isAppSessionBoundaryPending()
              || authManager.getAuthState().ownerBoundaryPending) {
              throwIpcError('PRECONDITION_FAILED', 'Skill picker expired');
            }
          },
          pick: () => dialog.showOpenDialog(parent!, { properties: ['openDirectory', 'createDirectory'] }),
          authorize: selection => ipcProxy.invoke(entry, [selection], document),
        });
      }
      if (entry.channel === 'worktree:create') return invokeWithWorktreeProgress(event, entry, args, document);
      const skillChannel = entry.channel === 'skillhub:uninstall' || entry.channel === 'skillhub:retry-uninstall-cleanup'
        || entry.channel === 'skillhub:set-enabled' || entry.channel === 'skillhub:pick-local'
        || entry.channel === 'skillhub:install';
      if (!skillChannel) return ipcProxy.invoke(entry, args, document);
      const owner = projectWindowOwnerStamp();
      const notifySkillChange = () => forwardSkillhubRefresh(SKILLHUB_LOCAL_STATE_CHANGED, owner);
      if (entry.channel === 'skillhub:pick-local') {
        const parent = BrowserWindow.fromWebContents(event.sender);
        return runNativeSkillPicker({
          check() {
            document.signal.throwIfAborted();
            const current = projectWindowOwnerStamp();
            if (current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration) {
              throwIpcError('OWNER_CHANGED', 'Skill picker account changed');
            }
            if (!parent || parent.isDestroyed() || isAppSessionBoundaryPending()) {
              throwIpcError('PRECONDITION_FAILED', 'Skill picker expired');
            }
          },
          pick: () => dialog.showOpenDialog(parent!, {
            properties: ['openFile'], filters: [{ name: 'Skill package', extensions: ['zip', 'md'] }],
          }),
          inspect: filePath => ipcProxy.invoke(entry, [{ filePath }], document),
        });
      }
      if (entry.channel === 'skillhub:install') {
        const name = (args[0] as { name?: unknown } | null | undefined)?.name;
        return skillInstallProgress.invoke({ window: event.sender, document, owner,
          isTrusted: () => isTrustedAppRendererEvent(event) }, name,
        () => ipcProxy.invoke(entry, args, document) as Promise<InstallResult>);
      }
      const uninstall = async (raw: unknown) => {
        const uninstallEntry = findHostIpcEntry('skillhub:uninstall');
        if (!uninstallEntry) throw new Error('Skill uninstall contract is unavailable');
        const parent = BrowserWindow.fromWebContents(event.sender);
        const check = () => {
          document.signal.throwIfAborted();
          if (!matchesHostIpcOwnerStamp(owner, projectWindowOwnerStamp())) {
            throwIpcError('OWNER_CHANGED', 'Skill uninstall account changed');
          }
          if (!parent || parent.isDestroyed() || isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending) {
            throwIpcError('PRECONDITION_FAILED', 'Skill uninstall confirmation expired');
          }
        };
        return runNativeSkillUninstall(raw, {
          check, document: document.id,
          invoke: input => ipcProxy.invoke(uninstallEntry, [input], document),
          trashItem: file => shell.trashItem(file),
          async confirm(name, file) {
            const title = t('skillhub.detail.uninstallDialog.title').replace('{{name}}', () => name);
            return confirmInWindow(
              parent,
              {
                title,
                message: title,
                detail: [t('skillhub.management.trashDescription'), t('skillhub.management.sharedImpact'), file].join(String.fromCharCode(10, 10)),
                confirmText: t('skillhub.detail.uninstallDialog.confirm'),
                cancelText: t('skillhub.detail.uninstallDialog.cancel'),
                confirmVariant: 'destructive',
              },
              document.signal,
            );
          },
        });
      };
      if (entry.channel === 'skillhub:uninstall') {
        return runHostSkillhubUninstallRequest({ kind: 'uninstall', raw: args[0] }, uninstall, notifySkillChange);
      }
      if (entry.channel === 'skillhub:retry-uninstall-cleanup') {
        return runHostSkillhubUninstallRequest({ kind: 'retry', invoke: () => ipcProxy.invoke(entry, args, document) },
          uninstall, notifySkillChange);
      }
      const result = await ipcProxy.invoke(entry, args, document);
      notifySkillChange();
      return result;
    },
    admit: {
      'trusted-app-renderer': assertTrustedAppRendererEvent,
      'trusted-main-shell-renderer': (event) => {
        assertTrustedAppRendererEvent(event);
        const isMainShell = BrowserWindow.getAllWindows().some(
          (window) => !window.isDestroyed() && isMainShellWindowUrl(window.webContents.getURL()) && window.webContents === event.sender,
        );
        if (!isMainShell) {
          throwIpcError('PERMISSION_DENIED', 'Use the main window to choose a browser plugin');
        }
      },
      'trusted-main-window-main-frame': admitBillingMainWindowFrame(() => mainWindowRef),
    },
    isFocusedSender: (event) => isFocusedAppContentWindow(BrowserWindow.fromWebContents(event.sender)),
  });
  if (delegation.instanceId) {
    installSetupHostApply(createSetupHostApplyPort({
      instance: delegation.instanceId, document: sender => capturePickerDocument?.(sender),
      invoke: (entry, args, document) => ipcProxy.invoke(entry, args, document),
    }));
  }
  claimProxiedChannels(ipcMain, (channel) => {
    console.log(`[bootstrap-electron] client mode keeps the host handler for ${channel}`);
  }, routed.filter((channel) => !isDeviceTrafficHostChannel(channel)), negotiatedChannels);
  for (const channel of DEVICE_TRAFFIC_HOST_CHANNELS) ipcMain.removeHandler(channel);
  configureHostRtcTrafficBridge(createDesktopHostTrafficBridge({
    readOwner: readMemberOwner,
    registerCaptureWindow: (event, input) => captureTrafficDocument?.(event, input) ?? null,
    markCaptureRetiring: document => {
      if (!ipcProxy.markCaptureTrafficRetiring) {
        throwIpcError('PRECONDITION_FAILED', 'Host capture traffic retirement unavailable');
      }
      return ipcProxy.markCaptureTrafficRetiring(document);
    },
    awaitCaptureDocumentRetired: documentId => ipcProxy.awaitCaptureTrafficDocumentRetired?.(documentId) ?? Promise.resolve(),
    invoke(channel, frame, document) {
      const entry = findHostIpcEntry(channel);
      if (!entry) throwIpcError('UNSUPPORTED_CAPABILITY', `Capability ${channel} is not registered`);
      return ipcProxy.invoke(entry, [frame], document) as Promise<void>;
    },
    onError: message => hostIpcLog.warn(message),
  }));
  const localAgentRelay = superviseLocalAgentWindow({
    main: () => mainWindowRef, proxy: ipcProxy, control: localAgentControl,
    document: contents => capturePickerDocument?.(contents),
    warn: () => console.warn('[bootstrap-electron] local application confirmation relay will retry'),
  });
  const relayHost = superviseSelfHostedRelayHost({
    main: () => mainWindowRef, proxy: ipcProxy, controls: relayHostControls,
    document: contents => capturePickerDocument?.(contents),
    ownerMatches: stamp => !isAppSessionBoundaryPending() && matchesHostIpcOwnerStamp(stamp, projectWindowOwnerStamp()),
    warn: (message, fields) => console.warn(`[bootstrap-electron] ${message}`, fields ?? {}),
  });
  app.on('browser-window-created', (_event, window) => {
    window.webContents.on('did-finish-load', localAgentRelay.kick);
    window.webContents.on('did-finish-load', relayHost.kick);
  });
  onQuit('host-local-agent-relay', localAgentRelay.stop);
  onQuit('host-self-hosted-relay', relayHost.stop, 'async');
  const channelUsage = createIpcChannelUsage({
    mode: 'client',
    file: ipcUsageReportFile,
    registered: ipcUsageReportFile ? () => registeredIpcChannels(ipcMain) : undefined,
    log: (line) => console.log(`[bootstrap-electron] client mode ${line}`),
  });
  installUnsupportedMakerFallbacks({ ipcMain, usage: channelUsage });
  onQuit('host-client-channel-usage', () => {
    const unserved = channelUsage.topUnserved(30);
    if (unserved.length) {
      console.log(`[bootstrap-electron] client mode unserved channels: ${unserved
        .map(([channel, entry]) => `${channel}=${entry.missing + entry.unsupported}`).join(', ')}`);
    }
    channelUsage.flush();
  });
  console.log(`[bootstrap-electron] client mode: delegating to ${delegation.baseUrl}`);
  console.log(`[bootstrap-electron] client mode proxies: ${installed.join(', ')}`);
  console.log(`[bootstrap-electron] client mode routed channels: ${routed.join(', ')}`);
  ghostsSync = registerHostDelegatedSync({
    channel: 'ghosts:list',
    path: '/api/ghosts',
    client: hostClient,
    map: (response) => ({ ghosts: Array.isArray(response) ? response : [] }),
    fallback: { ghosts: [] },
    replyFor: (event, value) => isTrustedAppRendererEvent(event as Electron.IpcMainEvent) ? value
      : { ghosts: withoutReconnectSuggestions((value as { ghosts: InstalledGhost[] }).ghosts) },
    ipcMain,
  });
  const deliverPluginPush = (channel: string, payload: unknown, ownerStamp: unknown,
    applyMirrorPush?: HostGhostMirrorsHandle['applyPush']) =>
    deliverHostPluginPush({
      channel, payload, ownerStamp, applyMirrorPush,
      windows: BrowserWindow.getAllWindows(),
      isTrusted: isTrustedAppRendererWindow,
      activeOwner: projectWindowOwnerStamp(),
      boundaryPending: isAppSessionBoundaryPending(),
    });
  const hostCapabilities = rosterSync.readStartupCapabilities();
  let hostUiCapabilities: readonly string[] = [];
  void hostCapabilities.then((capabilities) => {
    hostUiCapabilities = hostClientUiCapabilities(capabilities);
    if (!hostUiCapabilities.length || !hostConnectionState) return;
    hostConnectionState = { ...hostConnectionState, capabilities: hostUiCapabilities };
    sendToAllWindows('host-client:connection', hostConnectionState);
  });
  void hostCapabilities.then((capabilities) => {
    if (capabilities.has(HOST_CLIENT_CAPABILITIES.ghostComposerList)) {
      hostGhostComposerRead = createHostGhostComposerRead(delegatedIpcDeps);
    }
  });
  void hostCapabilities.then((capabilities) => {
    if (!capabilities.has(HOST_CLIENT_CAPABILITIES.ghostMirrors)) return;
    const mirrors = selectHostGhostMirrors([...installed, ...routed]);
    if (!mirrors.length) return;
    ghostMirrors = registerHostGhostMirrors({
      client: hostClient,
      readOwner: projectWindowOwnerStamp,
      isTrusted: isTrustedAppRendererEvent,
      onBroadcast: ({ unreadEntries, recentIds }, ownerStamp) => {
        if (unreadEntries) deliverPluginPush('ghosts:unread-snapshot', { entries: unreadEntries }, ownerStamp);
        if (recentIds) deliverPluginPush('ghosts:recent-usage-changed', { ids: recentIds }, ownerStamp);
      },
      mirrors,
      isBoundaryPending: isAppSessionBoundaryPending,
      onErrandPrefsChanged: (ghostId, ownerStamp) => {
        deliverPluginPush('ghosts:errand-prefs-changed', { ghostId }, ownerStamp);
      },
      ipcMain,
    });
  });
  const refreshHostOwnerCaches = (auth: authManager.AuthState) => {
    if (auth.dataOwnerId === null) return;
    void ghostsSync?.refresh().catch(() => undefined);
    void ghostMirrors?.refresh({ broadcast: true }).catch(() => undefined);
    void modelVisibilitySync?.refresh().catch(() => undefined);
  };
  const acceptHostOwnerChange = (auth: authManager.AuthState) => {
    lastHostAuthOwner = authManager.resolveDelegatedHostOwnerId(auth);
    dismissAllPluginConfirmations();
    ghostsSync?.clear();
    modelVisibilitySync?.clear();
    ipcProxy.invalidate();
  };
  syncHostMirrorOwner = (auth) => {
    if (!matchesHostIpcOwnerStamp(auth, projectWindowOwnerStamp())) return;
    if (!(ghostMirrors?.updateOwner(auth) ?? false)) {
      ghostMirrors?.resumeAfterBoundary();
      return;
    }
    acceptHostOwnerChange(auth);
    refreshHostOwnerCaches(auth);
  };
  modelVisibilitySync = registerHostDelegatedSync({
    channel: 'maker:model-visibility:legacy-owner-claim-sync',
    path: '/api/model-visibility/claim',
    client: hostClient,
    ipcMain,
  });
  authManager.setAuthRefreshOverride(async () =>
    refreshDelegatedMigrationAuth(hostClient, () => confirmedMigrationClient?.(), migrationAttachment.signal),
  );
  const sendToAllWindows = (channel: string, ...args: unknown[]) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, ...args);
    }
  };
  let connectedInstance = delegation.instanceId;
  let hostConnectionState: HostConnectionState | null = null;
  const readAttachedAppearanceBinding = (): HostWindowZoomBinding | null => {
    const auth = authManager.getAuthState();
    const owner = projectWindowOwnerStamp();
    if (!owner.dataOwnerId || !auth.canEnterApp || isAppSessionBoundaryPending() || auth.ownerBoundaryPending === true) {
      return null;
    }
    return {
      connectionId: `${hostAppearanceConnectionId}:${connectedInstance ?? ''}`,
      ownerKey: `${owner.dataOwnerId}:${owner.ownerGeneration}`,
    };
  };
  const assertAttachedAppearanceAuthority = (): void => {
    if (!readAttachedAppearanceBinding()) {
      throwIpcError('PRECONDITION_FAILED', 'Appearance authority unavailable');
    }
  };
  const readAuthoritativeAppearance = (): AuthoritativeAppearanceState => {
    invalidateAppearanceStoresForHost();
    const inspected = inspectAppearanceSettings();
    if (inspected.status !== 'ready') return { status: 'unreadable' };
    return {
      status: 'ready',
      disk: inspected.value,
      diskCustomizedKeys: inspected.customizedKeys,
      diskRevision: inspected.revision,
      hasThemeDefaults: appearanceService.hasThemeDefaults(),
      composed: readAppearanceSettings(),
    };
  };
  setAttachedAppearancePushGate((rawValue, deliver) => {
    hostWindowZoom.deliverHostPush(
      rawValue,
      {
        canDeliver: () => readAttachedAppearanceBinding() !== null,
        readBinding: readAttachedAppearanceBinding,
        readAuthoritative: readAuthoritativeAppearance,
      },
      deliver,
    );
  });
  setAttachedWindowZoomHandler((delta, options) => {
    const requestClient = connectedInstance && connectedInstance !== delegation.instanceId
      ? createHostClient({ ...delegation, instanceId: connectedInstance })
      : hostClient;
    return hostWindowZoom.update(
      delta,
      {
        checkAuthority: assertAttachedAppearanceAuthority,
        readBinding: readAttachedAppearanceBinding,
        readAuthoritative: readAuthoritativeAppearance,
        invoke: async (patch) => normalizeAppearanceSettings(
          await requestClient.request('/api/settings/appearance/set', { patch }),
        ),
        publish: (settings) => {
          invalidateAppearanceStoresForHost();
          publishAppearanceFromOwner(settings);
        },
      },
      options,
    );
  });
  localModeHost = {
    instance: () => delegatedHostAuth.state && !delegatedHostAuth.state.hostUnavailable ? connectedInstance : undefined,
    connectedClient: () => hostConnectionState?.status === 'connected' ? confirmedMigrationClient?.() : undefined,
    authClient: () => {
      if (!connectedInstance) return;
      return connectedInstance === delegation.instanceId ? hostClient : createHostClient({ ...delegation, instanceId: connectedInstance });
    },
    apply: auth => {
      eventBridge.reconnect();
      return applyHostAuthStateImpl(auth);
    },
  };
  ensureHostLocalDbReady = async (userId, guestAdoption, onProgress) => {
    const targetInstance = connectedInstance ?? delegation.instanceId;
    const result = await requestHostLocalDbEnsureReady(
      targetInstance ? { ...delegation, instanceId: targetInstance } : delegation,
      { userId, ...(guestAdoption ? { guestAdoption } : {}) },
      onProgress,
    );
    if (result.ready) {
      refreshHostOwnerCaches(authManager.getAuthState());
      if (hostConnectionState?.status !== 'connected') eventBridge.reconnect();
    }
    return result;
  };
  localModeWindow = async document => (await ipcProxy.openLocalModeWindow?.(document)) ?? null;
  const refreshWindowBindings = (disconnected = false) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (isTrustedAppRendererWindow(win)) win.webContents.send(IM_BINDING_CHANGED, disconnected ? { unavailable: true } : undefined);
    }
  };
  const applySessionPreference = createSessionPreferenceWindow(ipcMain, () => mainWindowRef, () =>
    isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending ? null : projectWindowOwnerStamp());
  const imTaskDefaults = createWindowImTaskDefaults(() =>
    authManager.getAuthState().ownerBoundaryPending ? null : readImOwner());
  registerWindowImTaskDefaults(ipcMain, () => mainWindowRef, imTaskDefaults.receive);
  let platformClient: ReturnType<typeof connectHostPlatformClient> | null = null;
  let platformOwner: string | null = null;
  let platformTransition = Promise.resolve();
  const reconcilePlatformClient = () => {
    if (!delegation.instanceId) return Promise.resolve();
    platformTransition = platformTransition.catch(() => {}).then(async () => {
      const owner = authManager.getAuthState().isAuthenticated ? activeOwnerScopeKey() : null;
      if (platformOwner === owner) return;
      await platformClient?.close(); platformClient = null; platformOwner = null;
      if (owner && owner === activeOwnerScopeKey() && authManager.getAuthState().isAuthenticated) {
        platformClient = connectHostPlatformClient(
          delegation,
          () => mainWindowRef,
          imTaskDefaults,
          applySessionPreference,
          (request, ownerStamp, signal) =>
            maintenanceDirectoryPicker.handlePlatformRequest(request, ownerStamp, signal),
          pluginPickDialog,
          pluginTaskFocus,
        ); platformOwner = owner;
      }
    });
    return platformTransition;
  };
  applyHostAuthStateImpl = (auth: authManager.AuthState): Promise<void> => {
    const nextOwner = authManager.resolveDelegatedHostOwnerId(auth);
    const previousOwner = projectWindowOwnerStamp();
    authManager.receiveHostAuthState(auth);
    rosterSync.ownerChanged(previousOwner, projectWindowOwnerStamp());
    eventBridge.refreshOwner();
    if (!matchesHostIpcOwnerStamp(previousOwner, projectWindowOwnerStamp())) {
      resetHostAppearanceProjection();
      regionalClient.onOwnerChanged();
      regionalKeeper.reset();
      refreshWindowBindings();
    }
    const ownerChanged = ghostMirrors?.updateOwner(auth) ?? (nextOwner !== lastHostAuthOwner);
    if (ownerChanged) acceptHostOwnerChange(auth);
    if (ownerChanged) refreshHostOwnerCaches(auth);
    else if (!isAppSessionBoundaryPending()) ghostMirrors?.resumeAfterBoundary();
    return reconcilePlatformClient();
  };
  const eventBridge = startHostEventBridge({
    baseUrl: delegation.baseUrl,
    token: delegation.token,
    instanceId: delegation.instanceId,
    expectedRelease: delegation.expectedRelease,
    owner: projectWindowOwnerStamp,
    orcaMemberRefresh: memberRefresh,
    onWallpaperProgressReady: port => {
      terminalStream = port;
      hostWindowRoles.ready(port);
      localAgentRelay.kick();
      relayHost.kick();
    },
    onModelConnection: stream => {
      modelConnection = stream;
      if (stream) migrationConfirmations.emit('guide-ready', stream);
      if (stream) regionalKeeper.reset();
    },
    onGitWatchStream: stream => { gitWatchClient.update(stream); projectSearch.update(stream); },
    onProjectSearch: projectSearch.forward,
    beforeEvents: async (signal, instanceId) => {
      if (sidebarHostAttachment !== signal) sidebarHostAttachment = undefined;
      const eventClient = instanceId === delegation.instanceId ? hostClient : createHostClient({ ...delegation, instanceId });
      if (shouldResetMigrationAttachment({ status: 'connected', pinnedInstanceId: delegation.instanceId,
        currentInstanceId: connectedInstance, nextInstanceId: instanceId })) {
        migrationAttachment.abort();
        migrationAttachment = new AbortController();
      }
      if (connectedInstance && instanceId && connectedInstance !== instanceId) resetHostAppearanceProjection();
      const attachment = migrationAttachment.signal;
      confirmedMigrationClient = () => signal.aborted ? undefined : eventClient;
      if (confirmedMigrationClient()?.instanceId) migrationConfirmations.emit('confirmed');
      ipcProxy.invalidate();
      const finishRosterAttach = rosterSync.beginAttach(eventClient, signal);
      const hostAuth = await eventClient.request('/api/auth/state', null, signal) as authManager.AuthState;
      if (!signal.aborted && !attachment.aborted && attachment === migrationAttachment.signal
        && confirmedMigrationClient?.() === eventClient) {
        const auth = bindDelegatedMigrationAttachmentAuth(hostAuth, eventClient,
          () => confirmedMigrationClient?.(), attachment);
        const repeated = auth.mode === 'signed-out' && isRepeatedSignedOutAttachment(auth, connectedInstance, instanceId);
        connectedInstance = instanceId;
        const ownerWillChange = !matchesHostIpcOwnerStamp(auth, projectWindowOwnerStamp());
        if (repeated) delegatedHostAuth.state = auth;
        else await applyHostAuthStateImpl(auth);
        if (signal.aborted) return;
        sidebarHostAttachment = signal;
        finishRosterAttach(auth);
        await pinnedCardMode.replay();
        if (signal.aborted) return;
        if (!ownerWillChange && auth.dataOwnerId !== null) {
          void ghostsSync?.refresh().catch(() => undefined);
          void ghostMirrors?.refresh({ broadcast: true }).catch(() => undefined);
        }
        await hostTerminalLifecycle.replay(signal);
      }
    },
    onConnectionState: (state) => {
      if (state.status !== 'connected') {
        sidebarHostAttachment = undefined;
        confirmedMigrationClient = undefined;
        if (shouldResetMigrationAttachment({ status: 'disconnected', pinnedInstanceId: delegation.instanceId })) {
          migrationAttachment.abort();
          migrationAttachment = new AbortController();
        }
      }
      const wasConnected = hostConnectionState?.status === 'connected';
      const recovered = state.recovery > (hostConnectionState?.recovery ?? 0);
      if (state.status !== 'connected' ? wasConnected : (!wasConnected || recovered)) {
        hostAppearanceConnectionId += 1;
        hostWindowZoom.reset();
      }
      hostConnectionState = { ...state, instanceId: connectedInstance, capabilities: hostUiCapabilities };
      sendToAllWindows('host-client:connection', hostConnectionState);
      setViewerHostConnected(state.status === 'connected');
      if (state.status === 'connected' && recovered && state.reason !== 'initial' && !isAppSessionBoundaryPending()) {
        hostTerminalClient.recover();
      }
      if (state.status !== 'connected') {
        regionalClient.onConnectionDisconnected();
        hostRemoteDesktop.disconnected();
        if (wasConnected) refreshWindowBindings(true);
        dismissAllPluginConfirmations();
      } else if (!wasConnected) {
        refreshWindowBindings();
        if (sidebarHostAttachment && !sidebarHostAttachment.aborted) broadcastSidebarSettingsFromFile('host-attached');
        const owner = readImOwner();
        if (owner?.dataOwnerId) {
          startImConnection();
          for (const provider of ['telegram', 'feishu', 'discord']) notifyImStatus({ provider }, owner);
        }
      }
    },
    onPluginUiState: frame => { relayPluginUiState(frame); },
    onPluginPush: (channel, payload, ownerStamp) => {
      if (relayHost.receive(channel, payload, ownerStamp)) return;
      if (hostRemoteDesktop.receive(channel, payload, ownerStamp)) return;
      if (providerShare.windows.route(channel, payload, ownerStamp)) return;
      if (providerGroup.receivePush(channel, payload, ownerStamp)) return;
      if (isDocumentScopedImPushChannel(channel)) {
        feishuRegistrationPush.receive(channel, payload, ownerStamp);
        return;
      }
      if (channel === WECHAT_AUTHORIZATION_PUSH_CHANNEL) {
        if (regionalClient.isRemoteActive()) hostWechatAuthorization.receive(channel, payload, ownerStamp);
        return;
      }
      if (REGIONAL_PUSH_CHANNELS.has(channel)) {
        if (regionalClient.isRemoteActive()) {
          if (channel === 'wechatBot:state-changed') hostWechatAuthorization.observeState(payload, ownerStamp);
          regionalClient.receivePush(channel, payload, ownerStamp);
        }
        return;
      }
      const currentOwner = () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
        ? null : projectWindowOwnerStamp();
      if (isHostPreferencePush(channel)) {
        deliverHostPreferencePush(channel, payload, ownerStamp, BrowserWindow.getAllWindows(), isTrustedAppRendererWindow, currentOwner);
        return;
      }
      if (isHostComposerDraftPush(channel)) {
        deliverHostComposerDraftPush(payload, ownerStamp, BrowserWindow.getAllWindows(), isTrustedAppRendererWindow, currentOwner);
        return;
      }
      if (isHostDeviceLinkPush(channel)) {
        deliverHostDeviceLinkPush(channel, payload, ownerStamp, BrowserWindow.getAllWindows(), isTrustedAppRendererWindow, currentOwner);
        return;
      }
      if (channel === COMPANION_WALLPAPERS_CHANGED_CHANNEL) {
        deliverCompanionWallpaperHostPush({
          payload,
          ownerStamp,
          windows: BrowserWindow.getAllWindows(),
          isTrusted: isTrustedAppRendererWindow,
          currentOwner,
        });
        return;
      }
      if (channel === MAKER_PUSH.CHAT_EMBEDDING_CHANGED) {
        if (payload !== null || isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
          || !matchesHostIpcOwnerStamp(ownerStamp, projectWindowOwnerStamp())) return;
        for (const win of BrowserWindow.getAllWindows()) {
          if (isTrustedAppRendererWindow(win)) win.webContents.send(channel, ownerStamp);
        }
        return;
      }
      if (channel === MAKER_PUSH.COMPANION_CLOUD_CHANGED) {
        if (payload !== null || isAppSessionBoundaryPending()
          || !matchesHostIpcOwnerStamp(ownerStamp, projectWindowOwnerStamp())) return;
        for (const win of BrowserWindow.getAllWindows()) {
          if (isTrustedAppRendererWindow(win)) win.webContents.send(channel, null, ownerStamp);
        }
      } else if (channel === IM_BINDING_CHANGED) {
        const current = readImOwner();
        if (current?.dataOwnerId && isDataOwnerPushStamp(ownerStamp) &&
          matchesHostIpcOwnerStamp(current, ownerStamp)) refreshWindowBindings();
        return;
      }
      if (channel === HOST_IM_STATUS_INVALIDATED) {
        notifyImStatus(payload, ownerStamp);
        return;
      }
      if (channel === 'local-db:bots:read-state:changed') {
        const decision = acceptBotReadStateHostPush({
          incoming: ownerStamp,
          hostOwner: projectWindowOwnerStamp(),
          boundaryPending: isAppSessionBoundaryPending(),
        });
        if (!decision.forward) return;
        for (const win of BrowserWindow.getAllWindows()) {
          if (!isTrustedAppRendererWindow(win)) continue;
          if (decision.stamp === undefined) win.webContents.send(channel, payload);
          else win.webContents.send(channel, payload, decision.stamp);
        }
        return;
      }
      if (channel === 'worktree:create-progress') {
        const event = payload as { document?: unknown; sessionId?: unknown; progress?: unknown } | null;
        const waiting = typeof event?.document === 'string' ? worktreeCreates.get(event.document) : undefined;
        const current = projectWindowOwnerStamp();
        if (!waiting || waiting.signal.aborted || waiting.sender.isDestroyed() || typeof event?.sessionId !== 'string'
          || isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
          || !current.dataOwnerId || !matchesHostIpcOwnerStamp(ownerStamp, current)) return;
        const win = BrowserWindow.fromWebContents(waiting.sender);
        if (win && isTrustedAppRendererWindow(win)) {
          waiting.sender.send(channel, { sessionId: event.sessionId, progress: event.progress });
        }
        return;
      }
      if (channel === 'skillhub:install-progress') {
        skillInstallProgress.forward(payload, ownerStamp);
        return;
      }
      if (channel === HOOK_AUTHORIZATION_OPEN_CHANNEL) {
        void openHostOfficialAuthorization({
          payload, ownerStamp,
          activeOwner: isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending ? null : projectWindowOwnerStamp(),
          openExternal: url => shell.openExternal(url),
        }).catch(() => console.warn('[bootstrap-electron] official IM authorization page could not open'));
        return;
      }
      if (isHostActiveOwnerPush(channel)) {
        if (!authManager.getAuthState().ownerBoundaryPending) deliverPluginPush(channel, payload, ownerStamp);
        return;
      }
      if (channel === MAKER_PUSH.GOAL_STATUS_CHANGED) {
        const current = projectWindowOwnerStamp();
        const stamp = ownerStamp as Partial<typeof current> | undefined;
        if (!isAppSessionBoundaryPending() && current?.dataOwnerId && stamp?.dataOwnerId === current.dataOwnerId
          && stamp.ownerGeneration === current.ownerGeneration) {
          for (const win of BrowserWindow.getAllWindows()) {
            if (isTrustedAppRendererWindow(win)) win.webContents.send(channel, payload);
          }
        }
        return;
      }
      if (channel === 'skillhub:usage-analytics-refreshed' || channel === SKILLHUB_LOCAL_STATE_CHANGED) {
        forwardSkillhubRefresh(channel, ownerStamp);
        return;
      }
      if (channel === 'git-context:pr-status-changed') {
        const current = projectWindowOwnerStamp();
        if (current.dataOwnerId && matchesHostIpcOwnerStamp(ownerStamp, current)
          && !isAppSessionBoundaryPending() && !authManager.getAuthState().ownerBoundaryPending) {
          for (const win of BrowserWindow.getAllWindows()) {
            if (isTrustedAppRendererWindow(win)) win.webContents.send(channel, payload, current);
          }
        }
        return;
      }
      if (channel === 'maker:remote-ssh:status-changed' || channel === 'maker:remote-ssh:cc-mgr-upgrade-available'
        || channel === 'git-context:github-connected' || channel === 'git-context:changed' || channel === 'git-context:pr-refs-changed') {
        const current = projectWindowOwnerStamp();
        if (current.dataOwnerId && matchesHostIpcOwnerStamp(ownerStamp, current)
          && !isAppSessionBoundaryPending() && !authManager.getAuthState().ownerBoundaryPending) {
          for (const win of BrowserWindow.getAllWindows()) {
            if (isTrustedAppRendererWindow(win)) win.webContents.send(channel, payload);
          }
        }
        return;
      }
      if (channel === SKILLHUB_PUBLISH_PROGRESS) {
        const current = projectWindowOwnerStamp();
        if (!isAppSessionBoundaryPending() && !authManager.getAuthState().ownerBoundaryPending
          && current && matchesHostIpcOwnerStamp(ownerStamp, current)) {
          for (const win of BrowserWindow.getAllWindows()) {
            if (isTrustedAppRendererWindow(win)) {
              win.webContents.send(channel, { ...(payload as object), ownerStamp: current });
            }
          }
        }
        return;
      }
      if ((isHostGhostMirrorPush(channel) || (channel.startsWith('ghosts:') && ownerStamp !== undefined))
        && !matchesHostIpcOwnerStamp(ownerStamp, projectWindowOwnerStamp())) return;
      if (channel === 'ghosts:changed') {
        void ghostsSync?.refresh().catch(() => undefined);
      }
      if (isHostGhostMirrorPush(channel) || ['ghosts:changed', 'ghosts:runtime-changed', 'ghosts:card-updated', 'ghosts:notify',
        'ghosts:ui-prompts-changed',
        'ghosts:user-message-blocked', 'ghosts:user-message-rewritten', 'ghosts:hook-fused',
        'ghosts:assistant-message-rewritten', 'ghosts:assistant-message-pending',
        'local-db:recent-workdirs:changed', 'database-size-warning:changed',
        MAKER_PUSH.PROVIDER_CHANGED, MAKER_PUSH.MCP_CHANGED, MAKER_PUSH.PI_PACKAGES_CHANGED,
        MAKER_PUSH.BOT_GROUP_CHANGED, MAKER_PUSH.AUXILIARY_MODEL_HEALTH_CHANGED, APP_SETTINGS_CHANGED,
        MAKER_PUSH.BOT_GROUP_OUTBOX_CHANGED,
        MAKER_PUSH.BOT_PROFILE_CHANGED,
        MAKER_PUSH.SESSION_BACKGROUND_ACTIVITY_CHANGED,
        MAKER_PUSH.SESSION_BACKGROUND_WORK_CHANGED, MAKER_PUSH.CLAUDE_SESSION_ROUTE_CHANGED,
        MAKER_PUSH.CODEX_RUNTIME_ROUTE_CHANGED, AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL,
        'subscription-accounts:changed',
        'usage:model-pricing-changed', 'usage:reference-model-pricing-changed',
        'usage:today-spend-changed', 'usage:today-tokens-changed',
        'usage:claude-account-changed', 'usage:codex-account-changed',
        'usage:codex-provider-account-changed', 'usage:codex-account-auth-ready',
        'usage:codex-account-auth-started', 'usage:subscription-provider-account-changed',
        'usage:claude-subscription-changed', 'usage:xai-subscription-changed',
        'usage:xai-rate-limit-changed', 'usage:xai-provider-rate-limit-changed',
        'usage:session-spend-changed', 'usage:session-tokens-changed',
        'usage:message-turn-cost',
        'usage:message-model-mismatch'].includes(channel)) {
        if (channel === MAKER_PUSH.PROVIDER_CHANGED) syncRemoteProviderAccess();
        deliverPluginPush(channel, payload, ownerStamp, ghostMirrors?.applyPush);
        return;
      }
      if (relayPluginWindowOpen(channel, payload)) return;
      if (pluginViews?.receive(channel, payload)) return;
      hostPluginConfirmations.handleHostPrompt(channel, payload);
    },
    onTerminalData: (payload, ownerStamp) => {
      if (!isAppSessionBoundaryPending()) hostTerminalClient.forward('terminal:data', payload, ownerStamp);
    },
    onTerminalExit: (payload, ownerStamp) => {
      if (!isAppSessionBoundaryPending()) hostTerminalClient.forward('terminal:exit', payload, ownerStamp);
    },
    onInputProjection: (payload) => sendToAllWindows('maker:input:projection', payload),
    onScheduleEvent: (event, ownerStamp) => {
      forwardScheduleEvent({
        event,
        ownerStamp,
        boundaryPending: isAppSessionBoundaryPending(),
        currentOwner: projectWindowOwnerStamp(),
        send: payload => sendToAllWindows(MAKER_PUSH.SCHEDULE_EVENT, payload),
      });
    },
    onInteractionRequest: (payload) => sendToAllWindows('maker:interaction-request', payload),
    onInteractionDismissed: (payload) => sendToAllWindows('maker:interaction-dismissed', payload),
    onAuthChanged: (payload) => {
      void applyHostAuthStateImpl(payload as authManager.AuthState)
        .catch(() => console.warn('[host-platform] owner transition unavailable'));
    },
    broadcast: (payload) => {
      if (payload && typeof payload === 'object' && 'type' in payload && payload.type === 'error' && 'ownerStamp' in payload) {
        sendStampedSessionEvent(MAKER_PUSH.EVENT, payload, payload.ownerStamp);
        return;
      }
      sendToAllWindows(MAKER_PUSH.EVENT, payload);
    },
    onSettingsChanged: (domain, value) => {
      if (domain === 'memory') {
        const current = projectWindowOwnerStamp();
        if (!isAppSessionBoundaryPending() && isDataOwnerPushStamp(value) &&
            value.dataOwnerId === current.dataOwnerId && value.ownerGeneration === current.ownerGeneration) {
          for (const win of BrowserWindow.getAllWindows()) {
            if (isTrustedAppRendererWindow(win)) win.webContents.send(APP_SETTINGS_CHANGED, { section: 'memory', ownerStamp: value });
          }
        }
      } else if (domain === 'appearance') {
        invalidateAppearanceStoresForHost();
        publishHostAppearanceChanged(value);
      } else if (domain === 'layout') {
        sendToAllWindows('layout:changed', { layout: value });
      } else if (domain === 'shortcuts') {
        sendToAllWindows('app-shortcuts:changed', value);
      } else if (domain === 'sidebar') {
        broadcastSidebarSettingsFromFile();
      }
    },
    onSessionChanged: (event: any) => {
      if (event?.sessionAction === true) {
        sendStampedSessionEvent('local-db:sessions:patched', { sessionId: event.sessionId, patch: event.patch }, event.ownerStamp);
        return;
      }
      if (event?.action === 'create') {
        sendToAllWindows('local-db:sessions:created', {
          sessionId: event.sessionId,
          session: event.session,
          ...(event.includeArchived ? { includeArchived: true } : {}),
        });
      } else if (event?.action === 'update' || event?.patch) {
        sendToAllWindows('local-db:sessions:patched', { sessionId: event.sessionId, patch: event.patch });
      } else if (event?.action === 'delete' || event?.action === 'discard_provisional') {
        sendToAllWindows('local-db:sessions:patched', { sessionId: event.sessionId, patch: { status: 'deleted' } });
      }
    },
    onMessageCreated: (event: any) => {
      const payload = { sessionId: event?.sessionId, message: event?.message };
      if (event?.sessionAction === true) {
        sendStampedSessionEvent('local-db:messages:created', payload, event.ownerStamp);
        return;
      }
      if (isDataOwnerPushStamp(event?.ownerStamp)) sendToAllWindows('local-db:messages:created', payload, event.ownerStamp);
      else sendToAllWindows('local-db:messages:created', payload);
    },
    onMessageDeleted: event => sendToAllWindows('local-db:messages:deleted', event),
    onErrorPersisted: event => sendToAllWindows('local-db:session:error-persisted', event),
    onRightSidebarTabsChanged: event => sendToAllWindows('maker:right-sidebar-tabs:changed', event),
    onSubagentRunsChanged: event => sendToAllWindows('local-db:subagent-runs:changed', event),
    onProjectAliasesChanged: event => {
      sendToAllWindows('local-db:project-aliases:changed', {});
      if (event.catalogChanged) sendToAllWindows('local-db:recent-workdirs:changed', {});
    },
    onTaskTagsChanged: (payload, ownerStamp) => {
      sendStampedSessionEvent('local-db:task-tags:changed', payload, ownerStamp);
    },
    onError: (error) => {
      console.warn(
        '[bootstrap-electron] host event bridge disconnected:',
        error instanceof Error ? error.message : String(error),
      );
    },
  });
  ipcMain.on('host-client:observe', (event) => {
    if (!isTrustedAppRendererEvent(event) || !hostConnectionState) return;
    event.sender.send('host-client:connection', hostConnectionState);
  });
  ipcMain.on('host-client:retry', (event) => {
    if (isTrustedAppRendererEvent(event)) eventBridge.reconnect();
  });
  return true;
}

const hostClientIpcInstalled = hostClientMode && installHostClientMode();
if (!hostClientMode && ipcUsageReportFile) {
  const channelUsage = createIpcChannelUsage({
    mode: 'embedded',
    file: ipcUsageReportFile,
    registered: () => registeredIpcChannels(ipcMain),
    log: (line) => console.log(`[bootstrap-electron] ${line}`),
  });
  tapIpcChannelUsage(ipcMain, channelUsage);
  onQuit('embedded-channel-usage', () => channelUsage.flush());
}

let startPendingAccountProviderReadiness: { ownerId: string; start: () => void } | null = null;

function markMakerProviderRefreshConfigured(): void {
  makerProviderRefreshConfigured = true;
  if (!getMakerIfReady() && !isAppSessionBoundaryPending() && getActiveAppSession().dataOwnerId !== null) {
    try {
      getMakerCore();
    } catch {
      ownerBackgroundLog.warn('Host tool registration after Maker IPC configuration failed');
    }
  }
  const startPending = startPendingAccountProviderReadiness;
  startPendingAccountProviderReadiness = null;
  if (!startPending) return;
  const decision = {
    pendingOwnerId: startPending.ownerId,
    currentOwnerId: getActiveAppSession().dataOwnerId,
    boundaryPending: isAppSessionBoundaryPending(),
  };
  if (shouldFirePendingReadinessStart(decision)) {
    startPending.start();
    return;
  }
  if (shouldKeepPendingReadinessStart(decision)) {
    startPendingAccountProviderReadiness = startPending;
  }
}

async function waitForCurrentAccountProviderModelsReady(): Promise<void> {
  const ready = await ensureCurrentAccountProviderReadiness();
  if (!ready) {
    throwIpcError(
      'PRECONDITION_FAILED',
      'Account provider models are not ready for this app session; retry.',
    );
  }
}

voiceCallCoordinator.configure({
  hostSender: () => {
    const win = mainWindowRef;
    return win && !win.isDestroyed() && !win.webContents.isDestroyed() ? win.webContents.id : null;
  },
  send: (sender, channel, payload) => {
    const target = webContents.fromId(sender);
    if (target && !target.isDestroyed()) target.send(channel, payload);
  },
  onActiveChange: (active) => setMainWindowBackgroundThrottlingForVoiceCall(active),
  leaseHeld: hasVoiceConversationLease,
});

configureDesktopRemoteVoiceTransport({
  invoke: (deviceId, channel, args) =>
    remoteInvoke(deviceId, channel, args, { noResultCache: true, diagnosticSource: 'main' }),
  subscribeEvent: onRemoteVoiceCallEvent,
  subscribePushChannel: (listener) => onRemotePushChannel((deviceId, channel) => listener(deviceId, channel)),
});

let attemptStartSchedulerBarrier: Promise<void> = Promise.resolve();
const reportSchedulerStartupError = (error: unknown) => {
  console.error('[bootstrap-electron] startScheduler failed (non-fatal):', error);
};
const schedulerStartupRetry = createSchedulerStartupRetry((run) => {
  attemptStartSchedulerBarrier = attemptStartSchedulerBarrier.then(run).catch(reportSchedulerStartupError);
});

function attemptStartScheduler(): Promise<void> {
  const attempt = attemptStartSchedulerBarrier.then(() => attemptStartSchedulerOnce());
  attemptStartSchedulerBarrier = attempt.catch(() => undefined);
  return attempt;
}

async function attemptStartSchedulerOnce(): Promise<void> {
  if (hostClientMode) return;
  let maker: Maker;
  try {
    maker = getMakerCore();
  } catch (err) {
    console.log(
      '[bootstrap-electron] attemptStartScheduler: maker not ready yet, will retry on next trigger:',
      err instanceof Error ? err.message : String(err),
    );
    return;
  }
  try {
    getDbClient();
  } catch (err) {
    console.log(
      '[bootstrap-electron] attemptStartScheduler: DbClient not ready yet, will retry on next trigger:',
      err instanceof Error ? err.message : String(err),
    );
    return;
  }
  const goalGenBefore = getGoalTeardownGeneration();
  const ownerScope = activeOwnerScopeKey();
  const isCurrentOwner = () => !isQuitting && getGoalTeardownGeneration() === goalGenBefore
    && activeOwnerScopeKey() === ownerScope;
  await waitForInitialCustomMcpRefresh();
  if (!isCurrentOwner()) {
    console.log('[bootstrap-electron] attemptStartScheduler: teardown raced await, aborting');
    return;
  }
  const automationGitBaselineHooks = createAutomationUserTurnGitBaselineHooks();
  const startForOwner = async () => {
    await restoreUsageLimitWaits();
    if (!isCurrentOwner()) return;
    await restoreNetworkRecoveryWaits();
    if (!isCurrentOwner()) return;
    const scheduler = await startScheduler({
      refreshSchedulePr,
      readPrMergedAt,
      readCachedPrMergedAt,
      maker,
      getDb: () => getDbClient().drizzle,
      getMainWindow: () => mainWindowRef,
      feishuIm,
      logger: createSchedulerLogger('scheduler-host'),
      ...automationGitBaselineHooks,
      screenControlPoint: screenGhostControlPoint,
      onPluginControlApplied: (pluginId, source) => recordAcceptedPluginUsage(pluginId, 'control-point', source),
      resolvePreRunPlugin: (pluginId) => resolveGhostControlPointPlugin('will-schedule-run', pluginId),
      diagnosePreRunHookFailure: (command) =>
        diagnoseScheduleHookPluginForActiveOwner(command, async (pluginId) =>
          (await getPluginMarketService().detail(pluginId, { usage: 'none' })).name || undefined),
      resolvePluginSkillProjection: getActiveOwnerPluginSkillProjection,
    });
    if (!isCurrentOwner()) {
      console.log(
        '[bootstrap-electron] attemptStartScheduler: teardown raced scheduler start, aborting stale scheduler attach',
      );
      await resetScheduler();
      return;
    }
    if (!_scheduleIpcRegistered.has(scheduler)) {
      scheduler.on('changed', event => {
        void reconcileScheduledUsageLimitWaits(event.scheduleId).catch(error =>
          console.warn('[usage-limit] schedule reconciliation failed', error));
        void reconcileScheduledNetworkRecoveryWaits(event.scheduleId).catch(error =>
          console.warn('[network-recovery] schedule reconciliation failed', error));
      });
      attachSchedulerEventListeners(scheduler, getScheduleStorage());
      attachProjectAutomationEventListeners(getProjectAutomationLoader());
      _scheduleIpcRegistered.add(scheduler);
    }
    void import('./maker-ipc/botV2Migration.js')
      .then(({ migrateTeammatesToV2 }) => migrateTeammatesToV2())
      .then(() => isCurrentOwner() ? routineHandover.upgraded() : undefined)
      .catch(error => console.warn('[bootstrap-electron] teammate V2 upgrade not started', error));
    void import('./bot-import/host.js')
      .then(({ recoverCompanionImports }) => recoverCompanionImports())
      .catch(error => console.warn('[bootstrap-electron] companion import recovery not started', error));
  };
  await schedulerStartupRetry.start({
    start: startForOwner,
    isCurrent: () => isCurrentOwner() && !isAppSessionBoundaryPending() && !getSchedulerIfInitialized(),
    onError: reportSchedulerStartupError,
  });
  if (!isCurrentOwner()) {
    console.log(
      '[bootstrap-electron] attemptStartScheduler: teardown raced scheduler start, aborting stale account startup',
    );
    return;
  }
  try {
    startGoalController({
      maker,
      recyclePiRuntimeIfResourcesDrifted: async (sessionId) => {
        const live = maker.getSession(sessionId);
        if (!live) return false;
        return maker.recyclePiRuntimeIfResourcesDrifted(live);
      },
      getDb: () => getDbClient().drizzle,
      broadcastStatus: broadcastGoalStatus,
      ...automationGitBaselineHooks,
    });
  } catch (err) {
    console.error('[bootstrap-electron] startGoalController failed (non-fatal):', err);
  }
  try {
    const learnMarketService = createDesktopSkillhubMarketService();
    startLearnHost({
      maker,
      broadcast: broadcastLearnEvent,
      admitPluginEngine: admitLocalPluginEngineSwitchTarget,
      fetchHubSkill: (slug, catalogScope) =>
        fetchHubSkillReference(learnMarketService, slug, catalogScope),
      ...automationGitBaselineHooks,
    });
  } catch (err) {
    console.error('[bootstrap-electron] startLearnHost failed (non-fatal):', err);
  }
  if (!isCurrentOwner()) return;
  void runStartupInterruptedAutoResumeForActiveOwner().catch((err) => {
    console.warn('[bootstrap-electron] startup interrupted auto-resume failed (non-fatal):', err);
  });
  void resumeStartupQueuedSessionsForCurrentOwner();
}

const _scheduleIpcRegistered = new WeakSet<object>();

function isChatEmbeddingAvailable(): boolean {
  try {
    return isCindyEmbeddingModelAvailable(getDesktopSelectableCatalog(), CHAT_EMBED_MODEL_ID);
  } catch {
    return false;
  }
}

function chatEmbeddingDefaultContext() {
  const state = authManager.getAuthState();
  return {
    mode: state.mode,
    isAuthenticated: state.isAuthenticated,
    userId: state.user?.id ?? null,
    membershipKind: state.user?.membershipKind ?? null,
  };
}

function isLocalChatEmbeddingEnabled(): boolean {
  return !hostClientMode && isChatEmbeddingAvailable()
    && readChatEmbeddingSettings(chatEmbeddingDefaultContext()).enabled;
}

function assertCompactionMutationOwner(raw: unknown): void {
  const expected = parseChatEmbeddingOwnerStamp(raw);
  if (!expected) {
    throwIpcError('INVALID_PARAMS', 'compaction owner stamp required');
  }
  if (
    !isChatEmbeddingOwnerStampCurrent(
      expected,
      getActiveDataOwnerPushStamp(),
      isAppSessionBoundaryPending(),
    )
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Compaction setting belongs to a stale account session.');
  }
}

function attemptStartEmbeddingHost(): void {
  const chatAvailable = isChatEmbeddingAvailable();
  setEmbeddingSourceSuspended('chat', !chatAvailable);
  const chatEnabled = isLocalChatEmbeddingEnabled();
  if (!chatEnabled && !isPluginVectorConsumerActive()) {
    console.log(
      '[bootstrap-electron] no embedding consumer active (chat off, no plugin vector); embeddingHost not started',
    );
    return;
  }
  let service: EmbeddingService;
  if (isEmbeddingHostStarted()) {
    service = getEmbeddingService();
  } else {
    try {
      getDbClient();
    } catch (err) {
      console.log(
        '[bootstrap-electron] attemptStartEmbeddingHost: DbClient not ready yet:',
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    try {
      service = startEmbeddingHost({
        getDbClient: () => getDbClient(),
        isVecAvailable: () => {
          try {
            return getDbClient().vecAvailable;
          } catch {
            return false;
          }
        },
        getApiKey: () => readClaudeApiKey(),
        gatewayBaseUrl: () => effectiveXdGatewayBaseUrl(),
        fetchImpl: withCindyGatewayKeyRejectionReport(outboundFetch),
        log: createSchedulerLogger('embeddingHost'),
      });
    } catch (err) {
      console.error('[bootstrap-electron] startEmbeddingHost failed (non-fatal):', err);
      return;
    }
  }
  if (chatEnabled) {
    try {
      setupChatHistoryEmbedder({
        service,
        getDbClient: () => getDbClient(),
        log: createSchedulerLogger('chatHistoryEmbedder'),
      });
      setChatEmbeddingEnabled(true);
    } catch (err) {
      console.error('[bootstrap-electron] setupChatHistoryEmbedder failed (non-fatal):', err);
    }
  }
}

registerEmbeddingHostLazyStart(attemptStartEmbeddingHost);

let chatEmbeddingRuntimeReconcile: Promise<void> = Promise.resolve();

function scheduleChatEmbeddingRuntimeReconcile(): Promise<void> {
  const chatAvailable = isChatEmbeddingAvailable();
  const chatEnabled = isLocalChatEmbeddingEnabled();
  setEmbeddingSourceSuspended('chat', !chatAvailable);
  if (!chatEnabled) setChatEmbeddingEnabled(false);
  chatEmbeddingRuntimeReconcile = chatEmbeddingRuntimeReconcile
    .then(async () => {
      if (isLocalChatEmbeddingEnabled()) {
        attemptStartEmbeddingHost();
      } else {
        await shutdownChatEmbeddingConsumer();
      }
    })
    .catch((err: unknown) => {
      createSchedulerLogger('chat-embedding-runtime').error('reconcile failed', {
        error: String(err),
      });
    });
  return chatEmbeddingRuntimeReconcile;
}

setProviderAccessRuntimeRefreshListener(scheduleChatEmbeddingRuntimeReconcile);

function broadcastChatEmbeddingSettingsChanged(): void {
  const stamp = getActiveDataOwnerPushStamp();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(MAKER_PUSH.CHAT_EMBEDDING_CHANGED, stamp);
    }
  }
}

const chatEmbeddingSettingsWatcher = createChatEmbeddingSettingsWatcher(() => {
  void scheduleChatEmbeddingRuntimeReconcile().finally(() => {
    broadcastChatEmbeddingSettingsChanged();
  });
});

function rebindChatEmbeddingSettingsWatcher(): void {
  if (hostClientMode) return;
  chatEmbeddingSettingsWatcher.rebind(ownerScopedUserDataPath('chat-embedding-settings.json'));
}

const chatEmbeddingControl = createChatEmbeddingControl({
  store: chatEmbeddingSettingsStore,
  context: chatEmbeddingDefaultContext,
  available: isChatEmbeddingAvailable,
  owner: getActiveDataOwnerPushStamp,
  boundaryPending: isAppSessionBoundaryPending,
  reconcile: scheduleChatEmbeddingRuntimeReconcile,
  logPersistError: (message, error) => createSchedulerLogger('chat-embedding-settings').error(
    message, { error: error instanceof Error ? error.message : String(error) },
  ),
});

onQuit('chat-embedding-settings-watcher', () => chatEmbeddingSettingsWatcher.dispose());
onQuit('path-watch-host', disposePathWatchHost);
onQuit('workdir-probe-host', () => workdirProbeHostClient.dispose(), 'sync');

async function shutdownChatEmbeddingConsumer(): Promise<void> {
  setChatEmbeddingEnabled(false);
  if (!(await stopEmbeddingHostIfNoPluginVectorConsumer())) {
    console.log(
      '[bootstrap-electron] chat embedding off; embeddingHost kept alive for plugin vector consumer',
    );
    return;
  }
  resetChatEmbedderCache();
}

import {
  initLogger,
  writeFromRenderer,
  setLogLevel,
  getLogLevel,
  keepRecentSync,
  keepRecentSessionCcDebugSync,
  createLogger,
  getLogDir,
  setCcDebugTailingEnabled,
  type LogLevel,
} from './logger.js';
initLogger({
  isPackaged: app.isPackaged,
  userDataDir: app.getPath('userData'),
  version: app.getVersion(),
});
const dbClientLog = createLogger('DbClient');
configureMigrationRuntime({
  drizzleDir: resolveDesktopDrizzleDir(app.isPackaged),
  isPackaged: app.isPackaged,
});
configureSqliteVecExtPath(resolveDesktopSqliteVecExtPath(app.isPackaged));
configureWorktreeStoreDbSync(setWorktreePathInDb);
configureUiText((key, fallback) => {
  const localized = t(key);
  return localized === key ? fallback : localized;
});
configureLocalDbHostUi({
  ...configureBetaRecovery(hostClientMode),
  isPackaged: () => app.isPackaged,
  reportFatal: (title, detail, code) => {
    if (!shouldShowNativeFatalDialog(code)) {
      console.error(JSON.stringify({ event: 'localDb.fatal.rendererOwned', code, title, detail }));
      return;
    }
    try {
      const offerRecovery = isBetaRecoveryAvailable();
      const choice = dialog.showMessageBoxSync({
        type: 'error',
        title,
        message: title,
        detail: code === 'DB_CORRUPT_NO_BACKUP'
          ? detail
          : `${detail}\n\n请重启应用，或在系统资源管理器中打开数据目录手动处理。`,
        buttons: offerRecovery ? ['好的', t('settings.betaChannel.recovery.preview')] : ['好的'],
        cancelId: 0,
        defaultId: 0,
      });
      if (offerRecovery && choice === 1) void launchStartupBetaRecovery();
    } catch (error) {
      console.error('showFatalDialog failed', error);
    }
  },
  broadcast: (channel, payload) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(channel, payload);
      } catch {
      }
    }
  },
  exitApp: (code) => app.exit(code),
  showMessageBoxSync: (options) => dialog.showMessageBoxSync({
    type: 'warning',
    title: '本地 DB schema 仍有残留不一致',
    message: '反射自愈无法修复以下不一致(改类型 / 删列 / 缺 NOT NULL 列等):',
    detail: '选「Nuke 重建」会把当前 DB 改名为 .bak.nuke-<时间>(永久保留)；选「忽略继续」会带着不一致启动。',
    buttons: options.buttons,
    defaultId: options.defaultId ?? 0,
    cancelId: options.cancelId ?? 1,
  }),
  showInfo: (title, message) => {
    dialog.showMessageBoxSync({ type: 'info', title, message, buttons: ['好的'] });
  },
  runStartupSlimming: (args) => runPendingDbSlimmingAtStartup({
    ...args,
    loadVectorExtension: (maintenanceDb) => loadSqliteVec(maintenanceDb).loaded,
    log: console as never,
  }),
});
const authBoundaryLog = createLogger('auth-boundary');
const authBoundaryPurgeLog = createLogger('auth-boundary:mirror-cache-purge');
const rendererGuardLog = createLogger('renderer-guard');
const safeStorageReadLog = createLogger('safe-storage:read');
const rendererConsoleLog = createLogger('renderer-console');
const updatePresentationLog = createLogger('update-presentation');
const voicePowerBroadcastLog = createLogger('voice-input-power');
const sessionDragPreviewLog = createLogger('session-drag-preview');
const windowDragLog = createLogger('window-drag');
const piSubagentLog = createLogger('pi-subagent');
let rendererBootGuard: RendererBootGuard | null = null;

const lifecycleDbClientManager = createLifecycleDbClientManager({
  closeMainDb: (userId) => {
    localDbCloseDb({ skipOptimize: true, recoverRuntimeCorruptionForUserId: userId });
  },
  quarantineMainDb: (userId, error) => {
    localDbMarkRuntimeDbCorrupt(userId, error);
  },
  getCurrentDbPath: localDbGetCurrentDbPath,
  createWorkerClient: createDbClient,
  createInprocClient: (options) => createInprocDbClient(options),
  setCurrentDbClient(client, userId) {
    setCurrentDbClient(client, userId);
    if (!hostClientMode) usageReporting.prepareTokenReporting();
  },
  clearCurrentDbClient(client) {
    if (!client || tryGetDbClient() === client) stopVideoSettlementRecovery();
    clearCurrentDbClient(client);
  },
  log: dbClientLog,
});

async function ensureLifecycleDbClient(userId: string) {
  const ownerStamp = getActiveDataOwnerPushStamp();
  const result = await lifecycleDbClientManager.ensure(userId, {
    onCorruption: () => {
      const current = getActiveDataOwnerPushStamp();
      if (ownerStamp.dataOwnerId !== userId || current.dataOwnerId !== userId
        || current.ownerGeneration !== ownerStamp.ownerGeneration) return;
      notifyRuntimeDbCorruption(ownerStamp, (stamp) => localDbHostUi().broadcast('local-db:runtime-corruption', stamp));
    },
    drizzleDir: getDrizzleDir(),
    sqliteVecExtPath: resolveSqliteVecExtPath(),
    nativeBinding: resolveBetterSqliteNativeBinding() ?? undefined,
    betterSqliteModulePath: resolveBetterSqliteModuleEntry(),
  });
  await ensureSessionFlagRegistryLoaded();
  return result;
}

const AUTH_BOUNDARY_WAIT_TIMEOUT_MS = 10_000;

async function withAuthBoundaryTimeout<T>(label: string, task: () => Promise<T>, timeoutMs = AUTH_BOUNDARY_WAIT_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      task(),
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function teardownGhostProjectionBoundary(reason: string): Promise<void> {
  const failures: unknown[] = [];
  const run = async (label: string, task: () => Promise<void>): Promise<void> => {
    try {
      await task();
    } catch (error) {
      failures.push(error);
      authBoundaryLog.error(`${label} on ${reason} failed`, error);
    }
  };

  await run('interruptGhostCallsForAccountBoundary', () =>
    withAuthBoundaryTimeout('interrupt Ghost calls', interruptGhostCallsForAccountBoundary,
      PLUGIN_RETIREMENT_TIMEOUT_MS + AUTH_BOUNDARY_WAIT_TIMEOUT_MS),
  );
  await run('waitForGhostMutations', () =>
    withAuthBoundaryTimeout('wait for Ghost mutations', waitForGhostMutations),
  );
  await run('suspendAllGhosts', suspendAllGhosts);

  if (failures.length > 0) {
    throw new AggregateError(failures, `Ghost projection teardown on ${reason} was incomplete`);
  }
}

class PiSubagentAccountBoundaryError extends Error {
  readonly code = 'SUBAGENT_BOUNDARY_BLOCKED' as const;

  constructor(
    reason: string,
    override readonly cause?: unknown,
    detail = 'PI Subagent runners could not be confirmed stopped',
  ) {
    super(
      `${detail} on ${reason}; ` +
        "account switch aborted so the outgoing account's credentials are not left in use",
    );
    this.name = 'PiSubagentAccountBoundaryError';
  }
}

let accountBoundaryAbortedMidTeardown: string | null = null;

function markAccountBoundaryAbortedMidTeardown(reason: string): void {
  if (accountBoundaryAbortedMidTeardown !== null) return;
  accountBoundaryAbortedMidTeardown = reason;
  authBoundaryLog.error(
    `account handover on ${reason} was aborted after teardown had already run — this ` +
      'account keeps its custom provider catalog cleared and its IM, scheduler, ' +
      'embedding, Ghost projection and Learn services stopped until the app is ' +
      'restarted or a later handover succeeds',
  );
}

export function __accountBoundaryAbortedMidTeardownForTests(): string | null {
  return accountBoundaryAbortedMidTeardown;
}

function clearAccountBoundaryAbortMark(): void {
  accountBoundaryAbortedMidTeardown = null;
}

let desktopTurn: ReturnType<typeof createDesktopTurnProvisioner> | undefined;

async function teardownAuthAccountBoundary(reason: string): Promise<void> {
  schedulerStartupRetry.cancel();
  remoteDesktopViewerWindows.reset();
  deviceTerminalWindows.reset();
  cloudLoginWindowLifecycle.reset();
  const blockingFailures: unknown[] = [];
  const goalDispose = resetGoalController();
  let agentIslandService: ReturnType<typeof getAgentIslandService> | undefined;
  let releaseBoundaryLaunchFence: (() => Promise<void>) | null = null;
  try {
    releaseBoundaryLaunchFence = await acquirePiSubagentLaunchFence(
      path.join(app.getPath('userData'), 'pi-agent-home'),
    );
  } catch (err) {
    try {
      await goalDispose;
    } catch (disposeErr) {
      authBoundaryLog.error(`resetGoalController on ${reason} failed (non-fatal):`, disposeErr);
    }
    try {
      const maker = getMakerCore();
      const automationGitBaselineHooks = createAutomationUserTurnGitBaselineHooks();
      startGoalController({
        maker,
        recyclePiRuntimeIfResourcesDrifted: async (sessionId) => {
          const live = maker.getSession(sessionId);
          if (!live) return false;
          return maker.recyclePiRuntimeIfResourcesDrifted(live);
        },
        getDb: () => getDbClient().drizzle,
        broadcastStatus: broadcastGoalStatus,
        ...automationGitBaselineHooks,
      });
      void attemptStartScheduler();
    } catch (restoreErr) {
      authBoundaryLog.error(
        `restore GoalController after launch-fence failure on ${reason} failed:`,
        restoreErr,
      );
    }
    throw new PiSubagentAccountBoundaryError(
      reason,
      err,
      'the PI Subagent launch fence could not be raised',
    );
  }
  try {
    await goalDispose;
  } catch (err) {
    authBoundaryLog.error(`resetGoalController on ${reason} failed (non-fatal):`, err);
  }
  try {
    await desktopTurn?.revoke();
    suspendInputDeviceTaskSlots();
    try {
      await withAuthBoundaryTimeout(
        'wait for turn change-set actions',
        waitForTurnChangeSetActions,
      );
    } catch (error) {
      blockingFailures.push(error);
      authBoundaryLog.error(`waitForTurnChangeSetActions on ${reason} failed`, error);
    }
    skillhubAutoSyncService.cancelInFlight();
    setCustomProviders([]);
    accountProviderReadinessArm.clear();
    startPendingAccountProviderReadiness = null;
    accountProviderReadinessBarrier.invalidateAdoption();
    clearModelVisibilityMirror();
    try {
      await drainPurgeQueue();
    } catch (err) {
      authBoundaryPurgeLog.warn(`drain mirror cache purge queue on ${reason} failed:`, err);
    }
    try {
      await getMirrorCache().clearAll();
    } catch (err) {
      authBoundaryPurgeLog.error(`clear device-link mirror cache on ${reason} failed:`, err);
      if (err instanceof MirrorCachePurgeError) {
        await enqueuePurge(err.root, err.remaining, err.barriers, err.tombstones).catch(
          (enqueueErr: unknown) => {
            authBoundaryPurgeLog.error('failed to enqueue mirror cache purge retry:', enqueueErr);
          },
        );
      }
    }
    try {
      await getOfflineInboxIntentStore().clearAll();
    } catch (err) {
      authBoundaryPurgeLog.warn(`clear offline inbox intents on ${reason} failed:`, err);
    }
    try {
      await Promise.all([
        projectIconCache.clearAll(),
        remotePluginIconCache.clearAll(),
      ]);
    } catch (err) {
      authBoundaryPurgeLog.warn(`clear cached remote icons on ${reason} failed:`, err);
    }
    try {
      await stopHookControlAccount();
    } catch (err) {
      authBoundaryLog.error(`stopHookControlAccount on ${reason} failed (non-fatal):`, err);
    } finally {
      resetHookControlOwnerBoundary({ clearPersisted: reason === 'account-deletion' });
    }
    try {
      await teardownGhostProjectionBoundary(reason);
    } catch (error) {
      blockingFailures.push(error);
    }
    try {
      await stopImConnection(reason);
    } catch (err) {
      authBoundaryLog.error(`stopImConnection on ${reason} failed (non-fatal):`, err);
    }
    cancelStartupQueuedSessionResumes();
    suspendUsageLimitWaits();
    cancelStartupInterruptedAutoResume();
    suspendNetworkRecoveryWaits();
    resetSchedulerReady();
    await flushUsageLimitWaits();
    await flushNetworkRecoveryWaits();
    agentIslandService = getAgentIslandService();
    agentIslandService?.resetRuntimeState();
    try {
      await resetScheduler();
    } catch (err) {
      authBoundaryLog.error(`resetScheduler on ${reason} failed (non-fatal):`, err);
    }
    try {
      const { stopGlobalMemoryTidy } = await import('./maker-ipc/globalMemoryTidyRuntime.js');
      stopGlobalMemoryTidy();
    } catch (err) {
      authBoundaryLog.error(`stopGlobalMemoryTidy on ${reason} failed (non-fatal):`, err);
    }
    try {
      await stopEmbeddingHost();
    } catch (err) {
      authBoundaryLog.error(`stopEmbeddingHost on ${reason} failed (non-fatal):`, err);
    }
    try {
      resetChatEmbedderCache();
    } catch (err) {
      authBoundaryLog.error(
        `[bootstrap-electron] resetChatEmbedderCache on ${reason} failed (non-fatal):`,
        err,
      );
    }
    try {
      await resetLearnController();
    } catch (err) {
      authBoundaryLog.error(`resetLearnController on ${reason} failed (non-fatal):`, err);
    }
    clearDeferredCodexRestartForOwnerBoundary();
    clearWorkingDirectoryRecoveryForOwnerBoundary();
    disposeRemoteStartupRecoveriesForOwnerBoundary();
    stopOrcaRemoteWorkersForOwnerBoundary();
    resetAgentPrewarmerForOwnerBoundary();
    const releaseEndedSuppression = beginSessionTurnEndedSuppression();
    try {
      try {
        await resetGoalController();
      } catch (err) {
        authBoundaryLog.error(`resetGoalController on ${reason} failed (non-fatal):`, err);
      }
      let shutdownRan = false;
      let retainedPiSessions = 0;
      try {
        const maker = getMakerIfReady();
        if (maker) shutdownRan = true;
        await disposeLocalAgentHost();
        const shutdownReport = maker
          ? await maker.shutdown({ reason: 'account-boundary' })
          : undefined;
        const piSessionFailures = (shutdownReport?.sessionFailures ?? []).filter(
          (failure) => failure.agentKind === 'pi',
        );
        retainedPiSessions = piSessionFailures.length;
        for (const failure of piSessionFailures) {
          authBoundaryLog.error(
            `PI session ${failure.sessionId} failed to detach on ${reason}:`,
            failure.error,
          );
        }
        const stopped = await stopAllPiSubagentRunsForExit(
          path.join(app.getPath('userData'), 'pi-agent-home'),
          undefined,
          {
            hostPid: process.pid,
            killUnresponsiveRunners: true,
            onCorruptRunRecovered: (event) => {
              piSubagentLog.warn(
                `backed up and recovered dead corrupt PI Subagent status on ${reason}: `
                + `runId=${event.runId} reason=${event.reason} sizeBytes=${event.sizeBytes} backup=${event.backupFileName}`,
              );
            },
          },
        ).catch((err: unknown) => {
          throw new PiSubagentAccountBoundaryError(reason, err);
        });
        if (!stopped) throw new PiSubagentAccountBoundaryError(reason);
        if (piSessionFailures.length > 0) {
          throw new PiSubagentAccountBoundaryError(
            reason,
            piSessionFailures[0]?.error,
            `${piSessionFailures.length} PI session(s) could not be torn down`,
          );
        }
        resetMaker();
      } catch (err) {
        if (err instanceof PiSubagentAccountBoundaryError) {
          authBoundaryLog.error(`${err.message} (cause:`, err.cause, ')');
          if (shutdownRan && retainedPiSessions === 0) resetMaker();
          markAccountBoundaryAbortedMidTeardown(reason);
          throw err;
        }
        authBoundaryLog.error(`maker shutdown on ${reason} failed (non-fatal):`, err);
        resetMaker();
      }
      try {
        await shutdownPiEnvironment();
      } catch (err) {
        authBoundaryLog.error(`shutdownPiEnvironment on ${reason} failed (non-fatal):`, err);
      }
      await closeSharedTasksBeforeAccountHandover({
        closeSharedTasks: closeSharedTasksBeforeLogout,
        releaseOwnership: releaseDeviceLinkOwnershipBeforeLogout,
        onClosureFailure: () => markAccountBoundaryAbortedMidTeardown(reason),
        onReleaseFailure: (err) => authBoundaryLog.error(
          `[bootstrap-electron] release device-link ownership on ${reason} failed (non-fatal):`, err,
        ),
      });
      await flushPluginTaskLifecycle();
      await flushPluginUsageLifecycle();
      await flushSessionPiTurnUsage();
      await lifecycleDbClientManager.dispose(reason);
    } finally {
      releaseEndedSuppression();
    }
  } finally {
    const releaseFence = releaseBoundaryLaunchFence;
    releaseBoundaryLaunchFence = null;
    await releaseFence?.().catch(() => undefined);
  }
  await closeSharedTasksBeforeAccountHandover({
    closeSharedTasks: closeSharedTasksBeforeLogout,
    releaseOwnership: releaseDeviceLinkOwnershipBeforeLogout,
    onClosureFailure: () => markAccountBoundaryAbortedMidTeardown(reason),
    onReleaseFailure: (err) => authBoundaryLog.error(
      `[bootstrap-electron] release device-link ownership on ${reason} failed (non-fatal):`, err,
    ),
  });
  try {
    await flushPluginTaskLifecycle();
    await flushPluginUsageLifecycle();
    await flushSessionPiTurnUsage();
    await lifecycleDbClientManager.dispose(reason);
  } finally {
    try {
      localDbCloseDb();
    } catch (error) {
      blockingFailures.push(error);
      authBoundaryLog.error(`close local DB on ${reason} failed`, error);
    }
    agentIslandService?.resetRuntimeState();
  }

  if (blockingFailures.length > 0) {
    throw new AggregateError(
      blockingFailures,
      `account boundary teardown on ${reason} was incomplete`,
    );
  }
  clearAccountBoundaryAbortMark();
}

authManager.setAccountSwitchTeardown(async () => {
  await teardownAuthAccountBoundary('runtime-replacement-account-switch');
});
authManager.setAuthSessionTeardown(teardownAuthAccountBoundary);
authManager.setProjectionRepairTeardown(teardownGhostProjectionBoundary);

if (!hostClientMode) {
  void clearStalePiSubagentLaunchFence(path.join(app.getPath('userData'), 'pi-agent-home')).catch(
    (err: unknown) => {
      piSubagentLog.warn('stale Subagent launch fence cleanup failed (non-fatal):', err);
    },
  );
}

function syncEngineRootProcessMarkers(): void {
  try {
    registerEngineRootMarkers(engineRoot());
  } catch {
    registerEngineRootMarkers('');
  }
}

syncEngineRootProcessMarkers();
void reapHistoricalClaudeOrphans().catch((err: unknown) => {
  createLogger('claude-orphan-reaper').warn('initial reap threw', { error: String(err) });
});

function listLocalWindowsAgentProcesses(): RegisteredLocalAgentProcess[] {
  if (process.platform !== 'win32') return [];
  const registered = listRegisteredLocalAgentProcesses();
  if (registered.length === 0) return [];
  const hasClaude = registered.some((entry) => entry.kind === 'claude');
  const hasCodex = registered.some((entry) => entry.kind === 'codex');
  const claude = hasClaude ? localEngine('claude-code') : undefined;
  const codex = hasCodex ? localEngine('codex') : undefined;
  return registered.flatMap((entry) => {
    const selected = entry.kind === 'claude' ? claude : codex;
    if (selected === undefined) return [];
    const executablePath = entry.executablePath ?? selected?.binary;
    if (!executablePath) return [];
    return [{ pid: entry.pid, kind: entry.kind, executablePath }];
  });
}

try {
  startDesktopAgentProcessPriorityWatcher({
    listAcpHarnessPids: peekLivePluginHarnessPids,
    listLocalAgentProcesses: listLocalWindowsAgentProcesses,
    listTaskExecutorProcesses,
    listDetachedCommandGroups,
  });
} catch (err) {
  createLogger('agent-process-priority').warn('watcher start threw', { error: String(err) });
}

try {
  const eventLoopLagMonitor = createEventLoopLagMonitor({
    logger: createLogger('event-loop-lag'),
  });
  onQuit('event-loop-lag-monitor', () => eventLoopLagMonitor.stop(), 'sync');
  setLagSource(() => eventLoopLagMonitor.snapshot().lastLagAt);
} catch (err) {
  createLogger('event-loop-lag').warn('monitor start threw', {
    error: err instanceof Error ? err.name : typeof err,
  });
}

if (!app.isPackaged) {
  const cdpPortOverride = process.env.XDT_CDP_PORT;
  const cdpPort = cdpPortOverride && /^\d{2,5}$/.test(cdpPortOverride) ? cdpPortOverride : '9222';
  app.commandLine.appendSwitch('remote-debugging-port', cdpPort);
}

installWebviewHardener();

setLoginCaptchaOriginResolver(() => {
  const origins = new Set<string>();
  for (const realm of ['cn', 'global'] as const) {
    try {
      origins.add(new URL(getClientEndpointForRealm(realm, 'authApiBaseUrl')).origin);
    } catch {
    }
  }
  return [...origins];
});

resetRsbWindowSettingsForStartup();
const rsbWindowController = new RsbWindowController({
  settings: { read: readRsbWindowSettings, writePatch: writeRsbWindowSettingsPatch },
  createWindow: () => createRightSidebarWindow(),
  getMainWindow: () => mainWindowRef,
  broadcastState: state => broadcastRsbWindowState(BrowserWindow.getAllWindows(), state),
  sendToWindow: (win, channel, payload) => {
    try {
      win.webContents.send(channel, payload);
    } catch {
    }
  },
  contextChannel: MAKER_PUSH.RSB_WINDOW_CONTEXT_CHANGED,
  commandChannel: MAKER_PUSH.RSB_WINDOW_COMMAND,
  tabHandoffChannel: MAKER_PUSH.RSB_WINDOW_TAB_HANDOFF,
  isQuitting: () => isQuitting,
  canCloseWindow: () => !hasActiveRsbNativePopupSurfaces(),
  resolveHostContext: resolveRsbHostContextFromSession,
  log: createLogger('right-sidebar-window-controller'),
});
registerRsbWindowIpc({
  controller: rsbWindowController,
  getMainWindow: () => mainWindowRef,
});


const sidebarTabWindowsController = new SidebarTabWindowsController({
  createWindow: (cascadeIndex) => createSidebarTabWindow(cascadeIndex),
  enableSpareReplenish: false,
  positionWindow: (win, point) => {
    const bounds = win.getBounds();
    const workArea = screen.getDisplayNearestPoint(point).workArea;
    win.setBounds(
      resolveWindowBoundsNearPoint(point, { width: bounds.width, height: bounds.height }, workArea),
    );
  },
  broadcastState: (state) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(MAKER_PUSH.SIDEBAR_TAB_WINDOW_STATE_CHANGED, state);
      } catch {
      }
    }
  },
  sendToWindow: (win, channel, payload) => {
    try {
      win.webContents.send(channel, payload);
    } catch {
    }
  },
  notifyTabReturned: (payload) => {
    const main = mainWindowRef;
    if (!main || main.isDestroyed()) return;
    try {
      main.webContents.send(MAKER_PUSH.SIDEBAR_TAB_WINDOW_TAB_RETURNED, payload);
    } catch {
    }
  },
  isQuitting: () => isQuitting,
  log: createLogger('sidebar-tab-window-controller'),
});
registerSidebarTabWindowIpc({
  controller: sidebarTabWindowsController,
  getMainWindow: () => mainWindowRef,
  isGroupSidebar: sender => {
    const session = rsbWindowController.getContext()?.sessionId;
    return !!session?.startsWith('bot-group:') && rsbWindowController.getHandoffWindowForSession(session)?.webContents === sender;
  },
});
setRightSidebarTabsChangeBroadcaster((sessionId, senderWebContentsId) => {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.id === senderWebContentsId) continue;
    try {
      win.webContents.send(MAKER_PUSH.RIGHT_SIDEBAR_TABS_CHANGED, { sessionId });
    } catch {
    }
  }
});

const resourceUsageWindowController = new ResourceUsageWindowController({
  createWindow: () => {
    const owner = mainWindowRef;
    return createResourceUsageWindow(owner && !owner.isDestroyed() ? owner : undefined);
  },
  isOpenSender: (sender) =>
    isResourceUsageOpenSender({
      sender,
      mainWindow: mainWindowRef,
      senderWindow: BrowserWindow.fromWebContents(sender),
      isSecondaryAppWindow,
    }),
  getOwnerWindow: (sender) => {
    const senderWindow = BrowserWindow.fromWebContents(sender);
    if (senderWindow && !senderWindow.isDestroyed()) return senderWindow;
    const owner = mainWindowRef;
    if (!owner || owner.isDestroyed()) return null;
    return owner;
  },
});
async function monitoredSessionTitle(id: string): Promise<string | null> {
  const row = await getSessionRowSnapshot(id);
  if (!row || row.status === 'deleted') return null;
  return row.title?.trim() || t('ui.untitledTask');
}

registerResourceUsageWindowIpc({
  controller: resourceUsageWindowController,
  navigation: {
    registration: resolveAgentProcessRegistration,
    available: async (id) => !!(await monitoredSessionTitle(id)),
    openSession: (id) => openMainWindowSession(id, { focus: true }),
  },
});
const viewerRelay = hostClientMode
  ? createViewerRelay(() => hostManagementIpcProxy, sender => capturePickerDocument?.(sender))
  : undefined;
const remoteDesktopViewerWindows = new RemoteDesktopViewerWindows(
  (sender) =>
    isResourceUsageOpenSender({
      sender,
      mainWindow: mainWindowRef,
      senderWindow: BrowserWindow.fromWebContents(sender),
      isSecondaryAppWindow,
    }),
  (sender) => !!mainWindowRef && !mainWindowRef.isDestroyed() && mainWindowRef.webContents === sender,
  undefined,
  false,
  viewerRelay,
);
remoteDesktopViewerWindows.register(pluginLiveScreenViews);
function readViewerResumeOwnerKey(): string | null {
  const account = authManager.getCurrentUserId();
  if (!account || !authManager.getAuthState().isAuthenticated || !getAppCapabilities().canUseDeviceLink) {
    return null;
  }
  const dataOwner = getActiveAppSession().dataOwnerId;
  return dataOwner ? JSON.stringify([authManager.getActiveAuthRealm(), account, dataOwner]) : null;
}

const viewerResumeReadyWindows = new WeakSet<BrowserWindow>();
const attemptViewerUpgradeResume = createViewerUpgradeResumeAttempt(() => {
  if (isQuitting || getDeviceLinkStatus() !== 'online' || remoteDesktopViewerWindows.getPrimaryActiveTarget()) {
    return null;
  }
  const window = mainWindowRef;
  const ownerKey = readViewerResumeOwnerKey();
  if (!ownerKey || !window || !viewerResumeReadyWindows.has(window) || window.isDestroyed() || window.webContents.isDestroyed()) {
    return null;
  }
  return {
    ownerKey,
    scopeKey: activeOwnerScopeKey(),
    open: (hint) => remoteDesktopViewerWindows.open(window.webContents, {
      deviceId: hint.deviceId,
      name: hint.deviceName ?? '',
    }),
  };
}, restoreViewerResumeAfterUpgrade);

function maybeResumeRemoteDesktopViewer(): void {
  if (!isIndependentRemoteDaemonOptIn()) return;
  void attemptViewerUpgradeResume().catch(() => {
    createLogger('viewer-upgrade-resume').warn('could not reopen remote desktop viewer after upgrade');
  });
}

registerActiveViewerTargetProvider(() => {
  const active = remoteDesktopViewerWindows.getPrimaryActiveTarget();
  const ownerKey = readViewerResumeOwnerKey();
  if (!active || !ownerKey) return null;
  return { ownerKey, deviceId: active.deviceId, deviceName: active.deviceName };
});

const deviceTerminalWindows = new DeviceTerminalWindows(
  (sender) =>
    isResourceUsageOpenSender({
      sender,
      mainWindow: mainWindowRef,
      senderWindow: BrowserWindow.fromWebContents(sender),
      isSecondaryAppWindow,
    }),
  {
    enableSpareReplenish: false,
    host: hostClientMode ? {
      proxy: () => hostManagementIpcProxy,
      document: (sender, event) => capturePickerDocument?.(sender, event),
      stream: () => terminalStream,
    } : undefined,
  },
);
deviceTerminalWindows.register();

const rsbBrowserRegistry = getRsbBrowserBridge();
registerRsbNativePopupSurfaceIpc(rsbBrowserRegistry);
registerRsbBrowserBridgeIpc({
  registry: rsbBrowserRegistry,
  getHostWebContents: () => rsbWindowController.getHostWebContents(),
  getNativePopupOwnerWebContents: getRsbNativePopupOwnerWebContents,
  logger: createLogger('rsb-browser-bridge-bootstrap'),
});
setRsbPopupOpenerResolver((webContentsId) => {
  const record = getRsbBrowserBridge().findByWebContentsId(webContentsId);
  return record ? { tabId: record.tabId, sessionId: record.sessionId } : null;
});
setRsbPopupOpenerReportSubscriber((listener) =>
  getRsbBrowserBridge().onReport((record) => listener(record.webContentsId)),
);
setRsbPopupHostResolver((capturedHost) =>
  sidebarTabWindowsController.slotForSender(capturedHost)
    ? capturedHost
    : rsbWindowController.getHostWebContents(),
);
registerTabOpResultHandler({
  getHostWebContents: () => rsbWindowController.getHostWebContents(),
  logger: createLogger('rsb-browser-bridge-renderer-bridge'),
});

setMainWindowAccessorForBackend((op) => {
  const tabId = op && 'tabId' in op && typeof op.tabId === 'string' ? op.tabId : null;
  const popped = tabId ? sidebarTabWindowsController.getWebContentsForTab(tabId) : null;
  if (popped) return popped;
  return op?.op === 'list'
    ? rsbWindowController.getReadOnlyHostWebContents()
    : rsbWindowController.getHostWebContents();
});
setAdditionalListHostsAccessorForBackend((sessionId) =>
  sidebarTabWindowsController.getReadOnlyTabHostsForSession(sessionId),
);
setEnsureHostForBackend((sessionId) => rsbWindowController.ensureOpenForAutomation({ sessionId }));
setIsDetachedForBackend(() => readRsbWindowSettings().detached);
setUserBrowserPageControlProvider(
  () => getGhostBrowserExtensionSlot().getPageControl(),
  () => getGhostBrowserExtensionSlot().getPageControlUnavailableReason(),
);
setPageControlGhostProvider(() => getGhostBrowserExtensionSlot().getPageControl()?.instanceId ?? null);
const isSessionGoalActive = async (sid: string): Promise<boolean> => {
  const status = await getGoalController()?.getStatus(sid).catch(() => null);
  return status?.status === 'active' || status?.status === 'usageLimited';
};
setSessionGoalActiveProvider(isSessionGoalActive);
setPrPublishFallbackGoalActiveProvider(isSessionGoalActive);
setBrowserSessionUploadRootResolver(async (sessionId) => {
  try {
    const meta = await getMakerCore().getSessionMeta(sessionId);
    if (!meta?.workDir || meta.remoteHostId) return [];
    return [meta.workDir];
  } catch {
    return [];
  }
});
registerBrowserBackendIpc();

registerAppShortcutIpc();
registerAppearanceSettingsIpc();
registerAccessibilitySupportIpc();
registerLoginItemIpc();
registerMenubarIpc(async () => {
  if (process.platform === 'linux') {
    if (
      !linuxQuotaPanelLifecycle.get() &&
      !isQuitting &&
      (await probeLinuxStatusNotifierWatcher())
    ) {
      if (linuxTray.ensure()) ensureLinuxQuotaPanel();
    }
    return linuxQuotaPanelLifecycle.get();
  }
  return windowsQuotaPanel;
});
registerAwayGuardIpc({
  read: () => {
    const settings = readWindowBehaviorSettings();
    return {
      enabled: settings.awayGuard,
      delaySeconds: settings.awayGuardDelaySeconds,
      appearance: settings.awayGuardAppearance,
      customImage: settings.awayGuardCustomImage,
    };
  },
  writeEnabled: writeAwayGuard,
  writeDelay: writeAwayGuardDelay,
  writeAppearance: writeAwayGuardAppearance,
  writeCustomImage: writeAwayGuardCustomImage,
});

registerProcessMonitorIpc({
  listLocalAgentProcesses: listLocalWindowsAgentProcesses,
  allowsSampling: (sender) => resourceUsageWindowController.allowsProcessMonitorSampling(sender),
  resolveSessionLabel: monitoredSessionTitle,
  isSessionBusy: (id) => {
    const session = getMakerIfReady()?.getSession(id);
    return isSessionInTurn(id) || isSessionTurnPendingCompletion(id) ||
      !!session?.isTurnRunning() || (session?.listBackgroundTasks().length ?? 0) > 0 ||
      getClaudeSessionBackgroundActivity(id);
  },
});

registerLayoutIpc();

setCodexImageAuthBinding({
  acquireAuth: createCodexImageAuthAcquirer({
    resolveSubscriptionPoolProvider, acquireSubscriptionAccount, readSubscriptionAccountReserveHold,
    getChatgptBridgeAuthForDispatch, invalidateChatgptBridgeAuth,
    readRemoteReservePercent: readHostProviderShareReserve,
  }),
  hasAuth: (providerId) => codexAccountState(providerId).authenticated,
  hasPoolImageAuth: hasCreatedOpenAiImageAuth,
  getAuth: getChatgptBridgeAuth,
  onAuthFailure: invalidateChatgptBridgeAuth,
});
configureMailAttachmentHost({ writeTempFile, materializeDirectSendOssAttachments });
setRemotePluginManagementServices({
  isRelayOnline: () => getDeviceLinkStatus() === 'online',
  installShare: async (snapshot, prompt, assertScope) => {
    await installLocalPluginShare(snapshot.snapshotId, snapshot, prompt, assertScope);
  },
  listProjects: listRecentWorkdirs,
  sidebar: {
    read: id => !loadSidebarSettingsSnapshot().hiddenMainViewGhostIds.includes(id),
    write: async (id, visible, assertCurrent) => { await setLocalMainViewHidden(id, !visible, assertCurrent); },
  },
  market: {
    captureInstallationReporter: () => getPluginMarketService().captureInstallationReporter(),
    snapshot: legacyCatalog => getPluginMarketService().snapshot({ discoveryOnly: true, legacyCatalog }),
    query: input => getPluginMarketService().query(input),
    recommendations: publishers => getPluginMarketService().recommendations(undefined, publishers),
    detail: id => getPluginMarketService().detail(id),
    install: (id, options, prompt, assertCurrent, assertScope, remoteOperation, statistics) =>
      getPluginMarketService().install(id, options, {
        consent: { prompt, initiator: 'user' }, assertCurrent, assertScope,
        ...(remoteOperation ? { remoteOperation } : {}),
        ...statistics,
      }),
    installedOperations: (items, controller, live) => getPluginMarketService().withInstalledOperationIds(items, controller, live),
  },
});
registerGhostIpc(() => hostGhostComposerRead, {
  sessionFocusDelegated: hostClientIpcInstalled, hostClientMode,
  hostToolReaders: {
    modelPriceOverrides: { read: () => readModelPriceOverridesSnapshot(), displayProvider: id => displayPricingProvider(id) },
    providerInfo: query => readDesktopProviderInfo(query),
  },
});
registerPluginMarketIpc({ hostAttached: hostClientMode });
configurePluginIdleUpgradeGate({
  readSyncGlobalBusy: () =>
    isAppSessionBoundaryPending() || authManager.isAuthFlowBusy(),
  readAsyncGlobalBusy: async () => false,
  readPluginLastActivityAt: getGhostLastUpgradeActivityAt,
  readPluginLastAutonomousActivityAt: getGhostLastAutonomousActivityAt,
  readSystemIdle: (thresholdSeconds) => ({
    idleState: powerMonitor.getSystemIdleState(thresholdSeconds),
    idleTimeSeconds: powerMonitor.getSystemIdleTime(),
  }),
});
const unsubscribePluginEngineIdle = onPluginEngineTurnIdle((ghostId) => {
  notifyPluginEngineIdle(ghostId);
});
onQuit('plugin-engine-idle-listener', unsubscribePluginEngineIdle, 'sync');
registerPluginPublisherIpc();
registerPluginAuthorIpc();
registerPluginContributionsIpc();
let secondaryWindowPrewarmTimer: ReturnType<typeof setTimeout> | null = null;

function clearSecondaryWindowPrewarmTimer(): void {
  if (!secondaryWindowPrewarmTimer) return;
  clearTimeout(secondaryWindowPrewarmTimer);
  secondaryWindowPrewarmTimer = null;
}

setAppSessionCommitBoundaryHook(() => {
  notifyPluginIdleOwnerChanged();
  cancelLocalAgentConfirmations();
  cancelClaudeCliLogin();
  clearAllSessionAttention();
  remoteDesktopViewerWindows.reset();
  deviceTerminalWindows.reset();
  cloudLoginWindowLifecycle.reset();
  sidebarTabWindowsController.destroyAllWindows();
  clearSecondaryWindowPrewarmTimer();
  destroySecondaryWindowSpare();
  clearOwnerScopedSessionRuntimeSelection();
  if (getMakerIfReady()) resetMaker();
});
const ownerBackgroundLog = createLogger('owner-background');
const builtinPostCommitStep = new StableOwnerPostCommitStep({
  name: 'builtin-plugins', timeoutMs: 30_000,
  warn: (message, meta) => ownerBackgroundLog.warn(message, meta),
});
const marketPostCommitStep = new StableOwnerPostCommitStep({
  name: 'plugin-market', timeoutMs: 180_000,
  warn: (message, meta) => ownerBackgroundLog.warn(message, meta),
});
const foregroundMarketPostCommitStep = new StableOwnerPostCommitStep({
  name: 'plugin-market-foreground', timeoutMs: 180_000,
  warn: (message, meta) => ownerBackgroundLog.warn(message, meta),
});
const oauthPostCommitStep = new StableOwnerPostCommitStep({
  name: 'plugin-oauth', timeoutMs: 30_000,
  warn: (message, meta) => ownerBackgroundLog.warn(message, meta),
});
authManager.setStableOwnerPostCommitTask(async ({ reason, scopeKey, dataOwnerId }) => {
  const isCurrent = () => !isAppSessionBoundaryPending()
    && activeOwnerScopeKey() === scopeKey
    && getActiveAppSession().dataOwnerId === dataOwnerId;
  if (!isCurrent()) return 'deferred';
  scheduleNativeHistoryBackupCleanup();
  if (getMakerIfReady()) {
    refreshHostToolProviderOwner(getActiveDataOwnerPushStamp());
  } else if (dataOwnerId !== null && makerProviderRefreshConfigured) {
    try {
      getMakerCore();
    } catch {
      ownerBackgroundLog.warn('Host tool registration before resident plugin startup failed');
    }
  }
  const builtinOutcome = await builtinPostCommitStep.run(scopeKey, async () => {
    if (!isCurrent()) return 'deferred';
    const outcome = await runStableOwnerPostCommitTask(reason, { scopeKey, dataOwnerId });
    return outcome === 'retry-pending' ? 'failed' : outcome;
  });
  if (builtinOutcome === 'deferred') return builtinOutcome;
  if (!isCurrent()) return 'deferred';

  let needsRetry = builtinOutcome === 'failed';
  pluginMarketSyncScheduler.onOwnerScopeChange(dataOwnerId ? scopeKey : null);
  if (dataOwnerId === null) return needsRetry ? 'failed' : 'completed';
  if (activeOwnerScopeKey() !== scopeKey || isAppSessionBoundaryPending()) return 'deferred';
  let deferred = false;
  const marketRateLimit: { event: PluginMarketRateLimitEvent | null } = { event: null };
  const marketOutcome = await marketPostCommitStep.run(scopeKey, async () => {
    if (!isCurrent()) return 'deferred';
    return syncDefaultMarketPlugins('owner-ready', {
      onRateLimited: (info) => {
        marketRateLimit.event = info;
      },
    });
  });
  if (!isCurrent()) return 'deferred';
  if (marketOutcome === 'completed') {
    pluginMarketSyncScheduler.recordSyncCompleted(scopeKey);
  } else if (marketOutcome === 'failed' && marketRateLimit.event) {
    pluginMarketSyncScheduler.scheduleRateLimitRetry(
      scopeKey,
      marketRateLimit.event.retryAt,
      'owner-ready',
      { suppressedByCooldown: marketRateLimit.event.suppressedByCooldown },
    );
  } else if (marketOutcome === 'failed') {
    pluginMarketSyncScheduler.recordSyncNonRateLimitOutcome(scopeKey);
    needsRetry = true;
  }
  if (marketOutcome === 'deferred') deferred = true;

  const oauthOutcome = await oauthPostCommitStep.run(scopeKey, async () => {
    if (!isCurrent()) return 'deferred';
    const oauthCompleted = await reconcileGhostOauthAccountsForActiveOwner();
    return oauthCompleted ? 'completed' : 'deferred';
  });
  if (!isCurrent()) return 'deferred';
  if (oauthOutcome === 'failed') needsRetry = true;
  if (oauthOutcome === 'deferred') deferred = true;

  return needsRetry ? 'failed' : deferred ? 'deferred' : 'completed';
});

import started from 'electron-squirrel-startup';

import { sendApplicationMenuCommand } from './applicationMenuDispatch.js';
import { APPLICATION_MENU_LABELS, type ApplicationMenuLocale } from './applicationMenuLabels.js';
import { installCindyCliCommand, CLI_COMMAND_NAME } from './installCliCommand.js';
import { workdirProbeHostClient } from './workdir-probe-host/index.js';
import { setToolProcessMediaRemoteReader } from './cindy-media/toolProcessMedia.js';
import { materializeSshRemoteMedia } from './file-browser/ssh-media.js';

if (started) {
  app.quit();
}

{
  const lockPath = getUpdateLockPath();
  const maxWaitMs = process.platform === 'linux' ? 30 * 60 * 1000 : 30_000;
  const staleAfterMs = process.platform === 'linux' ? 20_000 : 30_000;
  const pollMs = 500;
  const start = Date.now();
  const lockWait = new Int32Array(new SharedArrayBuffer(4));
  const readLockPid = (): number | null => {
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const pid = Number(raw.trim().split(/\s+/).pop());
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  };
  const pidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const handoffGraceMs = 5_000;
  const orphanGraceMs = staleAfterMs * 2 + 5_000;
  let deadButFreshSinceMs: number | null = null;
  let waitedForUpdateLock = false;
  while (fs.existsSync(lockPath)) {
    waitedForUpdateLock = true;
    if (process.platform === 'linux') {
      const holderPid = readLockPid();
      if (holderPid !== null) {
        const mtimeMs = (() => {
          try {
            return fs.statSync(lockPath).mtimeMs;
          } catch {
            return null;
          }
        })();
        if (mtimeMs === null) break;
        const ageMs = Date.now() - mtimeMs;
        const fresh = ageMs <= staleAfterMs;
        const inHandoff = ageMs <= handoffGraceMs;
        const holderAlive = pidAlive(holderPid);
        if (fresh && (holderAlive || inHandoff)) {
          Atomics.wait(lockWait, 0, 0, pollMs);
          continue;
        }
        if (fresh && !holderAlive) {
          if (deadButFreshSinceMs === null) deadButFreshSinceMs = Date.now();
          if (Date.now() - deadButFreshSinceMs < orphanGraceMs) {
            Atomics.wait(lockWait, 0, 0, pollMs);
            continue;
          }
          break;
        }
        break;
      }
      if (Date.now() - start >= maxWaitMs) break;
      Atomics.wait(lockWait, 0, 0, pollMs);
      continue;
    }
    if (Date.now() - start >= maxWaitMs) break;
    Atomics.wait(lockWait, 0, 0, pollMs);
  }
  let lockCleared = !fs.existsSync(lockPath);
  try {
    fs.unlinkSync(lockPath);
    lockCleared = true;
  } catch {
    lockCleared = !fs.existsSync(lockPath);
  }

  if (process.platform === 'linux' && waitedForUpdateLock && lockCleared) {
    try {
      const exe = process.execPath;
      redactConsumedDeepLinkInArgv(process.argv);
      const args = process.argv.slice(1);
      spawn(exe, args, { stdio: 'inherit', detached: true }).unref();
    } catch {
    }
    process.exit(0);
  }
}

const SYSTEM_PATH_BLOCKLIST: string[] = buildSystemPathBlocklist();

function resolveApplicationMenuLocale(raw: string | null | undefined): ApplicationMenuLocale {
  return resolveSystemLocale(raw);
}

function getPreferredApplicationLocale(): ApplicationMenuLocale {
  const langs = app.getPreferredSystemLanguages();
  return resolvePreferredSystemLocale(langs.length > 0 ? langs : [app.getLocale()]);
}

function getInitialApplicationLocale(): ApplicationMenuLocale {
  const saved = readDisplayLanguagePreference();
  return saved && saved !== 'system' ? saved : getPreferredApplicationLocale();
}

function dispatchApplicationMenuCommand(
  menuWindow: BrowserWindow,
  command: ApplicationMenuCommand,
  options?: { preferFocusedSecondary?: boolean; focusedWindow?: Electron.BaseWindow },
): void {
  const candidate = options?.preferFocusedSecondary
    ? ((options.focusedWindow ?? BrowserWindow.getFocusedWindow()) as BrowserWindow | null | undefined)
    : null;
  const target =
    candidate && isSecondaryAppWindow(candidate)
      ? candidate
      : mainWindowRef && !mainWindowRef.isDestroyed()
        ? mainWindowRef
        : menuWindow;
  sendApplicationMenuCommand(target, command);
}

function menuAcceleratorFor(id: AppShortcutId): string | undefined {
  const first = getAppShortcutStore().getEffectiveCombos(id)[0];
  if (!first) return undefined;
  return comboToElectronAccelerator(first, process.platform) ?? undefined;
}

function nativeMenuRoleLabel(role: 'resetZoom' | 'zoomIn' | 'zoomOut'): string {
  try {
    return Menu.buildFromTemplate([{ role }]).items[0]?.label ?? role;
  } catch {
    return role;
  }
}

function persistedZoomMenuItem(
  role: 'resetZoom' | 'zoomIn' | 'zoomOut',
  delta: number | null,
  registerAccelerator: boolean,
): Electron.MenuItemConstructorOptions {
  const accelerator =
    role === 'resetZoom'
      ? 'CommandOrControl+0'
      : role === 'zoomIn'
        ? 'CommandOrControl+Plus'
        : 'CommandOrControl+-';
  return {
    label: nativeMenuRoleLabel(role),
    accelerator,
    registerAccelerator,
    click: () => {
      let target: BrowserWindow | null = null;
      const checkMenuWindow = () => {
        if (!target) {
          const focused = BrowserWindow.getFocusedWindow();
          if (!focused || !isTrustedAppRendererWindow(focused)) {
            throwIpcError('PERMISSION_DENIED', 'Zoom requires a focused trusted application window');
          }
          target = focused;
          return;
        }
        if (target.isDestroyed() || !isTrustedAppRendererWindow(target)) {
          throwIpcError('PRECONDITION_FAILED', 'Zoom window unavailable');
        }
      };
      void updatePersistedWindowZoom(delta, {
        checkCaller: checkMenuWindow,
        checkDelivery: checkMenuWindow,
      }).catch((error: unknown) => {
        createLogger('appearance-settings-menu').error('persisted page zoom update failed', {
          role,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
  };
}

function persistedZoomMenuItems(
  role: 'resetZoom' | 'zoomIn' | 'zoomOut',
  delta: number | null,
  registerAccelerator: boolean,
): Electron.MenuItemConstructorOptions[] {
  const item = persistedZoomMenuItem(role, delta, registerAccelerator);
  if (process.platform !== 'darwin' || role !== 'zoomIn') return [item];

  return [
    item,
    {
      ...item,
      id: 'persisted-page-zoom-in-unshifted',
      accelerator: 'CommandOrControl+=',
      visible: false,
      acceleratorWorksWhenHidden: true,
    },
  ];
}

function installApplicationMenu(
  mainWindow: BrowserWindow,
  locale: ApplicationMenuLocale = getInitialApplicationLocale(),
): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }

  const labels = APPLICATION_MENU_LABELS[locale];
  const toggleSidebarItem: Electron.MenuItemConstructorOptions = {
    label: labels.toggleSidebar,
    accelerator: menuAcceleratorFor('toggle-sidebar'),
    registerAccelerator: false,
    click: (_item, browserWindow) =>
      dispatchApplicationMenuCommand(mainWindow, 'toggle-sidebar', {
        preferFocusedSecondary: true,
        focusedWindow: browserWindow,
      }),
  };
  const registerMenuAccelerators = !isAppShortcutRecordingActive();
  const viewMenu: Electron.MenuItemConstructorOptions = app.isPackaged
    ? {
        label: labels.viewMenu,
        submenu: [
          toggleSidebarItem,
          { type: 'separator' },
          ...persistedZoomMenuItems('resetZoom', null, registerMenuAccelerators),
          ...persistedZoomMenuItems('zoomIn', PAGE_ZOOM_FACTOR_STEP, registerMenuAccelerators),
          ...persistedZoomMenuItems('zoomOut', -PAGE_ZOOM_FACTOR_STEP, registerMenuAccelerators),
          { type: 'separator' },
          { role: 'togglefullscreen', registerAccelerator: registerMenuAccelerators },
        ],
      }
    : {
        label: labels.viewMenu,
        submenu: [
          toggleSidebarItem,
          { type: 'separator' },
          { role: 'reload', registerAccelerator: registerMenuAccelerators },
          { role: 'forceReload', registerAccelerator: registerMenuAccelerators },
          { role: 'toggleDevTools', registerAccelerator: registerMenuAccelerators },
          { type: 'separator' },
          ...persistedZoomMenuItems('resetZoom', null, registerMenuAccelerators),
          ...persistedZoomMenuItems('zoomIn', PAGE_ZOOM_FACTOR_STEP, registerMenuAccelerators),
          ...persistedZoomMenuItems('zoomOut', -PAGE_ZOOM_FACTOR_STEP, registerMenuAccelerators),
          { type: 'separator' },
          { role: 'togglefullscreen', registerAccelerator: registerMenuAccelerators },
        ],
      };

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: BRAND_NAME,
      submenu: [
        {
          label: labels.about.replace('{{appName}}', BRAND_NAME),
          click: () => dispatchApplicationMenuCommand(mainWindow, 'open-about'),
        },
        { type: 'separator' },
        {
          label: labels.settings,
          accelerator: menuAcceleratorFor('open-settings'),
          registerAccelerator: registerMenuAccelerators,
          click: () => dispatchApplicationMenuCommand(mainWindow, 'open-settings'),
        },
        {
          label: labels.checkForUpdates,
          click: () => dispatchApplicationMenuCommand(mainWindow, 'check-for-updates'),
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        {
          role: 'hide',
          label: labels.hide.replace('{{appName}}', BRAND_NAME),
          registerAccelerator: registerMenuAccelerators,
        },
        { role: 'hideOthers', registerAccelerator: registerMenuAccelerators },
        { role: 'unhide' },
        { type: 'separator' },
        {
          role: 'quit',
          label: labels.quit.replace('{{appName}}', BRAND_NAME),
          registerAccelerator: registerMenuAccelerators,
        },
      ],
    },
    {
      label: labels.fileMenu,
      submenu: [
        {
          label: labels.newMaker,
          accelerator: menuAcceleratorFor('new-maker'),
          registerAccelerator: registerMenuAccelerators,
          click: (_item, browserWindow, event) =>
            dispatchApplicationMenuCommand(
              mainWindow,
              resolveNewMakerMenuCommand(event.triggeredByAccelerator),
              {
                preferFocusedSecondary: true,
                focusedWindow: browserWindow,
              },
            ),
        },
      ],
    },
    { role: 'editMenu' },
    viewMenu,
    {
      label: labels.windowMenu,
      role: 'window',
      submenu: [
        { role: 'minimize', registerAccelerator: registerMenuAccelerators },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'close', registerAccelerator: false },
      ],
    },
    {
      label: labels.helpMenu,
      submenu: [
        createOpenLogsMenuItem(),
        {
          label: labels.performanceTrace,
          click: () => dispatchApplicationMenuCommand(mainWindow, 'open-performance-trace'),
        },
        { type: 'separator' },
        {
          label: labels.help,
          click: () => dispatchApplicationMenuCommand(mainWindow, 'open-help'),
        },
        {
          label: labels.releaseNotes,
          click: () => dispatchApplicationMenuCommand(mainWindow, 'open-release-notes'),
        },
        {
          label: labels.issues,
          click: () => dispatchApplicationMenuCommand(mainWindow, 'open-issues'),
        },
        { type: 'separator' },
        {
          label: labels.installCli.replaceAll('{{cmd}}', CLI_COMMAND_NAME),
          click: () => {
            void installCindyCliCommand(mainWindow, locale);
          },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let currentApplicationMenuLocale: ApplicationMenuLocale | null = null;

function reinstallApplicationMenuIfPresent(): void {
  const mainWindow = mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : null;
  if (mainWindow) {
    installApplicationMenu(
      mainWindow,
      currentApplicationMenuLocale ?? getInitialApplicationLocale(),
    );
  }
}
getAppShortcutStore().subscribe(reinstallApplicationMenuIfPresent);
subscribeAppShortcutRecording(reinstallApplicationMenuIfPresent);

registerDisplayLanguagePreference();
ipcMain.on('app-locale:get-preferred-system-locale-sync', (event) => {
  event.returnValue = getPreferredApplicationLocale();
});
registerWorkerPrefsOwnerScopeIpc(ipcMain, isTrustedAppRendererEvent);
registerComposerClipboardIpc();
registerOrcaWorkerLabelIpc(ipcMain, () => !hostClientMode);

ipcMain.handle('deep-link:take-pending', takePendingDeepLinkFromRenderer);

ipcMain.handle('app-locale:set-classical-style', (_event, style: unknown): { ok: true } => {
  if (isClassicalReplyStyle(style)) setMainClassicalStyle(style);
  return { ok: true };
});

ipcMain.handle('app-menu:set-locale', (_event, locale: unknown): { ok: true } => {
  const previousLocale = currentApplicationMenuLocale;
  const previousResolvedLocale = getResolvedMainLocale();
  const nextLocale = resolveApplicationMenuLocale(
    typeof locale === 'string' ? locale : null,
  );
  if (previousLocale === nextLocale && previousResolvedLocale === nextLocale) {
    return { ok: true };
  }
  currentApplicationMenuLocale = nextLocale;
  setSelectionContextMenuLocale(currentApplicationMenuLocale);
  setMainLocale(currentApplicationMenuLocale);
  setRegionScreenshotLocale(currentApplicationMenuLocale);
  if (previousLocale !== currentApplicationMenuLocale) {
    refreshSelectableModelsAndBroadcast({ providerId: 'xd' });
  }
  refreshWindowsAppBadge();
  resourceUsageWindowController.setLocale(currentApplicationMenuLocale);
  remoteDesktopViewerWindows.setLocale(currentApplicationMenuLocale);
  deviceTerminalWindows.setLocale(currentApplicationMenuLocale);
  cloudLoginWindowLifecycle.setLocale(currentApplicationMenuLocale);
  rsbWindowController.setLocale(currentApplicationMenuLocale);
  sidebarTabWindowsController.setLocale(currentApplicationMenuLocale);
  refreshGhostLocalization(previousResolvedLocale);
  const mainWindow = mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : null;
  if (mainWindow) {
    installApplicationMenu(mainWindow, currentApplicationMenuLocale);
  }
  refreshDesktopTrayMenus();
  getAgentIslandService()?.refreshLocalization();
  getQuotaOverviewService().rebuildSoon();
  return { ok: true };
});

function posixToWin32(p: string): string {
  if (process.platform !== 'win32' || !p) return p;
  return posixDrivePathToWin32(p);
}

async function fetchLightboxImage(url: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const response = await net.fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentLength = Number(response.headers.get('content-length') ?? '0');
    if (contentLength > REMOTE_IMAGE_MAX_BYTES) throw new Error('图片过大,无法下载');
    if (!response.body) throw new Error('empty response body');
    let buffer: Buffer;
    try {
      buffer = await collectStreamWithLimit(
        response.body.getReader(),
        REMOTE_IMAGE_MAX_BYTES,
      );
    } catch (err) {
      controller.abort();
      throw err;
    }
    const rawContentType = response.headers.get('content-type')?.split(';')[0]?.trim();
    return {
      buffer,
      mimeType: rawContentType?.startsWith('image/') ? rawContentType : undefined,
    };
  } finally {
    clearTimeout(timer);
  }
}

function isPathAllowed(filePath: string): boolean {
  return isPathAllowedAgainst(filePath, SYSTEM_PATH_BLOCKLIST);
}

let mainWindowRef: BrowserWindow | null = null;
const routineHandover = createDesktopRoutineHandover(() => mainWindowRef, readRelaunchActivitySources, () => mainWindowHasVoiceCall);
const personalLoadFailures = new WeakMap<BrowserWindow, number>();
let mainWindowMaximizeRecoveryController: MainWindowMaximizeRecoveryController | null = null;
let startupWindowCreationAllowed = false;
let appFocusSyncTimer: ReturnType<typeof setTimeout> | null = null;
const providerModelFocusRefreshTracker = createAppFocusAutoRefreshTracker({
  now: Date.now,
  onMeaningfulForeground: () => {
    void requestProviderModelAutoRefresh('foreground');
  },
});
let mainWindowBackgroundThrottlingAllowed = true;
let mainWindowHasRunningTurn = false;
let mainWindowHasVoiceCall = false;
let mainWindowHasLiveProjection = false;
const isUpdateRelaunchCandidate =
  process.platform === 'darwin' && isMacOSUpdateRelaunch(process.argv);
let updatePresentationRecoveryInitialized = false;
const PAGE_ZOOM_FACTOR_MIN = 0.5;
const PAGE_ZOOM_FACTOR_MAX = 3;
const PAGE_ZOOM_FACTOR_STEP = 0.1;

const updatePresentationRecovery = isUpdateRelaunchCandidate
  ? createUpdatePresentationRecoveryController({
      readScreenState: () => {
        try {
          return powerMonitor.getSystemIdleState(1);
        } catch (err) {
          updatePresentationLog.warn('failed to read initial screen lock state', {
            error: err instanceof Error ? err.message : String(err),
          });
          return 'unknown';
        }
      },
      readWindowState: () => {
        const win = mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : null;
        return { exists: win !== null, focused: win?.isFocused() === true };
      },
      focusWindow: () => {
        focusMainWindow();
      },
      schedule: (callback, delayMs) => setTimeout(callback, delayMs),
      cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
      onEvent: (event) => {
        if (event === 'deferred-locked') {
          updatePresentationLog.info('update window activation deferred until screen unlock');
        } else if (event === 'focus-window') {
          updatePresentationLog.info(
            'restoring update-launched window after presentation became available',
          );
        } else if (event === 'paused-unknown') {
          updatePresentationLog.warn(
            'pausing update window recovery until an explicit screen event because state stayed unknown',
          );
        } else {
          updatePresentationLog.warn(
            'abandoning update window recovery after bounded focus attempts were denied',
          );
        }
      },
    })
  : null;

let isQuitting = false;
const authCredentialRecoveryLog = createLogger('auth-credential-recovery');

function readRelaunchActivitySources(): RelaunchBusyActivitySources {
  return {
    anySessionInTurn: () => {
      const maker = getMakerIfReady();
      return maker ? anySessionInTurn(maker) : false;
    },
    listClaudeBackgroundSessions: () => listActiveClaudeBackgroundActivitySessions(),
    anyGhostSessionBusy: () => getGhostSessionActivityTracker().anySessionBusy(),
    anyBackgroundBashRunning: () =>
      getMakerIfReady()
        ?.listActiveSessions()
        .some((session) => session.listBackgroundTasks().length > 0) ?? false,
    anyCindySlotJobRunning: () => getGhostCindySlot().anyInflightWork(),
    anyPiSubagentRunning: () =>
      hasActivePiSubagentRunsSync(path.join(app.getPath('userData'), 'pi-agent-home'), {
        hostPid: process.pid,
      }),
    anySchedulerRunRunning: () => readUpdateRelaunchScheduleBusy(getScheduleStorageIfInitialized()),
    anyNonResumableSchedulerRunRunning: () =>
      readNonResumableScheduleBusy(
        getScheduleStorageIfInitialized(),
        listInTurnSessionIds(getMakerIfReady()),
      ),
  };
}

const authCredentialRecovery = createAuthCredentialRecovery({
  enabled: (process.platform === 'darwin' || process.platform === 'win32') && app.isPackaged,
  argv: process.argv.slice(1),
  needsRecovery: () => authManager.needsCredentialProcessRecovery(),
  readScreenState: () => powerMonitor.getSystemIdleState(1),
  isQuitting: () => isQuitting,
  isBusy: () =>
    hasUpdateRelaunchBusyActivity({
      readSynchronousBusy: () =>
        isAppSessionBoundaryPending() ||
        authManager.isAuthFlowBusy() ||
        getUpdateRelaunchControllers().length > 0 ||
        hasInFlightRemoteInvokes(),
      readScheduleBusy: async () =>
        (await evaluateRelaunchBusyActivity(readRelaunchActivitySources())).busy,
    }),
  relaunch: (args) => {
    app.relaunch({ args });
    app.quit();
  },
  schedule: (callback, delayMs) => setTimeout(callback, delayMs),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  onEvent: (event) => authCredentialRecoveryLog.info(event),
});

let windowsTray: Tray | null = null;
let windowsQuotaPanel: WindowsQuotaPanel | null = null;
let windowsTrayMenu: Menu | null = null;
const activeWindowsTrayMenus = new Set<Menu>();
const windowsTrayLog = createLogger('windows-tray');
const mainWindowRevealLog = createLogger('main-window');
const CLOSE_BEHAVIOR_PROMPT_FALLBACK_DELAY_MS = 2_000;
const MAIN_WINDOW_REVEAL_FALLBACK_DELAY_MS = 5_000;

function buildDesktopTrayMenu(): Menu {
  const linuxPanel = linuxQuotaPanelLifecycle.get();
  return Menu.buildFromTemplate([
    ...(process.platform === 'linux' && linuxPanel?.state.enabled
      ? [
          {
            label: t('settings.windowBehavior.trayMenu.quota'),
            click: () => linuxQuotaPanelLifecycle.get()?.toggle(),
          },
        ]
      : []),
    {
      label: t('settings.windowBehavior.trayMenu.show'),
      click: () => {
        linuxQuotaPanelLifecycle.get()?.dismiss();
        focusMainWindow();
      },
    },
    createOpenLogsMenuItem(),
    { type: 'separator' },
    {
      label: t('settings.windowBehavior.trayMenu.quit'),
      click: () => quitFromDesktopTray(),
    },
  ]);
}

function refreshDesktopTrayMenus(): void {
  windowsTrayMenu = null;
  linuxTray.refreshMenu();
}

function openWindowsTrayMenuAnchor(): WindowsTrayMenuAnchor<BaseWindow> {
  const cursor = screen.getCursorScreenPoint();
  const anchor = new BaseWindow({
    x: cursor.x,
    y: cursor.y,
    width: 1,
    height: 1,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    thickFrame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
  });
  try {
    anchor.setIgnoreMouseEvents(true);
    anchor.show();
    anchor.focus();
  } catch (error) {
    anchor.destroy();
    throw error;
  }
  return {
    window: anchor,
    dispose: () => {
      setImmediate(() => {
        if (!anchor.isDestroyed()) anchor.destroy();
      });
    },
  };
}

function openWindowsTrayMenu(): void {
  windowsTrayLog.info('tray right-click received, opening tray menu');
  popUpWindowsTrayMenu<Menu, BaseWindow>({
    tray: windowsTray,
    menu: windowsTrayMenu,
    buildMenu: buildDesktopTrayMenu,
    retainMenu: (menu) => {
      windowsTrayMenu = menu;
    },
    retainActiveMenu: (menu) => {
      activeWindowsTrayMenus.add(menu);
    },
    releaseActiveMenu: (menu) => {
      activeWindowsTrayMenus.delete(menu);
    },
    openAnchor: openWindowsTrayMenuAnchor,
    onAnchorError: (error) => {
      windowsTrayLog.warn('tray menu anchor unavailable; menu opens without outside-click dismissal', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
    onUnavailable: (reason) => {
      windowsTrayLog.warn('tray menu requested without a live tray icon', { reason });
    },
    onError: (error) => {
      windowsTrayLog.error('failed to open Windows tray menu', {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });
}

function hasActiveTurn(): boolean {
  try {
    return anySessionInTurn(getMakerIfReady());
  } catch {
    return true;
  }
}

function quitFromDesktopTray(): void {
  requestWindowsTrayQuit({
    hasActiveTurn,
    confirmQuit: () =>
      dialog.showMessageBoxSync({
        type: 'warning',
        title: t('titleBar.closeConfirm.title'),
        message: t('titleBar.closeConfirm.title'),
        detail: t('titleBar.closeConfirm.description'),
        buttons: [t('titleBar.closeConfirm.cancel'), t('titleBar.closeConfirm.confirm')],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      }) === 1,
    quit: () => app.quit(),
  });
}

function destroyWindowsTray(): void {
  windowsQuotaPanel?.dispose();
  windowsQuotaPanel = null;
  windowsTray?.destroy();
  windowsTray = null;
  windowsTrayMenu = null;
}

const linuxQuotaPanelLifecycle = createLinuxQuotaPanelLifecycle<WindowsQuotaPanel>({
  isSupported: () => process.platform === 'linux',
  isQuitting: () => isQuitting,
  isTrayActive: () => linuxTray.isActive(),
  hasStatusNotifierHost: () => isLinuxStatusNotifierAvailable(),
  hasLiveMainWindow: () => Boolean(mainWindowRef && !mainWindowRef.isDestroyed()),
  createPanel: () =>
    new WindowsQuotaPanel(
      () => mainWindowRef,
      () => {
        const win = mainWindowRef;
        if (win && !win.isDestroyed())
          dispatchApplicationMenuCommand(win, resolveNewMakerMenuCommand(false));
      },
      () => linuxTray.refreshMenu(),
    ),
  onPanelCreated: () => linuxTray.refreshMenu(),
});

function disposeLinuxQuotaPanel(): void {
  linuxQuotaPanelLifecycle.dispose();
}

function ensureLinuxQuotaPanel(): void {
  linuxQuotaPanelLifecycle.ensure();
}

const linuxTrayHostRecovery = createLinuxTrayHostRecovery({
  isSupported: () => process.platform === 'linux',
  isQuitting: () => isQuitting,
  isTrayActive: () => linuxTray.isActive(),
  hasQuotaPanel: () => Boolean(linuxQuotaPanelLifecycle.get()),
  probe: () => probeLinuxStatusNotifierState(),
  ensureTray: () => linuxTray.ensure(),
  ensureQuotaPanel: () => ensureLinuxQuotaPanel(),
});

const linuxTrayLog = createLogger('linux-tray');
const linuxTray = createLinuxTrayController<Menu>({
  createTray: () => {
    const iconPath = app.isPackaged
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(__dirname, '../../resources/icon.png');
    const icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) throw new Error(`tray icon is empty: ${iconPath}`);
    return new Tray(icon);
  },
  buildMenu: buildDesktopTrayMenu,
  tooltip: BRAND_NAME,
  showWindow: () => focusMainWindow(),
  hasTrayHost: () => linuxSessionHasXEmbedTrayFallback() || isLinuxStatusNotifierTrayAllowed(),
  onClick: () => {
    const linuxPanel = linuxQuotaPanelLifecycle.get();
    if (linuxPanel?.state.enabled) linuxPanel.toggle();
    else focusMainWindow();
  },
  onError: (error) => {
    linuxTrayLog.error('Linux tray operation failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  },
});

function ensureWindowsTray(): boolean {
  if (windowsTray && !windowsTray.isDestroyed()) return true;

  let tray: Tray | null = null;
  try {
    const iconPath = app.isPackaged
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(__dirname, '../../resources/icon.png');
    const icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) throw new Error(`tray icon is empty: ${iconPath}`);
    tray = new Tray(icon.resize({ width: 16, height: 16 }));
    tray.setToolTip(BRAND_NAME);
    const quotaTray = tray;
    tray.on('mouse-enter', (_event, position) => windowsQuotaPanel?.hover(quotaTray.getBounds(), position));
    tray.on('mouse-leave', () => windowsQuotaPanel?.leaveTray());
    windowsQuotaPanel = new WindowsQuotaPanel(() => mainWindowRef, () => {
      const win = mainWindowRef;
      if (win && !win.isDestroyed()) dispatchApplicationMenuCommand(win, resolveNewMakerMenuCommand(false));
    });
    tray.on('click', () => {
      windowsQuotaPanel?.dismiss();
      focusMainWindow();
    });
    tray.on('right-click', () => {
      windowsQuotaPanel?.dismiss();
      openWindowsTrayMenu();
    });
    windowsTray = tray;
    windowsTrayMenu = null;
    return true;
  } catch (err) {
    try {
      tray?.destroy();
    } catch {
    }
    windowsTrayLog.error('failed to create Windows tray icon', {
      error: err instanceof Error ? err.message : String(err),
    });
    windowsQuotaPanel?.dispose();
    windowsQuotaPanel = null;
    windowsTray = null;
    windowsTrayMenu = null;
    return false;
  }
}

function hideMainWindowToWindowsTray(mainWindow: BrowserWindow): void {
  if (ensureWindowsTray()) {
    cloudLoginWindowLifecycle.reset();
    hideWindowToWindowsTray(mainWindow);
    return;
  }
  dialog.showMessageBoxSync(mainWindow, {
    type: 'error',
    title: t('settings.windowBehavior.trayError.title'),
    message: t('settings.windowBehavior.trayError.message'),
  });
}

function applyWindowsCloseBehavior(
  mainWindow: BrowserWindow,
  behavior: WindowsCloseBehavior,
): void {
  if (behavior === 'tray') {
    hideMainWindowToWindowsTray(mainWindow);
  } else {
    app.quit();
  }
}

function showNativeWindowsCloseBehaviorPrompt(): WindowsCloseBehavior {
  const options = {
    type: 'question' as const,
    title: t('settings.windowBehavior.closePrompt.title'),
    message: t('settings.windowBehavior.closePrompt.message'),
    detail: t('settings.windowBehavior.closePrompt.detail'),
    buttons: [
      t('settings.windowBehavior.closeBehavior.tray'),
      t('settings.windowBehavior.closeBehavior.quit'),
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const mainWindow = mainWindowRef;
  const choice =
    mainWindow && !mainWindow.isDestroyed()
      ? dialog.showMessageBoxSync(mainWindow, options)
      : dialog.showMessageBoxSync(options);
  return choice === 1 ? 'quit' : 'tray';
}

function minimizeWindow(window: BrowserWindow): void {
  minimizeDesktopWindow(window, {
    platform: process.platform,
    env: process.env,
    isMainWindow: window === mainWindowRef,
    ensureTray: () => {
      const ready = linuxTray.ensure();
      if (ready) ensureLinuxQuotaPanel();
      else {
        void probeLinuxStatusNotifierState({ forceRefresh: true }).then((state) => {
          if (state === 'absent' || isQuitting) return;
          if (linuxTray.ensure()) ensureLinuxQuotaPanel();
        });
      }
      return ready;
    },
    onTrayError: () => {
      dialog.showMessageBoxSync(window, {
        type: 'error',
        title: t('settings.windowBehavior.trayError.title'),
        message: t('settings.windowBehavior.trayError.message'),
      });
    },
  });
}

function showNativeLinuxCloseBehaviorPrompt(): LinuxCloseBehavior {
  const options = {
    type: 'question' as const,
    title: t('settings.windowBehavior.closePrompt.title'),
    message: t('settings.windowBehavior.closePrompt.message'),
    detail: t('settings.windowBehavior.closePrompt.linuxDetail'),
    buttons: [
      t('settings.windowBehavior.closeBehavior.minimize'),
      t('settings.windowBehavior.closeBehavior.quit'),
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const mainWindow = mainWindowRef;
  const choice =
    mainWindow && !mainWindow.isDestroyed()
      ? dialog.showMessageBoxSync(mainWindow, options)
      : dialog.showMessageBoxSync(options);
  return choice === 1 ? 'quit' : 'minimize';
}

const windowsClosePromptFallback = createCloseBehaviorPromptFallbackController(
  {
    readBehavior: () => readWindowBehaviorSettings().windowsCloseBehavior,
    showRendererPrompt: () => {
      const mainWindow = mainWindowRef;
      if (!mainWindow) return;
      requestMainWindowCloseBehavior(
        mainWindow,
        WINDOW_BEHAVIOR_WINDOWS_CLOSE_BEHAVIOR_REQUESTED_CHANNEL,
      );
    },
    showNativePrompt: showNativeWindowsCloseBehaviorPrompt,
    persistBehavior: writeWindowsCloseBehavior,
    onPersistFailure: () => windowsTrayLog.warn('Windows close behavior could not be saved'),
    applyBehavior: (behavior) => {
      const mainWindow = mainWindowRef;
      if (mainWindow && !mainWindow.isDestroyed()) {
        applyWindowsCloseBehavior(mainWindow, behavior);
      } else {
        app.quit();
      }
    },
    schedule: (callback, delayMs) => setTimeout(callback, delayMs),
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
  CLOSE_BEHAVIOR_PROMPT_FALLBACK_DELAY_MS,
);

const linuxClosePromptFallback = createCloseBehaviorPromptFallbackController(
  {
    readBehavior: () => readWindowBehaviorSettings().linuxCloseBehavior,
    showRendererPrompt: () => {
      const mainWindow = mainWindowRef;
      if (!mainWindow) return;
      requestMainWindowCloseBehavior(
        mainWindow,
        WINDOW_BEHAVIOR_LINUX_CLOSE_BEHAVIOR_REQUESTED_CHANNEL,
      );
    },
    showNativePrompt: showNativeLinuxCloseBehaviorPrompt,
    persistBehavior: writeLinuxCloseBehavior,
    onPersistFailure: () => linuxTrayLog.warn('Linux close behavior could not be saved'),
    applyBehavior: (behavior) => {
      const mainWindow = mainWindowRef;
      if (mainWindow && !mainWindow.isDestroyed()) {
        applyLinuxMainWindowCloseBehavior(
          mainWindow,
          behavior,
          () => app.quit(),
          () => minimizeWindow(mainWindow),
        );
      } else {
        app.quit();
      }
    },
    schedule: (callback, delayMs) => setTimeout(callback, delayMs),
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
  CLOSE_BEHAVIOR_PROMPT_FALLBACK_DELAY_MS,
);

let projectImportQuitCleanupDone = false;
let projectImportQuitCleanupInFlight = false;
let quitResourcesDisposed = false;
const PROJECT_IMPORT_QUIT_CLEANUP_TIMEOUT_MS = 5_000;

app.on('before-quit', (event) => {
  isQuitting = true;
  schedulerStartupRetry.cancel();
  if (
    !projectImportQuitCleanupDone &&
    (projectImportQuitCleanupInFlight || hasActiveProjectImports())
  ) {
    event.preventDefault();
    if (!projectImportQuitCleanupInFlight) {
      projectImportQuitCleanupInFlight = true;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PROJECT_IMPORT_QUIT_CLEANUP_TIMEOUT_MS);
        timer.unref();
      });
      void Promise.race([abortAllProjectImports(), timeout]).finally(() => {
        if (timer) clearTimeout(timer);
        projectImportQuitCleanupDone = true;
        projectImportQuitCleanupInFlight = false;
        app.quit();
      });
    }
    return;
  }
  if (quitResourcesDisposed) return;
  quitResourcesDisposed = true;
  disposePiRuntimeRecovery?.();
  retryPiRuntimeAfterNetworkRecovery = null;
  disposePiRuntimeRecovery = null;
  windowsClosePromptFallback.dispose();
  linuxClosePromptFallback.dispose();
  destroyWindowsTray();
  disposeLinuxQuotaPanel();
  linuxTray.dispose();
  disposeUpdatePresentationRecovery();
  stopProviderModelBackgroundCatalogChecks();
  authCredentialRecovery.dispose();
});

function handleUpdatePresentationLock(): void {
  updatePresentationRecovery?.onScreenLock();
}

function handleUpdatePresentationUnlock(): void {
  updatePresentationRecovery?.onScreenUnlock();
}

function handleProviderModelSystemResume(): void {
  void requestProviderModelAutoRefresh('system-resume');
}

function handleProviderModelScreenUnlock(): void {
  void requestProviderModelAutoRefresh('screen-unlock');
}

let disposeUpdatePresentationPowerListeners: (() => void) | null = null;

function initializeUpdatePresentationRecovery(): void {
  if (!updatePresentationRecovery || updatePresentationRecoveryInitialized) return;
  updatePresentationRecoveryInitialized = true;
  const stopLock = onPowerMonitorEvent('lock-screen', handleUpdatePresentationLock);
  const stopUnlock = onPowerMonitorEvent('unlock-screen', handleUpdatePresentationUnlock);
  disposeUpdatePresentationPowerListeners = () => {
    stopLock();
    stopUnlock();
  };
  updatePresentationRecovery.arm();
  updatePresentationLog.info('armed one-shot update window recovery');
}

function disposeUpdatePresentationRecovery(): void {
  if (!updatePresentationRecoveryInitialized) return;
  disposeUpdatePresentationPowerListeners?.();
  disposeUpdatePresentationPowerListeners = null;
  updatePresentationRecovery?.dispose();
  updatePresentationRecoveryInitialized = false;
}

function hasFocusedAppWindow(): boolean {
  return BrowserWindow.getAllWindows().some((win) => isFocusedAppContentWindow(win));
}

function syncAppFocusState(): void {
  const appFocused = hasFocusedAppWindow();
  providerModelFocusRefreshTracker.sync(appFocused);
  getAgentIslandService()?.setAppFocused(appFocused);
}

function scheduleAppFocusSync(): void {
  if (appFocusSyncTimer) clearTimeout(appFocusSyncTimer);
  appFocusSyncTimer = setTimeout(() => {
    appFocusSyncTimer = null;
    syncAppFocusState();
  }, 0);
}

app.on('browser-window-focus', (_event, win) => {
  retryPiRuntimeAfterNetworkRecovery?.();
  if (win === mainWindowRef) {
    updatePresentationRecovery?.onWindowFocused();
    clearLinuxAttentionFlash();
  }
  if (appFocusSyncTimer) {
    clearTimeout(appFocusSyncTimer);
    appFocusSyncTimer = null;
  }
  const focusedAppContent = isAppContentWindow(win);
  syncAppFocusState();
  if (focusedAppContent) {
    syncPluginMarketForActiveOwner(30_000, 'foreground');
    const pendingGhostIds = new Set(
      (getGhostSetupInteractionBridge()?.pendingSnapshots() ?? []).map(
        ({ request }) => request.ghost.id,
      ),
    );
    for (const ghostId of pendingGhostIds) {
      getGhostSetupChangeBus().wake(ghostId, { source: 'focus' });
    }
  }
});

app.on('browser-window-blur', () => {
  scheduleAppFocusSync();
});

if (process.platform === 'darwin') {
  app.on('browser-window-created', (_event, win) => {
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const isContent: boolean = isAppContentWindow(win);
      if (isContent) return;
      const combos = getAppShortcutStore().getEffectiveCombos('close-tab-or-window');
      if (!combos.some((c) => matchesElectronInput(input, c))) return;
      event.preventDefault();
      if (!win.isDestroyed()) win.close();
    });
  });
}

function applyMainWindowBackgroundThrottling(): void {
  const win = mainWindowRef;
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  const resuming = mainWindowBackgroundThrottlingAllowed && !win.webContents.getBackgroundThrottling();
  win.webContents.setBackgroundThrottling(mainWindowBackgroundThrottlingAllowed);
  if (resuming) restoreHiddenWindowVisibility(win);
}

function setMainWindowBackgroundThrottlingForActiveTurn(hasRunningTurn: boolean): void {
  mainWindowHasRunningTurn = hasRunningTurn;
  syncMainWindowBackgroundThrottling();
}

function setMainWindowBackgroundThrottlingForVoiceCall(active: boolean): void {
  mainWindowHasVoiceCall = active;
  syncMainWindowBackgroundThrottling();
}

function syncMainWindowBackgroundThrottling(): void {
  const nextAllowed = !mainWindowHasRunningTurn && !mainWindowHasVoiceCall && !mainWindowHasLiveProjection;
  if (mainWindowBackgroundThrottlingAllowed === nextAllowed) return;
  mainWindowBackgroundThrottlingAllowed = nextAllowed;
  applyMainWindowBackgroundThrottling();
}

function focusMainWindow(): boolean {
  const win = mainWindowRef;
  if (!win || win.isDestroyed()) return false;
  cancelPendingWindowHide(win);
  if (!win.isVisible()) win.show();
  if (win.isMinimized()) win.restore();
  win.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
  return true;
}

async function openLocalCindyPackageInMainWindow(
  filePath: string,
  requestIsCurrent: () => boolean,
): Promise<'not-package' | { success: boolean; error?: string }> {
  if (!isCindyPackageFilePath(filePath)) return 'not-package';
  const owner = readCindyInstallOwner();
  if (!owner?.dataOwnerId) return { success: false, error: 'App session not ready' };
  const resolved = await resolveLocalCindyPackageForOpen(filePath, isPathAllowed);
  const currentOwner = readCindyInstallOwner();
  if (!requestIsCurrent() || !currentOwner || !matchesHostIpcOwnerStamp(owner, currentOwner)) {
    return { success: false, error: 'App session changed' };
  }
  if (resolved.kind === 'not-package') return 'not-package';
  if (resolved.kind === 'blocked') return { success: false, error: 'Failed to open path' };
  if ((!mainWindowRef || mainWindowRef.isDestroyed()) && startupWindowCreationAllowed) {
    createWindow();
  }
  const targetWindow =
    mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : null;
  if (!targetWindow) return { success: false, error: 'Failed to open path' };
  if (!queuePendingCindyInstall(resolved.targetPath, targetWindow, owner, readCindyInstallOwner)) {
    return { success: false, error: 'Failed to open path' };
  }
  focusMainWindow();
  return { success: true };
}

function readHostCindyInstallOwner(): DataOwnerPushStamp | null {
  const state = delegatedHostAuth.state;
  if (!state || state.ownerBoundaryPending || state.hostUnavailable || !isDataOwnerPushStamp(state)) return null;
  return { dataOwnerId: state.dataOwnerId, ownerGeneration: state.ownerGeneration };
}

let lastStableHostCindyInstallOwner = readHostCindyInstallOwner();

function readCindyInstallOwner(): DataOwnerPushStamp | null {
  if (isAppSessionBoundaryPending()) return null;
  return hostClientMode ? readHostCindyInstallOwner() : getActiveDataOwnerPushStamp();
}

onAppSessionStable(() => {
  if (hostClientMode) queueMicrotask(notifyPendingCindyInstall);
  else notifyPendingCindyInstall();
});
if (hostClientMode) delegatedHostAuth.subscribe(() => {
  const owner = readHostCindyInstallOwner();
  if (owner) lastStableHostCindyInstallOwner = owner;
  notifyPendingCindyInstall();
});

function openCindyFileFromOs(filePath: string, source: string): void {
  const owner = hostClientMode ? lastStableHostCindyInstallOwner : getActiveDataOwnerPushStamp();
  const reveal = startupWindowCreationAllowed;
  if (reveal && (!mainWindowRef || mainWindowRef.isDestroyed())) createWindow();
  const targetWindow = mainWindowRef;
  void queueOsCindyInstall(
    targetWindow,
    owner?.dataOwnerId ? owner : null,
    readCindyInstallOwner,
    () => resolveLocalCindyPackageForOpen(filePath, isPathAllowed),
  ).then((queued) => {
    if (queued && reveal && targetWindow === mainWindowRef) focusMainWindow();
  }).catch(() => {
    createLogger('ghosts:open-file').warn('Failed to open Cindy package', { source });
  });
}

function roundPageZoomFactor(factor: number): number {
  return Math.round(factor / PAGE_ZOOM_FACTOR_STEP) * PAGE_ZOOM_FACTOR_STEP;
}

function clampPageZoomFactor(factor: number): number {
  return Math.min(
    PAGE_ZOOM_FACTOR_MAX,
    Math.max(PAGE_ZOOM_FACTOR_MIN, roundPageZoomFactor(factor)),
  );
}

function applyPageZoomLevel(mainWindow: BrowserWindow, nextFactor: number): number {
  const zoomFactor = clampPageZoomFactor(nextFactor);
  applyAppearanceToWindow(mainWindow, { windowZoom: zoomFactor });
  return zoomFactor;
}

watchCindyVersionStartupResult();
if (!isCindyPersonalRuntime()) registerDeepLinkProtocol();
app.on('open-url', (event, url) => {
  event.preventDefault();
  handleIncomingDeepLink(url, 'open-url');
});

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (isCindyPackageFilePath(filePath)) {
    openCindyFileFromOs(filePath, 'open-file');
    return;
  }
  try {
    if (!fs.statSync(filePath).isDirectory()) return;
  } catch {
    return;
  }
  handleIncomingOpenFolder(filePath, 'open-file');
});

const deepLinkHandoffLog = createLogger('deepLink:handoff');
const shouldRequestLockForInstance =
  getCindyVersionLockScope() !== null ||
  shouldRequestSingleInstanceLock({
    isPackaged: app.isPackaged,
    schedulerPassive: process.env.XDT_SCHEDULER_PASSIVE === '1',
  });
const realUserDataDirForLock = resolveBusinessUserDataDir(app.getPath('userData'));
const serviceLockScopeDir = authenticatedClientSingleton(realUserDataDirForLock, process.env);
const lockScopeDirForLock = serviceLockScopeDir ?? (
  getCindyVersionLockScope() === 'profile'
    ? realUserDataDirForLock
    : getCindyVersionLockScope() === 'dev'
      ? path.join(realUserDataDirForLock, 'dev-single-instance-lock')
      : resolveSingleInstanceLockUserDataDir({
          isPackaged: app.isPackaged,
          userDataDir: realUserDataDirForLock,
        }));
const startupUrlForLock =
  !started && shouldRequestLockForInstance && process.platform === 'win32'
    ? findDeepLinkInArgv(process.argv)
    : null;
const startupRequestForLock = startupUrlForLock ? deepLinkRequestData() : undefined;
let windowsHandoff: ReturnType<typeof createWindowsDeepLinkHandoff> | undefined;
if (!started && shouldRequestLockForInstance && process.platform === 'win32' && app.isPackaged) {
  try {
    const native = loadPackagedWindowsShellNative();
    if (native) {
      windowsHandoff = createWindowsDeepLinkHandoff({
        lockScopeDir: lockScopeDirForLock,
        native,
        isDeepLink: (url) => findDeepLinkInArgv([url]) !== null,
        dispatch: (url, source) => {
          handleIncomingDeepLink(url, source);
          if (source === 'windows-handoff' && startupWindowCreationAllowed && !focusMainWindow()) {
            createWindow();
          }
        },
        onFailure: (stage) => deepLinkHandoffLog.warn('Windows handoff failed', { stage }),
      });
    }
  } catch {
    deepLinkHandoffLog.warn('Windows handoff unavailable');
  }
}

const startupGate = runSingleInstanceStartupGate({
  shouldRequestLock: shouldRequestLockForInstance,
  isPackaged: app.isPackaged,
  squirrelStartup: started,
  acquireLock: () => acquireScopedSingleInstanceLock({
    appPaths: app,
    lockScopeDir: lockScopeDirForLock,
    requestLock: () => app.requestSingleInstanceLock(startupRequestForLock),
    ensureDir: (dir) => fs.mkdirSync(dir, { recursive: true }),
    layout: getActiveAttachedClientData(),
  }),
  restartAfterLock: () => {
    if (!renameClientDataAfterLock(getActiveAttachedClientData(), serviceLockScopeDir !== undefined)) return false;
    app.relaunch({ args: buildPreReadyRelaunchArgs(process.argv.slice(1)) });
    app.exit(0);
    return true;
  },
  onLockRejected: () => {
    if (startupUrlForLock && windowsHandoff) {
      const queued = windowsHandoff.forward(startupUrlForLock, startupRequestForLock);
      if (queued) deepLinkHandoffLog.info('queued Windows handoff');
    }
    if (startupUrlForLock) redactConsumedDeepLinkInArgv(process.argv, startupUrlForLock);
    markDesktopDevStartupFailed(
      'SINGLE_INSTANCE_OWNED',
      'Another Cindy instance already owns this single-instance lock scope.',
      { userDataDir: realUserDataDirForLock, lockScopeDir: lockScopeDirForLock },
    );
    app.quit();
  },
  onLockAcquired: () => {
    windowsHandoff?.start();
    app.once('will-quit', () => windowsHandoff?.close());
    enrollDesktopOutboxRootOnLockAcquired({
      profileDir: realUserDataDirForLock,
      hostClientMode,
      env: process.env,
      hasSingleInstanceLock: () => app.hasSingleInstanceLock(),
      isHostProfileAdopted,
      onWillQuit: (revoke) => app.once('will-quit', revoke),
      onError: (err) => {
        createLogger('cindy-media-outbox').warn('outbox blob root enrollment skipped', {
          error: describeErrorChain(err),
        });
      },
    });
    finishCindyVersionStartup();
    app.on('second-instance', (_event, argv, workingDirectory, additionalData) => {
      const launchAction = resolveDesktopLaunchAction(argv, workingDirectory);
      if (launchAction?.type === 'deep-link') {
        const url = launchAction.url;
        redactConsumedDeepLinkInArgv(argv, url);
        if (windowsHandoff) windowsHandoff.dispatch(url, additionalData, 'second-instance');
        else handleIncomingDeepLink(url, 'second-instance');
      } else if (launchAction?.type === 'open-folder') {
        handleIncomingOpenFolder(launchAction.workingDir, 'second-instance');
      } else if (launchAction?.type === 'share-file') {
        handleIncomingShareFile(launchAction.filePath, 'second-instance');
      } else if (launchAction?.type === 'cindy-file') {
        openCindyFileFromOs(launchAction.filePath, 'second-instance');
      }
      if (startupWindowCreationAllowed && !focusMainWindow()) {
        createWindow();
      }
    });
  },
  initStartupDiagnostics,
  shouldDeliverVersionOpenEvents: () =>
    app.hasSingleInstanceLock() ||
    (getCindyVersionLockScope() === null &&
      !shouldRequestSingleInstanceLock({
        isPackaged: app.isPackaged,
        schedulerPassive: process.env.XDT_SCHEDULER_PASSIVE === '1',
      })),
  deliverVersionOpenEvents: deliverCindyVersionOpenEvents,
  runColdStartLaunchAction: () => {
    if (process.platform === 'darwin') return;
    const coldStartAction = resolveDesktopLaunchAction(process.argv);
    if (coldStartAction?.type === 'deep-link') {
      const coldStartUrl = coldStartAction.url;
      redactConsumedDeepLinkInArgv(process.argv, coldStartUrl);
      handleIncomingDeepLink(coldStartUrl, 'cold-start-argv');
    } else if (coldStartAction?.type === 'open-folder') {
      handleIncomingOpenFolder(coldStartAction.workingDir, 'cold-start-argv');
    } else if (coldStartAction?.type === 'share-file') {
      handleIncomingShareFile(coldStartAction.filePath, 'cold-start-argv');
    } else if (coldStartAction?.type === 'cindy-file') {
      openCindyFileFromOs(coldStartAction.filePath, 'cold-start-argv');
    }
  },
  registerPackagedOsIntegrations: () => {
    if (!mayRegisterWithOs()) return;
    void registerFolderContextMenu();
    registerCindyFileAssociation();
    void healWindowsShortcuts();
  },
});

const createWindow = (initialRoute?: '/cc-agent') => {
  let resourceUsagePrewarmTimer: ReturnType<typeof setTimeout> | null = null;
  const platformOptions =
    process.platform === 'darwin'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 12, y: 16 } }
      : { frame: false };

  const swallowActivationClick = readWindowBehaviorSettings().swallowActivationClick;

  const persistedTheme =
    process.platform === 'win32' || process.platform === 'darwin'
      ? readWindowThemeSnapshot()
      : null;
  const isDark =
    process.platform === 'win32'
      ? resolveAppThemeIsDark(
          nativeTheme.shouldUseDarkColors,
          persistedTheme?.mode,
          persistedTheme?.resolvedIsDark,
        )
      : nativeTheme.shouldUseDarkColors;
  const gpuFallback = isHardwareAccelerationDisabled();
  const bgColor =
    process.platform === 'darwin' && !gpuFallback
      ? '#00000000'
      : isDark
        ? '#1f1f1e'
        : '#f8f8f6';
  const winBackdropConfig = resolveVibrancyConfig(
    persistedTheme?.familyId ?? 'cindy',
    isDark,
    process.platform,
  );
  const windowTransparent =
    !gpuFallback &&
    (process.platform === 'win32'
      ? resolveWindowsWindowTransparent(winBackdropConfig, persistedTheme?.needsTransparentWindow)
      : process.platform === 'darwin'
        ? resolveMacWindowTransparent(winBackdropConfig, persistedTheme?.needsTransparentWindow)
        : true);

  const mainWindowStateFile = 'window-state.json';
  const persistedMaximized = readPersistedWindowMaximized(
    path.join(app.getPath('userData'), mainWindowStateFile),
  );
  const minimumSize = { width: process.platform === 'darwin' ? NARROW_CHAT_WINDOW_MIN_WIDTH : 800, height: 600 };
  const defaultWindowWidth = 1280;
  const defaultWindowHeight = 800;
  const mainWindowState = windowStateKeeper({
    file: mainWindowStateFile,
    defaultWidth: defaultWindowWidth,
    defaultHeight: defaultWindowHeight,
    fullScreen: process.platform !== 'darwin',
  });
  const shouldRestoreMacFullscreen = process.platform === 'darwin' && mainWindowState.isFullScreen;
  const restorePlan = planWindowRestore(
    {
      x: mainWindowState.x,
      y: mainWindowState.y,
      width: mainWindowState.width,
      height: mainWindowState.height,
      isMaximized: persistedMaximized || Boolean(mainWindowState.isMaximized),
      isFullScreen: Boolean(mainWindowState.isFullScreen),
    },
    screen,
    { restoringMacFullscreen: shouldRestoreMacFullscreen },
  );
  const shouldRestoreMaximized = restorePlan.restoreMaximized;
  const replacementBounds = restorePlan.replaceWithDefaultSize
    ? fitReplacementStartupBounds(
        { x: mainWindowState.x, y: mainWindowState.y },
        { width: defaultWindowWidth, height: defaultWindowHeight },
        screen.getDisplayMatching({
          x: mainWindowState.x,
          y: mainWindowState.y,
          width: defaultWindowWidth,
          height: defaultWindowHeight,
        }).workArea,
      )
    : null;
  const mainWindow = new BrowserWindow({
    ...(replacementBounds
      ? replacementBounds
      : {
          x: mainWindowState.x,
          y: mainWindowState.y,
          width: mainWindowState.width,
          height: mainWindowState.height,
        }),
    minWidth: minimumSize.width,
    minHeight: minimumSize.height,
    title: BRAND_NAME,
    icon: app.isPackaged
      ? path.join(process.resourcesPath, 'icon.png')
      : path.join(__dirname, '../../resources/icon.png'),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: bgColor,
    transparent: windowTransparent,
    ...(process.platform === 'win32' && winBackdropConfig.backgroundMaterial
      ? {
          backgroundMaterial: winBackdropConfig.backgroundMaterial,
          backgroundColor: winBackdropConfig.backgroundColor,
        }
      : {}),
    ...(process.platform === 'darwin' && !gpuFallback ? { vibrancy: 'hud' as const } : {}),
    acceptFirstMouse: !swallowActivationClick,
    ...platformOptions,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [
        createWindowBackdropMaterialArgument(winBackdropConfig.backgroundMaterial ?? 'none'),
        ...(persistedTheme?.attachedMode ? [createAttachedThemeModeArgument(persistedTheme.attachedMode)] : []),
        createVoiceGlobalShortcutSupportedArgument(
          supportsGlobalVoiceShortcut(process.platform, process.env),
        ),
        ...(gpuFallback ? [createGpuFallbackArgument()] : []),
        ...cloudWindowArguments(),
        ...(hostClientMode ? [HOST_CLIENT_MODE_ARGUMENT] : []),
        ...(serviceSetupAvailable ? [serviceAttached ? SERVICE_ACTIVE_ARGUMENT : SERVICE_SETUP_ARGUMENT] : []),
        ...(hostSwitchOffered ? [HOST_SWITCH_ARGUMENT] : []),
        ...(hostClientMode && getActiveAttachedClientData()?.firstServiceConnection ? [FIRST_SERVICE_CONNECTION_ARGUMENT] : []),
        ...(mcpAppRetentionV2Enabled ? [MCP_APP_RETENTION_V2_ARGUMENT] : []),
        ...networkFileKeyArguments(),
      ],
      spellcheck: false,
      backgroundThrottling: true,
      webviewTag: true,
      ...LOCKED_SECURE_WEB_PREFERENCES,
    },
  });
  markAppContentWindow(mainWindow);
  bindPluginUsageForegroundInput(mainWindow);
  if (process.platform === 'win32' && windowTransparent) markWindowsTransparentWindow(mainWindow);
  if (process.platform === 'darwin' && windowTransparent) markMacTransparentWindow(mainWindow);
  installWindowsTransparentTitleBar(mainWindow, () => {
    mainWindowMaximizeRecoveryController?.notifyUserUnmaximizeIntent();
  });
  installSelectionContextMenu(mainWindow);
  installWindowResponsivenessDiagnostics(mainWindow, { label: 'main' });
  hostWindowRoles.replaceMain();
  mainWindowRef = mainWindow;
  mainWindowHasLiveProjection = false;
  syncMainWindowBackgroundThrottling();
  trackMainWindow(mainWindow, () => isQuitting);
  applyMainWindowBackgroundThrottling();
  applyPageZoomLevel(mainWindow, getPersistedWindowZoom());
  mainWindow.webContents.on('did-finish-load', () => {
    if (mainWindow.isDestroyed()) return;
    applyPageZoomLevel(mainWindow, getPersistedWindowZoom());
  });
  installWindowZoomRestoration(mainWindow);
  setDeepLinkMainWindow(mainWindow);
  mainWindow.once('closed', () => {
    if (resourceUsagePrewarmTimer) {
      clearTimeout(resourceUsagePrewarmTimer);
      resourceUsagePrewarmTimer = null;
    }
    clearSecondaryWindowPrewarmTimer();
    resourceUsageWindowController.destroyWindow();
    windowsQuotaPanel?.destroyWindow();
    linuxQuotaPanelLifecycle.onMainWindowClosed();
    remoteDesktopViewerWindows.reset();
    deviceTerminalWindows.reset();
    cloudLoginWindowLifecycle.destroy();
    rsbWindowController.destroyWindow();
    sidebarTabWindowsController.destroyAllWindows();
    destroySecondaryWindowSpare();
    if (mainWindowRef === mainWindow) { hostWindowRoles.replaceMain(); mainWindowRef = null; }
    setDeepLinkMainWindow(null);
  });
  const makeTestWindow = createMakeTestWindowBehavior({
    isPackaged: app.isPackaged,
    environment: process.env,
    focus: () => activateMainWindow(),
    quit: () => app.quit(),
  });
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    if (makeTestWindow.close(event)) return;
    if (process.platform === 'darwin') {
      event.preventDefault();
      cloudLoginWindowLifecycle.reset();
      resourceUsageWindowController.hideWithOwner();
      if (mainWindow.isFullScreen()) {
        mainWindow.once('leave-full-screen', () => {
          if (!mainWindow.isDestroyed()) mainWindow.hide();
        });
        mainWindow.setFullScreen(false);
      } else {
        mainWindow.hide();
      }
      return;
    }
    event.preventDefault();
    if (process.platform === 'win32') {
      const behavior = readWindowBehaviorSettings().windowsCloseBehavior;
      if (!behavior) {
        windowsClosePromptFallback.request();
        return;
      }
      applyWindowsCloseBehavior(mainWindow, behavior);
      return;
    }
    if (process.platform === 'linux') {
      const behavior = readWindowBehaviorSettings().linuxCloseBehavior;
      if (!behavior) {
        linuxClosePromptFallback.request();
        return;
      }
      applyLinuxMainWindowCloseBehavior(
        mainWindow,
        behavior,
        () => app.quit(),
        () => minimizeWindow(mainWindow),
      );
      return;
    }
    app.quit();
  });
  void ensureMainAppPresence('main-window-created', mainWindow);
  if (process.platform === 'win32') ensureWindowsTray();
  if (process.platform === 'linux') {
    if (linuxSessionHasXEmbedTrayFallback()) linuxTray.ensure();
    void linuxTrayHostRecovery.refresh();
    mainWindow.on('focus', () => void linuxTrayHostRecovery.refresh());
  }

  installApplicationMenu(
    mainWindow,
    currentApplicationMenuLocale ?? getInitialApplicationLocale(),
  );

  installNewMakerWindowShortcut(mainWindow);

  installWindowFullscreenStateBroadcast(mainWindow, {
    getDisplayBounds: (bounds) => screen.getDisplayMatching(bounds).bounds,
  });
  installMacFullscreenDesyncRecovery(mainWindow, {
    windowLabel: 'main',
    trafficLightPosition: { x: 12, y: 16 },
    minSize: minimumSize,
    shouldShowWindowButtons: () => {
      const regions = readPluginUiRegions(mainWindow);
      return regions.workspace && regions.windowControls;
    },
  });

  manageWindowStatePreservingNormalBounds(mainWindowState, sidebarWindowExpansion.persistenceView(mainWindow, screen), screen);
  if (restorePlan.replaceWithDefaultSize) {
    commitReplacedNormalBounds(mainWindowState, mainWindow);
  }
  if (shouldRestoreMaximized && !mainWindow.isMaximized()) mainWindow.maximize();
  if (process.platform === 'win32') {
    const maximizeRecovery = installMainWindowMaximizeRecovery(mainWindow, screen, {
      armed: shouldRestoreMaximized,
      log: createSchedulerLogger('main-window-maximize-recovery'),
    });
    mainWindowMaximizeRecoveryController = maximizeRecovery;
    const removeNativeRestoreIntent = installMainWindowNativeRestoreIntent(
      mainWindow,
      maximizeRecovery.notifyUserUnmaximizeIntent,
    );
    mainWindow.once('closed', () => {
      removeNativeRestoreIntent();
      if (mainWindowMaximizeRecoveryController === maximizeRecovery) {
        mainWindowMaximizeRecoveryController = null;
      }
    });
  }

  if (!app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') {
        mainWindow.webContents.toggleDevTools();
      }
    });
  }

  const startupReveal = createStartupReveal({
    window: mainWindow,
    reveal: (trigger) => revealMainWindow(trigger),
    schedule: (callback, delayMs) => {
      const handle = setTimeout(callback, delayMs);
      handle.unref?.();
      return handle;
    },
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    fallbackDelayMs: MAIN_WINDOW_REVEAL_FALLBACK_DELAY_MS,
  });
  mainWindow.once('ready-to-show', () => {
    startupReveal.onReadyToShow();
  });
  mainWindow.webContents.once('did-finish-load', () => {
    startupReveal.onDidFinishLoad();
  });

  function revealMainWindow(trigger: StartupRevealTrigger): void {
    showMainWindowAndRestoreFullscreen(mainWindow, {
      restoreFullscreen: shouldRestoreMacFullscreen,
    });
    mainWindowRevealLog.info('main window revealed', {
      trigger,
      visible: mainWindow.isVisible(),
      minimized: mainWindow.isMinimized(),
      focused: mainWindow.isFocused(),
      ...(process.platform === 'linux'
        ? { ozonePlatform: app.commandLine.getSwitchValue('ozone-platform') }
        : {}),
    });
    makeTestWindow.ready();
    viewerResumeReadyWindows.add(mainWindow);
    maybeResumeRemoteDesktopViewer();
    refreshWindowsAppBadge();
    if (!app.isPackaged || isCindyVersionLaunchPending())
      markDesktopDevWindowReady(mainWindow.webContents.getOSProcessId());
    worktreeMaintenanceReadyWindows.add(mainWindow);
    startReadyWorktreeMaintenance();
    void runComputerUseSmokeIfRequested(mainWindow);
    resourceUsagePrewarmTimer = setTimeout(() => {
      resourceUsagePrewarmTimer = null;
      if (isQuitting || mainWindowRef !== mainWindow || mainWindow.isDestroyed()) return;
      resourceUsageWindowController.setLocale(
        currentApplicationMenuLocale ?? getInitialApplicationLocale(),
      );
      windowsQuotaPanel?.start();
      if (hostDelegation()?.instanceId) prewarmSshPassphraseWindow(mainWindow);
      linuxQuotaPanelLifecycle.markMainWindowPrewarmReady();
      remoteDesktopViewerWindows.setLocale(
        currentApplicationMenuLocale ?? getInitialApplicationLocale(),
      );
      deviceTerminalWindows.setLocale(currentApplicationMenuLocale ?? getInitialApplicationLocale());
      cloudLoginWindowLifecycle.setLocale(currentApplicationMenuLocale ?? getPreferredApplicationLocale());
    }, 1_500);
    resourceUsagePrewarmTimer.unref?.();
    scheduleStartupBackfill();
    updatePresentationRecovery?.onWindowReady();
    if (process.env.OPEN_DEVTOOLS === '1') {
      mainWindow.webContents.openDevTools();
    }
  }

  setGhostNodeRuntimeStartAttemptContextReader(() => {
    let observedMainWindowState:
      'absent' | 'hidden' | 'minimized' | 'visible-unfocused' | 'focused' | 'unknown' = 'unknown';
    try {
      if (mainWindow.isDestroyed()) observedMainWindowState = 'absent';
      else if (mainWindow.isMinimized()) observedMainWindowState = 'minimized';
      else if (!mainWindow.isVisible()) observedMainWindowState = 'hidden';
      else if (mainWindow.isFocused()) observedMainWindowState = 'focused';
      else observedMainWindowState = 'visible-unfocused';
    } catch {
      observedMainWindowState = 'unknown';
    }
    let observedScreenState: 'active' | 'idle' | 'locked' | 'unknown' = 'unknown';
    try {
      const state = powerMonitor.getSystemIdleState(60);
      if (state === 'active' || state === 'idle' || state === 'locked') {
        observedScreenState = state;
      }
    } catch {
      observedScreenState = 'unknown';
    }
    return { observedMainWindowState, observedScreenState };
  });
  installWindowHiddenBroadcast(mainWindow);
  installScreenLockedBroadcast(mainWindow);
  const setWallpaperProjection = installWallpaperOcclusion(mainWindow);
  installWindowNavigationGestures(mainWindow, { role: 'main' });
  attachWorkLouderCodexWindowReveal(mainWindow);

  mainWindow.webContents.on('found-in-page', (_event, result) => {
    mainWindow.webContents.send('find-in-page:result', {
      requestId: result.requestId,
      activeMatchOrdinal: result.activeMatchOrdinal,
      matches: result.matches,
      finalUpdate: result.finalUpdate,
    });
  });

  const devWindowUrl = MAIN_WINDOW_VITE_DEV_SERVER_URL ? new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL) : null;
  if (devWindowUrl && initialRoute) devWindowUrl.hash = initialRoute;
  const devOrigin = devWindowUrl?.origin ?? null;
  const isInternalUrl = (url: string): boolean => {
    if (!devOrigin) return false;
    try {
      return new URL(url).origin === devOrigin;
    } catch {
      return false;
    }
  };
  guardAppWindowNavigation(mainWindow.webContents);
  const liveProjection = registerLiveProjection(
    mainWindow,
    () => mainWindowRef === mainWindow && isTrustedAppRendererWindow(mainWindow),
    active => {
      if (mainWindowRef !== mainWindow) return;
      mainWindowHasLiveProjection = active;
      syncMainWindowBackgroundThrottling();
      setWallpaperProjection(active);
    },
  );
  mainWindow.webContents.setWindowOpenHandler(details => {
    const projection = liveProjection(details);
    if (projection) return projection;
    const { url } = details;
    if (isInternalUrl(url)) return { action: 'allow' };
    openExternalLink(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('preload-error', (_e, preloadPath, error) => {
    rendererGuardLog.error(`preload-error path=${preloadPath} error=${error.message}`);
  });
  mainWindow.webContents.on('console-message', (details) => {
    const { level } = details;
    if (level === 'error') {
      rendererConsoleLog.error(
        `renderer console.error ${formatRendererConsoleMessage(details)}`,
      );
    } else if (level === 'warning' && !app.isPackaged) {
      rendererConsoleLog.warn(
        `renderer console.warn ${formatRendererConsoleMessage(details)}`,
      );
    }
  });
  let devLoadRetries = 0;
  if (personalMonitorEnvironment) {
    onWebContentsEvent(mainWindow.webContents, 'did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) personalLoadFailures.delete(mainWindow);
    });
  }
  mainWindow.webContents.on(
    'did-fail-load',
    (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      rendererGuardLog.error(
        `did-fail-load code=${errorCode} desc=${errorDescription} url=${validatedURL}`,
      );
      if (devWindowUrl && devLoadRetries < 5 && !mainWindow.isDestroyed()) {
        devLoadRetries += 1;
        const delayMs = 1000 * devLoadRetries;
        rendererGuardLog.info(`retrying loadURL in ${delayMs}ms (attempt ${devLoadRetries}/5)`);
        setTimeout(() => {
          if (!mainWindow.isDestroyed()) void mainWindow.loadURL(devWindowUrl.href);
        }, delayMs);
      } else if (personalMonitorEnvironment) {
        personalLoadFailures.set(mainWindow, errorCode);
      }
    },
  );

  if (devWindowUrl) {
    mainWindow.loadURL(devWindowUrl.href);
    rendererBootGuard?.dispose();
    rendererBootGuard = new RendererBootGuard(mainWindow.webContents, {
      logError: (msg) => rendererGuardLog.error(msg),
      logInfo: (msg) => rendererGuardLog.info(msg),
    });
    rendererBootGuard.start();
    mainWindow.once('closed', () => {
      rendererBootGuard?.dispose();
      rendererBootGuard = null;
    });
  } else {
    mainWindow.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), { hash: initialRoute });
  }
};

let disposeSkillhubAutoSyncAuthListener: (() => void) | null = null;
let disposeProviderAccessAuthListener: (() => void) | null = null;
let pluginMarketSyncInFlightScope: string | null = null;
let lastPluginMarketSyncScope: string | null = null;
let lastPluginMarketSyncAt = 0;
let lastPluginMarketForegroundScope: string | null = null;
let lastPluginMarketForegroundAt = 0;
const pluginMarketSyncScheduler = new PluginMarketBackgroundSyncScheduler({
  periodicBaseMs: PLUGIN_MARKET_PERIODIC_SYNC_MS,
  periodicJitterMs: PLUGIN_MARKET_PERIODIC_SYNC_JITTER_MS,
  isScopeCurrent: (scopeKey) =>
    !isAppSessionBoundaryPending()
    && Boolean(getActiveAppSession().dataOwnerId)
    && activeOwnerScopeKey() === scopeKey,
  onPeriodicSync: (minIntervalMs) => syncPluginMarketForActiveOwner(minIntervalMs, 'periodic'),
  onRetrySync: (_scopeKey, trigger) => syncPluginMarketForActiveOwner(0, trigger),
});

let startupDatabaseSizeWarningStatus: DatabaseSizeWarningStatus = { databaseBytes: null };
let startupDatabaseSizeWarningStatusChecked = false;
let startupDatabaseSizeWarningOwnerScope: string | null = null;

function collectCurrentDatabaseSizeWarningStatus(): DatabaseSizeWarningStatus {
  return collectDatabaseSizeWarningStatus({
    getCurrentDbPath: localDbGetCurrentDbPath,
    getCurrentUserId: getCurrentDbClientUserId,
    resolveDbPathForUser: getDbPathForUser,
  });
}

function broadcastDatabaseSizeWarningChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send('database-size-warning:changed');
    }
  }
}

const databaseSizeWarningSettingsWatcher = createDatabaseSizeWarningSettingsWatcher(() => {
  broadcastDatabaseSizeWarningChanged();
});

onQuit('database-size-warning-settings-watcher', () => databaseSizeWarningSettingsWatcher.dispose());

function rebindDatabaseSizeWarningSettingsWatcher(): void {
  databaseSizeWarningSettingsWatcher.rebind(getDatabaseSizeWarningSettingsFilePath());
}

function checkDatabaseSizeWarningAtStartup(): void {
  const ownerScope = activeOwnerScopeKey();
  if (
    startupDatabaseSizeWarningStatusChecked &&
    startupDatabaseSizeWarningOwnerScope === ownerScope
  )
    return;
  startupDatabaseSizeWarningStatus = collectCurrentDatabaseSizeWarningStatus();
  startupDatabaseSizeWarningStatusChecked = true;
  startupDatabaseSizeWarningOwnerScope = ownerScope;
  dbClientLog.info(
    'database size warning startup check completed',
    startupDatabaseSizeWarningStatus,
  );
  broadcastDatabaseSizeWarningChanged();
}

function syncPluginMarketForActiveOwner(
  minIntervalMs = 0,
  trigger: 'owner-ready' | 'foreground' | 'resume' | 'periodic' = 'periodic',
): void {
  const session = getActiveAppSession();
  if (!session.dataOwnerId || isAppSessionBoundaryPending()) return;
  const scope = activeOwnerScopeKey();
  pluginMarketSyncScheduler.onOwnerScopeChange(scope);
  if (trigger === 'foreground') {
    if (scope === lastPluginMarketForegroundScope && Date.now() - lastPluginMarketForegroundAt < minIntervalMs) return;
    void foregroundMarketPostCommitStep.run(scope, async () => {
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) return 'deferred';
      lastPluginMarketForegroundScope = scope;
      lastPluginMarketForegroundAt = Date.now();
      return refreshForegroundMarketPlugins();
    });
    return;
  }
  if (scope === pluginMarketSyncInFlightScope) return;
  const now = Date.now();
  if (scope === lastPluginMarketSyncScope && now - lastPluginMarketSyncAt < minIntervalMs) {
    return;
  }
  pluginMarketSyncInFlightScope = scope;
  const rateLimit: { event: PluginMarketRateLimitEvent | null } = { event: null };
  void marketPostCommitStep.run(scope, async () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) return 'deferred';
    lastPluginMarketSyncScope = scope;
    lastPluginMarketSyncAt = Date.now();
    const outcome = await syncDefaultMarketPlugins(trigger, {
      onRateLimited: (info) => {
        rateLimit.event = info;
      },
    });
    if (!isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope) {
      if (outcome === 'completed') {
        pluginMarketSyncScheduler.recordSyncCompleted(scope);
      } else if (outcome === 'failed' && rateLimit.event) {
        pluginMarketSyncScheduler.scheduleRateLimitRetry(
          scope,
          rateLimit.event.retryAt,
          trigger,
          { suppressedByCooldown: rateLimit.event.suppressedByCooldown },
        );
      } else {
        pluginMarketSyncScheduler.recordSyncNonRateLimitOutcome(scope);
      }
    }
    return outcome;
  }).finally(() => {
    if (pluginMarketSyncInFlightScope === scope) pluginMarketSyncInFlightScope = null;
  });
}

function parseOptionalDeviceLinkDeviceId(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0 || trimmed.length > 256 || value !== trimmed) {
    throwIpcError(
      'INVALID_PARAMS',
      'deviceLinkDeviceId must be a non-empty, trimmed string of at most 256 characters or null',
    );
  }
  return trimmed;
}

const registerIpcHandlers = () => {
  if (getInstanceConfig()) {
    configureAdditionalSettingsRuntime({
      chatEmbedding: {
        context: chatEmbeddingDefaultContext,
        available: () => !hostClientMode && isChatEmbeddingAvailable(),
        reconcile: scheduleChatEmbeddingRuntimeReconcile,
      },
    });
    registerHostSettingsIpc(broadcastDatabaseSizeWarningChanged);
  }
  if (cloudInstancesEnabled()) {
    const isOpenSender = (sender: Electron.WebContents) => isResourceUsageOpenSender({
      sender, mainWindow: mainWindowRef,
      senderWindow: BrowserWindow.fromWebContents(sender), isSecondaryAppWindow,
    });
    registerCloudSettingsClientIpc({
      title: () => t('cloudSettings.onboarding.initialize'),
      isOpenSender,
      ...(hostClientMode ? { hostWindow: createHostCloudLoginRuntimeHooks(isOpenSender) } : {}),
      createWindow: () => createResourceUsageWindow(undefined, {
        title: t('cloudSettings.onboarding.initialize'),
        preload: 'cloudLoginWindowPreload.js', query: 'cloudLoginWindow', hash: '/cloud-login-window',
        width: 760, height: 720, minWidth: 600, minHeight: 640,
        register: markCloudLoginWindow, loginCaptcha: true,
      }),
    });
  }
  ipcMain.handle('database-size-warning:get-settings', (event) => {
    assertTrustedAppRendererEvent(event);
    const state = readDatabaseSizeWarningSettingsState();
    return {
      ...state.value,
      isCustomized: state.isCustomized,
      defaultThresholdGiB: DEFAULT_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
    };
  });
  ipcMain.handle('database-size-warning:set-settings', async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const parsed = parseDatabaseSizeWarningSettingsPatch(payload);
    if ('error' in parsed) throwIpcError('INVALID_PARAMS', parsed.error);
    await writeDatabaseSizeWarningSettings(parsed.patch);
    const state = readDatabaseSizeWarningSettingsState();
    broadcastDatabaseSizeWarningChanged();
    return {
      ...state.value,
      isCustomized: state.isCustomized,
      defaultThresholdGiB: DEFAULT_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
    };
  });
  ipcMain.handle('database-size-warning:reset-settings', async (event) => {
    assertTrustedAppRendererEvent(event);
    await resetDatabaseSizeWarningSettings();
    const state = readDatabaseSizeWarningSettingsState();
    broadcastDatabaseSizeWarningChanged();
    return {
      ...state.value,
      isCustomized: state.isCustomized,
      defaultThresholdGiB: DEFAULT_DATABASE_SIZE_WARNING_THRESHOLD_GIB,
    };
  });
  ipcMain.handle('database-size-warning:get-status', (event) => {
    assertTrustedAppRendererEvent(event);
    return startupDatabaseSizeWarningStatus;
  });
  ipcMain.handle('database-size-warning:measure', (event) => {
    assertTrustedAppRendererEvent(event);
    return collectCurrentDatabaseSizeWarningStatus();
  });
  registerCloudDomainCall('database-size-warning:measure', () => collectCurrentDatabaseSizeWarningStatus());

  const getWindow = () => {
    if (mainWindowRef && !mainWindowRef.isDestroyed()) return mainWindowRef;
    const windows = BrowserWindow.getAllWindows();
    return windows.find((w) => !w.isDestroyed() && w.isMinimizable()) ?? windows[0];
  };

  registerBillingIpc({
    getMainWindow: () => mainWindowRef,
    requirePersonalAccount: () => {
      requireAppCapability(
        'canUseCindyAccountServices',
        'Billing requires a personal Cindy account.',
      );
      if (authManager.getAuthState().user?.membershipKind !== 'personal') {
        throwIpcError('PERMISSION_DENIED', 'Billing is only available to personal accounts.');
      }
    },
    readOwner: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending
      ? null : projectWindowOwnerStamp(),
  });

  initAppBadgeService({
    dismissReadCompletions,
    getWindow: () => getWindow() ?? null,
    onSessionAttentionMarked: (sessionId) => {
      getAgentIslandService()?.handleSessionAttentionMarked(sessionId);
    },
    onSessionManualUnreadMarked: (sessionId, onMarked) =>
      getAgentIslandService()?.handleManualUnreadMarked(sessionId, onMarked) ?? { marked: false },
    onListManualUnread: () =>
      getAgentIslandService()?.listManualUnreadSessionIds() ?? [],
    onSessionAttentionCleared: (sessionId, intent, expectedCompletionToken, options) =>
      getAgentIslandService()?.handleSessionAttentionCleared(
        sessionId,
        intent,
        expectedCompletionToken,
        options,
      ),
  });

  initNotificationService({
    isTaskAlertShownElsewhere: (kind) => getAgentIslandService()?.ownsTaskAlert(kind) === true,
    shouldSilenceTaskNotification: (kind) => getAgentIslandService()?.shouldSilenceTaskNotification(kind) === true,
    pendingInteractionAlert: (sessionId) => {
      const request = pendingRequestForAlert(sessionId);
      if (!request) return undefined;
      const permission = buildPermissionAlert(request, getPermissionAlertQuestion);
      const question = permission ? undefined : buildQuestionAlert(request);
      return permission || question ? { ...(permission ? { permission } : {}), ...(question ? { question } : {}) } : undefined;
    },
    getWindow: () => getWindow() ?? null,
    feishuIm,
  });
  initWecomGroupNotificationIpc();
  setCompanionAvatarResolver((request) => companionAvatarCache.resolve(request));
  registerMirrorCacheDeviceClearListener((deviceId) => projectIconCache.clearDevice(deviceId));
  initAgentIslandService({
    getMainWindow: () => getWindow() ?? null,
    isPlannedRemoteDaemonClose: isCcMgrUpgradeInFlight,
    onSessionActivityChange: (activity) => {
      updateInputDeviceSessionActivity(activity);
    },
    onDeviceSessionEvent: (event) => {
      if (hasFocusedAppWindow()) return;
      showDeviceSessionDesktopEvent(() => getWindow() ?? null, event);
    },
  })?.setAppFocused(hasFocusedAppWindow());
  let lastActivityRevision: number | undefined;
  const readHostActivity = () => getAgentIslandService()?.getForegroundTaskActivity() ?? null;
  let summaryTimer: ReturnType<typeof setTimeout> | undefined;
  const stopIslandUpdates = getAgentIslandService()?.subscribeTaskOverview(() => {
    if (summaryTimer) return;
    summaryTimer = setTimeout(() => {
      summaryTimer = undefined;
      publishHostTaskActivity(() => {
        const summary = readHostActivity();
        if (!summary || summary.revision === lastActivityRevision) return null;
        lastActivityRevision = summary.revision;
        return summary;
      });
    }, 80);
    summaryTimer.unref();
  });
  if (stopIslandUpdates) onQuit('foreground-task-activity', () => {
    clearTimeout(summaryTimer);
    stopIslandUpdates();
  });
  setSessionsSubscribedListener((controllerDeviceId, sessionId) => {
    publishHostTaskActivity(readHostActivity, controllerDeviceId);
    getAgentIslandService()?.replaySessionActivity((payload) => {
      pushSessionActivityToController(controllerDeviceId, payload);
    }, sessionId);
  });

  initMenubarDeviceIconPrefs({
    getWindow: () => getWindow() ?? null,
    onChange: refreshQuotaPanelsControlState,
  });
  initMenubarService({
    openNewTask: () => {
      const win = mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : null;
      if (win) dispatchApplicationMenuCommand(win, resolveNewMakerMenuCommand(false));
    },
  });
  onQuit('menubar-service', stopMenubarService);
  if (!authManager.isPassiveSharedUserDataInstance()) {
    const displayDemand = new DisplayDemand({
      runningTasks: () => getAgentIslandService()?.getLocalRunningTaskCount() ?? 0,
      nextScheduledRunAt: async () => {
        const next = (await getScheduleStorage().listActive())
          .map((schedule) => schedule.nextFireAt)
          .filter((at): at is number => typeof at === 'number');
        return next.length ? Math.min(...next) : null;
      },
      now: Date.now,
    });
    startAwayGuard({
      excludedWindows: setAwayCaptureExcludedWindows,
      notifyFailure: (reason) => showPrivacyScreenNotification(
        t('settings.windowBehavior.awayGuard.label'),
        t(
          reason === 'permission'
            ? 'settings.windowBehavior.awayGuard.permissionMissing'
            : reason === 'lockerUnavailable'
              ? 'settings.windowBehavior.awayGuard.lockerUnavailable'
              : 'settings.windowBehavior.awayGuard.previewUnavailable',
        ),
        () => openMainWindowSettingsNavigation({
          deviceId: authManager.getDeviceId(), tab: 'general', section: 'settings.windowBehavior.awayGuard.label',
        }),
      ),
      needsDisplay: () => displayDemand.needed(),
      enabled: () => readWindowBehaviorSettings().awayGuard,
      delaySeconds: () => readWindowBehaviorSettings().awayGuardDelaySeconds,
      cover: () => resolveAwayGuardCover(readWindowBehaviorSettings()),
      screenLocked: isDesktopScreenLocked,
      seedScreenLocked: seedDesktopScreenLocked,
      msSinceOwnerInput: () => msSinceForeignDesktopInput(),
    });
    startLinuxAwayCover();
    setPhysicalInputShielded(() => isAwayCoverUp() || isLinuxAwayCoverUp());
  }
  const agentIsland = getAgentIslandService();
  if (agentIsland) onQuit('agent-island-quota', startAgentIslandQuota(agentIsland, getQuotaOverviewService()));
  if (!authManager.isPassiveSharedUserDataInstance()) {
    const stopDesktopWidgets = startDesktopWidgets(getQuotaOverviewService());
    if (stopDesktopWidgets) onQuit('desktop-widgets', stopDesktopWidgets);
  }
  if (!authManager.isPassiveSharedUserDataInstance()) {
    const driverMaintenanceBusy = () => isComputerPermissionGuideActive() || isComputerDriverMaintenancePaused();
    const driverAutoUpdate = startComputerDriverAutoUpdate({
      attempt: async ({ shouldSkip }) => {
        if (driverMaintenanceBusy() || hasActiveComputerDriverMaintenance()) return { kind: 'busy' };
        let releaseMaintenance: () => void;
        try {
          releaseMaintenance = beginComputerDriverMaintenance();
        } catch {
          return { kind: 'busy' };
        }
        try {
          return await autoUpdateComputerDriver({
            shouldSkip,
            isBusy: () => driverMaintenanceBusy() || countActiveComputerDriverMaintenance() > 1,
            onProgress: (progress) => {
              for (const win of BrowserWindow.getAllWindows()) {
                if (!win.isDestroyed()) win.webContents.send('computer-driver-update-progress', progress);
              }
            },
          });
        } finally {
          releaseMaintenance();
        }
      },
      onUpdated: (record) => {
        if (!record.permissionsNeedAttention) return;
        showSettingsNotification(
          t('settings.computerUse.directControl.update.permissionNotice.title'),
          t('settings.computerUse.directControl.update.permissionNotice.body').replace('{{version}}', record.version),
          () => openMainWindowSettingsNavigation({
            deviceId: authManager.getDeviceId(), tab: 'computer-use', section: 'settings.computerUse.directControl.title',
          }),
        );
      },
    });
    onQuit('computer-driver-auto-update', () => driverAutoUpdate.stop());
  }

  initRegionScreenshot();
  onQuit('region-screenshot', stopRegionScreenshot);
  onQuit('global-app-shortcuts', registerGlobalAppShortcuts({
    showMainWindow: () => {
      if (isQuitting || !startupWindowCreationAllowed) return;
      if (!activateMainWindow()) createWindow('/cc-agent');
    },
    captureRegion: () => { void startRegionScreenshot(); },
  }));

  registerSecondaryWindowIpc({
    bindForegroundInput: bindPluginUsageForegroundInput,
    getMainWindow: () => mainWindowRef,
    getDetachedSidebarForSession: (sid) => rsbWindowController.getHandoffWindowForSession(sid),
    closeDetachedSidebarForSession: (sid) => rsbWindowController.closeIfOpenForSession(sid),
  });
  ipcMain.handle(
    MAKER_IPC_INVOKE.OPEN_SESSION_IN_NEW_WINDOW,
    (event, sessionId: unknown, deviceIdRaw: unknown, messageClientId: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      const deviceId = parseOptionalDeviceLinkDeviceId(deviceIdRaw);
      if (messageClientId != null && (
        typeof messageClientId !== 'string' || !messageClientId.trim() || messageClientId.length > 1024
      )) {
        throwIpcError('INVALID_PARAMS', 'messageClientId must be a non-empty string of at most 1024 characters');
      }
      const sourceWindow = BrowserWindow.fromWebContents(event.sender);
      openSessionInNewWindow(sessionId, sourceWindow ?? mainWindowRef, deviceId, undefined, messageClientId);
    },
  );

  ipcMain.handle(
    MAKER_IPC_INVOKE.OPEN_SESSION_IN_NEW_WINDOW_IF_DROPPED_OUTSIDE,
    (event, sessionId: unknown, deviceIdRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'sessionId required');
      }
      const deviceId = parseOptionalDeviceLinkDeviceId(deviceIdRaw);
      const sourceWindow = BrowserWindow.fromWebContents(event.sender);
      if (sourceWindow) endSessionDragPreview(sourceWindow);
      const nativeResult = sourceWindow
        ? consumeNativeSessionDragOpenResult(sourceWindow, sessionId, deviceId)
        : null;
      if (nativeResult !== null) return nativeResult;
      return openSessionInNewWindowIfDroppedOutside(
        sessionId,
        mainWindowRef,
        sourceWindow,
        deviceId,
      );
    },
  );

  ipcMain.handle(
    MAKER_IPC_INVOKE.SESSION_DRAG_PREVIEW_START,
    (event, labelRaw: unknown, sessionId: unknown, deviceIdRaw: unknown, paletteRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof labelRaw !== 'string' || typeof sessionId !== 'string' || sessionId.length === 0) {
        throwIpcError('INVALID_PARAMS', 'label and sessionId required');
      }
      const deviceId = parseOptionalDeviceLinkDeviceId(deviceIdRaw);
      const palette = parseSessionDragPreviewPalette(paletteRaw);
      if (!palette) {
        throwIpcError('INVALID_PARAMS', 'invalid session drag preview palette');
      }
      const sourceWindow = BrowserWindow.fromWebContents(event.sender);
      if (!sourceWindow || sourceWindow.isDestroyed()) return;
      beginSessionDragPreview(
        sourceWindow,
        truncateSessionDragPreviewLabel(labelRaw),
        sessionId,
        deviceId,
        palette,
      );
    },
  );

  ipcMain.handle(
    MAKER_IPC_INVOKE.SIDEBAR_TAB_DRAG_PREVIEW_START,
    (event, labelRaw: unknown, paletteRaw: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof labelRaw !== 'string') throwIpcError('INVALID_PARAMS', 'label required');
      const palette = parseSessionDragPreviewPalette(paletteRaw);
      if (!palette) throwIpcError('INVALID_PARAMS', 'invalid drag preview palette');
      const sourceWindow = BrowserWindow.fromWebContents(event.sender);
      if (!sourceWindow || sourceWindow.isDestroyed()) return;
      beginSidebarTabDragPreview(sourceWindow, truncateSessionDragPreviewLabel(labelRaw), palette);
    },
  );
  ipcMain.on(MAKER_SEND.SIDEBAR_TAB_DRAG_PREVIEW_END, (event) => {
    if (!isTrustedAppRendererEvent(event)) return;
    const sourceWindow = BrowserWindow.fromWebContents(event.sender);
    if (!sourceWindow || sourceWindow.isDestroyed()) return;
    endSidebarTabDragPreview(sourceWindow);
  });

  ipcMain.on(MAKER_SEND.SESSION_DRAG_PREVIEW_END, (event, dragEndAtMsRaw: unknown) => {
    if (!isTrustedAppRendererEvent(event)) return;
    const sourceWindow = BrowserWindow.fromWebContents(event.sender);
    if (!sourceWindow || sourceWindow.isDestroyed()) return;
    const receivedAtMs = Date.now();
    endSessionDragPreview(sourceWindow);
    if (!app.isPackaged) {
      const dragEndAtMs =
        typeof dragEndAtMsRaw === 'number' &&
        Number.isFinite(dragEndAtMsRaw) &&
        Math.abs(receivedAtMs - dragEndAtMsRaw) <= 60_000
          ? dragEndAtMsRaw
          : null;
      sessionDragPreviewLog.info(
        JSON.stringify({
          event: 'sessionDragPreview.end.dispatched',
          rendererToMainMs: dragEndAtMs === null ? null : Math.max(0, receivedAtMs - dragEndAtMs),
          hideApiDispatchMs: Date.now() - receivedAtMs,
        }),
      );
    }
  });

  function applyWindowVibrancy(familyId: string, isDark: boolean): void {
    const win = mainWindowRef;
    if (!win || win.isDestroyed()) return;
    const requested = resolveWindowVibrancyConfig(win, familyId, isDark, process.platform);
    const config =
      process.platform === 'win32'
        ? fitWindowsBackdropToWindow(requested, isWindowsTransparentWindow(win), isDark)
        : process.platform === 'darwin'
          ? fitMacBackdropToWindow(requested, isMacTransparentWindow(win))
          : requested;
    if (process.platform === 'win32') {
      writeWindowTransparencyHint(needsWindowsTransparentWindow(requested));
    } else if (process.platform === 'darwin') {
      writeWindowTransparencyHint(needsMacTransparentWindow(requested));
    }

    if (process.platform === 'win32' && config.backgroundMaterial) {
      win.setBackgroundMaterial(config.backgroundMaterial);
      win.webContents.send(WINDOW_BACKDROP_MATERIAL_CHANGED_CHANNEL, config.backgroundMaterial);
    }
    setWindowsWindowDarkMode(win, isDark);
    if (process.platform === 'darwin') applyMacWindowBackdrop(win, config);
    else win.setBackgroundColor(config.backgroundColor);
    applyVibrancyToSecondaryWindows(familyId, isDark);
  }

  ipcMain.on('theme:set-sidebar-width', (event, width: unknown) => {
    if (process.platform !== 'darwin' || !isTrustedTopLevelCindyRendererEvent(event)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) setMacSidebarWidth(win, width);
  });

  ipcMain.on('theme:apply-vibrancy', (event, rawPayload: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, 'theme:apply-vibrancy')) return;
    const payload = parseWindowThemeVibrancyPayload(rawPayload);
    if (!payload) return;
    if (payload.mode === undefined || payload.systemModeFollowsSystem === undefined) return;
    if (payload.wallpaperCovered !== undefined) {
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      if (senderWindow && !senderWindow.isDestroyed()) {
        setWindowWallpaperCovered(senderWindow, payload.wallpaperCovered);
        setWindowDesktopBlur(senderWindow, payload.desktopBlur ?? null);
      }
    }
    if (process.platform === 'win32' || process.platform === 'darwin') {
      writeWindowThemeSnapshot(
        payload.mode,
        payload.isDark,
        payload.familyId,
        payload.systemModeFollowsSystem,
      );
    }
    rememberResolvedAppTheme(payload.isDark);
    applyDockIcon(undefined, payload.isDark);
    applyWindowVibrancy(payload.familyId, payload.isDark);
  });

  ipcMain.on('get-app-version', (event) => {
    event.returnValue = app.getVersion();
  });

  ipcMain.on('get-os-release', (event) => {
    event.returnValue = os.release();
  });

  ipcMain.handle('app:get-arm64-translation', (event) =>
    isTrustedTopLevelCindyRendererEvent(event) && isRunningUnderArm64Translation());

  registerAuthStartupHintsIpc({
    ipcMain,
    getUserDataPath: () => app.getPath('userData'),
    hasPersistedSession: (userDataPath) => hasPersistedSessionHint({ userDataPath }),
    isTrustedEvent: (event) =>
      guardTrustedAppRendererIpcOnEvent(event, AUTH_STARTUP_HINTS_SYNC_CHANNEL),
  });

  ipcMain.on('get-app-display-version-info', (event) => {
    event.returnValue = getAppDisplayVersionInfo();
  });

  ipcMain.on(
    STARTUP_GATE_STALL_CHANNEL,
    createStartupGateStallReporter({
      isMainWindowTopFrame: (event) => {
        const { sender, senderFrame } = event as Electron.IpcMainEvent;
        const main = mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : null;
        return main !== null && sender === main.webContents && senderFrame === sender.mainFrame;
      },
      warn: (message) => rendererGuardLog.warn(message),
    }),
  );

  ipcMain.on(
    'renderer:log',
    (
      event,
      level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
      scope: string,
      msg: string,
    ) => {
      rendererBootGuard?.markAlive();
      if (scope === 'render-watchdog') {
        const win = event.sender.isDestroyed() ? null : BrowserWindow.fromWebContents(event.sender);
        const context = getRenderWatchdogContext(event.sender, win);
        writeFromRenderer(level, scope, `${msg} ${JSON.stringify(context)}`);
      } else {
        writeFromRenderer(level, scope, msg);
      }
    },
  );

  registerDesktopMemoryBootstrap(ipcMain, { hostClientMode, getMakerIfReady });
  cloudManagementProviderRegistry({ handle: (channel, handler) => ipcMain.handle(channel, handler) }).handle(
    MAKER_IPC_INVOKE.IM_DEFAULT_SETTINGS_GET,
    async (_e, rawChannel: unknown) => imDefaultSettingsWire(parseImDefaultSettingsChannel(rawChannel)),
  );
  ipcMain.handle(
    MAKER_IPC_INVOKE.IM_DEFAULT_SETTINGS_SET,
    async (event, patch: unknown, rawChannel: unknown) => {
      assertTrustedAppRendererEvent(event);
      const ownerScopeKey = activeOwnerScopeKey();
      const channel = parseImDefaultSettingsChannel(rawChannel);
      const parsedPatch = parseImDefaultSettingsPatch(patch);
      const routeDefaultChanged =
        fingerprintImDefaultSettings(previewImDefaultSettingsPatch(parsedPatch, channel)) !==
        readImDefaultSettingsFingerprint(channel);
      let prepared: Awaited<ReturnType<typeof prepareImDefaultSettingsChange>> = null;
      if (routeDefaultChanged) {
        try {
          prepared = await prepareImDefaultSettingsChange(channel);
        } catch (err) {
          throwIpcError(
            'INTERNAL',
            `渠道默认未保存：旧任务的跟随记录补全失败，请重试（${err instanceof Error ? err.message : String(err)}）`,
          );
        }
      }
      try {
        assertOwnerScopeSettledForWrite(ownerScopeKey);
      } catch (err) {
        throwIpcError(
          'INTERNAL',
          `渠道默认未保存：账号切换中，请重试（${err instanceof Error ? err.message : String(err)}）`,
        );
      }
      try {
        prepared?.assertStillCurrent();
      } catch (err) {
        throwIpcError(
          'INTERNAL',
          `渠道默认未保存：账号或数据库已切换，请重试（${err instanceof Error ? err.message : String(err)}）`,
        );
      }
      writeImDefaultSettingsPatch(parsedPatch, channel);
      return imDefaultSettingsWire(channel);
    },
  );
  ipcMain.handle(MAKER_IPC_INVOKE.IM_DEFAULT_SETTINGS_RESET, async (event, rawChannel: unknown) => {
    assertTrustedAppRendererEvent(event);
    const ownerScopeKey = activeOwnerScopeKey();
    const channel = parseImDefaultSettingsChannel(rawChannel);
    const routeDefaultChanged =
      readImDefaultSettingsFingerprint(channel) !== fingerprintImDefaultSettings(IM_DEFAULT_SETTINGS);
    let prepared: Awaited<ReturnType<typeof prepareImDefaultSettingsChange>> = null;
    if (routeDefaultChanged) {
      try {
        prepared = await prepareImDefaultSettingsChange(channel);
      } catch (err) {
        throwIpcError(
          'INTERNAL',
          `渠道默认未重置：旧任务的跟随记录补全失败，请重试（${err instanceof Error ? err.message : String(err)}）`,
        );
      }
    }
    try {
      assertOwnerScopeSettledForWrite(ownerScopeKey);
    } catch (err) {
      throwIpcError(
        'INTERNAL',
        `渠道默认未重置：账号切换中，请重试（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    try {
      prepared?.assertStillCurrent();
    } catch (err) {
      throwIpcError(
        'INTERNAL',
        `渠道默认未重置：账号或数据库已切换，请重试（${err instanceof Error ? err.message : String(err)}）`,
      );
    }
    if (channel) {
      resetImDefaultSettingsChannel(channel);
    } else {
      resetImDefaultSettingsGlobal();
    }
    return imDefaultSettingsWire(channel);
  });
  wireFeishuGroupProjectPorts();
  registerImChatSettingsIpc();
  registerImExistingTasksIpc();
  if (!hostClientMode) {
    registerDesktopSshCodexProvidersReader(listSshCodexProviders);
    registerModelGroupsIpc();
    registerModelGroupDecisionIpc();
  }
  ipcMain.handle(MAKER_IPC_INVOKE.SUBAGENT_MODEL_SETTINGS_GET, async () => {
    return subagentModelSettingsWire();
  });
  const updateSubagentSettings = async (patch: unknown, guard?: AppSettingsWriteGuard) => {
    const current = readSubagentModelSettings();
    const parsed = reconcileSubagentModelSettingsPatch(
      parseSubagentModelSettingsPatch(patch),
      current,
    );
    guard?.assertUnchanged();
    const needsCodexRestart =
      codexSpawnConfigChanged(current, { ...current, ...parsed }) && getMakerIfReady() !== null;
    if (!needsCodexRestart) {
      writeSubagentModelSettingsPatch(parsed);
      return { ...subagentModelSettingsWire(), codexRestartDeferred: false };
    }
    const ownerScopeKey = activeOwnerScopeKey();
    const stillValid = () =>
      !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScopeKey;
    return applyCodexSpawnConfigChangeWithRestart(async () => {
      if (!stillValid()) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'app session changed during codex restart; write dropped',
        );
      }
      guard?.assertUnchanged();
      writeSubagentModelSettingsPatch(parsed);
      return subagentModelSettingsWire();
    }, stillValid);
  };
  ipcMain.handle(MAKER_IPC_INVOKE.SUBAGENT_MODEL_SETTINGS_SET, async (event, patch: unknown) => { assertTrustedAppRendererEvent(event); return updateSubagentSettings(patch); });
  const restoreSubagentSettings = async (guard?: AppSettingsWriteGuard) => {
    guard?.assertUnchanged();
    const needsCodexRestart =
      codexSpawnConfigChanged(readSubagentModelSettings(), SUBAGENT_MODEL_SETTINGS_DEFAULTS) &&
      getMakerIfReady() !== null;
    if (!needsCodexRestart) {
      resetSubagentModelSettings();
      return { ...subagentModelSettingsWire(), codexRestartDeferred: false };
    }
    const ownerScopeKey = activeOwnerScopeKey();
    const stillValid = () =>
      !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScopeKey;
    return applyCodexSpawnConfigChangeWithRestart(async () => {
      if (!stillValid()) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'app session changed during codex restart; reset dropped',
        );
      }
      guard?.assertUnchanged();
      resetSubagentModelSettings();
      return subagentModelSettingsWire();
    }, stillValid);
  };
  ipcMain.handle(MAKER_IPC_INVOKE.SUBAGENT_MODEL_SETTINGS_RESET, async (event) => { assertTrustedAppRendererEvent(event); return restoreSubagentSettings(); });

  registerRuntimeSettingsSection({
    id: 'subagent-models', title: '子代理模型',
    description: 'Claude Code 子代理模型及来源；Codex 智能调配开关。Codex 忙碌时沿用设置页的延迟生效规则。',
    effective: 'new-sessions-or-when-idle',
    schema: settingsSchema.strictObject({ claudeCode: settingsSchema.string().min(1).max(256).nullable().optional(),
      claudeCodeProviderId: settingsSchema.string().min(1).max(256).nullable().optional(),
      codexSmartSubagentRouting: settingsSchema.boolean().optional() }),
    read: subagentModelSettingsWire, update: updateSubagentSettings, reset: restoreSubagentSettings,
  });
  ipcMain.handle(MAKER_IPC_INVOKE.SILENT_ENCRYPTED_RETRY_GET, async () => {
    return silentEncryptedRetryWire();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.SILENT_ENCRYPTED_RETRY_SET, async (_e, enabled: unknown) => {
    if (typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'silent encrypted retry enabled required (boolean)');
    }
    writeSilentEncryptedRetryEnabled(enabled);
    return {
      ...silentEncryptedRetryWire(),
      effective: 'immediate' as const,
    };
  });
  ipcMain.handle(MAKER_IPC_INVOKE.SILENT_ENCRYPTED_RETRY_RESET, async () => {
    resetSilentEncryptedRetrySettings();
    return {
      ...silentEncryptedRetryWire(),
      effective: 'immediate' as const,
    };
  });
  ipcMain.handle(MAKER_IPC_INVOKE.SESSION_RUNTIME_FALLBACK_GET, async (event) => {
    assertTrustedAppRendererEvent(event);
    return sessionRuntimeFallbackWire();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.SESSION_RUNTIME_FALLBACK_SET, async (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'session runtime fallback enabled required (boolean)');
    }
    writeSessionRuntimeFallbackEnabled(enabled);
    return { ...sessionRuntimeFallbackWire(), effective: 'immediate' as const };
  });
  ipcMain.handle(MAKER_IPC_INVOKE.SESSION_RUNTIME_FALLBACK_RESET, async (event) => {
    assertTrustedAppRendererEvent(event);
    resetSessionRuntimeFallbackSettings();
    return { ...sessionRuntimeFallbackWire(), effective: 'immediate' as const };
  });

  ipcMain.handle(MAKER_IPC_INVOKE.CODEX_COMPACTION_GET, async (event) => {
    assertTrustedAppRendererEvent(event);
    return codexCompactionWire();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.CODEX_COMPACTION_SET, async (event, enabled: unknown, owner: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCompactionMutationOwner(owner);
    if (enabled !== null && typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'codex compaction enabled must be boolean or null');
    }
    writeCodexServerCompaction(enabled as boolean | null);
    return codexCompactionWire();
  });
  registerRuntimeSettingsSection({
    id: 'codex-compaction', title: 'Codex 服务器压缩',
    description: 'Codex 引擎是否使用服务器端上下文压缩（默认开启）；关闭后改由本机压缩。全局设置，影响以后所有 Codex 任务。按型号的自动压缩阈值用 set_model_configuration。',
    effective: 'next-turn',
    schema: settingsSchema.strictObject({ enabled: settingsSchema.boolean().optional() }),
    read: () => {
      const state = readCodexCompactionState();
      return { value: { enabled: state.value.serverEnabled !== false }, defaults: { enabled: true }, isCustomized: state.isCustomized };
    },
    update: (patch, guard) => { guard?.assertUnchanged(); writeCodexServerCompaction(patch.enabled as boolean); },
    reset: guard => { guard?.assertUnchanged(); writeCodexServerCompaction(null); },
  });

  ipcMain.handle(MAKER_IPC_INVOKE.COMPACTION_GET_PCT, async (event) => {
    assertTrustedAppRendererEvent(event);
    return readCompactionPct();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.COMPACTION_GET_STATE, async (event) => {
    assertTrustedAppRendererEvent(event);
    return compactionWire();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.COMPACTION_RESET_PCT, async (event, owner: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCompactionMutationOwner(owner);
    resetCompactionPct();
    return compactionWire();
  });
  ipcMain.handle(
    MAKER_IPC_INVOKE.COMPACTION_SET_PCT,
    async (event, pct: unknown, owner: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof pct !== 'number' || !Number.isFinite(pct)) {
        throwIpcError('INVALID_PARAMS', 'compaction pct required (number)');
      }
      assertCompactionMutationOwner(owner);
      writeCompactionPct(pct);
      return compactionWire();
    },
  );

  ipcMain.handle(MAKER_IPC_INVOKE.PI_COMPACTION_GET_PCT, async (event) => {
    assertTrustedAppRendererEvent(event);
    return readPiCompactionPct();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.PI_COMPACTION_GET_STATE, async (event) => {
    assertTrustedAppRendererEvent(event);
    return piCompactionWire();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.PI_COMPACTION_RESET_PCT, async (event, owner: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCompactionMutationOwner(owner);
    resetPiCompactionPct();
    return piCompactionWire();
  });
  ipcMain.handle(
    MAKER_IPC_INVOKE.PI_COMPACTION_SET_PCT,
    async (event, pct: unknown, owner: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof pct !== 'number' || !Number.isFinite(pct)) {
        throwIpcError('INVALID_PARAMS', 'pi compaction pct required (number)');
      }
      assertCompactionMutationOwner(owner);
      writePiCompactionPct(pct);
      return piCompactionWire();
    },
  );

  ipcMain.handle(
    WINDOW_BEHAVIOR_SET_SWALLOW_ACTIVATION_CLICK_CHANNEL,
    async (_e, enabled: unknown) => {
      if (typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'swallowActivationClick required (boolean)');
      }
      writeSwallowActivationClick(enabled);
      return { ok: true as const };
    },
  );
  ipcMain.handle(WINDOW_BEHAVIOR_GET_WINDOWS_CLOSE_BEHAVIOR_CHANNEL, async () => {
    return readWindowBehaviorSettings().windowsCloseBehavior;
  });
  ipcMain.handle(
    WINDOW_BEHAVIOR_SET_WINDOWS_CLOSE_BEHAVIOR_CHANNEL,
    async (_e, behavior: unknown) => {
      if (!isWindowsCloseBehavior(behavior)) {
        throwIpcError('INVALID_PARAMS', 'Windows close behavior required (quit|tray)');
      }
      windowsClosePromptFallback.acknowledge();
      writeWindowsCloseBehavior(behavior);
      return behavior;
    },
  );
  ipcMain.on(WINDOW_BEHAVIOR_WINDOWS_CLOSE_BEHAVIOR_SHOWN_CHANNEL, (event) => {
    if (BrowserWindow.fromWebContents(event.sender) === mainWindowRef) {
      windowsClosePromptFallback.acknowledge();
    }
  });
  ipcMain.handle(WINDOW_BEHAVIOR_GET_LINUX_CLOSE_BEHAVIOR_CHANNEL, async (event) => {
    assertTrustedAppRendererEvent(event);
    return readWindowBehaviorSettings().linuxCloseBehavior;
  });
  ipcMain.handle(
    WINDOW_BEHAVIOR_SET_LINUX_CLOSE_BEHAVIOR_CHANNEL,
    async (event, behavior: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (!isLinuxCloseBehavior(behavior)) {
        throwIpcError('INVALID_PARAMS', 'Linux close behavior required (quit|minimize)');
      }
      linuxClosePromptFallback.acknowledge();
      writeLinuxCloseBehavior(behavior);
      return behavior;
    },
  );
  ipcMain.on(WINDOW_BEHAVIOR_LINUX_CLOSE_BEHAVIOR_SHOWN_CHANNEL, (event) => {
    if (
      !guardTrustedAppRendererIpcOnEvent(
        event,
        WINDOW_BEHAVIOR_LINUX_CLOSE_BEHAVIOR_SHOWN_CHANNEL,
      )
    ) {
      return;
    }
    if (BrowserWindow.fromWebContents(event.sender) === mainWindowRef) {
      linuxClosePromptFallback.acknowledge();
    }
  });
  ipcMain.handle(MAKER_IPC_INVOKE.LSP_MODE_GET, async () => {
    return readLspModeSettings();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.LSP_MODE_SET, async (event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'lsp mode enabled required (boolean)');
    }
    writeLspModeEnabled(enabled, captureWindowAction(event).assertCurrent);
    return { effective: 'next-session' as const };
  });

  ipcMain.handle(MAKER_IPC_INVOKE.CHAT_EMBEDDING_GET, async () => chatEmbeddingControl.get());
  ipcMain.handle(MAKER_IPC_INVOKE.CHAT_EMBEDDING_SET, async (_e, enabled: unknown, owner: unknown) =>
    chatEmbeddingControl.set(enabled, owner));
  ipcMain.handle(MAKER_IPC_INVOKE.CHAT_EMBEDDING_RESET, async (_e, owner: unknown) =>
    chatEmbeddingControl.reset(owner));

  ipcMain.handle(MAKER_IPC_INVOKE.GIT_SAFETY_GET, async () => {
    return gitSafetyWire();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.GIT_SAFETY_SET, async (_e, mode: unknown) => {
    if (typeof mode === 'boolean') mode = mode ? 'all-projects' : 'off';
    if (mode !== 'off' && mode !== 'existing-git' && mode !== 'all-projects') {
      throwIpcError('INVALID_PARAMS', 'git safety mode required');
    }
    writeGitSafetyMode(mode as GitSafetyMode);
    return gitSafetyWire();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.GIT_SAFETY_RESET, async () => {
    resetGitSafetySettings();
    return gitSafetyWire();
  });

  ipcMain.handle(MAKER_IPC_INVOKE.CODEX_RUNTIME_ROUTE_GET, async () => {
    return readCodexRuntimeRoute();
  });

  ipcMain.handle(MAKER_IPC_INVOKE.CLAUDE_SESSION_ROUTE_GET, async (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    return readClaudeSessionRoute(sessionId);
  });
  onClaudeSessionRouteChange((sessionId, route) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      try {
        win.webContents.send(MAKER_PUSH.CLAUDE_SESSION_ROUTE_CHANGED, { sessionId, route });
      } catch {
      }
    }
    tapWindowBroadcast(MAKER_PUSH.CLAUDE_SESSION_ROUTE_CHANGED, { sessionId, route });
  });

  setClaudeSupportedModelsListener(noteAnthropicSdkSupportedModels);
  onClaudeCliLoginStatusChange(() => {
    void broadcastClaudeAuthStateChanged();
    syncClaudeSubscriptionUsageForAuthChange();
  });
  onClaudeCliLoginStatusChange((status) => {
    if (!status.loggedIn) resetProviderModelAutoRefreshCooldowns('anthropic');
    syncAnthropicModelsWithClaudeLogin(status);
  }, { includeDisplayNameChanges: false });
  if (!isNativeProviderAuthRevoked('anthropic') && !isManagedCliDisabled('claude-code')) {
    void readClaudeCliLoginStatus();
  }
  startLegacyClaudeConfigMigration();
  app.once('will-quit', () => {
    cancelClaudeCliLogin();
    void closeCliProxyBridge();
  });
  ipcMain.handle(MAKER_IPC_INVOKE.CLAUDE_OAUTH_STATUS, async () => {
    if (isNativeProviderAuthBound('anthropic') && !isManagedCliDisabled('claude-code')) {
      await readClaudeCliLoginStatus({ maxAgeMs: 30_000 });
    }
    return { authorized: hasClaudeNativeLogin() };
  });
  const nativeOAuth = createNativeOAuthCommands({
    authorized: provider => provider === 'claude' ? hasClaudeNativeLogin() : hasGrokOAuthLogin(),
    async login(provider, context, document, method) {
      if (provider === 'claude') {
        const cli = beginClaudeCliLogin(randomUUID());
        const signal = AbortSignal.any([cli, context.signal]);
        return runClaudeCliLogin(signal, undefined, { assertCurrent: context.assertCurrent });
      }
      const { sender } = document as { sender?: Electron.WebContents };
      return runGrokOAuthLogin({
        method, cancellationSignal: context.signal, assertCurrent: context.assertCurrent, beforeCommit: context.beforeCommit,
        onDeviceCode(code) {
          context.assertCurrent();
          if (!sender) return presentManagementDeviceCode(code);
          sender.send(MAKER_PUSH.PROVIDER_OAUTH_PROGRESS, { providerId: 'xai', phase: 'device-code', ...code });
        },
      });
    },
    async effect(provider, action, context) {
      context.assertCurrent();
      if (provider === 'claude') {
        switch (action) {
          case 'resetCooldown': return resetProviderModelAutoRefreshCooldowns('anthropic');
          case 'bind': return connectClaudeNativeLogin();
          case 'attachPool': return attachDefaultSubscriptionPool('anthropic');
          case 'probe': return requestAnthropicModelProbe();
          case 'broadcast': return broadcastClaudeAuthStateChanged();
          case 'syncUsage': return syncClaudeSubscriptionUsageForAuthChange();
          case 'detachPool': cancelClaudeCliLogin(); return disconnectSubscriptionPool('anthropic');
          case 'unbind': return disconnectClaudeNativeLogin();
          case 'clearModels': return clearAnthropicDiscoveredModels();
        }
      } else {
        switch (action) {
          case 'unbind': return logoutGrok('xai', context.assertCurrent);
          case 'retainPresentation': return retainProviderPresentationAfterAuthChange('xai');
          case 'resetCooldown': return resetProviderModelAutoRefreshCooldowns('xai');
          case 'clearUsage': return clearXaiSubscriptionUsageSnapshot();
          case 'clearModels': return clearXaiDiscoveredModels();
          case 'discardDisk': return discardXaiModelsDiskCache();
          case 'clearMedia': return clearXaiMediaModels();
          case 'clearRateLimit': return clearXaiRateLimitSnapshot();
          case 'syncUsage': return syncXaiSubscriptionUsageForAuthChange();
          case 'broadcast': return broadcastXaiAuthStateChanged();
          case 'refreshModels': return refreshXaiAfterLogin();
        }
      }
      throwIpcError('INTERNAL', 'Unknown provider login action');
    },
  });
  async function loginNativeProvider(event: unknown, provider: NativeProvider, key?: string, method?: 'browser' | 'device') {
    const cancelled = { ok: false, reason: 'login_cancelled', authorized: false };
    const lease = captureWindowAction(event);
    if (!lease.ownerScope.dataOwnerId) return cancelled;
    try { return await nativeOAuth.login(provider, lease, key, method); }
    catch (error) {
      if (lease.signal.aborted || (error instanceof Error && error.name === 'AbortError')) return cancelled;
      throw error;
    }
  }
  if (hostClientMode) nativeOAuthWindow = createNativeOAuthWindow(nativeOAuth);
  else {
    const providerIpc = cloudManagementProviderRegistry({ handle: (channel, handler) => ipcMain.handle(channel, handler) });
    providerIpc.handle(MAKER_IPC_INVOKE.CLAUDE_OAUTH_LOGIN, (event, key) =>
      loginNativeProvider(event, 'claude', typeof key === 'string' ? key : undefined));
    providerIpc.handle(MAKER_IPC_INVOKE.CLAUDE_OAUTH_LOGOUT, (event, owner) =>
      nativeOAuth.logout('claude', captureWindowAction(event, owner)));
    ipcMain.handle(MAKER_IPC_INVOKE.CLAUDE_OAUTH_CANCEL, (event, key?: string) =>
      nativeOAuth.captureCancel('claude', captureWindowAction(event), key)());
    providerIpc.handle(MAKER_IPC_INVOKE.XAI_OAUTH_LOGIN, (event, method) => {
      if (method !== undefined && method !== 'browser' && method !== 'device')
        throwIpcError('INVALID_ARGUMENT', 'Invalid xAI login method');
      return loginNativeProvider(event, 'xai', undefined, method);
    });
    providerIpc.handle(MAKER_IPC_INVOKE.XAI_OAUTH_LOGOUT, (event, owner) =>
      nativeOAuth.logout('xai', captureWindowAction(event, owner)));
    ipcMain.handle(MAKER_IPC_INVOKE.XAI_OAUTH_CANCEL, event =>
      nativeOAuth.captureCancel('xai', captureWindowAction(event))());
  }

  setSubscriptionAccountInvalidatedHandler((providerId) => {
    const scope = activeOwnerScopeKey();
    const broadcast = () => {
      if (scope === activeOwnerScopeKey() && !isAppSessionBoundaryPending()) {
        refreshSelectableModelsAndBroadcast({ providerId });
      }
    };
    void syncSubscriptionAccountUsage(providerId).then(broadcast, broadcast);
  });
  setGrokLoginReplacedHandler((providerId) => triggerXaiSubscriptionUsageRefresh(providerId, { source: 'poll' }));
  setXaiAuthInvalidatedHandler((providerId) => {
    if (providerId !== 'xai') {
      void clearSubscriptionAccountDiscoveredModels(providerId);
      void syncSubscriptionAccountUsage(providerId).then(
        broadcastXaiAuthStateChanged,
        broadcastXaiAuthStateChanged,
      );
      return;
    }
    resetProviderModelAutoRefreshCooldowns('xai');
    clearXaiDiscoveredModels();
    clearXaiMediaModels();
    clearXaiRateLimitSnapshot();
    void (async () => {
      await clearXaiSubscriptionUsageSnapshot();
      await syncXaiSubscriptionUsageForAuthChange();
      broadcastXaiAuthStateChanged();
    })();
  });

  const finishXaiLogin = async (owner: string): Promise<boolean> => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return false;
    void retainProviderPresentationAfterAuthChange('xai');
    resetProviderModelAutoRefreshCooldowns('xai');
    await clearXaiSubscriptionUsageSnapshot();
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return false;
    clearXaiDiscoveredModels();
    await discardXaiModelsDiskCache();
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return false;
    clearXaiMediaModels();
    clearXaiRateLimitSnapshot();
    await syncXaiSubscriptionUsageForAuthChange();
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return false;
    broadcastXaiAuthStateChanged();
    refreshXaiAfterLogin();
    return true;
  };
  function refreshXaiAfterLogin() {
    void refreshXaiModelsFromHttp();
    void refreshProviderModelsManually('xai').catch((error) => {
      createLogger('xai-model-refresh').warn('xAI models refresh after login failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  setGrokDeviceLoginConnectedHandler(async (owner) => {
    await finishXaiLogin(owner);
  });

  registerSidebarWindowExpansionIpc();
  registerWindowMaximizedStateIpc();
  registerMainConfirmationIpc();
  registerUnsentWorkIpc();
  registerMainWindowMemorySampleIpc();
  if (hasStaleMacLoginSessionNotice()) {
    const showStaleLoginSessionNotice = () => {
      if (!hasStaleMacLoginSessionNotice()) return true;
      if (!showNoticeInWindow(mainWindowRef, t('profileHandover.MAC_LOGIN_SESSION_BUSY'))) return false;
      consumeStaleMacLoginSessionNotice();
      return true;
    };
    if (!showStaleLoginSessionNotice()) {
      const stop = onMainConfirmationHostReady(() => {
        if (showStaleLoginSessionNotice()) stop();
      });
    }
  }
  ipcMain.on('window-minimize', (event) => {
    const window = BrowserWindow.fromWebContents(event.sender) ?? mainWindowRef;
    if (window) minimizeWindow(window);
  });
  ipcMain.on('window-maximize', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? mainWindowRef;
    if (!win) return;
    if (win.isMaximized()) {
      if (win === mainWindowRef) {
        mainWindowMaximizeRecoveryController?.notifyUserUnmaximizeIntent();
      }
      win.unmaximize();
    } else {
      win.maximize();
    }
  });
  ipcMain.on('window-exit-fullscreen', (event) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, 'window-exit-fullscreen')) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    if (win.isSimpleFullScreen()) {
      win.setSimpleFullScreen(false);
    } else if (win.isFullScreen()) {
      win.setFullScreen(false);
    }
  });
  let nativeWindowDrag: Awaited<ReturnType<typeof loadWindowsTaskbarNative>> | null = null;
  if (process.platform === 'win32') {
    void loadWindowsTaskbarNative().then((native) => {
      nativeWindowDrag = native;
    }).catch((error: unknown) => {
      windowDragLog.warn('Windows native window drag unavailable; using DIP bounds fallback', error);
    });
  }
  const windowManualDrag = new WindowManualDragController(screen, undefined, undefined,
    process.platform === 'win32' ? (win) => {
      const native = nativeWindowDrag;
      const handle = win.getNativeWindowHandle?.();
      if (!native || !handle) return null;
      if (native.startWindowDrag(handle)) return 'system';
      const offset = native.windowDragOffset(handle);
      return () => native.moveWindowAtCursor(handle, offset.x, offset.y);
    } : undefined, (error: unknown) => {
      windowDragLog.warn('Windows native window drag initialization failed; using DIP bounds fallback', error);
    });

  registerWindowManualDragIpc(windowManualDrag);
  ipcMain.on('window-close', (event, once: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (once !== undefined) {
      applyCloseOnce(win, once, {
        platform: process.platform,
        isMainWindow: (window) => window === mainWindowRef,
        isTrustedSender: () => isTrustedAppRendererEvent(event),
        isWindowsBehavior: isWindowsCloseBehavior,
        isLinuxBehavior: isLinuxCloseBehavior,
        applyWindows: (window, behavior) => applyWindowsCloseBehavior(window, behavior),
        applyLinux: (window, behavior) =>
          applyLinuxMainWindowCloseBehavior(window, behavior, () => app.quit(), () => minimizeWindow(window)),
      });
      return;
    }
    if (!win || win === mainWindowRef) {
      if (process.platform === 'win32' && win) {
        win.close();
        return;
      }
      app.quit();
      return;
    }
    win.close();
  });
  ipcMain.on('window-close-self', (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });
  const rendererZoomOptions = (event: Electron.IpcMainInvokeEvent): WindowZoomUpdateOptions => {
    const sender = event.sender;
    const frame = event.senderFrame;
    const win = BrowserWindow.fromWebContents(sender);
    const check = () => {
      assertTrustedAppRendererEvent(event);
      if (event.senderFrame !== frame || !win || win.isDestroyed() || sender.isDestroyed()) {
        throwIpcError('PRECONDITION_FAILED', 'Zoom window unavailable');
      }
    };
    return { checkCaller: check, checkDelivery: check };
  };
  ipcMain.handle('page-zoom:in', async (event) => {
    assertTrustedAppRendererEvent(event);
    const settings = await updatePersistedWindowZoom(PAGE_ZOOM_FACTOR_STEP, rendererZoomOptions(event));
    return {
      ok: true as const,
      zoomFactor: settings.windowZoom,
    };
  });
  ipcMain.handle('page-zoom:out', async (event) => {
    assertTrustedAppRendererEvent(event);
    const settings = await updatePersistedWindowZoom(-PAGE_ZOOM_FACTOR_STEP, rendererZoomOptions(event));
    return {
      ok: true as const,
      zoomFactor: settings.windowZoom,
    };
  });
  ipcMain.handle('page-zoom:reset', async (event) => {
    assertTrustedAppRendererEvent(event);
    const settings = await updatePersistedWindowZoom(null, rendererZoomOptions(event));
    return {
      ok: true as const,
      zoomFactor: settings.windowZoom,
    };
  });

  ipcMain.handle('get-fullscreen-state', (event): boolean => {
    assertTrustedAppRendererEvent(event);
    return readWindowFullscreenState(BrowserWindow.fromWebContents(event.sender));
  });

  ipcMain.handle('toggle-fullscreen', (event): boolean => {
    assertTrustedAppRendererEvent(event);
    const win = BrowserWindow.fromWebContents(event.sender) ?? getWindow();
    if (!win) return false;
    const next = !(win.isFullScreen() || win.isSimpleFullScreen());
    if (win.isSimpleFullScreen()) win.setSimpleFullScreen(false);
    win.setFullScreen(next);
    return next;
  });

  ipcMain.handle(
    'find-in-page:start',
    (
      event,
      params: {
        text: string;
        forward?: boolean;
        findNext?: boolean;
        matchCase?: boolean;
      },
    ): number | null => {
      const wc = event.sender;
      if (!wc || wc.isDestroyed() || !params?.text) return null;
      return wc.findInPage(params.text, {
        forward: params.forward ?? true,
        findNext: params.findNext ?? false,
        matchCase: params.matchCase ?? false,
      });
    },
  );
  ipcMain.on(
    'find-in-page:stop',
    (
      event,
      action: 'clearSelection' | 'keepSelection' | 'activateSelection' = 'clearSelection',
    ) => {
      const wc = event.sender;
      if (!wc || wc.isDestroyed()) return;
      wc.stopFindInPage(action);
    },
  );

  ipcMain.handle('window:open-unattended-assistant', event => {
    assertTrustedAppRendererEvent(event);
    if (!serviceSetupAvailable || !mainWindowRef?.isFocused() || event.sender !== mainWindowRef.webContents ||
        event.senderFrame !== event.sender.mainFrame) return 'unavailable';
    return launchUnattendedAssistant(CURRENT_CINDY_REGION, app.getVersion(), serviceAttached);
  });

  ipcMain.handle('get-device-id', () => authManager.getDeviceId());

  const ccDebugNetLog = createSchedulerLogger('cc-debug-net');

  const ccDebugLogPath = path.join(
    !app.isPackaged
      ? path.resolve(__dirname, '../../logs')
      : path.join(app.getPath('userData'), 'logs'),
    'cc-debug.raw.log',
  );
  process.env.XDT_CC_DEBUG_FILE = ccDebugLogPath;

  try {
    fs.unlinkSync(`${ccDebugLogPath}.1`);
  } catch {
  }
  let ccDebugSizeBefore = 0;
  try {
    ccDebugSizeBefore = fs.statSync(ccDebugLogPath).size;
  } catch {
  }
  keepRecentSync(ccDebugLogPath);
  if (ccDebugSizeBefore > 5 * 1024 * 1024) {
    ccDebugNetLog.info(`trimmed cc-debug.raw.log on startup (was ${ccDebugSizeBefore} bytes)`);
  }
  keepRecentSessionCcDebugSync();

  setCcDebugTailingEnabled(process.env.XDT_CC_DEBUG_NET === '1');

  let levelBeforeDebugNet: LogLevel | null = null;
  ipcMain.handle('cc:set-debug-net', (_event, enabled: boolean): { ok: true } => {
    if (enabled) {
      process.env.XDT_CC_DEBUG_NET = '1';
      if (app.isPackaged) {
        const cur = getLogLevel();
        if (cur === 'info' || cur === 'warn' || cur === 'error' || cur === 'fatal') {
          levelBeforeDebugNet = cur;
          setLogLevel('debug');
          ccDebugNetLog.info(`bumped main/maker logger ${cur} → debug`);
        }
      }
    } else {
      delete process.env.XDT_CC_DEBUG_NET;
      if (app.isPackaged && levelBeforeDebugNet) {
        setLogLevel(levelBeforeDebugNet);
        ccDebugNetLog.info(`restored main/maker logger → ${levelBeforeDebugNet}`);
        levelBeforeDebugNet = null;
      }
    }
    setCcDebugTailingEnabled(enabled);
    ccDebugNetLog.info(`set ${enabled ? 'on' : 'off'} via renderer`);
    return { ok: true };
  });

  ipcMain.handle('release-notes:fetch', async (_event, version: string) => {
    return fetchReleaseNotes(version);
  });

  ipcMain.handle('release-notes:fetch-index', async () => {
    return fetchReleaseNotesIndex();
  });

  const isValidKey = (key: string): boolean => /^[a-zA-Z0-9_-]+$/.test(key);
  const isValidRendererKey = (key: string, operation: RendererSafeStorageOperation): boolean =>
    isValidKey(key) && isRendererSafeStorageOperationAllowed(key, operation);
  const resolveSafeStorageFilepath = (key: string): string | null => {
    const scopedKey = resolveOwnerScopedSecretStorageKey(key);
    return scopedKey
      ? path.join(app.getPath('userData'), 'safe-storage', `${scopedKey}.enc`)
      : null;
  };

  const shouldRestartCodexForApiKeyChange = (key: string): boolean =>
    key === 'api_key' && getCodexProxyAuthInjectionState() === 'env-key';

  const prepareApiKeyChangeMaybeRestartCodex = async (
    key: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (!shouldRestartCodexForApiKeyChange(key)) return { ok: true };
    try {
      await prepareCodexForAuthModeChange();
      return { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      createLogger('codex-api-key-restart').warn('prepare before api_key change failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, error };
    }
  };

  const finalizeApiKeyChangeMaybeRestartCodex = async (
    key: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (!shouldRestartCodexForApiKeyChange(key)) return { ok: true };
    try {
      await finalizeCodexAfterAuthModeChange();
      return { ok: true };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      createLogger('codex-api-key-restart').warn('restart after api_key change failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { ok: false, error };
    }
  };

  const cancelApiKeyChangeMaybeRestartCodex = (key: string): void => {
    if (!shouldRestartCodexForApiKeyChange(key)) return;
    cancelCodexAuthModeChange();
  };

  const notifyProviderKeyChanged = (providerId: string): void => {
    getGhostSetupChangeBus().emitAll({
      source: 'host_config',
      ref: `provider:${providerId}`,
    });
    if (providerId === 'openai-images') {
      notifyOpenAiMediaCredentialChanged();
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        try {
          win.webContents.send(MAKER_PUSH.PROVIDER_CHANGED, {});
        } catch {
        }
      }
    }
    notifyLocalProvidersChanged();
  };

  const credentialFiles = createCredentialFiles({
    root: app.getPath('userData'), storageKey: resolveOwnerScopedSecretStorageKey,
    encrypt(value) {
      if (!safeStorage.isEncryptionAvailable() ||
          (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'))
        throwIpcError('PRECONDITION_FAILED', 'Encryption unavailable');
      return safeStorage.encryptString(value);
    },
    withWriter: (file, run) => withCrossProcessLock(path.join(path.dirname(path.dirname(file)), '.safe-storage.lock'),
      { label: 'safe-storage' }, async lock => {
        if (!lock.held) throwIpcError('PRECONDITION_FAILED', 'Credential store busy');
        return run();
      }),
    prepare: prepareApiKeyChangeMaybeRestartCodex, finalize: finalizeApiKeyChangeMaybeRestartCodex,
    cancel: cancelApiKeyChangeMaybeRestartCodex,
    readPreviousXd: () => getProviderSecretStore().get('xd'),
    notifyXd(value, previous) {
      if (value === null) noteManualXdKeyRemoved();
      else {
        noteCindyGatewayKeyReplaced(previous, value);
        noteManualXdKeySaved();
      }
      notifyProviderKeyChanged('xd');
    },
  });
  if (hostClientMode) vaultWindow = {
    serviceProfile: () => resolveAttachedServiceProfile(app.getPath('userData')),
    capture: captureWindowAction, files: credentialFiles,
  };
  else ipcMain.handle('safe-storage-store', async (event, key: string, value: string) => {
    try { return await credentialFiles.store(captureWindowAction(event), key, value); }
    catch { return false; }
  });

  ipcMain.handle(
    'safe-storage-read',
    async (event: Electron.IpcMainInvokeEvent, key: string): Promise<string | null> => {
      const strictCustomProviderRead = isCustomProviderRuntimeKeyStorageKey(key);
      try {
        assertTrustedAppRendererEvent(event);
        if (!isValidRendererKey(key, 'read')) return null;
        const filepath = resolveSafeStorageFilepath(key);
        if (!filepath) return null;
        if (!safeStorage.isEncryptionAvailable()) {
          if (strictCustomProviderRead) {
            throwIpcError('INTERNAL', 'custom provider credential is unavailable');
          }
          return null;
        }
        if (!fs.existsSync(filepath)) return null;
        const content = fs.readFileSync(filepath, 'utf-8');
        const buffer = Buffer.from(content, 'base64');
        return safeStorage.decryptString(buffer);
      } catch (err) {
        if (isIpcError(err) && err.code === 'PERMISSION_DENIED') {
          safeStorageReadLog.debug('read denied for untrusted renderer');
        } else {
          safeStorageReadLog.error('read failed', {
            error: isIpcError(err) ? err.code : err instanceof Error ? err.name : 'unknown',
          });
          if (strictCustomProviderRead) {
            throwIpcError('INTERNAL', 'custom provider credential is unreadable');
          }
        }
        return null;
      }
    },
  );

  cloudManagementProviderRegistry({ handle(channel, handler) {
    if (!hostClientMode) ipcMain.handle(channel, handler);
  } }).handle(
    'safe-storage-remove', async (event, key) => {
      try { return await credentialFiles.remove(captureWindowAction(event), key as string); }
      catch { return { success: false, error: 'remove_failed' }; }
    },
  );

  const builtinApiKeyLog = createLogger('secrets:builtin-api-key');
  const builtinApiKeyDeps: BuiltinApiKeyBridgeDeps = {
    store: getProviderSecretStore(),
    onKeyChanged: (id) => notifyProviderKeyChanged(id),
    logError: (message, err) => builtinApiKeyLog.error(message, err),
  };

  const builtinApiKeyRegistry: IpcHandlerRegistry = { handle: (channel, handler) => ipcMain.handle(channel, handler) };
  registerBuiltinApiKeyCall(
    builtinApiKeyRegistry,
    'builtin-api-key-has',
    (event, providerId) => {
      if (!isCloudManagementInvocation(event)) assertTrustedAppRendererEvent(event as Electron.IpcMainInvokeEvent);
      return builtinApiKeyHas(builtinApiKeyDeps, providerId);
    },
    hostManagementIpcProxy,
  );

  registerBuiltinApiKeyCall(
    builtinApiKeyRegistry,
    'builtin-api-key-store',
    async (
      event: unknown,
      providerId: unknown,
      value: unknown,
    ): Promise<void> => {
      if (!isCloudManagementInvocation(event)) assertTrustedAppRendererEvent(event as Electron.IpcMainInvokeEvent);
      builtinApiKeyStore(builtinApiKeyDeps, providerId, value);
      await retainProviderPresentationAfterAuthChange(
        builtinApiKeyPresentationId(providerId as string),
      );
    },
    hostManagementIpcProxy,
  );

  registerBuiltinApiKeyCall(
    builtinApiKeyRegistry,
    'builtin-api-key-remove',
    async (
      event: unknown,
      providerId: unknown,
      ownerScopeInput?: unknown,
    ): Promise<void> => {
      if (!isCloudManagementInvocation(event)) assertTrustedAppRendererEvent(event as Electron.IpcMainInvokeEvent);
      const ownerScope = ownerScopeInput as { dataOwnerId: string | null; ownerGeneration: number } | undefined;
      const active = getActiveAppSession();
      if (
        isAppSessionBoundaryPending() ||
        (ownerScope &&
          (ownerScope.dataOwnerId !== active.dataOwnerId ||
            ownerScope.ownerGeneration !== active.generation))
      )
        throwIpcError('INVALID_PARAMS', 'Provider owner changed');
      builtinApiKeyRemove(builtinApiKeyDeps, providerId);
      await retainProviderPresentationAfterAuthChange(
        builtinApiKeyPresentationId(providerId as string),
      );
    },
    hostManagementIpcProxy,
  );

  const companyReporting = !hostClientMode ? createCompanyTokenReporting(onAnalyticsPermissionChange) : null;
  if (companyReporting) onQuit('company-reporting', () => companyReporting.dispose(), 'post-async');
  ipcMain.handle('auth:initialize', async () => {
    try {
      let pendingCompletion: Promise<authManager.AuthState> | null = null;
      const state = await authManager
        .initialize({
          onColdStartPending: (completion) => {
            pendingCompletion = completion;
          },
        })
        .finally(() => { if (!hostClientMode) authCredentialRecovery.request(); });
      const markAuthMilestone = (s: authManager.AuthState) => {
        if (s.isAuthenticated) markStartupMilestone('auth-initialized');
        if (!hostClientMode && s.canEnterApp && s.dataOwnerId && (hasManagedRetirement() || managedSwitchPostponedReason() === 'not-in-applications')) {
          setImmediate(() => {
            if (!s.ownerBoundaryPending && getActiveAppSession().dataOwnerId === s.dataOwnerId) void routineHandover.signedIn();
          });
        }
        if (s.canEnterApp || !pendingCompletion) companyReporting?.refresh();
      };
      syncHostMirrorOwner?.(state);
      markAuthMilestone(state);
      if (!pendingCompletion) noteStructuredDiagnosticsAuthSettled();
      void (pendingCompletion as Promise<authManager.AuthState> | null)?.then((completed) => { syncHostMirrorOwner?.(completed); markAuthMilestone(completed); }, () => undefined).finally(() => noteStructuredDiagnosticsAuthSettled());
      authManager.requestStableOwnerPostCommit('auth-initialize');
      if (!app.isPackaged || isCindyVersionLaunchPending()) {
        recordDesktopDevAuthStartupResult(state, pendingCompletion, () =>
          authManager.getAuthState(),
        );
      }
      try {
        noteAuthColdStartState(state, pendingCompletion);
      } catch (analyticsErr) {
        console.warn('[analytics] cold-start consent migration failed', analyticsErr);
      }
      return state;
    } catch (err) {
      noteStructuredDiagnosticsAuthSettled();
      if (!app.isPackaged) {
        markDesktopDevStartupFailed(
          'AUTH_INIT_FAILED',
          err instanceof Error ? err.message : String(err),
          {
            phase: 'auth:initialize',
          },
        );
      }
      throw err;
    }
  });

  ipcMain.handle('auth:get-login-state', async event => {
    assertTrustedAppRendererEvent(event);
    return authManager.readLoginForDocument(embeddedDocument(event.sender));
  });

  ipcMain.handle('auth:dispatch-login-action', async (event, action: unknown) => {
    assertTrustedAppRendererEvent(event);
    return authManager.dispatchLoginAction(action, embeddedDocument(event.sender)).finally(() => authCredentialRecovery.request());
  });

  ipcMain.handle('auth:get-captcha-challenge-url', async (event) => {
    assertTrustedAppRendererEvent(event);
    return authManager.getLoginCaptchaChallengeUrl();
  });

  ipcMain.handle('auth:qr-handoff:create', async (event) => {
    assertTrustedAppRendererEvent(event);
    return authManager.createQrLoginHandoff();
  });
  ipcMain.handle('auth:qr-handoff:state', async (event, handoffId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = parseDesktopQrHandoffId(handoffId);
    if (!id) return { success: false, code: 'INVALID_PARAMS' };
    return authManager.getQrLoginHandoffState(id);
  });
  ipcMain.handle('auth:qr-handoff:decide', async (event, handoffId: unknown, approve: unknown) => {
    assertTrustedAppRendererEvent(event);
    const id = parseDesktopQrHandoffId(handoffId);
    if (!id || typeof approve !== 'boolean') return { success: false, code: 'INVALID_PARAMS' };
    return authManager.decideQrLoginHandoff(id, approve);
  });

  authManager.configureSharedExecution(hasSharedExecution, holdSharedExecution);
  const accountLeave = createAccountLeaveGuard(activeOwnerScopeKey, hasSharedExecution, authManager.loginEpoch);
  function accountDocument(event: Electron.IpcMainInvokeEvent, requireMain = false) {
    if ((requireMain && event.sender !== mainWindowRef?.webContents) || !event.senderFrame ||
        event.senderFrame !== event.sender.mainFrame || isAppSessionBoundaryPending())
      throwIpcError('AUTH_FLOW_SUPERSEDED', 'Account changed');
    return embeddedDocument(event.sender);
  }

  ipcMain.handle('auth:logout', async (event, options) => {
    assertTrustedAppRendererEvent(event);
    const source = accountDocument(event, options?.sharedExecutionReceipt !== undefined);
    try {
      accountLeave.start('logout', options, source);
    } catch (error) {
      throwAuthAccountIpcError(error);
    }
    const release = holdSharedExecution();
    try { await authManager.logout(); } finally { release(); }
  });

  ipcMain.handle('auth:accounts:list', (event, input) => {
    assertTrustedAppRendererEvent(event);
    if (input?.leaveAction !== undefined) {
      try { return accountLeave.preview(input, accountDocument(event, true)); }
      catch (error) { throwAuthAccountIpcError(error); }
    }
    return authManager.listSavedAccounts();
  });

  ipcMain.handle('auth:accounts:sync', async (event) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await authManager.syncSavedAccounts();
    } catch (error) {
      throwAuthAccountIpcError(error);
    }
  });

  ipcMain.handle('auth:accounts:switch', async (event, accountKey: unknown, options) => {
    assertTrustedAppRendererEvent(event);
    const source = accountDocument(event, options?.sharedExecutionReceipt !== undefined);
    try {
      const check = accountLeave.start('switch', options, source, accountKey);
      const release = holdSharedExecution();
      try { await authManager.switchSavedAccount(accountKey, { validateBeforeCommit: check }); }
      finally { release(); }
    } catch (error) {
      throwAuthAccountIpcError(error);
    }
  });

  ipcMain.handle('auth:accounts:begin-add', async (event, options) => {
    assertTrustedAppRendererEvent(event);
    const source = accountDocument(event, options?.sharedExecutionReceipt !== undefined);
    try {
      const check = accountLeave.start('add-account', options, source);
      return await authManager.beginAddAccountLogin(check);
    } catch (error) {
      throwAuthAccountIpcError(error);
    }
  });

  ipcMain.handle('auth:accounts:cancel-add', (event) => {
    assertTrustedAppRendererEvent(event);
    if (!authManager.acceptsLoginDocument(embeddedDocument(event.sender))) throwIpcError('AUTH_FLOW_SUPERSEDED', 'Login changed');
    accountLeave.cancelAdd();
    authManager.cancelAddAccountLogin();
  });

  ipcMain.handle('auth:enter-local', async (event) => {
    assertTrustedAppRendererEvent(event);
    if (hostClientMode) return changeHostMode(event, 'enter-local');
    if (getActiveAppSession().mode === 'local') {
      return authManager.getAuthState();
    }
    const documentCurrent = embeddedDocumentCurrent(event);
    await authManager.waitForSessionInvalidation();
    if (!documentCurrent()) throwIpcError('PRECONDITION_FAILED', 'Window changed');
    try {
      return await authManager.enterLocalMode(documentCurrent);
    } catch (error) {
      if (error instanceof PiSubagentAccountBoundaryError) {
        throwIpcError(error.code, error.message);
      }
      throw error;
    }
  });

  ipcMain.handle('auth:exit-local', async (event) => {
    assertTrustedAppRendererEvent(event);
    if (hostClientMode) return changeHostMode(event, 'exit-local');
    if (getActiveAppSession().mode !== 'local') {
      throwIpcError('PRECONDITION_FAILED', 'Local mode is not active.');
    }
    return authManager.exitLocalMode(embeddedDocumentCurrent(event));
  });

  ipcMain.handle('auth:refresh', async () => {
    return authManager.refresh();
  });

  const accountDeletionLog = createLogger('accountDeletion');
  const accountDeletionHandlers = createAccountDeletionIpcHandlers({
    getAvailability: () => authManager.getAccountDeletionAvailability(),
    requestChallenge: () => authManager.requestAccountDeletionChallenge(),
    confirm: (input) => authManager.confirmAccountDeletion(input),
    getStatus: () => authManager.getAccountDeletionStatus(),
    clearReceipt: () => authManager.clearAccountDeletionReceipt(),
    consumeRestoredNotice: () => authManager.consumeAccountDeletionRestoredNotice(),
    isConfirmedLocalSessionCurrent: () => authManager.isConfirmedAccountDeletionSessionCurrent(),
    clearLocalSession: () => authManager.clearLocalSessionAfterAccountDeletion(),
    logWarn: (message, error) => accountDeletionLog.warn(message, error),
  });

  ipcMain.handle('auth:account-deletion:get-availability', () =>
    accountDeletionHandlers.getAvailability(),
  );
  ipcMain.handle('auth:account-deletion:request-challenge', () =>
    accountDeletionHandlers.requestChallenge(),
  );
  ipcMain.handle('auth:account-deletion:confirm', (_event, input: unknown) =>
    accountDeletionHandlers.confirm(input),
  );
  ipcMain.handle('auth:account-deletion:get-status', () => accountDeletionHandlers.getStatus());
  ipcMain.handle('auth:account-deletion:clear-receipt', () =>
    accountDeletionHandlers.clearReceipt(),
  );
  ipcMain.handle('auth:account-deletion:consume-restored-notice', () =>
    accountDeletionHandlers.consumeRestoredNotice(),
  );

  const contactChangeLog = createLogger('accountContactChange');
  const contactChangeHandlers = createAccountContactChangeHandlers({
    getSession: () => authManager.getContactChangeSession(),
    isSessionCurrent: (session) => authManager.isContactChangeSessionCurrent(session),
    issueAccountToken: (session) =>
      authManager.issuePassportAccountToken(session.realm, session.passportId),
    createClient: (realm) => authManager.createContactChangeAuthClient(realm),
    runProtected: (session, request) => authManager.runProtectedAccountRequest(session, request),
    reloadProfile: () => authManager.reloadCurrentMembershipProfile(),
    now: () => Date.now(),
    logWarn: (message, error) => contactChangeLog.warn(message, error),
  });
  const contactChangeOwners = new Set<number>();
  const contactChangeOwner = (event: Electron.IpcMainInvokeEvent): number => {
    const sender = event.sender;
    const owner = sender.id;
    if (!contactChangeOwners.has(owner)) {
      contactChangeOwners.add(owner);
      onceWebContentsEvent(sender, 'destroyed', () => {
        contactChangeOwners.delete(owner);
        contactChangeHandlers.cancel(owner);
      });
    }
    return owner;
  };
  ipcMain.handle('auth:contact-change:get-availability', (event) => {
    assertTrustedAppRendererEvent(event);
    return contactChangeHandlers.getAvailability();
  });
  ipcMain.handle('auth:contact-change:request-current-code', (event) => {
    assertTrustedAppRendererEvent(event);
    return contactChangeHandlers.requestCurrentCode(contactChangeOwner(event));
  });
  ipcMain.handle('auth:contact-change:verify-current-code', (event, code: unknown) => {
    assertTrustedAppRendererEvent(event);
    return contactChangeHandlers.verifyCurrentCode(contactChangeOwner(event), code);
  });
  ipcMain.handle('auth:contact-change:request-new-code', (event, value: unknown) => {
    assertTrustedAppRendererEvent(event);
    return contactChangeHandlers.requestNewCode(contactChangeOwner(event), value);
  });
  ipcMain.handle('auth:contact-change:confirm', (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    return contactChangeHandlers.confirm(contactChangeOwner(event), input);
  });
  ipcMain.handle('auth:contact-change:cancel', (event) => {
    assertTrustedAppRendererEvent(event);
    contactChangeHandlers.cancel(event.sender.id);
  });

  const profileEditLog = createLogger('profileEdit');
  const publicUploadLog = createLogger('serverApiClient:public-upload');
  const profileEditDeps: profileEdit.ProfileEditDeps = {
    getCurrentUserId: () => authManager.getCurrentUserId(),
    getAccountScopeKey: activeOwnerScopeKey,
    getServerProfile: () => authManager.getServerProfile(),
    showAvatarOpenDialog: async () => {
      const result = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: 'Images', extensions: profileEdit.AVATAR_FILE_EXTENSIONS }],
      });
      return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
    },
    readFile: (filePath) => fs.promises.readFile(filePath),
    toSdrAvatar: toSdrAvatarImage,
    decodeAvatarImage: ({ buffer }) => {
      const image = nativeImage.createFromBuffer(Buffer.from(buffer));
      return image.isEmpty() ? null : image.getSize();
    },
    uploadAvatar: async ({ buffer, mimeType }) => {
      const uploadOwner = activeOwnerScopeKey();
      const result = await uploadPublicAsset(
        {
          fetchImpl: (input, init) => net.fetch(input, init),
          getBaseUrl: () => getClientEndpoint('ossApiBaseUrl'),
          getToken: () => authManager.getAccessToken(),
          onError: (stage, message) => publicUploadLog.warn('avatar upload failed', stage, message),
        },
        { scene: 'avatar', contentType: mimeType, body: buffer },
      );
      if (
        !result.ok && result.status === 401 && result.code === 'ACCOUNT_UNAVAILABLE' &&
        !isAppSessionBoundaryPending() && activeOwnerScopeKey() === uploadOwner
      ) {
        void authManager.invalidateSession('account-unavailable');
      }
      return result;
    },
    patchProfile: (patch) => authManager.updateServerProfile(patch),
    logWarn: (message, err) => profileEditLog.warn(message, err),
  };

  const requireCloudProfile = (): void => {
    if (!getAppCapabilities().canUseCindyAccountServices) {
      throwIpcError('PERMISSION_DENIED', 'Profile editing requires a Cindy account.');
    }
  };

  if (!hostClientMode) {
    ipcMain.handle('profile:get-state', async () => {
      requireCloudProfile();
      return profileEdit.getProfileEditState(profileEditDeps);
    });
    ipcMain.handle('profile:update', async (_event, params: unknown) => {
      requireCloudProfile();
      return profileEdit.updateProfile(profileEditDeps, params);
    });
  }

  ipcMain.handle('profile:choose-avatar', async (event, requestedOwner: unknown) => {
    requireCloudProfile();
    return profileEdit.chooseAvatarFile(profileEditDeps, hostClientMode ? {
      requestedOwner,
      assertTrustedSender: () => assertTrustedAppRendererEvent(event),
      readAuth: authManager.getAuthState,
      isBoundaryPending: isAppSessionBoundaryPending,
    } : undefined);
  });

  let makerIpcsRegistered = false;
  const registerMakerIpcsAfterSplash = async (): Promise<void> => {
    if (makerIpcsRegistered) return;
    if (hostClientMode) {
      makerIpcsRegistered = true;
      registerAtContextListIpc(() => isAppSessionBoundaryPending() ? null : projectWindowOwnerStamp());
      registerChatDisplayCacheIpc(projectWindowOwnerStamp);
      registerClientDesktopCommands(ipcMain, () =>
        isAppSessionBoundaryPending() ? null : projectWindowOwnerStamp(), undefined,
        () => hostManagementIpcProxy?.supports(findHostIpcEntry('maker:review:start')!) ?? Promise.resolve(null));
      try {
        registerComputerUseIpc();
      } catch (err) {
        console.error('[bootstrap-electron] failed to register computer-use IPC', err);
      }
      try {
        registerFileBrowserTreeIpc({ hostClientMode: true });
      } catch (err) {
        console.error('[bootstrap-electron] failed to register file-browser IPC', err);
      }
      registerRemoteSshInstallCommandIpc();
      return;
    }
    setBotConversationConnectionsReader(async (botId) => {
      const connections: NonNullable<BotControlState['conversations']>['connections'] =
        buildBotImConnectionListPayload(botId).connections
          .map(record => ({ channel: record.service ?? record.channel, connectionId: record.id, status: record.status.kind }));
      connections.push(...listTeammateIMessageGroups(botId));
      if (readWechatChannelSettings().companionBotId === botId) connections.push({ channel: 'wechat', status: 'assigned' });
      const x = readXCompanionAssignment();
      if (x?.botId === botId) connections.push({ channel: 'x', status: x.enabled ? 'assigned' : 'disabled' });
      return connections;
    }, configureTeammateIMessageGroup);
    await ensureActiveCatalogLoaded();
    await ensureAnthropicCompatProxyReady();
    makerStartupGate.complete();
    try {
      setUpdateAutoRelaunchBusyProbe(async (ignoredViewerDeviceId) => {
        return (
          await evaluateUnattendedRelaunchBusyActivity({
            ...readRelaunchActivitySources(),
            anyUnattendedSessionBlocker: () =>
              isAppSessionBoundaryPending() ||
              authManager.isAuthFlowBusy() ||
              getUpdateRelaunchControllers(ignoredViewerDeviceId).length > 0 ||
              hasInFlightRemoteInvokes(),
            anyPiSubagentRunningAsync: () =>
              hasActivePiSubagentRuns(path.join(app.getPath('userData'), 'pi-agent-home'), {
                hostPid: process.pid,
              }),
          })
        ).busy;
      });
      if (process.platform === 'darwin' && !app.isPackaged && personalMonitorEnvironment) {
        let personalReady = false;
        const interactive = createPersonalRendererProbe(() => mainWindowRef, personalMonitorEnvironment.assetDigest
          ? path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`) : undefined);
        const stopObserving = observeDesktopStartupResult((ready) => { personalReady = ready; });
        const tick = createPersonalBuildMonitor({
          directory: personalMonitorEnvironment.directory,
          generation: personalMonitorEnvironment.generation,
          pid: process.pid, now: Date.now,
          ready: () => personalReady && !!mainWindowRef && !mainWindowRef.isDestroyed()
            && !mainWindowRef.webContents.isDestroyed() && !mainWindowRef.webContents.isCrashed(),
          assetDigest: personalMonitorEnvironment.assetDigest,
          interactive,
          interfaceFailure: () => mainWindowRef ? personalLoadFailures.get(mainWindowRef) : undefined,
          remoteReady: () => getDeviceLinkStatus() === 'online',
          idle: () => powerMonitor.getSystemIdleTime() >= 120,
          busy: () => hasUpdateRelaunchBusyActivity({
            readSynchronousBusy: () => isAppSessionBoundaryPending() || authManager.isAuthFlowBusy()
              || getUpdateRelaunchControllers().length > 0 || hasInFlightRemoteInvokes(),
            readScheduleBusy: async () => (await evaluateRelaunchBusyActivity(readRelaunchActivitySources())).busy,
          }),
          quitting: () => isQuitting,
          quit: () => app.quit(),
          updateLocalPlugins: updatePersonalLocalPlugins,
        });
        const monitorTimer = setInterval(() => { void tick().catch(() => {}); }, 2_000);
        monitorTimer.unref();
        app.once('will-quit', () => { clearInterval(monitorTimer); stopObserving(); });
      }
      registerRelaunchBusyActivityIpc(readRelaunchActivitySources, {
        readPiActivityForBanner: () =>
          hasActivePiSubagentRuns(path.join(app.getPath('userData'), 'pi-agent-home'), { hostPid: process.pid }),
        describeTurns: () => describeRelaunchTurns(() => listInTurnSessionIds(getMakerIfReady())),
        listInTurnSessionIds: () => listInTurnSessionIds(getMakerIfReady()),
      });
      if (!isAppSessionBoundaryPending() && getActiveAppSession().dataOwnerId !== null) {
        getMakerCore();
        await waitForInitialCustomMcpRefresh();
      }
      const ipcMaker = createDynamicMaker(() => {
        if (isAppSessionBoundaryPending()) {
          throwIpcError(
            'PRECONDITION_FAILED',
            'App session is switching; retry after the owner boundary settles.',
          );
        }
        return getMakerCore();
      });
      registerMakerCoreIpc(ipcMaker, {
        builtinApiKeyDeps,
        supportsRemoteSessionHandoff: true,
        onAnySessionTurnKeepaliveChange: (isRunning) => {
          setMainWindowBackgroundThrottlingForActiveTurn(isRunning);
          notifyUpdateAutoRelaunchBusyStateChanged();
        },
        refreshXdGatewayModels,
        requestByokPickerRefresh,
        waitForAccountProviderModelsReady: waitForCurrentAccountProviderModelsReady,
        onProviderModelAutoRefreshConfigured: markMakerProviderRefreshConfigured,
      });
      registerOrcaSavedTeamsIpc(ipcMain, {
        profileDir: app.getPath('userData'),
        canImport: !app.isPackaged && Boolean(MAIN_WINDOW_VITE_DEV_SERVER_URL),
        enableTools: isOrcaTeamModeEnabled(),
        getMainWindow: () => mainWindowRef,
        notify: (channel, revision, owner) => {
          for (const window of BrowserWindow.getAllWindows()) {
            if (isTrustedAppRendererWindow(window)) window.webContents.send(channel, revision, owner);
          }
        },
      });
      registerOrcaPeerCollabIpc(ipcMain, {
        getHub: getDesktopOrcaPeerCollabHub,
        getSettingsService: getDesktopOrcaPeerCollabSettingsService,
      });
      registerMakerTitleIpc({ isSessionTurnPendingCompletion });
      registerWorkingStatusIpc();
      setAuxiliaryModelHealthBroadcaster((channel, payload) => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (isTrustedAppRendererWindow(win)) win.webContents.send(channel, payload);
        }
      });
      registerAuxiliaryModelSettingsIpc();
      registerMakerHelpIpc(ipcMaker);
      registerHelpFeedbackIpc();
      registerMakerPlanWriteIpc();
      registerMakerRewindIpc();
      registerMakerForkIpc();
      registerMakerAuthIpc(ipcMaker);
      registerMakerStatusIpc(ipcMaker);
      registerMakerUsageIpc(ipcMaker);
      registerMakerBinaryVersionIpc();
      registerCrossAgentConvertIpc();
      registerFileBrowserIpc();
      registerFileBrowserDeviceOp();
      configureProjectDirectoryProbe((...args) => probeRemoteWorkingDirectory(...args));
      registerRemoteSshIpc();
      registerRemoteSshInstallCommandIpc();
      void startAutoConnectHostsBackground().catch((err) => {
        createLogger('remote-ssh:auto-connect').warn('startAutoConnectHostsBackground threw', {
          error: String(err),
        });
      });
      registerHookControlIpc();
      registerSearchIpc();
      registerBuiltinDesktopCommands(getDesktopCommandRegistry(), {
        getGoalController,
        getLearnController,
        isLearnEnabled: isCindyLearnSkillEnabled,
        isLearnEnabledForListing: isCindyLearnSkillEnabledForCommandListing,
        remoteInvoke: (deviceId, channel, args) =>
          deviceLinkHandleInvoke(deviceLinkIpcDeps(), deviceId, channel, args),
      });
      registerRemoteCmdIpc();
      registerLearnIpc();
      registerProjectAutomationIpc(async () => {
        await awaitAccountSchedulerReady();
        return getProjectAutomationLoader();
      });
      registerGoalHandlers();
      setGoalClearObserver(async (sid) => {
        const controller = getGoalController();
        if (controller) {
          await controller.clearGoal(sid);
          return;
        }
        await new GoalStorage(() => getDbClient().drizzle).clear(sid);
        const lateController = getGoalController();
        if (lateController) await lateController.clearGoal(sid);
      });
      setGoalIdleObserver((sid) => {
        void getGoalController()?.maybeContinueActiveGoal(sid);
      });
      setGoalDeferredResumeCancelObserver((sid) => {
        getGoalController()?.cancelDeferredManualResume(sid, { restoreUsageResume: true });
      });
      setGoalOwnsUsageLimitProbe(async (sid) => {
        const goal = await getGoalController()?.getStatus(sid);
        return goal?.status === 'active' || goal?.status === 'usageLimited';
      });
      setGoalStartupResumeObserver({
        whenSettled: () => getGoalController()?.whenStartupResumeSettled() ?? Promise.resolve(),
        isCovering: (sid) => getGoalController()?.isCoveringStartupResume(sid) ?? false,
        countResumed: () => getGoalController()?.countStartupResumed() ?? 0,
      });
      setGoalStopObserver((sid) => getGoalController()?.pauseGoal(sid, 'paused: stopped by user'));
      setGoalAskAnswerObserver((sid, answers, questions) => {
        void getGoalController()
          ?.applyClarificationAnswer(sid, answers, questions)
          .catch(() => {});
      });
      makerIpcsRegistered = true;
      worktreeRuntimeCloseReady = true;
      assertCaptureHealthy();
    } catch (err) {
      console.error('[bootstrap-electron] failed to register maker:* IPC', err);
    }

    setTurnChangeSetWindowBroadcast((payload, ownerStamp) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        win.webContents.send(MAKER_PUSH.TURN_CHANGE_SET_UPDATED, payload, ownerStamp);
      }
    });

    startReadyWorktreeMaintenance();
    startMultiboxAutoUpdate({
      getStateDir: () => {
        try {
          return app.getPath('userData');
        } catch {
          return null;
        }
      },
      isReady: () => !isQuitting,
    });
    void reconcilePendingSafeDirectoryCleanups().catch((err) => {
      console.error(
        '[bootstrap-electron] safe.directory cleanup reconcile failed (non-fatal):',
        err,
      );
    });

  };

  const resolveEngineDialogParent = (sender?: Electron.WebContents): BrowserWindow | null => {
    const owner = sender ? BrowserWindow.fromWebContents(sender) : null;
    if (owner && !owner.isDestroyed()) return owner;
    return mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : null;
  };

  const chooseEngineRoot = async (parentWindow?: BrowserWindow | null) => {
    if (isQuitting) return undefined;
    const chosen = await openInitialEngineRootDialog(
      t('settings.about.storage.engineRoot'),
      parentWindow ?? resolveEngineDialogParent(),
    );
    if (isQuitting) return undefined;
    return chosen;
  };

  if (!hostClientMode) {
    if (process.platform === 'win32') {
      ipcMain.handle('engine-root:source', async (event, kind, action) => {
        assertTrustedAppRendererEvent(event);
        if (action === 'choose' && isManagedCliKind(kind) && isManagedCliDisabled(kind)) {
          throwIpcError('PRECONDITION_FAILED', 'managed cli is uninstalled');
        }
        try {
          return await windowsSource(kind, action);
        } catch (error) {
          console.warn('Local engine request failed', {
            kind: kind === 'claude-code' || kind === 'codex' ? kind : 'unknown',
            action: action === 'get' || action === 'choose' || action === 'reset' ? action : 'unknown',
            code: localEngineErrorCode(error),
          });
          throwIpcError('INTERNAL', 'local engine unavailable');
        }
      });
    }
    for (const action of ['get', 'choose', 'reset'] as const) {
      ipcMain.handle('engine-root:' + action, async (event) => {
        assertTrustedAppRendererEvent(event);
        try {
          const directory = action === 'choose'
            ? await chooseEngineRoot(resolveEngineDialogParent(event.sender))
            : action === 'reset'
              ? ''
              : undefined;
          if (directory !== undefined && !isQuitting) saveEngineRoot(directory);
          return configuredEngineRoot();
        } catch {
          console.warn('Managed engine directory request failed', action);
          throwIpcError('INTERNAL', 'engine directory unavailable');
        }
      });
    }
    const managedCliOperations = createManagedCliOperations<{
      disabled: boolean;
      lockedByEnv: boolean;
      cleanupIncomplete?: boolean;
      hasResidualFiles?: boolean;
    }>();
    ipcMain.handle('engine-root:managed-cli', async (event, kind: unknown, action: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (!isManagedCliKind(kind) || (action !== 'get' && action !== 'wait-install' && action !== 'uninstall' && action !== 'install')) {
        throwIpcError('INVALID_PARAMS', 'kind and action required');
      }
      const runningInstall = managedCliOperations.runningInstall(kind);
      if (action === 'wait-install' && runningInstall) return runningInstall;
      if (action === 'get' || action === 'wait-install') {
        const disabled = isManagedCliDisabled(kind);
        return {
          disabled,
          lockedByEnv: isManagedCliEnvDisabled(kind),
          hasResidualFiles: disabled ? hasResidualManagedCliFiles(kind) : false,
          ...(runningInstall ? { installing: true } : {}),
        };
      }
      if (managedCliOperations.isBusy(kind)) {
        throwIpcError('PRECONDITION_FAILED', 'managed cli operation already in progress');
      }
      return managedCliOperations.run(kind, action, async () => {
        if (action === 'uninstall') {
          setManagedCliDisabled(kind, true);
          await abortBinaryBackgroundUpdate(kind);
          await stopLocalManagedCliRuntime(kind);
          clearBinaryVersionCache();
          const result = await uninstallManagedCli(kind);
          const cleanupIncomplete = result.failures.length > 0;
          if (cleanupIncomplete) {
            console.warn('Managed CLI uninstall incomplete', {
              kind,
              failedCount: result.failures.length,
              reasons: result.failures.map(({ targetKind, stage, code }) => ({ targetKind, stage, code })),
            });
          }
          await (kind === 'claude-code' ? broadcastClaudeAuthStateChanged() : broadcastCodexAuthStateChanged());
          noteModelAccessAgentBinariesReady();
          return {
            disabled: true,
            lockedByEnv: isManagedCliEnvDisabled(kind),
            cleanupIncomplete,
            hasResidualFiles: cleanupIncomplete || hasResidualManagedCliFiles(kind),
          };
        }
        if (isManagedCliEnvDisabled(kind)) {
          throwIpcError('PRECONDITION_FAILED', 'engine disabled by environment');
        }
        const prepared = await installManagedCli(kind, AbortSignal.timeout(180_000));
        if (!prepared.ready) {
          console.warn('Managed CLI install failed', { kind, error: prepared.error ?? 'unknown' });
          throwIpcError('INTERNAL', 'managed cli install failed');
        }
        clearBinaryVersionCache();
        await (kind === 'claude-code' ? broadcastClaudeAuthStateChanged() : broadcastCodexAuthStateChanged());
        noteModelAccessAgentBinariesReady();
        return {
          disabled: false,
          lockedByEnv: false,
          cleanupIncomplete: false,
          hasResidualFiles: false,
        };
      });
    });
  }

  const engineStartup = createDesktopEngineStartup({
    hostClientMode,
    isPackaged: app.isPackaged,
    platform: process.platform as 'darwin' | 'win32' | 'linux',
    markRendererAlive: () => rendererBootGuard?.markAlive(),
    registerLocalServices: registerMakerIpcsAfterSplash,
    hasCachedManifest: () => getCachedManifest() !== null,
    fetchManifest,
    prepare: binaryPrepare,
    isEngineDisabled: isManagedCliDisabled,
    cleanupObsoleteVersions: cleanupObsoleteAgentBinaryVersions,
    isClaudeAuthRevoked: () => isNativeProviderAuthRevoked('anthropic'),
    refreshClaudeLoginStatus: readClaudeCliLoginStatus,
    ensureRipgrepReady: ensureBundledRipgrepReady,
    canRegisterPi: () => getMakerIfReady() === null || registerPiAgentIfAvailable(),
    createPiRecovery: () => createPiRuntimeRecovery({
      isOnline: () => net.isOnline(),
      probeConnectivity: checkHostOutboundConnectivity,
      prepare: () => binaryPrepare('pi', {
        broadcastFailure: false,
        broadcastProgress: false,
        signal: AbortSignal.timeout(PI_AGENT_INSTALL_STARTUP_DEADLINE_MS),
      }),
      register: () => registerPiAgentIfAvailable(),
      onRegistered: () => console.info('[bootstrap-electron] Pi runtime recovered and agent registered'),
      logWarn: (message, error) => console.warn(`[bootstrap-electron] ${message}`, error ?? ''),
    }),
    startBackgroundUpdates: startBinaryBackgroundUpdates,
    onStartupReady: () => {
      instanceBinariesReady = true;
      if (!hostClientMode) noteModelAccessAgentBinariesReady();
    },
    logRipgrepFailure: message => console.error('[bootstrap-electron] bundled ripgrep check failed:', message),
    logPiFailure: message => console.warn(`[bootstrap-electron] pi binary prepare failed (non-fatal, recovery scheduled): ${message}`),
  });
  retryPiRuntimeAfterNetworkRecovery = engineStartup.retryPi;
  disposePiRuntimeRecovery = engineStartup.dispose;
  onQuit('binary-background-updates', stopBinaryBackgroundUpdates);
  const initialEngineChoice = createInitialEngineChoiceRunner({
    isQuitting: () => isQuitting,
    needsChoice: () => !hostClientMode && app.isPackaged && !isCindyPersonalRuntime()
      && !(isManagedCliDisabled('claude-code') && isManagedCliDisabled('codex'))
      && needsInitialEngineChoice(),
    isUnattended: () => isUnattendedCloudGuest(),
    isWindows: process.platform === 'win32',
    userDataPath: () => app.getPath('userData'),
    translate: t,
    showPrompt: (options) => showInitialEngineChoicePrompt(options, resolveEngineDialogParent()),
    showWarning: (message) => showInitialEngineChoiceWarning(message, resolveEngineDialogParent()),
    chooseEngineRoot: () => chooseEngineRoot(resolveEngineDialogParent()),
    chooseWindowsLocalEngine: (kind) => windowsSource(kind, 'choose', true),
    onWindowsLocalEngineError: (kind, error) => {
      console.warn('Initial local engine selection failed', {
        kind,
        code: localEngineErrorCode(error),
      });
    },
    selectInitialEngineRoot,
    syncEngineRootProcessMarkers,
    onEngineRootError: () => {
      console.warn('Initial managed engine directory unavailable');
    },
  });
  ipcMain.handle('check-environment', async (event) => {
    const shouldContinue = await initialEngineChoice.ensure(() => assertTrustedAppRendererEvent(event));
    if (!shouldContinue || isQuitting) {
      const skipped = { status: 'skipped' as const };
      return {
        claudeCode: skipped,
        codex: skipped,
        pi: skipped,
        ripgrep: skipped,
        allPassed: false,
        platform: process.platform as 'darwin' | 'win32' | 'linux',
      };
    }
    return engineStartup.checkEnvironment();
  });

  const allowedSystemSettingsUrls = new Set([
    'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
    'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
    'x-apple.systempreferences:com.apple.preferences.sharing?Services_RemoteLogin',
  ]);

  ipcMain.handle(
    'shell:open-external',
    async (event: Electron.IpcMainInvokeEvent, url: string): Promise<{ success: boolean }> => {
      try {
        const parsed = new URL(url);
        const isWebUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:';
        const trustedAppRenderer = isTrustedAppRendererEvent(event);
        const isBillingMailto = isAllowedBillingMailtoRequest(
          url,
          trustedAppRenderer,
        );
        const isAllowedSystemSettingsUrl =
          process.platform === 'darwin' && allowedSystemSettingsUrls.has(url);
        if (!isWebUrl && !isBillingMailto && !isAllowedSystemSettingsUrl) {
          return { success: false };
        }
        const targetUrl = isWebUrl
          ? await resolveConsoleExternalUrlForDesktop(url, trustedAppRenderer)
          : url;
        await shell.openExternal(targetUrl);
        return { success: true };
      } catch {
        return { success: false };
      }
    },
  );

  ipcMain.handle('shell:open-chatgpt-app', async (event): Promise<{ success: boolean }> =>
    handleOpenChatGPTApp(event, {
      assertTrustedSender: (candidate) => {
        const overlayWindow = BrowserWindow.fromWebContents(candidate.sender);
        if (
          isGlobalVoiceInputOverlaySender(candidate.sender) &&
          candidate.senderFrame === candidate.sender.mainFrame &&
          isTrustedCindyRendererWindow(overlayWindow)
        )
          return;
        assertTrustedAppRendererEvent(candidate);
      },
      openExternal: (url) => shell.openExternal(url),
    }),
  );

  ipcMain.handle(
    'show-open-directory-dialog',
    async (event): Promise<{ canceled: boolean; path?: string }> => {
      const origin = hostClientMode && event.senderFrame === event.sender.mainFrame && isTrustedAppRendererEvent(event)
        ? capturePickerDocument?.(event.sender) : undefined;
      const owner = origin && projectWindowOwnerStamp();
      const targetWin = origin ? BrowserWindow.fromWebContents(event.sender) : getWindow() ?? BrowserWindow.getFocusedWindow();
      if (!targetWin) return { canceled: true };
      const result = await dialog.showOpenDialog(targetWin, {
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true };
      }
      if (origin && owner?.dataOwnerId) {
        const root = await captureProjectRoot(result.filePaths[0]!).catch(() => null);
        if (root && !origin.signal.aborted && matchesHostIpcOwnerStamp(owner, projectWindowOwnerStamp()))
          memberProjectPicks.set(origin.signal, { owner, root });
      }
      return { canceled: false, path: result.filePaths[0] };
    },
  );

  ipcMain.handle(
    'workspace:scan-at-resources',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: { workingDir: string; cap?: number },
    ): Promise<{
      success: boolean;
      error?: string;
      items?: Array<
        | { type: 'file'; name: string; relPath: string }
        | { type: 'dir'; name: string; relPath: string }
        | { type: 'agent'; name: string; relPath: string }
      >;
      truncated?: boolean;
    }> => {
      try {
        const cap = Math.min(params.cap ?? 2000, 2000);
        const root = params.workingDir;
        if (!root || !path.isAbsolute(root) || !fs.existsSync(root)) {
          return { success: false, error: 'workingDir not found' };
        }

        const IGNORE_DIRS = new Set([
          '.git',
          'node_modules',
          '__pycache__',
          '.cache',
          '.vscode',
          '.idea',
          '.env',
          'coverage',
          '.sivi',
          '.cursor',
          'build',
          'dist',
          'out',
          '.next',
          '.turbo',
          '.vite',
        ]);

        const items: Array<
          | { type: 'file'; name: string; relPath: string; description?: string }
          | { type: 'dir'; name: string; relPath: string; description?: string }
          | { type: 'agent'; name: string; relPath: string; description?: string }
        > = [];
        let truncated = false;

        try {
          const agentsDir = path.join(root, '.claude', 'agents');
          if (fs.existsSync(agentsDir) && fs.statSync(agentsDir).isDirectory()) {
            const entries = fs.readdirSync(agentsDir, { withFileTypes: true });
            for (const ent of entries) {
              if (ent.isFile() && ent.name.endsWith('.md')) {
                const name = ent.name.replace(/\.md$/, '');
                let description: string | undefined;
                try {
                  const raw = fs.readFileSync(path.join(agentsDir, ent.name), 'utf-8');
                  const parsed = parseFrontmatterDocument(raw);
                  const desc = parsed.data?.description;
                  if (typeof desc === 'string' && desc.trim()) {
                    description = desc.trim().slice(0, 200);
                  }
                } catch {
                }
                items.push({
                  type: 'agent',
                  name,
                  relPath: path.posix.join('.claude', 'agents', ent.name),
                  description,
                });
                if (items.length >= cap) {
                  truncated = true;
                  return { success: true, items, truncated };
                }
              }
            }
          }
        } catch (err) {
          console.warn('[workspace-scan] agents scan failed:', err);
        }

        const queue: string[] = [root];
        while (queue.length > 0 && items.length < cap) {
          const cur = queue.shift();
          if (!cur) break;
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(cur, { withFileTypes: true });
          } catch {
            continue;
          }
          entries.sort((a, b) => a.name.localeCompare(b.name));
          for (const ent of entries) {
            if (items.length >= cap) {
              truncated = true;
              break;
            }
            if (ent.name.startsWith('.') && ent.name !== '.claude') {
              continue;
            }
            if (ent.isDirectory()) {
              if (IGNORE_DIRS.has(ent.name)) continue;
              const abs = path.join(cur, ent.name);
              const rel = path.relative(root, abs).split(path.sep).join('/');
              if (rel === '.claude/agents') continue;
              items.push({ type: 'dir', name: ent.name, relPath: rel });
              queue.push(abs);
            } else if (ent.isFile()) {
              const abs = path.join(cur, ent.name);
              const rel = path.relative(root, abs).split(path.sep).join('/');
              items.push({ type: 'file', name: ent.name, relPath: rel });
            }
          }
        }
        if (items.length >= cap && queue.length > 0) truncated = true;

        return { success: true, items, truncated };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('[workspace:scan-at-resources] Failed:', err);
        return { success: false, error: message };
      }
    },
  );

  ipcMain.handle(
    'workspace:scan-slash-commands',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: { workingDir: string },
    ): Promise<{
      success: boolean;
      error?: string;
      commands?: Array<{ name: string; description?: string; source?: 'user' | 'skill' }>;
    }> => {
      try {
        const root = params.workingDir;
        if (!root || !path.isAbsolute(root) || !fs.existsSync(root)) {
          return { success: true, commands: [] };
        }

        const parseDescription = (raw: string): string | undefined => {
          const fmMatch = raw.match(/^---\s*\n([\s\S]*?)---\s*\n?/);
          if (fmMatch) {
            try {
              const parsed = yaml.load(fmMatch[1] || '') as Record<string, unknown> | null;
              if (parsed && typeof parsed === 'object' && typeof parsed.description === 'string') {
                const desc = parsed.description.trim();
                if (desc) return desc.slice(0, 200);
              }
            } catch {
            }
          }
          const bodyStart = fmMatch ? raw.indexOf(fmMatch[0]) + fmMatch[0].length : 0;
          const firstLine = raw
            .slice(bodyStart)
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => l.length > 0 && !l.startsWith('#') && l !== '---');
          return firstLine?.slice(0, 200);
        };

        const scanCommands = (
          dirPath: string,
        ): Array<{ name: string; description?: string; source: 'user' | 'skill' }> => {
          if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return [];
          const entries = fs.readdirSync(dirPath, { withFileTypes: true });
          const results: Array<{ name: string; description?: string; source: 'user' | 'skill' }> =
            [];
          for (const ent of entries) {
            if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
            const name = ent.name.replace(/\.md$/, '');
            let description: string | undefined;
            try {
              const raw = fs.readFileSync(path.join(dirPath, ent.name), 'utf-8');
              description = parseDescription(raw);
            } catch {
            }
            results.push({ name, description, source: 'user' });
          }
          return results;
        };

        const scanSkills = (
          dirPath: string,
        ): Array<{ name: string; description?: string; source: 'user' | 'skill' }> => {
          if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) return [];
          const results: Array<{ name: string; description?: string; source: 'user' | 'skill' }> =
            [];
          const isSymlinkDirectory = (target: string): boolean => {
            try {
              return fs.lstatSync(target).isSymbolicLink();
            } catch {
              return false;
            }
          };
          const readEntries = (dir: string): fs.Dirent[] => {
            try {
              return fs.readdirSync(dir, { withFileTypes: true })
                .sort((a, b) => a.name.localeCompare(b.name));
            } catch {
              return [];
            }
          };
          const findSkillFile = (dir: string): string | null =>
            ['SKILL.md', 'skill.md'].find((f) => {
              try {
                return fs.statSync(path.join(dir, f)).isFile();
              } catch {
                return false;
              }
            }) ?? null;
          const addSkill = (subDir: string, name: string, skillFile: string): void => {
            let description: string | undefined;
            try {
              const raw = fs.readFileSync(path.join(subDir, skillFile), 'utf-8');
              description = parseDescription(raw);
            } catch {
            }
            results.push({ name, description, source: 'skill' });
          };

          const namespaces: Array<{ name: string; path: string }> = [];
          for (const ent of readEntries(dirPath)) {
            if (ent.name.startsWith('.') || /\.bak\.\d+$/.test(ent.name)) continue;
            const subDir = path.join(dirPath, ent.name);
            let stat: fs.Stats;
            try {
              stat = fs.statSync(subDir);
            } catch {
              continue;
            }
            if (!stat.isDirectory()) continue;
            const isSymlink = ent.isSymbolicLink() || isSymlinkDirectory(subDir);
            const skillFile = findSkillFile(subDir);
            if (skillFile) {
              addSkill(subDir, ent.name, skillFile);
              continue;
            }
            if (isSymlink || shouldPruneSkillScanDirectory(ent.name)) continue;
            namespaces.push({ name: ent.name, path: subDir });
          }

          for (const namespace of namespaces) {
            for (const nested of readEntries(namespace.path)) {
              if (nested.name.startsWith('.') || /\.bak\.\d+$/.test(nested.name)) continue;
              if (results.some((result) => result.name === nested.name)) continue;
              const nestedDir = path.join(namespace.path, nested.name);
              const nestedSkillFile = findSkillFile(nestedDir);
              if (nestedSkillFile) addSkill(nestedDir, nested.name, nestedSkillFile);
            }
          }
          return results;
        };

        const home = os.homedir();
        const merged = new Map<
          string,
          { name: string; description?: string; source: 'user' | 'skill' }
        >();
        for (const cmd of [
          ...scanCommands(path.join(home, '.claude', 'commands')),
          ...scanSkills(path.join(home, '.claude', 'skills')),
          ...scanCommands(path.join(root, '.claude', 'commands')),
          ...scanSkills(path.join(root, '.claude', 'skills')),
        ]) {
          merged.set(cmd.name, cmd);
        }
        const commands = Array.from(merged.values()).sort((a, b) => a.name.localeCompare(b.name));
        return { success: true, commands };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { success: false, error: message };
      }
    },
  );

  registerSkillhubIpc({
    remoteIsRelayOnline: () => getDeviceLinkStatus() === 'online',
    getMaker: getMakerCore,
    getManagedSkillRoots: () => getGhostManager().managedRootDirs(),
    getBuiltInSkills: () => builtInSkillDescriptors(
      app.getPath('userData'),
      app.getPath('appData'),
    ),
    prepareSharedSkills: () => desktopClaudeAuthAdapter.ensureSharedGlobalSkills(),
    getAllowedProjectRoots: listAllowedSkillhubProjectRoots,
  });
  registerSetupMigration({
    hostClient: hostClientMode, setHostPluginEnabled: setHostPluginEnabledForImport,
    scanHostSkills: scanHostSkillsForSetup,
    installHostSkill: installHostSkillForImport,
    setHostSkillEnabled: setHostSkillEnabledForImport,
    getMaker: getMakerCore,
    getManagedSkillRoots: () => getGhostManager().managedRootDirs(),
    getBuiltInSkills: () => builtInSkillDescriptors(
      app.getPath('userData'),
      app.getPath('appData'),
    ),
    prepareSharedSkills: () => desktopClaudeAuthAdapter.ensureSharedGlobalSkills(),
    getMainWindow: () => mainWindowRef,
    getLegacyMigrated: () => didMigrateLegacyDataForUser(authManager.getCurrentUserId()),
    getAccountState: () => {
      const { ownerGeneration, ownerBoundaryPending } = authManager.getAuthState();
      return { generation: ownerGeneration, boundaryPending: isAppSessionBoundaryPending() || ownerBoundaryPending === true };
    },
  });
  disposeSkillhubAutoSyncAuthListener = authManager.onAuthStateChange((state) => {
    if (!state.isAuthenticated) return;
    void skillhubAutoSyncService.runOnceAfterLogin();
  });
  disposeProviderAccessAuthListener = authManager.onAuthStateChange(() => {
    refreshProviderAccessAfterAuthChange();
    rebindChatEmbeddingSettingsWatcher();
    pluginMarketSyncScheduler.onOwnerScopeChange(
      !isAppSessionBoundaryPending() && getActiveAppSession().dataOwnerId
        ? activeOwnerScopeKey()
        : null,
    );
    void scheduleChatEmbeddingRuntimeReconcile();
  });
  rebindChatEmbeddingSettingsWatcher();
  pluginMarketSyncScheduler.startPeriodic();
  const clientPickerWindow = (event: Electron.IpcMainInvokeEvent): ClientPickerWindow => ({
    document: event.senderFrame === event.sender.mainFrame ? capturePickerDocument?.(event.sender) : undefined,
    owner: projectWindowOwnerStamp(), instance: localModeHost?.instance(),
    boundaryPending: isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
  });
  ipcMain.handle(
    'dialog:show-open-directory',
    async (
      event,
      {
        defaultPath,
        writableGrantScope,
        projectGrantScope,
        sessionShareDraftId,
      }: { defaultPath?: string; writableGrantScope?: string; projectGrantScope?: string; sessionShareDraftId?: string } = {},
    ) => {
      if (sessionShareDraftId !== undefined) {
        assertTrustedAppRendererEvent(event);
        if (writableGrantScope !== undefined || projectGrantScope !== undefined)
          throwIpcError('INVALID_PARAMS', 'A share import directory pick cannot carry another grant');
        return pickSessionShareDirectory(event,
          event.senderFrame === event.sender.mainFrame ? capturePickerDocument?.(event.sender) : undefined,
          sessionShareDraftId, defaultPath);
      }
      const projectOwner = projectWindowOwnerStamp();
      const projectScope =
        projectGrantScope === undefined
          ? undefined
          : projectDirectoryGrantScope(projectOwner, projectGrantScope);
      if (projectScope !== undefined) assertTrustedAppRendererEvent(event);
      if (writableGrantScope !== undefined) {
        assertTrustedAppRendererEvent(event);
        if (!writableGrantScope || writableGrantScope.length > 128) {
          throw new Error('invalid writable directory grant scope');
        }
      }
      const clientPicker = (): ClientPickerWindow => clientPickerWindow(event);
      const clientPick = hostClientMode && writableGrantScope !== undefined
        ? captureClientWritablePick(clientPicker(), writableGrantScope) : undefined;
      const targetWin = projectScope !== undefined || clientPick ? BrowserWindow.fromWebContents(event.sender) : getWindow() ?? BrowserWindow.getFocusedWindow();
      if (!targetWin) return { success: true, path: null };
      const result = await dialog.showOpenDialog(targetWin, {
        properties: ['openDirectory', 'createDirectory'],
        ...(defaultPath ? { defaultPath } : {}),
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { success: true, path: null };
      }
      const selectedPath = result.filePaths[0];
      let displayedPath = selectedPath;
      if (projectScope !== undefined) {
        const current = projectWindowOwnerStamp();
        if (
          isAppSessionBoundaryPending() ||
          current.dataOwnerId !== projectOwner.dataOwnerId ||
          current.ownerGeneration !== projectOwner.ownerGeneration
        )
          throwIpcError('PRECONDITION_FAILED', 'Project account changed');
        assertTrustedAppRendererEvent(event);
        displayedPath = await issueWritableDirectoryPickerGrant({
          useCanonicalPath: true,
          scopeId: projectScope,
          senderId: event.sender.id,
          directory: selectedPath,
        });
      }
      if (clientPick) {
        assertTrustedAppRendererEvent(event);
        displayedPath = await recordClientWritablePick(clientPick, selectedPath, clientPicker);
      } else if (writableGrantScope !== undefined) {
        await issueWritableDirectoryPickerGrant({
          scopeId: writableGrantScope,
          senderId: event.sender.id,
          directory: selectedPath,
        });
      }
      return { success: true, path: displayedPath };
    },
  );

  ipcMain.handle('dialog:preview-project-import', async (event, input) => {
    assertTrustedAppRendererEvent(event);
    const owner = projectWindowOwnerStamp();
    const scopeId = projectDirectoryGrantScope(owner, input?.projectGrantScope);
    if (typeof input.parent !== 'string' || !input.parent || input.parent.length > 4096)
      throwIpcError('INVALID_PARAMS', 'Invalid project parent');
    await consumeWritableDirectoryPickerGrants({
      senderId: event.sender.id, scopeId, requestedDirs: [input.parent], previousDirs: [],
      projectPaths: [input.parent], checkOnly: true,
    });
    const folder = await inspectProjectFolder(input.name, input.parent);
    const current = projectWindowOwnerStamp();
    if (isAppSessionBoundaryPending() || owner.dataOwnerId !== current.dataOwnerId || owner.ownerGeneration !== current.ownerGeneration)
      throwIpcError('PRECONDITION_FAILED', 'Project account changed');
    return folder.availablePath;
  });

  const recentWritableDirectoryLog = createLogger('writable-directory:recent-grant');
  ipcMain.handle('dialog:authorize-recent-writable-directory', async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = requireObject(input);
    const directory = requireString(body.directory, 'directory');
    const writableGrantScope = requireString(body.writableGrantScope, 'writableGrantScope');
    if (writableGrantScope.length > 128) {
      throwIpcError('INVALID_PARAMS', 'invalid writable directory grant scope');
    }
    try {
      await authorizeRecentWritablePick({
        scopeId: writableGrantScope,
        senderId: event.sender.id,
        directory,
        isRecentProject: (candidate) => hasRecentWorkdir(candidate),
        ...(hostClientMode ? {
          client: {
            current: () => clientPickerWindow(event),
            async listRecentProjects(signal: AbortSignal) {
              const client = localModeHost?.authClient();
              if (!client) throwIpcError('PRECONDITION_FAILED', 'Host unavailable');
              const rows = await client.request('/api/recent-workdirs/list', null, signal);
              if (!Array.isArray(rows)) throw new Error('Recent project list unavailable');
              return rows.flatMap(row => row && typeof row === 'object'
                && typeof (row as { path?: unknown }).path === 'string' ? [(row as { path: string }).path] : []);
            },
          },
        } : {}),
      });
    } catch (error) {
      if (error instanceof WritableDirectoryPickerGrantError) throwIpcError(error.code, error.message);
      if (isIpcError(error)) throw error;
      recentWritableDirectoryLog.warn('recent writable directory authorization failed', {
        error: String(error),
      });
      throwIpcError('INTERNAL', 'Writable directory authorization failed');
    }
    return { success: true };
  });

  ipcMain.handle(
    'dialog:show-open-file',
    async (
      _event,
      { defaultPath, filters }: { defaultPath?: string; filters?: Electron.FileFilter[] } = {},
    ) => {
      const targetWin = getWindow() ?? BrowserWindow.getFocusedWindow();
      if (!targetWin) return { success: true, path: null };
      const result = await dialog.showOpenDialog(targetWin, {
        properties: ['openFile'],
        ...(defaultPath ? { defaultPath } : {}),
        ...(filters ? { filters } : {}),
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { success: true, path: null };
      }
      return { success: true, path: result.filePaths[0] };
    },
  );

  ipcMain.handle(
    'dialog:show-open-resource',
    async (
      event: Electron.IpcMainInvokeEvent,
      payload: unknown = {},
    ): Promise<{
      success: true;
      path: string | null;
      kind: 'file' | 'directory' | null;
    }> => {
      assertTrustedAppRendererEvent(event);
      const params = requireObject(payload);
      const defaultPathValue = params.defaultPath;
      if (
        defaultPathValue !== undefined &&
        (typeof defaultPathValue !== 'string' ||
          defaultPathValue.length > 4096 ||
          !path.isAbsolute(defaultPathValue))
      ) {
        throwIpcError('INVALID_PARAMS', 'defaultPath must be an absolute path');
      }
      const owner = BrowserWindow.fromWebContents(event.sender);
      if (!owner) return { success: true, path: null, kind: null };
      try {
        const picked = await pickNativeAtResource(
          {
            platform: process.platform,
            showOpenDialog: (options) => dialog.showOpenDialog(owner, options),
            isDirectory: (selectedPath) => fs.statSync(selectedPath).isDirectory(),
          },
          defaultPathValue,
        );
        return { success: true, ...picked };
      } catch {
        throwIpcError('INTERNAL', 'unable to open resource picker');
      }
    },
  );

  ipcMain.handle(
    'dialog:save-markdown-file',
    async (event: Electron.IpcMainInvokeEvent, payload: unknown) =>
      saveMarkdownFileWithDialog(event, payload, {
        assertTrustedSender: assertTrustedAppRendererEvent,
        windowForSender: (sender) => BrowserWindow.fromWebContents(sender),
        showSaveDialog: (win, options) => dialog.showSaveDialog(win, options),
        ownerScopeKey: () =>
          JSON.stringify([
            activeOwnerScopeKey(),
            authManager.getActiveAuthRealm(),
            projectWindowOwnerStamp(),
          ]),
        isBoundaryPending: () =>
          isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
        sessionDbHandle: () => tryGetDbClient(),
        isSessionAlive: async (sessionId) => {
          const dbClient = tryGetDbClient();
          if (dbClient) {
            const row = await dbClient.queryOne<{ status: string }>(
              'SELECT status FROM sessions WHERE id = ? LIMIT 1',
              [sessionId],
            );
            return Boolean(row && row.status !== 'deleted');
          }
          if (hostSessionAliveReader) {
            return hostSessionAliveReader(sessionId);
          }
          return false;
        },
      }),
  );

  ipcMain.handle(
    'read-file-for-attachment',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: {
        filePath: string;
        encoding: 'base64' | 'utf8';
        maxSize?: number;
      },
    ): Promise<{
      success: boolean;
      error?: string;
      data?: string;
      size: number;
      truncated?: boolean;
    }> => {
      try {
        const { filePath, encoding } = params;
        const maxSize = Math.min(params.maxSize ?? 30 * 1024 * 1024, 30 * 1024 * 1024);

        if (!path.isAbsolute(filePath)) {
          return { success: false, error: 'Path must be absolute', size: 0 };
        }
        if (!isPathAllowed(filePath)) {
          return { success: false, error: '不允许访问该路径', size: 0 };
        }

        const stat = await fs.promises.stat(filePath);
        const size = stat.size;

        if (size > maxSize) {
          return { success: false, error: 'File too large', size };
        }

        if (encoding === 'base64') {
          const buffer = await fs.promises.readFile(filePath);
          return { success: true, data: buffer.toString('base64'), size, truncated: false };
        }

        const TEXT_LIMIT = 1 * 1024 * 1024;
        if (size > TEXT_LIMIT) {
          const fileHandle = await fs.promises.open(filePath, 'r');
          try {
            const buf = Buffer.alloc(TEXT_LIMIT);
            await fileHandle.read(buf, 0, TEXT_LIMIT, 0);
            return { success: true, data: buf.toString('utf8'), size, truncated: true };
          } finally {
            await fileHandle.close();
          }
        }

        const data = await fs.promises.readFile(filePath, 'utf8');
        return { success: true, data, size, truncated: false };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err), size: 0 };
      }
    },
  );

  ipcMain.handle(
    'read-file-bytes',
    async (
      event: Electron.IpcMainInvokeEvent,
      params: { filePath: string; maxSize?: number },
    ): Promise<{ bytes: Uint8Array; size: number }> => {
      assertTrustedAppRendererEvent(event);
      const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
      return readFileBytesForPreview(params, {
        isPathAllowed: (p) => isPathAllowedAgainst(p, getSensitiveMediaBlocklist()),
        realpath: (p) => fs.promises.realpath(p),
        stat: (p) => fs.promises.stat(p, { bigint: true }),
        open: async (p) => {
          const handle = await fs.promises.open(p, fs.constants.O_RDONLY | noFollow);
          return {
            stat: () => handle.stat({ bigint: true }),
            read: (buffer, offset, length, position) =>
              handle.read(buffer, offset, length, position),
            close: () => handle.close(),
          };
        },
      });
    },
  );

  ipcMain.handle(
    READ_DOCX_PREVIEW_CHANNEL,
    async (
      event: Electron.IpcMainInvokeEvent,
      params: ReadDocxPreviewParams,
    ): Promise<DocxPreviewData> => {
      assertTrustedAppRendererEvent(event);
      const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
      return readDocxPreview(params, {
        isPathAllowed: (p) => isPathAllowedAgainst(p, getSensitiveMediaBlocklist()),
        realpath: (p) => fs.promises.realpath(p),
        stat: (p) => fs.promises.stat(p, { bigint: true }),
        open: async (p) => {
          const handle = await fs.promises.open(p, fs.constants.O_RDONLY | noFollow);
          return {
            stat: () => handle.stat({ bigint: true }),
            read: (buffer, offset, length, position) =>
              handle.read(buffer, offset, length, position),
            close: () => handle.close(),
          };
        },
      });
    },
  );

  ipcMain.handle(
    READ_SPREADSHEET_PREVIEW_CHANNEL,
    async (
      event: Electron.IpcMainInvokeEvent,
      params: ReadSpreadsheetPreviewParams,
    ): Promise<SpreadsheetPreviewData> => {
      assertTrustedAppRendererEvent(event);
      const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
      return readSpreadsheetPreview(params, {
        isPathAllowed: (p) => isPathAllowedAgainst(p, getSensitiveMediaBlocklist()),
        realpath: (p) => fs.promises.realpath(p),
        stat: (p) => fs.promises.stat(p, { bigint: true }),
        open: async (p) => {
          const handle = await fs.promises.open(p, fs.constants.O_RDONLY | noFollow);
          return {
            stat: () => handle.stat({ bigint: true }),
            read: (buffer, offset, length, position) =>
              handle.read(buffer, offset, length, position),
            close: () => handle.close(),
          };
        },
      });
    },
  );

  ipcMain.handle(
    'peek-file-header',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: {
        filePath: string;
        bytes?: number;
      },
    ): Promise<{
      success: boolean;
      error?: string;
      data?: string;
      actualBytes: number;
      totalSize: number;
    }> => {
      try {
        const { filePath } = params;
        const HARD_CAP = 64 * 1024;
        const requested = Math.max(0, Math.min(params.bytes ?? 8192, HARD_CAP));

        if (!path.isAbsolute(filePath)) {
          return { success: false, error: 'Path must be absolute', actualBytes: 0, totalSize: 0 };
        }
        if (!isPathAllowed(filePath)) {
          return { success: false, error: '不允许访问该路径', actualBytes: 0, totalSize: 0 };
        }

        const stat = await fs.promises.stat(filePath);
        const totalSize = stat.size;

        if (totalSize === 0) {
          return { success: true, actualBytes: 0, totalSize: 0 };
        }

        const toRead = Math.min(requested, totalSize);
        if (toRead === 0) {
          return { success: true, actualBytes: 0, totalSize };
        }

        const fileHandle = await fs.promises.open(filePath, 'r');
        try {
          const buf = Buffer.alloc(toRead);
          const { bytesRead } = await fileHandle.read(buf, 0, toRead, 0);
          const slice = buf.subarray(0, bytesRead);
          return {
            success: true,
            data: slice.toString('base64'),
            actualBytes: bytesRead,
            totalSize,
          };
        } finally {
          await fileHandle.close();
        }
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
          actualBytes: 0,
          totalSize: 0,
        };
      }
    },
  );

  ipcMain.handle(
    'text-file:read-preview',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: { filePath: string; allowFileTransfer?: boolean },
    ): Promise<{
      success: boolean;
      error?: string;
      reason?: 'oversize' | 'not_found' | 'forbidden' | 'read_failed';
      data?: string;
      transferRequired?: boolean;
      size: number;
      limitMb?: number;
    }> => {
      try {
        const filePath = posixToWin32(params.filePath);
        const MAX_PREVIEW_MB = TEXT_PREVIEW_LIMIT_MB;
        const MAX_PREVIEW = MAX_PREVIEW_MB * 1024 * 1024;

        if (!filePath || !path.isAbsolute(filePath)) {
          return {
            success: false,
            error: 'Path must be absolute',
            reason: 'forbidden',
            size: 0,
            limitMb: MAX_PREVIEW_MB,
          };
        }
        if (!isPathAllowed(filePath)) {
          return {
            success: false,
            error: '不允许访问该路径',
            reason: 'forbidden',
            size: 0,
            limitMb: MAX_PREVIEW_MB,
          };
        }

        let stat: fs.Stats;
        try {
          stat = await fs.promises.stat(filePath);
        } catch {
          return {
            success: false,
            error: 'File not found',
            reason: 'not_found',
            size: 0,
            limitMb: MAX_PREVIEW_MB,
          };
        }
        const size = stat.size;

        if (size > MAX_PREVIEW) {
          return { success: false, reason: 'oversize', size, limitMb: MAX_PREVIEW_MB };
        }

        const data = await fs.promises.readFile(filePath);
        return textFilePreviewResult(data, params.allowFileTransfer === true);
      } catch (err) {
        return {
          success: false,
          error: err instanceof Error ? err.message : String(err),
          reason: 'read_failed',
          size: 0,
          limitMb: 10,
        };
      }
    },
  );

  ipcMain.handle(
    'fs:resolve-path',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: { href: string; workingDir: string; refresh?: boolean },
    ): Promise<{
      status: 'unique' | 'multiple' | 'none';
      candidates: string[];
      kind?: 'file' | 'directory';
    }> => {
      try {
        return await resolveWorkspacePathCached(params.href, params.workingDir, {
          isPathAllowed,
          refresh: params.refresh === true,
        });
      } catch (err) {
        console.error('[fs:resolve-path] failed:', err);
        return { status: 'none', candidates: [] };
      }
    },
  );

  ipcMain.handle(
    'fs:resolve-path-batch',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: { hrefs: string[]; workingDir: string; revalidateNegative?: boolean },
    ): Promise<
      Record<string, { status: 'unique' | 'multiple' | 'none'; candidates: string[] }>
    > => {
      try {
        return await resolveWorkspacePathBatchCached(
          params.hrefs,
          params.workingDir,
          { isPathAllowed },
          params.revalidateNegative === true,
        );
      } catch (err) {
        createLogger('fs:resolve-path-batch').error('failed', { error: String(err) });
        const fallback: Record<
          string,
          { status: 'unique' | 'multiple' | 'none'; candidates: string[] }
        > = {};
        for (const href of params.hrefs ?? []) {
          fallback[href] = { status: 'none', candidates: [] };
        }
        return fallback;
      }
    },
  );

  const openFileInBrowserLog = createLogger('shell:open-file-in-browser');
  const openFileUrlWithWindowsHandler = createWindowsFileUrlOpener({
    platform: process.platform,
    windowsDir: process.env.WINDIR,
    execFile: (file, args, options, callback) => execFile(file, args, options, callback),
  });
  ipcMain.handle(
    'shell:open-file-in-browser',
    async (
      event: Electron.IpcMainInvokeEvent,
      filePathOrUrl: string,
    ): Promise<{ success: true }> => {
      assertTrustedAppRendererEvent(event);
      const result = await handleOpenFileInBrowser(filePathOrUrl, {
        isPathAllowed,
        isBrowserOpenablePath,
        existsSync: fs.existsSync,
        openExternal: (url) => shell.openExternal(url),
        openPath: (filePath) => shell.openPath(filePath),
        openUrlWithWindowsHandler: openFileUrlWithWindowsHandler,
        onOpenExternalError: ({ filePath, hasUrlState, error }) => {
          openFileInBrowserLog.warn('openExternal failed', {
            filePath,
            hasUrlState,
            fallback: hasUrlState
              ? openFileUrlWithWindowsHandler
                ? 'windows-url-handler'
                : 'disabled'
              : 'openPath',
            error: String(error),
          });
        },
        onWindowsUrlFallbackError: ({ filePath, error }) => {
          openFileInBrowserLog.warn('Windows file URL fallback failed', {
            filePath,
            error: String(error),
          });
        },
      });
      if (!result.success) throwIpcError(result.errorCode, result.error);
      return result;
    },
  );

  async function resolvePluginMenuTarget(input: unknown) {
    const generation = getActiveAppSession().generation;
    const isCurrent = () =>
      !isAppSessionBoundaryPending() && getActiveAppSession().generation === generation;
    const raw = requireString(input, 'filePath');
    if (!isCurrent() || raw.startsWith('cindy-media://')) return null;
    const filePath = resolveShellOpenPathTarget(raw);
    if (!filePath || isCindyPackageFilePath(filePath) || !isPathAllowed(filePath)) return null;
    const target = await resolveLocalOriginalForPluginOpen(
      raw, filePath, [getRemoteFileCacheRoot(), getChatAttachmentCacheRoot()], isPathAllowed,
    );
    if (!target || isCindyPackageFilePath(target) || !isCurrent()) return null;
    return { target, isCurrent };
  }

  ipcMain.handle('shell:list-file-openers', async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    const file = await resolvePluginMenuTarget(input);
    return file?.isCurrent() ? listPluginFileOpeners(file.target) : [];
  });

  ipcMain.handle('shell:open-with-plugin', async (event, input: unknown, selection: unknown) => {
    assertTrustedAppRendererEvent(event);
    const instanceId = requireString(selection, 'instanceId');
    const file = await resolvePluginMenuTarget(input);
    if (!file?.isCurrent()) return false;
    const result = await openFileWithPluginFileOpener(file.target, file.isCurrent, instanceId);
    return result.handled && file.isCurrent();
  });

  ipcMain.handle(
    'shell:open-path',
    async (
      event: Electron.IpcMainInvokeEvent,
      filePathOrUrl: string,
      editor?: unknown,
    ): Promise<{ success: boolean; error?: string }> => {
      try {
        assertTrustedAppRendererEvent(event);
        const { generation } = getActiveAppSession();
        const requestIsCurrent = () =>
          !isAppSessionBoundaryPending() && getActiveAppSession().generation === generation;
        if (!requestIsCurrent()) return { success: false, error: 'App session changed' };
        if (editor !== undefined) {
          if (hostClientMode) return { success: false };
          return openTaskDirectoryInEditor(filePathOrUrl, editor, { isPathAllowed, requestIsCurrent });
        }
        const filePath = resolveShellOpenPathTarget(filePathOrUrl);
        if (filePath === null) {
          return { success: false, error: 'Path must be absolute' };
        }
        if (!isPathAllowed(filePath)) {
          return { success: false, error: '不允许访问该路径' };
        }
        const cindyResult = await openLocalCindyPackageInMainWindow(
          filePath,
          requestIsCurrent,
        );
        if (cindyResult !== 'not-package') return cindyResult;
        const revealed = await revealRemoteProgramCopy(filePath, getRemoteFileCacheRoot(), {
          requestIsCurrent,
          showItemInFolder: (target) => shell.showItemInFolder(target),
        });
        if (revealed) return revealed;
        const pluginPath = await resolveLocalOriginalForPluginOpen(
          filePathOrUrl, filePath, [getRemoteFileCacheRoot(), getChatAttachmentCacheRoot()], isPathAllowed,
        );
        if (!requestIsCurrent()) return { success: false, error: 'App session changed' };
        if (pluginPath) {
          const routed = await openFileWithPluginFileOpener(pluginPath, requestIsCurrent);
          if (!requestIsCurrent()) return { success: false, error: 'App session changed' };
          if (routed.handled) return { success: true };
        }
        const errMsg = await shell.openPath(filePath);
        if (errMsg) return { success: false, error: errMsg };
        return { success: true };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  {
    const appIconCache = new Map<string, string | null>();
    const cacheAppIcon = (key: string, icon: string | null) => {
      appIconCache.set(key, icon);
      if (appIconCache.size > 256) appIconCache.delete(appIconCache.keys().next().value!);
    };
    const getAppIcon = async (exePath: string): Promise<string | null> => {
      const key = exePath.toLowerCase();
      const cached = appIconCache.get(key);
      if (cached !== undefined) return cached;
      try {
        const icon = await Promise.race([
          app.getFileIcon(exePath, { size: 'small' }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
        ]);
        const dataUrl = icon && !icon.isEmpty() ? icon.toDataURL() : null;
        cacheAppIcon(key, dataUrl);
        return dataUrl;
      } catch {
        cacheAppIcon(key, null);
        return null;
      }
    };
    let consoleCodepagePromise: Promise<number | null> | null = null;
    const getConsoleCodepage = (): Promise<number | null> => {
      consoleCodepagePromise ??= new Promise((resolve) => {
        execFile('chcp.com', { windowsHide: true, timeout: 3000 }, (err, stdout) => {
          resolve(err ? null : parseChcpCodepage(String(stdout ?? '')));
        });
      });
      return consoleCodepagePromise;
    };
    const openWith = createOpenWithHandlers({
      platform: process.platform,
      isPathAllowed,
      fileExists: (p) => fs.existsSync(p),
      regQuery: async (keyPath, args = []) => {
        const codepage = await getConsoleCodepage();
        return new Promise<string>((resolve) => {
          execFile(
            'reg.exe',
            ['query', keyPath, ...args],
            { windowsHide: true, timeout: 5000, encoding: 'buffer' },
            (err, stdout) =>
              resolve(err ? '' : decodeRegOutput(stdout ?? Buffer.alloc(0), codepage)),
          );
        });
      },
      getAppIcon,
      spawnDetached: (command, args) => {
        const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
        child.once('error', (err) => {
          createLogger('open-with').warn('spawn failed', { command, message: err.message });
        });
        child.unref();
      },
    });
    ipcMain.handle('open-with:list', (event, params: { filePath: string }) => {
      assertTrustedAppRendererEvent(event);
      return openWith.list(params);
    });
    ipcMain.handle('open-with:open', (event, params: { filePath: string; appId: string }) => {
      assertTrustedAppRendererEvent(event);
      return openWith.open(params);
    });
  }

  const saveChatAttachment = createChatAttachmentSaveHandler({
    isPathAllowed,
    realpath: (filePath) => fs.promises.realpath(filePath),
    stat: (filePath) => fs.promises.stat(filePath, { bigint: true }),
    openSource: async (filePath) => {
      const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
      const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | noFollow);
      return {
        stat: () => handle.stat({ bigint: true }),
        copyTo: async (targetPath) => {
          await pipeline(
            handle.createReadStream({ autoClose: false, start: 0 }),
            fs.createWriteStream(targetPath),
          );
        },
        close: () => handle.close(),
      };
    },
    showSaveDialog: async (opts) => {
      const targetWin = getWindow() ?? BrowserWindow.getFocusedWindow();
      const result = targetWin
        ? await dialog.showSaveDialog(targetWin, opts)
        : await dialog.showSaveDialog(opts);
      return { canceled: result.canceled, filePath: result.filePath || undefined };
    },
    getDownloadsDir: () => app.getPath('downloads'),
    getAllowedSourceRoots: () => [
      imageCacheStore.getCacheRoot(),
      getChatAttachmentCacheRoot(),
      getRemoteFileCacheRoot(),
    ],
  });
  const stageChatAttachment = createChatAttachmentStageHandler({
    isPathAllowed,
    realpath: (filePath) => fs.promises.realpath(filePath),
    stat: (filePath) => fs.promises.stat(filePath, { bigint: true }),
    openSource: async (filePath) => {
      const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
      const handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | noFollow);
      return {
        stat: () => handle.stat({ bigint: true }),
        copyTo: (target) => target.writeFile(handle.createReadStream({ autoClose: false, start: 0 })),
        close: () => handle.close(),
      };
    },
    stageCopy: (params) => {
      const ownerId = getActiveAppSession().dataOwnerId;
      if (!ownerId) throw new Error('Cannot stage an attachment without an active data owner');
      return stageLocalFileToCache({ ...params, ownerId });
    },
  });
  ipcMain.handle(
    'chat-attachment:stage',
    (event, params: { sourcePath?: unknown; suggestedName?: unknown }) => {
      assertTrustedAppRendererEvent(event);
      return stageChatAttachment(params);
    },
  );
  ipcMain.handle('chat-attachment:cleanup', async (event, filePaths: readonly string[]) => {
    assertTrustedAppRendererEvent(event);
    if (!Array.isArray(filePaths)) return;
    const ownerScopeKey = activeOwnerScopeKey();
    const ownerId = getActiveAppSession().dataOwnerId;
    if (!ownerId || isAppSessionBoundaryPending()) return;
    const isCurrentOwner = () =>
      activeOwnerScopeKey() === ownerScopeKey && !isAppSessionBoundaryPending();
    if (!isCurrentOwner()) return;
    await cleanupOwnedUnpersistedStagedChatAttachments({
      ownerId,
      filePaths,
      canRemove: isCurrentOwner,
    });
  });
  ipcMain.handle(
    'chat-attachment:save-as',
    (event, params: { sourcePath?: unknown; suggestedName?: unknown }) => {
      assertTrustedAppRendererEvent(event);
      return saveChatAttachment(params);
    },
  );

  ipcMain.handle('app:open-logs-dir', (event): Promise<{ success: boolean }> => {
    assertTrustedAppRendererEvent(event);
    return openLogsDirectory();
  });

  ipcMain.handle('app:open-subagent-runs-dir', (event): Promise<{ success: boolean }> => {
    assertTrustedAppRendererEvent(event);
    return openSubagentRunsDirectory();
  });

  ipcMain.handle('app:open-cindy-make-tools-dir', async (event): Promise<{ success: boolean }> => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return openMakeToolsDirectory(app.getPath('userData'), {
      openPath: (directory) => shell.openPath(directory),
    });
  });

  const readLatestSourceVersion = createLatestSourceVersionReader((url, init) =>
    net.fetch(url, init),
  );
  configureUpstreamMerge((id) => getMakerIfReady()?.getSession(id)?.isTurnRunning() ?? false);
  ipcMain.handle('app:cindy-make-merge', async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return actUpstreamMerge(input);
  });
  try {
    configurePersonalRemote();
  } catch (error) {
    createLogger('cindy-make').warn('personal remote unavailable', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
  ipcMain.handle('app:cindy-make-personal-remote', async (event, action: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return actPersonalRemote(action);
  });
  try {
    configurePersonalSync();
  } catch (error) {
    createLogger('cindy-make').warn('personal sync unavailable', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
  ipcMain.handle('app:cindy-make-sync', async (event, request: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return actPersonalSync(request);
  });
  ipcMain.handle('app:cindy-make-contribution', async (event, request: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return actCindyMakeContribution(request);
  });
  ipcMain.handle('app:get-cindy-make-source-status', async (event) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    const userData = app.getPath('userData');
    const root = makeSourceRoot(userData);
    const channel = !app.isPackaged
      ? 'dev'
      : /-beta(?:\.|$)/i.test(app.getVersion())
        ? 'beta'
        : 'release';
    return refreshCindySourceStatus(cindyMakeManager, {
      readSummary: () => readCurrentCindySourceStatus(root),
      readLocal: async () => {
        let env: Awaited<ReturnType<typeof createMakeToolchainEnvironment>> | undefined;
        try {
          env = await createMakeToolchainEnvironment(userData);
        } catch {
        }
        return readCurrentCindySourceStatus(root, env);
      },
      readLatest: (source) => readLatestSourceVersion(source, sourceChannel(source, channel)),
    });
  });
  subscribeCindySourceStatus(broadcastCindyMakeSourceStatus);
  cindyMakeManager.subscribe(broadcastCindyMakeState);
  configureCindyMakeTaskManagement({
    isAlive: (id) => getMakerIfReady()?.isSessionAlive(id),
    isRunning: (id) => getMakerIfReady()?.getSession(id)?.isTurnRunning() ?? false,
    isWorkspaceBusy: (workingDir) => cindyMakeTestController.isUsingWorkspace(workingDir),
    setStatus: patchSessionMetaInDb,
    recycle: recycleSessionWorktreeForStatusChange,
  });
  configureCindyMakeTestRuntime(
    (id) => getMakerIfReady()?.getSession(id)?.isTurnRunning() ?? false,
    broadcastCindyMakeHistoryChanged,
  );
  configureCindyMakeEditingGuard((id) => cindyMakeTestController.isUsingSession(id));
  registerMakeRemoteResources((id) => getMakerIfReady()?.getSession(id)?.isTurnRunning() ?? false);
  configureMakeHistory(
    (id) => getMakerIfReady()?.getSession(id)?.isTurnRunning() ?? false,
    broadcastCindyMakeHistoryChanged,
  );
  ipcMain.handle('app:get-cindy-make-settings', (event) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return readCindyMakeSettings();
  });
  ipcMain.handle(
    'app:set-cindy-make-sync-latest-before-build',
    (event, enabled: unknown) => {
      assertTrustedAppRendererEvent(event);
      assertCindyMakeEnabled();
      if (typeof enabled !== 'boolean')
        throwIpcError('INVALID_PARAMS', 'Invalid Cindy Make setting');
      return writeCindyMakeSyncLatestBeforeBuild(enabled);
    },
  );
  ipcMain.handle('app:cindy-make-history', async (event, selected?: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    if (
      selected !== undefined &&
      (typeof selected !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(selected))
    )
      throwIpcError('INVALID_PARAMS', 'Invalid history selection');
    try {
      return await getCindyMakeHistory(selected as string | undefined);
    } catch (error) {
      const details = error as { name?: unknown; code?: unknown; message?: unknown };
      const message =
        typeof details.message === 'string'
          ? details.message
              .replace(/[A-Za-z]:[\\/][^\r\n]{0,240}|\\\\[^\r\n]{0,240}/g, '<path>')
              .slice(0, 240)
          : String(error).slice(0, 240);
      createLogger('cindy-make:history').warn('history read failed', {
        errorName: typeof details.name === 'string' ? details.name : undefined,
        errorCode: typeof details.code === 'string' ? details.code : undefined,
        errorMessage: message,
      });
      throwIpcError('PRECONDITION_FAILED', 'unavailable');
    }
  });
  ipcMain.handle(
    'app:cindy-make-history-action',
    async (event, runId: unknown, action: unknown) => {
      assertTrustedAppRendererEvent(event);
      assertCindyMakeEnabled();
      try {
        return await actCindyMakeHistory(runId, action);
      } catch (error) {
        const message = (error as { message?: unknown }).message;
        const reason =
          typeof message === 'string'
            ? /^\[PRECONDITION_FAILED\]\s*(busy|dirty|conflict|cleanupFailed|directoryBusy|unavailable|stopFailed)$/.exec(
                message,
              )?.[1]
            : undefined;
        throwIpcError('PRECONDITION_FAILED', reason ?? 'unavailable');
      }
    },
  );
  ipcMain.handle('app:cindy-make-history-build', async (event, selection: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    try {
      return await generateHistoryPersonalVersion(selection);
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'unavailable');
    }
  });
  onQuit('cindy-make-history', stopMakeHistoryBuild);
  ipcMain.handle('app:cindy-make-history-cancel-build', async (event, buildId: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    try {
      return await cancelHistoryPersonalVersion(buildId);
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'unavailable');
    }
  });
  ipcMain.handle('app:cindy-make-history-open-build', async (event) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    try {
      await openHistoryPersonalBuild();
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'unavailable');
    }
  });
  cindyMakeManager.setVersionSwitchingProbe(isCindyVersionSwitching);
  configureCindyVersions(
    () => cindyMakeTestController.hasActiveJobs() || cindyMakeManager.hasActiveWork(),
    () => cindyMakeManager.isPersonalBuildRunning(),
  );
  ipcMain.handle('app:cindy-versions-state', async (event) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    try {
      return await getCindyVersions();
    } catch {
      throwIpcError('PRECONDITION_FAILED', 'unavailable');
    }
  });
  ipcMain.handle('app:cindy-versions-action', async (event, action: unknown, id: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return actCindyVersion(action, id);
  });
  onQuit('cindy-make-tests', () => cindyMakeTestController.stopAllAndWait(), 'async');
  ipcMain.handle(
    'app:cindy-make-test',
    async (event, sessionId: unknown, completionId: unknown, action: unknown) => {
      assertTrustedAppRendererEvent(event);
      assertCindyMakeEnabled();
      return actCindyMakeTest(sessionId, completionId, action);
    },
  );
  cindyMakeManager.setProjectBusyProbe(
    (root) =>
      getMakerIfReady()
        ?.listActiveSessions()
        .some((session) => {
          return (
            session.isTurnRunning() &&
            root === makeSourceRoot(app.getPath('userData')) &&
            isCindyMakeManagedWorktreePath(app.getPath('userData'), session.workDir)
          );
        }) ?? false,
  );
  ipcMain.handle('app:get-cindy-make-state', async (event) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    refreshUpstreamMergeProjection();
    try {
      await restoreCindyMakeTaskState();
      for (const [runId, report] of Object.entries(cindyMakeManager.getState().tasks ?? {})) {
        if (report.task)
          cindyMakeManager.projectTaskSession(runId, {
            executing:
              getMakerIfReady()?.getSession(report.task.sessionId)?.isTurnRunning() ?? false,
          });
      }
      void refreshCindyMakeTaskIntegration();
    } catch {
      throwIpcError('INTERNAL', 'Could not restore Cindy Make preparation state');
    }
    return cindyMakeManager.getState();
  });
  ipcMain.handle(
    'app:manage-cindy-make-task',
    async (event, sessionId: unknown, action: unknown) => {
      assertTrustedAppRendererEvent(event);
      assertCindyMakeEnabled();
      await manageCindyMakeTask(sessionId, action).catch((error) => {
        if (error instanceof Error && error.message.startsWith('[')) throw error;
        throwIpcError('INTERNAL', 'cleanupFailed');
      });
    },
  );
  ipcMain.handle('app:cancel-cindy-make-source', async (event): Promise<{ success: boolean }> => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return { success: cancelCindySourcePreparation() };
  });

  ipcMain.handle('app:open-cindy-make-source-dir', async (event): Promise<{ success: boolean }> => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return openMakeSourceDirectory(app.getPath('userData'), {
      openPath: (directory) => shell.openPath(directory),
    });
  });

  ipcMain.handle('app:start-cindy-make-task', async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    return startCindyMakeTask(input, event.sender.id).catch((error) => {
      if (error instanceof Error && error.message.startsWith('[')) throw error;
      throwIpcError('INTERNAL', 'Could not start Cindy Make preparation');
    });
  });
  ipcMain.handle('app:cancel-cindy-make-task', async (event, runId: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    if (typeof runId !== 'string' || !CINDY_MAKE_RUN_ID_PATTERN.test(runId))
      throwIpcError('INVALID_PARAMS', 'Invalid Cindy Make run');
    return { success: cindyMakeManager.cancel(runId, event.sender.id) === 'cancelled' };
  });
  ipcMain.handle('app:prepare-cindy-make-workspace', async (event, runId: unknown) => {
    assertTrustedAppRendererEvent(event);
    assertCindyMakeEnabled();
    if (typeof runId !== 'string' || !CINDY_MAKE_RUN_ID_PATTERN.test(runId))
      throwIpcError('INVALID_PARAMS', 'Invalid Cindy Make run');
    const userData = app.getPath('userData');
    try {
      return await cindyMakeManager.withProject(makeSourceRoot(userData), async () => {
        const signal = AbortSignal.timeout(20 * 60_000);
        const env = await createMakeToolchainEnvironment(userData);
        const processEnvironment = await resolveMakeToolEnvironment(
          env,
          ['git', 'node', 'pnpm', 'python'],
          signal,
        );
        return prepareCindyMakeWorkspace(userData, runId, signal, { processEnvironment });
      });
    } catch {
      throwIpcError('INTERNAL', 'Cindy Make workspace preparation failed');
    }
  });

  ipcMain.handle(COPY_PNG_TO_CLIPBOARD_CHANNEL, (event, params) =>
    copyPngToClipboard(event, params, {
      assertTrustedSender: assertTrustedAppRendererEvent,
      decode: (bytes) => nativeImage.createFromBuffer(bytes),
      write: (data) => clipboard.write(data),
    }),
  );

  if (process.platform === 'win32') {
    ipcMain.handle(READ_IMAGE_FROM_CLIPBOARD_CHANNEL, (event, ...args) =>
      readImageFromClipboard(event, args, {
        assertTrustedSender: assertTrustedAppRendererEvent,
        isFocusedSender: ({ sender }) => isFocusedAppContentWindow(BrowserWindow.fromWebContents(sender)),
        readImage: () => clipboard.readImage(),
      }),
    );
  }

  ipcMain.handle(COPY_TEXT_TO_CLIPBOARD_CHANNEL, (event, params) =>
    copyTextToClipboard(event, params, {
      assertTrustedSender: assertTrustedAppRendererEvent,
      assertFocusedSender: (senderEvent) => {
        const win = BrowserWindow.fromWebContents(senderEvent.sender);
        if (!isFocusedAppContentWindow(win)) {
          throwIpcError('PERMISSION_DENIED', '此操作只能在 Cindy 主窗口聚焦时发起');
        }
      },
      write: (text) =>
        supportsHyprlandClipboard()
          ? writeLinuxClipboard({ text }, () => true, { checkLock: false })
          : clipboard.writeText(text),
      read: async () =>
        supportsHyprlandClipboard()
          ? (await readLinuxClipboardSnapshot(false, { checkLock: false })).content.text
          : clipboard.readText(),
    }),
  );

  async function chatFileRevealTarget(event: Electron.IpcMainInvokeEvent, input: unknown) {
    assertTrustedAppRendererEvent(event);
    const filePath = requireString(input, 'filePath');
    const generation = getActiveAppSession().generation;
    if (isAppSessionBoundaryPending()) return null;
    const target = await resolveChatFileForReveal(
      filePath, getChatFileRevealCacheRoots(getActiveAttachedClientData()?.profileDir), isPathAllowed,
    );
    return !isAppSessionBoundaryPending() && generation === getActiveAppSession().generation ? target : null;
  }

  ipcMain.handle('shell:can-reveal-chat-file', async (event, input: unknown) =>
    (await chatFileRevealTarget(event, input)) !== null,
  );

  ipcMain.handle(
    'shell:show-item-in-folder',
    async (
      event: Electron.IpcMainInvokeEvent,
      params: { url?: string; filePath?: string; chatFile?: boolean },
    ): Promise<{ success: boolean; error?: string }> => {
      if (params?.chatFile === true) {
        const target = await chatFileRevealTarget(event, params.filePath);
        if (!target) return { success: false };
        shell.showItemInFolder(target);
        return { success: true };
      }
      try {
        let absPath: string | null = null;
        let allowPercentFallback = false;
        if (params?.url?.startsWith('xdt-image://')) {
          try {
            absPath = imageCacheStore.resolveSafe(params.url).absPath;
          } catch (err) {
            return { success: false, error: err instanceof Error ? err.message : String(err) };
          }
        } else if (params?.url?.startsWith('xdt-video://')) {
          try {
            absPath = videoCacheStore.resolveSafe(params.url).absPath;
          } catch (err) {
            return { success: false, error: err instanceof Error ? err.message : String(err) };
          }
        } else if (params?.url?.startsWith('cindy-media://')) {
          try {
            absPath = cindyMediaBlobStore.resolveSafe(params.url).absPath;
          } catch (err) {
            return { success: false, error: err instanceof Error ? err.message : String(err) };
          }
        } else if (params?.filePath && path.isAbsolute(params.filePath)) {
          absPath = params.filePath;
          allowPercentFallback = true;
        }
        if (!absPath) {
          return { success: false, error: 'url 或 filePath 必须二选一' };
        }
        const resolved = resolveExistingLocalPathWithPercentFallback(path.normalize(absPath), {
          allowFallback: allowPercentFallback,
          isAllowed: isPathAllowed,
          exists: fs.existsSync,
        });
        if (!resolved.ok) {
          return { success: false, error: resolved.reason === 'denied' ? '不允许访问该路径' : '文件不存在' };
        }
        shell.showItemInFolder(resolved.absPath);
        return { success: true };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    'media:copy-to-clipboard',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: { url?: string; filePath?: string },
    ): Promise<{ success: boolean; error?: string }> => {
      try {
        let absPath: string | null = null;
        let allowPercentFallback = false;
        let kind: 'image' | 'video' | 'unknown' = 'unknown';
        if (params?.url?.startsWith('xdt-image://')) {
          try {
            absPath = imageCacheStore.resolveSafe(params.url).absPath;
            kind = 'image';
          } catch (err) {
            return { success: false, error: err instanceof Error ? err.message : String(err) };
          }
        } else if (params?.url?.startsWith('xdt-video://')) {
          try {
            absPath = videoCacheStore.resolveSafe(params.url).absPath;
            kind = 'video';
          } catch (err) {
            return { success: false, error: err instanceof Error ? err.message : String(err) };
          }
        } else if (params?.url?.startsWith('cindy-media://')) {
          try {
            const resolved = cindyMediaBlobStore.resolveSafe(params.url);
            absPath = resolved.absPath;
            kind = resolved.mimeType.startsWith('video/') ? 'video' : 'image';
          } catch (err) {
            return { success: false, error: err instanceof Error ? err.message : String(err) };
          }
        } else if (params?.filePath && path.isAbsolute(params.filePath)) {
          absPath = params.filePath;
          allowPercentFallback = true;
        }
        if (!absPath) {
          return { success: false, error: 'url 或 filePath 必须二选一' };
        }
        const resolved = resolveExistingLocalPathWithPercentFallback(path.normalize(absPath), {
          allowFallback: allowPercentFallback,
          isAllowed: isPathAllowed,
          exists: fs.existsSync,
        });
        if (!resolved.ok) {
          return { success: false, error: resolved.reason === 'denied' ? '不允许访问该路径' : '文件不存在' };
        }
        absPath = resolved.absPath;
        try {
          if (process.platform === 'win32') {
            await copyFileToClipboardWindows(absPath);
          } else if (process.platform === 'darwin') {
            await copyFileToClipboardMacOS(absPath);
          } else if (kind === 'image' || kind === 'unknown') {
            const image = nativeImage.createFromPath(absPath);
            if (image.isEmpty()) {
              return { success: false, error: '无法读取图片数据' };
            }
            clipboard.writeImage(image);
          } else {
            await copyFileToClipboardLinux(absPath);
          }
        } catch (err) {
          return {
            success: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        return { success: true };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  {
    const remoteImagesTmpDir = path.join(app.getPath('temp'), 'xdt-maker-remote-images');
    app.on('will-quit', () => {
      try {
        fs.rmSync(remoteImagesTmpDir, { recursive: true, force: true });
      } catch {
      }
    });

    registerLightboxMediaIpc({
      isPathAllowed,
      realpath: (absPath) => fs.promises.realpath(absPath),
      resolveImageCacheUrl: (url) =>
        url.startsWith('cindy-media://')
          ? cindyMediaBlobStore.resolveSafe(url)
          : url.startsWith('xdt-video://')
            ? videoCacheStore.resolveSafe(url)
            : imageCacheStore.resolveSafe(url),
      showSaveDialog: async (opts) => {
        const targetWin = getWindow() ?? BrowserWindow.getFocusedWindow();
        const result = targetWin
          ? await dialog.showSaveDialog(targetWin, opts)
          : await dialog.showSaveDialog(opts);
        return { canceled: result.canceled, filePath: result.filePath || undefined };
      },
      openPath: (absPath) => shell.openPath(absPath),
      fetchRemoteImage: fetchLightboxImage,
      fetchRemoteMediaImage: (url) => fetchRemoteMediaImageBytes(url),
      saveRemoteMedia: (source, destination) => saveMediaStream(source, destination, {
        fetchHttp: (url, signal) => net.fetch(url, { signal }),
        fetchRemote: (url, signal) => openRemoteMediaForSave(url, signal),
      }),
      getTempDir: () => {
        fs.mkdirSync(remoteImagesTmpDir, { recursive: true });
        return remoteImagesTmpDir;
      },
      fileExists: (absPath) => fs.existsSync(absPath),
      statSize: async (absPath) => (await fs.promises.stat(absPath)).size,
      statSource: (absPath) => fs.promises.stat(absPath, { bigint: true }),
      openSource: openNoFollowLocalSaveSource,
      copyFile: (src, dest) => fs.promises.copyFile(src, dest),
      writeFile: (dest, data) => fs.promises.writeFile(dest, data),
      readFile: (absPath) => fs.promises.readFile(absPath),
      getDownloadsDir: () => app.getPath('downloads'),
      now: () => Date.now(),
    });

  }

  ipcMain.handle('file:system-preview', (event, filePath: unknown) => {
    assertTrustedAppRendererEvent(event);
    return openSystemPreview(BrowserWindow.fromWebContents(event.sender), filePath);
  });

  ipcMain.handle(
    'file:thumbnail',
    async (
      event: Electron.IpcMainInvokeEvent,
      params: { path: string; size: number; revalidate?: boolean },
    ) => {
      assertTrustedAppRendererEvent(event);
      return readFileThumbnail(params);
    },
  );

  ipcMain.handle(
    'image-cache:from-path',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: { sessionId: string; sourcePath: string; originalName: string },
    ): Promise<{ url: string; filename: string }> => {
      return cindyChatAttachments.ingestChatImageFromPath({
        sourcePath: params.sourcePath,
        originalName: params.originalName,
      });
    },
  );

  ipcMain.handle(
    'image-cache:from-buffer',
    async (
      _event: Electron.IpcMainInvokeEvent,
      params: {
        sessionId: string;
        buffer: Uint8Array;
        mimeType: string;
        suggestedName?: string;
      },
    ): Promise<{ url: string; filename: string }> => {
      return cindyChatAttachments.ingestChatImageBuffer({
        buffer: params.buffer,
        mimeType: params.mimeType,
      });
    },
  );

  ipcMain.handle('worktree-recycle:list', async (event) => {
    assertTrustedAppRendererEvent(event);
    return listWorktreeRecycleStatus();
  });
  ipcMain.handle('worktree-recycle:control', async (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    await controlWorktreeRecycle(input);
    broadcastWorktreeChanged('');
  });

  {
    const fixedDirectoryIpcLog = createLogger('fixed-directory-ipc');
    const runFixedDirectoryIpcAction = async <T>(
      actionName: string,
      action: () => Promise<T>,
    ): Promise<T> => {
      try {
        return await action();
      } catch (error) {
        if (isIpcError(error)) throw error;
        fixedDirectoryIpcLog.warn('fixed directory IPC action failed', {
          action: actionName,
          error: error instanceof Error ? error.message : String(error),
        });
        throwIpcError('INTERNAL', 'fixed cache directory action failed');
      }
    };
    const openFixedDirectory = (
      rootDir: string,
      canOpen: () => boolean = () => true,
    ): Promise<boolean> =>
      openOrCreateFixedDirectory(rootDir, {
        canOpen,
        openPath: (filePath) => shell.openPath(filePath),
      });
    const clearFixedDirectory = async (
      rootDir: string,
      canClear: () => boolean = () => true,
    ): Promise<void> => {
      if (!canClear()) throw new Error('fixed directory owner changed before cleanup');
      await fs.promises.rm(rootDir, { recursive: true, force: true });
    };
    const confirmFixedDirectoryClear = async (
      event: Electron.IpcMainInvokeEvent,
      labels: { title: string; message: string; confirmButton: string },
    ): Promise<boolean> => {
      const ownerWindow = BrowserWindow.fromWebContents(event.sender);
      if (!ownerWindow || ownerWindow.isDestroyed()) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'fixed directory cleanup requires a live owner window',
        );
      }
      const confirmed = await confirmInWindow(ownerWindow, {
        title: labels.title,
        message: labels.message,
        confirmText: labels.confirmButton,
        cancelText: t('settings.about.storage.cancelButton'),
        confirmVariant: 'destructive',
      });
      return confirmed && !ownerWindow.isDestroyed() && !event.sender.isDestroyed();
    };
    const captureActiveChatAttachmentRoot = () => {
      const ownerScopeKey = activeOwnerScopeKey();
      const ownerId = getActiveAppSession().dataOwnerId;
      if (!ownerId || isAppSessionBoundaryPending()) {
        throwIpcError(
          'PRECONDITION_FAILED',
          'chat attachment directory requires a stable data owner',
        );
      }
      return {
        rootDir: getChatAttachmentOwnerCacheRoot(ownerId),
        isCurrentOwner: () =>
          activeOwnerScopeKey() === ownerScopeKey && !isAppSessionBoundaryPending(),
      };
    };
    const withActiveChatAttachmentRoot = async <T>(
      action: (rootDir: string, isCurrentOwner: () => boolean) => Promise<T>,
      options: { allowOwnerChangeAfterAction?: boolean } = {},
    ): Promise<T> => {
      const { rootDir, isCurrentOwner } = captureActiveChatAttachmentRoot();
      const result = await action(rootDir, isCurrentOwner);
      if (!options.allowOwnerChangeAfterAction && !isCurrentOwner()) {
        throwIpcError('PRECONDITION_FAILED', 'chat attachment directory owner changed');
      }
      return result;
    };

    ipcMain.on('cindy-media:report-draft-urls', (event, urls: string[]) => {
      registerWindowDraftUrls(event.sender, urls, event.senderFrame);
    });

    const storageHandlers = createStorageIpcHandlers({
      clearRemoteMediaMemory: clearLocalEntries,
      getQueueScanTexts: collectAgentInputQueueScanTexts,
      loadSnapshotPayloads: loadAllQueueSnapshotPayloads,
      getRegisteredDraftUrls: () => [
        ...new Set([...getAllRegisteredDraftUrls(), ...getDesktopProtectedComposerMediaUrlsSync()]),
      ],
      draftRevision: draftProtectionRevision,
      openLegacyImagesDir: () => openFixedDirectory(imageCacheStore.getCacheRoot()),
      clearLegacyImagesDir: () => clearFixedDirectory(imageCacheStore.getCacheRoot()),
      getLegacyImagesDirStats: () => getFixedDirectoryStats(imageCacheStore.getCacheRoot()),
      openChatAttachmentsDir: () =>
        withActiveChatAttachmentRoot((rootDir, isCurrentOwner) =>
          openFixedDirectory(rootDir, isCurrentOwner),
        ),
      clearChatAttachmentsDir: () =>
        withActiveChatAttachmentRoot(
          (rootDir, isCurrentOwner) => clearFixedDirectory(rootDir, isCurrentOwner),
          { allowOwnerChangeAfterAction: true },
        ),
      getChatAttachmentsDirStats: () =>
        !getActiveAppSession().dataOwnerId || isAppSessionBoundaryPending()
          ? Promise.resolve({ bytes: 0, fileCount: 0 })
          : withActiveChatAttachmentRoot((rootDir) => getFixedDirectoryStats(rootDir)),
    });
    registerLocalAgentConfirmationIpc(() => mainWindowRef, {
      focusWindow: focusAppWindow,
      ensureWindow: () => {
        if (!startupWindowCreationAllowed || isQuitting) return null;
        if (!mainWindowRef || mainWindowRef.isDestroyed()) createWindow();
        return mainWindowRef;
      },
    });
    ipcMain.handle('local-agent:connections', (event) => {
      assertTrustedAppRendererEvent(event);
      return localAgentConnections(() => assertTrustedAppRendererEvent(event));
    });
    ipcMain.handle('local-agent:set-create-visible-sessions', (event, connectionId: unknown, enabled: unknown) => {
      assertTrustedAppRendererEvent(event);
      return setLocalAgentCreateVisibleSessions(connectionId, enabled, () => assertTrustedAppRendererEvent(event));
    });
    ipcMain.handle('local-agent:developer-connection', (event) => {
      assertTrustedAppRendererEvent(event);
      return localAgentDeveloperConnection(() => assertTrustedAppRendererEvent(event));
    });
    ipcMain.handle('local-agent:revoke', (event, connectionId?: unknown) => {
      assertTrustedAppRendererEvent(event);
      return revokeLocalAgentConnections(connectionId, () => assertTrustedAppRendererEvent(event));
    });
    ipcMain.handle('cindy-media:storage-stats', (event) => {
      assertTrustedAppRendererEvent(event);
      return storageHandlers.stats();
    });
    registerCloudDomainCall('cindy-media:storage-stats', () => storageHandlers.stats());
    ipcMain.handle('cindy-media:storage-scan', (event, params: { draftUrls: string[]; scope?: 'remote-media' }) => {
      assertTrustedAppRendererEvent(event);
      return storageHandlers.scan(params);
    });
    ipcMain.handle(
      'cindy-media:storage-cleanup',
      (
        event,
        params: {
          draftUrls: string[];
          scope?: 'remote-media';
          zeroRefHashes: string[];
          evictCacheHashes: string[];
          deadDirNames: string[];
          cleanTmpFiles: boolean;
        },
      ) => {
        assertTrustedAppRendererEvent(event);
        return storageHandlers.cleanup(params);
      },
    );
    ipcMain.handle('cindy-media:storage-reconcile', () => storageHandlers.reconcile());
    ipcMain.handle('cindy-media:legacy-images-open-dir', (event) => {
      assertTrustedAppRendererEvent(event);
      return storageHandlers.openLegacyImagesDir();
    });
    ipcMain.handle('cindy-media:legacy-images-clear', (event) =>
      runFixedDirectoryIpcAction('legacy-images-clear', async () => {
        assertTrustedAppRendererEvent(event);
        return clearLegacyImagesFromWindow(hostClientMode, () => confirmFixedDirectoryClear(event, {
          title: t('settings.about.storage.legacyImagesClearConfirmTitle'),
          message: t('settings.about.storage.legacyImagesClearConfirmDescription'),
          confirmButton: t('settings.about.storage.legacyImagesClearConfirmButton'),
        }), () => storageHandlers.clearLegacyImagesDir());
      }),
    );
    ipcMain.handle('cindy-media:chat-attachments-open-dir', (event) => {
      assertTrustedAppRendererEvent(event);
      return storageHandlers.openChatAttachmentsDir();
    });
    ipcMain.handle('cindy-media:chat-attachments-clear', (event) =>
      runFixedDirectoryIpcAction('chat-attachments-clear', async () => {
        assertTrustedAppRendererEvent(event);
        const ownerScope = captureActiveChatAttachmentRoot();
        const confirmed = await confirmFixedDirectoryClear(event, {
          title: t('settings.about.storage.chatAttachmentsClearConfirmTitle'),
          message: t('settings.about.storage.chatAttachmentsClearConfirmDescription'),
          confirmButton: t('settings.about.storage.chatAttachmentsClearConfirmButton'),
        });
        if (!confirmed) return { cleared: false };
        if (!ownerScope.isCurrentOwner()) {
          throwIpcError(
            'PRECONDITION_FAILED',
            'chat attachment directory owner changed before cleanup',
          );
        }
        await storageHandlers.clearChatAttachmentsDir();
        return { cleared: true };
      }),
    );

    const dialogueWorkspaceHandlers = createDialogueWorkspaceHandlers({
      captureScope: () => {
        if (!getActiveAppSession().dataOwnerId || isAppSessionBoundaryPending()) {
          throwIpcError('PRECONDITION_FAILED', 'dialogue workspace requires an active owner');
        }
        return activeOwnerScopeKey();
      },
      isScopeCurrent: (scope) => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope,
      read: readDialogueWorkspaceSettings,
      write: writeDialogueWorkspaceDirectory,
      chooseDirectory: () => chooseOwnerLocation('dialogue-workspace:choose', BrowserWindow.getFocusedWindow() ?? mainWindowRef),
      resolveDirectory: (selected) =>
        customDialogueWorkspaceRoot(selected, path.basename(ownerScopedUserDataPath())),
      checkWritable: checkDialogueDirectoryWritable,
      openDirectory: (directory) => shell.openPath(directory),
    });
    for (const action of ['get', 'choose', 'reset', 'open'] as const) {
      if (hostClientMode && action !== 'open') continue;
      ipcMain.handle('dialogue-workspace:' + action, async (event) => {
        assertTrustedAppRendererEvent(event);
        try {
          return await dialogueWorkspaceHandlers[action]();
        } catch (error) {
          if (isIpcError(error)) throw error;
          dbClientLog.warn('dialogue workspace settings request failed', { action });
          throwIpcError('INTERNAL', 'dialogue workspace settings request failed');
        }
      });
    }

    const buddyWorkspaceHandlers = createDialogueWorkspaceHandlers({
      captureScope: () => {
        if (!getActiveAppSession().dataOwnerId || isAppSessionBoundaryPending()) {
          throwIpcError('PRECONDITION_FAILED', 'buddy workspace requires an active owner');
        }
        return activeOwnerScopeKey();
      },
      isScopeCurrent: (scope) => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope,
      read: readBuddyWorkspaceSettings,
      write: writeBuddyWorkspaceDirectory,
      chooseDirectory: () => chooseOwnerLocation('buddy-workspace:choose', BrowserWindow.getFocusedWindow() ?? mainWindowRef),
      resolveDirectory: (selected) =>
        customBuddyWorkspaceRoot(selected, path.basename(ownerScopedUserDataPath())),
      checkWritable: (directory) =>
        checkBuddyWorkspaceDirectoryWritable(ownerScopedUserDataPath(), directory),
      openDirectory: (directory) => shell.openPath(directory),
    });
    for (const action of ['get', 'choose', 'reset', 'open'] as const) {
      if (hostClientMode && action !== 'open') continue;
      ipcMain.handle('buddy-workspace:' + action, async (event) => {
        assertTrustedAppRendererEvent(event);
        try {
          return await buddyWorkspaceHandlers[action]();
        } catch (error) {
          if (isIpcError(error)) throw error;
          dbClientLog.warn('buddy workspace settings request failed', { action });
          throwIpcError('INTERNAL', 'buddy workspace settings request failed');
        }
      });
    }

    const chooseProjectsFolder = () => chooseOwnerLocation('projects-root:choose', BrowserWindow.getFocusedWindow() ?? mainWindowRef);
    const projectsRootHandlers = createProjectsRootSettingsHandlers({ chooseDirectory: chooseProjectsFolder });
    for (const action of ['get', 'choose', 'reset'] as const) {
      if (hostClientMode) continue;
      ipcMain.handle('projects-root:' + action, async (event) => {
        assertTrustedAppRendererEvent(event);
        try {
          return await projectsRootHandlers[action]();
        } catch (error) {
          if (isIpcError(error)) throw error;
          dbClientLog.warn('projects root settings request failed', { action });
          throwIpcError('INTERNAL', 'projects root settings request failed');
        }
      });
    }
    const taskExportDirectoryHandlers = createTaskExportDirectoryHandlers({
      chooseDirectory: async () => {
        const options: Electron.OpenDialogOptions = {
          title: t('settings.about.storage.taskExportDirectoryChoose'),
          properties: ['openDirectory', 'createDirectory'],
        };
        const ownerWindow = BrowserWindow.getFocusedWindow() ?? mainWindowRef;
        const result =
          ownerWindow && !ownerWindow.isDestroyed()
            ? await dialog.showOpenDialog(ownerWindow, options)
            : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
    });
    for (const action of ['get', 'choose', 'reset'] as const) {
      ipcMain.handle('task-export-directory:' + action, async (event) => {
        assertTrustedAppRendererEvent(event);
        try {
          if (action === 'reset') return await taskExportDirectoryHandlers.reset(captureWindowAction(event));
          return await taskExportDirectoryHandlers[action]();
        } catch (error) {
          if (isIpcError(error)) throw error;
          dbClientLog.warn('task export directory settings request failed', { action });
          throwIpcError('INTERNAL', 'task export directory settings request failed');
        }
      });
    }
    const projectFromTaskHandlers = createLocalProjectFromTaskHandlers({
      isSessionBusy: (id) => isSessionInTurn(id) || isSessionTurnPendingCompletion(id),
      chooseDirectory: chooseProjectsFolder,
    });
    async function runProjectFromTask(event: Electron.IpcMainInvokeEvent, action: 'prepare' | 'chooseParent' | 'create', input: unknown) {
      if (action === 'prepare') return await projectFromTaskHandlers.prepare(input);
      const scope = captureWindowAction(event);
      if (action === 'chooseParent') {
        const origin = hostClientMode && event.senderFrame === event.sender.mainFrame && isTrustedAppRendererEvent(event)
          ? capturePickerDocument?.(event.sender) : undefined;
        const owner = origin && projectWindowOwnerStamp();
        const selected = await projectFromTaskHandlers.chooseParentForDocument(scope);
        if (selected && origin && owner?.dataOwnerId) {
          const root = await captureProjectRoot(selected).catch(() => null);
          if (root && !origin.signal.aborted && matchesHostIpcOwnerStamp(owner, projectWindowOwnerStamp())) {
            taskProjectPicks.set(origin.signal, { owner, root });
          }
        }
        return selected;
      }
      return await projectFromTaskHandlers.create(input, hostClientMode ? async directory => {
        scope.assertCurrent();
        if (!hostManagementIpcProxy) throwIpcError('PRECONDITION_FAILED', 'Host client is unavailable');
        await hostManagementIpcProxy.invoke(findHostIpcEntry('projects-root:choose')!, [directory], scope);
      } : undefined, scope);
    }
    for (const action of ['prepare', 'chooseParent', 'create'] as const) {
      ipcMain.handle('create-project-from-task:' + action, async (event, input: unknown) => {
        assertTrustedAppRendererEvent(event);
        try {
          return await runProjectFromTask(event, action, input);
        } catch (error) {
          if (isIpcError(error)) throw error;
          dbClientLog.warn('create project from task failed', {
            action,
            code: (error as NodeJS.ErrnoException)?.code,
          });
          throwIpcError('INTERNAL', 'create project from task failed');
        }
      });
    }

    const localDbMaintenanceHandlers = createDbMaintenanceCommands({
      captureOwner: () => {
        const ownerId = getActiveAppSession().dataOwnerId;
        if (!ownerId || isAppSessionBoundaryPending()) return null;
        return { ownerId, scopeKey: activeOwnerScopeKey() };
      },
      isOwnerCurrent: ({ ownerId, scopeKey }) =>
        !isAppSessionBoundaryPending() &&
        getActiveAppSession().dataOwnerId === ownerId &&
        activeOwnerScopeKey() === scopeKey,
      getDbClient,
      scanDatabase: (input, reportCorruption) => runDbSlimmingScanInWorker(input, reportCorruption),
      getDbClientOwnerId: getCurrentDbClientUserId,
      getCurrentDbPath: () => {
        const ownerId = getActiveAppSession().dataOwnerId;
        return ownerId ? getDbPathForUser(ownerId) : null;
      },
      getUserDataDir: () => app.getPath('userData'),
      canSchedule: () => process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1',
      selectBackupDirectory: async () => {
        const options = {
          title: t('settings.about.storage.dbSlimmingBackupDirectoryDialogTitle'),
          properties: ['openDirectory', 'createDirectory'] as Array<
            'openDirectory' | 'createDirectory'
          >,
        };
        const ownerWindow = BrowserWindow.getFocusedWindow() ?? mainWindowRef;
        const result =
          ownerWindow && !ownerWindow.isDestroyed()
            ? await dialog.showOpenDialog(ownerWindow, options)
            : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      confirmActiveTaskCleanup: async ({ backupEnabled }) => {
        const activeTaskWarning = t(
          'settings.about.storage.dbSlimmingIncludeActiveConfirmDescription',
        );
        const detail = backupEnabled
          ? activeTaskWarning
          : `${activeTaskWarning}\n\n${t(
              'settings.about.storage.dbSlimmingConfirmDescriptionWithoutBackup',
            )}`;
        const title = t('settings.about.storage.dbSlimmingIncludeActiveConfirmTitle');
        const focused = BrowserWindow.getFocusedWindow();
        const ownerWindow = isMainConfirmationHostWindow(focused) ? focused : mainWindowRef;
        return await confirmInWindow(ownerWindow, {
          title,
          message: title,
          detail,
          confirmText: t('settings.about.storage.dbSlimmingRestartButton'),
          cancelText: t('settings.about.storage.cancelButton'),
          confirmVariant: 'destructive',
        });
      },
      confirmWithoutBackup: async () => {
        const title = t('settings.about.storage.dbSlimmingConfirmTitle');
        const focused = BrowserWindow.getFocusedWindow();
        const ownerWindow = isMainConfirmationHostWindow(focused) ? focused : mainWindowRef;
        return await confirmInWindow(ownerWindow, {
          title,
          message: title,
          detail: t('settings.about.storage.dbSlimmingConfirmDescriptionWithoutBackup'),
          confirmText: t('settings.about.storage.dbSlimmingRestartButton'),
          cancelText: t('settings.about.storage.cancelButton'),
          confirmVariant: 'destructive',
        });
      },
      revealFile: async (filePath) => {
        try {
          if (!(await fs.promises.stat(filePath)).isFile()) return false;
        } catch {
          return false;
        }
        shell.showItemInFolder(path.normalize(filePath));
        return true;
      },
      relaunch: (requestId) => {
        dbClientLog.info('database slimming relaunch requested');
        if (app.isPackaged) {
          app.relaunch({ args: process.argv.slice(1) });
        } else {
          const delegated = writeDbSlimmingDevRelaunchSignal(requestId);
          dbClientLog.info('database slimming dev relaunch delegated to desktop dev runner', {
            delegated,
          });
        }
        app.quit();
      },
    });
    const invokeLocalDbMaintenanceIpc = async <T>(
      action: string,
      operation: () => T | Promise<T>,
    ): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        if (isIpcError(error)) throw error;
        dbClientLog.error('database slimming IPC failed', {
          action,
          error: error instanceof Error ? error.message : String(error),
        });
        throwIpcError('INTERNAL', 'database maintenance request failed');
      }
    };
    ipcMain.handle('local-db:maintenance:scan', (event, input) => {
      assertTrustedAppRendererEvent(event);
      return invokeLocalDbMaintenanceIpc('scan', () => localDbMaintenanceHandlers.scan(input));
    });
    ipcMain.handle('local-db:maintenance:choose-backup-directory', (event) => {
      assertTrustedAppRendererEvent(event);
      return invokeLocalDbMaintenanceIpc('choose-backup-directory', () =>
        localDbMaintenanceHandlers.chooseBackupDirectory(),
      );
    });
    ipcMain.handle('local-db:maintenance:schedule', (event, input) => {
      assertTrustedAppRendererEvent(event);
      return invokeLocalDbMaintenanceIpc('schedule', () =>
        localDbMaintenanceHandlers.schedule(input),
      );
    });
    ipcMain.handle('local-db:maintenance:last-result', (event) => {
      assertTrustedAppRendererEvent(event);
      return invokeLocalDbMaintenanceIpc('last-result', () =>
        localDbMaintenanceHandlers.getLastResult(),
      );
    });
    ipcMain.handle('local-db:maintenance:open-last-backup-directory', (event) => {
      assertTrustedAppRendererEvent(event);
      return invokeLocalDbMaintenanceIpc('open-last-backup-directory', () =>
        localDbMaintenanceHandlers.openLastBackupDirectory(),
      );
    });
    ipcMain.handle('local-db:maintenance:cancel-startup', (event) => {
      assertTrustedAppRendererEvent(event);
      return localDbMaintenanceHandlers.cancelStartup();
    });
    const migrationDelegation = hostDelegation();
    if (migrationDelegation) dbSlimmingStartupWindow = registerDbSlimmingStartupWindow(ipcMain,
      { ...migrationDelegation, confirmedInstance: () => confirmedMigrationClient?.()?.instanceId, attachmentSignal: () => migrationAttachment.signal,
        waitForAttachment: signal => once(migrationConfirmations, 'confirmed', { signal }) }, () => mainWindowRef,
      readDelegatedWorkspaceMigrationScope, assertTrustedAppRendererEvent);
    else {
      ipcMain.handle('local-db:maintenance:startup-progress', (event) => {
        assertTrustedAppRendererEvent(event);
        return getDbSlimmingStartupProgress();
      });
      subscribeDbSlimmingStartupProgress((progress) => {
        const target = mainWindowRef;
        if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
        target.webContents.send(DB_SLIMMING_STARTUP_PROGRESS_CHANGED_CHANNEL, progress);
      });
    }
    if (migrationDelegation) registerMigrationWindow(ipcMain,
      { ...migrationDelegation, confirmedInstance: () => confirmedMigrationClient?.()?.instanceId, attachmentSignal: () => migrationAttachment.signal,
        waitForAttachment: signal => once(migrationConfirmations, 'confirmed', { signal }) }, () => mainWindowRef,
      readDelegatedMigrationScope, assertTrustedAppRendererEvent);
    else ipcMain.handle('local-db:migration:startup-progress', (event) => {
      assertTrustedAppRendererEvent(event);
      return getDbMigrationStartupProgress();
    });
    subscribeDbMigrationStartupProgress((progress) => {
      const target = mainWindowRef;
      if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
      target.webContents.send(DB_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL, progress);
    });

    const workspaceMigrationHandlers = createWorkspaceMigrationCommands({
      captureOwner: () => {
        const ownerId = getActiveAppSession().dataOwnerId;
        if (!ownerId || isAppSessionBoundaryPending()) return null;
        return {
          ownerId,
          scopeKey: activeOwnerScopeKey(),
          ownerRoot: ownerScopedUserDataPath(),
        };
      },
      isOwnerCurrent: ({ ownerId, scopeKey }) =>
        !isAppSessionBoundaryPending() &&
        getActiveAppSession().dataOwnerId === ownerId &&
        activeOwnerScopeKey() === scopeKey,
      canSchedule: () => process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1',
      assertLocalBuddy: async (botId) => {
        const db = getDbClient();
        const [profile] = await db.drizzle
          .select({ status: botProfiles.status })
          .from(botProfiles)
          .where(eq(botProfiles.id, botId))
          .limit(1);
        if (!profile || profile.status === 'deleting') {
          throwIpcError('NOT_FOUND', 'BUDDY_NOT_FOUND');
        }
        if (isCompanionShadowed(botId) || !companionHomes.isHomeHere(botId)) {
          throwIpcError('PRECONDITION_FAILED', 'BUDDY_WORKSPACE_IS_ON_ANOTHER_COMPUTER');
        }
      },
      selectTargetParentDirectory: async () => {
        const options = {
          title: t('bots.homeFolder.workspaceLocation.chooseDialogTitle'),
          properties: ['openDirectory', 'createDirectory'] as Array<
            'openDirectory' | 'createDirectory'
          >,
        };
        const ownerWindow = BrowserWindow.getFocusedWindow() ?? mainWindowRef;
        const result =
          ownerWindow && !ownerWindow.isDestroyed()
            ? await dialog.showOpenDialog(ownerWindow, options)
            : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      relaunch: (botId) => {
        dbClientLog.info('buddy workspace migration relaunch requested', { botId });
        if (app.isPackaged) {
          app.relaunch({ args: process.argv.slice(1) });
        } else {
          writeDbSlimmingDevRelaunchSignal(`workspace-migration:${botId}`);
        }
        app.quit();
      },
    });
    const invokeWorkspaceMigrationIpc = async <T>(
      action: string,
      operation: () => T | Promise<T>,
    ): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        if (isIpcError(error)) throw error;
        dbClientLog.error('workspace migration IPC failed', {
          action,
          error: error instanceof Error ? error.message : String(error),
        });
        throwIpcError(
          'INTERNAL',
          error instanceof Error ? error.message : 'workspace migration request failed',
        );
      }
    };
    ipcMain.handle('local-db:bots:workspace-migration:status', (event, botId) => {
      assertTrustedAppRendererEvent(event);
      return invokeWorkspaceMigrationIpc('status', () =>
        workspaceMigrationHandlers.getStatus(botId),
      );
    });
    registerAttachedMaintenancePickerGuard(ipcMain, {
      hostAttached: hostClientMode,
      assertTrustedSender: assertTrustedAppRendererEvent,
      handlers: {
        chooseWorkspaceMigrationTarget: (botId, useDefault) =>
          invokeWorkspaceMigrationIpc('choose-target', () =>
            workspaceMigrationHandlers.chooseTarget(botId as string, useDefault as boolean | undefined),
          ),
      },
    });
    registerAttachedMaintenanceWriteGuard(ipcMain, {
      hostAttached: hostClientMode,
      assertTrustedSender: assertTrustedAppRendererEvent,
      handlers: {
        scheduleWorkspaceMigration: (input) =>
          invokeWorkspaceMigrationIpc('schedule', () =>
            workspaceMigrationHandlers.schedule(input as Parameters<typeof workspaceMigrationHandlers.schedule>[0]),
          ),
        restartWorkspaceMigration: (botId) =>
          invokeWorkspaceMigrationIpc('restart', () =>
            workspaceMigrationHandlers.restartForPending(botId as string),
          ),
      },
    });
    ipcMain.handle('local-db:bots:workspace-migration:cancel', (event, botId) => {
      assertTrustedAppRendererEvent(event);
      return invokeWorkspaceMigrationIpc('cancel', () =>
        workspaceMigrationHandlers.cancel(botId),
      );
    });
    if (migrationDelegation) registerWorkspaceMigrationWindow(ipcMain,
      { ...migrationDelegation, confirmedInstance: () => confirmedMigrationClient?.()?.instanceId, attachmentSignal: () => migrationAttachment.signal,
        waitForAttachment: signal => once(migrationConfirmations, 'confirmed', { signal }) }, () => mainWindowRef,
      readDelegatedWorkspaceMigrationScope, assertTrustedAppRendererEvent);
    else {
      ipcMain.handle('local-db:bots:workspace-migration:startup-progress', (event) => {
        assertTrustedAppRendererEvent(event);
        return workspaceMigrationHandlers.startupProgress();
      });
      subscribeWorkspaceMigrationStartupProgress(() => {
        const target = mainWindowRef;
        if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return;
        target.webContents.send(WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL, workspaceMigrationHandlers.startupProgress());
      });
    }
  }

  ipcMain.handle('image-cache:preview-size', async (event, params: { url: string }) => {
    assertTrustedAppRendererEvent(event);
    requireString(params?.url, 'url');
    return readPreviewSize(params, resolveBusinessUserDataDir(app.getPath('userData')));
  });

  ipcMain.handle(
    'image-cache:read-base64',
    async (
      event: Electron.IpcMainInvokeEvent,
      params: { url: string },
    ): Promise<{ base64: string; mimeType: string }> => {
      assertTrustedAppRendererEvent(event);
      return readCachedImage(params, resolveBusinessUserDataDir(app.getPath('userData')));
    },
  );

  ipcMain.handle(
    'image-cache:cleanup-session',
    async (_event: Electron.IpcMainInvokeEvent, sessionId: string): Promise<void> => {
      await imageCacheStore.removeSession(sessionId);
    },
  );

  ipcMain.handle(
    'image-cache:cleanup-files',
    async (_event: Electron.IpcMainInvokeEvent, urls: string[]): Promise<void> => {
      if (!Array.isArray(urls)) return;
      const cleanupLog = createLogger('image-cache');
      for (const url of urls) {
        if (typeof url === 'string' && url.startsWith('cindy-media://')) continue;
        try {
          await imageCacheStore.removeFile(url);
        } catch (err) {
          cleanupLog.warn('cleanup file failed', {
            url,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
  );
};

function parseSmokeArgs(): {
  enabled: boolean;
  userId: string;
  pluginStorage: boolean;
  resultFile: string | null;
} {
  const resultFile = !app.isPackaged
    ? process.env.XDT_PLUGIN_STORAGE_SMOKE_RESULT_FILE?.trim() || null
    : null;
  const enabled = process.argv.includes('--smoke-test') || resultFile !== null;
  const userFlag = process.argv.find((a) => a.startsWith('--smoke-user='));
  const userId = userFlag ? userFlag.slice('--smoke-user='.length) : '__smoke_test__';
  return {
    enabled,
    userId,
    pluginStorage: process.argv.includes('--smoke-plugin-storage') || resultFile !== null,
    resultFile,
  };
}

async function runSmokeTest(
  userId: string,
  pluginStorage: boolean,
  resultFile: string | null,
): Promise<void> {
  try {
    const result = await localDbEnsureReady(userId);
    if (!result.ready) {
      process.stderr.write(
        `${JSON.stringify({ ok: false, error: `ensureReady failed: ${result.error.code} ${result.error.message}` })}\n`,
      );
      localDbCloseDb();
      app.exit(1);
      return;
    }
    const db = localDbGetRawDb();
    const schemaRow = db
      .prepare(`SELECT value FROM migration_meta WHERE key='schema_version'`)
      .get() as { value: string } | undefined;
    const schemaVersion = schemaRow ? parseInt(schemaRow.value, 10) : -1;
    const sessionsCount = (db.prepare('SELECT COUNT(*) AS c FROM sessions').get() as { c: number })
      .c;
    const messagesCount = (db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number })
      .c;
    const metaCount = (
      db.prepare('SELECT COUNT(*) AS c FROM migration_meta').get() as { c: number }
    ).c;
    const pluginStorageResult = pluginStorage ? await runPluginStorageSmoke(userId) : undefined;
    const payload = {
      ok: true,
      schema_version: schemaVersion,
      tables: {
        sessions: sessionsCount,
        messages: messagesCount,
        migration_meta: metaCount,
      },
      ...(pluginStorageResult ? { plugin_storage: pluginStorageResult } : {}),
    };
    const serialized = `${JSON.stringify(payload)}\n`;
    if (resultFile) fs.writeFileSync(resultFile, serialized, { mode: 0o600 });
    process.stdout.write(serialized);
    localDbCloseDb();
    app.quit();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    try {
      localDbCloseDb();
    } catch {
    }
    app.exit(1);
  }
}

const WINDOWS_APP_USER_MODEL_ID = CURRENT_APP_ID;

function cleanupLegacyDevShortcut(): Promise<void> {
  const aumidLog = createLogger('aumid');
  return cleanupLegacyDevShortcutOnce({
    platform: process.platform,
    appData: process.env.APPDATA,
    userDataDir: app.getPath('userData'),
    isPackaged: app.isPackaged,
    onInfo: (message) => aumidLog.info(message),
    onWarn: (message) => aumidLog.warn(message),
  }).then(() => undefined);
}

async function initializeReadyDesktop(): Promise<void> {
  const smoke = parseSmokeArgs();
  if (smoke.enabled) {
    await runSmokeTest(smoke.userId, smoke.pluginStorage, smoke.resultFile);
    return;
  }

  void appDisplayVersionCache.prewarm();

  const sleepAwareLog = createLogger('sleep-aware');
  const sleepAwareMode = resolveSleepAwareMode(process.platform, process.env.XDT_SLEEP_AWARE_MODE);
  sleepAwareLog.info('mode configured', { mode: sleepAwareMode });
  const stopSleepAware = installSleepAware({
    platform: process.platform,
    mode: sleepAwareMode,
    subscribe: (event, listener) => onPowerMonitorEvent(event, listener),
    now: Date.now,
    getSystemIdleTime: () => powerMonitor.getSystemIdleTime(),
    isScreenLocked: () => powerMonitor.getSystemIdleState(1) === 'locked',
    startSampling(listener, intervalMs) {
      const timer = setInterval(listener, intervalMs);
      timer.unref();
      return () => clearInterval(timer);
    },
    log: (message, fields) => sleepAwareLog.info(message, fields),
  });
  const stopSleepWake = subscribeSleepState(state => {
    if (state === 'asleep') notifyNetworkRecoverySleepHeld();
    if (state === 'awake' && sleepAwareMode === 'enforce') {
      notifyNetworkRecoveryConnectivityChange('system-resume');
      notifyGoalConnectivityRecovered();
    }
  });
  const stopRemoteWake = REMOTE_AGENT_WAKE_GATE.subscribeAwake(notifyNetworkRecoveryRemoteWake);
  onQuit('sleep-aware', () => { stopRemoteWake(); stopSleepWake(); stopSleepAware(); }, 'sync');

  configureRsbBrowserWebAuthn();

  createLogger('safe-storage').info('safeStorage identity', {
    appName: app.getName(),
    isPackaged: app.isPackaged,
  });

  if (!(await initClientEndpoints({ isBetaRecoveryAvailable, launchStartupBetaRecovery }))) {
    return;
  }
  markStartupMilestone('client-endpoints-ready');
  registerClientEndpointsIpc();

  if (!hostClientMode) initModelAccess();
  installEvaluationRuntime({
    callEvaluate: (...args) => callEvaluate(...args),
    readEvaluationImageFile: (...args) => readEvaluationImageFile(...args),
  });

  initializeUpdatePresentationRecovery();

  applyDockIcon();

  await ensureMainAppPresence('app-ready');

  void ensureCloudKeepalive({
    platform: process.platform,
    isPackaged: app.isPackaged,
    exePath: app.getPath('exe'),
    homeDir: app.getPath('home'),
    uid: process.getuid?.() ?? -1,
    isUnattended: () => isUnattendedCloudGuest(),
  }).then((installed) => {
    if (installed) createLogger('cloud-keepalive').info('keepalive service is in place');
  }).catch((error: unknown) => {
    createLogger('cloud-keepalive').warn('keepalive service is not in place', {
      error: error instanceof Error ? error.message : String(error),
    });
  });

  if (!hostClientMode) {
    void desktopClaudeAuthAdapter.ensureSharedGlobalSkills().catch((error: unknown) => {
      createLogger('built-in-skills').warn('built-in Skill preparation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  if (app.isPackaged && process.platform === 'darwin' && !app.isInApplicationsFolder()) {
    const chosen = dialog.showMessageBoxSync({
      type: 'info',
      title: t('update.moveToApplications.title'),
      message: t('update.moveToApplications.message'),
      buttons: [t('update.moveToApplications.move'), t('update.moveToApplications.later')],
      defaultId: 0,
      cancelId: 1,
    });
    if (chosen === 0) {
      try {
        app.moveToApplicationsFolder();
      } catch (err) {
        console.error('[main] moveToApplicationsFolder failed:', err);
      }
      return;
    }
  }

  if (process.platform === 'win32') {
    void cleanupLegacyDevShortcut().catch((err: unknown) => {
      console.warn('[AUMID] legacy dev shortcut cleanup failed: %s', err);
    });
    app.setAppUserModelId(WINDOWS_APP_USER_MODEL_ID);
    console.log('[AUMID] runtime=%s', WINDOWS_APP_USER_MODEL_ID);
  }

  registerImageProtocolHandler();
  registerVideoProtocolHandler();
  registerLocalFileProtocolHandler();
  registerAudioFileProtocolHandler();
  registerModelProtocolHandler();
  registerRemoteMediaProtocolHandler();
  registerCindyMediaProtocolHandler();
  registerMcpAppProtocol();

  const cspDevServerUrl = MAIN_WINDOW_VITE_DEV_SERVER_URL || null;
  installContentSecurityPolicy(session.defaultSession, {
    isDev: Boolean(cspDevServerUrl),
    devServerOrigin: parseOrigin(cspDevServerUrl),
  });

  registerIpcHandlers();
  rebindDatabaseSizeWarningSettingsWatcher();
  startInputDeviceRuntime();
  startInputDevices();
  registerFsBrowseIpc();
  registerMyIssuesIpc();
  registerLegacyMigrationIpc();
  setToolProcessMediaRemoteReader(materializeSshRemoteMedia);
  setHistoryToolNameReader(getHistoryToolName);
  setStartupAutoResumeSummaryReader(
    hostClientMode
      ? async () => ({ mode: 'disabled', count: 0 })
      : getStartupInterruptedAutoResumeSummary,
  );
  setStartupAutoResumeCoveredReader(hostClientMode ? null : listStartupAutoResumeCoveredSessionIds);
  setHostAutoContinuePendingRegistry(hostClientMode ? null : startupAutoContinuePending);
  setProjectIconCacheResolver(hostClientMode ? null : projectIconCache);
  bindVideoSettlementObserver(gatewayVideoSettlementObserver);
  registerBetaRecovery(() => {
    const state = authManager.getAuthState();
    return state.isAuthenticated && state.dataOwnerId && !state.ownerBoundaryPending
      ? JSON.stringify([state.dataOwnerId, state.ownerGeneration]) : null;
  }, () => {
    const owner = localDbGetCurrentUserId();
    return owner && owner === authManager.getAuthState().dataOwnerId ? localDbGetCurrentDbPath() : null;
  });
  setGuestAdoptionOwnerDbProbe((ownerId) => localDbGetCurrentUserId() === ownerId || getCurrentDbClientUserId() === ownerId);
  registerLocalDbIpc({
    reopenVideoSettlementForSession,
    isSessionTurnPendingCompletion,
    readHistoryLiveMessages: getSessionThinkingSnapshots,
    resolveContextWindow: (session) => resolveSessionContextWindow(getActiveCatalog(), session),
    requestWorktreeRecycle,
    lookupSessionWorktreeBinding: (sessionId) => worktreeStore.get(sessionId)?.path ?? null,
    localPluginWorktrees: {
      create: (request, assertCurrent, onProgress) => {
        if (worktreeStore.get(request.sessionId)) {
          throwIpcError('PRECONDITION_FAILED', 'The task already has a worktree');
        }
        return WorktreeManager.createWorktree(request, {
          trackBackgroundCheckout: true,
          strictSelectiveCheckout: true,
          refreshDefaultSource: true,
          deferDbSync: true,
          assertCurrent,
          ...(onProgress ? { onProgress } : {}),
        });
      },
      discard: (sessionId, managedPath, canRemove) =>
        WorktreeManager.discardPrecreatedWorktree(sessionId, managedPath, { canRemove }),
    },
    closeIdleSessionForMove: closeIdleDesktopSessionForMove,
    applyContextWindowBudget: applySessionContextWindowBudgetChange,
    withSessionLock: withSendToSessionLock,
    isParentPiSessionLive: (sessionId) => {
      try {
        return getMakerIfReady()?.getSession(sessionId)?.agentKind === 'pi';
      } catch {
        return false;
      }
    },
    isOwnerCurrent: (userId, recovery) => {
      const current = getActiveDataOwnerPushStamp();
      return isLocalDbOwnerCurrent(authManager.getAuthState(), userId, isAppSessionBoundaryPending())
        && (!recovery || (recovery.dataOwnerId === userId
          && recovery.ownerGeneration === current.ownerGeneration));
    },
    discardStaleOwner: (userId) =>
      lifecycleDbClientManager.dispose(`stale-owner-after-ready:${userId}`),
    beforeEnsureReady: async (userId, recovery, request) => {
      if (hostClientMode) {
        if (userId === LOCAL_PROFILE_DATA_OWNER_ID) return;
        const hostResult = await ensureHostLocalDbReady?.(userId, request?.guestAdoption, (progress) =>
          localDbHostUi().broadcast('local-db:guest-adoption-progress', {
            ...getActiveDataOwnerPushStamp(),
            ...progress,
          }),
        );
        if (hostResult && !hostResult.ready) return hostResult;
        return;
      }
      await lifecycleDbClientManager.prepareForEnsure(userId, recovery !== undefined, () => {
        const current = getActiveDataOwnerPushStamp();
        return isLocalDbOwnerCurrent(authManager.getAuthState(), userId, isAppSessionBoundaryPending())
          && (!recovery || recovery.ownerGeneration === current.ownerGeneration);
      });
      const nextProviderScopeKey = activeOwnerScopeKey();
      const previousProviderTaskSettled =
        await accountProviderReadinessBarrier.waitForPreviousScope(nextProviderScopeKey);
      if (
        shouldClearCatalogAfterJoiningPreviousScope({
          waited: previousProviderTaskSettled,
          currentSameOwnerAsNext:
            accountProviderReadinessBarrier.hasSameOwnerIdentity(nextProviderScopeKey),
        })
      ) {
        setCustomProviders([]);
      }
      const user = authManager.getAuthState().user;
      if (user == null || user.id !== userId) return;
      if (authManager.isPassiveSharedUserDataInstance()) {
        const passivePreflight = await inspectPassiveLocalProfileAdoption(
          user.id,
          createProductionLocalProfileDataMigrationDeps(
            app.getPath('userData'),
            BRAND_IDENTITY.dbFilePrefix,
            () => hasExclusiveSharedLegacyUserDataAccess(),
          ),
        );
        if (passivePreflight.status === 'required') {
          throw new Error('local profile database adoption is pending in the primary instance');
        }
        if (passivePreflight.status === 'failed') {
          throw new Error(
            `local profile database adoption preflight failed: ${passivePreflight.error}`,
          );
        }
        return;
      }
      await runLegacyUserDataMigrationForUser(user.id);
      const localProfileMigrationDeps = createProductionLocalProfileDataMigrationDeps(
        app.getPath('userData'),
        BRAND_IDENTITY.dbFilePrefix,
        () => hasExclusiveSharedLegacyUserDataAccess(),
        process.platform === 'win32'
          ? () =>
              acquireWindowsPackagedInstanceBarrier({
                userDataDir: app.getPath('userData'),
                programName: BRAND_IDENTITY.executableName,
              })
          : undefined,
      );
      const guestAdoption = await resolveGuestAdoptionBeforeEnsure(
        user.id,
        localProfileMigrationDeps,
        request?.guestAdoption,
        (progress) =>
          localDbHostUi().broadcast('local-db:guest-adoption-progress', {
            ...getActiveDataOwnerPushStamp(),
            ...progress,
          }),
      );
      if (guestAdoption.kind === 'blocked') return guestAdoption.result;
      if (guestAdoption.kind === 'handled') return;
      const localProfileMigration = await adoptLocalProfileDatabase(user.id, localProfileMigrationDeps);
      if (localProfileMigration.status === 'failed') {
        dbClientLog.error('local profile database adoption failed; blocking cloud database open', {
          userId,
          error: localProfileMigration.error,
        });
        throw new Error(`local profile database adoption failed: ${localProfileMigration.error}`);
      } else if (localProfileMigration.status === 'claimed-by-other-owner') {
        dbClientLog.warn('local profile database is already reserved for another cloud owner', {
          userId,
        });
      } else if (localProfileMigration.status === 'adopted') {
        dbClientLog.info('local profile database adopted for first cloud owner', {
          userId,
        });
      }
    },
    onReady: async (userId) => {
      if (hostClientMode) return;
      const startupHooksStartedAt = performance.now();
      let startupPhaseStartedAt = startupHooksStartedAt;
      const logStartupPhase = (phase: string): void => {
        const now = performance.now();
        dbClientLog.info(
          JSON.stringify({
            event: 'localDb.startup.phase.done',
            phase,
            elapsedMs: Math.round(now - startupPhaseStartedAt),
            totalElapsedMs: Math.round(now - startupHooksStartedAt),
          }),
        );
        startupPhaseStartedAt = now;
      };
      const dbClientTakeover = await ensureLifecycleDbClient(userId);
      logStartupPhase('db-client-takeover');
      if (dbClientTakeover.mode === 'failed' || dbClientTakeover.mode === 'skipped') {
        startupDatabaseSizeWarningStatus = { databaseBytes: null };
        startupDatabaseSizeWarningStatusChecked = false;
        startupDatabaseSizeWarningOwnerScope = null;
        broadcastDatabaseSizeWarningChanged();
        dbClientLog.warn('[DbClient] lifecycle client unavailable; skip db-client startup hooks', {
          userId,
          mode: dbClientTakeover.mode,
        });
        try {
          await resumeInputDeviceTaskSlots();
        } catch (error) {
          dbClientLog.warn('Input device task slot refresh failed (non-fatal)', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      await reconcileRenamedBuiltinGhostCards(userId);
      dbClientLog.info('builtin ghost card rename reconciliation completed');
      if (getActiveAppSession().dataOwnerId === userId) {
        void getGhostManager().retryInterruptedMutationsAfterDbReady().catch((error) => {
          dbClientLog.warn('ghost mutation recovery after DB readiness failed', {
            userId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      checkDatabaseSizeWarningAtStartup();
      void restoreOrcaRemoteWorkersForCurrentOwner();
      startReadyWorktreeMaintenance();
      void deliverPendingAgentAppUpdateResult();
      if (dbClientTakeover.mode === 'unchanged') {
        if (dbClientTakeover.shouldReleaseMainDb && process.env.XDT_DB_INPROC !== 'true') {
          localDbCloseDb({ preserveSchemaMigrationLease: true, skipOptimize: true });
          dbClientLog.info('[DbClient] duplicate owner ensure released reopened main db', {
            userId,
          });
        }
        void ensureCurrentAccountProviderReadiness();
        try {
          await resumeInputDeviceTaskSlots();
        } catch (error) {
          dbClientLog.warn('Input device task slot refresh failed (non-fatal)', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
      try {
        await resumeInputDeviceTaskSlots();
      } catch (error) {
        dbClientLog.warn('Input device task slot refresh failed (non-fatal)', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      try {
        await resumeDeletedPiSubagentCleanup();
      } catch (err) {
        dbClientLog.warn('PI Subagent deleted-task cleanup recovery failed (non-fatal)', {
          userId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      logStartupPhase('pi-subagent-cleanup-recovery');
      if (dbClientTakeover.shouldReleaseMainDb && process.env.XDT_DB_INPROC !== 'true') {
        localDbCloseDb({ preserveSchemaMigrationLease: true, skipOptimize: true });
        dbClientLog.info('[DbClient] main-side _db released after worker takeover');
      }
      const accountSwitchLog = createLogger('custom-mcp-account-switch');
      try {
        await sweepLegacyDialogueWorkingDirs({
          db: getDbClient(),
          userDataDir: app.getPath('userData'),
          legacyUserDataDirNames: legacyDialogueUserDataDirNames(CURRENT_CINDY_REGION),
          currentDialoguesRoot: ownerScopedUserDataPath('dialogues'),
          additionalLegacyDialogueRoots: [path.join(app.getPath('userData'), 'dialogues')],
          log: createLogger('dialogue-workdir-self-heal'),
        });
      } catch (err) {
        dbClientLog.warn('legacy dialogue workdir sweep failed (non-fatal)', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      logStartupPhase('dialogue-workdir-sweep');
      void (async () => {
        const overridePath = path.join(app.getPath('userData'), 'profile-override.json');
        const legacyProfileLog = createLogger('profileEdit');
        await profileEdit.cleanupLegacyProfileOverride(
          {
            readOverrideFile: () => {
              try {
                return fs.readFileSync(overridePath, 'utf-8');
              } catch {
                return null;
              }
            },
            writeOverrideFile: (content) => {
              const tmp = `${overridePath}.tmp`;
              fs.writeFileSync(tmp, content, 'utf-8');
              fs.renameSync(tmp, overridePath);
            },
            deleteOverrideFile: () => fs.unlinkSync(overridePath),
            removeRefs: removeMediaRefs,
            logInfo: (message) => legacyProfileLog.info(message),
            logWarn: (message, err) => legacyProfileLog.warn(message, err),
          },
          userId,
        );
      })().catch((err) => {
        dbClientLog.warn('legacy profile override cleanup threw (non-fatal)', err);
      });
      void hydrateUsdCnyRate();
      void prewarmModelPricing().then(() => retryPendingPiUsageReceipts())
        .catch(error => dbClientLog.warn('Pi usage startup recovery failed', { message: String(error) }));
      const resumeIncompleteDiscovery = async (): Promise<void> => {
        const handle = accountProviderReadinessBarrier.currentHandle();
        if (
          !handle ||
          getActiveAppSession().dataOwnerId !== userId ||
          !accountProviderReadinessBarrier.needsIncompleteDiscoveryResume(handle.scopeKey)
        ) {
          return;
        }
        const catalogMayWrite = () =>
          handle.isLive() &&
          accountProviderReadinessBarrier.isCurrentAdoptable() &&
          getActiveAppSession().dataOwnerId === userId;
        await discoverAccountProviderModels(
          {
            loadXaiLkg: () => loadAccountXaiModelsFromDiskCache(catalogMayWrite),
            refreshProviderModels: requestProviderModelAutoRefresh,
            log: accountSwitchLog,
          },
          catalogMayWrite,
        );
        if (catalogMayWrite()) handle.markDiscoveryComplete();
      };
      const startProviderReadiness = (): void => {
        if (!makerProviderRefreshConfigured) {
          startPendingAccountProviderReadiness = { ownerId: userId, start: startProviderReadiness };
          return;
        }
        const providerScopeKey = activeOwnerScopeKey();
        const currentOwnerId = getActiveAppSession().dataOwnerId;
        if (!currentOwnerId || currentOwnerId !== userId) {
          return;
        }
        if (isAppSessionBoundaryPending()) {
          startPendingAccountProviderReadiness = {
            ownerId: userId,
            start: startProviderReadiness,
          };
          return;
        }
        if (accountProviderReadinessBarrier.needsIncompleteDiscoveryResume(providerScopeKey)) {
          void resumeIncompleteDiscovery();
          return;
        }
        if (
          accountProviderReadinessBarrier.hasScope(providerScopeKey) ||
          (accountProviderReadinessBarrier.hasAdoptableSameOwner(providerScopeKey) &&
            accountProviderReadinessBarrier.isDiscoveryComplete())
        ) {
          return;
        }
        const providerReadiness = accountProviderReadinessBarrier.start(
          providerScopeKey,
          async (handle) => {
            const startedAt = performance.now();
            const stages = createReadinessStageTimings();
            try {
              try {
                getMakerCore();
                await stages.observe('custom-mcp', async () => {
                  await waitForInitialCustomMcpRefresh();
                  await refreshCustomMcpProviders();
                });
                if (handle.isLive()) invalidatePiEnvironment();
              } catch (err) {
                accountSwitchLog.warn('refreshCustomMcpProviders on account switch failed', {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
              const entryStillLive = () => handle.isLive();
              const catalogMayWrite = () =>
                handle.isLive() && accountProviderReadinessBarrier.isCurrentAdoptable();
              await stages.observe('custom-providers', async () => {
                await refreshCustomProvidersIntoCatalog(catalogMayWrite);
              });
              if (entryStillLive()) {
                await stages.observe('codex-reset', async () => {
                  await resetAccountProviderRuntimes(
                    {
                      restartCodex: (refresh) =>
                        restartCodexAfterAuthModeChange(refresh, stages.observe),
                      shutdownCodexEnvironment,
                      log: accountSwitchLog,
                    },
                    entryStillLive,
                  );
                });
              }
              if (catalogMayWrite()) {
                await stages.observe('model-discovery', async () => {
                  await discoverAccountProviderModels(
                    {
                      loadXaiLkg: () => loadAccountXaiModelsFromDiskCache(catalogMayWrite),
                      refreshProviderModels: (trigger, providerIds) =>
                        requestProviderModelAutoRefresh(trigger, providerIds, stages.observe),
                      log: accountSwitchLog,
                    },
                    catalogMayWrite,
                  );
                });
                handle.markDiscoveryComplete();
              }
              if (!entryStillLive()) return;
              invalidatePiEnvironment();
            } catch (err) {
              accountSwitchLog.warn('account provider readiness task failed (non-fatal)', {
                error: err instanceof Error ? err.message : String(err),
              });
            } finally {
              accountSwitchLog.info('account provider readiness settled', {
                elapsedMs: Math.round(performance.now() - startedAt),
              });
              accountSwitchLog.info(JSON.stringify({
                event: 'accountProvider.readiness.stages',
                superseded: !handle.isLive() || !accountProviderReadinessBarrier.isCurrentAdoptable(),
                stages: stages.snapshot(),
              }));
            }
          },
          (err) => {
            accountSwitchLog.warn('account provider readiness rejected unexpectedly', {
              error: err instanceof Error ? err.message : String(err),
            });
          },
        );
        const startedHandle = accountProviderReadinessBarrier.currentHandle();
        void providerReadiness.then(() => {
          if (
            !startedHandle?.isLive() ||
            !shouldStartReadinessConsumers({
              capturedScopeKey: providerScopeKey,
              currentScopeKey: activeOwnerScopeKey(),
              boundaryPending: isAppSessionBoundaryPending(),
              adoptable: accountProviderReadinessBarrier.isCurrentAdoptable(),
            }) ||
            !accountProviderReadinessBarrier.markConsumersStarted()
          ) {
            return;
          }
          startAccountIntegrationsAfterOwnerDbReady(userId, {
            isOwnerCurrent: (ownerId) =>
              isLocalDbOwnerCurrent(
                authManager.getAuthState(),
                ownerId,
                isAppSessionBoundaryPending(),
              ),
            startHookControlAccount,
            startImConnection,
            log: dbClientLog,
          });
          startVideoSettlementRecovery();
          attemptStartScheduler();
          attemptStartEmbeddingHost();
          void recoverTaskMoveArrivals();
        });
      };
      setAccountProviderReadinessReadyHandler((ownerId) => {
        startAccountIntegrationsAfterOwnerDbReady(ownerId, {
          isOwnerCurrent: (id) =>
            isLocalDbOwnerCurrent(authManager.getAuthState(), id, isAppSessionBoundaryPending()),
          startHookControlAccount,
          startImConnection,
          log: dbClientLog,
        });
        startVideoSettlementRecovery();
        attemptStartScheduler();
        attemptStartEmbeddingHost();
        void recoverTaskMoveArrivals();
      });
      accountProviderReadinessArm.publish(
        userId,
        startProviderReadiness,
        resumeIncompleteDiscovery,
      );
      if (makerProviderRefreshConfigured) startProviderReadiness();
      else
        startPendingAccountProviderReadiness = { ownerId: userId, start: startProviderReadiness };
      logStartupPhase('post-db-hooks-scheduled');
    },
  });
  registerDevEmbeddingIpc();
  registerWorktreeIpc(ipcMain, async () => {
    const maker = getMakerIfReady();
    return Promise.all(
      (maker?.listActiveSessions() ?? []).map(async (session) => ({
        id: session.id,
        workDir: session.workDir,
        remoteHostId: session.remoteHostId,
        name: (await maker!.getSessionMeta(session.id))?.title || session.id,
        running:
          session.isTurnRunning() ||
          session.listBackgroundTasks().length > 0 ||
          isSessionInTurn(session.id) ||
          getClaudeSessionBackgroundActivity(session.id),
      })),
    );
  });
  registerGitContextIpc({ readGitlabPluginToken });
  const openReviewLocalPath = async (target: string): Promise<string> => {
    const { generation } = getActiveAppSession();
    const requestIsCurrent = () =>
      !isAppSessionBoundaryPending() && getActiveAppSession().generation === generation;
    if (!requestIsCurrent()) return 'App session changed';
    const cindyResult = await openLocalCindyPackageInMainWindow(
      target,
      requestIsCurrent,
    );
    if (cindyResult !== 'not-package') {
      return cindyResult.success ? '' : (cindyResult.error ?? 'Failed to open path');
    }
    return shell.openPath(target);
  };
  registerGitReviewIpc({
    hostClientMode,
    openFilePath: openReviewLocalPath,
    hostOpenFile: hostClientMode ? createHostClientOpenFile({
      proxy: () => hostManagementIpcProxy,
      readOwner: projectWindowOwnerStamp,
      boundaryPending: () => isAppSessionBoundaryPending() || authManager.getAuthState().ownerBoundaryPending === true,
      windowOf: sender => BrowserWindow.fromWebContents(sender),
      openPath: openReviewLocalPath,
    }) : undefined,
    isSessionRunning: (sessionId) => {
      try {
        return getMakerIfReady()?.getSession(sessionId)?.isTurnRunning() === true;
      } catch {
        return false;
      }
    },
  });
  registerGitReviewDeviceOp();
  registerModelVisibilityOwnerClaimIpc();
  registerModelVisibilitySyncIpc();
  if (!hostClientMode) registerComposerDraftSyncIpc();
  registerSidebarSettingsIpc(hostClientMode ? () => {
    const auth = delegatedHostAuth.state;
    if (!auth || auth.ownerBoundaryPending || auth.hostUnavailable || !isDataOwnerPushStamp(auth)) return null;
    if (!auth.isAuthenticated && authManager.resolveDelegatedHostOwnerId(auth) !== LOCAL_PROFILE_DATA_OWNER_ID) return null;
    return { dataOwnerId: auth.dataOwnerId, ownerGeneration: auth.ownerGeneration, attachment: sidebarHostAttachment };
  } : undefined);
  registerTaskManagementIpc();
  onQuit('agent-power-notice', registerAgentPowerNotice(), 'sync');
  registerProjectOrderIpc();
  registerRemotePrecreatedWorktreeLedgerIpc();
  if (!hostClientMode) registerTerminalHandlers({
    getFallbackOwner: () =>
      mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef.webContents : null,
  });
  registerLocalThemesIpc();
  registerCindyFileIpc();
  registerVoiceInputIpc();
  registerGlobalVoiceInputIpc({
    getMainWindow: () => mainWindowRef,
    isSecondaryAppWindow,
  });
  try {
    fs.unlinkSync(path.join(app.getPath('userData'), 'safe-storage', 'feishu_refresh_token.enc'));
    createLogger('feishu-legacy-cleanup').info(
      'legacy feishu refresh token removed (host feishu token chain retired)',
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      createLogger('feishu-legacy-cleanup').warn(
        'legacy feishu refresh token removal failed:',
        err,
      );
    }
  }
  im.registerIpc();
  registerTelegramBotConfigIpc();
  registerBotImConnectionIpc();
  if (!hostClientMode) setTelegramRemoteSource(telegramIm);
  startImOrchestrators();
  ipcMain.handle('app:ready-for-bot', async (event) => {
    assertTrustedAppRendererEvent(event);
    if (!hostClientMode) {
      await waitForCurrentAccountProviderModelsReady();
      startHookControlAccount();
    }
    startImConnection();
    return { ok: true };
  });
  void feishuIm;
  initAnalyticsSettingsService({
    prepare: usageReporting.prepareTokenReporting,
    interrupt: usageReporting.interruptTokenReporting,
    revokeAll: usageReporting.revokeAllTokenReporting,
    report: usageReporting.reportTokenUsage,
  }, hostClientMode);
  initLogUploadService();
  initStructuredDiagnosticsService();
  initCrashDiagnosisService(hostClientMode);
  initPerformanceTraceService(() => mainWindowRef);
  if (getActiveAppSession().mode === 'local') {
    void warmStaleProcessProvenance().catch(() => {});
  }
  startupWindowCreationAllowed = true;
  createWindow();
  if (mainWindowRef) attachStartupCindyInstallWindow(mainWindowRef);
  markStartupMilestone('main-window-created');
  prewarmSessionDragReleaseHelper();
  setTimeout(() => {
    prewarmMacComputerPermissionGuideHelper();
  }, 3_000);
  initUpdateService({ hostClientMode, requiresManagedHost: hostClientMode && !serviceAttached, getMainWindow: () => mainWindowRef, currentOwnerId: () => projectWindowOwnerStamp().dataOwnerId });
  if (!hostClientMode) initHeartbeatService();
  let updateRelaunchRemoteBusy = false;
  setUsageWidgetSnapshotReader(readUsageWidgetSnapshot);
  if (getInstanceConfig()) initializeCloudDeviceLinkDefaults(app.getPath('userData'));
  if (!hostClientMode) registerScheduleHandlers(() => {
    try { return getMakerCore(); } catch { return null; }
  }, () => tryGetBotGroupChatService()?.agentTools, async () => {
    const result = await tryGetBotGroupChatService()?.listGroups();
    return result?.ok ? result.groups : [];
  });
  registerRemoteResourcesIpc();
  const disableDesktop = () => writeDeviceLinkSetting('remoteDesktopEnabled', false);
  const desktopServiceProfile = () => resolveAttachedServiceProfile(app.getPath('userData'));
  if (!hostClientMode && app.isPackaged && !getInstanceConfig()) {
    await consumeDesktopStop(desktopServiceProfile(), disableDesktop);
  }
  initDeviceLinkService({
    taskActivity: getAgentIslandService() ?? undefined,
    readStartupInterruptedActivity: hostClientMode || isIndependentRemoteDaemonOptIn() ? undefined : readStartupInterruptedActivity,
    isDesktopFocused: hasFocusedAppWindow,
    onOnline: isIndependentRemoteDaemonOptIn() ? maybeResumeRemoteDesktopViewer : undefined,
    onControlledStateChanged: refreshQuotaPanelsControlState,
    onUpdateRelaunchBusyChanged: (busy) => {
      const transition = decideUpdateRelaunchBusyTransition(updateRelaunchRemoteBusy, busy);
      updateRelaunchRemoteBusy = transition.nextBusy;
      if (transition.shouldNotify) {
        notifyUpdateAutoRelaunchBusyStateChanged('remote');
      }
    },
  });
  if (isIndependentRemoteDaemonOptIn()) {
    setRemoteDesktopDelegatedCheck(isRemoteDesktopDelegatedToDaemon);
    void ensureAndAttachIndependentRemoteDaemon({
      capabilities: sameAccountCapabilities(false),
      onInvoke: dispatchDaemonBusinessInvoke,
      loadDesktopVideoIce: (peer) => loadDesktopVideoIceConfig(peer.startsWith('web:') ? undefined : peer),
      getSettings: () => {
        const { remoteControlEnabled, remoteDesktopEnabled, revokedControllers } = readDeviceLinkSettings();
        return { remoteControlEnabled, remoteDesktopEnabled, revokedControllers };
      },
      onInboundLinkAccepted: handleDaemonInboundLinkAccepted,
      onInboundLinkClosed: handleDaemonInboundLinkClosed,
      onPeerPresence: handleDaemonPeerPresence,
      onRemotePush: handleDaemonRemotePush,
      onRemoteLinkClose: handleDaemonRemoteLinkClose,
      onRemoteDesktopChanged: syncControlledOverlay,
      onEdgeStateChanged: updateRemoteDaemonEdgeState,
      onDelegationChanged: setDeviceLinkDelegatedToDaemon,
    });
  } else if (!hostClientMode && app.isPackaged && !getInstanceConfig() && !process.env.CINDY_USER_DATA_DIR &&
      !process.argv.some(arg => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='))) {
    const exeDir = path.dirname(app.getPath('exe'));
    let restoringSession = getPersistedAppSessionMode() === 'cloud';
    desktopTurn = createDesktopTurnProvisioner(desktopServiceProfile());
    const stop = startDesktopStandby({
      profile: desktopServiceProfile(),
      installDir: process.platform === 'darwin' ? path.resolve(exeDir, '../..') : exeDir,
      serviceName: CURRENT_CINDY_REGION === 'cn' ? 'cindycn' : 'cindy',
      scope: () => {
        const auth = authManager.getAuthState();
        if (agentNetIdentityRefused() || agentNetReenrollmentApprovalRequired() ||
            getDeviceLinkConnectionIssue()?.kind === 'device-removed') return null;
        const pending = !auth.isAuthenticated || !auth.dataOwnerId || auth.ownerBoundaryPending || isAppSessionBoundaryPending();
        if (restoringSession && pending && getPersistedAppSessionMode() === 'cloud') return undefined;
        restoringSession = false;
        if (pending) return null;
        return JSON.stringify([auth.dataOwnerId, auth.deviceId, authManager.getActiveAuthRealm(), agentNetSelectionKey()]);
      },
      settings: () => {
        const { remoteControlEnabled, remoteDesktopEnabled, revokedControllers } = readDeviceLinkSettings();
        return { remoteControlEnabled, remoteDesktopEnabled, revokedControllers };
      },
      config: () => buildDesktopRemoteDaemonEdgeConfig(false, true),
      provisionTurn: desktopTurn.provision,
      revokeTurn: desktopTurn.revoke,
      disableDesktop,
      loadIce: peer => loadDesktopVideoIceConfig(peer.startsWith('web:') ? undefined : peer),
      onActivity: syncControlledOverlay,
      onMacStandbyReady: () => { void showMacStandbyPermissions(); },
      onChange: changed => {
        const unregister = [
          onDeviceLinkSettingChanged(key => {
            if (key === 'remoteDesktopEnabled' || key === 'remoteControlEnabled' ||
                key === 'revokedControllers' || key.startsWith('agentNet')) changed();
          }),
          authManager.onAuthStateChange(changed),
          onAppSessionInvalidated(changed), onAppSessionStable(changed),
        ];
        return () => unregister.forEach(off => off());
      },
    });
    onQuit('remote-desktop-service', stop);
  }
  const instance = getInstanceConfig();
  if (instance) {
    const readInstanceReadiness = () => ({
      auth: authManager.getCurrentUserId() === instance.membershipId && instanceAuthReady(authManager.getAccessToken()),
      database: getCurrentDbClientUserId() === instance.membershipId && tryGetDbClient() !== null,
      binaries: instanceBinariesReady,
      maker: getMakerIfReady() !== null,
      deviceLink: getDeviceLinkStatus() === 'online',
    });
    const deviceRegistrationLost = () => getDeviceLinkConnectionIssue()?.kind === 'device-removed';
    const stopRecovery = instance.authProtocol === 'resource-v1' ? await startAuthRecoveryControl({ identity: instance,
      ...instanceLoginRecoveryHandlers({
        loginRecovered: instanceLoginRecovered,
        recoverLogin: (input, registrationLost) => authManager.recoverManagedInstanceLogin(input.requestId,
          input.refreshToken, { accessToken: input.accessToken, registrationLost }),
        registrationLost: deviceRegistrationLost,
        rejoin: rejoinThisDevice,
        reconnect: restartDeviceLinkForRelayChange,
        warn: code => createLogger('instance-runtime').warn('device rejoin after owner login failed', { code }),
      }) }) : undefined;
    if (stopRecovery) app.once('before-quit', stopRecovery);
    const stopStatus = startInstanceStatus(instance, readInstanceReadiness, () => createLogger('instance-runtime').warn('runtime status unavailable'), publishedPluginOauthIdentity,
      stopRecovery ? () => ({ version: 1, state: instanceLoginRequired() || deviceRegistrationLost() ? 'login-required' : readInstanceReadiness().auth ? 'ready' : 'pending' }) : undefined);
    const stopSettingsSnapshot = startCloudSettingsSnapshotPublisher();
    const stopSettingsWeb = startCloudSettingsWebTransport({
      privateHandler: async channel => getCloudPrivateInvokeHandler(channel),
      invoke: (channel, args) => dispatchLocalInvoke(channel, args),
      providerGroup: async (controller, raw) => {
        const handler = getProviderGroupRemoteHandler();
        if (!handler) throw new Error('[UNAVAILABLE] provider groups are not ready yet');
        return handler.handle(controller, raw);
      },
      inContext: (controllerDeviceId, channel, run) => runDeviceLinkInvokeContext({ controllerDeviceId, channel }, run),
      desktop: (controller, request) => requestRemoteDesktop(controller, request),
      ice: async () => loadDesktopIceServers(),
    });
    const stopProviderSettings = registerCloudProviderSettings();
    app.once('will-quit', stopProviderSettings);
    app.once('will-quit', stopSettingsWeb);
    app.once('will-quit', stopSettingsSnapshot);
    app.once('will-quit', stopStatus);
  }
  const startupPurgeDrain = drainPurgeQueue();
  setMirrorCacheReadGate(startupPurgeDrain);
  registerSettingsNavigationIpc();
  registerDeviceLinkIpc(undefined, viewerRelay);
  registerTaskMigrationIpc((sessionId, workingDir, assertAuthority) =>
    moveSessionProjectFromHost(isSessionInTurn, sessionId, workingDir, assertAuthority),
    {
      isBusy: (id) => isSessionInTurn(id) || isSessionTurnPendingCompletion(id),
      drain: drainPersistQueue,
    },
  );
  installTaskMoveHost();
  registerSharedTaskIpc(isSharedTaskAvailable, isSharedTaskRelayOnline, waitForSharedTaskRelay);
  registerProviderShareIpc({ hostClientMode, legacyRetired: providerShare.legacyRetired });
  if (!providerShare.legacyRetired) {
    configureSharedImageAccess({
      getReceivedShares, findReceivedShare, invoke: remoteBackgroundInvoke,
      captureOwner: () => {
        const owner = activeOwnerScopeKey();
        return () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
      },
    });
    const remoteModelsAccess: RemoteDecisionsAccess = {
      listLocations: listWorkerAgentLocations,
      findReceivedShare,
      readDisableOverrides: readModelDisableOverrides,
      invoke: remoteBackgroundInvoke,
      captureOwner: () => {
        const owner = activeOwnerScopeKey();
        return () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === owner;
      },
    };
    configureRemoteDecisionsAccess(remoteModelsAccess);
    configureRemoteUtilityTextAccess(remoteModelsAccess);
  }
  onQuit('self-hosted-relay', registerSelfHostedRelayIpc({ hostClientMode }), 'async');
  setAgentNetSwitchRemoteHandler(agentNetSwitchRemoteHandler());
  const peerAppUpdateHandler = getDesktopPeerAppUpdateHandler({
    remotelyUsed: (ignoredViewerDeviceId) => getUpdateRelaunchControllers(ignoredViewerDeviceId).length > 0,
  });
  setLocalPeerAppUpdateHandler(peerAppUpdateHandler);
  setPeerAppUpdateRemoteHandler(peerAppUpdateHandler);
  onQuit('remote-device-settings', registerRemoteDeviceSettings());
  if (!providerGroup.hostOwnsGroups) registerProviderGroupIpc({ reshare: providerGroupReshare });
  registerSubscriptionAccountsIpc();
  if (!hostClientMode) startUpgradeSplitRepair();
  registerProviderGroupRemoteHandler(providerGroup.remoteHandlerOptions(() => providerGroupReshare.kick('group')));
  if (!providerGroup.hostOwnsGroups) registerProviderGroupReshare();
  onQuit('file-peers', registerFilePeerIpc());
  registerLocalNetworkIpc();
  registerRemoteDesktopIpc(
    isGlobalVoiceInputOverlaySender,
    {
      name: getControllerName,
      directFiles: hasDirectDesktopFilePath,
      revoke: revokeFromRemoteDesktop,
      notifyRemoteDesktopEnabled: notifyRemoteDesktopEnabledChanged,
      notifyRemoteDesktopSessionChanged,
      setRemoteCaptionDrag(enabled, finalPoint) {
        const win = mainWindowRef;
        if (process.platform !== 'win32' || !win || win.isDestroyed()) return;
        void loadWindowsTaskbarNative().then((native) => {
          if (!win.isDestroyed()) native.setRemoteCaptionDrag(win.getNativeWindowHandle(), enabled, finalPoint);
        }).catch((error: unknown) => {
          windowDragLog.warn('Remote caption drag unavailable', error);
        });
      },
    },
    getLiveScreenHost,
  );
  registerAiVirtualDisplayIpc();
  void startupPurgeDrain
    .then(({ purged, pending }) => {
      if (purged > 0 || pending > 0) {
        createLogger('device-link:mirror-cache-purge').info(
          `startup purge drain: purged=${purged} pending=${pending}`,
        );
      }
    })
    .catch(() => undefined);

  observeSendDiagnostic(() => sendDiagnosticPowerContext.start());
  const stopPowerEventDiagnostics = installPowerEventDiagnostics({
    powerMonitor, onPowerEvent: sendDiagnosticPowerContext.notePower,
  });
  const stopNoteSystemSuspend = onPowerMonitorEvent('suspend', noteSystemSuspend);
  const stopNoteSystemResume = onPowerMonitorEvent('resume', noteSystemResume);
  const stopDeviceLinkSystemSuspend = onPowerMonitorEvent('suspend', handleDeviceLinkSystemSuspend);
  const stopDeviceLinkUserActive = installDeviceLinkUserActiveReconnect();

  const stopVoiceInputPowerRelease = installVoiceInputPowerRelease({
    powerMonitor,
    releaseActiveShortcut: releaseActiveGlobalVoiceInputShortcut,
    broadcast: (channel, payload) => {
      broadcastVoiceInputPowerState(
        BrowserWindow.getAllWindows(),
        channel,
        payload,
        voicePowerBroadcastLog,
      );
    },
  });

  const recoverReceivedShares = () => {
    if (process.platform === 'darwin' && !providerShare.legacyRetired) wakeReceivedShareRefresh(() => !getPowerSleepTime().suspended && net.isOnline());
  };
  const stopShareSleepWake = subscribeSleepState(state => {
    if (state === 'awake') recoverReceivedShares();
  });
  onQuit('provider-share-sleep-wake', stopShareSleepWake, 'sync');
  const stopSystemResume = onPowerMonitorEvent('resume', () => {
    authCredentialRecovery.request();
    authManager.handleResume();
    handleProviderModelSystemResume();
    notifyPluginIdleSystemResume();
    syncPluginMarketForActiveOwner(30_000, 'resume');
    handleDeviceLinkSystemResume();
    recoverReceivedShares();
    notifyNetworkRecoveryConnectivityChange('system-resume');
    notifyGoalConnectivityRecovered();
    retryOrcaRemoteWorkerReleases();
  });
  const stopConnectivitySignals = onDeviceLinkConnectivitySignal((signal) => {
    if (signal.kind === 'network-changed') {
      recoverReceivedShares();
      notifyNetworkRecoveryConnectivityChange('network-change');
      notifyGoalConnectivityRecovered();
      retryOrcaRemoteWorkerReleases();
      observeSendDiagnostic(() => sendDiagnosticPowerContext.noteConnectivity(signal.kind));
    } else if (signal.kind === 'relay-online') {
      recoverReceivedShares();
      notifyNetworkRecoveryConnectivityChange('device-link-connected');
      notifyGoalConnectivityRecovered();
      retryOrcaRemoteWorkerReleases();
      observeSendDiagnostic(() => sendDiagnosticPowerContext.noteConnectivity(signal.kind));
    } else if (signal.kind === 'peer-online') {
      notifyNetworkRecoveryRemoteDeviceOnline(signal.deviceId);
      notifyGoalConnectivityRecovered();
      retryOrcaRemoteWorkerReleases(signal.deviceId);
    }
  });
  onQuit('network-recovery-connectivity-signals', stopConnectivitySignals, 'sync');
  const stopProviderModelScreenUnlock = onPowerMonitorEvent(
    'unlock-screen',
    handleProviderModelScreenUnlock,
  );
  const stopPluginIdleScreenLocked = onPowerMonitorEvent(
    'lock-screen',
    notifyPluginIdleScreenLocked,
  );
  const stopAuthCredentialScreenLock = onPowerMonitorEvent(
    'lock-screen',
    authCredentialRecovery.onScreenLock,
  );
  const stopAuthCredentialScreenUnlock = onPowerMonitorEvent(
    'unlock-screen',
    authCredentialRecovery.onScreenUnlock,
  );
  onQuit(
    'auth-credential-recovery',
    () => {
      authCredentialRecovery.dispose();
      stopProviderModelScreenUnlock();
      stopPluginIdleScreenLocked();
      stopAuthCredentialScreenLock();
      stopAuthCredentialScreenUnlock();
    },
    'sync',
  );
  onQuit(
    'bootstrap-power-monitor',
    () => {
      stopPowerEventDiagnostics();
      stopNoteSystemSuspend();
      stopNoteSystemResume();
      stopDeviceLinkSystemSuspend();
      stopDeviceLinkUserActive();
      stopVoiceInputPowerRelease();
      stopSystemResume();
    },
    'sync',
  );
  authCredentialRecovery.request();

  const eventLoopDelayHistogram = monitorEventLoopDelay({ resolution: 20 });
  eventLoopDelayHistogram.enable();
  const eventLoopDelay = createEventLoopDelayCounters(eventLoopDelayHistogram);
  const stopDelaySuspend = onPowerMonitorEvent('suspend', () => eventLoopDelayHistogram.disable());
  const stopDelayResume = onPowerMonitorEvent('resume', () => {
    eventLoopDelayHistogram.reset();
    eventLoopDelayHistogram.enable();
  });
  const memoryLog = createLogger('memory-usage');
  const stopMemoryLog = startMemoryLog({
    getMetrics: () => app.getAppMetrics(),
    getProcessMemoryInfo: () => process.getProcessMemoryInfo(),
    sampleExtraLines: async (metrics) => [
      await formatMainWindowMemorySample(mainWindowRef, metrics, { log: memoryLog }),
    ],
    memoryUsage: () => process.memoryUsage(),
    counters: () => ({
      mcpBridgeSessions: countLiveBridgeMcpSessions(),
      ...remoteMediaMemoryCounters(),
      ...eventLoopDelay.counters(),
    }),
    log: memoryLog,
    intervalMs: app.isPackaged ? 10 * 60_000 : 30_000,
  });
  onQuit('memory-usage-log', () => {
    stopMemoryLog();
    stopDelaySuspend();
    stopDelayResume();
    eventLoopDelay.stop();
  }, 'sync');
  if (readMainHeapSamplingFlag(getLogDir())) {
    const stopHeapSampling = startMainHeapSampling({
      dir: path.join(getLogDir(), 'heap-sampling'),
      intervalMs: 30 * 60_000,
      log: createLogger('heap-sampling'),
    });
    onQuit('main-heap-sampling', stopHeapSampling, 'sync');
  }
  if (readMainRegexpDiagnosticsFlag(getLogDir())) {
    const stopRegexpDiagnostics = startMainRegexpDiagnostics({
      intervalMs: 30 * 60_000,
      log: createLogger('regexp-diagnostics'),
      countBridgeMcpSessions: countLiveBridgeMcpSessions,
    });
    onQuit('main-regexp-diagnostics', stopRegexpDiagnostics, 'sync');
  }
}

onQuit('completed-unread-handoff', handOffCompletedUnread, 'sync');
onQuit(
  'plugin-market-periodic-sync',
  () => {
    disposePluginIdleUpgradeGate();
    pluginMarketSyncScheduler.dispose();
  },
  'sync',
);
let schedulerQuit: Promise<void> | undefined;
onQuit(
  'session-active-turn-freeze',
  () => {
    cancelStartupQueuedSessionResumes();
    suspendUsageLimitWaits();
    cancelStartupInterruptedAutoResume();
    snapshotPendingAutoResumesForQuit();
    suspendNetworkRecoveryWaits();
    disposeRemoteStartupRecoveriesForOwnerBoundary();
    freezeSessionActiveTurnMarkers();
    schedulerQuit = getSchedulerIfInitialized()?.stop({ interrupted: true });
    void schedulerQuit?.catch((error) => {
      createSchedulerLogger('scheduler-host').error?.('scheduler quit persistence failed', error);
    });
  },
  'sync',
);
onQuit('usage-limit-waits-flush', flushUsageLimitWaits, 'async');
onQuit('network-recovery-waits-flush', flushNetworkRecoveryWaits, 'async');
onQuit(
  'reap-claude-children',
  () => {
    try {
      getMakerIfReady()?.prepareForAppQuit();
    } finally {
      reapClaudeOrphansSync();
    }
  },
  'sync',
);
onQuit(
  'reap-codex-tool-trees',
  () => {
    reapCodexToolTreesSync();
  },
  'sync',
);
onQuit('auth-manager', () => authManager.dispose(), 'sync');
onQuit('windows-process-scan-workers', disposeWindowsProcessScanWorkers, 'sync');
onQuit('resource-usage-window', () => resourceUsageWindowController.dispose(), 'sync');
onQuit('rsb-window', () => rsbWindowController.dispose(), 'sync');
onQuit('sidebar-tab-windows', () => sidebarTabWindowsController.dispose(), 'sync');
onQuit('secondary-window-spare', () => {
  clearSecondaryWindowPrewarmTimer();
  disposeSecondaryWindowSpare();
}, 'sync');
onQuit('app-badge-clear', () => clearAllSessionAttention(), 'sync');
onQuit('session-drag-preview', () => disposeSessionDragPreview(), 'sync');
onQuit('input-devices', () => disposeInputDevices(), 'async');
onQuit('android-adb-kill-server', () => disposeAndroidAdb(), 'sync');
onQuit(
  'skillhub-auto-sync-listener',
  () => {
    disposeSkillhubAutoSyncAuthListener?.();
    disposeSkillhubAutoSyncAuthListener = null;
  },
  'sync',
);
onQuit(
  'provider-access-auth-listener',
  () => {
    disposeProviderAccessAuthListener?.();
    disposeProviderAccessAuthListener = null;
  },
  'sync',
);
let releaseQuitLaunchFence: (() => Promise<void>) | null = null;

let quitLaunchFenceRaised = false;

const FENCELESS_QUIT_RESWEEP_BUDGET_MS = 2_500;
const FENCELESS_QUIT_RESWEEP_INTERVAL_MS = 400;

let makerShutdownSettled = false;

onQuit(
  'pi-subagent-runners',
  async () => {
    if (hostClientMode) return;
    const agentHome = path.join(app.getPath('userData'), 'pi-agent-home');
    try {
      releaseQuitLaunchFence = await acquirePiSubagentLaunchFence(agentHome);
      quitLaunchFenceRaised = true;
    } catch (err) {
      piSubagentLog.warn('could not raise the Subagent launch fence before the quit sweep:', err);
    }
    {
      const stopped = await stopAllPiSubagentRunsForExit(agentHome, 2_500, {
        killBudgetMs: 3_000,
        hostPid: process.pid,
        killUnresponsiveRunners: true,
      });
      if (!stopped) {
        piSubagentLog.error(
          'PI Subagent runners survived stop and identity-verified kill on quit — ' +
            'runners this app could not confirm as stopped are still running with their ' +
            'inherited credentials',
        );
      }
    }
  },
  'async',
);
onQuit(
  'shutdown-maker',
  async () => {
    await schedulerQuit?.catch(() => {});
    const { piSessionFailures } = await shutdownMaker();
    if (piSessionFailures > 0) {
      piSubagentLog.error(
        `${piSessionFailures} PI session(s) failed to detach during quit — holding the ` +
          'launch fence, since a surviving parent could still start a durable runner',
      );
      return;
    }
    makerShutdownSettled = true;
  },
  'async',
);
onQuit('review-artifact-snapshots', cleanupActiveReviewArtifactSnapshots, 'async');
onQuit('lsp-pool', shutdownLspServerPool, 'async');
onQuit('orca-idle-watcher', () => stopOrcaIdleWatcher(), 'sync');
onQuit('pi-idle-release-watcher', () => stopPiIdleReleaseWatcher(), 'sync');
onQuit('im', async () => {
  const switchWithdrawn = () => installedHandoverSwitch()?.withdrawn() === true;
  const profileDir = resolveBusinessUserDataDir(app.getPath('userData'));
  let proceed: ReturnType<typeof pendingManagedRetirement>;
  try {
    proceed = switchWithdrawn() ? undefined : pendingManagedRetirement(profileDir, getActiveAppSession());
  } catch (error) {
    reopenAfterFailedSwitch();
    try { await stopImConnection('quit'); }
    catch (stopError) { throw new AggregateError([error, stopError], 'Managed retirement verification and IM shutdown failed'); }
    throw error;
  }
  if (!proceed && (hasManagedRetirement() || managedSwitchPostponed() || process.env.CINDY_MANAGED_HANDOVER === '1')) return stopImConnection('quit');
  if (!app.isPackaged || (!proceed && (!['darwin', 'linux'].includes(process.platform) || !process.argv.includes('--handover-to-host') || installedHandoverSwitch()?.outsideApplications?.() === true)) ||
      process.env.CINDY_HOST_API || (!proceed && await routineHandover.blocked())) return stopImConnection('quit');
  const customVersion = proceed ? undefined : prepareCustomVersionForHandoverWithRollback(profileDir, process.platform);
  if (customVersion && !customVersion.ready) return stopImConnection('quit');
  const linuxPaths = process.platform === 'linux' ? linuxCutoverPaths(app.getPath('appData'), CURRENT_CINDY_REGION) : undefined;
  const receiptPath = linuxPaths ? linuxPaths.receipt : path.join(profileDir, 'handover-reboot.sqlite');
  return retireDesktopTransports(profileDir, getActiveAppSession,
    () => app.hasSingleInstanceLock() && !isAppSessionBoundaryPending() && !switchWithdrawn(), () => stopImConnection('profile-handover'),
    linuxPaths, !!proceed).then(proceed, error => {
      if (!fs.existsSync(receiptPath)) {
        proceed?.restoreCustomVersionSelection?.();
        customVersion?.restoreIfAborted();
        if (proceed) reopenAfterFailedSwitch();
      }
      throw error;
    });
}, 'async');
onQuit(
  'pi-subagent-final-sweep',
  async () => {
    if (hostClientMode) return;
    const agentHome = path.join(app.getPath('userData'), 'pi-agent-home');
    try {
      if (!quitLaunchFenceRaised) {
        try {
          releaseQuitLaunchFence = await acquirePiSubagentLaunchFence(agentHome);
          quitLaunchFenceRaised = true;
        } catch (err) {
          piSubagentLog.warn(
            'could not raise the Subagent launch fence before the final quit sweep either:',
            err,
          );
        }
      }
      const stopped = await stopAllPiSubagentRunsForExit(agentHome, 1_000, {
        killBudgetMs: 1_500,
        hostPid: process.pid,
        killUnresponsiveRunners: true,
      });
      if (!stopped) {
        piSubagentLog.error(
          'PI Subagent runners appeared after the first quit sweep and could not be ' +
            'confirmed stopped — they are still running with their inherited credentials',
        );
      }
      if (!quitLaunchFenceRaised && !makerShutdownSettled) {
        const deadline = Date.now() + FENCELESS_QUIT_RESWEEP_BUDGET_MS;
        while (!makerShutdownSettled && Date.now() < deadline) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, FENCELESS_QUIT_RESWEEP_INTERVAL_MS).unref?.();
          });
          if (makerShutdownSettled) break;
          await stopAllPiSubagentRunsForExit(agentHome, 300, {
            killBudgetMs: 700,
            hostPid: process.pid,
            killUnresponsiveRunners: true,
          }).catch(() => false);
        }
      }
    } catch (err) {
      piSubagentLog.error('final PI Subagent quit sweep failed:', err);
    } finally {
      if (makerShutdownSettled) {
        const release = releaseQuitLaunchFence;
        releaseQuitLaunchFence = null;
        await release?.().catch(() => undefined);
      } else if (quitLaunchFenceRaised) {
        piSubagentLog.error(
          'parent shutdown was not confirmed complete on quit — holding the PI Subagent ' +
            'launch fence until this process exits so a still-live parent cannot start ' +
            'a durable runner nothing is left to reclaim',
        );
      } else {
        piSubagentLog.error(
          'quit ended with no PI Subagent launch fence and no proof the parent is down — ' +
            'a surviving parent could still publish a durable runner after the last scan, ' +
            'and it would keep running with the credentials it inherited',
        );
      }
    }
  },
  'post-async',
);
onQuit('pi-env', () => shutdownPiEnvironment(), 'post-async');
onQuit('codex-env', () => shutdownCodexEnvironment(), 'post-async');
onQuit('codex-proxy', () => disposeCodexProxy(), 'post-async');
onQuit('embedding-host', () => stopEmbeddingHost(), 'async');
onQuit('anthropic-compat-proxy', () => disposeAnthropicCompatProxy(), 'async');
onQuit('browser-runtime', () => disposeBrowserRuntime(), 'async');
onQuit('remote-file-browser', () => disposeRemoteFileBrowser(), 'async');
onQuit('html-previews', disposeHtmlPreviews, 'async');
onQuit('remote-ssh-pool', () => disposeRemoteSshPool(), 'post-async');
onQuit('hook-control', () => disposeHookControl(), 'sync');
onQuit('git-context', () => disposeGitContext(), 'async');

const stopPiUsageRecovery = onUsagePricingChanged(() => { void retryPendingPiUsageReceipts(); });
onQuit('pi-usage-recovery', stopPiUsageRecovery, 'sync');
if (!providerShare.legacyRetired) onQuit('provider-share-usage', flushProviderShareUsageStore, 'post-async');
onQuit('message-persistence', drainPersistQueue, 'post-async');
onQuit('db-client', async () => {
  await flushPluginTaskLifecycle();
  await flushPluginUsageLifecycle({ quitting: true });
  await flushSessionPiTurnUsage();
  await lifecycleDbClientManager.dispose('quit');
}, 'post-async');
onQuit('local-db-close', () => localDbCloseDb(), 'post-async');

if (startupGate.canRunPrimaryLifecycle) {
  installQuitHandler(16000);
  if (!app.isPackaged && process.platform === 'win32') {
    const stopQuitRequests = enableDesktopDevQuitRequests(() => app.quit());
    onQuit('dev-quit-requests', stopQuitRequests);
    process.once('exit', stopQuitRequests);
  }
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', (_event, hasVisibleWindows) => {
  if (!startupGate.canRunPrimaryLifecycle) return;
  if (isGlobalVoiceInputOverlayVisible()) return;
  if (!startupWindowCreationAllowed) return;
  const hasVisibleBusinessWindow = BrowserWindow.getAllWindows().some(
    (win) =>
      isAppContentWindow(win) &&
      !isPrewarmedSecondaryWindow(win) &&
      win.isVisible() &&
      !win.isMinimized(),
  );
  if (hasVisibleWindows !== false && hasVisibleBusinessWindow) return;
  if (!focusMainWindow()) {
    createWindow();
  }
});

async function imDefaultSettingsWire(channel?: ImDefaultSettingsChannel) {
  const ownerGeneration = getActiveAppSession().generation;
  const state = readImDefaultSettingsState(channel);
  const automaticModel = usesAutomaticImModel(state.value);
  const value = await projectImDefaultSettings(state.value, channel);
  if (isAppSessionBoundaryPending() || getActiveAppSession().generation !== ownerGeneration) {
    throwIpcError('INTERNAL', 'IM settings owner changed; retry loading settings');
  }
  return {
    ...value,
    automaticModel,
    isCustomized: state.isCustomized,
    customizedKeys: state.customizedKeys,
    defaults: state.defaults,
  };
}

function parseImDefaultSettingsChannel(raw: unknown): ImDefaultSettingsChannel | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isImDefaultSettingsChannel(raw)) {
    throwIpcError('INVALID_PARAMS', 'im default settings channel invalid');
  }
  return raw;
}

function subagentModelSettingsWire() {
  const state = readSubagentModelSettingsState();
  return {
    ...state.value,
    isCustomized: state.isCustomized,
    customizedKeys: state.customizedKeys,
    defaults: state.defaults,
  };
}

function parseSubagentModelSettingsPatch(raw: unknown): SubagentModelSettingsPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'subagent model settings patch required (object)');
  }
  const input = raw as Record<string, unknown>;
  const patch: SubagentModelSettingsPatch = {};
  for (const key of ['claudeCode', 'claudeCodeProviderId'] as const) {
    if (!(key in input)) continue;
    const value = input[key];
    if (!isValidSubagentModelIdInput(value)) {
      throwIpcError('INVALID_PARAMS', `subagent model ${key} must be a valid string or null`);
    }
    patch[key] = normalizeSubagentModelId(value);
  }
  if ('codexSmartSubagentRouting' in input) {
    if (typeof input.codexSmartSubagentRouting !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'subagent codexSmartSubagentRouting must be boolean');
    }
    patch.codexSmartSubagentRouting = input.codexSmartSubagentRouting;
  }
  return patch;
}

function silentEncryptedRetryWire() {
  const state = readSilentEncryptedRetrySettingsState();
  return {
    enabled: state.value.enabled,
    isCustomized: state.isCustomized,
    defaultEnabled: state.defaults.enabled,
  };
}

function sessionRuntimeFallbackWire() {
  const state = readSessionRuntimeFallbackSettingsState();
  return {
    enabled: state.value.enabled,
    isCustomized: state.isCustomized,
    defaultEnabled: state.defaults.enabled,
  };
}

function codexCompactionWire() {
  const state = readCodexCompactionState();
  return { enabled: state.value.serverEnabled !== false, isCustomized: state.isCustomized };
}

function compactionWire() {
  const state = readCompactionState();
  return {
    pct: state.value.claudeCodeAutoCompactPct,
    isCustomized: state.isCustomized,
    defaultPct: state.defaults.claudeCodeAutoCompactPct,
  };
}

function piCompactionWire() {
  const state = readPiCompactionState();
  return {
    pct: state.value.piAutoCompactPct,
    isCustomized: state.isCustomized,
    defaultPct: state.defaults.piAutoCompactPct,
  };
}

function gitSafetyWire() {
  const state = readGitSafetySettingsState();
  return {
    mode: state.value.mode,
    autoSnapshotEnabled: state.value.autoSnapshotEnabled,
    autoInitProjectGit: state.value.autoInitProjectGit,
    isCustomized: state.isCustomized,
    defaultMode: state.defaults.mode,
    defaultAutoSnapshotEnabled: state.defaults.autoSnapshotEnabled,
  };
}

export const bootstrapElectron = createDesktopReadyInitializer(
  app, startupGate.shouldRunAppReady, initializeReadyDesktop,
  !hostClientMode && app.hasSingleInstanceLock() ? {
    reports: getPreviousRunReports(),
    warn: async () => {
      if (isUnattendedCloudGuest()) {
        createLogger('startup-diagnostics').warn('previous instance is stalled; continuing startup on an unattended cloud computer');
        return;
      }
      try {
        await showStartupErrorBox(app, dialog, t('login.stalledInstance'));
      } catch {
        createLogger('startup-diagnostics').warn('could not show stalled instance warning');
      }
    },
  } : undefined,
);

if (
  typeof require === 'function' &&
  typeof module !== 'undefined' &&
  typeof __filename === 'string' &&
  require.cache != null &&
  require.cache[__filename] == null
) {
  require.cache[__filename] = module;
}

let stopIdleImMaintenance: (() => void) | undefined;
let stopBotCanonicalRotation: (() => void) | undefined;
let worktreeRuntimeCloseReady = false;
let lastWorktreeMaintenanceDb: ReturnType<typeof tryGetDbClient> = null;
const worktreeMaintenanceReadyWindows = new WeakSet<BrowserWindow>();

function startReadyWorktreeMaintenance(): void {
  if (hostClientMode) return;
  const isReady = () => !isQuitting && mainWindowRef !== null && !mainWindowRef.isDestroyed()
    && worktreeMaintenanceReadyWindows.has(mainWindowRef)
    && worktreeRuntimeCloseReady && getMakerIfReady() !== null && tryGetDbClient() !== null;
  if (!isReady()) return;
  stopIdleImMaintenance ??= startIdleWorktreeMaintenance(() => {
    const client = tryGetDbClient();
    if (!client || !isReady()) return null;
    return {
      client,
      assertCurrent() {
        if (!isReady() || isAppSessionBoundaryPending() || tryGetDbClient() !== client) throw new Error('Account changed');
      },
      hasBinding: (id, location) => hasActiveHookBinding(id, location),
      projectProtected: isProjectProtectedFromHibernation,
      hibernation: desktopHibernationPorts(),
      policy: () => getWorktreeAutoCleanupPolicy(),
    };
  });
  stopBotCanonicalRotation ??= startBotCanonicalRotationMaintenance(() => {
    const client = tryGetDbClient();
    if (!client || !isReady()) return null;
    const ownerScope = captureDataOwnerBroadcastScope();
    return {
      pendingHandoff: agentHandoffPending,
      ensureQueueRestored: id => ensureSchedulerQueueRestored(id),
      hasPendingInput: id => hasPendingSchedulerTargetInput(id),
      getScheduleReplyOrigins: () => scheduleReplyOrigins,
      onScheduleChanged: scheduleId => getSchedulerIfInitialized()?.emit('changed', { type: 'changed', scheduleId }),
      client,
      assertCurrent() {
        if (!isReady() || isAppSessionBoundaryPending() || tryGetDbClient() !== client) throw new Error('Account changed');
      },
      closeSession: async id => getMakerIfReady()?.closeSession(id),
      onSessionPatched: (sessionId, patch) => broadcastSessionPatched(sessionId, patch, ownerScope),
      onBotProfileChanged: botId => broadcastBotProfileChanged({ botId, change: 'updated' }),
      hasDraft: async id => (await getDesktopComposerDraft(id)).draft !== null,
      log: dbClientLog,
    };
  }, {
    log: dbClientLog,
    readSettings: async () => (await readHostCollaborationSettings(getUserDataDir())).botRotation,
  });
  startWorktreeRecycleMaintenance({
    isReady,
    onReady: async () => {
      const db = tryGetDbClient();
      if (!db || db === lastWorktreeMaintenanceDb) return;
      await auditRegisteredWorktrees().catch((error) =>
        dbClientLog.warn('worktree audit postponed', error),
      );
      if (!isReady() || tryGetDbClient() !== db) return;
      await WorktreePool.recoverPool().catch((error) =>
        dbClientLog.warn('worktree pool recovery postponed', error),
      );
      if (!isReady() || tryGetDbClient() !== db) return;
      await reconcileSavepointRefsForDeletedSessions().catch((error) =>
        dbClientLog.warn('savepoint reconcile postponed', error),
      );
      if (isReady() && tryGetDbClient() === db) {
        void runIdleWorktreeAutoCleanupIfEnabled().catch((error) =>
          dbClientLog.warn('idle worktree auto-cleanup postponed', error),
        );
      }
      if (tryGetDbClient() === db) lastWorktreeMaintenanceDb = db;
    },
    recycleCurrentSession: (sessionId, status) =>
      recycleSessionWorktreeForStatusChange(sessionId, status),
    onWorktreeChanged: broadcastWorktreeChanged,
    onAttemptComplete: async () => {
      await auditRegisteredWorktrees();
      broadcastWorktreeChanged('');
    },
  });
}

onQuit('cloud-login-window', () => cloudLoginWindowLifecycle.destroy(), 'sync');
onQuit('remote-desktop-viewer', () => remoteDesktopViewerWindows.dispose(), 'sync');
onQuit('device-terminal', () => deviceTerminalWindows.reset(), 'sync');
