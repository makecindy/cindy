import { HOST_CLIENT_MODE_ARGUMENT } from '../shared/windowSlashCommands';
import { parseSettingsNavigationTarget, type SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import type { HostConnectionState } from '@cindy/maker-shared/host-event-stream';
import { APP_PREFERENCE_REQUEST, APP_PREFERENCE_REPLY, APP_SETTINGS_CHANGED, type AppPreferenceControlBridge } from '../shared/appPreferenceControl.js';
import { cloudWindowBridges } from './cloudBridges';
import type { VoiceConversationApi } from '../shared/voiceConversation';
import { PERFORMANCE_TRACE_CHANNEL, PERFORMANCE_TRACE_EVENTS_CHANNEL, PERFORMANCE_TRACE_STATE_CHANNEL, type PerformanceTraceAPI, type PerformanceTraceState } from '../shared/performanceTrace';
import { createAccessibilitySupportBridge } from './accessibilitySupport';
import { createLiveScreenEmbedBridge, createLiveScreenRelayBridge } from './liveScreenEmbed';
import { createMicrophonePermissionSnapshot } from './microphonePermissionSnapshot';
import { createVoiceInputDataSnapshot } from './voiceInputDataSnapshot';
import {
  readVoiceGlobalShortcutSupportedFromArgv,
  type VoiceInputDataSnapshot,
} from '../shared/voiceInputData';
import { createWallpaperAssetsBridge } from './wallpaperAssets';
import { createPluginFontReader } from './appearanceSnapshot';
import type { CompanionImportApi, CompanionImportSelection } from '@cindy/maker-shared/companion-import';
import { TASK_MIGRATION_LOCAL_CHANNEL } from '@cindy/device-link';
import type { PluginModelSelection } from '@cindy/device-link';
import type { WorktreeRecycleAction, WorktreeRecycleStatus } from '../shared/worktreeRecycle';
import type { ConfirmedGhostUninstall, GhostControlPointCandidate, GhostControlPointInfo, GhostPickerModel, GhostStartTaskPointData, GhostStartTaskRouteResult } from '../shared/ghost';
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
  COPY_PNG_TO_CLIPBOARD_CHANNEL,
  type CopyPngToClipboardParams,
} from '../shared/pngClipboard';
import {
  COPY_TEXT_TO_CLIPBOARD_CHANNEL,
  type CopyTextToClipboardParams,
} from '../shared/textClipboard';
import type { ByokStatus } from '../shared/modelAccess.js';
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
import { createChatFolderUpload } from './chatFolderUpload';
import { DESKTOP_LOCAL, type RemoteDesktopApi } from '../shared/remoteDesktop';
import { LOCAL_NETWORK_LOCAL, type LocalNetworkApi, type LocalNetworkState } from '../shared/localNetwork';
import { SELF_HOSTED_RELAY_IPC, type SelfHostedRelayApi } from '../shared/selfHostedRelay';
import { DEVICE_LINK_INVOKE, DEVICE_LINK_PUSH, type DeviceLinkPeerLinksSnapshot } from '../shared/deviceLinkIpc';
import { PROVIDER_SHARE_IPC, type ProviderShareCommand } from '../shared/providerShare';
import { PROVIDER_GROUP_IPC, type ProviderGroupCommand } from '../shared/providerGroup';
import {
  VOICE_SPEAKER_FILTER_CHANNELS,
  type VoiceSpeakerEnrollResult,
  type VoiceSpeakerFilterStatus,
} from '../shared/voiceSpeakerFilter';
import { VOICE_LOCAL_ASR_CHANNELS, type VoiceLocalAsrStatus } from '../shared/voiceLocalAsr';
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
import { macPermissionAppPath } from '../shared/macControlPermission';
import {
  isWindowsBackdropMaterial,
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
  AWAY_GUARD_GET_STATE_CHANNEL,
  AWAY_GUARD_PREVIEW_CHANNEL,
  AWAY_GUARD_SET_DELAY_CHANNEL,
  AWAY_GUARD_SET_ENABLED_CHANNEL,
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
  LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL,
  type LogUploadPreviewPayload,
  type LogUploadResult,
  type LogUploadSettingsPayload,
  type ManualLogUploadOptions,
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
import {
  HOST_DAEMONS_CHANGED_EVENT,
  HOST_DAEMONS_DELETE_CHANNEL,
  HOST_DAEMONS_REFRESH_CHANNEL,
  HOST_DAEMONS_RUN_CHANNEL,
  HOST_DAEMONS_STOP_CHANNEL,
  HOST_DAEMONS_SUBSCRIBE_CHANNEL,
  HOST_DAEMONS_UNSUBSCRIBE_CHANNEL,
  type HostDaemonActionRequest,
  type HostDaemonsUpdate,
} from '../shared/hostDaemons';
import { MENUBAR_DEVICE_ICON_PREFS_CHANNEL } from '../shared/menubarDeviceIcons';
import { RESOURCE_USAGE_WINDOW_OPEN_CHANNEL } from '../shared/resourceUsageWindow';
import {
  APP_ATTENTION_COUNT_CHANNEL,
  SESSION_ATTENTION_CLEARED_CHANNEL,
} from '../shared/sessionAttention';
import { VOICE_INPUT_POWER_STATE_CHANNEL } from '../shared/voiceInputPowerIpc';
import { VOICE_INPUT_DICTIONARY_LEARNING_EVIDENCE_CHANNEL } from '../shared/voiceInputDictionaryLearning';
import {
  VOICE_INPUT_TEST_CONNECTION_CHANNEL,
  type VoiceInputConnectionTestResult,
} from '../shared/voiceInputConnectionTest';
import {
  type ApplicationMenuCommand,
  isApplicationMenuCommand,
} from '../shared/applicationMenuCommands';
import type {
  LocalThemeOpenDirResult,
  LocalThemesResult,
  LocalThemeWriteRequest,
  LocalThemeWriteResult,
} from '../shared/local-themes';
import type { LocalThemeImportResult } from '../shared/theme-import/types';
import type { CindyFileOpenResult } from '../shared/cindyFile';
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
import type { VoiceInputAsrMode, VoiceInputProviderKind } from '../shared/voiceInputAsrProfiles';
import type {
  VoiceInputRefinerProviderKind,
  VoiceInputRefinerTransport,
} from '../shared/voiceInputRefinerProfiles';
import { isIpcErrorCode, type IpcErrorCode } from '../shared/ipc-errors';
import {
  isSidebarGhostId,
  isSidebarLegacyRendererOwnerClaim,
  isSidebarSettingsSnapshot,
  type SidebarLegacyRendererOwnerClaim,
  type SidebarPinnedOrderMutation,
  type SidebarSettingsSnapshot,
} from '../shared/sidebarSettings';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../shared/dataOwnerPush';
import { workerPrefsOwnerScopeKey } from './workerPrefsOwnerScope';
import type { VoiceInputSyncErrorResult } from '../shared/voiceInputData';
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

// Codex 元 IPC 全部升级到 maker.* (agentKind 参数化), preload 不再 import vendor/codex/ipcChannels。
//   auth      → maker:auth:*(agentKind)
//   binary    → maker:agent:status(agentKind)
//   usage     → maker:usage:today(agentKind)
//   OAuth 进度 → maker:auth:login-progress (取代老 codex-oauth)
//   session   → maker:event / maker:send (上一轮已迁)

// ---------------------------------------------------------------------------
// Multi-subscriber IPC fan-out (F-PSI-1)
// ---------------------------------------------------------------------------
// Each IPC channel gets exactly ONE low-level `ipcRenderer.on` binding that
// fans out to a Set of subscriber callbacks. Subscribers receive an unsubscribe
// function; when the last subscriber leaves, the underlying binding is removed.

type IpcCallback = (data: unknown, ownerStamp?: unknown) => void;

function throwVoiceInputSyncError(result: unknown): void {
  if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== false) return;
  const candidate = result as Partial<VoiceInputSyncErrorResult>;
  if (!isIpcErrorCode(candidate.code)) return;
  const error = new Error(
    `[${candidate.code}] ${candidate.message ?? 'voice input data operation failed'}`,
  );
  (error as { code?: IpcErrorCode }).code = candidate.code;
  throw error;
}

// ApplicationMenuCommand 从 ../shared/applicationMenuCommands 单点导入。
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

type VoiceInputShortcutWire = {
  trigger?: 'keyboard' | 'modifier';
  code: string;
  key: string;
  modifiers: {
    meta: boolean;
    ctrl: boolean;
    alt: boolean;
    shift: boolean;
    fn: boolean;
  };
};
type VoiceInputGlobalResult =
  | { ok: true }
  | {
      ok: false;
      error: string;
      errorCode?: 'empty' | 'unavailable' | 'unconfirmed' | 'permission' | 'appNotAllowed' | 'failed' | 'superseded';
    };
type VoiceInputSettingsUpdateResult =
  | {
      ok: true;
      settings: import('../shared/voiceInputData').VoiceInputSettings;
      /** 已存盘但 macOS 监听权限未授权，快捷键要等授权后才生效。 */
      pendingInputMonitoring?: boolean;
    }
  | {
      ok: false;
      error: string;
      errorCode?: 'empty' | 'unavailable' | 'unconfirmed' | 'permission' | 'failed' | 'superseded';
    };
type VoiceInputReadinessWire = {
  ok: boolean;
  serviceMode: 'cindy' | 'byok';
  provider: VoiceInputProviderKind;
  providerModel: string;
  auth: 'api-key' | 'codex' | 'local';
  settingsTab: 'api-keys' | 'connections' | 'providers';
  error?: string;
  authErrorReason?: string;
  failureReason?: 'custom-asr-config-missing' | 'custom-asr-key-missing' | 'codex-realtime-unsupported';
};
type VoiceInputModelSelectionWire = {
  serviceMode: 'cindy' | 'byok';
  serviceModeConfigured: boolean;
  asrProvider: VoiceInputProviderKind;
  refinerProvider: VoiceInputRefinerProviderKind;
  refinerModel?: string;
  asrProviderChain: VoiceInputProviderKind[];
  asrProviderChainSource: 'default' | 'configured';
  customAsr?: {
    protocol: 'openai-realtime' | 'qwen-realtime';
    websocketUrl: string;
    model: string;
  };
  refinerProviderChain: VoiceInputRefinerProviderKind[];
  refinerProviderChainSource: 'default' | 'configured';
  configPath: string;
};
type VoiceInputModelSelectionResultWire = {
  selection: VoiceInputModelSelectionWire;
  defaultAsrProvider?: VoiceInputProviderKind;
  asrProfiles: Array<{
    id: VoiceInputProviderKind;
    model: string;
    displayName?: string;
    source?: 'cindy' | 'byok' | 'local';
    mode: VoiceInputAsrMode;
    auth: 'api-key' | 'codex' | 'local';
    pricing?: { unit: 'audio-second'; usd: number } | { unit: 'audio-minute'; usd: number };
  }>;
  refinerProfiles: Array<{
    id: VoiceInputRefinerProviderKind;
    model: string;
    transport: VoiceInputRefinerTransport;
    auth: 'api-key' | 'codex';
  }>;
  readiness: VoiceInputReadinessWire;
  customAsrApiKeyConfigured: boolean;
};
type VoiceInputModelSelectionPatchWire = {
  serviceMode?: 'cindy' | 'byok' | null;
  asrProvider?: string | null;
  refinerProvider?: string | null;
  refinerModel?: string | null;
  customAsr?: {
    protocol: 'openai-realtime' | 'qwen-realtime';
    websocketUrl: string;
    model: string;
  } | null;
  customAsrApiKey?: string | null;
  refinerProviderChain?: string[] | null;
};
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

/** Public shape of the local session-list bridge options. */
type LocalDbSessionListOptions = {
  /** Local list continuation; does not change the default capped query. */
  before?: { updatedAt: number; id: string };
  /** Local renderer-only exact subset, filtered before sorting and pagination. */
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
/**
 * 个人 Telegram bot 的传输状态(与 @cindy/im 的 IMStatus 同形; preload 不引包,
 * 就地声明)。offline = 凭证保留但用户主动下线, 与 idle(未配置)严格区分。
 */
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

/**
 * Factory for lazy, ref-counted IPC fan-out subscriptions.
 * - First subscriber → binds `ipcRenderer.on(channel, ...)`
 * - Last unsubscribe → removes the binding
 * - Returns a subscribe function: `(cb) => unsubscribe`
 */
/**
 * Subscribe function plus a dev-only `__reset()` to wipe ALL listeners on the
 * channel. Used on the renderer side via vite HMR `import.meta.hot.dispose` to
 * undo leaked listeners from prior module instances (the old module's
 * `ipcUnsubscribers` array got GC'd along with the module, but the callbacks
 * inside this Set are still strongly referenced — without `__reset` they pile
 * up across HMR cycles, and a single IPC event ends up triggering the same
 * reducer N times → N duplicate rows in SQLite).
 */
type FanOut = ((callback: IpcCallback) => () => void) & { __reset: () => void };

function createIpcFanOut(channel: string): FanOut {
  const listeners = new Set<IpcCallback>();
  let bound = false;
  const bridge = (_event: Electron.IpcRendererEvent, data: unknown, ownerStamp?: unknown) => {
    listeners.forEach((cb) => {
      cb(data, ownerStamp);
    });
  };
  const subscribe = ((callback: IpcCallback): (() => void) => {
    listeners.add(callback);
    if (!bound) {
      ipcRenderer.on(channel, bridge);
      bound = true;
    }
    return () => {
      listeners.delete(callback);
      if (listeners.size === 0 && bound) {
        ipcRenderer.removeListener(channel, bridge);
        bound = false;
      }
    };
  }) as FanOut;
  subscribe.__reset = (): void => {
    listeners.clear();
    if (bound) {
      ipcRenderer.removeListener(channel, bridge);
      bound = false;
    }
  };
  return subscribe;
}

// Stage 2 C1: cc-agent:* push channel fanout 全部退役 (renderer 已切到 maker:event 等),
// 老 7 个 fanOut + fanOutUserMessagePersisted 一起拿掉。
const fanOutLocalDbRuntimeCorruption = createIpcFanOut('local-db:runtime-corruption');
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
const fanOutUpdateChannelSettings = createIpcFanOut('update-channel-settings');
const fanOutWindowBackdropMaterialChanged = createIpcFanOut(
  WINDOW_BACKDROP_MATERIAL_CHANGED_CHANNEL,
);
const fanOutOrcaWorkerChanged = createIpcFanOut('maker:orca:worker-changed');
// 右侧栏独立子窗口(RSB window)状态 / 上下文 / 命令推送
const fanOutRsbWindowStateChanged = createIpcFanOut(RSB_WINDOW_STATE_CHANGED_CHANNEL);
const fanOutRsbWindowContextChanged = createIpcFanOut(RSB_WINDOW_CONTEXT_CHANGED_CHANNEL);
const fanOutRsbWindowCommand = createIpcFanOut(RSB_WINDOW_COMMAND_CHANNEL);
const fanOutRsbWindowTabHandoff = createIpcFanOut(RSB_WINDOW_TAB_HANDOFF_CHANNEL);
// 右侧栏单页签独立窗口(sidebar tab window)状态 / 页签交回 / 页签持久化变更推送
const fanOutSidebarTabWindowStateChanged = createIpcFanOut(
  'maker:sidebar-tab-window:state-changed',
);
const fanOutSidebarTabWindowTabReturned = createIpcFanOut('maker:sidebar-tab-window:tab-returned');
const fanOutRightSidebarTabsChanged = createIpcFanOut('maker:right-sidebar-tabs:changed');
const fanOutBinaryDownloadProgress = createIpcFanOut('binary-download-progress');
// Settings →「电脑使用」cua-driver 更新的下载进度(main 侧采样后广播)
const fanOutComputerDriverUpdateProgress = createIpcFanOut('computer-driver-update-progress');
const fanOutComputerPermissionGuideCancelled = createIpcFanOut(
  'maker:computer:permission-guide-cancelled',
);
const fanOutComputerPermissionGuideStatusChanged = createIpcFanOut(
  'maker:computer:permission-guide-status-changed',
);
const fanOutAppUpdateProgress = createIpcFanOut('app-update-progress');
// worktree 回收(归档/删除后的异步链)真正跑完 —— renderer 据此重拉 worktree 快照,
// 否则徽标会停在回收前的旧条目上。只在本机窗口内广播。
const fanOutWorktreeChanged = createIpcFanOut('worktree:changed');
const fanOutWorktreeProvisioningChanged = createIpcFanOut('worktree:provisioning:changed');
const fanOutWorktreeCreateProgress = createIpcFanOut('worktree:create-progress');
const fanOutAuthStateChange = createIpcFanOut('auth:state-change');
const fanOutAuthSessionExpired = createIpcFanOut('auth:session-expired');
// 使用统计(TapDB)的同意状态 / 开关变化;renderer 据此即时 init 或 opt-out
const fanOutAnalyticsSettingsChange = createIpcFanOut(ANALYTICS_SETTINGS_CHANGE_CHANNEL);
const fanOutFullscreenChange = createIpcFanOut('fullscreen-change');
const fanOutWindowMaximizedChange = createIpcFanOut('window-maximized-change');
// 窗口是否对用户不可见(最小化 / hide)。装饰动画闸门用它兜底 —— backgroundThrottling
// 关闭时 Renderer 的 document.visibilityState 会一直停在 visible,见 main 侧注释。
const fanOutWindowHiddenChange = createIpcFanOut('window-hidden-change');
const fanOutWindowNavigationGesture = createIpcFanOut(WINDOW_NAVIGATION_GESTURE_CHANNEL);
const fanOutApplicationMenuCommand = createIpcFanOut('app-menu:command');
// 首登轻量数据迁移(mToc)弹窗阶段推送(confirm / running / done / failed)
const fanOutLegacyMigrationState = createIpcFanOut('legacy-migration:state');
const fanOutCorruptionRestored = createIpcFanOut('local-db:corruption-restored');
const fanOutPluginRemovalNoticeAvailable = createIpcFanOut(
  'plugin-market:removal-notice-available',
);
const fanOutPluginUpdateConsentHoldsChanged = createIpcFanOut(
  'plugin-market:update-consent-holds-changed',
);
const fanOutPluginInstallProgress = createIpcFanOut('plugin-market:install-progress');
const fanOutPluginSceneRecommendationsChanged = createIpcFanOut('plugin-market:scene-recommendations-changed');
// #37: release 端检测到 schema drift 时一次性 toast 提示开发者切回 dev 自动修复
const fanOutSchemaDriftWarning = createIpcFanOut('local-db:schema-drift-warning');
const fanOutProjectAliasesChanged = createIpcFanOut('local-db:project-aliases:changed');
const fanOutSessionImportProgress = createIpcFanOut('session-import:progress');
const fanOutSidebarPinnedOrderChanged = createIpcFanOut('sidebar-settings:pinned-order-changed');
const fanOutSidebarHiddenProjectKeysChanged = createIpcFanOut(
  'sidebar-settings:hidden-project-keys-changed',
);
const fanOutSidebarHiddenMainViewGhostIdsChanged = createIpcFanOut(
  'sidebar-settings:hidden-main-view-ghost-ids-changed',
);
const fanOutSidebarProjectOrderChanged = createIpcFanOut(SIDEBAR_PROJECT_ORDER_CHANGED_CHANNEL);
// Workdir File Browser — push events from chokidar (add/change/unlink/...)
const fanOutFileBrowserEvent = createIpcFanOut('maker:file-browser:event');
const fanOutFileBrowserTransfer = createIpcFanOut('maker:file-browser:transfer');
// Project-wide text search (rg-backed) — match/end/error stream events keyed by searchId.
const fanOutSearchEvent = createIpcFanOut('maker:search:event');
// 系统级通知点击回调：把 sessionId 广播给 renderer 做路由跳转。
const fanOutNotificationFocusSession = createIpcFanOut('notification:focus-session');
// 会话已读广播:main 端 clearSessionAttention 后同步给所有窗口。清除来源可能是
// device-link 远程控制端(手机看完会话),renderer 的 sessionAttentionStore 靠这条
// 把本机侧栏红绿点一并清掉(本机自己发起的清除收到回声做幂等 no-op)。
const fanOutSessionAttentionCleared = createIpcFanOut(SESSION_ATTENTION_CLEARED_CHANNEL);
// cindy://(+ 历史 xdt-maker://)深度链接：main 端解析出 sessionId / workingDir 后广播,
// renderer 端 MainLayout 订阅 → 路由 / 聚焦 project。
const fanOutDeepLinkNavigate = createIpcFanOut('deep-link:navigate');
// RSB web-browser plugin:guest webview 内 window.open / target=_blank 路由。
// main 端 webview-security setWindowOpenHandler 把 popup URL 推到这里,renderer
// 端 RightSidebarShell 订阅 → store.addTab 开新 web-browser tab。
const fanOutRsbBrowserPopup = createIpcFanOut('rsb:browser-popup');
const fanOutRsbNativePopupEvent = createIpcFanOut(RSB_NATIVE_POPUP_EVENT_CHANNEL);
// RSB terminal plugin: main 端 PTY onData / onExit 推过来,renderer 按 id filter。
// 每个 tab 自己订阅,fanOut 内部去重 ipcRenderer.on 绑定。
const fanOutTerminalData = createIpcFanOut('terminal:data');
const fanOutTerminalExit = createIpcFanOut('terminal:exit');
// RSB web-browser plugin:guest webview 内 Cmd/Ctrl+L 路由。main 端
// webview-security before-input-event 拦截 → 通知 host renderer 让 active 的
// BrowserTabBody 调 chrome.focusUrlBar()。
const fanOutRsbBrowserFocusUrlBar = createIpcFanOut('rsb:browser-focus-url-bar');
const fanOutRsbBrowserCommand = createIpcFanOut('rsb:browser-command');
// RSB browser bridge:main 端 TabRegistry 在 pin set 变化时通知 renderer 把
// 对应 tab 标记 / 取消标记 automation pinned。renderer 端的 BrowserWebviewPool
// LRU 据此跳过 pinned tab,避免 automation 操作期间 webContents 被销毁。
const fanOutRsbBrowserBridgePin = createIpcFanOut('rsb-browser-bridge:pin');
const fanOutRsbBrowserBridgeUnpin = createIpcFanOut('rsb-browser-bridge:unpin');
const fanOutRsbBrowserBridgeResourceEvent = createIpcFanOut('rsb-browser-bridge:resource-event');
// 资源用量面板:main 订阅驱动采样推送(面板打开才有流量)。
const fanOutProcessMonitorSample = createIpcFanOut(PROCESS_MONITOR_SAMPLE_CHANNEL);
// 本机常驻清单:main 每推进一轮就把清单推来(订阅期间才有流量)。
const fanOutHostDaemonsChanged = createIpcFanOut(HOST_DAEMONS_CHANGED_EVENT);
// Phase 3: RsbWebviewBackend (open/focus/close) push 给 renderer 让它代调 store。
const fanOutRsbBrowserBridgeTabOpRequest = createIpcFanOut('rsb-browser-bridge:tab-op-request');
// session-git-pr-context: HEAD 分支变化 / session PR 引用与状态变化推送
const fanOutGitContextChanged = createIpcFanOut('git-context:changed');
const fanOutGitContextPrRefsChanged = createIpcFanOut('git-context:pr-refs-changed');
const fanOutGitContextPrStatusChanged = createIpcFanOut('git-context:pr-status-changed');
const fanOutGithubConnected = createIpcFanOut('git-context:github-connected');
const fanOutGithubSetupOpen = createIpcFanOut('git-context:github-setup:open');
// 系统级瞬时网络错误 tip：lifecycle 兜底 catch 到 ETIMEDOUT/ECONNRESET 等不杀进程时,
// 把 err.code / address / port 推给 renderer, renderer 自己 toast (带节流) 让用户感知。
const fanOutSystemTransientNetworkError = createIpcFanOut('system:transient-network-error');
// Find in Page (F-FIP-1): Chromium 异步回推匹配数 / 当前 ordinal。
const fanOutFindInPageResult = createIpcFanOut('find-in-page:result');
const fanOutSelectionContextMenuAddToChat = createIpcFanOut(
  SELECTION_CONTEXT_MENU_ADD_TO_CHAT_CHANNEL,
);
// session 级别"终身累计 cost"实时变化（每个 cc done 事件后 main 推）。chip 用它显示"$X.XX session"。
// today aggregate 已搬到 maker.usage.* 下面 (取代老 fanOutUsageTodaySpendChanged + codex.usage.onChanged)。
const fanOutUsageSessionSpendChanged = createIpcFanOut('usage:session-spend-changed');
const fanOutUsageSessionTokensChanged = createIpcFanOut('usage:session-tokens-changed');
// per-message 维度: turn 结束后 main 把该轮费用挂到最后一条 assistant 并推送
// (MessageActionBar 显示)。payload 同时带原始 SDK 分段成本 turnCost* 与展示用
// 用户轮累计 userTurnCost*；账单汇总只消费前者。
const fanOutUsageMessageTurnCost = createIpcFanOut('usage:message-turn-cost');
// per-message 维度: turn 结束检测到模型被上游降级 / 替换时推标记(AssistantMessage
// 渲染降级提示行)。payload: { sessionId, clientId, modelMismatch: { selected, actual } }。
const fanOutUsageMessageModelMismatch = createIpcFanOut('usage:message-model-mismatch');
// FeiShu Bot：状态变化 + 冲突检测 + 注册流程 push channel。
const fanOutFeishuBotStatusChange = createIpcFanOut('feishuBot:status-change');
const fanOutFeishuBotConflict = createIpcFanOut('feishuBot:conflict');
const fanOutFeishuBotRegistrationStatus = createIpcFanOut('feishuBot:registration-status');
// Discord Bot：本机凭证模式；这里只暴露 @cindy/im DiscordIM 的 transport 状态。
const fanOutDiscordBotStatusChange = createIpcFanOut('discordBot:status-change');
// 个人 Telegram Bot：本机凭证模式(BotFather token 直连);同上只暴露 transport 状态。
const fanOutTelegramBotStatusChange = createIpcFanOut('telegramBot:status-change');
const fanOutDingTalkBotStatusChange = createIpcFanOut('dingtalkBot:status-change');
const fanOutDingTalkBotOwnerChange = createIpcFanOut('dingtalkBot:owner-change');
const fanOutWecomBotStatusChange = createIpcFanOut('wecomBot:status-changed');
const fanOutWecomBotRegistrationStatus = createIpcFanOut('wecomBot:registration-status');
// Personal WeChat: main owns auth/polling and broadcasts a credential-free state snapshot.
const fanOutWechatBotStateChange = createIpcFanOut('wechatBot:state-changed');
const fanOutWechatChannelSettingsChange = createIpcFanOut('wechatBot:channel-settings-changed');
const fanOutVoiceInputEvent = createIpcFanOut('voice-input:event');
const fanOutVoiceInputGlobalShortcutTrigger = createIpcFanOut(
  'voice-input:global-shortcut-trigger',
);
const fanOutVoiceInputGlobalOverlayCommand = createIpcFanOut('voice-input:global-overlay-command');
const fanOutVoiceInputDictionaryLearningEvidence = createIpcFanOut(
  VOICE_INPUT_DICTIONARY_LEARNING_EVIDENCE_CHANNEL,
);
const fanOutVoiceInputDataChanged = createIpcFanOut('voice-input:data-changed');
const fanOutVoiceSpeakerStatusChanged = createIpcFanOut(VOICE_SPEAKER_FILTER_CHANNELS.statusChanged);
const fanOutVoiceLocalAsrStatusChanged = createIpcFanOut(VOICE_LOCAL_ASR_CHANNELS.statusChanged);
// 挂起/锁屏 → renderer 释放 fast activation 的保活麦克风(见 shared/voiceInputPowerIpc)。
const fanOutVoiceInputPowerStateChange = createIpcFanOut(VOICE_INPUT_POWER_STATE_CHANNEL);
// 应用级快捷键 override 变化广播 (设置页改绑 / reset 后 main 推全量 overrides,
// renderer 侧 appShortcutStore 订阅热更新)。
const fanOutAppShortcutsChanged = createIpcFanOut('app-shortcuts:changed');
const fanOutLocalThemesChanged = createIpcFanOut('local-themes:changed');
// 主界面布局树变化广播 (layout:set / layout:reset 后 main 推全量布局快照,
// 多窗口热更新;见 main/layout/index.ts)。
const fanOutLayoutChanged = createIpcFanOut('layout:changed');
// 意识仓库变化广播 (install/uninstall 后 main 推全量已装清单,多窗口热更新;
// 见 main/cindy-brain/index.ts)。
const fanOutRetirementOpen = createIpcFanOut('ghosts:retirement-open');
const fanOutGithubPluginReleaseProgress = createIpcFanOut('ghosts:github-release:progress');
const fanOutGhostsChanged = createIpcFanOut('ghosts:changed');
const fanOutGhostUiPromptsChanged = createIpcFanOut('ghosts:ui-prompts-changed');
const fanOutGhostWorkdirPrefsChanged = createIpcFanOut('ghosts:workdir-prefs-changed');
// Client mode: the Host mirror's errand slice became authoritative (or one plugin changed).
const fanOutGhostErrandPrefsChanged = createIpcFanOut('ghosts:errand-prefs-changed');
const fanOutPluginPublisherProgress = createIpcFanOut('plugin-publisher:progress');
const fanOutPluginPublisherConfirm = createIpcFanOut('plugin-publisher:confirm');
const fanOutGhostSetupNavigate = createIpcFanOut('maker:plugin-setup:navigate');
// Plugin 顶部已安装快捷行的最近使用顺序，多窗口同步。
const fanOutGhostRecentUsageChanged = createIpcFanOut('ghosts:recent-usage-changed');
// 双击 .cindy 转交信号(main 缓存路径,renderer 收信号后来取,统一走一键安装流程)。
const fanOutGhostInstallRequested = createIpcFanOut('ghosts:install-requested');
// 意识运行时状态广播(crashed/fused → 面板原地错误接管态)。
const fanOutGhostRuntimeChanged = createIpcFanOut('ghosts:runtime-changed');
// 设置页接回旧作品库后，对应插件面板从磁盘重新加载。
const fanOutGhostLibraryReplaced = createIpcFanOut('ghosts:library-replaced');
// 意识面板「点图看大图」推送(main 拦下 /preview/ 导航并过闸后推 cindy-media 地址)。
const fanOutGhostPreviewMedia = createIpcFanOut('ghosts:preview-media');
// 意识聊天卡片更新推送(卡槽③:card-update 过闸后带 html 全量推,renderer 免回查)。
const fanOutGhostCardUpdated = createIpcFanOut('ghosts:card-updated');
// 意识后台活动(card-action 干活)会话忙闲推送(0↔1 转变才推;侧栏呼吸用)。
const fanOutGhostSessionActivity = createIpcFanOut('ghosts:session-activity');
// 用户消息被意识钩子拦下(卡槽①:renderer 把乐观气泡原地降级为被拦态)。
const fanOutGhostMessageBlocked = createIpcFanOut('ghosts:user-message-blocked');
// 用户消息被意识钩子改写(卡槽①:renderer 把气泡正文换成改写版并留痕署名)。
const fanOutGhostMessageRewritten = createIpcFanOut('ghosts:user-message-rewritten');
// AI 回复被出口钩子(will-assistant-message)改写(renderer 气泡静默换文本)。
const fanOutGhostAssistantRewritten = createIpcFanOut('ghosts:assistant-message-rewritten');
// 出口钩子后台处理中/完成的轻指示(renderer 在该 assistant 气泡挂"意识处理中")。
const fanOutGhostAssistantPending = createIpcFanOut('ghosts:assistant-message-pending');
// 意识钩子熔断(连续超时/崩溃 → 降级只旁听,renderer 弹提示)。
const fanOutGhostHookFused = createIpcFanOut('ghosts:hook-fused');
// 意识系统提示(notify 槽:宿主 Toast 渲染,带意识身份头)。
const fanOutGhostNotify = createIpcFanOut('ghosts:notify');
const fanOutRemoteSettingsDirectory = createIpcFanOut('device-link:plugin-settings:directory');
const fanOutRemoteSettingsStatus = createIpcFanOut(REMOTE_PLUGIN_SETTINGS_STATUS);
// 意识未读角标(badge 槽:插件入口与插件卡上的绿点,持久状态非一次性 toast)。
const fanOutGhostBadge = createIpcFanOut('ghosts:badge');
// 未读全量快照(换账号后整表替换;逐条 badge 只表达增量)。
const fanOutGhostUnreadSnapshot = createIpcFanOut('ghosts:unread-snapshot');
// 意识确认弹窗(confirm 槽:renderer 用主机同款 ConfirmDialog 弹,答案回 main)。
// main 只投单个窗口(不广播),所以这里落地的窗口就是该弹框的唯一归属。
const fanOutGhostConfirmRequest = createIpcFanOut('ghosts:confirm-request');
const fanOutGhostConfirmDismissed = createIpcFanOut('ghosts:confirm-dismissed');
// 插件表单弹窗(form 槽:renderer 画主机表单,答复回 main)。main 只投获得焦点的那个窗口;
// 超时或切账号时再发 dismissed 收起。
const fanOutGhostFormRequest = createIpcFanOut('ghosts:form-request');
const fanOutGhostFormDismissed = createIpcFanOut('ghosts:form-dismissed');
const fanOutGhostModelPickerRequest = createIpcFanOut('ghosts:model-picker:request');
const fanOutGhostModelPickerDismissed = createIpcFanOut('ghosts:model-picker:dismissed');
const fanOutForgeOidcInstallConfirmRequest = createIpcFanOut('forge-oidc-install:confirm-request');
// 插件安装／更新确认(main 只投给发起安装的那个窗口;超时或取消时再发 dismissed 收起)。
const fanOutGhostInstallConsentRequest = createIpcFanOut('ghosts:install-consent:request');
const fanOutGhostInstallConsentDismissed = createIpcFanOut('ghosts:install-consent:dismissed');
// 插件预览开页(preview 槽:renderer 在右侧栏开 web-browser 标签)。
const fanOutGhostPreviewOpen = createIpcFanOut('ghosts:preview-open');
const fanOutGhostTaskViewOpen = createIpcFanOut('ghosts:task-view-open');
// 插件自动化草稿(agent 槽 schedule 加档:renderer 开自动化创建面板并预填)。
const fanOutGhostScheduleDraft = createIpcFanOut('ghosts:schedule-draft');
const fanOutVoiceInputModifierShortcutKeys = createIpcFanOut('voice-input:modifier-shortcut-keys');
// 「待授权」快捷键在设置页之外自动恢复失败（helper 起不来）。设置页不在,它的 toast 也就
// 不在,所以由常挂载的 MainLayout 接这条并提示。main 侧一次 App 运行只推一次。
const fanOutVoiceInputShortcutRecoveryFailed = createIpcFanOut(
  'voice-input:shortcut-recovery-failed',
);
// Remote SSH (Phase A) — host status fan-out. Channel literal kept in
// sync with REMOTE_SSH_PUSH.STATUS_CHANGED in main/remote-ssh/index.ts;
// preload can't import from main due to vite chunking.
const fanOutRemoteSshStatus = createIpcFanOut('maker:remote-ssh:status-changed');
const fanOutRemoteSshHosts = createIpcFanOut('maker:remote-ssh:hosts-changed');
// Phase B — install progress events (per hostId + agentKind).
const fanOutRemoteSshInstallProgress = createIpcFanOut('maker:remote-ssh:install-progress');
// Phase D — silent install status (maker:send 触发的自动 install 给 toast 用)。
const fanOutRemoteSshSilentInstallStatus = createIpcFanOut(
  'maker:remote-ssh:silent-install-status',
);
// cc-mgr 版本不匹配的 banner push (per hostId set / clear)。
const fanOutRemoteSshCcMgrUpgradeAvailable = createIpcFanOut(
  'maker:remote-ssh:cc-mgr-upgrade-available',
);
// Hook 连接(hook-control)状态推送(单条连接快照)。
const fanOutHookControlStatus = createIpcFanOut('maker:hook-control:status-changed');
// 所有官方机器人共用的项目偏好快照推送(含 IM 里 /model 卡改动并入后的实时同步)。
const fanOutHookControlSharedPrefs = createIpcFanOut('maker:hook-control:shared-prefs-changed');
const fanOutHookControlTelegramBehavior = createIpcFanOut(
  'maker:hook-control:telegram-behavior-changed',
);
// 目录模型来源偏好全量推送(本地写入后广播, 多窗口设置页同步)。
const fanOutHookControlWorkspaceProviderSource = createIpcFanOut(
  'maker:hook-control:workspace-provider-source-changed',
);

// ─── Maker Core 一阶段重构（新链路）── 与 cc-agent:* / codex:* 双轨并行 ─────
const fanOutHostConnection = createIpcFanOut('host-client:connection');
const fanOutMakerEvent = createIpcFanOut('maker:event');
const fanOutMakerAgentsChanged = createIpcFanOut('maker:agents:changed');
const fanOutMakerTurnChangeSetUpdated = createIpcFanOut('maker:turn-change-set:updated');
const fanOutMakerStatusChanged = createIpcFanOut('maker:status-changed');
const fanOutMakerAuxiliaryModelHealthChanged = createIpcFanOut('maker:auxiliary-model-health');
const fanOutMakerInputProjection = createIpcFanOut('maker:input:projection');
const fanOutMakerInteractionRequest = createIpcFanOut('maker:interaction-request');
const fanOutMakerInteractionDismissed = createIpcFanOut('maker:interaction-dismissed');
// Agent 鉴权 + today usage push (取代老 codex:auth:state-changed / codex-oauth / codex:usage:changed)
const fanOutMakerAuthStateChanged = createIpcFanOut('maker:auth:state-changed');
// Plugin-provided task engines (docs/plans/acp-plugin-bridge.md); local only.
const fanOutPluginEnginesChanged = createIpcFanOut('maker:plugin-engines-changed');
const fanOutMakerAuthLoginProgress = createIpcFanOut('maker:auth:login-progress');
// 自定义供应商增删改广播 → 各 useProviders 实例 refetch（设置页列表 + 对话模型选择器 live 刷新）。
const fanOutQianfanQuotaChanged = createIpcFanOut('maker:provider:qianfan-quota-changed');
const fanOutBailianQuotaChanged = createIpcFanOut('maker:provider:bailian-quota-changed');
const fanOutMakerProvidersChanged = createIpcFanOut('maker:provider:changed');
const fanOutMakerChatEmbeddingChanged = createIpcFanOut('maker:chat-embedding:changed');
const fanOutMakerLocalModelStatus = createIpcFanOut('maker:local-model:status');
const fanOutMakerLocalModelPullProgress = createIpcFanOut('maker:local-model:pull-progress');
const fanOutMakerLocalModelInstallProgress = createIpcFanOut('maker:local-model:install-progress');
const fanOutMakerProviderOAuthProgress = createIpcFanOut('maker:provider:oauth:progress');
// 自定义 MCP 服务器增删改广播 → 设置页 McpServersSection refetch。
const fanOutMakerMcpChanged = createIpcFanOut('maker:mcp:changed');
const fanOutMcpAppComposerAttachment = createIpcFanOut('maker:mcp-apps:composer-attachment');
// 自定义供应商上游错误的结构化广播（payload = { agent, providerId, providerName, code, retryable, status }）。
const fanOutMakerProviderUpstreamError = createIpcFanOut('maker:provider:upstream-error');
// Claude Auto classifier 失败后单会话降级到 ask 的结构化广播。
const fanOutMakerAutoPermissionFallback = createIpcFanOut('maker:auto-permission:fallback');
const fanOutMakerCodexRuntimeRouteChanged = createIpcFanOut('maker:codex-runtime-route-changed');
// 延迟凭证切换在 turn 结束兑现的广播(payload = { sessionId, model, providerId })。
const fanOutMakerSessionCredentialSwitchApplied = createIpcFanOut(
  'maker:session-credential-switch-applied',
);
const fanOutMakerSessionCredentialSwitchFailed = createIpcFanOut(
  'maker:session-credential-switch-failed',
);
const fanOutMakerClaudeSessionRouteChanged = createIpcFanOut('maker:claude-session-route-changed');
// 会话后台活动翻转广播(payload = { sessionId, active }):turn 已结束但 CC 子进程仍在调模型。
const fanOutMakerSessionBackgroundActivityChanged = createIpcFanOut(
  'maker:session-background-activity-changed',
);
// 「回合已结束但后台命令仍在工作」翻转广播(payload = { sessionId, active }),任务列表显示运行中用。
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
const fanOutMakerUsageTodaySpend = createIpcFanOut('usage:today-spend-changed'); // Claude USD
const fanOutMakerUsageTodayTokens = createIpcFanOut('usage:today-tokens-changed'); // Codex token
const fanOutMakerUsageModelPricing = createIpcFanOut('usage:model-pricing-changed');
const fanOutMakerUsageReferenceModelPricing = createIpcFanOut(
  'usage:reference-model-pricing-changed',
);
const fanOutMakerUsageClaudeAccount = createIpcFanOut('usage:claude-account-changed'); // Claude 月度配额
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
const fanOutMakerUsageCodexAccount = createIpcFanOut('usage:codex-account-changed'); // Codex 订阅用量
const fanOutMakerUsageXaiProviderRateLimit = createIpcFanOut(
  'usage:xai-provider-rate-limit-changed',
);
const fanOutMakerUsageXaiRateLimit = createIpcFanOut('usage:xai-rate-limit-changed'); // xAI bridge 限流快照
const fanOutMakerUsageClaudeSubscription = createIpcFanOut('usage:claude-subscription-changed'); // Claude 订阅余量
const fanOutMakerUsageXaiSubscription = createIpcFanOut('usage:xai-subscription-changed'); // SuperGrok 周用量
// 跨 Agent 工作区互转 — 转换进度 push (per step)
const fanOutCrossAgentStep = createIpcFanOut('maker:cross-agent:step');
// Scheduler (Phase 4) — 4 个 SchedulerEvent 类型 ('fired'|'completed'|'failed'|'changed')
// 共用一个 channel；renderer 拿到 payload 后按 .type 分支。
const fanOutScheduleEvent = createIpcFanOut('maker:schedule:event');
const fanOutProjectAutomationEvent = createIpcFanOut('maker:project-automation:event');
// 会话内 /goal 状态变化 push（GoalStatusUpdate）。renderer useGoalStatus 按 sessionId 过滤。
const fanOutGoalStatusChanged = createIpcFanOut('maker:goal:status-changed');
// 设备互联(跨设备远程控制)— presence / relay 连接状态 / 远程事件转发 push
const fanOutDeviceLinkPresenceChanged = createIpcFanOut('device-link:presence-changed');
const fanOutDeviceLinkStatusChanged = createIpcFanOut('device-link:status-changed');
const fanOutDeviceLinkConnectionIssue = createIpcFanOut('device-link:connection-issue');
const fanOutDeviceLinkRemotePush = createIpcFanOut('device-link:remote-push');
const fanOutDeviceLinkControlledState = createIpcFanOut('device-link:controlled-state');
const fanOutDeviceLinkAccessRevoked = createIpcFanOut('device-link:access-revoked');
const fanOutDeviceLinkControlTargetChanged = createIpcFanOut('device-link:control-target-changed');
const fanOutDeviceLinkControlEnabledChanged = createIpcFanOut('device-link:control-enabled-changed');
const fanOutDeviceLinkRemoteTerminalEnabledChanged = createIpcFanOut('device-link:remote-terminal-enabled-changed');
const fanOutDeviceLinkKeepAwakeChanged = createIpcFanOut('device-link:keep-awake-changed');
const fanOutDeviceLinkRemotePowerControlChanged = createIpcFanOut('device-link:remote-power-control-changed');
const fanOutLocalNetworkChanged = createIpcFanOut(LOCAL_NETWORK_LOCAL.CHANGED);
const fanOutRemoteDesktopGuideChanged = createIpcFanOut(DESKTOP_LOCAL.GUIDE_CHANGED);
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
// 另一台电脑在用本机设备身份的确认 / 撤销(payload = { conflict })
const fanOutDeviceLinkIdentityConflict = createIpcFanOut(DEVICE_LINK_PUSH.IDENTITY_CONFLICT);
// 控制端:目标设备「无响应」熔断状态翻转(payload = { deviceId, unresponsive })
const fanOutDeviceLinkResponsivenessChanged = createIpcFanOut('device-link:responsiveness-changed');
const fanOutDeviceLinkPeerLinkReopened = createIpcFanOut(DEVICE_LINK_PUSH.PEER_LINK_REOPENED);
const fanOutDeviceLinkPeerLinkReset = createIpcFanOut(DEVICE_LINK_PUSH.PEER_LINK_RESET);
// 远程连接拓扑:对端链路变化(payload = 全量快照)
const fanOutDeviceLinkPeerLinksChanged = createIpcFanOut(DEVICE_LINK_PUSH.PEER_LINKS_CHANGED);
const fanOutDeviceLinkDeviceDirectoryInvalidated = createIpcFanOut(DEVICE_LINK_PUSH.DEVICE_DIRECTORY_INVALIDATED);
const fanOutDeviceLinkOfflineInboxIntentsChanged = createIpcFanOut(
  DEVICE_LINK_PUSH.OFFLINE_INBOX_INTENTS_CHANGED,
);

// device-link 模型列表写穿:被控端本地 main → 自身 renderer,把控制端写穿的草稿 / 会话 pref
// 交给 renderer 调它原来的本地 setter。仅被控端进程会收到(控制端从不收 → 监听不误触发)。
const fanOutMakerDraftPrefApply = createIpcFanOut('maker:draft-pref:apply');
const fanOutMakerWorktreePrefApply = createIpcFanOut('maker:worktree-pref:apply');
const fanOutNewMakerWorktreeBranchChanged = createIpcFanOut(
  'maker:new-maker-worktree-branch:changed',
);
const fanOutWorkerCreationPrefsApply = createIpcFanOut('maker:worker-creation-prefs:apply');
const fanOutWorkerRolesApplyRequest = createIpcFanOut('maker:worker-roles:apply-request');
const fanOutMakerSessionPrefApply = createIpcFanOut('maker:session-pref:apply');
const fanOutAppearanceSettingsChanged = createIpcFanOut('appearance-settings:changed');
const fanOutCompanionWallpapersChanged = createIpcFanOut('companion-wallpapers:changed');

// 跨 Agent 迁移项的 wire 形态（同 main/cross-agent-convert/types.ts 的 MigrationItem，
// 但 preload 是单独编译单元，不便 import；renderer 真正消费在 vite-env.d.ts 重新声明）。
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
  /** Present only when queried for a Bot runtime context. */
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
  /** False keeps background page reads from broadcasting into the permission guide. */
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
  /** The latest background update in this app run. */
  autoUpdated?: { fromVersion: string; version: string; at: number; permissionsNeedAttention: boolean };
}

