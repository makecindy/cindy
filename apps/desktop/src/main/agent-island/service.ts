import { DeferredSessionCompletions } from './deferredSessionCompletions.js';
import { scheduleUnrefDeadline } from '../utils/scheduleDeadline.js';
import { toSessionActivity } from './sessionActivitySnapshot.js';
import { retireReadMobileNotifications, retireAnsweredMobileNotifications } from '../device-link/notificationDismissalHost.js';
import { app, dialog, ipcMain, screen, BrowserWindow, type Display, type OpenDialogOptions, type WebContents } from 'electron';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { release as getOsRelease } from 'node:os';
import { TASK_ACTIVITY_SNAPSHOT } from '@cindy/device-link';
import { taskInboxWakeAt } from '@cindy/maker-shared/live-task-priority';
import { keepInboxCountedTasks, projectHostTaskActivity, type StartupInterruptedTask } from '../device-link/taskActivity.js';
import { getCurrentDbClientSnapshot, onCurrentDbClientInstalled } from '../localDb/client/current.js';
import { readSessionInboxFacts, readSessionInboxFactsBatch } from '../localDb/sessionInboxFacts.js';
import { verifyRestoredAsyncQuestions } from '../localDb/restoredAsyncQuestions.js';
import { notifyRestoredQuestionsChanged } from './restoredQuestionEvents.js';
import { parseAskUserFollowUpClientId, RESTORED_QUESTION_ALREADY_ANSWERED } from '@cindy/maker-shared/interaction';
import { InboxFactsCache } from './inboxFactsCache.js';
import { SESSION_ACTIVITY_CHANNEL, type SessionActivityPayload } from '@cindy/device-link';
import {
  isTerminalAgentErrorEvent,
  type AgentEvent,
  type InteractionDecision,
  type InteractionRequest,
} from '@cindy/maker-core';
import type { SchedulerEvent } from '@cindy/maker-scheduler';
import { BRAND_NAME } from '@cindy/maker-shared/branding';
import {
  isSessionRightStatusWaitingOrError,
  resolveSessionRightStatus,
  type SessionActivitySnapshot,
  type SessionActivityTransition,
} from '@cindy/maker-shared/session-activity';
import { describeSessionPermissionScope } from '@cindy/maker-shared/permission-suggestion-scope';
import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { isRealAutomationOrigin } from '@cindy/maker-shared/message-source';
import {
  isProductTurnCompletionTailEvent,
  isTurnContinuationBoundaryEvent,
} from '@cindy/maker-shared/turn-continuation';
import type { ApplicationMenuCommand } from '../../shared/applicationMenuCommands.js';

import {
  clearSessionAttention as clearAppBadgeSessionAttention,
  hasSessionAttention as hasAppBadgeSessionAttention,
} from '../appBadgeService.js';
import {
  buildSessionDeepLink,
  focusAppWindow,
  openMainWindowChatMessage,
  openMainWindowSession,
  sendWindowDeepLink,
} from '../deepLink.js';
import {
  findSecondaryWindowForGroupChat,
  findSecondaryWindowForSession,
  isPrewarmedSecondaryWindow,
  isSecondaryAppWindow,
  queueSecondaryWindowBootGroupNavigation,
  updateSecondaryWindowVisibleSessions,
} from '../secondaryWindowRegistry.js';
import { groupChatIslandId, type AgentIslandGroupChatInput } from './groupChat.js';
import { getAgentIslandService, setAgentIslandService } from './current.js';
import {
  AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL,
  AGENT_ISLAND_MAX_RESIZABLE_WIDTH,
  AGENT_ISLAND_GET_DISPLAY_OPTIONS_CHANNEL,
  AGENT_ISLAND_PREVIEW_SOUND_CHANNEL,
  AGENT_ISLAND_SCREEN_EDGE_GUTTER,
  AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL,
  AGENT_ISLAND_SET_ENABLED_CHANNEL,
  AGENT_ISLAND_SET_MASCOT_SKIN_CHANNEL,
  AGENT_ISLAND_SET_LIVE_ACTIVITY_CHANNEL,
  AGENT_ISLAND_GET_LIVE_ACTIVITY_SUPPORT_CHANNEL,
  AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL,
  AGENT_ISLAND_SET_REMOTE_SESSIONS_CHANNEL,
  AGENT_ISLAND_SET_SIDEBAR_VISIBILITY_CHANNEL,
  AGENT_ISLAND_SET_COMPANION_CHATS_CHANNEL,
  AGENT_ISLAND_READ_COMPANION_CHAT_CHANNEL,
  parseAgentIslandCompanionChats,
  parseAgentIslandSidebarVisibility,
  type AgentIslandCompanionChatInput,
  type AgentIslandSidebarVisibilityFallbackRules,
  type AgentIslandSidebarVisibilitySnapshot,
  AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL,
  AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL,
  AGENT_ISLAND_SELECT_SOUND_FILE_CHANNEL,
  DEFAULT_AGENT_ISLAND_DISPLAY_TARGET,
  DEFAULT_AGENT_ISLAND_MASCOT_SKIN,
  cloneAgentIslandDisplayTarget,
  cloneAgentIslandSoundSettings,
  createDefaultAgentIslandDisplayConfig,
  createEmptyAgentIslandPillSnapshot,
  getAgentIslandDefaultContentWidth,
  getAgentIslandMinimumContentWidth,
  isAgentIslandMascotSkin,
  isAgentIslandSoundChoice,
  computeAgentIslandSystemIslandDefaultCenterXRatio,
  isAgentIslandSoundId,
  isAgentIslandSupportedPlatform,
  isSilentAgentIslandSoundChoice,
  hasAgentIslandNotificationSound,
  normalizeAgentIslandDisplayTarget,
  normalizeAgentIslandSoundChoice,
  normalizeAgentIslandSoundSettings,
  normalizeAgentIslandSoundVolume,
  parseAgentIslandRemoteSessions,
  snapAgentIslandCompactHardwareContentWidth,
  AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL,
  AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL,
  AGENT_ISLAND_RESTORED_QUESTION_CARDS_CHANNEL,
  type AgentIslandDisplayOption,
  type AgentIslandDisplayState,
  type AgentIslandPillSnapshot,
  type AgentIslandQuotaItem,
  type AgentIslandRemoteSessionInput,
  type AgentIslandCompanionSnapshot,
  type AgentIslandSessionActivity,
  type AgentIslandSessionSnapshot,
  type AgentIslandDisplayTarget,
  type AgentIslandMascotSkin,
  type AgentIslandStrings,
  type AgentIslandSoundChoice,
  type AgentIslandSoundEvent,
  type AgentIslandSoundSettings,
  type AgentIslandScreenLayoutMetrics,
} from '../../shared/agentIsland.js';
import { getSessionRowSnapshot, patchSessionMetaInDb } from '../localDb/ipc/sessions.js';
import { isPersistedOrcaWorkerSessionSync, isSessionHiddenSync, isSessionNotificationsMutedSync } from '../localDb/sessionFlagRegistry';
import { isKnownOrcaWorkerSession } from '../maker-ipc/orcaManualInterrupt.js';
import { shouldNotifyAgentIslandForSession } from './notificationPolicy.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { confirmIslandArchive } from './archiveConfirmation.js';
import { AgentIslandLiveActivity, agentIslandLiveActivityStateFromPill } from './liveActivity.js';
import {
  isAwayCoverActive,
  onAwayCoverChange,
  isLocalPrivacyScreenActive,
  onLocalPrivacyScreenChange,
} from '../remote-desktop/privacyScreenPresence.js';
import { playAgentIslandSoundWithAfplay } from './soundFallback.js';
import { remoteInvoke } from '../device-link/index.js';
import { bindingStore } from '../im/binding.js';
import { setAgentIslandCompanionChangeSink } from '../localDb/agentIslandSessionPatch.js';
import {
  companionAvatarHasArtwork,
  companionAvatarThumbnail,
  companionSnapshotWithoutArtwork,
  readAgentIslandCompanion,
  type AgentIslandCompanionIdentity,
} from './companionIdentity.js';
import { createLogger } from '../logger.js';
import { getResolvedMainLocale, t, tCount } from '../i18n.desktop.js';
import { isAppContentWindow, isFocusedAppContentWindow } from '../windowFocusClassifier.js';
import {
  acknowledgeAgentIslandSessionRead,
  agentIslandCompletionToken,
  readAgentIslandUnreadTerminalStamp,
  applyAgentIslandEvent,
  syncAgentIslandGroupChat,
  revealAgentIslandGroupChat,
  applyAgentIslandInteractionDismissed,
  applyAgentIslandInteractionRequest,
  applyAgentIslandUserPrompt,
  buildAgentIslandDisplayState,
  buildAgentIslandTaskOverview,
  buildLocalAgentIslandTaskOverview,
  buildRestoredUnreadTaskOverview,
  buildAllSessionActivitySnapshots,
  readSessionActivityFlags,
  buildDeviceSessionActivitySnapshots,
  canResolveOnAgentIsland,
  closeAgentIslandSessionPreservingUnread,
  completeAgentIslandSessionWithoutAttention,
  createAgentIslandUserPromptRollbackToken,
  createAgentIslandState,
  dismissAgentIslandActiveReveal,
  dismissAgentIslandRollbackInteraction,
  getAgentIslandCompletionToken,
  getNextAgentIslandTimerAt,
  hasAgentIslandSessionAttention,
  hydrateAgentIslandManualUnread,
  isAgentIslandManualUnread,
  isAgentIslandDeviceSession,
  isAgentIslandPendingFocusAck,
  isAgentIslandSessionDisplaySuppressed,
  markAgentIslandSessionAttention,
  markAgentIslandSessionManualUnread,
  requestAgentIslandManualCollapse,
  requestAgentIslandManualExpand,
  patchAgentIslandMetadata,
  removeAgentIslandSession,
  resetAgentIslandState,
  resumeAgentIslandBackgroundWork,
  rollbackAgentIslandUserPrompt,
  requestAgentIslandSessionFocus,
  setAgentIslandAppFocused,
  setAgentIslandLayoutDragActive,
  setAgentIslandMeasuredContentHeight,
  setAgentIslandPointerZones,
  setAgentIslandPluginEngineBrandLookup,
  setAgentIslandSessionBackgroundWork,
  setAgentIslandSessionDisplaySuppressed,
  setAgentIslandSessionScopeDescriber,
  setAgentIslandSessionSidebarHidden,
  setAgentIslandStrings,
  setAgentIslandToolWording,
  setAgentIslandVisibleSession,
  syncAgentIslandDeviceSessions,
  type AgentIslandDeviceSessionEvent,
  type AgentIslandPluginEngineBrandLookup,
  type AgentIslandUserPromptRollbackToken,
} from './state.js';
import { createLocalizedToolRowWording } from './toolWording.js';
import {
  type AgentIslandDisplayIdentity,
  type AgentIslandLayoutPreference,
  computeAgentIslandCarrierSize,
  computeAgentIslandWindowBounds,
} from './geometry.js';
import {
  MacAgentIslandNativeHost,
  type AgentIslandNativeFrame,
  type AgentIslandNativeScreenMetrics,
} from './MacAgentIslandNativeHost.js';
import { AGENT_ISLAND_DISPLAY_CONFIG } from './displayConfig.js';
import {
  readAgentIslandDetachedLayoutPreferences,
  readAgentIslandLayoutPreferences,
  writeAgentIslandLayoutPreference,
  writeAgentIslandLayoutPreferences,
} from './layoutPreferenceStore.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { tapWindowBroadcast, getSafeDataOwnerPushStamp } from '../device-link/broadcast-tap.js';
import { hasTaskChangeListener, publishTaskChange } from '../localDb/taskEvents.js';
import { taskStateActivityChanged } from './sessionActivityChanges.js';
import {
  beginProtectedFolderCheck,
  detectProtectedFolderEperms,
  endProtectedFolderCheck,
  markEpermGuidanceShown,
  openFolderPrivacySettings,
  probeProtectedFolderAccess,
  releaseEpermGuidance,
  type ProtectedFolderKind,
} from '../file-access/permissions.js';
import { SessionActivityRelay } from './sessionActivityRelay.js';
import { SilencedRelayHoldRegistry } from './silencedRelayHold.js';
import { isSilencedSchedulerTurn } from '../scheduler-host/silent-output.js';
import { isEventMarkedSilentCompletion } from '../maker-ipc/turnNotificationState.js';
import {
  isLocalSessionHiddenByFallbackRules,
  readAgentIslandSessionSidebarFacts,
  type AgentIslandSessionSidebarFacts,
} from './sidebarFacts.js';
import {
  readManualUnreadStore,
  writeManualUnreadStore,
  type PersistedManualUnreadEntry,
} from './manualUnreadStore.js';
import { readPublishedPluginHarness } from '../cindy-brain/pluginHarnesses.js';
import { listPendingAsyncQuestions, registerCompletedUnreadHandoff, takeUnreadHandoff, writeCompletedUnreadHandoff, type AwaitingQuestionCard } from './completedUnreadHandoff.js';
import { dbToMakerEngineKind, isDbEngineKind } from '../../shared/agentKindConversion.js';
import type { MarkSessionUnreadResult } from '../../shared/sessionAttention.js';

const log = createLogger('agent-island');
const HARDWARE_NOTCH_CENTER_TOLERANCE_PX = 2;
const SILENCED_COMPLETION_CLEAR_MS = 2_000;
const LAYOUT_PREFERENCE_WRITE_DEBOUNCE_MS = 150;
const STREAMING_PREVIEW_PUBLISH_DEBOUNCE_MS = 200;
const REMOTE_DAEMON_CLOSED_REASON = 'remote_daemon_closed';
const REMOTE_AUTH_ERROR_FALLBACK_MS = 30_000;
const ISLAND_ENTRY_ALERT_TTL_MS = 60_000;
const MAX_ISLAND_ENTRY_SESSION_ID_LENGTH = 128;
const REMOTE_COMPANION_ARTWORK_RETRY_MS = 60_000;
const MAX_ISLAND_ENTRY_ID_LENGTH = 32;

interface AgentIslandSessionMeta {
  sessionId: string;
  agentKind?: string;
  providerId?: string | null;
  workingDir?: string | null;
  projectDir?: string | null;
  workspaceKind?: string | null;
}

interface AgentIslandCachedMetadata {
  title: string | null;
  agentKind?: string | null;
  providerId?: string | null;
  workingDir: string | null;
  projectDir?: string | null;
  workspaceKind: string | null;
  source?: string | null;
  companion?: AgentIslandCompanionIdentity | null;
}

interface AgentIslandPermissionAction {
  requestId: string;
  action: 'allow' | 'allowForSession' | 'deny';
}

interface AgentIslandUserPromptDebugMeta {
  source?: string;
  clientId?: string;
  notifiedAt?: number;
  replacesCurrentTurn?: boolean;
  origin?: AgentEvent['turnOrigin'];
}

export interface AgentIslandServiceDeps {
  getMainWindow: () => BrowserWindow | null;
  nativeHost?: AgentIslandNativeRenderer;
  liveActivity?: AgentIslandLiveActivity | null;
  isPlannedRemoteDaemonClose?: (sessionId: string) => boolean;
  onSessionActivityChange?: (activity: readonly AgentIslandSessionActivity[]) => void;
  onDeviceSessionEvent?: (event: AgentIslandDeviceSessionEvent) => void;
  playSoundWithoutHelper?: (sound: AgentIslandSoundChoice, volume: number) => void;
  readSessionSidebarFacts?: (sessionId: string) => Promise<AgentIslandSessionSidebarFacts | null>;
  getManualUnreadStorageScope?: () => { userDataDir: string; ownerId: string } | null;
  lookupPluginEngine?: AgentIslandPluginEngineBrandLookup;
}

interface AgentIslandNativeRenderer {
  readonly failed: boolean;
  readonly available?: boolean;
  readonly headless?: boolean;
  prepare?(): void;
  publish(
    state: AgentIslandDisplayState,
    frameOrFrames: AgentIslandNativeFrame | AgentIslandNativeFrame[],
    statesByDisplayId?: Record<string, AgentIslandDisplayState>,
  ): boolean;
  playSound?(sound: AgentIslandSoundChoice, volume?: number): boolean;
  suspend?(): void;
}

type AgentIslandPermissionDecision = Extract<InteractionDecision, { kind: 'permission' }>;

const HEADLESS_AGENT_ISLAND_NATIVE_HOST: AgentIslandNativeRenderer = {
  failed: false,
  headless: true,
  publish: () => true,
  playSound: () => true,
  suspend: () => undefined,
};

export { getAgentIslandService };

export function initAgentIslandService(deps: AgentIslandServiceDeps): AgentIslandService | null {
  const existing = getAgentIslandService();
  if (existing) return existing;
  const supportsNativeIsland = isAgentIslandSupportedPlatform(process.platform, getOsRelease());
  const liveActivity = deps.liveActivity
    ?? (supportsNativeIsland && process.platform === 'darwin' ? new AgentIslandLiveActivity({ appName: BRAND_NAME }) : null);
  const service = new AgentIslandService({
    ...deps,
    nativeHost: deps.nativeHost ?? (supportsNativeIsland ? undefined : HEADLESS_AGENT_ISLAND_NATIVE_HOST),
    liveActivity,
    playSoundWithoutHelper: deps.playSoundWithoutHelper ?? (liveActivity ? playAgentIslandSoundWithAfplay : undefined),
  });
  setAgentIslandService(service);
  if (supportsNativeIsland) app.on('will-quit', onAwayCoverChange(() => service.refreshCoverVisibility()));
  if (liveActivity) {
    liveActivity.setSuppressed(isLocalPrivacyScreenActive());
    const stopPrivacyWatch = onLocalPrivacyScreenChange((active) => liveActivity.setSuppressed(active));
    app.on('browser-window-focus', () => liveActivity.notifyWindowVisible());
    app.on('will-quit', () => {
      stopPrivacyWatch();
      liveActivity.dispose();
    });
  }
  setAgentIslandCompanionChangeSink({
    companionChanged: (botId) => service.handleCompanionProfileChanged(botId),
    groupChanged: (groupId) => service.handleBotGroupChanged(groupId),
    inboxFactsChanged: (sessionId, turnInboxPolicy) =>
      service.handleSessionInboxFactsChanged(sessionId, turnInboxPolicy),
  });
  service.registerDeviceSessionIpc();
  if (supportsNativeIsland) {
    service.registerIpc();
  } else {
    service.setEnabled(false);
  }
  return service;
}

function sessionActivitySnapshotsEqual(
  left: AgentIslandSessionActivity,
  right: AgentIslandSessionActivity,
): boolean {
  return left.sessionId === right.sessionId
    && left.completionToken === right.completionToken
    && left.workingPhase === right.workingPhase
    && left.phase === right.phase
    && left.currentTurnActive === right.currentTurnActive
    && left.recordStatus === right.recordStatus
    && left.startedAtMs === right.startedAtMs
    && left.lastActivityAtMs === right.lastActivityAtMs
    && left.errorOccurredAtMs === right.errorOccurredAtMs
    && left.currentActionSummary === right.currentActionSummary
    && left.interactionKind === right.interactionKind
    && left.attention === right.attention
    && left.workflow?.key === right.workflow?.key
    && left.workflow?.label === right.workflow?.label
    && left.workflow?.waitingOn === right.workflow?.waitingOn
    && left.turnGeneration === right.turnGeneration
    && left.gracefulStopState === right.gracefulStopState
    && left.source === right.source;
}

function canonicalSessionActivity(
  activity: AgentIslandSessionActivity,
): SessionActivitySnapshot {
  const { compactDetail: _compactDetail, summaryFormat: _summaryFormat, ...snapshot } = activity;
  return {
    ...snapshot,
    workflow: snapshot.workflow ? { ...snapshot.workflow } : null,
  };
}

function isOrcaWorkerForActivity(sessionId: string): boolean {
  return isKnownOrcaWorkerSession(sessionId) || isPersistedOrcaWorkerSessionSync(sessionId);
}

interface AgentIslandOrcaWorkerSource {
  leadOf(workerSessionId: string): Promise<string | null>;
  runningRemoteLeads(): Iterable<string>;
}

let orcaWorkerSource: AgentIslandOrcaWorkerSource | null = null;

export function registerAgentIslandOrcaWorkerSource(source: AgentIslandOrcaWorkerSource | null): void {
  orcaWorkerSource = source;
}

function isLocalActivitySuppressed(sessionId: string): boolean {
  return isSessionNotificationsMutedSync(sessionId)
    || !shouldNotifyAgentIslandForSession(AGENT_ISLAND_DISPLAY_CONFIG, isOrcaWorkerForActivity(sessionId));
}

