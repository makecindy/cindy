import { getWechatSettings } from './wechatSettings';
import { createAttachmentSelection } from './attachmentSelectionCore';
import type { OrcaSavedTeamsApplyResult, OrcaSavedTeamsMutation, OrcaSavedTeamsOwner, OrcaSavedTeamsReadResult } from '@cindy/maker-shared/orca-saved-teams';
import type {
  OrcaBoardChangeEvent,
  OrcaBoardDeltaResponse,
  OrcaBoardErrorResponse,
  OrcaBoardLiveQueueResponse,
  OrcaBoardMessageDetailResponse,
  OrcaBoardPendingReviewsResponse,
  OrcaBoardSetTeamLinksResponse,
  OrcaBoardSnapshotResponse,
  OrcaPeerCollabSettingsView,
} from '@cindy/maker-shared/orca-peer-board-sync';
import type { BetaRecoveryAction, BetaRecoveryResult } from '../shared/betaRecovery';
import { FIRST_SERVICE_CONNECTION_ARGUMENT, HOST_CLIENT_MODE_ARGUMENT, HOST_SWITCH_ARGUMENT, SERVICE_SETUP_ARGUMENT, SERVICE_ACTIVE_ARGUMENT, type HostSwitchState } from '../shared/windowSlashCommands';
import { MCP_APP_RETENTION_V2_ARGUMENT } from '../shared/mcpAppRetentionFlag';
import { readNetworkFileKeyFromArgv } from '../shared/networkPath';
import { parseSettingsNavigationTarget, type SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import type { HostConnectionState } from '@cindy/maker-shared/host-event-stream';
import type { InterruptedAwaitingAnswer } from '../shared/interruptedTurn';
import { APP_PREFERENCE_REQUEST, APP_PREFERENCE_REPLY, APP_SETTINGS_CHANGED, type AppPreferenceControlBridge } from '../shared/appPreferenceControl.js';
import { cloudWindowBridges } from './cloudBridges';
import type { VoiceConversationApi } from '../shared/voiceConversation';
import { PERFORMANCE_TRACE_CHANNEL, PERFORMANCE_TRACE_EVENTS_CHANNEL, PERFORMANCE_TRACE_STATE_CHANNEL, type PerformanceTraceAPI, type PerformanceTraceState } from '../shared/performanceTrace';
import { createAccessibilitySupportBridge } from './accessibilitySupport';
import { createUnsentWorkBridge } from './unsentWorkBridge';
import { createWindowMemorySampleBridge } from './windowMemorySampleBridge';
import { formatMemorySampleError } from '../shared/rendererMemorySample';
import { createComposerClipboardBridge } from './composerClipboard';
import { createLiveScreenEmbedBridge, createLiveScreenRelayBridge } from './liveScreenEmbed';
import { createIpcFanOut, type IpcCallback } from './ipcFanOut';
import { createVoiceInputBridge } from './voiceInputBridge';
import { createWallpaperOcclusionBridge } from './wallpaperOcclusion';
import { createLatchedBooleanBridge } from './latchedBoolean';
import { SCREEN_LOCKED_CHANGE_CHANNEL } from '../shared/screenLock';
import { createWallpaperAssetsBridge } from './wallpaperAssets';
import { createPluginFontReader } from './appearanceSnapshot';
import type { CompanionImportApi, CompanionImportSelection } from '@cindy/maker-shared/companion-import';
import { createTaskMigrationBridge } from './taskMigration';
import type { PluginModelSelection } from '@cindy/device-link';
import type { WorktreeRecycleAction, WorktreeRecycleStatus } from '../shared/worktreeRecycle';
import type { ConfirmedGhostUninstall, GhostControlPointCandidate, GhostControlPointInfo, GhostPickerModel, GhostUnreadEntry, GhostStartTaskPointData, GhostStartTaskRouteResult } from '../shared/ghost';
import {
  SETUP_MIGRATION_IPC,
  type SetupMigrationApi,
  type SetupMigrationHostRequest,
  type SetupMigrationProgress,
} from '../shared/setupMigration';
import {
  FAVORITE_HOST_READY,
  FAVORITE_HOST_REQUEST,
  FAVORITE_HOST_REPLY,
  FAVORITE_HOST_CHANGED,
  type HostModelFavoritesApi,
  type HostNewMakerDefaultsApi,
  type ModelFavoritesHostApi,
} from '../shared/modelFavoritesSync';
import { invokeOpenPath } from './openPath';
import {
  AUTH_STARTUP_HINTS_SYNC_CHANNEL,
  type DesktopActiveOrgSplash,
  type DesktopAuthStartupHints,
} from '../shared/orgSplash';
import { REMOTE_PLUGIN_SETTINGS_STATUS } from '../shared/remotePluginSettings.js';
import {
  MAIN_CONFIRMATION_ANSWER_CHANNEL,
  MAIN_CONFIRMATION_DISMISSED_CHANNEL,
  MAIN_CONFIRMATION_READY_CHANNEL,
  MAIN_CONFIRMATION_REQUEST_CHANNEL,
  type MainConfirmationApi,
  type MainConfirmationChoice,
  type MainConfirmationRequest,
} from '../shared/mainConfirmation';
import {
  COPY_PNG_TO_CLIPBOARD_CHANNEL,
  READ_IMAGE_FROM_CLIPBOARD_CHANNEL,
  type CopyPngToClipboardParams,
} from '../shared/pngClipboard';
import {
  COPY_TEXT_TO_CLIPBOARD_CHANNEL,
  type CopyTextToClipboardParams,
} from '../shared/textClipboard';
import type { ByokGroupQuotaSnapshot, ByokRetryStatus, ByokStatus } from '../shared/modelAccess.js';
import type { LocalPluginOauthRequest, LocalPluginSecretRequest } from '../shared/pluginOauth';
import { REMOTE_VIEWER } from '../shared/remoteDesktopViewer';
import { DEVICE_TERMINAL } from '../shared/deviceTerminal';
import {
  parseWindowNavigationGestureEvent,
  WINDOW_NAVIGATION_GESTURE_CHANNEL,
  type WindowNavigationGestureEvent,
} from '../shared/navigationGestures';
import {
  LOGIN_ITEM_GET_CHANNEL,
  LOGIN_ITEM_SET_CHANNEL,
  type LoginItemState,
} from '../shared/loginItem';
import type { BotToolsetContext } from '../shared/botRemoteCapabilities';
import {
  STARTUP_GATE_STALL_CHANNEL,
  type StartupGateStallSnapshot,
} from '../shared/startupGateStall';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { createRemoteReadBridge } from './remoteReadBridge';
import { createRemoteControlConsentSubscriptions } from './remoteControlConsentSubscriptions';
import { createChatFolderUpload } from './chatFolderUpload';
import { DESKTOP_LOCAL, type RemoteDesktopApi } from '../shared/remoteDesktop';
import { AI_VIRTUAL_DISPLAY_LOCAL, type AiVirtualDisplayApi } from '../shared/aiVirtualDisplay';
import { LOCAL_NETWORK_LOCAL, type LocalNetworkApi, type LocalNetworkState } from '../shared/localNetwork';
import { SELF_HOSTED_RELAY_IPC, type SelfHostedRelayApi } from '../shared/selfHostedRelay';
import { DEVICE_LINK_INVOKE, DEVICE_LINK_PUSH, type DeviceLinkPeerLinksSnapshot, type KeepAwakePowerSource, type KeepAwakeState } from '../shared/deviceLinkIpc';
import { PROVIDER_SHARE_IPC, type ProviderShareCommand } from '../shared/providerShare';
import { PROVIDER_GROUP_IPC, type ProviderGroupCommand } from '../shared/providerGroup';
import type { MobileCodexRateLimitsResult, MobileCodexRateLimitResetResult } from '@cindy/maker-shared/device-link-contract';
import type { AppearanceSettings } from '../shared/appearanceSettings';
import type { DialogueWorkspaceSettingsState } from '../shared/dialogueWorkspaceSettings';
import type { BuddyWorkspaceSettingsState } from '../shared/buddyWorkspaceSettings';
import type {
  CreateProjectFromTaskInput,
  CreateProjectFromTaskResult,
  PreparedProjectFromTask,
  ProjectsRootState,
} from '../shared/projectsRoot';
import type { TaskExportDirectoryState } from '../shared/taskExportDirectory';
import type {
  CustomProviderUpdateOptions,
  CustomProviderUpdateResult,
} from '../shared/customProviderUpdate';
import { supportsBetaUpdateChannel } from '../shared/updateChannelCapability';
import { extractIpcError } from '../shared/ipcError';
import { macPermissionAppPath } from '../shared/macControlPermission';
import {
  isWindowsBackdropMaterial,
  readAttachedThemeModeFromArgv,
  readGpuFallbackFromArgv,
  readWindowBackdropMaterialFromArgv,
  WINDOW_BACKDROP_MATERIAL_CHANGED_CHANNEL,
} from '../shared/windowBackdrop';
import { isDeepLinkProviderConnectId } from '../shared/deepLinkSchemes';
import { isLocalPluginSnapshotId, isValidPluginResourceId } from '@cindy/plugin-protocol';
import {
  parseProjectOrderSnapshot,
  SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL,
  SIDEBAR_GET_PROJECT_ORDER_CHANNEL,
  SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL,
  type SyncedProjectOrderSnapshot,
} from '../shared/projectOrderSettings';
import type { SessionDragPreviewPalette } from '../shared/sessionDragPreview';
import {
  AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL,
  AGENT_ISLAND_GET_DISPLAY_OPTIONS_CHANNEL,
  AGENT_ISLAND_PREVIEW_SOUND_CHANNEL,
  AGENT_ISLAND_SELECT_SOUND_FILE_CHANNEL,
  AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL,
  AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL,
  AGENT_ISLAND_RESTORED_QUESTION_CARDS_CHANNEL,
  AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL,
  AGENT_ISLAND_SET_ENABLED_CHANNEL,
  AGENT_ISLAND_SET_MASCOT_SKIN_CHANNEL,
  AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL,
  AGENT_ISLAND_SET_LIVE_ACTIVITY_CHANNEL,
  AGENT_ISLAND_GET_LIVE_ACTIVITY_SUPPORT_CHANNEL,
  AGENT_ISLAND_SET_REMOTE_SESSIONS_CHANNEL,
  AGENT_ISLAND_SET_SIDEBAR_VISIBILITY_CHANNEL,
  AGENT_ISLAND_SET_COMPANION_CHATS_CHANNEL,
  AGENT_ISLAND_READ_COMPANION_CHAT_CHANNEL,
  type AgentIslandCompanionChatsInput,
  type AgentIslandCompanionChatRead,
  type AgentIslandSidebarVisibilityInput,
  AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL,
  AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL,
  type AgentIslandDisplayOption,
  type AgentIslandDisplayTarget,
  type AgentIslandMascotSkin,
  type AgentIslandRemoteSessionInput,
  type AgentIslandSessionActivity,
  type AgentIslandSoundChoice,
  type AgentIslandSoundSettings,
} from '../shared/agentIsland';
import type { AgentProxyTunnelState, SshHostAgentProxyPref } from '../shared/agentProxyConfig';
import {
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
} from '../shared/windowBehavior';
import {
  MENUBAR_GET_STATE_CHANNEL,
  MENUBAR_SET_ENABLED_CHANNEL,
  type MenubarState,
} from '../shared/menubarQuota';
import {
  AWAY_GUARD_CHOOSE_CUSTOM_IMAGE_CHANNEL,
  AWAY_GUARD_CLEAR_CUSTOM_IMAGE_CHANNEL,
  AWAY_GUARD_GET_STATE_CHANNEL,
  AWAY_GUARD_PREVIEW_CHANNEL,
  AWAY_GUARD_SET_APPEARANCE_CHANNEL,
  AWAY_GUARD_SET_DELAY_CHANNEL,
  AWAY_GUARD_SET_ENABLED_CHANNEL,
  type AwayGuardAppearance,
  type AwayGuardDelaySeconds,
  type AwayGuardPreviewResult,
  type AwayGuardState,
} from '../shared/awayGuard';
import {
  CODEX_MICRO_GUARD_GET_STATE_CHANNEL,
  CODEX_MICRO_GUARD_RECOVER_CHANNEL,
  CODEX_MICRO_GUARD_SET_ENABLED_CHANNEL,
  CODEX_MICRO_GUARD_STATE_CHANGED_CHANNEL,
  type CodexMicroGuardState,
} from '../shared/codexMicroGuard';
import {
  WORKLOUDER_CODEX_ACTION_CHANNEL,
  WORKLOUDER_CODEX_GET_STATE_CHANNEL,
  WORKLOUDER_CODEX_PREVIEW_INPUT_CHANNEL,
  WORKLOUDER_CODEX_OPEN_INPUT_MONITORING_CHANNEL,
  WORKLOUDER_CODEX_PROBE_CHANNEL,
  WORKLOUDER_CODEX_PUBLISH_TASKS_CHANNEL,
  WORKLOUDER_CODEX_SET_LAYOUT_PREVIEW_CHANNEL,
  type WorkLouderCodexPublishedTask,
  WORKLOUDER_CODEX_RESET_SETTINGS_CHANNEL,
  WORKLOUDER_CODEX_SET_SETTINGS_CHANNEL,
  WORKLOUDER_CODEX_STATE_CHANGED_CHANNEL,
  type WorkLouderAccessoriesState,
  type WorkLouderCodexPreviewInput,
  type WorkLouderCodexRendererAction,
  type WorkLouderCodexSettingsPatch,
  type WorkLouderModel,
} from '../shared/workLouderCodex';
import {
  XBOX_GAMEPAD_GET_STATE_CHANNEL,
  XBOX_GAMEPAD_PREVIEW_INPUT_CHANNEL,
  XBOX_GAMEPAD_PROBE_CHANNEL,
  XBOX_GAMEPAD_RESET_SETTINGS_CHANNEL,
  XBOX_GAMEPAD_SET_LAYOUT_PREVIEW_CHANNEL,
  XBOX_GAMEPAD_SET_SETTINGS_CHANNEL,
  XBOX_GAMEPAD_STATE_CHANGED_CHANNEL,
  type GamepadAccessoriesState,
  type GamepadFamily,
  type XboxGamepadPreviewInput,
  type XboxGamepadSettingsPatch,
} from '../shared/xboxGamepad';
import {
  ANALYTICS_SETTINGS_CHANGE_CHANNEL,
  type AnalyticsSettingsPayload,
} from '../shared/analyticsSettings';
import {
  AUTO_DIAGNOSTICS_DEFAULT_SOURCES,
  LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL,
  STRUCTURED_DIAGNOSTICS_STATUS_CHANGE_CHANNEL,
  type AutoDiagnosticsDefaultSource,
  type CrashSummaryUploadResult,
  type LogUploadPreviewPayload,
  type LogUploadResult,
  type LogUploadSettingsPayload,
  type ManualLogUploadOptions,
  type RendererStructuredDiagnosticInput,
  type StructuredDiagnosticsPreviewPayload,
  type StructuredDiagnosticsReceipt,
  type StructuredDiagnosticsStatusPayload,
} from '../shared/logUpload';
import { SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL } from '../shared/selectionContextMenu';
import {
  PROCESS_MONITOR_SAMPLE_CHANNEL,
  PROCESS_MONITOR_SUBSCRIBE_CHANNEL,
  PROCESS_MONITOR_TERMINATE_CHANNEL,
  PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL,
  type ProcessMonitorSample,
  type TerminateAgentProcessRequest,
  type TerminateAgentProcessResult,
} from '../shared/processMonitor';
import { MENUBAR_DEVICE_ICON_PREFS_CHANNEL } from '../shared/menubarDeviceIcons';
import { RESOURCE_USAGE_WINDOW_OPEN_CHANNEL, RESOURCE_USAGE_WINDOW_SESSION_CHANNEL } from '../shared/resourceUsageWindow';
import {
  APP_ATTENTION_COUNT_CHANNEL,
  SESSION_ATTENTION_CLEARED_CHANNEL,
  SESSION_ATTENTION_MARKED_CHANNEL,
  SESSION_MANUAL_UNREAD_LIST_CHANNEL,
  type MarkSessionUnreadResult,
} from '../shared/sessionAttention';
import {
  type ApplicationMenuCommand,
  isApplicationMenuCommand,
} from '../shared/applicationMenuCommands';
import type {
  LocalThemeOpenDirResult,
  LocalThemeRemoveResult,
  LocalThemesResult,
  LocalThemeWriteRequest,
  LocalThemeWriteResult,
} from '../shared/local-themes';
import type { LocalThemeImportResult } from '../shared/theme-import/types';
import type { CindyFileOpenRequest, CindyFileOpenResult, PendingCindyFileInstall } from '../shared/cindyFile';
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, isLocalePreference, type LocalePreference, type SupportedLocale } from '../shared/locale';
import type { RawReleaseNotes } from '../shared/releaseNotesContent';
import {
  MODEL_ACCESS_STATUS_CHANNEL,
  type ModelAccessStatus as ModelAccessStatusPayload,
} from '../shared/modelAccess';
import type {
  ImDefaultSettingsChannel,
  ImDefaultSettingsPatch,
  ImDefaultSettingsState,
} from '../shared/imDefaultSettings';
import type {
  ImChatSettingsChannel,
  ImChatSettingsList,
  ImChatSettingsPatch,
  ImChatSettingsView,
} from '../shared/imChatSettings';
import type { ImExistingTasksFollowResult, ImExistingTasksView } from '../shared/imExistingTasks';
import type {
  SubagentModelSettingsPatch,
  SubagentModelSettingsState,
  SubagentModelSettingsWriteResult,
} from '../shared/subagentModelSettings';
import type {
  AuxiliaryModelSettingsPatch,
  AuxiliaryModelSettingsState,
} from '../shared/auxiliaryModelSettings';
import type { AuxiliaryModelHealth } from '../shared/auxiliaryModelHealth';
import {
  isModelVisibilityLegacyOwnerClaim,
  type ModelVisibilityLegacyOwnerClaim,
} from '../shared/modelVisibility';
import {
  isSidebarGhostId,
  isSidebarLegacyRendererOwnerClaim,
  isSidebarSettingsSnapshot,
  type SidebarLegacyRendererOwnerClaim,
  type SidebarPinnedOrderMutation,
  type SidebarSettingsSnapshot,
} from '../shared/sidebarSettings';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../shared/dataOwnerPush';
import {
  isGuestAdoptionProgress,
  type GuestAdoptionOffer,
  type GuestAdoptionProgress,
  type GuestAdoptionRequest,
} from '../shared/guestAdoption';
import { workerPrefsOwnerScopeKey } from './workerPrefsOwnerScope';
import type { UtilityTextFailure } from '../shared/utilityTextResult';
import { DB_SLIMMING_STARTUP_PROGRESS_CHANGED_CHANNEL } from '../shared/localDbMaintenance';
import { DB_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL } from '../shared/localDbMigration';
import type { BrowserBackendHealth, BrowserBackendRecoveryResult } from '../shared/browserBackend';
import type {
  ReviewBranchDiffData,
  ReviewCommitDiffData,
  ReviewCommitListData,
  ReviewCommitRequest,
  ReviewCommitResult,
  ReviewData,
  ReviewDirtySummary,
  ReviewReposResult,
  FileDiff,
  ReviewFileDiffData,
  ReviewFileDiffRequest,
  ReviewFileTarget,
  ReviewHunkOperationRequest,
  ReviewImagePreviewData,
  ReviewMarkdownPreviewData,
  ReviewPushConfirmForce,
  ReviewPushResult,
  ReviewStageOperationResult,
} from '../shared/gitReviewWire';
import type {
  RsbWindowCommandRouteRequest,
  RsbWindowCommandRouteResult,
  RsbWindowContext,
  RsbWindowTabHandoff,
} from '../shared/rightSidebarWindow';
import {
  RSB_WINDOW_COMMAND_CHANNEL,
  RSB_WINDOW_CONTEXT_CHANGED_CHANNEL,
  RSB_WINDOW_STATE_CHANGED_CHANNEL,
  RSB_WINDOW_TAB_HANDOFF_CHANNEL,
} from '../shared/rightSidebarWindow';
import {
  SECONDARY_WINDOW_ASSIGN_CHANNEL,
  SECONDARY_WINDOW_CLAIM_RIGHT_SIDEBAR_CHANNEL,
  SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL,
  SECONDARY_WINDOW_PRESENTATION_READY_CHANNEL,
  SECONDARY_WINDOW_RENDERER_READY_CHANNEL,
  SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL,
  type SecondaryWindowAssignment,
  type SecondaryWindowRightSidebarClaimResult,
  type SecondaryWindowRightSidebarHandoffPayload,
  type SecondaryWindowYieldRightSidebarPayload,
} from '../shared/secondaryWindow';
import type {
  SidebarTabReturnedPayload,
  SidebarTabWindowFocusOptions,
  SidebarTabWindowFocusResult,
  SidebarTabWindowOpenRequest,
  SidebarTabWindowsState,
} from '../shared/sidebarTabWindow';
import {
  RSB_NATIVE_POPUP_CLAIM_CHANNEL,
  RSB_NATIVE_POPUP_CLOSE_CHANNEL,
  RSB_NATIVE_POPUP_COMMAND_CHANNEL,
  RSB_NATIVE_POPUP_EVENT_CHANNEL,
  RSB_NATIVE_POPUP_SET_BOUNDS_CHANNEL,
  type RsbNativePopupBounds,
  type RsbNativePopupClaimInput,
  type RsbNativePopupClaimResult,
  type RsbNativePopupCommand,
  type RsbNativePopupEvent,
} from '../shared/rsbNativePopup';
import type {
  DesktopAccountDeletionAvailabilityResult,
  DesktopAccountDeletionChallengeResult,
  DesktopAccountDeletionConfirmInput,
  DesktopAccountDeletionConfirmResult,
  DesktopAccountDeletionStatusResult,
  AccountLeavePreview,
  SharedExecutionConfirmation,
  DesktopAccountSwitcherSnapshot,
  DesktopContactChangeAvailability,
  DesktopContactChangeCodeSent,
  DesktopContactChangeCompleted,
  DesktopContactChangeResult,
  DesktopContactChangeVerified,
  DesktopLoginAction,
  DesktopLoginActionResult,
  DesktopQrHandoffDecisionResult,
  DesktopQrHandoffResult,
  DesktopQrHandoffStateResult,
} from '../shared/authIpc';
import { BILLING_INVOKE, type BillingRendererApi } from '../shared/billing';
import {
  REGION_SCREENSHOT_COMPOSE_CHANNEL,
  type RegionScreenshotComposeRequest,
  type RegionScreenshotComposeTarget,
} from '../shared/regionScreenshot';
import {
  REMOTE_PRECREATED_WORKTREE_LEDGER_CHANNELS,
  type PendingRemotePrecreatedWorktree,
  type PendingRemotePrecreatedWorktreeTarget,
  type RemotePrecreatedWorktreeLedgerSnapshot,
} from '../shared/remotePrecreatedWorktreeLedger';



type ApplicationMenuLocale = SupportedLocale;

function isApplicationMenuLocale(value: unknown): value is ApplicationMenuLocale {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value);
}

function readInitialPreferredSystemLocale(): ApplicationMenuLocale {
  try {
    const locale = ipcRenderer.sendSync('app-locale:get-preferred-system-locale-sync');
    return isApplicationMenuLocale(locale) ? locale : DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

type DiscordBotChannelAccessWire = import('../shared/botImConnection').BotImDiscordChannelAccess;
type DiscordBotChannelListingWire = {
  status:
    | { kind: 'idle' }
    | { kind: 'connecting' }
    | { kind: 'connected'; appId: string }
    | { kind: 'conflict'; appId: string }
    | { kind: 'error'; reason: string };
  guilds: Array<{
    id: string;
    name: string;
    channels: Array<{
      id: string;
      name: string;
      permissions: {
        view: boolean;
        send: boolean;
        readHistory: boolean;
        embed: boolean;
        attachFiles: boolean;
        sendInThreads: boolean;
      };
    }>;
  }>;
};
type DiscordBotSessionAuthCheckWire = {
  ok: boolean;
  missing: 'gateway-key' | 'agent-oauth' | 'provider-key' | 'provider-disconnected' | null;
  agentKind: 'claude-code' | 'codex' | 'pi';
  model: string;
  providerId: string | null;
  providerLabel: string | null;
};

type LocalDbSessionListOptions = {
  before?: { updatedAt: number; id: string };
  ids?: string[];
  includePinned?: boolean;
  fresh?: boolean;
  usageHistory?: boolean;
};
type LocalDbSessionListRegularOptions = Omit<LocalDbSessionListOptions, 'usageHistory'> & {
  usageHistory?: false | undefined;
};
type LocalDbSessionListUsageOptions = Omit<LocalDbSessionListOptions, 'usageHistory'> & {
  usageHistory: true;
};
type LocalDbSessionListResult =
  | import('../renderer/lib/ccAgent.types').Session[]
  | import('../renderer/lib/ccAgent.types').UsageHistorySession[];

function listLocalDbSessions(
  limit?: number,
  status?: string,
  options?: LocalDbSessionListRegularOptions,
): Promise<import('../renderer/lib/ccAgent.types').Session[]>;
function listLocalDbSessions(
  limit?: number,
  status?: string,
  options?: LocalDbSessionListUsageOptions,
): Promise<import('../renderer/lib/ccAgent.types').UsageHistorySession[]>;
function listLocalDbSessions(
  limit?: number,
  status?: string,
  options?: LocalDbSessionListOptions,
): Promise<LocalDbSessionListResult>;
function listLocalDbSessions(
  limit?: number,
  status?: string,
  options?: LocalDbSessionListOptions,
): Promise<LocalDbSessionListResult> {
  return ipcRenderer.invoke(
    'local-db:sessions:list',
    limit,
    status,
    options,
  ) as Promise<LocalDbSessionListResult>;
}
type TelegramBotStatusWire =
  | { kind: 'idle' }
  | { kind: 'connecting' }
  | { kind: 'connected'; appId: string }
  | { kind: 'conflict'; appId: string }
  | { kind: 'offline'; appId: string }
  | {
      kind: 'error';
      reason: string;
      code?: 'invalid-token' | 'provider-api' | 'network' | 'secret-unavailable';
    };


const fanOutLocalDbRuntimeCorruption = createIpcFanOut('local-db:runtime-corruption');
const fanOutLocalDbGuestAdoptionProgress = createIpcFanOut('local-db:guest-adoption-progress');
const fanOutUpdateStatus = createIpcFanOut('update-status');
const fanOutHostBotReadStateChanged = createIpcFanOut('local-db:bots:read-state:changed');
const fanOutSkillhubLocalStateChanged = createIpcFanOut('skillhub:local-state-changed');
const fanOutDatabaseSizeWarningChanged = createIpcFanOut('database-size-warning:changed');
const fanOutDbSlimmingStartupProgress = createIpcFanOut(
  DB_SLIMMING_STARTUP_PROGRESS_CHANGED_CHANNEL,
);
const fanOutDbMigrationStartupProgress = createIpcFanOut(
  DB_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL,
);
const startHostMigration: import('../shared/localDbMigration').ObserveHostMigration = receive => {
  const id = crypto.randomUUID();
  let seq = -1;
  let closed = false;
  const off = fanOutDbMigrationStartupProgress((data, subscription) => {
    const frame = data as import('../shared/localDbMigration').MigrationFrame;
    if (closed || id !== subscription || !Number.isSafeInteger(frame.seq) || frame.seq <= seq) return;
    seq = frame.seq;
    closed = frame.done || !!frame.unavailable;
    receive(frame);
  });
  void ipcRenderer.invoke('local-db:migration:startup-progress', id).catch(() => {
    if (!closed) receive({ seq: ++seq, done: false, unavailable: true, progress: null });
    closed = true;
  });
  return () => {
    closed = true;
    off();
    void ipcRenderer.invoke('local-db:migration:startup-progress', id, true).catch(() => {});
  };
};

const migrationListeners = new Set<Parameters<typeof startHostMigration>[0]>();
let stopHostMigration: (() => void) | undefined;
function observeHostMigration(receive: Parameters<typeof startHostMigration>[0], renew = true) {
  migrationListeners.add(receive);
  if (renew || !stopHostMigration) {
    stopHostMigration?.();
    stopHostMigration = startHostMigration(frame => { for (const listener of migrationListeners) listener(frame); });
  }
  return () => {
    migrationListeners.delete(receive);
    if (!migrationListeners.size) { stopHostMigration?.(); stopHostMigration = undefined; }
  };
}

const fanOutUpdateChannelSettings = createIpcFanOut('update-channel-settings');
const fanOutWindowBackdropMaterialChanged = createIpcFanOut(
  WINDOW_BACKDROP_MATERIAL_CHANGED_CHANNEL,
);
const fanOutHostOrcaMembers = createIpcFanOut('host-client:orca-members-changed');
const fanOutOrcaSavedTeamsChanged = createIpcFanOut('maker:orca-saved-teams:changed');
const fanOutOrcaPeerBoardChanged = createIpcFanOut('maker:orca-peer-collab:board-changed');
const fanOutOrcaWorkerChanged = createIpcFanOut('maker:orca:worker-changed');
const fanOutRsbWindowStateChanged = createIpcFanOut(RSB_WINDOW_STATE_CHANGED_CHANNEL);
const fanOutRsbWindowContextChanged = createIpcFanOut(RSB_WINDOW_CONTEXT_CHANGED_CHANNEL);
const fanOutRsbWindowCommand = createIpcFanOut(RSB_WINDOW_COMMAND_CHANNEL);
const fanOutRsbWindowTabHandoff = createIpcFanOut(RSB_WINDOW_TAB_HANDOFF_CHANNEL);
const fanOutSidebarTabWindowStateChanged = createIpcFanOut(
  'maker:sidebar-tab-window:state-changed',
);
const fanOutSidebarTabWindowTabReturned = createIpcFanOut('maker:sidebar-tab-window:tab-returned');
const fanOutRightSidebarTabsChanged = createIpcFanOut('maker:right-sidebar-tabs:changed');
const fanOutBinaryDownloadProgress = createIpcFanOut('binary-download-progress');
const fanOutComputerDriverUpdateProgress = createIpcFanOut('computer-driver-update-progress');
const fanOutComputerPermissionGuideCancelled = createIpcFanOut(
  'maker:computer:permission-guide-cancelled',
);
const fanOutComputerPermissionGuideStatusChanged = createIpcFanOut(
  'maker:computer:permission-guide-status-changed',
);
const fanOutAppUpdateProgress = createIpcFanOut('app-update-progress');
const fanOutWorktreeChanged = createIpcFanOut('worktree:changed');
const fanOutWorktreeProvisioningChanged = createIpcFanOut('worktree:provisioning:changed');
const fanOutWorktreeCreateProgress = createIpcFanOut('worktree:create-progress');
const fanOutAuthStateChange = createIpcFanOut('auth:state-change');
const selectedAttachments = process.argv.includes(HOST_CLIENT_MODE_ARGUMENT)
  ? createAttachmentSelection(file => webUtils.getPathForFile(file)) : null;
if (selectedAttachments) fanOutAuthStateChange(() => selectedAttachments.clear());
const fanOutAuthSessionExpired = createIpcFanOut('auth:session-expired');
const fanOutAnalyticsSettingsChange = createIpcFanOut(ANALYTICS_SETTINGS_CHANGE_CHANNEL);
const fanOutFullscreenChange = createIpcFanOut('fullscreen-change');
const fanOutWindowMaximizedChange = createIpcFanOut('window-maximized-change');
const fanOutWindowHiddenChange = createIpcFanOut('window-hidden-change');
const fanOutWindowNavigationGesture = createIpcFanOut(WINDOW_NAVIGATION_GESTURE_CHANNEL);
const fanOutApplicationMenuCommand = createIpcFanOut('app-menu:command');
const fanOutLegacyMigrationState = createIpcFanOut('legacy-migration:state');
const fanOutCorruptionRestored = createIpcFanOut('local-db:corruption-restored');
const fanOutPluginRemovalNoticeAvailable = createIpcFanOut(
  'plugin-market:removal-notice-available',
);
const fanOutPluginUpdateConsentHoldsChanged = createIpcFanOut(
  'plugin-market:update-consent-holds-changed',
);
const fanOutPluginInstallProgress = createIpcFanOut('plugin-market:install-progress');
const fanOutSchemaDriftWarning = createIpcFanOut('local-db:schema-drift-warning');
const fanOutProjectAliasesChanged = createIpcFanOut('local-db:project-aliases:changed');
const fanOutProjectImportsChanged = createIpcFanOut('sidebar-settings:project-imports-changed');
const fanOutSessionImportProgress = createIpcFanOut('session-import:progress');
const fanOutSidebarPinnedOrderChanged = createIpcFanOut('sidebar-settings:pinned-order-changed');
const fanOutSidebarHiddenProjectKeysChanged = createIpcFanOut(
  'sidebar-settings:hidden-project-keys-changed',
);
const fanOutSidebarHiddenMainViewGhostIdsChanged = createIpcFanOut(
  'sidebar-settings:hidden-main-view-ghost-ids-changed',
);
const fanOutSidebarProjectOrderChanged = createIpcFanOut(SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL);
const fanOutFileBrowserEvent = createIpcFanOut('maker:file-browser:event');
const fanOutFileBrowserTransfer = createIpcFanOut('maker:file-browser:transfer');
const fanOutSearchEvent = createIpcFanOut('maker:search:event');
const fanOutNotificationFocusSession = createIpcFanOut('notification:focus-session');
const fanOutSessionAttentionCleared = createIpcFanOut(SESSION_ATTENTION_CLEARED_CHANNEL);
const fanOutSessionAttentionMarked = createIpcFanOut(SESSION_ATTENTION_MARKED_CHANNEL);
const fanOutDeepLinkNavigate = createIpcFanOut('deep-link:navigate');
const fanOutRsbBrowserPopup = createIpcFanOut('rsb:browser-popup');
const fanOutRsbNativePopupEvent = createIpcFanOut(RSB_NATIVE_POPUP_EVENT_CHANNEL);
const fanOutTerminalData = createIpcFanOut('terminal:data');
const fanOutTerminalExit = createIpcFanOut('terminal:exit');
const fanOutTerminalRecover = createIpcFanOut('terminal:recover');
const fanOutRsbBrowserFocusUrlBar = createIpcFanOut('rsb:browser-focus-url-bar');
const fanOutRsbBrowserCommand = createIpcFanOut('rsb:browser-command');
const fanOutRsbBrowserBridgePin = createIpcFanOut('rsb-browser-bridge:pin');
const fanOutRsbBrowserBridgeUnpin = createIpcFanOut('rsb-browser-bridge:unpin');
const fanOutRsbBrowserBridgeResourceEvent = createIpcFanOut('rsb-browser-bridge:resource-event');
const fanOutRsbBrowserBridgeAutomationFeedback = createIpcFanOut('rsb-browser-bridge:automation-feedback');
const fanOutProcessMonitorSample = createIpcFanOut(PROCESS_MONITOR_SAMPLE_CHANNEL);
const fanOutRsbBrowserBridgeTabOpRequest = createIpcFanOut('rsb-browser-bridge:tab-op-request');
const fanOutGitContextChanged = createIpcFanOut('git-context:changed');
const fanOutGitContextPrRefsChanged = createIpcFanOut('git-context:pr-refs-changed');
const fanOutGitContextPrStatusChanged = createIpcFanOut('git-context:pr-status-changed');
const fanOutGithubConnected = createIpcFanOut('git-context:github-connected');
const fanOutGithubSetupOpen = createIpcFanOut('git-context:github-setup:open');
const fanOutSystemTransientNetworkError = createIpcFanOut('system:transient-network-error');
const fanOutMainRendererOomRecovery = createIpcFanOut('main-renderer:oom-recovered');
const fanOutFindInPageResult = createIpcFanOut('find-in-page:result');
const fanOutSelectionContextMenuAddToChat = createIpcFanOut(
  SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL,
);
const fanOutUsageSessionSpendChanged = createIpcFanOut('usage:session-spend-changed');
const fanOutUsageSessionTokensChanged = createIpcFanOut('usage:session-tokens-changed');
const fanOutUsageMessageTurnCost = createIpcFanOut('usage:message-turn-cost');
const fanOutUsageMessageModelMismatch = createIpcFanOut('usage:message-model-mismatch');
const fanOutFeishuBotStatusChange = createIpcFanOut('feishuBot:status-change');
const fanOutFeishuBotConflict = createIpcFanOut('feishuBot:conflict');
const fanOutFeishuBotRegistrationStatus = createIpcFanOut('feishuBot:registration-status');
const fanOutDiscordBotStatusChange = createIpcFanOut('discordBot:status-change');
const fanOutTelegramBotStatusChange = createIpcFanOut('telegramBot:status-change');
const fanOutDingTalkBotStatusChange = createIpcFanOut('dingtalkBot:status-change');
const fanOutDingTalkBotOwnerChange = createIpcFanOut('dingtalkBot:owner-change');
const fanOutWecomBotStatusChange = createIpcFanOut('wecomBot:status-changed');
const fanOutWecomBotRegistrationStatus = createIpcFanOut('wecomBot:registration-status');
const fanOutWechatBotStateChange = createIpcFanOut('wechatBot:state-changed');
const fanOutWechatChannelSettingsChange = createIpcFanOut('wechatBot:channel-settings-changed');
const fanOutAppShortcutsChanged = createIpcFanOut('app-shortcuts:changed');
const fanOutLocalThemesChanged = createIpcFanOut('local-themes:changed');
const fanOutLayoutChanged = createIpcFanOut('layout:changed');
const fanOutRetirementOpen = createIpcFanOut('ghosts:retirement-open');
const fanOutGithubPluginReleaseProgress = createIpcFanOut('ghosts:github-release:progress');
const fanOutGhostsChanged = createIpcFanOut('ghosts:changed');
const fanOutGhostUiPromptsChanged = createIpcFanOut('ghosts:ui-prompts-changed');
const fanOutGhostWorkdirPrefsChanged = createIpcFanOut('ghosts:workdir-prefs-changed');
const fanOutGhostErrandPrefsChanged = createIpcFanOut('ghosts:errand-prefs-changed');
const fanOutPluginPublisherProgress = createIpcFanOut('plugin-publisher:progress');
const fanOutPluginPublisherConfirm = createIpcFanOut('plugin-publisher:confirm');
const fanOutGhostSetupNavigate = createIpcFanOut('maker:plugin-setup:navigate');
const fanOutGhostRecentUsageChanged = createIpcFanOut('ghosts:recent-usage-changed');
const fanOutGhostInstallRequested = createIpcFanOut('ghosts:install-requested');
const fanOutGhostRuntimeChanged = createIpcFanOut('ghosts:runtime-changed');
const fanOutGhostLibraryReplaced = createIpcFanOut('ghosts:library-replaced');
const fanOutGhostPreviewMedia = createIpcFanOut('ghosts:preview-media');
const fanOutGhostCardUpdated = createIpcFanOut('ghosts:card-updated');
const fanOutGhostCardPending = createIpcFanOut('ghosts:card-pending');
const fanOutGhostSessionActivity = createIpcFanOut('ghosts:session-activity');
const fanOutGhostMessageBlocked = createIpcFanOut('ghosts:user-message-blocked');
const fanOutGhostMessageRewritten = createIpcFanOut('ghosts:user-message-rewritten');
const fanOutGhostAssistantRewritten = createIpcFanOut('ghosts:assistant-message-rewritten');
const fanOutGhostAssistantPending = createIpcFanOut('ghosts:assistant-message-pending');
const fanOutGhostHookFused = createIpcFanOut('ghosts:hook-fused');
const fanOutGhostNotify = createIpcFanOut('ghosts:notify');
const fanOutRemoteSettingsDirectory = createIpcFanOut('device-link:plugin-settings:directory');
const fanOutRemoteSettingsStatus = createIpcFanOut(REMOTE_PLUGIN_SETTINGS_STATUS);
const fanOutGhostBadge = createIpcFanOut('ghosts:badge');
const fanOutGhostUnreadSnapshot = createIpcFanOut('ghosts:unread-snapshot');
const fanOutGhostConfirmRequest = createIpcFanOut('ghosts:confirm-request');
const fanOutGhostConfirmDismissed = createIpcFanOut('ghosts:confirm-dismissed');
const fanOutGhostFormRequest = createIpcFanOut('ghosts:form-request');
const fanOutGhostFormDismissed = createIpcFanOut('ghosts:form-dismissed');
const fanOutGhostModelPickerRequest = createIpcFanOut('ghosts:model-picker:request');
const fanOutGhostModelPickerDismissed = createIpcFanOut('ghosts:model-picker:dismissed');
const fanOutForgeOidcInstallConfirmRequest = createIpcFanOut('forge-oidc-install:confirm-request');
const fanOutForgeOidcInstallConfirmDismissed = createIpcFanOut('forge-oidc-install:confirm-dismissed');
const fanOutGhostInstallConsentRequest = createIpcFanOut('ghosts:install-consent:request');
const fanOutGhostInstallConsentDismissed = createIpcFanOut('ghosts:install-consent:dismissed');
const fanOutGhostPreviewOpen = createIpcFanOut('ghosts:preview-open');
const fanOutGhostTaskViewOpen = createIpcFanOut('ghosts:task-view-open');
const fanOutGhostScheduleDraft = createIpcFanOut('ghosts:schedule-draft');
const fanOutRemoteSshStatus = createIpcFanOut('maker:remote-ssh:status-changed');
const fanOutRemoteSshHosts = createIpcFanOut('maker:remote-ssh:hosts-changed');
const fanOutRemoteSshInstallProgress = createIpcFanOut('maker:remote-ssh:install-progress');
const fanOutRemoteSshSilentInstallStatus = createIpcFanOut(
  'maker:remote-ssh:silent-install-status',
);
const fanOutRemoteSshCcMgrUpgradeAvailable = createIpcFanOut(
  'maker:remote-ssh:cc-mgr-upgrade-available',
);
const fanOutHookControlStatus = createIpcFanOut('maker:hook-control:status-changed');
const fanOutHookControlSharedPrefs = createIpcFanOut('maker:hook-control:shared-prefs-changed');
const fanOutHookControlTelegramBehavior = createIpcFanOut(
  'maker:hook-control:telegram-behavior-changed',
);
const fanOutHookControlWorkspaceProviderSource = createIpcFanOut(
  'maker:hook-control:workspace-provider-source-changed',
);

const fanOutHostConnection = createIpcFanOut('host-client:connection');
const fanOutMakerEvent = createIpcFanOut('maker:event');
const fanOutMakerAgentsChanged = createIpcFanOut('maker:agents:changed');
const fanOutMakerTurnChangeSetUpdated = createIpcFanOut('maker:turn-change-set:updated');
const fanOutMakerStatusChanged = createIpcFanOut('maker:status-changed');
const fanOutMakerAuxiliaryModelHealthChanged = createIpcFanOut('maker:auxiliary-model-health');
const fanOutMakerInputProjection = createIpcFanOut('maker:input:projection');
const fanOutMakerInteractionRequest = createIpcFanOut('maker:interaction-request');
const fanOutMakerInteractionDismissed = createIpcFanOut('maker:interaction-dismissed');
const fanOutMakerAuthStateChanged = createIpcFanOut('maker:auth:state-changed');
const fanOutPluginEnginesChanged = createIpcFanOut('maker:plugin-engines-changed');
const fanOutMakerAuthLoginProgress = createIpcFanOut('maker:auth:login-progress');
const fanOutQianfanQuotaChanged = createIpcFanOut('maker:provider:qianfan-quota-changed');
const fanOutBailianQuotaChanged = createIpcFanOut('maker:provider:bailian-quota-changed');
const fanOutMakerProvidersChanged = createIpcFanOut('maker:provider:changed');
const fanOutMakerChatEmbeddingChanged = createIpcFanOut('maker:chat-embedding:changed');
const fanOutMakerLocalModelStatus = createIpcFanOut('maker:local-model:status');
const fanOutMakerLocalModelPullProgress = createIpcFanOut('maker:local-model:pull-progress');
const fanOutMakerLocalModelInstallProgress = createIpcFanOut('maker:local-model:install-progress');
const fanOutMakerProviderOAuthProgress = createIpcFanOut('maker:provider:oauth:progress');
const fanOutMakerMcpChanged = createIpcFanOut('maker:mcp:changed');
const fanOutMcpAppComposerAttachment = createIpcFanOut('maker:mcp-apps:composer-attachment');
const fanOutMakerProviderUpstreamError = createIpcFanOut('maker:provider:upstream-error');
const fanOutMakerAutoPermissionFallback = createIpcFanOut('maker:auto-permission:fallback');
const fanOutMakerCodexRuntimeRouteChanged = createIpcFanOut('maker:codex-runtime-route-changed');
const fanOutMakerSessionCredentialSwitchApplied = createIpcFanOut(
  'maker:session-credential-switch-applied',
);
const fanOutMakerSessionCredentialSwitchFailed = createIpcFanOut(
  'maker:session-credential-switch-failed',
);
const fanOutMakerClaudeSessionRouteChanged = createIpcFanOut('maker:claude-session-route-changed');
const fanOutMakerSessionBackgroundActivityChanged = createIpcFanOut(
  'maker:session-background-activity-changed',
);
const fanOutMakerSessionBackgroundWorkChanged = createIpcFanOut(
  'maker:session-background-work-changed',
);
const fanOutBotGroupChanged = createIpcFanOut('maker:bot-group:changed');
const fanOutBotGroupOutboxChanged = createIpcFanOut('maker:bot-group:outbox-changed');
const fanOutBotReadStateChanged = createIpcFanOut('maker:bot-read-state:changed');
const fanOutCompanionCloudChanged = createIpcFanOut('maker:companion-cloud:changed');
const fanOutBotProfileChanged = createIpcFanOut('maker:bot-profile:changed');
const fanOutBotWorkbenchChanged = createIpcFanOut('maker:bot-workbench:changed');
const fanOutBotLifecycleChanged = createIpcFanOut('maker:bot-lifecycle:changed');
const fanOutMakerPiPackagesChanged = createIpcFanOut('maker:pi-packages:changed');
const fanOutMakerUsageTodaySpend = createIpcFanOut('usage:today-spend-changed');
const fanOutMakerUsageTodayTokens = createIpcFanOut('usage:today-tokens-changed');
const fanOutMakerUsageModelPricing = createIpcFanOut('usage:model-pricing-changed');
const fanOutMakerUsageReferenceModelPricing = createIpcFanOut(
  'usage:reference-model-pricing-changed',
);
const fanOutMakerUsageClaudeAccount = createIpcFanOut('usage:claude-account-changed');
const fanOutMakerUsageCodexProviderAccount = createIpcFanOut(
  'usage:codex-provider-account-changed',
);
const fanOutMakerUsageCodexAccountAuthReady = createIpcFanOut(
  'usage:codex-account-auth-ready',
);
const fanOutMakerUsageCodexAccountAuthStarted = createIpcFanOut(
  'usage:codex-account-auth-started',
);
const fanOutSubscriptionProviderAccount = createIpcFanOut(
  'usage:subscription-provider-account-changed',
);
const fanOutMakerUsageCodexAccount = createIpcFanOut('usage:codex-account-changed');
const fanOutMakerUsageXaiProviderRateLimit = createIpcFanOut(
  'usage:xai-provider-rate-limit-changed',
);
const fanOutMakerUsageXaiRateLimit = createIpcFanOut('usage:xai-rate-limit-changed');
const fanOutMakerUsageClaudeSubscription = createIpcFanOut('usage:claude-subscription-changed');
const fanOutMakerUsageXaiSubscription = createIpcFanOut('usage:xai-subscription-changed');
const fanOutCrossAgentStep = createIpcFanOut('maker:cross-agent:step');
const fanOutScheduleEvent = createIpcFanOut('maker:schedule:event');
const fanOutProjectAutomationEvent = createIpcFanOut('maker:project-automation:event');
const fanOutGoalStatusChanged = createIpcFanOut('maker:goal:status-changed');
const fanOutDeviceLinkPresenceChanged = createIpcFanOut('device-link:presence-changed');
const fanOutDeviceLinkStatusChanged = createIpcFanOut('device-link:status-changed');
const fanOutDeviceLinkConnectionIssue = createIpcFanOut('device-link:connection-issue');
const fanOutDeviceLinkRemotePush = createIpcFanOut('device-link:remote-push');
const fanOutDeviceLinkControlledState = createIpcFanOut('device-link:controlled-state');
const fanOutDeviceLinkAccessRevoked = createIpcFanOut('device-link:access-revoked');
const fanOutDeviceLinkControlTargetChanged = createIpcFanOut('device-link:control-target-changed');
const fanOutDeviceLinkControlEnabledChanged = createIpcFanOut('device-link:control-enabled-changed');
const remoteControlConsentSubscriptions = createRemoteControlConsentSubscriptions(ipcRenderer);
const fanOutDeviceLinkRemoteTerminalEnabledChanged = createIpcFanOut('device-link:remote-terminal-enabled-changed');
const fanOutDeviceLinkKeepAwakeChanged = createIpcFanOut('device-link:keep-awake-changed');
const fanOutDeviceLinkRemotePowerControlChanged = createIpcFanOut('device-link:remote-power-control-changed');
const fanOutLocalNetworkChanged = createIpcFanOut(LOCAL_NETWORK_LOCAL.CHANGED);
const fanOutRemoteDesktopGuideChanged = createIpcFanOut(DESKTOP_LOCAL.GUIDE_CHANGED);
const fanOutRemoteViewerActiveTargetsChanged = createIpcFanOut(REMOTE_VIEWER.ACTIVE_TARGETS_CHANGED);
const fanOutAiVirtualDisplayChanged = createIpcFanOut(AI_VIRTUAL_DISPLAY_LOCAL.CHANGED);
const fanOutProviderShareOwnedChanged = createIpcFanOut(PROVIDER_SHARE_IPC.OWNED_CHANGED);
const fanOutProviderGroupChanged = createIpcFanOut(PROVIDER_GROUP_IPC.CHANGED);
const fanOutSubscriptionAccountsChanged = createIpcFanOut('subscription-accounts:changed');
const fanOutProviderShareReceivedChanged = createIpcFanOut(PROVIDER_SHARE_IPC.RECEIVED_CHANGED);
const fanOutProviderShareRequested = createIpcFanOut(PROVIDER_SHARE_IPC.REQUESTED);
const fanOutProviderShareSettled = createIpcFanOut(PROVIDER_SHARE_IPC.SETTLED);
const fanOutProviderShareOpenJoin = createIpcFanOut(PROVIDER_SHARE_IPC.OPEN_JOIN);
const fanOutProviderShareOpenManage = createIpcFanOut(PROVIDER_SHARE_IPC.OPEN_MANAGE);
const fanOutProviderShareReshareRequested = createIpcFanOut(PROVIDER_SHARE_IPC.RESHARE_REQUESTED);
const fanOutSelfHostedRelayChanged = createIpcFanOut(SELF_HOSTED_RELAY_IPC.CHANGED);
const fanOutDeviceLinkOwnershipChanged = createIpcFanOut('device-link:ownership-changed');
const fanOutDeviceLinkIdentityConflict = createIpcFanOut(DEVICE_LINK_PUSH.IDENTITY_CONFLICT);
const fanOutDeviceLinkResponsivenessChanged = createIpcFanOut('device-link:responsiveness-changed');
const fanOutDeviceLinkUntrustedTransportChanged = createIpcFanOut(DEVICE_LINK_PUSH.UNTRUSTED_TRANSPORT_CHANGED);
const fanOutDeviceLinkPeerLinkReopened = createIpcFanOut(DEVICE_LINK_PUSH.PEER_LINK_REOPENED);
const fanOutDeviceLinkPeerLinkReset = createIpcFanOut(DEVICE_LINK_PUSH.PEER_LINK_RESET);
const fanOutDeviceLinkSharedTaskHostSession = createIpcFanOut(DEVICE_LINK_PUSH.SHARED_TASK_HOST_SESSION);
const fanOutDeviceLinkPeerLinksChanged = createIpcFanOut(DEVICE_LINK_PUSH.PEER_LINKS_CHANGED);
const fanOutDeviceLinkDeviceDirectoryInvalidated = createIpcFanOut(DEVICE_LINK_PUSH.DEVICE_DIRECTORY_INVALIDATED);
const fanOutDeviceLinkOfflineInboxIntentsChanged = createIpcFanOut(
  DEVICE_LINK_PUSH.OFFLINE_INBOX_INTENTS_CHANGED,
);

const fanOutMakerDraftPrefApply = createIpcFanOut('maker:draft-pref:apply');
const fanOutMakerWorktreePrefApply = createIpcFanOut('maker:worktree-pref:apply');
const fanOutNewMakerWorktreeBranchChanged = createIpcFanOut(
  'maker:new-maker-worktree-branch:changed',
);
const fanOutPeerInboxChanged = createIpcFanOut('maker:peer-inbox:changed');
const fanOutWorkerCreationPrefsApply = createIpcFanOut('maker:worker-creation-prefs:apply');
const fanOutWorkerRolesApplyRequest = createIpcFanOut('maker:worker-roles:apply-request');
const fanOutMakerSessionPrefApply = createIpcFanOut('maker:session-pref:apply');
const fanOutAppearanceSettingsChanged = createIpcFanOut('appearance-settings:changed');
const fanOutCompanionWallpapersChanged = createIpcFanOut('companion-wallpapers:changed');

interface CrossAgentMigrationItem {
  id: string;
  kind: 'agents-md' | 'agents' | 'hooks' | 'mcp';
  direction: 'to-claude' | 'to-codex';
  label: string;
  source: string;
  target: string;
  subItems?: { name: string; sourcePath: string; targetPath: string }[];
}

interface PluginListItem {
  available?: boolean;
  id: string;
  name: string;
  description: string;
  source: 'builtin' | 'hub' | 'local';
  essential: boolean;
  effectiveEnabled: boolean;
  productDefaultEnabled: boolean;
  projectOverride?: { enabled: boolean; workingDir: string } | null;
  userOverride?: { enabled: boolean } | null;
  globalOverride?: { enabled: boolean } | null;
}

interface PluginEnableState {
  effectiveEnabled: boolean;
  productDefaultEnabled: boolean;
  projectOverride?: { enabled: boolean; workingDir: string } | null;
  userOverride?: { enabled: boolean } | null;
  globalOverride?: { enabled: boolean } | null;
  collabWorkspaceKind?: 'project' | 'dialogue';
}

interface PluginEnableUpdateResult {
  codexMcpRefreshed: boolean;
}

interface BrowserAvailability {
  detected: boolean;
  browserKind: string | null;
  executablePath: string | null;
  snapPackaged?: boolean;
}

type AndroidMcpErrorCode =
  | 'ADB_NOT_FOUND'
  | 'NO_DEVICE'
  | 'MULTIPLE_DEVICES'
  | 'DEVICE_UNAUTHORIZED'
  | 'DEVICE_OFFLINE'
  | 'UI_DUMP_FAILED'
  | 'SCREENSHOT_FAILED'
  | 'INVALID_NODE'
  | 'ANDROID_DRIVER_ERROR';

type AndroidAdbPathSource = 'custom' | 'env' | 'prepared' | 'bundled' | 'sdk' | 'path' | 'fallback';

interface AndroidConnectedDevice {
  device_serial: string;
  state: string;
  product?: string;
  model?: string;
  device?: string;
  transport_id?: string;
  usb?: string;
}

interface AndroidAdbPreparationState {
  supported: boolean;
  ready: boolean;
  platform: string;
  path: string | null;
  source: AndroidAdbPathSource | null;
  error?: string;
}

interface AndroidStatusSummary {
  adb_available: boolean;
  adb_path: string | null;
  adb_path_source?: AndroidAdbPathSource | null;
  adb_preparation?: AndroidAdbPreparationState;
  version: string | null;
  devices: AndroidConnectedDevice[];
  default_device_serial?: string | null;
  configured_default_device_serial?: string | null;
  issue?: AndroidMcpErrorCode | null;
  error?: string;
}

interface AndroidAutomationSettings {
  defaultDeviceSerial: string | null;
  adbPathOverride: string | null;
}

interface AndroidAutomationConfigState {
  value: AndroidAutomationSettings;
  isCustomized: boolean;
  defaults: AndroidAutomationSettings;
  customizedKeys: string[];
}

interface ComputerDriverStatus {
  installed: boolean;
  executablePath: string | null;
  version: string | null;
  daemonRunning: boolean;
  daemonStatus?: string;
  doctor?: unknown;
  permissions?: unknown;
  permissionState?: ComputerDriverPermissionState;
  installCommand: string;
  docsUrl: string;
  error?: string;
}

interface ComputerDriverStatusOptions {
  refreshPermissionGuide?: boolean;
  includeDoctor?: boolean;
  forcePermissionProbe?: boolean;
  skipPermissionProbe?: boolean;
  freshPermissionProbe?: boolean;
  bypassPermissionProbeCache?: boolean;
  passivePermissionProbeOnly?: boolean;
}

type ComputerDriverPermissionPlatform = 'macos' | 'windows' | 'linux' | 'unsupported';
type ComputerDriverPermissionStatus = 'granted' | 'missing' | 'unknown' | 'not_required';
type ComputerDriverPermissionGrant = 'granted' | 'missing' | 'unknown' | 'not_required';

interface ComputerDriverPermissionState {
  platform: ComputerDriverPermissionPlatform;
  required: boolean;
  status: ComputerDriverPermissionStatus;
  accessibility?: ComputerDriverPermissionGrant;
  screenRecording?: ComputerDriverPermissionGrant;
  screenRecordingCapturable?: ComputerDriverPermissionGrant;
  source?: string;
  reason?: string;
  canGrant: boolean;
}

interface ComputerDriverInstallResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: ComputerDriverStatus;
  updateSource?: 'background' | 'status-only';
}

type ComputerDriverPermissionGrantResult = ComputerDriverInstallResult & { continueToScreenRecording?: boolean };

interface ComputerDriverUpdateCheck {
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  updating: boolean;
  updatingInBackground?: true;
  checkStatus?: 'success' | 'error';
  checkedAt?: number;
  checkError?: { kind: 'rate_limited' | 'network' };
  autoUpdated?: { fromVersion: string; version: string; at: number; permissionsNeedAttention: boolean };
}

const appDisplayVersionInfo = ipcRenderer.sendSync('get-app-display-version-info') as {
  display: string;
  detail: string;
};

const clientEndpointsInfo = ipcRenderer.sendSync('client-endpoints:get-sync') as {
  websiteUrl: string;
  shareBaseUrl: string;
};

let appearanceSettingsInfo = ipcRenderer.sendSync(
  'appearance-settings:get-sync',
) as AppearanceSettings | null;
ipcRenderer.on('appearance-settings:changed', (_event, settings: AppearanceSettings) => {
  appearanceSettingsInfo = settings;
});

let companionWallpapersInfo = (ipcRenderer.sendSync(
  'companion-wallpapers:get-sync',
) as import('../shared/companionWallpapers').CompanionWallpaperMap | null) ?? {};
ipcRenderer.on(
  'companion-wallpapers:changed',
  (_event, map: import('../shared/companionWallpapers').CompanionWallpaperMap) => {
    companionWallpapersInfo = map ?? {};
  },
);


let reviewActionSequence = 0;
const reviewActions = new Map<string, Promise<string | null>>();
const remoteReads = createRemoteReadBridge(ipcRenderer);
let authStartupHints: DesktopAuthStartupHints | null | undefined;
function readAuthStartupHints(): DesktopAuthStartupHints | null {
  if (authStartupHints === undefined) {
    const hints = ipcRenderer.sendSync(AUTH_STARTUP_HINTS_SYNC_CHANNEL, true) as DesktopAuthStartupHints | null;
    authStartupHints = hints ?? null;
  }
  return authStartupHints;
}

let imagePasteDeadline = 0;
if (process.platform === 'win32' && typeof window !== 'undefined') {
  window.addEventListener('paste', (event) => {
    const hasImage = event.isTrusted && Array.from(event.clipboardData?.items ?? [])
      .some(item => item.kind === 'file' && item.type.startsWith('image/'));
    imagePasteDeadline = hasImage ? performance.now() + 500 : 0;
  }, true);
}

const deviceShareManagementChannel = 'device-share:manage';

contextBridge.exposeInMainWorld('electronAPI', {
  onCatMiniVisible: (listener: (visible: boolean) => void) => {
    const onVisibility = (_event: unknown, visible: boolean) => listener(visible);
    ipcRenderer.on('cat-mini:visible', onVisibility);
    return () => {
      ipcRenderer.removeListener('cat-mini:visible', onVisibility);
    };
  },
  onCatMiniListening: (listener: (id: string | null) => void) => {
    const onListening = (_event: unknown, id: string | null) => listener(id);
    ipcRenderer.on('cat-mini:listening', onListening);
    return () => {
      ipcRenderer.removeListener('cat-mini:listening', onListening);
    };
  },
  catMiniPublish: (
    owner: unknown,
    rows: unknown,
    dark: boolean,
    composerPoint?: { x: number; y: number } | null,
    theme?: unknown,
    catKey?: string | null,
  ) =>
    ipcRenderer.send('cat-mini:sidebar', owner, rows, dark, composerPoint ?? null, theme, catKey),
  catMiniSwitch: (action: 'read' | boolean) => ipcRenderer.invoke('cat-mini:switch', action),
  onCatMiniDeliver: (handler: (request: unknown) => Promise<unknown>) => {
    const onDelivery = (_event: unknown, seq: number, request: unknown) => {
      void Promise.resolve()
        .then(() => handler(request))
        .then(
          (result) => result,
          (error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : '' }),
        )
        .then((result) => ipcRenderer.send('cat-mini:deliver-reply', seq, result));
    };
    ipcRenderer.on('cat-mini:deliver', onDelivery);
    return () => {
      ipcRenderer.removeListener('cat-mini:deliver', onDelivery);
    };
  },
  onCatMiniHomeRequest: (handler: () => unknown) => {
    const onHomeRequest = (_event: unknown, seq: number) => {
      let reply: unknown = null;
      try {
        reply = handler();
      } catch {
        reply = null;
      }
      ipcRenderer.send('cat-mini:home-reply', seq, reply);
    };
    ipcRenderer.on('cat-mini:home-request', onHomeRequest);
    return () => {
      ipcRenderer.removeListener('cat-mini:home-request', onHomeRequest);
    };
  },
  workerPrefsOwnerScopeKey: (ownerId: string): string => workerPrefsOwnerScopeKey(ownerId),
  orcaSuggestWorkerLabels: (roles: readonly string[]): Promise<import('../shared/orcaWorkerLabelSuggestion').OrcaWorkerLabelSuggestions> =>
    ipcRenderer.invoke('orca:suggest-worker-labels', roles),
  orcaSavedTeams: {
    get: (owner: OrcaSavedTeamsOwner): Promise<OrcaSavedTeamsReadResult> =>
      ipcRenderer.invoke('maker:orca-saved-teams:get', owner),
    apply: (owner: OrcaSavedTeamsOwner, operation: OrcaSavedTeamsMutation): Promise<OrcaSavedTeamsApplyResult> =>
      ipcRenderer.invoke('maker:orca-saved-teams:apply', owner, operation),
    onChanged: fanOutOrcaSavedTeamsChanged,
  },
  orcaPeerCollab: {
    getSettings: (): Promise<OrcaPeerCollabSettingsView> =>
      ipcRenderer.invoke('maker:orca-peer-collab:get-settings'),
    setSettings: (params: { enabled: boolean }): Promise<OrcaPeerCollabSettingsView> =>
      ipcRenderer.invoke('maker:orca-peer-collab:set-settings', params),
    getBoardSnapshot: (params: Record<string, unknown>): Promise<OrcaBoardSnapshotResponse | OrcaBoardErrorResponse> =>
      ipcRenderer.invoke('maker:orca-peer-collab:get-board-snapshot', params),
    syncBoardDelta: (params: Record<string, unknown>): Promise<OrcaBoardDeltaResponse | OrcaBoardErrorResponse> =>
      ipcRenderer.invoke('maker:orca-peer-collab:sync-board-delta', params),
    getBoardLiveQueue: (params: Record<string, unknown>): Promise<OrcaBoardLiveQueueResponse | OrcaBoardErrorResponse> =>
      ipcRenderer.invoke('maker:orca-peer-collab:get-board-live-queue', params),
    getMessageDetail: (params: Record<string, unknown>): Promise<OrcaBoardMessageDetailResponse | OrcaBoardErrorResponse> =>
      ipcRenderer.invoke('maker:orca-peer-collab:get-message-detail', params),
    listPendingReviews: (params: Record<string, unknown>): Promise<OrcaBoardPendingReviewsResponse | OrcaBoardErrorResponse> =>
      ipcRenderer.invoke('maker:orca-peer-collab:list-pending-reviews', params),
    setTeamLinks: (params: Record<string, unknown>): Promise<OrcaBoardSetTeamLinksResponse | OrcaBoardErrorResponse> =>
      ipcRenderer.invoke('maker:orca-peer-collab:set-team-links', params),
    onBoardChanged: (listener: (event: OrcaBoardChangeEvent, ownerStamp?: unknown) => void): (() => void) =>
      fanOutOrcaPeerBoardChanged((data, ownerStamp) => listener(data as OrcaBoardChangeEvent, ownerStamp)),
  },

  setForegroundLightboxOpen: (layerId: number, open: boolean): void =>
    ipcRenderer.send('voice-input:foreground-lightbox-state', { layerId, open }),
  hostClientMode: process.argv.includes(HOST_CLIENT_MODE_ARGUMENT),
  firstServiceConnection: process.argv.includes(FIRST_SERVICE_CONNECTION_ARGUMENT),
  ...(process.argv.includes(SERVICE_SETUP_ARGUMENT) || process.argv.includes(SERVICE_ACTIVE_ARGUMENT) ? {
    unattendedService: {
      active: process.argv.includes(SERVICE_ACTIVE_ARGUMENT),
      openAssistant: (): Promise<'opened' | 'unavailable'> => ipcRenderer.invoke('window:open-unattended-assistant'),
    },
  } : {}),
  ...(process.argv.includes(HOST_SWITCH_ARGUMENT) ? {
    hostSwitch: {
      get: (): Promise<HostSwitchState> => ipcRenderer.invoke('update-host-switch-get'),
      set: (enabled: boolean): Promise<HostSwitchState> => ipcRenderer.invoke('update-host-switch-set', enabled),
      relaunch: (): Promise<boolean> => ipcRenderer.invoke('update-host-switch-relaunch'),
    },
  } : {}),
  mcpAppRetentionV2: process.argv.includes(MCP_APP_RETENTION_V2_ARGUMENT),
  hostConnection: {
    client: 'desktop',
    onStateChanged: (callback: (state: HostConnectionState) => void): (() => void) => {
      const unsubscribe = fanOutHostConnection(data => callback(data as HostConnectionState));
      ipcRenderer.send('host-client:observe');
      return unsubscribe;
    },
    retry: (): void => ipcRenderer.send('host-client:retry'),
  },
  appPreferenceControl: {
    onSettingsChanged(listener) {
      const receive = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value);
      ipcRenderer.on(APP_SETTINGS_CHANGED, receive);
      return () => ipcRenderer.removeListener(APP_SETTINGS_CHANGED, receive);
    },
    onRequest(listener) {
      const receive = (_event: Electron.IpcRendererEvent, request: Parameters<typeof listener>[0]) => listener(request);
      ipcRenderer.on(APP_PREFERENCE_REQUEST, receive);
      return () => ipcRenderer.removeListener(APP_PREFERENCE_REQUEST, receive);
    },
    reply: (reply) => ipcRenderer.send(APP_PREFERENCE_REPLY, reply),
  } satisfies AppPreferenceControlBridge,
  localAgent: {
    onConfirmation: (listener: (request: import('../shared/localAgent').LocalAgentConfirmation) => void): (() => void) => {
      const receive = (_event: Electron.IpcRendererEvent, request: import('../shared/localAgent').LocalAgentConfirmation) => listener(request);
      ipcRenderer.on('local-agent:confirmation', receive);
      return () => ipcRenderer.removeListener('local-agent:confirmation', receive);
    },
    onConfirmationDismissed: (listener: (requestId: string) => void): (() => void) => {
      const receive = (_event: Electron.IpcRendererEvent, requestId: string) => listener(requestId);
      ipcRenderer.on('local-agent:confirmation:dismissed', receive);
      return () => ipcRenderer.removeListener('local-agent:confirmation:dismissed', receive);
    },
    answerConfirmation: (
      requestId: string,
      answer: import('../shared/localAgent').LocalAgentConfirmationAnswer,
    ): Promise<boolean> =>
      ipcRenderer.invoke('local-agent:confirmation:answer', requestId, answer),
    notifyConfirmationReady: (ready: boolean): void => {
      ipcRenderer.send('local-agent:confirmation:ready', ready);
    },
    developerConnection: (): Promise<import('../shared/localAgent').LocalAgentDeveloperConnection | null> => ipcRenderer.invoke('local-agent:developer-connection'),
    connections: (): Promise<import('../shared/localAgent').LocalAgentConnection[]> => ipcRenderer.invoke('local-agent:connections'),
    setCreateVisibleSessions: (connectionId: string, enabled: boolean): Promise<boolean> => ipcRenderer.invoke('local-agent:set-create-visible-sessions', connectionId, enabled),
    revoke: (connectionId?: string): Promise<boolean> => ipcRenderer.invoke('local-agent:revoke', connectionId),
    onConnectionsChanged: (listener: () => void) => {
      const receive = () => listener();
      ipcRenderer.on('local-agent:connections-changed', receive);
      return () => ipcRenderer.removeListener('local-agent:connections-changed', receive);
    },
  },
  mainConfirmation: {
    onRequest: (listener: (request: MainConfirmationRequest) => void): (() => void) => {
      const receive = (_event: Electron.IpcRendererEvent, request: MainConfirmationRequest) => listener(request);
      ipcRenderer.on(MAIN_CONFIRMATION_REQUEST_CHANNEL, receive);
      return () => ipcRenderer.removeListener(MAIN_CONFIRMATION_REQUEST_CHANNEL, receive);
    },
    onDismissed: (listener: (requestId: string) => void): (() => void) => {
      const receive = (_event: Electron.IpcRendererEvent, requestId: string) => listener(requestId);
      ipcRenderer.on(MAIN_CONFIRMATION_DISMISSED_CHANNEL, receive);
      return () => ipcRenderer.removeListener(MAIN_CONFIRMATION_DISMISSED_CHANNEL, receive);
    },
    answer: (requestId: string, choice: MainConfirmationChoice): Promise<boolean> =>
      ipcRenderer.invoke(MAIN_CONFIRMATION_ANSWER_CHANNEL, requestId, choice),
    notifyReady: (ready: boolean): void =>
      ipcRenderer.send(MAIN_CONFIRMATION_READY_CHANNEL, ready),
  } satisfies MainConfirmationApi,
  modelFavoritesHost: {
    ready: () => ipcRenderer.send(FAVORITE_HOST_READY),
    changed: (stamp) => ipcRenderer.send(FAVORITE_HOST_CHANGED, stamp),
    reply: (reply) => ipcRenderer.send(FAVORITE_HOST_REPLY, reply),
    onRequest: (listener) => {
      const receive = (
        _event: Electron.IpcRendererEvent,
        request: Parameters<typeof listener>[0],
      ) => listener(request);
      ipcRenderer.on(FAVORITE_HOST_REQUEST, receive);
      return () => {
        ipcRenderer.removeListener(FAVORITE_HOST_REQUEST, receive);
      };
    },
  } satisfies ModelFavoritesHostApi,
  hostModelFavorites: {
    get: () => ipcRenderer.invoke('maker:model-favorites:get'),
    apply: (mutation) => ipcRenderer.invoke('maker:model-favorites:apply', mutation),
    importFromWindow: (items) => ipcRenderer.invoke('maker:model-favorites:import-window', items),
    onChanged: (listener) => {
      const receive = (
        _event: Electron.IpcRendererEvent,
        _payload?: unknown,
        stamp?: Parameters<typeof listener>[0],
      ) => listener(stamp);
      ipcRenderer.on('maker:model-favorites:changed', receive);
      return () => {
        ipcRenderer.removeListener('maker:model-favorites:changed', receive);
      };
    },
  } satisfies HostModelFavoritesApi,
  hostNewMakerDefaults: {
    getSnapshot: () => ipcRenderer.invoke('maker:new-maker-defaults:get-snapshot'),
    importFromWindow: (snapshot) => ipcRenderer.invoke('maker:new-maker-defaults:import-window', snapshot),
    onChanged: (listener) => {
      const receive = (
        _event: Electron.IpcRendererEvent,
        defaults: unknown,
        stamp?: Parameters<typeof listener>[1],
      ) => listener(defaults, stamp);
      ipcRenderer.on('maker:new-maker-draft:changed', receive);
      return () => {
        ipcRenderer.removeListener('maker:new-maker-draft:changed', receive);
      };
    },
  } satisfies HostNewMakerDefaultsApi,
  setupMigration: {
    sources: () => ipcRenderer.invoke(SETUP_MIGRATION_IPC.SOURCES),
    preview: (deviceId, options) => ipcRenderer.invoke(SETUP_MIGRATION_IPC.PREVIEW, deviceId, options),
    apply: (request) => ipcRenderer.invoke(SETUP_MIGRATION_IPC.APPLY, request),
    state: () => ipcRenderer.invoke(SETUP_MIGRATION_IPC.STATE),
    dismiss: (request) => ipcRenderer.invoke(SETUP_MIGRATION_IPC.DISMISS, request),
    firstRunGuide: (options) => ipcRenderer.invoke(SETUP_MIGRATION_IPC.FIRST_RUN_GUIDE, options),
    reloadResume: (generation, resume) => ipcRenderer.invoke(SETUP_MIGRATION_IPC.RELOAD_RESUME, generation, resume),
    onProgress: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, progress: SetupMigrationProgress) =>
        listener(progress);
      ipcRenderer.on(SETUP_MIGRATION_IPC.PROGRESS, receive);
      return () => {
        ipcRenderer.removeListener(SETUP_MIGRATION_IPC.PROGRESS, receive);
      };
    },
    host: {
      ready: () => ipcRenderer.send(SETUP_MIGRATION_IPC.HOST_READY),
      reply: (reply) => ipcRenderer.send(SETUP_MIGRATION_IPC.HOST_REPLY, reply),
      onRequest: (listener) => {
        const receive = (_event: Electron.IpcRendererEvent, request: SetupMigrationHostRequest) =>
          listener(request);
        ipcRenderer.on(SETUP_MIGRATION_IPC.HOST_REQUEST, receive);
        return () => {
          ipcRenderer.removeListener(SETUP_MIGRATION_IPC.HOST_REQUEST, receive);
        };
      },
    },
  } satisfies SetupMigrationApi,
  botMarket: {
    list: () => ipcRenderer.invoke('companion-packages:list'),
    invite: (input: import('../shared/botMarket').BotPackageIdentity & { locale?: string }) => ipcRenderer.invoke('companion-packages:invite', input),
    status: (requestId: string) => ipcRenderer.invoke('companion-packages:status', requestId),
  } satisfies import('../shared/botMarket').BotMarketApi,
  companionImport: {
    sources: () => ipcRenderer.invoke('companion-import:sources'),
    preview: (sourceId: string) => ipcRenderer.invoke('companion-import:preview', sourceId),
    start: (selection: CompanionImportSelection) => ipcRenderer.invoke('companion-import:start', selection),
    status: (requestId: string) => ipcRenderer.invoke('companion-import:status', requestId),
    grokBotGuide: () => ipcRenderer.invoke('companion-import:grok-bot-guide'),
    openGrokBotApp: () => ipcRenderer.invoke('companion-import:open-grok-bot'),
    pickGrokBotExportFile: () => ipcRenderer.invoke('companion-import:pick-grok-bot-file'),
    importGrokBotExportText: (text: string) => ipcRenderer.invoke('companion-import:import-grok-bot-text', text),
  } satisfies CompanionImportApi,
  platform: process.platform,
  networkFileKey: readNetworkFileKeyFromArgv(process.argv),
  accessibilitySupport: createAccessibilitySupportBridge(),
  unsentWork: createUnsentWorkBridge(),
  windowMemorySample: createWindowMemorySampleBridge((phase, error) => {
    ipcRenderer.send(
      'renderer:log',
      'warn',
      'windowMemorySample',
      `preload ${phase} failed: ${formatMemorySampleError(error)}`,
    );
  }),
  composerClipboard: createComposerClipboardBridge(),
  liveScreenEmbed: createLiveScreenEmbedBridge(),
  liveScreenRelay: createLiveScreenRelayBridge(),
  supportsBetaUpdateChannel: supportsBetaUpdateChannel(process.platform, process.arch),
  windowBackdropMaterial: readWindowBackdropMaterialFromArgv(process.argv),
  gpuFallback: readGpuFallbackFromArgv(process.argv),
  onWindowBackdropMaterialChanged: (
    cb: (material: import('../shared/windowBackdrop').WindowsBackdropMaterial) => void,
  ) =>
    fanOutWindowBackdropMaterialChanged((material) => {
      if (typeof material === 'string' && isWindowsBackdropMaterial(material)) {
        cb(material);
      }
    }),
  osRelease: ipcRenderer.sendSync('get-os-release') as string,
  macPermissionAppName: macPermissionAppPath(process.platform, process.execPath)?.split('/').pop(),
  appVersion: ipcRenderer.sendSync('get-app-version') as string,
  getArm64Translation: (): Promise<boolean> => ipcRenderer.invoke('app:get-arm64-translation'),
  clientEndpoints: { websiteUrl: clientEndpointsInfo?.websiteUrl ?? '', shareBaseUrl: clientEndpointsInfo?.shareBaseUrl ?? '' },
  preferredSystemLocale: readInitialPreferredSystemLocale(),
  restoreDisplayLanguage: async (legacy: LocalePreference | null): Promise<LocalePreference | null> => {
    const saved: unknown = await ipcRenderer.invoke('app-locale:preference', 'restore', legacy);
    return isLocalePreference(saved) ? saved : null;
  },
  saveDisplayLanguage: async (preference: LocalePreference, onlyIfUnset?: boolean): Promise<boolean> =>
    (await ipcRenderer.invoke('app-locale:preference', onlyIfUnset ? 'import' : 'set', preference)) === preference,
  appDisplayVersion: appDisplayVersionInfo.display,
  appDisplayVersionDetail: appDisplayVersionInfo.detail,
  getDeviceId: (): Promise<string> => ipcRenderer.invoke('get-device-id'),
  windowSidebarExpansion: (width: number, shrink?: number, adopt?: boolean, scope?: 'default' | 'partner' | 'group', scopeOnly?: boolean): Promise<number> => ipcRenderer.invoke('window-sidebar-expansion', width, shrink, adopt, scope, scopeOnly),
  onSidebarWindowUserResize: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('window-sidebar-user-resize', listener);
    return () => ipcRenderer.removeListener('window-sidebar-user-resize', listener);
  },
  windowMinimize: () => ipcRenderer.send('window-minimize'),
  windowMaximize: () => ipcRenderer.send('window-maximize'),
  onWindowMaximizedChange: fanOutWindowMaximizedChange,
  getWindowMaximizedState: (): Promise<boolean> =>
    ipcRenderer.invoke('get-window-maximized-state'),
  windowExitFullscreen: () => ipcRenderer.send('window-exit-fullscreen'),
  windowClose: (once?: 'quit' | 'tray' | 'minimize') => {
    if (once) ipcRenderer.send('window-close', once);
    else ipcRenderer.send('window-close');
  },
  windowDragMoveStart: () => ipcRenderer.send('window-drag-move-start'),
  windowDragMoveStop: () => ipcRenderer.send('window-drag-move-stop'),
  windowCloseSelf: () => ipcRenderer.send('window-close-self'),
  anySessionInTurn: (): Promise<boolean> => ipcRenderer.invoke('maker:any-session-in-turn'),
  pageZoomIn: (): Promise<{ ok: true; zoomFactor: number }> => ipcRenderer.invoke('page-zoom:in'),
  pageZoomOut: (): Promise<{ ok: true; zoomFactor: number }> => ipcRenderer.invoke('page-zoom:out'),
  pageZoomReset: (): Promise<{ ok: true; zoomFactor: number }> =>
    ipcRenderer.invoke('page-zoom:reset'),
  ...cloudWindowBridges(process.argv),
  appearanceSettings: {
    ...createPluginFontReader(),
    onWallpaperPlaylistChanged: createIpcFanOut('appearance-settings:wallpaper-playlist-changed'),
    wallpaperPlaylist: (action: import('../shared/wallpaperPlaylist').PlaylistAction): Promise<import('../shared/wallpaperPlaylist').WallpaperPlaylist> =>
      ipcRenderer.invoke('appearance-settings:wallpaper-playlist', action),
    importWallpaper: () => ipcRenderer.invoke('appearance-settings:import-wallpaper'),
    ...createWallpaperAssetsBridge(),
    removeWallpaper: () => ipcRenderer.invoke('appearance-settings:remove-wallpaper'),
    getSync: (): AppearanceSettings | null => appearanceSettingsInfo,
    get: (): Promise<unknown> => ipcRenderer.invoke('appearance-settings:get'),
    setPatch: (patch: Partial<AppearanceSettings>): Promise<AppearanceSettings> =>
      ipcRenderer.invoke('appearance-settings:set-patch', patch),
    reset: (): Promise<AppearanceSettings> => ipcRenderer.invoke('appearance-settings:reset'),
    selectTheme: (selection: import('../shared/appearanceDefinition').ThemeSelection | null): Promise<AppearanceSettings> =>
      ipcRenderer.invoke('appearance-settings:select-theme', selection),
    resetFields: (fields: string[]): Promise<AppearanceSettings> => ipcRenderer.invoke('appearance-settings:reset-fields', fields),
    onChanged: fanOutAppearanceSettingsChanged,
  },
  companionWallpapers: {
    getSync: (): import('../shared/companionWallpapers').CompanionWallpaperMap => companionWallpapersInfo,
    get: (): Promise<import('../shared/companionWallpapers').CompanionWallpaperMap> =>
      ipcRenderer.invoke('companion-wallpapers:get'),
    setPatch: (
      key: string,
      patch: import('../shared/companionWallpapers').CompanionWallpaperPatch,
    ): Promise<import('../shared/companionWallpapers').CompanionWallpaperMap> =>
      ipcRenderer.invoke('companion-wallpapers:set-patch', key, patch),
    reset: (key: string): Promise<import('../shared/companionWallpapers').CompanionWallpaperMap> =>
      ipcRenderer.invoke('companion-wallpapers:reset', key),
    importWallpaper: (
      key: string,
    ): Promise<import('../shared/companionWallpapers').CompanionWallpaperMap | null> =>
      ipcRenderer.invoke('companion-wallpapers:import-wallpaper', key),
    removeWallpaper: (
      key: string,
    ): Promise<import('../shared/companionWallpapers').CompanionWallpaperMap> =>
      ipcRenderer.invoke('companion-wallpapers:remove-wallpaper', key),
    deleteEntry: (key: string): Promise<void> =>
      ipcRenderer.invoke('companion-wallpapers:delete-entry', key),
    onChanged: fanOutCompanionWallpapersChanged,
  },
  onApplicationMenuCommand: (callback: (command: ApplicationMenuCommand) => void): (() => void) =>
    fanOutApplicationMenuCommand((payload) => {
      if (isApplicationMenuCommand(payload)) {
        callback(payload);
      }
    }),
  setApplicationMenuLocale: (locale: ApplicationMenuLocale): Promise<{ ok: true }> =>
    ipcRenderer.invoke('app-menu:set-locale', locale),
  setClassicalReplyStyle: (style: string): Promise<{ ok: true }> =>
    ipcRenderer.invoke('app-locale:set-classical-style', style),

  onSystemTransientNetworkError: (
    callback: (payload: { code: string; address?: string; port?: number }) => void,
  ): (() => void) =>
    fanOutSystemTransientNetworkError((payload) => {
      if (
        payload &&
        typeof payload === 'object' &&
        typeof (payload as { code?: unknown }).code === 'string'
      ) {
        callback(payload as { code: string; address?: string; port?: number });
      }
    }),

  onMainRendererOomRecovery: (
    callback: (payload: { reason: 'oom'; route?: string }) => void,
  ): (() => void) =>
    fanOutMainRendererOomRecovery((payload) => {
      if (payload && typeof payload === 'object' && (payload as { reason?: unknown }).reason === 'oom') {
        const route = (payload as { route?: unknown }).route;
        callback({ reason: 'oom', ...(typeof route === 'string' ? { route } : {}) });
      }
    }),

  logToMain: (
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
    scope: string,
    msg: string,
  ): void => ipcRenderer.send('renderer:log', level, scope, msg),

  reportStartupGateStall: (snapshot: StartupGateStallSnapshot): void =>
    ipcRenderer.send(STARTUP_GATE_STALL_CHANNEL, snapshot),

  cindyFiles: {
    open: (request: CindyFileOpenRequest): Promise<CindyFileOpenResult> => ipcRenderer.invoke('cindy-files:open', request),
  },

  localThemes: {
    listSync: (): LocalThemesResult => {
      try {
        return ipcRenderer.sendSync('local-themes:list-sync') as LocalThemesResult;
      } catch (err) {
        return { success: false, error: String(err), themes: [], diagnostics: [] };
      }
    },
    list: (): Promise<LocalThemesResult> => ipcRenderer.invoke('local-themes:list'),
    write: (req: LocalThemeWriteRequest): Promise<LocalThemeWriteResult> =>
      ipcRenderer.invoke('local-themes:write', req),
    openDir: (): Promise<LocalThemeOpenDirResult> => ipcRenderer.invoke('local-themes:open-dir'),
    importExternal: (): Promise<LocalThemeImportResult> =>
      ipcRenderer.invoke('local-themes:import') as Promise<LocalThemeImportResult>,
    remove: (id: string): Promise<LocalThemeRemoveResult> =>
      ipcRenderer.invoke('local-themes:remove', id) as Promise<LocalThemeRemoveResult>,
    onChanged: (cb: (payload: LocalThemesResult) => void): (() => void) =>
      fanOutLocalThemesChanged((data) => cb(data as LocalThemesResult)),
  },

  terminal: {
    create: (params: unknown) => ipcRenderer.invoke('terminal:create', params),
    write: (id: string, data: string) => ipcRenderer.invoke('terminal:write', id, data),
    resize: (id: string, cols: number, rows: number) =>
      ipcRenderer.invoke('terminal:resize', id, cols, rows),
    dispose: (id: string) => ipcRenderer.invoke('terminal:dispose', id),
    restart: (id: string) => ipcRenderer.invoke('terminal:restart', id),
    read: (id: string, cursor?: number, generation?: string, reattach?: boolean) => ipcRenderer.invoke('terminal:read', id, cursor, generation, reattach),
    listAvailableShells: () => ipcRenderer.invoke('terminal:list-available-shells'),
    getDefaultShellPref: () => ipcRenderer.invoke('terminal:get-default-shell-pref'),
    setDefaultShellPref: (value: string) =>
      ipcRenderer.invoke('terminal:set-default-shell-pref', value),
    onData: (cb: IpcCallback) => fanOutTerminalData(cb),
    onExit: (cb: IpcCallback) => fanOutTerminalExit(cb),
    onRecover: (cb: IpcCallback) => fanOutTerminalRecover(cb),
  },

  appShortcuts: {
    getState: (): {
      overrides: Record<string, unknown>;
      platform: string;
      linuxX11?: boolean;
      globalFailures?: unknown;
      waylandGlobalShortcuts?: unknown;
    } => ipcRenderer.sendSync('app-shortcuts:get'),
    configureWaylandGlobalShortcuts: (): Promise<{
      ok: boolean;
      cancelled?: boolean;
      status: unknown;
    }> => ipcRenderer.invoke('app-shortcuts:configure-wayland-global'),
    setOverride: (id: string, combo: unknown): Promise<{ overrides: Record<string, unknown> }> =>
      ipcRenderer.invoke('app-shortcuts:set-override', id, combo),
    clearOverride: (id: string): Promise<{ overrides: Record<string, unknown> }> =>
      ipcRenderer.invoke('app-shortcuts:clear-override', id),
    resetAll: (): Promise<{ overrides: Record<string, unknown> }> =>
      ipcRenderer.invoke('app-shortcuts:reset-all'),
    setRecording: (active: boolean): void =>
      ipcRenderer.send('app-shortcuts:set-recording', active),
    onChanged: fanOutAppShortcutsChanged,
  },

  layout: {
    getStateSync: (): { layout: unknown } => ipcRenderer.sendSync('layout:get'),
    set: (layout: unknown): Promise<{ layout: unknown; persisted: boolean }> =>
      ipcRenderer.invoke('layout:set', layout),
    reset: (tabGroupResetToken?: string): Promise<{ layout: unknown; persisted: boolean }> =>
      ipcRenderer.invoke('layout:reset', tabGroupResetToken),
    onChanged: fanOutLayoutChanged,
  },

  modelGroups: {
    commit: (decisionId: string): Promise<boolean> => ipcRenderer.invoke('model-groups:commit', decisionId),
    get: (options?: import('../shared/modelGroups').ModelGroupGetOptions): Promise<import('../shared/modelGroups').ModelGroupsConfig> =>
      options ? ipcRenderer.invoke('model-groups:get', options) : ipcRenderer.invoke('model-groups:get'),
    set: (config: import('../shared/modelGroups').ModelGroupsSettingsUpdate): Promise<import('../shared/modelGroups').ModelGroupsConfig> =>
      ipcRenderer.invoke('model-groups:set', config),
    resolve: (request: import('../shared/modelGroups').ModelGroupResolveRequest): Promise<import('../shared/modelGroups').ModelGroupResolveResult> =>
      ipcRenderer.invoke('model-groups:resolve', request),
    decisions: (): Promise<import('../shared/modelGroupDecisions').ModelGroupDecision[]> => ipcRenderer.invoke('model-groups:decisions'),
    bindSession: (request: import('../shared/modelGroups').ModelGroupBindSessionRequest): Promise<import('../shared/modelGroups').ModelGroupBindSessionResult> => ipcRenderer.invoke('model-groups:bind-session', request),
    unbindSession: (request: { sessionId: string }): Promise<{ ok: boolean; unbound: boolean }> =>
      ipcRenderer.invoke('model-groups:unbind-session', request),
    getSessionBinding: (request: { sessionId: string }): Promise<import('../shared/modelGroups').ModelGroupSessionBindingView | null> =>
      ipcRenderer.invoke('model-groups:get-session-binding', request),
    alignmentPlan: (request: { routeId: string; activityWindow?: import('../shared/modelGroups').ModelGroupAlignmentActivityWindow }): Promise<import('../shared/modelGroups').ModelGroupAlignmentPlanView> =>
      ipcRenderer.invoke('model-groups:alignment-plan', request),
    alignmentApply: (request: { routeId: string; planId: string; activityWindow?: import('../shared/modelGroups').ModelGroupAlignmentActivityWindow }): Promise<{ planId: string; pending: number }> =>
      ipcRenderer.invoke('model-groups:alignment-apply', request),
    alignmentUndo: (request: { routeId: string; planId: string }): Promise<{ undone: number }> =>
      ipcRenderer.invoke('model-groups:alignment-undo', request),
    alignmentPending: (request: { routeId: string }): Promise<import('../shared/modelGroups').ModelGroupAlignmentPendingView[]> =>
      ipcRenderer.invoke('model-groups:alignment-pending', request),
    switchOffer: (request: { sessionId: string; providerGroupExhausted?: boolean; excludeCurrentModel?: boolean }): Promise<import('../shared/modelGroups').ModelGroupSwitchOffer | null> =>
      ipcRenderer.invoke('model-groups:switch-offer', request),
    applySwitchOffer: (request: {
      sessionId: string;
      offer: import('../shared/modelGroups').ModelGroupSwitchOffer;
      providerGroupExhausted?: boolean;
      excludeCurrentModel?: boolean;
    }): Promise<import('../shared/modelGroups').ModelGroupApplySwitchOfferResult> =>
      ipcRenderer.invoke('model-groups:apply-switch-offer', request),
  },

  ghosts: {
    activateBrowser: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('ghosts:activate-browser', id),
    mailPreview: (sessionId: string, url: string, read: boolean, opened = false, providerId?: string) => ipcRenderer.invoke('ghosts:mail-preview', sessionId, url, read, opened, providerId),
    openRemoteSettings: (target: import('../shared/remotePluginSettings').RemotePluginSettingsTarget): Promise<import('../shared/remotePluginSettings').RemotePluginSettingsView> =>
      ipcRenderer.invoke('device-link:plugin-settings:open', target),
    closeRemoteSettings: (id: string): Promise<void> => ipcRenderer.invoke('device-link:plugin-settings:close', id),
    openRemotePreview: (target: import('../shared/remotePluginPreview').RemotePluginPreviewTarget): Promise<{ ok: true; url: string }> =>
      ipcRenderer.invoke('device-link:plugin-preview:open', target),
    closeRemotePreview: (url: string): Promise<void> => ipcRenderer.invoke('device-link:plugin-preview:close', url),
    onRemoteSettingsDirectory: fanOutRemoteSettingsDirectory,
    onRemoteSettingsStatus: fanOutRemoteSettingsStatus,
    answerRemoteSettingsDirectory: (answer: import('../shared/remotePluginSettings').RemotePluginSettingsDirectoryAnswer): Promise<void> =>
      ipcRenderer.invoke('device-link:plugin-settings:answer-directory', answer),
    recommendationsSync:
      (): import('../shared/homePluginRecommendations').HomePluginRecommendationsSnapshot =>
        ipcRenderer.sendSync('ghosts:recommendations'),
    listSync: (): { ghosts: unknown[] } => ipcRenderer.sendSync('ghosts:list'),
    recentUsageSync: (): { ids: string[] } => {
      try {
        const result = ipcRenderer.sendSync('ghosts:recent-usage') as { ids?: unknown } | null;
        return {
          ids: Array.isArray(result?.ids)
            ? result.ids.filter((id): id is string => typeof id === 'string')
            : [],
        };
      } catch {
        return { ids: [] };
      }
    },
    markUsed: (id: string): Promise<{ ids: string[] }> =>
      ipcRenderer.invoke('ghosts:mark-used', id),
    unreadSync: (): { entries: GhostUnreadEntry[] } => {
      try {
        const result = ipcRenderer.sendSync('ghosts:unread') as { entries?: unknown } | null;
        if (!Array.isArray(result?.entries)) return { entries: [] };
        const entries: GhostUnreadEntry[] = [];
        for (const raw of result.entries) {
          if (typeof raw !== 'object' || raw === null) continue;
          const { ghostId, summary, needsAction, at } = raw as Record<string, unknown>;
          if (typeof ghostId !== 'string' || typeof at !== 'number') continue;
          entries.push({
            ghostId,
            ...(typeof summary === 'string' ? { summary } : {}),
            ...(needsAction === true ? { needsAction: true } : {}),
            at,
          });
        }
        return { entries };
      } catch {
        return { entries: [] };
      }
    },
    clearUnread: (id: string, seenAt?: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('ghosts:clear-unread', id, seenAt),
    setupStatus: (id: string): Promise<unknown> => ipcRenderer.invoke('ghosts:setup-status', id),
    install: (
      lizFilePath: string,
      opts: { enable?: boolean; expectedPackageSha256: string },
    ): Promise<{ ghost: unknown }> => ipcRenderer.invoke('ghosts:install', lizFilePath, opts),
    update: (
      lizFilePath: string,
      opts: {
        expectedPackageSha256: string;
        expectedInstalledApproval: string;
        expectedInstalledInstanceId: string;
        alwaysConfirm?: boolean;
      },
    ): Promise<{ ghost: unknown }> => ipcRenderer.invoke('ghosts:update', lizFilePath, opts),
    errandPrefsSync: (
      id: string,
    ): { config: Record<string, unknown>; auxiliaryModelLabel?: string | null } =>
      ipcRenderer.sendSync('ghosts:errand-prefs', id),
    setErrandConfig: (
      id: string,
      config: Record<string, unknown> | null,
    ): Promise<{ config: Record<string, unknown> }> =>
      ipcRenderer.invoke('ghosts:errand-prefs:set', id, config),
    fileOpener: (id: string): Promise<{ declared: boolean; enabled: boolean }> =>
      ipcRenderer.invoke('ghosts:file-opener:get', id),
    setFileOpener: (id: string, enabled: boolean): Promise<{ declared: boolean; enabled: boolean }> =>
      ipcRenderer.invoke('ghosts:file-opener:set', id, enabled),
    githubRelease: (action: 'check' | 'update' | 'sign-in', instanceId: string, assetId?: number):
      Promise<import('../shared/githubPluginRelease').GithubPluginReleaseResult | boolean> =>
      ipcRenderer.invoke('ghosts:github-release', action, instanceId, assetId),
    onGithubReleaseProgress: fanOutGithubPluginReleaseProgress,
    installGithubRelease: (action: 'install' | 'sign-in', url?: string, requestId?: string):
      Promise<import('../shared/githubPluginRelease').GithubPluginReleaseInstallResult | boolean> =>
      ipcRenderer.invoke('ghosts:install-github-release', action, url, requestId),
    pickFile: (): Promise<{ canceled: true } | { filePath: string }> =>
      ipcRenderer.invoke('ghosts:pick-file'),
    inspect: (
      lizFilePath: string,
      opts?: { expectedInstalledInstanceId: string; expectedInstalledApproval: string },
    ): Promise<{
      manifest: unknown;
      trust: unknown;
      packageSha256: string;
      unsupportedSlots: string[];
      iconDataUrl?: string;
    }> => opts === undefined
      ? ipcRenderer.invoke('ghosts:inspect', lizFilePath)
      : ipcRenderer.invoke('ghosts:inspect', lizFilePath, opts),
    uninstall: (id: string, confirmed?: ConfirmedGhostUninstall): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:uninstall', id, confirmed),
    export: (
      id: string,
    ): Promise<{ status: 'saved'; savedPath: string } | { status: 'canceled' }> =>
      ipcRenderer.invoke('ghosts:export', id),
    openRetirement: (id: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:open-retirement', id),
    onRetirementOpen: (callback: (id: string) => void): (() => void) =>
      fanOutRetirementOpen((id: unknown) => { if (typeof id === 'string') callback(id); }),
    acknowledgeRetirement: (id: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:acknowledge-retirement', id),
    setEnabled: (id: string, enabled: boolean, expectedInstalledApproval?: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:set-enabled', id, enabled, expectedInstalledApproval),
    uiPrompts: (): Promise<Array<{id: string; name: string; version: string}>> => ipcRenderer.invoke('ghosts:ui-prompts'),
    deferUiPrompt: (id: string, version: string): Promise<void> => ipcRenderer.invoke('ghosts:defer-ui-prompt', id, version),
    onUiPromptsChanged: (callback: () => void): (() => void) => fanOutGhostUiPromptsChanged(callback),
    requestUiApproval: (id: string): Promise<{ granted: boolean }> => ipcRenderer.invoke('ghosts:request-ui-approval', id),
    requestTaskApproval: (id: string, capability?: 'observe' | 'companions' | 'checks'): Promise<{ granted: boolean }> =>
      ipcRenderer.invoke('ghosts:request-task-approval', id, capability),
    getControlPoints: (id: string): Promise<GhostControlPointInfo[]> =>
      ipcRenderer.invoke('ghosts:control-points:get', id),
    listControlPointCandidates: (point: import('../shared/ghost').GhostControlPointId): Promise<GhostControlPointCandidate[]> =>
      ipcRenderer.invoke('ghosts:control-points:candidates', point),
    listEventSources: (): Promise<import('../shared/ghost').GhostEventSourceCandidate[]> =>
      ipcRenderer.invoke('ghosts:event-sources'),
    runtimePlugins: (sessionId: string, settings?: import('../shared/pluginRuntime').RuntimePluginSettings): Promise<import('../shared/pluginRuntime').RuntimePluginSettings> =>
      ipcRenderer.invoke('maker:runtime-plugins', sessionId, settings),
    companionPayloadPlugins: (botId: string, pluginId?: string, enabled?: boolean, scope?: import('../shared/pluginRuntime').CompanionPayloadScope): Promise<string[]> =>
      ipcRenderer.invoke('maker:companion-payload-plugins', botId, pluginId, enabled, scope),
    listPickerModels: (): Promise<GhostPickerModel[]> => ipcRenderer.invoke('ghosts:models:list'),
    routeNewTask: (pluginId: string, data: GhostStartTaskPointData): Promise<GhostStartTaskRouteResult> =>
      ipcRenderer.invoke('ghosts:start-task:route', pluginId, data),
    listBackgroundTasks: (id: string): Promise<{
      items: Array<{ taskId: string; title: string; status: 'active' | 'archived'; updatedAt: number; running: boolean }>;
    }> => ipcRenderer.invoke('ghosts:background-tasks:list', id),
    revealBackgroundTask: (id: string, taskId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:background-tasks:reveal', id, taskId),
    workdirPrefsSync: (workdir: string): { disabled: string[]; workdirKey?: string } =>
      ipcRenderer.sendSync('ghosts:workdir-prefs', workdir),
    workdirPrefs: (workdir: string): Promise<{ disabled: string[]; workdirKey?: string }> =>
      ipcRenderer.invoke('ghosts:workdir-prefs', workdir),
    setWorkdirDisabled: (
      workdir: string,
      id: string,
      disabled: boolean,
    ): Promise<{ disabled: string[] }> =>
      ipcRenderer.invoke('ghosts:workdir-prefs:set', workdir, id, disabled),
    peekPendingInstall: (): Promise<PendingCindyFileInstall | null> =>
      ipcRenderer.invoke('ghosts:take-pending-install'),
    onChanged: fanOutGhostsChanged,
    onWorkdirPrefsChanged: fanOutGhostWorkdirPrefsChanged,
    onErrandPrefsChanged: fanOutGhostErrandPrefsChanged,
    onSetupNavigate: (
      callback: (
        payload:
          | { sessionId: string; target: 'plugin_settings'; ghostId: string }
          | { sessionId: string; target: 'client_settings' },
      ) => void,
    ): (() => void) =>
      fanOutGhostSetupNavigate((raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        const value = raw as Record<string, unknown>;
        if (typeof value.sessionId !== 'string' || value.sessionId.length === 0) return;
        if (
          value.target === 'plugin_settings' &&
          typeof value.ghostId === 'string' &&
          value.ghostId.length > 0
        ) {
          callback({
            sessionId: value.sessionId,
            target: 'plugin_settings',
            ghostId: value.ghostId,
          });
          return;
        }
        if (value.target === 'client_settings') {
          callback({ sessionId: value.sessionId, target: 'client_settings' });
        }
      }),
    onRecentUsageChanged: fanOutGhostRecentUsageChanged,
    onInstallRequested: fanOutGhostInstallRequested,
    onRuntimeChanged: fanOutGhostRuntimeChanged,
    onLibraryReplaced: fanOutGhostLibraryReplaced,
    onPreviewMedia: fanOutGhostPreviewMedia,
    onCardUpdated: fanOutGhostCardUpdated,
    onCardPending: fanOutGhostCardPending,
    getCardPendingSnapshot: () => ipcRenderer.invoke('ghosts:card:pending-snapshot'),
    onSessionActivity: fanOutGhostSessionActivity,
    onUserMessageBlocked: fanOutGhostMessageBlocked,
    onUserMessageRewritten: fanOutGhostMessageRewritten,
    onAssistantMessageRewritten: fanOutGhostAssistantRewritten,
    onAssistantMessagePending: fanOutGhostAssistantPending,
    onHookFused: fanOutGhostHookFused,
    onNotify: fanOutGhostNotify,
    onBadge: fanOutGhostBadge,
    onUnreadSnapshot: fanOutGhostUnreadSnapshot,
    onConfirmRequest: fanOutGhostConfirmRequest,
    onConfirmDismissed: fanOutGhostConfirmDismissed,
    onModelPickerRequest: fanOutGhostModelPickerRequest,
    onModelPickerDismissed: fanOutGhostModelPickerDismissed,
    answerRemoteModelPicker: (viewId: string, requestId: string, route: import('../shared/pluginTasks').PluginTaskRoute | null) =>
      ipcRenderer.invoke('device-link:plugin-settings:answer-model-picker', { viewId, requestId, route }),
    resolveModelPicker: (
      requestId: string,
      route: import('../shared/pluginTasks').PluginTaskRoute | null,
      options?: {
        cleared?: true;
        decisionChoice?: import('../shared/pluginModelPicker').PluginDecisionModelPickerChoice;
      },
    ) =>
      ipcRenderer.invoke('ghosts:model-picker:resolve', {
        requestId,
        route,
        ...(options?.cleared ? { cleared: true } : {}),
        ...(options?.decisionChoice ? { decisionChoice: options.decisionChoice } : {}),
      }),
    resolveConfirm: (requestId: string, confirmed: boolean): Promise<{ handled: boolean }> =>
      ipcRenderer.invoke('ghosts:confirm:resolve', { requestId, confirmed }),
    onFormRequest: fanOutGhostFormRequest,
    onFormDismissed: fanOutGhostFormDismissed,
    resolveForm: (requestId: string, answer: import('../shared/ghostForm').GhostFormAnswer): Promise<{ handled: boolean }> =>
      ipcRenderer.invoke('ghosts:form:resolve', { requestId, answer }),
    onForgeOidcInstallConfirmRequest: fanOutForgeOidcInstallConfirmRequest,
    onForgeOidcInstallConfirmDismissed: fanOutForgeOidcInstallConfirmDismissed,
    resolveForgeOidcInstallConfirm: (
      requestId: string,
      confirmed: boolean,
    ): Promise<{ handled: boolean }> =>
      ipcRenderer.invoke('forge-oidc-install:resolve-confirm', { requestId, confirmed }),
    onInstallConsentRequest: fanOutGhostInstallConsentRequest,
    onInstallConsentDismissed: fanOutGhostInstallConsentDismissed,
    resolveInstallConsent: (
      requestId: string,
      confirmed: boolean,
      options?: { deferAfterEngineTurns?: boolean },
    ): Promise<{ handled: boolean }> =>
      ipcRenderer.invoke('ghosts:install-consent:resolve', {
        requestId,
        confirmed,
        ...(options?.deferAfterEngineTurns ? { deferAfterEngineTurns: true } : {}),
      }),
    onPreviewOpen: fanOutGhostPreviewOpen,
    onTaskViewOpen: fanOutGhostTaskViewOpen,
    onScheduleDraft: fanOutGhostScheduleDraft,
    getCard: (
      callId: string,
    ): Promise<{
      card: { callId: string; ghostId: string; html: string; height: number; v: number; updatedAt?: number } | null;
    }> => ipcRenderer.invoke('ghosts:card:get', callId),
    taskArchiveStatus: (id: string) => ipcRenderer.invoke('ghosts:task-archive-status', id),
    listCardsBySession: (
      sessionId: string | import('../shared/ghostCardTaskPr').TaskPrQuery,
    ) => ipcRenderer.invoke('ghosts:card:list-by-session', sessionId),
    getRemoteCard: (
      deviceId: string,
      sessionId: string,
      callId: string,
    ): Promise<{
      card: { ghostId: string; html: string; height: number; revision: string; externalLinks: boolean; mailUpload?: boolean;
        pending?: import('@cindy/maker-shared/ghost-card-action').GhostCardPendingView | null } | null;
      unsupported?: true;
      failed?: true;
    }> => ipcRenderer.invoke('ghosts:card:get-remote', deviceId, sessionId, callId),
    uploadRemoteMailAttachment: (deviceId: string): Promise<{ ok: boolean; attachment: { url: string; name: string } | null }> =>
      ipcRenderer.invoke('ghosts:card:remote-mail-attachment', deviceId),
    noteSessionFocused: (sessionId: string | null): void =>
      ipcRenderer.send('ghosts:session-focused', sessionId),
    reportCardHeight: (callId: string, height: number): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:card:report-height', callId, height),
    dispatchCardAction: (
      callId: string,
      actionId: string,
      prompt?: string,
      formValues?: Record<string, string>,
      formChange?: boolean,
      modelSelection?: PluginModelSelection & { agentDeviceId?: string },
    ): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('ghosts:card:action', callId, actionId, prompt, formValues, formChange, modelSelection),
    resolvePanelMedia: (
      uri: string,
      purpose?: 'attach' | 'menu',
      instanceId?: string,
      sourceToken?: string,
    ): Promise<
      | { url: string; kind?: 'image' }
      | {
          url: string;
          kind: 'video';
          absPath: string;
          size: number;
          name: string;
          ext: string;
          mimeType: string;
        }
    > => sourceToken !== undefined
      ? ipcRenderer.invoke('ghosts:resolve-panel-media', uri, purpose, instanceId, sourceToken)
      : instanceId === undefined
      ? ipcRenderer.invoke('ghosts:resolve-panel-media', uri, purpose)
      : ipcRenderer.invoke('ghosts:resolve-panel-media', uri, purpose, instanceId),
    acquirePanelSlot: (
      instanceKey: string,
      requestId?: string,
      scope?: string,
    ): Promise<{ acquired: boolean; token: string | null }> =>
      scope !== undefined
        ? ipcRenderer.invoke('ghosts:acquire-panel-slot', instanceKey, requestId, scope)
        : requestId === undefined
          ? ipcRenderer.invoke('ghosts:acquire-panel-slot', instanceKey)
          : ipcRenderer.invoke('ghosts:acquire-panel-slot', instanceKey, requestId),
    releasePanelSlot: (
      instanceKey: string,
      token: string,
      scope?: string,
    ): Promise<{ released: boolean }> =>
      scope === undefined
        ? ipcRenderer.invoke('ghosts:release-panel-slot', instanceKey, token)
        : ipcRenderer.invoke('ghosts:release-panel-slot', instanceKey, token, scope),
    runtimeStates: (): Promise<{ states: Record<string, string> }> =>
      ipcRenderer.invoke('ghosts:runtime-states'),
    reload: (id: string): Promise<{ state: string }> => ipcRenderer.invoke('ghosts:reload', id),
    usageSummary: (id: string): Promise<import('../shared/pluginUsage').PluginUsageSummary | null> => ipcRenderer.invoke('ghosts:usage-summary', id),
    recordViewActivation: (activation: import('../shared/pluginUsage').PluginViewUsageActivation): Promise<void> =>
      ipcRenderer.invoke('ghosts:record-view-activation', activation),
    usageHistory: (): Promise<{ subjectId: string; ghostId: string; displayName: string; sourceKind: string }[]> => ipcRenderer.invoke('ghosts:usage-history'),
    usageHistorySummary: (subjectId: string): Promise<import('../shared/pluginUsage').PluginUsageSummary | null> => ipcRenderer.invoke('ghosts:usage-history-summary', subjectId),
    readme: (id: string, locale?: string): Promise<import('@cindy/plugin-protocol').GhostReadmeContent | null> =>
      ipcRenderer.invoke('ghosts:readme', id, locale),
    libraryOverview: (id: string): Promise<import('../shared/ghost').GhostLibraryOverview> =>
      ipcRenderer.invoke('ghosts:library-overview', id),
    reusableAccounts: (id: string): Promise<import('../shared/pluginAccountReuse').GhostAccountReuseGroup[]> =>
      ipcRenderer.invoke('ghosts:reusable-accounts', id),
    reuseAccount: (id: string, request: import('../shared/pluginAccountReuse').GhostAccountReuseAction): Promise<import('../shared/pluginAccountReuse').GhostAccountReuseResult> =>
      ipcRenderer.invoke('ghosts:reuse-account', id, request),
    handoffList: (id: string, withSource?: true | string) => ipcRenderer.invoke('ghosts:handoff-list', id, withSource),
    handoffFolder: (id: string, source?: string, open?: true): Promise<string | null> =>
      ipcRenderer.invoke('ghosts:handoff-folder', id, source, open),
    handoffDelete: (id: string, ref: string): Promise<{ existed: boolean }> =>
      ipcRenderer.invoke('ghosts:handoff-delete', id, ref),
    libraryPickLocation: (
      id: string,
    ): Promise<{
      ok: boolean;
      cancelled?: boolean;
      candidate?: string;
      warnings?: string[];
      message?: string;
    }> => ipcRenderer.invoke('ghosts:library-pick-location', id),
    libraryBind: (
      id: string,
      candidate: string,
    ): Promise<{ ok: boolean; message?: string; warnings?: string[] }> =>
      ipcRenderer.invoke('ghosts:library-bind', id, candidate),
    libraryRelocate: (id: string, candidate: string): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke('ghosts:library-relocate', id, candidate),
    libraryRevertDefault: (id: string): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke('ghosts:library-revert-default', id),
    libraryUnbind: (id: string): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke('ghosts:library-unbind', id),
    libraryDelete: (id: string): Promise<{ ok: boolean; cancelled?: boolean; message?: string }> =>
      ipcRenderer.invoke('ghosts:library-delete', id),
    libraryReattachLegacy: (id: string): Promise<{ ok: boolean; cancelled?: boolean; message?: string }> =>
      ipcRenderer.invoke('ghosts:library-reattach-legacy', id),
    legacyRecoveryStatus: (): Promise<
      import('../shared/legacyGhostRecovery').LegacyGhostRecoveryStatus
    > => ipcRenderer.invoke('ghosts:legacy-recovery-status'),
    retryLegacyRecovery: (): Promise<
      import('../shared/legacyGhostRecovery').LegacyGhostRecoveryStatus
    > => ipcRenderer.invoke('ghosts:retry-legacy-recovery'),
    devRuntime: (action: 'status' | 'spawn' | 'stop' | 'crash', id?: string): Promise<unknown> =>
      ipcRenderer.invoke('ghosts:dev-runtime', action, id),
    devCall: (id: string, tool: string, args: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('ghosts:dev-runtime', 'call', id, { tool, args }),
  },

  pluginMarket: {
    authorUsage: (pluginId: string): Promise<import('@cindy/plugin-protocol').PluginAuthorUsage | null> =>
      ipcRenderer.invoke('plugin-market:author-installations', pluginId),
    reviewTarget: (request: import('../shared/pluginMarket').PluginReviewTargetRequest): Promise<import('../shared/pluginMarket').PluginReviewTarget> =>
      ipcRenderer.invoke('plugin-market:review-target', request),
    reviews: (
      target: import('../shared/pluginMarket').PluginReviewTarget,
      cursor: string | null = null,
      textOnly = false,
      options?: { unreplied?: boolean; sort?: 'latest' | 'activity' },
    ): Promise<import('@cindy/plugin-protocol').PluginReviewsPage> =>
      ipcRenderer.invoke('plugin-market:reviews:v4', target, cursor, { textOnly, ...options }).catch((error: unknown) => {
        if (extractIpcError(error)?.code !== 'UNSUPPORTED_CAPABILITY') throw error;
        return ipcRenderer.invoke('plugin-market:reviews:v3', target, cursor, textOnly).catch((fallbackError: unknown) => {
          if (extractIpcError(fallbackError)?.code !== 'UNSUPPORTED_CAPABILITY') throw fallbackError;
          return ipcRenderer.invoke('plugin-market:reviews', target, cursor);
        });
      }),
    feedback: (target: import('../shared/pluginMarket').PluginReviewTarget | null, ids: string[], page?: import('@cindy/plugin-protocol').FeedbackOptions): Promise<import('@cindy/plugin-protocol').ReviewFeedback[] | null> =>
      ipcRenderer.invoke('plugin-market:feedback', target, ids, ...(page ? [page] : [])).catch((error: unknown) => {
        if (extractIpcError(error)?.code === 'UNSUPPORTED_CAPABILITY') return [];
        throw error;
      }),
    writeFeedback: (target: import('../shared/pluginMarket').PluginReviewTarget | null, input: import('@cindy/plugin-protocol').FeedbackWrite): Promise<boolean> =>
      ipcRenderer.invoke('plugin-market:feedback-write', target, input),
    myReview: (target: import('../shared/pluginMarket').PluginReviewTarget): Promise<import('@cindy/plugin-protocol').MyPluginReviewResponse> =>
      ipcRenderer.invoke('plugin-market:my-review', target),
    putMyReview: (target: import('../shared/pluginMarket').PluginReviewTarget, input: Pick<import('@cindy/plugin-protocol').PutMyPluginReview, 'anonymous' | 'stars' | 'text'>): Promise<import('@cindy/plugin-protocol').PutMyPluginReviewResponse> =>
      ipcRenderer.invoke('plugin-market:put-my-review', target, input),
    deleteMyReview: (target: import('../shared/pluginMarket').PluginReviewTarget): Promise<void> =>
      ipcRenderer.invoke('plugin-market:delete-my-review', target),
    lookup: (ghostIds: string[]): Promise<import('../shared/pluginMarket').PluginMarketSnapshot> =>
      ipcRenderer.invoke('plugin-market:lookup', ghostIds),
    query: (input: import('../shared/pluginMarket').PluginMarketQuery): Promise<import('../shared/pluginMarket').PluginMarketPage> =>
      ipcRenderer.invoke('plugin-market:query', input),
    cancelOfficialModelPlugins: (): Promise<void> => ipcRenderer.invoke('plugin-market:cancel-official-model-plugins'),
    officialModelPlugins: (cursor: string | null): Promise<import('../shared/pluginMarket').OfficialModelPluginPage> =>
      ipcRenderer.invoke('plugin-market:official-model-plugins', cursor),
    recommendations: (pluginIds?: string[]): Promise<import('../shared/pluginMarket').PluginMarketItem[]> =>
      ipcRenderer.invoke('plugin-market:recommendations', pluginIds),
    snapshot: (): Promise<import('../shared/pluginMarket').PluginMarketSnapshot> =>
      ipcRenderer.invoke('plugin-market:snapshot'),
    detail: (pluginId: string, options?: { includeReadme?: boolean; includeUpdates?: boolean }): Promise<import('../shared/pluginMarket').PluginMarketDetail> =>
      options ? ipcRenderer.invoke('plugin-market:detail', pluginId, options) : ipcRenderer.invoke('plugin-market:detail', pluginId),
    groupPreviews: (ids: string[], scope?: 'public' | 'organization'): Promise<import('@cindy/maker-shared/botGroupChat').GroupPluginPreview[]> =>
      scope === 'public' ? ipcRenderer.invoke('plugin-market:public-previews', ids) : ipcRenderer.invoke('plugin-market:organization-previews', ids),
    publicSharePreview: (url: string): Promise<import('@cindy/maker-shared/botGroupChat').GroupPluginPreview | null> =>
      ipcRenderer.invoke('plugin-market:public-share-preview', url),
    prepareShare: (pluginId: string, options?: import('../shared/share').ShareOptions): Promise<import('../shared/share').ShareContent> =>
      ipcRenderer.invoke('plugin-market:prepare-share', pluginId, options),
    prepareLocalShare: (instanceId: string, operationId: string, options: import('../shared/share').ShareOptions, expected: import('../shared/share').LocalPluginShareBinding, uploadConfirmed: boolean): Promise<import('../shared/share').SharePreparation> =>
      ipcRenderer.invoke('plugin-market:prepare-local-share', instanceId, operationId, options, expected, uploadConfirmed),
    releaseLocalShare: (operationId: string): Promise<void> =>
      ipcRenderer.invoke('plugin-market:release-local-share', operationId),
    localShareDetail: (snapshotId: string): Promise<import('@cindy/plugin-protocol').LocalPluginShareSnapshot> =>
      ipcRenderer.invoke('plugin-market:local-share-detail', snapshotId),
    installLocalShare: (snapshotId: string, expected: import('@cindy/plugin-protocol').LocalPluginShareSnapshot): Promise<{ ghost: import('../shared/ghost').InstalledGhost }> =>
      ipcRenderer.invoke('plugin-market:install-local-share', snapshotId, expected),
    localIcons: (
      requests: import('../shared/pluginMarket').PluginMarketLocalIconRequest[],
    ): Promise<import('../shared/pluginMarket').PluginMarketLocalIconResult[]> =>
      ipcRenderer.invoke('plugin-market:local-icons', requests),
    cachedServerIcon: (request: {
      sha256: string;
      variant: 'thumb' | 'full';
      url?: string | null;
      fetch?: boolean;
    }): Promise<string | null> =>
      ipcRenderer.invoke('plugin-market:cached-server-icon', request),
    install: (
      pluginId: string,
      options: import('../shared/pluginMarket').PluginMarketInstallOptions,
    ): Promise<import('../shared/pluginMarket').PluginMarketInstallResult> =>
      ipcRenderer.invoke('plugin-market:install', pluginId, options),
    uninstall: (pluginId: string, confirmed?: ConfirmedGhostUninstall): Promise<{ ok: true }> =>
      ipcRenderer.invoke('plugin-market:uninstall', pluginId, confirmed),
    consumeRemovalNotice: (): Promise<
      import('../shared/pluginMarket').PluginRemovalUserNotice | null
    > => ipcRenderer.invoke('plugin-market:consume-removal-notice'),
    onRemovalNoticeAvailable: fanOutPluginRemovalNoticeAvailable,
    onUpdateConsentHoldsChanged: fanOutPluginUpdateConsentHoldsChanged,
    onInstallProgress: (
      callback: (
        progress: import('../shared/pluginMarket').PluginMarketInstallProgress,
        ownerStamp?: unknown,
      ) => void,
    ): (() => void) =>
      fanOutPluginInstallProgress((data, ownerStamp) =>
        callback(data as import('../shared/pluginMarket').PluginMarketInstallProgress, ownerStamp),
      ),
    listSources: (): Promise<import('../shared/pluginMarket').MarketSourceSummary[]> =>
      ipcRenderer.invoke('plugin-market:list-sources'),
    pickLocalSource: (
      defaultPath?: string,
    ): Promise<
      | { canceled: true }
      | { canceled: false; summary: import('../shared/pluginMarket').MarketSourceSummary }
    > => ipcRenderer.invoke('plugin-market:pick-local-source', defaultPath),
    addSource: (input: {
      source: string;
      ref?: string;
      sparsePaths?: string[];
    }): Promise<import('../shared/pluginMarket').MarketSourceSummary> =>
      ipcRenderer.invoke('plugin-market:add-source', input),
    removeSource: (name: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('plugin-market:remove-source', name),
    refreshSource: (name: string): Promise<import('../shared/pluginMarket').MarketSourceSummary> =>
      ipcRenderer.invoke('plugin-market:refresh-source', name),
    gitPreflight: (): Promise<{ ok: boolean; version: string | null }> =>
      ipcRenderer.invoke('plugin-market:git-preflight'),
  },
  pluginContributions: {
    reviewUpdates: () => ipcRenderer.invoke('plugin-contributions:review-updates'),
    markReviewRead: (pluginId: string, key: string) => ipcRenderer.invoke('plugin-contributions:mark-review-read', { pluginId, key }),
    prepare: (instanceId: string, expected?: import('../shared/pluginContributions').ContributionInstallationBinding) => ipcRenderer.invoke('plugin-contributions:prepare', { instanceId, expected }),
    submit: (preparedId: string) => ipcRenderer.invoke('plugin-contributions:submit', preparedId),
    status: (localId: string) => ipcRenderer.invoke('plugin-contributions:status', localId),
    cancel: (localId: string) => ipcRenderer.invoke('plugin-contributions:cancel', localId),
    delist: input => ipcRenderer.invoke('plugin-contributions:delist', input),
    cancelReview: (pluginId: string, release: { releaseId: string; sha256: string; revision: string }) => ipcRenderer.invoke('plugin-contributions:cancel-review', { pluginId, release }),
    setAnonymity: (pluginId: string, anonymous: boolean) => ipcRenderer.invoke('plugin-contributions:set-anonymity', { pluginId, anonymous }),
    discard: (preparedId: string) => ipcRenderer.invoke('plugin-contributions:discard', preparedId),
    list: (input: { query: string; filter: import('../shared/pluginContributions').MyPluginFilter; cursor?: string }) => ipcRenderer.invoke('plugin-contributions:list', input),
    submission: (pluginId: string, submissionId: string) => ipcRenderer.invoke('plugin-contributions:submission', { pluginId, submissionId }),
    releases: (pluginId: string, cursor?: string) => ipcRenderer.invoke('plugin-contributions:releases', { pluginId, ...(cursor ? { cursor } : {}) }),
    detail: (pluginId: string, cursor?: string) => ipcRenderer.invoke('plugin-contributions:detail', { pluginId, ...(cursor ? { cursor } : {}) }),
  } satisfies import('../shared/pluginContributions').PluginContributionsApi,
  pluginPublisher: {
    startInstalled: (
      instanceId: string,
      expected?: import('../shared/pluginContributions').ContributionInstallationBinding,
    ): Promise<{ transferId: string; uploadId: string | null }> =>
      ipcRenderer.invoke('plugin-publisher:start-installed', { instanceId, ...(expected ? { expected } : {}) }),
    status: (transferId: string): Promise<{ progress: unknown }> =>
      ipcRenderer.invoke('plugin-publisher:status', transferId),
    cancel: (transferId: string): Promise<{ cancelled: boolean }> =>
      ipcRenderer.invoke('plugin-publisher:cancel', transferId),
    onProgress: fanOutPluginPublisherProgress,
    onConfirm: fanOutPluginPublisherConfirm,
    resolveConfirm: (
      requestId: string,
      confirmed: boolean,
      visibilityAudience?: import('../shared/pluginAuthor').AuthorVisibilityAudience,
    ): Promise<{ handled: boolean }> =>
      ipcRenderer.invoke('plugin-publisher:resolve-confirm', {
        requestId,
        confirmed,
        ...(visibilityAudience ? { visibilityAudience } : {}),
      }),
  },
  pluginAuthor: {
    listPlugins: (cursor?: string) => ipcRenderer.invoke('plugin-author:list-plugins', cursor),
    reviewUpdates: () => ipcRenderer.invoke('plugin-author:review-updates'),
    plugin: (pluginId: string) => ipcRenderer.invoke('plugin-author:plugin', pluginId),
    updatePlugin: (pluginId: string, update: import('../shared/pluginAuthor').PersonalPluginUpdate) =>
      ipcRenderer.invoke('plugin-author:update-plugin', { pluginId, update }),
    cancelReview: (pluginId: string, releaseId: string) =>
      ipcRenderer.invoke('plugin-author:cancel-review', { pluginId, releaseId }),
    releases: (pluginId: string, cursor?: string) =>
      ipcRenderer.invoke('plugin-author:releases', { pluginId, ...(cursor ? { cursor } : {}) }),
    maintainers: (pluginId: string) => ipcRenderer.invoke('plugin-author:maintainers', pluginId),
    addMaintainer: (pluginId: string, membershipId: string) =>
      ipcRenderer.invoke('plugin-author:add-maintainer', { pluginId, membershipId }),
    removeMaintainer: (pluginId: string, authorizationId: string) =>
      ipcRenderer.invoke('plugin-author:remove-maintainer', { pluginId, authorizationId }),
    departments: () => ipcRenderer.invoke('plugin-author:departments'),
    departmentMembers: (departmentId: string, page: number) =>
      ipcRenderer.invoke('plugin-author:department-members', { departmentId, page }),
    searchColleagues: (query: string) => ipcRenderer.invoke('plugin-author:search-colleagues', query),
    lookupColleagues: (membershipIds: string[]) =>
      ipcRenderer.invoke('plugin-author:lookup-colleagues', membershipIds),
  } satisfies import('../shared/pluginAuthor').PluginAuthorRendererApi,
  voiceConversation: {
    realtimeCustomVoices: (route, id) => ipcRenderer.invoke('voice-conversation:realtime-custom-voices', route, id),
    cancelRealtimeCustomVoices: (id) => ipcRenderer.invoke('voice-conversation:cancel-realtime-custom-voices', id),
    realtimeModels: () => ipcRenderer.invoke('voice-conversation:realtime-models'),
    globalPreference: () => ipcRenderer.invoke('voice-conversation:global-preference'),
    setGlobalMode: (mode) => ipcRenderer.invoke('voice-conversation:set-global-mode', mode),
    setGlobalRealtimeTier: (tier, voicePref) =>
      ipcRenderer.invoke('voice-conversation:set-global-realtime-tier', tier, voicePref),
    setGlobalRealtimePreference: (selection) => ipcRenderer.invoke('voice-conversation:set-global-realtime', selection),
    setGlobalSpeechPreference: (selection, sentencePlayback) =>
      ipcRenderer.invoke('voice-conversation:set-global-speech', selection, sentencePlayback),
    setGlobalOpeningGreeting: (enabled) =>
      ipcRenderer.invoke('voice-conversation:set-global-opening-greeting', enabled),
    playOpeningGreeting: (callId) =>
      ipcRenderer.invoke('voice-conversation:play-opening-greeting', callId),
    setCompanionOverride: (botId, override) =>
      ipcRenderer.invoke('voice-conversation:set-companion-override', botId, override),
    effectiveConfig: (botId) => ipcRenderer.invoke('voice-conversation:effective-config', botId),
    setRealtimePreference: (botId, selection) => ipcRenderer.invoke('voice-conversation:set-realtime-preference', botId, selection),
    setRealtimeQuestion: (callId, pending) => ipcRenderer.invoke('voice-conversation:realtime-question', callId, pending),
    promoteTurn: (callId, inputId) => ipcRenderer.invoke("voice-conversation:promote-turn", callId, inputId),
    submitTurn: (callId, inputId, text, forceHandoff) => ipcRenderer.invoke("voice-conversation:submit-turn", callId, inputId, text, forceHandoff),
    models: () => ipcRenderer.invoke('voice-conversation:models'),
    voices: (selection) => ipcRenderer.invoke('voice-conversation:voices', selection),
    preview: (input) => ipcRenderer.invoke('voice-conversation:preview', input),
    readPreview: (previewId) => ipcRenderer.invoke('voice-conversation:read-preview', previewId),
    stopPreview: (previewId) => ipcRenderer.invoke('voice-conversation:stop-preview', previewId),
    preference: (botId) => ipcRenderer.invoke('voice-conversation:preference', botId),
    setPreference: (botId, selection, sentencePlayback) => ipcRenderer.invoke('voice-conversation:set-preference', botId, selection, sentencePlayback),
    start: (input) => ipcRenderer.invoke('voice-conversation:start', input),
    startPlayback: (input) => ipcRenderer.invoke('voice-conversation:start-playback', input),
    classifyExit: (callId, utteranceId, inputGeneration) => ipcRenderer.invoke('voice-conversation:classify-exit', callId, utteranceId, inputGeneration),
    audio: (input) => ipcRenderer.send('voice-conversation:audio', input),
    finishUtterance: (callId) => ipcRenderer.invoke('voice-conversation:finish-utterance', callId),
    setInputMuted: (callId, muted) => ipcRenderer.invoke('voice-conversation:set-input-muted', callId, muted),
    end: (callId) => ipcRenderer.invoke('voice-conversation:end', callId),
    speak: (input) => ipcRenderer.invoke('voice-conversation:speak', input),
    readSpeech: (callId, requestId) => ipcRenderer.invoke('voice-conversation:read-speech', callId, requestId),
    interrupt: (callId, position, throughResponse) => ipcRenderer.invoke('voice-conversation:interrupt', callId, position, throughResponse),
    callStatus: () => ipcRenderer.invoke('voice-conversation:call-status'),
    publishCallStatus: (update) => ipcRenderer.send('voice-conversation:call-publish', update),
    callCommand: (command) => ipcRenderer.invoke('voice-conversation:call-command', command),
    onCallStatus: (callback) => {
      const listener = (_event: unknown, update: Parameters<typeof callback>[0]) => callback(update);
      ipcRenderer.on('voice-conversation:call-status-changed', listener);
      return () => ipcRenderer.removeListener('voice-conversation:call-status-changed', listener);
    },
    onCallCommand: (callback) => {
      const listener = (_event: unknown, command: Parameters<typeof callback>[0]) => callback(command);
      ipcRenderer.on('voice-conversation:call-command', listener);
      return () => ipcRenderer.removeListener('voice-conversation:call-command', listener);
    },
    onEvent: (callback) => {
      const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
      ipcRenderer.on('voice-conversation:event', listener);
      return () => ipcRenderer.removeListener('voice-conversation:event', listener);
    },
    runVoiceConductorBenchmark: (input) => ipcRenderer.invoke('voice-conversation:benchmark-run', input),
  } satisfies VoiceConversationApi,
  voiceInput: createVoiceInputBridge(),

  windowBehavior: {
    getLoginItem: (): Promise<LoginItemState> => ipcRenderer.invoke(LOGIN_ITEM_GET_CHANNEL),
    setLoginItem: (enabled: boolean): Promise<LoginItemState> =>
      ipcRenderer.invoke(LOGIN_ITEM_SET_CHANNEL, enabled),
    getMenubarState: (): Promise<MenubarState> => ipcRenderer.invoke(MENUBAR_GET_STATE_CHANNEL),
    setMenubarEnabled: (enabled: boolean): Promise<MenubarState> =>
      ipcRenderer.invoke(MENUBAR_SET_ENABLED_CHANNEL, enabled),
    getAwayGuardState: (): Promise<AwayGuardState> => ipcRenderer.invoke(AWAY_GUARD_GET_STATE_CHANNEL),
    setAwayGuardEnabled: (enabled: boolean): Promise<AwayGuardState> =>
      ipcRenderer.invoke(AWAY_GUARD_SET_ENABLED_CHANNEL, enabled),
    setAwayGuardDelay: (delaySeconds: AwayGuardDelaySeconds | null): Promise<AwayGuardState> =>
      ipcRenderer.invoke(AWAY_GUARD_SET_DELAY_CHANNEL, delaySeconds),
    setAwayGuardAppearance: (appearance: AwayGuardAppearance): Promise<AwayGuardState> =>
      ipcRenderer.invoke(AWAY_GUARD_SET_APPEARANCE_CHANNEL, appearance),
    chooseAwayGuardCustomImage: (): Promise<AwayGuardState> =>
      ipcRenderer.invoke(AWAY_GUARD_CHOOSE_CUSTOM_IMAGE_CHANNEL),
    clearAwayGuardCustomImage: (): Promise<AwayGuardState> =>
      ipcRenderer.invoke(AWAY_GUARD_CLEAR_CUSTOM_IMAGE_CHANNEL),
    previewAwayGuard: (): Promise<AwayGuardPreviewResult> => ipcRenderer.invoke(AWAY_GUARD_PREVIEW_CHANNEL),
    setSwallowActivationClick: (enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke(WINDOW_BEHAVIOR_SET_SWALLOW_ACTIVATION_CLICK_CHANNEL, enabled),
    getWindowsCloseBehavior: (): Promise<WindowsCloseBehavior | null> =>
      ipcRenderer.invoke(WINDOW_BEHAVIOR_GET_WINDOWS_CLOSE_BEHAVIOR_CHANNEL),
    setWindowsCloseBehavior: (behavior: WindowsCloseBehavior): Promise<WindowsCloseBehavior> =>
      ipcRenderer.invoke(WINDOW_BEHAVIOR_SET_WINDOWS_CLOSE_BEHAVIOR_CHANNEL, behavior),
    onWindowsCloseBehaviorRequested: (callback: () => void): (() => void) => {
      const listener = (): void => callback();
      ipcRenderer.on(WINDOW_BEHAVIOR_WINDOWS_CLOSE_BEHAVIOR_REQUESTED_CHANNEL, listener);
      return () =>
        ipcRenderer.removeListener(
          WINDOW_BEHAVIOR_WINDOWS_CLOSE_BEHAVIOR_REQUESTED_CHANNEL,
          listener,
        );
    },
    notifyWindowsCloseBehaviorPromptShown: (): void =>
      ipcRenderer.send(WINDOW_BEHAVIOR_WINDOWS_CLOSE_BEHAVIOR_SHOWN_CHANNEL),
    getLinuxCloseBehavior: (): Promise<LinuxCloseBehavior | null> =>
      ipcRenderer.invoke(WINDOW_BEHAVIOR_GET_LINUX_CLOSE_BEHAVIOR_CHANNEL),
    setLinuxCloseBehavior: (behavior: LinuxCloseBehavior): Promise<LinuxCloseBehavior> =>
      ipcRenderer.invoke(WINDOW_BEHAVIOR_SET_LINUX_CLOSE_BEHAVIOR_CHANNEL, behavior),
    onLinuxCloseBehaviorRequested: (callback: () => void): (() => void) => {
      const listener = (): void => callback();
      ipcRenderer.on(WINDOW_BEHAVIOR_LINUX_CLOSE_BEHAVIOR_REQUESTED_CHANNEL, listener);
      return () =>
        ipcRenderer.removeListener(
          WINDOW_BEHAVIOR_LINUX_CLOSE_BEHAVIOR_REQUESTED_CHANNEL,
          listener,
        );
    },
    notifyLinuxCloseBehaviorPromptShown: (): void =>
      ipcRenderer.send(WINDOW_BEHAVIOR_LINUX_CLOSE_BEHAVIOR_SHOWN_CHANNEL),
  },

  codexMicroGuard: {
    getState: (): Promise<CodexMicroGuardState> =>
      ipcRenderer.invoke(CODEX_MICRO_GUARD_GET_STATE_CHANNEL),
    setEnabled: (enabled: boolean): Promise<CodexMicroGuardState> =>
      ipcRenderer.invoke(CODEX_MICRO_GUARD_SET_ENABLED_CHANNEL, enabled),
    recover: (): Promise<CodexMicroGuardState> =>
      ipcRenderer.invoke(CODEX_MICRO_GUARD_RECOVER_CHANNEL),
    onStateChanged: (callback: (state: CodexMicroGuardState) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: CodexMicroGuardState): void => {
        callback(state);
      };
      ipcRenderer.on(CODEX_MICRO_GUARD_STATE_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(CODEX_MICRO_GUARD_STATE_CHANGED_CHANNEL, listener);
    },
  },

  workLouderCodex: {
    getState: (): Promise<WorkLouderAccessoriesState> =>
      ipcRenderer.invoke(WORKLOUDER_CODEX_GET_STATE_CHANNEL),
    setSettings: (
      model: WorkLouderModel,
      patch: WorkLouderCodexSettingsPatch,
    ): Promise<WorkLouderAccessoriesState> =>
      ipcRenderer.invoke(WORKLOUDER_CODEX_SET_SETTINGS_CHANNEL, model, patch),
    resetSettings: (model: WorkLouderModel): Promise<WorkLouderAccessoriesState> =>
      ipcRenderer.invoke(WORKLOUDER_CODEX_RESET_SETTINGS_CHANNEL, model),
    openInputMonitoringSettings: (): Promise<void> =>
      ipcRenderer.invoke(WORKLOUDER_CODEX_OPEN_INPUT_MONITORING_CHANNEL),
    probe: (): Promise<WorkLouderAccessoriesState> =>
      ipcRenderer.invoke(WORKLOUDER_CODEX_PROBE_CHANNEL),
    publishTasks: (tasks: WorkLouderCodexPublishedTask[]): Promise<void> =>
      ipcRenderer.invoke(WORKLOUDER_CODEX_PUBLISH_TASKS_CHANNEL, tasks),
    setLayoutPreviewActive: (active: boolean, model?: WorkLouderModel): Promise<void> =>
      ipcRenderer.invoke(
        WORKLOUDER_CODEX_SET_LAYOUT_PREVIEW_CHANNEL,
        model === undefined ? active : { active, model },
      ),
    onStateChanged: (callback: (state: WorkLouderAccessoriesState) => void): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        state: WorkLouderAccessoriesState,
      ): void => {
        callback(state);
      };
      ipcRenderer.on(WORKLOUDER_CODEX_STATE_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(WORKLOUDER_CODEX_STATE_CHANGED_CHANNEL, listener);
    },
    onAction: (callback: (action: WorkLouderCodexRendererAction) => void): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        action: WorkLouderCodexRendererAction,
      ): void => callback(action);
      ipcRenderer.on(WORKLOUDER_CODEX_ACTION_CHANNEL, listener);
      return () => ipcRenderer.removeListener(WORKLOUDER_CODEX_ACTION_CHANNEL, listener);
    },
    onPreviewInput: (callback: (input: WorkLouderCodexPreviewInput) => void): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        input: WorkLouderCodexPreviewInput,
      ): void => callback(input);
      ipcRenderer.on(WORKLOUDER_CODEX_PREVIEW_INPUT_CHANNEL, listener);
      return () => ipcRenderer.removeListener(WORKLOUDER_CODEX_PREVIEW_INPUT_CHANNEL, listener);
    },
  },

  xboxGamepad: {
    getState: (): Promise<GamepadAccessoriesState> =>
      ipcRenderer.invoke(XBOX_GAMEPAD_GET_STATE_CHANNEL),
    setSettings: (
      family: GamepadFamily,
      patch: XboxGamepadSettingsPatch,
    ): Promise<GamepadAccessoriesState> =>
      ipcRenderer.invoke(XBOX_GAMEPAD_SET_SETTINGS_CHANNEL, family, patch),
    resetSettings: (family: GamepadFamily): Promise<GamepadAccessoriesState> =>
      ipcRenderer.invoke(XBOX_GAMEPAD_RESET_SETTINGS_CHANNEL, family),
    probe: (): Promise<GamepadAccessoriesState> => ipcRenderer.invoke(XBOX_GAMEPAD_PROBE_CHANNEL),
    setLayoutPreviewActive: (active: boolean, family?: GamepadFamily): Promise<void> =>
      ipcRenderer.invoke(
        XBOX_GAMEPAD_SET_LAYOUT_PREVIEW_CHANNEL,
        family === undefined ? active : { active, family },
      ),
    onStateChanged: (callback: (state: GamepadAccessoriesState) => void): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        state: GamepadAccessoriesState,
      ): void => {
        callback(state);
      };
      ipcRenderer.on(XBOX_GAMEPAD_STATE_CHANGED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(XBOX_GAMEPAD_STATE_CHANGED_CHANNEL, listener);
    },
    onPreviewInput: (callback: (input: XboxGamepadPreviewInput) => void): (() => void) => {
      const listener = (_event: Electron.IpcRendererEvent, input: XboxGamepadPreviewInput): void =>
        callback(input);
      ipcRenderer.on(XBOX_GAMEPAD_PREVIEW_INPUT_CHANNEL, listener);
      return () => ipcRenderer.removeListener(XBOX_GAMEPAD_PREVIEW_INPUT_CHANNEL, listener);
    },
  },

  rightSidebarWindow: {
    getState: (): Promise<{
      detached: boolean;
      lastOpen: boolean;
      open: boolean;
      hostSessionId?: string | null;
    }> => ipcRenderer.invoke('maker:rsb-window:get-state'),
    open: (options?: { userInitiated?: boolean; sessionId?: string }): Promise<void> =>
      ipcRenderer.invoke('maker:rsb-window:open', options),
    close: (): Promise<void> => ipcRenderer.invoke('maker:rsb-window:close'),
    setDetached: (
      detached: boolean,
      handoff?: RsbWindowTabHandoff,
      phase?: import('../shared/sidebarTabWindow.js').SidebarReturnPhase,
    ): Promise<{ detached: boolean; lastOpen: boolean; open: boolean }> =>
      ipcRenderer.invoke('maker:rsb-window:set-detached', detached, handoff, ...(phase ? [phase] : [])),
    getContext: (): Promise<RsbWindowContext | null> =>
      ipcRenderer.invoke('maker:rsb-window:get-context'),
    ready: (): Promise<void> => ipcRenderer.invoke('maker:rsb-window:ready'),
    sendCommand: (request: RsbWindowCommandRouteRequest): Promise<RsbWindowCommandRouteResult> =>
      ipcRenderer.invoke('maker:rsb-window:send-command', request),
    setContext: (ctx: RsbWindowContext): void =>
      ipcRenderer.send('maker:rsb-window:set-context', ctx),
    onStateChanged: fanOutRsbWindowStateChanged,
    onContextChanged: fanOutRsbWindowContextChanged,
    onCommand: fanOutRsbWindowCommand,
    onTabHandoff: (cb: (handoff: RsbWindowTabHandoff) => void): (() => void) =>
      fanOutRsbWindowTabHandoff((data) => cb(data as RsbWindowTabHandoff)),
  },


  resourceUsageWindow: {
    open: (): Promise<void> => ipcRenderer.invoke(RESOURCE_USAGE_WINDOW_OPEN_CHANNEL),
  },
  performanceTrace: {
    command: (command, note) => ipcRenderer.invoke(PERFORMANCE_TRACE_CHANNEL, command, note),
    events: (events) => ipcRenderer.send(PERFORMANCE_TRACE_EVENTS_CHANNEL, events),
    onState: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: PerformanceTraceState) => listener(state);
      ipcRenderer.on(PERFORMANCE_TRACE_STATE_CHANNEL, handler);
      return () => ipcRenderer.removeListener(PERFORMANCE_TRACE_STATE_CHANNEL, handler);
    },
  } satisfies PerformanceTraceAPI,

  sidebarTabWindow: {
    getState: (): Promise<SidebarTabWindowsState> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:get-state'),
    open: (request: SidebarTabWindowOpenRequest): Promise<void> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:open', request),
    focus: (tabId: string, options?: SidebarTabWindowFocusOptions): Promise<SidebarTabWindowFocusResult | void> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:focus', tabId, options),
    closeForTab: (tabId: string): Promise<void> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:close-for-tab', tabId),
    returnTab: (tabId: string): Promise<boolean> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:return-tab', tabId),
    beginDragPreview: (label: string, palette: SessionDragPreviewPalette): Promise<void> =>
      ipcRenderer.invoke('maker:sidebar-tab-drag-preview:start', label, palette),
    endDragPreview: (): void => ipcRenderer.send('maker:sidebar-tab-drag-preview:end'),
    onStateChanged: (cb: (state: SidebarTabWindowsState) => void): (() => void) =>
      fanOutSidebarTabWindowStateChanged((data) => cb(data as SidebarTabWindowsState)),
    onTabReturned: (cb: (payload: SidebarTabReturnedPayload) => void): (() => void) =>
      fanOutSidebarTabWindowTabReturned((data) => cb(data as SidebarTabReturnedPayload)),
  },

  agentIsland: {
    setCompanionChats: (snapshot: AgentIslandCompanionChatsInput): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_COMPANION_CHATS_CHANNEL, snapshot),
    onCompanionChatRead: (cb: (chat: AgentIslandCompanionChatRead, stamp: DataOwnerPushStamp) => void): (() => void) => {
      const handler = (_event: unknown, chat: AgentIslandCompanionChatRead, stamp: DataOwnerPushStamp) => {
        if (isDataOwnerPushStamp(stamp)) cb(chat, stamp);
      };
      ipcRenderer.on(AGENT_ISLAND_READ_COMPANION_CHAT_CHANNEL, handler);
      return () => ipcRenderer.removeListener(AGENT_ISLAND_READ_COMPANION_CHAT_CHANNEL, handler);
    },
    setVisibleSession: (sessionId: string | string[] | null): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL, sessionId),
    setEnabled: (enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_ENABLED_CHANNEL, enabled),
    consumeEntryAlert: (sessionId: string, islandEntryId: string): Promise<{ ok: true; consumed: boolean }> =>
      ipcRenderer.invoke(AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL, sessionId, islandEntryId),
    setRemoteSessions: (sessions: AgentIslandRemoteSessionInput[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_REMOTE_SESSIONS_CHANNEL, sessions),
    setSidebarVisibility: (snapshot: AgentIslandSidebarVisibilityInput): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_SIDEBAR_VISIBILITY_CHANNEL, snapshot),
    setSoundSettings: (settings: AgentIslandSoundSettings): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL, settings),
    setMascotSkin: (skin: AgentIslandMascotSkin): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_MASCOT_SKIN_CHANNEL, skin),
    setSubtleReminders: (enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL, enabled),
    setLiveActivity: (enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_LIVE_ACTIVITY_CHANNEL, enabled),
    getLiveActivitySupport: (): Promise<{ ok: true; supported: boolean }> =>
      ipcRenderer.invoke(AGENT_ISLAND_GET_LIVE_ACTIVITY_SUPPORT_CHANNEL),
    setDisplayTarget: (target: AgentIslandDisplayTarget): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL, target),
    getDisplayOptions: (): Promise<{
      ok: true;
      options: AgentIslandDisplayOption[];
      target?: AgentIslandDisplayTarget;
    }> => ipcRenderer.invoke(AGENT_ISLAND_GET_DISPLAY_OPTIONS_CHANNEL),
    previewSound: (sound: AgentIslandSoundChoice): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_PREVIEW_SOUND_CHANNEL, sound),
    selectSoundFile: (): Promise<{ ok: true; path: string | null; name: string | null }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SELECT_SOUND_FILE_CHANNEL),
    onSessionActivity: (cb: (list: AgentIslandSessionActivity[]) => void): (() => void) => {
      const handler = (_e: unknown, list: AgentIslandSessionActivity[]) => cb(list);
      ipcRenderer.on(AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL, handler);
      return () => ipcRenderer.removeListener(AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL, handler);
    },
    listRestoredAwaitingQuestions: (): Promise<string[]> => ipcRenderer.invoke(AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL),
    listRestoredQuestionCards: (sessionId: string, options?: { verify?: boolean }): Promise<{ batch: string; cards: { clientId: string; requestId: string; until: number }[] } | null> =>
      ipcRenderer.invoke(AGENT_ISLAND_RESTORED_QUESTION_CARDS_CHANNEL, sessionId, options),
    dismissRestoredQuestions: (sessionId: string, batch: string): Promise<boolean> =>
      ipcRenderer.invoke('agent-island:completion-action', sessionId, 'dismiss-restored-questions', batch),
    onRestoredAwaitingQuestionsChanged: (cb: () => void): (() => void) => {
      const handler = () => cb();
      ipcRenderer.on(AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL, handler);
      return () => ipcRenderer.removeListener(AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL, handler);
    },
  },

  findInPage: (params: {
    text: string;
    forward?: boolean;
    findNext?: boolean;
    matchCase?: boolean;
  }): Promise<number | null> => ipcRenderer.invoke('find-in-page:start', params),
  stopFindInPage: (
    action: 'clearSelection' | 'keepSelection' | 'activateSelection' = 'clearSelection',
  ) => ipcRenderer.send('find-in-page:stop', action),
  onFindInPageResult: fanOutFindInPageResult,
  onSelectionContextMenuAddToChat: fanOutSelectionContextMenuAddToChat,

  ccSetDebugNet: (enabled: boolean): Promise<{ ok: true }> =>
    ipcRenderer.invoke('cc:set-debug-net', enabled),

  safeStorageStore: (key: string, value: string): Promise<boolean> =>
    ipcRenderer.invoke('safe-storage-store', key, value),
  safeStorageRead: (key: string): Promise<string | null> =>
    ipcRenderer.invoke('safe-storage-read', key),
  safeStorageRemove: (key: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('safe-storage-remove', key),
  builtinApiKeyHas: (providerId: string): Promise<boolean> =>
    ipcRenderer.invoke('builtin-api-key-has', providerId),
  builtinApiKeyStore: (providerId: string, value: string): Promise<void> =>
    ipcRenderer.invoke('builtin-api-key-store', providerId, value),
  builtinApiKeyRemove: (
    providerId: string,
    ownerScope?: { dataOwnerId: string | null; ownerGeneration: number },
  ): Promise<void> => ipcRenderer.invoke('builtin-api-key-remove', providerId, ownerScope),

  modelAccess: {
    getByokGroupQuota: (): Promise<ByokGroupQuotaSnapshot | null> => ipcRenderer.invoke('model-access:byok-group-quota'),
    getByokStatus: (): Promise<ByokStatus> => ipcRenderer.invoke('model-access:byok-status'),
    retryByok: (pluginId?: string): Promise<ByokRetryStatus> => pluginId === undefined
      ? ipcRenderer.invoke('model-access:byok-retry')
      : ipcRenderer.invoke('model-access:byok-retry', pluginId),
    getStatus: (): Promise<ModelAccessStatusPayload> =>
      ipcRenderer.invoke('model-access:get-status'),
    retry: (): Promise<ModelAccessStatusPayload> => ipcRenderer.invoke('model-access:retry'),
    rotate: (): Promise<ModelAccessStatusPayload> => ipcRenderer.invoke('model-access:rotate'),
    onStatusChange: (callback: (status: ModelAccessStatusPayload) => void): (() => void) => {
      const listener = (_e: unknown, status: ModelAccessStatusPayload) => callback(status);
      ipcRenderer.on(MODEL_ACCESS_STATUS_CHANNEL, listener);
      return () => ipcRenderer.removeListener(MODEL_ACCESS_STATUS_CHANNEL, listener);
    },
  },

  authHasPersistedSessionHintSync: (): boolean =>
    readAuthStartupHints()?.hasPersistedSession === true,
  authGetOrgSplashSync: (): DesktopActiveOrgSplash | null =>
    readAuthStartupHints()?.orgSplash ?? null,
  authInitialize: (): Promise<{
    user: unknown;
    mode: 'signed-out' | 'local' | 'cloud';
    dataOwnerId: string | null;
    canEnterApp: boolean;
    isAuthenticated: boolean;
    isCanary: boolean;
    deviceId: string;
    hasAccountDeletionReceipt: boolean;
    accountDeletionRestored: boolean;
    recoveringSession?: boolean;
    localSessionBlock?: 'other-instance' | 'unavailable';
  }> => ipcRenderer.invoke('auth:initialize'),
  authGetLoginState: (): Promise<DesktopLoginActionResult> =>
    ipcRenderer.invoke('auth:get-login-state'),
  authDispatchLoginAction: (action: DesktopLoginAction): Promise<DesktopLoginActionResult> =>
    ipcRenderer.invoke('auth:dispatch-login-action', action),
  authQrHandoffCreate: (): Promise<DesktopQrHandoffResult> =>
    ipcRenderer.invoke('auth:qr-handoff:create'),
  authQrHandoffState: (handoffId: string): Promise<DesktopQrHandoffStateResult> =>
    ipcRenderer.invoke('auth:qr-handoff:state', handoffId),
  authQrHandoffDecide: (handoffId: string, approve: boolean): Promise<DesktopQrHandoffDecisionResult> =>
    ipcRenderer.invoke('auth:qr-handoff:decide', handoffId, approve),
  authGetCaptchaChallengeUrl: (): Promise<string> =>
    ipcRenderer.invoke('auth:get-captcha-challenge-url'),
  authLogout: (options?: SharedExecutionConfirmation): Promise<void> =>
    options === undefined ? ipcRenderer.invoke('auth:logout') : ipcRenderer.invoke('auth:logout', options),
  authListAccounts: (input?: AccountLeavePreview): Promise<DesktopAccountSwitcherSnapshot> =>
    input === undefined ? ipcRenderer.invoke('auth:accounts:list') : ipcRenderer.invoke('auth:accounts:list', input),
  authSyncAccounts: (): Promise<DesktopAccountSwitcherSnapshot> =>
    ipcRenderer.invoke('auth:accounts:sync'),
  authSwitchAccount: (accountKey: string, options?: SharedExecutionConfirmation & { interruptConfirmed?: boolean }): Promise<void> =>
    options === undefined
      ? ipcRenderer.invoke('auth:accounts:switch', accountKey)
      : ipcRenderer.invoke('auth:accounts:switch', accountKey, options),
  authBeginAddAccount: (options?: SharedExecutionConfirmation): Promise<DesktopLoginActionResult> =>
    options === undefined ? ipcRenderer.invoke('auth:accounts:begin-add') : ipcRenderer.invoke('auth:accounts:begin-add', options),
  authCancelAddAccount: (): Promise<void> => ipcRenderer.invoke('auth:accounts:cancel-add'),
  authEnterLocal: () => ipcRenderer.invoke('auth:enter-local'),
  authExitLocal: () => ipcRenderer.invoke('auth:exit-local'),
  authRefresh: (): Promise<boolean> => ipcRenderer.invoke('auth:refresh'),
  authGetAccountDeletionAvailability: (): Promise<DesktopAccountDeletionAvailabilityResult> =>
    ipcRenderer.invoke('auth:account-deletion:get-availability'),
  authRequestAccountDeletionChallenge: (): Promise<DesktopAccountDeletionChallengeResult> =>
    ipcRenderer.invoke('auth:account-deletion:request-challenge'),
  authConfirmAccountDeletion: (
    input: DesktopAccountDeletionConfirmInput,
  ): Promise<DesktopAccountDeletionConfirmResult> =>
    ipcRenderer.invoke('auth:account-deletion:confirm', input),
  authGetAccountDeletionStatus: (): Promise<DesktopAccountDeletionStatusResult> =>
    ipcRenderer.invoke('auth:account-deletion:get-status'),
  authClearAccountDeletionReceipt: (): Promise<void> =>
    ipcRenderer.invoke('auth:account-deletion:clear-receipt'),
  authConsumeAccountDeletionRestoredNotice: (): Promise<boolean> =>
    ipcRenderer.invoke('auth:account-deletion:consume-restored-notice'),
  authGetContactChangeAvailability: (): Promise<DesktopContactChangeAvailability> =>
    ipcRenderer.invoke('auth:contact-change:get-availability'),
  authRequestContactChangeCurrentCode: (): Promise<DesktopContactChangeResult<DesktopContactChangeCodeSent>> =>
    ipcRenderer.invoke('auth:contact-change:request-current-code'),
  authVerifyContactChangeCurrentCode: (
    code: string,
  ): Promise<DesktopContactChangeResult<DesktopContactChangeVerified>> =>
    ipcRenderer.invoke('auth:contact-change:verify-current-code', code),
  authRequestContactChangeNewCode: (value: string): Promise<DesktopContactChangeResult<null>> =>
    ipcRenderer.invoke('auth:contact-change:request-new-code', value),
  authConfirmContactChange: (input: {
    value: string;
    code: string;
  }): Promise<DesktopContactChangeResult<DesktopContactChangeCompleted>> =>
    ipcRenderer.invoke('auth:contact-change:confirm', input),
  authCancelContactChange: (): Promise<void> => ipcRenderer.invoke('auth:contact-change:cancel'),

  profileGetState: (): Promise<{
    name: string;
    avatarUrl: string | null;
  }> => ipcRenderer.invoke('profile:get-state'),
  profileChooseAvatar: (owner: DataOwnerPushStamp): Promise<{
    canceled: boolean;
    previewDataUrl?: string;
  }> => ipcRenderer.invoke('profile:choose-avatar', owner),
  profileUpdate: (params: {
    name: string | null;
    avatar:
      | { type: 'keep' }
      | { type: 'set'; data: Uint8Array; mimeType: 'image/png' | 'image/jpeg' }
      | { type: 'reset' };
  }): Promise<{ ok: true }> => ipcRenderer.invoke('profile:update', params),
  onAuthStateChange: fanOutAuthStateChange,
  onAuthSessionExpired: fanOutAuthSessionExpired,

  getAnalyticsSettings: (): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:settings-get'),
  setAnalyticsEnabled: (enabled: boolean): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:settings-set-enabled', enabled === true),
  resetAnalyticsEnabled: (): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:settings-reset-enabled'),
  acceptPrivacyConsent: (): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:consent-accept'),
  acceptLegalTermsUpdate: (): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:legal-terms-accept'),
  onAnalyticsSettingsChange: (
    callback: (payload: AnalyticsSettingsPayload) => void,
  ): (() => void) =>
    fanOutAnalyticsSettingsChange((payload) => {
      if (!payload || typeof payload !== 'object') return;
      const raw = payload as Record<string, unknown>;
      if (
        typeof raw.allowed !== 'boolean' ||
        typeof raw.privacyConsentAccepted !== 'boolean' ||
        typeof raw.analyticsEnabled !== 'boolean' ||
        typeof raw.analyticsEnabledCustomized !== 'boolean' ||
        typeof raw.legalTermsUpdateRequired !== 'boolean'
      ) {
        return;
      }
      callback({
        privacyConsentAccepted: raw.privacyConsentAccepted,
        analyticsEnabled: raw.analyticsEnabled,
        analyticsEnabledCustomized: raw.analyticsEnabledCustomized,
        allowed: raw.allowed,
        legalTermsUpdateRequired: raw.legalTermsUpdateRequired,
      });
    }),

  feishuBot: {
    getState: (): Promise<{
      status: 'idle' | 'testing' | 'connected' | 'reconnecting' | 'conflict' | 'error';
      appId: string | null;
      appSecret: string | null;
      hasSecret: boolean;
      ownerOpenId: string | null;
      error?: string;
      lifecycleAnnouncement: boolean;
      service: 'feishu' | 'lark';
    }> => ipcRenderer.invoke('feishuBot:get-state'),
    save: (payload: {
      appId: string;
      appSecret: string;
      service: 'feishu' | 'lark';
    }): Promise<{
      verdict: 'connected' | 'conflict' | 'error' | 'pending';
    }> => ipcRenderer.invoke('feishuBot:save', payload),
    reconnect: (): Promise<{ verdict: 'connected' | 'conflict' | 'error' }> =>
      ipcRenderer.invoke('feishuBot:reconnect'),
    clear: (): Promise<{ ok: true }> => ipcRenderer.invoke('feishuBot:clear'),
    setLifecycleAnnouncement: (enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('feishuBot:set-lifecycle-announcement', { enabled }),
    registrationBegin: (
      service: 'feishu' | 'lark',
    ): Promise<{
      ok: boolean;
      deviceCode?: string;
      userCode?: string;
      verificationUrl?: string;
      expiresIn?: number;
      interval?: number;
      runId?: number;
      error?: string;
    }> => ipcRenderer.invoke('feishuBot:registration-begin', { service }),
    registrationCancel: (runId?: number): Promise<{ ok: true }> =>
      ipcRenderer.invoke(
        'feishuBot:registration-cancel',
        runId === undefined ? undefined : { runId },
      ),
    onStatusChange: fanOutFeishuBotStatusChange,
    onConflict: fanOutFeishuBotConflict,
    onRegistrationStatus: fanOutFeishuBotRegistrationStatus,
  },

  discordBot: {
    reconnect: () => ipcRenderer.invoke('discordBot:reconnect'),
    getStatus: (): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      ownerUserId: string | null;
      lifecycleAnnouncement: boolean;
    }> => ipcRenderer.invoke('discordBot:get-status'),
    setConfig: (payload: {
      token: string;
      ownerUserId: string;
    }): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      saveErrorStatus?:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      ownerUserId: string | null;
    }> => ipcRenderer.invoke('discordBot:set-config', payload),
    disconnect: (): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
    }> => ipcRenderer.invoke('discordBot:disconnect'),
    setLifecycleAnnouncement: (
      enabled: boolean,
    ): Promise<{
      ok: boolean;
      lifecycleAnnouncement: boolean;
    }> => ipcRenderer.invoke('discordBot:set-lifecycle-announcement', { enabled }),
    listChannels: (): Promise<DiscordBotChannelListingWire> =>
      ipcRenderer.invoke('discordBot:list-channels'),
    getChannelAccess: (): Promise<DiscordBotChannelAccessWire> =>
      ipcRenderer.invoke('discordBot:get-channel-access'),
    setChannelAccess: (access: DiscordBotChannelAccessWire): Promise<DiscordBotChannelAccessWire> =>
      ipcRenderer.invoke('discordBot:set-channel-access', access),
    checkSessionAuth: (): Promise<DiscordBotSessionAuthCheckWire> =>
      ipcRenderer.invoke('discordBot:check-session-auth'),
    onStatusChange: fanOutDiscordBotStatusChange,
  },

  telegramBot: {
    getStatus: (): Promise<{
      status: TelegramBotStatusWire;
      ownerUserId: string | null;
      botUsername: string | null;
    }> => ipcRenderer.invoke('telegramBot:get-status'),
    setConfig: (payload: {
      token: string;
      ownerUserId: string;
    }): Promise<{
      status: TelegramBotStatusWire;
      saveErrorStatus?: TelegramBotStatusWire;
      saveTimedOut?: boolean;
      ownerUserId: string | null;
      botUsername: string | null;
    }> => ipcRenderer.invoke('telegramBot:set-config', payload),
    disconnect: (): Promise<{
      status: TelegramBotStatusWire;
    }> => ipcRenderer.invoke('telegramBot:disconnect'),
    setOnline: (payload: {
      online: boolean;
    }): Promise<{
      status: TelegramBotStatusWire;
    }> => ipcRenderer.invoke('telegramBot:set-online', payload),
    checkSessionAuth: (): Promise<DiscordBotSessionAuthCheckWire> =>
      ipcRenderer.invoke('telegramBot:check-session-auth'),
    getBehavior: (): Promise<{
      emojiReactions: 'off' | 'minimal' | 'expressive';
      replyQuoteGroup: 'off' | 'first' | 'all';
      replyQuoteDm: 'off' | 'first';
    }> => ipcRenderer.invoke('telegramBot:get-behavior'),
    setBehavior: (patch: {
      emojiReactions?: 'off' | 'minimal' | 'expressive';
      replyQuoteGroup?: 'off' | 'first' | 'all';
      replyQuoteDm?: 'off' | 'first';
    }): Promise<{
      emojiReactions: 'off' | 'minimal' | 'expressive';
      replyQuoteGroup: 'off' | 'first' | 'all';
      replyQuoteDm: 'off' | 'first';
    }> => ipcRenderer.invoke('telegramBot:set-behavior', patch),
    getPersona: (): Promise<{ botName: string; soul: string }> =>
      ipcRenderer.invoke('telegramBot:get-persona'),
    setPersona: (payload: {
      botName?: string;
      soul?: string;
      syncProfile?: boolean;
    }): Promise<{ persona: { botName: string; soul: string }; profileSynced?: boolean }> =>
      ipcRenderer.invoke('telegramBot:set-persona', payload),
    listGroups: (): Promise<{
      groups: Array<{ chatId: string; chatName: string | null; activation: 'mention' | 'always' }>;
    }> => ipcRenderer.invoke('telegramBot:list-groups'),
    setGroupActivation: (payload: {
      chatId: string;
      mode: 'mention' | 'always';
    }): Promise<unknown> => ipcRenderer.invoke('telegramBot:set-group-activation', payload),
    onStatusChange: fanOutTelegramBotStatusChange,
  },

  botImConnection: {
    getPersonalChannel: (payload: { channel: string }): Promise<import('../shared/botImConnection').PersonalChannelState> =>
      ipcRenderer.invoke('imPersonalChannel:get', payload),
    setPersonalChannelProject: (payload: { channel: string; projectDir: string | null }): Promise<import('../shared/botImConnection').PersonalChannelState> =>
      ipcRenderer.invoke('imPersonalChannel:set-project', payload),
    getPersonalReplyTarget: async (payload: { channel: string }) => {
      const state: import('../shared/botImConnection').PersonalChannelState = await ipcRenderer.invoke('imPersonalChannel:get', payload);
      return { channel: state.channel, companionBotId: state.companionBotId };
    },
    setPersonalReplyTarget: async (payload: { channel: string; companionBotId: string | null }) => {
      const state: import('../shared/botImConnection').PersonalChannelState = await ipcRenderer.invoke('imPersonalChannel:set-companion', payload);
      return { channel: state.channel, companionBotId: state.companionBotId };
    },
    onPersonalChannelChanged: (listener: (state: import('../shared/botImConnection').PersonalChannelState) => void): (() => void) => {
      const handler = (_event: unknown, state: import('../shared/botImConnection').PersonalChannelState) => listener(state);
      ipcRenderer.on('imPersonalChannel:changed', handler);
      return () => { ipcRenderer.removeListener('imPersonalChannel:changed', handler); };
    },
    onPersonalReplyTargetChanged: (listener: (state: { channel: string; companionBotId: string | null }) => void): (() => void) => {
      const handler = (_event: unknown, state: import('../shared/botImConnection').PersonalChannelState) =>
        listener({ channel: state.channel, companionBotId: state.companionBotId });
      ipcRenderer.on('imPersonalChannel:changed', handler);
      return () => { ipcRenderer.removeListener('imPersonalChannel:changed', handler); };
    },
    getIMessageConfig: (payload: { id: string }): Promise<import('../shared/botImConnection').BotIMessageConfig> => ipcRenderer.invoke('botImConnection:get-imessage-config', payload),
    updateIMessageConfig: (payload: { id: string; config: import('../shared/botImConnection').BotIMessageUpdateInput }): Promise<import('../shared/botImConnection').BotImConnectionListPayload> => ipcRenderer.invoke('botImConnection:update-imessage-config', payload),

    list: (): Promise<import('../shared/botImConnection').BotImConnectionListPayload> =>
      ipcRenderer.invoke('botImConnection:list'),
    add: (
      payload: import('../shared/botImConnection').BotImConnectionAddInput,
    ): Promise<import('../shared/botImConnection').BotImConnectionAddResult> =>
      ipcRenderer.invoke('botImConnection:add', payload),
    bindPlugin: (
      payload: import('../shared/botImConnection').BotImPluginBindInput,
    ): Promise<import('../shared/botImConnection').BotImConnectionListPayload> =>
      ipcRenderer.invoke('botImConnection:add', payload),
    remove: (payload: {
      id: string;
    }): Promise<import('../shared/botImConnection').BotImConnectionRemoveResult> =>
      ipcRenderer.invoke('botImConnection:remove', payload),
    listGroups: (payload: {
      id: string;
    }): Promise<import('../shared/botImConnection').BotImConnectionGroupsPayload> =>
      ipcRenderer.invoke('botImConnection:list-groups', payload),
    setGroupActivation: (payload: {
      id: string;
      chatId: string;
      mode: import('../shared/botImConnection').BotImGroupActivationMode;
    }): Promise<import('../shared/botImConnection').BotImConnectionGroupsPayload> =>
      ipcRenderer.invoke('botImConnection:set-group-activation', payload),
    setFeishuReplySetting: async (payload: import('../shared/botImConnection').FeishuReplySettingInput): Promise<import('../shared/botImConnection').BotImConnectionListPayload> => {
      await ipcRenderer.invoke('botImConnection:set-feishu-reply-setting', payload);
      return ipcRenderer.invoke('botImConnection:list');
    },
    listDiscordChannels: (payload: {
      id: string;
    }): Promise<import('../shared/botImConnection').BotImDiscordChannelsPayload> =>
      ipcRenderer.invoke('botImConnection:list-discord-channels', payload),
    setDiscordChannelAccess: (payload: {
      id: string;
      access: import('../shared/botImConnection').BotImDiscordChannelAccess;
    }): Promise<import('../shared/botImConnection').BotImDiscordChannelsPayload> =>
      ipcRenderer.invoke('botImConnection:set-discord-channel-access', payload),
    listLanes: (payload: {
      id: string;
    }): Promise<import('../shared/botImConnection').BotImConnectionLanesPayload> =>
      ipcRenderer.invoke('botImConnection:list-lanes', payload),
    resetLane: (payload: {
      id: string;
      sessionId: string;
    }): Promise<import('../shared/botImConnection').BotImConnectionLanesPayload> =>
      ipcRenderer.invoke('botImConnection:reset-lane', payload),
    archiveLane: (payload: {
      id: string;
      sessionId: string;
    }): Promise<import('../shared/botImConnection').BotImConnectionLanesPayload> =>
      ipcRenderer.invoke('botImConnection:archive-lane', payload),
    listAdoptable: (): Promise<import('../shared/botImConnection').BotImAdoptablePersonalBotsPayload> =>
      ipcRenderer.invoke('botImConnection:list-adoptable'),
    adopt: (
      payload: import('../shared/botImConnection').BotImAdoptPersonalBotInput,
    ): Promise<import('../shared/botImConnection').BotImConnectionAddResult> =>
      ipcRenderer.invoke('botImConnection:adopt', payload),
    feishuRegistrationBegin: (payload: {
      botId: string;
      service: 'feishu' | 'lark';
    }): Promise<import('../shared/botImConnection').BotImFeishuRegistrationBeginResult> =>
      ipcRenderer.invoke('botImConnection:feishu-registration-begin', payload),
    feishuRegistrationCancel: (runId?: number): Promise<{ ok: true }> =>
      ipcRenderer.invoke(
        'botImConnection:feishu-registration-cancel',
        runId === undefined ? undefined : { runId },
      ),
    onFeishuRegistrationStatus: (
      listener: (
        payload: import('../shared/botImConnection').BotImFeishuRegistrationStatus,
      ) => void,
    ): (() => void) => {
      const wrapped = (
        _event: unknown,
        payload: import('../shared/botImConnection').BotImFeishuRegistrationStatus,
      ) => listener(payload);
      ipcRenderer.on('botImConnection:feishu-registration-status', wrapped);
      return () =>
        ipcRenderer.removeListener('botImConnection:feishu-registration-status', wrapped);
    },
    wecomRegistrationBegin: (payload: {
      botId: string;
    }): Promise<import('../shared/botImConnection').BotImWecomRegistrationBeginResult> =>
      ipcRenderer.invoke('botImConnection:wecom-registration-begin', payload),
    wecomRegistrationCancel: (runId?: number): Promise<{ ok: true }> =>
      ipcRenderer.invoke(
        'botImConnection:wecom-registration-cancel',
        runId === undefined ? undefined : { runId },
      ),
    onWecomRegistrationStatus: (
      listener: (
        payload: import('../shared/botImConnection').BotImWecomRegistrationStatus,
      ) => void,
    ): (() => void) => {
      const wrapped = (
        _event: unknown,
        payload: import('../shared/botImConnection').BotImWecomRegistrationStatus,
      ) => listener(payload);
      ipcRenderer.on('botImConnection:wecom-registration-status', wrapped);
      return () =>
        ipcRenderer.removeListener('botImConnection:wecom-registration-status', wrapped);
    },
    onChanged: (
      listener: (payload: import('../shared/botImConnection').BotImConnectionListPayload) => void,
    ): (() => void) => {
      const wrapped = (
        _event: unknown,
        payload: import('../shared/botImConnection').BotImConnectionListPayload,
      ) => listener(payload);
      ipcRenderer.on('botImConnection:changed', wrapped);
      return () => ipcRenderer.removeListener('botImConnection:changed', wrapped);
    },
  },

  dingtalkBot: {
    getState: (): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      appKey: string | null;
      hasSecret: boolean;
      ownerUserId: string | null;
    }> => ipcRenderer.invoke('dingtalkBot:get-state'),
    save: (payload: {
      appKey: string;
      appSecret: string;
    }): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      appKey: string | null;
      hasSecret: boolean;
      ownerUserId: string | null;
    }> => ipcRenderer.invoke('dingtalkBot:save', payload),
    reconnect: (): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      appKey: string | null;
      hasSecret: boolean;
      ownerUserId: string | null;
    }> => ipcRenderer.invoke('dingtalkBot:reconnect'),
    clear: (): Promise<{ ok: true }> => ipcRenderer.invoke('dingtalkBot:clear'),
    onStatusChange: fanOutDingTalkBotStatusChange,
    onOwnerChange: fanOutDingTalkBotOwnerChange,
  },

  wecomBot: {
    getStatus: (): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      botId: string | null;
      ownerUserId: string | null;
      lifecycleAnnouncement?: boolean;
    }> => ipcRenderer.invoke('wecomBot:get-status'),
    setConfig: (payload: {
      botId: string;
      secret: string;
    }): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      saveErrorStatus?:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      botId: string | null;
      ownerUserId: string | null;
      lifecycleAnnouncement?: boolean;
    }> => ipcRenderer.invoke('wecomBot:set-config', payload),
    reconnect: (): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      botId: string | null;
      ownerUserId: string | null;
      lifecycleAnnouncement?: boolean;
    }> => ipcRenderer.invoke('wecomBot:reconnect'),
    disconnect: (): Promise<{
      status:
        | { kind: 'idle' }
        | { kind: 'connecting' }
        | { kind: 'connected'; appId: string }
        | { kind: 'conflict'; appId: string }
        | { kind: 'error'; reason: string };
      botId: string | null;
      ownerUserId: string | null;
      lifecycleAnnouncement?: boolean;
    }> => ipcRenderer.invoke('wecomBot:disconnect'),
    setLifecycleAnnouncement: (enabled: boolean): Promise<{ ok: true; lifecycleAnnouncement: boolean }> =>
      ipcRenderer.invoke('wecomBot:set-lifecycle-announcement', { enabled }),
    registrationBegin: (): Promise<{
      ok: boolean;
      scode?: string;
      verificationUrl?: string;
      qrPageUrl?: string;
      expiresIn?: number;
      runId?: number;
      error?: string;
    }> => ipcRenderer.invoke('wecomBot:registration-begin'),
    registrationCancel: (runId?: number): Promise<{ ok: true }> =>
      ipcRenderer.invoke('wecomBot:registration-cancel', runId === undefined ? undefined : { runId }),
    onRegistrationStatus: fanOutWecomBotRegistrationStatus,
    onStatusChange: fanOutWecomBotStatusChange,
  },

  wechatBot: {
    getState: (): Promise<{
      phase:
        | 'disconnected'
        | 'authorizing'
        | 'waiting_confirmation'
        | 'connected'
        | 'reconnecting'
        | 'needs_reauth'
        | 'disabled_by_policy'
        | 'error';
      bound: boolean;
      connectedAt?: number;
      lastInboundAt?: number;
      queuedTasks: number;
      errorCode?: string;
    }> => ipcRenderer.invoke('wechatBot:get-state'),
    authorize: (): Promise<{ started: true }> => ipcRenderer.invoke('wechatBot:authorize'),
    cancelAuthorization: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('wechatBot:cancel-authorization'),
    unbind: (): Promise<{ ok: true }> => ipcRenderer.invoke('wechatBot:unbind'),
    getChannelSettings: async (): Promise<{
      version: 1;
      workingDir: string | null;
      workingDirAvailable: boolean; companionBotId?: string; syncDesktopReplies?: boolean; longTaskProcessingNotice?: boolean;
    }> => getWechatSettings(channel => ipcRenderer.invoke(channel), process.argv.includes(HOST_CLIENT_MODE_ARGUMENT)),
    setCompanion: (botId: string | null, options?: { allowReassign?: boolean }): Promise<{
      version: 1; workingDir: string | null; workingDirAvailable: boolean; companionBotId?: string; syncDesktopReplies?: boolean; longTaskProcessingNotice?: boolean;
    }> => ipcRenderer.invoke('wechatBot:set-companion', botId, options),
    setSyncDesktopReplies: (enabled: boolean): Promise<{
      version: 1; workingDir: string | null; workingDirAvailable: boolean; companionBotId?: string; syncDesktopReplies?: boolean; longTaskProcessingNotice?: boolean;
    }> => ipcRenderer.invoke('wechatBot:set-sync-desktop-replies', enabled),
    setLongTaskProcessingNotice: (enabled: boolean): Promise<{
      version: 1; workingDir: string | null; workingDirAvailable: boolean; companionBotId?: string; syncDesktopReplies?: boolean; longTaskProcessingNotice?: boolean;
    }> => ipcRenderer.invoke('wechatBot:set-long-task-processing-notice', enabled),
    chooseWorkingDirectory: (): Promise<
      | {
          canceled: true;
          state?: { version: 1; workingDir: string | null; workingDirAvailable: boolean; companionBotId?: string; syncDesktopReplies?: boolean; longTaskProcessingNotice?: boolean };
        }
      | {
          canceled: false;
          state: { version: 1; workingDir: string | null; workingDirAvailable: boolean; companionBotId?: string; syncDesktopReplies?: boolean; longTaskProcessingNotice?: boolean };
        }
    > => ipcRenderer.invoke('wechatBot:choose-working-directory'),
    resetWorkingDirectory: (): Promise<{
      version: 1;
      workingDir: string | null;
      workingDirAvailable: boolean; companionBotId?: string; syncDesktopReplies?: boolean; longTaskProcessingNotice?: boolean;
    }> => ipcRenderer.invoke('wechatBot:reset-working-directory'),
    onStateChange: fanOutWechatBotStateChange,
    onChannelSettingsChange: fanOutWechatChannelSettingsChange,
  },

  appReadyForBot: (): Promise<{ ok: true }> => ipcRenderer.invoke('app:ready-for-bot'),

  syncDesktopCcPrefs: (prefs: {
    model: string;
    effort: string;
    permissionMode: string;
    fastMode: boolean | 'ultrafast';
    providerId: string | null;
  }, owner: import('../shared/dataOwnerPush').DataOwnerPushStamp): void => ipcRenderer.send('desktop:cc-prefs-changed', prefs, owner),

  syncNewMakerDraft: (snapshot: {
    appDefaultModelRequestId?: string;
    ownerStamp: import('../shared/dataOwnerPush').DataOwnerPushStamp;
    selectedRoute?: import('../shared/botModelChain').BotModelRoute;
    selectedAppDefaultRoute?: import('../shared/botModelChain').BotModelRoute;
    selectedOverlay?: import('../shared/appDefaultModelSelection').AppDefaultModelOverlay;
    selectedModelGroup?: import('../shared/modelGroups').ModelGroupSelection;
    permissionMode?: string;
    selectedPluginEngine?: import('../shared/pluginEngines').NewTaskPluginEngineSelection;
    lastByVendor: Partial<
      Record<
        'cc' | 'codex' | 'pi',
        { model?: string; effort?: string; permissionMode?: string; providerId?: string | null }
      >
    >;
    modelChosenByVendor: Partial<Record<'cc' | 'codex' | 'pi', boolean>>;
    fastModeByModel: Record<string, boolean | 'ultrafast'>;
    effortByModel: Record<string, string>;
    providerModelMemory?: Record<
      string,
      {
        effortByModel: Record<string, string>;
        fastByModel: Record<string, boolean | 'ultrafast'>;
      }
    >;
    agentDeviceModelMemory?: Record<
      string,
      Record<
        string,
        {
          effortByModel: Record<string, string>;
          fastByModel: Record<string, boolean | 'ultrafast'>;
        }
      >
    >;
    worktreeEnabled: boolean;
    worktreeMode?: import('@cindy/maker-shared/worktree-paths').WorktreeMode;
  }): void => ipcRenderer.send('maker:sync-new-maker-draft', snapshot),

  workerPermissionPreference: (request?: { kind: 'reset'; confirmedFullAccess: boolean }) =>
    ipcRenderer.invoke('maker:worker-permission-preference', request),
  syncWorkerCreationPrefs: (snapshot: {
    workerPermissionMode: 'auto' | 'bypassPermissions' | null;
    selection?: import('../shared/workerCreationSelection').WorkerCreationSelection | null;
    roles?: unknown;
    ownerStamp?: import('../shared/dataOwnerPush').DataOwnerPushStamp;
    resetRequestId?: string;
  }): void => ipcRenderer.send('maker:sync-worker-creation-prefs', snapshot),

  syncProviderModelMemory: (
    snapshot: Record<
      string,
      { effortByModel: Record<string, string>; fastByModel: Record<string, boolean | 'ultrafast'> }
    >,
  ): void => ipcRenderer.send('maker:sync-provider-model-memory', snapshot),

  setSessionModelPref: (pref: import('../shared/sessionModelPreference').SessionModelPreference): Promise<void> =>
    ipcRenderer.invoke('maker:set-session-model-pref', pref),
  syncSessionModelPref: (receipt: import('../shared/sessionModelPreference').SessionPreferenceReceipt,
    result: import('../shared/sessionModelPreference').SessionPreferenceAck): void =>
    ipcRenderer.send('maker:sync-session-model-pref', receipt, result),

  onMakerDraftPrefApply: fanOutMakerDraftPrefApply,
  onMakerWorktreePrefApply: fanOutMakerWorktreePrefApply,
  getNewMakerWorktreeBranchPreference: (
    baseRepo: string,
  ): Promise<{
    baseRepo: string;
    sourceBranch: string;
    revision: number;
  } | null> => ipcRenderer.invoke('maker:get-new-maker-worktree-branch-pref', { baseRepo }),
  applyNewMakerWorktreeBranchPreference: (
    baseRepo: string,
    sourceBranch: string,
  ): Promise<{ baseRepo: string; sourceBranch: string; revision: number }> =>
    ipcRenderer.invoke('maker:apply-new-maker-worktree-branch-pref', {
      baseRepo,
      sourceBranch,
    }),
  onNewMakerWorktreeBranchChanged: fanOutNewMakerWorktreeBranchChanged,
  getPeerInboxSnapshot: (): Promise<unknown> => ipcRenderer.invoke('maker:peer-inbox:snapshot'),
  getPeerInboxThread: (threadId: string): Promise<unknown> => ipcRenderer.invoke('maker:peer-inbox:thread', { threadId }),
  runPeerInboxAction: (action: unknown): Promise<unknown> => ipcRenderer.invoke('maker:peer-inbox:act', action),
  onPeerInboxChanged: fanOutPeerInboxChanged,
  onWorkerCreationPrefsApply: fanOutWorkerCreationPrefsApply,
  onWorkerRolesApplyRequest: fanOutWorkerRolesApplyRequest,
  onMakerSessionPrefApply: fanOutMakerSessionPrefApply,

  binding: {
    resolveSession: (
      sessionId: string,
    ): Promise<{
      attached: boolean;
      identity?: { channel: string; botContextId: string; userId: string; scopeKey?: string } | null;
      displayName?: string | null;
    }> => ipcRenderer.invoke('binding:resolve-session', sessionId),
    revoke: (
      sessionId: string,
    ): Promise<{
      ok: true;
      alreadyDetached?: boolean;
    }> => ipcRenderer.invoke('binding:revoke', sessionId),
    listAttached: (): Promise<{ sessionIds: string[] }> =>
      ipcRenderer.invoke('binding:list-attached'),
    onChanged: createIpcFanOut('binding:changed'),
  },

  checkEnvironment: () => ipcRenderer.invoke('check-environment'),
  onBinaryDownloadProgress: fanOutBinaryDownloadProgress,

  checkAppUpdate: (): Promise<{
    hasUpdate: boolean;
    action?: 'relaunch' | 'none';
    version?: string;
    error?: 'manifest_failed' | 'download_failed';
  }> => Promise.resolve({ hasUpdate: false, action: 'none' }),
  getUpdateStatus: (): Promise<{
    status: string;
    version?: string;
    errorCode?: string;
    downloadingVersion?: string;
    download?: import('../shared/downloadProgress').DownloadProgress;
  }> => ipcRenderer.invoke('update-get-status'),
  getAutoUpdateSettings: (): Promise<{
    autoRelaunchOnIdle: boolean;
    autoUpdateWindow?: { startHour: number; durationHours: number } | null;
    isCustomized?: boolean;
    defaultAutoRelaunchOnIdle?: boolean;
    defaultAutoUpdateWindow?: { startHour: number; durationHours: number } | null;
    scheduledRelaunch?: { hour: number; weekdays: number[] } | null;
    unattendedInstallSupported?: boolean;
    timeZone?: string;
  }> => ipcRenderer.invoke('update-auto-settings-get'),
  setAutoUpdateSettings: (settings: {
    autoRelaunchOnIdle?: boolean;
    autoUpdateWindow?: { startHour: number; durationHours: number } | null;
    scheduledRelaunch?: { hour: number; weekdays: number[] } | null;
  }): Promise<{
    autoRelaunchOnIdle: boolean;
    autoUpdateWindow?: { startHour: number; durationHours: number } | null;
    isCustomized?: boolean;
    defaultAutoRelaunchOnIdle?: boolean;
    defaultAutoUpdateWindow?: { startHour: number; durationHours: number } | null;
    scheduledRelaunch?: { hour: number; weekdays: number[] } | null;
    unattendedInstallSupported?: boolean;
    timeZone?: string;
  }> => ipcRenderer.invoke('update-auto-settings-set', settings),
  resetAutoUpdateSettings: (): Promise<{
    autoRelaunchOnIdle: boolean;
    autoUpdateWindow?: { startHour: number; durationHours: number } | null;
    isCustomized?: boolean;
    defaultAutoRelaunchOnIdle?: boolean;
    defaultAutoUpdateWindow?: { startHour: number; durationHours: number } | null;
    scheduledRelaunch?: { hour: number; weekdays: number[] } | null;
    unattendedInstallSupported?: boolean;
    timeZone?: string;
  }> => ipcRenderer.invoke('update-auto-settings-reset'),
  getUpdateChannelSettings: (): Promise<{
    enableBeta: boolean;
    isCustomized?: boolean;
  }> => ipcRenderer.invoke('update-channel-settings-get'),
  setUpdateChannelSettings: (settings: {
    enableBeta: boolean;
  }): Promise<{
    enableBeta: boolean;
    isCustomized?: boolean;
  }> => ipcRenderer.invoke('update-channel-settings-set', settings),
  resetUpdateChannelSettings: (): Promise<{
    enableBeta: boolean;
    isCustomized?: boolean;
  }> => ipcRenderer.invoke('update-channel-settings-reset'),
  relaunchForChannelChange: (): Promise<void> => ipcRenderer.invoke('update-channel-relaunch'),
  prepareHarnessUpdate: (kind: 'claude-code' | 'codex', version: string): Promise<{ ready: true; applied?: boolean }> =>
    ipcRenderer.invoke('update-harness-prepare', kind, version),
  relaunchForHarnessUpdate: (kind: 'claude-code' | 'codex', preparedVersion?: string): Promise<{ accepted: true }> =>
    ipcRenderer.invoke('update-harness-relaunch', kind, preparedVersion),
  probeBetaChannel: (): Promise<{ available: boolean }> =>
    ipcRenderer.invoke('update-channel-probe-beta'),
  betaRecovery: (action: BetaRecoveryAction): Promise<BetaRecoveryResult> =>
    ipcRenderer.invoke('update-beta-recovery', action),
  setUpdateRelaunchTheme: (theme: 'light' | 'dark'): void => {
    ipcRenderer.send('update-set-relaunch-theme', theme);
  },

  theme: {
    attachedMode: process.argv.includes(HOST_CLIENT_MODE_ARGUMENT) ? readAttachedThemeModeFromArgv(process.argv) : undefined,
    setSidebarWidth: (width: number): void => {
      ipcRenderer.send('theme:set-sidebar-width', width);
    },
    applyVibrancy: (
      familyId: string,
      isDark: boolean,
      mode: 'system' | 'light' | 'dark',
      systemModeFollowsSystem: boolean,
      wallpaperCovered?: boolean,
      desktopBlur?: number | null,
    ): void => {
      ipcRenderer.send('theme:apply-vibrancy', {
        familyId,
        isDark,
        mode,
        systemModeFollowsSystem,
        wallpaperCovered,
        desktopBlur,
      });
    },
  },
  onAppUpdateProgress: fanOutAppUpdateProgress,

  billing: {
    getBalance: () => ipcRenderer.invoke(BILLING_INVOKE.GET_BALANCE),
    getCreditUsage: () => ipcRenderer.invoke(BILLING_INVOKE.GET_CREDIT_USAGE),
    getCatalog: () => ipcRenderer.invoke(BILLING_INVOKE.GET_CATALOG),
    listOrders: (payload) => ipcRenderer.invoke(BILLING_INVOKE.LIST_ORDERS, payload),
    listPaymentHistory: (payload) => ipcRenderer.invoke(BILLING_INVOKE.LIST_PAYMENT_HISTORY, payload),
    getOrder: (payload) => ipcRenderer.invoke(BILLING_INVOKE.GET_ORDER, payload),
    createTopup: (payload) => ipcRenderer.invoke(BILLING_INVOKE.CREATE_TOPUP, payload),
    refreshTopup: (payload) => ipcRenderer.invoke(BILLING_INVOKE.REFRESH_TOPUP, payload),
    cancelTopup: (payload) => ipcRenderer.invoke(BILLING_INVOKE.CANCEL_TOPUP, payload),
    retryTopup: (payload) => ipcRenderer.invoke(BILLING_INVOKE.RETRY_TOPUP, payload),
    createSubscription: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.CREATE_SUBSCRIPTION, payload),
    getCurrentSubscription: () => ipcRenderer.invoke(BILLING_INVOKE.GET_CURRENT_SUBSCRIPTION),
    cancelCurrentSubscription: () => ipcRenderer.invoke(BILLING_INVOKE.CANCEL_CURRENT_SUBSCRIPTION),
    resumeCurrentSubscription: () => ipcRenderer.invoke(BILLING_INVOKE.RESUME_CURRENT_SUBSCRIPTION),
    refreshSubscriptionPurchase: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.REFRESH_SUBSCRIPTION_PURCHASE, payload),
    quotePlanChange: (payload) => ipcRenderer.invoke(BILLING_INVOKE.QUOTE_PLAN_CHANGE, payload),
    confirmPlanChange: (payload) => ipcRenderer.invoke(BILLING_INVOKE.CONFIRM_PLAN_CHANGE, payload),
    refreshPlanChange: (payload) => ipcRenderer.invoke(BILLING_INVOKE.REFRESH_PLAN_CHANGE, payload),
    cancelPlanChange: (payload) => ipcRenderer.invoke(BILLING_INVOKE.CANCEL_PLAN_CHANGE, payload),
    openSubscriptionPortal: () => ipcRenderer.invoke(BILLING_INVOKE.OPEN_SUBSCRIPTION_PORTAL),
    openPaymentRedirect: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.OPEN_PAYMENT_REDIRECT, payload),
    previewGiftCard: (payload) => ipcRenderer.invoke(BILLING_INVOKE.PREVIEW_GIFT_CARD, payload),
    redeemGiftCard: (payload) => ipcRenderer.invoke(BILLING_INVOKE.REDEEM_GIFT_CARD, payload),
    getGiftCardPurchasePolicy: () =>
      ipcRenderer.invoke(BILLING_INVOKE.GET_GIFT_CARD_PURCHASE_POLICY),
    createGiftCardOrder: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.CREATE_GIFT_CARD_ORDER, payload),
    listPurchasedGiftCards: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.LIST_PURCHASED_GIFT_CARDS, payload),
    revealPurchasedGiftCard: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.REVEAL_PURCHASED_GIFT_CARD, payload),
    sendPurchasedGiftCardEmail: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.SEND_PURCHASED_GIFT_CARD_EMAIL, payload),
    createRefundRequest: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.CREATE_REFUND_REQUEST, payload),
    cancelRefundRequest: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.CANCEL_REFUND_REQUEST, payload),
    createTaxInvoice: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.CREATE_TAX_INVOICE, payload),
    cancelTaxInvoice: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.CANCEL_TAX_INVOICE, payload),
  } satisfies BillingRendererApi,

  fileBrowser: {
    listDir: (params: {
      includeIgnored?: boolean;
      remoteHostId?: string | null;
      workdir: string;
      relPath?: string;
      hideMetaFiles?: boolean;
      docMode?: boolean;
      showIgnoredDirs?: boolean;
    }): Promise<
      Array<{
        name: string;
        relPath: string;
        type: 'file' | 'directory';
        size: number;
        mtimeMs: number;
        symlinkTarget?: string;
      }>
    > => ipcRenderer.invoke('maker:file-browser:list-dir', params),
    listAllFiles: (params: {
      remoteHostId?: string | null;
      workdir: string;
      cap?: number;
    }): Promise<{
      files: string[];
      truncated: boolean;
      elapsedMs: number;
      error?: string;
    }> => ipcRenderer.invoke('maker:file-browser:list-all', params),
    readFile: (params: {
      remoteHostId?: string | null;
      workdir: string;
      relPath: string;
    }): Promise<
      | {
          ok: true;
          data: {
            relPath: string;
            content: string;
            size: number;
            mtimeMs: number;
            truncated: boolean;
            notUtf8?: boolean;
            resolvedPath?: string;
          };
        }
      | { ok: false; code: 'BINARY_FILE' | 'READ_FAILED'; message?: string }
      | {
          ok: false;
          code: 'OVERSIZE';
          stat: { relPath: string; type: 'file'; size: number; mtimeMs: number };
        }
    > => ipcRenderer.invoke('maker:file-browser:read-file', params),
    writeFile: (params: {
      remoteHostId?: string | null;
      workdir: string;
      relPath: string;
      content: string;
      expectedResolvedPath?: string;
    }): Promise<{ ok: true; size: number; mtimeMs: number; resolvedPath?: string } | { ok: false; message: string }> =>
      ipcRenderer.invoke('maker:file-browser:write-file', params),
    createFile: (params: {
      remoteHostId?: string | null;
      workdir: string;
      relPath: string;
    }): Promise<
      | {
          ok: true;
          stat: { relPath: string; type: 'file' | 'directory'; size: number; mtimeMs: number };
        }
      | { ok: false; message: string }
    > => ipcRenderer.invoke('maker:file-browser:create-file', params),
    createFolder: (params: {
      remoteHostId?: string | null;
      workdir: string;
      relPath: string;
    }): Promise<
      | {
          ok: true;
          stat: { relPath: string; type: 'file' | 'directory'; size: number; mtimeMs: number };
        }
      | { ok: false; message: string }
    > => ipcRenderer.invoke('maker:file-browser:create-folder', params),
    deleteEntry: (params: {
      remoteHostId?: string | null;
      workdir: string;
      relPath: string;
    }): Promise<{ ok: true } | { ok: false; message: string }> =>
      ipcRenderer.invoke('maker:file-browser:delete-entry', params),
    renameEntry: (params: {
      remoteHostId?: string | null;
      workdir: string;
      fromRel: string;
      toRel: string;
    }): Promise<
      | {
          ok: true;
          stat: { relPath: string; type: 'file' | 'directory'; size: number; mtimeMs: number };
        }
      | { ok: false; message: string }
    > => ipcRenderer.invoke('maker:file-browser:rename-entry', params),
    stat: (params: {
      remoteHostId?: string | null;
      workdir: string;
      relPath: string;
      canonicalDirectory?: boolean;
    }): Promise<{
      relPath: string;
      type: 'file' | 'directory';
      size: number;
      mtimeMs: number;
      resolvedPath?: string;
    }> => ipcRenderer.invoke('maker:file-browser:stat', params),
    startWatch: (params: {
      remoteHostId?: string | null;
      workdir: string;
      hideMetaFiles?: boolean;
      showIgnoredDirs?: boolean;
    }): Promise<{ ok: boolean }> => ipcRenderer.invoke('maker:file-browser:start-watch', params),
    stopWatch: (params: {
      remoteHostId?: string | null;
      workdir: string;
    }): Promise<{ ok: boolean }> => ipcRenderer.invoke('maker:file-browser:stop-watch', params),
    onEvent: (
      cb: (event: {
        workdir: string;
        type: 'add' | 'change' | 'unlink' | 'addDir' | 'unlinkDir';
        relPath: string;
      }) => void,
    ): (() => void) => fanOutFileBrowserEvent(cb as IpcCallback),
    fetchRemote: (params: {
      workdir: string;
      relPath: string;
      size: number;
      mtimeMs: number;
      remoteHostId?: string | null;
      deviceId?: string | null;
      requestId?: string;
    }): Promise<{ ok: true; cachePath: string; stale: boolean } | { ok: false; message: string }> =>
      ipcRenderer.invoke('maker:file-browser:fetch-remote', params),
    readCached: (params: {
      cachePath: string;
    }): Promise<
      | { ok: true; kind: 'text'; content: string; truncated: boolean }
      | { ok: true; kind: 'binary' }
      | { ok: false; message: string }
    > => ipcRenderer.invoke('maker:file-browser:read-cached', params),
    cachePut: (params: {
      workdir: string;
      relPath: string;
      size: number;
      mtimeMs: number;
      content: string;
      remoteHostId?: string | null;
      deviceId?: string | null;
    }): Promise<{ ok: boolean }> => ipcRenderer.invoke('maker:file-browser:cache-put', params),
    onTransferProgress: (
      cb: (event: {
        workdir: string;
        relPath: string;
        received: number;
        total: number;
        phase?: 'pack' | 'upload' | 'download' | 'extract';
        requestId?: string;
      }) => void,
    ): (() => void) => fanOutFileBrowserTransfer(cb as IpcCallback),
    previewHtml: (params: {
      origin:
        | { kind: 'local' }
        | { kind: 'device'; deviceId: string; ssh?: { sessionId: string; remoteHostId: string } }
        | { kind: 'ssh'; remoteHostId: string };
      workdir: string;
      absPath: string;
      requestId?: string;
    }): Promise<{ ok: true; url: string }> => ipcRenderer.invoke('maker:html-preview:open', params),
    cancelHtmlPreview: (requestId: string): Promise<{ ok: true }> => ipcRenderer.invoke('maker:html-preview:cancel', requestId),
    chatFetch: (params: {
      origin:
        | { kind: 'device'; deviceId: string; ssh?: { sessionId: string; remoteHostId: string } }
        | { kind: 'ssh'; remoteHostId: string };
      workdir: string;
      absPath: string;
      requestId?: string;
    }): Promise<
      | { ok: true; cachePath: string; stale: boolean; size: number }
      | {
          ok: false;
          code: 'BAD_ARGS' | 'OUTSIDE_WORKDIR' | 'FORBIDDEN' | 'NOT_FOUND' | 'FETCH_FAILED';
          message?: string;
        }
    > => ipcRenderer.invoke('maker:chat-file:fetch', params),
    chatDownload: (params: {
      origin:
        | { kind: 'device'; deviceId: string; ssh?: { sessionId: string; remoteHostId: string } }
        | { kind: 'ssh'; remoteHostId: string };
      workdir: string;
      absPath: string;
      requestId?: string;
    }): Promise<
      | { ok: true; path: string; stale: boolean; skipped: number }
      | {
          ok: false;
          code:
            | 'BAD_ARGS'
            | 'OUTSIDE_WORKDIR'
            | 'FORBIDDEN'
            | 'NOT_FOUND'
            | 'FETCH_FAILED'
            | 'REMOTE_UNSUPPORTED'
            | 'NO_SPACE';
          message?: string;
        }
    > => ipcRenderer.invoke('maker:chat-file:download', params),
    chatCancel: (requestId: string): Promise<void> =>
      ipcRenderer.invoke('maker:chat-file:cancel', requestId),
    uploadChatFolder: createChatFolderUpload(
      (file) => webUtils.getPathForFile(file),
      (params) => ipcRenderer.invoke('maker:chat-folder:upload', params),
    ),
    chatStat: (params: {
      origin:
        | { kind: 'device'; deviceId: string; ssh?: { sessionId: string; remoteHostId: string } }
        | { kind: 'ssh'; remoteHostId: string };
      workdir: string;
      absPath: string;
      modifiedWindow?: { startMs: number; endMs: number | null };
    }): Promise<import('../shared/chatFileStat').ChatFileStatResult> =>
      ipcRenderer.invoke('maker:chat-file:stat', params),
    chatResolveHome: (params: {
      origin: { kind: 'ssh'; remoteHostId: string };
      href: string;
    }): Promise<{ status: 'unique' | 'none'; candidates: string[]; kind?: 'file' | 'directory' }> =>
      ipcRenderer.invoke('maker:chat-file:resolve-home', params),
  },

  search: {
    start: (params: {
      sessionId?: string | null;
      clientSearchId?: string;
      remoteHostId?: string | null;
      workdir: string;
      query: string;
      caseSensitive: boolean;
      maxMatches: number;
    }): Promise<
      | {
          ok: true;
          searchId: string;
          replay?: Array<
            | {
                type: 'match';
                searchId: string;
                relPath: string;
                lineNumber: number;
                lineText: string;
                submatches: Array<{ start: number; end: number }>;
              }
            | {
                type: 'end';
                searchId: string;
                truncated: boolean;
                totalMatches: number;
                totalFiles: number;
              }
            | { type: 'error'; searchId: string; message: string }
          >;
        }
      | { ok: false; message: string; code?: string }
    > => ipcRenderer.invoke('maker:search:start', params),
    cancel: (params: { searchId: string; remoteHostId?: string | null }): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:search:cancel', params),
    onEvent: (
      cb: (
        event:
          | {
              type: 'match';
              searchId: string;
              relPath: string;
              lineNumber: number;
              lineText: string;
              submatches: Array<{ start: number; end: number }>;
            }
          | {
              type: 'end';
              searchId: string;
              truncated: boolean;
              totalMatches: number;
              totalFiles: number;
            }
          | { type: 'error'; searchId: string; message: string },
      ) => void,
    ): (() => void) => fanOutSearchEvent(cb as IpcCallback),
  },

  showOpenDirectoryDialog: (): Promise<{ canceled: boolean; path?: string }> =>
    ipcRenderer.invoke('show-open-directory-dialog'),

  scanAtResources: (params: {
    workingDir: string;
    cap?: number;
    query?: string;
    agentKind?: 'claude-code' | 'codex';
  }): Promise<{
    success: boolean;
    error?: string;
    items?: Array<
      | { type: 'file'; name: string; relPath: string; description?: string }
      | { type: 'dir'; name: string; relPath: string; description?: string }
      | { type: 'agent'; name: string; relPath: string; description?: string }
    >;
    truncated?: boolean;
  }> => ipcRenderer.invoke('maker:scan-at-resources', params.agentKind ?? 'claude-code', params),

  learn: {
    start: (req: import('../shared/learnTypes').LearnStartRequest): Promise<{ runId: string }> =>
      ipcRenderer.invoke('learn:start', req),

    listRuns: (): Promise<{
      runs: import('../shared/learnTypes').LearnRunPublic[];
      ready: boolean;
    }> => ipcRenderer.invoke('learn:list-runs'),

    getProposalDiff: (params: {
      runId: string;
    }): Promise<import('../shared/learnTypes').LearnProposalDiff> =>
      ipcRenderer.invoke('learn:get-proposal-diff', params),

    apply: (params: {
      runId: string;
    }): Promise<{ name: string; absolutePath: string; replacedBackupPath?: string }> =>
      ipcRenderer.invoke('learn:apply', params),

    discard: (params: { runId: string }): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('learn:discard', params),

    cancel: (params: { runId: string }): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('learn:cancel', params),

    onEvent: (
      callback: (payload: import('../shared/learnTypes').LearnEventPayload) => void,
    ): (() => void) => {
      const listener = (
        _event: Electron.IpcRendererEvent,
        payload: import('../shared/learnTypes').LearnEventPayload,
      ): void => callback(payload);
      ipcRenderer.on('learn:event', listener);
      return () => ipcRenderer.removeListener('learn:event', listener);
    },
  },

  skillhub: {
    setEnabled: (params: {
      absolutePath: string;
      skillId?: string;
      enabled: boolean;
    }): Promise<{ cindyEnabled: boolean }> => ipcRenderer.invoke('skillhub:set-enabled', params),
    onLocalStateChanged: fanOutSkillhubLocalStateChanged,
    scan: (params: {
      projects?: import('../main/skillhub/scanner').ProjectInput[];
    }): Promise<{
      success: boolean;
      error?: string;
      skills?: import('../main/skillhub/scanner').Skill[];
      sources?: import('../main/skillhub/scanner').SourceReport[];
      pendingCleanups?: Array<{ token: string; name: string }>;
      learnSkillEnabled?: boolean;
    }> => ipcRenderer.invoke('skillhub:scan', params),

    readSkill: (params: {
      mdPath: string;
    }): Promise<{
      success: boolean;
      error?: string;
      content?: string;
    }> => ipcRenderer.invoke('skillhub:read-skill', params),

    listChildren: (params: {
      dirPath: string;
    }): Promise<{
      success: boolean;
      error?: string;
      entries?: import('../main/skillhub/scanner').SkillFileEntry[];
    }> => ipcRenderer.invoke('skillhub:list-children', params),

    readSiblingFile: (params: {
      filePath: string;
    }): Promise<{
      success: boolean;
      error?: string;
      content?: string;
    }> => ipcRenderer.invoke('skillhub:read-sibling-file', params),

    readRaw: (params: {
      filePath: string;
    }): Promise<{
      success: boolean;
      error?: string;
      content?: string;
    }> => ipcRenderer.invoke('skillhub:read-raw', params),

    writeFile: (params: {
      filePath: string;
      content: string;
    }): Promise<{
      success: boolean;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:write-file', params),

    validateFrontmatter: (params: {
      content: string;
      kind: 'skill' | 'command' | 'agent' | 'sibling';
    }): Promise<
      | { success: true; issues: { field: string; message: string }[] }
      | { success: false; error: string }
    > => ipcRenderer.invoke('skillhub:validate-frontmatter', params),

    renameLocal: (params: {
      absolutePath: string;
      newName: string;
    }): Promise<{ success: true; newAbsolutePath: string } | { success: false; error: string }> =>
      ipcRenderer.invoke('skillhub:rename-local', params),

    sync: (
      params:
        | string[]
        | {
            slugs?: string[];
            skills?: Array<{ slug: string; catalogScope?: 'market' | 'team' }>;
          },
    ): Promise<{
      success: boolean;
      results?: unknown[];
      availableUninstalledCount?: number;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:sync', Array.isArray(params) ? { slugs: params } : params),

    listMarket: (params?: {
      cursor?: string;
      limit?: number;
      sort?: 'trending' | 'downloads' | 'updated_at' | 'created_at';
      q?: string;
      scope?: 'all' | 'market' | 'team';
      mine?: boolean;
      available?: boolean;
      category?: string;
      installedSkills?: Array<{ slug: string; version: string }>;
    }): Promise<{
      success: boolean;
      items?: Array<{
        name: string;
        icon?: string;
        displayName: string;
        description: string;
        authorId: string;
        authorName: string;
        publisherName?: string;
        authorAvatarUrl: string | null;
        isMine: boolean;
        canManage: boolean;
        latestVersion: string;
        visibility: 'PUBLIC' | 'DEPARTMENT_SCOPED';
        publishedVisibility?: 'private' | 'shared' | 'public';
        ownerType?: string;
        moderationStatus?: string;
        marketVersion?: string;
        pendingVersion?: {
          version: string;
          status?: string;
        };
        visibilityReview?: {
          requestedVisibility: 'public';
          status: 'pending' | 'rejected';
          reason?: string;
        };
        visibleDeptIds: string[];
        categories?: string[];
        tags?: Array<{ slug: string; name: string; source?: 'platform' }>;
        githubUrl?: string | null;
        publishedAt: string;
        downloads: number;
        latestPublishedFromDeviceId: string | null;
        catalogScope?: import('../shared/skillhubCatalog').SkillhubCatalogScope;
      }>;
      nextCursor?: string | null;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:list-market', params),

    info: (
      name: string,
      catalogScope?: import('../shared/skillhubCatalog').SkillhubCatalogScope,
    ): Promise<{
      success: boolean;
      info?: unknown;
      deleted?: boolean;
      error?: string;
      errorCode?: string;
    }> => ipcRenderer.invoke('skillhub:info', { name, catalogScope }),

    getPublishedFiles: (params: {
      name: string;
      version?: string;
      catalogScope?: import('../shared/skillhubCatalog').SkillhubCatalogScope;
    }): Promise<{
      success: boolean;
      slug?: string;
      version?: string;
      files?: Array<{ path: string; size: number; language: string; truncated: boolean }>;
      error?: string;
      errorCode?: string;
    }> => ipcRenderer.invoke('skillhub:get-published-files', params),

    readPublishedFile: (params: {
      name: string;
      path: string;
      version?: string;
      catalogScope?: import('../shared/skillhubCatalog').SkillhubCatalogScope;
    }): Promise<{
      success: boolean;
      file?: { path: string; size: number; language: string; truncated: boolean; content: string };
      error?: string;
      errorCode?: string;
    }> => ipcRenderer.invoke('skillhub:read-published-file', params),

    listPublishedVersions: (
      name: string,
      catalogScope?: import('../shared/skillhubCatalog').SkillhubCatalogScope,
    ): Promise<{
      success: boolean;
      versions?: unknown[];
      error?: string;
      errorCode?: string;
    }> => ipcRenderer.invoke('skillhub:list-published-versions', { name, catalogScope }),

    updatePublished: (params: {
      name: string;
      fields: {
        displayName?: string;
        summary?: string;
        description?: string;
        tags?: string[];
        contentLocale?: import('../shared/locale').SupportedLocale;
        visibility?: 'private' | 'shared' | 'public';
        teamSlug?: string | null;
      };
    }): Promise<{ success: boolean; result?: unknown; error?: string; errorCode?: string }> =>
      ipcRenderer.invoke('skillhub:update-published', params),

    deletePublished: (
      name: string,
    ): Promise<{ success: boolean; result?: unknown; error?: string; errorCode?: string }> =>
      ipcRenderer.invoke('skillhub:delete-published', { name }),

    unpublishPublished: (
      name: string,
    ): Promise<{ success: boolean; result?: unknown; error?: string; errorCode?: string }> =>
      ipcRenderer.invoke('skillhub:unpublish-published', { name }),

    setPublishedVisibility: (params: {
      name: string;
      visibility: 'private' | 'shared' | 'public';
      previousCatalogScope?: 'market' | 'team';
      teamSlug?: string;
      visibleSlugs?: string[];
    }): Promise<{
      success: boolean;
      result?: {
        slug: string;
        visibility: 'private' | 'shared' | 'public';
        requestedVisibility?: 'public';
        reviewStatus?: 'pending';
      };
      error?: string;
      errorCode?: string;
    }> => ipcRenderer.invoke('skillhub:set-published-visibility', params),

    getPublishedVisibility: (
      name: string,
    ): Promise<{
      success: boolean;
      sharedTeams?: Array<{ id: number; slug: string; name: string }>;
      visibleDepts?: string[];
      error?: string;
      errorCode?: string;
    }> => ipcRenderer.invoke('skillhub:get-published-visibility', { name }),

    listCategories: (params?: {
      scope?: import('../shared/skillhubCatalog').SkillhubCatalogScope;
      includeEmpty?: boolean;
    }): Promise<{
      success: boolean;
      categories?: import('../shared/skillhubCategory').MarketCategory[];
      totalCount?: number;
      myTotalCount?: number;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:list-categories', params),

    getScanStatus: (params: {
      slug: string;
      version?: string;
      catalogScope?: import('../shared/skillhubCatalog').SkillhubCatalogScope;
    }): Promise<{
      success: boolean;
      status: string;
      rejectionReason?: string;
      gates?: Array<{ name: string; status: string; issues?: unknown[] }>;
      scorecard?: Record<string, unknown>;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:get-scan-status', params),

    listUserTeams: (): Promise<{
      success: boolean;
      teams: Array<{
        slug: string;
        name: string;
        type: string;
        source?: string | null;
        isPersonal?: boolean;
        myRole?: 'admin' | 'publisher' | 'viewer';
      }>;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:list-user-teams'),

    comparePublished: (
      params: import('../shared/skillhubPublishComparison').SkillhubPublishComparisonParams,
    ): Promise<import('../shared/skillhubPublishComparison').SkillhubPublishComparison> =>
      ipcRenderer.invoke('skillhub:compare-published', params),

    getFolderHash: (
      absolutePath: string,
    ): Promise<{
      success: boolean;
      folderHash?: string;
      manifest?: Array<{ path: string; sha256: string }>;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:get-folder-hash', { absolutePath }),

    getSnapshotDiff: (params: {
      absolutePath: string;
      name: string;
    }): Promise<{
      success: boolean;
      hasSnapshot?: boolean;
      changes?: Array<{
        path: string;
        kind: 'added' | 'removed' | 'modified';
        isBinary: boolean;
        oldContent: string;
        newContent: string;
        oldSize: number;
        newSize: number;
      }>;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:get-snapshot-diff', params),

    hasSnapshot: (
      name: string,
    ): Promise<{
      success: boolean;
      exists?: boolean;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:has-snapshot', { name }),

    getIdleSkills: (): Promise<import('../shared/idleSkills').IdleSkillsResult> =>
      ipcRenderer.invoke('skillhub:get-idle-skills'),

    getUsageSummary: (params: {
      name: string;
      mdPath?: string;
    }): Promise<
      | {
          success: true;
          summary: import('../main/skillhub/usageStore').SkillUsageSummary;
          refreshing: boolean;
        }
      | { success: false; error: string }
    > => ipcRenderer.invoke('skillhub:get-usage-summary', params),

    onUsageAnalyticsRefreshed: (cb: () => void): (() => void) => {
      const handler = () => cb();
      ipcRenderer.on('skillhub:usage-analytics-refreshed', handler);
      return () => ipcRenderer.removeListener('skillhub:usage-analytics-refreshed', handler);
    },

    getUsageDiagnosisContext: (params: {
      name: string;
      mdPath?: string;
    }): Promise<
      | { success: true; context: import('../main/skillhub/usageStore').SkillUsageDiagnosisContext }
      | { success: false; error: string }
    > => ipcRenderer.invoke('skillhub:get-usage-diagnosis-context', params),

    getMyDepts: (): Promise<{
      success: boolean;
      ids: string[];
      names: string[];
      error?: string;
    }> => ipcRenderer.invoke('skillhub:get-my-depts'),

    publish: (params: {
      absolutePath: string;
      name: string;
      isFirstPublish: boolean;
      version?: string;
      displayName?: string;
      summary?: string;
      description?: string;
      tags?: string[];
      visibility?: 'PUBLIC' | 'DEPARTMENT_SCOPED' | 'PRIVATE';
      visibleSlugs?: string[];
      deptTeamSlug?: string;
      teamSlug?: string;
      changelog?: string;
    }): Promise<{
      success: boolean;
      result?: { name: string; version: string };
      error?: string;
      errorCode?: string;
    }> => ipcRenderer.invoke('skillhub:publish', params),

    cancelPublish: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('skillhub:cancel-publish'),

    stopScanPoll: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('skillhub:stop-scan-poll'),

    startScanPoll: (params: { slug: string; version: string }): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('skillhub:start-scan-poll', params),

    onPublishProgress: (cb: (event: unknown) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, evt: unknown) => cb(evt);
      ipcRenderer.on('skillhub:publish-progress', handler);
      return () => ipcRenderer.removeListener('skillhub:publish-progress', handler);
    },

    install: (params: {
      name: string;
      version?: string;
      catalogScope?: import('../shared/skillhubCatalog').SkillhubCatalogScope;
      force?: boolean;
      installPath?: string;
      destinationGrantToken?: string;
      skipBackup?: boolean;
    }): Promise<
      | { success: true; name: string; version: string; absolutePath: string }
      | { success: false; errorCode: string; message: string }
    > => ipcRenderer.invoke('skillhub:install', params),

    cancelInstall: (name: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('skillhub:cancel-install', { name }),

    uninstall: (
      absolutePath: string,
      skillId?: string,
    ): Promise<
      | { success: true; cleanupToken?: string }
      | { success: false; errorCode: string; message: string }
    > => ipcRenderer.invoke('skillhub:uninstall', { absolutePath, skillId }),

    retryUninstallCleanup: (token: string): Promise<{ complete: boolean }> =>
      ipcRenderer.invoke('skillhub:retry-uninstall-cleanup', token),

    pickLocal: (): Promise<
      | { success: true; canceled: true }
      | {
          success: true;
          canceled: false;
          grantToken: string;
          name: string;
          description: string;
          version: string;
        }
      | { success: false; errorCode: string; message: string }
    > => ipcRenderer.invoke('skillhub:pick-local'),

    pickDestination: (name: string): Promise<
      | { success: true; canceled: true }
      | { success: true; canceled?: false; installPath: string; destinationGrantToken?: string }
    > => ipcRenderer.invoke('skillhub:pick-destination', name),

    importLocal: (params: {
      grantToken: string;
      installPath?: string;
      destinationGrantToken?: string;
      force?: boolean;
    }): Promise<
      | {
          success: true;
          name: string;
          description: string;
          version: string;
          absolutePath: string;
        }
      | { success: false; errorCode: string; message: string }
    > => ipcRenderer.invoke('skillhub:import-local', params),

    onInstallProgress: (
      cb: (event: {
        phase:
          | 'fetching-info'
          | 'downloading'
          | 'verifying'
          | 'extracting'
          | 'registering'
          | 'done'
          | 'failed';
        name: string;
        download?: import('../shared/downloadProgress').DownloadProgress;
        version?: string;
        absolutePath?: string;
        errorCode?: string;
        message?: string;
      }) => void,
    ): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, evt: unknown) =>
        cb(evt as Parameters<typeof cb>[0]);
      ipcRenderer.on('skillhub:install-progress', handler);
      return () => ipcRenderer.removeListener('skillhub:install-progress', handler);
    },

    registry: {
      getByName: (params: {
        name: string;
      }): Promise<{
        success: boolean;
        manifest?: StoredManifest | null;
        error?: string;
      }> => ipcRenderer.invoke('skillhub:registry:get-by-name', params),
    },

    reconcileMineRegistry: (
      items: Array<{
        name: string;
        absolutePath: string;
        version: string;
        authorId: string;
        folderHash?: string;
      }>,
    ): Promise<{
      success: boolean;
      added: number;
      flipped: number;
      failures: Array<{ name: string; error: string }>;
    }> => ipcRenderer.invoke('skillhub:reconcile-mine-registry', { items }),
  },

  dialog: {
    showOpenDirectory: (params?: {
      defaultPath?: string;
      writableGrantScope?: string;
      projectGrantScope?: string;
      sessionShareDraftId?: string;
    }): Promise<{
      success: boolean;
      path: string | null;
    }> => ipcRenderer.invoke('dialog:show-open-directory', params ?? {}),
    previewProjectImport: (params: { parent: string; name: string; projectGrantScope: string }): Promise<string> =>
      ipcRenderer.invoke('dialog:preview-project-import', params),
    authorizeRecentWritableDirectory: (params: {
      directory: string;
      writableGrantScope: string;
    }): Promise<{ success: true }> =>
      ipcRenderer.invoke('dialog:authorize-recent-writable-directory', params),
    showOpenFile: (params?: {
      defaultPath?: string;
      filters?: Array<{ name: string; extensions: string[] }>;
    }): Promise<{
      success: boolean;
      path: string | null;
    }> => ipcRenderer.invoke('dialog:show-open-file', params ?? {}),
    showOpenResource: (params?: {
      defaultPath?: string;
    }): Promise<{
      success: true;
      path: string | null;
      kind: 'file' | 'directory' | null;
    }> => ipcRenderer.invoke('dialog:show-open-resource', params ?? {}),
    saveMarkdownFile: (params: {
      sessionId: string;
      defaultFileName?: string;
      content: string;
    }): Promise<{
      status: 'ok' | 'canceled' | 'aborted';
    }> => ipcRenderer.invoke('dialog:save-markdown-file', params),
  },

  openExternal: (url: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('shell:open-external', url),
  openChatGPTApp: (): Promise<{ success: boolean }> => ipcRenderer.invoke('shell:open-chatgpt-app'),

  openFileInBrowser: (filePathOrUrl: string): Promise<{ success: true }> =>
    ipcRenderer.invoke('shell:open-file-in-browser', filePathOrUrl),

  notificationShowSessionEvent: (payload: {
    sessionId: string;
    title: string;
    kind: 'done' | 'error' | 'needs-reply';
    inputHandoffRequestId?: string;
    remoteDeviceId?: string;
    alertEventId?: string;
    channels?: { desktop?: boolean; feishu?: boolean; mobile?: boolean };
    markAttention?: boolean;
  }): Promise<void> => ipcRenderer.invoke('notification:show-session-event', payload),
  notificationSetDesktopEnabled: (enabled: boolean): Promise<{ ok: true }> =>
    ipcRenderer.invoke('notification:set-desktop-enabled', enabled),
  wecomGroupNotification: {
    getState: (): Promise<{ configured: boolean; enabled: boolean; maskedKey?: string }> =>
      ipcRenderer.invoke('wecomGroupNotification:get-state'),
    saveAndTest: (
      webhookUrl: string,
      testMessage: string,
    ): Promise<{ configured: boolean; enabled: boolean; maskedKey?: string }> =>
      ipcRenderer.invoke('wecomGroupNotification:save-and-test', webhookUrl, testMessage),
    test: (testMessage: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('wecomGroupNotification:test', testMessage),
    setEnabled: (
      enabled: boolean,
    ): Promise<{ configured: boolean; enabled: boolean; maskedKey?: string }> =>
      ipcRenderer.invoke('wecomGroupNotification:set-enabled', enabled),
    clear: (): Promise<{ configured: boolean; enabled: boolean }> =>
      ipcRenderer.invoke('wecomGroupNotification:clear'),
  },
  notificationSetAppAttentionCount: (
    snapshot: import('../shared/sessionAttention').AppAttentionSnapshot,
  ): Promise<void> => ipcRenderer.invoke(APP_ATTENTION_COUNT_CHANNEL, snapshot),
  menubarSetDeviceIconPrefs: (
    prefs: import('../shared/menubarDeviceIcons').MenubarDeviceIconPrefs,
  ): Promise<void> => ipcRenderer.invoke(MENUBAR_DEVICE_ICON_PREFS_CHANNEL, prefs),
  notificationMarkSessionAttention: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke('notification:mark-session-attention', sessionId),
  notificationMarkSessionUnread: (sessionId: string): Promise<MarkSessionUnreadResult> =>
    ipcRenderer.invoke('notification:mark-session-unread', sessionId),
  notificationListManualUnread: (): Promise<string[]> =>
    ipcRenderer.invoke(SESSION_MANUAL_UNREAD_LIST_CHANNEL),
  notificationClearSessionAttention: (
    sessionId: string,
    intent?: 'explicit' | 'passive',
    expectedCompletionToken?: string,
    options?: { dismissReadCompletions?: boolean },
  ): Promise<void> =>
    ipcRenderer.invoke(
      'notification:clear-session-attention',
      sessionId,
      intent,
      expectedCompletionToken,
      ...(options !== undefined ? [options] : []),
    ),
  onSessionAttentionCleared: fanOutSessionAttentionCleared,
  onSessionAttentionMarked: fanOutSessionAttentionMarked,
  onNotificationFocusSession: fanOutNotificationFocusSession,

  onRsbBrowserPopup: (
    callback: (payload: {
      url: string;
      disposition: string;
      openerTabId?: string;
      openerSessionId?: string;
      nativePopupSurfaceId?: string;
    }) => void,
  ): (() => void) =>
    fanOutRsbBrowserPopup((payload) => {
      if (!payload || typeof payload !== 'object') return;
      const p = payload as {
        url?: unknown;
        disposition?: unknown;
        openerTabId?: unknown;
        openerSessionId?: unknown;
        nativePopupSurfaceId?: unknown;
      };
      if (typeof p.url !== 'string' || typeof p.disposition !== 'string') return;
      if (p.openerTabId !== undefined && typeof p.openerTabId !== 'string') return;
      if (p.openerSessionId !== undefined && typeof p.openerSessionId !== 'string') return;
      if (p.nativePopupSurfaceId !== undefined && typeof p.nativePopupSurfaceId !== 'string')
        return;
      callback(
        p as {
          url: string;
          disposition: string;
          openerTabId?: string;
          openerSessionId?: string;
          nativePopupSurfaceId?: string;
        },
      );
    }),

  onRsbBrowserFocusUrlBar: (callback: () => void): (() => void) =>
    fanOutRsbBrowserFocusUrlBar(() => callback()),
  onRsbBrowserCommand: (
    callback: (payload: {
      command:
        | 'go-back'
        | 'go-forward'
        | 'reload'
        | 'close-tab'
        | 'right-tab-prev'
        | 'right-tab-next'
        | 'reopen-closed-tab'
        | 'app-shortcut';
      shortcutId?: import('../shared/appShortcuts').AppShortcutId;
    }) => void,
  ): (() => void) =>
    fanOutRsbBrowserCommand((payload) => {
      const record = payload as { command?: unknown; shortcutId?: unknown } | null;
      const command = record?.command;
      if (
        command === 'go-back' ||
        command === 'go-forward' ||
        command === 'reload' ||
        command === 'close-tab' ||
        command === 'right-tab-prev' ||
        command === 'right-tab-next' ||
        command === 'reopen-closed-tab'
      ) {
        callback({ command });
      } else if (command === 'app-shortcut' && typeof record?.shortcutId === 'string') {
        callback({
          command: 'app-shortcut',
          shortcutId: record.shortcutId as import('../shared/appShortcuts').AppShortcutId,
        });
      }
    }),

  onDeepLinkNavigate: (
    callback: (
      payload:
        | { type: 'session'; id: string; deviceId?: string; messageClientId?: string; islandEntryId?: string }
        | { type: 'chat-message'; groupId: string; messageId: string; threadRootId?: string }
        | { type: 'project'; workingDir: string }
        | { type: 'new-session'; workingDir: string }
        | { type: 'share-import'; filePath: string }
        | { type: 'provider-import'; importId: string }
        | { type: 'plugin'; pluginId: string }
        | { type: 'local-plugin-share'; snapshotId: string }
        | { type: 'installed-plugin'; ghostId?: string }
        | { type: 'ask'; plugin?: string; namespace?: string | null; prompt?: string }
        | { type: 'gift-card'; code: string }
        | { type: 'shared-task-join'; invitation: string; server: string }
        | { type: 'provider-share-join'; link: string }
        | { type: 'chat-invite'; token: string }
        | { type: 'chat-invite-malformed' }
        | { type: 'public-group'; address: string }
        | { type: 'settings-navigation'; target: SettingsNavigationTarget; orgImConnect?: 'wecom' | 'dingtalk'; ownerStamp?: DataOwnerPushStamp }
        | { type: 'plugin-engine-settings'; engineKey: string }
        | { type: 'device-management' }
        | { type: 'settings'; tab: 'voice-input' | 'providers' | 'remote-control' | 'builtin-tools' | 'im-bot'; focusDeviceId?: string; connect?: string; imGroup?: 'cindy' | 'personal'; imApp?: 'wechat' | 'feishu' | 'telegram' | 'slack' | 'discord' | 'wecom' | 'dingtalk' | 'x' },
    ) => void,
  ): (() => void) =>
    fanOutDeepLinkNavigate((payload) => {
      if (!payload || typeof payload !== 'object') return;
      const p = payload as {
        type?: unknown;
        target?: unknown;
        orgImConnect?: unknown;
        ownerStamp?: unknown;
        engineKey?: unknown;
        id?: unknown;
        workingDir?: unknown;
        filePath?: unknown;
        importId?: unknown;
        pluginId?: unknown;
        snapshotId?: unknown;
        ghostId?: unknown;
        plugin?: unknown;
        namespace?: unknown;
        prompt?: unknown;
        code?: unknown;
        invitation?: unknown;
        token?: unknown;
        address?: unknown;
        server?: unknown;
        link?: unknown;
        tab?: unknown;
        focusDeviceId?: unknown;
        connect?: unknown;
        imGroup?: unknown;
        imApp?: unknown;
        messageClientId?: unknown;
        deviceId?: unknown;
        islandEntryId?: unknown;
        groupId?: unknown;
        messageId?: unknown;
        threadRootId?: unknown;
      };
      if (p.type === 'session' && typeof p.id === 'string' && p.id.length > 0) {
        callback({
          type: 'session',
          id: p.id,
          ...(typeof p.deviceId === 'string' && p.deviceId.length > 0
            ? { deviceId: p.deviceId }
            : {}),
          ...(typeof p.messageClientId === 'string' && p.messageClientId.length > 0
            ? { messageClientId: p.messageClientId }
            : {}),
          ...(typeof p.islandEntryId === 'string' && /^[0-9]{1,32}$/.test(p.islandEntryId)
            ? { islandEntryId: p.islandEntryId }
            : {}),
        });
      } else if (p.type === 'plugin' && isValidPluginResourceId(p.pluginId)) {
        callback({ type: 'plugin', pluginId: p.pluginId });
      } else if (p.type === 'local-plugin-share' && isLocalPluginSnapshotId(p.snapshotId)) {
        callback({ type: 'local-plugin-share', snapshotId: p.snapshotId });
      } else if (p.type === 'gift-card' && typeof p.code === 'string' && /^[0-9A-HJKMNP-TV-Z]{16}$/.test(p.code)) {
        callback({ type: 'gift-card', code: p.code });
      } else if (p.type === 'installed-plugin' && (p.ghostId === undefined || (typeof p.ghostId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(p.ghostId)))) {
        callback({ type: 'installed-plugin', ...(typeof p.ghostId === 'string' ? { ghostId: p.ghostId } : {}) });
      } else if (p.type === 'ask') {
        const hasPlugin = p.plugin !== undefined;
        const pluginValid = !hasPlugin || (typeof p.plugin === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(p.plugin));
        const namespaceValid = p.namespace === undefined || (hasPlugin && (p.namespace === null || (typeof p.namespace === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?$/.test(p.namespace))));
        const hasPrompt = p.prompt !== undefined;
        const promptValid = !hasPrompt || (typeof p.prompt === 'string' && p.prompt.length > 0 && p.prompt.length <= 2000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(p.prompt) && p.prompt.trim() === p.prompt);
        if (pluginValid && namespaceValid && promptValid && (hasPlugin || hasPrompt)) {
          callback({
            type: 'ask',
            ...(typeof p.plugin === 'string' ? { plugin: p.plugin } : {}),
            ...(p.namespace !== undefined ? { namespace: p.namespace as string | null } : {}),
            ...(typeof p.prompt === 'string' ? { prompt: p.prompt } : {}),
          });
        }
      } else if (p.type === 'chat-message' && typeof p.groupId === 'string' && typeof p.messageId === 'string'
        && [p.groupId, p.messageId, ...(p.threadRootId === undefined ? [] : [p.threadRootId])].every(value => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value))) {
        callback({ type: 'chat-message', groupId: p.groupId, messageId: p.messageId,
          ...(typeof p.threadRootId === 'string' ? { threadRootId: p.threadRootId } : {}) });
      } else if (p.type === 'settings-navigation') {
        const target = parseSettingsNavigationTarget(p.target);
        if (p.ownerStamp !== undefined && !isDataOwnerPushStamp(p.ownerStamp)) return;
        if (target) {
          callback({
            type: 'settings-navigation',
            target,
            ...(p.orgImConnect === 'wecom' || p.orgImConnect === 'dingtalk' ? { orgImConnect: p.orgImConnect } : {}),
            ...(p.ownerStamp !== undefined ? { ownerStamp: p.ownerStamp } : {}),
          });
        }
      } else if (
        p.type === 'plugin-engine-settings' &&
        typeof p.engineKey === 'string' &&
        /^(?:(?:_root__|_ns__[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?__)?[a-z0-9][a-z0-9-]{0,31}):[a-z][a-z0-9-]{0,31}$/.test(p.engineKey)
      ) {
        callback({ type: 'plugin-engine-settings', engineKey: p.engineKey });
      } else if (p.type === 'device-management') {
        callback({ type: 'device-management' });
      } else if (p.type === 'settings' && (p.tab === 'voice-input' || p.tab === 'providers' || p.tab === 'remote-control' || p.tab === 'builtin-tools' || p.tab === 'im-bot')) {
        if (
          p.connect !== undefined &&
          (p.tab !== 'providers' || !isDeepLinkProviderConnectId(p.connect))
        )
          return;
        if (p.focusDeviceId !== undefined && (p.tab !== 'remote-control'
          || typeof p.focusDeviceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(p.focusDeviceId))) return;
        if (p.imGroup !== undefined && (p.tab !== 'im-bot' || (p.imGroup !== 'cindy' && p.imGroup !== 'personal'))) return;
        const validImApp = typeof p.imApp === 'string' && /^(?:wechat|feishu|telegram|slack|discord|wecom|dingtalk|x)$/.test(p.imApp);
        if (p.imApp !== undefined && (p.tab !== 'im-bot' || !validImApp)) return;
        callback({
          type: 'settings',
          tab: p.tab,
          ...(typeof p.focusDeviceId === 'string' ? { focusDeviceId: p.focusDeviceId } : {}),
          ...(p.tab === 'providers' && p.connect !== undefined ? { connect: p.connect } : {}),
          ...(p.tab === 'im-bot' && (p.imGroup === 'cindy' || p.imGroup === 'personal') ? { imGroup: p.imGroup } : {}),
          ...(p.tab === 'im-bot' && validImApp ? { imApp: p.imApp as 'wechat' | 'feishu' | 'telegram' | 'slack' | 'discord' | 'wecom' | 'dingtalk' | 'x' } : {}),
        });
      } else if (p.type === 'chat-invite' && typeof p.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(p.token)) {
        callback({ type: 'chat-invite', token: p.token });
      } else if (p.type === 'chat-invite-malformed') {
        callback({ type: 'chat-invite-malformed' });
      } else if (p.type === 'public-group' && typeof p.address === 'string' && /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/.test(p.address)) {
        callback({ type: 'public-group', address: p.address });
      } else if (p.type === 'shared-task-join' && typeof p.invitation === 'string' && /^[A-Za-z0-9_-]{43}$/.test(p.invitation) && typeof p.server === 'string' && p.server.length <= 2048) {
        callback({ type: 'shared-task-join', invitation: p.invitation, server: p.server });
      } else if (
        p.type === 'provider-share-join' &&
        typeof p.link === 'string' &&
        p.link.length > 0 &&
        p.link.length <= 4096
      ) {
        callback({ type: 'provider-share-join', link: p.link });
      } else if (
        p.type === 'provider-import' &&
        typeof p.importId === 'string' &&
        p.importId.length > 0
      ) {
        callback({ type: 'provider-import', importId: p.importId });
      } else if (
        p.type === 'project' &&
        typeof p.workingDir === 'string' &&
        p.workingDir.length > 0
      ) {
        callback({ type: 'project', workingDir: p.workingDir });
      } else if (
        p.type === 'new-session' &&
        typeof p.workingDir === 'string' &&
        p.workingDir.length > 0
      ) {
        callback({ type: 'new-session', workingDir: p.workingDir });
      } else if (
        p.type === 'share-import' &&
        typeof p.filePath === 'string' &&
        p.filePath.length > 0
      ) {
        callback({ type: 'share-import', filePath: p.filePath });
      }
    }),

  takePendingDeepLink: (): Promise<
    | { type: 'session'; id: string; deviceId?: string; messageClientId?: string; islandEntryId?: string }
        | { type: 'chat-message'; groupId: string; messageId: string; threadRootId?: string }
    | { type: 'project'; workingDir: string }
    | { type: 'new-session'; workingDir: string }
    | { type: 'share-import'; filePath: string }
    | { type: 'provider-import'; importId: string }
    | { type: 'plugin'; pluginId: string }
    | { type: 'local-plugin-share'; snapshotId: string }
    | { type: 'installed-plugin'; ghostId?: string }
    | { type: 'ask'; plugin?: string; namespace?: string | null; prompt?: string }
    | { type: 'gift-card'; code: string }
    | { type: 'shared-task-join'; invitation: string; server: string }
    | { type: 'provider-share-join'; link: string }
    | { type: 'chat-invite'; token: string }
    | { type: 'chat-invite-malformed' }
    | { type: 'public-group'; address: string }
    | { type: 'settings-navigation'; target: SettingsNavigationTarget; orgImConnect?: 'wecom' | 'dingtalk'; ownerStamp?: DataOwnerPushStamp }
    | { type: 'plugin-engine-settings'; engineKey: string }
    | { type: 'device-management' }
    | { type: 'settings'; tab: 'voice-input' | 'providers' | 'remote-control' | 'builtin-tools' | 'im-bot'; focusDeviceId?: string; connect?: string; imGroup?: 'cindy' | 'personal'; imApp?: 'wechat' | 'feishu' | 'telegram' | 'slack' | 'discord' | 'wecom' | 'dingtalk' | 'x' }
    | null
  > => ipcRenderer.invoke('deep-link:take-pending'),

  regionScreenshotCompose: {
    onWake: (callback: () => void): (() => void) => {
      const listener = () => callback();
      ipcRenderer.on(REGION_SCREENSHOT_COMPOSE_CHANNEL.WAKE, listener);
      return () => ipcRenderer.removeListener(REGION_SCREENSHOT_COMPOSE_CHANNEL.WAKE, listener);
    },
    take: (): Promise<RegionScreenshotComposeRequest | null> =>
      ipcRenderer.invoke(REGION_SCREENSHOT_COMPOSE_CHANNEL.TAKE),
    start: (target: RegionScreenshotComposeTarget): Promise<boolean> =>
      ipcRenderer.invoke(REGION_SCREENSHOT_COMPOSE_CHANNEL.START, target),
  },

  readTextFilePreview: (params: {
    filePath: string;
  }): Promise<{
    success: boolean;
    error?: string;
    reason?: 'oversize' | 'not_found' | 'forbidden' | 'read_failed';
    data?: string;
    size: number;
    limitMb?: number;
  }> => ipcRenderer.invoke('text-file:read-preview', params),

  listFileOpeners: (filePath: string) => ipcRenderer.invoke('shell:list-file-openers', filePath),
  openWithPlugin: (filePath: string, instanceId: string) =>
    ipcRenderer.invoke('shell:open-with-plugin', filePath, instanceId),
  openPath: (filePathOrUrl: string, editor?: import('../shared/openPathResult').TaskEditor) =>
    invokeOpenPath(ipcRenderer.invoke.bind(ipcRenderer), filePathOrUrl, editor),

  listOpenWithApps: (params: {
    filePath: string;
  }): Promise<{
    success: boolean;
    apps: Array<{ id: string; label: string; iconDataUrl?: string }>;
    error?: string;
  }> => ipcRenderer.invoke('open-with:list', params),
  openFileWithApp: (params: { filePath: string; appId: string }): Promise<void> =>
    ipcRenderer.invoke('open-with:open', params),

  stageChatAttachment: (params: {
    sourcePath: string;
    suggestedName: string;
  }): Promise<
    | { success: true; path: string }
    | {
        success: false;
        code:
          | 'invalid_source'
          | 'forbidden'
          | 'not_found'
          | 'not_file'
          | 'unsupported_type'
          | 'copy_failed';
      }
  > => selectedAttachments
    ? selectedAttachments.consume(params.sourcePath, params.suggestedName).then(input => ipcRenderer.invoke('chat-attachment:stage', input))
    : ipcRenderer.invoke('chat-attachment:stage', params),

  cleanupStagedChatAttachments: (filePaths: readonly string[]): Promise<void> =>
    ipcRenderer.invoke('chat-attachment:cleanup', filePaths),

  saveChatAttachmentAs: (params: {
    sourcePath: string;
    suggestedName: string;
  }): Promise<
    | { status: 'saved'; savedPath: string }
    | { status: 'canceled' }
    | {
        status: 'error';
        code:
          | 'invalid_source'
          | 'forbidden'
          | 'not_found'
          | 'not_file'
          | 'dialog_failed'
          | 'copy_failed';
      }
  > => ipcRenderer.invoke('chat-attachment:save-as', params),

  openLogsDir: (): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('app:open-logs-dir'),

  openSubagentRunsDir: (): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('app:open-subagent-runs-dir'),

  openCindyMakeToolsDir: (): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('app:open-cindy-make-tools-dir'),

  getCindyMakeSourceStatus: (): Promise<import('../shared/cindyMakeDoctor').MakeSourceStatus> =>
    ipcRenderer.invoke('app:get-cindy-make-source-status'),
  cindyMakeMerge: (
    input: import('../shared/cindyMakeMerge').CindyMakeMergeRequest,
  ): Promise<import('../shared/cindyMakeMerge').CindyMakeMergeState | undefined> =>
    ipcRenderer.invoke('app:cindy-make-merge', input),
  cindyMakePersonalRemote: (
    action: import('../shared/cindyMakePersonalRemote').CindyMakePersonalRemoteAction,
  ): Promise<import('../shared/cindyMakePersonalRemote').CindyMakePersonalRemoteState> =>
    ipcRenderer.invoke('app:cindy-make-personal-remote', action),
  cindyMakeContribution: (
    request: import('../shared/cindyMakeContribution').CindyMakeContributionRequest,
  ): Promise<unknown> => ipcRenderer.invoke('app:cindy-make-contribution', request),
  cindyMakeSync: (
    request: import('../shared/cindyMakeSync').CindyMakeSyncRequest,
  ): Promise<import('../shared/cindyMakeSync').CindyMakeSyncState> =>
    ipcRenderer.invoke('app:cindy-make-sync', request),
  getCindyMakeSettings: (): Promise<import('../shared/cindyMakeSettings').CindyMakeSettings> =>
    ipcRenderer.invoke('app:get-cindy-make-settings'),
  setCindyMakeSyncLatestBeforeBuild: (
    enabled: boolean,
  ): Promise<import('../shared/cindyMakeSettings').CindyMakeSettings> =>
    ipcRenderer.invoke('app:set-cindy-make-sync-latest-before-build', enabled),
  getCindyMakeHistory: (
    selected?: string,
  ): Promise<import('../shared/cindyMakeHistory').CindyMakeHistoryState> =>
    ipcRenderer.invoke('app:cindy-make-history', selected),
  actCindyMakeHistory: (
    runId: string,
    action: import('../shared/cindyMakeHistory').MakeHistoryAction,
  ): Promise<import('../shared/cindyMakeHistory').CindyMakeHistoryState> =>
    ipcRenderer.invoke('app:cindy-make-history-action', runId, action),
  generateCindyMakePersonal: (
    selection?: import('../shared/cindyMakeHistory').MakeHistoryBuildSelection[],
  ): Promise<import('../shared/cindyMakeHistory').CindyMakeHistoryState> =>
    ipcRenderer.invoke('app:cindy-make-history-build', selection),
  cancelCindyMakePersonal: (
    buildId: string,
  ): Promise<import('../shared/cindyMakeHistory').CindyMakeHistoryState> =>
    ipcRenderer.invoke('app:cindy-make-history-cancel-build', buildId),
  openCindyMakeHistoryBuild: (): Promise<void> =>
    ipcRenderer.invoke('app:cindy-make-history-open-build'),
  cindyMakeTest: (
    sessionId: string,
    completionId: string,
    action: import('../shared/cindyMakeSession').CindyMakeTestAction,
  ): Promise<import('../shared/cindyMakeSession').CindyMakeCompletionMeta> =>
    ipcRenderer.invoke('app:cindy-make-test', sessionId, completionId, action),
  getCindyVersions: (): Promise<import('../shared/cindyVersions').CindyVersionsState> =>
    ipcRenderer.invoke('app:cindy-versions-state'),
  actCindyVersion: (
    action: import('../shared/cindyVersions').CindyVersionAction,
    id: string,
  ): Promise<import('../shared/cindyVersions').CindyVersionsState> =>
    ipcRenderer.invoke('app:cindy-versions-action', action, id),

  getCindyMakeState: (): Promise<import('../shared/cindyMakeDoctor').CindyMakeGlobalState> =>
    ipcRenderer.invoke('app:get-cindy-make-state'),
  manageCindyMakeTask: (sessionId: string, action: 'end' | 'finish' | 'delete'): Promise<void> =>
    ipcRenderer.invoke('app:manage-cindy-make-task', sessionId, action),

  onCindyMakeState: (
    listener: (state: import('../shared/cindyMakeDoctor').CindyMakeGlobalState) => void,
  ): (() => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      state: import('../shared/cindyMakeDoctor').CindyMakeGlobalState,
    ) => listener(state);
    ipcRenderer.on('maker:cindy-make:state-changed', wrapped);
    return () => ipcRenderer.removeListener('maker:cindy-make:state-changed', wrapped);
  },
  onCindyMakeHistoryChanged: (
    listener: (ownerStamp?: DataOwnerPushStamp) => void,
  ): (() => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, ownerStamp: unknown) => {
      if (ownerStamp === undefined || isDataOwnerPushStamp(ownerStamp)) listener(ownerStamp);
    };
    ipcRenderer.on('cindy-make:history-changed', wrapped);
    return () => ipcRenderer.removeListener('cindy-make:history-changed', wrapped);
  },

  openCindyMakeSourceDir: (): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('app:open-cindy-make-source-dir'),

  onCindyMakeSourceStatus: (
    listener: (status: import('../shared/cindyMakeDoctor').MakeSourceStatus) => void,
  ): (() => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      status: import('../shared/cindyMakeDoctor').MakeSourceStatus,
    ) => listener(status);
    ipcRenderer.on('cindy-make:source-status', wrapped);
    return () => ipcRenderer.removeListener('cindy-make:source-status', wrapped);
  },
  cancelCindyMakeSource: (): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('app:cancel-cindy-make-source'),

  prepareCindyMakeWorkspace: (
    runId: string,
  ): Promise<import('../shared/cindyMakeDoctor').MakeTaskWorkspace> =>
    ipcRenderer.invoke('app:prepare-cindy-make-workspace', runId),
  startCindyMakeTask: (
    input: import('../shared/cindyMakeDoctor').CindyMakeTaskStart,
  ): Promise<string> => ipcRenderer.invoke('app:start-cindy-make-task', input),
  cancelCindyMakeTask: (runId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('app:cancel-cindy-make-task', runId),

  getCrashDiagnosis: (): Promise<import('../shared/crashDiagnosis').CrashDiagnosisSummary | null> =>
    ipcRenderer.invoke('crash-diagnosis:get'),
  prepareCrashDiagnosis: (): Promise<import('../shared/crashDiagnosis').CrashDiagnosisEvidence | null> =>
    ipcRenderer.invoke('crash-diagnosis:prepare'),
  dismissCrashDiagnosis: (): Promise<void> => ipcRenderer.invoke('crash-diagnosis:dismiss'),
  consumeStartupResumeInterruptedTasks: (): Promise<boolean> =>
    ipcRenderer.invoke('startup:consume-resume-interrupted-tasks'),

  getLogUploadSettings: (): Promise<LogUploadSettingsPayload> =>
    ipcRenderer.invoke('log-upload:settings-get'),
  setLogUploadCrashAuto: (enabled: boolean): Promise<LogUploadSettingsPayload> =>
    ipcRenderer.invoke('log-upload:set-crash-auto', enabled === true),
  resetLogUploadCrashAuto: (): Promise<LogUploadSettingsPayload> =>
    ipcRenderer.invoke('log-upload:reset-crash-auto'),
  acceptManualLogUploadConsent: (policyVersion: string): Promise<LogUploadSettingsPayload> =>
    ipcRenderer.invoke('log-upload:accept-manual-consent', policyVersion),
  previewManualLogUpload: (): Promise<LogUploadPreviewPayload> =>
    ipcRenderer.invoke('log-upload:preview-manual'),
  uploadLogsNow: (options?: ManualLogUploadOptions): Promise<LogUploadResult> =>
    options?.previewToken
      ? ipcRenderer.invoke('log-upload:upload-now', { previewToken: options.previewToken })
      : ipcRenderer.invoke('log-upload:upload-now'),
  onLogUploadSettingsChange: (
    callback: (payload: LogUploadSettingsPayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: unknown): void => {
      if (!payload || typeof payload !== 'object') return;
      const raw = payload as Record<string, unknown>;
      if (
        typeof raw.targetConfigured !== 'boolean' ||
        typeof raw.privacyConsentAccepted !== 'boolean' ||
        typeof raw.crashAutoUploadEnabled !== 'boolean' ||
        typeof raw.crashAutoUploadCustomized !== 'boolean' ||
        typeof raw.autoDiagnosticsDefaultEnabled !== 'boolean' ||
        typeof raw.autoDiagnosticsDefaultSource !== 'string' ||
        !(AUTO_DIAGNOSTICS_DEFAULT_SOURCES as readonly string[]).includes(raw.autoDiagnosticsDefaultSource) ||
        typeof raw.manualUploadAvailable !== 'boolean' ||
        typeof raw.manualUploadConsentRequired !== 'boolean'
      ) {
        return;
      }
      callback({
        targetConfigured: raw.targetConfigured,
        privacyConsentAccepted: raw.privacyConsentAccepted,
        crashAutoUploadEnabled: raw.crashAutoUploadEnabled,
        crashAutoUploadCustomized: raw.crashAutoUploadCustomized,
        autoDiagnosticsDefaultEnabled: raw.autoDiagnosticsDefaultEnabled,
        autoDiagnosticsDefaultSource: raw.autoDiagnosticsDefaultSource as AutoDiagnosticsDefaultSource,
        manualUploadAvailable: raw.manualUploadAvailable,
        manualUploadConsentRequired: raw.manualUploadConsentRequired,
      });
    };
    ipcRenderer.on(LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL, handler);
    return () => ipcRenderer.removeListener(LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL, handler);
  },
  getStructuredDiagnosticsStatus: (): Promise<StructuredDiagnosticsStatusPayload | null> =>
    ipcRenderer.invoke('log-upload:diagnostics-status'),
  recordStructuredDiagnostic: (input: RendererStructuredDiagnosticInput): Promise<boolean> =>
    ipcRenderer.invoke('log-upload:diagnostics-record', input),
  reportStructuredDiagnosticCrash: (input: RendererStructuredDiagnosticInput): Promise<StructuredDiagnosticsReceipt> =>
    ipcRenderer.invoke('log-upload:diagnostics-report-crash', input),
  sendStructuredDiagnosticsSnapshot: (): Promise<StructuredDiagnosticsReceipt> =>
    ipcRenderer.invoke('log-upload:diagnostics-snapshot'),
  previewStructuredDiagnostics: (): Promise<StructuredDiagnosticsPreviewPayload | null> =>
    ipcRenderer.invoke('log-upload:diagnostics-preview'),
  sendCrashSummaryOnce: (input: RendererStructuredDiagnosticInput): Promise<CrashSummaryUploadResult> =>
    ipcRenderer.invoke('log-upload:diagnostics-send-crash-summary', input),
  notifyDiagnosticsNetworkOnline: (): Promise<void> => ipcRenderer.invoke('log-upload:network-online'),
  onStructuredDiagnosticsStatusChange: (
    callback: (status: StructuredDiagnosticsStatusPayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: unknown): void => {
      if (!payload || typeof payload !== 'object') return;
      const raw = payload as Record<string, unknown>;
      const optionalNumber = (value: unknown) => value === null || (typeof value === 'number' && Number.isFinite(value));
      const optionalString = (value: unknown) => value === null || typeof value === 'string';
      if (
        typeof raw.targetConfigured !== 'boolean' ||
        typeof raw.enabled !== 'boolean' ||
        typeof raw.pendingCount !== 'number' ||
        typeof raw.uploading !== 'boolean' ||
        !optionalNumber(raw.lastUploadedAt) ||
        !optionalString(raw.lastBatchId) ||
        !optionalString(raw.lastError)
      ) {
        return;
      }
      callback({
        targetConfigured: raw.targetConfigured,
        enabled: raw.enabled,
        pendingCount: raw.pendingCount,
        uploading: raw.uploading,
        lastUploadedAt: raw.lastUploadedAt as number | null,
        lastBatchId: raw.lastBatchId as string | null,
        lastError: raw.lastError as string | null,
      });
    };
    ipcRenderer.on(STRUCTURED_DIAGNOSTICS_STATUS_CHANGE_CHANNEL, handler);
    return () => ipcRenderer.removeListener(STRUCTURED_DIAGNOSTICS_STATUS_CHANGE_CHANNEL, handler);
  },

  canRevealChatFile: (filePath: string): Promise<boolean> => ipcRenderer.invoke('shell:can-reveal-chat-file', filePath),
  showItemInFolder: (params: {
    url?: string;
    filePath?: string;
    chatFile?: boolean;
  }): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('shell:show-item-in-folder', params),

  copyPngToClipboard: (params: CopyPngToClipboardParams): Promise<void> =>
    ipcRenderer.invoke(COPY_PNG_TO_CLIPBOARD_CHANNEL, params),

  readImageFromClipboard: async (): Promise<ArrayBuffer | null> => {
    if (performance.now() >= imagePasteDeadline) return null;
    imagePasteDeadline = 0;
    return ipcRenderer.invoke(READ_IMAGE_FROM_CLIPBOARD_CHANNEL);
  },

  copyTextToClipboard: (params: CopyTextToClipboardParams): Promise<void> =>
    ipcRenderer.invoke(COPY_TEXT_TO_CLIPBOARD_CHANNEL, params),

  copyMediaToClipboard: (params: {
    url?: string;
    filePath?: string;
  }): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('media:copy-to-clipboard', params),

  openMediaWithDefaultApp: (params: { url: string }): Promise<void> =>
    ipcRenderer.invoke('media:open-with-default-app', params),

  saveMediaAs: (params: { url: string; exactPath?: boolean }): Promise<{ canceled: boolean; savedPath?: string }> =>
    ipcRenderer.invoke('media:save-as', params),

  cacheMediaForSession: (params: {
    url: string;
    sessionId: string;
  }): Promise<{ url: string; name: string; ext: string; mimeType: string; size: number }> =>
    ipcRenderer.invoke('media:cache-for-session', params),

  readImageBytes: (params: { url: string }): Promise<{ base64: string; mimeType: string }> =>
    ipcRenderer.invoke('media:read-image-bytes', params),

  openSystemPreview: (filePath: string): Promise<boolean> => ipcRenderer.invoke('file:system-preview', filePath),

  getFileThumbnail: (params: {
    path: string;
    size: number;
    revalidate?: boolean;
  }): Promise<{ dataUrl: string | null; byteSize: number } | null> =>
    ipcRenderer.invoke('file:thumbnail', params),

  resolvePath: (params: {
    href: string;
    workingDir: string;
    refresh?: boolean;
  }): Promise<{
    status: 'unique' | 'multiple' | 'none';
    candidates: string[];
    kind?: 'file' | 'directory';
  }> => ipcRenderer.invoke('fs:resolve-path', params),

  resolvePathBatch: (params: {
    hrefs: string[];
    workingDir: string;
    revalidateNegative?: boolean;
  }): Promise<
    Record<
      string,
      { status: 'unique' | 'multiple' | 'none'; candidates: string[]; kind?: 'file' | 'directory' }
    >
  > => ipcRenderer.invoke('fs:resolve-path-batch', params),

  fsBrowse: {
    listDir: (
      path: string,
    ): Promise<{
      resolvedPath: string;
      entries: { name: string; kind: 'dir' | 'symlink'; path: string }[];
      parent: string | null;
    }> => ipcRenderer.invoke('fs:list-dir', { path }),
    statPath: (
      path: string,
    ): Promise<{
      kind: 'dir' | 'file' | 'missing';
      resolvedPath: string;
      mtimeMs?: number;
      birthtimeMs?: number;
      sizeBytes?: number;
    }> => ipcRenderer.invoke('fs:stat-path', { path }),
    mkdirP: (path: string): Promise<{ resolvedPath: string }> =>
      ipcRenderer.invoke('fs:mkdir-p', { path }),
  },

  getFilePath: (file: File): string => selectedAttachments?.remember(file) ?? webUtils.getPathForFile(file),

  readFileForAttachment: (params: {
    filePath: string;
    encoding: 'base64' | 'utf8';
    maxSize?: number;
  }): Promise<{
    success: boolean;
    error?: string;
    data?: string;
    size: number;
    truncated?: boolean;
  }> => ipcRenderer.invoke('read-file-for-attachment', params),

  readFileBytes: (params: {
    filePath: string;
    maxSize?: number;
  }): Promise<{ bytes: Uint8Array; size: number }> => ipcRenderer.invoke('read-file-bytes', params),

  readSpreadsheetPreview: (params: {
    filePath: string;
    sheetIndex?: number;
    maxRows?: number;
    maxColumns?: number;
  }): Promise<{
    sheetNames: string[];
    sheetIndex: number;
    sheetName: string;
    rows: string[][];
    totalRows: number;
    totalColumns: number;
    truncatedRows: boolean;
    truncatedColumns: boolean;
  }> => ipcRenderer.invoke('read-spreadsheet-preview', params),

  readDocxPreview: (params: {
    filePath: string;
  }): Promise<import('../shared/docxPreview').DocxPreviewData> =>
    ipcRenderer.invoke('read-docx-preview', params),

  peekFileHeader: (params: {
    filePath: string;
    bytes?: number;
  }): Promise<{
    success: boolean;
    error?: string;
    data?: string;
    actualBytes: number;
    totalSize: number;
  }> => ipcRenderer.invoke('peek-file-header', params),

  cacheImageFromPath: (params: {
    sessionId: string;
    sourcePath: string;
    originalName: string;
  }): Promise<{ url: string; filename: string }> =>
    selectedAttachments
      ? selectedAttachments.consume(params.sourcePath, params.originalName, params.sessionId)
        .then(input => ipcRenderer.invoke('image-cache:from-path', input))
      : ipcRenderer.invoke('image-cache:from-path', params),

  cacheImageFromBuffer: (params: {
    sessionId: string;
    buffer: Uint8Array;
    mimeType: string;
    suggestedName?: string;
  }): Promise<{ url: string; filename: string }> =>
    ipcRenderer.invoke('image-cache:from-buffer', params),

  readImagePreviewSize: (params: { url: string }): Promise<{ width: number; height: number }> =>
    ipcRenderer.invoke('image-cache:preview-size', params),
  readCachedImageAsBase64: (params: {
    url: string;
  }): Promise<{ base64: string; mimeType: string }> =>
    ipcRenderer.invoke('image-cache:read-base64', params),

  cleanupSessionImages: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke('image-cache:cleanup-session', sessionId),

  cleanupCachedImages: (urls: string[]): Promise<void> =>
    ipcRenderer.invoke('image-cache:cleanup-files', urls),

  worktreeRecycle: {
    list: (): Promise<WorktreeRecycleStatus[]> => ipcRenderer.invoke('worktree-recycle:list'),
    control: (input: WorktreeRecycleAction): Promise<void> =>
      ipcRenderer.invoke('worktree-recycle:control', input),
  },
  dialogueWorkspace: {
    open: (): Promise<{ success: boolean }> => ipcRenderer.invoke('dialogue-workspace:open'),
    get: (): Promise<DialogueWorkspaceSettingsState> =>
      ipcRenderer.invoke('dialogue-workspace:get'),
    choose: (): Promise<DialogueWorkspaceSettingsState> =>
      ipcRenderer.invoke('dialogue-workspace:choose'),
    reset: (): Promise<DialogueWorkspaceSettingsState> =>
      ipcRenderer.invoke('dialogue-workspace:reset'),
  },
  buddyWorkspace: {
    open: (): Promise<{ success: boolean }> => ipcRenderer.invoke('buddy-workspace:open'),
    get: (): Promise<BuddyWorkspaceSettingsState> =>
      ipcRenderer.invoke('buddy-workspace:get'),
    choose: (): Promise<BuddyWorkspaceSettingsState> =>
      ipcRenderer.invoke('buddy-workspace:choose'),
    reset: (): Promise<BuddyWorkspaceSettingsState> =>
      ipcRenderer.invoke('buddy-workspace:reset'),
  },
  engineRoot: {
    source: (kind: 'claude-code' | 'codex', action: 'get' | 'choose' | 'reset'): Promise<{ path: string; invalid: boolean }> =>
      ipcRenderer.invoke('engine-root:source', kind, action),
    managedCli: (
      kind: 'claude-code' | 'codex',
      action: 'get' | 'uninstall' | 'install' | 'wait-install',
    ): Promise<{
      disabled: boolean;
      lockedByEnv: boolean;
      installing?: boolean;
      cleanupIncomplete?: boolean;
      hasResidualFiles?: boolean;
    }> =>
      ipcRenderer.invoke('engine-root:managed-cli', kind, action),
    get: (): Promise<string> => ipcRenderer.invoke('engine-root:get'),
    choose: (): Promise<string> => ipcRenderer.invoke('engine-root:choose'),
    reset: (): Promise<string> => ipcRenderer.invoke('engine-root:reset'),
  },
  projectsRoot: {
    get: (): Promise<ProjectsRootState> => ipcRenderer.invoke('projects-root:get'),
    choose: (): Promise<ProjectsRootState> => ipcRenderer.invoke('projects-root:choose'),
    reset: (): Promise<ProjectsRootState> => ipcRenderer.invoke('projects-root:reset'),
  },
  taskExportDirectory: {
    get: (): Promise<TaskExportDirectoryState> => ipcRenderer.invoke('task-export-directory:get'),
    choose: (): Promise<TaskExportDirectoryState> => ipcRenderer.invoke('task-export-directory:choose'),
    reset: (): Promise<TaskExportDirectoryState> => ipcRenderer.invoke('task-export-directory:reset'),
  },
  createProjectFromTask: {
    prepare: (sessionId: string): Promise<PreparedProjectFromTask> =>
      ipcRenderer.invoke('create-project-from-task:prepare', sessionId),
    chooseParent: (): Promise<string | null> =>
      ipcRenderer.invoke('create-project-from-task:chooseParent'),
    create: (input: CreateProjectFromTaskInput): Promise<CreateProjectFromTaskResult> =>
      ipcRenderer.invoke('create-project-from-task:create', input),
  },

  composerDraft: {
    get: (sessionKey: string): Promise<import('@cindy/device-link').ComposerDraftGetResult> =>
      ipcRenderer.invoke('maker:composer-draft:get', sessionKey),
    list: (): Promise<import('@cindy/device-link').ComposerDraftListResult> =>
      ipcRenderer.invoke('maker:composer-draft:list'),
    mutate: (
      mutation: import('@cindy/device-link').ComposerDraftMutation,
      owner?: DataOwnerPushStamp,
    ): Promise<import('@cindy/device-link').ComposerDraftMutateResult> =>
      ipcRenderer.invoke('maker:composer-draft:mutate', mutation, owner),
    onChanged: (
      callback: (
        event: import('@cindy/device-link').ComposerDraftChangedEvent,
        ownerStamp?: import('../shared/dataOwnerPush').DataOwnerPushStamp,
      ) => void,
    ): (() => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: import('@cindy/device-link').ComposerDraftChangedEvent,
        ownerStamp?: import('../shared/dataOwnerPush').DataOwnerPushStamp,
      ) => callback(payload, ownerStamp);
      ipcRenderer.on('maker:composer-draft:changed', handler);
      return () => ipcRenderer.removeListener('maker:composer-draft:changed', handler);
    },
  },

  remoteOutbox: {
    list: (): Promise<import('../main/maker-host/remoteOutboxStoreCore').DesktopRemoteOutboxRecord[]> =>
      ipcRenderer.invoke('desktop:remote-outbox:list'),
    upsert: (
      record: import('../main/maker-host/remoteOutboxStoreCore').DesktopRemoteOutboxRecord,
    ): Promise<import('../main/maker-host/remoteOutboxStoreCore').DesktopRemoteOutboxRecord> =>
      ipcRenderer.invoke('desktop:remote-outbox:upsert', record),
    remove: (params: {
      sessionId: string;
      clientId: string;
      kind?: 'message' | 'creation';
    }): Promise<boolean> => ipcRenderer.invoke('desktop:remote-outbox:remove', params),
    removeSession: (sessionId: string): Promise<number> =>
      ipcRenderer.invoke('desktop:remote-outbox:remove-session', sessionId),
  },

  cindyMediaStorage: {
    reportDraftUrls: (urls: string[]): void => {
      ipcRenderer.send('cindy-media:report-draft-urls', urls);
    },

    openLegacyImagesDir: (): Promise<{ opened: boolean }> =>
      ipcRenderer.invoke('cindy-media:legacy-images-open-dir'),

    clearLegacyImagesDir: (): Promise<{ cleared: boolean }> =>
      ipcRenderer.invoke('cindy-media:legacy-images-clear'),

    openChatAttachmentsDir: (): Promise<{ opened: boolean }> =>
      ipcRenderer.invoke('cindy-media:chat-attachments-open-dir'),

    clearChatAttachmentsDir: (): Promise<{ cleared: boolean }> =>
      ipcRenderer.invoke('cindy-media:chat-attachments-clear'),

    stats: (): Promise<{
      success: boolean;
      error?: string;
      blobs: { totalCount: number; totalBytes: number; cacheCount: number; cacheBytes: number };
      remoteMedia?: { bytes: number; fileCount: number };
      legacy: { bytes: number; fileCount: number };
      fixedCaches: {
        legacyImages: { bytes: number; fileCount: number };
        chatAttachments: { bytes: number; fileCount: number };
      };
      deadDirs: Array<{
        name: string;
        exists: boolean;
        bytes: number;
        fileCount: number;
        newestMtimeMs: number;
        eligible: boolean;
      }>;
    }> => ipcRenderer.invoke('cindy-media:storage-stats'),

    scan: (params: {
      draftUrls: string[];
      scope?: 'remote-media';
    }): Promise<{
      success: boolean;
      error?: string;
      protectionComplete?: boolean;
      zeroRef: { count: number; bytes: number; hashes: string[]; protectedCount: number };
      cache: {
        totalBytes: number;
        count: number;
        limitBytes: number;
        excessBytes: number;
        evictable: Array<{ hash: string; ext: string; bytes: number }>;
      };
      tmpFileCount: number;
      deadDirs: Array<{
        name: string;
        exists: boolean;
        bytes: number;
        fileCount: number;
        newestMtimeMs: number;
        eligible: boolean;
      }>;
    }> => ipcRenderer.invoke('cindy-media:storage-scan', params),

    cleanup: (params: {
      draftUrls: string[];
      scope?: 'remote-media';
      zeroRefHashes: string[];
      evictCacheHashes: string[];
      deadDirNames: string[];
      cleanTmpFiles: boolean;
    }): Promise<{
      protectionComplete?: boolean;
      zeroRef: { deleted: number; freedBytes: number; skipped: number };
      cacheEvicted: { deleted: number; freedBytes: number; skipped: number };
      deadDirs: { removed: string[]; skipped: string[]; freedBytes: number };
      tmpFilesRemoved: number;
      tmpFilesSkipped?: number;
      freedBytes: number;
    }> => ipcRenderer.invoke('cindy-media:storage-cleanup', params),

    reconcile: (): Promise<{
      success: boolean;
      error?: string;
      orphanCount: number;
      orphanBytes: number;
      orphanScanIncomplete?: boolean;
      missingCount: number;
      strayCount: number;
      tmpFileCount: number;
      orphanSamples: string[];
      missingSamples: string[];
    }> => ipcRenderer.invoke('cindy-media:storage-reconcile'),
  },

  onUpdateStatus: fanOutUpdateStatus,
  onUpdateChannelSettings: fanOutUpdateChannelSettings,

  checkForUpdate: (): Promise<{
    result:
      'ready' | 'idle' | 'downloading' | 'manifest_failed' | 'download_failed' | 'manual_download';
  }> => ipcRenderer.invoke('update-check-now'),

  anyActivityBlockingRelaunch: (opts?: { silent?: boolean }): Promise<boolean> =>
    ipcRenderer.invoke('update-relaunch:blocking-activity', opts),

  describeRelaunchBlockingActivity: (): Promise<{
    busy: boolean;
    categories: Array<'companion' | 'conversation' | 'background-command' | 'scheduled-task' | 'generation' | 'subtask'>;
    companionNames: string[];
  }> => ipcRenderer.invoke('update-relaunch:blocking-summary'),

  relaunchToUpdate: (theme: 'light' | 'dark'): void => {
    ipcRenderer.send('update-relaunch', theme);
  },

  autoRelaunchToUpdate: (
    theme: 'light' | 'dark',
  ): Promise<{
    accepted: boolean;
    blockReason?: string;
  }> => ipcRenderer.invoke('update-relaunch-auto', theme),

  moveToApplicationsFolder: (): Promise<{ moved: boolean }> =>
    ipcRenderer.invoke('update-move-to-applications'),

  onFullscreenChange: fanOutFullscreenChange,
  getFullscreenState: (): Promise<boolean> => ipcRenderer.invoke('get-fullscreen-state'),
  toggleFullscreen: (): Promise<boolean> => ipcRenderer.invoke('toggle-fullscreen'),

  onWindowHiddenChange: fanOutWindowHiddenChange,
  onScreenLockedChange: createLatchedBooleanBridge(SCREEN_LOCKED_CHANGE_CHANNEL),
  ...(process.platform === 'darwin'
    ? { onWallpaperOcclusionChange: createWallpaperOcclusionBridge() }
    : {}),

  onWindowNavigationGesture: (
    callback: (event: WindowNavigationGestureEvent) => void,
  ): (() => void) =>
    fanOutWindowNavigationGesture((payload) => {
      const parsed = parseWindowNavigationGestureEvent(payload);
      if (parsed) callback(parsed);
    }),

  fetchReleaseNotes: (version: string): Promise<RawReleaseNotes | null> =>
    ipcRenderer.invoke('release-notes:fetch', version),

  fetchReleaseNotesIndex: (): Promise<string[] | null> =>
    ipcRenderer.invoke('release-notes:fetch-index'),

  prepareRemoteDesktop: (): Promise<void> => ipcRenderer.invoke(REMOTE_VIEWER.PREPARE),
  openRemoteDesktop: (target: { deviceId: string; name: string; handoff?: string }): Promise<void> =>
    ipcRenderer.invoke(REMOTE_VIEWER.OPEN, target),
  getActiveRemoteDesktopTargets: (): Promise<string[]> =>
    ipcRenderer.invoke(REMOTE_VIEWER.ACTIVE_TARGETS),
  onActiveRemoteDesktopTargetsChanged: (cb: (deviceIds: string[]) => void): (() => void) =>
    fanOutRemoteViewerActiveTargetsChanged((payload) => {
      const ids = Array.isArray(payload)
        ? payload.filter((id): id is string => typeof id === 'string')
        : [];
      cb(ids);
    }),
  openDeviceTerminal: (target: { deviceId: string; name: string }): Promise<void> =>
    ipcRenderer.invoke(DEVICE_TERMINAL.OPEN, target),
  remoteDesktop: {
    state: (checkWindowsSupport) => ipcRenderer.invoke(DESKTOP_LOCAL.STATE, checkWindowsSupport),
    onPermissionGuideChanged: (listener) => fanOutRemoteDesktopGuideChanged(() => listener()),
    permissions: () => ipcRenderer.invoke(DESKTOP_LOCAL.PERMISSIONS),
    openPermission: (permission) => ipcRenderer.invoke(DESKTOP_LOCAL.OPEN_PERMISSION, permission),
    dismissPermissionGuide: () => ipcRenderer.invoke(DESKTOP_LOCAL.DISMISS_GUIDE),
    enable: (enabled) => ipcRenderer.invoke(DESKTOP_LOCAL.ENABLE, enabled),
    windowsSupport: (enabled) => ipcRenderer.invoke(DESKTOP_LOCAL.WINDOWS_SUPPORT, enabled),
    stop: () => ipcRenderer.invoke(DESKTOP_LOCAL.STOP),
  } satisfies RemoteDesktopApi,
  aiVirtualDisplay: {
    status: () => ipcRenderer.invoke(AI_VIRTUAL_DISPLAY_LOCAL.STATUS),
    create: (options) => ipcRenderer.invoke(AI_VIRTUAL_DISPLAY_LOCAL.CREATE, options),
    destroy: () => ipcRenderer.invoke(AI_VIRTUAL_DISPLAY_LOCAL.DESTROY),
    routeWindow: (request) => ipcRenderer.invoke(AI_VIRTUAL_DISPLAY_LOCAL.ROUTE_WINDOW, request),
    onChanged: (listener) =>
      fanOutAiVirtualDisplayChanged((status) =>
        listener(status as import('@cindy/device-link').AiVirtualDisplayStatus),
      ),
  } satisfies AiVirtualDisplayApi,
  localNetwork: {
    status: (options) => ipcRenderer.invoke(LOCAL_NETWORK_LOCAL.STATUS, options),
    request: (options) => ipcRenderer.invoke(LOCAL_NETWORK_LOCAL.REQUEST, options),
    onChanged: (callback) => fanOutLocalNetworkChanged((data) => callback(data as LocalNetworkState)),
  } satisfies LocalNetworkApi,
  selfHostedRelay: {
    command: (command) => ipcRenderer.invoke(SELF_HOSTED_RELAY_IPC.COMMAND, command),
    onChanged: fanOutSelfHostedRelayChanged as SelfHostedRelayApi['onChanged'],
  } satisfies SelfHostedRelayApi,
  sharedTask: {
    host: (command: import('@cindy/device-link').SharedTaskHostCommand): Promise<unknown> =>
      ipcRenderer.invoke('maker:shared-task', command),
    account: (command: import('@cindy/device-link').SharedTaskAccountCommand): Promise<unknown> =>
      ipcRenderer.invoke('shared-task:account', command),
  },
  deviceShare: {
    list: () => ipcRenderer.invoke(deviceShareManagementChannel, { op: 'list' }),
    received: () => ipcRenderer.invoke(deviceShareManagementChannel, { op: 'received' }),
    create: policy => ipcRenderer.invoke(deviceShareManagementChannel, { op: 'create', policy }),
    join: invitation => ipcRenderer.invoke('device-share:manage', { op: 'join', invitation }),
    update: (shareId, policy) => ipcRenderer.invoke(deviceShareManagementChannel, { op: 'update', shareId, policy }),
    revoke: shareId => ipcRenderer.invoke(deviceShareManagementChannel, { op: 'revoke', shareId }),
    prepare: input => input.projectRoot !== undefined
      ? ipcRenderer.invoke('device-share:prepare-project', { ...input, op: 'prepare' })
      : ipcRenderer.invoke(deviceShareManagementChannel, { ...input, op: 'prepare' }),
  } satisfies import('../shared/deviceShare').DeviceShareApi,
  providerShare: {
    readReceivedNotes: (owner: import('../shared/dataOwnerPush').DataOwnerPushStamp): Promise<Record<string, string>> =>
      ipcRenderer.invoke(PROVIDER_SHARE_IPC.READ_NOTES, owner),
    setReceivedNote: (owner: import('../shared/dataOwnerPush').DataOwnerPushStamp, shareId: string, note: string): Promise<void> =>
      ipcRenderer.invoke(PROVIDER_SHARE_IPC.SET_NOTE, owner, shareId, note),
    onReceivedNotesChanged: createIpcFanOut(PROVIDER_SHARE_IPC.NOTES_CHANGED),
    exportRoster: (providerId: string, owner: import('../shared/dataOwnerPush').DataOwnerPushStamp): Promise<void> =>
      ipcRenderer.invoke(PROVIDER_SHARE_IPC.EXPORT_ROSTER, providerId, owner),
    command: (command: ProviderShareCommand): Promise<unknown> =>
      ipcRenderer.invoke(PROVIDER_SHARE_IPC.COMMAND, command),
    onOwnedChanged: fanOutProviderShareOwnedChanged,
    onReceivedChanged: fanOutProviderShareReceivedChanged,
    onRequested: fanOutProviderShareRequested,
    onSettled: fanOutProviderShareSettled,
    onOpenJoin: fanOutProviderShareOpenJoin,
    onOpenManage: fanOutProviderShareOpenManage,
    onReshareRequested: fanOutProviderShareReshareRequested,
  },
  subscriptionAccounts: {
    onChanged: fanOutSubscriptionAccountsChanged,
    existingLogins: (request: import('../shared/subscriptionAccounts').ExistingLoginRequest): Promise<import('../shared/subscriptionAccounts').ExistingLoginResult> =>
      ipcRenderer.invoke('maker:subscription-accounts', request),
    command: (command: import('../shared/subscriptionAccounts').SubscriptionAccountCommand): Promise<import('../shared/subscriptionAccounts').SubscriptionPoolView> =>
      ipcRenderer.invoke('maker:subscription-accounts', command),
    sessionAccount: (query: import('../shared/subscriptionAccounts').SubscriptionSessionAccountQuery): Promise<unknown> =>
      ipcRenderer.invoke('maker:subscription-accounts', query),
  },
  providerGroup: {
    command: (command: ProviderGroupCommand): Promise<unknown> =>
      ipcRenderer.invoke(PROVIDER_GROUP_IPC.COMMAND, command),
    onChanged: fanOutProviderGroupChanged,
  },
  deviceLink: {
    openWebPage: (target: import('../shared/remoteWebPage').RemoteWebPageTarget): Promise<import('../shared/remoteWebPage').RemoteWebPage> =>
      ipcRenderer.invoke('device-link:web-page:open', target),
    cloudComputerEntry: (): Promise<unknown> => ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_ENTRY),
    cloudComputerList: (): Promise<import('../shared/cloudComputer').CloudComputerListResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_LIST),
    cloudComputerRestoredModel: (previous: string): Promise<{ deviceId: string | null }> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_RESTORED_MODEL, previous),
    cloudComputerPower: (
      request: import('../shared/cloudComputer').CloudComputerPowerRequest,
    ): Promise<import('../shared/cloudComputer').CloudComputerPowerResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_POWER, request),
    cloudComputerReconnect: (
      computerId: string,
    ): Promise<import('../shared/cloudComputer').CloudComputerReconnectResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_RECONNECT, { computerId }),
    cloudComputerHostUpdateStatus: (
      computerId: string,
    ): Promise<import('../shared/cloudComputer').CloudHostUpdateStatusResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_HOST_UPDATE_STATUS, { computerId }),
    cloudComputerHostUpdate: (
      request: import('../shared/cloudComputer').CloudHostUpdateRequest,
    ): Promise<import('../shared/cloudComputer').CloudHostUpdateResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_HOST_UPDATE, request),
    confirmSkillMutation: (deviceId: string, operationId: string): Promise<import('../shared/remoteSkills').RemoteSkillReceipt> => ipcRenderer.invoke('device-link:confirm-skill-mutation', { deviceId, operationId }),
    pickPluginPackage: (deviceId: string): Promise<{ attachment: string } | null> => ipcRenderer.invoke('device-link:pick-plugin-package', deviceId),
    taskMigration: createTaskMigrationBridge(ipcRenderer),
    getState: (): Promise<KeepAwakeState & {
      remoteControlEnabled: boolean;
      remoteTerminalEnabled?: boolean;
      remotePowerControlEnabled?: boolean;
      linkStatus: 'stopped' | 'connecting' | 'online';
      directDataDeviceIds?: string[];
      connectionIssue: {
        kind: 'auth-failed' | 'device-removed' | 'replaced' | 'too-many-connections' | 'version-mismatch' | 'unstable' | 'agent-net-relay-down';
        closeCode?: number;
        detail?: string;
        at: number;
      } | null;
      standby: boolean;
      controlledBy: Array<{ deviceId: string; name: string; activity?: 'viewing' | 'executing' }>;
      revokedControllers: string[];
      disabledControlDeviceIds: string[];
      revokedByRemoteDeviceIds?: string[];
      unresponsiveDeviceIds: string[];
      untrustedTransportDeviceIds?: string[];
    }> => ipcRenderer.invoke('device-link:get-state'),
    confirmMemberSettings: (id: string): Promise<{ pending: boolean }> => ipcRenderer.invoke('device-link:set-enabled', 'confirm-published', id),
    setEnabled: (enabled: boolean): Promise<{ remoteControlEnabled: boolean; pending?: true; confirmationId?: string }> =>
      ipcRenderer.invoke('device-link:set-enabled', enabled),
    setRemoteTerminalEnabled: (enabled: boolean): Promise<{ remoteTerminalEnabled: boolean }> =>
      ipcRenderer.invoke('device-link:set-remote-terminal-enabled', enabled),
    setKeepAwake: (enabled: boolean, source?: KeepAwakePowerSource): Promise<Partial<KeepAwakeState>> =>
      ipcRenderer.invoke('device-link:set-keep-awake', enabled, source),
    setRemotePowerControlEnabled: (
      enabled: boolean,
    ): Promise<{ remotePowerControlEnabled: boolean }> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.WOL_SET_REMOTE_POWER_ENABLED, enabled),
    getWolStatus: (): Promise<import('../shared/deviceLinkIpc').DeviceLinkWolStatusSnapshot> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.WOL_GET_STATUS),
    wakeDevice: (
      targetDeviceId: string,
      preferredProxyDeviceId?: string,
    ): Promise<import('../shared/deviceLinkIpc').DeviceLinkWolWakeResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.WOL_WAKE_DEVICE, { targetDeviceId, preferredProxyDeviceId }),
    remotePowerDevice: (
      targetDeviceId: string,
      action: import('../shared/deviceLinkIpc').DeviceLinkWolPowerAction,
    ): Promise<import('../shared/deviceLinkIpc').DeviceLinkWolPowerResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.WOL_REMOTE_POWER_DEVICE, { targetDeviceId, action }),
    setWolTrustedProxy: (
      deviceId: string,
      trusted: boolean,
    ): Promise<{ deviceId: string; trusted: boolean; trustedProxyDeviceIds: string[] }> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.WOL_SET_TRUSTED_PROXY, { deviceId, trusted }),
    setDeviceControlEnabled: (
      deviceId: string,
      enabled: boolean,
    ): Promise<{ deviceId: string; enabled: boolean; disabledControlDeviceIds: string[] }> =>
      ipcRenderer.invoke('device-link:set-device-control-enabled', { deviceId, enabled }),
    getPeerLinks: (): Promise<DeviceLinkPeerLinksSnapshot> => ipcRenderer.invoke('device-link:get-peer-links'),
    setPeerPathPreference: (
      deviceId: string,
      preference: 'auto' | 'direct' | 'relay',
    ): Promise<{ deviceId: string; preference: 'auto' | 'direct' | 'relay' }> =>
      ipcRenderer.invoke('device-link:set-peer-path-preference', { deviceId, preference }),
    onPeerLinksChanged: fanOutDeviceLinkPeerLinksChanged,
    listDevices: (): Promise<{
      devices: Array<{
        deviceId: string;
        name: string;
        selfName?: string | null;
        deviceInfo?: {
          cpuLabel?: string;
          memoryGb?: number;
          osVersion?: string;
          modelLabel?: string;
        } | null;
        platform: string | null;
        appVersion: string | null;
        lastSeenAt: string | null;
        online: boolean;
        busy: boolean;
        remoteControlEnabled: boolean;
        controlEnabled: boolean;
        isSelf: boolean;
      }>;
      stale?: boolean;
      partial?: boolean;
      accountDirectory?: true;
      rejoinHints?: import('../shared/deviceLinkIpc').DeviceRejoinHints;
      displayBudget?: { remainingMs: number };
      retryAtMs?: number;
    }> => ipcRenderer.invoke('device-link:list-devices'),
    renameDevice: (
      deviceId: string,
      name: string | null,
    ): Promise<{ deviceId: string; name: string; manualName?: string | null }> =>
      ipcRenderer.invoke('device-link:rename-device', { deviceId, name }),
    deleteDevice: (deviceId: string): Promise<{ deviceId: string; deleted: boolean }> =>
      ipcRenderer.invoke('device-link:delete-device', { deviceId }),
    rejoin: (): Promise<{ agentNet: 'rejoined' | 'skipped' | 'failed' | 'requires-approval' }> => ipcRenderer.invoke('device-link:rejoin'),
    replaceDeviceIdentity: (): Promise<{ restarting: true }> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.REPLACE_DEVICE_IDENTITY),
    openLink: remoteReads.openLink,
    closeLink: remoteReads.closeLink,
    invoke: remoteReads.invoke,
    subscribe: (deviceId: string, topics: string[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke('device-link:topic-subscribe', { deviceId, topics }),
    unsubscribe: (deviceId: string, topics: string[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke('device-link:topic-unsubscribe', { deviceId, topics }),
    disconnectAll: (): Promise<{ ok: true }> => ipcRenderer.invoke('device-link:disconnect-all'),
    disconnectController: (deviceId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('device-link:disconnect-all', { deviceId }),
    revoke: (deviceId: string): Promise<{ ok: true } | { ok: false; pending: true; confirmationId: string }> =>
      ipcRenderer.invoke('device-link:revoke', { deviceId }),
    restore: (deviceId: string): Promise<{ ok: true } | { ok: false; pending: true; confirmationId: string }> =>
      ipcRenderer.invoke('device-link:restore', { deviceId }),
    onPresenceChanged: fanOutDeviceLinkPresenceChanged,
    onStatusChanged: fanOutDeviceLinkStatusChanged,
    onDeviceDirectoryInvalidated: fanOutDeviceLinkDeviceDirectoryInvalidated,
    onConnectionIssue: fanOutDeviceLinkConnectionIssue,
    onRemotePush: fanOutDeviceLinkRemotePush,
    onControlledState: fanOutDeviceLinkControlledState,
    onAccessRevoked: fanOutDeviceLinkAccessRevoked,
    onControlTargetChanged: fanOutDeviceLinkControlTargetChanged,
    onKeepAwakeChanged: fanOutDeviceLinkKeepAwakeChanged,
    onRemotePowerControlChanged: fanOutDeviceLinkRemotePowerControlChanged,
    onControlEnabledChanged: fanOutDeviceLinkControlEnabledChanged,
    onRemoteControlConsentRequest: remoteControlConsentSubscriptions.onRequest,
    onRemoteControlConsentDismissed: remoteControlConsentSubscriptions.onDismissed,
    answerRemoteControlConsent: (requestId: string, confirmed: boolean): Promise<boolean> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.REMOTE_CONTROL_CONSENT_ANSWER, requestId, confirmed),
    requestRemoteControlConsent: (
      deviceId: string,
      purpose: string,
    ): Promise<import('../shared/deviceLinkIpc').RemoteControlConsentResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.REQUEST_REMOTE_CONTROL_CONSENT, deviceId, purpose),
    onRemoteTerminalEnabledChanged: fanOutDeviceLinkRemoteTerminalEnabledChanged,
    onOwnershipChanged: fanOutDeviceLinkOwnershipChanged,
    onIdentityConflict: fanOutDeviceLinkIdentityConflict,
    onResponsivenessChanged: fanOutDeviceLinkResponsivenessChanged,
    onUntrustedTransportChanged: fanOutDeviceLinkUntrustedTransportChanged,
    onPeerLinkReset: fanOutDeviceLinkPeerLinkReset,
    onPeerLinkReopened: fanOutDeviceLinkPeerLinkReopened,
    onSharedTaskHostSession: fanOutDeviceLinkSharedTaskHostSession,
    mirrorCache: {
      getMessages: (
        deviceId: string,
        sessionId: string,
      ): Promise<{
        messages: Record<string, unknown>[];
        historyView?: string;
        invalidation?: number;
        ownerToken?: string;
        accountCounter?: number;
      }> => ipcRenderer.invoke('device-link:mirror-cache:messages:get', { deviceId, sessionId }),
      putMessages: (
        deviceId: string,
        sessionId: string,
        messages: readonly Record<string, unknown>[],
        expectedInvalidation?: number,
        expectedOwnerToken?: string,
        expectedAccountCounter?: number,
        historyView?: string,
        mergeListMessage?: boolean,
      ): Promise<{ ok: true; invalidation?: number }> =>
        ipcRenderer.invoke('device-link:mirror-cache:messages:put', {
          deviceId,
          sessionId,
          messages,
          expectedInvalidation,
          expectedOwnerToken,
          expectedAccountCounter,
          historyView,
          mergeListMessage,
        }),
      getSessionList: (): Promise<{
        devices: Array<{
          deviceId: string;
          deviceName: string;
          projectAliases?: import('@cindy/maker-shared/project-alias-sync').CachedProjectAliases;
          sessions: Record<string, unknown>[];
        }>;
        ownerToken?: string;
        accountCounter?: number;
      }> => ipcRenderer.invoke('device-link:mirror-cache:session-list:get'),
      putSessionList: (
        devices: ReadonlyArray<{
          deviceId: string;
          deviceName: string;
          projectAliases?: import('@cindy/maker-shared/project-alias-sync').CachedProjectAliases;
          sessions: readonly Record<string, unknown>[];
        }>,
        expectedOwnerToken?: string,
        expectedAccountCounter?: number,
      ): Promise<{ ok: true }> =>
        ipcRenderer.invoke('device-link:mirror-cache:session-list:put', {
          devices,
          expectedOwnerToken,
          expectedAccountCounter,
        }),
      clear: (deviceId: string): Promise<{ ok: true }> =>
        ipcRenderer.invoke('device-link:mirror-cache:clear', { deviceId }),
      getPluginIcons: (deviceId: string): Promise<{ refs: string[]; icons: Record<string, string> }> =>
        ipcRenderer.invoke('device-link:mirror-cache:plugin-icons:get', { deviceId }),
      putPluginIcons: (
        deviceId: string,
        refs: readonly string[],
        icons: Readonly<Record<string, string>>,
      ): Promise<{ ok: true }> =>
        ipcRenderer.invoke('device-link:mirror-cache:plugin-icons:put', { deviceId, refs, icons }),
    },
    offlineInboxIntents: {
      list: (): Promise<import('@cindy/maker-shared/offline-inbox-intent').OfflineInboxIntent[]> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_LIST),
      upsert: (
        intent: import('@cindy/maker-shared/offline-inbox-intent').OfflineInboxIntent,
      ): Promise<import('@cindy/maker-shared/offline-inbox-intent').OfflineInboxIntent[]> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_UPSERT, { intent }),
      remove: (
        deviceId: string,
        sessionId: string,
      ): Promise<import('@cindy/maker-shared/offline-inbox-intent').OfflineInboxIntent[]> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_REMOVE, { deviceId, sessionId }),
      clearDevice: (
        deviceId: string,
      ): Promise<import('@cindy/maker-shared/offline-inbox-intent').OfflineInboxIntent[]> =>
        ipcRenderer.invoke(DEVICE_LINK_INVOKE.OFFLINE_INBOX_INTENTS_CLEAR_DEVICE, { deviceId }),
      onChanged: (
        callback: (payload: {
          intents: import('@cindy/maker-shared/offline-inbox-intent').OfflineInboxIntent[];
        }) => void,
      ): (() => void) =>
        fanOutDeviceLinkOfflineInboxIntentsChanged((data) =>
          callback(
            data as {
              intents: import('@cindy/maker-shared/offline-inbox-intent').OfflineInboxIntent[];
            },
          ),
        ),
    },
  },

  remoteSsh: {
    list: (): Promise<{
      hosts: Array<{
        config: {
          id: string;
          hostname: string;
          port: number;
          user: string;
          authMethod: 'agent' | 'key';
          identityFileConfigured: boolean;
          identityFileName?: string;
          source: 'ssh-config' | 'manual';
          managedByCindy: boolean;
          managedAliasConflict?: boolean;
          displayName?: string;
        };
        status:
          'disconnected' | 'connecting' | 'authenticating' | 'ready' | 'reconnecting' | 'failed';
        lastError?: string;
        statusChangedAt: number;
        autoConnect: boolean;
        agentProxy: SshHostAgentProxyPref | null;
        agentProxyTunnel: AgentProxyTunnelState | null;
      }>;
      warningCount?: number;
      diagnostic?: { kind: 'io' | 'syntax' | 'limit' } | null;
    }> => ipcRenderer.invoke('maker:remote-ssh:list'),
    reloadConfig: (): Promise<{
      hosts: unknown[];
      warningCount?: number;
      diagnostic?: { kind: 'io' | 'syntax' | 'limit' } | null;
    }> => ipcRenderer.invoke('maker:remote-ssh:reload-config'),
    add: (host: {
      id: string;
      displayName?: string;
      hostname: string;
      port?: number;
      user: string;
      authMethod?: 'agent' | 'key';
      identityFile?: string;
      agentProxy?: SshHostAgentProxyPref | null;
    }): Promise<{ host: unknown }> => ipcRenderer.invoke('maker:remote-ssh:add', host),
    update: (host: {
      id: string;
      displayName?: string;
      hostname: string;
      port?: number;
      user: string;
      authMethod?: 'agent' | 'key';
      identityFile?: string;
      identityFileUnchanged?: boolean;
      agentProxy?: SshHostAgentProxyPref | null;
    }): Promise<{ host: unknown }> => ipcRenderer.invoke('maker:remote-ssh:update', host),
    remove: (id: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:remote-ssh:remove', { id }),
    reviewHostKey: (id: string): Promise<{ updated: boolean }> =>
      ipcRenderer.invoke('maker:remote-ssh:review-host-key', { id }),
    connect: (id: string): Promise<{ host: unknown }> =>
      ipcRenderer.invoke('maker:remote-ssh:connect', { id }),
    disconnect: (id: string): Promise<{ host: unknown }> =>
      ipcRenderer.invoke('maker:remote-ssh:disconnect', { id }),
    onStatusChanged: fanOutRemoteSshStatus,
    onHostsChanged: fanOutRemoteSshHosts,

    probeAgent: (
      id: string,
      agentKind: 'claude-code' | 'codex',
    ): Promise<{
      probe: {
        agentKind: 'claude-code' | 'codex';
        nodeReady: boolean;
        nodeVersion: string | null;
        installed: boolean;
        installedVersion: string | null;
        installDir: string;
        binaryPath: string | null;
        error: string | null;
      };
    }> => ipcRenderer.invoke('maker:remote-ssh:probe-agent', { id, agentKind }),

    installAgent: (
      id: string,
      agentKind: 'claude-code' | 'codex',
    ): Promise<{
      result: {
        agentKind: 'claude-code' | 'codex';
        ready: boolean;
        installed: boolean;
        installedVersion: string | null;
        nodeVersion: string | null;
        installDir: string;
        binaryPath: string | null;
        error: string | null;
      };
    }> => ipcRenderer.invoke('maker:remote-ssh:install-agent', { id, agentKind }),

    uninstallAgent: (id: string, agentKind: 'claude-code' | 'codex'): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:remote-ssh:uninstall-agent', { id, agentKind }),

    runAgentOneShot: (
      id: string,
      agentKind: 'claude-code' | 'codex',
      prompt: string,
    ): Promise<{
      result: {
        stdout: string;
        stderr: string;
        exitCode: number | null;
        signal: string | null;
        durationMs: number;
      };
    }> => ipcRenderer.invoke('maker:remote-ssh:run-agent-one-shot', { id, agentKind, prompt }),

    statRemotePath: (
      id: string,
      path: string,
      intent?: 'select-project',
    ): Promise<{
      kind: 'dir' | 'file' | 'missing';
      resolvedPath: string;
    }> => ipcRenderer.invoke('maker:remote-ssh:stat-remote-path',
      intent === 'select-project' && process.argv.includes(HOST_CLIENT_MODE_ARGUMENT) ? { id, path, intent } : { id, path }),

    mkdirPRemote: (
      id: string,
      path: string,
    ): Promise<{
      resolvedPath: string;
    }> => ipcRenderer.invoke('maker:remote-ssh:mkdir-p-remote', { id, path }),

    setAutoConnect: (
      id: string,
      autoConnect: boolean,
    ): Promise<{ ok: true; autoConnect: boolean }> =>
      ipcRenderer.invoke('maker:remote-ssh:set-auto-connect', { id, autoConnect }),
    hasAnyAutoConnectHost: (): Promise<{ hasAny: boolean }> =>
      ipcRenderer.invoke('maker:remote-ssh:has-any-auto-connect-host'),
    listRemoteDir: (
      id: string,
      path: string,
    ): Promise<{
      resolvedPath: string;
      entries: Array<{ name: string; kind: 'dir' | 'symlink' }>;
    }> => ipcRenderer.invoke('maker:remote-ssh:list-remote-dir', { id, path }),

    onInstallProgress: fanOutRemoteSshInstallProgress,
    onSilentInstallStatus: fanOutRemoteSshSilentInstallStatus,
    onCcMgrUpgradeAvailable: fanOutRemoteSshCcMgrUpgradeAvailable,

    ccMgrForceUpgrade: (
      hostId: string,
      sessionId?: string,
      agent: 'cc' | 'pi' = 'cc',
    ): Promise<{ ok: true; daemonReady: boolean }> =>
      ipcRenderer.invoke('maker:remote-ssh:cc-mgr-force-upgrade', { hostId, sessionId, agent }),
    ccMgrListPendingUpgrades: (): Promise<{
      pending: Array<{
        hostId: string;
        currentVersion: string;
        availableVersion: string;
        agent: 'cc' | 'pi';
      }>;
    }> => ipcRenderer.invoke('maker:remote-ssh:cc-mgr-list-pending-upgrades'),
    ccMgrDismissPendingUpgrade: (
      hostId: string,
      agent: 'cc' | 'pi' = 'cc',
    ): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:remote-ssh:cc-mgr-dismiss-pending-upgrade', { hostId, agent }),

    listCodexModels: (id: string): Promise<import('@cindy/model-providers').ProviderView[]> =>
      ipcRenderer.invoke('maker:remote-ssh:list-codex-models', { id }),
    checkCodexAuth: (
      id: string,
    ): Promise<{
      localExists: boolean;
      remoteExists: boolean;
      remoteMtime: string | null;
    }> => ipcRenderer.invoke('maker:remote-ssh:check-codex-auth', { id }),
    syncCodexAuth: (
      id: string,
    ): Promise<{
      ok: true;
      daemonRestart: { ok: true; deferred?: true } | { ok: false; reason: 'pkill_failed'; detail?: string };
    }> => ipcRenderer.invoke('maker:remote-ssh:sync-codex-auth', { id }),

    listLocalKeys: (): Promise<{
      keys: Array<{
        privateKeyPath: string;
        pubkeyPath: string;
        type: string;
        comment: string;
        fingerprintSha256: string | null;
        inAgent: boolean;
        mtimeIso: string | null;
      }>;
    }> => ipcRenderer.invoke('maker:remote-ssh:list-local-keys'),
    generateKey: (params?: {
      name?: string;
      comment?: string;
      passphrase?: string;
    }): Promise<{
      result: {
        privateKeyPath: string;
        pubkeyPath: string;
        pubkeyContent: string;
        fingerprintSha256: string | null;
      };
      agentLoaded: boolean;
      agentErrorHint: string | null;
      agentFailureReason: 'agent_unavailable' | 'bad_passphrase' | 'no_such_file' | 'other' | null;
    }> => ipcRenderer.invoke('maker:remote-ssh:generate-key', params ?? {}),
    addKeyToAgent: (params: {
      privateKeyPath: string;
      passphrase?: string;
    }): Promise<{
      result: {
        success: boolean;
        failureReason: 'agent_unavailable' | 'bad_passphrase' | 'no_such_file' | 'other' | null;
        errorHint: string | null;
        stderr: string;
      };
    }> => ipcRenderer.invoke('maker:remote-ssh:add-key-to-agent', params),
    readPubkey: (pubkeyPath: string): Promise<{ content: string }> =>
      ipcRenderer.invoke('maker:remote-ssh:read-pubkey', { pubkeyPath }),
    buildInstallCmd: (
      id: string,
      pubkeyPath: string,
    ): Promise<{
      command: string;
      platform: NodeJS.Platform;
    }> => ipcRenderer.invoke('maker:remote-ssh:build-install-cmd', { id, pubkeyPath }),
    buildInstallCmdInline: (params: {
      user: string;
      hostname: string;
      port?: number;
      pubkeyPath: string;
    }): Promise<{
      command: string;
      platform: NodeJS.Platform;
    }> => ipcRenderer.invoke('maker:remote-ssh:build-install-cmd-inline', params),
  },

  worktreeCreate: (req: {
    sessionId: string;
    baseRepo: string;
    name: string;
    sourceBranch: string;
    sparseProfile?: string;
  }): Promise<unknown> => ipcRenderer.invoke('worktree:create', req),
  worktreeDetectCwd: (req: { cwd: string }): Promise<unknown> =>
    ipcRenderer.invoke('worktree:detect-cwd', req),
  worktreeRepositoryTrust: (req: import('../shared/repositoryTrust').RepositoryTrustRequest): Promise<import('../shared/repositoryTrust').RepositoryTrustReply> =>
    ipcRenderer.invoke('worktree:repository-trust', req),
  worktreeGetForSession: (sessionId: string): Promise<unknown> =>
    ipcRenderer.invoke('worktree:get-for-session', sessionId),
  worktreeListAll: (): Promise<unknown> => ipcRenderer.invoke('worktree:list-all'),
  worktreeReveal: (req: { path: string }): Promise<unknown> =>
    ipcRenderer.invoke('worktree:reveal', req),
  worktreeSuggestName: (req: { baseRepo: string }): Promise<unknown> =>
    ipcRenderer.invoke('worktree:suggest-name', req),
  worktreeGenerateName: (req: { taskText: string }): Promise<unknown> =>
    ipcRenderer.invoke('worktree:generate-name', req),
  worktreeCheckout: (req: import('../shared/worktreeCheckout').CheckoutRequest): Promise<import('../shared/worktreeCheckout').CheckoutReply> => ipcRenderer.invoke('worktree:checkout', req),
  worktreeBranchSyncStatus: (req: import('../shared/worktreeBranchSync').BranchSyncRequest): Promise<import('../shared/worktreeBranchSync').BranchSyncStatus> => ipcRenderer.invoke('worktree:branch-sync-status', req),
  worktreeSyncBranch: (req: import('../shared/worktreeBranchSync').BranchSyncRequest): Promise<import('../shared/worktreeBranchSync').BranchSyncReply> => ipcRenderer.invoke('worktree:sync-branch', req),
  worktreeWorkspaceClutterSummary: (req: import('../shared/worktreeWorkspaceClutter').WorkspaceClutterRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorkspaceClutterSummary> => ipcRenderer.invoke('worktree:workspace-clutter-summary', req),
  worktreeWorkspaceClutterSummaryV2: (req: import('../shared/worktreeWorkspaceClutter').WorkspaceClutterRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorkspaceClutterSummary> => ipcRenderer.invoke('worktree:workspace-clutter-summary:v2', req),
  worktreeWorkspaceClutterSummaryV3: (req: import('../shared/worktreeWorkspaceClutter').WorkspaceClutterRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorkspaceClutterSummary> => ipcRenderer.invoke('worktree:workspace-clutter-summary:v3', req),
  worktreeCleanupCandidates: (req: import('../shared/worktreeWorkspaceClutter').WorktreeCleanupCandidatesRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeCleanupCandidatesResponse> => ipcRenderer.invoke('worktree:cleanup-candidates', req),
  worktreeCleanupCandidatesV2: (req: import('../shared/worktreeWorkspaceClutter').WorktreeCleanupCandidatesRequest & { refreshSizes?: boolean; sizesStale?: boolean; cacheOnly?: boolean }): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeCleanupCandidatesResponse> => ipcRenderer.invoke('worktree:cleanup-candidates:v2', req),
  worktreeCleanupCandidatesV3: (req: import('../shared/worktreeWorkspaceClutter').WorktreeCleanupCandidatesRequest & { refreshSizes?: boolean; sizesStale?: boolean; cacheOnly?: boolean; viewId?: string } & import('../shared/worktreeWorkspaceClutter').WorktreeStoragePageRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeCleanupCandidatesResponse> => ipcRenderer.invoke('worktree:cleanup-candidates:v3', req),
  worktreeOpenMultiboxUi: (req: import('../shared/worktreeWorkspaceClutter').WorktreeOpenMultiboxUiRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeOpenMultiboxUiResult> => ipcRenderer.invoke('worktree:open-multibox-ui', req),
  worktreeCandidateSize: (request: import('../shared/worktreeWorkspaceClutter').WorktreeCandidateSizeRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeCandidateSize | null> => ipcRenderer.invoke('worktree:candidate-size:v1', request),
  worktreeCurrentSizeV2: (request: { sessionId: string; viewId: string; cancel?: boolean }): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeCandidateSize | null> => ipcRenderer.invoke('worktree:current-size:v2', request),
  worktreeCurrentSize: (request: { sessionId: string; viewId: string; cancel?: boolean }): Promise<{ bytes: number; measuredAt: number } | null> => ipcRenderer.invoke('worktree:current-size:v1', request),
  worktreeUnmergedStatus: (request: import('../shared/worktreeUnmerged').WorktreeUnmergedStatusRequest): Promise<import('../shared/worktreeUnmerged').WorktreeUnmergedStatusResponse> => ipcRenderer.invoke('worktree:unmerged-status:v1', request),
  worktreeCleanupIdle: (req: import('../shared/worktreeWorkspaceClutter').WorktreeDirectCleanupRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeDirectCleanupResult> => ipcRenderer.invoke('worktree:cleanup-idle', req),
  worktreeGetAutoCleanupPolicy: (): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeAutoCleanupPolicy> => ipcRenderer.invoke('worktree:get-auto-cleanup-policy'),
  worktreeSetAutoCleanupPolicy: (patch: import('../shared/worktreeWorkspaceClutter').WorktreeAutoCleanupPolicyPatch): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeAutoCleanupPolicy> => ipcRenderer.invoke('worktree:set-auto-cleanup-policy', patch),
  worktreeStorageOverview: (): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeStorageOverviewResponse> => ipcRenderer.invoke('worktree:storage-overview'),
  worktreeStorageOverviewV2: (refreshSizes: boolean, cacheOnly?: boolean): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeStorageOverviewResponse> => ipcRenderer.invoke('worktree:storage-overview:v2', refreshSizes, ...(cacheOnly === true ? [true] : [])),
  worktreeStorageOverviewV3: (refreshSizes: boolean, cacheOnly?: boolean, viewId?: string, baseRepo?: string, page?: import('../shared/worktreeWorkspaceClutter').WorktreeStoragePageRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeStorageOverviewResponse> => ipcRenderer.invoke('worktree:storage-overview:v3', refreshSizes, ...(viewId ? [cacheOnly === true, viewId, ...(page ? [baseRepo ?? null, page] : baseRepo ? [baseRepo] : [])] : cacheOnly === true ? [true] : [])),
  worktreeDependencyStatus: (sessionId: string): Promise<import('../shared/worktreeDependencies').WorktreeDependencyStatus> =>
    ipcRenderer.invoke('worktree:dependencies:status', sessionId),
  worktreeDependencyControl: (req: import('../shared/worktreeDependencies').WorktreeDependencyControl): Promise<import('../shared/worktreeDependencies').WorktreeDependencyStatus> =>
    ipcRenderer.invoke('worktree:dependencies:control', req),
  worktreeListBranches: (req: { baseRepo: string }): Promise<unknown> =>
    ipcRenderer.invoke('worktree:list-branches', req),
  worktreeListSparseProfiles: (req: {
    baseRepo: string;
  }): Promise<import('../shared/worktreeSparseProfile').ListSparseProfilesResp> =>
    ipcRenderer.invoke('worktree:list-sparse-profiles', req),
  worktreeBaseStatus: (
    sessionId: string,
  ): Promise<import('../shared/worktreeBaseRefresh').WorktreeBaseStatus> =>
    ipcRenderer.invoke('worktree:base-status', sessionId),
  worktreeRefreshBase: (
    sessionId: string,
  ): Promise<import('../shared/worktreeBaseRefresh').WorktreeBaseRefreshResult> =>
    ipcRenderer.invoke('worktree:refresh-base', sessionId),
  worktreeRemovalPreview: (sessionId: string): Promise<import('../shared/worktreeRecycle').WorktreeRemovalPreview> =>
    ipcRenderer.invoke('worktree:removal-preview', sessionId),
  worktreeRestoreStatus: (sessionId: string): Promise<unknown> =>
    ipcRenderer.invoke('worktree:restore-status', sessionId),
  worktreeRestoreForSession: (
    sessionId: string,
  ): Promise<{ ok: boolean; snapshotApplied?: boolean; message?: string }> =>
    ipcRenderer.invoke('worktree:restore-for-session', sessionId),
  onWorktreeChanged: fanOutWorktreeChanged,
  worktreeListProvisioning: (): Promise<import('../shared/worktreeProvisioning').WorktreeProvisioningSnapshot[]> =>
    ipcRenderer.invoke('worktree:provisioning:list'),
  worktreeRetryProvisioning: (
    sessionId: string,
  ): Promise<{
    ok: boolean;
    snapshot?: import('../shared/worktreeProvisioning').WorktreeProvisioningSnapshot;
    errorCode?: string;
    message?: string;
  }> => ipcRenderer.invoke('worktree:provisioning:retry', sessionId),
  onWorktreeProvisioningChanged: fanOutWorktreeProvisioningChanged,
  onWorktreeCreateProgress: fanOutWorktreeCreateProgress,

  hookControl: {
    get: (): Promise<{ hook: unknown }> => ipcRenderer.invoke('maker:hook-control:get'),
    setEnabled: (enabled: boolean): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-enabled', { enabled }),
    setLifecycleAnnouncement: (enabled: boolean): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-lifecycle-announcement', { enabled }),
    setProviderEnabled: (
      provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap',
      enabled: boolean,
    ): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-provider-enabled', { provider, enabled }),
    addProject: (directory: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:add-project', { directory }),
    removeProject: (directory: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:remove-project', { directory }),
    setXCompanion: (botId: string | null, expectedBotId: string | null): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-x-companion', { botId, expectedBotId }),
    setProviderCompanion: (
      provider: 'slack' | 'telegram' | 'feishu' | 'discord' | 'x' | 'wecom' | 'dingtalk' | 'taptap',
      botId: string | null,
      expectedBotId: string | null,
    ): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-provider-companion', { provider, botId, expectedBotId }),
    setProviderDefaultWorkspace: (
      provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap',
      alias: string | null,
    ): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-provider-default-workspace', { provider, alias }),
    bindRevoke: (): Promise<{ ok: true }> => ipcRenderer.invoke('maker:hook-control:bind-revoke'),
    addBinding: (): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:add-binding'),
    rebindTeam: (teamId: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:rebind-team', { teamId }),
    setSlackCommunications: (teamId: string, enabled: boolean): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-slack-communications', { teamId, enabled }),
    revokeTeam: (teamId: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:revoke-team', { teamId }),
    cancelPendingBind: (): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:cancel-pending-bind'),
    providerBindStart: (provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap', scopeId?: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:provider-bind-start', { provider, ...(scopeId ? { scopeId } : {}) }),
    providerBindCancel: (provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap'): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:provider-bind-cancel', { provider }),
    providerBindConfirm: (provider: 'taptap', attemptId: string, principalId: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:provider-bind-confirm', { provider, attemptId, principalId }),
    providerBindSelect: (provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap', bindingId?: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:provider-bind-select', { provider, ...(bindingId === undefined ? {} : { bindingId }) }),
    providerBindRevoke: (provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap', bindingId?: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:provider-bind-revoke', { provider, ...(bindingId === undefined ? {} : { bindingId }) }),
    openProviderAction: (
      provider: 'telegram' | 'x' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap',
      action: 'connect' | 'provider' | 'add-to-group',
      scopeId?: string,
    ): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:hook-control:provider-open-action', { provider, action, ...(scopeId ? { scopeId } : {}) }),
    getSharedProjectPrefs: (): Promise<{ prefs: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:shared-prefs-get'),
    setSharedProjectPrefs: (
      workspace: string,
      patch: Record<string, string | null>,
    ): Promise<{ prefs: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:shared-prefs-set', { workspace, patch }),
    listFeishuGroups: (appId: string): Promise<{ groups: unknown; hook?: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:feishu-groups-list', { appId }),
    setFeishuGroupSettings: (appId: string, settings: import('../shared/feishuGroupSettings').FeishuGroupSettings): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:feishu-group-settings-set', { appId, settings }),
    getTelegramBehavior: (bindingId: string): Promise<{ behavior: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:telegram-behavior-get', { bindingId }),
    setTelegramBehavior: (
      bindingId: string,
      patch: Record<string, string>,
    ): Promise<{ behavior: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:telegram-behavior-set', { bindingId, patch }),
    listTelegramGroups: (bindingId: string): Promise<{ groups: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:telegram-groups-list', { bindingId }),
    setTelegramGroupActivation: (
      bindingId: string,
      chatId: string,
      mode: 'mention' | 'always',
    ): Promise<{ behavior: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:telegram-group-activation-set', {
        bindingId,
        chatId,
        mode,
      }),
    getWorkspaceProviderSources: (): Promise<{ entries: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:workspace-provider-source-get'),
    setWorkspaceProviderSource: (payload: {
      agentDeviceId?: string | null;
      channel: 'slack' | 'telegram' | 'x' | 'feishu' | 'shared';
      teamId: string | null;
      workspace: string;
      providerId: string | null;
      modelGroup?: string | null;
    }): Promise<{ entries: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:workspace-provider-source-set', payload),
    onSharedProjectPrefsChanged: fanOutHookControlSharedPrefs,
    onTelegramBehaviorChanged: fanOutHookControlTelegramBehavior,
    onWorkspaceProviderSourcesChanged: fanOutHookControlWorkspaceProviderSource,
    onStatusChanged: fanOutHookControlStatus,
  },

  gitContext: {
    checkCindyStar: (): Promise<boolean | null> => ipcRenderer.invoke('git-context:github-star:check'),
    starCindy: (): Promise<boolean | null> => ipcRenderer.invoke('git-context:github-star:add'),
    readGithub: (method: import('@cindy/maker-shared').GithubReadMethod, args: unknown): Promise<unknown> =>
      ipcRenderer.invoke('git-context:github-read', { method, args }),
    resolveGithubItem: (repository: string, number: number): Promise<import('../main/git-context/githubReadHost').GithubItemResolution> =>
      ipcRenderer.invoke('git-context:github-item:resolve', repository, number),
    githubAppAccess: (): Promise<import('../shared/githubSetup').GithubAppAccess> => ipcRenderer.invoke('git-context:github-app:access'),
    githubAppStatus: (): Promise<import('../shared/githubSetup').GithubAppConnectionState> => ipcRenderer.invoke('git-context:github-app:status'),
    connectGithubApp: (): Promise<void> => ipcRenderer.invoke('git-context:github-app:connect'),
    installGithubApp: (): Promise<void> => ipcRenderer.invoke('git-context:github-app:install'),
    disconnectGithubApp: (): Promise<void> => ipcRenderer.invoke('git-context:github-app:disconnect'),
    githubConnection: (): Promise<import('../shared/githubSetup').GithubConnectionState> =>
      ipcRenderer.invoke('git-context:github-setup:connection'),
    githubSetupStatus: (): Promise<import('../shared/githubSetup').GithubSetupState> =>
      ipcRenderer.invoke('git-context:github-setup:status'),
    startGithubSetup: (
      options?: import('../shared/githubSetup').GithubSetupStartOptions,
    ): Promise<import('../shared/githubSetup').GithubSetupState> =>
      options === undefined
        ? ipcRenderer.invoke('git-context:github-setup:start')
        : ipcRenderer.invoke('git-context:github-setup:start', options),
    cancelGithubSetup: (): Promise<import('../shared/githubSetup').GithubSetupState> =>
      ipcRenderer.invoke('git-context:github-setup:cancel'),
    onGithubConnected: fanOutGithubConnected,
    onGithubSetupOpen: fanOutGithubSetupOpen,
    get: (workdir: string): Promise<unknown> => ipcRenderer.invoke('git-context:get', workdir),
    getForSession: (input: {
      sessionId: string;
      workingDir: string | null;
      worktreePath: string | null;
      remoteHostId?: string | null;
    }): Promise<unknown> => ipcRenderer.invoke('git-context:get-for-session', input),
    getForSshDraft: (input: { remoteHostId: string; workingDir: string }): Promise<unknown> =>
      ipcRenderer.invoke('git-context:get-for-ssh-draft', input),
    findLinkedWorktree: (input: { sessionId: string }): Promise<unknown> =>
      ipcRenderer.invoke('git-context:find-linked-worktree', input),
    watch: (workdir: string, consumer: string): Promise<void> => ipcRenderer.invoke('git-context:watch', workdir, consumer),
    unwatch: (workdir: string, consumer: string): Promise<void> => ipcRenderer.invoke('git-context:unwatch', workdir, consumer),
    listPrRefs: (sessionId: string): Promise<unknown> =>
      ipcRenderer.invoke('git-context:pr-refs:list', sessionId),
    managePrRefs: (input: unknown): Promise<unknown> =>
      ipcRenderer.invoke('git-context:pr-refs:manage', input),
    listAllPrRefs: (): Promise<unknown> => ipcRenderer.invoke('git-context:pr-refs:list-all'),
    getPrStatuses: (
      queries: Array<{
        provider?: 'github' | 'gitlab';
        host?: string;
        owner: string;
        repo: string;
        prNumber: number;
      }>,
      options?: { refresh?: boolean },
    ): Promise<unknown> =>
      options?.refresh
        ? ipcRenderer.invoke('git-context:pr-status', queries, { refresh: true })
        : ipcRenderer.invoke('git-context:pr-status', queries),
    onChanged: fanOutGitContextChanged,
    onPrRefsChanged: fanOutGitContextPrRefsChanged,
    onPrStatusChanged: fanOutGitContextPrStatusChanged,
  },

  gitReview: {
    repos: (params: { sessionId: string }): Promise<ReviewReposResult> =>
      ipcRenderer.invoke('git-review:repos', params),
    get: (params: { sessionId: string; ignoreWhitespace?: boolean; repoPath?: string | null }): Promise<ReviewData> =>
      ipcRenderer.invoke('git-review:get', params),
    summary: (params: { sessionId: string; repoPath?: string | null }): Promise<ReviewDirtySummary> =>
      ipcRenderer.invoke('git-review:summary', params),
    commits: (params: {
      sessionId: string;
      baseRef?: string | null;
      repoPath?: string | null;
    }): Promise<ReviewCommitListData> => ipcRenderer.invoke('git-review:commits', params),
    commitDiff: (params: {
      sessionId: string;
      oid: string;
      ignoreWhitespace?: boolean;
      repoPath?: string | null;
    }): Promise<ReviewCommitDiffData> => ipcRenderer.invoke('git-review:commit-diff', params),
    branchDiff: (params: {
      sessionId: string;
      baseRef?: string | null;
      ignoreWhitespace?: boolean;
      repoPath?: string | null;
    }): Promise<ReviewBranchDiffData> => ipcRenderer.invoke('git-review:branch-diff', params),
    fileDiff: (
      params: { sessionId: string; repoPath?: string | null } & ReviewFileDiffRequest,
    ): Promise<ReviewFileDiffData> => ipcRenderer.invoke('git-review:file-diff', params),
    imagePreview: (params: {
      sessionId: string;
      diff: FileDiff;
      commitOid?: string | null;
      branchBaseRef?: string | null;
      repoPath?: string | null;
    }): Promise<ReviewImagePreviewData> => ipcRenderer.invoke('git-review:image-preview', params),
    markdownPreview: (params: {
      sessionId: string;
      diff: FileDiff;
      commitOid?: string | null;
      branchBaseRef?: string | null;
      repoPath?: string | null;
    }): Promise<ReviewMarkdownPreviewData> =>
      ipcRenderer.invoke('git-review:markdown-preview', params),
    openFile: (params: { sessionId: string; path: string; repoPath?: string | null }): Promise<void> =>
      ipcRenderer.invoke('git-review:open-file', params),
    stageFile: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
      repoPath?: string | null;
    }): Promise<ReviewStageOperationResult> => ipcRenderer.invoke('git-review:stage-file', params),
    unstageFile: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
      repoPath?: string | null;
    }): Promise<ReviewStageOperationResult> =>
      ipcRenderer.invoke('git-review:unstage-file', params),
    discardFile: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
      expectedRepoRoot?: string | null;
      ignoreWhitespace?: boolean;
      repoPath?: string | null;
    }): Promise<ReviewStageOperationResult> =>
      ipcRenderer.invoke('git-review:discard-file', params),
    stageHunk: (params: ReviewHunkOperationRequest): Promise<ReviewStageOperationResult> =>
      ipcRenderer.invoke('git-review:stage-hunk', params),
    unstageHunk: (params: ReviewHunkOperationRequest): Promise<ReviewStageOperationResult> =>
      ipcRenderer.invoke('git-review:unstage-hunk', params),
    discardHunk: (params: ReviewHunkOperationRequest): Promise<ReviewStageOperationResult> =>
      ipcRenderer.invoke('git-review:discard-hunk', params),
    stageAll: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
      repoPath?: string | null;
    }): Promise<ReviewStageOperationResult> => ipcRenderer.invoke('git-review:stage-all', params),
    unstageAll: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
      repoPath?: string | null;
    }): Promise<ReviewStageOperationResult> => ipcRenderer.invoke('git-review:unstage-all', params),
    discardAll: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
      expectedRepoRoot?: string | null;
      ignoreWhitespace?: boolean;
      repoPath?: string | null;
    }): Promise<ReviewStageOperationResult> => ipcRenderer.invoke('git-review:discard-all', params),
    commit: (params: ReviewCommitRequest): Promise<ReviewCommitResult> =>
      ipcRenderer.invoke('git-review:commit', params),
    previewLocalMerge: (params: import('../shared/gitReviewWire').LocalMergeRequest): Promise<import('../shared/gitReviewWire').LocalMergeResult> =>
      ipcRenderer.invoke('git-review:preview-local-merge', params),
    localMerge: (params: import('../shared/gitReviewWire').LocalMergeRequest & { lease: string }): Promise<import('../shared/gitReviewWire').LocalMergeResult> =>
      ipcRenderer.invoke('git-review:local-merge', params),
    push: (params: {
      sessionId: string;
      confirmForce?: ReviewPushConfirmForce;
      syncBeforePush?: boolean;
      repoPath?: string | null;
    }): Promise<ReviewPushResult> => ipcRenderer.invoke('git-review:push', params),
  },

  sshAccess: {
    read: () => ipcRenderer.invoke('ssh-access:request', { operation: 'read' }),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke('ssh-access:request', { operation: 'set-enabled', enabled }),
    restoreDefault: () => ipcRenderer.invoke('ssh-access:request', { operation: 'set-enabled', enabled: null }),
    addKey: (publicKey: string, label?: string) => ipcRenderer.invoke('ssh-access:request', label === undefined
      ? { operation: 'add-key', publicKey } : { operation: 'add-key', publicKey, label }),
    removeKey: (fingerprint: string) => ipcRenderer.invoke('ssh-access:request', { operation: 'remove-key', fingerprint }),
    removeDevice: (deviceId: string) => ipcRenderer.invoke('ssh-access:request', { operation: 'remove-device', deviceId }),
    endAllSessions: () => ipcRenderer.invoke('ssh-access:request', { operation: 'end-sessions' }),
    onChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('ssh-access:changed', listener);
      return () => ipcRenderer.removeListener('ssh-access:changed', listener);
    },
  } satisfies import('../shared/sshAccess').SshAccessApi,

  sshDeviceHosts: {
    read: () => ipcRenderer.invoke('ssh-device-hosts:request', { operation: 'read' }),
    restore: (deviceId: string) => ipcRenderer.invoke('ssh-device-hosts:request', { operation: 'restore', deviceId }),
    onChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('ssh-device-hosts:changed', listener);
      return () => ipcRenderer.removeListener('ssh-device-hosts:changed', listener);
    },
  } satisfies import('../shared/sshAccess').SshDeviceHostsApi,

  agentPowerNotice: {
    read: () => ipcRenderer.invoke('agent-power-notice:request', 'read'),
    resumeSpeed: () => ipcRenderer.invoke('agent-power-notice:request', 'resume-speed'),
    onChanged: (callback: (notice: import('../shared/agentPowerNotice').AgentPowerNotice | null) => void) => {
      const listener = (_event: unknown, notice: import('../shared/agentPowerNotice').AgentPowerNotice | null) => callback(notice);
      ipcRenderer.on('agent-power-notice:changed', listener);
      return () => ipcRenderer.removeListener('agent-power-notice:changed', listener);
    },
  } satisfies import('../shared/agentPowerNotice').AgentPowerNoticeApi,

  taskManagement: {
    read: () => ipcRenderer.invoke('task-management:request', { operation: 'read' }),
    update: (patch: Partial<import('../shared/taskManagement').TaskArchiveSettings>, owner: import('../shared/taskManagement').TaskArchiveOwner) => ipcRenderer.invoke('task-management:request', { operation: 'update', patch, owner }),
    reset: (owner: import('../shared/taskManagement').TaskArchiveOwner) => ipcRenderer.invoke('task-management:request', { operation: 'reset', owner }),
    preview: (days?: number) => ipcRenderer.invoke('task-management:request', { operation: 'preview', days }),
    undo: (batchId: string, owner: import('../shared/taskManagement').TaskArchiveOwner) => ipcRenderer.invoke('task-management:request', { operation: 'undo', batchId, owner }),
    protect: (value: import('../shared/taskManagement').TaskArchiveProtection) => ipcRenderer.invoke('task-management:request', { operation: 'protect', value }),
    onChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('task-management:changed', listener);
      return () => ipcRenderer.removeListener('task-management:changed', listener);
    },
    onArchived: (callback: (notice: import('../shared/taskManagement').TaskArchiveNotice) => void) => {
      const listener = (_event: unknown, notice: import('../shared/taskManagement').TaskArchiveNotice) => callback(notice);
      ipcRenderer.on('task-management:archived', listener);
      return () => ipcRenderer.removeListener('task-management:archived', listener);
    },
  },
  sidebarSettings: {
    claimLegacyRendererOwner: (): SidebarLegacyRendererOwnerClaim => {
      const value: unknown = ipcRenderer.sendSync(
        'sidebar-settings:claim-renderer-legacy-owner-sync',
      );
      return isSidebarLegacyRendererOwnerClaim(value)
        ? value
        : {
            dataOwnerId: null,
            ownerGeneration: 0,
            claimed: false,
            canInitialize: false,
            pinnedLegacyConsumed: false,
          };
    },
    loadSnapshot: (): SidebarSettingsSnapshot => {
      const value: unknown = ipcRenderer.sendSync('sidebar-settings:load-snapshot-sync');
      return isSidebarSettingsSnapshot(value)
        ? {
            dataOwnerId: value.dataOwnerId,
            ownerGeneration: value.ownerGeneration,
            pinnedOrderIsAuthoritative: value.pinnedOrderIsAuthoritative,
            pinnedOrder: Array.from(value.pinnedOrder),
            hiddenProjectKeys: Array.from(value.hiddenProjectKeys),
            hiddenMainViewGhostIds: Array.from(value.hiddenMainViewGhostIds),
          }
        : {
            dataOwnerId: null,
            ownerGeneration: 0,
            pinnedOrderIsAuthoritative: false,
            pinnedOrder: [],
            hiddenProjectKeys: [],
            hiddenMainViewGhostIds: [],
          };
    },
    mutatePinnedOrder: async (
      mutation: SidebarPinnedOrderMutation,
      ownerStamp: DataOwnerPushStamp,
    ): Promise<string[]> => {
      const result: unknown = await ipcRenderer.invoke('sidebar-settings:save-pinned-order', {
        ...ownerStamp,
        mutation,
      });
      if (!Array.isArray(result) || !result.every((entry) => typeof entry === 'string')) {
        throw new Error('invalid sidebar pinned order response');
      }
      return Array.from(result);
    },
    onPinnedOrderChanged: (
      cb: (order: string[], ownerStamp: DataOwnerPushStamp) => void,
    ): (() => void) =>
      fanOutSidebarPinnedOrderChanged((payload, ownerStamp) => {
        if (
          Array.isArray(payload) &&
          payload.every((entry): entry is string => typeof entry === 'string') &&
          isDataOwnerPushStamp(ownerStamp)
        ) {
          cb(Array.from(payload), ownerStamp);
        }
      }),
    setProjectHidden: (
      projectKey: string,
      hidden: boolean,
      ownerStamp: DataOwnerPushStamp,
    ): Promise<boolean> =>
      ipcRenderer.invoke('sidebar-settings:set-project-hidden', {
        ...ownerStamp,
        projectKey,
        hidden,
      }),
    onHiddenProjectKeysChanged: (
      cb: (projectKeys: string[], ownerStamp: DataOwnerPushStamp) => void,
    ): (() => void) =>
      fanOutSidebarHiddenProjectKeysChanged((payload, ownerStamp) => {
        if (
          Array.isArray(payload) &&
          payload.every((entry): entry is string => typeof entry === 'string') &&
          isDataOwnerPushStamp(ownerStamp)
        ) {
          cb(Array.from(payload), ownerStamp);
        }
      }),
    setMainViewHidden: async (
      ghostId: string,
      hidden: boolean,
      ownerStamp: DataOwnerPushStamp,
    ): Promise<string[]> => {
      const result: unknown = await ipcRenderer.invoke('sidebar-settings:set-main-view-hidden', {
        ...ownerStamp,
        ghostId,
        hidden,
      });
      if (!Array.isArray(result) || !result.every(isSidebarGhostId)) {
        throw new Error('invalid hidden main-view plugin response');
      }
      return Array.from(result);
    },
    onHiddenMainViewGhostIdsChanged: (
      cb: (ghostIds: string[], ownerStamp: DataOwnerPushStamp) => void,
    ): (() => void) =>
      fanOutSidebarHiddenMainViewGhostIdsChanged((payload, ownerStamp) => {
        if (
          Array.isArray(payload) &&
          payload.every(isSidebarGhostId) &&
          isDataOwnerPushStamp(ownerStamp)
        ) {
          cb(Array.from(payload), ownerStamp);
        }
      }),
    getProjectOrder: async (): Promise<SyncedProjectOrderSnapshot> =>
      parseProjectOrderSnapshot(await ipcRenderer.invoke(SIDEBAR_GET_PROJECT_ORDER_CHANNEL)),
    applyProjectOrder: async (request: {
      manualProjectOrder: readonly string[];
      ownerStamp: import('../shared/dataOwnerPush').DataOwnerPushStamp;
      projectOrder: 'activity' | 'custom';
    }): Promise<SyncedProjectOrderSnapshot> =>
      parseProjectOrderSnapshot(
        await ipcRenderer.invoke(SIDEBAR_APPLY_PROJECT_ORDER_CHANNEL, {
          ...request.ownerStamp,
          manualProjectOrder: request.manualProjectOrder,
          projectOrder: request.projectOrder,
        }),
      ),
    onProjectOrderChanged: (
      cb: (
        snapshot: SyncedProjectOrderSnapshot,
        ownerStamp: import('../shared/dataOwnerPush').DataOwnerPushStamp,
      ) => void,
    ): (() => void) =>
      fanOutSidebarProjectOrderChanged((payload, ownerStamp) => {
        if (!isDataOwnerPushStamp(ownerStamp)) return;
        cb(
          parseProjectOrderSnapshot({ ...parseProjectOrderSnapshot(payload), ownerStamp }),
          ownerStamp,
        );
      }),
  },

  remotePrecreatedWorktreeLedger: {
    list: (): Promise<RemotePrecreatedWorktreeLedgerSnapshot> =>
      ipcRenderer.invoke(REMOTE_PRECREATED_WORKTREE_LEDGER_CHANNELS.LIST),
    register: (record: PendingRemotePrecreatedWorktree): Promise<{ persisted: boolean }> =>
      ipcRenderer.invoke(REMOTE_PRECREATED_WORKTREE_LEDGER_CHANNELS.REGISTER, record),
    forget: (target: PendingRemotePrecreatedWorktreeTarget): Promise<{ persisted: boolean }> =>
      ipcRenderer.invoke(REMOTE_PRECREATED_WORKTREE_LEDGER_CHANNELS.FORGET, target),
  },

  onUsageSessionSpendChanged: fanOutUsageSessionSpendChanged,
  onUsageSessionTokensChanged: fanOutUsageSessionTokensChanged,
  onUsageMessageTurnCost: fanOutUsageMessageTurnCost,
  onUsageMessageModelMismatch: fanOutUsageMessageModelMismatch,

  legacyMigration: {
    onState: fanOutLegacyMigrationState,
    getState: (): Promise<{
      phase: 'confirm' | 'running' | 'done' | 'failed' | null;
      stage?: 'db' | 'media' | 'dialogues' | 'browser' | null;
    }> => ipcRenderer.invoke('legacy-migration:get-state'),
    confirm: (): Promise<void> => ipcRenderer.invoke('legacy-migration:confirm'),
  },

  localDb: {
    onRuntimeCorruption: (callback: (stamp: import('../shared/dataOwnerPush').DataOwnerPushStamp) => void) =>
      fanOutLocalDbRuntimeCorruption((data) => {
        if (isDataOwnerPushStamp(data)) callback(data);
      }),
    onGuestAdoptionProgress: (callback: (progress: GuestAdoptionProgress) => void) =>
      fanOutLocalDbGuestAdoptionProgress((data) => {
        if (isGuestAdoptionProgress(data)) callback(data);
      }),
    ensureReady: (
      userId: string,
      recovery?: import('../shared/dataOwnerPush').DataOwnerPushStamp,
      guestAdoption?: GuestAdoptionRequest,
    ): Promise<
      | { ready: true }
      | { ready: false; error: { code: string; message: string } }
      | { ready: false; guestAdoption: GuestAdoptionOffer }
    > =>
      guestAdoption === undefined
        ? ipcRenderer.invoke('local-db:ensure-ready', userId, recovery)
        : ipcRenderer.invoke('local-db:ensure-ready', userId, recovery ?? null, guestAdoption),
    databaseSizeWarning: {
      getSettings: (): Promise<{
        thresholdGiB: number;
        disabled: boolean;
        isCustomized?: boolean;
        defaultThresholdGiB: number;
      }> => ipcRenderer.invoke('database-size-warning:get-settings'),
      setSettings: (settings: {
        thresholdGiB?: number;
        disabled?: boolean;
      }): Promise<{
        thresholdGiB: number;
        disabled: boolean;
        isCustomized?: boolean;
        defaultThresholdGiB: number;
      }> => ipcRenderer.invoke('database-size-warning:set-settings', settings),
      resetSettings: (): Promise<{
        thresholdGiB: number;
        disabled: boolean;
        isCustomized?: boolean;
        defaultThresholdGiB: number;
      }> => ipcRenderer.invoke('database-size-warning:reset-settings'),
      getStatus: (): Promise<{ databaseBytes: number | null }> =>
        ipcRenderer.invoke('database-size-warning:get-status'),
      measure: (): Promise<{ databaseBytes: number | null }> =>
        ipcRenderer.invoke('database-size-warning:measure'),
      onChanged: (callback: () => void) => fanOutDatabaseSizeWarningChanged(callback),
    },
    maintenance: {
      scan: (
        input: import('../shared/localDbMaintenance').DbSlimmingScanInput,
      ): Promise<import('../shared/localDbMaintenance').DbSlimmingScanResult> =>
        ipcRenderer.invoke('local-db:maintenance:scan', input),
      chooseBackupDirectory: (): Promise<
        import('../shared/localDbMaintenance').DbSlimmingBackupDirectorySelection
      > => ipcRenderer.invoke('local-db:maintenance:choose-backup-directory'),
      schedule: (
        input: import('../shared/localDbMaintenance').DbSlimmingScheduleInput,
      ): Promise<import('../shared/localDbMaintenance').DbSlimmingScheduleResult> =>
        ipcRenderer.invoke('local-db:maintenance:schedule', input),
      restartOutcome: (
        attempt: string,
      ): Promise<import('../shared/localDbMaintenance').DbSlimmingRestartOutcomeResult> =>
        ipcRenderer.invoke('local-db:maintenance:restart-outcome', attempt),
      getLastResult: (): Promise<import('../shared/localDbMaintenance').DbSlimmingResult | null> =>
        ipcRenderer.invoke('local-db:maintenance:last-result'),
      openLastBackupDirectory: (): Promise<{ opened: boolean }> =>
        ipcRenderer.invoke('local-db:maintenance:open-last-backup-directory'),
      getStartupProgress: (): Promise<
        import('../shared/localDbMaintenance').DbSlimmingStartupProgress | null
      > => ipcRenderer.invoke('local-db:maintenance:startup-progress'),
      cancelStartup: (): Promise<
        import('../shared/localDbMaintenance').DbSlimmingStartupCancelResult
      > => ipcRenderer.invoke('local-db:maintenance:cancel-startup'),
      onStartupProgress: (
        callback: (
          progress: import('../shared/localDbMaintenance').DbSlimmingStartupProgress | null,
        ) => void,
      ): (() => void) =>
        fanOutDbSlimmingStartupProgress((progress) => {
          callback(
            progress as import('../shared/localDbMaintenance').DbSlimmingStartupProgress | null,
          );
        }),
    },
    migration: {
      ...(process.argv.includes(HOST_CLIENT_MODE_ARGUMENT) ? { observeHost: observeHostMigration } : {}),
      getStartupProgress: (): Promise<
        import('../shared/localDbMigration').DbMigrationStartupProgress | null
      > => ipcRenderer.invoke('local-db:migration:startup-progress'),
      onStartupProgress: (
        callback: (
          progress: import('../shared/localDbMigration').DbMigrationStartupProgress | null,
        ) => void,
      ): (() => void) =>
        process.argv.includes(HOST_CLIENT_MODE_ARGUMENT)
          ? observeHostMigration(frame => callback(frame.progress), false)
          : fanOutDbMigrationStartupProgress((progress, subscription) => {
          if (subscription !== undefined) return;
          callback(
            progress as import('../shared/localDbMigration').DbMigrationStartupProgress | null,
          );
        }),
    },
    sessions: {
      list: listLocalDbSessions,
      projectArchive: (request: import('../shared/projectArchive').ProjectArchiveRequest) =>
        ipcRenderer.invoke('local-db:sessions:project-archive', request),
      create: (body?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:sessions:create', body),
      get: (id: string, owner?: import('../shared/dataOwnerPush').DataOwnerPushStamp): Promise<unknown> =>
        ipcRenderer.invoke('local-db:sessions:get', id, ...(owner ? [owner] : [])),
      getMany: (ids: string[]): Promise<unknown> =>
        ipcRenderer.invoke('local-db:sessions:get-many', ids),
      resolveReferences: (sessionIds: string[]): Promise<unknown> =>
        ipcRenderer.invoke('local-db:sessions:resolve-references', sessionIds),
      restoreIfArchived: (id: string, expected: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:sessions:restore-if-archived', id, expected),
      update: (id: string, patch: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:sessions:update', id, patch),
      archiveLinkedSideChat: (id: string, parentId: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:sessions:patch-meta', id, { status: 'archived', archiveSideChatParentId: parentId }),
      touchUserSend: (id: string, atMs: number | undefined, owner: DataOwnerPushStamp): Promise<void> =>
        ipcRenderer.invoke('local-db:sessions:touchUserSend', id, Number.isFinite(atMs) ? atMs : undefined, owner),
      setPinnedCardSummaries: (enabled: boolean): Promise<void> =>
        ipcRenderer.invoke('local-db:sessions:set-pinned-card-summaries', enabled),
      recap: (
        request: import('../shared/sessionRecap').SessionRecapRequest,
      ): Promise<import('../shared/sessionRecap').SessionRecapResult> =>
        ipcRenderer.invoke('maker:session-recap', request),
      interruptedPending: (): Promise<string[]> =>
        ipcRenderer.invoke('local-db:sessions:interrupted-pending'),
      interruptedAwaitingAnswer: (): Promise<InterruptedAwaitingAnswer[]> =>
        ipcRenderer.invoke('local-db:sessions:interrupted-awaiting-answer'),
      interruptedResumeCandidates: (): Promise<
        { sessionId: string; interruptedAt: number; activity: string | null }[]
      > => ipcRenderer.invoke('local-db:sessions:interrupted-resume-candidates'),
      startupAutoResumeSummary: (): Promise<{
        mode: 'resumed' | 'waiting-network' | 'disabled' | 'none';
        count: number;
      }> => ipcRenderer.invoke('local-db:sessions:startup-auto-resume-summary'),
      errorTailPending: (): Promise<string[]> =>
        ipcRenderer.invoke('local-db:sessions:error-tail-pending'),
      dismissPendingAlerts: (
        sessionIds: string[], owner: DataOwnerPushStamp,
      ): Promise<{ dismissed: number; processed: string[]; failed: string[] }> =>
        ipcRenderer.invoke('local-db:sessions:dismiss-pending-alerts', sessionIds, owner),
      ackInterrupted: (id: string): Promise<void> =>
        ipcRenderer.invoke('local-db:sessions:ack-interrupted', id),
    },
    bots: {
      projectRepository: (botId: string, retry: boolean): Promise<import('../shared/botProjectMode').BotProjectRepositoryStatus> =>
        ipcRenderer.invoke('local-db:bots:project-repository', botId, retry),
      workspaceMigration: {
        getStatus: (
          botId: string,
        ): Promise<import('../shared/workspaceMigration').WorkspaceMigrationStatus> =>
          ipcRenderer.invoke('local-db:bots:workspace-migration:status', botId),
        chooseTarget: (
          botId: string,
          useDefault?: boolean,
        ): Promise<import('../shared/workspaceMigration').WorkspaceMigrationChooseTargetResult> =>
          ipcRenderer.invoke('local-db:bots:workspace-migration:choose-target', botId, useDefault),
        schedule: (
          input: import('../shared/workspaceMigration').WorkspaceMigrationScheduleInput,
        ): Promise<import('../shared/workspaceMigration').WorkspaceMigrationScheduleResult> =>
          ipcRenderer.invoke('local-db:bots:workspace-migration:schedule', input),
        cancel: (
          botId: string,
        ): Promise<import('../shared/workspaceMigration').WorkspaceMigrationStatus> =>
          ipcRenderer.invoke('local-db:bots:workspace-migration:cancel', botId),
        restart: (
          botId: string,
        ): Promise<import('../shared/workspaceMigration').WorkspaceMigrationRestartResult> =>
          ipcRenderer.invoke('local-db:bots:workspace-migration:restart', botId),
        restartOutcome: (
          attempt: string,
        ): Promise<import('../shared/workspaceMigration').WorkspaceMigrationRestartOutcomeResult> =>
          ipcRenderer.invoke('local-db:bots:workspace-migration:restart-outcome', attempt),
        getStartupProgress: (): Promise<
          import('../shared/workspaceMigration').WorkspaceMigrationStartupProgress | null
        > => ipcRenderer.invoke('local-db:bots:workspace-migration:startup-progress'),
        onStartupProgress: (
          callback: (
            progress:
              | import('../shared/workspaceMigration').WorkspaceMigrationStartupProgress
              | null,
          ) => void,
        ): (() => void) => {
          const handler = (
            _event: Electron.IpcRendererEvent,
            progress:
              | import('../shared/workspaceMigration').WorkspaceMigrationStartupProgress
              | null,
          ) => callback(progress);
          ipcRenderer.on(
            'local-db:bots:workspace-migration-startup-progress-changed',
            handler,
          );
          return () =>
            ipcRenderer.removeListener(
              'local-db:bots:workspace-migration-startup-progress-changed',
              handler,
            );
        },
      },
      generateAvatar: (token: string): Promise<{ avatarImageBase64: string }> =>
        ipcRenderer.invoke('local-db:bots:generate-avatar', token),
      generateDraft: (
        body: import('../shared/botCreation').BotCreationRequest,
      ): Promise<import('../shared/botCreation').BotCreationDraft> =>
        ipcRenderer.invoke('local-db:bots:generate-draft', body),
      getModelChainSettings: (): Promise<{
        modelChain: import('../shared/botModelChain').BotModelRoute[];
        isCustomized: boolean;
      }> => ipcRenderer.invoke('local-db:bots:model-chain-settings-get'),
      resetModelChainSettings: (): Promise<{
        modelChain: import('../shared/botModelChain').BotModelRoute[];
        isCustomized: boolean;
      }> => ipcRenderer.invoke('local-db:bots:model-chain-settings-reset'),
      setModelChainSettings: (body: {
        modelChain: import('../shared/botModelChain').BotModelRoute[];
      }): Promise<{
        modelChain: import('../shared/botModelChain').BotModelRoute[];
        isCustomized: boolean;
      }> => ipcRenderer.invoke('local-db:bots:model-chain-settings-set', body),
      ownsProject: (workingDir: string): Promise<boolean> =>
        ipcRenderer.invoke('local-db:bots:owns-project', workingDir),
      list: (body?: {
        lastReadAtByBotId?: Record<string, number>;
        welcomeContext?: import('../shared/botWelcomeContext').BotWelcomeContext;
        locale?: import('../shared/locale').SupportedLocale;
      }): Promise<unknown[]> => ipcRenderer.invoke('local-db:bots:list', body),
      readState: {
        get: (): Promise<{ ownerId: string | null; positions: Record<string, number>; acknowledgedPositions?: Record<string, number> }> =>
          ipcRenderer.invoke('local-db:bots:read-state:get'),
        update: (body: {
          ownerId: string;
          mark?: Record<string, number>;
          seed?: Record<string, number>;
          prune?: { botIds?: string[]; groupIds?: string[] };
        }): Promise<{ ownerId: string | null; positions: Record<string, number>; acknowledgedPositions?: Record<string, number> }> =>
          ipcRenderer.invoke('local-db:bots:read-state:update', body),
        onChanged: fanOutHostBotReadStateChanged,
      },
      get: (botId: string): Promise<unknown> => ipcRenderer.invoke('local-db:bots:get', botId),
      chooseAvatarSource: (): Promise<{ canceled: boolean; previewDataUrl?: string }> =>
        ipcRenderer.invoke('local-db:bots:choose-avatar-source'),
      chooseAvatar: (body: { botId: string; avatarImageBase64?: string; expectedAvatar?: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:bots:choose-avatar', body),
      searchHistory: (body: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:bots:search-history', body),
      create: (body: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:bots:create', body),
      update: (body: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:bots:update', body),
      retryInvitation: (botId: string): Promise<void> => ipcRenderer.invoke('local-db:bots:retry-invitation', botId),
      createCanonicalSession: (body: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:bots:create-canonical-session', body),
      history: (botId: string): Promise<unknown[]> =>
        ipcRenderer.invoke('local-db:bots:history', botId),
      dmThread: {
        ensure: (body: { botId: string; rootSessionId: string; rootClientId: string; title?: string }): Promise<unknown> =>
          ipcRenderer.invoke('local-db:bots:dm-thread:ensure', body),
        list: (body: { botId: string; rootSessionId: string }): Promise<unknown> =>
          ipcRenderer.invoke('local-db:bots:dm-thread:list', body),
      },
      projects: {
        list: (botId: string): Promise<import('../shared/botWorkbench').BotProjectOption[]> =>
          ipcRenderer.invoke('local-db:bots:projects:list', botId),
        set: (botId: string, projectId: string, linked: boolean): Promise<import('../shared/botWorkbench').BotProjectOption[]> =>
          ipcRenderer.invoke('local-db:bots:projects:set', botId, projectId, linked),
      },
      workbench: {
        followScopes: (): Promise<unknown> =>
          ipcRenderer.invoke('local-db:bots:workbench:follow-scopes'),
      },
      listSkills: (botId: string, purpose?: 'config-sync'): Promise<import('../shared/botSkill').BotSkillListItem[]> =>
        purpose === 'config-sync'
          ? ipcRenderer.invoke('local-db:bots:skills:list-for-sync', botId)
          : ipcRenderer.invoke('local-db:bots:skills:list', botId),
      skills: {
        core: (): Promise<import('../shared/botSkill').BotCoreSkill> =>
          ipcRenderer.invoke('local-db:bots:skills:core'),
        read: (botId: string, slug: string): Promise<import('../shared/botSkill').BotSkillDetail | null> =>
          ipcRenderer.invoke('local-db:bots:skills:read', botId, slug),
        save: (botId: string, skill: import('../shared/botSkill').BotSkillSaveInput): Promise<void> =>
          ipcRenderer.invoke('local-db:bots:skills:save', botId, skill),
        setEnabled: (botId: string, slug: string, enabled: boolean): Promise<void> =>
          ipcRenderer.invoke('local-db:bots:skills:set-enabled', botId, slug, enabled),
        delete: (botId: string, slug: string): Promise<void> =>
          ipcRenderer.invoke('local-db:bots:skills:delete', botId, slug),
      },
      memory: {
        list: (botId: string, query?: string): Promise<unknown> =>
          ipcRenderer.invoke('local-db:bots:memory:list', botId, query),
        read: (botId: string, filename: string): Promise<unknown> =>
          ipcRenderer.invoke('local-db:bots:memory:read', botId, filename),
        update: (body: unknown): Promise<unknown> =>
          ipcRenderer.invoke('local-db:bots:memory:update', body),
        delete: (body: unknown): Promise<void> =>
          ipcRenderer.invoke('local-db:bots:memory:delete', body),
      },
    },
    conversations: {
      search: (request: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:conversations:search', request),
    },
    recentWorkdirs: {
      list: (): Promise<unknown> => ipcRenderer.invoke('local-db:recent-workdirs:list'),
      remove: (input: { path: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:recent-workdirs:remove', input),
      onChanged: createIpcFanOut('local-db:recent-workdirs:changed'),
    },
    rightSidebarTabs: {
      list: (input: { sessionId: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:list', input),
      ensureSingleton: (input: {
        sessionId: string;
        kind: string;
        state?: unknown;
      }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:ensure-singleton', input),
      upsert: (input: {
        id: string;
        sessionId: string;
        kind: string;
        position: number;
        state?: unknown;
      }): Promise<unknown> => ipcRenderer.invoke('local-db:right-sidebar-tabs:upsert', input),
      close: (input: { id: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:close', input),
      setActive: (input: { sessionId: string; id: string | null }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:setActive', input),
      reorder: (input: { sessionId: string; orderedIds: string[] }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:reorder', input),
      onChanged: (cb: (payload: { sessionId: string }) => void): (() => void) =>
        fanOutRightSidebarTabsChanged((data) => cb(data as { sessionId: string })),
    },
    subagentRuns: {
      list: (input: { sessionId: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:subagent-runs:list', input),
      detail: (
        input: import('@cindy/maker-shared/subagent-workspace').SubagentRunDetailRequest,
      ): Promise<unknown> => ipcRenderer.invoke('local-db:subagent-runs:detail', input),
      transcript: (
        input: import('@cindy/maker-shared/subagent-workspace').SubagentTranscriptPageRequest,
      ): Promise<unknown> => ipcRenderer.invoke('local-db:subagent-runs:transcript', input),
      onChanged: createIpcFanOut('local-db:subagent-runs:changed'),
    },
    taskTags: {
      onChanged: createIpcFanOut('local-db:task-tags:changed'),
      execute: (
        request: import('@cindy/maker-shared').TaskTagRequest,
      ): Promise<import('@cindy/maker-shared').TaskTagResult> =>
        ipcRenderer.invoke('local-db:task-tags:execute', request),
    },
    projectAliases: {
      snapshot: (input?: { previewName: string }) => ipcRenderer.invoke('sidebar-settings:get-project-aliases', ...(input ? [input] : [])),
      autoIcon: (input: unknown) => ipcRenderer.invoke('sidebar-settings:get-project-auto-icon', input),
      iconImage: (input: unknown) => ipcRenderer.invoke('sidebar-settings:get-project-icon-image', input),
      cachedAutoIcon: (input: { deviceId?: string | null; projectKey: string; fetch?: boolean }): Promise<import('../shared/deviceLinkIpc').CachedAutomaticProjectIcon | null> =>
        ipcRenderer.invoke('sidebar-settings:resolve-cached-project-auto-icon', input),
      cachedIconImage: (input: { deviceId?: string | null; projectKey: string; icon: string; fetch?: boolean }): Promise<string | null> =>
        ipcRenderer.invoke('sidebar-settings:resolve-cached-project-icon-image', input),
      updateInfo: (input: unknown) => ipcRenderer.invoke('sidebar-settings:set-project-info', input),
      listImports: (): Promise<import('@cindy/maker-shared/project-alias-sync').ProjectImportJob[]> =>
        ipcRenderer.invoke('sidebar-settings:list-project-imports'),
      cancelImport: (input: {
        importId: string;
        dataOwnerId?: string;
        ownerGeneration?: number;
      }): Promise<{ ok: boolean }> =>
        ipcRenderer.invoke('sidebar-settings:cancel-project-import', input),
      dismissImport: (input: {
        importId: string;
        dataOwnerId?: string;
        ownerGeneration?: number;
      }): Promise<{ ok: boolean }> =>
        ipcRenderer.invoke('sidebar-settings:dismiss-project-import', input),
      onImportsChanged: (
        cb: (
          payload: import('@cindy/maker-shared/project-alias-sync').ProjectImportsChangedPayload,
          ownerStamp?: import('../shared/dataOwnerPush').DataOwnerPushStamp,
        ) => void,
      ) => fanOutProjectImportsChanged(cb as IpcCallback),
      list: (): Promise<unknown> => ipcRenderer.invoke('local-db:project-aliases:list'),
      set: (input: { projectKey: string; alias: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:project-aliases:set', input),
      delete: (projectKey: string): Promise<void> =>
        ipcRenderer.invoke('local-db:project-aliases:delete', projectKey),
      onChanged: (cb: () => void) => fanOutProjectAliasesChanged(cb as IpcCallback),
    },
    sessionImport: {
      scan: (request?: { force?: boolean }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-import:scan', request),
      start: (keys: string[]): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-import:start', { keys }),
      status: (requestId?: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-import:status', { requestId }),
      cancel: (requestId: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-import:cancel', { requestId }),
      relocate: (sessionId: string, workingDir: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-import:relocate', { sessionId, workingDir }),
      listOriginal: (request: { providerId: string; cwd?: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-import:list-original', request),
      openOriginal: (request: { providerId: string; id: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-import:open-original', request),
      onProgress: (cb: (view: unknown) => void) => fanOutSessionImportProgress(cb as IpcCallback),
    },
    sessionShare: {
      export: (request: {
        sessionId: string;
        password?: string;
        excludeMedia?: boolean;
      }): Promise<unknown> => ipcRenderer.invoke('local-db:session-share:export', request),
      inspect: (request?: { filePath?: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-share:inspect', request ?? {}),
      unlock: (request: { draftId: string; password: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-share:unlock', request),
      commit: (request: {
        draftId: string;
        workingDir?: string;
        draftPrefs?: {
          model?: string;
          effort?: string;
          permissionMode?: string;
          planMode?: boolean;
          fastMode?: boolean | 'ultrafast';
          providerId?: string | null;
        };
        overwrite?: boolean;
        useWorktree?: boolean;
      }): Promise<unknown> => ipcRenderer.invoke('local-db:session-share:commit', request),
      cancel: (request: { draftId: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-share:cancel', request),
      classifyPath: (request: { path: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-share:classify-path', request),
    },
    orcaWorkflows: {
      projectContext: (leadSessionId: string, directory?: string) => ipcRenderer.invoke('maker:worker:project-context', leadSessionId, directory),
      projectLabel: (workerSessionId: string) => ipcRenderer.invoke('maker:worker:project-label', workerSessionId),
      getByLeadSession: (leadSessionId: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:orca-workflows:get-by-lead', leadSessionId),
      getByWorkerSession: (workerSessionId: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:orca-workflows:get-by-worker-session', workerSessionId),
      listWorkersByLead: (leadSessionId: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:orca-workflows:list-workers-by-lead', leadSessionId),
      listWorkersByLeads: (leadSessionIds: string[]): Promise<unknown> =>
        ipcRenderer.invoke('local-db:orca-workflows:list-workers-by-leads', leadSessionIds),
      updateWorkerStatus: (workerId: string, status: string): Promise<void> =>
        ipcRenderer.invoke('local-db:orca-workflows:update-worker-status', workerId, status),
      ...(process.argv.includes(HOST_CLIENT_MODE_ARGUMENT) && {
        onHostMembersChanged: (cb: IpcCallback) => fanOutHostOrcaMembers(cb),
      }),
      onOrcaWorkerChanged: (cb: (payload: unknown) => void) =>
        fanOutOrcaWorkerChanged(cb as IpcCallback),
      createWorker: (input: Record<string, unknown>): Promise<unknown> =>
        ipcRenderer.invoke('maker:worker:create', input),
      switchFocus: (input: Record<string, unknown>): Promise<unknown> =>
        ipcRenderer.invoke('maker:worker:switch-focus', input),
      idleWorker: (
        leadSessionId: string,
        workerId: string,
        expectedStatus?: 'done',
      ): Promise<unknown> => {
        if (expectedStatus === 'done') {
          return ipcRenderer.invoke('maker:worker:acknowledge-done', { leadSessionId, workerId });
        }
        return ipcRenderer.invoke('maker:worker:idle', {
          leadSessionId,
          workerId,
          ...(expectedStatus ? { expectedStatus } : {}),
        });
      },
      archiveWorker: (leadSessionId: string, workerId: string): Promise<unknown> =>
        ipcRenderer.invoke('maker:worker:archive', { leadSessionId, workerId }),
      updateWorker: (input: {
        leadSessionId: string;
        workerId: string;
        role?: string;
        label?: string;
      }): Promise<unknown> => ipcRenderer.invoke('maker:worker:update', input),
      endTeam: (leadSessionId: string): Promise<unknown> =>
        ipcRenderer.invoke('maker:team:end', leadSessionId),
      getCollaborationSettings: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:collaboration-settings:get'),
      listExecutionDevices: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:orca:execution-devices'),
      setCollaborationSetting: (key: string, value: number | import('../shared/botRotationSettings').BotRotationSettings | import('@cindy/maker-shared/orca-team').OrcaRemoteWorkerDefault | null): Promise<unknown> =>
        ipcRenderer.invoke('maker:collaboration-settings:set', { key, value }),
      resetCollaborationSettings: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:collaboration-settings:reset'),
    },
    messages: {
      historyView: (
        sessionId: string,
        opts?: { before?: string | null; lazyDetails?: boolean; retryPending?: boolean },
      ): Promise<unknown> => ipcRenderer.invoke('local-db:messages:view', sessionId, opts),
      workDetails: (
        sessionId: string,
        ref: unknown,
        opts?: { after?: string | null },
      ): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:work-details', sessionId, ref, opts),
      list: (
        sessionId: string,
        opts?: { limit?: number; before?: string; beforeTs?: number },
      ): Promise<unknown> => ipcRenderer.invoke('local-db:messages:list', sessionId, opts),
      navIndex: (
        sessionId: string,
        opts?: { limit?: number; before?: { createdAt: number; rowid: number } | null; clearedAtMs?: number | null },
      ): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:nav-index', sessionId, ...(opts !== undefined ? [opts] : [])),
      estimatedSessionValue: (sessionId: string, options?: { includeBreakdown?: boolean; clientId?: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:estimatedSessionValue', sessionId, ...(options ? [options] : [])),
      around: (
        sessionId: string,
        messageId: string,
        opts?: { radius?: number },
      ): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:around', sessionId, messageId, opts),
      aroundClientId: (
        sessionId: string,
        clientId: string,
        opts?: { radius?: number },
      ): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:around-client-id', sessionId, clientId, opts),
      create: (sessionId: string, body: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:create', sessionId, body),
      updateContent: (sessionId: string, clientId: string, content: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:updateContent', sessionId, clientId, content),
      dismissError: (sessionId: string, clientId: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:dismiss-error', sessionId, clientId),
      onCreated: createIpcFanOut('local-db:messages:created'),
      onDeleted: createIpcFanOut('local-db:messages:deleted'),
      onErrorPersisted: createIpcFanOut('local-db:session:error-persisted'),
    },
    sessionsPush: {
      onCreated: createIpcFanOut('local-db:sessions:created'),
      onPatched: createIpcFanOut('local-db:sessions:patched'),
    },
    onCorruptionRestored: fanOutCorruptionRestored,
    onSchemaDriftWarning: fanOutSchemaDriftWarning,
  },

  rsbBrowserBridge: {
    reportPreviewOpener: (input: import('../shared/rsbBrowserBridge').RsbFilePreviewReportPayload): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:report-file-preview-opener', input),
    report: (input: {
      sessionId: string;
      tabId: string;
      webContentsId: number;
    }): Promise<unknown> => ipcRenderer.invoke('rsb-browser-bridge:report', input),
    release: (input: { tabId: string; webContentsId?: number }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:release', input),
    snapshot: (input: { liveTabIds: string[] }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:snapshot', input),
    captureScreenshot: (input: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:capture-screenshot', input),
    captureScreenshotData: (input: { tabId: string }): Promise<{ ok: true; data: Uint8Array }> =>
      ipcRenderer.invoke('rsb-browser-bridge:capture-screenshot-data', input),
    onPin: (cb: (payload: { tabId: string }) => void) =>
      fanOutRsbBrowserBridgePin(cb as IpcCallback),
    onUnpin: (cb: (payload: { tabId: string }) => void) =>
      fanOutRsbBrowserBridgeUnpin(cb as IpcCallback),
    onTabOpRequest: (cb: (req: unknown) => void) =>
      fanOutRsbBrowserBridgeTabOpRequest(cb as IpcCallback),
    tabOpResult: (result: unknown): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:tab-op-result', result),
    setActiveSession: (input: { sessionId: string | null }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:set-active-session', input),
    setForeground: (input: { tabId: string | null }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:set-foreground', input),
    forceKill: (input: { tabId: string; webContentsId?: number }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:force-kill', input),
    onResourceEvent: (cb: (event: unknown) => void) =>
      fanOutRsbBrowserBridgeResourceEvent(cb as IpcCallback),
    onAutomationFeedback: (cb: (event: unknown) => void) =>
      fanOutRsbBrowserBridgeAutomationFeedback(cb as IpcCallback),
  },

  processMonitor: {
    openSession: (request: { pid: number; processInstanceId: string }): Promise<void> =>
      ipcRenderer.invoke(RESOURCE_USAGE_WINDOW_SESSION_CHANNEL, request),
    subscribe: (): Promise<void> => ipcRenderer.invoke(PROCESS_MONITOR_SUBSCRIBE_CHANNEL),
    unsubscribe: (): Promise<void> => ipcRenderer.invoke(PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL),
    terminate: (request: TerminateAgentProcessRequest): Promise<TerminateAgentProcessResult> =>
      ipcRenderer.invoke(PROCESS_MONITOR_TERMINATE_CHANNEL, request),
    onSample: (cb: (sample: ProcessMonitorSample) => void) =>
      fanOutProcessMonitorSample(cb as IpcCallback),
  },

  rsbNativePopup: {
    claim: (input: RsbNativePopupClaimInput): Promise<RsbNativePopupClaimResult> =>
      ipcRenderer.invoke(RSB_NATIVE_POPUP_CLAIM_CHANNEL, input),
    setBounds: (input: {
      surfaceId: string;
      bounds: RsbNativePopupBounds;
      visible: boolean;
      focus?: boolean;
    }): Promise<{ ok: true }> => ipcRenderer.invoke(RSB_NATIVE_POPUP_SET_BOUNDS_CHANNEL, input),
    command: (input: { surfaceId: string } & RsbNativePopupCommand): Promise<{ ok: true }> =>
      ipcRenderer.invoke(RSB_NATIVE_POPUP_COMMAND_CHANNEL, input),
    close: (input: { surfaceId: string }): Promise<{ ok: true }> =>
      ipcRenderer.invoke(RSB_NATIVE_POPUP_CLOSE_CHANNEL, input),
    onEvent: (callback: (event: RsbNativePopupEvent) => void): (() => void) =>
      fanOutRsbNativePopupEvent((payload) => {
        if (!payload || typeof payload !== 'object') return;
        const event = payload as Partial<RsbNativePopupEvent>;
        if (typeof event.surfaceId !== 'string') return;
        if (event.type === 'closed') {
          callback(event as RsbNativePopupEvent);
          return;
        }
        if (event.type === 'state' && event.snapshot && typeof event.snapshot === 'object') {
          callback(event as RsbNativePopupEvent);
        }
      }),
  },

  browserBackend: {
    getState: (): Promise<{
      active: 'external' | 'rsb-webview' | 'user-browser';
      systemDefault: 'external' | 'rsb-webview' | 'user-browser';
      isOverride: boolean;
      useRealProfile: boolean;
    }> => ipcRenderer.invoke('browser-backend:get-state'),
    setKind: (kind: 'external' | 'rsb-webview' | 'user-browser'): Promise<unknown> =>
      ipcRenderer.invoke('browser-backend:set-kind', { kind }),
    reset: (): Promise<unknown> => ipcRenderer.invoke('browser-backend:reset'),
    getHealth: (): Promise<BrowserBackendHealth> =>
      ipcRenderer.invoke('browser-backend:get-health'),
    recover: (): Promise<BrowserBackendRecoveryResult> =>
      ipcRenderer.invoke('browser-backend:recover'),
    setUseRealProfile: (enabled: boolean): Promise<unknown> =>
      ipcRenderer.invoke('browser-backend:set-use-real-profile', { enabled }),
    probeSourceRead: (): Promise<{ readable: boolean }> =>
      ipcRenderer.invoke('browser-backend:probe-source-read'),
    openExtensionStore: (): Promise<
      import('../shared/browserBackend').BrowserExtensionStoreOpenResult
    > => ipcRenderer.invoke('browser-backend:open-extension-store'),
  },

  maker: {
    listAvailableAgents: (): Promise<Array<'claude-code' | 'codex' | 'pi'>> =>
      ipcRenderer.invoke('maker:list-available-agents'),
    listPluginEngines: (): Promise<import('../shared/pluginEngines.js').PluginEngineView[]> =>
      ipcRenderer.invoke('maker:list-plugin-engines'),
    getPluginEngineUsage: (key: string, task?: import('../shared/pluginEngines.js').PluginEngineUsageTask): Promise<import('@cindy/plugin-protocol').GhostHarnessUsage | null> =>
      task ? ipcRenderer.invoke('maker:get-plugin-engine-usage', key, task) : ipcRenderer.invoke('maker:get-plugin-engine-usage', key),
    refreshPluginEngines: (targetGhostId?: string): Promise<void> => ipcRenderer.invoke('maker:refresh-plugin-engines', targetGhostId),
    setPluginEngineRemoteUse: (key: string, enabled: boolean): Promise<{ supported: boolean; enabled: boolean }> =>
      ipcRenderer.invoke('maker:set-plugin-engine-remote-use', { key, enabled }),
    setPluginEnginePrefs: (
      input: import('../shared/pluginEngines.js').PluginEnginePrefsInput,
    ): Promise<import('../shared/pluginEngines.js').PluginEngineView | null> =>
      ipcRenderer.invoke('maker:set-plugin-engine-prefs', input),
    onPluginEnginesChanged: fanOutPluginEnginesChanged,
    onAgentsChanged: fanOutMakerAgentsChanged,
    getCapabilities: (agentKind: 'claude-code' | 'codex' | 'pi'): Promise<unknown> =>
      ipcRenderer.invoke('maker:get-capabilities', agentKind),
    listBotDelegations: (
      parentSessionId: string,
    ): Promise<import('../shared/botDelegation').BotDelegationListResult> =>
      ipcRenderer.invoke('maker:bot-delegations:list', parentSessionId),
    getBotDirectMessageThread: (
      threadId: string,
      viewerBotId: string,
    ): Promise<import('../shared/botDirectMessage').BotDirectMessageThreadResult> =>
      ipcRenderer.invoke('maker:bot-direct-message-thread:get', threadId, viewerBotId),
    chatServer: {
      mask: (input: Parameters<NonNullable<import('../shared/botGroupChat').ChatServerApi['mask']>>[0]) =>
        ipcRenderer.invoke('maker:chat-server:mask', input),
      mentions: (input: Parameters<NonNullable<import('../shared/botGroupChat').ChatServerApi['mentions']>>[0]) =>
        ipcRenderer.invoke('maker:chat-server:mentions', input),
      manage: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['manage']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['manage']> =>
        ipcRenderer.invoke('maker:chat-server:manage', input),
      ownedBots: (): ReturnType<import('../shared/botGroupChat').ChatServerApi['ownedBots']> =>
        ipcRenderer.invoke('maker:chat-server:ownedBots'),
      hiddenGroups: (action: Parameters<NonNullable<import('../shared/botGroupChat').ChatServerApi['hiddenGroups']>>[0]):
        ReturnType<NonNullable<import('../shared/botGroupChat').ChatServerApi['hiddenGroups']>> =>
        ipcRenderer.invoke('maker:chat-server:hiddenGroups', action),
      refreshProfile: (): ReturnType<import('../shared/botGroupChat').ChatServerApi['refreshProfile']> =>
        ipcRenderer.invoke('maker:chat-server:refreshProfile'),
      status: (): ReturnType<import('../shared/botGroupChat').ChatServerApi['status']> =>
        ipcRenderer.invoke('maker:chat-server:status'),
      thread: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['thread']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['thread']> =>
        ipcRenderer.invoke('maker:chat-server:thread', input),
      cachedThread: (input: Parameters<NonNullable<import('../shared/botGroupChat').ChatServerApi['cachedThread']>>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['thread']> =>
        ipcRenderer.invoke('maker:chat-server:thread', { ...input, markRead: false, cacheOnly: true }),
      listThreads: (input: Parameters<NonNullable<import('../shared/botGroupChat').ChatServerApi['listThreads']>>[0]): ReturnType<NonNullable<import('../shared/botGroupChat').ChatServerApi['listThreads']>> =>
        ipcRenderer.invoke('maker:chat-server:listThreads', input),
      followThread: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['followThread']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['followThread']> =>
        ipcRenderer.invoke('maker:chat-server:followThread', input),
      reply: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['reply']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['reply']> =>
        input.pluginCard ? ipcRenderer.invoke('maker:chat-server:reply:v2', input) : ipcRenderer.invoke('maker:chat-server:reply', input),
      editMessage: (input: Parameters<NonNullable<import('../shared/botGroupChat').ChatServerApi['editMessage']>>[0]): ReturnType<NonNullable<import('../shared/botGroupChat').ChatServerApi['editMessage']>> =>
        ipcRenderer.invoke('maker:chat-server:editMessage', input),
      shareToMain: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['shareToMain']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['shareToMain']> =>
        ipcRenderer.invoke('maker:chat-server:shareToMain', input),
      react: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['react']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['react']> =>
        ipcRenderer.invoke('maker:chat-server:react', input),
      readers: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['readers']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['readers']> =>
        ipcRenderer.invoke('maker:chat-server:readers', input),
      reactors: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['reactors']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['reactors']> =>
        ipcRenderer.invoke('maker:chat-server:reactors', input),
      reactorsPage: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['reactorsPage']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['reactorsPage']> =>
        ipcRenderer.invoke('maker:chat-server:reactors-page', input),
      createInvite: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['createInvite']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['createInvite']> =>
        ipcRenderer.invoke('maker:chat-server:createInvite', input),
      revokeInvite: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['revokeInvite']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['revokeInvite']> =>
        ipcRenderer.invoke('maker:chat-server:revokeInvite', input),
      previewInvite: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['previewInvite']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['previewInvite']> =>
        ipcRenderer.invoke('maker:chat-server:previewInvite', input),
      acceptInvite: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['acceptInvite']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['acceptInvite']> =>
        ipcRenderer.invoke('maker:chat-server:acceptInvite', input),
    },
    groupBotSettingsList: (
      groupId: string,
    ): Promise<Record<string, import('../shared/groupBotSettings').GroupBotSettingsEntry>> =>
      ipcRenderer.invoke('maker:group-bot-settings:list', groupId),
    groupBotSettingsGet: (
      input: { groupId: string; botId: string },
    ): Promise<import('../shared/groupBotSettings').GroupBotSettingsView> =>
      ipcRenderer.invoke('maker:group-bot-settings:get', input),
    groupBotSettingsSet: (
      input: { groupId: string; botId: string; patch: import('../shared/groupBotSettings').GroupBotSettingsPatch },
    ): Promise<import('../shared/groupBotSettings').GroupBotSettingsView> =>
      ipcRenderer.invoke('maker:group-bot-settings:set', input),
    groupBotSettingsResumeGuests: (
      input: { groupId: string; botId: string },
    ): Promise<import('../shared/groupBotSettings').GroupBotSettingsView> =>
      ipcRenderer.invoke('maker:group-bot-settings:resume-guests', input),
    listBotGroups: (): Promise<import('../shared/botGroupChat').BotGroupListResult> =>
      ipcRenderer.invoke('maker:bot-group:list'),
    getBotGroup: (
      groupId: string,
      options?: import('../shared/botGroupChat').BotGroupGetOptions,
    ): Promise<import('../shared/botGroupChat').BotGroupGetResult> =>
      ipcRenderer.invoke('maker:bot-group:get', groupId, options),
    createBotGroup: (
      input: import('../shared/botGroupChat').BotGroupCreateInput,
    ): Promise<import('../shared/botGroupChat').BotGroupCreateResult> =>
      ipcRenderer.invoke('maker:bot-group:create', input),
    updateBotGroup: (
      input: import('../shared/botGroupChat').BotGroupUpdateInput,
    ): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:update', input),
    setBotGroupMembers: (
      input: import('../shared/botGroupChat').BotGroupSetMembersInput,
    ): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:set-members', input),
    deleteBotGroup: (groupId: string): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:delete', groupId),
    sendBotGroupMessage: (
      input: import('../shared/botGroupChat').BotGroupSendInput,
      execution?: import('../shared/botGroupOutboxStorage').BotGroupOutboxExecution,
    ): Promise<import('../shared/botGroupChat').BotGroupSendResult> =>
      input.pluginCard ? ipcRenderer.invoke('maker:bot-group:send:v2', input, execution) : ipcRenderer.invoke('maker:bot-group:send', input, execution),
    chatDisplayCache: (request: import('../shared/chatDisplayCache').ChatDisplayCacheRequest): Promise<unknown> =>
      ipcRenderer.invoke('maker:chat:display-cache', request),
    botGroupOutbox: (input: import('../shared/botGroupOutboxStorage').BotGroupOutboxStorageRequest): Promise<import('../shared/botGroupOutboxStorage').BotGroupOutboxStoredEntry[]> =>
      ipcRenderer.invoke('maker:bot-group:outbox', input),
    botGroupOutboxCommand: (input: import('../shared/botGroupOutboxStorage').BotGroupOutboxCommandRequest): Promise<import('../shared/botGroupOutboxStorage').BotGroupOutboxCommandResult> =>
      ipcRenderer.invoke('maker:bot-group:outbox-command', input),
    onBotGroupOutboxChanged: (callback: (event: import('../shared/botGroupOutboxStorage').BotGroupOutboxChanged) => void): (() => void) =>
      fanOutBotGroupOutboxChanged(callback as IpcCallback),
    botReadState: (input: import('../shared/botReadStateStorage').BotReadStateRequest): Promise<import('../shared/botReadStateStorage').BotReadStateResult> =>
      ipcRenderer.invoke('maker:bot-read-state', input),
    onBotReadStateChanged: (callback: (event: import('../shared/botReadStateStorage').BotReadStateChanged) => void): (() => void) =>
      fanOutBotReadStateChanged(callback as IpcCallback),
    continueBotGroupRound: (groupId: string): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:continue', groupId),
    stopBotGroupRound: (groupId: string, scope?: 'all'): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:stop', groupId, scope),
    startBotGroupPlan: (
      input: import('../shared/botGroupChat').BotGroupPlanActionInput,
    ): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:plan-start', input),
    dismissBotGroupPlan: (
      input: import('../shared/botGroupChat').BotGroupPlanActionInput,
    ): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:plan-dismiss', input),
    continueBotGroupPlan: (
      input: import('../shared/botGroupChat').BotGroupPlanActionInput,
    ): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:plan-continue', input),
    retryBotGroupPlan: (
      input: import('../shared/botGroupChat').BotGroupPlanActionInput,
    ): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:plan-retry', input),
    editBotGroupPlanStep: (
      input: import('../shared/botGroupChat').BotGroupPlanEditInput,
    ): Promise<import('../shared/botGroupChat').BotGroupMutationResult> =>
      ipcRenderer.invoke('maker:bot-group:plan-edit', input),
    onBotGroupChanged: fanOutBotGroupChanged,
    getCompanionCloudState: (): Promise<import('../shared/companionCloud').CompanionCloudSnapshot> =>
      ipcRenderer.invoke('maker:companion-cloud:state'),
    onCompanionCloudChanged: fanOutCompanionCloudChanged,
    takeOverCompanion: (
      botId: string,
      options?: import('../shared/companionCloud').CompanionTakeOverOptions,
    ): Promise<import('../shared/companionCloud').CompanionCloudActionResult> =>
      ipcRenderer.invoke('maker:companion-cloud:take-over', botId, options),
    deleteCompanion: (
      botId: string,
      options?: import('../shared/companionCloud').CompanionDeleteOptions,
    ): Promise<import('../shared/companionCloud').CompanionCloudActionResult> =>
      ipcRenderer.invoke('maker:companion-cloud:delete', botId, options),
    repairCompanionProfile: (botId: string, request: import('../shared/companionCloud').CompanionProfileRepairRequest): Promise<import('../shared/companionCloud').CompanionProfileRepairResult> =>
      ipcRenderer.invoke('maker:companion-cloud:repair-profile', botId, request),
    switchCompanionHome: (
      botId: string,
      targetDeviceId: string,
      options?: import('../shared/companionCloud').CompanionSwitchOptions,
    ): Promise<import('../shared/companionCloud').CompanionCloudActionResult> =>
      ipcRenderer.invoke('maker:companion-cloud:switch-home', botId, targetDeviceId, options),
    getCompanionTranscript: (botId: string, before?: string): Promise<import('../shared/companionCloud').CompanionTranscriptPage> =>
      ipcRenderer.invoke('maker:companion-cloud:transcript', botId, before),
    getCompanionHomeChoices: (botId: string): Promise<import('../shared/companionCloud').CompanionHomeChoices> =>
      ipcRenderer.invoke('maker:companion-cloud:home-choices', botId),
    getCompanionProfileSnapshot: (
      botId: string,
    ): Promise<import('../shared/companionCloud').CompanionProfileConfigResult> =>
      ipcRenderer.invoke('maker:companion-cloud:profile-snapshot', botId),
    setCompanionCloudSync: (
      botId: string,
      enabled: boolean,
      options?: import('../shared/companionCloud').CompanionCloudSyncOptions,
    ): Promise<import('../shared/companionCloud').CompanionCloudActionResult> =>
      ipcRenderer.invoke('maker:companion-cloud:set-sync', botId, enabled, options),
    listCindyCopies: (): Promise<import('../shared/companionCloud').CompanionCindyCopy[]> =>
      ipcRenderer.invoke('maker:companion-cloud:cindy-copies'),
    getCompanionAttachment: (botId: string, mediaId: string): Promise<import('../shared/botGroupChat').BotGroupAttachment> =>
      ipcRenderer.invoke('maker:companion-cloud:attachment', botId, mediaId),
    dismissCompanionArrivalNotices: (botId: string): Promise<void> =>
      ipcRenderer.invoke('maker:companion-cloud:dismiss-notices', botId),
    resolveCompanionAvatar: (request: { avatar: string; deviceId?: string | null; fetch?: boolean }): Promise<string | null> =>
      ipcRenderer.invoke('maker:companion-avatar:resolve', request),
    onBotProfileChanged: fanOutBotProfileChanged,
    onBotWorkbenchChanged: fanOutBotWorkbenchChanged,
    runBotLifecycleAction: (
      request: import('../shared/botLifecycle').BotLifecycleActionRequest,
    ): Promise<import('../shared/botLifecycle').BotLifecycleActionResult> =>
      ipcRenderer.invoke('maker:bot-lifecycle:action', request),
    onBotLifecycleChanged: fanOutBotLifecycleChanged,
    listTurnChangeSets: (
      sessionId: string,
    ): Promise<import('../shared/turnChangeSet').TurnChangeSetSummary[]> =>
      ipcRenderer.invoke('maker:turn-change-sets:list', sessionId),
    getTurnChangeSets: (
      sessionId: string,
      ids: string[],
    ): Promise<import('../shared/turnChangeSet').TurnChangeSetDetail[]> =>
      ipcRenderer.invoke('maker:turn-change-sets:get', sessionId, ids),
    applyTurnChangeSet: (
      sessionId: string,
      id: string,
      action: import('../shared/turnChangeSet').TurnChangeAction,
    ): Promise<import('../shared/turnChangeSet').TurnChangeActionResult> =>
      ipcRenderer.invoke('maker:turn-change-set:apply', sessionId, id, action),

    getWorkflowProgress: (
      sessionId: string,
      taskId: string,
    ): Promise<import('../shared/workflow-progress').WorkflowProgress | null> =>
      ipcRenderer.invoke('maker:get-workflow-progress', sessionId, taskId),
    readBackgroundTaskOutputTail: (
      sessionId: string,
      taskId: string,
    ): Promise<import('../shared/backgroundTaskOutput').BackgroundTaskOutputTailResult> =>
      ipcRenderer.invoke('maker:background-task:output-tail', sessionId, taskId),

    setProviderPresentation: (input: {
      providerId?: string;
      action: 'rename' | 'resetName' | 'remove' | 'restore' | 'appearance';
      icon?: import('@cindy/model-providers/branding').ConnectionArtwork | null;
      name?: string;
      dataOwnerId: string | null;
      ownerGeneration: number;
    }): Promise<void> => ipcRenderer.invoke('maker:provider:presentation:set', input),
    listProviders: (): Promise<{
      dataOwnerId: string | null;
      ownerGeneration: number;
      providers: import('@cindy/model-providers').ProviderView[];
      byokReadUnavailable?: boolean;
      providerOrder: string[];
      disabledProviders?: Record<string, boolean>;
      hiddenProviders?: Record<string, boolean>;
    }> => ipcRenderer.invoke('maker:provider:list'),
    setProviderRemoteAccess: (input: { providerId: string; enabled: boolean }): Promise<{ ok: true; enabled: boolean }> =>
      ipcRenderer.invoke('maker:provider:remote-access:set', input),
    setProviderRunLocation: (input: { providerId: string; location: string | null }): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:provider:run-location:set', input),
    refreshBuiltinProviderModels: (
      providerId: import('../shared/providerModelRefresh').BuiltinRefreshableProviderId,
    ): Promise<import('../shared/providerModelRefresh').ProviderModelRefreshResult> =>
      ipcRenderer.invoke('maker:provider:models-refresh', providerId),
    requestProviderModelsAutoRefresh: (
      trigger: import('../shared/providerModelRefresh').ProviderModelAutoRefreshRendererTrigger,
    ): Promise<import('../shared/providerModelRefresh').ProviderModelAutoRefreshResult> =>
      ipcRenderer.invoke('maker:provider:models-auto-refresh', trigger),

    createCustomProvider: (
      config: import('@cindy/model-providers').CustomProviderConfig,
      keys: Partial<Record<'claude-code' | 'codex' | 'pi', string>>,
      options?: CustomProviderUpdateOptions,
    ): Promise<CustomProviderUpdateResult> =>
      ipcRenderer.invoke('maker:provider:custom:create', config, keys, options),
    updateCustomProvider: (
      config: import('@cindy/model-providers').CustomProviderConfig,
      keys: Partial<Record<'claude-code' | 'codex' | 'pi', string>>,
      options?: CustomProviderUpdateOptions,
    ): Promise<CustomProviderUpdateResult> =>
      ipcRenderer.invoke('maker:provider:custom:update', config, keys, options),
    disconnectCustomProvider: (
      providerId: string,
      ownerScope?: { dataOwnerId: string | null; ownerGeneration: number },
      options?: CustomProviderUpdateOptions,
    ): Promise<CustomProviderUpdateResult> =>
      ipcRenderer.invoke('maker:provider:custom:disconnect', providerId, ownerScope, options),
    deleteCustomProvider: (
      providerId: string,
      ownerScope?: { dataOwnerId: string | null; ownerGeneration: number },
      options?: CustomProviderUpdateOptions,
    ): Promise<CustomProviderUpdateResult> =>
      ipcRenderer.invoke('maker:provider:custom:delete', providerId, ownerScope, options),
    listProviderPresets: (): Promise<{
      presets: import('@cindy/model-providers').ProviderPreset[];
      modelRegistry?: import('@cindy/model-providers').ModelRegistry;
    }> => ipcRenderer.invoke('maker:provider:presets'),
    testProviderConnection: (
      input: import('../shared/providerConnectionTest').ProviderConnectionTestRequest,
    ): Promise<import('../shared/providerConnectionTest').ProviderConnectionTestResult> =>
      ipcRenderer.invoke('maker:provider:test-connection', input),
    setQianfanQuotaConnection: (input: { providerId: string; action: 'connect' | 'disconnect' }): Promise<import('../shared/providerAccountUsage').ProviderAccountUsageResult> =>
      ipcRenderer.invoke('maker:provider:qianfan-quota-connection', input),
    setBailianQuotaConnection: (input: { providerId: string; action: 'connect' | 'confirm' | 'disconnect'; confirmationId?: string }): Promise<import('../shared/providerAccountUsage').ProviderAccountUsageResult> =>
      ipcRenderer.invoke('maker:provider:bailian-quota-connection', input),
    fetchProviderAccountUsage: (input: {
      providerId: string;
      forceRefresh?: boolean;
      agent?: 'claude-code' | 'codex' | 'pi';
    }): Promise<
      import('../shared/providerAccountUsage').ProviderAccountUsageResult
    > => ipcRenderer.invoke('maker:provider:account-usage', input),
    detectProvider: (input: ({ requestId: string; cancel: true } | {
      requestId: string; agent: 'claude-code' | 'codex' | 'pi'; baseUrl: string;
      authMethod: 'apiKey' | 'none'; apiKey?: string | null; headers?: Record<string, string>;
      wireProtocol?: import('@cindy/model-providers').ProviderWireProtocol;
    })): Promise<import('../shared/providerDetection').DeploymentDetectionResult> =>
      ipcRenderer.invoke('maker:provider:detect', input),
    fetchProviderModels: (input: {
      allowEmpty?: boolean;
      redirect?: 'error';
      agent: 'claude-code' | 'codex' | 'pi';
      baseUrl: string;
      authMethod: 'apiKey' | 'oauth' | 'none';
      wireProtocol?: import('@cindy/model-providers').ProviderWireProtocol;
      modelsUrl?: string | null;
      apiKey?: string | null;
      headers?: Record<string, string>;
      refreshBatch?: string;
      catalogPresetId?: string;
      savedProviderId?: string;
    }): Promise<{
      ok: boolean;
      models?: import('@cindy/model-providers').DiscoveredModel[];
      glmFlashProbe?: 'unknown' | 'unavailable';
      complete?: boolean;
      listingReceipt?: string;
      code?: import('../shared/providerErrors').ProviderErrorCode;
      status?: number;
      detail?: string;
    }> => ipcRenderer.invoke('maker:provider:models-fetch', input),
    scanLocalCli: (): Promise<{
      detections: import('../shared/localCliDetect').LocalCliDetection[];
    }> => ipcRenderer.invoke('maker:provider:local-cli-scan'),
    rediscoverModels: (
      providerId: string,
    ): Promise<{
      ok: boolean;
      failure?: import('@cindy/model-providers').ProviderModelDiscoveryFailureView;
    }> => ipcRenderer.invoke('maker:provider:models-rediscover', providerId),
    onQianfanQuotaChanged: fanOutQianfanQuotaChanged,
    onBailianQuotaChanged: fanOutBailianQuotaChanged,
    onProvidersChanged: fanOutMakerProvidersChanged,
    localModelStatus: (): Promise<import('../shared/localModelRuntime').LocalRuntimeStatus> =>
      ipcRenderer.invoke('maker:local-model:status'),
    llamaCppEnsure: (): Promise<void> => ipcRenderer.invoke('maker:llamacpp:ensure'),
    llamaCppStatus: (): Promise<import('../shared/llamaCpp').LlamaCppSnapshot> => ipcRenderer.invoke('maker:llamacpp:status'),
    llamaCppInstall: (): Promise<void> => ipcRenderer.invoke('maker:llamacpp:install'),
    llamaCppFiles: (repo: string): Promise<import('../shared/llamaCpp').LlamaCppFile[]> => ipcRenderer.invoke('maker:llamacpp:files', repo),
    llamaCppDownload: (input: import('../shared/llamaCpp').LlamaCppDownloadInput): Promise<void> => ipcRenderer.invoke('maker:llamacpp:download', input),
    llamaCppStart: (): Promise<void> => ipcRenderer.invoke('maker:llamacpp:start'),
    llamaCppStop: (): Promise<void> => ipcRenderer.invoke('maker:llamacpp:stop'),
    llamaCppCancel: (action?: 'cancel' | 'pause' | 'resume'): Promise<void> => ipcRenderer.invoke('maker:llamacpp:cancel', action),
    localModelStart: (): Promise<import('../shared/localModelRuntime').LocalRuntimeStatus> =>
      ipcRenderer.invoke('maker:local-model:start'),
    localModelList: (): Promise<{
      status: import('../shared/localModelRuntime').LocalRuntimeStatus;
      models: import('../shared/localModelRuntime').LocalInstalledModel[];
      recommended: import('../shared/localModelRuntime').RecommendedLocalModel | null;
      catalog: import('../shared/localModelRuntime').CuratedOllamaModel[];
      featured: import('../shared/localModelRuntime').CuratedOllamaModel[];
      memoryGb: number;
      recommendReason: import('../shared/localModelRuntime').LocalRecommendReason;
      appleSilicon: boolean;
      pull: import('../shared/localModelRuntime').LocalModelPullProgress | null;
      pulls: import('../shared/localModelRuntime').LocalModelPullProgress[];
      pausedPull: import('../shared/localModelRuntime').LocalModelPullProgress | null;
      detectedLocalPresetIds: string[];
      catalogDirty?: boolean;
    }> => ipcRenderer.invoke('maker:local-model:list'),
    localModelPull: (name: string): Promise<{ ok: true; stopped?: 'pause' | 'cancel' }> =>
      ipcRenderer.invoke('maker:local-model:pull', name),
    localModelAbort: (reason: 'pause' | 'cancel', name: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:local-model:abort', reason, name),
    localModelEnsure: (): Promise<{ ok: true; created: boolean }> =>
      ipcRenderer.invoke('maker:local-model:ensure'),
    localModelDelete: (name: string): Promise<{ ok: true; created: boolean }> =>
      ipcRenderer.invoke('maker:local-model:delete', name),
    localModelDiscardPaused: (name: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:local-model:discard-paused', name),
    localModelInstall: (input: {
      consent: true;
    }): Promise<{
      ok: true;
      status?: import('../shared/localModelRuntime').LocalRuntimeStatus;
      created?: boolean;
      stopped?: 'cancel';
    }> => ipcRenderer.invoke('maker:local-model:install', input),
    localModelInstallAbort: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:local-model:install-abort'),
    onLocalModelStatus: fanOutMakerLocalModelStatus,
    onLocalModelPullProgress: fanOutMakerLocalModelPullProgress,
    onLocalModelInstallProgress: fanOutMakerLocalModelInstallProgress,

    mcpApps: (sessionId: string | null, input: unknown): Promise<unknown> => ipcRenderer.invoke('maker:mcp-apps:v1', sessionId, input),
    answerPluginCall: (sessionId: string, request: import('@cindy/maker-shared/rich-answer').RichCallRequest): Promise<import('@cindy/maker-shared/rich-answer').RichPluginCallResult> =>
      ipcRenderer.invoke('maker:answer-plugin-call:v1', sessionId, request),
    redeemComposerAttachmentDrag: (input: { sessionId: string; ticket: string }): Promise<void> =>
      ipcRenderer.invoke('maker:redeem-composer-attachment-drag', input),
    onMcpAppComposerAttachment: (cb: (input: import('../shared/mcpApps').McpAppComposerAttachment) => void) =>
      fanOutMcpAppComposerAttachment((data) => cb(data as import('../shared/mcpApps').McpAppComposerAttachment)),
    onPluginUiAction: (callback: (input: unknown) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, input: unknown) => callback(input);
      ipcRenderer.on('plugin-ui:action', listener);
      return () => ipcRenderer.removeListener('plugin-ui:action', listener);
    },
    onPluginUiState: (callback: (input: { epoch: string; updates: import('../shared/pluginUi').PluginUiStateChange[] }) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, input: { epoch: string; updates: import('../shared/pluginUi').PluginUiStateChange[] }) => callback(input);
      ipcRenderer.on('plugin-ui:state', listener);
      return () => ipcRenderer.removeListener('plugin-ui:state', listener);
    },
    listCustomMcpServers: (
      context?: import('../shared/customMcp').CustomMcpListContext,
    ): Promise<import('../shared/customMcp').CustomMcpListResult> =>
      context === undefined
        ? ipcRenderer.invoke('maker:mcp:custom:list')
        : ipcRenderer.invoke('maker:mcp:custom:list', context),
    authorizeCustomMcp: (config: Pick<import('../shared/customMcp').CustomMcpConfig, 'id' | 'url' | 'transport'>): Promise<boolean> =>
      ipcRenderer.invoke('desktop:mcp:authorize', config),
    disconnectCustomMcp: (mcpId: string): Promise<boolean> =>
      ipcRenderer.invoke('desktop:mcp:disconnect', mcpId),
    listMcpDuplicates: (): Promise<import('../shared/customMcp').McpDuplicateReport> =>
      ipcRenderer.invoke('maker:mcp:duplicates:list'),
    chooseMcpDuplicate: (input: { id: string; choice: import('../shared/customMcp').McpDuplicateChoice | null }): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:mcp:duplicates:choose', input),
    createCustomMcpServer: (
      config: import('../shared/customMcp').CustomMcpConfig,
    ): Promise<{ ok: true }> => ipcRenderer.invoke('maker:mcp:custom:create', config),
    updateCustomMcpServer: (
      config: import('../shared/customMcp').CustomMcpConfig,
    ): Promise<{ ok: true }> => ipcRenderer.invoke('maker:mcp:custom:update', config),
    deleteCustomMcpServer: (mcpId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:mcp:custom:delete', mcpId),
    refreshCustomMcpCodex: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:mcp:custom:refresh'),
    onMcpChanged: fanOutMakerMcpChanged,
    onProviderUpstreamError: fanOutMakerProviderUpstreamError,
    onAutoPermissionFallback: fanOutMakerAutoPermissionFallback,
    getSessionBackgroundActivity: (sessionId: string): Promise<{ active: boolean }> =>
      ipcRenderer.invoke('maker:session-background-activity', sessionId),
    listSessionBackgroundActivity: (): Promise<{ sessionIds: string[] }> =>
      ipcRenderer.invoke('maker:session-background-activity:list'),
    stopSessionBackgroundTasks: (sessionId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:session-background-tasks:stop', sessionId),
    onSessionBackgroundActivityChanged: fanOutMakerSessionBackgroundActivityChanged,
    listSessionBackgroundWork: (): Promise<{ sessionIds: string[] }> =>
      ipcRenderer.invoke('maker:session-background-work:list'),
    onSessionBackgroundWorkChanged: fanOutMakerSessionBackgroundWorkChanged,
    stopAgentTask: (sessionId: string, taskId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:agent-task:stop', sessionId, taskId),
    controlPiSubagent: (input: {
      sessionId: string;
      taskId: string;
      action: 'stop' | 'steer' | 'follow_up' | 'resume';
      message?: string;
      childId?: string;
    }): Promise<{ ok: boolean; controlled: number }> =>
      ipcRenderer.invoke('maker:pi-subagent:control', input),
    listSessionBackgroundTasks: (
      sessionId: string,
    ): Promise<{
      tasks: Array<{
        taskId: string;
        taskType?: string;
        toolUseId?: string;
        title?: string;
        provider?: 'pi' | 'claude-code';
        backgroundCommandKind?: 'work' | 'service';
      }>;
      pendingContinuations?: number;
    }> => ipcRenderer.invoke('maker:session-background-tasks:list', sessionId),
    providerOAuthLogin: (
      providerId: string,
      options?: { ownerId?: string; method?: 'browser' | 'device' | 'local' },
    ): Promise<{ ok: boolean; reason?: string }> =>
      ipcRenderer.invoke('maker:provider:oauth:login', providerId, options),
    providerOAuthLogout: (
      providerId: string,
      ownerScope?: { dataOwnerId: string | null; ownerGeneration: number },
      options?: CustomProviderUpdateOptions,
    ): Promise<CustomProviderUpdateResult> =>
      ipcRenderer.invoke('maker:provider:oauth:logout', providerId, ownerScope, options),
    providerOAuthCancel: (
      providerId: string,
      options?: { releaseOwner?: boolean; ownerId?: string },
    ): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:provider:oauth:cancel', providerId, options),
    importProviderFile: (): Promise<string | string[] | null> =>
      ipcRenderer.invoke('maker:provider:import:file'),
    scanLocalProviderImports: (): Promise<import('../shared/localProviderImport').LocalProviderImportScan> =>
      ipcRenderer.invoke('maker:provider:import:local-scan'),
    editLocalProviderImport: (id: string, input: import('../shared/localProviderImport').LocalProviderImportEdit): Promise<import('../shared/localProviderImport').LocalProviderImportItem> =>
      ipcRenderer.invoke('maker:provider:import:local-edit', id, input),
    previewProviderImport: (
      importId: string,
      targetProviderId?: string,
    ): Promise<import('../shared/providerImport').ProviderImportPreview> =>
      ipcRenderer.invoke('maker:provider:import:preview', importId, targetProviderId),
    confirmProviderImport: (
      importId: string,
      targetProviderId?: string,
      interrupt?: true,
    ): Promise<import('../shared/providerImport').ProviderImportConfirmResult> =>
      ipcRenderer.invoke('maker:provider:import:confirm', importId, targetProviderId, interrupt),
    cancelProviderImport: (importId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:provider:import:cancel', importId),
    onProviderOAuthProgress: fanOutMakerProviderOAuthProgress,
    syncModelVisibility: (
      dataOwnerId: string | null,
      ownerGeneration: number,
      map: Record<string, boolean>,
      policy?: import('../shared/modelVisibility').ModelVisibilityPolicy,
    ): Promise<void> =>
      ipcRenderer.invoke('maker:model-visibility:sync', dataOwnerId, ownerGeneration, map, policy),
    claimLegacyModelVisibilityOwner: (): ModelVisibilityLegacyOwnerClaim => {
      const value: unknown = ipcRenderer.sendSync('maker:model-visibility:legacy-owner-claim-sync');
      return isModelVisibilityLegacyOwnerClaim(value)
        ? value
        : {
            dataOwnerId: null,
            ownerGeneration: 0,
            canWriteOwnerScoped: false,
            claimed: false,
            claimedByOtherOwner: false,
            canInitialize: false,
          };
    },
    setModelDisable: (
      input:
        | { kind: 'model'; providerId: string; modelIds: string[]; disabled: boolean }
        | { kind: 'provider'; providerId: string; disabled: boolean; remoteDeviceId?: string }
        | { kind: 'provider-hidden'; providerId: string; hidden: boolean; remoteDeviceId?: string }
        | { kind: 'reset'; providerId: string },
    ): Promise<{ ok: true }> => ipcRenderer.invoke('maker:model-disable:set', input),
    setProviderOrder: (
      dataOwnerId: string | null,
      ownerGeneration: number,
      providerIds: string[],
    ): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:provider:order:set', {
        dataOwnerId,
        ownerGeneration,
        providerIds,
      }),
    getModelPriceOverride: (
      target: import('../shared/modelPriceOverride').ModelPriceOverrideTarget,
    ): Promise<import('../shared/modelPriceOverride').ModelPriceOverrideView> =>
      ipcRenderer.invoke('maker:model-price-override:get', target),
    setModelPriceOverride: (
      target: import('../shared/modelPriceOverride').ModelPriceOverrideTarget,
      desired: import('../shared/modelPriceOverride').ModelPriceOverrideDesiredQuote,
    ): Promise<import('../shared/modelPriceOverride').ModelPriceOverrideView> =>
      ipcRenderer.invoke('maker:model-price-override:set', target, desired),
    resetModelPriceOverride: (
      target: import('../shared/modelPriceOverride').ModelPriceOverrideTarget,
    ): Promise<import('../shared/modelPriceOverride').ModelPriceOverrideView> =>
      ipcRenderer.invoke('maker:model-price-override:reset', target),
    getModelImageInputOverride: (
      target: import('../shared/modelImageInputOverride').ModelImageInputTarget,
    ): Promise<import('../shared/modelImageInputOverride').ModelImageInputView> =>
      ipcRenderer.invoke('maker:model-image-input:get', target),
    setModelReasoningOverride: (
      target: import('../shared/modelContextLimit').ModelContextLimitTarget,
      value: import('../shared/modelReasoningOverride').ReasoningOverride | null,
      owner: import('../shared/modelImageInputOverride').ModelImageInputOwner,
    ): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:model-reasoning:set', target, value, owner),
    setModelImageInputOverride: (
      target: import('../shared/modelImageInputOverride').ModelImageInputTarget,
      value: boolean | null,
      owner: import('../shared/modelImageInputOverride').ModelImageInputOwner,
    ): Promise<import('../shared/modelImageInputOverride').ModelImageInputView> =>
      ipcRenderer.invoke('maker:model-image-input:set', target, value, owner),
    getModelContextLimit: (
      target: import('../shared/modelContextLimit').ModelContextLimitTarget,
    ): Promise<import('../shared/modelContextLimit').ModelContextLimitView> =>
      ipcRenderer.invoke('maker:model-context-limit:get', target),
    setModelCompaction: (
      target: import('../shared/modelContextLimit').ModelContextLimitTarget,
      pct: number | null,
      owner: import('../shared/modelContextLimit').ModelContextLimitOwner,
    ): Promise<import('../shared/modelContextLimit').ModelContextLimitView> =>
      ipcRenderer.invoke('maker:model-compaction:set', target, pct, owner),
    getSessionContextWindowBounds: (
      sessionId: string,
      route?: import('../shared/sessionContextWindowBounds').SessionContextWindowBoundsRoute,
    ): Promise<import('../shared/sessionContextWindowBounds').SessionContextWindowBounds | null> =>
      ipcRenderer.invoke('maker:get-context-window-bounds', sessionId, route),
    setModelContextLimit: (
      target: import('../shared/modelContextLimit').ModelContextLimitTarget,
      limit: number | null,
      owner: import('../shared/modelContextLimit').ModelContextLimitOwner,
    ): Promise<import('../shared/modelContextLimit').ModelContextLimitView> =>
      ipcRenderer.invoke('maker:model-context-limit:set', target, limit, owner),
    resetModelContextLimit: (
      target: import('../shared/modelContextLimit').ModelContextLimitTarget,
      owner: import('../shared/modelContextLimit').ModelContextLimitOwner,
    ): Promise<import('../shared/modelContextLimit').ModelContextLimitView> =>
      ipcRenderer.invoke('maker:model-context-limit:reset', target, owner),

    openSessionInNewWindow: (
      sessionId: string, deviceId?: string | null, messageClientId?: string | null,
    ): Promise<void> =>
      ipcRenderer.invoke('maker:open-session-in-new-window', sessionId, deviceId, messageClientId),
    openSessionInNewWindowIfDroppedOutside: (
      sessionId: string,
      deviceId?: string | null,
    ): Promise<boolean> =>
      ipcRenderer.invoke(
        'maker:open-session-in-new-window-if-dropped-outside',
        sessionId,
        deviceId,
      ),
    notifySecondaryWindowRendererReady: (): void =>
      ipcRenderer.send(SECONDARY_WINDOW_RENDERER_READY_CHANNEL),
    notifySecondaryWindowPresentationReady: (assignmentId: number): void =>
      ipcRenderer.send(SECONDARY_WINDOW_PRESENTATION_READY_CHANNEL, assignmentId),
    onSecondaryWindowAssign: (
      callback: (assignment: SecondaryWindowAssignment) => void,
    ): (() => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        assignment: SecondaryWindowAssignment,
      ) => callback(assignment);
      ipcRenderer.on(SECONDARY_WINDOW_ASSIGN_CHANNEL, handler);
      return () => ipcRenderer.removeListener(SECONDARY_WINDOW_ASSIGN_CHANNEL, handler);
    },
    claimSecondaryWindowRightSidebar: (
      sessionId: string,
    ): Promise<SecondaryWindowRightSidebarClaimResult> =>
      ipcRenderer.invoke(SECONDARY_WINDOW_CLAIM_RIGHT_SIDEBAR_CHANNEL, sessionId),
    handoffSecondaryWindowRightSidebar: (
      payload: SecondaryWindowRightSidebarHandoffPayload,
    ): Promise<boolean> =>
      ipcRenderer.invoke(SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL, payload),
    onSecondaryWindowYieldRightSidebar: (
      callback: (payload: SecondaryWindowYieldRightSidebarPayload) => void,
    ): (() => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: SecondaryWindowYieldRightSidebarPayload,
      ) => callback(payload);
      ipcRenderer.on(SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL, handler);
      return () =>
        ipcRenderer.removeListener(SECONDARY_WINDOW_YIELD_RIGHT_SIDEBAR_CHANNEL, handler);
    },
    onSecondaryWindowRightSidebarHandoff: (
      callback: (payload: SecondaryWindowRightSidebarHandoffPayload) => void,
    ): (() => void) => {
      const handler = (
        _event: Electron.IpcRendererEvent,
        payload: SecondaryWindowRightSidebarHandoffPayload,
      ) => callback(payload);
      ipcRenderer.on(SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL, handler);
      return () =>
        ipcRenderer.removeListener(SECONDARY_WINDOW_HANDOFF_RIGHT_SIDEBAR_CHANNEL, handler);
    },
    beginSessionDragPreview: (
      label: string,
      sessionId: string,
      deviceId: string | null | undefined,
      palette: SessionDragPreviewPalette,
    ): Promise<void> =>
      ipcRenderer.invoke('maker:session-drag-preview:start', label, sessionId, deviceId, palette),
    endSessionDragPreview: (dragEndAtMs?: number): void =>
      ipcRenderer.send('maker:session-drag-preview:end', dragEndAtMs),

    listDesktopCommands: (ctx?: {
      deviceId?: string;
    }): Promise<{
      success: boolean;
      error?: string;
      commands?: Array<{ kind: 'desktop'; name: string; description: string }>;
    }> => ipcRenderer.invoke('maker:list-desktop-commands', ctx),

    executeDesktopCommand: (
      name: string,
      ctx: {
        sessionId?: string;
        workingDir?: string;
        args?: string;
        deviceId?: string;
      } & import('../shared/cindyMakeDoctor').MakeDoctorCommandContext,
    ): Promise<{
      success: boolean;
      error?: string;
      doctorReport?: import('../shared/cindyMakeDoctor').MakeDoctorReport;
    }> => ipcRenderer.invoke('maker:execute-desktop-command', name, ctx),

    captureReviewAction: (sourceId: string, dataOwnerId: string, generation: number) => {
      const id = crypto.randomUUID();
      if (reviewActions.size >= 128) reviewActions.delete(reviewActions.keys().next().value!);
      reviewActions.set(id, ipcRenderer.invoke('maker:review:start', { capture: true, clientActionId: id, sequence: ++reviewActionSequence, sourceId, dataOwnerId, generation }).catch(() => null));
      return id;
    },
    startReview: (input: {
      reviewActionId?: string;
      sourceSessionId: string;
      focus?: string;
      attachments?: Array<{
        id: string;
        name: string;
        path: string;
        ext: string;
        size: number;
        category: 'image' | 'pdf' | 'text' | 'office' | 'file';
        mimeType: string;
        url?: string;
        originalName?: string;
        base64?: string;
      }>;
    }): Promise<{ ok: true; runId: string; reviewerSessionId: string }> =>
      process.argv.includes(HOST_CLIENT_MODE_ARGUMENT)
        ? Promise.resolve(input.reviewActionId && reviewActions.get(input.reviewActionId)).then(ticket => {
            if (!ticket) throw new Error('[PRECONDITION_FAILED] Review action expired');
            return ipcRenderer.invoke('maker:review:start', { ticket, request: input });
          })
        : ipcRenderer.invoke('maker:review:start', input),
    listAgentCommands: (
      agentKind: 'claude-code' | 'codex' | 'pi',
      params: {
        sessionId?: string;
        allowManagedPiPackagePreview?: boolean;
        forceReload?: boolean;
        paletteRefreshId?: string;
      } = {},
    ): Promise<{
      success: boolean;
      error?: string;
      commands?: Array<{ kind: 'agent-builtin'; name: string; description: string }>;
      runtimeStatus?: import('../shared/piPackages').PiPackageCommandRuntimeStatus;
    }> => ipcRenderer.invoke('maker:list-agent-commands', agentKind, params),

    listAgentSkills: (
      agentKind: 'claude-code' | 'codex' | 'pi' | 'acp',
      params: {
        workingDir?: string;
        remoteHostId?: string;
        forceReload?: boolean;
        paletteRefreshId?: string;
        sessionId?: string;
      },
    ): Promise<{
      success: boolean;
      error?: string;
      skills?: Array<{
        kind: 'agent-skill';
        name: string;
        description?: string;
        source: 'user' | 'skill';
        path?: string;
        scope?: string;
        enabled?: boolean;
        runtimeStatus?: 'discovered' | 'approved' | 'loaded' | 'failed' | 'unknown';
        runtimeCommandName?: string;
      }>;
    }> => ipcRenderer.invoke('maker:list-agent-skills', agentKind, params),

    listPiPackages: (): Promise<import('../shared/piPackages').PiPackageListResult> =>
      ipcRenderer.invoke('maker:pi-packages:list'),

    mutatePiPackage: (
      request: import('../shared/piPackages').PiPackageMutationRequest,
    ): Promise<import('../shared/piPackages').PiPackageMutationResult> =>
      ipcRenderer.invoke('maker:pi-packages:mutate', request),

    onPiPackagesChanged: fanOutMakerPiPackagesChanged,

    onDesktopCommandTriggered: (
      handler: (payload: {
        command: string;
        ownerStamp?: import('../shared/dataOwnerPush').DataOwnerPushStamp;
        doctorReport?: import('../shared/cindyMakeDoctor').MakeDoctorReport;
        sessionId?: string;
        workingDir?: string;
        args?: string;
        result?: {
          cmdLine: string;
          cwd: string;
          exitCode: number;
          stdout: string;
          stderr: string;
          elapsedMs: number;
          timedOut: boolean;
          spawnError?: string;
        };
        error?: string;
        goalAction?: 'set' | 'cleared' | 'open-dialog';
      }) => void,
    ): (() => void) => {
      const channel = 'maker:desktop-command-triggered';
      const listener = (_e: Electron.IpcRendererEvent, payload: unknown) => {
        if (!payload || typeof payload !== 'object') return;
        handler(payload as Parameters<typeof handler>[0]);
      };
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },

    setGoal: (input: {
      sessionId: string;
      objective: string;
      limits?: {
        maxTurns: number | null;
        budgetTokens: number | null;
        noProgressLimit: number | null;
      };
    }): Promise<{ ok: boolean }> => ipcRenderer.invoke('maker:goal:set', input),
    clearGoal: (sessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('maker:goal:clear', sessionId),
    pauseGoal: (sessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('maker:goal:pause', sessionId),
    resumeGoal: (sessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('maker:goal:resume', sessionId),
    updateGoal: (
      sessionId: string,
      patch: {
        objective?: string;
        maxTurns?: number | null;
        budgetTokens?: number | null;
        noProgressLimit?: number | null;
      },
    ): Promise<{ ok: boolean }> => ipcRenderer.invoke('maker:goal:update', { sessionId, patch }),
    getGoalStatus: (
      sessionId: string,
    ): Promise<{
      sessionId: string;
      status: 'active' | 'paused' | 'blocked' | 'complete' | 'budgetLimited' | 'usageLimited';
      objective: string;
      turnsUsed: number;
      tokensUsed: number;
      maxTurns: number | null;
      noProgressLimit: number | null;
      budgetTokens: number | null;
      usageResetAt: number | null;
      lastReason: string | null;
    } | null> => ipcRenderer.invoke('maker:goal:get-status', sessionId),
    onGoalStatusChanged: fanOutGoalStatusChanged,

    scanAtResources: (
      agentKind: 'claude-code' | 'codex' | 'pi',
      params: { workingDir: string; cap?: number; query?: string },
      requestSource?: string,
    ): Promise<{
      success: boolean;
      error?: string;
      items?: Array<
        | { type: 'file'; name: string; relPath: string; description?: string }
        | { type: 'dir'; name: string; relPath: string; description?: string }
        | { type: 'agent'; name: string; relPath: string; description?: string }
      >;
      truncated?: boolean;
    }> => ipcRenderer.invoke('maker:scan-at-resources', agentKind, params, ...(requestSource ? [requestSource] : [])),

    listAtContext: (params: {
      sessionId?: string;
      workingDir?: string;
      query?: string;
      limit?: number;
    }): Promise<{
      success: true;
      browserTabs: Array<{ tabId: string; title: string; url: string }>;
      desktopWindows: Array<{
        windowId: number;
        pid: number;
        appName: string;
        title: string;
      }>;
      unavailable: Array<'browser-tabs' | 'desktop-windows'>;
    }> => ipcRenderer.invoke('maker:at-context:list', params),

    resolveWorkspaceKind: (workingDir: string): Promise<'project' | 'dialogue'> =>
      ipcRenderer.invoke('maker:resolve-session-workspace-kind', workingDir),

    createSession: (opts: {
      id?: string;
      agentKind: 'claude-code' | 'codex' | 'pi';
      workingDir: string;
      model: string;
      title?: string;
      parentSessionId?: string;
      orcaRole?: 'lead' | 'worker' | null;
      effort?: string;
      fastMode?: boolean | 'ultrafast';
      permissionMode?: string;
      planMode?: boolean;
      systemPrompt?: string;
      userPrompt?: string;
      makerMemoryEnabled?: boolean;
      displayReasoning?: 'off' | 'summarized' | 'full';
      remoteHostId?: string;
      vendorOptions?: Record<string, unknown>;
    }): Promise<{
      sessionId: string;
      agentKind: string;
      workDir: string;
      capabilities: unknown;
      usedProjectContext?: boolean;
    }> => ipcRenderer.invoke('maker:create-session', opts),

    markOrcaRole: (sessionId: string, role: 'lead' | 'worker'): Promise<void> =>
      ipcRenderer.invoke('maker:mark-orca-role', sessionId, role),

    enableOrca: (
      leadSessionId: string,
      opts: {
        modelGroup?: string;
        routeTaskEffort?: string | null;
        workerAgent: 'claude-code' | 'codex';
        delegateTask?: string;
        role?: string;
        label?: string;
        model?: string;
        effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
        fast?: boolean | 'ultrafast';
        providerId?: string | null;
        workerPermissionMode?: 'auto' | 'bypassPermissions';
        deferDelegateTask?: boolean;
        executionDeviceId?: string;
        workingDir?: string;
        worktree?: import('../shared/orca-worker-project').WorkerWorktreeRequest;
        projectPath?: string;
        workerDialogue?: true;
        agentDeviceId?: string | null;
        botId?: string;
        leadBotId?: string;
        sourceSessionId?: string;
        carrySourceContext?: boolean;
      },
    ): Promise<{
      teamId: string;
      workerSessionId: string;
      workerId: string;
      dispatched: boolean;
      workerPermissionMode: 'auto' | 'bypassPermissions';
      uiAssignmentSnapshotBeforeMs: number;
    }> => ipcRenderer.invoke('maker:session:enable-orca', leadSessionId, opts),

    dispatchOrcaUiAssignment: (
      leadSessionId: string,
      workerSessionId: string,
      initialTask: string,
      snapshotBeforeMs: number,
      waitForLeadHistory: boolean,
    ): Promise<unknown> =>
      ipcRenderer.invoke(
        'maker:worker:dispatch-ui-assignment',
        leadSessionId,
        workerSessionId,
        initialTask,
        snapshotBeforeMs,
        waitForLeadHistory,
      ),

    disableOrca: (leadSessionId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:session:disable-orca', leadSessionId),

    send: (
      sessionId: string,
      message:
        string | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> },
      createOpts?: {
        agentKind: 'claude-code' | 'codex' | 'pi';
        workingDir: string;
        model: string;
        orcaRole?: 'lead' | 'worker' | null;
        effort?: string;
        fastMode?: boolean | 'ultrafast';
        permissionMode?: string;
        planMode?: boolean;
        userPrompt?: string;
        makerMemoryEnabled?: boolean;
        displayReasoning?: 'off' | 'summarized' | 'full';
        vendorOptions?: Record<string, unknown>;
        resumeSessionId?: string;
      },
      sendOpts?: {
        messageUuid?: string;
        userName?: string;
        throwOnStartFailure?: boolean;
        ackInterruptedTurnOnDispatch?: boolean;
      },
    ): Promise<{ accepted: true } | { accepted: false; reason?: string }> =>
      ipcRenderer.invoke('maker:send', sessionId, message, createOpts, sendOpts),

    steer: (
      sessionId: string,
      message:
        string | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> },
      sendOpts?: {
        messageUuid?: string;
        userName?: string;
      },
    ): Promise<void> => ipcRenderer.invoke('maker:steer', sessionId, message, sendOpts),

    getContextUsage: (
      sessionId: string,
      createOpts?: {
        agentKind: 'claude-code' | 'codex' | 'pi';
        workingDir: string;
        model: string;
        orcaRole?: 'lead' | 'worker' | null;
        effort?: string;
        fastMode?: boolean | 'ultrafast';
        permissionMode?: string;
        planMode?: boolean;
        userPrompt?: string;
        makerMemoryEnabled?: boolean;
        extraDirs?: string[];
        writableDirs?: string[];
        displayReasoning?: 'off' | 'summarized' | 'full';
        vendorOptions?: Record<string, unknown>;
        remoteHostId?: string;
        resumeSessionId?: string;
      },
    ): Promise<import('@cindy/maker-core').ContextUsageData> =>
      ipcRenderer.invoke('maker:get-context-usage', sessionId, createOpts),

    getContextBreakdown: (
      sessionId: string,
      opts?: { reportedContextTokens?: number; reportedContextWindow?: number },
    ): Promise<import('../shared/contextBreakdown.js').ContextBreakdownResult | null> =>
      ipcRenderer.invoke('maker:get-context-breakdown', sessionId, opts),

    getSessionTurnActive: (sessionId: string): Promise<{ inTurn: boolean }> =>
      ipcRenderer.invoke('maker:session:turn-active', sessionId),

    abortSession: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke('maker:abort-session', sessionId),

    closeSession: (sessionId: string, opts?: { preserveWorkspace?: boolean; onlyIfIdle?: boolean }): Promise<void> =>
      ipcRenderer.invoke('maker:close-session', sessionId, opts),

    deleteMessage: (
      sessionId: string,
      clientId: string,
    ): Promise<{ sessionId: string; clientId: string; clientIds: string[] }> =>
      ipcRenderer.invoke('maker:message:delete', sessionId, clientId),

    listActive: (): Promise<
      Array<{
        sessionId: string;
        agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
        workDir: string;
        capabilities: unknown;
        isTurnRunning: boolean;
      }>
    > => ipcRenderer.invoke('maker:list-active'),

    resolveInteraction: (
      requestId: string,
      decision: Record<string, unknown>,
    ): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('maker:resolve-interaction', requestId, decision),

    assistPluginOauth: (request: LocalPluginOauthRequest): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('plugin-oauth:assist', request),
    submitRemotePluginSecret: (request: LocalPluginSecretRequest): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('plugin-oauth:submit-secret', request),
    submitRemotePluginConnection: (
      request: import('../shared/pluginOauth').LocalPluginConnectionRequest,
    ): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('plugin-oauth:submit-connection', request),

    pluginOauthDeviceCode: (
      request: import('../shared/pluginOauthDeviceCode').PluginOauthDeviceCodeRequest,
    ): Promise<import('../shared/pluginOauthDeviceCode').PluginOauthDeviceCodeView | null> =>
      ipcRenderer.invoke('plugin-oauth:device-code', request),

    submitInputHandoff: (requestId: string, submission: unknown): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('input-handoff:submit', requestId, submission),
    submitRemoteInputHandoff: (
      request: import('../shared/pluginOauth').LocalInputHandoffRequest,
    ): Promise<{ accepted: boolean }> => ipcRenderer.invoke('plugin-oauth:submit-input', request),
    getInputHandoffPicture: (
      requestId: string,
      revision: number,
    ): Promise<import('@cindy/device-link').InputHandoffPicture | null> =>
      ipcRenderer.invoke('input-handoff:picture', requestId, revision),
    raiseInputHandoff: (requestId: string): Promise<boolean> =>
      ipcRenderer.invoke('input-handoff:raise', requestId),
    openRemoteInputHandoffPicture: (
      request: import('../shared/pluginOauth').LocalInputHandoffPictureRequest,
    ): Promise<{ token: string; picture: import('@cindy/device-link').InputHandoffPicture }> =>
      ipcRenderer.invoke('plugin-oauth:open-input-picture', request),
    answerRemoteInputHandoffPicture: (
      token: string,
      submission: unknown,
    ): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('plugin-oauth:answer-input-picture', { token, submission }),

    submitPluginSetupInline: (request: {
      requestId: string;
      actionId: string;
      expectedRevision: number;
      value: string;
    }): Promise<void> => ipcRenderer.invoke('maker:plugin-setup:submit-inline', request),

    getPendingInteractions: (
      sessionId: string,
    ): Promise<
      Array<{
        request: { kind: string; requestId: string; [k: string]: unknown };
        persistId?: string;
      }>
    > => ipcRenderer.invoke('maker:get-pending-interactions', sessionId),

    setModel: (
      sessionId: string,
      model: string,
      providerId?: string | null,
      expectedAgentSwitchRevision?: number,
      selection?: { effort: string | null; fastMode: boolean | 'ultrafast'; thinking?: boolean; taskChoice?: true },
    ): Promise<{ deferred: boolean; superseded?: boolean } | undefined> =>
      ipcRenderer.invoke(
        'maker:set-model',
        sessionId,
        model,
        providerId,
        expectedAgentSwitchRevision,
        selection,
      ),
    withdrawFailedAgentSwitch: (sessionId: string, token: string): Promise<boolean> =>
      ipcRenderer.invoke('maker:withdraw-failed-agent-switch', sessionId, token),
    switchSessionAgent: (
      sessionId: string,
      targetAgentKind: 'claude-code' | 'codex' | 'pi' | 'acp',
      model: string,
      providerId?: string | null,
      effort?: string,
      fastMode?: boolean | 'ultrafast',
      options?: { agentDeviceId?: string | null; confirmedContextWindow?: number },
      thinking?: boolean,
    ): Promise<{
      switched: boolean;
      agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
      model: string;
      engineReady: boolean;
      deferred?: boolean;
      sameEngineRevision?: number;
      pendingSwitchRevision?: number;
      sameEngineSuperseded?: boolean;
    }> =>
      options || thinking !== undefined
        ? ipcRenderer.invoke(
            'maker:switch-session-agent',
            sessionId,
            targetAgentKind,
            model,
            providerId,
            effort,
            fastMode,
            options,
            thinking,
          )
        : ipcRenderer.invoke(
            'maker:switch-session-agent',
            sessionId,
            targetAgentKind,
            model,
            providerId,
            effort,
            fastMode,
          ),
    getSessionAgentSwitchIntent: (
      sessionId: string,
    ): Promise<{
      targetAgentKind: 'claude-code' | 'codex' | 'pi';
      model: string;
      providerId: string | null;
      effort?: string;
      fastMode?: boolean | 'ultrafast';
    } | null> => ipcRenderer.invoke('maker:get-session-agent-switch-intent', sessionId),
    setEffort: (sessionId: string, effort: string, options?: { taskChoice?: true }): Promise<void> =>
      options ? ipcRenderer.invoke('maker:set-effort', sessionId, effort, options) : ipcRenderer.invoke('maker:set-effort', sessionId, effort),
    prewarmSession: (sessionId: string, createOpts: unknown): Promise<{ accepted: boolean; piRuntimePrepared?: true }> =>
      ipcRenderer.invoke('maker:session:prewarm', sessionId, createOpts),
    discardProvisionalSession: (sessionId: string): Promise<{ discarded: boolean; remaining?: boolean }> =>
      ipcRenderer.invoke('maker:session:discard-provisional', sessionId),
    commitProvisionalSession: (sessionId: string): Promise<{ committed: boolean }> =>
      ipcRenderer.invoke('maker:session:commit-provisional', sessionId),
    setPermissionMode: (sessionId: string, mode: string): Promise<void> =>
      ipcRenderer.invoke('maker:set-permission-mode', sessionId, mode),
    getPluginWriteAccessRecovery: (sessionId: string): Promise<{available: boolean}> =>
      ipcRenderer.invoke('maker:get-plugin-write-access-recovery', sessionId),
    retryPluginWriteAccess: (sessionId: string): Promise<{granted: boolean; mode?: 'acceptEdits' | 'auto' | 'bypassPermissions'}> =>
      ipcRenderer.invoke('maker:retry-plugin-write-access', sessionId),
    setFastMode: (sessionId: string, enabled: boolean | 'ultrafast'): Promise<void> =>
      ipcRenderer.invoke('maker:set-fast-mode', sessionId, enabled),
    setThinkingEnabled: (sessionId: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke('maker:set-thinking-enabled', sessionId, enabled),
    setPlanMode: (sessionId: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke('maker:set-plan-mode', sessionId, enabled),
    setContextWindowBudget: (sessionId: string, budget: number | null): Promise<void> =>
      ipcRenderer.invoke('maker:set-context-window-budget', sessionId, budget),
    exportSessionHtml: (sessionId: string): Promise<string | null> =>
      ipcRenderer.invoke('maker:export-session-html', sessionId),
    compactSession: (
      sessionId: string,
      instructions?: string,
    ): Promise<{ tokensBefore?: number; estimatedTokensAfter?: number; noop?: boolean } | null> =>
      ipcRenderer.invoke('maker:compact-session', sessionId, instructions),
    getSessionTree: (sessionId: string) => ipcRenderer.invoke('maker:get-session-tree', sessionId),
    navigateSessionTree: (
      sessionId: string,
      entryId: string,
      options?: { summarize?: boolean; customInstructions?: string },
    ) => ipcRenderer.invoke('maker:navigate-session-tree', sessionId, entryId, options),
    setExtraDirs: (sessionId: string, dirs: string[]): Promise<string[] | undefined> =>
      ipcRenderer.invoke('maker:set-extra-dirs', sessionId, dirs),
    setWritableDirs: (sessionId: string, dirs: string[]): Promise<string[] | undefined> =>
      ipcRenderer.invoke('maker:set-writable-dirs', sessionId, dirs),

    memoryGet: (
      agentKind: 'claude-code' | 'codex',
    ): Promise<{
      enabled: boolean;
      source: 'agent-default' | 'host-runtime' | 'user-config';
      stats?: { entryCount?: number; sizeBytes?: number; storagePath?: string };
    }> => ipcRenderer.invoke('maker:memory:get', agentKind),
    memorySet: (
      agentKind: 'claude-code' | 'codex',
      enabled: boolean,
    ): Promise<{
      effective: 'immediate' | 'next-session';
      isCustomized: boolean;
      customizedKeys: string[];
      defaults: { maker: boolean; claudeCode: boolean; codex: boolean };
    }> => ipcRenderer.invoke('maker:memory:set', agentKind, enabled),
    memoryReset: (
      agentKind: 'claude-code' | 'codex',
    ): Promise<{
      removedEntries?: number;
      removedBytes?: number;
    }> => ipcRenderer.invoke('maker:memory:reset', agentKind),

    makerMemorySetEnabled: (
      enabled: boolean,
    ): Promise<{
      effective: 'next-session';
      isCustomized: boolean;
      customizedKeys: string[];
      defaults: { maker: boolean; claudeCode: boolean; codex: boolean };
      codexRestartDeferred: boolean;
    }> => ipcRenderer.invoke('maker:maker-memory:set-enabled', enabled),

    makerMemoryReset: (): Promise<{ removedCount: number }> =>
      ipcRenderer.invoke('maker:maker-memory:reset'),

    memoryEntries: {
      scopes: (task?: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:memory-entries:scopes', task),
      list: (scopeKey: string, query?: string): Promise<unknown> =>
        ipcRenderer.invoke('maker:memory-entries:list', scopeKey, query),
      read: (scopeKey: string, filename: string): Promise<unknown> =>
        ipcRenderer.invoke('maker:memory-entries:read', scopeKey, filename),
      update: (body: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:memory-entries:update', body),
      delete: (body: unknown): Promise<void> =>
        ipcRenderer.invoke('maker:memory-entries:delete', body),
    },

    memoryGetSettings: (): Promise<{
      maker: boolean;
      claudeCode: boolean;
      codex: boolean;
      legacyMigrationPending?: boolean;
    }> => ipcRenderer.invoke('maker:memory:get-settings'),
    memoryGetSettingsState: (): Promise<{
      legacyMigrationPending?: boolean;
      maker: boolean;
      claudeCode: boolean;
      codex: boolean;
      isCustomized: boolean;
      customizedKeys: string[];
      defaults: { maker: boolean; claudeCode: boolean; codex: boolean };
    }> => ipcRenderer.invoke('maker:memory:get-settings-state'),
    memoryPreserveLegacyMakerDisabled: (
      legacyRendererValue: boolean | null,
      expectedOwnerId?: string,
    ): Promise<{
      maker: boolean;
      claudeCode: boolean;
      codex: boolean;
    }> => ipcRenderer.invoke('maker:memory:preserve-legacy-maker-disabled', legacyRendererValue,
      ...(expectedOwnerId === undefined ? [] : [expectedOwnerId])),
    memoryResetSettings: (): Promise<{
      maker: boolean;
      claudeCode: boolean;
      codex: boolean;
      isCustomized: boolean;
      customizedKeys: string[];
      defaults: { maker: boolean; claudeCode: boolean; codex: boolean };
      codexRestartDeferred: boolean;
    }> => ipcRenderer.invoke('maker:memory:reset-settings'),
    memoryTidyStatus: (): Promise<{
      cadence: 'weekly' | 'biweekly' | 'monthly' | 'off';
      isCustomCadence: boolean;
      running: boolean;
      undoing?: boolean;
      lastRunAt: number | null;
      lastOutcome: 'idle' | 'updated' | 'skipped' | 'error' | null;
      lastSummary: string;
      lastTouchedBots: string[];
      nextEligibleAt: number | null;
      recentRuns?: Array<{
        id?: string;
        trigger: 'manual' | 'scheduled';
        startedAt: number;
        finishedAt: number;
        outcome: 'idle' | 'updated' | 'error';
        reason?: 'usage-limited' | 'timeout' | 'not-ready' | 'no-model' | 'failed';
        changeStatus?: 'recorded' | 'unavailable';
        changedFileCount?: number;
        undoableFileCount?: number;
        undoneAt?: number;
      }>;
    }> => ipcRenderer.invoke('maker:memory:tidy-status'),
    memoryTidySetCadence: (
      cadence: 'weekly' | 'biweekly' | 'monthly' | 'off' | null,
    ): Promise<{
      cadence: 'weekly' | 'biweekly' | 'monthly' | 'off';
      isCustomCadence: boolean;
      running: boolean;
      undoing?: boolean;
      lastRunAt: number | null;
      lastOutcome: 'idle' | 'updated' | 'skipped' | 'error' | null;
      lastSummary: string;
      lastTouchedBots: string[];
      nextEligibleAt: number | null;
      recentRuns?: Array<{
        id?: string;
        trigger: 'manual' | 'scheduled';
        startedAt: number;
        finishedAt: number;
        outcome: 'idle' | 'updated' | 'error';
        reason?: 'usage-limited' | 'timeout' | 'not-ready' | 'no-model' | 'failed';
        changeStatus?: 'recorded' | 'unavailable';
        changedFileCount?: number;
        undoableFileCount?: number;
        undoneAt?: number;
      }>;
    }> => ipcRenderer.invoke('maker:memory:tidy-set-cadence', cadence),
    memoryTidyRun: (): Promise<{
      outcome: 'idle' | 'updated' | 'skipped' | 'error';
      summary: string;
      touchedBots: string[];
    }> => ipcRenderer.invoke('maker:memory:tidy-run'),
    memoryTidyRunDetail: (runId: string): Promise<{
      runId: string;
      startedAt: number;
      finishedAt: number;
      bots: Array<{
        botId: string;
        displayName: string;
        concurrentActivity: boolean;
        files: Array<{
          relativePath: string;
          status: 'added' | 'modified' | 'deleted';
          beforeContent?: string;
          afterContent?: string;
          tooLarge?: boolean;
          unrecorded?: boolean;
          undoable: boolean;
        }>;
      }>;
      undo?: {
        undoneAt: number;
        restoredCount: number;
        skippedCount: number;
        skippedFiles: Array<{
          botId: string;
          displayName: string;
          relativePath: string;
          reason:
            | 'modified-after-tidy'
            | 'missing-after-tidy'
            | 'exists-after-delete'
            | 'symlink'
            | 'invalid-path'
            | 'too-large'
            | 'unrecorded'
            | 'concurrent-activity'
            | 'bot-missing'
            | 'workspace-missing'
            | 'write-failed';
        }>;
      };
    } | null> => ipcRenderer.invoke('maker:memory:tidy-run-detail', runId),
    memoryTidyRunUndo: (runId: string): Promise<{
      runId: string;
      status: 'undone' | 'already-undone' | 'none-restored' | 'not-found' | 'not-undoable' | 'busy';
      undoneAt: number | null;
      restoredCount: number;
      skippedCount: number;
      skippedFiles: Array<{
        botId: string;
        displayName: string;
        relativePath: string;
        reason:
          | 'modified-after-tidy'
          | 'missing-after-tidy'
          | 'exists-after-delete'
          | 'symlink'
          | 'invalid-path'
          | 'too-large'
          | 'unrecorded'
          | 'concurrent-activity'
          | 'bot-missing'
          | 'workspace-missing'
          | 'write-failed';
      }>;
      blockedReason?:
        | 'bot-missing'
        | 'workspace-missing'
        | 'concurrent-activity'
        | 'too-large'
        | 'unrecorded'
        | 'tidy-running'
        | 'undo-running';
    }> => ipcRenderer.invoke('maker:memory:tidy-run-undo', runId),

    imDefaultSettingsGet: (channel?: ImDefaultSettingsChannel): Promise<ImDefaultSettingsState> =>
      ipcRenderer.invoke('maker:im-default-settings:get', channel),
    imDefaultSettingsSet: (
      patch: ImDefaultSettingsPatch,
      channel?: ImDefaultSettingsChannel,
    ): Promise<ImDefaultSettingsState> =>
      ipcRenderer.invoke('maker:im-default-settings:set', patch, channel),
    imDefaultSettingsReset: (channel?: ImDefaultSettingsChannel): Promise<ImDefaultSettingsState> =>
      ipcRenderer.invoke('maker:im-default-settings:reset', channel),
    imChatSettingsList: (
      channel: ImChatSettingsChannel,
      options?: { refresh?: boolean; summary?: boolean; connectionId?: string | null },
    ): Promise<ImChatSettingsList> =>
      ipcRenderer.invoke('maker:im-chat-settings:list', channel, {
        refresh: options?.refresh === true,
        summary: options?.summary === true,
        ...(options?.connectionId ? { connectionId: options.connectionId } : {}),
      }),
    imChatSettingsSet: (
      channel: ImChatSettingsChannel,
      chatId: string,
      patch: ImChatSettingsPatch,
      name: string | null,
      connectionId?: string | null,
    ): Promise<ImChatSettingsView> =>
      connectionId
        ? ipcRenderer.invoke('maker:im-chat-settings:set', channel, chatId, patch, name, connectionId)
        : ipcRenderer.invoke('maker:im-chat-settings:set', channel, chatId, patch, name),
    imChatSettingsResumeMembers: (
      channel: ImChatSettingsChannel,
      chatId: string,
      name: string | null,
      connectionId?: string | null,
    ): Promise<ImChatSettingsView> =>
      connectionId
        ? ipcRenderer.invoke('maker:im-chat-settings:resume-members', channel, chatId, name, connectionId)
        : ipcRenderer.invoke('maker:im-chat-settings:resume-members', channel, chatId, name),
    imExistingTasksList: (): Promise<ImExistingTasksView> =>
      ipcRenderer.invoke('maker:im-existing-tasks:list'),
    imExistingTasksFollowDefault: (sessionIds: string[]): Promise<ImExistingTasksFollowResult> =>
      ipcRenderer.invoke('maker:im-existing-tasks:follow-default', { sessionIds }),

    subagentModelSettingsGet: (): Promise<SubagentModelSettingsState> =>
      ipcRenderer.invoke('maker:subagent-model-settings:get'),
    subagentModelSettingsSet: (
      patch: SubagentModelSettingsPatch,
    ): Promise<SubagentModelSettingsWriteResult> =>
      ipcRenderer.invoke('maker:subagent-model-settings:set', patch),
    subagentModelSettingsReset: (): Promise<SubagentModelSettingsWriteResult> =>
      ipcRenderer.invoke('maker:subagent-model-settings:reset'),

    auxiliaryModelSettingsGet: (): Promise<AuxiliaryModelSettingsState> =>
      ipcRenderer.invoke('maker:auxiliary-model-settings:get'),
    auxiliaryModelSettingsSet: (
      patch: AuxiliaryModelSettingsPatch,
    ): Promise<import('../shared/auxiliaryModelSettings').AuxiliaryModelSaveResult> =>
      ipcRenderer.invoke('maker:auxiliary-model-settings:set', patch),
    auxiliaryModelSettingsTest: (
      patch: AuxiliaryModelSettingsPatch,
    ): Promise<import('../shared/auxiliaryModelSettings').AuxiliaryModelSettingsTestResult> =>
      ipcRenderer.invoke('maker:auxiliary-model-settings:test', patch),
    auxiliaryModelHealthDismiss: (sessionId: string, noticeId: number): Promise<void> =>
      ipcRenderer.invoke('maker:auxiliary-model-health:dismiss', sessionId, noticeId),
    auxiliaryModelRouteHealthGet: (sessionId?: string): Promise<import('../shared/auxiliaryModelHealth').AuxiliaryModelHealthSnapshot[]> =>
      ipcRenderer.invoke('maker:auxiliary-model-route-health:get', sessionId),
    onAuxiliaryModelHealthChanged: fanOutMakerAuxiliaryModelHealthChanged,
    auxiliaryModelHealthGet: (): Promise<AuxiliaryModelHealth> =>
      ipcRenderer.invoke('maker:auxiliary-model-health:get'),

    agentResourceSettingsGet: (): Promise<unknown> =>
      ipcRenderer.invoke('maker:agent-resource-settings:get'),
    agentResourceSettingsSet: (key: string, value: number | string | boolean): Promise<unknown> =>
      ipcRenderer.invoke('maker:agent-resource-settings:set', { key, value }),
    agentResourceSettingsReset: (): Promise<unknown> =>
      ipcRenderer.invoke('maker:agent-resource-settings:reset'),

    silentEncryptedRetryGet: (): Promise<{
      enabled: boolean;
      isCustomized?: boolean;
      defaultEnabled?: boolean;
    }> => ipcRenderer.invoke('maker:silent-encrypted-retry:get'),
    silentEncryptedRetrySet: (
      enabled: boolean,
    ): Promise<{
      enabled: boolean;
      isCustomized: boolean;
      defaultEnabled: boolean;
      effective: 'immediate';
    }> => ipcRenderer.invoke('maker:silent-encrypted-retry:set', enabled),
    silentEncryptedRetryReset: (): Promise<{
      enabled: boolean;
      isCustomized: boolean;
      defaultEnabled: boolean;
      effective: 'immediate';
    }> => ipcRenderer.invoke('maker:silent-encrypted-retry:reset'),
    sessionRuntimeFallbackGet: (): Promise<{
      enabled: boolean;
      isCustomized?: boolean;
      defaultEnabled?: boolean;
    }> => ipcRenderer.invoke('maker:session-runtime-fallback:get'),
    sessionRuntimeFallbackSet: (
      enabled: boolean,
    ): Promise<{
      enabled: boolean;
      isCustomized: boolean;
      defaultEnabled: boolean;
      effective: 'immediate';
    }> => ipcRenderer.invoke('maker:session-runtime-fallback:set', enabled),
    sessionRuntimeFallbackReset: (): Promise<{
      enabled: boolean;
      isCustomized: boolean;
      defaultEnabled: boolean;
      effective: 'immediate';
    }> => ipcRenderer.invoke('maker:session-runtime-fallback:reset'),

    codexCompactionGet: (): Promise<{ enabled: boolean; isCustomized: boolean }> =>
      ipcRenderer.invoke('maker:codex-compaction:get'),
    codexCompactionSet: (
      enabled: boolean | null,
      owner: { dataOwnerId: string | null; ownerGeneration: number },
    ): Promise<{ enabled: boolean; isCustomized: boolean }> =>
      ipcRenderer.invoke('maker:codex-compaction:set', enabled, owner),
    compactionGetPct: (): Promise<number> => ipcRenderer.invoke('maker:compaction:get-pct'),
    compactionGetState: (): Promise<{ pct: number; isCustomized: boolean; defaultPct: number }> =>
      ipcRenderer.invoke('maker:compaction:get-state'),
    compactionSetPct: (
      pct: number,
      owner: { dataOwnerId: string | null; ownerGeneration: number },
    ): Promise<{ pct: number; isCustomized: boolean; defaultPct: number }> =>
      ipcRenderer.invoke('maker:compaction:set-pct', pct, owner),
    compactionResetPct: (owner: {
      dataOwnerId: string | null;
      ownerGeneration: number;
    }): Promise<{ pct: number; isCustomized: boolean; defaultPct: number }> =>
      ipcRenderer.invoke('maker:compaction:reset-pct', owner),

    piCompactionGetPct: (): Promise<number> => ipcRenderer.invoke('maker:pi-compaction:get-pct'),
    piCompactionGetState: (): Promise<{ pct: number; isCustomized: boolean; defaultPct: number }> =>
      ipcRenderer.invoke('maker:pi-compaction:get-state'),
    piCompactionSetPct: (
      pct: number,
      owner: { dataOwnerId: string | null; ownerGeneration: number },
    ): Promise<{ pct: number; isCustomized: boolean; defaultPct: number }> =>
      ipcRenderer.invoke('maker:pi-compaction:set-pct', pct, owner),
    piCompactionResetPct: (owner: {
      dataOwnerId: string | null;
      ownerGeneration: number;
    }): Promise<{ pct: number; isCustomized: boolean; defaultPct: number }> =>
      ipcRenderer.invoke('maker:pi-compaction:reset-pct', owner),

    lspModeGet: (): Promise<{ enabled: boolean }> => ipcRenderer.invoke('maker:lsp-mode:get'),
    lspModeSet: (enabled: boolean): Promise<{ effective: 'next-session' }> =>
      ipcRenderer.invoke('maker:lsp-mode:set', enabled),

    chatEmbeddingGet: (): Promise<{
      enabled: boolean;
      isCustomized?: boolean;
      defaultEnabled?: boolean;
      available?: boolean;
      configuredEnabled?: boolean;
    }> => ipcRenderer.invoke('maker:chat-embedding:get'),
    onChatEmbeddingChanged: fanOutMakerChatEmbeddingChanged,
    chatEmbeddingSet: (
      enabled: boolean,
      owner: { dataOwnerId: string | null; ownerGeneration: number },
    ): Promise<{ enabled: boolean; isCustomized: boolean; defaultEnabled: boolean; available?: boolean; configuredEnabled?: boolean }> =>
      ipcRenderer.invoke('maker:chat-embedding:set', enabled, owner),
    chatEmbeddingReset: (owner: {
      dataOwnerId: string | null;
      ownerGeneration: number;
    }): Promise<{
      enabled: boolean;
      isCustomized: boolean;
      defaultEnabled: boolean;
      available?: boolean;
      configuredEnabled?: boolean;
    }> => ipcRenderer.invoke('maker:chat-embedding:reset', owner),

    gitSafetyGet: (): Promise<{
      mode: 'off' | 'existing-git' | 'all-projects';
      autoSnapshotEnabled: boolean;
      autoInitProjectGit: boolean;
      isCustomized: boolean;
      defaultMode: 'off' | 'existing-git' | 'all-projects';
      defaultAutoSnapshotEnabled: boolean;
    }> => ipcRenderer.invoke('maker:git-safety:get'),
    gitSafetySet: (
      mode: 'off' | 'existing-git' | 'all-projects' | boolean,
    ): Promise<{
      mode: 'off' | 'existing-git' | 'all-projects';
      autoSnapshotEnabled: boolean;
      autoInitProjectGit: boolean;
      isCustomized: boolean;
      defaultMode: 'off' | 'existing-git' | 'all-projects';
      defaultAutoSnapshotEnabled: boolean;
    }> =>
      ipcRenderer.invoke(
        'maker:git-safety:set',
        typeof mode === 'boolean' ? (mode ? 'all-projects' : 'off') : mode,
      ),
    gitSafetyReset: (): Promise<{
      mode: 'off' | 'existing-git' | 'all-projects';
      autoSnapshotEnabled: boolean;
      autoInitProjectGit: boolean;
      isCustomized: boolean;
      defaultMode: 'off' | 'existing-git' | 'all-projects';
      defaultAutoSnapshotEnabled: boolean;
    }> => ipcRenderer.invoke('maker:git-safety:reset'),

    codexRuntimeRouteGet: (): Promise<{
      authInjection: 'oauth-bearer' | 'env-key' | 'provider-oauth';
    }> => ipcRenderer.invoke('maker:codex-runtime-route:get'),
    onCodexRuntimeRouteChanged: fanOutMakerCodexRuntimeRouteChanged,
    onSessionCredentialSwitchApplied: fanOutMakerSessionCredentialSwitchApplied,
    onSessionCredentialSwitchFailed: fanOutMakerSessionCredentialSwitchFailed,

    claudeSessionRouteGet: (sessionId: string): Promise<'gateway' | 'subscription' | null> =>
      ipcRenderer.invoke('maker:claude-session-route:get', sessionId),
    onClaudeSessionRouteChanged: fanOutMakerClaudeSessionRouteChanged,

    claudeOAuthStatus: (): Promise<{ authorized: boolean }> =>
      ipcRenderer.invoke('maker:claude-oauth:status'),
    claudeOAuthLogin: (
      loginKey?: string,
    ): Promise<{ ok: boolean; authorized: boolean; reason?: string }> =>
      ipcRenderer.invoke('maker:claude-oauth:login', loginKey),
    claudeOAuthLogout: (ownerScope?: {
      dataOwnerId: string | null;
      ownerGeneration: number;
    }): Promise<{ authorized: boolean }> =>
      ipcRenderer.invoke('maker:claude-oauth:logout', ownerScope),
    claudeOAuthCancel: (loginKey?: string): Promise<{ authorized: boolean }> =>
      ipcRenderer.invoke('maker:claude-oauth:cancel', loginKey),

    xaiOAuthLogin: (
      method?: 'browser' | 'device',
    ): Promise<{ ok: boolean; authorized: boolean; reason?: string }> =>
      ipcRenderer.invoke('maker:xai-oauth:login', method),
    xaiOAuthLogout: (ownerScope?: {
      dataOwnerId: string | null;
      ownerGeneration: number;
    }): Promise<{ authorized: boolean }> =>
      ipcRenderer.invoke('maker:xai-oauth:logout', ownerScope),
    xaiOAuthCancel: (): Promise<{ authorized: boolean }> =>
      ipcRenderer.invoke('maker:xai-oauth:cancel'),

    onEvent: fanOutMakerEvent,
    onTurnChangeSetUpdated: fanOutMakerTurnChangeSetUpdated,
    onStatusChanged: fanOutMakerStatusChanged,
    onInputProjection: fanOutMakerInputProjection,
    onInteractionRequest: fanOutMakerInteractionRequest,
    onInteractionDismissed: fanOutMakerInteractionDismissed,

    __resetMakerFanOuts: (): void => {
      fanOutMakerEvent.__reset();
      fanOutMakerTurnChangeSetUpdated.__reset();
      fanOutMakerStatusChanged.__reset();
      fanOutMakerInputProjection.__reset();
      fanOutMakerInteractionRequest.__reset();
      fanOutMakerInteractionDismissed.__reset();
    },

    input: {
      getProjection: (
        sessionId: string,
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:get-projection', sessionId),
      enqueue: (
        sessionId: string,
        item: import('../shared/agentInputQueue').AgentInputQueuedMessage,
        opts?: { sendAtMs?: number; expectedClearBoundaryMs?: number | null },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:enqueue', sessionId, item, opts),
      compact: (
        sessionId: string,
        createOpts: import('../shared/agentInputQueue').AgentInputCreateOpts,
        opts?: { userName?: string; expectedClearBoundaryMs?: number | null },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:compact', sessionId, createOpts, opts),
      steer: (
        sessionId: string,
        item: import('../shared/agentInputQueue').AgentInputQueuedMessage,
        opts?: {
          removeFromQueue?: boolean;
          touchUserSend?: boolean;
          expectedClearBoundaryMs?: number | null;
        },
      ): Promise<boolean> => ipcRenderer.invoke('maker:input:steer', sessionId, item, opts),
      stop: (
        sessionId: string,
        opts?: {
          keepQueue?: boolean;
          pauseQueue?: boolean;
          expectedClearBoundaryMs?: number | null;
        },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:stop', sessionId, opts),
      resume: (
        sessionId: string,
        opts?: { expectedClearBoundaryMs?: number | null; resumeExecution?: boolean },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:resume', sessionId, opts),
      retryImageDelivery: (sessionId: string, imageId: string): Promise<void> =>
        ipcRenderer.invoke('maker:images:retry', sessionId, imageId),
      retryLastError: (
        sessionId: string,
        opts?: { expectedClearBoundaryMs?: number | null; expectedQueueHeadClientId?: string; expectedSwitchRevision?: number; ownerConfirmed?: boolean; confirmedRecoveryClientId?: string; expectedTailRecoveryId?: string },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:retry-last-error', sessionId, opts),
      clearError: (
        sessionId: string,
        opts?: { expectedClearBoundaryMs?: number | null; expectedTailRecoveryId?: string },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:clear-error', sessionId, opts),
      cancelUsageLimitWait: (
        sessionId: string,
        opts?: { expectedClearBoundaryMs?: number | null },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:cancel-usage-limit-wait', sessionId, opts),
      persistTurnErrorDeferred: (
        sessionId: string,
        errData: Record<string, unknown> | null,
        agentMeta?: import('../renderer/lib/ccAgent.types').AgentMeta | null,
      ): Promise<string | undefined> =>
        ipcRenderer.invoke(
          'maker:persist-turn-error-deferred',
          sessionId,
          errData,
          agentMeta ?? null,
        ),
      remove: (
        sessionId: string,
        clientId: string | null,
        opts?: { expectedClearBoundaryMs?: number | null; unsentInput?: import('@cindy/device-link').UnsentInputMutation },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:remove', sessionId, clientId, opts),
      updateText: (
        sessionId: string,
        clientId: string,
        newText: string,
        sessionRefs?: import('../shared/agentInputQueue').AgentInputSessionRef[],
        trustedContexts?: import('../shared/agentInputQueue').AgentInputSessionReferenceContext[],
        opts?: import('../shared/agentInputQueue').AgentInputTextEditOpts,
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke(
          'maker:input:update-text',
          sessionId,
          clientId,
          newText,
          sessionRefs,
          trustedContexts,
          opts,
        ),
      updateContent: (
        sessionId: string,
        clientId: string,
        item: import('../shared/agentInputQueue').AgentInputQueuedMessage,
        opts?: { expectedClearBoundaryMs?: number | null },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:update-content', sessionId, clientId, item, opts),
      move: (
        sessionId: string,
        clientId: string,
        targetIndex: number,
        opts?: { expectedClearBoundaryMs?: number | null },
        windowOwner?: import('../shared/dataOwnerPush').DataOwnerPushStamp,
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:move', sessionId, clientId, targetIndex, opts, ...(windowOwner ? [windowOwner] : [])),
      setExpanded: (
        sessionId: string,
        expanded: boolean,
        opts?: { expectedClearBoundaryMs?: number | null },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:set-expanded', sessionId, expanded, opts),
      merge: (sessionId: string, clientIds: string[], opts?: { expectedClearBoundaryMs?: number | null }, windowOwner?: import('../shared/dataOwnerPush').DataOwnerPushStamp) =>
        ipcRenderer.invoke('maker:input:merge', sessionId, clientIds, opts, ...(windowOwner ? [windowOwner] : [])),
      setHold: (
        sessionId: string,
        clientId: string | null,
        opts?: { expectedClearBoundaryMs?: number | null; releaseClientId?: string },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:set-hold', sessionId, clientId, opts),
      setInteractionLock: (
        sessionId: string,
        lockId: string,
        locked: boolean,
        opts?: { expectedClearBoundaryMs?: number | null },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:set-interaction-lock', sessionId, lockId, locked, opts),
      setEditLock: (
        sessionId: string,
        clientId: string,
        locked: boolean,
        opts?: { expectedClearBoundaryMs?: number | null },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:set-edit-lock', sessionId, clientId, locked, opts),
      clearSession: (
        sessionId: string,
        clearedAt?: string,
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:clear-session', sessionId, clearedAt),
    },

    generateTitle: (
      message: string,
      agentKind: 'claude-code' | 'codex' | 'pi',
      sessionId?: string,
    ): Promise<{ title: string | null }> =>
      ipcRenderer.invoke('maker:generate-title', { message, agentKind, sessionId }),
    polishWorkingStatus: (
      request: import('../shared/workingStatus').WorkingStatusRequest,
    ): Promise<{ text: string | null }> => ipcRenderer.invoke('maker:working-status', request),
    regenerateSessionTitle: (sessionId: string): Promise<{ title: string | null }> =>
      ipcRenderer.invoke('maker:regenerate-title', { sessionId }),
    autoTitle: (request: {
      sessionId: string;
      text: string;
      agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
      isUserText?: boolean;
    }): Promise<{ applied: boolean; done: boolean }> =>
      ipcRenderer.invoke('maker:auto-title', request),
    predictNextPrompt: (request: {
      sessionId: string;
      agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
      messages: Array<{ role: string; content: string }>;
      workingDir?: string;
      turnGen: number;
      completionRevision: number;
      cancel?: false;
    } | {
      sessionId: string;
      completionRevision: number;
      cancel: true;
    }): Promise<{ prompt: string | null; retryable?: boolean }> => ipcRenderer.invoke('maker:predict-prompt', request),
    helpAsk: (
      request: import('../shared/helpTypes').HelpAskRequest,
    ): Promise<import('../shared/helpTypes').HelpAnswerResult> =>
      ipcRenderer.invoke('maker:help:ask', request),
    helpFeedbackCreate: (
      input: import('../shared/helpTypes').HelpFeedbackDraftInput,
    ): Promise<import('../shared/helpTypes').HelpFeedbackDraft> =>
      ipcRenderer.invoke('maker:help:feedback:create', input),
    getMyIssuesSnapshot: (): Promise<import('../shared/myIssues').MyIssuesSnapshot | null> =>
      ipcRenderer.invoke('maker:issues:snapshot-mine'),
    listMyIssues: (options?: {
      force?: boolean;
    }): Promise<
      | ({ success: true } & import('../shared/myIssues').MyIssuesResult)
      | {
          success: false;
          error: import('../shared/myIssues').MyIssuesErrorCode;
          items: [];
          githubEnhancement: null;
          degraded: null;
          truncated: false;
        }
    > => ipcRenderer.invoke('maker:issues:list-mine', options ?? {}),
    writePlanFile: (params: {
      sessionId?: string;
      requestId: string;
      planFilePath: string;
      content: string;
    }): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('maker:write-plan-file', params),

    rewindPreview: (
      sessionId: string,
      clientId: string,
    ): Promise<{
      canRewind: boolean;
      queuedBatchMessages?: { clientId: string; content: string }[];
      error?: string;
      filesChanged?: string[];
      insertions?: number;
      deletions?: number;
    }> => ipcRenderer.invoke('maker:rewind:preview', sessionId, clientId),
    rewindCommit: (
      sessionId: string,
      clientId: string,
      opts?: { requireLatestUser?: boolean; stopIfRunning?: boolean; allowFileRestore?: boolean; confirmedBatchClientIds?: readonly string[] },
    ): Promise<unknown> => ipcRenderer.invoke('maker:rewind:commit', sessionId, clientId, opts),
    createSideChat: (sourceSessionId: string) => ipcRenderer.invoke('maker:side-chat:v1', sourceSessionId),
    listSideChats: (sourceSessionId: string) => ipcRenderer.invoke('maker:side-chat:list:v1', sourceSessionId),
    fork: (sourceSessionId: string | import('@cindy/maker-shared/fork-request').ForkRequest | { action: 'capabilities' }, messageClientId?: string): Promise<unknown> =>
      ipcRenderer.invoke('maker:fork', sourceSessionId, messageClientId),
    forkStripEncrypted: (sourceSessionId: string): Promise<unknown> =>
      ipcRenderer.invoke('maker:fork-strip-encrypted', sourceSessionId),

    auth: {
      getState: (agentKind: 'claude-code' | 'codex' | 'pi'): Promise<unknown> =>
        ipcRenderer.invoke('maker:auth:get-state', agentKind),
      triggerLogin: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        options?: { mode?: 'browser' | 'device-code' | 'local'; ownerId?: string },
      ): Promise<unknown> => ipcRenderer.invoke('maker:auth:trigger-login', agentKind, options),
      cancelLogin: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        options?: { releaseOwner?: boolean; ownerId?: string },
      ): Promise<void> => ipcRenderer.invoke('maker:auth:cancel-login', agentKind, options),
      logout: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        ownerScope?: { dataOwnerId: string | null; ownerGeneration: number },
      ): Promise<void> => ipcRenderer.invoke('maker:auth:logout', agentKind, ownerScope),
      onStateChanged: fanOutMakerAuthStateChanged,
      onLoginProgress: fanOutMakerAuthLoginProgress,
    },

    piKernel: {
      getState: (check = false): Promise<import('../shared/piKernel').PiKernelState> =>
        ipcRenderer.invoke('maker:agent:pi-kernel-state', check),
      install: (
        request: import('../shared/piKernel').PiKernelInstallRequest,
      ): Promise<import('../shared/piKernel').PiKernelState> =>
        ipcRenderer.invoke('maker:agent:pi-kernel-install', request),
    },

    agent: {
      getStatus: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        options?: { binaryOnly?: boolean },
      ): Promise<unknown> =>
        options
          ? ipcRenderer.invoke('maker:agent:status', agentKind, options)
          : ipcRenderer.invoke('maker:agent:status', agentKind),
      getBinaryVersion: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        options?: { checkLatest?: boolean },
      ): Promise<{
        kind: 'claude-code' | 'codex' | 'pi';
        binaryPath: string | null;
        version: string | null;
        latestVersion: string | null;
        updateAvailable: boolean;
        latestCheckFailed: boolean;
        error?: string;
      }> => ipcRenderer.invoke('maker:agent:binary-version', agentKind, options),
    },

    usage: {
      getToday: (agentKind: 'claude-code' | 'codex' | 'pi'): Promise<unknown> =>
        ipcRenderer.invoke('maker:usage:today', agentKind),
      getAccount: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        providerId?: string,
      ): Promise<unknown> => ipcRenderer.invoke('maker:usage:account', agentKind, providerId),
      getCodexRateLimits: (providerId?: string): Promise<MobileCodexRateLimitsResult> =>
        ipcRenderer.invoke('maker:usage:codex-rate-limits', providerId),
      setCodexResetAutoUse: (patch: Partial<import('@cindy/maker-shared/device-link-contract').CodexResetAutoUseSettings> | null, accountKey: string, providerId?: string): Promise<MobileCodexRateLimitsResult> =>
        ipcRenderer.invoke('maker:usage:codex-reset-auto-use', patch, accountKey, providerId),
      consumeCodexRateLimitReset: (idempotencyKey: string, providerId?: string): Promise<MobileCodexRateLimitResetResult> =>
        ipcRenderer.invoke('maker:usage:codex-rate-limit-reset', idempotencyKey, providerId),
      getClaudeSubscription: (providerId?: string): Promise<unknown | null> =>
        ipcRenderer.invoke('maker:usage:claude-subscription', providerId),
      getXaiSubscription: (providerId?: string): Promise<unknown | null> =>
        ipcRenderer.invoke('maker:usage:xai-subscription', providerId),
      getModelPricing: (): Promise<unknown | null> =>
        ipcRenderer.invoke('maker:usage:model-pricing-v2'),
      onModelPricingChanged: fanOutMakerUsageModelPricing,
      getReferenceModelPricing: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:usage:reference-model-pricing'),
      onReferenceModelPricingChanged: fanOutMakerUsageReferenceModelPricing,
      getHistory: (opts?: {
        currency?: 'USD' | 'CNY';
        days?: number | 'all';
        modelDays?: number | 'all';
        device?: string;
        forceRefresh?: boolean;
      }): Promise<unknown> => ipcRenderer.invoke('maker:usage:history', opts),
      getSubscriptionCapacity: (query: {
        providerId?: string | null;
        sessionId?: string | null;
      }): Promise<import('@cindy/maker-shared/subscription-capacity').SubscriptionCapacityEstimate[]> =>
        ipcRenderer.invoke('maker:usage:subscription-capacity', query),
      onTodaySpendChanged: fanOutMakerUsageTodaySpend,
      onTodayTokensChanged: fanOutMakerUsageTodayTokens,
      onClaudeAccountChanged: fanOutMakerUsageClaudeAccount,
      onCodexAccountChanged: (cb: (payload: unknown) => void, providerId = 'openai') =>
        providerId === 'openai'
          ? fanOutMakerUsageCodexAccount(cb)
          : fanOutMakerUsageCodexProviderAccount((payload: unknown) => {
              const scoped = payload as { providerId?: string; snapshot?: unknown };
              if (scoped?.providerId === providerId) cb(scoped.snapshot);
            }),
      onCodexAccountAuthReady: (cb: () => void, providerId: string) =>
        fanOutMakerUsageCodexAccountAuthReady((payload: unknown) => {
          const scoped = payload as { providerId?: string };
          if (scoped?.providerId === providerId) cb();
        }),
      onCodexAccountAuthStarted: (cb: () => void, providerId: string) =>
        fanOutMakerUsageCodexAccountAuthStarted((payload: unknown) => {
          const scoped = payload as { providerId?: string };
          if (scoped?.providerId === providerId) cb();
        }),
      onXaiRateLimitChanged: (cb: (payload: unknown) => void, providerId = 'xai') =>
        providerId === 'xai'
          ? fanOutMakerUsageXaiRateLimit(cb)
          : fanOutMakerUsageXaiProviderRateLimit((payload: unknown) => {
              const scoped = payload as { providerId?: string; snapshot?: unknown };
              if (scoped?.providerId === providerId) cb(scoped.snapshot);
            }),
      onClaudeSubscriptionChanged: (cb: (payload: unknown) => void, providerId = 'anthropic') =>
        providerId === 'anthropic'
          ? fanOutMakerUsageClaudeSubscription(cb)
          : fanOutSubscriptionProviderAccount((payload: unknown) => {
              const scoped = payload as { providerId?: string; snapshot?: unknown };
              if (scoped?.providerId === providerId) cb(scoped.snapshot);
            }),
      onXaiSubscriptionChanged: (cb: (payload: unknown) => void, providerId = 'xai') =>
        providerId === 'xai'
          ? fanOutMakerUsageXaiSubscription(cb)
          : fanOutSubscriptionProviderAccount((payload: unknown) => {
              const scoped = payload as { providerId?: string; snapshot?: unknown };
              if (scoped?.providerId === providerId) cb(scoped.snapshot);
            }),
    },

    schedule: {
      list: (filter?: { status?: 'active' | 'paused' | 'expired' }): Promise<unknown[]> =>
        ipcRenderer.invoke('maker:schedule:list', filter),
      listTemplates: (): Promise<unknown[]> => ipcRenderer.invoke('maker:schedule:list-templates'),
      createFromTemplate: (params: {
        templateId: string;
        paramValues?: Record<string, string>;
        overrides?: unknown;
      }): Promise<unknown> => ipcRenderer.invoke('maker:schedule:create-from-template', params),
      get: (id: string): Promise<unknown | null> => ipcRenderer.invoke('maker:schedule:get', id),
      create: (input: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:schedule:create', input),
      update: (id: string, patch: unknown): Promise<unknown> =>
        ipcRenderer.invoke('maker:schedule:update', id, patch),
      delete: (id: string): Promise<void> => ipcRenderer.invoke('maker:schedule:delete', id),
      pause: (id: string): Promise<unknown> => ipcRenderer.invoke('maker:schedule:pause', id),
      resume: (id: string, expected?: unknown): Promise<unknown> => expected === undefined
        ? ipcRenderer.invoke('maker:schedule:resume', id)
        : ipcRenderer.invoke('maker:schedule:resume', id, expected),
      runNow: (id: string): Promise<{ runId: string }> =>
        ipcRenderer.invoke('maker:schedule:run-now', id),
      webhookReceiver: (): Promise<'cloud' | 'local' | 'signed-out' | 'unavailable'> =>
        ipcRenderer.invoke('maker:schedule:webhook-receiver'),
      webhookStatus: (id: string): Promise<{
        receiver: 'cloud' | 'local' | 'signed-out' | 'unavailable';
        url?: string;
        hasSecret: boolean;
        lastReceivedAt?: number;
        received: number;
        ignored: number;
        dispatched?: number;
        maxRuns?: number;
        limitReachedAt?: number;
        connected?: boolean;
        problem?: 'limit' | 'failed' | 'unsupported' | 'suspended' | 'quota' | 'released';
        quotaLimit?: number;
        quotaResetAt?: number;
        plugins?: Array<{ plugin: string; state: 'listening' | 'disconnected' | 'error' | 'stopped' | 'unknown'; reportedAt?: number; lastEventAt?: number }>;
      } | null> => ipcRenderer.invoke('maker:schedule:webhook-status', id),
      setWebhookSecret: (id: string, secret?: string): Promise<{ secret?: string }> =>
        ipcRenderer.invoke('maker:schedule:webhook-set-secret', id, secret),
      rotateWebhookUrl: (id: string): Promise<{ url: string }> =>
        ipcRenderer.invoke('maker:schedule:webhook-rotate-url', id),
      webhookAccount: (): Promise<import('../shared/webhookAccount').WebhookAccountOverview> =>
        ipcRenderer.invoke('maker:schedule:webhook-account'),
      releaseWebhookEndpoint: (id: string): Promise<void> =>
        ipcRenderer.invoke('maker:schedule:webhook-release', id),
      restoreWebhookEndpoint: (id: string): Promise<void> =>
        ipcRenderer.invoke('maker:schedule:webhook-restore', id),
      scriptCapabilityStatus: (): Promise<{
        statuses: Array<{
          capability: string;
          state: 'ok' | 'ghost-missing' | 'ghost-asleep';
          ghostName?: string;
        }>;
      }> => ipcRenderer.invoke('maker:schedule:script-capability-status'),
      testPreRunHook: (params: {
        command: string;
        timeoutMs?: number;
        workingDir?: string;
        targetSessionId?: string;
        scheduleName?: string;
      }): Promise<{
        status: 'passed' | 'skipped' | 'failed' | 'timed_out' | 'aborted';
        decision: 'run' | 'skip' | 'block';
        exitCode: number | null;
        durationMs: number;
        stdout: string;
        stderr: string;
        stdoutTruncated: boolean;
        stderrTruncated: boolean;
        timedOut: boolean;
        aborted: boolean;
        spawnError?: string;
        error?: string;
      }> => ipcRenderer.invoke('maker:schedule:test-pre-run-hook', params),
      generatePreRunHook: (params: {
        description: string;
        scheduleName?: string;
        workingDir?: string;
        providerId?: string;
        modelAgentDeviceId?: string;
        agentKind?: 'claude-code' | 'codex';
        model?: string;
        targetSessionId?: string;
        resolveBoundSessionRoute?: boolean;
        currentCommand?: string;
      }): Promise<
        | {
            ok: true;
            command: string;
            filePath: string;
            content: string;
            test: {
              status: 'passed' | 'skipped' | 'failed' | 'timed_out' | 'aborted';
              decision: 'run' | 'skip' | 'block';
              exitCode: number | null;
              durationMs: number;
              stdout: string;
              stderr: string;
              stdoutTruncated: boolean;
              stderrTruncated: boolean;
              timedOut: boolean;
              aborted: boolean;
              spawnError?: string;
              error?: string;
            };
          }
        | UtilityTextFailure
      > => ipcRenderer.invoke('maker:schedule:generate-pre-run-hook', params),
      feishuDelivery: (id: string, token?: string) =>
        ipcRenderer.invoke('maker:schedule:feishu-delivery', id, token),
      groupDeliveryTargets: () => ipcRenderer.invoke('maker:schedule:group-delivery-targets'),
      groupDelivery: (id: string, token?: string) =>
        ipcRenderer.invoke('maker:schedule:group-delivery', id, token),
      listRuns: (id: string, limit?: number): Promise<unknown[]> =>
        ipcRenderer.invoke('maker:schedule:list-runs', id, limit),
      listSidebarIndexRuns: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:schedule:list-sidebar-index-runs'),
      deleteRun: (runId: string): Promise<void> =>
        ipcRenderer.invoke('maker:schedule:delete-run', runId),
      getInflightCount: (id: string): Promise<number> =>
        ipcRenderer.invoke('maker:schedule:get-inflight-count', id),
      getRuntimeState: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:schedule:get-runtime-state'),
      getUnreadRunCount: (): Promise<number> =>
        ipcRenderer.invoke('maker:schedule:get-unread-count'),
      markRunRead: (runId: string): Promise<void> =>
        ipcRenderer.invoke('maker:schedule:mark-run-read', runId),
      markAllRunsRead: (): Promise<number> =>
        ipcRenderer.invoke('maker:schedule:mark-all-runs-read'),
      markScheduleRunsRead: (scheduleId: string): Promise<number> =>
        ipcRenderer.invoke('maker:schedule:mark-schedule-runs-read', scheduleId),
      onEvent: fanOutScheduleEvent,
    },

    projectAutomation: {
      reconcile: (params: { workingDir: string; approvedHash?: string }): Promise<unknown> =>
        ipcRenderer.invoke('maker:project-automation:reconcile', params),
      listPendingImports: (): Promise<unknown[]> =>
        ipcRenderer.invoke('maker:project-automation:pending-imports'),
      listConsents: (): Promise<unknown[]> =>
        ipcRenderer.invoke('maker:project-automation:list-consents'),
      revokeConsent: (workingDir: string): Promise<{ deleted: number }> =>
        ipcRenderer.invoke('maker:project-automation:revoke-consent', { workingDir }),
      upsertSchedule: (params: { workingDir: string; config: unknown }): Promise<unknown> =>
        ipcRenderer.invoke('maker:project-automation:upsert-schedule', params),
      removeSchedule: (params: { workingDir: string; id: string }): Promise<unknown> =>
        ipcRenderer.invoke('maker:project-automation:remove-schedule', params),
      onEvent: fanOutProjectAutomationEvent,
    },

    crossAgent: {
      detect: (
        workingDir: string,
        agentKind: 'claude-code' | 'codex',
      ): Promise<{ items: CrossAgentMigrationItem[] }> =>
        ipcRenderer.invoke('maker:cross-agent:detect', workingDir, agentKind),
      convert: (
        items: CrossAgentMigrationItem[],
      ): Promise<{
        total: number;
        successCount: number;
        skippedCount: number;
        failedCount: number;
      }> => ipcRenderer.invoke('maker:cross-agent:convert', items),
      onStep: fanOutCrossAgentStep,
    },

    plugins: {
      list: (
        workingDir?: string,
        includeHidden?: boolean,
        botContext?: Omit<BotToolsetContext, 'workingDir'>,
      ): Promise<PluginListItem[]> =>
        ipcRenderer.invoke('maker:plugins:list', workingDir, includeHidden, botContext),
      getState: (
        id: string,
        workingDir?: string,
        workspaceKind?: string | null,
      ): Promise<PluginEnableState> =>
        ipcRenderer.invoke('maker:plugins:get-state', id, workingDir, workspaceKind),
      setEnabled: (id: string, enabled: boolean): Promise<PluginEnableUpdateResult> =>
        ipcRenderer.invoke('maker:plugins:set-enabled', id, enabled),
      clearEnabled: (id: string): Promise<PluginEnableUpdateResult> =>
        ipcRenderer.invoke('maker:plugins:clear-enabled', id),
      setProjectEnabled: (workingDir: string, id: string, enabled: boolean): Promise<void> =>
        ipcRenderer.invoke('maker:plugins:set-project-enabled', workingDir, id, enabled),
      clearProjectEnabled: (workingDir: string, id: string): Promise<void> =>
        ipcRenderer.invoke('maker:plugins:clear-project-enabled', workingDir, id),
    },

    browser: {
      status: (): Promise<BrowserAvailability> => ipcRenderer.invoke('maker:browser:status'),
      openForLogin: (): Promise<{ launched: boolean }> =>
        ipcRenderer.invoke('maker:browser:open-for-login'),
    },
    android: {
      status: (): Promise<AndroidStatusSummary> => ipcRenderer.invoke('maker:android:status'),
      getConfig: (): Promise<AndroidAutomationConfigState> =>
        ipcRenderer.invoke('maker:android:get-config'),
      setDefaultDevice: (
        defaultDeviceSerial: string | null,
      ): Promise<AndroidAutomationConfigState> =>
        ipcRenderer.invoke('maker:android:set-default-device', { defaultDeviceSerial }),
      setAdbPath: (adbPathOverride: string | null): Promise<AndroidAutomationConfigState> =>
        ipcRenderer.invoke('maker:android:set-adb-path', { adbPathOverride }),
      prepareAdb: (): Promise<AndroidAdbPreparationState> =>
        ipcRenderer.invoke('maker:android:prepare-adb'),
    },
    computer: {
      status: (options?: ComputerDriverStatusOptions): Promise<ComputerDriverStatus> =>
        ipcRenderer.invoke('maker:computer:status', options),
      installDriver: (): Promise<ComputerDriverInstallResult> =>
        ipcRenderer.invoke('maker:computer:install-driver'),
      grantPermissions: (options?: {
        showGuide?: boolean;
        openedPaneUrl?: string;
      }): Promise<ComputerDriverPermissionGrantResult> =>
        ipcRenderer.invoke('maker:computer:grant-permissions', options),
      driverIcon: (): Promise<{ iconDataUrl: string | null }> =>
        ipcRenderer.invoke('maker:computer:driver-icon'),
      permissionGuideStatus: (): Promise<ComputerDriverStatus> =>
        ipcRenderer.invoke('maker:computer:permission-guide-status'),
      startPermissionAppDrag: (iconDataUrl: string): void =>
        ipcRenderer.send('maker:computer:permission-app-drag-start', { iconDataUrl }),
      finishPermissionAppDrag: (didCopy: boolean): Promise<boolean> =>
        ipcRenderer.invoke('maker:computer:permission-app-drag-end', { didCopy }),
      cancelPermissionGrant: (): Promise<{ cancelled: boolean }> =>
        ipcRenderer.invoke('maker:computer:cancel-permission-grant'),
      onPermissionGuideCancelled: (callback: () => void): (() => void) =>
        fanOutComputerPermissionGuideCancelled(callback),
      onPermissionGuideStatusChanged: (
        callback: (status: ComputerDriverStatus) => void,
      ): (() => void) =>
        fanOutComputerPermissionGuideStatusChanged((data: unknown) =>
          callback(data as ComputerDriverStatus),
        ),
      checkUpdate: (options?: { force?: boolean }): Promise<ComputerDriverUpdateCheck> =>
        ipcRenderer.invoke('maker:computer:check-update', options),
      updateDriver: (opts?: { joinOnly?: boolean }): Promise<ComputerDriverInstallResult> =>
        ipcRenderer.invoke('maker:computer:update-driver', opts),
      onUpdateProgress: fanOutComputerDriverUpdateProgress,
    },
  },

});