const appDisplayVersionInfo = ipcRenderer.sendSync('get-app-display-version-info') as {
  display: string;
  detail: string;
};

// 运行期端点清单(main 在 createWindow 前解析完成;首帧同步可用)。
// 只暴露 renderer 实际消费的字段,新增消费点时在此处扩展。
const clientEndpointsInfo = ipcRenderer.sendSync('client-endpoints:get-sync') as {
  websiteUrl: string;
};

let appearanceSettingsInfo = ipcRenderer.sendSync(
  'appearance-settings:get-sync',
) as AppearanceSettings | null;
// Keep the bootstrap snapshot current even before a terminal mounts. Register
// before renderer subscriptions so getSync() sees the same update as onChanged.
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

const readMicrophonePermissionSnapshot = createMicrophonePermissionSnapshot();
const voiceInputDataSnapshot = createVoiceInputDataSnapshot();

const remoteReads = createRemoteReadBridge(ipcRenderer);
let authStartupHints: DesktopAuthStartupHints | null | undefined;
function readAuthStartupHints(): DesktopAuthStartupHints | null {
  if (authStartupHints === undefined) {
    const hints = ipcRenderer.sendSync(AUTH_STARTUP_HINTS_SYNC_CHANNEL, true) as DesktopAuthStartupHints | null;
    authStartupHints = hints ?? null;
  }
  return authStartupHints;
}