export class AgentIslandService {
  private attentionCount = 0;
  private readonly attentionCountListeners = new Set<(count: number) => void>();
  private readonly taskOverviewListeners = new Set<() => void>();
  private readonly sessionActivityListeners = new Set<
    (transition: SessionActivityTransition) => void
  >();
  private sessionActivitySubscriptionCursor = new Map<string, AgentIslandSessionActivity>();
  private readonly state = createAgentIslandState();
  private companionChats = new Map<string, {
    input: AgentIslandCompanionChatInput;
    companion: AgentIslandCompanionSnapshot;
    token: string;
  }>();
  private readonly nativeHost: AgentIslandNativeRenderer;
  private readonly headless: boolean;
  private publishTimer: (() => void) | null = null;
  private readonly metadataCache = new Map<string, AgentIslandCachedMetadata>();
  private readonly metadataLoading = new Set<string>();
  private readonly routePatchEpoch = new Map<string, number>();
  private readonly inboxFacts = new InboxFactsCache({
    read: readSessionInboxFactsBatch,
    databaseEpoch: () => getCurrentDbClientSnapshot()?.clientEpoch,
    refresh: () => { this.collectTaskOverview(Date.now(), { loadMissing: false }); },
    onChanged: () => {
      this.notifyTaskOverview();
      this.publishSessionActivityRelay();
    },
    onReadFailed: (error, detail) => log.warn('session inbox facts load failed', { ...detail, error: describeErrorChain(error) }),
    onReadRecovered: (detail) => log.info('session inbox facts load recovered', detail),
  });
  private inboxWakeTimer: ReturnType<typeof setTimeout> | undefined;
  private sidebarVisibility: {
    hiddenSessionIds: Set<string>;
    knownSessionIds: Set<string>;
    taskCreatedOnlyHiddenSessionIds: Set<string>;
    fallbackRules: AgentIslandSidebarVisibilityFallbackRules;
  } | null = null;
  private readonly sidebarFacts = new Map<string, AgentIslandSessionSidebarFacts | null>();
  private readonly sidebarFactsLoading = new Set<string>();
  private sidebarFactsEpoch = 0;
  private readonly remoteCompanions = new Map<string, { snapshot: AgentIslandCompanionSnapshot; retryAt: number | null }>();
  private readonly remoteCompanionKeysInUse = new Set<string>();
  private readonly companionReadSeq = new Map<string, number>();
  private companionChangeEpoch = 0;
  private lastDeviceSessionInputs: readonly AgentIslandRemoteSessionInput[] = [];
  private readonly layoutPreferencesByDisplayId: Map<number, AgentIslandLayoutPreference>;
  private readonly detachedLayoutPreferences: AgentIslandLayoutPreference[];
  private nativeFailureLogged = false;
  private enabled = false;
  private enabledSynced = false;
  private hiddenPublished = false;
  private readonly screenMetricsByDisplayId = new Map<number, AgentIslandNativeScreenMetrics>();
  private screenMetricsSignature = '';
  private nativePreferredDisplayId: number | null = null;
  private soundSettings: AgentIslandSoundSettings = createDefaultAgentIslandDisplayConfig().soundSettings;
  private mascotSkin: AgentIslandMascotSkin = DEFAULT_AGENT_ISLAND_MASCOT_SKIN;
  private quota: AgentIslandQuotaItem[] = [];
  private readonly enabledListeners = new Set<(enabled: boolean) => void>();
  private displayTarget: AgentIslandDisplayTarget = DEFAULT_AGENT_ISLAND_DISPLAY_TARGET;
  private lastSoundDisplayState: AgentIslandDisplayState | null = null;
  private readonly soundCooldownUntilByEvent = new Map<AgentIslandSoundEvent, number>();
  private readonly silencedRunSessionIds = new Map<string, string>();
  private readonly silencedSessionRunIds = new Map<string, string>();
  private readonly silencedRunHadAttention = new Map<string, boolean>();
  private readonly silencedRunClearTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly mutedCompletionSoundSessionIds = new Set<string>();
  private readonly baselineSoundSessionIds = new Set<string>();
  private readonly stoppedSessionIds = new Set<string>();
  private readonly archivedSessionIds = new Set<string>();
  private readonly replacementTurnPendingSessionIds = new Set<string>();
  private readonly replacementTurnDispatchingSessionIds = new Set<string>();
  private readonly stoppedProviderTurnIdBySession = new Map<string, string>();
  private readonly interactionEpochBySession = new Map<string, number>();
  private readonly issueConfirmationTokens = new Map<string, symbol>();
  private interactionEpochSequence = 0;
  private unreadAttentionGenerationBySession = new Map<string, number>();
  private manualUnreadOpSeq = 0;
  private readonly manualUnreadOpSeqBySession = new Map<string, number>();
  private readonly manualUnreadEntries = new Map<string, PersistedManualUnreadEntry>();
  private hydratedManualUnreadScopeKey: string | null = null;
  private readonly handedOffUnreadIds = new Set<string>();
  private readonly restoredUnreadIds = new Set<string>();
  private readonly pageSessionIds = new Set<string>();
  private restoredValidationFlushScheduled = false;
  private restoredValidationEpoch = 0;
  private readonly restoredAwaitingQuestions = new Map<string, { batch: string; cards: AwaitingQuestionCard[] }>();
  private readonly restoredAwaitingInputs = new Map<string, Set<string>>();
  private readonly restoredQuestionChecks = new Map<string, number>();
  private readonly restoredQuestionDbWaits = new Map<string, () => void>();
  private readonly restoredQuestionClaims = new Map<string, { clientId: string; preparing: boolean; committed: boolean }>();
  private restoredQuestionCheckSeq = 0;
  private readonly orcaWorkerLeads = new Map<string, string | null>();
  private readonly orcaWorkerLeadsLoading = new Set<string>();
  private restoredAwaitingTimer: ReturnType<typeof setTimeout> | undefined;
  private unreadHandoffWritten = false;
  private handoffPendingQuestions: Map<string, AwaitingQuestionCard[]> | null = null;
  private readonly sessionHadAttentionAtRunStart = new Map<string, boolean>();
  private islandEntryAlert: {
    sessionId: string;
    entryId: string;
    stamp: string;
    until: number;
    targetWebContents: WebContents | null;
  } | null = null;
  private islandEntrySequence = 0;
  private readonly userPromptRollbackTokens = new Map<string, {
    state: AgentIslandUserPromptRollbackToken;
    attention: { existed: boolean; value: boolean };
    interactionEpoch: { existed: boolean; value: number };
    wasStopped: boolean;
    wasReplacementTurnPending: boolean;
    wasReplacementTurnDispatching: boolean;
  }>();
  private readonly deferredCompletions = new DeferredSessionCompletions(id => this.shouldDeferCompletion?.(id) === true);
  private readonly deferredRemoteAuthErrors = new Map<string, {
    meta: AgentIslandSessionMeta;
    event: AgentEvent;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly pendingLayoutPreferenceWrites = new Map<number, AgentIslandLayoutPreference>();
  private readonly permissionRequests = new Map<string, {
    sessionId: string;
    request: Extract<InteractionRequest, { kind: 'permission' }>;
  }>();
  private readonly sessionActivityRelay: SessionActivityRelay;
  private readonly silencedRelayHolds: SilencedRelayHoldRegistry;
  private permissionResolver: ((requestId: string, decision: AgentIslandPermissionDecision) => boolean) | null = null;
  private shouldDeferCompletion: ((sessionId: string) => boolean) | null = null;
  private layoutPreferenceWriteTimer: ReturnType<typeof setTimeout> | null = null;
  private streamingPreviewPublishTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedStrings: AgentIslandStrings | null = null;
  private cachedStringsLocale: string | null = null;

  constructor(private readonly deps: AgentIslandServiceDeps) {
    this.sessionActivityRelay = new SessionActivityRelay((payload) => {
      tapWindowBroadcast(SESSION_ACTIVITY_CHANNEL, payload);
    }, { isOrcaWorker: isOrcaWorkerForActivity });
    this.silencedRelayHolds = new SilencedRelayHoldRegistry(() => {
      this.publish();
    });
    setAgentIslandToolWording(this.state, createLocalizedToolRowWording());
    setAgentIslandPluginEngineBrandLookup(
      this.state,
      deps.lookupPluginEngine ?? ((key) => readPublishedPluginHarness(key)),
    );
    setAgentIslandSessionScopeDescriber(this.state, (suggestions) => describeSessionPermissionScope(suggestions, {
      editFolder: (path) => t('newChat.permissionPrompt.scopeEditFolder').replace('{{path}}', () => path),
      accessFolder: (path) => t('newChat.permissionPrompt.scopeAccessFolder').replace('{{path}}', () => path),
    })?.join(t('newChat.permissionPrompt.ruleSeparator')) ?? null);
    registerCompletedUnreadHandoff(() => this.handOffCompletedUnread());
    this.getLocalizedStrings(true);
    this.layoutPreferencesByDisplayId = readAgentIslandLayoutPreferences();
    this.detachedLayoutPreferences = readAgentIslandDetachedLayoutPreferences();
    this.nativeHost = deps.nativeHost ?? new MacAgentIslandNativeHost({
      onPointerZones: (zones) => this.handleNativePointerZones(zones),
      onExpand: (displayId) => this.handleNativeExpand(displayId),
      onCollapse: () => this.handleNativeCollapse(),
      onFocusSession: (sessionId) => this.focusSession(sessionId),
      onCompletionAction: (sessionId, action, token) => this.handleCompletionAction(sessionId, action, token),
      onOpenSettings: () => this.dispatchMainWindowCommand('open-agent-island-settings', { playSelectSound: true }),
      onNewMessage: () => this.dispatchMainWindowCommand('new-maker', { playSelectSound: true }),
      onToggleSound: () => this.dispatchMainWindowCommand('toggle-agent-island-sound'),
      onPermissionAction: (action) => this.handlePermissionAction(action),
      onOutsideClick: () => this.handleOutsideClick(),
      onLayoutDragActive: (active) => this.handleNativeLayoutDragActive(active),
      onLayoutPreference: (preference) => this.handleNativeLayoutPreference(preference),
      onContentHeight: (height) => this.handleNativeContentHeight(height),
      onScreenMetrics: (metrics) => this.handleNativeScreenMetrics(metrics),
    });
    this.headless = this.nativeHost.headless === true;
  }

  setPermissionResolver(
    resolver: ((requestId: string, decision: AgentIslandPermissionDecision) => boolean) | null,
  ): void {
    this.permissionResolver = resolver;
  }

  setCompletionDeferResolver(resolver: ((sessionId: string) => boolean) | null): void {
    this.shouldDeferCompletion = resolver;
  }

  deferRemoteAuthRetryError(meta: AgentIslandSessionMeta, event: AgentEvent): void {
    this.clearDeferredRemoteAuthError(meta.sessionId);
    const timer = setTimeout(() => {
      this.resolveDeferredRemoteAuthRetryError(meta.sessionId);
    }, REMOTE_AUTH_ERROR_FALLBACK_MS);
    this.deferredRemoteAuthErrors.set(meta.sessionId, { meta, event, timer });
  }

  resolveDeferredRemoteAuthRetryError(sessionId: string): boolean {
    const pending = this.deferredRemoteAuthErrors.get(sessionId);
    if (!pending) return false;
    this.deferredRemoteAuthErrors.delete(sessionId);
    clearTimeout(pending.timer);
    this.handleAgentEvent(pending.meta, pending.event);
    return true;
  }

  notifyQueueEmptied(sessionId: string): void {
    const deferred = this.deferredCompletions.takeIfReady(sessionId);
    if (!deferred) return;
    const { event, suppressAttention } = deferred;
    if (suppressAttention) {
      const hydrated = this.hydrateMeta({ sessionId });
      const now = Date.now();
      this.ensureLocalizedStrings();
      const changed = applyAgentIslandEvent(this.state, hydrated, event, now, {
        suppressCompletionAttention: true,
        preserveCompletionAttention: !isOrcaWorkerForActivity(sessionId) && this.hadAttentionBeforeSilencedRun(sessionId),
      });
      if (!changed) return;
      this.mutedCompletionSoundSessionIds.add(sessionId);
      this.ensureMetadata(sessionId);
      this.clearStreamingPreviewPublishTimer();
      this.publish();
    } else {
      this.handleAgentEvent({ sessionId }, event);
    }
  }

  handlePermissionAction(action: AgentIslandPermissionAction): void {
    const requestId = action.requestId.trim();
    if (!requestId) return;
    const entry = this.permissionRequests.get(requestId);
    if (!entry) {
      log.warn('Agent Island permission action ignored: request not found', { requestId, action: action.action });
      return;
    }
    if (!canResolveOnAgentIsland(entry.request)) return;
    if (!this.permissionResolver) {
      log.warn('Agent Island permission action ignored: resolver not registered', { requestId, action: action.action });
      return;
    }

    const sessionUpdates = filterSessionScopedPermissionSuggestions(entry.request.suggestions);
    const decision: AgentIslandPermissionDecision = action.action === 'deny'
      ? {
          kind: 'permission',
          behavior: 'deny',
          reason: 'User denied',
        }
      : {
          kind: 'permission',
          behavior: 'allow',
          permissionUpdates: action.action === 'allowForSession' && sessionUpdates.length > 0
            ? sessionUpdates
            : undefined,
        };

    if (!this.permissionResolver(requestId, decision)) {
      log.warn('Agent Island permission action ignored: resolver rejected request', {
        requestId,
        action: action.action,
      });
      return;
    }

    this.handleInteractionDismissed(entry.sessionId, requestId);
  }

  registerDeviceSessionIpc(): void {
    ipcMain.handle(AGENT_ISLAND_SET_COMPANION_CHATS_CHANNEL, (event, raw: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (event.sender !== this.deps.getMainWindow()?.webContents) return { ok: true };
      if (!isDataOwnerPushStamp(raw)) throwIpcError('INVALID_PARAMS', 'Companion chats require an owner stamp');
      const owner = getActiveAppSession();
      if (!owner.dataOwnerId || raw.dataOwnerId !== owner.dataOwnerId || raw.ownerGeneration !== owner.generation) return { ok: true };
      const payload = raw as typeof raw & { chats?: unknown };
      const chats = parseAgentIslandCompanionChats(payload.chats);
      if (!chats) {
        throwIpcError('INVALID_PARAMS', 'Invalid companion chat snapshot');
      }
      this.setCompanionChats(chats);
      return { ok: true };
    });
    ipcMain.handle(AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL, (event) => {
      assertTrustedAppRendererEvent(event);
      return this.listRestoredAwaitingQuestions();
    });
    ipcMain.handle(AGENT_ISLAND_RESTORED_QUESTION_CARDS_CHANNEL, async (event, sessionId: unknown, options?: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof sessionId !== 'string' || !sessionId) throwIpcError('INVALID_PARAMS', 'Invalid session');
      if ((options as { verify?: unknown } | undefined)?.verify === true) await this.refreshRestoredQuestions(sessionId);
      return this.listRestoredQuestions(sessionId);
    });
    ipcMain.handle(TASK_ACTIVITY_SNAPSHOT, event => {
      if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
      return this.getForegroundTaskActivity();
    });
    ipcMain.handle('agent-island:completion-action', (event, sessionId: unknown, action: unknown, token: unknown) => {
      if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
      if (typeof sessionId !== 'string' || !sessionId
        || (action !== 'archive' && action !== 'mark-read' && action !== 'dismiss-restored-questions')
        || typeof token !== 'string' || !token || token.length > 128) {
        throwIpcError('INVALID_PARAMS', 'Invalid completion action');
      }
      if (action === 'dismiss-restored-questions') return this.dismissRestoredQuestions(sessionId, token);
      return this.applyOwnedCompletionAction(sessionId, action, token);
    });
    ipcMain.handle(AGENT_ISLAND_SET_REMOTE_SESSIONS_CHANNEL, (event, raw: unknown) => {
      assertTrustedAppRendererEvent(event);
      const mainWindow = this.deps.getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents !== event.sender) {
        return { ok: true };
      }
      const inputs = parseAgentIslandRemoteSessions(raw);
      if (!inputs) {
        throwIpcError('INVALID_PARAMS', 'remote sessions payload is invalid');
      }
      this.setDeviceSessions(inputs);
      return { ok: true };
    });
    ipcMain.handle(AGENT_ISLAND_SET_SIDEBAR_VISIBILITY_CHANNEL, (event, raw: unknown) => {
      assertTrustedAppRendererEvent(event);
      const mainWindow = this.deps.getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents !== event.sender) {
        return { ok: true };
      }
      if (!isDataOwnerPushStamp(raw)) {
        throwIpcError('INVALID_PARAMS', 'Sidebar visibility requires an owner stamp');
      }
      const owner = getActiveAppSession();
      if (!owner.dataOwnerId || raw.dataOwnerId !== owner.dataOwnerId || raw.ownerGeneration !== owner.generation) {
        return { ok: true };
      }
      const snapshot = parseAgentIslandSidebarVisibility(raw);
      if (!snapshot) {
        throwIpcError('INVALID_PARAMS', 'Invalid sidebar visibility snapshot');
      }
      this.setSidebarVisibility(snapshot);
      return { ok: true };
    });
  }

  registerIpc(): void {
    const refreshDisplays = () => {
      if (this.isEnabled()) this.publish();
    };
    screen.on('display-added', refreshDisplays);
    screen.on('display-removed', refreshDisplays);

    ipcMain.handle(AGENT_ISLAND_SET_VISIBLE_SESSION_CHANNEL, (event, sessionId: unknown) => {
      this.ensureManualUnreadHydrated();
      const sourceWindow = BrowserWindow.fromWebContents(event.sender);
      if (!sourceWindow || sourceWindow.isDestroyed()) {
        return { ok: true };
      }
      const nextSessionId = parseVisibleSessionPayload(sessionId);
      if (isSecondaryAppWindow(sourceWindow)) {
        updateSecondaryWindowVisibleSessions(sourceWindow, nextSessionId);
      }
      if (!sourceWindow.isFocused() && !isAgentIslandPendingFocusAck(this.state, nextSessionId)) {
        return { ok: true };
      }
      const now = Date.now();
      let changed = setAgentIslandVisibleSession(this.state, nextSessionId, now);
      for (const visibleSessionId of getVisibleSessionIdsForReadAck(nextSessionId)) {
        if (acknowledgeAgentIslandSessionRead(this.state, visibleSessionId, now, { source: 'passive' }) === 'cleared') {
          if (!isAgentIslandDeviceSession(this.state, visibleSessionId)) retireReadMobileNotifications(visibleSessionId);
          changed = true;
        }
      }
      if (changed) {
        this.publish();
      }
      return { ok: true };
    });

    ipcMain.handle(AGENT_ISLAND_CONSUME_ENTRY_ALERT_CHANNEL, (event, rawSessionId: unknown, rawEntryId: unknown) => {
      assertTrustedAppRendererEvent(event);
      const mainWindow = this.deps.getMainWindow();
      const senderWindow = BrowserWindow.fromWebContents(event.sender);
      const isMainSender = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents === event.sender);
      const isSecondarySender = isSecondaryAppWindow(senderWindow);
      if (!isMainSender && !isSecondarySender) {
        return { ok: true, consumed: false };
      }
      const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
      if (!sessionId || sessionId.length > MAX_ISLAND_ENTRY_SESSION_ID_LENGTH) {
        throwIpcError('INVALID_PARAMS', 'sessionId is invalid');
      }
      if (typeof rawEntryId !== 'string' || !rawEntryId || rawEntryId.length > MAX_ISLAND_ENTRY_ID_LENGTH) {
        throwIpcError('INVALID_PARAMS', 'entryId is invalid');
      }
      return { ok: true, consumed: this.consumeIslandEntryAlert(sessionId, rawEntryId, Date.now(), event.sender) };
    });

    ipcMain.handle(AGENT_ISLAND_SET_ENABLED_CHANNEL, (_event, enabled: unknown) => {
      if (typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
      }
      this.setEnabled(enabled);
      return { ok: true };
    });

    ipcMain.handle(AGENT_ISLAND_SET_SOUND_SETTINGS_CHANNEL, (_event, rawSettings: unknown) => {
      this.setSoundSettings(normalizeAgentIslandSoundSettings(rawSettings));
      return { ok: true };
    });

    ipcMain.handle(AGENT_ISLAND_SET_SUBTLE_REMINDERS_CHANNEL, (event, enabled: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
      }
      this.state.subtleReminders = enabled;
      this.publish();
      return { ok: true };
    });

    ipcMain.handle(AGENT_ISLAND_SET_LIVE_ACTIVITY_CHANNEL, (event, enabled: unknown) => {
      assertTrustedAppRendererEvent(event);
      if (typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
      }
      this.deps.liveActivity?.setEnabled(enabled);
      return { ok: true };
    });

    ipcMain.handle(AGENT_ISLAND_GET_LIVE_ACTIVITY_SUPPORT_CHANNEL, (event) => {
      assertTrustedAppRendererEvent(event);
      return { ok: true, supported: this.deps.liveActivity?.isSupported() === true };
    });

    ipcMain.handle(AGENT_ISLAND_SET_MASCOT_SKIN_CHANNEL, (_event, rawSkin: unknown) => {
      if (!isAgentIslandMascotSkin(rawSkin)) {
        throwIpcError('INVALID_PARAMS', 'mascot skin is invalid');
      }
      this.setMascotSkin(rawSkin);
      return { ok: true };
    });

    ipcMain.handle(AGENT_ISLAND_SET_DISPLAY_TARGET_CHANNEL, (_event, rawTarget: unknown) => {
      this.setDisplayTarget(normalizeAgentIslandDisplayTarget(rawTarget));
      return { ok: true };
    });

    ipcMain.handle(AGENT_ISLAND_GET_DISPLAY_OPTIONS_CHANNEL, () => {
      this.nativeHost.prepare?.();
      const displays = this.getAvailableDisplays();
      const selectedDisplay = this.resolveSelectedDisplay(displays);
      if (selectedDisplay) {
        const resolvedTarget = this.displayTargetForDisplay(displays, selectedDisplay);
        if (!sameAgentIslandDisplayTarget(this.displayTarget, resolvedTarget)) {
          this.displayTarget = resolvedTarget;
        }
      }
      return {
        ok: true,
        options: this.getDisplayOptions(),
        target: cloneAgentIslandDisplayTarget(this.displayTarget),
      };
    });

    ipcMain.handle(AGENT_ISLAND_PREVIEW_SOUND_CHANNEL, (_event, rawSound: unknown) => {
      const sound = parseAgentIslandSoundChoice(rawSound);
      if (!sound || isSilentAgentIslandSoundChoice(sound)) {
        return { ok: true };
      }
      this.playSoundChoice(sound);
      return { ok: true };
    });

    ipcMain.handle(AGENT_ISLAND_SELECT_SOUND_FILE_CHANNEL, async (event) => {
      const owner = BrowserWindow.fromWebContents(event.sender) ?? this.deps.getMainWindow();
      const options: OpenDialogOptions = {
        properties: ['openFile'],
        filters: [
          {
            name: 'Audio',
            extensions: ['mp3', 'wav', 'wave', 'aiff', 'aif', 'm4a', 'caf'],
          },
        ],
      };
      const result = owner
        ? await dialog.showOpenDialog(owner, options)
        : await dialog.showOpenDialog(options);
      const filePath = result.canceled ? null : (result.filePaths[0] ?? null);
      return {
        ok: true,
        path: filePath,
        name: filePath ? path.basename(filePath) : null,
      };
    });
  }

  setEnabled(enabled: boolean): void {
    const wasSynced = this.enabledSynced;
    if (wasSynced && this.enabled === enabled) return;
    const now = Date.now();
    this.enabledSynced = true;
    this.enabled = enabled;
    this.hiddenPublished = false;
    if (!wasSynced && !enabled) {
      this.mutedCompletionSoundSessionIds.clear();
      this.hiddenPublished = true;
      this.publish();
      this.notifyEnabledChange();
      return;
    }
    if (enabled) {
      this.syncAppContentFocusState(now);
    }
    this.publish();
    this.notifyEnabledChange();
  }

  subscribeEnabled(listener: (enabled: boolean) => void): () => void {
    this.enabledListeners.add(listener);
    return () => this.enabledListeners.delete(listener);
  }

  private notifyEnabledChange(): void {
    const enabled = this.isEnabled();
    for (const listener of this.enabledListeners) {
      try { listener(enabled); } catch (error) {
        log.warn('agent island enabled listener failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  setQuota(items: readonly AgentIslandQuotaItem[]): void {
    if (sameAgentIslandQuota(this.quota, items)) return;
    this.quota = [...items];
    if (this.isEnabled()) this.publish();
  }

  isEnabled(): boolean {
    return this.enabledSynced && this.enabled;
  }

  ownsTaskAlert(kind: 'done' | 'needs-reply' | 'error'): boolean {
    if (this.hasIslandDisplay()) return true;
    return kind !== 'error' && this.deps.liveActivity?.ownsAlerts() === true;
  }

  shouldSilenceTaskNotification(kind: 'done' | 'needs-reply' | 'error'): boolean {
    if (!this.isEnabled() && this.deps.liveActivity?.ownsAlerts() !== true) return false;
    return hasAgentIslandNotificationSound(this.soundSettings, kind);
  }

  private getLocalizedStrings(force = false): AgentIslandStrings {
    const locale = getResolvedMainLocale();
    if (!force && this.cachedStrings && this.cachedStringsLocale === locale) {
      return this.cachedStrings;
    }
    const strings = buildAgentIslandStrings();
    this.cachedStrings = strings;
    this.cachedStringsLocale = locale;
    setAgentIslandStrings(this.state, strings, {
      retrying: t('chat.routeRecovery.retrying'),
      overload: t('chat.errorBanner.overloadRetrying'),
      overloadWithoutCount: t('chat.errorBanner.overloadRetryingNoCount'),
      rateLimit: t('chat.errorBanner.rateLimitRetrying'),
    });
    return strings;
  }

  private ensureLocalizedStrings(): void {
    this.getLocalizedStrings(false);
  }

  refreshLocalization(): void {
    this.getLocalizedStrings(true);
    this.publish();
  }

  setSoundSettings(settings: AgentIslandSoundSettings): void {
    this.soundSettings = cloneAgentIslandSoundSettings(settings);
    this.publish();
  }

  setMascotSkin(skin: AgentIslandMascotSkin): void {
    this.mascotSkin = skin;
    this.publish();
  }

  setDisplayTarget(target: AgentIslandDisplayTarget): void {
    const next = cloneAgentIslandDisplayTarget(target);
    if (sameAgentIslandDisplayTarget(this.displayTarget, next)) return;
    this.displayTarget = next;
    this.publish();
  }

  setDeviceSessions(inputs: readonly AgentIslandRemoteSessionInput[]): void {
    this.lastDeviceSessionInputs = inputs;
    this.remoteCompanionKeysInUse.clear();
    this.ensureLocalizedStrings();
    const result = syncAgentIslandDeviceSessions(
      this.state,
      inputs,
      Date.now(),
      (input) => this.remoteCompanionSnapshot(input),
    );
    for (const key of this.remoteCompanions.keys()) {
      if (!this.remoteCompanionKeysInUse.has(key)) this.remoteCompanions.delete(key);
    }
    for (const input of inputs) {
      if (input.phase === 'completed' && input.completionNotification === 'silent') {
        this.mutedCompletionSoundSessionIds.add(input.sessionId);
      }
    }
    for (const sessionId of result.baselineSessionIds) this.baselineSoundSessionIds.add(sessionId);
    if (result.changed) this.publish();
    for (const event of result.events) {
      if (this.ownsTaskAlert(event.kind)) continue;
      try {
        this.deps.onDeviceSessionEvent?.(event);
      } catch (error) {
        log.warn('device session event consumer failed', {
          sessionId: event.sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  setSidebarVisibility(snapshot: AgentIslandSidebarVisibilitySnapshot): void {
    const previouslySuppressed = new Set<string>();
    for (const [sessionId, session] of this.state.sessions) {
      if (session.sourceDeviceId === null && isAgentIslandSessionDisplaySuppressed(this.state, sessionId)) {
        previouslySuppressed.add(sessionId);
      }
    }
    this.sidebarVisibility = {
      hiddenSessionIds: new Set(snapshot.hiddenSessionIds),
      knownSessionIds: new Set(snapshot.knownSessionIds),
      taskCreatedOnlyHiddenSessionIds: new Set(snapshot.taskCreatedOnlyHiddenSessionIds ?? []),
      fallbackRules: { ...snapshot.fallbackRules },
    };
    const changed = this.syncSidebarVisibilityState();
    for (const sessionId of previouslySuppressed) {
      if (!isAgentIslandSessionDisplaySuppressed(this.state, sessionId)) {
        this.baselineSoundSessionIds.add(sessionId);
      }
    }
    if (changed) this.publish();
  }

  setCompanionChats(inputs: readonly AgentIslandCompanionChatInput[]): void {
    const previous = this.companionChats;
    this.companionChats = new Map(inputs.map((input) => {
      const old = previous.get(input.sessionId);
      const entry = old && JSON.stringify(old.input) === JSON.stringify(input) ? old : {
        input, token: randomUUID(),
        companion: old && old.input.deviceId === input.deviceId
          && JSON.stringify(old.input.companion) === JSON.stringify(input.companion)
          ? old.companion : companionSnapshotWithoutArtwork(input.companion),
      };
      const live = this.state.sessions.get(input.sessionId);
      if (!live?.revealUntil || live.revealUntil <= Date.now()) this.baselineSoundSessionIds.add(input.sessionId);
      return [input.sessionId, entry];
    }));
    for (const [id, entry] of this.companionChats) {
      if (entry.companion.imageJpeg || !entry.input.visible || !companionAvatarHasArtwork(entry.input.companion.avatar)) continue;
      void companionAvatarThumbnail(entry.input.companion.avatar, entry.input.deviceId).then((imageJpeg) => {
        if (!imageJpeg || this.companionChats.get(id) !== entry) return;
        entry.companion = { ...entry.companion, imageJpeg };
        this.publish();
      });
    }
    this.publish();
  }

  setGroupChat(groupId: string, input: AgentIslandGroupChatInput | null): void {
    const sessionId = groupChatIslandId(groupId);
    const previous = this.state.sessions.get(sessionId)?.groupChat;
    if (!input && !previous) return;
    if (input && previous && JSON.stringify(previous.input) === JSON.stringify(input)) return;
    const avatars = input?.members.map((member, index) => {
      const old = previous?.input.members[index];
      return old && JSON.stringify(old) === JSON.stringify(member) ? previous!.avatars[index]!
        : companionSnapshotWithoutArtwork(member);
    }) ?? [];
    syncAgentIslandGroupChat(this.state, groupId, input, avatars, t('bots.groupChat.server.thread.mentionedYou'), Date.now());
    const chat = this.state.sessions.get(sessionId)?.groupChat;
    this.publish();
    if (!input || !chat) return;
    for (const [index, member] of input.members.entries()) {
      if (avatars[index]?.imageJpeg || !companionAvatarHasArtwork(member.avatar)) continue;
      void companionAvatarThumbnail(member.avatar).then(imageJpeg => {
        if (!imageJpeg || this.state.sessions.get(sessionId)?.groupChat !== chat) return;
        chat.avatars[index] = { ...chat.avatars[index]!, imageJpeg };
        this.publish();
      }).catch(() => undefined);
    }
  }

  notifyGroupChat(groupId: string): boolean {
    if (!this.hasIslandDisplay() || this.headless || this.nativeHost.failed || this.nativeHost.available === false) return false;
    const chat = this.state.sessions.get(groupChatIslandId(groupId))?.groupChat;
    if (!chat) return false;
    const window = this.deps.getMainWindow();
    if (!chat.input.threadRootId && window?.isFocused() && window.isVisible()) {
      try {
        if (new URL(window.webContents.getURL()).hash.split('?')[0] === `#/bots/groups/${groupId}`) return true;
      } catch { }
    }
    revealAgentIslandGroupChat(this.state, groupId, Date.now());
    this.publish();
    return !this.nativeHost.failed && !this.nativeFailureLogged;
  }

  private companionChatProjections() {
    return [...this.companionChats.values()].map(({ input, companion, token }) => ({ ...input, companion, token }));
  }

  private remoteCompanionSnapshot(input: AgentIslandRemoteSessionInput): AgentIslandCompanionSnapshot | null {
    const identity = input.companion;
    if (!identity) return null;
    const key = JSON.stringify([input.deviceId, identity.name, identity.avatar, identity.avatarColor]);
    this.remoteCompanionKeysInUse.add(key);
    const cached = this.remoteCompanions.get(key);
    if (cached) {
      if (cached.retryAt !== null && cached.retryAt <= Date.now()) this.loadRemoteCompanionArtwork(key, input, cached.snapshot);
      return cached.snapshot;
    }
    const base = companionSnapshotWithoutArtwork(identity);
    this.remoteCompanions.set(key, { snapshot: base, retryAt: null });
    this.loadRemoteCompanionArtwork(key, input, base);
    return base;
  }

  private loadRemoteCompanionArtwork(
    key: string,
    input: AgentIslandRemoteSessionInput,
    base: AgentIslandCompanionSnapshot,
  ): void {
    const avatar = input.companion?.avatar;
    if (!avatar || !companionAvatarHasArtwork(avatar)) return;
    const entry = this.remoteCompanions.get(key);
    if (!entry || entry.retryAt === Number.POSITIVE_INFINITY) return;
    entry.retryAt = Number.POSITIVE_INFINITY;
    void companionAvatarThumbnail(avatar, input.deviceId).then((imageJpeg) => {
      const current = this.remoteCompanions.get(key);
      if (!current || current.snapshot !== base) return;
      if (!imageJpeg) {
        current.retryAt = Date.now() + REMOTE_COMPANION_ARTWORK_RETRY_MS;
        return;
      }
      this.remoteCompanions.set(key, { snapshot: { ...base, imageJpeg }, retryAt: null });
      this.setDeviceSessions(this.lastDeviceSessionInputs);
    });
  }

  resetRuntimeState(): void {
    this.clearPublishTimer();
    this.clearStreamingPreviewPublishTimer();
    this.flushLayoutPreferenceWrites();
    this.sessionActivityRelay.reset();
    this.silencedRelayHolds.clear();
    for (const runId of Array.from(this.silencedRunClearTimers.keys())) {
      this.clearSilencedRunTimer(runId);
    }
    resetAgentIslandState(this.state);
    this.deps.liveActivity?.sync(null);
    this.companionChats.clear();
    this.publishAttentionCount(0);
    this.islandEntryAlert = null;
    this.emitSessionActivityTransitions([], Date.now());
    this.metadataCache.clear();
    this.metadataLoading.clear();
    this.routePatchEpoch.clear();
    this.inboxFacts.reset();
    clearTimeout(this.inboxWakeTimer);
    this.inboxWakeTimer = undefined;
    this.sidebarVisibility = null;
    this.sidebarFacts.clear();
    this.sidebarFactsLoading.clear();
    this.sidebarFactsEpoch += 1;
    this.remoteCompanions.clear();
    this.remoteCompanionKeysInUse.clear();
    this.companionReadSeq.clear();
    this.companionChangeEpoch = 0;
    this.lastDeviceSessionInputs = [];
    this.lastSoundDisplayState = null;
    this.soundCooldownUntilByEvent.clear();
    this.silencedRunSessionIds.clear();
    this.silencedSessionRunIds.clear();
    this.silencedRunHadAttention.clear();
    this.mutedCompletionSoundSessionIds.clear();
    this.baselineSoundSessionIds.clear();
    this.stoppedSessionIds.clear();
    this.archivedSessionIds.clear();
    this.replacementTurnPendingSessionIds.clear();
    this.replacementTurnDispatchingSessionIds.clear();
    this.stoppedProviderTurnIdBySession.clear();
    this.interactionEpochBySession.clear();
    this.issueConfirmationTokens.clear();
    this.sessionHadAttentionAtRunStart.clear();
    this.unreadAttentionGenerationBySession.clear();
    this.manualUnreadOpSeqBySession.clear();
    this.manualUnreadEntries.clear();
    this.handedOffUnreadIds.clear();
    this.restoredUnreadIds.clear();
    this.pageSessionIds.clear();
    this.restoredValidationFlushScheduled = false;
    this.restoredValidationEpoch += 1;
    this.hydratedManualUnreadScopeKey = null;
    this.restoredAwaitingQuestions.clear();
    this.restoredAwaitingInputs.clear();
    this.handoffPendingQuestions = null;
    this.unreadHandoffWritten = false;
    this.restoredQuestionChecks.clear();
    this.stopRestoredQuestionDbWaits();
    this.restoredQuestionClaims.clear();
    clearTimeout(this.restoredAwaitingTimer);
    this.orcaWorkerLeads.clear();
    this.userPromptRollbackTokens.clear();
    this.deferredCompletions.clear();
    for (const sessionId of this.deferredRemoteAuthErrors.keys()) {
      this.clearDeferredRemoteAuthError(sessionId);
    }
    this.nativeFailureLogged = false;
    this.enabled = false;
    this.enabledSynced = this.headless;
    this.hiddenPublished = true;
    this.quota = [];
    this.notifyEnabledChange();
    if (this.nativeHost.suspend) {
      this.nativeHost.suspend();
    } else {
      this.publishHidden(Date.now());
    }
    this.notifySessionActivityConsumer([]);
  }

  setAppFocused(focused: boolean): void {
    const now = Date.now();
    if (focused) {
      setAgentIslandVisibleSession(this.state, null, now);
    }
    setAgentIslandAppFocused(this.state, focused, now);
    this.publish();
  }

  private syncAppContentFocusState(now: number): void {
    const focused = BrowserWindow.getAllWindows().some((win) => isFocusedAppContentWindow(win));
    if (focused) {
      setAgentIslandVisibleSession(this.state, null, now);
    }
    setAgentIslandAppFocused(this.state, focused, now);
  }

  setSessionBackgroundWork(
    meta: AgentIslandSessionMeta,
    active: boolean,
    options: { turnStarting?: boolean } = {},
  ): void {
    if (this.archivedSessionIds.has(meta.sessionId)) return;
    const hydrated = this.hydrateMeta(meta);
    if (setAgentIslandSessionBackgroundWork(this.state, hydrated, active, Date.now(), options)) this.publish();
  }

  handleAgentEvent(
    meta: AgentIslandSessionMeta,
    event: AgentEvent,
  ): void {
    if (this.archivedSessionIds.has(meta.sessionId)) return;
    if (event.type === 'status' && isCompletionDoneEvent(event) && !isCancelledTerminalEvent(event)) return;
    const hydrated = this.hydrateMeta(meta);
    const providerTurnId = providerTurnIdFromAgentEvent(event);
    const replacementPending =
      this.replacementTurnPendingSessionIds.has(hydrated.sessionId);
    const stoppedProviderTurnId =
      this.stoppedProviderTurnIdBySession.get(hydrated.sessionId);
    if (isCompletionDoneEvent(event) && providerTurnId && stoppedProviderTurnId) {
      if (providerTurnId === stoppedProviderTurnId) return;
      this.stoppedProviderTurnIdBySession.delete(hydrated.sessionId);
      if (replacementPending) {
        this.replacementTurnPendingSessionIds.delete(hydrated.sessionId);
        this.replacementTurnDispatchingSessionIds.delete(hydrated.sessionId);
      }
    }
    if (isCancelledTerminalEvent(event)) {
      if (this.stoppedSessionIds.has(hydrated.sessionId)) return;
      if (
        this.replacementTurnPendingSessionIds.has(hydrated.sessionId) &&
        !this.replacementTurnDispatchingSessionIds.has(hydrated.sessionId)
      ) return;
      this.handleSessionStopped(hydrated.sessionId, providerTurnId);
      return;
    }
    if (this.stoppedSessionIds.has(hydrated.sessionId)) return;
    if (this.replacementTurnPendingSessionIds.has(hydrated.sessionId)) {
      if (isCompletionDoneEvent(event)) return;
      if (isRunningStatusEvent(event)) {
        this.replacementTurnPendingSessionIds.delete(hydrated.sessionId);
        this.replacementTurnDispatchingSessionIds.delete(hydrated.sessionId);
      }
    }
    if (this.deferredRemoteAuthErrors.has(hydrated.sessionId)) {
      if (isCompletionDoneEvent(event)) return;
      if (isRunningStatusEvent(event)) {
        this.clearDeferredRemoteAuthError(hydrated.sessionId);
      }
    }
    const now = Date.now();
    this.ensureLocalizedStrings();
    this.prunePermissionRequestsForAgentEvent(hydrated.sessionId, event);
    if (
      isCompletionDoneEvent(event) &&
      !this.isCompletionEventSilenced(hydrated.sessionId, event) &&
      this.deferredCompletions.deferIfPending(hydrated.sessionId, event)
    ) {
      if (event.type === 'done') {
        this.deletePermissionRequestsForSession(hydrated.sessionId);
      }
      this.clearStreamingPreviewPublishTimer();
      this.publish();
      return;
    }
    let releasedRelayHold = false;
    if (!isCompletionDoneEvent(event)) {
      this.clearCompletedSilencedRunForNewActivity(hydrated.sessionId);
      this.deferredCompletions.delete(hydrated.sessionId);
      if (isRunningStatusEvent(event) || event.type === 'tool_use' || isTerminalAgentErrorEvent(event)) {
        releasedRelayHold = this.silencedRelayHolds.release(hydrated.sessionId);
      }
    }
    if (process.platform === 'darwin' && event.type === 'tool_result_full') {
      const data = event.data as { fullText?: string; isError?: boolean } | undefined;
      const folderKinds = data?.isError !== false && data?.fullText
        ? detectProtectedFolderEperms(data.fullText)
        : [];
      if (folderKinds.length > 0) {
        void this.resolveProtectedFolderDenials(folderKinds).catch((error: unknown) => {
          log.warn('protected folder guidance flow failed', { kinds: folderKinds, error });
        });
      }
    }
    const isWorker = isOrcaWorkerForActivity(hydrated.sessionId);
    const completionSilenced = this.isCompletionEventSilenced(hydrated.sessionId, event);
    const suppressCompletionAttention = isWorker || completionSilenced;
    const preserveCompletionAttention = !isWorker && completionSilenced && !this.isGroupLaneEvent(hydrated.sessionId, event) && (
      event.turnOrigin?.surface === 'im'
        ? hasAgentIslandSessionAttention(this.state, hydrated.sessionId)
        : this.hadAttentionBeforeSilencedCompletion(hydrated.sessionId)
    );
    const inflightSilencedRunId = completionSilenced && !preserveCompletionAttention
      ? this.getInflightSilencedRunId(hydrated.sessionId, event)
      : null;
    const preDoneRunningActivity = inflightSilencedRunId
      ? this.findRunningActivitySnapshot(hydrated.sessionId)
      : null;
    if (inflightSilencedRunId && preDoneRunningActivity) {
      this.silencedRelayHolds.hold(hydrated.sessionId, inflightSilencedRunId, preDoneRunningActivity);
    }
    if (isTerminalAgentErrorEvent(event)) {
      setAgentIslandSessionSidebarHidden(
        this.state,
        hydrated.sessionId,
        this.isLocalSessionSidebarHidden(hydrated.sessionId, { phase: 'error', attention: true }),
      );
    }
    const changed = applyAgentIslandEvent(this.state, hydrated, event, now, {
      suppressCompletionAttention,
      preserveCompletionAttention,
      retainQuietCompletion: isWorker && !completionSilenced,
      allowCompletionAfterTerminalError:
        isRemoteDaemonClosedErrorEvent(event) &&
        this.deps.isPlannedRemoteDaemonClose?.(hydrated.sessionId) === true,
    });
    if (completionSilenced) {
      this.mutedCompletionSoundSessionIds.add(hydrated.sessionId);
    }
    if (!changed) {
      if (releasedRelayHold) this.publish();
      return;
    }
    const nextSession = this.state.sessions.get(hydrated.sessionId);
    if (nextSession?.running && !isRealAutomationOrigin(event.turnOrigin)) this.dropHandedOffUnread(hydrated.sessionId);
    if (
      nextSession?.running ||
      nextSession?.phase === 'error' ||
      (nextSession?.phase === 'completed' && !preserveCompletionAttention)
    ) {
      this.forgetPersistedManualUnread(hydrated.sessionId);
    }
    this.ensureMetadata(hydrated.sessionId);
    if (!completionSilenced && !(isWorker && nextSession?.phase === 'completed')) {
      this.syncSessionAttention(hydrated.sessionId);
    }
    if (this.state.remoteUnreadTerminals.has(hydrated.sessionId)) {
      this.bumpUnreadAttentionGeneration(hydrated.sessionId);
    }
    if (isStreamingPreviewEvent(event)) {
      this.scheduleStreamingPreviewPublish();
      return;
    }
    this.clearStreamingPreviewPublishTimer();
    this.publish();
  }

  releaseSilentTurnHold(sessionId: string): void {
    const released = this.silencedRelayHolds.release(sessionId);
    if (released) this.publish();
  }

  handleScheduleEvent(event: SchedulerEvent): void {
    if (event.type === 'changed' || event.type === 'skipped') {
      if (this.inboxFacts.markAllStale()) this.notifyTaskOverview();
    }
    if (event.type === 'silenced') {
      this.markSilencedScheduleRun(event.runId, event.sessionId);
      return;
    }
    if (event.type === 'notified') {
      const releasedHold = this.silencedRelayHolds.releaseByRun(event.runId, event.sessionId);
      this.clearSilencedScheduleRun(event.runId);
      if (releasedHold) this.publish();
      return;
    }
    if (event.type === 'completed' && event.silenced) {
      const releasedHold = this.silencedRelayHolds.releaseByRun(event.runId, event.sessionId);
      const hadPreviousAttention = event.sessionId && !isOrcaWorkerForActivity(event.sessionId)
        ? this.hadAttentionBeforeSilencedCompletion(event.sessionId) : false;
      if (event.sessionId) this.markSilencedScheduleRun(event.runId, event.sessionId);
      const changed = event.sessionId
        ? completeAgentIslandSessionWithoutAttention(this.state, event.sessionId, Date.now(), {
          preserveAttention: hadPreviousAttention,
        })
        : false;
      if (event.sessionId && hadPreviousAttention) this.bumpUnreadAttentionGeneration(event.sessionId);
      if (event.sessionId) this.sessionHadAttentionAtRunStart.delete(event.sessionId);
      if (event.sessionId) {
        this.deferredCompletions.suppressAttention(event.sessionId);
      }
      this.scheduleSilencedRunClear(event.runId, SILENCED_COMPLETION_CLEAR_MS);
      if (changed || releasedHold) this.publish();
      return;
    }
    if (event.type === 'completed' || event.type === 'failed' || event.type === 'deferred' || event.type === 'skipped') {
      const sid = 'sessionId' in event ? event.sessionId : undefined;
      const releasedHold = this.silencedRelayHolds.releaseByRun(event.runId, sid);
      this.clearSilencedScheduleRun(event.runId);
      if (releasedHold) this.publish();
    }
  }

  handleUserPrompt(meta: AgentIslandSessionMeta, prompt: string, debugMeta: AgentIslandUserPromptDebugMeta = {}): boolean {
    const receivedAt = Date.now();
    const hydrated = this.hydrateMeta(meta);
    const rollbackKey = this.userPromptRollbackKey(hydrated.sessionId, debugMeta.clientId);
    if (rollbackKey && this.userPromptRollbackTokens.has(rollbackKey)) {
      return true;
    }
    const previousInteractionEpoch = this.interactionEpochBySession.get(hydrated.sessionId);
    const wasStopped = this.stoppedSessionIds.has(hydrated.sessionId);
    const wasReplacementTurnPending = this.replacementTurnPendingSessionIds.has(hydrated.sessionId);
    const wasReplacementTurnDispatching =
      this.replacementTurnDispatchingSessionIds.has(hydrated.sessionId);
    const startsReplacementTurn = debugMeta.replacesCurrentTurn === true;
    const deferInteractionEpochUntilDispatch =
      startsReplacementTurn || wasStopped || wasReplacementTurnPending;
    if (!deferInteractionEpochUntilDispatch) {
      this.advanceInteractionEpoch(hydrated.sessionId);
    }
    if (wasStopped) {
      this.stoppedSessionIds.delete(hydrated.sessionId);
    }
    if (wasStopped || startsReplacementTurn) {
      this.replacementTurnPendingSessionIds.add(hydrated.sessionId);
    }
    if (deferInteractionEpochUntilDispatch) {
      this.replacementTurnDispatchingSessionIds.delete(hydrated.sessionId);
    }
    if (rollbackKey) {
      this.userPromptRollbackTokens.set(rollbackKey, {
        state: createAgentIslandUserPromptRollbackToken(this.state, hydrated.sessionId),
        attention: this.sessionHadAttentionAtRunStart.has(hydrated.sessionId)
          ? { existed: true, value: this.sessionHadAttentionAtRunStart.get(hydrated.sessionId) ?? false }
          : { existed: false, value: false },
        interactionEpoch: previousInteractionEpoch === undefined
          ? { existed: false, value: 0 }
          : { existed: true, value: previousInteractionEpoch },
        wasStopped,
        wasReplacementTurnPending,
        wasReplacementTurnDispatching,
      });
    }
    this.clearCompletedSilencedRunForNewActivity(hydrated.sessionId);
    this.sessionHadAttentionAtRunStart.set(
      hydrated.sessionId,
      hasAgentIslandSessionAttention(this.state, hydrated.sessionId),
    );
    const changed = applyAgentIslandUserPrompt(this.state, hydrated, prompt, receivedAt);
    if (changed && !isRealAutomationOrigin(debugMeta.origin)) this.dropHandedOffUnread(hydrated.sessionId);
    if (!changed) {
      if (rollbackKey) this.userPromptRollbackTokens.delete(rollbackKey);
      if (wasStopped) {
        this.stoppedSessionIds.add(hydrated.sessionId);
      }
      if (!wasReplacementTurnPending) {
        this.replacementTurnPendingSessionIds.delete(hydrated.sessionId);
      }
      if (wasReplacementTurnDispatching) {
        this.replacementTurnDispatchingSessionIds.add(hydrated.sessionId);
      } else {
        this.replacementTurnDispatchingSessionIds.delete(hydrated.sessionId);
      }
      this.restoreInteractionEpoch(hydrated.sessionId, previousInteractionEpoch);
      return false;
    }
    this.forgetPersistedManualUnread(hydrated.sessionId);
    this.silencedRelayHolds.release(hydrated.sessionId);
    this.ensureMetadata(hydrated.sessionId);
    this.syncSessionAttention(hydrated.sessionId);
    this.publish();
    return true;
  }

  commitUserPrompt(sessionId: string, clientId: string | undefined): void {
    const rollbackKey = this.userPromptRollbackKey(sessionId, clientId);
    if (!rollbackKey) return;
    this.userPromptRollbackTokens.delete(rollbackKey);
  }

  rollbackUserPrompt(sessionId: string, clientId: string | undefined): void {
    const rollbackKey = this.userPromptRollbackKey(sessionId, clientId);
    if (!rollbackKey) return;
    const snapshot = this.userPromptRollbackTokens.get(rollbackKey);
    if (!snapshot) return;
    this.userPromptRollbackTokens.delete(rollbackKey);
    rollbackAgentIslandUserPrompt(this.state, snapshot.state);
    if (snapshot.attention.existed) {
      this.sessionHadAttentionAtRunStart.set(sessionId, snapshot.attention.value);
    } else {
      this.sessionHadAttentionAtRunStart.delete(sessionId);
    }
    if (snapshot.wasStopped) this.stoppedSessionIds.add(sessionId);
    else this.stoppedSessionIds.delete(sessionId);
    if (snapshot.wasReplacementTurnPending) this.replacementTurnPendingSessionIds.add(sessionId);
    else this.replacementTurnPendingSessionIds.delete(sessionId);
    if (snapshot.wasReplacementTurnDispatching) {
      this.replacementTurnDispatchingSessionIds.add(sessionId);
    } else {
      this.replacementTurnDispatchingSessionIds.delete(sessionId);
    }
    this.restoreInteractionEpoch(
      sessionId,
      snapshot.interactionEpoch.existed ? snapshot.interactionEpoch.value : undefined,
    );
    this.publish();
  }

  captureIssueConfirmation(sessionId: string): () => boolean {
    let token = this.issueConfirmationTokens.get(sessionId);
    if (!token) {
      token = Symbol();
      this.issueConfirmationTokens.set(sessionId, token);
    }
    return () => this.issueConfirmationTokens.get(sessionId) === token;
  }

  invalidateIssueConfirmations(sessionId: string): void {
    this.issueConfirmationTokens.delete(sessionId);
  }

  captureInteractionEpoch(sessionId: string): number {
    const current = this.interactionEpochBySession.get(sessionId);
    if (current !== undefined) return current;
    return this.advanceInteractionEpoch(sessionId);
  }

  handleUserPromptDispatching(sessionId: string): void {
    if (!this.replacementTurnPendingSessionIds.has(sessionId)) return;
    this.advanceInteractionEpoch(sessionId);
    this.replacementTurnDispatchingSessionIds.add(sessionId);
  }

  isInteractionCurrent(sessionId: string, interactionEpoch: number): boolean {
    if (this.interactionEpochBySession.get(sessionId) !== interactionEpoch) return false;
    if (this.stoppedSessionIds.has(sessionId)) return false;
    return (
      !this.replacementTurnPendingSessionIds.has(sessionId) ||
      this.replacementTurnDispatchingSessionIds.has(sessionId)
    );
  }

  handleInteractionRequest(
    meta: AgentIslandSessionMeta,
    request: InteractionRequest,
    interactionEpoch: number,
  ): void {
    const hydrated = this.hydrateMeta(meta);
    if (!this.isInteractionCurrent(hydrated.sessionId, interactionEpoch)) return;
    if (request.kind === 'permission') {
      this.permissionRequests.set(request.requestId, { sessionId: hydrated.sessionId, request });
    }
    this.ensureLocalizedStrings();
    setAgentIslandSessionSidebarHidden(
      this.state,
      hydrated.sessionId,
      this.isLocalSessionSidebarHidden(hydrated.sessionId, { phase: 'needs-interaction', attention: true }),
    );
    this.silencedRelayHolds.release(hydrated.sessionId);
    applyAgentIslandInteractionRequest(this.state, hydrated, request, Date.now());
    this.ensureMetadata(hydrated.sessionId);
    this.syncSessionAttention(hydrated.sessionId);
    this.publish();
  }

  handleInteractionDismissed(sessionId: string, requestId: string, options?: { localOnly: boolean }): void {
    if (!options?.localOnly) retireAnsweredMobileNotifications(sessionId, requestId);
    this.permissionRequests.delete(requestId);
    const now = Date.now();
    applyAgentIslandInteractionDismissed(this.state, sessionId, requestId, now);
    for (const [key, snapshot] of this.userPromptRollbackTokens) {
      if (key.startsWith(`${sessionId}:`)) {
        dismissAgentIslandRollbackInteraction(this.state, snapshot.state, requestId, now);
      }
    }
    this.restorePendingPermissionRequest(sessionId, now);
    this.publish();
  }

  handlePluginSetupInteraction(
    sessionId: string,
    requestId: string,
    detail: string,
    kind: 'plugin_setup' | 'input_handoff' | 'issue_confirm' = 'plugin_setup',
  ): void {
    const hydrated = this.hydrateMeta({ sessionId });
    this.ensureLocalizedStrings();
    const existing = this.state.sessions.get(hydrated.sessionId);
    if (existing?.pendingInteractionIds.has(requestId)) {
      existing.pendingInteractionDetails.set(requestId, detail);
      this.publish();
      return;
    }
    setAgentIslandSessionSidebarHidden(
      this.state,
      hydrated.sessionId,
      this.isLocalSessionSidebarHidden(hydrated.sessionId, { phase: 'needs-interaction', attention: true }),
    );
    this.silencedRelayHolds.release(hydrated.sessionId);
    applyAgentIslandInteractionRequest(
      this.state,
      hydrated,
      { kind, requestId, detail },
      Date.now(),
    );
    this.ensureMetadata(hydrated.sessionId);
    this.syncSessionAttention(hydrated.sessionId);
    this.publish();
  }

  handleInteractionDismissedByRequestId(requestId: string): boolean {
    const entry = this.permissionRequests.get(requestId);
    if (!entry) return false;
    this.handleInteractionDismissed(entry.sessionId, requestId);
    return true;
  }

  private restorePendingPermissionRequest(sessionId: string, now: number): void {
    let pending: Extract<InteractionRequest, { kind: 'permission' }> | null = null;
    for (const entry of this.permissionRequests.values()) {
      if (entry.sessionId === sessionId) {
        pending = entry.request;
        break;
      }
    }
    if (!pending) return;
    applyAgentIslandInteractionRequest(this.state, { sessionId }, pending, now);
  }

  private prunePermissionRequestsForAgentEvent(sessionId: string, event: AgentEvent): void {
    if (isTurnContinuationBoundaryEvent(event)) return;
    if (event.type === 'done' || isTerminalAgentErrorEvent(event)) {
      this.deletePermissionRequestsForSession(sessionId);
      return;
    }
    if (event.type !== 'tool_result') return;
    for (const requestId of permissionRequestIdsFromAgentEvent(event)) {
      const entry = this.permissionRequests.get(requestId);
      if (entry?.sessionId === sessionId) {
        retireAnsweredMobileNotifications(sessionId, requestId);
        this.permissionRequests.delete(requestId);
      }
    }
  }

  private deletePermissionRequestsForSession(sessionId: string): void {
    for (const [requestId, entry] of this.permissionRequests.entries()) {
      if (entry.sessionId === sessionId) {
        this.permissionRequests.delete(requestId);
      }
    }
  }

  handleNotificationMuteChanged(): void {
    if (this.enabledSynced && this.enabled) {
      for (const sessionId of this.state.sessions.keys()) {
        if (
          this.state.displaySuppressedSessionIds.has(sessionId) &&
          !isSessionNotificationsMutedSync(sessionId)
        ) {
          this.baselineSoundSessionIds.add(sessionId);
        }
      }
    }
    this.publish();
  }

  handleSessionStatusChanged(sessionId: string, status: 'active' | 'archived' | 'deleted'): void {
    if (status === 'archived') {
      this.archivedSessionIds.add(sessionId);
      this.clearDeferredRemoteAuthError(sessionId);
    } else {
      this.archivedSessionIds.delete(sessionId);
    }
    if (status !== 'active') this.handleSessionClosed(sessionId);
    if (status !== 'active') this.forgetRestoredAwaitingQuestion(sessionId);
  }

  handleSessionClosed(
    sessionId: string,
    options: { reason?: 'discarded' | 'process-closed' } = {},
  ): void {
    this.stoppedSessionIds.delete(sessionId);
    this.replacementTurnPendingSessionIds.delete(sessionId);
    this.replacementTurnDispatchingSessionIds.delete(sessionId);
    this.stoppedProviderTurnIdBySession.delete(sessionId);
    this.interactionEpochBySession.delete(sessionId);
    this.invalidateIssueConfirmations(sessionId);
    this.clearSilencedRunForSession(sessionId);
    this.sessionHadAttentionAtRunStart.delete(sessionId);
    for (const key of this.userPromptRollbackTokens.keys()) {
      if (key.startsWith(`${sessionId}:`)) {
        this.userPromptRollbackTokens.delete(key);
      }
    }
    this.deferredCompletions.delete(sessionId);
    if (options.reason === 'process-closed') {
      closeAgentIslandSessionPreservingUnread(this.state, sessionId, Date.now());
    } else {
      this.silencedRelayHolds.release(sessionId);
      this.unreadAttentionGenerationBySession.delete(sessionId);
      this.bumpManualUnreadOpSeq(sessionId);
      this.sidebarFacts.delete(sessionId);
      this.sidebarFactsLoading.delete(sessionId);
      this.forgetPersistedManualUnread(sessionId);
      this.restoredUnreadIds.delete(sessionId);
      this.pageSessionIds.delete(sessionId);
      removeAgentIslandSession(this.state, sessionId);
      this.sessionActivityRelay.ensureSessionTerminalClear(sessionId, { sessionRemoved: true });
    }
    this.deletePermissionRequestsForSession(sessionId);
    this.publish();
  }

  handleSessionStopped(sessionId: string, providerTurnId: string | null = null): void {
    this.invalidateIssueConfirmations(sessionId);
    this.advanceInteractionEpoch(sessionId);
    this.stoppedProviderTurnIdBySession.delete(sessionId);
    if (providerTurnId) {
      this.stoppedProviderTurnIdBySession.set(sessionId, providerTurnId);
    }
    this.stoppedSessionIds.add(sessionId);
    this.replacementTurnPendingSessionIds.delete(sessionId);
    this.replacementTurnDispatchingSessionIds.delete(sessionId);
    this.clearSilencedRunForSession(sessionId);
    this.sessionHadAttentionAtRunStart.delete(sessionId);
    this.unreadAttentionGenerationBySession.delete(sessionId);
    this.bumpManualUnreadOpSeq(sessionId);
    for (const key of this.userPromptRollbackTokens.keys()) {
      if (key.startsWith(`${sessionId}:`)) {
        this.userPromptRollbackTokens.delete(key);
      }
    }
    this.deferredCompletions.delete(sessionId);
    this.clearDeferredRemoteAuthError(sessionId);
    this.deletePermissionRequestsForSession(sessionId);
    const hadRelayHold = this.silencedRelayHolds.release(sessionId);
    const hadSession = this.state.sessions.has(sessionId);
    const hadUnread = this.state.remoteUnreadTerminals.has(sessionId);
    this.forgetPersistedManualUnread(sessionId);
    removeAgentIslandSession(this.state, sessionId);
    if (hadSession || hadUnread || hadRelayHold) this.publish();
  }

  private advanceInteractionEpoch(sessionId: string): number {
    this.interactionEpochSequence += 1;
    this.interactionEpochBySession.set(sessionId, this.interactionEpochSequence);
    return this.interactionEpochSequence;
  }

  private restoreInteractionEpoch(sessionId: string, epoch: number | undefined): void {
    if (epoch === undefined) {
      this.interactionEpochBySession.delete(sessionId);
      return;
    }
    this.interactionEpochBySession.set(sessionId, epoch);
  }

  private bumpManualUnreadOpSeq(sessionId: string): number {
    const next = ++this.manualUnreadOpSeq;
    this.manualUnreadOpSeqBySession.set(sessionId, next);
    return next;
  }

  handleSessionAttentionCleared(
    sessionId: string,
    source: 'explicit' | 'passive' = 'passive',
    expectedCompletionToken?: string,
    options?: { fromRemote?: boolean },
  ): { cleared: boolean; completionToken?: string } {
    this.ensureManualUnreadHydrated();
    const allowUnversionedManualUnread = options?.fromRemote !== true;
    const isVersionedOrRemoteReceipt =
      options?.fromRemote === true || expectedCompletionToken !== undefined;
    if (isAgentIslandDeviceSession(this.state, sessionId)) {
      const tokenBefore = getAgentIslandCompletionToken(this.state, sessionId);
      const deviceAck = acknowledgeAgentIslandSessionRead(this.state, sessionId, Date.now(), {
        source,
        expectedCompletionToken,
        allowUnversionedManualUnread,
      });
      if (deviceAck === 'stale-token') {
        return { cleared: false };
      }
      if (!isVersionedOrRemoteReceipt) {
        this.bumpManualUnreadOpSeq(sessionId);
      }
      if (deviceAck === 'cleared') {
        this.publish();
        return { cleared: true, ...(tokenBefore ? { completionToken: tokenBefore } : {}) };
      }
      return { cleared: true };
    }
    const tokenBefore = getAgentIslandCompletionToken(this.state, sessionId);
    const ack = acknowledgeAgentIslandSessionRead(this.state, sessionId, Date.now(), {
      source,
      expectedCompletionToken,
      allowUnversionedManualUnread,
    });
    if (ack === 'stale-token') {
      log.debug(`session read ack: session=${sessionId} source=${source} state=stale-token; ignored`);
      return { cleared: false };
    }
    if (ack === 'error-immune') return { cleared: true };
    if (!isVersionedOrRemoteReceipt) {
      this.bumpManualUnreadOpSeq(sessionId);
    }
    if (ack === 'not-found') {
      const generation = this.unreadAttentionGenerationBySession.get(sessionId) ?? 0;
      void getSessionRowSnapshot(sessionId)
        .then((row) => {
          if ((this.unreadAttentionGenerationBySession.get(sessionId) ?? 0) !== generation) {
            log.debug(`session read ack: session=${sessionId} source=${source} state=not-found; superseded`);
            return;
          }
          if (this.state.sessions.has(sessionId) || this.state.remoteUnreadTerminals.has(sessionId)) {
            log.debug(`session read ack: session=${sessionId} source=${source} state=not-found; live-or-unread returned, withheld`);
            return;
          }
          if (!row) {
            log.debug(`session read ack: session=${sessionId} source=${source} state=not-found; no local row, withheld`);
            return;
          }
          this.forgetPersistedManualUnread(sessionId);
          retireReadMobileNotifications(sessionId);
          this.sessionActivityRelay.ensureSessionTerminalClear(sessionId);
          log.debug(`session read ack: session=${sessionId} source=${source} state=not-found; local row found, terminal clear ensured`);
        })
        .catch(() => undefined);
      return { cleared: true };
    }
    this.forgetPersistedManualUnread(sessionId);
    this.restoredUnreadIds.delete(sessionId);
    this.pageSessionIds.delete(sessionId);
    if (this.sessionHadAttentionAtRunStart.has(sessionId)) {
      this.sessionHadAttentionAtRunStart.set(sessionId, false);
    }
    this.unreadAttentionGenerationBySession.delete(sessionId);
    this.sessionActivityRelay.ensureSessionTerminalClear(sessionId);
    if (ack === 'cleared') { retireReadMobileNotifications(sessionId); this.publish(); }
    if (this.unreadHandoffWritten) this.handOffCompletedUnread();
    log.debug(`session read ack: session=${sessionId} source=${source} state=${ack}`);
    return {
      cleared: true,
      ...(ack === 'cleared' && tokenBefore ? { completionToken: tokenBefore } : {}),
    };
  }

  private resolveManualUnreadStorageScope(): { userDataDir: string; ownerId: string } | null {
    if (this.deps.getManualUnreadStorageScope) {
      return this.deps.getManualUnreadStorageScope();
    }
    const ownerId = getActiveAppSession().dataOwnerId;
    if (!ownerId) return null;
    try {
      const userDataDir = app.getPath('userData');
      return userDataDir ? { userDataDir, ownerId } : null;
    } catch {
      return null;
    }
  }

  private ensureManualUnreadHydrated(): void {
    const scope = this.resolveManualUnreadStorageScope();
    if (!scope) return;
    const scopeKey = `${scope.userDataDir}\u0000${scope.ownerId}`;
    if (this.hydratedManualUnreadScopeKey === scopeKey) return;
    this.hydratedManualUnreadScopeKey = scopeKey;
    const now = Date.now();
    const loaded = readManualUnreadStore(scope.userDataDir, scope.ownerId, now);
    this.manualUnreadEntries.clear();
    for (const [sessionId, entry] of loaded) {
      if (this.archivedSessionIds.has(sessionId)) continue;
      this.manualUnreadEntries.set(sessionId, entry);
    }
    hydrateAgentIslandManualUnread(this.state, this.manualUnreadEntries.entries(), now);
    this.handedOffUnreadIds.clear();
    this.restoredUnreadIds.clear();
    for (const sessionId of this.manualUnreadEntries.keys()) {
      if (!this.state.sessions.has(sessionId)) this.restoredUnreadIds.add(sessionId);
    }
    const handoff = takeUnreadHandoff(scope.userDataDir, scope.ownerId, now);
    this.restoredAwaitingQuestions.clear();
    this.restoredAwaitingInputs.clear();
    this.handoffPendingQuestions = null;
    this.unreadHandoffWritten = false;
    this.restoredQuestionChecks.clear();
    this.stopRestoredQuestionDbWaits();
    this.restoredQuestionClaims.clear();
    for (const { sessionId, questions } of handoff.awaitingQuestions) {
      if (this.archivedSessionIds.has(sessionId) || !questions?.length) continue;
      this.checkRestoredQuestions(sessionId, questions);
    }
    this.scheduleRestoredAwaitingExpiry();
    for (const { sessionId, completionToken, completedAt } of handoff.entries) {
      if (this.archivedSessionIds.has(sessionId) || this.state.sessions.has(sessionId) || this.state.remoteUnreadTerminals.has(sessionId)) continue;
      this.state.remoteUnreadTerminals.set(sessionId, { sessionId, phase: 'completed', lastActivityAt: completedAt, completionToken, completionNotification: 'silent' });
      this.handedOffUnreadIds.add(sessionId);
      this.restoredUnreadIds.add(sessionId);
    }
  }

  handOffCompletedUnread(): void {
    const scope = this.resolveManualUnreadStorageScope();
    if (!scope) return;
    try {
      const entries = this.getLocalTaskOverview().flatMap((row) => row.phase === 'completed' && row.attention && row.completionToken
        && !isAgentIslandManualUnread(this.state, row.sessionId)
        ? [{ sessionId: row.sessionId, completionToken: row.completionToken,
          completedAt: this.state.sessions.get(row.sessionId)?.completedAt ?? row.lastActivityAt }]
        : []);
      const written = new Set(entries.map((entry) => entry.sessionId));
      for (const sessionId of this.handedOffUnreadIds) {
        const unread = this.state.remoteUnreadTerminals.get(sessionId);
        if (written.has(sessionId) || this.archivedSessionIds.has(sessionId) || unread?.phase !== 'completed' || !unread.completionToken) continue;
        entries.push({ sessionId, completionToken: unread.completionToken, completedAt: unread.lastActivityAt });
      }
      const now = Date.now();
      const awaiting = new Map([...this.restoredAwaitingQuestions].map(([sessionId, { cards }]) => [sessionId, [...cards]]));
      if (!this.handoffPendingQuestions) {
        this.handoffPendingQuestions = new Map();
        let pending: ReturnType<typeof listPendingAsyncQuestions> = [];
        try { pending = listPendingAsyncQuestions(); } catch (err) { log.warn('async question handoff list failed', { error: String(err) }); }
        for (const { sessionId, minutes, questions } of pending) {
          const session = this.state.sessions.get(sessionId);
          const from = session?.running ? now : session?.lastActivityAt;
          if (from === undefined || isOrcaWorkerForActivity(sessionId)) continue;
          const until = Math.min(minutes > 0 ? from + minutes * 60_000 : Infinity, now + 86_400_000);
          this.handoffPendingQuestions.set(sessionId, questions.map((card) => ({ ...card, until })));
        }
      }
      for (const [sessionId, pendingCards] of this.handoffPendingQuestions) {
        const cards = awaiting.get(sessionId) ?? [];
        for (const card of pendingCards) if (!cards.some((item) => item.clientId === card.clientId)) cards.push(card);
        awaiting.set(sessionId, cards);
      }
      writeCompletedUnreadHandoff(scope.userDataDir, scope.ownerId, entries, [...awaiting].flatMap(([sessionId, cards]) => {
        const live = cards.filter((card) => card.until > now);
        return live.length && !this.archivedSessionIds.has(sessionId)
          ? [{ sessionId, until: Math.max(...live.map((card) => card.until)), questions: live }] : [];
      }));
      this.unreadHandoffWritten = true;
    } catch (err) {
      log.warn('completed unread handoff failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private checkRestoredQuestions(sessionId: string, cards: AwaitingQuestionCard[], attempt = 0): void {
    const seq = ++this.restoredQuestionCheckSeq;
    this.restoredQuestionChecks.set(sessionId, seq);
    void verifyRestoredAsyncQuestions(sessionId, cards).then((valid) => {
      if (this.restoredQuestionChecks.get(sessionId) !== seq) return;
      this.restoredQuestionChecks.delete(sessionId);
      this.stopRestoredQuestionDbWait(sessionId);
      if (!valid.length || this.archivedSessionIds.has(sessionId)) return;
      this.restoredAwaitingQuestions.set(sessionId, { batch: randomUUID(), cards: valid });
      this.restoredQuestionsChanged(sessionId);
    }, (error) => {
      if (this.restoredQuestionChecks.get(sessionId) !== seq) return;
      log.warn('restored question check failed', { sessionId, attempt, error: String(error) });
      this.stopRestoredQuestionDbWait(sessionId);
      const stop = onCurrentDbClientInstalled(() => {
        stop();
        if (this.restoredQuestionDbWaits.get(sessionId) === stop) this.restoredQuestionDbWaits.delete(sessionId);
        if (this.restoredQuestionChecks.get(sessionId) === seq) this.checkRestoredQuestions(sessionId, cards);
      });
      this.restoredQuestionDbWaits.set(sessionId, stop);
      if (attempt >= 2) return;
      setTimeout(() => {
        if (this.restoredQuestionChecks.get(sessionId) === seq) this.checkRestoredQuestions(sessionId, cards, attempt + 1);
      }, 2_000 * 4 ** attempt).unref?.();
    });
  }

  private stopRestoredQuestionDbWait(sessionId: string): void {
    this.restoredQuestionDbWaits.get(sessionId)?.();
    this.restoredQuestionDbWaits.delete(sessionId);
  }

  private stopRestoredQuestionDbWaits(): void {
    for (const stop of this.restoredQuestionDbWaits.values()) stop();
    this.restoredQuestionDbWaits.clear();
  }

  private restoredQuestionsChanged(sessionId: string): void {
    this.scheduleRestoredAwaitingExpiry();
    this.notifyTaskOverview();
    if (this.restoredAwaitingQuestions.has(sessionId)) this.scheduleRestoredValidationFlush();
    this.publishSessionActivityRelay();
    for (const win of BrowserWindow.getAllWindows()) {
      if (isAppContentWindow(win) && !win.webContents.isDestroyed()) win.webContents.send(AGENT_ISLAND_RESTORED_AWAITING_QUESTIONS_CHANNEL);
    }
    try { notifyRestoredQuestionsChanged(sessionId); } catch (error) { log.warn('restored question update failed', { error: String(error) }); }
  }

  forgetRestoredAwaitingQuestion(sessionId: string): void {
    this.restoredQuestionChecks.delete(sessionId);
    this.stopRestoredQuestionDbWait(sessionId);
    this.restoredAwaitingInputs.delete(sessionId);
    this.handoffPendingQuestions?.delete(sessionId);
    if (!this.restoredAwaitingQuestions.delete(sessionId)) return;
    const session = this.state.sessions.get(sessionId);
    if (session?.phase === 'completed') session.completionNotification = 'silent';
    this.replaySessionActivity(undefined, sessionId);
    this.restoredQuestionsChanged(sessionId);
  }

  private forgetRestoredQuestion(sessionId: string, clientId: string): void {
    const current = this.restoredAwaitingQuestions.get(sessionId);
    if (!current?.cards.some((card) => card.clientId === clientId)) return;
    const cards = current.cards.filter((card) => card.clientId !== clientId);
    if (!cards.length) return this.forgetRestoredAwaitingQuestion(sessionId);
    this.restoredAwaitingQuestions.set(sessionId, { ...current, cards });
    this.restoredQuestionsChanged(sessionId);
  }

  private restoredFollowUpCard(sessionId: string, clientId: unknown): AwaitingQuestionCard | undefined {
    const requestId = parseAskUserFollowUpClientId(clientId);
    return requestId ? this.restoredAwaitingQuestions.get(sessionId)?.cards.find((card) => card.requestId === requestId) : undefined;
  }

  noteUserInput(sessionId: string, clientId: string): void {
    if (!this.restoredAwaitingQuestions.has(sessionId) && !this.handoffPendingQuestions?.has(sessionId)) return;
    const inputs = this.restoredAwaitingInputs.get(sessionId) ?? new Set<string>();
    inputs.add(clientId);
    this.restoredAwaitingInputs.set(sessionId, inputs);
  }

  noteInputAccepted(sessionId: string, clientId: string): void {
    const requestId = parseAskUserFollowUpClientId(clientId);
    const claim = requestId ? this.restoredQuestionClaims.get(`${sessionId}\u0000${requestId}`) : undefined;
    if (requestId) {
      if (claim?.clientId === clientId) claim.committed = true;
      this.restoredAwaitingInputs.get(sessionId)?.delete(clientId);
      const card = this.restoredFollowUpCard(sessionId, clientId);
      if (card) this.forgetRestoredQuestion(sessionId, card.clientId);
      return;
    }
    if (this.restoredAwaitingInputs.get(sessionId)?.has(clientId)) this.forgetRestoredAwaitingQuestion(sessionId);
  }

  noteAcceptedUserInput(sessionId: string): void {
    this.forgetRestoredAwaitingQuestion(sessionId);
  }

  claimRestoredQuestionFollowUp(
    sessionId: string, clientId: string, isQueued: (clientId: string) => boolean, fromRestoredBar = false,
  ): void {
    const requestId = parseAskUserFollowUpClientId(clientId);
    if (!requestId) return;
    const key = `${sessionId}\u0000${requestId}`;
    const claimed = this.restoredQuestionClaims.get(key);
    if (claimed?.clientId === clientId) return;
    const card = this.restoredFollowUpCard(sessionId, clientId);
    const answeredElsewhere = !!claimed && (claimed.committed || claimed.preparing || isQueued(claimed.clientId));
    if ((fromRestoredBar && !card) || (card && answeredElsewhere)) {
      throwIpcError('PRECONDITION_FAILED', RESTORED_QUESTION_ALREADY_ANSWERED);
    }
    if (card) this.restoredQuestionClaims.set(key, { clientId, preparing: true, committed: false });
  }

  settleRestoredQuestionFollowUp(sessionId: string, clientId: string, isQueued: (clientId: string) => boolean): void {
    const key = `${sessionId}\u0000${parseAskUserFollowUpClientId(clientId)}`;
    const claimed = this.restoredQuestionClaims.get(key);
    if (claimed?.clientId !== clientId || claimed.committed) return;
    if (isQueued(clientId)) claimed.preparing = false;
    else this.restoredQuestionClaims.delete(key);
  }

  releaseRestoredQuestionFollowUp(sessionId: string, clientId: string): void {
    const requestId = parseAskUserFollowUpClientId(clientId);
    const key = `${sessionId}\u0000${requestId}`;
    const claimed = requestId ? this.restoredQuestionClaims.get(key) : undefined;
    if (claimed?.clientId === clientId && !claimed.committed) this.restoredQuestionClaims.delete(key);
  }

  async refreshRestoredQuestions(sessionId: string): Promise<void> {
    const current = this.restoredAwaitingQuestions.get(sessionId);
    if (!current) return;
    const valid = await verifyRestoredAsyncQuestions(sessionId, current.cards);
    const latest = this.restoredAwaitingQuestions.get(sessionId);
    if (latest !== current || valid.length === current.cards.length) return;
    if (!valid.length) return this.forgetRestoredAwaitingQuestion(sessionId);
    this.restoredAwaitingQuestions.set(sessionId, { ...current, cards: valid });
    this.restoredQuestionsChanged(sessionId);
  }

  listRestoredQuestions(sessionId: string): { batch: string; cards: AwaitingQuestionCard[] } | null {
    const current = this.restoredAwaitingQuestions.get(sessionId);
    const now = Date.now();
    const cards = current?.cards.filter((card) => card.until > now) ?? [];
    return current && cards.length && !this.archivedSessionIds.has(sessionId) ? { batch: current.batch, cards } : null;
  }

  dismissRestoredQuestions(sessionId: string, batch: string): boolean {
    if (this.restoredAwaitingQuestions.get(sessionId)?.batch !== batch) return false;
    this.forgetRestoredAwaitingQuestion(sessionId);
    return true;
  }

  showsRestoredAwaiting(sessionId: string, phase: unknown, restored = this.restoredAwaitingSessionIds()): boolean {
    return restored.has(sessionId) && phase !== 'running' && phase !== 'needs-interaction';
  }

  private restoredAwaitingSessionIds(): Set<string> {
    return new Set(this.restoredAwaitingQuestions.size ? this.restoredAwaitingQuestionTasks().map((task) => task.sessionId) : []);
  }

  private withRestoredAwaiting(list: readonly AgentIslandSessionActivity[]): AgentIslandSessionActivity[] {
    const restored = this.restoredAwaitingSessionIds();
    if (!restored.size) return [...list];
    const listed = new Set(list.map((activity) => activity.sessionId));
    const missing = [...restored].filter((sessionId) => !listed.has(sessionId))
      .map((sessionId) => ({ sessionId, phase: 'needs-interaction', attention: true, compactDetail: '', isTurnRunning: false }) as AgentIslandSessionActivity);
    return [...list.map((activity) => {
      if (!this.showsRestoredAwaiting(activity.sessionId, activity.phase, restored)) return activity;
      const { completionToken: _completionToken, ...rest } = activity;
      return { ...rest, phase: 'needs-interaction' as const, attention: true, isTurnRunning: false, currentActionSummary: null };
    }), ...missing];
  }

  private buildRelaySessionActivities(
    payload = this.buildSessionActivityPayload(),
  ): AgentIslandSessionActivity[] {
    const validated = payload.filter((activity) => this.isValidatedRestoredUnread(activity.sessionId));
    return this.withRestoredAwaiting(this.silencedRelayHolds.apply(validated));
  }

  private isValidatedRestoredUnread(sessionId: string): boolean {
    if (!this.restoredUnreadIds.has(sessionId) || this.state.sessions.has(sessionId)) return true;
    const meta = this.metadataCache.get(sessionId);
    const facts = this.inboxFacts.get(sessionId);
    return meta?.companion !== undefined
      && !meta.companion?.groupId
      && meta.source !== 'plugin-page'
      && facts != null
      && facts.status === 'active';
  }

  private ensureRestoredValidated(now: number, options: { loadMetadata?: boolean } = {}): void {
    const loadMetadata = options.loadMetadata !== false;
    let missingFacts = false;
    for (const sessionId of this.restoredUnreadIds) {
      if (this.state.sessions.has(sessionId) || this.archivedSessionIds.has(sessionId)
        || !this.state.remoteUnreadTerminals.has(sessionId)) continue;
      const meta = this.metadataCache.get(sessionId);
      if (meta?.companion === undefined) {
        if (loadMetadata) this.ensureMetadata(sessionId);
        continue;
      }
      if (!meta.companion?.groupId && meta.source !== 'plugin-page' && this.inboxFacts.get(sessionId) === undefined) {
        missingFacts = true;
      }
    }
    if (!missingFacts) {
      for (const sessionId of this.restoredAwaitingQuestions.keys()) {
        if (this.archivedSessionIds.has(sessionId)) continue;
        if (this.inboxFacts.get(sessionId) === undefined) {
          missingFacts = true;
          break;
        }
      }
    }
    if (missingFacts) this.collectTaskOverview(now, { loadMissing: false });
  }

  private scheduleRestoredValidationFlush(): void {
    if (this.restoredValidationFlushScheduled) return;
    this.restoredValidationFlushScheduled = true;
    const epoch = this.restoredValidationEpoch;
    queueMicrotask(() => {
      if (this.restoredValidationEpoch !== epoch) return;
      this.restoredValidationFlushScheduled = false;
      this.ensureRestoredValidated(Date.now(), { loadMetadata: false });
      this.publishSessionActivityRelay();
    });
  }

  private publishSessionActivityRelay(payload = this.buildSessionActivityPayload()): void {
    this.sessionActivityRelay.publish(this.buildRelaySessionActivities(payload));
  }

  listRestoredAwaitingQuestions(): string[] {
    return this.restoredAwaitingRows(Date.now()).map(({ sessionId }) => sessionId);
  }

  restoredAwaitingQuestionTasks(): StartupInterruptedTask[] {
    const now = Date.now();
    const rows = this.restoredAwaitingRows(now).filter(({ sessionId }) => this.inboxFacts.get(sessionId)
      && !isLocalActivitySuppressed(sessionId) && !isSessionHiddenSync(sessionId));
    return keepInboxCountedTasks(rows, (sessionId) => this.inboxFacts.get(sessionId), now).map(({ sessionId, title }) => {
      if (!this.metadataCache.has(sessionId)) this.ensureMetadata(sessionId);
      return { sessionId, title, startedAt: 0, direct: true, interruptions: [[sessionId, 0]] };
    });
  }

  private restoredAwaitingRows(now: number): AgentIslandSessionSnapshot[] {
    this.ensureManualUnreadHydrated();
    return [...this.restoredAwaitingQuestions].flatMap(([sessionId, { cards }]) => {
      const until = Math.max(...cards.map((card) => card.until));
      return until <= now ? [] : [{ sessionId, phase: 'needs-interaction', attention: true, lastActivityAt: until,
        title: this.metadataCache.get(sessionId)?.title ?? '' } as AgentIslandSessionSnapshot];
    });
  }

  private scheduleRestoredAwaitingExpiry(): void {
    clearTimeout(this.restoredAwaitingTimer);
    const next = Math.min(...[...this.restoredAwaitingQuestions.values()].flatMap(({ cards }) => cards.map((card) => card.until)));
    if (!Number.isFinite(next)) return;
    this.restoredAwaitingTimer = setTimeout(() => {
      const now = Date.now();
      const expired = [...this.restoredAwaitingQuestions].flatMap(([sessionId, { cards }]) =>
        cards.filter((card) => card.until <= now).map((card) => [sessionId, card.clientId] as const))[0];
      if (expired) this.forgetRestoredQuestion(expired[0], expired[1]);
      else this.scheduleRestoredAwaitingExpiry();
    }, Math.min(Math.max(0, next - Date.now()), 2_147_483_647));
    this.restoredAwaitingTimer.unref?.();
  }

  private dropHandedOffUnread(sessionId: string): void {
    this.restoredUnreadIds.delete(sessionId);
    if (this.handedOffUnreadIds.delete(sessionId)) this.state.remoteUnreadTerminals.delete(sessionId);
  }

  private persistManualUnreadStore(): void {
    const scope = this.resolveManualUnreadStorageScope();
    if (!scope) return;
    try {
      writeManualUnreadStore(scope.userDataDir, scope.ownerId, this.manualUnreadEntries, Date.now());
    } catch (err) {
      log.warn('persistManualUnreadStore failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private forgetPersistedManualUnread(sessionId: string): void {
    this.ensureManualUnreadHydrated();
    if (!this.manualUnreadEntries.delete(sessionId)) return;
    this.persistManualUnreadStore();
  }

  async handleManualUnreadMarked(
    sessionId: string,
    onMarked?: (result: MarkSessionUnreadResult) => void,
  ): Promise<MarkSessionUnreadResult> {
    if (!sessionId || this.archivedSessionIds.has(sessionId)) return { marked: false };
    this.ensureManualUnreadHydrated();
    const opSeq = this.bumpManualUnreadOpSeq(sessionId);
    const row = await getSessionRowSnapshot(sessionId).catch(() => null);
    if (
      this.manualUnreadOpSeqBySession.get(sessionId) !== opSeq ||
      this.archivedSessionIds.has(sessionId)
    ) {
      return { marked: false };
    }
    if (row) {
      if (row.status !== 'active' || row.archivedAt != null || row.source === 'plugin-page') {
        return { marked: false };
      }
    } else if (!this.state.sessions.has(sessionId)) {
      return { marked: false };
    }
    const now = Date.now();
    const result = markAgentIslandSessionManualUnread(this.state, sessionId, now);
    if (!result.marked || !result.completionToken) return { marked: false };
    this.bumpUnreadAttentionGeneration(sessionId);
    this.restoredUnreadIds.delete(sessionId);
    this.manualUnreadEntries.set(sessionId, {
      markedAt: now,
      completionToken: result.completionToken,
    });
    this.persistManualUnreadStore();
    onMarked?.(result);
    this.publish();
    return result;
  }

  listManualUnreadSessionIds(): string[] {
    this.ensureManualUnreadHydrated();
    const result: string[] = [];
    for (const sessionId of this.manualUnreadEntries.keys()) {
      const live = this.state.sessions.get(sessionId);
      if (live && live.sourceDeviceId === null) {
        if (live.phase === 'completed' && live.unread) result.push(sessionId);
        continue;
      }
      if (this.state.remoteUnreadTerminals.get(sessionId)?.phase === 'completed') {
        result.push(sessionId);
      }
    }
    return result;
  }

  handlePageSessionUpdate(sessionId: string, phase: string | null): void {
    if (phase !== 'completed' && phase !== 'error' &&
        this.state.remoteUnreadTerminals.get(sessionId)?.phase === 'error') return;
    const lastActivityAt = Date.now();
    this.bumpUnreadAttentionGeneration(sessionId);
    this.pageSessionIds.add(sessionId);
    this.state.remoteUnreadTerminals.set(sessionId, { sessionId, phase: phase === 'error' ? 'error' : 'completed', lastActivityAt,
      completionNotification: 'silent' });
    this.publish();
  }

  handleSessionAttentionMarked(sessionId: string): void {
    if (!markAgentIslandSessionAttention(this.state, sessionId)) return;
    this.publish();
  }

  handleSessionMetadataPatch(
    sessionId: string,
    patch: {
      title?: string | null;
      workingDir?: string | null;
      projectDir?: string | null;
      workspaceKind?: string | null;
      agentKind?: string;
      providerId?: string | null;
    },
  ): void {
    const current: AgentIslandCachedMetadata = this.metadataCache.get(sessionId) ?? {
      title: null,
      workingDir: null,
      workspaceKind: null,
    };
    const hasRoutePatch = patch.agentKind !== undefined || patch.providerId !== undefined;
    if (hasRoutePatch) {
      this.routePatchEpoch.set(sessionId, (this.routePatchEpoch.get(sessionId) ?? 0) + 1);
    }
    const nextAgentKind = patch.agentKind !== undefined ? patch.agentKind : current.agentKind;
    const nextProviderId = patch.providerId !== undefined
      ? patch.providerId
      : patch.agentKind !== undefined && current.agentKind && patch.agentKind !== current.agentKind
        ? undefined
        : current.providerId;
    const next: AgentIslandCachedMetadata = {
      ...current,
      title: patch.title !== undefined ? patch.title : current.title,
      workingDir: patch.workingDir !== undefined ? patch.workingDir : current.workingDir,
      projectDir: patch.projectDir !== undefined ? patch.projectDir : current.projectDir,
      workspaceKind: patch.workspaceKind !== undefined ? patch.workspaceKind : current.workspaceKind,
      ...(nextAgentKind !== undefined ? { agentKind: nextAgentKind } : {}),
      ...(nextProviderId !== undefined ? { providerId: nextProviderId } : {}),
    };
    if (nextProviderId === undefined) delete next.providerId;
    this.commitMetadata(
      sessionId,
      next,
      hasRoutePatch
        ? {
            authoritativeRoute: {
              ...(patch.agentKind !== undefined ? { agentKind: patch.agentKind } : {}),
              ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
            },
          }
        : undefined,
    );
  }

  handleCompanionProfileChanged(botId: string): void {
    this.companionChangeEpoch += 1;
    this.refreshCompanionSessions((identity) => identity.botId === botId);
  }

  handleBotGroupChanged(groupId: string): void {
    this.companionChangeEpoch += 1;
    this.refreshCompanionSessions((identity) => identity.groupId === groupId);
  }

  private async readCompanionIdentityFresh(sessionId: string): Promise<AgentIslandCompanionIdentity | null | undefined> {
    const seq = (this.companionReadSeq.get(sessionId) ?? 0) + 1;
    this.companionReadSeq.set(sessionId, seq);
    for (;;) {
      const epoch = this.companionChangeEpoch;
      const identity = await readAgentIslandCompanion(sessionId);
      if (this.companionReadSeq.get(sessionId) !== seq) return undefined;
      if (epoch === this.companionChangeEpoch) return identity;
    }
  }

  private refreshCompanionSessions(matches: (identity: AgentIslandCompanionIdentity) => boolean): void {
    for (const [sessionId, cached] of this.metadataCache) {
      if (!cached.companion || !matches(cached.companion)) continue;
      void this.readCompanionIdentityFresh(sessionId)
        .then((companion) => {
          if (companion === undefined) return;
          const latest = this.metadataCache.get(sessionId);
          if (latest) this.commitMetadata(sessionId, { ...latest, companion });
        })
        .catch((err) => {
          log.warn('companion identity refresh failed', {
            sessionId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }
  }

  replaySessionActivity(emit?: (payload: SessionActivityPayload) => void, sessionId?: string): void {
    this.ensureManualUnreadHydrated();
    this.ensureRestoredValidated(Date.now());
    this.sessionActivityRelay.replay(
      this.buildRelaySessionActivities(),
      emit,
      sessionId,
    );
  }

  private commitMetadata(
    sessionId: string,
    meta: AgentIslandCachedMetadata,
    options?: { authoritativeRoute?: { agentKind?: string; providerId?: string | null } },
  ): void {
    const existing = this.state.sessions.get(sessionId);
    const authoritative = options?.authoritativeRoute;
    const cachedAgentKind = authoritative?.agentKind !== undefined
      ? authoritative.agentKind
      : existing && existing.agentKind !== 'agent'
        ? existing.agentKind
        : meta.agentKind;
    const cachedProviderId = authoritative
      ? (authoritative.providerId !== undefined
        ? authoritative.providerId
        : authoritative.agentKind !== undefined && existing && existing.agentKind !== 'agent' && existing.agentKind !== authoritative.agentKind
          ? undefined
          : existing?.providerId !== undefined
            ? existing.providerId
            : meta.providerId)
      : existing?.providerId !== undefined
        ? existing.providerId
        : (!cachedAgentKind || cachedAgentKind === 'agent' || !meta.agentKind || cachedAgentKind === meta.agentKind)
          ? meta.providerId
          : undefined;
    const { agentKind: _ignoredAgentKind, providerId: _ignoredProviderId, ...restMeta } = meta;
    this.metadataCache.set(sessionId, {
      ...restMeta,
      ...(cachedAgentKind !== undefined ? { agentKind: cachedAgentKind } : {}),
      ...(cachedProviderId !== undefined ? { providerId: cachedProviderId } : {}),
    });
    const { companion } = meta;
    const canBackfillAgentKind = !authoritative && existing?.agentKind === 'agent' && Boolean(meta.agentKind);
    const effectiveAgentKind = authoritative?.agentKind ?? (canBackfillAgentKind ? meta.agentKind : existing?.agentKind);
    const canBackfillProvider = !authoritative
      && existing?.providerId === undefined
      && meta.providerId !== undefined
      && (!effectiveAgentKind || effectiveAgentKind === 'agent' || !meta.agentKind || effectiveAgentKind === meta.agentKind);
    const patched = patchAgentIslandMetadata(this.state, {
      sessionId,
      title: meta.title,
      workingDir: meta.workingDir,
      projectDir: meta.projectDir,
      workspaceKind: meta.workspaceKind,
      ...(authoritative?.agentKind !== undefined
        ? { agentKind: authoritative.agentKind }
        : canBackfillAgentKind && meta.agentKind
          ? { agentKind: meta.agentKind }
          : {}),
      ...(authoritative?.providerId !== undefined
        ? { providerId: authoritative.providerId }
        : canBackfillProvider
          ? { providerId: meta.providerId }
          : {}),
      ...(companion !== undefined ? { companion: companion?.companion ?? null } : {}),
    });
    const sidebarChanged = this.syncSidebarVisibilityState();
    if (!patched && !sidebarChanged) {
      if (this.state.remoteUnreadTerminals.has(sessionId) || this.restoredAwaitingQuestions.has(sessionId)
        || this.leadsWithRunningWorkers().has(sessionId)) this.notifyTaskOverview();
      if (this.restoredUnreadIds.has(sessionId)) this.scheduleRestoredValidationFlush();
      return;
    }
    if (companion?.groupId && this.state.sessions.get(sessionId)?.phase === 'completed') {
      completeAgentIslandSessionWithoutAttention(this.state, sessionId, Date.now(), { preserveAttention: false });
    }
    this.publish();
  }

  private hydrateMeta(
    meta: AgentIslandSessionMeta,
  ): AgentIslandSessionMeta & { title?: string | null; companion?: AgentIslandCompanionSnapshot | null } {
    const cached = this.metadataCache.get(meta.sessionId);
    const existing = this.state.sessions.get(meta.sessionId);
    const agentKind = meta.agentKind
      ?? ((!existing || existing.agentKind === 'agent') && cached?.agentKind ? cached.agentKind : undefined);
    const effectiveAgentKind = agentKind ?? existing?.agentKind;
    const existingProviderMatches = existing?.providerId !== undefined
      && (!effectiveAgentKind || effectiveAgentKind === 'agent' || existing.agentKind === 'agent' || existing.agentKind === effectiveAgentKind);
    const providerId = meta.providerId !== undefined
      ? meta.providerId
      : existingProviderMatches
        ? undefined
        : cached?.providerId !== undefined
          && (!effectiveAgentKind || effectiveAgentKind === 'agent' || !cached.agentKind || effectiveAgentKind === cached.agentKind)
          ? cached.providerId
          : undefined;
    if (cached && (meta.agentKind !== undefined || meta.providerId !== undefined)) {
      const previousCachedKind = cached.agentKind;
      if (meta.agentKind) cached.agentKind = meta.agentKind;
      if (meta.providerId !== undefined) {
        cached.providerId = meta.providerId;
      } else if (meta.agentKind && previousCachedKind && previousCachedKind !== meta.agentKind) {
        delete cached.providerId;
      }
    }
    return {
      ...meta,
      ...(agentKind !== undefined ? { agentKind } : {}),
      ...(providerId !== undefined ? { providerId } : {}),
      title: cached?.title ?? null,
      workingDir: cached?.workingDir ?? meta.workingDir,
      projectDir: cached?.projectDir !== undefined ? cached.projectDir : meta.projectDir,
      workspaceKind: cached?.workspaceKind ?? meta.workspaceKind,
      ...(cached?.companion !== undefined ? { companion: cached.companion?.companion ?? null } : {}),
    };
  }

  private async resolveProtectedFolderDenials(kinds: readonly ProtectedFolderKind[]): Promise<void> {
    for (const kind of kinds) {
      if (await this.resolveProtectedFolderDenial(kind)) return;
    }
  }

  private async resolveProtectedFolderDenial(kind: ProtectedFolderKind): Promise<boolean> {
    if (!beginProtectedFolderCheck(kind)) return false;
    try {
      const access = await probeProtectedFolderAccess(kind);
      if (access !== 'denied') {
        log.debug(`protected folder guidance skipped: kind=${kind} access=${access}`);
        return false;
      }
      markEpermGuidanceShown(kind);
      try {
        await this.showFolderEpermGuidance(kind);
      } catch (error) {
        releaseEpermGuidance(kind);
        log.warn('failed to show folder access guidance', { kind, error });
      }
      return true;
    } finally {
      endProtectedFolderCheck(kind);
    }
  }

  private async showFolderEpermGuidance(kind: ProtectedFolderKind): Promise<void> {
    const folderName = t(`fileAccess.epermGuidance.folderNames.${kind.toLowerCase()}`);
    const options = {
      type: 'warning' as const,
      title: t('fileAccess.epermGuidance.title'),
      message: t('fileAccess.epermGuidance.message').replace('{{folder}}', folderName),
      detail: t('fileAccess.epermGuidance.detail'),
      buttons: [
        t('fileAccess.epermGuidance.openSystemSettings'),
        t('fileAccess.epermGuidance.cancel'),
      ],
      defaultId: 0,
      cancelId: 1,
    };
    const mainWindow = this.deps.getMainWindow();
    const result = mainWindow && !mainWindow.isDestroyed()
      ? await dialog.showMessageBox(mainWindow, options)
      : await dialog.showMessageBox(options);
    if (result.response === 0) {
      await openFolderPrivacySettings(kind);
    }
  }

  private ensureMetadata(sessionId: string): void {
    const cached = this.metadataCache.get(sessionId);
    if (
      this.metadataLoading.has(sessionId)
      || (cached && cached.companion !== undefined && !isPlaceholderSessionTitle(cached.title))
    ) return;
    this.metadataLoading.add(sessionId);
    const startedRouteEpoch = this.routePatchEpoch.get(sessionId) ?? 0;
    void getSessionRowSnapshot(sessionId)
      .then(async (row) => {
        if (!row && this.state.remoteUnreadTerminals.has(sessionId) && !this.state.sessions.has(sessionId)) return;
        const companion = row?.source === 'bot'
          ? await this.readCompanionIdentityFresh(sessionId).catch((err) => {
            log.warn('companion identity load failed', {
              sessionId,
              error: err instanceof Error ? err.message : String(err),
            });
            return null;
          })
          : null;
        if (companion === undefined) return;
        const routeChangedDuringLoad = (this.routePatchEpoch.get(sessionId) ?? 0) !== startedRouteEpoch;
        const latestCached = routeChangedDuringLoad ? this.metadataCache.get(sessionId) : undefined;
        this.commitMetadata(sessionId, {
          title: row?.title ?? null,
          workingDir: row?.workingDir ?? null,
          projectDir: row?.projectDir ?? null,
          workspaceKind: row?.workspaceKind ?? null,
          source: row?.source ?? null,
          ...(routeChangedDuringLoad
            ? {
                ...(latestCached?.agentKind !== undefined ? { agentKind: latestCached.agentKind } : {}),
                ...(latestCached?.providerId !== undefined ? { providerId: latestCached.providerId } : {}),
              }
            : row
              ? {
                  ...(isDbEngineKind(row.agentKind) ? { agentKind: dbToMakerEngineKind(row.agentKind) } : {}),
                  providerId: row.providerId ?? null,
                }
              : {}),
          companion,
        });
      })
      .catch((err) => {
        log.warn('session metadata load failed', {
          sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.metadataLoading.delete(sessionId);
      });
  }

  private playSoundForDisplayTransition(
    previous: AgentIslandDisplayState | null,
    next: AgentIslandDisplayState,
    now: number,
  ): void {
    if (!next.visible || next.smartSuppressed) return;
    const baseline = this.baselineSoundSessionIds;
    const event = getAgentIslandSoundEventForTransition(
      previous,
      baseline.size > 0
        ? { ...next, sessions: next.sessions.filter((session) => !baseline.has(session.sessionId)) }
        : next,
      this.mutedCompletionSoundSessionIds,
      new Set(this.silencedSessionRunIds.keys()),
    );
    if (!event) return;
    this.playConfiguredSound(event, now);
  }

  private playConfiguredSound(event: AgentIslandSoundEvent, now: number): void {
    if (!this.soundSettings.enabled || this.soundSettings.volume <= 0) return;
    const sound = this.soundSettings.sounds[event];
    if (!sound || isSilentAgentIslandSoundChoice(sound)) return;
    const cooldownUntil = this.soundCooldownUntilByEvent.get(event) ?? 0;
    if (cooldownUntil > now) return;
    this.soundCooldownUntilByEvent.set(event, now + soundCooldownMsForAgentIslandEvent(event));
    this.playSoundChoice(sound);
  }

  private playSoundChoice(sound: AgentIslandSoundChoice, volume: number = this.soundSettings.volume): void {
    const normalizedVolume = normalizeAgentIslandSoundVolume(volume);
    if (normalizedVolume <= 0) return;
    if (this.isEnabled() || !this.deps.playSoundWithoutHelper) {
      this.nativeHost.playSound?.(sound, normalizedVolume);
      return;
    }
    this.deps.playSoundWithoutHelper(sound, normalizedVolume);
  }

  private markSilencedScheduleRun(runId: string, sessionId: string): void {
    if (!runId || !sessionId) return;
    const previousRunId = this.silencedSessionRunIds.get(sessionId);
    if (previousRunId && previousRunId !== runId) {
      this.clearSilencedScheduleRun(previousRunId);
    }
    this.clearSilencedRunTimer(runId);
    this.silencedRunSessionIds.set(runId, sessionId);
    this.silencedSessionRunIds.set(sessionId, runId);
    this.silencedRunHadAttention.set(runId, hasAgentIslandSessionAttention(this.state, sessionId));
  }

  private isCompletionEventSilenced(sessionId: string, event: AgentEvent): boolean {
    if (!isCompletionDoneEvent(event)) return false;
    return event.agentMeta?.botTaskCoordination === true
      || event.agentMeta?.botPrivateReply === true
      || this.isGroupLaneEvent(sessionId, event)
      || event.turnOrigin?.surface === 'im'
      || this.silencedSessionRunIds.has(sessionId)
      || isEventMarkedSilentCompletion(event);
  }

  private getInflightSilencedRunId(sessionId: string, event: AgentEvent): string | null {
    const tracked = this.silencedSessionRunIds.get(sessionId);
    if (tracked && !this.silencedRunClearTimers.has(tracked)) return tracked;
    if (isSilencedSchedulerTurn(event.turnOrigin) && event.turnOrigin?.kind === 'scheduler' && event.turnOrigin.runId) {
      return event.turnOrigin.runId;
    }
    if (event.agentMeta?.quietArchivePending === true) {
      return `silent-turn:${sessionId}`;
    }
    return null;
  }

  private findRunningActivitySnapshot(sessionId: string): AgentIslandSessionActivity | null {
    const snapshot = buildAllSessionActivitySnapshots(this.state).find((item) => item.sessionId === sessionId);
    if (!snapshot || snapshot.phase !== 'running') return null;
    return toSessionActivity(snapshot);
  }

  private isGroupLaneEvent(sessionId: string, event: AgentEvent): boolean {
    return event.agentMeta?.botGroupLane === true || !!this.metadataCache.get(sessionId)?.companion?.groupId;
  }

  private hadAttentionBeforeSilencedRun(sessionId: string): boolean {
    const runId = this.silencedSessionRunIds.get(sessionId);
    return runId ? this.silencedRunHadAttention.get(runId) === true : false;
  }

  private hadAttentionBeforeSilencedCompletion(sessionId: string): boolean {
    if (this.silencedSessionRunIds.has(sessionId)) return this.hadAttentionBeforeSilencedRun(sessionId);
    return this.sessionHadAttentionAtRunStart.get(sessionId) === true;
  }

  private userPromptRollbackKey(sessionId: string, clientId: string | undefined): string | null {
    return clientId ? `${sessionId}:${clientId}` : null;
  }

  private scheduleSilencedRunClear(runId: string, delayMs: number): void {
    if (!this.silencedRunSessionIds.has(runId)) return;
    if (this.silencedRunClearTimers.has(runId)) return;
    const timer = setTimeout(() => {
      this.silencedRunClearTimers.delete(runId);
      this.clearSilencedScheduleRun(runId);
    }, Math.max(0, delayMs));
    this.silencedRunClearTimers.set(runId, timer);
  }

  private clearCompletedSilencedRunForNewActivity(sessionId: string): void {
    const runId = this.silencedSessionRunIds.get(sessionId);
    if (!runId || !this.silencedRunClearTimers.has(runId)) return;
    this.clearSilencedScheduleRun(runId);
  }

  private clearSilencedRunForSession(sessionId: string): void {
    const runId = this.silencedSessionRunIds.get(sessionId);
    if (runId) this.clearSilencedScheduleRun(runId);
  }

  private clearSilencedScheduleRun(runId: string): void {
    this.clearSilencedRunTimer(runId);
    const sessionId = this.silencedRunSessionIds.get(runId);
    this.silencedRunSessionIds.delete(runId);
    this.silencedRunHadAttention.delete(runId);
    if (sessionId && this.silencedSessionRunIds.get(sessionId) === runId) {
      this.silencedSessionRunIds.delete(sessionId);
    }
  }

  private clearSilencedRunTimer(runId: string): void {
    const timer = this.silencedRunClearTimers.get(runId);
    if (!timer) return;
    clearTimeout(timer);
    this.silencedRunClearTimers.delete(runId);
  }

  private clearDeferredRemoteAuthError(sessionId: string): void {
    const pending = this.deferredRemoteAuthErrors.get(sessionId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.deferredRemoteAuthErrors.delete(sessionId);
  }

  private syncSessionAttention(sessionId: string): void {
    if (hasAppBadgeSessionAttention(sessionId)) {
      markAgentIslandSessionAttention(this.state, sessionId);
    }
  }

  private bumpUnreadAttentionGeneration(sessionId: string): void {
    const next = (this.unreadAttentionGenerationBySession.get(sessionId) ?? 0) + 1;
    this.unreadAttentionGenerationBySession.set(sessionId, next);
  }

  private buildSessionActivityPayload(): AgentIslandSessionActivity[] {
    this.ensureManualUnreadHydrated();
    return buildAllSessionActivitySnapshots(this.state, Date.now()).map(toSessionActivity);
  }

  private buildProcessLocalActivityPayload(
    local: readonly AgentIslandSessionActivity[],
  ): AgentIslandSessionActivity[] {
    const localIds = new Set(local.map((activity) => activity.sessionId));
    const device = buildDeviceSessionActivitySnapshots(this.state)
      .filter((snapshot) => !localIds.has(snapshot.sessionId))
      .map(toSessionActivity);
    return [...local, ...device];
  }

  getSessionActivitySnapshots(): SessionActivitySnapshot[] {
    return this.buildSessionActivityPayload().map((activity) => this.inboxActivitySnapshot(activity));
  }

  private inboxActivitySnapshot(activity: AgentIslandSessionActivity): SessionActivitySnapshot {
    const runId = this.silencedSessionRunIds.get(activity.sessionId);
    const inflightSilenced = this.silencedRelayHolds.has(activity.sessionId)
      || (runId !== undefined && !this.silencedRunClearTimers.has(runId));
    return { ...canonicalSessionActivity(activity), ...(inflightSilenced && { inflightSilenced }) };
  }

  getSessionActivityFlags(ids: Iterable<string>) {
    this.ensureManualUnreadHydrated();
    return readSessionActivityFlags(this.state, ids, Date.now());
  }

  getNotificationRequestIds(sessionId: string): string[] {
    return [...(this.state.sessions.get(sessionId)?.pendingInteractionIds ?? [])];
  }

  getLocalRunningTaskCount(): number {
    let count = 0;
    for (const task of this.state.sessions.values()) {
      if (task.sourceDeviceId === null && task.running) count++;
    }
    return count;
  }

  private startupInterrupted: {
    scope: string; epoch: number | undefined;
    tasks: readonly StartupInterruptedTask[]; awaitingAnswer: readonly StartupInterruptedTask[];
  } | undefined;

  setStartupInterruptedTasks(tasks: readonly StartupInterruptedTask[], awaitingAnswer: readonly StartupInterruptedTask[] = []): void {
    const scope = activeOwnerScopeKey();
    const epoch = getCurrentDbClientSnapshot()?.clientEpoch;
    if (this.startupInterrupted?.scope === scope && this.startupInterrupted.epoch === epoch
      && JSON.stringify([this.startupInterrupted.tasks, this.startupInterrupted.awaitingAnswer]) === JSON.stringify([tasks, awaitingAnswer])) return;
    this.startupInterrupted = { scope, epoch, tasks, awaitingAnswer };
    this.notifyTaskOverview();
  }

  private foregroundSummaryKey = '';
  private foregroundRevision = 0;

  getForegroundTaskActivity() {
    const startup = !isAppSessionBoundaryPending() && this.startupInterrupted?.scope === activeOwnerScopeKey()
      && this.startupInterrupted.epoch === getCurrentDbClientSnapshot()?.clientEpoch ? this.startupInterrupted : undefined;
    const summary = projectHostTaskActivity(this.getPhoneTaskOverview(), {
      includeCompanion: true, interrupted: startup?.tasks, awaitingAnswer: [...startup?.awaitingAnswer ?? [], ...this.restoredAwaitingQuestionTasks()],
    });
    const key = JSON.stringify(summary);
    if (key !== this.foregroundSummaryKey) {
      this.foregroundSummaryKey = key;
      this.foregroundRevision++;
    }
    return { ...summary, revision: this.foregroundRevision };
  }

  getLocalTaskActivitySnapshots(): AgentIslandSessionSnapshot[] {
    this.ensureManualUnreadHydrated();
    return buildAllSessionActivitySnapshots(this.state, Date.now());
  }

  getLocalTaskOverview(): AgentIslandSessionSnapshot[] {
    const now = Date.now();
    const { rows, restored } = this.collectTaskOverview(now, { loadMissing: true });
    return keepInboxCountedTasks(rows, (sessionId) => this.inboxFacts.get(sessionId), now)
      .filter((row) => !restored.includes(row) || this.inboxFacts.get(row.sessionId));
  }

  private collectTaskOverview(now: number, { loadMissing }: { loadMissing: boolean }) {
    this.ensureManualUnreadHydrated();
    const restored = buildRestoredUnreadTaskOverview(this.state, now).flatMap((row) => {
      if (this.archivedSessionIds.has(row.sessionId) || isLocalActivitySuppressed(row.sessionId)) return [];
      const meta = this.metadataCache.get(row.sessionId);
      if (loadMissing && meta?.companion === undefined) this.ensureMetadata(row.sessionId);
      return meta?.companion !== undefined && !meta.companion?.groupId && meta.source !== 'plugin-page'
        ? [{ ...row, title: meta.title ?? '', ...(meta.agentKind ? { agentKind: meta.agentKind } : {}) }] : [];
    });
    const rows = [...buildLocalAgentIslandTaskOverview(this.state, now, this.companionChatProjections()), ...restored];
    const restoredValidationRows: AgentIslandSessionSnapshot[] = [];
    for (const sessionId of this.restoredUnreadIds) {
      if (this.state.sessions.has(sessionId) || this.archivedSessionIds.has(sessionId)) continue;
      const unread = this.state.remoteUnreadTerminals.get(sessionId);
      if (!unread) continue;
      const meta = this.metadataCache.get(sessionId);
      if (loadMissing && meta?.companion === undefined) this.ensureMetadata(sessionId);
      if (meta?.companion !== undefined && !meta.companion?.groupId && meta.source !== 'plugin-page') {
        restoredValidationRows.push({
          sessionId,
          phase: unread.phase,
          attention: true,
          lastActivityAt: unread.lastActivityAt,
          title: meta.title ?? '',
        } as AgentIslandSessionSnapshot);
      }
    }
    const extra = new Map([
      ...this.leadRunningRows(now, loadMissing),
      ...this.restoredAwaitingRows(now),
      ...restoredValidationRows,
    ].map((row) => [row.sessionId, row]));
    for (const row of rows) extra.delete(row.sessionId);
    this.refreshInboxFacts([...rows, ...extra.values()], now);
    return { rows, restored };
  }

  getPhoneTaskOverview(): AgentIslandSessionSnapshot[] {
    const rows = this.getLocalTaskOverview();
    const now = Date.now();
    const leads = this.leadRunningRows(now).filter(({ sessionId }) => this.inboxFacts.get(sessionId)
      && !rows.some((row) => row.sessionId === sessionId));
    return [...rows, ...keepInboxCountedTasks(leads, (sessionId) => this.inboxFacts.get(sessionId), now)];
  }

  handleOrcaWorkerChanged(leadSessionId: string): void {
    for (const [worker, lead] of this.orcaWorkerLeads) if (lead === leadSessionId) this.orcaWorkerLeads.delete(worker);
    this.notifyTaskOverview();
  }

  private leadRunningRows(now: number, loadMissing = true): AgentIslandSessionSnapshot[] {
    return [...this.leadsWithRunningWorkers(loadMissing)].flatMap((sessionId) => {
      if (this.archivedSessionIds.has(sessionId) || isLocalActivitySuppressed(sessionId)) return [];
      if (loadMissing && !this.metadataCache.has(sessionId)) this.ensureMetadata(sessionId);
      return [{ sessionId, phase: 'running', attention: false, lastActivityAt: now,
        title: this.metadataCache.get(sessionId)?.title ?? '' } as AgentIslandSessionSnapshot];
    });
  }

  private leadsWithRunningWorkers(loadMissing = true): Set<string> {
    const leads = new Set(orcaWorkerSource?.runningRemoteLeads() ?? []);
    for (const [sessionId, session] of this.state.sessions) {
      if (!session.running || session.sourceDeviceId !== null || !isOrcaWorkerForActivity(sessionId)) continue;
      const lead = this.orcaWorkerLeads.get(sessionId);
      if (lead) leads.add(lead);
      else if (loadMissing && lead === undefined) this.resolveOrcaWorkerLead(sessionId);
    }
    return leads;
  }

  private resolveOrcaWorkerLead(sessionId: string): void {
    const source = orcaWorkerSource;
    if (!source || this.orcaWorkerLeadsLoading.has(sessionId)) return;
    this.orcaWorkerLeadsLoading.add(sessionId);
    void source.leadOf(sessionId).then((lead) => {
      this.orcaWorkerLeads.set(sessionId, lead);
      if (lead) this.notifyTaskOverview();
    }, () => undefined).finally(() => this.orcaWorkerLeadsLoading.delete(sessionId));
  }

  private refreshInboxFacts(rows: readonly AgentIslandSessionSnapshot[], now: number): void {
    this.inboxFacts.sync(new Map(rows.map((row) =>
      [row.sessionId, row.phase === 'running' ? 'running' : `${row.phase}:${row.lastActivityAt}`])));
    let wakeAt = Infinity;
    for (const row of rows) {
      const facts = this.inboxFacts.get(row.sessionId);
      if (facts) wakeAt = Math.min(wakeAt, taskInboxWakeAt(facts, facts.autoRuns, now));
    }
    clearTimeout(this.inboxWakeTimer);
    this.inboxWakeTimer = undefined;
    if (Number.isFinite(wakeAt)) {
      this.inboxWakeTimer = setTimeout(() => {
        this.inboxWakeTimer = undefined;
        this.notifyTaskOverview();
      }, Math.min(2_147_483_647, Math.max(1, wakeAt - now)));
      this.inboxWakeTimer.unref?.();
    }
  }

  handleSessionInboxFactsChanged(sessionId: string, turnInboxPolicy?: 'silent' | 'notify' | null): void {
    let policyChanged = false;
    if (turnInboxPolicy !== undefined) {
      const prevPolicy = this.state.turnInboxPolicies.get(sessionId)?.policy ?? null;
      if (turnInboxPolicy === 'silent' || turnInboxPolicy === 'notify') {
        if (prevPolicy !== turnInboxPolicy) {
          this.state.turnInboxPolicies.set(sessionId, { policy: turnInboxPolicy, at: Date.now() });
          policyChanged = true;
        }
      } else if (this.state.turnInboxPolicies.delete(sessionId)) {
        policyChanged = true;
      }
    }
    const hadCachedOrLoading = this.inboxFacts.discard(sessionId);
    if (policyChanged) {
      this.publish();
    } else if (hadCachedOrLoading || this.startupInterrupted?.tasks.length || this.startupInterrupted?.awaitingAnswer.length) {
      this.notifyTaskOverview();
    }
  }

  getSessionActivitySnapshot(sessionId: string): SessionActivitySnapshot | null {
    const activity = this.buildSessionActivityPayload()
      .find((item) => item.sessionId === sessionId);
    return activity ? this.inboxActivitySnapshot(activity) : null;
  }

  isToolCallInFlight(sessionId: string): boolean {
    const session = this.state.sessions.get(sessionId);
    return !!session && session.running && session.phase === 'running'
      && (session.currentToolUseId !== null || session.workingTools.size > 0);
  }

  subscribeSessionActivity(
    listener: (transition: SessionActivityTransition) => void,
  ): () => void {
    this.sessionActivityListeners.add(listener);
    return () => this.sessionActivityListeners.delete(listener);
  }

  getAttentionCount(): number {
    return this.attentionCount;
  }

  getTaskOverview(): AgentIslandSessionSnapshot[] {
    return buildAgentIslandTaskOverview(this.state, Date.now(), this.companionChatProjections(), this.listRestoredUnreadRows());
  }

  listRestoredUnreadRows(): AgentIslandSessionSnapshot[] {
    return this.getLocalTaskOverview()
      .filter((row) => !this.state.sessions.has(row.sessionId) && this.state.remoteUnreadTerminals.has(row.sessionId));
  }

  isUnvalidatedRestoredUnread(sessionId: string): boolean {
    return !this.isValidatedRestoredUnread(sessionId);
  }

  private isPublishableActiveSessionActivity(activity: AgentIslandSessionActivity): boolean {
    if (!activity.sessionId || this.archivedSessionIds.has(activity.sessionId)
      || isSessionHiddenSync(activity.sessionId) || this.pageSessionIds.has(activity.sessionId)) return false;
    if (!this.state.sessions.has(activity.sessionId)) {
      const facts = this.inboxFacts.get(activity.sessionId);
      if (facts && facts.status !== 'active') return false;
    }
    const meta = this.metadataCache.get(activity.sessionId);
    if (meta?.companion?.groupId || meta?.source === 'plugin-page') return false;
    if (isOrcaWorkerForActivity(activity.sessionId)) {
      return activity.phase === 'running' || activity.phase === 'needs-interaction';
    }
    return activity.phase === 'running'
      || activity.phase === 'needs-interaction'
      || activity.attention === true;
  }

  listPublishableActiveSessions(): Array<{ sessionId: string } & Record<string, unknown>> {
    this.ensureManualUnreadHydrated();
    this.ensureRestoredValidated(Date.now());
    const rows: Array<{ sessionId: string } & Record<string, unknown>> = [];
    const seen = new Set<string>();
    for (const activity of this.buildRelaySessionActivities()) {
      if (seen.has(activity.sessionId) || !this.isPublishableActiveSessionActivity(activity)) continue;
      seen.add(activity.sessionId);
      const orcaWorker = isOrcaWorkerForActivity(activity.sessionId);
      const manualUnread = activity.phase === 'completed' && isAgentIslandManualUnread(this.state, activity.sessionId);
      const lastActivityAtMs = activity.errorOccurredAtMs
        ?? (typeof activity.lastActivityAtMs === 'number' ? activity.lastActivityAtMs : undefined);
      const summary = !orcaWorker && !manualUnread && typeof activity.currentActionSummary === 'string'
        ? activity.currentActionSummary.trim()
        : '';
      rows.push({
        sessionId: activity.sessionId,
        agentKind: this.state.sessions.get(activity.sessionId)?.agentKind
          ?? this.metadataCache.get(activity.sessionId)?.agentKind,
        workDir: '',
        capabilities: undefined,
        isTurnRunning: false,
        activityPhase: activity.phase,
        activityAttention: orcaWorker ? false : activity.attention,
        ...(!orcaWorker && activity.completionToken ? { activityCompletionToken: activity.completionToken } : {}),
        ...(typeof activity.startedAtMs === 'number' ? { activityStartedAtMs: activity.startedAtMs } : {}),
        ...(typeof lastActivityAtMs === 'number' ? { activityLastActivityAtMs: lastActivityAtMs } : {}),
        ...(summary ? { activityCurrentActionSummary: summary } : {}),
      });
    }
    return rows;
  }

  subscribeTaskOverview(listener: () => void): () => void {
    this.taskOverviewListeners.add(listener);
    return () => this.taskOverviewListeners.delete(listener);
  }

  openTaskOverviewSession(sessionId: string): void {
    this.focusSession(sessionId);
  }

  subscribeAttentionCount(listener: (count: number) => void): () => void {
    this.attentionCountListeners.add(listener);
    return () => this.attentionCountListeners.delete(listener);
  }

  private notifyTaskOverview(): void {
    for (const listener of this.taskOverviewListeners) {
      try { listener(); } catch (error) {
        log.warn('task overview listener failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private publishAttentionCount(count: number): void {
    this.notifyTaskOverview();
    if (count === this.attentionCount) return;
    this.attentionCount = count;
    for (const listener of this.attentionCountListeners) {
      try {
        listener(count);
      } catch (error) {
        log.warn('attention count listener failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private emitSessionActivityTransitions(
    list: readonly AgentIslandSessionActivity[],
    changedAtMs: number,
  ): void {
    const next = new Map(list.map((snapshot) => [snapshot.sessionId, snapshot]));
    const sessionIds = new Set([
      ...this.sessionActivitySubscriptionCursor.keys(),
      ...next.keys(),
    ]);
    for (const sessionId of sessionIds) {
      const previous = this.sessionActivitySubscriptionCursor.get(sessionId) ?? null;
      const current = next.get(sessionId) ?? null;
      if (previous && current && sessionActivitySnapshotsEqual(previous, current)) continue;
      if (hasTaskChangeListener('state') && taskStateActivityChanged(previous, current)) {
        publishTaskChange({ kind: 'state', sessionId, state: {
          activity: current ? canonicalSessionActivity(current) : null, changedAtMs,
        } }, getSafeDataOwnerPushStamp());
      }
      for (const listener of this.sessionActivityListeners) {
        try {
          listener({
            sessionId,
            previous: previous ? canonicalSessionActivity(previous) : null,
            current: current ? canonicalSessionActivity(current) : null,
            changedAtMs,
          });
        } catch (error) {
          log.warn('session activity listener failed', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    this.sessionActivitySubscriptionCursor = next;
  }

  private emitSessionActivityToRenderer(): void {
    const payload = this.buildSessionActivityPayload();
    this.publishSessionActivityRelay(payload);
    this.emitSessionActivityTransitions(payload, Date.now());
    this.notifySessionActivityConsumer(this.buildProcessLocalActivityPayload(payload));
    const windows = BrowserWindow.getAllWindows().filter(
      (win) => isAppContentWindow(win) && !isPrewarmedSecondaryWindow(win),
    );
    if (windows.length === 0) return;
    for (const win of windows) {
      const wc = win.webContents;
      if (wc && !wc.isDestroyed()) wc.send(AGENT_ISLAND_SESSION_SNAPSHOTS_CHANNEL, payload);
    }
  }

  private notifySessionActivityConsumer(activity: readonly AgentIslandSessionActivity[]): void {
    try {
      this.deps.onSessionActivityChange?.(activity);
    } catch (error) {
      log.warn('process-local session activity consumer failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private syncDisplaySuppression(): void {
    for (const [sessionId, session] of this.state.sessions) {
      setAgentIslandSessionDisplaySuppressed(
        this.state,
        sessionId,
        session.sourceDeviceId === null && isLocalActivitySuppressed(sessionId),
      );
    }
    this.syncSidebarVisibilityState();
  }

  private hasActiveSidebarFallbackRules(): boolean {
    const rules = this.sidebarVisibility?.fallbackRules;
    return Boolean(
      rules && (rules.hideAutomations || rules.hideIm || rules.hideTaskCreated || rules.hideGroupChat || rules.hideTeammates),
    );
  }

  private isLocalSessionSidebarHidden(
    sessionId: string,
    activityOverride?: Pick<SessionActivitySnapshot, 'phase' | 'attention'> | null,
  ): boolean {
    const visibility = this.sidebarVisibility;
    if (!visibility) return false;
    const activity = activityOverride !== undefined
      ? activityOverride
      : (readSessionActivityFlags(this.state, [sessionId], Date.now()).get(sessionId) ?? null);
    if (visibility.hiddenSessionIds.has(sessionId)) {
      if (
        visibility.taskCreatedOnlyHiddenSessionIds.has(sessionId)
        && activity
        && isSessionRightStatusWaitingOrError(resolveSessionRightStatus(activity))
      ) {
        return false;
      }
      return true;
    }
    if (visibility.knownSessionIds.has(sessionId)) return false;
    if (!this.hasActiveSidebarFallbackRules()) return false;
    const facts = this.sidebarFacts.get(sessionId);
    if (facts) {
      return isLocalSessionHiddenByFallbackRules(facts, visibility.fallbackRules, activity);
    }
    this.ensureSidebarFacts(sessionId);
    if (this.sidebarFactsLoading.has(sessionId)) {
      const rules = visibility.fallbackRules;
      if (
        !rules.hideAutomations
        && !rules.hideIm
        && !rules.hideGroupChat
        && !rules.hideTeammates
        && activity
        && isSessionRightStatusWaitingOrError(resolveSessionRightStatus(activity))
      ) {
        return false;
      }
      return true;
    }
    const cached = this.metadataCache.get(sessionId);
    if (!cached) return false;
    return isLocalSessionHiddenByFallbackRules(
      {
        source: cached.source ?? null,
        title: cached.title,
        pinnedAt: null,
        hasCreatedBySession: false,
        workingDir: cached.workingDir,
        projectDir: cached.projectDir ?? null,
        companionRole: cached.companion?.groupId ? 'group' : (cached.companion ? 'canonical' : null),
      },
      visibility.fallbackRules,
      activity,
    );
  }

  private ensureSidebarFacts(sessionId: string): void {
    if (this.sidebarFacts.has(sessionId) || this.sidebarFactsLoading.has(sessionId)) return;
    const reader = this.deps.readSessionSidebarFacts ?? readAgentIslandSessionSidebarFacts;
    const epoch = this.sidebarFactsEpoch;
    this.sidebarFactsLoading.add(sessionId);
    void reader(sessionId)
      .catch(() => null)
      .then((facts) => {
        if (epoch !== this.sidebarFactsEpoch || !this.state.sessions.has(sessionId)) return;
        this.sidebarFactsLoading.delete(sessionId);
        const wasSuppressed = isAgentIslandSessionDisplaySuppressed(this.state, sessionId);
        this.sidebarFacts.set(sessionId, facts);
        const changed = this.syncSidebarVisibilityState();
        if (wasSuppressed && !isAgentIslandSessionDisplaySuppressed(this.state, sessionId)) {
          this.baselineSoundSessionIds.add(sessionId);
        }
        if (changed) this.publish();
      });
  }

  private syncSidebarVisibilityState(): boolean {
    const nextHidden = new Set<string>();
    if (this.sidebarVisibility) {
      for (const sessionId of this.sidebarVisibility.hiddenSessionIds) {
        if (this.isLocalSessionSidebarHidden(sessionId)) {
          nextHidden.add(sessionId);
        }
      }
      for (const [sessionId, session] of this.state.sessions) {
        if (session.sourceDeviceId !== null) continue;
        if (this.isLocalSessionSidebarHidden(sessionId)) {
          nextHidden.add(sessionId);
        }
      }
    }
    let activeSessionChanged = false;
    for (const sessionId of Array.from(this.state.sidebarHiddenSessionIds)) {
      if (nextHidden.has(sessionId)) continue;
      setAgentIslandSessionSidebarHidden(this.state, sessionId, false);
      if (this.state.sessions.has(sessionId)) activeSessionChanged = true;
    }
    for (const sessionId of nextHidden) {
      if (setAgentIslandSessionSidebarHidden(this.state, sessionId, true) && this.state.sessions.has(sessionId)) {
        activeSessionChanged = true;
      }
    }
    return activeSessionChanged;
  }

  refreshCoverVisibility(): void {
    this.publish();
  }

  private publish(): void {
    this.publishState();
    if (resumeAgentIslandBackgroundWork(this.state, Date.now())) this.publishState();
  }

  private publishState(): void {
    this.syncDisplaySuppression();
    const now = Date.now();
    if (!this.enabledSynced) {
      this.mutedCompletionSoundSessionIds.clear();
      this.clearStreamingPreviewPublishTimer();
      this.clearPublishTimer();
      return;
    }
    const localizedStrings = this.getLocalizedStrings();
    const soundDisplayState = withAgentIslandConfig(
      buildAgentIslandDisplayState(this.state, now), this.soundSettings, this.mascotSkin, this.quota, localizedStrings,
    );
    const chatDisplayState = this.companionChats.size > 0
      ? withAgentIslandConfig(
        buildAgentIslandDisplayState(this.state, now, this.companionChatProjections()),
        this.soundSettings, this.mascotSkin, this.quota, localizedStrings,
      )
      : soundDisplayState;
    const { pillSnapshot } = chatDisplayState;
    const priorityId = pillSnapshot.priorityId;
    const prioritySession = priorityId ? this.state.sessions.get(priorityId) : undefined;
    const priorityDeviceId = prioritySession?.sourceDeviceId
      ?? (priorityId ? this.companionChats.get(priorityId)?.input.deviceId : undefined);
    const taskUrl = priorityId && !prioritySession?.groupChat
      ? buildSessionDeepLink(priorityId, { deviceId: priorityDeviceId })
      : undefined;
    this.deps.liveActivity?.sync(agentIslandLiveActivityStateFromPill(
      pillSnapshot,
      this.mascotSkin,
      {
        countLabels: {
          attention: t('agentIsland.native.summaryAttention'),
          inProgress: t('agentIsland.native.summaryInProgress'),
          pending: t('agentIsland.native.summaryPending'),
          unread: t('agentIsland.native.summaryUnread'),
        },
        needsInput: t(prioritySession?.interactionKind === 'permission'
          ? 'agentIsland.native.awaitingPermission'
          : prioritySession?.interactionKind === 'ask_user_question'
            ? 'agentIsland.native.awaitingQuestion'
            : prioritySession?.interactionKind === 'plan_review'
              ? 'agentIsland.native.awaitingPlan'
              : 'agentIsland.native.needsInput'),
        running: t('agentIsland.native.running'),
        completed: t('agentIsland.native.completed'),
        error: t('agentIsland.native.error'),
        runningCount: (count) => tCount('agentIsland.native.liveActivityRunning', count),
        alsoRunningCount: (count) => tCount('agentIsland.native.liveActivityAlsoRunning', count),
        waitingCount: (count) => tCount('agentIsland.native.liveActivityWaiting', count),
      },
      chatDisplayState.sessions.find((session) => session.sessionId === pillSnapshot.priorityId)?.companion,
      taskUrl,
    ));
    if (!this.enabled || isAwayCoverActive()) {
      if (this.deps.liveActivity?.ownsAlerts()) {
        this.playSoundForDisplayTransition(this.lastSoundDisplayState, soundDisplayState, now);
      }
      this.mutedCompletionSoundSessionIds.clear();
      this.baselineSoundSessionIds.clear();
      this.clearStreamingPreviewPublishTimer();
      this.lastSoundDisplayState = soundDisplayState;
      this.publishAttentionCount(chatDisplayState.pillSnapshot.attentionCount);
      this.emitSessionActivityToRenderer();
      this.scheduleNextPublish(now);
      if (!this.hiddenPublished) {
        this.hiddenPublished = true;
        try {
          if (this.nativeHost.suspend) {
            this.nativeHost.suspend();
          } else {
            this.publishHidden(now);
          }
        } catch (error) {
          this.hiddenPublished = false;
          throw error;
        }
      }
      return;
    }

    this.hiddenPublished = false;
    const displayState = this.localizeDisplayState(chatDisplayState);
    this.publishAttentionCount(displayState.pillSnapshot.attentionCount);
    this.emitSessionActivityToRenderer();
    this.scheduleNextPublish(now);
    this.playSoundForDisplayTransition(this.lastSoundDisplayState, soundDisplayState, now);
    this.mutedCompletionSoundSessionIds.clear();
    this.baselineSoundSessionIds.clear();
    this.lastSoundDisplayState = soundDisplayState;

    if (this.nativeHost.failed) {
      this.logNativeRendererUnavailable(displayState);
      return;
    }

    const update = this.computeNativeDisplayUpdate(displayState);
    if (!this.nativeHost.publish(
      displayState,
      update.frames.length === 1 ? update.frames[0] : update.frames,
      update.statesByDisplayId,
    )) {
      this.logNativeRendererUnavailable(displayState);
    }
  }

  private localizeDisplayState(state: AgentIslandDisplayState): AgentIslandDisplayState {
    if (!state.sessions.some((s) => isDefaultDraftSessionTitle(s.title) || s.groupChat?.mentionLabel)) return state;
    return {
      ...state,
      sessions: state.sessions.map(session => ({ ...session,
        ...(isDefaultDraftSessionTitle(session.title) ? { title: t('ccAgent.common.unnamedSession') } : {}),
        ...(session.groupChat?.mentionLabel ? { groupChat: { ...session.groupChat, mentionLabel: t('bots.groupChat.server.thread.mentionedYou') } } : {}),
      })),
    };
  }

  private scheduleNextPublish(now: number): void {
    this.clearPublishTimer();
    const nextAt = getNextAgentIslandTimerAt(this.state, now);
    if (!nextAt) return;
    this.publishTimer = scheduleUnrefDeadline(() => {
      this.publishTimer = null;
      this.publish();
    }, nextAt + 20);
  }

  private clearPublishTimer(): void {
    if (!this.publishTimer) return;
    this.publishTimer();
    this.publishTimer = null;
  }

  private scheduleStreamingPreviewPublish(): void {
    if (this.streamingPreviewPublishTimer) return;
    this.streamingPreviewPublishTimer = setTimeout(() => {
      this.streamingPreviewPublishTimer = null;
      this.publish();
    }, STREAMING_PREVIEW_PUBLISH_DEBOUNCE_MS);
  }

  private clearStreamingPreviewPublishTimer(): void {
    if (!this.streamingPreviewPublishTimer) return;
    clearTimeout(this.streamingPreviewPublishTimer);
    this.streamingPreviewPublishTimer = null;
  }

  private publishHidden(now: number): void {
    if (this.nativeHost.failed) return;
    const displayState = withAgentIslandConfig(buildHiddenAgentIslandDisplayState({
      now,
      appFocused: this.state.appFocused,
    }), this.soundSettings, this.mascotSkin, [], this.getLocalizedStrings());
    const update = this.computeNativeDisplayUpdate(displayState);
    if (!this.nativeHost.publish(
      displayState,
      update.frames.length === 1 ? update.frames[0] : update.frames,
      update.statesByDisplayId,
    )) {
      this.logNativeRendererUnavailable(displayState);
    }
  }

  private handleNativePointerZones(zones: { menuBar: boolean; panel: boolean; displayId?: number | null }): void {
    const changed = setAgentIslandPointerZones(this.state, zones, Date.now());
    if (changed) this.publish();
  }

  private handleNativeExpand(displayId?: number | null): void {
    const now = Date.now();
    this.playConfiguredSound('select', now);
    if (requestAgentIslandManualExpand(this.state, displayId)) {
      this.publish();
    }
  }

  private handleNativeCollapse(): void {
    const now = Date.now();
    if (!requestAgentIslandManualCollapse(this.state, now)) return;
    this.playConfiguredSound('select', now);
    this.publish();
  }

  private handleNativeLayoutDragActive(active: boolean): void {
    if (!active) {
      this.flushLayoutPreferenceWrites();
    }
    if (setAgentIslandLayoutDragActive(this.state, active)) {
      this.publish();
    }
  }

  private handleNativeContentHeight(height: number): void {
    if (setAgentIslandMeasuredContentHeight(this.state, height)) {
      this.publish();
    }
  }

  private handleOutsideClick(): void {
    const now = Date.now();
    const changed = dismissAgentIslandActiveReveal(this.state, now);
    if (changed) {
      this.publish();
    }
  }

  private handleNativeLayoutPreference(preference: AgentIslandLayoutPreference): void {
    const displays = this.getAvailableDisplays();
    this.reconcileLayoutPreferencesForDisplays(displays);
    const nativeDisplayId = typeof preference.displayId === 'number' && Number.isFinite(preference.displayId)
      ? preference.displayId
      : this.getTargetDisplay(displays).id;
    const display = this.displayForNativeId(nativeDisplayId, displays);
    if (!display) return;
    const displayId = display.id;
    const current = this.layoutPreferencesByDisplayId.get(displayId) ?? {};
    const next: AgentIslandLayoutPreference = {
      ...current,
      ...(display ? this.displayIdentityForDisplay(display, displays) : {}),
    };
    if (typeof preference.centerXRatio === 'number' && Number.isFinite(preference.centerXRatio)) {
      next.centerXRatio = preference.centerXRatio;
    }
    if (typeof preference.compactContentWidth === 'number' && Number.isFinite(preference.compactContentWidth)) {
      next.compactContentWidth = preference.compactContentWidth;
    }
    if (typeof preference.expandedContentWidth === 'number' && Number.isFinite(preference.expandedContentWidth)) {
      next.expandedContentWidth = preference.expandedContentWidth;
    }
    if (
      next.centerXRatio === current.centerXRatio
      && next.compactContentWidth === current.compactContentWidth
      && next.expandedContentWidth === current.expandedContentWidth
      && next.displayName === current.displayName
      && next.displayIndex === current.displayIndex
      && next.displayInternal === current.displayInternal
      && sameDisplayBounds(next.displayBounds, current.displayBounds)
    ) {
      return;
    }
    this.layoutPreferencesByDisplayId.set(displayId, next);
    if (this.state.layoutDragActive) {
      this.scheduleLayoutPreferenceWrite(displayId, next);
    } else {
      this.writeLayoutPreferenceSafely(displayId, next);
    }
    this.publish();
  }

  private scheduleLayoutPreferenceWrite(displayId: number, preference: AgentIslandLayoutPreference): void {
    this.pendingLayoutPreferenceWrites.set(displayId, { ...preference });
    if (this.layoutPreferenceWriteTimer) return;
    this.layoutPreferenceWriteTimer = setTimeout(() => {
      this.flushLayoutPreferenceWrites();
    }, LAYOUT_PREFERENCE_WRITE_DEBOUNCE_MS);
  }

  private flushLayoutPreferenceWrites(): void {
    if (this.layoutPreferenceWriteTimer) {
      clearTimeout(this.layoutPreferenceWriteTimer);
      this.layoutPreferenceWriteTimer = null;
    }
    const entries = Array.from(this.pendingLayoutPreferenceWrites.entries());
    this.pendingLayoutPreferenceWrites.clear();
    for (const [displayId, preference] of entries) {
      this.writeLayoutPreferenceSafely(displayId, preference);
    }
  }

  private writeLayoutPreferenceSafely(displayId: number, preference: AgentIslandLayoutPreference): void {
    try {
      writeAgentIslandLayoutPreference(displayId, preference);
    } catch (error) {
      log.warn('agent island layout preference write failed', {
        displayId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleNativeScreenMetrics(metrics: {
    screens: AgentIslandNativeScreenMetrics[];
    preferredDisplayId: number | null;
    forceRefresh: boolean;
  }): void {
    const signature = metrics.screens
      .map((item) => [
        item.displayId,
        item.signature,
        item.hasNotch ? 'notch' : 'plain',
        Math.round(item.notchWidth),
        Math.round(item.topBarHeight),
      ].join(':'))
      .join('|');
    if (
      !metrics.forceRefresh
      && signature === this.screenMetricsSignature
      && metrics.preferredDisplayId === this.nativePreferredDisplayId
    ) {
      return;
    }
    this.screenMetricsByDisplayId.clear();
    for (const item of metrics.screens) {
      this.screenMetricsByDisplayId.set(item.displayId, item);
    }
    this.screenMetricsSignature = signature;
    this.nativePreferredDisplayId = metrics.preferredDisplayId;
    this.publish();
  }

  private computeNativeDisplayUpdate(displayState: AgentIslandDisplayState): {
    frames: AgentIslandNativeFrame[];
    statesByDisplayId?: Record<string, AgentIslandDisplayState>;
  } {
    const availableDisplays = this.getAvailableDisplays();
    this.reconcileLayoutPreferencesForDisplays(availableDisplays);
    const displays = this.getTargetDisplays(availableDisplays);
    const statesByDisplayId = this.computeDisplayStatesByDisplayId(displayState, displays);
    const frames = displays.map((display) => {
      const stateForDisplay = statesByDisplayId?.[String(display.id)] ?? displayState;
      return this.computeNativeFrame(stateForDisplay, display);
    });
    return { frames, statesByDisplayId };
  }

  private computeDisplayStatesByDisplayId(
    displayState: AgentIslandDisplayState,
    displays: Display[],
  ): Record<string, AgentIslandDisplayState> | undefined {
    if (
      displayState.mode !== 'expanded'
      || displayState.displayPolicy !== 'manualExpanded'
      || typeof displayState.expandedDisplayId !== 'number'
      || displays.length <= 1
    ) {
      return undefined;
    }
    const expandedDisplay = displays.some((display) => display.id === displayState.expandedDisplayId);
    if (!expandedDisplay) return undefined;
    const compactState = collapseManualExpandedStateForInactiveDisplay(displayState);
    return Object.fromEntries(displays.map((display) => [
      String(display.id),
      display.id === displayState.expandedDisplayId ? displayState : compactState,
    ]));
  }

  private computeNativeFrame(displayState: AgentIslandDisplayState, display: Display): AgentIslandNativeFrame {
    const layoutPreference = this.getLayoutPreferenceForDisplay(display);
    const expanded = displayState.notchStatus === 'expanded';
    const hasSession = displayState.totalCount > 0;
    const contentWidthFor = (mode: { expanded: boolean; hasSession: boolean }) => this.computeNativeContentWidth({
      displayState,
      display,
      layoutPreference,
      ...mode,
    });
    const contentWidth = contentWidthFor({ expanded, hasSession });
    const carrierContentWidth = Math.max(
      expanded ? contentWidthFor({ expanded: false, hasSession }) : contentWidth,
      contentWidthFor({ expanded: true, hasSession: true }),
    );
    return {
      ...computeAgentIslandWindowBounds(display, {
        expanded: true,
        centerXRatio: layoutPreference.centerXRatio,
        contentWidth: carrierContentWidth,
        minimumContentWidth: carrierContentWidth,
      }),
      displayId: display.id,
      displayBounds: display.bounds,
      contentWidth,
    };
  }

  private computeNativeContentWidth(input: {
    displayState: AgentIslandDisplayState;
    display: Display;
    layoutPreference: AgentIslandLayoutPreference;
    expanded: boolean;
    hasSession: boolean;
  }): number {
    const { displayState, display, layoutPreference, expanded, hasSession } = input;
    const screenMetrics = this.getEffectiveScreenLayoutMetrics({
      display,
      expanded,
      layoutPreference,
      screenMetrics: this.getScreenLayoutMetrics(display),
    });
    const rawPreferredContentWidth = expanded
      ? layoutPreference.expandedContentWidth
      : layoutPreference.compactContentWidth;
    const defaultContentWidth = getAgentIslandDefaultContentWidth({
      expanded,
      hasSession,
      displayWidth: display.bounds.width,
      screenMetrics,
      pillSnapshot: displayState.pillSnapshot,
    });
    const minimumContentWidth = getAgentIslandMinimumContentWidth({
      expanded,
      screenMetrics,
    });
    const preferredContentWidth = typeof rawPreferredContentWidth === 'number'
      ? this.normalizePreferredContentWidth({
        desiredWidth: rawPreferredContentWidth,
        expanded,
        hasSession,
        display,
        screenMetrics,
        minimumContentWidth,
        pillSnapshot: displayState.pillSnapshot,
      })
      : null;
    return computeAgentIslandCarrierSize(
      display,
      expanded,
      undefined,
      preferredContentWidth ?? defaultContentWidth,
      defaultContentWidth,
      minimumContentWidth,
    ).contentWidth;
  }

  private hasIslandDisplay(): boolean {
    return this.isEnabled() && this.getTargetDisplays().length > 0;
  }

  private getTargetDisplays(displays = this.getAvailableDisplays()): Display[] {
    if (this.displayTarget.mode === 'display') {
      const selectedDisplay = this.resolveSelectedDisplay(displays);
      if (!selectedDisplay) {
        return [];
      }
      const resolvedTarget = this.displayTargetForDisplay(displays, selectedDisplay);
      if (!sameAgentIslandDisplayTarget(this.displayTarget, resolvedTarget)) {
        this.displayTarget = resolvedTarget;
      }
      return [selectedDisplay];
    }
    return displays;
  }

  private getLayoutPreferenceForDisplay(display: Display): AgentIslandLayoutPreference {
    const preference = this.getStoredLayoutPreferenceForDisplay(display);
    if (Number.isFinite(preference.centerXRatio)) return preference;
    if (this.screenMetricsForDisplay(display)?.hasSystemIsland) {
      return {
        ...preference,
        centerXRatio: computeAgentIslandSystemIslandDefaultCenterXRatio(display.bounds.width),
      };
    }
    return preference;
  }

  private getStoredLayoutPreferenceForDisplay(display: Display): AgentIslandLayoutPreference {
    const preference = this.layoutPreferencesByDisplayId.get(display.id);
    if (!preference) return {};
    if (hasPersistedLayoutIdentity(preference)) return preference;

    const displays = this.getAvailableDisplays();
    const metrics = this.getScreenLayoutMetrics(display);
    if (displays.length > 1 && metrics?.hasNotch) {
      return {
        ...preference,
        centerXRatio: undefined,
        compactContentWidth: undefined,
      };
    }
    return preference;
  }

  private reconcileLayoutPreferencesForDisplays(displays: Display[]): void {
    const entries = Array.from(this.layoutPreferencesByDisplayId.entries());
    if (
      (entries.length === 0 && this.detachedLayoutPreferences.length === 0) ||
      displays.length === 0
    )
      return;

    const next = new Map<number, AgentIslandLayoutPreference>();
    const nextDetached: AgentIslandLayoutPreference[] = [];
    const claimedDisplayIds = new Set<number>();
    const assignedPreferences = new Set<AgentIslandLayoutPreference>();
    const identityEntries = [
      ...entries
        .filter(([, preference]) => hasPersistedLayoutIdentity(preference))
        .map(([storedDisplayId, preference]) => ({ storedDisplayId, preference })),
      ...this.detachedLayoutPreferences.map((preference) => ({
        storedDisplayId: null,
        preference,
      })),
    ];

    for (const { storedDisplayId, preference } of identityEntries) {
      if (storedDisplayId === null) continue;
      const direct = this.displayById(displays, storedDisplayId);
      const resolved = findDisplayByIdentity(displays, preference);
      if (!direct || !resolved || resolved.id !== direct.id) continue;
      next.set(direct.id, {
        ...preference,
        ...this.displayIdentityForDisplay(direct, displays),
      });
      claimedDisplayIds.add(direct.id);
      assignedPreferences.add(preference);
    }

    for (const { preference } of identityEntries) {
      if (assignedPreferences.has(preference)) continue;
      const resolved = findDisplayByIdentity(displays, preference);
      if (!resolved || claimedDisplayIds.has(resolved.id)) continue;
      next.set(resolved.id, {
        ...preference,
        ...this.displayIdentityForDisplay(resolved, displays),
      });
      claimedDisplayIds.add(resolved.id);
      assignedPreferences.add(preference);
    }

    for (const { preference } of identityEntries) {
      if (!assignedPreferences.has(preference)) {
        nextDetached.push(preference);
      }
    }

    for (const [storedDisplayId, preference] of entries) {
      if (hasPersistedLayoutIdentity(preference)) continue;
      const direct = this.displayById(displays, storedDisplayId);
      if (direct && !claimedDisplayIds.has(direct.id)) {
        next.set(direct.id, preference);
        claimedDisplayIds.add(direct.id);
        continue;
      }
      if (!direct && !next.has(storedDisplayId)) {
        next.set(storedDisplayId, preference);
      }
    }

    if (
      sameLayoutPreferenceMap(this.layoutPreferencesByDisplayId, next) &&
      sameLayoutPreferenceList(this.detachedLayoutPreferences, nextDetached)
    ) {
      return;
    }
    this.clearPendingLayoutPreferenceWrites();
    this.layoutPreferencesByDisplayId.clear();
    for (const [displayId, preference] of next) {
      this.layoutPreferencesByDisplayId.set(displayId, preference);
    }
    this.detachedLayoutPreferences.splice(
      0,
      this.detachedLayoutPreferences.length,
      ...nextDetached,
    );
    this.writeLayoutPreferencesSafely(next, nextDetached);
  }

  private clearPendingLayoutPreferenceWrites(): void {
    this.pendingLayoutPreferenceWrites.clear();
    if (this.layoutPreferenceWriteTimer) {
      clearTimeout(this.layoutPreferenceWriteTimer);
      this.layoutPreferenceWriteTimer = null;
    }
  }

  private writeLayoutPreferencesSafely(
    preferences: Map<number, AgentIslandLayoutPreference>,
    detachedPreferences: readonly AgentIslandLayoutPreference[],
  ): void {
    try {
      writeAgentIslandLayoutPreferences(preferences, detachedPreferences);
    } catch (error) {
      log.warn('agent island layout preferences migration write failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private displayForNativeId(displayId: number | null, displays: Display[]): Display | null {
    if (typeof displayId !== 'number' || !Number.isFinite(displayId)) return null;
    const direct = this.displayById(displays, displayId);
    if (direct) return direct;
    const metrics = this.screenMetricsByDisplayId.get(displayId);
    if (!metrics) return null;
    const exactBounds = displays.filter((display) => sameDisplayBounds(display.bounds, metrics.frame));
    if (exactBounds.length === 1) return exactBounds[0] ?? null;
    const sameSize = displays.filter((display) => (
      display.bounds.width === metrics.frame.width
      && display.bounds.height === metrics.frame.height
    ));
    return sameSize.length === 1 ? (sameSize[0] ?? null) : null;
  }

  private displayIdentityForDisplay(display: Display, displays: Display[]): AgentIslandDisplayIdentity {
    return {
      displayName: typeof display.label === 'string' && display.label.trim()
        ? display.label.trim()
        : undefined,
      displayIndex: displays.findIndex((item) => item.id === display.id) + 1,
      displayInternal: Boolean(display.internal),
      displayBounds: { ...display.bounds },
    };
  }

  private resolveSelectedDisplay(displays: Display[]): Display | null {
    if (this.displayTarget.mode !== 'display') return null;
    if (hasPersistedDisplayIdentity(this.displayTarget)) {
      return this.findDisplayByPersistedIdentity(displays, this.displayTarget);
    }
    return this.displayById(displays, this.displayTarget.displayId);
  }

  private displayTargetForDisplay(
    displays: Display[],
    display: Display,
  ): Extract<AgentIslandDisplayTarget, { mode: 'display' }> {
    return {
      mode: 'display',
      displayId: display.id,
      displayName: typeof display.label === 'string' && display.label.trim()
        ? display.label.trim()
        : undefined,
      displayIndex: displays.findIndex((item) => item.id === display.id) + 1,
      displayInternal: Boolean(display.internal),
      displayBounds: { ...display.bounds },
    };
  }

  private findDisplayByPersistedIdentity(
    displays: Display[],
    target: Extract<AgentIslandDisplayTarget, { mode: 'display' }>,
  ): Display | null {
    return findDisplayByIdentity(displays, target);
  }

  private normalizePreferredContentWidth(input: {
    desiredWidth: number;
    expanded: boolean;
    hasSession: boolean;
    display: Display;
    screenMetrics: AgentIslandScreenLayoutMetrics | null;
    minimumContentWidth: number;
    pillSnapshot?: AgentIslandPillSnapshot | null;
  }): number {
    if (input.expanded) {
      return input.desiredWidth;
    }
    const maxWidth = Math.min(
      Math.max(0, input.display.bounds.width - AGENT_ISLAND_SCREEN_EDGE_GUTTER),
      AGENT_ISLAND_MAX_RESIZABLE_WIDTH,
    );
    const minWidth = Math.min(input.minimumContentWidth, maxWidth);
    const clampedWidth = Math.min(maxWidth, Math.max(minWidth, input.desiredWidth));
    return snapAgentIslandCompactHardwareContentWidth({
      desiredWidth: input.desiredWidth,
      clampedWidth,
      maxWidth,
      hasSession: input.hasSession,
      screenMetrics: input.screenMetrics,
      pillSnapshot: input.pillSnapshot,
    });
  }

  private getTargetDisplay(displays = screen.getAllDisplays()): Display {
    const mainWindow = this.deps.getMainWindow();
    const mainWindowDisplay = mainWindow && !mainWindow.isDestroyed()
      ? screen.getDisplayMatching(mainWindow.getBounds())
      : null;
    const nativePreferred = this.displayForNativeId(this.nativePreferredDisplayId, displays);
    if (AGENT_ISLAND_DISPLAY_CONFIG.selectionMode === 'native-preferred-then-xdmaker-window') {
      if (nativePreferred) return nativePreferred;
      if (mainWindowDisplay) return mainWindowDisplay;
    }
    if (AGENT_ISLAND_DISPLAY_CONFIG.selectionMode === 'xdmaker-window-then-native-preferred') {
      if (mainWindowDisplay) return mainWindowDisplay;
      if (nativePreferred) return nativePreferred;
    }
    if (AGENT_ISLAND_DISPLAY_CONFIG.preferHardwareNotchFallback) {
      const notchDisplay = displays.find((display) => this.screenMetricsForDisplay(display)?.hasNotch);
      if (notchDisplay) return notchDisplay;
    }
    if (AGENT_ISLAND_DISPLAY_CONFIG.preferInternalDisplayFallback) {
      const internalDisplay = displays.find((display) => display.internal);
      if (internalDisplay) return internalDisplay;
    }
    return screen.getPrimaryDisplay();
  }

  private getAvailableDisplays(): Display[] {
    const displays = screen.getAllDisplays();
    return displays.length > 0 ? displays : [screen.getPrimaryDisplay()];
  }

  private getDisplayOptions(): AgentIslandDisplayOption[] {
    const primaryDisplayId = screen.getPrimaryDisplay().id;
    return this.getAvailableDisplays().map((display, index) => ({
      id: display.id,
      index: index + 1,
      name: typeof display.label === 'string' ? display.label.trim() : '',
      isPrimary: display.id === primaryDisplayId,
      internal: Boolean(display.internal),
      bounds: {
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
      },
    }));
  }

  private displayById(displays: Display[], displayId: number | null): Display | null {
    if (typeof displayId !== 'number') return null;
    return displays.find((display) => display.id === displayId) ?? null;
  }

  private getScreenLayoutMetrics(display: Display): AgentIslandScreenLayoutMetrics | null {
    const metrics = this.screenMetricsForDisplay(display);
    if (!metrics) return null;
    return {
      hasNotch: metrics.hasNotch,
      notchWidth: metrics.notchWidth,
    };
  }

  private screenMetricsForDisplay(display: Display): AgentIslandNativeScreenMetrics | null {
    const direct = this.screenMetricsByDisplayId.get(display.id);
    if (direct) return direct;
    const exactBounds = Array.from(this.screenMetricsByDisplayId.values()).filter((metrics) => (
      sameDisplayBounds(display.bounds, metrics.frame)
    ));
    if (exactBounds.length === 1) return exactBounds[0] ?? null;
    const sameSize = Array.from(this.screenMetricsByDisplayId.values()).filter((metrics) => (
      metrics.frame.width === display.bounds.width
      && metrics.frame.height === display.bounds.height
    ));
    if (sameSize.length === 1) return sameSize[0] ?? null;
    return null;
  }

  private getEffectiveScreenLayoutMetrics(input: {
    display: Display;
    expanded: boolean;
    layoutPreference: AgentIslandLayoutPreference;
    screenMetrics: AgentIslandScreenLayoutMetrics | null;
  }): AgentIslandScreenLayoutMetrics | null {
    const { screenMetrics } = input;
    if (!screenMetrics?.hasNotch) return screenMetrics;
    if (this.isHardwareNotchLayoutEnabled(input)) return screenMetrics;
    return null;
  }

  private isHardwareNotchLayoutEnabled(input: {
    display: Display;
    expanded: boolean;
    layoutPreference: AgentIslandLayoutPreference;
    screenMetrics: AgentIslandScreenLayoutMetrics | null;
  }): boolean {
    if (!input.screenMetrics?.hasNotch) return false;
    const ratio = typeof input.layoutPreference.centerXRatio === 'number'
      && Number.isFinite(input.layoutPreference.centerXRatio)
      ? input.layoutPreference.centerXRatio
      : 0.5;
    const centerX = input.display.bounds.x + input.display.bounds.width * Math.min(1, Math.max(0, ratio));
    const screenCenterX = input.display.bounds.x + input.display.bounds.width / 2;
    return Math.abs(centerX - screenCenterX) <= HARDWARE_NOTCH_CENTER_TOLERANCE_PX;
  }

  private logNativeRendererUnavailable(displayState: AgentIslandDisplayState): void {
    if (!displayState.visible || this.nativeFailureLogged) return;
    this.nativeFailureLogged = true;
    log.warn('native Agent Island renderer unavailable; island will remain hidden');
  }

  private focusSession(sessionId: string): void {
    const nextSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    if (!nextSessionId) return;
    const group = this.state.sessions.get(nextSessionId)?.groupChat;
    if (group) {
      requestAgentIslandManualCollapse(this.state, Date.now());
      this.publish();
      const secondaryGroup = findSecondaryWindowForGroupChat({ groupId: group.input.groupId });
      if (secondaryGroup) {
        this.raiseWindowIfNeeded(secondaryGroup.window);
        const payload = {
          type: 'chat-message' as const,
          groupId: group.input.groupId,
          messageId: group.input.messageId,
          ...(group.input.threadRootId ? { threadRootId: group.input.threadRootId } : {}),
        };
        if (secondaryGroup.isBooting) {
          queueSecondaryWindowBootGroupNavigation(
            secondaryGroup.window,
            { groupId: group.input.groupId },
            (win) => {
              sendWindowDeepLink(win, payload);
            },
          );
        } else {
          sendWindowDeepLink(secondaryGroup.window, payload);
        }
        return;
      }
      openMainWindowChatMessage(group.input.groupId, group.input.messageId, group.input.threadRootId);
      return;
    }
    const now = Date.now();
    const companionEntry = this.companionChats.get(nextSessionId);
    const deviceId = this.state.sessions.get(nextSessionId)?.sourceDeviceId
      ?? companionEntry?.input.deviceId;
    const secondarySession = findSecondaryWindowForSession({
      sessionId: nextSessionId,
      deviceId,
      companion: companionEntry
        ? { botId: companionEntry.input.botId, deviceId: companionEntry.input.deviceId }
        : null,
    });
    if (secondarySession) {
      const islandEntryId = this.recordIslandEntryAlert(nextSessionId, now, secondarySession.window.webContents);
      const target = { ...(islandEntryId ? { islandEntryId } : {}), ...(deviceId ? { deviceId } : {}) };
      this.playConfiguredSound('select', now);
      const focusChanged = requestAgentIslandSessionFocus(this.state, nextSessionId, now);
      if (focusChanged) this.publish();
      this.raiseWindowIfNeeded(secondarySession.window);
      if (secondarySession.matchKind === 'navigate') {
        sendWindowDeepLink(secondarySession.window, {
          type: 'session',
          id: nextSessionId,
          ...target,
        });
      }
      return;
    }
    const mainWindow = this.deps.getMainWindow();
    const islandEntryId = this.recordIslandEntryAlert(
      nextSessionId,
      now,
      mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null,
    );
    const target = { ...(islandEntryId ? { islandEntryId } : {}), ...(deviceId ? { deviceId } : {}) };
    this.playConfiguredSound('select', now);
    if (this.state.appFocused && this.state.visibleSessionIds.has(nextSessionId)) {
      const focusChanged = requestAgentIslandSessionFocus(this.state, nextSessionId, now);
      if (focusChanged) this.publish();
      if (islandEntryId) openMainWindowSession(nextSessionId, target);
      return;
    }

    const focusChanged = requestAgentIslandSessionFocus(this.state, nextSessionId, now);
    if (focusChanged) this.publish();
    openMainWindowSession(nextSessionId, Object.keys(target).length ? target : undefined);
  }

  private raiseWindowIfNeeded(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const alreadyFrontAndFocused =
      win.isFocused() &&
      (typeof win.isVisible !== 'function' || win.isVisible()) &&
      (typeof win.isMinimized !== 'function' || !win.isMinimized());
    if (alreadyFrontAndFocused) return;
    focusAppWindow(win);
  }

  private readonly completionActionsPending = new Set<string>();

  async handleCompletionAction(sessionId: string, action: 'mark-read' | 'archive', token: string): Promise<boolean> {
    const chat = this.companionChats.get(sessionId);
    if (chat) {
      const live = this.state.sessions.get(sessionId);
      const window = this.deps.getMainWindow();
      if (token !== chat.token || action !== 'mark-read' || !chat.input.visible || !chat.input.unread || !window || window.isDestroyed()
        || (live && live.phase !== 'completed')) return false;
      const owner = getActiveAppSession();
      window.webContents.send(AGENT_ISLAND_READ_COMPANION_CHAT_CHANNEL,
        { ...chat.input, readThroughAt: chat.input.lastMessageAt },
        { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation });
      chat.input = { ...chat.input, unread: false };
      if (live && !chat.input.deviceId) {
        clearAppBadgeSessionAttention(sessionId, 'explicit');
        this.handleSessionAttentionCleared(sessionId, 'explicit');
      }
      this.publish();
      return true;
    }
    const session = this.state.sessions.get(sessionId);
    if (!session || !token || agentIslandCompletionToken(session) !== token || this.completionActionsPending.has(sessionId)) return false;
    if (action === 'archive' && session.companion) return false;
    this.completionActionsPending.add(sessionId);
    try {
      if (action === 'archive' && !await confirmIslandArchive(sessionId, session.sourceDeviceId)) return false;
      if (this.state.sessions.get(sessionId) !== session || agentIslandCompletionToken(session) !== token) return false;
      if (session.sourceDeviceId) {
        const result = await remoteInvoke(session.sourceDeviceId, 'agent-island:completion-action', [sessionId, action, token]);
        if (!result.ok) throw new Error(result.error.message);
        if (result.result !== true) return false;
        const current = this.state.sessions.get(sessionId);
        if (current && (current !== session || agentIslandCompletionToken(current) !== token)) return false;
        clearAppBadgeSessionAttention(sessionId, 'explicit');
        this.handleSessionAttentionCleared(sessionId, 'explicit');
        return true;
      }
      return await this.applyOwnedCompletionAction(sessionId, action, token);
    } catch (error) {
      log.warn('island completion action failed', { action, error });
      void dialog.showMessageBox({ type: 'error', message: t('agentIsland.native.actionFailed') });
      return false;
    } finally {
      this.completionActionsPending.delete(sessionId);
    }
  }

  private async applyOwnedCompletionAction(sessionId: string, action: 'mark-read' | 'archive', token: string): Promise<boolean> {
    return withSessionRouteLock(sessionId, async () => {
      const session = this.state.sessions.get(sessionId);
      const isCurrent = () => !!session && !session.sourceDeviceId
        && this.state.sessions.get(sessionId) === session && agentIslandCompletionToken(session) === token
        && (action !== 'archive' || !bindingStore.findByTarget(sessionId));
      if (!isCurrent() || (action === 'archive' && session?.companion)) return false;
      if (action === 'archive') {
        await patchSessionMetaInDb(sessionId, { status: 'archived' }, {
          routeLockHeld: true,
          beforeWrite: () => {
            if (!isCurrent()) throwIpcError('PRECONDITION_FAILED', 'Completed card changed');
          },
        });
      }
      if (this.state.sessions.has(sessionId) && !isCurrent()) return false;
      clearAppBadgeSessionAttention(sessionId, 'explicit');
      this.handleSessionAttentionCleared(sessionId, 'explicit');
      return true;
    });
  }

  private recordIslandEntryAlert(
    sessionId: string,
    now: number,
    targetWebContents: WebContents | null = null,
  ): string | null {
    const stamp = readAgentIslandUnreadTerminalStamp(this.state, sessionId);
    if (!stamp) {
      this.islandEntryAlert = null;
      return null;
    }
    const entryId = String(++this.islandEntrySequence);
    this.islandEntryAlert = {
      sessionId,
      entryId,
      stamp,
      until: now + ISLAND_ENTRY_ALERT_TTL_MS,
      targetWebContents,
    };
    return entryId;
  }

  consumeIslandEntryAlert(
    sessionId: string,
    entryId: string,
    now = Date.now(),
    sender?: WebContents,
  ): boolean {
    const entry = this.islandEntryAlert;
    if (!entry || entry.sessionId !== sessionId || entry.entryId !== entryId) return false;
    if (sender && entry.targetWebContents && entry.targetWebContents !== sender) return false;
    this.islandEntryAlert = null;
    if (entry.until <= now) return false;
    if (readAgentIslandUnreadTerminalStamp(this.state, sessionId) !== entry.stamp) return false;
    clearAppBadgeSessionAttention(sessionId, 'explicit');
    return true;
  }

  private dispatchMainWindowCommand(
    command: ApplicationMenuCommand,
    options: { playSelectSound?: boolean } = {},
  ): void {
    const mainWindow = this.deps.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (options.playSelectSound) {
      this.playConfiguredSound('select', Date.now());
    }
    if (command !== 'toggle-agent-island-sound') {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
    mainWindow.webContents.send('app-menu:command', command);
  }
}

function buildHiddenAgentIslandDisplayState(input: {
  now: number;
  appFocused: boolean;
}): AgentIslandDisplayState {
  return {
    visible: false,
    mode: 'compact',
    notchStatus: 'closed',
    displayPolicy: 'closed',
    displaySurface: 'collapsed',
    layoutMode: 'compact',
    appFocused: input.appFocused,
    smartSuppressed: false,
    shadowVisible: false,
    currentSessionId: null,
    expandedDisplayId: null,
    pillSnapshot: createEmptyAgentIslandPillSnapshot(),
    sessions: [],
    totalCount: 0,
    measuredContentHeight: 0,
    ...createDefaultAgentIslandDisplayConfig(),
    updatedAt: input.now,
  };
}

function withAgentIslandConfig(
  displayState: AgentIslandDisplayState,
  soundSettings: AgentIslandSoundSettings,
  mascotSkin: AgentIslandMascotSkin,
  quota: readonly AgentIslandQuotaItem[] = [],
  strings: AgentIslandStrings = buildAgentIslandStrings(),
): AgentIslandDisplayState {
  return {
    ...displayState,
    ...(quota.length > 0 ? { quota: [...quota] } : {}),
    strings,
    soundSettings: cloneAgentIslandSoundSettings(soundSettings),
    mascotSkin,
  };
}

function sameAgentIslandQuota(a: readonly AgentIslandQuotaItem[], b: readonly AgentIslandQuotaItem[]): boolean {
  return a.length === b.length && a.every((item, index) => {
    const other = b[index]!;
    return item.id === other.id && item.logoSvg === other.logoSvg && item.text === other.text
      && item.level === other.level && item.stale === other.stale
      && item.accessibilityLabel === other.accessibilityLabel && item.lowest === other.lowest
      && item.compactText === other.compactText
      && item.width === other.width && item.textWidth === other.textWidth;
  });
}

function collapseManualExpandedStateForInactiveDisplay(displayState: AgentIslandDisplayState): AgentIslandDisplayState {
  return {
    ...displayState,
    mode: 'compact',
    notchStatus: displayState.currentSessionId ? 'peek' : 'closed',
    displayPolicy: displayState.currentSessionId ? 'peek' : 'closed',
    displaySurface: 'collapsed',
    layoutMode: 'compact',
    shadowVisible: false,
    expandedDisplayId: null,
  };
}

function buildAgentIslandStrings(): AgentIslandStrings {
  return {
    appName: BRAND_NAME,
    markRead: t('agentIsland.native.markRead'),
    archive: t('agentIsland.native.archive'),
    newConversationTitle: t('agentIsland.native.newConversationTitle'),
    newConversationHint: t('agentIsland.native.newConversationHint'),
    muteSound: t('agentIsland.native.muteSound'),
    enableSound: t('agentIsland.native.enableSound'),
    settings: t('agentIsland.native.settings'),
    newMessage: t('agentIsland.native.newMessage'),
    review: t('agentIsland.native.review'),
    needsInput: t('agentIsland.native.needsInput'),
    completed: t('agentIsland.native.completed'),
    error: t('agentIsland.native.error'),
    outputLimit: t('logic.errors.outputLimit'),
    input: t('agentIsland.native.input'),
    done: t('agentIsland.native.done'),
    running: t('agentIsland.native.running'),
    networkReconnecting: t('agentIsland.native.networkReconnecting'),
    updatingTasks: t('agentIsland.native.updatingTasks'),
    awaitingPermission: t('agentIsland.native.awaitingPermission'),
    awaitingQuestion: t('agentIsland.native.awaitingQuestion'),
    awaitingPlan: t('agentIsland.native.awaitingPlan'),
    permissionPromptTitle: t('agentIsland.native.permissionPromptTitle'),
    allowOnce: t('agentIsland.native.allowOnce'),
    alwaysAllowForSession: t('agentIsland.native.alwaysAllowForSession'),
    deny: t('agentIsland.native.deny'),
  };
}

function parseAgentIslandSoundChoice(raw: unknown): AgentIslandSoundChoice | null {
  if (isAgentIslandSoundId(raw)) {
    return { type: 'builtin', id: raw };
  }
  if (!isAgentIslandSoundChoice(raw)) {
    return null;
  }
  return normalizeAgentIslandSoundChoice(raw, { type: 'builtin', id: 'none' });
}

function filterSessionScopedPermissionSuggestions(suggestions?: readonly unknown[]): unknown[] {
  if (!Array.isArray(suggestions)) return [];
  return suggestions.filter((suggestion) =>
    !!suggestion
    && typeof suggestion === 'object'
    && !Array.isArray(suggestion)
    && (suggestion as Record<string, unknown>).destination === 'session'
  );
}

function parseVisibleSessionPayload(raw: unknown): string | string[] | null {
  if (typeof raw === 'string') {
    return raw.trim() ? raw : null;
  }
  if (!Array.isArray(raw)) return null;
  const sessionIds = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return sessionIds.length > 0 ? sessionIds : null;
}

function getVisibleSessionIdsForReadAck(sessionId: string | string[] | null): string[] {
  const rawSessionIds = Array.isArray(sessionId) ? sessionId : [sessionId];
  const normalized = new Set<string>();
  for (const raw of rawSessionIds) {
    const next = typeof raw === 'string' ? raw.trim() : '';
    if (next) normalized.add(next);
  }
  return Array.from(normalized);
}

function hasPersistedDisplayIdentity(
  target: Extract<AgentIslandDisplayTarget, { mode: 'display' }>,
): boolean {
  return Boolean(target.displayName?.trim())
    || typeof target.displayIndex === 'number'
    || typeof target.displayInternal === 'boolean'
    || target.displayBounds !== undefined;
}

function hasPersistedLayoutIdentity(preference: AgentIslandLayoutPreference): boolean {
  return Boolean(preference.displayName?.trim())
    || typeof preference.displayIndex === 'number'
    || typeof preference.displayInternal === 'boolean'
    || preference.displayBounds !== undefined;
}

function findDisplayByIdentity(
  displays: Display[],
  identity: AgentIslandDisplayIdentity,
): Display | null {
  let candidates = displays;
  const name = identity.displayName?.trim();
  if (name) {
    candidates = candidates.filter((display) => (
      typeof display.label === 'string' && display.label.trim() === name
    ));
  }

  if (typeof identity.displayInternal === 'boolean') {
    candidates = candidates.filter((display) => (
      Boolean(display.internal) === identity.displayInternal
    ));
  }

  const persistedBounds = identity.displayBounds;
  if (persistedBounds) {
    const exactBounds = candidates.filter((display) => (
      sameDisplayBounds(display.bounds, persistedBounds)
    ));
    if (exactBounds.length === 1) return exactBounds[0] ?? null;
    if (exactBounds.length > 1) {
      candidates = exactBounds;
    } else {
      const sameSize = candidates.filter((display) => (
        display.bounds.width === persistedBounds.width
        && display.bounds.height === persistedBounds.height
      ));
      if (sameSize.length === 1) return sameSize[0] ?? null;
      if (sameSize.length > 1) candidates = sameSize;
    }
  }

  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

function sameLayoutPreferenceMap(
  a: Map<number, AgentIslandLayoutPreference>,
  b: Map<number, AgentIslandLayoutPreference>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [displayId, preference] of a) {
    const other = b.get(displayId);
    if (!other || !sameLayoutPreference(preference, other)) return false;
  }
  return true;
}

function sameLayoutPreferenceList(
  a: readonly AgentIslandLayoutPreference[],
  b: readonly AgentIslandLayoutPreference[],
): boolean {
  return (
    a.length === b.length &&
    a.every((preference, index) => sameLayoutPreference(preference, b[index] ?? {}))
  );
}

function sameLayoutPreference(
  a: AgentIslandLayoutPreference,
  b: AgentIslandLayoutPreference,
): boolean {
  return a.displayId === b.displayId
    && a.centerXRatio === b.centerXRatio
    && a.compactContentWidth === b.compactContentWidth
    && a.expandedContentWidth === b.expandedContentWidth
    && a.displayName === b.displayName
    && a.displayIndex === b.displayIndex
    && a.displayInternal === b.displayInternal
    && sameDisplayBounds(a.displayBounds, b.displayBounds);
}

function sameDisplayBounds(
  a: { x: number; y: number; width: number; height: number } | null | undefined,
  b: { x: number; y: number; width: number; height: number } | null | undefined,
): boolean {
  if (!a || !b) return a === b;
  return a.x === b.x
    && a.y === b.y
    && a.width === b.width
    && a.height === b.height;
}

function sameAgentIslandDisplayTarget(a: AgentIslandDisplayTarget, b: AgentIslandDisplayTarget): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'all') return true;
  if (b.mode !== 'display' || a.displayId !== b.displayId) return false;
  return a.displayName === b.displayName
    && a.displayIndex === b.displayIndex
    && a.displayInternal === b.displayInternal
    && a.displayBounds?.x === b.displayBounds?.x
    && a.displayBounds?.y === b.displayBounds?.y
    && a.displayBounds?.width === b.displayBounds?.width
    && a.displayBounds?.height === b.displayBounds?.height;
}

function getAgentIslandSoundEventForTransition(
  previous: AgentIslandDisplayState | null,
  next: AgentIslandDisplayState,
  mutedCompletionSessionIds: ReadonlySet<string> = new Set(),
  mutedStartSessionIds: ReadonlySet<string> = new Set(),
): AgentIslandSoundEvent | null {
  const previousById = new Map(previous?.sessions.map((session) => [session.sessionId, session]) ?? []);
  for (const session of next.sessions) {
    if (!session.attention || session.phase !== 'needs-interaction') continue;
    const prev = previousById.get(session.sessionId);
    if (prev?.phase !== 'needs-interaction') return 'attention';
  }
  for (const session of next.sessions) {
    if (!session.attention || session.phase !== 'error') continue;
    const prev = previousById.get(session.sessionId);
    if (prev?.phase !== 'error') return 'error';
  }
  for (const session of next.sessions) {
    if (session.phase !== 'completed') continue;
    if (session.groupChat) continue;
    if (mutedCompletionSessionIds.has(session.sessionId)) continue;
    const prev = previousById.get(session.sessionId);
    if (prev?.phase !== 'completed') return 'complete';
  }
  for (const session of next.sessions) {
    if (session.phase !== 'running') continue;
    if (mutedStartSessionIds.has(session.sessionId)) continue;
    const prev = previousById.get(session.sessionId);
    if (!prev || prev.phase !== 'running') return 'start';
  }
  return null;
}

function isCompletionDoneEvent(event: AgentEvent): boolean {
  return event.turnScope !== 'background' && isProductTurnCompletionTailEvent(event);
}

function isCancelledTerminalEvent(event: AgentEvent): boolean {
  if (isTurnContinuationBoundaryEvent(event)) return false;
  if (event.type !== 'done' && event.type !== 'status') return false;
  const data = event.data as { cancelled?: unknown } | undefined;
  return data?.cancelled === true;
}

function isRunningStatusEvent(event: AgentEvent): boolean {
  if (event.type !== 'status' || event.turnScope === 'background') return false;
  const data = event.data as { isRunning?: unknown } | undefined;
  return data?.isRunning === true;
}

function providerTurnIdFromAgentEvent(event: AgentEvent): string | null {
  if (!event.data || typeof event.data !== 'object' || Array.isArray(event.data)) return null;
  const data = event.data as { turnId?: unknown; raw?: unknown };
  if (typeof data.turnId === 'string' && data.turnId) return data.turnId;
  if (!data.raw || typeof data.raw !== 'object' || Array.isArray(data.raw)) return null;
  const rawId = (data.raw as { id?: unknown }).id;
  return typeof rawId === 'string' && rawId ? rawId : null;
}

function isRemoteDaemonClosedErrorEvent(event: AgentEvent): boolean {
  if (event.type !== 'error') return false;
  const data = event.data as { reason?: unknown } | undefined;
  return data?.reason === REMOTE_DAEMON_CLOSED_REASON;
}

function isStreamingPreviewEvent(event: AgentEvent): boolean {
  if (event.type !== 'text') return false;
  const data = event.data as { isFinal?: unknown; text?: unknown } | undefined;
  return data?.isFinal !== true && typeof data?.text === 'string' && data.text.length > 0;
}

function permissionRequestIdsFromAgentEvent(event: AgentEvent): string[] {
  const data = event.data as { id?: unknown; toolUseId?: unknown; toolUseIds?: unknown } | undefined;
  if (!data) return [];
  if (Array.isArray(data.toolUseIds)) {
    return data.toolUseIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
  }
  if (typeof data.toolUseId === 'string' && data.toolUseId.length > 0) return [data.toolUseId];
  return typeof data.id === 'string' && data.id.length > 0 ? [data.id] : [];
}

function soundCooldownMsForAgentIslandEvent(event: AgentIslandSoundEvent): number {
  switch (event) {
    case 'attention':
    case 'complete':
    case 'error':
      return 1_500;
    case 'start':
      return 800;
    case 'select':
      return 200;
  }
}

function isPlaceholderSessionTitle(title: string | null): boolean {
  if (!title) return true;
  const normalized = title.trim().toLowerCase();
  return normalized === '' || normalized === 'new maker' || normalized === 'untitled';
}
