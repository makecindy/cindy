import { ACP_ACTION_REQUIRED_REASON } from '@cindy/maker-shared/error-redaction';
import {
  adaptImBotToExecutionSubject,
  type ImBotAdapterChannel,
  type ImBotAdapterInput,
} from '@cindy/maker-shared/execution-policy';
import { AcpActionRequiredError, AgentStartupStoppedError, AgentStartupCleanupPendingError } from '@cindy/maker-core';
import {
  evaluateImBotTurn,
  resolveImBotExecutionActor,
  resolveImBotTurnEffectivePermissionMode,
  resolveImBotTurnPermissionPolicy,
  shouldBlockImBotGuestMemoryWithoutTurnPolicy,
  shouldHardDenyChannelDestructive,
} from '../../policy/executionPolicyBridgeCore.js';
import { blockSharedGuestMemoryForTurn } from '../../maker-host/sharedGuestMemoryGuard.js';
import type { ExecutionActor } from '@cindy/maker-shared/execution-policy';
import { readTopicBindingCreatedAt } from '../feishu/topicBinding.js';
import { taskFileHandoffRoot } from '../../maker-ipc/taskFileHandoff';

import { getImMaker as getMaker, listImProviders, readImRuntimePorts, type ImRuntimePorts } from './runtimePorts.js';
import { refineCreatedTaskTitle } from '../../maker-ipc/createdTaskTitles.js';
import { captureChannelAccount } from './openChannelSession';
import { beginTemporaryImPermission, withImPermissionAttempt } from './temporaryTurnPermission';
import { imText } from './imText';
import { imChatIdOfLane, imChatSettingsKeyOfLane } from './chatLanes.js';
import { imCompanionSettingsKey } from './guestGate.js';
import { imChatMembersAllowed, readImChatSettings } from './chatSettingsStore.js';
import { withCompanionImDmRouteOverride } from './chatOverrides.js';
import { IM_CHAT_DM_KEY, isImChatSettingsChannel } from '../../../shared/imChatSettings.js';
import { taskMoveImNotice } from './taskMoveNotice.js';
import { formatTaskTopicTitle } from '@cindy/maker-shared/session-title';
import { getSessionRuntimeStartOverride } from '../../maker-ipc/sessionRuntimeControl';
import {
  hashLogSessionId,
  recordImStartupFailure,
  recordImStartupSuccess,
} from '../../maker-ipc/imStartupDiagnostics.js';
import { BOT_INACTIVE_INPUT_MESSAGE } from '../../maker-ipc/botSessionInputGuard';
import {
  createLocalImSource,
  imChannelDisplayName,
  type ImContextSnapshot,
  type ImMessageOrigin,
  type ImMessageSource,
} from '../../../shared/imMessageSource';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { isImAccountScopeClosedError } from '../accountBoundary';
import { bindRuntimeRecoveryNotice } from './runtimeRecoveryNotice';
import { presentImQuestion, IM_QUESTION_TIMEOUT_MS } from './questionPresentation';
import { bindInputHandoffChannelNotice } from './inputHandoffChannelNotice';
import { isImSubagentEvent } from './agentEventScope';
import { isExpiredPermissionDecision, type SharedPermission } from '../../maker-ipc/sharedPermission';
import { permissionExpiredText, presentSharedPermissionCard } from './permissionPresentation';
import { describeInteractionSource } from './interactionSource';
import { SESSION_UNAVAILABLE_CODES, type MakerSessionCloseReason } from '@cindy/maker-core';

function groupApprovalOwnerDmOptions(sourceMessageId?: string) {
  return {
    deliverToOwnerDm: true,
    ownerDmNote: imText('imBot.text.shared.turn.groupApprovalOwnerDm'),
    ...(sourceMessageId !== undefined ? { ownerDmSourceMessageId: sourceMessageId } : {}),
  };
}

import { eq } from 'drizzle-orm';
import {
  isProductTurnDoneEvent,
  isTurnContinuationBoundaryEvent,
} from '@cindy/maker-shared/turn-continuation';
import { isCredentialModeSwitchBusyError } from '../../maker-host/codex-credential-switch';
import {
  sanitizeSendOutcomeError,
  toDesktopSessionDispatchOutcome,
  type SanitizedSendOutcomeError,
} from '../../maker-host/send-outcome';
import { getDbClient } from '../../localDb/client/current';
import { sessions as sessionsTable } from '../../localDb/schema';
import { getSessionProvider, hydrateSessionProvider, setSessionProvider } from '../../maker-host/session-provider-store';
import { setSessionEffort, setSessionFastMode } from '../../maker-host/session-effort-store';
import { hasCustomProviderKey } from '../../maker-host/provider-route';
import { createLogger } from '../../logger';
import { beginHeadlessGhostSetupTurn } from '../../mcp-integrations/ghostSetupInteractionSurface.js';

import {
  AUTO_REVIEW_DELEGATED_CONTINUATION,
  createSessionUnavailableError,
  isTerminalAgentErrorEvent,
  MAIN_OWNED_SEND_CONTEXT,
  SessionCreationCleanupPendingError,
  TurnPermissionPolicyUnsupportedError,
  UPSTREAM_OVERLOAD_REASON,
} from '@cindy/maker-core';
import type {
  AgentEvent,
  AgentKind,
  AutoReviewUserIntent,
  EngineKind,
  InteractionDecision,
  InteractionRequest,
  PermissionMode,
  PermissionModeDescriptor,
  Session as MakerSession,
  TurnPermissionPolicy,
  UserMessage,
} from '@cindy/maker-core';
import type {
  IMAttachment,
  IMMessageEvent,
  InteractiveCardSpec,
  StreamingFinalizeOptions,
  StreamingTextHandle,
} from '@cindy/im';
import { decodeFeishuLaneUserId, markdownToBlueBubblesText, reactToMessageAutomatically, transformXdtRefs } from '@cindy/im';
import type { AutoReviewUserReferences } from '@cindy/maker-shared/auto-review-intent';

import { readImPluginEngine } from './pluginEngineCatalog';
import { getModelGroupStartBridge } from '../../model-groups/startBridge.js';
import { imAutoReviewReferences } from './autoReviewReferences';
import { buildPersistedUserContent } from '../messagePersistenceCore';
import {
  restoreAutoReviewUserIntent,
  type AutoReviewHistory,
} from '../../maker-ipc/autoReviewUserIntent';
import { bindingStore } from '../binding';
import { isFeishuDirectRoot, taskBindingIdentity } from '../bindingSnapshot';
import { buildImUserMessage } from './inboundMessage';
import { buildImChannelNote, type ImChannelNoteSource } from './channelNote';
import { clearPendingTurnChangeSets } from '../../turn-change-set/store';
import {
  beginInteractionRoute,
  type InteractionRouteLease,
  type QuestionControls,
} from '../../maker-ipc/interactionRouter';
import { beginGroupHistoryAccess, type GroupHistoryAccessScope } from './groupHistoryAccess';
import { beginFeishuReplyFileScope, beginTelegramReplyMediaScope, beginChannelToolScope, readChannelToolScope, type ChannelToolScope } from './channelToolScope';
import { GuestQuestionOwner } from '../../maker-ipc/telegramQuestionReply.js';
import { completedGroupReplyNote } from './replyContext';
import { prependHandoffToUserMessage, prependNoteToWireUserMessage } from '../../maker-ipc/agentHandoff';
import {
  buildPlanReconcileNote,
  summarizeOpenPlan,
  toPlanSourceMessages,
} from '../../maker-ipc/planReconcile';
import { peekGoalInactiveNote } from '../../goal-host/inactiveNote';
import { isSilencedTurnEvent } from '../../maker-ipc/turnNotificationState';
import { captureImAccountGeneration, isImAccountGenerationCurrent } from '../accountBoundary';
import { guestImQuestionOrigin, ownerDirectImOrigin, telegramQuestionOrigin } from '../../maker-ipc/telegramQuestionReply.js';
import { ChannelReplyUnavailableError, isRelayedChannelTurnSource, type ChannelReplyRequest, type ChannelTurnSource } from '../../maker-ipc/channelTurnSignal';
import { listMessagesForAgentHandoff } from '../../localDb/agentHandoffHistory.js';
import {
  cancelPending,
  registerPending,
  rejectAllPending,
} from './pendingInteractions';
import { failedInteractionDecision, publishMigratedCard, resolveMigratedFailure } from './migratedInteractionCard';
import { resolveMigratedTextInteraction } from './textInteractionSettlement';
import type { MigratedDecisionResolver } from '../../maker-ipc/sessionExecutionActions';
import { checkChannelDestructiveToolCall, withGuestMemoryConfirmation } from './channelToolPolicy';
import {
  SharedMemoryScrubBlockedError,
  isSharedChannelTurn,
  noteSharedChannelSession,
  sharedSessionCarriesAccountIndex,
} from './channelSessionLanes';
import {
  hasAuthForImRoute,
  checkImRouteAuthDetailed,
  listProvidersForAuth,
  type ImAuthRouteStatus,
  type ImAuthCheckDeps,
} from './authCheck';
import {
  FBOT_DRAFT_TITLE,
  FBOT_TITLE_PREFIX,
  generateAndPersistFbotTitle,
  persistChannelSourceTitle,
} from './fbotTitle';
import { materializeLocalMarkdownImageRefs, materializeLocalMarkdownImages } from './localMarkdownImages';
import {
  EXTERNAL_IM_RENDER_CAPABILITIES,
  projectOutboundImText,
} from './outboundRichAnswer';
import {
  applyPlanTerminalSnapshot,
  applyStatusTokenRate,
  applyToolResultToActivity,
  buildActivityRecord,
  buildPlanSnapshot,
  clearRunningIndicators,
  createTurnActivity,
  markActivityWriting,
  pushToolStep,
  renderActivity,
  renderPlanMarkdown,
  seedActivityPlanHistory,
  setActivityNotice,
  setActivityTokenRate,
  tokenRateFromStatus,
  type TurnActivityState,
} from './turnActivity';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare.js';
import {
  extractRemoteAgentErrorCode,
  isQuotaExhaustionFailure,
  isRemoteAgentFailure,
  openAiSubscriptionReconnectNotice,
  subscriptionAccountErrorNotice,
  actionRequiredNotice,
  countsAsInTurnOverloadRetry,
  remoteAgentFailureLogReason,
  terminalErrorNotice,
  terminalErrorText,
  personalImTerminalErrorText,
  turnRetryNotice,
  type QuotaFailureNoticeOptions,
} from './turnRetryNotice';
import { isAcpSignInRequiredStartupError, isAmbiguousLegacySubscriptionError, parseAgentErrorCode } from '@cindy/maker-shared/error-redaction';
import {
  CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS,
  decideChannelFallbackRecovery,
  formatChannelRecoveryNotice,
  formatChannelSourceSwitchNotice,
  isAcpTransientRetryableChannelError,
  isChannelFallbackCandidateError,
  isChannelOverloadError,
  isChannelOverloadRetryable,
  isPoisonedAcpRuntimeCatalogError,
  poisonedAcpCloseWarning,
  isPreDispatchAccountSwitchError,
  isPreDispatchFallbackCandidateError,
  requiresAcpTransientRuntimeRebuild,
} from './overloadAutoRetry';
import type { ModelGroupSwitchCause } from '../../maker-ipc/botCandidateRecovery.js';
import type {
  ChannelModelGroupOverloadFallbackOptions,
  ChannelModelGroupOverloadFallbackResult,
} from '../../maker-ipc/channelModelGroupFallback.js';
import { CONTINUE_AFTER_ERROR_PROMPT } from '../../../shared/interruptedTurn';
import { resolveSessionErrorContext } from './sessionProviderLabel';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import { readPublishedPluginHarness } from '../../cindy-brain/pluginHarnesses';
import { createTurnPresenter, DEFAULT_PRESENTER_POLICY, type TurnPresenter } from './turnPresenter';
import {
  toCoreEngineKind,
  readPermissionMode,
  touchUserSent as repoTouchUserSent,
  updatePermissionMode,
  type ImSessionRepo,
  type ImSessionRow,
} from './sessionRepo';
import type { ImCardBuilders } from './cardBuilders';
import type { ImChannelAdapter } from './types';
import {
  companionLaneRouteKey,
  isFeishuPrivateTopic,
  type ImCompanionRouteDeps,
  type ImCompanionSessionTarget,
} from './imBotBindingRoute';
import { sameImDefaultRoute, type ImDefaultRoute } from './channelDefaultRoute';
import type { ImChannelDefaultRouteSync } from './channelDefaultRouteSync';
import {
  changeSessionPermissionMode,
  type PermissionModeChangeResult,
} from './permissionModeControl';
import { adoptStagedInboundFiles } from './inboundFileStaging';
import { enqueueAskCardPatch } from './askCardPatchQueue';
import { isAlwaysAllowPermissionDecision, needsAskMultiCard } from './interactionCardModel';
import { getAgentIslandService } from '../../agent-island/current.js';

function askMultiExtras(req: InteractionRequest) {
  if (req.kind !== 'ask_user_question' || !needsAskMultiCard(req)) return undefined;
  return { askQuestions: req.questions, askSelections: new Map<number, Set<number>>() };
}

const PRE_DISPATCH_ACK_CLEANUP_TIMEOUT_MS = 1500;
class DeferredImQueueClaim extends Error {}
class ImExecutionPaused extends Error {}

const DISPATCH_RETRY_MS = 500;

function resolveTurnFileRoots(
  workingDir: string,
  remoteHostId: string | null | undefined,
): string[] {
  return remoteHostId ? [] : [workingDir];
}

type RecordTopicError = (message: string, category?: { source: string; reason: string }) => void;

interface DeliveredArtifactMarks {
  markers: Set<string>;
  absPaths: Set<string>;
}

interface MediaCollection {
  mediaAbsPaths: string[];
  deliveredArtifacts: DeliveredArtifactMarks;
}

interface TurnState extends MediaCollection {
  recordTopicError?: RecordTopicError;
  turnId: string;
  imInputGeneration?: number;
  questionRespondentId?: string;
  stopRequested?: boolean;
  permissionWait?: AbortController;
  userId: string;
  scopeKey?: string;
  initialMessageText: string;
  sourceDescription?: string;
  reusesExistingSession?: boolean;
  notificationReply?: boolean;
  revalidateNotificationReply?: () => Promise<void>;
  streamingHandle: StreamingTextHandle | null;
  streamingHandlePromise: Promise<StreamingTextHandle | null> | null;
  streamingStartFailed: boolean;
  streamingOutputInvalidated: boolean;
  sentStructuredPlan: boolean;
  outboundTurnToken: string | null;
  typingStarted?: boolean;
  presenter: TurnPresenter;
  unsentImagesReported: boolean;
  allowedFileRoots: string[];
  done: boolean;
  hadOutput: boolean;
  forceContinuationOnRetry: boolean;
  firstBeatCatalogRecovery: boolean;
  hadInTurnOverloadRetry: boolean;
  sameSourceOverloadRetryCount: number;
  overloadRetryCount: number;
  overloadRetryPending: boolean;
  overloadRetryTimer: ReturnType<typeof setTimeout> | null;
  overloadRetryGeneration: number;
  overloadRetryItem: QueuedSend | null;
  activityTicker: ReturnType<typeof setInterval> | null;
  pendingInteractionNotices: Map<string, string>;
  pendingGroupPermissions?: Set<SharedPermission>;
  groupTrigger?: string;
  outputCardMessageId: string | null;
  outputCardPrefix: string;
  onTurnComplete: (() => void) | null;
  userMessageId: string | null;
  ackReactionIdPromise: Promise<string | null> | null;
  silentStopSettleUnsub: (() => void) | null;
  headlessSetupClosed: boolean;
  releaseHeadlessSetupTurn: (() => void) | null;
  interactionRouteLease: InteractionRouteLease | null;
  hostTurnLeaseRelease: (() => void) | null;
  guestMemoryGuardRelease: (() => void) | null;
  groupHistoryAccessRelease: (() => void) | null;
  channelToolScopeRelease: (() => void) | null;
  terminalKind: 'done' | 'aborted' | 'error';
  terminalErrorCode: string | null;
  chunkedReplyBegun: boolean;
  commitChunkedFinal?: ChannelToolScope['commitChunkedFinal'];
  queueMode: 'internal' | 'external';
  followAuthRoute: ImDefaultRoute | null;
  authenticatedRoute?: ImDefaultRoute;
  deferAuthToModelGroup?: boolean;
  preWireSourceSwitchNotice?: string | null;
  terminalPromise: Promise<ImTurnTerminal>;
  resolveTerminal: ((terminal: ImTurnTerminal) => void) | null;
}

interface QueuedSend {
  independentMember?: string;
  memberContinuation?: string;
  groupPermissionMode?: PermissionMode;
  groupParent?: SessionState;
  resumeMember?: () => void;
  groupQuote?: { messageId?: string };
  memberAttachments?: (sessionId: string) => Promise<Pick<QueuedSend, 'attachments' | 'userMessage' | 'autoReviewReferences'>>;
  queuedFor?: { session: MakerSession; account: ReturnType<typeof captureImAccountGeneration> };
  claim?: { clientId: string; phase: 'claimed' | 'dispatched' | 'settled'; startedAt?: number; dispatch?: (startedAt?: number) => void };
  checkNew?: () => void;
  contextSnapshot?: ImContextSnapshot;
  wecomDirectReply?: ImMessageSource['wecomDirectReply'];
  telegramDirectReply?: ImMessageSource['telegramDirectReply'];
  imessageDirectReply?: ImMessageSource['imessageDirectReply'];
  messageOrigin?: ImMessageOrigin;
  autoReviewReferences?: AutoReviewUserReferences;
  turn: TurnState;
  userMessage: UserMessage;
  rowId: string;
  text: string;
  attachments: IMAttachment[];
  notified: boolean;
  queueMode: 'internal' | 'external';
  externalAcceptedAt?: number;
  beforeProviderStart?: () => Promise<void>;
  onRouteResolved?: (sessionId: string) => void | Promise<void>;
  turnPermissionPolicy?: TurnPermissionPolicy;
  onInteractionStateChange?: TurnPermissionPolicy['onInteractionStateChange'];
  requesterIsOwner?: boolean;
  protectedContent?: boolean;
  groupHistoryAccess?: GroupHistoryAccessScope;
  channelToolScope?: ChannelToolScope;
  onEarlyReject?: (reason: string, text: string) => Promise<boolean> | boolean;
  prePersistedUserMessage?: { sessionId: string; clientId: string };
  guestCapped?: boolean;
  chatSettingsTarget?: { botId: string; companionId: string | null; chatId: string };
}

type DetachDrainOutcome = 'rewire' | 'cancelled';

function readAcpStartupActionRequired(error: unknown) {
  const cause = error instanceof AgentStartupStoppedError || error instanceof AgentStartupCleanupPendingError
    ? error.cause : error;
  if (!(cause instanceof AcpActionRequiredError)) return null;
  const { userMessage, action, userMessages } = cause.actionRequired;
  return { reason: ACP_ACTION_REQUIRED_REASON, message: userMessage, actionRequired: { action, userMessages } };
}

function readLocalSignInEngine(route: {
  providerId?: string | null;
  agentDeviceId?: string | null;
  remoteHostId?: string | null;
}) {
  if (route.agentDeviceId || route.remoteHostId) return undefined;
  const engineKey = pluginEngineKeyFromProviderId(route.providerId);
  return engineKey ? readPublishedPluginHarness(engineKey.replace(/~[a-z0-9]{8}$/, '')) : undefined;
}

function readLocalSignInEngineForSession(state: SessionState, session = state.makerSession) {
  return readLocalSignInEngine({
    providerId: state.providerId,
    remoteHostId: session.remoteHostId,
    agentDeviceId: session.agentDeviceId,
  });
}

type BuiltinMakerSession = MakerSession;

type GroupAnswers = GuestQuestionOwner & {
  parentId: string; botId: string; userId: string; account: number | null;
};

interface SessionState {
  memberDispatch?: QueuedSend;
  memberQuestions?: Map<QuestionControls, MakerSession>;
  memberAnswers?: GroupAnswers;
  preserveSessionConfig: boolean;
  waitingForAuthRetry?: boolean;
  disposalIntent?: 'runtime' | 'observation';
  makerSession: MakerSession;
  providerId?: string | null;
  hasObservedProgress: boolean;
  runtimeClosedDuringRetry?: boolean;
  userId: string;
  workingDir: string;
  queue: TurnState[];
  sendQueue: QueuedSend[];
  scopeKey?: string;
  dispatchRetryTimer: ReturnType<typeof setTimeout> | null;
  unsubscribers: Array<() => void>;
  detachDrainPromise: Promise<DetachDrainOutcome> | null;
  resolveDetachDrain: ((outcome: DetachDrainOutcome) => void) | null;
  attached: boolean;
  botLane: 'canonical' | 'channel' | null;
  scheduledTranspond: ScheduledTranspond | null;
  pendingTranspondTokenRate: number | null;
  pendingTranspondFinals: number;
  relayedTurn: boolean;
  mirrorLocalTurn: boolean;
  suppressChannelOutput?: boolean;
  finalRouteCurrent?: () => Promise<boolean>;
  replyInputBound?: boolean;
  replyInputRequest?: ChannelReplyRequest;
  replyInputGeneration?: number | null;
  replyRequesterIsOwner?: boolean;
  replyMediaRelease?: () => void;
}

interface ScheduledTranspond extends MediaCollection {
  silentStopSettleUnsub: (() => void) | null;
  header: string | null;
  origin: AgentEvent['turnOrigin'];
  held: boolean;
  finalRouteCurrent?: () => Promise<boolean>;
  activity: TurnActivityState;
  planHistoryReady: Promise<void> | null;
  activityTicker: ReturnType<typeof setInterval> | null;
  sentStructuredPlan: boolean;
  buffer: string;
  streamingHandle: StreamingTextHandle | null;
  streamingHandlePromise: Promise<StreamingTextHandle> | null;
}

export interface RouteTarget {
  notificationReply?: boolean;
  row: ImSessionRow;
  attached: boolean;
  scopeKey?: string;
  created?: boolean;
  authChecked?: boolean;
  botOwned?: { botId: string; lane: 'canonical' | 'channel' };
}

interface CompanionRouteUnavailable {
  kind: 'companion-unavailable';
  errorCode: string;
  message: string;
}

const COMPANION_INACTIVE_ERROR_CODES = new Set(['TARGET_BOT_INACTIVE', 'BOT_UNAVAILABLE']);
const COMPANION_TRANSIENT_ERROR_CODES = new Set(['TARGET_CANONICAL_UNAVAILABLE', 'SESSION_UNAVAILABLE']);
const COMPANION_TRANSIENT_RETRY_DELAYS_MS = [200, 600] as const;

function companionUnavailableReason(unavailable: CompanionRouteUnavailable): string {
  if (COMPANION_INACTIVE_ERROR_CODES.has(unavailable.errorCode)) return BOT_INACTIVE_INPUT_MESSAGE;
  return imText('imBot.text.shared.companion.retryLater');
}

type DefaultRouteTargetResolution =
  | { target: RouteTarget; missingAuth?: never }
  | { target: null; missingAuth: ImAuthRouteStatus & { agentKind: EngineKind; model: string } };

export interface ImRunAgentTurnArgs {
  beforeProviderStart?: () => Promise<void>;
  isInputCurrent?: () => boolean;
  sourceDescription?: string;
  channelNoteSource?: ImChannelNoteSource;
  contextSnapshot?: ImContextSnapshot;
  messageOrigin?: ImMessageOrigin;
  notificationSessionId?: string;
  revalidateNotificationReply?: () => Promise<void>;
  botContextId: string;
  userId: string;
  userMessageId: string;
  text: string;
  attachments: IMAttachment[];
  replyContext?: IMMessageEvent['replyContext'];
  feishuParentMessageId?: string;
  scopeKey?: string;
  agentText?: string;
  contextAttachments?: IMAttachment[];
  outputCardMessageId?: string;
  outputCardPrefix?: string;
  onTurnComplete?: () => void;
  onRouteResolved?: (sessionId: string) => void | Promise<void>;
  trackBackgroundTask?: (operation: () => Promise<void>) => void;
  turnPermissionPolicy?: TurnPermissionPolicy;
  onInteractionStateChange?: TurnPermissionPolicy['onInteractionStateChange'];
  inheritCompanionOwnerPermissions?: boolean;
  requesterIsOwner?: boolean;
  questionRespondentId?: string;
  protectedContent?: boolean;
  groupHistoryAccess?: GroupHistoryAccessScope;
  channelToolScope?: ChannelToolScope;
  ackReactionIdPromise?: Promise<string | null> | null;
  prePersistedUserMessage?: { sessionId: string; clientId: string };
  onEarlyReject?(reason: string, text: string): Promise<boolean> | boolean;
}

export interface ImTurnTerminal {
  kind: 'done' | 'aborted' | 'error';
  text: string;
  completedAt: number;
  errorCode?: string;
}

export type ImTurnDispatch =
  | {
      kind: 'accepted';
      sessionId: string;
      acceptedAt: number;
      queued?: true;
      terminal: Promise<ImTurnTerminal>;
    }
  | {
      kind: 'busy' | 'rejected';
      reason: string;
      notice?: string;
    };

export interface ImTurnRunner {
  withInputAttempt?: ImRuntimePorts['withInputAttempt'];
  attachSessionOutput(
    session: MakerSession,
    userId: string,
    route?: { attached: boolean; scopeKey?: string; nativeChannel?: boolean; companionChannel?: boolean; mirrorLocal?: boolean; finalRouteCurrent?: () => Promise<boolean>; replyInputBound?: boolean; replyRequest?: ChannelReplyRequest },
    source?: ChannelTurnSource,
  ): void;
  noteChannelTurnSource(session: MakerSession, source: ChannelTurnSource | undefined, request?: ChannelReplyRequest): boolean;
  runAgentTurn(args: ImRunAgentTurnArgs): Promise<void>;
  persistInboundUserMessageEarly?: (args: {
    botContextId: string;
    userId: string;
    scopeKey?: string;
    text: string;
    attachments?: readonly IMAttachment[];
    protectedContent?: boolean;
    requesterIsOwner?: boolean;
    messageOrigin?: ImMessageOrigin;
  }) => Promise<{ sessionId: string; clientId: string } | null>;
  dispatchAgentTurn(
    args: ImRunAgentTurnArgs & {
      queueMode: 'external';
      beforeProviderStart: () => Promise<void>;
    },
  ): Promise<ImTurnDispatch>;
  resolveRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<RouteTarget | null>;
  hasAuthForRoute(row: Pick<ImSessionRow, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId'>): Promise<boolean>;
  getAuthStatusForRoute?: (
    row: Pick<ImSessionRow, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId'>,
  ) => Promise<ImAuthRouteStatus>;
  prewireAttachedSession(botContextId: string, userId: string, scopeKey?: string): Promise<void>;
  detachFromSession(sessionId: string): void;
  hasActiveWork(): boolean;
  hasPendingSessionInput?(sessionId: string): boolean;
  disposeAllSessions(): Promise<void>;
  detachIdleCompanionGroup(botContextId: string, chatId: string): void;
  disposeOneSession(sessionId: string): Promise<void>;
  scheduledOutputTarget?(sessionId: string): string | undefined;
  getMakerSessionById(sessionId: string): MakerSession | null;
  companionBotIdFor?(botContextId: string): string | null;
  rotateCompanionLane?(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<'unbound' | 'owner-dm' | 'rotated' | { unavailable: string }>;
  peekCompanionRouteTarget?(botContextId: string, userId: string, scopeKey?: string): Promise<ImSessionRow | null>;
  vendorOptionsForSession(sessionId: string): Record<string, unknown> | undefined;
  getPermissionModes(agentKind: EngineKind, task: {
    sessionId: string;
    providerId?: string | null;
    agentDeviceId?: string | null;
  }): Promise<PermissionModeDescriptor[]>;
  changePermissionMode(args: {
    sessionId: string;
    mode: PermissionMode;
    modes: readonly PermissionModeDescriptor[];
    confirmedFullAccess?: boolean;
  }): Promise<PermissionModeChangeResult>;
  stopActiveTurn(args: {
    notificationSessionId?: string;
    botContextId: string;
    userId: string;
    scopeKey?: string;
  }): Promise<{ stopped: boolean; droppedQueued: number }>;
}

function routeOfRow(
  row: Pick<ImSessionRow, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort'>,
): ImDefaultRoute {
  return {
    agentDeviceId: row.agentDeviceId ?? null,
    agentKind: row.agentKind,
    model: row.model,
    providerId: row.providerId,
    effort: row.effort,
  };
}

export interface ImTurnRunnerDeps {
  acquirePendingAgentSwitch?: (
    sessionId: string,
    opts?: { channelOwned?: boolean; hasImages?: boolean; skipPrepareUnhealthySession?: boolean },
  ) => Promise<() => void>;
  channelDefaultRoute?: Pick<ImChannelDefaultRouteSync, 'previewSwitchTarget' | 'syncBeforeWiring'>;
  companion?: ImCompanionRouteDeps;
  canSwitchAccount?: (sessionId: string) => Promise<boolean>;
  isChannelBoundSourceDisabled?: (sessionId: string) => Promise<boolean>;
  canUseModelGroupOverloadFallback?: (sessionId: string) => Promise<boolean>;
  canUseBotRuntimeFallback?: (sessionId: string) => Promise<boolean>;
  tryModelGroupOverloadFallback?: (
    sessionId: string,
    options: ChannelModelGroupOverloadFallbackOptions,
  ) => Promise<ChannelModelGroupOverloadFallbackResult>;
  startSessionRuntimeFallbackTurn?: (sessionId: string) => void;
  prepareUnhealthySession?: (
    sessionId: string,
    retry?: { userClientId: string; onHandoff(full: string, forRetry: string): void },
  ) => Promise<boolean | void>;
  personalGuests?: {
    queueLimit: number;
    isMemberAllowed?: (botContextId: string, chatId: string, companionId: string | null) => boolean;
  };
}

const PRE_DISPATCH_NOTICE_DELIVERY_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set([
  'DISCORD_OUTBOX_CAPACITY',
  'DISCORD_OUTBOX_STORAGE_UNAVAILABLE',
  'DISCORD_OUTBOX_INVALID',
  'DISCORD_OUTBOX_STOPPED',
  'DISCORD_OUTBOX_EXPIRED',
  'DISCORD_OUTBOX_REVOKED',
  'DISCORD_REPLY_ANCHOR_CHANGED',
  'DISCORD_ACCOUNT_CHANGED',
  'DISCORD_CONNECTION_INVALID',
  'IM_ACCOUNT_SCOPE_CLOSED',
  'EACCES',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOENT',
  'ENOSPC',
  'EPERM',
  'EPIPE',
  'EROFS',
  'ETIMEDOUT',
]);

function classifyPreDispatchNoticeDeliveryErrorCode(err: unknown): string {
  const sanitized = sanitizeSendOutcomeError(err);
  if (sanitized.errorCode) return sanitized.errorCode;
  if (err instanceof Error) {
    const rawCode = (err as { code?: unknown }).code;
    if (typeof rawCode === 'string' && PRE_DISPATCH_NOTICE_DELIVERY_DIAGNOSTIC_CODES.has(rawCode)) {
      return rawCode;
    }
    if (PRE_DISPATCH_NOTICE_DELIVERY_DIAGNOSTIC_CODES.has(err.message)) {
      return err.message;
    }
    if (err.name === 'AbortError') return 'ABORTED';
    if (err.name === 'TimeoutError') return 'TIMEOUT';
    return 'DELIVERY_ERROR';
  }
  return 'NON_ERROR_THROW';
}

export function createTurnRunner(
  adapter: ImChannelAdapter,
  repo: ImSessionRepo,
  cards: ImCardBuilders,
  deps: ImTurnRunnerDeps = {},
): ImTurnRunner {
  const { im, output, ui, channel } = adapter;
  const runtime = readImRuntimePorts();
  const { persistUserMessage, enqueueDurableWrite, redactToolInputForUntrustedBoundary, resolveImageUrl, translate: t } = runtime;
  const { pendingHandoff: agentHandoffPending, readGatewayKey: readXdGatewayApiKey } = runtime;
  const {
    beginTurnChangeSetAtDispatch, wireSessionToIpcExternal, takePendingInteractionsForSession,
    noteSilentStopUserSend, stopSessionTurnExplicitly, onSilentStopSettled,
  } = runtime.sessionControl;
  const startSessionRuntimeFallbackTurn =
    deps.startSessionRuntimeFallbackTurn ?? runtime.sessionControl.startSessionRuntimeFallbackTurn;
  const pendingOwner = Symbol('im-runner-pending');
  const pendingQueueNotices = new Set<() => void>();
  const claimedInputs = new Map<QueuedSend, SessionState>();
  const cardExpirations = new Set<{ done: Promise<void>; cancel(): void }>();
  const richIm = output.kind === 'rich-card' ? output.im : null;

  function checkExecutionActive(sessionId: string): void {
    if (runtime.isExecutionPaused(sessionId)) throw new ImExecutionPaused();
  }

  async function sendWithDirectTurn(
    item: QueuedSend,
    session: MakerSession,
    message: UserMessage,
    options: NonNullable<Parameters<MakerSession['send']>[1]>,
    failOnWriterLock?: boolean,
  ) {
    const prepared: { abandon?: (dispatched?: boolean) => Promise<void> } = {};
    let accepted = false;
    if (item.groupParent) await waitForMemberAdmission(item, session);
    try {
      const dispatch = async () => {
        checkExecutionActive(item.rowId);
        const sendResult = await session.send(message, {
          ...options,
          beforeProviderStart: async () => {
            await options.beforeProviderStart?.();
            checkExecutionActive(item.rowId);
            const claim = item.claim;
            prepared.abandon = (await runtime.prepareDirectTurn?.(item.rowId, item.checkNew,
              claim?.phase === 'claimed' ? startedAt => { claim.startedAt = startedAt; } : undefined, failOnWriterLock)) || undefined;
            checkExecutionActive(item.rowId);
          },
          onDispatching: () => {
            checkExecutionActive(item.rowId);
            options.onDispatching?.();
          },
        });
        accepted = sendResult.accepted;
        const outcome = toDesktopSessionDispatchOutcome(sendResult, {
          source: `${channel}-runner`,
          context: buildSendContext(item.rowId),
        });
        return { sendResult, outcome };
      };
      return await (item.chatSettingsTarget || channel === 'dingtalk'
        ? withImPermissionAttempt(session, dispatch)
        : dispatch());
    } finally {
      if (!accepted && prepared.abandon) {
        try { await prepared.abandon(item.claim?.phase === 'dispatched'); }
        catch { log.warn('Could not settle an undispatched IM turn'); }
      }
    }
  }

  async function waitForMemberAdmission(item: QueuedSend, session: MakerSession, signal?: AbortSignal) {
    const parent = item.groupParent;
    if (!parent) return;
    while (!signal?.aborted) {
      if (parent.memberDispatch !== item || parent.disposalIntent || item.turn.stopRequested || !item.turn.resolveTerminal
        || sessionStates.get(parent.makerSession.id) !== parent || sessionStates.get(item.rowId)?.makerSession !== session) {
        throw new Error('SESSION_CLOSED');
      }
      if (!runtime.isExecutionPaused(parent.makerSession.id)) return;
      await new Promise<void>(resolve => {
        item.resumeMember = () => { item.resumeMember = undefined; resolve(); };
        armDispatchRetry(parent, parent.userId);
      });
    }
  }

  function turnTextTarget(turn: TurnState) {
    return { threadTs: turn.scopeKey, ...(turn.groupTrigger ? { replyToMessageId: turn.groupTrigger } : {}) };
  }

  function bindTurnNotices(session: MakerSession, rowId: string, userId: string, turn: TurnState): void {
    const target = turnTextTarget(turn);
    const deliver = async (text: string) => {
      if (sessionStates.get(rowId)?.makerSession !== session) return false;
      return im.sendText(userId, text, target);
    };
    bindRuntimeRecoveryNotice(session, deliver, log);
    bindInputHandoffChannelNotice(session, deliver);
  }

  function sendTextClaimingOpener(
    userId: string,
    text: string,
    target: TurnState | string | undefined,
  ): Promise<{ messageId: string }> {
    if (typeof target === 'object' && target.groupTrigger) return im.sendText(userId, text, turnTextTarget(target));
    const threadTs = typeof target === 'object' ? target.scopeKey : target;
    const fallbackOpenerId = richIm?.takeNotedFallbackOpenerId?.(userId, 'markdown');
    return im.sendText(userId, text, {
      threadTs,
      ...(fallbackOpenerId ? { fallbackOpenerId } : {}),
    });
  }

  const ACTIVITY_TICK_MS = 5_000;

  const CARD_PATCH_THROTTLE_MS = DEFAULT_PRESENTER_POLICY.intermediateThrottleMs;

  const log = createLogger(`im:${channel}:turn`);

  const sessionStates = new Map<string , SessionState>();
  const retiringAnswers = new Set<GroupAnswers>();

  function retireAnswers(owner: GroupAnswers) {
    const pending = owner.retire();
    if (!pending) {
      retiringAnswers.delete(owner);
      return;
    }
    retiringAnswers.add(owner);
    return pending.then(() => { retiringAnswers.delete(owner); });
  }

  function stopRetiredAnswers(matches: (owner: GroupAnswers) => boolean) {
    return [...retiringAnswers].filter(matches).map(retireAnswers).filter(p => p !== undefined);
  }
  const wiringInFlight = new Map<string, Promise<SessionState>>();
  const preWireTurns = new Set<{ sessionId: string; userId: string; scopeKey?: string; attached: boolean; cancelled: boolean }>();
  const runtimePreparations = new Map<string, Promise<void>>();
  const rebuildingRuntimeCloses = new WeakSet<MakerSession>();
  const observedCloses = new WeakMap<MakerSession, MakerSessionCloseReason>();
  const runtimeReplacements = new WeakMap<MakerSession, { next: MakerSession; account: number; reason: MakerSessionCloseReason }>();
  const latestClosedSessions = new Map<string, WeakRef<MakerSession>>();
  const releasedClosedSessions = new FinalizationRegistry<string>(sessionId => {
    if (!latestClosedSessions.get(sessionId)?.deref()) latestClosedSessions.delete(sessionId);
  });
  const sessionsWithUnpersistedInput = new Set<string>();
  const liveUnpersistedMakerSessions = new WeakSet<MakerSession>();
  const coldWiringVendorOptions = new Map<string, Record<string, unknown>>();
  const expectedSessionCloses = new Map<
    string,
    { expectedSession: MakerSession; anyForSession?: boolean }
  >();
  type MakerInstance = ReturnType<typeof getMaker>;
  let subscribedMaker: MakerInstance | null = null;
  let unsubscribeMakerEvents: (() => void) | null = null;

  function ensureMakerCloseSubscription(maker: MakerInstance): void {
    if (subscribedMaker === maker && unsubscribeMakerEvents) return;
    unsubscribeMakerEvents?.();
    subscribedMaker = maker;
    unsubscribeMakerEvents = maker.on((event) => {
      if (event.type !== 'session:closed') return;
      const state = sessionStates.get(event.sessionId);
      latestClosedSessions.set(event.sessionId, new WeakRef(event.session));
      releasedClosedSessions.register(event.session, event.sessionId);
      observedCloses.set(event.session, event.reason);
      if (runtime.claimQueuedInput && state?.makerSession === event.session && event.reason === 'requested') {
        forgetClosedSession(event.sessionId, 'maker session retired');
        return;
      }
      if (rebuildingRuntimeCloses.delete(event.session)) return;
      if (
        state && state.makerSession !== event.session &&
        maker.getSession(event.sessionId) === state.makerSession
      ) return;
      if (
        state && event.reason === 'runtime-refresh' &&
        deps.acquirePendingAgentSwitch
      ) return;
      const headTurn = state?.queue[0];
      if (
        state &&
        state.makerSession === event.session &&
        event.reason === 'unexpected' &&
        event.session.wasClosedByRuntime?.() === true &&
        headTurn &&
        !headTurn.done &&
        !headTurn.stopRequested &&
        (headTurn.overloadRetryPending || headTurn.overloadRetryTimer !== null)
      ) {
        state.runtimeClosedDuringRetry = true;
        return;
      }
      const suppression = expectedSessionCloses.get(event.sessionId);
      if (
        suppression &&
        (suppression.anyForSession === true ||
          (suppression.expectedSession === event.session && event.reason === 'agent-switch'))
      ) return;
      forgetClosedSession(event.sessionId, 'maker session closed');
    });
  }

  async function resolveNotificationTarget(sessionId: string, scopeKey?: string): Promise<RouteTarget> {
    const [row] = await getDbClient().drizzle.select().from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId)).limit(1);
    if (!row?.workingDir || row.status === 'deleted' || row.status === 'archived' || row.orcaRole === 'worker') {
      throw new Error('Notification target session is unavailable');
    }
    return {
      row: { id: row.id, agentKind: toCoreEngineKind(row.agentKind), workingDir: row.workingDir,
        model: row.model, effort: row.effort, permissionMode: row.permissionMode, fastMode: row.fastMode,
        sdkSessionId: row.sdkSessionId, remoteHostId: row.remoteHostId ?? null, providerId: row.providerId ?? null,
        agentDeviceId: row.agentDeviceId ?? null },
      attached: false, notificationReply: true, scopeKey,
    };
  }

  async function resolveRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<RouteTarget | null> {
    const existing = await resolveExistingRouteOrUnavailable(botContextId, userId, scopeKey, {
      createCompanion: true,
    });
    if (existing) return routeTargetOnly(existing);
    return (await createAuthenticatedDefaultRouteTarget(botContextId, userId, scopeKey)).target;
  }

  async function createAuthenticatedDefaultRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<DefaultRouteTargetResolution> {
    const providers = await listProvidersForAuth(authCheckDeps());
    const prepared = await repo.prepareNewSession(botContextId, userId, scopeKey, providers);
    const auth = await checkImRouteAuthDetailed(prepared, providers, authCheckDeps());
    if (!auth.ok) {
      return {
        target: null,
        missingAuth: { ...auth, agentKind: prepared.agentKind as AgentKind, model: prepared.model },
      };
    }
    const row = await repo.createSession(botContextId, userId, scopeKey, prepared);
    return { target: { row, attached: false, scopeKey, created: true, authChecked: true } };
  }

  const companionFallbackWarned = new Set<string>();

  function companionBotIdFor(botContextId: string, chatId?: string): string | null {
    if (!deps.companion || !adapter.companionLane) return null;
    return deps.companion.readBinding(botContextId, chatId);
  }

  async function resolveCompanionRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey: string | undefined,
    create: boolean,
  ): Promise<RouteTarget | CompanionRouteUnavailable | 'absent' | null> {
    const companion = deps.companion;
    const botId = companionBotIdFor(botContextId, userId);
    if (!companion || !botId || !adapter.companionLane) return null;
    const lane = adapter.companionLane(userId, scopeKey);
    const target: ImCompanionSessionTarget =
      lane.kind === 'owner-dm'
        ? { kind: 'canonical' }
        : {
            kind: 'channel',
            routeKey: companionLaneRouteKey(channel, botContextId, lane),
            title: adapter.sessions.defaultTitle(userId),
          };
    let failure: { errorCode: string; message: string };
    for (let attempt = 0; ; attempt += 1) {
      let resolved: Awaited<ReturnType<ImCompanionRouteDeps['resolveSession']>>;
      try {
        resolved = await companion.resolveSession({ botId, target, create });
      } catch (err) {
        if (isImAccountScopeClosedError(err)) throw err;
        resolved = {
          ok: false,
          errorCode: 'RESOLVE_FAILED',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      if (!resolved) {
        if (create && adapter.requiresCompanionLane?.(userId)) throw new Error('GROUP_RECIPIENT_UNAVAILABLE');
        return 'absent';
      }
      if (resolved.ok) {
        const row = await repo.peekSessionById(resolved.sessionId);
        if (row) {
          companionFallbackWarned.delete(botContextId);
          return {
            row,
            attached: false,
            scopeKey,
            created: resolved.created,
            botOwned: { botId, lane: target.kind },
          };
        }
        resolved = { ok: false, errorCode: 'SESSION_UNAVAILABLE', message: 'companion session row missing' };
      }
      failure = resolved;
      if (adapter.requiresCompanionLane?.(userId)) throw new Error('GROUP_RECIPIENT_UNAVAILABLE');
      const delay = COMPANION_TRANSIENT_RETRY_DELAYS_MS[attempt];
      if (!create || delay === undefined || !COMPANION_TRANSIENT_ERROR_CODES.has(failure.errorCode)) break;
      await new Promise<void>((resolve) => setTimeout(resolve, delay));
    }
    if (!companionFallbackWarned.has(botContextId)) {
      companionFallbackWarned.add(botContextId);
      log.warn(
        `connection bound to companion bot=...${botId.slice(-8)} but its ${target.kind} task is unavailable ` +
          `(${failure.errorCode}: ${failure.message}) — rejecting instead of using the channel's own routing`,
      );
    }
    return { kind: 'companion-unavailable', errorCode: failure.errorCode, message: failure.message };
  }

  function routeTargetOnly<T extends RouteTarget>(
    target: T | CompanionRouteUnavailable | 'absent' | null,
  ): T | null {
    return target && target !== 'absent' && !('kind' in target) ? target : null;
  }

  async function peekCompanionRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<ImSessionRow | null> {
    const target = await resolveCompanionRouteTarget(botContextId, userId, scopeKey, false);
    return routeTargetOnly(target)?.row ?? null;
  }

  async function rotateCompanionLane(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<'unbound' | 'owner-dm' | 'rotated' | { unavailable: string }> {
    const companion = deps.companion;
    const botId = companionBotIdFor(botContextId, userId);
    if (!companion || !botId || !adapter.companionLane) return 'unbound';
    const lane = adapter.companionLane(userId, scopeKey);
    const settle = (
      target: Awaited<ReturnType<typeof resolveCompanionRouteTarget>>,
      ok: 'owner-dm' | 'rotated',
    ): 'unbound' | 'owner-dm' | 'rotated' | { unavailable: string } => {
      if (target && target !== 'absent' && 'kind' in target) {
        return { unavailable: companionUnavailableText(target) };
      }
      return routeTargetOnly(target) ? ok : 'unbound';
    };
    if (lane.kind === 'owner-dm') {
      return settle(await resolveCompanionRouteTarget(botContextId, userId, scopeKey, true), 'owner-dm');
    }
    const routeKey = companionLaneRouteKey(channel, botContextId, lane);
    const archived = channel === 'imessage' ? await companion.archiveLane(routeKey, botId) : await companion.archiveLane(routeKey);
    for (const sessionId of archived) await disposeOneSession(sessionId);
    return settle(await resolveCompanionRouteTarget(botContextId, userId, scopeKey, true), 'rotated');
  }

  function companionUnavailableText(unavailable: CompanionRouteUnavailable): string {
    const reason = companionUnavailableReason(unavailable);
    return ui.agent.companionUnavailable?.(reason) ?? ui.agent.runtimeError(reason);
  }

  async function resolveExistingRouteTarget(
    botContextId: string,
    userId: string,
    scopeKey?: string,
    opts: { skipBinding?: boolean } = {},
  ): Promise<RouteTarget | null> {
    return routeTargetOnly(await resolveExistingRouteOrUnavailable(botContextId, userId, scopeKey, opts));
  }

  async function resolveExistingRouteOrUnavailable(
    botContextId: string,
    userId: string,
    scopeKey?: string,
    opts: { createCompanion?: boolean; skipBinding?: boolean } = {},
  ): Promise<RouteTarget | CompanionRouteUnavailable | null> {
    const identity = taskBindingIdentity(channel, botContextId, userId, scopeKey);
    const targetSessionId = opts.skipBinding ? undefined : bindingStore.get(identity);
    if (targetSessionId) {
      const db = getDbClient().drizzle;
      const rows = await db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, targetSessionId))
        .limit(1);
      const row = rows[0];
      if (row?.workingDir && row.status === 'active') {
        return {
          row: {
            id: row.id,
            agentKind: toCoreEngineKind(row.agentKind),
            workingDir: row.workingDir,
            model: row.model,
            effort: row.effort,
            permissionMode: row.permissionMode,
            fastMode: row.fastMode,
            sdkSessionId: row.sdkSessionId,
            remoteHostId: row.remoteHostId ?? null,
            providerId: row.providerId ?? null,
            agentDeviceId: row.agentDeviceId ?? null,
          },
          attached: true,
          scopeKey,
        };
      }
      log.warn(
        `binding hit but target session=...${targetSessionId.slice(-8)} missing/invalid — auto-detaching`,
      );
      void bindingStore.detach(identity);
    }
    const companionTarget = await resolveCompanionRouteTarget(
      botContextId,
      userId,
      scopeKey,
      opts.createCompanion === true,
    );
    if (companionTarget === 'absent') return null;
    if (companionTarget) return companionTarget;
    const found = await repo.findActiveSession(botContextId, userId, scopeKey);
    return found ? { row: found, attached: false, scopeKey, created: false } : null;
  }

  function isFeishuGroupTopic(userId: string): boolean {
    return channel === 'feishu' && Boolean(decodeFeishuLaneUserId(userId)?.threadId);
  }

  async function runAgentTurn(args: ImRunAgentTurnArgs): Promise<void> {
    await dispatchAgentTurnInternal({ ...args, queueMode: 'internal' });
  }

  async function dispatchAgentTurn(
    args: ImRunAgentTurnArgs & {
      queueMode: 'external';
      beforeProviderStart: () => Promise<void>;
    },
  ): Promise<ImTurnDispatch> {
    return dispatchAgentTurnInternal(args);
  }

  function resolveTurnRequesterIsOwner(
    requesterIsOwner: boolean | undefined,
    channelToolScope: ChannelToolScope | undefined,
  ): boolean {
    if (channelToolScope !== undefined) {
      return channelToolScope.requesterIsOwner === true && requesterIsOwner !== false;
    }
    return requesterIsOwner === true;
  }

  function resolveLiveTurnRequesterIsOwner(
    item: Pick<QueuedSend, 'requesterIsOwner' | 'channelToolScope'>,
  ): boolean {
    if (!resolveTurnRequesterIsOwner(item.requesterIsOwner, item.channelToolScope)) {
      return false;
    }
    if (item.channelToolScope?.assertCurrent) {
      try {
        item.channelToolScope.assertCurrent();
      } catch {
        return false;
      }
    }
    return true;
  }

  function isPersonalGuest(
    args: Pick<ImRunAgentTurnArgs, 'botContextId' | 'userId' | 'requesterIsOwner' | 'channelToolScope' | 'notificationSessionId'>,
  ): boolean {
    if (!deps.personalGuests || resolveTurnRequesterIsOwner(args.requesterIsOwner, args.channelToolScope) || args.notificationSessionId) return false;
    return !companionBotIdFor(args.botContextId, args.userId) ||
      (isImChatSettingsChannel(channel) && imChatIdOfLane(channel, args.userId) !== null);
  }

  async function dispatchAgentTurnInternal(
    args: ImRunAgentTurnArgs & {
      recordTopicError?: RecordTopicError;
      queueMode: 'internal' | 'external';
      beforeProviderStart?: () => Promise<void>;
    },
  ): Promise<ImTurnDispatch> {
    const checkNew = runtime.captureNewInput?.();
    const { botContextId, userId, userMessageId, text, attachments, scopeKey } = args;
    const account = captureImAccountGeneration();
    const guestCapped = isPersonalGuest(args);
    if (guestCapped && !args.turnPermissionPolicy) {
      log.warn(`dropped group member turn without a permission policy channel=${channel}`);
      await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
      return { kind: 'rejected', reason: 'guest_policy_missing' };
    }

    const routed = args.notificationSessionId
      ? await resolveNotificationTarget(args.notificationSessionId, scopeKey)
      : await resolveExistingRouteOrUnavailable(botContextId, userId, scopeKey, { createCompanion: true, skipBinding: guestCapped && !companionBotIdFor(botContextId, userId) });
    if (routed && 'kind' in routed) {
      const notice = companionUnavailableText(routed);
      if (args.queueMode === 'internal') {
        try {
          const consumed = (await args.onEarlyReject?.('companion_unavailable', notice)) ?? false;
          if (!consumed) await sendTextClaimingOpener(userId, notice, scopeKey);
        } catch (err) {
          log.warn(`companion unavailable notice failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await waitForAckCleanupBounded(discardHandedOverAck(userMessageId, args.ackReactionIdPromise));
      return { kind: 'rejected', reason: 'companion_unavailable', notice };
    }
    let target: RouteTarget | null = routed;
    if (!target) {
      const created = await createAuthenticatedDefaultRouteTarget(botContextId, userId, scopeKey);
      if (!created.target) {
        if (args.queueMode === 'internal') {
          const text =
            ui.agent.authMissing?.({ ...created.missingAuth, attached: false }) ??
            ui.agent.apiKeyMissing;
          const consumed = (await args.onEarlyReject?.('missing_auth', text)) ?? false;
          if (!consumed) await replyMissingAuth(userId, created.missingAuth, scopeKey);
        }
        await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
        return { kind: 'rejected', reason: 'missing_auth' };
      }
      target = created.target;
    }
    if (guestCapped) {
      const queuedGuests = sessionStates.get(target.row.id)?.sendQueue
        .filter((item) => item.guestCapped === true).length ?? 0;
      if (queuedGuests >= deps.personalGuests!.queueLimit) {
        log.info(`dropped group member turn: queue full session=${target.row.id.slice(-8)}`);
        await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
        return { kind: 'busy', reason: 'guest_queue_full' };
      }
    }
    const coldCompanion = target.botOwned && !sessionStates.has(target.row.id)
      && !wiringInFlight.has(target.row.id) && !getMaker().getSession(target.row.id);
    const turnHasImages = attachments.some((att) => att.kind === 'image');
    const id = target.row.id;
    if (isFeishuGroupTopic(userId) && args.queueMode === 'internal' && !args.protectedContent && !args.notificationSessionId) {
      const consumeNotice = args.onEarlyReject;
      const requestId = `feishu-start:${createHash('sha256').update(userMessageId).digest('hex')}`;
      const recordTopicError: RecordTopicError = (message, category) => {
        if (account === null || !isImAccountGenerationCurrent(account)) return;
        try {
          runtime.recordStartupError(id, message, requestId, category);
        } catch {
          log.warn('Feishu topic startup error could not be recorded');
        }
      };
      args = {
        ...args,
        recordTopicError,
        onEarlyReject: (reason, message) => {
          if (reason === 'missing_auth' || reason === 'companion_unavailable' || sessionUnavailable(reason)
            || reason === 'SESSION_RUNNING' || reason.startsWith('TURN_PERMISSION_POLICY_UNSUPPORTED:mode:')) {
            recordTopicError(message);
          }
          return consumeNotice?.(reason, message) ?? false;
        },
      };
    }
    const preWireTurn = { sessionId: id, userId, scopeKey, attached: target.attached, cancelled: false };
    const isCurrent = () => !preWireTurn.cancelled && account !== null && isImAccountGenerationCurrent(account)
      && args.isInputCurrent?.() !== false;
    const rejectCancelled = async (): Promise<ImTurnDispatch> => {
      await waitForAckCleanupBounded(discardHandedOverAck(userMessageId, args.ackReactionIdPromise));
      return { kind: 'rejected', reason: 'aborted' };
    };
    const rejectPreparation = async (target: RouteTarget, err: unknown, source: string): Promise<ImTurnDispatch> => {
      await waitForAckCleanupBounded(discardHandedOverAck(userMessageId, args.ackReactionIdPromise));
      if (!isCurrent()) return { kind: 'rejected', reason: 'aborted' };
      return rejectBeforeWiring(args, target, err, source, isCurrent);
    };
    let preWireSourceSwitchNotice: string | null = null;
    if (coldCompanion && deps.companion?.prepareSend) {
      if (!isCurrent()) return rejectCancelled();
      preWireTurns.add(preWireTurn);
      let blocked: string | null = null;
      let prepError: unknown = null;
      let hasPrepError = false;
      try {
        if (target.botOwned?.lane === 'channel') {
          coldWiringVendorOptions.set(target.row.id, adapter.buildVendorOptions(userId, target.scopeKey));
        }
        const targetRowId = target.row.id;
        const dmModelSettings = target.botOwned?.lane === 'canonical' && isImChatSettingsChannel(channel)
          ? readImChatSettings(channel, imCompanionSettingsKey(botContextId, target.botOwned.botId), IM_CHAT_DM_KEY)
          : null;
        try {
          blocked = await withCompanionImDmRouteOverride(dmModelSettings, () => deps.companion!.prepareSend!(targetRowId));
        } catch (err) {
          if (isImAccountScopeClosedError(err)) throw err;
          const recovery = await tryColdPreDispatchRecovery(targetRowId, err, {
            hasImages: turnHasImages,
            allowAccountSwitch: true,
            isCurrent,
          });
          if (!isCurrent()) return rejectCancelled();
          if (recovery.kind === 'switched') {
            preWireSourceSwitchNotice = recovery.notice;
            blocked = null;
          } else if (recovery.kind === 'account-switched') {
            try {
              blocked = await withCompanionImDmRouteOverride(dmModelSettings, () => deps.companion!.prepareSend!(targetRowId));
            } catch (retryErr) {
              if (isImAccountScopeClosedError(retryErr)) throw retryErr;
              const botFallbackRecovery = await tryColdPreDispatchRecovery(targetRowId, retryErr, {
                hasImages: turnHasImages,
                allowAccountSwitch: false,
                isCurrent,
              });
              if (botFallbackRecovery.kind === 'switched') {
                preWireSourceSwitchNotice = botFallbackRecovery.notice;
                blocked = null;
              } else {
                prepError = retryErr;
                hasPrepError = true;
              }
            }
          } else {
            prepError = err;
            hasPrepError = true;
          }
        }
        if (isCurrent() && !hasPrepError && !blocked) {
          const refreshed = await repo.peekSessionById(target.row.id);
          if (!refreshed) throw new Error(`companion session ${target.row.id} missing after route preparation`);
          target = { ...target, row: refreshed };
        }
      } catch (err) {
        if (isImAccountScopeClosedError(err)) throw err;
        prepError = err;
        hasPrepError = true;
      } finally {
        coldWiringVendorOptions.delete(id);
        preWireTurns.delete(preWireTurn);
      }
      if (!isCurrent()) return rejectCancelled();
      if (hasPrepError) {
        return await rejectPreparation(target, prepError, 'companion.prepareSend');
      }
      if (blocked) {
        const text = ui.agent.companionUnavailable?.(blocked) ?? ui.agent.runtimeError(blocked);
        if (args.queueMode === 'internal') {
          const consumed = (await args.onEarlyReject?.('companion_unavailable', text)) ?? false;
          if (!consumed) await sendTextClaimingOpener(userId, text, target.scopeKey);
        }
        await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
        return { kind: 'rejected', reason: 'companion_unavailable' };
      }
    }
    if (isSharedChannelTurn(args)) await noteSharedChannelSession(target.row.id);
    const cold = deps.prepareUnhealthySession && deps.acquirePendingAgentSwitch
      && !sessionStates.has(target.row.id) && !wiringInFlight.has(target.row.id)
      && !getMaker().getSession(target.row.id);
    preWireTurns.add(preWireTurn);
    let release: (() => void) | undefined;
    const releaseOnce = () => { const held = release; release = undefined; held?.(); };
    const acquirePreWireLock = async (channelOwned: boolean) => {
      release = await deps.acquirePendingAgentSwitch?.(id, {
        channelOwned,
        ...(turnHasImages ? { hasImages: true } : {}),
      });
    };
    const finishPreWire = () => {
      preWireTurns.delete(preWireTurn);
      releaseOnce();
    };
    try {
      let refreshed: ImSessionRow | undefined;
      if (cold) {
        try {
          if ((!target.attached && !target.notificationReply && !target.botOwned) || target.botOwned?.lane === 'channel')
            coldWiringVendorOptions.set(id, adapter.buildVendorOptions(userId, target.scopeKey));
          try {
            await acquirePreWireLock(!target.attached && !target.notificationReply && !target.botOwned);
          } catch (err) {
            if (isImAccountScopeClosedError(err)) throw err;
            const recovery = await tryColdPreDispatchRecovery(id, err, {
              hasImages: turnHasImages,
              isCurrent,
              allowAccountSwitch: true,
            });
            if (!isCurrent()) return rejectCancelled();
            if (recovery.kind === 'none') throw err;
            if (recovery.kind === 'switched') preWireSourceSwitchNotice = recovery.notice;
            try {
              await acquirePreWireLock(!target.attached && !target.notificationReply && !target.botOwned);
            } catch (retryErr) {
              if (isImAccountScopeClosedError(retryErr)) throw retryErr;
              if (recovery.kind === 'account-switched') {
                const botFallbackRecovery = await tryColdPreDispatchRecovery(id, retryErr, {
                  hasImages: turnHasImages,
                  isCurrent,
                  allowAccountSwitch: false,
                });
                if (!isCurrent()) return rejectCancelled();
                if (botFallbackRecovery.kind === 'switched') {
                  preWireSourceSwitchNotice = botFallbackRecovery.notice;
                  await acquirePreWireLock(!target.attached && !target.notificationReply && !target.botOwned);
                } else {
                  throw retryErr;
                }
              } else {
                throw retryErr;
              }
            }
          }
          const current = await repo.peekSessionById(id);
          if (!current) throw new Error(`session ${id} missing after cold route preparation`);
          refreshed = current;
        } catch (err) {
          if (isImAccountScopeClosedError(err)) throw err;
          if (!isCurrent()) return rejectCancelled();
          return await rejectPreparation(target, err, 'session.prepare');
        }
      }
      return await dispatchPreparedAgentTurn(args, cold ? { ...target, authChecked: false } : target, {
        checkNew,
        row: refreshed,
        sourceSwitchNotice: preWireSourceSwitchNotice,
        release: releaseOnce,
        reacquire: () => acquirePreWireLock(false),
        isCurrent,
        finish: finishPreWire,
      });
    } finally {
      finishPreWire();
      if (cold) coldWiringVendorOptions.delete(id);
    }
  }

  async function dispatchPreparedAgentTurn(
    args: Parameters<typeof dispatchAgentTurnInternal>[0],
    target: RouteTarget,
    preWire: {
      checkNew?: () => void;
      row?: ImSessionRow;
      sourceSwitchNotice?: string | null;
      release(): void;
      reacquire(): Promise<void>;
      isCurrent(): boolean;
      finish(): void;
    },
  ): Promise<ImTurnDispatch> {
    const { botContextId, userId, userMessageId, text, attachments, scopeKey } = args;
    const guestCapped = isPersonalGuest(args);
    const chatSettingsKey = isImChatSettingsChannel(channel)
      ? imChatSettingsKeyOfLane(channel, userId)
      : null;
    const row = target.row;
    const cold = Boolean(preWire.row);
    let activeRow = preWire.row ?? row;
    let routeRow = effectiveRuntimeAuthRow(activeRow);
    let authenticatedRoute = target.authChecked ? routeOfRow(routeRow) : undefined;
    const coldCompanion = target.botOwned && (!!cold || (!sessionStates.has(row.id)
      && !wiringInFlight.has(row.id) && !getMaker().getSession(row.id)));
    const allowedFileRoots = resolveTurnFileRoots(row.workingDir, row.remoteHostId);
    let followTarget: ImDefaultRoute | null | undefined = null;
    let deferAuthToModelGroup = false;
    let preWireFallbackAttempts = 0;
    let preWireSourceSwitchNotice: string | null = preWire.sourceSwitchNotice ?? null;
    const abortBeforeWiring = async (turn?: TurnState): Promise<ImTurnDispatch> => {
      preWire.release();
      if (turn) await completeTurnCallbackAfterAck(turn);
      else await waitForAckCleanupBounded(discardHandedOverAck(userMessageId, args.ackReactionIdPromise));
      return { kind: 'rejected', reason: 'aborted' };
    };
    const recoverPreWire = async (error: unknown, stage: 'remote-auth' | 'wiring') => {
      if (!preWire.isCurrent() || !deps.tryModelGroupOverloadFallback || !isPreDispatchFallbackCandidateError(error)) return null;
      const [modelGroupAutoSwitch, botFallback] = await Promise.all([
        deps.canUseModelGroupOverloadFallback?.(row.id).catch(() => false),
        deps.canUseBotRuntimeFallback?.(row.id).catch(() => false),
      ]);
      const decision = decideChannelFallbackRecovery({
        errorData: error,
        sameSourceAttempt: 0,
        totalAttempt: preWireFallbackAttempts,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch,
        botFallback,
        fromStartupFailure: true,
      });
      if (decision.action !== 'switch-model-group' || !preWire.isCurrent()) return null;
      preWire.release();
      let fallbackResult: ChannelModelGroupOverloadFallbackResult;
      try {
        fallbackResult = await deps.tryModelGroupOverloadFallback(row.id, {
          hasImages: attachments.some((att) => att.kind === 'image'),
          accountUnavailable: decision.accountUnavailable,
          ...(decision.locationUnavailable ? { locationUnavailable: true } : {}),
          providerGroupExhausted: decision.providerGroupExhausted,
          fallbackReason: decision.cause,
          allowBotFallback: decision.allowBotFallback,
          isCurrent: preWire.isCurrent,
        });
      } catch (fallbackErr) {
        log.warn(
          `[${channel}/turn] ${stage} Smart Routing fallback failed`, { reason: normalizeSendError(fallbackErr).reason },
        );
        return null;
      }
      if (fallbackResult.outcome !== 'switched' || !preWire.isCurrent()) return null;
      let refreshed: ImSessionRow | null;
      try {
        await preWire.reacquire();
        if (!preWire.isCurrent()) return null;
        refreshed = await repo.peekSessionById(row.id);
      } catch (error) {
        if (!preWire.isCurrent()) return null;
        throw error;
      }
      if (!preWire.isCurrent()) return null;
      if (!refreshed) throw createSessionUnavailableError('SESSION_CLOSED', 'Session closed during startup recovery');
      preWireFallbackAttempts += 1;
      preWireSourceSwitchNotice = formatChannelSourceSwitchNotice(fallbackResult.sourceSwitch, decision.cause);
      return refreshed;
    };
    if (!preWire.isCurrent()) return abortBeforeWiring();
    const sharedSession =
      target.attached || target.notificationReply === true || target.botOwned?.lane === 'canonical';
    const authNoticeAttached = target.attached || target.botOwned !== undefined;
    if (!target.authChecked && (!target.botOwned || coldCompanion)) {
      followTarget =
        !cold && !target.attached && !target.notificationReply && !target.botOwned
          ? await deps.channelDefaultRoute?.previewSwitchTarget(row.id)
          : null;
      while (true) {
        const authRow = followTarget
          ? {
              ...routeRow,
              agentKind: followTarget.agentKind,
              model: followTarget.model,
              providerId: followTarget.providerId,
              agentDeviceId: followTarget.agentDeviceId ?? null,
            }
          : routeRow;
        const auth = await checkImRouteAuthDetailed(authRow, undefined, authCheckDeps());
        if (!preWire.isCurrent()) return abortBeforeWiring();
        if (auth.ok) {
          authenticatedRoute = routeOfRow(authRow);
          break;
        }
        if (auth.remoteError && !followTarget) {
          const refreshed = await recoverPreWire(auth.remoteError, 'remote-auth');
          if (!preWire.isCurrent()) return abortBeforeWiring();
          if (refreshed) {
            activeRow = refreshed;
            routeRow = effectiveRuntimeAuthRow(refreshed);
            continue;
          }
        }
        const canDeferToModelGroup =
          !cold &&
          !followTarget &&
          Boolean(deps.acquirePendingAgentSwitch) &&
          ((await deps.canUseModelGroupOverloadFallback?.(row.id).catch(() => false)) === true
            || (await deps.isChannelBoundSourceDisabled?.(row.id).catch(() => false)) === true);
        if (canDeferToModelGroup) {
          deferAuthToModelGroup = true;
          break;
        }
        const friendlyRemote = auth.remoteError
          ? await formatPersonalImFailureMessage(auth.remoteError, row.id, {
              modelLabel: authRow.model,
              agentDeviceId: authRow.agentDeviceId,
            })
          : null;
        if (!preWire.isCurrent()) return abortBeforeWiring();
        if (friendlyRemote) {
          const reason = remoteAgentFailureLogReason(auth.remoteError) ?? 'remote_unavailable';
          const source = 'session.remote-auth';
          log.error(`${channel} remote authorization failed before dispatch`, {
            kind: 'session-dispatch', source, sessionId: hashLogSessionId(row.id), reason,
          });
          if (!args.protectedContent) await recordDispatchError(row.id, source, reason, auth.remoteError, args.recordTopicError);
          if (!preWire.isCurrent()) return abortBeforeWiring();
          if (args.queueMode === 'internal') {
            const consumed = (await args.onEarlyReject?.(reason, friendlyRemote)) ?? false;
            if (!consumed) {
              await sendTextClaimingOpener(userId, friendlyRemote, scopeKey);
            }
          }
          await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
          return { kind: 'rejected', reason, notice: friendlyRemote };
        }
        if (args.queueMode === 'internal') {
          const authStatus = { ...auth, agentKind: authRow.agentKind as AgentKind, model: authRow.model };
          const text =
            ui.agent.authMissing?.({ ...authStatus, attached: authNoticeAttached }) ??
            ui.agent.apiKeyMissing;
          const consumed = (await args.onEarlyReject?.('missing_auth', text)) ?? false;
          if (!consumed) {
            await replyMissingAuth(userId, authStatus, scopeKey, authNoticeAttached);
          }
        }
        await discardHandedOverAck(userMessageId, args.ackReactionIdPromise);
        return { kind: 'rejected', reason: 'missing_auth' };
      }
    }
    let threadHeaderCardId: string | null = null;
    const threadUiPack = adapter.ui.thread;
    if (
      richIm &&
      adapter.threadScoped &&
      threadUiPack &&
      !target.attached &&
      target.created &&
      target.scopeKey
    ) {
      try {
        const r = await richIm.sendInteractiveCard(
          userId,
          { ...threadUiPack.sessionHeaderCard, buttons: [] },
          { threadTs: target.scopeKey },
        );
        threadHeaderCardId = r.messageId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`thread header card send failed (non-fatal): ${msg}`);
      }
    }

    const ackReactionIdPromise: Promise<string | null> | null =
      args.ackReactionIdPromise !== undefined
        ? args.ackReactionIdPromise
        : userMessageId && !runtime.isExecutionPaused(row.id)
          ? ackProcessing(userMessageId)
          : null;

    let resolveTerminal!: (terminal: ImTurnTerminal) => void;
    const terminalPromise = new Promise<ImTurnTerminal>((resolve) => {
      resolveTerminal = resolve;
    });
    const turn: TurnState = {
      turnId: randomUUID(),
      questionRespondentId: args.questionRespondentId,
      userId,
      scopeKey: target.scopeKey,
      initialMessageText: text,
      sourceDescription: args.sourceDescription ?? describeInteractionSource({
        channelName: channel, chatId: userId, text, protectedContent: args.protectedContent,
      }),
      reusesExistingSession: sharedSession,
      notificationReply: target.notificationReply,
      revalidateNotificationReply: args.revalidateNotificationReply,
      streamingHandle: null,
      streamingHandlePromise: null,
      streamingStartFailed: false,
      sentStructuredPlan: false,
      outboundTurnToken: null,
      streamingOutputInvalidated: false,
      presenter: createTurnPresenter({ mode: 'buffer-replace', channel }),
      mediaAbsPaths: [],
      deliveredArtifacts: { markers: new Set(), absPaths: new Set() },
      unsentImagesReported: false,
      allowedFileRoots,
      done: false,
      hadOutput: false,
      forceContinuationOnRetry: false,
      firstBeatCatalogRecovery: false,
      hadInTurnOverloadRetry: false,
      sameSourceOverloadRetryCount: 0,
      overloadRetryCount: 0,
      overloadRetryPending: false,
      overloadRetryTimer: null,
      overloadRetryGeneration: 0,
      overloadRetryItem: null,
      activityTicker: null,
      pendingInteractionNotices: new Map(),
      outputCardMessageId: args.outputCardMessageId ?? null,
      outputCardPrefix: args.outputCardPrefix ?? '',
      onTurnComplete: args.onTurnComplete ?? null,
      recordTopicError: args.recordTopicError,
      userMessageId: userMessageId ?? null,
      ackReactionIdPromise,
      silentStopSettleUnsub: null,
      headlessSetupClosed: false,
      releaseHeadlessSetupTurn: null,
      interactionRouteLease: null,
      hostTurnLeaseRelease: null,
      guestMemoryGuardRelease: null,
      groupHistoryAccessRelease: null,
      channelToolScopeRelease: null,
      terminalKind: 'done',
      terminalErrorCode: null,
      chunkedReplyBegun: false,
      commitChunkedFinal: output.kind === 'chunked-text'
        ? (args.channelToolScope?.commitChunkedFinal ?? output.commitFinal.bind(output))
        : undefined,
      queueMode: args.queueMode,
      followAuthRoute: followTarget ?? null,
      ...(authenticatedRoute ? { authenticatedRoute } : {}),
      ...(deferAuthToModelGroup ? { deferAuthToModelGroup: true } : {}),
      terminalPromise,
      resolveTerminal,
    };
    let wireTarget = cold || activeRow !== row ? { ...target, row: activeRow } : target;
    const needsPreWireSync =
      (Boolean(followTarget) && Boolean(deps.channelDefaultRoute)) ||
      (deferAuthToModelGroup && Boolean(deps.acquirePendingAgentSwitch));
    if (
      !cold &&
      needsPreWireSync &&
      !sessionStates.has(row.id) &&
      !wiringInFlight.has(row.id) &&
      !getMaker().getSession(row.id)
    ) {
      coldWiringVendorOptions.set(row.id, adapter.buildVendorOptions(userId, target.scopeKey));
      try {
        if (followTarget && deps.channelDefaultRoute) {
          await deps.channelDefaultRoute.syncBeforeWiring(row.id);
        } else if (deferAuthToModelGroup && deps.acquirePendingAgentSwitch) {
          const releasePreWire = await deps.acquirePendingAgentSwitch(row.id, {
            channelOwned: !sharedSession,
            ...(attachments.some((att) => att.kind === 'image') ? { hasImages: true } : {}),
            skipPrepareUnhealthySession: true,
          });
          releasePreWire();
        }
      } finally {
        coldWiringVendorOptions.delete(row.id);
      }
      const refreshed = await repo.peekSessionById(row.id);
      if (refreshed) {
        if (deferAuthToModelGroup || (followTarget && !sameImDefaultRoute(routeOfRow(refreshed), followTarget))) {
          const auth = await checkImRouteAuthDetailed(effectiveRuntimeAuthRow(refreshed), undefined, authCheckDeps());
          if (!auth.ok) {
            const authStatus = { ...auth, agentKind: refreshed.agentKind as AgentKind, model: refreshed.model };
            if (args.queueMode === 'internal') {
              const text =
                ui.agent.authMissing?.({ ...authStatus, attached: authNoticeAttached }) ??
                ui.agent.apiKeyMissing;
              const consumed = (await args.onEarlyReject?.('missing_auth', text)) ?? false;
              if (!consumed) await replyMissingAuth(userId, authStatus, scopeKey, authNoticeAttached);
            }
            await completeTurnCallbackAfterAck(turn);
            return { kind: 'rejected', reason: 'missing_auth' };
          }
          turn.authenticatedRoute = routeOfRow(effectiveRuntimeAuthRow(refreshed));
          if (deferAuthToModelGroup) turn.deferAuthToModelGroup = false;
        }
        wireTarget = {
          ...target,
          row: {
            ...target.row,
            agentKind: refreshed.agentKind,
            model: refreshed.model,
            effort: refreshed.effort,
            fastMode: refreshed.fastMode,
            providerId: refreshed.providerId,
            agentDeviceId: refreshed.agentDeviceId ?? null,
            sdkSessionId: refreshed.sdkSessionId,
          },
        };
      }
    }
    let state: SessionState;
    while (true) {
      if (!preWire.isCurrent()) return abortBeforeWiring(turn);
      try {
        state = await ensureSessionWired(wireTarget, userId);
        break;
      } catch (err) {
        if (!preWire.isCurrent()) return abortBeforeWiring(turn);
        if (isCredentialModeSwitchBusyError(err)) {
          if (args.queueMode === 'internal') {
            const consumed = (await args.onEarlyReject?.('credential_mode_switch', ui.agent.credentialBusy)) ?? false;
            if (!consumed) {
              await handleSessionWiringBusy(userId, turn);
            } else {
              await completeTurnCallbackAfterAck(turn);
            }
          } else {
            await completeTurnCallbackAfterAck(turn);
          }
          return { kind: 'busy', reason: 'credential_mode_switch' };
        }
        const refreshed = await recoverPreWire(err, 'wiring');
        if (!preWire.isCurrent()) return abortBeforeWiring(turn);
        if (refreshed) {
          turn.overloadRetryCount = preWireFallbackAttempts;
          wireTarget = { ...wireTarget, row: refreshed };
          continue;
        }
        await completeTurnCallbackAfterAck(turn);
        if (!preWire.isCurrent()) return { kind: 'rejected', reason: 'aborted' };
        if (isImAccountScopeClosedError(err)) throw err;
        return await rejectBeforeWiring(args, wireTarget, err, 'session.wire', preWire.isCurrent);
      }
    }

    preWire.release();
    if (!preWire.isCurrent()) return abortBeforeWiring(turn);
    turn.preWireSourceSwitchNotice = preWireSourceSwitchNotice;
    await repoTouchUserSent(row.id);

    const startBackgroundTask =
      args.trackBackgroundTask ??
      ((operation: () => Promise<void>): void => {
        void operation();
      });
    const titleFromText = args.protectedContent !== true && !runtime.isExecutionPaused(row.id);
    if (target.botOwned?.lane === 'channel' && (target.created || row.sdkSessionId == null) && titleFromText) {
      const initial = adapter.sessions.defaultTitle(userId);
      const label = imChannelDisplayName(adapter.messageSourceIm?.() ?? channel) ?? channel;
      const lane = adapter.companionLane?.(userId);
      const stableName = lane?.kind === 'group' && !lane.threadId ? args.channelNoteSource?.chatName : undefined;
      if (stableName || adapter.sessions.skipOneshotTitleFor?.(userId)) {
        startBackgroundTask(async () => {
          try {
            const owner = captureChannelAccount();
            const title = stableName ? formatTaskTopicTitle(stableName, label)
              : await adapter.sessions.resolveSessionTitle?.(userId, target.scopeKey);
            owner();
            if (title) await persistChannelSourceTitle(row.id, title, initial);
          } catch (error) {
            log.warn('Companion channel name unavailable', { errorName: error instanceof Error ? error.name : 'unknown' });
          }
        });
      } else {
        startBackgroundTask(async () => { await composeOrGenerateTitle(row.id, userId, target.scopeKey, text, label + ' · ', initial); });
      }
    } else if (titleFromText && target.attached && text.trim().length > 0) {
      startBackgroundTask(() =>
        maybeGenerateFbotTitleOnFirstMessage(row.id, text, {
          botContextId,
          userId,
          scopeKey: target.scopeKey,
          workingDir: row.workingDir,
        }),
      );
    } else if (
      !target.notificationReply &&
      !target.botOwned &&
      titleFromText &&
      (adapter.threadScoped
        ? target.created
        : adapter.sessions.skipOneshotTitleFor?.(userId) !== true &&
          adapter.sessions.generatedTitlePrefix !== undefined &&
          row.sdkSessionId == null)
    ) {
      startBackgroundTask(() =>
        maybeGenerateImSessionTitle(row.id, userId, target.scopeKey, text, threadHeaderCardId,
          row.initialTitle ?? adapter.sessions.defaultTitle(userId)),
      );
    } else if (titleFromText && text.trim() && !target.notificationReply && !target.attached
        && target.botOwned?.lane !== 'canonical') {
      startBackgroundTask(async () => { await refineCreatedTaskTitle(row.id, text); });
    }

    if (args.protectedContent !== true) await adoptStagedInboundFiles(row.id, attachments);
    const referencesFor = (files: IMAttachment[]) => imAutoReviewReferences({
      attachments: files,
      contextAttachments: args.contextAttachments,
      replyContext: args.replyContext,
    });
    const autoReviewReferences = referencesFor(attachments);
    const messageFor = (files: IMAttachment[]) => buildImUserMessage(
      args.agentText ?? text,
      [...files, ...(args.contextAttachments ?? [])],
      sharedSession,
      args.channelNoteSource
        ? buildImChannelNote(adapter.messageSourceIm?.() ?? channel, args.channelNoteSource)
        : null,
    );
    const effectiveRequesterIsOwner = resolveTurnRequesterIsOwner(
      args.requesterIsOwner,
      args.channelToolScope,
    );
    const scope = args.channelToolScope;
    const groupRespondent = channel === 'feishu' && !target.botOwned && !target.attached
      && args.queueMode === 'internal' && !scopeKey && !args.notificationSessionId
      && scope?.channel === 'feishu' && scope.chatKind === 'group' && !scope.companion && !scope.threadId
      && scope.botId === botContextId && scope.laneUserId === userId && userId === `g/${scope.chatId}`
      && scope.triggerMessageId === userMessageId && userMessageId
      && scope.respondent && scope.respondent === args.questionRespondentId ? scope.respondent : undefined;
    const groupMember = guestCapped && !scope?.requesterIsOwner ? groupRespondent : undefined;
    const groupQuoteId = args.replyContext?.messageId || args.feishuParentMessageId
      || (scope?.channel === 'feishu' ? scope.parentMessageId : undefined);
    if (groupRespondent && (effectiveRequesterIsOwner || groupMember)) turn.groupTrigger = userMessageId;
    if (groupMember) turn.pendingGroupPermissions = new Set();
    const item: QueuedSend = {
      ...(groupQuoteId || args.replyContext ? { groupQuote: { messageId: groupQuoteId } } : {}),
      ...(groupMember && !groupQuoteId && !args.replyContext && !args.prePersistedUserMessage && !args.protectedContent
        && !args.outputCardMessageId && !row.remoteHostId ? { independentMember: groupMember, groupPermissionMode: row.permissionMode } : {}),
      checkNew: preWire.checkNew,
      contextSnapshot: args.contextSnapshot,
      ...directReplySourceFor(target, botContextId, userId, effectiveRequesterIsOwner),
      ...(args.messageOrigin ? { messageOrigin: args.messageOrigin } : {}),
      ...(autoReviewReferences ? { autoReviewReferences } : {}),
      turn,
      userMessage: messageFor(attachments),
      rowId: row.id,
      text,
      attachments,
      notified: false,
      queueMode: args.queueMode,
      ...(args.beforeProviderStart ? { beforeProviderStart: args.beforeProviderStart } : {}),
      ...(args.onRouteResolved ? { onRouteResolved: args.onRouteResolved } : {}),
      ...(args.onInteractionStateChange ?? args.turnPermissionPolicy?.onInteractionStateChange
        ? {
            onInteractionStateChange:
              args.onInteractionStateChange ?? args.turnPermissionPolicy?.onInteractionStateChange,
          }
        : {}),
      ...(args.turnPermissionPolicy && !effectiveRequesterIsOwner
        ? {
            turnPermissionPolicy: withGuestMemoryConfirmation(args.turnPermissionPolicy),
          }
        : {}),
      ...(effectiveRequesterIsOwner
        ? { requesterIsOwner: true }
        : args.requesterIsOwner === false || args.channelToolScope?.requesterIsOwner === false
          ? { requesterIsOwner: false }
          : {}),
      ...(guestCapped ? { guestCapped: true } : {}),
      ...(chatSettingsKey ? {
        chatSettingsTarget: {
          botId: botContextId,
          companionId: target.botOwned?.botId ?? null,
          chatId: chatSettingsKey,
        },
      } : {}),
      ...(args.onEarlyReject ? { onEarlyReject: args.onEarlyReject } : {}),
      ...(args.protectedContent === true ? { protectedContent: true } : {}),
      ...(args.groupHistoryAccess ? { groupHistoryAccess: args.groupHistoryAccess } : {}),
      ...(args.channelToolScope ? { channelToolScope: args.channelToolScope } : {}),
      ...(args.prePersistedUserMessage
        ? { prePersistedUserMessage: args.prePersistedUserMessage }
        : {}),
    };

    if (!preWire.isCurrent()) return abortBeforeWiring(turn);
    item.checkNew?.();
    const resumeQueued = state.waitingForAuthRetry;
    state.waitingForAuthRetry = false;
    if (resumeQueued && args.queueMode === 'external') maybeDispatchNextQueued(state, userId);
    if (
      state.queue.length > 0 ||
      waitsForMemberDispatch(state, item) ||
      state.sendQueue.length > 0 ||
      state.scheduledTranspond !== null ||
      state.pendingTranspondFinals > 0 ||
      state.makerSession.isTurnRunning() ||
      runtime.isExecutionPaused(row.id)
    ) {
      if (args.queueMode === 'external') {
        try {
          const steered = target.botOwned && adapter.steerWhileBusy
            ? await steerCompanionInput(state, item, target.botOwned.botId, preWire.isCurrent) : null;
          return steered ?? (preWire.isCurrent()
            ? { kind: 'busy', reason: 'session_running' }
            : { kind: 'rejected', reason: 'aborted' });
        } finally {
          await completeTurnCallbackAfterAck(turn);
        }
      }
      if (runtime.claimQueuedInput) {
        item.queuedFor = { session: state.makerSession, account: captureImAccountGeneration() };
      }
      if (item.independentMember && attachments.length) {
        item.memberAttachments = async sessionId => {
          const files = attachments.map(file => ({ ...file }));
          await adoptStagedInboundFiles(sessionId, files);
          return { attachments: files, userMessage: messageFor(files), autoReviewReferences: referencesFor(files) };
        };
      }
      state.sendQueue.push(item);
      preWire.finish();
      log.info(`queued message for session=${row.id.slice(-8)} position=${state.sendQueue.length}`);
      if (state.queue.length === 0) {
        armDispatchRetry(state, userId);
      }
      await notifyQueuedPosition(userId, item, state.sendQueue.length);
      if (resumeQueued || state.queue[0]?.pendingGroupPermissions?.size) maybeDispatchNextQueued(state, userId);
      return { kind: 'busy', reason: 'queued_internally' };
    }

    const dispatch = await dispatchQueuedSend(state, userId, item, preWire.finish);
    if (dispatch.kind === 'busy' && dispatch.reason === 'queued_internally' && item.externalAcceptedAt !== undefined) {
      return { kind: 'accepted', sessionId: row.id, acceptedAt: item.externalAcceptedAt, queued: true, terminal: turn.terminalPromise };
    }
    if (dispatch.kind !== 'accepted') return dispatch;
    return {
      kind: 'accepted',
      sessionId: row.id,
      acceptedAt: dispatch.acceptedAt,
      terminal: turn.terminalPromise,
    };
  }

  async function steerCompanionInput(
    state: SessionState, item: QueuedSend, botId: string, isInputCurrent: () => boolean,
  ): Promise<ImTurnDispatch | null> {
    const active = state.queue[0];
    const session = state.makerSession;
    const incoming = item.channelToolScope;
    const identity = { sessionId: item.rowId, sessionInstanceId: session.instanceId };
    const scope = readChannelToolScope(identity);
    if (!active || active.imInputGeneration === undefined || incoming?.channel !== 'imessage'
      || scope?.channel !== 'imessage' || scope.im !== incoming.im || scope.chatId !== incoming.chatId
      || scope.botId !== incoming.botId || scope.requesterIsOwner !== incoming.requesterIsOwner
      || !session.capabilities.sameTurnSteer.supported) return null;
    const current = () => isInputCurrent() && !runtime.isExecutionPaused(item.rowId)
      && sessionStates.get(item.rowId) === state && state.makerSession === session
      && !state.disposalIntent && state.queue[0] === active && !active.done && !active.stopRequested
      && !active.notificationReply && active.scopeKey === item.turn.scopeKey && active.userId === item.turn.userId
      && active.imInputGeneration === session.getTurnGeneration() && session.isTurnRunning()
      && readChannelToolScope(identity) === scope && adapter.steerWhileBusy?.(botId, incoming.chatId) === true;
    if (!current() || await deps.companion?.prepareSend?.(item.rowId) || !current()) return null;
    try {
      item.checkNew?.();
      await session.steer(item.userMessage, {
        executionActor: resolveImTurnExecutionActor(item),
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: { kind: 'im', channel, taskId: item.turn.userMessageId ?? undefined },
          rawChannelText: item.text,
          ...(item.autoReviewReferences ? { autoReviewReferences: item.autoReviewReferences } : {}),
        },
        beforeProviderStart: async () => {
          if (!current()) throw new Error('[NO_ACTIVE_TURN]');
          await item.beforeProviderStart?.();
          item.checkNew?.();
          if (!current()) throw new Error('[NO_ACTIVE_TURN]');
        },
        onProviderDispatch: () => {
          if (!current()) throw new Error('[NO_ACTIVE_TURN]');
        },
      });
    } catch (error) {
      if (/\[NO_ACTIVE_TURN\]|\bno active (?:\w+ )?turn\b/i.test(String(error))) return null;
      throw error;
    }
    active.questionRespondentId = item.turn.questionRespondentId;
    delete scope.inputClientId;
    const persisted = await persistAcceptedInput(item);
    if (persisted && readChannelToolScope(identity) === scope) scope.inputClientId = persisted.clientId;
    await commitAcceptedRoute(item);
    return { kind: 'accepted', sessionId: item.rowId, acceptedAt: Date.now(), terminal: active.terminalPromise };
  }

  async function commitAcceptedRoute(item: QueuedSend): Promise<void> {
    try {
      await item.onRouteResolved?.(item.rowId);
    } catch (err) {
      log.warn(`route-resolved callback failed for session=${item.rowId.slice(-8)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function directReplySourceFor(
    target: RouteTarget,
    botContextId: string,
    userId: string,
    requesterIsOwner: boolean | undefined,
  ): Pick<ImMessageSource, 'wecomDirectReply' | 'telegramDirectReply' | 'imessageDirectReply'> {
    if (target.botOwned?.lane !== 'canonical' || requesterIsOwner !== true) return {};
    if (channel === 'wecom') {
      return { wecomDirectReply: { botContextId, companionId: target.botOwned.botId, userId } };
    }
    if (channel === 'telegram') {
      return { telegramDirectReply: { botContextId, companionId: target.botOwned.botId, userId } };
    }
    if (channel === 'imessage') {
      const origin = 'connectedOrigin' in im && typeof im.connectedOrigin === 'string' && im.connectedOrigin
        ? im.connectedOrigin
        : undefined;
      return {
        imessageDirectReply: {
          botContextId,
          companionId: target.botOwned.botId,
          userId,
          ...(origin ? { origin } : {}),
        },
      };
    }
    return {};
  }

  async function persistAcceptedInput(item: QueuedSend) {
    const rowId = item.rowId;
    const prePersisted =
      item.prePersistedUserMessage?.sessionId === rowId ? item.prePersistedUserMessage : null;
    if (item.externalAcceptedAt !== undefined && prePersisted) return prePersisted;
    const persisted = item.protectedContent
      ? null
      : await persistUserMessage({
          sessionId: rowId,
          text: item.text,
          attachments: item.attachments,
          source: { ...createLocalImSource(
            adapter.messageSourceIm?.() ?? channel,
            item.text,
            item.contextSnapshot,
            item.messageOrigin,
          ), ...(item.wecomDirectReply ? { wecomDirectReply: item.wecomDirectReply } : {}),
          ...(item.telegramDirectReply ? { telegramDirectReply: item.telegramDirectReply } : {}),
          ...(item.imessageDirectReply ? { imessageDirectReply: item.imessageDirectReply } : {}),
          ...(item.channelToolScope?.channel === 'feishu' && item.channelToolScope.requesterIsOwner
            && isFeishuPrivateTopic(item.turn.scopeKey) && item.channelToolScope.im.getOwnerOpenId()
            ? { feishuReply: { botContextId: item.channelToolScope.botId,
              ownerId: item.channelToolScope.im.getOwnerOpenId()!, scopeKey: item.turn.scopeKey,
              ...(item.channelToolScope.parentMessageId ? { parentMessageId: item.channelToolScope.parentMessageId } : {}) } } : {}) },
          ...(item.requesterIsOwner === true ? { autoReviewOwnerTurn: true } : {}),
          existingClientId: prePersisted?.clientId ?? item.claim?.clientId,
          claimIsNew: !!item.claim && !prePersisted,
        });
    await adapter.onUserMessagePersisted?.({
      sessionId: rowId,
      userMessageId: item.turn.userMessageId,
      persisted: persisted !== null,
    });
    return persisted;
  }

  function buildImAutoReviewSendOptionsImpl(
    rowId: string,
    makerSession: MakerSession,
    item: QueuedSend,
    readHistory: ((sessionId: string) => Promise<AutoReviewHistory>) | undefined,
    options?: { hadOutput?: boolean },
  ): {
    sendOptions: {
      readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
      resolveAutoReviewUserIntent?: () => Promise<AutoReviewUserIntent | undefined>;
    };
    markSeededIfAccepted?: () => void;
  } {
    if (!resolveTurnRequesterIsOwner(item.requesterIsOwner, item.channelToolScope)) return { sendOptions: {} };
    const hadOutput = options?.hadOutput === true;
    const sameLiveSession = liveUnpersistedMakerSessions.has(makerSession);
    const restoreIncomplete = () => {
      if (hadOutput) {
        return restoreAutoReviewUserIntent({ messages: [], complete: false });
      }
      const prePersisted =
        item.prePersistedUserMessage?.sessionId === rowId ? item.prePersistedUserMessage : null;
      const persistedContent = buildPersistedUserContent(item.text, item.attachments);
      return restoreAutoReviewUserIntent(
        { messages: [], complete: false },
        {
          clientId: prePersisted?.clientId ?? '',
          content: typeof persistedContent === 'string' ? { text: persistedContent } : persistedContent,
          authoredText: item.text,
        },
      );
    };
    if (item.protectedContent) {
      if (!hadOutput) return { sendOptions: {} };
      if (sameLiveSession) {
        return { sendOptions: { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } };
      }
      return {
        sendOptions: { resolveAutoReviewUserIntent: async () => restoreIncomplete() },
        markSeededIfAccepted: () => liveUnpersistedMakerSessions.add(makerSession),
      };
    }
    if (sessionsWithUnpersistedInput.has(rowId)) {
      if (sameLiveSession && hadOutput) {
        return { sendOptions: { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } };
      }
      if (sameLiveSession && item.attachments.length === 0) {
        return { sendOptions: {} };
      }
      return {
        sendOptions: { resolveAutoReviewUserIntent: async () => restoreIncomplete() },
        markSeededIfAccepted: () => liveUnpersistedMakerSessions.add(makerSession),
      };
    }
    if (!readHistory) {
      return {
        sendOptions: hadOutput ? { [AUTO_REVIEW_DELEGATED_CONTINUATION]: true as const } : {},
      };
    }
    return {
      sendOptions: {
        resolveAutoReviewUserIntent: async () => {
          const history = await readHistory(rowId).catch(() => []);
          if (hadOutput) return restoreAutoReviewUserIntent(history);
          const prePersisted =
            item.prePersistedUserMessage?.sessionId === rowId ? item.prePersistedUserMessage : null;
          const persistedContent = buildPersistedUserContent(item.text, item.attachments);
          return restoreAutoReviewUserIntent(history, {
            clientId: prePersisted?.clientId ?? '',
            content: typeof persistedContent === 'string' ? { text: persistedContent } : persistedContent,
            authoredText: item.text,
          });
        },
      },
    };
  }

  function readLiveChatSettings(item: Pick<QueuedSend, 'chatSettingsTarget'>) {
    if (!item.chatSettingsTarget || !isImChatSettingsChannel(channel)) return null;
    const { botId, companionId, chatId } = item.chatSettingsTarget;
    return readImChatSettings(channel, imCompanionSettingsKey(botId, companionId), chatId);
  }

  function liveMemberPermission(item: Pick<QueuedSend, 'chatSettingsTarget'>): 'default' | 'all' | undefined {
    if (!item.chatSettingsTarget || item.chatSettingsTarget.chatId === IM_CHAT_DM_KEY) return undefined;
    return readLiveChatSettings(item)?.memberPermission === 'all' ? 'all' : 'default';
  }

  function imBotPolicyInput(
    item: Pick<QueuedSend, 'channelToolScope' | 'guestCapped' | 'chatSettingsTarget'>,
    isOwner: boolean | undefined,
  ): ImBotAdapterInput {
    const stored = readLiveChatSettings(item);
    const configuredPermissionMode = stored?.permissionMode ?? undefined;
    const memberPermission = item.chatSettingsTarget && item.chatSettingsTarget.chatId !== IM_CHAT_DM_KEY
      ? (stored?.memberPermission === 'all' ? 'all' as const : 'default' as const)
      : undefined;
    return {
      channel: channel as ImBotAdapterChannel,
      isOwner,
      chatKind: item.channelToolScope?.chatKind ?? (item.chatSettingsTarget?.chatId === IM_CHAT_DM_KEY ? 'direct' : 'group'),
      companion: adapter.isCompanionBot?.() === true || Boolean(item.chatSettingsTarget?.companionId),
      guestCapped: item.guestCapped === true,
      ...(configuredPermissionMode ? { configuredPermissionMode } : {}),
      ...(memberPermission ? { memberPermission } : {}),
    };
  }

  function resolveImTurnExecutionActor(
    item: Pick<QueuedSend, 'rowId' | 'requesterIsOwner' | 'channelToolScope' | 'guestCapped' | 'turnPermissionPolicy' | 'chatSettingsTarget'>,
    effectiveTurnPolicy?: TurnPermissionPolicy,
  ): ExecutionActor {
    const isOwner = resolveLiveTurnRequesterIsOwner(item)
      ? true
      : item.requesterIsOwner === false || item.channelToolScope?.requesterIsOwner === false
        ? false
        : undefined;
    return resolveImBotExecutionActor({
      ...imBotPolicyInput(item, isOwner),
      sessionId: item.rowId,
      turnPolicy: effectiveTurnPolicy ?? item.turnPermissionPolicy,
    });
  }

  function chatTurnPermissionLimit(
    userId: string,
    item: QueuedSend,
    policy: TurnPermissionPolicy | undefined,
    session: MakerSession,
  ): Parameters<typeof beginTemporaryImPermission>[3] {
    if (!item.chatSettingsTarget || !isImChatSettingsChannel(channel)) return;
    const { botId, companionId, chatId } = item.chatSettingsTarget;
    const groupChannel = channel;
    const settingsBotId = imCompanionSettingsKey(botId, companionId);
    const isOwner = resolveTurnRequesterIsOwner(item.requesterIsOwner, item.channelToolScope);
    const readTarget = () => {
      const stored = readImChatSettings(groupChannel, settingsBotId, chatId);
      const configuredPermissionMode = stored?.permissionMode ?? undefined;
      const memberPermission = chatId !== IM_CHAT_DM_KEY
        ? (stored?.memberPermission === 'all' ? 'all' as const : 'default' as const)
        : undefined;
      const mode = resolveImBotTurnEffectivePermissionMode({
        ...imBotPolicyInput(item, isOwner),
        configuredPermissionMode,
        ...(memberPermission ? { memberPermission } : {}),
        basePermissionMode: session.stablePermissionModeState?.mode,
      }) ?? undefined;
      return { configuredPermissionMode, memberPermission, mode };
    };
    const snapshot = readTarget();
    if (!snapshot.configuredPermissionMode && !companionId && !item.guestCapped) return;
    return {
      mode: snapshot.mode,
      allowWiden: Boolean(snapshot.configuredPermissionMode),
      enforceTurnPolicy: Boolean(policy),
      isCurrent: () => {
        const current = im.getStatus();
        if (current.kind !== 'connected' || (adapter.getBotContextId?.() ?? current.appId) !== botId ||
            (companionBotIdFor(botId, userId) ?? null) !== companionId) return false;
        const live = readTarget();
        if (live.mode !== snapshot.mode || live.memberPermission !== snapshot.memberPermission) return false;
        if (!item.guestCapped || chatId === IM_CHAT_DM_KEY) return true;
        return deps.personalGuests?.isMemberAllowed
          ? deps.personalGuests.isMemberAllowed(botId, chatId, companionId)
          : imChatMembersAllowed(groupChannel, settingsBotId, chatId);
      },
    };
  }

  async function resolveEffectiveTurnPolicy(
    item: QueuedSend,
  ): Promise<{ policy: TurnPermissionPolicy | undefined; blockGuestMemory: boolean }> {
    if (!item.turnPermissionPolicy) {
      return { policy: undefined, blockGuestMemory: false };
    }
    const baseInput = imBotPolicyInput(item, false);
    const memberPermission = liveMemberPermission(item);
    const keepsPolicyIn = (taskPermissionMode: string) =>
      evaluateImBotTurn({ ...baseInput, taskPermissionMode }).attachTurnPolicy;
    const needsRowPeek = memberPermission === 'all'
      || baseInput.configuredPermissionMode !== undefined
      || !keepsPolicyIn('bypassPermissions');
    let baseMode: string | undefined;
    if (needsRowPeek) {
      try {
        baseMode = (await repo.peekSessionById(item.rowId))?.permissionMode;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`resolveEffectiveTurnPolicy peek failed (keep policy): ${msg}`);
        return { policy: item.turnPermissionPolicy, blockGuestMemory: false };
      }
    }
    const effectiveTaskMode = resolveImBotTurnEffectivePermissionMode({
      ...baseInput,
      basePermissionMode: baseMode,
    }) ?? baseMode;
    if (memberPermission === 'all') {
      const policy = resolveImBotTurnPermissionPolicy({
        ...baseInput,
        taskPermissionMode: effectiveTaskMode,
        origin: item.turnPermissionPolicy.origin,
        onInteractionStateChange: item.onInteractionStateChange ?? item.turnPermissionPolicy.onInteractionStateChange,
      });
      const blockGuestMemory = !policy && shouldBlockImBotGuestMemoryWithoutTurnPolicy({
        ...baseInput,
        taskPermissionMode: effectiveTaskMode,
      });
      return { policy, blockGuestMemory };
    }
    if (effectiveTaskMode && !keepsPolicyIn(effectiveTaskMode)) {
      log.info(
        `turn policy skipped by channel (mode=${effectiveTaskMode}) session=${item.rowId.slice(-8)}`,
      );
      return {
        policy: undefined,
        blockGuestMemory: shouldBlockImBotGuestMemoryWithoutTurnPolicy({
          ...baseInput,
          taskPermissionMode: effectiveTaskMode,
        }),
      };
    }
    return { policy: item.turnPermissionPolicy, blockGuestMemory: false };
  }

  async function dispatchQueuedSend(
    state: SessionState,
    userId: string,
    item: QueuedSend,
    onEnqueued?: () => void,
  ): Promise<
    { kind: 'accepted'; acceptedAt: number } | { kind: 'busy' | 'rejected'; reason: string }
  > {
    const { turn, groupParent } = item;
    if (groupParent && (groupParent.memberDispatch !== item || groupParent.disposalIntent
      || turn.stopRequested || !turn.resolveTerminal)) {
      if (turn.resolveTerminal) {
        turn.terminalKind = 'aborted';
        await completeTurnCallbackAfterAck(turn);
      }
      return { kind: 'rejected', reason: 'aborted' };
    }
    const attempt = dispatchQueuedAttempt(state, userId, item, onEnqueued);
    if (!groupParent) return attempt;
    try {
      return await attempt;
    } catch (err) {
      if (!state.queue.includes(turn)) settleTurnTerminal(turn);
      throw err;
    }
  }

  async function dispatchQueuedAttempt(
    state: SessionState,
    userId: string,
    item: QueuedSend,
    onEnqueued?: () => void,
  ): ReturnType<typeof dispatchQueuedSend> {
    userId = item.turn.userId;
    const rowId = item.rowId;
    item.turn.presenter.activity.startedAt = Date.now();
    if (item.notified && adapter.queuedEmoji) {
      replaceAckReaction(item.turn, adapter.processingEmoji);
    }
    item.turn.overloadRetryItem = item;
    state.queue.push(item.turn);
    onEnqueued?.();
    beginOutboundTurnFor(item.turn);
    log.info(
      `enqueued turn for session=${rowId.slice(-8)} queueDepth=${state.queue.length} pendingSends=${state.sendQueue.length}`,
    );
    let acceptedAt = 0;
    let turnChangeSetStarted = false;
    let failureSource = 'session.prepare';

    let releaseAgentSwitchLock = (): void => {};
    const switchBeforeDispatch = async (decision: {
      cause: ModelGroupSwitchCause;
      accountUnavailable: boolean;
      locationUnavailable?: boolean;
      providerGroupExhausted?: boolean;
      allowBotFallback: boolean;
      turnPolicyUnsupported?: true;
    }): Promise<
      | { status: 'switched' }
      | { status: 'not-switched' }
      | { status: 'rebuild-failed'; error: unknown }
    > => {
      if (!deps.tryModelGroupOverloadFallback || item.turn.stopRequested || state.disposalIntent
        || sessionStates.get(rowId) !== state) return { status: 'not-switched' };
      releaseAgentSwitchLock();
      releaseAgentSwitchLock = (): void => {};
      const hasImages =
        item.attachments.some((att) => att.kind === 'image') ||
        (Array.isArray(item.userMessage.content) &&
          item.userMessage.content.some((block) => block.type === 'image'));
      const retryClientId = item.prePersistedUserMessage?.sessionId === rowId
        ? item.prePersistedUserMessage.clientId : item.claim?.clientId;
      const suppression = { expectedSession: state.makerSession, anyForSession: true };
      expectedSessionCloses.set(rowId, suppression);
      let fallbackResult: ChannelModelGroupOverloadFallbackResult;
      try {
        fallbackResult = await deps.tryModelGroupOverloadFallback(rowId, {
          hasImages,
          ...(retryClientId ? { retryClientId } : {}),
          accountUnavailable: decision.accountUnavailable,
          ...(decision.locationUnavailable ? { locationUnavailable: true } : {}),
          providerGroupExhausted: decision.providerGroupExhausted,
          fallbackReason: decision.cause,
          ...(decision.turnPolicyUnsupported ? { turnPolicyUnsupported: true } : {}),
          allowBotFallback: decision.allowBotFallback,
          isCurrent: () =>
            sessionStates.get(rowId) === state && !item.turn.stopRequested && !state.disposalIntent,
        });
      } catch (fallbackErr) {
        if (isImAccountScopeClosedError(fallbackErr)) {
          return { status: 'rebuild-failed', error: fallbackErr };
        }
        log.warn(
          `[${channel}/turn] startup Smart Routing fallback failed`, { reason: normalizeSendError(fallbackErr).reason },
        );
        return { status: 'not-switched' };
      } finally {
        expectedSessionCloses.delete(rowId);
      }
      if (
        fallbackResult.outcome !== 'switched' ||
        sessionStates.get(rowId) !== state ||
        item.turn.stopRequested ||
        state.disposalIntent
      ) {
        return { status: 'not-switched' };
      }
      item.turn.overloadRetryCount += 1;
      item.turn.sameSourceOverloadRetryCount = 0;
      releaseTurnInteractionRoute(item.turn, 'overload_retry');
      item.turn.releaseHeadlessSetupTurn?.();
      item.turn.releaseHeadlessSetupTurn = null;
      updateStartupSourceSwitchNotice(item.turn, formatChannelSourceSwitchNotice(
        decision.turnPolicyUnsupported ? undefined : fallbackResult.sourceSwitch, decision.cause,
      ));
      const idx = state.queue.indexOf(item.turn);
      if (idx >= 0) state.queue.splice(idx, 1);
      try {
        await refreshSessionAfterPendingAgentSwitch(state, rowId, userId, { forceRefresh: true });
      } catch (rebuildErr) {
        if (describeUnusableRuntime(getMaker().getSession(rowId)) !== null) {
          state.runtimeClosedDuringRetry = true;
        }
        return { status: 'rebuild-failed', error: rebuildErr };
      }
      return { status: 'switched' };
    };
    const permissionWait = new AbortController();
    item.turn.permissionWait = permissionWait;
    try {
      if (item.turn.notificationReply) {
        await item.turn.revalidateNotificationReply?.();
        await resolveNotificationTarget(rowId, item.turn.scopeKey);
      }
      if (state.botLane && deps.companion?.prepareSend) {
        const dmModelSettings = item.chatSettingsTarget?.companionId
          && item.chatSettingsTarget.chatId === IM_CHAT_DM_KEY
          && isImChatSettingsChannel(channel)
          ? readLiveChatSettings(item) ?? null
          : null;
        let blocked: string | null;
        if (deps.acquirePendingAgentSwitch) {
          expectedSessionCloses.set(rowId, { expectedSession: state.makerSession });
          try {
            blocked = await withCompanionImDmRouteOverride(
              dmModelSettings,
              () => deps.companion!.prepareSend!(rowId, permissionWait.signal),
            );
          } finally {
            expectedSessionCloses.delete(rowId);
          }
          if (sessionStates.get(rowId) !== state) {
            throw createSessionUnavailableError(
              'SESSION_CLOSED', `session ${rowId} closed while preparing the bot send`,
            );
          }
        } else {
          blocked = await withCompanionImDmRouteOverride(
            dmModelSettings,
            () => deps.companion!.prepareSend!(rowId, permissionWait.signal),
          );
        }
        if (blocked) {
          const text = ui.agent.companionUnavailable?.(blocked) ?? ui.agent.runtimeError(blocked);
          if (!settleClaim(item, 'companion_unavailable', text)) return { kind: 'rejected', reason: 'SESSION_CLOSED' };
          item.queuedFor = undefined;
          if (item.turn.queueMode === 'internal') {
            const consumed = (await item.onEarlyReject?.('companion_unavailable', text)) ?? false;
            if (!consumed) {
              try {
                await sendTextClaimingOpener(userId, text, item.turn);
              } catch (err) {
                log.warn(`companion unavailable notice failed: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
          }
          await handleSendPreDispatchFailure(state, userId, {
            turn: item.turn,
            source: `${channel}-runner`,
            reason: 'companion_unavailable',
            context: buildSendContext(rowId),
            onEarlyReject: async () => true,
            claimSettled: true,
          });
          return { kind: 'rejected', reason: 'companion_unavailable' };
        }
      }
      if (deps.prepareUnhealthySession) {
        await deps.prepareUnhealthySession(rowId);
        if (sessionStates.get(rowId) !== state) {
          throw createSessionUnavailableError(
            'SESSION_CLOSED', `session ${rowId} closed while checking its context before send`,
          );
        }
      }
      if (deps.acquirePendingAgentSwitch) {
        const suppression = {
          expectedSession: state.makerSession,
        };
        expectedSessionCloses.set(rowId, suppression);
        try {
          releaseAgentSwitchLock = await deps.acquirePendingAgentSwitch(rowId, {
            channelOwned: !state.attached && !item.turn.notificationReply && !state.botLane,
            ...(item.attachments.some((att) => att.kind === 'image') ? { hasImages: true } : {}),
          });
        } finally {
          expectedSessionCloses.delete(rowId);
        }
        if (sessionStates.get(rowId) !== state) {
          throw createSessionUnavailableError(
            'SESSION_CLOSED', `session ${rowId} closed while refreshing deferred agent switch`,
          );
        }
        await refreshSessionAfterPendingAgentSwitch(
          state,
          rowId,
          userId,
          state.runtimeClosedDuringRetry ? { allowRebuildOnClosed: true } : undefined,
        );
      } else {
        await refreshSessionAfterPendingAgentSwitch(
          state,
          rowId,
          userId,
          state.runtimeClosedDuringRetry ? { allowRebuildOnClosed: true } : undefined,
        );
      }
      if (sessionStates.get(rowId) !== state) {
        throw createSessionUnavailableError(
          'SESSION_CLOSED', `session ${rowId} closed while preparing the runtime for send`,
        );
      }
      const followAuthRoute = item.turn.followAuthRoute;
      const authenticated = deps.acquirePendingAgentSwitch && deps.isChannelBoundSourceDisabled
        ? item.turn.authenticatedRoute : undefined;
      if (followAuthRoute || state.botLane || item.turn.deferAuthToModelGroup || authenticated) {
        const landed = await repo.peekSessionById(rowId);
        if (state.botLane && !landed) {
          throw new Error(`companion session ${rowId} missing before route authentication`);
        }
        const landedAuthRow = landed ? effectiveRuntimeAuthRow(landed) : undefined;
        const changedAuthRoute = authenticated && landedAuthRow
          && !sameImDefaultRoute({ ...routeOfRow(landedAuthRow), effort: null }, { ...authenticated, effort: null });
        if (
          landed && landedAuthRow &&
          (state.botLane ||
            item.turn.deferAuthToModelGroup || changedAuthRoute ||
            (followAuthRoute && !sameImDefaultRoute(routeOfRow(landed), followAuthRoute)))
        ) {
          const auth = await checkImRouteAuthDetailed(landedAuthRow, undefined, authCheckDeps());
          if (!auth.ok) {
            const attached = state.attached || !!state.botLane;
            const authStatus = { ...auth, agentKind: landed.agentKind as AgentKind, model: landed.model };
            const text = ui.agent.authMissing?.({ ...authStatus, attached }) ?? ui.agent.apiKeyMissing;
            if (!settleClaim(item, 'missing_auth', text)) return { kind: 'rejected', reason: 'SESSION_CLOSED' };
            item.queuedFor = undefined;
            if (item.turn.queueMode === 'internal') {
              const consumed = (await item.onEarlyReject?.('missing_auth', text)) ?? false;
              if (!consumed) await replyMissingAuth(userId, authStatus, item.turn.scopeKey, attached);
            }
            await handleSendPreDispatchFailure(state, userId, {
              turn: item.turn,
              source: `${channel}-runner`,
              reason: 'missing_auth',
              context: buildSendContext(rowId),
              onEarlyReject: async () => true,
              claimSettled: true,
            });
            return { kind: 'rejected', reason: 'missing_auth' };
          }
        }
      }

      await beginChunkedReply(item.turn);


      const pendingHandoff = item.prePersistedUserMessage?.clientId
        ? await agentHandoffPending.peek(rowId, item.prePersistedUserMessage.clientId)
        : await agentHandoffPending.peek(rowId);
      const withHandoff = pendingHandoff
        ? prependHandoffToUserMessage(
            item.userMessage as Parameters<typeof prependHandoffToUserMessage>[0],
            pendingHandoff,
          )
        : item.userMessage;
      const planReconcileNote = await (async () => {
        try {
          const rows = await enqueueDurableWrite(rowId, `plan-reconcile-read:${rowId}`, () =>
            listMessagesForAgentHandoff(rowId, 1000),
          );
          item.turn.presenter.seedPlanHistory(toPlanSourceMessages(rows));
          const summary = summarizeOpenPlan(rows);
          return summary ? buildPlanReconcileNote(summary) : null;
        } catch {
          return null;
        }
      })();
      const withPlanReconcile = planReconcileNote
        ? prependNoteToWireUserMessage(
            withHandoff as Parameters<typeof prependNoteToWireUserMessage>[0],
            planReconcileNote,
          )
        : withHandoff;
      const goalInactiveNote = await enqueueDurableWrite(rowId, `goal-inactive-read:${rowId}`, () =>
        peekGoalInactiveNote(rowId),
      ).catch(() => null);
      const outgoingMessage = goalInactiveNote
        ? prependNoteToWireUserMessage(
            withPlanReconcile as Parameters<typeof prependNoteToWireUserMessage>[0],
            goalInactiveNote,
          )
        : withPlanReconcile;

      const resolvedTurnPolicy = await resolveEffectiveTurnPolicy(item);
      const effectiveTurnPolicy = resolvedTurnPolicy.policy;


      if (item.turn.terminalKind === 'aborted') {
        const index = state.queue.indexOf(item.turn);
        if (index >= 0) state.queue.splice(index, 1);
        if (output.kind === 'chunked-text' && item.turn.chunkedReplyBegun) {
          try {
            await output.commitFinal({
              userId,
              text: ui.agent.stopDone(0),
              terminal: 'aborted',
              threadTs: item.turn.scopeKey,
            });
          } catch (err) {
            log.warn(`cancelled reply finalization failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        await completeTurnCallbackAfterAck(item.turn);
        settleTurnTerminal(item.turn);
        if (!finishDeferredDetachIfIdle(state)) armDispatchRetry(state, userId);
        return { kind: 'rejected', reason: 'aborted' };
      }

      let driftRecycled = false;
      try {
        driftRecycled = !!(deps.acquirePendingAgentSwitch
          && await getMaker().recyclePiRuntimeIfResourcesDrifted(state.makerSession));
      } catch (err) {
        driftRecycled = !!deps.acquirePendingAgentSwitch && state.makerSession.getStatus() !== 'active';
        log.warn('im send: resource-drift recycle failed',
          err instanceof Error ? err.message : String(err));
      }
      if (driftRecycled) {
        await refreshSessionAfterPendingAgentSwitch(state, state.makerSession.id, userId);
        log.info('im send: project resources drifted, recycled runtime before dispatch');
      }
      if (sharedSessionCarriesAccountIndex(state.makerSession.id)) {
        if (!deps.acquirePendingAgentSwitch) {
          throw new SharedMemoryScrubBlockedError();
        }
        const previousSession = state.makerSession;
        let indexRecycled = false;
        try {
          indexRecycled = (await getMaker().closeSessionIfCurrent(previousSession, 'runtime-refresh')) === 'closed';
        } catch (err) {
          indexRecycled = previousSession.getStatus() !== 'active';
          log.warn('im send: could not restart a shared conversation task without the account memory index',
            err instanceof Error ? err.message : String(err));
        }
        if (!indexRecycled) {
          throw new SharedMemoryScrubBlockedError();
        }
        await refreshSessionAfterPendingAgentSwitch(state, previousSession.id, userId);
        if (state.makerSession === previousSession) {
          throw new SharedMemoryScrubBlockedError();
        }
        log.info('im send: restarted task without the account memory index before dispatch');
      }
      const turnTerminalNow = (): 'done' | 'aborted' | 'error' => item.turn.terminalKind;
      if (turnTerminalNow() === 'aborted') {
        const index = state.queue.indexOf(item.turn);
        if (index >= 0) state.queue.splice(index, 1);
        if (output.kind === 'chunked-text' && item.turn.chunkedReplyBegun) {
          try {
            await output.commitFinal({
              userId,
              text: ui.agent.stopDone(0),
              terminal: 'aborted',
              threadTs: item.turn.scopeKey,
            });
          } catch (err) {
            log.warn(`cancelled reply finalization failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        await completeTurnCallbackAfterAck(item.turn);
        settleTurnTerminal(item.turn);
        if (!finishDeferredDetachIfIdle(state)) armDispatchRetry(state, userId);
        return { kind: 'rejected', reason: 'aborted' };
      }

      const autoReviewSend = buildImAutoReviewSendOptions(
        rowId,
        state.makerSession,
        item,
        runtime.readAutoReviewHistory,
      );
      startTypingFor(item.turn);
      failureSource = 'session.send';
      const { sendResult, outcome } = await sendWithDirectTurn(item, state.makerSession, outgoingMessage as UserMessage, {
        planMode: false,
        waitForDispatch: item.groupParent ? signal => waitForMemberAdmission(item, state.makerSession, signal) : undefined,
        origin: sendOriginForTurn(state, item, userId, item.turn.scopeKey, item.turn.notificationReply, effectiveTurnPolicy),
        executionActor: resolveImTurnExecutionActor(item, effectiveTurnPolicy),
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: { kind: 'im', channel, taskId: item.turn.userMessageId ?? undefined },
          rawChannelText: item.text,
          ...(item.autoReviewReferences ? { autoReviewReferences: item.autoReviewReferences } : {}),
        },
        ...autoReviewSend.sendOptions,
        ...(effectiveTurnPolicy ? { turnPermissionPolicy: effectiveTurnPolicy } : {}),
        afterTurnReserved: async () => {
          const limit = chatTurnPermissionLimit(userId, item, effectiveTurnPolicy, state.makerSession);
          if (!effectiveTurnPolicy && !limit) return;
          await beginTemporaryImPermission(state.makerSession, cleanup => {
            item.turn.hostTurnLeaseRelease = cleanup;
          }, err => {
            log.warn(`temporary IM permission cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
          }, limit);
        },
        beforeProviderStart: async () => {
          const noticeSession = state.makerSession;
          bindTurnNotices(noticeSession, rowId, userId, item.turn);
          if (effectiveTurnPolicy) {
            item.turn.hostTurnLeaseRelease ??= state.makerSession.acquireTurnLease();
          }
          if (resolvedTurnPolicy.blockGuestMemory) {
            item.turn.guestMemoryGuardRelease = blockSharedGuestMemoryForTurn(state.makerSession);
          }
          if (item.groupHistoryAccess) {
            item.turn.groupHistoryAccessRelease = beginGroupHistoryAccess({
              sessionId: rowId,
              sessionInstanceId: state.makerSession.instanceId,
              scope: item.groupHistoryAccess,
            });
          }
          if (item.channelToolScope?.channel === 'imessage' && adapter.steerWhileBusy) {
            item.turn.imInputGeneration = state.makerSession.getTurnGeneration();
          }
          if (item.channelToolScope) {
            delete item.channelToolScope.inputClientId;
            item.turn.channelToolScopeRelease = beginChannelToolScope({
              sessionId: rowId,
              sessionInstanceId: state.makerSession.instanceId,
              scope: item.channelToolScope,
            });
          }
          const questionPresentation = item.turn.questionRespondentId ? {
            questionTimeoutMs: IM_QUESTION_TIMEOUT_MS,
            presentQuestion: async (question: Extract<InteractionRequest, { kind: 'ask_user_question' }>, controls: QuestionControls) => {
              const respondent = item.turn.questionRespondentId;
              if (!respondent) throw new Error('IM_QUESTION_RESPONDENT_MISSING');
              const parent = item.groupParent;
              const current = () => sessionStates.get(rowId)?.makerSession === noticeSession
                && (!parent || (!parent.disposalIntent && sessionStates.get(parent.makerSession.id) === parent));
              if (question.delivery !== 'async') {
                await finalizeActiveStream(rowId);
              } else if (parent && current()) {
                const questions = parent.memberQuestions ??= new Map();
                questions.set(controls, noticeSession);
                const release = () => questions.delete(controls);
                void controls.settled.then(release, release);
              }
              await presentImQuestion({ output, lane: userId, respondent,
                scope: item.turn.scopeKey, replyToMessageId: item.turn.groupTrigger, request: question, controls, current,
                warn: () => log.warn('IM question update failed'),
              });
            },
          } : {};
          const liveRequesterIsOwner = resolveLiveTurnRequesterIsOwner(item);
          const shouldHardDenyDestructive = () =>
            shouldHardDenyChannelDestructive(
              adaptImBotToExecutionSubject(imBotPolicyInput(item, resolveLiveTurnRequesterIsOwner(item))),
            );
          const interactionStateChange =
            item.onInteractionStateChange ?? effectiveTurnPolicy?.onInteractionStateChange;
          item.turn.interactionRouteLease =
            effectiveTurnPolicy?.confirmationSurface === 'desktop'
              ? beginInteractionRoute(state.makerSession, {
                  route: {
                    sessionId: rowId,
                    turnId: item.turn.turnId,
                    ...questionPresentation,
                    origin: effectiveTurnPolicy.origin,
                    interactionSurface: 'desktop',
                    requesterAuthority: liveRequesterIsOwner ? 'owner' : 'unknown',
                    ...(effectiveTurnPolicy.confirmationTimeoutMs
                      ? {
                          timeoutMs: effectiveTurnPolicy.confirmationTimeoutMs,
                        }
                      : {}),
                    ...(interactionStateChange
                      ? {
                          onStateChange: interactionStateChange,
                        }
                      : {}),
                  },
                })
              : beginInteractionRoute(state.makerSession, {
                  route: {
                    sessionId: rowId,
                    turnId: item.turn.turnId,
                    ...questionPresentation,
                    origin: effectiveTurnPolicy?.origin ?? { kind: 'im', channel },
                    interactionSurface: 'channel-card',
                    sourceDescription: item.turn.sourceDescription,
                    requesterAuthority: liveRequesterIsOwner ? 'owner' : 'unknown',
                    ...(effectiveTurnPolicy?.confirmationTimeoutMs
                      ? { timeoutMs: effectiveTurnPolicy.confirmationTimeoutMs }
                      : {}),
                    ...(interactionStateChange
                      ? { onStateChange: interactionStateChange }
                      : {}),
                  },
                  handle: handleInteractionFor(
                    rowId,
                    userId,
                    item.turn.scopeKey,
                    effectiveTurnPolicy?.confirmationTimeoutMs,
                    shouldHardDenyDestructive,
                  ),
                  permissionGuard: (request) => {
                    if (!shouldHardDenyDestructive()) return null;
                    const guard = checkChannelDestructiveToolCall(
                      request.toolName,
                      request.input,
                      request.metadata,
                    );
                    return guard.destructive
                      ? {
                          kind: 'permission',
                          behavior: 'deny',
                          reason: `[destructiveGuard] ${guard.reason}`,
                        }
                      : null;
                  },
                  onCancel: (requestId, decision) =>
                    adapter.cancelTextInteraction?.(userId, requestId, decision) === true
                    || dropInteractionCard(
                      requestId,
                      'reason' in decision
                        ? decision.reason ?? 'interaction_route_released'
                        : 'interaction_route_released',
                    ),
                });
          checkExecutionActive(rowId);
          await item.beforeProviderStart?.();
          if (item.queueMode === 'external' && channel === 'wechat') item.externalAcceptedAt ??= Date.now();
        },
        onDispatching: () => {
          if (item.claim) item.checkNew?.();
          if (item.claim?.phase !== 'dispatched' && !transitionClaim(item, 'dispatched')) throw new Error('SESSION_CLOSED');
          acceptedAt = Date.now();
        },
        onAccepted: async () => {
          if (!markAttachedImTurnHeadlessDispatched(item.turn, rowId, item.turn.reusesExistingSession === true)) return;
          noteSilentStopUserSend(rowId);
          startSessionRuntimeFallbackTurn?.(rowId);
          const persisted = await persistAcceptedInput(item);
          if (item.claim?.phase === 'settled') return;
          if (persisted) {
            getModelGroupStartBridge()?.dispatched(rowId, persisted.clientId);
            item.prePersistedUserMessage = { sessionId: rowId, clientId: persisted.clientId };
            if (item.queueMode === 'external') item.externalAcceptedAt ??= Date.now();
            if (item.channelToolScope) item.channelToolScope.inputClientId = persisted.clientId;
            await beginTurnChangeSetAtDispatch(state.makerSession, persisted.clientId);
            turnChangeSetStarted = true;
          } else {
            sessionsWithUnpersistedInput.add(rowId);
            liveUnpersistedMakerSessions.add(state.makerSession);
          }
        },
      });
      if (sendResult.accepted) {
        flushPreWireSourceSwitchNotice(state, item);
        autoReviewSend.markSeededIfAccepted?.();
        if ((item.channelToolScope?.chatKind ?? 'group') === 'direct' && resolveTurnRequesterIsOwner(item.requesterIsOwner, item.channelToolScope)) {
          try { getAgentIslandService()?.noteAcceptedUserInput(rowId); } catch (err) { log.warn(`restored question reminder update failed: ${err instanceof Error ? err.message : String(err)}`); }
        }
      }
      if (pendingHandoff && sendResult.accepted) {
        agentHandoffPending.consume(rowId);
      }
      const tryStartupFallback = async (
        startupErrData: unknown,
        startupReason?: string | null,
      ): Promise<
        | { status: 'switched' }
        | { status: 'not-switched' }
        | { status: 'rebuild-failed'; error: unknown }
      > => {
        if (
          !deps.tryModelGroupOverloadFallback ||
          item.turn.stopRequested ||
          state.disposalIntent ||
          !isChannelFallbackCandidateError(startupErrData, startupReason)
        ) {
          return { status: 'not-switched' };
        }
        const [modelGroupAutoSwitch, botFallback] = await Promise.all([
          deps.canUseModelGroupOverloadFallback
            ? deps.canUseModelGroupOverloadFallback(rowId).catch(() => false)
            : Promise.resolve(false),
          deps.canUseBotRuntimeFallback
            ? deps.canUseBotRuntimeFallback(rowId).catch(() => false)
            : Promise.resolve(false),
        ]);
        const decision = decideChannelFallbackRecovery({
          errorData: startupErrData,
          errorReason: startupReason,
          sameSourceAttempt: item.turn.sameSourceOverloadRetryCount,
          totalAttempt: item.turn.overloadRetryCount,
          hasOutput: false,
          hadInTurnOverloadRetry: false,
          canSwitchAccount: false,
          modelGroupAutoSwitch,
          botFallback,
          fromStartupFailure: true,
        });
        if (decision.action !== 'switch-model-group') return { status: 'not-switched' };
        if (!item.turn.preWireSourceSwitchNotice) {
          showRecoveryNotice(item.turn, formatChannelRecoveryNotice(decision, startupErrData));
        }
        return switchBeforeDispatch(decision);
      };
      if (!outcome.dispatched) {
        if (turnChangeSetStarted) clearPendingTurnChangeSets(rowId);
        const rejected = !sendResult.accepted ? sendResult : null;
        const startupErrorData = {
          reason: outcome.reason,
          message: typeof rejected?.diagnostic === 'string' ? rejected.diagnostic : outcome.reason,
          ...(rejected?.upstreamStatus !== undefined ? { errorStatus: rejected.upstreamStatus } : {}),
        };
        const startupSwitch = await tryStartupFallback(startupErrorData, outcome.reason);
        if (startupSwitch.status === 'switched') {
          return await dispatchQueuedSend(state, userId, item);
        }
        if (startupSwitch.status === 'rebuild-failed') {
          failureSource = 'session.prepare';
          throw startupSwitch.error;
        }
        if (item.claim && !acceptedAt) item.checkNew?.();
        item.queuedFor = undefined;
        const startupEngine = state.providerId === undefined && state.makerSession.agentKind === 'acp'
          ? await readLocalSignInEngineAsync(state)
          : readLocalSignInEngineForSession(state);
        const localizedStartupError = subscriptionAccountErrorNotice(startupErrorData, startupEngine);
        const rejectedBeforeDispatch = outcome.reason === 'provider-rejected-before-dispatch';
        const category = rejectedBeforeDispatch
          ? remoteAgentFailureLogReason(startupErrorData)
            ?? (isQuotaExhaustionFailure(startupErrorData) ? 'provider_quota_limit' : outcome.reason)
          : outcome.reason;
        await handleSendPreDispatchFailure(state, userId, {
          turn: item.turn,
          source: outcome.source,
          reason: outcome.reason,
          category: rejected?.diagnostic === 'acp-image-prompt-too-large' ? rejected.diagnostic : category,
          context: outcome.context,
          rawError: startupErrorData,
          recordFailure: rejectedBeforeDispatch && !item.protectedContent && !item.turn.stopRequested && !state.disposalIntent
            && rejected?.diagnostic !== 'shared-turn-stopped' && rejected?.diagnostic !== 'shared-turn-busy',
          ...(rejected?.diagnostic === 'acp-image-prompt-too-large' ? { diagnostic: rejected.diagnostic } : {}),
          ...(localizedStartupError ? { localizedError: localizedStartupError } : {}),
          onEarlyReject: item.onEarlyReject,
        });
        return { kind: 'rejected', reason: outcome.reason };
      }
      await commitAcceptedRoute(item);
      return { kind: 'accepted', acceptedAt: acceptedAt || Date.now() };
    } catch (initialErr) {
      if (turnChangeSetStarted) clearPendingTurnChangeSets(rowId);
      let catchErr: unknown = initialErr;
      let catchSource = failureSource;
      while (true) {
        if (item.claim?.phase === 'settled') {
          const index = state.queue.indexOf(item.turn);
          if (index >= 0) state.queue.splice(index, 1);
          item.turn.done = true;
          clearActivityTicker(item.turn);
          return { kind: 'rejected', reason: 'SESSION_CLOSED' };
        }
        if (isImAccountScopeClosedError(catchErr)) {
          const index = state.queue.indexOf(item.turn);
          if (index >= 0) state.queue.splice(index, 1);
          item.turn.done = true;
          clearActivityTicker(item.turn);
          endOutboundTurnFor(item.turn);
          throw catchErr;
        }
        if ((state.disposalIntent || item.turn.stopRequested) && item.turn.terminalKind === 'aborted') {
          if (catchErr instanceof SessionCreationCleanupPendingError) {
            log.warn('session cleanup pending after cancelled dispatch', {
              source: 'session-cleanup',
              sessionId: hashLogSessionId(rowId),
              reason: 'SESSION_CLEANUP_PENDING',
              error: sanitizeSendOutcomeError(catchErr),
            });
          }
          const index = state.queue.indexOf(item.turn);
          if (index >= 0) state.queue.splice(index, 1);
          item.turn.done = true;
          clearActivityTicker(item.turn);
          await completeTurnCallbackAfterAck(item.turn);
          settleTurnTerminal(item.turn);
          if (!finishDeferredDetachIfIdle(state)) armDispatchRetry(state, userId);
          return { kind: 'rejected', reason: 'aborted' };
        }
        const turnPolicyFailureReason = classifyTurnPermissionPolicySendFailure(catchErr, item, state);
        if (turnPolicyFailureReason) {
          const unsupportedEngine = turnPolicyFailureReason.startsWith('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:');
          if (unsupportedEngine && !item.turn.hadOutput && !item.turn.stopRequested && !state.disposalIntent
            && item.turn.overloadRetryCount < CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS
            && await deps.canUseModelGroupOverloadFallback?.(rowId).catch(() => false)) {
            const policySwitch = await switchBeforeDispatch({
              cause: 'unavailable', accountUnavailable: false, allowBotFallback: false, turnPolicyUnsupported: true,
            });
            if (policySwitch.status === 'switched') {
              return await dispatchQueuedSend(state, userId, item);
            }
            if (policySwitch.status === 'rebuild-failed') {
              catchErr = policySwitch.error;
              catchSource = 'session.prepare';
              continue;
            }
          }
          await handleSendPreDispatchFailure(state, userId, {
            turn: item.turn,
            source: `${channel}-runner`,
            reason: turnPolicyFailureReason,
            recordFailure: unsupportedEngine && item.turn.queueMode === 'internal'
              && !item.protectedContent && !item.turn.stopRequested && !state.disposalIntent,
            context: buildSendContext(rowId),
            onEarlyReject: item.onEarlyReject,
          });
          return { kind: 'rejected', reason: turnPolicyFailureReason };
        }
        const normalized = normalizeSendError(catchErr, catchSource);
        if (catchErr instanceof ImExecutionPaused || catchErr instanceof DeferredImQueueClaim || normalized.reason === 'SESSION_RUNNING') {
          const reason = catchErr instanceof ImExecutionPaused ? 'execution_paused'
            : catchErr instanceof DeferredImQueueClaim ? 'maintenance_claim_expired' : 'session_running_race';
          releaseTurnInteractionRoute(item.turn, reason);
          if (catchErr instanceof ImExecutionPaused) {
            clearActivityTicker(item.turn);
            item.turn.releaseHeadlessSetupTurn?.();
            item.turn.releaseHeadlessSetupTurn = null;
            endOutboundTurnFor(item.turn);
          }
          const i = state.queue.indexOf(item.turn);
          if (i >= 0) state.queue.splice(i, 1);
          if (state.detachDrainPromise) {
            settleClaim(item, 'session_detaching', ui.agent.sendInternalError('session_detaching'));
            await completeTurnCallbackAfterAck(item.turn);
            if (
              item.turn.queueMode === 'internal' &&
              output.kind === 'chunked-text' &&
              item.turn.chunkedReplyBegun
            ) {
              try {
                await output.commitFinal({
                  userId,
                  text: ui.agent.sendInternalError('session_detaching'),
                  terminal: 'error',
                  threadTs: item.turn.scopeKey,
                  errorCode: 'session_detaching',
                });
              } catch {
              }
            }
            finishDeferredDetachIfIdle(state);
            if (item.externalAcceptedAt !== undefined) return { kind: 'rejected', reason: 'aborted' };
            return { kind: 'busy', reason: 'session_detaching' };
          }
          if (item.queueMode === 'external' && item.externalAcceptedAt === undefined) {
            await completeTurnCallbackAfterAck(item.turn);
            return { kind: 'busy', reason: 'session_running' };
          }
          if (runtime.claimQueuedInput) {
            item.queuedFor ??= { session: state.makerSession, account: captureImAccountGeneration() };
          }
          claimedInputs.delete(item);
          state.sendQueue.unshift(item);
          log.info(
            `${reason} for session=${rowId.slice(-8)} — requeued at head (pendingSends=${state.sendQueue.length})`,
          );
          if (item.queueMode === 'internal') await notifyQueuedPosition(userId, item, 1);
          armDispatchRetry(state, userId);
          return { kind: 'busy', reason: 'queued_internally' };
        }
        const canRecoverSendException =
          !item.turn.stopRequested &&
          !state.disposalIntent &&
          (
            (catchSource === 'session.send' && isChannelFallbackCandidateError(catchErr)) ||
            (catchSource === 'session.prepare' && isPreDispatchFallbackCandidateError(catchErr))
          );
        if (canRecoverSendException) {
          const [modelGroupAutoSwitch, botFallback, canSwitchAccount] = await Promise.all([
            deps.canUseModelGroupOverloadFallback
              ? deps.canUseModelGroupOverloadFallback(rowId).catch(() => false)
              : Promise.resolve(false),
            deps.canUseBotRuntimeFallback
              ? deps.canUseBotRuntimeFallback(rowId).catch(() => false)
              : Promise.resolve(false),
            catchSource === 'session.prepare' &&
              item.turn.overloadRetryCount === 0 &&
              deps.canSwitchAccount &&
              deps.prepareUnhealthySession &&
              isPreDispatchAccountSwitchError(catchErr)
              ? deps.canSwitchAccount(rowId).catch(() => false)
              : Promise.resolve(false),
          ]);
          if (
            catchSource === 'session.prepare' &&
            !modelGroupAutoSwitch &&
            canSwitchAccount &&
            deps.prepareUnhealthySession &&
            item.turn.overloadRetryCount === 0
          ) {
            releaseAgentSwitchLock();
            releaseAgentSwitchLock = (): void => {};
            let accountSwitched = false;
            try {
              accountSwitched = Boolean(await deps.prepareUnhealthySession(rowId));
            } catch (accountErr) {
              if (isImAccountScopeClosedError(accountErr)) {
                catchErr = accountErr;
                catchSource = 'session.prepare';
                continue;
              }
              log.warn(
                `[${channel}/turn] warm preparation subscription account failover failed`, { reason: normalizeSendError(accountErr).reason },
              );
            }
            if (
              accountSwitched &&
              sessionStates.get(rowId) === state &&
              !item.turn.stopRequested &&
              !state.disposalIntent
            ) {
              item.turn.overloadRetryCount += 1;
              item.turn.sameSourceOverloadRetryCount = 0;
              releaseTurnInteractionRoute(item.turn, 'overload_retry');
              item.turn.releaseHeadlessSetupTurn?.();
              item.turn.releaseHeadlessSetupTurn = null;
              const idx = state.queue.indexOf(item.turn);
              if (idx >= 0) state.queue.splice(idx, 1);
              try {
                await refreshSessionAfterPendingAgentSwitch(state, rowId, userId, { forceRefresh: true });
              } catch (rebuildErr) {
                if (describeUnusableRuntime(getMaker().getSession(rowId)) !== null) {
                  state.runtimeClosedDuringRetry = true;
                }
                catchErr = rebuildErr;
                catchSource = 'session.prepare';
                continue;
              }
              return await dispatchQueuedSend(state, userId, item);
            }
          }
          const decision = deps.tryModelGroupOverloadFallback
            ? decideChannelFallbackRecovery({
                errorData: catchErr,
                sameSourceAttempt: item.turn.sameSourceOverloadRetryCount,
                totalAttempt: item.turn.overloadRetryCount,
                hasOutput: false,
                hadInTurnOverloadRetry: false,
                canSwitchAccount: false,
                modelGroupAutoSwitch,
                botFallback,
                fromStartupFailure: true,
              })
            : { action: 'stop' as const };
          if (decision.action === 'switch-model-group' && deps.tryModelGroupOverloadFallback) {
            if (!item.turn.preWireSourceSwitchNotice) {
              showRecoveryNotice(item.turn, formatChannelRecoveryNotice(decision, catchErr));
            }
            const fallbackSwitch = await switchBeforeDispatch(decision);
            if (fallbackSwitch.status === 'switched') {
              return await dispatchQueuedSend(state, userId, item);
            }
            if (fallbackSwitch.status === 'rebuild-failed') {
              catchErr = fallbackSwitch.error;
              catchSource = 'session.prepare';
              continue;
            }
          }
        }
        const rejectionEngine = state.providerId === undefined && state.makerSession.agentKind === 'acp'
          ? await readLocalSignInEngineAsync(state)
          : readLocalSignInEngineForSession(state);
        const rejection = formatPreDispatchRejection(catchErr, normalized, rejectionEngine);
        await handleSendPreDispatchFailure(state, userId, {
          turn: item.turn,
          source: normalized.source,
          reason: rejection.reason,
          context: buildSendContext(rowId),
          error: normalized.error,
          rawError: catchErr,
          recordFailure: !item.protectedContent && !item.turn.stopRequested && !state.disposalIntent
            && rejection.reason !== 'TURN_DISPATCH_UNCONFIRMED' && !sessionUnavailable(rejection.reason),
          ...(rejection.localizedError ? { localizedError: rejection.localizedError } : {}),
          onEarlyReject: item.onEarlyReject,
        });
        return { kind: 'rejected', reason: rejection.reason };
      }
    } finally {
      if (item.turn.permissionWait === permissionWait) item.turn.permissionWait = undefined;
      releaseAgentSwitchLock();
      if (claimedInputs.has(item) && item.turn.terminalKind === 'aborted') settleClaim(item, 'aborted', ui.agent.stopDone(0));
    }
  }

  function classifyTurnPermissionPolicySendFailure(
    error: unknown,
    item: QueuedSend,
    state: SessionState,
  ): string | null {
    if (!(error instanceof TurnPermissionPolicyUnsupportedError) || !item.turnPermissionPolicy) {
      return null;
    }
    const capability = state.makerSession.capabilities.turnPermissionPolicy;
    if (capability?.supported?.supported === false) {
      return `${error.code}:agent:${error.permissionMode}`;
    }
    const modeConflict = capability?.supported?.supported === true
      || capability?.unsupportedPermissionModes?.includes(error.permissionMode)
      || error.permissionMode === 'bypassPermissions'
      || (error.agentKind === 'claude-code' && error.permissionMode === 'acceptEdits');
    const failureKind = modeConflict ? 'mode' : 'agent';
    return `${error.code}:${failureKind}:${error.permissionMode}`;
  }

  async function beginChunkedReply(turn: TurnState): Promise<void> {
    if (
      turn.chunkedReplyBegun ||
      turn.queueMode !== 'internal' ||
      output.kind !== 'chunked-text' ||
      !output.beginReply
    ) {
      return;
    }
    turn.chunkedReplyBegun = true;
    try {
      await output.beginReply(turn.userId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`chunked-text beginReply failed (active-send fallback): ${msg}`);
    }
  }

  function effectiveRuntimeAuthRow(row: ImSessionRow): ImSessionRow {
    if (row.agentKind === 'acp') return row;
    const profile = getSessionRuntimeStartOverride(row.id, row.agentKind, row.agentDeviceId);
    return { ...row, model: profile.model ?? row.model,
      providerId: profile.providerId === undefined ? row.providerId : profile.providerId };
  }

  async function refreshSessionAfterPendingAgentSwitch(
    state: SessionState,
    sessionId: string,
    userId: string,
    options?: { forceRefresh?: boolean; forceRebuildSession?: MakerSession; allowRebuildOnClosed?: boolean },
  ): Promise<void> {
    const preparation = prepareSessionRuntime(state, sessionId, userId, options);
    runtimePreparations.set(sessionId, preparation);
    try {
      await preparation;
    } finally {
      if (runtimePreparations.get(sessionId) === preparation) runtimePreparations.delete(sessionId);
    }
  }

  async function prepareSessionRuntime(
    state: SessionState,
    sessionId: string,
    userId: string,
    options?: { forceRefresh?: boolean; forceRebuildSession?: MakerSession; allowRebuildOnClosed?: boolean },
  ): Promise<void> {
    const maker = getMaker();
    const liveBeforeCheck = maker.getSession(sessionId);
    const shouldForceClose =
      Boolean(options?.forceRebuildSession) &&
      liveBeforeCheck === options?.forceRebuildSession &&
      describeUnusableRuntime(liveBeforeCheck) === null;
    const needsRebuildWithoutSwitch =
      shouldForceClose ||
      (options?.allowRebuildOnClosed === true && describeUnusableRuntime(liveBeforeCheck) !== null);
    if (!deps.acquirePendingAgentSwitch && !options?.forceRefresh && !needsRebuildWithoutSwitch) return;
    const previous = state.makerSession;
    const [row] = await getDbClient()
      .drizzle.select()
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId))
      .limit(1);
    if (!row || row.status === 'archived' || row.status === 'deleted') {
      forgetClosedSession(
        sessionId,
        `session became ${row?.status ?? 'missing'} during route refresh`,
      );
      throw createSessionUnavailableError('SESSION_CLOSED', `session ${sessionId} is not active after deferred agent switch`);
    }
    const rowAgentKind = toCoreEngineKind(row.agentKind);
    const rowStartOverride = rowAgentKind === 'acp'
      ? {}
      : getSessionRuntimeStartOverride(sessionId, rowAgentKind, row.agentDeviceId);
    state.providerId = rowStartOverride.providerId === undefined ? row.providerId ?? null : rowStartOverride.providerId;
    let current = maker.getSession(sessionId);
    if (current && options?.forceRebuildSession === current && describeUnusableRuntime(current) === null) {
      rebuildingRuntimeCloses.add(current);
      if (typeof maker.closeSessionIfCurrent === 'function') {
        await maker.closeSessionIfCurrent(current, 'runtime-refresh');
      } else {
        await maker.closeSession(sessionId, 'runtime-refresh');
      }
      current = maker.getSession(sessionId);
    }
    const unusable = describeUnusableRuntime(current);
    if (unusable) {
      log.info(`rebuilding ${unusable} runtime before send session=${sessionId.slice(-8)}`);
    }
    if (!current || unusable) {
      if (!row.workingDir) {
        throw createSessionUnavailableError('SESSION_CLOSED', `session ${sessionId} missing after deferred agent switch`);
      }
      const agentKind = rowAgentKind;
      const startOverride = rowStartOverride;
      if (agentKind !== 'acp') {
        const nextProviderId = startOverride.providerId === undefined ? row.providerId ?? null : startOverride.providerId;
        if (options?.forceRefresh) {
          setSessionProvider(sessionId, nextProviderId);
        } else {
          hydrateSessionProvider(sessionId, nextProviderId);
        }
        setSessionEffort(sessionId, startOverride.model ? startOverride.effort : row.effort);
        setSessionFastMode(sessionId, startOverride.fastMode ?? row.fastMode ?? false);
      }
      rebuildingRuntimeCloses.add(current ?? previous);
      current = await runtime.createSession({
        id: sessionId,
        agentKind,
        workingDir: row.workingDir,
        model: row.model,
        ...(row.effort ? { effort: row.effort } : {}),
        permissionMode: row.permissionMode,
        fastMode: row.fastMode,
        providerId: row.providerId,
        agentDeviceId: row.agentDeviceId ?? undefined,
        remoteHostId: row.remoteHostId ?? undefined,
        resumeSessionId: row.sdkSessionId ?? undefined,
        ...startOverride,
        vendorOptions: ownsChannelOutput(state)
          ? adapter.buildVendorOptions(userId, state.scopeKey)
          : undefined,
      });
      const [latest] = await getDbClient().drizzle.select().from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId)).limit(1);
      if (!latest || latest.status === 'archived' || latest.status === 'deleted') {
        try {
          await retirePreparedRuntime(maker, current);
        } finally {
          if (sessionStates.get(sessionId) === state) {
            forgetClosedSession(sessionId, 'session closed while rebuilding its runtime');
          }
        }
        throw createSessionUnavailableError('SESSION_CLOSED', `session ${sessionId} closed while rebuilding its runtime`);
      }
    }
    if (sessionStates.get(sessionId) !== state) {
      if (state.disposalIntent === 'runtime' && sessionStates.get(sessionId)?.makerSession !== current) {
        await retirePreparedRuntime(maker, current);
      }
      throw createSessionUnavailableError('SESSION_CLOSED', `session ${sessionId} detached while preparing its runtime`);
    }
    if (current === previous) return;

    const account = captureImAccountGeneration();
    const reason = observedCloses.get(previous);
    if (runtime.claimQueuedInput && latestClosedSessions.get(sessionId)?.deref() === previous && account !== null && subscribedMaker === maker && maker.getSession(sessionId) === current &&
        (reason === 'agent-switch' || reason === 'runtime-refresh') && maker.getSessionCloseReason(previous) === reason) {
      runtimeReplacements.set(previous, { next: current, account, reason });
    }
    rebindSessionOutput(state, current, userId);
    wireSessionToIpcExternal(current);
  }

  async function retirePreparedRuntime(maker: MakerInstance, session: MakerSession): Promise<void> {
    try {
      await maker.closeSessionIfCurrent(session);
    } catch (cause) {
      throw cause instanceof SessionCreationCleanupPendingError
        ? cause : new SessionCreationCleanupPendingError({ cause });
    }
  }

  function sendOriginForTurn(
    state: SessionState,
    item: QueuedSend,
    userId: string,
    scopeKey: string | undefined,
    notificationReply: boolean | undefined,
    policy?: TurnPermissionPolicy,
  ): { kind: 'user'; surface: 'im' } {
    const turnRequesterIsOwner = resolveTurnRequesterIsOwner(
      item.requesterIsOwner,
      item.channelToolScope,
    );
    if (channel === 'telegram' && ownsChannelOutput(state) && !notificationReply) {
      return telegramOriginForTurn(state, userId, scopeKey, turnRequesterIsOwner, policy, (item.channelToolScope?.chatKind ?? 'group') !== 'direct') as { kind: 'user'; surface: 'im' };
    }
    if (!turnRequesterIsOwner) {
      const parent = item.groupParent;
      const owner = parent && item.channelToolScope?.channel === 'feishu'
        ? parent.memberAnswers ??= Object.assign(new GuestQuestionOwner(
          () => advanceMemberAnswers(parent), () => runtime.isExecutionPaused(parent.makerSession.id),
        ), {
          parentId: parent.makerSession.id, botId: item.channelToolScope.botId, userId: parent.userId,
          account: captureImAccountGeneration(),
        }) : undefined;
      return guestImQuestionOrigin(policy ? { session: state.makerSession, policy } : undefined, owner, item.independentMember) as { kind: 'user'; surface: 'im' };
    }
    const origin = { kind: 'user', surface: 'im' } as const;
    return (item.channelToolScope?.chatKind ?? 'group') === 'direct' ? ownerDirectImOrigin(origin) : origin;
  }

  function telegramOriginForTurn(state: SessionState, userId: string, scopeKey: string | undefined, requesterIsOwner: boolean, policy?: TurnPermissionPolicy, group = false) {
    const session = state.makerSession;
    const account = captureImAccountGeneration();
    const connected = im.getStatus?.();
    return telegramQuestionOrigin((answerSession) => {
      const status = im.getStatus();
      if (account === null || !isImAccountGenerationCurrent(account) ||
          answerSession !== session || state.makerSession !== session || sessionStates.get(session.id) !== state ||
          !ownsChannelOutput(state) || state.userId !== userId || state.scopeKey !== scopeKey ||
          connected?.kind !== 'connected' || status.kind !== 'connected' || status.appId !== connected.appId) return;
      state.replyRequesterIsOwner = requesterIsOwner;
      state.relayedTurn = true;
      updateReplyMediaScope(state);
    }, policy ? { session, policy } : undefined, { guest: !requesterIsOwner, group });
  }

  function ownsChannelOutput(state: SessionState): boolean {
    return !state.preserveSessionConfig || state.botLane === 'channel';
  }

  function updateReplyMediaScope(state: SessionState): void {
    state.replyMediaRelease?.();
    state.replyMediaRelease = undefined;
    if (state.suppressChannelOutput || !state.relayedTurn || !(ownsChannelOutput(state) || state.replyInputBound) || state.queue.length ||
        state.makerSession.remoteHostId) return;
    const session = state.makerSession;
    if (adapter.replyFileTransport) {
      const transport = adapter.replyFileTransport();
      const botId = transport.getBotAppId();
      const owner = transport.getOwnerOpenId();
      const generation = captureImAccountGeneration();
      const lane = isFeishuPrivateTopic(state.scopeKey) ? state.scopeKey : state.userId;
      const outputUserId = state.userId;
      const outputScopeKey = state.scopeKey;
      const root = state.workingDir;
      let released = false;
      const isActive = () => !released && generation !== null && isImAccountGenerationCurrent(generation) &&
        sessionStates.get(session.id) === state && state.makerSession === session &&
        state.relayedTurn && state.queue.length === 0 && state.userId === outputUserId && state.scopeKey === outputScopeKey && state.workingDir === root &&
        im.getStatus().kind === 'connected' && transport.getBotAppId() === botId && transport.getOwnerOpenId() === owner;
      const releaseScope = beginFeishuReplyFileScope({
        sessionId: session.id, sessionInstanceId: session.instanceId, isActive,
        scope: { sendFile: (file, name) => {
          if (!isActive()) return Promise.resolve({ ok: false, reason: 'NO_ACTIVE_FEISHU_SCOPE' });
          const handoff = taskFileHandoffRoot(session.id);
          const relative = path.relative(handoff, file);
          const fileRoot = relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? handoff : root;
          return transport.sendReplyFile(lane, file, fileRoot, session.id, name, isActive, fileRoot === handoff ? handoff : undefined);
        } },
      });
      state.replyMediaRelease = () => { released = true; releaseScope(); };
      return;
    }
    if (!adapter.replyMediaScopeFor) return;
    const scope = adapter.replyMediaScopeFor(state.userId);
    const botId = scope.im.getBotId();
    state.replyMediaRelease = beginTelegramReplyMediaScope({
      sessionId: session.id,
      sessionInstanceId: session.instanceId,
      scope: { ...scope, requesterIsOwner: state.replyRequesterIsOwner },
      isActive: () => sessionStates.get(session.id) === state &&
        state.makerSession === session && state.relayedTurn && state.queue.length === 0 &&
        im.getStatus().kind === 'connected' && scope.im.getBotId() === botId,
    });
  }

  function followsControlledReplacements(from: MakerSession, to: MakerSession, account: number | null, maker: MakerInstance): boolean {
    const visited = new Set<MakerSession>();
    let at = from;
    while (at !== to) {
      if (visited.has(at)) return false;
      visited.add(at);
      const hop = runtimeReplacements.get(at);
      if (!hop || hop.account !== account || observedCloses.get(at) !== hop.reason ||
          maker.getSessionCloseReason(at) !== hop.reason) return false;
      at = hop.next;
    }
    return true;
  }

  function rebindSessionOutput(state: SessionState, current: MakerSession, userId: string): void {
    for (const unsubscribe of state.unsubscribers) {
      try {
        unsubscribe();
      } catch {
      }
    }
    state.unsubscribers = [];
    state.makerSession = current;
    state.runtimeClosedDuringRetry = false;
    state.workingDir = current.workDir;
    state.unsubscribers.push(current.onEvent(handleEventFor(current.id, userId)));
  }

  function advanceMemberAnswers(state: SessionState): void {
    if (state.memberAnswers?.advance(state.memberDispatch?.rowId)) armDispatchRetry(state, state.userId);
  }

  function waitsForMemberDispatch(state: SessionState, item: QueuedSend): boolean {
    const busy = state.memberDispatch;
    const member = item.turn.questionRespondentId;
    if (busy && (item.groupQuote || member === busy.independentMember)) return true;
    return !!(item.groupQuote || member) && !!state.memberAnswers?.has(item.groupQuote ? undefined : member);
  }

  function sameGroupRoute(a?: ChannelToolScope, b?: ChannelToolScope): boolean {
    return a?.channel === 'feishu' && b?.channel === 'feishu' && a.botId === b.botId
      && a.im === b.im && a.laneUserId === b.laneUserId && a.triggerMessageId !== b.triggerMessageId;
  }

  function supplyQuotedGroupReply(turn: TurnState, text: string, progressMessageId?: string): void {
    const source = turn.overloadRetryItem;
    const parent = source?.groupParent;
    if (!parent || parent.disposalIntent || parent.memberDispatch !== source || !turn.groupTrigger
      || turn.streamingOutputInvalidated || turn.terminalKind !== 'done' || !text.trim()) return;
    const messageIds = [turn.groupTrigger, progressMessageId, turn.streamingHandle?.messageId];
    for (const item of parent.sendQueue) {
      const quoted = item.groupQuote?.messageId;
      if (item.claim || !item.turn.groupTrigger || !quoted || !messageIds.includes(quoted)
        || !sameGroupRoute(source.channelToolScope, item.channelToolScope)) continue;
      item.userMessage = prependNoteToWireUserMessage(
        item.userMessage as Parameters<typeof prependNoteToWireUserMessage>[0],
        completedGroupReplyNote(text),
      ) as UserMessage;
    }
  }

  function tryDispatchGroupMember(state: SessionState, active?: TurnState): void {
    const allowed = () => !active || (!active.stopRequested && !active.done && !active.overloadRetryItem?.groupParent
      && !!active.pendingGroupPermissions?.size && [...active.pendingGroupPermissions].some(permission => !permission.decision));
    if (!allowed() || state.memberDispatch || !repo.forFeishuGroupMember || state.attached || state.botLane) return;
    const next = !active ? state.sendQueue[0] : state.sendQueue.find((item, index, queue) => item.independentMember
      && item.independentMember !== active.questionRespondentId && !item.claim && !item.turn.overloadRetryItem && !item.groupParent
      && !queue.slice(0, index).some(earlier => earlier.turn.questionRespondentId === item.independentMember));
    const scope = next?.channelToolScope;
    if (!next?.independentMember || scope?.channel !== 'feishu' || (!active && !next.memberContinuation)) return;
    const parent = state.makerSession;
    const paused = () => runtime.isExecutionPaused(parent.id);
    if (paused() || state.memberAnswers?.has()) return armDispatchRetry(state, state.userId);
    const origin = active?.overloadRetryItem?.channelToolScope;
    if (active && !sameGroupRoute(origin, scope)) return;
    const account = next.queuedFor ? next.queuedFor.account : captureImAccountGeneration();
    const current = () => account !== null && isImAccountGenerationCurrent(account)
      && sessionStates.get(parent.id) === state && state.makerSession === parent && !state.disposalIntent
      && state.queue[0] === active && allowed() && !paused() && state.sendQueue.includes(next)
      && !next.claim && (!next.queuedFor || next.queuedFor.session === parent)
      && !companionBotIdFor(scope.botId, scope.laneUserId);
    if (!current()) return;
    state.memberDispatch = next;
    const release = () => {
      if (state.memberDispatch !== next) return;
      state.memberDispatch = undefined;
      next.resumeMember?.();
      const follow = next.groupParent && state.sendQueue.find(item => item.turn.questionRespondentId === memberId);
      if (follow?.independentMember === memberId && !follow.claim && sameGroupRoute(follow.channelToolScope, scope)) {
        follow.memberContinuation = next.rowId;
      }
      if (sessionStates.get(parent.id) === state && !state.disposalIntent) maybeDispatchNextQueued(state, state.userId);
    };
    const memberId = next.independentMember;
    let stage = 'connection';
    const prepare = async () => {
      origin?.assertCurrent?.();
      scope.assertCurrent?.();
      const { botId, laneUserId } = scope;
      stage = 'lookup';
      const memberRepo = repo.forFeishuGroupMember?.(parent.id, memberId);
      if (!memberRepo) return;
      let row = await memberRepo.findActiveSession(botId, laneUserId);
      if (!current() || (next.memberContinuation && row?.id !== next.memberContinuation)) return;
      if (!row) {
        stage = 'defaults';
        const defaults = await memberRepo.prepareNewSession(botId, laneUserId);
        if (!current() || defaults.workingDir !== state.workingDir || defaults.permissionMode !== next.groupPermissionMode) return;
        stage = 'connection';
        scope.assertCurrent?.();
        stage = 'create';
        row = await memberRepo.createSession(botId, laneUserId, undefined, defaults);
      }
      if (!current() || row.id === parent.id || row.remoteHostId || row.workingDir !== state.workingDir
        || row.permissionMode !== next.groupPermissionMode || (row.sdkSessionId && row.sdkSessionId === parent.sdkSessionId)) return;
      stage = 'auth';
      const auth = await checkImRouteAuthDetailed(effectiveRuntimeAuthRow(row), undefined, authCheckDeps());
      if (!auth.ok || !current()) return;
      stage = 'share';
      await noteSharedChannelSession(row.id);
      if (!current()) return;
      stage = 'connection';
      scope.assertCurrent?.();
      stage = 'wire';
      const member = await ensureSessionWired({ row, attached: false, created: false }, laneUserId);
      if (!current()) return;
      stage = 'attachments';
      const files = await next.memberAttachments?.(row.id);
      if (!current() || member === state || member.makerSession === parent || member.attached || member.botLane
        || (parent.sdkSessionId && member.makerSession.sdkSessionId === parent.sdkSessionId)
        || member.makerSession.id !== row.id || sessionStates.get(row.id) !== member
        || member.disposalIntent || member.userId !== laneUserId || member.queue.length || member.sendQueue.length
        || member.makerSession.isTurnRunning() || member.scheduledTranspond || member.pendingTranspondFinals) return;
      stage = 'connection';
      origin?.assertCurrent?.();
      scope.assertCurrent?.();
      stage = 'transfer';
      state.sendQueue.splice(state.sendQueue.indexOf(next), 1);
      if (files) Object.assign(next, files);
      next.memberAttachments = undefined;
      next.memberContinuation = undefined;
      next.rowId = row.id;
      next.groupParent = state;
      next.turn.authenticatedRoute = routeOfRow(effectiveRuntimeAuthRow(row));
      next.turn.followAuthRoute = null;
      if (next.queuedFor) next.queuedFor = { session: member.makerSession, account };
      member.sendQueue.push(next);
      void next.turn.terminalPromise.then(release);
      maybeDispatchNextQueued(member, laneUserId);
      if (!active) maybeDispatchNextQueued(state, state.userId);
    };
    void prepare().catch(err => {
      log.warn('Feishu member queue preparation failed', { stage, reason: normalizeSendError(err).reason });
    }).finally(() => {
      if (next.groupParent) return;
      if (!paused() && (!next.memberContinuation || !active || (state.queue[0] === active && allowed()))) {
        next.independentMember = undefined;
        next.memberContinuation = undefined;
      }
      release();
    });
  }

  function maybeDispatchNextQueued(state: SessionState, userId: string): void {
    advanceMemberAnswers(state);
    if (state.waitingForAuthRetry || state.sendQueue.length === 0) return;
    if (state.queue.length > 0) {
      tryDispatchGroupMember(state, state.queue[0]);
      return;
    }
    if (waitsForMemberDispatch(state, state.sendQueue[0])) {
      if (!state.memberDispatch) armDispatchRetry(state, userId);
      return;
    }
    if (state.scheduledTranspond || state.pendingTranspondFinals > 0) return;
    if (state.makerSession.isTurnRunning() || runtime.isExecutionPaused(state.makerSession.id)) {
      armDispatchRetry(state, userId);
      return;
    }
    const next = state.sendQueue[0];
    if (next.groupParent && runtime.isExecutionPaused(next.groupParent.makerSession.id)) return armDispatchRetry(state, userId);
    if (next.memberContinuation) {
      if (state.memberDispatch) return;
      if (state.memberAnswers?.has()) return armDispatchRetry(state, userId);
      tryDispatchGroupMember(state);
      if (state.memberDispatch) return;
    }
    if (runtime.claimQueuedInput) {
      const current = runtime.claimQueuedInput();
      if (!current) { armDispatchRetry(state, userId); return; }
      const claim = next.claim ??= { clientId: next.prePersistedUserMessage?.sessionId === next.rowId
        ? next.prePersistedUserMessage.clientId : next.turn.turnId, phase: 'claimed' };
      try {
        if (!runtime.persistQueuedClaim) throw new Error('IM claim storage unavailable');
        claim.dispatch ??= runtime.persistQueuedClaim(next.rowId, claim.clientId);
      } catch {
        state.sendQueue.shift();
        void rejectRetiredInput(next);
        armDispatchRetry(state, userId);
        return;
      }
      claimedInputs.set(next, state);
      next.checkNew = () => {
        if (claim.phase === 'settled') throw new Error('SESSION_CLOSED');
        const binding = next.queuedFor;
        const maker = getMaker();
        const matchesReplacement = binding !== undefined && followsControlledReplacements(binding.session, state.makerSession, binding.account, maker);
        if (!binding || (binding.session !== state.makerSession && !matchesReplacement) || binding.account === null ||
            maker !== subscribedMaker || maker.getSession(next.rowId) !== state.makerSession ||
            !isImAccountGenerationCurrent(binding.account) || sessionStates.get(next.rowId) !== state) {
          void rejectRetiredInput(next);
          throw new Error('SESSION_CLOSED');
        }
        if (!current()) throw new DeferredImQueueClaim();
      };
    }
    state.sendQueue.shift();
    const rejectExternal = (reason: string) => {
      if (next.queueMode !== 'external' || !next.turn.resolveTerminal) return;
      next.turn.terminalKind = 'error';
      next.turn.terminalErrorCode = reason;
      settleTurnTerminal(next.turn);
    };
    void dispatchQueuedSend(state, userId, next).then(result => {
      if (result.kind !== 'accepted' && result.reason !== 'queued_internally') rejectExternal(result.reason);
    }).catch(async (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      const reason = normalizeSendError(err, 'session.send').reason;
      if (claimedInputs.has(next)) settleClaim(next, reason);
      rejectExternal(reason);
      log.error(`dispatchQueuedSend threw (queued path): ${msg}`);
      if (isImAccountScopeClosedError(err)) return;
      const index = state.queue.indexOf(next.turn);
      if (index >= 0) state.queue.splice(index, 1);
      next.turn.done = true;
      clearActivityTicker(next.turn);
      await completeTurnCallbackAfterAck(next.turn);
      if (!finishDeferredDetachIfIdle(state) && sessionStates.get(next.rowId) === state && !state.disposalIntent) {
        maybeDispatchNextQueued(state, userId);
      }
    });
  }

  function armDispatchRetry(state: SessionState, userId: string): void {
    if (state.dispatchRetryTimer) return;
    state.dispatchRetryTimer = setTimeout(() => {
      state.dispatchRetryTimer = null;
      state.memberDispatch?.resumeMember?.();
      maybeDispatchNextQueued(state, userId);
    }, DISPATCH_RETRY_MS);
  }

  async function notifyQueuedPosition(
    userId: string,
    item: QueuedSend,
    position: number,
  ): Promise<void> {
    if (adapter.silentQueue) return;
    if (adapter.queuedEmoji) {
      item.notified = true;
      replaceAckReaction(item.turn, adapter.queuedEmoji);
      return;
    }
    if (item.notified) return;
    item.notified = true;
    try {
      await im.sendMarkdownText(userId, ui.agent.queuedNotice(position), {
        threadTs: item.turn.scopeKey,
        ...(item.turn.userMessageId ? { replyToMessageId: item.turn.userMessageId } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`queuedNotice send failed (non-fatal): ${msg}`);
    }
  }

  function describeUnusableRuntime(session: MakerSession | undefined): string | null {
    if (!session) return 'missing';
    const status = session.getStatus();
    if (status === 'closed' || status === 'error') return `status=${status}`;
    return session.hasStartedClosing() ? 'closing' : null;
  }

  async function ensureSessionWired(route: RouteTarget, userId: string): Promise<SessionState> {
    const target = route.attached && isFeishuDirectRoot(channel, userId, route.scopeKey)
      ? { ...route, scopeKey: undefined }
      : route;
    const existing = sessionStates.get(target.row.id);
    if (existing) {
      if (existing.detachDrainPromise) {
        const outcome = await existing.detachDrainPromise;
        if (outcome === 'cancelled') {
          throw createSessionUnavailableError(
            'SESSION_CLOSING', `session wiring cancelled during cleanup: ${target.row.id}`,
          );
        }
        return ensureSessionWired(target, userId);
      }
      if (target.attached && !existing.attached) {
        existing.attached = true;
        existing.preserveSessionConfig = true;
        existing.userId = userId;
        existing.scopeKey = target.scopeKey;
        for (const entry of takePendingInteractionsForSession(target.row.id)) {
          void publishMigratedInteraction(entry, userId, target.row.id, target.scopeKey);
        }
      }
      if (target.botOwned && existing.botLane !== target.botOwned.lane) {
        existing.botLane = target.botOwned.lane;
        existing.preserveSessionConfig = true;
      }
      return existing;
    }
    const preparation = runtimePreparations.get(target.row.id);
    if (preparation) {
      await preparation.catch(() => {});
      const latest = await repo.peekSessionById(target.row.id);
      if (!latest) throw createSessionUnavailableError('SESSION_CLOSED', `session ${target.row.id} unavailable after runtime preparation`);
      return ensureSessionWired({ ...target, row: latest }, userId);
    }
    const inFlight = wiringInFlight.get(target.row.id);
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        return await wireSessionInternal(target, userId);
      } finally {
        wiringInFlight.delete(target.row.id);
      }
    })();
    wiringInFlight.set(target.row.id, promise);
    return promise;
  }

  async function prewireAttachedSession(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<void> {
    const target = await resolveExistingRouteTarget(botContextId, userId, scopeKey);
    if (!target) return;
    if (!target.attached) return;
    await ensureSessionWired(target, userId);
  }

  async function replyMissingAuth(
    userId: string,
    auth: ImAuthRouteStatus & { agentKind: EngineKind; model: string },
    scopeKey?: string,
    attached = false,
  ): Promise<void> {
    log.info(
      `no auth configured for agent=${auth.agentKind} provider=${auth.providerId ?? 'default'} ` +
        `missing=${auth.missing} userId=...${userId.slice(-8)} — agent NOT invoked`,
    );
    try {
      const message = ui.agent.authMissing?.({ ...auth, attached }) ?? ui.agent.apiKeyMissing;
      await im.sendText(userId, message, { threadTs: scopeKey });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`apiKeyMissing send failed (non-fatal): ${msg}`);
    }
  }

  function attachTurnMedia(turn: TurnState, handle: StreamingTextHandle): void {
    if (output.kind !== 'rich-card') return;
    for (const absPath of turn.mediaAbsPaths) {
      if (!isDeliveredArtifact(turn, absPath)) handle.addExtraImageAbsPath?.(absPath);
    }
  }

  async function finalizeTurnStream(
    turn: TurnState,
    finalView: string,
    options?: StreamingFinalizeOptions,
    behavior?: { rethrow?: boolean },
  ): Promise<void> {
    const handle = turn.streamingHandle;
    if (!handle) return;
    try {
      attachTurnMedia(turn, handle);
      if (options && (options.process || options.plan)) await handle.finalize(finalView, options);
      else await handle.finalize(finalView);
    } catch (err) {
      if (output.kind === 'chunked-text') {
        turn.terminalKind = 'error';
        turn.terminalErrorCode = 'terminal_output_commit_failed';
      }
      if (behavior?.rethrow) throw err;
      log.warn(
        `streamingHandle.finalize failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async function sendTurnMediaFiles(turn: TurnState): Promise<void> {
    if (output.kind !== 'rich-card') return;
    for (const absPath of turn.mediaAbsPaths) {
      await output.im.sendFile(turn.userId, absPath, undefined, { threadTs: turn.scopeKey });
    }
  }

  async function handleSessionWiringBusy(userId: string, turn: TurnState): Promise<void> {
    log.info(`session wiring hit credential busy for userId=...${userId.slice(-8)}`);
    await completeTurnCallbackAfterAck(turn);
    try {
      await im.sendText(userId, ui.agent.credentialBusy, { threadTs: turn.scopeKey });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`credentialBusy send failed (non-fatal): ${msg}`);
    }
  }

  function authCheckDeps(): ImAuthCheckDeps {
    return {
      checkRemoteRoute: runtime.readRemoteProviderRoute,
      readXdGatewayApiKey,
      hasCustomProviderKey,
      getAgentAuthState: (agentKind) => getMaker().getAgentAuthState(agentKind),
      listProviders: () => listImProviders(),
      warn: (message) => log.warn(message),
    };
  }

  async function wireSessionInternal(target: RouteTarget, userId: string): Promise<SessionState> {
    const { row, attached } = target;
    const preserveSessionConfig =
      attached || target.notificationReply === true || target.botOwned !== undefined;
    const botLane = target.botOwned?.lane ?? null;
    const maker = getMaker();
    ensureMakerCloseSubscription(maker);

    const vendorOptions = !preserveSessionConfig || botLane === 'channel'
      ? adapter.buildVendorOptions(userId, target.scopeKey)
      : undefined;
    const startOverride = row.agentKind === 'acp'
      ? {}
      : getSessionRuntimeStartOverride(row.id, row.agentKind, row.agentDeviceId);
    if (row.agentKind !== 'acp') {
      hydrateSessionProvider(row.id, startOverride.providerId === undefined ? row.providerId : startOverride.providerId);
      setSessionEffort(row.id, startOverride.model ? startOverride.effort : (row.effort || undefined));
      setSessionFastMode(row.id, startOverride.fastMode ?? row.fastMode ?? false);
    }
    recordImStartupSuccess(row.id, 'im.wire.before-create-session');
    let makerSession: MakerSession;
    try {
      makerSession = await runtime.createSession({
        id: row.id,
        agentKind: row.agentKind,
        workingDir: row.workingDir,
        model: row.model,
        ...(row.effort ? { effort: row.effort } : {}),
        permissionMode: row.permissionMode,
        fastMode: row.fastMode,
        providerId: row.providerId,
        agentDeviceId: row.agentDeviceId ?? undefined,
        remoteHostId: row.remoteHostId ?? undefined,
        ...startOverride,
        title: preserveSessionConfig ? undefined : adapter.sessions.defaultTitle(userId),
        vendorOptions,
        resumeSessionId: row.sdkSessionId ?? undefined,
      });
      recordImStartupSuccess(row.id, 'im.wire.create-session');
    } catch (error) {
      recordImStartupFailure(row.id, 'im.wire.create-session', error);
      throw error;
    }
    recordImStartupSuccess(row.id, 'im.wire.after-create-session');

    wireSessionToIpcExternal(makerSession);

    const state: SessionState = {
      makerSession,
      providerId: startOverride.providerId === undefined ? row.providerId : startOverride.providerId,
      hasObservedProgress: Boolean(row.sdkSessionId) || makerSession.resumedFromNativeSession === true,
      preserveSessionConfig,
      userId,
      workingDir: row.workingDir,
      scopeKey: target.scopeKey,
      queue: [],
      sendQueue: [],
      dispatchRetryTimer: null,
      unsubscribers: [],
      detachDrainPromise: null,
      resolveDetachDrain: null,
      attached,
      botLane,
      scheduledTranspond: null,
      pendingTranspondTokenRate: null,
      pendingTranspondFinals: 0,
      relayedTurn: false,
      mirrorLocalTurn: false,
    };
    sessionStates.set(row.id, state);

    state.unsubscribers.push(makerSession.onEvent(handleEventFor(row.id, userId)));

    if (attached) {
      const taken = takePendingInteractionsForSession(row.id);
      for (const entry of taken) {
        void publishMigratedInteraction(entry, userId, row.id, target.scopeKey);
      }
      if (taken.length > 0) {
        log.info(
          `migrated ${taken.length} pending interaction(s) from desktop → ${channel} for session=${row.id.slice(-8)}`,
        );
      }
    }

    log.info(
      `wired session=${row.id.slice(-8)} for userId=...${userId.slice(-8)} attached=${attached}`,
    );
    return state;
  }

  async function sendPermissionNotice(
    req: InteractionRequest, userId: string, scopeKey: string | undefined, turn?: TurnState,
  ): Promise<void> {
    const notice = adapter.ui.cards.permission.dmRoutedNotice;
    if (req.kind !== 'permission' || !userId.startsWith('g/') || !notice || turn?.done || turn?.stopRequested) return;
    try {
      await im.sendText(userId, typeof notice === 'function' ? notice(req.toolName) : notice,
        turn?.groupTrigger ? turnTextTarget(turn) : { threadTs: scopeKey });
    } catch {
      log.warn('permission source notice failed');
    }
  }

  async function publishMigratedInteraction(
    entry: {
      sharedPermission?: SharedPermission;
      requestId: string;
      request: InteractionRequest;
      resolve: MigratedDecisionResolver;
    },
    userId: string,
    localSessionId: string,
    scopeKey?: string,
  ): Promise<void> {
    const { request: req, resolve } = entry;
    if (entry.sharedPermission) {
      const decision = await handleInteractionFor(localSessionId, userId, scopeKey)(req, entry.sharedPermission);
      entry.sharedPermission.decide(decision);
      return;
    }
    log.info(
      `publishMigrated kind=${req.kind} requestId=...${req.requestId.slice(-8)} session=...${localSessionId.slice(-8)}`,
    );

    if (!richIm) {
      try {
        if (adapter.handleTextInteraction) {
          await resolveMigratedTextInteraction(adapter.handleTextInteraction, userId, req, resolve);
        } else {
          const kind = req.kind as InteractionDecision['kind'];
          resolveMigratedFailure(kind, 'rich_output_not_supported', resolve);
        }
      } catch (err) {
        const kind = req.kind as InteractionDecision['kind'];
        const msg = err instanceof Error ? err.message : String(err);
        resolveMigratedFailure(kind, `text interaction failed: ${msg}`, resolve);
      }
      return;
    }

    let spec: InteractiveCardSpec | null = null;
    switch (req.kind) {
      case 'permission':
        spec = cards.buildPermissionCard(req);
        break;
      case 'ask_user_question':
        spec = cards.buildAskUserCard(req);
        break;
      case 'plan_review':
        spec = cards.buildPlanReviewCard(req);
        break;
      default: {
        const _exhaustive: never = req;
        void _exhaustive;
        return;
      }
    }
    if (!spec) {
      const kind = req.kind as InteractionDecision['kind'];
      resolveMigratedFailure(kind, 'no_card', resolve);
      return;
    }

    const migratedTurn = sessionStates.get(localSessionId)?.queue[0];
    const migratedSourceMessageId = migratedTurn?.userMessageId ?? undefined;
    await publishMigratedCard(req.requestId, req.kind, resolve,
      () => richIm.sendInteractiveCard(userId, spec, { threadTs: scopeKey,
        ...(req.kind === 'permission' ? groupApprovalOwnerDmOptions(migratedSourceMessageId) : {}) }),
      { owner: pendingOwner, ...(req.kind === 'permission'
        ? { permissionRequest: req, permissionCard: spec } : askMultiExtras(req)) },
      message => log.error(message), async () => {
        await sendPermissionNotice(req, userId, scopeKey, migratedTurn);
      });
  }

  async function composeOrGenerateTitle(
    sessionId: string,
    userId: string,
    scopeKey: string | undefined,
    text: string,
    fallbackPrefix: string,
    initialTitle = FBOT_DRAFT_TITLE,
  ): Promise<string | null> {
    const composeTitle = adapter.sessions.composeGeneratedTitle;
    return generateAndPersistFbotTitle(sessionId, text, fallbackPrefix, initialTitle,
      composeTitle ? topic => composeTitle(userId, scopeKey, topic, sessionId) : undefined);
  }

  async function maybeGenerateFbotTitleOnFirstMessage(
    sessionId: string,
    text: string,
    ctx?: {
      botContextId: string;
      userId: string;
      scopeKey?: string;
      workingDir: string;
    },
  ): Promise<void> {
    try {
      const db = getDbClient().drizzle;
      const rows = await db
        .select({ title: sessionsTable.title })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId))
        .limit(1);
      if (rows[0]?.title !== FBOT_DRAFT_TITLE) return;
      const configuredPrefix = adapter.sessions.generatedTitlePrefix;
      const fallbackPrefix =
        typeof configuredPrefix === 'function' ? configuredPrefix() : configuredPrefix;
      const title = ctx
        ? await composeOrGenerateTitle(
            sessionId,
            ctx.userId,
            ctx.scopeKey,
            text,
            fallbackPrefix ?? FBOT_TITLE_PREFIX,
          )
        : await generateAndPersistFbotTitle(sessionId, text);

      const threadUiPack = adapter.ui.thread;
      if (!richIm || !title || !adapter.threadScoped || !threadUiPack || !ctx?.scopeKey) return;
      const anchorId = bindingStore.getAttachCardMessageId({
        channel,
        botContextId: ctx.botContextId,
        userId: ctx.userId,
        scopeKey: ctx.scopeKey,
      });
      if (!anchorId) return;
      const card = threadUiPack.takeoverCard(title, path.basename(ctx.workingDir));
      await richIm.updateInteractiveCard(anchorId, {
        title: card.title,
        body: card.body,
        buttons: [
          {
            id: 'control:thread-exit',
            label: threadUiPack.btnExitTakeover,
            payload: { botAppId: ctx.botContextId },
          },
        ],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`maybeGenerateFbotTitleOnFirstMessage failed (non-fatal): ${msg}`);
    }
  }

  async function maybeGenerateImSessionTitle(
    sessionId: string,
    userId: string,
    scopeKey: string | undefined,
    text: string,
    headerCardId: string | null,
    initialTitle: string,
  ): Promise<void> {
    const threadUiPack = adapter.ui.thread;
    const configuredPrefix = adapter.sessions.generatedTitlePrefix;
    const composeTitle = adapter.sessions.composeGeneratedTitle;
    if (
      configuredPrefix === undefined &&
      !composeTitle &&
      !(adapter.threadScoped && threadUiPack)
    )
      return;
    const prefix = typeof configuredPrefix === 'function' ? configuredPrefix() : configuredPrefix;
    try {
      const title = await composeOrGenerateTitle(
        sessionId,
        userId,
        scopeKey,
        text,
        prefix ?? FBOT_TITLE_PREFIX,
        initialTitle,
      );
      if (!richIm || !title || !headerCardId || !threadUiPack) return;
      await richIm.updateInteractiveCard(headerCardId, {
        ...threadUiPack.sessionHeaderTitled(title),
        buttons: [],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`maybeGenerateImSessionTitle failed (non-fatal): ${msg}`);
    }
  }

  async function ackProcessing(messageId: string): Promise<string | null> {
    try {
      return await reactToMessageAutomatically(im, messageId, adapter.processingEmoji);
    } catch {
      return null;
    }
  }

  function replaceAckReaction(turn: TurnState, emoji: string): void {
    const messageId = turn.userMessageId;
    if (!messageId) return;
    const previous = turn.ackReactionIdPromise;
    const next = Promise.resolve(previous)
      .catch(() => null)
      .then(async (reactionId) => {
        if (turn.ackReactionIdPromise !== next) return reactionId;
        try {
          if (reactionId) await im.removeMessageReaction?.(messageId, reactionId);
        } catch {
          return reactionId;
        }
        if (turn.ackReactionIdPromise !== next) return null;
        try {
          return await reactToMessageAutomatically(im, messageId, emoji);
        } catch {
          return null;
        }
      });
    turn.ackReactionIdPromise = next;
  }

  async function discardHandedOverAck(
    messageId: string,
    promise: Promise<string | null> | null | undefined,
  ): Promise<void> {
    if (!promise || !messageId) return;
    try {
      const reactionId = await promise;
      if (reactionId) await im.removeMessageReaction?.(messageId, reactionId);
    } catch {
    }
  }

  async function cancelAckReaction(
    turn: TurnState,
    opts: { terminal?: boolean } = {},
  ): Promise<void> {
    if (!turn.ackReactionIdPromise || !turn.userMessageId) return;
    const promise = turn.ackReactionIdPromise;
    turn.ackReactionIdPromise = null;
    try {
      const reactionId = await promise;
      if (!reactionId) return;
      const terminalEmoji =
        opts.terminal && adapter.terminalReactionEmoji
          ? adapter.terminalReactionEmoji(turn.terminalKind)
          : null;
      if (terminalEmoji) {
        const replaced = await reactToMessageAutomatically(im, turn.userMessageId, terminalEmoji);
        if (replaced) return;
      }
      await im.removeMessageReaction?.(turn.userMessageId, reactionId);
    } catch {
    }
  }

  function handleEventFor(localSessionId: string, userId: string) {
    return (event: AgentEvent) => {
      if (isImSubagentEvent(event) || event.turnScope === 'background') return;
      const state = sessionStates.get(localSessionId);
      if (!state) return;
      const turn = state.queue[0];
      if (!turn) {
        const channelOwned = ownsChannelOutput(state);
        if (!state.suppressChannelOutput && (
          state.scheduledTranspond !== null ||
          (event.turnOrigin?.kind === 'scheduler' && (channelOwned || state.attached)) ||
          ((channelOwned || state.replyInputBound) && state.relayedTurn)
        )) {
          transpondScheduledEvent(state, event);
        }
        if (isProductTurnDoneEvent(event) || isTerminalAgentErrorEvent(event)) {
          if (state.mirrorLocalTurn) state.finalRouteCurrent = undefined;
          state.mirrorLocalTurn = false;
          state.relayedTurn = false;
          updateReplyMediaScope(state);
          maybeDispatchNextQueued(state, userId);
          return;
        }
        if (event.type !== 'status' && event.type !== 'session_id') {
          log.debug(`stray event type=${event.type} (no active turn)`);
        }
        return;
      }
      if (turn.overloadRetryPending || turn.overloadRetryTimer !== null) {
        return;
      }
      switch (event.type) {
        case 'text':
          return handleTextEvent(state, turn, event);
        case 'thinking': {
          const data = event.data as { text?: unknown; stage?: unknown } | null;
          if (
            data &&
            (data.stage === 'redacted' ||
              (typeof data.text === 'string' && data.text.trim().length > 0))
          ) {
            turn.hadOutput = true;
            state.hasObservedProgress = true;
          }
          return;
        }
        case 'tool_use':
          return handleToolUseEvent(state, turn, event);
        case 'tool_result_full':
          return handleToolResultFullEvent(state, turn, event);
        case 'done':
          if (isTurnContinuationBoundaryEvent(event)) return;
          if ((event.data as { silentStop?: boolean } | null)?.silentStop === true) {
            return handleSilentStopDone(state, userId);
          }
          return handleTurnDoneAsync(state, userId, event);
        case 'error':
          if (!isTerminalAgentErrorEvent(event)) {
            return handleRetryNoticeEvent(turn, event);
          }
          if (
            state.queue[0] === turn &&
            !turn.done &&
            !turn.stopRequested &&
            !turn.overloadRetryPending &&
            !turn.overloadRetryTimer &&
            turn.overloadRetryItem &&
            (
              (isChannelOverloadError(event.data) &&
                (isChannelOverloadRetryable(event.data) ||
                  Boolean(deps.canSwitchAccount) ||
                  Boolean(deps.canUseModelGroupOverloadFallback) ||
                  Boolean(deps.canUseBotRuntimeFallback))) ||
              (isChannelFallbackCandidateError(event.data, undefined, state.providerId) &&
                (Boolean(deps.canSwitchAccount) ||
                  Boolean(deps.canUseModelGroupOverloadFallback) ||
                  Boolean(deps.canUseBotRuntimeFallback))) ||
              isAcpTransientRetryableChannelError(event.data, undefined, state.providerId)
            )
          ) {
            void tryScheduleOverloadRetry(state, userId, turn, event.data);
            return;
          }
          return handleTurnErrorAsync(state, userId, event.data);
        case 'session_id':
          return;
        case 'status':
          turn.presenter.applyStatus(event);
          return;
        default:
          return;
      }
    };
  }

  function extractRenderableXdtImageUrls(toolResultText: string): string[] {
    if (!toolResultText || typeof toolResultText !== 'string') return [];
    if (
      !toolResultText.includes('xdt_image_url') &&
      !toolResultText.includes('xdt_video_url') &&
      !toolResultText.includes('xdt_media_produced')
    ) {
      return [];
    }
    let parsed: {
      xdt_image_url?: unknown;
      xdt_image_urls?: unknown;
      xdt_video_url?: unknown;
      xdt_video_urls?: unknown;
      xdt_media_produced?: unknown;
      _xdt_render_image?: unknown;
    };
    try {
      parsed = JSON.parse(toolResultText);
    } catch {
      return [];
    }
    if (parsed._xdt_render_image === false) return [];
    const isManagedImageUrl = (u: string): boolean =>
      u.startsWith('xdt-image://') || u.startsWith('cindy-media://');
    const urls: string[] = [];
    if (typeof parsed.xdt_image_url === 'string' && isManagedImageUrl(parsed.xdt_image_url)) {
      urls.push(parsed.xdt_image_url);
    }
    if (Array.isArray(parsed.xdt_image_urls)) {
      for (const u of parsed.xdt_image_urls) {
        if (typeof u === 'string' && isManagedImageUrl(u)) urls.push(u);
      }
    }
    if (Array.isArray(parsed.xdt_media_produced)) {
      for (const u of parsed.xdt_media_produced) {
        if (typeof u === 'string' && isManagedImageUrl(u) && /\.(png|jpe?g|gif|webp)$/i.test(u)) {
          urls.push(u);
        }
      }
    }
    let sawVideo = false;
    if (typeof parsed.xdt_video_url === 'string') sawVideo = true;
    if (Array.isArray(parsed.xdt_video_urls) && parsed.xdt_video_urls.length > 0) {
      sawVideo = true;
    }
    if (sawVideo) {
      log.warn(`[${channel}/turn] tool_result carried xdt_video_url(s); IM 侧本期不上传视频,跳过`);
    }
    return Array.from(new Set(urls));
  }

  function canonicalArtifactPath(value: string): string {
    return path.isAbsolute(value) ? path.resolve(value) : value;
  }

  function parseDeliveredArtifactMarkers(toolResultText: string): string[] {
    if (!toolResultText.includes('deliveredArtifacts')) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(toolResultText);
    } catch {
      return [];
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const record = parsed as { ok?: unknown; deliveredArtifacts?: unknown };
    if (record.ok !== true) return [];
    const raw = typeof record.deliveredArtifacts === 'string'
      ? [record.deliveredArtifacts]
      : record.deliveredArtifacts;
    if (!Array.isArray(raw)) return [];
    return Array.from(new Set(
      raw
        .filter((item): item is string => typeof item === 'string')
        .map(item => item.trim())
        .filter(item => item.length > 0),
    ));
  }

  function resolveDeliveredArtifactPath(marker: string): string | null {
    if (marker.startsWith('xdt-image://') || marker.startsWith('cindy-media://')) {
      try {
        return resolveImageUrl(marker);
      } catch {
        return null;
      }
    }
    return path.isAbsolute(marker) ? marker : null;
  }

  function isDeliveredArtifact(target: MediaCollection, absPath: string, sourceUrl?: string): boolean {
    const marks = target.deliveredArtifacts;
    if (sourceUrl && marks.markers.has(sourceUrl)) return true;
    if (marks.markers.has(absPath)) return true;
    return marks.absPaths.has(canonicalArtifactPath(absPath));
  }

  function markDeliveredArtifacts(target: MediaCollection, markers: readonly string[]): void {
    if (markers.length === 0) return;
    for (const marker of markers) {
      target.deliveredArtifacts.markers.add(marker);
      target.deliveredArtifacts.markers.add(canonicalArtifactPath(marker));
      const resolved = resolveDeliveredArtifactPath(marker);
      if (resolved) target.deliveredArtifacts.absPaths.add(canonicalArtifactPath(resolved));
    }
    for (let index = target.mediaAbsPaths.length - 1; index >= 0; index -= 1) {
      if (isDeliveredArtifact(target, target.mediaAbsPaths[index]!)) target.mediaAbsPaths.splice(index, 1);
    }
  }

  function collectToolResultImages(target: MediaCollection, event: AgentEvent): string[] {
    const data = event.data as { fullText?: unknown } | null;
    if (!data || typeof data.fullText !== 'string') return [];
    const markers = parseDeliveredArtifactMarkers(data.fullText);
    if (markers.length > 0) markDeliveredArtifacts(target, markers);
    const urls = extractRenderableXdtImageUrls(data.fullText);
    const extraAbsPaths: string[] = [];
    for (const url of urls) {
      try {
        const absPath = resolveImageUrl(url);
        if (isDeliveredArtifact(target, absPath, url)) continue;
        const canonical = canonicalArtifactPath(absPath);
        if (!target.mediaAbsPaths.some(existing => canonicalArtifactPath(existing) === canonical)) {
          target.mediaAbsPaths.push(absPath);
          extraAbsPaths.push(absPath);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`[${channel}/turn] resolve managed image failed for ${url}: ${msg}`);
      }
    }
    return extraAbsPaths;
  }

  function handleToolResultFullEvent(state: SessionState, turn: TurnState, event: AgentEvent): void {
    turn.hadOutput = true;
    state.hasObservedProgress = true;
    if (turn.presenter.applyToolResultFull(event)) {
      ensureActivityTicker(turn);
      void ensureStreamingHandle(turn).then((h) => replaceTurnStream(h, turn));
    }
    if (turn.allowedFileRoots.length === 0) return;
    const extraAbsPaths = collectToolResultImages(turn, event);
    if (extraAbsPaths.length === 0) return;
    void ensureStreamingHandle(turn);
  }

  function usesStructuredPlanPanel(turn: TurnState): boolean {
    return channel === 'feishu' && turn.outputCardMessageId === null;
  }

  function composeStreamingView(
    turn: TurnState,
    final = turn.done,
    options?: { includePlan?: boolean },
  ): string {
    const rawBody = turn.outputCardPrefix
      ? turn.outputCardPrefix + turn.presenter.wholeText()
      : turn.presenter.wholeText();
    const body = composeOutboundBody(rawBody, final);
    if (turn.done) return body;
    return turn.presenter.composeRunning(body, options);
  }

  function hasVisibleTurnStreamContent(turn: TurnState): boolean {
    return (
      turn.sentStructuredPlan ||
      turn.presenter.planSnapshot() !== null ||
      turn.presenter.activity.totalSteps > 0 ||
      turn.presenter.wholeText().trim().length > 0 ||
      turn.presenter.activity.notice !== null ||
      turn.presenter.activity.interactionNotice !== null
    );
  }

  function replaceTurnStream(
    handle: StreamingTextHandle | null | undefined,
    turn: TurnState,
  ): void {
    if (!handle) return;
    if (usesStructuredPlanPanel(turn)) {
      const plan = turn.presenter.planSnapshot();
      if (plan) {
        turn.sentStructuredPlan = true;
        handle.replace(composeStreamingView(turn, false, { includePlan: false }), { plan });
        return;
      }
      if (turn.sentStructuredPlan) {
        turn.sentStructuredPlan = false;
        handle.replace(composeStreamingView(turn, false, { includePlan: false }), { plan: null });
        return;
      }
    }
    handle.replace(composeStreamingView(turn));
  }

  function composeOutboundBody(source: string, final: boolean): string {
    return projectOutboundImText(source, {
      final,
      capabilities: EXTERNAL_IM_RENDER_CAPABILITIES,
      hideLocalImages: !final && output.kind === 'rich-card',
      ...(final ? { incompleteText: t('richAnswer.incomplete') } : {}),
    });
  }

  function handleToolUseEvent(state: SessionState, turn: TurnState, event: AgentEvent): void {
    if (!turn.presenter.applyToolUse(event)) return;
    turn.hadOutput = true;
    state.hasObservedProgress = true;
    if (!hasVisibleTurnStreamContent(turn)) return;
    ensureActivityTicker(turn);
    void ensureStreamingHandle(turn).then((h) => replaceTurnStream(h, turn));
  }

  function showRecoveryNotice(turn: TurnState, notice: string, isCurrent?: () => boolean): void {
    if (isCurrent?.() === false || !setActivityNotice(turn.presenter.activity, notice)) return;
    ensureActivityTicker(turn);
    void ensureStreamingHandle(turn).then((h) => {
      if (!turn.done && isCurrent?.() !== false) replaceTurnStream(h, turn);
    });
  }

  function updateStartupSourceSwitchNotice(turn: TurnState, notice: string): void {
    if (turn.preWireSourceSwitchNotice) {
      turn.preWireSourceSwitchNotice = notice;
    } else {
      showRecoveryNotice(turn, notice);
    }
  }

  function flushPreWireSourceSwitchNotice(state: SessionState, { rowId, turn }: QueuedSend): void {
    const notice = turn.preWireSourceSwitchNotice;
    if (!notice) return;
    turn.preWireSourceSwitchNotice = null;
    const recoveryGeneration = turn.overloadRetryGeneration;
    const isCurrent = () => sessionStates.get(rowId) === state && !state.disposalIntent
      && state.queue[0] === turn && !turn.done && !turn.stopRequested
      && turn.overloadRetryGeneration === recoveryGeneration;
    showRecoveryNotice(turn, notice, isCurrent);
  }

  function handleRetryNoticeEvent(turn: TurnState, event: AgentEvent): void {
    if (countsAsInTurnOverloadRetry(event.data)) turn.hadInTurnOverloadRetry = true;
    if (!turn.presenter.applyRetryNotice(event)) return;
    ensureActivityTicker(turn);
    void ensureStreamingHandle(turn).then((h) => replaceTurnStream(h, turn));
  }

  function ensureActivityTicker(turn: TurnState): void {
    if (turn.activityTicker || turn.done) return;
    turn.activityTicker = setInterval(() => {
      if (turn.done) {
        clearActivityTicker(turn);
        return;
      }
      replaceTurnStream(turn.streamingHandle, turn);
    }, ACTIVITY_TICK_MS);
  }

  function clearActivityTicker(turn: TurnState): void {
    if (turn.activityTicker) {
      clearInterval(turn.activityTicker);
      turn.activityTicker = null;
    }
  }

  function beginPendingInteractionNotice(
    state: SessionState,
    turn: TurnState,
    requestId: string,
    notice: string,
  ): void {
    turn.pendingInteractionNotices.set(requestId, notice);
    if (turn.presenter.setInteractionNotice(notice)) {
      ensureActivityTicker(turn);
      void ensureStreamingHandle(turn).then((h) => {
        if (!turn.done && state.queue[0] === turn) replaceTurnStream(h, turn);
      });
    }
  }

  function endPendingInteractionNotice(
    state: SessionState,
    turn: TurnState,
    requestId: string,
  ): void {
    if (!turn.pendingInteractionNotices.delete(requestId)) return;
    let next: string | null = null;
    for (const value of turn.pendingInteractionNotices.values()) next = value;
    if (turn.presenter.setInteractionNotice(next) && !turn.done && state.queue[0] === turn) {
      replaceTurnStream(turn.streamingHandle, turn);
    }
  }

  function clearPendingInteractionNotices(turn: TurnState): void {
    turn.pendingInteractionNotices.clear();
    turn.presenter.setInteractionNotice(null);
  }

  function composeTranspondView(
    state: SessionState,
    t: ScheduledTranspond,
    final: boolean,
    options?: { includePlan?: boolean; planMarkdown?: string | null },
  ): string {
    const header = t.header;
    const publicBody = composeOutboundBody(t.buffer, final);
    const body = state.makerSession.remoteHostId
      ? transformXdtRefs(publicBody, { image: (ref) => ref.alt, file: (ref) => ref.alt })
      : publicBody;
    if (final) {
      return [header, options?.planMarkdown, body].filter(Boolean).join('\n\n');
    }
    const act = renderActivity(t.activity, Date.now(), options);
    const parts: string[] = header ? [header] : [];
    if (act) parts.push(act);
    if (body) parts.push(body);
    if (header && parts.length > 1) return `${header}\n${parts.slice(1).join('\n\n')}`;
    return parts.join('\n\n');
  }

  function replaceTranspondStream(
    handle: StreamingTextHandle | null | undefined,
    state: SessionState,
    t: ScheduledTranspond,
  ): void {
    if (!handle) return;
    if (channel === 'feishu') {
      const plan = buildPlanSnapshot(t.activity);
      if (plan) {
        t.sentStructuredPlan = true;
        handle.replace(composeTranspondView(state, t, false, { includePlan: false }), { plan });
        return;
      }
      if (t.sentStructuredPlan) {
        t.sentStructuredPlan = false;
        handle.replace(composeTranspondView(state, t, false, { includePlan: false }), { plan: null });
        return;
      }
    }
    handle.replace(composeTranspondView(state, t, false));
  }

  function ensureTranspondHandle(
    state: SessionState,
    t: ScheduledTranspond,
  ): Promise<StreamingTextHandle> {
    if (t.streamingHandle) return Promise.resolve(t.streamingHandle);
    if (t.streamingHandlePromise) return t.streamingHandlePromise;
    if (!richIm) return Promise.reject(new Error('rich output is not available'));
    t.streamingHandlePromise = (async () => {
      const { userId, scopeKey, makerSession } = state;
      const handle = await richIm.startStreamingText(userId, undefined, {
        threadTs: scopeKey,
        ...(t.finalRouteCurrent ? { activeOnly: true } : {}),
        ...(t.origin?.kind === 'scheduler' && isFeishuGroupTopic(userId) ? {
          readTopicBindingCreatedAt: async () => {
            const appId = adapter.replyFileTransport?.().getBotAppId();
            if (appId) return readTopicBindingCreatedAt(makerSession.id, appId, userId);
          },
          verifyGroupTopic: () => {
            if (sessionStates.get(makerSession.id) !== state || state.makerSession !== makerSession ||
                state.userId !== userId || state.scopeKey !== scopeKey || state.disposalIntent ||
                !(ownsChannelOutput(state) || state.attached)) throw new Error('CARD_ROUTE_CHANGED');
          },
        } : {}),
      });
      t.streamingHandle = handle;
      if (sessionStates.get(state.makerSession.id) !== state) handle.close();
      return handle;
    })();
    return t.streamingHandlePromise;
  }

  function clearTranspondTicker(t: ScheduledTranspond): void {
    if (t.activityTicker) {
      clearInterval(t.activityTicker);
      t.activityTicker = null;
    }
  }

  function refreshTranspondCard(state: SessionState): void {
    const t = state.scheduledTranspond;
    if (!t || !richIm || t.held) return;
    void ensureTranspondHandle(state, t)
      .then((h) => {
        if (state.scheduledTranspond === t) replaceTranspondStream(h, state, t);
      })
      .catch((err) => log.warn('transpond refresh failed (non-fatal)', err));
  }

  function refreshTranspondToolActivity(state: SessionState, turn: ScheduledTranspond): void {
    if (state.scheduledTranspond !== turn || !richIm || turn.held) return;
    if (!turn.activityTicker) {
      turn.activityTicker = setInterval(() => {
        replaceTranspondStream(turn.streamingHandle, state, turn);
      }, ACTIVITY_TICK_MS);
    }
    refreshTranspondCard(state);
  }

  async function seedTranspondPlanHistory(
    state: SessionState,
    turn: ScheduledTranspond,
  ): Promise<void> {
    const sessionId = state.makerSession.id;
    try {
      const rows = await enqueueDurableWrite(sessionId, `plan-reconcile-read:${sessionId}`, () =>
        listMessagesForAgentHandoff(sessionId, 1000),
      );
      if (sessionStates.get(sessionId) !== state) return;
      const hadPlan = turn.activity.plan.length > 0;
      seedActivityPlanHistory(turn.activity, toPlanSourceMessages(rows));
      if (hadPlan || turn.activity.plan.length > 0) refreshTranspondToolActivity(state, turn);
    } catch (err) {
      log.warn('transpond plan history preload failed (non-fatal)', err);
    }
  }

  function transpondScheduledEvent(state: SessionState, event: AgentEvent): void {
    if (state.mirrorLocalTurn && event.type !== 'text' && event.type !== 'done' && event.type !== 'error') return;
    if (event.type === 'status') {
      if (state.scheduledTranspond) {
        applyStatusTokenRate(state.scheduledTranspond.activity, event.data);
      } else {
        const running = (event.data as { isRunning?: unknown } | null)?.isRunning !== false;
        state.pendingTranspondTokenRate = running
          ? tokenRateFromStatus(event.data, state.pendingTranspondTokenRate)
          : null;
      }
      return;
    }
    if (event.type === 'done' && isTurnContinuationBoundaryEvent(event)) return;
    if (!['text', 'tool_use', 'tool_result_full', 'done', 'error'].includes(event.type)) return;
    if (!state.scheduledTranspond) {
      const origin = event.turnOrigin;
      state.scheduledTranspond = {
        silentStopSettleUnsub: null,
        header: origin?.kind === 'scheduler'
          ? ui.agent.scheduledTaskHeader(origin.scheduleName ?? null)
          : null,
        origin,
        finalRouteCurrent: state.finalRouteCurrent,
        held: !!state.finalRouteCurrent || isSilencedTurnEvent(state.makerSession.id, event),
        activity: createTurnActivity(Date.now()),
        planHistoryReady: null,
        activityTicker: null,
        sentStructuredPlan: false,
        buffer: '',
        mediaAbsPaths: [],
        deliveredArtifacts: { markers: new Set(), absPaths: new Set() },
        streamingHandle: null,
        streamingHandlePromise: null,
      };
      setActivityTokenRate(state.scheduledTranspond.activity, state.pendingTranspondTokenRate);
      state.pendingTranspondTokenRate = null;
    }
    const t = state.scheduledTranspond;
    switch (event.type) {
      case 'tool_result_full': {
        const resultData = event.data as { toolUseId?: unknown; fullText?: unknown } | null;
        if (
          resultData &&
          typeof resultData.fullText === 'string' &&
          applyToolResultToActivity(
            t.activity,
            typeof resultData.toolUseId === 'string' ? resultData.toolUseId : undefined,
            resultData.fullText,
          )
        ) {
          refreshTranspondToolActivity(state, t);
        }
        if (state.makerSession.remoteHostId) return;
        const paths = collectToolResultImages(t, event);
        if (paths.length && richIm && !t.held) {
          void ensureTranspondHandle(state, t).catch((err) => log.warn('transpond media failed (non-fatal)', err));
        }
        return;
      }
      case 'text': {
        const data = event.data as { text?: string; isFinal?: boolean } | null;
        if (!data || typeof data.text !== 'string') return;
        if (data.isFinal) t.buffer = data.text;
        else t.buffer += data.text;
        markActivityWriting(t.activity);
        refreshTranspondCard(state);
        return;
      }
      case 'tool_use': {
        const data = event.data as {
          toolName?: unknown;
          toolUseId?: unknown;
          input?: unknown;
        } | null;
        if (!data || typeof data.toolName !== 'string') return;
        const toolUseId = typeof data.toolUseId === 'string' ? data.toolUseId : undefined;
        if (
          !t.planHistoryReady &&
          ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'].includes(data.toolName)
        ) {
          t.planHistoryReady = seedTranspondPlanHistory(state, t);
        }
        if (pushToolStep(t.activity, data.toolName, data.input, toolUseId)) {
          refreshTranspondToolActivity(state, t);
        }
        return;
      }
      case 'done':
        if ((event.data as { silentStop?: boolean } | null)?.silentStop === true) {
          if (state.mirrorLocalTurn) {
            state.scheduledTranspond = null;
            clearSilentStopSettleWait(t);
            clearTranspondTicker(t);
            clearRunningIndicators(t.activity);
            t.streamingHandle?.close();
            return;
          }
          waitForSilentStopSettled(state, t, (reason) => {
            if (state.scheduledTranspond !== t) return;
            void finalizeTranspond(
              state,
              reason === 'exhausted' ? terminalErrorText({ reason: 'silent-stop-exhausted' }) : null,
            );
          });
          return;
        }
        return void finalizeTranspond(state, null, event);
      case 'error':
        if (isTerminalAgentErrorEvent(event)) {
          return void finalizeTranspond(state, event);
        }
        {
          const notice = turnRetryNotice(event.data, { channel });
          if (notice !== null && setActivityNotice(t.activity, notice)) {
            replaceTranspondStream(t.streamingHandle, state, t);
          }
        }
        return;
      default:
        return;
    }
  }

  async function finalizeTranspond(state: SessionState, failure: string | AgentEvent | null, completion?: AgentEvent): Promise<void> {
    const deliveryGeneration = captureImAccountGeneration();
    const t = state.scheduledTranspond;
    if (!t) return;
    const mirrorLocal = state.mirrorLocalTurn;
    state.scheduledTranspond = null;
    const silenced = !failure && state.botLane !== 'channel' &&
      isSilencedTurnEvent(state.makerSession.id, completion ?? { turnOrigin: t.origin });
    state.pendingTranspondFinals += 1;
    clearSilentStopSettleWait(t);
    clearTranspondTicker(t);
    clearRunningIndicators(t.activity);
    const completionData = completion?.data as {
      cancelled?: unknown;
      stopReason?: unknown;
      plan?: unknown;
    } | null | undefined;
    const aborted = completionData?.cancelled === true || completionData?.stopReason === 'cancelled';
    if (aborted) clearRunningIndicators(t.activity);
    const completionPlan = completionData?.plan;
    if (Array.isArray(completionPlan)) applyPlanTerminalSnapshot(t.activity, completionPlan);
    try {
      if (mirrorLocal) {
        if (failure || aborted) return;
        const body = composeOutboundBody(t.buffer, true).trim();
        if (!body) return;
        const peerId = state.userId;
        const threadTs = state.scopeKey;
        if (sessionStates.get(state.makerSession.id) !== state) return;
        if (t.finalRouteCurrent && !(await t.finalRouteCurrent())) return;
        if (sessionStates.get(state.makerSession.id) !== state) return;
        try {
          const sent = await im.sendMarkdownText(peerId, body, { threadTs });
          if (sent && typeof sent === 'object' && 'ok' in sent && sent.ok === false) return;
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error
            && typeof (error as { code?: unknown }).code === 'string'
            && /^[A-Za-z0-9_.:-]{1,64}$/.test((error as { code: string }).code)
            ? (error as { code: string }).code : 'SEND_FAILED';
          log.warn(`mirrored local reply send failed (non-fatal): ${code}`);
        }
        return;
      }
      let errMsg: string | null = null;
      if (failure && typeof failure !== 'string') {
        const engine = state.providerId === undefined && state.makerSession.agentKind === 'acp'
          ? await readLocalSignInEngineAsync(state)
          : readLocalSignInEngineForSession(state);
        errMsg = actionRequiredNotice(failure.data, engine)
          ?? (engine ? subscriptionAccountErrorNotice(failure.data, engine) : null)
          ?? terminalErrorText(failure.data);
      } else {
        errMsg = failure;
      }
      if (silenced && !t.streamingHandlePromise) return;
      if (t.planHistoryReady) await t.planHistoryReady;
      if (sessionStates.get(state.makerSession.id) !== state) return;
      if (
        !t.buffer.trim() && t.mediaAbsPaths.length === 0 && !errMsg &&
        t.activity.plan.length === 0
      ) {
        if (t.streamingHandlePromise) await t.streamingHandlePromise;
        if (sessionStates.get(state.makerSession.id) === state) {
          await t.streamingHandle?.finalize('');
        }
        return;
      }
      if (!errMsg && output.kind === 'chunked-text' && t.origin?.kind === 'scheduler') {
        const notification = adapter.scheduledNotificationText?.(t.buffer);
        if (notification === null) return;
        if (notification !== undefined) {
          t.buffer = notification;
          t.header = null;
        }
      }
      const projectedBody = composeOutboundBody(t.buffer, true);
      let unsentTextImages = 0;
      const unsentTextPaths = new Set<string>();
      if (output.kind === 'chunked-text' && !state.makerSession.remoteHostId && projectedBody.includes('![')) {
        const materialized = await materializeLocalMarkdownImages({
          text: projectedBody, workingDir: state.workingDir, sessionId: state.makerSession.id,
          maxImages: 4, existingAbsPaths: t.mediaAbsPaths, separateUnsentCount: true,
        });
        t.buffer = materialized.text;
        for (const absPath of materialized.absPaths) {
          if (isDeliveredArtifact(t, absPath)) continue;
          if (!t.mediaAbsPaths.includes(absPath)) t.mediaAbsPaths.push(absPath);
        }
        unsentTextImages = materialized.unsentImages ?? 0;
        for (const absPath of materialized.unsentAbsPaths ?? []) unsentTextPaths.add(absPath);
        if (unsentTextImages > 0 && t.mediaAbsPaths.length === 0) {
          t.buffer = withUnsentImagesNotice(t.buffer, unsentTextImages);
          unsentTextImages = 0;
        }
      } else if (output.kind === 'rich-card' && !state.makerSession.remoteHostId && projectedBody.includes('![')) {
        t.buffer = await materializeLocalMarkdownImageRefs({ text: projectedBody, sessionId: state.makerSession.id })
          .catch(() => projectedBody);
      }
      if (sessionStates.get(state.makerSession.id) !== state) return;
      const fallbackPlan =
        errMsg || aborted || (!t.buffer.trim() && unsentTextImages === 0) ? buildPlanSnapshot(t.activity) : null;
      const structuredTranspondPlan =
        fallbackPlan && channel === 'feishu' ? fallbackPlan : null;
      const planMarkdown =
        fallbackPlan && !structuredTranspondPlan ? renderPlanMarkdown(fallbackPlan) : null;
      const base = composeTranspondView(
        state,
        t,
        true,
        planMarkdown ? { planMarkdown } : undefined,
      );
      const body = errMsg ? [base, ui.agent.runtimeError(errMsg)].filter(Boolean).join('\n\n') : base;
      const routeStillCurrent = async (): Promise<boolean> => {
        if (sessionStates.get(state.makerSession.id) !== state) return false;
        if (!t.finalRouteCurrent) return true;
        return await t.finalRouteCurrent() && sessionStates.get(state.makerSession.id) === state;
      };
      if (!await routeStillCurrent()) return;
      if (output.kind === 'chunked-text') {
        const trimmedBody = (channel === 'imessage' ? markdownToBlueBubblesText(body) : body).trim();
        if (trimmedBody && !(channel === 'imessage' && trimmedBody === 'NO_REPLY')) {
          const sent = await im.sendMarkdownText(state.userId, body, { threadTs: state.scopeKey });
          if (sent && typeof sent === 'object' && 'ok' in sent && sent.ok === false) return;
        }
        let unsentImages = unsentTextImages + t.mediaAbsPaths.slice(4).filter((absPath) => !unsentTextPaths.has(absPath)).length;
        const reportUnsentImages = async () => {
          if (unsentImages > 0 && await routeStillCurrent()) {
            await im.sendMarkdownText(state.userId, imText('imBot.text.shared.images.notSent', { count: unsentImages }), {
              threadTs: state.scopeKey,
            });
          }
        };
        try {
          for (const absPath of t.mediaAbsPaths.slice(0, 4)) {
            if (!await routeStillCurrent()) return;
            const sent = await im.sendFile(state.userId, absPath, undefined, { threadTs: state.scopeKey });
            if (!sent.ok && channel === 'imessage' && t.finalRouteCurrent) return;
            if (!sent.ok && sent.reason !== 'SEND_FAIL' && !unsentTextPaths.has(absPath)) unsentImages += 1;
          }
        } catch (error) {
          await reportUnsentImages().catch(() => log.warn('unsent image notice failed'));
          throw error;
        }
        await reportUnsentImages();
        return;
      }
      const handle = await ensureTranspondHandle(state, t);
      if (sessionStates.get(state.makerSession.id) !== state) return;
      for (const absPath of t.mediaAbsPaths) {
        if (!isDeliveredArtifact(t, absPath)) handle.addExtraImageAbsPath?.(absPath);
      }
      const transpondProcess =
        !errMsg && !aborted && channel === 'feishu' && t.activity.plan.length > 0
          ? buildActivityRecord(t.activity, Date.now())
          : null;
      if (transpondProcess) await handle.finalize(body, { process: transpondProcess });
      else if (structuredTranspondPlan) await handle.finalize(body, { plan: structuredTranspondPlan });
      else await handle.finalize(body);
    } catch (err) {
      if (!mirrorLocal && deliveryGeneration !== null && isImAccountGenerationCurrent(deliveryGeneration) &&
          sessionStates.get(state.makerSession.id) === state) {
        try { await adapter.reportDeliveryFailure?.(state.makerSession.id); }
        catch { log.warn('channel delivery failure notice could not be persisted'); }
      }
      if (mirrorLocal) log.warn('mirrored local reply finalize failed (non-fatal)');
      else log.warn(
        `transpond finalize failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      state.pendingTranspondFinals -= 1;
      if (sessionStates.get(state.makerSession.id) === state) {
        maybeDispatchNextQueued(state, state.userId);
      }
    }
  }

  function markAttachedImTurnHeadlessDispatched(
    turn: TurnState,
    sessionId: string,
    attached: boolean,
  ): boolean {
    if (!attached) return true;
    if (turn.headlessSetupClosed) return false;
    turn.releaseHeadlessSetupTurn ??= beginHeadlessGhostSetupTurn(sessionId);
    return true;
  }

  function releaseAttachedImTurnHeadless(turn: TurnState): void {
    if (turn.headlessSetupClosed) return;
    turn.headlessSetupClosed = true;
    const release = turn.releaseHeadlessSetupTurn;
    turn.releaseHeadlessSetupTurn = null;
    release?.();
  }

  function releaseTurnInteractionRoute(turn: TurnState, reason: string): void {
    clearPendingInteractionNotices(turn);
    turn.pendingGroupPermissions?.clear();
    const releaseGroupHistoryAccess = turn.groupHistoryAccessRelease;
    turn.groupHistoryAccessRelease = null;
    releaseGroupHistoryAccess?.();
    const releaseChannelToolScope = turn.channelToolScopeRelease;
    turn.channelToolScopeRelease = null;
    releaseChannelToolScope?.();
    const lease = turn.interactionRouteLease;
    turn.interactionRouteLease = null;
    lease?.release(reason);
    const releaseHostLease = turn.hostTurnLeaseRelease;
    turn.hostTurnLeaseRelease = null;
    releaseHostLease?.();
    const releaseGuestMemoryGuard = turn.guestMemoryGuardRelease;
    turn.guestMemoryGuardRelease = null;
    releaseGuestMemoryGuard?.();
  }

  function dropInteractionCard(requestId: string, reason: string): boolean {
    const cancelled = cancelPending(requestId, reason);
    if (!cancelled) return false;
    expireInteractionCard(requestId, cancelled.messageId);
    return true;
  }

  function expireInteractionCard(requestId: string, messageId: string): void {
    const notice = adapter.interactionExpiredNotice;
    if (!notice || !richIm) return;
    const im = richIm;
    let cancelled = false;
    const done = enqueueAskCardPatch(requestId, async () => {
      if (cancelled) return;
      try {
        await im.updateInteractiveCard(messageId, cards.buildResolvedCard(notice));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn(`dropped interaction card cleanup failed (non-fatal): ${msg}`);
      }
    });
    const expiration = { done, cancel: () => { cancelled = true; } };
    cardExpirations.add(expiration);
    void done.then(() => cardExpirations.delete(expiration));
  }

  async function drainCardExpirations(): Promise<void> {
    const pending = [...cardExpirations];
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(pending.map(({ done }) => done)),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            log.warn('interaction card cleanup timed out (non-fatal)');
            resolve();
          }, 1000);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      for (const expiration of pending) {
        expiration.cancel();
        cardExpirations.delete(expiration);
      }
    }
  }

  function settleTurnTerminal(turn: TurnState): void {
    const resolve = turn.resolveTerminal;
    if (!resolve) return;
    turn.resolveTerminal = null;
    resolve({
      kind: turn.terminalKind,
      text: turn.presenter.wholeText(),
      completedAt: Date.now(),
      ...(turn.terminalErrorCode ? { errorCode: turn.terminalErrorCode } : {}),
    });
  }

  function beginOutboundTurnFor(turn: TurnState): void {
    if (turn.outboundTurnToken !== null || !richIm?.beginOutboundTurn) return;
    try {
      turn.outboundTurnToken = richIm.beginOutboundTurn(turn.userId, turn.userMessageId ?? undefined);
    } catch (err) {
      log.warn(
        `beginOutboundTurn failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function endOutboundTurnFor(turn: TurnState): void {
    stopTypingFor(turn);
    const token = turn.outboundTurnToken;
    if (token === null) return;
    turn.outboundTurnToken = null;
    try {
      richIm?.endOutboundTurn?.(token);
    } catch (err) {
      log.warn(
        `endOutboundTurn failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function buildImAutoReviewSendOptions(...args: Parameters<typeof buildImAutoReviewSendOptionsImpl>) {
    const result = buildImAutoReviewSendOptionsImpl(...args);
    if (args[4]) startTypingFor(args[2].turn);
    return result;
  }

  function startTypingFor(turn: TurnState): void {
    if (turn.typingStarted || !im.setTyping) return;
    turn.typingStarted = true;
    void im.setTyping(turn.userId, true).catch(() => {});
  }

  function stopTypingFor(turn: TurnState): void {
    if (!turn.typingStarted) return;
    turn.typingStarted = false;
    void im.setTyping?.(turn.userId, false).catch(() => {});
  }

  function completeTurnCallback(turn: TurnState): void {
    endOutboundTurnFor(turn);
    releaseTurnInteractionRoute(turn, 'turn_terminal');
    releaseAttachedImTurnHeadless(turn);
    void cancelAckReaction(turn, { terminal: true });
    invokeTurnCompleteCallback(turn);
  }

  function invokeTurnCompleteCallback(turn: TurnState): void {
    if (!turn.onTurnComplete) return;
    const cb = turn.onTurnComplete;
    turn.onTurnComplete = null;
    try {
      cb();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`onTurnComplete threw (non-fatal): ${msg}`);
    }
  }

  async function completeTurnCallbackAfterAck(turn: TurnState): Promise<void> {
    endOutboundTurnFor(turn);
    releaseTurnInteractionRoute(turn, 'turn_not_dispatched');
    releaseAttachedImTurnHeadless(turn);
    await waitForAckCleanupBounded(cancelAckReaction(turn));
    invokeTurnCompleteCallback(turn);
    if (turn.overloadRetryItem?.groupParent) settleTurnTerminal(turn);
  }

  async function waitForAckCleanupBounded(cleanup: Promise<void>): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        cleanup,
        new Promise<void>((resolve) => {
          timeoutId = setTimeout(resolve, PRE_DISPATCH_ACK_CLEANUP_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  async function readLocalSignInEngineAsync(state: SessionState, session = state.makerSession) {
    if (session.agentDeviceId || session.remoteHostId) return undefined;
    if (state.providerId === undefined && session.agentKind === 'acp') {
      const rowId = session.id;
      const persisted = await repo.peekSessionById(rowId).catch(() => null);
      const dbRow = persisted
        ? null
        : await getDbClient()
            .drizzle.select({ providerId: sessionsTable.providerId })
            .from(sessionsTable)
            .where(eq(sessionsTable.id, rowId))
            .limit(1)
            .then((rows) => rows[0] ?? null)
            .catch(() => null);
      const providerId = persisted?.providerId ?? dbRow?.providerId ?? null;
      if (sessionStates.get(rowId) === state && state.providerId === undefined) {
        state.providerId = providerId;
      }
      return readLocalSignInEngine({
        providerId,
        remoteHostId: session.remoteHostId,
        agentDeviceId: session.agentDeviceId,
      });
    }
    return readLocalSignInEngineForSession(state, session);
  }

  async function formatPersonalImFailureMessage(
    errData: unknown,
    sessionId: string,
    fallback?: { modelLabel?: string | null; agentDeviceId?: string | null },
    engine?: ReturnType<typeof readLocalSignInEngine>,
  ): Promise<string | null> {
    const needsContext = isQuotaExhaustionFailure(errData) || isRemoteAgentFailure(errData);
    const context = needsContext ? await resolveSessionErrorContext(sessionId) : {};
    let fallbackDeviceLabel: string | null = null;
    if (!context.deviceLabel && fallback?.agentDeviceId && !isProviderShareAgentDeviceId(fallback.agentDeviceId)) {
      try {
        fallbackDeviceLabel = readImRuntimePorts().resolveDeviceName(fallback.agentDeviceId);
      } catch {
        fallbackDeviceLabel = null;
      }
    }
    const noticeOptions: QuotaFailureNoticeOptions = {
      ...context,
      ...(!context.modelLabel && fallback?.modelLabel ? { modelLabel: fallback.modelLabel } : {}),
      ...(fallbackDeviceLabel ? { deviceLabel: fallbackDeviceLabel } : {}),
      botLabel: [
        imText('imBot.text.shared.turn.personalBotLabel', { channel: channel === 'telegram' ? 'Telegram' : channel }),
        adapter.getBotDisplayName?.(),
      ].filter(Boolean).join(' · '),
      surface: 'personal',
      supportsModelCommand: richIm !== null,
    };
    return terminalErrorNotice(errData, noticeOptions, engine);
  }

  async function handleSendPreDispatchFailure(
    state: SessionState,
    userId: string,
    failure: {
      claimSettled?: boolean;
      turn: TurnState;
      source: string;
      reason: string;
      context: string;
      error?: SanitizedSendOutcomeError;
      rawError?: unknown;
      category?: string;
      recordFailure?: boolean;
      diagnostic?: 'acp-image-prompt-too-large';
      localizedError?: string;
      onEarlyReject?: (reason: string, text: string) => Promise<boolean> | boolean;
    },
  ): Promise<void> {
    const item = failure.turn.overloadRetryItem;
    if (!failure.claimSettled && item?.claim?.phase === 'settled') return;
    const claimed = item?.claim?.phase === 'claimed';
    userId = failure.turn.userId;
    log.error(`${channel} session send failed before dispatch`, {
      kind: 'session-dispatch',
      source: failure.source,
      owner: `${channel}-im`,
      entrypoint: `${channel}.runAgentTurn`,
      sessionId: hashLogSessionId(state.makerSession.id),
      agentKind: state.makerSession.agentKind,
      action: 'send-user-message',
      reason: failure.reason,
      context: failure.context,
      ...(failure.category && failure.category !== failure.reason ? { category: failure.category } : {}),
      ...(failure.diagnostic ? { diagnostic: failure.diagnostic } : {}),
      ...(failure.error ? { error: failure.error } : {}),
    });
    const index = state.queue.indexOf(failure.turn);
    if (index >= 0) {
      state.queue.splice(index, 1);
    }
    failure.turn.done = true;
    clearActivityTicker(failure.turn);
    if (!failure.turn.streamingHandle && failure.turn.streamingHandlePromise) {
      try {
        await failure.turn.streamingHandlePromise;
      } catch {
      }
    }
    const engine = state.providerId === undefined && state.makerSession.agentKind === 'acp'
      ? await readLocalSignInEngineAsync(state)
      : readLocalSignInEngineForSession(state);
    if (failure.recordFailure && !claimed) {
      await recordDispatchError(
        state.makerSession.id, failure.source, failure.category ?? failure.reason,
        failure.rawError, failure.turn.recordTopicError, engine,
      );
    }
    if (claimed && failure.turn.queueMode === 'external') {
      if (!settleClaim(item, failure.reason)) return;
      await completeTurnCallbackAfterAck(failure.turn);
    } else if (!claimed) {
      await completeTurnCallbackAfterAck(failure.turn);
    }
    if (failure.turn.queueMode === 'internal') {
      let deliveryStage:
        | 'prepare_notice'
        | 'early_reject'
        | 'chunked_commit_final'
        | 'rich_card_commit_final'
        | 'stream_finalize'
        | 'send_text' = 'prepare_notice';
      try {
        const policyUnsupported = failure.reason.startsWith('TURN_PERMISSION_POLICY_UNSUPPORTED');
        const [, unsupportedKind = '', rejectedMode = ''] = failure.reason.split(':');
        const unsupportedCopy =
          unsupportedKind === 'agent'
            ? adapter.ui.error?.agentUnsupported
            : adapter.ui.error?.permissionModeUnsupported;
        const movedNotice = taskMoveImNotice(state.makerSession.id);
        const friendlyError =
          !movedNotice && !policyUnsupported && failure.rawError !== undefined
            ? await formatPersonalImFailureMessage(
              failure.rawError, state.makerSession.id, undefined, engine,
            ).catch(() => null)
            : null;
        const message = movedNotice
          ?? (policyUnsupported && unsupportedCopy
            ? typeof unsupportedCopy === 'function'
              ? unsupportedCopy(rejectedMode)
              : unsupportedCopy
            : friendlyError ?? (failure.localizedError
              ? imText('imBot.text.shared.turn.error', { message: failure.localizedError })
              : failure.recordFailure || failure.reason === 'unknown_startup_failure'
                ? dispatchFailureNotice(failure.category ?? failure.reason)
                : imText('imBot.text.shared.turn.agentStartFailed', { reason: failure.reason })));
        if (claimed) {
          if (!settleClaim(item, failure.reason, message, Boolean(failure.recordFailure && failure.turn.recordTopicError))) return;
          await completeTurnCallbackAfterAck(failure.turn);
        }
        deliveryStage = 'early_reject';
        const consumed =
          (await failure.onEarlyReject?.(failure.reason, message)) ?? false;
        if (!consumed) {
          if (failure.turn.groupTrigger && !failure.turn.streamingHandle) {
            await sendTextClaimingOpener(userId, message, failure.turn);
          } else if (
            output.kind === 'chunked-text' &&
            failure.turn.chunkedReplyBegun
          ) {
            deliveryStage = 'chunked_commit_final';
            await output.commitFinal({
              userId,
              text: message,
              terminal: 'error',
              threadTs: failure.turn.scopeKey,
              errorCode: failure.reason,
            });
          } else if (output.kind === 'rich-card' && output.commitFinal && failure.turn.streamingHandle && failure.turn.userMessageId) {
            deliveryStage = 'rich_card_commit_final';
            failure.turn.streamingHandle.close();
            await output.commitFinal({
              userId,
              text: message,
              terminal: 'error',
              errorCode: failure.reason,
              inputMessageId: failure.turn.userMessageId,
              progressMessageId: failure.turn.streamingHandle.messageId,
              mediaAbsPaths: failure.turn.mediaAbsPaths,
              allowedFileRoots: failure.turn.allowedFileRoots,
              threadTs: failure.turn.scopeKey,
            });
          } else if (failure.turn.streamingHandle) {
            deliveryStage = 'stream_finalize';
            await finalizeTurnStream(failure.turn, message, undefined, { rethrow: true });
          } else {
            deliveryStage = 'send_text';
            await sendTextClaimingOpener(userId, message, failure.turn.scopeKey);
          }
        }
        await sendPermissionModeFixCardIfApplicable(
          state.makerSession.id,
          state.makerSession.agentKind,
          userId,
          policyUnsupported,
          unsupportedKind,
        );
      } catch (deliveryErr) {
        log.warn('pre-dispatch failure notice delivery failed', {
          operation: 'im.pre_dispatch_failure_notice',
          stage: deliveryStage,
          diagnosticCode: classifyPreDispatchNoticeDeliveryErrorCode(deliveryErr),
          channel,
          sessionId: hashLogSessionId(state.makerSession.id),
          failureReason: failure.reason,
        });
      }
    }
    if (finishDeferredDetachIfIdle(state)) return;
    maybeDispatchNextQueued(state, userId);
  }

  async function sendPermissionModeFixCardIfApplicable(
    sessionId: string,
    fixAgentKind: MakerSession['agentKind'],
    userId: string,
    policyUnsupported: boolean,
    unsupportedKind: string,
  ): Promise<void> {
    if (
      !policyUnsupported ||
      unsupportedKind !== 'mode' ||
      fixAgentKind === 'acp' ||
      !adapter.ui.cards.permissionModeFix ||
      output.kind !== 'rich-card' ||
      !userId.startsWith('g/')
    ) {
      return;
    }
    try {
      const [{ readSessionTitle }] = await Promise.all([import('./controlProjects')]);
      let sessionTitle = '';
      try {
        sessionTitle = (await readSessionTitle(sessionId)) ?? '';
      } catch {
      }
      const fixSpec = cards.buildPermissionModeFixCard({
        sessionId,
        agentKind: fixAgentKind,
        sessionTitle: sessionTitle || sessionId.slice(-8),
      });
      await output.im.sendInteractiveCard(userId, fixSpec, { deliverToOwnerDm: true });
      log.info(
        `permissionModeFix card sent to owner DM for session=...${sessionId.slice(-8)}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`permissionModeFix card send failed (non-fatal): ${msg}`);
    }
  }

  async function finishOverloadTurnPolicyFailure(
    state: SessionState,
    userId: string,
    turn: TurnState,
    item: QueuedSend,
    reason: string,
    isStillCurrent: () => boolean,
  ): Promise<void> {
    const [, unsupportedKind = '', rejectedMode = ''] = reason.split(':');
    const unsupportedEngine = unsupportedKind === 'agent';
    const sessionId = state.makerSession.id;
    const fixAgentKind = state.makerSession.agentKind;
    const fixUserId = turn.userId;
    const movedNotice = taskMoveImNotice(sessionId);
    const unsupportedCopy = unsupportedEngine
      ? adapter.ui.error?.agentUnsupported
      : adapter.ui.error?.permissionModeUnsupported;
    const message = movedNotice ?? (unsupportedCopy
      ? (typeof unsupportedCopy === 'function' ? unsupportedCopy(rejectedMode) : unsupportedCopy)
      : dispatchFailureNotice(reason));
    turn.overloadRetryPending = true;
    if (
      turn.queueMode === 'internal'
      && !item.protectedContent
      && !turn.stopRequested
      && !state.disposalIntent
    ) {
      if (unsupportedEngine) {
        await recordDispatchError(sessionId, `${channel}-runner`, reason, undefined, turn.recordTopicError);
      } else if (turn.recordTopicError) {
        turn.recordTopicError(message);
      }
    }
    if (!isStillCurrent() || state.disposalIntent) return;
    await handleTurnErrorAsync(state, userId, { message: reason }, {
      displayMessage: message,
      terminalErrorCode: reason,
    });
    if (!state.disposalIntent) {
      await sendPermissionModeFixCardIfApplicable(sessionId, fixAgentKind, fixUserId, true, unsupportedKind);
    }
  }

  function buildSendContext(sessionId: string): string {
    return [
      `${channel}.runAgentTurn`,
      `sessionId=${hashLogSessionId(sessionId)}`,
      'action=send-user-message',
    ].join(' ');
  }

  function sessionUnavailable(reason: string): boolean {
    return SESSION_UNAVAILABLE_CODES.some(code => code === reason)
      || reason === 'SESSION_NOT_FOUND' || reason === 'SESSION_CLEANUP_PENDING';
  }

  async function rejectBeforeWiring(
    args: Parameters<typeof dispatchAgentTurnInternal>[0],
    target: RouteTarget,
    err: unknown,
    source: string,
    isCurrent: () => boolean,
  ): Promise<ImTurnDispatch> {
    const { row, scopeKey } = target;
    const normalized = normalizeSendError(err, source);
    recordImStartupFailure(row.id, 'im.wire.reject', err, { reason: normalized.reason });
    const engine = readLocalSignInEngine(row);
    const friendly = await formatPersonalImFailureMessage(err, row.id, {
      modelLabel: row.model, agentDeviceId: row.agentDeviceId,
    }, engine);
    if (!isCurrent()) return { kind: 'rejected', reason: 'aborted' };
    const unavailable = sessionUnavailable(normalized.reason) || normalized.reason === 'SESSION_RUNNING';
    const topic = isFeishuGroupTopic(args.userId) && !args.notificationSessionId;
    if (source === 'session.wire' && !friendly && unavailable && !topic) throw err;
    const { reason, text } = formatPreDispatchRejection(err, normalized, engine);
    const notice = friendly ?? (unavailable ? ui.agent.sendInternalError(reason) : text);
    const stage = source === 'session.wire' ? 'session wiring'
      : source === 'companion.prepareSend' ? 'companion preparation' : 'session preparation';
    log.error(`${channel} ${stage} failed before dispatch`, {
      kind: 'session-dispatch', source, sessionId: hashLogSessionId(row.id), reason, error: normalized.error,
    });
    if (!args.protectedContent && !unavailable) await recordDispatchError(row.id, source, reason, err, args.recordTopicError, engine);
    if (!isCurrent()) return { kind: 'rejected', reason: 'aborted' };
    if (args.queueMode === 'internal') {
      try {
        const consumed = await args.onEarlyReject?.(reason, notice);
        if (!consumed) await sendTextClaimingOpener(args.userId, notice, scopeKey);
      } catch {}
    }
    return { kind: 'rejected', reason, ...(!unavailable || friendly || topic ? { notice } : {}) };
  }

  function dispatchFailureNotice(reason: string): string {
    return imText('imBot.text.shared.turn.dispatchFailed', {
      reason: reason === 'unknown_startup_failure' ? imText('ccAgent.common.unknownError') : reason,
    });
  }

  async function recordDispatchError(
    sessionId: string,
    source: string,
    reason: string,
    error: unknown,
    recordTopicError?: RecordTopicError,
    engine?: ReturnType<typeof readLocalSignInEngine>,
  ): Promise<void> {
    try {
      const remoteCode = extractRemoteAgentErrorCode(error);
      const policyNotice = reason.startsWith('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:')
        ? adapter.ui.error?.agentUnsupported : undefined;
      const message = policyNotice ?? terminalErrorNotice(readAcpStartupActionRequired(error) ?? (remoteCode ? `[${remoteCode}]` : error), {
        surface: 'personal', supportsModelCommand: richIm !== null,
      }, engine) ?? dispatchFailureNotice(reason);
      if (recordTopicError) return recordTopicError(message, { source, reason });
      await runtime.persistDispatchError(sessionId, { source, reason, message });
    } catch {
      log.warn('IM dispatch error could not be persisted', { sessionId: hashLogSessionId(sessionId), source, reason });
    }
  }

  function formatPreDispatchRejection(
    err: unknown,
    normalized: { source: string; reason: string; error: SanitizedSendOutcomeError },
    engine?: ReturnType<typeof readLocalSignInEngine>,
  ): { reason: string; text: string; localizedError?: string } {
    const actionRequired = readAcpStartupActionRequired(err);
    if (actionRequired) {
      const localizedError = actionRequiredNotice(actionRequired, engine) ?? actionRequired.message;
      return {
        reason: ACP_ACTION_REQUIRED_REASON,
        text: imText('imBot.text.shared.turn.error', { message: localizedError }),
        localizedError,
      };
    }
    const localizedError = subscriptionAccountErrorNotice(err, engine);
    if (localizedError) {
      const rawMessage = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
      const code = parseAgentErrorCode(rawMessage)?.code;
      return {
        reason: isAmbiguousLegacySubscriptionError(rawMessage) ? 'subscription_account_error'
          : isAcpSignInRequiredStartupError(rawMessage) ? 'sign_in_required'
          : code?.startsWith('REMOTE_') ? normalized.reason : code ?? 'subscription_account_unavailable',
        text: imText('imBot.text.shared.turn.error', { message: localizedError }),
        localizedError,
      };
    }
    return {
      reason: normalized.reason,
      text: dispatchFailureNotice(normalized.reason),
    };
  }

  async function tryColdPreDispatchRecovery(
    sessionId: string,
    err: unknown,
    opts: { hasImages: boolean; allowAccountSwitch: boolean; isCurrent?: () => boolean },
  ): Promise<{ kind: 'switched'; notice: string } | { kind: 'account-switched' } | { kind: 'none' }> {
    if (opts.isCurrent?.() === false || readAcpStartupActionRequired(err) || !isPreDispatchFallbackCandidateError(err)) return { kind: 'none' };
    const allowPoolSwitch = opts.allowAccountSwitch && isPreDispatchAccountSwitchError(err);
    const [modelGroupAutoSwitch, botFallback, canSwitchAccount] = await Promise.all([
      deps.canUseModelGroupOverloadFallback
        ? deps.canUseModelGroupOverloadFallback(sessionId).catch(() => false)
        : Promise.resolve(false),
      deps.canUseBotRuntimeFallback
        ? deps.canUseBotRuntimeFallback(sessionId).catch(() => false)
        : Promise.resolve(false),
      allowPoolSwitch && deps.canSwitchAccount && deps.prepareUnhealthySession
        ? deps.canSwitchAccount(sessionId).catch(() => false)
        : Promise.resolve(false),
    ]);
    if (opts.isCurrent?.() === false) return { kind: 'none' };
    if (modelGroupAutoSwitch && deps.tryModelGroupOverloadFallback) {
      const decision = decideChannelFallbackRecovery({
        errorData: err,
        sameSourceAttempt: 0,
        totalAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: true,
        botFallback,
        fromStartupFailure: true,
      });
      if (decision.action === 'switch-model-group') {
        try {
          const fallbackResult = await deps.tryModelGroupOverloadFallback(sessionId, {
            hasImages: opts.hasImages,
            accountUnavailable: decision.accountUnavailable,
            locationUnavailable: decision.locationUnavailable,
            providerGroupExhausted: decision.providerGroupExhausted,
            fallbackReason: decision.cause,
            allowBotFallback: decision.allowBotFallback,
            isCurrent: opts.isCurrent,
          });
          if (fallbackResult.outcome === 'switched') {
            return {
              kind: 'switched',
              notice: formatChannelSourceSwitchNotice(fallbackResult.sourceSwitch, decision.cause),
            };
          }
        } catch (fallbackErr) {
          if (isImAccountScopeClosedError(fallbackErr)) throw fallbackErr;
          log.warn(
            `[${channel}/turn] cold preparation Smart Routing fallback failed`, { reason: normalizeSendError(fallbackErr).reason },
          );
        }
      }
      return { kind: 'none' };
    }
    if (canSwitchAccount && deps.prepareUnhealthySession) {
      try {
        const switched = await deps.prepareUnhealthySession(sessionId);
        if (switched) return { kind: 'account-switched' };
      } catch (accountErr) {
        if (isImAccountScopeClosedError(accountErr)) throw accountErr;
        log.warn(
          `[${channel}/turn] cold preparation subscription account failover failed`, { reason: normalizeSendError(accountErr).reason },
        );
      }
    }
    if (opts.isCurrent?.() === false) return { kind: 'none' };
    if (botFallback && deps.tryModelGroupOverloadFallback) {
      const decision = decideChannelFallbackRecovery({
        errorData: err,
        sameSourceAttempt: 0,
        totalAttempt: 0,
        hasOutput: false,
        hadInTurnOverloadRetry: false,
        canSwitchAccount: false,
        modelGroupAutoSwitch: false,
        botFallback: true,
        fromStartupFailure: true,
      });
      if (decision.action === 'switch-model-group') {
        try {
          const fallbackResult = await deps.tryModelGroupOverloadFallback(sessionId, {
            hasImages: opts.hasImages,
            accountUnavailable: decision.accountUnavailable,
            locationUnavailable: decision.locationUnavailable,
            providerGroupExhausted: decision.providerGroupExhausted,
            fallbackReason: decision.cause,
            allowBotFallback: true,
            isCurrent: opts.isCurrent,
          });
          if (fallbackResult.outcome === 'switched') {
            return {
              kind: 'switched',
              notice: formatChannelSourceSwitchNotice(fallbackResult.sourceSwitch, decision.cause),
            };
          }
        } catch (fallbackErr) {
          if (isImAccountScopeClosedError(fallbackErr)) throw fallbackErr;
          log.warn(
            `[${channel}/turn] cold preparation companion fallback failed`, { reason: normalizeSendError(fallbackErr).reason },
          );
        }
      }
    }
    return { kind: 'none' };
  }

  function normalizeSendError(err: unknown, source = 'session.prepare'): {
    source: string;
    reason: string;
    error: SanitizedSendOutcomeError;
  } {
    const error = sanitizeSendOutcomeError(err);
    if (isSessionRunningError(err, error)) {
      return {
        source: 'session-state',
        reason: 'SESSION_RUNNING',
        error,
      };
    }
    return {
      source: err instanceof SessionCreationCleanupPendingError ? 'session-cleanup' : source,
      reason: err instanceof Error && 'code' in err && err.code === 'TURN_DISPATCH_UNCONFIRMED'
        ? 'TURN_DISPATCH_UNCONFIRMED'
        : error.errorCode ?? remoteAgentFailureLogReason(err)
        ?? (isQuotaExhaustionFailure(err) ? 'provider_quota_limit' : 'unknown_startup_failure'),
      error: error.errorName ? { ...error, errorName: 'Error', safeMessage: error.errorCode ?? 'Error' } : error,
    };
  }

  function isSessionRunningError(err: unknown, error: SanitizedSendOutcomeError): boolean {
    if (error.errorCode === 'SESSION_RUNNING') return true;
    return err instanceof Error && err.message.startsWith('SESSION_RUNNING:');
  }

  function patchedCardHandle(messageId: string): StreamingTextHandle {
    if (!richIm) throw new Error('rich output is not available');
    let closed = false;
    let buffer = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastPatchAt = 0;
    const flush = (): void => {
      timer = null;
      lastPatchAt = Date.now();
      void richIm.patchMarkdownCard(messageId, buffer);
    };
    const schedule = (): void => {
      if (closed || timer) return;
      const wait = Math.max(0, CARD_PATCH_THROTTLE_MS - (Date.now() - lastPatchAt));
      timer = setTimeout(flush, wait);
    };
    const cancel = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    return {
      messageId,
      append(delta: string): void {
        if (closed) return;
        buffer += delta;
        schedule();
      },
      replace(fullText: string): void {
        if (closed) return;
        buffer = fullText;
        schedule();
      },
      async finalize(finalText: string): Promise<void> {
        if (closed) return;
        closed = true;
        cancel();
        buffer = finalText;
        await richIm.patchMarkdownCard(messageId, finalText);
      },
      close(): void {
        closed = true;
        cancel();
      },
    };
  }

  function handleTextEvent(state: SessionState, turn: TurnState, event: AgentEvent): void {
    if (!turn.presenter.applyText(event)) return;
    const textData = event.data as { text?: unknown } | null;
    if (typeof textData?.text === 'string' && textData.text.trim().length > 0) {
      turn.hadOutput = true;
      state.hasObservedProgress = true;
    }
    void ensureStreamingHandle(turn).then((h) => replaceTurnStream(h, turn));
  }

  function ensureStreamingHandle(turn: TurnState): Promise<StreamingTextHandle | null> {
    if (turn.streamingHandle) return Promise.resolve(turn.streamingHandle);
    if (turn.streamingStartFailed || turn.streamingOutputInvalidated) return Promise.resolve(null);
    if (turn.streamingHandlePromise) return turn.streamingHandlePromise;
    turn.streamingHandlePromise = (async () => {
      try {
        const handle =
          output.kind === 'chunked-text'
            ? chunkedTextHandle(turn)
            : turn.outputCardMessageId
              ? patchedCardHandle(turn.outputCardMessageId)
              : await output.im.startStreamingText(turn.userId, undefined, {
                  threadTs: turn.scopeKey,
                  ...(turn.outboundTurnToken !== null ? { turn: turn.outboundTurnToken } : turn.groupTrigger ? { turn: turn.groupTrigger } : {}),
                });
        if (turn.streamingOutputInvalidated) {
          handle.close();
          return null;
        }
        turn.streamingHandle = handle;
        return handle;
      } catch (err) {
        turn.streamingStartFailed = true;
        turn.streamingOutputInvalidated ||=
          typeof err === 'object' && err !== null &&
          'code' in err && err.code === 'IM_OUTPUT_INVALIDATED';
        log.warn(
          `[${channel}/turn] initial streaming output start failed (phase=initial_stream_start): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        return null;
      }
    })();
    return turn.streamingHandlePromise;
  }

  function chunkedTextHandle(turn: TurnState): StreamingTextHandle {
    let closed = false;
    return {
      messageId: `chunked:${turn.turnId}`,
      append() {
      },
      replace() {
      },
      async finalize(finalText: string) {
        if (closed) return;
        closed = true;
        if (turn.commitChunkedFinal) {
          await turn.commitChunkedFinal({
            userId: turn.userId,
            text: finalText,
            terminal: turn.terminalKind,
            threadTs: turn.scopeKey,
            ...(turn.mediaAbsPaths.length > 0 ? { mediaAbsPaths: turn.mediaAbsPaths } : {}),
            ...(turn.unsentImagesReported ? { unsentImagesReported: true } : {}),
            allowedFileRoots: turn.allowedFileRoots,
            ...(turn.terminalErrorCode ? { errorCode: turn.terminalErrorCode } : {}),
          });
        }
      },
      addExtraImageAbsPath(absPath: string) {
        if (!isDeliveredArtifact(turn, absPath) && !turn.mediaAbsPaths.includes(absPath)) turn.mediaAbsPaths.push(absPath);
      },
      close() {
        closed = true;
      },
    };
  }

  function handleSilentStopDone(state: SessionState, userId: string): void {
    const turn = state.queue[0];
    if (!turn) return;
    waitForSilentStopSettled(state, turn, () => {
      if (state.queue[0] === turn) void handleTurnDoneAsync(state, userId);
    });
  }

  function waitForSilentStopSettled(
    state: SessionState,
    turn: Pick<TurnState, 'silentStopSettleUnsub'>,
    onSettled: (reason: 'exhausted' | 'skip' | 'send-failed') => void,
  ): void {
    if (turn.silentStopSettleUnsub) return;
    const unsub = onSilentStopSettled(state.makerSession.id, (_sessionId, reason) => {
      clearSilentStopSettleWait(turn);
      onSettled(reason);
    });
    turn.silentStopSettleUnsub = unsub;
  }

  function clearOverloadRetryTimer(turn: TurnState): void {
    turn.overloadRetryGeneration += 1;
    turn.overloadRetryPending = false;
    if (turn.overloadRetryTimer) {
      clearTimeout(turn.overloadRetryTimer);
      turn.overloadRetryTimer = null;
    }
  }

  async function tryScheduleOverloadRetry(
    state: SessionState,
    userId: string,
    turn: TurnState,
    errData: unknown,
    fromStartupFailure = false,
  ): Promise<void> {
    const rowId = state.makerSession.id;
    turn.preWireSourceSwitchNotice = null;
    turn.overloadRetryPending = true;
    turn.overloadRetryGeneration += 1;
    const generation = turn.overloadRetryGeneration;
    const [canSwitchAccount, modelGroupAutoSwitch, botFallback] = await Promise.all([
      fromStartupFailure
        ? Promise.resolve(false)
        : deps.canSwitchAccount ? deps.canSwitchAccount(rowId).catch(() => false) : Promise.resolve(false),
      deps.canUseModelGroupOverloadFallback
        ? deps.canUseModelGroupOverloadFallback(rowId).catch(() => false)
        : Promise.resolve(false),
      deps.canUseBotRuntimeFallback
        ? deps.canUseBotRuntimeFallback(rowId).catch(() => false)
        : Promise.resolve(false),
    ]);
    if (
      sessionStates.get(rowId) !== state ||
      state.queue[0] !== turn ||
      turn.done ||
      turn.stopRequested ||
      turn.overloadRetryGeneration !== generation
    ) {
      return;
    }
    let resolvedProviderId = state.providerId;
    if (resolvedProviderId === undefined && state.makerSession.agentKind === 'acp') {
      const persisted = await repo.peekSessionById(rowId).catch(() => null);
      const dbRow = persisted
        ? null
        : await getDbClient()
            .drizzle.select({ providerId: sessionsTable.providerId })
            .from(sessionsTable)
            .where(eq(sessionsTable.id, rowId))
            .limit(1)
            .then((rows) => rows[0] ?? null)
            .catch(() => null);
      if (
        sessionStates.get(rowId) !== state ||
        state.queue[0] !== turn ||
        turn.done ||
        turn.stopRequested ||
        turn.overloadRetryGeneration !== generation
      ) {
        return;
      }
      resolvedProviderId = persisted?.providerId ?? dbRow?.providerId ?? null;
      state.providerId = resolvedProviderId;
    }
    const decision = decideChannelFallbackRecovery({
      errorData: errData,
      sameSourceAttempt: turn.sameSourceOverloadRetryCount,
      totalAttempt: turn.overloadRetryCount,
      hasOutput: turn.hadOutput,
      hasRecoverableSessionContext:
        turn.hadOutput ||
        state.hasObservedProgress ||
        (state.makerSession.resumedFromNativeSession === true && !turn.firstBeatCatalogRecovery),
      providerId: resolvedProviderId,
      hadInTurnOverloadRetry: turn.hadInTurnOverloadRetry,
      canSwitchAccount,
      modelGroupAutoSwitch,
      botFallback,
      fromStartupFailure,
    });
    if (decision.action === 'stop') {
      turn.overloadRetryPending = false;
      await handleTurnErrorAsync(state, userId, errData);
      return;
    }
    if (decision.forceContinuation) {
      turn.forceContinuationOnRetry = true;
    }
    if (decision.action === 'retry-same-source' && decision.firstBeatCatalog === true) {
      turn.firstBeatCatalogRecovery = true;
    }
    releaseTurnInteractionRoute(turn, 'overload_retry');
    turn.releaseHeadlessSetupTurn?.();
    turn.releaseHeadlessSetupTurn = null;
    stopTypingFor(turn);
    turn.overloadRetryCount += 1;
    if (!runtime.isExecutionPaused(rowId)) showRecoveryNotice(turn, formatChannelRecoveryNotice(decision, errData));
    if (decision.action === 'switch-model-group') {
      log.warn(
        `[${channel}/turn] switching Smart Routing/companion source (session=...${rowId.slice(-8)}, cause=${decision.cause}, totalAttempt=${turn.overloadRetryCount}/${decision.maxTotalAttempts}, hasOutput=${turn.hadOutput})`,
      );
      void executeOverloadRetryAsync(state, userId, turn, errData, generation, {
        mode: 'switch-model-group',
        maxAttempts: decision.maxTotalAttempts,
        accountUnavailable: decision.accountUnavailable,
        excludeCurrentModel: decision.excludeCurrentModel,
        locationUnavailable: decision.locationUnavailable,
        providerGroupExhausted: decision.providerGroupExhausted,
        cause: decision.cause,
        fallbackReason: decision.fallbackReason,
        allowBotFallback: decision.allowBotFallback,
      });
      return;
    }
    turn.sameSourceOverloadRetryCount = decision.attempt;
    const delayMs = decision.delayMs;
    log.warn(
      `[${channel}/turn] hit upstream-overload; scheduling retry (session=...${rowId.slice(-8)}, attempt=${decision.attempt}/${decision.maxAttempts}, hasOutput=${turn.hadOutput}, canSwitchAccount=${canSwitchAccount}, delayMs=${delayMs})`,
    );
    const failingSession = state.makerSession;
    const acpTransientRebuild = requiresAcpTransientRuntimeRebuild(errData, undefined, resolvedProviderId);
    turn.overloadRetryTimer = setTimeout(() => {
      turn.overloadRetryTimer = null;
      void executeOverloadRetryAsync(state, userId, turn, errData, generation, {
        mode: 'retry-same-source',
        maxAttempts: decision.maxAttempts,
        requireAccountSwitch: decision.requireAccountSwitch,
        acpTransientRebuild,
        failingSession,
      });
    }, delayMs);
    turn.overloadRetryTimer.unref?.();
  }

  async function executeOverloadRetryAsync(
    state: SessionState,
    userId: string,
    turn: TurnState,
    errData: unknown,
    generation: number,
    plan: {
      mode: 'retry-same-source' | 'switch-model-group';
      maxAttempts: number;
      accountUnavailable?: boolean;
      excludeCurrentModel?: boolean;
      locationUnavailable?: boolean;
      providerGroupExhausted?: boolean;
      cause?: ModelGroupSwitchCause;
      fallbackReason?: string;
      allowBotFallback?: boolean;
      turnPolicyUnsupported?: true;
      turnPolicyFailureReason?: string;
      requireAccountSwitch?: boolean;
      acpTransientRebuild?: boolean;
      failingSession?: MakerSession;
      resumed?: {
        handoff?: string;
        sourceSwitch?: { from: string; to: string };
        continuationClientId?: string;
      };
    },
  ): Promise<void> {
    const rowId = state.makerSession.id;
    const isStillCurrent = (): boolean =>
      sessionStates.get(rowId) === state &&
      state.queue[0] === turn &&
      !turn.done &&
      !turn.stopRequested &&
      turn.overloadRetryGeneration === generation;
    if (!isStillCurrent()) return;
    const item = turn.overloadRetryItem;
    if (!item) {
      turn.overloadRetryPending = false;
      await handleTurnErrorAsync(state, userId, errData);
      return;
    }
    const defer = (next: typeof plan) => {
      turn.overloadRetryPending = true;
      turn.overloadRetryTimer = setTimeout(() => {
        turn.overloadRetryTimer = null;
        void executeOverloadRetryAsync(state, userId, turn, errData, generation, next);
      }, DISPATCH_RETRY_MS);
      turn.overloadRetryTimer.unref?.();
    };
    if (runtime.isExecutionPaused(rowId)) return defer(plan);
    let releaseAgentSwitchLock = (): void => {};
    let retryTurnChangeSetStarted = false;
    let retryHandoff = plan.resumed?.handoff;
    let sourceSwitch = plan.resumed?.sourceSwitch;
    let continuationClientId = plan.resumed?.continuationClientId;
    try {
      const useContinuationPrompt = !plan.excludeCurrentModel && (turn.hadOutput || turn.forceContinuationOnRetry);
      if (plan.mode === 'switch-model-group') {
        const hasImages =
          item.attachments.some((att) => att.kind === 'image') ||
          (Array.isArray(item.userMessage.content) &&
            item.userMessage.content.some((block) => block.type === 'image'));
        const suppression = { expectedSession: state.makerSession, anyForSession: true };
        expectedSessionCloses.set(rowId, suppression);
        let fallbackResult: ChannelModelGroupOverloadFallbackResult;
        try {
          fallbackResult = deps.tryModelGroupOverloadFallback
            ? await deps.tryModelGroupOverloadFallback(rowId, {
                hasImages,
                ...(!useContinuationPrompt && item.prePersistedUserMessage?.clientId
                  ? { retryClientId: item.prePersistedUserMessage.clientId }
                  : {}),
                ...(plan.accountUnavailable ? { accountUnavailable: true } : {}),
                ...(plan.excludeCurrentModel ? { excludeCurrentModel: true } : {}),
                ...(plan.locationUnavailable ? { locationUnavailable: true } : {}),
                ...(plan.providerGroupExhausted ? { providerGroupExhausted: true } : {}),
                ...(plan.turnPolicyUnsupported ? { turnPolicyUnsupported: true } : {}),
                ...(plan.fallbackReason
                  ? { fallbackReason: plan.fallbackReason }
                  : plan.cause && plan.cause !== 'overload'
                    ? { fallbackReason: plan.cause }
                    : {}),
                ...(plan.allowBotFallback ? { allowBotFallback: true } : {}),
                isCurrent: isStillCurrent,
              })
            : { outcome: 'unchanged' };
        } finally {
          expectedSessionCloses.delete(rowId);
        }
        if (!isStillCurrent()) return;
        if (fallbackResult.outcome !== 'switched') {
          log.warn(
            `[${channel}/turn] Smart Routing overload switch did not switch (session=...${rowId.slice(-8)}, outcome=${fallbackResult.outcome})`,
          );
          if (plan.turnPolicyFailureReason) {
            await finishOverloadTurnPolicyFailure(
              state, userId, turn, item, plan.turnPolicyFailureReason, isStillCurrent,
            );
            return;
          }
          turn.overloadRetryPending = false;
          await handleTurnErrorAsync(state, userId, errData);
          return;
        }
        turn.sameSourceOverloadRetryCount = 0;
        sourceSwitch = fallbackResult.sourceSwitch;
        if (!runtime.isExecutionPaused(rowId)) showRecoveryNotice(turn, formatChannelSourceSwitchNotice(
          plan.turnPolicyUnsupported ? undefined : sourceSwitch, plan.cause,
        ));
        if (deps.acquirePendingAgentSwitch) {
          const suppression = { expectedSession: state.makerSession };
          expectedSessionCloses.set(rowId, suppression);
          try {
            releaseAgentSwitchLock = await deps.acquirePendingAgentSwitch(rowId, {
              channelOwned: false,
            });
          } finally {
            expectedSessionCloses.delete(rowId);
          }
          if (!isStillCurrent()) return;
        }
        await refreshSessionAfterPendingAgentSwitch(state, rowId, userId, { forceRefresh: true });
      } else {
        const retryOption =
          !useContinuationPrompt && item.prePersistedUserMessage?.clientId
            ? {
                userClientId: item.prePersistedUserMessage.clientId,
                onHandoff: (_full: string, forRetry: string) => {
                  retryHandoff = forRetry;
                },
              }
            : undefined;
        let preparedUnhealthy = false;
        const suppression = { expectedSession: state.makerSession, anyForSession: true };
        expectedSessionCloses.set(rowId, suppression);
        try {
          if (deps.acquirePendingAgentSwitch) {
            releaseAgentSwitchLock = await deps.acquirePendingAgentSwitch(rowId, {
              channelOwned: false,
              ...(deps.prepareUnhealthySession ? { skipPrepareUnhealthySession: true } : {}),
            });
            if (!isStillCurrent()) return;
          }
          if (deps.prepareUnhealthySession) {
            preparedUnhealthy = (await deps.prepareUnhealthySession(rowId, retryOption)) === true;
            if (!isStillCurrent()) return;
          }
        } finally {
          expectedSessionCloses.delete(rowId);
        }
        if (plan.requireAccountSwitch && !preparedUnhealthy) {
          log.warn(
            `[${channel}/turn] account-switch retry aborted: replacement account no longer available (session=...${rowId.slice(-8)})`,
          );
          turn.overloadRetryPending = false;
          releaseAgentSwitchLock();
          releaseAgentSwitchLock = (): void => {};
          await handleTurnErrorAsync(state, userId, errData);
          return;
        }
        await refreshSessionAfterPendingAgentSwitch(
          state,
          rowId,
          userId,
          {
            ...(preparedUnhealthy ? { forceRefresh: true } : {}),
            ...(plan.acpTransientRebuild && !preparedUnhealthy && plan.failingSession
              ? { forceRebuildSession: plan.failingSession }
              : {}),
            allowRebuildOnClosed: true,
          },
        );
      }
      if (!isStillCurrent()) return;
      const retryPendingHandoff = await agentHandoffPending.peek(
        rowId,
        !useContinuationPrompt ? item.prePersistedUserMessage?.clientId : undefined,
      );
      const effectiveHandoff = retryHandoff ?? retryPendingHandoff;
      const baseMsg = useContinuationPrompt
        ? ({ type: 'user', content: CONTINUE_AFTER_ERROR_PROMPT } as typeof item.userMessage)
        : item.userMessage;
      const retryOutgoing = effectiveHandoff
        ? prependHandoffToUserMessage(
            baseMsg as Parameters<typeof prependHandoffToUserMessage>[0],
            effectiveHandoff,
          )
        : baseMsg;
      const retryResolvedTurnPolicy = await resolveEffectiveTurnPolicy(item);
      const effectiveTurnPolicy = retryResolvedTurnPolicy.policy;
      if (!isStillCurrent()) return;
      turn.overloadRetryPending = false;
      turn.hadInTurnOverloadRetry = false;
      const retryAutoReviewSend = buildImAutoReviewSendOptions(
        rowId,
        state.makerSession,
        item,
        runtime.readAutoReviewHistory,
        { hadOutput: useContinuationPrompt },
      );
      const { sendResult, outcome } = await sendWithDirectTurn(item, state.makerSession, retryOutgoing as UserMessage, {
        planMode: false,
        waitForDispatch: item.groupParent ? signal => waitForMemberAdmission(item, state.makerSession, signal) : undefined,
        origin: sendOriginForTurn(state, item, userId, turn.scopeKey, turn.notificationReply, effectiveTurnPolicy),
        executionActor: resolveImTurnExecutionActor(item, effectiveTurnPolicy),
        [MAIN_OWNED_SEND_CONTEXT]: {
          origin: { kind: 'im', channel, taskId: turn.userMessageId ?? undefined },
          rawChannelText: useContinuationPrompt ? CONTINUE_AFTER_ERROR_PROMPT : item.text,
          ...(item.autoReviewReferences ? { autoReviewReferences: item.autoReviewReferences } : {}),
        },
        ...retryAutoReviewSend.sendOptions,
        ...(effectiveTurnPolicy ? { turnPermissionPolicy: effectiveTurnPolicy } : {}),
        afterTurnReserved: async () => {
          const limit = chatTurnPermissionLimit(userId, item, effectiveTurnPolicy, state.makerSession);
          if (!effectiveTurnPolicy && !limit) return;
          await beginTemporaryImPermission(
            state.makerSession,
            (cleanup) => {
              turn.hostTurnLeaseRelease = cleanup;
            },
            (err) => {
              log.warn(`temporary IM permission cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
            },
            limit,
          );
        },
        beforeProviderStart: async () => {
          const noticeSession = state.makerSession;
          bindTurnNotices(noticeSession, rowId, userId, turn);
          if (effectiveTurnPolicy) {
            turn.hostTurnLeaseRelease ??= state.makerSession.acquireTurnLease();
          }
          if (retryResolvedTurnPolicy.blockGuestMemory) {
            turn.guestMemoryGuardRelease = blockSharedGuestMemoryForTurn(state.makerSession);
          }
          if (item.groupHistoryAccess) {
            turn.groupHistoryAccessRelease = beginGroupHistoryAccess({
              sessionId: rowId,
              sessionInstanceId: state.makerSession.instanceId,
              scope: item.groupHistoryAccess,
            });
          }
          if (item.channelToolScope?.channel === 'imessage' && adapter.steerWhileBusy) {
            turn.imInputGeneration = state.makerSession.getTurnGeneration();
          }
          if (item.channelToolScope) {
            delete item.channelToolScope.inputClientId;
            turn.channelToolScopeRelease = beginChannelToolScope({
              sessionId: rowId,
              sessionInstanceId: state.makerSession.instanceId,
              scope: item.channelToolScope,
            });
          }
          const retryLiveRequesterIsOwner = resolveLiveTurnRequesterIsOwner(item);
          const shouldRetryHardDenyDestructive = () =>
            shouldHardDenyChannelDestructive(
              adaptImBotToExecutionSubject(imBotPolicyInput(item, resolveLiveTurnRequesterIsOwner(item))),
            );
          const retryInteractionStateChange =
            item.onInteractionStateChange ?? effectiveTurnPolicy?.onInteractionStateChange;
          turn.interactionRouteLease =
            effectiveTurnPolicy?.confirmationSurface === 'desktop'
              ? beginInteractionRoute(state.makerSession, {
                  route: {
                    sessionId: rowId,
                    turnId: turn.turnId,
                    origin: effectiveTurnPolicy.origin,
                    interactionSurface: 'desktop',
                    requesterAuthority: retryLiveRequesterIsOwner ? 'owner' : 'unknown',
                    ...(effectiveTurnPolicy.confirmationTimeoutMs
                      ? { timeoutMs: effectiveTurnPolicy.confirmationTimeoutMs }
                      : {}),
                    ...(retryInteractionStateChange
                      ? { onStateChange: retryInteractionStateChange }
                      : {}),
                  },
                })
              : beginInteractionRoute(state.makerSession, {
                  route: {
                    sessionId: rowId,
                    turnId: turn.turnId,
                    origin: effectiveTurnPolicy?.origin ?? { kind: 'im', channel },
                    interactionSurface: 'channel-card',
                    sourceDescription: turn.sourceDescription,
                    requesterAuthority: retryLiveRequesterIsOwner ? 'owner' : 'unknown',
                    ...(effectiveTurnPolicy?.confirmationTimeoutMs
                      ? { timeoutMs: effectiveTurnPolicy.confirmationTimeoutMs }
                      : {}),
                    ...(retryInteractionStateChange
                      ? { onStateChange: retryInteractionStateChange }
                      : {}),
                  },
                  handle: handleInteractionFor(
                    rowId,
                    userId,
                    turn.scopeKey,
                    effectiveTurnPolicy?.confirmationTimeoutMs,
                    shouldRetryHardDenyDestructive,
                  ),
                  permissionGuard: (request) => {
                    if (!shouldRetryHardDenyDestructive()) return null;
                    const guard = checkChannelDestructiveToolCall(
                      request.toolName,
                      request.input,
                      request.metadata,
                    );
                    return guard.destructive
                      ? {
                          kind: 'permission',
                          behavior: 'deny',
                          reason: `[destructiveGuard] ${guard.reason}`,
                        }
                      : null;
                  },
                  onCancel: (requestId, decision) =>
                    adapter.cancelTextInteraction?.(userId, requestId, decision) === true ||
                    dropInteractionCard(
                      requestId,
                      'reason' in decision
                        ? decision.reason ?? 'interaction_route_released'
                        : 'interaction_route_released',
                    ),
                });
        },
        onAccepted: async () => {
          if (!markAttachedImTurnHeadlessDispatched(turn, rowId, turn.reusesExistingSession === true)) return;
          const replyTargetClientId = item.prePersistedUserMessage?.clientId;
          if (useContinuationPrompt) {
            const persisted = continuationClientId ? { clientId: continuationClientId } : await persistUserMessage({
              sessionId: rowId,
              text: CONTINUE_AFTER_ERROR_PROMPT,
              autoResume: true,
              ...(sourceSwitch
                ? {
                    autoResumeInfo: {
                      reason: UPSTREAM_OVERLOAD_REASON,
                      attempt: turn.overloadRetryCount,
                      maxAttempts: plan.maxAttempts,
                      sessionTotal: turn.overloadRetryCount,
                      agentSwitch: {
                        from: sourceSwitch.from,
                        to: sourceSwitch.to,
                        cause: plan.cause ?? ('overload' as const),
                      },
                    },
                  }
                : {}),
            });
            continuationClientId = persisted?.clientId;
            const inputClientId = replyTargetClientId ?? continuationClientId;
            if (item.channelToolScope && inputClientId) {
              item.channelToolScope.inputClientId = inputClientId;
            }
            const anchorClientId = persisted?.clientId ?? replyTargetClientId;
            if (anchorClientId) {
              await beginTurnChangeSetAtDispatch(state.makerSession, anchorClientId);
              retryTurnChangeSetStarted = true;
            }
          } else if (replyTargetClientId) {
            if (item.channelToolScope) item.channelToolScope.inputClientId = replyTargetClientId;
            await beginTurnChangeSetAtDispatch(state.makerSession, replyTargetClientId);
            retryTurnChangeSetStarted = true;
          }
        },
      }, plan.mode === 'retry-same-source' || undefined);
      if (sendResult.accepted) {
        retryAutoReviewSend.markSeededIfAccepted?.();
      }
      if (retryPendingHandoff && sendResult.accepted) {
        agentHandoffPending.consume(rowId);
      }
      if (!outcome.dispatched) {
        if (retryTurnChangeSetStarted) clearPendingTurnChangeSets(rowId);
        const rejected = !sendResult.accepted ? sendResult : null;
        const retryStartupErrorData = {
          reason: outcome.reason,
          message: typeof rejected?.diagnostic === 'string' ? rejected.diagnostic : outcome.reason,
          ...(rejected?.upstreamStatus !== undefined ? { errorStatus: rejected.upstreamStatus } : {}),
        };
        if (sessionStates.get(rowId) === state && state.queue[0] === turn && !turn.done && !turn.stopRequested) {
          if (isChannelFallbackCandidateError(retryStartupErrorData, outcome.reason)) {
            releaseAgentSwitchLock();
            releaseAgentSwitchLock = (): void => {};
            void tryScheduleOverloadRetry(state, userId, turn, retryStartupErrorData, true);
          } else {
            await handleTurnErrorAsync(state, userId, errData);
          }
        }
      }
    } catch (err) {
      if (retryTurnChangeSetStarted) clearPendingTurnChangeSets(rowId);
      if (err instanceof ImExecutionPaused && isStillCurrent() && !state.disposalIntent) {
        releaseTurnInteractionRoute(turn, 'execution_paused');
        turn.releaseHeadlessSetupTurn?.();
        turn.releaseHeadlessSetupTurn = null;
        return defer({
          mode: 'retry-same-source', maxAttempts: plan.maxAttempts, cause: plan.cause,
          excludeCurrentModel: plan.excludeCurrentModel,
          resumed: { handoff: retryHandoff, sourceSwitch, continuationClientId },
        });
      }
      log.warn(
        `[${channel}/turn] overload retry dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      const turnPolicyFailureReason = classifyTurnPermissionPolicySendFailure(err, item, state);
      if (turnPolicyFailureReason) {
        const unsupportedEngine = turnPolicyFailureReason.startsWith('TURN_PERMISSION_POLICY_UNSUPPORTED:agent:');
        if (
          unsupportedEngine
          && Boolean(deps.tryModelGroupOverloadFallback)
          && isStillCurrent()
          && !turn.hadOutput
          && !turn.forceContinuationOnRetry
          && !state.disposalIntent
          && turn.overloadRetryCount < CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS
        ) {
          turn.overloadRetryPending = true;
          const canSwitch = await deps.canUseModelGroupOverloadFallback?.(rowId).catch(() => false);
          if (
            canSwitch
            && isStillCurrent()
            && !turn.hadOutput
            && !turn.forceContinuationOnRetry
            && !state.disposalIntent
          ) {
            releaseAgentSwitchLock();
            releaseAgentSwitchLock = (): void => {};
            releaseTurnInteractionRoute(turn, 'overload_retry');
            turn.releaseHeadlessSetupTurn?.();
            turn.releaseHeadlessSetupTurn = null;
            turn.overloadRetryCount += 1;
            turn.overloadRetryGeneration += 1;
            void executeOverloadRetryAsync(state, userId, turn, errData, turn.overloadRetryGeneration, {
              mode: 'switch-model-group',
              maxAttempts: CHANNEL_OVERLOAD_MODEL_GROUP_MAX_TOTAL_ATTEMPTS,
              accountUnavailable: false,
              cause: 'unavailable',
              allowBotFallback: false,
              turnPolicyUnsupported: true,
              turnPolicyFailureReason,
            });
            return;
          }
          if (turn.overloadRetryGeneration === generation) {
            turn.overloadRetryPending = false;
          }
          if (!isStillCurrent() || state.disposalIntent) return;
        }
        if (isStillCurrent() && !state.disposalIntent) {
          await finishOverloadTurnPolicyFailure(
            state, userId, turn, item, turnPolicyFailureReason, isStillCurrent,
          );
        }
        return;
      }
      if (sessionStates.get(rowId) === state && state.queue[0] === turn && !turn.done && !turn.stopRequested) {
        if (isChannelFallbackCandidateError(err)) {
          releaseAgentSwitchLock();
          releaseAgentSwitchLock = (): void => {};
          void tryScheduleOverloadRetry(state, userId, turn, err, true);
        } else {
          turn.overloadRetryPending = false;
          await handleTurnErrorAsync(state, userId, errData);
        }
      }
    } finally {
      releaseAgentSwitchLock();
    }
  }

  function clearSilentStopSettleWait(turn: Pick<TurnState, 'silentStopSettleUnsub'>): void {
    if (turn.silentStopSettleUnsub) {
      turn.silentStopSettleUnsub();
      turn.silentStopSettleUnsub = null;
    }
  }

  async function handleTurnDoneAsync(
    state: SessionState,
    userId: string,
    completion?: AgentEvent,
  ): Promise<void> {
    const turn = state.queue.shift();
    if (!turn) return;
    if (completion) turn.presenter.applyDone(completion);
    const completionData = completion?.data as { cancelled?: unknown; stopReason?: unknown } | null | undefined;
    const aborted =
      turn.stopRequested === true ||
      turn.terminalKind === 'aborted' ||
      completionData?.cancelled === true ||
      completionData?.stopReason === 'cancelled';
    if (aborted) clearRunningIndicators(turn.presenter.activity);
    state.hasObservedProgress = true;
    userId = turn.userId;
    clearOverloadRetryTimer(turn);
    clearSilentStopSettleWait(turn);
    clearPendingInteractionNotices(turn);
    turn.done = true;
    clearActivityTicker(turn);
    completeTurnCallback(turn);
    await materializeTurnLocalImages(state, turn);
    if (!turn.streamingHandle && turn.streamingHandlePromise) {
      try {
        await turn.streamingHandlePromise;
      } catch {
      }
    }
    if (!turn.streamingHandle && turn.mediaAbsPaths.length > 0) {
      await ensureStreamingHandle(turn);
    }
    const abortedPlan = aborted ? turn.presenter.planSnapshot() : null;
    const structuredAbortedPlan = abortedPlan && usesStructuredPlanPanel(turn) ? abortedPlan : null;
    const rawFinalView = composeStreamingView(turn);
    const planSnapshot = turn.presenter.planSnapshot();
    const structuredPlan = planSnapshot && usesStructuredPlanPanel(turn) ? planSnapshot : null;
    const planOnly = planSnapshot !== null && !rawFinalView.trim();
    const planMarkdownFallback =
      planSnapshot && (planOnly || aborted) && (!structuredPlan || !turn.streamingHandle)
        ? planSnapshot
        : null;
    const finalView =
      planMarkdownFallback
        ? [renderPlanMarkdown(planMarkdownFallback), rawFinalView].filter(Boolean).join('\n\n')
        : rawFinalView;
    const progressMessageId = turn.streamingHandle?.messageId;
    let delivered = false;
    if (turn.streamingOutputInvalidated) {
    } else if (output.kind === 'rich-card' && output.commitFinal && turn.userMessageId) {
      turn.streamingHandle?.close();
      try {
        await output.commitFinal({ userId, text: finalView, terminal: turn.terminalKind,
          inputMessageId: turn.userMessageId, progressMessageId,
          mediaAbsPaths: turn.mediaAbsPaths, allowedFileRoots: turn.allowedFileRoots, threadTs: turn.scopeKey });
        delivered = true;
      } catch (error) {
        log.warn(`[${channel}/turn] durable final output failed: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    } else if (turn.streamingHandle) {
      if (structuredAbortedPlan) {
        await finalizeTurnStream(
          turn,
          finalView.trim() ? finalView : '',
          { plan: structuredAbortedPlan },
        );
      } else {
        const process =
          !aborted && output.kind === 'rich-card' && (finalView.trim() || turn.presenter.activity.plan.length > 0)
            ? buildActivityRecord(turn.presenter.activity, Date.now())
            : null;
        const text = finalView.trim() ? finalView : '';
        const options = process ? { process } : undefined;
        const handle = turn.streamingHandle;
        if (turn.overloadRetryItem?.groupParent && handle.finalizeDelivered) {
          try {
            attachTurnMedia(turn, handle);
            delivered = await handle.finalizeDelivered(text, options);
          } catch (err) {
            log.warn('Feishu member reply delivery failed', normalizeSendError(err).error);
          }
        } else {
          await finalizeTurnStream(turn, text, options);
        }
      }
    } else if (!finalView.trim() && turn.mediaAbsPaths.length === 0 && !abortedPlan) {
      try {
        if (output.kind === 'chunked-text') {
          await output.commitFinal({
            userId,
            text: '',
            terminal: turn.terminalKind,
            threadTs: turn.scopeKey,
          });
        } else {
          const triggerId = output.im.getPendingOpenerTrigger?.(userId);
          if (triggerId && triggerId === turn.userMessageId) {
            await output.im.consumePendingOpenerCard?.(userId, '');
          }
        }
      } catch {
      }
    } else {
      try {
        const fallbackText = finalView;
        if (turn.commitChunkedFinal) {
          await turn.commitChunkedFinal({
            userId,
            text: fallbackText,
            terminal: turn.terminalKind,
            threadTs: turn.scopeKey,
            ...(turn.mediaAbsPaths.length > 0 ? { mediaAbsPaths: turn.mediaAbsPaths } : {}),
            ...(turn.unsentImagesReported ? { unsentImagesReported: true } : {}),
          });
        } else {
          if (fallbackText.trim()) {
            await output.im.sendText(userId, fallbackText, turnTextTarget(turn));
            delivered = true;
          }
          await sendTurnMediaFiles(turn);
        }
        log.info(`[${channel}/turn] streaming surface unavailable — final output delivered via fallback`);
      } catch (err) {
        log.warn(
          `[${channel}/turn] fallback send failed (non-fatal): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    if (delivered && !aborted) supplyQuotedGroupReply(turn, finalView, progressMessageId);
    settleTurnTerminal(turn);
    log.info(
      `turn done for session=...${(state.makerSession.id ?? '').slice(-8)}, queueDepth=${state.queue.length}`,
    );
    if (finishDeferredDetachIfIdle(state)) return;
    maybeDispatchNextQueued(state, userId);
  }

  async function handleTurnErrorAsync(
    state: SessionState,
    userId: string,
    errData: unknown,
    options?: { displayMessage?: string; terminalErrorCode?: string },
  ): Promise<void> {
    const turn = state.queue.shift();
    if (!turn) return;
    userId = turn.userId;
    const failedSession = state.makerSession;
    const isActionRequired = actionRequiredNotice(errData) !== null;
    const reconnect = !isActionRequired && !failedSession.remoteHostId && !failedSession.agentDeviceId
      ? openAiSubscriptionReconnectNotice(errData, getSessionProvider(failedSession.id)) : null;
    if (reconnect && deps.acquirePendingAgentSwitch) {
      state.waitingForAuthRetry = true;
      void getMaker().closeSessionIfCurrent(failedSession, 'runtime-refresh', { afterCurrentTurn: true })
        .catch(() => log.warn('Failed to retire rejected OpenAI subscription runtime'));
    }
    const rawMsg =
      errData && typeof errData === 'object' && 'message' in errData
        ? String((errData as { message: unknown }).message)
        : String(errData);
    if (!isActionRequired) log.error(`turn error: ${rawMsg}`);
    if (turn) clearOverloadRetryTimer(turn);
    if (turn) clearSilentStopSettleWait(turn);
    if (turn) clearPendingInteractionNotices(turn);
    if (turn) clearActivityTicker(turn);
    if (turn) {
      turn.terminalKind = 'error';
      turn.terminalErrorCode = options?.terminalErrorCode ?? 'agent_turn_error';
    }
    if (turn) completeTurnCallback(turn);
    if (turn) clearRunningIndicators(turn.presenter.activity);
    if (turn) await materializeTurnLocalImages(state, turn);
    if (turn && !turn.streamingHandle && turn.streamingHandlePromise) {
      try {
        await turn.streamingHandlePromise;
      } catch {
      }
    }
    const engine = state.providerId === undefined && failedSession.agentKind === 'acp'
      ? await readLocalSignInEngineAsync(state, failedSession)
      : readLocalSignInEngineForSession(state, failedSession);
    const actionRequired = isActionRequired ? actionRequiredNotice(errData, engine) : null;
    const msg = options?.displayMessage ?? actionRequired ?? reconnect ?? subscriptionAccountErrorNotice(errData, engine) ?? personalImTerminalErrorText(
      errData,
      isQuotaExhaustionFailure(errData) || isRemoteAgentFailure(errData) ? {
        ...(await resolveSessionErrorContext(state.makerSession.id)),
        botLabel: [
          imText('imBot.text.shared.turn.personalBotLabel', { channel: channel === 'telegram' ? 'Telegram' : channel }),
          adapter.getBotDisplayName?.(),
        ].filter(Boolean).join(' · '),
        surface: 'personal',
        supportsModelCommand: richIm !== null,
      } : undefined,
    );
    if (turn.streamingOutputInvalidated) {
    } else if (output.kind === 'rich-card' && output.commitFinal && turn.userMessageId) {
      const view = composeStreamingView(turn, true);
      const errorLine = imText('imBot.text.shared.turn.error', { message: msg });
      const text = view ? `${view}\n\n${errorLine}` : errorLine;
      turn.streamingHandle?.close();
      try {
        await output.commitFinal({ userId, text, terminal: 'error', errorCode: turn.terminalErrorCode ?? 'agent_turn_error',
          inputMessageId: turn.userMessageId, progressMessageId: turn.streamingHandle?.messageId,
          mediaAbsPaths: turn.mediaAbsPaths, allowedFileRoots: turn.allowedFileRoots, threadTs: turn.scopeKey });
      } catch (error) {
        log.warn(`[${channel}/turn] durable final output failed: ${error instanceof Error ? error.message : 'unknown'}`);
      }
    } else if (turn?.streamingHandle) {
      const plan = usesStructuredPlanPanel(turn) ? turn.presenter.planSnapshot() : null;
      const view = composeStreamingView(turn, true, { includePlan: !plan });
      const errorLine = imText('imBot.text.shared.turn.error', { message: msg });
      const body = view ? `${view}\n\n${errorLine}` : errorLine;
      await finalizeTurnStream(turn, body, plan ? { plan } : undefined);
    } else {
      try {
        if (output.kind === 'chunked-text') {
          await output.commitFinal({
            userId,
            text: imText('imBot.text.shared.turn.error', { message: msg }),
            terminal: 'error',
            threadTs: turn.scopeKey,
            errorCode: turn?.terminalErrorCode ?? 'agent_turn_error',
            ...(turn && turn.mediaAbsPaths.length > 0 ? { mediaAbsPaths: turn.mediaAbsPaths } : {}),
          });
        } else {
          const errorText = imText('imBot.text.shared.turn.error', { message: msg });
          const triggerId = output.im.getPendingOpenerTrigger?.(userId);
          const isMyOpener = triggerId === turn?.userMessageId;
          const consumed =
            isMyOpener
              ? ((await output.im.consumePendingOpenerCard?.(userId, errorText)) ?? false)
              : false;
          if (!consumed) {
            await sendTextClaimingOpener(userId, errorText, turn);
          }
          await sendTurnMediaFiles(turn);
        }
      } catch {
      }
    }
    if (turn) settleTurnTerminal(turn);
    if (
      deps.acquirePendingAgentSwitch &&
      !failedSession.remoteHostId &&
      !failedSession.agentDeviceId &&
      isPoisonedAcpRuntimeCatalogError(errData, undefined, state.providerId)
    ) {
      const maker = getMaker();
      if (typeof maker.closeSessionIfCurrent === 'function') {
        await maker.closeSessionIfCurrent(failedSession, 'runtime-refresh', { afterCurrentTurn: true })
          .catch((error: unknown) => log.warn(poisonedAcpCloseWarning('closeSessionIfCurrent', error)));
      }
    }
    if (finishDeferredDetachIfIdle(state)) return;
    if (forgetIfClosedAndIdle(state, 'maker session closed after terminal turn error')) return;
    maybeDispatchNextQueued(state, userId);
  }

  function withUnsentImagesNotice(text: string, count: number): string {
    return `${text.trimEnd()}\n\n${imText('imBot.text.shared.images.notSent', { count })}`;
  }

  async function materializeTurnLocalImages(state: SessionState, turn: TurnState): Promise<void> {
    if (turn.allowedFileRoots.length === 0) return;
    const projectedBody = composeOutboundBody(turn.presenter.wholeText(), true);
    if (!projectedBody.includes('![')) return;
    try {
      if (output.kind === 'rich-card') {
        turn.presenter.replaceBody(
          await materializeLocalMarkdownImageRefs({ text: projectedBody, sessionId: state.makerSession.id }),
        );
        return;
      }
      const materialized = await materializeLocalMarkdownImages({
        text: projectedBody,
        workingDir: state.workingDir,
        sessionId: state.makerSession.id,
        maxImages: 4,
        existingAbsPaths: [...turn.mediaAbsPaths],
        ...(output.maxReplyImages !== undefined ? { separateUnsentCount: true } : {}),
      });
      for (const absPath of materialized.absPaths) {
        if (isDeliveredArtifact(turn, absPath)) continue;
        if (!turn.mediaAbsPaths.includes(absPath)) turn.mediaAbsPaths.push(absPath);
      }
      const unsentTextImages = materialized.unsentImages ?? 0;
      const unsentAttachments = turn.mediaAbsPaths.slice(output.maxReplyImages ?? Infinity)
        .filter((absPath) => !materialized.unsentAbsPaths?.includes(absPath)).length;
      turn.unsentImagesReported = unsentTextImages > 0;
      turn.presenter.replaceBody(unsentTextImages > 0
        ? withUnsentImagesNotice(materialized.text, unsentTextImages + unsentAttachments)
        : materialized.text);
    } catch (err) {
      log.warn(
        `local markdown image materialization failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function handleInteractionFor(
    localSessionId: string,
    userId: string,
    scopeKey?: string,
    confirmationTimeoutMs?: number,
    shouldHardDenyDestructive: boolean | (() => boolean) = true,
  ) {
    return async (rawReq: InteractionRequest, sharedPermission?: SharedPermission): Promise<InteractionDecision> => {
      const hardDenyDestructive =
        typeof shouldHardDenyDestructive === 'function'
          ? shouldHardDenyDestructive()
          : shouldHardDenyDestructive;
      const req: InteractionRequest =
        rawReq.kind === 'permission'
          ? {
              ...rawReq,
              input: redactToolInputForUntrustedBoundary(
                rawReq.toolName,
                rawReq.input,
              ) as Record<string, unknown>,
            }
          : rawReq;
      log.info(
        `interaction request kind=${req.kind} requestId=...${req.requestId.slice(-8)} session=...${localSessionId.slice(-8)}`,
      );

      if (output.kind === 'chunked-text') {
        if (adapter.handleTextInteraction) {
          if (hardDenyDestructive && req.kind === 'permission') {
            const guard = checkChannelDestructiveToolCall(req.toolName, req.input, req.metadata);
            if (guard.destructive) {
              log.warn(`destructive tool blocked: ${req.toolName} (${guard.reason})`);
              return {
                kind: 'permission',
                behavior: 'deny',
                reason: `[destructiveGuard] ${guard.reason}`,
              };
            }
          }
          return adapter.handleTextInteraction(userId, req, {
            sharedPermission,
            ...(confirmationTimeoutMs ? { timeoutMs: confirmationTimeoutMs } : {}),
          });
        }
        return failedInteractionDecision(
          req.kind as InteractionDecision['kind'],
          'desktop_confirmation_not_installed',
        );
      }

      if (hardDenyDestructive && req.kind === 'permission') {
        const guard = checkChannelDestructiveToolCall(req.toolName, req.input, req.metadata);
        if (guard.destructive) {
          log.warn(`destructive tool blocked: ${req.toolName} (${guard.reason})`);
          return {
            kind: 'permission',
            behavior: 'deny',
            reason: `[destructiveGuard] ${guard.reason}`,
          };
        }
      }

      let spec: InteractiveCardSpec | null = null;
      let denyReason: string | null = null;
      switch (req.kind) {
        case 'permission':
          spec = cards.buildPermissionCard(req);
          break;
        case 'ask_user_question':
          spec = cards.buildAskUserCard(req);
          break;
        case 'plan_review':
          spec = cards.buildPlanReviewCard(req);
          break;
        default:
          denyReason = `unknown interaction kind`;
      }

      if (denyReason || !spec) {
        return failedInteractionDecision(req.kind as InteractionDecision['kind'], denyReason ?? 'no_card');
      }

      const sessionState = sessionStates.get(localSessionId);
      const activeTurn = sessionState?.queue[0];
      const ownerDmSourceMessageId = activeTurn?.userMessageId ?? undefined;
      const cardLeavesChat =
        req.kind === 'permission' &&
        output.im.routesOwnerDmCard?.(userId) === true &&
        !(userId.startsWith('g/') && adapter.ui.cards.permission.dmRoutedNotice);
      if (req.kind === 'permission' && sharedPermission) {
        if (sessionState && activeTurn?.pendingGroupPermissions && !activeTurn.done && !sharedPermission.decision) {
          const pending = activeTurn.pendingGroupPermissions;
          pending.add(sharedPermission);
          void sharedPermission.result.then(() => pending.delete(sharedPermission));
          maybeDispatchNextQueued(sessionState, userId);
        }
        const permissionSpec = spec;
        const permissionUi = adapter.ui.cards.permission;
        if (cardLeavesChat && sessionState && activeTurn && !activeTurn.done && !sharedPermission.decision) {
          beginPendingInteractionNotice(
            sessionState,
            activeTurn,
            req.requestId,
            imText('imBot.text.hook.run.awaitingPermission'),
          );
          void sharedPermission.result.finally(() => {
            endPendingInteractionNotice(sessionState, activeTurn, req.requestId);
          });
        }
        return presentSharedPermissionCard({
          requestId: req.requestId,
          permissionRequest: req,
          owner: pendingOwner,
          permission: sharedPermission,
          send: async () => {
            if (!cardLeavesChat) {
              await finalizeActiveStream(localSessionId);
            }
            const sent = await output.im.sendInteractiveCard(userId, permissionSpec, {
              threadTs: scopeKey,
              ...groupApprovalOwnerDmOptions(ownerDmSourceMessageId),
            });
            if (!sharedPermission.decision) void sendPermissionNotice(req, userId, scopeKey, activeTurn);
            return sent;
          },
          resolved: (decision) => cards.buildResolvedPermissionCard(
            permissionSpec,
            decision.kind === 'permission' && decision.behavior === 'allow'
              ? isAlwaysAllowPermissionDecision(decision) ? permissionUi.resolvedAllowAlways : permissionUi.resolvedAllowOnce
              : isExpiredPermissionDecision(decision) ? permissionExpiredText() : permissionUi.resolvedDeny,
          ),
          update: (messageId, card) => output.im.updateInteractiveCard(messageId, card),
          onError: () => log.warn('shared permission card delivery/update failed'),
        });
      }

      if (!cardLeavesChat) {
        await finalizeActiveStream(localSessionId);
      } else if (sessionState && activeTurn && !activeTurn.done) {
        beginPendingInteractionNotice(
          sessionState,
          activeTurn,
          req.requestId,
          imText('imBot.text.hook.run.awaitingPermission'),
        );
      }

      try {
        let messageId: string;
        try {
          const result = await output.im.sendInteractiveCard(userId, spec, {
            threadTs: scopeKey,
            ...(req.kind === 'permission'
              ? groupApprovalOwnerDmOptions(ownerDmSourceMessageId)
              : activeTurn?.groupTrigger ? { replyToMessageId: activeTurn.groupTrigger } : {}),
          });
          messageId = result.messageId;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`sendInteractiveCard failed: ${msg}`);
          return failedInteractionDecision(req.kind as InteractionDecision['kind'], `card send failed: ${msg}`);
        }

        try {
          await sendPermissionNotice(req, userId, scopeKey, activeTurn);
          const decision = await registerPending(
            req.requestId,
            req.kind as InteractionDecision['kind'],
            messageId,
            {
              owner: pendingOwner,
              ...(req.kind === 'permission'
                ? { permissionRequest: req, permissionCard: spec }
                : askMultiExtras(req)),
            },
          );
          return decision;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.error(`pending interaction failed: ${msg}`);
          return failedInteractionDecision(req.kind as InteractionDecision['kind'], `pending failed: ${msg}`);
        }
      } finally {
        if (cardLeavesChat && sessionState && activeTurn) {
          endPendingInteractionNotice(sessionState, activeTurn, req.requestId);
        }
      }
    };
  }

  async function finalizeActiveStream(localSessionId: string): Promise<void> {
    if (output.kind !== 'rich-card') return;
    const state = sessionStates.get(localSessionId);
    const turn = state?.queue[0];
    if (!turn) return;
    if (!turn.streamingHandle && turn.streamingHandlePromise) {
      try {
        await turn.streamingHandlePromise;
      } catch {
      }
    }
    if (turn.done) return;
    const handle = turn.streamingHandle;
    if (!handle) return;
    const rawBody = turn.outputCardPrefix
      ? turn.outputCardPrefix + turn.presenter.wholeText()
      : turn.presenter.wholeText();
    const outboundBody = composeOutboundBody(rawBody, true);
    const cleanBody = turn.mediaAbsPaths.length === 0 ? outboundBody : transformXdtRefs(outboundBody, {
      image: (ref) => {
        const original = outboundBody.slice(ref.start, ref.end);
        try {
          return turn.mediaAbsPaths.includes(resolveImageUrl(ref.url)) ? '' : original;
        } catch {
          return original;
        }
      },
    });
    const hasCleanBody = cleanBody.trim().length > 0;
    const explicitOutputCard = turn.outputCardMessageId !== null;
    turn.streamingHandle = null;
    turn.streamingHandlePromise = null;
    turn.presenter.replaceBody('');
    if (hasCleanBody) {
      turn.outputCardPrefix = '';
      turn.outputCardMessageId = null;
      try {
        await handle.finalize(cleanBody);
      } catch (err) {
        log.warn(
          `finalizeActiveStream: finalize failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else if (!explicitOutputCard) {
      try {
        await handle.finalize('');
      } catch (err) {
        log.warn(
          `finalizeActiveStream: empty finalize failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      handle.close();
    }
  }

  function transitionClaim(item: QueuedSend, phase: 'dispatched' | 'settled'): boolean {
    const claim = item.claim;
    if (!claim) return true;
    if (claim.phase !== 'claimed') return false;
    if (phase === 'dispatched') claim.dispatch?.(claim.startedAt);
    claim.phase = phase;
    if (phase === 'settled') stopTypingFor(item.turn);
    claimedInputs.delete(item);
    return true;
  }

  function settleClaim(item: QueuedSend, code: string, message = dispatchFailureNotice(code), notify = false): boolean {
    if (!transitionClaim(item, 'settled')) return false;
    const claim = item.claim;
    try {
      if (claim) runtime.rejectClaimedInput?.(item.rowId, claim.clientId, claim.startedAt, { code, message }, notify);
    } catch {
      log.warn('Could not persist the rejected IM input');
    }
    return true;
  }

  function rejectRetiredInput(item: QueuedSend): Promise<void> {
    const text = ui.agent.sendInternalError('SESSION_CLOSED');
    if (!settleClaim(item, 'SESSION_CLOSED', text)) return Promise.resolve();
    const { turn } = item;
    turn.terminalKind = 'error';
    turn.terminalErrorCode = 'SESSION_CLOSED';
    settleTurnTerminal(turn);
    const finish = (failed = false) => {
      if (!pendingQueueNotices.delete(cancel)) return;
      clearTimeout(timer);
      if (failed) log.warn('IM queued input rejection delivery failed, timed out or was cancelled');
    };
    const cancel = () => finish(true);
    const timer = setTimeout(cancel, 5_000);
    pendingQueueNotices.add(cancel);
    const notify = async () => {
      if (!await item.onEarlyReject?.('SESSION_CLOSED', text) && pendingQueueNotices.has(cancel)) {
        await im.sendText(turn.userId, text, { threadTs: turn.scopeKey, replyToMessageId: turn.userMessageId ?? undefined });
      }
    };
    const done = completeTurnCallbackAfterAck(turn);
    void notify().then(() => finish(), cancel);
    return done;
  }

  function cancelQueuedInput(item: QueuedSend): void {
    if (item.claim?.phase === 'claimed') settleClaim(item, 'aborted', ui.agent.stopDone(0));
    item.turn.terminalKind = 'aborted';
    settleTurnTerminal(item.turn);
    void completeTurnCallbackAfterAck(item.turn);
  }

  function clearPendingSends(state: SessionState, retiring = false): void {
    if (state.dispatchRetryTimer) {
      clearTimeout(state.dispatchRetryTimer);
      state.memberDispatch?.resumeMember?.();
      state.dispatchRetryTimer = null;
    }
    if (state.sendQueue.length === 0) return;
    const dropped = state.sendQueue.splice(0, state.sendQueue.length);
    log.warn(`dropping ${dropped.length} queued message(s) on cleanup/detach`);
    dropPendingSends(dropped, retiring);
  }

  function dropPendingSends(dropped: QueuedSend[], retiring = false): void {
    for (const item of dropped) {
      if (retiring && item.queuedFor) { void rejectRetiredInput(item); continue; }
      if (item.queueMode === 'external' || item.claim?.phase === 'claimed') {
        cancelQueuedInput(item);
        continue;
      }
      endOutboundTurnFor(item.turn);
      releaseAttachedImTurnHeadless(item.turn);
      void cancelAckReaction(item.turn);
      if (item.groupParent) {
        if (item.claim) settleClaim(item, 'SESSION_CLOSED');
        item.turn.terminalKind = 'aborted';
        settleTurnTerminal(item.turn);
      }
    }
  }

  function clearQueuedTurnTimers(state: SessionState): void {
    state.replyMediaRelease?.();
    state.replyMediaRelease = undefined;
    for (const turn of state.queue) {
      releaseAttachedImTurnHeadless(turn);
      clearOverloadRetryTimer(turn);
      clearPendingInteractionNotices(turn);
      clearActivityTicker(turn);
      clearSilentStopSettleWait(turn);
    }
    if (state.scheduledTranspond) clearTranspondTicker(state.scheduledTranspond);
  }

  function detachFromSession(sessionId: string): void {
    for (const turn of preWireTurns) {
      if (turn.sessionId === sessionId && turn.attached) turn.cancelled = true;
    }
    const state = sessionStates.get(sessionId);
    if (!state?.attached) return;
    if (state.queue.length > 0) {
      clearPendingSends(state, true);
      if (!state.detachDrainPromise) {
        state.detachDrainPromise = new Promise<DetachDrainOutcome>((resolve) => {
          state.resolveDetachDrain = resolve;
        });
      }
      log.info(
        `deferring ${channel} detach until active turn drains session=${sessionId.slice(-8)}`,
      );
      return;
    }
    detachSessionStateNow(sessionId, state);
  }

  function finishDeferredDetachIfIdle(state: SessionState): boolean {
    if (!state.detachDrainPromise || state.queue.length > 0) return false;
    detachSessionStateNow(state.makerSession.id, state);
    return true;
  }

  function detachSessionStateNow(sessionId: string, state: SessionState): void {
    sessionStates.delete(sessionId);
    void cleanupSessionState(state)?.catch(() => undefined);
    settleDetachDrain(state, 'rewire');
    log.info(`detached ${channel} hook from session=${sessionId.slice(-8)}`);
  }

  function settleDetachDrain(state: SessionState, outcome: DetachDrainOutcome): void {
    const resolveDetachDrain = state.resolveDetachDrain;
    state.detachDrainPromise = null;
    state.resolveDetachDrain = null;
    resolveDetachDrain?.(outcome);
  }

  function disposeAllSessions(): Promise<void> {
    for (const turn of preWireTurns) turn.cancelled = true;
    const aborts = stopRetiredAnswers(() => true);
    for (const [, state] of sessionStates) {
      const hasImTurnInFlight = state.queue.length > 0;
      state.disposalIntent = 'observation';
      const memberClose = cleanupSessionState(state);
      if (memberClose) aborts.push(memberClose);
      settleDetachDrain(state, 'cancelled');
      if (hasImTurnInFlight) {
        aborts.push(
          state.makerSession.abort().catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            log.warn(`disposeAllSessions abort failed (non-fatal): ${msg}`);
          }),
        );
      }
    }
    sessionStates.clear();
    sessionsWithUnpersistedInput.clear();
    unsubscribeMakerEvents?.();
    unsubscribeMakerEvents = null;
    subscribedMaker = null;
    for (const card of rejectAllPending('session_disposed', pendingOwner)) {
      expireInteractionCard(card.requestId, card.messageId);
    }
    return Promise.all([...aborts, drainCardExpirations()]).then(() => {
      for (const cancel of pendingQueueNotices) cancel();
    });
  }

  function getMakerSessionById(sessionId: string): MakerSession | null {
    if (!sessionStates.has(sessionId)) return null;
    return getMaker().getSession(sessionId) ?? null;
  }

  async function persistInboundUserMessageEarly(args: {
    botContextId: string;
    userId: string;
    scopeKey?: string;
    text: string;
    attachments?: readonly IMAttachment[];
    protectedContent?: boolean;
    requesterIsOwner?: boolean;
    messageOrigin?: ImMessageOrigin;
  }): Promise<{ sessionId: string; clientId: string } | null> {
    if (args.protectedContent === true) return null;
    if (isPersonalGuest(args)) return null;
    if (args.text.length === 0 && (args.attachments?.length ?? 0) === 0) return null;
    let target: RouteTarget | null;
    try {
      target = await resolveExistingRouteTarget(args.botContextId, args.userId, args.scopeKey);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`early persist route resolve failed (skipped): ${msg}`);
      return null;
    }
    if (!target) return null;
    const sessionId = target.row.id;
    if (getMaker().getSession(sessionId)?.isTurnRunning() === true) return null;
    const state = sessionStates.get(sessionId);
    if (state && (state.queue.length > 0 || state.sendQueue.length > 0)) return null;
    if (args.attachments) await adoptStagedInboundFiles(sessionId, args.attachments);
    const persisted = await persistUserMessage({
      sessionId,
      text: args.text,
      source: {
        ...createLocalImSource(
          adapter.messageSourceIm?.() ?? channel,
          args.text,
          {},
          args.messageOrigin,
        ),
        ...directReplySourceFor(target, args.botContextId, args.userId, args.requesterIsOwner),
      },
      ...(args.requesterIsOwner === true ? { autoReviewOwnerTurn: true } : {}),
      ...(args.attachments ? { attachments: args.attachments } : {}),
    });
    if (!persisted) return null;
    log.info(`pre-persisted user message for session=${sessionId.slice(-8)}`);
    return { sessionId, clientId: persisted.clientId };
  }

  async function settleAbortedOverloadRetryTurn(
    state: SessionState,
    turn: TurnState,
  ): Promise<void> {
    clearOverloadRetryTimer(turn);
    clearSilentStopSettleWait(turn);
    clearPendingInteractionNotices(turn);
    clearActivityTicker(turn);
    clearRunningIndicators(turn.presenter.activity);
    releaseTurnInteractionRoute(turn, 'user_stop');
    releaseAttachedImTurnHeadless(turn);
    const idx = state.queue.indexOf(turn);
    if (idx >= 0) state.queue.splice(idx, 1);
    if (!turn.streamingHandle && turn.streamingHandlePromise) {
      try {
        await turn.streamingHandlePromise;
      } catch {
      }
    }
    if (turn.streamingHandle) {
      const plan = usesStructuredPlanPanel(turn) ? turn.presenter.planSnapshot() : null;
      const view = composeStreamingView(turn, true, { includePlan: !plan });
      await finalizeTurnStream(turn, view, plan ? { plan } : undefined);
    } else if (output.kind === 'chunked-text' && turn.chunkedReplyBegun) {
      try {
        await output.commitFinal({
          userId: turn.userId,
          text: ui.agent.stopDone(0),
          terminal: 'aborted',
          threadTs: turn.scopeKey,
        });
      } catch {
      }
    }
    await completeTurnCallbackAfterAck(turn);
    settleTurnTerminal(turn);
    if (finishDeferredDetachIfIdle(state)) return;
    forgetIfClosedAndIdle(state, 'maker session closed after stop during retry');
  }

  async function stopActiveTurn(args: {
    notificationSessionId?: string;
    botContextId: string;
    userId: string;
    scopeKey?: string;
  }): Promise<{ stopped: boolean; droppedQueued: number }> {
    const { botContextId, userId, scopeKey } = args;
    const retired = args.notificationSessionId || scopeKey ? [] : stopRetiredAnswers(owner =>
      owner.botId === botContextId && owner.userId === userId &&
      owner.account !== null && isImAccountGenerationCurrent(owner.account));
    const [result] = await Promise.all([stopCurrentTurn(args), ...retired] as const);
    return { ...result, stopped: result.stopped || retired.length > 0 };
  }

  async function stopCurrentTurn(args: Parameters<ImTurnRunner['stopActiveTurn']>[0]) {
    const { botContextId, userId, scopeKey } = args;
    const target = args.notificationSessionId
      ? await resolveNotificationTarget(args.notificationSessionId, scopeKey)
      : await resolveExistingRouteTarget(botContextId, userId, scopeKey);
    let stoppedBeforeWiring = false;
    for (const turn of preWireTurns) {
      if (turn.sessionId !== target?.row.id || turn.cancelled) continue;
      if (args.notificationSessionId && (turn.userId !== userId || turn.scopeKey !== scopeKey)) continue;
      turn.cancelled = true;
      stoppedBeforeWiring = true;
    }
    const state = target ? sessionStates.get(target.row.id) : undefined;
    if (!state) return { stopped: stoppedBeforeWiring, droppedQueued: 0 };
    if (args.notificationSessionId) {
      const matches = (turn: TurnState) => turn.userId === userId && turn.scopeKey === scopeKey;
      const removed = state.sendQueue.filter((item) => matches(item.turn));
      state.sendQueue = state.sendQueue.filter((item) => !matches(item.turn));
      for (const item of removed) cancelQueuedInput(item);
      const active = state.queue[0];
      if (!active || !matches(active)) return { stopped: stoppedBeforeWiring || removed.length > 0, droppedQueued: removed.length };
      active.stopRequested = true;
      active.terminalKind = 'aborted';
      active.permissionWait?.abort();
      const waitingOverloadRetry = active.overloadRetryPending || active.overloadRetryTimer !== null;
      clearOverloadRetryTimer(active);
      await stopSessionTurnExplicitly(state.makerSession.id, { trigger: 'chat-command' });
      if (waitingOverloadRetry) await settleAbortedOverloadRetryTurn(state, active);
      return { stopped: true, droppedQueued: removed.length };
    }
    const dropped = state.sendQueue.length;
    const running = state.queue.length > 0 || dropped > 0
      || getMaker().getSession(state.makerSession.id)?.isTurnRunning();
    if (running) clearPendingSends(state);
    const member = cancelMemberWork(state, 'stop');
    await Promise.all([running ? stopRunningTurn(state) : undefined, member?.pending]);
    return {
      stopped: stoppedBeforeWiring || !!running || !!member,
      droppedQueued: dropped + (member?.droppedQueued ?? 0),
    };
  }

  function cancelMemberWork(state: SessionState, action: 'stop' | 'dispose') {
    const dispatch = cancelMemberDispatch(state, action);
    const answers = action === 'stop' ? state.memberAnswers?.stopLive()
      : state.memberAnswers && retireAnswers(state.memberAnswers);
    if (!dispatch && !answers) return;
    return {
      pending: Promise.all([dispatch?.pending, answers]).then(() => undefined),
      droppedQueued: dispatch?.droppedQueued ?? 0,
    };
  }

  function cancelMemberDispatch(state: SessionState, action: 'stop' | 'dispose') {
    const dispatch = state.memberDispatch;
    if (!dispatch?.groupParent) return;
    dispatch.resumeMember?.();
    const { turn, rowId } = dispatch;
    if (action === 'dispose') {
      turn.streamingOutputInvalidated = true;
      turn.streamingHandle?.close();
      if (state.disposalIntent === 'observation') return;
    }
    const member = sessionStates.get(rowId);
    if (!member || member === state) return;
    if (member.queue[0] === turn) {
      const pending = action === 'stop' ? stopRunningTurn(member) : disposeOneSession(rowId, member.makerSession);
      return { pending, droppedQueued: 0 };
    }
    const index = member.sendQueue.indexOf(dispatch);
    if (index < 0) {
      if (turn.done || !turn.resolveTerminal || turn.overloadRetryItem !== dispatch) return;
      turn.stopRequested = true;
      turn.terminalKind = 'aborted';
      turn.permissionWait?.abort();
      const pending = action === 'dispose' ? disposeOneSession(rowId, member.makerSession) : undefined;
      return { pending, droppedQueued: 0 };
    }
    dropPendingSends(member.sendQueue.splice(index, 1));
    return { droppedQueued: 1 };
  }

  async function stopRunningTurn(state: SessionState): Promise<void> {
    const activeTurn = state.queue[0];
    let waitingOverloadRetry = false;
    if (activeTurn) {
      activeTurn.stopRequested = true;
      activeTurn.terminalKind = 'aborted';
      activeTurn.permissionWait?.abort();
      waitingOverloadRetry = activeTurn.overloadRetryPending || activeTurn.overloadRetryTimer !== null;
      clearOverloadRetryTimer(activeTurn);
    }
    await stopSessionTurnExplicitly(state.makerSession.id, { trigger: 'chat-command' });
    if (activeTurn && waitingOverloadRetry) {
      await settleAbortedOverloadRetryTurn(state, activeTurn);
    }
    log.info(`!stop aborted turn for session=...${state.makerSession.id.slice(-8)}`);
  }

  async function disposeOneSession(sessionId: string, transferredSession?: MakerSession): Promise<void> {
    for (const turn of preWireTurns) {
      if (turn.sessionId === sessionId) turn.cancelled = true;
    }
    const retired = stopRetiredAnswers(owner => owner.parentId === sessionId);
    const state = sessionStates.get(sessionId);
    if (!state) { await Promise.all(retired); return; }
    state.disposalIntent = 'runtime';
    sessionStates.delete(sessionId);
    const memberClose = cleanupSessionState(state);
    settleDetachDrain(state, 'cancelled');
    const close = async () => {
      try {
        await (transferredSession ?? getMaker().getSession(sessionId))?.close();
      } catch (err) {
        log.warn('disposeOneSession close failed (non-fatal)', normalizeSendError(err).error);
      }
    };
    await Promise.all([close(), memberClose, ...retired]);
  }

  function forgetIfClosedAndIdle(state: SessionState, reason: string): boolean {
    if (
      sessionStates.get(state.makerSession.id) === state &&
      state.queue.length === 0 &&
      state.sendQueue.length === 0 &&
      describeUnusableRuntime(state.makerSession) !== null
    ) {
      forgetClosedSession(state.makerSession.id, reason);
      return true;
    }
    return false;
  }

  function forgetClosedSession(sessionId: string, reason: string): void {
    const state = sessionStates.get(sessionId);
    if (!state) return;
    sessionStates.delete(sessionId);
    void cleanupSessionState(state)?.catch(() => undefined);
    settleDetachDrain(state, 'cancelled');
    log.info(`forgot cached ${channel} session=${sessionId.slice(-8)} after ${reason}`);
  }

  function cleanupSessionState(state: SessionState): Promise<void> | undefined {
    for (const [item, owner] of claimedInputs) if (owner === state) void rejectRetiredInput(item);
    clearPendingSends(state, true);
    clearQueuedTurnTimers(state);
    if (state.scheduledTranspond) {
      clearSilentStopSettleWait(state.scheduledTranspond);
      clearTranspondTicker(state.scheduledTranspond);
      state.scheduledTranspond.streamingHandle?.close();
      state.scheduledTranspond = null;
    }
    for (const u of state.unsubscribers) {
      try {
        u();
      } catch {
      }
    }
    for (const turn of state.queue) {
      endOutboundTurnFor(turn);
      releaseTurnInteractionRoute(turn, 'session_cleanup');
      turn.terminalKind = 'aborted';
      turn.permissionWait?.abort();
      turn.terminalErrorCode ??= 'session_cleanup';
      settleTurnTerminal(turn);
    }
    const closes: Array<Promise<void> | undefined> = [cancelMemberWork(state, 'dispose')?.pending];
    for (const session of new Set(state.memberQuestions?.values())) {
      if (sessionStates.get(session.id)?.makerSession === session) {
        closes.push(disposeOneSession(session.id, session));
      }
    }
    state.memberQuestions?.clear();
    if (closes.some(Boolean)) return Promise.all(closes).then(() => undefined);
  }

  return {
    attachSessionOutput: (session, userId, route, source) => {
      const existing = sessionStates.get(session.id);
      const mirrorLocal = route?.mirrorLocal === true;
      if (existing) {
        if (mirrorLocal && (existing.queue.length > 0 || existing.scheduledTranspond ||
            existing.pendingTranspondFinals > 0)) return;
        const changesDestination = existing.userId !== userId ||
          ((route?.attached || route?.replyInputBound || route?.nativeChannel || route?.companionChannel) && existing.scopeKey !== route.scopeKey);
        if (changesDestination && (existing.scheduledTranspond || existing.pendingTranspondFinals > 0 ||
            existing.queue.length > 0 || existing.makerSession.isTurnRunning({ excludePreparingSend: true }))) {
          if (mirrorLocal) return;
          throw new ChannelReplyUnavailableError();
        }
        existing.finalRouteCurrent = route?.finalRouteCurrent;
        existing.replyRequesterIsOwner = undefined;
        existing.suppressChannelOutput = false;
        existing.replyInputBound = route?.replyInputBound === true;
        existing.replyInputRequest = route?.replyRequest;
        existing.replyInputGeneration = route?.replyInputBound ? captureImAccountGeneration() : undefined;
        existing.mirrorLocalTurn = mirrorLocal;
        existing.relayedTurn = isRelayedChannelTurnSource(source) || mirrorLocal;
        const userChanged = existing.userId !== userId;
        if (route?.nativeChannel) {
          existing.preserveSessionConfig = false;
          existing.attached = false;
          existing.botLane = null;
          existing.userId = userId;
          existing.scopeKey = route.scopeKey;
        }
        if (route?.companionChannel) {
          existing.attached = false;
          existing.userId = userId;
          existing.scopeKey = route.scopeKey;
          existing.botLane = 'channel';
          existing.preserveSessionConfig = true;
        }
        if (route?.attached) {
          existing.attached = true;
          existing.preserveSessionConfig = true;
          existing.userId = userId;
          existing.scopeKey = route.scopeKey;
        }
        if (route?.replyInputBound) {
          existing.userId = userId;
          existing.scopeKey = route.scopeKey;
        }
        if (existing.makerSession !== session || userChanged) rebindSessionOutput(existing, session, userId);
        updateReplyMediaScope(existing);
        return;
      }
      ensureMakerCloseSubscription(getMaker());
      const state: SessionState = {
        makerSession: session,
        providerId: session.agentKind === 'acp' ? undefined : (getSessionProvider(session.id) ?? undefined),
        hasObservedProgress: session.resumedFromNativeSession === true,
        preserveSessionConfig: route?.attached === true || route?.companionChannel === true || route?.replyInputBound === true,
        replyInputBound: route?.replyInputBound === true,
        replyInputRequest: route?.replyRequest,
        finalRouteCurrent: route?.finalRouteCurrent,
        replyInputGeneration: route?.replyInputBound ? captureImAccountGeneration() : undefined,
        userId,
        scopeKey: route?.scopeKey,
        workingDir: session.workDir,
        queue: [],
        sendQueue: [],
        dispatchRetryTimer: null,
        unsubscribers: [],
        detachDrainPromise: null,
        resolveDetachDrain: null,
        attached: route?.attached === true,
        botLane: route?.companionChannel ? 'channel' : null,
        scheduledTranspond: null,
        pendingTranspondTokenRate: null,
        pendingTranspondFinals: 0,
        relayedTurn: isRelayedChannelTurnSource(source) || mirrorLocal,
        mirrorLocalTurn: mirrorLocal,
      };
      sessionStates.set(session.id, state);
      state.unsubscribers.push(session.onEvent(handleEventFor(session.id, userId)));
      updateReplyMediaScope(state);
    },
    noteChannelTurnSource: (session, source, request) => {
      const state = sessionStates.get(session.id);
      if (state?.makerSession !== session) return false;
      if (state.queue.length > 0) return true;
      state.suppressChannelOutput = source === 'local-only' ||
        ((source === 'provider-wake' || source === 'provider-wake-local') && state.suppressChannelOutput === true);
      state.replyInputBound = source === 'provider-wake' && !!request &&
        request.sessionId === session.id && request.sessionId === state.replyInputRequest?.sessionId &&
        request.clientId === state.replyInputRequest?.clientId &&
        state.replyInputGeneration != null && isImAccountGenerationCurrent(state.replyInputGeneration);
      if ((source === 'provider-wake' || source === 'provider-wake-local') && state.replyInputRequest && !state.replyInputBound)
        state.suppressChannelOutput = true;
      if (source === 'provider-wake' && state.replyInputRequest && !state.replyInputBound &&
          state.replyInputGeneration != null && isImAccountGenerationCurrent(state.replyInputGeneration)) {
        void adapter.reportDeliveryFailure?.(session.id)
          .catch(() => log.warn('provider wake delivery notice could not be persisted'));
      }
      if (source !== 'provider-wake') state.replyRequesterIsOwner = undefined;
      if (state.mirrorLocalTurn) state.finalRouteCurrent = undefined;
      state.mirrorLocalTurn = false;
      state.relayedTurn = isRelayedChannelTurnSource(source);
      updateReplyMediaScope(state);
      return true;
    },
    withInputAttempt: runtime.withInputAttempt,
    runAgentTurn,
    persistInboundUserMessageEarly,
    dispatchAgentTurn,
    resolveRouteTarget,
    hasAuthForRoute: (row) => hasAuthForImRoute(row, undefined, authCheckDeps()),
    getAuthStatusForRoute: (row) => checkImRouteAuthDetailed(row, undefined, authCheckDeps()),
    prewireAttachedSession,
    detachFromSession,
    hasActiveWork() {
      if (preWireTurns.size > 0 || wiringInFlight.size > 0 || runtimePreparations.size > 0) return true;
      for (const state of sessionStates.values()) {
        if (
          state.queue.length > 0 ||
          state.sendQueue.length > 0 ||
          state.scheduledTranspond !== null ||
          state.pendingTranspondFinals > 0 ||
          state.dispatchRetryTimer !== null
        ) {
          return true;
        }
      }
      return false;
    },
    hasPendingSessionInput(sessionId) {
      if (wiringInFlight.has(sessionId) || runtimePreparations.has(sessionId)) return true;
      for (const turn of preWireTurns) {
        if (!turn.cancelled && turn.sessionId === sessionId) return true;
      }
      const state = sessionStates.get(sessionId);
      return Boolean(state && (
        state.queue.length > 0 ||
        state.sendQueue.length > 0 ||
        state.scheduledTranspond !== null ||
        state.pendingTranspondFinals > 0 ||
        state.dispatchRetryTimer !== null ||
        state.detachDrainPromise !== null
      ));
    },
    disposeAllSessions,
    detachIdleCompanionGroup(botContextId, chatId) {
      if (bindingStore.get({ channel, botContextId, userId: chatId })) throw new Error('GROUP_HAS_TASK_BINDING');
      const states = [...sessionStates.entries()].filter(([, state]) => state.botLane === 'channel' && state.userId === chatId);
      if (states.some(([, state]) => state.queue.length || state.sendQueue.length || state.scheduledTranspond
        || state.pendingTranspondFinals || state.makerSession.isTurnRunning())) throw new Error('GROUP_BUSY');
      for (const [id, state] of states) detachSessionStateNow(id, state);
    },
    disposeOneSession,
    scheduledOutputTarget(sessionId) {
      const state = sessionStates.get(sessionId);
      if (state && !state.queue.length && !state.disposalIntent && (ownsChannelOutput(state) || state.attached) &&
          state.makerSession === getMaker().getSession(sessionId)) return state.userId;
    },
    getMakerSessionById,
    vendorOptionsForSession: (sessionId) => {
      const cold = coldWiringVendorOptions.get(sessionId);
      if (cold) return cold;
      const state = sessionStates.get(sessionId);
      if (!state || !ownsChannelOutput(state)) return undefined;
      return adapter.buildVendorOptions(state.userId, state.scopeKey);
    },
    companionBotIdFor,
    rotateCompanionLane,
    peekCompanionRouteTarget,
    getPermissionModes: async (agentKind, task) => {
      if (agentKind !== 'acp') return getMaker().getCapabilities(agentKind).permissionModes;
      const live = getMakerSessionById(task.sessionId);
      if (live?.agentKind === 'acp' && live.agentDeviceId === (task.agentDeviceId ?? null)
        && live.capabilities.permissionModes.length) {
        return live.capabilities.permissionModes;
      }
      const engine = await readImPluginEngine(task);
      if (engine?.permissionModes.length) {
        return engine.permissionModes.map((mode) => ({
          id: mode.id as PermissionMode,
          displayName: mode.displayName,
          ...(mode.description ? { description: mode.description } : {}),
        }));
      }
      return task.agentDeviceId ? [] : getMaker().getCapabilities('acp').permissionModes;
    },
    changePermissionMode: (args) =>
      changeSessionPermissionMode({
        ...args,
        readPreviousMode: () => readPermissionMode(args.sessionId),
        getLiveSession: () => getMakerSessionById(args.sessionId),
        persist: (mode) => updatePermissionMode(args.sessionId, mode),
      }),
    stopActiveTurn,
  };
}
