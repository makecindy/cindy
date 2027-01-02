import type { AppNotRunningI18nKey } from '@/device-link/appNotRunningCopy';
import type { AcpActionRequiredDetails } from '@cindy/maker-shared/error-redaction';
import type { OutputLimitDetails } from '@cindy/maker-shared';
import type { MobileSessionAgentSwitchIntent } from '@cindy/maker-shared/device-link-contract';
import type { AgentInputReference, AgentInputTailRecovery } from '@cindy/maker-shared/agent-input-projection';
import type { RemoteMoney } from '@/session/remoteMoney';
import type { MobileToolLoopErrorDetails } from '@/session/agentErrorI18n';
import type { MobileToolInputProjection } from '@/session/messageToolPayloadProjection';
import type { AnnotationRegion } from '@cindy/maker-shared/image-annotation';

export type RemoteSessionStatus = 'active' | 'archived' | 'deleted';

export type RemoteSessionAgentSwitchIntent = MobileSessionAgentSwitchIntent & {
  agentDeviceId?: string | null;
};
export type RemoteMessageRole =
  | 'user'
  | 'assistant'
  | 'tool_use'
  | 'tool_result'
  | 'ask_user'
  | 'plan_review'
  | 'thinking'
  | 'system'
  | 'error'
  | 'agent_switch';

export interface RemoteSession {
  archivedSchedule?: import('@cindy/maker-shared/session-list').RemoteSessionListSessionLike['archivedSchedule'];
  localAppToolPolicy?: 'native' | 'client-only' | null;
  pluginSession?: import('@cindy/maker-shared/mcp-apps').PluginSessionSource;
  pluginPageActivityPhase?: import('@cindy/maker-shared/session-list').RemoteSessionListSessionLike['pluginPageActivityPhase'];
  projectDir?: string | null;
  tags?: import('@cindy/maker-shared').TaskTag[];
  id: string;
  userId: string;
  title: string;
  workingDir: string | null;
  worktreePath?: string | null;
  workspaceKind: 'project' | 'dialogue';
  model: string;
  providerId?: string | null;
  effort: string;
  permissionMode: string;
  fastMode: boolean | 'ultrafast';
  runtimeGeneration?: number;
  runtimeBaseline?: RemoteSessionRuntimeProfile | null;
  runtimeEffective?: RemoteSessionRuntimeProfile | null;
  runtimePending?: RemoteSessionRuntimePending | null;
  planModeEnabled?: boolean;
  extraDirs?: string[];
  sdkSessionId?: string | null;
  remoteHostId?: string | null;
  totalTokenUsage?: number;
  totalMoney?: RemoteMoney;
  totalCostUsd?: number;
  totalCostUsdIsApproximate?: boolean;
  contextTokens?: number;
  contextWindow?: number;
  clearedAt?: string | null;
  activeTurnStartedAt?: number | null;
  interruptedTurnStartedAt?: number | null;
  interruptedAwaitingAnswerAt?: number | null;
  lastTurnEndedAt?: number | null;
  lastTurnInboxPolicy?: 'silent' | 'notify' | null;
  lastUserMessageOrigin?: string | null;
  status: RemoteSessionStatus;
  agentKind: 'cc' | 'codex' | 'pi' | 'acp';
  agentDeviceId?: string | null;
  agentSwitchIntent?: RemoteSessionAgentSwitchIntent | null;
  pluginEngineSwitchIntent?: import('./pluginEngines').MobilePluginEngineSwitchIntent | null;
  pluginEngineDisplay?: import('@cindy/maker-shared').SessionPluginEngineDisplay | null;
  remoteModelDisplay?: import('@cindy/maker-shared').SessionRemoteModelDisplay | null;
  modelGroupBinding?: RemoteSessionModelGroupBinding | null;
  source?: string | null;
  imChannel?: string | null;
  sideChatPromoted?: true;
  companion?: import("./teammateTaskSource").TaskCompanion;
  taskTeammate?: import("./teammateTaskSource").TaskTeammate | null;
  orcaLeadSessionId?: string;
  orcaHasPendingQuestion?: boolean;
  orcaRole?: 'lead' | 'worker' | string | null;
  orcaRemoteLead?: {
    leadDeviceId: string;
    leadDeviceName: string;
    leadSessionId: string;
    leadTitle: string;
    workerLabel: string;
    releasedAt?: number;
  } | null;
  createdBySession?: {
    kind: 'session';
    sessionId: string;
    messageClientId?: string;
    title?: string;
    deviceId?: string;
    deviceName?: string;
    botId?: string;
    botName?: string;
    groupId?: string;
    groupName?: string;
  } | null;
  parentSessionId?: string | null;
  forkedAtMessageId?: string | null;
  pinnedAt?: string | null;
  snoozedUntil?: string | null;
  imAttached?: boolean;
  taskMove?: { state: 'moving' | 'moved'; deviceId: string; deviceName?: string; sessionId: string } | null;
  snoozedAt?: string | null;
  archivedAt?: string | null;
  inboxHandledAt?: string | null;
  imInboxBound?: boolean;
  userSendAt: string | null;
  lastActivityAt?: string | null;
  createdAt: string;
  updatedAt: string;
  deviceLinkDeviceId?: string;
  deviceLinkDeviceName?: string;
  canonicalDeviceId?: string;
  _count?: { messages: number };
  preview?: string | null;
  summary?: string | null;
  cacheSeeded?: boolean;
  pendingLocalCreation?: boolean;
  creationPreviewOnly?: boolean;
  sideChatCreationError?:
    | 'session.sideChat.unsupported'
    | 'session.sideChat.waitForReply'
    | 'session.sideChat.unavailable'
    | 'message.queue.codexResumeNotReady'
    | 'session.sideChat.createFailed'
    | AppNotRunningI18nKey;
}

