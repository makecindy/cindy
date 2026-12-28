import type { TurnModelChange } from '@cindy/maker-shared/model-route';
import { type OutputLimitDetails } from '@cindy/maker-shared';
import type { AgentRequestReceipt } from '../../shared/forwardedRequest.js';
import type { ImMessageSource } from '../../shared/imMessageSource';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import type { SessionSource } from '../../shared/sessionSource';
import type { ModelGroupSessionListBindingView } from '../../shared/modelGroups';
import type { TurnUsageDetails } from '../../shared/turnUsageDetails';
import type { RegionalMoney } from '../../shared/regionalMoney';
import type { AutoResumeInfo, RecoveryCheckpoint } from '../../shared/agentInputQueue';
import type { ReviewRunMeta } from '../../shared/reviewRun';
import type { OrcaRemoteLead } from '../../shared/orcaRemoteWorker';
import type { SessionCreatedBy } from '../../shared/sessionOrigin';
import type { AgentTaskTerminalStatus } from '@cindy/maker-shared/agent-task';
import type {
  MessageSourceDevice,
  MessageSourceGroup,
  MessageSourceGroupRequest,
  MessageSourceGroupThread,
  MessageSourcePlugin,
} from '@cindy/maker-shared/message-source';
import type { ToolLoopErrorDetails } from '@cindy/maker-core';

export type SessionStatus = 'active' | 'archived' | 'deleted';
export type WorkspaceKind = 'project' | 'dialogue';
export type DeviceLinkConnectionStatus = 'connected' | 'connecting' | 'disconnected';

export type AgentKind = 'cc' | 'codex' | 'pi';
export type MakerVendor = AgentKind | 'orca';
export type OrcaRole = 'lead' | 'worker';

export type NativeForkAnchor = {
  agentKind: 'codex';
  sdkSessionId: string;
  kind: 'turn';
  id: string;
};

import type {
  MessageAutomationOrigin,
  MessageSchedulerOrigin,
  MessageSessionOrigin,
} from '../../shared/messageAutomationOrigin';
export type { MessageAutomationOrigin, MessageSchedulerOrigin, MessageSessionOrigin };

export type StoredMessageOrigin =
  | MessageSchedulerOrigin
  | (MessageSessionOrigin & { displayText?: string })
  | {
      kind: 'orca';
      senderLabel?: string;
      displayText?: string;
      senderSessionId?: string;
      senderMessageClientId?: string;
      autoBridge?: true;
      autoBridgeBatchCount?: number;
    };

export interface PluginModelRouteNote {
  pluginName: string;
  outcome: 'routed' | 'kept';
  modelName: string;
  effort?: string;
  reason?: string;
  why?: 'no-opinion' | 'failed' | 'unavailable-route';
  source?: 'model-group';
}

export interface TaskMoveDividerMeta {
  direction: 'out' | 'in';
  from: string;
  to: string;
  model?: { from: string; to: string };
}

export interface CcMeta {
  imDelivery?: { state: 'unconfirmed'; channel: 'feishu' };
  inputNotice?: 'oversized-input-skipped';
  pluginModelRoute?: PluginModelRouteNote;
  modelChange?: TurnModelChange;
  taskMove?: TaskMoveDividerMeta;
  mcpApp?: boolean;
  botLearning?: import('@cindy/maker-shared/bot-learning').BotLearningReceipt[];
  memoryReads?: import('@cindy/maker-shared/memory-reads').MemoryReadReceipt[];
  assistantPhase?: string;
  pluginProgressInputId?: string;
  agentMessageId?: string;
  samplingAttemptPending?: false | { runtimeId: string };
  failedSamplingAttempt?: { threadId: string; turnId: string; attempt: number; itemId: string; error?: string };
  uuid?: string;
  parentUuid?: string;
  transcriptParentUuid?: string;
  sdkSessionId?: string;
  nativeForkAnchor?: NativeForkAnchor;

