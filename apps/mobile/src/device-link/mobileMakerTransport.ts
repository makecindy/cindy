import type { localTextPages, TextPreviewPages } from '@/session/textPreviewPages';
import type { MobileNavIndexPageOptions } from '../session/mobileNavIndex';
import type { DeviceLinkContextValue } from './DeviceLinkContext';
import type { GhostHarnessUsage } from '@cindy/plugin-protocol';
import type { ComposerSlashCommand } from '@cindy/maker-shared/composer-palette';
import { hasVideoCover } from '@cindy/maker-shared/attachment-preview';
import { pendingGhostCardFormDelivery } from '@cindy/maker-shared/ghost-card-form';
import {
  tryMobilePeerFile,
  peerStreamTransport, peerStreamPath, peerStreamRtt,
  peerMediaUri,
  peerMediaPlayback,
  recordPeerMediaPlayback,
  releasePeerMedia,
} from "./peerFileRegistry";
import { videoPreviewForRoute, videoPreviewForStalledStart } from './peerVideoQuality';
import { exportAbsoluteMediaFile } from './absoluteMediaExport';
import { isPeerAppNotRunningError } from "@cindy/maker-shared/device-link-contract";
import { APP_NOT_RUNNING_MAX_RETRIES, isTransientRemoteError, withTransientRemoteRetry } from "./remoteRetry";
import { getActiveMobileSessionRealm } from '@/config/env';
import { expandGhostCommand, parseGhostCommandWord, splitGhostDirective } from '@cindy/maker-shared/ghost-command';
import {
  captureComposerPluginCatalogScope,
  composerPluginListSchema,
  isComposerPluginCatalogUnsupportedError as isPluginCatalogUnsupportedError,
  isComposerPluginInvalidParamsError,
  isLegacyComposerPluginDevice,
  markLegacyComposerPluginDevice,
  hydrateComposerPluginIcons,
  prepareComposerPluginListRequest,
  readCachedComposerPluginCommands,
  rememberComposerPluginCommands,
  resolveComposerPluginIcons,
  type ComposerPlugin,
} from '@/session/remoteComposerPlugins';
import type { OrcaWorkerAgentKind, OrcaWorkerPermissionMode } from "@cindy/maker-shared/orca-team";
import type { QueueMoveAnchor } from "@cindy/maker-shared/queue";
import { fetchAgentCapabilities } from "@/session/agentCapabilitiesCache";
import {
  cancelSessionStart,
  goalStartId,
  isInputHeldByHost,
  trackSessionStart,
  type GoalStartMeta,
  type SessionStartMeta,
} from "@/session/sessionStarting";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from "@/auth/authOwnerGeneration";
import type {
  ConversationSearchRequest,
  ConversationSearchResponse,
} from "@cindy/maker-shared/conversation-search";
import type {
  InputProjection,
  PendingInteraction,
  QueuedRemoteMessage,
  RemoteMessage,
  RemoteSession,
} from "@/session/types";
import type {
  MobileSessionReference,
  MobileSessionReferenceContext,
} from "@/session/sessionReferences";
import {
  CREATE_SESSION_AND_ENQUEUE_CHANNEL,
  DEVICE_LINK_MEDIA_FETCH_CHANNEL,
  DEVICE_LINK_VOICE_DICTIONARY_GET_CHANNEL,
  DEVICE_LINK_VOICE_DICTIONARY_LEARNING_CHANNEL,
  DEVICE_LINK_VOICE_TRANSCRIBE_CHANNEL,
  MOBILE_REMOTE_INVOKE_CHANNELS,
  formatRemoteError,
  type CreateSessionAndEnqueueRequest,
  type CreateSessionAndEnqueueResult,
} from "@cindy/maker-shared/device-link-contract";
import {
  type MobileBoundByokCatalog,
  type ProviderPickerModel,
  ORCA_EXECUTION_DEVICES_CHANNEL,
  ORCA_WORKER_ROLES_APPLY,
  ORCA_WORKER_ROLES_GET,
  ORCA_WORKER_PERMISSION_PREFERENCE,
  isSharedTaskPeer,
  isScopedPeer,
  SESSION_DELETE_STATUS_CHANNEL,
  readDeviceFile,
  FILE_PEER_MAX_BYTES,
  FILE_PEER_PREVIEW_DEFAULT_WIDTH,
  parseFilePeerPreview,
  createDeviceFileOperations,
  exportDeviceFile,
  assertFileReadActive,
  validFileVersion,
  type DeviceFileResult,
  type FilePeerVideoCompat,
  type OrcaWorkerRolesMutation,
} from "@cindy/device-link";
import { errorText, mediaExtOf, nextFileTrace } from "@/debug/fileDiagnostics";
import { mobileDebugLog } from "@/debug/mobileDebugLog";
import type {
  HistoryViewPage,
  HistoryDetailPage,
  HistoryWorkReference,
} from "@cindy/maker-shared/message-window";
import type {
  MobileGoalLimitsInput,
  MobileGoalStatusPayload,
  MobileCodexRateLimitResetResult,
  MobileCodexRateLimitsResult,
  CodexResetAutoUseSettings,
  MobileSessionAgentSwitchIntent,
  MobileSessionAgentSwitchResult,
  MobileVoiceDictionaryLearningRequest,
  MobileVoiceDictionarySnapshotResult,
  MobileVoiceDictionaryLearningResult,
} from "@cindy/maker-shared/device-link-contract";
import type { ProviderView } from "@cindy/model-providers/registry";
import {
  NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS,
  type NativeSubscriptionAuth,
} from "@cindy/model-providers/types";
import type { RewindPreviewPayload } from "@/session/rewindPreview";
import { mobileProviderPickerListArgs } from "./deviceProvidersCache";
import { normalizePluginEngines, pluginUsageReader, type MobilePluginEngine } from "@/session/pluginEngines";
import { VideoPrefetchDeferred } from "@/session/videoPrefetch";
import type { RemoteMediaSshContext } from "@/session/fileBrowserGallery";
import type {
  MobileRemoteMediaFetchOptions,
  MobileRemoteMediaFetchResult,
} from "@/session/remoteMedia";
import type {
  RemoteSchedule,
  RemoteScheduleCreateFromTemplateInput,
  RemoteScheduleRun,
  RemoteScheduleTemplate,
  RemoteScheduleWriteInput,
  ScheduleListFilter,
} from "@/scheduler/types";

export type RemoteInvoke = <T = unknown>(
  deviceId: string,
  channel: string,
  args?: unknown[],
) => Promise<T>;

export interface MobileMakerTransportDeps {
  deviceId: string;
  invoke: DeviceLinkContextValue['invoke'];
  isCurrent?: () => boolean;
}

export interface SendOptions {
  messageUuid?: string;
  userName?: string;
  throwOnStartFailure?: boolean;
}

export interface CreateSessionOptions {
  deferRuntimeStart?: boolean;
  agentKind: "claude-code" | "codex" | "pi" | "acp";
  id?: string;
  workingDir?: string;
  model: string;
  effort?: string;
  permissionMode?: string;
  fastMode?: boolean | 'ultrafast';
  workspaceKind?: "project" | "dialogue";
  extraDirs?: string[];
  providerId?: string;
  [key: string]: unknown;
}

export interface CreateSessionResult {
  sessionId: string;
  session?: RemoteSession;
  agentKind?: string;
  workDir?: string;
  capabilities?: unknown;
  usedProjectContext?: boolean;
}

export type MobileAgentKind = "claude-code" | "codex" | "pi";

export type SubscriptionUsageKind = Exclude<NativeSubscriptionAuth, "codex">;
export const SUBSCRIPTION_USAGE_CHANNELS = {
  claude: "maker:usage:claude-subscription",
  xai: "maker:usage:xai-subscription",
} as const satisfies Record<SubscriptionUsageKind, string>;

export type MobileSlashCommand = ComposerSlashCommand;

export interface MobileAgentCommandListResult {
  success: boolean;
  error?: string;
  commands?: MobileSlashCommand[];
}

export interface MobileDesktopCommandListResult {
  success: boolean;
  error?: string;
  commands?: MobileSlashCommand[];
}

export interface MobileLearnStartRequest {
  input: string;
  sourceKind: "freetext" | "session" | "hub";
  hubSlug?: string;
  hubCatalogScope?: "market" | "team";
  originSessionId?: string;
}

export interface MobileAgentSkillListResult {
  success: boolean;
  error?: string;
  skills?: MobileSlashCommand[];
}

export interface MobileAtResourceItem {
  type: "file" | "dir" | "agent";
  name: string;
  relPath: string;
  description?: string;
}

export interface MobileAtResourceScanResult {
  success: boolean;
  error?: string;
  items?: MobileAtResourceItem[];
  truncated?: boolean;
}

export interface MessageListOptions {
  limit?: number;
  before?: string;
  beforeTs?: number;
  after?: string;
}

export interface MessageAroundOptions {
  radius?: number;
}

export interface RemoteDirectoryEntry {
  name: string;
  kind: "dir" | "symlink" | "file";
  path: string;
}

export interface RemoteDirectoryDrive {
  name: string;
  path: string;
  current: boolean;
}

export interface RemoteDirectoryListResult {
  resolvedPath: string;
  entries: RemoteDirectoryEntry[];
  parent: string | null;
  drives?: RemoteDirectoryDrive[];
  drivesPending?: boolean;
}

export interface RemotePathStatResult {
  kind: "dir" | "file" | "missing";
  resolvedPath: string;
}

export interface RemoteTextFilePreviewResult {
  [localTextPages]?: TextPreviewPages;
  success: boolean;
  error?: string;
  reason?: "oversize" | "not_found" | "forbidden" | "read_failed";
  data?: string;
  transferRequired?: boolean;
  size: number;
  limitMb?: number;
}

export interface FileBrowserCapsResult {
  ok: boolean;
  gzip?: boolean;
  completeDirectoryListing?: boolean;
  message?: string;
}

export interface FileBrowserReadFileData {
  [localTextPages]?: TextPreviewPages;
  relPath: string;
  content: string;
  size: number;
  mtimeMs: number;
  truncated?: boolean;
  contentEncoding?: "gzip";
}

export type FileBrowserReadFileResult =
  | { ok: true; data: FileBrowserReadFileData }
  | {
      ok: false;
      code?: "OVERSIZE" | "BINARY_FILE" | "READ_FAILED";
      message?: string;
      stat?: { relPath: string; type: "file"; size: number; mtimeMs: number };
    };

export type FileBrowserThumbnailResult =
  | {
      ok: true;
      dataBase64: string;
      mimeType: "image/webp";
      width: number;
      height: number;
      size: number;
      mtimeMs: number;
    }
  | {
      ok: false;
      code?: "THUMB_UNSUPPORTED" | "THUMB_TOO_LARGE" | "THUMB_FAILED";
      message?: string;
    };

export interface FileBrowserListAllFilesResult {
  files: string[];
  truncated: boolean;
  elapsedMs: number;
  error?: string;
}

export type FileBrowserExportStartResult =
  | { ok: true; transferId: string; size: number; mtimeMs: number }
  | { ok: false; message?: string };

export type FileBrowserExportStatusResult =
  | {
      ok: true;
      state: "uploading" | "done" | "error";
      key?: string;
      message?: string;
      size: number;
      uploaded: number;
    }
  | { ok: false; message?: string };

export interface FileBrowserSearchMatch {
  relPath: string;
  lineNumber: number;
  lineText: string;
}