contextBridge.exposeInMainWorld('electronAPI', {
  /** Same opaque owner key as owners/<scope>; never persist the raw account id in renderer preferences. */
  workerPrefsOwnerScopeKey: (ownerId: string): string => workerPrefsOwnerScopeKey(ownerId),
  setForegroundLightboxOpen: (layerId: number, open: boolean): void =>
    ipcRenderer.send('voice-input:foreground-lightbox-state', { layerId, open }),
  hostClientMode: process.argv.includes(HOST_CLIENT_MODE_ARGUMENT),
  hostConnection: {
    client: 'desktop',
    onStateChanged: (callback: (state: HostConnectionState) => void): (() => void) => {
      const unsubscribe = fanOutHostConnection(data => callback(data as HostConnectionState));
      // Only explicit Host client mode installs the observer. Normal desktop
      // startup neither opens a connection nor receives a connection banner.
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
    answerConfirmation: (requestId: string, confirmed: boolean): Promise<boolean> =>
      ipcRenderer.invoke('local-agent:confirmation:answer', requestId, confirmed),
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
  // 新电脑设置：只暴露固定的几次调用；计划、安装与写入都由 Main 复核。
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
    list: () => ipcRenderer.invoke('companion-import', 'packages'),
    invite: (input: import('../shared/botMarket').BotPackageIdentity & { locale?: string }) => ipcRenderer.invoke('companion-import', 'invite-package', input),
    status: (requestId: string) => ipcRenderer.invoke('companion-import', 'status', requestId),
  } satisfies import('../shared/botMarket').BotMarketApi,
  companionImport: {
    sources: () => ipcRenderer.invoke('companion-import', 'sources'),
    preview: (sourceId: string) => ipcRenderer.invoke('companion-import', 'preview', sourceId),
    start: (selection: CompanionImportSelection) => ipcRenderer.invoke('companion-import', 'start', selection),
    status: (requestId: string) => ipcRenderer.invoke('companion-import', 'status', requestId),
    grokBotGuide: () => ipcRenderer.invoke('companion-import', 'grok-bot-guide'),
    openGrokBotApp: () => ipcRenderer.invoke('companion-import', 'open-grok-bot'),
    pickGrokBotExportFile: () => ipcRenderer.invoke('companion-import', 'pick-grok-bot-file'),
    importGrokBotExportText: (text: string) => ipcRenderer.invoke('companion-import', 'import-grok-bot-text', text),
  } satisfies CompanionImportApi,
  platform: process.platform,
  accessibilitySupport: createAccessibilitySupportBridge(),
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
  clientEndpoints: { websiteUrl: clientEndpointsInfo?.websiteUrl ?? '' },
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
  windowSidebarExpansion: (width: number, shrink?: number, adopt?: boolean): Promise<number> => ipcRenderer.invoke('window-sidebar-expansion', width, shrink, adopt),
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
  /**
   * 手动窗口拖拽(no-drag 元素上"按住拖动移动窗口"):start 后 main 用光标
   * 位置驱动本窗口跟随,直到 stop。见 main/windowManualDrag.ts。
   */
  windowDragMoveStart: () => ipcRenderer.send('window-drag-move-start'),
  windowDragMoveStop: () => ipcRenderer.send('window-drag-move-stop'),
  /**
   * mac ⌘W 的窗口级 fallback:对本窗口 win.close()(主窗被 main 的 close handler
   * 转成隐藏,副窗正常关闭)。与 windowClose(自定义 X,主窗 = 退出 app)语义不同。
   */
  windowCloseSelf: () => ipcRenderer.send('window-close-self'),
  /**
   * 查询当前是否有 session 在 turn 中。WindowControls 用它决定关闭按钮是否弹确认框。
   * splash / login 阶段 maker-ipc handler 还没注册时,invoke 会 reject — 由调用方
   * catch 后兜底当作 false (那个阶段本来就不可能有 in-flight)。
   */
  anySessionInTurn: (): Promise<boolean> => ipcRenderer.invoke('maker:any-session-in-turn'),
  pageZoomIn: (): Promise<{ ok: true; zoomFactor: number }> => ipcRenderer.invoke('page-zoom:in'),
  pageZoomOut: (): Promise<{ ok: true; zoomFactor: number }> => ipcRenderer.invoke('page-zoom:out'),
  pageZoomReset: (): Promise<{ ok: true; zoomFactor: number }> =>
    ipcRenderer.invoke('page-zoom:reset'),
  // Main window only (see cloudBridges.ts).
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
  // AI 作答文风（文言、唐诗……；文言界面与简体 / 繁體中文界面都可选，只影响本机发起的轮次）。
  setClassicalReplyStyle: (style: string): Promise<{ ok: true }> =>
    ipcRenderer.invoke('app-locale:set-classical-style', style),

  // 主进程兜底 catch 到瞬时网络错误时推一次 (lifecycle.ts), payload: { code, address?, port? }。
  // 节流由 renderer 侧 (systemNetworkErrorToast.ts) 负责, 这里只透传, 不去重。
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

  // Renderer 日志转发到 main.log（全级别 + scope，dev/packaged 都调用，
  // main 端按 LOG_LEVEL 过滤）
  logToMain: (
    level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal',
    scope: string,
    msg: string,
  ): void => ipcRenderer.send('renderer:log', level, scope, msg),

  /** 开屏卡住时上报一次启动门快照;main 校验字段后写进可上传的诊断日志。 */
  reportStartupGateStall: (snapshot: StartupGateStallSnapshot): void =>
    ipcRenderer.send(STARTUP_GATE_STALL_CHANNEL, snapshot),

  cindyFiles: {
    open: (filePath: string): Promise<CindyFileOpenResult> => ipcRenderer.invoke('cindy-files:open', filePath),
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
    // 导入 VSCode / Obsidian 主题文件。对话框与读文件都在 main 侧,这里不接受
    // 任何路径参数。失败走 IPC 错误协议(reject,renderer 用 extractIpcError 解码)。
    importExternal: (): Promise<LocalThemeImportResult> =>
      ipcRenderer.invoke('local-themes:import') as Promise<LocalThemeImportResult>,
    onChanged: (cb: (payload: LocalThemesResult) => void): (() => void) =>
      fanOutLocalThemesChanged((data) => cb(data as LocalThemesResult)),
  },

  // RSB terminal tab(PTY 后端 + xterm.js)
  // - create / write / resize / dispose / restart: 单 PTY 生命周期管理
  // - listAvailableShells / get|setDefaultShellPref: Settings 个性化下拉用
  // - onData / onExit: main → renderer 推送(fanOut 内部一次绑定多订阅,每个 tab 自己按 id filter)
  terminal: {
    create: (params: unknown) => ipcRenderer.invoke('terminal:create', params),
    write: (id: string, data: string) => ipcRenderer.invoke('terminal:write', id, data),
    resize: (id: string, cols: number, rows: number) =>
      ipcRenderer.invoke('terminal:resize', id, cols, rows),
    dispose: (id: string) => ipcRenderer.invoke('terminal:dispose', id),
    restart: (id: string) => ipcRenderer.invoke('terminal:restart', id),
    listAvailableShells: () => ipcRenderer.invoke('terminal:list-available-shells'),
    getDefaultShellPref: () => ipcRenderer.invoke('terminal:get-default-shell-pref'),
    setDefaultShellPref: (value: string) =>
      ipcRenderer.invoke('terminal:set-default-shell-pref', value),
    onData: (cb: IpcCallback) => fanOutTerminalData(cb),
    onExit: (cb: IpcCallback) => fanOutTerminalExit(cb),
  },

  // 应用级快捷键 (shared/appShortcuts registry 的用户 override 通道)。
  // renderer 拿 overrides 与平台能力, 生效值合并在 renderer 侧用同一份
  // shared 代码完成 —— 与 main 消费端判定不漂移。
  appShortcuts: {
    getState: (): {
      overrides: Record<string, unknown>;
      platform: string;
      linuxX11?: boolean;
      globalFailures?: unknown;
    } => ipcRenderer.sendSync('app-shortcuts:get'),
    setOverride: (id: string, combo: unknown): Promise<{ overrides: Record<string, unknown> }> =>
      ipcRenderer.invoke('app-shortcuts:set-override', id, combo),
    clearOverride: (id: string): Promise<{ overrides: Record<string, unknown> }> =>
      ipcRenderer.invoke('app-shortcuts:clear-override', id),
    resetAll: (): Promise<{ overrides: Record<string, unknown> }> =>
      ipcRenderer.invoke('app-shortcuts:reset-all'),
    // 设置页录制态通知: main 侧据此暂停菜单 accelerator 注册与 before-input
    // 消费 (录制互斥的 main 半边; renderer 半边是 body dataset 旗标)。
    setRecording: (active: boolean): void =>
      ipcRenderer.send('app-shortcuts:set-recording', active),
    onChanged: fanOutAppShortcutsChanged,
  },

  // 主界面布局树 (shared/layoutTree.ts)。getStateSync 走 sendSync:布局必须
  // 首帧就位,禁止"先渲染默认再跳成用户布局"(设计规范规则 7);文件极小,
  // 同步读不卡启动,与 app-shortcuts:get 同模式。
  layout: {
    getStateSync: (): { layout: unknown } => ipcRenderer.sendSync('layout:get'),
    set: (layout: unknown): Promise<{ layout: unknown; persisted: boolean }> =>
      ipcRenderer.invoke('layout:set', layout),
    reset: (): Promise<{ layout: unknown; persisted: boolean }> =>
      ipcRenderer.invoke('layout:reset'),
    onChanged: fanOutLayoutChanged,
  },

  // 意识仓库 (shared/ghost.ts)。listSync 走 sendSync:意识面板要与内置
  // 面板同帧注册进布局引擎(规则 7 无跳变);目录扫描极小,同步读不卡启动。
  /** 模型组：路线与模式的配置，以及把选中的一项解析成现在能用的具体模型。 */
  modelGroups: {
    commit: (decisionId: string): Promise<boolean> => ipcRenderer.invoke('model-groups:commit', decisionId),
    get: (options?: import('../shared/modelGroups').ModelGroupGetOptions): Promise<import('../shared/modelGroups').ModelGroupsConfig> =>
      options ? ipcRenderer.invoke('model-groups:get', options) : ipcRenderer.invoke('model-groups:get'),
    set: (config: import('../shared/modelGroups').ModelGroupsConfig): Promise<import('../shared/modelGroups').ModelGroupsConfig> =>
      ipcRenderer.invoke('model-groups:set', config),
    resolve: (request: import('../shared/modelGroups').ModelGroupResolveRequest): Promise<import('../shared/modelGroups').ModelGroupResolveResult> =>
      ipcRenderer.invoke('model-groups:resolve', request),
    /** 最近几次新任务从路线或模式里选了谁，最新在前。 */
    decisions: (): Promise<import('../shared/modelGroupDecisions').ModelGroupDecision[]> => ipcRenderer.invoke('model-groups:decisions'),
    /** 记下这个任务是经哪条路线或模式建的、现在用着哪个候选。 */
    bindSession: (request: import('../shared/modelGroups').ModelGroupBindSessionRequest): Promise<import('../shared/modelGroups').ModelGroupBindSessionResult> => ipcRenderer.invoke('model-groups:bind-session', request),
    /** 解除任务的智能路由持续托管，保留当前具体模型。 */
    unbindSession: (request: { sessionId: string }): Promise<{ ok: boolean; unbound: boolean }> =>
      ipcRenderer.invoke('model-groups:unbind-session', request),
    /** 读取任务当前是否处于智能路由持续托管状态及所属路由信息。 */
    getSessionBinding: (request: { sessionId: string }): Promise<import('../shared/modelGroups').ModelGroupSessionBindingView | null> =>
      ipcRenderer.invoke('model-groups:get-session-binding', request),
    /** 撞配额时同一条路线里还能接着用的下一个来源；没有为 null。 */
    switchOffer: (request: { sessionId: string; providerGroupExhausted?: boolean }): Promise<import('../shared/modelGroups').ModelGroupSwitchOffer | null> =>
      ipcRenderer.invoke('model-groups:switch-offer', request),
    /** 本机任务：用户点了横幅「换到 X 继续」，由 main 立即换到这个来源(与自动接替同一条切换)。 */
    applySwitchOffer: (request: {
      sessionId: string;
      offer: import('../shared/modelGroups').ModelGroupSwitchOffer;
      providerGroupExhausted?: boolean;
    }): Promise<import('../shared/modelGroups').ModelGroupApplySwitchOfferResult> =>
      ipcRenderer.invoke('model-groups:apply-switch-offer', request),
  },

  ghosts: {
    activateBrowser: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('ghosts:activate-browser', id),
    mailPreview: (sessionId: string, url: string, read: boolean, opened = false, providerId?: string) => ipcRenderer.invoke('ghosts:mail-preview', sessionId, url, read, opened, providerId),
    openRemoteSettings: (target: import('../shared/remotePluginSettings').RemotePluginSettingsTarget): Promise<import('../shared/remotePluginSettings').RemotePluginSettingsView> =>
      ipcRenderer.invoke('device-link:plugin-settings:open', target),
    closeRemoteSettings: (id: string): Promise<void> => ipcRenderer.invoke('device-link:plugin-settings:close', id),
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
        // MRU 是非关键展示数据；main 不可用 /旧版无 channel 时首屏按空历史渲染。
        return { ids: [] };
      }
    },
    markUsed: (id: string): Promise<{ ids: string[] }> =>
      ipcRenderer.invoke('ghosts:mark-used', id),
    /**
     * 未读角标快照(badge 槽)。同步读:绿点要与插件入口同帧出现,
     * 先渲染成"无未读"再补一颗点是可见跳变。main 不可用 / 旧版无 channel
     * 时按"全无未读"降级(未读是提醒不是内容,缺了不影响可用)。
     */
    unreadSync: (): { entries: { ghostId: string; summary?: string; at: number }[] } => {
      try {
        const result = ipcRenderer.sendSync('ghosts:unread') as { entries?: unknown } | null;
        if (!Array.isArray(result?.entries)) return { entries: [] };
        const entries: { ghostId: string; summary?: string; at: number }[] = [];
        for (const raw of result.entries) {
          if (typeof raw !== 'object' || raw === null) continue;
          const { ghostId, summary, at } = raw as Record<string, unknown>;
          if (typeof ghostId !== 'string' || typeof at !== 'number') continue;
          entries.push({ ghostId, ...(typeof summary === 'string' ? { summary } : {}), at });
        }
        return { entries };
      } catch {
        return { entries: [] };
      }
    },
    /**
     * 用户侧熄灭未读(打开面板 = 明确已读)。
     * `seenAt` = renderer **当时实际看到的那条**的点亮时刻,必须原样转发:
     * main 靠它做条件删除,不转发的话 handler 收到 undefined 就退化成无条件
     * 删除,插件的新点亮先到时会把用户还没看到的新摘要一并抹掉(codex review)。
     */
    clearUnread: (id: string, seenAt?: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('ghosts:clear-unread', id, seenAt),
    /** 配置就绪检查(插件页「使用」前置门;main 现查凭证/账号/连接/kv)。 */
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
      },
    ): Promise<{ ghost: unknown }> => ipcRenderer.invoke('ghosts:update', lizFilePath, opts),
    /**
     * 插件「模型与任务」配置(快问快答与插件新建任务共用;sendSync 首帧同帧渲染)。
     * auxiliaryModelLabel = 当前系统辅助模型的显示名(未选模型时快问快答跟随它)。
     */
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
    /** 详情页「导出 .cindy」:main 打包安装目录 → 系统保存对话框落盘。 */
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
    /** 本插件声明的控制节点(运行前检查)与生效状态。 */
    getControlPoints: (id: string): Promise<GhostControlPointInfo[]> =>
      ipcRenderer.invoke('ghosts:control-points:get', id),
    /** 任务「前置检查」可选的插件(仅本机窗口,不进 device-link)。 */
    listControlPointCandidates: (point: import('../shared/ghost').GhostControlPointId): Promise<GhostControlPointCandidate[]> =>
      ipcRenderer.invoke('ghosts:control-points:candidates', point),
    /** 自动化「事件」触发可选的插件来源(仅本机窗口,不进 device-link)。 */
    listEventSources: (): Promise<import('../shared/ghost').GhostEventSourceCandidate[]> =>
      ipcRenderer.invoke('ghosts:event-sources'),
    runtimePlugins: (sessionId: string, settings?: import('../shared/pluginRuntime').RuntimePluginSettings): Promise<import('../shared/pluginRuntime').RuntimePluginSettings> =>
      ipcRenderer.invoke('maker:runtime-plugins', sessionId, settings),
    companionPayloadPlugins: (botId: string, pluginId?: string, enabled?: boolean): Promise<string[]> =>
      ipcRenderer.invoke('maker:companion-payload-plugins', botId, pluginId, enabled),
    /** 新任务「让插件选」：第一条消息发出前问一次插件用哪个模型(仅本机窗口)。 */
    /** 新任务模型选择器里的插件模型(仅本机窗口,不进 device-link)。 */
    listPickerModels: (): Promise<GhostPickerModel[]> => ipcRenderer.invoke('ghosts:models:list'),
    routeNewTask: (pluginId: string, data: GhostStartTaskPointData): Promise<GhostStartTaskRouteResult> =>
      ipcRenderer.invoke('ghosts:start-task:route', pluginId, data),
    /** 详情页「后台任务」:本插件转入后台的任务(仅本机窗口,不进 device-link)。 */
    listBackgroundTasks: (id: string): Promise<{
      items: Array<{ taskId: string; title: string; status: 'active' | 'archived'; updatedAt: number; running: boolean }>;
    }> => ipcRenderer.invoke('ghosts:background-tasks:list', id),
    /** 「显示到任务列表」:与插件 cindy.tasks.setHidden 共用宿主写入口。 */
    revealBackgroundTask: (id: string, taskId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:background-tasks:reveal', id, taskId),
    /** 目录级禁用清单(插件页项目范围视图;sendSync 保证切换同帧渲染)。 */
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
    takePendingInstall: (): Promise<{ filePath: string | null }> =>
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
      options?: { cleared?: true },
    ) =>
      ipcRenderer.invoke('ghosts:model-picker:resolve', {
        requestId,
        route,
        ...(options?.cleared ? { cleared: true } : {}),
      }),
    // 确认弹窗回包(confirm 槽):renderer 把用户的点击送回 main 结算那条挂起的
    // 管子请求。requestId 是 main 铸的,陌生/重复 id 由桥忽略。
    resolveConfirm: (requestId: string, confirmed: boolean): Promise<{ handled: boolean }> =>
      ipcRenderer.invoke('ghosts:confirm:resolve', { requestId, confirmed }),
    onFormRequest: fanOutGhostFormRequest,
    onFormDismissed: fanOutGhostFormDismissed,
    // 表单弹窗回包(form 槽):main 只认投递目标窗口的回包,并按原表单收口 values。
    resolveForm: (requestId: string, answer: import('../shared/ghostForm').GhostFormAnswer): Promise<{ handled: boolean }> =>
      ipcRenderer.invoke('ghosts:form:resolve', { requestId, answer }),
    onForgeOidcInstallConfirmRequest: fanOutForgeOidcInstallConfirmRequest,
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
      card: { callId: string; ghostId: string; html: string; height: number; v: number } | null;
    }> => ipcRenderer.invoke('ghosts:card:get', callId),
    taskArchiveStatus: (id: string) => ipcRenderer.invoke('ghosts:task-archive-status', id),
    listCardsBySession: (
      sessionId: string,
    ): Promise<{
      cards: Array<{ callId: string; ghostId: string; html: string; height: number; v: number }>;
    }> => ipcRenderer.invoke('ghosts:card:list-by-session', sessionId),
    getRemoteCard: (
      deviceId: string,
      sessionId: string,
      callId: string,
    ): Promise<{
      card: { ghostId: string; html: string; height: number; revision: string; externalLinks: boolean; mailUpload?: boolean } | null;
      unsupported?: true;
      failed?: true;
    }> => ipcRenderer.invoke('ghosts:card:get-remote', deviceId, sessionId, callId),
    uploadRemoteMailAttachment: (deviceId: string): Promise<{ ok: boolean; attachment: { url: string; name: string } | null }> =>
      ipcRenderer.invoke('ghosts:card:remote-mail-attachment', deviceId),
    // 会话切换上报(订阅槽① did-session-switched 的数据源):路由 effect 每次
    // 路由变化调,单向 send 零等待;去重/资格门全在 main。
    noteSessionFocused: (sessionId: string | null): void =>
      ipcRenderer.send('ghosts:session-focused', sessionId),
    reportCardHeight: (callId: string, height: number): Promise<{ ok: true }> =>
      ipcRenderer.invoke('ghosts:card:report-height', callId, height),
    // 交互卡(v2)按钮点击回传:renderer 受信桥捕获 data-ghost-action 点击后调,
    // 主机验卡片归属→唤醒意识→管子下发 card-action 事件。fire-and-forget。
    // prompt 仅 data-ghost-prompt 类动作有(宿主输入框收集的用户文字)。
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
    // Library(持久作品库)设置面:概览/选位置(宿主弹原生选择器)/绑定/
    // 迁移/回默认/解绑/删除。删除的破坏性确认在 Renderer 完成。
    usageSummary: (id: string): Promise<import('../shared/pluginUsage').PluginUsageSummary | null> => ipcRenderer.invoke('ghosts:usage-summary', id),
    recordViewActivation: (activation: import('../shared/pluginUsage').PluginViewUsageActivation): Promise<void> =>
      ipcRenderer.invoke('ghosts:record-view-activation', activation),
    usageHistory: (): Promise<{ subjectId: string; ghostId: string; displayName: string; sourceKind: string }[]> => ipcRenderer.invoke('ghosts:usage-history'),
    usageHistorySummary: (subjectId: string): Promise<import('../shared/pluginUsage').PluginUsageSummary | null> => ipcRenderer.invoke('ghosts:usage-history-summary', subjectId),
    clearUsage: (subjectId: string | null): Promise<void> => ipcRenderer.invoke('ghosts:usage-clear', subjectId),
    readme: (id: string, locale?: string): Promise<import('@cindy/plugin-protocol').GhostReadmeContent | null> =>
      ipcRenderer.invoke('ghosts:readme', id, locale),
    libraryOverview: (id: string): Promise<import('../shared/ghost').GhostLibraryOverview> =>
      ipcRenderer.invoke('ghosts:library-overview', id),
    reusableAccounts: (id: string): Promise<import('../shared/pluginAccountReuse').GhostAccountReuseGroup[]> =>
      ipcRenderer.invoke('ghosts:reusable-accounts', id),
    reuseAccount: (id: string, request: import('../shared/pluginAccountReuse').GhostAccountReuseAction): Promise<import('../shared/pluginAccountReuse').GhostAccountReuseResult> =>
      ipcRenderer.invoke('ghosts:reuse-account', id, request),
    handoffList: (id: string): Promise<import('../shared/ghost').GhostHandoffFile[]> =>
      ipcRenderer.invoke('ghosts:handoff-list', id),
    handoffFolder: (id: string): Promise<string | null> => ipcRenderer.invoke('ghosts:handoff-folder', id),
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
    /** 接回裸 id 下以前留下的作品数据；确认框由 Main 弹出。 */
    libraryReattachLegacy: (id: string): Promise<{ ok: boolean; cancelled?: boolean; message?: string }> =>
      ipcRenderer.invoke('ghosts:library-reattach-legacy', id),
    legacyRecoveryStatus: (): Promise<
      import('../shared/legacyGhostRecovery').LegacyGhostRecoveryStatus
    > => ipcRenderer.invoke('ghosts:legacy-recovery-status'),
    retryLegacyRecovery: (): Promise<
      import('../shared/legacyGhostRecovery').LegacyGhostRecoveryStatus
    > => ipcRenderer.invoke('ghosts:retry-legacy-recovery'),
    // dev-only 运行时控制(packaged 版 main 侧不注册该 channel)。
    devRuntime: (action: 'status' | 'spawn' | 'stop' | 'crash', id?: string): Promise<unknown> =>
      ipcRenderer.invoke('ghosts:dev-runtime', action, id),
    devCall: (id: string, tool: string, args: Record<string, unknown>): Promise<unknown> =>
      ipcRenderer.invoke('ghosts:dev-runtime', 'call', id, { tool, args }),
  },

  pluginMarket: {
    taskRecommendations: (taskId: string): Promise<import('../shared/pluginMarket').TaskPluginRecommendationBatch | null> =>
      ipcRenderer.invoke('plugin-market:task-recommendations', taskId),
    muteTaskRecommendation: (taskId: string, pluginId: string): Promise<void> =>
      ipcRenderer.invoke('plugin-market:mute-task-recommendation', taskId, pluginId),
    onTaskRecommendationsChanged: (callback: (taskId: unknown, ownerStamp: unknown) => void): (() => void) =>
      fanOutPluginSceneRecommendationsChanged(payload => {
        const change = payload as { taskId?: unknown; ownerStamp?: unknown } | null;
        if (typeof change?.taskId === 'string') callback(change.taskId, change.ownerStamp);
      }),
    reviewTarget: (request: import('../shared/pluginMarket').PluginReviewTargetRequest): Promise<import('../shared/pluginMarket').PluginReviewTarget> =>
      ipcRenderer.invoke('plugin-market:review-target', request),
    reviews: (target: import('../shared/pluginMarket').PluginReviewTarget, cursor?: string | null): Promise<import('@cindy/plugin-protocol').PluginReviewsPage> =>
      ipcRenderer.invoke('plugin-market:reviews', target, cursor),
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
    authorUsage: (pluginId: string): Promise<import('@cindy/plugin-protocol').PluginAuthorUsage | null> =>
      ipcRenderer.invoke('plugin-market:author-usage', pluginId),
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
    /** Display-only progress of installs and updates started from this window. */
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
  voiceInput: {
    supportsGlobalShortcut: readVoiceGlobalShortcutSupportedFromArgv(
      process.argv,
      process.platform,
    ),
    prewarm: (payload?: {
      sourceLanguage?: string;
      refinementEnabled?: boolean;
    }): Promise<{ ok: true }> => ipcRenderer.invoke('voice-input:prewarm', payload),
    prewarmOnPress: (payload?: {
      sourceLanguage?: string;
      refinementEnabled?: boolean;
    }): Promise<{ ok: true }> => ipcRenderer.invoke('voice-input:press-prewarm', payload),
    discardPressPrewarm: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:discard-press-prewarm'),
    getBenchmarkFixtureAudio: (): Promise<
      { ok: true; path: string; wav: ArrayBuffer } | { ok: false }
    > => ipcRenderer.invoke('voice-input:benchmark-fixture-audio'),
    getMicrophonePermissionCached: readMicrophonePermissionSnapshot,
    getSystemPermissionsCached: (): {
      microphone: { ok: true; status: string } | { ok: false; status: string; error: string };
      inputMonitoring: { ok: true; status: string } | { ok: false; status: string; error: string };
      accessibility: { ok: true; status: string } | { ok: false; status: string; error: string };
    } => ipcRenderer.sendSync('voice-input:get-system-permissions-cached'),
    requestMicrophonePermission: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:request-microphone-permission'),
    setRendererMicrophonePermissionVerified: (verified: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:set-renderer-microphone-permission-verified', verified),
    getSystemPermissions: (): Promise<{
      microphone: { ok: true; status: string } | { ok: false; status: string; error: string };
      inputMonitoring: { ok: true; status: string } | { ok: false; status: string; error: string };
      accessibility: { ok: true; status: string } | { ok: false; status: string; error: string };
    }> => ipcRenderer.invoke('voice-input:get-system-permissions'),
    openMicrophoneSettings: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:open-microphone-settings'),
    openInputMonitoringSettings: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:open-input-monitoring-settings'),
    // 失败走统一 IPC 错误协议（reject），所以成功路径只有 ok:true + 权限状态。
    // status 沿用 VoiceInputPermissionSnapshot 的 string 形状（granted / denied / …）：
    // 那是 microphone、accessibility 共用的既有类型，单独在这里收成字面量联合会与它们
    // 不一致，收紧要整条一起动，超出本次改动范围。
    requestInputMonitoringPermission: (): Promise<{ ok: true; status: string }> =>
      ipcRenderer.invoke('voice-input:request-input-monitoring-permission'),
    muteSystemAudio: (payload?: { recordingId?: string }): Promise<{ ok: true } | { ok: false; error: string }> =>
      payload === undefined ? ipcRenderer.invoke('voice-input:mute-system-audio')
        : ipcRenderer.invoke('voice-input:mute-system-audio', payload),
    restoreSystemAudio: (payload?: { recordingId?: string }): Promise<{ ok: true } | { ok: false; error: string }> =>
      payload === undefined ? ipcRenderer.invoke('voice-input:restore-system-audio')
        : ipcRenderer.invoke('voice-input:restore-system-audio', payload),
    testConnection: (): Promise<VoiceInputConnectionTestResult> =>
      ipcRenderer.invoke(VOICE_INPUT_TEST_CONNECTION_CHANNEL),
    getReadiness: (): Promise<VoiceInputReadinessWire> =>
      ipcRenderer.invoke('voice-input:get-readiness'),
    getReadinessCached: (): VoiceInputReadinessWire | null =>
      ipcRenderer.sendSync('voice-input:get-readiness-cached'),
    getModelSelection: (): Promise<VoiceInputModelSelectionResultWire> =>
      ipcRenderer.invoke('voice-input:model-selection:get'),
    setModelSelection: (
      patch: VoiceInputModelSelectionPatchWire,
    ): Promise<VoiceInputModelSelectionResultWire> =>
      ipcRenderer.invoke('voice-input:model-selection:set', patch),
    reloadModelSelection: (): Promise<VoiceInputModelSelectionResultWire> =>
      ipcRenderer.invoke('voice-input:model-selection:reload'),
    openSettings: (tab: 'voice-input' | 'providers'): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:open-settings', tab),
    start: (params?: {
      recordingId?: string;
      sourceLanguage?: string;
      refinementEnabled?: boolean;
      refinementCacheScope?: string;
      refinementContext?: {
        uiLanguage?: string;
        sourceLanguage?: string;
        userRefinementInstructions?: string;
        userDictionary?: string;
        voiceInputHistory?: string;
        selectionBefore?: string;
        selectedText?: string;
        selectionAfter?: string;
        replyToMessage?: string;
      };
    }): Promise<
      { ok: true; runId: string } | { ok: false; error: string; authErrorReason?: string }
    > => ipcRenderer.invoke('voice-input:start', params),
    appendAudio: (chunk: { pcm16k: ArrayBuffer; trace?: unknown }): void =>
      ipcRenderer.send('voice-input:audio', chunk),
    drainAudioQueue: (): Promise<{ ok: true }> => ipcRenderer.invoke('voice-input:audio-drain'),
    stop: (): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:stop'),
    cancel: (params?: { runId?: string }): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:cancel', params),
    onEvent: fanOutVoiceInputEvent,
    getDataSnapshot: voiceInputDataSnapshot.read,
    migrateLegacyRendererData: (payload: {
      settingsRaw?: string | null;
      historyRaw?: string | null;
    }): unknown => {
      const result = ipcRenderer.sendSync('voice-input:data:migrate-legacy', payload);
      throwVoiceInputSyncError(result);
      voiceInputDataSnapshot.replace(result as VoiceInputDataSnapshot);
      return result;
    },
    updateSettings: (patch: unknown): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:settings:update', patch),
    updateShortcutSetting: (
      shortcut: VoiceInputShortcutWire | null,
    ): Promise<VoiceInputSettingsUpdateResult> =>
      ipcRenderer.invoke('voice-input:settings:update-shortcut', shortcut),
    deleteDictionaryEntries: (entryIds: string[]): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:delete-entries', entryIds),
    addDictionaryEntry: (text: string): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:add-entry', text),
    importDictionaryEntries: (texts: string[]): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:import-entries', texts),
    promoteDictionaryCandidate: (text: string): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:promote-candidate', text),
    deleteDictionaryCandidate: (text: string): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:delete-candidate', text),
    renameDictionaryEntry: (entryId: string, text: string): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:rename-entry', { entryId, text }),
    editDictionaryEntry: (entryId: string, text: string, aliases: string[]): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary:edit-entry', { entryId, text, aliases }),
    recordDictionaryLearningActions: (actions: unknown[]): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary-learning:record-actions', actions),
    getHistory: (limit?: number): unknown => {
      const result = ipcRenderer.sendSync('voice-input:history:get', limit);
      throwVoiceInputSyncError(result);
      return result;
    },
    getHistoryForRefinement: (): unknown => {
      const result = ipcRenderer.sendSync('voice-input:history:get-for-refinement');
      throwVoiceInputSyncError(result);
      return result;
    },
    recordHistory: (text: string): string | null => {
      const result = ipcRenderer.sendSync('voice-input:history:record', text);
      throwVoiceInputSyncError(result);
      return result as string | null;
    },
    updateHistoryEntry: (id: string, text: string, rawText?: string): void => {
      const result = ipcRenderer.sendSync('voice-input:history:update', { id, text, rawText });
      throwVoiceInputSyncError(result);
    },
    deleteHistoryEntry: (id: string): void => {
      const result = ipcRenderer.sendSync('voice-input:history:delete', id);
      throwVoiceInputSyncError(result);
    },
    onDataChanged: fanOutVoiceInputDataChanged,
    speakerFilter: {
      getStatus: (): Promise<VoiceSpeakerFilterStatus> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.getStatus),
      downloadModels: (): Promise<VoiceSpeakerFilterStatus> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.downloadModels),
      cancelDownload: (): Promise<VoiceSpeakerFilterStatus> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.cancelDownload),
      enroll: (clips: ArrayBuffer[]): Promise<VoiceSpeakerEnrollResult> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.enroll, { clips }),
      deleteProfile: (): Promise<VoiceSpeakerFilterStatus> =>
        ipcRenderer.invoke(VOICE_SPEAKER_FILTER_CHANNELS.deleteProfile),
      onStatusChanged: fanOutVoiceSpeakerStatusChanged,
    },
    localAsr: {
      getStatus: (): Promise<VoiceLocalAsrStatus> =>
        ipcRenderer.invoke(VOICE_LOCAL_ASR_CHANNELS.getStatus),
      downloadModel: (): Promise<VoiceLocalAsrStatus> =>
        ipcRenderer.invoke(VOICE_LOCAL_ASR_CHANNELS.downloadModel),
      cancelDownload: (): Promise<VoiceLocalAsrStatus> =>
        ipcRenderer.invoke(VOICE_LOCAL_ASR_CHANNELS.cancelDownload),
      onStatusChanged: fanOutVoiceLocalAsrStatusChanged,
    },
    // options.suspend 表示「录制期挂起」这个意图。main 侧会丢掉与存盘不一致的同步请求
    // (过时的广播回声),而挂起传的 null 恰恰故意与存盘不同,必须能区分开。
    setGlobalShortcut: (
      shortcut: VoiceInputShortcutWire | null,
      options?: { suspend?: true },
    ): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:global-shortcut:set', shortcut, options),
    startModifierShortcutRecording: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:modifier-shortcut-recording:start'),
    stopModifierShortcutRecording: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:modifier-shortcut-recording:stop'),
    onModifierShortcutKeys: fanOutVoiceInputModifierShortcutKeys,
    onShortcutRecoveryFailed: fanOutVoiceInputShortcutRecoveryFailed,
    consumeShortcutRecoveryFailure: () =>
      ipcRenderer.invoke('voice-input:consume-shortcut-recovery-failure'),
    onGlobalShortcutTrigger: fanOutVoiceInputGlobalShortcutTrigger,
    claimGlobalShortcutTrigger: (id: string): void =>
      ipcRenderer.send('voice-input:global-shortcut-claim', { id }),
    onGlobalOverlayCommand: fanOutVoiceInputGlobalOverlayCommand,
    adviseDictionaryLearning: (payload: unknown): Promise<unknown> =>
      ipcRenderer.invoke('voice-input:dictionary-learning:advise', payload),
    onDictionaryLearningEvidence: fanOutVoiceInputDictionaryLearningEvidence,
    onPowerStateChange: fanOutVoiceInputPowerStateChange,
    notifyGlobalOverlayReady: (): void => ipcRenderer.send('voice-input:global-overlay-ready'),
    pasteIntoFocusedTarget: (
      text: string,
      rawTranscriptText?: string,
    ): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:global-paste', { text, rawTranscriptText }),
    restoreGlobalPasteTargetFocus: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:global-restore-target-focus'),
    closeGlobalOverlay: (options?: { preservePasteTarget?: boolean }): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:global-overlay-close', options),
    showGlobalOverlay: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:global-overlay-show-passive'),
    // 浮窗自定义拖动:renderer 只报告手势相位,坐标由 main 读系统光标位置;
    // send(fire-and-forget)保证 move tick 不阻塞渲染帧。
    beginGlobalOverlayDrag: (): void => ipcRenderer.send('voice-input:global-overlay-drag-start'),
    moveGlobalOverlayDrag: (): void => ipcRenderer.send('voice-input:global-overlay-drag-move'),
    endGlobalOverlayDrag: (): void => ipcRenderer.send('voice-input:global-overlay-drag-end'),
    resetGlobalOverlayPosition: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:global-overlay-position-reset'),
    openAccessibilitySettings: (): Promise<VoiceInputGlobalResult> =>
      ipcRenderer.invoke('voice-input:open-accessibility-settings'),
    showDictionaryToast: (payload: {
      entryId?: string;
      term?: string;
      entries?: Array<{ entryId: string; term: string }>;
    }): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('voice-input:dictionary-toast-show', payload),
    closeDictionaryToast: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('voice-input:dictionary-toast-close'),
  },

  windowBehavior: {
    getLoginItem: (): Promise<LoginItemState> => ipcRenderer.invoke(LOGIN_ITEM_GET_CHANNEL),
    setLoginItem: (enabled: boolean): Promise<LoginItemState> =>
      ipcRenderer.invoke(LOGIN_ITEM_SET_CHANNEL, enabled),
    // macOS menu bar quota item; `available` is false on other platforms and before macOS 14.
    getMenubarState: (): Promise<MenubarState> => ipcRenderer.invoke(MENUBAR_GET_STATE_CHANNEL),
    setMenubarEnabled: (enabled: boolean): Promise<MenubarState> =>
      ipcRenderer.invoke(MENUBAR_SET_ENABLED_CHANNEL, enabled),
    // macOS「离开时继续工作」;其它平台与 macOS 14 以下 `available` 为 false。
    getAwayGuardState: (): Promise<AwayGuardState> => ipcRenderer.invoke(AWAY_GUARD_GET_STATE_CHANNEL),
    setAwayGuardEnabled: (enabled: boolean): Promise<AwayGuardState> =>
      ipcRenderer.invoke(AWAY_GUARD_SET_ENABLED_CHANNEL, enabled),
    setAwayGuardDelay: (delaySeconds: AwayGuardDelaySeconds | null): Promise<AwayGuardState> =>
      ipcRenderer.invoke(AWAY_GUARD_SET_DELAY_CHANNEL, delaySeconds),
    previewAwayGuard: (): Promise<AwayGuardPreviewResult> => ipcRenderer.invoke(AWAY_GUARD_PREVIEW_CHANNEL),
    // 通知 main 落盘"首次点击是否吞掉"。仅落盘,不改变已创建窗口的行为——macOS
    // acceptFirstMouse 是 BrowserWindow 构造参数,需要下次启动才读到新值。Windows
    // 上此调用只是保持 userData 落盘和 renderer localStorage 一致,Windows JS
    // swallow 的即时开关由 renderer 本地读 localStorage 完成。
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

  // ── 右侧栏独立子窗口(RSB window)──────────────────────────────────────
  // 「侧边栏在新窗口中显示」偏好 + 子窗口生命周期。状态机在 main
  // (right-sidebar-window/controller.ts),renderer 只 invoke + 订阅广播。
  rightSidebarWindow: {
    getState: (): Promise<{
      detached: boolean;
      lastOpen: boolean;
      open: boolean;
      hostSessionId?: string | null;
    }> => ipcRenderer.invoke('maker:rsb-window:get-state'),
    /**
     * 幂等开窗。缺省(用户手势)已开则 show + focus;
     * userInitiated:false(启动恢复 / 插件 / agent 自发)已开则完全不动窗口。
     */
    open: (options?: { userInitiated?: boolean; sessionId?: string }): Promise<void> =>
      ipcRenderer.invoke('maker:rsb-window:open', options),
    close: (): Promise<void> => ipcRenderer.invoke('maker:rsb-window:close'),
    /** 写偏好;true 附带开窗,false 附带关窗。返回新 state。 */
    setDetached: (
      detached: boolean,
      handoff?: RsbWindowTabHandoff,
    ): Promise<{ detached: boolean; lastOpen: boolean; open: boolean }> =>
      ipcRenderer.invoke('maker:rsb-window:set-detached', detached, handoff),
    /** 子窗口 mount 时拉主窗上报的渲染上下文(main 缓存的最后一份)。 */
    getContext: (): Promise<RsbWindowContext | null> =>
      ipcRenderer.invoke('maker:rsb-window:get-context'),
    /** 子窗口根组件挂载握手(main 侧 ensureOpen 等它)。 */
    ready: (): Promise<void> => ipcRenderer.invoke('maker:rsb-window:ready'),
    /** 主窗请求 main 原子裁决命令宿主；必要时 main 开窗、排队或取消 stale intent。 */
    sendCommand: (request: RsbWindowCommandRouteRequest): Promise<RsbWindowCommandRouteResult> =>
      ipcRenderer.invoke('maker:rsb-window:send-command', request),
    /** 主窗上报侧边栏渲染上下文。fire-and-forget,main 只信主窗 sender。 */
    setContext: (ctx: RsbWindowContext): void =>
      ipcRenderer.send('maker:rsb-window:set-context', ctx),
    onStateChanged: fanOutRsbWindowStateChanged,
    onContextChanged: fanOutRsbWindowContextChanged,
    onCommand: fanOutRsbWindowCommand,
    onTabHandoff: (cb: (handoff: RsbWindowTabHandoff) => void): (() => void) =>
      fanOutRsbWindowTabHandoff((data) => cb(data as RsbWindowTabHandoff)),
  },


  // ── 资源用量独立子窗口 ──────────────────────────────────────────────
  // 主窗口只持有打开能力；资源窗口的关闭与就绪能力在专用 preload 中暴露。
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

  // ── 右侧栏单页签独立窗口(sidebar tab window)──────────────────────────
  // 每个弹出的页签一扇窗。状态机在 main(sidebar-tab-window/controller.ts),
  // 主窗只 invoke + 订阅广播;弹出窗口自身的握手桥在 sidebarWindowPreload。
  sidebarTabWindow: {
    getState: (): Promise<SidebarTabWindowsState> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:get-state'),
    /** 把页签弹出到独立窗口;已弹出则聚焦。 */
    open: (request: SidebarTabWindowOpenRequest): Promise<void> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:open', request),
    focus: (tabId: string, options?: SidebarTabWindowFocusOptions): Promise<void> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:focus', tabId, options),
    /** 页签已在侧边栏关闭:销毁其弹出窗口,不交回。 */
    closeForTab: (tabId: string): Promise<void> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:close-for-tab', tabId),
    /** 把弹在独立窗口里的全局页签(插件视图)交回侧栏;任务页签由窗口自己合并回来。 */
    returnTab: (tabId: string): Promise<boolean> =>
      ipcRenderer.invoke('maker:sidebar-tab-window:return-tab', tabId),
    /** 页签拖出窗口:窗外跟随指针的预览卡(复用任务拖出的那扇预览窗口)。 */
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
    /** 灵动岛点击的目标地址已提交且没有处置控件:处置这次点击(islandEntryId)的那张卡。 */
    consumeEntryAlert: (sessionId: string, islandEntryId: string): Promise<{ ok: true; consumed: boolean }> =>
      ipcRenderer.invoke(AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL, sessionId, islandEntryId),
    /** 按侧栏「任务范围」筛过的远程设备任务活动(灵动岛 / 桌面通知用)。 */
    setRemoteSessions: (sessions: AgentIslandRemoteSessionInput[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_REMOTE_SESSIONS_CHANNEL, sessions),
    /** 主窗左侧任务栏当前的隐藏/筛选规则对本机任务的可见性投影（仅影响岛面展示）。 */
    setSidebarVisibility: (snapshot: AgentIslandSidebarVisibilityInput): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_SIDEBAR_VISIBILITY_CHANNEL, snapshot),
    setSoundSettings: (settings: AgentIslandSoundSettings): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL, settings),
    setMascotSkin: (skin: AgentIslandMascotSkin): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_MASCOT_SKIN_CHANNEL, skin),
    setSubtleReminders: (enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke(AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL, enabled),
    /** macOS 27.3+: mirror task status as a Live Activity in the system Dynamic Island. */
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
    /** 订阅 per-session 活动快照(侧栏卡片用)。返回取消订阅。 */
    onSessionActivity: (cb: (list: AgentIslandSessionActivity[]) => void): (() => void) => {
      const handler = (_e: unknown, list: AgentIslandSessionActivity[]) => cb(list);
      ipcRenderer.on(AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL, handler);
      return () => ipcRenderer.removeListener(AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL, handler);
    },
  },

  // ── Find in Page (F-FIP-1) ──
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

  // CC 网络调试日志开关 (Settings → Experimental → CC 网络调试日志)
  // main 端 mutate process.env.XDT_CC_DEBUG_NET, buildClaudeEnv 在 spawn cc 时
  // 注入 ANTHROPIC_LOG=info + NODE_DEBUG=http,https,net,tls。仅对开关后新建的
  // session 生效, 进程重启回 off。
  ccSetDebugNet: (enabled: boolean): Promise<{ ok: true }> =>
    ipcRenderer.invoke('cc:set-debug-net', enabled),

  // safeStorage
  safeStorageStore: (key: string, value: string): Promise<boolean> =>
    ipcRenderer.invoke('safe-storage-store', key, value),
  safeStorageRead: (key: string): Promise<string | null> =>
    ipcRenderer.invoke('safe-storage-read', key),
  safeStorageRemove: (key: string): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('safe-storage-remove', key),
  // 内置 API-key 供应商专用 IPC(对应 MAIN_ONLY 键,通用 IPC 已阻断;has 只回存在性,永不回明文)。
  // mutation 失败走统一 IPC 错误协议(throwIpcError → renderer extractIpcError)。
  builtinApiKeyHas: (providerId: string): Promise<boolean> =>
    ipcRenderer.invoke('builtin-api-key-has', providerId),
  builtinApiKeyStore: (providerId: string, value: string): Promise<void> =>
    ipcRenderer.invoke('builtin-api-key-store', providerId, value),
  builtinApiKeyRemove: (
    providerId: string,
    ownerScope?: { dataOwnerId: string | null; ownerGeneration: number },
  ): Promise<void> => ipcRenderer.invoke('builtin-api-key-remove', providerId, ownerScope),

  // ── 网关凭据自动下发(model-access,shared/modelAccess.ts) ──
  modelAccess: {
    getByokStatus: (): Promise<ByokStatus> => ipcRenderer.invoke('model-access:byok-status'),
    retryByok: (): Promise<ByokStatus> => ipcRenderer.invoke('model-access:byok-retry'),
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

  // ── Auth (delegated to main process authManager) ──
  /** 首启亮色门会话线索:主进程是否持有存量会话(持久化 refresh token / local
   * 模式)。sendSync——renderer bootstrap 在首帧前判定「真首启」用,异步赶不上。 */
  authHasPersistedSessionHintSync: (): boolean =>
    readAuthStartupHints()?.hasPersistedSession === true,
  /** 企业定制启动图与首启会话线索共用首帧快照。 */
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
  }> => ipcRenderer.invoke('auth:initialize'),
  authGetLoginState: (): Promise<DesktopLoginActionResult> =>
    ipcRenderer.invoke('auth:get-login-state'),
  authDispatchLoginAction: (action: DesktopLoginAction): Promise<DesktopLoginActionResult> =>
    ipcRenderer.invoke('auth:dispatch-login-action', action),
  // 扫码登录：本机已登录，为另一台设备出码（凭据只在 main）。
  authQrHandoffCreate: (): Promise<DesktopQrHandoffResult> =>
    ipcRenderer.invoke('auth:qr-handoff:create'),
  authQrHandoffState: (handoffId: string): Promise<DesktopQrHandoffStateResult> =>
    ipcRenderer.invoke('auth:qr-handoff:state', handoffId),
  authQrHandoffDecide: (handoffId: string, approve: boolean): Promise<DesktopQrHandoffDecisionResult> =>
    ipcRenderer.invoke('auth:qr-handoff:decide', handoffId, approve),
  // 登录 captcha 托管挑战页地址(不含 query);LoginCaptchaOverlay 装载 webview 用。
  authGetCaptchaChallengeUrl: (): Promise<string> =>
    ipcRenderer.invoke('auth:get-captcha-challenge-url'),
  authLogout: (): Promise<void> => ipcRenderer.invoke('auth:logout'),
  authListAccounts: (): Promise<DesktopAccountSwitcherSnapshot> =>
    ipcRenderer.invoke('auth:accounts:list'),
  authSyncAccounts: (): Promise<DesktopAccountSwitcherSnapshot> =>
    ipcRenderer.invoke('auth:accounts:sync'),
  authSwitchAccount: (accountKey: string, options?: { interruptConfirmed?: boolean }): Promise<void> =>
    options === undefined
      ? ipcRenderer.invoke('auth:accounts:switch', accountKey)
      : ipcRenderer.invoke('auth:accounts:switch', accountKey, options),
  authBeginAddAccount: (): Promise<DesktopLoginActionResult> =>
    ipcRenderer.invoke('auth:accounts:begin-add'),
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
  // 换绑登录联系方式:票据与凭据留在 main,这里只传验证码、新值与展示结果。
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

  // ── Profile 编辑(设置 → 用户卡片编辑名字 / 头像;直写服务端,跨设备生效) ──
  profileGetState: (): Promise<{
    name: string;
    avatarUrl: string | null;
  }> => ipcRenderer.invoke('profile:get-state'),
  profileChooseAvatar: (): Promise<{
    canceled: boolean;
    previewDataUrl?: string;
  }> => ipcRenderer.invoke('profile:choose-avatar'),
  profileUpdate: (params: {
    name: string | null;
    avatar:
      | { type: 'keep' }
      | { type: 'set'; data: Uint8Array; mimeType: 'image/png' | 'image/jpeg' }
      | { type: 'reset' };
  }): Promise<{ ok: true }> => ipcRenderer.invoke('profile:update', params),
  onAuthStateChange: fanOutAuthStateChange,
  onAuthSessionExpired: fanOutAuthSessionExpired,

  // ── 使用统计(TapDB)同意闸 ──
  // 真相在 main(<userData>/analytics-settings.json);renderer 只读结论、只提交
  // 用户动作,不自己落盘。allowed = 已同意隐私政策 && 统计开关开启。
  getAnalyticsSettings: (): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:settings-get'),
  setAnalyticsEnabled: (enabled: boolean): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:settings-set-enabled', enabled === true),
  /** 恢复默认:删掉开关 override,同意事实保留。 */
  resetAnalyticsEnabled: (): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:settings-reset-enabled'),
  /** 登录页协议门放行时调用一次(个人账号登录链路;SSO 与跳过登录豁免不调用);幂等。 */
  acceptPrivacyConsent: (): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:consent-accept'),
  /** 主界面协议更新确认弹窗点「同意」:记录当前协议版本;幂等。 */
  acceptLegalTermsUpdate: (): Promise<AnalyticsSettingsPayload> =>
    ipcRenderer.invoke('analytics:legal-terms-accept'),
  onAnalyticsSettingsChange: (
    callback: (payload: AnalyticsSettingsPayload) => void,
  ): (() => void) =>
    fanOutAnalyticsSettingsChange((payload) => {
      // 三个字段全部逐个校验后才放行:preload 是边界,不能只认 allowed 就把整个
      // 对象 cast 过去 —— 形状漂移或收到意外消息时,renderer 会拿到隐式 falsy 值。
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

  // Slack 官方 MCP(slackOfficial)已于 2026-07-15 退役(能力迁入内置意识 cindy-slack);
  // GitHub / GitLab PAT bridge 已于 2026-07-14 退役(GitHub 能力迁入内置意识
  // cindy-github,GitLab 能力迁入内置意识 cindy-gitlab)

  // ── FeiShu Bot (Settings → FeiShu Bot tab) ──
  // 完全独立的飞书机器人模块；与 google OAuth 不同，这里用的是用户自建的飞书 App
  // 通过 WebSocket 长连接订阅个人消息，实现飞书 ↔ 本机 Claude Agent 直连。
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

  // ── Discord Bot (Settings → IM Bot tab) ──
  // 用户本机自建 Discord App + Bot Token;凭证保存在本机 secrets。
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
    // 服务器频道白名单（默认空 = 不开放）；清单只读机器人当前连接缓存。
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

  // ── Personal Telegram Bot (Settings → IM Bot → Personal) ──
  // 用户在 BotFather 自建 bot;token + owner user id 保存在本机 secrets,
  // 桌面端直连 Telegram Bot API 长轮询, 不经 Cindy 服务器。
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
      /** 保存失败只是建连握手超时(界面保留输入、提示重试)。 */
      saveTimedOut?: boolean;
      ownerUserId: string | null;
      botUsername: string | null;
    }> => ipcRenderer.invoke('telegramBot:set-config', payload),
    disconnect: (): Promise<{
      status: TelegramBotStatusWire;
    }> => ipcRenderer.invoke('telegramBot:disconnect'),
    /**
     * 上线/下线: 只切轮询, 保留 token 与绑定信息(与 disconnect 清凭证相对)。
     * 换机器时把这一端让出来, 之后随时可再上线。
     */
    setOnline: (payload: {
      online: boolean;
    }): Promise<{
      status: TelegramBotStatusWire;
    }> => ipcRenderer.invoke('telegramBot:set-online', payload),
    checkSessionAuth: (): Promise<DiscordBotSessionAuthCheckWire> =>
      ipcRenderer.invoke('telegramBot:check-session-auth'),
    // 行为配置(emoji 回应等级 / 回复引用) — 设置卡可视化操作面, 改动即生效。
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
    // 人格(soul + 名字); syncProfile=true 时顺带 setMyName 同步资料页。
    getPersona: (): Promise<{ botName: string; soul: string }> =>
      ipcRenderer.invoke('telegramBot:get-persona'),
    setPersona: (payload: {
      botName?: string;
      soul?: string;
      syncProfile?: boolean;
    }): Promise<{ persona: { botName: string; soul: string }; profileSynced?: boolean }> =>
      ipcRenderer.invoke('telegramBot:set-persona', payload),
    // 群聊节: 已知群 + per-chat 参与模式(仅@ / 全响应·自主判断)。
    listGroups: (): Promise<{
      groups: Array<{ chatId: string; chatName: string | null; activation: 'mention' | 'always' }>;
    }> => ipcRenderer.invoke('telegramBot:list-groups'),
    setGroupActivation: (payload: {
      chatId: string;
      mode: 'mention' | 'always';
    }): Promise<unknown> => ipcRenderer.invoke('telegramBot:set-group-activation', payload),
    onStatusChange: fanOutTelegramBotStatusChange,
  },

  // ── 伙伴自有 IM 机器人连接(Telegram / 飞书, 伙伴设置「消息平台」页)──
  // 凭证只进 main 的安全存储, 不回传; 记录按连接 id 管理。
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

  // ── Personal DingTalk Bot (Settings → IM Bot → Personal) ──
  // Client Secret is only forwarded into main-process encrypted storage and is never returned.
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

  // ── WeCom intelligent bot (Settings → IM Bot → Personal) ──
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

  // ── Personal WeChat (Settings → IM Bot → Personal) ──
  // Renderer receives state only. Authorization URLs and credentials never
  // cross preload; main opens the Tencent page in the system browser.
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
    getChannelSettings: (): Promise<{
      version: 1;
      workingDir: string | null;
      workingDirAvailable: boolean; companionBotId?: string;
    }> => ipcRenderer.invoke('wechatBot:get-channel-settings'),
    setCompanion: (botId: string | null, options?: { allowReassign?: boolean }): Promise<{
      version: 1; workingDir: string | null; workingDirAvailable: boolean; companionBotId?: string;
    }> => ipcRenderer.invoke('wechatBot:set-companion', botId, options),
    chooseWorkingDirectory: (): Promise<{
      canceled: boolean;
      state: { version: 1; workingDir: string | null; workingDirAvailable: boolean; companionBotId?: string };
    }> => ipcRenderer.invoke('wechatBot:choose-working-directory'),
    resetWorkingDirectory: (): Promise<{
      version: 1;
      workingDir: string | null;
      workingDirAvailable: boolean; companionBotId?: string;
    }> => ipcRenderer.invoke('wechatBot:reset-working-directory'),
    onStateChange: fanOutWechatBotStateChange,
    onChannelSettingsChange: fanOutWechatChannelSettingsChange,
  },

  // Renderer → main 的 "用户已登录 + localDb 已就绪" 信号。LocalDbGate 在
  // ensureReady 成功之后 fire-and-forget 调一次。main 收到后才启动 FeishuBot
  // 的 WS 长连接 —— 在此之前 bot 不上线,避免"bot 已上线但 db/auth 未就绪,
  // 用户回消息撞 localDb not ready" 的 race。幂等,多次调用无副作用。
  appReadyForBot: (): Promise<{ ok: true }> => ipcRenderer.invoke('app:ready-for-bot'),

  // ── IM Binding (feishu /ctr 接管 → desktop session 路由) ──
  // 整体接管态由 main/im/binding.ts 维护; renderer 用这套 API 实时知道
  // 某个 sessionId 是否被某 IM 用户接管 (用来渲染 mask + 收回按钮)。
  /**
   * renderer 启动/cc prefs 变化时推送当前 cc vendor 偏好给 main，供接管新建 session
   * 时使用。providerId 必须随模型一起推送：/ctr 新建会话靠它把路由钉在用户选择的
   * 供应商上（缺省时隐式路由可能落到官方网关，而模型只在用户供应商存在 → 400）。
   */
  syncDesktopCcPrefs: (prefs: {
    model: string;
    effort: string;
    permissionMode: string;
    fastMode: boolean | 'ultrafast';
    providerId: string | null;
  }): void => ipcRenderer.send('desktop:cc-prefs-changed', prefs),

  /**
   * renderer 把 newMakerDraft 的 vendor/model 偏好与显式选择状态快照推给 main 缓存 ——
   * collab mode spawn worker (enableOrca / orca-bridge.create_worker) 读这份
   * 缓存决定 worker 的 model/effort/fastMode, 让 worker 默认 = "用户在 New Maker
   * 面板该 vendor 当前的选择"。启动时推一次 + 用户每次改 New Maker 偏好都推,
   * fire-and-forget。
   */
  syncNewMakerDraft: (snapshot: {
    appDefaultModelRequestId?: string;
    ownerStamp: import('../shared/dataOwnerPush').DataOwnerPushStamp;
    selectedRoute?: import('../shared/botModelChain').BotModelRoute;
    selectedAppDefaultRoute?: import('../shared/botModelChain').BotModelRoute;
    selectedOverlay?: import('../shared/appDefaultModelSelection').AppDefaultModelOverlay;
    selectedPluginEngine?: import('../shared/pluginEngines').NewTaskPluginEngineSelection;
    lastByVendor: Partial<
      Record<
        'cc' | 'codex' | 'pi',
        { model?: string; effort?: string; permissionMode?: string; providerId?: string | null }
      >
    >;
    /** 每个 vendor 是否由用户在 New Maker 中明确选过模型；device-link 默认校准据此保护显式选择。 */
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
    /** 「新建会话默认启用 worktree」勾选记忆(vendor 无关根字段,远程草稿播种用)。 */
    worktreeEnabled: boolean;
  }): void => ipcRenderer.send('maker:sync-new-maker-draft', snapshot),

  /** Read or restore the active owner's default Worker permission. */
  workerPermissionPreference: (request?: { kind: 'reset'; confirmedFullAccess: boolean }) =>
    ipcRenderer.invoke('maker:worker-permission-preference', request),
  /** Renderer localStorage workerCreationPrefs → main 内存镜像。 */
  syncWorkerCreationPrefs: (snapshot: {
    workerPermissionMode: 'auto' | 'bypassPermissions' | null;
    selection?: import('../shared/workerCreationSelection').WorkerCreationSelection | null;
    /** 当前账号的协同角色清单与每个角色的记忆(main 校验后镜像，供手机与远程控制的电脑读取)。 */
    roles?: unknown;
    ownerStamp?: import('../shared/dataOwnerPush').DataOwnerPushStamp;
    resetRequestId?: string;
  }): void => ipcRenderer.send('maker:sync-worker-creation-prefs', snapshot),

  /**
   * 被控端 renderer → 自身 main:providerModelMemory 全量快照镜像。device-link 草稿列表行的真实
   * 读源(非选中模型),控制端据此完整镜像被控端草稿模型列表。启动推一次 + 变化增量推。
   */
  syncProviderModelMemory: (
    snapshot: Record<
      string,
      { effortByModel: Record<string, string>; fastByModel: Record<string, boolean | 'ultrafast'> }
    >,
  ): void => ipcRenderer.send('maker:sync-provider-model-memory', snapshot),

  /**
   * 被控端 renderer → 自身 main:会话「非选中模型」effort/fast 在本端变化时镜像给 main,
   * main 据此转发给订阅了 session:<id> 的控制端(无控制者订阅时近似 no-op)。fire-and-forget。
   */
  syncSessionModelPref: (pref: {
    sessionId: string;
    agent: 'claude-code' | 'codex';
    providerId: string;
    model: string;
    effort?: string;
    fast?: boolean | 'ultrafast';
  }): void => ipcRenderer.send('maker:sync-session-model-pref', pref),

  /**
   * 被控端本地 main → 自身 renderer:控制端写穿的草稿 / 会话「模型 effort/fast」pref,
   * renderer 收到后调它原来的本地 setter 写真实草稿 / 会话记忆。仅被控端进程消费。
   */
  onMakerDraftPrefApply: fanOutMakerDraftPrefApply,
  /**
   * 被控端本地 main → 自身 renderer:控制端写穿的「新建会话默认启用 worktree」,
   * renderer 收到后 patchDraft 写真实草稿。仅被控端进程消费。
   */
  onMakerWorktreePrefApply: fanOutMakerWorktreePrefApply,
  /** 读取工作端 canonical baseRepo 对应的 live 源分支选择；未选择返回 null。 */
  getNewMakerWorktreeBranchPreference: (
    baseRepo: string,
  ): Promise<{
    baseRepo: string;
    sourceBranch: string;
    revision: number;
  } | null> => ipcRenderer.invoke('maker:get-new-maker-worktree-branch-pref', { baseRepo }),
  /** 写入工作端 repo-scoped 源分支选择并返回 host 接受后的权威 snapshot。 */
  applyNewMakerWorktreeBranchPreference: (
    baseRepo: string,
    sourceBranch: string,
  ): Promise<{ baseRepo: string; sourceBranch: string; revision: number }> =>
    ipcRenderer.invoke('maker:apply-new-maker-worktree-branch-pref', {
      baseRepo,
      sourceBranch,
    }),
  /** 本机或任一 device-link 控制端改动该工作端分支选择后的权威广播。 */
  onNewMakerWorktreeBranchChanged: fanOutNewMakerWorktreeBranchChanged,
  /** Orca tool 显式修改 Worker 默认权限后，回写 renderer localStorage。 */
  onWorkerCreationPrefsApply: fanOutWorkerCreationPrefsApply,
  /** 手机或远程控制的电脑改了这台电脑的协同角色清单后，回写 renderer localStorage。 */
  onWorkerRolesApplyRequest: fanOutWorkerRolesApplyRequest,
  onMakerSessionPrefApply: fanOutMakerSessionPrefApply,

  binding: {
    /** 查指定 sessionId 当前是否被任何 IM 接管。命中带 displayName (channel
     *  上下文里取的姓名, e.g. 飞书姓名), 失败 null, mask 用 fallback 文案。 */
    resolveSession: (
      sessionId: string,
    ): Promise<{
      attached: boolean;
      identity?: { channel: string; botContextId: string; userId: string; scopeKey?: string } | null;
      displayName?: string | null;
    }> => ipcRenderer.invoke('binding:resolve-session', sessionId),
    /** desktop UI 收回按钮: 触发 detach + 通知对应 IM 用户 */
    revoke: (
      sessionId: string,
    ): Promise<{
      ok: true;
      alreadyDetached?: boolean;
    }> => ipcRenderer.invoke('binding:revoke', sessionId),
    /** 一次性拿当前所有被接管的 sessionId — sidebar mount 时拉一次, 之后
     *  跟 onChanged 增量。 */
    listAttached: (): Promise<{ sessionIds: string[] }> =>
      ipcRenderer.invoke('binding:list-attached'),
    /** 订阅 binding 变更广播 — main 端 attach/detach 后推一次 */
    onChanged: createIpcFanOut('binding:changed'),
  },

  // Environment
  checkEnvironment: () => ipcRenderer.invoke('check-environment'),
  onBinaryDownloadProgress: fanOutBinaryDownloadProgress,

  // Splash startup update check is temporarily disabled. Background polling
  // and the manual update entry use separate UpdateService IPC paths.
  checkAppUpdate: (): Promise<{
    hasUpdate: boolean;
    action?: 'relaunch' | 'none';
    version?: string;
    error?: 'manifest_failed' | 'download_failed';
  }> => Promise.resolve({ hasUpdate: false, action: 'none' }),
  getUpdateStatus: (): Promise<{ status: string; version?: string; errorCode?: string }> =>
    ipcRenderer.invoke('update-get-status'),
  getAutoUpdateSettings: (): Promise<{
    autoRelaunchOnIdle: boolean;
    autoUpdateWindow?: { startHour: number; durationHours: number } | null;
    isCustomized?: boolean;
    defaultAutoRelaunchOnIdle?: boolean;
    defaultAutoUpdateWindow?: { startHour: number; durationHours: number } | null;
    unattendedInstallSupported?: boolean;
    timeZone?: string;
  }> => ipcRenderer.invoke('update-auto-settings-get'),
  setAutoUpdateSettings: (settings: {
    autoRelaunchOnIdle?: boolean;
    autoUpdateWindow?: { startHour: number; durationHours: number } | null;
  }): Promise<{
    autoRelaunchOnIdle: boolean;
    autoUpdateWindow?: { startHour: number; durationHours: number } | null;
    isCustomized?: boolean;
    defaultAutoRelaunchOnIdle?: boolean;
    defaultAutoUpdateWindow?: { startHour: number; durationHours: number } | null;
    unattendedInstallSupported?: boolean;
    timeZone?: string;
  }> => ipcRenderer.invoke('update-auto-settings-set', settings),
  resetAutoUpdateSettings: (): Promise<{
    autoRelaunchOnIdle: boolean;
    autoUpdateWindow?: { startHour: number; durationHours: number } | null;
    isCustomized?: boolean;
    defaultAutoRelaunchOnIdle?: boolean;
    defaultAutoUpdateWindow?: { startHour: number; durationHours: number } | null;
    unattendedInstallSupported?: boolean;
    timeZone?: string;
  }> => ipcRenderer.invoke('update-auto-settings-reset'),
  // beta 测试渠道(设备级)开关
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
  /** Cache the confirmed target before the user chooses to interrupt work and restart. */
  prepareHarnessUpdate: (kind: 'claude-code' | 'codex', version: string): Promise<{ ready: true }> =>
    ipcRenderer.invoke('update-harness-prepare', kind, version),
  /** Prepared targets adopt cache only; omitted version keeps the legacy repair flow. */
  relaunchForHarnessUpdate: (kind: 'claude-code' | 'codex', preparedVersion?: string): Promise<{ accepted: true }> =>
    ipcRenderer.invoke('update-harness-relaunch', kind, preparedVersion),
  probeBetaChannel: (): Promise<{ available: boolean }> =>
    ipcRenderer.invoke('update-channel-probe-beta'),
  setUpdateRelaunchTheme: (theme: 'light' | 'dark'): void => {
    ipcRenderer.send('update-set-relaunch-theme', theme);
  },

  // E4D 毛玻璃:family 切换/启动时通知 main 开关 macOS vibrancy(仅 CINDY 透壁纸)
  theme: {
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

  // apiRequest(renderer → main → 主 server 通用代理)与 imageUpload.putToOss
  // (presign 直传桥)已随 2026-07 apiBaseUrl 清理退役:renderer 对业务 server
  // 零请求;头像等上传走 main 侧 profileEdit 链路。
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
    createTaxInvoice: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.CREATE_TAX_INVOICE, payload),
    cancelTaxInvoice: (payload) =>
      ipcRenderer.invoke(BILLING_INVOKE.CANCEL_TAX_INVOICE, payload),
  } satisfies BillingRendererApi,

  // ── Workdir File Browser (vscode-style file tree + content viewer) ──
  // All paths in/out are workdir-relative POSIX. Main side blocks traversal.
  // listDir is per-folder (lazy expansion); chokidar push events drive
  // incremental tree updates while user is in the browse view.
  fileBrowser: {
    listDir: (params: {
      /** Return all ordinary entries without presentation filtering. */
      includeIgnored?: boolean;
      /** 非空 = SSH remote 会话,操作经远端 file-service 执行(main 侧路由)。 */
      remoteHostId?: string | null;
      workdir: string;
      relPath?: string;
      hideMetaFiles?: boolean;
      docMode?: boolean;
      /** 「显示被忽略的目录」——列出依赖 / 构建产物 / 缓存目录。默认 false。 */
      showIgnoredDirs?: boolean;
    }): Promise<
      Array<{
        name: string;
        relPath: string;
        type: 'file' | 'directory';
        size: number;
        mtimeMs: number;
        /** Directory link's canonical target, relative to the workdir. */
        symlinkTarget?: string;
      }>
    > => ipcRenderer.invoke('maker:file-browser:list-dir', params),
    /** 项目级文件名扁平列表(ripgrep --files honor .gitignore);供 RSB 快速文件
     *  筛选用。失败返回空数组 + `error`,renderer fallback 渲染"项目空"占位。 */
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
            resolvedPath?: string;
          };
        }
      | { ok: false; code: 'BINARY_FILE' | 'READ_FAILED'; message?: string }
      /** OVERSIZE = 远程文本超传输上限(device-link 帧限预判),stat 供"文件过大"占位卡。 */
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
    }): Promise<{
      relPath: string;
      type: 'file' | 'directory';
      size: number;
      mtimeMs: number;
    }> => ipcRenderer.invoke('maker:file-browser:stat', params),
    startWatch: (params: {
      remoteHostId?: string | null;
      workdir: string;
      hideMetaFiles?: boolean;
      /** 与 listDir 同源:开关变了要带新 matcher 重建 watcher。 */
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
    /** 大文件取回:>2MiB inline 上限的远程文件拉到本地缓存,返回缓存绝对路径。 */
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
    /** 读缓存副本内容(cached 态文本预览;32MB 显示上限,二进制回 kind:'binary')。 */
    readCached: (params: {
      cachePath: string;
    }): Promise<
      | { ok: true; kind: 'text'; content: string; truncated: boolean }
      | { ok: true; kind: 'binary' }
      | { ok: false; message: string }
    > => ipcRenderer.invoke('maker:file-browser:read-cached', params),
    /** 远程小文件写穿到磁盘缓存(fire-and-forget,断线兜底用)。 */
    cachePut: (params: {
      workdir: string;
      relPath: string;
      size: number;
      mtimeMs: number;
      content: string;
      remoteHostId?: string | null;
      deviceId?: string | null;
    }): Promise<{ ok: boolean }> => ipcRenderer.invoke('maker:file-browser:cache-put', params),
    /** 大文件取回进度(发起窗口收):{ workdir, relPath, received, total }。 */
    onTransferProgress: (
      cb: (event: {
        workdir: string;
        relPath: string;
        received: number;
        total: number;
        phase?: 'pack' | 'upload' | 'download' | 'extract';
        /** fetchRemote / chatFetch / chatDownload 发起时带的请求 id。 */
        requestId?: string;
      }) => void,
    ): (() => void) => fanOutFileBrowserTransfer(cb as IpcCallback),
    /**
     * 聊天流文件取回:远端绝对路径 → 本地缓存副本(fetch-到缓存-再操作)。
     * 进度沿用 onTransferProgress,按 requestId 关联请求。失败按 code 分流:
     * FORBIDDEN / OUTSIDE_WORKDIR / NOT_FOUND / FETCH_FAILED。
     */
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
    /**
     * 远程文件 / 文件夹下载到系统「下载」文件夹(重名自动加编号),返回最终路径。
     * 进度沿用 onTransferProgress,按 requestId 关联请求。
     */
    chatDownload: (params: {
      origin:
        | { kind: 'device'; deviceId: string; ssh?: { sessionId: string; remoteHostId: string } }
        | { kind: 'ssh'; remoteHostId: string };
      workdir: string;
      absPath: string;
      /** 进度推送回带此 id,用于区分同一路径上的并行请求。 */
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
    /** 取消进行中的 chatFetch / chatDownload(按发起时的 requestId);已结束时无操作。 */
    chatCancel: (requestId: string): Promise<void> =>
      ipcRenderer.invoke('maker:chat-file:cancel', requestId),
    uploadChatFolder: createChatFolderUpload(
      (file) => webUtils.getPathForFile(file),
      (params) => ipcRenderer.invoke('maker:chat-folder:upload', params),
    ),
    /** 聊天流文件 chip 点亮预检:远端精确 stat。file=点亮;nonfile=保持纯文本;unknown=乐观点亮。 */
    chatStat: (params: {
      origin:
        | { kind: 'device'; deviceId: string; ssh?: { sessionId: string; remoteHostId: string } }
        | { kind: 'ssh'; remoteHostId: string };
      workdir: string;
      absPath: string;
      modifiedWindow?: { startMs: number; endMs: number | null };
    }): Promise<{ verdict: 'file' | 'directory' | 'nonfile' | 'forbidden' | 'unknown' }> =>
      ipcRenderer.invoke('maker:chat-file:stat', params),
    /** SSH 会话的 `~` / `~/...` 展开与存在性判定(经远端 statAbs)。 */
    chatResolveHome: (params: {
      origin: { kind: 'ssh'; remoteHostId: string };
      href: string;
    }): Promise<{ status: 'unique' | 'none'; candidates: string[]; kind?: 'file' | 'directory' }> =>
      ipcRenderer.invoke('maker:chat-file:resolve-home', params),
  },

  // ── Project-wide text search (rg-backed, NDJSON stream) ──
  // start 返回 { ok, searchId }; 后续 match / end / error 事件全部走 onEvent。
  // 同一 window 同时只允许一个 active search (main 端单 active 策略,新 start
  // 会自动 cancel 旧的)。详见 main/file-browser/search/index.ts。
  search: {
    start: (params: {
      /** 非空 = SSH remote 会话,操作经远端 file-service 执行(main 侧路由)。 */
      remoteHostId?: string | null;
      workdir: string;
      query: string;
      caseSensitive: boolean;
      maxMatches: number;
    }): Promise<
      | {
          ok: true;
          searchId: string;
          /** 远程搜索启动窗口内 daemon 秒回的事件(main 先于响应 push 会被
           *  renderer 当 stale 丢弃),随响应带回由 renderer 回放。 */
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
      /** code = 稳定错误码(如 RG_UNAVAILABLE),renderer 按码映射友好文案。 */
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

  // API Key test connection

  // Show native directory picker dialog
  showOpenDirectoryDialog: (): Promise<{ canceled: boolean; path?: string }> =>
    ipcRenderer.invoke('show-open-directory-dialog'),

  // ── Command Palette (F1/F2 @mention + / slash) workspace scans ──

  /**
   * Scan workingDir for @-mention candidates: files, directories, and
   * .claude/agents/*.md. Returns up to `cap` items total (agents + files +
   * dirs combined). When truncated, caller should show "keep typing" hint.
   */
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

  // (老 scanSlashCommands 桥已下线 —— 由 electronAPI.maker.{listAgentSkills,listAgentCommands,
  //  listDesktopCommands,executeDesktopCommand} 取代; 详见下方 maker.* 块。)

  // ── Learn (/learn 蒸馏 —— 系统级"学成 skill"能力) ──
  // 状态流:learn:start 后经 onEvent 订阅 run 状态推进(collecting → distilling →
  // awaiting-review);提案经 getProposalDiff 审查,apply 确认落盘 / discard 放弃。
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

  // ── SkillHub (xdt-maker-技能中心 v0.2) ──
  // 当前视图消费 maker-core 暴露的 Claude Code customization：global 来源是
  // ~/.claude/{skills,commands,agents}，project 来源由调用方传入的 projectRoot 决定。
  // 返回商店层 Skill[] 与兼容用 sources[]；scan 本身只读。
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

    // Lazy directory expansion under a skill's folder (FILES panel tree).
    listChildren: (params: {
      dirPath: string;
    }): Promise<{
      success: boolean;
      error?: string;
      entries?: import('../main/skillhub/scanner').SkillFileEntry[];
    }> => ipcRenderer.invoke('skillhub:list-children', params),

    // Read a sibling file (any text file inside a skill folder) for in-pane
    // preview. Returns raw content; renderer wraps non-md files in a code
    // fence based on their extension.
    readSiblingFile: (params: {
      filePath: string;
    }): Promise<{
      success: boolean;
      error?: string;
      content?: string;
    }> => ipcRenderer.invoke('skillhub:read-sibling-file', params),

    // v0.2.2: read raw .md (frontmatter intact) for the in-app MD editor.
    // Different from readSkill (which strips frontmatter for view rendering).
    readRaw: (params: {
      filePath: string;
    }): Promise<{
      success: boolean;
      error?: string;
      content?: string;
    }> => ipcRenderer.invoke('skillhub:read-raw', params),

    // v0.2.2: write a .md back to disk after edit. main enforces path
    // whitelist + atomic write + 1MB cap + file-must-exist.
    writeFile: (params: {
      filePath: string;
      content: string;
    }): Promise<{
      success: boolean;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:write-file', params),

    // 解析并校验 .md frontmatter,返回 issues 列表(空数组=通过)。
    // 解析失败时返回 success:true + issues:[] —— 编辑器目的是让用户改,不阻断保存。
    validateFrontmatter: (params: {
      content: string;
      kind: 'skill' | 'command' | 'agent' | 'sibling';
    }): Promise<
      | { success: true; issues: { field: string; message: string }[] }
      | { success: false; error: string }
    > => ipcRenderer.invoke('skillhub:validate-frontmatter', params),

    // 改名整个 skill (目录名 + SKILL.md frontmatter `name`)。
    // 用于"市场撞名,本地需改名再发布"流程。失败时盘上已回滚。
    renameLocal: (params: {
      absolutePath: string;
      newName: string;
    }): Promise<{ success: true; newAbsolutePath: string } | { success: false; error: string }> =>
      ipcRenderer.invoke('skillhub:rename-local', params),

    // ── SkillHub v0.2.1: 发布链路 ──────────────────────────────────────────

    // 批量同步 skill 市场状态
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

    // Market 浏览列表 — 分页 + 排序 + 搜索 + mine 过滤。
    // available 保留兼容旧调用；renderer 当前按本地扫描结果自行过滤。
    listMarket: (params?: {
      cursor?: string;
      limit?: number;
      sort?: 'trending' | 'downloads' | 'updated_at' | 'created_at';
      q?: string;
      scope?: 'all' | 'market' | 'team';
      mine?: boolean;
      available?: boolean;
      category?: string;
      /** Legacy: Hub-side available filtering input. Current renderer does not use it. */
      installedSkills?: Array<{ slug: string; version: string }>;
    }): Promise<{
      success: boolean;
      items?: Array<{
        name: string;
        /** Skill 图标 URL；旧服务响应可能缺失。 */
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
        /** 跨设备识别：null = pre-feature 历史版本 */
        latestPublishedFromDeviceId: string | null;
        catalogScope?: import('../shared/skillhubCatalog').SkillhubCatalogScope;
      }>;
      nextCursor?: string | null;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:list-market', params),

    // 查询单个 skill 市场详情（有 in-flight dedupe 在 renderer 侧）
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
        /** 归属统一参数:团队 slug / od- 部门 id;null = 收回到个人 */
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

    // 读取已发布 skill 的可见对象(共享团队 + 可见部门),编辑可见范围弹窗回显用
    getPublishedVisibility: (
      name: string,
    ): Promise<{
      success: boolean;
      sharedTeams?: Array<{ id: number; slug: string; name: string }>;
      visibleDepts?: string[];
      error?: string;
      errorCode?: string;
    }> => ipcRenderer.invoke('skillhub:get-published-visibility', { name }),

    // Market 分类列表
    listCategories: (params?: {
      scope?: import('../shared/skillhubCatalog').SkillhubCatalogScope;
      /** Defaults to true for publish/edit pickers; browse filters pass false. */
      includeEmpty?: boolean;
    }): Promise<{
      success: boolean;
      categories?: import('../shared/skillhubCategory').MarketCategory[];
      totalCount?: number;
      myTotalCount?: number;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:list-categories', params),

    // 查询发布后的安全扫描状态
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

    // 拉当前用户所属团队列表（PublishDialog 多团队可见选择用）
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

    // 计算本地 skill 文件夹 hash（30s 缓存在 renderer 侧）
    // manifest 是参与 hash 的文件清单(path + sha256),用于 dirty 排查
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

    // 计算本地 skill 与上次发布快照的文件级 diff
    // hasSnapshot=false 时表示本地没有发布快照(历史 publish 或换机器),UI 显示提示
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

    // 仅查快照是否存在(轻量 fs.stat) — DetailView 区分"无快照"vs"有快照但 dirty"
    hasSnapshot: (
      name: string,
    ): Promise<{
      success: boolean;
      exists?: boolean;
      error?: string;
    }> => ipcRenderer.invoke('skillhub:has-snapshot', { name }),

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

    // 拉当前用户所属一级部门（PublishDialog 打开前按需获取）
    getMyDepts: (): Promise<{
      success: boolean;
      ids: string[];
      names: string[];
      error?: string;
    }> => ipcRenderer.invoke('skillhub:get-my-depts'),

    // 发布 skill（触发 main 进程完整编排链路）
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

    // 取消当前发布
    cancelPublish: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('skillhub:cancel-publish'),

    stopScanPoll: (): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('skillhub:stop-scan-poll'),

    startScanPoll: (params: { slug: string; version: string }): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('skillhub:start-scan-poll', params),

    // 订阅 publish 进度事件（main → renderer fan-out 推送）
    onPublishProgress: (cb: (event: unknown) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, evt: unknown) => cb(evt);
      ipcRenderer.on('skillhub:publish-progress', handler);
      return () => ipcRenderer.removeListener('skillhub:publish-progress', handler);
    },

    // ── Market install / uninstall / cancel ──────────────────────────────
    // 安装：异步流程，进度通过 onInstallProgress 推。返回值是终态。
    // installPath 不传时默认 ~/.agents/skills/{name}/，并 best-effort 创建 Claude symlink。
    // 同名手写技能冲突时返回 errorCode='CONFLICT_USER_OWNED'，UI 弹确认后
    // 重发 install with force:true 即可覆盖（旧目录会被自动备份到 {name}.bak.{ts}/）。
    install: (params: {
      name: string;
      version?: string;
      catalogScope?: import('../shared/skillhubCatalog').SkillhubCatalogScope;
      force?: boolean;
      /** 完整安装目标路径。不传 → global scope 默认路径。 */
      installPath?: string;
      destinationGrantToken?: string;
      /** force 覆盖时跳过 .bak.{ts}/ 持久备份,直接 rmrf 旧目录(完整替换)。 */
      skipBackup?: boolean;
    }): Promise<
      | { success: true; name: string; version: string; absolutePath: string }
      | { success: false; errorCode: string; message: string }
    > => ipcRenderer.invoke('skillhub:install', params),

    // 取消正在进行的 install（按 name 索引）
    cancelInstall: (name: string): Promise<{ success: boolean }> =>
      ipcRenderer.invoke('skillhub:cancel-install', { name }),

    // Main 原生确认并复核当前扫描实体后移入系统回收站。
    uninstall: (
      absolutePath: string,
      skillId?: string,
    ): Promise<
      | { success: true; cleanupToken?: string }
      | { success: false; errorCode: string; message: string }
    > => ipcRenderer.invoke('skillhub:uninstall', { absolutePath, skillId }),

    retryUninstallCleanup: (token: string): Promise<{ complete: boolean }> =>
      ipcRenderer.invoke('skillhub:retry-uninstall-cleanup', token),

    /** 在 main 内选择并检查本地包，成功时签发绑定当前 renderer 的短期导入授权。 */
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

    /** 使用 main 签发的文件授权导入到全局或指定 installPath；registry origin=imported。 */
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

    // 订阅 install 进度事件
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
        /** Standard progress while downloading (shared/downloadProgress.ts). */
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

    // ── SkillHub Registry（v0.6 新增） ────────────────────────────────────────
    registry: {
      /** 按 skillName 读取整个 registry manifest（含所有 install 条目）。 */
      getByName: (params: {
        name: string;
      }): Promise<{
        success: boolean;
        manifest?: StoredManifest | null;
        error?: string;
      }> => ipcRenderer.invoke('skillhub:registry:get-by-name', params),
    },

    /** 一次性补齐:把 server 权威 authorId 写回本地 registry。
     *  added = 新建 install 条数;flipped = 把已有 authorId 错或为空的覆盖更新数。 */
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

  // ── Dialog（v0.6 新增） ───────────────────────────────────────────────────
  dialog: {
    /** 打开系统目录选择对话框，返回用户选中的目录路径（取消时 path=null）。 */
    showOpenDirectory: (params?: {
      defaultPath?: string;
      writableGrantScope?: string;
      projectGrantScope?: string;
    }): Promise<{
      success: boolean;
      path: string | null;
    }> => ipcRenderer.invoke('dialog:show-open-directory', params ?? {}),
    /** 把最近项目列表里的目录授权为当前任务的可写目录（只认列表里原样保存的路径）。 */
    authorizeRecentWritableDirectory: (params: {
      directory: string;
      writableGrantScope: string;
    }): Promise<{ success: true }> =>
      ipcRenderer.invoke('dialog:authorize-recent-writable-directory', params),
    /** 打开系统文件选择对话框，返回用户选中的文件路径（取消时 path=null）。 */
    showOpenFile: (params?: {
      defaultPath?: string;
      filters?: Array<{ name: string; extensions: string[] }>;
    }): Promise<{
      success: boolean;
      path: string | null;
    }> => ipcRenderer.invoke('dialog:show-open-file', params ?? {}),
    /** 打开 @ 资源系统选择器；macOS 可选文件或目录，Windows/Linux 选择文件。 */
    showOpenResource: (params?: {
      defaultPath?: string;
    }): Promise<{
      success: true;
      path: string | null;
      kind: 'file' | 'directory' | null;
    }> => ipcRenderer.invoke('dialog:show-open-resource', params ?? {}),
  },

  // Open URL in system default browser
  openExternal: (url: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('shell:open-external', url),
  /** 打开本机 ChatGPT Desktop；main 端固定使用受限的 codex: 协议，不接收 URL。 */
  openChatGPTApp: (): Promise<{ success: boolean }> => ipcRenderer.invoke('shell:open-chatgpt-app'),

  // file-chip 传绝对路径;内置浏览器传完整本地 file:// URL 以保留 query/hash。
  // main 端统一解析并做扩展名白名单与 isPathAllowed 安全校验。
  openFileInBrowser: (filePathOrUrl: string): Promise<{ success: true }> =>
    ipcRenderer.invoke('shell:open-file-in-browser', filePathOrUrl),

  // ── 系统级通知（CC Agent session 状态变更）──
  // kind: 'done' = 真正完成；'error' = 执行失败；'needs-reply' = 等用户回复 ask/permission/plan-review。
  // channels: 选择性走哪些通知通道; 缺省 / 未传 → 兼容旧行为(仅桌面)。
  // mobile = 手机推送(经 device-link relay 下发 APNs;桌面侧无独立开关,防打扰在 main 收口)。
  notificationShowSessionEvent: (payload: {
    sessionId: string;
    title: string;
    kind: 'done' | 'error' | 'needs-reply';
    inputHandoffRequestId?: string;
    remoteDeviceId?: string;
    /**
     * Stable identity of a repeated needs-reply or error. Main turns two
     * deliveries of the same id into one desktop toast. Completions omit it.
     */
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
  // intent:'explicit' = 用户真实看到了内容(报错 banner 聚焦驻留 / 全部标为已读等);
  // 省略或 'passive' = 导航 / 聚焦类被动信号,main 侧对未读 error 免疫(fail-safe 默认)。
  notificationClearSessionAttention: (
    sessionId: string,
    intent?: 'explicit' | 'passive',
  ): Promise<void> => ipcRenderer.invoke('notification:clear-session-attention', sessionId, intent),
  // main → renderer 的会话已读广播(含远程控制端发起的清除),payload:{ sessionId, intent }。
  onSessionAttentionCleared: fanOutSessionAttentionCleared,
  onNotificationFocusSession: fanOutNotificationFocusSession,

  // RSB web-browser plugin popup 路由 — main 端 webview-security 推送
  // `{ url, disposition, openerTabId?, openerSessionId? }`,renderer 端
  // RightSidebarShell 订阅 → addTab(落进 opener 所属 session 的 bucket)。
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
      // 形状校验后才回调:opener 字段直接进 renderer 的分支(ensureHydrated /
      // addTab 目标 session),异常 payload 拒收而不是让运行时错误往上冒。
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

  // RSB web-browser plugin:guest webview 内 Cmd/Ctrl+L 命中 → 让 active 的
  // BrowserTabBody 焦点 chrome URL bar。payload 是 null,只用作信号。
  onRsbBrowserFocusUrlBar: (callback: () => void): (() => void) =>
    fanOutRsbBrowserFocusUrlBar(() => callback()),
  // RSB web-browser plugin:guest webview 内浏览器级快捷键(导航 + ⌘W 关 tab + 高频全局键转发)。
  onRsbBrowserCommand: (
    callback: (payload: {
      command:
        | 'go-back'
        | 'go-forward'
        | 'reload'
        | 'close-tab'
        | 'right-tab-prev'
        | 'right-tab-next'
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
        command === 'right-tab-next'
      ) {
        callback({ command });
      } else if (command === 'app-shortcut' && typeof record?.shortcutId === 'string') {
        callback({
          command: 'app-shortcut',
          shortcutId: record.shortcutId as import('../shared/appShortcuts').AppShortcutId,
        });
      }
    }),

  // cindy://(+ 历史 xdt-maker://)deep link / --open-folder 推送 — main 端解析后通过此 channel 通知 renderer。
  // payload 形态在 vite-env.d.ts 上声明:
  //   - { type: 'session', id, messageClientId?, islandEntryId? } : 跳路由到指定 session(可带消息锚点;
  //     islandEntryId 只由主进程的灵动岛点击写入,供目标地址提交后处置被点的那张卡)
  //   - { type: 'project', workingDir }    : 聚焦已有 project 节点
  //   - { type: 'new-session', workingDir }: 新建对话且预填 workingDir (右键 "通过 Cindy 打开")
  //   - { type: 'share-import', filePath } : 打开 .cshare/.xdtshare 会话导入向导
  //   - { type: 'provider-share-join', link } : 打开供应商分享申请弹窗
  //   - { type: 'settings', tab, connect? }: 打开设置页 (connect 为可选 provider / preset id,
  //     来自 cindy://settings/providers?connect=<providerId> 深链, per-type 白名单再校验)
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
        | { type: 'gift-card'; code: string }
        | { type: 'shared-task-join'; invitation: string; server: string }
        | { type: 'provider-share-join'; link: string }
        | { type: 'chat-invite'; token: string }
        | { type: 'chat-invite-malformed' }
        | { type: 'public-group'; address: string }
        | { type: 'settings-navigation'; target: SettingsNavigationTarget }
        | { type: 'plugin-engine-settings'; engineKey: string }
        | { type: 'device-management' }
        | { type: 'settings'; tab: 'voice-input' | 'providers' | 'remote-control' | 'builtin-tools' | 'im-bot'; connect?: string; imGroup?: 'cindy' | 'personal' },
    ) => void,
  ): (() => void) =>
    fanOutDeepLinkNavigate((payload) => {
      if (!payload || typeof payload !== 'object') return;
      const p = payload as {
        type?: unknown;
        target?: unknown;
        engineKey?: unknown;
        id?: unknown;
        workingDir?: unknown;
        filePath?: unknown;
        importId?: unknown;
        pluginId?: unknown;
        snapshotId?: unknown;
        ghostId?: unknown;
        code?: unknown;
        invitation?: unknown;
        token?: unknown;
        address?: unknown;
        server?: unknown;
        link?: unknown;
        tab?: unknown;
        connect?: unknown;
        imGroup?: unknown;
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
          // 主进程的点击编号是递增数字串;不合格时只丢这个字段,照常导航但不处置提醒。
          ...(typeof p.islandEntryId === 'string' && /^[0-9]{1,32}$/.test(p.islandEntryId)
            ? { islandEntryId: p.islandEntryId }
            : {}),
        });
      } else if (p.type === 'plugin' && isValidPluginResourceId(p.pluginId)) {
        callback({ type: 'plugin', pluginId: p.pluginId });
      } else if (p.type === 'local-plugin-share' && isLocalPluginSnapshotId(p.snapshotId)) {
        callback({ type: 'local-plugin-share', snapshotId: p.snapshotId });
      } else if (p.type === 'gift-card' && typeof p.code === 'string' && /^[0-9A-HJKMNP-TV-Z]{16}$/.test(p.code)) {
        // Main already normalized the redeem code; anything else is dropped here.
        callback({ type: 'gift-card', code: p.code });
      } else if (p.type === 'installed-plugin' && (p.ghostId === undefined || (typeof p.ghostId === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(p.ghostId)))) {
        // A plugin's own id (same rule as isValidGhostId in shared/ghost), not a market resource id.
        // The bare list link carries none. Main validated it already; a malformed id drops the payload.
        callback({ type: 'installed-plugin', ...(typeof p.ghostId === 'string' ? { ghostId: p.ghostId } : {}) });
      } else if (p.type === 'chat-message' && typeof p.groupId === 'string' && typeof p.messageId === 'string'
        && [p.groupId, p.messageId, ...(p.threadRootId === undefined ? [] : [p.threadRootId])].every(value => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value))) {
        callback({ type: 'chat-message', groupId: p.groupId, messageId: p.messageId,
          ...(typeof p.threadRootId === 'string' ? { threadRootId: p.threadRootId } : {}) });
      } else if (p.type === 'settings-navigation') {
        const target = parseSettingsNavigationTarget(p.target);
        if (target) callback({ type: 'settings-navigation', target });
      } else if (
        p.type === 'plugin-engine-settings' &&
        typeof p.engineKey === 'string' &&
        /^(?:(?:_root__|_ns__[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?__)?[a-z0-9][a-z0-9-]{0,31}):[a-z][a-z0-9-]{0,31}$/.test(p.engineKey)
      ) {
        // Main resolves engineKey from the plugin harness registry (`${installedGhostStoragePart}:${harnessId}`);
        // reject malformed keys and strip any extra fields at the context-bridge boundary.
        callback({ type: 'plugin-engine-settings', engineKey: p.engineKey });
      } else if (p.type === 'device-management') {
        // Carries nothing; any extra field is dropped here.
        callback({ type: 'device-management' });
      } else if (p.type === 'settings' && (p.tab === 'voice-input' || p.tab === 'providers' || p.tab === 'remote-control' || p.tab === 'builtin-tools' || p.tab === 'im-bot')) {
        // connect 只对 providers 页有意义;主进程已做 id 白名单,这里按纵深防御
        // 原样复用同一规则。字段存在但不合法时丢弃整个 payload,不降级成半执行。
        if (
          p.connect !== undefined &&
          (p.tab !== 'providers' || !isDeepLinkProviderConnectId(p.connect))
        )
          return;
        // imGroup 只对 im-bot 有意义,同主进程一样只认 cindy / personal。
        if (p.imGroup !== undefined && (p.tab !== 'im-bot' || (p.imGroup !== 'cindy' && p.imGroup !== 'personal'))) return;
        callback({
          type: 'settings',
          tab: p.tab,
          ...(p.tab === 'providers' && p.connect !== undefined ? { connect: p.connect } : {}),
          ...(p.tab === 'im-bot' && (p.imGroup === 'cindy' || p.imGroup === 'personal') ? { imGroup: p.imGroup } : {}),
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

  // 冷启动时 (mainWindow 未 ready / renderer 未挂 listener) 缓存的 payload。
  // MainLayout mount 和供应商导入唤醒事件共用此入口，take 一次清空。
  // 详见 main/deepLink.ts 的 pending buffer 段。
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
    | { type: 'gift-card'; code: string }
    | { type: 'shared-task-join'; invitation: string; server: string }
    | { type: 'provider-share-join'; link: string }
    | { type: 'chat-invite'; token: string }
    | { type: 'chat-invite-malformed' }
    | { type: 'public-group'; address: string }
    | { type: 'settings-navigation'; target: SettingsNavigationTarget }
    | { type: 'plugin-engine-settings'; engineKey: string }
    | { type: 'device-management' }
    | { type: 'settings'; tab: 'voice-input' | 'providers' | 'remote-control' | 'builtin-tools' | 'im-bot'; connect?: string; imGroup?: 'cindy' | 'personal' }
    | null
  > => ipcRenderer.invoke('deep-link:take-pending'),

  // 全局截图交给主窗口: main 入仓后唤醒, MainLayout 挂载与每次唤醒时取走一次。
  // start: 输入框「+」菜单发起截图, 完成后添加到该输入框 (只认主窗口)。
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

  // ── TextLightbox (text-lightbox F4/F5) ──
  // Read a text file (≤ MAX_PREVIEW_MB) for the in-app preview overlay. Returns
  // `reason: 'oversize'` when over the cap so the renderer can render the
  // Oversize body without re-statting the file. The `limitMb` field mirrors
  // the main-process cap so the renderer can write dynamic copy
  // ("exceeding the {limitMb} MB preview limit") without hard-coding.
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

  // Open a local absolute path or a main-resolved cindy-media reference with
  // the OS default application (the renderer never receives the blob path).
  openPath: (filePathOrUrl: string) =>
    invokeOpenPath(ipcRenderer.invoke.bind(ipcRenderer), filePathOrUrl),

  // 文件 chip 右键「打开方式」。appId 只能是 listOpenWithApps 返回的 id,
  // main 侧反查可执行体;renderer 无法让 main 执行任意路径。
  listOpenWithApps: (params: {
    filePath: string;
  }): Promise<{
    success: boolean;
    apps: Array<{ id: string; label: string; iconDataUrl?: string }>;
    error?: string;
  }> => ipcRenderer.invoke('open-with:list', params),
  openFileWithApp: (params: { filePath: string; appId: string }): Promise<void> =>
    ipcRenderer.invoke('open-with:open', params),

  // 危险本地附件入托盘前先复制成受控缓存里的 `.bin` 副本。显示名仍由
  // renderer 单独保留，后续只能经“另存为”恢复原始扩展名。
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
  > => ipcRenderer.invoke('chat-attachment:stage', params),

  /** Remove staged dangerous attachment copies from the controlled cache. */
  cleanupStagedChatAttachments: (filePaths: readonly string[]): Promise<void> =>
    ipcRenderer.invoke('chat-attachment:cleanup', filePaths),

  // 安全降级聊天附件另存为。main 校验源路径并清洗 suggestedName；保存后
  // 只返回结果，不自动打开或执行目标文件。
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

  // Open <userData>/logs in the OS file manager (Settings → About).
  openLogsDir: (): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('app:open-logs-dir'),

  // Open <userData>/pi-agent-home/runtime/pi-subagent-runs in the OS file manager (login recovery).
  openSubagentRunsDir: (): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('app:open-subagent-runs-dir'),

  // Open <userData>/cindy-make/tools in the OS file manager (Settings → Cindy Make).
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

  // Global source preparation state: pushed to every window, whoever started it.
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

  // Compatibility entry point: prepare a worktree and its dependencies.
  prepareCindyMakeWorkspace: (
    runId: string,
  ): Promise<import('../shared/cindyMakeDoctor').MakeTaskWorkspace> =>
    ipcRenderer.invoke('app:prepare-cindy-make-workspace', runId),
  startCindyMakeTask: (
    input: import('../shared/cindyMakeDoctor').CindyMakeTaskStart,
  ): Promise<string> => ipcRenderer.invoke('app:start-cindy-make-task', input),
  cancelCindyMakeTask: (runId: string): Promise<{ success: boolean }> =>
    ipcRenderer.invoke('app:cancel-cindy-make-task', runId),

  // 本机重启诊断：只预填草稿，不上传或发送。
  getCrashDiagnosis: (): Promise<import('../shared/crashDiagnosis').CrashDiagnosisSummary | null> =>
    ipcRenderer.invoke('crash-diagnosis:get'),
  prepareCrashDiagnosis: (): Promise<import('../shared/crashDiagnosis').CrashDiagnosisEvidence | null> =>
    ipcRenderer.invoke('crash-diagnosis:prepare'),
  dismissCrashDiagnosis: (): Promise<void> => ipcRenderer.invoke('crash-diagnosis:dismiss'),
  consumeStartupResumeInterruptedTasks: (): Promise<boolean> =>
    ipcRenderer.invoke('startup:consume-resume-interrupted-tasks'),

  // ── 客户端日志上报(Settings → About)──
  // 真相在 main:是否配置了上报目标、是否已同意隐私政策、开关的 override 状态都由 main
  // 判定,renderer 只消费结论。上传编号由 main 生成并回传,用户报障时口述给我们。
  getLogUploadSettings: (): Promise<LogUploadSettingsPayload> =>
    ipcRenderer.invoke('log-upload:settings-get'),
  setLogUploadCrashAuto: (enabled: boolean): Promise<LogUploadSettingsPayload> =>
    ipcRenderer.invoke('log-upload:set-crash-auto', enabled === true),
  /** 恢复默认:删掉 override,重新跟随当前版本默认的“已有 Git 项目”模式。 */
  resetLogUploadCrashAuto: (): Promise<LogUploadSettingsPayload> =>
    ipcRenderer.invoke('log-upload:reset-crash-auto'),
  acceptManualLogUploadConsent: (policyVersion: string): Promise<LogUploadSettingsPayload> =>
    ipcRenderer.invoke('log-upload:accept-manual-consent', policyVersion),
  /** 只读采集并返回脱敏后的手动上传预览快照（不落盘、不发网络请求）。 */
  previewManualLogUpload: (): Promise<LogUploadPreviewPayload> =>
    ipcRenderer.invoke('log-upload:preview-manual'),
  /** 手动上传一次。失败以 IPC 错误码返回(LOG_UPLOAD_* / PRIVACY_CONSENT_REQUIRED)。 */
  uploadLogsNow: (options?: ManualLogUploadOptions): Promise<LogUploadResult> =>
    options?.previewToken
      ? ipcRenderer.invoke('log-upload:upload-now', { previewToken: options.previewToken })
      : ipcRenderer.invoke('log-upload:upload-now'),
  onLogUploadSettingsChange: (
    callback: (payload: LogUploadSettingsPayload) => void,
  ): (() => void) => {
    const handler = (_event: unknown, payload: unknown): void => {
      // preload 是边界:逐字段校验后才放行,形状漂移时 renderer 不会拿到隐式 falsy 值。
      if (!payload || typeof payload !== 'object') return;
      const raw = payload as Record<string, unknown>;
      if (
        typeof raw.targetConfigured !== 'boolean' ||
        typeof raw.privacyConsentAccepted !== 'boolean' ||
        typeof raw.crashAutoUploadEnabled !== 'boolean' ||
        typeof raw.crashAutoUploadCustomized !== 'boolean' ||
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
        manualUploadAvailable: raw.manualUploadAvailable,
        manualUploadConsentRequired: raw.manualUploadConsentRequired,
      });
    };
    ipcRenderer.on(LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL, handler);
    return () => ipcRenderer.removeListener(LOG_UPLOAD_SETTINGS_CHANGE_CHANNEL, handler);
  },

  // Reveal a file in the OS file manager (Explorer / Finder).
  // Accepts either an xdt-image:// URL or an absolute file path.
  // Used by the chat image right-click "open image folder" menu.
  showItemInFolder: (params: {
    url?: string;
    filePath?: string;
  }): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('shell:show-item-in-folder', params),

  // Copy an in-memory export without requiring renderer focus.
  copyPngToClipboard: (params: CopyPngToClipboardParams): Promise<void> =>
    ipcRenderer.invoke(COPY_PNG_TO_CLIPBOARD_CHANNEL, params),

  // Copy text through Main and confirm it by reading the clipboard back.
  copyTextToClipboard: (params: CopyTextToClipboardParams): Promise<void> =>
    ipcRenderer.invoke(COPY_TEXT_TO_CLIPBOARD_CHANNEL, params),

  // Copy an image / video (resolved from xdt-image:// or xdt-video:// URL,
  // or absolute path) into the system clipboard as a FILE REFERENCE. Used
  // by the chat right-click "copy image / copy video" menus so users can
  // paste into Explorer / Finder, chat apps, video editors, etc.
  copyMediaToClipboard: (params: {
    url?: string;
    filePath?: string;
  }): Promise<{ success: boolean; error?: string }> =>
    ipcRenderer.invoke('media:copy-to-clipboard', params),

  // ── 图片 lightbox 媒体动作(lightboxMediaActions.ts)──
  // url 接受 xdt-image:// / xdt-file://;save/cache 还接受 http(s):// 与 data:image。
  // 失败以 throwIpcError 编码抛出,renderer 用 extractIpcError 解码。

  // 用系统默认应用打开图片(仅本地源)。
  openMediaWithDefaultApp: (params: { url: string }): Promise<void> =>
    ipcRenderer.invoke('media:open-with-default-app', params),

  // 另存为:弹系统保存对话框;用户取消返回 { canceled: true },不算错误。
  saveMediaAs: (params: { url: string }): Promise<{ canceled: boolean; savedPath?: string }> =>
    ipcRenderer.invoke('media:save-as', params),

  // "发送到对话":把图片复制成目标会话的一份新 xdt-image:// 缓存(draft
  // lifecycle),返回构造 AttachedFile 所需元数据。
  cacheMediaForSession: (params: {
    url: string;
    sessionId: string;
  }): Promise<{ url: string; name: string; ext: string; mimeType: string; size: number }> =>
    ipcRenderer.invoke('media:cache-for-session', params),

  // renderer 字节层:http / cindy-remote-media 图取字节(标注烧录、位图复制)。
  readImageBytes: (params: { url: string }): Promise<{ base64: string; mimeType: string }> =>
    ipcRenderer.invoke('media:read-image-bytes', params),

  openSystemPreview: (filePath: string): Promise<boolean> => ipcRenderer.invoke('file:system-preview', filePath),

  // 附件卡缩略图:本机文件交给系统缩略图服务(macOS QuickLook / Windows Shell)
  // 出一张小预览,顺带回传复核那一刻的当前字节数。整体不可用(路径越界 / 文件不在)
  // 回 null;文件在但出不了图时 dataUrl 为 null,调用方回落自绘文件图标。
  getFileThumbnail: (params: {
    path: string;
    size: number;
    revalidate?: boolean;
  }): Promise<{ dataUrl: string | null; byteSize: number } | null> =>
    ipcRenderer.invoke('file:thumbnail', params),

  // markdown-monorepo-resolve: smart relative-path resolver.
  // Tries `cwd/href` first, then BFS the workspace for files whose absolute
  // path ends with `/<href>` so monorepo sub-package refs (`src/App.tsx`
  // meaning `apps/desktop/src/App.tsx`) resolve correctly. Returns 'none'
  // on bad input or no matches; renderer falls back to legacy resolution.
  resolvePath: (params: {
    href: string;
    workingDir: string;
    /** User retry bypasses the host's shared render-time cache. */
    refresh?: boolean;
  }): Promise<{
    status: 'unique' | 'multiple' | 'none';
    candidates: string[];
    /** unique 命中时的目标类型;缺省按 file 理解(老 main 兼容)。 */
    kind?: 'file' | 'directory';
  }> => ipcRenderer.invoke('fs:resolve-path', params),

  // markdown-monorepo-resolve: BATCH resolver. Collapses one render pass's
  // path-shaped targets into a single IPC + single workspace walk, so switching
  // to a session with hundreds of refs no longer fires hundreds of BFS calls.
  resolvePathBatch: (params: {
    hrefs: string[];
    workingDir: string;
    /** Re-walk hrefs whose cached answer is `none` / `multiple`. */
    revalidateNegative?: boolean;
  }): Promise<
    Record<
      string,
      { status: 'unique' | 'multiple' | 'none'; candidates: string[]; kind?: 'file' | 'directory' }
    >
  > => ipcRenderer.invoke('fs:resolve-path-batch', params),

  // 本机文件系统目录浏览(项目选择器「添加远程项目」)。device-link 经隧道在被控端执行
  // (deviceLink.invoke(deviceId, 'fs:list-dir'|..., [{ path }]));本地直接调下面这组。
  // 只读目录枚举 + mkdir -p,无文件读/写/删/exec(见 main/fsBrowse/ipc.ts 与 allowlist)。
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

  // Electron webUtils — get native file path from a dropped/selected File object.
  // Required because File.path is unavailable in sandboxed renderers (Electron 20+).
  getFilePath: (file: File): string => webUtils.getPathForFile(file),

  // File attachment IPC (F-FI-7)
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

  /**
   * Read a local file's raw bytes (Uint8Array) under the same path policy /
   * size cap as readFileForAttachment, gated to the trusted app renderer. For
   * in-app renderers that want bytes directly (PDF preview → pdf.js
   * getDocument({ data })) without a base64 round-trip. Rejects with an
   * IpcError (PERMISSION_DENIED / INVALID_PARAMS / NOT_FOUND /
   * PRECONDITION_FAILED / INTERNAL) on failure — no partial/fallback payload.
   */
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

  // File header peek IPC (F-FI-8 fallback inference)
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

  // ── Image local cache (image-local-cache M4) ──
  /**
   * Copy a local image file into the cache directory for the given session.
   * Used by drag-and-drop attachments. Returns an xdt-image:// URL the
   * renderer can use directly as an <img src>.
   */
  cacheImageFromPath: (params: {
    sessionId: string;
    sourcePath: string;
    originalName: string;
  }): Promise<{ url: string; filename: string }> =>
    ipcRenderer.invoke('image-cache:from-path', params),

  /**
   * Write a clipboard image buffer into the cache directory for the session.
   * Used by clipboard paste. Returns an xdt-image:// URL.
   */
  cacheImageFromBuffer: (params: {
    sessionId: string;
    buffer: Uint8Array;
    mimeType: string;
    suggestedName?: string;
  }): Promise<{ url: string; filename: string }> =>
    ipcRenderer.invoke('image-cache:from-buffer', params),

  /**
   * Read a cached image as base64 (used as a renderer-side fallback when the
   * primary path — main reading inline during buildContentBlocks — needs to
   * be triggered from renderer code). Most consumers do NOT need this.
   */
  readCachedImageAsBase64: (params: {
    url: string;
  }): Promise<{ base64: string; mimeType: string }> =>
    ipcRenderer.invoke('image-cache:read-base64', params),

  /** Delete every file under userData/cc-agent/images/{sessionId}. */
  cleanupSessionImages: (sessionId: string): Promise<void> =>
    ipcRenderer.invoke('image-cache:cleanup-session', sessionId),

  /** Delete the files referenced by the given xdt-image:// URLs. */
  cleanupCachedImages: (urls: string[]): Promise<void> =>
    ipcRenderer.invoke('image-cache:cleanup-files', urls),

  // ── 媒体总仓存储管理(关于页存储空间卡片)──
  worktreeRecycle: {
    list: (): Promise<WorktreeRecycleStatus[]> => ipcRenderer.invoke('worktree-recycle:list'),
    control: (input: WorktreeRecycleAction): Promise<void> =>
      ipcRenderer.invoke('worktree-recycle:control', input),
  },
  // 占用统计 / 清理预检(报数)/ 执行清理 / 对账体检。scan 与 cleanup 的
  // draftUrls 由 renderer 从 composerDraftStore 现场收集(main 读不到
  // renderer 内存,草稿附件是合法的零引用 blob,必须随参取证防误删)。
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

  cindyMediaStorage: {
    /**
     * 本窗口草稿附件 URL 变化时上报(composerDraftStore mutator 尾部调用,
     * fire-and-forget)。多窗口时回收器取全窗口并集豁免,防误删。
     */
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
      zeroRef: { deleted: number; freedBytes: number; skipped: number };
      cacheEvicted: { deleted: number; freedBytes: number; skipped: number };
      deadDirs: { removed: string[]; skipped: string[]; freedBytes: number };
      tmpFilesRemoved: number;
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

  // ── CC Agent SDK old IPC (Stage 2 C1 退役) ──
  // sendCCAgentMessage / __resetCCAgentFanOuts / onCCAgent* (7 个 push subscription) /
  // respondToPermission / answerUserQuestion / respondToPlanReview / writePlanFile /
  // stopCCAgentSession / closeCCAgentSession / updatePermissionMode /
  // setCCAgentModel / setCCAgentEffort / setCCAgentFastMode / setCCAgentThinkingSummaries /
  // getCCAgentContextUsage / setCCAgentSessionVisibility — 全部退役。
  // Renderer 现在统一走 electronAPI.maker.* (A4/A5/B/B'/B''):
  //   send / abort / close / setModel / setEffort / setPermissionMode / resolveInteraction /
  //   onEvent / onInteractionRequest / onInteractionDismissed / generateTitle / writePlanFile

  // Stage 2 C2: ccAgent.rewind 整块退役 — 已迁到 electronAPI.maker.rewindPreview /
  // rewindCommit (见下方 maker 块)。

  // ── App Update (F2/F4) ──

  onUpdateStatus: fanOutUpdateStatus,
  onUpdateChannelSettings: fanOutUpdateChannelSettings,

  checkForUpdate: (): Promise<{
    result:
      'ready' | 'idle' | 'downloading' | 'manifest_failed' | 'download_failed' | 'manual_download';
  }> => ipcRenderer.invoke('update-check-now'),

  /**
   * 现在重启会不会打断正在跑的活。聚合三个互不相干的活动来源(逻辑 turn / Claude 后台活动 /
   * Ghost card-action 后台活动),判定与 fail-closed 口径都在 main 侧一处
   * (relaunchBusyActivity.ts)—— renderer 逐个枚举来源会漏,漏了就是静默打断用户任务。
   * 供 UpdateBanner 决定「直接重启」还是「先弹中断警告」。
   * `silent: true` 只关掉 busy 时的「manual relaunch」INFO(横幅延后轮询用);
   * 判定本身不变。
   */
  anyActivityBlockingRelaunch: (opts?: { silent?: boolean }): Promise<boolean> =>
    ipcRenderer.invoke('update-relaunch:blocking-activity', opts),

  /**
   * 同一条忙闲判定的脱敏摘要。busy 仍是布尔;categories 为空表示读不出具体类别,
   * 界面保留通用警告。不返回会话 id、路径、提示词或远程控制者。
   */
  describeRelaunchBlockingActivity: (): Promise<{
    busy: boolean;
    categories: Array<'companion' | 'conversation' | 'background-command' | 'scheduled-task' | 'generation' | 'subtask'>;
    companionNames: string[];
  }> => ipcRenderer.invoke('update-relaunch:blocking-summary'),

  /**
   * Tell the main process to apply the downloaded update and relaunch.
   */
  relaunchToUpdate: (theme: 'light' | 'dark'): void => {
    ipcRenderer.send('update-relaunch', theme);
  },

  /**
   * Apply a startup-discovered update only after main rechecks the complete
   * unattended-relaunch policy at the actual execution boundary.
   */
  autoRelaunchToUpdate: (
    theme: 'light' | 'dark',
  ): Promise<{
    accepted: boolean;
    blockReason?: string;
  }> => ipcRenderer.invoke('update-relaunch-auto', theme),

  /**
   * Ask the main process to move the app into /Applications (macOS only).
   */
  moveToApplicationsFolder: (): Promise<{ moved: boolean }> =>
    ipcRenderer.invoke('update-move-to-applications'),

  // Fullscreen state
  onFullscreenChange: fanOutFullscreenChange,
  getFullscreenState: (): Promise<boolean> => ipcRenderer.invoke('get-fullscreen-state'),
  toggleFullscreen: (): Promise<boolean> => ipcRenderer.invoke('toggle-fullscreen'),

  // 窗口是否对用户不可见(最小化 / hide)。装饰动画闸门订阅它来决定要不要冻结常驻动画;
  // 关掉 backgroundThrottling 的窗口里 document.visibilityState 不可信,只能靠这条。
  onWindowHiddenChange: fanOutWindowHiddenChange,

  // 跨平台前进/后退导航手势与鼠标侧键事件（macOS swipe、Win/Linux app-command、滚动生命周期）。
  onWindowNavigationGesture: (
    callback: (event: WindowNavigationGestureEvent) => void,
  ): (() => void) =>
    fanOutWindowNavigationGesture((payload) => {
      const parsed = parseWindowNavigationGestureEvent(payload);
      if (parsed) callback(parsed);
    }),

  // ── Release notes (per-version, fetched from CDN by main) ──
  // Platform is resolved in main via getPlatformKey() to keep the CDN path
  // axis identical to the hot-update manifest.
  // Returns null on 404 / network / parse error — caller decides UX.
  fetchReleaseNotes: (version: string): Promise<RawReleaseNotes | null> =>
    ipcRenderer.invoke('release-notes:fetch', version),

  // Sorted ascending list of every version with a notice on the CDN. Renderer
  // uses this to gather all unread notes between the user's last-read version
  // and the current app version on cross-version upgrades. Returns null on
  // any failure — caller falls back to showing only the current version.
  fetchReleaseNotesIndex: (): Promise<string[] | null> =>
    ipcRenderer.invoke('release-notes:fetch-index'),

  // ── Worktree (worktree-parallel-sessions F1 / F4 / F5 / F6) ──
  // renderer 端 7 个 IPC：create / detect-cwd / get-for-session / list-all /
  // reveal / suggest-name / list-branches。删除 / 孤儿扫描刻意不暴露——
  // renderer 不主动触发 worktree 删除（关闭会话由 main 在 close-session
  // 路径里自动收尾）。详见 worktree-parallel-sessions-frontend.md M7。
  // ── Device Link (设备互联/跨设备远程控制) ─────────────────────────────
  // 同账号设备经 server relay 互联;此处只暴露开关 + 设备列表管理面,
  // 隧道(远程会话控制)在 M3 接入。
  openRemoteDesktop: (target: { deviceId: string; name: string; handoff?: string }): Promise<void> =>
    ipcRenderer.invoke(REMOTE_VIEWER.OPEN, target),
  // 设备终端窗口：只传设备，ssh 别名由 main 查。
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
  // macOS「本地网络」权限：只读本机状态与请求授权，不进入 device-link 远程白名单。
  localNetwork: {
    status: (options) => ipcRenderer.invoke(LOCAL_NETWORK_LOCAL.STATUS, options),
    request: (options) => ipcRenderer.invoke(LOCAL_NETWORK_LOCAL.REQUEST, options),
    onChanged: (callback) => fanOutLocalNetworkChanged((data) => callback(data as LocalNetworkState)),
  } satisfies LocalNetworkApi,
  // 自建中转服务:本机中转与加入别的中转(只接受本机应用窗口)。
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
  // 供应商分享：分享者管理与受邀者申请走同一个命令通道(只接受本机应用窗口)。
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
  // 供应商组：这台电脑上某个供应商的组设置(只接受本机应用窗口)。
  subscriptionAccounts: {
    onChanged: fanOutSubscriptionAccountsChanged,
    existingLogins: (request: import('../shared/subscriptionAccounts').ExistingLoginRequest): Promise<import('../shared/subscriptionAccounts').ExistingLoginResult> =>
      ipcRenderer.invoke('maker:subscription-accounts', request),
    command: (command: import('../shared/subscriptionAccounts').SubscriptionAccountCommand): Promise<import('../shared/subscriptionAccounts').SubscriptionPoolView> =>
      ipcRenderer.invoke('maker:subscription-accounts', command),
    // 已建立任务实际在用的账号(只读，用量显示用)。
    sessionAccount: (query: import('../shared/subscriptionAccounts').SubscriptionSessionAccountQuery): Promise<unknown> =>
      ipcRenderer.invoke('maker:subscription-accounts', query),
  },
  providerGroup: {
    command: (command: ProviderGroupCommand): Promise<unknown> =>
      ipcRenderer.invoke(PROVIDER_GROUP_IPC.COMMAND, command),
    onChanged: fanOutProviderGroupChanged,
  },
  deviceLink: {
    cloudComputerEntry: (): Promise<unknown> => ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_ENTRY),
    cloudComputerList: (): Promise<import('../shared/cloudComputer').CloudComputerListResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_LIST),
    cloudComputerPower: (
      request: import('../shared/cloudComputer').CloudComputerPowerRequest,
    ): Promise<import('../shared/cloudComputer').CloudComputerPowerResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_POWER, request),
    cloudComputerReconnect: (
      computerId: string,
    ): Promise<import('../shared/cloudComputer').CloudComputerReconnectResult> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.CLOUD_COMPUTER_RECONNECT, { computerId }),
    confirmSkillMutation: (deviceId: string, operationId: string): Promise<import('../shared/remoteSkills').RemoteSkillReceipt> => ipcRenderer.invoke('device-link:confirm-skill-mutation', { deviceId, operationId }),
    pickPluginPackage: (deviceId: string): Promise<{ attachment: string } | null> => ipcRenderer.invoke('device-link:pick-plugin-package', deviceId),
    taskMigration: (deviceId: string | null, request: import('@cindy/device-link').TaskMigrationRequest): Promise<import('@cindy/device-link').TaskMigrationView> =>
      ipcRenderer.invoke(TASK_MIGRATION_LOCAL_CHANNEL, deviceId, request),
    getState: (): Promise<{
      remoteControlEnabled: boolean;
      remoteTerminalEnabled?: boolean;
      keepAwake: boolean;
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
      unresponsiveDeviceIds: string[];
    }> => ipcRenderer.invoke('device-link:get-state'),
    setEnabled: (enabled: boolean): Promise<{ remoteControlEnabled: boolean }> =>
      ipcRenderer.invoke('device-link:set-enabled', enabled),
    setRemoteTerminalEnabled: (enabled: boolean): Promise<{ remoteTerminalEnabled: boolean }> =>
      ipcRenderer.invoke('device-link:set-remote-terminal-enabled', enabled),
    setKeepAwake: (enabled: boolean): Promise<{ keepAwake: boolean }> =>
      ipcRenderer.invoke('device-link:set-keep-awake', enabled),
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
    /** 远程连接拓扑:本机已建链对端的路径 / RTT 快照(轮询 + onPeerLinksChanged) */
    getPeerLinks: (): Promise<DeviceLinkPeerLinksSnapshot> => ipcRenderer.invoke('device-link:get-peer-links'),
    /** 远程连接拓扑:设置本机到指定设备的 Agent-Net 线路偏好(auto / direct / relay) */
    setPeerPathPreference: (
      deviceId: string,
      preference: 'auto' | 'direct' | 'relay',
    ): Promise<{ deviceId: string; preference: 'auto' | 'direct' | 'relay' }> =>
      ipcRenderer.invoke('device-link:set-peer-path-preference', { deviceId, preference }),
    /** 对端链路拓扑变化(建链 / 断链 / 直连↔relay),payload 为全量快照 */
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
      /** Bounded last-known directory; absence is not an authoritative removal. */
      stale?: boolean;
      /**
       * Only one hybrid discovery leg answered; its rows are fresh but its
       * absence proves nothing, so nothing may be pruned on it.
       */
      partial?: boolean;
      accountDirectory?: true;
      displayBudget?: { remainingMs: number };
      /** Server rate-limit deadline (wall-clock ms) for the next directory read. */
      retryAtMs?: number;
    }> => ipcRenderer.invoke('device-link:list-devices'),
    renameDevice: (
      deviceId: string,
      name: string | null,
    ): Promise<{ deviceId: string; name: string; manualName?: string | null }> =>
      ipcRenderer.invoke('device-link:rename-device', { deviceId, name }),
    deleteDevice: (deviceId: string): Promise<{ deviceId: string; deleted: boolean }> =>
      ipcRenderer.invoke('device-link:delete-device', { deviceId }),
    /** 本机被移除后「重新加入」(官方网络) */
    rejoin: (): Promise<{ agentNet: 'rejoined' | 'skipped' | 'failed' }> => ipcRenderer.invoke('device-link:rejoin'),
    /** 设备身份冲突时给这台电脑换一个新身份；成功后应用随即重启。 */
    replaceDeviceIdentity: (): Promise<{ restarting: true }> =>
      ipcRenderer.invoke(DEVICE_LINK_INVOKE.REPLACE_DEVICE_IDENTITY),
    // —— 控制端:远程会话视图 ——
    openLink: remoteReads.openLink,
    closeLink: remoteReads.closeLink,
    /** 远程调用被控端的 allowlist 内 channel;成功直接拿返回值,失败 reject 带 code 的 Error */
    invoke: remoteReads.invoke,
    /** 控制端:订阅被控端某 topic 的变更推送(push 驱动侧边栏 / 会话视图) */
    subscribe: (deviceId: string, topics: string[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke('device-link:topic-subscribe', { deviceId, topics }),
    /** 控制端:取消订阅 */
    unsubscribe: (deviceId: string, topics: string[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke('device-link:topic-unsubscribe', { deviceId, topics }),
    /** 被控端:一键断开当前所有控制链路 */
    disconnectAll: (): Promise<{ ok: true }> => ipcRenderer.invoke('device-link:disconnect-all'),
    /** 被控端:撤销某控制端的访问权限(逐设备黑名单) */
    revoke: (deviceId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('device-link:revoke', { deviceId }),
    /** 被控端:恢复某控制端的访问权限 */
    restore: (deviceId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('device-link:restore', { deviceId }),
    onPresenceChanged: fanOutDeviceLinkPresenceChanged,
    onStatusChanged: fanOutDeviceLinkStatusChanged,
    onDeviceDirectoryInvalidated: fanOutDeviceLinkDeviceDirectoryInvalidated,
    /** 本机 relay 连接问题变化(鉴权失效/被顶号/超限/版本不符;null = 已恢复) */
    onConnectionIssue: fanOutDeviceLinkConnectionIssue,
    onRemotePush: fanOutDeviceLinkRemotePush,
    /** 被控端可见性:本机正在被哪些控制端控制 */
    onControlledState: fanOutDeviceLinkControlledState,
    /** 控制端:被某被控端撤销了访问权限,payload: { deviceId } */
    onAccessRevoked: fanOutDeviceLinkAccessRevoked,
    /** 控制端本地偏好:某目标设备是否允许被本机主动控制 */
    onControlTargetChanged: fanOutDeviceLinkControlTargetChanged,
    /** 「保持电脑唤醒」在其它共享 userData 实例被翻转后推送,payload: { keepAwake: boolean } */
    onKeepAwakeChanged: fanOutDeviceLinkKeepAwakeChanged,
    onRemotePowerControlChanged: fanOutDeviceLinkRemotePowerControlChanged,
    onControlEnabledChanged: fanOutDeviceLinkControlEnabledChanged,
    onRemoteTerminalEnabledChanged: fanOutDeviceLinkRemoteTerminalEnabledChanged,
    /** 同机单持有者仲裁角色变化,payload: { standby: boolean }。 */
    onOwnershipChanged: fanOutDeviceLinkOwnershipChanged,
    /** 另一台电脑在用本机设备身份的确认 / 撤销,payload: { conflict } */
    onIdentityConflict: fanOutDeviceLinkIdentityConflict,
    /** 控制端:目标设备「无响应」熔断状态翻转,payload: { deviceId, unresponsive } */
    onResponsivenessChanged: fanOutDeviceLinkResponsivenessChanged,
    onPeerLinkReset: fanOutDeviceLinkPeerLinkReset,
    onPeerLinkReopened: fanOutDeviceLinkPeerLinkReopened,
    /**
     * 控制端:远程会话镜像的本地冷缓存(main 落 userData,见 main/device-link/mirrorCacheStore.ts)。
     * 只做首屏加速,非权威;fresh 数据一到由 renderer 整体接管。
     */
    mirrorCache: {
      /** 读某 (设备, 会话) 缓存的最近一页消息(未命中返回空数组) */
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
      /**
       * 写某 (设备, 会话) 的最近一页消息;空数组 = 清掉该条缓存。
       * `expectedInvalidation` = 取到这批内容时 main 侧的会话级作废计数(由 get / put 带回,
       * renderer 缓存):不一致说明期间**任意窗口 / 进程**作废过这个会话,main 会丢弃这次写。
       * `expectedOwnerToken` = 取到这批内容时 main 侧的 opaque owner token(由 get 带回、renderer
       * 原样回传):账号切换后写入侧靠它丢弃「上一个账号名下取到」的内容(见 #1783)。
       * `expectedAccountCounter` = 取到这批内容时 main 侧的账号代际计数:同一账号登出再登录
       * 时 token 可保持不变、但 clearAll 已自增该计数,靠它丢弃登出前取到的内容(见 codex P1)。
       * 注意:非空写入**缺失**这两个锚点(或与当前不符)会被 main fail-closed 拒绝落盘;
       * 只有空写(清缓存)不要求它们。
       */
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
      /** 读侧边栏远程会话列表快照 */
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
      /** 写侧边栏远程会话列表快照 */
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
      /**
       * 清掉一台设备的缓存(撤销 / 关被控 / 禁用控制)。deviceId 必填 ——
       * 登出的整体清理由 main 在账号边界自己做,renderer 不持有那个能力。
       */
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

  // ── Remote SSH (Phase A) ───────────────────────────────────────────────
  // 连接管理 + OpenSSH config 发现；Cindy 新主机写独立 managed Include 文件。
  // `host.config.id` 即 ssh alias, 与 OpenSSH `Host` 声明同名.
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
        /** Phase D — 启动时是否自动连接 (本地 prefs, 不写入 ~/.ssh/config). */
        autoConnect: boolean;
        /** Agent 流量经 SSH 隧道走本地 Proxy (本地 prefs); 未开启 → null. */
        agentProxy: SshHostAgentProxyPref | null;
        /** 隧道实时状态 (内存态); 无记录 → null. */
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
      /** Preserve the existing main-only path without returning it to Renderer. */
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

    // ── Phase B: agent on remote ──────────────────────────────────────────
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

    // ── Generic remote fs primitives (Phase C) ─────────────────────────────
    // Reusable by a future remote file browser; currently used by
    // StartRemoteSessionPanel for "workdir doesn't exist → confirm + mkdir".
    // Both accept `~` / `~/...` and let the remote bash expand to $HOME.
    statRemotePath: (
      id: string,
      path: string,
    ): Promise<{
      kind: 'dir' | 'file' | 'missing';
      resolvedPath: string;
    }> => ipcRenderer.invoke('maker:remote-ssh:stat-remote-path', { id, path }),

    mkdirPRemote: (
      id: string,
      path: string,
    ): Promise<{
      resolvedPath: string;
    }> => ipcRenderer.invoke('maker:remote-ssh:mkdir-p-remote', { id, path }),

    // ── Phase D: autoConnect 偏好 + 远端目录浏览 ──────────────────────────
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

    // cc-mgr 升级 banner 三连。force-upgrade 会 kill 该 host 上 daemon 跑 re-install,
    // 中断所有 alive cc session;listPending 给 renderer 挂载时同步 snapshot;
    // dismiss 关 banner (本 desktop 不再提示该 host)。
    // sessionId 是触发 upgrade 的 banner-clicker session — main 端只 soft-close
    // 它一个 (有 UpgradeBanner retry snapshot), 其它同 host session 不动避免
    // in-flight turn 静默丢。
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

    // ── Codex auth sync (Phase B+) ────────────────────────────────────────
    // Two-step UX: check first (so renderer can build the right confirm
    // dialog), then sync explicitly after user confirmation. The renderer
    // is the trust boundary — sync handler does NOT itself prompt.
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
      // daemonRestart: auth.json 推送成功后, 杀旧 daemon 让其用新 auth 起的步骤。
      // ok=true: 杀掉了 (或本来就没 daemon, 也算成功); UI 可以显 "已同步, 点 Retry"。
      // ok=false reason='pkill_failed': pkill rc>1 或 pkill 不可用 (eg. minimal
      //   Alpine 容器), auth 文件已落盘但 daemon 还在用旧的 in-memory auth, UI 应该
      //   显软提示 "需要 reconnect 后才能用新 auth" 而不是误导的 "已同步"。
      daemonRestart: { ok: true } | { ok: false; reason: 'pkill_failed'; detail?: string };
    }> => ipcRenderer.invoke('maker:remote-ssh:sync-codex-auth', { id }),

    // ── SSH key setup wizard (Phase B++) ──────────────────────────────────
    // Read-only enumeration + opt-in mutating `generateKey`. Private key
    // contents are never returned over this bridge — pubkey only.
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
    /**
     * Inline variant — caller passes user/hostname/port directly instead of a
     * pool host id. Used by the in-form key-picker dialog where the host
     * may not be saved (or even exist) yet.
     */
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
  }): Promise<unknown> => ipcRenderer.invoke('worktree:create', req),
  worktreeDetectCwd: (req: { cwd: string }): Promise<unknown> =>
    ipcRenderer.invoke('worktree:detect-cwd', req),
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
  worktreeCleanupCandidates: (req: import('../shared/worktreeWorkspaceClutter').WorktreeCleanupCandidatesRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeCleanupCandidatesResponse> => ipcRenderer.invoke('worktree:cleanup-candidates', req),
  worktreeCleanupIdle: (req: import('../shared/worktreeWorkspaceClutter').WorktreeDirectCleanupRequest): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeDirectCleanupResult> => ipcRenderer.invoke('worktree:cleanup-idle', req),
  worktreeGetAutoCleanupPolicy: (): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeAutoCleanupPolicy> => ipcRenderer.invoke('worktree:get-auto-cleanup-policy'),
  worktreeSetAutoCleanupPolicy: (patch: import('../shared/worktreeWorkspaceClutter').WorktreeAutoCleanupPolicyPatch): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeAutoCleanupPolicy> => ipcRenderer.invoke('worktree:set-auto-cleanup-policy', patch),
  worktreeStorageOverview: (): Promise<import('../shared/worktreeWorkspaceClutter').WorktreeStorageOverviewResponse> => ipcRenderer.invoke('worktree:storage-overview'),
  worktreeListBranches: (req: { baseRepo: string }): Promise<unknown> =>
    ipcRenderer.invoke('worktree:list-branches', req),
  // P1: 删除/归档确认预检(有无 worktree、是否有未提交更改/进行中 Git 操作/超时)
  worktreeRemovalPreview: (sessionId: string): Promise<import('../shared/worktreeRecycle').WorktreeRemovalPreview> =>
    ipcRenderer.invoke('worktree:removal-preview', sessionId),
  // P1: worktree 被回收后的可恢复状态 + 一键恢复(分支重建 + 快照 apply)
  worktreeRestoreStatus: (sessionId: string): Promise<unknown> =>
    ipcRenderer.invoke('worktree:restore-status', sessionId),
  worktreeRestoreForSession: (
    sessionId: string,
  ): Promise<{ ok: boolean; snapshotApplied?: boolean; message?: string }> =>
    ipcRenderer.invoke('worktree:restore-for-session', sessionId),
  /** worktree 回收完成后，按实际受影响的 sessionId 增量更新 renderer 缓存。 */
  onWorktreeChanged: fanOutWorktreeChanged,
  /** 后台异步 worktree 创建态查询、重试与实时推送（send_to_session use_worktree）。 */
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

  // ── Slack Hook(公司中心 slack-hook-server 接入, 单内置连接) ─────────────
  // 通道名与 shared/hookControlIpc.ts 保持一致(preload 因 vite chunking 不
  // import main/shared, 字面量对齐)。鉴权走登录 JWT, 无密钥面。
  hookControl: {
    get: (): Promise<{ hook: unknown }> => ipcRenderer.invoke('maker:hook-control:get'),
    // 开关只管连接/断开; 绑定阶段 4 起走 SIWS OIDC(bindStart 单独触发)
    setEnabled: (enabled: boolean): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-enabled', { enabled }),
    setLifecycleAnnouncement: (enabled: boolean): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-lifecycle-announcement', { enabled }),
    setProviderEnabled: (
      provider: 'telegram' | 'x' | 'feishu' | 'discord',
      enabled: boolean,
    ): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-provider-enabled', { provider, enabled }),
    addProject: (directory: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:add-project', { directory }),
    setXCompanion: (botId: string | null, expectedBotId: string | null): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-x-companion', { botId, expectedBotId }),
    setProviderCompanion: (
      provider: 'slack' | 'telegram' | 'feishu' | 'discord' | 'x',
      botId: string | null,
      expectedBotId: string | null,
    ): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-provider-companion', { provider, botId, expectedBotId }),
    setProviderDefaultWorkspace: (
      provider: 'telegram' | 'x' | 'feishu' | 'discord',
      alias: string | null,
    ): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:set-provider-default-workspace', { provider, alias }),
    // SIWS OIDC 绑定: 无参数; main 发 bind.start, server 回 pending + 授权链接
    bindStart: (): Promise<{ ok: true }> => ipcRenderer.invoke('maker:hook-control:bind-start', {}),
    bindRevoke: (): Promise<{ ok: true }> => ipcRenderer.invoke('maker:hook-control:bind-revoke'),
    // (multi-team)多 workspace 绑定动作: 添加 / 重绑指定 team / 解绑指定 team /
    // 取消在途授权 —— server 宣告 multi-team 能力后才可用(renderer 按快照隐藏入口)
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
    providerBindStart: (provider: 'telegram' | 'x' | 'feishu' | 'discord', scopeId?: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:provider-bind-start', { provider, ...(scopeId ? { scopeId } : {}) }),
    providerBindCancel: (provider: 'telegram' | 'x' | 'feishu' | 'discord'): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:provider-bind-cancel', { provider }),
    providerBindSelect: (provider: 'telegram' | 'x' | 'feishu' | 'discord', bindingId?: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:provider-bind-select', { provider, ...(bindingId === undefined ? {} : { bindingId }) }),
    providerBindRevoke: (provider: 'telegram' | 'x' | 'feishu' | 'discord', bindingId?: string): Promise<{ hook: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:provider-bind-revoke', { provider, ...(bindingId === undefined ? {} : { bindingId }) }),
    openProviderAction: (
      provider: 'telegram' | 'x' | 'feishu' | 'discord',
      action: 'connect' | 'provider' | 'add-to-group',
      scopeId?: string,
    ): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:hook-control:provider-open-action', { provider, action, ...(scopeId ? { scopeId } : {}) }),
    // 所有官方机器人共用的项目偏好(本机正本)
    getSharedProjectPrefs: (): Promise<{ prefs: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:shared-prefs-get'),
    setSharedProjectPrefs: (
      workspace: string,
      patch: Record<string, string | null>,
    ): Promise<{ prefs: unknown }> =>
      ipcRenderer.invoke('maker:hook-control:shared-prefs-set', { workspace, patch }),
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
    // 工作目录模型来源偏好(纯本地, 不经 WS; providerId=null 清除条目)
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

  // ── session-git-pr-context: 会话分支感知 + PR 关联状态 ──
  gitContext: {
    checkCindyStar: (): Promise<boolean | null> => ipcRenderer.invoke('git-context:github-star:check'),
    starCindy: (): Promise<boolean | null> => ipcRenderer.invoke('git-context:github-star:add'),
    readGithub: (method: import('@cindy/maker-shared').GithubReadMethod, args: unknown): Promise<unknown> =>
      ipcRenderer.invoke('git-context:github-read', { method, args }),
    /** 自动化「指定 PR 或 Issue」：识别编号是 PR 还是 Issue。 */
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
    /** main 请本窗口打开 GitHub 登录框(任务里请求连接 GitHub 插件、本机未登录时)。 */
    onGithubSetupOpen: fanOutGithubSetupOpen,
    /** 读 workdir 当前分支(非 git 目录返回 head=null)。 */
    get: (workdir: string): Promise<unknown> => ipcRenderer.invoke('git-context:get', workdir),
    /** 按 session 解析「对话真实工作目录」+ HEAD + 来源(含 SSH 远端)。 */
    getForSession: (input: {
      sessionId: string;
      workingDir: string | null;
      worktreePath: string | null;
      remoteHostId?: string | null;
    }): Promise<unknown> => ipcRenderer.invoke('git-context:get-for-session', input),
    getForSshDraft: (input: { remoteHostId: string; workingDir: string }): Promise<unknown> =>
      ipcRenderer.invoke('git-context:get-for-ssh-draft', input),
    /** 本机:任务遥测里仍活着的 linked worktree。远程/未找到返回 null。 */
    findLinkedWorktree: (input: { sessionId: string }): Promise<unknown> =>
      ipcRenderer.invoke('git-context:find-linked-worktree', input),
    /** 开始监听该 workdir 的 HEAD 变化(refcount;变化经 onChanged 推送)。 */
    watch: (workdir: string): Promise<void> => ipcRenderer.invoke('git-context:watch', workdir),
    unwatch: (workdir: string): Promise<void> => ipcRenderer.invoke('git-context:unwatch', workdir),
    /** 某任务可见的 PR 关联，固定与手动优先顺序在前。 */
    listPrRefs: (sessionId: string): Promise<unknown> =>
      ipcRenderer.invoke('git-context:pr-refs:list', sessionId),
    managePrRefs: (input: unknown): Promise<unknown> =>
      ipcRenderer.invoke('git-context:pr-refs:manage', input),
    /** 全部会话的 PR 引用(sidebar hover tips 启动期建缓存用)。 */
    listAllPrRefs: (): Promise<unknown> => ipcRenderer.invoke('git-context:pr-refs:list-all'),
    /** 批量查 PR 实时状态(main 侧 60s TTL 缓存;未配 PAT 返回 no-token)。 */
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
    /** 订阅 HEAD 分支变化。payload: { workdir, head }。 */
    onChanged: fanOutGitContextChanged,
    /** 订阅 PR 引用变化。payload: { sessionId }。 */
    onPrRefsChanged: fanOutGitContextPrRefsChanged,
    /** 订阅主进程观察到的 PR 状态变化（已去 metadata，仅本机窗口）。 */
    onPrStatusChanged: fanOutGitContextPrStatusChanged,
  },

  gitReview: {
    get: (params: { sessionId: string; ignoreWhitespace?: boolean }): Promise<ReviewData> =>
      ipcRenderer.invoke('git-review:get', params),
    summary: (params: { sessionId: string }): Promise<ReviewDirtySummary> =>
      ipcRenderer.invoke('git-review:summary', params),
    commits: (params: {
      sessionId: string;
      baseRef?: string | null;
    }): Promise<ReviewCommitListData> => ipcRenderer.invoke('git-review:commits', params),
    commitDiff: (params: {
      sessionId: string;
      oid: string;
      ignoreWhitespace?: boolean;
    }): Promise<ReviewCommitDiffData> => ipcRenderer.invoke('git-review:commit-diff', params),
    branchDiff: (params: {
      sessionId: string;
      baseRef?: string | null;
      ignoreWhitespace?: boolean;
    }): Promise<ReviewBranchDiffData> => ipcRenderer.invoke('git-review:branch-diff', params),
    fileDiff: (
      params: { sessionId: string } & ReviewFileDiffRequest,
    ): Promise<ReviewFileDiffData> => ipcRenderer.invoke('git-review:file-diff', params),
    imagePreview: (params: {
      sessionId: string;
      diff: FileDiff;
      commitOid?: string | null;
      branchBaseRef?: string | null;
    }): Promise<ReviewImagePreviewData> => ipcRenderer.invoke('git-review:image-preview', params),
    markdownPreview: (params: {
      sessionId: string;
      diff: FileDiff;
      commitOid?: string | null;
      branchBaseRef?: string | null;
    }): Promise<ReviewMarkdownPreviewData> =>
      ipcRenderer.invoke('git-review:markdown-preview', params),
    openFile: (params: { sessionId: string; path: string }): Promise<void> =>
      ipcRenderer.invoke('git-review:open-file', params),
    stageFile: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
    }): Promise<ReviewStageOperationResult> => ipcRenderer.invoke('git-review:stage-file', params),
    unstageFile: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
    }): Promise<ReviewStageOperationResult> =>
      ipcRenderer.invoke('git-review:unstage-file', params),
    discardFile: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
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
    }): Promise<ReviewStageOperationResult> => ipcRenderer.invoke('git-review:stage-all', params),
    unstageAll: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
    }): Promise<ReviewStageOperationResult> => ipcRenderer.invoke('git-review:unstage-all', params),
    discardAll: (params: {
      sessionId: string;
      targets: ReviewFileTarget[];
    }): Promise<ReviewStageOperationResult> => ipcRenderer.invoke('git-review:discard-all', params),
    commit: (params: ReviewCommitRequest): Promise<ReviewCommitResult> =>
      ipcRenderer.invoke('git-review:commit', params),
    push: (params: {
      sessionId: string;
      confirmForce?: ReviewPushConfirmForce;
      syncBeforePush?: boolean;
    }): Promise<ReviewPushResult> => ipcRenderer.invoke('git-review:push', params),
  },

  // 「允许我的其他设备 SSH 到这台电脑」(shared/sshAccess.ts):one request channel, validated and sender-checked in main.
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

  // The hosts this computer keeps for the person's other devices (SSH access controller, shared/sshAccess.ts).
  sshDeviceHosts: {
    read: () => ipcRenderer.invoke('ssh-device-hosts:request', { operation: 'read' }),
    restore: (deviceId: string) => ipcRenderer.invoke('ssh-device-hosts:request', { operation: 'restore', deviceId }),
    onChanged: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on('ssh-device-hosts:changed', listener);
      return () => ipcRenderer.removeListener('ssh-device-hosts:changed', listener);
    },
  } satisfies import('../shared/sshAccess').SshDeviceHostsApi,

  // Sidebar identity state is owner-scoped in main and every mutation/push is generation-fenced.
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

  // ── session 级"终身累计 cost"变化 (per-session, 不是 today-aggregate) ──
  // 今日累计 (Claude USD + Codex token) 已搬到 electronAPI.maker.usage.* (取代老
  // getTodaySpend / onUsageTodaySpendChanged + electronAPI.codex.usage.*)。
  /** 订阅 session 级"终身累计 cost"变化。payload: { sessionId, totalCostUsd }。 */
  onUsageSessionSpendChanged: fanOutUsageSessionSpendChanged,
  /** 订阅 session 级"终身累计 token"变化。payload: { sessionId, totalTokens }。 */
  onUsageSessionTokensChanged: fanOutUsageSessionTokensChanged,
  /** 订阅单条消息的 per-turn 成本推送（含原始分段与展示用用户轮累计）。 */
  onUsageMessageTurnCost: fanOutUsageMessageTurnCost,
  /** 订阅单条消息的模型降级标记推送。payload: { sessionId, clientId, modelMismatch }。 */
  onUsageMessageModelMismatch: fanOutUsageMessageModelMismatch,

  // ── 首登轻量数据迁移(mToc):老 userData → Cindy 的一次性复制迁移 ──
  // main 在 ensureReady 前推送弹窗阶段;renderer 全局弹窗组件消费。
  legacyMigration: {
    /** 订阅迁移弹窗阶段推送。payload: { phase, stage? } */
    onState: fanOutLegacyMigrationState,
    /** 组件挂载时补拉当前阶段(避免 main 先推送、renderer 后订阅丢事件)。 */
    getState: (): Promise<{
      phase: 'confirm' | 'running' | 'done' | 'failed' | null;
      stage?: 'db' | 'media' | 'dialogues' | 'browser' | null;
    }> => ipcRenderer.invoke('legacy-migration:get-state'),
    /** 用户点「确定」(confirm 态放行迁移)或「继续」(failed 态清态关窗)。 */
    confirm: (): Promise<void> => ipcRenderer.invoke('legacy-migration:confirm'),
  },

  // ── chat-data-localization (M-FE2)：本地 SQLite IPC 桥接 ──
  // 所有 db 操作 main 独占；renderer 仅通过这里间接访问。
  localDb: {
    onRuntimeCorruption: (callback: (stamp: import('../shared/dataOwnerPush').DataOwnerPushStamp) => void) =>
      fanOutLocalDbRuntimeCorruption((data) => {
        if (isDataOwnerPushStamp(data)) callback(data);
      }),
    ensureReady: (
      userId: string,
      recovery?: import('../shared/dataOwnerPush').DataOwnerPushStamp,
    ): Promise<{ ready: true } | { ready: false; error: { code: string; message: string } }> =>
      ipcRenderer.invoke('local-db:ensure-ready', userId, recovery),
    databaseSizeWarning: {
      // Settings and the startup capacity snapshot are local to this device's
      // shared Electron userData profile; they are not synced across devices
      // or persisted in the cloud account.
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
      getStartupProgress: (): Promise<
        import('../shared/localDbMigration').DbMigrationStartupProgress | null
      > => ipcRenderer.invoke('local-db:migration:startup-progress'),
      onStartupProgress: (
        callback: (
          progress: import('../shared/localDbMigration').DbMigrationStartupProgress | null,
        ) => void,
      ): (() => void) =>
        fanOutDbMigrationStartupProgress((progress) => {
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
      touchUserSend: (id: string, atMs?: number): Promise<void> =>
        ipcRenderer.invoke('local-db:sessions:touchUserSend', id, atMs),
      setPinnedCardSummaries: (enabled: boolean): Promise<void> =>
        ipcRenderer.invoke('local-db:sessions:set-pinned-card-summaries', enabled),
      /** interrupted-turn-resume:「疑似中断」(startedAt > endedAt)的 active 会话 id。 */
      interruptedPending: (): Promise<string[]> =>
        ipcRenderer.invoke('local-db:sessions:interrupted-pending'),
      /** 启动「继续上次中断的任务」弹窗:中断会话 + 中断时间 + 中断前正在做的事。 */
      interruptedResumeCandidates: (): Promise<
        { sessionId: string; interruptedAt: number; activity: string | null }[]
      > => ipcRenderer.invoke('local-db:sessions:interrupted-resume-candidates'),
      /** 启动期无人值守中断任务自动恢复摘要，供轻量提示消费。 */
      startupAutoResumeSummary: (): Promise<{
        mode: 'resumed' | 'waiting-network' | 'disabled' | 'none';
        count: number;
      }> => ipcRenderer.invoke('local-db:sessions:startup-auto-resume-summary'),
      /** 红点派生的周期性重算源:尾部停在未 dismissed 错误行的 active 会话 id。
       *  与 interruptedPending 分开消费——后者只在启动首拉一次(它对正在跑的 turn
       *  天然成立,周期性重跑会把运行中的会话误判为中断)。 */
      errorTailPending: (): Promise<string[]> =>
        ipcRenderer.invoke('local-db:sessions:error-tail-pending'),
      /** 批量处置未处理告警(「全部标为已读」):等价于逐个在横幅上点「忽略」。
       *  failed 是**未处置成功**的会话 id —— 调用方只对成功的清红点。 */
      dismissPendingAlerts: (
        sessionIds: string[],
      ): Promise<{ dismissed: number; processed: string[]; failed: string[] }> =>
        ipcRenderer.invoke('local-db:sessions:dismiss-pending-alerts', sessionIds),
      /** interrupted-turn-resume:用户对中断提示点「忽略」,写一次正常收尾时刻。 */
      ackInterrupted: (id: string): Promise<void> =>
        ipcRenderer.invoke('local-db:sessions:ack-interrupted', id),
      // Stage 2 C2: fork 已迁到 electronAPI.maker.fork (走 maker:fork IPC)。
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
        restart: (botId: string): Promise<{ relaunching: boolean }> =>
          ipcRenderer.invoke('local-db:bots:workspace-migration:restart', botId),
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
      chooseAvatar: (body: { botId: string; avatarImageBase64?: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:bots:choose-avatar', body),
      searchHistory: (body: unknown): Promise<unknown> =>
        ipcRenderer.invoke('local-db:bots:search-history', body),
      create: (body: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:bots:create', body),
      update: (body: unknown): Promise<unknown> => ipcRenderer.invoke('local-db:bots:update', body),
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
      listSkills: (botId: string): Promise<import('../shared/botSkill').BotSkillSummary[]> =>
        ipcRenderer.invoke('local-db:bots:skills:list', botId),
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
      /** 列出"最近工作目录"按 lastUsedAt desc;sessions 归档/删除不影响本表。 */
      list: (): Promise<unknown> => ipcRenderer.invoke('local-db:recent-workdirs:list'),
      /** 从最近列表移除一条(列表卫生,不动 sessions / 磁盘;再次使用会重新入列)。 */
      remove: (input: { path: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:recent-workdirs:remove', input),
      /** Broadcast: 目录移除或活动时间刷新后通知,renderer 据此重拉列表。 */
      onChanged: createIpcFanOut('local-db:recent-workdirs:changed'),
    },
    rightSidebarTabs: {
      /** 按 sessionId 拉 tab 列表 + activeTabId。 */
      list: (input: { sessionId: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:list', input),
      /** Atomically creates or returns one canonical tab for a singleton kind. */
      ensureSingleton: (input: {
        sessionId: string;
        kind: string;
        state?: unknown;
      }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:ensure-singleton', input),
      /** 新增 / 更新单个 tab(state JSON / position / kind)。state 缺省 → '{}'。 */
      upsert: (input: {
        id: string;
        sessionId: string;
        kind: string;
        position: number;
        state?: unknown;
      }): Promise<unknown> => ipcRenderer.invoke('local-db:right-sidebar-tabs:upsert', input),
      /** 删除单个 tab(不删 active flag,setActive 负责切换激活态)。 */
      close: (input: { id: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:close', input),
      /** 切换激活 tab;id=null 表示清空激活(关闭最后一个 tab 时使用)。 */
      setActive: (input: { sessionId: string; id: string | null }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:setActive', input),
      /** 一次性重写 session 内 tab position(orderedIds 数组下标 = 新 position)。 */
      reorder: (input: { sessionId: string; orderedIds: string[] }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:right-sidebar-tabs:reorder', input),
      /** 其它 renderer(弹出的单页签窗口)改动了某会话的页签持久化数据。 */
      onChanged: (cb: (payload: { sessionId: string }) => void): (() => void) =>
        fanOutRightSidebarTabsChanged((data) => cb(data as { sessionId: string })),
    },
    subagentRuns: {
      /** Durable Cindy-owned Subagent records for one parent task. */
      list: (input: { sessionId: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:subagent-runs:list', input),
      /** Activity and returned result for one durable Subagent record. */
      detail: (
        input: import('@cindy/maker-shared/subagent-workspace').SubagentRunDetailRequest,
      ): Promise<unknown> => ipcRenderer.invoke('local-db:subagent-runs:detail', input),
      /** Lazy bounded pages of one durable child transcript. */
      transcript: (
        input: import('@cindy/maker-shared/subagent-workspace').SubagentTranscriptPageRequest,
      ): Promise<unknown> => ipcRenderer.invoke('local-db:subagent-runs:transcript', input),
      /** Small invalidation push; consumers re-read through list/detail. */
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
      onProgress: (cb: (view: unknown) => void) => fanOutSessionImportProgress(cb as IpcCallback),
    },
    sessionShare: {
      /** 导出会话为 .cshare(main 弹保存对话框;password 可选,不落日志)。 */
      export: (request: {
        sessionId: string;
        password?: string;
        excludeMedia?: boolean;
      }): Promise<unknown> => ipcRenderer.invoke('local-db:session-share:export', request),
      /** 导入第一段:filePath 缺省时 main 弹打开对话框;拖入路径直接传。 */
      inspect: (request?: { filePath?: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-share:inspect', request ?? {}),
      unlock: (request: { draftId: string; password: string }): Promise<unknown> =>
        ipcRenderer.invoke('local-db:session-share:unlock', request),
      /**
       * commit:draftPrefs = 导入端 New Maker 草稿默认值(导入语义 = 用草稿新建会话,agent 跟随分享包);
       * overwrite = 冲突弹窗确认后覆盖导入(软删同 resume id 的旧会话,替换而非叠加);
       * useWorktree = 在 worktree 中创建(仅 project 会话,main 编排建 worktree 后 workingDir 指向它)。
       */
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
      /** 窗口级拖拽路由:判定本地路径是分享文件(.cshare / 旧 .xdtshare)/ 目录 / 其它。 */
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
      setCollaborationSetting: (key: string, value: number): Promise<unknown> =>
        ipcRenderer.invoke('maker:collaboration-settings:set', { key, value }),
      resetCollaborationSettings: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:collaboration-settings:reset'),
    },
    messages: {
      historyView: (
        sessionId: string,
        opts?: { before?: string | null; lazyDetails?: boolean },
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
      /** error-tail-banner:忽略错误行(main 侧 merge dismissed:true,保留原字段)。 */
      dismissError: (sessionId: string, clientId: string): Promise<unknown> =>
        ipcRenderer.invoke('local-db:messages:dismiss-error', sessionId, clientId),
      /** Broadcast: main 端创建消息后通知 (e.g. feishu /ctr 接管路径写库时)。
       *  renderer 用这个触发 makerChatStore push 到 in-memory state。 */
      onCreated: createIpcFanOut('local-db:messages:created'),
      /** Broadcast:一条 user / assistant 消息内容已从本地会话删除。 */
      onDeleted: createIpcFanOut('local-db:messages:deleted'),
      /** Broadcast: terminal error 行落库后,renderer 把该会话 historyLoaded 置 false,
       *  下次打开时 ensureInitialMessages 从 DB 重拉,error 卡正常浮现。 */
      onErrorPersisted: createIpcFanOut('local-db:session:error-persisted'),
    },
    sessionsPush: {
      /** Broadcast: main 端创建 session 后通知 (e.g. feishu /ctr New 接管时
       *  maker.createSession 创建)。renderer 用这个触发 sidebar 重拉。 */
      onCreated: createIpcFanOut('local-db:sessions:created'),
      /** Broadcast: main 端更新 session 字段后通知 (e.g. feishu /ctr New 自动命名)。 */
      onPatched: createIpcFanOut('local-db:sessions:patched'),
    },
    // V0.4：corruption 恢复后一次性 toast 事件
    onCorruptionRestored: fanOutCorruptionRestored,
    // #37: release 端检测到 schema drift 时的一次性 toast 事件
    onSchemaDriftWarning: fanOutSchemaDriftWarning,
  },

  // ── RSB browser bridge (Phase 2) ─────────────────────────────────────────
  /**
   * Renderer ↔ main 桥,把 RSB `<webview>` 注册到 main 端 TabRegistry,Phase 3
   * 自动化 backend 据此取 webContents。channel 不归 localDb 管(运行时状态,不是
   * 持久化),所以跟 localDb 平级放在 electronAPI 顶层。
   *  - report:webview attach 后(`dom-ready`)上报 webContentsId
   *  - release:pool 释放 tab 时清理 main 端注册
   *  - snapshot:RSB mount 时重新校对全部 entry,清除 HMR / crash 残留
   *  - onPin / onUnpin:main → renderer 推 automation pin 状态
   */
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
    /** 工具栏截图按钮:main 端 capturePage 后写入系统剪贴板。 */
    captureScreenshot: (input: { tabId: string }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:capture-screenshot', input),
    /** 页面评论:main 端 capturePage 后把 PNG 字节返回(不写剪贴板)。 */
    captureScreenshotData: (input: { tabId: string }): Promise<{ ok: true; data: Uint8Array }> =>
      ipcRenderer.invoke('rsb-browser-bridge:capture-screenshot-data', input),
    onPin: (cb: (payload: { tabId: string }) => void) =>
      fanOutRsbBrowserBridgePin(cb as IpcCallback),
    onUnpin: (cb: (payload: { tabId: string }) => void) =>
      fanOutRsbBrowserBridgeUnpin(cb as IpcCallback),
    /** main → renderer "do this tab op against the RSB store" — Phase 3 backend. */
    onTabOpRequest: (cb: (req: unknown) => void) =>
      fanOutRsbBrowserBridgeTabOpRequest(cb as IpcCallback),
    /** renderer → main "here's the result of that tab-op-request". */
    tabOpResult: (result: unknown): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:tab-op-result', result),
    /** Push renderer's currently-focused RSB sessionId to main (Phase 5). */
    setActiveSession: (input: { sessionId: string | null }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:set-active-session', input),
    /** 资源看门狗:上报本 renderer 当前展示的浏览器 tab(null = 无)。 */
    setForeground: (input: { tabId: string | null }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:set-foreground', input),
    /** 用户主动强杀 guest 进程(unresponsive banner / cpu 提示条的「强制终止」);
     *  webContentsId 供 registry 未命中(attach 后、首个 dom-ready 前)兜底。 */
    forceKill: (input: { tabId: string; webContentsId?: number }): Promise<unknown> =>
      ipcRenderer.invoke('rsb-browser-bridge:force-kill', input),
    /** main → renderer 资源看门狗事件(evict-request / kill-notice / cpu-alert)。 */
    onResourceEvent: (cb: (event: unknown) => void) =>
      fanOutRsbBrowserBridgeResourceEvent(cb as IpcCallback),
  },

  // ── 本机常驻清单(host-daemons)─────────────────────────────────────────
  /**
   * 清单只有一个来源 —— 一轮更新:面板可见时订阅,main 按自己的节奏一轮轮做,每轮经
   * onChanged 推来清单;打开面板、点刷新、操作之后用 refresh 请求一轮,回执就是清单。
   * stop/remove 由 main 重新扫描并复核归属,renderer 传来的 id 只是候选。
   */
  hostDaemons: {
    refresh: (): Promise<HostDaemonsUpdate> => ipcRenderer.invoke(HOST_DAEMONS_REFRESH_CHANNEL),
    stop: (request: HostDaemonActionRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke(HOST_DAEMONS_STOP_CHANNEL, request),
    run: (request: HostDaemonActionRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke(HOST_DAEMONS_RUN_CHANNEL, request),
    remove: (request: HostDaemonActionRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke(HOST_DAEMONS_DELETE_CHANNEL, request),
    subscribe: (): Promise<HostDaemonsUpdate> => ipcRenderer.invoke(HOST_DAEMONS_SUBSCRIBE_CHANNEL),
    unsubscribe: (): Promise<void> => ipcRenderer.invoke(HOST_DAEMONS_UNSUBSCRIBE_CHANNEL),
    onChanged: (cb: (update: HostDaemonsUpdate) => void): (() => void) =>
      fanOutHostDaemonsChanged(cb as IpcCallback),
  },

  // ── 资源用量面板(process-monitor)────────────────────────────────────────
  /**
   * 订阅期间 main 才采样(面板关闭零开销);onSample 回调只收业务 payload。
   * terminate 只对本产品 spawn 的 agent 根进程有效,归属由 main 重新校验。
   */
  processMonitor: {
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
      /** One-shot restoration after the native view has been shown. */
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

  // ── Browser backend toggle (Phase 5) ─────────────────────────────────────
  /**
   * Settings UI driver — switches the MCP `browser` tool between external
   * Chrome (vendored) and the RSB sidebar `<webview>` (Phase 3 backend).
   */
  browserBackend: {
    /** Read current active kind + system default + override flag. */
    getState: (): Promise<{
      active: 'external' | 'rsb-webview' | 'user-browser';
      systemDefault: 'external' | 'rsb-webview' | 'user-browser';
      isOverride: boolean;
      useRealProfile: boolean;
    }> => ipcRenderer.invoke('browser-backend:get-state'),
    /** Swap the active backend AND persist as user override. */
    setKind: (kind: 'external' | 'rsb-webview' | 'user-browser'): Promise<unknown> =>
      ipcRenderer.invoke('browser-backend:set-kind', { kind }),
    /** Clear user override → follow current system default. */
    reset: (): Promise<unknown> => ipcRenderer.invoke('browser-backend:reset'),
    /** Probe the active backend; main performs one automatic embedded recovery. */
    getHealth: (): Promise<BrowserBackendHealth> =>
      ipcRenderer.invoke('browser-backend:get-health'),
    /** Force a fresh embedded backend instance and verify the new connection. */
    recover: (): Promise<BrowserBackendRecoveryResult> =>
      ipcRenderer.invoke('browser-backend:recover'),
    /** Consent to copy system Chrome/Edge/Brave logins into the agent browser. */
    setUseRealProfile: (enabled: boolean): Promise<unknown> =>
      ipcRenderer.invoke('browser-backend:set-use-real-profile', { enabled }),
    /** Open-only FDA probe. Returns `{ readable }` — never paths or cookie bytes. */
    probeSourceRead: (): Promise<{ readable: boolean }> =>
      ipcRenderer.invoke('browser-backend:probe-source-read'),
    /** Open the official Cindy extension's store page in the user's own browser. */
    openExtensionStore: (): Promise<
      import('../shared/browserBackend').BrowserExtensionStoreOpenResult
    > => ipcRenderer.invoke('browser-backend:open-extension-store'),
  },

  // electronAPI.codex.* 已退役 —— auth / agent status / usage 全部走 electronAPI.maker.*(agentKind),
  // 详见下方 maker 块的 auth / agent / usage 三个子对象。

  // ─── Maker Core IPC ─────────────────────────────────────────────────────
  // renderer 通过统一 maker API 按 agentKind 调用 Claude Code / Codex / Pi。
  maker: {
    listAvailableAgents: (): Promise<Array<'claude-code' | 'codex' | 'pi'>> =>
      ipcRenderer.invoke('maker:list-available-agents'),
    listPluginEngines: (): Promise<import('../shared/pluginEngines.js').PluginEngineView[]> =>
      ipcRenderer.invoke('maker:list-plugin-engines'),
    /** Private account snapshot for one approved engine on this computer. */
    getPluginEngineUsage: (key: string, task?: import('../shared/pluginEngines.js').PluginEngineUsageTask): Promise<import('@cindy/plugin-protocol').GhostHarnessUsage | null> =>
      task ? ipcRenderer.invoke('maker:get-plugin-engine-usage', key, task) : ipcRenderer.invoke('maker:get-plugin-engine-usage', key),
    /** Asks engine plugins to republish their models (cooldown in main); results arrive as a change push. */
    refreshPluginEngines: (targetGhostId?: string): Promise<void> => ipcRenderer.invoke('maker:refresh-plugin-engines', targetGhostId),
    /** Opens or closes one engine of this computer for the owner's other computers. */
    setPluginEngineRemoteUse: (key: string, enabled: boolean): Promise<{ supported: boolean; enabled: boolean }> =>
      ipcRenderer.invoke('maker:set-plugin-engine-remote-use', { key, enabled }),
    /** Renames, hides or turns off one engine of this computer, or turns some of its models off. */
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
      refreshProfile: (): ReturnType<import('../shared/botGroupChat').ChatServerApi['refreshProfile']> =>
        ipcRenderer.invoke('maker:chat-server:refreshProfile'),
      status: (): ReturnType<import('../shared/botGroupChat').ChatServerApi['status']> =>
        ipcRenderer.invoke('maker:chat-server:status'),
      thread: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['thread']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['thread']> =>
        ipcRenderer.invoke('maker:chat-server:thread', input),
      listThreads: (input: Parameters<NonNullable<import('../shared/botGroupChat').ChatServerApi['listThreads']>>[0]): ReturnType<NonNullable<import('../shared/botGroupChat').ChatServerApi['listThreads']>> =>
        ipcRenderer.invoke('maker:chat-server:listThreads', input),
      followThread: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['followThread']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['followThread']> =>
        ipcRenderer.invoke('maker:chat-server:followThread', input),
      reply: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['reply']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['reply']> =>
        ipcRenderer.invoke('maker:chat-server:reply', input),
      shareToMain: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['shareToMain']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['shareToMain']> =>
        ipcRenderer.invoke('maker:chat-server:shareToMain', input),
      react: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['react']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['react']> =>
        ipcRenderer.invoke('maker:chat-server:react', input),
      readers: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['readers']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['readers']> =>
        ipcRenderer.invoke('maker:chat-server:readers', input),
      reactors: (input: Parameters<import('../shared/botGroupChat').ChatServerApi['reactors']>[0]): ReturnType<import('../shared/botGroupChat').ChatServerApi['reactors']> =>
        ipcRenderer.invoke('maker:chat-server:reactors', input),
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
      ipcRenderer.invoke('maker:bot-group:send', input, execution),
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
    /** Stops your own work; `all` (owners/admins of server groups) stops everyone's. */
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
    listCindyCopies: (): Promise<import('../shared/companionCloud').CompanionCindyCopy[]> =>
      ipcRenderer.invoke('maker:companion-cloud:cindy-copies'),
    mergeCindy: (keepBotId: string, fromBotIds: string[]): Promise<import('../shared/companionCloud').CompanionMergeResult> =>
      ipcRenderer.invoke('maker:companion-cloud:merge-cindy', keepBotId, fromBotIds),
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

    // workflow 逐 agent 进度树(只读)。读不到 / 解析失败返回 null,由 renderer 回退到
    // workflow 级卡片。数据源是 Claude Code 内部记录文件(见 main workflow-progress/reader)。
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

    // 模型供应商目录（只读）—— 内置目录元数据 + 各供应商实时连接状态。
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
      providerOrder: string[];
      disabledProviders?: Record<string, boolean>;
      hiddenProviders?: Record<string, boolean>;
    }> => ipcRenderer.invoke('maker:provider:list'),
    setProviderRemoteAccess: (input: { providerId: string; enabled: boolean }): Promise<{ ok: true; enabled: boolean }> =>
      ipcRenderer.invoke('maker:provider:remote-access:set', input),
    /** 供应商「运行于」：deviceId、'local'，或 null 回到默认。 */
    setProviderRunLocation: (input: { providerId: string; location: string | null }): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:provider:run-location:set', input),
    /** Refresh one built-in provider through its existing main-process discovery source. */
    refreshBuiltinProviderModels: (
      providerId: import('../shared/providerModelRefresh').BuiltinRefreshableProviderId,
    ): Promise<import('../shared/providerModelRefresh').ProviderModelRefreshResult> =>
      ipcRenderer.invoke('maker:provider:models-refresh', providerId),
    /** Hint Main to silently refresh connected built-in providers when stale. */
    requestProviderModelsAutoRefresh: (
      trigger: import('../shared/providerModelRefresh').ProviderModelAutoRefreshRendererTrigger,
    ): Promise<import('../shared/providerModelRefresh').ProviderModelAutoRefreshResult> =>
      ipcRenderer.invoke('maker:provider:models-auto-refresh', trigger),

    // 自定义供应商配置 CRUD（配置与 runtime 密钥均由 main 原子排队）。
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
    /** 自定义供应商创建模板（目录 presets 段，纯 UI 模板数据）。 */
    listProviderPresets: (): Promise<{
      presets: import('@cindy/model-providers').ProviderPreset[];
      modelRegistry?: import('@cindy/model-providers').ModelRegistry;
    }> => ipcRenderer.invoke('maker:provider:presets'),
    /**
     * 供应商「测试连接」—— 与真实会话同路由口径的最小探测请求。
     * saved: 已保存供应商（key main 侧从 safeStorage 读）；adhoc: 表单未保存值（key 仅内存透传）。
     */
    testProviderConnection: (
      input: import('../shared/providerConnectionTest').ProviderConnectionTestRequest,
    ): Promise<import('../shared/providerConnectionTest').ProviderConnectionTestResult> =>
      ipcRenderer.invoke('maker:provider:test-connection', input),
    /**
     * 供应商账户余额查询（API Key 计费连接的余额卡）。查询型结构化结果：
     * ready 带 snapshot；unsupported / unavailable(error) 不拖拽 UI，快照不含密钥材料。
     */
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
    /**
     * 供应商「获取模型列表」—— 用表单值 GET 该供应商的列模型端点（key 仅内存透传）。
     * 结构化结果：ok=true 带 models；失败 code 走 providerError.* i18n。
     */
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
      /**
       * 编辑已存供应商且端点未改动时传入:main 侧按 (id, agent) 并入 main-only 密文鉴权头
       * (renderer 不回读明文头);renderer 显式头优先。端点一改就不传,避免凭证外泄给新主机。
       */
      refreshBatch?: string;
      catalogPresetId?: string;
      savedProviderId?: string;
    }): Promise<{
      ok: boolean;
      models?: import('@cindy/model-providers').DiscoveredModel[];
      /** true only when every catalog page was read; absent = unknown. */
      glmFlashProbe?: 'unknown' | 'unavailable';
      complete?: boolean;
      /** Saved-provider fetches only: receipt to pass back as `listingReceipts` when saving. */
      listingReceipt?: string;
      code?: import('../shared/providerErrors').ProviderErrorCode;
      status?: number;
      detail?: string;
    }> => ipcRenderer.invoke('maker:provider:models-fetch', input),
    /**
     * 本机 agent CLI 安装 / 登录态扫描（设置「检测建议」用）。只 stat 不读凭证内容;
     * 失败降级空数组。
     */
    scanLocalCli: (): Promise<{
      detections: import('../shared/localCliDetect').LocalCliDetection[];
    }> => ipcRenderer.invoke('maker:provider:local-cli-scan'),
    /**
     * 立即重新发现动态清单（当前只有 anthropic 订阅）。host 只对暂时性失败做有限次退避
     * 重试、确定性拒绝不重试，所以这是用户在失败态下「立刻再试一次」的入口（同时重开
     * 一轮退避）；失败归因随结果回传，供 UI 渲染分类文案。
     */
    rediscoverModels: (
      providerId: string,
    ): Promise<{
      ok: boolean;
      failure?: import('@cindy/model-providers').ProviderModelDiscoveryFailureView;
    }> => ipcRenderer.invoke('maker:provider:models-rediscover', providerId),
    /** 自定义供应商变更广播订阅（返回 off）。 */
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
    localModelSetInPicker: (
      name: string,
      enabled: boolean,
    ): Promise<{ ok: true; created: boolean }> =>
      ipcRenderer.invoke('maker:local-model:set-in-picker', name, enabled),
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
    /** Answer-component button: run a plugin tool for this task under its permissions. */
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
    // 自定义 MCP 服务器配置 CRUD（可选 bearer token 另走通用 safeStorage IPC，不经这里）。
    listCustomMcpServers: (
      context?: import('../shared/customMcp').CustomMcpListContext,
    ): Promise<import('../shared/customMcp').CustomMcpListResult> =>
      context === undefined
        ? ipcRenderer.invoke('maker:mcp:custom:list')
        : ipcRenderer.invoke('maker:mcp:custom:list', context),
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
    /** token-only 后置刷新：safeStorage write/remove 完成后调用，消除竞态窗口。 */
    refreshCustomMcpCodex: (): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:mcp:custom:refresh'),
    /** 自定义 MCP 变更广播订阅（返回 off）。 */
    onMcpChanged: fanOutMakerMcpChanged,
    /** 自定义供应商上游错误订阅（payload = { agent, providerId, code, retryable, status, detail? }）。 */
    onProviderUpstreamError: fanOutMakerProviderUpstreamError,
    /** Claude Auto classifier 失败后降级到 ask 的会话级通知。 */
    onAutoPermissionFallback: fanOutMakerAutoPermissionFallback,
    /** 会话后台活动只读快照(turn 已结束但 CC 子进程仍在调模型)。 */
    getSessionBackgroundActivity: (sessionId: string): Promise<{ active: boolean }> =>
      ipcRenderer.invoke('maker:session-background-activity', sessionId),
    /** 后台活动活跃会话全量列表(全局 store 挂载时的初始快照,增量走 push 订阅)。 */
    listSessionBackgroundActivity: (): Promise<{ sessionIds: string[] }> =>
      ipcRenderer.invoke('maker:session-background-activity:list'),
    /** 一键停止会话全部任务(含当前 turn 与后台子 agent；关闭运行句柄后会话仍可续)。 */
    stopSessionBackgroundTasks: (sessionId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:session-background-tasks:stop', sessionId),
    /** 会话后台活动翻转订阅(payload = { sessionId, active },返回 off)。 */
    onSessionBackgroundActivityChanged: fanOutMakerSessionBackgroundActivityChanged,
    /** 回合已结束但后台命令仍在工作的会话全量列表(任务列表初始快照,增量走 push 订阅)。 */
    listSessionBackgroundWork: (): Promise<{ sessionIds: string[] }> =>
      ipcRenderer.invoke('maker:session-background-work:list'),
    /** 后台命令仍在工作的翻转订阅(payload = { sessionId, active },返回 off)。 */
    onSessionBackgroundWorkChanged: fanOutMakerSessionBackgroundWorkChanged,
    /** 精确停止会话内单个后台任务(不中断当前 turn;任务已结束幂等成功)。 */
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
    /** 会话仍在运行的后台任务快照(挂载 / 重载后补回存量;实时增量走事件流)。 */
    listSessionBackgroundTasks: (
      sessionId: string,
    ): Promise<{
      tasks: Array<{
        taskId: string;
        taskType?: string;
        toolUseId?: string;
        title?: string;
        provider?: 'pi' | 'claude-code';
        /** 后台命令是会自己结束的工作还是长驻服务;缺省按 work。 */
        backgroundCommandKind?: 'work' | 'service';
      }>;
      /** 「任务已终态、wake turn 尚未启动或仍在跑」的 continuation claim 数(桥接对账收口权威依据)。 */
      pendingContinuations?: number;
    }> => ipcRenderer.invoke('maker:session-background-tasks:list', sessionId),
    /** 通用 OAuth 供应商（目录 auth.oauth 描述符驱动）登录 / 登出 / 取消。 */
    providerOAuthLogin: (
      providerId: string,
      options?: { ownerId?: string; method?: 'browser' | 'device' },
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
    /**
     * renderer → main 单向镜像「模型显示/隐藏」override 整张快照(modelVisibilityPrefs)。
     * 让 IM /model 在 main 侧复用同一套可见性过滤,与应用内模型列表逐模型一致。
     * dataOwnerId + ownerGeneration 用于拒绝账号切换期间的迟到快照；main 仅缓存于内存、不落盘。
     */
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
    /**
     * 「模型 / 供应商停用」override 写入(main 侧持久化真源 model-disable-store)。
     * 成功后 main 广播 PROVIDER_CHANGED,renderer 经 useProviders 快照刷新拿到
     * 烘焙了 suspended / model.disabled 标志的新视图。
     */
    setModelDisable: (
      input:
        | { kind: 'model'; providerId: string; modelIds: string[]; disabled: boolean }
        | { kind: 'provider'; providerId: string; disabled: boolean; remoteDeviceId?: string }
        // provider-hidden = 只从模型选择器里收起,不是准入(见 disableOverrides.ts)。
        | { kind: 'provider-hidden'; providerId: string; hidden: boolean; remoteDeviceId?: string }
        // reset = 恢复默认:删除该供应商整组停用 override(含陈旧条目),遵循
        // configuration-and-overrides.md §4 的「删 override 跟随默认」语义。
        | { kind: 'reset'; providerId: string },
    ): Promise<{ ok: true }> => ipcRenderer.invoke('maker:model-disable:set', input),
    /** Persist the visible provider order only if the active owner still matches. */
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
    /** Local image-input capability; null removes the user override. */
    getModelImageInputOverride: (
      target: import('../shared/modelImageInputOverride').ModelImageInputTarget,
    ): Promise<import('../shared/modelImageInputOverride').ModelImageInputView> =>
      ipcRenderer.invoke('maker:model-image-input:get', target),
    setModelImageInputOverride: (
      target: import('../shared/modelImageInputOverride').ModelImageInputTarget,
      value: boolean | null,
      owner: import('../shared/modelImageInputOverride').ModelImageInputOwner,
    ): Promise<import('../shared/modelImageInputOverride').ModelImageInputView> =>
      ipcRenderer.invoke('maker:model-image-input:set', target, value, owner),
    /**
     * 单模型上下文上限 override(设置 → 模型 → 高级设置)。窗口是自动压缩比例的分母,
     * 调小它让压缩按用户设的长度提前触发。target 与价格 override 同形。
     * set 传 null = 恢复默认(删 override);返回落盘后的有效值与是否自定义。
     */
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
    /**
     * 任务窗口档位表的**权威边界**（路由默认 / 路由物理上限 / 该路由模型级上限）。
     * 与运行期收敛同源、与 device-link 的 maker:get-context-window-bounds 同一 handler：
     * chip 本地/远程都读它，避免 renderer 自己解析路由时与 main 分叉（跨 provider 同 id 时
     * renderer 解不出来源，会给出 main 一定会夹掉的档位）。
     */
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

    // 「在新窗口打开」会话多开 —— 新建(或复用预热 spare)一个完整窗口定位到该 session。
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

    // ── Palette `/` 命令三源 (palette refactor) ─────────────────────────
    // Renderer 通过这四个调用合并三路数据 + 触发 desktop 命令 execute。
    // 老 scanSlashCommands 已下线 —— 数据等价于 listAgentSkills, 改名是为了和
    // listAgentCommands / listDesktopCommands 形成清晰的 "三源 + execute" 命名族。
    listDesktopCommands: (ctx?: {
      deviceId?: string;
    }): Promise<{
      success: boolean;
      error?: string;
      commands?: Array<{ kind: 'desktop'; name: string; description: string }>;
    }> => ipcRenderer.invoke('maker:list-desktop-commands', ctx),

    executeDesktopCommand: (
      name: string,
      // deviceId:device-link 远程会话的归属设备(main 侧 /goal /learn /cmd 据此隧道路由)。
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

    startReview: (input: {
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
      ipcRenderer.invoke('maker:review:start', input),
    listAgentCommands: (
      agentKind: 'claude-code' | 'codex' | 'pi',
      params: { sessionId?: string; allowManagedPiPackagePreview?: boolean } = {},
    ): Promise<{
      success: boolean;
      error?: string;
      commands?: Array<{ kind: 'agent-builtin'; name: string; description: string }>;
      runtimeStatus?: import('../shared/piPackages').PiPackageCommandRuntimeStatus;
    }> => ipcRenderer.invoke('maker:list-agent-commands', agentKind, params),

    listAgentSkills: (
      /** `acp`: a plugin-engine task's `/` menu (the Skills that engine expands). */
      agentKind: 'claude-code' | 'codex' | 'pi' | 'acp',
      params: {
        workingDir?: string;
        remoteHostId?: string;
        forceReload?: boolean;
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

    /**
     * 订阅 main 端 DesktopCommandRegistry execute 后广播的"做 UI 动作"信号。
     * payload.command = 'help' | 'clear' | 'cmd' 等 (内置), renderer 按此分支调
     * 本地副作用 (insertSystemCard / clearSession / ...)。/cmd 这种执行型命令
     * 在 payload.result 里带 stdout / stderr / exitCode 等结果字段。返回 unsubscribe。
     */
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

    // ── 会话内 /goal 自主续跑 ───────────────────────────────────────────────
    /** 设/替换会话目标(主入口是 /goal 命令;此为 renderer 备用入口)。 */
    setGoal: (input: {
      sessionId: string;
      objective: string;
      /** GUI 新建弹窗高级设置;缺省 → 走系统默认上限。 */
      limits?: {
        maxTurns: number | null;
        budgetTokens: number | null;
        noProgressLimit: number | null;
      };
    }): Promise<{ ok: boolean }> => ipcRenderer.invoke('maker:goal:set', input),
    /** 用户清除会话目标(GoalIndicator ✕)。 */
    clearGoal: (sessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('maker:goal:clear', sessionId),
    /** 暂停 active 目标(GoalIndicator ⏸);保留计数,可 resume。非 active 为 no-op。 */
    pauseGoal: (sessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('maker:goal:pause', sessionId),
    /** 恢复 paused/blocked 目标(GoalIndicator ▶ / resume-on-open);保留计数续跑。 */
    resumeGoal: (sessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('maker:goal:resume', sessionId),
    /** 更新当前目标的目标文本 / 上限;不写全局默认。 */
    updateGoal: (
      sessionId: string,
      patch: {
        objective?: string;
        maxTurns?: number | null;
        budgetTokens?: number | null;
        noProgressLimit?: number | null;
      },
    ): Promise<{ ok: boolean }> => ipcRenderer.invoke('maker:goal:update', { sessionId, patch }),
    /** 取会话当前 goal 扁平状态;无 goal 返回 null。 */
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
    /** 订阅 goal 状态变化;payload = { sessionId, goal: GoalStatusPayload | null }。返回 unsubscribe。 */
    onGoalStatusChanged: fanOutGoalStatusChanged,

    scanAtResources: (
      agentKind: 'claude-code' | 'codex' | 'pi',
      params: { workingDir: string; cap?: number; query?: string },
    ): Promise<{
      success: boolean;
      error?: string;
      items?: Array<
        | { type: 'file'; name: string; relPath: string; description?: string }
        | { type: 'dir'; name: string; relPath: string; description?: string }
        | { type: 'agent'; name: string; relPath: string; description?: string }
      >;
      truncated?: boolean;
    }> => ipcRenderer.invoke('maker:scan-at-resources', agentKind, params),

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

    createSession: (opts: {
      /** 可选: 复用外部 sessionId(本端 chat 用 local-db:sessions:create 拿到的 id) */
      id?: string;
      agentKind: 'claude-code' | 'codex' | 'pi';
      workingDir: string;
      model: string;
      title?: string;
      parentSessionId?: string;
      orcaRole?: 'lead' | 'worker' | null;
      // 与 @cindy/maker-core types/common.ts Effort union 一致
      effort?: string;
      fastMode?: boolean | 'ultrafast';
      permissionMode?: string;
      /** 计划模式一级开关(与 permissionMode 正交)。 */
      planMode?: boolean;
      systemPrompt?: string;
      /**
       * 用户级 system prompt 末段, agent.startSession 时拼到 systemPrompt /
       * developerInstructions 第 4 段。值由 renderer 的 lib/userPromptStore 提供
       * (本地 localStorage), 每次 startSession 透传当前最新值, 不持久化到 DB。
       */
      userPrompt?: string;
      /**
       * Maker Memory 启用 flag (per-session)。值由 renderer 的 lib/memorySettingsStore
       * 提供, mode==='maker' 时透传 true。每次 startSession 透传当前值, 老 session
       * 维持启动时快照 (跟 userPrompt 同语义)。
       */
      makerMemoryEnabled?: boolean;
      displayReasoning?: 'off' | 'summarized' | 'full';
      /**
       * 远端 host alias (Settings → Remote 里加好并已 connect 的)。设置后, codex
       * agent 进程跑在远端机器上, workingDir 须为远端绝对路径。仅 Codex 支持。
       */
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

    /**
     * F-COLLAB: 在已存在的 lead session 上开启协同模式。
     * 后端会创建新 workflow + Worker session(spawn SDK)+ 把 lead 标 orca_role='lead',
     * 并在 lead session 在线时调 setVendorOptions 让下一 turn 拿到协同 MCP 工具。
     * 返回的 workerSessionId 是新建 Worker 的 sessionId,renderer 可立即跳转到
     * /cc-agent/orca/<leadSessionId>?worker=<workerSessionId> 渲染 split pane。
     */
    enableOrca: (
      leadSessionId: string,
      opts: {
        modelGroup?: string;
        workerAgent: 'claude-code' | 'codex';
        delegateTask?: string;
        role?: string;
        label?: string;
        model?: string;
        effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
        fast?: boolean | 'ultrafast';
        /** 显式选定的模型来源(标准面板 per-worker 选择);缺省 = 跟随默认路由解析。 */
        providerId?: string | null;
        /** Worker 创建默认权限；缺省沿用当前偏好，显式值会更新偏好。 */
        workerPermissionMode?: 'auto' | 'bypassPermissions';
        /** 新建 Lead 专用：等首条输入 accepted 且可查询后再派任务。 */
        deferDelegateTask?: boolean;
        /** 首个 Worker 放到同账号另一台电脑运行；缺省 = 本机。 */
        executionDeviceId?: string;
        /** 运行设备上的工作目录；缺省由那台分配。 */
        workingDir?: string;
        worktree?: import('../shared/orca-worker-project').WorkerWorktreeRequest;
        projectPath?: string;
        /** 首个 Worker 的 Agent 所在电脑(远程供应商)；null = 任务所在电脑，缺省 = 跟 Lead。 */
        agentDeviceId?: string | null;
        /** 可选：首个 Worker 绑定的已有伙伴 id。 */
        botId?: string;
        /** 可选：将 Lead 会话绑定到已有伙伴 id（从伙伴聊天拉起独立协同任务时传入）。 */
        leadBotId?: string;
        /** 可选：发起协同的源伙伴会话 id，用于记录任务归属与携带上下文。 */
        sourceSessionId?: string;
        /** 可选：从伙伴主对话发起协同时是否携带最近对话上下文（默认 true）。 */
        carrySourceContext?: boolean;
      },
      // main handler 实际返回 teamId(见 enableOrcaInternal);此前类型写成 workflowId 是漂移。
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

    /**
     * F-COLLAB: 关闭 lead session 的当前协同 workflow。
     * 后端会 abort+close 所有 Worker session、把 workflow 标 completed、
     * sessions.status='archived' 让 sidebar 自动隐藏 Worker。
     */
    disableOrca: (leadSessionId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('maker:session:disable-orca', leadSessionId),

    /**
     * Send message; lazy-create session if not yet started (createOpts required when lazy).
     * createOpts.id is **forced** to sessionId by the IPC handler — pass agentKind/model/workingDir.
     */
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
        /** 计划模式一级开关(与 permissionMode 正交)。 */
        planMode?: boolean;
        /** 用户级 system prompt 末段; 仅 lazy-create 那一次生效, 已 spawn 的 session 忽略。 */
        userPrompt?: string;
        /** Maker Memory 启用 flag; 仅 lazy-create 时生效, 已 spawn 的 session 忽略。 */
        makerMemoryEnabled?: boolean;
        displayReasoning?: 'off' | 'summarized' | 'full';
        vendorOptions?: Record<string, unknown>;
        resumeSessionId?: string;
      },
      sendOpts?: {
        /** 这条消息的 SDK uuid (renderer 与 messages.agent_meta.uuid 同源, rewind 锚点)。 */
        messageUuid?: string;
        /** 当前用户的展示名 (个人化 turn-start status: "<name> Just Wait ...")。 */
        userName?: string;
        /** Codex renderer 队列路径需要“已接受或已拒绝”的语义,再决定是否落库。 */
        throwOnStartFailure?: boolean;
        /** Direct Continue fallback:执行端在 dispatch 成功后确认旧中断。 */
        ackInterruptedTurnOnDispatch?: boolean;
      },
    ): Promise<{ accepted: true } | { accepted: false; reason?: string }> =>
      ipcRenderer.invoke('maker:send', sessionId, message, createOpts, sendOpts),

    steer: (
      sessionId: string,
      message:
        string | { type: 'user'; content: string | Array<{ type: string; [k: string]: unknown }> },
      sendOpts?: {
        /** 这条消息的 SDK uuid (renderer 与 messages.agent_meta.uuid 同源, rewind 锚点)。 */
        messageUuid?: string;
        /** 当前用户的展示名 (个人化 turn-start status: "<name> Just Wait ...")。 */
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
        /** 计划模式一级开关(与 permissionMode 正交)。 */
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

    getSessionTurnActive: (sessionId: string): Promise<{ inTurn: boolean }> =>
      ipcRenderer.invoke('maker:session:turn-active', sessionId),

    abortSession: (sessionId: string): Promise<void> =>
      ipcRenderer.invoke('maker:abort-session', sessionId),

    // preserveWorkspace: 软重启语义(/clear、鉴权重连)——close 不触发 worktree
    // 回收 / 临时附件清理等 onClose 重副作用,会话逻辑上还活着。
    // onlyIfIdle: 归档后清理空闲子进程，不得中断归档后立即拉活的新轮次。
    closeSession: (sessionId: string, opts?: { preserveWorkspace?: boolean; onlyIfIdle?: boolean }): Promise<void> =>
      ipcRenderer.invoke('maker:close-session', sessionId, opts),

    /** 删除 user 目标行或 assistant 所属整轮输出，并从剩余本地历史重建 Agent 上下文。 */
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
      // InteractionDecision union (permission/ask_user_question/plan_review,按 kind 分支)
      decision: Record<string, unknown>,
    ): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('maker:resolve-interaction', requestId, decision),

    /** Opens a remote Host's registered OAuth transaction. Returns no authorization material. */
    assistPluginOauth: (request: LocalPluginOauthRequest): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('plugin-oauth:assist', request),
    /** Dedicated signed input transport; never uses the ordinary remote invoke API. */
    submitRemotePluginSecret: (request: LocalPluginSecretRequest): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('plugin-oauth:submit-secret', request),
    submitRemotePluginConnection: (
      request: import('../shared/pluginOauth').LocalPluginConnectionRequest,
    ): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('plugin-oauth:submit-connection', request),

    /** Ephemeral user-entered device code for this frame's active card; no callback code or token. */
    pluginOauthDeviceCode: (
      request: import('../shared/pluginOauthDeviceCode').PluginOauthDeviceCodeRequest,
    ): Promise<import('../shared/pluginOauthDeviceCode').PluginOauthDeviceCodeView | null> =>
      ipcRenderer.invoke('plugin-oauth:device-code', request),

    /** 代输入 values for a task on this computer; trusted top-level frame only, never remote. */
    submitInputHandoff: (requestId: string, submission: unknown): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('input-handoff:submit', requestId, submission),
    /** 代输入 values for a task on another computer, over the signed v3 exchange. */
    submitRemoteInputHandoff: (
      request: import('../shared/pluginOauth').LocalInputHandoffRequest,
    ): Promise<{ accepted: boolean }> => ipcRenderer.invoke('plugin-oauth:submit-input', request),
    /** 代输入 screenshot step on this computer; trusted top-level frame only. */
    getInputHandoffPicture: (
      requestId: string,
      revision: number,
    ): Promise<import('@cindy/device-link').InputHandoffPicture | null> =>
      ipcRenderer.invoke('input-handoff:picture', requestId, revision),
    /** 代输入 sign-in on this computer: bring its window to the front; trusted top-level frame only. */
    raiseInputHandoff: (requestId: string): Promise<boolean> =>
      ipcRenderer.invoke('input-handoff:raise', requestId),
    /** 代输入 screenshot step on another computer: the sealed picture for this window only. */
    openRemoteInputHandoffPicture: (
      request: import('../shared/pluginOauth').LocalInputHandoffPictureRequest,
    ): Promise<{ token: string; picture: import('@cindy/device-link').InputHandoffPicture }> =>
      ipcRenderer.invoke('plugin-oauth:open-input-picture', request),
    /** The owner's tap or typing on an opened remote screenshot step; null closes it. */
    answerRemoteInputHandoffPicture: (
      token: string,
      submission: unknown,
    ): Promise<{ accepted: boolean }> =>
      ipcRenderer.invoke('plugin-oauth:answer-input-picture', { token, submission }),

    /** Local-only Secret handoff; Main verifies this is Cindy's trusted top-level frame. */
    submitPluginSetupInline: (request: {
      requestId: string;
      actionId: string;
      expectedRevision: number;
      value: string;
    }): Promise<void> => ipcRenderer.invoke('maker:plugin-setup:submit-inline', request),

    // 快照:某会话当前挂起的交互(permission/ask/plan)。打开/重连/刷新会话时拉一次重建面板
    // —— pending 状态原本只由实时 INTERACTION_REQUEST push 设置,后加入的窗口靠它补回。
    getPendingInteractions: (
      sessionId: string,
    ): Promise<
      Array<{
        request: { kind: string; requestId: string; [k: string]: unknown };
        persistId?: string;
      }>
    > => ipcRenderer.invoke('maker:get-pending-interactions', sessionId),

    // ── 运行时切换 (Stage 2 B) ─────────────────────────────────────────────
    // session 不存在(没 send 过/已 close)时 main 侧 no-op,renderer 可乐观调用。
    // providerId 可选 —— 选了某供应商的模型时一并传,决定本会话路由到哪个上游/钥匙。
    // 不传 = 不改动该会话的供应商选择(老调用兼容);传 null = 清除选择回落默认路由。
    // 返回 { deferred } —— deferred=true 表示会话自己在跑 turn,凭证切换已登记为
    // pending、turn 结束自动生效(renderer 据此提示“任务结束后生效”)。旧被控端 /
    // 老 host 可能返回 undefined,调用方按非 deferred 处理。
    // selection.thinking(Pi-only) = 目标模型的思考开关意图，Pi 用它收敛切模后的
    // thinking level；其它引擎忽略。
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
    // session-agent-switch:同一会话切换 agent 引擎(claude-code ↔ codex)。
    // 与 setModel 的边界:同引擎换模型走 setModel,跨引擎必须走本方法。
    // 意图制:本调用只登记切换意图(deferred=true 为常态返回),真正的交接与
    // 引擎重建在下一条消息发送时刻执行;effort/fastMode 为目标引擎下应生效的值
    // (renderer 按目标目录与预设解析好带入,apply 时一并落库)。
    // switched=false 且无 deferred = 同引擎 no-op(用户选回当前引擎,意图已清)。
    switchSessionAgent: (
      sessionId: string,
      // 'acp' = 插件引擎(providerId 为 acp-plugin:<插件>:<引擎>，只限本机任务)。
      targetAgentKind: 'claude-code' | 'codex' | 'pi' | 'acp',
      model: string,
      providerId?: string | null,
      effort?: string,
      fastMode?: boolean | 'ultrafast',
      // 远程 Agent:同时换 Agent 所在电脑(null = 任务所在电脑)。不传 = 位置不变。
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
    // 读 main 权威的 pending 切换意图(内存态,不落库)。重开视图 / 远程会话重连后
    // 用它恢复乐观显示——否则用户登记的意图在 UI 上凭空消失,下一条消息却按意图切换。
    getSessionAgentSwitchIntent: (
      sessionId: string,
    ): Promise<{
      targetAgentKind: 'claude-code' | 'codex' | 'pi';
      model: string;
      providerId: string | null;
      effort?: string;
      fastMode?: boolean | 'ultrafast';
    } | null> => ipcRenderer.invoke('maker:get-session-agent-switch-intent', sessionId),
    // effort/mode 透传 string —— 合法值由 maker capabilities 在运行时校验,
    // preload 不重复枚举 (避免 capabilities 加新值时这里也要改)。
    setEffort: (sessionId: string, effort: string, options?: { taskChoice?: true }): Promise<void> =>
      options ? ipcRenderer.invoke('maker:set-effort', sessionId, effort, options) : ipcRenderer.invoke('maker:set-effort', sessionId, effort),
    // 输入框开始打字时提前启动 Agent；尽力而为,main 决定是否真的启动。
    prewarmSession: (sessionId: string, createOpts: unknown): Promise<{ accepted: boolean; piRuntimePrepared?: true }> =>
      ipcRenderer.invoke('maker:session:prewarm', sessionId, createOpts),
    // 新建页的未发送任务：清空输入时删除 / 第一次发送前转为普通任务（仅本机）。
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
    // 计划模式一级开关(与 permissionMode 正交)。runtime-only; DB 持久化由 renderer
    // 同步调 sessionService.update({ planModeEnabled })(与 setModel 双 IPC 协调先例一致)。
    setPlanMode: (sessionId: string, enabled: boolean): Promise<void> =>
      ipcRenderer.invoke('maker:set-plan-mode', sessionId, enabled),
    /**
     * 任务级工作上下文窗口档位（tokens；null = 跟随模型默认）。
     * device-link 远程任务由控制端经隧道调本 channel，在被控端落库并应用。
     */
    setContextWindowBudget: (sessionId: string, budget: number | null): Promise<void> =>
      ipcRenderer.invoke('maker:set-context-window-budget', sessionId, budget),
    // 会话导出 HTML(pi 原生)。主进程弹保存对话框 + 导出 + 在文件管理器中显示。
    // 返回写入的绝对路径;用户取消对话框或 agent 不支持时返回 null。
    exportSessionHtml: (sessionId: string): Promise<string | null> =>
      ipcRenderer.invoke('maker:export-session-html', sessionId),
    // 手动压缩会话上下文(pi 原生 compact,可带聚焦指令)。压缩边界经事件流自动进聊天。
    // 返回 {tokensBefore?, estimatedTokensAfter?};会话不在 / agent 不支持时返回 null。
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
    // 返回主进程校验、冲突过滤后真正应用的子集，renderer 以它持久化；session 不在或
    // capability=false 时返回 undefined，兼容旧 no-op 语义。
    setExtraDirs: (sessionId: string, dirs: string[]): Promise<string[] | undefined> =>
      ipcRenderer.invoke('maker:set-extra-dirs', sessionId, dirs),
    setWritableDirs: (sessionId: string, dirs: string[]): Promise<string[] | undefined> =>
      ipcRenderer.invoke('maker:set-writable-dirs', sessionId, dirs),

    // Memory 控制 (Personalization → Memory section)。
    // 由 BaseAgent 子类落地; UI 层负责 Reset 前 confirm dialog。
    memoryGet: (
      agentKind: 'claude-code' | 'codex' | 'pi',
    ): Promise<{
      enabled: boolean;
      source: 'agent-default' | 'host-runtime' | 'user-config';
      stats?: { entryCount?: number; sizeBytes?: number; storagePath?: string };
    }> => ipcRenderer.invoke('maker:memory:get', agentKind),
    memorySet: (
      agentKind: 'claude-code' | 'codex' | 'pi',
      enabled: boolean,
    ): Promise<{
      effective: 'immediate' | 'next-session';
      isCustomized: boolean;
      customizedKeys: string[];
      defaults: { maker: boolean; claudeCode: boolean; codex: boolean; pi: boolean };
    }> => ipcRenderer.invoke('maker:memory:set', agentKind, enabled),
    memoryReset: (
      agentKind: 'claude-code' | 'codex' | 'pi',
    ): Promise<{
      removedEntries?: number;
      removedBytes?: number;
    }> => ipcRenderer.invoke('maker:memory:reset', agentKind),

    /**
     * 立即开启/关闭 Maker Memory — manager.enable()/disable() 在 main 立即跑,
     * 联动调各 agent.setMemory(false) 关原生 (enable 时); disable 不主动恢复 native。
     * 返回 effective: 'next-session' (新 session 才注入 prompt 段, 这是 SDK 限制)。
     * codexRestartDeferred: true = 本地 Codex 会话正忙, 存活会话的软重启延迟到
     * 任务结束后自动补做 (设置本身已生效, UI 据此提示生效时机)。
     */
    makerMemorySetEnabled: (
      enabled: boolean,
    ): Promise<{
      effective: 'next-session';
      isCustomized: boolean;
      customizedKeys: string[];
      defaults: { maker: boolean; claudeCode: boolean; codex: boolean; pi: boolean };
      codexRestartDeferred: boolean;
    }> => ipcRenderer.invoke('maker:maker-memory:set-enabled', enabled),

    /** Maker Memory 整库重置: 删 <userData>/maker-memory/ 全部 workdir 目录 + close db pool */
    makerMemoryReset: (): Promise<{ removedCount: number }> =>
      ipcRenderer.invoke('maker:maker-memory:reset'),

    /**
     * 启动期同步三个 memory 开关的真实持久化值 (main <userData>/memory-settings.json)。
     * renderer localStorage 只是 UI 即时态镜像 — 启动时调一次, main 是 source of truth。
     */
    memoryGetSettings: (): Promise<{
      maker: boolean;
      claudeCode: boolean;
      codex: boolean;
      pi: boolean;
      legacyMigrationPending?: boolean;
    }> => ipcRenderer.invoke('maker:memory:get-settings'),
    memoryGetSettingsState: (): Promise<{
      legacyMigrationPending?: boolean;
      maker: boolean;
      claudeCode: boolean;
      codex: boolean;
      pi: boolean;
      isCustomized: boolean;
      customizedKeys: string[];
      defaults: { maker: boolean; claudeCode: boolean; codex: boolean; pi: boolean };
    }> => ipcRenderer.invoke('maker:memory:get-settings-state'),
    /** 启动期迁移旧版 renderer/native memory opt-out；null 表示 renderer marker 缺失。 */
    memoryPreserveLegacyMakerDisabled: (
      legacyRendererValue: boolean | null,
      expectedOwnerId?: string,
    ): Promise<{
      maker: boolean;
      claudeCode: boolean;
      codex: boolean;
      pi: boolean;
    }> => ipcRenderer.invoke('maker:memory:preserve-legacy-maker-disabled', legacyRendererValue,
      ...(expectedOwnerId === undefined ? [] : [expectedOwnerId])),
    memoryResetSettings: (): Promise<{
      maker: boolean;
      claudeCode: boolean;
      codex: boolean;
      pi: boolean;
      isCustomized: boolean;
      customizedKeys: string[];
      defaults: { maker: boolean; claudeCode: boolean; codex: boolean; pi: boolean };
      codexRestartDeferred: boolean;
    }> => ipcRenderer.invoke('maker:memory:reset-settings'),
    memoryTidyStatus: (): Promise<{
      cadence: 'weekly' | 'biweekly' | 'monthly' | 'off';
      isCustomCadence: boolean;
      running: boolean;
      lastRunAt: number | null;
      lastOutcome: 'idle' | 'updated' | 'skipped' | 'error' | null;
      lastSummary: string;
      lastTouchedBots: string[];
      nextEligibleAt: number | null;
    }> => ipcRenderer.invoke('maker:memory:tidy-status'),
    memoryTidySetCadence: (
      cadence: 'weekly' | 'biweekly' | 'monthly' | 'off' | null,
    ): Promise<{
      cadence: 'weekly' | 'biweekly' | 'monthly' | 'off';
      isCustomCadence: boolean;
      running: boolean;
      lastRunAt: number | null;
      lastOutcome: 'idle' | 'updated' | 'skipped' | 'error' | null;
      lastSummary: string;
      lastTouchedBots: string[];
      nextEligibleAt: number | null;
    }> => ipcRenderer.invoke('maker:memory:tidy-set-cadence', cadence),
    memoryTidyRun: (): Promise<{
      outcome: 'idle' | 'updated' | 'skipped' | 'error';
      summary: string;
      touchedBots: string[];
    }> => ipcRenderer.invoke('maker:memory:tidy-run'),

    /** IM 新会话默认 agent/model/effort/provider。传 channel 时按渠道独立读写。 */
    imDefaultSettingsGet: (channel?: ImDefaultSettingsChannel): Promise<ImDefaultSettingsState> =>
      ipcRenderer.invoke('maker:im-default-settings:get', channel),
    imDefaultSettingsSet: (
      patch: ImDefaultSettingsPatch,
      channel?: ImDefaultSettingsChannel,
    ): Promise<ImDefaultSettingsState> =>
      ipcRenderer.invoke('maker:im-default-settings:set', patch, channel),
    imDefaultSettingsReset: (channel?: ImDefaultSettingsChannel): Promise<ImDefaultSettingsState> =>
      ipcRenderer.invoke('maker:im-default-settings:reset', channel),
    /** 个人 IM 机器人的「群聊」总表: 所在的群与各群单独的项目、模型、权限、群成员也能提问。 */
    imChatSettingsList: (
      channel: ImChatSettingsChannel,
      options?: { refresh?: boolean; summary?: boolean },
    ): Promise<ImChatSettingsList> =>
      ipcRenderer.invoke('maker:im-chat-settings:list', channel, {
        refresh: options?.refresh === true,
        summary: options?.summary === true,
      }),
    imChatSettingsSet: (
      channel: ImChatSettingsChannel,
      chatId: string,
      patch: ImChatSettingsPatch,
      name: string | null,
    ): Promise<ImChatSettingsView> =>
      ipcRenderer.invoke('maker:im-chat-settings:set', channel, chatId, patch, name),
    imChatSettingsResumeMembers: (
      channel: ImChatSettingsChannel,
      chatId: string,
      name: string | null,
    ): Promise<ImChatSettingsView> =>
      ipcRenderer.invoke('maker:im-chat-settings:resume-members', channel, chatId, name),

    /**
     * 子代理模型覆盖与 Codex 子代理护栏。null 表示不注入覆盖。Claude 字段对新建
     * 会话生效;codex spawn 注入键的变更由 main 侧走 DeferredCodexRestart,返回体
     * 的 codexRestartDeferred 标记是否延迟到会话空闲后生效。
     */
    subagentModelSettingsGet: (): Promise<SubagentModelSettingsState> =>
      ipcRenderer.invoke('maker:subagent-model-settings:get'),
    subagentModelSettingsSet: (
      patch: SubagentModelSettingsPatch,
    ): Promise<SubagentModelSettingsWriteResult> =>
      ipcRenderer.invoke('maker:subagent-model-settings:set', patch),
    subagentModelSettingsReset: (): Promise<SubagentModelSettingsWriteResult> =>
      ipcRenderer.invoke('maker:subagent-model-settings:reset'),

    /** Global exact-model choices for task naming and composer recommendations. */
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
    /** Whether any auxiliary model can run now; changes arrive as app-settings section `auxiliary-model-health`. */
    auxiliaryModelHealthGet: (): Promise<AuxiliaryModelHealth> =>
      ipcRenderer.invoke('maker:auxiliary-model-health:get'),

    // Agent 资源占用治理(命令并发上限/进程优先级/工具链限核)。
    // 并发上限即刻生效;优先级降档对在跑 agent 进程约 15s 内生效(watcher 轮询);
    // 调回 normal 与限核 env 只对新启动的 agent 进程生效。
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

    // Codex 原生服务器/本地压缩选择。下次启动或恢复任务时生效。
    codexCompactionGet: (): Promise<{ enabled: boolean; isCustomized: boolean }> =>
      ipcRenderer.invoke('maker:codex-compaction:get'),
    codexCompactionSet: (
      enabled: boolean | null,
      owner: { dataOwnerId: string | null; ownerGeneration: number },
    ): Promise<{ enabled: boolean; isCustomized: boolean }> =>
      ipcRenderer.invoke('maker:codex-compaction:set', enabled, owner),
    // Claude Code 自动上下文压缩阈值。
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

    // Pi 原生自动上下文压缩阈值。下次启动或恢复 Pi 任务时生效。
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

    // LSP Beta 开关 —— 控制 mcp providers 是否注入 lsp_* 工具 (Phase 1 Beta)。
    // 默认 false; 仅对**新 session** 生效, 已开 session 工具列表已固化, 不变。
    lspModeGet: (): Promise<{ enabled: boolean }> => ipcRenderer.invoke('maker:lsp-mode:get'),
    lspModeSet: (enabled: boolean): Promise<{ effective: 'next-session' }> =>
      ipcRenderer.invoke('maker:lsp-mode:set', enabled),

    // 对话语义索引开关 —— 按 owner 保存；企业组织账号默认开，其余默认关。
    // 关闭状态下 createMessage hook 直接 return，历史搜索回退到 FTS。
    chatEmbeddingGet: (): Promise<{
      enabled: boolean;
      isCustomized?: boolean;
      defaultEnabled?: boolean;
    }> => ipcRenderer.invoke('maker:chat-embedding:get'),
    onChatEmbeddingChanged: fanOutMakerChatEmbeddingChanged,
    chatEmbeddingSet: (
      enabled: boolean,
      owner: { dataOwnerId: string | null; ownerGeneration: number },
    ): Promise<{ enabled: boolean; isCustomized: boolean; defaultEnabled: boolean }> =>
      ipcRenderer.invoke('maker:chat-embedding:set', enabled, owner),
    chatEmbeddingReset: (owner: {
      dataOwnerId: string | null;
      ownerGeneration: number;
    }): Promise<{
      enabled: boolean;
      isCustomized: boolean;
      defaultEnabled: boolean;
    }> => ipcRenderer.invoke('maker:chat-embedding:reset', owner),

    // Git safety workflow —— 控制 turn end 自动 XDT snapshot commit。
    // 三态默认只覆盖已有 Git 项目；Codex 对话编辑不依赖此开关。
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

    // Codex app-server 当前进程启动冻结的鉴权注入方式(oauth-bearer = 走订阅 / env-key = 走网关 / provider-oauth = proxy 注入供应商 OAuth)。
    // 右下角用量 chip 据此显示订阅/API 计费形态。退役全局鉴权开关后无 SET。
    codexRuntimeRouteGet: (): Promise<{
      authInjection: 'oauth-bearer' | 'env-key' | 'provider-oauth';
    }> => ipcRenderer.invoke('maker:codex-runtime-route:get'),
    onCodexRuntimeRouteChanged: fanOutMakerCodexRuntimeRouteChanged,
    // 延迟凭证切换兑现(见 setModel deferred):清"任务结束后生效"标记 / 会话内轻提示。
    onSessionCredentialSwitchApplied: fanOutMakerSessionCredentialSwitchApplied,
    onSessionCredentialSwitchFailed: fanOutMakerSessionCredentialSwitchFailed,

    // cc 默认路由会话的生效计费路由(proxy 按请求观察): 'gateway' | 'subscription' |
    // null(会话尚未发过请求)。用量 chip 优先用它显示订阅/网关形态。
    claudeSessionRouteGet: (sessionId: string): Promise<'gateway' | 'subscription' | null> =>
      ipcRenderer.invoke('maker:claude-session-route:get', sessionId),
    onClaudeSessionRouteChanged: fanOutMakerClaudeSessionRouteChanged,

    // 本机 Claude 连接只管理 Cindy 使用许可，不修改系统凭证。
    // 可选 loginKey 将取消限定到对应尝试；省略时兼容已有调用。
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

    // xAI(SuperGrok 订阅)OAuth —— 与 claudeOAuth* 同形态。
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

    // 事件订阅
    onEvent: fanOutMakerEvent,
    onTurnChangeSetUpdated: fanOutMakerTurnChangeSetUpdated,
    onStatusChanged: fanOutMakerStatusChanged,
    onInputProjection: fanOutMakerInputProjection,
    onInteractionRequest: fanOutMakerInteractionRequest,
    onInteractionDismissed: fanOutMakerInteractionDismissed,

    // HMR 兜底: contextBridge 跨 context 不保证返回的 unsubscribe proxy 可调,
    // 所以 makerChatStore 的 import.meta.hot.dispose 调 unsub 不一定真把旧
    // callback 从 fanOut Set 里删掉。新模块加载时强制 reset 这 4 个 fanOut,
    // 把残留旧 callback 全清零, 然后让新模块的 initGlobalListeners 重新注册。
    // dev-only 调用, prod renderer 不会 HMR 也不会调。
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
        opts?: { expectedClearBoundaryMs?: number | null; expectedQueueHeadClientId?: string; expectedSwitchRevision?: number; ownerConfirmed?: boolean; confirmedRecoveryClientId?: string },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:retry-last-error', sessionId, opts),
      clearError: (
        sessionId: string,
        opts?: { expectedClearBoundaryMs?: number | null },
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
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:move', sessionId, clientId, targetIndex, opts),
      setExpanded: (
        sessionId: string,
        expanded: boolean,
        opts?: { expectedClearBoundaryMs?: number | null },
      ): Promise<import('../shared/agentInputQueue').AgentInputProjection> =>
        ipcRenderer.invoke('maker:input:set-expanded', sessionId, expanded, opts),
      setHold: (
        sessionId: string,
        clientId: string | null,
        opts?: { expectedClearBoundaryMs?: number | null },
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

    // Stage 2 C1: chat utility (前身 cc-agent:generate-title / cc-agent:plan-file-write)
    generateTitle: (
      message: string,
      agentKind: 'claude-code' | 'codex' | 'pi',
      sessionId?: string,
    ): Promise<{ title: string | null }> =>
      ipcRenderer.invoke('maker:generate-title', { message, agentKind, sessionId }),
    // Optional status copy: only public semantic phases cross this boundary.
    polishWorkingStatus: (
      request: import('../shared/workingStatus').WorkingStatusRequest,
    ): Promise<{ text: string | null }> => ipcRenderer.invoke('maker:working-status', request),
    // 重命名输入框 Magic 按钮:按会话最新对话内容重新生成标题(素材由 main 读 DB)
    regenerateSessionTitle: (sessionId: string): Promise<{ title: string | null }> =>
      ipcRenderer.invoke('maker:regenerate-title', { sessionId }),
    // 会话自动起名:renderer 只给素材,占位/条件写/归属表都在 main(单一真相源)。
    autoTitle: (request: {
      sessionId: string;
      text: string;
      agentKind: 'claude-code' | 'codex' | 'pi';
      isUserText?: boolean;
    }): Promise<{ applied: boolean; done: boolean }> =>
      ipcRenderer.invoke('maker:auto-title', request),
    /** 输入框推荐提示词:turn 结束后预测用户下一步输入(turn 完成 → 调 IPC → 返回预测文本)。 */
    predictNextPrompt: (request: {
      sessionId: string;
      /** 'acp' = plugin-engine task. */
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
    // /issues 首屏快照(上次结果的落盘镜像);没有 / 坏掉返回 null。非权威,fresh 一到即接管。
    getMyIssuesSnapshot: (): Promise<import('../shared/myIssues').MyIssuesSnapshot | null> =>
      ipcRenderer.invoke('maker:issues:snapshot-mine'),
    // /issues 页面的「我的 Issue」列表;force=true 绕过 main 侧 60s TTL(手动刷新)。
    listMyIssues: (options?: {
      force?: boolean;
    }): Promise<
      | ({ success: true } & import('../shared/myIssues').MyIssuesResult)
      | {
          success: false;
          /** 稳定脱敏码,不是原始错误文本。 */
          error: import('../shared/myIssues').MyIssuesErrorCode;
          items: [];
          githubEnhancement: null;
          degraded: null;
          truncated: false;
        }
    > => ipcRenderer.invoke('maker:issues:list-mine', options ?? {}),
    writePlanFile: (params: {
      requestId: string;
      planFilePath: string;
      content: string;
    }): Promise<{ success: boolean; error?: string }> =>
      ipcRenderer.invoke('maker:write-plan-file', params),

    // Stage 2 C2: rewind / fork (前身 cc-agent:rewind:* + local-db:sessions:fork)
    // SDK 调用全部走 maker-core; main/maker-orchestration/{rewind,fork}.ts 只剩 DB 业务编排。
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

    // ── Agent 鉴权 (取代老 electronAPI.codex.auth.*) ────────────────────────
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

    // ── Agent 联合状态 (取代老 electronAPI.codex.binary.getStatus) ──────────
    agent: {
      getStatus: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        options?: { binaryOnly?: boolean },
      ): Promise<unknown> =>
        options
          ? ipcRenderer.invoke('maker:agent:status', agentKind, options)
          : ipcRenderer.invoke('maker:agent:status', agentKind),
      /** spawn 当前应用使用的 binary `--version`, 进程内缓存。About 面板用。 */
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

    // ── Agent 今日累计 (取代老 electronAPI.codex.usage.* + electronAPI.onUsageTodaySpendChanged) ─
    usage: {
      getToday: (agentKind: 'claude-code' | 'codex' | 'pi'): Promise<unknown> =>
        ipcRenderer.invoke('maker:usage:today', agentKind),
      getAccount: (
        agentKind: 'claude-code' | 'codex' | 'pi',
        providerId?: string,
      ): Promise<unknown> => ipcRenderer.invoke('maker:usage:account', agentKind, providerId),
      /** Codex app-server authoritative windows and banked reset-credit metadata. */
      getCodexRateLimits: (providerId?: string): Promise<MobileCodexRateLimitsResult> =>
        ipcRenderer.invoke('maker:usage:codex-rate-limits', providerId),
      /** Consume one desktop-issued reset offer; Main validates its account and expiry. */
      setCodexResetAutoUse: (patch: Partial<import('@cindy/maker-shared/device-link-contract').CodexResetAutoUseSettings> | null, accountKey: string, providerId?: string): Promise<MobileCodexRateLimitsResult> =>
        ipcRenderer.invoke('maker:usage:codex-reset-auto-use', patch, accountKey, providerId),
      consumeCodexRateLimitReset: (idempotencyKey: string, providerId?: string): Promise<MobileCodexRateLimitResetResult> =>
        ipcRenderer.invoke('maker:usage:codex-rate-limit-reset', idempotencyKey, providerId),
      /** Claude 订阅账号余量 (5h/周/分模型窗口, cached-first, main 侧按需后台刷新)。 */
      getClaudeSubscription: (providerId?: string): Promise<unknown | null> =>
        ipcRenderer.invoke('maker:usage:claude-subscription', providerId),
      getXaiSubscription: (providerId?: string): Promise<unknown | null> =>
        ipcRenderer.invoke('maker:usage:xai-subscription', providerId),
      /** Cindy AI /models 下发的 XD 原生报价。 */
      getModelPricing: (): Promise<unknown | null> =>
        ipcRenderer.invoke('maker:usage:model-pricing-v2'),
      onModelPricingChanged: fanOutMakerUsageModelPricing,
      /** 非 XD Provider 的 Catalog 参考价与用户覆盖。 */
      getReferenceModelPricing: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:usage:reference-model-pricing'),
      onReferenceModelPricingChanged: fanOutMakerUsageReferenceModelPricing,
      /** 用量历史聚合 (首页仪表盘: 热力图 + streak + 按模型拆分, main 侧算好)。 */
      getHistory: (opts?: {
        currency?: 'USD' | 'CNY';
        days?: number | 'all';
        modelDays?: number | 'all';
        /** 'local' (默认) / 'all' (所有设备合并) / 其它电脑的 deviceId。 */
        device?: string;
        forceRefresh?: boolean;
      }): Promise<unknown> => ipcRenderer.invoke('maker:usage:history', opts),
      /** 本机订阅套餐容量估算（只读、无敏感信息）。 */
      getSubscriptionCapacity: (query: {
        providerId?: string | null;
        sessionId?: string | null;
      }): Promise<import('@cindy/maker-shared/subscription-capacity').SubscriptionCapacityEstimate[]> =>
        ipcRenderer.invoke('maker:usage:subscription-capacity', query),
      /** Claude USD 推送 (per-turn, agentKind=claude-code 时订阅它)。 */
      onTodaySpendChanged: fanOutMakerUsageTodaySpend,
      /** Codex token 推送 (per-turn, agentKind=codex 时订阅它)。 */
      onTodayTokensChanged: fanOutMakerUsageTodayTokens,
      /** Claude 月度配额推送 (turn done 后 best-effort fetch, agentKind=claude-code 时订阅)。 */
      onClaudeAccountChanged: fanOutMakerUsageClaudeAccount,
      /** Codex 订阅用量推送 (WHAM 后台刷新成功后 best-effort 推送)。 */
      onCodexAccountChanged: (cb: (payload: unknown) => void, providerId = 'openai') =>
        providerId === 'openai'
          ? fanOutMakerUsageCodexAccount(cb)
          : fanOutMakerUsageCodexProviderAccount((payload: unknown) => {
              const scoped = payload as { providerId?: string; snapshot?: unknown };
              if (scoped?.providerId === providerId) cb(scoped.snapshot);
            }),
      /** Fires for one Codex account after replacement auth credentials commit. */
      onCodexAccountAuthReady: (cb: () => void, providerId: string) =>
        fanOutMakerUsageCodexAccountAuthReady((payload: unknown) => {
          const scoped = payload as { providerId?: string };
          if (scoped?.providerId === providerId) cb();
        }),
      /** Fires for one Codex account when explicit credential replacement begins. */
      onCodexAccountAuthStarted: (cb: () => void, providerId: string) =>
        fanOutMakerUsageCodexAccountAuthStarted((payload: unknown) => {
          const scoped = payload as { providerId?: string };
          if (scoped?.providerId === providerId) cb();
        }),
      /** xAI(SuperGrok bridge)限流快照推送 (bridge 每个成功上游响应解析 x-ratelimit-* 后推送)。 */
      onXaiRateLimitChanged: (cb: (payload: unknown) => void, providerId = 'xai') =>
        providerId === 'xai'
          ? fanOutMakerUsageXaiRateLimit(cb)
          : fanOutMakerUsageXaiProviderRateLimit((payload: unknown) => {
              const scoped = payload as { providerId?: string; snapshot?: unknown };
              if (scoped?.providerId === providerId) cb(scoped.snapshot);
            }),
      /** Claude 订阅余量推送 (端点后台刷新 / proxy 旁路 headers 更新时推送)。 */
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

    // ── Scheduler (Phase 4) ────────────────────────────────────────────────
    // 写入路径全部走 scheduler 实例（main/scheduler-host:64）；renderer 不直接操作
    // schedules 表。`Schedule` / `ScheduleRun` / `CreateScheduleInput` 等 wire 形态
    // 与 `@cindy/maker-scheduler` types.ts 完全同形，preload 不在这里重声明。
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
      resume: (id: string): Promise<unknown> => ipcRenderer.invoke('maker:schedule:resume', id),
      runNow: (id: string): Promise<{ runId: string }> =>
        ipcRenderer.invoke('maker:schedule:run-now', id),
      /** 这台电脑能否接收 Webhook;signed-out / unavailable 时隐藏开关。 */
      webhookReceiver: (): Promise<'cloud' | 'local' | 'signed-out' | 'unavailable'> =>
        ipcRenderer.invoke('maker:schedule:webhook-receiver'),
      /** Webhook 触发的接收地址与最近投递情况;未开启时返回 null。 */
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
        /** 插件事件来源：每个选中插件的监听状态。 */
        plugins?: Array<{ plugin: string; state: 'listening' | 'disconnected' | 'error' | 'stopped' | 'unknown'; reportedAt?: number; lastEventAt?: number }>;
      } | null> => ipcRenderer.invoke('maker:schedule:webhook-status', id),
      /** 设置签名密钥:传入时保存从发送方复制的密钥;不传时生成新密钥,明文只在这次返回。仅任务所在电脑可用。 */
      setWebhookSecret: (id: string, secret?: string): Promise<{ secret?: string }> =>
        ipcRenderer.invoke('maker:schedule:webhook-set-secret', id, secret),
      /** 换一个新的接收地址,旧地址立即失效。仅任务所在电脑可用。 */
      rotateWebhookUrl: (id: string): Promise<{ url: string }> =>
        ipcRenderer.invoke('maker:schedule:webhook-rotate-url', id),
      webhookAccount: (): Promise<import('../shared/webhookAccount').WebhookAccountOverview> =>
        ipcRenderer.invoke('maker:schedule:webhook-account'),
      releaseWebhookEndpoint: (id: string): Promise<void> =>
        ipcRenderer.invoke('maker:schedule:webhook-release', id),
      restoreWebhookEndpoint: (id: string): Promise<void> =>
        ipcRenderer.invoke('maker:schedule:webhook-restore', id),
      /** script 任务能力选择器:各能力的运行时可用性(依赖意识的装入/唤醒态)。 */
      scriptCapabilityStatus: (): Promise<{
        statuses: Array<{
          capability: string;
          state: 'ok' | 'ghost-missing' | 'ghost-asleep';
          ghostName?: string;
        }>;
      }> => ipcRenderer.invoke('maker:schedule:script-capability-status'),
      /** 表单「测试运行」:立即执行一次前置检查脚本,返回判定 / exit code / 输出 / 耗时。 */
      testPreRunHook: (params: {
        command: string;
        timeoutMs?: number;
        workingDir?: string;
        /** 绑定会话任务:workingDir 空时 main 按会话 meta.workDir 解析测试 cwd(与生产一致)。 */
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
      /** 表单「AI 生成」:生成前置检查脚本并落盘(落盘即自测),返回可填入的命令 + 自测结果。 */
      generatePreRunHook: (params: {
        description: string;
        scheduleName?: string;
        workingDir?: string;
        providerId?: string;
        modelAgentDeviceId?: string;
        agentKind?: 'claude-code' | 'codex';
        model?: string;
        /** 绑定会话任务:workingDir 空时 main 按会话 meta.workDir 解析落盘/自测目录。 */
        targetSessionId?: string;
        /** 绑定任务的缺省模型/来源维度由 targetSessionId 的会话路由补齐。 */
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
      // 回传 { runs, inflightRunIds, inflightPolicies }:inflightRunIds 是引擎内存里的
      // 权威 in-flight 集合,renderer 的通知抑制标记对账靠它区分「runs 里查不到 = 跑完了」
      // 与「= 自删除后行已级联删除、run 仍在跑」。inflightPolicies 带每条 in-flight 的
      // silenced / sessionId,用来重建从未建成的抑制标记。两者不是原子快照,不一致由
      // 消费方重查收口(见 main 侧 handler 注释)。runId 不是特权数据。
      listSidebarIndexRuns: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:schedule:list-sidebar-index-runs'),
      deleteRun: (runId: string): Promise<void> =>
        ipcRenderer.invoke('maker:schedule:delete-run', runId),
      /** delete/pause 前查这条 schedule 当前 in-flight run 数,>0 时 renderer 弹二次确认。 */
      getInflightCount: (id: string): Promise<number> =>
        ipcRenderer.invoke('maker:schedule:get-inflight-count', id),
      /** 当前 Scheduler 实例的 in-flight / 并发等待瞬时快照。 */
      getRuntimeState: (): Promise<unknown> =>
        ipcRenderer.invoke('maker:schedule:get-runtime-state'),
      /** Sidebar Automations badge 用：全局未读 run 数。 */
      getUnreadRunCount: (): Promise<number> =>
        ipcRenderer.invoke('maker:schedule:get-unread-count'),
      /** 用户点 history 的 "Open session" 时调，把该单条 run 标已读。 */
      markRunRead: (runId: string): Promise<void> =>
        ipcRenderer.invoke('maker:schedule:mark-run-read', runId),
      /** sidebar 右键 "Automations" → "Mark all as read"：一次性把所有未读终态 run 标已读，返回受影响行数。 */
      markAllRunsRead: (): Promise<number> =>
        ipcRenderer.invoke('maker:schedule:mark-all-runs-read'),
      /** 用户查看某 schedule 的 run history 时，把该 schedule 下所有未读终态 run 标已读，返回受影响行数。 */
      markScheduleRunsRead: (scheduleId: string): Promise<number> =>
        ipcRenderer.invoke('maker:schedule:mark-schedule-runs-read', scheduleId),
      /**
       * 订阅 Scheduler 事件。payload 形态:
       *   { type: 'fired',     scheduleId, runId, silent? }
       *   { type: 'completed', scheduleId, runId, sessionId }
       *   { type: 'failed',    scheduleId, runId, error, sessionId? }
       *   { type: 'changed',   scheduleId }
       *   { type: 'read',      scheduleId }   // 主进程在 markRunsRead 后广播
       */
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

    // ── 跨 Agent 工作区互转（双向，5 项独立判断；进度 step 通过 push 流转）────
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

    // ── Plugin system (Phase 1) ──────────────────────────────────────────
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

    // ── Browser automation (Settings →「电脑使用」) ──────────────────────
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

  // ── 剪贴板历史快捷面板 ────────────────────────────────────────────
});