  model?: string;
  stopReason?: string;
  requestId?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
  };

  turnCompleted?: boolean;
  botTaskResults?: import('../../shared/botCollaboration').BotCollaborationMeta[];
  numTurns?: number;
  durationMs?: number;
  durationApiMs?: number;
  totalCostUsd?: number;
  fastModeState?: string;
  agentTaskStatus?: AgentTaskTerminalStatus;
  backgroundBashResult?: { taskId: string; summary?: string };
  observedThinking?: string | null;
  piToolResultUnconfirmed?: true;
  toolResultIsError?: boolean;

  delivery?: 'turn' | 'steer';
  queuedBatchHeadClientId?: string;
  autoReviewUserText?: string
    | { text: string; acceptedAt: number; replyClientId?: string }
    | { kind: 'pending' }
    | { kind: 'scheduled-continuation' }
    | AgentRequestReceipt;

  origin?: StoredMessageOrigin;

  autoResume?: boolean;

  autoResumeInfo?: AutoResumeInfo;

  recoveryCheckpoint?: RecoveryCheckpoint;

  autoResumeOutcome?: 'succeeded' | 'failed';

  hookSource?: ImMessageSource;
  imSource?: ImMessageSource;
  sourceDevice?: MessageSourceDevice;
  dispatchRoute?: import('@cindy/maker-shared/message-source').MessageDispatchRoute;
  sourcePlugin?: MessageSourcePlugin;
  engineReported?: true;
  sourceGroup?: MessageSourceGroup;
  privateTextEncoded?: boolean;
  explicitDelivery?: boolean;
  voiceCall?: import("@cindy/maker-core").VoiceCallRecord;

  turnCostUsd?: number;
  turnCost?: RegionalMoney;
  turnCostIsEstimate?: boolean;
  userTurnCostUsd?: number;
  userTurnCost?: RegionalMoney;
  userTurnCostIsEstimate?: boolean;
  mediaCosts?: unknown;
  turnUsageDetails?: TurnUsageDetails;

  modelMismatch?: { selected: string; actual: string; providerName?: string };

  remoteContentTruncated?: boolean;
  remoteRowsTrimmed?: boolean;
  remoteOriginalRowCount?: number;

  goalCompletion?: {
    turnsUsed: number;
    tokensUsed: number;
    elapsedMs: number;
    reason: string | null;
  };

  goalNotice?: 'usage-resumed' | 'capacity-resumed' | 'network-resumed';

  contextRebuild?: ContextRebuildMeta;

  compactBoundary?: CompactBoundaryMeta;

  cindyMakeCompletion?: import('../../shared/cindyMakeSession').CindyMakeCompletionMeta;

  reviewRun?: ReviewRunMeta;

  botCollaboration?: import('../../shared/botCollaboration').BotCollaborationMeta;

  botPrivateReply?: boolean;
  replyToClientId?: string;
  botTaskCoordinationInput?: import('../../shared/botTaskCoordination').BotTaskCoordination;
  botTaskCoordination?: boolean;
  botGroupLane?: boolean;
  silentInput?: boolean;
  silentCompletion?: boolean;
  turnSilenced?: boolean;
  turnInboxPolicy?: 'silent' | 'notify';
  quietArchivePending?: boolean;
  botAuthorization?: import('../../shared/botAuthorization').BotAuthorizationCard;
  botStarterOptions?: string[];
  botOpening?: { botId: string; invitationId: string; text: string };
  botDirectMessage?: import('../../shared/botDirectMessage').BotDirectMessageMeta;

  botGroup?: {
    roomId: string;
    threadId: string;
    senderKind: 'user' | 'bot';
    botId?: string;
    name: string;
  };

  goalObjective?: { updated: boolean };

  scheduleSkip?: {
    scheduleId: string;
    runId: string;
    exitCode: number | null;
    durationMs: number;
  };
}

export type AgentMeta = CcMeta;

export interface SessionTaskMove {
  state: 'moving' | 'moved';
  deviceId: string;
  deviceName?: string;
  sessionId: string;
}