export interface FileBrowserSearchCollectResult {
  matches: FileBrowserSearchMatch[];
  truncated: boolean;
  totalMatches: number;
  totalFiles: number;
}

export interface MobileVoiceTranscribeRequest {
  ossKey: string;
  mimeType?: string;
  fileName?: string;
  sourceLanguage?: string;
}

export interface MobileVoiceTranscribeResult {
  text: string;
  provider?: string;
  model?: string;
  audioBytes?: number;
}

export interface MobileActiveSessionSnapshot {
  sessionId: string;
  agentKind?: string;
  workDir?: string;
  capabilities?: unknown;
  isTurnRunning?: boolean;
}

export type MobileActiveSessionSnapshotResult = MobileActiveSessionSnapshot[] | {
  format: 'active-sessions-v2';
  sessions: MobileActiveSessionSnapshot[];
};

import type { MobileModelPrice, MobileModelPricingMap } from '@/session/coldStartProjectionTypes';
export type { MobileModelPrice, MobileModelPricingMap } from '@/session/coldStartProjectionTypes';

export interface MobileSessionModelPref {
  sessionId: string;
  agent: MobileAgentKind;
  providerId: string;
  model: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
}

export type MobileNewMakerDraftPref =
  | {
      agent: MobileAgentKind;
      providerId: string;
      modelId: string;
      active: false;
      effort?: string;
      fast?: boolean | 'ultrafast';
    }
  | {
      agent: MobileAgentKind;
      providerId: string;
      modelId: string;
      active: true;
      markModelChoice: boolean;
      effort?: string;
      fast?: boolean | 'ultrafast';
      modelGroup?: { type: 'route'; id: string } | null;
    }
  | {
      active: true;
      modelGroup: { type: 'route'; id: string } | null;
    };

export interface MobileNewMakerDefaults {
  worktreeEnabled?: boolean;
  worktreeMode?: import('@cindy/maker-shared/worktree-paths').WorktreeMode;
  selectedModelGroup?: { type: 'route'; id: string } | null;
  [key: string]: unknown;
}

export interface MobileWorktreeBranchPreferenceSnapshot {
  baseRepo: string;
  sourceBranch: string;
  revision: number;
}

export interface MobileWorktreeDetectCwdResult {
  isGitRepo: boolean;
  isInsideWorktree: boolean;
  gitInstalled: boolean;
  currentBranch?: string;
  repoRoot?: string;
  supportsRecoveryKeyDiscard?: boolean;
  supportsOnDemand?: boolean;
  recommendOnDemand?: boolean;
  supportsCheckout?: boolean;
}

export interface MobileWorktreeListBranchesResult {
  branches: string[];
  current: string;
  remoteDefaultBranch?: string;
  remoteBranches?: string[];
}

export interface MobileWorktreeMeta {
  sessionId: string;
  name: string;
  path: string;
  baseRepo: string;
  branch: string;
  sourceBranch: string;
  createdAt: string;
  recoveryKey?: string;
}

export type MobileWorktreeCreateResult =
  | { ok: true; meta: MobileWorktreeMeta }
  | {
      ok: false;
      error: {
        kind: string;
        message: string;
        hint?: string;
        rawStderr?: string;
      };
    };