export interface RemoteSessionModelGroupBinding {
  selection: { type: 'route'; id: string; deviceId?: string };
  routeName: string;
  parentId?: string;
  parentName?: string;
  isSourceRoute?: true;
  autoSwitch: boolean;
  pendingSwitch?: true;
  taskEffort?: true;
  taskEffortLevel?: string;
  currentAccountId?: string;
  deferredEffort?: string;
  deferredFastMode?: boolean | 'ultrafast';
}

export interface RemoteSessionRuntimeProfile {
  agentKind: 'claude-code' | 'codex' | 'pi';
  model: string;
  providerId: string | null;
  effort: string | null;
  fastMode: boolean | 'ultrafast';
}

export interface RemoteSessionRuntimePending {
  generation: number;
  source: 'agent' | 'fallback';
  profile: RemoteSessionRuntimeProfile;
}

export type MobileHandoffCoverage = 'complete' | 'condensed';
export type MobileSystemCardData = Record<string, unknown> & { handoffCoverage?: MobileHandoffCoverage };

export interface RemoteMessage {
  cacheReceipt?: import('@cindy/maker-shared/message-window').HistoryCacheReceipt;
  id: string;
  clientId: string;
  sessionId: string;
  rowid?: number;
  role: RemoteMessageRole;
  content: unknown;
  toolUseId: string | null;
  agentMeta: Record<string, unknown> | null;
  createdAt: string;
  mobileToolInputProjection?: MobileToolInputProjection;
  systemCardData?: MobileSystemCardData;
  systemCardType?:
    | 'help' | 'context' | 'cost' | 'pwd' | 'status' | 'compact' | 'cmd' | 'goal-complete' | 'goal-resumed' | 'context-rebuild' | 'auto-resume' | 'learn' | 'agent-switch'
    | 'input-handoff'
    | 'plugin-model-route'
    | 'task-move'
    | 'mcp-app';
}

export type RemoteAttachmentCategory = 'image' | 'pdf' | 'text' | 'office' | 'file';

export interface RemoteFileRef {
  name: string;
  path: string;
  size?: number;
  sha256?: string;
}

export type RemoteImageRef =
  | {
      url: string;
      originalName: string;
      name?: string;
      mimeType?: string;
      size?: number;
      sha256?: string;
    }
  | {
      url: string;
      originalName?: never;
      name: string;
      mimeType?: string;
      size?: number;
      sha256?: string;
    };