export interface Session {
  pluginSession?: import('@cindy/maker-shared/mcp-apps').PluginSessionSource;
  pluginPageHoverText?: string | null;
  pluginPageActivityPhase?: import('@cindy/plugin-protocol').PluginPageActivityPhase;
  tags?: import('@cindy/maker-shared').TaskTag[];
  id: string;
  userId: string;
  title: string;
  workingDir: string | null;
  projectDir?: string | null;
  workspaceKind: WorkspaceKind;
  model: string;
  effort: Effort;
  permissionMode: PermissionMode;
  localAppToolPolicy?: import('../../shared/localAgent').LocalAppToolPolicy | null;
  providerId?: string | null;
  sdkSessionId: string | null;
  totalTokenUsage: number;
  totalCostUsd: number;
  totalCostUsdIsApproximate?: boolean;
  totalMoney?: RegionalMoney;
  contextTokens: number;
  contextWindow: number;
  fastMode: boolean | 'ultrafast';
  runtimeGeneration?: number;
  runtimeBaseline?: SessionRuntimeProfileProjection | null;
  runtimeEffective?: SessionRuntimeProfileProjection | null;
  runtimePending?: SessionRuntimePendingProjection | null;
  runtimeLastRouteChange?: {
    at: string;
    by: 'user' | 'agent' | 'fallback' | 'model-group' | 'provider-group' | 'config-sync' | 'scheduler' | 'unknown';
    reason: string | null;
    from: { agentKind: string; model: string | null; providerId: string | null; agentDeviceId: string | null };
    to: { agentKind: string; model: string | null; providerId: string | null; agentDeviceId: string | null };
  } | null;
  runtimeBaselineRecoveryPending?: boolean;
  runtimePluginsSelected?: boolean;
  modelGroupBinding?: ModelGroupSessionListBindingView['modelGroupBinding'];
  modelGroupCurrentBinding?: ModelGroupSessionListBindingView['modelGroupCurrentBinding'];
  pluginEngineDisplay?: import('@cindy/maker-shared').SessionPluginEngineDisplay | null;
  remoteModelDisplay?: import('@cindy/maker-shared').SessionRemoteModelDisplay | null;
  planModeEnabled?: boolean;
  clearedAt: string | null;
  pinnedAt: string | null;
  hiddenAt?: string | null;
  notificationsMuted?: boolean;
  snoozedUntil?: string | null;
  imAttached?: boolean;
  snoozedAt?: string | null;
  archivedAt?: string | null;
  inboxHandledAt?: string | null;
  imInboxBound?: boolean;
  userSendAt: string | null;
  lastActivityAt?: string | null;
  status: SessionStatus;
  agentKind: AgentKind;
  source?: SessionSource;
  imChannel?: string | null;
  sideChatPromoted?: true;
  companion?: { id: string; role: string; taskProjectDir?: string; channel?: string; routineId?: string } | null;
  orcaLeadSessionId?: string;
  orcaHasPendingQuestion?: boolean;
  orcaRole?: OrcaRole | null;
  parentSessionId?: string | null;
  forkedAtMessageId?: string | null;
  activeTurnStartedAt?: number | null;
  interruptedTurnStartedAt?: number | null;
  autoContinuePending?: boolean;
  taskMove?: SessionTaskMove | null;
  lastTurnEndedAt?: number | null;
  lastTurnInboxPolicy?: 'silent' | 'notify' | null;
  worktreePath?: string | null;
  usedProjectContext?: boolean;
  extraDirs: string[];
  writableDirs?: string[];
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  orcaRemoteLead?: OrcaRemoteLead | null;
  createdBySession?: SessionCreatedBy | null;
  deviceLinkDeviceId?: string;
  deviceLinkDeviceName?: string;
  deviceLinkConnectionStatus?: DeviceLinkConnectionStatus;
  createdAt: string;
  updatedAt: string;
  _count?: { messages: number };
  preview?: string | null;
  summary?: string | null;
}

export type UsageHistorySession = Pick<
  Session,
  | 'id'
  | 'title'
  | 'model'
  | 'providerId'
  | 'totalTokenUsage'
  | 'contextTokens'
  | 'contextWindow'
  | 'userSendAt'
  | 'updatedAt'
>;

export interface SessionRuntimeProfileProjection {
  agentDeviceId?: string | null;
  agentKind: 'claude-code' | 'codex' | 'pi';
  model: string;
  providerId: string | null;
  effort: Effort | null;
  fastMode: boolean | 'ultrafast';
}

export interface SessionRuntimePendingProjection {
  generation: number;
  source: 'agent' | 'fallback';
  profile: SessionRuntimeProfileProjection;
}

export type MessageRole =
  | 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'ask_user' | 'plan_review' | 'thinking' | 'error' | 'agent_switch';

export interface AgentSwitchContent {
  fromAgentKind: 'cc' | 'codex' | 'pi' | 'acp';
  toAgentKind: 'cc' | 'codex' | 'pi' | 'acp';
  fromEngineName?: string;
  toEngineName?: string;
  fromModel: string | null;
  toModel: string | null;
  fromProviderId?: string | null;
  toProviderId?: string | null;
  handoff: string;
  resumed?: boolean;
  nativeHistory?: 'restored' | 'fallback';
  handoffCoverage?: HandoffCoverage;
  toAgentDeviceId?: string | null;
  toAgentDeviceName?: string | null;
  switchReason?: 'quota-rebalance';
}

export type HandoffCoverage = 'complete' | 'condensed';

export interface ContextRebuildMeta {
  reason: string;
  handoff?: string;
  handoffCoverage?: HandoffCoverage;
}

export interface CompactBoundaryMeta {
  boundaryId?: string;
  trigger: 'manual' | 'auto';
  preTokens?: number;
  postTokens?: number;
  contextWindow?: number;
  durationMs?: number;
  turnScope?: 'background';
}

export interface Message {
  cacheReceipt?: import('@cindy/maker-shared/message-window').HistoryCacheReceipt;
  id: string;
  rowid?: number;
  clientId: string;
  sessionId: string;
  role: MessageRole;
  content: unknown;
  toolUseId: string | null;
  agentMeta: AgentMeta | null;
  agentKind?: AgentKind | 'acp' | null;
  toolLoop?: ToolLoopErrorDetails;
  outputLimit?: OutputLimitDetails;
  createdAt: string;
}