export interface MobileMakerTransport {
  listComposerPlugins(workingDir?: string): Promise<ComposerPlugin[]>;
  predictNextPrompt(request: {
    sessionId: string;
    agentKind: MobileAgentKind | "acp";
    turnGen: number;
    completionRevision: number;
    cacheOnly?: boolean;
  }): Promise<{ prompt: string | null; retryable?: boolean }>;
  createSession(opts: CreateSessionOptions): Promise<CreateSessionResult>;
  createSessionAndEnqueue?(request: CreateSessionAndEnqueueRequest): Promise<CreateSessionAndEnqueueResult>;
  getCapabilities(agentKind: MobileAgentKind): Promise<unknown>;
  listAvailableAgents(): Promise<MobileAgentKind[]>;
  listPluginEngines(): Promise<MobilePluginEngine[]>;
  getPluginEngineUsage(key: string, sessionId?: string): Promise<GhostHarnessUsage | null>;
  refreshPluginEngines(): Promise<void>;
  listModelGroups(): Promise<unknown | null>;
  resolveModelGroup(request: {
    existingSession?: true;
    selection: { type: 'route'; id: string };
    context?: { hasImages?: boolean; effort?: string; taskEffort?: true; fastMode?: boolean | 'ultrafast' };
    location?: { agentDeviceId: string | null; sshHostId?: string };
  }): Promise<unknown>;
  commitModelGroupDecision(decisionId: string): Promise<void>;
  bindModelGroupSession(request: {
    sessionId: string;
    selection: { type: 'route'; id: string };
    route?: { agentKind: 'cc' | 'codex' | 'pi' | 'acp'; providerId: string; model: string; agentDeviceId?: string; accountId?: string };
    taskEffort?: boolean;
    taskEffortLevel?: string;
    deferSelection?: { effort?: string; taskEffort?: true; fastMode?: boolean | 'ultrafast'; location?: { agentDeviceId: string | null } };
  }): Promise<unknown>;
  unbindModelGroupSession(sessionId: string): Promise<{ unbound: boolean }>;
  getModelGroupSessionBinding(sessionId: string): Promise<unknown | null>;
  getModelGroupSwitchOffer(
    sessionId: string,
    options?: { providerGroupExhausted?: boolean; excludeCurrentModel?: boolean },
  ): Promise<unknown | null>;
  writeModelGroupRouteNote(request: { sessionId: string; note: Record<string, unknown> }): Promise<void>;
  getSessionTree(sessionId: string): Promise<unknown | null>;
  navigateSessionTree(
    sessionId: string,
    entryId: string,
    options?: { summarize?: boolean; customInstructions?: string },
  ): Promise<{ tree: unknown; draftText?: string; cancelled?: boolean } | null>;
  listProviders(retainedModel?: ProviderPickerModel, options?: { background?: boolean }): Promise<{
    deferredProviderIds?: string[];
    providers: ProviderView[];
    mobileBoundByok?: MobileBoundByokCatalog;
    providerOrder?: string[];
    modelVisibilityOverrides?: Record<string, boolean>;
  }>;
  requestProviderModelsAutoRefresh?(): Promise<void>;
  getSession(sessionId: string): Promise<RemoteSession>;
  confirmMissingCreationSession(sessionId: string, error: unknown): Promise<boolean>;
  prewarmSession(sessionId: string, createOpts: unknown): Promise<unknown>;
  createSideChat(sessionId: string, childId?: string): Promise<RemoteSession>;
  listSideChats(sessionId: string): Promise<Array<{ id: string }>>;
  searchConversations(
    request: ConversationSearchRequest,
  ): Promise<ConversationSearchResponse>;
  patchSessionMeta(
    sessionId: string,
    patch: SessionMetaPatch,
  ): Promise<RemoteSession>;
  dismissErrorMessage(sessionId: string, clientId: string): Promise<void>;
  ackInterruptedTurn(sessionId: string): Promise<void>;
  regenerateSessionTitle(sessionId: string): Promise<{ title: string | null }>;
  listMessages(
    sessionId: string,
    opts?: MessageListOptions,
  ): Promise<RemoteMessage[]>;
  readNavIndex(sessionId: string, opts?: MobileNavIndexPageOptions, cancelWhileQueued?: AbortSignal): Promise<unknown>;
  readHistoryView(
    sessionId: string,
    before?: string,
    cancelWhileQueued?: AbortSignal,
  ): Promise<HistoryViewPage<RemoteMessage>>;
  readWorkDetails(
    sessionId: string,
    ref: HistoryWorkReference,
    after?: string,
  ): Promise<HistoryDetailPage<RemoteMessage>>;
  setHistoryExpanded(
    sessionId: string,
    refs: readonly HistoryWorkReference[],
  ): Promise<void>;
  aroundMessages(
    sessionId: string,
    messageId: string,
    opts?: MessageAroundOptions,
  ): Promise<RemoteMessage[]>;
  aroundMessagesByClientId(
    sessionId: string,
    clientId: string,
    opts?: MessageAroundOptions,
  ): Promise<RemoteMessage[]>;
  dismissRestoredQuestions(sessionId: string, batch: string): Promise<boolean>;
  send(
    sessionId: string,
    message: string | { type: "user"; content: unknown },
    createOpts?: CreateSessionOptions,
    sendOpts?: SendOptions,
  ): Promise<{ accepted: true } | { accepted: false; reason?: string }>;
  listActiveSessions(): Promise<MobileActiveSessionSnapshotResult>;
  setModel(
    sessionId: string,
    model: string,
    providerId?: string,
    selection?: { effort: string | null; fastMode: boolean | 'ultrafast'; taskChoice?: true },
  ): Promise<{ deferred?: boolean; superseded?: boolean; effectiveEffort?: string } | undefined>;
  switchSessionAgent(
    sessionId: string,
    targetAgentKind: MobileAgentKind | "acp",
    model: string,
    providerId: string | null,
    effort?: string,
    fastMode?: boolean | 'ultrafast',
    options?: { agentDeviceId?: string | null },
  ): Promise<MobileSessionAgentSwitchResult>;
  getSessionAgentSwitchIntent(
    sessionId: string,
  ): Promise<MobileSessionAgentSwitchIntent | null>;
  setEffort(sessionId: string, effort: string, options?: { taskChoice?: true }): Promise<void>;
  setPermissionMode(sessionId: string, mode: string): Promise<void>;
  setPlanMode(sessionId: string, enabled: boolean): Promise<void>;
  setFastMode(sessionId: string, enabled: boolean | 'ultrafast'): Promise<void>;
  setExtraDirs(sessionId: string, dirs: string[]): Promise<void>;
  getModelPricing(): Promise<MobileModelPricingMap | null>;
  getAccountUsage(
    agentKind: MobileAgentKind,
    providerId?: string,
  ): Promise<unknown>;
  getSessionEstimatedValue(
    sessionId: string,
    options?: { includeBreakdown?: boolean; clientId?: string },
  ): Promise<{ totalValueMoney?: unknown; totalValueAmounts?: unknown[]; totalValueUsd?: number; costBreakdown?: unknown }>;
  getCodexRateLimits(providerId?: string): Promise<MobileCodexRateLimitsResult>;
  setCodexResetAutoUse(patch: Partial<CodexResetAutoUseSettings> | null, accountKey: string, providerId?: string): Promise<MobileCodexRateLimitsResult>;
  getSubscriptionUsage(
    kind: SubscriptionUsageKind,
    providerId?: string,
  ): Promise<unknown>;
  getClaudeSessionRoute(sessionId: string): Promise<unknown>;
  resetCodexRateLimits(
    idempotencyKey: string,
    providerId?: string,
  ): Promise<MobileCodexRateLimitResetResult>;
  getApiKeyPresent(): Promise<{ present: boolean }>;
  setSessionModelPref(pref: MobileSessionModelPref): Promise<void>;
  applyNewMakerDraftPref(pref: MobileNewMakerDraftPref): Promise<void>;
  getNewMakerDefaults(
    agentKind: MobileAgentKind,
  ): Promise<MobileNewMakerDefaults>;
  applyNewMakerWorktreePref(worktreeEnabled: boolean, mode?: "on-demand"): Promise<void>;
  getNewMakerWorktreeBranchPref(
    baseRepo: string,
  ): Promise<MobileWorktreeBranchPreferenceSnapshot | null>;
  applyNewMakerWorktreeBranchPref(
    baseRepo: string,
    sourceBranch: string,
  ): Promise<MobileWorktreeBranchPreferenceSnapshot>;
  worktree: {
    detectCwd(cwd: string): Promise<MobileWorktreeDetectCwdResult>;
    listBranches(baseRepo: string): Promise<MobileWorktreeListBranchesResult>;
    suggestName(baseRepo: string): Promise<{ name: string }>;
    create(req: {
      sessionId: string;
      baseRepo: string;
      name: string;
      sourceBranch: string;
      recoveryKey: string;
    }): Promise<MobileWorktreeCreateResult>;
    discardPrecreated(
      input:
        | { sessionId: string; path: string; recoveryKey?: never }
        | { sessionId: string; recoveryKey: string; path?: never },
    ): Promise<{ discarded: true; branchDeleted?: boolean }>;
    cancelPrecreated?(
      input:
        | { sessionId: string; path: string; recoveryKey?: never }
        | { sessionId: string; recoveryKey: string; path?: never },
    ): Promise<{ discarded: true; branchDeleted?: boolean }>;
    branchSyncStatus?(req: import('@/session/useMobileBranchSync').MobileBranchSyncRequest): Promise<import('@/session/useMobileBranchSync').MobileBranchSyncStatus>;
    syncBranch?(req: import('@/session/useMobileBranchSync').MobileBranchSyncRequest): Promise<import('@/session/useMobileBranchSync').MobileBranchSyncReply>;
    checkout?(req: import('@/session/useMobileCheckout').MobileCheckoutRequest): Promise<import('@/session/useMobileCheckout').MobileCheckoutReply>;
    restoreStatus?(sessionId: string): Promise<import('@/session/worktreeRestoreBannerModel').MobileWorktreeRestoreStatus>;
    restoreForSession?(sessionId: string): Promise<import('@/session/worktreeRestoreBannerModel').MobileWorktreeRestoreResult>;
  };
  listAgentCommands(
    agentKind: MobileAgentKind,
    opts?: { sessionId?: string; forceReload?: boolean },
  ): Promise<MobileAgentCommandListResult>;
  listDesktopCommands(): Promise<MobileDesktopCommandListResult>;
  learnStart(req: MobileLearnStartRequest): Promise<{ runId: string }>;
  listAgentSkills(
    agentKind: MobileAgentKind | "acp",
    opts: { workingDir?: string; forceReload?: boolean; sessionId?: string },
  ): Promise<MobileAgentSkillListResult>;
  scanAtResources(
    agentKind: MobileAgentKind,
    opts: { workingDir: string; cap?: number; query?: string },
  ): Promise<MobileAtResourceScanResult>;
  fetchRemoteMedia(
    url: string,
    opts?: MobileRemoteMediaFetchOptions,
  ): Promise<MobileRemoteMediaFetchResult>;
  transcribeVoice(
    input: MobileVoiceTranscribeRequest,
  ): Promise<MobileVoiceTranscribeResult>;
  recordVoiceDictionaryLearning(
    input: MobileVoiceDictionaryLearningRequest,
  ): Promise<MobileVoiceDictionaryLearningResult>;
  getVoiceDictionary(): Promise<MobileVoiceDictionarySnapshotResult>;
  getPendingInteractions(sessionId: string): Promise<PendingInteraction[]>;
  resolveInteraction(
    requestId: string,
    decision: Record<string, unknown>,
  ): Promise<{ accepted: boolean } | void>;
  getContextUsage(
    sessionId: string,
    createOpts?: Record<string, unknown>,
  ): Promise<unknown>;
  fork(
    sourceSessionId: string,
    messageClientId: string,
  ): Promise<RemoteSession>;
  getForkCapabilities(): Promise<{ forkRequestVersion?: number; historyHandoff?: boolean }>;
  requestFork(request: import('@cindy/maker-shared/fork-request').ForkRequest): Promise<import('@cindy/maker-shared/fork-request').ForkReceipt<RemoteSession>>;
  forkStripEncrypted(sourceSessionId: string): Promise<RemoteSession>;
  rewindPreview(
    sessionId: string,
    clientId: string,
  ): Promise<RewindPreviewPayload>;
  rewindCommit(
    sessionId: string,
    clientId: string,
    opts?: { allowFileRestore?: boolean; requireLatestUser?: boolean; confirmedBatchClientIds?: readonly string[] },
  ): Promise<RemoteSession>;
  deleteMessage(
    sessionId: string,
    clientId: string,
  ): Promise<{ sessionId: string; clientId: string; clientIds?: string[] }>;
  closeSession(sessionId: string): Promise<void>;
  orca: {
    listExecutionDevices(): Promise<unknown>;
    getCollabPolicy(workingDir: string | undefined, workspaceKind: 'project' | 'dialogue'): Promise<unknown>;
    enable(leadSessionId: string, options: MobileOrcaEnableOptions): Promise<MobileOrcaEnableResult>;
    disable(leadSessionId: string): Promise<unknown>;
    createWorker(input: MobileOrcaCreateWorkerInput): Promise<MobileOrcaCreateWorkerResult>;
    dispatchUiAssignment(
      leadSessionId: string,
      workerSessionId: string,
      initialTask: string,
      snapshotBeforeMs: number,
      waitForLeadHistory?: boolean,
    ): Promise<unknown>;
    listWorkers(leadSessionId: string): Promise<unknown>;
    getTeamByWorkerSession(workerSessionId: string): Promise<unknown>;
    switchFocus(leadSessionId: string, workerIdOrLabel: string): Promise<unknown>;
    idleWorker(leadSessionId: string, workerId: string): Promise<unknown>;
    acknowledgeDone(leadSessionId: string, workerId: string): Promise<unknown>;
    archiveWorker(leadSessionId: string, workerId: string): Promise<unknown>;
    updateWorker(input: MobileOrcaUpdateWorkerInput): Promise<unknown>;
    getCollaborationSettings(): Promise<unknown>;
    getWorkerRoles(): Promise<unknown>;
    applyWorkerRoles(mutation: OrcaWorkerRolesMutation): Promise<unknown>;
    workerPermissionPreference(request?: { kind: 'reset'; confirmedFullAccess: boolean }): Promise<unknown>;
  };
  clearSessionAttention(
    sessionId: string,
    intent: "explicit" | "passive",
    expectedCompletionToken?: string,
  ): Promise<void>;
  markSessionUnread(
    sessionId: string,
  ): Promise<{ marked: boolean; completionToken?: string }>;
  goal: {
    set(input: {
      sessionId: string;
      objective: string;
      limits?: MobileGoalLimitsInput;
    }): Promise<void>;
    clear(sessionId: string): Promise<void>;
    getStatus(sessionId: string): Promise<MobileGoalStatusPayload | null>;
    pause(sessionId: string): Promise<void>;
    resume(sessionId: string): Promise<void>;
    update(
      sessionId: string,
      patch: Partial<{ objective: string } & MobileGoalLimitsInput>,
    ): Promise<void>;
  };
  schedule: {
    listSidebarIndexRuns?(options?: { compact?: boolean }): Promise<{ runs?: unknown[]; inflightPolicies?: unknown[] }>;
    list(
      filter?: ScheduleListFilter,
      options?: { sessionBindings?: boolean; summaryOnly?: boolean },
    ): Promise<RemoteSchedule[]>;
    get(id: string, options?: { background?: boolean }): Promise<RemoteSchedule | null>;
    listTemplates(): Promise<RemoteScheduleTemplate[]>;
    createFromTemplate(
      input: RemoteScheduleCreateFromTemplateInput,
    ): Promise<RemoteSchedule>;
    create(input: RemoteScheduleWriteInput): Promise<RemoteSchedule>;
    update(
      id: string,
      patch: Partial<RemoteScheduleWriteInput>,
    ): Promise<RemoteSchedule>;
    listRuns(id: string, limit?: number): Promise<RemoteScheduleRun[]>;
    runNow(id: string): Promise<{ deferred?: boolean } | void>;
    pause(id: string): Promise<RemoteSchedule>;
    resume(id: string): Promise<RemoteSchedule>;
    delete(id: string): Promise<void>;
    getInflightCount(id: string): Promise<number>;
    markRunRead(runId: string): Promise<void>;
    markScheduleRunsRead(scheduleId: string): Promise<void>;
    deleteRun(runId: string): Promise<void>;
  };
  projectAutomation: {
    removeSchedule(input: { workingDir: string; id: string }): Promise<unknown>;
  };
  compactSession(
    sessionId: string,
    instructions?: string,
  ): Promise<{
    tokensBefore?: number;
    estimatedTokensAfter?: number;
    noop?: boolean;
  } | null>;
  input: {
    getProjection(sessionId: string): Promise<InputProjection>;
    enqueue(
      sessionId: string,
      item: QueuedRemoteMessage,
      opts?: { sendAtMs?: number; expectedClearBoundaryMs?: number | null; restoredQuestion?: boolean },
    ): Promise<InputProjection>;
    compact(sessionId: string): Promise<InputProjection>;
    steer(
      sessionId: string,
      item: QueuedRemoteMessage,
      opts?: { removeFromQueue?: boolean; touchUserSend?: boolean; restoredQuestion?: boolean },
    ): Promise<boolean>;
    stop(
      sessionId: string,
      opts?: { keepQueue?: boolean; pauseQueue?: boolean; expectedClearBoundaryMs?: number | null },
    ): Promise<InputProjection>;
    resume(sessionId: string, opts?: { resumeExecution?: boolean }): Promise<InputProjection>;
    retryImageDelivery(sessionId: string, imageId: string): Promise<void>;
    retryLastError(
      sessionId: string,
      opts?: { ownerConfirmed?: boolean; confirmedRecoveryClientId?: string; expectedTailRecoveryId?: string },
    ): Promise<InputProjection>;
    clearError(sessionId: string, opts?: { expectedTailRecoveryId?: string }): Promise<InputProjection>;
    cancelUsageLimitWait(sessionId: string): Promise<InputProjection>;
    remove(sessionId: string, clientId: string): Promise<InputProjection>;
    mutateUnsent(sessionId: string, mutation: UnsentInputMutation): Promise<InputProjection>;
    updateText(
      sessionId: string,
      clientId: string,
      newText: string,
      sessionRefs?: MobileSessionReference[],
      trustedContexts?: MobileSessionReferenceContext[],
      workingDir?: string,
      sessionRefDevices?: Readonly<Record<string, string>>,
    ): Promise<InputProjection>;
    updateContent(
      sessionId: string,
      clientId: string,
      item: QueuedRemoteMessage,
    ): Promise<InputProjection>;
    move(
      sessionId: string,
      clientId: string,
      targetIndex: number,
      anchor?: QueueMoveAnchor,
    ): Promise<InputProjection>;
    setExpanded(sessionId: string, expanded: boolean): Promise<InputProjection>;
    setInteractionLock(
      sessionId: string,
      lockId: string,
      locked: boolean,
    ): Promise<InputProjection>;
    setEditLock(
      sessionId: string,
      clientId: string,
      locked: boolean,
      editLockId?: string,
    ): Promise<InputProjection & { editLockId?: string }>;
    setHold(sessionId: string, clientId: string | null, opts?: { releaseClientId?: string }): Promise<InputProjection>;
    clearSession(sessionId: string): Promise<InputProjection>;
  };
  fs: {
    listDir(path: string, canonicalDirectory?: boolean): Promise<RemoteDirectoryListResult>;
    statPath(path: string): Promise<RemotePathStatResult>;
    mkdirP(path: string): Promise<{ resolvedPath: string }>;
    readTextFilePreview(
      path: string,
      options?: { allowFileTransfer?: boolean; signal?: AbortSignal; ssh?: RemoteMediaSshContext | null },
    ): Promise<RemoteTextFilePreviewResult>;
  };
  fileBrowser: {
    cacheScope: string;
    readBytes(
      workdir: string,
      relPath: string,
      signal?: AbortSignal,
      beforeInvoke?: () => Promise<unknown>,
      options?: {
        stream?: boolean;
        latest?: boolean;
        playback?: boolean;
        videoCompat?: FilePeerVideoCompat;
        skipCache?: boolean;
        retainBackground?: MobileRemoteMediaFetchOptions['retainBackground'];
        onProgress?: (uploaded: number, total: number) => void;
      },
    ): Promise<MobileRemoteMediaFetchResult>;
    caps(workdir: string): Promise<FileBrowserCapsResult>;
    listDir(
      workdir: string,
      relPath: string,
      opts?: { includeIgnored?: boolean; maxEntries?: number },
    ): Promise<unknown>;
    readFile(
      workdir: string,
      relPath: string,
      opts?: { acceptGzip?: boolean },
    ): Promise<FileBrowserReadFileResult>;
    stat(
      workdir: string,
      relPath: string,
    ): Promise<{ type: 'file' | 'directory'; size: number; mtimeMs: number }>;
    listAllFiles(
      workdir: string,
      cap?: number,
    ): Promise<FileBrowserListAllFilesResult>;
    searchCollect(
      workdir: string,
      query: string,
      opts?: { caseSensitive?: boolean; maxMatches?: number },
    ): Promise<FileBrowserSearchCollectResult>;
    thumbnail(
      workdir: string,
      relPath: string,
    ): Promise<FileBrowserThumbnailResult>;
    exportFileStart(
      workdir: string,
      relPath: string,
    ): Promise<FileBrowserExportStartResult>;
    exportFileStatus(
      workdir: string,
      transferId: string,
    ): Promise<FileBrowserExportStatusResult>;
  };
}

