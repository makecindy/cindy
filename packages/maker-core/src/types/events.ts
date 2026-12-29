import type { AnnotationRegion } from '@cindy/maker-shared/image-annotation';
import type { AnnotationMark } from '@cindy/maker-shared/image-annotation-marks';
import type { OutputLimitDetails } from '@cindy/maker-shared';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type NativeSubscriptionAccount } from '../interfaces/auth-adapter.js';

import type { SubagentRecentActivity, WorkflowProgressEntry } from '@cindy/maker-shared/agent-task';
import type { MessageSourcePlugin } from '@cindy/maker-shared/message-source';
import type { TokenSpeedSnapshot } from '@cindy/maker-shared/usage-format';
import type { SubagentObservation } from '@cindy/maker-shared/subagent-observation';
import {
  parseToolLoopErrorDetails,
  type ToolLoopErrorDetails,
} from '@cindy/maker-shared/tool-loop-error';
import type { PiRuntimeCapabilityManifest } from './pi-runtime-capabilities.js';

export {
  parseToolLoopErrorDetails,
  type ToolLoopErrorDetails,
  type ToolLoopErrorKind,
} from '@cindy/maker-shared/tool-loop-error';

export type AgentEventType =
  | 'text'
  | 'user_message'
  | 'thinking'
  | 'tool_use'
  | 'tool_result'
  | 'tool_result_full'
  | 'agent_task_update'
  | 'image'
  | 'account_usage'
  | 'turn_diff'
  | 'interaction_request'
  | 'interaction_dismissed'
  | 'plan_mode_changed'
  | 'status'
  | 'compact_boundary'
  | 'session_id'
  | 'done'
  | 'error';

export interface UserMessageEventData {
  text: string;
  receivedAt: number;
  sourcePlugin: MessageSourcePlugin;
}

export interface TurnDiffEventData {
  turnId: string;
  diff: string;
  cwd: string;
  isComplete?: boolean;
  omitted?: 'oversized';
}

export interface GeneratedImageEventData {
  deliveryEpoch?: number;
  kind: 'generation';
  blockId: string;
  threadId?: string;
  turnId?: string;
  data?: string;
  url?: string;
  path?: string;
  pathOrigin?: 'remote-agent';
  revisedPrompt?: string;
  status?: string;
}

export interface AgentErrorEventData {
  message: string;
  isTerminal?: boolean;
  willRetry?: boolean;
  retryAttempt?: number;
  maxRetries?: number;
  retryProgressOnly?: true;
  sdkError?: string;
  reason?: string;
  usageResetAt?: number;
  toolLoop?: ToolLoopErrorDetails;
  outputLimit?: OutputLimitDetails;
  [key: string]: unknown;
}

export type AgentTaskStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface AgentTaskUsage {
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  costUsd?: number;
}

export interface AgentTaskUpdateEventData {
  provider: 'claude-code' | 'codex' | 'pi';
  taskId: string;
  parentToolUseId?: string;
  status: AgentTaskStatus;
  title?: string;
  description?: string;
  summary?: string;
  returnedResult?: string;
  returnedResultEmpty?: boolean;
  returnedResultTruncated?: boolean;
  outputFile?: string;
  usage?: AgentTaskUsage;
  lastToolName?: string;
  lastToolSummary?: string;
  recentActivities?: SubagentRecentActivity[];
  taskType?: string;
  backgroundCommandKind?: 'work' | 'service';
  subagentParentContext?: 'none' | 'snapshot' | 'live';
  workflowName?: string;
  model?: string | null;
  reasoningEffort?: string;
  observedThinking?: string | null;
  createdAt?: string;
  updatedAt?: string;
  receiverThreadIds?: string[];
  subagentObservation?: SubagentObservation;
  workflowProgress?: WorkflowProgressEntry[];
  raw?: unknown;
}

export interface SendOrigin {
  kind: 'user' | 'scheduler' | 'goal';
  surface?: 'im';
  scheduleId?: string;
  scheduleName?: string;
  runId?: string;
  goalSessionId?: string;
}

export const ERROR_DRAIN_COMPLETE = Symbol('cindy.errorDrainComplete');

export interface AgentEvent {
  type: AgentEventType;
  data: unknown;
  source?: 'claude-code' | 'codex' | 'pi';
  turnScope?: 'turn' | 'background';
  backgroundTurnStartedAt?: number;
  turnOrigin?: SendOrigin;
  turnAttemptToken?: number;
  sessionTurnGeneration?: number;
  sessionInstanceId?: string;
  hostTurn?: { runtime: string; seq: number };
  runtimeRecovery?: true;
  hostProjection?: true;
  standaloneText?: true;
  turnContinuationId?: number;
  agentMeta?: Record<string, unknown>;
  [ERROR_DRAIN_COMPLETE]?: true;
}

export function isTerminalAgentErrorEvent(event: AgentEvent): boolean {
  if (event.type !== 'error') return false;
  const data = event.data;
  if (!isRecord(data)) return true;
  const errorData = data as Partial<AgentErrorEventData>;
  if (typeof errorData.isTerminal === 'boolean') return errorData.isTerminal;
  if (typeof errorData.willRetry === 'boolean') return !errorData.willRetry;
  return true;
}

export function isTerminalTurnEvent(event: AgentEvent): boolean {
  if (event.type === 'done') return true;
  if (event.type === 'status') {
    const data = event.data as { isRunning?: unknown } | undefined;
    return data?.isRunning === false;
  }
  return isTerminalAgentErrorEvent(event);
}