export interface RemoteSerializedAttachment {
  id: string;
  name: string;
  path: string;
  ext: string;
  size: number;
  sha256?: string;
  category: RemoteAttachmentCategory;
  mimeType: string;
  url?: string;
  originalName?: string;
  base64?: string;
  textContent?: string;
  truncated?: boolean;
  annotated?: boolean;
  annotationRegions?: AnnotationRegion[];
}

export interface QueuedRemoteMessage {
  waitingForRemoteAccount?: true;
  durableDelivery?: true;
  held?: true;
  clientId: string;
  text: string;
  persistedContent: string;
  files?: RemoteSerializedAttachment[];
  agentReferences?: AgentInputReference[];
  model: string;
  effort: string;
  permissionMode: string;
  workingDir: string;
  vendorOptions?: Record<string, unknown>;
  sessionRefs?: import('@/session/sessionReferences').MobileSessionReference[];
  sessionRefDevices?: Record<string, string>;
  trustedSessionReferenceContexts?: import('@/session/sessionReferences').MobileSessionReferenceContext[];
  sessionReferencesRequireTrustedSnapshot?: boolean;
  userName?: string;
  uiLanguage?: string;
  classicalStyle?: string;
  voiceDictation?: true;
  createOpts: {
    agentKind: 'claude-code' | 'codex' | 'pi';
    workingDir: string;
    model: string;
    effort?: string;
    permissionMode?: string;
    fastMode?: boolean | 'ultrafast';
    displayReasoning?: string;
    resumeSessionId?: string;
    makerMemoryEnabled?: boolean;
    vendorOptions?: Record<string, unknown>;
    remoteHostId?: string;
    extraDirs?: string[];
    [key: string]: unknown;
  };
  chatMessage: {
    clientId: string;
    role: 'user';
    content: string;
    files?: RemoteFileRef[];
    images?: RemoteImageRef[];
    quotesEncoded?: boolean;
    pastedTextRanges?: Array<{ start: number; end: number; display: string }>;
    slashCommandRanges?: Array<{ start: number; end: number }>;
    isStreaming?: boolean;
    createdAt: string;
  };
  origin?: Record<string, unknown>;
}

export type ContinuationInFlightProjectionCapability = 'unknown' | 'legacy' | 'supported';

export interface QueueProjectionSource {
  deviceId: string;
  connectionEpoch: number;
}

export interface InputProjection {
  clearBoundary?: { deviceId: string; value: number | null };
  restoredQuestionClientIds?: string[];
  restoredQuestionBatch?: string;
  queueReceipt?: QueueProjectionSource & { clientIds: readonly string[] };
  sessionId: string;
  pendingQueue: QueuedRemoteMessage[];
  compactQueued?: true;
  unsentInputs?: UnsentInput<QueuedRemoteMessage>[];
  withdrawnQueueClientIds?: string[];
  steerUnsupported?: boolean;
  steeringQueueClientIds: string[];
  queuePaused: boolean;
  queueHoldPerMessage?: boolean;
  queueExpanded: boolean;
  queueInteractionLocks: string[];
  queueEditLocks: string[];
  queueAbortPending: boolean;
  error: string | null;
  errorReason?: string | null;
  actionRequired?: AcpActionRequiredDetails;
  errorInstanceId?: string | null;
  errorPersistId?: string | null;
  reconnectHandoff?: 'disabled' | 'exhausted';
  toolLoop?: MobileToolLoopErrorDetails | null;
  outputLimit?: OutputLimitDetails | null;
  recovery?: unknown;
  errorRetryText: string | null;
  errorCanContinue?: boolean;
  tailRecovery?: AgentInputTailRecovery | null;
  inputDeliveryVersion?: 1;
  accepted?: boolean;
  autoResumePending?: Record<string, unknown> | null;
  continuationTurnClientId?: string | null;
  continuationInFlightProjectionCapability?: ContinuationInFlightProjectionCapability;
  credentialSwitchWait: { clientId?: string; blockedBySessionIds: string[] } | null;
  usageLimitWait?: { resumeAt: number } | null;
  networkRecoveryWait?: { expiresAt: number; reason?: 'network' | 'remote-device' } | null;
}

export interface PendingInteraction {
  retainedDraft?: boolean;
  request: {
    kind?: string;
    requestId?: string;
    [key: string]: unknown;
  };
  persistId?: string;
}
import type { UnsentInput } from '@cindy/device-link';