export interface MobileOrcaEnableOptions {
  modelGroup?: string;
  workerAgent: OrcaWorkerAgentKind | "acp";
  role?: string;
  label?: string;
  model?: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
  providerId?: string;
  delegateTask?: string;
  executionDeviceId?: string;
  workingDir?: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  followsWorkerPermissionDefault?: true;
  agentDeviceId?: string | null;
}

export interface MobileOrcaEnableResult {
  teamId?: string;
  workerSessionId?: string;
  workerId?: string;
  dispatched?: boolean;
}

export interface MobileOrcaCreateWorkerInput {
  modelGroup?: string;
  leadSessionId: string;
  role: string;
  label: string;
  agent: OrcaWorkerAgentKind | "acp";
  model?: string;
  effort?: string;
  fast?: boolean | 'ultrafast';
  providerId?: string;
  workerPermissionMode?: OrcaWorkerPermissionMode;
  followsWorkerPermissionDefault?: true;
  initialTask?: string;
  executionDeviceId?: string;
  workingDir?: string;
  agentDeviceId?: string | null;
}

export interface MobileOrcaCreateWorkerResult {
  ok?: boolean;
  workerId?: string;
  workerSessionId?: string;
  softLimitExceeded?: boolean;
}

export interface MobileOrcaUpdateWorkerInput {
  leadSessionId: string;
  workerId: string;
  role?: string;
  label?: string;
}

export type SessionMetaPatch = Partial<
  Pick<RemoteSession, "status" | "title" | "pinnedAt" | "snoozedUntil">
>;

const MOBILE_NAV_INDEX_CHANNEL = "local-db:messages:nav-index";
const UNREACHABLE_RETRY_WINDOW_MS = 4000;
export const MOBILE_MAKER_CHANNELS = MOBILE_REMOTE_INVOKE_CHANNELS;
function isStaleMaxBytesError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /超出取件大小上限|REMOTE_FILE_TOO_LARGE|FILE_TOO_LARGE/i.test(message);
}

const fileReferences = new Map<string, string>();
let fileReferencesOwner = '';

function tailRecoveryGuard(opts?: { expectedTailRecoveryId?: string }): { expectedTailRecoveryId?: string } {
  return opts?.expectedTailRecoveryId === undefined ? {} : { expectedTailRecoveryId: opts.expectedTailRecoveryId };
}