const TURN_WATCHDOG_LIVENESS_TYPES = new Set<AgentEventType>([
  'text',
  'thinking',
  'tool_use',
  'tool_result',
  'tool_result_full',
  'agent_task_update',
  'image',
  'interaction_request',
]);

export function isTurnWatchdogLivenessEvent(event: AgentEvent): boolean {
  if (event.turnScope === 'background') return false;
  if (event.type === 'text' || event.type === 'thinking') {
    const text = isRecord(event.data) ? event.data.text : undefined;
    return typeof text === 'string' && /[^\s\p{Cf}\p{Cc}]/u.test(text);
  }
  return TURN_WATCHDOG_LIVENESS_TYPES.has(event.type);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export interface AskUserQuestionImageAttachment {
  id: string;
  name: string;
  path: string;
  ext: string;
  size: number;
  category: 'image';
  mimeType: string;
  pathOrigin?: 'desktop-host';
  url?: string;
  originalName?: string;
  base64?: string;
  annotated?: boolean;
  annotationSourceUrl?: string;
  annotationStrokes?: Array<{ points: Array<{ x: number; y: number }> }>;
  annotationMarks?: AnnotationMark[];
  annotationRegions?: AnnotationRegion[];
  annotationCrop?: AnnotationRegion;
}

export interface AskUserQuestionItem {
  id?: string;
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string; preview?: string }>;
  multiSelect?: boolean;
  answerConstraints?: import('@cindy/maker-shared').AskAnswerConstraints;
}

type InteractionRequestBase = {
  requestId: string;
  toolUseId?: string;
};

export type InteractionRequest =
  | (InteractionRequestBase & {
      kind: 'permission';
      toolName: string;
      input: Record<string, unknown>;
      title?: string;
      displayName?: string;
      description?: string;
      suggestions?: unknown[];
      metadata?: Record<string, unknown>;
    })
  | (InteractionRequestBase & {
      kind: 'ask_user_question';
      questions: AskUserQuestionItem[];
      delivery?: 'async';
      isBlocking?: boolean;
    })
  | (InteractionRequestBase & {
      kind: 'plan_review';
      plan: string;
      planFilePath?: string;
    });

export type InteractionDecision =
  | {
      kind: 'permission';
      behavior: 'allow' | 'deny';
      updatedInput?: Record<string, unknown>;
      reason?: string;
      permissionUpdates?: unknown[];
    }
  | {
      kind: 'ask_user_question';
      inProgress?: boolean;
      answers: Record<string, string>;
      skippedKeys?: string[];
      answeredBy?: import('@cindy/maker-shared').AskQuestionResponder;
      attachments?: AskUserQuestionImageAttachment[];
      dismissed?: boolean;
    }
  | {
      kind: 'plan_review';
      behavior: 'allow' | 'deny';
      editedPlan?: string;
      reason?: string;
      dismissed?: boolean;
    };

export type InteractionResolver = (req: InteractionRequest, signal?: AbortSignal) => Promise<InteractionDecision>;

export interface InteractionDismissedEvent {
  requestId: string;
  reason: string;
  resolvedAs?: 'allow' | 'deny';
}

export interface UsageSnapshot {
  requestUsage?: {
    epoch: string;
    models: Array<{ model?: string; inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreateTokens?: number }>;
  };
  tokenUsage: number;
  contextTokens: number;
  contextWindow: number;
  autoCompactThreshold?: number;
  costUsd: number;
  outputTokens?: number;
  generationDurationMs?: number;
  generationActive?: boolean;
  generationReliable?: boolean;
  tokenSpeed?: TokenSpeedSnapshot;
  needsRollover?: boolean;
}

export interface ImageEventData {
  kind: 'view' | 'generation';
  blockId: string;
  path?: string;
  url?: string;
  revisedPrompt?: string;
  status?: string;
}

export interface RewindFilesResult {
  canRewind: boolean;
  conversationOnly?: boolean;
  gitSafetyDisabled?: boolean;
  error?: string;
  filesChanged?: string[];
  insertions?: number;
  deletions?: number;
}

export interface RewindCommitOptions {
  tailTurnsToDrop?: number;
  lastTurnId?: string;
  forkAtTimestampMs?: number;
  rewindsToNativeThreadStart?: boolean;
}

export interface RewindCommitResult {
  sdkSessionId?: string;
}

export interface ForkSdkSessionOptions {
  [NATIVE_SUBSCRIPTION_ACCOUNT]?: NativeSubscriptionAccount;
  hostedGuestHome?: string;
  hostedForkAccess?: { ownComputer: boolean; assertCurrent(): void };
  sourceSdkSessionId: string;
  model?: string;
  providerId?: string | null;
  upToMessageId: string | undefined;
  tailTurnsToDrop?: number;
  lastTurnId?: string;
  forkAtTimestampMs?: number;
  title?: string;
  workingDir?: string;
  stripEncryptedReasoning?: boolean;
  shouldRestoreArchivedSource?: () => boolean | Promise<boolean>;
  localStripWriter?: {
    assertCurrent(): void;
    registerRollout(receipt: { check(): void; discard(): void }): void;
  };
  remoteHostId?: string | null;
}

export interface ForkSdkSessionResult {
  newSdkSessionId: string;
  initialContextTokens?: number;
  uuidMap: Map<string, string>;
  usedNativeForkAnchor?: boolean;
  runtimeCapabilities?: PiRuntimeCapabilityManifest;
}