export function createMobileMakerTransport({
  deviceId,
  invoke,
  isCurrent,
}: MobileMakerTransportDeps): MobileMakerTransport {
  const fileOwner = getMobileAuthOwner();
  const callerIsCurrent = isCurrent;
  const fileIsCurrent = () =>
    isMobileAuthOwnerCurrent(fileOwner) && callerIsCurrent?.() !== false;
  isCurrent = fileIsCurrent;
  const fileCacheOwner = JSON.stringify([getActiveMobileSessionRealm(), fileOwner.accountId]);
  const referenceOwner = JSON.stringify([fileOwner.accountKey, fileOwner.generation]);
  if (fileReferencesOwner !== referenceOwner) { fileReferences.clear(); fileReferencesOwner = referenceOwner; }
  const getFileCache = async () => {
    if (!fileOwner.accountId || !fileIsCurrent()) return null;
    const { createPeerFileCache } = await import('./peerFileCache');
    return createPeerFileCache(fileCacheOwner);
  };
  const call = <T>(channel: string, args: unknown[] = [], cancelWhileQueued?: AbortSignal, background?: boolean): Promise<T> => {
    if (!deviceId)
      return Promise.reject(new Error("remote device id is required"));
    return cancelWhileQueued || background !== undefined
      ? invoke<T>(deviceId, channel, args, {
          ...(cancelWhileQueued ? { cancelWhileQueued } : {}),
          ...(background !== undefined ? { background } : {}),
        })
      : invoke<T>(deviceId, channel, args);
  };
  const fetchComposerPlugins = async (
    workingDir: string | undefined,
    opts?: { omitIcons?: boolean },
  ): Promise<ComposerPlugin[]> => {
    if (!isCurrent()) throw new Error('Plugin catalog read superseded');
    const legacyArgs = workingDir ? [workingDir] : [];
    const pendingIcons = hydrateComposerPluginIcons(fileOwner);
    const scope = captureComposerPluginCatalogScope(deviceId);
    const assertReadCurrent = () => {
      if (!isCurrent() || !scope.isConnectionCurrent()) throw new Error('Plugin catalog read superseded');
    };
    if (pendingIcons) {
      await pendingIcons;
      assertReadCurrent();
    }
    const request = isLegacyComposerPluginDevice(deviceId, fileOwner)
      ? null
      : prepareComposerPluginListRequest(deviceId, fileOwner, opts);
    let knownIconSnapshot = request?.knownIconSnapshot;
    let result: unknown;
    try {
      result = await call('ghosts:composer-list', request ? [workingDir ?? '', request.options] : legacyArgs);
    } catch (error) {
      if (!request || !isComposerPluginInvalidParamsError(error)) throw error;
      assertReadCurrent();
      knownIconSnapshot = undefined;
      result = await call('ghosts:composer-list', legacyArgs);
      assertReadCurrent();
      if (scope.isCatalogCurrent()) markLegacyComposerPluginDevice(deviceId, fileOwner);
    }
    assertReadCurrent();
    const parsed = composerPluginListSchema.parse(result);
    const resolved = resolveComposerPluginIcons(deviceId, parsed, fileOwner, knownIconSnapshot);
    if (scope.isCatalogCurrent()) rememberComposerPluginCommands(deviceId, workingDir, resolved, fileOwner);
    return resolved;
  };
  const listComposerPlugins = (workingDir?: string): Promise<ComposerPlugin[]> =>
    fetchComposerPlugins(workingDir);
  const expandPluginText = async (text: string, workingDir?: string): Promise<string> => {
    if (isSharedTaskPeer(deviceId) || !parseGhostCommandWord(text) || splitGhostDirective(text)) return text;
    const cached = readCachedComposerPluginCommands(deviceId, workingDir, fileOwner);
    if (cached) {
      if (!isCurrent()) throw new Error('Plugin catalog read superseded');
      return expandGhostCommand(text, cached);
    }
    try {
      return expandGhostCommand(text, await fetchComposerPlugins(workingDir, { omitIcons: true }));
    } catch (error) {
      if (isPluginCatalogUnsupportedError(error)) return text;
      throw error;
    }
  };
  const expandPluginItem = async (item: QueuedRemoteMessage): Promise<QueuedRemoteMessage> => {
    const text = await expandPluginText(item.text, item.workingDir);
    return text === item.text ? item : { ...item, text };
  };
  const fileOp = async <T>(args: Record<string, unknown>): Promise<T> => {
    if (isCurrent?.() === false) throw new Error("FILE_PEER_CANCELLED");
    const result = await call<T>("file-browser:remote-op", [args]);
    if (isCurrent?.() === false) throw new Error("FILE_PEER_CANCELLED");
    return result;
  };
  const files = createDeviceFileOperations(fileOp);
  const fetchMedia = (
    url: string,
    opts?: MobileRemoteMediaFetchOptions,
    fallback?: () => Promise<MobileRemoteMediaFetchResult>,
    stream = opts?.stream ?? true,
  ) => {
    const videoCompat = !isSharedTaskPeer(deviceId) ? opts?.videoCompat : undefined;
    const reusable = !isSharedTaskPeer(deviceId) && opts?.reusable === true;
    const cacheUrl = videoCompat ? `${url}\u0000videoCompat=${videoCompat}` : url;
    const peerPreview = opts?.preview
      ? parseFilePeerPreview(opts.preview)
      : opts?.thumbnail
        ? { maxWidth: FILE_PEER_PREVIEW_DEFAULT_WIDTH, format: "webp" as const }
        : undefined;
    const cachePlayback = !!opts?.playback && !opts.skipCache && !isScopedPeer(deviceId) && !isSharedTaskPeer(deviceId);
    const videoCache = cachePlayback ? getFileCache().catch(() => null) : undefined;
    const resolvePlaybackPreview = () =>
      opts?.adaptivePlayback && !videoCompat && !isSharedTaskPeer(deviceId)
        ? opts.adaptivePlayback === 'stalled'
          ? videoPreviewForStalledStart(deviceId, peerStreamPath(deviceId))
          : videoPreviewForRoute(deviceId, peerStreamPath(deviceId), peerStreamRtt(deviceId))
        : undefined;
    const cachedVideo = opts?.adaptivePlayback === 'stalled' ? undefined : videoCache?.then(async cache => {
      if (!cache) return;
      const complete = await cache.lookupVideo(deviceId, cacheUrl);
      if (complete) return complete;
      if (resolvePlaybackPreview()) return;
      if (peerStreamTransport(deviceId)) return cache.lookupVideoStart(deviceId, cacheUrl);
    }).catch(() => undefined);
    const canPrepareThumbnailMetadata = () => {
      try {
        return !new URLSearchParams(url.match(/^[^?#]*\?([^#]*)/)?.[1]).has("maxBytes");
      } catch {
        return false;
      }
    };
    let requestedVideoStart = false;
    const fetch = async (prepareOnly: boolean, metadataOnly = false, thumbnail = opts?.thumbnail, cacheValidation = false) => {
      if (!fileIsCurrent() || opts?.signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      await opts?.beforeFetch?.();
      if (!fileIsCurrent() || opts?.signal?.aborted) throw new Error('FILE_PEER_CANCELLED');
      const mediaStart = prepareOnly && metadataOnly && !cacheValidation && !peerPreview && !thumbnail && !isScopedPeer(deviceId)
        && peerStreamTransport(deviceId)
        ? opts?.playback ? 'video' : opts?.originalImage && !opts.skipCache && (!opts.revalidate || opts.originalCacheMiss) ? 'image' : undefined
        : undefined;
      if (mediaStart === 'video') requestedVideoStart = true;
      const inlineOriginal = mediaStart === 'image' && !isSharedTaskPeer(deviceId) && peerStreamPath(deviceId) === 'relay';
      const playbackPreview = mediaStart === 'video' ? resolvePlaybackPreview() : undefined;
      return call<DeviceFileResult>(DEVICE_LINK_MEDIA_FETCH_CHANNEL, [
        {
          url,
          prepareOnly,
          ...(metadataOnly && !isSharedTaskPeer(deviceId) ? { metadataOnly: true } : {}),
          ...(mediaStart ? { mediaStart } : {}),
          ...(inlineOriginal ? { inlineOriginal: true } : {}),
          ...(playbackPreview ? { playbackPreview } : {}),
          ...(opts?.skipCache ? { skipCache: true } : {}),
          ...(thumbnail ? { thumbnail: true } : {}),
          ...(videoCompat ? { videoCompat } : {}),
          ...(reusable && !prepareOnly ? { reusable: true } : {}),
        },
      ], mediaStart ? opts?.signal : undefined, inlineOriginal || undefined);
    };
    if (opts?.metadataOnly) return fetch(true, true, false, true);
    if (opts?.thumbnail && hasVideoCover(url)) {
      return fetch(true, true).then(cover => {
        if (!cover.inlineBase64 || !cover.mimeType.startsWith('image/')) throw new Error('VIDEO_COVER_UNAVAILABLE');
        return cover;
      });
    }
    const withDownload = (result: MobileRemoteMediaFetchResult): MobileRemoteMediaFetchResult => {
      if (stream || opts?.thumbnail || peerPreview || !result.ossKey || !validFileVersion(result.version)) return result;
      return { ...result, cacheDownload: async (downloadUrl, onProgress) => {
        const active = () => fileIsCurrent() && !opts?.signal?.aborted;
        if (!active()) throw new Error('FILE_PEER_CANCELLED');
        const cache = await getFileCache().catch(() => null);
        const local = await cache?.download(deviceId, cacheUrl, result, downloadUrl, active, opts?.signal, onProgress)
          .catch((error: unknown) => {
            if (error instanceof Error && error.message === 'DOWNLOAD_INTERRUPTED') throw error;
            return null;
          });
        if (!active()) {
          const uri = local && peerMediaUri(local);
          if (uri) releasePeerMedia(uri);
          throw new Error('FILE_PEER_CANCELLED');
        }
        return local ?? null;
      } };
    };
    const trace = opts?.thumbnail ? 0 : nextFileTrace();
    if (trace) opts?.onFileTrace?.(trace);
    const stage = <T>(
      name: string,
      run: () => Promise<T>,
      describe: (value: T) => Record<string, unknown>,
    ): Promise<T> => {
      if (!trace) return run();
      const startedAt = Date.now();
      return run().then(
        (value) => {
          mobileDebugLog("debug", "files", `remote read ${name}`, {
            trace,
            ms: Date.now() - startedAt,
            ...describe(value),
          });
          return value;
        },
        (error: unknown) => {
          if (error instanceof VideoPrefetchDeferred) throw error;
          mobileDebugLog("warn", "files", `remote read ${name} failed`, {
            trace,
            ms: Date.now() - startedAt,
            error: errorText(error),
          });
          throw error;
        },
      );
    };
    const describeResult = (result: DeviceFileResult) => ({
      size: result.size,
      mime: result.mimeType,
      transferRequired: result.transferRequired === true,
      inline: typeof result.inlineBase64 === "string",
      ...(result.playbackBase64 !== undefined ? { playbackPrefix: true, quality: result.playbackPreview ?? 'original' } : {}),
    });
    if (trace)
      mobileDebugLog("debug", "files", "remote read start", {
        trace,
        ext: mediaExtOf(url),
        stream,
      });
    const readLatestCopy = async () =>
      (await getFileCache())?.readLatest(deviceId, cacheUrl, () => fileIsCurrent() && !opts?.signal?.aborted) ?? null;
    const discard = (result: DeviceFileResult) => {
      const playback = peerMediaPlayback(result);
      if (playback) { void playback.close(); return; }
      const uri = peerMediaUri(result);
      if (uri) releasePeerMedia(uri);
      else if (
        isMobileAuthOwnerCurrent(fileOwner) &&
        typeof result.ossKey === "string" &&
        result.ossKey.length > 0
      )
        opts?.onDiscardOssKey?.(result.ossKey);
    };
    const orCopyWhenUnreachable = async (prepare: () => Promise<DeviceFileResult>): Promise<DeviceFileResult> => {
      const startedAt = Date.now();
      const linkMayReturn = () => Date.now() - startedAt < UNREACHABLE_RETRY_WINDOW_MS;
      try {
        return await prepare();
      } catch (error) {
        const copy = opts?.latest && !stream && !opts.skipCache && !isSharedTaskPeer(deviceId) && isTransientRemoteError(error)
          ? await readLatestCopy().catch(() => null)
          : null;
        if (!copy) throw error;
        if (!linkMayReturn()) return copy;
        try {
          const prepared = await withTransientRemoteRetry(prepare, {
            maxAttempts: isPeerAppNotRunningError(error) ? APP_NOT_RUNNING_MAX_RETRIES : 3,
            shouldRetry: linkMayReturn,
          });
          discard(copy);
          return prepared;
        } catch (retryError) {
          if (isTransientRemoteError(retryError)) return copy;
          discard(copy);
          throw retryError;
        }
      }
    };
    return stage(
      "result",
      () =>
        readDeviceFile({
          cacheFirst: stream || opts?.revalidate || opts?.latest || opts?.skipCache || opts?.thumbnail || peerPreview || isSharedTaskPeer(deviceId) ? undefined : {
            read: readLatestCopy,
            retain: async (result) => { await opts?.retainBackground?.(withDownload(result), fileIsCurrent); },
          },
          stream,
          peerStream: opts?.playback && !isSharedTaskPeer(deviceId) ? async metadata => {
            const current = () => fileIsCurrent() && !opts.signal?.aborted;
            const { playbackBase64, playbackOffset: _offset, ...file } = metadata;
            const hit = await cachedVideo;
            if (!current()) throw new Error('FILE_PEER_CANCELLED');
            const verified = !file.playbackPreview && hit && hit.version === file.version && hit.size === file.size && file.mimeType.startsWith('video/')
              ? hit : undefined;
            if (verified && 'isOpen' in verified && verified.isOpen()) {
              recordPeerMediaPlayback(file, verified);
              return file;
            }
            const prefix = verified && 'prefix' in verified ? verified.prefix : undefined;
            const { openPeerMediaStream } = await import("./peerMediaStream");
            const cache = await videoCache;
            const ranges = cache && !file.playbackPreview && file.mimeType.startsWith('video/')
              ? await cache.videoRanges(deviceId, cacheUrl, file).catch(() => undefined) : undefined;
            let reader: import('./peerMediaRead').FastMediaRead | undefined;
            let opened = false;
            try {
              if ((playbackBase64 !== undefined || prefix) && !isScopedPeer(deviceId)) {
                const { createPlaybackReader } = await import("./peerMediaRead");
                if (!current()) throw new Error('FILE_PEER_CANCELLED');
                reader = createPlaybackReader(deviceId, metadata, trace, current, (playbackRange, signal, background, dispatched, playbackDemand) =>
                  invoke<DeviceFileResult>(deviceId, DEVICE_LINK_MEDIA_FETCH_CHANNEL, [{
                    url, prepareOnly: true, metadataOnly: true, playbackRange,
                    ...(metadata.playbackPreview ? { playbackPreview: metadata.playbackPreview } : {}),
                    ...(videoCompat ? { videoCompat } : {}),
                  }], {
                    cancelWhileQueued: signal, noResultCache: true, playbackDemand, ...(background === false ? { background: false } : {}),
                    preSend: () => { if (!current()) throw new Error('FILE_PEER_CANCELLED'); dispatched?.(); },
                  }), ranges, prefix);
              }
              const result = await openPeerMediaStream(deviceId, url, file, fileIsCurrent, opts.signal, videoCompat, reader, ranges);
              opened = !!result;
              return result;
            } finally {
              if (!opened) { reader?.close(); ranges?.close(); }
            }
          } : undefined,
          inline: () => fetch(true),
          revalidate: () => fetch(true, true, false, true),
          isFallbackPreview: opts?.thumbnail && !fallback ? (result) =>
            !result.ossKey && result.version === undefined && result.mimeType === 'image/webp' &&
            typeof result.inlineBase64 === 'string' : undefined,
          inlineCache: opts?.thumbnail || peerPreview ? undefined : {
            read: async (metadata) => {
              const cache = await getFileCache();
              if (opts?.skipCache) {
                await cache?.invalidate(deviceId, cacheUrl);
                return null;
              }
              return cache?.readInline(deviceId, cacheUrl, metadata, () => isCurrent() && !opts?.signal?.aborted) ?? null;
            },
            store: async (result) => {
              const cache = await getFileCache();
              if (isCurrent() && !opts?.signal?.aborted) await cache?.storeInline(deviceId, cacheUrl, result);
            },
          },
          peerResultIsTransient: true,
          isCurrent,
          discard,
          signal: opts?.signal,
          prepare: cacheValidation => orCopyWhenUnreachable(async () => {
            const hit = await cachedVideo;
            const prepare = (validate?: boolean) => stage("prepare", () =>
              !stream && opts?.thumbnail && opts?.revalidate && !isSharedTaskPeer(deviceId) && canPrepareThumbnailMetadata()
                ? fetch(true, true, false, validate)
                : fetch(!opts?.thumbnail || (!stream && !isSharedTaskPeer(deviceId)), !opts?.thumbnail, opts?.thumbnail, validate), describeResult);
            const metadata = await prepare(cacheValidation || !!hit);
            const staleVideo = hit && (metadata.version !== hit.version || metadata.size !== hit.size);
            const lateStream = !hit && !cacheValidation && opts?.playback && !requestedVideoStart
              && !peerPreview && !isScopedPeer(deviceId) && metadata.mimeType.startsWith('video/')
              && metadata.playbackBase64 === undefined;
            if (metadata.transferRequired && (staleVideo || lateStream) && peerStreamTransport(deviceId)) return prepare(false);
            return metadata;
          }),
          peer: (metadata) =>
            !isSharedTaskPeer(deviceId) && metadata.size <= FILE_PEER_MAX_BYTES
              ? stage(
                  "direct",
                  () => tryMobilePeerFile(
                    deviceId,
                    url,
                    opts?.signal,
                    trace || undefined,
                    opts?.skipCache || opts?.yieldsToReads ? {
                      ...metadata,
                      ...(opts.skipCache ? { skipCache: true } : {}),
                      ...(opts.yieldsToReads ? { yieldsToReads: true } : {}),
                    } : metadata,
                    opts?.onProgress,
                    peerPreview,
                    videoCompat,
                  ),
                  (result) => ({ hit: result !== null }),
                )
              : stream || opts?.skipCache || opts?.thumbnail || peerPreview
                ? Promise.resolve(null)
                : getFileCache()
                    .then((cache) => cache?.read(deviceId, cacheUrl, metadata,
                      () => fileIsCurrent() && !opts?.signal?.aborted) ?? null)
                    .catch(() => null),
          fallback: (prepared) => {
            if (opts?.playback && opts.videoUploadRequested?.() === false) throw new VideoPrefetchDeferred();
            if (!fallback || isSharedTaskPeer(deviceId)) {
              try { opts?.onProgress?.(0, 0); } catch { }
            }
            if (!stream && !fallback && !peerPreview && !opts?.thumbnail && !videoCompat && !isScopedPeer(deviceId)
              && opts?.onFileExportStart && prepared.supportsFileExport && validFileVersion(prepared.version)) {
              return stage('upload', () => exportAbsoluteMediaFile(
                request => call(DEVICE_LINK_MEDIA_FETCH_CHANNEL, [request]),
                url, prepared, fileIsCurrent, opts,
              ), describeResult);
            }
            return stage("upload", !isSharedTaskPeer(deviceId) && fallback ? fallback : () => fetch(false), describeResult);
          },
        }),
      (result) => ({
        route: peerMediaPlayback(result)
          ? "peer-stream"
          : peerMediaUri(result)
            ? "direct"
            : typeof result.inlineBase64 === "string"
              ? "inline"
              : "upload",
        size: result.size,
      }),
    ).then(withDownload);
  };

  return {
    listComposerPlugins,
    createSession: (opts) => call("maker:create-session", [opts]),
    createSessionAndEnqueue: async (request) => {
      const expanded = await expandPluginItem(request.firstMessage as unknown as QueuedRemoteMessage);
      if (!isCurrent()) throw new Error('Message enqueue superseded');
      return trackSessionStart(request.id, expanded.clientId, () =>
        call<CreateSessionAndEnqueueResult>(CREATE_SESSION_AND_ENQUEUE_CHANNEL, [{
          ...request,
          firstMessage: expanded as unknown as Record<string, unknown>,
        }]), (result) => result?.status === 'archived' || result?.status === 'deleted' || isInputHeldByHost(result?.projection));
    },
    getCapabilities: (agentKind) => {
      if (!isCurrent()) return Promise.reject(new Error("Capabilities read superseded"));
      return fetchAgentCapabilities(deviceId, agentKind, () => {
        if (!isCurrent()) throw new Error("Capabilities read superseded");
        return call("maker:get-capabilities", [agentKind]);
      });
    },
    listAvailableAgents: () => call('maker:list-available-agents', []),
    listPluginEngines: () =>
      call<unknown>("maker:list-plugin-engines", [])
        .then(normalizePluginEngines)
        .catch((error: unknown) => {
          if (isPluginCatalogUnsupportedError(error)) return [];
          throw error;
        }),
    listModelGroups: () =>
      call<unknown>("model-groups:get", [{ includeSourceRoutes: true }])
        .catch((error: unknown) => {
          const reason = formatRemoteError(error).replace(/^\[IPC_ERROR\]\s*/, '').trim();
          if (/^\[UNSUPPORTED_CAPABILITY\](?:\s|$)/.test(reason)
            || /^\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\] channel 'model-groups:get' not allowed remotely$/.test(reason)
            || reason === "[NOT_FOUND] no local IPC handler for channel 'model-groups:get'") return null;
          throw error;
        }),
    resolveModelGroup: (request) => call<unknown>("model-groups:resolve", [request]),
    commitModelGroupDecision: async (decisionId) => { await call("model-groups:commit", [decisionId]); },
    bindModelGroupSession: (request) => call<unknown>("model-groups:bind-session", [request]),
    unbindModelGroupSession: (sessionId) =>
      call<{ unbound: boolean }>("model-groups:unbind-session", [{ sessionId }])
        .catch((error: unknown) => {
          if (isPluginCatalogUnsupportedError(error)) return { unbound: false };
          throw error;
        }),
    getModelGroupSessionBinding: (sessionId) =>
      call<unknown | null>("model-groups:get-session-binding", [{ sessionId }])
        .catch((error: unknown) => {
          if (isPluginCatalogUnsupportedError(error)) return null;
          throw error;
        }),
    getModelGroupSwitchOffer: (sessionId, options) =>
      call<unknown | null>("model-groups:switch-offer", [{
        sessionId,
        ...(options?.providerGroupExhausted ? { providerGroupExhausted: true } : {}),
        ...(options?.excludeCurrentModel ? { excludeCurrentModel: true } : {}),
      }])
        .catch((error: unknown) => {
          if (isPluginCatalogUnsupportedError(error)) return null;
          throw error;
        }),
    writeModelGroupRouteNote: async (request) => { await call("model-groups:route-note", [request]); },
    getPluginEngineUsage: async (key, sessionId) => {
      if (isSharedTaskPeer(deviceId) || !isCurrent()) return null;
      const read = pluginUsageReader.read(fileOwner, deviceId, sessionId ? `${key}|task:${sessionId}` : key, () =>
        isCurrent() ? call<unknown>("maker:get-plugin-engine-usage", sessionId ? [key, { sessionId }] : [key]) : undefined);
      const snapshot = await read.result;
      return isCurrent() ? snapshot : null;
    },
    refreshPluginEngines: () =>
      call<unknown>("maker:refresh-plugin-engines", []).then(() => undefined, () => undefined),
    getSessionTree: (sessionId) => call("maker:get-session-tree", [sessionId]),
    navigateSessionTree: (sessionId, entryId, options) =>
      call("maker:navigate-session-tree", [sessionId, entryId, options]),
    listProviders: (retainedModel, options) => call("maker:provider:list", mobileProviderPickerListArgs(deviceId, retainedModel), undefined, options?.background),
    requestProviderModelsAutoRefresh: () =>
      call<unknown>("maker:provider:models-auto-refresh", ["model-selector-open"]).then(() => undefined),
    getSession: (sessionId) => call("local-db:sessions:get", [sessionId]),
    async confirmMissingCreationSession(sessionId, error) {
      if (!(error instanceof Error) || error.message !== 'session not found' || 'code' in error
        || isScopedPeer(deviceId) || !fileIsCurrent()) return false;
      const status = await call(SESSION_DELETE_STATUS_CHANNEL, [sessionId]);
      return fileIsCurrent() && status === null;
    },
    prewarmSession: (sessionId, createOpts) =>
      call("maker:session:prewarm", [sessionId, createOpts]),
    createSideChat: (sessionId, childId) => call("maker:side-chat:v1", childId ? [{ parentSessionId: sessionId, childId }] : [sessionId]),
    listSideChats: (sessionId) => call("maker:side-chat:list:v1", [sessionId]),
    searchConversations: (request) =>
      call("local-db:conversations:search", [request]),
    patchSessionMeta: (sessionId, patch) =>
      call("local-db:sessions:patch-meta", [sessionId, patch]),
    dismissErrorMessage: (sessionId, clientId) =>
      call("local-db:messages:dismiss-error", [sessionId, clientId]),
    ackInterruptedTurn: (sessionId) =>
      call("local-db:sessions:ack-interrupted", [sessionId]),
    regenerateSessionTitle: (sessionId) =>
      call("maker:regenerate-title", [{ sessionId }]),
    listMessages: (sessionId, opts) =>
      call("local-db:messages:list", [sessionId, opts]),
    readNavIndex: (sessionId, opts, cancelWhileQueued) => {
      const hasOpts = opts && (opts.before !== undefined || opts.clearedAtMs !== undefined || opts.limit !== undefined);
      return call(MOBILE_NAV_INDEX_CHANNEL, hasOpts ? [sessionId, opts] : [sessionId], cancelWhileQueued);
    },
    readHistoryView: (sessionId, before, cancelWhileQueued) =>
      call("local-db:messages:view", [sessionId, { before, lazyDetails: true, workLines: true }], cancelWhileQueued),
    readWorkDetails: (sessionId, ref, after) =>
      call("local-db:messages:work-details", [sessionId, ref, { after }]),
    setHistoryExpanded: (sessionId, refs) =>
      call("local-db:messages:view-intent", [sessionId, refs]),
    aroundMessages: (sessionId, messageId, opts) =>
      call("local-db:messages:around", [sessionId, messageId, opts]),
    aroundMessagesByClientId: (sessionId, clientId, opts) =>
      call("local-db:messages:around-client-id", [sessionId, clientId, opts]),
    dismissRestoredQuestions: (sessionId, batch) =>
      call("agent-island:completion-action", [sessionId, "dismiss-restored-questions", batch]),
    send: async (sessionId, message, createOpts, sendOpts) => {
      const delivery = pendingGhostCardFormDelivery(JSON.stringify([deviceId, sessionId]));
      if (delivery && !await delivery) throw new Error((await import('@/i18n')).i18n.t('plugins.formSyncFailed'));
      const content = typeof message === 'string' ? message : message.content;
      const first = Array.isArray(content) ? content[0] : undefined;
      const head = typeof content === 'string' ? content
        : first?.type === 'text' && typeof first.text === 'string' ? first.text : null;
      if (head && parseGhostCommandWord(head) && !splitGhostDirective(head) && !isSharedTaskPeer(deviceId)) {
        const workingDir = createOpts?.workingDir ?? (await call<RemoteSession>('local-db:sessions:get', [sessionId]))?.workingDir;
        const text = await expandPluginText(head, workingDir ?? undefined);
        message = typeof message === 'string' ? text : {
          ...message,
          content: Array.isArray(content) ? [{ ...first, text }, ...content.slice(1)] : text,
        };
      }
      if (!isCurrent()) throw new Error('Message send superseded');
      return call("maker:send", [sessionId, message, createOpts, sendOpts]);
    },
    listActiveSessions: () => call("maker:list-active", [{ summary: true, snapshotVersion: 2 }]),
    setModel: async (sessionId, model, providerId, selection) => {
      const wireArgs = selection
        ? [sessionId, model, providerId ?? null, null, selection]
        : providerId
          ? [sessionId, model, providerId]
          : [sessionId, model];
      const result = await call<
        { deferred?: boolean; superseded?: boolean; effectiveEffort?: string } | undefined
      >("maker:set-model", wireArgs);
      if (
        result !== null &&
        typeof result === "object" &&
        ("contextWindowConfirmationRequired" in result ||
          "contextTokensForConfirmation" in result)
      ) {
        throw Object.assign(
          new Error(
            "remote model-window confirmation is unsupported; runtime selection was not changed",
          ),
          { code: "PRECONDITION_FAILED" },
        );
      }
      return result;
    },
    switchSessionAgent: (
      sessionId,
      targetAgentKind,
      model,
      providerId,
      effort,
      fastMode,
      options,
    ) =>
      call(
        "maker:switch-session-agent",
        options?.agentDeviceId !== undefined
          ? [
              sessionId,
              targetAgentKind,
              model,
              providerId,
              effort ?? null,
              fastMode ?? null,
              { agentDeviceId: options.agentDeviceId },
            ]
          : [sessionId, targetAgentKind, model, providerId, effort, fastMode],
      ),
    getSessionAgentSwitchIntent: (sessionId) =>
      call("maker:get-session-agent-switch-intent", [sessionId]),
    setEffort: (sessionId, effort, options) =>
      call("maker:set-effort", options?.taskChoice ? [sessionId, effort, { taskChoice: true }] : [sessionId, effort]),
    setPermissionMode: (sessionId, mode) =>
      call("maker:set-permission-mode", [sessionId, mode]),
    setPlanMode: (sessionId, enabled) =>
      call("maker:set-plan-mode", [sessionId, enabled]),
    setFastMode: (sessionId, enabled) =>
      call("maker:set-fast-mode", [sessionId, enabled]),
    setExtraDirs: (sessionId, dirs) =>
      call("maker:set-extra-dirs", [sessionId, dirs]),
    getModelPricing: () => call("maker:usage:model-pricing"),
    getAccountUsage: async (agentKind, providerId) => {
      const result = await call<unknown>(
        "maker:usage:account",
        providerId ? [agentKind, providerId] : [agentKind],
      );
      if (
        providerId &&
        providerId !== "openai" &&
        result &&
        (result as { providerId?: string }).providerId !== providerId
      )
        throw new Error("PRECONDITION_FAILED: Account scope unsupported");
      return result;
    },
    getSessionEstimatedValue: (sessionId, options) =>
      call("local-db:messages:estimatedSessionValue", [sessionId, ...(options ? [options] : [])]),
    getCodexRateLimits: async (providerId) => {
      const result = await call<MobileCodexRateLimitsResult>(
        "maker:usage:codex-rate-limits",
        providerId ? [providerId] : undefined,
      );
      if (
        providerId &&
        providerId !== "openai" &&
        result.providerId !== providerId
      )
        throw new Error("PRECONDITION_FAILED: Account scope unsupported");
      return result;
    },
    setCodexResetAutoUse: async (patch, accountKey, providerId) => {
      const result = await call<MobileCodexRateLimitsResult>('maker:usage:codex-reset-auto-use', [patch, accountKey, providerId ?? 'openai']);
      if (result.providerId !== (providerId ?? 'openai') || result.autoUse?.accountKey !== accountKey)
        throw new Error('PRECONDITION_FAILED: Account scope changed');
      return result;
    },
    getSubscriptionUsage: async (kind, providerId) => {
      const scoped =
        providerId && providerId !== NATIVE_SUBSCRIPTION_DEFAULT_PROVIDER_IDS[kind];
      const result = await call<unknown>(
        SUBSCRIPTION_USAGE_CHANNELS[kind],
        scoped ? [providerId] : undefined,
      );
      if (
        scoped &&
        result &&
        (result as { providerId?: string }).providerId !== providerId
      )
        throw new Error("PRECONDITION_FAILED: Account scope unsupported");
      return result;
    },
    getClaudeSessionRoute: (sessionId) =>
      call("maker:claude-session-route:get", [sessionId]),
    resetCodexRateLimits: async (idempotencyKey, providerId) => {
      const result = await call<MobileCodexRateLimitResetResult>(
        "maker:usage:codex-rate-limit-reset",
        providerId ? [idempotencyKey, providerId] : [idempotencyKey],
      );
      if (
        providerId &&
        providerId !== "openai" &&
        result.providerId !== providerId
      )
        throw new Error("PRECONDITION_FAILED: Account scope unsupported");
      return result;
    },
    getApiKeyPresent: () => call("maker:api-key:present"),
    setSessionModelPref: (pref) => call("maker:set-session-model-pref", [pref]),
    applyNewMakerDraftPref: (pref) =>
      call("maker:apply-new-maker-draft-pref", [pref]),
    getNewMakerDefaults: (agentKind) =>
      call("maker:get-new-maker-defaults", [agentKind]),
    predictNextPrompt: (request) => call('maker:predict-prompt', [request]),
    applyNewMakerWorktreePref: (worktreeEnabled, mode) =>
      call("maker:apply-new-maker-worktree-pref", [{
        worktreeEnabled,
        ...(worktreeEnabled && mode === "on-demand" ? { worktreeMode: mode } : {}),
      }]),
    getNewMakerWorktreeBranchPref: (baseRepo) =>
      call("maker:get-new-maker-worktree-branch-pref", [{ baseRepo }]),
    applyNewMakerWorktreeBranchPref: (baseRepo, sourceBranch) =>
      call("maker:apply-new-maker-worktree-branch-pref", [
        { baseRepo, sourceBranch },
      ]),
    worktree: {
      detectCwd: (cwd) => call("worktree:detect-cwd", [{ cwd }]),
      listBranches: (baseRepo) =>
        call("worktree:list-branches", [{ baseRepo }]),
      suggestName: (baseRepo) => call("worktree:suggest-name", [{ baseRepo }]),
      create: (req) => call("worktree:create", [req]),
      discardPrecreated: (input) =>
        call("worktree:discard-precreated", [input]),
      cancelPrecreated: (input) =>
        call("worktree:cancel-precreated", [input]),
      branchSyncStatus: (req) => call("worktree:branch-sync-status", [req]),
      syncBranch: (req) => call("worktree:sync-branch", [req]),
      checkout: (req) => call("worktree:checkout", [req]),
      restoreStatus: (sessionId) => call("worktree:restore-status", [sessionId]),
      restoreForSession: (sessionId) =>
        call("worktree:restore-for-session", [sessionId]),
    },
    listAgentCommands: (agentKind, opts) =>
      call("maker:list-agent-commands", opts ? [agentKind, opts] : [agentKind]),
    listDesktopCommands: () => call("maker:list-desktop-commands", []),
    learnStart: (req) => call("learn:start", [req]),
    listAgentSkills: (agentKind, opts) =>
      call("maker:list-agent-skills", [agentKind, opts]),
    scanAtResources: (agentKind, opts) =>
      call("maker:scan-at-resources", [agentKind, opts]),
    fetchRemoteMedia: fetchMedia,
    transcribeVoice: (input) =>
      call(DEVICE_LINK_VOICE_TRANSCRIBE_CHANNEL, [input]),
    recordVoiceDictionaryLearning: (input) =>
      call(DEVICE_LINK_VOICE_DICTIONARY_LEARNING_CHANNEL, [input]),
    getVoiceDictionary: () =>
      call(DEVICE_LINK_VOICE_DICTIONARY_GET_CHANNEL, []),
    getPendingInteractions: (sessionId) =>
      call("maker:get-pending-interactions", [sessionId]),
    resolveInteraction: (requestId, decision) =>
      call("maker:resolve-interaction", [requestId, decision]),
    getContextUsage: (sessionId, createOpts) =>
      call("maker:get-context-usage", [sessionId, createOpts]),
    fork: (sourceSessionId, messageClientId) =>
      call("maker:fork", [sourceSessionId, messageClientId]),
    getForkCapabilities: () => call('maker:fork', [{ action: 'capabilities' }]),
    requestFork: (request) => call('maker:fork', [request]),
    forkStripEncrypted: (sourceSessionId) =>
      call("maker:fork-strip-encrypted", [sourceSessionId]),
    rewindPreview: (sessionId, clientId) =>
      call("maker:rewind:preview", [sessionId, clientId]),
    rewindCommit: (sessionId, clientId, opts) =>
      call(
        "maker:rewind:commit",
        opts ? [sessionId, clientId, opts] : [sessionId, clientId],
      ),
    deleteMessage: (sessionId, clientId) =>
      call("maker:message:delete", [sessionId, clientId]),
    closeSession: (sessionId) => call("maker:close-session", [sessionId]),
    orca: {
      listExecutionDevices: () => call(ORCA_EXECUTION_DEVICES_CHANNEL),
      getCollabPolicy: (workingDir, workspaceKind) =>
        call("maker:plugins:get-state", ["collab", workingDir, workspaceKind]),
      enable: (leadSessionId, options) =>
        call("maker:session:enable-orca", [leadSessionId, options]),
      disable: (leadSessionId) => call("maker:session:disable-orca", [leadSessionId]),
      createWorker: (input) => call("maker:worker:create", [input]),
      dispatchUiAssignment: (
        leadSessionId,
        workerSessionId,
        initialTask,
        snapshotBeforeMs,
        waitForLeadHistory = false,
      ) =>
        call("maker:worker:dispatch-ui-assignment", [
          leadSessionId,
          workerSessionId,
          initialTask,
          snapshotBeforeMs,
          waitForLeadHistory,
        ]),
      listWorkers: (leadSessionId) =>
        call("local-db:orca-workflows:list-workers-by-lead", [leadSessionId]),
      getTeamByWorkerSession: (workerSessionId) =>
        call("local-db:orca-workflows:get-by-worker-session", [workerSessionId]),
      switchFocus: (leadSessionId, workerIdOrLabel) =>
        call("maker:worker:switch-focus", [{ leadSessionId, workerIdOrLabel }]),
      idleWorker: (leadSessionId, workerId) =>
        call("maker:worker:idle", [{ leadSessionId, workerId }]),
      acknowledgeDone: (leadSessionId, workerId) =>
        call("maker:worker:acknowledge-done", [{ leadSessionId, workerId }]),
      archiveWorker: (leadSessionId, workerId) =>
        call("maker:worker:archive", [{ leadSessionId, workerId }]),
      updateWorker: (input) => call("maker:worker:update", [input]),
      getCollaborationSettings: () =>
        isScopedPeer(deviceId) ? Promise.resolve(null) : call("maker:collaboration-settings:get"),
      getWorkerRoles: () => call(ORCA_WORKER_ROLES_GET),
      applyWorkerRoles: (mutation) => call(ORCA_WORKER_ROLES_APPLY, [mutation]),
      workerPermissionPreference: (request) => call(ORCA_WORKER_PERMISSION_PREFERENCE, request ? [request] : []),
    },
    clearSessionAttention: (sessionId, intent, expectedCompletionToken) =>
      call(
        "notification:clear-session-attention",
        expectedCompletionToken ? [sessionId, intent, expectedCompletionToken] : [sessionId, intent],
      ),
    markSessionUnread: (sessionId) =>
      call("notification:mark-session-unread", [sessionId]),
    goal: {
      set: (input) => {
        const goal: GoalStartMeta = { objective: input.objective.trim() };
        if (input.limits) {
          if (input.limits.maxTurns !== undefined) goal.maxTurns = input.limits.maxTurns;
          if (input.limits.noProgressLimit !== undefined) goal.noProgressLimit = input.limits.noProgressLimit;
          if (input.limits.budgetTokens !== undefined) goal.budgetTokens = input.limits.budgetTokens;
        }
        const meta: SessionStartMeta = { deviceId, goal };
        return trackSessionStart(input.sessionId, goalStartId(input.sessionId),
          () => call("maker:goal:set", [input]), () => false, meta);
      },
      clear: (sessionId) => call("maker:goal:clear", [sessionId]),
      getStatus: (sessionId) => call("maker:goal:get-status", [sessionId]),
      pause: (sessionId) => call("maker:goal:pause", [sessionId]),
      resume: (sessionId) => call("maker:goal:resume", [sessionId]),
      update: (sessionId, patch) =>
        call("maker:goal:update", [{ sessionId, patch }]),
    },
    schedule: {
      listSidebarIndexRuns: (options) =>
        call(
          "maker:schedule:list-sidebar-index-runs",
          options ? [options] : [],
        ),
      list: (filter, options) =>
        call(
          "maker:schedule:list",
          options ? [filter ?? null, options] : filter ? [filter] : [],
        ),
      get: (id, options) => call("maker:schedule:get", [id], undefined, options?.background),
      listTemplates: () => call("maker:schedule:list-templates"),
      createFromTemplate: (input) => {
        if (input.overrides?.preRunHook !== null) return call("maker:schedule:create-from-template", [input]);
        const { preRunHook: _empty, ...overrides } = input.overrides;
        return call("maker:schedule:create-from-template", [{ ...input, overrides }]);
      },
      create: (input) => call("maker:schedule:create", [input]),
      update: (id, patch) => call("maker:schedule:update", [id, patch]),
      listRuns: (id, limit) => call("maker:schedule:list-runs", [id, limit]),
      runNow: (id) => call("maker:schedule:run-now", [id]),
      pause: (id) => call("maker:schedule:pause", [id]),
      resume: (id) => call("maker:schedule:resume", [id]),
      delete: (id) => call("maker:schedule:delete", [id]),
      getInflightCount: (id) => call("maker:schedule:get-inflight-count", [id]),
      markRunRead: (runId) => call("maker:schedule:mark-run-read", [runId]),
      markScheduleRunsRead: (scheduleId) =>
        call("maker:schedule:mark-schedule-runs-read", [scheduleId]),
      deleteRun: (runId) => call("maker:schedule:delete-run", [runId]),
    },
    projectAutomation: {
      removeSchedule: (input) =>
        call("maker:project-automation:remove-schedule", [input]),
    },
    compactSession: (sessionId, instructions) =>
      call(
        "maker:compact-session",
        instructions === undefined ? [sessionId] : [sessionId, instructions],
      ),
    input: {
      getProjection: (sessionId) =>
        call("maker:input:get-projection", [sessionId]),
      enqueue: async (sessionId, item, opts) => {
        const expanded = await expandPluginItem(item);
        if (!isCurrent()) throw new Error('Message enqueue superseded');
        const enqueue = () => call<InputProjection>("maker:input:enqueue", [sessionId, expanded, opts]);
        return expanded.held ? enqueue() : trackSessionStart(sessionId, expanded.clientId, enqueue, isInputHeldByHost);
      },
      compact: (sessionId) => call("maker:input:compact", [sessionId]),
      steer: async (sessionId, item, opts) => {
        const expanded = await expandPluginItem(item);
        if (!isCurrent()) throw new Error('Message steer superseded');
        return call("maker:input:steer", [sessionId, expanded, opts]);
      },
      stop: (sessionId, opts) => {
        const stopRequestId = Math.floor(Math.random() * 0x1_0000_0000).toString(16).padStart(8, '0');
        mobileDebugLog("info", "device-link", "explicit stop sent", { request: stopRequestId });
        cancelSessionStart(sessionId);
        return call("maker:input:stop", [sessionId, { ...opts, stopRequestId }]);
      },
      resume: (sessionId, opts) => call("maker:input:resume", opts === undefined ? [sessionId] : [sessionId, opts]),
      retryImageDelivery: (sessionId, imageId) => call("maker:images:retry", [sessionId, imageId]),
      retryLastError: (sessionId, opts) => {
        const confirmedRecoveryClientId = typeof opts?.confirmedRecoveryClientId === "string"
          ? opts.confirmedRecoveryClientId.trim()
          : undefined;
        const retryOpts = {
          ...(opts?.ownerConfirmed === true && confirmedRecoveryClientId ? { ownerConfirmed: true, confirmedRecoveryClientId } : {}),
          ...tailRecoveryGuard(opts),
        };
        return call("maker:input:retry-last-error", Object.keys(retryOpts).length ? [sessionId, retryOpts] : [sessionId]);
      },
      clearError: (sessionId, opts) => {
        const guard = tailRecoveryGuard(opts);
        return call("maker:input:clear-error", "expectedTailRecoveryId" in guard ? [sessionId, guard] : [sessionId]);
      },
      cancelUsageLimitWait: (sessionId) =>
        call("maker:input:cancel-usage-limit-wait", [sessionId]),
      remove: (sessionId, clientId) => {
        cancelSessionStart(sessionId, clientId);
        return call("maker:input:remove", [sessionId, clientId]);
      },
      mutateUnsent: (sessionId, unsentInput) =>
        call("maker:input:remove", [sessionId, null, { unsentInput }]),
      updateText: async (
        sessionId,
        clientId,
        newText,
        sessionRefs,
        trustedContexts,
        workingDir,
        sessionRefDevices,
      ) => {
        const text = await expandPluginText(newText, workingDir);
        if (!isCurrent()) throw new Error('Message update superseded');
        if (text !== newText) {
          throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] Plugin edits require update-content'), { code: 'CHANNEL_NOT_ALLOWED' });
        }
        return call(
          "maker:input:update-text",
          sessionRefDevices !== undefined
            ? [sessionId, clientId, text, sessionRefs ?? [], trustedContexts ?? [], { sessionRefDevices }]
            : sessionRefs
            ? [sessionId, clientId, text, sessionRefs, trustedContexts]
            : [sessionId, clientId, text],
        );
      },
      updateContent: async (sessionId, clientId, item) => {
        const expanded = await expandPluginItem(item);
        if (!isCurrent()) throw new Error('Message update superseded');
        return call("maker:input:update-content", [sessionId, clientId, expanded]);
      },
      move: (sessionId, clientId, targetIndex, anchor) =>
        call("maker:input:move", anchor ? [sessionId, clientId, targetIndex, anchor] : [sessionId, clientId, targetIndex]),
      setExpanded: (sessionId, expanded) =>
        call("maker:input:set-expanded", [sessionId, expanded]),
      setInteractionLock: (sessionId, lockId, locked) =>
        call("maker:input:set-interaction-lock", [sessionId, lockId, locked]),
      setEditLock: (sessionId, clientId, locked, editLockId) =>
        call("maker:input:set-edit-lock", editLockId
          ? [sessionId, clientId, locked, { editLockId }]
          : [sessionId, clientId, locked]),
      setHold: (sessionId, clientId, opts) =>
        call("maker:input:set-hold", opts?.releaseClientId ? [sessionId, clientId, opts] : [sessionId, clientId]),
      clearSession: (sessionId) =>
        call("maker:input:clear-session", [sessionId]),
    },
    fs: {
      listDir: (path, canonicalDirectory) => call("fs:list-dir", [canonicalDirectory ? { path, canonicalDirectory } : { path }]),
      statPath: (path) => call("fs:stat-path", [{ path }]),
      mkdirP: (path) => call("fs:mkdir-p", [{ path }]),
      readTextFilePreview: (filePath, options) =>
        call("text-file:read-preview", [{ filePath, ...(options?.allowFileTransfer ? { allowFileTransfer: true } : {}) }]),
    },
    fileBrowser: {
      cacheScope: JSON.stringify([fileOwner.accountKey, deviceId]),
      readBytes: async (workdir, relPath, signal, beforeInvoke, options) => {
        assertFileReadActive(signal);
        const retryOp = <T>(args: Record<string, unknown>) =>
          withTransientRemoteRetry(async () => {
            assertFileReadActive(signal);
            await beforeInvoke?.();
            assertFileReadActive(signal);
            return fileOp<T>(args);
          });
        const referenceKey = JSON.stringify([referenceOwner, deviceId, workdir, relPath]);
        const knownUrl = fileReferences.get(referenceKey);
        const videoCompat = !isSharedTaskPeer(deviceId) ? options?.videoCompat : undefined;
        const exportOptions =
          videoCompat || options?.stream === true || options?.skipCache
            ? {
                ...(videoCompat ? { videoCompat } : {}),
                ...(options?.stream === true ? { reusable: true } : {}),
                ...(options?.skipCache ? { skipCache: true } : {}),
              }
            : undefined;
        const fallback = () =>
          exportDeviceFile(retryOp, workdir, relPath, signal, options?.onProgress, exportOptions);
        const fetchOptions: MobileRemoteMediaFetchOptions = {
          signal,
          beforeFetch: beforeInvoke,
          retainBackground: options?.retainBackground,
          ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
          ...(options?.latest ? { latest: true } : {}),
          ...(options?.playback ? { playback: true } : {}),
          ...(videoCompat ? { videoCompat } : {}),
          ...(options?.stream === true ? { reusable: true } : {}),
          ...(options?.skipCache ? { skipCache: true } : {}),
        };
        let staleReferenceError: unknown;
        if (knownUrl && !isSharedTaskPeer(deviceId)) {
          try {
            return await fetchMedia(knownUrl, fetchOptions, fallback, options?.stream ?? false);
          } catch (error) {
            if (
              !signal?.aborted &&
              /[?&]maxBytes=/.test(knownUrl) &&
              isStaleMaxBytesError(error)
            ) {
              staleReferenceError = error;
              if (fileReferences.get(referenceKey) === knownUrl) {
                fileReferences.delete(referenceKey);
              }
            } else {
              throw error;
            }
          }
        }
        if (!staleReferenceError) {
          const caps = await retryOp<{ fileRead?: boolean }>({
            op: "caps",
            workdir,
          });
          assertFileReadActive(signal);
          if (!caps.fileRead && !isSharedTaskPeer(deviceId)) {
            mobileDebugLog("debug", "files", "file export without direct read", {
              reason: "host-lacks-file-read",
            });
            return fallback();
          }
        }
        const reference = await retryOp<{
          ok: boolean;
          url: string;
          message?: string;
        }>({ op: "fileUrl", workdir, relPath });
        assertFileReadActive(signal);
        if (!reference.ok)
          throw new Error(reference.message ?? "FILE_READ_FAILED");
        if (staleReferenceError && reference.url === knownUrl) {
          throw staleReferenceError;
        }
        if (staleReferenceError && knownUrl) {
          const staleCacheUrl = videoCompat ? `${knownUrl}\u0000videoCompat=${videoCompat}` : knownUrl;
          void getFileCache()
            .then((cache) => cache?.invalidate(deviceId, staleCacheUrl))
            .catch(() => undefined);
        }
        if (fileIsCurrent()) {
          fileReferences.delete(referenceKey);
          fileReferences.set(referenceKey, reference.url);
          while (fileReferences.size > 512) {
            const oldest = fileReferences.keys().next().value;
            if (oldest === undefined) break;
            fileReferences.delete(oldest);
          }
        }
        return fetchMedia(reference.url, fetchOptions, fallback, options?.stream ?? false);
      },
      caps: (workdir) =>
        call("file-browser:remote-op", [{ op: "caps", workdir }]),
      listDir: (workdir, relPath, opts) =>
        files.listDir({ workdir, relPath, ...opts }),
      readFile: (workdir, relPath, opts) =>
        files.readFile({
          workdir,
          relPath,
          ...(opts?.acceptGzip ? { acceptGzip: true } : {}),
        }),
      stat: (workdir, relPath) =>
        call("file-browser:remote-op", [{ op: "stat", workdir, relPath }]),
      listAllFiles: (workdir, cap) =>
        call("file-browser:remote-op", [
          { op: "listAllFiles", workdir, ...(cap ? { cap } : {}) },
        ]),
      searchCollect: (workdir, query, opts) =>
        call("file-browser:remote-op", [
          {
            op: "searchCollect",
            workdir,
            query,
            ...(opts?.caseSensitive ? { caseSensitive: true } : {}),
            ...(opts?.maxMatches ? { maxMatches: opts.maxMatches } : {}),
          },
        ]),
      thumbnail: (workdir, relPath) =>
        call("file-browser:remote-op", [{ op: "thumbnail", workdir, relPath }]),
      exportFileStart: (workdir, relPath) =>
        call("file-browser:remote-op", [
          { op: "exportFileStart", workdir, relPath },
        ]),
      exportFileStatus: (workdir, transferId) =>
        call("file-browser:remote-op", [
          { op: "exportFileStatus", workdir, transferId },
        ]),
    },
  };
}
import type { UnsentInputMutation } from '@cindy/device-link';
